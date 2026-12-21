// Run the bundled Windows OCR code with synthetic pixels and an ephemeral DOCX.
const fs=require('fs'),path=require('path'),assert=require('assert/strict')
function fromBundle(){
const file=path.resolve(process.argv[2]),src=fs.readFileSync(file,'utf8')
const script=Function('require','__filename','__dirname','module',src.slice(0,src.lastIndexOf('// electron/main/index.ts\nvar WIN_WIDTH'))+'\nreturn WINDOW_OCR_PROBE_SCRIPT')(id=>id==='electron'?{}:require(id),__filename,__dirname,{exports:{}})
return script
}
function run(script){
const code=script.slice(0,script.indexOf('[Console]::Out.WriteLine(\'{"ready"'))+String.raw`
$ErrorActionPreference='Stop'
Initialize-DocumentReader
Add-Type -AssemblyName System.IO.Compression.FileSystem
$text='请在周五之前提交订单并核对日期'
$file=Join-Path ([IO.Path]::GetTempPath()) (([Guid]::NewGuid().ToString())+'.docx')
try{
 $z=[IO.Compression.ZipFile]::Open($file,'Create')
 $w=[IO.StreamWriter]::new($z.CreateEntry('word/document.xml').Open())
 $w.Write('<w:document xmlns:w="urn:test"><w:p><w:r><w:t>'+$text+'</w:t></w:r></w:p></w:document>')
 $w.Dispose();$z.Dispose()
 $img=[Drawing.Bitmap]::new(900,460,[Drawing.Imaging.PixelFormat]::Format32bppArgb)
 $mark=@{file=$file;stamp=(Get-Item -LiteralPath $file).LastWriteTimeUtc.Ticks;count=$text.Length;rect=[Drawing.Rectangle]::new(0,0,900,460)}
 $fg=@{left=0;top=0}
 foreach($size in @(18,12)){
  $g=[Drawing.Graphics]::FromImage($img)
  $g.Clear([Drawing.Color]::White)
  $font=[Drawing.Font]::new('Microsoft YaHei',$size,[Drawing.FontStyle]::Regular,[Drawing.GraphicsUnit]::Pixel)
  $blue=[Drawing.SolidBrush]::new([Drawing.Color]::FromArgb(184,212,255))
  $g.FillRectangle($blue,110,164,[int]$g.MeasureString($text,$font).Width+4,$size+12)
  $g.DrawString($text,$font,[Drawing.Brushes]::Black,112,169)
  $g.Dispose();$font.Dispose();$blue.Dispose()
  $cut=Get-Highlight $img $fg $mark
  if(!$cut){throw "no highlight $size"}
  $v=Read-MarkedWord $img $cut.Tag $mark
  if($v -cne $text){throw "OCR mismatch $size $v"}
  $other=Get-Highlight $img $fg $mark
  if(![LxHighlight]::Same($cut,$other)){throw 'changed'}
  $other.Dispose();$cut.Dispose()
  Write-Output "OCR exact $size"
 }
 $g=[Drawing.Graphics]::FromImage($img);$g.Clear([Drawing.Color]::White);$g.Dispose()
 if(Get-Highlight $img $fg $mark){throw 'blank accepted'}
 $img.Dispose()
 Write-Output 'blank rejected'
 $source='请在12日之前提交订单并核对日期'
 $failures=0
 foreach($seen in @('请在21日之前提交订单核对日期','请在12日之前提交订单并核对日期','请在日之前提交订单并核对日期','请在112日之前提交订单核对日期')){
  $match=[SelectionLines]::MatchText([string[]]@($seen),[string[]]@($source),15)
  Write-Output "$seen => $match"
  if(($seen -eq $source) -ne ($match -eq $source)){$failures++}
 }
 if($failures){throw "numeric mismatch $failures"}
}finally{if(Test-Path -LiteralPath $file){Remove-Item -LiteralPath $file}}
`
const r=require('child_process').spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-STA','-Command','& ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))))'],{encoding:'utf8',input:Buffer.from(code).toString('base64')+'\n',timeout:15000,windowsHide:true})
console.log(r.stdout,r.stderr?.slice(0,700))
assert.equal(r.status,0);assert.match(r.stdout,/blank rejected/)

}
module.exports=run
if(require.main===module)run(fromBundle())
