import assert from 'node:assert/strict';
import fs from 'node:fs';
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
  const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
  return import(url);
}

const qwenMod = await loadTs('electron/main/voice/qwen-omni.ts');
const orchMod = await loadTs('electron/main/orchestrator.ts');
const actionsMod = await loadTs('electron/main/desktop/actions.ts');

const { QwenOmniRealtimeProvider } = qwenMod;
const { LingxiOrchestrator, verifyReadIntent } = orchMod;
const { DesktopActions } = actionsMod;

// 1. 验证真实编译产物 dist/main/index.cjs 包含三类只读工具声明、受限参数与系统提示，且已移除肯定句白名单函数
const bundle = fs.readFileSync(path.join(root, 'dist/main/index.cjs'), 'utf8');
const decodedBundle = bundle.replace(/\\u([0-9a-fA-F]{4})/g, (_, h) => String.fromCharCode(parseInt(h, 16)));
for (const token of [
  'read_active_selection',
  'read_error_dialog',
  'read_active_window',
  'additionalProperties: false',
  '无工具结果严禁编造已读或已执行',
]) {
  assert.ok(decodedBundle.includes(token), `dist/main/index.cjs missing expected CO-027 token: ${token}`);
}
for (const removed of ['classifyWindowOcrIntent', 'isExplicitDialogUtterance', 'isExplicitSelectionUtterance', 'isSelectionReferenceUtterance']) {
  assert.equal(bundle.includes(removed), false, `Old affirmative whitelist symbol still in bundle: ${removed}`);
}

// 验证 DesktopActions.handle 不再抢占“看一下当前打开的报表”等只读表达
const da = new DesktopActions({ call: async () => ({}) }, () => undefined);
for (const q of [
  '看一下当前打开的报表',
  '帮我读一下这个聊天框的文件',
  '我现在选取的是什么文件',
  '那我现在选取了什么路径',
  '这是什么',
  'what is this',
  '呢个系咩',
]) {
  assert.equal(da.handle(q, true), null, `DesktopActions must not hijack read-only utterance: ${q}`);
}

// 2. 构建真实 QwenOmniRealtimeProvider + LingxiOrchestrator 内存 WS 联调环境
function inferTestDecision(utterance) {
  if (/路径/.test(utterance)) return 'path';
  if (/弹窗|弹错/.test(utterance)) return 'dialog';
  if (/聊天/.test(utterance)) return 'chat';
  if (/报表/.test(utterance)) return 'report';
  if (/窗口/.test(utterance)) return 'window';
  return 'selection';
}

function createHarness({ playOutcome = 'played', ocrDelayMs = 0, selResult = null, dlgResult = null, intentHandler, configOverride } = {}) {
  const sent = [];
  const localPlayed = [];
  const cloudReceipts = [];
  const audioPlayed = [];
  const traces = [];
  const intentRequests = [];
  let selCalls = 0, dlgCalls = 0, ocrCalls = 0, compCalls = 0, assignCalls = 0;
  let lastSignal = null;

  const intentFetch = async (url, init) => {
    const parsedBody = JSON.parse(init.body);
    const userPayload = JSON.parse(parsedBody.messages[1].content);
    intentRequests.push({ url, init, parsedBody, userPayload });
    if (intentHandler) return intentHandler({ url, init, parsedBody, userPayload });
    return {
      ok: true,
      json: async () => ({
        choices: [{ message: { content: JSON.stringify({ decision: inferTestDecision(userPayload.utterance) }) } }],
      }),
    };
  };

  const provider = new QwenOmniRealtimeProvider({ apiKey: 'offline-test' });
  provider.ws = {
    readyState: 1,
    send(raw) { sent.push(JSON.parse(raw)); },
    close() { this.readyState = 3; },
    once() {},
  };
  provider.autoReply = true;
  provider.connect = async () => {};
  provider.disconnect = async () => {
    provider.clearQueuedSelection();
    provider.ws = null;
  };
  provider.synthesizeReceipt = async (msg) => {
    cloudReceipts.push(msg);
    return Buffer.alloc(48);
  };
  const feed = (obj) => provider.handleServerMessage(JSON.stringify(obj));

  const orch = new LingxiOrchestrator({
    loadConfig: () => ({ dashscopeApiKey: 'offline', projects: [], silenceTimeoutSec: 0, ...(configOverride || {}) }),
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
    onComputer: () => { compCalls += 1; return { ok: true, message: 'NO' }; },
    onToolCall: (_id, name, _args, respond) => {
      if (name === 'assign_coding_task') assignCalls += 1;
      respond(JSON.stringify({ ok: false, message: 'SHOULD_NOT_RUN' }));
    },
    readReceipt: async (msg) => { localPlayed.push(msg); return Buffer.from('PCM'); },
    reports: {
      collecting: false,
      protected: false,
      replying: false,
      blocked: false,
      trace(s) { traces.push(s); },
      consume: () => false,
      takeFloor() {},
      resetSession() {},
      stop: () => 'idle',
      replyAudio() {},
      async play(msg, speak) {
        if (speak) await speak(new AbortController().signal);
        else localPlayed.push(msg);
        return playOutcome;
      },
    },
    grabSelection: async (signal) => {
      selCalls += 1;
      lastSignal = signal;
      return (
        selResult ?? {
          type: 'files',
          reason: 'ok',
          paths: ['C:\\Users\\Demo\\Desktop\\季度报表.xlsx'],
          skippedSensitive: 0,
          windowTitle: '桌面',
          processName: 'explorer.exe',
          latencyMs: 18,
        }
      );
    },
    readErrorDialog: async (signal) => {
      dlgCalls += 1;
      lastSignal = signal;
      return (
        dlgResult ?? {
          type: 'dialog',
          reason: 'ok',
          title: '位置不可用',
          content: 'C:\\Users\\Demo\\Desktop\\test 不可用，错误码 0x80070002',
          truncated: false,
          nodeCount: 4,
          processName: 'explorer.exe',
          latencyMs: 22,
        }
      );
    },
    readWindowOcr: async (signal) => {
      ocrCalls += 1;
      lastSignal = signal;
      if (ocrDelayMs > 0) await new Promise((r) => setTimeout(r, ocrDelayMs));
      return {
        type: 'window_text',
        reason: 'ok',
        stage: 'ok',
        content: 'UNIQUE_L2_SECRET_MARKER_7319 合同.pdf 1.2MB 已发送',
        truncated: false,
        maskedDraftCount: 1,
        inspectedCount: 2,
        width: 800,
        height: 600,
        processName: 'QQ.exe',
        latencyMs: 120,
      };
    },
  });

  return {
    provider,
    orch,
    feed,
    sent,
    localPlayed,
    cloudReceipts,
    audioPlayed,
    traces,
    intentRequests,
    stats: () => ({ selCalls, dlgCalls, ocrCalls, compCalls, assignCalls }),
    getLastSignal: () => lastSignal,
  };
}

// 2a. 普通聊天、单纯唤醒、无工具请求 -> 0 采集（绝不开口自动抓取）
{
  const h = createHarness();
  await h.orch.startSession({ wakeReply: false });
  for (const text of ['灵犀', '明天天气怎么样', '报表是什么']) {
    h.feed({ type: 'input_audio_buffer.speech_started' });
    h.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: text });
    await new Promise((r) => setTimeout(r, 20));
  }
  assert.deepEqual(h.stats(), { selCalls: 0, dlgCalls: 0, ocrCalls: 0, compCalls: 0, assignCalls: 0 });
  await h.orch.stopSession();
}

// 2b. 原话 + 英语 + 粤语短句通过原生工具调用触发（早到/晚到均可），L0 返回不可信数据触发回答；选区为空时不扩窗
{
  const h = createHarness();
  await h.orch.startSession({ wakeReply: false });
  for (const [idx, text] of [
    '我现在选取的是什么文件',
    '那我现在选取了什么路径',
    '我现在选的是什么文件',
    '这是什么',
    'what is this',
    '呢个系咩',
  ].entries()) {
    const before = h.sent.length;
    const isPath = text.includes('路径');
    const argsJson = isPath ? '{"detail":"path"}' : '{}';
    h.feed({ type: 'input_audio_buffer.speech_started' });
    // 奇数轮工具早于转写，偶数轮转写早于工具
    if (idx % 2 === 1) {
      h.feed({ type: 'response.function_call_arguments.done', call_id: `sel_${idx}`, name: 'read_active_selection', arguments: argsJson });
      h.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: text });
    } else {
      h.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: text });
      h.feed({ type: 'response.function_call_arguments.done', call_id: `sel_${idx}`, name: 'read_active_selection', arguments: argsJson });
    }
    await new Promise((r) => setTimeout(r, 30));
    const added = h.sent.slice(before);
    const out = added.find((m) => m.type === 'conversation.item.create' && m.item?.type === 'function_call_output');
    assert.ok(out, `Missing tool output for: ${text}`);
    const parsed = JSON.parse(out.item.output);
    assert.equal(parsed.ok, true, text);
    if (isPath) {
      assert.equal(parsed.spokenLocally, true);
      assert.ok(h.localPlayed.at(-1)?.includes('季度报表.xlsx'));
    } else {
      assert.ok(parsed.untrusted_data.includes('季度报表.xlsx'));
      // 收到合法回复解除 6s 守卫
      h.feed({ type: 'response.created', response: { id: `r_${idx}` } });
      h.feed({ type: 'response.audio_transcript.done', response_id: `r_${idx}`, transcript: '已读到季度报表' });
      h.feed({ type: 'response.done', response: { id: `r_${idx}`, status: 'completed' } });
    }
  }
  assert.equal(h.stats().selCalls, 6);
  assert.equal(h.stats().ocrCalls, 0);
  await h.orch.stopSession();

  // 选区为空：本地简短提示，绝不扩窗到 OCR
  const hEmpty = createHarness({
    selResult: { type: 'none', reason: 'no_selection', windowTitle: '桌面', processName: 'explorer.exe', latencyMs: 10 },
  });
  await hEmpty.orch.startSession({ wakeReply: false });
  hEmpty.feed({ type: 'input_audio_buffer.speech_started' });
  hEmpty.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '这是什么' });
  hEmpty.feed({ type: 'response.function_call_arguments.done', call_id: 'sel_empty', name: 'read_active_selection', arguments: '{}' });
  await new Promise((r) => setTimeout(r, 30));
  assert.equal(hEmpty.stats().selCalls, 1);
  assert.equal(hEmpty.stats().ocrCalls, 0);
  assert.equal(hEmpty.localPlayed.length, 1);
  assert.equal(hEmpty.sent.filter((m) => m.type === 'response.create').length, 0, 'Empty selection must not trigger cloud reply');
  await hEmpty.orch.stopSession();
}

// 2c. 非法参数、否定/引述、纯唤醒拦截 + 同轮重复调用 & 操作工具并发/串行互斥
{
  const h = createHarness();
  await h.orch.startSession({ wakeReply: false });

  // 非法参数全部拒收
  h.feed({ type: 'input_audio_buffer.speech_started' });
  h.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '帮我读一下这个聊天框的文件' });
  for (const [cid, name, args] of [
    ['bad1', 'read_active_selection', '{"path":"C:\\\\secret"}'],
    ['bad2', 'read_error_dialog', '{"hwnd":1234}'],
    ['bad3', 'read_active_window', '{"kind":"fullscreen"}'],
    ['bad4', 'read_active_window', '{"kind":"chat","text":"inject"}'],
  ]) {
    h.feed({ type: 'response.function_call_arguments.done', call_id: cid, name, arguments: args });
  }
  await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(h.stats(), { selCalls: 0, dlgCalls: 0, ocrCalls: 0, compCalls: 0, assignCalls: 0 });

  // 纯唤醒拦截（零核验、零采集）
  h.feed({ type: 'input_audio_buffer.speech_started' });
  h.feed({ type: 'response.function_call_arguments.done', call_id: 'wake_only', name: 'read_active_window', arguments: '{"kind":"chat"}' });
  h.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '灵犀' });
  await new Promise((r) => setTimeout(r, 25));
  assert.deepEqual(h.stats(), { selCalls: 0, dlgCalls: 0, ocrCalls: 0, compCalls: 0, assignCalls: 0 });
  assert.equal(h.intentRequests.length, 0, 'pure wake word must not invoke intent verifier');

  // 同轮只读工具 + 重复只读 + operate_computer + assign_coding_task 全部互斥
  h.feed({ type: 'input_audio_buffer.speech_started' });
  h.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '这个报错弹窗什么意思' });
  h.feed({ type: 'response.function_call_arguments.done', call_id: 'dlg_1', name: 'read_error_dialog', arguments: '{}' });
  h.feed({ type: 'response.function_call_arguments.done', call_id: 'dlg_dup', name: 'read_error_dialog', arguments: '{}' });
  h.feed({ type: 'response.function_call_arguments.done', call_id: 'comp_1', name: 'operate_computer', arguments: '{"action":"open","target":"calc"}' });
  h.feed({ type: 'response.function_call_arguments.done', call_id: 'assign_1', name: 'assign_coding_task', arguments: '{"instruction":"hack"}' });
  await new Promise((r) => setTimeout(r, 30));
  assert.deepEqual(h.stats(), { selCalls: 0, dlgCalls: 1, ocrCalls: 0, compCalls: 0, assignCalls: 0 });
  await h.orch.stopSession();
}

// 2d. L2 read_active_window 零泄露 + 真实播放确认（成功回 spokenLocally=true，失败回 false 且不退云语音）
{
  const hOk = createHarness({ playOutcome: 'played' });
  await hOk.orch.startSession({ wakeReply: false });
  hOk.feed({ type: 'input_audio_buffer.speech_started' });
  hOk.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '帮我读一下这个聊天框的文件' });
  hOk.feed({ type: 'response.function_call_arguments.done', call_id: 'win_ok', name: 'read_active_window', arguments: '{"kind":"chat"}' });
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(hOk.stats().ocrCalls, 1);
  assert.equal(hOk.localPlayed.length, 1);
  assert.ok(hOk.localPlayed[0].includes('UNIQUE_L2_SECRET_MARKER_7319'));
  assert.ok(hOk.localPlayed[0].includes('仅见文件卡片未读正文'));
  assert.equal(hOk.cloudReceipts.length, 0);
  // 独特标记绝不能出现在任何出站 WS 包或对话历史中
  assert.equal(JSON.stringify(hOk.sent).includes('UNIQUE_L2_SECRET_MARKER_7319'), false, 'L2 secret leaked to wire!');
  assert.equal(JSON.stringify(hOk.orch.getTranscripts()).includes('UNIQUE_L2_SECRET_MARKER_7319'), false, 'L2 secret leaked to transcripts!');
  assert.equal(hOk.sent.filter((m) => m.type === 'response.create').length, 0, 'L2 must not trigger second cloud speech');
  const winOut = hOk.sent.find((m) => m.type === 'conversation.item.create' && m.item?.call_id === 'win_ok');
  assert.equal(JSON.parse(winOut.item.output).ok, true);
  assert.equal(JSON.parse(winOut.item.output).spokenLocally, true);
  await hOk.orch.stopSession();

  // 播报失败（unavailable）：绝不回已播、绝不退云语音、给出无正文可见反馈
  const hFail = createHarness({ playOutcome: 'unavailable' });
  await hFail.orch.startSession({ wakeReply: false });
  hFail.feed({ type: 'input_audio_buffer.speech_started' });
  hFail.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '帮我读一下这个聊天框的文件' });
  hFail.feed({ type: 'response.function_call_arguments.done', call_id: 'win_fail', name: 'read_active_window', arguments: '{"kind":"chat"}' });
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(hFail.cloudReceipts.length, 0);
  assert.equal(JSON.stringify(hFail.sent).includes('UNIQUE_L2_SECRET_MARKER_7319'), false);
  assert.equal(JSON.stringify(hFail.orch.getTranscripts()).includes('UNIQUE_L2_SECRET_MARKER_7319'), false);
  const failOut = hFail.sent.find((m) => m.type === 'conversation.item.create' && m.item?.call_id === 'win_fail');
  assert.equal(JSON.parse(failOut.item.output).ok, false);
  assert.equal(JSON.parse(failOut.item.output).spokenLocally, false);
  assert.ok(hFail.orch.getTranscripts().some((t) => t.role === 'system' && t.text.includes('窗口原文未存档')));
  await hFail.orch.stopSession();
}

// 2e. 采集中打断中止 + 6 秒无回复守卫恢复聆听与下一轮可用
{
  const hAbort = createHarness({ ocrDelayMs: 60 });
  await hAbort.orch.startSession({ wakeReply: false });
  hAbort.feed({ type: 'input_audio_buffer.speech_started' });
  hAbort.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '读一下当前窗口' });
  hAbort.feed({ type: 'response.function_call_arguments.done', call_id: 'win_abort', name: 'read_active_window', arguments: '{}' });
  await new Promise((r) => setTimeout(r, 15));
  hAbort.feed({ type: 'input_audio_buffer.speech_started' }); // 用户打断
  assert.equal(hAbort.getLastSignal().aborted, true);
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(hAbort.localPlayed.length, 0, 'Aborted OCR must not play stale speech');
  await hAbort.orch.stopSession();

  const hTimeout = createHarness();
  await hTimeout.orch.startSession({ wakeReply: false });
  hTimeout.feed({ type: 'input_audio_buffer.speech_started' });
  hTimeout.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '我现在选取的是什么文件' });
  hTimeout.feed({ type: 'response.function_call_arguments.done', call_id: 'sel_to', name: 'read_active_selection', arguments: '{}' });
  await new Promise((r) => setTimeout(r, 6250));
  assert.equal(hTimeout.localPlayed.length, 1, '6s reply guard must give 1 audible timeout receipt');
  assert.ok(hTimeout.localPlayed[0].includes('超时'));
  assert.equal(hTimeout.orch.getVoiceState(), 'LISTENING');
  await hTimeout.orch.stopSession();
}

// 2f. CO-027 r18 独立无状态文本语义核验全场景回归（经由真实 verifyReadIntent + 可控 fetch 替身）
{
  // (1) deny（撤回/否定/转述/无关）：安静收口，零采集、零朗读、不触发回答
  const hDeny = createHarness({
    intentHandler: async () => ({
      ok: true,
      json: async () => ({ choices: [{ message: { content: JSON.stringify({ decision: 'deny' }) } }] }),
    }),
  });
  await hDeny.orch.startSession({ wakeReply: false });
  for (const [id, text, tool] of [
    ['deny_1', '我没让你读弹窗', 'read_error_dialog'],
    ['deny_2', '读选区，当我没说', 'read_active_selection'],
    ['deny_3', '佢话读弹窗', 'read_error_dialog'],
    ['deny_4', '我冇叫你读窗口', 'read_active_window'],
  ]) {
    hDeny.feed({ type: 'input_audio_buffer.speech_started' });
    hDeny.feed({ type: 'response.function_call_arguments.done', call_id: id, name: tool, arguments: '{}' });
    hDeny.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: text });
    await new Promise((r) => setTimeout(r, 25));
    const out = hDeny.sent.find((m) => m.type === 'conversation.item.create' && m.item?.call_id === id);
    const parsed = JSON.parse(out.item.output);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.reason, 'denied_by_intent');
    assert.equal(parsed.silent, true);
  }
  assert.deepEqual(hDeny.stats(), { selCalls: 0, dlgCalls: 0, ocrCalls: 0, compCalls: 0, assignCalls: 0 });
  assert.equal(hDeny.localPlayed.length, 0, 'deny must close quietly without local speech');
  assert.equal(hDeny.sent.filter((m) => m.type === 'response.create').length, 0, 'deny must not trigger cloud reply');
  // 验证发给 DashScope 的请求格式、禁重定向、无思考、使用 qwen3.8-flash、仅含当句转写（不含 requested_scope）
  assert.equal(hDeny.intentRequests.length, 4);
  for (const r of hDeny.intentRequests) {
    assert.equal(r.url, 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions');
    assert.equal(r.init.redirect, 'error');
    assert.equal(r.parsedBody.model, 'qwen3.8-flash');
    assert.equal(r.parsedBody.enable_thinking, false);
    assert.deepEqual(Object.keys(r.userPayload), ['utterance']);
  }
  await hDeny.orch.stopSession();

  // (2) 错范围（mismatch）、clarify、未配置密钥、自定义域名拒绝、断网、HTTP 500、畸形 JSON、额外字段：一律零采集并诚实简短反馈
  const failureSpecs = [
    { name: 'mismatch', handler: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '{"decision":"report"}' } }] }) }), expectedReason: 'mismatch' },
    { name: 'clarify', handler: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '{"decision":"clarify"}' } }] }) }), expectedReason: 'clarify' },
    { name: 'network_error', handler: async () => { throw new Error('ECONNRESET'); }, expectedReason: 'network_error' },
    { name: 'http_error', handler: async () => ({ ok: false, status: 500, json: async () => ({}) }), expectedReason: 'http_error' },
    { name: 'malformed', handler: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: 'not-json' } }] }) }), expectedReason: 'malformed' },
    { name: 'extra_field', handler: async () => ({ ok: true, json: async () => ({ choices: [{ message: { content: '{"decision":"dialog","extra":1}' } }] }) }), expectedReason: 'malformed' },
  ];
  for (const spec of failureSpecs) {
    const hFail = createHarness({ intentHandler: spec.handler });
    await hFail.orch.startSession({ wakeReply: false });
    hFail.feed({ type: 'input_audio_buffer.speech_started' });
    hFail.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '看看这个' });
    hFail.feed({ type: 'response.function_call_arguments.done', call_id: 'f_' + spec.name, name: 'read_error_dialog', arguments: '{}' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(hFail.stats().dlgCalls, 0, `${spec.name} must not capture`);
    assert.equal(hFail.localPlayed.length, 1, `${spec.name} must give honest brief feedback`);
    const out = hFail.sent.find((m) => m.type === 'conversation.item.create' && m.item?.call_id === 'f_' + spec.name);
    assert.equal(JSON.parse(out.item.output).reason, spec.expectedReason);
    await hFail.orch.stopSession();
  }

  // (2b) 核验结果为 selection 时，无论上游错调 chat / report / window / dialog 一律拒绝扩读（0 采集）
  {
    const hNoExpand = createHarness({
      intentHandler: async () => ({
        ok: true,
        json: async () => ({ choices: [{ message: { content: '{"decision":"selection"}' } }] }),
      }),
    });
    await hNoExpand.orch.startSession({ wakeReply: false });
    for (const [cid, tool, args] of [
      ['noexp_chat', 'read_active_window', '{"kind":"chat"}'],
      ['noexp_report', 'read_active_window', '{"kind":"report"}'],
      ['noexp_win', 'read_active_window', '{"kind":"window"}'],
      ['noexp_win_default', 'read_active_window', '{}'],
      ['noexp_dlg', 'read_error_dialog', '{}'],
    ]) {
      hNoExpand.feed({ type: 'input_audio_buffer.speech_started' });
      hNoExpand.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '看一下局部选中的目标' });
      hNoExpand.feed({ type: 'response.function_call_arguments.done', call_id: cid, name: tool, arguments: args });
      await new Promise((r) => setTimeout(r, 25));
      const out = hNoExpand.sent.find((m) => m.type === 'conversation.item.create' && m.item?.call_id === cid);
      assert.equal(JSON.parse(out.item.output).reason, 'mismatch', `${cid} must reject container expansion when decision=selection`);
    }
    assert.deepEqual(hNoExpand.stats(), { selCalls: 0, dlgCalls: 0, ocrCalls: 0, compCalls: 0, assignCalls: 0 });
    await hNoExpand.orch.stopSession();
  }

  // 未配置 API Key / 自定义 realtimeEndpoint 禁止把密钥发往 dashscope.aliyuncs.com（0 次 fetch）
  for (const [tag, cfg, expectedReason] of [
    ['unconfigured', { dashscopeApiKey: '' }, 'unconfigured'],
    ['custom_host', { dashscopeApiKey: 'custom-secret', realtimeEndpoint: 'wss://proxy.example.com/v1/realtime' }, 'custom_endpoint_blocked'],
  ]) {
    let fetchCalls = 0;
    const directRes = await verifyReadIntent({
      utterance: '这是什么',
      requestedScope: 'selection',
      apiKey: cfg.dashscopeApiKey,
      realtimeEndpoint: cfg.realtimeEndpoint,
      fetchImpl: async () => { fetchCalls += 1; throw new Error('must not fetch'); },
    });
    assert.equal(fetchCalls, 0, `${tag} must never call DashScope fetch`);
    assert.equal(directRes.matched, false);
    assert.equal(directRes.reason, expectedReason);
  }
  {
    const hCustom = createHarness({ configOverride: { dashscopeApiKey: 'custom-secret', realtimeEndpoint: 'wss://proxy.example.com/v1/realtime' } });
    await hCustom.orch.startSession({ wakeReply: false });
    hCustom.feed({ type: 'input_audio_buffer.speech_started' });
    hCustom.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '这是什么' });
    hCustom.feed({ type: 'response.function_call_arguments.done', call_id: 'cfg_custom', name: 'read_active_selection', arguments: '{}' });
    await new Promise((r) => setTimeout(r, 25));
    assert.equal(hCustom.intentRequests.length, 0);
    assert.equal(hCustom.stats().selCalls, 0);
    const out = hCustom.sent.find((m) => m.type === 'conversation.item.create' && m.item?.call_id === 'cfg_custom');
    assert.equal(JSON.parse(out.item.output).reason, 'custom_endpoint_blocked');
    await hCustom.orch.stopSession();
  }

  // 短超时可测量（直接测导出 verifyReadIntent）
  const timeoutRes = await verifyReadIntent({
    utterance: '这是什么',
    requestedScope: 'selection',
    apiKey: 'offline',
    timeoutMs: 40,
    fetchImpl: (_url, init) =>
      new Promise((_resolve, reject) => {
        init.signal.addEventListener('abort', () => reject(new Error('aborted')), { once: true });
      }),
  });
  assert.equal(timeoutRes.matched, false);
  assert.equal(timeoutRes.reason, 'timeout');
  assert.ok(timeoutRes.latencyMs >= 30);

  // 核验期间新话轮开口（speech_started）→ 立即中止旧核验，零采集、零迟到播报
  let verifyAbortSignal = null;
  let releaseVerify = null;
  const hAbortVerify = createHarness({
    intentHandler: ({ init }) => {
      verifyAbortSignal = init.signal;
      return new Promise((resolve) => { releaseVerify = resolve; });
    },
  });
  await hAbortVerify.orch.startSession({ wakeReply: false });
  hAbortVerify.feed({ type: 'input_audio_buffer.speech_started' });
  hAbortVerify.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '读一下选区' });
  hAbortVerify.feed({ type: 'response.function_call_arguments.done', call_id: 'v_abort', name: 'read_active_selection', arguments: '{}' });
  await new Promise((r) => setTimeout(r, 15));
  hAbortVerify.feed({ type: 'input_audio_buffer.speech_started' });
  assert.equal(verifyAbortSignal?.aborted, true, 'speech_started during verify must abort fetch');
  releaseVerify?.({ ok: true, json: async () => ({ choices: [{ message: { content: '{"decision":"selection"}' } }] }) });
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(hAbortVerify.stats().selCalls, 0, 'aborted verify must not capture');
  assert.equal(hAbortVerify.localPlayed.length, 0);
  await hAbortVerify.orch.stopSession();

  // 慢速核验期间收到 response.done(A)：不吞掉后续答复 B 音频
  let releaseSlowVerify = null;
  const hSlowVerify = createHarness({
    intentHandler: () => new Promise((resolve) => { releaseSlowVerify = resolve; }),
  });
  await hSlowVerify.orch.startSession({ wakeReply: false });
  hSlowVerify.feed({ type: 'input_audio_buffer.speech_started' });
  hSlowVerify.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '我现在选取的是什么文件' });
  hSlowVerify.feed({ type: 'response.created', response: { id: 'slow_A' } });
  hSlowVerify.feed({ type: 'response.function_call_arguments.done', call_id: 'slow_v', name: 'read_active_selection', arguments: '{}' });
  await new Promise((r) => setTimeout(r, 15));
  hSlowVerify.feed({ type: 'response.done', response: { id: 'slow_A', status: 'completed' } });
  releaseSlowVerify({ ok: true, json: async () => ({ choices: [{ message: { content: '{"decision":"selection"}' } }] }) });
  await new Promise((r) => setTimeout(r, 30));
  hSlowVerify.feed({ type: 'response.created', response: { id: 'slow_B' } });
  hSlowVerify.feed({ type: 'response.output_audio.delta', response_id: 'slow_B', delta: Buffer.from('ANSWER_AFTER_SLOW_VERIFY').toString('base64') });
  hSlowVerify.feed({ type: 'response.done', response: { id: 'slow_B', status: 'completed' } });
  assert.deepEqual(hSlowVerify.audioPlayed, ['ANSWER_AFTER_SLOW_VERIFY']);
  await hSlowVerify.orch.stopSession();

  // 畸形参数 "{" 对三类工具全部拒绝且 0 次触发核验
  const hMal = createHarness();
  await hMal.orch.startSession({ wakeReply: false });
  for (const [id, tool] of [
    ['mal_sel', 'read_active_selection'],
    ['mal_dlg', 'read_error_dialog'],
    ['mal_win', 'read_active_window'],
  ]) {
    hMal.feed({ type: 'input_audio_buffer.speech_started' });
    hMal.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '读一下' });
    hMal.feed({ type: 'response.function_call_arguments.done', call_id: id, name: tool, arguments: '{' });
    await new Promise((r) => setTimeout(r, 15));
    const out = hMal.sent.find((m) => m.type === 'conversation.item.create' && m.item?.call_id === id);
    assert.equal(JSON.parse(out.item.output).reason, 'invalid_args', `malformed JSON must be rejected for ${tool}`);
  }
  assert.equal(hMal.intentRequests.length, 0);
  await hMal.orch.stopSession();

  // (2) 快速结果：created(A) -> tool_call -> 快结果回传 -> done(A) -> created(B) -> 音频 ANSWER -> done(B)（选区 + 弹窗）
  for (const [toolName, callId, transcript] of [
    ['read_active_selection', 'fast_sel', '我现在选取的是什么文件'],
    ['read_error_dialog', 'fast_dlg', '这个弹窗什么意思'],
  ]) {
    const hFast = createHarness();
    await hFast.orch.startSession({ wakeReply: false });
    hFast.feed({ type: 'input_audio_buffer.speech_started' });
    hFast.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript });
    hFast.feed({ type: 'response.created', response: { id: 'resp_A' } });
    hFast.feed({ type: 'response.function_call_arguments.done', call_id: callId, name: toolName, arguments: '{}' });
    await new Promise((r) => setTimeout(r, 25));
    hFast.feed({ type: 'response.done', response: { id: 'resp_A', status: 'completed' } });
    hFast.feed({ type: 'response.created', response: { id: 'resp_B' } });
    hFast.feed({ type: 'response.output_audio.delta', response_id: 'resp_B', delta: Buffer.from('ANSWER_B').toString('base64') });
    hFast.feed({ type: 'response.done', response: { id: 'resp_B', status: 'completed' } });
    assert.deepEqual(hFast.audioPlayed, ['ANSWER_B'], `${toolName} fast-read must play ANSWER_B after done(A)`);
    assert.equal(hFast.orch.getVoiceState(), 'LISTENING');
    await hFast.orch.stopSession();
  }

  // (3) L0 最小化：默认 summary 仅出站文件名、无窗口标题/父目录；文字无窗口标题；detail="path" 仅本机朗读路径且零外传
  const privateFileSel = {
    type: 'files',
    reason: 'ok',
    paths: ['C:\\Users\\Demo\\Folder4291\\季度报表.xlsx'],
    skippedSensitive: 0,
    windowTitle: 'PrivateTitle6282',
    processName: 'explorer.exe',
    latencyMs: 12,
  };
  const hMin = createHarness({ selResult: privateFileSel });
  await hMin.orch.startSession({ wakeReply: false });
  hMin.feed({ type: 'input_audio_buffer.speech_started' });
  hMin.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '我现在选取的是什么文件' });
  hMin.feed({ type: 'response.function_call_arguments.done', call_id: 'min_file', name: 'read_active_selection', arguments: '{}' });
  await new Promise((r) => setTimeout(r, 25));
  const minOutStr = JSON.stringify(hMin.sent);
  assert.ok(minOutStr.includes('季度报表.xlsx'), 'filename must be present');
  assert.equal(minOutStr.includes('PrivateTitle6282'), false, 'raw windowTitle must NOT leak outbound');
  assert.equal(minOutStr.includes('Folder4291'), false, 'parent folder must NOT leak outbound on default summary');

  // detail="path" 本机朗读路径、零父目录外传
  hMin.sent.length = 0;
  hMin.feed({ type: 'input_audio_buffer.speech_started' });
  hMin.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '那我现在选取了什么路径' });
  hMin.feed({ type: 'response.function_call_arguments.done', call_id: 'min_path', name: 'read_active_selection', arguments: '{"detail":"path"}' });
  await new Promise((r) => setTimeout(r, 35));
  assert.equal(hMin.localPlayed.length, 1);
  assert.ok(hMin.localPlayed[0].includes('Folder4291\\季度报表.xlsx'), 'path must be spoken locally');
  const pathOutStr = JSON.stringify(hMin.sent);
  assert.equal(pathOutStr.includes('Folder4291'), false, 'full path must NOT leak outbound');
  assert.equal(pathOutStr.includes('PrivateTitle6282'), false, 'windowTitle must NOT leak outbound');
  const pathToolOut = hMin.sent.find((m) => m.type === 'conversation.item.create' && m.item?.call_id === 'min_path');
  assert.equal(JSON.parse(pathToolOut.item.output).spokenLocally, true);
  await hMin.orch.stopSession();

  // 文字选区也不夹带原始窗口标题
  const hTxt = createHarness({
    selResult: {
      type: 'text',
      reason: 'ok',
      content: '纯文本片段7788',
      truncated: false,
      windowTitle: 'PrivateTitle6282',
      processName: 'notepad.exe',
      latencyMs: 10,
    },
  });
  await hTxt.orch.startSession({ wakeReply: false });
  hTxt.feed({ type: 'input_audio_buffer.speech_started' });
  hTxt.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '这是什么' });
  hTxt.feed({ type: 'response.function_call_arguments.done', call_id: 'min_txt', name: 'read_active_selection', arguments: '{}' });
  await new Promise((r) => setTimeout(r, 25));
  const txtOutStr = JSON.stringify(hTxt.sent);
  assert.ok(txtOutStr.includes('纯文本片段7788'));
  assert.equal(txtOutStr.includes('PrivateTitle6282'), false, 'text selection must NOT leak windowTitle');
  await hTxt.orch.stopSession();
}

console.log('[test-co027] PASS all native read-only tool declarations, semantic paths, security/zero-leak, mutual exclusion, abort, and 6s reply guard');
