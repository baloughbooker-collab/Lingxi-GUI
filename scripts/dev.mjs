import { spawn } from 'node:child_process';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createServer } from 'vite';

const require = createRequire(import.meta.url);
const electronBinary = require('electron');
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

function terminateElectronProcess(proc) {
  if (!proc || proc.killed || !proc.pid) return Promise.resolve();
  if (process.platform === 'win32') {
    const taskkill = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'taskkill.exe');
    return new Promise((resolve) => {
      const killer = spawn(taskkill, ['/pid', String(proc.pid), '/T', '/F'], {
        windowsHide: true,
      });
      killer.once('exit', () => resolve());
      killer.once('error', () => resolve());
    });
  }
  proc.kill();
  return Promise.resolve();
}

async function main() {
  await new Promise((resolve, reject) => {
    const buildProc = spawn(process.execPath, [path.join(__dirname, 'build-electron.mjs')], {
      cwd: rootDir,
      stdio: 'inherit',
    });
    buildProc.on('exit', (code) => {
      if (code === 0) resolve();
      else reject(new Error(`build-electron exited with code ${code}`));
    });
  });

  const server = await createServer({
    configFile: path.join(rootDir, 'vite.config.ts'),
  });
  await server.listen();
  const address = server.httpServer?.address();
  const port = typeof address === 'object' && address ? address.port : 5173;
  const devUrl = `http://127.0.0.1:${port}`;
  console.log(`[dev] Vite dev server listening at ${devUrl}`);

  const env = { ...process.env, VITE_DEV_SERVER_URL: devUrl };
  delete env.ELECTRON_RUN_AS_NODE;

  const electronProc = spawn(electronBinary, ['.'], {
    cwd: rootDir,
    stdio: 'inherit',
    env,
  });

  const cleanup = async () => {
    await terminateElectronProcess(electronProc);
    await server.close();
  };

  electronProc.on('exit', async (code) => {
    await server.close();
    process.exit(code ?? 0);
  });

  process.on('SIGINT', async () => {
    await cleanup();
    process.exit(0);
  });
}

main().catch((err) => {
  console.error('[dev] Failed:', err);
  process.exit(1);
});
