import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';
const mod = { exports: {} };
const code = buildSync({
  entryPoints: ['electron/main/board/usage.ts'],
  bundle: true,
  write: false,
  format: 'cjs',
  platform: 'node',
}).outputFiles[0].text;
new Function('module', 'exports', 'require', code)(mod, mod.exports, createRequire(import.meta.url));
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-usage-'));
const home = path.join(root, 'dsh');
const run = () => mod.exports.usageReport(root, home);
const save = (file, data) => {
  const target = path.join(home, file);
  fs.mkdirSync(path.dirname(target), { recursive: true });
  fs.writeFileSync(target, data);
};
const block = (record) => zlib.zstdCompressSync(Buffer.from(JSON.stringify(record) + '\n'));
const at = (date) => new Date(2026, 11, date, 12).getTime();
const response = {
  type: 'assistant/message',
  time: at(12),
  seq: 1,
  data: {
    text: '不要保留这段原文',
    usage: { inputTokens: 10, cacheReadTokens: 4, cacheWriteTokens: 1, outputTokens: 2, totalTokens: 12 },
  },
};
const compressed = {
  type: 'compaction/summary',
  time: at(13),
  seq: 2,
  data: { usage: { uncachedInputTokens: 2, outputTokens: 1 } },
};
const file = (id) => 'sessions/2026/' + id + '/session.v4.jsonl.zstd';
const projected = (id, totals) =>
  save(
    'storages/session_projcache/sessions/' + id + '.json',
    JSON.stringify({ record: { rows: { tokenUsage: { val: { totals } } } } }),
  );
try {
  assert.equal((await run()).sourceMissing, true);
  for (let n = 0; n < 26; n++) {
    const id = 'a' + n;
    const bytes = Buffer.concat([
      block({ type: 'session', id, cwd: path.join(root, '样例') }),
      block(response),
      block(response),
      block(compressed),
    ]);
    save(file(id), bytes);
    if (n === 0) save(file(id).replace('v4', 'v3'), bytes);
  }
  save(file('bad'), '损坏文件');
  projected('a0', response.data.usage);
  projected('a1', { inputTokens: 99 });
  projected('only-summary', { inputTokens: 20, outputTokens: 4 });
  save(
    'storages/super-kanban/state.json',
    JSON.stringify({
      tasks: [
        {
          id: 't1',
          workspaceTitle: '甲',
          primarySessionId: 'a0',
          title: '首页',
          sessions: [{ id: 'a0' }, { id: 'a1' }],
        },
        { id: 't2', workspaceTitle: '乙', primarySessionId: 'a1', title: '首页' },
      ],
    }),
  );
  const r = await run();
  assert.equal(r.scanned, 28);
  assert.equal(r.missing, 1);
  assert.equal(r.drift, 1);
  assert.equal(r.compared, 2);
  assert.equal(r.estimates, 1);
  assert.equal(r.rows.length, 53);
  assert.equal(r.rows.filter((d) => d.project === '跨项目共享').length, 2);
  assert.equal(r.rows.filter((d) => d.project === '甲' && d.task === '首页').length, 2);
  assert.equal(r.rows.find((d) => d.day === '').input, 20);
  assert.equal(
    r.rows.filter(
      (d) =>
        d.day === '2026-12-12' && d.input === 5 && d.read === 4 && d.write === 1 && d.output === 2 && d.requests === 1,
    ).length,
    26,
  );
  assert.equal(r.rows.filter((d) => d.day === '2026-12-13' && d.compression === 3).length, 26);
  assert.deepEqual((await run()).rows, r.rows);
  fs.appendFileSync(path.join(home, file('a0')), block({ ...response, seq: 3 }));
  assert.equal((await run()).rows.find((d) => d.project === '甲' && d.day === '2026-12-12').requests, 2);
  assert.ok(!JSON.stringify(r).includes('不要保留'));
  assert.ok(!fs.readFileSync(path.join(root, 'dsh-token-days-v3.json'), 'utf8').includes('不要保留'));
  console.log(
    'PASS DSH usage, 28 sessions, repeated records, multiple frames, dates, compression, shared tasks, corrupt or missing sources and cache refresh',
  );
} finally {
  fs.rmSync(root, { recursive: true, force: true });
}
