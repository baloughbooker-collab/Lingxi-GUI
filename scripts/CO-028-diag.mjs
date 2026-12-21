/**
 * CO-028 独立只读诊断脚本（合成 16kHz PCM 帧 + 可计次声纹替身）
 * - 零真实音频、零麦克风、零联网、零生产代码修改
 * - 仅验证 electron/main/voice/owner-input.ts（核对与 .27 基线一致）的分支与事件序列
 */
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(__dirname, '..');
const require = createRequire(import.meta.url);
const esbuild = require('esbuild');

function loadOwnerInput() {
  const src = fs.readFileSync(path.join(root, 'electron/main/voice/owner-input.ts'), 'utf8');
  const { code } = esbuild.transformSync(src, { loader: 'ts', format: 'cjs', target: 'node20' });
  const mod = { exports: {} };
  const fn = new Function('exports', 'require', 'module', code);
  fn(mod.exports, require, mod);
  return mod.exports.OwnerInput;
}
const OwnerInput = loadOwnerInput();

function sha256File(rel) {
  return crypto.createHash('sha256').update(fs.readFileSync(path.join(root, rel))).digest('hex');
}

function makeFrame(amplitude, samples = 320) {
  const pcm = new Int16Array(samples);
  if (amplitude > 0) {
    // 合成 440Hz 正弦波（16kHz 采样率，纯数学合成帧，无真人语音）
    for (let i = 0; i < samples; i++) {
      pcm[i] = Math.round(amplitude * Math.sin((2 * Math.PI * 440 * i) / 16000));
    }
  }
  const b64 = Buffer.from(pcm.buffer, pcm.byteOffset, pcm.byteLength).toString('base64');
  return { pcm, b64 };
}

function runScenario({ name, overlap = false, verifyResult = true, segments }) {
  const traces = [];
  let verifyCalls = 0;
  const verifyDurationsMs = [];
  const owner = {
    ready: true,
    verify(pcm, intent) {
      verifyCalls += 1;
      verifyDurationsMs.push(Math.round(pcm.length / 16));
      assert.equal(intent, 'speech');
      return typeof verifyResult === 'function' ? verifyResult(verifyCalls, pcm) : verifyResult;
    },
  };
  const input = new OwnerInput(owner, (stage) => traces.push(stage));
  let elapsedMs = 0;
  let firstVoiceMs = null;
  let firstForwardMs = null;
  let forwardedFrames = 0;

  for (const seg of segments) {
    const frames = Math.round(seg.ms / 20);
    for (let i = 0; i < frames; i++) {
      const { pcm, b64 } = makeFrame(seg.amp);
      if (seg.amp > 250 && firstVoiceMs === null) firstVoiceMs = elapsedMs;
      input.consume(
        pcm,
        b64,
        () => {
          forwardedFrames += 1;
          if (firstForwardMs === null) firstForwardMs = elapsedMs + 20;
        },
        overlap,
      );
      elapsedMs += 20;
    }
  }

  const firstFrameWaitMs =
    firstVoiceMs !== null && firstForwardMs !== null ? firstForwardMs - firstVoiceMs : null;
  const matchesDot27Pattern =
    traces.length === 2 && traces[0] === 'mic-voice' && traces[1] === 'input-withheld';

  return {
    name,
    overlap,
    verifyCalls,
    verifyDurationsMs,
    traces,
    forwardedFrames,
    firstFrameWaitMs,
    matchesDot27Pattern,
  };
}

// 1. 核对音频源码与 .27 基线一致
const baseline = JSON.parse(
  fs.readFileSync(path.join(root, 'docs/collaboration/CO-027-baseline.json'), 'utf8'),
);
const checkedFiles = [
  'electron/main/voice/owner-input.ts',
  'electron/main/voice/owner.ts',
  'electron/main/voice/report-player.ts',
];
const fileHashes = {};
for (const f of checkedFiles) {
  const cur = sha256File(f);
  const base = baseline.files[f]?.sha256;
  assert.equal(cur, base, `${f} 必须与 .27 基线完全一致`);
  fileHashes[f] = cur;
}

// 2. 执行 7 组合成帧对照实验（每帧 20ms = 320 samples @16kHz；amp=1200 -> rms≈848 > 165；amp=150 -> rms≈106 <= 165）
const results = [
  runScenario({
    name: 'E1_短促声_100ms_非重叠',
    overlap: false,
    verifyResult: true,
    segments: [{ amp: 1200, ms: 100 }, { amp: 0, ms: 520 }],
  }),
  runScenario({
    name: 'E2_断续弱声_累计120ms_非重叠',
    overlap: false,
    verifyResult: true,
    segments: [
      { amp: 1200, ms: 60 },
      { amp: 150, ms: 80 },
      { amp: 1200, ms: 60 },
      { amp: 0, ms: 520 },
    ],
  }),
  runScenario({
    name: 'E3_正常连续说话_360ms_通过',
    overlap: false,
    verifyResult: true,
    segments: [{ amp: 1200, ms: 360 }],
  }),
  runScenario({
    name: 'E4_短句停顿早检_160ms说话加120ms停顿_通过',
    overlap: false,
    verifyResult: true,
    segments: [{ amp: 1200, ms: 160 }, { amp: 0, ms: 160 }],
  }),
  runScenario({
    name: 'E5_足够声长_360ms_声纹拒绝',
    overlap: false,
    verifyResult: false,
    segments: [{ amp: 1200, ms: 360 }, { amp: 0, ms: 520 }],
  }),
  runScenario({
    name: 'E6_播报重叠_400ms不足680ms',
    overlap: true,
    verifyResult: true,
    segments: [{ amp: 1200, ms: 400 }, { amp: 0, ms: 520 }],
  }),
  runScenario({
    name: 'E7_播报重叠_700ms达标_双半窗通过',
    overlap: true,
    verifyResult: true,
    segments: [{ amp: 1200, ms: 700 }],
  }),
];

// 3. 断言核心结论
assert.equal(results[0].verifyCalls, 0);
assert.equal(results[0].matchesDot27Pattern, true);
assert.equal(results[1].verifyCalls, 0);
assert.equal(results[1].matchesDot27Pattern, true);
assert.equal(results[2].verifyCalls, 1);
assert.ok(results[2].traces.includes('owner-pass') && results[2].forwardedFrames > 0);
assert.equal(results[3].verifyCalls, 1);
assert.ok(results[3].traces.includes('owner-pass') && results[3].forwardedFrames > 0);
assert.equal(results[4].verifyCalls, 2);
assert.deepEqual(results[4].traces, ['mic-voice', 'owner-retry', 'owner-retry', 'input-withheld']);
assert.equal(results[4].matchesDot27Pattern, false);
assert.equal(results[5].verifyCalls, 0);
assert.equal(results[5].matchesDot27Pattern, true);
assert.equal(results[6].verifyCalls, 2);
assert.ok(results[6].traces.includes('owner-pass') && results[6].forwardedFrames > 0);

console.log(JSON.stringify({ fileHashes, results }, null, 2));
