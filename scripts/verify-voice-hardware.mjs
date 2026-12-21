// Offline acceptance of the human run. Never open the microphone or a network connection here.
import fs from 'node:fs';
import assert from 'node:assert/strict';
import {createHash} from 'node:crypto';
import {createRequire} from 'node:module';
import path from 'node:path';
const require=createRequire(import.meta.url);
export function verify(log){
  const one=(name,i=0)=>{const r=log.filter(x=>x.event===name)[i];assert.ok(r,name);return r};
  assert.equal(log[0].mode,'--human');assert.equal(one('connected').ptt,false);
  assert.ok(one('mic ready').packets>=35);
  const summary=one('summary');
  assert.ok(summary.physical&&summary.micSends>0);
  assert.deepEqual([summary.links,summary.asrs,summary.unknown,summary.extra,summary.ordinaryBytes,summary.sapi,summary.played,summary.verified],[1,2,0,0,0,0,2,2]);
  assert.equal(summary.tools.filter(x=>x==='browser_type').length,1);
  let end=0;
  const elapsed=[];
  for(let i=0;i<2;i++){
    const cmd=one('command',i),asr=one('ASR',i),mic=one('human mic',i),result=one('computer result',i),spoken=one('voice transcript',i),render=one('renderer audio',i);
    const ack=log.filter(x=>x.event==='report'&&x.id===i+1);
    assert.deepEqual(ack.map(x=>x.stage),['queued','sent','started','played']);
    assert.ok(mic.frames>0&&mic.peak>0&&cmd.source==='human mic');
    assert.ok(asr.allowed&&/百度/.test(asr.text)&&asr.command===i+1);
    assert.match(asr.text,i===0?/打开/:/输入/);
    const match=log.find(x=>x.event==='browser'&&x.step===i+1&&x.baidu&&x.input===Boolean(i));
    assert.ok(match&&match.ms>=asr.ms&&match.ms<=result.ms);
    const request=one('request readback',i);
    assert.ok(request.desktop&&request.matches&&spoken.exact&&result.message===spoken.text);
    assert.ok(render.rms>0&&render.msAudio>0);
    const times=[end,cmd.ms,asr.ms,result.ms,ack[0].ms,request.ms,spoken.ms,render.ms,ack[2].ms,ack[3].ms];
    assert.ok(times.every((v,j)=>j===0||v>=times[j-1]));
    end=ack[3].ms;
    elapsed.push({recognitionToResultMs:result.ms-asr.ms,resultToVoiceMs:ack[2].ms-result.ms,playbackMs:end-ack[2].ms});
  }
  assert.equal(log.at(-1).event,'passed');
  return elapsed;
}
if(process.argv[1]&&path.basename(process.argv[1])==='verify-voice-hardware.mjs'){
 const log=JSON.parse(fs.readFileSync(process.argv[2]||'docs/reports/T53/human.json','utf8'));
 const data=verify(log);
 const pkg='release/'+log[0].version+'/win-unpacked/resources/app.asar';
 if(fs.existsSync(pkg)){
   const main=require('@electron/asar').extractFile(pkg,path.normalize('dist/main/index.cjs'));
   assert.equal(createHash('sha256').update(main).digest('hex'),log[0].bundle);
 }
 for(const change of [r=>r.find(x=>x.event==='ASR').allowed=false,r=>r.find(x=>x.event==='report'&&x.stage==='played').stage='sent',r=>r.find(x=>x.input).input=false,r=>r.find(x=>x.event==='summary').sapi=1,r=>r.find(x=>x.event==='voice transcript').text='已完成',r=>r[0].mode='--digital']){
   const sample=structuredClone(log);change(sample);assert.throws(()=>verify(sample));
 }
 console.log('PASS',JSON.stringify(data),'6 counterexamples rejected');
}
