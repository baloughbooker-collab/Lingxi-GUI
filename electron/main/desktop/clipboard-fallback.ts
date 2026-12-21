import { execFile } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import {
  isPasswordField,
  isPasswordManager,
  isTerminalWindow,
  MAX_SELECTION_TEXT_CHARS,
  type SelectionReason,
  type SelectionResult,
} from './selection-types';
import { sanitizeWindowOcrText } from './window-ocr-types';

export interface FallbackProbeContext {
  reason: SelectionReason;
  uiaVerifiedUnsupported?: boolean;
  hwnd?: number;
  pid?: number;
  windowClass?: string;
  windowTitle: string;
  processName: string;
  isPassword?: boolean;
  controlType?: string;
  controlName?: string;
  automationId?: string;
  className?: string;
  runtimeId?: string;
  editable?: boolean;
}

export interface ClipboardFormatItem {
  format: number;
  kind: 'hglobal' | 'bitmap';
  bytes: Buffer;
}

export interface ClipboardSnapshotResult {
  ok: boolean;
  empty: boolean;
  seq: number;
  items: ClipboardFormatItem[];
  reason?: string;
}

export interface ClipboardPolicyStatus {
  roamingEnabled: boolean | null;
  manualSyncOnly?: boolean;
  /** 仅作兼容类型保留；本机历史不参与准入，运行时严禁读取该属性。 */
  historyEnabled?: boolean | null;
}

export interface ClipboardReadTextResult {
  ok: boolean;
  seq: number;
  hasFiles: boolean;
  hasText: boolean;
  text: string;
  reason?: string;
}

export interface ClipboardRestoreResult {
  ok: boolean;
  skippedUserChanged?: boolean;
  restoredCount: number;
  expectedCount: number;
  verified: boolean;
  reason?: string;
}

export interface ForegroundCheckResult {
  hwnd: number;
  pid: number;
  runtimeId?: string;
  automationId?: string;
  focusHwnd?: number;
}

export interface ClipboardFallbackBackend {
  checkPolicy(signal?: AbortSignal): Promise<ClipboardPolicyStatus>;
  hasHeldModifiers(): boolean;
  getForeground(): ForegroundCheckResult | null;
  getClipboardSequence(): number;
  getClipboardOwnerPid(): { ownerHwnd: number; ownerPid: number; ownerProcessName?: string };
  beginCopyWatch?(): void;
  getClipboardUpdateCount?(): number;
  endCopyWatch?(): void;
  getLastInputTick?(): number;
  snapshotClipboard(maxFormats: number, maxTotalBytes: number): ClipboardSnapshotResult;
  sendCtrlC(): boolean;
  readNewClipboardText(expectedSeq: number, maxChars: number): ClipboardReadTextResult;
  restoreClipboard(expectedSeq: number, snapshot: ClipboardSnapshotResult): ClipboardRestoreResult;
  /** 仅用于自有进程内存往返自检（不触碰系统剪贴板）。 */
  selfTestMemoryRoundTrip?(bytes: Buffer): Buffer | null;
  dispose?(): void;
}

export interface ControlledFallbackOptions {
  waitMs?: number;
  pollIntervalMs?: number;
  lateCleanupMs?: number;
  maxTextChars?: number;
  maxFormats?: number;
  maxSnapshotBytes?: number;
  signal?: AbortSignal;
  now?: () => number;
  sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  allowTestHost?: boolean;
  /** 允许对任意非密码/非终端的普通桌面应用执行受控 Ctrl+C 复制（解除窄进程白名单）。 */
  allowAnyDesktopHost?: boolean;
  backend?: ClipboardFallbackBackend | null;
  verifyFocusedIdentity?: (signal?: AbortSignal) => Promise<ForegroundCheckResult | null>;
}

const DEFAULT_WAIT_MS = 250;
const DEFAULT_POLL_MS = 15;
const DEFAULT_LATE_CLEANUP_MS = 60;
const DEFAULT_MAX_FORMATS = 128;
const DEFAULT_MAX_SNAPSHOT_BYTES = 32 * 1024 * 1024;
const MAX_TABLE_LINES = 200;
const MAX_TABLE_TABS = 400;

const SELF_TITLE_RE = /Lingxi AGI（灵犀）/;
const SHELL_CLASS_RE = /^(?:CabinetWClass|Progman|WorkerW|Shell_TrayWnd|Shell_SecondaryTrayWnd)$/i;
const SHELL_PROCESS_RE = /^explorer(?:\.exe)?$/i;
const SENSITIVE_AREA_RE =
  /(?:login|log\s*in|sign\s*in|signin|auth|oauth|sso|credential|keychain|vault|payment|checkout|bank|wallet|登录|登陆|认证|凭据|支付|收银台|网银|钱包|密码|口令|验证码)/i;
const EMBEDDED_TERMINAL_RE =
  /(?:terminal|xterm|console|powershell|pwsh|cmd\.exe|command\s*prompt|bash|zsh|fish|shell|集成终端|终端|命令行)/i;

const CHAT_HOST_RE = /^(?:qq|wechat|weixin|tim|dingtalk|feishu|lark)(?:\.exe)?$/i;
const BROWSER_HOST_RE = /^(?:chrome|msedge|firefox|brave|opera|vivaldi|360chrome|360se|qqbrowser|edge)(?:\.exe)?$/i;

const ALLOWED_CONTENT_CONTROLS = new Set([
  'ControlType.Edit',
  'ControlType.Document',
  'ControlType.Pane',
  'ControlType.Custom',
  'ControlType.List',
  'ControlType.ListItem',
  'ControlType.Group',
  'ControlType.Text',
  'ControlType.DataGrid',
  'ControlType.Table',
  'ControlType.DataItem',
]);

const SPREADSHEET_CONTROLS = new Set([
  'ControlType.Edit',
  'ControlType.DataGrid',
  'ControlType.Table',
  'ControlType.DataItem',
  'ControlType.Custom',
  'ControlType.Document',
  'ControlType.Pane',
  'ControlType.Group',
]);

const CHROME_OR_NON_TEXT_CONTROLS = new Set([
  'ControlType.Window',
  'ControlType.TitleBar',
  'ControlType.MenuBar',
  'ControlType.Menu',
  'ControlType.MenuItem',
  'ControlType.ToolBar',
  'ControlType.Button',
  'ControlType.Tab',
  'ControlType.TabItem',
  'ControlType.ScrollBar',
  'ControlType.Thumb',
  'ControlType.Slider',
  'ControlType.CheckBox',
  'ControlType.RadioButton',
  'ControlType.Image',
]);

const SENSITIVE_TEXT_SECRET_RE =
  /(?:-----BEGIN [A-Z ]*PRIVATE KEY-----|sk-[A-Za-z0-9]{20,}|ghp_[A-Za-z0-9]{20,}|AKIA[0-9A-Z]{16}|Bearer\s+[A-Za-z0-9._-]{16,})/i;

export function evaluateClipboardFallbackEligibility(
  probe: FallbackProbeContext,
  options?: { allowTestHost?: boolean; allowAnyDesktopHost?: boolean },
): { allowed: true; hostKind: 'chat' | 'browser_doc' | 'test' } | { allowed: false; reason: SelectionReason } {
  if (probe.reason !== 'uia_unsupported' || probe.uiaVerifiedUnsupported !== true) {
    return { allowed: false, reason: probe.reason || 'uia_unsupported' };
  }
  const proc = path.basename((probe.processName || '').trim());
  const title = (probe.windowTitle || '').trim();
  const winCls = (probe.windowClass || '').trim();
  const ctrlType = (probe.controlType || '').trim();
  const ctrlName = (probe.controlName || '').trim();
  const autoId = (probe.automationId || '').trim();
  const ctrlCls = (probe.className || '').trim();

  if (!probe.hwnd || probe.hwnd <= 0 || !probe.pid || probe.pid <= 0 || !proc || !ctrlType) {
    return { allowed: false, reason: 'unknown_window' };
  }
  if (probe.pid === process.pid || SELF_TITLE_RE.test(title)) {
    return { allowed: false, reason: 'self_window' };
  }
  if (SHELL_PROCESS_RE.test(proc) || SHELL_CLASS_RE.test(winCls)) {
    return { allowed: false, reason: 'shell_view_unsupported' };
  }
  if (isTerminalWindow(proc)) {
    return { allowed: false, reason: 'terminal_window' };
  }
  if (
    EMBEDDED_TERMINAL_RE.test(ctrlName) ||
    EMBEDDED_TERMINAL_RE.test(autoId) ||
    EMBEDDED_TERMINAL_RE.test(ctrlCls)
  ) {
    return { allowed: false, reason: 'terminal_window' };
  }
  if (isPasswordManager(proc, title)) {
    return { allowed: false, reason: 'password_manager' };
  }
  if (probe.isPassword === true || isPasswordField(false, ctrlType, ctrlName)) {
    return { allowed: false, reason: 'password_field' };
  }
  if (
    SENSITIVE_AREA_RE.test(title) ||
    SENSITIVE_AREA_RE.test(ctrlName) ||
    SENSITIVE_AREA_RE.test(autoId)
  ) {
    return { allowed: false, reason: 'password_field' };
  }
  if (CHROME_OR_NON_TEXT_CONTROLS.has(ctrlType)) {
    return { allowed: false, reason: 'uia_unsupported' };
  }
  if (!ALLOWED_CONTENT_CONTROLS.has(ctrlType)) {
    return { allowed: false, reason: 'uia_unsupported' };
  }

  if (CHAT_HOST_RE.test(proc)) {
    return { allowed: true, hostKind: 'chat' };
  }

  if (BROWSER_HOST_RE.test(proc)) {
    if (!SPREADSHEET_CONTROLS.has(ctrlType) && ctrlType !== 'ControlType.Text') {
      return { allowed: false, reason: 'uia_unsupported' };
    }
    return { allowed: true, hostKind: 'browser_doc' };
  }

  if (options?.allowTestHost === true || options?.allowAnyDesktopHost === true) {
    return { allowed: true, hostKind: 'test' };
  }

  return { allowed: false, reason: 'uia_unsupported' };
}

export function isWholeSheetOrPageDump(text: string): boolean {
  const lines = text.split(/\r?\n/);
  if (lines.length > MAX_TABLE_LINES) return true;
  let tabs = 0;
  for (let i = 0; i < text.length; i++) {
    if (text.charCodeAt(i) === 9) tabs++;
    if (tabs > MAX_TABLE_TABS) return true;
  }
  return false;
}

export function sanitizeFallbackSelectionText(raw: string, maxChars: number): { ok: true; text: string; truncated: boolean; hadSensitive: boolean } | { ok: false; reason: SelectionReason } {
  const trimmed = (raw || '').trim();
  if (!trimmed) return { ok: false, reason: 'no_selection' };
  if (isWholeSheetOrPageDump(trimmed)) return { ok: false, reason: 'whole_sheet_rejected' };
  if (SENSITIVE_TEXT_SECRET_RE.test(trimmed)) return { ok: false, reason: 'sensitive_content' };
  const sanitized = sanitizeWindowOcrText(trimmed);
  if (!sanitized) return { ok: false, reason: 'sensitive_content' };
  const hadSensitive = sanitized.includes('<已脱敏');
  const truncated = sanitized.length > maxChars;
  const text = truncated ? sanitized.slice(0, maxChars) : sanitized;
  return { ok: true, text, truncated, hadSensitive };
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) return Promise.resolve();
  return new Promise((resolve) => {
    const onAbort = () => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function isSameFocusTarget(
  fg: ForegroundCheckResult | null,
  probe: FallbackProbeContext,
  initialFocusHwnd?: number,
): boolean {
  if (!fg || fg.hwnd !== probe.hwnd || fg.pid !== probe.pid) return false;
  // Fail-Closed：若初始探针带控件标识，复核时必须有对应控件标识且一致，禁止仅靠共享 HWND 放行。
  if (probe.runtimeId && (!fg.runtimeId || fg.runtimeId !== probe.runtimeId)) return false;
  if (probe.automationId && (fg.automationId === undefined || fg.automationId !== probe.automationId)) return false;
  if (initialFocusHwnd && fg.focusHwnd !== undefined && fg.focusHwnd !== initialFocusHwnd) return false;
  return true;
}

async function resolveLiveFocus(
  backend: ClipboardFallbackBackend,
  probe: FallbackProbeContext,
  options: ControlledFallbackOptions,
): Promise<ForegroundCheckResult | null> {
  const fg = backend.getForeground();
  if (!fg) return null;
  const needRuntime = Boolean(probe.runtimeId) && !fg.runtimeId;
  const needAuto = Boolean(probe.automationId) && fg.automationId === undefined;
  if ((needRuntime || needAuto) && options.verifyFocusedIdentity) {
    try {
      const uia = await options.verifyFocusedIdentity(options.signal);
      if (!uia || uia.hwnd !== fg.hwnd || uia.pid !== fg.pid) return null;
      return {
        ...fg,
        runtimeId: uia.runtimeId ?? fg.runtimeId,
        automationId: uia.automationId ?? fg.automationId,
      };
    } catch {
      return null;
    }
  }
  return fg;
}

function hasConcurrentUserInput(backend: ClipboardFallbackBackend, baselineTick: number | undefined): boolean {
  if (baselineTick === undefined || !backend.getLastInputTick) return false;
  const cur = backend.getLastInputTick();
  return cur !== 0 && cur !== baselineTick;
}

function isSingleAttributedWrite(
  backend: ClipboardFallbackBackend,
  seqBefore: number,
  seqAfter: number,
  baselineInputTick: number | undefined,
): boolean {
  if (seqAfter === seqBefore || seqAfter === 0) return false;
  if (hasConcurrentUserInput(backend, baselineInputTick)) return false;
  if (backend.getClipboardUpdateCount) {
    const count = backend.getClipboardUpdateCount();
    return count === 1;
  }
  // 无事件监听器（例如离线替身）时，单次复制只应推进一次序号；多次推进视为并发新复制。
  return seqAfter - seqBefore === 1;
}

/** 统一有界轮询：每次 sleep 返回后先核查序号再判到期，确保阶段最后一段等待内的写入不漏检。 */
async function pollClipboardChange(options: {
  backend: ClipboardFallbackBackend;
  seqBefore: number;
  budgetMs: number;
  pollMs: number;
  now: () => number;
  sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  signal?: AbortSignal;
  checkStop?: () => 'aborted' | 'focus_changed' | null;
}): Promise<{ seq: number; stopReason: 'aborted' | 'focus_changed' | 'expired' | null }> {
  const start = options.now();
  while (true) {
    const stopReason = options.checkStop?.() ?? null;
    if (stopReason) {
      return { seq: options.seqBefore, stopReason };
    }
    const curSeq = options.backend.getClipboardSequence();
    if (curSeq !== options.seqBefore && curSeq !== 0) {
      return { seq: curSeq, stopReason: null };
    }
    const elapsed = options.now() - start;
    if (elapsed >= options.budgetMs) {
      return { seq: options.seqBefore, stopReason: 'expired' };
    }
    await options.sleep(Math.min(options.pollMs, Math.max(1, options.budgetMs - elapsed)), options.signal);
  }
}

export async function runControlledClipboardFallback(
  probe: FallbackProbeContext,
  options: ControlledFallbackOptions = {},
): Promise<SelectionResult> {
  const now = options.now ?? (() => performance.now());
  const sleep = options.sleep ?? defaultSleep;
  const start = now();
  const windowTitle = (probe.windowTitle || '').trim();
  const processName = (probe.processName || '').trim();
  const hwnd = probe.hwnd;

  const none = (reason: SelectionReason, restoreFailed?: boolean): SelectionResult => ({
    type: 'none',
    reason,
    hwnd,
    windowTitle,
    processName,
    latencyMs: Math.max(0, Math.round(now() - start)),
    source: 'clipboard_fallback',
    ...(restoreFailed ? { restoreFailed: true } : {}),
  });

  if (options.signal?.aborted) return none('timeout');

  const gate = evaluateClipboardFallbackEligibility(probe, {
    allowTestHost: options.allowTestHost,
    allowAnyDesktopHost: options.allowAnyDesktopHost,
  });
  if (!gate.allowed) return none(gate.reason);

  const backend = options.backend === undefined ? getDefaultClipboardBackend() : options.backend;
  if (!backend) return none('unsupported');

  // 1. 仅独立核实跨设备自动同步风险；本机历史（Win+V）不参与准入、不访问、不拦截。
  let policy: ClipboardPolicyStatus;
  try {
    policy = await backend.checkPolicy(options.signal);
  } catch {
    return none('clipboard_roaming_enabled');
  }
  if (options.signal?.aborted) return none('timeout');
  const roamingSafe = policy.roamingEnabled === false || policy.manualSyncOnly === true;
  if (!roamingSafe) {
    return none('clipboard_roaming_enabled');
  }

  // 2. 检查修饰键与鼠标按下状态、前台窗口及真实焦点控件身份，防止干扰用户正在进行的操作。
  if (backend.hasHeldModifiers()) {
    return none('modifier_held');
  }
  const fgBefore = await resolveLiveFocus(backend, probe, options);
  if (!isSameFocusTarget(fgBefore, probe)) {
    return none('focus_changed');
  }
  const initialFocusHwnd = fgBefore?.focusHwnd;

  // 3. 锁内完整快照原剪贴板：任何格式不可还原、数量/字节超限或序号为 0，一律在发键前退出。
  const maxFormats = options.maxFormats ?? DEFAULT_MAX_FORMATS;
  const maxSnapshotBytes = options.maxSnapshotBytes ?? DEFAULT_MAX_SNAPSHOT_BYTES;
  const snapshot = backend.snapshotClipboard(maxFormats, maxSnapshotBytes);
  if (!snapshot.ok || snapshot.seq === 0) {
    return none('clipboard_incomplete');
  }
  const seqBefore = snapshot.seq;

  // 发键前再次确认前台窗口、焦点控件身份、修饰键与序号均未变化（防同窗切控件）。
  if (options.signal?.aborted) return none('timeout');
  if (backend.hasHeldModifiers()) return none('modifier_held');
  const fgPreSend = await resolveLiveFocus(backend, probe, options);
  if (!isSameFocusTarget(fgPreSend, probe, initialFocusHwnd)) {
    return none('focus_changed');
  }

  // 发键前最后一刻纯同步复核（期间绝不再 await）：撤回、修饰键、前台句柄/进程/焦点与序号。
  if (options.signal?.aborted) return none('timeout');
  if (backend.hasHeldModifiers()) return none('modifier_held');
  const fgFinalSync = backend.getForeground();
  if (
    !fgFinalSync ||
    fgFinalSync.hwnd !== probe.hwnd ||
    fgFinalSync.pid !== probe.pid ||
    (probe.runtimeId && fgFinalSync.runtimeId !== undefined && fgFinalSync.runtimeId !== probe.runtimeId) ||
    (probe.automationId && fgFinalSync.automationId !== undefined && fgFinalSync.automationId !== probe.automationId) ||
    (initialFocusHwnd && fgFinalSync.focusHwnd !== undefined && fgFinalSync.focusHwnd !== initialFocusHwnd)
  ) {
    return none('focus_changed');
  }
  if (backend.getClipboardSequence() !== seqBefore) {
    return none('clipboard_incomplete');
  }

  // 4. 释放剪贴板锁后挂载单次写入监听并发送一次 Ctrl+C，单调时钟短等（目标 250ms），绝不重试。
  backend.beginCopyWatch?.();
  let watchActive = true;
  const stopWatch = () => {
    if (!watchActive) return;
    watchActive = false;
    backend.endCopyWatch?.();
  };

  const sent = backend.sendCtrlC();
  if (!sent) {
    stopWatch();
    return none('error');
  }
  const baselineInputTick = backend.getLastInputTick?.();

  const waitMs = Math.max(20, options.waitMs ?? DEFAULT_WAIT_MS);
  const pollMs = Math.max(5, options.pollIntervalMs ?? DEFAULT_POLL_MS);
  const lateCleanupMs = Math.max(0, options.lateCleanupMs ?? DEFAULT_LATE_CLEANUP_MS);
  const maxTextChars = options.maxTextChars ?? MAX_SELECTION_TEXT_CHARS;

  const readPoll = await pollClipboardChange({
    backend,
    seqBefore,
    budgetMs: waitMs,
    pollMs,
    now,
    sleep,
    signal: options.signal,
    checkStop: () => {
      if (options.signal?.aborted) return 'aborted';
      const fgNow = backend.getForeground();
      if (
        !fgNow ||
        fgNow.hwnd !== probe.hwnd ||
        fgNow.pid !== probe.pid ||
        (probe.runtimeId && fgNow.runtimeId !== undefined && fgNow.runtimeId !== probe.runtimeId) ||
        (probe.automationId && fgNow.automationId !== undefined && fgNow.automationId !== probe.automationId) ||
        (initialFocusHwnd && fgNow.focusHwnd !== undefined && fgNow.focusHwnd !== initialFocusHwnd)
      ) {
        return 'focus_changed';
      }
      return null;
    },
  });

  const seqAfter = readPoll.seq;
  const aborted = readPoll.stopReason === 'aborted';
  const focusChanged = readPoll.stopReason === 'focus_changed';

  // 有限迟到写入清理期：与读取期共用同一有界轮询（含末次边界核查），
  // 仅在单次归属明确且无并发新写入时清理；用户新复制保留，恢复失败如实回报 clipboard_restore_failed。
  if (seqAfter === seqBefore) {
    if (lateCleanupMs > 0) {
      const latePoll = await pollClipboardChange({
        backend,
        seqBefore,
        budgetMs: lateCleanupMs,
        pollMs,
        now,
        sleep,
      });
      if (latePoll.seq !== seqBefore && latePoll.seq !== 0) {
        const owner = backend.getClipboardOwnerPid();
        const lateOwnerMatch =
          owner.ownerPid === probe.pid ||
          (!!owner.ownerProcessName && !!probe.processName &&
            path.basename(owner.ownerProcessName).toLowerCase() === path.basename(probe.processName).toLowerCase());
        if (lateOwnerMatch && isSingleAttributedWrite(backend, seqBefore, latePoll.seq, baselineInputTick)) {
          const lateRestore = backend.restoreClipboard(latePoll.seq, snapshot);
          if (lateRestore.skippedUserChanged) {
            stopWatch();
            return none('clipboard_attribution_failed');
          }
          if (!lateRestore.ok || !lateRestore.verified) {
            stopWatch();
            return none('clipboard_restore_failed', true);
          }
        }
      }
    }
    stopWatch();
    return none(aborted ? 'timeout' : focusChanged ? 'focus_changed' : 'no_selection');
  }

  // 5. 归属核验 + 读取新文本 + 无论成败均在 finally 校验并还原原剪贴板。
  let result: SelectionResult = none('no_selection');
  let shouldAttemptRestore = false;

  try {
    const owner = backend.getClipboardOwnerPid();
    const fgAfter = await resolveLiveFocus(backend, probe, options);
    const sameFocus = isSameFocusTarget(fgAfter, probe, initialFocusHwnd);
    const sameAppProcess =
      !!owner.ownerProcessName &&
      !!probe.processName &&
      path.basename(owner.ownerProcessName).toLowerCase() === path.basename(probe.processName).toLowerCase();
    const ownerMatches = owner.ownerPid === probe.pid || sameAppProcess;
    const singleWrite = isSingleAttributedWrite(backend, seqBefore, seqAfter, baselineInputTick);

    // 归属不明、来自其他进程、或首次观察前已发生多次/并发新复制：严禁消费、严禁覆盖用户新剪贴板！
    if (!ownerMatches || !singleWrite) {
      result = none('clipboard_attribution_failed');
    } else {
      // 确认归属本次目标进程且为单次写入，进入可清理范围（即使失焦也需清理本次临时副本，除非序号再次变化）。
      shouldAttemptRestore = true;

      if (!sameFocus) {
        result = none('focus_changed');
      } else if (options.signal?.aborted) {
        result = none('timeout');
      } else if (backend.getClipboardSequence() !== seqAfter || hasConcurrentUserInput(backend, baselineInputTick)) {
        // 检查序号是否稳定（若同应用或用户再次触发复制导致序号再变，放弃消费且不覆盖）。
        shouldAttemptRestore = false;
        result = none('clipboard_attribution_failed');
      } else {
        const readRes = backend.readNewClipboardText(seqAfter, maxTextChars + 512);
        if (!readRes.ok) {
          if (readRes.reason === 'seq_changed') {
            shouldAttemptRestore = false;
            result = none('clipboard_attribution_failed');
          } else {
            result = none('error');
          }
        } else if (readRes.hasFiles || !readRes.hasText) {
          result = none('non_text_clipboard');
        } else {
          const sanitized = sanitizeFallbackSelectionText(readRes.text, maxTextChars);
          if (!sanitized.ok) {
            result = none(sanitized.reason);
          } else {
            result = {
              type: 'text',
              reason: 'ok',
              hwnd,
              content: sanitized.text,
              truncated: sanitized.truncated,
              windowTitle,
              processName,
              latencyMs: Math.max(0, Math.round(now() - start)),
              source: 'clipboard_fallback',
            };
          }
        }
      }
    }
  } finally {
    try {
      if (shouldAttemptRestore) {
        const restore = backend.restoreClipboard(seqAfter, snapshot);
        if (restore.skippedUserChanged) {
          // 用户在恢复前又做了新复制：保留用户新内容，同时停用本次抓到的临时结果。
          result = none('clipboard_attribution_failed');
        } else if (!restore.ok || !restore.verified) {
          // 恢复异常必须如实本机提示并停止使用本次结果，绝不假报成功。
          result = none('clipboard_restore_failed', true);
        }
      }
    } finally {
      stopWatch();
    }
  }
  return result;
}

// ============================================================================
// Win32 Native Implementation (loaded lazily via koffi only on win32 x64)
// ============================================================================

const CF_BITMAP = 2;
const CF_UNICODETEXT = 13;
const CF_HDROP = 15;
const GMEM_MOVEABLE = 0x0002;
const IMAGE_BITMAP = 0;
const INPUT_KEYBOARD = 1;
const KEYEVENTF_KEYUP = 0x0002;
const VK_CONTROL = 0x11;
const VK_C = 0x43;
const MODIFIER_VKS = [0x10, 0x11, 0x12, 0x5b, 0x5c, 0x01, 0x02]; // Shift, Ctrl, Alt, LWin, RWin, LBtn, RBtn

const RESTORABLE_STANDARD_HGLOBAL_FORMATS = new Set([
  1, // CF_TEXT
  4, // CF_SYLK
  5, // CF_DIF
  6, // CF_TIFF
  7, // CF_OEMTEXT
  8, // CF_DIB
  10, // CF_PENDATA
  11, // CF_RIFF
  12, // CF_WAVE
  13, // CF_UNICODETEXT
  15, // CF_HDROP
  16, // CF_LOCALE
  17, // CF_DIBV5
]);

function isHGlobalRestorableFormat(fmt: number): boolean {
  if (RESTORABLE_STANDARD_HGLOBAL_FORMATS.has(fmt)) return true;
  // Registered formats (HTML Format, Rich Text Format, custom app formats, etc.)
  if (fmt >= 0xc000 && fmt <= 0xffff) return true;
  return false;
}

const WINRT_CLIPBOARD_POLICY_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
$null = [Windows.ApplicationModel.DataTransfer.Clipboard, Windows.ApplicationModel.DataTransfer, ContentType = WindowsRuntime]
$r = [Windows.ApplicationModel.DataTransfer.Clipboard]::IsRoamingEnabled()
[Console]::Out.WriteLine((@{ roamingEnabled = [bool]$r } | ConvertTo-Json -Compress))
`;

function checkWinRtClipboardPolicy(signal?: AbortSignal): Promise<ClipboardPolicyStatus> {
  if (signal?.aborted) return Promise.resolve({ roamingEnabled: null });
  return new Promise((resolve) => {
    const ps = path.join(
      process.env.SystemRoot || 'C:\\Windows',
      'System32',
      'WindowsPowerShell',
      'v1.0',
      'powershell.exe',
    );
    const child = execFile(
      ps,
      ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', WINRT_CLIPBOARD_POLICY_SCRIPT],
      { windowsHide: true, timeout: 1500, encoding: 'utf8' },
      (err, stdout) => {
        signal?.removeEventListener('abort', onAbort);
        if (err || !stdout) {
          resolve({ roamingEnabled: null });
          return;
        }
        try {
          const parsed = JSON.parse(stdout.trim()) as Record<string, unknown>;
          resolve({
            roamingEnabled: typeof parsed.roamingEnabled === 'boolean' ? parsed.roamingEnabled : null,
          });
        } catch {
          resolve({ roamingEnabled: null });
        }
      },
    );
    const onAbort = () => {
      try {
        child.kill();
      } catch {
        // ignore
      }
      resolve({ roamingEnabled: null });
    };
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

let cachedWin32Backend: ClipboardFallbackBackend | null | undefined;

function loadKoffiModule(): {
  load: (dll: string) => { func: (sig: string) => (...args: unknown[]) => unknown };
  decode: (ptr: unknown, type: string, len?: number) => unknown;
  encode: (ptr: unknown, type: string, data: unknown, len?: number) => void;
  proto: (sig: string) => unknown;
  pointer: (type: unknown) => unknown;
  register: (fn: (...args: unknown[]) => unknown, type: unknown) => unknown;
  unregister: (cb: unknown) => void;
  address: (cb: unknown) => number | bigint;
} {
  const pkg = 'koffi';
  const base =
    typeof __filename === 'string' && __filename
      ? __filename
      : path.join(process.cwd(), 'package.json');
  const req = createRequire(base);
  return req(pkg);
}

const WM_CLIPBOARDUPDATE = 0x031d;
const PM_REMOVE = 0x0001;
const GWLP_WNDPROC = -4;

export function createWin32ClipboardFallbackBackend(options?: {
  policyChecker?: (signal?: AbortSignal) => Promise<ClipboardPolicyStatus>;
}): ClipboardFallbackBackend | null {
  if (process.platform !== 'win32' || process.arch !== 'x64') return null;
  try {
    const koffi = loadKoffiModule();
    const user32 = koffi.load('user32.dll');
    const kernel32 = koffi.load('kernel32.dll');
    const gdi32 = koffi.load('gdi32.dll');

    const GetForegroundWindow = user32.func('uintptr_t GetForegroundWindow()') as () => number;
    const GetWindowThreadProcessId = user32.func('uint32_t GetWindowThreadProcessId(uintptr_t hWnd, _Out_ uint32_t *pid)') as (h: number, out: Uint32Array) => number;
    const GetGUIThreadInfo = user32.func('int GetGUIThreadInfo(uint32_t idThread, _Inout_ uint8_t *pgui)') as (tid: number, buf: Uint8Array) => number;
    const GetLastInputInfo = user32.func('int GetLastInputInfo(_Inout_ uint8_t *plii)') as (buf: Uint8Array) => number;
    const GetAsyncKeyState = user32.func('int16_t GetAsyncKeyState(int vKey)') as (vk: number) => number;
    const GetClipboardSequenceNumber = user32.func('uint32_t GetClipboardSequenceNumber()') as () => number;
    const GetClipboardOwner = user32.func('uintptr_t GetClipboardOwner()') as () => number;
    const AddClipboardFormatListener = user32.func('int AddClipboardFormatListener(uintptr_t hWnd)') as (h: number) => number;
    const RemoveClipboardFormatListener = user32.func('int RemoveClipboardFormatListener(uintptr_t hWnd)') as (h: number) => number;
    const PeekMessageW = user32.func('int PeekMessageW(_Out_ uint8_t *lpMsg, uintptr_t hWnd, uint32_t minMsg, uint32_t maxMsg, uint32_t removeMsg)') as (msg: Uint8Array, h: number, min: number, max: number, rem: number) => number;
    const DispatchMessageW = user32.func('intptr_t DispatchMessageW(const uint8_t *lpMsg)') as (msg: Uint8Array) => number;
    const SetWindowLongPtrW = user32.func('void *SetWindowLongPtrW(uintptr_t hWnd, int nIndex, void *dwNewLong)') as (h: number, idx: number, val: unknown) => unknown;
    const CallWindowProcW = user32.func('intptr_t CallWindowProcW(void *lpPrevWndFunc, uintptr_t hWnd, uint32_t msg, uintptr_t wParam, intptr_t lParam)') as (prev: unknown, h: number, m: number, w: number, l: number) => number;
    const DefWindowProcW = user32.func('intptr_t DefWindowProcW(uintptr_t hWnd, uint32_t msg, uintptr_t wParam, intptr_t lParam)') as (h: number, m: number, w: number, l: number) => number;
    const OpenClipboard = user32.func('int OpenClipboard(uintptr_t hWnd)') as (h: number) => number;
    const CloseClipboard = user32.func('int CloseClipboard()') as () => number;
    const EmptyClipboard = user32.func('int EmptyClipboard()') as () => number;
    const CountClipboardFormats = user32.func('int CountClipboardFormats()') as () => number;
    const EnumClipboardFormats = user32.func('uint32_t EnumClipboardFormats(uint32_t format)') as (f: number) => number;
    const IsClipboardFormatAvailable = user32.func('int IsClipboardFormatAvailable(uint32_t format)') as (f: number) => number;
    const GetClipboardData = user32.func('uintptr_t GetClipboardData(uint32_t format)') as (f: number) => number;
    const SetClipboardData = user32.func('uintptr_t SetClipboardData(uint32_t format, uintptr_t hMem)') as (f: number, h: number) => number;
    const SendInput = user32.func('uint32_t SendInput(uint32_t cInputs, uint8_t *pInputs, int cbSize)') as (n: number, buf: Uint8Array, sz: number) => number;
    const CreateWindowExW = user32.func(
      'uintptr_t CreateWindowExW(uint32_t exStyle, const char16_t *cls, const char16_t *name, uint32_t style, int x, int y, int w, int h, uintptr_t parent, uintptr_t menu, uintptr_t inst, uintptr_t param)',
    ) as (...args: unknown[]) => number;
    const DestroyWindow = user32.func('int DestroyWindow(uintptr_t hWnd)') as (h: number) => number;
    const CopyImage = user32.func('uintptr_t CopyImage(uintptr_t h, uint32_t type, int cx, int cy, uint32_t flags)') as (h: number, t: number, cx: number, cy: number, fl: number) => number;

    const GlobalSize = kernel32.func('size_t GlobalSize(uintptr_t hMem)') as (h: number) => number;
    const GlobalLock = kernel32.func('void *GlobalLock(uintptr_t hMem)') as (h: number) => unknown;
    const GlobalUnlock = kernel32.func('int GlobalUnlock(uintptr_t hMem)') as (h: number) => number;
    const GlobalAlloc = kernel32.func('uintptr_t GlobalAlloc(uint32_t flags, size_t bytes)') as (f: number, n: number) => number;
    const GlobalFree = kernel32.func('uintptr_t GlobalFree(uintptr_t hMem)') as (h: number) => number;
    const GetLastError = kernel32.func('uint32_t GetLastError()') as () => number;
    const OpenProcess = kernel32.func('uintptr_t OpenProcess(uint32_t, int, uint32_t)') as (a: number, i: number, p: number) => number;
    const QueryFullProcessImageNameW = kernel32.func('int QueryFullProcessImageNameW(uintptr_t, uint32_t, uint16_t *, uint32_t *)') as (h: number, f: number, b: Uint16Array, n: Uint32Array) => number;
    const CloseHandle = kernel32.func('int CloseHandle(uintptr_t)') as (h: number) => number;
    const DeleteObject = gdi32.func('int DeleteObject(uintptr_t hObj)') as (h: number) => number;

    const WndProcProto = koffi.proto('intptr_t __stdcall (uintptr_t, uint32_t, uintptr_t, intptr_t)');

    let ownHwnd = 0;
    let listening = false;
    let watchRecording = false;
    let clipUpdateCount = 0;
    let prevWndProc: unknown = null;
    let wndProcCb: unknown = null;

    const ensureOwnHwnd = (): number => {
      if (ownHwnd) return ownHwnd;
      const h = CreateWindowExW(0, 'STATIC', 'LingxiClipOwner', 0, 0, 0, 0, 0, 0, 0, 0, 0);
      ownHwnd = Number(h) || 0;
      if (ownHwnd && !wndProcCb) {
        // 挂接真实 WndProc（使用无损 64 位 void* 外部指针，避免 x64 高位哨兵句柄经 JS Number 舍入导致退出崩溃）。
        wndProcCb = koffi.register((hwnd: unknown, msg: unknown, wParam: unknown, lParam: unknown) => {
          const m = Number(msg);
          if (m === WM_CLIPBOARDUPDATE && watchRecording) {
            clipUpdateCount += 1;
          }
          if (prevWndProc) {
            return CallWindowProcW(prevWndProc, Number(hwnd), m, Number(wParam), Number(lParam));
          }
          return DefWindowProcW(Number(hwnd), m, Number(wParam), Number(lParam));
        }, koffi.pointer(WndProcProto));
        prevWndProc = SetWindowLongPtrW(ownHwnd, GWLP_WNDPROC, wndProcCb);
      }
      return ownHwnd;
    };

    const drainClipboardUpdates = (): void => {
      if (!ownHwnd || !listening) return;
      // x64 MSG struct = 48 bytes；在无主消息泵（如纯 Node）环境下主动派发给自己的 WndProc。
      const msg = new Uint8Array(48);
      while (PeekMessageW(msg, ownHwnd, WM_CLIPBOARDUPDATE, WM_CLIPBOARDUPDATE, PM_REMOVE)) {
        DispatchMessageW(msg);
      }
    };

    const withClipboardLock = <T>(fn: () => T): { locked: true; value: T } | { locked: false } => {
      const owner = ensureOwnHwnd();
      if (!owner) return { locked: false };
      let opened = false;
      for (let attempt = 0; attempt < 6; attempt++) {
        if (OpenClipboard(owner)) { opened = true; break; }
        const until = Date.now() + 2;
        while (Date.now() < until) { /* brief yield for transient Windows clipboard lock */ }
      }
      if (!opened) return { locked: false };
      try {
        return { locked: true, value: fn() };
      } finally {
        CloseClipboard();
      }
    };

    const readHGlobalBytes = (hMem: number, maxBytes: number): Buffer | null => {
      if (!hMem) return null;
      const sz = Number(GlobalSize(hMem));
      if (!Number.isFinite(sz) || sz <= 0 || sz > maxBytes) return null;
      const ptr = GlobalLock(hMem);
      if (!ptr) return null;
      try {
        const arr = koffi.decode(ptr, 'uint8_t', sz) as Uint8Array;
        return Buffer.from(arr);
      } finally {
        GlobalUnlock(hMem);
      }
    };

    const allocHGlobalFromBytes = (bytes: Buffer): number => {
      const h = Number(GlobalAlloc(GMEM_MOVEABLE, bytes.length));
      if (!h) return 0;
      const ptr = GlobalLock(h);
      if (!ptr) {
        GlobalFree(h);
        return 0;
      }
      let ok = false;
      try {
        const u8 = new Uint8Array(bytes.buffer, bytes.byteOffset, bytes.byteLength);
        koffi.encode(ptr, 'uint8_t', u8, u8.length);
        ok = true;
      } catch {
        ok = false;
      } finally {
        GlobalUnlock(h);
      }
      if (!ok) {
        GlobalFree(h);
        return 0;
      }
      return h;
    };

    const policyChecker = options?.policyChecker ?? checkWinRtClipboardPolicy;

    return {
      checkPolicy: (signal) => policyChecker(signal),
      hasHeldModifiers: () => MODIFIER_VKS.some((vk) => (GetAsyncKeyState(vk) & 0x8000) !== 0),
      getForeground: () => {
        const h = Number(GetForegroundWindow());
        if (!h) return null;
        const pidBuf = new Uint32Array(1);
        const tid = Number(GetWindowThreadProcessId(h, pidBuf)) || 0;
        let focusHwnd: number | undefined;
        if (tid > 0) {
          // x64 GUITHREADINFO = 72 bytes: cbSize@0 (uint32), flags@4, hwndActive@8, hwndFocus@16
          const gui = Buffer.alloc(72);
          gui.writeUInt32LE(72, 0);
          if (GetGUIThreadInfo(tid, new Uint8Array(gui.buffer, gui.byteOffset, 72))) {
            focusHwnd = Number(gui.readBigUInt64LE(16));
          }
        }
        return { hwnd: h, pid: pidBuf[0] || 0, focusHwnd };
      },
      getLastInputTick: () => {
        // LASTINPUTINFO = 8 bytes: cbSize@0 (uint32), dwTime@4 (uint32)
        const buf = Buffer.alloc(8);
        buf.writeUInt32LE(8, 0);
        if (!GetLastInputInfo(new Uint8Array(buf.buffer, buf.byteOffset, 8))) return 0;
        return buf.readUInt32LE(4);
      },
      beginCopyWatch: () => {
        const owner = ensureOwnHwnd();
        watchRecording = false;
        clipUpdateCount = 0;
        if (owner && !listening) {
          listening = Boolean(AddClipboardFormatListener(owner));
        }
        drainClipboardUpdates();
        clipUpdateCount = 0;
        watchRecording = listening;
      },
      getClipboardUpdateCount: () => {
        if (!listening) return -1;
        drainClipboardUpdates();
        return clipUpdateCount;
      },
      endCopyWatch: () => {
        watchRecording = false;
        if (ownHwnd && listening) {
          drainClipboardUpdates();
          RemoveClipboardFormatListener(ownHwnd);
          listening = false;
        }
      },
      getClipboardSequence: () => Number(GetClipboardSequenceNumber()) || 0,
      getClipboardOwnerPid: () => {
        const ownerHwnd = Number(GetClipboardOwner()) || 0;
        if (!ownerHwnd) return { ownerHwnd: 0, ownerPid: 0 };
        const pidBuf = new Uint32Array(1);
        GetWindowThreadProcessId(ownerHwnd, pidBuf);
        const ownerPid = pidBuf[0] || 0;
        let ownerProcessName: string | undefined;
        if (ownerPid) {
          const h = Number(OpenProcess(0x1000, 0, ownerPid));
          if (h) {
            try {
              const nameBuf = new Uint16Array(260);
              const sz = new Uint32Array([260]);
              if (QueryFullProcessImageNameW(h, 0, nameBuf, sz)) {
                ownerProcessName = path.basename(Buffer.from(nameBuf.buffer, 0, sz[0] * 2).toString('utf16le'));
              }
            } finally {
              CloseHandle(h);
            }
          }
        }
        return { ownerHwnd, ownerPid, ownerProcessName };
      },
      snapshotClipboard: (maxFormats, maxTotalBytes): ClipboardSnapshotResult => {
        const locked = withClipboardLock(() => {
          const seq = Number(GetClipboardSequenceNumber()) || 0;
          if (seq === 0) return { ok: false, empty: false, seq: 0, items: [], reason: 'seq_zero' };
          const fmtCount = Number(CountClipboardFormats());
          if (fmtCount === 0) return { ok: true, empty: true, seq, items: [] };
          if (fmtCount < 0 || fmtCount > maxFormats) {
            return { ok: false, empty: false, seq, items: [], reason: 'format_count_limit' };
          }
          const items: ClipboardFormatItem[] = [];
          let totalBytes = 0;
          let fmt = Number(EnumClipboardFormats(0));
          while (fmt !== 0) {
            if (items.length >= maxFormats) {
              return { ok: false, empty: false, seq, items: [], reason: 'format_count_limit' };
            }
            if (isHGlobalRestorableFormat(fmt)) {
              const hData = Number(GetClipboardData(fmt));
              if (!hData) return { ok: false, empty: false, seq, items: [], reason: `unreadable_${fmt}` };
              const bytes = readHGlobalBytes(hData, maxTotalBytes - totalBytes);
              if (!bytes) return { ok: false, empty: false, seq, items: [], reason: `size_or_lock_${fmt}` };
              totalBytes += bytes.length;
              items.push({ format: fmt, kind: 'hglobal', bytes });
            } else if (fmt === CF_BITMAP && IsClipboardFormatAvailable(8)) {
              // CF_BITMAP 与 CF_DIB 共存时，Windows 会自动从 CF_DIB 合成 CF_BITMAP；若单独存在则拒绝。
              items.push({ format: fmt, kind: 'bitmap', bytes: Buffer.alloc(0) });
            } else {
              return { ok: false, empty: false, seq, items: [], reason: `unrestorable_format_${fmt}` };
            }
            fmt = Number(EnumClipboardFormats(fmt));
          }
          if (GetLastError() !== 0) {
            return { ok: false, empty: false, seq, items: [], reason: 'enum_error' };
          }
          if (items.length !== fmtCount) {
            return { ok: false, empty: false, seq, items: [], reason: 'count_mismatch' };
          }
          if ((Number(GetClipboardSequenceNumber()) || 0) !== seq) {
            return { ok: false, empty: false, seq, items: [], reason: 'seq_changed_mid_snapshot' };
          }
          return { ok: true, empty: false, seq, items };
        });
        if (!locked.locked) return { ok: false, empty: false, seq: 0, items: [], reason: 'clipboard_busy' };
        return locked.value;
      },
      sendCtrlC: () => {
        // x64 INPUT struct = 40 bytes: type@0 (uint32), wVk@8 (uint16), wScan@10 (uint16), dwFlags@12 (uint32)
        const buf = Buffer.alloc(40 * 4);
        const events = [
          { vk: VK_CONTROL, flags: 0 },
          { vk: VK_C, flags: 0 },
          { vk: VK_C, flags: KEYEVENTF_KEYUP },
          { vk: VK_CONTROL, flags: KEYEVENTF_KEYUP },
        ];
        events.forEach((ev, idx) => {
          const base = idx * 40;
          buf.writeUInt32LE(INPUT_KEYBOARD, base);
          buf.writeUInt16LE(ev.vk, base + 8);
          buf.writeUInt16LE(0, base + 10);
          buf.writeUInt32LE(ev.flags, base + 12);
        });
        const sent = Number(SendInput(4, new Uint8Array(buf.buffer, buf.byteOffset, buf.byteLength), 40));
        return sent === 4;
      },
      readNewClipboardText: (expectedSeq, maxChars): ClipboardReadTextResult => {
        const locked = withClipboardLock(() => {
          const curSeq = Number(GetClipboardSequenceNumber()) || 0;
          if (curSeq !== expectedSeq) {
            return { ok: false, seq: curSeq, hasFiles: false, hasText: false, text: '', reason: 'seq_changed' };
          }
          const hasFiles = Boolean(IsClipboardFormatAvailable(CF_HDROP));
          const hasText = Boolean(IsClipboardFormatAvailable(CF_UNICODETEXT));
          if (hasFiles || !hasText) {
            return { ok: true, seq: curSeq, hasFiles, hasText, text: '' };
          }
          const hData = Number(GetClipboardData(CF_UNICODETEXT));
          if (!hData) {
            return { ok: false, seq: curSeq, hasFiles: false, hasText: true, text: '', reason: 'unreadable_text' };
          }
          const bytes = readHGlobalBytes(hData, Math.max(4096, (maxChars + 64) * 2));
          if (!bytes) {
            return { ok: false, seq: curSeq, hasFiles: false, hasText: true, text: '', reason: 'text_too_large' };
          }
          const rawStr = bytes.toString('utf16le');
          const nul = rawStr.indexOf('\u0000');
          const text = nul >= 0 ? rawStr.slice(0, nul) : rawStr;
          return { ok: true, seq: curSeq, hasFiles: false, hasText: true, text };
        });
        if (!locked.locked) {
          return { ok: false, seq: 0, hasFiles: false, hasText: false, text: '', reason: 'clipboard_busy' };
        }
        return locked.value;
      },
      restoreClipboard: (expectedSeq, snapshot): ClipboardRestoreResult => {
        // 预先在锁外准备好所有待写入内存块，避免持锁期间分配失败。
        const hglobalItems = snapshot.items.filter((it) => it.kind === 'hglobal');
        const prepared: Array<{ format: number; handle: number; bytes: Buffer }> = [];
        for (const it of hglobalItems) {
          const handle = allocHGlobalFromBytes(it.bytes);
          if (!handle) {
            for (const p of prepared) GlobalFree(p.handle);
            return {
              ok: false,
              restoredCount: 0,
              expectedCount: snapshot.items.length,
              verified: false,
              reason: 'alloc_failed',
            };
          }
          prepared.push({ format: it.format, handle, bytes: it.bytes });
        }

        const locked = withClipboardLock(() => {
          const curSeq = Number(GetClipboardSequenceNumber()) || 0;
          if (curSeq !== expectedSeq) {
            for (const p of prepared) GlobalFree(p.handle);
            return {
              ok: true,
              skippedUserChanged: true,
              restoredCount: 0,
              expectedCount: snapshot.items.length,
              verified: true,
              reason: 'user_copied_new',
            };
          }
          if (!EmptyClipboard()) {
            for (const p of prepared) GlobalFree(p.handle);
            return {
              ok: false,
              restoredCount: 0,
              expectedCount: snapshot.items.length,
              verified: false,
              reason: 'empty_failed',
            };
          }
          if (snapshot.empty) {
            const cnt = Number(CountClipboardFormats());
            return {
              ok: cnt === 0,
              restoredCount: 0,
              expectedCount: 0,
              verified: cnt === 0,
              reason: cnt === 0 ? undefined : 'not_empty_after_clear',
            };
          }

          let written = 0;
          for (let i = 0; i < prepared.length; i++) {
            const p = prepared[i]!;
            const setOk = Number(SetClipboardData(p.format, p.handle));
            if (!setOk) {
              // 未交给系统的句柄必须释放
              for (let j = i; j < prepared.length; j++) GlobalFree(prepared[j]!.handle);
              return {
                ok: false,
                restoredCount: written,
                expectedCount: snapshot.items.length,
                verified: false,
                reason: `set_failed_${p.format}`,
              };
            }
            written += 1;
          }

          // 锁内逐项核验还原等价性
          let verified = true;
          for (const p of prepared) {
            const hCheck = Number(GetClipboardData(p.format));
            const readBack = hCheck ? readHGlobalBytes(hCheck, p.bytes.length + 64) : null;
            if (!readBack || !readBack.subarray(0, p.bytes.length).equals(p.bytes)) {
              verified = false;
              break;
            }
          }
          if (verified && snapshot.items.some((it) => it.kind === 'bitmap')) {
            if (!IsClipboardFormatAvailable(CF_BITMAP)) {
              // 兜底核验：确保位图可用
              verified = false;
            }
          }
          const finalCount = Number(CountClipboardFormats());
          if (finalCount < snapshot.items.length) verified = false;

          return {
            ok: verified,
            restoredCount: written,
            expectedCount: snapshot.items.length,
            verified,
            reason: verified ? undefined : 'verify_mismatch',
          };
        });

        if (!locked.locked) {
          for (const p of prepared) GlobalFree(p.handle);
          return {
            ok: false,
            restoredCount: 0,
            expectedCount: snapshot.items.length,
            verified: false,
            reason: 'clipboard_busy',
          };
        }
        return locked.value;
      },
      selfTestMemoryRoundTrip: (bytes: Buffer): Buffer | null => {
        const h = allocHGlobalFromBytes(bytes);
        if (!h) return null;
        try {
          return readHGlobalBytes(h, bytes.length + 64);
        } finally {
          GlobalFree(h);
        }
      },
      dispose: () => {
        watchRecording = false;
        if (ownHwnd) {
          if (listening) {
            RemoveClipboardFormatListener(ownHwnd);
            listening = false;
          }
          if (prevWndProc) {
            SetWindowLongPtrW(ownHwnd, GWLP_WNDPROC, prevWndProc);
            prevWndProc = null;
          }
          DestroyWindow(ownHwnd);
          ownHwnd = 0;
        }
        if (wndProcCb) {
          try {
            koffi.unregister(wndProcCb);
          } catch {
            // ignore
          }
          wndProcCb = null;
        }
        void CopyImage;
        void DeleteObject;
      },
    };
  } catch {
    return null;
  }
}

export function getDefaultClipboardBackend(): ClipboardFallbackBackend | null {
  if (cachedWin32Backend !== undefined) return cachedWin32Backend;
  cachedWin32Backend = createWin32ClipboardFallbackBackend();
  return cachedWin32Backend;
}

export function disposeClipboardFallbackBackend(): void {
  if (cachedWin32Backend) {
    cachedWin32Backend.dispose?.();
  }
  cachedWin32Backend = undefined;
}
