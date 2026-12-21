// Public checkout checks. Never create or modify the maintainer's private ledger.
import fs from 'node:fs';
import licenses from './distribution-licenses.cjs';
import path from 'node:path';
import assert from 'node:assert/strict';
import {fileURLToPath} from 'node:url';
const root = fileURLToPath(new URL('../',import.meta.url));
const read = file => fs.readFileSync(path.resolve(root,file),'utf8');
const pkg = JSON.parse(read('package.json'));
const lock = JSON.parse(read('package-lock.json'));
assert.equal(lock.version,pkg.version);
assert.equal(lock.packages[''].version,pkg.version);
assert.deepEqual(lock.packages[''].dependencies,pkg.dependencies);
for (const cmd of ['dist:win','pack:dir']) assert.match(pkg.scripts[cmd],/--publish never$/);
for (const file of ['docs/collaboration/health.cjs','scripts/fixtures/selection-harness.cjs',
  'scripts/fixtures/workbuddy/co064_200w_8_chat2.png','scripts/fixtures/workbuddy/co064_r39_8_chat2.png',
  'scripts/verify-package.cjs','lingxi-web-ext/manifest.json','src/renderer/vendor/liquid-glass/LICENSE']) {
  assert.ok(fs.statSync(path.join(root,file)).size,file);
}
for (const folder of ['electron','src']) {
  for (const rel of fs.readdirSync(path.join(root,folder),{recursive:true})) {
    if (/\.(tsx?|[cm]?js|css)$/.test(rel)) assert.doesNotMatch(read(path.join(folder,rel)),/--dangerously-skip-permissions/,rel);
  }
}
assert.match(read('electron/main/store/config-store.ts'),/['"]Tina['"]/);
assert.match(read('electron-builder.yml'),/^afterPack: scripts\/verify-package\.cjs\s*$/m);
for (const file of ['README.md','PRIVACY.md','SECURITY.md','THIRD_PARTY_NOTICES.md','CONTRIBUTING.md']) {
  for (const [,href] of read(file).matchAll(/\]\(([^)\s]+)\)/g)) {
    if (/^(?:https?:|mailto:|#)/.test(href)) continue;
    assert.ok(fs.existsSync(path.resolve(root,decodeURIComponent(href.split('#')[0]))),file+' -> '+href);
  }
}
const notices = read('THIRD_PARTY_NOTICES.md');
licenses.verifySpeakerNotice();
for (const [folder,meta] of Object.entries(lock.packages)) {
  if (!folder || meta.dev || (meta.os && !meta.os.includes('win32')) || (meta.cpu && !meta.cpu.includes('x64'))) continue;
  const name = folder.split('node_modules/').at(-1);
  assert.ok(notices.includes('| '+name+' | '+meta.version+' | '+meta.license+' |'),name+' missing from notices');
  if (name.startsWith('@deepseek-ai/')) assert.ok(pkg.dependencies[name] || !meta.peer,'Unbundled DSH peer '+name);
}
assert.ok(licenses.collect().length > 0, 'Empty license inventory');
console.log('Public checkout checks passed for '+pkg.version);
