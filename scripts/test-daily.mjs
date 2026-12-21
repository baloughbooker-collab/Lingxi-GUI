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
const {Desk,Drama,ReportPlayer,rate,LingxiOrchestrator,createPlaybackWorkletUrl,QwenOmniRealtimeProvider}=lib.exports;

import {EventEmitter} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
const tmp=fs.mkdtempSync(path.join(os.tmpdir(),'lx-daily-'));
const cfg={projects:[{id:'test',name:'咖啡店',path:tmp,aliases:[]}],activeProjectId:'test',dashscopeApiKey:'mock',silenceTimeoutSec:0};
const noop=()=>{};
const notes=[],opened=[],queries=[];
let clock=1000;
const example={source:'哔哩哔哩',title:'古装穿越权谋短剧《太子》',url:'https://www.bilibili.com/video/BV1234567890',duration:180};
const viewer={find:async q=>{queries.push(q);return [example]},open:async c=>{opened.push(c);return {state:'playing',detail:'已核对播放。'}},control:async pause=>pause?'暂停':'恢复'};
const daily=new Drama(viewer,t=>notes.push(t),()=>clock);
const desk=new Desk(tmp,{everyday:t=>daily.handle(t),config:()=>cfg,runner:{assign:()=>assert.fail('禁止派单')},change:noop,tell:noop,arrived:noop,board:noop,open:noop,preview:noop,review:()=>null});
const command=text=>desk.action({type:'command',text});
const submit=text=>desk.action({type:'submit',text});
const lines=['我要刷短剧','穿越的','古装权谋的','剧名你搜呀。'];
try{
  assert.ok((await command(lines[0])).ok);
  assert.ok((await submit(lines[1])).ok);
  assert.ok(desk.request('开发搜索网站',lines[2]).ok);
  assert.ok(desk.request('误投',lines[3]).ok);
  await wait(40);
  assert.deepEqual(queries[0],{tags:['穿越','古装','权谋'],exclude:[],title:''});
  assert.equal(queries.length,1);
  assert.equal(opened.length,1);
  assert.equal(desk.snapshot().items.length,0);
  await command('不要穿越的');
  await command('帮我看看有哪些');
  await wait(1210);
  assert.deepEqual(queries.at(-1).tags,['古装','权谋']);
  assert.deepEqual(queries.at(-1).exclude,['穿越']);
  assert.equal(opened.length,1);
  await command('看第一部');await wait(35);assert.equal(opened.length,2);
  assert.equal(daily.handle('停止任务'),null);
  assert.equal(daily.handle('查一下这个项目的代码'),null);
  assert.equal(daily.handle('打开看板'),null);
  assert.equal(daily.handle('提醒我明天去看短剧'),null);
  assert.equal(daily.handle('开发短剧搜索功能'),null);
  assert.equal(daily.handle('帮我对比三部短剧').ok,false);
  assert.equal(daily.handle('我不想看短剧').ok,true);
  daily.handle('我要刷短剧');clock+=200000;assert.equal(daily.handle('穿越的'),null);
  daily.handle('我要刷短剧');
  assert.ok((await submit('帮我做一个短剧网站')).ok);
  assert.equal(desk.snapshot().items.length,1);
  assert.equal(desk.snapshot().items[0].state,'draft');
  assert.ok(!desk.snapshot().items[0].leader);
  assert.equal(daily.handle('古装权谋的'),null);
  const q={tags:['古装','权谋','穿越'],exclude:[],title:''};
  assert.ok(rate(example,q)>0);
  for(const v of [{url:'file:///demo'},{url:example.url+'.fake'},{duration:18500},{title:'古装权谋穿越短剧解说'},{title:'现代短剧'}])assert.equal(rate({...example,...v},q),-1);
  let count=0;
  for(const variant of ['offline','closed','blocked','empty','late']){
    count=0;const msgs=[];
    const other=new Drama({...viewer,find:async()=>{
      if(variant==='offline')throw Error('offline');
      if(variant==='late')await wait(80);
      return variant==='empty'?[]:Array(5).fill(example);
    },open:async()=>{count++;return {state:variant,detail:variant==='blocked'?'会员限制。':'已关闭。'}}},m=>msgs.push(m));
    other.handle('帮我找短剧播放');await wait(35);
    if(variant==='late'){other.handle('不看了');await wait(100);assert.equal(msgs.length,0)}
    else assert.ok(msgs.length===1&&!msgs[0].includes('连续播放'));
    assert.equal(count,variant==='blocked'?3:variant==='closed'?1:0);
    other.dispose();
  }
  console.log('日常入口、改口、只看候选、项目切换、过期、误派单、手动选择、网络、会员、取消和关闭通过');
}finally{daily.dispose();desk.dispose();fs.rmSync(tmp,{force:true,recursive:true})}

const source=await (await fetch(createPlaybackWorkletUrl())).text();
let Worklet;
const events=[];
new Function('registerProcessor','AudioWorkletProcessor','sampleRate',source)((_,w)=>Worklet=w,class{port={postMessage:m=>{if(m.stage)events.push(m)}}},48000);
const worklet=new Worklet();
const feed=(id)=>worklet.port.onmessage({data:{type:'enqueue',pcm:new Int16Array(24000).fill(20).buffer,reportId:id}});
const processFrames=n=>{for(let i=0;i<n;i++)worklet.process([],[[new Float32Array(128)]])};
feed();processFrames(400);assert.equal(events.length,0);
for(let i=0;i<12;i++)feed(i===11?42:undefined);
processFrames(4400);assert.deepEqual(events,[{stage:'started',reportId:42}]);
processFrames(115);assert.deepEqual(events.at(-1),{stage:'played',reportId:42});
feed(43);processFrames(1);worklet.port.onmessage({data:{type:'clear'}});processFrames(400);
assert.equal(events.filter(e=>e.stage==='played').length,1);
console.log('播放器丢包空档、长播报、最后一包与清空回执通过');

const detector={detect:()=>'',reset:noop};
let clears=0,sent=[],forwarded=0,connections=0,unblock;
const reports=new ReportPlayer({short:detector,detector,clear:()=>clears++,changed:noop,render:id=>sent.push(id),synth:async()=>{if(!unblock)await new Promise(r=>unblock=r);return Buffer.alloc(144000)}});
const provider=Object.assign(new EventEmitter(),{
  connect:async()=>connections++,disconnect:async()=>{},isConnected:()=>true,sendTextPrompt:noop,
  sendAudioChunk:()=>forwarded++,submitToolResult:noop
});
const voice=new LingxiOrchestrator({reports,createProvider:()=>provider,loadConfig:()=>cfg,readReceipt:async()=>Buffer.alloc(480),
  memory:{buildGreetingSystemPrompt:()=>'',appendSessionSummary:noop},onChange:noop,send:noop,onReviewSpeech:()=>null,
  onToolCall:()=>assert.fail('背景触发工具')});
const qwen=new QwenOmniRealtimeProvider({reportActive:()=>reports.protected});
const interference=()=>{
  qwen.handleServerMessage(JSON.stringify({type:'input_audio_buffer.speech_started'}));
  assert(qwen.activeToolCallIds.has('pending'));
  provider.emit('speech_started');provider.emit('transcript','user','电视剧背景',true);
  provider.emit('audio_delta',Buffer.alloc(300));provider.emit('response_done');
  provider.emit('tool_call','x','assign_coding_task',{});
  voice.handleUserAudioChunk(Buffer.alloc(640).toString('base64'));
  assert(reports.active);
  assert.equal(forwarded,0);
  assert.ok(!voice.getTranscripts().some(t=>t.text.includes('电视剧背景')));
};
try{
  await voice.startSession();
  qwen.activeToolCallIds.add('pending');
  voice.announce('第一段');await wait(5);interference();unblock();await wait(10);interference();
  assert.deepEqual(sent,[1]);reports.acknowledge(1,'started');interference();
  voice.announce('第二段');reports.acknowledge(1,'played');
  await wait(670);assert.deepEqual(sent,[1,2]);reports.acknowledge(1,'played');
  assert(reports.active);assert.equal(clears,0);
  reports.stop();await wait(670);assert.deepEqual(sent,[1,2]);assert.equal(clears,1);
  await voice.stopSession();
  voice.announce('待机本机提醒');await wait(15);assert.equal(connections,1);
  assert.deepEqual(sent,[1,2,3]);
  reports.acknowledge(3,'interrupted');await wait(680);assert.deepEqual(sent,[1,2,3,4]);
  reports.acknowledge(4,'interrupted');await wait(680);assert.deepEqual(sent,[1,2,3,4]);
  voice.announce('取消播报');await wait(10);voice.clearAnnouncements();await wait(670);
  assert(!reports.active);assert.equal(sent.length,5);
  const failed=new ReportPlayer({short:detector,detector,clear:noop,changed:noop,render:noop,synth:async()=>{throw Error('device')}});
  assert.equal(await failed.play('test'),'unavailable');
  console.log('在途工具、三段保护、旧回执、主动停止、离线播报、异常补报一次、静音与设备不可用通过');
}finally{await voice.dispose()}

// Simulate only the ASR and network. Use the actual turn and local delivery logic.
const received=[],activity=[],commands=[];
const conversational=new Drama({...viewer,find:async q=>{received.push(q);return [example]},open:async c=>{activity.push(c);return {state:'playing',detail:'验证成功'}}},noop);
const recording=Object.assign(new EventEmitter(),{
  connect:async()=>{},disconnect:async()=>{},isConnected:()=>true,sendTextPrompt:noop,
  submitToolResult:(_id,result)=>commands.push(JSON.parse(result)),
});
const localReports=new ReportPlayer({short:detector,detector,clear:noop,changed:noop,render:id=>localReports.acknowledge(id,'played'),synth:async()=>Buffer.alloc(480)});
const dialogue=new LingxiOrchestrator({reports:localReports,createProvider:()=>recording,loadConfig:()=>cfg,readReceipt:async()=>Buffer.alloc(480),
  memory:{buildGreetingSystemPrompt:()=>'',appendSessionSummary:noop},onChange:noop,send:noop,
  onReviewSpeech:t=>conversational.handle(t),onToolCall:()=>assert.fail('找短剧不得误触编程模型')});
try{
  await dialogue.startSession();
  for(const [i,line] of lines.entries()){
    recording.emit('speech_started');
    recording.emit('tool_call',String(i),'assign_coding_task',{});
    recording.emit('transcript','user',line,true);
    recording.emit('response_done');
    await wait(5);
  }
  await wait(60);
  assert.equal(commands.length,4);
  assert.equal(received.length,1);assert.equal(activity.length,1);
  assert.deepEqual(received[0].tags,['穿越','古装','权谋']);
  assert.equal(commands.filter(e=>e.ok).length,0);
  assert.equal(dialogue.getTranscripts().filter(r=>r.role==='user').length,4);
  console.log('四轮转写，每次提前错调编程工具均被拦截，检索一次、打开一次。');
}finally{conversational.dispose();await dialogue.dispose()}

// Markup outside a ready video can block start. Do not read modal content.
const savedDocument=globalThis.document,savedStyle=globalThis.getComputedStyle,savedWindow=globalThis.window;
try {
  let width=310,visibility='visible';
  globalThis.document={querySelector:()=>null,querySelectorAll:selector=>selector.includes('login-scan-wp')?[{getBoundingClientRect:()=>({width,height:120})}]:[]};
  globalThis.window={};globalThis.getComputedStyle=()=>({visibility});
  const video={closest:()=>null,parentElement:null,paused:true,readyState:4,currentTime:0,getVideoPlaybackQuality:()=>({totalVideoFrames:1,droppedVideoFrames:0})};
  const page={locator:()=>({first:()=>({evaluate:fn=>fn(video)})})};
  assert.equal((await lib.exports.inspect(page)).login,true);
  visibility='hidden';
  assert.equal((await lib.exports.inspect(page)).login,false);
  visibility='visible';width=0;
  assert.equal((await lib.exports.inspect(page)).login,false);
  console.log('登录层在播放器外、已隐藏、尺寸为零三项通过。');
}finally{globalThis.document=savedDocument;globalThis.window=savedWindow;globalThis.getComputedStyle=savedStyle}
