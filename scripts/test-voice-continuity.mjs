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
const {Drama,ReportPlayer,QwenOmniRealtimeProvider,LingxiOrchestrator,PageReference,isCodingRequest,Desk}=lib.exports;
import {setTimeout as wait} from 'node:timers/promises';

const noop=()=>{}, detector={reset:noop,detect:()=>''};
const list=['云初令','第二部剧','第三部剧'].map((t,i)=>({title:'《'+t+'》',source:'哔哩哔哩',url:'https://www.bilibili.com/video/BV123456789'+i}));
let searches=0, platforms=0, clock=1000;
const opened=[],notes=[];
const viewer={
  find:async()=>++searches===1?list:list.slice().reverse(),
  open:async c=>{opened.push(c.title);return {state:'playing',detail:'已核对播放。'}},
  douyin:async()=>{platforms++;return '抖音要求验证，页面已打开，暂时没能播放。'},
  control:async()=>'已暂停'
};
const drama=new Drama(viewer,(m,spoken)=>notes.push({m,spoken}),()=>clock);
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'lx-voice-replay-'));
const cfg={projects:[{id:'sample',name:'示例',path:tmp,aliases:[]}],activeProjectId:'sample',dashscopeApiKey:'mock',voice:'Tina',silenceTimeoutSec:0};
const desk=new Desk(tmp,{everyday:s=>drama.handle(s),config:()=>cfg,runner:{assign:()=>assert.fail('派单')},change:noop,tell:noop,arrived:noop,board:noop,open:noop,preview:noop,review:()=>null});
const original=['我想，你打开浏览器刷一下抖音。','我想刷一下抖音。','你能帮我去查一下短剧吗？','看。','查短剧啊，我要看啊。','第一步。'];
const mockTool=text=>desk.request('误投的开发任务',text);
try{
  for(const text of [...original,'打开浏览器','帮我搜索短剧','我要刷短句','写短句','你会做网页吗','我想知道你能不能帮我写代码','上次开发的项目进展怎么样','如果做一个网站','先不要开发网站'])assert.equal(isCodingRequest(text),false,text);
  for(const text of ['设计电商首页','修复接口','开发短剧搜索功能','做一个抖音网站','帮我优化项目代码'])assert.equal(isCodingRequest(text),true,text);
  assert.equal(drama.handle('第一步。'),null);
  assert.equal(drama.handle('写短句'),null);
  assert.equal(drama.handle('提醒我看抖音'),null);
  assert.equal(drama.handle('做一个抖音网站'),null);
  for(const text of original.slice(0,2)){
    assert.equal(mockTool(text).ok,true);
    await wait(5);
    assert.match(notes.at(-1).m,/验证/);
  }
  assert.equal(platforms,2);
  assert.equal(mockTool(original[2]).ok,true);
  await wait(1170);
  assert.match(notes.at(-1).spoken,/云初令/);
  assert.match(notes.at(-1).m,/第三部剧/);
  assert.match(drama.context(),/云初令/);
  for(const text of original.slice(3,5))assert.match(mockTool(text).message,/第一部/);
  assert.ok(mockTool(original[5]).ok);
  await wait(50);
  assert.equal(searches,1);
  assert.deepEqual(opened,['《云初令》']);
  assert.equal(drama.handle('第一步'),null);
  assert.equal(desk.snapshot().items.length,0);
  assert.ok(mockTool('我要刷短句').ok);
  assert.equal(drama.handle('项目第一步'),null);
  clock+=181000;
  assert.equal(drama.context(),'');
  assert.equal(drama.handle('第一步'),null);
  assert.ok(desk.request('做一个短剧网站','做一个短剧网站').ok);
  assert.equal(desk.snapshot().items[0].state,'draft');
  assert.ok(!desk.snapshot().items[0].leader);
  console.log('原话六轮，抖音受阻反馈，1 次搜索，打开原列表第 1 部，0 日常草稿。开发仍等用户选人');
}finally{drama.dispose();desk.dispose();fs.rmSync(tmp,{recursive:true,force:true})}

// No server connection. Inject the wire protocol at the client boundary.
const ref=new PageReference(),frames=[],sent=[],heard=[];
let local=0,clears=0;
const reports=new ReportPlayer({short:detector,detector,reference:x=>ref.reduce(x),changed:noop,
  synth:async()=>{local++;return Buffer.alloc(480)},clear:()=>clears++,render:(id,chunks)=>frames.push([id,chunks])});
const p=new QwenOmniRealtimeProvider({reportActive:()=>reports.blocked});
p.connect=async options=>{assert.equal(options.voice,'Tina');p.ws={readyState:1,send:raw=>sent.push(JSON.parse(raw))}};
p.disconnect=async()=>{p.ws=null};
const input=(type,fields={})=>p.handleServerMessage(JSON.stringify({type,...fields}));
const create=id=>input('response.created',{response:{id}});
const done=(id,status='completed')=>input('response.done',{response:{id,status}});
const pcm=Buffer.alloc(640,8).toString('base64');
const delta=id=>input('response.audio.delta',{response_id:id,delta:pcm});
const calls=type=>sent.filter(x=>x.type===type);
const voice=new LingxiOrchestrator({reports,readReceipt:async()=>assert.fail('重复合成'),
  receiptContext:()=>JSON.stringify(list.map(c=>c.title)),
  createProvider:()=>p,loadConfig:()=>cfg,memory:{buildGreetingSystemPrompt:()=>'',appendSessionSummary:noop},onChange:noop,
  send:event=>{if(event==='lingxi:audio-delta')assert.fail('泄漏实时语音')},
  onReviewSpeech:s=>{heard.push(s);return {ok:true,message:'查到三部短剧。'}},onToolCall:()=>assert.fail('误调用工具')});
const speak=s=>input('conversation.item.input_audio_transcription.completed',{transcript:s});
try{
  await voice.startSession();
  input('input_audio_buffer.speech_started');
  input('input_audio_buffer.committed');
  speak('查一下短剧');
  await wait(5);
  assert.equal(calls('response.create').length,0);
  create('normal');delta('normal');done('normal');
  assert.equal(calls('response.create').length,1);
  assert.match(JSON.stringify(sent),/云初令/);
  create('read');delta('read');delta('other');
  input('response.audio_transcript.done',{response_id:'read',transcript:'查到三部短剧。'});
  done('read');
  await wait(5);
  assert.deepEqual(frames,[[1,[pcm]]]);assert.equal(local,0);
  reports.acknowledge(1,'started');
  const refPcm=Int16Array.from({length:320},(_,k)=>Math.sin(k/7)*10000);
  const block=new Int16Array(512);block.set(refPcm);ref.push(block);
  for(let i=0;i<8;i++)voice.handleUserAudioChunk(Buffer.from(refPcm.buffer).toString('base64'));
  input('input_audio_buffer.speech_started');
  speak('电视剧背景');
  assert.ok(reports.active);assert.equal(calls('input_audio_buffer.append').length,0);
  for(let i=0;i<4;i++)voice.handleUserAudioChunk(pcm);
  assert.equal(calls('input_audio_buffer.append').slice(-4).filter(x=>x.audio===pcm).length,4);
  input('input_audio_buffer.speech_started');
  assert.equal(reports.active,false);assert.equal(clears,1);
  speak('第一步。');await wait(5);
  assert.deepEqual(heard,['查一下短剧','第一步。']);
  reports.acknowledge(1,'played');assert.ok(reports.active);
  create('cancelled');delta('cancelled');
  reports.stop();delta('cancelled');done('cancelled','cancelled');
  assert.equal(frames.length,1);assert.equal(calls('response.cancel').length,1);
  await wait(245);
  input('input_audio_buffer.speech_started');speak('测试异常');await wait(5);
  create('failed');done('failed','failed');await wait(5);
  assert.equal(local,0);assert.ok(!reports.active);
  assert.ok(voice.getTranscripts().some(x=>x.text.includes('结果已保留')));
  await voice.stopSession();await wait(1250);
  voice.announce('离线提醒');await wait(10);
  assert.equal(local,1);
  reports.stop();
  console.log('同一实时连接，轮次有序，背景参考过滤，插话首包，取消及迟到包，无重复合成，失败留文字，离线提醒通过');
}finally{ref.clear();await voice.dispose()}
