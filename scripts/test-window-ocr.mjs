import assert from 'node:assert/strict';
import cp from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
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
    external: ['electron', 'koffi', 'sherpa-onnx-node'],
  });
  const code = out.outputFiles[0].text;
  const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
  return import(url);
}

const {WECHAT_DRAFT_SCRIPT}=await loadTs('electron/main/desktop/wechat-draft.ts');
const ocrMod = await loadTs('electron/main/desktop/window-ocr.ts');
const orchMod = await loadTs('electron/main/orchestrator.ts');

const {
  WINDOW_OCR_PROBE_SCRIPT,
  buildLocalWindowSpeech,
  createWindowOcrReader,
  detectAttachmentCard,
  MAX_OCR_SPEECH_CHARS,
  sanitizeWindowOcrText,
} = ocrMod;
const { LingxiOrchestrator } = orchMod;

// 1. CO-027 迁移：本地肯定句白名单 classifyWindowOcrIntent 已移除，入口由原生 read_active_window 工具与 test-co027.mjs 覆盖。

// 2. 附件卡片声明、报表局限、脱敏与限量
assert.equal(detectAttachmentCard('张三发送了 季度周报.xlsx 2.4MB 已发送'), true);
assert.equal(detectAttachmentCard('普通聊天消息：明天上午十点开会'), false);

const chatSpeech = buildLocalWindowSpeech(
  {
    type: 'window_text',
    reason: 'ok',
    content: '张三：请看 季度周报.xlsx 2.4MB 已发送，路径 D:\\Private\\secret.xlsx，密码：DEMO_999',
    truncated: false,
    maskedDraftCount: 1,
    width: 600,
    height: 400,
    processName: 'QQ.exe',
    latencyMs: 120,
  },
  'chat',
);
assert.ok(chatSpeech.includes('仅见文件卡片未读正文'));
assert.ok(chatSpeech.length <= MAX_OCR_SPEECH_CHARS);
assert.ok(!chatSpeech.includes('DEMO_999'));
assert.ok(!chatSpeech.includes('D:\\Private'));

const reportSpeech = buildLocalWindowSpeech(
  {
    type: 'window_text',
    reason: 'ok',
    content: '一月营收 1200 万 ' + '测试数据'.repeat(120),
    truncated: false,
    maskedDraftCount: 0,
    width: 800,
    height: 600,
    processName: 'EXCEL.EXE',
    latencyMs: 180,
  },
  'report',
);
assert.ok(reportSpeech.includes('对齐可能不准'));
assert.ok(reportSpeech.includes('一月营收 1200 万'));
assert.ok(reportSpeech.includes('其余省略'));
assert.ok(reportSpeech.length <= MAX_OCR_SPEECH_CHARS);

// 2b. OCR 空格拆分敏感行脱敏（保留正常行普通数字）
const spacedSanitized = sanitizeWindowOcrText(
  '金 桂 演 练 7319\r\n密 码 ： 849261\r\n验 证 码 482 910\r\n口 令 ； abc9876\r\npass word : s3cr3t!\r\n订单编号 20260412',
);
assert.ok(spacedSanitized.includes('7319'), `normal line number lost: ${spacedSanitized}`);
assert.ok(spacedSanitized.includes('20260412'), `ordinary order number lost: ${spacedSanitized}`);
assert.equal(spacedSanitized.includes('849261'), false, `spaced password leaked: ${spacedSanitized}`);
assert.equal(spacedSanitized.includes('482'), false, `spaced otp leaked: ${spacedSanitized}`);
assert.equal(spacedSanitized.includes('abc9876'), false, `spaced passcode leaked: ${spacedSanitized}`);
assert.equal(spacedSanitized.includes('s3cr3t'), false, `spaced english password leaked: ${spacedSanitized}`);
assert.equal(/密\s*码/.test(spacedSanitized), false, `spaced label should be redacted: ${spacedSanitized}`);

const sanitizedReader = createWindowOcrReader({
  async query() {
    return {
      kind: 'window_text',
      reason: 'ok',
      processName: 'demo.exe',
      windowTitle: '演练',
      content: '金 桂 演 练 7319\n密 码 ： 849261',
      width: 600,
      height: 300,
    };
  },
});
const sanitizedRes = await sanitizedReader();
assert.equal(sanitizedRes.type, 'window_text');
assert.ok(sanitizedRes.content.includes('7319'));
assert.equal(sanitizedRes.content.includes('849261'), false);
assert.equal(/密\s*码/.test(sanitizedRes.content), false);

// 3. 宿主端隐私黑名单、未知来源、受保护、黑帧、变化窗与并发 busy
for (const [label, payload, expected] of [
  ['unknown_window', { kind: 'window_text', reason: 'ok', processName: '', windowTitle: '示例', content: 'abc', width: 400, height: 300 }, 'unknown_window'],
  ['password_manager', { kind: 'window_text', reason: 'ok', processName: '1Password.exe', windowTitle: '1Password', content: 'abc', width: 400, height: 300 }, 'password_manager'],
  ['terminal_window', { kind: 'window_text', reason: 'ok', processName: 'WindowsTerminal.exe', windowTitle: 'PowerShell', content: 'abc', width: 400, height: 300 }, 'terminal_window'],
  ['payment_or_auth', { kind: 'window_text', reason: 'ok', processName: 'chrome.exe', windowTitle: '扫码支付 - 收银台', content: 'abc', width: 400, height: 300 }, 'payment_or_auth'],
  ['protected_window', { kind: 'none', reason: 'protected_window', processName: 'demo.exe', windowTitle: '演示', width: 400, height: 300 }, 'protected_window'],
  ['password_field', { kind: 'none', reason: 'password_field', processName: 'demo.exe', windowTitle: '演示', width: 400, height: 300 }, 'password_field'],
  ['blank_frame', { kind: 'none', reason: 'blank_frame', processName: 'demo.exe', windowTitle: '演示', width: 400, height: 300 }, 'blank_frame'],
  ['window_changed', { kind: 'none', reason: 'window_changed', processName: 'demo.exe', windowTitle: '演示', width: 400, height: 300 }, 'window_changed'],
  ['size_limit', { kind: 'none', reason: 'size_limit', processName: 'demo.exe', windowTitle: '演示', width: 5000, height: 5000 }, 'size_limit'],
]) {
  const reader = createWindowOcrReader({ async query() { return payload; } });
  const res = await reader();
  assert.equal(res.type, 'none', label);
  assert.equal(res.reason, expected, label);
}

let releaseBusy;
const busyReader = createWindowOcrReader({
  query: () => new Promise((r) => { releaseBusy = () => r({ kind: 'none', reason: 'empty', processName: 'demo.exe', windowTitle: '演示', width: 300, height: 200 }); }),
});
const bp1 = busyReader();
const bp2 = await busyReader();
assert.equal(bp2.reason, 'busy');
releaseBusy();
await bp1;

// 4. 编排器隔离联动：0 云端外发、0 历史落盘、与 L0/L1 严格互斥、换话题中止
function createMockProvider() {
  const listeners = new Map();
  const wire = [];
  const cloudReceipts = [];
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
    submitToolResult() {},
    async synthesizeReceipt(msg) { cloudReceipts.push(msg); return Buffer.alloc(48); },
    on(ev, fn) { (listeners.get(ev) ?? listeners.set(ev, []).get(ev)).push(fn); },
    emit(ev, ...args) { for (const fn of listeners.get(ev) ?? []) fn(...args); },
    wire,
    cloudReceipts,
  };
}

const p = createMockProvider();
const localPlayed = [];
let selCalls = 0, dlgCalls = 0, ocrCalls = 0, computerCalls = 0;
let ocrMode = 'chat';
let pendingOcrResolve = null;
let lastOcrSignal = null;

const orch = new LingxiOrchestrator({
  loadConfig: () => ({ dashscopeApiKey: 'offline', projects: [], silenceTimeoutSec: 0 }),
  memory: { buildGreetingSystemPrompt: () => '', appendSessionSummary() {} },
  createProvider: () => p,
  intentFetch: async (_url, init) => {
    const req = JSON.parse(JSON.parse(init.body).messages[1].content);
    const decision = /弹窗/.test(req.utterance) ? 'dialog' : /聊天/.test(req.utterance) ? 'chat' : /报表/.test(req.utterance) ? 'report' : /窗口/.test(req.utterance) ? 'window' : 'selection';
    return {
      ok: true,
      json: async () => ({ choices: [{ message: { content: JSON.stringify({ decision }) } }] }),
    };
  },
  send() {},
  onChange() {},
  freeTalkMode: 'server_vad',
  onReviewSpeech: () => null,
  onComputer: () => { computerCalls += 1; return { ok: true, message: 'SHOULD_NOT_RUN' }; },
  readReceipt: async (msg) => { localPlayed.push(msg); return Buffer.from('LOCAL'); },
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
      else localPlayed.push(msg);
      return 'played';
    },
  },
  grabSelection: async () => {
    selCalls += 1;
    return { type: 'none', reason: 'uia_unsupported', windowTitle: 'QQ', processName: 'QQ.exe', latencyMs: 8 };
  },
  readErrorDialog: async () => {
    dlgCalls += 1;
    return { type: 'none', reason: 'not_dialog', nodeCount: 2, processName: 'QQ.exe', latencyMs: 9 };
  },
  readWindowOcr: async (signal) => {
    ocrCalls += 1;
    lastOcrSignal = signal;
    if (ocrMode === 'hang') {
      return new Promise((r) => { pendingOcrResolve = r; });
    }
    return {
      type: 'window_text',
      reason: 'ok',
      content: '内部敏感标记_ONLY_LOCAL 合同.pdf 1.2MB 已发送',
      truncated: false,
      maskedDraftCount: 1,
      width: 640,
      height: 480,
      processName: 'QQ.exe',
      latencyMs: 140,
    };
  },
});

await orch.startSession({ wakeReply: false });

// 4a. 选区失败绝不降级 OCR（CO-027 原生工具触发）
p.emit('speech_started');
p.emit('transcript', 'user', '我现在选中的是什么？', true);
p.emit('tool_call', 'call-sel-1', 'read_active_selection', {});
await new Promise((r) => setTimeout(r, 20));
assert.equal(selCalls, 1);
assert.equal(ocrCalls, 0);

// 4b. L1 弹窗被拒绝不降级 OCR
p.emit('speech_started');
p.emit('transcript', 'user', '帮我读一下这个报错弹窗', true);
p.emit('tool_call', 'call-dlg-1', 'read_error_dialog', {});
await new Promise((r) => setTimeout(r, 20));
assert.equal(dlgCalls, 1);
assert.equal(ocrCalls, 0);

// 4c. 明确要求读当前聊天窗口：仅走本机播报，0 云端发送、0 历史落盘、0 云端合成
const playedBefore = localPlayed.length;
p.emit('speech_started');
p.emit('transcript', 'user', '帮我读一下当前聊天窗口', true);
p.emit('tool_call', 'call-ocr-1', 'read_active_window', { kind: 'chat' });
await new Promise((r) => setTimeout(r, 25));
assert.equal(ocrCalls, 1);
assert.equal(p.wire.length, 0);
assert.equal(p.cloudReceipts.length, 0);
assert.equal(localPlayed.length, playedBefore + 1);
assert.ok(localPlayed.at(-1).includes('内部敏感标记_ONLY_LOCAL'));
assert.ok(localPlayed.at(-1).includes('仅见文件卡片未读正文'));
assert.ok(localPlayed.at(-1).length <= MAX_OCR_SPEECH_CHARS);
const allTranscriptText = JSON.stringify(orch.getTranscripts());
assert.equal(allTranscriptText.includes('内部敏感标记_ONLY_LOCAL'), false);

// 4c2. 工具抢入竞态：read_active_window 与 operate_computer 同轮互斥，不进 onComputer
const playedBeforeRace = localPlayed.length;
p.emit('speech_started');
p.emit('tool_call', 'call-ocr-race', 'read_active_window', { kind: 'report' });
p.emit('tool_call', 'call-race-1', 'operate_computer', { action: 'open' });
p.emit('transcript', 'user', '看一下当前打开的报表', true);
await new Promise((r) => setTimeout(r, 25));
assert.equal(computerCalls, 0);
assert.equal(localPlayed.length, playedBeforeRace + 1);

// 4d. 换话题/打断后：AbortSignal 触发，迟到旧 OCR 绝不播报
ocrMode = 'hang';
const playedBeforeHang = localPlayed.length;
p.emit('speech_started');
p.emit('transcript', 'user', '看一下当前打开的报表', true);
p.emit('tool_call', 'call-ocr-hang', 'read_active_window', { kind: 'report' });
await new Promise((r) => setTimeout(r, 15));
assert.equal(lastOcrSignal.aborted, false);
p.emit('speech_started');
assert.equal(lastOcrSignal.aborted, true);
pendingOcrResolve({
  type: 'window_text',
  reason: 'ok',
  content: 'STALE_REPORT_888',
  truncated: false,
  maskedDraftCount: 0,
  width: 600,
  height: 400,
  processName: 'EXCEL.EXE',
  latencyMs: 200,
});
await new Promise((r) => setTimeout(r, 25));
assert.equal(localPlayed.length, playedBeforeHang);
await orch.stopSession();

// 5. 隔离桌面合成窗口真实 PrintWindow + 真实 Windows.Media.Ocr (zh-Hans-CN) 实测
const csc = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe');
assert.ok(fs.existsSync(csc), 'csc.exe not found');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-ocr-fix-'));
const csPath = path.join(tmpDir, 'Fixture23.cs');
const exePath = path.join(tmpDir, 'Fixture23.exe');

import {fixtureCs} from './hand-eye-windows.mjs';

const realResults = [];
try {
  fs.writeFileSync(csPath, fixtureCs, 'utf8');
  cp.execFileSync(csc, ['/nologo', '/target:exe', `/out:${exePath}`, '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', csPath], {
    windowsHide: true,
    stdio: 'pipe',
  });

  async function runIsolatedOcrCase(mode) {
    const desktop = 'LxIsolated23_' + randomUUID().replaceAll('-', '');
    const win = cp.spawn(exePath, [desktop, mode], { windowsHide: true, timeout: 15000, stdio: ['pipe', 'pipe', 'pipe'] });
    let probeChild = null;
    try {
      const [buf] = await Promise.race([
        once(win.stdout, 'data'),
        once(win, 'exit').then(() => { throw Error(`fixture ${mode} exited early`); }),
      ]);
      const [hwnd, pid] = buf.toString().trim().split(/\s+/).map(Number);
      assert.ok(Number.isSafeInteger(hwnd) && hwnd > 0, `invalid hwnd for ${mode}`);

      const header =
        "$ErrorActionPreference='Stop'\n[Console]::OutputEncoding=[Text.Encoding]::UTF8\n" +
        "[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes('" + exePath.replaceAll("'", "''") + "'))\n";
      const entry = '[LxOcr.Win32]::GetForegroundWindow()';
      const guard = `[Fixture23]::ActiveFixture(${hwnd},${pid})`;
      assert.ok(WINDOW_OCR_PROBE_SCRIPT.includes(entry));
      let script = header + WINDOW_OCR_PROBE_SCRIPT.replace(entry, guard);
      if(mode==='chat'){
        // Guard the fixture by exact handle, owning PID, active isolated desktop and test process name.
        const draft=WECHAT_DRAFT_SCRIPT.split('try{Set-ChatDraft')[0]
          .replace('[LxDraft]::GetForegroundWindow()',guard)
          .replace('^(Weixin|WeChat)$','^Fixture23$');
        const run=`
$q=@{hwnd=${hwnd};pid=${pid};createdAt=[Diagnostics.Process]::GetProcessById(${pid}).StartTime.ToFileTimeUtc().ToString();text='DRAFT_SECRET_999'}
$one=Set-ChatDraft $q
$q.text='must not overwrite'
$two=Set-ChatDraft $q
$q.hwnd=1
$three=Set-ChatDraft $q
if("$one/$two/$three" -ne 'ok/occupied/changed'){throw "Draft check failed $one/$two/$three"}
`;
        script=header+draft+run+WINDOW_OCR_PROBE_SCRIPT.replace(entry,guard);
      }
      const ps1Path = path.join(tmpDir, `probe-${mode}.ps1`);
      fs.writeFileSync(ps1Path, '\uFEFF' + script, 'utf8');

      const startBoot = performance.now();
      probeChild = cp.spawn(exePath, [desktop, 'probe', ps1Path], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
      probeChild.stderr.setEncoding('utf8');
      probeChild.stderr.on('data', (d) => process.stderr.write(`[probe-${mode}] ${d}`));
      let outBuf = '';
      let readyResolve, resResolve;
      const readyP = new Promise((r) => { readyResolve = r; });
      const resP = new Promise((r) => { resResolve = r; });
      probeChild.stdout.setEncoding('utf8');
      probeChild.stdout.on('data', (chunk) => {
        outBuf += chunk;
        let idx;
        while ((idx = outBuf.indexOf('\n')) >= 0) {
          const line = outBuf.slice(0, idx).trim();
          outBuf = outBuf.slice(idx + 1);
          if (!line) continue;
          try {
            const msg = JSON.parse(line.replace(/^\uFEFF/, ''));
            if (msg.ready === true) readyResolve();
            else resResolve(msg);
          } catch {}
        }
      });
      await Promise.race([readyP, new Promise((_, rej) => setTimeout(() => rej(Error(`probe ready timeout (${mode})`)), 8000))]);
      const warmMs = Math.round(performance.now() - startBoot);

      const qStart = performance.now();
      probeChild.stdin.write(JSON.stringify({ id: 1, selfPid: process.pid, maxChars: 800, maxDim: 4096, maxRenderDim: 1920 }) + '\n');
      const rawRes = await Promise.race([
        resP,
        new Promise((_, rej) => setTimeout(() => rej(Error(`probe query timeout (${mode}), outBuf=${JSON.stringify(outBuf)}`)), 5000)),
      ]);
      const ocrMs = Math.round(performance.now() - qStart);
      realResults.push({ mode, warmMs, ocrMs, source:rawRes.source, kind: rawRes.kind, reason: rawRes.reason, maskedDraftCount: rawRes.maskedDraftCount ?? 0, textLen: (rawRes.content || '').length });
      return rawRes;
    } finally {
      try { probeChild?.stdin?.end(); } catch {}
      try { if (probeChild?.pid) cp.execFileSync('taskkill.exe', ['/PID', String(probeChild.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch {}
      try { if (win.pid) cp.execFileSync('taskkill.exe', ['/PID', String(win.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch {}
    }
  }

  const chatRes = await runIsolatedOcrCase('chat');
  assert.equal(chatRes.source,'uia',JSON.stringify(chatRes));
  assert.equal(chatRes.kind, 'window_text', JSON.stringify(chatRes));
  assert.equal(chatRes.reason, 'ok');
  const compact = String(chatRes.content || '').replace(/\s+/g, '');
  assert.ok(compact.includes('灵犀') && compact.includes('2026'), `OCR text mismatch: ${chatRes.content}`);
  assert.equal(compact.includes('DRAFT_SECRET_999'), false, `Draft should be masked: ${chatRes.content}`);
  assert.ok((chatRes.maskedDraftCount ?? 0) >= 1, 'Expected chat draft textbox to be masked');
  assert.equal(detectAttachmentCard(chatRes.content), true, `Expected attachment card detection on: ${chatRes.content}`);

  const pwdRes = await runIsolatedOcrCase('password');
  assert.equal(pwdRes.kind, 'none');
  assert.equal(pwdRes.reason, 'password_field');

  const deepPwdRes = await runIsolatedOcrCase('deep_password');
  assert.equal(deepPwdRes.kind, 'none');
  assert.equal(deepPwdRes.reason, 'password_field');

  const bigDraftRes = await runIsolatedOcrCase('big_draft');
  assert.equal(bigDraftRes.source,'ocr',JSON.stringify(bigDraftRes));
  assert.equal(bigDraftRes.kind, 'window_text', JSON.stringify(bigDraftRes));
  assert.equal(bigDraftRes.reason, 'ok');
  const bigCompact = String(bigDraftRes.content || '').replace(/\s+/g, '');
  assert.ok(bigCompact.includes('6271'), `Expected top text 6271: ${bigDraftRes.content}`);
  assert.equal(bigCompact.includes('8364'), false, `Big draft 8364 leaked: ${bigDraftRes.content}`);
  assert.ok((bigDraftRes.maskedDraftCount ?? 0) >= 1);

  const blankRes = await runIsolatedOcrCase('blank');
  assert.equal(blankRes.kind, 'none');
  assert.equal(blankRes.reason, 'blank_frame');

  const protRes = await runIsolatedOcrCase('protected');
  assert.equal(protRes.kind, 'none');
  assert.equal(protRes.reason, 'protected_window');

  const splitRaw = await runIsolatedOcrCase('split_secret');
  assert.equal(splitRaw.kind, 'window_text', JSON.stringify(splitRaw));
  assert.equal(splitRaw.reason, 'ok');
  const splitReader = createWindowOcrReader({ async query() { return splitRaw; } });
  const splitHandled = await splitReader();
  assert.equal(splitHandled.type, 'window_text');
  const splitSpeech = buildLocalWindowSpeech(splitHandled, 'window');
  assert.ok(splitSpeech.includes('7319'), `Expected normal line 7319 preserved: ${splitSpeech}`);
  assert.equal(splitSpeech.includes('849261'), false, `Synthetic password leaked into speech: ${splitSpeech}`);
  assert.equal(/密\s*码/.test(splitSpeech), false, `Spaced password label leaked into speech: ${splitSpeech}`);
} finally {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}

console.log('[test-window-ocr] PASS offline + isolated real PrintWindow/Windows.Media.Ocr:', JSON.stringify(realResults));
