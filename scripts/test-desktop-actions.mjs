import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
import {buildSync} from 'esbuild';
const require=createRequire(import.meta.url);
const mod={exports:{}};
const modules=['desktop/actions','desktop/driver','orchestrator','media/drama','board/desk','voice/qwen-omni','voice/report-player','board/voice-review','store/temporary-preferences','projects','store/memory-policy'];
const code=buildSync({stdin:{resolveDir:process.cwd(),contents:modules.map(f=>"export * from './electron/main/"+f+"'").join(';')},bundle:true,platform:'node',format:'cjs',external:['sherpa-onnx-node','ws','playwright-core'],write:false}).outputFiles[0].text;
new Function('module','exports','require',code)(mod,mod.exports,require);
const {DesktopActions,CuaDriver,webAddress,Drama,Desk,LingxiOrchestrator,QwenOmniRealtimeProvider,ReportPlayer,currentProject,VoiceReview,parseTemporary,readDecision}=mod.exports;
const noop=()=>{};

const received=[],calls=[];
let value='',title='about:blank',url='about:blank',fakeType=false,missingWindow=false,refuse=false;
const binding={tab_id:'j',target_id:'q'};
const port={close:noop,async call(tool,args){
  calls.push(tool);
  assert.ok(!['run_script','kill_app','clipboard_read','clipboard_write'].includes(tool));
  if(refuse)throw Error('offline');
  if(tool==='browser_prepare'){
    assert.equal(args.profile.mode,'isolated_new');
    return {prepared:true,action:'launched_isolated_browser',prepared_pid:41};
  }
  if(tool==='list_windows')return {windows:missingWindow?[]:[{pid:41,window_id:23,is_on_screen:true}]};
  if(tool==='bring_to_front')return {landed_on_target:true};
  if(tool==='get_browser_state'){
    if(args.pid)return {status:'ok',target_id:'q',tabs:[{active:true,tab_id:'j'}],mutation_allowed:true,binding_quality:'exact',endpoint_access_class:'driver_owned'};
    assert.equal(args.tab_id,'j');assert.equal(args.target_id,'q');
    return {status:'ok',...binding,page:{title,url},refs:[{frame:'main',role:'textbox',states:{editable:'plaintext'},value,visibility:'in_viewport',ref:'s1'}]};
  }
  if(tool==='browser_navigate'){url=args.url;title=new URL(url).hostname;value='';return {status:'ok',...binding}}
  if(tool==='browser_type'){if(!fakeType)value=args.text;return {effect:'unverifiable'}}
  throw Error(tool);
}};
const app=new DesktopActions((message,ok)=>received.push({message,ok}),port,async()=>[]);
const run=async raw=>{const n=received.length;const a=app.handle(raw);await app.settled();return received.length>n?received.at(-1):a};
const start='这些更专业的就不研究了。我现在想知道，你能不能打开浏览器操作我的电脑。';
assert.match((await run(start)).message,/独立浏览器/);assert.equal(calls.length,0);
assert.ok((await run('那你执行，给我看一下。')).ok);
assert.ok((await run('打开百度。')).ok);
assert.ok((await run('我要你在浏览器上面再输入百度。')).ok);
assert.equal(value,'百度');assert.equal(calls.filter(t=>t==='browser_prepare').length,1);
assert.ok((await run('我要打开百度。')).ok);
const n=calls.length;
assert.match((await run('你打不开百度吗？')).message,/上一次/);
for(const t of ['不要打开百度','先别打开百度','如果我说打开浏览器','打开 C:\\temp\\abc.cmd','打开 https://127.0.0.1','打开 http://localhost/','打开 file:///tmp/a','打开系统终端','在浏览器输入密码','点击付款','打开记事本然后删除文件','打开百度吗？']){
 const result=await run(t); assert.equal(calls.length,n,t);assert.ok(!result?.textOnly,t);
}
assert.equal(app.handle('打开详细面板'),null);assert.equal(app.handle('十分钟后提醒我打开百度'),null);
assert.equal(app.handle('给我设计一个浏览器插件'),null);assert.equal(app.handle('帮我做个短剧网站'),null);
for(const s of ['127.0.0.1','[::1]','https://user@example.org','http://example.org','jar:file:','data:text/plain,abc','https://server.local','https://0x7f000001','https://127.0.0.1:8080/'])assert.ok(!webAddress(s),s);
assert.ok((await run('打开 example.org')).ok);
fakeType=true;
assert.equal((await run('输入测试')).ok,false);
assert.equal(calls.filter(t=>t==='browser_type').length,2);
title='安全验证码';
assert.match((await run('输入文字')).message,/验证/);
assert.equal(calls.filter(t=>t==='browser_type').length,2);
refuse=true;
assert.equal((await run('打开百度')).ok,false);
assert.doesNotMatch(received.at(-1).message,/成功|拦截|重试|这就/);
const noDriver=new DesktopActions((message,ok)=>received.push({message,ok}),new CuaDriver(path.resolve('missing-driver-file.exe')));
noDriver.handle('打开浏览器');await noDriver.settled();
assert.match(received.at(-1).message,/未找到 CUA/);noDriver.dispose();
app.dispose();
console.log('原话、复用标签、输入回读、拒绝未确认输入、验证页、驱动缺失、开发和提醒分流通过');

// Exercise the timeout callback itself, including cleanup, without blocking on a hung process.
const silent = new CuaDriver();
let requests=0,closed=0;
silent.child={stdin:{writable:true,write:()=>{requests++;return true},end:()=>{closed++}}};
await assert.rejects(silent.rpc('tools/call',{},20),/操作超时，结果未确认/);
assert.deepEqual([requests,closed,silent.pending.size],[1,1,0]);

// A question is not permission. A delayed or unrelated follow-up cannot revive an old intent.
let clock=1000;
const pending=new DesktopActions(noop,port,async()=>[],()=>clock);
const previous=calls.length;
pending.handle(start);clock+=31000;
assert.match(pending.handle('那你执行，给我看一下。').message,/没有指定操作对象/);
pending.handle(start);pending.handle('先别打开');
assert.match(pending.handle('那你执行，给我看一下。').message,/没有指定操作对象/);
pending.handle('能搜索一下现在。');clock+=31000;
assert.equal(pending.handle('现在有哪些比较火的开源编排项目'),null);
assert.equal(calls.length,previous);pending.dispose();
console.log('驱动超时只发一次、过期操作、取消后接续、搜索上下文到期通过');

// Challenge the actual transport: a spoken confirmation that contradicts the receipt must never be audible.
const q=new QwenOmniRealtimeProvider({});
q.ws={readyState:1,send:noop};
const emit=(type,extra={})=>q.handleServerMessage(JSON.stringify({type,...extra}));
const read=async (heard)=>{
 const task=q.synthesizeReceipt('未能打开。',new AbortController().signal,'desktop');
 emit('response.created',{response:{id:'demo'}});
 emit('response.audio.delta',{response_id:'demo',delta:'AQID'});
 if(heard)emit('response.audio_transcript.done',{response_id:'demo',transcript:heard});
 emit('response.done',{response:{id:'demo',status:'completed'}});
 return task;
};
await assert.rejects(read('行，这就给你打开百度。'));
await assert.rejects(read('任务被拦了，我再试一次。'));
await assert.rejects(read(''));
assert.equal((await read('未能打开。')).length,3);

const audio=[],responses=[],transcript=[],announcements=[];
let failed;
const blocked=new DesktopActions((m,ok)=>{failed={m,ok}},port,async()=>[]);
const fake=Object.assign(new EventEmitter(),{connect:async()=>{},disconnect:async()=>{},isConnected:()=>true,sendTextPrompt:noop,submitToolResult:(...args)=>responses.push(args)});
const voice=new LingxiOrchestrator({loadConfig:()=>({dashscopeApiKey:'mock',projects:[],silenceTimeoutSec:0}),memory:{buildGreetingSystemPrompt:()=>'',appendSessionSummary:noop},
  createProvider:()=>fake,readReceipt:async()=>Buffer.alloc(480),onChange:noop,send:(k,b)=>{if(k==='lingxi:audio-delta')audio.push(b)},
  onReviewSpeech:t=>blocked.handle(t),onToolCall:()=>assert.fail('不允许转为编程任务')});
try{
 await voice.startSession();
 fake.emit('speech_started');
 fake.emit('audio_delta',Buffer.from('bad'));
 fake.emit('transcript','assistant','行，这就去打开百度。',true);
 fake.emit('tool_call','wrong','assign_coding_task',{});
 fake.emit('transcript','user','打开百度。',true);
 fake.emit('transcript','assistant','任务被拦了。',true);
 fake.emit('audio_delta',Buffer.from('bad'));
 fake.emit('response_done');
 await blocked.settled();await wait(25);
 assert.equal(failed.ok,false);assert.equal(audio.length,0);
 assert.equal(responses.length,1);assert.equal(responses[0][2],false);
 assert.ok(!voice.getTranscripts().some(t=>/这就|任务被拦/.test(t.text)));
 console.log('模型抢答、迟到语音、提前错调开发工具和回执改口均未对用户输出');
}finally{blocked.dispose();await voice.dispose()}
