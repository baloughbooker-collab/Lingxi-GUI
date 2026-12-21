// T-13 离线破坏性探针：口令蓄水池（cue）+ 原样负载隔离（verbatim payload）。
// 不连网、不起 Electron、不碰真实凭据：假 Provider + 假 Adapter 断言内部契约。
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

// 产物一律落在 %TEMP%：探针跑完即清理，仓库不留痕
const OUT_DIR = process.env.T13_PROBE_OUT ?? path.join(os.tmpdir(), 'lingxi-t13-probe');
fs.mkdirSync(OUT_DIR, { recursive: true });

// 探针可整体拷到 %TEMP% 里跑：仓库根用 T13_PROBE_ROOT 指定，esbuild 也从仓库 node_modules 取
const ROOT = process.env.T13_PROBE_ROOT
  ? path.resolve(process.env.T13_PROBE_ROOT)
  : path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const { build } = createRequire(path.join(ROOT, 'package.json'))('esbuild');

async function bundle(entry, name) {
  const out = `${OUT_DIR}/${name}.mjs`;
  await build({
    entryPoints: [path.join(ROOT, entry)],
    bundle: true,
    platform: 'node',
    format: 'esm',
    outfile: out,
    logLevel: 'silent',
    external: ['electron'],
  });
  return import(pathToFileURL(out).href);
}

const failures = [];
const check = (name, ok, detail = '') => {
  console.log(`${ok ? 'PASS' : 'FAIL'} ${name}${detail ? ' — ' + detail : ''}`);
  if (!ok) failures.push(name);
};

// ─────────────────────────────────────────────────────────────
// 第一部分：口令结束蓄水池
// ─────────────────────────────────────────────────────────────
const { LingxiOrchestrator } = await bundle('electron/main/orchestrator.ts', 'orchestrator-t13');

class FakeProvider extends EventEmitter {
  id = 'fake';
  config = null;
  prompts = [];
  toolResults = [];
  commits = 0;
  responses = 0;
  connected = false;
  async connect(config) {
    this.config = config;
    this.connected = true;
  }
  async disconnect() {
    this.connected = false;
  }
  isConnected() {
    return this.connected;
  }
  updateTurnDetection(mode) {
    this.turnDetection = mode;
  }
  sendAudioChunk() {}
  sendTextPrompt(text) {
    this.prompts.push(text);
    this.responses += 1;
  }
  submitToolResult(callId, json) {
    this.toolResults.push({ callId, json });
  }
  /** 只提交转写：绝不 response.create */
  commitAudioOnly() {
    this.commits += 1;
  }
  commitAudioAndRespond() {
    this.commits += 1;
    this.responses += 1;
  }
  interrupt() {}
}

const provider = new FakeProvider();
const orchestrator = new LingxiOrchestrator({
  loadConfig: () => ({
    dashscopeApiKey: 'test-key',
    voice: 'Tina',
    silenceTimeoutSec: 0,
    activeProjectId: 'p1',
    projects: [{ id: 'p1', name: 'lingxi-agi', aliases: [], path: 'G:/x', defaultAgent: 'dsh' }],
  }),
  memory: { buildGreetingSystemPrompt: () => 'prompt', appendSessionSummary: () => {} },
  createProvider: () => provider,
  send: () => {},
  onChange: () => {},
  persistTranscripts: () => {},
  tools: [{ name: 'assign_coding_task', description: 'd', parameters: { type: 'object' } }],
  onToolCall: (_callId, _name, _args, respond) => respond(JSON.stringify({ ok: true })),
});

await orchestrator.startSession({});
orchestrator.setVoiceInputMode('cue');

check('cue 模式生效', orchestrator.getVoiceInputMode() === 'cue' && orchestrator.isCueMode() === true);
check('cue 模式 turn_detection=manual', provider.turnDetection === 'manual', String(provider.turnDetection));

/** 模拟一段真实语音：20ms/包，有声包 RMS 足够，静音包 RMS=0 */
function feedSpeech(packets = 20) {
  const loud = Buffer.alloc(320 * 2);
  for (let i = 0; i < 320; i += 1) loud.writeInt16LE(i % 2 === 0 ? 8000 : -8000, i * 2);
  const b64 = loud.toString('base64');
  for (let i = 0; i < packets; i += 1) orchestrator.handleUserAudioChunk(b64);
}
function feedSilence(packets = 3) {
  const silent = Buffer.alloc(320 * 2).toString('base64');
  for (let i = 0; i < packets; i += 1) orchestrator.handleUserAudioChunk(silent);
}

// 连续 3 段转写（无结束口令）：sendTextPrompt 必须 === 0，cueDraft 正确拼接
provider.emit('transcript', 'user', '把 lingxi 的灵动岛改成四态', true);
check('第 1 段蓄水后未派单', provider.prompts.length === 0, `prompts=${provider.prompts.length}`);
check('第 1 段进入 cueDraft', orchestrator.getCueDraft().includes('灵动岛'), orchestrator.getCueDraft());

provider.emit('transcript', 'user', '然后加上任务计时', true);
provider.emit('transcript', 'user', '最后补一个粒子动效', true);
check(
  '连续 3 段无口令：模型调用数 === 0',
  provider.prompts.length === 0,
  `prompts=${provider.prompts.length}`,
);
const draft3 = orchestrator.getCueDraft();
check(
  '3 段草稿按序拼接',
  draft3.indexOf('灵动岛') < draft3.indexOf('任务计时') && draft3.indexOf('任务计时') < draft3.indexOf('粒子动效'),
  draft3,
);
check('蓄水期间 cuePending 为真', draft3.length > 0);

// 音频上行只 commit 不 response.create
feedSpeech(20);
feedSilence(3);
await new Promise((r) => setTimeout(r, 1400));
check('静音 1.2s 后只 commit 音频缓冲', provider.commits >= 1, `commits=${provider.commits}`);
check('commitAudioOnly 绝不触发 response.create', provider.prompts.length === 0, `prompts=${provider.prompts.length}`);

// 末句含「完成了」：剥离尾词 + 合并整段 + 清空缓冲
provider.emit('transcript', 'user', '就按这个方案去做，完成了。', true);
const merged = provider.prompts[0] ?? '';
check('命中结束口令才派单', provider.prompts.length === 1, `prompts=${provider.prompts.length}`);
check('剥离口令尾词「完成了」', !merged.includes('完成了') && !merged.includes('完成了。'), merged);
check('合并整段蓄水内容', merged.includes('灵动岛') && merged.includes('任务计时') && merged.includes('粒子动效'), merged);
check('提交后 cueDraft 清空', orchestrator.getCueDraft() === '', `draft="${orchestrator.getCueDraft()}"`);

// 取消口令：清零不派单
const before = provider.prompts.length;
provider.emit('transcript', 'user', '写一个爬虫', true);
provider.emit('transcript', 'user', '算了重来', true);
check('取消口令不派单', provider.prompts.length === before, `prompts=${provider.prompts.length}`);
check('取消口令清空草稿', orchestrator.getCueDraft() === '', `draft="${orchestrator.getCueDraft()}"`);

// 手动提交 / 手动清空
provider.emit('transcript', 'user', '手动提交的草稿', true);
const manualBefore = provider.prompts.length;
check('手动 commitCueDraft 返回 true', orchestrator.commitCueDraft() === true);
check('手动提交触发一次派单', provider.prompts.length === manualBefore + 1);
check('手动提交后草稿清空', orchestrator.getCueDraft() === '');
check('空草稿 commitCueDraft 返回 false', orchestrator.commitCueDraft() === false);
provider.emit('transcript', 'user', '要被清空的草稿', true);
check('手动 clearCueDraft 返回 true', orchestrator.clearCueDraft() === true);
check('手动清空后不派单', provider.prompts.length === manualBefore + 1);

// 自由说模式不受影响：user 转写直接进字幕、不进蓄水池
orchestrator.setVoiceInputMode('vad');
const vadPrompts = provider.prompts.length;
provider.emit('transcript', 'user', '自由说模式下这句话直接进对话', true);
check('vad 模式不吞 user 转写', orchestrator.getCueDraft() === '');
check('vad 模式不自动派单', provider.prompts.length === vadPrompts);
check('vad 模式 turn_detection 恢复 semantic_vad', provider.turnDetection === 'semantic_vad', String(provider.turnDetection));

await orchestrator.stopSession('测试结束');

// ─────────────────────────────────────────────────────────────
// 第二部分：原样负载隔离与派单保真
// ─────────────────────────────────────────────────────────────
const { TaskRunner } = await bundle('electron/main/task-runner.ts', 'task-runner-t13');

const started = [];
const boardNotes = [];
const fakeAdapter = {
  async startTask(input) {
    started.push(input);
    return { ok: true };
  },
  async respondApproval() {
    return { ok: true };
  },
  async cancelTask() {
    return { ok: true };
  },
};

const runner = new TaskRunner({
  loadConfig: () => ({
    dashscopeApiKey: 'test-key',
    voice: 'Tina',
    silenceTimeoutSec: 0,
    activeProjectId: 'p1',
    projects: [{ id: 'p1', name: 'lingxi-agi', aliases: [], path: 'G:/x', defaultAgent: 'dsh' }],
  }),
  adapter: fakeAdapter,
  bot: () => {},
  note: () => {},
  speak: () => {},
  onChange: () => {},
  onBoardUpdate: (payload) => boardNotes.push(payload),
  resolveDefaultTarget: () => ({ group: '灵犀AGI开发组', mentions: ['灵犀主程'] }),
});

const PAYLOAD = `请把下面这段原样写入 D:\\tmp\\note.txt：
"第一行：不要改我
第二行： 保留两个空格  与   全角标点，
第三行：emoji 🎯 与 <tag> 与 \`反引号\` 都必须原样"`;

let responded = null;
runner.assign('把用户给的这段话原样写入文件', (json) => {
  responded = JSON.parse(json);
}, { verbatimContent: PAYLOAD });

await new Promise((r) => setTimeout(r, 60));

const sent = started[0]?.instruction ?? '';
check('派单确实调用了 adapter.startTask', started.length === 1, `calls=${started.length}`);
check('任务文本包含原样负载标题', sent.includes('【原样写入内容（严禁改写或缩略）】'), sent.slice(0, 80));
check('原样负载一字不差出现在任务文本中', sent.includes(PAYLOAD));
check('负载里的换行/空格/全角标点/emoji 未被压缩', sent.includes('第二行： 保留两个空格  与   全角标点，') && sent.includes('emoji 🎯'));
check('任务文本 = 指令 + 换行 + 标题 + 换行 + 原样负载', sent === `把用户给的这段话原样写入文件\n【原样写入内容（严禁改写或缩略）】\n${PAYLOAD}`);
check('看板卡片 note 同样写入原样负载', (boardNotes[0]?.note ?? '').includes(PAYLOAD));
check('工具回执 ok', responded?.ok === true, JSON.stringify(responded));

// 无负载时不追加任何标题（零污染）
started.length = 0;
runner.cancel();
let responded2 = null;
runner.assign('跑一次 typecheck', (json) => {
  responded2 = JSON.parse(json);
});
await new Promise((r) => setTimeout(r, 60));
const plain = started[0]?.instruction ?? '';
check('无 verbatimContent 时任务文本不被污染', plain === '跑一次 typecheck', plain);
check('无负载时看板 note 无原样标题', !(boardNotes[boardNotes.length - 1]?.note ?? '').includes('原样写入内容'));
check('无负载派单 ok', responded2?.ok === true);

console.log('');
if (failures.length > 0) {
  console.log(`T13 PROBE FAILED: ${failures.length} 项未通过 -> ${failures.join(', ')}`);
  process.exitCode = 1;
} else {
  console.log('T13 PROBE PASSED: 全部断言通过');
}
