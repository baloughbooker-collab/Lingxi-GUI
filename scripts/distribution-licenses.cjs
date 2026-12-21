const fs = require('node:fs');
const path = require('node:path');
const assert = require('node:assert/strict');
const {createHash} = require('node:crypto');
const root = path.join(__dirname,'..');
const lock = require('../package-lock.json').packages;
const hashes = require('../resources/licenses/kws-hashes.json');
const read = file => fs.readFileSync(file,'utf8').trim();
const sha = file => createHash('sha256').update(fs.readFileSync(file)).digest('hex');
const notices = path.join(root,'resources','licenses');
const speakerHash = 'f1ee61be04000b50392a63442e5dd9feaea7e81dddd494d3647cf1c3d88a1498';
const speakerNotice = '3D-Speaker-NOTICE.txt';

function verifySpeakerNotice() {
  const text = read(path.join(notices,speakerNotice));
  for (const field of [speakerHash, 'Apache-2.0.txt',
    'iic/speech_eres2net_base_sv_zh-cn_3dspeaker_16k',
    'k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx']) {
    assert.ok(text.includes(field), speakerNotice+' missing '+field);
  }
  assert.ok(read(path.join(root,'THIRD_PARTY_NOTICES.md')).includes(speakerNotice), 'Missing speaker attribution link');
}

function collect() {
  const lines = [];
  for (const [dir,meta] of Object.entries(lock)) {
    if (!dir || meta.dev || (meta.os && !meta.os.includes('win32')) || (meta.cpu && !meta.cpu.includes('x64'))) continue;
    const name = dir.split('node_modules/').at(-1);
    const folder = path.join(root,dir);
    const json = JSON.parse(read(path.join(folder,'package.json')));
    assert.equal(json.version,meta.version,name);
    const heading = name+'@'+meta.version+' — '+meta.license;
    const texts = fs.readdirSync(folder,{withFileTypes:true})
      .filter(e=>e.isFile() && /^(licen[cs]e|notice|copying)([.-]|$)/i.test(e.name))
      .map(e=>read(path.join(folder,e.name))).filter(Boolean);
    if (!texts.length) {
      if (['onnxruntime-common','onnxruntime-node'].includes(name) && meta.version==='1.22.0') {
        texts.push('See onnxruntime-LICENSE.txt and onnxruntime-ThirdPartyNotices.txt');
      } else if (['sherpa-onnx-win-x64','sherpa-onnx-node'].includes(name) && meta.license==='Apache-2.0') {
        texts.push('The next-gen Kaldi team. See Apache-2.0.txt.');
      } else if (name==='lazy-val' && meta.version==='1.0.5' && meta.license==='MIT') {
        // Upstream package metadata declares MIT and author but ships no license file.
        texts.push('Author: '+json.author+' (npm metadata). Standard MIT terms:\n'+
          read(path.join(root,'LICENSE')).split(/(?=Permission is hereby granted)/).at(-1));
      } else throw Error('Missing license: '+heading);
    }
    lines.push(heading+'\n'+texts.join('\n\n'));
  }
  return lines.join('\n\n----------------\n\n')+'\n';
}

function writeNotices(resources) {
  fs.writeFileSync(path.join(resources,'licenses','npm-licenses.txt'),collect(),'utf8');
}

function verify(resources,models) {
  const out = path.join(resources,'licenses');
  verifySpeakerNotice();
  assert.equal(sha(path.join(out,speakerNotice)),sha(path.join(notices,speakerNotice)),speakerNotice);
  for (const file of ['KWS-NOTICE.txt','Apache-2.0.txt','kws-hashes.json','onnxruntime-LICENSE.txt','onnxruntime-ThirdPartyNotices.txt']) {
    assert.equal(sha(path.join(out,file)),sha(path.join(notices,file)),file);
  }
  assert.equal(sha(path.join(out,'Lingxi-MIT.txt')),sha(path.join(root,'LICENSE')));
  assert.equal(sha(path.join(out,'THIRD_PARTY_NOTICES.md')),sha(path.join(root,'THIRD_PARTY_NOTICES.md')));
  const actual = read(path.join(out,'npm-licenses.txt'));
  assert.ok(actual===collect().trim(),'npm license inventory mismatch');
  const allowed = {...hashes};
  const sep = 'dialogue/convtasnet_16k.onnx';
  {
    allowed[sep]='22185d8e13bf5251c0eeab09e52099ac76c063cd9a5e5df1f5c242f535f6f151';
    assert.equal(sha(path.join(resources,'models/dialogue/NOTICE.txt')),sha(path.join(root,'resources/models/dialogue/NOTICE.txt')));
  }
  const speaker = path.join('voice','3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx');
  assert.equal(sha(path.join(resources,speaker)),speakerHash,'speaker model');
  const expected = new Set([speaker]);
  for (const [file,digest] of Object.entries(allowed)) {
    const rel = path.join(file===sep?'models':models,file);
    assert.equal(sha(path.join(resources,rel)),digest,file);
    if (file.endsWith('.onnx')) expected.add(rel);
  }
  for (const rel of fs.readdirSync(resources,{recursive:true})) {
    if (/\.onnx$/i.test(rel)) assert.ok(expected.has(rel),'Unreviewed model: '+rel);
  }
}
module.exports={verify,writeNotices,collect,verifySpeakerNotice};
