// Offline tests for owner-gated playback, no user profile, API session, speakers or microphone.
import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs';
import {createRequire} from 'node:module';
import {buildSync} from 'esbuild';
import {setTimeout as wait} from 'node:timers/promises';
const root=process.cwd();
const m={exports:{}};
const names=['wakeword/kws-service','voice/owner','voice/report-player','voice/qwen-omni','orchestrator'];
const src=buildSync({stdin:{resolveDir:root,contents:names.map(n=>"export * from './electron/main/"+n+"'").join(';')},external:['electron','sherpa-onnx-node','ws','koffi','playwright-core'],platform:'node',bundle:true,format:'cjs',write:false}).outputFiles[0].text;
new Function('module','exports','require',src)(m,m.exports,createRequire(import.meta.url));
const {openOwner,WakeWordController,ReportPlayer,LingxiOrchestrator,QwenOmniRealtimeProvider}=m.exports;
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'lx-owner-test-'));
const required=path.join(tmp,'owner.required'),bin=path.join(tmp,'owner.bin');
let alarms=0;
try{
  const read=()=>openOwner(tmp,tmp,()=>alarms++);
  assert.equal(read(),undefined);
  fs.writeFileSync(required,'1',{flag:'wx'});
  assert.equal(read().ready,false);
  fs.writeFileSync(bin,Buffer.from('not a voice profile'),{flag:'wx'});
  assert.equal(read().ready,false);
  assert.equal(alarms,2);
}finally{
  for(const file of [required,bin])if(fs.existsSync(file))fs.unlinkSync(file);
  fs.rmdirSync(tmp);
}
const noop=()=>{};
const pcm=n=>Buffer.from(new Int16Array(320).fill(n).buffer).toString('base64');
const background=pcm(1400),user=pcm(2200);
const fakeOwner={ready:true,verify:x=>x[x.length-1]===2200};
const detector=hit=>({ready:true,detect:x=>x[0]===1400||x[0]===2200?hit:'',reset:noop,dispose:noop});
let started=0;
const wake=new WakeWordController(detector('灵犀'),{
  isActive:()=>started>0,isPttHolding:()=>false,startSession:()=>started++,
},{enabled:true,owner:fakeOwner,reference:x=>x[0]===3000});
wake.sync();
assert.equal(wake.handleChunk(background),false);
assert.equal(wake.handleChunk(pcm(3000)),false);
assert.equal(wake.handleChunk(user),true);
assert.equal(wake.handleChunk(user),false);
assert.equal(started,1);
wake.dispose();
const calls=[],delivered=[];
let plays=0,clears=0;
const r=new ReportPlayer({
  owner:fakeOwner,short:detector('停'),detector:detector(''),wake:detector(''),
  changed:noop,clear:()=>clears++,synth:async()=>Buffer.alloc(48000),
  render:id=>{plays++;r.acknowledge(id,'started')},
  onCommand:(wake,reply)=>{calls.push({wake,reply});voice.onOwnerCommand(wake,reply)}
});
const p=new QwenOmniRealtimeProvider({reportActive:()=>r.blocked});
p.connect=async()=>{p.ws={readyState:1,send:t=>delivered.push(JSON.parse(t))}};
p.disconnect=async()=>{p.ws=null};
const wire=(type,more={})=>p.handleServerMessage(JSON.stringify({type,...more}));
const voice=new LingxiOrchestrator({
  reports:r,readReceipt:async()=>Buffer.alloc(48000),createProvider:()=>p,
  loadConfig:()=>({projects:[],dashscopeApiKey:'offline',voice:'Tina',silenceTimeoutSec:0}),
  memory:{buildGreetingSystemPrompt:()=>'',appendSessionSummary:noop},
  onChange:noop,send:noop,onToolCall:()=>assert.fail('unrequested tool')
});
const feed=(chunk,count)=>{for(let i=0;i<count;i++)voice.handleUserAudioChunk(chunk)};
const frames=()=>delivered.filter(x=>x.type==='input_audio_buffer.append');
try{
  await voice.startSession();
  feed(background,90);
  assert.equal(frames().length,0);
  p.activeToolCallIds.add('inflight');
  let pending=r.play('状态更新');
  await wait(5);
  wire('input_audio_buffer.speech_started');
  feed(background,70);
  assert.equal(r.active,true);
  assert.equal(frames().length,0);
  assert.ok(p.activeToolCallIds.has('inflight'));
  assert.equal(clears,0);
  feed(user,2);
  // T-59：被新话轮打断只算“已请求中止”，真正停下要等播放线程同号回执。
  assert.equal(r.awaitingStop,1);
  let settled=false;
  void pending.then(()=>settled=true);
  await wait(5);
  assert.equal(settled,false,'the command alone is not a stop confirmation');
  assert.equal(clears,1);
  r.acknowledge(1,'stopped');
  assert.equal(await pending,'stopped');
  assert.deepEqual(calls,[{wake:false,reply:false}]);
  assert.ok(p.activeToolCallIds.has('inflight'));
  r.acknowledge(1,'played');
  await wait(255);
  feed(user,22);
  assert.equal(frames().length,22);
  assert.ok(frames().every(f=>f.audio===user));
  pending=r.play('第二条');
  await wait(5);
  r.acknowledge(1,'played');
  feed(background,40);
  assert.ok(r.active);
  r.acknowledge(2,'played');
  assert.equal(await pending,'played');
  assert.equal(plays,2);
  await wait(250);
  r.replyAudio(1400);
  feed(background,18);
  assert.equal(clears,1);
  feed(user,2);
  assert.equal(clears,2);
  assert.equal(calls[1].reply,true);
  assert.equal(voice.isActive(),true);
  console.log('PASS owner profile failure, wake, duplicate frames, untrusted speech, inflight tool, stop, replay, live reply');
}finally{await voice.stopSession()}
