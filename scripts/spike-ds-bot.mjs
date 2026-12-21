// 灵犀派单走 DS Bot 本地 API 的连通性验证。
// 默认只做只读检查；加 --live 会真的往群里发一条自检消息（会触发群里的 Bot 回复）。
// 用法: node scripts/spike-ds-bot.mjs [--live] [--group 群名] [--mention Bot名]
import { build } from 'esbuild';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';

const cache = 'node_modules/.cache/lingxi-spike';
for (const [entry, out] of [
  ['electron/main/agent/ds-bot-client.ts', 'ds-bot-client.mjs'],
  ['electron/main/agent/ds-bot-adapter.ts', 'ds-bot-adapter.mjs'],
  ['electron/main/board/trello-store.ts', 'trello-store.mjs'],
]) {
  await build({ entryPoints: [entry], bundle: true, platform: 'node', format: 'esm', outfile: `${cache}/${out}`, logLevel: 'silent' });
}
const { DsBotClient, discoverEndpoint } = await import(pathToFileURL(`${cache}/ds-bot-client.mjs`).href);
const { DsBotAdapter } = await import(pathToFileURL(`${cache}/ds-bot-adapter.mjs`).href);
const { TrelloStore } = await import(pathToFileURL(`${cache}/trello-store.mjs`).href);

const failures = [];
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures.push(name);
};

const args = process.argv.slice(2);
const flag = (name) => {
  const index = args.indexOf(name);
  return index >= 0 ? args[index + 1] : undefined;
};
const live = args.includes('--live');
const groupName = flag('--group') ?? '灵犀AGI开发组';
const mention = flag('--mention') ?? '灵犀主程';
const dataDir = process.env.LINGXI_DATA_DIR?.trim() || join(process.env.APPDATA ?? '', 'lingxi-agi');

const endpoint = discoverEndpoint();
check('能发现 DS Bot 本地端点', endpoint !== null, endpoint?.baseUrl ?? 'null');
const client = DsBotClient.create(dataDir);
check('能拿到 token', client !== null, client ? 'ok' : `${dataDir}/ds-bot-token.txt 缺失`);
if (!client) {
  console.log('先跑 node scripts/dsh-bot-token.mjs 签发 token');
  process.exit(1);
}

const health = await client.health();
check('健康检查通过', health.ok === true, `v${health.pluginVersion}`);
const capabilities = await client.capabilities();
check('token 有 message 权限', capabilities.token.scopes.includes('message'), capabilities.token.scopes.join(','));
check(
  'token 没有 approval 权限（灵犀不代批，审批仍回 DSH）',
  !capabilities.token.scopes.includes('approval'),
  capabilities.token.scopes.join(','),
);

const groups = await client.listGroups();
check('群列表可读', groups.length > 0, groups.map((g) => g.name).join('、'));
const group = await client.findGroup(groupName);
check(`能定位群「${groupName}」`, group !== null, group?.id ?? 'null');
if (!group) {
  console.log(failures.length === 0 ? 'ALL PASS' : `FAILED: ${failures.join(', ')}`);
  process.exit(failures.length === 0 ? 0 : 1);
}
const detail = await client.getGroup(group.id);
const memberNames = (detail.members ?? []).map((m) => m.name);
check(`@对象「${mention}」在群里`, memberNames.includes(mention), memberNames.join('、'));

// 群不存在时必须报错并把可选群名告诉用户，而不是静默失败
const missing = new DsBotAdapter({
  dataDir,
  resolveTarget: () => ({ group: '不存在的群', mentions: [mention] }),
});
const missingEvents = [];
await missing.startTask({ taskId: 'spike-missing', projectPath: process.cwd(), instruction: 'x' }, (ev) => missingEvents.push(ev));
const missingFailed = missingEvents.find((ev) => ev.type === 'failed');
check(
  '群不存在时报错且列出可选群',
  Boolean(missingFailed) &&
    missingFailed.error.includes('不存在的群') &&
    groups.some((item) => missingFailed.error.includes(item.name)),
  missingFailed?.error ?? 'no error',
);

if (!live) {
  console.log('（只读检查完成；加 --live 才会真的往群里发消息）');
  console.log(failures.length === 0 ? 'ALL PASS' : `FAILED: ${failures.join(', ')}`);
  process.exit(failures.length === 0 ? 0 : 1);
}

// —— 真实派单 ——
const boardDir = mkdtempSync(join(tmpdir(), 'lingxi-dsbot-board-'));
const board = new TrelloStore({ dir: boardDir });
const adapter = new DsBotAdapter({
  dataDir,
  resolveTarget: () => ({ group: groupName, mentions: [mention] }),
  onRunProgress: (progress) => board.dispatch({ type: 'run-update', ...progress }),
});
const events = [];
const timer = setTimeout(() => {
  console.log('[spike] 超时');
  void adapter.disposeAll().finally(() => process.exit(1));
}, 240000);
const instruction =
  process.env.SPIKE_INSTRUCTION ??
  '灵犀连通性自检：请只回复一句「收到」，不要修改任何文件，也不要派发任务。';
const started = Date.now();
await adapter.startTask({ taskId: `spike-live-${Date.now().toString(36)}`, projectPath: process.cwd(), instruction }, (ev) => {
  events.push(ev);
  console.log(`[event:${ev.type}]`, ev.type === 'progress' ? ev.summary : ev.type === 'completed' ? ev.summary : ev.type === 'failed' ? ev.error : '');
});
clearTimeout(timer);
await adapter.disposeAll();

check('派单有 started 事件', events.some((ev) => ev.type === 'started'));
check('派单有进度事件', events.some((ev) => ev.type === 'progress'), events.filter((ev) => ev.type === 'progress').length + ' 条');
const completed = events.find((ev) => ev.type === 'completed');
const failed = events.find((ev) => ev.type === 'failed');
check('派单跑完并回话', Boolean(completed), completed?.summary ?? failed?.error ?? 'no terminal event');

const cards = board.snapshot().cards;
check('看板立刻有这张派单卡', cards.length === 1 && cards[0].runId !== null, `${cards.length} 卡`);
check('派单卡落在已完成列', cards[0]?.columnId === 'done', cards[0]?.columnId ?? 'null');
check('派单卡带最终进度', Boolean(cards[0]?.dshProgress), cards[0]?.dshProgress ?? '');

// 消息真的进了 DSH 的群聊记录
const history = await client.request?.('GET', `/v1/groups/${group.id}/messages?limit=20`).catch(() => null);
if (history && Array.isArray(history.items)) {
  const hit = history.items.some((item) => JSON.stringify(item).includes('灵犀连通性自检'));
  check('DSH 群聊里能看到这条派单', hit, `${history.items.length} 条`);
} else {
  console.log('（跳过群聊记录校验：/v1/groups/:id/messages 不可读）');
}

rmSync(boardDir, { recursive: true, force: true });
console.log(`[spike] 耗时 ${((Date.now() - started) / 1000).toFixed(1)}s`);
console.log(failures.length === 0 ? 'ALL PASS' : `FAILED: ${failures.join(', ')}`);
process.exit(failures.length === 0 ? 0 : 1);
