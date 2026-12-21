import { spawn } from 'node:child_process';
import type { WindowIdentity } from './window-identity';
import type { SelectionActionReply } from './selection-actions';

// Run once per explicit draft. No keystrokes, clipboard, coordinates, send, or command-line user text.
export const WECHAT_DRAFT_SCRIPT=String.raw`
$ErrorActionPreference='Stop'
[Console]::InputEncoding=[Text.Encoding]::UTF8
[Console]::OutputEncoding=[Text.Encoding]::UTF8
Add-Type -AssemblyName UIAutomationClient,UIAutomationTypes,WindowsBase
Add-Type -TypeDefinition @'
using System;
using System.Runtime.InteropServices;
public static class LxDraft {
  [DllImport("user32.dll")] public static extern IntPtr GetForegroundWindow();
  [StructLayout(LayoutKind.Sequential)] struct Gui {
    public int size, flags; public IntPtr active, focus, capture, menu, move, caret;
    public int left, top, right, bottom;
  }
  [DllImport("user32.dll")] static extern bool GetGUIThreadInfo(uint t,ref Gui g);
  [DllImport("user32.dll")] static extern int GetWindowLongW(IntPtr h,int n);
  [DllImport("user32.dll")] static extern bool IsChild(IntPtr root,IntPtr child);
  [DllImport("user32.dll",CharSet=CharSet.Unicode)] static extern IntPtr SendMessageTimeoutW(
    IntPtr h,uint msg,IntPtr size,System.Text.StringBuilder data,uint flags,uint ms,out IntPtr result);
  // Some versions expose a native multiline Edit as a Pane with no ValuePattern.
  // Only the focused child can be used. Append at an empty caret without replacing existing text.
  public static string FillFocused(IntPtr root,IntPtr h,string text){
    uint pid,childPid;
    uint thread=GetWindowThreadProcessId(root,out pid);
    GetWindowThreadProcessId(h,out childPid);
    var g=new Gui{size=Marshal.SizeOf(typeof(Gui))};
    if(pid!=childPid || !IsChild(root,h) || !GetGUIThreadInfo(thread,ref g) || g.active!=root || g.focus!=h ||
      (GetWindowLongW(h,-16)&0x824)!=4)return "missing";
    IntPtr r;
    if(SendMessageTimeoutW(h,14,IntPtr.Zero,null,2,250,out r)==IntPtr.Zero)return "uncertain";
    if(r!=IntPtr.Zero)return "occupied";
    if(SendMessageTimeoutW(h,0xC2,new IntPtr(1),new System.Text.StringBuilder(text),2,250,out r)==IntPtr.Zero)return "uncertain";
    var b=new System.Text.StringBuilder(text.Length+2);
    return SendMessageTimeoutW(h,13,new IntPtr(b.Capacity),b,2,250,out r)!=IntPtr.Zero && b.ToString()==text?"ok":"uncertain";
  }
  [DllImport("user32.dll")] public static extern uint GetWindowThreadProcessId(IntPtr h, out uint p);
}
'@
function Check-Target($q){
  $h=[LxDraft]::GetForegroundWindow()
  if($h.ToInt64() -ne $q.hwnd){return $false}
  [uint32]$owner=0
  [void][LxDraft]::GetWindowThreadProcessId($h,[ref]$owner)
  if($owner -ne $q.pid){return $false}
  $p=[Diagnostics.Process]::GetProcessById($owner)
  return ($p.ProcessName -imatch '^(Weixin|WeChat)$' -and $p.StartTime.ToFileTimeUtc().ToString() -ceq $q.createdAt)
}
function Set-ChatDraft($q){
  if(!(Check-Target $q)){return 'changed'}
  $root=[System.Windows.Automation.AutomationElement]::FromHandle([IntPtr]([long]$q.hwnd))
  $title=$root.Current.Name
  $rect=$root.Current.BoundingRectangle
  $cond=New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Edit)
  $pane=New-Object System.Windows.Automation.PropertyCondition(
    [System.Windows.Automation.AutomationElement]::ControlTypeProperty,
    [System.Windows.Automation.ControlType]::Pane)
  $either=New-Object System.Windows.Automation.OrCondition($cond,$pane)
  $edits=$root.FindAll([System.Windows.Automation.TreeScope]::Descendants,$either)
  $target=$null
  foreach($edit in $edits){
    $v=$edit.Current
    if($v.ProcessId -ne $q.pid -or !$v.IsEnabled -or $v.IsOffscreen -or $v.IsPassword){continue}
    $label=$v.AutomationId+' '+$v.Name+' '+$v.ClassName
    if($label -imatch '搜索|search|密码|口令|支付|验证码|password'){continue}
    $native=$v.ClassName -imatch '(?:^|\.)EDIT(?:\.|$)|^RichEdit'
    if(!$native -and $v.ControlType -ne [System.Windows.Automation.ControlType]::Edit){continue}
    if(!$native -and $label -inotmatch 'chatinput|chat_input|messageinput|消息输入|输入消息|聊天输入|输入框|send a message|type a message'){continue}
    if($v.BoundingRectangle.IsEmpty -or $v.BoundingRectangle.Top -lt ($rect.Top+$rect.Height*0.4)){continue}
    if($null -ne $target){return 'ambiguous'}
    $target=$edit
  }
  if(!$target){return 'missing'}
  if(!(Check-Target $q) -or $root.Current.Name -cne $title -or $target.Current.IsOffscreen){return 'changed'}
  $pattern=$null
  if(!$target.TryGetCurrentPattern([System.Windows.Automation.ValuePattern]::Pattern,[ref]$pattern)){
    if($target.Current.ClassName -inotmatch '(?:^|\.)EDIT(?:\.|$)|^RichEdit'){return 'missing'}
    return [LxDraft]::FillFocused([IntPtr]([long]$q.hwnd),[IntPtr]$target.Current.NativeWindowHandle,$q.text)
  }
  if($pattern.Current.IsReadOnly){return 'missing'}
  if($pattern.Current.Value.Length -ne 0){return 'occupied'}
  $pattern.SetValue($q.text)
  if((Check-Target $q) -and $root.Current.Name -ceq $title -and $pattern.Current.Value -ceq $q.text){return 'ok'}
  return 'uncertain'
}
try{Set-ChatDraft ([Console]::In.ReadLine()|ConvertFrom-Json)}catch{'uncertain'}
`;

export async function writeWeChatDraft(text:string,signal:AbortSignal,expected:WindowIdentity):Promise<SelectionActionReply>{
  const unknown={ok:false,message:'未能核实草稿，请检查微信输入框。没有执行发送。'};
  if(process.platform!=='win32'||!text.trim()||text.length>500||/[\r\n\0]/.test(text)||signal.aborted)return unknown;
  return new Promise(resolve=>{
    const child=spawn('powershell.exe',['-NoProfile','-NonInteractive','-STA','-EncodedCommand',
      Buffer.from(WECHAT_DRAFT_SCRIPT,'utf16le').toString('base64')],{windowsHide:true,timeout:4500,signal,stdio:['pipe','pipe','ignore']});
    let output='';
    child.stdout.setEncoding('utf8');
    child.stdout.on('data',chunk=>{output=(output+chunk).slice(0,80)});
    child.on('error',()=>resolve(unknown));
    child.stdin.on('error',()=>resolve(unknown));
    child.on('close',()=>{
      switch(output.replace(/^\uFEFF/,'').trim()){
        case 'ok':return resolve({ok:true,message:'已核对微信草稿，未发送。'});
        case 'occupied':return resolve({ok:false,message:'微信输入框已有内容，已保留原稿。'});
        case 'changed':return resolve({ok:false,message:'请先停留在目标微信聊天窗口，未写入。'});
        case 'ambiguous':case 'missing':return resolve({ok:false,message:'没有找到唯一可写的微信消息框，未写入。'});
        default:resolve(unknown);
      }
    });
    child.stdin.end(JSON.stringify({...expected,text})+'\n');
  });
}
