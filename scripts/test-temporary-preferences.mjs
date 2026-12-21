// T-39. No current user projects, profile, external tasks, or model calls.
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { execFileSync } from 'node:child_process';
import { createRequire } from 'node:module';
const modules=['store/evidence','store/temporary-preferences','store/memory-policy','board/desk'];
const bundle=buildSync({stdin:{resolveDir:process.cwd(),contents:modules.map(s=>"export * from './electron/main/"+s+"'").join(';')},
  bundle:true,platform:'node',format:'cjs',write:false});
const mod={exports:{}};
new Function('module','exports','require',bundle.outputFiles[0].text)(mod,mod.exports,createRequire(import.meta.url));
const { EvidenceStore,parseTemporary,readDecision,Desk,chosen }=mod.exports;
const root=fs.mkdtempSync(path.join(os.tmpdir(),'lingxi-t39-'));
const [p,q]=['A','B'].map(id=>({id,name:'小店',aliases:[],path:path.join(root,id)}));
for(const proj of [p,q]) fs.mkdirSync(proj.path);
const cfg={projects:[p,q],activeProjectId:p.id};
let now=+new Date(2026,11,13,19,30), checks=0;
const clock=()=>now;
let store=new EvidenceStore(root,clock);
const restart=()=>{store.close();store=new EvidenceStore(root,clock)};
const ok=(value,hint)=>{assert.ok(value,hint);checks++};
const act=(text,project=p)=>store.temporaryCommand(project,text);
const leader=(project=p)=>store.temporaryAdvice(project);
const styles=()=>store.communicationRules(p);
const rows=(project=p)=>store.temporaryRows(project);
const sample='最近 Codex 有活动，多用一下 Codex。';
try {
  for (const text of ['这次用 Codex','你觉得这周多用 Codex 吗？','如果这周用 Codex','这周不用Codex','“今天回复详细”','比如这周多用反重力','这周多用Codex还是反重力',
    '帮我做一个网站，今天多用Codex','小店今天用Codex','今天回复详细，明天简短','这周先不要用反重力','活动到期了吗？','这周优先用DeepSeek','下周多用Codex']) {
    ok(!act(text)&&!readDecision(text),text);
  }
  ok(rows().length===0,'no false saves');
  ok(chosen('这次用 Codex',true)==='codex'&&!chosen('这周多用Codex',true),'one-off selection preserved');
  for (const t of ['确认规则，汇报，未来两小时简短','确认规则，语言，这个星期用中文','以后汇报都暂时详细']) ok(!readDecision(t),t);
  for (const [text,end] of [
    ['今天回答简短一点',new Date(2026,11,14)],['这周多用Codex',new Date(2026,11,14)],
    ['截至周五优先考虑反重力',new Date(2026,11,19)],['到下周一多用Codex',new Date(2026,11,15)],
    ['本月优先推荐Codex',new Date(2027,0,1)],['到2027年1月2号用反重力',new Date(2027,0,3)],
    ['接下来三天用中文回复',new Date(2026,11,16)],['未来两个小时回复简单些',new Date(2026,11,13,21,30)],
    ['半小时汇报先说结论',new Date(2026,11,13,20)],['接下来15分钟优先用反重力',new Date(2026,11,13,19,45)]]) {
    ok(parseTemporary(text,now)?.expiresAt===+end,text);
  }
  for(const bad of ['到2027年2月29日用Codex','到11月31日用Codex','到本周一多用Codex','未来0分钟回复简短','最近 Codex 有活动，多用反重力']) {
    ok(act(bad)?.ok===false&&!leader(),bad);
  }
  ok(act(sample).ok&&!leader(),'unknown date');
  const pending=rows()[0].temporary.id;
  restart();
  ok(!leader()&&rows()[0].temporary.state==='pending'&&!rows(q).length,'pending across restart');
  ok(!act('反重力活动到周五').ok&&!act('活动到周五',q).ok,'unrelated date');
  ok(!act('活动到12月12日').ok&&!leader(),'past');
  ok(act('活动到周五').ok&&leader().includes('Codex'),'complete pending');
  ok(rows().length===1&&rows()[0].original===sample&&rows()[0].temporary.note==='活动到周五','linked evidence');
  ok(!store.endTemporary(p,pending).ok && !store.endTemporary(q,rows()[0].temporary.id).ok,'stale/end other project');
  ok(store.original(p,'主脑').includes('活动到周五'),'original');
  ok(!leader(q)&&!leader({...p,path:q.path})&&!leader({...q,path:p.path}),'exact scope');
  restart();
  ok(leader().includes('Codex')&&!JSON.stringify(styles()).includes('Codex'),'no leader in voice instructions');
  const match=store.recall(cfg,p,'主脑','目前推荐谁').matches[0];
  ok(match.status==='temporary'&&match.referenceOnly&&match.expiresAt===+new Date(2026,11,19),'scoped guidance');
  ok(!store.recall(cfg,q,'主脑','参考小店的主脑','小店').matches.length,'no cross-project temporary guidance');
  now=+new Date(2026,11,18,23,59,59,999);
  ok(!!leader(),'Friday inclusive');
  now++;
  restart();
  ok(!leader()&&rows()[0].temporary.state==='expired'&&!act('活动到周日').ok,'expiry without timer');
  ok(!store.recall(cfg,p,'主脑','现在的主脑').matches.length,'no expired advice in recall');
  ok(act('这周多用Codex').ok&&act('最近反重力有活动，多用反重力').ok&&leader().includes('Codex'),'pending does not overwrite');
  ok(act('活动到周一').ok&&leader().includes('反重力'),'replace');
  ok(act('活动结束了').ok&&!leader(),'end never revives previous suggestion');
  ok(store.add(p,'a','first','user','请长期记住：回复简短'),'baseline');
  ok(act('今天回复详细一点').ok&&styles()['沟通风格']==='回复详细一点','temporary override');
  ok(act('今天汇报先说结论').ok&&styles()['汇报']==='汇报先说结论','independent topics');
  ok(!act('取消临时偏好').ok&&styles()['沟通风格']==='回复详细一点','ambiguous end');
  ok(act('恢复原来的汇报方式').ok&&!styles()['汇报'],'targeted end');
  now=+new Date(2026,11,20);
  ok(styles()['沟通风格']==='回复简短','restore baseline');
  ok(act('接下来两小时回答详细').ok,'duration');
  const oldId=rows()[0].temporary.id;
  ok(act('今天回复精简').ok&&!store.endTemporary(p,oldId).ok,'stale board');
  ok(store.add(p,'a','next','user','请长期记住：回复要详细')&&styles()['沟通风格']==='回复要详细','same millisecond later decision');
  ok(rows()[0].temporary.state==='superseded','superseded state');
  ok(act('今天回复精简').ok&&styles()['沟通风格']==='回复精简','same ms new temporary after long-term');
  ok(store.add(p,'a','rev','user','撤销规则，沟通风格。')&&styles()['沟通风格'].includes('撤销'),'permanent revocation');
  ok(act('查看临时偏好').message.includes('没有'),'list only live');
  ok(act('Codex 活动到周五，多用它。').ok && leader().includes('Codex'),'one sentence');
  const first=rows()[0].temporary.id;
  ok(act('活动改到周三').ok && rows()[0].temporary.expiresAt===+new Date(2026,11,24),'date correction');
  ok(!store.endTemporary(p,first).ok&&!act('取消今天的主脑偏好').ok&&!!leader(),'no stale scope');
  ok(act('Codex 活动结束了').ok&&!leader(),'finish promotion');
  ok(act('灵犀，最近反重力有活动，多用它。').ok&&!leader(),'pronoun with one referent');
  ok(act('反重力活动到明天').ok&&leader().includes('反重力'),'named end');
  ok(act('取消临时主脑偏好').ok&&!leader(),'cancel');
  now+=1000;
  ok(store.add(p,'s2','long2','user','请长期记住：回复简短'),'real accepted rule');
  now+=1000;
  ok(act('今天回复详细').ok&&store.recall(cfg,p,'沟通','当前沟通风格').matches[0].status==='temporary','alias temporary');
  now+=1000;
  ok(!store.add(p,'s2','invalid','user','撤销上一条，改成回复详细'),'do not jump across temporary');
  now=+new Date(2026,11,21);
  restart();
  ok(store.recall(cfg,p,'回复','回复').matches[0].text==='请长期记住：回复简短','restore rule on alias');
  ok(store.original(p,'回复').includes('回复简短'),'baseline visible');
  ok(!store.add(p,'s3','not-authority','user','日常由甲主脑带队，表达正式'),'independent case cannot authorize leader');
  ok(!act('下周有个跨部门活动，谁带队比较合适？先不设结束日期。')&&!leader(),'independent question case');
  const noop=()=>{};
  const desk=new Desk(path.join(root,'desk'),{config:()=>cfg,runner:{assign:()=>assert.fail('no dispatch')},
    change:noop,tell:noop,arrived:noop,board:noop,open:noop,preview:noop,review:act,now:clock,temporaryAdvice:leader});
  ok(desk.request('今天多用Codex','今天多用Codex').ok&&!desk.snapshot().items.length,'no new task');
  ok(desk.request('设计一个首页','设计一个首页').ok,'real draft');
  ok(desk.control('听听建议').message.includes('Codex')&&desk.snapshot().items[0].state==='draft'&&!desk.snapshot().items[0].leader,'no automatic selection');
  ok(act('取消临时主脑偏好').ok&&desk.control('听听建议').message.includes('反重力'),'fallback to ordinary advice');
  ok(act(sample).ok&&!leader()&&desk.control('谁带队比较合适？').message.includes('反重力'),'pending promotion keeps normal front-end advice');
  ok(desk.snapshot().items.length===1&&desk.snapshot().items[0].state==='draft'&&!desk.snapshot().items[0].leader,'question did not appoint leader');
  // Three clean processes share only a disposable database. No clocks or JS objects survive.
  fs.writeFileSync(path.join(root,'evidence.cjs'),bundle.outputFiles[0].contents);
  const child = `
    const { EvidenceStore }=require('./evidence.cjs'), assert=require('node:assert/strict');
    const p={id:'abc',path:process.cwd(),name:'咖啡馆',aliases:[]};
    const i=Number(process.argv[1]);
    const ev=new EvidenceStore(process.cwd(),()=>+new Date(2026,11,14+i,10));
    try {
      if(i===0){
        assert.ok(ev.add(p,'first','r','user','请长期记住，回复简短'));
        assert.ok(ev.temporaryCommand(p,'最近 Codex 有活动，多用一下 Codex').ok);
        assert.ok(ev.temporaryCommand(p,'到周二回答详细一点').ok);
      }
      if(i===1) {
        assert.equal(ev.communicationRules(p)['沟通风格'],'回答详细一点');
        assert.equal(ev.temporaryAdvice(p),undefined);
        assert.ok(ev.temporaryCommand(p,'活动到周二').ok);
        assert.match(ev.temporaryAdvice(p),/Codex/);
      }
      if(i===2){
        assert.equal(ev.temporaryAdvice(p),undefined);
        assert.equal(ev.communicationRules(p)['沟通风格'],'回复简短');
        assert.equal(ev.temporaryRows(p).filter(r=>r.temporary.state==='expired').length,2);
      }
    } finally {ev.close()}
  `;
  const isolated=path.join(root,'independent');
  fs.mkdirSync(isolated);
  for(const i of [0,1,2]) execFileSync(process.execPath,['-e',child.replace("require('./evidence.cjs')","require('../evidence.cjs')"),String(i)],{cwd:isolated,windowsHide:true});
  const t0=performance.now();
  for(let i=0;i<200;i++) leader();
  console.log(JSON.stringify({checks,independentProcesses:3,queries:200,ms:Math.round((performance.now()-t0)*10)/10,dispatches:0,modelCalls:0}));
} finally {store.close();fs.rmSync(root,{recursive:true,force:true});}
