// Visible opt-in Windows check. No user's profile, key, microphone or prior browser.
import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import {execFileSync} from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {EventEmitter} from 'node:events';
import {setTimeout as wait} from 'node:timers/promises';
const require=createRequire(import.meta.url);
const folder=process.argv.find(a=>a.startsWith('--package='))?.slice(10);
assert.ok(folder&&process.argv.includes('--visible'),'Use --visible --package=release/<version>/win-unpacked');
const asar=path.resolve(folder,'resources/app.asar');
const prod=require('@electron/asar').extractFile(asar,path.normalize('dist/main/index.cjs')).toString();
assert.equal(prod,fs.readFileSync('dist/main/index.cjs','utf8'),'package differs from dist');
const end=prod.indexOf('var isSmokeTest = ');
assert.ok(end>prod.indexOf('function localSpeech(text)')&&end>0);
// Stop before Electron bootstrap. Use the actual bundled singletons and localSpeech.
const noop=()=>{};
const cfg={dashscopeApiKey:'mock',projects:[],silenceTimeoutSec:0,taskVoiceFeedback:true};
const api=new Function('require','__dirname','module','cfg',prod.slice(0,end)+
  '\nconfigStore={load:()=>cfg};return {LingxiOrchestrator,desktopActions,drama,player,localSpeech,install(v){orchestrator=v}}')(
  x=>x==='electron'?{app:{setAppUserModelId:noop,disableHardwareAcceleration:noop,commandLine:{appendSwitch:noop}}}:require(x),
  path.resolve('dist/main'),{exports:{}},cfg);
const {desktopActions:actions,player,drama}=api;
const fake=Object.assign(new EventEmitter(),{connect:async()=>{},disconnect:async()=>{},isConnected:()=>true,sendTextPrompt:noop,submitToolResult:noop});
const routes=[],results=[],frames=[],calls=[],problems=[];
let unexpected=0,notesPid,windowPid,wrote=false;
const notes=()=>execFileSync('tasklist.exe',['/FI','IMAGENAME eq notepad.exe','/FO','CSV','/NH'],{encoding:'utf8',windowsHide:true});
const voice=new api.LingxiOrchestrator({loadConfig:()=>cfg,memory:{buildGreetingSystemPrompt:()=>'',appendSessionSummary:noop},
  createProvider:()=>fake,readReceipt:async()=>Buffer.alloc(480),onChange:noop,send:noop,
  onReviewSpeech:t=>{const r=api.localSpeech(t);routes.push(r);return r},onToolCall:()=>{unexpected++}});
api.install(voice);
const announce=voice.systemSay.bind(voice);
voice.systemSay=m=>{results.push(m);return announce(m)};
const port=actions.port,call=port.call.bind(port);
port.call=async(n,p)=>{
  calls.push(n);
  const r=await call(n,p);
  if(n==='get_browser_state'&&r.page){
    const u=new URL(r.page.url);
    frames.push({host:u.hostname,path:u.pathname.slice(0,16),title:r.page.title.slice(0,42),input:r.refs?.some(x=>x.value==='百度')});
  }
  if(n==='launch_app'&&r.running)notesPid=r.pid;
  if(n==='list_windows'&&notesPid&&p.pid===notesPid){
    const win=r.windows.find(w=>w.pid===notesPid);
    if(win)frames.push({window:win.bounds});
  }
  if(n==='get_window_state'&&r.pid===notesPid){
    windowPid=r.pid;
    wrote=r.elements?.some(e=>e.role==='Edit'&&e.value==='灵犀输入核验');
    frames.push({editReadback:wrote});
  }
  return r;
};
async function turn(line,expected){
 const pos=results.length,seq=routes.length,n=calls.length,f=frames.length,ts=Date.now();
 fake.emit('speech_started');
 fake.emit('transcript','assistant','我保证这就去做。',true);
 fake.emit('tool_call','wrong-'+seq,'assign_coding_task',{});
 fake.emit('transcript','user',line,true);
 fake.emit('response_done');
 await actions.settled();
 if(line.includes('抖音'))while(results.length===pos&&Date.now()-ts<48000)await wait(125);
 await wait(160);
 const r=routes[seq],msg=results[pos]||r?.message||'没有路由到本机';
 const ok=!!r&&expected.test(msg);
 console.log(JSON.stringify({line,msg,ok,ms:Date.now()-ts,tools:calls.slice(n),observed:frames.length===f?undefined:frames.at(-1)}));
 if(!ok)problems.push(line);
}
try{
 await voice.startSession();
 if(!process.argv.includes('--core')){
   await turn('呃，帮我打开浏览器，我想刷抖音了。',/抖音.*(?:验证|播放|无法访问|登录)/);
   await turn('能搜索一下现在。',/要搜什么/);
   await turn('现在有哪些比较火的开源 Agent 编排项目',/搜索结果页|验证|没有核实|未核实/);
 }
 await turn('这些更专业的就不研究了。我现在想知道，你能不能打开浏览器操作我的电脑。',/独立浏览器/);
 await turn('那你执行，给我看一下。',/专用浏览器窗口已打开/);
 if(!process.argv.includes('--core'))await turn('你打开我的浏览器，打开抖音。',/抖音.*(?:验证|播放|无法访问|登录)/);
 await turn('打开百度。',/已打开百度首页/);
 await turn('我要你在浏览器上面再输入百度。',/已核对浏览器输入框中的文字/);
 if(!frames.some(f=>f.input&&f.host==='www.baidu.com'))problems.push('Baidu field');
 await turn('我要打开百度。',/已打开百度首页/);
 await turn('你打不开百度吗？',/上一次电脑操作的记录是，已打开百度首页/);
 await turn('打开 example.org',/已打开并核对目标网页/);
 if(!frames.some(f=>f.host==='example.org'&&f.title==='Example Domain'))problems.push('independent URL');
 await turn('不要打开百度',/未执行/);
 await turn('打开不存在的演示工具零七一',/没有匹配/);
 if(!/notepad\.exe/i.test(notes())){
   await turn('打开记事本',/记事本窗口已打开/);
   if(Number.isSafeInteger(notesPid)&&notesPid>0&&notes().includes('"'+notesPid+'"')){
     await turn('把窗口调成900乘600',/已核对窗口大小/);
     await turn('在记事本输入灵犀输入核验',/输入并核对/);
     if(!wrote)problems.push('Notepad field');
   }else problems.push('missing Notepad PID');
 }else problems.push('existing Notepad, skipped');
 if(voice.getTranscripts().some(t=>t.text.includes('我保证这就去做')))problems.push('false promise');
 console.log(JSON.stringify({unexpected,problems,verifiedText:wrote}));
 assert.equal(unexpected,0);assert.deepEqual(problems,[]);
}finally{
 actions.dispose();drama.dispose();await player.close().catch(noop);await voice.dispose();
 // Only the new test process while it still contains our exact sentinel.
 if(wrote&&windowPid===notesPid&&notes().includes('"'+notesPid+'"'))process.kill(notesPid);
}
