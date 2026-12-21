import fs from 'node:fs';
import path from 'node:path';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
const src=process.cwd();
const lib={exports:{}};
const names=['electron/main/voice/report-player','electron/main/voice/local-receipt','electron/main/wakeword/kws-service','electron/main/media/player'];
const code=buildSync({stdin:{resolveDir:src,contents:names.map(s=>"export * from './"+s+"'").join(';')},external:['playwright-core','sherpa-onnx-node','ws'],bundle:true,platform:'node',format:'cjs',write:false}).outputFiles[0].text;
new Function('module','exports','require',code)(lib,lib.exports,createRequire(import.meta.url));
const {KwsService,readReceipt,ReportPlayer,PageReference}=lib.exports;
const modelDir=path.resolve('resources/models/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20');
const detector=new KwsService({modelDir,stopWords:'phrases'}),short=new KwsService({modelDir,stopWords:'short'});
const noop=()=>{};
async function speech(text){
  const buf=await readReceipt(text);
  const a=new Int16Array(buf.buffer,buf.byteOffset,buf.length/2);
  return Int16Array.from({length:Math.floor(a.length/1.5)},(_,n)=>a[Math.floor(n*1.5)]);
}
// Slide the same command over eight different parts of a reference track.
// A known synthetic echo, including stop words, plays alone for two seconds.
const bg=await speech('放肆！我在跟你说话，你到底有没有听见？停一下，你为什么这么做？大胆，皇上还没开口。');
const target=await speech('灵犀停');
const log=[];
try{
 for(const offset of [0,720,2190,4120,8031,14360,33000,49129]){
   const ref=new PageReference();
   const track=Int16Array.from({length:88000},(_,i)=>Math.max(-32767,Math.min(32767,bg[(offset+i)%bg.length]*2)));
   let before=0,after=0,head=0,miss=0;
   const report=new ReportPlayer({detector,short,clear:noop,changed:noop,render:noop,synth:async()=>Buffer.alloc(480),reference:a=>ref.reduce(a)});
   const result=report.play('混音样本');
   for(let n=0;n<220&&report.active;n++){
     const i=n*320;
     while(head<i+2240){ref.push(track.slice(head,head+512));head+=512}
     const x=Int16Array.from({length:320},(_,j)=>{
       const word=target[i+j-32000]||0;
       return Math.max(-32767,Math.min(32767,Math.round(track[i+j]*(n<100?1:0.15)+word)));
     });
     report.consume(Buffer.from(x.buffer).toString('base64'),()=>{if(n<100)before++;else after++});
     if(n<100&&!report.active)miss++;
   }
   const stop=!report.active;
   if(report.active)report.stop();
   log.push({offset,before,after,miss,stop});
   await result;ref.clear();
 }
 console.log(JSON.stringify(log));
 assert.ok(log.every(x=>!x.before&&x.after>0&&!x.miss&&x.stop));
}finally{detector.dispose();short.dispose()}
