import type {Owner} from './owner';
import type {HangupHint} from './hangup-hint';

export function rms(x:Int16Array){
  let e=0;
  for(const n of x)e+=n*n;
  return Math.sqrt(e/Math.max(1,x.length));
}

class VoiceHistory{
  private frames:Int16Array[]=[];
  private size=0;
  constructor(private limit=1440*16){}
  push(x:Int16Array){
    this.frames.push(x);
    this.size+=x.length;
    while(this.size>this.limit&&this.frames.length>1)this.size-=this.frames.shift()!.length;
  }
  samples(){
    const x=new Int16Array(this.size);
    let i=0;
    for(const frame of this.frames){x.set(frame,i);i+=frame.length}
    return x;
  }
  reset(){this.frames=[];this.size=0}
}

type Detector={tokenAges?:number[];detect:(pcm:Int16Array)=>string;reset:()=>void;probe?:(pcm:Int16Array)=>string};

// Decoder time advances in steps. Retry the short, isolated utterance on a
// different frame boundary if the streaming spotter missed the last syllable.
export class CommandWindow{
  private history=new VoiceHistory();
  private quiet=0;
  private length=0;
  private peak=0;
  private retried=false;
  private following?:number;
  private pendingWake?:{clip:Int16Array;remaining:number};
  private cue?:'stop'|'wake';
  private tracker;
  constructor(private owner:Owner,private trace?:(stage:string)=>void){this.tracker=owner.tracker?.()}
  reset(){
    this.following=undefined;
    this.history.reset();
    this.quiet=this.length=this.peak=0;
    this.tracker?.reset();this.cue=undefined;
    this.retried=false;
    this.pendingWake=undefined;
  }
  push(samples:Int16Array){
    const ms=samples.length/16;
    this.history.push(samples);
    if(this.pendingWake)this.pendingWake.remaining-=samples.length;
    const level=rms(samples);
    this.cue=this.tracker?.push(samples,level);
    this.peak=Math.max(level,this.peak*0.978);
    if(level>=Math.max(230,this.peak*0.265)){
      if(this.quiet>=160){
        this.length=0;
        this.retried=false;
      }
      this.length+=ms+(this.length?this.quiet:0);
      this.quiet=0;
    }else this.quiet+=ms;
  }
  // Only after a verified wake. Keep at most the last fraction of a syllable,
  // with the existing echo mask. Never release it without new owner speech.
  wakeTail(){
    if(this.following!==undefined){
      const pcm=this.history.samples();
      const frames:string[]=[];
      for(let i=pcm.length-Math.min(this.following,16)*320;i>=0&&i+320<=pcm.length;i+=320){
        frames.push(Buffer.from(pcm.buffer,pcm.byteOffset+i*2,640).toString('base64'));
      }
      return frames;
    }
    const x=this.history.samples(),frames:string[]=[];
    let silence=0;
    for(let i=x.length-320;i>=0&&frames.length<16;i-=320){
      silence=rms(x.subarray(i,i+320))<125?silence+1:0;
      if(silence>=4)break;
      frames.unshift(Buffer.from(x.buffer,x.byteOffset+i*2,640).toString('base64'));
    }
    return frames.length>3?frames:[];
  }
  detect(d:Detector,frame:Int16Array,kind:'stop'|'phrase'|'wake'){
    if(!this.owner.ready)return '';
    // On a rejected, early candidate get at most one more syllable of
    // evidence. Re-run the keyword model in isolation, so a long stream of
    // background dialogue cannot set the decoder's initial state.
    if(kind==='wake'&&this.pendingWake&&this.pendingWake.remaining<=0){
      const {clip,remaining}=this.pendingWake;
      this.pendingWake=undefined;
      const recent=this.history.samples(),extra=2560-remaining;
      if(extra<=12800&&recent.length>=extra){
        const joined=new Int16Array(clip.length+2560);
        joined.set(clip);joined.set(recent.subarray(recent.length-extra,recent.length-extra+2560),clip.length);
        const same=d.probe?.(joined);
        const age=d.tokenAges;
        if(same&&age&&age.length>=2){
          const a=Math.max(0,joined.length-age[1]-240*16);
          const b=Math.min(joined.length,joined.length-age[age.length-1]+160*16);
          const shared=Math.min(b,clip.length)-a;
          const check=joined.subarray(a,b);
          // A later, separate voice cannot authorize the preceding word.
          if(shared>=0.75*clip.length&&check.length>=4000&&b>a&&
             rms(joined.subarray(clip.length))<=rms(clip)*1.25&&this.owner.verify(check,'wake')){
            this.following=Math.max(0,Math.floor((age[age.length-1]-60*16-remaining)/320));
            this.trace?.('wake-isolated-verified');
            d.reset();this.retried=true;return same;
          }
        }
        this.trace?.('wake-isolated-rejected');
      }
    }
    let hit=d.detect(frame);
    let isolated:Int16Array|undefined;
    if(!hit&&kind==='wake'&&!this.retried&&this.length>=740&&this.length<740+frame.length/16&&this.quiet===0){
      const pcm=this.history.samples();
      isolated=pcm.subarray(Math.max(0,pcm.length-820*16),pcm.length-160*16);
      hit=d.probe?.(isolated)??'';
    }
    if(!hit&&kind!=='phrase'&&!this.retried&&this.quiet>=120&&this.quiet<120+frame.length/16&&this.length>=80){
      const pcm=this.history.samples();
      const ms=kind==='wake'?670:540;
      isolated=pcm.subarray(Math.max(0,pcm.length-(ms+this.quiet)*16),pcm.length-(this.quiet-40)*16);
      hit=d.probe?.(isolated)??'';
      if(!hit&&kind==='stop'&&this.length<=680&&d.probe){
        const aligned=new Int16Array(2560+isolated.length);
        aligned.set(isolated,2560);
        hit=d.probe(aligned);
      }
    }
    let template=false;
    let leadIn:Int16Array|undefined;
    if(!hit&&kind===this.cue){
      template=true;
      const recent=this.history.samples();
      const span=this.tracker?.matchedFrames;
      const width=span?Math.min(span*320,(kind==='stop'?560:820)*16):(kind==='stop'?420:640)*16;
      isolated=recent.subarray(Math.max(0,recent.length-width));
      // A rapid match can include the vowel but miss the initial consonant.
      // Only extend a short wake template, never a timestamped model hit,
      // never a stop. One bounded recheck, no search across prior dialogue.
      if(kind==='wake'&&span&&span>=12&&span<=20&&recent.length>=width+1920){
        const extra=recent.subarray(recent.length-width-1920,recent.length-width);
        if(rms(extra)<rms(isolated)*0.8)leadIn=recent.subarray(recent.length-width-1920);
      }
      hit=kind==='stop'?'停':'灵犀';
    }
    if(!hit)return '';
    const ages=d.tokenAges;
    d.reset();
    const pcm=isolated??this.history.samples();
    let clip=pcm;
    if(kind!=='phrase'&&ages&&ages.length>=2){
      // Sherpa can fire 300–480 ms after the last token. The first token
      // can precede speech by a decoder chunk; use the first vowel instead.
      const stop=kind==='stop',vowel=ages[1],last=ages[ages.length-1];
      const start=pcm.length-vowel-240*16;
      const end=Math.min(pcm.length,pcm.length-last+140*16);
      if(end<=0||start>=end||end-start>(stop?620:940)*16)return '';
      clip=pcm.subarray(Math.max(0,start),end);
    }else if(kind!=='phrase'&&!isolated){
      clip=pcm.subarray(Math.max(0,pcm.length-(kind==='stop'?560:820)*16));
    }
    if(!this.owner.verify(clip,kind)){
      if(!leadIn||!this.owner.ready||!this.owner.verify(leadIn,kind)){
        if(kind==='wake'){
          const lag=(clip.buffer.byteLength-clip.byteOffset-clip.byteLength)/2;
          this.trace?.(template?'wake-template-rejected':isolated?'wake-probe-rejected':'wake-stream-rejected');
          if(!this.pendingWake&&!this.retried&&this.owner.ready&&d.probe&&clip.length>=3840&&clip.length<=12480){
            if(lag>=0&&lag<=11680)this.pendingWake={clip:clip.slice(),remaining:2560-lag};
          }
        }
        this.trace?.(kind+'-rejected');return '';
      }
      this.trace?.('wake-lead-verified');
    }
    this.pendingWake=undefined;
    if(kind==='wake'){
      // A template fires during the word. A decoder hit lags behind it.
      // Hand off only audio after the last token, accounting for sliced probes.
      const lag=isolated?(isolated.buffer.byteLength-isolated.byteOffset-isolated.byteLength)/2:0;
      this.following=ages?.length?Math.max(0,Math.floor((ages[ages.length-1]+lag-60*16)/320)):0;
    }
    this.trace?.(kind+'-verified');
    this.retried=this.quiet<120;
    return hit;
  }
}

// Hold the initial syllables until there is enough speech for verification.
// A rejected speaker's buffer is never flushed to the realtime session.
export class OwnerInput{
  get collecting(){return this.voiced>=80}
  private pending:string[]=[];
  private wakeLead?:{frames:string[];until:number;waitMs:number};
  primeWake(frames:string[]){
    if(!this.voiced && !this.allowed)
      this.wakeLead={frames:frames.slice(-16),until:Date.now()+1200,waitMs:0};
  }
  private history=new VoiceHistory(16000);
  private limit=125;
  focusWindow(on:boolean){
    const next=on?150:125;
    if(this.limit===next)return;
    this.reset();this.limit=next;this.history=new VoiceHistory((on?75:50)*320);
  }
  private voiced=0;
  private quiet=0;
  private next=320;
  private allowed=false;
  private pad=0;
  private joined=false;
  constructor(private owner:Owner,private trace?:(stage:string)=>void,private hint?:HangupHint){}
  reset(){
    this.hint?.reset();this.joined=false;
    this.wakeLead=undefined;
    this.pending=[];this.history.reset();
    this.voiced=this.quiet=this.pad=0;this.next=320;this.allowed=false;
  }
  private hold(frame:string){
    this.pending.push(frame);
    if(this.pending.length>this.limit)this.pending.shift();
  }
  consume(samples:Int16Array,frame:string,forward:(x:string)=>void,overlap=false){
    if(!this.owner.ready)return;
    const ms=samples.length/16;
    const voice=rms(samples)>165;
    const lead=this.wakeLead;
    if(lead){
      if(!this.voiced&&!voice)lead.waitMs+=ms;
      if(lead.waitMs>160||Date.now()>lead.until||this.quiet>=160)this.wakeLead=undefined;
    }
    this.quiet=voice?0:this.quiet+ms;
    // A wake hit can land in the last syllable. Drop its isolated, short
    // remainder before speaker matching can merge it with a later command.
    // Only the initial wake handoff is eligible, never mid-sentence pauses.
    if(this.wakeLead&&!this.allowed&&this.voiced<=160&&this.quiet>=120){
      this.reset();
      return;
    }
    if(voice){
      this.hint?.reset();
      if(!this.voiced){this.joined=this.pad>0;this.trace?.('mic-voice')}
    }
    // Preserve hangup-hint probe at the 200 ms boundary without resetting an already-verified utterance.
    if(this.hint && this.allowed && !overlap && !this.joined && ms===20 && this.quiet===200){
      this.hint.inspect(this.history.samples(),this.owner);
    }
    // Check an armed hangup hint during quiet frames of an already-verified utterance.
    if(!voice && this.allowed && this.voiced && this.quiet>200 && this.hint){
      const early=this.hint.quiet(ms);
      if(early){
        const pad=this.pad;
        const silence=Math.min(pad,1200);
        forward(Buffer.alloc(silence*32).toString('base64'));
        this.reset();this.pad=pad-silence;
        this.trace?.('hangup-hint');
        return;
      }
    }
    // Do not truncate a short unconfirmed syllable at the first breath, and keep an
    // already-verified utterance alive across natural mid-sentence pauses (up to 650 ms).
    const cutoffMs=this.allowed?650:480;
    if(this.quiet>=cutoffMs&&this.voiced){
      if(!this.allowed){
        this.trace?.('input-withheld');
        this.trace?.(`owner-withhold:reason=unverified_quiet,voicedMs=${this.voiced},quietMs=${this.quiet},droppedFrames=${this.pending.length}`);
      }
      const pad=this.pad;
      this.reset();this.pad=pad;
    }
    if(!voice&&!this.voiced){
      if(this.pad>0){
        const early=this.hint?.quiet(ms);
        const silence=early?Math.min(this.pad,1200):ms;
        forward(Buffer.alloc(silence*32).toString('base64'));
        this.pad-=silence;
        if(early)this.trace?.('hangup-hint');
      }
      this.pending.push(frame);
      if(this.pending.length>5)this.pending.shift();
      return;
    }
    this.history.push(samples);
    if(voice)this.voiced+=ms;
    if(voice)this.next-=ms;
    if(this.next<=0||(!this.allowed&&this.quiet>=120&&this.quiet<120+ms&&this.voiced>=140)){
      const pcm=this.history.samples();
      if(overlap){
        // During actual output require a sustained owner utterance. Neither a
        // brief sound nor a single successful window can interrupt playback.
        if(this.voiced<680){this.next=680-this.voiced;return this.hold(frame)}
        const mid=Math.floor(pcm.length/2);
        this.allowed=this.owner.verify(pcm.subarray(0,mid),'speech')&&this.owner.verify(pcm.subarray(mid),'speech');
      }else this.allowed=this.owner.verify(pcm,'speech');
      this.trace?.(this.allowed?'owner-pass':'owner-retry');
      this.next=this.allowed?720:180;
    }
    if(this.allowed){
      if(this.wakeLead){
        const held=this.wakeLead;this.wakeLead=undefined;
        if(Date.now()<=held.until){
          for(const f of held.frames)forward(f);
          this.trace?.('wake-handoff');
        }
      }
      for(const first of this.pending)forward(first);
      this.pending=[];
      forward(frame);this.pad=1700;
      return true;
    }else{
      this.pending.push(frame);
      // Keep the audio only as long as the verified history. Do not inject
      // a false end-of-turn into the server while the next phrase is checked.
      if(this.pending.length>this.limit){
        this.pending.shift();
        this.trace?.(`owner-pending-drop:reason=retry_cap,limitFrames=${this.limit},ms=${ms}`);
        if(this.pad>0){
          forward(Buffer.alloc(samples.byteLength).toString('base64'));
          this.pad-=ms;
          this.trace?.(`owner-silence-inject:reason=retry_pad,ms=${ms}`);
        }
      }
    }
  }
}
