// CO-010 离线混合样本。可选 --local-counts 仅读本机卡的判断字段，只输出总数。
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';

process.env.LINGXI_OPS_RUN_DIR = path.resolve('..','DSHagte优化','run');
const dir = path.join(process.env.LINGXI_OPS_RUN_DIR,'probe','sessions');
const local = process.argv.includes('--local-counts');
const sample = new Map();
const at = Date.UTC(2026, 11, 13, 1);
function mark(name, id, patch = {}) {
  const session = createHash('sha256').update(id).digest('hex').slice(0, 16);
  sample.set(name + '.json', JSON.stringify({ session, at: new Date(at).toISOString(), status: 'verify', ...patch }));
}
mark('match', 'fixture');
mark('status', 'different', {status:'done'});
mark('no-time', 'missing', {at:undefined});
mark('invalid', 'invalid', {at:'2026-11-43T01:00:00.000Z'});
sample.set('damaged.json', '{bad');
sample.set('unreadable.json', null);
const card = (id, patch = {}) => ({
  id, title: '同名', columnId:'doing', autoPlaced:true, dshTaskId:'fixture', runId:null,
  dshStatus:'in_progress', dshRunning:false, dshSignal:'待确认进度', sessionId:'fixture',
  createdAt:at+10000, updatedAt:at+10000, dshActivityAt:at, ...patch,
});
const keep = [
  card('todo',{columnId:'todo'}), card('manual',{autoPlaced:false}), card('live',{dshRunning:true}),
  card('approval',{dshSignal:'待你确认'}), card('approval-status',{dshStatus:'awaiting_approval'}),
  card('acceptance',{dshSignal:'待验收'}), card('newer',{dshActivityAt:at+2001}),
  card('older',{dshActivityAt:at-2001}), card('edited',{updatedAt:at+10001}),
  card('other',{sessionId:'unmatched'}), card('bad-status',{sessionId:'different'}),
  card('bad-time',{sessionId:'invalid'}), card('no-time',{sessionId:'missing'}),
  card('no-id',{sessionId:null}), card('no-flag',{dshRunning:undefined}),
  card('no-activity',{dshActivityAt:0}), card('not-imported',{dshTaskId:null}),
];
const cards = [card('match'), card('boundary',{dshActivityAt:at+2000}), ...keep];
const localFiles = [];
if (local) {
  const raw = JSON.parse(fs.readFileSync(path.join(process.env.APPDATA,'lingxi-agi','board.json'),'utf8'));
  for (const c of raw.cards.filter(c=>c.columnId==='doing')) {
    const fields = Object.fromEntries(Object.keys(cards[0]).filter(k=>k!=='title'&&k!=='id').map(k=>[k,c[k]]));
    cards.push(card('local-'+cards.length,fields));
  }
  localFiles.push(...fs.readdirSync(dir,{withFileTypes:true}));
}
const source = buildSync({entryPoints:['electron/main/board/morning-digest.ts'],bundle:true,write:false,
  format:'cjs',platform:'node',charset:'utf8'}).outputFiles[0].text;
const require = createRequire(import.meta.url);
const mod = {exports:{}};
let reads=0;
const io = {
  readdirSync(folder) {
    assert.equal(folder,dir);
    reads++;
    return [...localFiles, ...Array.from(sample.keys(),name=>({name,isFile:()=>true}))];
  },
  statSync(file) {
    return sample.has(path.basename(file)) ? {size:200} : fs.statSync(file);
  },
  readFileSync(file,opts) {
    const name = path.basename(file);
    if (sample.has(name)) {
      const value = sample.get(name);
      if (!value) throw new Error('fixture read error');
      return value;
    }
    assert.ok(local && localFiles.some(entry=>entry.name===name));
    return fs.readFileSync(file,opts);
  },
};
new Function('module','exports','require',source)(mod,mod.exports,id=>id==='node:fs'?io:require(id));
const api=mod.exports;
const snapshot={ok:true,columns:[],cards};
const before=JSON.stringify(snapshot);
const items=api.collectPendingCards(snapshot,()=>null);
assert.ok(JSON.stringify(snapshot)===before,'snapshot changed');
assert.equal(reads,1);
const result=items.filter(i=>!i.cardId.startsWith('local-'));
assert.deepEqual(result.map(i=>i.cardId),keep.map(c=>c.id));
const digest=api.buildMorningDigest(items,'2026-12-13',at);
assert.equal(digest.total,items.length);
assert.ok(api.digestSpeech(digest).startsWith('今天有 '+items.length+' 项待办'));
const actual=cards.filter(c=>c.id.startsWith('local-')).length;
const remaining=items.length-result.length;
console.log(JSON.stringify({fixture:{kept:result.length,omitted:2},local:local?{actual,omitted:actual-remaining,remaining}:null,
  totalForSpeech:items.length,unchanged:true,directoryReads:reads}));
