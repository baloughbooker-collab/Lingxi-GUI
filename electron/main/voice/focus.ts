import {rms} from './owner-input';
import type {Owner} from './owner';

export interface Split {
  readonly ready:boolean;
  submit(x:Int16Array,done:(tracks?:Int16Array[])=>void):boolean;
}
type Probe={probe:(x:Int16Array)=>string;tokenAges?:number[]};
type Trace=(stage:string)=>void;
const frame=320;

function valid(tracks:Int16Array[]|undefined,size:number):tracks is Int16Array[]{
  return tracks?.length===2&&tracks.every(x=>x instanceof Int16Array&&x.length===size);
}

// Require a keyword and the owner's voice on the very same isolated samples.
// A speaker on the other channel, before or after the word, cannot help.
export function isolatedWake(x:Int16Array,d:Probe,owner:Owner){
  if(!owner.ready||rms(x)<120)return;
  const word=d.probe(x), ages=d.tokenAges;
  if(!word||!ages||ages.length<3)return;
  const end=x.length-ages[ages.length-1];
  if(end<frame*13||end>x.length||end<x.length-16*780)return;
  const core=x.subarray(Math.max(0,end-410*16),Math.min(x.length,end+60*16));
  if(core.length<4800||rms(core)<150)return;
  if(!owner.verify(core,'wake')){
    // Centre a second crop using the first vowel, including the decay
    // of the last one. Both crops refer to the same word on one channel.
    const start=x.length-ages[1]-240*16;
    const wide=x.subarray(Math.max(0,start),Math.min(x.length,end+140*16));
    const overlap=Math.min(x.length,end+60*16)-Math.max(0,start,end-410*16);
    if(overlap<core.length*.78||wide.length>16*760||!owner.verify(wide,'wake'))return;
  }
  return {word,after:Math.max(0,Math.floor((x.length-end-60*16)/frame))};
}

// The fast recognizer still runs every 20 ms. Only use a second pass on
// sustained sound. An outstanding analysis cannot outlive a listening epoch.
export class FocusWake {
  private frames:Int16Array[]=[];
  private epoch=0;
  private tick=0;
  private next=0;
  private pending=false;
  private last=0;
  constructor(private split:Split,private detector:Probe,private owner:Owner,
    private found:(keyword:string,following:string[])=>void,private trace?:Trace){}
  reset(){this.frames=[];this.tick=this.next=this.last=0;this.epoch++;this.pending=false}
  push(x:Int16Array){
    if(!this.split.ready||!this.owner.ready||x.length!==frame){this.reset();return}
    const now=Date.now();
    if(this.last&&now-this.last>400)this.reset();
    this.last=now;
    this.frames.push(x);
    if(this.frames.length>68)this.frames.shift();
    this.tick++;
    if(this.pending||this.tick<this.next||this.frames.length<33)return;
    this.next=this.tick+6;
    const frames=this.frames.slice(-63);
    let voiced=0;
    const mix=new Int16Array(frames.length*frame);
    frames.forEach((v,i)=>{if(rms(v)>145)voiced++;mix.set(v,i*frame)});
    if(voiced<13||rms(mix.subarray(-frame*27))<125)return;
    const {epoch,tick}=this;
    this.pending=true;
    const queued=this.split.submit(mix,tracks=>{
      if(this.epoch!==epoch)return;
      this.pending=false;
      const lag=this.tick-tick;
      if(lag>22||Date.now()-now>500||!valid(tracks,mix.length))return;
      // In an isolated recording a separator can emit a quieter, distorted
      // copy of that one speaker. Require actual independent energy beyond
      // either estimate. A single voice stays on the original recognizer.
      const total=rms(mix);
      if(!total||tracks.some(track=>{
        let energy=0;
        for(let i=0;i<track.length;i++)energy+=(mix[i]-track[i])**2;
        return Math.sqrt(energy/track.length)<total*.065;
      }))return;
      for(const track of tracks){
        const hit=isolatedWake(track,this.detector,this.owner);
        if(!hit)continue;
        const count=hit.after+lag;
        const tail=count?this.frames.slice(-count).map(v=>Buffer.from(v.buffer,v.byteOffset,v.byteLength).toString('base64')):[];
        this.trace?.('wake-split-verified');
        this.found(hit.word,tail);return;
      }
    });
    this.pending=queued&&this.pending;
    if(queued)this.next=tick+16;
  }
}

// A packet is consumed once, using the current provider's callback. Never
// keep a send function across an asynchronous call or a session boundary.
export class FocusInput {
  private past:Int16Array[]=[];
  private queue:Int16Array[]=[];
  private busy=false;
  private epoch=0;
  private output:Int16Array[]=[];
  private enabled=false;
  private carry?:Int16Array;
  private mono=false;
  constructor(private split:Split,private owner:Owner,private trace?:Trace){}
  get active(){return this.enabled}
  get collecting(){return this.enabled&&this.queue.some(x=>rms(x)>205)}
  reset(){
    this.mono=false;this.carry=undefined;this.past=[];this.queue=[];this.output=[];this.busy=false;this.epoch++;this.enabled=false;
  }
  start(tail:string[]){
    this.reset();this.enabled=this.split.ready;
    if(this.enabled)for(const f of tail.slice(-48)){
      const b=Buffer.from(f,'base64');
      if(b.length===frame*2)this.queue.push(new Int16Array(b.buffer,b.byteOffset,frame));
    }
    return this.enabled;
  }
  push(x:Int16Array,consume:(q:Int16Array)=>void){
    if(!this.enabled)return false;
    const epoch=this.epoch;
    this.queue.push(x);
    const drain=this.output;this.output=[];
    for(const f of drain){if(this.epoch!==epoch)return true;consume(f)}
    if(this.epoch!==epoch)return true;
    if(!this.split.ready||this.queue.length>88||x.length!==frame){
      const pending=this.queue;this.reset();this.trace?.('focus-fallback');
      for(const f of pending)consume(f);
      return true;
    }
    if(this.queue.length<51||this.busy)return true;
    const slice=this.queue.slice(0,51);
    const rows=[...this.past,...slice],mix=new Int16Array(rows.length*frame);
    rows.forEach((v,i)=>mix.set(v,i*frame));
    const start=this.past.length*frame;
    const previousMono=this.mono;this.mono=false;
    const finish=(track:Int16Array,verified=false)=>{
      // When both windows agree on the speaker, taper the boundary. A
      // cached overlap is never carried across a reset or model failure.
      const prev=this.carry;
      this.carry=verified?track.slice(start+20*frame,start+40*frame):undefined;
      if(verified&&this.carry&&!this.owner.verify(track.subarray(Math.max(0,start-10*frame),start+32*frame),'speech')){
        this.carry=undefined;
      }
      if(verified&&prev){
        const n=Math.min(prev.length,frame*4);
        for(let i=0;i<n;i++)track[start+i]=Math.round((prev[i]*(n-i)+track[start+i]*i)/n);
      }
      const batch=this.queue.splice(0,20);
      this.past=[...this.past,...batch].slice(-24);
      for(let i=0;i<batch.length;i++)this.output.push(track.slice(start+i*frame,start+(i+1)*frame));
      this.busy=false;
    };
    if(rms(mix.subarray(start))<78){finish(mix);return true}
    this.busy=true;
    const sent=this.split.submit(mix,tracks=>{
      if(this.epoch!==epoch)return;
      if(!valid(tracks,mix.length)){finish(mix);return}
      // Compare both sources over the full overlapping window, but emit
      // only its 400 ms centre. Preserve consonants with 620 ms look-ahead.
      const [a,b]=tracks.map(t=>rms(t));
      const first=a>=b?0:1,second=1-first;
      const strongest=tracks[first],other=tracks[second];
      const yes=(x:Int16Array)=>this.owner.verify(x,'speech');
      if(Math.min(a,b)<Math.max(70,Math.max(a,b)*.1)){
        this.mono=yes(mix);
        if(this.mono){finish(mix);return}
        // The right look-ahead can add >720 ms of future silence. For a
        // continuing mono word recheck its centre without that future pause.
        const end=start+15*frame;
        if(previousMono && rms(mix.subarray(start-7*frame,start))>205 &&
          rms(mix.subarray(start,start+7*frame))>205 && rms(mix.subarray(end))<78 &&
          yes(mix.subarray(0,start+20*frame))){
          const tail=new Int16Array(mix.length);
          tail.set(mix.subarray(start,end),start);
          this.trace?.('speech-mono-end');finish(tail);return;
        }
        this.trace?.('speech-mono-withheld:zeroed=20,ms=400');
        finish(new Int16Array(mix.length));return;
      }
      const s1=yes(strongest),s2=yes(other);
      if(s1!==s2){
        const chosen=s1?strongest:other;
        // A louder owner in the 620 ms look-ahead must not admit an
        // earlier burst from the other speaker. Retain a continuous onset
        // and any prefix that independently matches the owner.
        if(!this.carry&&!previousMono){
          const boundary=start+20*frame;
          const front=rms(chosen.subarray(start,boundary));
          const future=rms(chosen.subarray(boundary));
          if(front>0 && future>Math.max(300,front*3)){
            let last=-1;
            for(let j=start;j<boundary;j+=frame)
              if(rms(chosen.subarray(j,j+frame))>205)last=j;
            if(last>=start){
              const end=last+frame;
              const pause=chosen.subarray(end,end+8*frame);
              const early=chosen.subarray(Math.max(0,start-8*frame),end+6*frame);
              if(rms(pause)<135 && !yes(early) && yes(chosen.subarray(end+8*frame))){
                chosen.fill(0,start,end);
                this.trace?.('speech-prefix-withheld');
              }
            }
          }
        }
        this.trace?.('speech-split');finish(chosen,true);return;
      }
      if(!s1&&!s2&&yes(mix)){
        // Neither separated voice matched. Do not lend the owner's later
        // voice to a distant, unverified prefix in the mixture fallback.
        // Include both sides of the boundary to preserve connected speech.
        const edge=start+20*frame;
        const near=mix.subarray(Math.max(0,start-8*frame),edge+8*frame);
        const later=rms(mix.subarray(edge+8*frame));
        if(!this.carry && !previousMono && later>Math.max(300,3*rms(mix.subarray(start,edge+8*frame))) &&
           !yes(near)){
          this.trace?.('speech-mix-withheld');
          finish(new Int16Array(mix.length));return;
        }
        finish(mix);return;
      }
      if(s1&&s2&&(this.carry||previousMono)){
        this.trace?.('speech-ambiguous-keep:verified=1,ms=400');
        finish(mix,true);return;
      }
      const withheld=new Int16Array(mix.length);
      // The earlier isolated and verified window has 620 ms look-ahead.
      // Recover at most 240 ms already confirmed on that same source.
      if(this.carry){
        withheld.set(this.carry.subarray(0,12*frame),start);
        this.trace?.('speech-end');
        this.trace?.('focus-silence-inject:reason=carry_tail,keptMs=240,zeroedMs=160');
      }else{
        this.trace?.('speech-ambiguous');
        this.trace?.('focus-silence-inject:reason=ambiguous_unverified,zeroedMs=400');
      }
      finish(withheld);
    });
    if(!sent)this.busy=false;
    return true;
  }
}
