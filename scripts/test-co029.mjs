import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function loadTs(relPath) {
  const out = await esbuild.build({
    entryPoints: [path.join(root, relPath)],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    banner: {
      js: `import { createRequire as __cr } from 'node:module'; const require = __cr(${JSON.stringify(path.join(root, 'package.json'))});`,
    },
    external: ['electron', 'koffi', 'sherpa-onnx-node'],
  });
  const code = out.outputFiles[0].text;
  return import(`data:text/javascript;base64,${Buffer.from(code).toString('base64')}`);
}

const qwenMod = await loadTs('electron/main/voice/qwen-omni.ts');
const orchMod = await loadTs('electron/main/orchestrator.ts');
const folderMod = await loadTs('electron/main/desktop/folder-reader.ts');

const { QwenOmniRealtimeProvider } = qwenMod;
const { LingxiOrchestrator } = orchMod;
const { readSelectedFolderChildren, buildLocalFolderChildrenSpeech } = folderMod;

function createHarness({ selProvider, intentHandler, playOutcome = 'played' } = {}) {
  const sent = [];
  const localPlayed = [];
  const audioPlayed = [];
  const capturedCallbacks = [];
  const intentRequests = [];
  let grabCalls = 0;

  const provider = new QwenOmniRealtimeProvider({ apiKey: 'offline' });
  provider.ws = { readyState: 1, send(raw) { sent.push(JSON.parse(raw)); }, close() { this.readyState = 3; }, once() {} };
  provider.autoReply = true;
  provider.connect = async () => {};
  provider.disconnect = async () => { provider.clearQueuedSelection(); provider.ws = null; };
  provider.synthesizeReceipt = async () => Buffer.alloc(48);
  const feed = (obj) => provider.handleServerMessage(JSON.stringify(obj));

  const intentFetch = async (url, init) => {
    const parsedBody = JSON.parse(init.body);
    const userPayload = JSON.parse(parsedBody.messages[1].content);
    intentRequests.push({ url, init, parsedBody, userPayload });
    if (intentHandler) return intentHandler({ url, init, parsedBody, userPayload });
    return { ok: true, json: async () => ({ choices: [{ message: { content: '{"decision":"selection"}' } }] }) };
  };

  const orch = new LingxiOrchestrator({
    loadConfig: () => ({ dashscopeApiKey: 'offline', projects: [], silenceTimeoutSec: 0 }),
    memory: { buildGreetingSystemPrompt: () => '', appendSessionSummary() {} },
    createProvider: () => provider,
    intentFetch,
    send(ch, payload) {
      if (ch === 'lingxi:audio-delta' && typeof payload === 'string') {
        audioPlayed.push(Buffer.from(payload, 'base64').toString('utf8'));
      }
    },
    onChange() {},
    freeTalkMode: 'server_vad',
    onReviewSpeech: () => null,
    onSelectionCaptured: (s) => capturedCallbacks.push(s),
    readReceipt: async (msg) => { localPlayed.push(msg); return Buffer.from('PCM'); },
    reports: {
      collecting: false, protected: false, replying: false, blocked: false,
      trace() {}, consume: () => false, takeFloor() {}, resetSession() {}, stop: () => 'idle', replyAudio() {},
      async play(msg, speak) {
        if (speak) await speak(new AbortController().signal);
        else localPlayed.push(msg);
        return playOutcome;
      },
    },
    grabSelection: async (signal) => {
      grabCalls += 1;
      return selProvider ? selProvider(grabCalls, signal) : {
        type: 'none', reason: 'no_selection', windowTitle: 'Desktop', processName: 'explorer.exe', latencyMs: 10,
      };
    },
  });

  return { provider, orch, feed, sent, localPlayed, audioPlayed, capturedCallbacks, intentRequests, getGrabCalls: () => grabCalls };
}

// ============================================================================
// Part A: P0 同会话重放（A -> B 改选、模型不调工具直接说旧 A 拦截、迟到回包、B 为空、闲聊/撤回、打断）
// ============================================================================
{
  let currentSel = {
    type: 'files', reason: 'ok', paths: ['C:\\Demo\\FOLDER_OLD_A_8811'],
    skippedSensitive: 0, totalSelected: 1, truncated: false,
    windowTitle: 'Desktop', processName: 'explorer.exe', latencyMs: 12,
  };
  let nextDecision = 'selection';
  const h = createHarness({
    selProvider: () => currentSel,
    intentHandler: async () => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: JSON.stringify({ decision: nextDecision }) } }] }),
    }),
  });
  await h.orch.startSession({ wakeReply: false });

  // Turn 1: 正常工具读 A
  h.feed({ type: 'input_audio_buffer.speech_started' });
  h.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '我现在选的是什么文件夹' });
  h.feed({ type: 'response.function_call_arguments.done', call_id: 't1_sel', name: 'read_active_selection', arguments: '{}' });
  await new Promise((r) => setTimeout(r, 30));
  h.feed({ type: 'response.created', response: { id: 'r1' } });
  h.feed({ type: 'response.output_audio.delta', response_id: 'r1', delta: Buffer.from('ANS_A_8811').toString('base64') });
  h.feed({ type: 'response.done', response: { id: 'r1', status: 'completed' } });
  assert.equal(h.getGrabCalls(), 1);
  assert.deepEqual(h.audioPlayed, ['ANS_A_8811']);

  // Turn 2: 改选 B，用户纠正重问，模型【不调工具】直接吐出旧 A 抢答音频与字幕 -> 必须 100% 拦截旧 A，重抓 B 并只播 B！
  currentSel = {
    type: 'files', reason: 'ok', paths: ['C:\\Demo\\FOLDER_NEW_B_8822'],
    skippedSensitive: 0, totalSelected: 1, truncated: false,
    windowTitle: 'Desktop', processName: 'explorer.exe', latencyMs: 12,
  };
  nextDecision = 'selection';
  h.audioPlayed.length = 0;
  h.feed({ type: 'input_audio_buffer.speech_started' });
  h.feed({ type: 'input_audio_buffer.committed' });
  h.feed({ type: 'response.created', response: { id: 'r2_stale_A' } });
  // 转写前抢答音频（旧 A）
  h.feed({ type: 'response.output_audio.delta', response_id: 'r2_stale_A', delta: Buffer.from('STALE_A_EARLY').toString('base64') });
  h.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '不是之前那个，刚刚重新选了，再看下' });
  // 转写后仍不调工具继续吐旧 A
  h.feed({ type: 'response.output_audio.delta', response_id: 'r2_stale_A', delta: Buffer.from('STALE_A_AFTER_ASR').toString('base64') });
  h.feed({ type: 'response.output_audio_transcript.done', response_id: 'r2_stale_A', transcript: '还是 FOLDER_OLD_A_8811' });
  await new Promise((r) => setTimeout(r, 35));
  // 核验只传了 { utterance }（绝不外发 prior_kind、旧文件名、路径或标题）
  const lastIntentReq = h.intentRequests.at(-1);
  assert.deepEqual(Object.keys(lastIntentReq.userPayload), ['utterance']);
  assert.equal(JSON.stringify(lastIntentReq.userPayload).includes('FOLDER_OLD_A_8811'), false);
  // 旧 A 结束 + 迟到音频
  h.feed({ type: 'response.done', response: { id: 'r2_stale_A', status: 'cancelled' } });
  h.feed({ type: 'response.output_audio.delta', response_id: 'r2_stale_A', delta: Buffer.from('LATE_STALE_A').toString('base64') });
  // 新 B 响应
  h.feed({ type: 'response.created', response: { id: 'r2_fresh_B' } });
  h.feed({ type: 'response.output_audio.delta', response_id: 'r2_fresh_B', delta: Buffer.from('FRESH_B_8822').toString('base64') });
  h.feed({ type: 'response.done', response: { id: 'r2_fresh_B', status: 'completed' } });
  assert.equal(h.getGrabCalls(), 2, 'must re-grab B when model skips tool');
  assert.deepEqual(h.audioPlayed, ['FRESH_B_8822'], 'stale A audio must never leak');
  assert.equal(JSON.stringify(h.orch.getTranscripts()).includes('还是 FOLDER_OLD_A_8811'), false);
  assert.ok(JSON.stringify(h.sent).includes('FOLDER_NEW_B_8822'));

  // Turn 3: B 为空且模型不调工具试图猜旧 B -> 零旧答泄露，本机诚实提示未选中
  currentSel = { type: 'none', reason: 'no_selection', windowTitle: 'Desktop', processName: 'explorer.exe', latencyMs: 10 };
  nextDecision = 'selection';
  h.audioPlayed.length = 0;
  h.localPlayed.length = 0;
  h.feed({ type: 'input_audio_buffer.speech_started' });
  h.feed({ type: 'input_audio_buffer.committed' });
  h.feed({ type: 'response.created', response: { id: 'r3_guess' } });
  h.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '现在这个是什么' });
  h.feed({ type: 'response.output_audio.delta', response_id: 'r3_guess', delta: Buffer.from('STALE_B_GUESS').toString('base64') });
  await new Promise((r) => setTimeout(r, 35));
  h.feed({ type: 'response.done', response: { id: 'r3_guess', status: 'cancelled' } });
  assert.equal(h.getGrabCalls(), 3);
  assert.deepEqual(h.audioPlayed, [], 'must not leak guessed B when empty');
  assert.equal(h.localPlayed.length, 1);
  assert.ok(h.localPlayed[0].includes('没有检测到'));

  // Turn 4: 跨宿主切到 notepad.exe 文字且模型不调工具 -> 重抓新文字并回答
  currentSel = { type: 'text', reason: 'ok', content: 'CROSS_HOST_TXT_9901', truncated: false, windowTitle: 'Note', processName: 'notepad.exe', latencyMs: 9 };
  nextDecision = 'selection';
  h.audioPlayed.length = 0;
  h.feed({ type: 'input_audio_buffer.speech_started' });
  h.feed({ type: 'input_audio_buffer.committed' });
  h.feed({ type: 'response.created', response: { id: 'r4_old' } });
  h.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '再看下这段字' });
  await new Promise((r) => setTimeout(r, 35));
  h.feed({ type: 'response.done', response: { id: 'r4_old', status: 'cancelled' } });
  h.feed({ type: 'response.created', response: { id: 'r4_new' } });
  h.feed({ type: 'response.output_audio.delta', response_id: 'r4_new', delta: Buffer.from('ANS_TXT_9901').toString('base64') });
  h.feed({ type: 'response.done', response: { id: 'r4_new', status: 'completed' } });
  assert.equal(h.getGrabCalls(), 4);
  assert.deepEqual(h.audioPlayed, ['ANS_TXT_9901']);

  // Turn 5: 撤回（verifier -> deny，无工具）即使有早到旧音频也必须丢弃，0 采集、0 旧音频泄露，且下一轮正常恢复
  nextDecision = 'deny';
  h.audioPlayed.length = 0;
  h.feed({ type: 'input_audio_buffer.speech_started' });
  h.feed({ type: 'response.created', response: { id: 'r5_withdraw_stale' } });
  h.feed({ type: 'response.output_audio.delta', response_id: 'r5_withdraw_stale', delta: Buffer.from('STALE_EGRET_LEAK').toString('base64') });
  h.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '我现在选中的叫什么？算了，当我没说。' });
  h.feed({ type: 'response.done', response: { id: 'r5_withdraw_stale', status: 'completed' } });
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(h.getGrabCalls(), 4, 'withdraw must not grab');
  assert.deepEqual(h.audioPlayed, [], 'withdraw must drop early stale audio');

  // Turn 6-8: 普通闲聊（verifier -> none，无工具）放行正常聊天；连续 2 轮普通闲聊后自动退出额外核验（第 3 轮 0 核验调用）
  nextDecision = 'none';
  const intentCountBeforeChat = h.intentRequests.length;
  for (let k = 1; k <= 3; k += 1) {
    h.audioPlayed.length = 0;
    h.feed({ type: 'input_audio_buffer.speech_started' });
    h.feed({ type: 'response.created', response: { id: `r_chat_${k}` } });
    h.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '今天天气怎么样' });
    h.feed({ type: 'response.output_audio.delta', response_id: `r_chat_${k}`, delta: Buffer.from(`WEATHER_${k}`).toString('base64') });
    h.feed({ type: 'response.done', response: { id: `r_chat_${k}`, status: 'completed' } });
    await new Promise((r) => setTimeout(r, 35));
    assert.deepEqual(h.audioPlayed, [`WEATHER_${k}`]);
  }
  assert.equal(h.getGrabCalls(), 4, 'chitchat must not grab');
  assert.equal(h.intentRequests.length - intentCountBeforeChat, 2, 'must stop extra verify after consecutive chitchat');

  await h.orch.stopSession();
}

// ============================================================================
// Part A2: CO-029 r4 核心反例 —— 同轮迟到工具（转写后 30ms）接管可响应 AbortSignal 的共用核验，绝不自杀
// ============================================================================
{
  let currentSel = {
    type: 'files', reason: 'ok', paths: ['C:\\Demo\\EGRET_A'],
    skippedSensitive: 0, totalSelected: 1, truncated: false,
    windowTitle: 'Desktop', processName: 'explorer.exe', latencyMs: 10,
  };
  const hLate = createHarness({
    selProvider: () => currentSel,
    intentHandler: ({ init }) =>
      new Promise((resolve, reject) => {
        const timer = setTimeout(() => {
          resolve({ ok: true, json: async () => ({ choices: [{ message: { content: '{"decision":"selection"}' } }] }) });
        }, 70);
        init.signal.addEventListener('abort', () => {
          clearTimeout(timer);
          reject(new Error('aborted'));
        }, { once: true });
      }),
  });
  await hLate.orch.startSession({ wakeReply: false });
  // Turn 1 建立读取上下文
  hLate.feed({ type: 'input_audio_buffer.speech_started' });
  hLate.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '选的是什么' });
  hLate.feed({ type: 'response.function_call_arguments.done', call_id: 'lt_1', name: 'read_active_selection', arguments: '{}' });
  await new Promise((r) => setTimeout(r, 110));
  hLate.feed({ type: 'response.created', response: { id: 'lt_r1' } });
  hLate.feed({ type: 'response.done', response: { id: 'lt_r1', status: 'completed' } });
  assert.equal(hLate.getGrabCalls(), 1);

  // Turn 2: 转写先到启动共用延迟核验，30ms 后同轮工具迟到 -> 复用同一核验（仅 1 次请求）、不中止、抓到 B 并回传工具结果
  currentSel = {
    type: 'files', reason: 'ok', paths: ['C:\\Demo\\SQUIRREL_B'],
    skippedSensitive: 0, totalSelected: 1, truncated: false,
    windowTitle: 'Desktop', processName: 'explorer.exe', latencyMs: 10,
  };
  const beforeIntent = hLate.intentRequests.length;
  hLate.feed({ type: 'input_audio_buffer.speech_started' });
  hLate.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '现在改选了什么' });
  await new Promise((r) => setTimeout(r, 30));
  hLate.feed({ type: 'response.function_call_arguments.done', call_id: 'lt_2', name: 'read_active_selection', arguments: '{}' });
  await new Promise((r) => setTimeout(r, 100));
  assert.equal(hLate.intentRequests.length - beforeIntent, 1, 'late tool must reuse shared intentPromise (single verify)');
  assert.equal(hLate.getGrabCalls(), 2, 'late tool must NOT abort shared verify and must grab B');
  const out2 = hLate.sent.find((m) => m.type === 'conversation.item.create' && m.item?.call_id === 'lt_2');
  assert.ok(out2 && JSON.parse(out2.item.output).untrusted_data.includes('SQUIRREL_B'));
  await hLate.orch.stopSession();
}

// ============================================================================
// Part A3: CO-029 r7 越界反例 —— 无工具兜底收到 path 绝不提权读父路径（0 采集 + 澄清）；有相符 path 工具才仅本机朗读路径
// ============================================================================
{
  let mode = 'selection';
  const hPath = createHarness({
    selProvider: () => ({
      type: 'files', reason: 'ok', paths: ['C:\\ScopeMock7521\\TargetFolder'],
      skippedSensitive: 0, totalSelected: 1, truncated: false,
      windowTitle: 'Desktop', processName: 'explorer.exe', latencyMs: 10,
    }),
    intentHandler: async () => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: JSON.stringify({ decision: mode }) } }] }),
    }),
  });
  await hPath.orch.startSession({ wakeReply: false });
  // Turn 1 建立上下文
  hPath.feed({ type: 'input_audio_buffer.speech_started' });
  hPath.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '选的是什么' });
  hPath.feed({ type: 'response.function_call_arguments.done', call_id: 'p1', name: 'read_active_selection', arguments: '{}' });
  await new Promise((r) => setTimeout(r, 30));
  hPath.feed({ type: 'response.created', response: { id: 'pr1' } });
  hPath.feed({ type: 'response.done', response: { id: 'pr1', status: 'completed' } });
  assert.equal(hPath.getGrabCalls(), 1);

  // Turn 2: 无工具时核验返回 path -> 严禁提权读父路径，0 采集，澄清文案不含 ScopeMock7521
  mode = 'path';
  hPath.localPlayed.length = 0;
  hPath.feed({ type: 'input_audio_buffer.speech_started' });
  hPath.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '这个文件夹叫什么' });
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(hPath.getGrabCalls(), 1, 'no-tool path must NOT grab or elevate to full parent path');
  assert.equal(hPath.localPlayed.length, 1);
  assert.equal(hPath.localPlayed[0].includes('ScopeMock7521'), false, 'parent path must never leak on no-tool path');

  // Turn 3: 明确有相符 detail="path" 工具且核验为 path -> 仅本机朗读完整路径，零出站
  hPath.localPlayed.length = 0;
  hPath.sent.length = 0;
  hPath.feed({ type: 'input_audio_buffer.speech_started' });
  hPath.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '它的完整路径是什么' });
  hPath.feed({ type: 'response.function_call_arguments.done', call_id: 'p3', name: 'read_active_selection', arguments: '{"detail":"path"}' });
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(hPath.getGrabCalls(), 2);
  assert.ok(hPath.localPlayed[0].includes('ScopeMock7521\\TargetFolder'));
  assert.equal(JSON.stringify(hPath.sent).includes('ScopeMock7521'), false);
  await hPath.orch.stopSession();
}

// ============================================================================
// Part B: P1 自建临时目录真实枚举（零项 / 超限 / 敏感 / 混合多选 / 普通文件 / 链接 / 零外泄 / 播放失败）
// ============================================================================
// 在项目根下建一次性临时测试目录（避开 AppData 敏感段），finally 中彻底清理
const tmpRoot = fs.mkdtempSync(path.join(root, '.co029-folder-test-'));
try {
  const emptyDir = path.join(tmpRoot, 'empty_dir');
  const normalDir = path.join(tmpRoot, 'normal_dir');
  const bigDir = path.join(tmpRoot, 'big_dir');
  const sensitiveOnlyDir = path.join(tmpRoot, 'sensitive_only');
  const regularFile = path.join(tmpRoot, 'note.txt');
  const junctionDir = path.join(tmpRoot, 'junction_to_normal');
  const nestedInJunction = path.join(junctionDir, 'sub_folder');

  fs.mkdirSync(emptyDir);
  fs.mkdirSync(normalDir);
  fs.mkdirSync(path.join(normalDir, 'sub_folder'));
  fs.writeFileSync(path.join(normalDir, 'UNIQUE_FOLDER_ENTRY_MARKER_9417.txt'), 'secret-body-never-read');
  fs.writeFileSync(path.join(normalDir, '.env'), 'API_KEY=123');
  fs.writeFileSync(path.join(normalDir, 'id_rsa.pem'), 'PRIVATE KEY');
  fs.writeFileSync(path.join(normalDir, '.hidden_note'), 'hidden');

  fs.mkdirSync(bigDir);
  for (let i = 1; i <= 35; i += 1) fs.writeFileSync(path.join(bigDir, `item_${String(i).padStart(2, '0')}.txt`), 'x');

  fs.mkdirSync(sensitiveOnlyDir);
  fs.writeFileSync(path.join(sensitiveOnlyDir, '.env'), 'K=1');
  fs.writeFileSync(path.join(sensitiveOnlyDir, 'my_secret.key'), 'K=2');

  fs.writeFileSync(regularFile, 'hello');
  // 创建真实 Windows 目录联接点（junction）
  execFileSync('cmd.exe', ['/c', 'mklink', '/J', junctionDir, normalDir], { stdio: 'ignore' });

  const makeSel = (p, extra = {}) => ({
    type: 'files', reason: 'ok', paths: [p], skippedSensitive: 0, totalSelected: 1, truncated: false,
    windowTitle: 'TestFolderWin', processName: 'explorer.exe', latencyMs: 8, ...extra,
  });

  // B1. 空目录
  const rEmpty = await readSelectedFolderChildren(makeSel(emptyDir));
  assert.equal(rEmpty.status, 'empty');
  assert.ok(buildLocalFolderChildrenSpeech(rEmpty).includes('空的'));

  // B2. 普通目录：过滤 .env / id_rsa.pem / .hidden_note，只留安全条目名与类型
  const rNorm = await readSelectedFolderChildren(makeSel(normalDir));
  assert.equal(rNorm.status, 'ok');
  assert.equal(rNorm.truncated, false);
  assert.equal(rNorm.filteredCount, 3);
  const names = rNorm.entries.map((e) => e.name).sort();
  assert.deepEqual(names, ['UNIQUE_FOLDER_ENTRY_MARKER_9417.txt', 'sub_folder']);
  const normSpeech = buildLocalFolderChildrenSpeech(rNorm);
  assert.ok(normSpeech.includes('UNIQUE_FOLDER_ENTRY_MARKER_9417.txt（文件）'));
  assert.ok(normSpeech.includes('sub_folder（文件夹）'));
  assert.ok(normSpeech.includes('未能安全确认，已跳过'), 'skipped note must be objective');
  assert.equal(normSpeech.includes('.env'), false);
  assert.equal(normSpeech.includes('id_rsa'), false);
  assert.equal(normSpeech.includes(tmpRoot), false, 'parent path must never appear in speech');
  assert.equal(buildLocalFolderChildrenSpeech({ status: 'aborted', entries: [], truncated: false, filteredCount: 0 }), '', 'aborted speech must stay silent');

  // B3. 超限目录（35 项 > 30）：截断且不把 30 说成总数
  const rBig = await readSelectedFolderChildren(makeSel(bigDir));
  assert.equal(rBig.status, 'ok');
  assert.equal(rBig.entries.length, 30);
  assert.equal(rBig.truncated, true);
  const bigSpeech = buildLocalFolderChildrenSpeech(rBig);
  assert.ok(bigSpeech.includes('前 30 项') && bigSpeech.includes('其余未展开'));
  assert.equal(bigSpeech.includes('共 30'), false);

  // B4. 全敏感目录
  const rSens = await readSelectedFolderChildren(makeSel(sensitiveOnlyDir));
  assert.equal(rSens.status, 'all_filtered');
  assert.equal(rSens.entries.length, 0);

  // B5. 混合多选 / 未知数量 / 截断选区 / 普通文件 / 根目录 / UNC / 联接点与祖先联接点
  assert.equal((await readSelectedFolderChildren(makeSel(normalDir, { totalSelected: 2, skippedSensitive: 1 }))).status, 'multi_or_unknown');
  assert.equal((await readSelectedFolderChildren(makeSel(normalDir, { totalSelected: undefined }))).status, 'multi_or_unknown');
  assert.equal((await readSelectedFolderChildren(makeSel(normalDir, { truncated: true }))).status, 'multi_or_unknown');
  assert.equal((await readSelectedFolderChildren(makeSel(regularFile))).status, 'not_directory');
  assert.equal((await readSelectedFolderChildren(makeSel('C:\\'))).status, 'sensitive_or_unsafe');
  assert.equal((await readSelectedFolderChildren(makeSel('\\\\server\\share\\dir'))).status, 'sensitive_or_unsafe');
  assert.equal((await readSelectedFolderChildren(makeSel(junctionDir))).status, 'reparse_or_link');
  assert.equal((await readSelectedFolderChildren(makeSel(nestedInJunction))).status, 'reparse_or_link');

  // B5b. CO-029 r4 属性不可用（null）Fail-Closed + 网络盘（4）/ 未知盘符（0）拒绝
  assert.equal(
    (await readSelectedFolderChildren(makeSel(normalDir), undefined, { getFileAttributes: () => null, getDriveType: () => 3 })).status,
    'sensitive_or_unsafe',
    'unavailable Windows attributes on target/ancestor must fail-closed',
  );
  const rPartialNull = await readSelectedFolderChildren(makeSel(normalDir), undefined, {
    getDriveType: () => 3,
    getFileAttributes: (p) => (p.includes('UNIQUE_FOLDER_ENTRY_MARKER_9417') ? null : 0x10),
  });
  assert.equal(rPartialNull.entries.some((e) => e.name.includes('UNIQUE_FOLDER_ENTRY_MARKER_9417')), false, 'child with null attrs must be filtered');
  assert.equal(
    (await readSelectedFolderChildren(makeSel(normalDir), undefined, { getDriveType: () => 4 })).status,
    'sensitive_or_unsafe',
    'network mapped drive (DRIVE_REMOTE=4) must be rejected before probing',
  );
  assert.equal(
    (await readSelectedFolderChildren(makeSel(normalDir), undefined, { getDriveType: () => 0 })).status,
    'sensitive_or_unsafe',
    'unknown drive type (0) must be rejected before probing',
  );

  // B6. 编排器端到端 detail="children"：零出站、零转录存档、零缓存为可操作目标、播放失败不报已读、错域与撤回零枚举
  const beforeEntries = fs.readdirSync(normalDir).sort();
  const hCh = createHarness({
    selProvider: () => makeSel(normalDir),
    intentHandler: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '{"decision":"children"}' } }] }) }),
  });
  await hCh.orch.startSession({ wakeReply: false });
  hCh.feed({ type: 'input_audio_buffer.speech_started' });
  hCh.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '这个文件夹里面有什么' });
  hCh.feed({ type: 'response.function_call_arguments.done', call_id: 'ch_1', name: 'read_active_selection', arguments: '{"detail":"children"}' });
  await new Promise((r) => setTimeout(r, 40));
  assert.equal(hCh.localPlayed.length, 1);
  assert.ok(hCh.localPlayed[0].includes('UNIQUE_FOLDER_ENTRY_MARKER_9417.txt'));
  assert.equal(JSON.stringify(hCh.sent).includes('UNIQUE_FOLDER_ENTRY_MARKER_9417'), false, 'children must NEVER go outbound');
  assert.equal(JSON.stringify(hCh.orch.getTranscripts()).includes('UNIQUE_FOLDER_ENTRY_MARKER_9417'), false, 'children must NEVER persist to transcripts');
  assert.equal(hCh.capturedCallbacks.length, 0, 'children must NEVER cache folder as actionable target');
  const chOut = hCh.sent.find((m) => m.type === 'conversation.item.create' && m.item?.call_id === 'ch_1');
  assert.deepEqual(JSON.parse(chOut.item.output), { ok: true, kind: 'folder_children', spokenLocally: true });
  // 确认零写操作
  assert.deepEqual(fs.readdirSync(normalDir).sort(), beforeEntries);
  await hCh.orch.stopSession();

  // 播放中断/不可用：不报已读
  const hChFail = createHarness({
    selProvider: () => makeSel(normalDir),
    playOutcome: 'unavailable',
    intentHandler: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '{"decision":"children"}' } }] }) }),
  });
  await hChFail.orch.startSession({ wakeReply: false });
  hChFail.feed({ type: 'input_audio_buffer.speech_started' });
  hChFail.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '里面有什么' });
  hChFail.feed({ type: 'response.function_call_arguments.done', call_id: 'ch_fail', name: 'read_active_selection', arguments: '{"detail":"children"}' });
  await new Promise((r) => setTimeout(r, 40));
  const chFailOut = hChFail.sent.find((m) => m.type === 'conversation.item.create' && m.item?.call_id === 'ch_fail');
  assert.deepEqual(JSON.parse(chFailOut.item.output), { ok: false, kind: 'folder_children', spokenLocally: false });
  await hChFail.orch.stopSession();

  // 只问名字（decision=selection）或路径（decision=path）时调用 detail=children -> 错域拒绝 0 枚举
  for (const [tag, dec] of [['name_only', 'selection'], ['path_only', 'path'], ['deny_only', 'deny']]) {
    const hMis = createHarness({
      selProvider: () => makeSel(normalDir),
      intentHandler: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: JSON.stringify({ decision: dec }) } }] }) }),
    });
    await hMis.orch.startSession({ wakeReply: false });
    hMis.feed({ type: 'input_audio_buffer.speech_started' });
    hMis.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '这个是什么' });
    hMis.feed({ type: 'response.function_call_arguments.done', call_id: 'mis_' + tag, name: 'read_active_selection', arguments: '{"detail":"children"}' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(hMis.getGrabCalls(), 0, `${tag} must NOT grab or enumerate`);
    await hMis.orch.stopSession();
  }
} finally {
  fs.rmSync(tmpRoot, { recursive: true, force: true });
}

console.log('[test-co029] PASS all P0 no-tool stale-answer guard + P1 real bounded folder-children enumeration cases');
