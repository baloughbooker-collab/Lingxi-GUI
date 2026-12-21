/**
 * T-35 运行状态桥的隔离测试。
 *
 * 手法跟 test-usage.mjs 一样：用 esbuild 把 electron/main/board/runtime-health.ts 打成 CJS 在内存里跑，
 * 测试进程配置为读取临时目录里的假样本 —— 不碰真实 health.json，也不改产品代码。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';

const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-runtime-health-'));
const sample = path.join(root, 'health.json').split('\\').join('/');

const bundled = buildSync({
  entryPoints: ['electron/main/board/runtime-health.ts'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
  charset: 'utf8',
}).outputFiles[0].text;
process.env.LINGXI_OPS_RUN_DIR = root;
const code = bundled;
const mod = { exports: {} };
new Function('module', 'exports', 'require', code)(mod, mod.exports, createRequire(import.meta.url));
const read = mod.exports.readRuntimeHealth;
assert.equal(typeof read, 'function', 'readRuntimeHealth 必须是导出函数');

const at = Date.UTC(2026, 11, 13, 0, 0, 0);
const groups = { alpha: { total: 2, fresh: 2, near: 1, empty: 1 } };
const put = (data) => fs.writeFileSync(sample, typeof data === 'string' ? data : JSON.stringify(data));
const write = (patch) =>
  put({
    time: at,
    watchers: 9,
    errors: [],
    counts: { balance: 1, limit: 0, handoff: 2, context: 0, permission: 0, gateway: 3 },
    groups,
    ...patch,
  });
const zero = { balance: 0, limit: 0, handoff: 0, context: 0, permission: 0, gateway: 0 };
const emptyQuota = { known: 0, unknown: 0, near: 0, exhausted: 0 };

// 1. 正常样本：计数与额度照原样汇总
write({});
let r = read(at + 1000);
assert.equal(r.ok, true);
assert.equal(r.quality, 'fresh');
assert.deepEqual(r.counts, { balance: 1, limit: 0, handoff: 2, context: 0, permission: 0, gateway: 3 });
assert.deepEqual(r.quota, { known: 2, unknown: 0, near: 1, exhausted: 1 });
assert.equal(r.sampledAt, at);
assert.equal(r.readAt, at + 1000);
assert.deepEqual(r.coverage, ['dshDiagnostics', 'magpieQuota']);
assert.ok(r.unobserved.includes('voice') && r.unobserved.includes('userAcceptance'));

// 2. 有异常或额度未知：partial，计数照给
write({ errors: ['x'] });
r = read(at + 1000);
assert.equal(r.quality, 'partial');
assert.equal(r.counts.handoff, 2);
assert.equal(r.quota.near, 1);

// 3. 过期：超过 420 秒，降级并清空数字，采样时间仍保留
write({ time: at - 421000 });
r = read(at);
assert.equal(r.ok, true);
assert.equal(r.quality, 'stale');
assert.deepEqual(r.counts, zero);
assert.deepEqual(r.quota, emptyQuota);
assert.equal(r.sampledAt, at - 421000);

// 4. 缺失
fs.rmSync(sample, { force: true });
r = read(at);
assert.equal(r.quality, 'missing');
assert.deepEqual(r.counts, zero);

// 5. 损坏
put('{ not json');
r = read(at);
assert.equal(r.quality, 'unreadable');
assert.deepEqual(r.counts, zero);

// 6. 超限
put('x'.repeat(1024 * 1024 + 1));
r = read(at);
assert.equal(r.quality, 'oversize');

// 7. 时钟超前
write({ time: at + 60000 });
r = read(at);
assert.equal(r.quality, 'clock');
assert.deepEqual(r.counts, zero);

// 8. 结构不合法（groups 缺字段）
write({ groups: { alpha: { total: 4, fresh: 2 } } });
r = read(at);
assert.equal(r.quality, 'unreadable');

// 9. 不递原文：返回体只有汇总字段，且不含样本里的自定义文本
put({
  time: at,
  watchers: 9,
  errors: [],
  counts: { balance: 0, limit: 0, handoff: 0, context: 0, permission: 0, gateway: 0 },
  groups: { alpha: { total: 1, fresh: 1, near: 0, empty: 0 } },
  secret: 'MUST-NOT-LEAK',
});
r = read(at + 1000);
assert.deepEqual(Object.keys(r).sort(), [
  'counts',
  'coverage',
  'ok',
  'quality',
  'quota',
  'readAt',
  'sampledAt',
  'unobserved',
]);
assert.ok(!JSON.stringify(r).includes('MUST-NOT-LEAK'), '汇总不得带出样本原文');
assert.equal(r.quality, 'fresh');

// 10. 生产文件不含采集或派单动作（与门禁同一组字面量）
const source = fs.readFileSync('electron/main/board/runtime-health.ts', 'utf8');
for (const token of ['collaboration/health.cjs', 'readHealth', 'health.json']) {
  assert.ok(source.includes(token), `缺少 ${token}`);
}
assert.ok(
  !/writeFile|appendFile|child_process|setInterval|sendToGroup|assign_coding_task/.test(source),
  '运行状态桥不得写盘、起子进程、轮询或派单',
);

fs.rmSync(root, { recursive: true, force: true });
console.log('test-runtime-health: 10/10 通过');
