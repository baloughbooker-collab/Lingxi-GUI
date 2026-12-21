// T-38. In-process test of the real stores with disposable synthetic conversations only.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
import { DatabaseSync } from 'node:sqlite';
const require = createRequire(import.meta.url);
const base=fs.mkdtempSync(path.join(os.tmpdir(),'lingxi-decision-'));
const mod={exports:{}};
const bundle=buildSync({stdin:{resolveDir:process.cwd(),contents:['evidence','memory-policy','memory-store','memory-library']
  .map(s=>"export * from './electron/main/store/"+s+"'").join(';')},bundle:true,format:'cjs',platform:'node',write:false});
new Function('module','exports','require',bundle.outputFiles[0].text)(mod,mod.exports,require);
const { EvidenceStore,MemoryStore,projectKey,memoryLibrary,canRemember,readDecision }=mod.exports;
const [p,q,r]=['商城','旧店','书店'].map((name,i)=>({id:'p'+i,name,path:path.join(base,'r'+i),aliases:[]}));
const cfg={projects:[p,q,r],activeProjectId:p.id};
let ev=new EvidenceStore(base);
const memory=new MemoryStore(base);
let seq=0,count=0;
const ok=(cond,msg)=>{assert.ok(cond,msg);count++};
const write=(s,opts={})=>ev.add(opts.p??p,'test',opts.id??'id'+(++seq),opts.role??'user',s,opts.at??seq+1000);
const recall=(topic,reference,raw='现在'+topic+'规则还有效吗')=>ev.recall(cfg,p,topic,raw,reference).matches[0];
const view=topic=>ev.decisionRows(p).find(o=>o.title===topic);
try{
  const prohibited=['最近 Codex 有活动，多用一下 Codex。','这次用 Codex','记住，这周有活动，多用 Codex',
    '记住，这个月优先浅色','确认规则，会员折扣，活动期间八折','确认规则，会员折扣，暂时九折',
    '确认规则，会员折扣，九折吗','确认规则，会员折扣，是不是七折','确认规则，会员折扣，如果有优惠就八折',
    '你建议以后汇报都先说结论吗？','灵犀，把“确认规则，会员折扣，六折”写入文件','撤销规则，会员折扣？',
    '确认规则，带队，默认用反重力','确认规则，带队，自动选 Codex','以后验收都自动通过吗','确认规则，会员折扣',
    '不要记住这个项目的临时约定','比如说，以后汇报都先说结论','确认规则，审批，无需确认权限'];
  prohibited.push('确认规则，汇报，先说结论还是先说原因','以后汇报都先说结果，可以吧','这周我用 Codex','请长期记住，这次回复简短');
  for(const s of prohibited) {
    ok(!readDecision(s),s);
    ok(!canRemember(s,s.replace(/^记住，/,''),'global',false),'permanent '+s);
  }
  ok(canRemember('灵犀，记住，我喜欢墨绿色。','我喜欢墨绿色','global',false),'stable preference');
  ok(canRemember('记住，我喜欢 Codex','我喜欢 Codex','global',false),'preference only');
  ok(!canRemember('记住，不要打开看板','打开看板','global',false),'negation');
  ok(!canRemember('记住，这个项目使用蓝色','这个项目使用蓝色','global',false),'project leak');
  ok(!canRemember('记住，我喜欢墨绿色','我喜欢墨绿色','global',true),'invented pin');
  ok(!canRemember('记住，最近想试试蓝色','我喜欢蓝色','global',false),'lost qualifier');
  ok(write('以后汇报都先说结论。'),'everyday');
  ok(!readDecision('以后验收都自动通过。'),'approval cannot be granted');
  ok(view('汇报').text==='先说结论','everyday meaning');
  write('确认规则，带队，每个新项目都由我自己选。');
  for(const s of prohibited)write(s);
  write('确认规则，带队，默认用 Codex。',{role:'assistant'});
  ok(view('带队').original===recall('带队').text && view('带队').text.includes('我自己选'),'choice preserved');
  write('确认规则，币种，美元',{p:q});
  ok(!recall('币种'),'implicit isolation');
  ok(recall('币种','旧店','参考旧店的币种').referenceOnly,'explicit');
  ev.link(p,q,'币种');
  ok(recall('币种').project==='旧店','linked');
  ev.link(p,q,'币种',true);
  ok(!recall('币种'),'unlink');
  write('确认规则，币种，欧元',{p:r});
  ok(ev.recall(cfg,p,'币种','查所有项目的币种','*').clarify.length===2,'ambiguous');
  write('确认规则，币种，人民币');
  ok(recall('币种','旧店','参考旧店的币种').project===p.name,'local priority');
  write('确认规则：会员折扣，八折',{at:5000});
  write('确认规则：会员折扣，九折',{at:7000,id:'latest'});
  write('确认规则：会员折扣，七折',{at:6000});
  write('确认规则：会员折扣，五折',{at:8000,id:'latest'});
  write('确认规则：会员折扣，三折',{at:10000,role:'assistant'});
  ok(view('会员折扣').text==='九折' && recall('会员折扣').text.endsWith('九折'),'time, not arrival; assistant and duplicate ignored');
  ok(view('会员折扣').history.length===2,'history');
  write('撤销规则：会员折扣。',{at:9000});
  memory.upsertMemory({key:'last_task',scope:'repo',repoKey:projectKey(p.path),value:'上次给了八折'});
  await memory.flush();
  ev.close();ev=new EvidenceStore(base);
  ok(view('会员折扣').decision==='revoked'&&recall('会员折扣').status==='revoked','restart');
  ok(view('会员折扣').history[0].text.endsWith('九折'),'audit');
  ok(!memoryLibrary(memory,cfg.projects).some(i=>i.decision),'storage independent');
  const sql=new DatabaseSync(path.join(base,'evidence.sqlite'));
  const key=JSON.stringify([p.id,path.resolve(p.path).toLowerCase()]);
  try {
    sql.prepare("INSERT INTO quotes(project,session,source,at,role,text,topic,status) VALUES(?,'old','legacy',100000,'user','记住，会员折扣，这周七折','会员折扣','confirmed')").run(key);
    sql.prepare("WITH RECURSIVE t(n) AS (SELECT 1 UNION ALL SELECT n+1 FROM t WHERE n<10000) INSERT INTO quotes(project,session,source,at,role,text,topic,status) SELECT ?, 'sample', 'sample'||n, n, 'user','历史讨论会员折扣'||n,'','quote' FROM t").run(key);
    sql.exec("INSERT INTO terms(rowid,tokens) SELECT id,'历 史 讨 论 会 员 折 扣' FROM quotes WHERE session='sample'");
  } finally {sql.close()}
  ok(view('会员折扣').decision==='revoked'&&recall('会员折扣').status==='revoked','stale legacy and noisy conversation');
  ok(ev.communicationRules(p)['汇报']==='先说结论','short style in next voice session');
  ok(!ev.communicationRules(q)['汇报'],'other project not included');
  write('撤销规则，汇报。');
  ok(!JSON.stringify(ev.communicationRules(p)).includes('先说结论'),'old style removed');
  write('确认规则，播报，'+'后'.repeat(64));
  ok(!ev.communicationRules(p)['播报'],'omit long unabridged style');
  // Earlier fixtures deliberately inserted future timestamps up to 9000 in this session.
  seq=20000;
  write('请长期记住：回复要详细');
  ok(view('沟通风格')?.text==='回复要详细','explicit style');
  write('撤销上一条，改成回复简短');
  ok(view('沟通风格')?.text==='回复简短' && view('沟通风格').history[0].text==='请长期记住：回复要详细','same-turn replacement');
  ok(!ev.add(p,'another','another-session','user','撤销上一条，改成回复详细',100000),'must be same session');
  write('刚刚的提醒呢');
  ok(!write('撤销上一条，改成回复详细'),'unrelated previous turn');
  ok(write('我确定，长期用 Go 作为主要语言'),'explicit stack');
  ok(recall('技术栈').text.includes('Go') && view('技术栈').text.includes('Go'),'stack evidence');
  write('请长期记住：项目用中文交流');
  write('请长期记住：这里要用英文交流',{p:q});
  ok(recall('语言').text.includes('中文')&&!JSON.stringify(ev.communicationRules(p)).includes('英文'),'language isolated');
  const times=[];
  for(let i=0;i<200;i++){
    const t=performance.now();const row=recall('会员折扣');times.push(performance.now()-t);
    assert.equal(row.status,'revoked');
  }
  const payload=JSON.stringify([recall('会员折扣')]);
  let estimate=null;
  try {estimate=require('../node_modules/.cache/lx-tools/node_modules/js-tiktoken').getEncoding('o200k_base').encode(payload).length} catch {}
  times.sort((a,b)=>a-b);
  console.log(JSON.stringify({checks:count,syntheticQuotes:10000,localQueries:times.length,p95Ms:+times[189].toFixed(3),resultChars:payload.length,estimatedTokens:estimate,modelCalls:0}));
}finally{
  ev.close();await memory.flush();
  fs.rmSync(base,{recursive:true,force:true});
}
