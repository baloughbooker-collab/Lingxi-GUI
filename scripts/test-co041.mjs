import {readFileSync} from 'node:fs';
import {EventEmitter} from 'node:events';
import {createRequire} from 'node:module';
import {buildSync} from 'esbuild';
import assert from 'node:assert/strict';
import {setTimeout as sleep} from 'node:timers/promises';
const file=process.argv.find(s=>s.startsWith('--co041-bundle='))?.split('=')[1];
const load=createRequire(import.meta.url);
let fixture,opens=0;
let fetches=0;
const noNetwork=()=>{fetches++;throw Error('offline regression')};
class Socket extends EventEmitter {
 static OPEN=1;
 readyState=1;
 constructor(){
  super();opens++;
  queueMicrotask(()=>{
   this.emit('open');
   for(const item of [{type:'session.created'},fixture].filter(Boolean))this.emit('message',Buffer.from(JSON.stringify(item)));
   this.emit('close',1006,Buffer.alloc(0));
  });
 }
 send(){}
 close(){}
 terminate(){}
}
function library(){
 const mod={exports:{}};
 if(file){
  const code=readFileSync(file,'utf8'),end=code.lastIndexOf('// electron/main/index.ts\nvar WIN_WIDTH');
  const head=code.slice(0,end);
  assert(end>0 && head.includes('var wrapper_default = import_websocket.default;'));
  assert.equal(head.split('new wrapper_default(').length,3);
  return new Function('require','__filename','__dirname','module','Socket','globalThis','fetch',head.replace('var wrapper_default = import_websocket.default;','var wrapper_default = Socket;')+
   '\nreturn {LingxiOrchestrator,DesktopBridge,DESKTOP_TOOLS,QwenOmniRealtimeProvider,testQwenRealtimeConnection}')(
    id=>id==='electron'?{}:load(id),file,process.cwd(),mod,Socket,offlineGlobal,noNetwork);
 }
 const code=buildSync({stdin:{contents:['orchestrator','desktop/bridge','voice/qwen-omni'].map(x=>'export * from "./electron/main/'+x+'";').join('\n'),resolveDir:process.cwd()},
 bundle:true,platform:'node',format:'cjs',packages:'external',write:false}).outputFiles[0].text;
 new Function('module','require','globalThis','fetch',code)(mod,id=>id==='ws'?Socket:load(id),offlineGlobal,noNetwork);
 return mod.exports;
}
const offlineGlobal=Object.create(globalThis,{fetch:{value:noNetwork}});
const {LingxiOrchestrator,DesktopBridge,DESKTOP_TOOLS,QwenOmniRealtimeProvider:Provider,testQwenRealtimeConnection:probe}=library();
let total=0,bad=0;
function check(name,ok,detail){total++;if(!ok)bad++;console.log(name,ok?'PASS':'FAIL',detail)}
const config={apiKey:'offline',tools:[],endpoint:'ws://invalid.invalid'};
for(const [tag,event,expected] of [
 ['billing',{code:'Arrearage',message:'Access denied',request_id:'PRIVATE'},/欠费/],
 ['nested',{type:'error',error:{code:'Arrearage',message:'PRIVATE'}},/欠费/],
 ['standard',{type:'error',error:{message:'invalid model'},request_id:'PRIVATE'},/invalid model/],
 ['closed',null,/1006/],['connected',{type:'session.updated'},/^ok$/]
]){
 fixture=event;
 for(const live of [true,false]){
  opens=0;
  const p=new Provider(config);let disconnected=0;
  p.on('disconnected',()=>disconnected++);
  const msg=live?await p.connect(config).then(()=>'ok',e=>e.message):await probe(config).then(r=>r.ok?'ok':r.message);
  check(tag+(live?'-connect':'-probe'),expected.test(msg)&&!msg.includes('PRIVATE')&&opens===1&&(!disconnected||tag==='connected'),msg.replaceAll('PRIVATE','***'));
 }
}
for(const [id,text,decision,first,second,want] of [
 [9,'把这句话念给我听。','selection',null,'selection','selection'],
 [31,'读一下微信的新消息，不要回复。','chat','selection','chat','chat'],
 ['alias','读一下微信的新消息，不要回复。','chat','selection','window','chat'],
 ['duplicate','读一下当前聊天窗口。','chat','selection',['chat','window'],'chat'],
 ['widen','把这句话念给我听。','selection',null,'window',''],
 ['wrong','读一下当前聊天窗口。','chat','selection','report',''],
 ['cancel','当我没说，不要读微信消息。','deny','selection',null,''],
 [7,'这是什么意思？','selection','selection',null,'selection'],
 [14,'帮我读一下当前的聊天窗口。','chat','chat',null,'chat'],
 [29,'读一下微信里我选中的文字。','selection','selection',null,'selection'],
 [24,'不要读我选中的文字。','deny',null,null,''],
 ['missing','请朗读这段文字','selection',null,null,''],
 ['conflict','读一下聊天消息','chat','selection','selection','']
]){
 const effects=[],wire=[],spoken=[];
 const chatText='已读：OLD_MESSAGE\n以下是未读消息\nTEST_LOCAL';
 const info={hwnd:100,processName:'WeChat.exe',windowTitle:'fixture',content:decision==='chat'?chatText:'TEST_LOCAL',reason:'ok'};
 const b=new DesktopBridge({getWindowIdentity:()=>({hwnd:100,pid:101,createdAt:'12345'}),
 readWindowOcr:async()=>{effects.push('chat');return {...info,type:'window_text',width:300,height:200}},
 grabSelection:async()=>{effects.push('selection');return {...info,type:'text',source:'uia',truncated:false}}});
 const p=new Provider(config);
 p.ws={readyState:1,send:x=>wire.push(JSON.parse(x)),close(){},once(){}};
 p.connect=async()=>{};p.disconnect=async()=>{p.ws=null};
 const o=new LingxiOrchestrator({desktopBridge:b,tools:DESKTOP_TOOLS,createProvider:()=>p,loadConfig:()=>({dashscopeApiKey:'offline',projects:[],silenceTimeoutSec:0}),
 memory:{buildGreetingSystemPrompt:()=>'',appendSessionSummary(){}},onChange(){},readReceipt:async()=>Buffer.alloc(480),
 reports:{consume:()=>false,trace(){},resetSession(){},takeFloor(){},replyAudio(){},stop(){return 'idle'},async play(t){spoken.push(t);return 'played'}},
 send(){}});
 await o.startSession({wakeReply:false});
 const feed=(type,data={})=>p.handleServerMessage(JSON.stringify({type,...data}));
 async function response(id,scope){
  feed('response.created',{response:{id}});
  for(const [i,target] of [scope].flat().entries())if(target)
    feed('response.function_call_arguments.done',{name:'see',call_id:id+i,response_id:id,arguments:JSON.stringify({scope:target})});
  feed('response.done',{response:{id,status:'completed'}});await sleep(25);
 }
 try{
  feed('input_audio_buffer.speech_started');
  feed('conversation.item.input_audio_transcription.completed',{item_id:'phrase',transcript:text});
  await sleep(6);
  await response('first',first);
  const retry=[9,31,'missing','conflict','alias','duplicate','widen','wrong'].includes(id);
  const requests=()=>wire.filter(x=>x.type==='response.create'&&x.response?.instructions);
  const premature=retry&&effects.length>0;
  const prompt=requests()[0]?.response.instructions??'';
  const scoped=!retry||prompt.includes('see')&&prompt.includes(JSON.stringify({scope:decision}));
  if(retry&&requests().length)await response('second',second);
  const oldSpoken=spoken.join().includes('OLD_MESSAGE');
  check('read-'+id,scoped&&!premature&&effects.join()===want&&requests().length===Number(retry)&&
    !JSON.stringify(requests()).includes(text)&&!(decision==='chat'&&/TEST_LOCAL|OLD_MESSAGE/.test(JSON.stringify(wire)))&&
    (want!=='chat'||spoken.join().includes('TEST_LOCAL')&&oldSpoken===!text.includes('新消息')),
    {effects,retries:requests().length,scoped,oldSpoken});
 }finally{await o.stopSession('test')}
}
check('no-fetch',fetches===0,{fetches});
console.log('CO-041',total-bad,'/',total);
assert.equal(bad,0);
