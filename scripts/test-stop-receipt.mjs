// T-59：停止播报必须有播放回执。覆盖播完、未开始、真的停下、迟到、重复、无确认、过期编号。
import assert from 'node:assert/strict';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
import { setTimeout as wait } from 'node:timers/promises';

const src = process.cwd();
const lib = { exports: {} };
const names = ['electron/main/voice/report-player', 'src/renderer/audio/playback-worklet'];
const code = buildSync({
  stdin: { resolveDir: src, contents: names.map(s => "export * from './" + s + "'").join(';') },
  external: ['sherpa-onnx-node', 'ws'], bundle: true, platform: 'node', format: 'cjs', write: false,
}).outputFiles[0].text;
new Function('module', 'exports', 'require', code)(lib, lib.exports, createRequire(import.meta.url));
const { ReportPlayer, createPlaybackWorkletUrl } = lib.exports;

const noop = () => {};
const detector = { detect: () => '', reset: noop };
// 每次播报送出的音频只够播 ~1 秒，测试里用 acknowledge 模拟播放线程回执。
const makePlayer = () => {
  const log = { cleared: [], stops: [], sent: [] };
  const player = new ReportPlayer({
    short: detector, detector, changed: noop,
    render: (id) => log.sent.push(id),
    clear: (id) => log.cleared.push(id),
    onStop: (id, state) => log.stops.push([id, state]),
    synth: async () => Buffer.alloc(96000),
  });
  return { player, log };
};
const started = async () => {
  const made = makePlayer();
  const promise = made.player.play('测试播报');
  await wait(5);
  made.player.acknowledge(1, 'started');
  return { ...made, promise };
};

// 1) 已自然播完：迟到的“停”不能报已停止。
{
  const { player, log, promise } = await started();
  player.acknowledge(1, 'played');
  assert.equal(await promise, 'played');
  assert.equal(player.active, false);
  assert.equal(player.stop({ notify: true }), 'idle');
  await wait(760);
  assert.deepEqual(log.stops, []);
}

// 2) 还没送出音频就取消：直接取消，不算已停止。
{
  const made = makePlayer();
  const promise = made.player.play('测试播报');
  assert.equal(made.player.stop({ notify: true }), 'notStarted');
  assert.equal(await promise, 'cancelled');
  await wait(760);
  assert.deepEqual(made.log.stops, []);
}

// 3) 真的停下：同号回执 stopped 才通知已停止。
{
  const { player, log, promise } = await started();
  assert.equal(player.stop({ notify: true }), 'requested');
  let resolved=false;
  void promise.then(()=>resolved=true);
  await wait(10);
  assert.equal(resolved,false);
  assert.equal(player.awaitingStop, 1);
  assert.deepEqual(log.cleared, [1]);
  player.acknowledge(1, 'stopped');
  assert.equal(await promise, 'stopped');
  assert.deepEqual(log.stops, [[1, 'stopped']]);
  assert.equal(player.awaitingStop, undefined);
}

// 4) 迟到回执不得清掉下一轮：新播报的编号和旧回执无关。
{
  const { player, log } = await started();
  player.stop({ notify: true });
  await wait(760);
  assert.deepEqual(log.stops, [[1, 'unconfirmed']]);
  const next = player.play('下一段播报');
  await wait(5);
  player.acknowledge(1, 'stopped');
  assert.equal(player.active, true, '迟到的旧回执不得终止新播报');
  player.acknowledge(2, 'played');
  assert.equal(await next, 'played');
}

// 5) 重复回执幂等：同号回执只结算一次。
{
  const { player, log } = await started();
  player.stop({ notify: true });
  player.acknowledge(1, 'stopped');
  player.acknowledge(1, 'stopped');
  player.acknowledge(1, 'played');
  assert.deepEqual(log.stops, [[1, 'stopped']]);
  assert.equal(player.awaitingStop, undefined);
}

// 6) 无回执：超时如实算未确认，不报已停止。
{
  const { player, log } = await started();
  player.stop({ notify: true });
  await wait(760);
  assert.deepEqual(log.stops, [[1, 'unconfirmed']]);
}

// 7) 过期播放编号：别的编号的回执不能结算本次中止。
{
  const { player, log } = await started();
  player.stop({ notify: true });
  player.acknowledge(7, 'stopped');
  assert.deepEqual(log.stops, []);
  assert.equal(player.awaitingStop, 1);
  player.acknowledge(1, 'played');
  assert.deepEqual(log.stops, [[1, 'played']]);
}

// 8) 内部打断（接管话轮）不向用户播报停止结论。
{
  const { player, log } = await started();
  player.takeFloor();
  player.acknowledge(1, 'stopped');
  await wait(760);
  assert.deepEqual(log.stops, []);
}

// 9) 播放线程回执：还有未播内容报 stopped，已经播完报 played。
{
  const source = await (await fetch(createPlaybackWorkletUrl())).text();
  let Worklet;
  const events = [];
  new Function('registerProcessor', 'AudioWorkletProcessor', 'sampleRate', source)(
    (_, w) => (Worklet = w),
    class { port = { postMessage: (m) => { if (m.stage) events.push(m); } }; },
    48000,
  );
  const feed = (w, id) => w.port.onmessage({ data: { type: 'enqueue', pcm: new Int16Array(24000).fill(20).buffer, reportId: id } });
  const frames = (w, n) => { for (let i = 0; i < n; i++) w.process([], [[new Float32Array(128)]]); };

  const ack = () => events.filter(e => e.stage !== 'started');

  const mid = new Worklet();
  feed(mid, 11);
  frames(mid, 20);
  mid.port.onmessage({ data: { type: 'clear', reportId: 11 } });
  assert.deepEqual(ack(), [{ reportId: 11, stage: 'stopped' }]);

  events.length = 0;
  const done = new Worklet();
  feed(done, 12);
  frames(done, 400);
  done.port.onmessage({ data: { type: 'clear', reportId: 12 } });
  assert.deepEqual(ack(), [{ reportId: 12, stage: 'played' }]);

  events.length = 0;
  const stale = new Worklet();
  feed(stale, 13);
  frames(stale, 20);
  stale.port.onmessage({ data: { type: 'clear', reportId: 99 } });
  assert.deepEqual(ack(), [], '别的编号不得替这次播报回执');
}

console.log('停止回执：播完、未开始、真停、迟到、重复、无确认、过期编号、打断静默与播放线程回执通过');
