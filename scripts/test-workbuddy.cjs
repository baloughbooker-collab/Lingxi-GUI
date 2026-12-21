// Actual CO-064 doc region frames, only the synthetic sample. No live desktop, audio or clipboard.
const fs=require('fs'),assert=require('node:assert/strict'),path=require('path'),{buildSync}=require('esbuild')
const folder=path.join(__dirname,'fixtures','workbuddy')
const js=buildSync({stdin:{contents:['desktop/window-ocr','desktop/selection-drag','desktop/realtime-focus','desktop/selection-grabber'].map(x=>'export * from "./electron/main/'+x+'"').join('\n'),resolveDir:process.cwd()},platform:'node',format:'cjs',bundle:true,packages:'external',write:false}).outputFiles[0].text
const mod={exports:{}};new Function('module','require',js)(mod,require)
const api=mod.exports
const test=require('node:test')
const source='WorkBuddy-app.exe'
const info={hwnd:100,pid:20,windowTitle:'WorkBuddy',processName:source}
const raw={...info,kind:'none',reason:'uia_unsupported',uiaVerifiedUnsupported:true,controlType:'ControlType.Document',editable:false}
for(const reason of ['uia_unsupported','no_selection']){
 test('use only local document highlight before clipboard '+reason,async()=>{
 let copied=0,looked=0
 const grab=api.createSelectionGrabber({query:async()=>({...raw,reason})})
 const v=await grab({allowClipboardFallback:false,allowDocumentHighlight:true,
  clipboardFallbackRunner:async()=>{copied++;throw Error('clipboard')},
  documentBackend:{query:async()=>{looked++;return {...info,kind:'window_text',content:'天空晴朗可以出发',reason:'ok'}}}})
 assert.equal(copied,0);assert.equal(looked,1);assert.equal(v.source,'highlight')
 })
}
test('plain probes, passwords, other apps and edit controls cannot use the document route',async()=>{
 for(const [change,allowed] of [[{},false],[{isPassword:true},true],[{processName:'notepad.exe'},true],[{controlType:'ControlType.Edit',editable:true},true]]){
  let calls=0
  const v=await api.createSelectionGrabber({query:async()=>({...raw,...change})})({allowClipboardFallback:false,allowDocumentHighlight:allowed,documentBackend:{query:async()=>{calls++}}})
  assert.equal(calls,0);assert.equal(v.type,'none')
 }
 for(const ct of ['ControlType.Pane','ControlType.Custom','ControlType.Group']){
  let calls=0
  const v=await api.createSelectionGrabber({query:async()=>({...raw,controlType:ct})})({allowClipboardFallback:false,allowDocumentHighlight:true,documentBackend:{query:async()=>{calls++;return {...info,kind:'window_text',content:'第一句：青松散步于晨光之中。',reason:'ok'}}}})
  assert.equal(calls,1);assert.equal(v.type,'text');assert.equal(v.source,'highlight')
 }
})
test('unsupported native selection is not proof of empty text',()=>{
 const f=api.describeFocus(2,{hwnd:100,pid:20,createdAt:'100'}, {...raw,type:'none'},()=>({x:3,y:6}))
 assert.match(f.text,/"selection":"unknown"/)
})
test('blurred, switched, or conflicting selection never becomes an instruction',async()=>{
 for(const change of [{pid:30},{hwnd:109},{truncated:true},{content:'密码：abc12345'},{kind:'none',reason:'window_changed'}]){
  const grab=api.createSelectionGrabber({query:async()=>raw})
  const result=await grab({allowClipboardFallback:true,documentBackend:{query:async()=>({...info,kind:'window_text',content:'前台文字',reason:'ok',...change})}})
  assert.equal(result.type,'none')
 }
})
for(const stage of ['doc_unavailable','doc_band_missing','doc_text_unverified']){
 test('document stage survives local capture '+stage,async()=>{
  const grab=api.createSelectionGrabber({query:async()=>raw})
  const v=await grab({allowDocumentHighlight:true,documentBackend:{query:async()=>({kind:'none',reason:'empty',stage})}})
  assert.equal(v.type,'none');assert.equal(v.documentStage,stage)
  assert.equal(v.reason,stage==='doc_unavailable'?'no_selection':'uia_unsupported')
  assert.ok(api.WINDOW_OCR_PROBE_SCRIPT.includes("stage='"+stage+"'"))
 })
}
if(process.platform==='win32'){
 const ps=api.WINDOW_OCR_PROBE_SCRIPT.split('function Handle-OcrQuery')[0]+'\n'+fs.readFileSync(path.join(folder,'replay.ps1'),'utf8').replace(/^\uFEFF/,'')
 const run=require('child_process').spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-STA','-Command','& ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))))'],{cwd:folder,encoding:'utf8',input:Buffer.from(ps).toString('base64')+'\n',timeout:19000,windowsHide:true})
 assert.equal(run.status,0,run.stderr.slice(0,600))
 const got=JSON.parse(run.stdout.trim())
 for(const [key,line] of [['a','第一句：青松散步于晨光之中。'],['b','第二句：白鹭起飞掠过湖面。']]){
  for(const [start,n] of [[4,2],[4,4],[4,6],[0,3],[0,4],[4,8]]){
   const id='partial_'+key+start+'_'+n
   test(id,()=>assert.equal(got[id],line.slice(start,start+n)))
  }
 }
 for(const [key,expected] of Object.entries({msgBai:'白鹭起飞',msgHong:'红船启航',msgClear:'',native:'白鹭起飞',near0:'青松散步',near1:'白鹭起飞',near2:'',sameNear:false,drag_a:'第一句：青松散步于晨光之中。',drag_b:'第二句：白鹭起飞掠过湖面。',drag_clear:'',drag_short:'',drag_miss:'',area:'0,0,200,200|200,0,200,200|0,0,400,100|0,100,400,100|100,50,200,100|0,0,200,100|200,0,200,100|0,100,200,100|200,100,200,100',z75_a:'第一句：青松散步于晨光之中。',z75_b:'第二句：白鹭起飞掠过湖面。',z75_clear:'',z150_a:'第一句：青松散步于晨光之中。',z150_b:'第二句：白鹭起飞掠过湖面。',z150_clear:'',invalid:0,fresh:true,a:'第一句：青松散步于晨光之中。',b:'第二句：白鹭起飞掠过湖面。',c:'青松散步于晨光之中。',clear:'',swapped:false,ambiguous:'',changed:'',numeric:'',cross:'春风吹过，院前花草轻轻摇曳。',repeated:'',wrong:'',unbound:'',missing:'',dup_exact:'',dup_prefix_partial:'',unique_control:'第一句：青松散步于晨光之中。',scale_075:'第一句：青松散步于晨光之中。',scale_150:'第一句：青松散步于晨光之中。'})){
  test('real frame or control '+key,()=>assert.equal(got[key],expected))
 }
}

for(const ct of ['Window','Document','Pane','Edit']){
 test('bounded drag for '+ct,async()=>{
 const drag={hwnd:100,x:12,y:40,endX:135,endY:41}
 let seen
 const grab=api.createSelectionGrabber({query:async()=>({...raw,controlType:'ControlType.'+ct,reason:'no_selection',editable:ct==='Edit'})})
 await grab({allowDocumentHighlight:true,drag,documentBackend:{query:async req=>{seen=req.drag;return {kind:'none',reason:'empty'}}}})
 assert.deepEqual(seen,ct==='Edit'?undefined:drag)
 })
}

test('drag expires on click, focus change, timeout and session end',()=>{
 const track=new api.DragTracker()
 const pt={hwnd:12,x:3,y:6}
 const drag=()=>{track.sample(true,pt,1);track.sample(false,{...pt,x:120},60)}
 drag();assert.equal(track.read(62).endX,120)
 track.sample(true,pt,63);assert.equal(track.read(64),undefined)
 track.sample(false,pt,65);assert.equal(track.read(66),undefined)
 drag();track.sample(false,{...pt,hwnd:17},61);assert.equal(track.read(62),undefined)
 drag();assert.equal(track.read(40000),undefined)
 drag();track.stop();assert.equal(track.read(64),undefined)
})

if(process.platform==='win32'){
 // Exercise actual crop, labels bypass, OCR and recapture with two fixture panels.
 const ps=api.WINDOW_OCR_PROBE_SCRIPT.split('[Console]::Out.WriteLine(\'{"ready"')[0].replaceAll('[LxOcr.Win32]::PrintWindow($fg.raw, $hdc, 2)','Draw-Fixture $hdc').replaceAll('[LxOcr.Win32]::PrintWindow($fg.raw,$hdc,2)','Draw-Fixture $hdc')+String.raw`
function Get-FgInfo {return @{pid=102;hwnd=103;proc='WorkBuddy-app.exe';visible=$true;hasRect=$true;width=920;height=95;left=0;top=0;affinity=0;title='fixture'}}
function Inspect-WindowControls {return @{drafts=@()}}
function Get-SelectedDocument {return 'native_focus'}
function Read-Labels($fg,$ctrl,$limit,$area){
 if(!$area){return 'never read outside'}
 if(!$script:labelsEnabled){return ''}
 foreach($x in 20,450,510){
   if(Test-LabelInsideArea $area $x 12 100 30){"label-$x"}
 }
}
function Draw-Fixture($dc){
 $g=[Drawing.Graphics]::FromHdc($dc)
 $g.Clear([Drawing.Color]::White)
 foreach($k in 'a','b'){
  $i=[Drawing.Bitmap]::new((Resolve-Path "chat_$k.png").Path)
  $g.DrawImageUnscaled($i,$(if($k -eq 'a'){0}else{460}),0)
  $i.Dispose()
 }
 $g.Dispose()
 return $true
}
Initialize-DocumentReader
$check=[Drawing.Bitmap]::new((Resolve-Path 'chat_a.png').Path)
$brush=[Drawing.Graphics]::FromImage($check)
$brush.FillRectangle([Drawing.Brushes]::Black,30,62,60,12)
$brush.Dispose()
if(![LxHighlight]::InverseLine($check)){'extra preserved'}
$check.Dispose()
foreach($area in 'left','right','bad','drag'){
 $req=@{id=2;area=$area}
 if($area -eq 'drag'){$req=@{id=3;drag=@{hwnd=103;x=27;y=33;endX=236;endY=33};docHwnd=103}}
 $r=Handle-OcrQuery $req
 "$area $($r.reason) $($r.content -replace ' ' ,'')"
}
$script:labelsEnabled=$true
foreach($area in 'left','right','lower'){
 $r=Handle-OcrQuery @{id=4;area=$area}
 "$area labels $($r.source) $($r.content)"
}
`
if(ps.includes('while ($true)')||ps.includes('::PrintWindow('))throw Error('unsafe')

 assert(!ps.includes('while ($true)')&&!ps.includes('::PrintWindow('))
 const run=require('child_process').spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-STA','-Command','& ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))))'],{cwd:folder,encoding:'utf8',input:Buffer.from(ps).toString('base64')+'\n',timeout:15000,windowsHide:true})
 assert.equal(run.status,0,run.stderr.slice(0,240))
 for(const expected of ['extra preserved','left ok 第一句：青松散步于晨光之中。','right ok 第二句：白鹭起飞掠过湖面。','bad unsupported','drag ok 第一句：青松散步于晨光之中。']){
   test('two columns '+expected.split(' ')[0],()=>assert.ok(run.stdout.trim().split(/\r?\n/).map(x=>x.trim()).includes(expected),run.stdout))
 }
 for(const [side,x] of [['left',20],['right',510]])test('only fully contained accessible labels on '+side,()=>{
   assert.ok(run.stdout.split(/\r?\n/).includes(side+' labels uia label-'+x))
   assert.doesNotMatch(run.stdout,/label-450|lower labels uia/)
 })
}

if(process.platform==='win32')test('drag band remains on one row and inconsistent OCR is never returned',()=>{
 const run=require('child_process').spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-File',path.join(folder,'band-check.ps1'),'-Snapshot',process.cwd()],{windowsHide:true,encoding:'utf8',timeout:15000})
 assert.equal(run.status,0,run.stdout+run.stderr)
})

 if(process.platform==='win32')test('Crop keeps single-line band when left glyph ink shifts leftAt inward',()=>{
 const ps=api.WINDOW_OCR_PROBE_SCRIPT.split('function Handle-OcrQuery')[0]+'\nInitialize-DocumentReader\n$bmp=[Drawing.Bitmap]::new(300,180)\ntry{\n $g=[Drawing.Graphics]::FromImage($bmp);$g.Clear([Drawing.Color]::White);$g.Dispose()\n $blue=[Drawing.Color]::FromArgb(187,212,255);$ink=[Drawing.Color]::FromArgb(101,111,127)\n for($y=110;$y -le 123;$y++){for($x=50;$x -le 124;$x++){$bmp.SetPixel($x,$y,$(if($y -eq 114 -and $x -lt 80){$ink}else{$blue}))}}\n $crop=[LxHighlight]::Crop($bmp,7,20,90,260,170,$true)\n if(-not $crop){throw "crop_null"}\n Write-Output ("CROP_OK:"+$crop.Width+"x"+$crop.Height)\n $crop.Dispose()\n}finally{$bmp.Dispose()}\n'
 const run=require('child_process').spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-STA','-Command','& ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))))'],{encoding:'utf8',input:Buffer.from(ps).toString('base64')+'\n',timeout:15000,windowsHide:true})
 assert.equal(run.status,0,run.stdout+run.stderr)
 assert.match(run.stdout,/CROP_OK:/)
})

if(process.platform==='win32')test('r39 offline regressions: shape-similar, white-on-blue chat, 75% substring, and empty controls',()=>{
 const collab=folder.replaceAll("'","''")
 const ps=api.WINDOW_OCR_PROBE_SCRIPT.split('function Handle-OcrQuery')[0]+`
Add-Type -AssemblyName System.Drawing
Initialize-DocumentReader
$paras=[string[]]@('CROSS-TEST-TAG 无隐私测试文档','第一句：红船停泊在河岸旁边。','第二句：雨滴落在绿色荷叶。','不是红船停泊在河岸旁边。')
$r1=[SelectionLines]::MatchText([string[]]@('雨滴落在绿色苻叶'),$paras,9)
$rNeg=[SelectionLines]::MatchText([string[]]@('有是红船停泊在河岸旁边'),$paras,12)
$rEmpty=[SelectionLines]::MatchText([string[]]@(''),$paras,9)
$blank=[Drawing.Bitmap]::new(160,40)
$g=[Drawing.Graphics]::FromImage($blank);$g.Clear([Drawing.Color]::White);$g.Dispose()
$rBlankDrag=Read-DragBand $blank
$blank.Dispose()
$c2=[Drawing.Bitmap]::FromFile('${collab.replace(/\\/g,'\\\\')}\\co064_200w_8_chat2.png')
$rChat2=Read-DragBand $c2
$c2.Dispose()
$c2Live=[Drawing.Bitmap]::FromFile('${collab.replace(/\\/g,'\\\\')}\\co064_r39_8_chat2.png')
$bandLive=[LxHighlight]::Drag($c2Live,21,57,220,57)
$c2Live.Dispose()
$rChat2Live=if($bandLive){try{Read-DragBand $bandLive}finally{$bandLive.Dispose()}}else{''}
Write-Output ("R1="+$r1)
Write-Output ("RNEG="+$rNeg)
Write-Output ("REMPTY="+$rEmpty)
Write-Output ("RBLANK="+$rBlankDrag)
Write-Output ("RCHAT2="+$rChat2)
Write-Output ("RCHAT2LIVE="+$rChat2Live)
`
 const run=require('child_process').spawnSync('powershell.exe',['-NoProfile','-NonInteractive','-STA','-Command','& ([ScriptBlock]::Create([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))))'],{encoding:'utf8',input:Buffer.from(ps).toString('base64')+'\n',timeout:15000,windowsHide:true})
 assert.equal(run.status,0,run.stdout+run.stderr)
 const lines=run.stdout.trim().split(/\r?\n/)
 assert.ok(lines.includes('R1=：雨滴落在绿色荷叶'),run.stdout)
 assert.ok(lines.includes('RNEG='),run.stdout)
 assert.ok(lines.includes('REMPTY='),run.stdout)
 assert.ok(lines.includes('RBLANK='),run.stdout)
 const chatLine=lines.find(l=>l.startsWith('RCHAT2='))||''
 assert.match(chatLine,/明天红船启航，随后驶过/)
 assert.doesNotMatch(chatLine,/i\s*寸|复制/)
 const chatLive=lines.find(l=>l.startsWith('RCHAT2LIVE='))||''
 assert.equal(chatLive,'RCHAT2LIVE=明天红船启航，随后驶过河湾')
})
