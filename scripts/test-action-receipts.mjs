import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
const require=createRequire(import.meta.url);
const __dirname=require('path').dirname(fileURLToPath(import.meta.url));
const fs=require('fs'),es=require('esbuild'),{EventEmitter}=require('events'),assert=require('assert/strict'),path=require('path');
const m={exports:{}},noop=()=>{};
const names=['desktop/selection-actions','desktop/actions','orchestrator','voice/qwen-omni','board/voice-review','voice/report-player','media/drama','board/desk','store/temporary-preferences','projects','store/memory-policy'];
const js=es.buildSync({stdin:{resolveDir:process.cwd(),contents:names.map(n=>"export * from './electron/main/"+n+"'").join(';')},bundle:true,platform:'node',format:'cjs',external:['ws','sherpa-onnx-node','playwright-core'],write:false}).outputFiles[0].text;
new Function('module','exports','require',js)(m,m.exports,require);
const {QwenOmniRealtimeProvider,LingxiOrchestrator,VoiceReview,DesktopActions,Drama,Desk}=m.exports;
const index=fs.readFileSync('electron/main/index.ts','utf8');
const fragment=(a,b)=>index.slice(index.indexOf('function '+a+'('),index.indexOf('\n}',index.indexOf('function '+a+'('))+2);
const defs=['localSpeech','everydayAction','presentReview','createBoardWindow'].map(f=>fragment(f)).join('\n');
const trans=es.transformSync(defs,{loader:'ts'}).code;
const desktopActions=new DesktopActions(noop,{call:()=>assert.fail('no real driver'),close:noop},async()=>[]);
const drama=new Drama({},noop);let shown=false,loaded=false;
class BrowserWindow extends EventEmitter {webContents=new EventEmitter();show(){shown=true}loadFile(){return new Promise(()=>{})}}
const noSelectionIO=()=>assert.fail('no real file or clipboard access');
const selectionFileActions=new m.exports.SelectionFileActions({
  openPath:noSelectionIO,trashItem:noSelectionIO,writeClipboardText:noSelectionIO,
});
const h={...m.exports,selectionFileActions,path,previewWindow:null,desktopActions,drama,dismissReviewNotifications:noop,desk:{hide:noop,rows:[],control:Desk.prototype.control},screen:{getPrimaryDisplay:()=>({workArea:{x:0,y:0,width:1280,height:720}})},BrowserWindow,applyBoardPriority:noop,identifyIsland:noop,brandIcon:noop,isSmokeTest:false,configStore:{load:()=>({projects:[]})},evidence:null,__dirname};
const fn=new Function(...Object.keys(h),'let boardPage,boardRequested,reviewCardId,boardWindow,voiceReview;const BOARD_WIDTH=1024,BOARD_HEIGHT=720; '+trans+';voiceReview=new VoiceReview(path.join(__dirname,"no-voice-data"),{visible:()=>false,present:presentReview,note:()=>{}});return (s)=>localSpeech(s,true)')(...Object.values(h));
async function test(){
 const board=fn('打开看板');console.log('1. board',board,'shown',shown);assert.equal(shown,false);assert.doesNotMatch(board.message,/打开了|已打开/);assert.match(board.message,/未确认/);
 const q=new QwenOmniRealtimeProvider({});q.ws={readyState:1,send:noop};
 const emit=(type,extra={})=>q.handleServerMessage(JSON.stringify({type,...extra}));
 const read=async(context,actual,heard)=>{
 const p=q.synthesizeReceipt(actual,new AbortController().signal,context);
 emit('response.created',{response:{id:'id'}});
 emit('response.audio.delta',{response_id:'id',delta:'AQID'});
 emit('response.audio_transcript.done',{response_id:'id',transcript:heard});
 emit('response.done',{response:{id:'id',status:'completed'}});return p};
 const actual='审批尚未处理。',heard='已批准并执行完成。';
 await assert.rejects(read('desktop',actual,heard));
 await assert.rejects(read('',actual,heard));
 await assert.rejects(read('选片参考',actual,''));
 assert.equal((await read('选片参考',actual,actual)).length,3);
 const user='切换项目到演示项目。',claim='已经切换到演示项目了。';
 console.log('local',fn(user));assert.equal(fn(user),null);
 const sends=[],calls=[],replies=[],invoked=[];let finish;
 const fake=Object.assign(new EventEmitter(),{connect:async()=>{},disconnect:async()=>{},isConnected:()=>true,sendTextPrompt:noop,submitToolResult:(...args)=>calls.push(args)});
 const v=new LingxiOrchestrator({loadConfig:()=>({dashscopeApiKey:'mock',projects:[],silenceTimeoutSec:0}),memory:{buildGreetingSystemPrompt:()=>'',appendSessionSummary:noop},createProvider:()=>fake,readReceipt:async s=>{replies.push(s);return Buffer.alloc(480)},onChange:noop,send:(k,b)=>{if(k==='lingxi:audio-delta')sends.push(b)},onReviewSpeech:fn,onToolCall:(_,name,args,respond)=>{invoked.push(name);finish=respond}});
 try{await v.startSession();fake.emit('audio_delta',Buffer.from('early'));fake.emit('transcript','assistant',claim,true);assert.equal(sends.length,0);fake.emit('speech_started');fake.emit('audio_delta',Buffer.from('X'));fake.emit('transcript','assistant',claim,true);fake.emit('transcript','user',user,true);fake.emit('response_done');
 await new Promise(r=>setTimeout(r,5));
 assert.equal(calls.length,0);assert.equal(sends.length,1);
 assert.notEqual(sends[0],Buffer.from('X').toString('base64'));
 assert.ok(!v.getTranscripts().some(t=>t.text===claim));assert.match(replies[0],/无法确认/);
 fake.emit('speech_started');fake.emit('transcript','user',user,true);
 fake.emit('tool_call','call','switch_or_list_projects',{action:'switch',project:'演示项目'});
 fake.emit('audio_delta',Buffer.from('X'));fake.emit('transcript','assistant',claim,true);fake.emit('response_done');
 assert.equal(invoked.length,1);assert.equal(sends.length,1);
 finish(JSON.stringify({ok:false,error:'项目不存在。'}));await new Promise(r=>setTimeout(r,5));
 assert.equal(replies.at(-1),'项目不存在。');
 fake.emit('audio_delta',Buffer.from('late'));
 fake.emit('transcript','assistant',claim,true);
 assert.equal(sends.length,2);
 assert.equal(calls[0][2],false);
 assert.ok(!v.getTranscripts().some(t=>t.text===claim));
 fake.emit('speech_started');fake.emit('transcript','user','麻烦帮我把项目切到演示项目',true);
 fake.emit('tool_call','missing-ok','switch_or_list_projects',{action:'switch',project:'演示项目'});
 finish(JSON.stringify({message:claim}));await new Promise(r=>setTimeout(r,5));
 assert.match(replies.at(-1),/尚未确认/);
 fake.emit('speech_started');fake.emit('transcript','user','麻烦帮我把项目切到演示项目',true);
 fake.emit('tool_call','valid-ok','switch_or_list_projects',{action:'switch',project:'演示项目'});
 finish(JSON.stringify({ok:true,action:'switch',active:{name:'演示项目'}}));await new Promise(r=>setTimeout(r,5));
 assert.equal(replies.at(-1),'已切换到项目演示项目。');
 fake.emit('speech_started');fake.emit('transcript','user','午饭吃什么',true);fake.emit('audio_delta',Buffer.from('Y'));fake.emit('response_done');
 assert.equal(sends.at(-1),Buffer.from('Y').toString('base64'));
 console.log('PASS unsupported success blocked, tool failure verified, board pending, normal chat live');
 }finally{await v.dispose();desktopActions.dispose()}
// A short "hang up" closes the local audio channel, including a failure to
// confirm transport shutdown. No model reply is evidence of disconnection.
for(const fails of [false,true]){
 let online=false,calls=0,finish;
 const sent=[],actions=[];
 const q=Object.assign(new EventEmitter(),{connect:async()=>{online=true},isConnected:()=>online,
   sendTextPrompt:noop,disconnect:()=>new Promise((resolve,reject)=>{calls++;finish=()=>{if(fails)reject(Error('no confirmation'));else{online=false;resolve()}}})});
 const session=new LingxiOrchestrator({loadConfig:()=>({dashscopeApiKey:'mock',projects:[],silenceTimeoutSec:0}),
   memory:{buildGreetingSystemPrompt:()=>'',appendSessionSummary:noop},createProvider:()=>q,
   onChange:noop,readReceipt:async()=>Buffer.alloc(200),send:(ch,b)=>sent.push([ch,b]),
   onReviewSpeech:()=>null,onToolCall:(...a)=>actions.push(a)});
 await session.startSession();
 for(const negative of ['不要挂断','你怎么还没有挂断？','我说的是挂断这两个字','能不能别挂断','别挂断，等一下','你刚说的“挂断”是什么意思']){
   q.emit('speech_started');q.emit('transcript','user',negative,true);
   assert.equal(calls,0);assert.ok(session.isActive());q.emit('response_done');
 }
 q.emit('speech_started');
 q.emit('audio_delta',Buffer.from('unverified promise'));
 q.emit('transcript','user',fails?'灵犀，请挂断吧。':'挂断。',true);
 assert.equal(calls,1);assert.ok(sent.some(([c,v])=>c==='lingxi:mic-control'&&!v));
 assert.equal(sent.filter(([c])=>c==='lingxi:audio-delta').length,0);
 assert.ok(!session.getTranscripts().some(x=>x.role==='system'&&x.text.includes('已挂断')));
 finish();await new Promise(r=>setTimeout(r,10));
 assert.equal(session.isActive(),false);assert.equal(actions.length,0);
 assert.match(session.getTranscripts().at(-1).text,fails?/未确认/:/已挂断本次语音/);
 await session.dispose();
}
console.log('PASS actual hangup, no premature claim, disconnect failure, negatives');

}
test().catch(e=>{console.error(e);process.exitCode=1})
