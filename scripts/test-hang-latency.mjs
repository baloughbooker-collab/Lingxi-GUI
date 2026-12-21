import {buildSync} from 'esbuild';
import {createRequire} from 'node:module';
import {EventEmitter} from 'node:events';
import assert from 'node:assert/strict';

const mod={exports:{}};
const files=['voice/owner-input','voice/hangup-hint','voice/report-player','voice/focus','orchestrator'];
const code=buildSync({stdin:{resolveDir:process.cwd(),contents:files.map(f=>"export * from './electron/main/"+f+"'").join(';')},
  bundle:true,platform:'node',format:'cjs',external:['sherpa-onnx-node','ws','playwright-core'],write:false}).outputFiles[0].text;
new Function('module','exports','require',code)(mod,mod.exports,createRequire(import.meta.url));
const {OwnerInput,HangupHint,FocusInput,ReportPlayer,LingxiOrchestrator}=mod.exports;
const frame=(n,count=1)=>new Int16Array(count*320).fill(n);
const me=1200,other=2200,noop=()=>{};
const owner={ready:true,verify:x=>x.includes(me)&&!x.includes(other)};
const ages=[80,200,300,400].map(t=>(460-t)*16);
function drive(mode){
  let ok=true,early=0,normal=0,voices=0;
  const probe={ready:mode!=='missing',probe:()=>mode==='open'?'':'挂断',
    tokenAges:mode==='prefix'?[150,80,50,20]:mode==='suffix'?[7000,6100,5400,4980]:mode==='noTimes'?undefined:ages};
  const hint=new HangupHint(probe,()=>ok&&mode!=='disabled');
  const input=new OwnerInput(owner,s=>{if(s==='hangup-hint')early++},hint);
  const feed=(n,count)=>{for(let i=0;i<count;i++)input.consume(frame(n),n?'voice':'quiet',x=>{
      if(x==='voice')voices++;else if(x!=='quiet')normal+=Buffer.from(x,'base64').length/32;
    },mode==='overlap')};
  if(mode==='joined'){ok=false;feed(me,22);feed(0,26);ok=true}
  feed(mode==='other'?other:me,mode==='long'?50:20);
  feed(0,13);assert.equal(early,0,'must wait for continuing speech');
  if(mode==='reset')input.reset();
  if(mode==='closing')ok=false;
  if(mode==='continue')feed(other,1);
  feed(0,112);
  return {early,normal,voices};
}
const hit=drive('ok');
assert.equal(hit.early,1);assert.equal(hit.normal,1700);assert.equal(hit.voices,20);
assert.equal(drive('open').normal,hit.normal,'no extra transmission');
for(const mode of ['other','missing','prefix','suffix','noTimes','open','disabled','long','closing','continue','joined','overlap','reset'])
  assert.equal(drive(mode).early,0,mode);
assert.equal(drive('other').voices,0);
console.log('PASS single hint, unchanged audio budget, owner/mode/negation timing, reset and continuation');

// A quiet echo after the word must remain in ASR. A clear suffix, a
// continuous syllable or another speaker must never accelerate the turn.
for(const [tail,breakMs,allow] of [[260,160,true],[other,160,false],[me,160,false],[260,20,false]]){
  const h=new HangupHint({ready:true,probe:()=>'挂断',tokenAges:[0,160,240,360].map(t=>(660-t)*16)},()=>true);
  const x=frame(0,39);x.fill(me,0,360*16);x.fill(tail,(360+breakMs)*16,600*16);
  h.inspect(x,owner);assert.equal(h.quiet(200),allow);
}
// A future silent window must not erase the second syllable. A speaker
// change cannot borrow the previous mono match.
for(const tail of [me,other]){
  const split={ready:true,submit(x,done){done([x,frame(0,x.length/320)]);return true}};
  const v={...owner,verify:x=>owner.verify(x)&&x.subarray(-36*320).some(n=>n===me)};
  const f=new FocusInput(split,v);f.start([]);
  const out=[];
  for(let i=0;i<75;i++)f.push(frame(i<9?0:i<20?me:i<29?tail:0),q=>out.push(q[0]));
  assert.equal(out[23],tail===me?me:0);
}
console.log('PASS verified mono ending preserved, foreign ending rejected');

// The speaker in the look-ahead cannot validate a different earlier
// voice. Preserve a genuine weak owner prefix and uninterrupted speech.
for(const mode of ['leak','owner','continuous']){
  const weak=mode==='owner'?320:340;
  const v={ready:true,verify:x=>x.includes(me)||x.includes(320)};
  const split={ready:true,submit(x,done){
    const t=frame(0,51);t.fill(weak,0,10*320);t.fill(me,(mode==='continuous'?10:25)*320);
    done([t,frame(180,51)]);return true;
  }};
  const f=new FocusInput(split,v);f.start([]);
  const out=[];for(let i=0;i<52;i++)f.push(frame(400),q=>out.push(q[0]));
  assert.equal(out[2],mode==='leak'?0:weak,mode);
}
// A match only in the future of the mixed fallback cannot authorize an
// unrelated prefix when neither separated source independently matched.
for(const mode of ['foreign','owner','connected']){
  const v={ready:true,verify:x=>x.includes(1400)||x.includes(310)};
  const split={ready:true,submit(x,done){
    done([frame(185,51),frame(110,51)]);return true;
  }};
  const f=new FocusInput(split,v);f.start([]);const out=[];
  for(let i=0;i<52;i++){
    const n=i>=(mode==='connected'?19:38)?1400:mode==='owner'?310:260;
    f.push(frame(n),q=>out.push(q[0]));
  }
  assert.equal(out[1],mode==='foreign'?0:mode==='owner'?310:260);
}
// A delayed foreground capture must not suppress the local wake handoff.
let release,connected=false,closed=0,mic=false,changes=0;
const provider=Object.assign(new EventEmitter(),{connect:async()=>{connected=true},isConnected:()=>connected,
  disconnect:async()=>{closed++;connected=false},sendTextPrompt:noop,sendAudioChunk:noop,interrupt:noop});
const detector={detect:()=>'',reset:noop};
const reports=new ReportPlayer({owner,detector,short:detector,changed:noop,clear:noop,render:noop,
  synth:async()=>Buffer.alloc(0),split:{ready:true,submit:()=>false}});
const v=new LingxiOrchestrator({loadConfig:()=>({dashscopeApiKey:'mock',voice:'Tina',projects:[],silenceTimeoutSec:0}),
  memory:{buildGreetingSystemPrompt:()=>'',appendSessionSummary:noop},
  send:(channel,x)=>{if(channel==='lingxi:mic-control')mic=x},onChange:()=>changes++,
  grabSelection:()=>new Promise(r=>{release=r}),createProvider:()=>provider,reports,freeTalkMode:'server_vad'});
const starting=v.startSession({wakeReply:true});
v.primeWake([]);
assert.equal(mic,true,'start local capture while waiting');
assert.equal(changes,0,'do not interrupt foreground selection');
assert.equal(reports.focusActive,true);assert.equal(connected,false);assert.equal(v.canHintHangup(),false);
release({type:'none'});await starting;
provider.emit('response_done');assert.equal(v.canHintHangup(),true);
for(const text of ['不要挂断','挂断吗？','挂断之后呢','我说挂断','他刚说挂断','挂。']){
  provider.emit('speech_started');provider.emit('transcript','user',text,true);provider.emit('response_done');
  assert.equal(closed,0,text);
}
provider.emit('transcript','user','挂断',false);assert.equal(closed,0);
provider.emit('transcript','user','挂断。',true);assert.equal(closed,1);
assert.equal(v.canHintHangup(),false);
await v.dispose();
console.log('PASS pending capture, explicit final only, disconnect once');
