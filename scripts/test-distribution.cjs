// Offline regression against a disposable copy of the built license and model files.
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
const assert = require('node:assert/strict');
const { verify } = require('./distribution-licenses.cjs');
const input = path.resolve(process.argv[2] || 'release/win-unpacked/resources');
const models = 'models/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20';
const temp = fs.mkdtempSync(path.join(os.tmpdir(),'lingxi-notices-'));
try {
  for (const file of ['licenses','models','voice']) fs.cpSync(path.join(input,file),path.join(temp,file),{recursive:true});
  const check = () => verify(temp,models);
  check();
  const extra = path.join(temp,'unreviewed.onnx');
  fs.writeFileSync(extra,'fixture');
  assert.throws(check,/Unreviewed model/);
  fs.unlinkSync(extra);
  for (const file of ['models/dialogue/convtasnet_16k.onnx','voice/3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx','licenses/Apache-2.0.txt','licenses/npm-licenses.txt',models+'/tokens.txt']) {
    const target = path.join(temp,file);
    const original = fs.readFileSync(target);
    fs.writeFileSync(target,'modified fixture');
    assert.throws(check,{name:'AssertionError'});
    fs.writeFileSync(target,original);
  }
  check();
  console.log('Distribution regression passed: clean, unknown weight, changed Apache terms, npm notices, vocabulary, restored.');
} finally {
  fs.rmSync(temp,{recursive:true,force:true});
}
