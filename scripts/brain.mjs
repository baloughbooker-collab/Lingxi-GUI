import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { transformSync } from 'esbuild';

const root = fileURLToPath(new URL('../', import.meta.url));
const data = path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'lingxi-agi');
const config = path.join(data, 'brain.json');
const groupName = '灵犀AGI开发组';
const presets = {
  agy: { command: 'agy', args: ['-i', '{prompt}'], family: 'gemini' },
  codex: { command: 'codex', args: ['{prompt}'], family: 'gpt' },
};

function settings() {
  if (!fs.existsSync(config)) return {};
  const value = JSON.parse(fs.readFileSync(config, 'utf8').replace(/^\uFEFF/, ''));
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('brain.json 格式错误');
  return value;
}

function profile(profiles, name) {
  if (!Object.hasOwn(profiles, name)) throw Error('未知总控 ' + name);
  const p = profiles[name];
  if (!p || typeof p.command !== 'string' || !p.command.trim() || !Array.isArray(p.args)
      || !p.args.every(a => typeof a === 'string') || !p.args.includes('{prompt}')
      || typeof p.family !== 'string' || !p.family.trim()) throw Error('总控配置缺少 command、args 中的 {prompt} 或 family');
  if (/glm|deepseek|智谱|深度求索/i.test(p.family.replace(/[\s_-]/g, ''))) throw Error('总控与主程或质检模型家族冲突');
  return p;
}

async function launch(p, task, name) {
  const prompt = [
    '你是灵犀开发组总控。先读 docs/TEAM_PROTOCOL.md 和 .agents/skills/lingxi-orchestration/SKILL.md。',
    '确认实际模型家族为 ' + p.family + '，与主程、质检隔离。先用 node scripts/brain.mjs status 和 history 检查交接。',
    '按工单流程用 node scripts/brain.mjs send 灵犀主程 "任务" 派单，按 runId 跟进，完成后单独派灵犀质检。',
    task,
  ].join('\n');
  const child = spawn(p.command, p.args.map(a => a === '{prompt}' ? prompt : a), {
    cwd: root, stdio: 'inherit', shell: false, env: { ...process.env, LINGXI_CONTROLLER: name },
  });
  await new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', code => { process.exitCode = code ?? 1; resolve(); });
  });
}

async function connect() {
  // 直接复用桌面端的本地回环校验、凭据发现和 DSH 协议，无需先构建 Electron。
  const source = fs.readFileSync(path.join(root, 'electron/main/agent/ds-bot-client.ts'), 'utf8');
  const { code } = transformSync(source, { loader: 'ts', format: 'esm' });
  const { DsBotClient } = await import('data:text/javascript;base64,' + Buffer.from(code).toString('base64'));
  const client = DsBotClient.create(data);
  if (!client) throw Error('未找到本机 DSH 接口或令牌');
  return client;
}

function save(state) {
  fs.mkdirSync(data, { recursive: true });
  const temp = config + '.' + process.pid + '.tmp';
  fs.writeFileSync(temp, JSON.stringify(state, null, 2));
  fs.renameSync(temp, config);
}

async function main([action = 'list', target, ...rest]) {
  const state = settings();
  const profiles = { ...presets, ...state.profiles };
  const name = state.active ?? 'agy';
  if (action === 'desktop') {
    if (target) throw Error('桌面任务由用户逐项选择，不能预设主脑');
    return { desktop: null, choice: 'per-task', config };
  }
  if (action === 'list') return { desktop: null, active: name, available: Object.keys(profiles), config };
  if (action === 'use') {
    profile(profiles, target);
    save({ ...state, active: target });
    return { active: target, config };
  }
  const p = profile(profiles, name);
  if (action === 'start') return launch(p, [target, ...rest].join(' ').trim() || '等待用户输入，不主动派单。', name);
  if (!['status', 'history', 'run', 'send'].includes(action)) throw Error('支持 desktop、list、use、start、status、history、run、send');
  const client = await connect();
  if (action === 'run') {
    if (!target) throw Error('缺少 runId');
    return client.getRun(target);
  }
  const groups = (await client.listGroups()).filter(g => g.name === groupName);
  if (groups.length !== 1) throw Error('开发组不存在或重名');
  const [group] = groups;
  if (action === 'status') return { active: name, family: p.family, group: group.name, busy: group.busy, members: group.members?.map(m => m.name) };
  if (action === 'history') return client.readGroupMessages(group.id);
  if (process.env.LINGXI_CONTROLLER && process.env.LINGXI_CONTROLLER !== name) throw Error('总控已切换，请结束旧会话');
  if (group.busy !== false) throw Error('开发组忙或状态未知');
  const text = rest.join(' ').trim();
  if (!text || !['灵犀主程', '灵犀质检'].includes(target) || !group.members?.some(m => m.name === target)) {
    throw Error('请指定灵犀主程或灵犀质检及任务内容');
  }
  const run = await client.sendToGroup({ group: group.id, mentions: [target], text, wait: 0 });
  if (!run?.runId) throw Error('没有收到 runId，请先查 history，避免重复派单');
  // With wait=0 even completed may only acknowledge the group post.
  const rejected = ['failed', 'stopped', 'cancelled', 'canceled'].includes(run.status);
  return { runId: run.runId, status: rejected ? run.status : 'awaiting_reply',
    dispatchStatus: run.status ?? 'unknown', deliveryConfirmed: false };
}

main(process.argv.slice(2)).then(result => {
  if (result !== undefined) console.log(JSON.stringify(result, null, 2));
}).catch(error => {
  console.error(error.status ? 'DSH HTTP ' + error.status : error.message);
  process.exitCode = 1;
});
