/**
 * CO-034 定向隔离测试：
 * 1. 只读回合分段计时（voice-stages.json 复用、脱敏、缺项不填假零、本地/远端/播报请求真实边界、默认关闭不额外写盘、不重复核验）；
 * 2. 窗口身份保护（tool 与 followup 双路径、等待意图前绑定 + 读前/读后复核、同窗标题/位置/改选不误拦、切窗/PID复用/无法确认即停、无关闲聊不误拦、新轮切目标可读）；
 * 3. 真实 Windows 隔离窗口站（--child-winsta）：仅自建两个 Win32 窗口（LxCo034WinA/B），走真实 Win32/Koffi 窗口身份路径，零接触个人窗口/剪贴板/麦克风/云端。
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import esbuild from 'esbuild';

const require = createRequire(import.meta.url);
const __filename = fileURLToPath(import.meta.url);
const root = path.resolve(path.dirname(__filename), '..');

function loadTsModule(relPath) {
  const res = esbuild.buildSync({
    entryPoints: [path.join(root, relPath)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
    external: ['electron', 'koffi'],
  });
  const mod = { exports: {} };
  new Function('require', 'module', 'exports', '__filename', res.outputFiles[0].text)(
    require,
    mod,
    mod.exports,
    path.join(root, 'dist/main/index.cjs'),
  );
  return mod.exports;
}

class FakeProvider extends EventEmitter {
  constructor() {
    super();
    this.connected = false;
    this.toolResults = [];
    this.replacedPrompts = [];
    this.dropped = 0;
  }
  isConnected() { return this.connected; }
  async connect() { this.connected = true; }
  async disconnect() { this.connected = false; }
  sendAudio() {}
  commitAudio() {}
  clearInputAudio() {}
  requestResponse() {}
  sendTextPrompt() {}
  interrupt() {}
  dropCurrentResponse() { this.dropped += 1; }
  replaceResponseWithText(prompt) { this.replacedPrompts.push(prompt); }
  submitToolResult(callId, json, respond) {
    this.toolResults.push({ callId, data: JSON.parse(json), respond });
  }
}

function makeFakeReports(opts = {}) {
  const traces = [];
  let playCalls = 0;
  return {
    traces,
    get playCalls() { return playCalls; },
    protected: false,
    blocked: false,
    active: false,
    replying: false,
    trace(stage) { traces.push(stage); },
    replyAudio() {},
    resetSession() {},
    takeFloor() {},
    stop() { return 'idle'; },
    play(_msg, _voice, onFirstAudioSent) {
      playCalls += 1;
      return new Promise((resolve) => {
        setTimeout(() => {
          if (opts.emitFirstAudio !== false && typeof onFirstAudioSent === 'function') {
            onFirstAudioSent();
          }
          resolve(opts.outcome ?? 'played');
        }, opts.delayMs ?? 5);
      });
    },
  };
}

function makeBaseOptions(provider, extra = {}) {
  const sent = [];
  return {
    sent,
    options: {
      loadConfig: () => ({
        dashscopeApiKey: 'test-offline-key',
        dashscopeWorkspaceId: '',
        realtimeEndpoint: 'wss://dashscope.aliyuncs.com/api-ws/v1/realtime',
        realtimeModel: 'qwen-omni-turbo-realtime',
        silenceTimeoutSec: 0,
        projects: [],
      }),
      memory: {
        buildGreetingSystemPrompt: () => 'sys',
        appendSessionSummary: () => {},
      },
      createProvider: () => provider,
      send: (ch, payload) => sent.push({ ch, payload }),
      onChange: () => {},
      ...extra,
    },
  };
}

const wait = (ms) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------------------
// 私有窗口站子进程：真实 Win32/Koffi + 自建双窗口隔离实测
// ---------------------------------------------------------------------------
if (process.argv.includes('--child-winsta')) {
  const koffi = require('koffi');
  const user32 = koffi.load('user32.dll');
  const kernel32 = koffi.load('kernel32.dll');

  const CreateWindowStationW = user32.func(
    'uintptr_t CreateWindowStationW(const char16_t *name, uint32_t flags, uint32_t access, uintptr_t sa)',
  );
  const SetProcessWindowStation = user32.func('int SetProcessWindowStation(uintptr_t hWinSta)');
  const CloseWindowStation = user32.func('int CloseWindowStation(uintptr_t hWinSta)');
  const CreateDesktopW = user32.func(
    'uintptr_t CreateDesktopW(const char16_t *name, const char16_t *dev, uintptr_t devmode, uint32_t flags, uint32_t access, uintptr_t sa)',
  );
  const SetThreadDesktop = user32.func('int SetThreadDesktop(uintptr_t hDesk)');
  const CloseDesktop = user32.func('int CloseDesktop(uintptr_t hDesk)');
  const CreateWindowExW = user32.func(
    'uintptr_t CreateWindowExW(uint32_t ex, const char16_t *cls, const char16_t *name, uint32_t style, int x, int y, int w, int h, uintptr_t p, uintptr_t m, uintptr_t i, uintptr_t param)',
  );
  const ShowWindow = user32.func('int ShowWindow(uintptr_t hWnd, int nCmdShow)');
  const SetForegroundWindow = user32.func('int SetForegroundWindow(uintptr_t hWnd)');
  const SetWindowTextW = user32.func('int SetWindowTextW(uintptr_t hWnd, const char16_t *text)');
  const MoveWindow = user32.func('int MoveWindow(uintptr_t hWnd, int x, int y, int w, int h, int repaint)');
  const DestroyWindow = user32.func('int DestroyWindow(uintptr_t hWnd)');
  const GetLastError = kernel32.func('uint32_t GetLastError()');

  const stationName = 'LXCo034_' + crypto.randomBytes(6).toString('hex');
  const GENERIC_ALL = 0x10000000;
  const hWinSta = Number(CreateWindowStationW(stationName, 0, GENERIC_ALL, 0));
  if (!hWinSta) {
    console.log(JSON.stringify({ isolated: false, stage: 'CreateWindowStationW', errorCode: Number(GetLastError()) }));
    process.exit(1);
  }
  if (!SetProcessWindowStation(hWinSta)) {
    const err = Number(GetLastError());
    CloseWindowStation(hWinSta);
    console.log(JSON.stringify({ isolated: false, stage: 'SetProcessWindowStation', errorCode: err }));
    process.exit(1);
  }
  const hDesk = Number(CreateDesktopW('IsoDesk', null, 0, 0, GENERIC_ALL, 0));
  if (!hDesk || !SetThreadDesktop(hDesk)) {
    const err = Number(GetLastError());
    if (hDesk) CloseDesktop(hDesk);
    CloseWindowStation(hWinSta);
    console.log(JSON.stringify({ isolated: false, stage: 'CreateDesktopW/SetThreadDesktop', errorCode: err }));
    process.exit(1);
  }

  const WS_OVERLAPPEDWINDOW = 0x00cf0000;
  const WS_VISIBLE = 0x10000000;
  const winA = Number(CreateWindowExW(0, 'STATIC', 'LxCo034WinA', WS_OVERLAPPEDWINDOW | WS_VISIBLE, 10, 10, 220, 140, 0, 0, 0, 0));
  const winB = Number(CreateWindowExW(0, 'STATIC', 'LxCo034WinB', WS_OVERLAPPEDWINDOW | WS_VISIBLE, 260, 10, 220, 140, 0, 0, 0, 0));
  assert.ok(winA > 0 && winB > 0 && winA !== winB, 'failed to create isolated self-owned windows');
  ShowWindow(winA, 5);
  ShowWindow(winB, 5);

  const { createWin32WindowIdentityProvider, isSameWindowIdentity } = loadTsModule('electron/main/desktop/window-identity.ts');
  const { LingxiOrchestrator } = loadTsModule('electron/main/orchestrator.ts');

  // 非活跃隔离窗口站下真实 GetForegroundWindow() 返回 0 -> 验证 fail-closed 返回 null
  const rawDefaultProvider = createWin32WindowIdentityProvider();
  assert.equal(rawDefaultProvider(), null, 'non-active private desktop GetForegroundWindow() === 0 fails closed');

  // 针对私有窗口站内自建的真实 Win32 窗口（winA/winB），走真实 GetWindowThreadProcessId + OpenProcess(0x1000) + GetProcessTimes + CloseHandle
  let activeSelfWin = winA;
  const realProvider = createWin32WindowIdentityProvider({ getForegroundHwnd: () => activeSelfWin });

  try {
    // 1. 真实获取自建窗口 A 身份，修改标题与位置后身份保持一致
    activeSelfWin = winA;
    const idA1 = realProvider();
    assert.ok(idA1 && idA1.hwnd === winA && idA1.pid === process.pid && /^[1-9]\d+$/.test(idA1.createdAt), 'winA real identity valid');
    SetWindowTextW(winA, 'LxCo034WinA-Renamed');
    MoveWindow(winA, 50, 60, 260, 180, 1);
    const idA2 = realProvider();
    assert.equal(isSameWindowIdentity(idA1, idA2), true, 'same window after title/move change keeps identical identity');

    // 2. 切到自建窗口 B，身份发生变化
    activeSelfWin = winB;
    const idB1 = realProvider();
    assert.ok(idB1 && idB1.hwnd === winB && idB1.pid === process.pid && idB1.createdAt === idA1.createdAt, 'winB real identity valid');
    assert.equal(isSameWindowIdentity(idA1, idB1), false, 'switching winA -> winB changes identity');

    // 3. 在真实 Orchestrator 中跑通：同窗成功 -> 意图等待中切窗拦截 -> 新一轮切到 B 正常读取
    activeSelfWin = winA;
    const fakeProvider = new FakeProvider();
    const fakeReports = makeFakeReports();
    const timings = [];
    let grabCalls = 0;
    let switchDuringIntent = false;
    const { options } = makeBaseOptions(fakeProvider, {
      reports: fakeReports,
      readReceipt: async () => Buffer.alloc(960),
      readTimingEnabled: true,
      onReadTurnTiming: (rec) => timings.push(rec),
      getWindowIdentity: realProvider,
      verifyReadIntent: async () => {
        if (switchDuringIntent) {
          activeSelfWin = winB;
        }
        return { decision: 'selection', matched: true, reason: 'ok', latencyMs: 12 };
      },
      grabSelection: async () => {
        grabCalls += 1;
        return { type: 'text', content: '自建测试选区', truncated: false, windowTitle: 'LxCo034WinA', processName: 'node.exe', latencyMs: 4 };
      },
    });
    const orch = new LingxiOrchestrator(options);
    await orch.startSession({ greeting: false });

    // 回合 1：同窗 winA 读取成功（期间移动窗口与改标题不误拦）
    fakeProvider.emit('speech_started');
    fakeProvider.emit('transcript', 'user', '这段字什么意思', true);
    fakeProvider.emit('tool_call', 'call-real-1', 'read_active_selection', {});
    SetWindowTextW(winA, 'LxCo034WinA-ScrollTitle');
    MoveWindow(winA, 80, 90, 260, 180, 1);
    await wait(30);
    assert.equal(grabCalls, 1, 'same-window real Win32 read succeeds');
    assert.equal(fakeProvider.toolResults.at(-1)?.data?.ok, true);
    fakeProvider.emit('audio_delta', Buffer.alloc(960));
    fakeProvider.emit('response_done');

    // 回合 2：等待意图期间从 winA 切到 winB -> 读前复核拦截，零读取
    switchDuringIntent = true;
    fakeProvider.emit('speech_started');
    fakeProvider.emit('transcript', 'user', '读一下这段', true);
    fakeProvider.emit('tool_call', 'call-real-2', 'read_active_selection', {});
    await wait(30);
    assert.equal(grabCalls, 1, 'window switch during intent stops before read');
    assert.equal(fakeProvider.toolResults.at(-1)?.data?.reason, 'window_changed');
    assert.equal(fakeProvider.toolResults.at(-1)?.respond, false);

    // 回合 3：新一轮已在 winB 上，正常读取
    switchDuringIntent = false;
    fakeProvider.emit('speech_started');
    fakeProvider.emit('transcript', 'user', '读一下现在这个', true);
    fakeProvider.emit('tool_call', 'call-real-3', 'read_active_selection', {});
    await wait(30);
    assert.equal(grabCalls, 2, 'next turn on winB succeeds');
    assert.equal(fakeProvider.toolResults.at(-1)?.data?.ok, true);

    await orch.stopSession();
    console.log(JSON.stringify({
      isolated: true,
      winA,
      winB,
      pid: process.pid,
      createdAtValid: /^[1-9]\d+$/.test(idA1.createdAt),
      grabCalls,
      timingsCount: timings.length,
    }));
  } finally {
    DestroyWindow(winA);
    DestroyWindow(winB);
    CloseDesktop(hDesk);
    CloseWindowStation(hWinSta);
  }
  process.exit(0);
}

// ---------------------------------------------------------------------------
// 主测试流程：单元/注入全覆盖 + 启动私有窗口站实测
// ---------------------------------------------------------------------------
async function runMainTests() {
  const { LingxiOrchestrator } = loadTsModule('electron/main/orchestrator.ts');
  const { isReadTimingEnabled, sanitizeReadTurnTiming } = loadTsModule('electron/main/voice/read-turn-timing.ts');
  const { voiceDiagnostic } = loadTsModule('electron/main/voice/diagnostics.ts');
  const { isValidWindowIdentity, isSameWindowIdentity } = loadTsModule('electron/main/desktop/window-identity.ts');

  // 1. 开关判定：打包默认关，开发态或显式 LINGXI_READ_TIMING=1 开
  assert.equal(isReadTimingEnabled({ isPackaged: true, env: {} }), false);
  assert.equal(isReadTimingEnabled({ isPackaged: false, env: {} }), true);
  assert.equal(isReadTimingEnabled({ isPackaged: true, env: { LINGXI_READ_TIMING: '1' } }), true);
  assert.equal(isReadTimingEnabled({ isPackaged: false, env: { LINGXI_READ_TIMING: '0' } }), false);
  assert.equal(isReadTimingEnabled({ explicit: false, isPackaged: false, env: { LINGXI_READ_TIMING: '1' } }), false);

  // 2. 脱敏白名单与缺项不填假零
  const sanitized = sanitizeReadTurnTiming({
    seq: 3,
    path: 'tool',
    kind: 'selection',
    outcome: 'ok',
    asrToIntentStartMs: 12.4,
    intentMs: 45.6,
    readMs: undefined,
    asrToFirstAudioSentMs: Number.NaN,
    // @ts-ignore 故意注入违禁字段
    userText: '秘密原文',
    windowTitle: '私人窗口',
    hwnd: 99999,
  });
  assert.deepEqual(Object.keys(sanitized).sort(), ['asrToIntentStartMs', 'intentMs', 'kind', 'outcome', 'path', 'seq']);
  assert.equal(sanitized.asrToIntentStartMs, 12);
  assert.equal(sanitized.intentMs, 46);
  assert.equal('readMs' in sanitized, false);
  assert.equal('asrToFirstAudioSentMs' in sanitized, false);
  assert.equal('userText' in sanitized, false);
  assert.equal('windowTitle' in sanitized, false);
  assert.equal('hwnd' in sanitized, false);

  // 3. WindowIdentity 校验（含 PID 复用检测）
  const wA = { hwnd: 1001, pid: 2001, createdAt: '133800000000000001' };
  const wA_pidReused = { hwnd: 1001, pid: 2001, createdAt: '133800000000999999' };
  const wB = { hwnd: 1002, pid: 2002, createdAt: '133800000000000002' };
  assert.equal(isValidWindowIdentity(wA), true);
  assert.equal(isValidWindowIdentity({ hwnd: 0, pid: 2001, createdAt: '133800000000000001' }), false);
  assert.equal(isValidWindowIdentity({ hwnd: 1001, pid: 2001, createdAt: '0' }), false);
  assert.equal(isSameWindowIdentity(wA, { ...wA }), true);
  assert.equal(isSameWindowIdentity(wA, wA_pidReused), false);
  assert.equal(isSameWindowIdentity(wA, wB), false);
  assert.equal(isSameWindowIdentity(wA, null), false);

  // 4. 默认关闭不额外写盘
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-co034-off-'));
    const stagesFile = path.join(tmpDir, 'voice-stages.json');
    const trace = voiceDiagnostic(stagesFile);
    const provider = new FakeProvider();
    let emitCount = 0;
    const { options } = makeBaseOptions(provider, {
      getWindowIdentity: () => wA,
      readTimingEnabled: false,
      onReadTurnTiming: (rec) => { emitCount += 1; trace('read-turn-timing', rec); },
      verifyReadIntent: async () => ({ decision: 'selection', matched: true, reason: 'ok', latencyMs: 10 }),
      grabSelection: async () => ({ type: 'text', content: 'hello', truncated: false, windowTitle: 'T', processName: 'p.exe', latencyMs: 5 }),
    });
    const orch = new LingxiOrchestrator(options);
    await orch.startSession({ greeting: false });
    provider.emit('speech_started');
    provider.emit('transcript', 'user', '解释一下这段', true);
    provider.emit('tool_call', 'c-off', 'read_active_selection', {});
    await wait(30);
    provider.emit('audio_delta', Buffer.alloc(960));
    provider.emit('response_done');
    await wait(550);
    assert.equal(emitCount, 0, 'disabled timing emits 0 records');
    assert.equal(fs.existsSync(stagesFile), false, 'disabled timing causes 0 extra disk writes');
    await orch.stopSession();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 5. 复用 voice-stages.json + 单调耗时 + 远端/本地/仅请求边界 + 脱敏校验
  {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-co034-on-'));
    const stagesFile = path.join(tmpDir, 'voice-stages.json');
    const trace = voiceDiagnostic(stagesFile);
    const provider = new FakeProvider();
    let clock = 1000;
    const reportsWithAudio = makeFakeReports({ emitFirstAudio: true, delayMs: 8 });
    const { options } = makeBaseOptions(provider, {
      reports: reportsWithAudio,
      readReceipt: async () => Buffer.alloc(960),
      getWindowIdentity: () => wA,
      readTimingEnabled: true,
      monotonicNow: () => clock,
      onReadTurnTiming: (rec) => trace('read-turn-timing', rec),
      verifyReadIntent: async ({ requestedScope }) => {
        clock += 25;
        return { decision: requestedScope, matched: true, reason: 'ok', latencyMs: 25 };
      },
      grabSelection: async () => {
        clock += 40;
        return { type: 'text', content: '敏感测试原文XYZ', truncated: false, windowTitle: '秘密窗口标题', processName: 'secret.exe', latencyMs: 40 };
      },
      readWindowOcr: async () => {
        clock += 60;
        return { type: 'window_text', content: '窗口正文不应落盘', truncated: false, reason: 'ok', windowTitle: '私聊窗口', processName: 'qq.exe', latencyMs: 60, width: 400, height: 300, maskedDraftCount: 0 };
      },
    });
    const orch = new LingxiOrchestrator(options);
    await orch.startSession({ greeting: false });

    // Turn 1: 远端首音送出 (remote_audio_sent)
    provider.emit('speech_started');
    clock = 1010;
    provider.emit('transcript', 'user', '解释一下选中的这段秘密话', true);
    clock = 1020;
    provider.emit('tool_call', 'c-remote', 'read_active_selection', {});
    await wait(20);
    clock += 15;
    provider.emit('audio_delta', Buffer.alloc(960));
    provider.emit('response_done');

    // Turn 2: 本地首音送出 (local_audio_sent)
    provider.emit('speech_started');
    clock = 2000;
    provider.emit('transcript', 'user', '读一下这个窗口', true);
    clock = 2005;
    provider.emit('tool_call', 'c-local', 'read_active_window', { kind: 'window' });
    await wait(30);

    await wait(600);
    assert.equal(fs.existsSync(stagesFile), true, 'voice-stages.json written asynchronously');
    const rawJson = fs.readFileSync(stagesFile, 'utf8');
    assert.equal(rawJson.includes('敏感测试原文XYZ'), false, 'no selection text leaked');
    assert.equal(rawJson.includes('窗口正文不应落盘'), false, 'no ocr text leaked');
    assert.equal(rawJson.includes('秘密窗口标题'), false, 'no window title leaked');
    assert.equal(rawJson.includes('secret.exe'), false, 'no process name leaked');
    assert.equal(rawJson.includes('解释一下选中的这段秘密话'), false, 'no user utterance leaked');
    assert.equal(rawJson.includes('c-remote'), false, 'no callId leaked');

    const rows = JSON.parse(rawJson);
    const readRows = rows.filter((r) => r.stage === 'read-turn-timing').map((r) => r.readTurn);
    assert.equal(readRows.length, 2);
    assert.equal(readRows[0].seq, 1);
    assert.equal(readRows[0].path, 'tool');
    assert.equal(readRows[0].kind, 'selection');
    assert.equal(readRows[0].outcome, 'ok');
    assert.equal(readRows[0].asrToIntentStartMs, 10);
    assert.equal(readRows[0].intentMs, 25);
    assert.equal(readRows[0].readMs, 40);
    assert.equal(readRows[0].firstAudioBoundary, 'remote_audio_sent');
    assert.equal(readRows[0].asrToFirstAudioSentMs, 90);
    assert.equal('asrToLocalPlayRequestMs' in readRows[0], false);

    assert.equal(readRows[1].seq, 2);
    assert.equal(readRows[1].kind, 'window');
    assert.equal(readRows[1].intentMs, 25);
    assert.equal(readRows[1].readMs, 60);
    assert.equal(readRows[1].firstAudioBoundary, 'local_audio_sent');
    assert.equal(typeof readRows[1].asrToLocalPlayRequestMs, 'number');
    assert.equal(typeof readRows[1].asrToFirstAudioSentMs, 'number');

    await orch.stopSession();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // 6. 仅能观测到播报请求（无首音送出回调）时如实标 local_play_request 且不填假零
  {
    const provider = new FakeProvider();
    const records = [];
    const reportsOnlyRequest = makeFakeReports({ emitFirstAudio: false, delayMs: 5 });
    const { options } = makeBaseOptions(provider, {
      reports: reportsOnlyRequest,
      readReceipt: async () => Buffer.alloc(960),
      getWindowIdentity: () => wA,
      readTimingEnabled: true,
      onReadTurnTiming: (rec) => records.push(rec),
      verifyReadIntent: async () => ({ decision: 'window', matched: true, reason: 'ok', latencyMs: 5 }),
      readWindowOcr: async () => ({ type: 'window_text', content: '测试窗口', truncated: false, reason: 'ok', windowTitle: 'W', processName: 'app.exe', latencyMs: 5, width: 200, height: 100, maskedDraftCount: 0 }),
    });
    const orch = new LingxiOrchestrator(options);
    await orch.startSession({ greeting: false });
    provider.emit('speech_started');
    provider.emit('transcript', 'user', '读当前窗口', true);
    provider.emit('tool_call', 'c-req', 'read_active_window', { kind: 'window' });
    await wait(30);
    assert.equal(records.length, 1);
    assert.equal(records[0].firstAudioBoundary, 'local_play_request');
    assert.equal(typeof records[0].asrToLocalPlayRequestMs, 'number');
    assert.equal('asrToFirstAudioSentMs' in records[0], false, 'missing firstAudioSentMs must be omitted, not 0');
    await orch.stopSession();
  }

  // 7. 读后切窗（含 PID 复用）拦截：不调用 onSelectionCaptured、不提交错误内容、不触发其他读取
  {
    const provider = new FakeProvider();
    const records = [];
    let currentWin = wA;
    let capturedCallbacks = 0;
    let dialogCalls = 0;
    const { options } = makeBaseOptions(provider, {
      reports: makeFakeReports(),
      readReceipt: async () => Buffer.alloc(960),
      getWindowIdentity: () => currentWin,
      readTimingEnabled: true,
      onReadTurnTiming: (rec) => records.push(rec),
      onSelectionCaptured: () => { capturedCallbacks += 1; },
      verifyReadIntent: async () => ({ decision: 'selection', matched: true, reason: 'ok', latencyMs: 5 }),
      grabSelection: async () => {
        // 模拟读取期间发生 PID 复用（同 HWND/PID，但进程创建时刻不同）
        currentWin = wA_pidReused;
        return { type: 'text', content: '错窗内容', truncated: false, windowTitle: 'Old', processName: 'p.exe', latencyMs: 5 };
      },
      readErrorDialog: async () => { dialogCalls += 1; return { type: 'none', reason: 'not_dialog', windowTitle: '', processName: '', latencyMs: 1, nodeCount: 0 }; },
    });
    const orch = new LingxiOrchestrator(options);
    await orch.startSession({ greeting: false });
    provider.emit('speech_started');
    provider.emit('transcript', 'user', '这段什么意思', true);
    provider.emit('tool_call', 'c-post', 'read_active_selection', {});
    await wait(30);
    assert.equal(capturedCallbacks, 0, 'onSelectionCaptured must not fire after post-read window change');
    assert.equal(dialogCalls, 0, 'must not trigger other reads');
    assert.equal(provider.toolResults.at(-1)?.data?.ok, false);
    assert.equal(provider.toolResults.at(-1)?.data?.reason, 'window_changed');
    assert.equal(provider.toolResults.at(-1)?.respond, false);
    assert.equal(records.at(-1)?.outcome, 'window_changed');
    await orch.stopSession();
  }

  // 8. 身份无法确认（null / 抛错）停当次，零读取
  {
    const provider = new FakeProvider();
    const records = [];
    let grabCalls = 0;
    const { options } = makeBaseOptions(provider, {
      reports: makeFakeReports(),
      readReceipt: async () => Buffer.alloc(960),
      getWindowIdentity: () => null,
      readTimingEnabled: true,
      onReadTurnTiming: (rec) => records.push(rec),
      verifyReadIntent: async () => ({ decision: 'selection', matched: true, reason: 'ok', latencyMs: 5 }),
      grabSelection: async () => { grabCalls += 1; return { type: 'none', reason: 'no_selection', windowTitle: '', processName: '', latencyMs: 1 }; },
    });
    const orch = new LingxiOrchestrator(options);
    await orch.startSession({ greeting: false });
    provider.emit('speech_started');
    provider.emit('transcript', 'user', '读选中内容', true);
    provider.emit('tool_call', 'c-null', 'read_active_selection', {});
    await wait(30);
    assert.equal(grabCalls, 0, 'unverified window stops before read');
    assert.equal(provider.toolResults.at(-1)?.data?.reason, 'window_unverified');
    assert.equal(records.at(-1)?.outcome, 'window_unverified');
    assert.equal('readMs' in records.at(-1), false, 'skipped read omits readMs');
    await orch.stopSession();
  }

  // 9. 无工具追问路径（followup）：无关闲聊不误拦（即使切窗/无身份）、意图期间切窗即停、不重复核验、新轮切目标可读
  {
    const provider = new FakeProvider();
    const records = [];
    let currentWin = wA;
    let grabCalls = 0;
    let verifyCalls = 0;
    let nextDecision = 'selection';
    let switchDuringVerify = false;
    const { sent, options } = makeBaseOptions(provider, {
      reports: makeFakeReports(),
      readReceipt: async () => Buffer.alloc(960),
      getWindowIdentity: () => currentWin,
      readTimingEnabled: true,
      onReadTurnTiming: (rec) => records.push(rec),
      verifyReadIntent: async () => {
        verifyCalls += 1;
        await wait(10);
        if (switchDuringVerify) currentWin = wB;
        return { decision: nextDecision, matched: nextDecision !== 'none' && nextDecision !== 'deny', reason: nextDecision === 'none' ? 'none' : 'ok', latencyMs: 10 };
      },
      grabSelection: async () => {
        grabCalls += 1;
        return { type: 'text', content: '追问最新选区', truncated: false, windowTitle: 'A', processName: 'a.exe', latencyMs: 5 };
      },
    });
    const orch = new LingxiOrchestrator(options);
    await orch.startSession({ greeting: false });

    // 先建立一次有效读取上下文 (lastReadKind = 'text')
    provider.emit('speech_started');
    provider.emit('transcript', 'user', '这段什么意思', true);
    provider.emit('tool_call', 'c-seed', 'read_active_selection', {});
    await wait(30);
    provider.emit('audio_delta', Buffer.alloc(960));
    provider.emit('response_done');
    assert.equal(grabCalls, 1);

    // 9a. 追问路径 - 无关闲聊（即使当前窗口身份为 null）不误拦，原有对话正常放行
    currentWin = null;
    nextDecision = 'none';
    const sentBeforeChat = sent.length;
    provider.emit('speech_started');
    provider.emit('transcript', 'user', '明天天气怎么样', true);
    provider.emit('audio_delta', Buffer.alloc(960));
    await wait(30);
    provider.emit('response_done');
    assert.ok(sent.length > sentBeforeChat, 'unrelated chat audio must pass through even if window identity is null');
    assert.equal(grabCalls, 1, 'unrelated chat performs 0 reads');

    // 9b. 追问路径 - 等待意图期间切窗 (wA -> wB)，读前复核拦截且不提交 replaceResponseWithText
    currentWin = wA;
    nextDecision = 'selection';
    switchDuringVerify = true;
    provider.emit('speech_started');
    provider.emit('transcript', 'user', '再看看我新选的', true);
    await wait(40);
    assert.equal(grabCalls, 1, 'followup path stops before read when window changed during intent');
    assert.equal(provider.replacedPrompts.length, 0, 'must not submit wrong content to cloud');
    assert.equal(records.at(-1)?.path, 'followup');
    assert.equal(records.at(-1)?.outcome, 'window_changed');

    // 9c. 同轮迟到工具接管追问核验 -> 不重复核验 (verifyCalls 只 +1)
    currentWin = wB;
    switchDuringVerify = false;
    const verifyBefore = verifyCalls;
    provider.emit('speech_started');
    provider.emit('transcript', 'user', '解释一下这个新窗口里的字', true);
    // 紧接着迟到 tool_call 到达同一话轮
    provider.emit('tool_call', 'c-late', 'read_active_selection', {});
    await wait(40);
    assert.equal(verifyCalls - verifyBefore, 1, 'must not run duplicate intent verification on same turn');
    assert.equal(grabCalls, 2, 'new turn on winB reads normally');
    assert.equal(provider.toolResults.at(-1)?.data?.ok, true);

    await orch.stopSession();
  }

  // 9d. r5 回归：前后身份均为 A，但探针返回的 captured.hwnd 为 B（瞬切 A->B->A）时必须拦截，不触发 onSelectionCaptured 也不提交云端
  {
    const provider = new FakeProvider();
    const records = [];
    let capturedCallbacks = 0;
    const { options } = makeBaseOptions(provider, {
      reports: makeFakeReports(),
      readReceipt: async () => Buffer.alloc(960),
      getWindowIdentity: () => wA,
      readTimingEnabled: true,
      onReadTurnTiming: (rec) => records.push(rec),
      onSelectionCaptured: () => { capturedCallbacks += 1; },
      verifyReadIntent: async ({ requestedScope }) => ({ decision: requestedScope, matched: true, reason: 'ok', latencyMs: 5 }),
      grabSelection: async () => ({ type: 'text', content: 'ONLY_WRONG_WINDOW', truncated: false, windowTitle: 'B', processName: 'b.exe', latencyMs: 5, hwnd: wB.hwnd }),
      readErrorDialog: async () => ({ type: 'dialog', content: 'WRONG_DIALOG', truncated: false, reason: 'ok', windowTitle: 'B', processName: 'b.exe', latencyMs: 5, nodeCount: 2, hwnd: wB.hwnd }),
      readWindowOcr: async () => ({ type: 'window_text', content: 'WRONG_OCR', truncated: false, reason: 'ok', windowTitle: 'B', processName: 'b.exe', latencyMs: 5, width: 200, height: 100, maskedDraftCount: 0, hwnd: wB.hwnd }),
    });
    const orch = new LingxiOrchestrator(options);
    await orch.startSession({ greeting: false });

    // selection 瞬切 A->B->A
    provider.emit('speech_started');
    provider.emit('transcript', 'user', '这段字什么意思', true);
    provider.emit('tool_call', 'c-aba-sel', 'read_active_selection', {});
    await wait(30);
    assert.equal(capturedCallbacks, 0, 'A->B->A selection must not call onSelectionCaptured');
    assert.equal(provider.toolResults.at(-1)?.data?.reason, 'window_changed');
    assert.equal(provider.toolResults.at(-1)?.respond, false);
    assert.equal(JSON.stringify(provider.toolResults.at(-1)).includes('ONLY_WRONG_WINDOW'), false);

    // dialog 瞬切 A->B->A
    provider.emit('speech_started');
    provider.emit('transcript', 'user', '弹窗写啥了', true);
    provider.emit('tool_call', 'c-aba-dlg', 'read_error_dialog', {});
    await wait(30);
    assert.equal(provider.toolResults.at(-1)?.data?.reason, 'window_changed');
    assert.equal(provider.toolResults.at(-1)?.respond, false);

    // window OCR 瞬切 A->B->A
    provider.emit('speech_started');
    provider.emit('transcript', 'user', '读一下窗口', true);
    provider.emit('tool_call', 'c-aba-ocr', 'read_active_window', { kind: 'window' });
    await wait(30);
    assert.equal(provider.toolResults.at(-1)?.data?.reason, 'window_changed');
    assert.equal(provider.toolResults.at(-1)?.respond, false);

    await orch.stopSession();
  }

  // 9e. r5 回归：只读工具早于最终转写到达，等待转写期间从 A 切到 B -> 读前拦截（零读取）；同窗不切则正常读
  {
    const provider = new FakeProvider();
    let currentWin = wA;
    let grabCalls = 0;
    const { options } = makeBaseOptions(provider, {
      reports: makeFakeReports(),
      readReceipt: async () => Buffer.alloc(960),
      getWindowIdentity: () => currentWin,
      verifyReadIntent: async () => ({ decision: 'selection', matched: true, reason: 'ok', latencyMs: 5 }),
      grabSelection: async () => {
        grabCalls += 1;
        return { type: 'text', content: '同窗早到选区', truncated: false, windowTitle: 'A', processName: 'a.exe', latencyMs: 5, hwnd: wA.hwnd };
      },
    });
    const orch = new LingxiOrchestrator(options);
    await orch.startSession({ greeting: false });

    // 工具早于转写到达，等待转写期间切窗 A -> B -> 拦截
    currentWin = wA;
    provider.emit('speech_started');
    provider.emit('tool_call', 'c-early-switch', 'read_active_selection', {});
    await wait(10);
    currentWin = wB;
    provider.emit('transcript', 'user', '解释一下选中的这段', true);
    await wait(40);
    assert.equal(grabCalls, 0, 'early tool call must bind before transcript wait and stop on switch A->B');
    assert.equal(provider.toolResults.at(-1)?.data?.reason, 'window_changed');
    assert.equal(provider.toolResults.at(-1)?.respond, false);

    // 工具早于转写到达，但一直停在同窗 A -> 正常读取
    currentWin = wA;
    provider.emit('speech_started');
    provider.emit('tool_call', 'c-early-same', 'read_active_selection', {});
    await wait(10);
    provider.emit('transcript', 'user', '解释一下选中的这段', true);
    await wait(40);
    assert.equal(grabCalls, 1, 'early tool call staying on same window A reads normally');
    assert.equal(provider.toolResults.at(-1)?.data?.ok, true);

    await orch.stopSession();
  }

  // 10. 真实 Windows 隔离窗口站子进程测试
  if (process.platform === 'win32') {
    const child = spawnSync(process.execPath, [__filename, '--child-winsta'], {
      cwd: root,
      encoding: 'utf8',
      timeout: 20000,
    });
    assert.equal(child.status, 0, `isolated winsta child failed: ${child.stderr || child.stdout}`);
    const lastLine = (child.stdout || '').trim().split(/\r?\n/).at(-1) || '';
    const info = JSON.parse(lastLine);
    assert.equal(info.isolated, true, `expected isolated winsta pass: ${lastLine}`);
    assert.equal(info.createdAtValid, true);
    assert.equal(info.grabCalls, 2);
    console.log('CO-034 isolated winsta:', JSON.stringify(info));
  }

  console.log('PASS: CO-034 all tests passed');
}

runMainTests().catch((err) => {
  console.error(err);
  process.exit(1);
});
