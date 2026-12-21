// electron-builder afterPack: fail before the NSIS installer is generated.
const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const asar = require('@electron/asar');
const root = path.resolve(__dirname, '..');

function verify({appOutDir}) {
  const resources = path.resolve(appOutDir, 'resources');
  const archive = path.join(resources, 'app.asar');
  const files = new Set(asar.listPackage(archive).map(p => p.replaceAll('\\','/').replace(/^\//,'')));
  const pkg = require('../package.json');
  const lock = require('../package-lock.json').packages;
  const manifest = name => JSON.parse(asar.extractFile(archive, path.normalize(name)).toString());
  assert.equal(manifest('package.json').version, pkg.version);
  for (const f of files) assert.doesNotMatch(f, /(^|\/)(\.env(\..*)?|pairing\.json|owner\.bin|ds-bot-token\.txt|evidence\.sqlite)$/i);
  for (const f of fs.readdirSync(path.join(root,'dist'),{recursive:true})) {
    const rel = 'dist/' + f.replaceAll('\\','/');
    if (!fs.statSync(path.join(root,rel)).isFile() || rel.endsWith('.map')) continue;
    assert.ok(files.has(rel) && asar.extractFile(archive,path.normalize(rel)).equals(fs.readFileSync(path.join(root,rel))),rel);
  }
  for (const name of Object.keys(pkg.dependencies)) {
    const dir = 'node_modules/' + name;
    const file = dir + '/package.json';
    assert.ok(files.has(file), 'Missing production dependency ' + name);
    const meta = manifest(file);
    assert.equal(meta.version, lock[dir].version, name);
    if (name.startsWith('@deepseek-ai/')) {
      const entry = meta.main || meta.module;
      if (entry) assert.ok(files.has(path.posix.join(dir,entry)), name+' entry missing');
      assert.ok([...files].some(f=>f.startsWith(dir+'/') && /\.[mc]?js$/.test(f)),name+' has no executable code');
    }
  }
  const entries = folder => fs.readdirSync(path.join(resources,folder)).sort();
  assert.deepEqual(entries('web-ext'),['background.js','content.js','manifest.json']);
  for (const rel of ['PRIVACY.md','licenses/THIRD_PARTY_NOTICES.md','licenses/liquid-glass-LICENSE.txt']) {
    assert.ok(fs.statSync(path.join(resources,rel)).size,rel);
  }
  const guide = path.join(resources,'guide');
  assert.deepEqual(entries('guide'),['AI-HELP.md','MODELS.json','START.html','enroll.html']);
  for(const f of entries('guide')) assert.ok(fs.readFileSync(path.join(guide,f)).equals(fs.readFileSync(path.join(root,'resources/guide',f))), f);
  const settings=JSON.parse(fs.readFileSync(path.join(guide,'MODELS.json'),'utf8'));
  assert.equal(settings.version,pkg.version);
  const startHtml=fs.readFileSync(path.join(guide,'START.html'),'utf8');
  const limitWan=settings.defaults.voiceTokenLimit/10000;
  assert.ok(Number.isInteger(limitWan)&&startHtml.includes(`${limitWan} 万`),`START.html missing ${limitWan} 万 voice token limit`);
  assert.ok(!startHtml.includes('200 万'),'START.html still contains stale 200 万 voice token limit');
  for (const key of ['dashscopeApiKey','textTestApiKey','dashscopeWorkspaceId','realtimeEndpoint']) assert.equal(settings.defaults[key],'');
  const defaults=fs.readFileSync(path.join(root,'electron/main/store/config-store.ts'),'utf8');
  for(const key of ['realtimeModel','voice','textTestEndpoint','textTestModel','wakeWordHotkey'])assert.ok(defaults.includes("'"+settings.defaults[key]+"'"),key);
  for(const f of ['dist/preload/enroll.cjs','dist/main/separate.cjs'])assert.ok(files.has(f),f);
  for(const f of fs.readdirSync(resources,{recursive:true})) if (!f.includes('node_modules')) assert.doesNotMatch(f,/(^|[\\/])(owner\.(bin|required)|pairing\.json|config\.json|\.env|board\.json|transcripts\.json|evidence\.sqlite)$/i);
  const models = 'models/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20';
  require('./distribution-licenses.cjs').verify(resources,models);
  const names = entries(models);
  for (const part of ['encoder','decoder','joiner']) {
    assert.ok(names.some(n=>n.startsWith(part+'-') && n.endsWith('.onnx') &&
      fs.statSync(path.join(resources,models,n)).size > 0), 'Run npm run setup:kws, missing '+part);
  }
  for (const name of ['tokens.txt','keywords.txt','hangup.txt','stop-words.txt','stop-short.txt']) {
    assert.ok(fs.statSync(path.join(resources,models,name)).size,name);
  }
  console.log('Package verified: '+pkg.version+', '+Object.keys(pkg.dependencies).length+' direct dependencies, dist, KWS, extension and notices');
}
module.exports = context => {
  require('./distribution-licenses.cjs').writeNotices(path.join(context.appOutDir,'resources'));
  verify(context);
};
if (require.main === module) verify({appOutDir: process.argv[2] || 'release/win-unpacked'});
