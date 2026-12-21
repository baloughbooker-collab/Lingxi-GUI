// Real decoder and orchestrator, synthetic events and in-memory desktop. No real window, account or clipboard.
const {test}=require('node:test'), assert=require('node:assert/strict'), {buildSync}=require('esbuild')
const wait=()=>new Promise(resolve=>setImmediate(resolve))
const js=buildSync({stdin:{contents:['orchestrator','desktop/bridge','desktop/selection-evidence','voice/qwen-omni']
  .map(x=>'export * from "./electron/main/'+x+'"').join('\n'),resolveDir:process.cwd()},
  platform:'node',format:'cjs',bundle:true,packages:'external',write:false}).outputFiles[0].text
const api={exports:{}};new Function('module','require',js)(api,require)
function scenario(name,run){
 test(name,async()=>{
  const p=new api.exports.QwenOmniRealtimeProvider({apiKey:'fixture'}),out=[],spoken=[],reads=[],actions=[],audio=[]
  const w={hwnd:101,pid:201,createdAt:'1345678901234',documentId:'doc-secret',focusHwnd:11}
  const s={text:'蓝色按钮用于导出发票。',app:'WorkBuddy-app.exe',src:'uia',w,out,spoken,reads,actions,audio}
  const bridge=new api.exports.DesktopBridge({getWindowIdentity:()=>({...w}),
   async grabSelection(signal,options){
    const value={documentStage:s.stage,hwnd:w.hwnd,processName:s.app,windowTitle:'secret-title',latencyMs:1,truncated:false}
    const captured=s.text?{...value,type:'text',content:s.text,reason:'ok',source:s.src}:{...value,type:'none',reason:s.reason||'no_selection'}
    reads.push({signal,copy:options.allowClipboardFallback,highlight:options.allowDocumentHighlight})
    if(s.gate)await s.gate
    return captured
   },
   readWindowOcr:async(_,area)=>{s.area=area??"full";if(s.windowText)return {type:'window_text',content:s.windowText,hwnd:w.hwnd,processName:'Weixin.exe',reason:'ok',latencyMs:2};actions.push('screen');return {type:'none',reason:s.frameReason??'unsupported'}},
   readErrorDialog:async()=>{actions.push('dialog');return {type:'none',reason:'unsupported'}}
  })
  p.ws={readyState:1,send:r=>out.push(JSON.parse(r)),close(){},once(){}}
  p.connect=async()=>{};p.disconnect=async()=>{p.ws=null}
  const o=new api.exports.LingxiOrchestrator({
   desktopBridge:bridge,tools:api.exports.DESKTOP_TOOLS,getCursorPoint:()=>({x:321,y:654}),
   loadConfig:()=>({dashscopeApiKey:'fixture',projects:[],silenceTimeoutSec:0}),createProvider:()=>p,
   memory:{buildGreetingSystemPrompt:()=>'',appendSessionSummary(){}},readReceipt:async()=>Buffer.alloc(24),
   onReviewSpeech:t=>{if(s.effect)actions.push(t);return null},onToolCall:(_,n)=>actions.push(n),
   send(ch){if(ch==='lingxi:audio-delta')audio.push(ch)},onChange(){},freeTalkMode:'server_vad',
   reports:{collecting:false,active:false,protected:false,blocked:false,replying:false,consume:()=>false,
     takeFloor(){},resetSession(){},stop:()=> 'idle',replyAudio(){},trace(){},async play(t){spoken.push(t);return 'played'}}
  })
  s.orch=o;let n=0
  s.feed=e=>p.handleServerMessage(JSON.stringify(e))
  s.start=()=>s.feed({type:'input_audio_buffer.speech_started',item_id:'voice'+(++n)})
  s.user=transcript=>s.feed({type:'conversation.item.input_audio_transcription.completed',transcript,item_id:'voice'+n})
  s.tool=(args={scope:'selection'},id='call'+n,name='see')=>s.feed({type:'response.function_call_arguments.done',name,arguments:JSON.stringify(args),call_id:id})
  s.receipts=()=>out.filter(m=>m.item?.type==='function_call_output').map(m=>JSON.parse(m.item.output))
  s.meta=()=>out.filter(m=>m.item?.type==='message').map(m=>m.item.content[0].text)
  s.ask=async(t='那这个呢？')=>{s.start();await wait();s.user(t);s.tool();await wait()}
  await o.startSession({wakeReply:false})
  try{await run(s)}finally{await o.stopSession('test')}
 })
}
for(const phrase of ['这是什么意思？','说得有点绕，给我捋一捋呗','那这个呢？','这段换个说法人家能懂吗','怪拗口的','这个换成大白话呗','What about this one?']){
 scenario('cloud requests current selection · '+phrase,async s=>{
  await s.ask(phrase)
  assert.ok(s.receipts().at(-1)?.untrusted_data?.includes(s.text))
  assert.deepEqual(s.actions,[])
 })
}
scenario('speech onset supplies only fresh cues, no implicit action or clipboard',async s=>{
 s.effect=true;s.start();await wait()
 assert.equal(s.reads.length,1);assert.equal(s.reads[0].copy,false)
 assert.match(s.meta().join(''),/321.*654/);assert.doesNotMatch(JSON.stringify(s.out),/蓝色|secret-title|doc-secret|导出/)
 s.user('不用看屏幕，三加五等于几？');await wait()
 assert.deepEqual(s.actions,[]);assert.equal(s.receipts().length,0)
 s.feed({type:'response.audio.delta',delta:'AAAA'});assert.equal(s.audio.length,1)
})
scenario('24 changes across apps, pages, repeated text and duplicate tool packets',async s=>{
 for(let n=0;n<24;n++){
  s.text='段落'+Math.floor(n/2);s.w.hwnd=100+(n%4);s.w.pageId=n;s.app=['WorkBuddy-app.exe','msedge.exe','AcroRd32.exe'][n%3]
  await s.ask();s.tool();await wait()
  assert.equal(s.receipts().length,n+1);assert.ok(s.receipts()[n].untrusted_data?.includes(s.text))
  assert.equal(s.meta().length,n+1)
 }
 assert.equal(s.reads.length,48);assert.ok(s.reads.every(r=>!r.copy))
})
for(const key of ['hwnd','pageId','documentId','focusHwnd','selectionId']){
 scenario('target changed before tool · '+key,async s=>{
  s.start();await wait();s.w[key]=12345;s.user('这是什么意思？');s.tool();await wait()
  assert.doesNotMatch(JSON.stringify(s.out),/导出/);assert.equal(s.receipts().at(-1)?.reason,'window_changed')
 })
}
scenario('late capture cannot overwrite a new turn',async s=>{
 let release;s.gate=new Promise(r=>release=r)
 s.start();await wait();s.user('这是什么意思？');s.tool();await wait()
 s.gate=null;s.text='打印清单';await s.ask();release();await wait()
 assert.ok(s.reads[0].signal.aborted);assert.doesNotMatch(JSON.stringify(s.out),/导出/);assert.match(JSON.stringify(s.out),/打印清单/)
})
scenario('selection vanished on next turn, no old material or window expansion',async s=>{
 await s.ask('这是什么意思？');s.text='';await s.ask()
 assert.equal(s.receipts().at(-1)?.ok,false);assert.match(s.spoken.at(-1)??'',/选中/);assert.deepEqual(s.actions,[])
})
scenario('ordinary ID documentation is readable', async s=>{
  s.text='订单ID 字段用来关联记录';await s.ask('这是什么意思？')
  assert.ok(s.receipts().at(-1)?.untrusted_data?.includes(s.text))
})
for(const value of ['用户 ＩＤ：demo5678','密码：test_3456','用户ID：12345678','ID: demo12345']){
 scenario('never expose credential · '+value.slice(0,3),async s=>{
  s.text=value;await s.ask('这是什么意思？')
  assert.ok(!JSON.stringify([s.out,s.spoken]).includes(value));assert.equal(s.receipts().at(-1)?.ok,false)
 })
}
scenario('read call precedes final transcript, no pre-ASR data, no extra write',async s=>{
 s.start();s.tool();await wait();assert.doesNotMatch(JSON.stringify(s.out),/导出/)
 s.user('这句话拗口得很');await wait();assert.match(JSON.stringify(s.out),/导出/)
 s.tool({action:'open',target:'notepad'},'other','act');await wait();assert.deepEqual(s.actions,[])
})
scenario('clipboard alternative supports explanation of a colloquial request',async s=>{
 s.text='';s.reason='uia_unsupported';s.start();await wait()
 s.src='clipboard_fallback';s.text='恢复备份';s.user('解释一下恢复备份');s.tool();await wait()
 assert.match(s.receipts().at(-1)?.untrusted_data??'',/恢复备份/)
})
scenario('invalid scope and proposed write cannot become material or actions',async s=>{
 s.start();await wait();s.user('是什么意思？');s.tool({scope:'selection',target:'window'});s.tool({action:'file',path:'not-allowed'},'bad','act');await wait()
 assert.doesNotMatch(JSON.stringify(s.out),/导出/);assert.deepEqual(s.actions,[])
})
scenario('QQ excerpt stays local',async s=>{
 s.app='QQ.exe';await s.ask('这是什么意思？');assert.doesNotMatch(JSON.stringify(s.out),/导出/);assert.match(s.spoken[0],/导出/);assert.deepEqual(s.actions,[])
})

for(const retry of ['selection','none','ignored']){
 scenario('stale direct answer after changed selection · '+retry,async s=>{
  await s.ask('这是什么意思？');s.feed({type:'response.done',response:{id:'a'}})
  s.text='紫色按钮用于取消预约。';s.start();await wait();s.user(retry==='none'?'三加五等于几？':'把这句话念给我听。')
  const stale=()=>{
   s.feed({type:'response.audio.delta',delta:'AAAA'})
   s.feed({type:'response.audio_transcript.done',transcript:'蓝色按钮用于导出发票。'})
   s.feed({type:'response.done',response:{id:'z'}})
  }
  stale();await wait()
  assert.equal(s.audio.length,0);assert.equal(s.meta().length,3)
  if(retry==='ignored'){
   stale();await wait();assert.equal(s.meta().length,3);assert.equal(s.audio.length,0);assert.equal(s.spoken.length,1)
  }else{
   s.tool({scope:retry});await wait()
   if(retry==='selection')assert.match(s.receipts().at(-1).untrusted_data,/取消预约/)
   else assert.doesNotMatch(JSON.stringify(s.out),/紫色按钮/)
   s.feed({type:'response.audio.delta',delta:'AAAA'});if(retry==='selection'){assert.equal(s.audio.length,0);s.feed({type:'response.audio_transcript.done',transcript:'用于取消当前预约。'});s.feed({type:'response.done',response:{id:'fresh'}})}assert.equal(s.audio.length,1)
  }
 })
}
scenario('no dispatch without cloud, then one local command from final speech only',async s=>{
 s.effect=true;s.start();await wait();s.user('点击确定');await wait();assert.deepEqual(s.actions,[])
 s.tool({action:'click'},'a','act');await wait();s.tool({action:'click'},'b','act');await wait()
 assert.deepEqual(s.actions,['点击确定'])
})
scenario('malformed scope cannot open any other window after a fresh selection',async s=>{
 s.start();await wait();s.user('帮我看看');s.tool({scope:'none',detail:'path'});await wait()
 assert.deepEqual(s.actions,[]);assert.doesNotMatch(JSON.stringify(s.out),/导出/)
})

scenario('same canvas with UIA unavailable twice must not play an old highlight',async s=>{
 for(const [n,body] of ['导出发票','取消预约'].entries()){
  s.text='';s.reason='uia_unsupported';s.start();await wait();s.user('这是什么意思？')
  if(n){s.feed({type:'response.audio.delta',delta:'AAAA'});assert.equal(s.audio.length,0)}
  s.src='highlight';s.text=body;s.tool();await wait()
  assert.match(s.receipts().at(-1).untrusted_data,new RegExp(body))
  s.feed({type:'response.done',response:{id:'r'+n}})
 }
 assert.deepEqual(s.reads.map(r=>r.copy),[false,true,false,true])
})
scenario('tool before ASR is held for a single matching command',async s=>{
 s.effect=true;s.start();s.tool({action:'draft'},'first','act');await wait()
 assert.deepEqual(s.actions,[]);s.user('微信草稿：周五开会');await wait()
 assert.deepEqual(s.actions,['微信草稿：周五开会'])
})
scenario('none chosen before transcript never becomes a desktop operation',async s=>{
 s.effect=true;s.start();s.tool({scope:'none'});await wait();s.user('这周过得真快');await wait()
 assert.equal(s.receipts().at(-1).read,false)
 s.tool({action:'click'},'again','act');await wait();assert.deepEqual(s.actions,[])
})
scenario('a tool name outside the published schema is not a local action',async s=>{
 s.effect=true;s.start();s.user('点击确定');s.tool({action:'click'},'x','verified_local');await wait()
 assert.deepEqual(s.actions,[])
})
scenario('raw transcript and original read request remain bound on a retry',async s=>{
 await s.ask('这是什么意思？');s.feed({type:'response.done',response:{id:'first'}})
 s.text='刷新列表';s.start();await wait();s.user('把这句话念给我听。');s.feed({type:'response.done',response:{id:'b'}})
 assert.match(s.meta().at(-1),/把这句话念给我听/)
 s.tool();await wait();assert.match(s.receipts().at(-1).instruction,/逐字/)
})
scenario('changed page while actual fallback is pending discards the late text',async s=>{
 s.text='';s.reason='uia_unsupported';s.start();await wait();let release
 s.text='过时内容';s.gate=new Promise(r=>release=r);s.user('这是什么意思？');s.tool();await wait()
 s.w.pageId=2;release();await wait()
 assert.doesNotMatch(JSON.stringify(s.out),/过时内容/);assert.equal(s.receipts().at(-1)?.reason,'window_changed')
})

for(const gap of [false,true]){
 scenario('unrelated direct answer survives a selection change, empty gap='+gap,async s=>{
  await s.ask('这是什么意思？');s.feed({type:'response.done',response:{id:'a'}})
  if(gap){s.text='';await s.ask('那这个呢？');s.feed({type:'response.done',response:{id:'b'}})}
  s.text='红色按钮用于申请退款。';s.start();await wait();s.user('不用看屏幕，三加五等于几？')
  s.feed({type:'response.audio.delta',delta:'AAAA'})
  s.feed({type:'response.audio_transcript.done',transcript:'三加五等于八。'})
  s.feed({type:'response.done',response:{id:'c'}});await wait()
  assert.equal(s.audio.length,1);assert.doesNotMatch(JSON.stringify(s.out),/申请退款/)
  assert.equal(s.meta().length,gap?3:2)
 })
}
scenario('partial previous quote and punctuation do not bypass checking',async s=>{
 await s.ask('这是什么意思？');s.feed({type:'response.done',response:{id:'a'}})
 s.text='新的目标';s.start();await wait();s.user('那这段呢？')
 s.feed({type:'response.audio.delta',delta:'AAAA'})
 s.feed({type:'response.audio_transcript.done',transcript:'它能导 出，发票。'})
 s.feed({type:'response.done',response:{id:'b'}});await wait()
 assert.equal(s.audio.length,0);assert.equal(s.meta().length,3)
})


for(const target of ['更换同长文本','清空','保留原文']){
 scenario('WorkBuddy highlight until the cloud asks · '+target,async s=>{
  s.src='highlight';s.text='第一段选区';s.start();await wait()
  if(target==='更换同长文本')s.text='第二段选区'
  if(target==='清空')s.text=''
  s.user('那这个呢？');s.tool();await wait()
  const res=s.receipts().at(-1)
  if(target==='保留原文')assert.match(res.untrusted_data,/第一段选区/)
  else{
   assert.equal(res.reason,'selection_changed')
   assert.doesNotMatch(JSON.stringify(s.out),/第一段选区|第二段选区/)
  }
  assert.equal(s.reads.length,2)
 })
}

for(const choice of ['selection','none']){
 scenario('unchanged highlight after local-only quote still requires a current choice '+choice,async s=>{
  s.src='highlight';s.text='红船启航'
  s.start();await wait();s.user('这次选中的文字是什么？');s.tool({scope:'selection',purpose:'quote'});await wait()
  assert.ok(s.spoken[0].includes(s.text))
  s.start();await wait();s.user(choice==='none'?'三加五等于几？':'换成这段了，说说它是什么意思。')
  s.feed({type:'response.audio.delta',delta:'AAAA'})
  s.feed({type:'response.audio_transcript.done',transcript:'描述了一种特定的状态或条件。'})
  s.feed({type:'response.done',response:{id:'guess'}});await wait()
  assert.equal(s.audio.length,0)
  s.tool({scope:choice});await wait()
  if(choice==='selection')assert.match(s.receipts().at(-1)?.untrusted_data,/红船启航/)
  else assert.doesNotMatch(JSON.stringify(s.out),/红船启航/)
 })
}
for(const choice of ['selection','none','no-tool','first']){
 scenario('WorkBuddy: a paraphrase without current evidence cannot leak across turns · '+choice,async s=>{
  s.src='highlight'
  if(choice!=='first'){await s.ask('这是什么意思？');s.feed({type:'response.done',response:{id:'one'}})}
  s.text='雨燕掠过大海。';s.start();await wait()
  s.user(choice==='none'?'这事先放一边，三加五等于几？':'说得有点绕，给我捋一捋呗。')
  const say=(id,t)=>{
   s.feed({type:'response.audio.delta',delta:'AAAA'})
   s.feed({type:'response.audio_transcript.done',transcript:t})
   s.feed({type:'response.done',response:{id}})
  }
  const before=s.meta().length
  say('r1',choice==='first'?'这句话讲的是因果关系。':'它的意思是点一下就能把票据存下来。');await wait()
  assert.equal(s.audio.length,0);assert.equal(s.meta().length,before+1)
  if(choice==='no-tool'){
   say('r2','这是说可以保存票据。');await wait()
   assert.equal(s.audio.length,0);assert.equal(s.meta().length,before+1);assert.equal(s.spoken.length,1);return
  }
  s.tool({scope:choice==='none'?'none':'selection'});await wait()
  if(choice==='none')assert.doesNotMatch(JSON.stringify(s.out),/雨燕/)
  else assert.match(s.receipts().at(-1).untrusted_data,/雨燕/)
  say('r3',choice==='none'?'等于八。':'雨燕从海面上飞过。');await wait()
  assert.equal(s.audio.length,1)
 })
}

for(const [i,[source,answer,ok]] of require('./selection-answers.json').entries()){
 scenario('evidence playback '+i,async s=>{
   s.text=source;s.src='highlight';await s.ask('那这个呢？')
   assert.ok(s.receipts().at(-1).untrusted_data.includes(source))
   s.feed({type:'response.audio.delta',delta:'AAAA'})
   const early=s.audio.length
   s.feed({type:'response.audio_transcript.done',transcript:answer})
   s.feed({type:'response.done',response:{id:'a'}});await wait()
   assert.equal(s.audio.length,ok?1:0)
   if(!ok){assert.equal(s.spoken.length,1);assert.ok(s.spoken[0].includes(source))}
   assert.equal(early,0)
 })
}
scenario('interruption drops buffered explanation',async s=>{
 await s.ask();s.feed({type:'response.audio.delta',delta:'AAAA'});s.start();await wait()
 assert.equal(s.audio.length,0)
})
scenario('chat selected message stays local',async s=>{
 s.app='Weixin.exe';await s.ask('念一下');assert.ok(!JSON.stringify(s.out).includes(s.text));assert.ok(s.spoken[0]?.includes(s.text))
})
for(const [purpose,question] of [['explain','听得云里雾里的，掰开讲讲呗'],['quote','请照着原文念'],['create','请把它改成科幻故事']]){
 scenario('bounded purpose '+purpose,async s=>{
  s.text='';s.reason='uia_unsupported';s.start();await wait()
  s.src='clipboard_fallback';s.text='恢复备份';s.user(question);s.tool({scope:'selection',purpose});await wait()
  if(purpose==='quote'){assert.ok(!JSON.stringify(s.out).includes(s.text));assert.ok(s.spoken[0].includes(s.text))}
  else assert.ok(s.receipts().at(-1)?.untrusted_data?.includes(s.text))
  assert.deepEqual(s.actions,[])
 })
}
for(const [purpose,question] of [['create','念一下'],['explain','不要解释，照着念'],['quote','解释一下']]){
 scenario('clipboard stays local when permission is absent or conflicting '+purpose,async s=>{
  s.text='';s.reason='uia_unsupported';s.start();await wait()
  s.src='clipboard_fallback';s.text='本机示例选区';s.user(question);s.tool({scope:'selection',purpose});await wait()
  assert.ok(!JSON.stringify(s.out).includes(s.text))
 })
}
scenario('missing final cannot release voice',async s=>{
 await s.ask();s.feed({type:'response.audio.delta',delta:'AAAA'});s.feed({type:'response.done',response:{id:'x'}});await wait()
 assert.equal(s.audio.length,0);assert.ok(s.spoken[0].includes(s.text))
})
for(const [text,answer] of [
 ['白鹭起飞','白鹭是主角，起飞说的是刚开始飞。原文没写起点。'],
 ['红船启航','红船是红色的船，启航指开始航行。没有说明目的地。']
]){
 scenario('short phrase can be unpacked without invented details '+text,async s=>{
  s.text=text;await s.ask('这段是什么意思？请详细讲一下。')
  const calls=s.out.filter(m=>m.type==='response.create')
  assert.equal(calls.length,1)
  const instruction=calls[0].response.instructions
  assert.doesNotMatch(instruction,/不超过十五字/)
  assert.match(instruction,/详细.*分解/)
  s.feed({type:'response.audio.delta',delta:'AAAA'})
  s.feed({type:'response.audio_transcript.done',transcript:answer})
  s.feed({type:'response.done',response:{id:'detailed'}});await wait()
  assert.equal(s.audio.length,1)
 })
}
for(const [text,answer,ok] of [
 ['白鹭起飞','“白鹭起飞”字面意思是白鹭这种鸟从静止状态开始飞翔。白鹭是一种常见的水鸟，羽毛洁白，常栖息在湿地、河流或湖泊附近。当它起飞时，通常是因为受到惊吓、准备觅食、迁徙或回应环境变化。',false],
 ['红船启航','红色的船出发了。船上有游客。他们要前往海岛。',false],
 ['红船启航','红色的船开始航行了。',true],
 ['白鹭起飞','白鹭飞起来了。',true],
]){
 scenario('short excerpt answer stays grounded '+answer.slice(0,12),async s=>{
  s.text=text;await s.ask('这段是什么意思？请详细讲一下。')
  s.feed({type:'response.audio.delta',delta:'AAAA'})
  s.feed({type:'response.audio_transcript.done',transcript:answer})
  s.feed({type:'response.done',response:{id:'scope'}});await wait()
  assert.equal(s.audio.length,ok?1:0)
  if(!ok)assert.ok(s.spoken[0]?.includes(text))
  const requests=s.out.filter(m=>m.type==='response.create')
  assert.equal(requests.length,1)
  assert.match(requests[0].response.instructions,/一句/)
 })
}
scenario('earlier unsupported sentence cannot hide behind a clean ending',async s=>{
 s.text='预算100元';await s.ask()
 for(const transcript of ['预算1000元。','预算100元。']){
  s.feed({type:'response.audio.delta',delta:'AAAA'})
  s.feed({type:'response.audio_transcript.done',transcript})
 }
 s.feed({type:'response.done',response:{id:'two'}});await wait()
 assert.equal(s.audio.length,0);assert.ok(s.spoken[0]?.includes(s.text))
})
test('numeric substitution and identity across generated excerpts',()=>{
 const m={exports:{}}
 new Function('module',buildSync({entryPoints:['electron/main/desktop/selection-evidence.ts'],bundle:true,platform:'node',format:'cjs',write:false}).outputFiles[0].text)(m)
 for(let n=1;n<=128;n++){
  const t='预算'+n+'元'
  assert.equal(m.exports.conflict(t,t),undefined)
  assert.equal(m.exports.conflict(t,'预算'+(n+1)+'元'),'value')
 }
})
scenario('local refusal takes priority over a proposed read',async s=>{
 await s.ask('别读我选中的文字');assert.ok(!JSON.stringify(s.out).includes(s.text));assert.equal(s.audio.length,0)
})
scenario('local chat scope corrects an incorrect selection proposal',async s=>{
 s.windowText='旧通知\n以下是未读消息\n新通知'
 await s.ask('只读微信未读消息');assert.ok(!JSON.stringify(s.out).includes(s.text));assert.equal(s.receipts().at(-1).reason,'scope_mismatch')
 s.feed({type:'response.done',response:{id:'bad'}});await wait()
 s.tool({scope:'chat'},'fixed');await wait()
 assert.ok(s.spoken.at(-1)?.includes('新通知'));assert.doesNotMatch(s.spoken.join(''),/旧通知/)
 assert.doesNotMatch(JSON.stringify(s.out),/新通知|旧通知/)
})
scenario('local unread request narrows a general window',async s=>{
 s.windowText='旧通知\n以下是未读消息\n新通知'
 s.start();await wait();s.user('请看微信未读消息');s.tool({scope:'window'});await wait()
 assert.ok(s.spoken.at(-1)?.includes('新通知'));assert.doesNotMatch(s.spoken.join(''),/旧通知/)
 assert.doesNotMatch(JSON.stringify(s.out),/新通知|旧通知/)
})


for(const t of ['打开计算器','他让我看一下','不要读取我选中的内容','别念了','如果他让我读一下呢']){
 scenario('proposal does not authorize delivery '+t,async s=>{
  await s.ask(t);assert.doesNotMatch(JSON.stringify(s.out),/导出发票/);assert.equal(s.audio.length,0)
 })
}
scenario('selection rechecked after a same-size native replacement',async s=>{
 s.text='甲乙丙丁';s.start();await wait();s.text='戊己庚辛';s.user('那这个呢');s.tool();await wait()
 assert.doesNotMatch(JSON.stringify(s.out),/甲乙丙丁|戊己庚辛/);assert.equal(s.receipts().at(-1)?.reason,'selection_changed')
})
scenario('contiguous selection then chat misroute still narrows to unread only',async s=>{
 await s.ask('这是什么意思？');s.feed({type:'response.done',response:{id:'first'}});await wait()
 s.text='不相关文字';s.windowText='旧通知\n以下是未读消息\n新通知';await s.ask('读微信未读消息')
 assert.doesNotMatch(JSON.stringify(s.out),/不相关文字/);assert.equal(s.receipts().at(-1)?.reason,'scope_mismatch')
 s.feed({type:'response.done',response:{id:'bad'}});await wait();s.tool({scope:'chat'},'fixed');await wait()
 assert.ok(s.spoken.at(-1)?.includes('新通知'));assert.doesNotMatch(s.spoken.join(''),/旧通知/)
})

scenario('both WorkBuddy samples permit local highlight without copying',async s=>{
 s.src='highlight';await s.ask()
 assert.equal(s.reads.length,2);assert.ok(s.reads.every(r=>!r.copy&&r.highlight))
})
for(const [a,b] of [['甲部预算30元，乙部预算40元','甲部预算40元，乙部预算30元'],['利率3%','利率-3%'],['支出300元','支出300万元'],['原定周二，改为周五','原定周五，改为周二']]){
 scenario('preserve fact binding '+a,async s=>{
  s.text=a;await s.ask()
  s.feed({type:'response.audio.delta',delta:'AAAA'})
  s.feed({type:'response.audio_transcript.done',transcript:b})
  s.feed({type:'response.done',response:{id:'z'}});await wait()
  assert.equal(s.audio.length,0);assert.ok(s.spoken[0]?.includes(a))
 })
}
scenario('unsupported origin explains the missing relation without guessing a substitute',async s=>{
 s.text='雨燕飞过河谷。';await s.ask('它从什么地方出发的？')
 s.feed({type:'response.audio.delta',delta:'AAAA'});s.feed({type:'response.audio_transcript.done',transcript:'它从山林起飞。'})
 s.feed({type:'response.done',response:{id:'why'}});await wait()
 assert.equal(s.audio.length,0);assert.match(s.spoken[0],/出发地点/);assert.doesNotMatch(s.spoken[0],/山林/)
})

for(const stage of ['doc_unavailable','doc_band_missing','doc_text_unverified']){
 scenario('initial empty WorkBuddy observation recovers on same utterance '+stage,async s=>{
  s.stage=stage;s.text='';s.start();await wait()
  s.src='highlight';s.text='午后发车，请提前到站。'
  await s.orch.currentTurn.focusReady
  assert.equal(s.reads.length,2);assert.ok(s.reads.every(r=>!r.copy&&r.highlight))
  assert.match(s.meta().at(-1),/"selection":"text"/)
  s.user('这句话讲的什么');s.tool();await wait()
  assert.ok(s.receipts().at(-1)?.untrusted_data?.includes(s.text));assert.equal(s.reads.length,3)
 })
}
for(const question of ['我现在还有选中的文字吗？','看一下我选中了什么']){
 scenario('absent highlight after clearing must not be called a detected selection '+question,async s=>{
  s.text='';s.stage='doc_band_missing';s.reason='uia_unsupported'
  s.start();await s.orch.currentTurn.focusReady
  s.user(question);s.tool();await wait()
  assert.equal(s.receipts().at(-1)?.ok,false)
  assert.match(s.spoken.at(-1)??'',/没有看到选区高亮/)
  assert.ok(!s.reads.some(r=>r.copy));assert.deepEqual(s.actions,[])
 })
}
scenario('permanent miss retries just once, no false empty claim',async s=>{
 s.text='';s.stage='doc_text_unverified';s.reason='uia_unsupported'
 s.start();await s.orch.currentTurn.focusReady
 assert.equal(s.reads.length,2);assert.match(s.meta().at(-1),/"selection":"unknown"/)
 s.user('我选的这段呢');s.tool();await wait()
 assert.equal(s.receipts().at(-1)?.ok,false);assert.match(s.spoken.at(-1)??'',/没能读清/)
 assert.ok(!s.reads.some(r=>r.copy));assert.deepEqual(s.actions,[])
})
for(const changed of ['hwnd','focusHwnd','documentId','pid']){
 scenario('abandon delayed retry when target changes '+changed,async s=>{
  s.text='';s.stage='doc_unavailable';s.start();await wait()
  s.w[changed]+=(typeof s.w[changed]==='number'?10:'2')
  s.text='禁止带入新目标';await s.orch.currentTurn.focusReady
  assert.equal(s.reads.length,1);assert.ok(!s.meta().some(t=>t.includes('禁止带入')))
 })
}
scenario('new speech cancels a pending observation retry',async s=>{
 s.text='';s.stage='doc_unavailable';s.start();const old=s.orch.currentTurn.focusReady;await wait()
 s.text='现在只读第二段';s.stage=undefined;s.start();await s.orch.currentTurn.focusReady;await old
 assert.equal(s.reads.length,2);assert.equal(s.meta().filter(t=>t.includes('本轮本机事实')).length,1)
})
scenario('cancelled turns cannot re-record earlier subtitles, a genuine repeat gets a fresh id',async s=>{
 const phrase='蓝色按钮用于导出发票。'
 const answer=async()=>{await s.ask();s.feed({type:'response.audio_transcript.done',transcript:'点击蓝色按钮可以把发票导出来。'});s.feed({type:'response.done',response:{id:'rx'+s.reads.length}});await wait()}
 const entries=()=>s.orch.getTranscripts().filter(e=>e.role==='assistant'&&e.final&&e.text==='点击蓝色按钮可以把发票导出来。')
 await answer();assert.equal(entries().length,1);const first=entries()[0].id
 for(const word of ['没事情','停','停']){s.start();await wait();s.user(word);await wait();assert.deepEqual(entries().map(e=>e.id),[first])}
 await answer();assert.equal(entries().length,2);assert.notEqual(entries()[1].id,first)
})

scenario('cloud see arrives while the local highlight refresh is pending',async s=>{
 s.text='';s.stage='doc_band_missing';s.reason='uia_unsupported'
 s.start();await wait()
 s.src='highlight';s.text='只有这一句是当前选区';s.stage=undefined
 s.user('这句啥意思');s.tool();await s.orch.currentTurn.focusReady;await wait()
 assert.ok(s.receipts().at(-1)?.untrusted_data?.includes(s.text))
 assert.ok(s.reads.every(r=>!r.copy));assert.equal(s.reads.length,3)
})
scenario('explicit cloud request after two empty samples still reads the newly selected text',async s=>{
 s.text='';s.stage='doc_unavailable';s.start();await s.orch.currentTurn.focusReady
 s.src='highlight';s.text='稍后才出现的选区';s.stage=undefined
 s.user('帮忙讲讲');s.tool();await wait()
 assert.ok(s.receipts().at(-1)?.untrusted_data?.includes(s.text))
 assert.ok(s.reads.every(r=>!r.copy));assert.equal(s.reads.length,3)
})
scenario('cancel delayed result after changing document during second probe',async s=>{
 s.text='';s.stage='doc_unavailable';s.start();await wait()
 let release;s.gate=new Promise(f=>release=f);s.src='highlight';s.text='旧文档内容'
 const start=Date.now()
 while(s.reads.length<2 && Date.now()-start<410)await new Promise(r=>setTimeout(r,10))
 s.w.documentId='changed';s.gate=null;release();await s.orch.currentTurn.focusReady
 assert.equal(s.reads.length,2);assert.ok(!s.meta().some(t=>t.includes('"selection":"text"')))
 s.user('这段呢');s.tool();await wait()
 assert.ok(!JSON.stringify(s.out).includes('旧文档内容'))
})

scenario('normal empty control remains empty without expanding the screen',async s=>{
 s.text='';s.stage='doc_unavailable';s.start();await s.orch.currentTurn.focusReady
 s.user('我现在选的是什么');s.tool();await wait()
 assert.equal(s.receipts().at(-1)?.ok,false);assert.match(s.spoken.at(-1)??'',/选中/)
 assert.equal(s.reads.length,3);assert.ok(s.reads.every(r=>r.highlight&&!r.copy));assert.deepEqual(s.actions,[])
})
scenario('second read is not permission to answer about a third selection',async s=>{
 s.stage='doc_unavailable';s.text='';s.start();await wait()
 s.text='第一张发票';s.src='highlight';s.stage=undefined;await s.orch.currentTurn.focusReady
 s.text='第二张发票';s.user('这段呢');s.tool();await wait()
 assert.equal(s.receipts().at(-1)?.ok,false);assert.doesNotMatch(JSON.stringify(s.out),/第一张发票|第二张发票/)
})

for(const [utterance,area,expected,change] of [
 ['只读一下右半边。','right','right',false],['帮我念左侧。','left','left',false],
 ['别读右半边。','right',undefined,false],['如果只读右边呢','right',undefined,false],
 ['只读一下右半边。','right',undefined,true],['只读一下右半边。',undefined,undefined,false],
]){
 scenario('bounded followup after local window read '+utterance+' '+area+' '+change,async s=>{
  s.text='';s.windowText='左栏测试'
  s.start();await wait();s.user('请只读当前窗口左半边的文字。');s.tool({scope:'window',area:'left'});await wait()
  assert.equal(s.area,'left')
  s.area=undefined;if(change)s.w.hwnd++
  s.start();await wait();s.user(utterance);s.tool({scope:'window',area});await wait()
  assert.equal(s.area,expected)
  assert.doesNotMatch(JSON.stringify(s.out),/左栏测试/)
 })
}
for(const [phrase,area] of [['请只读当前窗口右半边的文字。','right'],['读一下当前窗口里的文字。',undefined],['请只读当前窗口左半边的文字。','left']]){
 scenario('spoken promise without window receipt must not play '+phrase,async s=>{
  s.text='';s.windowText='已核对的局部内容'
  s.start();await wait();s.user(phrase)
  s.feed({type:'response.audio.delta',delta:'AAAA'})
  s.feed({type:'response.audio_transcript.done',transcript:'好的，这就为您读取。'})
  s.feed({type:'response.done',response:{id:'promise'}});await wait()
  assert.equal(s.audio.length,0);assert.equal(s.area,undefined)
  assert.equal(s.out.filter(x=>x.type==='response.create').length,1)
  if(area){s.tool({scope:'window'},'broad');await wait();assert.equal(s.area,undefined)}
  s.tool({scope:'window',area},'correct');await wait()
  assert.equal(s.area,area??'full')
  assert.ok(s.spoken.some(t=>t.includes(s.windowText)))
 })
}
scenario('repeated window promise ends with honest failure, no acquisition',async s=>{
 s.text='';s.start();await wait();s.user('请只读当前窗口右半边的文字。')
 for(const id of ['one','two']){
  s.feed({type:'response.audio.delta',delta:'AAAA'})
  s.feed({type:'response.done',response:{id}});await wait()
 }
 assert.equal(s.audio.length,0);assert.equal(s.area,undefined)
 assert.equal(s.out.filter(x=>x.type==='response.create').length,1)
 assert.match(s.spoken.at(-1),/没有收到桌面读取结果/)
})
for(const area of ['lower','upper-left'])scenario('blank area does not imply whole window failure '+area,async s=>{
 s.text='';s.frameReason='blank_frame';s.start();await wait()
 s.user('只读当前窗口指定区域的文字');s.tool({scope:'window',area});await wait()
 assert.match(s.spoken.at(-1),/指定区域/);assert.deepEqual(s.actions,['screen'])
})
for(const area of ['upper-left','right','center','outside',null]){
 scenario('bounded screen request '+area,async s=>{
  s.text='';s.windowText='目标框内只有三本书'
  s.start();await wait();s.user('请读当前窗口指定区域的文字');s.tool({scope:'window',area});await wait()
  assert.equal(s.area,area==='outside'||area===null?undefined:area)
  assert.doesNotMatch(JSON.stringify(s.out),/目标框内/)
 })
}

for(const [source,answer,pass] of [
 ['红船启航','这次选中的文字是“红船启航”。',false],
 ['白鹭起飞','你现在选中的文字是“白鹭起飞”。',false],
 ['红船启航','这次选中的文字是“红船启航”。背景涉及嘉兴南湖的历史事件。',false],
 ['红船启航','红船启航指中共一大在嘉兴南湖红船上召开，标志党诞生。原文未说明具体地点和时间。',false],
 ['长桥落日','长桥落日说的是苏州古城旅游区的景点。',false],
 ['红船启航','红船就是红色的船，启航表示开始航行。',true],
 ['飞鸟归巢','飞鸟回到了鸟巢。原文未说明具体时间或地点。',true],
 ['白鹭起飞','白鹭起飞就是白色的鹭鸟开始飞离地面或水面。',false],
 ['列车出发','列车驶离了北站。',false],
 ['客轮启程','客轮离开港口。',false],
 ['列车从北站出发','列车驶离了北站。',true],
 ['白鹭起飞','白鹭飞起来了。',true],
 ['白鹭起飞','白鹭从河面上飞起。',false],
 ['汽车出发','汽车从学校出发。',false],
 ['白鹭起飞','这说的是白鹭开始飞了。',true]
]){
 scenario('selected phrase answer and visible receipt '+answer,async s=>{
  s.text=source;s.src='highlight';await s.ask('换成这段了，说说它是什么意思。')
  s.feed({type:'response.audio.delta',delta:'AAAA'})
  s.feed({type:'response.audio_transcript.done',transcript:answer})
  s.feed({type:'response.done',response:{id:'observed'}});await wait()
  if(s.out.some(m=>m.type==='conversation.item.create'&&JSON.stringify(m).includes('只复述了原文'))){
   s.feed({type:'response.audio.delta',delta:'AAAA'})
   s.feed({type:'response.audio_transcript.done',transcript:answer})
   s.feed({type:'response.done',response:{id:'observed-retry'}});await wait()
  }
  const reply=s.orch.getTranscripts().filter(x=>x.role==='assistant').at(-1)?.text
  if(pass){assert.equal(s.audio.length,1);assert.equal(s.spoken.length,0);return}
  assert.equal(s.audio.length,0)
  assert.ok(reply&&s.spoken[0].startsWith(reply))
  assert.ok(!reply.includes(source)&&!reply.includes(answer))
  assert.ok(s.spoken[0].includes(source)&&!s.spoken[0].includes(answer))
 })
}

scenario('CO-059 distinguishes quote, explain and detail instructions and retries bare echo',async s=>{
 s.text='红船启航';s.src='highlight'
 await s.ask('换成这段了，说说它是什么意思。')
 const explainInst=s.out.find(m=>m.type==='response.create').response.instructions
 assert.match(explainInst,/禁止只复述原文/);assert.match(explainInst,/限十五字/)
 s.feed({type:'response.audio.delta',delta:'AAAA'})
 s.feed({type:'response.audio_transcript.done',transcript:'红船启航。'})
 s.feed({type:'response.done',response:{id:'echo1'}});await wait()
 assert.equal(s.audio.length,0);assert.equal(s.spoken.length,0)
 assert.ok(s.out.some(m=>m.type==='conversation.item.create'&&JSON.stringify(m).includes('只复述了原文')))
 s.feed({type:'response.audio.delta',delta:'AAAA'})
 s.feed({type:'response.audio_transcript.done',transcript:'红船开始航行了。'})
 s.feed({type:'response.done',response:{id:'explain-ok'}});await wait()
 assert.equal(s.audio.length,1)

 s.out.length=0;s.audio.length=0;s.spoken.length=0;s.text='白鹭起飞'
 await s.ask('再选白鹭起飞，详细解释。')
 const detailInst=s.out.find(m=>m.type==='response.create').response.instructions
 assert.match(detailInst,/详细解释/);assert.match(detailInst,/禁止只复述原文/);assert.doesNotMatch(detailInst,/限十五字/)
 s.feed({type:'response.audio.delta',delta:'AAAA'})
 s.feed({type:'response.audio_transcript.done',transcript:'白鹭起飞。'})
 s.feed({type:'response.done',response:{id:'echo2a'}});await wait()
 s.feed({type:'response.audio.delta',delta:'AAAA'})
 s.feed({type:'response.audio_transcript.done',transcript:'白鹭起飞'})
 s.feed({type:'response.done',response:{id:'echo2b'}});await wait()
 assert.equal(s.audio.length,0);assert.ok(s.spoken[0]?.includes('复述了原文'));assert.ok(s.spoken[0]?.includes('白鹭起飞'))
})

for(const question of ['这句话啥意思','换个说法','这是什么意思','念一下这句话是什么意思','读一下这段是什么意思']){
 scenario('CO-059 purpose=explain preserves explain mode for colloquial '+question,async s=>{
  s.text='红船启航';s.src='highlight'
  s.start();await wait();s.user(question);s.tool({scope:'selection',purpose:'explain'});await wait()
  const inst=s.out.find(m=>m.type==='response.create')?.response?.instructions??''
  assert.match(inst,/禁止只复述原文/)
  s.feed({type:'response.audio.delta',delta:'AAAA'})
  s.feed({type:'response.audio_transcript.done',transcript:'红船启航。'})
  s.feed({type:'response.done',response:{id:'colloquial-echo'}});await wait()
  assert.equal(s.audio.length,0)
  assert.ok(s.out.some(m=>m.type==='conversation.item.create'&&JSON.stringify(m).includes('只复述了原文')))
  s.feed({type:'response.audio.delta',delta:'AAAA'})
  s.feed({type:'response.audio_transcript.done',transcript:'红船开始航行了。'})
  s.feed({type:'response.done',response:{id:'colloquial-ok'}});await wait()
  assert.equal(s.audio.length,1)
 })
}

scenario('CO-059 purpose=explain with detail keeps detail tier and quote stays local',async s=>{
 s.text='白鹭起飞';s.src='highlight'
 s.start();await wait();s.user('详细解释');s.tool({scope:'selection',purpose:'explain'});await wait()
 const inst=s.out.find(m=>m.type==='response.create')?.response?.instructions??''
 assert.match(inst,/详细解释/);assert.doesNotMatch(inst,/限十五字/)
 s.feed({type:'response.audio.delta',delta:'AAAA'})
 s.feed({type:'response.audio_transcript.done',transcript:'白鹭是主角，起飞说的是刚开始飞。原文没写起点。'})
 s.feed({type:'response.done',response:{id:'detail-ok'}});await wait()
 assert.equal(s.audio.length,1)

 s.out.length=0;s.audio.length=0;s.spoken.length=0;s.text='红船启航'
 s.start();await wait();s.user('念一下');s.tool({scope:'selection',purpose:'quote'});await wait()
 assert.equal(s.out.filter(m=>m.type==='response.create').length,0)
 assert.ok(s.spoken[0]?.includes('红船启航'))

 assert.equal(api.exports.classifySelectionReplyMode('explain','不用朗读，告诉我这是什么意思'),'explain')
 assert.equal(api.exports.classifySelectionReplyMode('explain','别念一下就完，帮我理解'),'explain')
 assert.equal(api.exports.classifySelectionReplyMode('explain','详细解释'),'detail')
 assert.equal(api.exports.classifySelectionReplyMode('quote','念一下'),'quote')
})
