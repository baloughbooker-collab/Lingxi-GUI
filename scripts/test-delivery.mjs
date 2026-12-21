import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { buildSync } from 'esbuild';
import { createRequire } from 'node:module';
import assert from 'node:assert/strict';
import { setImmediate as tick, setTimeout as sleep } from 'node:timers/promises';

const mod = { exports: {} };
new Function(
  'module',
  'exports',
  'require',
  buildSync({
    stdin: {
      contents: [
        'board/desk',
        'board/trello-store',
        'agent/brain-adapter',
        'board/artifact',
        'task-runner',
        'store/evidence',
      ]
        .map((f) => "export * from './electron/main/" + f + "'")
        .join('\n'),
      resolveDir: process.cwd(),
    },
    platform: 'node',
    format: 'cjs',
    bundle: true,
    write: false,
  }).outputFiles[0].text,
)(mod, mod.exports, createRequire(import.meta.url));
const {
  Desk,
  TrelloStore,
  BrainAdapter,
  TaskRunner,
  chosen,
  previewURL,
  previewBundle,
  recoverArtifacts,
  verifyArtifacts,
  EvidenceStore,
  route,
} = mod.exports;
const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-desk-'));
let seq = 0;
const cfg = {
  projects: ['新商城', '旧商城', '工具'].map((name, i) => ({
    name,
    id: 'p' + i,
    path: path.join(dir, 'p' + i),
    aliases: [],
  })),
  activeProjectId: 'p0',
};
const [shop, old, other] = cfg.projects;
for (const p of cfg.projects) fs.mkdirSync(p.path);
const html = '<title>微光咖啡</title><button>加入</button>';
for (const p of cfg.projects) fs.writeFileSync(path.join(p.path, 'index.html'), html);
const waitFor = async (fn) => {
  for (let n = 0; n < 200; n++) {
    if (fn()) return;
    await tick();
  }
  throw Error('timeout waiting for ' + fn);
};
function setup(opts = {}) {
  const root = opts.root || path.join(dir, 'case-' + ++seq),
    logs = [],
    calls = [],
    cards = [],
    delivered = [],
    parts = [],
    pcm = [];
  let now = Date.now(),
    desk;
  const worker = {
    isAvailable: async () => !opts.offline,
    startTask: async (input, emit) => {
      parts.push(input);
      emit(opts.lost ? { type: 'failed', error: '失联' } : { type: 'completed', summary: '整理完毕' });
    },
    cancelTask: async () => {},
  };
  const adapter = new BrainAdapter(worker, async (who, phase, cwd, prompt, signal, trace, onOutput) => {
    calls.push({ who, phase, cwd, prompt });
    trace?.('PID 1001');
    if (!opts.silent) onOutput?.();
    if (opts.hold) await opts.hold;
    if (opts.fail) throw Error('退出码 3');
    if (phase === 'plan')
      return JSON.stringify({ own: '前端和关键业务', worker: opts.worker ?? null, check: '检查购物袋' });
    if (phase === 'execute') return '已做完' + '正确'.repeat(2300) + '报告末尾编号0026';
    return JSON.stringify({
      pass: true,
      files: opts.files ?? ['index.html'],
      summary: '微光咖啡首页已交付。',
      evidence: opts.contradict ? '下单测试失败' : '已核对文件',
      checks: [{ item: '检查购物袋', proof: opts.no ? '下单测试失败' : '点击后数量变为 1', pass: !opts.no }],
    });
  });
  adapter.isAvailable = async (leader) => leader !== opts.missing;
  const runner = new TaskRunner({
    adapter,
    loadConfig: () => cfg,
    bot: () => {},
    speak: () => {},
    onChange: () => {},
    onBoardUpdate: (u) => {
      cards.push(u);
      desk.progress(u);
    },
    onSettle: (info) => desk.settled(info),
    recall: opts.recall,
  });
  desk = new Desk(root, {
    config: () => cfg,
    runner,
    change: () => {},
    tell: (text, voice) => logs.push({ text, voice }),
    arrived: (id) => delivered.push(id),
    open: (id) => pcm.push(id),
    board: (u) => cards.push(u),
    review: () => null,
    now: () => now++,
    preview: async (url, title, thumb) => {
      pcm.push(thumb ? 'thumb' : 'open');
      return thumb ? 'data:demo' : undefined;
    },
  });
  const snap = () => desk.snapshot();
  const first = () => snap().items[0];
  const submit = (text) => desk.request(text, text);
  const choose = (leader, id = first().id) => desk.action({ type: 'choose', leader, id });
  const done = () => waitFor(() => ['failed', 'verified', 'cancelled'].includes(first().state));
  return {
    root,
    runner,
    desk,
    logs,
    calls,
    cards,
    parts,
    delivered,
    pcm,
    first,
    snap,
    submit,
    choose,
    done,
    skip: (n) => (now += n),
  };
}
try {
  for (const s of [
    '我觉得Codex挺好',
    '这次Codex还是反重力',
    '好',
    '推荐一下Codex',
    '先不选反重力',
    '让Codex做可以吗',
    '比如让Codex做',
    '听听建议',
    '用Codex或者反重力',
    '别用Codex',
  ])
    assert.equal(chosen(s, true), undefined, s);
  assert.equal(chosen('这次交给 Codex。'), 'codex');
  assert.equal(chosen('反重力', true), 'agy');
  assert.equal(chosen('Codex', false), undefined);
  assert.equal(chosen('让Codex做另外的任务', true), undefined);
  {
    const resumed=setup();
    resumed.submit('让Codex做首页');
    await resumed.done();
    const prior=resumed.first();
    const card={id:'card-shop',runId:prior.id,updatedAt:51};
    const count=resumed.calls.length;
    cfg.activeProjectId=old.id;
    try {
      assert.equal(resumed.desk.resumePath(card.runId),shop.path);
      assert.equal(resumed.desk.resumeCard({...card,dshRunning:true},'继续工作',shop.path).ok,false);
      assert.equal(resumed.desk.resumeCard(card,'继续工作',old.path).ok,false);
      assert.ok(resumed.desk.resumeCard(card,'让反重力修改首页',shop.path).ok);
      const next=resumed.first();
      assert.equal(next.state,'draft');
      assert.equal(next.parentId,prior.id);
      assert.equal(next.version,prior.version+1);
      assert.equal(next.projectId,prior.projectId);
      assert.equal(resumed.calls.length,count);
      resumed.desk.resumeCard(card,'让反重力修改首页',shop.path);
      assert.equal(resumed.first().id,next.id);
      assert.equal(resumed.snap().items.length,2);
      await resumed.choose('codex');
      await resumed.done();
      assert.equal(resumed.calls.length,count+3);
      assert.equal(resumed.calls.at(-1).cwd,shop.path);
      assert.ok(resumed.calls.at(-1).prompt.includes(prior.id));
      const reopened=setup({root:resumed.root});
      reopened.desk.resumeCard(card,'让反重力修改首页',shop.path);
      assert.equal(reopened.snap().items.length,2);
      assert.equal(reopened.calls.length,0);
      if(process.env.LX_T49)console.log('OBS resume',JSON.stringify({original:prior.projectId,active:old.id,child:next.projectId,parentMatches:next.parentId===prior.id,preChoice:next.state,version:next.version,rowsAfterRepeat:reopened.snap().items.length,newCallsAfterRestart:reopened.calls.length}));
    } finally {cfg.activeProjectId=shop.id}
    let releaseSilent;
    const silent=setup({silent:true,hold:new Promise(r=>releaseSilent=r)});
    silent.submit('让Codex做首页');
    await tick();
    assert.equal(silent.first().state,'starting');
    assert.equal(silent.runner.statusPayload().task.status,'unconfirmed');
    assert.match(silent.desk.verdict(),/尚未收到输出/);
    assert.ok(!silent.cards.some(c=>c.running));
    silent.skip(121000);
    silent.desk.check();
    assert.equal(silent.first().state,'stale');
    const response=await silent.desk.action({type:'cancel',id:silent.first().id});
    assert.doesNotMatch(response.message,/已取消|已停止/);
    releaseSilent();
    await silent.done();
    assert.equal(silent.first().state,'cancelled');
    console.log('PASS T49 PID-only, silence, stop receipt, linked resume, project change and restart deduplication');
  }
  const f = setup();
  assert.equal(f.submit('给商城做一个首页，我在等').ok, true);
  const draft = f.first();
  assert.match(f.desk.control('听听建议').message, /反重力/);
  assert.equal(f.desk.control('好'), null);
  await tick();
  assert.equal(f.calls.length, 0);
  await f.desk.action({ type: 'later', id: draft.id });
  assert.equal((await f.choose('agy')).ok, false);
  assert.equal(f.desk.control('继续选').ok, true);
  const [one, two] = await Promise.all([f.choose('codex'), f.choose('agy')]);
  assert.ok(one.ok && !two.ok);
  await f.done();
  assert.equal(f.first().state, 'verified');
  assert.deepEqual(
    f.calls.map((c) => c.who),
    ['codex', 'codex', 'codex'],
  );
  assert.equal(f.snap().popup.id, draft.id);
  assert.deepEqual(f.pcm, ['thumb']);
  const read = async (item, id) => (await item.desk.action({ type: 'read', id })).report;
  assert.ok((await read(f, draft.id)).entries.some((e) => e.text.endsWith('报告末尾编号0026')));
  const again = setup({ root: f.root });
  assert.equal(again.first().state, 'verified');
  assert.ok((await read(again, draft.id)).entries.some((e) => e.text.endsWith('报告末尾编号0026')));
  assert.equal(again.calls.length, 0);
  assert.ok((await again.desk.action({ type: 'handoff', id: draft.id, text: '修改按钮颜色' })).ok);
  assert.equal(again.first().leader, undefined);
  await again.choose('agy');
  await again.done();
  assert.equal(again.first().parentId, draft.id);
  assert.equal(again.first().version, 2);
  assert.ok(again.calls.every((c) => c.who === 'agy' && c.cwd === shop.path && c.prompt.includes(draft.id)));
  assert.equal((await again.desk.action({ type: 'continue', id: draft.id, text: '去掉标题' })).ok, false);
  again.submit('让Codex做另一个首页');
  await again.done();
  assert.equal(again.submit('接着改商城').ok, false);
  assert.ok(again.submit('商城第二版接着改').ok);
  await again.done();
  assert.equal(again.first().version, 3);
  const fromId = again.first().id;
  assert.equal(
    (await again.desk.action({ type: 'link-work', id: fromId, text: '制作配套目录', workId: other.id })).ok,
    false,
  );
  cfg.activeProjectId = other.id;
  assert.ok((await again.desk.action({ type: 'link-work', id: fromId, text: '制作配套图标页', workId: other.id })).ok);
  assert.equal(again.first().state, 'draft');
  await again.choose('codex');
  await again.done();
  assert.equal(again.first().version, 4);
  assert.equal(again.calls.at(-1).cwd, other.path);
  assert.equal(again.calls.at(-3).phase, 'plan');
  assert.ok(!again.calls.at(-3).prompt.includes('报告末尾编号0026'));
  assert.ok(again.calls.slice(-3).every((c) => !c.prompt.includes('商城第二版接着改')));
  cfg.activeProjectId = shop.id;
  for (const opts of [
    { fail: true },
    { no: true },
    { contradict: true },
    { files: ['missing.ts'] },
    { files: [] },
    { missing: 'codex' },
    { worker: '全权负责整个项目' },
    { worker: '直接实现商城核心功能' },
    { worker: '按清单整理图标', lost: true },
  ]) {
    const t = setup(opts);
    t.submit('让Codex做首页，我在等');
    await t.done();
    assert.equal(t.first().state, 'failed', JSON.stringify(opts));
    assert.ok(!t.cards.some((c) => c.status === 'done'));
    assert.equal(t.pcm.length, 0);
    assert.equal(t.logs.filter((l) => l.voice).length, 1);
    if (opts.missing) assert.equal(t.calls.length, 0);
    if (opts.worker && !opts.lost) assert.equal(t.parts.length, 0);
  }
  const g = setup({ worker: '按清单整理图标' });
  g.submit('让反重力做首页，做好直接打开给我看');
  await g.done();
  assert.equal(g.parts.length, 1);
  assert.equal(g.first().state, 'verified');
  assert.deepEqual(g.pcm, ['open', 'thumb']); // 直接打开时，成品不等待缩略图渲染。
  const q = setup();
  q.submit('让Codex做页面，放看板就好');
  await q.done();
  assert.equal(q.logs.length, 0);
  assert.ok(!q.snap().popup);
  await q.desk.action({ type: 'quiet' });
  q.submit('让Codex做另一个页面，我等着看');
  await q.done();
  assert.equal(q.logs.length, 0);
  assert.ok(!q.snap().popup);
  let release;
  const hold = new Promise((r) => (release = r));
  const t = setup({ hold });
  t.submit('让Codex做首页，我等着看');
  await tick();
  t.skip(121000);
  t.desk.check();
  t.desk.check();
  assert.equal(t.first().state, 'stale');
  assert.equal(t.logs.length, 1);
  const restart = setup({ root: t.root });
  assert.equal(restart.first().state, 'interrupted');
  assert.equal(restart.calls.length, 0);
  const secondRestart = setup({ root: t.root });
  assert.equal(secondRestart.logs.length, 0);
  const previous = t.first().id;
  t.submit('让反重力做另一个页面');
  assert.equal(t.first().state, 'queued');
  await t.desk.action({ type: 'cancel', id: previous });
  release();
  await t.done();
  assert.equal((await read(t, previous)).state, 'cancelled');
  assert.ok(!t.cards.some((c) => c.runId === previous && c.status === 'done'));
  assert.ok(!t.snap().popup);
  assert.equal(t.first().leader, 'agy');
  const boardPath = path.join(dir, 'board');
  const board = new TrelloStore({ dir: boardPath });
  const update = (u) => board.dispatch({ type: 'run-update', ...u });
  update({ runId: draft.id, title: '同名任务', note: '初始说明', status: 'in_progress', running: true });
  const cid = board.snapshot().cards[0].id;
  board.dispatch({ type: 'update-card', id: cid, patch: { note: '自己写的备注' } });
  board.dispatch({ type: 'move-card', id: cid, columnId: 'review', index: 0 });
  update({ runId: draft.id, status: 'done', running: false, note: '系统说明' });
  update({ runId: fromId, title: '同名任务', status: 'done', running: false });
  const firstMatch = board.snapshot().cards.find((c) => c.runId === draft.id);
  assert.equal(firstMatch.note, '自己写的备注');
  assert.equal(firstMatch.columnId, 'review');
  assert.equal(firstMatch.id, cid);
  board.dispatch({ type: 'remove-card', id: cid });
  assert.equal((await read(again, draft.id)).id, draft.id);
  assert.equal((await read(again, fromId)).id, fromId);
  for (let i = 0; i < 239; i++) board.dispatch({ type: 'add-card', title: '占位' + i, columnId: 'todo' });
  assert.equal(update({ runId: 'full', title: '板满', status: 'done' }).ok, false);
  assert.equal((await read(again, draft.id)).state, 'verified');
  const errorCase = setup();
  errorCase.submit('做一个网页');
  const file = path.join(errorCase.root, 'deliveries', errorCase.first().id + '.json.tmp');
  fs.mkdirSync(file);
  assert.equal((await errorCase.choose('codex')).ok, false);
  assert.equal(errorCase.calls.length, 0);
  assert.equal(errorCase.first().unsaved, true);
  fs.rmdirSync(file);
  await errorCase.desk.action({ type: 'retry-save', id: errorCase.first().id });
  assert.equal(errorCase.first().unsaved, undefined);
  const delayed = setup();
  delayed.submit('让Codex做页面');
  await delayed.desk.action({ type: 'cancel', id: delayed.first().id });
  await tick();
  assert.equal(delayed.calls.length, 0);
  const trial = path.join(shop.path, 'trial');
  fs.mkdirSync(path.join(trial, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(trial, 'index.html'), '<link href="shop.css"><script src="bag.js"></script>');
  fs.writeFileSync(path.join(trial, 'shop.css'), 'body{}');
  fs.writeFileSync(path.join(trial, 'bag.js'), 'document.title="preview"');
  fs.writeFileSync(path.join(trial, 'assets', 'item.svg'), '<svg/>');
  const report = '[商城](./trial/index.html)';
  assert.deepEqual(recoverArtifacts(shop.path, report + ' [另一版](index.html)'), []);
  for (const bad of ['../p1/index.html', 'https://example.invalid/index.html', 'missing/index.html']) {
    assert.deepEqual(recoverArtifacts(shop.path, '[商城](' + bad + ')'), []);
  }
  const manifest = recoverArtifacts(shop.path, report);
  const bundle = previewBundle(shop.path, manifest);
  assert.equal(bundle.entry, '/index.html');
  assert.deepEqual([...bundle.files.keys()].sort(), ['/assets/item.svg', '/bag.js', '/index.html', '/shop.css']);
  fs.appendFileSync(path.join(trial, 'bag.js'), '// updated');
  assert.throws(() => previewBundle(shop.path, manifest));
  const reviewBoard = new TrelloStore({ dir: path.join(dir, 'review-board') });
  for (const runId of ['old', 'mine', 'fresh'])
    reviewBoard.dispatch({
      type: 'run-update',
      runId,
      title: '试用',
      status: runId === 'fresh' ? 'review' : 'blocked',
    });
  const getTrial = (id) => reviewBoard.snapshot().cards.find((c) => c.runId === id);
  // A drop at the existing index is a no-op. Exercise a real manual move back to todo.
  reviewBoard.dispatch({ type: 'move-card', id: getTrial('mine').id, columnId: 'doing', index: 0 });
  assert.equal(getTrial('mine').columnId, 'doing');
  reviewBoard.dispatch({ type: 'move-card', id: getTrial('mine').id, columnId: 'todo', index: 0 });
  reviewBoard.alignTrials(new Set(['old', 'mine']));
  assert.equal(getTrial('old').columnId, 'review');
  assert.equal(getTrial('fresh').columnId, 'review');
  assert.equal(getTrial('mine').columnId, 'todo');
  const life = setup();
  life.submit('让Codex做首页');
  await life.done();
  const initial = life.first();
  assert.equal(initial.state, 'verified');
  assert.equal(life.cards.at(-1).status, 'review');
  const decide = (fixture, decision, extra = {}) =>
    fixture.desk.action({
      type: 'decide',
      id: initial.id,
      expectedAt: fixture.first().lastActivityAt,
      decision,
      ...extra,
    });
  assert.equal((await decide(life, 'partial', { parts: ['前端'] })).ok, false);
  assert.equal((await decide(life, 'partial', { parts: ['前端', '前端'], remaining: '后端' })).ok, true);
  assert.equal((await decide(life, 'accept', { expectedAt: initial.lastActivityAt, text: '旧请求' })).ok, false);
  const restarted = setup({ root: life.root });
  assert.deepEqual(restarted.first().acceptedParts, ['前端']);
  assert.equal(restarted.first().remaining, '后端');
  assert.equal((await decide(restarted, 'pause')).ok, true);
  assert.equal((await restarted.desk.action({ type: 'continue', id: initial.id, text: '接着做' })).ok, false);
  assert.equal(restarted.calls.length, 0);
  const lifePath = path.join(dir, 'life');
  const list = new TrelloStore({ dir: lifePath });
  const announce = { type: 'run-update', runId: initial.id, title: initial.title, status: 'review' };
  list.dispatch(announce);
  list.alignDeliveries(restarted.snap().items);
  assert.equal(list.snapshot().cards.length, 0);
  const reload = new TrelloStore({ dir: lifePath });
  assert.equal(reload.snapshot().cards.length, 0);
  assert.equal((await decide(restarted, 'reopen')).ok, true);
  assert.equal(restarted.first().disposition, 'partial');
  reload.alignDeliveries(restarted.snap().items);
  assert.equal(reload.snapshot().cards[0].columnId, 'review');
  assert.equal((await decide(restarted, 'accept')).ok, false);
  assert.equal((await decide(restarted, 'accept', { text: '仅验收前端，后端另立任务' })).ok, true);
  restarted.desk.settled({ taskId: initial.id, outcome: 'failed', result: '延迟到达' });
  const saved = setup({ root: life.root });
  assert.equal(saved.first().disposition, 'accepted');
  assert.equal(saved.first().state, 'verified');
  assert.equal(saved.snap().popup, undefined);
  reload.alignDeliveries(saved.snap().items);
  assert.equal(reload.snapshot().cards[0].columnId, 'done');
  reload.dispatch({ type: 'remove-card', id: reload.snapshot().cards[0].id });
  const removed = new TrelloStore({ dir: lifePath });
  removed.dispatch(announce);
  removed.alignDeliveries(saved.snap().items);
  assert.equal(removed.snapshot().cards.length, 0);
  assert.equal((await decide(saved, 'reopen')).ok, true);
  assert.equal((await decide(saved, 'close')).ok, true);
  assert.equal(setup({ root: life.root }).first().disposition, 'closed');
  console.log('PASS personal acceptance, partial scope, stale events, archive, reopen, deleted cards and restart');
  const safe = verifyArtifacts(shop.path, ['index.html'])[0];
  assert.ok(previewURL(shop.path, safe).startsWith('data:text/html'));
  fs.appendFileSync(path.join(shop.path, 'index.html'), 'change');
  assert.throws(() => previewURL(shop.path, safe));
  for (const file of ['../p1/index.html', 'C:/temp/file', '.env', '.ssh/key'])
    assert.throws(() => verifyArtifacts(shop.path, [file]));
  const ev = new EvidenceStore(dir);
  ev.add(old, 's', '1', 'user', '确认规则：会员折扣，八折');
  ev.add(old, 's', '2', 'assistant', '私有的无关内容');
  assert.equal(ev.recall(cfg, shop, '会员折扣', '用会员折扣').matches.length, 0);
  assert.throws(() => ev.recall(cfg, shop, '会员折扣', '给我讲个笑话', '旧商城'));
  assert.throws(() => ev.recall(cfg, shop, '会员折扣', '给我讲个笑话', '*'));
  const raw = '参考旧商城的会员折扣，修改新商城';
  assert.equal(route(cfg, raw).work, shop);
  const wakeCfg = { ...cfg, projects: [...cfg.projects, { ...other, id: 'voice', name: '灵犀', aliases: [] }] };
  assert.equal(route(wakeCfg, '灵犀帮我做一个页面').work, shop);
  assert.equal(route(wakeCfg, '帮我修改灵犀的页面').work.id, 'voice');
  assert.equal(route(cfg, raw).reference, old);
  const a = ev.recall(cfg, shop, '会员折扣', raw, '旧商城');
  assert.equal(a.matches[0].source, '1');
  assert.ok(!JSON.stringify(a).includes('私有'));
  ev.link(shop, old, '会员折扣');
  assert.equal(ev.recall(cfg, shop, '会员折扣', '会员折扣').matches[0].project, old.name);
  ev.link(shop, old, '会员折扣', true);
  assert.equal(ev.recall(cfg, shop, '会员折扣', '会员折扣').matches.length, 0);
  ev.add(shop, 's', '3', 'user', '确认规则：会员折扣，九折');
  ev.add(shop, 's', '4', 'assistant', '确认规则：会员折扣，八折');
  assert.equal(ev.recall(cfg, shop, '会员折扣', raw, '旧商城').matches[0].source, '3');
  assert.match(ev.original(shop, '会员折扣'), /已确认.*九折/);
  ev.add(shop, 's', '5', 'user', '撤销规则：会员折扣。');
  assert.equal(ev.recall(cfg, shop, '会员折扣', raw, '旧商城').matches[0].status, 'revoked');
  assert.throws(() => route(cfg, '旧商城和新商城一起改'));
  assert.throws(() => route({ ...cfg, projects: [...cfg.projects, { ...old, id: 'old2' }] }, raw));
  const cross = setup({ recall: (topic, from, cwd, raw) => ev.recall(cfg, shop, topic, raw, from) });
  cross.submit(raw);
  await cross.choose('codex');
  await cross.done();
  assert.ok(cross.calls.length);
  assert.ok(cross.calls.every((c) => c.cwd === shop.path && c.prompt.includes('撤销规则')));
  ev.close();
  console.log(
    'PASS manual choice, identity, handoff, approval isolation, reports, latency, late events, focus, artifact integrity, raw evidence and project scope',
  );
  if (process.argv.includes('--latency')) {
    for (const mode of ['offline', 'slow']) {
      let finish;
      const stall = new Promise((r) => (finish = r));
      const metrics = [],
        probes = [];
      for (let i = 0; i < 20; i++) {
        const p = setup({
          offline: mode === 'offline',
          worker: '按清单整理图标',
          hold: mode === 'slow' ? stall : undefined,
        });
        const before = performance.now();
        assert.ok(p.submit('让Codex做一个商城首页').ok);
        metrics.push(performance.now() - before);
        assert.equal(p.calls.length, 0);
        probes.push(p);
      }
      if (mode === 'slow') {
        await sleep(30000);
        assert.ok(probes.every((p) => p.first().state === 'running'));
        finish();
      }
      await Promise.all(probes.map((p) => p.done()));
      assert.ok(probes.every((p) => p.first().state === 'verified'));
      metrics.sort((a, b) => a - b);
      console.log(mode, JSON.stringify({ n: metrics.length, p95: metrics[18], max: metrics[19] }));
      assert.ok(metrics[18] <= 300);
    }
  }
} finally {
  await sleep(350);
  await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 5 });
}
