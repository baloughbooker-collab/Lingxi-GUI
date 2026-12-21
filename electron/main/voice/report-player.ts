import { KwsService } from '../wakeword/kws-service';
import type {Owner} from './owner';
import type {HangupHint} from './hangup-hint';
import {FocusInput,type Split} from './focus';
import {CommandWindow, OwnerInput} from './owner-input';
import {
  getSynthTimeoutMs,
  MAX_LOCAL_SEGMENT_PCM_BYTES,
  prepareLocalSpeechSegments,
  splitSegmentInHalf,
} from './local-receipt';

// played: 播完；stopped: 播放线程按同一编号确认还有未播内容且已清掉；
// requested: 已请求中止、等回执，既没停成也没播完；cancelled: 还没送出音频就被取消；
// interrupted: 被新话轮打断；unavailable: 合不出来；unconfirmed: 请求了中止但没拿到回执。
type Outcome = 'played' | 'stopped' | 'requested' | 'cancelled' | 'interrupted' | 'unavailable' | 'unconfirmed';
/** 中止请求的结果：idle 没有在播的正式播报；notStarted 还没送出音频；requested 已请求、等回执。 */
export type StopState = 'idle' | 'notStarted' | 'requested';
type Hooks = {
  render:(id:number,chunks:string[])=>void;
  /** 不传编号只清空缓冲；传编号表示按该次播报请求中止，播放线程要回一条同号 stopped 才算停。 */
  clear:(id?:number)=>void;
  /** 中止请求最终落实时回报真实结果，只有用户明确叫停才通知。 */
  onStop?:(id:number,state:Outcome)=>void;
  synth:(text:string, signal?:AbortSignal)=>Promise<Buffer>;
  synthTimeoutMs?:number;
  maxSegmentPcmBytes?:number;
  detector:Pick<KwsService,'detect'|'reset'>;
  short:Pick<KwsService,'detect'|'reset'>;
  pauseVideo?:()=>void;
  owner?:Owner;
  hangupHint?:HangupHint;
  split?:Split;
  wake?:Pick<KwsService,'detect'|'reset'>;
  onCommand?:(wake:boolean,reply:boolean)=>void;
  changed:()=>void;
  trace?:(stage:string)=>void;
  reference?:(samples:Int16Array)=>boolean;
};

// A number identifies the entire utterance, from synthesis through the final output frame.
export class ReportPlayer {
  private serial=0;
  private current?:{
    id:number;
    renderId:number;
    resolve:(state:Outcome)=>void;
    timer:ReturnType<typeof setTimeout>;
    sent:boolean;
    hasSentAny:boolean;
    abort:AbortController;
    queue:string[];
    queueIndex:number;
    splitDepth:number;
    voice?:(signal:AbortSignal)=>Promise<Buffer>;
    onFirstAudioSent?:()=>void;
  };
  // 已请求中止、还在等播放线程回执的那一次播报。话轮立刻放行，回执只认当前片段编号。
  private pendingStop?:{id:number;renderId:number;notify:boolean;resolve:(s:Outcome)=>void;timer:ReturnType<typeof setTimeout>};
  private tail=0;
  private commandTail=0;
  private elapsed=0;
  private voiced=0;
  private lastSpeech=0;
  private shortAt=0;
  readonly events:{id:number;stage:string;at:number}[]=[];
  private commands?:CommandWindow;
  private input?:OwnerInput;
  private focus?:FocusInput;
  private focusSession=false;
  private wakeDelay=0;
  private replyUntil=0;
  private replyGeneration=0;
  // Positive report IDs and negative streaming reply IDs never overlap.
  get playbackId(){return this.current?.id ?? (this.replying?this.replyGeneration:null)}
  constructor(private hooks:Hooks) {
    if(hooks.owner){
      this.commands=new CommandWindow(hooks.owner,hooks.trace);
      this.input=new OwnerInput(hooks.owner,hooks.trace,hooks.hangupHint);
      if(hooks.split)this.focus=new FocusInput(hooks.split,hooks.owner,hooks.trace);
    }
  }
  trace(stage:string){this.hooks.trace?.(stage)}
  primeWake(frames:string[]){
    this.focusSession=!!this.focus?.start(frames);
    this.input?.focusWindow(this.focusSession);
    this.input?.primeWake(this.focusSession?[]:frames);
  }
  get focusActive(){return this.focusSession}
  get collecting(){return !!(this.input?.collecting||this.focus?.collecting)}
  get ownerMode(){return !!this.commands}
  get replying(){return Date.now()<this.replyUntil}
  // The server can signal response_done with audio still in the worklet.
  replyAudio(ms:number){
    if(!this.commands||this.protected)return;
    if(!this.replying){this.prepare();this.replyGeneration--}
    this.replyUntil=Math.max(Date.now()+80,this.replyUntil)+ms;
  }
  resetSession(keepLead=false){
    this.hooks.hangupHint?.reset();
    this.replyUntil=0;
    this.commands?.reset();
    this.focus?.reset();this.focusSession=false;
    if(!keepLead){this.input?.focusWindow(false);this.input?.reset()}
    this.wakeDelay=0;
  }
  private prepare(){
    const focus=this.focusSession;
    this.resetSession();
    this.focusSession=focus;
    this.input?.focusWindow(focus);
    this.hooks.detector.reset();
    this.hooks.short.reset();
    this.hooks.wake?.reset();
    this.elapsed=this.lastSpeech=this.voiced=this.shortAt=0;
    const lead=new Int16Array(7040);
    this.hooks.detector.detect(lead);
    this.hooks.short.detect(lead);
    this.hooks.wake?.detect(lead);
  }
  private handleCommand(samples:Int16Array){
    const w=this.commands!;
    w.push(samples);
    const hit=w.detect(this.hooks.detector,samples,'phrase');
    const short=w.detect(this.hooks.short,samples,'stop');
    if(hit.includes('暂停视频')){this.hooks.pauseVideo?.();this.wakeDelay=0;return}
    const stop=/灵犀停|停一下|别说了|停止播报/.test(hit)||!!short;
    if(!stop){
      if(!this.wakeDelay&&this.hooks.wake&&w.detect(this.hooks.wake,samples,'wake'))this.wakeDelay=1280;
      if(!this.wakeDelay)return;
      this.wakeDelay-=samples.length/16;
      if(this.wakeDelay>0)return;
    }
    const reply=this.replying;
    const restore=this.focusSession;
    this.resetSession();
    this.focusSession=restore;
    this.input?.focusWindow(restore);
    if(reply){
      this.tail=Date.now()+240;
      this.hooks.clear();
    }else this.stop({notify:stop});
    this.commandTail=Date.now()+220;
    this.hooks.onCommand?.(!stop,reply);
  }
  get active(){return !!this.current}
  get protected(){return this.active || Date.now()<this.tail}
  private event(id:number,stage:string) {
    this.trace('report-'+stage);
    this.events.push({id,stage,at:Date.now()});
    if(this.events.length>48)this.events.shift();
  }
  private lead:string[]=[];
  private speechMs=0;
  private streaming=false;
  get blocked(){return this.replying||this.protected&&!this.streaming}
  private resetInput(){
    this.lead=[];this.speechMs=0;this.streaming=false;
  }
  // Only a new near-end voice with server VAD (or push-to-talk) may take the floor.
  takeFloor(){
    this.stop({notify:false});
    this.tail=this.commandTail=0;
    this.resetSession();
    this.resetInput();
  }
  play(text:string, voice?:(signal:AbortSignal)=>Promise<Buffer>, onFirstAudioSent?:()=>void) {
    if(this.current)return Promise.resolve<Outcome>('interrupted');
    const queue = voice ? [text] : prepareLocalSpeechSegments(text);
    if (!queue.length) return Promise.resolve<Outcome>('unavailable');
    const id=++this.serial;
    const abort=new AbortController();
    this.resetInput();
    this.prepare();
    return new Promise<Outcome>(resolve=>{
      const timer=setTimeout(()=>this.finish(id,'unavailable'),15000);
      this.current={id,renderId:id,resolve,timer,sent:false,hasSentAny:false,abort,queue,queueIndex:0,splitDepth:0,voice,onFirstAudioSent};
      this.event(id,'queued');
      this.hooks.changed();
      this.runSegment(id);
    });
  }
  private runSegment(id:number) {
    const c=this.current;
    if(!c||c.id!==id||c.abort.signal.aborted)return;
    const segText=c.queue[c.queueIndex]??'';
    if(!segText){this.finish(id,'unavailable');return}
    clearTimeout(c.timer);
    const timeoutMs=Math.max(100, this.hooks.synthTimeoutMs ?? (c.voice ? 8500 : getSynthTimeoutMs(segText)));
    c.timer=setTimeout(()=>this.finish(id,'unavailable'),timeoutMs);
    const maxBytes=this.hooks.maxSegmentPcmBytes ?? MAX_LOCAL_SEGMENT_PCM_BYTES;
    void Promise.resolve()
      .then(()=>{
        c.abort.signal.throwIfAborted();
        return c.voice?c.voice(c.abort.signal):this.hooks.synth(segText,c.abort.signal);
      })
      .then(pcm=>{
        const cur=this.current;
        if(!cur||id!==cur.id||cur.abort.signal.aborted)return;
        if(!pcm.length||pcm.length%2!==0)throw Error('invalid report');
        if(pcm.length>maxBytes){
          if(!cur.voice&&cur.splitDepth<3){
            const pair=splitSegmentInHalf(segText);
            if(pair){
              cur.queue.splice(cur.queueIndex,1,pair[0],pair[1]);
              cur.splitDepth+=1;
              this.runSegment(id);
              return;
            }
          }
          throw Error('invalid report');
        }
        clearTimeout(cur.timer);
        cur.timer=setTimeout(()=>this.finish(id,'interrupted'),Math.ceil(pcm.length/48)+4500);
        const chunks:string[]=[];
        for(let i=0;i<pcm.length;i+=96000)chunks.push(pcm.subarray(i,i+96000).toString('base64'));
        cur.renderId=cur.queueIndex===0?id:++this.serial;
        cur.sent=true;
        const isFirst=cur.queueIndex===0;
        cur.hasSentAny=true;
        this.event(id,isFirst?'sent':'segment-sent');
        if(isFirst&&cur.onFirstAudioSent){
          const notify=cur.onFirstAudioSent;
          cur.onFirstAudioSent=undefined;
          try{notify()}catch{}
        }
        this.hooks.render(cur.renderId,chunks);
      })
      .catch(()=>this.finish(id,'unavailable'));
  }
  acknowledge(id:number,stage:'started'|'played'|'interrupted'|'stopped'|'idle') {
    // 中止请求的回执只结算被请求的那一次片段，绝不因迟到消息动到下一轮。
    const pending=this.pendingStop;
    if(pending&&pending.renderId===id){
      if(stage==='stopped')this.settleStop(pending.id,'stopped');
      else if(stage==='played'||stage==='interrupted')this.settleStop(pending.id,stage);
      else if(stage==='idle')this.settleStop(pending.id,'cancelled');
      return;
    }
    const c=this.current;
    if(!c?.sent||c.renderId!==id)return;
    if(stage==='started')this.event(c.id,stage);
    else if(stage==='interrupted')this.finish(c.id,'interrupted');
    else if(stage==='played'){
      if(c.queueIndex+1<c.queue.length){
        clearTimeout(c.timer);
        c.sent=false;
        c.queueIndex+=1;
        c.splitDepth=0;
        this.event(c.id,'segment-played');
        this.runSegment(c.id);
      }else this.finish(c.id,'played');
    }
  }
  /**
   * 请求中止。只有播放线程按同一编号回报还有未播内容并已清掉，才记 stopped；
   * 没送出音频的直接取消，没回执的如实算 unconfirmed。
   */
  stop(options:{notify?:boolean} = {}):StopState {
    const c=this.current;
    if(!c)return 'idle';
    if(!c.sent&&!c.hasSentAny){
      this.finish(c.id,'cancelled');
      return 'notStarted';
    }
    if(!c.sent&&c.hasSentAny){
      // 已播完前一段、正在合成下一段时叫停：立即取消后续合成，无需等播放线程回执。
      const id=c.id;
      clearTimeout(c.timer);
      this.current=undefined;
      c.abort.abort();
      this.tail=Date.now()+220;
      this.event(id,'stopped');
      this.hooks.clear();
      c.resolve('stopped');
      if(options.notify)this.hooks.onStop?.(id,'stopped');
      this.hooks.changed();
      return 'requested';
    }
    const id=c.id;
    const renderId=c.renderId;
    clearTimeout(c.timer);
    this.current=undefined;
    c.abort.abort();
    this.tail=Date.now()+220;
    this.event(id,'stop-requested');
    // 上一次中止还没回执就被新的请求顶掉：旧的那次按未确认收尾。
    if(this.pendingStop)this.settleStop(this.pendingStop.id,'unconfirmed');
    // The caller must observe the same result as the output thread.
    this.pendingStop={
      id,renderId,resolve:c.resolve,notify:options.notify===true,
      timer:setTimeout(()=>this.settleStop(id,'unconfirmed'),700),
    };
    this.hooks.clear(renderId);
    this.hooks.changed();
    return 'requested';
  }
  private settleStop(id:number,stage:Outcome){
    const pending=this.pendingStop;
    if(!pending||pending.id!==id)return;
    clearTimeout(pending.timer);
    this.pendingStop=undefined;
    this.event(id,stage);
    pending.resolve(stage);
    if(pending.notify)this.hooks.onStop?.(id,stage);
  }
  /** 正在等回执的那次播报编号；没有则 undefined。 */
  get awaitingStop(){return this.pendingStop?.id}
  private finish(id:number,stage:Outcome) {
    const c=this.current;
    if(!c||c.id!==id)return;
    clearTimeout(c.timer);
    this.current=undefined;
    const restore=this.focusSession;
    this.resetSession(stage==='played');
    this.focusSession=restore;
    this.input?.focusWindow(restore);
    c.abort.abort();
    this.tail=Date.now()+220;
    this.event(id,stage);
    if(stage!=='played')this.hooks.clear();
    c.resolve(stage);
    this.hooks.changed();
  }
  private ownerSpeech(samples:Int16Array,frame:string,forward:(frame:string)=>void){
    if(this.focusSession&&this.focus){
      if(!this.focus.active)this.focusSession=this.focus.start([]);
      if(this.focus.push(samples,q=>this.routeSpeech(q,Buffer.from(q.buffer,q.byteOffset,q.byteLength).toString('base64'),forward)))return;
    }
    this.routeSpeech(samples,frame,forward);
  }
  private routeSpeech(samples:Int16Array,frame:string,forward:(frame:string)=>void){
    const input=this.input!;
    if(!this.protected&&!this.replying){input.consume(samples,frame,forward);return}
    // A verified new utterance can take the floor before synthesis finishes,
    // during an ordinary chat reply, or in its tail. Keep the verified lead.
    const lead:string[]=[];
    if(!input.consume(samples,frame,x=>lead.push(x),!!this.current?.sent))return;
    const reply=this.replying;
    this.input=undefined;
    try{
      this.stop({notify:false});
      this.tail=this.replyUntil=0;
      if(reply)this.hooks.clear();
      this.commands?.reset();
      this.wakeDelay=0;
      this.hooks.onCommand?.(false,reply);
    }finally{this.input=input}
    this.trace('owner-followup');
    for(const item of lead)forward(item);
  }
  // Keep the first syllable in memory. Idle wake capture stays local. A clean
  // reference match contributes silence, not programme dialogue, to the live call.
  consume(chunk:string,forward?:(frame:string)=>void,manual=false) {
    if(!this.protected&&!this.replying){
      if(forward&&this.speechMs>0)for(const first of this.lead)forward(first);
      if(this.lead.length||this.streaming)this.resetInput();
      if(!forward||(!this.input&&!this.hooks.reference))return false;
    }
    if(!chunk||chunk.length>4096)return true;
    const b=Buffer.from(chunk,'base64');
    if(!b.length||b.length%2)return true;
    const samples=new Int16Array(b.buffer,b.byteOffset,b.length/2);
    const echoed=this.hooks.reference?.(samples);
    if(echoed){samples.fill(0);this.trace('echo-excluded')}
    if(this.input){
      if(this.active||this.replying){
        this.handleCommand(samples);
        if(!this.active&&!this.replying)return true;
        // Explicit wake/stop takes priority over a longer spoken follow-up.
        if(this.wakeDelay)return true;
      }
      if(forward&&Date.now()>=this.commandTail){
        if(manual&&!this.protected&&!this.replying)forward(b.toString('base64'));
        else this.ownerSpeech(samples,b.toString('base64'),forward);
      }
      return true;
    }
    let e=0;
    for(const v of samples)e+=v*v;
    const ms=samples.length/16;
    const voice=Math.sqrt(e/samples.length)>210;
    if(forward){
      const frame=b.toString('base64');
      if(!this.protected){forward(frame);return true}
      if(this.streaming)forward(frame);
      else{
        this.lead.push(frame);
        if(this.lead.length>14)this.lead.shift();
        this.speechMs=voice?this.speechMs+ms:Math.max(0,this.speechMs-ms);
        if(this.speechMs>=60){
          this.streaming=true;
          for(const first of this.lead)forward(first);
          this.lead=[];
        }
      }
    }
    if(!this.active)return true;
    this.elapsed+=ms;
    if(voice){
      if(this.elapsed-this.lastSpeech>320)this.voiced=0;
      this.lastSpeech=this.elapsed;
      this.voiced+=ms;
    }
    const hit=this.hooks.detector.detect(samples);
    const bare=this.hooks.short.detect(samples);
    const quiet=this.elapsed-this.lastSpeech;
    const near=this.lastSpeech>0&&quiet<750;
    if(hit){
      this.hooks.detector.reset();
      this.shortAt=0;
      if(near&&hit.includes('暂停视频'))this.hooks.pauseVideo?.();
      else if(near&&/灵犀停|停一下|别说了/.test(hit))this.stop({notify:true});
    }else if(bare){
      this.hooks.short.reset();
      if(near&&this.voiced>=80&&this.voiced<=420)this.shortAt=this.elapsed;
    }
    if(this.shortAt){
      if(this.elapsed-this.shortAt>320||this.voiced>420||!near)this.shortAt=0;
      else if(quiet>=155)this.stop({notify:true});
    }
    return true;
  }
}
