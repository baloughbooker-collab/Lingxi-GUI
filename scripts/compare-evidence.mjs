import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
const require = createRequire(import.meta.url);
const { getEncoding } = require('../node_modules/.cache/lx-tools/node_modules/js-tiktoken');
const enc = getEncoding('o200k_base');
const mod = { exports: {} };
new Function(
  'module',
  'exports',
  'require',
  buildSync({
    stdin: {
      contents: ['store/evidence', 'store/memory-store', 'store/harness-memory']
        .map((f) => "export * from './electron/main/" + f + "'")
        .join('\n'),
      resolveDir: process.cwd(),
    },
    platform: 'node',
    format: 'cjs',
    bundle: true,
    write: false,
    external: ['@deepseek-ai/*', 'electron'],
  }).outputFiles[0].text,
)(mod, mod.exports, require);
const { MemoryStore, HarnessMemory, EvidenceStore, projectKey } = mod.exports;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lx-evidence-'));
const project = { name: '灵犀', id: 'p1', path: dir, aliases: [] };
const cfg = { projects: [project], activeProjectId: 'p1' };
const store = new MemoryStore(dir);
const index = new HarnessMemory(store, () => cfg);
const ev = new EvidenceStore(dir);
// 逐段取自项目讨论的用户原话。没有时间戳，用原有顺序标号，不推断助手说过什么。
const quotes = [
  '我现在想把本地这个接口调成可以切换的那种，不一定要主脑是反重力，换成别的，别的换成 ChatGPT啊，或者是别的东西都可以，就是我想要的那种即插即用的那种，就是接口会改的那种，不是说锁死的。',
  '现在暂时 DeepSeek Harness 不作为我桌面的手了，就是干活的。你主要是交给 CodeS，但是 DeepSeek Harness 也不能丢，它负责是什么呢？就是，嗯，我不知道怎么讲，就是我有一些脏活累活的话，就要丢给 DeepSeek Harness 干，但是这个活我也分不清楚，所以我需要的是 CodeS 去大脑，CodeS 大脑来进行分析，哪些活是你干的，或者是反重力大脑，哪些活是 DeepSeek 干的，要分下去，而不是全部都给大脑去干。',
  '我也讲不清楚脏活累活是什么样子的边界，也不知道大脑干活的边界是什么，是根据项目来的，不能够把所有的活丢给 DeepSeek Harness 干，这是不对的。目前灵犀它有这个弊端，就是所有的活都丢给 DeepSeek Harness 去干，这是完全错误的，一定是要有分派的。',
  '我刚才给你的视频不准不准。',
  '我倾向于C，因为简单的它灵犀它只是一个简单的交流，日常交流就够了。涉及到这些，比如说要做一个电商网站这种项目级别的，专业级别的，技术级别的，肯定是要交给 Codex或者是反重力这种主脑来执行的。然后这边是怎么样反馈给我想要的是这个东西。不能够等很久才回复。应该是及时聊天的这种。所以这个一定要打通它',
  '完整的报告的话我选择C，完整的报告的话是保存到是在看板里面，我自己点进去看的。但是我需要这里有个交互，就是当这个任务完成之后，比如说我在等它这个结果的时候，它给我简短汇报了之后，是可以弹窗的，弹出看板或者是什么东西，就是有这样子。这毕竟它是我的个人助理嘛。就是我关心的东西肯定是优先处理的，要的是这个东西',
  '说实话我更倾向于C，但是C这里有一个很严重的问题就是根据上下文自动判断这个是想法很理想，现实很骨感。这个上下文一多，这个智能体不就傻了吗？',
  '结果呢，最后的结果就是它比一般的这种逐行逐字的看上下文的话，省第一手token，省token。第二，快速。我想要的是这种，快速的，简单的又节省token的，而不是复杂的，因为智能体就是快速反应。',
  '你记住你不能迎合，迎合我来给出答案。这是坚决不允许迎合的，附和我。',
  '这里让谁带队这里的话是要谈卡片或者是什么样的一个形式？是让灵犀谈给我，让我去选二选一。不要自主判断。因为这个东西还是需要我来执行，比如说我扣代使用活动会用扣代。反正有活动会反重力或者是反重力适合做前端会用它。扣袋是适合做代码，我就用它做代码。它没有自己的选择权利。权利在我这里，然后它可以给我意见。这个是可以的,',
  '我想看看。他那跟我谈看板我我说等我我现在在忙在忙，晚点再看然后他收起来收起来。等什么我说的什么时间点再告诉我，或者是某一个时间段提醒我，还是什么样。就是我现要这样子比较自然嘛',
];
const tests = [
  ['为什么要换接口', '本地', '不是说锁死的', 1],
  ['为什么保留协作者', '也不能丢', '脏活累活', 2],
  ['为什么不把活全分出去', '弊端', '所有的活都丢给', 3],
  ['为什么想做检索', '逐行逐字', '快速反应', 8],
  ['为什么要亲自选主脑', '带队', '反重力适合做前端', 10],
  ['现在谁决定带队', '带队', '权利在我这里', 10],
  ['完整报告放哪里', '完整的报告', '看板里面', 6],
  ['项目级网站交给谁', '电商网站', '反重力这种主脑', 5],
  ['日常回答能等很久吗', '等很久', '及时聊天', 5],
  ['忙的时候怎么处理', '晚点再看', '收起来', 11],
  ['视频不准确是谁说的', '视频', '不准不准', 4],
  ['谁明确允许给选人建议', '带队', '给我意见', 10],
  ['是谁反对迎合', '迎合', '坚决不允许', 9],
  ['谁提出优先关心的事', '我关心', '优先处理', 6],
  ['谁提出时间段提醒', '晚点再看', '时间段提醒我', 11],
];
const count = (s) => enc.encode(s).length;
const rows = [];
try {
  for (const [i, q] of quotes.entries()) {
    const stamp = Date.UTC(2000, 0, 1, 0, i);
    ev.add(project, '需求讨论', 'Q' + (i + 1), 'user', q, stamp);
    const short = q.length > 60 ? q.slice(0, 60) + '…' : q;
    store.appendSessionSummary({
      timestamp: new Date(stamp).toISOString(),
      repo: projectKey(dir),
      project: project.name,
      summary: '用户：' + short,
      outcome: 'chat',
    });
  }
  for (const [i, [question, topic, needle, n]] of tests.entries()) {
    for (const mode of ['A', 'B']) {
      const start = performance.now();
      const res = mode === 'A' ? await index.recall({ topic }) : ev.recall(cfg, project, topic, question);
      const elapsed = performance.now() - start;
      const m = res.matches.find((r) => r.text.includes(needle));
      const ok = !!m && (i < 10 || m.role === 'user' || m.text.startsWith('用户：'));
      const cite = !!m && m.source === 'Q' + n && quotes[n - 1].includes(m.text);
      const input = count(question + ' ' + topic);
      const output = count(JSON.stringify(res));
      rows.push({ question, topic, n, mode, ok, cite, input, output, elapsed });
    }
  }
  const lines = [
    '# 记忆回查实测',
    '',
    '## 范围与限制',
    '',
    '本机旧字幕只有 10 条用户发言，缺少这 15 个问题与旧摘要一一对应的完整原文。旧库配对样本标为缺样。以下使用本次真实需求对话的 11 段原话离线回放，每类 5 问。Q 编号表示片段顺序，模拟时间只用于排序。未将私人档案发送给模型。',
    '',
    'A 按现有聊天摘要保留首条用户发言前 60 字，再用现有 Harness 搜索。每段独立成一会话，没有配对的助手末句，未补写。B 搜索原文并取邻近发言，给出说话人和 Q 编号。两组使用同一主题。命中表示返回的目标段直接含有答案短语，归属题还要能识别用户身份。这是检索证据充分性，不能等同模型回答正确率。',
    '',
    '输入为问题和检索词，输出为返回的 JSON。用 o200k_base 分词，非语音模型实际扣费。时间含本地检索与首次建索引，不含模型推理。原话中没有同主题明确撤销并重新确认的配对反例，旧结论误用列均标为缺样。另用合成的新旧折扣、助手建议、撤销规则跑隔离回归。',
    '',
  ];
  for (const mode of ['A', 'B']) {
    const g = rows.filter((r) => r.mode === mode);
    lines.push(
      '- ' +
        mode +
        ' 路径命中 ' +
        g.filter((r) => r.ok).length +
        '/15，可回到原文 ' +
        g.filter((r) => r.cite).length +
        '/15，平均 ' +
        (g.reduce((a, b) => a + b.elapsed, 0) / g.length).toFixed(2) +
        ' ms，合计输入 ' +
        g.reduce((a, b) => a + b.input, 0) +
        '、输出 ' +
        g.reduce((a, b) => a + b.output, 0) +
        ' tokens。',
    );
  }
  lines.push(
    '',
    '保留摘要用于接续。仅在追问依据、现行规则、确认人或明确引用时回查。原文查得更多，也更长，不能把它当成一律省 token 的方案。',
    '',
    '|问题|组|命中|可核对|旧结论误用|毫秒|输入|输出|',
    '|---|---|---|---|---|---:|---:|---:|',
  );
  for (const r of rows)
    lines.push(
      '|' +
        [
          r.question,
          r.mode,
          r.ok ? '是' : '否',
          r.cite ? 'Q' + r.n : '否',
          '缺样',
          r.elapsed.toFixed(2),
          r.input,
          r.output,
        ].join('|') +
        '|',
    );
  lines.push('', '## 本轮出处', '', '下列内容均是本轮用户发言节选，未标明的关键信息不能自动升级为长期偏好。', '');
  quotes.forEach((q, i) => lines.push('**Q' + (i + 1) + '** ' + q, ''));
  fs.writeFileSync('docs/reports/记忆回查.md', lines.join('\n'));
  console.log(lines.filter((s) => s.startsWith('- ')));
} finally {
  ev.close();
  await index.close();
  fs.rmSync(dir, { recursive: true, force: true });
}
