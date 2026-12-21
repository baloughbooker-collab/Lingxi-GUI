// Deterministic frame-boundary regression. No microphone, account or user voice is used.
import assert from 'node:assert/strict';
import {buildSync} from 'esbuild';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
const root=fileURLToPath(new URL('../',import.meta.url));
const mod={exports:{}};
const code=buildSync({stdin:{resolveDir:root,contents:['voice/owner-input','voice/cue-pattern','wakeword/kws-service'].map(f=>"export * from './electron/main/"+f+"'").join(';')},
  bundle:true,platform:'node',write:false,format:'cjs',external:['sherpa-onnx-node']}).outputFiles[0].text;
new Function('module','exports','require',code)(mod,mod.exports,createRequire(import.meta.url));
const frame=v=>new Int16Array(320).fill(v);
const add=(w,v,n)=>{for(let i=0;i<n;i++)w.push(frame(v))};
const ownerValue=1260,other=1880;
const {CommandWindow,KwsService}=mod.exports;
// Timestamps in sherpa results are measured from stream start. The delayed
// detector and the wake tail must refer to distinct regions even without a gap.
for (const [prompt,prefix,expected] of [[ownerValue,other,true],[other,ownerValue,false]]){
  let seen=0;
  const w=new CommandWindow({ready:true,verify(x,k){
    seen++;assert.equal(k,'wake');assert.equal(x.length,30*320);
    assert.ok(x.every(v=>v===prompt),'pre-roll or trailing dialogue reached enrollment check');
    return x.every(v=>v===ownerValue)
  }});
  add(w,prefix,26);add(w,prompt,30);add(w,other,16);
  const d={detect:()=> '灵犀',reset(){this.tokenAges=undefined},tokenAges:[72,34,29,23].map(n=>n*320)};
  assert.equal(!!w.detect(d,frame(other),'wake'),expected);
  assert.equal(seen,1);
  if(expected)assert.equal(Buffer.from(w.wakeTail()[0],'base64').readInt16LE(0),other,'connected command lead retained');
  w.reset();
  assert.equal(w.wakeTail().length,0);
  assert.equal(w.detect({...d,detect:()=>''},frame(other),'wake'),'');
  assert.equal(seen,1);
}
let trigger=false;
class Mock{
  createStream(){return {acceptWaveform(){}}}
  isReady(){return false}
  getResult(){return trigger?{keyword:'灵犀',timestamps:[.1,.2],start_time:0}:{keyword:''}}
}
const modelDir=path.join(process.cwd(),'resources/models/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20');
const detector=new KwsService({modelDir,runtime:()=>({KeywordSpotter:Mock}),ownerMode:true});
assert(detector.ready);
detector.detect(new Int16Array(4800));trigger=true;
detector.detect(new Int16Array(1600));assert.deepEqual(detector.tokenAges,[4800,3200]);
detector.reset();assert.equal(detector.tokenAges,undefined);
detector.detect(new Int16Array(3200));assert.deepEqual(detector.tokenAges,[1600,0]);
trigger=false;detector.probe(new Int16Array(6720));assert.equal(detector.tokenAges,undefined);
trigger=true;detector.detect(new Int16Array(320));assert.deepEqual(detector.tokenAges,[1920,320]);
detector.dispose();
console.log('PASS wake timing, previous speaker, no keyword, handoff, reset, probe isolation');
// A short wake template gets only its own immediately adjacent, quieter
// onset. A loud previous speaker, a stop and an unrelated frame cannot help.
for(const [word,head,expected] of [['wake',550,true],['wake',2900,false],['stop',550,false]]){
 let n=0,hits=0;
 const w=new CommandWindow({ready:true,tracker:()=>({matchedFrames:16,reset(){},push:()=>++n===30?word:undefined}),
  verify:x=>{hits++;return x.length===22*320 && x[0]===550 && x.at(-1)===1400}});
 add(w,6000,8);add(w,head,6);add(w,1400,16);
 const d={detect:()=>'',reset(){}};
 assert.equal(Boolean(w.detect(d,frame(1400),word)),expected);assert.equal(hits,expected?2:1);
}
console.log('PASS short wake onset bounded, preceding speaker and stop excluded');

// An early, truncated "xi" may need the following 160 ms to verify.
// Flush on reset. Never accept the tail by itself or grant a second speaker.
for (const scenario of ['complete','reset','other','new-word','no-keyword','louder']) {
 let count=0,tries=0;
 const w=new CommandWindow({ready:true,verify(x,kind){
   count++;
   return kind==='wake' && scenario!=='other' && x.length===24*320;
 }});
 const q={once:true,reset(){this.tokenAges=undefined},detect(){
   if(!this.once)return '';this.once=false;
   this.tokenAges=[16*320,12*320,7*320];return '灵犀';
 },probe(x){
   tries++;
   assert.equal(x.length,24*320);
   this.tokenAges=[20*320,scenario==='new-word'?2*320:12*320,7*320];
   return scenario==='no-keyword'?'':'灵犀';
 }};
 add(w,1400,16);
 assert.equal(w.detect(q,frame(1400),'wake'),'');
 if(scenario==='reset')w.reset();
 let out='';
 for(let j=0;j<8;j++){
   const x=frame(scenario==='louder'?3900:700);w.push(x);out=w.detect(q,x,'wake');
 }
 assert.equal(out==='灵犀',scenario==='complete',scenario);
 assert.equal(tries,scenario==='reset'?0:1);
 assert.equal(count,scenario==='complete'||scenario==='other'?2:1);
}
console.log('PASS bounded isolation, reset, second speaker, missing keyword, new word and loud tail rejected');
