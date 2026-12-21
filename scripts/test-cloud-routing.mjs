// CO-037: offline ASR/tool ordering, never start an app or contact a service.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {buildSync} from 'esbuild';
import {setTimeout as sleep} from 'node:timers/promises';
const entry=['orchestrator','desktop/read-intent-verifier','desktop/actions','desktop/bridge','voice/qwen-omni'];
const code=buildSync({stdin:{contents:entry.map(x=>'export * from "./electron/main/'+x+'";').join('\n'),resolveDir:process.cwd()},
  bundle:true,platform:'node',format:'cjs',packages:'external',write:false}).outputFiles[0].text;
const lib={exports:{}};
new Function('module','require',code)(lib,createRequire(import.meta.url));
const {LingxiOrchestrator,DesktopBridge,DesktopActions,QwenOmniRealtimeProvider,resolveIntentScopeMatch}=lib.exports;
async function replay(text,decision,proposal,expect,local=false,late=false,ptt=false){
 const effects=[],spoken=[],wire=[];
 let release,audio=0;
 const gate=new Promise(resolve=>{release=resolve});
 const controls=new DesktopActions(()=>{}, {call:()=>assert.fail('driver'),close(){}},async()=>[]);
 controls.controls.execute=async intent=>{effects.push(intent.value);return 'fixture'};
 const b=new DesktopBridge({controls,getWindowIdentity:()=>({hwnd:100,pid:101,createdAt:'12345'}),
   readWindowOcr:async()=>{effects.push('window');return {hwnd:100,processName:'WeChat.exe',windowTitle:'fixture',type:'window_text',content:'TEST_LOCAL',reason:'ok',width:300,height:200}},
   readErrorDialog:async()=>{effects.push('dialog');throw Error('not authorized')},
   grabSelection:async()=>assert.fail('no capture')});
 const p=new QwenOmniRealtimeProvider({apiKey:'offline'});
 p.ws={readyState:1,send:x=>wire.push(JSON.parse(x)),close(){},once(){}};
 p.connect=async()=>{};p.disconnect=async()=>{p.ws=null};
 const o=new LingxiOrchestrator({desktopBridge:b,createProvider:()=>p,loadConfig:()=>({dashscopeApiKey:'offline',projects:[],silenceTimeoutSec:0}),
   memory:{buildGreetingSystemPrompt:()=>'',appendSessionSummary(){}},onChange(){},readReceipt:async()=>Buffer.alloc(480),
   reports:{consume:()=>false,trace(){},resetSession(){},takeFloor(){},replyAudio(){},stop(){return 'idle'},async play(t){spoken.push(t);return 'played'}},
   send:ch=>{if(ch==='lingxi:audio-delta')audio++},onReviewSpeech:t=>local?b.act(t,true):null,
   verifyReadIntent:async req=>{
    await gate;
    const r=resolveIntentScopeMatch(decision,req.requestedScope,req.allowWindowSubkind,req.priorKind);
    return {...r,decision:r.effectiveDecision,latencyMs:0};
   }
 });
 if(ptt){await o.beginPushToTalk();o.handleUserAudioChunk(Buffer.alloc(1280).toString('base64'));o.endPushToTalk()}
 else await o.startSession({wakeReply:false});
 const feed=(type,data={})=>p.handleServerMessage(JSON.stringify({type,...data}));
 try{
   if(!ptt)feed('input_audio_buffer.speech_started');
   const asr=()=>feed('conversation.item.input_audio_transcription.completed',{item_id:'phrase',transcript:text});
   asr();await sleep(5);
   feed('response.created',{response:{id:'ans'}});
   const call=()=>feed('response.function_call_arguments.done',{name:'act',call_id:'a',response_id:'ans',arguments:JSON.stringify({action:'open',target:'计算器'})});
   if(late){release();await sleep(8)}
   if(typeof proposal==='string')feed('response.function_call_arguments.done',{name:'see',call_id:'view',response_id:'ans',arguments:JSON.stringify({scope:proposal})});
   else if(proposal){call();asr();call()}
   else feed('response.audio.delta',{response_id:'ans',delta:Buffer.alloc(48).toString('base64')});
   feed('response.done',{response:{id:'ans',status:'completed'}});
   const premature=!late && (effects.length>0||wire.some(x=>x.item?.type==='function_call_output'));
   release();await sleep(16);await controls.settled();
   const receipts=wire.filter(x=>x.item?.type==='function_call_output').length;
   const denied=expect==='silent' && receipts===1 && wire.some(x=>x.item?.type==='function_call_output' && JSON.parse(x.item.output).ok===false);
   const pass=(!premature || denied) && (expect==='local'?effects.join()==='window' && spoken.join().includes('TEST_LOCAL') && !JSON.stringify(wire).includes('TEST_LOCAL'):
     expect==='explain'?!effects.length && receipts===1 && wire.some(x=>x.type==='response.create'):
     expect==='execute'?effects.length===1&&effects[0]==='计算器'&&receipts===1:
     !effects.length && (expect==='talk'?audio===1:expect==='ask'?spoken.some(x=>/什么|哪个|对象|补充/.test(x)):audio===0));
   return {text,expect,local,late,effects,receipts,audio,premature,pass};
 }finally{release();await o.stopSession('test');controls.dispose()}
}
const cases=[
 ['打开。','clarify',false,'ask',true,false,true],
 ['切换到。','clarify',false,'ask',true,false,true],
 ['能不能帮我启动计算器？','none',true,'execute',true],
 ['能不能帮我打开计算器？','none',true,'execute',true,true],
 ['能不能不要打开计算器？','deny',true,'silent',true],
 ['我没有让你打开计算器，告诉我二加三等于几。','discussion',false,'talk',true],
 ['我没有让你打开计算器，什么是乘法？','discussion',false,'talk',true],
 ['我没有让你打开计算器。','deny',true,'silent',true],
 ['我没有让你打开计算器，什么是乘法？','discussion',true,'silent',true],
 ['读微信的消息','chat','window','local'],
 ['看看报表','report','window','local'],
 ['什么是报错弹窗？','discussion','dialog','explain'],
 ['不要看弹窗','deny','dialog','silent'],
 ['读选区','selection','window','silent'],
 ['把计算器调出来','none',true,'execute'],
 ['把计算器调出来','none',true,'execute',true],
 ['把计算器调出来','none',true,'execute',true,true],
 ['请把计算器调出来','none',true,'execute',true],
 ['别把计算器调出来','deny',true,'silent'],
 ['不要把计算器调出来','deny',true,'silent',true,true],
 ['打开这个词用英语怎么说？','discussion',false,'talk',true],
 ['启动这个词用英语怎么说？','discussion',false,'talk',true],
 ['这是什么？','clarify',false,'ask'],
 ['你好','none',false,'talk'],
 ['把记事本调出来','none',true,'silent',true,true],
];
const rows=[];
for(const args of cases)rows.push(await replay(...args));
console.log(JSON.stringify({suite:'cloud-routing',passed:rows.filter(x=>x.pass).length,total:rows.length,rows}));
assert.ok(rows.every(x=>x.pass),'cloud routing failed');
