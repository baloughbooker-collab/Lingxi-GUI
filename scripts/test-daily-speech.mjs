import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
const src=process.cwd();
const lib={exports:{}};
const names=['electron/main/voice/report-player','electron/main/voice/local-receipt','electron/main/orchestrator','electron/main/wakeword/kws-service','electron/main/media/player','electron/main/media/drama','electron/main/board/desk','src/renderer/audio/playback-worklet','electron/main/voice/qwen-omni'];
const code=buildSync({stdin:{resolveDir:src,contents:names.map(s=>"export * from './"+s+"'").join(';')},external:['playwright-core','sherpa-onnx-node','ws'],bundle:true,platform:'node',format:'cjs',write:false}).outputFiles[0].text;
new Function('module','exports','require',code)(lib,lib.exports,createRequire(import.meta.url));
const {ReportPlayer,PageReference,KwsService}=lib.exports;

import {execFileSync} from 'node:child_process';
const modelDir=path.resolve('resources/models/sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20');
const detector=new KwsService({modelDir,stopWords:'phrases'});
const short=new KwsService({modelDir,stopWords:'short'});
assert.ok(detector.ready&&short.ready,detector.lastError+short.lastError);
const stop=['停','停一下','灵犀停','别说了'];
const dialogue=['皇上请听臣解释','你究竟在说什么','大胆','我不想再见到你','走吧','你先出去','听说你回来了','等等我','开门','慢着','这是谁','你可以走了','退下','参见陛下','听见没有','停止任务','暂停视频','他把马车停在门外','姑娘请留步','你别过来','听我的','请你停下来','停下，你别跑','我会等你','好了','啊','快走','明天再说','朕知道了','咳咳'];
const cases=[...[-1,0,1,2,3].flatMap(speed=>stop.map(text=>({text,speed,target:true}))),...dialogue.map((text,i)=>({text,speed:i%3,target:false})),...stop.map(text=>({text,speed:1,target:false,echo:true}))];
const input=Buffer.from(JSON.stringify(cases)).toString('base64');
const ps=String.raw`
Add-Type -AssemblyName System.Speech
$s=New-Object System.Speech.Synthesis.SpeechSynthesizer
$s.SelectVoice(($s.GetInstalledVoices()|Where-Object {$_.Enabled -and $_.VoiceInfo.Culture.Name -eq "zh-CN"}|Select-Object -First 1).VoiceInfo.Name)
$fmt=New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000,[System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,[System.Speech.AudioFormat.AudioChannel]::Mono)
foreach($row in ([Text.Encoding]::UTF8.GetString([Convert]::FromBase64String([Console]::ReadLine()))|ConvertFrom-Json)){
 $m=New-Object IO.MemoryStream
 $s.SetOutputToAudioStream($m,$fmt)
 $s.Rate=$row.speed
 $s.Speak($row.text)
 [Console]::Out.WriteLine([Convert]::ToBase64String($m.ToArray()))
 $m.Dispose()
}
$s.Dispose()
`;
const data=execFileSync('powershell.exe',['-NoProfile','-NonInteractive','-Command',ps],{windowsHide:true,input:input+'\n',encoding:'utf8',maxBuffer:10000000}).trim().split(/\r?\n/);
assert.equal(data.length,cases.length);
const log=[];
for(let i=0;i<cases.length;i++){
  const row=cases[i];
  const b=Buffer.from(data[i],'base64'),raw=new Int16Array(b.buffer,b.byteOffset,b.length/2);
  const pcm=new Int16Array(raw.length+23040);
  pcm.set(raw,3200+(i%5)*640);
  let paused=0,clears=0,end=0,cut=0;
  const echo=new PageReference();
  const player=new ReportPlayer({detector,short,reference:s=>echo.reduce(s),pauseVideo:()=>paused++,render(){},clear(){clears++},synth:async()=>Buffer.alloc(48000),changed(){}});
  const result=player.play('测试');
  await new Promise(r=>setImmediate(r));
  for(let j=0;j+320<=pcm.length;j+=320){
    const s=pcm.subarray(j,j+320);
    const rms=Math.sqrt(s.reduce((a,x)=>a+x*x,0)/320);
    if(rms>210)end=(j+320)/16;
    if(row.echo){
      // Independent 512-sample loopback blocks arrive ahead of the delayed microphone.
      if(j===0)for(let k=0;k<2048;k+=512)echo.push(pcm.slice(k,k+512));
      for(let k=Math.ceil((j+2048)/512)*512;k<j+2368;k+=512)if(k+512<=pcm.length)echo.push(pcm.slice(k,k+512));
    }
    if(player.active){
      player.consume(Buffer.from(s.buffer,s.byteOffset,s.byteLength).toString('base64'));
      if(!player.active)cut=(j+320)/16;
    }
  }
  echo.clear();
  player.acknowledge(1,'played');
  const outcome=await result;
  log.push({...row,paused,clears,outcome,latency:cut?cut-end:null,pass:(outcome==='stopped')===row.target&&(!row.target||cut>=end-80)&&(!paused||row.text==='暂停视频')});
}
const misses=log.filter(x=>!x.pass),delays=log.filter(x=>x.target&&x.latency!==null).map(x=>x.latency).sort((a,b)=>a-b);
console.log(JSON.stringify({cases:log.length,misses,p95:delays[Math.ceil(delays.length*.95)-1],short:log.filter(x=>x.target&&x.text==='停'&&x.pass).length,pauses:log.filter(x=>x.paused).length}));
if(process.argv.includes('--details'))console.log(JSON.stringify(log));
if(misses.length)process.exitCode=1;
