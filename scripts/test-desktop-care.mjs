import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-care-'));
const file = path.join(root, 'config.json');
const req = createRequire(import.meta.url);
function load(entry) {
  const code = buildSync({ entryPoints:['electron/main/'+entry+'.ts'], platform:'node', format:'cjs',
    write:false, bundle:true, external:['electron'] }).outputFiles[0].text;
  const mod = { exports:{} };
  const electron = {app:{getAppPath:()=>root},safeStorage:{isEncryptionAvailable:()=>false}};
  new Function('module','exports','require',code)(mod,mod.exports,id=>id==='electron'?electron:req(id));
  return mod.exports;
}
try {
  process.env.DASHSCOPE_API_KEY='';
  const {ConfigStore}=load('store/config-store');
  const read=()=>JSON.parse(fs.readFileSync(file,'utf8'));
  fs.writeFileSync(file,JSON.stringify({voice:'sample',dashscopeApiKeyEncrypted:'fixture'}));
  const store=new ConfigStore(root);
  store.save({autoLaunch:true});
  assert.equal(read().voice,'sample');
  assert.equal(read().dashscopeApiKeyEncrypted,'fixture');
  assert.equal(read().autoLaunch,true);
  const rename=fs.renameSync;
  try {
    fs.renameSync=()=>{throw Error('simulated write failure')};
    assert.throws(()=>store.save({voice:'replacement'}),/simulated/);
  } finally {fs.renameSync=rename}
  assert.equal(store.load().voice,'sample');
  assert.equal(read().voice,'sample');
  assert.deepEqual(fs.readdirSync(root),['config.json']);
  store.save({dashscopeApiKey:''});
  assert.equal(read().dashscopeApiKeyEncrypted,undefined);
  fs.writeFileSync(file,'{');
  assert.throws(()=>store.save({voice:'new'}),/其他窗口/);
  assert.throws(()=>new ConfigStore(root).save({voice:'new'}),/配置读取失败/);
  assert.equal(fs.readFileSync(file,'utf8'),'{');
  fs.unlinkSync(file);
  new ConfigStore(root).save({silenceTimeoutSec:30});
  assert.equal(read().silenceTimeoutSec,30);
  const {opsRunDir}=load('board/ops-path');
  for(const base of ['app/dist/main','app/release/test/win-unpacked/resources/app.asar/dist/main']) {
    assert.equal(opsRunDir(path.join(root,base),''),path.join(root,'DSHagte优化/run'));
    assert.equal(opsRunDir(path.join(root,base),root),root);
  }
  const {groupVerdict}=load('agent/live-status');
  assert.match(groupVerdict(null),/未知/);
  assert.match(groupVerdict({reachable:true,groups:[{busy:true,name:'fixture',working:['A']}]}),/不能据此判断本任务/);
  console.log('PASS desktop config, failed write, unreadable file, ops paths and group status');
} finally { fs.rmSync(root,{recursive:true,force:true}); }

