import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import {
  DEFAULT_DIALOG_TIMEOUT_MS,
  DIALOG_BLOCK_RULES,
  formatDialogContext,
  getDialogBlockReason,
  MAX_DIALOG_CHARS,
  MAX_DIALOG_DEPTH,
  MAX_DIALOG_NODES,
  sanitizeDialogText,
  type DialogReadResult,
  type DialogReason,
} from './window-reader-types';

export {
  DEFAULT_DIALOG_TIMEOUT_MS,
  formatDialogContext,
  getDialogBlockReason,
  MAX_DIALOG_CHARS,
  MAX_DIALOG_DEPTH,
  MAX_DIALOG_NODES,
  sanitizeDialogText,
  type DialogReadResult,
  type DialogReason,
};

export interface DialogProbePayload {
  kind: 'none' | 'dialog';
  reason: DialogReason;
  hwnd?: number;
  pid?: number;
  windowTitle: string;
  processName: string;
  title?: string;
  content?: string;
  truncated?: boolean;
  nodeCount?: number;
}

export interface ReadOnlyDialogBackend {
  query(options: {
    maxDepth: number;
    maxNodes: number;
    maxChars: number;
    signal?: AbortSignal;
    timeoutMs: number;
  }): Promise<DialogProbePayload>;
  dispose?(): void;
}

export interface DialogReadOptions {
  timeoutMs?: number;
  maxDepth?: number;
  maxNodes?: number;
  maxChars?: number;
  signal?: AbortSignal;
  now?: () => number;
  log?: (msg: string) => void;
}

const defaultNow = () => performance.now();

/**
 * 独立可终止 L1 弹窗只读探针（STA PowerShell）：
 * - 零剪贴板、零截图、零全桌面遍历；
 * - 仅从当前前台窗口 HWND 起步，核验标准报错对话框结构；
 * - 有界 BFS 遍历（默认深 4 / 64 节点 / 800 字），遇任何可编辑/密码控件立刻整窗拒绝；
 * - 采后二次复核前台 HWND 防切窗串读；超时或取消时由宿主 taskkill 强杀回收。
 */
export const DIALOG_PROBE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
namespace LxDlg {
  public static class Win32 {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int maxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hWnd, StringBuilder text, int maxCount);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    [DllImport("user32.dll")] public static extern bool IsChild(IntPtr parent, IntPtr child);
    [DllImport("user32.dll")] public static extern int GetWindowLongW(IntPtr hWnd, int index);
  }
}
'@

# Count raw nodes, including containers a filtered walker would skip internally.
$walker = [System.Windows.Automation.TreeWalker]::RawViewWalker
$winPat = [System.Windows.Automation.WindowPattern]::Pattern
$valPat = [System.Windows.Automation.ValuePattern]::Pattern

function Get-FgInfo {
  $hwnd = [LxDlg.Win32]::GetForegroundWindow()
  $h = $hwnd.ToInt64()
  if ($h -eq 0) { return $null }
  $tb = New-Object System.Text.StringBuilder 512
  if ([LxDlg.Win32]::GetWindowTextW($hwnd, $tb, $tb.Capacity) -ge ($tb.Capacity - 1)) { return $null }
  $cb = New-Object System.Text.StringBuilder 256
  [void][LxDlg.Win32]::GetClassNameW($hwnd, $cb, $cb.Capacity)
  [uint32]$pidVal = 0
  [void][LxDlg.Win32]::GetWindowThreadProcessId($hwnd, [ref]$pidVal)
  $procName = ''
  if ($pidVal -gt 0) {
    try {
      $p = [System.Diagnostics.Process]::GetProcessById([int]$pidVal)
      if ($p.ProcessName.Trim()) { $procName = $p.ProcessName.Trim() + '.exe' }
    } catch { $procName = '' } finally { if ($p) { $p.Dispose() } }
  }
  return @{
    raw = $hwnd
    hwnd = $h
    pid = [int]$pidVal
    title = $tb.ToString().Trim()
    cls = $cb.ToString().Trim()
    proc = $procName
  }
}

function Handle-DialogQuery($req) {
  $maxDepth = [Math]::Min(4, [int]$req.maxDepth)
  $maxNodes = [Math]::Min(64, [int]$req.maxNodes)
  $maxChars = [Math]::Min(800, [int]$req.maxChars)
  $selfPid = if ($req.selfPid) { [int]$req.selfPid } else { 0 }

  $fg = Get-FgInfo
  if ($null -eq $fg) {
    return @{ id = $req.id; kind = 'none'; reason = 'no_window'; windowTitle = ''; processName = ''; nodeCount = 0 }
  }
  if ($fg.pid -eq $selfPid -and $selfPid -gt 0) {
    return @{ id = $req.id; kind = 'none'; reason = 'self_window'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc; nodeCount = 0 }
  }
  if ($fg.pid -le 0 -or -not $fg.proc -or $fg.proc -match '^(unknown)?\.exe$' -or -not $req.blockRules) {
    return @{ id = $req.id; kind = 'none'; reason = 'unknown_window'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = ''; processName = ''; nodeCount = 0 }
  }
  foreach ($rule in $req.blockRules) {
    if (($rule.proc -and $fg.proc -match $rule.proc) -or ($rule.title -and $fg.title -match $rule.title)) {
      return @{ id = $req.id; kind = 'none'; reason = $rule.reason; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = ''; processName = $fg.proc; nodeCount = 0 }
    }
  }

  $visited = 0
  try {
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($fg.raw)
    if ($null -eq $root -or $root.Current.ProcessId -ne $fg.pid) {
      return @{ id = $req.id; kind = 'none'; reason = 'not_dialog'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc; nodeCount = 0 }
    }
    $isStdDialog = ($fg.cls -eq '#32770')
    $isModal = $false
    $wpObj = $null
    if (-not $isStdDialog -and $root.TryGetCurrentPattern($winPat, [ref]$wpObj)) {
      $isModal = [bool]$wpObj.Current.IsModal
    }
    if (-not $isStdDialog -and -not $isModal) {
      return @{ id = $req.id; kind = 'none'; reason = 'not_dialog'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc; nodeCount = 0 }
    }

    $queue = New-Object System.Collections.Queue
    $queue.Enqueue(@{ el = $root; depth = 0 })
    # Count on discovery, including the root. Never fetch a 65th element.
    $visited = 1
    $hasButton = $false
    $texts = New-Object System.Collections.Generic.List[string]
    $seen = New-Object System.Collections.Generic.HashSet[string]
    $totalChars = 0
    $truncated = $false

    while ($queue.Count -gt 0) {
      $item = $queue.Dequeue()
      $el = $item.el
      $depth = [int]$item.depth
      $current = $el.Current
      if ($current.IsPassword) {
        return @{ id = $req.id; kind = 'none'; reason = 'password_field'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc; nodeCount = $visited }
      }
      $ct = $current.ControlType.ProgrammaticName
      # Win32 UIA can report Static, Button and Edit alike as Pane. Trust only
      # a native child of this exact dialog and PID, never a provider's label.
      $cls = ''
      if ($isStdDialog -and $depth -gt 0 -and $current.NativeWindowHandle) {
        $native = [IntPtr]$current.NativeWindowHandle
        [uint32]$ownerId = 0
        [void][LxDlg.Win32]::GetWindowThreadProcessId($native, [ref]$ownerId)
        if ($ownerId -ne $fg.pid -or -not [LxDlg.Win32]::IsChild($fg.raw, $native)) {
          return @{ id = $req.id; kind = 'none'; reason = 'focus_changed'; processName = $fg.proc; nodeCount = $visited }
        }
        $classBuffer = New-Object System.Text.StringBuilder 256
        if (-not [LxDlg.Win32]::GetClassNameW($native, $classBuffer, $classBuffer.Capacity)) { throw 'class' }
        $cls = $classBuffer.ToString()
        if ($cls -eq 'Edit' -and ([LxDlg.Win32]::GetWindowLongW($native, -16) -band 0x20)) {
          return @{ id = $req.id; kind = 'none'; reason = 'password_field'; processName = $fg.proc; nodeCount = $visited }
        }
        if ($ct -eq 'ControlType.Pane') {
          if ($cls -eq 'Static') { $ct = 'ControlType.Text' }
          if ($cls -eq 'Button') { $ct = 'ControlType.Button' }
        }
      }
      if ($ct -eq 'ControlType.Edit' -or $ct -eq 'ControlType.ComboBox' -or $cls -match '^(Edit|ComboBox(Ex32)?|RichEdit.*)$') {
        return @{ id = $req.id; kind = 'none'; reason = 'has_input'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc; nodeCount = $visited }
      }
      $vpObj = $null
      if ($el.TryGetCurrentPattern($valPat, [ref]$vpObj) -and -not $vpObj.Current.IsReadOnly) {
        return @{ id = $req.id; kind = 'none'; reason = 'has_input'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc; nodeCount = $visited }
      }

      if ($ct -eq 'ControlType.Button') {
        $hasButton = $true
      } elseif ($ct -eq 'ControlType.Text' -and ($cls -eq 'Static' -or $current.IsControlElement)) {
        if (-not $current.IsOffscreen) {
          $name = ([string]$current.Name).Trim()
          if ($name -and $seen.Add($name)) {
            if ($texts.Count -gt 0) { $totalChars += [Environment]::NewLine.Length }
            $rem = $maxChars - $totalChars
            if ($rem -le 0) {
              $truncated = $true
            } else {
              if ($name.Length -gt $rem) {
                $texts.Add($name.Substring(0, $rem))
                $totalChars = $maxChars
                $truncated = $true
              } else {
                $texts.Add($name)
                $totalChars += $name.Length
              }
            }
          }
        }
      }

      # A non-leaf at the depth boundary or an exhausted discovery budget
      # cannot rule out a hidden editor. Never use a partial tree.
      if ($visited -ge $maxNodes) {
        return @{ id = $req.id; kind = 'none'; reason = 'node_limit'; processName = $fg.proc; nodeCount = $visited }
      }
      $child = $walker.GetFirstChild($el)
      while ($null -ne $child) {
        $visited += 1
        if ($depth -ge $maxDepth -or $visited -ge $maxNodes) {
          return @{ id = $req.id; kind = 'none'; reason = 'node_limit'; processName = $fg.proc; nodeCount = $visited }
        }
        if ($child.Current.ProcessId -ne $fg.pid) {
          return @{ id = $req.id; kind = 'none'; reason = 'unknown_window'; processName = ''; nodeCount = $visited }
        }
        $queue.Enqueue(@{ el = $child; depth = $depth + 1 })
        $child = $walker.GetNextSibling($child)
      }
    }

    # 采后二次复核前台 HWND，防止读取过程中切窗串读
    $fgAfter = Get-FgInfo
    if ($null -eq $fgAfter -or $fgAfter.hwnd -ne $fg.hwnd -or $fgAfter.pid -ne $fg.pid -or
        $fgAfter.proc -ne $fg.proc -or $fgAfter.title -cne $fg.title -or $fgAfter.cls -ne $fg.cls) {
      return @{ id = $req.id; kind = 'none'; reason = 'focus_changed'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc; nodeCount = $visited }
    }

    if (-not $isStdDialog -and -not $hasButton) {
      return @{ id = $req.id; kind = 'none'; reason = 'not_dialog'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc; nodeCount = $visited }
    }

    $body = ($texts -join [Environment]::NewLine).Trim()
    if (-not $body) {
      return @{ id = $req.id; kind = 'none'; reason = 'empty'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc; nodeCount = $visited }
    }

    return @{
      id = $req.id
      kind = 'dialog'
      reason = 'ok'
      hwnd = $fg.hwnd
      pid = $fg.pid
      windowTitle = $fg.title
      processName = $fg.proc
      title = $fg.title
      content = $body
      truncated = $truncated
      nodeCount = $visited
    }
  } catch {
    return @{ id = $req.id; kind = 'none'; reason = 'error'; processName = $fg.proc; nodeCount = $visited }
  }
}

[Console]::Out.WriteLine('{"ready":true}')
[Console]::Out.Flush()

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if (-not $line.Trim()) { continue }
  try {
    $req = $line | ConvertFrom-Json
    $res = Handle-DialogQuery $req
    if ($res.kind -ne 'dialog') { $res.windowTitle = '' }
  } catch {
    $res = @{ id = $req.id; kind = 'none'; reason = 'error'; windowTitle = ''; processName = ''; nodeCount = 0 }
  }
  [Console]::Out.WriteLine(($res | ConvertTo-Json -Compress -Depth 4))
  [Console]::Out.Flush()
}
`;

function killProcessTree(child: ChildProcessWithoutNullStreams): void {
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) return;
  if (process.platform === 'win32') {
    execFile(
      path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe'),
      ['/PID', String(pid), '/T', '/F'],
      { windowsHide: true, timeout: 4000 },
      () => {
        try {
          if (child.exitCode === null && child.signalCode === null) child.kill();
        } catch {
          // ignore
        }
      },
    );
  } else {
    try {
      child.kill();
    } catch {
      // ignore
    }
  }
}

class Win32DialogProbe implements ReadOnlyDialogBackend {
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: ReturnType<typeof createInterface> | null = null;
  private readyPromise: Promise<void> | null = null;
  private rejectBoot: ((err: Error) => void) | null = null;
  private bootTimer: ReturnType<typeof setTimeout> | null = null;
  private serial = 0;
  private pending = new Map<number, (payload: DialogProbePayload) => void>();

  private detach(child: ChildProcessWithoutNullStreams, reason = 'dialog_probe_exited'): void {
    if (this.child !== child) return;
    this.child = null;
    this.readyPromise = null;
    if (this.bootTimer) {
      clearTimeout(this.bootTimer);
      this.bootTimer = null;
    }
    const rejectBoot = this.rejectBoot;
    this.rejectBoot = null;
    if (rejectBoot) rejectBoot(new Error(reason));
    if (this.rl) {
      try {
        this.rl.close();
      } catch {
        // ignore
      }
      this.rl = null;
    }
    for (const resolve of [...this.pending.values()]) {
      resolve({ kind: 'none', reason: 'error', windowTitle: '', processName: '', nodeCount: 0 });
    }
    this.pending.clear();
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    killProcessTree(child);
  }

  private ensureStarted(): Promise<void> {
    if (this.readyPromise && this.child && this.child.exitCode === null) {
      return this.readyPromise;
    }
    const ps = path.join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    const child = spawn(ps, ['-NoProfile', '-NonInteractive', '-STA', '-Command', DIALOG_PROBE_SCRIPT], {
      stdio: 'pipe',
      windowsHide: true,
    });
    this.child = child;
    child.once('exit', () => this.detach(child, 'dialog_probe_exit'));
    child.on('error', () => this.detach(child, 'dialog_probe_spawn_error'));
    child.stdin.on('error', () => this.detach(child, 'dialog_probe_stdin_error'));

    const rl = createInterface({ input: child.stdout });
    this.rl = rl;

    this.readyPromise = new Promise<void>((resolve, reject) => {
      let settled = false;
      const failBoot = (err: Error) => {
        if (settled) return;
        settled = true;
        if (this.bootTimer) {
          clearTimeout(this.bootTimer);
          this.bootTimer = null;
        }
        this.rejectBoot = null;
        reject(err);
      };
      this.rejectBoot = failBoot;
      this.bootTimer = setTimeout(() => {
        this.bootTimer = null;
        this.detach(child, 'dialog_probe_boot_timeout');
      }, 6000);

      rl.on('line', (raw) => {
        if (this.child !== child || !raw.trim()) return;
        try {
          const msg = JSON.parse(raw.replace(/^\uFEFF/, '')) as Record<string, unknown>;
          if (msg.ready === true && !settled) {
            settled = true;
            if (this.bootTimer) {
              clearTimeout(this.bootTimer);
              this.bootTimer = null;
            }
            this.rejectBoot = null;
            resolve();
            return;
          }
          const id = Number(msg.id);
          const handler = this.pending.get(id);
          if (handler) {
            this.pending.delete(id);
            handler({
              kind: msg.kind === 'dialog' ? 'dialog' : 'none',
              reason: (typeof msg.reason === 'string' ? msg.reason : 'error') as DialogReason,
              hwnd: typeof msg.hwnd === 'number' ? msg.hwnd : undefined,
              pid: typeof msg.pid === 'number' ? msg.pid : undefined,
              windowTitle: typeof msg.windowTitle === 'string' ? msg.windowTitle : '',
              processName: typeof msg.processName === 'string' ? msg.processName : '',
              title: typeof msg.title === 'string' ? msg.title : '',
              content: typeof msg.content === 'string' ? msg.content : '',
              truncated: msg.truncated === true,
              nodeCount: typeof msg.nodeCount === 'number' ? msg.nodeCount : 0,
            });
          }
        } catch {
          // ignore non-JSON line
        }
      });
    });

    return this.readyPromise;
  }

  warm(): void {
    void this.ensureStarted().catch(() => undefined);
  }

  dispose(): void {
    if (this.child) this.detach(this.child, 'dialog_probe_disposed');
  }

  async query(options: {
    maxDepth: number;
    maxNodes: number;
    maxChars: number;
    signal?: AbortSignal;
    timeoutMs: number;
  }): Promise<DialogProbePayload> {
    if (process.platform !== 'win32' || process.arch !== 'x64') {
      return { kind: 'none', reason: 'unsupported', windowTitle: '', processName: '', nodeCount: 0 };
    }
    if (options.signal?.aborted) {
      return { kind: 'none', reason: 'timeout', windowTitle: '', processName: '', nodeCount: 0 };
    }

    return new Promise<DialogProbePayload>((resolve) => {
      let done = false;
      let reqId: number | null = null;
      let activeChild: ChildProcessWithoutNullStreams | null = null;

      const finish = (payload: DialogProbePayload, killStuck = false) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        if (reqId !== null) this.pending.delete(reqId);
        const target = activeChild ?? this.child;
        if (killStuck && target && this.child === target) {
          this.detach(target, 'dialog_probe_aborted_or_timeout');
        }
        resolve(payload);
      };

      const onAbort = () =>
        finish({ kind: 'none', reason: 'timeout', windowTitle: '', processName: '', nodeCount: 0 }, true);
      const timer = setTimeout(
        () => finish({ kind: 'none', reason: 'timeout', windowTitle: '', processName: '', nodeCount: 0 }, true),
        options.timeoutMs,
      );
      options.signal?.addEventListener('abort', onAbort, { once: true });

      void this.ensureStarted()
        .then(() => {
          if (done) return;
          const child = this.child;
          activeChild = child;
          if (!child || !child.stdin.writable) {
            finish({ kind: 'none', reason: 'error', windowTitle: '', processName: '', nodeCount: 0 }, false);
            return;
          }
          reqId = ++this.serial;
          this.pending.set(reqId, (payload) => finish(payload, false));
          try {
            child.stdin.write(
              JSON.stringify({
                id: reqId,
                selfPid: process.pid,
                blockRules: DIALOG_BLOCK_RULES,
                maxDepth: options.maxDepth,
                maxNodes: options.maxNodes,
                maxChars: options.maxChars,
              }) + '\n',
            );
          } catch {
            finish({ kind: 'none', reason: 'error', windowTitle: '', processName: '', nodeCount: 0 }, true);
          }
        })
        .catch(() => {
          finish({ kind: 'none', reason: 'error', windowTitle: '', processName: '', nodeCount: 0 }, false);
        });
    });
  }
}

let sharedDialogBackend: Win32DialogProbe | null = null;
function getDefaultDialogBackend(): Win32DialogProbe | null {
  if (process.platform !== 'win32' || process.arch !== 'x64') return null;
  if (!sharedDialogBackend) sharedDialogBackend = new Win32DialogProbe();
  return sharedDialogBackend;
}

/** 仅启动解释器。不请求窗口句柄、标题或正文。 */
export function warmDialogProbe(): void {
  getDefaultDialogBackend()?.warm();
}

export function disposeDialogReader(): void {
  sharedDialogBackend?.dispose?.();
  sharedDialogBackend = null;
}

export function createDialogReader(backendOverride?: ReadOnlyDialogBackend | null, defaults: DialogReadOptions = {}) {
  let busy = false;
  const cap = (n: number | undefined, limit: number) =>
    n !== undefined && Number.isFinite(n) ? Math.max(1, Math.min(limit, Math.floor(n))) : limit;

  return async function readActiveErrorDialog(overrides: DialogReadOptions = {}): Promise<DialogReadResult> {
    const now = overrides.now ?? defaults.now ?? defaultNow;
    const timeoutMs = cap(overrides.timeoutMs ?? defaults.timeoutMs, DEFAULT_DIALOG_TIMEOUT_MS);
    const maxDepth = cap(overrides.maxDepth ?? defaults.maxDepth, MAX_DIALOG_DEPTH);
    const maxNodes = cap(overrides.maxNodes ?? defaults.maxNodes, MAX_DIALOG_NODES);
    const maxChars = cap(overrides.maxChars ?? defaults.maxChars, MAX_DIALOG_CHARS);
    const signal = overrides.signal ?? defaults.signal;
    const log = overrides.log ?? defaults.log ?? ((msg: string) => console.warn('[window-reader]', msg));

    const start = now();
    const empty = (reason: DialogReason, processName = '', nodeCount = 0, hwnd?: number): DialogReadResult => ({
      type: 'none',
      reason,
      nodeCount,
      hwnd,
      processName,
      latencyMs: Math.max(0, Math.round(now() - start)),
    });

    if (busy) return empty('busy');
    if (signal?.aborted) return empty('timeout');
    const backend = backendOverride === undefined ? getDefaultDialogBackend() : backendOverride;
    if (!backend) return empty('unsupported');

    busy = true;
    try {
      const raw = await backend.query({ maxDepth, maxNodes, maxChars, signal, timeoutMs });
      if (signal?.aborted || now() - start >= timeoutMs) return empty('timeout');
      const windowTitle = (raw.windowTitle || '').trim();
      const processName = (raw.processName || '').trim();
      const nodeCount = raw.nodeCount ?? 0;
      const hwnd = raw.hwnd;

      if (raw.reason === 'self_window' || raw.pid === process.pid) {
        return empty('self_window', processName, nodeCount, hwnd);
      }
      if (raw.kind === 'none') {
        return empty(raw.reason || 'not_dialog', processName, nodeCount, hwnd);
      }
      if (raw.kind !== 'dialog' || raw.reason !== 'ok') return empty('error');
      if (raw.pid !== undefined && (!Number.isSafeInteger(raw.pid) || raw.pid <= 0)) {
        return empty('unknown_window', processName, nodeCount, hwnd);
      }
      const title = (raw.title || windowTitle).trim();
      const blocked = getDialogBlockReason(processName, windowTitle) ||
        (title !== windowTitle && getDialogBlockReason(processName, title));
      if (blocked) return empty(blocked, processName, nodeCount, hwnd);
      if (!Number.isSafeInteger(nodeCount) || nodeCount < 0 || nodeCount > maxNodes) {
        return empty('node_limit', processName, 0, hwnd);
      }

      const rawText = (raw.content || '').trim();
      if (!rawText) {
        return empty('empty', processName, nodeCount, hwnd);
      }
      const truncated = raw.truncated === true || rawText.length > maxChars;
      const content = rawText.length > maxChars ? rawText.slice(0, maxChars) : rawText;
      return {
        type: 'dialog',
        reason: 'ok',
        title,
        content,
        truncated,
        nodeCount,
        hwnd,
        processName,
        latencyMs: Math.max(0, Math.round(now() - start)),
      };
    } catch {
      log('dialog_read_error');
      return empty('error');
    } finally {
      busy = false;
    }
  };
}

const defaultDialogReader = createDialogReader();

export function readActiveErrorDialog(options?: DialogReadOptions): Promise<DialogReadResult> {
  return defaultDialogReader(options);
}
