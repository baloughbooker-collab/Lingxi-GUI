process.env.LINGXI_TEST_NO_REAL_INPUT = '1';
import assert from 'node:assert/strict';
import path from 'node:path';
import { createRequire } from 'node:module';
import { buildSync } from 'esbuild';

const require = createRequire(import.meta.url);
const root = process.cwd();

function loadTs(relPath) {
  const mod = { exports: {} };
  const code = buildSync({
    entryPoints: [path.join(root, relPath)],
    bundle: true,
    platform: 'node',
    format: 'cjs',
    write: false,
  }).outputFiles[0].text;
  new Function('module', 'exports', 'require', code)(mod, mod.exports, require);
  return mod.exports;
}

const { DispatchEngine, pickLeader } = loadTs('electron/main/agent/dispatch-engine.ts');
const {
  claimVerifier,
  reclaimExpiredLease,
  summarizeVerifyConclusion,
  getCardRevision,
} = loadTs('electron/main/board/card-concurrency.ts');

let passed = 0;
async function test(name, fn) {
  await fn();
  passed += 1;
  console.log(`PASS ${name}`);
}

const bothIdle = [
  { id: 'codex', available: true, busy: false },
  { id: 'agy', available: true, busy: false },
];

await test('1. 动态指派主脑：任务属性优先 + 空闲度兜底 + 用户显式覆盖', () => {
  for (const t of ['code', 'refactor', 'test']) {
    const r = pickLeader(t, bothIdle);
    assert.equal(r.leaderId, 'codex', `expected codex for ${t}`);
    assert.equal(r.source, 'task_type');
  }
  for (const t of ['ui', 'doc', 'plan', 'multimodal']) {
    const r = pickLeader(t, bothIdle);
    assert.equal(r.leaderId, 'agy', `expected agy for ${t}`);
    assert.equal(r.source, 'task_type');
  }
  // 首选忙碌 -> 切空闲路
  const fallbackBusy = pickLeader('code', [
    { id: 'codex', available: true, busy: true },
    { id: 'agy', available: true, busy: false },
  ]);
  assert.equal(fallbackBusy.leaderId, 'agy');
  assert.equal(fallbackBusy.source, 'idle_fallback');

  // 首选不可用 -> 切空闲路
  const fallbackDown = pickLeader('ui', [
    { id: 'codex', available: true, busy: false },
    { id: 'agy', available: false, busy: false },
  ]);
  assert.equal(fallbackDown.leaderId, 'codex');
  assert.equal(fallbackDown.source, 'idle_fallback');

  // 用户显式指定覆盖
  const override = pickLeader('code', bothIdle, 'agy');
  assert.equal(override.leaderId, 'agy');
  assert.equal(override.source, 'override');

  // 全不可用
  const none = pickLeader('code', [
    { id: 'codex', available: false, busy: false },
    { id: 'agy', available: false, busy: false },
  ]);
  assert.equal(none.leaderId, null);
  assert.equal(none.source, 'none_available');
});

await test('2. 主脑常空不阻塞：submitProject 后立即 idle 且可连续接单', () => {
  const progress = [];
  const interrupts = [];
  const engine = new DispatchEngine({
    now: () => 1000,
    onProgress: (e) => progress.push(e),
    onInterrupt: (e) => interrupts.push(e),
  });

  const p1 = engine.submitProject({
    id: 'p1',
    title: '项目一',
    taskType: 'code',
    availability: bothIdle,
    subtasks: [{ id: 's1', title: '子单1' }, { id: 's2', title: '子单2' }],
  });
  assert.equal(p1.ok, true);
  assert.equal(p1.leaderId, 'codex');
  assert.equal(p1.leaderStatus, 'idle');
  assert.equal(engine.getLeaderStatus('codex'), 'idle');
  assert.equal(engine.isAgentBusy('codex'), false);

  const p2 = engine.submitProject({
    id: 'p2',
    title: '项目二',
    taskType: 'refactor',
    availability: bothIdle,
    subtasks: [{ id: 's3', title: '子单3' }],
  });
  assert.equal(p2.ok, true);
  assert.equal(p2.leaderStatus, 'idle');
  assert.equal(engine.getSubtask('s1').parentCardId, 'p1');
  assert.equal(progress.length, 2);
  assert.equal(interrupts.length, 0);
});

await test('3. 多副手并发 + 不重复认领 + 执行完立刻释放去接下一单', () => {
  let t = 1000;
  const engine = new DispatchEngine({ now: () => t });
  engine.submitProject({
    id: 'p1',
    title: '并发测试',
    taskType: 'code',
    availability: bothIdle,
    subtasks: [
      { id: 's1', title: '任务1' },
      { id: 's2', title: '任务2' },
      { id: 's3', title: '任务3' },
    ],
  });

  const c1 = engine.claimSubtaskForExecutor('s1', 'codex');
  const c2 = engine.claimSubtaskForExecutor('s2', 'agy');
  assert.equal(c1.ok, true);
  assert.equal(c2.ok, true);
  assert.equal(engine.isAgentBusy('codex'), true);
  assert.equal(engine.isAgentBusy('agy'), true);

  // 重复认领被拒
  const dup = engine.claimSubtaskForExecutor('s1', 'agy');
  assert.equal(dup.ok, false);
  assert.equal(dup.reason, 'invalid_substate');

  // codex 完成后立刻释放，并立即认领 s3
  t += 500;
  const done1 = engine.onExecutorDone('s1', 'codex', '已完成 s1');
  assert.equal(done1.ok, true);
  assert.equal(done1.executorReleased, true);
  assert.equal(done1.card.subState, 'pending_verify');
  assert.equal(done1.card.executorId, 'codex');
  assert.equal(done1.card.claimedBy, null);
  assert.equal(engine.isAgentBusy('codex'), false);

  const c3 = engine.claimSubtaskForExecutor('s3', 'codex');
  assert.equal(c3.ok, true);
  assert.equal(engine.isAgentBusy('codex'), true);
});

await test('4. 原子禁止自审 + 交叉验证认领', () => {
  const card = {
    id: 'c1',
    columnId: 'review',
    title: '测试卡',
    executorId: 'codex',
    subState: 'pending_verify',
    revision: 2,
    claimedBy: null,
    claimedAt: null,
    updatedAt: 1000,
  };
  const selfRes = claimVerifier(card, 'codex', { now: 1200 });
  assert.equal(selfRes.ok, false);
  assert.equal(selfRes.reason, 'self_verify_forbidden');

  const okRes = claimVerifier(card, 'agy', { now: 1200, leaseDurationMs: 5000 });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.verifierId, 'agy');
  assert.equal(okRes.independentSubSession, false);
  assert.equal(okRes.card.revision, 3);
  assert.equal(okRes.card.leaseExpiresAt, 6200);

  // 引擎层同样拒绝自审
  const engine = new DispatchEngine({ now: () => 2000 });
  engine.submitProject({
    id: 'p1',
    title: '防自审',
    availability: bothIdle,
    subtasks: [{ id: 's1', title: '子单' }],
  });
  engine.claimSubtaskForExecutor('s1', 'codex');
  engine.onExecutorDone('s1', 'codex', 'done');
  const badVerify = engine.onVerifyResult('s1', 'codex', { passed: true, summary: '自审' });
  assert.equal(badVerify.ok, false);
  assert.equal(badVerify.reason, 'self_verify_forbidden');
});

await test('5. 单路可用兜底：独立只读子会话并标记 independentSubSession: true', () => {
  const onlyCodex = [
    { id: 'codex', available: true, busy: false },
    { id: 'agy', available: false, busy: false },
  ];
  const engine = new DispatchEngine({ now: () => 3000 });
  engine.submitProject({
    id: 'p1',
    title: '单路兜底',
    availability: onlyCodex,
    subtasks: [{ id: 's1', title: '子单' }],
  });
  engine.claimSubtaskForExecutor('s1', 'codex');
  engine.onExecutorDone('s1', 'codex', '完成');

  const pick = engine.pickAndClaimVerifier('s1', onlyCodex);
  assert.equal(pick.ok, true);
  assert.equal(pick.verifierId, 'codex');
  assert.equal(pick.independentSubSession, true);
  assert.equal(pick.card.independentSubSession, true);

  const v = engine.onVerifyResult('s1', 'codex', { passed: true, summary: '只读子会话验证通过' });
  assert.equal(v.ok, true);
  assert.equal(v.outcome, 'verified');
  assert.ok(v.acceptanceCard);
});

await test('6. 返工直回原执行者不惊动主脑；满 2 轮后再失败升级主脑裁决', () => {
  const progress = [];
  const interrupts = [];
  const engine = new DispatchEngine({
    now: () => 4000,
    onProgress: (e) => progress.push(e),
    onInterrupt: (e) => interrupts.push(e),
  });
  engine.submitProject({
    id: 'p1',
    title: '返工上限',
    taskType: 'code',
    availability: bothIdle,
    subtasks: [{ id: 's1', title: '关键模块' }],
  });

  // 初始轮（verifyRound 0）失败 -> 第 1 轮返工（verifyRound 1）
  engine.claimSubtaskForExecutor('s1', 'codex');
  engine.onExecutorDone('s1', 'codex', 'v0');
  assert.equal(engine.pickAndClaimVerifier('s1', bothIdle).verifierId, 'agy');
  const r1 = engine.onVerifyResult('s1', 'agy', {
    passed: false,
    summary: '缺少边界检查',
    issues: ['null 未处理'],
  });
  assert.equal(r1.ok, true);
  assert.equal(r1.outcome, 'rework');
  assert.equal(r1.reworkTarget, 'codex');
  assert.equal(r1.card.verifyRound, 1);
  assert.equal(r1.card.subState, 'rework');
  assert.equal(interrupts.length, 0, '第 1 轮返工不得打断主脑');

  // 第 1 轮返工后失败 -> 第 2 轮返工（verifyRound 2）
  engine.claimSubtaskForExecutor('s1', 'codex');
  engine.onExecutorDone('s1', 'codex', 'v1');
  engine.pickAndClaimVerifier('s1', bothIdle);
  const r2 = engine.onVerifyResult('s1', 'agy', {
    passed: false,
    summary: '仍有回归',
    issues: ['超时分支未释放锁'],
  });
  assert.equal(r2.ok, true);
  assert.equal(r2.outcome, 'rework');
  assert.equal(r2.card.verifyRound, 2);
  assert.equal(interrupts.length, 0, '第 2 轮返工不得打断主脑');

  // 满 2 轮（verifyRound === 2）后再失败 -> escalated + needs_decision
  engine.claimSubtaskForExecutor('s1', 'codex');
  engine.onExecutorDone('s1', 'codex', 'v2');
  engine.pickAndClaimVerifier('s1', bothIdle);
  const r3 = engine.onVerifyResult('s1', 'agy', {
    passed: false,
    summary: '仍未通过验收',
    issues: ['锁竞争仍存在'],
  });
  assert.equal(r3.ok, true);
  assert.equal(r3.outcome, 'escalated');
  assert.equal(r3.card.subState, 'escalated');
  assert.equal(interrupts.length, 1);
  assert.equal(interrupts[0].kind, 'needs_decision');
  assert.equal(interrupts[0].subtaskId, 's1');
  assert.equal(interrupts[0].leaderId, 'codex');
  assert.ok(progress.some((e) => e.type === 'rework_requested'));
});

await test('7. 全齐后才合并为唯一 1 张验收卡，仅向主脑派发 1 次汇总事件 + 3 行脱敏结论', () => {
  const interrupts = [];
  const engine = new DispatchEngine({
    now: () => 5000,
    onInterrupt: (e) => interrupts.push(e),
  });
  engine.submitProject({
    id: 'p1',
    title: '双子单项目',
    taskType: 'code',
    availability: bothIdle,
    subtasks: [{ id: 's1', title: '子单A' }, { id: 's2', title: '子单B' }],
  });

  engine.claimSubtaskForExecutor('s1', 'codex');
  engine.onExecutorDone('s1', 'codex', 'A 完成');
  engine.pickAndClaimVerifier('s1', bothIdle);
  const v1 = engine.onVerifyResult('s1', 'agy', {
    passed: true,
    summary: '第1行 sk-1234567890\n第2行 单测通过\n第3行 构建通过\n第4行 多余行',
  });
  assert.equal(v1.acceptanceCard, undefined);
  assert.equal(interrupts.length, 0);
  assert.equal(engine.getLeaderSummaryDispatchCount('p1'), 0);
  const lines = v1.card.verifySummary.split('\n');
  assert.equal(lines.length, 3);
  assert.ok(!v1.card.verifySummary.includes('sk-1234567890'));
  assert.ok(v1.card.verifySummary.includes('[已脱敏]'));

  engine.claimSubtaskForExecutor('s2', 'codex');
  engine.onExecutorDone('s2', 'codex', 'B 完成');
  engine.pickAndClaimVerifier('s2', bothIdle);
  const v2 = engine.onVerifyResult('s2', 'agy', { passed: true, summary: 'B 验证通过' });
  assert.ok(v2.acceptanceCard);
  assert.equal(interrupts.length, 1);
  assert.equal(interrupts[0].kind, 'ready_for_acceptance');
  assert.equal(engine.getLeaderSummaryDispatchCount('p1'), 1);
  assert.deepEqual(v2.acceptanceCard.subtaskIds, ['s1', 's2']);
});

await test('8. 超时租约回收 + 心跳续约 + 旧 board.json 向后兼容', () => {
  let now = 10_000;
  const progress = [];
  const engine = new DispatchEngine({
    now: () => now,
    defaultLeaseMs: 5_000,
    onProgress: (e) => progress.push(e),
  });
  engine.submitProject({
    id: 'p1',
    title: '租约测试',
    availability: bothIdle,
    subtasks: [{ id: 's1', title: '易失联子单' }],
  });
  engine.claimSubtaskForExecutor('s1', 'codex');

  // 4s 时心跳续约，延长至 19_000
  now = 14_000;
  const hb = engine.heartbeat('s1', 'codex', 5_000);
  assert.equal(hb.ok, true);
  assert.equal(hb.leaseExpiresAt, 19_000);

  // 16_000 未超时不回收
  assert.equal(engine.sweepExpiredLeases(16_000).reclaimed.length, 0);
  assert.equal(engine.isAgentBusy('codex'), true);

  // 20_000 超时回收
  now = 20_000;
  const swept = engine.sweepExpiredLeases(now);
  assert.equal(swept.reclaimed.length, 1);
  assert.equal(swept.reclaimed[0].type, 'lease_reclaimed');
  assert.equal(swept.reclaimed[0].previousOwner, 'codex');
  assert.equal(engine.isAgentBusy('codex'), false);
  assert.equal(engine.getSubtask('s1').subState, 'queued');
  assert.equal(engine.getSubtask('s1').claimedBy, null);
  assert.ok(progress.some((e) => e.type === 'lease_reclaimed'));

  // 旧 board.json 卡片缺省全部新字段仍可安全处理
  const legacyCard = { id: 'old-1', title: '旧卡', columnId: 'todo' };
  assert.equal(getCardRevision(legacyCard), 0);
  assert.equal(reclaimExpiredLease(legacyCard, now).reclaimed, false);
  assert.equal(summarizeVerifyConclusion('line1\nline2\nline3\nline4').split('\n').length, 3);
});


import fs from 'node:fs';
import os from 'node:os';

const { TrelloStore } = loadTs('electron/main/board/trello-store.ts');
const { TaskRunner } = loadTs('electron/main/task-runner.ts');

await test('9. Phase 2 接线：TrelloStore 落盘/重读新字段 + 全齐只生成 1 张合并验收卡 + 通过/返工流转', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-dispatch-p2-'));
  try {
    const store1 = new TrelloStore({ dir: tmpDir });
    store1.dispatch({
      type: 'run-update',
      runId: 'sub-1',
      title: '子单 A',
      status: 'in_progress',
      parentCardId: 'proj-42',
      workRole: 'executor',
      executorId: 'codex',
      verifierId: 'agy',
      independentSubSession: false,
      verifyRound: 1,
      subState: 'pending_verify',
      leaseExpiresAt: 999999,
      verifySummary: '第1行 sk-secret123456\n第2行 单测通过',
    });
    store1.dispatch({
      type: 'run-update',
      runId: 'sub-2',
      title: '子单 B',
      status: 'in_progress',
      parentCardId: 'proj-42',
      workRole: 'executor',
      executorId: 'agy',
      subState: 'executing',
    });

    // 重读持久化文件验证全部新字段向后兼容落盘
    const store2 = new TrelloStore({ dir: tmpDir });
    const loadedA = store2.snapshot().cards.find((c) => c.runId === 'sub-1');
    assert.ok(loadedA);
    assert.equal(loadedA.parentCardId, 'proj-42');
    assert.equal(loadedA.workRole, 'executor');
    assert.equal(loadedA.executorId, 'codex');
    assert.equal(loadedA.verifierId, 'agy');
    assert.equal(loadedA.independentSubSession, false);
    assert.equal(loadedA.verifyRound, 1);
    assert.equal(loadedA.subState, 'pending_verify');
    assert.equal(loadedA.leaseExpiresAt, 999999);
    assert.ok(loadedA.verifySummary.includes('[已脱敏]'));
    assert.ok(!loadedA.verifySummary.includes('sk-secret123456'));

    // 子单未全齐 -> 不生成合并验收卡
    const early = store2.ensureAcceptanceCard('proj-42', '合并验收', '尚未全齐');
    assert.equal(early.ok, false);
    assert.equal(early.reason, 'subtasks_pending');

    // 全部 verified -> 生成唯一 1 张合并验收卡
    store2.dispatch({ type: 'run-update', runId: 'sub-1', subState: 'verified', status: 'review' });
    store2.dispatch({ type: 'run-update', runId: 'sub-2', subState: 'verified', status: 'review' });
    const acc1 = store2.ensureAcceptanceCard('proj-42', '合并验收：项目42', '全部通过', ['sub-1', 'sub-2']);
    assert.equal(acc1.ok, true);
    assert.equal(acc1.created, true);
    assert.equal(acc1.card.columnId, 'review');

    const acc2 = store2.ensureAcceptanceCard('proj-42', '合并验收：项目42', '重复触发');
    assert.equal(acc2.ok, true);
    assert.equal(acc2.created, false);
    assert.equal(acc2.card.id, acc1.card.id);

    // 返工流转 r0 -> r1 -> r2 -> escalated
    const rw1 = store2.reworkDispatchCard(acc1.card.id, '补充边界检查');
    assert.equal(rw1.ok, true);
    assert.equal(rw1.escalated, false);
    assert.equal(rw1.card.subState, 'rework');
    assert.equal(rw1.card.verifyRound, 1);
    assert.equal(rw1.card.columnId, 'doing');

    const rw2 = store2.reworkDispatchCard(acc1.card.id, '修复超时');
    assert.equal(rw2.escalated, false);
    assert.equal(rw2.card.verifyRound, 2);

    const rw3 = store2.reworkDispatchCard(acc1.card.id, '仍未通过');
    assert.equal(rw3.escalated, true);
    assert.equal(rw3.card.subState, 'escalated');
    assert.equal(rw3.card.columnId, 'review');

    // 用户点击「通过」正式结单进 done
    const done = store2.acceptDispatchCard(acc1.card.id);
    assert.equal(done.ok, true);
    assert.equal(done.card.columnId, 'done');
    assert.equal(done.card.subState, 'verified');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test('10. Phase 2 接线：TaskRunner 双轨事件分离 + 返工直回执行者不触发打断 + dispose 清理定时器', () => {
  const progress = [];
  const interrupts = [];
  const spoken = [];
  const runner = new TaskRunner({
    loadConfig: () => ({ projects: [{ id: 'p', name: 'demo', path: root, aliases: [], defaultAgent: 'codex' }], activeProjectId: 'p' }),
    adapter: { id: 'mock', displayName: 'mock', isAvailable: async () => true, startTask: async () => {}, respondApproval: async () => {}, cancelTask: async () => {}, disposeAll: async () => {} },
    bot: () => {},
    speak: (s) => spoken.push(s),
    onChange: () => {},
    onProgress: (ev) => progress.push(ev),
    onInterrupt: (ev) => interrupts.push(ev),
  });

  runner.startLeaseSweep(60_000);
  const sub = runner.dispatchEngine.submitProject({
    id: 'p-tr',
    title: 'TaskRunner 闭环',
    taskType: 'code',
    availability: bothIdle,
    subtasks: [{ id: 's-tr-1', title: '子单' }],
  });
  assert.equal(sub.ok, true);
  runner.dispatchEngine.claimSubtaskForExecutor('s-tr-1', 'codex');
  runner.completeSubtask('s-tr-1', 'codex', 'done');
  assert.equal(runner.dispatchEngine.pickAndClaimVerifier('s-tr-1', bothIdle).verifierId, 'agy');
  const rw = runner.submitVerifiedResult('s-tr-1', 'agy', { passed: false, summary: '缺测试', issues: ['missing test'] });
  assert.equal(rw.ok, true);
  assert.equal(rw.outcome, 'rework');
  assert.equal(rw.reworkTarget, 'codex');
  assert.equal(interrupts.length, 0, 'onProgress 与返工不得触发 onInterrupt');
  assert.equal(spoken.length, 0, '静音轨不得触发语音打断');

  runner.dispatchEngine.claimSubtaskForExecutor('s-tr-1', 'codex');
  runner.completeSubtask('s-tr-1', 'codex', 'done v2');
  runner.dispatchEngine.pickAndClaimVerifier('s-tr-1', bothIdle);
  const ok = runner.submitVerifiedResult('s-tr-1', 'agy', { passed: true, summary: '全部通过' });
  assert.equal(ok.ok, true);
  assert.equal(ok.outcome, 'verified');
  assert.equal(interrupts.length, 1);
  assert.equal(interrupts[0].kind, 'ready_for_acceptance');
  assert.ok(progress.length >= 4);
  runner.dispose();
});

const { Desk } = loadTs('electron/main/board/desk.ts');

await test('11. 回归：everydayAction 未匹配桌面操作时不得吞掉 assign_coding_task', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-desk-everyday-'));
  try {
    const boardUpdates = [];
    const runner = new TaskRunner({
      loadConfig: () => ({
        projects: [{ id: 'p1', name: 'Lingxi AGI', path: root, aliases: ['灵犀'], defaultAgent: 'codex' }],
        activeProjectId: 'p1',
      }),
      adapter: {
        id: 'mock',
        displayName: 'mock',
        isAvailable: async () => true,
        startTask: async () => {},
        respondApproval: async () => {},
        cancelTask: async () => {},
        disposeAll: async () => {},
      },
      bot: () => {},
      speak: () => {},
      onChange: () => {},
      onBoardUpdate: (u) => boardUpdates.push(u),
    });
    const desk = new Desk(tmpDir, {
      config: () => ({
        projects: [{ id: 'p1', name: 'Lingxi AGI', path: root, aliases: ['灵犀'], defaultAgent: 'codex' }],
        activeProjectId: 'p1',
      }),
      runner,
      change: () => {},
      tell: () => {},
      board: (u) => boardUpdates.push(u),
      arrived: () => {},
      open: () => {},
      preview: async () => undefined,
      review: () => null,
      // 模拟修复前桌面解析器对非桌面操作句子返回未命中兜底
      everyday: () => ({ ok: false, message: '这句话还没对应到可以核对的电脑操作，没有执行。' }),
    });
    const res = desk.request(
      '帮我检查一下当前仓库的派单引擎里，返工上限是不是 2 轮，然后把结果汇总给我',
      '帮我检查一下当前仓库的派单引擎里，返工上限是不是 2 轮，然后把结果汇总给我',
    );
    assert.ok(
      !res.message.includes('这句话还没对应到可以核对的电脑操作'),
      `desk.request 被未命中桌面动作误拦：${res.message}`,
    );
    assert.equal(res.ok, true, `期望放行进入派单链路，实际：${JSON.stringify(res)}`);
    desk.dispose();
    runner.dispose();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

const { LEADER_ROLE_PROMPT, EXECUTOR_ROLE_PROMPT, VERIFIER_ROLE_PROMPT } = loadTs(
  'electron/main/agent/brain-adapter.ts',
);

await test('12. 保留用户手动选择主脑的 needsLeader 交互', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-needs-leader-'));
  try {
    const runner = new TaskRunner({
      loadConfig: () => ({
        projects: [{ id: 'p1', name: 'Lingxi AGI', path: root, aliases: ['灵犀'], defaultAgent: 'codex' }],
        activeProjectId: 'p1',
      }),
      adapter: {
        id: 'desktop-brain',
        displayName: '本次主脑',
        isAvailable: async () => true,
        startTask: async () => {},
        respondApproval: async () => {},
        cancelTask: async () => {},
        disposeAll: async () => {},
      },
      bot: () => {},
      speak: () => {},
      onChange: () => {},
      onBoardUpdate: () => {},
    });
    const desk = new Desk(tmpDir, {
      config: () => ({
        projects: [{ id: 'p1', name: 'Lingxi AGI', path: root, aliases: ['灵犀'], defaultAgent: 'codex' }],
        activeProjectId: 'p1',
      }),
      runner,
      change: () => {},
      tell: () => {},
      board: () => {},
      arrived: () => {},
      open: () => {},
      preview: async () => undefined,
      review: () => null,
      everyday: () => null,
    });
    const res = desk.request('请帮我排查当前项目的构建警告', '请帮我排查当前项目的构建警告');
    assert.equal(res.ok, true);
    assert.equal(res.needsLeader, true);
    assert.equal(res.dispatched, false);
    desk.dispose();
    runner.dispose();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test('13. 三类角色提示词包含硬边界与严禁自审规则', () => {
  assert.ok(LEADER_ROLE_PROMPT.includes('拆解任务'));
  assert.ok(LEADER_ROLE_PROMPT.includes('禁止亲自下场写代码'));
  assert.ok(LEADER_ROLE_PROMPT.includes('交叉验证'));
  assert.ok(EXECUTOR_ROLE_PROMPT.includes('pending_verify'));
  assert.ok(EXECUTOR_ROLE_PROMPT.includes('立即释放'));
  assert.ok(EXECUTOR_ROLE_PROMPT.includes('禁止越权修改全局目标'));
  assert.ok(VERIFIER_ROLE_PROMPT.includes('executorId !== verifierId'));
  assert.ok(VERIFIER_ROLE_PROMPT.includes('independentSubSession: true'));
  assert.ok(VERIFIER_ROLE_PROMPT.includes('最多 3 行'));
  assert.ok(VERIFIER_ROLE_PROMPT.includes('上限 2 轮'));
  assert.ok(VERIFIER_ROLE_PROMPT.includes('escalated'));
});

await test('14. 真实 TaskRunner -> TrelloStore 派单链路将调度字段写入 board.json', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-board-fields-'));
  try {
    const store = new TrelloStore({ dir: tmpDir });
    const runner = new TaskRunner({
      loadConfig: () => ({
        projects: [{ id: 'p1', name: 'Lingxi AGI', path: root, aliases: ['灵犀'], defaultAgent: 'codex' }],
        activeProjectId: 'p1',
      }),
      adapter: {
        id: 'desktop-brain',
        displayName: '本次主脑',
        isAvailable: async () => true,
        startTask: async (input, emit) => {
          emit({ type: 'accepted', taskId: input.taskId, runId: 'run-demo' });
          emit({ type: 'started', taskId: input.taskId, mentions: ['codex'] });
          emit({ type: 'progress', taskId: input.taskId, actor: 'codex', summary: '进入交叉验证 pending_verify' });
          emit({ type: 'completed', taskId: input.taskId, actor: 'codex', summary: '检查完成，返工上限为 2 轮。' });
        },
        respondApproval: async () => {},
        cancelTask: async () => {},
        disposeAll: async () => {},
      },
      bot: () => {},
      speak: () => {},
      onChange: () => {},
      onBoardUpdate: (u) => store.dispatch({ type: 'run-update', ...u }),
    });

    const assignReply = await new Promise(resolve =>
      runner.assign('核查派单引擎返工上限', resolve, { leader: 'codex', workProject: 'p1' }),
    );
    assert.ok(assignReply && JSON.parse(assignReply).ok === true, 'assign 失败');

    const disk = JSON.parse(fs.readFileSync(path.join(tmpDir, 'board.json'), 'utf8'));
    assert.ok(Array.isArray(disk.cards) && disk.cards.length >= 1, 'board.json 应落盘任务卡');
    const card = disk.cards[0];
    assert.equal(card.subState, 'verified');
    assert.equal(card.workRole, 'verifier');
    assert.equal(card.executorId, 'codex');
    assert.equal(card.verifierId, 'agy');
    assert.equal(card.verifyRound, 0);
    assert.ok(typeof card.verifySummary === 'string' && card.verifySummary.length > 0);
    runner.dispose();
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});


await test('15. 候选看板 IPC 五项操作、版本冲突、禁止强占和落盘重读', () => {
  const { registerBoardAgentIpc } = loadTs('electron/main/board/agent-ipc.ts');
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-agent-ipc-'));
  try {
    const store = new TrelloStore({ dir });
    store.dispatch({ type: 'run-update', runId: 'probe', title: 'probe', status: 'in_progress' });
    const handlers = new Map();
    registerBoardAgentIpc({ handle: (key, fn) => handlers.set(key, fn) }, () => store);
    const invoke = (action, args) => handlers.get('lingxi:board-' + action)({}, args);
    const { id, revision } = invoke('brief').cards[0];
    const req = { id, owner: 'codex', columnId: 'review' };
    assert.equal(invoke('show', { id }).revision, revision);
    for (const action of ['claim', 'transition', 'unclaim']) {
      assert.equal(invoke(action, req).reason, 'expected_revision_required');
    }
    const claim = invoke('claim', { ...req, expectedRevision: revision });
    assert.equal(claim.revision, revision + 1);
    for (const action of ['claim', 'transition', 'unclaim']) {
      assert.equal(invoke(action, { ...req, expectedRevision: revision }).reason, 'revision_conflict');
      assert.equal(invoke(action, { ...req, expectedRevision: claim.revision, owner: 'other', force: true }).ok, false);
    }
    const move = invoke('transition', { ...req, expectedRevision: claim.revision });
    assert.equal(move.revision, revision + 2);
    assert.equal(invoke('unclaim', { ...req, expectedRevision: move.revision }).revision, revision + 3);
    const saved = new TrelloStore({ dir }).boardBrief().cards[0];
    assert.equal(saved.claimedBy, null);
    assert.equal(saved.columnId, 'review');
    assert.equal(saved.revision, revision + 3);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

await test('16. 待验证卡拒绝执行者自领和直接流转，允许另一人认领验证', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-cross-check-'));
  try {
    const store = new TrelloStore({ dir });
    store.dispatch({ type: 'run-update', runId: 'probe', title: 'probe', subState: 'pending_verify', executorId: 'codex' });
    const { id, revision } = store.boardBrief().cards[0];
    const opts = { expectedRevision: revision };
    assert.equal(store.claimCardById(id, 'codex', opts).reason, 'self_verify_forbidden');
    assert.equal(store.transitionCardById(id, 'done', revision, 'codex').reason, 'self_verify_forbidden');
    assert.equal(store.transitionCardById(id, 'done', revision, 'peer').reason, 'verifier_claim_required');
    assert.equal(store.boardBrief().cards[0].revision, revision);
    const claim = store.claimCardById(id, 'peer', opts);
    assert.equal(claim.card.executorId, 'codex');
    assert.equal(claim.card.verifierId, 'peer');
    assert.equal(claim.revision, revision + 1);
    assert.equal(store.claimCardById(id, 'peer', opts).reason, 'revision_conflict');
    assert.equal(store.transitionCardById(id, 'review', claim.revision, 'peer').ok, true);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

const {
  resolveBrainExecutable,
  isValidCodexThreadId,
  formatCodexQueueMessage,
  queueCodexDesktopMessage,
} = loadTs('electron/main/agent/brain-cli.ts');
const { DsBotAdapter, resolveRoleMention, DEFAULT_DS_BOT_ROLE_MENTIONS } = loadTs('electron/main/agent/ds-bot-adapter.ts');

await test('17. Codex Windows 自动发现优先命中带 codex-code-mode-host.exe 的 OpenAI\\Codex\\bin 目录', () => {
  const binRoot = 'C:\\Users\\U\\AppData\\Local\\OpenAI\\Codex\\bin';
  const dirWithHost = `${binRoot}\\aaa-host`;
  const dirNoHostNewer = `${binRoot}\\bbb-no-host`;
  const exeWithHost = `${dirWithHost}\\codex.exe`;
  const hostExe = `${dirWithHost}\\codex-code-mode-host.exe`;
  const exeNoHostNewer = `${dirNoHostNewer}\\codex.exe`;
  const sandboxExe = 'C:\\Users\\U\\.codex\\.sandbox-bin\\codex.exe';
  const files = new Set([exeWithHost, hostExe, exeNoHostNewer, sandboxExe]);
  const mtimes = new Map([
    [dirWithHost, 1000],
    [dirNoHostNewer, 2000],
  ]);

  const res = resolveBrainExecutable('codex', {
    platform: 'win32',
    env: {
      LOCALAPPDATA: 'C:\\Users\\U\\AppData\\Local',
      APPDATA: 'C:\\Users\\U\\AppData\\Roaming',
      USERPROFILE: 'C:\\Users\\U',
      PATH: '',
    },
    exists: (p) => p === binRoot || files.has(p),
    isFile: (p) => files.has(p),
    readdir: (d) => (d === binRoot ? ['aaa-host', 'bbb-no-host'] : []),
    statMtime: (d) => mtimes.get(d) ?? 0,
  });
  assert.equal(res.source, 'fallback');
  assert.equal(res.path, exeWithHost, '应优先选择包含 codex-code-mode-host.exe 的 bin 子目录，优于更新但缺 host 的目录与 .sandbox-bin');

  // 若所有 bin 子目录都缺 host，仍优先命中 bin 中最新的 codex.exe
  const filesNoHost = new Set([exeWithHost, exeNoHostNewer, sandboxExe]);
  const resNoHost = resolveBrainExecutable('codex', {
    platform: 'win32',
    env: {
      LOCALAPPDATA: 'C:\\Users\\U\\AppData\\Local',
      APPDATA: 'C:\\Users\\U\\AppData\\Roaming',
      USERPROFILE: 'C:\\Users\\U',
      PATH: '',
    },
    exists: (p) => p === binRoot || filesNoHost.has(p),
    isFile: (p) => filesNoHost.has(p),
    readdir: (d) => (d === binRoot ? ['aaa-host', 'bbb-no-host'] : []),
    statMtime: (d) => mtimes.get(d) ?? 0,
  });
  assert.equal(resNoHost.path, exeNoHostNewer);
});

await test('18. DS Bot 三角色 @mention 路由与看板中心化派单文案', () => {
  assert.deepEqual(DEFAULT_DS_BOT_ROLE_MENTIONS, {
    executor: '灵犀主程',
    verifier: '灵犀质检',
    coordinator: 'Chief',
  });
  assert.equal(resolveRoleMention('executor'), '灵犀主程');
  assert.equal(resolveRoleMention('verifier'), '灵犀质检');
  assert.equal(resolveRoleMention('coordinator'), 'Chief');
  assert.equal(resolveRoleMention('leader'), 'Chief');
  assert.equal(resolveRoleMention('verifier', { verifier: '自定义质检' }), '自定义质检');

  const adapter = new DsBotAdapter({
    dataDir: os.tmpdir(),
    resolveTarget: () => ({ group: '灵犀AGI开发组', mentions: ['灵犀主程'] }),
  });
  const text = adapter.composeText(
    {
      taskId: 'card-42',
      projectPath: root,
      leader: 'codex',
      role: 'verifier',
      instruction: '独立核查 configPath 透传',
    },
    '',
    ['灵犀质检'],
  );
  assert.ok(text.includes('@灵犀质检'), '应携带对应角色 @mention');
  assert.ok(text.includes('灵犀调度中心与看板'), '应标明来源/目标为灵犀调度中心与看板');
  assert.ok(text.includes('card-42'), '应包含工单/卡片 ID');
  assert.ok(text.includes('Codex'), '应包含当前主脑');
  assert.ok(text.includes('子检'), '应包含分配角色说明');
  assert.ok(text.includes('2 轮'), '应包含返工上限 2 轮规则');
  assert.ok(text.includes('Chief'), '应包含主 bot (Chief) 协调说明');
});

await test('19. Codex Desktop queue 推送辅助函数（mocked spawn + 忙闲/归档/无效 ID 拦截）', () => {
  const threadId = '00000000-0000-4000-8000-000000000001';
  assert.equal(isValidCodexThreadId(threadId), true);
  assert.equal(isValidCodexThreadId('not-a-uuid'), false);

  const msg = formatCodexQueueMessage({
    taskId: 'card-99',
    phase: 'plan',
    projectPath: root,
    instruction: '检查返工上限',
  });
  assert.ok(msg.includes('灵犀调度中心'), '应包含调度中心头');
  assert.ok(msg.includes('card-99'), '应包含看板工单编号');

  const calls = [];
  const fakeExe = 'C:\\Users\\U\\AppData\\Local\\OpenAI\\Codex\\bin\\abc\\codex.exe';
  const okRes = queueCodexDesktopMessage({
    threadId,
    message: msg,
    resolveExe: () => ({ path: fakeExe, source: 'fallback' }),
    inspectActivity: () => 'idle',
    spawnFn: (exe, args, opts) => {
      calls.push({ exe, args, opts });
      return {
        status: 0,
        stdout: 'queued message 11111111-2222-3333-4444-555555555555',
        stderr: '',
      };
    },
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.status, 'queued');
  assert.equal(okRes.activity, 'idle');
  assert.equal(okRes.messageId, '11111111-2222-3333-4444-555555555555');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].exe, fakeExe);
  assert.deepEqual(calls[0].args, ['queue', '--thread', threadId, '--message', msg, '--resume']);
  assert.equal(calls[0].opts.windowsHide, true);
  assert.equal(calls[0].opts.timeout, 5000);

  // busy -> deferred（不触发 spawn）
  const busyRes = queueCodexDesktopMessage({
    threadId,
    message: msg,
    inspectActivity: () => 'busy',
    spawnFn: () => {
      throw new Error('busy 时不应调用 spawn');
    },
  });
  assert.equal(busyRes.ok, false);
  assert.equal(busyRes.status, 'deferred');

  // archived -> archived（不触发 spawn）
  const archRes = queueCodexDesktopMessage({
    threadId,
    message: msg,
    inspectActivity: () => 'archived',
    spawnFn: () => {
      throw new Error('archived 时不应调用 spawn');
    },
  });
  assert.equal(archRes.ok, false);
  assert.equal(archRes.status, 'archived');

  // warning -> queued_unconfirmed
  const warnRes = queueCodexDesktopMessage({
    threadId,
    message: msg,
    resolveExe: () => ({ path: fakeExe, source: 'fallback' }),
    inspectActivity: () => 'unknown',
    spawnFn: () => ({ status: 0, stdout: '', stderr: 'Warning: could not resume thread' }),
  });
  assert.equal(warnRes.ok, true);
  assert.equal(warnRes.status, 'queued_unconfirmed');

  // 无效 threadId -> failed
  const badRes = queueCodexDesktopMessage({
    threadId: 'invalid',
    message: msg,
  });
  assert.equal(badRes.ok, false);
  assert.equal(badRes.status, 'failed');
});

await test('20. BrainAdapter.startTask 动态透传/推断 DS Bot 角色（@灵犀质检 / @Chief / @灵犀主程）', async () => {
  const { BrainAdapter, resolveWorkerDispatch } = loadTs('electron/main/agent/brain-adapter.ts');

  // 1) 纯函数推断与透传
  assert.deepEqual(
    resolveWorkerDispatch({
      instruction: '请把验收任务交给 灵犀质检 做交叉验收',
      workerTask: '核查 .tmp-acceptance-ping.txt 是否存在且版本号匹配',
    }),
    { role: 'verifier', mentions: ['灵犀质检'], primaryMention: '灵犀质检' },
  );
  assert.deepEqual(
    resolveWorkerDispatch({
      instruction: '请协调多步任务',
      workerTask: '请主 bot Chief 协调拆分步骤',
    }),
    { role: 'coordinator', mentions: ['Chief'], primaryMention: 'Chief' },
  );
  assert.deepEqual(
    resolveWorkerDispatch({
      instruction: '请整理文档',
      workerTask: '核对测试用例并整理清单',
    }),
    { role: 'executor', mentions: ['灵犀主程'], primaryMention: '灵犀主程' },
  );

  // 2) 端到端通过 BrainAdapter.startTask 验证传给 worker 的 role / mentions / audit
  const cases = [
    {
      name: 'verifier-inferred',
      input: {
        taskId: 't-ver',
        projectPath: root,
        leader: 'codex',
        instruction: '请把 .tmp-acceptance-ping.txt 的验收任务交给 灵犀质检 做跨平台交叉验收',
      },
      workerTask: '只读核查 .tmp-acceptance-ping.txt 的存在性与版本号',
      expectedRole: 'verifier',
      expectedMention: '灵犀质检',
    },
    {
      name: 'coordinator-inferred',
      input: {
        taskId: 't-coord',
        projectPath: root,
        leader: 'codex',
        instruction: '请由 Chief 协调拆分本轮核查步骤',
      },
      workerTask: '只读整理核查计划并协调各角色边界',
      expectedRole: 'coordinator',
      expectedMention: 'Chief',
    },
    {
      name: 'executor-default',
      input: {
        taskId: 't-exec',
        projectPath: root,
        leader: 'codex',
        instruction: '请补充测试用例并整理输出',
      },
      workerTask: '整理现有测试用例清单',
      expectedRole: 'executor',
      expectedMention: '灵犀主程',
    },
  ];

  for (const c of cases) {
    const delegated = [];
    const audits = [];
    const fakeWorker = {
      id: 'ds-bot',
      displayName: 'DSH',
      isAvailable: async () => true,
      isGroupBusy: async () => 'idle',
      startTask: async (workerInput, emit) => {
        delegated.push(workerInput);
        emit({ type: 'started', taskId: workerInput.taskId, group: '灵犀AGI开发组', mentions: workerInput.mentions });
        emit({ type: 'completed', taskId: workerInput.taskId, group: '灵犀AGI开发组', summary: '核查完成' });
      },
      respondApproval: async () => {},
      cancelTask: async () => {},
      disposeAll: async () => {},
    };
    const fakeCall = async (_brain, phase) => {
      if (phase === 'plan') {
        return JSON.stringify({ own: '统筹规划', worker: c.workerTask, check: ['结果可核查'] });
      }
      if (phase === 'execute') {
        return '执行汇总完成';
      }
      return JSON.stringify({
        pass: true,
        summary: '验收通过',
        evidence: 'mocked evidence',
        files: [],
        checks: [{ item: '结果可核查', pass: true, proof: 'mocked proof' }],
      });
    };
    const adapter = new BrainAdapter(fakeWorker, fakeCall);
    await adapter.startTask(
      { ...c.input, audit: (entry) => audits.push(entry) },
      () => {},
    );
    assert.equal(delegated.length, 1, `${c.name}: 应委派 1 次`);
    assert.equal(delegated[0].role, c.expectedRole, `${c.name}: role 应为 ${c.expectedRole}`);
    assert.deepEqual(delegated[0].mentions, [c.expectedMention], `${c.name}: mentions 应为 ${c.expectedMention}`);
    const waitingAudit = audits.find((a) => a.stage === 'DSH状态');
    assert.ok(waitingAudit, `${c.name}: 应记录 DSH状态`);
    assert.equal(JSON.parse(waitingAudit.text).mention, c.expectedMention, `${c.name}: audit mention 不应回落到灵犀主程`);
  }
});

await test('21. DsBotAdapter 双信号 Watchdog + @Chief 单次升级 + ESC-* 防误关 + 替补子 agent 终态结算', async () => {
  const {
    DsBotAdapter,
    DEFAULT_RECEIPT_TIMEOUT_MS,
    START_STALL_MS,
    MID_STALL_MS,
    MAX_CHIEF_ESCALATIONS,
  } = loadTs('electron/main/agent/ds-bot-adapter.ts');

  assert.equal(DEFAULT_RECEIPT_TIMEOUT_MS, 900_000, '默认回执超时应为 15 分钟');
  assert.equal(START_STALL_MS, 180_000, '启动静默阈值应为 3 分钟');
  assert.equal(MID_STALL_MS, 360_000, '中途静默阈值应为 6 分钟');
  assert.equal(MAX_CHIEF_ESCALATIONS, 1, '每张工单最多升级 @Chief 1 次');

  function makeSlot(receipt, nowVal) {
    return {
      input: { taskId: 'task-wd', projectPath: root, instruction: '交叉验收', audit: (e) => auditLog.push(e) },
      onEvent: (ev) => events.push(ev),
      client: null,
      controller: new AbortController(),
      runId: 'run-1',
      acceptedEmitted: true,
      sessionId: 'sess-1',
      pending: new Map(),
      assistantText: '',
      lastMessage: '',
      lastActor: '',
      lastProgress: '',
      settled: false,
      cancelling: false,
      settlingPromise: null,
      queueTimer: null,
      watchTimer: null,
      groupId: 'grp-1',
      groupName: '灵犀AGI开发组',
      mentions: ['灵犀质检'],
      startedAt: nowVal,
      lastEventAt: nowVal,
      hasActivity: false,
      escalations: 0,
      coordinatorMention: 'Chief',
      lastActivityState: '等待开工',
      receipt,
      assigneeId: 'bot-qa',
    };
  }

  // Case A: 健康慢任务（>3m 且 >8m，<15m），持续刷新活性 -> 不升级、不超时，正常 completed
  let clock = 1_000_000;
  let events = [];
  let auditLog = [];
  {
    const escalations = [];
    let poll = 0;
    const adapter = new DsBotAdapter({
      dataDir: root,
      resolveTarget: () => ({ group: '灵犀AGI开发组', mentions: ['灵犀主程'] }),
      receiptPollMs: 1,
      now: () => clock,
    });
    const receipt = 'LX-slow-001';
    const slot = makeSlot(receipt, clock);
    const items = [
      { kind: 'user', sessionId: 'sess-1', time: 1_000_000, text: `【工单 ${receipt}】验收` },
    ];
    slot.client = {
      readGroupMessages: async () => {
        poll += 1;
        if (poll === 1) {
          clock += 120_000; // 2m
          items.push({ kind: 'bot', name: '灵犀质检', botId: 'bot-qa', sessionId: 'sess-1', time: clock, text: '开始核查文件' });
        } else if (poll === 2) {
          clock += 240_000; // 6m total (4m since last bot msg < 6m midStallMs)
          items.push({ kind: 'bot', name: '灵犀质检', botId: 'bot-qa', sessionId: 'sess-1', time: clock, text: '正在对照 git 状态' });
        } else if (poll === 3) {
          clock += 180_000; // 9m total (>8m 旧超时, <15m 新超时, 3m since last msg)
          items.push({ kind: 'bot', name: '灵犀质检', botId: 'bot-qa', sessionId: 'sess-1', time: clock, text: `${receipt} 完成：核查通过` });
        }
        return { items, running: true, speaking: false };
      },
      sendToGroup: async (msg) => {
        escalations.push(msg);
        return { runId: 'esc-1', status: 'queued' };
      },
    };
    await adapter.collectReceipt(slot);
    assert.equal(escalations.length, 0, '健康慢任务不应升级 @Chief');
    assert.ok(events.some((e) => e.type === 'completed'), '健康慢任务 >8m <15m 应正常完成');
  }

  // Case B: 3 分钟零活动升级 @Chief 恰好 1 次；ESC-* 过程消息不误关；替补子 agent 返回真实 LX-* 终态结算
  clock = 2_000_000;
  events = [];
  auditLog = [];
  {
    const escalations = [];
    let poll = 0;
    const adapter = new DsBotAdapter({
      dataDir: root,
      resolveTarget: () => ({ group: '灵犀AGI开发组', mentions: ['灵犀主程'] }),
      receiptPollMs: 1,
      now: () => clock,
    });
    const receipt = 'LX-stall-002';
    const escTag = `ESC-${receipt}`;
    const slot = makeSlot(receipt, clock);
    const items = [
      { kind: 'user', sessionId: 'sess-1', time: 2_000_000, text: `【工单 ${receipt}】验收` },
    ];
    slot.client = {
      readGroupMessages: async () => {
        poll += 1;
        if (poll === 1) {
          clock += 185_000; // 3m5s 零活动 -> 触发升级 @Chief
        } else if (poll === 2) {
          clock += 120_000; // 5m5s total -> Chief 回复 ESC-* 过程确认（不得误关，也不得二次升级）
          items.push({ kind: 'bot', name: 'Chief', botId: 'bot-chief', sessionId: 'sess-1', time: clock, text: `${escTag} 收到，正在排查额度并拉起替补` });
        } else if (poll === 3) {
          clock += 300_000; // 10m5s total -> 仍不得二次升级
          items.push({ kind: 'bot', name: 'Chief', botId: 'bot-chief', sessionId: 'sess-1', time: clock, text: '正在排查中，请稍候' });
        } else if (poll === 4) {
          clock += 60_000; // 11m5s total -> 替补子 agent 用原回执号交付终态
          items.push({ kind: 'bot', name: '替补核查员', botId: 'bot-sub-9', sessionId: 'sess-1', time: clock, text: `${receipt} 完成：由替补核查员（模型 backup-m1）独立核查通过` });
        }
        return { items, running: true, speaking: false };
      },
      sendToGroup: async (msg) => {
        escalations.push(msg);
        return { runId: 'esc-2', status: 'queued' };
      },
    };
    await adapter.collectReceipt(slot);
    assert.equal(escalations.length, 1, '停滞工单只允许升级 @Chief 1 次');
    assert.equal(escalations[0].idempotencyKey, `task-wd-${receipt}-escalate-1`);
    assert.deepEqual(escalations[0].mentions, ['Chief']);
    assert.ok(escalations[0].text.includes(escTag), '升级消息应带独立 ESC-LX-* 标记');
    assert.ok(escalations[0].text.includes(receipt), '升级消息应带原 LX-* 回执号');
    assert.ok(auditLog.some((a) => a.stage === '升级协调' && a.text.includes(`@${'Chief'}`) && a.text.includes(escTag)), '应记录升级协调审计日志');
    const completed = events.find((e) => e.type === 'completed');
    assert.ok(completed, '替补子 agent 返回真实 LX-* 终态后应正常 completed');
    assert.equal(completed.actor, '替补核查员', '应保留替补子 agent 名称用于溯源');
  }
});

await test('Test 4 复合协调路由优先级：coordinator > verifier > executor（保留显式覆盖）', () => {
  const { resolveWorkerDispatch } = loadTs('electron/main/agent/brain-adapter.ts');
  const roleMentions = { coordinator: 'Chief', executor: '灵犀主程', verifier: '灵犀质检' };
  const test4Prompt = '请给 DS Bot 群「灵犀AGI开发组」的 Chief 派一个复合协调任务：先让 灵犀主程 只读检查 electron/main/agent/brain-cli.ts 的 Codex 探测顺序，再让 灵犀质检 交叉复核代码里是否存在硬编码哈希路径，最后由 Chief 汇总一份 5 行以内的结论交回灵犀看板。全程只读不改文件';

  // 1) 复合协调任务同时提及 Chief/协调 与 灵犀主程/灵犀质检/交叉复核 -> 必须路由给 Chief
  const rComposite = resolveWorkerDispatch({
    instruction: test4Prompt,
    workerTask: test4Prompt,
    roleMentions,
  });
  assert.equal(rComposite.role, 'coordinator');
  assert.equal(rComposite.primaryMention, 'Chief');

  // 2) 调用方显式指定 role 仍严格优先
  const rExplicitRole = resolveWorkerDispatch({
    role: 'verifier',
    instruction: test4Prompt,
    workerTask: test4Prompt,
    roleMentions,
  });
  assert.equal(rExplicitRole.role, 'verifier');
  assert.equal(rExplicitRole.primaryMention, '灵犀质检');

  // 3) 调用方显式指定 mentions 仍严格优先
  const rExplicitMention = resolveWorkerDispatch({
    mentions: ['灵犀质检'],
    instruction: test4Prompt,
    workerTask: test4Prompt,
    roleMentions,
  });
  assert.equal(rExplicitMention.role, 'verifier');
  assert.equal(rExplicitMention.primaryMention, '灵犀质检');

  // 4) 单角色质检文案（不含 Chief/协调/主 bot/拆分）-> 仍路由给灵犀质检
  const rPlainVerifier = resolveWorkerDispatch({
    instruction: '请让 灵犀质检 交叉验收 electron/main/agent/brain-cli.ts',
    workerTask: '请让 灵犀质检 交叉审核是否存在硬编码哈希路径',
    roleMentions,
  });
  assert.equal(rPlainVerifier.role, 'verifier');
  assert.equal(rPlainVerifier.primaryMention, '灵犀质检');

  // 5) 单角色主程与默认兜底 -> 仍路由给灵犀主程
  const rPlainExecutor = resolveWorkerDispatch({
    instruction: '请让 灵犀主程 检查 electron/main/agent/brain-cli.ts',
    workerTask: '只读检查探测顺序',
    roleMentions,
  });
  assert.equal(rPlainExecutor.role, 'executor');
  assert.equal(rPlainExecutor.primaryMention, '灵犀主程');

  const rDefault = resolveWorkerDispatch({
    instruction: '检查一下这个文件',
    workerTask: '只读检查',
    roleMentions,
  });
  assert.equal(rDefault.role, 'executor');
  assert.equal(rDefault.primaryMention, '灵犀主程');
});

await test('LX-* 结构化回执核验：independentPair/distinctActors/chronological 确定性校验', () => {
  const { collectReceiptEvidence, verifyReceiptEvidence } = loadTs('electron/main/agent/ds-bot-adapter.ts');
  const receipt = 'LX-d8e02d27-b0a';
  const session = 'session-example-group-0001';
  const anchorTime = 1797793000000;
  const items = [
    // 不相关旧工单与跨会话消息必须被排除
    { kind: 'bot', name: 'Chief', sessionId: session, time: 1797793010000, text: 'LX-old-000 完成：旧结论' },
    { kind: 'bot', name: '灵犀主程', sessionId: 'other-session', time: 1797793050000, text: `${receipt} 跨会话干扰` },
    { kind: 'user', name: 'API', sessionId: session, time: 1797793001000, text: `【工单 ${receipt}】只读核查` },
    // 故意乱序输入，验证按时间升序输出
    { kind: 'bot', name: 'Chief', sessionId: session, time: 1797793114451, text: `${receipt} 完成：三方一致，无打回项` },
    { kind: 'bot', name: '灵犀质检', sessionId: session, time: 1797793094511, text: `${receipt} 质检项 完成：:551 已改为条件落盘` },
    { kind: 'bot', name: '灵犀主程', sessionId: session, time: 1797793052004, text: `${receipt} 主程项 完成：DEFAULT_RECEIPT_TIMEOUT_MS=900_000` },
  ];
  const v = verifyReceiptEvidence(items, { session, anchorTime, receipt });
  assert.ok(v, '多角色回执应返回结构化核验对象');
  assert.equal(v.receiptId, receipt);
  assert.equal(v.hasExecutor, true);
  assert.equal(v.hasVerifier, true);
  assert.equal(v.independentPair, true);
  assert.equal(v.chronological, true);
  assert.deepEqual(v.distinctActors, ['灵犀主程', '灵犀质检', 'Chief']);

  const ev = collectReceiptEvidence(items, { session, anchorTime, receipt });
  assert.ok(ev.includes('independentPair=true') && ev.includes('chronological=true'));
  assert.ok(!ev.includes('LX-old-000') && !ev.includes('跨会话干扰'));
  const idxExec = ev.indexOf('灵犀主程');
  const idxVerif = ev.indexOf('灵犀质检');
  const idxChief = ev.indexOf('Chief');
  assert.ok(idxExec >= 0 && idxExec < idxVerif && idxVerif < idxChief, '应严格按时间顺序排列');
  assert.ok(ev.includes(new Date(1797793052004).toISOString()));

  // 同一执行者包办主程与质检 -> independentPair 必须为 false
  const selfSame = verifyReceiptEvidence([
    { kind: 'bot', name: '灵犀主程', sessionId: session, time: 1797793052004, text: `${receipt} 主程项 完成：已查` },
    { kind: 'bot', name: '灵犀主程', sessionId: session, time: 1797793094511, text: `${receipt} 质检项 完成：自审` },
  ], { session, anchorTime, receipt });
  assert.ok(selfSame);
  assert.equal(selfSame.independentPair, false);

  // 单条 Chief 回复 -> 返回 null / 空串
  assert.equal(verifyReceiptEvidence(items.slice(-1), { session, anchorTime, receipt }), null);
  assert.equal(collectReceiptEvidence(items.slice(-1), { session, anchorTime, receipt }), '');
});

await test('text-test-runner 自然委派文案（请让 Chief 协调…不要新建或修改任何文件）不被 localScope 误拦', async () => {
  const { runTextTestTurn } = loadTs('electron/main/desktop/text-test-runner.ts');
  const prompt = '请让 Chief 协调一次全新只读核查：先由灵犀主程检查 electron/main/agent/ds-bot-adapter.ts 中的默认超时时间与升级上限配置（列出变量名、数值和行号），再由灵犀质检独立复核同一文件里的群聊规范原文是否已改为条件落盘，最后由 Chief 汇总不超过 5 行的结论。全程只读，不要新建或修改任何文件。';
  const mockFetch = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({
      choices: [{ message: { role: 'assistant', content: 'ok' } }],
    }),
  });
  const res = await runTextTestTurn(
    prompt,
    { act: () => ({ ok: true, matched: false }) },
    { apiKey: 'test', baseUrl: 'http://127.0.0.1:1/v1', model: 'm' },
    mockFetch,
    undefined,
    [{ name: 'assign_coding_task', description: 'dispatch', parameters: { type: 'object', properties: {} } }],
    async () => ({ ok: true }),
  );
  assert.notEqual(res.route, 'deny', '自然委派只读任务不得被 localScope 短路拦截');
  assert.notEqual(res.reply, '已按你的要求未执行读取。');
});

await test('Desk work_project 校验：错误项目名提示候选项目，留空回退当前激活项目', () => {
  const { Desk } = loadTs('electron/main/board/desk.ts');
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-desk-proj-'));
  try {
    const cfg = {
      activeProjectId: 'lingxi agi',
      projects: [
        { id: 'lingxi agi', name: 'Lingxi AGI', aliases: [], path: root, defaultAgent: 'agy' },
        { id: 'demo', name: 'Demo App', aliases: [], path: tmpDir, defaultAgent: 'codex' },
      ],
    };
    const desk = new Desk(tmpDir, {
      config: () => cfg,
      runner: {},
      change: () => {},
      tell: () => {},
      board: () => {},
      arrived: () => {},
      open: () => {},
      preview: async () => undefined,
      review: () => ({ ok: true, message: '' }),
    });
    const bad = desk.request('检查超时配置', '检查超时配置', { workProject: 'Chief 协调的只读核查' });
    assert.equal(bad.ok, false);
    assert.ok(bad.message.includes('请核对实际要改的项目'), `unexpected message: ${bad.message}`);
    assert.ok(bad.message.includes('Lingxi AGI') && bad.message.includes('Demo App'), `应包含候选项目名: ${bad.message}`);

    const empty = desk.request('检查超时配置', '检查超时配置', {});
    assert.equal(empty.ok, true);
    assert.equal(empty.needsLeader, true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

await test('text-test-runner 2-hop 工具循环：执行 follow.toolCalls 并在 MAX_EXTRA_TOOL_HOPS=2 处收敛', async () => {
  const { runTextTestTurn } = loadTs('electron/main/desktop/text-test-runner.ts');
  const extraTools = [
    { name: 'assign_coding_task', description: 'dispatch', parameters: { type: 'object', properties: {} } },
    { name: 'switch_or_list_projects', description: 'projects', parameters: { type: 'object', properties: {} } },
  ];

  // Case A: 错误后模型继续调用 switch_or_list_projects，应实际执行并返回最终回复
  const calledA = [];
  let fetchStepA = 0;
  const responsesA = [
    { role: 'assistant', content: '', tool_calls: [{ id: 'c1', type: 'function', function: { name: 'assign_coding_task', arguments: '{"work_project":"bad"}' } }] },
    { role: 'assistant', content: '我先查项目列表', tool_calls: [{ id: 'c2', type: 'function', function: { name: 'switch_or_list_projects', arguments: '{"action":"list"}' } }] },
    { role: 'assistant', content: '当前项目是 Lingxi AGI。' },
  ];
  const mockFetchA = async () => ({
    ok: true,
    status: 200,
    text: async () => JSON.stringify({ choices: [{ message: responsesA[fetchStepA++] }] }),
  });
  const resA = await runTextTestTurn(
    '请派单检查',
    { act: () => ({ ok: true, matched: false }) },
    { apiKey: 'test', baseUrl: 'http://127.0.0.1:1/v1', model: 'm' },
    mockFetchA,
    undefined,
    extraTools,
    async (name) => {
      calledA.push(name);
      if (name === 'assign_coding_task') return { ok: false, content: JSON.stringify({ ok: false, message: '请核对实际要改的项目（可选：Lingxi AGI）。' }) };
      return { ok: true, content: JSON.stringify({ ok: true, projects: [{ name: 'Lingxi AGI' }] }) };
    },
  );
  assert.deepEqual(calledA, ['assign_coding_task', 'switch_or_list_projects']);
  assert.equal(resA.ok, true);
  assert.equal(resA.reply, '当前项目是 Lingxi AGI。');
  assert.equal(resA.route, 'switch_or_list_projects');

  // Case B: 模型持续返回 tool_calls -> 严格限制在 1 次初始 + 2 次 follow-up = 3 次调用，并保留 JSON .message 兜底
  const calledB = [];
  let seqB = 0;
  const mockFetchB = async () => {
    seqB += 1;
    return {
      ok: true,
      status: 200,
      text: async () => JSON.stringify({
        choices: [{ message: { role: 'assistant', content: '', tool_calls: [{ id: `h${seqB}`, type: 'function', function: { name: 'switch_or_list_projects', arguments: '{}' } }] } }],
      }),
    };
  };
  const resB = await runTextTestTurn(
    '请查项目',
    { act: () => ({ ok: true, matched: false }) },
    { apiKey: 'test', baseUrl: 'http://127.0.0.1:1/v1', model: 'm' },
    mockFetchB,
    undefined,
    extraTools,
    async (name) => {
      calledB.push(name);
      return { ok: false, content: JSON.stringify({ ok: false, message: '已达上限兜底提示' }) };
    },
  );
  assert.equal(calledB.length, 3, '应为 1 次初始调用 + 最多 2 次 follow-up hop');
  assert.equal(resB.ok, false);
  assert.equal(resB.reply, '已达上限兜底提示');
});

await test('run.completed 直通路径补齐【结构化回执核验】（多角色附带，单条省略，异常降级）', async () => {
  const { DsBotAdapter } = loadTs('electron/main/agent/ds-bot-adapter.ts');
  const receipt = 'LX-direct-001';
  const session = 'sess-direct-1';
  const anchorTime = 1797795000000;
  const makeAdapter = (readGroupMessages) => {
    const adapter = new DsBotAdapter({ dataDir: os.tmpdir(), now: () => anchorTime + 1000 });
    return { adapter, readGroupMessages };
  };
  const makeSlot = (readGroupMessages, events) => ({
    input: { taskId: 't-dir', projectPath: root, instruction: 'x', leader: 'codex' },
    onEvent: (ev) => events.push(ev),
    client: { readGroupMessages },
    controller: new AbortController(),
    runId: 'run-dir',
    acceptedEmitted: true,
    sessionId: session,
    pending: new Map(),
    assistantText: '',
    lastMessage: '',
    lastActor: 'Chief',
    lastProgress: '',
    settled: false,
    cancelling: false,
    settlingPromise: null,
    queueTimer: null,
    watchTimer: null,
    groupId: 'g1',
    groupName: '灵犀AGI开发组',
    mentions: ['Chief'],
    startedAt: anchorTime,
    lastEventAt: anchorTime,
    hasActivity: true,
    escalations: 0,
    coordinatorMention: 'Chief',
    lastActivityState: '等待开工',
    receipt,
  });

  // 1) 多角色回执 -> 必须附带【结构化回执核验】
  const evMulti = [];
  const { adapter: a1 } = makeAdapter();
  const s1 = makeSlot(async () => ({
    items: [
      { kind: 'user', name: '', sessionId: session, time: anchorTime + 10, text: `【工单 ${receipt}】核查` },
      { kind: 'bot', name: '灵犀主程', sessionId: session, time: anchorTime + 100, text: `${receipt} 主程项 完成：a=1` },
      { kind: 'bot', name: '灵犀质检', sessionId: session, time: anchorTime + 200, text: `${receipt} 质检项 完成：一致` },
      { kind: 'bot', name: 'Chief', sessionId: session, time: anchorTime + 300, text: `${receipt} 完成：汇总通过` },
    ],
  }), evMulti);
  await a1.acceptDirectWithEvidence(s1, `${receipt} 完成：汇总通过`, 'Chief');
  assert.equal(evMulti.length, 1);
  assert.equal(evMulti[0].type, 'completed');
  assert.ok(evMulti[0].summary.includes('【结构化回执核验（本地程序确定性校验）】'));
  assert.ok(evMulti[0].summary.includes('independentPair=true'));

  // 2) 单条回执 -> 仍不附带
  const evSingle = [];
  const s2 = makeSlot(async () => ({
    items: [
      { kind: 'bot', name: 'Chief', sessionId: session, time: anchorTime + 300, text: `${receipt} 完成：单条` },
    ],
  }), evSingle);
  await a1.acceptDirectWithEvidence(s2, `${receipt} 完成：单条`, 'Chief');
  assert.equal(evSingle.length, 1);
  assert.ok(!evSingle[0].summary.includes('【结构化回执核验'));

  // 3) readGroupMessages 抛错 -> 降级正常结算，不卡死
  const evErr = [];
  const s3 = makeSlot(async () => { throw new Error('network down'); }, evErr);
  await a1.acceptDirectWithEvidence(s3, `${receipt} 完成：降级`, 'Chief');
  assert.equal(evErr.length, 1);
  assert.equal(evErr[0].type, 'completed');
  assert.ok(!evErr[0].summary.includes('【结构化回执核验'));
});

await test('dispatch-diag.jsonl 最小只读诊断埋点：记录 abort/completed/failed 且不泄露正文或密钥', async () => {
  const { BrainAdapter } = loadTs('electron/main/agent/brain-adapter.ts');
  const diagDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lingxi-diag-'));
  const prevDiag = process.env.LINGXI_DIAG_DIR;
  process.env.LINGXI_DIAG_DIR = diagDir;
  try {
    let cancelPromise = null;
    const worker = {
      id: 'mock-worker',
      displayName: 'mock',
      isAvailable: async () => true,
      startTask: async (input, onEvent) => {
        onEvent({ type: 'completed', taskId: input.taskId, summary: 'LX-diag 完成：SECRET_TOKEN_SHOULD_NOT_LEAK', group: '灵犀AGI开发组' });
        cancelPromise = ba.cancelTask(input.taskId);
      },
      respondApproval: async () => {},
      cancelTask: async () => {},
      disposeAll: async () => {},
    };
    const ba = new BrainAdapter(worker, async (_b, phase) => {
      if (phase === 'plan') return JSON.stringify({ own: '汇总', worker: '只读核查 ds-bot-adapter.ts', check: ['检查完成'] });
      return JSON.stringify({ pass: true, summary: 'ok', evidence: 'ok', files: [], checks: [{ item: '检查完成', pass: true, proof: 'ok' }] });
    });
    await ba.startTask(
      { taskId: 'diag-abort-1', projectPath: root, instruction: 'SECRET_PROMPT_SHOULD_NOT_LEAK', leader: 'codex' },
      () => {},
    );
    if (cancelPromise) await cancelPromise;
    const raw = fs.readFileSync(path.join(diagDir, 'dispatch-diag.jsonl'), 'utf8');
    const lines = raw.trim().split('\n').map((l) => JSON.parse(l));
    assert.ok(lines.some((l) => l.stage === 'brain_after_worker' && l.settled === true && l.aborted === true));
    assert.ok(lines.some((l) => l.stage === 'brain_catch' && l.aborted === true));
    assert.ok(lines.some((l) => l.stage === 'brain_finally' && l.aborted === true));
    assert.ok(!raw.includes('SECRET_TOKEN_SHOULD_NOT_LEAK'));
    assert.ok(!raw.includes('SECRET_PROMPT_SHOULD_NOT_LEAK'));
    for (const row of lines) {
      for (const k of Object.keys(row)) {
        assert.ok(['at', 'stage', 'settled', 'aborted', 'phase', 'error'].includes(k), `unexpected diag key: ${k}`);
      }
    }
  } finally {
    if (prevDiag === undefined) delete process.env.LINGXI_DIAG_DIR;
    else process.env.LINGXI_DIAG_DIR = prevDiag;
    fs.rmSync(diagDir, { recursive: true, force: true });
  }
});

await test('resolveWorkerDispatch 角色防降级 + execute prompt 基于 handoff 汇总', async () => {
  const { resolveWorkerDispatch, BrainAdapter } = loadTs('electron/main/agent/brain-adapter.ts');

  const chiefCase = resolveWorkerDispatch({
    instruction: '请先由灵犀主程完成超时配置核查，再由灵犀质检随后独立复核，最后由 Chief 汇总。',
    workerTask: '灵犀主程先独立只读检查 ds-bot-adapter.ts 中的超时常量',
  });
  assert.equal(chiefCase.role, 'coordinator');
  assert.equal(chiefCase.primaryMention, 'Chief');

  const verifierCase = resolveWorkerDispatch({
    instruction: '请由灵犀质检独立复核这次超时配置核查。',
    workerTask: '灵犀主程先检查 ds-bot-adapter.ts',
  });
  assert.equal(verifierCase.role, 'verifier');
  assert.equal(verifierCase.primaryMention, '灵犀质检');

  const normalCase = resolveWorkerDispatch({
    instruction: '检查一下超时常量默认值是多少。',
    workerTask: '由灵犀主程只读核查 ds-bot-adapter.ts',
  });
  assert.equal(normalCase.role, 'executor');
  assert.equal(normalCase.primaryMention, '灵犀主程');

  let capturedExecutePrompt = '';
  const worker = {
    id: 'mock-worker',
    displayName: 'mock',
    isAvailable: async () => true,
    startTask: async (input, onEvent) => {
      onEvent({
        type: 'completed',
        taskId: input.taskId,
        summary: 'LX-reg 完成：a=1\n【结构化回执核验（本地程序确定性校验）】\nindependentPair=true',
        group: '灵犀AGI开发组',
      });
    },
    respondApproval: async () => {},
    cancelTask: async () => {},
    disposeAll: async () => {},
  };
  const ba = new BrainAdapter(worker, async (_b, phase, _proj, prompt) => {
    if (phase === 'plan') return JSON.stringify({ own: '汇总', worker: '核查 ds-bot-adapter.ts', check: ['检查完成'] });
    if (phase === 'execute') { capturedExecutePrompt = prompt; return 'done'; }
    return JSON.stringify({ pass: true, summary: 'ok', evidence: 'ok', files: [], checks: [{ item: '检查完成', pass: true, proof: 'ok' }] });
  });
  await ba.startTask(
    { taskId: 'reg-handoff-1', projectPath: root, instruction: '请先由灵犀主程检查，再由灵犀质检复核，最后 Chief 汇总' },
    () => {},
  );
  assert.ok(capturedExecutePrompt.includes('直接基于 handoff'), 'execute prompt 应要求直接基于 handoff 汇总');
  assert.ok(capturedExecutePrompt.includes('不得重复拆解阶段'), 'execute prompt 应禁止重复拆解阶段占位语');
});

await test('P0 统一结算回归测试：S1–S5 异步回执场景 + 25 次随机时序 PBT（零误报断流、零挂起、单次终态）', async () => {
  const sleepMs = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
  const loadDsWithMock = (mockClientFactory) => {
    const mod = { exports: {} };
    const code = buildSync({
      entryPoints: [path.join(root, 'electron/main/agent/ds-bot-adapter.ts')],
      bundle: true,
      platform: 'node',
      format: 'cjs',
      write: false,
    }).outputFiles[0].text;
    const wrapped = code.replace(/DsBotClient\.create\([^)]*\)/g, '__MOCK_CLIENT__()');
    new Function('module', 'exports', 'require', '__MOCK_CLIENT__', wrapped)(mod, mod.exports, require, mockClientFactory);
    return mod.exports;
  };
  const extractReceipt = (text) => (text.match(/LX-[a-f0-9-]+/) || [''])[0];
  const baseGroup = {
    id: 'g-p0',
    name: '灵犀AGI开发组',
    members: [
      { id: 'b-chief', name: 'Chief' },
      { id: 'b-exec', name: '灵犀主程' },
      { id: 'b-ver', name: '灵犀质检' },
    ],
    notice: '',
  };
  const runCase = async ({ name, sendHook, readHook, timeoutMs = 800 }) => {
    const events = [];
    const client = {
      findGroup: async () => baseGroup,
      capabilities: async () => ({ token: { scopes: [] } }),
      getRun: async (id) => ({ runId: id, status: 'running', output: null }),
      sendToGroupStreaming: sendHook,
      readGroupMessages: readHook,
    };
    const { DsBotAdapter } = loadDsWithMock(() => client);
    const adapter = new DsBotAdapter({
      dataDir: os.tmpdir(),
      resolveTarget: () => ({
        group: '灵犀AGI开发组',
        mentions: ['Chief'],
        roleMentions: { coordinator: 'Chief', executor: '灵犀主程', verifier: '灵犀质检' },
      }),
      receiptTimeoutMs: timeoutMs,
      receiptPollMs: 15,
      startStallMs: 10000,
      midStallMs: 10000,
    });
    await adapter.startTask(
      {
        taskId: `p0-${name}`,
        projectPath: root,
        instruction: '只读核查',
        role: 'coordinator',
        mentions: ['Chief'],
        signal: new AbortController().signal,
      },
      (ev) => events.push(ev),
    );
    const terms = events.filter((e) => e.type === 'completed' || e.type === 'failed');
    assert.equal(terms.length, 1, `${name}: 应恰好发出 1 次终态事件，实际 ${terms.length}`);
    assert.equal(terms[0].type, 'completed', `${name}: 不得误报失败（实际：${terms[0].error || ''}）`);
  };

  // S1: Chief directly returns standard receipt
  {
    let r = '';
    const anchor = Date.now();
    await runCase({
      name: 'S1',
      sendHook: async (msg, onEvent) => {
        r = extractReceipt(msg.text);
        onEvent({ event: 'run.started', data: { runId: 'r-s1', sessionId: 's-s1' } });
        onEvent({ event: 'run.completed', data: { runId: 'r-s1', sessionId: 's-s1', output: { messages: [{ name: 'Chief', text: `${r} 完成：直接标准回执` }] } } });
        return { run: { runId: 'r-s1', status: 'completed' }, terminal: true };
      },
      readHook: async () => {
        await sleepMs(7);
        return {
          items: [
            { kind: 'user', sessionId: 's-s1', time: anchor, text: `【工单 ${r}】` },
            { kind: 'bot', name: 'Chief', botId: 'b-chief', sessionId: 's-s1', time: anchor + 10, text: `${r} 完成：直接标准回执` },
          ],
          running: false,
          speaking: false,
        };
      },
    });
  }

  // S2: Stream ends with empty output, then fetch receipt from group chat
  {
    let r = '';
    let polls = 0;
    const anchor = Date.now();
    await runCase({
      name: 'S2',
      sendHook: async (msg, onEvent) => {
        r = extractReceipt(msg.text);
        onEvent({ event: 'run.started', data: { runId: 'r-s2', sessionId: 's-s2' } });
        onEvent({ event: 'run.completed', data: { runId: 'r-s2', sessionId: 's-s2', output: {} } });
        return { run: { runId: 'r-s2', status: 'completed' }, terminal: true };
      },
      readHook: async () => {
        await sleepMs(7);
        polls += 1;
        const items = [{ kind: 'user', sessionId: 's-s2', time: anchor, text: `【工单 ${r}】` }];
        if (polls >= 2) items.push({ kind: 'bot', name: 'Chief', botId: 'b-chief', sessionId: 's-s2', time: anchor + 40, text: `${r} 完成：群聊拉取` });
        return { items, running: polls < 2, speaking: false };
      },
    });
  }

  // S3: 灵犀主程 replies first, then wait for Chief
  {
    let r = '';
    let polls = 0;
    const anchor = Date.now();
    await runCase({
      name: 'S3',
      sendHook: async (msg, onEvent) => {
        r = extractReceipt(msg.text);
        onEvent({ event: 'run.started', data: { runId: 'r-s3', sessionId: 's-s3' } });
        onEvent({ event: 'run.completed', data: { runId: 'r-s3', sessionId: 's-s3', output: { messages: [{ name: '灵犀主程', text: `${r} 完成：主程先完成` }] } } });
        return { run: { runId: 'r-s3', status: 'completed' }, terminal: true };
      },
      readHook: async () => {
        await sleepMs(7);
        polls += 1;
        const items = [
          { kind: 'user', sessionId: 's-s3', time: anchor, text: `【工单 ${r}】` },
          { kind: 'bot', name: '灵犀主程', botId: 'b-exec', sessionId: 's-s3', time: anchor + 10, text: `${r} 完成：主程先完成` },
        ];
        if (polls >= 3) items.push({ kind: 'bot', name: 'Chief', botId: 'b-chief', sessionId: 's-s3', time: anchor + 60, text: `${r} 完成：Chief 汇总` });
        return { items, running: polls < 3, speaking: false };
      },
    });
  }

  // S4: Progress message arrives first, then final result
  {
    let r = '';
    let polls = 0;
    const anchor = Date.now();
    await runCase({
      name: 'S4',
      sendHook: async (msg, onEvent) => {
        r = extractReceipt(msg.text);
        onEvent({ event: 'run.started', data: { runId: 'r-s4', sessionId: 's-s4' } });
        onEvent({ event: 'run.completed', data: { runId: 'r-s4', sessionId: 's-s4', output: { messages: [{ name: 'Chief', text: '收到，正在协调灵犀主程和质检' }] } } });
        return { run: { runId: 'r-s4', status: 'completed' }, terminal: true };
      },
      readHook: async () => {
        await sleepMs(7);
        polls += 1;
        const items = [
          { kind: 'user', sessionId: 's-s4', time: anchor, text: `【工单 ${r}】` },
          { kind: 'bot', name: 'Chief', botId: 'b-chief', sessionId: 's-s4', time: anchor + 10, text: '收到，正在协调灵犀主程和质检' },
        ];
        if (polls >= 3) items.push({ kind: 'bot', name: 'Chief', botId: 'b-chief', sessionId: 's-s4', time: anchor + 60, text: `${r} 完成：最终结果` });
        return { items, running: polls < 3, speaking: false };
      },
    });
  }

  // S5: Non-standard LX-* reply arrives first, then standard result
  {
    let r = '';
    let polls = 0;
    const anchor = Date.now();
    await runCase({
      name: 'S5',
      sendHook: async (msg, onEvent) => {
        r = extractReceipt(msg.text);
        onEvent({ event: 'run.started', data: { runId: 'r-s5', sessionId: 's-s5' } });
        onEvent({ event: 'run.completed', data: { runId: 'r-s5', sessionId: 's-s5', output: { messages: [{ name: 'Chief', text: `${r} 已接单正在排查` }] } } });
        return { run: { runId: 'r-s5', status: 'completed' }, terminal: true };
      },
      readHook: async () => {
        await sleepMs(7);
        polls += 1;
        const items = [
          { kind: 'user', sessionId: 's-s5', time: anchor, text: `【工单 ${r}】` },
          { kind: 'bot', name: 'Chief', botId: 'b-chief', sessionId: 's-s5', time: anchor + 10, text: `${r} 已接单正在排查` },
        ];
        if (polls >= 3) items.push({ kind: 'bot', name: 'Chief', botId: 'b-chief', sessionId: 's-s5', time: anchor + 60, text: `${r} 完成：标准结果` });
        return { items, running: polls < 3, speaking: false };
      },
    });
  }

  // 25 seeded randomized timing PBT trials (varying read jitter, stream-end delay, and arrival order)
  let seed = 0x517cc1b7;
  const rand = () => {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    return seed / 0x100000000;
  };
  for (let i = 0; i < 25; i += 1) {
    const mode = i % 5; // cover all 5 shapes repeatedly with jitter
    const readJitterMs = Math.floor(rand() * 12);
    const streamCloseDelayMs = Math.floor(rand() * 10);
    const chiefAtPoll = 2 + Math.floor(rand() * 3); // poll 2..4
    const anchor = Date.now();
    let r = '';
    let polls = 0;
    await runCase({
      name: `PBT-${i}-m${mode}`,
      sendHook: async (msg, onEvent) => {
        r = extractReceipt(msg.text);
        onEvent({ event: 'run.started', data: { runId: `r-pbt-${i}`, sessionId: `s-pbt-${i}` } });
        const payload =
          mode === 0 ? { messages: [{ name: 'Chief', text: `${r} 完成：PBT 直达` }] }
          : mode === 1 ? {}
          : mode === 2 ? { messages: [{ name: '灵犀主程', text: `${r} 完成：主程先完成` }] }
          : mode === 3 ? { messages: [{ name: 'Chief', text: '收到，处理中' }] }
          : { messages: [{ name: 'Chief', text: `${r} 正在汇总` }] };
        onEvent({ event: 'run.completed', data: { runId: `r-pbt-${i}`, sessionId: `s-pbt-${i}`, output: payload } });
        if (streamCloseDelayMs > 0) await sleepMs(streamCloseDelayMs);
        return { run: { runId: `r-pbt-${i}`, status: 'completed' }, terminal: true };
      },
      readHook: async () => {
        if (readJitterMs > 0) await sleepMs(readJitterMs);
        polls += 1;
        const items = [{ kind: 'user', sessionId: `s-pbt-${i}`, time: anchor, text: `【工单 ${r}】` }];
        if (mode === 0 || polls >= chiefAtPoll) {
          items.push({ kind: 'bot', name: 'Chief', botId: 'b-chief', sessionId: `s-pbt-${i}`, time: anchor + 50, text: `${r} 完成：PBT 汇总` });
        } else {
          items.push({ kind: 'bot', name: '灵犀主程', botId: 'b-exec', sessionId: `s-pbt-${i}`, time: anchor + 10, text: `${r} 完成：主程子结果` });
          if (rand() > 0.5) items.push({ kind: 'bot', name: 'Chief', botId: 'b-chief', sessionId: `s-pbt-${i}`, time: anchor + 20, text: '正在等质检' });
        }
        return { items, running: polls < chiefAtPoll, speaking: false };
      },
    });
  }
});

await test('回执核验回归：并行完成不误判 + 超长噪声不截断主程/质检回执 + 严禁自审', async () => {
  const { verifyReceiptEvidence } = loadTs('electron/main/agent/ds-bot-adapter.ts');
  const session = 's-receipt-reg';
  const receipt = 'LX-reg-par01';
  const anchorTime = 1000;

  // Case 1: 并行（质检 t=1010 早于 主程 t=1020） -> independentPair 必须为 true，且结果按时间升序
  const c1 = verifyReceiptEvidence(
    [
      { kind: 'bot', name: '灵犀质检', sessionId: session, time: 1010, text: `${receipt} 质检项 完成` },
      { kind: 'bot', name: '灵犀主程', sessionId: session, time: 1020, text: `${receipt} 主程项 完成` },
    ],
    { session, anchorTime, receipt },
  );
  assert.ok(c1);
  assert.equal(c1.hasExecutor, true);
  assert.equal(c1.hasVerifier, true);
  assert.equal(c1.independentPair, true);
  assert.equal(c1.chronological, true);
  assert.deepEqual(c1.distinctActors, ['灵犀质检', '灵犀主程']);

  // Case 2: 前序派单/开工消息超过 1800 字符 -> 仍必须保留主程与质检回执
  const pad = 'A'.repeat(420);
  const c2 = verifyReceiptEvidence(
    [
      { kind: 'bot', name: 'Chief', sessionId: session, time: 1001, text: `@灵犀主程 ${receipt} ${pad}` },
      { kind: 'bot', name: 'Chief', sessionId: session, time: 1002, text: `@灵犀质检 ${receipt} ${pad}` },
      { kind: 'bot', name: 'Chief', sessionId: session, time: 1003, text: `${receipt} 已开工 ${pad}` },
      { kind: 'bot', name: '灵犀质检', sessionId: session, time: 1004, text: `${receipt} 质检项 完成 ${pad}` },
      { kind: 'bot', name: '灵犀主程', sessionId: session, time: 1005, text: `${receipt} 主程项 完成 ${pad}` },
    ],
    { session, anchorTime, receipt },
  );
  assert.ok(c2);
  assert.equal(c2.hasExecutor, true);
  assert.equal(c2.hasVerifier, true);
  assert.equal(c2.independentPair, true);
  assert.equal(c2.chronological, true);

  // Case 3: 同一角色自审 -> independentPair 仍必须为 false
  const c3 = verifyReceiptEvidence(
    [
      { kind: 'bot', name: '灵犀主程', sessionId: session, time: 1010, text: `${receipt} 主程项 完成` },
      { kind: 'bot', name: '灵犀主程', sessionId: session, time: 1020, text: `${receipt} 质检项 复核 完成` },
    ],
    { session, anchorTime, receipt },
  );
  assert.ok(c3);
  assert.equal(c3.independentPair, false);
});

console.log(`ALL ${passed} DISPATCH ENGINE TESTS PASSED`);
