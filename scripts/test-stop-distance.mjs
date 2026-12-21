// Deterministic frame-boundary regression. No microphone, account or user voice is used.
import assert from 'node:assert/strict';
import {buildSync} from 'esbuild';
import {createRequire} from 'node:module';
import {fileURLToPath} from 'node:url';
const root=fileURLToPath(new URL('../',import.meta.url));
const mod={exports:{}};
const code=buildSync({stdin:{resolveDir:root,contents:['voice/owner-input','voice/cue-pattern','wakeword/kws-service'].map(f=>"export * from './electron/main/"+f+"'").join(';')},
  bundle:true,platform:'node',write:false,format:'cjs',external:['sherpa-onnx-node']}).outputFiles[0].text;
new Function('module','exports','require',code)(mod,mod.exports,createRequire(import.meta.url));
const frame=v=>new Int16Array(320).fill(v);
const add=(w,v,n)=>{for(let i=0;i<n;i++)w.push(frame(v))};
const ownerValue=1260,other=1880;
const {CommandWindow,CueTracker,makeCue}=mod.exports;
for(const [speaker,bg,expected] of [[ownerValue,other,true],[other,ownerValue,false]]){
  let seen=0;
  const w=new CommandWindow({ready:true,verify(x,k){
    assert.equal(k,'stop');
    seen++;assert.equal(x.length,19*320);
    assert.ok(x.every(v=>v===speaker),'mixed speaker or stale stop');
    return x.every(v=>v===ownerValue);
  }});
  add(w,bg,33);add(w,speaker,19);add(w,bg,12);
  const d={detect:()=> '停',reset(){this.tokenAges=undefined},tokenAges:[24*320,19*320]};
  assert.equal(!!w.detect(d,frame(bg),'stop'),expected);
  assert.equal(seen,1);
}
let calls=0;
const w=new CommandWindow({ready:true,verify(x,k){calls++;return k==='phrase'&&x.every(v=>v===ownerValue)}});
add(w,other,25);
assert.equal(w.detect({detect:()=>'',reset(){}},frame(other),'stop'),'');
assert.equal(calls,0);
w.reset();add(w,ownerValue,38);
assert.equal(w.detect({detect:()=>'停一下',reset(){}},frame(ownerValue),'phrase'),'停一下');
assert.equal(calls,1);
// No silence required, and voice changes outside a matched template are excluded.
const short=Int16Array.from({length:320*14},(_,i)=>Math.round(1800*Math.sin(i*(.08+.09*Math.floor(i/320)))));
const tracker=new CueTracker([makeCue('stop',short)]);
let matched=false;
for(let i=0;i<short.length;i+=320){
  if(tracker.push(short.subarray(i,i+320),1000)==='stop'){
    matched=true;assert(tracker.matchedFrames>0&&tracker.matchedFrames<=14);break
  }
}
assert(matched);tracker.reset();assert.equal(tracker.matchedFrames,0);
console.log('PASS short stop timing, preceding owner, continuous background, long command and template reset');