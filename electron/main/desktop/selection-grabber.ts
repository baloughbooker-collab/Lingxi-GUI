import { getDefaultWindowOcrBackend, MAX_OCR_RENDER_DIM, MAX_OCR_WINDOW_DIM, type ReadOnlyWindowOcrBackend } from './window-ocr';
import { isPrivateSelection } from './selection-privacy';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import fs from 'node:fs/promises';
import path from 'node:path';
import { createInterface } from 'node:readline';
import {
  formatSelectionContext,
  isPasswordField,
  isPasswordManager,
  isSensitiveFilePath,
  isTerminalWindow,
  MAX_SELECTION_TEXT_CHARS,
  type SelectionReason,
  type SelectionResult,
} from './selection-types';
import {
  disposeClipboardFallbackBackend,
  runControlledClipboardFallback,
  type ClipboardFallbackBackend,
  type ControlledFallbackOptions,
  type FallbackProbeContext,
  type ForegroundCheckResult,
} from './clipboard-fallback';

export {
  formatSelectionContext,
  isPasswordField,
  isPasswordManager,
  isSensitiveFilePath,
  isTerminalWindow,
  MAX_SELECTION_TEXT_CHARS,
  type SelectionReason,
  type SelectionResult,
};

export interface ProbePayload {
  kind: 'none' | 'text' | 'files';
  reason: SelectionReason;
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
  uiaVerifiedUnsupported?: boolean;
  text?: string;
  truncated?: boolean;
  files?: string[];
  totalCount?: number;
  anchors?: Array<{ hwnd: number; pid: number; editable: boolean; hasSelection: boolean }>;
}

export interface ReadOnlySelectionBackend {
  query(options: { maxChars: number; maxFiles: number; signal?: AbortSignal; timeoutMs: number }): Promise<ProbePayload>;
  queryFocusIdentity?(options: { signal?: AbortSignal; timeoutMs: number }): Promise<ForegroundCheckResult | null>;
  warm?(): void;
  dispose?(): void;
}

export interface GrabOptions {
  drag?: import('./selection-drag').Drag;
  /** 候选参数：单次只读探测硬超时（毫秒），需实机按主力宿主 P95 定标。 */
  timeoutMs?: number;
  maxTextChars?: number;
  maxFiles?: number;
  signal?: AbortSignal;
  now?: () => number;
  log?: (msg: string) => void;
  filterFiles?: (paths: string[]) => Promise<{ safePaths: string[]; skippedSensitive: number }>;
  /** CO-030 P1：受控剪贴板回退与直接读取用户 Ctrl+C 剪贴板文本开关。 */
  allowClipboardFallback?: boolean;
  /** 直接读取系统剪贴板文本（用于用户已手动 Ctrl+C 或切到灵犀窗口后的兜底读取）。 */
  readClipboardText?: () => string;
  /** 是否允许重读已经消费过的旧剪贴板（默认 false，防止复读上一轮旧剪贴板）。 */
  allowStaleClipboard?: boolean;
  /** 仅预抓缓存，不把用户刚按的新 Ctrl+C 标记为已消费，留给同轮正式工具读取。 */
  prefetch?: boolean;
  /** Explicitly probe a verified WorkBuddy document without granting clipboard access. */
  allowDocumentHighlight?: boolean;
  documentBackend?: ReadOnlyWindowOcrBackend;
  clipboardFallbackBackend?: ClipboardFallbackBackend | null;
  clipboardFallbackOptions?: Omit<ControlledFallbackOptions, 'signal' | 'maxTextChars' | 'backend' | 'now'>;
  clipboardFallbackRunner?: (probe: FallbackProbeContext, options: ControlledFallbackOptions) => Promise<SelectionResult>;
}

const DEFAULT_TIMEOUT_MS = 500;
const DEFAULT_MAX_FILES = 20;
const SELF_TITLE_RE = /Lingxi AGI（灵犀）/;

const defaultNow = () => performance.now();

/**
 * 纯只读 Windows 探针脚本（STA 常驻标准输入/输出 JSON 行模式）：
 * - 零剪贴板操作、零按键注入、零鼠标钩子、零后台轮询；
 * - 通道 1：资源管理器 / 桌面 Shell 视图 SelectedItems 只读文件列表；
 * - 通道 2：Windows UI Automation TextPattern.GetSelection() 只读选区文本，
 *   严格执行“可编辑控件空选区绝不向上捞取”“只读正文有界 6 层查找”“同控件内二次一致复核”。
 */
const READONLY_PROBE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient, UIAutomationTypes
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
namespace LxSel {
  public static class Win32 {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int maxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hWnd, StringBuilder text, int maxCount);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
  }
  [ComImport, Guid("30cbe57d-d9d0-452a-ab13-7ac5ac4825ee"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IUi3 {
    void Compare(); void CompareIds(); void Root(); IUiEl3 ElementFromHandle(IntPtr h); void Point(); IUiEl3 Focus();
    void r(); void h(); void p(); void f(); void tw(); void cw(); void co(); void raw(); void rc(); void cc(); void cn(); void cr();
    [return: MarshalAs(UnmanagedType.IUnknown)] object TrueCondition(); void FalseCondition(); [return: MarshalAs(UnmanagedType.IUnknown)] object Property(int id, [MarshalAs(UnmanagedType.Struct)] object value);
  }
  [ComImport, Guid("d22108aa-8ac5-49a5-837b-37bbb3d7591e"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IUiEl3 {
    void SetFocus(); void RuntimeId(); void FindFirst(); IUiArr3 FindAll(int s, [MarshalAs(UnmanagedType.IUnknown)] object c); void j(); void k(); void l();
    [return: MarshalAs(UnmanagedType.Struct)] object Val(int id);
    void _v8(); void _v9(); void _v10(); void _v11(); void _v12();
    [return: MarshalAs(UnmanagedType.IUnknown)] object GetCurrentPattern(int patternId);
  }
  [ComImport, Guid("14314595-b4bc-4055-95f2-58f2e42c9855"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IUiArr3 { int Length(); IUiEl3 Get(int i); }
  [ComImport, Guid("32eba289-3583-42c9-9c59-3b6d9a1e9b6a"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IUiTextPat3 {
    void _1(); void _2();
    [return: MarshalAs(UnmanagedType.Interface)] IUiTextRangeArr3 GetSelection();
  }
  [ComImport, Guid("ce4ae76a-e717-4c98-81ea-47371d028eb6"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IUiTextRangeArr3 { int get_Length(); [return: MarshalAs(UnmanagedType.Interface)] IUiTextRange3 GetElement(int index); }
  [ComImport, Guid("a543cc6a-f4ae-494b-8239-c814481187a8"), InterfaceType(ComInterfaceType.InterfaceIsIUnknown)]
  public interface IUiTextRange3 {
    void _1(); void _2(); void _3(); void _4(); void _5(); void _6(); void _7(); void _8(); void _9();
    [return: MarshalAs(UnmanagedType.BStr)] string GetText(int maxLength);
  }
  public static class Uia3Text {
    static IUi3 u;
    public static string Read(IntPtr hwnd, int pid, int maxChars) {
      if (hwnd == IntPtr.Zero || pid <= 0 || maxChars <= 0) return null;
      try {
        if (u == null) u = (IUi3)Activator.CreateInstance(Type.GetTypeFromCLSID(new Guid("ff48dba4-60ef-4201-aa87-54103eef594e")));
        var root = u.ElementFromHandle(hwnd);
        if (root == null) return null;
        var docs = root.FindAll(4, u.Property(30003, 50030));
        if (docs == null) return null;
        string found = null;
        int limit = maxChars + 1;
        for (int i = 0; i < docs.Length(); i++) {
          var d = docs.Get(i);
          if (d == null) continue;
          var dName = d.Val(30005) as string;
          if (dName != null && dName.EndsWith(".docx", StringComparison.OrdinalIgnoreCase)) continue;
          if ((int)d.Val(30002) != pid || (bool)d.Val(30022) || (bool)d.Val(30019)) continue;
          if (!(bool)d.Val(30040)) continue;
          var tp = d.GetCurrentPattern(10014) as IUiTextPat3;
          if (tp == null) continue;
          var arr = tp.GetSelection();
          if (arr == null || arr.get_Length() <= 0) continue;
          var sb = new StringBuilder();
          for (int k = 0; k < arr.get_Length(); k++) {
            int rem = limit - sb.Length;
            if (rem <= 0) break;
            var part = arr.GetElement(k).GetText(rem);
            if (!string.IsNullOrEmpty(part)) sb.Append(part);
          }
          var txt = sb.ToString();
          if (string.IsNullOrWhiteSpace(txt)) continue;
          if (found != null) return null;
          found = txt;
        }
        return found;
      } catch { return null; }
    }
  }
}
'@

$shell = New-Object -ComObject Shell.Application
$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$tpPat = [System.Windows.Automation.TextPattern]::Pattern
$valPat = [System.Windows.Automation.ValuePattern]::Pattern

function Get-FgInfo {
  $hwnd = [LxSel.Win32]::GetForegroundWindow()
  $h = $hwnd.ToInt64()
  if ($h -eq 0) { return $null }
  $tb = New-Object System.Text.StringBuilder 512
  [void][LxSel.Win32]::GetWindowTextW($hwnd, $tb, $tb.Capacity)
  $cb = New-Object System.Text.StringBuilder 256
  [void][LxSel.Win32]::GetClassNameW($hwnd, $cb, $cb.Capacity)
  [uint32]$pidVal = 0
  [void][LxSel.Win32]::GetWindowThreadProcessId($hwnd, [ref]$pidVal)
  $procName = ''
  if ($pidVal -gt 0) {
    try {
      $p = [System.Diagnostics.Process]::GetProcessById([int]$pidVal)
      $procName = $p.ProcessName + '.exe'
    } catch {}
  }
  return @{
    hwnd = $h
    pid = [int]$pidVal
    title = $tb.ToString().Trim()
    cls = $cb.ToString().Trim()
    proc = $procName
  }
}

function Get-RuntimeKey($el) {
  try {
    $rid = $el.GetRuntimeId()
    if ($rid -and $rid.Length -gt 0) { return ($rid -join '.') }
  } catch {}
  return ''
}

function Read-TextSelection($tp, [int]$maxChars) {
  $ranges = $tp.GetSelection()
  if (-not $ranges -or $ranges.Length -eq 0) { return @{ empty = $true; text = ''; truncated = $false } }
  $sb = New-Object System.Text.StringBuilder
  $limit = $maxChars + 1
  foreach ($r in $ranges) {
    $rem = $limit - $sb.Length
    if ($rem -le 0) { break }
    $part = $r.GetText($rem)
    if ($part) { [void]$sb.Append($part) }
  }
  $all = $sb.ToString()
  if ([string]::IsNullOrWhiteSpace($all)) { return @{ empty = $true; text = ''; truncated = $false } }
  $trunc = $all.Length -gt $maxChars
  if ($trunc) { $all = $all.Substring(0, $maxChars) }
  return @{ empty = $false; text = $all; truncated = $trunc }
}

function Is-EditableControl($el) {
  $ct = $el.Current.ControlType.ProgrammaticName
  if ($ct -eq 'ControlType.Edit' -or $ct -eq 'ControlType.ComboBox') { return $true }
  $vpObj = $null
  if ($el.TryGetCurrentPattern($valPat, [ref]$vpObj)) {
    try {
      if (-not $vpObj.Current.IsReadOnly) { return $true }
    } catch {}
  }
  return $false
}

function Handle-Query($req) {
  if ($req.action -eq 'focus_check') {
    $fg = Get-FgInfo
    if ($null -eq $fg) { return @{ id = $req.id; kind = 'none'; reason = 'no_window'; hwnd = 0; pid = 0; windowTitle = ''; processName = '' } }
    try {
      $focused = [System.Windows.Automation.AutomationElement]::FocusedElement
      if ($null -eq $focused) { return @{ id = $req.id; kind = 'none'; reason = 'no_focus'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc } }
      $fpid = [int]$focused.Current.ProcessId
      if ($fpid -le 0 -or $fpid -ne $fg.pid) { return @{ id = $req.id; kind = 'none'; reason = 'cross_process'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc } }
      if ([bool]$focused.Current.IsPassword) { return @{ id = $req.id; kind = 'none'; reason = 'password_field'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc; isPassword = $true } }
      return @{ id = $req.id; kind = 'none'; reason = 'ok'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc; runtimeId = (Get-RuntimeKey $focused); automationId = [string]$focused.Current.AutomationId }
    } catch {
      return @{ id = $req.id; kind = 'none'; reason = 'uia_error'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc }
    }
  }
  if ($req.action -eq 'selection_anchor') {
    $hits = New-Object System.Collections.Generic.List[object]
    $maxC = if ($req.maxChars) { [int]$req.maxChars } else { 200 }
    foreach ($cand in @($req.candidates)) {
      $ch = [int64]$cand.hwnd
      $cp = [int]$cand.pid
      if ($ch -le 0 -or $cp -le 0) { continue }
      try {
        $el = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$ch)
        if ($null -eq $el) { continue }
        $hasSel = $false
        $editable = $false
        $editCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)
        $docCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Document)
        $orCond = New-Object System.Windows.Automation.OrCondition($editCond, $docCond)
        $nodes = $el.FindAll([System.Windows.Automation.TreeScope]::Descendants, $orCond)
        foreach ($n in $nodes) {
          if ($null -eq $n) { continue }
          try { if ([bool]$n.Current.IsPassword) { continue } } catch {}
          $tpO = $null
          if ($n.TryGetCurrentPattern($tpPat, [ref]$tpO)) {
            $sel = Read-TextSelection $tpO $maxC
            if (-not $sel.empty) {
              $hasSel = $true
              $editable = (Is-EditableControl $n) -or ($n.Current.ControlType.ProgrammaticName -eq 'ControlType.Edit')
              if (-not $editable) {
                $vpO = $null
                if ($n.TryGetCurrentPattern($valPat, [ref]$vpO)) {
                  try { if (-not $vpO.Current.IsReadOnly) { $editable = $true } } catch {}
                }
              }
              if ($editable) { break }
            }
          }
        }
        if (-not $hasSel) {
          $u3 = [LxSel.Uia3Text]::Read([IntPtr]$ch, $cp, $maxC)
          if (-not [string]::IsNullOrWhiteSpace($u3)) {
            $hasSel = $true
            $editable = $true
          }
        }
        if ($hasSel) {
          $hits.Add(@{ hwnd = $ch; pid = $cp; editable = $editable; hasSelection = $true })
        }
      } catch {}
    }
    return @{ id = $req.id; kind = 'none'; reason = 'ok'; windowTitle = ''; processName = ''; anchors = @($hits) }
  }
  if ($req.action -eq 'read_window_text') {
    $th = [int64]$req.hwnd
    $tp = [int]$req.pid
    $maxC = if ($req.maxChars) { [int]$req.maxChars } else { 4000 }
    if ($th -le 0 -or $tp -le 0) {
      return @{ id = $req.id; kind = 'none'; reason = 'no_window'; windowTitle = ''; processName = '' }
    }
    try {
      $el = [System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]$th)
      if ($null -eq $el) { return @{ id = $req.id; kind = 'none'; reason = 'no_window'; windowTitle = ''; processName = '' } }
      $editCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Edit)
      $docCond = New-Object System.Windows.Automation.PropertyCondition([System.Windows.Automation.AutomationElement]::ControlTypeProperty, [System.Windows.Automation.ControlType]::Document)
      $orCond = New-Object System.Windows.Automation.OrCondition($editCond, $docCond)
      $nodes = $el.FindAll([System.Windows.Automation.TreeScope]::Descendants, $orCond)
      foreach ($n in $nodes) {
        if ($null -eq $n) { continue }
        try { if ([bool]$n.Current.IsPassword) { continue } } catch {}
        $vpO = $null
        if ($n.TryGetCurrentPattern($valPat, [ref]$vpO)) {
          try {
            $v = [string]$vpO.Current.Value
            if ($v) {
              if ($v.Length -gt $maxC) { $v = $v.Substring(0, $maxC) }
              return @{ id = $req.id; kind = 'text'; reason = 'ok'; windowTitle = ''; processName = ''; text = $v }
            }
          } catch {}
        }
        $tpO = $null
        if ($n.TryGetCurrentPattern($tpPat, [ref]$tpO)) {
          try {
            $dr = $tpO.DocumentRange.GetText($maxC)
            if ($dr) { return @{ id = $req.id; kind = 'text'; reason = 'ok'; windowTitle = ''; processName = ''; text = $dr } }
          } catch {}
        }
      }
      return @{ id = $req.id; kind = 'none'; reason = 'uia_unsupported'; windowTitle = ''; processName = '' }
    } catch {
      return @{ id = $req.id; kind = 'none'; reason = 'uia_error'; windowTitle = ''; processName = '' }
    }
  }
  $maxChars = if ($req.maxChars) { [int]$req.maxChars } else { 8000 }
  $maxFiles = if ($req.maxFiles) { [int]$req.maxFiles } else { 20 }
  $selfPid = if ($req.selfPid) { [int]$req.selfPid } else { 0 }

  $fg = Get-FgInfo
  if ($null -eq $fg) {
    return @{ id = $req.id; kind = 'none'; reason = 'no_window'; windowTitle = ''; processName = '' }
  }
  if ($fg.pid -eq $selfPid -and $selfPid -gt 0) {
    return @{ id = $req.id; kind = 'none'; reason = 'self_window'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc }
  }
  if (-not $fg.proc -and -not $fg.title) {
    return @{ id = $req.id; kind = 'none'; reason = 'unknown_window'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = ''; processName = '' }
  }

  # 通道 1：资源管理器或桌面 Shell 视图只读选区（兼容桌面聚焦/任务栏回落）
  if ($fg.cls -eq 'CabinetWClass' -or $fg.cls -eq 'Progman' -or $fg.cls -eq 'WorkerW' -or $fg.proc -ieq 'explorer.exe') {
    try {
      $view = $null
      if ($fg.cls -eq 'CabinetWClass') {
        $views = @($shell.Windows() | Where-Object { try { [int64]$_.HWND -eq $fg.hwnd } catch { $false } })
        if ($views.Count -eq 1) { $view = $views[0] }
      } else {
        $swHwnd = 0
        $view = $shell.Windows().FindWindowSW(0, 0, 8, [ref]$swHwnd, 1)
      }
      if ($null -eq $view) {
        return @{ id = $req.id; kind = 'none'; reason = 'shell_view_unsupported'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc }
      }
      $items = $view.Document.SelectedItems()
      $count = [int]$items.Count
      $fgAfter = Get-FgInfo
      if ($null -eq $fgAfter -or $fgAfter.hwnd -ne $fg.hwnd) {
        return @{ id = $req.id; kind = 'none'; reason = 'focus_changed'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc }
      }
      if ($count -le 0) {
        return @{ id = $req.id; kind = 'none'; reason = 'no_selection'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc }
      }
      $paths = New-Object System.Collections.Generic.List[string]
      $cap = [Math]::Min($count, $maxFiles)
      for ($i = 0; $i -lt $cap; $i++) {
        $it = $items.Item($i)
        if ($it -and $it.IsFileSystem -and $it.Path) {
          $paths.Add([string]$it.Path)
        }
      }
      if ($paths.Count -eq 0) {
        return @{ id = $req.id; kind = 'none'; reason = 'no_selection'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc }
      }
      return @{ id = $req.id; kind = 'files'; reason = 'ok'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc; files = @($paths); totalCount = $count; truncated = ($count -gt $cap -or $paths.Count -lt $count) }
    } catch {
      return @{ id = $req.id; kind = 'none'; reason = 'shell_view_unsupported'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc }
    }
  }

  # 通道 2：Windows UIA TextPattern 只读选区（零剪贴板、零 ValuePattern 回退）
  try {
    $focused = [System.Windows.Automation.AutomationElement]::FocusedElement
    if ($null -eq $focused) {
      return @{ id = $req.id; kind = 'none'; reason = 'no_focus'; hwnd = $fg.hwnd; pid = $fg.pid; windowClass = $fg.cls; windowTitle = $fg.title; processName = $fg.proc }
    }
    $focusedPid = [int]$focused.Current.ProcessId
    if ($focusedPid -le 0 -or $focusedPid -ne $fg.pid) {
      return @{ id = $req.id; kind = 'none'; reason = 'cross_process'; hwnd = $fg.hwnd; pid = $fg.pid; windowClass = $fg.cls; windowTitle = $fg.title; processName = $fg.proc }
    }
    $ctName = $focused.Current.ControlType.ProgrammaticName
    $ctrlName = [string]$focused.Current.Name
    $autoId = [string]$focused.Current.AutomationId
    $ctrlCls = [string]$focused.Current.ClassName
    $isPwd = [bool]$focused.Current.IsPassword
    if ($isPwd) {
      return @{ id = $req.id; kind = 'none'; reason = 'password_field'; hwnd = $fg.hwnd; pid = $fg.pid; windowClass = $fg.cls; windowTitle = $fg.title; processName = $fg.proc; isPassword = $true; controlType = $ctName; controlName = '' }
    }
    $ridBefore = Get-RuntimeKey $focused
    $editable = Is-EditableControl $focused
    $tpObj = $null
    $found = $false

    if ($editable) {
      # 可编辑控件截断规则：只查焦点控件自身，空选区绝不向上捞取文档残留高亮
      $found = $focused.TryGetCurrentPattern($tpPat, [ref]$tpObj)
      if (-not $found) {
        return @{ id = $req.id; kind = 'none'; reason = 'uia_unsupported'; uiaVerifiedUnsupported = $true; hwnd = $fg.hwnd; pid = $fg.pid; windowClass = $fg.cls; windowTitle = $fg.title; processName = $fg.proc; isPassword = $false; controlType = $ctName; controlName = $ctrlName; automationId = $autoId; className = $ctrlCls; runtimeId = $ridBefore; editable = $true }
      }
    } else {
      # 只读正文有界向上查找（最多 6 层，限同进程且不进入工具栏/菜单栏）
      $cur = $focused
      for ($depth = 0; $depth -le 6 -and $null -ne $cur; $depth++) {
        if ($cur.Current.ProcessId -ne $fg.pid) { break }
        $curType = $cur.Current.ControlType.ProgrammaticName
        if ($depth -gt 0 -and ($curType -eq 'ControlType.ToolBar' -or $curType -eq 'ControlType.MenuBar' -or $curType -eq 'ControlType.TitleBar')) { break }
        if ($cur.TryGetCurrentPattern($tpPat, [ref]$tpObj)) {
          $found = $true
          break
        }
        try { $cur = $walker.GetParent($cur) } catch { $cur = $null }
      }
      if (-not $found) {
        $u3First = if ($ctName -ne 'ControlType.Document') { [LxSel.Uia3Text]::Read([IntPtr]$fg.hwnd, $fg.pid, $maxChars) } else { $null }
        if (-not [string]::IsNullOrWhiteSpace($u3First)) {
          $fgAfter = Get-FgInfo
          if ($null -eq $fgAfter -or $fgAfter.hwnd -ne $fg.hwnd) {
            return @{ id = $req.id; kind = 'none'; reason = 'focus_changed'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc }
          }
          $u3Second = [LxSel.Uia3Text]::Read([IntPtr]$fg.hwnd, $fg.pid, $maxChars)
          if ($u3Second -ne $u3First) {
            return @{ id = $req.id; kind = 'none'; reason = 'selection_changed'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc }
          }
          $u3Trunc = $u3First.Length -gt $maxChars
          $u3Text = if ($u3Trunc) { $u3First.Substring(0, $maxChars) } else { $u3First }
          return @{
            id = $req.id
            kind = 'text'
            reason = 'ok'
            hwnd = $fg.hwnd
            pid = $fg.pid
            windowTitle = $fg.title
            processName = $fg.proc
            isPassword = $false
            controlType = $ctName
            controlName = $ctrlName
            text = $u3Text
            truncated = $u3Trunc
          }
        }
        return @{ id = $req.id; kind = 'none'; reason = 'uia_unsupported'; uiaVerifiedUnsupported = $true; hwnd = $fg.hwnd; pid = $fg.pid; windowClass = $fg.cls; windowTitle = $fg.title; processName = $fg.proc; isPassword = $false; controlType = $ctName; controlName = $ctrlName; automationId = $autoId; className = $ctrlCls; runtimeId = $ridBefore; editable = $false }
      }
    }

    $first = Read-TextSelection $tpObj $maxChars
    if ($first.empty) {
      return @{ id = $req.id; kind = 'none'; reason = 'no_selection'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc; isPassword = $false; controlType = $ctName; controlName = $ctrlName; editable = $editable; runtimeId = $ridBefore }
    }

    # AG17-R4 同控件防串读二次一致核验：复核前台 HWND、焦点 RuntimeId 及选区文本均未变化
    $fgAfter = Get-FgInfo
    $focusedAfter = [System.Windows.Automation.AutomationElement]::FocusedElement
    $ridAfter = if ($null -ne $focusedAfter) { Get-RuntimeKey $focusedAfter } else { '' }
    if ($null -eq $fgAfter -or $fgAfter.hwnd -ne $fg.hwnd -or ($ridBefore -and $ridAfter -and $ridAfter -ne $ridBefore)) {
      return @{ id = $req.id; kind = 'none'; reason = 'focus_changed'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc }
    }
    $second = Read-TextSelection $tpObj $maxChars
    if ($second.empty -or $second.text -ne $first.text) {
      return @{ id = $req.id; kind = 'none'; reason = 'selection_changed'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc }
    }

    return @{
      id = $req.id
      kind = 'text'
      reason = 'ok'
      hwnd = $fg.hwnd
      pid = $fg.pid
      windowTitle = $fg.title
      processName = $fg.proc
      isPassword = $false
      controlType = $ctName
      controlName = $ctrlName
      text = $first.text
      truncated = $first.truncated
    }
  } catch {
    return @{ id = $req.id; kind = 'none'; reason = 'uia_error'; hwnd = $fg.hwnd; pid = $fg.pid; windowClass = $fg.cls; windowTitle = $fg.title; processName = $fg.proc }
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
    $res = Handle-Query $req
  } catch {
    $res = @{ id = 0; kind = 'none'; reason = 'error'; windowTitle = ''; processName = '' }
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

class Win32ReadOnlyProbe implements ReadOnlySelectionBackend {
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: ReturnType<typeof createInterface> | null = null;
  private readyPromise: Promise<void> | null = null;
  private rejectBoot: ((err: Error) => void) | null = null;
  private bootTimer: ReturnType<typeof setTimeout> | null = null;
  private lastBootError = '';
  private serial = 0;
  private pending = new Map<number, (payload: ProbePayload) => void>();

  private detach(child: ChildProcessWithoutNullStreams, reason = 'probe_exited'): void {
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
      resolve({ kind: 'none', reason: 'error', windowTitle: '', processName: '' });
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
    const child = spawn(ps, ['-NoProfile', '-NonInteractive', '-STA', '-Command', READONLY_PROBE_SCRIPT], {
      stdio: 'pipe',
      windowsHide: true,
    });
    this.child = child;
    this.lastBootError = '';
    child.stderr.setEncoding('utf8');
    child.stderr.on('data', (chunk: string) => {
      if (this.lastBootError.length < 240) {
        this.lastBootError += chunk.replace(/[\r\n]+/g, ' ').slice(0, 240 - this.lastBootError.length);
      }
    });
    child.once('exit', (code) => {
      const tag = this.lastBootError ? `probe_exit_${code ?? 'null'}_stderr` : `probe_exit_${code ?? 'null'}`;
      this.detach(child, tag);
    });
    child.on('error', () => this.detach(child, 'probe_spawn_error'));
    child.stdin.on('error', () => this.detach(child, 'probe_stdin_error'));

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
        this.detach(child, 'probe_boot_timeout');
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
              kind: msg.kind === 'text' || msg.kind === 'files' ? msg.kind : 'none',
              reason: (typeof msg.reason === 'string' ? msg.reason : 'error') as SelectionReason,
              hwnd: typeof msg.hwnd === 'number' ? msg.hwnd : undefined,
              pid: typeof msg.pid === 'number' ? msg.pid : undefined,
              windowClass: typeof msg.windowClass === 'string' ? msg.windowClass : '',
              windowTitle: typeof msg.windowTitle === 'string' ? msg.windowTitle : '',
              processName: typeof msg.processName === 'string' ? msg.processName : '',
              isPassword: msg.isPassword === true,
              controlType: typeof msg.controlType === 'string' ? msg.controlType : '',
              controlName: typeof msg.controlName === 'string' ? msg.controlName : '',
              automationId: typeof msg.automationId === 'string' ? msg.automationId : '',
              className: typeof msg.className === 'string' ? msg.className : '',
              runtimeId: typeof msg.runtimeId === 'string' ? msg.runtimeId : '',
              editable: msg.editable === true,
              uiaVerifiedUnsupported: msg.uiaVerifiedUnsupported === true,
              text: typeof msg.text === 'string' ? msg.text : '',
              truncated: msg.truncated === true,
              files: Array.isArray(msg.files) ? msg.files.map(String) : [],
              totalCount: typeof msg.totalCount === 'number' ? msg.totalCount : undefined,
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
    if (process.platform !== 'win32' || process.arch !== 'x64') return;
    void this.ensureStarted().catch(() => undefined);
  }

  dispose(): void {
    if (this.child) this.detach(this.child, 'probe_disposed');
  }

  async queryFocusIdentity(options: { signal?: AbortSignal; timeoutMs: number }): Promise<ForegroundCheckResult | null> {
    if (process.platform !== 'win32' || process.arch !== 'x64' || options.signal?.aborted) return null;
    if (!this.child || !this.child.stdin.writable || !this.readyPromise) return null;
    return new Promise<ForegroundCheckResult | null>((resolve) => {
      let done = false;
      let reqId: number | null = null;
      const finish = (val: ForegroundCheckResult | null) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        if (reqId !== null) this.pending.delete(reqId);
        resolve(val);
      };
      const onAbort = () => finish(null);
      const timer = setTimeout(() => finish(null), Math.max(20, options.timeoutMs));
      options.signal?.addEventListener('abort', onAbort, { once: true });
      const child = this.child;
      if (!child || !child.stdin.writable) {
        finish(null);
        return;
      }
      reqId = ++this.serial;
      this.pending.set(reqId, (payload) => {
        if (payload.reason !== 'ok' || !payload.hwnd || !payload.pid) {
          finish(null);
          return;
        }
        finish({
          hwnd: payload.hwnd,
          pid: payload.pid,
          runtimeId: payload.runtimeId || '',
          automationId: payload.automationId ?? '',
        });
      });
      try {
        child.stdin.write(JSON.stringify({ id: reqId, action: 'focus_check' }) + '\n');
      } catch {
        finish(null);
      }
    });
  }

  async query(options: { maxChars: number; maxFiles: number; signal?: AbortSignal; timeoutMs: number }): Promise<ProbePayload> {
    if (process.platform !== 'win32' || process.arch !== 'x64') {
      return { kind: 'none', reason: 'unsupported', windowTitle: '', processName: '' };
    }
    if (options.signal?.aborted) {
      return { kind: 'none', reason: 'timeout', windowTitle: '', processName: '' };
    }

    // 以调用开始为总截止时间：在启动期即安装超时与 AbortSignal 监听，绝不因冷启动拖延取消。
    return new Promise<ProbePayload>((resolve) => {
      let done = false;
      let reqId: number | null = null;
      let activeChild: ChildProcessWithoutNullStreams | null = null;

      const finish = (payload: ProbePayload, killStuck = false) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        if (reqId !== null) this.pending.delete(reqId);
        const target = activeChild ?? this.child;
        // 启动期不杀探针：冷启动要 1-3s，超时或取消时若请求尚未发出就 detach，
        // 会让 500ms 查询超时反复杀掉正在启动的进程，探针永远起不来。
        // 启动本身由 bootTimer(6000ms) 兜底。
        if (killStuck && reqId !== null && target && this.child === target) {
          this.detach(target, 'probe_aborted_or_timeout');
        }
        resolve(payload);
      };

      const onAbort = () => finish({ kind: 'none', reason: 'timeout', windowTitle: '', processName: '' }, true);
      const timer = setTimeout(
        () => finish({ kind: 'none', reason: 'timeout', windowTitle: '', processName: '' }, true),
        Math.max(20, options.timeoutMs),
      );
      options.signal?.addEventListener('abort', onAbort, { once: true });

      void this.ensureStarted()
        .then(() => {
          if (done) return;
          const child = this.child;
          activeChild = child;
          if (!child || !child.stdin.writable) {
            finish({ kind: 'none', reason: 'error', windowTitle: '', processName: '' }, false);
            return;
          }
          reqId = ++this.serial;
          this.pending.set(reqId, (payload) => finish(payload, false));
          try {
            child.stdin.write(
              JSON.stringify({ id: reqId, selfPid: process.pid, maxChars: options.maxChars, maxFiles: options.maxFiles }) + '\n',
            );
          } catch {
            finish({ kind: 'none', reason: 'error', windowTitle: '', processName: '' }, true);
          }
        })
        .catch(() => {
          finish({ kind: 'none', reason: 'error', windowTitle: '', processName: '' }, false);
        });
    });
  }

  queryRaw(payload: Record<string, unknown>, timeoutMs = 450): Promise<ProbePayload> {
    if (process.platform !== 'win32') {
      return Promise.resolve({ kind: 'none', reason: 'unsupported', windowTitle: '', processName: '' });
    }
    return new Promise<ProbePayload>((resolve) => {
      let done = false;
      let reqId: number | null = null;
      const finish = (res: ProbePayload) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        if (reqId !== null) this.pending.delete(reqId);
        resolve(res);
      };
      const timer = setTimeout(
        () => finish({ kind: 'none', reason: 'timeout', windowTitle: '', processName: '' }),
        Math.max(50, timeoutMs),
      );
      void this.ensureStarted()
        .then(() => {
          if (done) return;
          const child = this.child;
          if (!child || !child.stdin.writable) {
            finish({ kind: 'none', reason: 'error', windowTitle: '', processName: '' });
            return;
          }
          reqId = ++this.serial;
          this.pending.set(reqId, (res) => finish(res));
          try {
            child.stdin.write(JSON.stringify({ ...payload, id: reqId }) + '\n');
          } catch {
            finish({ kind: 'none', reason: 'error', windowTitle: '', processName: '' });
          }
        })
        .catch(() => finish({ kind: 'none', reason: 'error', windowTitle: '', processName: '' }));
    });
  }
}

async function defaultFilterFiles(paths: string[]): Promise<{ safePaths: string[]; skippedSensitive: number }> {
  const safePaths: string[] = [];
  let skippedSensitive = 0;
  for (const p of paths) {
    if (isSensitiveFilePath(p)) {
      skippedSensitive += 1;
      continue;
    }
    try {
      const meta = await fs.lstat(p);
      if (meta.isSymbolicLink()) {
        skippedSensitive += 1;
        continue;
      }
    } catch {
      skippedSensitive += 1;
      continue;
    }
    safePaths.push(p);
  }
  return { safePaths, skippedSensitive };
}

let sharedWin32Backend: Win32ReadOnlyProbe | null = null;
function getDefaultBackend(): ReadOnlySelectionBackend | null {
  if (process.platform !== 'win32' || process.arch !== 'x64') return null;
  if (!sharedWin32Backend) sharedWin32Backend = new Win32ReadOnlyProbe();
  return sharedWin32Backend;
}

export function warmSelectionProbe(): void {
  getDefaultBackend()?.warm?.();
}

export function disposeSelectionProbe(): void {
  sharedWin32Backend?.dispose?.();
  sharedWin32Backend = null;
  disposeClipboardFallbackBackend();
}

export function createSelectionGrabber(backendOverride?: ReadOnlySelectionBackend | null, defaults: GrabOptions = {}) {
  let busy = false;
  let seenClipboard: string | undefined;
  let consumedClipboard: string | undefined;

  return async function grabActiveSelection(overrides: GrabOptions = {}): Promise<SelectionResult> {
    const now = overrides.now ?? defaults.now ?? defaultNow;
    const timeoutMs = overrides.timeoutMs ?? defaults.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    const maxTextChars = overrides.maxTextChars ?? defaults.maxTextChars ?? MAX_SELECTION_TEXT_CHARS;
    const maxFiles = overrides.maxFiles ?? defaults.maxFiles ?? DEFAULT_MAX_FILES;
    const signal = overrides.signal ?? defaults.signal;
    const log = overrides.log ?? defaults.log ?? ((msg: string) => console.warn('[selection-grabber]', msg));
    const filterFiles = overrides.filterFiles ?? defaults.filterFiles ?? defaultFilterFiles;

    const start = now();
    const empty = (reason: SelectionReason, windowTitle = '', processName = '', hwnd?: number): Extract<SelectionResult,{type:'none'}> => ({
      type: 'none',
      reason,
      hwnd,
      windowTitle,
      processName,
      latencyMs: Math.max(0, Math.round(now() - start)),
    });

    if (busy) return empty('busy');
    const allowFallback = overrides.allowClipboardFallback ?? defaults.allowClipboardFallback ?? false;
    const readClipboardText = overrides.readClipboardText ?? defaults.readClipboardText;
    const allowStaleClipboard = overrides.allowStaleClipboard ?? defaults.allowStaleClipboard ?? false;
    const buildClipboardResult = (clip: string, windowTitle = '', processName = '', hwnd?: number): SelectionResult | null => {
      const visible = clip.replace(/[\u200B-\u200D\uFEFF]/g, '').trim();
      if (!visible) return null;
      if (isPrivateSelection(clip)) return empty('sensitive_content', windowTitle, processName, hwnd);
      const truncated = clip.length > maxTextChars;
      return {
        type: 'text', reason: 'ok', source: 'clipboard_fallback',
        content: truncated ? clip.slice(0, maxTextChars) : clip, truncated,
        hwnd, windowTitle, processName, latencyMs: Math.max(0, Math.round(now() - start)),
      };
    };

    // O(1) Fast Path: only when user freshly pressed Ctrl+C (changed since last observation & not yet consumed).
    const prefetch = overrides.prefetch ?? defaults.prefetch ?? false;
    if (allowFallback && readClipboardText && !signal?.aborted) {
      try {
        const freshClip = readClipboardText();
        if (seenClipboard !== undefined && freshClip !== seenClipboard && freshClip !== consumedClipboard) {
          const fastHit = buildClipboardResult(freshClip, 'Clipboard', 'clipboard');
          if (fastHit) {
            if (!prefetch) {
              seenClipboard = freshClip;
              if (fastHit.type === 'text') consumedClipboard = freshClip;
            }
            return fastHit;
          }
          if (!prefetch) seenClipboard = freshClip;
        } else if (seenClipboard === undefined) {
          seenClipboard = freshClip;
        }
      } catch { /* ignore clipboard read failure */ }
    }

    const backend = backendOverride === undefined ? getDefaultBackend() : backendOverride;
    if (!backend) return empty('unsupported');

    busy = true;
    try {
      const raw = await backend.query({ maxChars: maxTextChars, maxFiles, signal, timeoutMs });
      const windowTitle = (raw.windowTitle || '').trim();
      const processName = (raw.processName || '').trim();
      const hwnd = raw.hwnd;

      const tryUserClipboard = (): SelectionResult | null => {
        if (!allowFallback || !readClipboardText || signal?.aborted) return null;
        try {
          const clip = readClipboardText();
          if (!prefetch) seenClipboard = clip;
          // Prevent re-reading already-consumed stale clipboard as a brand-new drag selection.
          if (!allowStaleClipboard && consumedClipboard !== undefined && clip === consumedClipboard) return null;
          const res = buildClipboardResult(clip, windowTitle, processName, hwnd);
          if (!prefetch && res?.type === 'text') consumedClipboard = clip;
          return res;
        } catch {
          return null;
        }
      };

      if (raw.reason === 'self_window' || (typeof raw.pid === 'number' && raw.pid === process.pid) || SELF_TITLE_RE.test(windowTitle)) {
        const clipRes = tryUserClipboard();
        if (clipRes) return clipRes;
        return empty('self_window', windowTitle, processName, hwnd);
      }
      if (isTerminalWindow(processName)) {
        return empty('terminal_window', windowTitle, processName, hwnd);
      }
      if (isPasswordManager(processName, windowTitle)) {
        return empty('password_manager', windowTitle, processName, hwnd);
      }
      if (raw.reason === 'password_field' || isPasswordField(raw.isPassword === true, raw.controlType || '', raw.controlName || '')) {
        return empty('password_field', windowTitle, processName, hwnd);
      }
      if (raw.kind === 'none') {
        const highlight=allowFallback || (overrides.allowDocumentHighlight ?? defaults.allowDocumentHighlight ?? false);
        const drag=overrides.drag?.hwnd===hwnd ? overrides.drag : undefined;
        if (highlight && /^workbuddy-app\.exe$/i.test(processName) && hwnd && raw.pid &&
            ['ControlType.Document','ControlType.Window','ControlType.Pane','ControlType.Custom','ControlType.Group','ControlType.Text'].includes(raw.controlType??'') && !raw.editable &&
            (raw.reason === 'no_selection' || raw.reason === 'uia_unsupported')) {
          if (signal?.aborted) return empty('focus_changed',windowTitle,processName,hwnd);
          const reader=overrides.documentBackend ?? defaults.documentBackend ?? getDefaultWindowOcrBackend();
          const hit=await reader?.query({docHwnd:hwnd,drag,signal,maxChars:maxTextChars,
            maxDim:MAX_OCR_WINDOW_DIM,maxRenderDim:MAX_OCR_RENDER_DIM,timeoutMs:2600});
          if (signal?.aborted || hit?.reason==='window_changed') return empty('focus_changed',windowTitle,processName,hwnd);
          if (hit?.kind==='window_text' && hit.reason==='ok' && hit.content?.trim() &&
              hit.hwnd===hwnd && hit.pid===raw.pid && hit.windowTitle.trim()===windowTitle &&
              hit.processName.toLowerCase()===processName.toLowerCase() && !hit.truncated && hit.content.length<=maxTextChars) {
            if (isPrivateSelection(hit.content)) return empty('sensitive_content',windowTitle,processName,hwnd);
            return {type:'text',source:'highlight',content:hit.content,reason:'ok',truncated:false,
              hwnd,windowTitle,processName,latencyMs:Math.round(now()-start)};
          }
          const clipAfterDoc = tryUserClipboard();
          if (clipAfterDoc) return clipAfterDoc;
          if (!(allowFallback && readClipboardText !== undefined)) {
            if(hit?.kind==='none' && hit.reason==='empty' &&
               (hit.stage==='doc_unavailable'||hit.stage==='doc_band_missing'||hit.stage==='doc_text_unverified')){
              const reason=hit.stage==='doc_unavailable'?'no_selection':'uia_unsupported';
              return {...empty(reason,windowTitle,processName,hwnd),documentStage:hit.stage};
            }
            return empty(hit?.reason==='timeout'?'timeout':'no_selection',windowTitle,processName,hwnd);
          }
        }
        if (allowFallback && !signal?.aborted) {
          const canAutoCopy =
            (raw.reason === 'uia_unsupported' && raw.uiaVerifiedUnsupported === true) ||
            (readClipboardText !== undefined && (raw.reason === 'uia_unsupported' || raw.reason === 'no_selection'));
          if (canAutoCopy) {
            const runner = overrides.clipboardFallbackRunner ?? defaults.clipboardFallbackRunner ?? runControlledClipboardFallback;
            const fbBackend =
              overrides.clipboardFallbackBackend !== undefined
                ? overrides.clipboardFallbackBackend
                : defaults.clipboardFallbackBackend;
            const fbOpts = overrides.clipboardFallbackOptions ?? defaults.clipboardFallbackOptions ?? {};
            const fallbackRes = await runner(
              {
                reason: raw.reason === 'no_selection' ? 'uia_unsupported' : raw.reason,
                uiaVerifiedUnsupported: raw.uiaVerifiedUnsupported ?? true,
                hwnd: raw.hwnd,
                pid: raw.pid,
                windowClass: raw.windowClass,
                windowTitle,
                processName,
                isPassword: raw.isPassword,
                controlType: raw.controlType,
                controlName: raw.controlName,
                automationId: raw.automationId,
                className: raw.className,
                runtimeId: raw.runtimeId,
                editable: raw.editable,
              },
              {
                ...fbOpts,
                allowAnyDesktopHost: readClipboardText !== undefined,
                signal,
                now,
                maxTextChars,
                backend: fbBackend,
                verifyFocusedIdentity:
                  fbOpts.verifyFocusedIdentity ??
                  (backend.queryFocusIdentity
                    ? (sig) => backend.queryFocusIdentity!({ signal: sig, timeoutMs: 120 })
                    : undefined),
              },
            );
            if (fallbackRes.type === 'text') {
              return {
                ...fallbackRes,
                latencyMs: Math.max(0, Math.round(now() - start)),
              };
            }
            const clipAfterCopy = tryUserClipboard();
            if (clipAfterCopy) return clipAfterCopy;
            return {
              ...fallbackRes,
              latencyMs: Math.max(0, Math.round(now() - start)),
            };
          }
          const clipDirect = tryUserClipboard();
          if (clipDirect) return clipDirect;
        }
        return empty(raw.reason || 'no_selection', windowTitle, processName, hwnd);
      }
      if (!processName && !windowTitle) {
        return empty('unknown_window', windowTitle, processName, hwnd);
      }

      if (raw.kind === 'files') {
        const rawFiles = raw.files ?? [];
        const totalSelected = typeof raw.totalCount === 'number' ? raw.totalCount : rawFiles.length;
        const { safePaths, skippedSensitive } = await filterFiles(rawFiles);
        if (safePaths.length === 0) {
          return empty(skippedSensitive > 0 ? 'all_sensitive' : 'no_selection', windowTitle, processName, hwnd);
        }
        return {
          type: 'files',
          reason: 'ok',
          hwnd,
          paths: safePaths,
          skippedSensitive,
          totalSelected,
          truncated: raw.truncated === true || totalSelected > rawFiles.length,
          windowTitle,
          processName,
          latencyMs: Math.max(0, Math.round(now() - start)),
          source: 'shell',
        };
      }

      const text = raw.text ?? '';
      if (!text.trim()) {
        return empty('no_selection', windowTitle, processName, hwnd);
      }
      const truncated = raw.truncated === true || text.length > maxTextChars;
      const content = text.length > maxTextChars ? text.slice(0, maxTextChars) : text;
      return {
        type: 'text',
        reason: 'ok',
        hwnd,
        content,
        truncated,
        windowTitle,
        processName,
        latencyMs: Math.max(0, Math.round(now() - start)),
        source: 'uia',
      };
    } catch (err) {
      log(err instanceof Error ? err.message : String(err));
      return empty('error');
    } finally {
      busy = false;
    }
  };
}

const defaultGrabber = createSelectionGrabber();

export function grabActiveSelection(options?: GrabOptions): Promise<SelectionResult> {
  return defaultGrabber(options);
}

export async function findSelectionAnchors(
  candidates: Array<{ hwnd: number; pid: number }>,
  timeoutMs = 600,
): Promise<Array<{ hwnd: number; pid: number; editable: boolean; hasSelection: boolean }>> {
  if (!candidates.length || process.platform !== 'win32' || process.arch !== 'x64') return [];
  const backend = getDefaultBackend();
  if (!(backend instanceof Win32ReadOnlyProbe)) return [];
  const res = await backend.queryRaw(
    { action: 'selection_anchor', candidates: candidates.map((c) => ({ hwnd: c.hwnd, pid: c.pid })), maxChars: 200 },
    timeoutMs,
  );
  return Array.isArray(res.anchors) ? res.anchors : [];
}

export async function readWindowTextForVerify(
  hwnd: number,
  pid: number,
  maxChars = 4000,
  timeoutMs = 450,
): Promise<string | null> {
  if (hwnd <= 0 || pid <= 0 || process.platform !== 'win32' || process.arch !== 'x64') return null;
  const backend = getDefaultBackend();
  if (!(backend instanceof Win32ReadOnlyProbe)) return null;
  const res = await backend.queryRaw({ action: 'read_window_text', hwnd, pid, maxChars }, timeoutMs);
  return res.kind === 'text' && typeof res.text === 'string' ? res.text : null;
}
