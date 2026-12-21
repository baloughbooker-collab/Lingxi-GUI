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
const {Drama,Player}=lib.exports;
if(!process.argv.includes('--visible'))throw Error('Use --visible for an isolated Edge window');
const log=[],messages=[],opened=[];
const player=new Player(path.resolve(process.argv.find(x=>x.startsWith('--reach=')).slice(8)),e=>{
  const row=e.results?{via:e.via,count:e.count,ms:e.ms}:e;
  log.push(row);
  if(!row.sample)console.log(JSON.stringify(row).slice(0,180));
});
let pending;
const drama=new Drama({
  find:(...args)=>player.find(...args),control:pause=>player.control(pause),
  open:(c,s,chosen)=>{opened.push(c.title);return player.open(c,s,chosen)},
  douyin:(...args)=>player.douyin(...args)
},(text,spoken)=>{messages.push({text,spoken});console.log(text);pending?.(text)});
async function command(text){
  let timer;
  try{
    return await new Promise((resolve,reject)=>{
      pending=resolve;
      timer=setTimeout(()=>reject(Error('未收到回执')),52000);
      assert.ok(drama.handle(text)?.ok);
    });
  }finally{clearTimeout(timer);pending=null}
}
try{
  await command('我想，你打开浏览器刷一下抖音。');
  await command('你能帮我去查一下短剧吗？');
  const first=drama.candidates[0]?.title;
  assert.ok(first,'没有真实候选');
  if(drama.candidates.length>1){
    assert.match(drama.handle('看。').message,/第一部/);
    assert.match(drama.handle('查短剧啊，我要看啊。').message,/第一部/);
    await command('第一步。');
  }else await command('看。');
  assert.deepEqual(opened,[first]);
  assert.ok(log.some(r=>r.sample?.t>0));
  assert.match(messages.at(-1).text,/连续播放十秒|画面在播放/);
  console.log('同一列表第一部真实打开并确认画面');
}finally{
  drama.dispose();
  await player.close().catch(()=>{});
  const out=process.argv.find(x=>x.startsWith('--out='))?.slice(6);
  if(out)fs.writeFileSync(out,JSON.stringify({messages,opened,log},null,2),{flag:'wx'});
}
