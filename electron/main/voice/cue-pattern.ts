// A short, local pronunciation template helps when continuous dialogue hides
// the end of a command. It never authorizes an action without a speaker check.
type Pattern=number[][];
export type Cue={word:'wake'|'stop';pattern:Pattern};
const bands=[100,160,220,280,340,400,480,560,680,820,980,1160,1380,1620,1900,2240,2560,2940,3360,3860,4320,4980,5660,6320,7100];
const coef=bands.flatMap(f=>[0.954,1.046].map(scale=>2*Math.cos(2*Math.PI*f*scale/16000)));
const taper=Float32Array.from({length:320},(_,i)=>0.54-0.46*Math.cos(2*Math.PI*i/319));

// Two Goertzel filters per band. Keep quantized relative energies only.
function bandsOf(x:Int16Array){
  const y=new Float32Array(320);
  for(let j=1;j<320;j++)y[j]=(x[j]-0.95*x[j-1])*taper[j];
  const row:number[]=[];
  for(let k=0;k<coef.length;k+=2){
    let energy=0;
    for(let l=k;l<k+2;l++){
      let a=0,b=0;
      for(let j=0;j<320;j++){
        const c=coef[l]*a-b+y[j];
        b=a;a=c;
      }
      energy+=a*a+b*b-coef[l]*a*b;
    }
    row.push(Math.pow(energy+1e4,0.23));
  }
  const avg=row.reduce((a,b)=>a+b)/row.length;
  const centered=row.map(z=>z-avg);
  const norm=Math.hypot(...centered)||1;
  return centered.map(n=>Math.round(100*n/norm));
}

export function makeCue(word:Cue['word'],x:Int16Array):Cue{
  const levels:number[]=[],frames:Pattern=[];
  for(let i=0;i+320<=x.length;i+=320){
    const part=x.subarray(i,i+320);
    let e=0;
    for(const sample of part)e+=sample*sample;
    levels.push(e);frames.push(bandsOf(part));
  }
  const cutoff=Math.max(...levels)*0.135**2;
  let end=levels.length;
  while(end>0&&levels[end-1]<cutoff)end--;
  return {word,pattern:frames.slice(levels.findIndex(e=>e>=cutoff),end)};
}

export function validCue(c:Cue){
  return (c.word==='wake'||c.word==='stop')&&c.pattern.length>=6&&c.pattern.length<=55&&
    c.pattern.every(row=>Array.isArray(row)&&row.length===bands.length&&row.every(x=>Number.isInteger(x)&&Math.abs(x)<=100));
}

// Online dynamic time warping. Two rows per template, independent of uptime.
export class CueTracker {
  private states;
  private cooldown=0;
  matchedFrames=0;
  constructor(cues:Cue[]){
    this.states=cues.map(({word,pattern})=>({word,pattern,prev:new Uint16Array(pattern.length+1),next:new Uint16Array(pattern.length+1),a:new Float32Array(pattern.length+1),b:new Float32Array(pattern.length+1)}));
    this.reset();
  }
  reset(){
    this.matchedFrames=0;
    for(const {a,prev} of this.states){a.fill(-100);a[0]=0;prev.fill(0)}
    this.cooldown=0;
  }
  push(samples:Int16Array,level:number){
    if(samples.length!==320)return;
    const x=level>135?bandsOf(samples):null;
    let detected:Cue['word']|undefined;
    for(const s of this.states){
      const {word,pattern,a,b,prev,next}=s;
      b[0]=0;
      for(let i=0;i<pattern.length;i++){
        const r=pattern[i];
        let dot=0;
        if(x)for(let j=0;j<x.length;j++)dot+=r[j]*x[j];
        const score=dot*0.0001;
        const diag=a[i]+score,left=b[i]+score-0.18,up=a[i+1]-0.18;
        b[i+1]=Math.max(diag,left,up);
        next[i+1]=diag>=left&&diag>=up ? prev[i]+1 : left>=up ? next[i] : prev[i+1]+1;
      }
      s.a=b;s.b=a;s.prev=next;s.next=prev;
      if(b[pattern.length]/pattern.length>=(word==='wake'?0.84:0.855)){detected=word;this.matchedFrames=next[pattern.length]}
    }
    if(this.cooldown>0){this.cooldown--;return}
    if(detected)this.cooldown=12;
    return detected;
  }
}
