import {rms} from './owner-input';
import type {Owner} from './owner';
import type {KwsService} from '../wakeword/kws-service';

// A hint may bring the existing silence forward. It can never end a call.
// Evaluate only a previously admitted utterance, then recheck the whole clip.
export class HangupHint {
  private pending=0;
  private expires=0;
  constructor(private probe:Pick<KwsService,'probe'|'tokenAges'|'ready'>,
    private eligible:()=>boolean){}
  reset(){this.pending=this.expires=0}
  inspect(history:Int16Array,owner:Owner){
    this.reset();
    if(!this.eligible()||!owner.ready||!this.probe.ready)return;
    // OwnerInput holds 180 ms of quiet at the 200 ms boundary.
    const n=history.length-180*16;
    if(n<240*16||n>680*16)return;
    const clip=history.subarray(0,n+60*16);
    const hit=this.probe.probe(clip),ages=this.probe.tokenAges;
    if(!/^@?挂断$/u.test(hit)||ages?.length!==4)return;
    const [g,gua,d,duan]=ages.map(age=>(clip.length-age)/16);
    const tail=n/16-duan;
    if(!(g<=140 && gua>=60 && gua<=260 && d>gua && duan>d && tail>=-80 && tail<=300))return;
    if(tail>145){
      // A brief, much quieter sound after the word can extend the VAD
      // boundary. Keep the ENTIRE recording in ASR. Require a distinct
      // quiet gap and a second owner match on the word alone.
      const end=duan*16;
      const word=clip.subarray(0,end);
      const ceiling=rms(word)/3;
      if(tail<180||rms(clip.subarray(end,end+100*16))>155)return;
      for(let i=end;i<n;i+=320){
        if(rms(clip.subarray(i,i+320))>ceiling)return;
      }
      if(!owner.verify(word,'speech'))return;
    }
    if(owner.verify(clip,'speech')){
      this.pending=200;
      this.expires=Date.now()+1200;
    }
  }
  quiet(ms:number){
    if(!this.pending)return false;
    if(Date.now()>this.expires||!this.eligible()||!this.probe.ready){this.reset();return false}
    this.pending=Math.max(0,this.pending-ms);
    return !this.pending;
  }
}
