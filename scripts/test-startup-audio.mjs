import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {EventEmitter} from 'node:events';
import {buildSync} from 'esbuild';
import {setTimeout as wait} from 'node:timers/promises';

const require=createRequire(import.meta.url);
const mod={exports:{}};
const names=['voice/report-player','voice/startup-audio','orchestrator'];
const code=buildSync({stdin:{resolveDir:process.cwd(),contents:names.map(f=>"export * from './electron/main/"+f+"'").join(';')},
  bundle:true,platform:'node',format:'cjs',external:['sherpa-onnx-node','ws','playwright-core'],write:false}).outputFiles[0].text;
new Function('module','exports','require',code)(mod,mod.exports,require);
const {LingxiOrchestrator,ReportPlayer,StartupAudio}=mod.exports;

const noop=()=>{};
const pcm=n=>Buffer.from(new Int16Array(320).fill(n).buffer).toString('base64');
const OWNER=2200,OTHER=1800;

// 只有本人声纹能通过；别人说的帧一个都不许进缓存。
const owner={ready:true,verify:x=>x.some(n=>n===OWNER)&&!x.some(n=>n===OTHER)};
const detector={detect:()=>'',reset:noop};

class FakeProvider extends EventEmitter{
  frames=[];prompts=[];interrupted=0;connected=false;closed=false;
  constructor(behavior={}){super();this.behavior=behavior;this.pending=new Promise(r=>{this.release=r})}
  connect(){return this.behavior.reject?Promise.reject(new Error('mock offline')):this.pending}
  async disconnect(){this.closed=true;this.connected=false}
  isConnected(){return this.connected}
  sendAudioChunk(f){this.frames.push(f)}
  sendTextPrompt(t){this.prompts.push(t)}
  submitToolResult(){}
  interrupt(){this.interrupted++}
  ready(){this.connected=true;this.release()}
}

function build(providerBehavior={}){
  const provider=new FakeProvider(providerBehavior);
  const channels=[],trace=[],output=[];
  const reports=new ReportPlayer({owner,detector,short:detector,changed:noop,clear:noop,trace:s=>trace.push(s),
    render:noop,synth:()=>new Promise(()=>{})});
  const voice=new LingxiOrchestrator({
    loadConfig:()=>({dashscopeApiKey:'mock',projects:[],voice:'Tina',silenceTimeoutSec:0}),
    memory:{buildGreetingSystemPrompt:()=>'',appendSessionSummary:noop},
    createProvider:()=>provider,reports,
    send:(c,p)=>channels.push({c,p}),onChange:noop,
    readReceipt:async()=>Buffer.alloc(48),
  });
  return {voice,provider,reports,channels,trace,output};
}

const mic=(channels)=>channels.filter(x=>x.c==='lingxi:mic-control');

// 1) 延迟连接：连接期间说出的第一句必须留在内存，连上后按原顺序只补送一次。
{
  const {voice,provider,channels}=build();
  const starting=voice.startSession({wakeReply:true});
  assert.equal(mic(channels).at(-1).p,true,'mic opens before connect');
  assert.equal(provider.frames.length,0,'nothing sent before connect');
  for(let i=0;i<30;i++)voice.handleUserAudioChunk(pcm(OWNER));
  assert.equal(provider.frames.length,0,'held while connecting');
  provider.ready();
  await starting;
  assert.ok(provider.frames.length>0,'first sentence flushed after connect');
  assert.equal(provider.frames.every(f=>f===pcm(OWNER)),true,'only owner frames');
  assert.equal(provider.prompts.length,0,'greeting must not cover the user');
  const once=provider.frames.length;
  for(let i=0;i<30;i++)voice.handleUserAudioChunk(pcm(OWNER));
  assert.equal(provider.frames.length>once,true,'later audio goes straight through');
  await voice.dispose();
}

// 2) 半句：连接期间只有半句（不够声纹窗口）不得补送，也不得凭半句开问候。
{
  const {voice,provider}=build();
  const starting=voice.startSession({wakeReply:true});
  for(let i=0;i<6;i++)voice.handleUserAudioChunk(pcm(OWNER));
  provider.ready();
  await starting;
  assert.equal(provider.frames.length,0,'unverified half sentence is not sent');
  await voice.dispose();
}

// 3) 非本人：连接期间别人的声音一帧都不进缓存，也不产生任何补送。
{
  const {voice,provider,trace}=build();
  const starting=voice.startSession({wakeReply:true});
  for(let i=0;i<40;i++)voice.handleUserAudioChunk(pcm(OTHER));
  provider.ready();
  await starting;
  assert.equal(provider.frames.length,0,'other speaker never enters the session');
  assert.equal(trace.some(s=>s.startsWith('startup-flush')),false);
  await voice.dispose();
}

// 4) 容量边界：不能执行被截断的语音。
{
  const {voice,provider,trace}=build();
  const starting=voice.startSession({wakeReply:true});
  for(let i=0;i<300;i++)voice.handleUserAudioChunk(pcm(OWNER));
  provider.ready();
  await starting;
  assert.equal(provider.frames.length,0,'never send a partial instruction after overflow');
  assert.equal(voice.isActive(),false);
  assert.ok(provider.closed);
  const held=provider.frames.length;
  await voice.dispose();
  assert.equal(provider.frames.length,held,'dispose sends nothing twice');
}

// 5) 失败重启：连接失败后缓存作废，重连不带上一次的音频。
{
  const {voice,provider}=build({reject:true});
  const starting=voice.startSession({wakeReply:true});
  for(let i=0;i<30;i++)voice.handleUserAudioChunk(pcm(OWNER));
  await starting;
  assert.equal(voice.getVoiceState(),'ERROR');
  assert.equal(provider.frames.length,0);
  const second=build();
  const retry=second.voice.startSession({wakeReply:true});
  for(let i=0;i<30;i++)second.voice.handleUserAudioChunk(pcm(OWNER));
  second.provider.ready();
  await retry;
  assert.equal(second.provider.frames.length>0,true);
  assert.equal(second.provider.frames.length<=200,true);
  await second.voice.dispose();
  await voice.dispose();
}

// 6) 取消：连接期挂断，过期连接不得把音频送进下一轮。
{
  const {voice,provider}=build();
  const starting=voice.startSession({wakeReply:true});
  for(let i=0;i<30;i++)voice.handleUserAudioChunk(pcm(OWNER));
  await voice.stopSession();
  provider.ready();
  await starting;
  assert.equal(provider.frames.length,0,'cancelled session never flushes');
  assert.equal(provider.closed,true,'late connection is closed');
  assert.equal(voice.getVoiceState(),'STANDBY');
  await voice.dispose();
}

// 7) 问候保留：没人抢话时问候照旧发出。
{
  const {voice,provider}=build();
  const starting=voice.startSession({greeting:true});
  provider.ready();
  await starting;
  assert.equal(provider.prompts.length,1,'greeting prompt still sent');
  assert.match(provider.prompts[0],/问候/);
  await voice.dispose();
}

// 8) 缓存单元：跨会话、超时、重复交出都不得污染。
{
  const s=new StartupAudio({frames:3,bytes:4096,ttlMs:1000});
  s.begin(1);
  assert.equal(s.push(1,'a',0),true);
  assert.equal(s.push(2,'b',0),false,'other session rejected');
  assert.equal(s.push(1,'late',2000),true,'new frame accepted after expiry');
  assert.equal(s.stats.dropped,1,'expired frame dropped, not handed over');
  s.begin(1);
  for(const f of ['a','b','c','d'])s.push(1,f,2000);
  assert.deepEqual(s.take(1,2000),['a','b','c'],'capacity and order');
  assert.deepEqual(s.take(1,2000),[],'handed only once');
  s.begin(2);
  s.push(2,'x',2000);
  assert.deepEqual(s.take(1,2000),[],'old session cannot take');
  assert.deepEqual(s.take(2,2000),['x']);
}


for (const [label, frames, verified] of [['owner',Array(26).fill(OWNER),true], ['other',Array(42).fill(OTHER),false],['expired',[...Array(12).fill(0),...Array(26).fill(OWNER)],false]]) {
  const {voice,provider}=build();
  const connecting=voice.startSession({wakeReply:true});
  voice.primeWake([pcm(947),pcm(948)]);
  for(const frame of frames.slice(0,8))voice.handleUserAudioChunk(pcm(frame));
  provider.ready();
  await connecting;
  if(label==='owner')assert.equal(provider.prompts.length,0,'voice in verification should not race greeting');
  for(const frame of frames.slice(8))voice.handleUserAudioChunk(pcm(frame));
  assert.equal(provider.frames.filter(x=>x===pcm(947)).length,verified?1:0,label+' verified wake tail');
  if(verified)assert.deepEqual(provider.frames.slice(0,3),[pcm(947),pcm(948),pcm(OWNER)]);
  if(label==='other')assert.equal(provider.frames.length,0,'no other voice');
  await voice.dispose();
}

// A syllable split by the local wake trigger must not prefix the next command.
for(const count of [5,7,8]){
  const {voice,provider}=build();
  const connecting=voice.startSession({wakeReply:true});
  voice.primeWake([pcm(947),pcm(948)]);
  const tail=Array(count).fill(OWNER);
  for(const n of [...tail,...Array(9).fill(0)])voice.handleUserAudioChunk(pcm(n));
  provider.ready();
  await connecting;
  assert.deepEqual(provider.frames,[],'orphaned wake audio stayed local');
  for(let i=0;i<26;i++)voice.handleUserAudioChunk(pcm(OWNER));
  assert.equal(provider.frames.filter(f=>f===pcm(OWNER)).length,26,'only fresh command');
  assert.equal(provider.frames.includes(pcm(947)),false);
  await voice.dispose();
}


// Background audio can defer a wake reply even when no owner ever follows.
// A verified command, a cancellation or replacing the session wins this race.
{
  const quiet=build(), command=build(), closed=build();
  for (const sample of [quiet,command,closed]) {
    const start=sample.voice.startSession({wakeReply:true});
    for(let i=0;i<9;i++)sample.voice.handleUserAudioChunk(pcm(sample===command?OWNER:OTHER));
    sample.provider.ready();
    await start;
    assert.equal(sample.provider.prompts.length,0);
  }
  for(let i=0;i<36;i++){
    quiet.voice.handleUserAudioChunk(pcm(0));
    command.voice.handleUserAudioChunk(pcm(OWNER));
  }
  await closed.voice.stopSession();
  await wait(970);
  assert.equal(quiet.provider.prompts.length,1,'the rejected sound cannot permanently mute wake');
  assert.equal(quiet.provider.frames.length,0);
  assert.equal(command.provider.prompts.length,0,'accepted owner takes precedence');
  assert.ok(command.provider.frames.length>0);
  assert.equal(closed.provider.prompts.length,0);
  for(const item of [quiet,command,closed])await item.voice.dispose();
}

console.log('PASS startup audio: delayed connect order, half sentence, other speaker, capacity, restart, cancel, greeting, cache unit');
