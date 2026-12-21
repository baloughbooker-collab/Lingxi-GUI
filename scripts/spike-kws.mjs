import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const rootDir = path.resolve(__dirname, '..');

console.log('[spike:kws] Testing sherpa-onnx-node loading...');

try {
  const sherpa = require('sherpa-onnx-node');
  const exportNames = Object.keys(sherpa);
  console.log(`[spike:kws] Loaded sherpa-onnx-node successfully (${exportNames.length} exports)`);
  console.log(`[spike:kws] KeywordSpotter exported: ${typeof sherpa.KeywordSpotter === 'function'}`);
  console.log(`[spike:kws] Sample exports: ${exportNames.slice(0, 12).join(', ')}`);
} catch (err) {
  console.error('[spike:kws] Failed to load sherpa-onnx-node:', err);
  process.exit(1);
}

const modelsRoot = path.join(rootDir, 'resources', 'models');
let foundModelDir = null;
if (fs.existsSync(modelsRoot)) {
  for (const entry of fs.readdirSync(modelsRoot, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    const candidate = path.join(modelsRoot, entry.name);
    const files = fs.readdirSync(candidate);
    if (files.some((f) => f.endsWith('.onnx')) && files.includes('tokens.txt')) {
      foundModelDir = candidate;
      break;
    }
  }
}

if (foundModelDir) {
  console.log(`[spike:kws] Found KWS model directory: ${foundModelDir}`);
} else {
  console.log('[spike:kws] No local KWS model found yet under resources/models/.');
  console.log(
    '[spike:kws] To enable offline wake word "灵犀" in Phase 1, download one of:',
  );
  console.log('  - sherpa-onnx-kws-zipformer-zh-en-3M-2025-12-20');
  console.log('  - sherpa-onnx-kws-zipformer-wenetspeech-3.3M-2024-01-01');
  console.log('[spike:kws] See resources/models/README.md for directory layout & keywords.txt.');
}
