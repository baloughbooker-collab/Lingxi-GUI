import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
const src=process.cwd();
const lib={exports:{}};
const names=['electron/main/voice/report-player','electron/main/voice/local-receipt','electron/main/orchestrator','electron/main/wakeword/kws-service','electron/main/media/player','electron/main/media/drama','electron/main/board/desk','src/renderer/audio/playback-worklet','electron/main/voice/qwen-omni'];
const code=buildSync({stdin:{resolveDir:src,contents:names.map(s=>"export * from './"+s+"'").join(';')},external:['playwright-core','sherpa-onnx-node','ws'],bundle:true,platform:'node',format:'cjs',write:false}).outputFiles[0].text;
new Function('module','exports','require',code)(lib,lib.exports,createRequire(import.meta.url));
import {WebSocketServer} from 'ws';
import {once} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
const {Drama,ReportPlayer,QwenOmniRealtimeProvider,LingxiOrchestrator,readReceipt,KwsService}=lib.exports;
const modelDir=path.resolve('resources/models/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20');
const detector=new KwsService({modelDir,stopWords:'phrases'}),short=new KwsService({modelDir,stopWords:'short'});
assert.ok(detector.ready&&short.ready);
const sample=await readReceipt('看第一部');
const input=new Int16Array(sample.buffer,sample.byteOffset,sample.length/2);
const mic=new Int16Array(320*Math.ceil((input.length*2/3+16000)/320));
for(let k=0;k*1.5<input.length;k++)mic[3200+k]=input[Math.floor(k*1.5)];
const frames=Array.from({length:mic.length/320},(_,i)=>Buffer.from(mic.buffer,i*640,640));
const server=new WebSocketServer({host:'127.0.0.1',port:0});
await once(server,'listening');
const noop=()=>{}, prompts=[],received=[],rendered=[],opened=[],events=[];
let socket,connections=0,local=0,generated=0;
const send=(type,extra={})=>socket.send(JSON.stringify({type,...extra}));
const create=id=>send('response.created',{response:{id}});
const done=id=>send('response.done',{response:{id,status:'completed'}});
const transcript=text=>{
  send('input_audio_buffer.speech_started');
  send('input_audio_buffer.speech_stopped');
  send('input_audio_buffer.committed');
  send('conversation.item.input_audio_transcription.completed',{transcript:text});
  const id='model-'+generated;
  create(id);
  send('response.audio.delta',{response_id:id,delta:'AQID'});
  done(id);
};
server.on('connection',s=>{
  socket=s;connections++;
  s.on('message',raw=>{
    const event=JSON.parse(raw.toString());
    if(event.type==='session.update'){
      assert.equal(event.session.voice,'Tina');
      send('session.updated');
    }else if(event.type==='conversation.item.create')prompts.push(event.item.content[0].text);
    else if(event.type==='response.create'){
      const id='read-'+(++generated);
      create(id);
      send('response.audio.delta',{response_id:id,delta:sample.toString('base64')});
      const payload=prompts.at(-1);
      const receipt=JSON.parse(payload.slice(payload.indexOf('{')));
      send('response.audio_transcript.done',{response_id:id,transcript:receipt.播报});
      done(id);
    }else if(event.type==='input_audio_buffer.append')received.push(Buffer.from(event.audio,'base64'));
  });
  send('session.created');
});
const reports=new ReportPlayer({detector,short,synth:async()=>{local++;return sample},changed:noop,clear:()=>events.push('clear'),
  render:(id,chunks)=>{assert.ok(Buffer.concat(chunks.map(c=>Buffer.from(c,'base64'))).equals(sample));rendered.push(id);reports.acknowledge(id,'started')}});
const provider=new QwenOmniRealtimeProvider({endpoint:'ws://127.0.0.1:'+server.address().port,apiKey:'local-fixture',reportActive:()=>reports.blocked});
const drama=new Drama({
  find:async()=>['云初令','第二部','第三部'].map((t,n)=>({title:'《'+t+'》',source:'样本',url:'mock'+n})),
  open:async c=>{opened.push(c.title);return {state:'unverified',detail:'模拟打开'}},control:noop
},(t,spoken)=>{if(spoken)voice.announce(spoken)});
const voice=new LingxiOrchestrator({
  reports,readReceipt,receiptContext:()=>drama.context(),createProvider:()=>provider,
  loadConfig:()=>({projects:[],voice:'Tina',dashscopeApiKey:'local-fixture',silenceTimeoutSec:0}),
  memory:{buildGreetingSystemPrompt:()=>'',appendSessionSummary:noop},onChange:noop,send:k=>{if(k==='lingxi:audio-delta')assert.fail('额外语音')},
  onReviewSpeech:t=>drama.handle(t),onToolCall:()=>assert.fail('意外工具调用')
});
const until=async fn=>{for(let i=0;i<180&&!fn();i++)await wait(30);assert.ok(fn(),'timeout')};
try{
  await voice.startSession();
  transcript('你能帮我去查一下短剧吗？');await until(()=>rendered.length===1);
  assert.match(prompts[0],/云初令/);
  for(const frame of frames)voice.handleUserAudioChunk(frame.toString('base64'));
  await until(()=>received.length>0);await wait(150);
  const omitted=frames.length-received.length;
  assert.ok(omitted>=0&&frames.slice(0,omitted).every(x=>x.every(b=>b===0)));
  assert.deepEqual(received,frames.slice(omitted));
  transcript('第一步。');await until(()=>opened.length&&rendered.length===2);
  assert.deepEqual(opened,['《云初令》']);
  reports.acknowledge(1,'played');assert.ok(reports.active);
  reports.acknowledge(2,'played');
  assert.equal(local,0);assert.equal(connections,1);assert.equal(events.length,1);
  console.log(JSON.stringify({transport:'loopback WebSocket',asr:'injected',connections,generated,local,packets:frames.length,forwarded:received.length,omittedSilent:omitted,rendered,opened,events:reports.events.map(x=>x.stage)}));
}finally{drama.dispose();await voice.dispose();detector.dispose();short.dispose();server.close()}
