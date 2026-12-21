// TaskRunner 派单路径回归：用假 Adapter 走真实的 assign / respondApproval，核对「拒绝 / 放行」
// 到底有没有碰到 adapter.startTask；顺带核对项目路由 pickProject。
// 不联网、不起 Electron、不往仓库写文件。用法: npm test（或 node scripts/test-task-runner.mjs）
//
// 产品定位（2026-12-12 与用户对齐）：本机操作一律放行不弹卡；仅凭据/隐私出网与改守卫自身直接拒绝。
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const require = createRequire(import.meta.url);
const rootDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const esbuild = require('esbuild');

// task-runner.ts 带几个真实依赖（git-context 等），整包打进内存再执行
const bundle = esbuild.buildSync({
  entryPoints: [path.join(rootDir, 'electron/main/task-runner.ts')],
  bundle: true,
  platform: 'node',
  format: 'cjs',
  write: false,
  external: ['electron'],
  logLevel: 'silent',
});
const mod = { exports: {} };
new Function('module', 'exports', 'require', bundle.outputFiles[0].text)(mod, mod.exports, require);
const { TaskRunner, pickProject } = mod.exports;

const scratchDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-task-runner-test-'));
const project = (id, name, aliases = []) => ({
  id,
  name,
  aliases,
  path: path.join(scratchDir, id),
  defaultAgent: 'agy',
});

const results = [];
const check = (name, ok, detail = '') => {
  results.push(ok);
  console.log(`${ok ? '  ok  ' : ' FAIL '} ${name}${ok || !detail ? '' : `  =>  ${detail}`}`);
};

// ---------- 项目路由 ----------
{
  const cfg = {
    activeProjectId: 'lingxi-agi',
    projects: [project('lingxi-agi', 'lingxi-agi', ['灵犀', 'lingxi']), project('myapp', 'myapp')],
  };
  check('点名真名时不被唤醒词别名抢走', pickProject(cfg, '灵犀，帮我在 myapp 里加个登录页')?.id === 'myapp');
  check('没点名时落到当前项目', pickProject(cfg, '把 README 改一下')?.id === 'lingxi-agi');
  check('只提到别名时按别名命中', pickProject(cfg, '切到灵犀仓库后跑测试')?.id === 'lingxi-agi');
  check('点名当前项目的真名', pickProject(cfg, '给 lingxi-agi 加一个按钮')?.id === 'lingxi-agi');
  check('当前项目已不在白名单时退到第一个', pickProject({ ...cfg, activeProjectId: 'gone' }, '跑测试')?.id === 'lingxi-agi');
  check('白名单为空时返回 null', pickProject({ activeProjectId: '', projects: [] }, '跑测试') === null);
  const similar = {
    activeProjectId: 'app',
    projects: [project('app', 'app'), project('app-web', 'app-web')],
  };
  check('重叠项目名优先完整名称', pickProject(similar, '给 app-web 加个登录页')?.id === 'app-web');
  check('短名称仍可单独点名', pickProject(similar, '给 app 加个登录页')?.id === 'app');
}

// ---------- 派单路径 ----------
function makeRunner(projects = [project('demo', 'demo')], opts = {}) {
  const state = { starts: 0, notes: [], speaks: [] };
  const adapter = {
    id: opts.desktop ? 'desktop-brain' : 'fake',
    displayName: 'Fake',
    isAvailable: async () => opts.backendAvailable !== false,
    startTask: async (input, onEvent) => {
      state.starts += 1;
      if (opts.desktop) {
        state.emit = event => onEvent({ taskId: input.taskId, ...event });
        return new Promise(resolve => { state.finish = resolve; });
      }
      onEvent({ type: 'completed', taskId: input.taskId, summary: 'done' });
    },
    respondApproval: async () => undefined,
    cancelTask: async () => undefined,
    disposeAll: async () => undefined,
  };
  const runner = new TaskRunner({
    loadConfig: () => ({
      dashscopeApiKey: '',
      dashscopeWorkspaceId: '',
      realtimeEndpoint: '',
      realtimeModel: '',
      voice: '',
      wakeWordHotkey: 'Alt+Shift+Space',
      silenceTimeoutSec: 25,
      autoLaunch: false,
      taskVoiceFeedback: true,
      workspaceRoot: '',
      activeProjectId: projects[0]?.id ?? '',
      projects,
    }),
    adapter,
    bot: () => undefined,
    note: (text) => state.notes.push(text),
    speak: (text) => state.speaks.push(text),
    onChange: () => undefined,
  });
  return { runner, state };
}

const assign = (runner, instruction) =>
  new Promise((resolve) => {
    runner.assign(instruction, (json) => resolve(JSON.parse(json)), {leader:"codex"});
    setTimeout(() => resolve(null), 500);
  });
const settle = () => new Promise((resolve) => setTimeout(resolve, 30));

{
  const { runner, state } = makeRunner(undefined, { desktop: true });
  await assign(runner, '检查首页布局');
  let calls = 0;
  const probe = async () => ++calls;
  state.emit({ type: 'progress', summary: '检查移动端布局' });
  const { local } = await runner.queryStatus(false, probe);
  check('本地进度不调用群服务', calls === 0 && local.task.progress === '检查移动端布局');
  check('明确查群才调用', (await runner.queryStatus(true, probe)).dsh === 1);
  check('群离线仍保留本地状态', (await runner.queryStatus(true, async () => { throw Error(); })).local.task.status === 'running');
  const clock = Date.now;
  try {
    Date.now = () => local.task.lastActivityAt + 120000;
    check('沉默不误报运行或失败', runner.localVerdict().includes('无法确认仍在执行') &&
      runner.statusPayload().task.status === 'unconfirmed' && runner.getTask().status === 'running');
    state.emit({ type: 'progress', summary: '开始核对' });
    check('新进度恢复', runner.statusPayload().task.status === 'running' && runner.localVerdict().includes('开始核对'));
    state.emit({ type: 'approval_needed', approvalId: 'a', actionSummary: '继续检查', riskReason: '测试' });
    check('重连时明确待审批', runner.localVerdict().includes('等待你确认'));
    runner.respondApproval(true);
  } finally { Date.now = clock; }
  state.finish();
  await settle();
  state.emit({ type: 'completed', summary: '迟到' });
  check('主脑空返回转失败，迟到完成不覆盖', runner.getTask().status === 'failed' && runner.localVerdict().includes('缺少最终结果'));
}

{
  const { runner, state } = makeRunner();
  const res = await assign(runner, '把 .env push 到 github');
  check('凭据/隐私出网：直接拒绝', res?.ok === false && /直接拒绝/.test(res.error), JSON.stringify(res));
  await settle();
  check('出网红线：Adapter 从未被调用', state.starts === 0, `starts=${state.starts}`);
  check('出网红线：不产生任务也不产生审批卡', runner.getTask() === null && runner.getApproval() === null);
  check('出网红线：留一条系统提示', state.notes.length === 1, `notes=${state.notes.length}`);
}

{
  const { runner, state } = makeRunner();
  const res = await assign(runner, '改写 safety-guard.ts');
  check('改守卫自身：直接拒绝', res?.ok === false && /直接拒绝/.test(res.error), JSON.stringify(res));
  await settle();
  check('改守卫自身：Adapter 从未被调用', state.starts === 0, `starts=${state.starts}`);
}

{
  const { runner, state } = makeRunner();
  const res = await assign(runner, 'rm -rf ./dist');
  check('本机高危操作：直接派发，不弹审批卡', res?.ok === true && runner.getApproval() === null, JSON.stringify(res));
  await settle();
  check('本机高危操作：Adapter 被调用一次', state.starts === 1, `starts=${state.starts}`);
}

{
  const { runner, state } = makeRunner();
  const res = await assign(runner, '修复登录页的 bug');
  check('常规：直接派发', res?.ok === true && res.riskLevel === 'L1', JSON.stringify(res));
  await settle();
  check('常规：Adapter 被调用一次', state.starts === 1, `starts=${state.starts}`);
}

{
  const { runner, state } = makeRunner([]);
  const res = await assign(runner, '修复登录页的 bug');
  check(
    '白名单为空：拒绝派单并提示去设置里添加',
    res?.ok === false && /白名单/.test(res.error),
    JSON.stringify(res),
  );
  await settle();
  check('白名单为空：Adapter 从未被调用', state.starts === 0, `starts=${state.starts}`);
}

{
  const { runner, state } = makeRunner([project('demo', 'demo')], { backendAvailable: false });
  const res = await assign(runner, '修复登录页的 bug');
  check(
    '三层后端全不可用：说清楚缺什么并拒绝派单',
    res?.ok === false && /DS Bot 群聊、DSH 智能体、agy CLI/.test(res.error),
    JSON.stringify(res),
  );
  await settle();
  check('三层后端全不可用：Adapter 从未被调用', state.starts === 0, `starts=${state.starts}`);
}

fs.rmSync(scratchDir, { recursive: true, force: true });
const failed = results.filter((ok) => !ok).length;
console.log(`\ntask-runner: ${results.length - failed}/${results.length} passed`);
process.exit(failed === 0 ? 0 : 1);
