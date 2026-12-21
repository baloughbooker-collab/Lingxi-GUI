/**
 * Phase 1: 无阻塞交叉验证派单闭环 — 核心调度引擎（纯模块化、依赖注入、零 Electron 依赖）
 *
 * 设计要点：
 * - 看板保持 4 列（todo / doing / review / done），内部子状态收在 subState 与徽标里。
 * - 主脑常空不阻塞：submitProject 拆解子单后主脑立即回到 idle，不 await 子单或审核。
 * - 执行副手完成即释放：onExecutorDone 立即清空 claim 并把子单推至 pending_verify。
 * - 禁止自审：非 independentSubSession 模式下严禁 verifierId === executorId。
 * - 单路兜底：仅 1 路可用 Agent 时允许拉起独立只读子会话并标记 independentSubSession: true。
 * - 返工上限 2 轮：< 2 直接带着 issues 打回原 executorId，不惊动主脑；>= 2 升级主脑裁决。
 * - 全部子单 verified 时才向主脑派发 1 次汇总事件并生成唯一合并验收卡。
 * - 双轨事件分离：onProgress（静默状态条）vs onInterrupt（仅 error / needs_decision / ready_for_acceptance）。
 */

import {
  MAX_VERIFY_ROUNDS,
  applyCardWithRevision,
  claimCard,
  claimVerifier,
  getCardRevision,
  normalizeOwner,
  reclaimExpiredLease,
  summarizeVerifyConclusion,
  type BoardCardSubState,
  type BoardConcurrencyFields,
  type LeaseReclaimedEvent,
} from '../board/card-concurrency';

export type TaskType =
  | 'code'
  | 'refactor'
  | 'test'
  | 'ui'
  | 'doc'
  | 'plan'
  | 'multimodal'
  | (string & {});

export interface AgentAvailability {
  id: string;
  available: boolean;
  busy: boolean;
}

export type LeaderPickSource =
  | 'override'
  | 'task_type'
  | 'idle_fallback'
  | 'busy_preferred'
  | 'any_available'
  | 'none_available';

export interface LeaderPickResult {
  leaderId: string | null;
  preferredId: string;
  source: LeaderPickSource;
}

export interface DispatchCard extends BoardConcurrencyFields {
  id: string;
  columnId: 'todo' | 'doing' | 'review' | 'done';
  title: string;
  instruction?: string;
  taskType?: TaskType;
  outputSummary?: string;
  lastIssues?: string[];
  updatedAt: number;
  createdAt: number;
}

export interface SubtaskSpec {
  id?: string;
  title: string;
  taskType?: TaskType;
  instruction?: string;
}

export interface ProjectSpec {
  id?: string;
  title: string;
  taskType?: TaskType;
  leaderOverride?: string;
  availability: readonly AgentAvailability[];
  subtasks: readonly SubtaskSpec[];
  leaseDurationMs?: number;
}

export interface VerifyResultInput {
  passed: boolean;
  summary: string;
  issues?: string[];
}

export interface AcceptanceCard {
  id: string;
  projectId: string;
  leaderId: string | null;
  title: string;
  columnId: 'review';
  subState: 'verified';
  subtaskIds: string[];
  summaries: Record<string, string>;
  createdAt: number;
}

export type ProgressEventType =
  | 'project_submitted'
  | 'executor_claimed'
  | 'pending_verify'
  | 'verifier_claimed'
  | 'rework_requested'
  | 'subtask_verified'
  | 'lease_reclaimed'
  | 'heartbeat';

export interface ProgressEvent {
  type: ProgressEventType;
  at: number;
  projectId: string;
  subtaskId?: string;
  actorId?: string;
  subState?: BoardCardSubState;
  verifyRound?: number;
  independentSubSession?: boolean;
  message: string;
  issues?: string[];
  detail?: LeaseReclaimedEvent;
}

export type InterruptKind = 'error' | 'needs_decision' | 'ready_for_acceptance';

export interface InterruptEvent {
  kind: InterruptKind;
  at: number;
  projectId: string;
  subtaskId?: string;
  leaderId: string | null;
  title: string;
  summary: string;
  verifyRound?: number;
  issues?: string[];
  acceptanceCard?: AcceptanceCard;
}

export interface DispatchEngineOptions {
  now?: () => number;
  maxVerifyRounds?: number;
  defaultLeaseMs?: number;
  idFactory?: (prefix: string) => string;
  onProgress?: (event: ProgressEvent) => void;
  onInterrupt?: (event: InterruptEvent) => void;
}

export type DispatchActionError =
  | { ok: false; reason: string; [key: string]: unknown };

const CODEX_PREFERRED_TYPES = new Set(['code', 'refactor', 'test']);
const AGY_PREFERRED_TYPES = new Set(['ui', 'doc', 'plan', 'multimodal']);

function preferredLeaderFor(taskType?: TaskType): 'codex' | 'agy' {
  const key = String(taskType ?? '').trim().toLowerCase();
  if (AGY_PREFERRED_TYPES.has(key)) return 'agy';
  if (CODEX_PREFERRED_TYPES.has(key)) return 'codex';
  return 'codex';
}

export function pickLeader(
  taskType: TaskType | undefined,
  availability: readonly AgentAvailability[],
  override?: string,
): LeaderPickResult {
  const preferredId = preferredLeaderFor(taskType);
  const cleanOverride = normalizeOwner(override);
  if (cleanOverride) {
    return { leaderId: cleanOverride, preferredId, source: 'override' };
  }

  const normalized = availability
    .map((a) => ({ id: normalizeOwner(a.id), available: Boolean(a.available), busy: Boolean(a.busy) }))
    .filter((a): a is { id: string; available: boolean; busy: boolean } => Boolean(a.id));

  const preferred = normalized.find((a) => a.id === preferredId);
  if (preferred && preferred.available && !preferred.busy) {
    return { leaderId: preferred.id, preferredId, source: 'task_type' };
  }

  const idleOther = normalized.find((a) => a.available && !a.busy && a.id !== preferredId);
  if (idleOther) {
    return { leaderId: idleOther.id, preferredId, source: 'idle_fallback' };
  }

  if (preferred && preferred.available) {
    return { leaderId: preferred.id, preferredId, source: 'busy_preferred' };
  }

  const anyAvail = normalized.find((a) => a.available);
  if (anyAvail) {
    return { leaderId: anyAvail.id, preferredId, source: 'any_available' };
  }

  return { leaderId: null, preferredId, source: 'none_available' };
}

export class DispatchEngine {
  private readonly nowFn: () => number;
  private readonly maxVerifyRounds: number;
  private readonly defaultLeaseMs: number;
  private readonly idFactory: (prefix: string) => string;
  private readonly onProgress?: (event: ProgressEvent) => void;
  private readonly onInterrupt?: (event: InterruptEvent) => void;

  private seq = 0;
  private readonly projects = new Map<string, DispatchCard>();
  private readonly subtasks = new Map<string, DispatchCard>();
  private readonly projectSubtasks = new Map<string, string[]>();
  private readonly projectLeader = new Map<string, string | null>();
  private readonly leaderState = new Map<string, 'idle'>();
  private readonly agentBusy = new Map<string, string>(); // agentId -> subtaskId
  private readonly acceptanceCards = new Map<string, AcceptanceCard>();
  private readonly leaderSummaryDispatches = new Map<string, number>();

  constructor(opts: DispatchEngineOptions = {}) {
    this.nowFn = opts.now ?? (() => Date.now());
    this.maxVerifyRounds =
      typeof opts.maxVerifyRounds === 'number' && opts.maxVerifyRounds >= 0
        ? Math.floor(opts.maxVerifyRounds)
        : MAX_VERIFY_ROUNDS;
    this.defaultLeaseMs =
      typeof opts.defaultLeaseMs === 'number' && opts.defaultLeaseMs > 0
        ? opts.defaultLeaseMs
        : 60_000;
    this.idFactory =
      opts.idFactory ??
      ((prefix) => {
        this.seq += 1;
        return `${prefix}-${this.seq}`;
      });
    this.onProgress = opts.onProgress;
    this.onInterrupt = opts.onInterrupt;
  }

  pickLeader(
    taskType: TaskType | undefined,
    availability: readonly AgentAvailability[],
    override?: string,
  ): LeaderPickResult {
    return pickLeader(taskType, availability, override);
  }

  getLeaderStatus(leaderId: string): 'idle' {
    return this.leaderState.get(leaderId) ?? 'idle';
  }

  isAgentBusy(agentId: string): boolean {
    const clean = normalizeOwner(agentId);
    return clean ? this.agentBusy.has(clean) : false;
  }

  getProject(projectId: string): DispatchCard | undefined {
    const card = this.projects.get(projectId);
    return card ? { ...card } : undefined;
  }

  getSubtask(subtaskId: string): DispatchCard | undefined {
    const card = this.subtasks.get(subtaskId);
    return card ? { ...card } : undefined;
  }

  listSubtasks(projectId: string): DispatchCard[] {
    return (this.projectSubtasks.get(projectId) ?? [])
      .map((id) => this.subtasks.get(id))
      .filter((c): c is DispatchCard => Boolean(c))
      .map((c) => ({ ...c }));
  }

  getAcceptanceCard(projectId: string): AcceptanceCard | undefined {
    const card = this.acceptanceCards.get(projectId);
    return card ? { ...card, subtaskIds: [...card.subtaskIds], summaries: { ...card.summaries } } : undefined;
  }

  getLeaderSummaryDispatchCount(projectId: string): number {
    return this.leaderSummaryDispatches.get(projectId) ?? 0;
  }

  /**
   * 主脑拆解并提交子单集合：
   * - 同步落盘并返回，主脑立即回到 idle 状态（绝不阻塞 await 子单或审核）
   */
  submitProject(spec: ProjectSpec): {
    ok: true;
    projectCard: DispatchCard;
    subtasks: DispatchCard[];
    leaderId: string | null;
    leaderSource: LeaderPickSource;
    leaderStatus: 'idle';
  } | DispatchActionError {
    if (!spec.subtasks?.length) {
      return { ok: false, reason: 'empty_subtasks' };
    }
    const now = this.nowFn();
    const pick = this.pickLeader(spec.taskType, spec.availability, spec.leaderOverride);
    const projectId = spec.id?.trim() || this.idFactory('proj');
    if (this.projects.has(projectId)) {
      return { ok: false, reason: 'duplicate_project_id', projectId };
    }

    const projectCard: DispatchCard = {
      id: projectId,
      columnId: 'doing',
      title: spec.title,
      taskType: spec.taskType,
      workRole: 'leader',
      subState: 'queued',
      verifyRound: 0,
      revision: 0,
      claimedBy: null,
      claimedAt: null,
      createdAt: now,
      updatedAt: now,
    };

    const createdSubtasks: DispatchCard[] = [];
    const childIds: string[] = [];
    for (const st of spec.subtasks) {
      const subId = st.id?.trim() || this.idFactory('sub');
      if (this.subtasks.has(subId)) {
        return { ok: false, reason: 'duplicate_subtask_id', subtaskId: subId };
      }
      const subCard: DispatchCard = {
        id: subId,
        parentCardId: projectId,
        columnId: 'todo',
        title: st.title,
        instruction: st.instruction,
        taskType: st.taskType ?? spec.taskType,
        workRole: 'executor',
        subState: 'queued',
        verifyRound: 0,
        revision: 0,
        claimedBy: null,
        claimedAt: null,
        createdAt: now,
        updatedAt: now,
      };
      this.subtasks.set(subId, subCard);
      childIds.push(subId);
      createdSubtasks.push({ ...subCard });
    }

    this.projects.set(projectId, projectCard);
    this.projectSubtasks.set(projectId, childIds);
    this.projectLeader.set(projectId, pick.leaderId);
    if (pick.leaderId) {
      // 主脑派单后立刻回到 idle，绝不占用或等待子单执行
      this.leaderState.set(pick.leaderId, 'idle');
    }

    this.emitProgress({
      type: 'project_submitted',
      at: now,
      projectId,
      actorId: pick.leaderId ?? undefined,
      subState: 'queued',
      message: `已拆解 ${createdSubtasks.length} 张子单，主脑保持空闲`,
    });

    return {
      ok: true,
      projectCard: { ...projectCard },
      subtasks: createdSubtasks,
      leaderId: pick.leaderId,
      leaderSource: pick.source,
      leaderStatus: 'idle',
    };
  }

  /** 执行副手原子认领子单（queued 或 rework 态） */
  claimSubtaskForExecutor(
    subtaskId: string,
    executorId: string,
    opts?: { expectedRevision?: number; leaseDurationMs?: number },
  ): { ok: true; card: DispatchCard; revision: number } | DispatchActionError {
    const card = this.subtasks.get(subtaskId);
    if (!card) return { ok: false, reason: 'subtask_not_found' };
    if (card.subState !== 'queued' && card.subState !== 'rework') {
      return { ok: false, reason: 'invalid_substate', subState: card.subState };
    }
    const cleanExec = normalizeOwner(executorId);
    if (!cleanExec) return { ok: false, reason: 'invalid_owner' };

    const now = this.nowFn();
    const claimRes = claimCard(card, cleanExec, {
      expectedRevision: opts?.expectedRevision,
      now,
    });
    if (!claimRes.ok) return claimRes;

    const leaseMs = opts?.leaseDurationMs ?? this.defaultLeaseMs;
    const nextCard: DispatchCard = {
      ...claimRes.card,
      workRole: 'executor',
      executorId: cleanExec,
      columnId: 'doing',
      subState: 'executing',
      leaseExpiresAt: now + leaseMs,
    };
    this.subtasks.set(subtaskId, nextCard);
    this.agentBusy.set(cleanExec, subtaskId);

    this.emitProgress({
      type: 'executor_claimed',
      at: now,
      projectId: nextCard.parentCardId || nextCard.id,
      subtaskId,
      actorId: cleanExec,
      subState: 'executing',
      verifyRound: nextCard.verifyRound ?? 0,
      message: `${cleanExec} 开始执行：${nextCard.title}`,
    });

    return { ok: true, card: { ...nextCard }, revision: claimRes.revision };
  }

  /**
   * 执行副手完成回调：
   * - 原子推进子单到 pending_verify 并记录 executorId
   * - 立刻释放执行副手去接下一单，不阻塞、不唤醒主脑
   */
  onExecutorDone(
    subtaskId: string,
    executorId: string,
    outputSummary: string,
  ): { ok: true; card: DispatchCard; executorReleased: true } | DispatchActionError {
    const card = this.subtasks.get(subtaskId);
    if (!card) return { ok: false, reason: 'subtask_not_found' };
    const cleanExec = normalizeOwner(executorId);
    if (!cleanExec) return { ok: false, reason: 'invalid_owner' };
    if (card.executorId && card.executorId !== cleanExec) {
      return { ok: false, reason: 'executor_mismatch', expected: card.executorId };
    }
    if (card.subState !== 'executing' && card.subState !== 'rework' && card.subState !== 'queued') {
      return { ok: false, reason: 'invalid_substate', subState: card.subState };
    }

    const now = this.nowFn();
    const expectedRev = getCardRevision(card);
    const updated = applyCardWithRevision(
      card,
      expectedRev,
      {
        columnId: 'review',
        subState: 'pending_verify',
        executorId: cleanExec,
        workRole: 'verifier',
        outputSummary: summarizeVerifyConclusion(outputSummary),
        claimedBy: null,
        claimedAt: null,
        leaseExpiresAt: undefined,
      },
      now,
    );
    if (!updated.ok) return updated;

    this.subtasks.set(subtaskId, updated.card);
    if (this.agentBusy.get(cleanExec) === subtaskId) {
      this.agentBusy.delete(cleanExec);
    }

    this.emitProgress({
      type: 'pending_verify',
      at: now,
      projectId: updated.card.parentCardId || subtaskId,
      subtaskId,
      actorId: cleanExec,
      subState: 'pending_verify',
      verifyRound: updated.card.verifyRound ?? 0,
      message: `${cleanExec} 已完成并释放，待交叉验证`,
    });

    return { ok: true, card: { ...updated.card }, executorReleased: true };
  }

  /**
   * 挑选并原子认领交叉验证者：
   * - 优先挑选 !== executorId 的空闲可用 Agent
   * - 若在线可用 Agent 仅 1 路（且即 executorId），允许拉起独立只读子会话并标记 independentSubSession: true
   */
  pickAndClaimVerifier(
    subtaskId: string,
    availability: readonly AgentAvailability[],
    opts?: { leaseDurationMs?: number },
  ):
    | { ok: true; card: DispatchCard; verifierId: string; independentSubSession: boolean }
    | DispatchActionError {
    const card = this.subtasks.get(subtaskId);
    if (!card) return { ok: false, reason: 'subtask_not_found' };
    if (card.subState !== 'pending_verify') {
      return { ok: false, reason: 'not_pending_verify', subState: card.subState };
    }

    const availableAgents = availability
      .map((a) => ({
        id: normalizeOwner(a.id),
        available: Boolean(a.available),
        busy: Boolean(a.busy),
      }))
      .filter((a): a is { id: string; available: boolean; busy: boolean } => Boolean(a.id) && a.available);

    const executorId = normalizeOwner(card.executorId);
    const crossCandidate = availableAgents.find(
      (a) => a.id !== executorId && !a.busy && !this.agentBusy.has(a.id),
    );

    let chosenId: string | null = null;
    let independentSubSession = false;

    if (crossCandidate) {
      chosenId = crossCandidate.id;
      independentSubSession = false;
    } else if (availableAgents.length === 1 && availableAgents[0].id === executorId && !availableAgents[0].busy) {
      // 单路兜底：允许拉起独立只读子会话充当验证者
      chosenId = executorId;
      independentSubSession = true;
    } else {
      return { ok: false, reason: 'no_idle_verifier' };
    }

    const now = this.nowFn();
    const res = claimVerifier(card, chosenId, {
      expectedRevision: getCardRevision(card),
      independentSubSession,
      now,
      leaseDurationMs: opts?.leaseDurationMs ?? this.defaultLeaseMs,
    });
    if (!res.ok) return res;

    this.subtasks.set(subtaskId, res.card);
    if (!independentSubSession) {
      this.agentBusy.set(chosenId, subtaskId);
    }

    this.emitProgress({
      type: 'verifier_claimed',
      at: now,
      projectId: res.card.parentCardId || subtaskId,
      subtaskId,
      actorId: chosenId,
      subState: 'pending_verify',
      verifyRound: res.card.verifyRound ?? 0,
      independentSubSession,
      message: independentSubSession
        ? `单路兜底：拉起独立只读子会话（${chosenId}）交叉验证`
        : `${chosenId} 已认领交叉验证`,
    });

    return {
      ok: true,
      card: { ...res.card },
      verifierId: chosenId,
      independentSubSession,
    };
  }

  /**
   * 交叉验证结果处理：
   * - passed -> verified + 3 行精简结论；全部子单 verified 时派发 1 次汇总事件与唯一合并验收卡
   * - !passed 且 verifyRound < maxVerifyRounds(2) -> verifyRound + 1，rework 直回原 executorId，不惊动主脑
   * - !passed 且 verifyRound >= maxVerifyRounds(2) -> escalated，升级主脑裁决（needs_decision）
   */
  onVerifyResult(
    subtaskId: string,
    verifierId: string,
    result: VerifyResultInput,
  ):
    | {
        ok: true;
        outcome: 'verified' | 'rework' | 'escalated';
        card: DispatchCard;
        reworkTarget?: string;
        acceptanceCard?: AcceptanceCard;
      }
    | DispatchActionError {
    const card = this.subtasks.get(subtaskId);
    if (!card) return { ok: false, reason: 'subtask_not_found' };
    if (card.subState !== 'pending_verify') {
      return { ok: false, reason: 'not_pending_verify', subState: card.subState };
    }
    const cleanVerifier = normalizeOwner(verifierId);
    if (!cleanVerifier) return { ok: false, reason: 'invalid_owner' };

    const executorId = normalizeOwner(card.executorId);
    if (executorId && executorId === cleanVerifier && !card.independentSubSession) {
      return {
        ok: false,
        reason: 'self_verify_forbidden',
        executorId,
        verifierId: cleanVerifier,
      };
    }
    if (card.verifierId && card.verifierId !== cleanVerifier) {
      return { ok: false, reason: 'verifier_mismatch', expected: card.verifierId };
    }

    const now = this.nowFn();
    const projectId = card.parentCardId || subtaskId;
    const summary = summarizeVerifyConclusion(result.summary);
    const currentRound = typeof card.verifyRound === 'number' && card.verifyRound >= 0 ? card.verifyRound : 0;

    // 验证者立刻释放
    if (this.agentBusy.get(cleanVerifier) === subtaskId) {
      this.agentBusy.delete(cleanVerifier);
    }

    if (result.passed) {
      const updated = applyCardWithRevision(
        card,
        getCardRevision(card),
        {
          columnId: 'done',
          subState: 'verified',
          verifierId: cleanVerifier,
          verifySummary: summary,
          lastIssues: undefined,
          claimedBy: null,
          claimedAt: null,
          leaseExpiresAt: undefined,
        },
        now,
      );
      if (!updated.ok) return updated;
      this.subtasks.set(subtaskId, updated.card);

      this.emitProgress({
        type: 'subtask_verified',
        at: now,
        projectId,
        subtaskId,
        actorId: cleanVerifier,
        subState: 'verified',
        verifyRound: currentRound,
        independentSubSession: Boolean(updated.card.independentSubSession),
        message: `验证通过：${updated.card.title}`,
      });

      const acceptanceCard = this.maybeFinalizeProject(projectId, now);
      return {
        ok: true,
        outcome: 'verified',
        card: { ...updated.card },
        ...(acceptanceCard ? { acceptanceCard } : {}),
      };
    }

    const issues = (result.issues ?? []).map((s) => summarizeVerifyConclusion(s, 160)).filter(Boolean);

    if (currentRound < this.maxVerifyRounds) {
      const nextRound = currentRound + 1;
      const updated = applyCardWithRevision(
        card,
        getCardRevision(card),
        {
          columnId: 'doing',
          subState: 'rework',
          workRole: 'executor',
          verifyRound: nextRound,
          verifySummary: summary,
          lastIssues: issues,
          claimedBy: null,
          claimedAt: null,
          leaseExpiresAt: undefined,
        },
        now,
      );
      if (!updated.ok) return updated;
      this.subtasks.set(subtaskId, updated.card);

      // 直回原 executorId 返工，不唤醒主脑，不发 interrupt
      this.emitProgress({
        type: 'rework_requested',
        at: now,
        projectId,
        subtaskId,
        actorId: card.executorId,
        subState: 'rework',
        verifyRound: nextRound,
        issues,
        message: `第 ${nextRound} 轮返工已直回 ${card.executorId ?? 'executor'}`,
      });

      return {
        ok: true,
        outcome: 'rework',
        card: { ...updated.card },
        reworkTarget: card.executorId,
      };
    }

    // 超过返工上限（>= 2），升级主脑裁决
    const updated = applyCardWithRevision(
      card,
      getCardRevision(card),
      {
        columnId: 'review',
        subState: 'escalated',
        verifySummary: summary,
        lastIssues: issues,
        claimedBy: null,
        claimedAt: null,
        leaseExpiresAt: undefined,
      },
      now,
    );
    if (!updated.ok) return updated;
    this.subtasks.set(subtaskId, updated.card);

    const leaderId = this.projectLeader.get(projectId) ?? null;
    this.emitInterrupt({
      kind: 'needs_decision',
      at: now,
      projectId,
      subtaskId,
      leaderId,
      title: `子单已达返工上限，等待主脑裁决：${updated.card.title}`,
      summary: summary || '交叉验证连续未通过，需人工或主脑介入。',
      verifyRound: currentRound,
      issues,
    });

    return {
      ok: true,
      outcome: 'escalated',
      card: { ...updated.card },
    };
  }

  /** 续约正在执行/验证的子单租约 */
  heartbeat(subtaskId: string, ownerId: string, leaseDurationMs?: number): { ok: true; leaseExpiresAt: number } | DispatchActionError {
    const card = this.subtasks.get(subtaskId);
    if (!card) return { ok: false, reason: 'subtask_not_found' };
    const clean = normalizeOwner(ownerId);
    if (!clean || card.claimedBy !== clean) return { ok: false, reason: 'not_claim_owner' };
    const now = this.nowFn();
    const leaseExpiresAt = now + (leaseDurationMs ?? this.defaultLeaseMs);
    const updated = applyCardWithRevision(card, getCardRevision(card), { leaseExpiresAt }, now);
    if (!updated.ok) return updated;
    this.subtasks.set(subtaskId, updated.card);
    this.emitProgress({
      type: 'heartbeat',
      at: now,
      projectId: updated.card.parentCardId || subtaskId,
      subtaskId,
      actorId: clean,
      subState: updated.card.subState,
      message: `${clean} 心跳续约`,
    });
    return { ok: true, leaseExpiresAt };
  }

  /** 扫描并回收所有超时未心跳的子单租约 */
  sweepExpiredLeases(now = this.nowFn()): { reclaimed: LeaseReclaimedEvent[] } {
    const reclaimed: LeaseReclaimedEvent[] = [];
    for (const [id, card] of this.subtasks.entries()) {
      const res = reclaimExpiredLease(card, now);
      if (res.reclaimed) {
        this.subtasks.set(id, res.card);
        if (this.agentBusy.get(res.event.previousOwner) === id) {
          this.agentBusy.delete(res.event.previousOwner);
        }
        reclaimed.push(res.event);
        this.emitProgress({
          type: 'lease_reclaimed',
          at: now,
          projectId: res.card.parentCardId || id,
          subtaskId: id,
          actorId: res.event.previousOwner,
          subState: res.card.subState,
          message: `租约超时已回收（原持有者：${res.event.previousOwner}）`,
          detail: res.event,
        });
      }
    }
    return { reclaimed };
  }

  private maybeFinalizeProject(projectId: string, now: number): AcceptanceCard | undefined {
    if (this.acceptanceCards.has(projectId)) return undefined;
    const childIds = this.projectSubtasks.get(projectId) ?? [];
    if (!childIds.length) return undefined;
    const children = childIds
      .map((id) => this.subtasks.get(id))
      .filter((c): c is DispatchCard => Boolean(c));
    if (children.length !== childIds.length) return undefined;
    if (!children.every((c) => c.subState === 'verified')) return undefined;

    const project = this.projects.get(projectId);
    const leaderId = this.projectLeader.get(projectId) ?? null;
    if (project) {
      const updated = applyCardWithRevision(
        project,
        getCardRevision(project),
        {
          columnId: 'review',
          subState: 'verified',
          verifySummary: summarizeVerifyConclusion(`全部 ${children.length} 张子单均已交叉验证通过`),
        },
        now,
      );
      if (updated.ok) this.projects.set(projectId, updated.card);
    }

    const summaries: Record<string, string> = {};
    for (const c of children) {
      summaries[c.id] = c.verifySummary ?? '';
    }
    const acceptanceCard: AcceptanceCard = {
      id: this.idFactory('accept'),
      projectId,
      leaderId,
      title: `合并验收：${project?.title ?? projectId}（${children.length}/${children.length} 已验证）`,
      columnId: 'review',
      subState: 'verified',
      subtaskIds: childIds.slice(),
      summaries,
      createdAt: now,
    };
    this.acceptanceCards.set(projectId, acceptanceCard);
    this.leaderSummaryDispatches.set(projectId, (this.leaderSummaryDispatches.get(projectId) ?? 0) + 1);

    this.emitInterrupt({
      kind: 'ready_for_acceptance',
      at: now,
      projectId,
      leaderId,
      title: acceptanceCard.title,
      summary: summarizeVerifyConclusion(`共 ${children.length} 张子单全部验证通过，可一次合并验收。`),
      acceptanceCard,
    });

    return acceptanceCard;
  }

  private emitProgress(event: ProgressEvent): void {
    this.onProgress?.(event);
  }

  private emitInterrupt(event: InterruptEvent): void {
    this.onInterrupt?.(event);
  }
}
