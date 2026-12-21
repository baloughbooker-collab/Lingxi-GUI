import assert from 'node:assert/strict';
import {createRequire} from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {buildSync} from 'esbuild';

const require=createRequire(import.meta.url);
const mod={exports:{}};
const modules=['desktop/actions','desktop/selection','desktop/discovery','desktop/targets','desktop/driver'];
const code=buildSync({stdin:{resolveDir:process.cwd(),contents:modules.map(f=>`export * from './electron/main/${f}'`).join(';')},bundle:true,platform:'node',format:'cjs',external:['sherpa-onnx-node','ws','playwright-core'],write:false}).outputFiles[0].text;
new Function('module','exports','require',code)(mod,mod.exports,require);
const {DesktopActions,pickOnce,readSelection}=mod.exports;

const noop=()=>{};
const settle=()=>new Promise(r=>setTimeout(r,30));

/* ---------- 选中项：只认一份、只在可信路径、只读普通文本 ---------- */
// 用户目录下建测试目录（临时目录在 AppData 里，会被可信范围规则挡掉）。
const root=fs.mkdtempSync(path.join(os.homedir(),'lx-pick-'));
const file=(name,body='x')=>{const p=path.join(root,name);fs.writeFileSync(p,body);return p};
const good=file('笔记.txt','hello');
const big=file('big.txt','x'.repeat(9*1024*1024));
file('说明.md');
file('报告.pdf');
const outside=path.join(os.homedir(),`lx-outside-${process.pid}.txt`);
fs.writeFileSync(outside,'x');
const rows=(paths,files=(p)=>true)=>({hwnd:9,foreground:true,count:paths.length,paths});
const pick=async(p)=>pickOnce([p],root);

await assert.rejects(()=>pick({hwnd:1,foreground:true,count:2,paths:[good,good]}),/选中了多件/,'多选拒绝');
await assert.rejects(()=>pick({hwnd:1,foreground:false,count:1,paths:[good]}),/前台没有可核对的选中项/,'后台窗口拒绝');
await assert.rejects(()=>pickOnce([{hwnd:1,foreground:true,count:1,paths:[good]},{hwnd:2,foreground:true,count:1,paths:[good]}],root),/前台有多个选区/,'多个前台拒绝');
await assert.rejects(()=>pick({hwnd:1,foreground:true,count:0,paths:[]}),/没有选中文件/,'空选拒绝');
await assert.rejects(()=>pick({hwnd:1,foreground:true,count:1,paths:[path.join(root,'报告.pdf')]}),/只打开普通文本/,'非文本拒绝');
await assert.rejects(()=>pick({hwnd:1,foreground:true,count:1,paths:[big]}),/文件过大/,'超大拒绝');
await assert.rejects(()=>pick({hwnd:1,foreground:true,count:1,paths:[outside]}),/不在你的目录范围内/,'越界拒绝');
await assert.rejects(()=>pick({hwnd:1,foreground:true,count:1,paths:[path.join(root,'.secret.txt')]}),/不适合语音打开/,'隐藏名拒绝');
await assert.rejects(()=>pick({hwnd:1,foreground:true,count:1,paths:[path.join(root,'令牌.txt')]}),/不适合语音打开/,'凭据名拒绝');
await assert.rejects(()=>pick({hwnd:1,foreground:true,count:1,paths:[path.join(process.env.SystemRoot||'C:\\Windows','notes.txt')]}),/系统或凭据目录/,'系统目录拒绝');
const one=await pick(rows([good]));
assert.equal(one.name,'笔记.txt','正常选中');
assert.equal(one.file,fs.realpathSync(good),'返回真实路径');

// 连读两次：选区变了就不认。
let n=0;
await assert.rejects(()=>readSelection(root,async()=>{n++;return [{hwnd:1,foreground:true,count:1,paths:[n===1?good:path.join(root,'说明.md')]}]}),/选区刚刚变了/,'选区变化拒绝');
const stable=await readSelection(root,async()=>[{hwnd:1,foreground:true,count:1,paths:[good]}]);
assert.equal(stable.name,'笔记.txt','选区稳定通过');

/* ---------- 应用清单：两种来源、多候选不取第一条 ---------- */
const calls=[];
const launchPort={close:noop,async call(tool,args){
  calls.push({tool,args});
  if(tool==='launch_app')return {running:true,pid:7};
  if(tool==='list_windows')return {windows:[{pid:7,window_id:1,is_on_screen:true}]};
  if(tool==='bring_to_front')return {landed_on_target:true};
  throw Error(tool);
}};
const make=(apps)=>new DesktopActions(noop,launchPort,apps);
const exec=async(app,value)=>{
  try{return {ok:true,text:await app.controls.execute({kind:'open',value},noop)}}
  catch(e){return {ok:false,text:e.message}}
};
const launched=()=>calls.filter(c=>c.tool==='launch_app');

// 名字相同、身份不同，即便 exe 的主名相同也不能自动选。
let app=make(async()=>[
  {Name:'MyTool',AppID:'MyTool.Exe_8wekyb3d8bbwe!App',source:'start'},
  {Name:'MyTool',AppID:'C:\\Tools\\MyTool.exe',source:'install'}
]);
calls.length=0;
let r=await exec(app,'MyTool');
assert.equal(r.ok,false,'同名两个来源不得按排列顺序启动');
assert.equal(launched().length,0);

// 名字对得上但证明不了是同一个程序：不合并，也不取第一条。
app=make(async()=>[
  {Name:'记事本',AppID:'Microsoft.WindowsNotepad_8wekyb3d8bbwe!App',source:'start'},
  {Name:'记事本',AppID:'C:\\Tools\\notepad.exe',source:'install'}
]);
calls.length=0;
r=await exec(app,'记事本');
assert.equal(r.ok,false,'无法证明同一程序时不启动');
assert.match(r.text,/多个同名应用/,'无法证明时提示说全名');
assert.equal(launched().length,0,'无法证明时不启动进程');

// 两个不同程序同名：不取第一条。
app=make(async()=>[
  {Name:'音乐',AppID:'A.B_1!App',source:'start'},
  {Name:'音乐',AppID:'C:\\Tools\\player.exe',source:'install'}
]);
calls.length=0;
r=await exec(app,'音乐');
assert.equal(r.ok,false,'同名冲突不启动');
assert.match(r.text,/多个同名应用/,'同名冲突提示');
assert.equal(launched().length,0,'同名冲突不调用启动');

// 注册表来源落在系统目录：拒绝。
app=make(async()=>[{Name:'系统记事本',AppID:path.join(process.env.SystemRoot||'C:\\Windows','System32','notepad.exe'),source:'install'}]);
calls.length=0;
r=await exec(app,'系统记事本');
assert.equal(r.ok,false,'系统目录安装来源拒绝');
assert.match(r.text,/安装位置发生变化或来源不明|该系统工具不支持语音启动/,'系统工具提示');
assert.equal(launched().length,0,'系统目录不启动');

// 即使名字一致，用户可写目录的程序也不能由语音直接启动。
app=make(async()=>[{Name:'mytool',AppID:'C:\\Tools\\mytool.exe',source:'install'}]);
calls.length=0;
r=await exec(app,'mytool');
assert.equal(r.ok,false);
assert.equal(launched().length,0);

// 清单缓存：过期重读，本次没命中再读一次。
let reads=0,clock=1_000;
app=new DesktopActions(noop,launchPort,async()=>{reads++;return reads<2?[]:[{Name:'计算器',AppID:'Microsoft.WindowsCalculator_8wekyb3d8bbwe!App',source:'start'}]},()=>clock);
calls.length=0;
r=await exec(app,'计算器');
assert.equal(r.ok,true,'未命中重读清单: '+r.text);
assert.equal(reads,2,'未命中重读一次');
clock+=11*60*1000;
calls.length=0;
r=await exec(app,'计算器');
assert.equal(r.ok,true,'缓存过期重读: '+r.text);
assert.equal(reads,3,'过期后重读');

/* ---------- 听写里的命令只当文字 ---------- */
const webCalls=[];
const webPort={close:noop,async call(tool,args){
  webCalls.push(tool);
  if(tool==='browser_prepare')return {prepared:true,action:'launched_isolated_browser',prepared_pid:41};
  if(tool==='list_windows')return {windows:[{pid:41,window_id:23,is_on_screen:true}]};
  if(tool==='bring_to_front')return {landed_on_target:true};
  if(tool==='get_browser_state'){
    if(args.pid)return {status:'ok',target_id:'q',tabs:[{active:true,tab_id:'j'}],mutation_allowed:true,binding_quality:'exact',endpoint_access_class:'driver_owned'};
    return {status:'ok',target_id:'q',tab_id:'j',page:{title:'百度一下',url:'https://www.baidu.com/'},refs:[{frame:'main',role:'textbox',states:{editable:'plaintext'},value:'',visibility:'in_viewport',ref:'s1'}]};
  }
  if(tool==='browser_navigate')return {status:'ok',target_id:'q',tab_id:'j'};
  if(tool==='browser_type')return {effect:'confirmed'};
  throw Error(tool);
}};
const desk=new DesktopActions(noop,webPort,async()=>[]);
await desk.controls.execute({kind:'open',value:'百度'},noop);
webCalls.length=0;
const said=desk.handle('帮我输入“打开百度”');
assert.ok(said&&said.textOnly,'听写按输入处理');
await settle();await desk.settled();
assert.ok(webCalls.includes('browser_type'),'只写入文字');
assert.ok(!webCalls.includes('browser_navigate'),'不触发导航');
assert.ok(!webCalls.includes('browser_click'),'不触发提交');

/* ---------- 选中项入口 ---------- */
assert.ok(desk.handle('打开我选中的文件')?.textOnly,'选中文件进入操作队列');

fs.rmSync(root,{recursive:true,force:true});
fs.rmSync(outside,{force:true});
console.log('PASS desktop discovery: selection single/foreground/multi/text/size/scope/secret/system, stable double read, app identity/conflict/system/install/cache, dictation stays text, selection intent');
