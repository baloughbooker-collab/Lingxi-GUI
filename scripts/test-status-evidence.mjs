// T-49. Collect only isolated fixture output. No calls to live agents.
import fs from 'node:fs';
import {execFileSync} from 'node:child_process';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
const files=['electron/main/index.ts','electron/main/task-runner.ts','electron/main/board/desk.ts',
'electron/main/agent/adapter.ts','electron/main/agent/brain-adapter.ts','electron/main/agent/brain-cli.ts',
'electron/main/agent/ds-bot-adapter.ts','electron/main/agent/ds-bot-client.ts','src/renderer/App.tsx',
'src/renderer/format.ts','src/renderer/components/Studio.tsx','src/renderer/components/DeskCard.tsx',
'scripts/test-desktop-brain.mjs','scripts/test-delivery.mjs','docs/collaboration/CO-013-bot.cjs'];
const digest=b=>createHash('sha256').update(b).digest('hex');
const manifest=()=>Object.fromEntries(files.map(f=>[f,digest(fs.readFileSync(f))]));
const hashes=manifest(),version=digest(JSON.stringify(hashes));
const run=(file,...args)=>execFileSync(process.execPath,[file,...args],{encoding:'utf8',windowsHide:true,env:{...process.env,LX_T49:'1'}});
const raw=run('docs/collaboration/CO-013-bot.cjs','--strict');
const rows=Object.fromEntries(raw.split(/\r?\n/).filter(l=>l.includes(' {')).map(l=>[l.split(' ')[0],JSON.parse(l.slice(l.indexOf('{')))]));
assert.equal(Object.keys(rows).length,11);
for(const [mode,r] of Object.entries(rows)){
  assert.equal(r.posts,1,mode);
  assert.equal(r.distinctKeys,1,mode);
  assert.equal(r.events.filter(e=>e==='completed').length,Number(mode==='receipt'),mode);
  if(mode.startsWith('stop-') && mode!=='stop-ok')assert.match(r.stop,/^error /);
}
assert.equal(rows['stop-ok'].stop,'void');
assert.ok(!rows['stop-early'].events.includes('accepted'));
const log=run('scripts/test-desktop-brain.mjs')+run('scripts/test-delivery.mjs');
const observations=log.split(/\r?\n/).filter(l=>l.startsWith('OBS '));
assert.equal(observations.length,9);
assert.deepEqual(hashes,manifest());
const dir='docs/reports/T49';
fs.mkdirSync(dir,{recursive:true});
fs.writeFileSync(dir+'/observations.json',JSON.stringify({version,observations,rows},null,2));
fs.writeFileSync(dir+'/checks.json',JSON.stringify({version,hashes,log,raw},null,2));
console.log(version,'11 DS Bot samples, 9 lifecycle observations');

