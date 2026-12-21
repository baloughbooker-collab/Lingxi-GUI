import { spawn } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

console.log('[spike:agy] Probing agy -p --output-format stream-json --mode plan ...');

const args = [
  '-p',
  '只回复 OK 两个字母，不要调用任何工具，不要解释',
  '--output-format',
  'stream-json',
  '--mode',
  'plan',
];

const child = spawn('agy', args, {
  cwd: rootDir,
  windowsHide: true,
});

const timeout = setTimeout(() => {
  console.error('[spike:agy] Timeout after 45s, killing process...');
  if (process.platform === 'win32' && child.pid) {
    spawn('taskkill', ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  } else {
    child.kill('SIGKILL');
  }
}, 45_000);

let buffer = '';
let eventIndex = 0;

child.stdout.on('data', (chunk) => {
  buffer += chunk.toString('utf-8');
  const lines = buffer.split(/\r?\n/);
  buffer = lines.pop() ?? '';

  for (const line of lines) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    eventIndex += 1;
    try {
      const obj = JSON.parse(trimmed);
      const keys = Object.keys(obj);
      const eventName = obj.event ?? obj.type ?? 'unknown';
      const conv =
        obj.conversation_id ??
        obj.conversationId ??
        obj.step_update?.conversation_id ??
        obj.result?.conversation_id ??
        null;
      console.log(
        `[event #${eventIndex}] event=${eventName} keys=[${keys.join(',')}] conv=${conv ?? '-'}`,
      );
      console.log('  sample:', JSON.stringify(obj).slice(0, 260));
    } catch {
      console.log(`[stdout raw #${eventIndex}] ${trimmed.slice(0, 200)}`);
    }
  }
});

child.stderr.on('data', (chunk) => {
  const text = chunk.toString('utf-8').trim();
  if (text) {
    console.error(`[stderr] ${text}`);
  }
});

child.on('error', (err) => {
  clearTimeout(timeout);
  console.error('[spike:agy] Failed to spawn agy:', err);
  process.exit(1);
});

child.on('exit', (code) => {
  clearTimeout(timeout);
  if (buffer.trim()) {
    console.log(`[stdout tail] ${buffer.trim().slice(0, 260)}`);
  }
  console.log(`[spike:agy] Exited with code ${code}`);
  process.exit(code ?? 0);
});
