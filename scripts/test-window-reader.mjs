import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import esbuild from 'esbuild';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

async function loadTs(relPath) {
  const out = await esbuild.build({
    entryPoints: [path.join(root, relPath)],
    bundle: true,
    platform: 'node',
    format: 'esm',
    write: false,
    external: ['electron', 'koffi', 'sherpa-onnx-node'],
  });
  const code = out.outputFiles[0].text;
  const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
  return import(url);
}

const readerMod = await loadTs('electron/main/desktop/window-reader.ts');
const orchMod = await loadTs('electron/main/orchestrator.ts');

const {
  createDialogReader,
  formatDialogContext,
  sanitizeDialogText,
  MAX_DIALOG_CHARS,
} = readerMod;
const { LingxiOrchestrator } = orchMod;

// 1. CO-027 r18：本地肯定/否定词表均已移除，改由采集前独立语义核验器判定；保留以下脱敏与隐私护栏验证

// 2. 脱敏与不可信数据护栏
const sanitized = sanitizeDialogText(
  'C:\\Users\\Developer\\Desktop\\英雄联盟账号管理器 v1.3.0 不可用。token=abc123456 联系 test@example.com 或 13812345678',
);
assert.equal(sanitized.includes('Administrator'), false);
assert.equal(sanitized.includes('abc123456'), false);
assert.equal(sanitized.includes('test@example.com'), false);
assert.equal(sanitized.includes('13812345678'), false);
assert.equal(sanitized.includes('<本地路径>'), true);
assert.equal(sanitized.includes('<已脱敏凭据>'), true);
assert.equal(sanitized.includes('<已脱敏邮箱>'), true);
assert.equal(sanitized.includes('<已脱敏号码>'), true);
for (const field of [
  'D:\\Example\\SAMPLE_ONLY.txt', 'D:/Example/SAMPLE_ONLY.txt', '\\\\server\\share\\SAMPLE_ONLY',
  '\\\\?\\C:\\资料\\SAMPLE_ONLY', 'file:///D:/资料/SAMPLE_ONLY', '密码：SAMPLE_ONLY', '令牌＝SAMPLE_ONLY',
  '密钥为“SAMPLE_ONLY 123”', '口令: SAMPLE_ONLY', 'API Key：SAMPLE_ONLY', '"password": "SAMPLE_ONLY"',
]) {
  const output = sanitizeDialogText('位置不可用 ' + field + ' 错误码 0x80070005');
  assert.doesNotMatch(output, /SAMPLE_ONLY|server|Example|资料/, field);
  assert.match(output, /0x80070005/, field);
}

const ctx = formatDialogContext({
  type: 'dialog',
  reason: 'ok',
  title: '位置不可用',
  content: 'C:\\Users\\Alice\\Desktop\\demo 不可用，请重试。',
  truncated: false,
  nodeCount: 5,
  processName: 'explorer.exe',
  latencyMs: 12,
});
assert.ok(ctx && ctx.includes('不可信数据') && ctx.includes('位置不可用') && !ctx.includes('Alice'));

// 3. 隐私黑名单、输入框、超限与切窗拦截
const makeBackend = (payload) => ({
  async query() {
    return payload;
  },
});

for (const [label, payload, expectedReason] of [
  ['unknown', { kind: 'dialog', reason: 'ok', processName: ' ', windowTitle: '示例错误', content: '模拟消息' }, 'unknown_window'],
  ['bad_pid', { kind: 'dialog', reason: 'ok', processName: 'example.exe', pid: 0, windowTitle: '错误', content: 'x' }, 'unknown_window'],
  ['mismatched_title', { kind: 'dialog', reason: 'ok', processName: 'example.exe', windowTitle: '错误', title: '登录', content: 'x' }, 'payment_or_auth'],
  ['over_budget', { kind: 'dialog', reason: 'ok', processName: 'example.exe', windowTitle: '错误', content: 'x', nodeCount: 65 }, 'node_limit'],
  ['password_manager', { kind: 'dialog', reason: 'ok', processName: '1Password.exe', windowTitle: '1Password', content: 'x', nodeCount: 3 }, 'password_manager'],
  ['terminal_window', { kind: 'dialog', reason: 'ok', processName: 'WindowsTerminal.exe', windowTitle: 'PowerShell', content: 'x', nodeCount: 3 }, 'terminal_window'],
  ['payment_or_auth', { kind: 'dialog', reason: 'ok', processName: 'explorer.exe', windowTitle: '安全验证 - 请输入验证码', content: 'x', nodeCount: 3 }, 'payment_or_auth'],
  ['self_window', { kind: 'dialog', reason: 'self_window', processName: 'Lingxi AGI.exe', windowTitle: 'Lingxi AGI（灵犀）', nodeCount: 0 }, 'self_window'],
  ['has_input', { kind: 'none', reason: 'has_input', processName: 'explorer.exe', windowTitle: '重命名', nodeCount: 4 }, 'has_input'],
  ['password_field', { kind: 'none', reason: 'password_field', processName: 'explorer.exe', windowTitle: '验证', nodeCount: 2 }, 'password_field'],
  ['node_limit', { kind: 'none', reason: 'node_limit', processName: 'explorer.exe', windowTitle: '复杂窗口', nodeCount: 65 }, 'node_limit'],
  ['focus_changed', { kind: 'none', reason: 'focus_changed', processName: 'explorer.exe', windowTitle: '位置不可用', nodeCount: 4 }, 'focus_changed'],
]) {
  const read = createDialogReader(makeBackend(payload));
  const res = await read();
  assert.equal(res.type, 'none', label);
  assert.equal(res.reason, expectedReason, label);
}

// 4. 超 800 字截断 + 并发重入 busy
const longReader = createDialogReader(
  makeBackend({
    kind: 'dialog',
    reason: 'ok',
    processName: 'explorer.exe',
    windowTitle: '错误',
    title: '错误',
    content: 'A'.repeat(MAX_DIALOG_CHARS + 120),
    truncated: false,
    nodeCount: 4,
  }),
);
const longRes = await longReader();
assert.equal(longRes.type, 'dialog');
assert.equal(longRes.truncated, true);
assert.equal(longRes.content.length, MAX_DIALOG_CHARS);
let limits;
await createDialogReader({async query(opts) {
  limits = opts;
  return {kind:'none', reason:'no_window'};
}})({maxDepth:8, maxNodes:10000, maxChars:90000, timeoutMs:5000});
assert.deepEqual([limits.maxDepth,limits.maxNodes,limits.maxChars,limits.timeoutMs], [4,64,800,300]);

let releaseBusy;
const busyReader = createDialogReader({
  query: () => new Promise((r) => { releaseBusy = () => r({ kind: 'none', reason: 'empty', processName: 'explorer.exe', windowTitle: '错误', nodeCount: 1 }); }),
});
const p1 = busyReader();
const p2 = await busyReader();
assert.equal(p2.type, 'none');
assert.equal(p2.reason, 'busy');
releaseBusy();
await p1;

// 5-7. 编排器联动：互斥、选择的触发、防抢答、本机回执零云端污染、换话题中止
function createMockProvider() {
  const listeners = new Map();
  const replaced = [];
  const dropped = [];
  const cloudReceipts = [];
  let connected = false;
  const provider = {
    isConnected: () => connected,
    async connect() { connected = true; },
    async disconnect() { connected = false; },
    sendAudioChunk() {},
    commitAudioOnly() {},
    commitAudioAndRespond() {},
    requestResponse() {},
    sendTextPrompt(text) { replaced.push(text); },
    replaceResponseWithText(text) { replaced.push(text); },
    dropCurrentResponse() { dropped.push(true); },
    interrupt() { dropped.push(true); },
    submitToolResult(_callId, resultJson, speak) { if (speak) replaced.push(resultJson); },
    async synthesizeReceipt(msg) { cloudReceipts.push(msg); return Buffer.alloc(48); },
    on(ev, fn) { (listeners.get(ev) ?? listeners.set(ev, []).get(ev)).push(fn); },
    emit(ev, ...args) { for (const fn of listeners.get(ev) ?? []) fn(...args); },
    replaced,
    dropped,
    cloudReceipts,
  };
  return provider;
}

const p = createMockProvider();
const localReceipts = [];
let selectionCalls = 0;
let dialogCalls = 0;
let dialogMode = 'ok';
let intentMode = 'allow';
let pendingDialogResolve = null;
let lastDialogSignal = null;

const orch = new LingxiOrchestrator({
  loadConfig: () => ({ dashscopeApiKey: 'test', projects: [], silenceTimeoutSec: 0 }),
  memory: { buildGreetingSystemPrompt: () => '', appendSessionSummary() {} },
  createProvider: () => p,
  send() {},
  onChange() {},
  freeTalkMode: 'server_vad',
  readReceipt: async (msg) => { localReceipts.push(msg); return Buffer.from('LOCAL'); },
  reports: {
    collecting: false,
    protected: false,
    replying: false,
    blocked: false,
    trace() {},
    consume: () => false,
    takeFloor() {},
    resetSession() {},
    stop: () => 'idle',
    replyAudio() {},
    async play(msg, speak) {
      if (speak) await speak(new AbortController().signal);
      else localReceipts.push(msg);
      return 'played';
    },
  },
  grabSelection: async () => {
    selectionCalls += 1;
    return { type: 'none', reason: 'uia_unsupported', windowTitle: 'QQ', processName: 'QQ.exe', latencyMs: 10 };
  },
  intentFetch: async (_url, init) => {
    const req = JSON.parse(JSON.parse(init.body).messages[1].content);
    const decision = intentMode === 'deny' ? 'deny' : /弹错|弹窗/.test(req.utterance) ? 'dialog' : 'selection';
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: JSON.stringify({ decision }) } }] }),
    };
  },
  readErrorDialog: async (signal) => {
    dialogCalls += 1;
    lastDialogSignal = signal;
    if (dialogMode === 'hang') {
      return new Promise((resolve) => {
        pendingDialogResolve = resolve;
      });
    }
    if (dialogMode === 'has_input') {
      return { type: 'none', reason: 'has_input', nodeCount: 3, processName: 'explorer.exe', latencyMs: 8 };
    }
    return {
      type: 'dialog',
      reason: 'ok',
      title: '位置不可用 D:\\Example\\title.txt',
      content: 'C:\\Users\\Bob\\Desktop\\tool 不可用。\\\\privatehost\\privateShare\\demo，密码：SAMPLE_ONLY，错误码 0x80070005',
      truncated: false,
      nodeCount: 4,
      processName: 'explorer.exe',
      latencyMs: 11,
    };
  },
});

await orch.startSession({ wakeReply: false });

// 5a. 原生选区工具 uia_unsupported 绝不降级调用 readErrorDialog
p.emit('speech_started');
p.emit('transcript', 'user', '现在选择的是什么文件？', true);
p.emit('tool_call', 'c-sel-1', 'read_active_selection', {});
await new Promise((r) => setTimeout(r, 20));
assert.equal(selectionCalls, 1);
assert.equal(dialogCalls, 0);
assert.equal(p.cloudReceipts.length, 0);

// 5b. 原生弹窗工具：只调 readErrorDialog、不调 grabSelection，脱敏后返回不可信数据
p.emit('speech_started');
p.emit('transcript', 'user', '这个弹错是什么？', true);
p.emit('tool_call', 'c-dlg-1', 'read_error_dialog', {});
await new Promise((r) => setTimeout(r, 20));
assert.equal(dialogCalls, 1);
assert.equal(selectionCalls, 1);
assert.equal(p.replaced.length, 1);
assert.equal(p.replaced[0].includes('位置不可用'), true);
assert.equal(p.replaced[0].includes('Bob'), false);
assert.equal(p.replaced[0].includes('<本地路径>'), true);
assert.doesNotMatch(p.replaced[0], /Example|title\.txt|privatehost|privateShare|SAMPLE_ONLY/);
assert.match(p.replaced[0], /0x80070005/);

// 6. 弹窗被安全拦截：走本机 localOnly，云端 synthesizeReceipt 0 次
dialogMode = 'has_input';
const localBefore = localReceipts.length;
p.emit('speech_started');
p.emit('transcript', 'user', '读一下这个报错弹窗', true);
p.emit('tool_call', 'c-dlg-2', 'read_error_dialog', {});
await new Promise((r) => setTimeout(r, 20));
assert.equal(dialogCalls, 2);
assert.equal(p.cloudReceipts.length, 0);
assert.equal(localReceipts.length, localBefore + 1);
assert.equal(localReceipts.at(-1).includes('安全策略'), true);

// 7. 弹窗读取中途用户换话题：AbortSignal 被触发，迟到旧结果绝不发送
dialogMode = 'hang';
const replacedBefore = p.replaced.length;
p.emit('speech_started');
p.emit('transcript', 'user', '这个弹窗什么意思？', true);
p.emit('tool_call', 'c-dlg-3', 'read_error_dialog', {});
await new Promise((r) => setTimeout(r, 10));
assert.equal(lastDialogSignal.aborted, false);
p.emit('speech_started');
assert.equal(lastDialogSignal.aborted, true);
pendingDialogResolve({
  type: 'dialog',
  reason: 'ok',
  title: '旧弹窗',
  content: 'STALE_DIALOG',
  truncated: false,
  nodeCount: 2,
  processName: 'explorer.exe',
  latencyMs: 50,
});
await new Promise((r) => setTimeout(r, 20));
assert.equal(p.replaced.length, replacedBefore);

intentMode = 'deny';
for (const q of ['不要念一下这个弹窗', '不要读我选择的这段文字里的弹窗']) {
  p.emit('speech_started');
  p.emit('transcript', 'user', q, true);
  p.emit('tool_call', 'c-dlg-neg', 'read_error_dialog', {});
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(dialogCalls, 3, q);
}
assert.equal(p.cloudReceipts.length, 0);
assert.equal(p.replaced.length, replacedBefore);

await orch.stopSession();
console.log('[test-window-reader] PASS all CO-022 L1 dialog reader + orchestrator isolation cases');
