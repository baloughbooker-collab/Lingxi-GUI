import {buildSync} from 'esbuild';
import {createRequire} from 'node:module';
import assert from 'node:assert/strict';
const mod={exports:{}};
const code=buildSync({stdin:{resolveDir:process.cwd(),contents:"export * from './electron/main/voice/focus';export * from './electron/main/voice/owner-input'"},bundle:true,platform:'node',format:'cjs',write:false}).outputFiles[0].text;
new Function('module','exports','require',code)(mod,mod.exports,createRequire(import.meta.url));
const {FocusWake,FocusInput,CommandWindow,OwnerInput}=mod.exports;
const self=1140,foreign=1980;
const frame=(n,count=1)=>new Int16Array(320*count).fill(n);
const owner={ready:true,verify:x=>x.includes(self)&&!x.includes(foreign)};
const b64=x=>Buffer.from(x.buffer,x.byteOffset,x.byteLength).toString('base64');
const stub=()=>({ready:true,submit(x,done){this.done=done;this.size=x.length/320;return true}});
for(const mode of ['ok','single','reset','late','invalid','other','different','no-keyword','locked']){
  const split=stub(),hits=[];
  const detector={probe:x=>mode==='no-keyword'||(mode==='different'&&x.includes(self))?'':'灵犀',tokenAges:[30*320,21*320,11*320]};
  const w=new FocusWake(split,detector,owner,(word,tail)=>hits.push([word,tail.length]));
  for(let i=0;i<33;i++)w.push(frame(mode==='single'?self:self+foreign));
  assert.equal(split.size,33);
  if(mode==='reset')w.reset();
  if(mode==='late')for(let i=0;i<30;i++)w.push(frame(self));
  if(mode==='locked')owner.ready=false;
  const a=frame(mode==='other'?foreign:self,33),b=frame(foreign,33);
  split.done(mode==='invalid'?[a]:[a,b]);
  owner.ready=true;
  assert.deepEqual(hits,mode==='ok'?[['灵犀',8]]:[],mode);
}
for(const mode of ['ok','swapped','reset','fallback','late','reject']){
 const split=stub(),f=new FocusInput(split,owner),input=new OwnerInput(owner),output=[];
 const feed=v=>f.push(frame(v),q=>input.consume(q,b64(q),r=>output.push(r)));
 assert(f.start([]));
 for(let i=0;i<51;i++)feed(mode==='reject'?foreign:self);
 assert.equal(split.size,51);
 if(mode==='reset')f.reset();
 if(mode==='late')f.start([]);
 if(mode==='fallback')split.ready=false;
 const a=frame(mode==='reject'?foreign:self,51),b=frame(foreign,51);
 split.done(mode==='swapped'?[b,a]:[a,b]);
 assert.equal(output.length,0,'callback must not send to a previous provider');
 feed(self);
 if(mode==='reset'||mode==='late'||mode==='reject')assert.equal(output.length,0,mode);
 else {assert.equal(output.length,mode==='fallback'?52:20,mode);assert(output.every(x=>x===b64(frame(self))))}
}
{
 const w=new CommandWindow(owner),d={detect:()=>'灵犀',reset(){},tokenAges:[30,23,14,9].map(n=>n*320)};
 for(let i=0;i<40;i++)w.push(frame(self));
 assert(w.detect(d,frame(self),'wake'));
 assert.equal(w.wakeTail().length,6,'omit the wake even with voiced background');
}
console.log('PASS separated same-speaker keyword, stale and malformed results, speaker swap, rejection, zero duplicate delivery, cue cutoff');


// When two successive blocks overlap, only the original isolated channel's
// matched 240 ms can extend a weak ending. Never leak it across a reset.
for(const mode of ['continue','reset','foreign']){
 const split=stub(),f=new FocusInput(split,owner),sent=[];
 f.start([]);
 const pass=()=>f.push(frame(self+foreign),q=>sent.push(q[0]));
 for(let i=0;i<51;i++)pass();
 split.done([frame(mode==='foreign'?foreign:self,51),frame(foreign,51)]);
 for(let i=0;i<20;i++)pass();
 assert.equal(sent.length,20);
 if(mode==='reset')f.start([]);
 split.done([frame(foreign,71),frame(foreign,71)]);
 pass();
 assert.equal(sent.slice(20).filter(x=>x===self).length,mode==='continue'?12:0);
 assert(!sent.includes(foreign));
}
console.log('PASS verified ending only, no foreign or expired samples');
