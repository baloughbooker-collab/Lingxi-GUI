import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import WebSocket from 'ws';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function loadDotEnv() {
  const envPath = path.join(rootDir, '.env');
  if (!fs.existsSync(envPath)) return;
  for (const line of fs.readFileSync(envPath, 'utf-8').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith('#')) continue;
    const eq = trimmed.indexOf('=');
    if (eq === -1) continue;
    const key = trimmed.slice(0, eq).trim();
    const val = trimmed.slice(eq + 1).trim();
    if (key && !(key in process.env)) {
      process.env[key] = val;
    }
  }
}

loadDotEnv();

const apiKey = (process.env.DASHSCOPE_API_KEY || '').trim();
const workspaceId = (process.env.DASHSCOPE_WORKSPACE_ID || '').trim();
const model = (process.env.DASHSCOPE_REALTIME_MODEL || 'qwen3.8-omni-flash-realtime').trim();
const voice = (process.env.DASHSCOPE_VOICE || 'Tina').trim();
const customUrl = (process.env.DASHSCOPE_REALTIME_URL || '').trim();

if (!apiKey || apiKey === 'sk-xxxxxxxxxxxxxxxxxxxxxxxx') {
  console.log('[spike:qwen] DASHSCOPE_API_KEY is not configured yet.');
  console.log('[spike:qwen] Copy .env.example to .env and set DASHSCOPE_API_KEY to test live WebSocket handshake.');
  process.exit(0);
}

const url =
  customUrl ||
  (workspaceId
    ? `wss://${workspaceId}.cn-beijing.maas.aliyuncs.com/api-ws/v1/realtime?model=${encodeURIComponent(model)}`
    : `wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=${encodeURIComponent(model)}`);

console.log(`[spike:qwen] Connecting to ${url} (voice=${voice}) ...`);

const headers = { Authorization: `Bearer ${apiKey}` };
if (workspaceId) {
  headers['X-DashScope-WorkSpace'] = workspaceId;
}

const startedAt = Date.now();
const ws = new WebSocket(url, { headers });
let sessionUpdateSent = false;
let fallbackTimer;

const sendSessionUpdate = () => {
  if (sessionUpdateSent || ws.readyState !== WebSocket.OPEN) return;
  sessionUpdateSent = true;
  console.log('[spike:qwen] Sending session.update...');
  ws.send(
    JSON.stringify({
      type: 'session.update',
      session: {
        modalities: ['text', 'audio'],
        voice,
        input_audio_format: 'pcm',
        output_audio_format: 'pcm',
        turn_detection: {
          type: 'semantic_vad',
          threshold: 0.5,
          silence_duration_ms: 800,
        },
      },
    }),
  );
};

const timer = setTimeout(() => {
  console.error('[spike:qwen] Timed out (12s) waiting for session.updated.');
  ws.close();
  process.exit(1);
}, 12_000);

ws.on('open', () => {
  console.log(`[spike:qwen] WebSocket opened (${Date.now() - startedAt}ms). Waiting for session.created...`);
  fallbackTimer = setTimeout(sendSessionUpdate, 1500);
});

ws.on('unexpected-response', (_req, res) => {
  clearTimeout(timer);
  clearTimeout(fallbackTimer);
  let body = '';
  res.on('data', (chunk) => {
    body += chunk.toString('utf-8');
  });
  res.on('end', () => {
    console.error(`[spike:qwen] HTTP ${res.statusCode}: ${body.trim() || res.statusMessage}`);
    process.exit(1);
  });
});

ws.on('message', (data) => {
  const text = data.toString('utf-8');
  console.log('[spike:qwen] Server event:', text.slice(0, 320));
  try {
    const evt = JSON.parse(text);
    if (evt.type === 'session.created') {
      clearTimeout(fallbackTimer);
      sendSessionUpdate();
    } else if (evt.type === 'session.updated') {
      clearTimeout(timer);
      console.log(`[spike:qwen] Connectivity verified! (${Date.now() - startedAt}ms)`);
      ws.close();
      process.exit(0);
    } else if (evt.type === 'error') {
      clearTimeout(timer);
      clearTimeout(fallbackTimer);
      ws.close();
      process.exit(1);
    }
  } catch {
    // ignore
  }
});

ws.on('error', (err) => {
  clearTimeout(timer);
  clearTimeout(fallbackTimer);
  console.error('[spike:qwen] WebSocket error:', err.message);
  process.exit(1);
});
