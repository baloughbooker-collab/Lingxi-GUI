import { spawn } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

const argv = process.argv.slice(2);
const exeArg = argv.find((a) => a.startsWith('--exe='))?.slice('--exe='.length);
const wantUnpacked = argv.includes('--unpacked');

/** 在 release/ 里自动探测打包后的可执行文件（win-unpacked/*.exe）。 */
function findUnpackedExe() {
  const releaseDir = path.join(rootDir, 'release');
  if (!fs.existsSync(releaseDir)) return null;
  const candidates = [];
  for (const entry of fs.readdirSync(releaseDir, { withFileTypes: true })) {
    if (!entry.isDirectory() || !entry.name.endsWith('unpacked')) continue;
    const dir = path.join(releaseDir, entry.name);
    for (const file of fs.readdirSync(dir)) {
      if (!file.toLowerCase().endsWith('.exe')) continue;
      // Electron 运行时会带同名的辅助 exe，跳过明显不是主程序的
      if (/^(electron|crashpad_handler|elevate|notification_helper)/i.test(file)) continue;
      candidates.push(path.join(dir, file));
    }
  }
  return candidates[0] ?? null;
}

const env = { ...process.env };
delete env.ELECTRON_RUN_AS_NODE;

// 独立临时缓存目录：避免与桌面运行实例共用 user-data 导致 cache_util_win / disk_cache 拒绝访问
const smokeUserDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-smoke-'));

let command;
let args;
let cwd;

if (exeArg || wantUnpacked) {
  const resolved = exeArg ? path.resolve(rootDir, exeArg) : findUnpackedExe();
  if (!resolved || !fs.existsSync(resolved)) {
    console.error(
      `[smoke:electron] 找不到打包后的可执行文件${exeArg ? `：${exeArg}` : '（先跑 npm.cmd run pack:dir）'}`,
    );
    fs.rmSync(smokeUserDataDir, { recursive: true, force: true });
    process.exit(1);
  }
  command = resolved;
  // 打包版 exe 自己就是 Electron 主程序，把 --smoke-test 透传给应用
  args = ['--smoke-test', `--user-data-dir=${smokeUserDataDir}`];
  cwd = path.dirname(resolved);
  console.log(`[smoke:electron] Launching packaged app self-check: ${resolved}`);
} else {
  command = require('electron');
  args = ['.', '--smoke-test', `--user-data-dir=${smokeUserDataDir}`];
  cwd = rootDir;
  console.log('[smoke:electron] Launching Electron runtime self-check...');
}

// A separate acceptance case for a packaged desktop without installed coding tools.
if (argv.includes('--expect-no-cli')) {
  args.push('--expect-no-cli');
  env.APPDATA = path.join(smokeUserDataDir,'Roaming');
  env.LOCALAPPDATA = path.join(smokeUserDataDir,'Local');
  env.USERPROFILE = smokeUserDataDir;
  for (const key of ['APPDATA','LOCALAPPDATA']) fs.mkdirSync(env[key],{recursive:true});
  for (const key of Object.keys(env)) {
    if (/^(AGY_PATH|CODEX_PATH|DASHSCOPE_API_KEY|DS_BOT_API_TOKEN|DS_BOT_API_ENDPOINT|NODE_PATH)$/i.test(key)) delete env[key];
    if (/^path$/i.test(key)) env[key] = path.join(env.SystemRoot,'System32')+';'+env.SystemRoot;
  }
}
const child = spawn(command, args, {
  cwd,
  stdio: 'inherit',
  env,
});

const timeout = setTimeout(() => {
  console.error('[smoke:electron] Timeout after 45s');
  if (process.platform === 'win32' && child.pid) {
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    spawn(taskkill, ['/pid', String(child.pid), '/T', '/F'], { windowsHide: true });
  } else {
    child.kill('SIGKILL');
  }
  process.exit(1);
}, 45_000);

child.on('exit', (code) => {
  clearTimeout(timeout);
  fs.rmSync(smokeUserDataDir, { recursive: true, force: true });
  process.exit(code ?? 1);
});
