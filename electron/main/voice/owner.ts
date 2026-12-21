import {rms} from './owner-input';
import {CueTracker,makeCue,validCue,type Cue} from './cue-pattern';
import {createHash} from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

const modelName='3dspeaker_speech_eres2net_base_sv_zh-cn_3dspeaker_16k.onnx';
const sha='f1ee61be04000b50392a63442e5dd9feaea7e81dddd494d3647cf1c3d88a1498';
const rate=16000;
type Intent='wake'|'stop'|'phrase'|'speech';
export interface Owner {
  readonly ready:boolean;
  tracker?():CueTracker;
  verify(pcm:Int16Array,intent:Intent):boolean;
}
type Label='voice'|'wake'|'stop'|'longStop';
type Ref={label:Label;embedding:number[]};
type Profile={version:2;model:string;refs:Ref[];cues:Cue[]};
type Extractor={createStream():any;isReady(s:any):boolean;compute(s:any,copy:boolean):Float32Array};

// The profile is bound to the signed-in Windows account. Only the enrollment
// helper can write it. No waveform, file name or feature vector goes to a log.
function crypt(bytes:Buffer,protect:boolean){
  const k=require('koffi') as typeof import('koffi');
  const blob=k.pointer(k.struct(null,{size:'uint32_t',data:'void *'}));
  const fn=k.load('crypt32.dll').func('__stdcall',protect?'CryptProtectData':'CryptUnprotectData',
    'int',[blob,'void *','void *','void *','void *','uint32_t',k.out(blob)]);
  const free=k.load('kernel32.dll').func('void * __stdcall LocalFree(void *)');
  const result={data:null,size:0};
  if(!fn({size:bytes.length,data:bytes},null,null,null,null,1,result)||!result.data)throw Error('profile');
  try{
    const copy=Buffer.alloc(result.size);
    const move=k.load('kernel32.dll').func('void __stdcall RtlMoveMemory(void *, void *, size_t)');
    move(copy,result.data,result.size);
    move(result.data,Buffer.alloc(result.size),result.size);
    return copy;
  }finally{free(result.data)}
}

function loadExtractor(dir:string):Extractor{
  const model=path.join(dir,modelName);
  if(createHash('sha256').update(fs.readFileSync(model)).digest('hex')!==sha)throw Error('model');
  const {SpeakerEmbeddingExtractor}=require('sherpa-onnx-node');
  return new SpeakerEmbeddingExtractor({model,numThreads:2,provider:'cpu',debug:false});
}

// Trim the lead-in and decoder lag, leaving consonants and a little room tone.
function segment(pcm:Int16Array){
  const levels:number[]=[];
  for(let i=0;i<pcm.length;i+=320)levels.push(rms(pcm.subarray(i,i+320)));
  const threshold=Math.max(125,Math.max(...levels)*0.075);
  const a=levels.findIndex(v=>v>=threshold);
  let b=levels.length-1;
  while(b>a&&levels[b]<threshold)b--;
  if(a<0||b-a<5)return;
  return {audio:pcm.subarray(Math.max(0,a-4)*320,(b+5)*320),duration:(b+1-a)*20,
    quiet:(levels.length-b-1)*20};
}
function embedding(ext:Extractor,pcm:Int16Array){
  const stream=ext.createStream();
  stream.acceptWaveform({samples:Float32Array.from(pcm,n=>n/32768),sampleRate:rate});
  stream.inputFinished();
  if(!ext.isReady(stream))throw Error('length');
  const vector=ext.compute(stream,false);
  const norm=Math.hypot(...vector);
  if(vector.length!==512||!(norm>0)||!Number.isFinite(norm))throw Error('embedding');
  return Array.from(vector,n=>n/norm);
}

export function enroll(modelDir:string,folder:string,clips:{label:Label;pcm:Int16Array}[]){
  const ext=loadExtractor(modelDir);
  const refs=clips.map(({label,pcm})=>{
    const part=segment(pcm);
    if(!part)throw Error('录音太短，请重新录入');
    return {label,embedding:embedding(ext,part.audio)};
  });
  const cues=clips.flatMap(({label,pcm})=>label==='wake'||label==='stop'?[makeCue(label,pcm)]:[]);
  const profile:Profile={model:sha,version:2,refs,cues};
  validate(profile);
  const sealed=crypt(Buffer.from(JSON.stringify(profile)),true);
  const check=crypt(sealed,false);
  try{validate(JSON.parse(check.toString()))}finally{check.fill(0)}
  fs.mkdirSync(folder,{recursive:true});
  fs.writeFileSync(path.join(folder,'owner.bin'),sealed,{flag:'wx'});
  fs.writeFileSync(path.join(folder,'owner.required'),'1');
}

function validate(p:Profile){
  if(p.version!==2||!Array.isArray(p.cues)||p.cues.length>8||!p.cues.every(validCue)||p.model!==sha||!Array.isArray(p.refs)||p.refs.length>24)throw Error('profile');
  for(const label of ['voice','wake','stop','longStop']){
    if(p.refs.filter(r=>r.label===label).length<2)throw Error('profile');
  }
  for(const {embedding:x} of p.refs){
    if(!Array.isArray(x)||x.length!==512||!x.every(Number.isFinite)||Math.abs(1-Math.hypot(...x))>0.001)throw Error('profile');
  }
}


export function openOwner(modelDir:string,folder:string,onFault:()=>void):Owner|undefined{
  const file=path.join(folder,'owner.bin');
  let ready=true;
  function fail(){
    if(ready){ready=false;onFault()}
    return false;
  }
  try{
    let entries:string[];
    try{entries=fs.readdirSync(folder)}catch(e){
      if((e as NodeJS.ErrnoException).code==='ENOENT')return;
      throw e;
    }
    if(!entries.includes('owner.bin')&&!entries.includes('owner.required'))return;
    if(fs.statSync(file).size>512*1024)throw Error('profile');
    const decoded=crypt(fs.readFileSync(file),false);
    let profile:Profile;
    try{profile=JSON.parse(decoded.toString());validate(profile)}finally{decoded.fill(0)}
    const ext=loadExtractor(modelDir);
    // Some speakers sound alike on this one word. When the owner's own
    // recordings agree closely, a weak same-word match alone is insufficient.
    // Never reduce the existing floors. A longer voice match is independent.
    const wakes=profile.refs.filter(r=>r.label==='wake').map(r=>r.embedding);
    const similarities:number[]=[];
    for(let i=1;i<wakes.length;i++)for(let j=0;j<i;j++){
      const a=wakes[i],b=wakes[j];
      similarities.push(a.reduce((sum,v,k)=>sum+v*b[k],0));
    }
    similarities.sort((a,b)=>a-b);
    const consistency=similarities[Math.floor(similarities.length/2)]??0;
    // Cap the effect on very consistent references. A weaker keyword hit
    // must also agree with independently enrolled conversational speech.
    const wakeFloor=Math.min(0.56,0.62*consistency);
    return {
      get ready(){return ready},
      tracker:()=>new CueTracker(profile.cues),
      verify(pcm,intent){
        if(!ready||pcm.length>rate*3)return false;
        try{
          const part=segment(pcm);
          if(!part||part.quiet>720)return false;
          const x=embedding(ext,part.audio);
          const max={voice:-1,wake:-1,stop:-1,longStop:-1};
          let best=-1,second=-1;
          for(const {label,embedding:y} of profile.refs){
            let dot=0;
            for(let i=0;i<x.length;i++)dot+=x[i]*y[i];
            max[label]=Math.max(max[label],dot);
            if(dot>best){second=best;best=dot}else if(dot>second)second=dot;
          }
          if(best<0.34||second<0.21)return false;
          if(intent==='speech'||intent==='phrase')return true;
          if(intent==='wake')return (max.wake>=0.36&&(max.wake>=wakeFloor||(max.wake>=0.42&&max.voice>=0.28)))||max.voice>=0.44;
          // A single syllable can occur inside ordinary speech. A brief,
          // isolated stop or a matching longer command is required.
          return (part.duration<=760&&max.stop>=0.37&&max.stop>max.voice-0.08)||
            (max.longStop>=0.48&&max.longStop>max.voice-0.05)||
            (max.stop>=0.44&&max.stop>max.voice);
        }catch{return fail()}
      }
    };
  }catch{fail();return {ready:false,verify:()=>false}}
}
