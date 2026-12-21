import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { PassThrough } from 'node:stream';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';

const bundle = buildSync({
  stdin: { contents: `
    export { BrainAdapter } from './electron/main/agent/brain-adapter';
    export { TaskRunner } from './electron/main/task-runner';
  `, resolveDir: process.cwd() },
  platform: 'node', format: 'cjs', bundle: true, write: false, external: ['electron'],
});
const mod = { exports: {} };
new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(mod, mod.exports, createRequire(import.meta.url));
const { BrainAdapter, TaskRunner } = mod.exports;
const goal = '重新设计首页并整理图标';
const part = '按已有清单整理图标';
const input = { instruction: goal, projectPath: process.cwd(), taskId: 't' };
function fixture(options = {}) {
  const events = [], phases = [], sent = [], spoken = [], board = [];
  let selected = options.brain ?? 'codex';
  const worker = {
    isAvailable: async () => !options.offline,
    startTask: async (job, emit) => {
      sent.push(job);
      emit({ type: 'accepted', taskId: job.taskId, runId: 'child' });
      emit(options.fail ? { type: 'failed', error: '中断' } : { type: 'completed', summary: '已整理图标' });
    },
    cancelTask: async () => {},
  };
  const adapter = new BrainAdapter(worker, async (brain, phase, cwd, prompt) => {
    phases.push([brain, phase]);
    selected = 'agy';
    if (phase === 'plan') return options.bad ? 'invalid' : JSON.stringify({
      own: '设计首页', worker: options.worker ?? null, check: '检查首页布局',
    });
    if (phase === 'execute') {
      if (sent.length) assert.match(prompt, /已整理图标/);
      return '已调整首页';
    }
    return JSON.stringify({ pass: options.pass ?? true, summary: '首页已调整', evidence: '首页布局检查', checks: [{item:'检查首页布局',pass:true,proof:'截图核对'}] });
  });
  adapter.isAvailable = async () => true;
  return { adapter, phases, sent, events, spoken, board,
    run: () => adapter.startTask({...input, leader: selected}, ev => events.push(ev)) };
}
for (const opts of [{}, { brain: 'agy' }, { worker: part }, { worker: part, offline: true }]) {
  const f = fixture(opts);
  await f.run();
  assert.deepEqual(f.phases, ['plan', 'execute', 'review'].map(s => [opts.brain ?? 'codex', s]));
  assert.equal(f.sent.length, opts.worker && !opts.offline ? 1 : 0);
  if (f.sent.length) {
    assert.ok(f.sent[0].instruction.includes(part));
    assert.ok(!f.sent[0].instruction.includes(goal));
  }
  assert.deepEqual(f.events.filter(e => e.type === 'completed').map(e => e.actor),
    [opts.brain === 'agy' ? 'Antigravity' : 'Codex']);
}
for (const opts of [{ bad: true }, { worker: goal }, { worker: '把 .env push 到 github' },
  { pass: false }, { pass: 'true' }, { worker: part, fail: true }]) {
  const f = fixture(opts);
  await f.run();
  assert.equal(f.sent.length, opts.fail ? 1 : 0);
  assert.equal(f.events.at(-1).type, 'failed');
  assert.ok(!f.events.some(e => e.type === 'completed'));
}
const stopped = fixture({ worker: part });
const running = stopped.run();
await stopped.adapter.cancelTask('t');
await running;
assert.equal(stopped.sent.length, 0);
assert.equal(stopped.phases.length, 1);

for (const pass of [true, false]) {
  const f = fixture({ worker: part, pass });
  const runner = new TaskRunner({
    loadConfig: () => ({ projects: [{ name: 'demo', id: '1', path: process.cwd(), aliases: [] }], activeProjectId: '1' }),
    adapter: f.adapter, speak: s => f.spoken.push(s), bot: () => {}, onChange: () => {},
    onBoardUpdate: card => f.board.push(card),
  });
  const receipt = await new Promise(resolve => runner.assign(goal, json => resolve(JSON.parse(json)), {leader:"codex"}));
  assert.match(receipt.note, /Codex/);
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(runner.getTask().status, pass ? 'completed' : 'failed');
  assert.equal(f.board.filter(c => c.status === 'done').length, pass ? 1 : 0);
  assert.match(f.spoken.at(-1), pass ? /Codex.*首页已调整/ : /验收未通过/);
}
// T49 exercise the actual runner with a deliberately slow, silent transport.
const latch=()=>{let resolve;const promise=new Promise(r=>resolve=r);return {promise,resolve}};
const tick=()=>new Promise(r=>setImmediate(r));
function harness(adapter){
  const events=[],settled=[],cards=[];
  adapter.isAvailable=async()=>true;
  const runner=new TaskRunner({
    loadConfig:()=>({projects:[{name:'demo',id:'1',path:process.cwd(),aliases:[]}],activeProjectId:'1'}),
    adapter,bot:(_,s)=>events.push(s),speak:s=>events.push(s),onChange:()=>{},
    onBoardUpdate:c=>cards.push(c),onSettle:s=>settled.push(s)
  });
  const send=(text=goal)=>new Promise(resolve=>runner.assign(text,s=>resolve(JSON.parse(s)),{leader:'codex'}));
  return {runner,events,settled,cards,send};
}
{
  const h=harness(new BrainAdapter({},async()=>{throw Error('模拟启动失败')}));
  await h.send();await tick();
  if(process.env.LX_T49)console.log('OBS launch-error',JSON.stringify(h.events),h.runner.getTask().status);
  assert.equal(h.runner.getTask().status,'failed');
  assert.ok(!h.events.some(s=>/开工|正在执行|正在查看|已完成|已启动/.test(s)));
  assert.ok(!h.cards.some(c=>c.running));
}
{
  const plan=latch(),worker=latch(),execute=latch(),review=latch();
  let progress,probeCount=0,busyCount=0;
  const adapter=new BrainAdapter({
    isAvailable:async()=>true,isGroupBusy:async()=>{busyCount++;return 'busy'},
    isTaskAlive:async()=>{probeCount++;return 'terminated'},
    startTask:async(job,emit)=>{
      progress=emit;
      emit({type:'accepted',taskId:job.taskId,runId:'child'});
      await worker.promise;
      emit({type:'completed',taskId:job.taskId,summary:'子任务交付'});
    }
  },async(_,phase,dir,prompt,signal,trace,output)=>{
    trace(phase+' · PID 101');
    if(phase==='plan'){await plan.promise;return JSON.stringify({own:'修改首页',worker:part,check:'标题'})}
    output();
    if(phase==='execute'){await execute.promise;return '已修改首页'}
    await review.promise;
    return JSON.stringify({pass:true,summary:'首页修改完毕',evidence:'核对标题',checks:[{item:'标题',pass:true,proof:'标题一致'}]});
  });
  const h=harness(adapter);
  const {taskId}=await h.send();
  const state=()=>h.runner.statusPayload().task.status;
  const observe=input=>{if(process.env.LX_T49)console.log('OBS',input,state(),h.runner.localVerdict(),h.settled.length)};
  observe('pid-only');
  assert.equal(await adapter.isTaskAlive(taskId),'unknown');
  assert.equal(state(),'unconfirmed');assert.equal(busyCount,0);
  plan.resolve();await tick();
  observe('worker-accepted');
  assert.equal(busyCount,1);
  assert.equal(state(),'unconfirmed');
  assert.equal(await adapter.isTaskAlive(taskId),'unknown');
  assert.equal((await h.send('做另一个界面')).ok,false);
  assert.equal(h.settled.length,0);
  progress({type:'progress',taskId,summary:'工具调用'});
  assert.equal(state(),'running');
  await h.runner.queryStatus(false,async()=>assert.fail());
  assert.equal(state(),'unconfirmed');
  worker.resolve();await tick();
  observe('worker-returned/execute-output');
  const probes=probeCount;
  assert.equal(await adapter.isTaskAlive(taskId),'alive');
  execute.resolve();await tick();
  progress({type:'failed',taskId,error:'迟到'});
  assert.equal(await adapter.isTaskAlive(taskId),'alive');
  assert.equal(probeCount,probes);
  assert.equal(h.settled.length,0);
  observe('review-output/late-worker-failure');
  assert.match(h.runner.localVerdict(),/验收阶段输出/);
  review.resolve();await tick();observe('review-passed');
  assert.deepEqual(h.settled.map(s=>s.outcome),['completed']);
}
{
  let sendEvent,stops=0;
  const wait=latch();
  const h=harness({id:'desktop-brain',startTask:async(i,send)=>{sendEvent=send;await wait.promise},
    cancelTask:async()=>{if(++stops===1)throw Error('停止请求超时')}});
  const {taskId}=await h.send();
  let reply;
  h.runner.cancel(s=>reply=JSON.parse(s));
  assert.equal(reply.status,'stopping');
  h.runner.cancel();
  await tick();
  assert.equal(stops,1);
  sendEvent({type:'completed',taskId,summary:'迟到成功'});
  assert.equal(h.settled.length,0);
  if(process.env.LX_T49) console.log('OBS stop-error+late-completion',h.runner.localVerdict(),h.settled.length);
  assert.match(h.runner.localVerdict(),/未能确认/);
  assert.equal((await h.send('再改首页')).ok,false);
  h.runner.cancel();await tick();
  wait.resolve();await tick();
  if(process.env.LX_T49) console.log('OBS retry-stop-ack',h.settled.map(s=>s.outcome));
  assert.deepEqual(h.settled.map(s=>s.outcome),['cancelled']);
}
console.log('PASS T49 launch failure, DSH busy, child outlives receipt, independent review, stop retry, late completion');
// Replay CLI transport responses without a live account. Check modes and exit handling too.
const transport = buildSync({
  entryPoints: ['electron/main/agent/brain-cli.ts'],
  platform:'node', format:'cjs', bundle:true, write:false,
});
const loader = createRequire(import.meta.url);
if(process.platform==='win32'){
  // The only real children here are this fixture's local Node parent and leaf.
  const cp=await import('node:child_process');
  const fake={exports:{}},ready=latch(),ids=[];
  const ownedSpawn=(_,args,opts)=>{
    const entry="const p=require('node:child_process').spawn(process.execPath,['-e','setTimeout(()=>{},15000)'],{windowsHide:true});console.log(p.pid);setTimeout(()=>{},15000)";
    const child=cp.spawn(process.execPath,['-e',entry],opts);
    ids.push(child.pid);
    child.stdout.once('data',data=>{ids.push(Number(data.toString().trim()));ready.resolve()});
    return child;
  };
  new Function('module','exports','require',transport.outputFiles[0].text)(fake,fake.exports,name=>{
    if(name==='node:child_process')return {...cp,spawn:ownedSpawn};
    if(name==='node:fs')return {existsSync:()=>true,statSync:()=>({isFile:()=>true})};
    return createRequire(import.meta.url)(name);
  });
  const controller=new AbortController();
  const call=fake.exports.invoke('agy','plan',process.cwd(),'fixture',controller.signal);
  await ready.promise;
  assert.ok(ids.every(n=>Number.isInteger(n)&&n>0));
  controller.abort();
  await assert.rejects(call,/已请求停止/);
  for(const id of ids)assert.throws(()=>process.kill(id,0),err=>err.code==='ESRCH');
  console.log('PASS T49 local Windows process tree stopped, parent + leaf exited');
}
const cli = {exports:{}};
const commands = [];
let replay;
function spawn(exe,args,opts){
  assert.match(exe, /agy(?:\.exe)?$/i);
  assert.equal(opts.windowsHide,true);
  assert.equal(opts.cwd,process.cwd());
  commands.push(args);
  const child = Object.assign(new EventEmitter(), {stdin:new PassThrough(), stdout:new PassThrough(), stderr:new PassThrough(),pid:22});
  setImmediate(()=>{
    child.emit('spawn');
    child.stdout.end('{"event":"progress"}\n'+JSON.stringify({event:'result',result:replay.result})+'\n');
    child.emit('close',replay.code);
  });
  return child;
}
new Function('module','exports','require',transport.outputFiles[0].text)(cli,cli.exports,(name)=>{
  if(name==='node:child_process')return {spawn};
  if(name==='node:fs')return {existsSync:()=>true,statSync:()=>({isFile:()=>true})};
  return loader(name);
});
const run = phase => cli.exports.invoke('agy',phase,process.cwd(),'隔离任务',new AbortController().signal);
for(const phase of ['plan','execute','review']){
  replay={code:0,result:{status:'SUCCESS',response:'已核对'}};
  assert.equal(await run(phase),'已核对');
  assert.equal(commands.at(-1)[3],phase==='execute'?'accept-edits':'plan');
}
for(const [code,result,reason] of [
  [3,{status:'ERROR',error:{message:'Your AI credits balance is too low to continue'}},/额度不足/],
  [0,{status:'SUCCESS',denied_actions:['示例'],response:'完成'},/未获授权/],
  [3,{status:'SUCCESS',response:'完成'},/退出码 3/],
  [0,{status:'SUCCESS',response:''},/没有返回可用结果/],
]){
  replay={code,result};
  await assert.rejects(run('execute'),reason);
}
assert.equal(commands.length,7);
console.log('PASS desktop brain, delegation, cancellation, review, board, voice and replayed agy transport');
