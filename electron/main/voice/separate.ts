// This process loads its own runtime. Mixing its native module with Sherpa's
// in a single Windows process would bind two versions of onnxruntime.dll.
import {createHash} from 'node:crypto';
import {readFileSync} from 'node:fs';
import {InferenceSession, Tensor} from 'onnxruntime-node';

const parent=process.parentPort;
async function start() {
  const bytes=readFileSync(process.argv[2]);
  if(createHash('sha256').update(bytes).digest('hex')!=='22185d8e13bf5251c0eeab09e52099ac76c063cd9a5e5df1f5c242f535f6f151')throw Error('model');
  const session=await InferenceSession.create(new Uint8Array(bytes),{intraOpNumThreads:2,interOpNumThreads:1});
  parent.on('message',async ({data})=>{
    const {id,x}=data;
    if(!(x instanceof Int16Array)||x.length<6400||x.length>28800)return;
    try {
      const y=await session.run({mixture:new Tensor('float32',Float32Array.from(x,n=>n/32768),[1,x.length])});
      const values=y.sources.data;
      if(!(values instanceof Float32Array)||values.length!==2*x.length)throw Error('size');
      // Scale-invariant training gives each output an arbitrary sign and gain.
      // Project the mixture back onto each source before speaker matching.
      const tracks=[0,1].map(k=>{
        const part=values.subarray(k*x.length,(k+1)*x.length);
        let norm=0,dot=0;
        for(let i=0;i<x.length;i++){norm+=part[i]*part[i];dot+=part[i]*x[i]}
        const scale=dot/Math.max(1e-8,norm);
        if(!Number.isFinite(scale))throw Error('scale');
        return Int16Array.from(part,n=>Math.min(32767,Math.max(-32768,Math.round(n*scale))));
      });
      parent.postMessage({id,tracks});
    }catch{parent.postMessage({id})}
  });
  parent.postMessage({ready:true});
}
void start().catch(()=>process.exit(1));

