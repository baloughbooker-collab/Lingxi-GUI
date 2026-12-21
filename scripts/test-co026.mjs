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
    banner: {
      js: `import { createRequire as __cr } from 'node:module'; const require = __cr(${JSON.stringify(path.join(root, 'package.json'))});`,
    },
    external: ['electron', 'koffi', 'sherpa-onnx-node'],
  });
  const code = out.outputFiles[0].text;
  const url = `data:text/javascript;base64,${Buffer.from(code).toString('base64')}`;
  return import(url);
}

const ocrMod = await loadTs('electron/main/desktop/window-ocr.ts');
const qwenMod = await loadTs('electron/main/voice/qwen-omni.ts');
const orchMod = await loadTs('electron/main/orchestrator.ts');

const { WINDOW_OCR_PROBE_SCRIPT, createWindowOcrReader } = ocrMod;
const { QwenOmniRealtimeProvider } = qwenMod;
const { LingxiOrchestrator } = orchMod;

// ============================================================================
// Part A: 阶段诊断透传 + 隔离桌面深度 >10、普通节点 >300 的真实 PrintWindow + OCR
// ============================================================================
for (const [stage, reason] of [
  ['controls_no_root', 'error'],
  ['controls_query_error', 'error'],
  ['controls_edit_rect', 'error'],
  ['capture_blank', 'blank_frame'],
  ['ocr_empty', 'empty'],
]) {
  const reader = createWindowOcrReader({
    async query() {
      return { kind: 'none', reason, stage, inspectedCount: 3, processName: 'demo.exe', windowTitle: '演示', width: 400, height: 300 };
    },
  });
  const res = await reader();
  assert.equal(res.type, 'none');
  assert.equal(res.reason, reason);
  assert.equal(res.stage, stage);
  assert.equal(res.inspectedCount, 3);
}

const csc = path.join(process.env.SystemRoot || 'C:\\Windows', 'Microsoft.NET\\Framework64\\v4.0.30319\\csc.exe');
assert.ok(fs.existsSync(csc), 'csc.exe not found');
const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-co026-'));
const csPath = path.join(tmpDir, 'Fixture26.cs');
const exePath = path.join(tmpDir, 'Fixture26.exe');

const fixtureCs = String.raw`
using System;
using System.Drawing;
using System.Runtime.InteropServices;
using System.Windows.Forms;

public static class Fixture26 {
  const uint Access = 0x0001 | 0x0002 | 0x0040 | 0x0080; // no DESKTOP_SWITCHDESKTOP
  [DllImport("user32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern IntPtr CreateDesktop(string name, IntPtr device, IntPtr mode, uint flags, uint rights, IntPtr attr);
  [DllImport("user32.dll")] static extern IntPtr SetActiveWindow(IntPtr h);
  [DllImport("user32.dll")] static extern uint GetWindowThreadProcessId(IntPtr hwnd, out uint pid);
  struct GuiInfo {
    public int size, flags;
    public IntPtr active, focus, capture, menu, moving, caret;
    public int l, t, r, b;
  }
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint thread, ref GuiInfo gui);
  [StructLayout(LayoutKind.Sequential, CharSet=CharSet.Unicode)]
  struct StartInfo {
    public int size;
    public string reserved, desktop, title;
    public int x, y, w, h, xChars, yChars, attr, flags;
    public short show, reservedCount;
    public IntPtr reservedData, stdin, stdout, stderr;
  }
  struct Child { public IntPtr process, thread; public int pid, tid; }
  [DllImport("kernel32.dll")] static extern IntPtr GetStdHandle(int which);
  [DllImport("kernel32.dll", CharSet=CharSet.Unicode, SetLastError=true)]
  static extern bool CreateProcess(string app, string cmd, IntPtr pa, IntPtr ta, bool inherit, uint flags, IntPtr env,
                                   string cwd, ref StartInfo si, out Child child);
  [DllImport("kernel32.dll")] static extern uint WaitForSingleObject(IntPtr h, uint ms);

  static void Start(string desktop, string app, string cmd) {
    StartInfo si = new StartInfo {
      size = Marshal.SizeOf(typeof(StartInfo)),
      desktop = desktop,
      flags = 0x100,
      stdin = GetStdHandle(-10),
      stdout = GetStdHandle(-11),
      stderr = GetStdHandle(-12)
    };
    Child child;
    if (!CreateProcess(app, cmd, IntPtr.Zero, IntPtr.Zero, true, 0x08000000, IntPtr.Zero, null, ref si, out child))
      throw new System.ComponentModel.Win32Exception();
    WaitForSingleObject(child.process, 15000);
  }

  public static IntPtr ActiveFixture(long expected, uint expectedPid) {
    uint pid;
    IntPtr h = new IntPtr(expected);
    uint thread = GetWindowThreadProcessId(h, out pid);
    GuiInfo gui = new GuiInfo { size = Marshal.SizeOf(typeof(GuiInfo)) };
    if (thread == 0 || pid != expectedPid) throw new Exception("fixture pid mismatch");
    if (!GetGUIThreadInfo(thread, ref gui)) throw new Exception("cannot query private thread");
    if (gui.active != h) throw new Exception("isolated fixture inactive");
    return gui.active;
  }

  static void Show(string mode) {
    var form = new Form {
      Text = "隔离复杂聊天窗口",
      Width = 820,
      Height = 520,
      StartPosition = FormStartPosition.Manual,
      Left = 40,
      Top = 40,
      BackColor = Color.White,
      FormBorderStyle = FormBorderStyle.FixedDialog
    };
    // 顶部清晰正文
    var header = new Label {
      Text = "深树演练 8527",
      Font = new Font("Microsoft YaHei", 24, FontStyle.Bold),
      ForeColor = Color.Black,
      BackColor = Color.White,
      Left = 24,
      Top = 16,
      Width = 520,
      Height = 64
    };
    form.Controls.Add(header);

    // 右侧噪声面板：> 320 个普通 Label 节点（模拟群成员/消息列表大树）
    var listPanel = new Panel { Left = 600, Top = 16, Width = 180, Height = 200, BackColor = Color.White };
    for (int i = 0; i < 320; i++) {
      listPanel.Controls.Add(new Label {
        Text = "项" + i,
        Left = 2,
        Top = (i % 10) * 18,
        Width = 60,
        Height = 16,
        ForeColor = Color.White,
        BackColor = Color.White
      });
    }
    form.Controls.Add(listPanel);

    // 12 层深嵌套容器（深度 > 10）
    Control deep = form;
    for (int d = 0; d < 12; d++) {
      var p = new Panel { Left = d == 0 ? 20 : 2, Top = d == 0 ? 240 : 2, Width = 700 - d * 6, Height = 200 - d * 4, BackColor = Color.White };
      deep.Controls.Add(p);
      deep = p;
    }
    if (mode == "deep_large_chat") {
      var draft = new TextBox {
        Text = "DRAFT_BIG_TREE_999",
        Font = new Font("Microsoft YaHei", 18, FontStyle.Bold),
        Left = 8,
        Top = 8,
        Width = 520,
        Height = 80,
        Multiline = true
      };
      deep.Controls.Add(draft);
    } else if (mode == "deep_large_password") {
      var pwd = new TextBox {
        Text = "987654",
        UseSystemPasswordChar = true,
        Left = 8,
        Top = 8,
        Width = 260
      };
      deep.Controls.Add(pwd);
    }

    form.Shown += delegate {
      SetActiveWindow(form.Handle);
      form.Activate();
      form.Refresh();
      Console.WriteLine(form.Handle.ToInt64() + " " + System.Diagnostics.Process.GetCurrentProcess().Id);
      Console.Out.Flush();
    };
    Application.Run(form);
  }

  [STAThread]
  public static int Main(string[] args) {
    string desktop = args[0], mode = args[1];
    if (mode == "run") { Show(args[2]); return 0; }
    if (mode == "probe") {
      string ps = Environment.GetFolderPath(Environment.SpecialFolder.System) + "\\WindowsPowerShell\\v1.0\\powershell.exe";
      Start(desktop, ps, "powershell.exe -NoProfile -NonInteractive -STA -ExecutionPolicy Bypass -File \"" + args[2] + "\"");
      return 0;
    }
    IntPtr hDesk = CreateDesktop(desktop, IntPtr.Zero, IntPtr.Zero, 0, Access, IntPtr.Zero);
    if (hDesk == IntPtr.Zero) throw new System.ComponentModel.Win32Exception();
    string self = typeof(Fixture26).Assembly.Location;
    Start(desktop, self, "\"" + self + "\" " + desktop + " run " + mode);
    return 0;
  }
}
`;

const isolatedMetrics = [];
try {
  fs.writeFileSync(csPath, fixtureCs, 'utf8');
  cp.execFileSync(csc, ['/nologo', '/target:exe', `/out:${exePath}`, '/r:System.Windows.Forms.dll', '/r:System.Drawing.dll', csPath], {
    windowsHide: true,
    stdio: 'pipe',
  });

  async function runIsolatedCase(mode) {
    const desktop = 'LxIsolated26_' + randomUUID().replaceAll('-', '');
    const win = cp.spawn(exePath, [desktop, mode], { windowsHide: true, timeout: 20000, stdio: ['pipe', 'pipe', 'pipe'] });
    let probeChild = null;
    try {
      const [buf] = await Promise.race([
        once(win.stdout, 'data'),
        once(win, 'exit').then(() => { throw Error(`fixture ${mode} exited early`); }),
      ]);
      const [hwnd, pid] = buf.toString().trim().split(/\s+/).map(Number);
      const header =
        "$ErrorActionPreference='Stop'\n[Console]::OutputEncoding=[Text.Encoding]::UTF8\n" +
        "[void][Reflection.Assembly]::Load([IO.File]::ReadAllBytes('" + exePath.replaceAll("'", "''") + "'))\n";
      const entry = '[LxOcr.Win32]::GetForegroundWindow()';
      const guard = `[Fixture26]::ActiveFixture(${hwnd},${pid})`;
      const script = header + WINDOW_OCR_PROBE_SCRIPT.replace(entry, guard);
      const ps1Path = path.join(tmpDir, `probe-${mode}.ps1`);
      fs.writeFileSync(ps1Path, '\uFEFF' + script, 'utf8');

      probeChild = cp.spawn(exePath, [desktop, 'probe', ps1Path], { windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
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
      const t0 = performance.now();
      probeChild.stdin.write(JSON.stringify({ id: 1, selfPid: process.pid, maxChars: 800, maxDim: 4096, maxRenderDim: 1920 }) + '\n');
      const rawRes = await Promise.race([
        resP,
        new Promise((_, rej) => setTimeout(() => rej(Error(`probe query timeout (${mode})`)), 6000)),
      ]);
      const ocrMs = Math.round(performance.now() - t0);
      isolatedMetrics.push({
        mode,
        ocrMs,
        kind: rawRes.kind,
        reason: rawRes.reason,
        stage: rawRes.stage,
        maskedDraftCount: rawRes.maskedDraftCount ?? 0,
        inspectedCount: rawRes.inspectedCount ?? 0,
      });
      return rawRes;
    } finally {
      try { probeChild?.stdin?.end(); } catch {}
      try { if (probeChild?.pid) cp.execFileSync('taskkill.exe', ['/PID', String(probeChild.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch {}
      try { if (win.pid) cp.execFileSync('taskkill.exe', ['/PID', String(win.pid), '/T', '/F'], { windowsHide: true, stdio: 'ignore' }); } catch {}
    }
  }

  const chatRes = await runIsolatedCase('deep_large_chat');
  assert.equal(chatRes.kind, 'window_text', JSON.stringify(chatRes));
  assert.equal(chatRes.reason, 'ok');
  assert.equal(chatRes.stage, 'ok');
  const compact = String(chatRes.content || '').replace(/\s+/g, '');
  assert.ok(compact.includes('8527'), `Expected 8527 in deep_large_chat: ${chatRes.content}`);
  assert.equal(compact.includes('DRAFT_BIG_TREE_999'), false, `Deep draft leaked: ${chatRes.content}`);
  assert.ok((chatRes.maskedDraftCount ?? 0) >= 1, `Expected deep draft textbox masked: ${JSON.stringify(chatRes)}`);

  const pwdRes = await runIsolatedCase('deep_large_password');
  assert.equal(pwdRes.kind, 'none', JSON.stringify(pwdRes));
  assert.equal(pwdRes.reason, 'password_field');
  assert.equal(pwdRes.stage, 'controls_password');
} finally {
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
}

// ============================================================================
// Part B: 真实 QwenOmniProvider + LingxiOrchestrator 5 秒统一超时、迟到隔离与下一轮可用
// ============================================================================
function createHarness({ withAudio = true } = {}) {
  const sent = [];
  const localPlayed = [];
  const traces = [];
  let toolCalls = 0;

  const provider = new QwenOmniRealtimeProvider({ apiKey: 'offline-test' });
  // 注入模拟 WS（不联网），直接驱动真实 QwenOmniProvider 状态机与计时器
  provider.ws = {
    readyState: 1, // WebSocket.OPEN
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
  const feed = (obj) => provider.handleServerMessage(JSON.stringify(obj));

  const orch = new LingxiOrchestrator({
    loadConfig: () => ({ dashscopeApiKey: 'offline', projects: [], silenceTimeoutSec: 0 }),
    memory: { buildGreetingSystemPrompt: () => '', appendSessionSummary() {} },
    createProvider: () => provider,
    send() {},
    onChange() {},
    freeTalkMode: 'server_vad',
    onReviewSpeech: () => null,
    onComputer: () => { toolCalls += 1; return { ok: true, message: 'NO' }; },
    readReceipt: withAudio ? async (msg) => { localPlayed.push(msg); return Buffer.from('PCM'); } : undefined,
    reports: withAudio
      ? {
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
            return 'played';
          },
        }
      : undefined,
    grabSelection: async () => ({
      type: 'files',
      reason: 'ok',
      paths: ['C:\\Synthetic\\DemoFolder'],
      skippedSensitive: 0,
      windowTitle: '桌面',
      processName: 'explorer.exe',
      latencyMs: 12,
    }),
  });

  return { provider, orch, feed, sent, localPlayed, traces, getToolCalls: () => toolCalls };
}

// 并行运行真实定时路径，总耗时 ~6.3s
const [b1, b2, b3, b4, b5, b6, b7, b8] = await Promise.all([
  // B1: 已 responding，服务端缺 response.done -> 5s 准时触发一次本机可听提示、恢复聆听、迟到旧答不污染、下一轮可用
  (async () => {
    const h = createHarness({ withAudio: true });
    await h.orch.startSession({ wakeReply: false });
    const t0 = performance.now();
    h.feed({ type: 'input_audio_buffer.speech_started' });
    h.feed({ type: 'response.created', response: { id: 'resp_old_1' } });
    h.orch.submitSelectionSummary('【文件摘要上下文】DemoFolder', '总结一下这个文件');
    await new Promise((r) => setTimeout(r, 80));
    const promptsBefore = h.sent.filter((m) => m.type === 'conversation.item.create').length;
    assert.equal(promptsBefore, 0, 'B1 must wait while old response is active');

    await new Promise((r) => setTimeout(r, 5200));
    const elapsed = Math.round(performance.now() - t0);
    assert.ok(elapsed < 6500, `B1 exceeded 5s window: ${elapsed}ms`);
    assert.equal(h.localPlayed.length, 1, `B1 expected exactly 1 audible timeout receipt, got ${h.localPlayed.length}`);
    assert.ok(h.localPlayed[0].includes('超时'));
    assert.equal(h.sent.filter((m) => m.type === 'conversation.item.create').length, 0, 'B1 must not send stale selection after timeout');
    assert.equal(h.orch.getVoiceState(), 'LISTENING', 'B1 must recover to LISTENING');

    // 迟到旧答与旧工具绝不污染
    h.feed({ type: 'response.audio_transcript.done', response_id: 'resp_old_1', transcript: 'STALE_OLD_ANSWER' });
    h.feed({ type: 'response.function_call_arguments.done', response_id: 'resp_old_1', call_id: 'c1', name: 'operate_computer', arguments: '{}' });
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(h.getToolCalls(), 0);
    assert.equal(h.orch.getTranscripts().some((t) => t.text.includes('STALE_OLD_ANSWER')), false);

    // 下一轮恢复可用
    h.feed({ type: 'input_audio_buffer.speech_started' });
    h.feed({ type: 'conversation.item.input_audio_transcription.completed', transcript: '你好' });
    h.feed({ type: 'response.created', response: { id: 'resp_next_1' } });
    h.feed({ type: 'response.audio_transcript.done', response_id: 'resp_next_1', transcript: 'NEXT_TURN_OK' });
    h.feed({ type: 'response.done', response: { id: 'resp_next_1', status: 'completed' } });
    await new Promise((r) => setTimeout(r, 30));
    assert.ok(h.orch.getTranscripts().some((t) => t.text.includes('NEXT_TURN_OK')), 'B1 next turn must work');
    await h.orch.stopSession();
    return { case: 'B1_responding_no_done', elapsed, localPlayed: h.localPlayed.length };
  })(),

  // B2: waitingForVoiceReply 后 1.5s 转入 response.created，仍缺 done -> 总期限仍为 5s（不撤销/不重置）
  (async () => {
    const h = createHarness({ withAudio: true });
    await h.orch.startSession({ wakeReply: false });
    const t0 = performance.now();
    h.feed({ type: 'input_audio_buffer.speech_started' });
    h.feed({ type: 'input_audio_buffer.committed' });
    h.orch.submitSelectionSummary('【文件摘要上下文】DemoFolder', '总结一下这个文件');
    await new Promise((r) => setTimeout(r, 1500));
    h.feed({ type: 'response.created', response: { id: 'resp_old_2' } });
    await new Promise((r) => setTimeout(r, 3750)); // 总计 ~5.25s（若被重置则需要 6.5s 才会超时）
    const elapsed = Math.round(performance.now() - t0);
    assert.equal(h.localPlayed.length, 1, `B2 timer was reset or cleared on response.created! elapsed=${elapsed}ms`);
    assert.equal(h.sent.filter((m) => m.type === 'conversation.item.create').length, 0);
    assert.equal(h.orch.getVoiceState(), 'LISTENING');
    await h.orch.stopSession();
    return { case: 'B2_waiting_to_created_no_done', elapsed, localPlayed: h.localPlayed.length };
  })(),

  // B3: waitingForVoiceReply 始终不来 response.created + 无音频可见反馈验证
  (async () => {
    const h = createHarness({ withAudio: false });
    await h.orch.startSession({ wakeReply: false });
    const t0 = performance.now();
    h.feed({ type: 'input_audio_buffer.speech_started' });
    h.feed({ type: 'input_audio_buffer.committed' });
    h.orch.submitSelectionSummary('【文件摘要上下文】DemoFolder', '总结一下这个文件');
    await new Promise((r) => setTimeout(r, 5200));
    const elapsed = Math.round(performance.now() - t0);
    assert.ok(h.orch.getTranscripts().some((t) => t.role === 'assistant' && t.text.includes('超时')), 'B3 must show visible text when no audio');
    assert.equal(h.orch.getVoiceState(), 'LISTENING');
    // 超时后迟到旧 response.created 仍被 cancelPending 拦截
    h.feed({ type: 'response.created', response: { id: 'resp_old_3' } });
    h.feed({ type: 'response.audio_transcript.done', response_id: 'resp_old_3', transcript: 'STALE_B3' });
    assert.equal(h.orch.getTranscripts().some((t) => t.text.includes('STALE_B3')), false);
    await h.orch.stopSession();
    return { case: 'B3_waiting_never_created_no_audio', elapsed };
  })(),

  // B4: 正常替换只发一次 + 中途新话轮取消不误报超时
  (async () => {
    const h = createHarness({ withAudio: true });
    await h.orch.startSession({ wakeReply: false });
    h.feed({ type: 'input_audio_buffer.speech_started' });
    h.feed({ type: 'response.created', response: { id: 'resp_ok_old' } });
    h.orch.submitSelectionSummary('【文件摘要上下文】DemoFolder', '总结一下这个文件');
    await new Promise((r) => setTimeout(r, 80));
    h.feed({ type: 'response.done', response: { id: 'resp_ok_old', status: 'cancelled' } });
    await new Promise((r) => setTimeout(r, 40));
    const sentPrompts = h.sent.filter((m) => m.type === 'conversation.item.create');
    assert.equal(sentPrompts.length, 1, 'B4 normal replacement must send exactly once');
    assert.equal(h.localPlayed.length, 0);

    // 中途取消
    h.feed({ type: 'input_audio_buffer.speech_started' });
    h.feed({ type: 'response.created', response: { id: 'resp_cancel_old' } });
    h.orch.submitSelectionSummary('【文件摘要上下文】DemoFolder', '总结一下这个文件');
    await new Promise((r) => setTimeout(r, 80));
    h.feed({ type: 'input_audio_buffer.speech_started' }); // 新话轮打断取消
    await new Promise((r) => setTimeout(r, 5200));
    assert.equal(h.localPlayed.length, 0, 'B4 cancelled turn must not fire stale timeout');
    await h.orch.stopSession();
    return { case: 'B4_normal_and_cancel', sentCount: sentPrompts.length };
  })(),

  // B5: 旧答结束后替换请求已发出，服务端仅回 created 或完全无响应 -> 6s 有界保护，可听提示并恢复 LISTENING，绝不 25s 挂断
  (async () => {
    const h = createHarness({ withAudio: true });
    await h.orch.startSession({ wakeReply: false });
    h.feed({ type: 'input_audio_buffer.speech_started' });
    h.feed({ type: 'response.created', response: { id: 'resp_old_5' } });
    h.orch.submitSelectionSummary('【文件摘要上下文】DemoFolder', '总结一下这个文件');
    await new Promise((r) => setTimeout(r, 60));
    h.feed({ type: 'response.done', response: { id: 'resp_old_5', status: 'cancelled' } });
    await new Promise((r) => setTimeout(r, 40));
    assert.equal(h.sent.filter((m) => m.type === 'conversation.item.create').length, 1, 'B5 replacement must be sent once');
    const tSent = performance.now();
    // 1 秒后仅收到 created，无任何音频/文字回复
    await new Promise((r) => setTimeout(r, 1000));
    h.feed({ type: 'response.created', response: { id: 'resp_silent_5' } });
    await new Promise((r) => setTimeout(r, 5300));
    const elapsed = Math.round(performance.now() - tSent);
    assert.ok(elapsed < 7500, `B5 exceeded bounded reply timeout: ${elapsed}ms`);
    assert.equal(h.localPlayed.length, 1, `B5 expected 1 audible timeout receipt, got ${h.localPlayed.length}`);
    assert.equal(h.orch.getVoiceState(), 'LISTENING', 'B5 must recover to LISTENING, not STANDBY');
    // 迟到的无声响应音频绝不放出
    let leakedAudio = 0;
    h.provider.on('audio_delta', () => { leakedAudio += 1; });
    h.feed({ type: 'response.audio.delta', response_id: 'resp_silent_5', delta: Buffer.from('OLD').toString('base64') });
    assert.equal(leakedAudio, 0, 'B5 late silent-response audio leaked');
    await h.orch.stopSession();
    return { case: 'B5_sent_created_no_reply', elapsed, localPlayed: h.localPlayed.length };
  })(),

  // B6: 精确复现已结束旧答 ID 迟到音频与重复 done（created A -> replace B -> 5s -> done A -> created C -> replace D -> audio A -> done C -> audio A -> dup done A -> audio D）
  (async () => {
    const h = createHarness({ withAudio: true });
    await h.orch.startSession({ wakeReply: false });
    const receivedAudio = [];
    h.provider.on('audio_delta', (buf) => receivedAudio.push(buf.toString('utf8')));

    h.feed({ type: 'input_audio_buffer.speech_started' });
    h.feed({ type: 'input_audio_buffer.committed' });
    h.feed({ type: 'response.created', response: { id: 'resp_A' } });
    h.provider.replaceResponseWithText('PROMPT_B', () => {});
    await new Promise((r) => setTimeout(r, 5150));
    h.feed({ type: 'response.done', response: { id: 'resp_A', status: 'cancelled' } });

    h.feed({ type: 'input_audio_buffer.speech_started' });
    h.feed({ type: 'input_audio_buffer.committed' });
    h.feed({ type: 'response.created', response: { id: 'resp_C' } });
    h.provider.replaceResponseWithText('PROMPT_D', () => {});
    // 第一次迟到 audio A
    h.feed({ type: 'response.audio.delta', response_id: 'resp_A', delta: Buffer.from('OLD_A_1').toString('base64') });
    h.feed({ type: 'response.done', response: { id: 'resp_C', status: 'cancelled' } });
    // 第二次迟到 audio A + 重复 done A
    h.feed({ type: 'response.audio.delta', response_id: 'resp_A', delta: Buffer.from('OLD_A_2').toString('base64') });
    h.feed({ type: 'response.done', response: { id: 'resp_A', status: 'cancelled' } });

    // 新响应 D 的合法音频正常通过
    h.feed({ type: 'response.created', response: { id: 'resp_D' } });
    h.feed({ type: 'response.audio.delta', response_id: 'resp_D', delta: Buffer.from('VALID_D').toString('base64') });
    h.feed({ type: 'response.done', response: { id: 'resp_D', status: 'completed' } });

    const sentD = h.sent.filter((m) => m.type === 'conversation.item.create');
    assert.equal(sentD.length, 1, `B6 expected only PROMPT_D sent once, got ${sentD.length}`);
    assert.deepEqual(receivedAudio, ['VALID_D'], `B6 leaked stale A audio: ${JSON.stringify(receivedAudio)}`);
    await h.orch.stopSession();
    return { case: 'B6_retired_dropped_audio', receivedAudio };
  })(),

  // B7: r6 反例 — 未取得旧 ID 时超时，新话轮 speech_started 但未 committed 前迟到旧 created A + audio A + done A，随后新 committed + created C + audio A + audio C
  (async () => {
    const h = createHarness({ withAudio: true });
    await h.orch.startSession({ wakeReply: false });
    const receivedAudio = [];
    let timeoutCount = 0;
    h.provider.on('audio_delta', (buf) => receivedAudio.push(buf.toString('utf8')));

    h.feed({ type: 'input_audio_buffer.speech_started' });
    h.feed({ type: 'input_audio_buffer.committed' });
    h.provider.replaceResponseWithText('PROMPT_B', () => { timeoutCount += 1; });
    await new Promise((r) => setTimeout(r, 5150));
    assert.equal(timeoutCount, 1, 'B7 expected PROMPT_B timeout once');

    // 新话轮开始但未 committed，100ms 后旧 created A / audio A / done A 迟到
    h.feed({ type: 'input_audio_buffer.speech_started' });
    await new Promise((r) => setTimeout(r, 100));
    h.feed({ type: 'response.created', response: { id: 'resp_late_A' } });
    h.feed({ type: 'response.audio.delta', response_id: 'resp_late_A', delta: Buffer.from('OLD_A_1').toString('base64') });
    h.feed({ type: 'response.done', response: { id: 'resp_late_A', status: 'cancelled' } });

    // 第二句正式 committed -> created C -> 再来一次迟到 audio A + 正常 audio C -> done C
    h.feed({ type: 'input_audio_buffer.committed' });
    h.feed({ type: 'response.created', response: { id: 'resp_valid_C' } });
    h.feed({ type: 'response.audio.delta', response_id: 'resp_late_A', delta: Buffer.from('OLD_A_2').toString('base64') });
    h.feed({ type: 'response.audio.delta', response_id: 'resp_valid_C', delta: Buffer.from('VALID_C').toString('base64') });
    h.feed({ type: 'response.done', response: { id: 'resp_valid_C', status: 'completed' } });

    assert.deepEqual(receivedAudio, ['VALID_C'], `B7 leaked stale A or swallowed C: ${JSON.stringify(receivedAudio)}`);
    await h.orch.stopSession();
    return { case: 'B7_stale_before_commit', timeoutCount, receivedAudio };
  })(),

  // B8: r6 对照一 — 超时后无 A 迟到，新话轮直接 committed -> created C，绝不误吞 C
  (async () => {
    const h = createHarness({ withAudio: true });
    await h.orch.startSession({ wakeReply: false });
    const receivedAudio = [];
    let timeoutCount = 0;
    h.provider.on('audio_delta', (buf) => receivedAudio.push(buf.toString('utf8')));

    h.feed({ type: 'input_audio_buffer.speech_started' });
    h.feed({ type: 'input_audio_buffer.committed' });
    h.provider.replaceResponseWithText('PROMPT_B', () => { timeoutCount += 1; });
    await new Promise((r) => setTimeout(r, 5150));
    assert.equal(timeoutCount, 1);

    h.feed({ type: 'input_audio_buffer.speech_started' });
    h.feed({ type: 'input_audio_buffer.committed' });
    h.feed({ type: 'response.created', response: { id: 'resp_clean_C' } });
    h.feed({ type: 'response.audio.delta', response_id: 'resp_clean_C', delta: Buffer.from('CLEAN_C').toString('base64') });
    h.feed({ type: 'response.done', response: { id: 'resp_clean_C', status: 'completed' } });

    assert.deepEqual(receivedAudio, ['CLEAN_C'], `B8 must not swallow valid C: ${JSON.stringify(receivedAudio)}`);
    await h.orch.stopSession();
    return { case: 'B8_control_no_late_A', timeoutCount, receivedAudio };
  })(),
]);

console.log('[test-co026] PASS A(isolated deep/large tree) + B(5s unified timeout + 6s reply guard + retired/stale dropped):', JSON.stringify({ isolatedMetrics, timeoutCases: [b1, b2, b3, b4, b5, b6, b7, b8] }));
