import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {randomUUID} from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import {buildSync} from 'esbuild';
const require=createRequire(import.meta.url);
const mod={exports:{}};
const names=['desktop/actions','voice/qwen-omni','voice/owner-input','voice/report-player','orchestrator'];
const code=buildSync({stdin:{resolveDir:process.cwd(),contents:names.map(f=>"export * from './electron/main/"+f+"'").join(';')},bundle:true,platform:'node',format:'cjs',external:['sherpa-onnx-node','ws','playwright-core'],write:false}).outputFiles[0].text;
new Function('module','exports','require',code)(mod,mod.exports,require);
const {DesktopActions,OwnerInput,ReportPlayer,LingxiOrchestrator}=mod.exports;
const noop=()=>{};
const root=fs.mkdtempSync(path.join(os.tmpdir(),'lx-turn-'));
const subject='临时核对'+randomUUID().slice(0,7),doc=subject+'.txt';
const calls=[],results=[];
let clock=5000,title='未命名',bad=false;
const port={close:noop,async call(tool,args){
  calls.push({tool,args});
  if(tool==='launch_app'){
    title=bad?'其他窗口':path.basename(args.additional_arguments?.[0]||args.name);
    return {running:true,pid:7};
  }
  if(tool==='list_windows')return {windows:[{pid:7,window_id:3,title:title+' - 记事本'}]};
  if(tool==='bring_to_front')return {landed_on_target:true};
  throw Error(tool);
}};
const app=new DesktopActions((message,ok)=>results.push({message,ok}),port,async()=>[{Name:'GitHub Copilot',AppID:'com.example.app'}],()=>clock,()=>root);
const say=async raw=>{clock+=1700;const before=results.length;const a=app.handle(raw,true);await app.settled();return results.length===before?a:results.at(-1)};
const launches=()=>calls.filter(x=>x.tool==='launch_app');
try{
  for(const file of [doc,'E盘清理方案.txt','GitHub Copilot.lnk','危险.cmd','工具.exe','秘密.lnk'])fs.writeFileSync(path.join(root,file),'sample');
  fs.mkdirSync(path.join(root,'周报归档'));
  for(const t of ['打开','我说打开桌面的。','请打开桌面。','打开桌面上的','打开一下','帮我打开那个']){
    const a=await say(t);assert.ok(a.textOnly&&!a.message,t);
    assert.equal(calls.length,0);
  }
  for(const t of ['上面的，我没有把话说完。','不要打开桌面的'+subject,'如果我说打开桌面上的'+doc,'请打开桌面上的'+subject+'吗？','我说过打开桌面上的'+subject,'打开桌面上的危险.cmd','打开桌面工具.exe','打开桌面秘密','打开桌面../'+doc,'打开桌面的GitHub，听得到吗？']){
    await say(t);assert.equal(calls.length,0,t);
  }
  assert.match((await say('跟我汇报一下，你能干嘛。')).message,/独立浏览器/);
  assert.match((await say('你不能操作电脑吗？')).message,/桌面/);
  await say('打开桌面的。');clock+=15000;await say(subject);
  await say('打开桌面');app.resetConversation();await say(subject);
  await say('打开桌面');await say('取消');await say(subject);
  assert.equal(calls.length,0);
  await say('打开');await say('桌面上的');assert.equal(calls.length,0);
  assert.equal((await say(subject)).ok,true);
  assert.deepEqual(launches()[0].args.additional_arguments,[path.join(root,doc)]);
  assert.equal((await say('帮我切到'+subject+'的窗口')).ok,true);
  assert.match((await say('我说打开桌面U盘清理方案。')).message,/E盘清理方案/);
  assert.equal(launches().length,1);
  await say('对，就是这个。');assert.equal(launches().length,2);
  assert.match((await say('打开桌面的GitHub')).message,/GitHub Copilot/i);
  await say('不对');await say('是的');assert.equal(launches().length,2);
  await say('打开桌面的GitHub');await say('对');assert.equal(launches()[2].args.name,'GitHub Copilot');
  assert.equal((await say('打开桌面上的周报归档文件夹')).ok,true);
  const count=launches().length;
  for(const raw of ['桌面有'+subject,'别打开桌面的'+doc,'如果我请你打开桌面的'+subject,'请打开桌面的其他文档','你能打开桌面的'+subject+'吗？']){
    assert.equal(app.interpret(raw,{action:'open',target:subject}).ok,false);
  }
  await app.settled();assert.equal(launches().length,count);
  const fake=Object.assign(new EventEmitter(),{connect:async()=>{},disconnect:async()=>{},isConnected:()=>true,sendTextPrompt:noop,submitToolResult:noop,interrupt:noop});
  let other=0;
  const voice=new LingxiOrchestrator({loadConfig:()=>({dashscopeApiKey:'mock',projects:[],silenceTimeoutSec:0}),memory:{buildGreetingSystemPrompt:()=>'',appendSessionSummary:noop},
    createProvider:()=>fake,readReceipt:async()=>Buffer.alloc(48),onChange:noop,send:noop,
    onReviewSpeech:t=>app.handle(t,true),onVoiceEnd:()=>app.resetConversation(),
    onComputer:(t,a)=>app.interpret(t,a),onToolCall:()=>other++});
  const tool=()=>fake.emit('tool_call',randomUUID(),'operate_computer',{action:'open',target:subject});
  const transcript=t=>fake.emit('transcript','user',t,true);
  try{
    await voice.startSession();
    fake.emit('speech_started');tool();transcript('打开桌面的。');await wait(5);
    fake.emit('transcript','assistant','已经打开了。',true);
    assert.ok(!voice.getTranscripts().some(t=>t.role==='assistant'));
    assert.equal(launches().length,count);
    fake.emit('speech_started');transcript(subject);tool();await app.settled();
    assert.equal(launches().length,count+1);
    clock+=2000;
    fake.emit('speech_started');tool();transcript('麻烦把桌面上叫'+subject+'那一份翻出来给我看看。');await wait(5);tool();await app.settled();
    assert.equal(launches().length,count+2);assert.equal(other,0);
  }finally{await voice.dispose()}
  bad=true;assert.equal((await say('把桌面上的'+subject+'给我打开')).ok,false);
  console.log('PASS split turns, fresh target, suggestion, cancellation, dynamic window, late and duplicate tools, unverified outcome');
}finally{app.dispose();fs.rmSync(root,{recursive:true,force:true})}

const pcm=n=>Buffer.from(new Int16Array(320).fill(n).buffer).toString('base64');
const owner={ready:true,verify:x=>x.some(n=>n===2200)&&!x.some(n=>n===1800)};
const detector={detect:()=>'',reset:noop};
const trace=[],output=[];
const r=new ReportPlayer({owner,detector,short:detector,changed:noop,clear:noop,trace:s=>trace.push(s),render:noop,synth:()=>new Promise(()=>{})});
const feed=(n,count)=>{for(let i=0;i<count;i++)r.consume(pcm(n),x=>output.push(x))};
r.replyAudio(7000);feed(1800,32);assert.equal(output.length,0);assert.ok(r.replying);
feed(0,26);feed(2200,27);assert.equal(output.filter(s=>s===pcm(2200)).length,27);assert.ok(!r.replying);
assert.ok(!output.includes(pcm(1800)));output.length=0;
const pending=r.play('等待合成');feed(2200,24);
// T-59：还没送出音频就被接管，只能算取消，不能说成已停止。
assert.equal(await pending,'cancelled');assert.equal(output.filter(s=>s===pcm(2200)).length,24);
assert.equal(trace.filter(s=>s==='owner-followup').length,2);
const input=new OwnerInput(owner);
const first=[];const send=(n,count)=>{for(let i=0;i<count;i++)input.consume(new Int16Array(320).fill(n),pcm(n),x=>first.push(x))};
send(2200,6);send(0,13);send(2200,16);
assert.equal(first.filter(s=>s===pcm(2200)).length,22);
const n=first.length;send(0,38);send(2200,18);
assert.ok(first.length-n<45,'do not push artificial silence during verification');
send(2200,8);assert.equal(first.filter(s=>s===pcm(2200)).length,48);
console.log('PASS synthetic owner input across pauses, chat and queued audio, rejected other speaker');

for(const when of ['before','after']){
 const out=[];
 const q=new mod.exports.QwenOmniRealtimeProvider({});
 q.ws={readyState:1,send:s=>out.push(JSON.parse(s))};
 const input=(type,fields={})=>q.handleServerMessage(JSON.stringify({type,...fields}));
 const start=()=>input('response.created',{response:{id:'chat'}});
 input('input_audio_buffer.committed');
 if(when==='before')start();
 const read=q.synthesizeReceipt('已核对。',new AbortController().signal,'desktop');
 if(when==='after')start();
 assert.deepEqual(out.map(x=>x.type),['response.cancel']);
 input('response.audio.delta',{response_id:'chat',delta:'YmFk'});
 input('response.done',{response:{id:'chat',status:'cancelled'}});
 assert.equal(out.filter(x=>x.type==='response.create').length,1);
 input('response.created',{response:{id:'receipt'}});
 input('response.audio.delta',{response_id:'receipt',delta:'b2s='});
 input('response.audio_transcript.done',{response_id:'receipt',transcript:'已核对。'});
 input('response.done',{response:{id:'receipt',status:'completed'}});
 assert.equal((await read).toString(),'ok');
}
console.log('PASS cancel only superseded chat, wait for matching verified readback');

// During audible output a longer verified sentence can take the floor.
// A single apparent match, TV audio or a brief isolated sound cannot.
const cross=[],stages=[];
const playing=new ReportPlayer({owner,detector,short:detector,changed:noop,clear:noop,trace:s=>stages.push(s),render:noop,synth:async()=>Buffer.alloc(48000)});
const speak=(n,count)=>{for(let i=0;i<count;i++)playing.consume(pcm(n),x=>cross.push(x))};
const playingNow=playing.play('有声回执');
await wait(5);playing.acknowledge(1,'started');speak(1800,70);speak(0,28);speak(2200,20);
assert.ok(playing.active);assert.equal(cross.length,0);
speak(2200,18);
// T-59：接管话轮先只算已请求中止，播放线程同号确认停下后才算真的停。
assert.equal(playing.awaitingStop,1);
playing.acknowledge(1,'stopped');
assert.equal(await playingNow,'stopped');
assert.equal(playing.awaitingStop,undefined);
assert.ok(!cross.includes(pcm(1800)));
assert.equal(cross.filter(x=>x===pcm(2200)).length,38);
assert.ok(stages.includes('owner-followup'));
console.log('PASS verified full follow-up across real render phase, unverified conversation blocked');
