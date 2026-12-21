import assert from 'node:assert/strict';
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
    external: ['electron', 'koffi', 'sherpa-onnx-node'],
  });
  const code = out.outputFiles[0].text;
  const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
  return import(url);
}

const ocrTypes = await loadTs('electron/main/desktop/window-ocr-types.ts');
const readerTypes = await loadTs('electron/main/desktop/window-reader-types.ts');
const orchMod = await loadTs('electron/main/orchestrator.ts');

const { classifyWindowOcrIntent } = ocrTypes;
const { isExplicitDialogUtterance } = readerTypes;
const { LingxiOrchestrator } = orchMod;

// 1. 静态口令判定核对
for (const [text, expected] of [
  ['帮我读一下当前聊天框', 'chat'],
  ['读一下这个聊天框的内容', 'chat'],
  ['再读一下这个窗口的内容', 'window'],
  ['重新读一下这个窗口的内容', 'window'],
  ['你现在告诉我这个聊天框的内容', 'chat'],
  ['帮我，帮我读一下当前聊天框', 'chat'],
  ['读一下现在的聊天窗口', 'chat'],
  ['把这个窗口再读一遍', 'window'],
  ['把当前聊天框再读一遍', 'chat'],
  ['把当前打开的报表再看一遍', 'report'],
]) {
  assert.equal(classifyWindowOcrIntent(text), expected, `OCR intent mismatch for: ${text}`);
  assert.equal(isExplicitDialogUtterance(text), false, `Should not match L1 dialog: ${text}`);
}

for (const text of [
  '读一下这个对话框的内容',
  '读一下这个报错弹窗',
  '再读一下这个报错弹窗',
  '重新读一下这个对话框的内容',
]) {
  assert.equal(isExplicitDialogUtterance(text), true, `Should match L1 dialog: ${text}`);
  assert.equal(classifyWindowOcrIntent(text), null, `Dialog must not fall into OCR: ${text}`);
}

for (const text of [
  '再读一下，我现在选取的。',
  '我现在选取了什么',
  '选取的颜色怎么搭配',
  '他说‘读一下这个聊天框的内容’',
  '不要再读一下这个窗口的内容',
  '报表是什么',
  '再来一次',
]) {
  assert.equal(classifyWindowOcrIntent(text), null, `Must not trigger OCR: ${text}`);
  assert.equal(isExplicitDialogUtterance(text), false, `Must not trigger dialog: ${text}`);
}

// 2. 编排器全链路实测：五句 + 等价口语 + 弹窗互斥 + 反例 + 工具早到/晚到
function createMockProvider() {
  const listeners = new Map();
  const wire = [];
  const toolResults = [];
  let connected = false;
  return {
    isConnected: () => connected,
    async connect() { connected = true; },
    async disconnect() { connected = false; },
    sendAudioChunk() {},
    commitAudioOnly() {},
    commitAudioAndRespond() {},
    requestResponse() {},
    sendTextPrompt(text) { wire.push(text); },
    replaceResponseWithText(text) { wire.push(text); },
    dropCurrentResponse() {},
    interrupt() {},
    submitToolResult(callId, json, trigger) { toolResults.push({ callId, json, trigger }); },
    async synthesizeReceipt() { return Buffer.alloc(48); },
    on(ev, fn) { (listeners.get(ev) ?? listeners.set(ev, []).get(ev)).push(fn); },
    emit(ev, ...args) { for (const fn of listeners.get(ev) ?? []) fn(...args); },
    wire,
    toolResults,
  };
}

const p = createMockProvider();
const localPlayed = [];
let counts = { ocr: 0, sel: 0, dlg: 0, comp: 0, local: 0, wire: 0 };
let ocrSeq = 0;
let selMode = 'ok';
let ocrDelayMs = 0;
let selDelayMs = 0;

function resetCounts() {
  counts = { ocr: 0, sel: 0, dlg: 0, comp: 0, local: 0, wire: 0 };
  p.wire.length = 0;
}

const orch = new LingxiOrchestrator({
  loadConfig: () => ({ dashscopeApiKey: 'offline', projects: [], silenceTimeoutSec: 0 }),
  memory: { buildGreetingSystemPrompt: () => '', appendSessionSummary() {} },
  createProvider: () => p,
  send() {},
  onChange() {},
  freeTalkMode: 'server_vad',
  onReviewSpeech: () => null,
  onComputer: () => { counts.comp += 1; return { ok: true, message: 'SHOULD_NOT_RUN' }; },
  readReceipt: async (msg) => {
    counts.local += 1;
    localPlayed.push(msg);
    return Buffer.from('LOCAL');
  },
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
      else {
        counts.local += 1;
        localPlayed.push(msg);
      }
      return 'played';
    },
  },
  grabSelection: async () => {
    counts.sel += 1;
    if (selDelayMs > 0) await new Promise((r) => setTimeout(r, selDelayMs));
    if (selMode === 'empty') {
      return { type: 'none', reason: 'uia_unsupported', windowTitle: 'QQ', processName: 'QQ.exe', latencyMs: 12 };
    }
    return { type: 'text', content: '选区实测_7319', truncated: false, windowTitle: 'Demo', processName: 'notepad.exe', latencyMs: 15 };
  },
  readErrorDialog: async () => {
    counts.dlg += 1;
    return { type: 'dialog', reason: 'ok', title: '位置不可用', content: '目录不存在', truncated: false, nodeCount: 4, processName: 'explorer.exe', latencyMs: 20 };
  },
  readWindowOcr: async () => {
    counts.ocr += 1;
    ocrSeq += 1;
    if (ocrDelayMs > 0) await new Promise((r) => setTimeout(r, ocrDelayMs));
    return {
      type: 'window_text',
      reason: 'ok',
      content: `聊天实测第${ocrSeq}轮 7319`,
      truncated: false,
      maskedDraftCount: 0,
      width: 640,
      height: 480,
      processName: 'QQ.exe',
      latencyMs: 90,
    };
  },
});

await orch.startSession({ wakeReply: false });

async function runUtterance(text) {
  resetCounts();
  p.emit('speech_started');
  p.emit('transcript', 'user', text, true);
  await new Promise((r) => setTimeout(r, 30));
  counts.wire = p.wire.length;
  return { ...counts, lastLocal: localPlayed.at(-1) || '' };
}

// 2a. 五句主测表 + 重读绝不复用上轮内容
const r1 = await runUtterance('帮我读一下当前聊天框');
assert.deepEqual({ ocr: r1.ocr, sel: r1.sel, dlg: r1.dlg, comp: r1.comp, local: r1.local, wire: r1.wire }, { ocr: 1, sel: 0, dlg: 0, comp: 0, local: 1, wire: 0 });
assert.ok(r1.lastLocal.includes('第1轮'));

const r2 = await runUtterance('读一下这个聊天框的内容');
assert.deepEqual({ ocr: r2.ocr, sel: r2.sel, dlg: r2.dlg, comp: r2.comp, local: r2.local, wire: r2.wire }, { ocr: 1, sel: 0, dlg: 0, comp: 0, local: 1, wire: 0 });
assert.ok(r2.lastLocal.includes('第2轮'));

const r3 = await runUtterance('再读一下这个窗口的内容');
assert.deepEqual({ ocr: r3.ocr, sel: r3.sel, dlg: r3.dlg, comp: r3.comp, local: r3.local, wire: r3.wire }, { ocr: 1, sel: 0, dlg: 0, comp: 0, local: 1, wire: 0 });
assert.ok(r3.lastLocal.includes('第3轮') && !r3.lastLocal.includes('第2轮'), `Must re-read fresh content: ${r3.lastLocal}`);

selMode = 'ok';
const r4 = await runUtterance('再读一下，我现在选取的。');
assert.deepEqual({ ocr: r4.ocr, sel: r4.sel, dlg: r4.dlg, comp: r4.comp, local: r4.local, wire: r4.wire }, { ocr: 0, sel: 1, dlg: 0, comp: 0, local: 0, wire: 1 });

selMode = 'empty';
const r4Empty = await runUtterance('再读一下，我现在选取的。');
assert.deepEqual({ ocr: r4Empty.ocr, sel: r4Empty.sel, dlg: r4Empty.dlg, comp: r4Empty.comp, local: r4Empty.local, wire: r4Empty.wire }, { ocr: 0, sel: 1, dlg: 0, comp: 0, local: 1, wire: 0 });
assert.ok(r4Empty.lastLocal.includes('不支持安全只读选区'), `Expected honest empty selection receipt: ${r4Empty.lastLocal}`);

selMode = 'ok';
const r5 = await runUtterance('我现在选取了什么');
assert.deepEqual({ ocr: r5.ocr, sel: r5.sel, dlg: r5.dlg, comp: r5.comp, local: r5.local, wire: r5.wire }, { ocr: 0, sel: 1, dlg: 0, comp: 0, local: 0, wire: 1 });

// 2b. 等价口语与弹窗互斥
for (const q of ['重新读一下这个窗口的内容', '你现在告诉我这个聊天框的内容', '帮我，帮我读一下当前聊天框', '读一下现在的聊天窗口']) {
  const r = await runUtterance(q);
  assert.deepEqual({ ocr: r.ocr, sel: r.sel, dlg: r.dlg, comp: r.comp, local: r.local, wire: r.wire }, { ocr: 1, sel: 0, dlg: 0, comp: 0, local: 1, wire: 0 }, q);
}

for (const q of ['读一下这个对话框的内容', '读一下这个报错弹窗', '再读一下这个报错弹窗']) {
  const r = await runUtterance(q);
  assert.deepEqual({ ocr: r.ocr, sel: r.sel, dlg: r.dlg, comp: r.comp, local: r.local, wire: r.wire }, { ocr: 0, sel: 0, dlg: 1, comp: 0, local: 0, wire: 1 }, q);
}

// 2c. 反例绝不读取（含否定+重新、举例/提及选区说法）
for (const q of [
  '选取的颜色怎么搭配',
  '他说‘读一下这个聊天框的内容’',
  '不要再读一下这个窗口的内容',
  '不要重新读一下这个窗口的内容',
  '不要重新读一下我选取的',
  '别把这个窗口再读一遍',
  '不要把这个窗口再读一遍',
  '他说把这个窗口再读一遍',
  '把这个对话框再读一遍',
  '把这个窗口关掉',
  '我只是说我现在选取了什么这个例子',
  '如果我说我现在选取了什么会怎么样',
  '报表是什么',
  '再来一次',
]) {
  const r = await runUtterance(q);
  assert.deepEqual({ ocr: r.ocr, sel: r.sel, dlg: r.dlg, comp: r.comp, local: r.local, wire: r.wire }, { ocr: 0, sel: 0, dlg: 0, comp: 0, local: 0, wire: 0 }, q);
}

// 2c2. 直接指向的「选取」正例对照
selMode = 'ok';
for (const q of ['重新读一下我选取的文字', '帮我看看我刚刚选取了什么内容']) {
  const r = await runUtterance(q);
  assert.deepEqual({ ocr: r.ocr, sel: r.sel, dlg: r.dlg, comp: r.comp, local: r.local, wire: r.wire }, { ocr: 0, sel: 1, dlg: 0, comp: 0, local: 0, wire: 1 }, q);
}

// 2d. 模型工具早到（先于最终转录）：L2 聊天框 & L0 选区均不得执行电脑操作或吞掉正常回答
resetCounts();
p.emit('speech_started');
p.emit('tool_call', 'call-early-ocr', 'operate_computer', { action: 'click' });
p.emit('transcript', 'user', '帮我读一下当前聊天框', true);
await new Promise((r) => setTimeout(r, 30));
assert.deepEqual({ ocr: counts.ocr, sel: counts.sel, dlg: counts.dlg, comp: counts.comp, local: counts.local, wire: p.wire.length }, { ocr: 1, sel: 0, dlg: 0, comp: 0, local: 1, wire: 0 });

resetCounts();
selMode = 'ok';
p.emit('speech_started');
p.emit('tool_call', 'call-early-sel', 'operate_computer', { action: 'click' });
p.emit('transcript', 'user', '再读一下，我现在选取的。', true);
await new Promise((r) => setTimeout(r, 30));
p.emit('transcript', 'assistant', '选区答案_EARLY_OK', true);
await new Promise((r) => setTimeout(r, 15));
assert.deepEqual({ ocr: counts.ocr, sel: counts.sel, dlg: counts.dlg, comp: counts.comp, local: counts.local, wire: p.wire.length }, { ocr: 0, sel: 1, dlg: 0, comp: 0, local: 0, wire: 1 });
assert.ok(orch.getTranscripts().some((t) => t.role === 'assistant' && t.text.includes('选区答案_EARLY_OK')), 'Early tool must not swallow selection cloud reply');

// 2e. 模型工具晚到（L2 OCR 进行中 & L0 选区完成后等云端回答时）
resetCounts();
ocrDelayMs = 25;
p.emit('speech_started');
p.emit('transcript', 'user', '再读一下这个窗口的内容', true);
await new Promise((r) => setTimeout(r, 8));
p.emit('tool_call', 'call-late-ocr', 'operate_computer', { action: 'click' });
await new Promise((r) => setTimeout(r, 40));
ocrDelayMs = 0;
assert.deepEqual({ ocr: counts.ocr, sel: counts.sel, dlg: counts.dlg, comp: counts.comp, local: counts.local, wire: p.wire.length }, { ocr: 1, sel: 0, dlg: 0, comp: 0, local: 1, wire: 0 });

resetCounts();
selMode = 'ok';
p.emit('speech_started');
p.emit('transcript', 'user', '我现在选取了什么', true);
await new Promise((r) => setTimeout(r, 25));
p.emit('tool_call', 'call-late-sel', 'operate_computer', { action: 'click' });
p.emit('transcript', 'assistant', '选区答案_LATE_OK', true);
await new Promise((r) => setTimeout(r, 15));
assert.deepEqual({ ocr: counts.ocr, sel: counts.sel, dlg: counts.dlg, comp: counts.comp, local: counts.local, wire: p.wire.length }, { ocr: 0, sel: 1, dlg: 0, comp: 0, local: 0, wire: 1 });
assert.ok(orch.getTranscripts().some((t) => t.role === 'assistant' && t.text.includes('选区答案_LATE_OK')), 'Late tool must not swallow selection cloud reply');

// 2e2. 把字句明确窗口重读 + 早到/晚到工具拦截
resetCounts();
p.emit('speech_started');
p.emit('tool_call', 'call-ba-early', 'operate_computer', { action: 'click' });
p.emit('transcript', 'user', '把这个窗口再读一遍', true);
await new Promise((r) => setTimeout(r, 30));
assert.deepEqual({ ocr: counts.ocr, sel: counts.sel, dlg: counts.dlg, comp: counts.comp, local: counts.local, wire: p.wire.length }, { ocr: 1, sel: 0, dlg: 0, comp: 0, local: 1, wire: 0 });

await orch.stopSession();
console.log('[test-co025] PASS all 5 target phrases, equivalents, L1/L0/L2 exclusion, negatives, and early/late tool races');
