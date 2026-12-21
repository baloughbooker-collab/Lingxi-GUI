import assert from 'node:assert/strict';
import { createRequire } from 'node:module';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { buildSync } from 'esbuild';

const bundle = buildSync({
  stdin: { contents: `
    export { MemoryStore, projectKey } from './electron/main/store/memory-store';
    export { HarnessMemory } from './electron/main/store/harness-memory';
    export { TaskRunner } from './electron/main/task-runner';
  `, resolveDir: process.cwd() },
  platform: 'node', format: 'cjs', bundle: true, write: false, external: ['@deepseek-ai/*', 'electron'],
});
const mod = { exports: {} };
new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(mod, mod.exports, createRequire(import.meta.url));
const { MemoryStore, projectKey, HarnessMemory, TaskRunner } = mod.exports;
const root = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-dsh-'));
const projects = ['商城', '灵犀'].map((name, i) => ({
  id: 'p' + i, name, aliases: [], path: path.join(root, name, 'app'),
}));
for (const p of projects) fs.mkdirSync(p.path, { recursive: true });
const cfg = { projects, activeProjectId: 'p0' };
const store = new MemoryStore(root);
const memory = new HarnessMemory(store, () => cfg);
const note = (index, value) => store.upsertMemory({
  scope: 'repo', repoKey: projectKey(projects[index].path), key: 'project_note', value,
});
try {
  store.upsertMemory({ scope: 'repo', repoKey: 'app', key: 'old', value: '旧目录同名' });
  store.upsertMemory({ scope: 'global', key: 'tone_style', value: '语速放慢' });
  note(0, '商城登录页');
  note(1, '登录页蓝色光球，WebSocket 连接');
  const prompt = store.buildGreetingSystemPrompt(new Date(), projects[0], projects);
  assert.match(prompt, /语速放慢/);
  assert.match(prompt, /商城登录页/);
  assert.doesNotMatch(prompt, /蓝色光球|旧目录同名/);
  const start = performance.now();
  assert.deepEqual(await memory.recall({ topic: '光球' }), { matches: [] });
  const ref = await memory.recall({ topic: '光球', from: '灵犀' });
  assert.equal(ref.matches[0].projectId, 'p1');
  assert.equal((await memory.recall({ topic: 'websocket', from: '*' })).matches.length, 1);
  const cold = performance.now() - start;
  const warm = performance.now();
  for (let i = 0; i < 10; i++) await memory.recall({ topic: '光球', from: '*' });
  console.log('DSH SQLite 2 projects, first 3 searches (ms)', cold.toFixed(1),
    'warm avg (ms)', ((performance.now() - warm) / 10).toFixed(1));
  const ambiguous = await memory.recall({ topic: '登录页', from: '*' });
  assert.equal(ambiguous.clarify.length, 2);
  assert.deepEqual(ambiguous.matches, []);
  await assert.rejects(memory.recall({ topic: '光球', from: '其他目录' }), /白名单/);
  note(1, '登录页紫色光球');
  const changed = await memory.recall({ topic: '光球', from: '灵犀' });
  assert.match(changed.matches[0].text, /紫色/);
  assert.doesNotMatch(JSON.stringify(changed), /蓝色/);
  for (let i = 0; i < 6; i++) store.appendSessionSummary({
    timestamp: new Date(1700000000000 + i).toISOString(), project: '灵犀', outcome: 'chat',
    summary: '测试预算' + i + '长'.repeat(400),
  });
  const budget = await memory.recall({ topic: '预算', from: '灵犀' });
  assert.equal(budget.matches.length, 3);
  assert.ok(budget.matches.every(m => m.text.length <= 240));
  assert.match(budget.matches[0].text, /预算5/);
  const delivered = [];
  const runner = new TaskRunner({
    loadConfig: () => cfg, bot() {}, speak() {}, onChange() {},
    recall: (topic, from, cwd) => memory.recall({ topic, from }, cwd),
    adapter: {
      id: 'desktop-brain', displayName: 'Codex', isAvailable: async () => true,
      async startTask(input) { delivered.push(input); },
    },
  });
  const assign = (memoryTopic, referenceProject) => new Promise(resolve =>
    runner.assign('参考灵犀的样式修改当前项目', json => resolve(JSON.parse(json)), { memoryTopic, referenceProject, leader:"codex" }));
  assert.equal((await assign(undefined, undefined)).ok, false);
  assert.equal((await assign('登录页', '*')).ok, false);
  assert.equal(delivered.length, 0);
  assert.equal((await assign('光球', '灵犀')).ok, true);
  assert.equal(delivered[0].projectPath, projects[0].path);
  assert.match(delivered[0].reference, /紫色光球/);
  console.log('PASS DSH sessions, source isolation, ambiguity, budget and dispatch');
} finally {
  await memory.close();
  await store.flush();
  // Windows 的异步 Git 快照可能仍将临时项目目录作为 cwd。
  await fs.promises.rm(root, { recursive: true, force: true, maxRetries: 8, retryDelay: 100 });
}
