import {execFile} from 'node:child_process';
import {lstat,realpath} from 'node:fs/promises';
import path from 'node:path';
import {DriverError} from './driver';

// Never interpolate a dictated path or enumerate background selections.
const SCRIPT=`$ErrorActionPreference='Stop'
[Console]::OutputEncoding=[Text.Encoding]::UTF8
Add-Type -Namespace Lx -Name W -MemberDefinition @'
[DllImport("user32.dll")] public static extern System.IntPtr GetForegroundWindow();
'@
$fg=[Lx.W]::GetForegroundWindow().ToInt64()
if($fg -eq 0){exit}
$shell=New-Object -ComObject Shell.Application
$views=@($shell.Windows()|Where-Object {[int64]$_.HWND -eq $fg})
if($views.Count -ne 1){exit}
$items=$views[0].Document.SelectedItems()
$n=[int]$items.Count
$file=''
$allowed=$false
if($n -eq 1 -and $items.Item(0).IsFileSystem){
  $file=[string]$items.Item(0).Path
  if($file -match '^[a-zA-Z]:[\\\\]' -and $file.Substring(2) -notmatch ':' -and [IO.DriveInfo]::new([IO.Path]::GetPathRoot($file)).DriveType -eq 'Fixed'){
    $entry=Get-Item -LiteralPath $file -Force
    $allowed=(!$entry.PSIsContainer -and (($entry.Attributes -band 1030) -eq 0))
    $dir=$entry.Directory
    while($allowed -and $dir -and $dir.Parent){
      if(($dir.Attributes -band 1030) -ne 0){$allowed=$false}
      $dir=$dir.Parent
    }
  }
}
if([Lx.W]::GetForegroundWindow().ToInt64() -ne $fg){exit}
@{foreground=$fg;count=$n;file=$file;allowed=$allowed;documents=[Environment]::GetFolderPath('MyDocuments')}|ConvertTo-Json -Compress`;

const fail=(m:string):never=>{throw new DriverError(m+'，没有打开。')};
const secret=/^(?:AppData|Windows|Program Files(?: \(x86\))?|ProgramData|Recovery|System Volume Information)$|密码|令牌|私钥|助记词|验证码|凭据|秘钥|密钥|证书|secret|credential|token|password|api[-_ ]?key/i;
const within=(root:string,file:string)=>{
  if(!root||!path.isAbsolute(root))return false;
  const relative=path.relative(root,file);
  return !!relative&&!path.isAbsolute(relative)&&!relative.split(path.sep).some(p=>!p||p.startsWith('.')||secret.test(p));
};
type Snapshot={foreground:number;count:number;file:string;allowed:boolean;documents:string};
export type Picked={file:string;name:string};

async function query():Promise<Row[]>{
  const ps=path.join(process.env.SystemRoot||'C:\\Windows','System32','WindowsPowerShell','v1.0','powershell.exe');
  const data=await new Promise<string>((resolve,reject)=>{
    execFile(ps,['-NoProfile','-NonInteractive','-STA','-Command',SCRIPT],
      {encoding:'utf8',timeout:6000,windowsHide:true,maxBuffer:65536},
      (err,out)=>err?reject(new DriverError('无法核实前台选区，没有打开。')):resolve(out));
  });
  let row:Snapshot;
  try{row=JSON.parse(data.replace(/^\uFEFF/,'').trim())}catch{return fail('请先在前台资源管理器选中一份文本文件')}
  if(!row?.foreground||!Number.isInteger(row.count))return [];
  if(row.count===1&&!row.allowed)return fail('选中项须为本机非隐藏普通文本');
  return [{foreground:true,hwnd:row.foreground,count:row.count,paths:row.count===1?[row.file]:[],documents:row.documents}];
}
export type Row={foreground:boolean;hwnd:number;count:number;paths:string[];documents?:string};
export async function pickOnce(rows:Row[],root:string){
  const front=rows.filter(r=>r.foreground&&r.hwnd);
  if(front.length!==1)return fail(front.length?'前台有多个选区':'前台没有可核对的选中项');
  const row=front[0];
  if(row.count!==1||row.paths.length!==1)return fail(row.count>1?'选中了多件文件':'没有选中文件');
  const file=row.paths[0];
  if(!file||!/^[a-z]:\\/i.test(file)||file.slice(2).includes(':'))return fail('仅支持本机普通文本');
  const name=path.basename(file);
  if(name.startsWith('.')||secret.test(name))return fail('文件名不适合语音打开');
  if(path.dirname(file).split(path.sep).some(x=>secret.test(x)))return fail('选中项在系统或凭据目录里');
  if(name.length>120||!/\.(txt|md|log|csv|json)$/i.test(name))return fail('只打开普通文本文件');
  const roots=[root,row.documents||''];
  if(!roots.some(r=>within(r,file)))return fail('不在你的目录范围内，仅支持桌面或文档目录');
  const meta=await lstat(file).catch(()=>null);
  if(!meta?.isFile()||meta.isSymbolicLink()||meta.size>8388608||meta.nlink!==1)return fail('选区无效或文件过大');
  const real=await realpath(file).catch(()=>'');
  if(real.toLowerCase()!==file.toLowerCase())return fail('选区实际路径不匹配');
  return {file,name,foreground:row.hwnd,id:meta.dev+'-'+meta.ino,mtime:meta.mtimeMs};
}
export async function readSelection(root:string,lookup:()=>Promise<Row[]>=query):Promise<Picked>{
  const first=await pickOnce(await lookup(),root),second=await pickOnce(await lookup(),root);
  if(first.file!==second.file||first.foreground!==second.foreground||first.id!==second.id||first.mtime!==second.mtime)
    return fail('前台窗口或选区刚刚变了');
  return {file:second.file,name:second.name};
}