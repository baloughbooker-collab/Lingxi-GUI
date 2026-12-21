import { DOCUMENT_HIGHLIGHT } from './document-highlight';
import { execFile, spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import path from 'node:path';
import { createInterface } from 'node:readline';
import {
  buildLocalWindowSpeech,
  DEFAULT_OCR_TIMEOUT_MS,
  detectAttachmentCard,
  DIALOG_BLOCK_RULES,
  getWindowOcrBlockReason,
  MAX_OCR_RENDER_DIM,
  MAX_OCR_SPEECH_CHARS,
  MAX_OCR_TEXT_CHARS,
  MAX_OCR_WINDOW_DIM,
  sanitizeWindowOcrText,
  type ScreenArea, type WindowOcrIntent,
  type WindowOcrReason,
  type WindowOcrResult,
  type WindowOcrStage,
} from './window-ocr-types';

export {
  buildLocalWindowSpeech,
  DEFAULT_OCR_TIMEOUT_MS,
  detectAttachmentCard,
  getWindowOcrBlockReason,
  MAX_OCR_RENDER_DIM,
  MAX_OCR_SPEECH_CHARS,
  MAX_OCR_TEXT_CHARS,
  MAX_OCR_WINDOW_DIM,
  sanitizeWindowOcrText,
  type ScreenArea, type WindowOcrIntent,
  type WindowOcrReason,
  type WindowOcrResult,
  type WindowOcrStage,
};

export interface WindowOcrProbePayload {
  source?:'uia'|'ocr'|'frame';
  kind: 'none' | 'window_text';
  reason: WindowOcrReason;
  stage?: WindowOcrStage;
  hwnd?: number;
  pid?: number;
  windowTitle: string;
  processName: string;
  content?: string;
  truncated?: boolean;
  maskedDraftCount?: number;
  inspectedCount?: number;
  width?: number;
  height?: number;
}

export interface ReadOnlyWindowOcrBackend {
  query(options: {
    maxChars: number;
    maxDim: number;
    maxRenderDim: number;
    area?: ScreenArea;
    drag?: import('./selection-drag').Drag;
    docHwnd?: number;
    signal?: AbortSignal;
    timeoutMs: number;
  }): Promise<WindowOcrProbePayload>;
  warm?(): void;
  dispose?(): void;
}

export interface WindowOcrOptions {
  area?: ScreenArea;
  timeoutMs?: number;
  maxChars?: number;
  maxDim?: number;
  maxRenderDim?: number;
  signal?: AbortSignal;
  now?: () => number;
  log?: (msg: string) => void;
}

const defaultNow = () => performance.now();

/**
 * 独立可终止 L2 本机单窗 OCR 常驻探针（STA PowerShell）：
 * - 零全屏截图、零桌面裁剪回退、零剪贴板触碰、零图片落盘；
 * - 仅调用 Win32 PrintWindow(PW_RENDERFULLCONTENT) 采集前台单窗内存位图；
 * - 采集前核查进程、隐私黑名单、可见性、受保护窗口(DisplayAffinity)与密码控件；
 * - 普通聊天输入编辑框不误判为密码框，而是通过局部坐标在内存位图上遮白，避免读取输入草稿；
 * - 采集前后复核 HWND/PID/位置/尺寸/可见性一致；检测黑白单色空帧并拒绝；
 * - 复用常驻 Windows.Media.Ocr.OcrEngine (zh-Hans-CN) 离线识字，所有内存图像与流立即 Dispose。
 */
export const WINDOW_OCR_PROBE_SCRIPT = String.raw`
$ErrorActionPreference = 'Stop'
[Console]::InputEncoding = [Text.Encoding]::UTF8
[Console]::OutputEncoding = [Text.Encoding]::UTF8
Add-Type -AssemblyName System.Drawing, UIAutomationClient, UIAutomationTypes, System.Runtime.WindowsRuntime
Add-Type -TypeDefinition @'
using System;
using System.Text;
using System.Runtime.InteropServices;
namespace LxOcr {
  [StructLayout(LayoutKind.Sequential)]
  public struct RECT {
    public int Left;
    public int Top;
    public int Right;
    public int Bottom;
  }
  public static class Win32 {
    [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
    [DllImport("user32.dll")] public static extern bool IsWindowVisible(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool IsIconic(IntPtr hWnd);
    [DllImport("user32.dll")] public static extern bool GetWindowRect(IntPtr hWnd, out RECT lpRect);
    [DllImport("user32.dll")] public static extern bool GetWindowDisplayAffinity(IntPtr hWnd, out uint dwAffinity);
    [DllImport("user32.dll")] public static extern bool PrintWindow(IntPtr hWnd, IntPtr hdcBlt, uint nFlags);
    [DllImport("user32.dll")] public static extern bool SetProcessDpiAwarenessContext(IntPtr value);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetWindowTextW(IntPtr hWnd, StringBuilder text, int maxCount);
    [DllImport("user32.dll", CharSet = CharSet.Unicode)] public static extern int GetClassNameW(IntPtr hWnd, StringBuilder text, int maxCount);
    [DllImport("user32.dll")] public static extern int GetWindowLongW(IntPtr hWnd, int nIndex);
    [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr hWnd, out uint pid);
    public delegate bool EnumWinProc(IntPtr hWnd, IntPtr lParam);
    [DllImport("user32.dll")] public static extern bool EnumChildWindows(IntPtr hWndParent, EnumWinProc lpEnumFunc, IntPtr lParam);
    public static System.Collections.Generic.List<IntPtr> ListChildWindows(IntPtr parent) {
      var list = new System.Collections.Generic.List<IntPtr>();
      EnumChildWindows(parent, (h, _) => { list.Add(h); return true; }, IntPtr.Zero);
      return list;
    }
  }
}
'@

# 启用 Per-Monitor V2 DPI 感知，确保 GetWindowRect 与 PrintWindow 使用一致的物理像素尺寸
try { [void][LxOcr.Win32]::SetProcessDpiAwarenessContext([IntPtr](-4)) } catch {}

# 预加载并缓存 Windows 原生离线中文 OCR 引擎，避免每次调用冷启动
$asTaskGeneric = ([System.WindowsRuntimeSystemExtensions].GetMethods() | Where-Object {
  $_.Name -eq 'AsTask' -and $_.GetParameters().Count -eq 1 -and $_.GetParameters()[0].ParameterType.Name -eq 'IAsyncOperation` + '`' + String.raw`1'
})[0]

function Await-WinRt($asyncOp, [Type]$resultType) {
  $netTask = $asTaskGeneric.MakeGenericMethod($resultType).Invoke($null, @($asyncOp))
  $netTask.Wait() | Out-Null
  return $netTask.Result
}

[void][Windows.Storage.Streams.InMemoryRandomAccessStream, Windows.Storage.Streams, ContentType = WindowsRuntime]
[void][Windows.Storage.Streams.DataWriter, Windows.Storage.Streams, ContentType = WindowsRuntime]
[void][Windows.Graphics.Imaging.BitmapDecoder, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
[void][Windows.Graphics.Imaging.SoftwareBitmap, Windows.Graphics.Imaging, ContentType = WindowsRuntime]
[void][Windows.Media.Ocr.OcrEngine, Windows.Foundation, ContentType = WindowsRuntime]
[void][Windows.Media.Ocr.OcrResult, Windows.Foundation, ContentType = WindowsRuntime]
[void][Windows.Globalization.Language, Windows.Globalization, ContentType = WindowsRuntime]

$ocrEngine = $null
try {
  $zhLang = New-Object Windows.Globalization.Language('zh-Hans-CN')
  if ([Windows.Media.Ocr.OcrEngine]::IsLanguageSupported($zhLang)) {
    $ocrEngine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromLanguage($zhLang)
  }
  if ($null -eq $ocrEngine) {
    $ocrEngine = [Windows.Media.Ocr.OcrEngine]::TryCreateFromUserProfileLanguages()
  }
} catch {
  $ocrEngine = $null
}

$walker = [System.Windows.Automation.TreeWalker]::ControlViewWalker
$blockRules = '__LX_OCR_BLOCK_RULES__' | ConvertFrom-Json

function Get-FgInfo {
  $hwnd = [LxOcr.Win32]::GetForegroundWindow()
  $h = $hwnd.ToInt64()
  if ($h -eq 0) { return $null }
  $tb = New-Object System.Text.StringBuilder 512
  [void][LxOcr.Win32]::GetWindowTextW($hwnd, $tb, $tb.Capacity)
  [uint32]$pidVal = 0
  [void][LxOcr.Win32]::GetWindowThreadProcessId($hwnd, [ref]$pidVal)
  $procName = ''
  if ($pidVal -gt 0) {
    try {
      $p = [System.Diagnostics.Process]::GetProcessById([int]$pidVal)
      $procName = $p.ProcessName + '.exe'
    } catch {}
  }
  $vis = [LxOcr.Win32]::IsWindowVisible($hwnd)
  $min = [LxOcr.Win32]::IsIconic($hwnd)
  $rect = New-Object LxOcr.RECT
  $hasRect = [LxOcr.Win32]::GetWindowRect($hwnd, [ref]$rect)
  [uint32]$aff = 0
  $hasAff = [LxOcr.Win32]::GetWindowDisplayAffinity($hwnd, [ref]$aff)
  return @{
    raw = $hwnd
    hwnd = $h
    pid = [int]$pidVal
    title = $tb.ToString().Trim()
    proc = $procName
    visible = $vis
    iconic = $min
    hasRect = $hasRect
    left = $rect.Left
    top = $rect.Top
    right = $rect.Right
    bottom = $rect.Bottom
    width = ($rect.Right - $rect.Left)
    height = ($rect.Bottom - $rect.Top)
    affinity = if ($hasAff) { [int]$aff } else { 0 }
  }
}

function Get-BlockReason($proc, $title) {
  foreach ($rule in $blockRules) {
    if ($rule.proc -and ($proc -imatch $rule.proc)) { return [string]$rule.reason }
    if ($rule.title -and ($title -imatch $rule.title)) { return [string]$rule.reason }
  }
  return ''
}

function Inspect-WindowControls($hwndPtr, [int]$targetPid, $fgRect) {
  $draftRects = New-Object System.Collections.Generic.List[object]
  $inspected = 0
  if ($fgRect -and $fgRect.proc -eq 'WorkBuddy-app.exe') {
    Initialize-DocumentReader
    $r3 = [LxOcr.WordView]::InspectSafe($hwndPtr, $targetPid, [int]$fgRect.left, [int]$fgRect.top)
    if ($r3[0]) { return @{ blocked = [string]$r3[0]; stage = [string]$r3[1]; drafts = $draftRects; inspectedCount = [int]$r3[2] } }
    foreach ($rc in $r3[3]) { $draftRects.Add(@{ x = $rc.X; y = $rc.Y; w = $rc.Width; h = $rc.Height }) }
    return @{ blocked = ''; stage = 'ok'; drafts = $draftRects; inspectedCount = [int]$r3[2] }
  }
  try {
    $root = [System.Windows.Automation.AutomationElement]::FromHandle($hwndPtr)
    # 无法获取控件树根节点时，不能假定无密码框或无草稿，保守拒绝
    if ($null -eq $root) { return @{ blocked = 'error'; stage = 'controls_no_root'; drafts = $draftRects; inspectedCount = 0 } }

    # 使用 Windows UIA 原生条件检索覆盖根与全部后代，仅提取密码框、编辑框与文档候选（后续精确区分只读 Document），不因大量普通聊天/列表节点误杀
    $cPwd = New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::IsPasswordProperty, $true
    )
    $cEdit = New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::Edit
    )
    $cDoc = New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::Document
    )

    $candidates = New-Object System.Collections.Generic.List[System.Windows.Automation.AutomationElement]
    $candidates.Add($root)
    $seenRuntime = New-Object System.Collections.Generic.HashSet[string]
    try { [void]$seenRuntime.Add(($root.GetRuntimeId() -join '.')) } catch {}
    foreach ($cond in @($cPwd, $cEdit, $cDoc)) {
      $found = $root.FindAll([System.Windows.Automation.TreeScope]::Descendants, $cond)
      if ($null -eq $found) { return @{ blocked = 'error'; stage = 'controls_query_error'; drafts = $draftRects; inspectedCount = 0 } }
      foreach ($item in $found) {
        if ($null -eq $item) { continue }
        $rid = ''
        try { $rid = ($item.GetRuntimeId() -join '.') } catch {}
        if ($rid -and -not $seenRuntime.Add($rid)) { continue }
        $candidates.Add($item)
      }
    }

    foreach ($el in $candidates) {
      $cpid = [int]$el.Current.ProcessId
      if ($cpid -ne $targetPid) { continue }
      $inspected += 1
      $isPwd = [bool]$el.Current.IsPassword
      $ct = [string]$el.Current.ControlType.ProgrammaticName
      $nm = [string]$el.Current.Name
      $cls = [string]$el.Current.ClassName
      # 仅将明确的编辑控件视为输入草稿/密码候选，勿把只读 Document 正文区域无条件遮掉
      $isEditLike = ($ct -eq 'ControlType.Edit' -or ($cls -imatch '(?:^|\.)edit(?:\.|$)'))
      if (-not $isPwd -and $isEditLike) {
        $nh = [int]$el.Current.NativeWindowHandle
        if ($nh -ne 0) {
          $st = [LxOcr.Win32]::GetWindowLongW([IntPtr]$nh, -16)
          if (($st -band 0x0020) -ne 0) { $isPwd = $true }
        }
      }
      if ($isPwd -or ($isEditLike -and $nm -imatch 'password|passwd|密码|口令|支付密码|pin码')) {
        return @{ blocked = 'password_field'; stage = 'controls_password'; drafts = $draftRects; inspectedCount = $inspected }
      }
      # 聊天普通输入编辑框不误判为密码框，记录其局部矩形以便在位图上无条件涂白遮罩，避免读取输入草稿
      if ($isEditLike) {
        $br = $el.Current.BoundingRectangle
        $offscreen = $false
        try { $offscreen = [bool]$el.Current.IsOffscreen } catch {}
        if ($br.IsEmpty -or $br.Width -le 0 -or $br.Height -le 0) {
          if ($offscreen) { continue }
          # 已确认存在可见编辑框但无法可靠定位遮罩坐标时，保守停止读取
          return @{ blocked = 'error'; stage = 'controls_edit_rect'; drafts = $draftRects; inspectedCount = $inspected }
        }
        $rx = [int]([Math]::Floor($br.Left) - $fgRect.left)
        $ry = [int]([Math]::Floor($br.Top) - $fgRect.top)
        $rw = [int][Math]::Ceiling($br.Width)
        $rh = [int][Math]::Ceiling($br.Height)
        if ($rw -le 0 -or $rh -le 0) {
          if ($offscreen) { continue }
          return @{ blocked = 'error'; stage = 'controls_edit_rect'; drafts = $draftRects; inspectedCount = $inspected }
        }
        $draftRects.Add(@{ x = $rx; y = $ry; w = $rw; h = $rh })
      }
    }

    # Win32 原生 EnumChildWindows 补充扫描所有原生子 HWND（覆盖深层 Win32/WinForms 控件与隔离桌面场景，不受无关节点数限制）
    $childHwnds = [LxOcr.Win32]::ListChildWindows($hwndPtr)
    $clsBuf = New-Object System.Text.StringBuilder 256
    $txtBuf = New-Object System.Text.StringBuilder 256
    foreach ($ch in $childHwnds) {
      [uint32]$chPid = 0
      [void][LxOcr.Win32]::GetWindowThreadProcessId($ch, [ref]$chPid)
      if ([int]$chPid -ne $targetPid) { continue }
      $clsBuf.Length = 0
      [void][LxOcr.Win32]::GetClassNameW($ch, $clsBuf, $clsBuf.Capacity)
      $chCls = $clsBuf.ToString()
      $isChEdit = ($chCls -imatch '(?:^|\.)edit(?:\.|$)|^richedit')
      if (-not $isChEdit) { continue }
      $inspected += 1
      $st = [LxOcr.Win32]::GetWindowLongW($ch, -16)
      if (($st -band 0x0020) -ne 0) {
        return @{ blocked = 'password_field'; stage = 'controls_password'; drafts = $draftRects; inspectedCount = $inspected }
      }
      $txtBuf.Length = 0
      [void][LxOcr.Win32]::GetWindowTextW($ch, $txtBuf, $txtBuf.Capacity)
      if ($txtBuf.ToString() -imatch 'password|passwd|密码|口令|支付密码|pin码') {
        return @{ blocked = 'password_field'; stage = 'controls_password'; drafts = $draftRects; inspectedCount = $inspected }
      }
      if (-not [LxOcr.Win32]::IsWindowVisible($ch)) { continue }
      $cr = New-Object LxOcr.RECT
      if (-not [LxOcr.Win32]::GetWindowRect($ch, [ref]$cr)) {
        return @{ blocked = 'error'; stage = 'controls_edit_rect'; drafts = $draftRects; inspectedCount = $inspected }
      }
      $rx = [int]($cr.Left - $fgRect.left)
      $ry = [int]($cr.Top - $fgRect.top)
      $rw = [int]($cr.Right - $cr.Left)
      $rh = [int]($cr.Bottom - $cr.Top)
      if ($rw -le 0 -or $rh -le 0) {
        return @{ blocked = 'error'; stage = 'controls_edit_rect'; drafts = $draftRects; inspectedCount = $inspected }
      }
      $draftRects.Add(@{ x = $rx; y = $ry; w = $rw; h = $rh })
    }
    return @{ blocked = ''; stage = 'ok'; drafts = $draftRects; inspectedCount = $inspected }
  } catch {
    # 遍历或密码检测异常时不可放行
    return @{ blocked = 'error'; stage = 'controls_query_error'; drafts = $draftRects; inspectedCount = $inspected }
  }
}

function Verify-WindowStillValid($fgBefore) {
  $fgNow = Get-FgInfo
  if ($null -eq $fgNow) { return 'window_changed' }
  if (-not $fgNow.proc) { return 'unknown_window' }
  $blk = Get-BlockReason $fgNow.proc $fgNow.title
  if ($blk) { return $blk }
  if ($fgNow.affinity -ne 0) { return 'protected_window' }
  if (
    $fgNow.hwnd -ne $fgBefore.hwnd -or
    $fgNow.pid -ne $fgBefore.pid -or
    $fgNow.proc -ne $fgBefore.proc -or
    $fgNow.title -ne $fgBefore.title -or
    -not $fgNow.visible -or
    $fgNow.iconic -or
    $fgNow.left -ne $fgBefore.left -or
    $fgNow.top -ne $fgBefore.top -or
    $fgNow.width -ne $fgBefore.width -or
    $fgNow.height -ne $fgBefore.height
  ) {
    return 'window_changed'
  }
  return ''
}

function Is-BlankOrMonoBitmap([System.Drawing.Bitmap]$bmp) {
  $w = $bmp.Width
  $h = $bmp.Height
  if ($w -lt 16 -or $h -lt 16) { return $true }
  $minL = 255
  $maxL = 0
  $dark = 0
  $bright = 0
  $samples = 0
  $steps = 16
  for ($iy = 1; $iy -lt $steps; $iy++) {
    $py = [int](($h * $iy) / $steps)
    for ($ix = 1; $ix -lt $steps; $ix++) {
      $px = [int](($w * $ix) / $steps)
      $c = $bmp.GetPixel($px, $py)
      $luma = [int](0.299 * $c.R + 0.587 * $c.G + 0.114 * $c.B)
      if ($luma -lt $minL) { $minL = $luma }
      if ($luma -gt $maxL) { $maxL = $luma }
      if ($luma -le 10) { $dark += 1 }
      if ($luma -ge 246) { $bright += 1 }
      $samples += 1
    }
  }
  if ($samples -le 0) { return $true }
  if ($maxL -le 12) { return $true }
  if ($minL -ge 245) { return $true }
  if (($maxL - $minL) -lt 14) { return $true }
  return $false
}

function Run-OcrOnBitmap([System.Drawing.Bitmap]$bmp) {
  $ms = $null
  $ras = $null
  $writer = $null
  $sbmp = $null
  try {
    $ms = New-Object System.IO.MemoryStream
    $bmp.Save($ms, [System.Drawing.Imaging.ImageFormat]::Png)
    $bytes = $ms.ToArray()
    $ras = New-Object Windows.Storage.Streams.InMemoryRandomAccessStream
    $writer = New-Object Windows.Storage.Streams.DataWriter($ras)
    $writer.WriteBytes($bytes)
    [void](Await-WinRt ($writer.StoreAsync()) ([uint32]))
    $writer.DetachStream() | Out-Null
    $ras.Seek(0)
    $decoder = Await-WinRt ([Windows.Graphics.Imaging.BitmapDecoder]::CreateAsync($ras)) ([Windows.Graphics.Imaging.BitmapDecoder])
    $sbmp = Await-WinRt ($decoder.GetSoftwareBitmapAsync()) ([Windows.Graphics.Imaging.SoftwareBitmap])
    $ocrRes = Await-WinRt ($ocrEngine.RecognizeAsync($sbmp)) ([Windows.Media.Ocr.OcrResult])
    if ($null -eq $ocrRes) { return '' }
    $lines = New-Object System.Collections.Generic.List[string]
    foreach ($ln in $ocrRes.Lines) {
      $t = ([string]$ln.Text).Trim()
      if ($t) { $lines.Add($t) }
    }
    return ($lines -join [Environment]::NewLine).Trim()
  } finally {
    if ($null -ne $sbmp) { try { $sbmp.Dispose() } catch {} }
    if ($null -ne $writer) { try { $writer.Dispose() } catch {} }
    if ($null -ne $ras) { try { $ras.Dispose() } catch {} }
    if ($null -ne $ms) { try { $ms.Dispose() } catch {} }
  }
}

# Prefer visible static labels, never edit values, offscreen history or descendants of inputs.
function Test-LabelInsideArea($area,$x,$y,$width,$height){
  return ($x -ge $area.Left -and $y -ge $area.Top -and
    ($x+$width) -le $area.Right -and ($y+$height) -le $area.Bottom)
}
function Read-Labels($fg,$ctrl,$limit,$area){
  if($fg.proc -eq 'WorkBuddy-app.exe'){return ''}
  try{
    $root=[System.Windows.Automation.AutomationElement]::FromHandle($fg.raw)
    $cond=New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::Text)
    $pane=New-Object System.Windows.Automation.PropertyCondition(
      [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
      [System.Windows.Automation.ControlType]::Pane)
    $either=New-Object System.Windows.Automation.OrCondition($cond,$pane)
    $labels=$root.FindAll([System.Windows.Automation.TreeScope]::Descendants,$either)
    $lines=New-Object System.Text.StringBuilder
    $visited=0
    foreach($e in $labels){
      if(++$visited -gt 96 -or $lines.Length -gt $limit){break}
      $c=$e.Current
      if($c.ControlType -eq [System.Windows.Automation.ControlType]::Pane -and $c.ClassName -inotmatch '(?:^|\.)static(?:\.|$)'){continue}
      if($c.ProcessId -ne $fg.pid -or $c.IsPassword -or $c.IsOffscreen){continue}
      $b=$c.BoundingRectangle
      $x=$b.Left-$fg.left
      $y=$b.Top-$fg.top
      if($b.IsEmpty -or $b.Width -le 0 -or $b.Height -le 0 -or $x -lt 0 -or $y -lt 0 -or
        $x+$b.Width -gt $fg.width -or $y+$b.Height -gt $fg.height){continue}
      # UIA exposes a complete label. Never include a label crossing the requested edge.
      if($null -ne $area -and !(Test-LabelInsideArea $area $x $y $b.Width $b.Height)){continue}
      $skip=$false
      foreach($d in $ctrl.drafts){
        if($x -lt $d.x+$d.w -and $x+$b.Width -gt $d.x -and $y -lt $d.y+$d.h -and $y+$b.Height -gt $d.y){$skip=$true;break}
      }
      if($skip){continue}
      $parent=$walker.GetParent($e)
      for($n=0;$n -lt 12 -and $parent -and !$parent.Equals($root);$n++){
        if($parent.Current.IsPassword -or $parent.Current.ControlType -eq [System.Windows.Automation.ControlType]::Edit){$skip=$true;break}
        $parent=$walker.GetParent($parent)
      }
      if($skip -or !$parent -or !$parent.Equals($root)){continue}
      $name=([string]$c.Name).Trim()
      if($name){[void]$lines.AppendLine($name)}
    }
    $text=$lines.ToString().Trim()
    if($text.Length -ge 4){return $text}
  }catch{}
  return ''
}

${DOCUMENT_HIGHLIGHT}
function Get-ScreenArea([string]$area,[int]$w,[int]$h) {
  if ($area -cnotin @('upper','lower','left','right','center','upper-left','upper-right','lower-left','lower-right')) {return $null}
  $hw=[int][Math]::Floor($w/2); $hh=[int][Math]::Floor($h/2)
  if($area -eq 'center'){return [Drawing.Rectangle]::new([int][Math]::Floor($w/4),[int][Math]::Floor($h/4),$hw,$hh)}
  $x=0;$y=0
  if($area.EndsWith('right')){$x=$w-$hw}
  if($area.StartsWith('lower')){$y=$h-$hh}
  if($area -in 'upper','lower'){$hw=$w}
  if($area -in 'left','right'){$hh=$h}
  return [Drawing.Rectangle]::new($x,$y,$hw,$hh)
}

function Handle-OcrQuery($req) {
  $maxChars = if ($req.maxChars) { [int]$req.maxChars } else { 800 }
  $maxDim = if ($req.maxDim) { [int]$req.maxDim } else { 4096 }
  $maxRenderDim = if ($req.maxRenderDim) { [int]$req.maxRenderDim } else { 1920 }
  $selfPid = if ($req.selfPid) { [int]$req.selfPid } else { 0 }

  $fg = Get-FgInfo
  if ($null -eq $fg) {
    return @{ id = $req.id; kind = 'none'; reason = 'no_window'; windowTitle = ''; processName = ''; width = 0; height = 0 }
  }
  if ($fg.pid -eq $selfPid -and $selfPid -gt 0) {
    return @{ id = $req.id; kind = 'none'; reason = 'self_window'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc; width = $fg.width; height = $fg.height }
  }
  if (-not $fg.proc) {
    return @{ id = $req.id; kind = 'none'; reason = 'unknown_window'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = ''; width = $fg.width; height = $fg.height }
  }
  $blocked = Get-BlockReason $fg.proc $fg.title
  if ($blocked) {
    return @{ id = $req.id; kind = 'none'; reason = $blocked; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc; width = $fg.width; height = $fg.height }
  }
  if (-not $fg.visible -or $fg.iconic -or -not $fg.hasRect -or $fg.width -lt 24 -or $fg.height -lt 24) {
    return @{ id = $req.id; kind = 'none'; reason = 'not_visible'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc; width = $fg.width; height = $fg.height }
  }
  if ($fg.affinity -ne 0) {
    return @{ id = $req.id; kind = 'none'; reason = 'protected_window'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc; width = $fg.width; height = $fg.height }
  }
  if ($fg.width -gt $maxDim -or $fg.height -gt $maxDim) {
    return @{ id = $req.id; kind = 'none'; reason = 'size_limit'; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc; width = $fg.width; height = $fg.height }
  }

  if ($req.docHwnd) {
    if ($fg.hwnd -ne $req.docHwnd -or $fg.proc -ne 'WorkBuddy-app.exe') {return @{id=$req.id;kind='none';reason='window_changed'}}
    Initialize-DocumentReader
    $mark=Get-SelectedDocument $fg
    $drag=$null
    if ($mark.file) { $ctrl=@{drafts=@()} }
    elseif ($req.drag -and $req.drag.hwnd -eq $fg.hwnd -and $mark -eq 'native_focus') {
      $drag=$req.drag
      $ctrl=Inspect-WindowControls $fg.raw $fg.pid $fg
    } else {return @{id=$req.id;kind='none';reason='empty';stage='doc_unavailable'}}
  } else { $ctrl = Inspect-WindowControls $fg.raw $fg.pid $fg }
  $inspectedCount = if ($ctrl.inspectedCount) { [int]$ctrl.inspectedCount } else { 0 }
  if ($ctrl.blocked) {
    return @{ id = $req.id; kind = 'none'; reason = $ctrl.blocked; stage = $ctrl.stage; inspectedCount = $inspectedCount; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc; width = $fg.width; height = $fg.height }
  }

  if ($null -ne $req.area) {
    $area=Get-ScreenArea $req.area $fg.width $fg.height
    if (!$area -or $req.docHwnd) {return @{id=$req.id;kind='none';reason='unsupported'}}
  }
  $labels=if (!$req.docHwnd) {Read-Labels $fg $ctrl $maxChars $(if($null -ne $req.area){$area})}
  if($labels){
    $changed=Verify-WindowStillValid $fg
    if($changed){return @{id=$req.id;kind='none';reason=$changed;hwnd=$fg.hwnd;pid=$fg.pid;processName=$fg.proc}}
    return @{id=$req.id;kind='window_text';source='uia';stage='ok';reason='ok';hwnd=$fg.hwnd;pid=$fg.pid
      windowTitle=$fg.title;processName=$fg.proc;content=$labels.Substring(0,[Math]::Min($labels.Length,$maxChars))
      truncated=($labels.Length -gt $maxChars);maskedDraftCount=$ctrl.drafts.Count;inspectedCount=$inspectedCount
      width=$fg.width;height=$fg.height}
  }
  if ($null -eq $ocrEngine) {
    return @{ id = $req.id; kind = 'none'; reason = 'ocr_unavailable'; windowTitle = ''; processName = ''; width = 0; height = 0 }
  }

  $bmp = $null
  $scaled = $null
  $gfx = $null
  $curStage = 'capture_print'
  try {
    $bmp = New-Object System.Drawing.Bitmap($fg.width, $fg.height, [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
    $gfx = [System.Drawing.Graphics]::FromImage($bmp)
    $gfx.Clear([System.Drawing.Color]::Black)
    $hdc = $gfx.GetHdc()
    $ok = $false
    try {
      # 仅使用单窗 PrintWindow(PW_RENDERFULLCONTENT=2)，绝不回退桌面截屏或剪贴板
      $ok = [LxOcr.Win32]::PrintWindow($fg.raw, $hdc, 2)
    } finally {
      $gfx.ReleaseHdc($hdc)
    }
    if (-not $ok) {
      return @{ id = $req.id; kind = 'none'; reason = 'blank_frame'; stage = 'capture_print'; inspectedCount = $inspectedCount; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc; width = $fg.width; height = $fg.height }
    }

    # 采后立即复核前台窗口身份、进程、标题、敏感性、保护标志、可见性、位置与尺寸完全未变
    $changedAfterPrint = Verify-WindowStillValid $fg
    if ($changedAfterPrint) {
      return @{ id = $req.id; kind = 'none'; reason = $changedAfterPrint; stage = 'capture_changed'; inspectedCount = $inspectedCount; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc; width = $fg.width; height = $fg.height }
    }

    # 无条件遮白所有已确认的普通输入编辑框区域（无论面积占比），绝不跳过遮罩放行草稿
    $masked = 0
    foreach ($dr in $ctrl.drafts) {
      $x = [Math]::Max(0, [int]$dr.x)
      $y = [Math]::Max(0, [int]$dr.y)
      $w = [Math]::Min($fg.width - $x, [int]$dr.w)
      $h = [Math]::Min($fg.height - $y, [int]$dr.h)
      if ($w -gt 0 -and $h -gt 0) {
        $gfx.FillRectangle([System.Drawing.Brushes]::White, $x, $y, $w, $h)
        $masked += 1
      }
    }
    $gfx.Dispose()
    $gfx = $null

    # Restrict all subsequent recognition and retries to the masked crop.
    if ($null -ne $req.area) {
      $region=$bmp.Clone($area,$bmp.PixelFormat)
      $bmp.Dispose()
      $bmp=$region
    }
    if (Is-BlankOrMonoBitmap $bmp) {
      return @{ id = $req.id; kind = 'none'; reason = 'blank_frame'; stage = 'capture_blank'; inspectedCount = $inspectedCount; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc; width = $fg.width; height = $fg.height }
    }

    $ocrTarget = $bmp
    if ($req.docHwnd) {
      $scaled=if($drag){Get-DragBand $bmp $fg $drag}else{Get-Highlight $bmp $fg $mark}
      if (!$scaled) {return @{id=$req.id;kind='none';reason='empty';stage='doc_band_missing'}}
    } elseif ($bmp.Width -gt $maxRenderDim -or $bmp.Height -gt $maxRenderDim) {
      $scale = [Math]::Min($maxRenderDim / [double]$bmp.Width, $maxRenderDim / [double]$bmp.Height)
      $nw = [Math]::Max(24, [int][Math]::Round($bmp.Width * $scale))
      $nh = [Math]::Max(24, [int][Math]::Round($bmp.Height * $scale))
      $scaled = New-Object System.Drawing.Bitmap($bmp, $nw, $nh)
      $ocrTarget = $scaled
    } elseif (-not $req.area -and $bmp.Width -le 800 -and $bmp.Height -le 600 -and [Math]::Max($bmp.Width, $bmp.Height) * 2 -le $maxRenderDim) {
      $scaled = New-Object System.Drawing.Bitmap(($bmp.Width * 2), ($bmp.Height * 2), [System.Drawing.Imaging.PixelFormat]::Format32bppArgb)
      $sg = [System.Drawing.Graphics]::FromImage($scaled)
      try {
        $sg.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
        $sg.DrawImage($bmp, 0, 0, $scaled.Width, $scaled.Height)
      } finally { $sg.Dispose() }
      $ocrTarget = $scaled
    }

    $curStage = 'ocr_run'
    $source='ocr'
    if ($req.docHwnd) {
      $text=if($drag){Read-DragBand $scaled}else{Read-MarkedWord $bmp $scaled.Tag $mark}
      $check=Get-SelectedDocument $fg
      if (($drag -and $check -ne $mark) -or $check.key -ne $mark.key -or $check.count -ne $mark.count) {return @{id=$req.id;kind='none';reason='window_changed'}}
      if (!$text) {return @{id=$req.id;kind='none';reason='empty';stage='doc_text_unverified'}}
      # Recheck the same region after OCR, including equal-length changes.
      $gfx=[Drawing.Graphics]::FromImage($bmp)
      $gfx.Clear([Drawing.Color]::White)
      $hdc=$gfx.GetHdc()
      try {$ok=[LxOcr.Win32]::PrintWindow($fg.raw,$hdc,2)} finally {$gfx.ReleaseHdc($hdc)}
      $gfx.Dispose()
      $gfx=$null
      if (!$ok) {return @{id=$req.id;kind='none';reason='blank_frame'}}
      $after=if($drag){Get-DragBand $bmp $fg $drag}else{Get-Highlight $bmp $fg $check}
      try {$same=$after -and [LxHighlight]::Same($scaled,$after)} finally {if ($after) {$after.Dispose()}}
      $last=Get-SelectedDocument $fg
      if (!$same -or ($drag -and $last -ne $mark) -or $last.key -ne $mark.key -or $last.count -ne $mark.count) {return @{id=$req.id;kind='none';reason='window_changed'}}
    } elseif ($req.area -and $bmp.Width*$bmp.Height -le 240000) {
      Initialize-DocumentReader
      $inverse=[LxHighlight]::InverseLine($bmp)
      try { $text=if($inverse){Read-DragBand $inverse}else{Run-OcrOnBitmap $ocrTarget} }
      finally {if($inverse){$inverse.Dispose()}}
    } else { $text = Run-OcrOnBitmap $ocrTarget }
    # Reuse the same masked frame for one bounded local retry. No second PrintWindow, image upload or disk write.
    if(!$req.docHwnd -and !$text -and !$scaled -and [Math]::Max($bmp.Width,$bmp.Height)*2 -le $maxRenderDim){
      $source='frame'
      $scaled=New-Object System.Drawing.Bitmap($bmp,($bmp.Width*2),($bmp.Height*2))
      $text=Run-OcrOnBitmap $scaled
    }
    # OCR 识别完成后交付前再次复核目标窗口身份、标题与敏感性，防识别期间跳转至登录页
    $changedAfterOcr = Verify-WindowStillValid $fg
    if ($changedAfterOcr) {
      return @{ id = $req.id; kind = 'none'; reason = $changedAfterOcr; stage = 'ocr_changed'; inspectedCount = $inspectedCount; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc; width = $fg.width; height = $fg.height }
    }
    if (-not $text) {
      return @{ id = $req.id; kind = 'none'; reason = 'empty'; stage = 'ocr_empty'; inspectedCount = $inspectedCount; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc; width = $fg.width; height = $fg.height }
    }
    $text = ($text -replace '(?<=[一-龥：，。！？；、]) +(?=[一-龥：，。！？；、])', '')
    $trunc = $text.Length -gt $maxChars
    if ($trunc) { $text = $text.Substring(0, $maxChars) }

    return @{
      id = $req.id
      kind = 'window_text'
      source = $source
      reason = 'ok'
      stage = 'ok'
      hwnd = $fg.hwnd
      pid = $fg.pid
      windowTitle = $fg.title
      processName = $fg.proc
      content = $text
      truncated = $trunc
      maskedDraftCount = $masked
      inspectedCount = $inspectedCount
      width = $fg.width
      height = $fg.height
    }
  } catch {
    return @{ id = $req.id; kind = 'none'; reason = 'error'; stage = $curStage; inspectedCount = $inspectedCount; hwnd = $fg.hwnd; pid = $fg.pid; windowTitle = $fg.title; processName = $fg.proc; width = $fg.width; height = $fg.height }
  } finally {
    if ($null -ne $gfx) { try { $gfx.Dispose() } catch {} }
    if ($null -ne $scaled) { try { $scaled.Dispose() } catch {} }
    if ($null -ne $bmp) { try { $bmp.Dispose() } catch {} }
  }
}

[Console]::Out.WriteLine('{"ready":true}')
[Console]::Out.Flush()

while ($true) {
  $line = [Console]::In.ReadLine()
  if ($null -eq $line) { break }
  if (-not $line.Trim()) { continue }
  $req = $null
  try {
    $req = $line | ConvertFrom-Json
    $res = Handle-OcrQuery $req
  } catch {
    $errId = if ($req -and $req.id) { [int]$req.id } else { 0 }
    $res = @{ id = $errId; kind = 'none'; reason = 'error'; windowTitle = ''; processName = ''; width = 0; height = 0 }
  }
  [Console]::Out.WriteLine(($res | ConvertTo-Json -Compress -Depth 4))
  [Console]::Out.Flush()
}
`.replace('__LX_OCR_BLOCK_RULES__', JSON.stringify(DIALOG_BLOCK_RULES).replaceAll("'", "''"));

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

class Win32WindowOcrProbe implements ReadOnlyWindowOcrBackend {
  private child: ChildProcessWithoutNullStreams | null = null;
  private rl: ReturnType<typeof createInterface> | null = null;
  private readyPromise: Promise<void> | null = null;
  private rejectBoot: ((err: Error) => void) | null = null;
  private bootTimer: ReturnType<typeof setTimeout> | null = null;
  private serial = 0;
  private pending = new Map<number, (payload: WindowOcrProbePayload) => void>();

  private detach(child: ChildProcessWithoutNullStreams, reason = 'ocr_probe_exited'): void {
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
      resolve({ kind: 'none', reason: 'error', windowTitle: '', processName: '', width: 0, height: 0 });
    }
    this.pending.clear();
    try {
      child.stdin.end();
    } catch {
      // ignore
    }
    killProcessTree(child);
  }

  ensureStarted(): Promise<void> {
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
    const child = spawn(ps, ['-NoProfile', '-NonInteractive', '-STA', '-Command',
      '& ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))))'], {
      stdio: 'pipe',
      windowsHide: true,
    });
    this.child = child;
    child.once('exit', () => this.detach(child, 'ocr_probe_exit'));
    child.on('error', () => this.detach(child, 'ocr_probe_spawn_error'));
    child.stdin.on('error', () => this.detach(child, 'ocr_probe_stdin_error'));
    // The bundled script exceeds Windows' command-line limit. Bootstrap once over our private pipe.
    child.stdin.write(Buffer.from(WINDOW_OCR_PROBE_SCRIPT,'utf8').toString('base64')+'\n');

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
        this.detach(child, 'ocr_probe_boot_timeout');
      }, 8000);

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
              source: msg.source==='uia'||msg.source==='frame'?msg.source:'ocr',
              kind: msg.kind === 'window_text' ? 'window_text' : 'none',
              reason: (typeof msg.reason === 'string' ? msg.reason : 'error') as WindowOcrReason,
              stage: (typeof msg.stage === 'string' ? msg.stage : undefined) as WindowOcrStage | undefined,
              hwnd: typeof msg.hwnd === 'number' ? msg.hwnd : undefined,
              pid: typeof msg.pid === 'number' ? msg.pid : undefined,
              windowTitle: typeof msg.windowTitle === 'string' ? msg.windowTitle : '',
              processName: typeof msg.processName === 'string' ? msg.processName : '',
              content: typeof msg.content === 'string' ? msg.content : '',
              truncated: msg.truncated === true,
              maskedDraftCount: typeof msg.maskedDraftCount === 'number' ? msg.maskedDraftCount : 0,
              inspectedCount: typeof msg.inspectedCount === 'number' ? msg.inspectedCount : 0,
              width: typeof msg.width === 'number' ? msg.width : 0,
              height: typeof msg.height === 'number' ? msg.height : 0,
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
    if (this.child) this.detach(this.child, 'ocr_probe_disposed');
  }

  async query(options: {
    maxChars: number;
    maxDim: number;
    maxRenderDim: number;
    area?: ScreenArea;
    drag?: import('./selection-drag').Drag;
    docHwnd?: number;
    signal?: AbortSignal;
    timeoutMs: number;
  }): Promise<WindowOcrProbePayload> {
    if (process.platform !== 'win32' || process.arch !== 'x64') {
      return { kind: 'none', reason: 'unsupported', windowTitle: '', processName: '', width: 0, height: 0 };
    }
    if (options.signal?.aborted) {
      return { kind: 'none', reason: 'timeout', windowTitle: '', processName: '', width: 0, height: 0 };
    }

    return new Promise<WindowOcrProbePayload>((resolve) => {
      let done = false;
      let reqId: number | null = null;
      let activeChild: ChildProcessWithoutNullStreams | null = null;

      const finish = (payload: WindowOcrProbePayload, killStuck = false) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        options.signal?.removeEventListener('abort', onAbort);
        if (reqId !== null) this.pending.delete(reqId);
        const target = activeChild ?? this.child;
        if (killStuck && target && this.child === target) {
          this.detach(target, 'ocr_probe_aborted_or_timeout');
        }
        resolve(payload);
      };

      const onAbort = () =>
        finish({ kind: 'none', reason: 'timeout', windowTitle: '', processName: '', width: 0, height: 0 }, true);
      const timer = setTimeout(
        () => finish({ kind: 'none', reason: 'timeout', windowTitle: '', processName: '', width: 0, height: 0 }, true),
        Math.max(50, options.timeoutMs),
      );
      options.signal?.addEventListener('abort', onAbort, { once: true });

      void this.ensureStarted()
        .then(() => {
          if (done) return;
          const child = this.child;
          activeChild = child;
          if (!child || !child.stdin.writable) {
            finish({ kind: 'none', reason: 'error', windowTitle: '', processName: '', width: 0, height: 0 }, false);
            return;
          }
          reqId = ++this.serial;
          this.pending.set(reqId, (payload) => finish(payload, false));
          try {
            child.stdin.write(
              JSON.stringify({
                id: reqId,
                selfPid: process.pid,
                maxChars: options.maxChars,
                maxDim: options.maxDim,
                maxRenderDim: options.maxRenderDim,
                drag:options.drag, docHwnd: options.docHwnd, area:options.area,
              }) + '\n',
            );
          } catch {
            finish({ kind: 'none', reason: 'error', windowTitle: '', processName: '', width: 0, height: 0 }, true);
          }
        })
        .catch(() => {
          finish({ kind: 'none', reason: 'error', windowTitle: '', processName: '', width: 0, height: 0 }, false);
        });
    });
  }
}

let sharedWindowOcrBackend: Win32WindowOcrProbe | null = null;
export function getDefaultWindowOcrBackend(): Win32WindowOcrProbe | null {
  if (process.platform !== 'win32' || process.arch !== 'x64') return null;
  if (!sharedWindowOcrBackend) sharedWindowOcrBackend = new Win32WindowOcrProbe();
  return sharedWindowOcrBackend;
}

export function warmWindowOcrProbe(): void {
  getDefaultWindowOcrBackend()?.warm?.();
}

export function disposeWindowOcrProbe(): void {
  sharedWindowOcrBackend?.dispose?.();
  sharedWindowOcrBackend = null;
}

export function createWindowOcrReader(backendOverride?: ReadOnlyWindowOcrBackend | null, defaults: WindowOcrOptions = {}) {
  let busy = false;

  return async function readActiveWindowOcr(overrides: WindowOcrOptions = {}): Promise<WindowOcrResult> {
    const now = overrides.now ?? defaults.now ?? defaultNow;
    const timeoutMs = overrides.timeoutMs ?? defaults.timeoutMs ?? DEFAULT_OCR_TIMEOUT_MS;
    const maxChars = overrides.maxChars ?? defaults.maxChars ?? MAX_OCR_TEXT_CHARS;
    const maxDim = overrides.maxDim ?? defaults.maxDim ?? MAX_OCR_WINDOW_DIM;
    const maxRenderDim = overrides.maxRenderDim ?? defaults.maxRenderDim ?? MAX_OCR_RENDER_DIM;
    const signal = overrides.signal ?? defaults.signal;
    const log = overrides.log ?? defaults.log ?? ((msg: string) => console.warn('[window-ocr]', msg));

    const start = now();
    const empty = (
      reason: WindowOcrReason,
      processName = '',
      width = 0,
      height = 0,
      hwnd?: number,
      stage?: WindowOcrStage,
      inspectedCount?: number,
    ): WindowOcrResult => ({
      type: 'none',
      reason,
      stage,
      inspectedCount,
      width,
      height,
      hwnd,
      processName,
      latencyMs: Math.max(0, Math.round(now() - start)),
    });

    if (busy) return empty('busy', '', 0, 0, undefined, 'precheck');
    const backend = backendOverride === undefined ? getDefaultWindowOcrBackend() : backendOverride;
    if (!backend) return empty('unsupported', '', 0, 0, undefined, 'precheck');

    busy = true;
    try {
      const raw = await backend.query({ area:overrides.area??defaults.area, maxChars, maxDim, maxRenderDim, signal, timeoutMs });
      const windowTitle = (raw.windowTitle || '').trim();
      const processName = (raw.processName || '').trim();
      const width = raw.width ?? 0;
      const height = raw.height ?? 0;
      const hwnd = raw.hwnd;
      const stage = raw.stage;
      const inspectedCount = raw.inspectedCount ?? 0;

      if (raw.reason === 'self_window' || (typeof raw.pid === 'number' && raw.pid === process.pid)) {
        return empty('self_window', processName, width, height, hwnd, 'precheck', inspectedCount);
      }
      if (raw.kind === 'none') {
        return empty(raw.reason || 'empty', processName, width, height, hwnd, stage ?? 'precheck', inspectedCount);
      }
      // 宿主端二次独立复核黑名单与未知进程
      const blocked = getWindowOcrBlockReason(processName, windowTitle);
      if (blocked) {
        return empty(blocked, processName, width, height, hwnd, 'precheck', inspectedCount);
      }
      const rawText = sanitizeWindowOcrText(raw.content || '');
      if (!rawText) {
        return empty('empty', processName, width, height, hwnd, 'ocr_empty', inspectedCount);
      }
      const truncated = raw.truncated === true || rawText.length > maxChars;
      const content = rawText.length > maxChars ? rawText.slice(0, maxChars) : rawText;
      return {
        type: 'window_text',
        source: raw.source??'ocr',
        reason: 'ok',
        stage: 'ok',
        content,
        truncated,
        maskedDraftCount: raw.maskedDraftCount ?? 0,
        inspectedCount,
        width,
        height,
        hwnd,
        processName,
        latencyMs: Math.max(0, Math.round(now() - start)),
      };
    } catch (err) {
      log(err instanceof Error ? err.message : String(err));
      return empty('error', '', 0, 0, undefined, 'probe_error');
    } finally {
      busy = false;
    }
  };
}

const defaultWindowOcrReader = createWindowOcrReader();

export function readActiveWindowOcr(options?: WindowOcrOptions): Promise<WindowOcrResult> {
  return defaultWindowOcrReader(options);
}
