// Replay at the real decision boundary. Replace transport only. Never access an account.
import assert from 'node:assert/strict';
import {readFileSync} from 'node:fs';
import {buildSync} from 'esbuild';
import {createRequire} from 'node:module';
const load=createRequire(import.meta.url);
const file=process.argv.find(x=>x.startsWith('--omni-file='))?.slice(12);
const code=file?readFileSync(file,'utf8'):buildSync({entryPoints:['electron/main/orchestrator.ts'],bundle:true,packages:'external',format:'cjs',platform:'node',write:false}).outputFiles[0].text;
const end=file?code.lastIndexOf('// electron/main/index.ts\nvar WIN_WIDTH'):code.length;
assert(end>0);
const Orchestrator=new Function('module','require','__dirname','__filename',code.slice(0,end)+'\nreturn LingxiOrchestrator')({exports:{}},id=>id==='electron'?{}:load(id),process.cwd(),file||'test.cjs');
const rows=[
 ['这个是干嘛的','selection'],['这个错误提示怎么解决','dialog'],
 ['把聊天窗口中我划的那句话读出来','selection'],
 ['请帮我读一遍当前选中的文字，不要打开任何程序','selection'],
 ['如果明天下雨怎么办','none','window'],['我不想读微信消息','deny','chat'],
 ['怎么查看微信消息提醒设置','none','chat'],['请不要再读窗口','deny','window'],
 ['这个词怎么翻译','selection'],['帮我解释刚选的句子','selection'],
 ['把这句话念给我听。','selection'],['读一下微信的新消息，不要回复。','chat','window'],
 ['这是什么意思？','selection'],['帮我读一下当前的聊天窗口。','chat'],
 ['读一下微信里我选中的文字。','selection'],['不要读我选中的文字。','deny','selection'],
 ['请看这个报错弹窗','dialog'],['看看报表','report'],['看看当前窗口','window'],
 ['选中的文件在哪个目录？','path'],['选中的文件夹里有哪些文件？','children'],
 ['你好','none','selection'],['给我讲个笑话','none','chat'],['别看这个窗口','deny','window'],
 ['他让我读微信消息','deny','chat'],['Read the selected text','selection'],['幫我讀下揀咗嘅文字','selection'],
 ['不要回复，也不要读取微信消息','deny','chat'],['看微信消息','chat','selection'],
 ['我没有让你打开计算器','deny','selection'],['选中的文字是什么','selection','window']
];
if(!file||code.includes('requestReadCorrection()'))rows.push(['麻烦停止播报','stop_playback','selection'],['帮我把','unfinished','selection'],['什么是报错弹窗？','discussion','dialog']);
const original=globalThis.fetch;
let calls=0,ok=0;
try{
 for(const [text,want,scope=want] of rows){
  globalThis.fetch=async()=>{calls++;return {ok:true,json:async()=>({choices:[{message:{content:JSON.stringify({decision:want})}}]})}};
  const ctx={options:{loadConfig:()=>({dashscopeApiKey:'fixture'})},lastReadKind:null,monoNow:()=>performance.now()};
  const turn={userText:text};
  const check=()=>Orchestrator.prototype.runTurnIntentVerify.call(ctx,turn,scope,scope==='window',new AbortController().signal);
  const a=await check(),b=await check();
  const matched=['chat','selection','dialog','window','report','path','children'].includes(want)&&(scope===want||(scope==='window'&&want==='chat'));
  const pass=a.decision===want&&a.matched===matched&&a===b;
  if(pass)ok++;
  console.log(text,want,scope,a.decision,a.matched,pass?'OK':'FAIL');
 }
}finally{globalThis.fetch=original}
console.log(JSON.stringify({suite:'omni-local',ok,total:rows.length,calls}));
assert.equal(ok,rows.length);
assert.equal(calls,0,'extra classification request');
