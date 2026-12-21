// Offline only. Load the same frozen main bundle as CO-036.
const path=require('path'),assert=require('assert/strict'),test=require('node:test')
function register(api){
const {createHarness,wait,WIN_DOC,deferred}=require('./fixtures/selection-harness.cjs')
const proc='WorkBuddy-app.exe',title='sample.docx',text='订单12日',other='订单21日'
for(const [label,reason,change,want] of [
 ['UIA empty','no_selection',{},true],['clipboard busy','uia_unsupported',{},true],
 ['ownership conflict','uia_unsupported',{conflict:true},true],['no mark','no_selection',{empty:true}],
 ['different pid','no_selection',{pid:31}],['different title','no_selection',{windowTitle:'other'}],
 ['password','password_field',{}],['action only','no_selection',{action:true}],['truncated','no_selection',{truncated:true}],
 ['canceled','no_selection',{abort:true}],['UIA text','ok',{uia:true},true]
])test(label,async()=>{
 let writes=0,reads=0
 const ctrl=new AbortController()
 const grab=api.createSelectionGrabber({query:async()=>({kind:change.uia?'text':'none',reason,text:change.uia?text:'',processName:proc,windowTitle:title,controlType:'ControlType.Document',hwnd:9,pid:30,uiaVerifiedUnsupported:true})})
 const result=await grab({signal:ctrl.signal,allowClipboardFallback:!change.action,
   clipboardFallbackRunner:async()=>{writes++;return {type:'none',reason:change.conflict?'clipboard_changed':'clipboard_busy'}},
   documentBackend:{query:async opts=>{reads++;assert.equal(opts.docHwnd,9);if(change.abort)ctrl.abort()
    return {kind:'window_text',reason:'ok',content:change.empty?'':text,processName:proc,windowTitle:title,hwnd:9,pid:30,...change}}}})
 assert.equal(result.content,want?text:undefined)
 assert.equal(writes,0)
 assert.equal(reads,change.uia||change.action||reason==='password_field'?0:1)
})
for(const mode of ['equal','repeat','empty','late','stop','before-tool','after-grab'])test(mode,async()=>{
 let page='A',value=text,count=0
 const gate=deferred()
 const h=createHarness(api,{getWindowIdentity:()=>({...WIN_DOC,pageId:page}),verifyReadIntent:async()=>({decision:'selection',matched:true,reason:'ok',latencyMs:1}),
 grabSelection:async()=>{const selected=value
 if(++count===1&&['late','stop'].includes(mode))await gate.promise
 if(mode==='after-grab')page='B'
 return {type:selected?'text':'none',reason:selected?'ok':'no_selection',source:'uia',hwnd:WIN_DOC.hwnd,windowTitle:title,processName:'notepad.exe',content:selected,truncated:false,latencyMs:1}}})
 await h.orch.startSession({wakeReply:false})
 const p=h.provider
 const ask=async id=>{
  p.emit('speech_started');p.emit('transcript','user','帮我解释一下选中的这段文档',true)
  if(mode==='before-tool'){await wait(5);page='B'}
  p.emit('tool_call',id,'see',{scope:'selection'});await wait(50)
 }
 try{
  await ask('one')
  if(['before-tool','after-grab'].includes(mode)){assert.ok(!p.outboundBlob().includes(text));return}
  if(mode==='stop'){p.emit('transcript','user','停止读取',true);gate.resolve();await wait(40);assert.ok(!p.outboundBlob().includes(text));return}
  if(mode!=='late'){assert.ok(p.outboundBlob().includes(text));p.emit('response_done');await wait(20)}
  const n=p.toolResults.length
  value=mode==='empty'?'':mode==='repeat'?text:other
  await ask('two');gate.resolve();await wait(40)
  const reply=JSON.stringify(p.toolResults.slice(n))
  assert.equal(count,2)
  if(value)assert.ok(reply.includes(value),reply)
  if(mode!=='repeat')assert.ok(!reply.includes(text),reply)
  if(mode==='late')assert.ok(!h.allTranscriptText().includes(text))
 }finally{gate.resolve();await h.orch.stopSession()}
})

}
module.exports=register
if(require.main===module)register(require(path.resolve(process.argv[2])))
