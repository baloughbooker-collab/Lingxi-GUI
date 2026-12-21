import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
const src=process.cwd();
const lib={exports:{}};
const names=['electron/main/voice/report-player','electron/main/voice/local-receipt','electron/main/orchestrator','electron/main/wakeword/kws-service','electron/main/media/player','electron/main/media/drama','electron/main/board/desk','src/renderer/audio/playback-worklet','electron/main/voice/qwen-omni'];
const code=buildSync({stdin:{resolveDir:src,contents:names.map(s=>"export * from './"+s+"'").join(';')},external:['playwright-core','sherpa-onnx-node','ws'],bundle:true,platform:'node',format:'cjs',write:false}).outputFiles[0].text;
new Function('module','exports','require',code)(lib,lib.exports,createRequire(import.meta.url));
const {Drama,Player,ReportPlayer,KwsService}=lib.exports;

import {setTimeout as wait} from 'node:timers/promises';
if(!process.argv.includes('--visible'))throw Error('This test opens a real video in a new visible Edge window. Pass --visible.');
const root=path.resolve(process.argv.find(x=>x.startsWith('--reach='))?.slice(8)||'tools/reach');
const modelDir=path.resolve('resources/models/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20');
const detector=new KwsService({modelDir,stopWords:'phrases'}),short=new KwsService({modelDir,stopWords:'short'});
const evidence=[];
let suppressed=0,sample=0,peak=0,pauses=0,clear=0,stream,commandFrames=0,overlap=0;
const command=await lib.exports.readReceipt('灵犀停');
const bare=await lib.exports.readReceipt('停');
const stopWords=new Int16Array(bare.buffer,bare.byteOffset,bare.length/2);
const words=new Int16Array(command.buffer,command.byteOffset,command.length/2);
const trace=e=>{evidence.push(e);console.log(JSON.stringify(e).slice(0,200));
 if(e.sample&&!e.sample.paused&&e.sample.t>0.2&&!e.sample.login&&!stream)stream=attach();
};
const player=new Player(root,trace);
const report=new ReportPlayer({detector,short,reference:pcm=>{const hit=player.reference.reduce(pcm);if(hit)suppressed++;return hit},pauseVideo:()=>pauses++,changed(){},
  synth:lib.exports.readReceipt,clear(){clear++;},render(id){report.acknowledge(id,'started')}});
const hits=[];for(const [nm,obj] of [['single',short],['full',detector]]){const orig=obj.detect.bind(obj);obj.detect=s=>{const hit=orig(s);if(hit)hits.push({nm,hit,sample,t:report.elapsed,last:report.lastSpeech,voiced:report.voiced});return hit}}
let done;
const outcome=new Promise(r=>done=r);
const drama=new Drama(player,t=>done(t));
let speech,combined,single;
async function attach(){
 // Test input only. Report completion is simulated. Test the actual output worklet separately.
 speech=report.play('工作汇报。刚才的技术检查没有通过，原因已经记录在工作台，可以说打开详情查看。');
 const listener=chunk=>{
   if(typeof chunk!=='string'||chunk.length>3500)return;
   const raw=Buffer.from(chunk,'base64');
   if(raw.length!==640)return;
   const a=new Int16Array(raw.buffer,raw.byteOffset,320);
   let max=0;
   for(let i=0;i<320;i++)max=Math.max(max,Math.abs(a[i]));
   peak=Math.max(peak,max);
   sample++;
   // Mix a separate local synthetic command over the page audio without recording anyone.
   if(sample===270){
     report.acknowledge(1,'played');
     combined=report.play('第二条工作汇报，项目还在继续执行，我会跟进。');
   }
   if(sample===420){
     if(report.active)report.acknowledge(2,'played');
     commandFrames=0;
     single=report.play('第三条工作汇报，进度还在继续。');
   }
   if(sample>305&&sample<420||sample>449){
     for(let i=0;i<320;i++){
       const word=(sample>449?stopWords:words)[Math.floor(commandFrames++*1.5)]||0;
       if(Math.abs(word)>210&&Math.abs(a[i])>210)overlap++;
       a[i]=Math.min(32767,Math.max(-32768,Math.round(a[i]*0.15+word)));
     }
   }
   report.consume(raw.toString('base64'));
 };
 const ref=player.reference;
 const original=ref.push.bind(ref);
 let ring=new Int16Array(0);
 ref.push=block=>{
   original(block);
   const buf=new Int16Array(ring.length+block.length);
   buf.set(ring);buf.set(block,ring.length);
   ring=buf;
   while(ring.length>=2240){
     listener(Buffer.from(ring.buffer,ring.byteOffset,640).toString('base64'));
     ring=ring.slice(320);
   }
 };
 return 'page audio + 120ms simulated echo path';
}
let timer;
try{
 const timeout=new Promise((_,reject)=>{timer=setTimeout(()=>reject(Error('timeout')),115000)});
 for(const line of ['我要刷短剧','穿越的','古装权谋的','剧名你搜呀。']){
   trace({line,reply:drama.handle(line)});await wait(330);
 }
 const result=await Promise.race([outcome,timeout]);
 if(/连续播放十秒/.test(result)&&process.argv.includes('--extend')){
   await wait(23200);
   trace({extended:await player.tab.locator('video').first().evaluate(v=>({t:v.currentTime,frames:v.getVideoPlaybackQuality().totalVideoFrames,paused:v.paused,muted:v.muted,selected:document.querySelector('.simple-base-item.page-item.active')?.innerText,notice:document.querySelector('.bpx-player-container')?.innerText.slice(0,100)}))});
 }
 const link=await stream;
 if(report.active)report.acknowledge(report.events.at(-1).id,'played');
 const s1=await speech,s2=await combined,s3=await single;
 trace({result,suppressed,link,hits,single:s3,programmeFrames:sample,peak,overlap,pauses,clear,dialogue:s1,mixedCommand:s2,events:report.events});
 if(sample>0){
   const paused=await player.control(true);
   await wait(500);
   const state=await player.tab.locator('video').first().evaluate(v=>({paused:v.paused,t:v.currentTime}));
   trace({paused,state});
   assert(state.paused);
 }
 assert.match(result,/连续播放十秒/);
 assert(sample>=320&&peak>500&&overlap>0);
 assert.equal(s1,'played');assert.equal(s2,'stopped');
 assert.equal(s3,'stopped');assert.equal(clear,2);
}finally{
 clearTimeout(timer);drama.dispose();report.stop();await player.close();
 const output=process.argv.find(s=>s.startsWith('--out='))?.slice(6);
 if(output)fs.writeFileSync(output,JSON.stringify(evidence,null,2)+'\n',{flag:'wx'});
}