import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync } from 'node:child_process';
import './build-icons.mjs';
import './test-hand-eye.mjs';
import './test-cloud-routing.mjs';
import './test-co041.mjs';
import './test-omni-local.mjs';
import esbuild from 'esbuild';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');
// The standalone unread test exits with its own status. Fail the build on a regression.
execFileSync(process.execPath, [path.join(__dirname, 'test-unread-chat.mjs')], {
  cwd: rootDir, windowsHide: true, stdio: ['ignore', 'ignore', 'inherit'],
});

async function buildElectron() {
  const common = {
    bundle: true,
    platform: 'node',
    target: 'node22',
    format: 'cjs',
    sourcemap: true,
    // DSH 依赖的 ESM 通过 import.meta.url 定位自身元数据，保留模块边界。
    external: ['onnxruntime-node','playwright-core','koffi','electron', 'sherpa-onnx-node', '@deepseek-ai/*'],
  };

  await esbuild.build({
    ...common,
    entryPoints: [path.join(rootDir, 'electron/main/index.ts')],
    outfile: path.join(rootDir, 'dist/main/index.cjs'),
  });

  await esbuild.build({
    ...common,
    entryPoints: [path.join(rootDir, 'electron/preload/index.ts')],
    outfile: path.join(rootDir, 'dist/preload/index.cjs'),
  });

  await esbuild.build({...common,entryPoints:[path.join(rootDir,'electron/main/board/usage.ts')],outfile:path.join(rootDir,'dist/main/usage.cjs')});
  await esbuild.build({...common,entryPoints:[path.join(rootDir,'electron/main/voice/separate.ts')],outfile:path.join(rootDir,'dist/main/separate.cjs')});
  await esbuild.build({...common,entryPoints:[path.join(rootDir,'electron/preload/enroll.ts')],outfile:path.join(rootDir,'dist/preload/enroll.cjs')});
  console.log('[build-electron] Built dist/main/index.cjs and dist/preload/index.cjs');
}

buildElectron().catch((err) => {
  console.error('[build-electron] Failed:', err);
  process.exit(1);
});
