import assert from 'node:assert/strict';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import { EventEmitter } from 'node:events';
import { buildSync } from 'esbuild';

const require = createRequire(import.meta.url);
const mod = { exports: {} };
const modules = ['desktop/selection-grabber', 'desktop/selection-actions', 'orchestrator', 'voice/qwen-omni'];
const code = buildSync({
  stdin: {
    resolveDir: process.cwd(),
    contents: modules.map((f) => `export * from './electron/main/${f}'`).join(';'),
  },
  bundle: true,
  platform: 'node',
  format: 'cjs',
  external: ['koffi', 'electron', 'sherpa-onnx-node', 'ws', 'playwright-core'],
  write: false,
}).outputFiles[0].text;
new Function('module', 'exports', 'require', code)(mod, mod.exports, require);

const {
  createSelectionGrabber,
  formatSelectionContext,
  isPasswordField,
  isPasswordManager,
  isSensitiveFilePath,
  isTerminalWindow,
  MAX_SELECTION_TEXT_CHARS,
  SelectionFileActions,
  LingxiOrchestrator,
  QwenOmniRealtimeProvider,
} = mod.exports;

const tick = (ms = 15) => new Promise((r) => setTimeout(r, ms));

function mockFilterFiles(paths) {
  const safePaths = [];
  let skippedSensitive = 0;
  for (const p of paths) {
    if (isSensitiveFilePath(p)) skippedSensitive += 1;
    else safePaths.push(p);
  }
  return Promise.resolve({ safePaths, skippedSensitive });
}

function makeQwenHarness() {
  const wire = [];
  const qwen = new QwenOmniRealtimeProvider({ apiKey: 'fixture' });
  qwen.connect = async () => {
    qwen.ws = { readyState: 1, send: (s) => wire.push(JSON.parse(s)) };
  };
  qwen.disconnect = async () => {
    qwen.ws = null;
  };
  const feedServer = (evt) => qwen.handleServerMessage(JSON.stringify(evt));
  return { qwen, wire, feedServer };
}

const baseConfig = () => ({
  dashscopeApiKey: 'test-key',
  dashscopeWorkspaceId: '',
  realtimeEndpoint: '',
  realtimeModel: 'test',
  voice: 'Cherry',
  projects: [],
  activeProjectId: null,
  silenceTimeoutSec: 0,
});

async function run() {
  // O1：零剪贴板触碰不变式（源码层面严禁 OpenClipboard / EmptyClipboard / SetClipboardData / SendInput）
  {
    const src = fs.readFileSync('electron/main/desktop/selection-grabber.ts', 'utf8');
    for (const forbidden of ['OpenClipboard', 'EmptyClipboard', 'SetClipboardData', 'SendInput', 'GetClipboardData']) {
      assert.equal(src.includes(forbidden), false, `selection-grabber.ts 严禁包含剪贴板/按键注入调用：${forbidden}`);
    }
  }

  // 基础只读抓取：文字、超长截断、文件过滤、隐私与终端/密码框/焦点变更/选区变更/超时
  {
    const textGrab = createSelectionGrabber(
      {
        query: async () => ({
          kind: 'text',
          reason: 'ok',
          hwnd: 1001,
          pid: 999999,
          windowTitle: 'Antigravity',
          processName: 'Antigravity.exe',
          text: '离线复验',
        }),
      },
      { filterFiles: mockFilterFiles },
    );
    const res = await textGrab();
    assert.equal(res.type, 'text');
    assert.equal(res.content, '离线复验');
    assert.equal(res.truncated, false);

    // 超长截断（> 8000 字）
    const longGrab = createSelectionGrabber({
      query: async () => ({
        kind: 'text',
        reason: 'ok',
        hwnd: 1001,
        pid: 999999,
        windowTitle: 'Docs',
        processName: 'chrome.exe',
        text: 'A'.repeat(MAX_SELECTION_TEXT_CHARS + 200),
      }),
    });
    const longRes = await longGrab();
    assert.equal(longRes.type, 'text');
    assert.equal(longRes.truncated, true);
    assert.equal(longRes.content.length, MAX_SELECTION_TEXT_CHARS);

    // 文件多选 + 敏感路径过滤
    const fileGrab = createSelectionGrabber(
      {
        query: async () => ({
          kind: 'files',
          reason: 'ok',
          hwnd: 2002,
          pid: 999999,
          windowTitle: '桌面',
          processName: 'explorer.exe',
          files: ['C:\\Users\\Test\\Desktop\\报告.md', 'C:\\proj\\.env', 'C:\\keys\\id_rsa.pem'],
        }),
      },
      { filterFiles: mockFilterFiles },
    );
    const fileRes = await fileGrab();
    assert.equal(fileRes.type, 'files');
    assert.deepEqual(fileRes.paths, ['C:\\Users\\Test\\Desktop\\报告.md']);
    assert.equal(fileRes.skippedSensitive, 2);

    // 密码框 / 密码管理器 / 终端 / 未知窗口 / 同控件换词 / 切焦点 / UIA 不支持
    assert.equal(isPasswordManager('1Password.exe', 'Vault'), true);
    assert.equal(isPasswordManager('chrome.exe', 'Keeper Web Vault'), true);
    assert.equal(isPasswordField(true, 'ControlType.Edit', ''), true);
    assert.equal(isPasswordField(false, 'ControlType.Edit', '请输入登录密码'), true);
    assert.equal(isTerminalWindow('powershell.exe'), true);
    assert.equal(isTerminalWindow('WindowsTerminal.exe'), true);

    for (const [label, payload, expectedReason] of [
      ['password_field', { kind: 'text', reason: 'ok', hwnd: 1, pid: 999, windowTitle: 'Login', processName: 'chrome.exe', isPassword: true, text: 'secret' }, 'password_field'],
      ['password_manager', { kind: 'text', reason: 'ok', hwnd: 1, pid: 999, windowTitle: '1Password', processName: '1Password.exe', text: 'secret' }, 'password_manager'],
      ['terminal_window', { kind: 'text', reason: 'ok', hwnd: 1, pid: 999, windowTitle: 'PowerShell', processName: 'powershell.exe', text: 'cmd' }, 'terminal_window'],
      ['unknown_window', { kind: 'text', reason: 'ok', hwnd: 1, pid: 999, windowTitle: '', processName: '', text: 'hidden' }, 'unknown_window'],
      ['selection_changed', { kind: 'none', reason: 'selection_changed', hwnd: 1, pid: 999, windowTitle: 'Docs', processName: 'chrome.exe' }, 'selection_changed'],
      ['focus_changed', { kind: 'none', reason: 'focus_changed', hwnd: 1, pid: 999, windowTitle: 'Docs', processName: 'chrome.exe' }, 'focus_changed'],
      ['uia_unsupported', { kind: 'none', reason: 'uia_unsupported', hwnd: 1, pid: 999, windowTitle: 'CanvasApp', processName: 'canvas.exe' }, 'uia_unsupported'],
    ]) {
      const g = createSelectionGrabber({ query: async () => payload });
      const r = await g();
      assert.equal(r.type, 'none', `${label} 应拒读`);
      assert.equal(r.reason, expectedReason, `${label} 原因码应为 ${expectedReason}`);
    }

    // 并发重入返回 busy
    let releaseBusy;
    const busyGrab = createSelectionGrabber({
      query: () => new Promise((r) => { releaseBusy = r; }),
    });
    const p1 = busyGrab();
    const p2 = await busyGrab();
    assert.equal(p2.type, 'none');
    assert.equal(p2.reason, 'busy');
    releaseBusy({ kind: 'text', reason: 'ok', hwnd: 1, pid: 999, windowTitle: 'A', processName: 'a.exe', text: 'ok' });
    assert.equal((await p1).type, 'text');
  }

  // O2 + O3 + AG17-R4 #1：
  // 1) 唤醒不预抓（唤醒后才选 A 仍能抓到）；
  // 2) 同窗先读 A → 换选 B 答 B；
  // 3) 取消选区后只问“那这是什么意思”：严禁放行 early 拿旧 A 作答，必须本地诚实提示未检测到新选区！
  {
    const { qwen, wire, feedServer } = makeQwenHarness();
    const playedAudio = [];
    let currentSel = { type: 'none', reason: 'no_selection', windowTitle: 'Antigravity', processName: 'Antigravity.exe', latencyMs: 10 };
    let grabCalls = 0;

    const orch = new LingxiOrchestrator({
      loadConfig: baseConfig,
      memory: { buildGreetingSystemPrompt: () => 'BASE', appendSessionSummary: () => {} },
      createProvider: () => qwen,
      send: (ch, payload) => {
        if (ch === 'lingxi:audio-delta') playedAudio.push(Buffer.from(payload, 'base64').toString('utf8'));
      },
      onChange: () => {},
      intentFetch: async () => ({
        ok: true,
        json: async () => ({ choices: [{ message: { content: '{"decision":"selection"}' } }] }),
      }),
      grabSelection: async () => {
        grabCalls += 1;
        return currentSel;
      },
    });

    await orch.startSession({ wakeReply: true });
    // 唤醒瞬间不预抓
    assert.equal(grabCalls, 0, 'CO-017 r3 唤醒建连不得预抓选区');

    // 唤醒后才选词 A，问“这是什么意思”（CO-027 原生工具触发）
    currentSel = { type: 'text', reason: 'ok', content: '声纹', truncated: false, windowTitle: 'Antigravity', processName: 'Antigravity.exe', latencyMs: 15 };
    feedServer({ type: 'input_audio_buffer.speech_started' });
    feedServer({ type: 'conversation.item.input_audio_transcription.completed', transcript: '这是什么意思' });
    feedServer({ type: 'response.function_call_arguments.done', call_id: 'sel_a', name: 'read_active_selection', arguments: '{}' });
    await tick();
    assert.equal(grabCalls, 1);
    assert.ok(wire.some((e) => e.type === 'conversation.item.create' && e.item?.output?.includes('声纹')));
    feedServer({ type: 'response.created', response: { id: 'rA' } });
    feedServer({ type: 'response.output_audio_transcript.done', response_id: 'rA', transcript: '声纹是语音生物特征。' });
    feedServer({ type: 'response.done', response: { id: 'rA', status: 'completed' } });

    // 同窗 0.5s 换成 B（不依赖句柄变化）
    currentSel = { type: 'text', reason: 'ok', content: '光合作用', truncated: false, windowTitle: 'Antigravity', processName: 'Antigravity.exe', latencyMs: 14 };
    feedServer({ type: 'input_audio_buffer.speech_started' });
    feedServer({ type: 'conversation.item.input_audio_transcription.completed', transcript: '那这是什么意思' });
    feedServer({ type: 'response.function_call_arguments.done', call_id: 'sel_b', name: 'read_active_selection', arguments: '{}' });
    await tick();
    assert.equal(grabCalls, 2);
    assert.ok(wire.some((e) => e.type === 'conversation.item.create' && e.item?.output?.includes('光合作用')));
    feedServer({ type: 'response.created', response: { id: 'rB' } });
    feedServer({ type: 'response.output_audio_transcript.done', response_id: 'rB', transcript: '光合作用是植物合成有机物的过程。' });
    feedServer({ type: 'response.done', response: { id: 'rB', status: 'completed' } });

    // 取消选区后只问“那这是什么意思”：严禁放行 early 拿旧 A/B 作答！
    currentSel = { type: 'none', reason: 'no_selection', windowTitle: 'Antigravity', processName: 'Antigravity.exe', latencyMs: 12 };
    feedServer({ type: 'input_audio_buffer.speech_started' });
    feedServer({ type: 'input_audio_buffer.committed' });
    feedServer({ type: 'response.created', response: { id: 'r_stale_guess' } });
    feedServer({ type: 'response.function_call_arguments.done', call_id: 'sel_c', name: 'read_active_selection', arguments: '{}' });
    feedServer({ type: 'response.output_audio.delta', response_id: 'r_stale_guess', delta: Buffer.from('OLD_A_AUDIO').toString('base64') });
    feedServer({ type: 'conversation.item.input_audio_transcription.completed', transcript: '那这是什么意思' });
    await tick();
    feedServer({ type: 'response.output_audio_transcript.done', response_id: 'r_stale_guess', transcript: '刚才那段光合作用的意思是…' });
    feedServer({ type: 'response.done', response: { id: 'r_stale_guess', status: 'completed' } });

    const texts = orch.getTranscripts().filter((t) => t.role === 'assistant').map((t) => t.text);
    assert.equal(texts.some((t) => t.includes('刚才那段光合作用')), false, 'AG17-R4：取消选区后严禁放行 early 沿用旧词作答');
    assert.equal(texts.some((t) => t.includes('当前没有检测到你选中的文字或文件')), true, '应本地提示未检测到选中内容');
    assert.equal(playedAudio.some((a) => a.includes('OLD_A_AUDIO')), false, '旧词抢答音频绝不得播出');
    await orch.stopSession();
  }

  // O5 + AG17-R4 #2：awaitingSelection 等待期间，即使 userText 已非空，也必须拦截音频/字幕/tool_call；挂断/打断触发 AbortSignal 丢弃迟到结果
  {
    const { qwen, wire, feedServer } = makeQwenHarness();
    const playedAudio = [];
    let toolCalled = 0;
    let releaseProbe;
    let receivedSignal;

    const orch = new LingxiOrchestrator({
      loadConfig: baseConfig,
      memory: { buildGreetingSystemPrompt: () => 'BASE', appendSessionSummary: () => {} },
      createProvider: () => qwen,
      send: (ch, payload) => {
        if (ch === 'lingxi:audio-delta') playedAudio.push(Buffer.from(payload, 'base64').toString('utf8'));
      },
      onChange: () => {},
      intentFetch: async () => ({
        ok: true,
        json: async () => ({ choices: [{ message: { content: '{"decision":"selection"}' } }] }),
      }),
      onToolCall: () => { toolCalled += 1; },
      grabSelection: (signal) => {
        receivedSignal = signal;
        return new Promise((r) => { releaseProbe = r; });
      },
    });
    await orch.startSession({ wakeReply: true });
    feedServer({ type: 'input_audio_buffer.speech_started' });
    feedServer({ type: 'input_audio_buffer.committed' });
    feedServer({ type: 'response.created', response: { id: 'r_spec' } });
    // ASR 到达，userText 已非空，原生工具触发后进入 awaitingSelection = true
    feedServer({ type: 'conversation.item.input_audio_transcription.completed', transcript: '帮我看一下我选中的这段文字' });
    feedServer({ type: 'response.function_call_arguments.done', call_id: 'sel_spec', name: 'read_active_selection', arguments: '{}' });
    // 等待期间服务端吐出抢答音频、字幕和 board_review 工具调用 → 必须全部拦截！
    feedServer({ type: 'response.output_audio.delta', response_id: 'r_spec', delta: Buffer.from('SPEC_AUDIO').toString('base64') });
    feedServer({ type: 'response.output_audio_transcript.done', response_id: 'r_spec', transcript: '抢答错话' });
    qwen.emit('tool_call', 'call_1', 'board_review', {});
    assert.equal(playedAudio.length, 0, 'awaitingSelection 期间即使 userText 非空也不得放音');
    assert.equal(toolCalled, 0, 'awaitingSelection 期间不得执行抢答工具调用');
    assert.equal(orch.getTranscripts().some((t) => t.text.includes('抢答错话')), false);

    // 用户中途开口打断 → 必须 abort 探测并丢弃迟到返回
    await tick();
    feedServer({ type: 'input_audio_buffer.speech_started' });
    assert.equal(receivedSignal?.aborted, true, '打断时必须触发 AbortSignal 中止探测');
    releaseProbe({ type: 'text', reason: 'ok', content: 'LATE_STALE', truncated: false, windowTitle: 'A', processName: 'a.exe', latencyMs: 200 });
    await tick();
    assert.equal(wire.some((e) => e.type === 'conversation.item.create' && e.item?.content?.[0]?.text?.includes('LATE_STALE')), false, '迟到结果必须被丢弃');
    await orch.stopSession();
  }

  // O7：从未注入过选区的会话，泛指短问确认 no_selection 时允许回归普通聊天；无关问句 0 抓取
  {
    const { qwen, feedServer, wire } = makeQwenHarness();
    const playedAudio = [];
    let grabCalls = 0;

    const orch = new LingxiOrchestrator({
      loadConfig: baseConfig,
      memory: { buildGreetingSystemPrompt: () => 'BASE', appendSessionSummary: () => {} },
      createProvider: () => qwen,
      send: (ch, payload) => {
        if (ch === 'lingxi:audio-delta') playedAudio.push(Buffer.from(payload, 'base64').toString('utf8'));
      },
      onChange: () => {},
      intentFetch: async () => ({
        ok: true,
        json: async () => ({ choices: [{ message: { content: '{"decision":"selection"}' } }] }),
      }),
      grabSelection: async () => {
        grabCalls += 1;
        return { type: 'none', reason: 'no_selection', windowTitle: 'Chrome', processName: 'chrome.exe', latencyMs: 12 };
      },
    });
    await orch.startSession({ wakeReply: true });

    // 无关问句：0 次抓取
    for (const q of ['这周星期几放假', '帮我看一下明天的天气', '今天天气怎么样？', '帮我看一下看板']) {
      feedServer({ type: 'input_audio_buffer.speech_started' });
      feedServer({ type: 'conversation.item.input_audio_transcription.completed', transcript: q });
      feedServer({ type: 'response.done', response: { id: 'r_' + q, status: 'completed' } });
    }
    assert.equal(grabCalls, 0, '无关问句必须 0 抓取');

    // 普通聊天“这是什么意思”（模型未调只读工具）→ 0 次抓取，放行普通聊天
    feedServer({ type: 'input_audio_buffer.speech_started' });
    feedServer({ type: 'response.created', response: { id: 'r_chat' } });
    feedServer({ type: 'response.output_audio.delta', response_id: 'r_chat', delta: Buffer.from('CHAT_OK').toString('base64') });
    feedServer({ type: 'conversation.item.input_audio_transcription.completed', transcript: '这是什么意思' });
    await tick();
    feedServer({ type: 'response.output_audio_transcript.done', response_id: 'r_chat', transcript: '你指的是刚才聊的那个概念吗？' });
    feedServer({ type: 'response.done', response: { id: 'r_chat', status: 'completed' } });
    assert.equal(grabCalls, 0);
    assert.deepEqual(playedAudio, ['CHAT_OK']);

    // 模型主动调用 read_active_selection 但确实无选区 → 执行 1 次抓取，返回 empty 工具结果
    feedServer({ type: 'input_audio_buffer.speech_started' });
    feedServer({ type: 'conversation.item.input_audio_transcription.completed', transcript: '这是什么意思' });
    feedServer({ type: 'response.function_call_arguments.done', call_id: 'call_empty_1', name: 'read_active_selection', arguments: '{}' });
    await tick(60);
    assert.equal(grabCalls, 1);
    const emptyOut = wire.find((m) => m.type === 'conversation.item.create' && m.item?.type === 'function_call_output' && m.item?.call_id === 'call_empty_1');
    const emptyPayload = emptyOut ? JSON.parse(emptyOut.item.output) : null;
    assert.ok(emptyPayload && emptyPayload.ok === false && emptyPayload.reason === 'no_selection');
    await orch.stopSession();
  }

  // O6：文件动作（打开我选中的文件 / 复制路径 / 排他副本 / 总结 / 两段确认 trashItem / busy 不复用旧文件）
  {
    const opened = [];
    const trashed = [];
    const copiedDests = [];
    let clipText = '';
    const actions = new SelectionFileActions({
      openPath: async (p) => { opened.push(p); return ''; },
      trashItem: async (p) => { trashed.push(p); },
      writeClipboardText: (t) => { clipText = t; },
      copyFile: async (_src, dest) => {
        if (dest.endsWith('-副本.md')) {
          const e = new Error('exists');
          e.code = 'EEXIST';
          throw e;
        }
        copiedDests.push(dest);
      },
      stat: async () => ({ isFile: () => true, size: 64 }),
      readFile: async () => Buffer.from('# 纪要\n周五发版。', 'utf8'),
      grabSelection: async () => ({
        type: 'files',
        reason: 'ok',
        paths: ['C:\\Users\\Test\\Desktop\\会议纪要.md'],
        skippedSensitive: 0,
        windowTitle: '桌面',
        processName: 'explorer.exe',
        latencyMs: 15,
      }),
    });

    assert.equal((await actions.match('打开我选中的文件')()).ok, true);
    assert.deepEqual(opened, ['C:\\Users\\Test\\Desktop\\会议纪要.md']);

    assert.equal((await actions.match('复制它的路径')()).ok, true);
    assert.equal(clipText, 'C:\\Users\\Test\\Desktop\\会议纪要.md');

    assert.equal((await actions.match('复制一份')()).ok, true);
    assert.equal(copiedDests[0].endsWith('会议纪要-副本2.md'), true, '已有副本时必须排他递增不覆盖');

    const sumRes = await actions.match('总结这个文件')();
    assert.equal(sumRes.ok, true);
    assert.ok(sumRes.summaryContext.includes('周五发版'));

    // 删除强制两段确认，仅调 trashItem；若确认前外部改选或文件身份变化必须拒绝删除
    const askDel = await actions.match('删掉它')();
    assert.equal(askDel.ok, true);
    assert.ok(askDel.message.includes('会议纪要.md'));
    assert.equal(trashed.length, 0);
    await actions.match('确认删除')();
    assert.deepEqual(trashed, ['C:\\Users\\Test\\Desktop\\会议纪要.md']);

    // CO-018 r3 回归：二次确认前外部选区从 first.txt 改为 second.txt、增加被过滤项（skippedSensitive>0）或文件 mtime 变化时，必须整批拒绝删除
    let switchedFile = 'C:\\fixture\\first.txt';
    let fileMtime = 1000;
    let skippedCount = 0;
    const switchedTrashed = [];
    const switchAct = new SelectionFileActions({
      openPath: async () => '',
      trashItem: async (p) => { switchedTrashed.push(p); },
      writeClipboardText: () => {},
      stat: async () => ({ isFile: () => true, isSymbolicLink: () => false, size: 10, dev: 1, ino: 2, mtimeMs: fileMtime }),
      grabSelection: async () => ({
        type: 'files', reason: 'ok', paths: [switchedFile], skippedSensitive: skippedCount,
        windowTitle: '桌面', processName: 'explorer.exe', latencyMs: 5,
      }),
    });
    assert.equal((await switchAct.match('删掉它')()).ok, true);
    switchedFile = 'C:\\fixture\\second.txt';
    const rej1 = await switchAct.match('确认删除')();
    assert.equal(rej1.ok, false, '改选后确认删除必须拒绝');
    assert.equal(switchedTrashed.length, 0);

    // 确认前选区变为 A + 被过滤项（skippedSensitive=1），paths 仍是 [A] 也必须拒绝
    assert.equal((await switchAct.match('删掉它')()).ok, true);
    skippedCount = 1;
    const rejFiltered = await switchAct.match('确认删除')();
    assert.equal(rejFiltered.ok, false, '含被过滤项时确认删除必须整批拒绝');
    assert.equal(switchedTrashed.length, 0);
    skippedCount = 0;

    // 申请删除时若已含被过滤项，直接整批拒绝
    skippedCount = 1;
    assert.equal((await switchAct.match('删掉它')()).ok, false, '申请删除时含被过滤项必须整批拒绝');
    skippedCount = 0;

    // 同路径但文件身份（mtimeMs）发生变化也必须拒绝
    assert.equal((await switchAct.match('删掉它')()).ok, true);
    fileMtime = 2000;
    const rej2 = await switchAct.match('确认删除')();
    assert.equal(rej2.ok, false, '文件身份变化后确认删除必须拒绝');
    assert.equal(switchedTrashed.length, 0);

    // CO-018 r3 回归（迁移至 CO-027 原生工具）：tool_call 的 response.done 早于只读结果到达时，回退空选区本地收尾后仍须完整收尾（finalized=true, responsePending=false）
    {
      const { qwen, feedServer } = makeQwenHarness();
      let releaseEarly;
      const earlyOrch = new LingxiOrchestrator({
        loadConfig: baseConfig,
        memory: { buildGreetingSystemPrompt: () => 'BASE', appendSessionSummary: () => {} },
        createProvider: () => qwen,
        send: () => {},
        onChange: () => {},
        intentFetch: async () => ({
          ok: true,
          json: async () => ({ choices: [{ message: { content: '{"decision":"selection"}' } }] }),
        }),
        grabSelection: () => new Promise((r) => { releaseEarly = r; }),
      });
      await earlyOrch.startSession({ wakeReply: true });
      feedServer({ type: 'input_audio_buffer.speech_started' });
      feedServer({ type: 'input_audio_buffer.committed' });
      feedServer({ type: 'response.created', response: { id: 'early_tool' } });
      feedServer({ type: 'conversation.item.input_audio_transcription.completed', transcript: '这是什么意思' });
      feedServer({ type: 'response.function_call_arguments.done', call_id: 'call_early_1', name: 'read_active_selection', arguments: '{}' });
      feedServer({ type: 'response.done', response: { id: 'early_tool', status: 'completed' } });
      await tick();
      releaseEarly({ type: 'none', reason: 'no_selection', windowTitle: 'fixture', processName: 'fixture', latencyMs: 12 });
      await tick(60);
      assert.equal(earlyOrch.currentTurn?.finalized ?? true, true, '早到 response.done 回退空选区本地收尾后必须收尾');
      assert.equal(earlyOrch.responsePending, false, 'responsePending 必须归零');
      await earlyOrch.stopSession();
    }

    // busy 时绝不沿用旧文件
    let busyOpenCount = 0;
    const busyActions = new SelectionFileActions({
      openPath: async () => { busyOpenCount += 1; return ''; },
      trashItem: async () => {},
      writeClipboardText: () => {},
      grabSelection: async () => ({ type: 'none', reason: 'busy', windowTitle: '', processName: '', latencyMs: 1 }),
    });
    busyActions.setSelection({ type: 'files', reason: 'ok', paths: ['C:\\old.txt'], skippedSensitive: 0, windowTitle: '桌面', processName: 'explorer.exe', latencyMs: 5 });
    assert.equal((await busyActions.match('打开我选中的文件')()).ok, false);
    assert.equal(busyOpenCount, 0);
  }

  // CO-015/017 慢响应 750ms 归属 + readReceipt/reports.play 空选区播报回归
  {
    const { qwen, wire, feedServer } = makeQwenHarness();
    const playedAudio = [];
    const lateOrch = new LingxiOrchestrator({
      loadConfig: baseConfig,
      memory: { buildGreetingSystemPrompt: () => 'BASE', appendSessionSummary: () => {} },
      createProvider: () => qwen,
      send: (ch, payload) => {
        if (ch === 'lingxi:audio-delta') playedAudio.push(Buffer.from(payload, 'base64').toString('utf8'));
      },
      onChange: () => {},
      grabSelection: async () => ({
        type: 'text',
        reason: 'ok',
        content: '篮子里有七十三个苹果，十六个梨。',
        truncated: false,
        windowTitle: 'Test',
        processName: 'electron.exe',
        latencyMs: 25,
      }),
    });
    await lateOrch.startSession({ wakeReply: true });
    feedServer({ type: 'input_audio_buffer.speech_started' });
    feedServer({ type: 'input_audio_buffer.committed' });
    feedServer({ type: 'conversation.item.input_audio_transcription.completed', transcript: '请问，我选中的这段文字里有多少个苹果？' });
    // 通过 submitSelectionSummary 验证 750ms 迟到旧响应归属拦截（CO-015 r6 / qwen-omni replaceResponseWithText）
    lateOrch.submitSelectionSummary('篮子里有七十三个苹果，十六个梨。', '请问，我选中的这段文字里有多少个苹果？');
    await new Promise((r) => setTimeout(r, 750));
    const selItems = () => wire.filter((e) => e.type === 'conversation.item.create' && e.item?.content?.[0]?.text?.includes('七十三个苹果'));
    assert.equal(selItems().length, 0);
    feedServer({ type: 'response.created', response: { id: 'resp_late_wrong' } });
    feedServer({ type: 'response.output_audio.delta', response_id: 'resp_late_wrong', delta: Buffer.from('WRONG').toString('base64') });
    feedServer({ type: 'response.done', response: { id: 'resp_late_wrong', status: 'completed' } });
    assert.equal(selItems().length, 1);
    feedServer({ type: 'response.created', response: { id: 'resp_late_right' } });
    feedServer({ type: 'response.output_audio.delta', response_id: 'resp_late_right', delta: Buffer.from('RIGHT').toString('base64') });
    feedServer({ type: 'response.done', response: { id: 'resp_late_right', status: 'completed' } });
    assert.deepEqual(playedAudio, ['RIGHT']);
    await lateOrch.stopSession();
  }

  console.log('[test-selection-grabber] PASS all CO-017 r3 + AG17-R4 offline cases (O1-O7, zero clipboard touch)');
}

run().catch((err) => {
  console.error('[test-selection-grabber] FAIL:', err);
  process.exit(1);
});
