import fs from 'node:fs';
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';
import { setTimeout as delay } from 'node:timers/promises';
import { execFileSync } from 'node:child_process';
import assert from 'node:assert/strict';
const mod = { exports: {} };
new Function(
  'module',
  'exports',
  'require',
  buildSync({
    entryPoints: ['electron/main/voice/qwen-omni.ts'],
    platform: 'node',
    format: 'cjs',
    bundle: true,
    write: false,
    external: ['ws'],
  }).outputFiles[0].text,
)(mod, mod.exports, createRequire(import.meta.url));
const { QwenOmniRealtimeProvider } = mod.exports;
const require = createRequire(import.meta.url);
const electron = process.versions.electron ? require('electron') : null;
async function probe() {
  let cfg = {};
  if (electron) {
    await electron.app.whenReady();
    const loader = { exports: {} };
    new Function(
      'module',
      'exports',
      'require',
      buildSync({
        entryPoints: ['electron/main/store/config-store.ts'],
        platform: 'node',
        format: 'cjs',
        bundle: true,
        write: false,
        external: ['electron'],
      }).outputFiles[0].text,
    )(loader, loader.exports, require);
    cfg = new loader.exports.ConfigStore().load();
  }
  try {
    if (fs.existsSync('.env')) process.loadEnvFile('.env');
    const apiKey = cfg.dashscopeApiKey || process.env.DASHSCOPE_API_KEY;
    if (!apiKey || apiKey.includes('xxxxxxxx')) throw Error('未配置语音服务。');
    const cache = path.resolve('node_modules/.cache/lx-voice');
    fs.mkdirSync(cache, { recursive: true });
    const out = [];
    for (const [name, text] of [
      ['order', '灵犀，帮我做一个咖啡商城首页，我在等，做好了叫我。'],
      ['choose', '这次交给反重力。'],
      ['show', '我想看看。'],
      ['later', '我现在在忙，半小时后提醒我。'],
    ]) {
      const speech =
        "Add-Type -AssemblyName System.Speech; $s=New-Object System.Speech.Synthesis.SpeechSynthesizer; $s.SelectVoice('Microsoft Huihui Desktop'); $fmt=New-Object System.Speech.AudioFormat.SpeechAudioFormatInfo(16000,[System.Speech.AudioFormat.AudioBitsPerSample]::Sixteen,[System.Speech.AudioFormat.AudioChannel]::Mono); $s.SetOutputToWaveFile($env:LX_WAV,$fmt); $s.Speak($env:LX_UTTERANCE); $s.Dispose()";
      const wav = path.join(cache, name + '.wav');
      execFileSync('powershell.exe', ['-NoProfile', '-Command', speech], {
        windowsHide: true,
        env: { ...process.env, LX_WAV: wav, LX_UTTERANCE: text },
      });
      const buf = fs.readFileSync(wav);
      const pcm = buf.subarray(buf.indexOf('data') + 8);
      const voice = new QwenOmniRealtimeProvider({
        apiKey,
        workspaceId: cfg.dashscopeWorkspaceId || process.env.DASHSCOPE_WORKSPACE_ID,
        model: cfg.realtimeModel || process.env.DASHSCOPE_REALTIME_MODEL,
        endpoint: cfg.realtimeEndpoint || process.env.DASHSCOPE_REALTIME_URL,
      });
      let sent, asr, first, done, err;
      voice.on('audio_delta', () => {
        first ??= performance.now() - sent;
      });
      voice.on('transcript', (role, str, final) => {
        if (role === 'user' && final) asr = str;
      });
      voice.on('error', (e) => {
        err = e.message.slice(0, 115);
      });
      voice.on('response_done', () => (done = true));
      try {
        await voice.connect({
          instructions: '这是语音时延测试，收到语音只说“收到”。不执行任务。',
          voice: process.env.DASHSCOPE_VOICE || 'Tina',
          tools: [],
          vadMode: 'manual',
        });
        for (let i = 0; i < pcm.length; i += 3200) {
          voice.sendAudioChunk(pcm.subarray(i, i + 3200).toString('base64'));
          await delay(100);
        }
        sent = performance.now();
        voice.commitAudioAndRespond();
        for (let i = 0; i < 150 && !err && (!done || !asr); i++) await delay(100);
        if (err) throw Error(err);
        console.log({ name, asr, firstMs: Math.round(first) });
        assert.ok(asr && first);
        out.push({ name, asr, firstMs: Math.round(first) });
        fs.writeFileSync(path.join(cache, 'measured.json'), JSON.stringify(out));
      } finally {
        await voice.disconnect();
      }
    }
    electron?.app.exit(0);
  } catch (e) {
    console.error(String(e).slice(0, 120));
    if (electron) electron.app.exit(1);
    else process.exitCode = 1;
  }
}
void probe().catch((e) => {
  console.error(e.message);
  process.exit(1);
});
