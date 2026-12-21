// Run once before building an owner-aware Windows package.
import fs from 'node:fs';
import path from 'node:path';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
const name='3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx';
const sha='f1ee61be04000b50392a63442e5dd9feaea7e81dddd494d3647cf1c3d88a1498';
const dest=fileURLToPath(new URL('../resources/voice/'+name,import.meta.url));
if(!fs.existsSync(dest)){
  if(process.argv.includes('--check'))throw Error('缺少声纹模型，请执行 node scripts/setup-owner-model.mjs');
  const r=await fetch('https://github.com/k2-fsa/sherpa-onnx/releases/download/speaker-recongition-models/'+name,{signal:AbortSignal.timeout(180000)});
  if(!r.ok)throw Error('模型下载失败 '+r.status);
  const b=Buffer.from(await r.arrayBuffer());
  if(createHash('sha256').update(b).digest('hex')!==sha)throw Error('新模型校验失败');
  fs.mkdirSync(path.dirname(dest),{recursive:true});
  fs.writeFileSync(dest,b,{flag:'wx'});
}
if(createHash('sha256').update(fs.readFileSync(dest)).digest('hex')!==sha)throw Error('现有模型校验失败');
console.log(name,'SHA-256 OK');
