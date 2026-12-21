import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';

const src = buildSync({
  stdin: { contents: [
    "export * from './electron/main/board/voice-review'",
    "export * from './electron/main/board/review-time'",
    "export * from './electron/main/orchestrator'",
    "export * from './electron/main/voice/qwen-omni'",
  ].join('\n'), resolveDir: process.cwd() },
  bundle: true, platform: 'node', format: 'cjs', write: false, external: ['ws'],
}).outputFiles[0].text;
const mod = { exports: {} };
new Function('module', 'exports', 'require', src)(mod, mod.exports, createRequire(import.meta.url));
const { VoiceReview, reviewTime, LingxiOrchestrator } = mod.exports;
const payload = mod.exports.buildQwenSessionUpdatePayload({ voice:'Tina', tools:[], vadMode:'semantic_vad' });
assert.equal(payload.session.input_audio_transcription.model, 'qwen3-asr-flash-realtime');

const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-review-'));
const file = path.join(dir, 'board-reminders.json');
const rows = () => fs.existsSync(file) ? JSON.parse(fs.readFileSync(file, 'utf8')) : [];
const local = (h, m = 0, days = 0) => new Date(2026, 11, 13 + days, h, m, 0).getTime();
let now = local(10);
const shown = [], alerts = [], notes = [];
let visible = false;
const hooks = {
  now: () => now, visible: () => visible,
  hide() { visible = false; },
  show(id) { shown.push(id); visible = true; return id !== 'deleted'; },
  notify(id) { alerts.push(id); },
  note(msg) { notes.push(msg); },
};
let review = new VoiceReview(dir, hooks);
const say = text => {
  const result = review.handle(text);
  assert(result?.ok, text + ' => ' + JSON.stringify(result));
  return result.message;
};
try {
  const router = new VoiceReview(dir,{...hooks,present:(id,mode)=>({ok:id==='coffee',message:mode})});
  router.focus('coffee');
  for (const query of ['我想看看','让我看一下','看看效果','看成品','打开试用版','打开商城首页','我想看下','看成果']) {
    assert.deepEqual(router.handle(query),{ok:true,message:'preview'},query);
  }
  assert.equal(router.handle('我想看看完整报告').message,'report');
  assert.equal(router.handle('打开看板').message,'board');
  assert.equal(router.handle('帮我设计一个打开看板的按钮'),null);
  assert.equal(router.handle('我不想看报告'),null);
  router.dispose();
  for (const [s, t] of [
    ['半小时后', local(10, 30)], ['半个小时后', local(10,30)], ['一个半小时后', local(11,30)],
    ['二十五分钟后', local(10,25)], ['一刻钟后', local(10,15)], ['下午三点半', local(15,30)],
    ['今晚八点',local(20)], ['明天上午九点一刻', local(9,15,1)], ['明早8点05分',local(8,5,1)],
    ['明早八九点钟',local(8,0,1)], ['明天15:00', local(15,0,1)], ['后天中午十二点',local(12,0,2)],
  ]) assert.equal(reviewTime(s,now)?.at, t, s);
  for (const s of ['25:00','11:99','三点','零分钟后','上午八点','下午五点到四点','晚上','下午三点到四点到五点']) {
    assert.equal(reviewTime(s,now),null,s);
  }
  assert.equal(review.handle('我在忙'),null);
  say('灵犀，我想看看。');
  assert(visible);
  for (const s of ['帮我写一个打开看板的按钮','不要提醒我喝水','他说他想看看','我想看看你写的代码','我不想看看板','十五分钟后提醒我开会','我在忙着写代码','如果我说我在忙你就收起来','取消当前任务','不要收起来']) {
    assert.equal(review.handle(s),null,s);
  }
  assert(visible);
  review.focus('coffee');
  say('等我，我现在在忙，在忙，晚点再看，然后收起来收起来。');
  say('我想看看');
  say('等我，我现在在忙，在忙，晚点再看。');
  assert(!visible);
  assert.deepEqual(rows(),[]);
  review.resultArrived('different');
  say('半小时后');
  assert.deepEqual(rows(),[{cardId:'coffee',at:local(10,30)}]);
  say('改成下午三点半');
  assert.deepEqual(rows(),[{cardId:'coffee',at:local(15,30)}]);
  say('取消提醒');
  assert.deepEqual(rows(),[]);
  say('打开看板');
  assert.equal(shown.at(-1),'coffee');
  assert.equal(review.handle('晚点提醒我').ok,false);
  assert.equal(review.handle('三点').ok,false);
  assert(!rows().length);
  say('下午三点到四点之间');
  assert.deepEqual(rows(),[{cardId:'coffee',at:local(15),until:local(16)}]);
  review.focus('books');
  say('先收起来，十分钟后再叫我');
  assert.equal(rows().length,2);
  review.dispose();
  now=local(10,11);
  review=new VoiceReview(dir,hooks);
  review.checkDue();
  assert.deepEqual(alerts,['books']);
  assert(!visible);
  say('我想看看');
  assert.equal(shown.at(-1),'books');
  say('我先不看了');
  now=local(15,30);
  review.checkDue();review.checkDue();
  assert.deepEqual(alerts,['books','coffee']);
  assert(!visible);
  say('现在打开看板');
  assert.equal(shown.at(-1),'coffee');
  say('我在忙，今晚八点到九点之间提醒我看板');
  now=local(21,5);
  review.checkDue();
  assert.deepEqual(alerts,['books','coffee']);
  assert.equal(rows().length,0);
  assert.match(notes.at(-1),/错过/);
  review.focus('deleted');
  assert.match(say('给我看看'),/找不到/);
  review.focus('deferred');
  say('先收起来');
  now+=11*60_000;
  assert.equal(review.handle('半个小时后'), null);
  say('我想看看');
  assert.equal(shown.at(-1),'deferred');
  now+=11*60_000; // 看了十分钟以上仍然指当前打开的卡
  say('我现在有点忙，明天下午三到四点之间告诉我看一下刚才的结果');
  assert.deepEqual(rows(),[{cardId:'deferred',at:local(15,0,1),until:local(16,0,1)}]);
  say('不用再提醒我了');

  // 真正的会话编排，语音提供者仅模拟转录与工具调用。
  const provider = Object.assign(new EventEmitter(), {
    connect: async()=>{}, disconnect:async()=>{},isConnected:()=>true,sendTextPrompt:()=>{},
    submitToolResult: (_id, json) => { provider.result=JSON.parse(json); },
  });
  const voice = new LingxiOrchestrator({
    createProvider:()=>provider, loadConfig:()=>({projects:[],dashscopeApiKey:'mock',silenceTimeoutSec:0}),
    memory:{buildGreetingSystemPrompt:()=>'',appendSessionSummary:()=>{}}, onChange:()=>{},send:()=>{},
    onReviewSpeech:text=>review.handle(text),
    onToolCall:()=>assert.fail('看板口令不得触发执行任务'),
  });
  try {
    await voice.startSession();
    provider.emit('speech_started');
    provider.emit('transcript','assistant','打开看板',true);
    provider.emit('transcript','user','打开看板',false);
    assert(!visible);
    provider.emit('transcript','user','打开看板',true);
    assert(visible);
    provider.emit('speech_started');
    provider.emit('transcript','user','先收起来，明天上午九点半提醒我。',true);
    assert(!visible);
    provider.emit('tool_call','1','board_review',{text:'下周再看'});
    assert.match(provider.result.message,/09:30/);
    provider.emit('tool_call','2','board_review',{});
    provider.emit('tool_call','3','cancel_task',{});
    assert.equal(provider.result.ok,false);
    assert.equal(rows().length,1);
    assert.equal(rows()[0].at,local(9,30,1));
    provider.emit('speech_started');
    provider.emit('tool_call','4','cancel_task',{});
    provider.emit('response_done');
    provider.emit('transcript','user','取消提醒',true);
    await new Promise(resolve => setImmediate(resolve));
    assert.deepEqual(rows(),[]);
    assert.equal(provider.result.ok,false);
    assert.match(provider.result.review.message,/提醒已取消/);
    provider.emit('speech_started');
    provider.emit('tool_call','5','board_review',{});
    provider.emit('transcript','user','我想看看',true);
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(provider.result.ok,true);
    assert(visible);
    say('收起来');
    voice.setVoiceInputMode('cue');
    provider.emit('transcript','user','打开看板',true);
    assert(!visible);
    provider.emit('transcript','user','说完了',true);
    assert(visible);
  } finally { await voice.dispose(); }
  review.dispose();
  // Nobody should hear speculative progress or a reply that finishes after a barge-in.
  const localProvider = Object.assign(new EventEmitter(), {
    connect:async()=>{}, disconnect:async()=>{}, isConnected:()=>true,
    sendTextPrompt:()=>assert.fail('回执不应进入自由生成'),
    submitToolResult:(_id,_data,speak)=>assert.equal(speak,false),
  });
  const played = [], spoken = [];
  const tick = () => new Promise(resolve => setImmediate(resolve));
  let finish, requests = 0;
  const exact = new LingxiOrchestrator({
    createProvider:()=>localProvider, loadConfig:()=>({projects:[],dashscopeApiKey:'mock',silenceTimeoutSec:0}),
    memory:{buildGreetingSystemPrompt:()=>'', appendSessionSummary:()=>{}}, onChange:()=>{},
    send:(channel,data)=>{if(channel==='lingxi:audio-delta') played.push(Buffer.from(data,'base64').toString());},
    onReviewSpeech:t=>t==='我想看看'?{ok:true,message:'已经验收通过。'}:null,
    readReceipt:text=>{
      spoken.push(text);
      return new Promise(resolve=>{finish=()=>resolve(Buffer.from(text))});
    },
    onToolCall:(_id,name,_args,respond)=>{requests++;respond(JSON.stringify({ok:false,message:'请你选择主脑。'}))},
  });
  try {
    await exact.startSession();
    exact.announce('任务完成。');
    finish();await tick();
    assert.deepEqual(played,['任务完成。']);
    const emit = localProvider.emit.bind(localProvider);
    emit('speech_started');
    // CO-016: a real board command must still speak once when the cloud tool arrives first.
    emit('tool_call','early-board','board_review',{});
    emit('audio_delta',Buffer.from('未听清原话前的猜测'));
    emit('transcript','assistant','已开始',true);
    assert.equal(played.length,1);
    emit('transcript','user','我想看看',true);
    emit('response_done');
    emit('audio_delta',Buffer.from('仍在执行'));
    emit('transcript','assistant','还没完成',true);
    emit('tool_call','1','assign_coding_task',{});
    finish();await tick();
    assert.equal(requests,0);
    assert.deepEqual(played,['任务完成。','已经验收通过。']);
    assert.deepEqual(exact.getTranscripts().filter(t=>t.role==='assistant').map(t=>t.text),['已经验收通过。']);
    emit('speech_started');
    emit('transcript','user','我想看看',true);
    emit('speech_started');
    finish();await tick();
    assert.equal(played.length,2);
    emit('audio_delta',Buffer.from('你好'));
    emit('transcript','user','早上好',true);
    emit('transcript','assistant','你好',true);
    emit('response_done');
    assert.deepEqual(played,['任务完成。','已经验收通过。','你好']);
    emit('speech_started');
    emit('transcript','user','调整首页',true);
    emit('tool_call','2','assign_coding_task',{});
    emit('audio_delta',Buffer.from('我已经派出去了'));
    finish();await tick();
    assert.equal(requests,1);
    assert.equal(played.at(-1),'请你选择主脑。');
    assert.equal(spoken.length,4);
    exact.announce('新进度。');
    exact.clearAnnouncements();
    assert.equal(exact.announceQueue.length,0);
  } finally {await exact.dispose();}
  const realAlerts = [];
  fs.writeFileSync(file, JSON.stringify([{cardId:'coffee',at:Date.now()+55}]));
  review = new VoiceReview(dir,{...hooks,now:Date.now,notify:id=>realAlerts.push(id)});
  await new Promise(resolve=>setTimeout(resolve,150));
  review.checkDue();
  assert.deepEqual(realAlerts,['coffee']);
  assert.deepEqual(rows(),[]);
  review.dispose();
  fs.writeFileSync(file,JSON.stringify(['coffee','other'].map(cardId=>({cardId,at:now+60000}))));
  review=new VoiceReview(dir,hooks);
  review.retire(['coffee']);
  review.dispose();
  assert.deepEqual(rows().map(r=>r.cardId),['other']);
  review=new VoiceReview(dir,hooks);
  const before=alerts.length;
  now+=61000;
  review.checkDue();
  assert.deepEqual(alerts.slice(before),['other']);
  review.dispose();
  fs.writeFileSync(file,'corrupt');
  review = new VoiceReview(dir,hooks);
  assert.equal(review.handle('五分钟后提醒我看看板').ok,false);
  assert.equal(fs.readFileSync(file,'utf8'),'corrupt');
  console.log('PASS board voice, local times, ambiguity, restore, per-card reminders, snooze, cancel, expiry and voice tools');
} finally {
  review.dispose();
  fs.rmSync(dir, {recursive:true,force:true});
}
