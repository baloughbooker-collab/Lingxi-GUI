// Optional developer setup. Runtime never fetches or uploads anything.
import {existsSync,readFileSync,writeFileSync,mkdirSync} from 'node:fs';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
const dir=new URL('../resources/models/dialogue/',import.meta.url);
const file=fileURLToPath(new URL('convtasnet_16k.onnx',dir));
const source='https://huggingface.co/welcomyou/convtasnet-libri2mix-16k-onnx/resolve/da50e0fa7789356790994bc898290134fef5d42d/convtasnet_16k.onnx';
const buffer=existsSync(file)?readFileSync(file):process.argv[2]?readFileSync(process.argv[2]):await fetch(source,{signal:AbortSignal.timeout(90000)}).then(r=>{if(!r.ok)throw Error('Download failed '+r.status);return r.arrayBuffer()}).then(b=>Buffer.from(b));
if(createHash('sha256').update(buffer).digest('hex')!=='22185d8e13bf5251c0eeab09e52099ac76c063cd9a5e5df1f5c242f535f6f151')throw Error('Unexpected separation model');
mkdirSync(dir,{recursive:true});
if(!existsSync(file))writeFileSync(file,buffer,{flag:'wx'});
console.log('Verified Conv-TasNet',buffer.length);

