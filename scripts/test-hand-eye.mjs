// Fixed CO-035 fixtures. Real realtime decoder + orchestrator. No audio device, account, live window or real clipboard.
import {compileFixture,openFixture} from './hand-eye-windows.mjs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import { createRequire } from 'node:module';
import { buildSync, transformSync } from 'esbuild';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as sleep } from 'node:timers/promises';
const project=fileURLToPath(new URL('../',import.meta.url));
const lib={exports:{}};
let entry;
if(process.argv.includes('--bundle')){
 const file=path.join(project,'dist/main/index.cjs');
 const saved=process.argv.find(x=>x.startsWith('--artifact='))?.slice(11);
 const data=await fs.readFile(saved||file);
 const src=data.toString(),end=src.lastIndexOf('// electron/main/index.ts\nvar WIN_WIDTH');
 assert(end>0 && src.indexOf('requestSingleInstanceLock(')>end,'unexpected bundle layout');
 entry=src;
 const load=createRequire(file);
 const names='resolveIntentScopeMatch,LingxiOrchestrator,QwenOmniRealtimeProvider,DesktopBridge,DESKTOP_TOOLS,DesktopActions,SelectionFileActions,'+
    'createWin32WindowIdentityProvider,isSameWindowIdentity,createSelectionGrabber,createWindowOcrReader,createDialogReader,DIALOG_BLOCK_RULES,WINDOW_OCR_PROBE_SCRIPT,DIALOG_PROBE_SCRIPT,WECHAT_DRAFT_SCRIPT';
 lib.exports=new Function('require','__filename','__dirname','module',src.slice(0,end)+'\nreturn {'+names+'}')(
   name=>name==='electron'?{}:load(name),file,path.dirname(file),{exports:{}});
 console.log('bundle',createHash('sha256').update(data).digest('hex'));
}else{
entry=await fs.readFile(path.join(project,'electron/main/index.ts'),'utf8');
const out=buildSync({stdin:{contents:[
  'orchestrator','desktop/read-intent-verifier','voice/qwen-omni','desktop/bridge','desktop/selection-actions','desktop/window-reader','desktop/window-ocr',
  'desktop/actions','desktop/window-ocr-types','desktop/wechat-draft','desktop/selection-grabber'
].map(p=>'export * from "./electron/main/'+p+'";').join('\n'),resolveDir:project},platform:'node',format:'cjs',bundle:true,packages:'external',write:false});
new Function('module','require',out.outputFiles[0].text)(lib,createRequire(import.meta.url));
}
const {LingxiOrchestrator,QwenOmniRealtimeProvider,DesktopBridge,DESKTOP_TOOLS,SelectionFileActions}=lib.exports;
assert.deepEqual(DESKTOP_TOOLS.map(t=>t.name),['see','act']);
// Exercise the actual local speech routing without launching Electron.
const route=entry.match(/^function localSpeech\([\s\S]*?^\}/m)?.[0];
assert.ok(route,'local speech routing missing');
const localRoute=new Function('orchestrator','desktopBridge','everydayAction',
  transformSync(route,{loader:'ts',target:'node22'}).code+'\nreturn localSpeech');
const root=await fs.mkdtemp(path.join(project,'.lx-hand-eye-'));
const file=path.join(root,'fixture.txt');
const marker='CO035fixture';
await fs.writeFile(file,marker);
const id={hwnd:101,pid:201,createdAt:'133802781200000011'};
const windowInfo={hwnd:id.hwnd,windowTitle:'fixture',processName:'Weixin.exe',latencyMs:1};
const until=async(fn,why)=>{const t=performance.now();while(!fn()){if(performance.now()-t>3000)throw Error(why);await sleep(5)}};
async function scenario(kind,stop=false,exe,challenge){
 const windows=exe && !stop && kind!=='file'?await openFixture(exe,kind,lib.exports):null;
 const bound=windows?{...id,hwnd:windows.hwnd,pid:windows.pid}:id;
 const p=new QwenOmniRealtimeProvider({apiKey:'fixture'});
 const spoken=[],sent=[],events=[],effects=[],reads=[];
 let audio=0,callSeq=0,draft='',aborted=false;
 let release,confirming=false,selected=file;
 const gate=new Promise(resolve=>{release=resolve});
 async function probe(name,signal){
   reads.push(name);
   await gate;
   if(signal?.aborted)aborted=true;
 }
 const grab=lib.exports.createSelectionGrabber({query:async()=>({kind:'files',reason:'ok',files:[selected],totalCount:1,
   windowTitle:'fixture',processName:'explorer.exe',hwnd:id.hwnd})});
 const files=new SelectionFileActions({
   async grabSelection(signal){
     if(kind!=='delete'||confirming)await probe('file',signal);
     return grab({signal});
   },
   readFile:async selected=>{assert.equal(selected,file);effects.push('read');return Buffer.from(marker)},
   trashItem:async()=>effects.push('trash'),openPath:async()=>effects.push('open'),writeClipboardText:()=>effects.push('clipboard')
 });
 const controls=new lib.exports.DesktopActions(()=>effects.push('control'),{
   call:async name=>{effects.push(name);throw Error('unexpected desktop effect')},close(){}},async()=>[]);
 const playback={active:false,stops:0,id:1,writes:0}, routed=[];
 const bridge=new DesktopBridge({
   controls,
   files, getWindowIdentity:()=>({...bound,...playback.target}),
   async grabSelection(signal){await probe('selection',signal);return {...windowInfo,processName:playback.app||'editor.exe',type:'text',source:'uia',reason:'ok',content:marker,truncated:false}},
   async readErrorDialog(signal){await probe('dialog',signal);if(windows)return windows.read({signal});return {...windowInfo,processName:'fixture.exe',type:'dialog',reason:'ok',title:'测试',content:playback.dialog||'报错 E035',truncated:false}},
   async readWindowOcr(signal){await probe('chat',signal);if(windows)return windows.read({signal});return {...windowInfo,type:'window_text',reason:'ok',content:'周五三点开会',truncated:false,width:400,height:230,maskedDraftCount:1}},
   async writeDraft(text,signal){await probe('draft',signal);if(windows)await windows.writeDraft(text,signal);if(!signal.aborted){draft=text;playback.writes++}return {ok:true,message:'已填入草稿，未发送。'}}
 });
 const feed=e=>p.handleServerMessage(JSON.stringify(e));
 const vad=()=>feed({type:'input_audio_buffer.speech_started'});
 const user=transcript=>feed({type:'conversation.item.input_audio_transcription.completed',transcript});
 const call=(name,args)=>feed({type:'response.function_call_arguments.done',name,arguments:JSON.stringify(args),call_id:'c'+(++callSeq)});
 p.ws={readyState:1,send:raw=>sent.push(JSON.parse(raw)),once(){},close(){}};
 p.connect=async()=>{};
 p.disconnect=async()=>{p.clearQueuedSelection();p.ws=null};
 p.synthesizeReceipt=async()=>Buffer.alloc(48);
 const o=new LingxiOrchestrator({
   desktopBridge:bridge,loadConfig:()=>({dashscopeApiKey:'fixture',projects:[],silenceTimeoutSec:0}),
   createProvider:()=>p,memory:{buildGreetingSystemPrompt:()=>'',appendSessionSummary(){}},
   reports:{collecting:false,get playbackId(){return playback.active?playback.id:null},get active(){return playback.active},get protected(){return playback.active},replying:false,get blocked(){return !!playback.blocked},consume:()=>false,resetSession(){},stop(){if(!playback.active)return 'idle';playback.active=false;playback.stops++;return 'requested'},replyAudio(){},takeFloor(){},trace(){},
     async play(msg){spoken.push(msg);return 'played'}},
   send(ch){if(ch==='lingxi:audio-delta')audio++},onChange(){},readReceipt:async()=>Buffer.alloc(480),
   onReviewSpeech(text){
     routed.push(text);const r=bridge.act(text,true);
     if(r?.job)r.job.then(value=>events.push(value));
     return r;
   },freeTalkMode:'server_vad',
   verifyReadIntent:async req=>{
     playback.decisions=(playback.decisions||0)+1;
     const meaning=playback.meaning??(kind==='talk'?'none':kind);
     if(playback.delay)await sleep(playback.delay);
     const r=lib.exports.resolveIntentScopeMatch(meaning,req.requestedScope,req.allowWindowSubkind,req.priorKind);
     return {...r,decision:r.effectiveDecision,latencyMs:playback.delay||0};
   }
 });
 await o.startSession({wakeReply:false});
 const start=performance.now();
 try{
   if(challenge){
     return await challenge({voice:o,playback,routed,bridge,files,feed,call,reads,events,effects,release,spoken,sent,
        confirm:()=>{confirming=true},change:()=>{selected=path.join(root,'fixture-副本.txt')},
        transcript:()=>o.getTranscripts().map(t=>t.text).join('\n'),state:()=>({draft,aborted,audio,tools:p.activeToolCallIds.size})});
   }
   vad();
   user(kind==='dialog'?'这个报错弹窗是什么意思':kind==='chat'?'读一下微信窗口的聊天消息':'复制一份选中的文件');
   if(kind!=='file')call('see',{scope:kind});
   else {
     call('act',{action:'file'});
     assert.match(JSON.stringify(sent),/waiting/);
   }
   await until(()=>reads.length,kind+' did not enter bridge');
   assert.equal(bridge.busy,true);
   vad();feed({type:'input_audio_buffer.committed',item_id:'noise'});
   playback.meaning='deny'; // synthetic background, not a new request
   user(stop?'停止当前操作！':'嗯，别停，继续');
   feed({type:'response.created',response:{id:'noise'}});
   feed({type:'response.output_audio.delta',response_id:'noise',delta:Buffer.alloc(480).toString('base64')});
   call('act',{action:'open',target:'微信'});
   feed({type:'response.done',response:{id:'noise',status:'completed'}});
   await sleep(12);
   assert.equal(audio+spoken.length+events.length,0,'premature receipt/audio');
   assert.equal(bridge.busy,!stop);
   assert.equal(audio,0);
   release();
   await until(()=>!bridge.busy,'stuck waiting');
   await sleep(20);
   feed({type:'response.output_audio.delta',response_id:'noise',delta:Buffer.alloc(48).toString('base64')});
   assert.equal(audio,0,'late noise audio');
   const wire=()=>JSON.stringify([spoken,sent]);
   if(stop){
     assert.equal(aborted,true);
     assert.equal(p.activeToolCallIds.size,0,'tool call still pending');
     assert.doesNotMatch(wire(),/E035/);
     assert.equal(events.filter(x=>x?.ok).length,0);
   }else if(kind==='dialog')assert.match(wire(),/E035/);
   else if(kind==='chat'){
     assert.match(JSON.stringify(spoken),windows?/2026/:/周五三点开会/);
     assert.doesNotMatch(JSON.stringify(sent),/周五三点开会|2026|周报/);
     vad();user('在微信填入草稿：收到，谢谢');
     await until(()=>events.length,'draft missing');
     assert.equal(events[0].ok,true,events[0].message);
     assert.equal(draft,'收到，谢谢');
     assert.doesNotMatch(JSON.stringify(sent),/收到，谢谢/);
   }else{
     assert.equal(await fs.readFile(path.join(root,'fixture-副本.txt'),'utf8'),marker);
     assert.equal(await fs.readFile(file,'utf8'),marker);
     assert.equal(events[0]?.ok,true);
     vad();user('删除选中的文件');
     await until(()=>events.length===2,'missing confirmation');
     assert.match(events[1].message,/确认/);
     assert.equal(files.hasPendingDelete(),true);
   }
   await controls.settled();
   assert.deepEqual(effects,[]);
   assert.deepEqual(reads,stop?[kind]:kind==='chat'?['chat','draft']:kind==='file'?['file','file']:[kind]);
   const ms=Math.round(performance.now()-start);
   assert.ok(ms<3000,'offline baseline exceeded 3 seconds');
   console.log(JSON.stringify({kind,stop,source:windows?'private-windows':kind==='file'?'fixture-selection-real-files':'replay',ms,correct:1,premature:0}));
 }finally{release();windows?.close();await o.stopSession('test')}
}
// A promise barrier gives the same order on every run, regardless of CPU speed.
// No real deletion, clipboard, account, or user window. Confirm via the actual final-ASR path.
async function checkWithdrawal(kind,text,stop,stage='waiting'){
 return scenario(kind,stop,null,async ctx=>{
   const {bridge,files,feed,call,reads,events,effects,release,spoken,sent,state}=ctx;
   let seq=0;
   const speak=transcript=>{
     const item_id='input-'+(++seq);
     feed({type:'input_audio_buffer.speech_started',item_id});
     feed({type:'input_audio_buffer.committed',item_id});
     feed({type:'conversation.item.input_audio_transcription.completed',item_id,transcript});
   };
   if(kind==='delete'){
     speak('删除选中的文件');
     await until(()=>events.length,'first confirmation missing');
     assert.ok(files.hasPendingDelete() && !effects.length && events[0].ok);
     events.length=0;
     if(stage==='pending-question'){
       speak(text);
       await until(()=>!bridge.busy,'clarification stuck before confirmation');
       await sleep(5);
       const held=files.hasPendingDelete();
       return {kind,text,stage,stop,held,delivered:effects.length,pass:held && !effects.length && /确认删除/.test(events[0]?.message)};
     }
     if(stage==='noise'){
       speak(text);
       await sleep(5);
       const held=files.hasPendingDelete();
       return {kind,text,stage,stop,held,delivered:effects.length,pass:held && !effects.length && !events.length};
     }
     if(stage==='before'){
       speak(text);
       await until(()=>!bridge.busy,'pre-confirmation cancellation stuck');
       await sleep(5);
       const pass=!files.hasPendingDelete() && !effects.length && !!events[0]?.ok && /取消/.test(events[0].message);
       return {kind,text,stage,stop,delivered:effects.length,pass};
     }
     ctx.confirm();
   }
   const request={dialog:'这个报错弹窗是什么意思',chat:'读一下微信窗口的聊天消息',
     file:'总结我选中的文件',draft:'微信草稿：收到，谢谢',delete:'确认删除'};
   speak(request[kind]);
   if(kind==='dialog'||kind==='chat')call('see',{scope:kind});
   await until(()=>reads.length,'no pending '+kind);
   assert.ok(bridge.busy);
   ctx.playback.meaning='deny'; // unrelated background speech
   speak(text);
   const cancelled=!bridge.busy;
   const premature=effects.length+state().audio+spoken.length+Number(!!state().draft);
   release();
   await until(()=>!bridge.busy,'bridge remained busy');
   await sleep(5);
   const {draft,aborted,audio,tools}=state();
   const delivered=kind==='dialog'?sent.filter(x=>JSON.stringify(x).includes('E035')).length
     :kind==='chat'?spoken.filter(x=>x.includes('周五三点开会')).length
     :kind==='draft'?Number(draft==='收到，谢谢'):effects.filter(x=>x===(kind==='file'?'read':'trash')).length;
   const detail={};
   if(stage.startsWith('ask-')){
     detail.asked=files.hasPendingDelete() && /确认删除/.test(ctx.transcript()) && /取消/.test(ctx.transcript());
     const prior=events.length;
     if(stage==='ask-change')ctx.change();
     speak(stage==='ask-cancel'?'取消删除':'确认删除');
     await until(()=>!bridge.busy,'clarification stuck');
     await sleep(5);
     detail.resumed=effects.filter(x=>x==='trash').length;
     const expected=stage==='ask-continue'?1:0;
     const valid=detail.asked && cancelled && aborted && delivered===0 && detail.resumed===expected &&
       !files.hasPendingDelete() && events.length===prior+1 && events.at(-1)?.ok===(stage!=='ask-change');
     return {kind,text,stage,stop,cancelled,delivered,premature,...detail,pass:!!valid};
   }
   const pass=cancelled===stop && aborted===stop && delivered===(stop?0:1) && !premature && !audio && !tools
     && !files.hasPendingDelete() && (stop?!draft && effects.length===0 && !events.some(row=>row.ok):true);
   return {kind,text,stop,cancelled,delivered,premature,pass};
 });
}

// Probe both sides of the tool request. Keep the normal conversation control synchronous.
async function checkFirstReply(kind,text,stage='see'){
 return scenario(kind,false,null,async ({bridge,feed,call,reads,release,spoken,sent,transcript,state})=>{
   const item_id='request',response_id='first';
   const frame=()=>{
     feed({type:'response.audio.delta',response_id,delta:Buffer.alloc(48).toString('base64')});
     feed({type:'response.audio_transcript.delta',response_id,delta:'EARLY035'});
   };
   const count=()=>({audio:state().audio,text:Number(transcript().includes('EARLY035'))});
   feed({type:'input_audio_buffer.speech_started',item_id});
   feed({type:'input_audio_buffer.committed',item_id});
   if(stage==='early'){
     feed({type:'response.created',response:{id:response_id}});
     frame();
   }
   feed({type:'conversation.item.input_audio_transcription.completed',item_id,transcript:text});
   if(stage!=='early')feed({type:'response.created',response:{id:response_id}});
   if(stage==='see'||stage==='talk')await sleep(20);
   frame();
   const before=count();
   if(stage==='talk')return {kind,text,stage,before,pass:before.audio===1 && before.text===1 && !reads.length};
   if(stage==='missing'){
     feed({type:'response.done',response:{id:response_id,status:'completed'}});
     await sleep(10);
     const receipt=/未能读取|没有收到|没收到/.test([transcript(),...spoken].join(''));
     return {kind,text,stage,before,receipt,pass:!before.audio && !before.text && receipt && !bridge.busy && !reads.length};
   }
   call('see',{scope:kind});
   await until(()=>reads.length,'not reading '+kind);
   frame();
   const during=count();
   release();
   await until(()=>!bridge.busy,'read stuck');
   await sleep(10);
   const result=JSON.stringify([spoken,sent]).includes({chat:'周五三点开会',selection:marker,dialog:'E035'}[kind]);
   const clean=!during.audio && !during.text && !count().text && !count().audio;
   return {kind,text,stage,before,during,result,pass:result && clean && reads.length===1};
 });
}

async function withdrawalSuite(){
 const results=[];
 for(const kind of ['dialog','chat','file','draft','delete']){
   for(const [phrase,stop] of [['当我没说',true],['停',false],['那辆车停在路边',false]]){
     results.push(await checkWithdrawal(kind,phrase,stop));
   }
 }
 for(const phrase of ['撤回','我撤回刚才的请求','我取消刚才的操作','灵犀，撤回当前操作。','取消']){
   results.push(await checkWithdrawal('delete',phrase,true));
 }
 for(const phrase of ['不要撤回','她说当我没说','撤回那条微信消息','我没说要取消','撤回是什么意思']){
   results.push(await checkWithdrawal('delete',phrase,false));
 }
 // Same ownership and same controlled hold for both sides of the confirmation boundary.
 for(const phrase of ['别删了','不要删除','取消删除','灵犀，别删了。']){
   results.push(await checkWithdrawal('delete',phrase,true,'before'));
   results.push(await checkWithdrawal('delete',phrase,true));
 }
 for(const phrase of ['他刚才撤回了一条消息','你看，那辆车停下了','没有说要取消','他喊了一声停',
   '不要取消删除','他刚说别删了','取消删除那条微信消息','不要停止删除']){
   results.push(await checkWithdrawal('delete',phrase,false));
 }
 for(const [kind,phrase,stop] of [['draft','停下，取消',true],['dialog','停，撤回',true],
    ['chat','停下取消',true],['file','停。别读了',true],['delete','停，取消删除',true],
    ['draft','别删了',false],['chat','取消删除',false],['dialog','他说停，撤回',false]]){
   results.push(await checkWithdrawal(kind,phrase,stop));
 }
 for(const [phrase,stage] of [['这个文件要不要删','ask-continue'],['先等等，确定要删除吗','ask-cancel'],
     ['删除这个文件吗','ask-change']]){
   results.push(await checkWithdrawal('delete',phrase,true,stage));
 }
 for(const [text,stop] of [['停',false],['灵犀，停一下',false],['停止播报',false]]){
   const files=new SelectionFileActions({grabSelection:async()=>({type:'files',paths:[file]})});
   const bridge=new DesktopBridge({files});
   await bridge.act('删除选中的文件',true).job;
   assert.ok(files.hasPendingDelete());
   let audioStops=0;
   const local=localRoute({stopSpeaking(){audioStops++;return {state:'idle'}}},bridge,
     (raw,voice)=>bridge.act(raw,voice));
   const reply=local(text,true);
   await reply.job;
   const held=files.hasPendingDelete();
   results.push({kind:'delete',stage:'audio-routing',text,stop,held,pass:audioStops===1 && held!==stop});
 }
 results.push(await checkWithdrawal('delete','要取消删除吗',true,'ask-cancel'));
 for(const text of ['取消这次删除','停止当前操作','停下，停止当前操作','先别删这个文件','撤回我刚才的删除操作']){
   results.push(await checkWithdrawal('delete',text,true));
 }
 results.push(await checkWithdrawal('delete','取消这次删除',true,'before'));
 results.push(await checkWithdrawal('draft','请停止本次操作',true));
 for(const text of ['删的是哪个文件？','等一下，是要删这个文件吗？','是要删这个文件吗？',
   '取消这次删除吗？','等等，是不是删错了','你要删除的是哪一个文件','这个文件确定要删掉吗']){
   results.push(await checkWithdrawal('delete',text,true,'ask-cancel'));
 }
 for(const stage of ['ask-continue','ask-change'])results.push(await checkWithdrawal('delete','删的是哪个文件？',true,stage));
 for(const text of ['别念了，停止播报','他问删的是哪个文件？','取消这次删除微信消息','不要取消这次删除','怎么删除聊天记录？']){
   results.push(await checkWithdrawal('delete',text,false));
 }
 results.push(await checkWithdrawal('delete','你看那辆车停下了',false,'noise'));
 for(const [kind,text] of [['dialog','帮我看这个报错弹窗'],['chat','帮我读微信里的消息'],['selection','我选的这段话是什么意思']]){
   results.push(await checkFirstReply(kind,text));
 }
 results.push(await checkFirstReply('dialog','帮我看这个报错弹窗','missing'));
 results.push(await checkFirstReply('selection','解释一下我选中的文字','early'));
 results.push(await checkWithdrawal('delete','确认删除？',true,'pending-question'));
 results.push(await checkWithdrawal('delete','别停止当前操作',false));
 // Background speech must not renew a previous pending confirmation.
 let now=0;
 const pending=new SelectionFileActions({grabSelection:async()=>({type:'files',paths:[file]})},()=>now);
 await pending.match('删除选中的文件')();
 now=29000;
 pending.match('他刚才说了什么');
 const held=pending.hasPendingDelete();
 now=31000;
 results.push({kind:'delete',stage:'expiry',held,pass:held && !pending.hasPendingDelete() && !pending.match('确认删除')});
 for(const text of ['今天天气如何','什么是报错弹窗','怎么设置微信消息提醒','我选的专业好找工作吗',
   '我在微信里看到一个笑话','教我怎么查看微信里的消息']){
   results.push(await checkFirstReply('talk',text,'talk'));
 }
 for(const t of ['这是什么','这是干嘛的','这句话说给我听','这是什么意思']) results.push(await checkFirstReply('selection',t));
 for(const app of ['WeChat.exe','QQ.exe','Weixin.exe','editor.exe']){
   results.push(await scenario('selection',false,null,async c=>{
     c.playback.app=app;
     c.feed({type:'input_audio_buffer.speech_started'});
     c.feed({type:'conversation.item.input_audio_transcription.completed',transcript:'这是什么意思'});
     c.call('see',{scope:'selection'});c.release();
     await until(()=>c.reads.length&&!c.bridge.busy,'private read');await sleep(8);
     const local=c.spoken.some(s=>s.includes(marker)),out=JSON.stringify(c.sent).includes(marker);
     return {kind:'source',text:app,local,out,pass:app==='editor.exe'?out:local&&!out&&!c.transcript().includes(marker)};
   }));
 }
 for(const text of ['停','停止播报','背景声']){
   results.push(await scenario('draft',false,null,async c=>{
     const say=(item_id,transcript)=>c.feed({type:'conversation.item.input_audio_transcription.completed',item_id,transcript});
     say('a','在微信填入草稿：测试');
     await until(()=>c.reads.length,'draft');
     c.playback.active=true;
     say('b',text);
     c.release();await until(()=>c.events.length,'receipt');
     const stopped=c.playback.stops, draft=c.state().draft;
     c.playback.active=true;say('b',text);
     const duplicate=c.playback.stops!==stopped;
     c.playback.active=false;c.feed({type:'input_audio_buffer.speech_started'});say('c','新一轮');
     return {kind:'playback',text,stopped,draft,duplicate,pass:!duplicate&&stopped===Number(text!=='背景声')&&draft==='测试'&&c.routed.includes('新一轮')};
   }));
 }
 results.push(await scenario('talk',false,null,async c=>{
   const say=transcript=>{c.feed({type:'input_audio_buffer.speech_started'});c.feed({type:'conversation.item.input_audio_transcription.completed',transcript})};
   say('打开');await sleep(15);
   const early=c.routed.length;
   say('计算器，说完了');await sleep(15);
   return {kind:'fragment',early,routed:c.routed,pass:!early&&c.routed.length===1&&c.routed[0]==='打开计算器'};
 }));
 for(const key of ['pageId','selectionId','focusHwnd','title']){
   results.push(await scenario('selection',false,null,async c=>{
     c.playback.target={[key]:501};
     c.feed({type:'input_audio_buffer.speech_started'});
     c.feed({type:'conversation.item.input_audio_transcription.completed',transcript:'我选的是啥'});
     c.call('see',{scope:'selection'});
     await until(()=>c.reads.length,'selection not acquired');
     c.playback.target={[key]:502};c.release();
     await until(()=>!c.bridge.busy,'selection stuck');await sleep(8);
     const seen=JSON.stringify([c.spoken,c.sent]).includes(marker);
     return {kind:'target',text:key,seen,pass:seen===(key==='title')};
   }));
 }
 results.push(await scenario('talk',false,null,async c=>{
   const say=transcript=>{c.feed({type:'input_audio_buffer.speech_started'});c.feed({type:'conversation.item.input_audio_transcription.completed',transcript})};
   c.playback.meaning='unfinished';
   say('我想知道');await sleep(15);
   c.playback.meaning='none';
   say('今天是星期几');await sleep(15);
   return {kind:'semantic-end',routed:c.routed,pass:c.routed.at(-1)==='我想知道今天是星期几'&&!c.effects.length};
 }));
 for(const path of ['button','local','asr']){
   results.push(await scenario('talk',false,null,async c=>{
     const valid=c.voice.captureSelectionJob();
     c.playback.active=true;
     if(path==='local')c.voice.onOwnerCommand(false,false);
     if(path==='button')c.voice.stopSpeaking();
     if(path==='asr')c.feed({type:'conversation.item.input_audio_transcription.completed',item_id:'s',transcript:'停'});
     return {kind:'receipt',text:path,pass:valid()};
   }));
 }
 // A local stop can precede the first final transcript, even across playback generations.
 for(const stage of ['silent','active','local-first','next','task']){
   for(const text of stage==='task'?['停止当前操作']:['停','停一下']){
     results.push(await scenario('draft',false,null,async c=>{
       const say=(item_id,transcript)=>c.feed({type:'conversation.item.input_audio_transcription.completed',item_id,transcript});
       say('request','在微信填入草稿：仅草稿');
       await until(()=>c.reads.length,'draft pending');
       c.playback.active=stage!=='silent'&&stage!=='task';
       c.feed({type:'input_audio_buffer.speech_started',item_id:'stop'});
       if(stage==='local-first'||stage==='next'){
         c.voice.stopSpeaking();
         if(stage==='next'){c.playback.id++;c.playback.active=true}
         await sleep(30);
       }
       c.feed({type:'input_audio_buffer.committed',item_id:'stop'});
       say('stop',text);
       c.release();await until(()=>c.events.length,'missing receipt');
       const {writes,active,stops}=c.playback;
       const aborted=c.state().aborted;
       const pass=writes===Number(stage!=='task')&&aborted===(stage==='task')&&active===(stage==='next')&&
         stops===Number(['active','local-first','next'].includes(stage))&&c.events.length===1;
       return {kind:'ownership',stage,text,aborted,writes,active,stops,pass};
     }));
   }
 }
 // Real protocol decoder, delayed old read, with and without a stop in between.
 for(const stage of ['chat','late-chat','new-target','noise','writing']){
   for(const stopFirst of [false,true]){
     results.push(await scenario(stage==='writing'?'draft':'dialog',false,null,async c=>{
       const speak=(item_id,transcript)=>{
         c.feed({type:'input_audio_buffer.speech_started',item_id});
         c.feed({type:'input_audio_buffer.committed',item_id});
         c.feed({type:'conversation.item.input_audio_transcription.completed',item_id,transcript});
       };
       speak('first',stage==='writing'?'在微信填入草稿：仅草稿':'读一下错误弹窗');
       if(stage!=='writing')c.call('see',{scope:'dialog'});
       await until(()=>c.reads.length,'missing first probe');
       if(stopFirst)speak('silence','停');
       const target=stage==='new-target',noise=stage==='noise';
       c.playback.meaning=target?'selection':noise?'deny':'none';
       speak('second',target?'新选的那段呢':noise?'背景对白':'今天天气怎么样');
       if(stage==='late-chat')await sleep(15);
       c.feed({type:'response.created',response:{id:'new'}});
       if(target)c.call('see',{scope:'selection'});
       else if(stage==='chat'||stage==='late-chat'){
         c.feed({type:'response.audio.delta',response_id:'new',delta:Buffer.alloc(48).toString('base64')});
         c.feed({type:'response.audio_transcript.delta',response_id:'new',delta:'晴天'});
       }
       await sleep(20);
       const spoken=c.state().audio===1&&c.transcript().includes('晴天');
       c.release();await sleep(35);
       const wire=JSON.stringify([c.spoken,c.sent,c.transcript()]);
       const stale=wire.includes('E035'),fresh=wire.includes(marker);
       const pass=stage==='writing'?c.playback.writes===1&&!c.state().aborted:
         noise?stale&&!c.state().aborted:!stale&&c.state().aborted&&(target?fresh:spoken);
       return {kind:'handoff',stage,stopFirst,stale,fresh,spoken,pass};
     }));
   }
 }
 // One session, distinct markers. Observe both tool output and replacement messages.
 for(const stage of ['committed','created','no-tool']){
   results.push(await scenario('dialog',false,null,async c=>{
     const ask=(item_id,transcript)=>{
       c.feed({type:'input_audio_buffer.speech_started',item_id});
       c.feed({type:'input_audio_buffer.committed',item_id});
       c.feed({type:'conversation.item.input_audio_transcription.completed',item_id,transcript});
     };
     c.release();ask('one','帮我看看这个报错弹窗');
     c.feed({type:'response.created',response:{id:'r1'}});
     c.call('see',{scope:'dialog'});
     await until(()=>c.sent.some(x=>JSON.stringify(x).includes('E035')),'first dialog absent');
     c.feed({type:'response.done',response:{id:'r1'}});
     await sleep(10);
     const start=c.sent.length;
     c.playback.dialog='报错 FRESH035';
     ask('two','再帮我看看报错弹窗');
     await sleep(22);
     if(stage!=='committed')c.feed({type:'response.created',response:{id:'r2'}});
     if(stage!=='no-tool')c.call('see',{scope:'dialog'});
     if(stage!=='committed')c.feed({type:'response.done',response:{id:'r2'}});
     await sleep(60);
     const out=c.sent.slice(start).map(x=>JSON.stringify(x));
     const delivery=out.filter(x=>x.includes('FRESH035')).length;
     const receipt=out.some(x=>x.includes('FRESH035')&&x.includes('c2'));
     const reads=c.reads.length;
     c.feed({type:'response.created',response:{id:'answer'}});
     c.feed({type:'response.audio.delta',response_id:'answer',delta:Buffer.alloc(48).toString('base64')});
     const audible=c.state().audio===1;
     return {kind:'repeat-dialog',stage,reads,delivery,receipt,audible,pass:reads===2&&delivery===1&&
       !out.some(x=>x.includes('E035'))&&(stage==='no-tool'||receipt)&&audible};
   }));
 }
 for(const stage of ['stop','ordinary','switched','idle']){
   results.push(await scenario('talk',false,null,async c=>{
     c.playback.active=stage!=='idle';
     c.playback.meaning=stage==='ordinary'?'none':'stop_playback';
     c.playback.delay=8;
     c.feed({type:'input_audio_buffer.speech_started',item_id:'soft'});
     c.feed({type:'conversation.item.input_audio_transcription.completed',item_id:'soft',transcript:stage==='ordinary'?'今天过得如何':'先不用念了谢谢'});
     if(stage==='switched')c.playback.id++;
     await sleep(24);
     if(stage==='ordinary'){
       if(!c.playback.active)return {kind:'speech-intent',stage,pass:false};
       c.playback.active=false; // normal report has finished before the next answer
       c.feed({type:'response.audio.delta',delta:Buffer.alloc(48).toString('base64')});
     }
     const {stops,decisions}=c.playback;
     return {kind:'speech-intent',stage,stops,decisions,pass:stops===Number(stage==='stop')&&
       (stage!=='ordinary'||c.state().audio===1)&&decisions===1};
   }));
 }
 for(const stage of ['protected','writing','ordinary-writing']){
   results.push(await scenario('talk',false,null,async c=>{
     const writing=stage!=='protected';
     const say=(item_id,transcript)=>c.feed({type:'conversation.item.input_audio_transcription.completed',item_id,transcript});
     if(writing){
       say('draft','在微信填入草稿：仅草稿');
       await until(()=>c.reads.length,'draft missing');
     }
     c.playback.active=true;c.playback.blocked=true;
     c.playback.meaning=stage==='ordinary-writing'?'none':'stop_playback';
     say('control',stage==='ordinary-writing'?'继续就好':'先不用念了谢谢');
     await sleep(18);c.release();await sleep(15);
     const {stops,writes}=c.playback;
     return {kind:'protected-control',stage,stops,writes,pass:stops===Number(stage!=='ordinary-writing')&&writes===Number(writing)&&!c.state().aborted};
   }));
 }
 console.log(JSON.stringify({suite:'withdrawal',passed:results.filter(x=>x.pass).length,total:results.length,
   unwanted:results.filter(x=>x.stop&&x.delivered).length,results}));
 assert.ok(results.every(x=>x.pass),'waiting-state withdrawal regression');
}
try{
 const exe=process.platform==='win32'?compileFixture(root):null;
 for(const kind of ['dialog','chat','file'])await scenario(kind,false,exe);
 await scenario('dialog',true);
 await withdrawalSuite();
 // Never open a runnable selection on the first utterance. A changed target voids confirmation.
 let selected=path.join(root,'fixture.cmd');
 await fs.writeFile(selected,'');
 let opened=false;
 const files=new SelectionFileActions({grabSelection:async()=>({type:'files',paths:[selected]}),
   openPath:async()=>{opened=true;return ''}});
 const bridge=new DesktopBridge({files});
 assert.match((await bridge.act('打开选中的文件').job).message,/确认打开/);
 selected=file;
 assert.equal((await bridge.act('确认打开').job).ok,false);
 assert.equal(opened,false);
}finally{await fs.rm(root,{recursive:true,force:true})}

// Use this run's exact exports, never a stale desktop or a separately rebuilt bundle.
const check039=createRequire(import.meta.url);
if(process.platform==='win32'){
 check039('./test-co039-win.cjs')(lib.exports);
 check039('./test-co039-ocr.cjs')(lib.exports.WINDOW_OCR_PROBE_SCRIPT);
}
check039('./test-co039.cjs')(lib.exports);
