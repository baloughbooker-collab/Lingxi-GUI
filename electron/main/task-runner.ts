import type {
  CardSubState,
  CardWorkRole,
  GitContext,
  LingxiConfig,
  PendingApproval,
  ProjectWhitelistItem,
  TaskSummary,
} from '../../src/shared/types';
import type { AgentTaskEvent, CodingAgentAdapter } from './agent/adapter';
import type { ToolResponder } from './orchestrator';
import { captureGitContext } from './board/git-context';
import { currentProject, namedProject } from './projects';
import { classifyRisk } from './safety/safety-guard';
import {
  DispatchEngine,
  type InterruptEvent,
  type ProgressEvent,
  type VerifyResultInput,
} from './agent/dispatch-engine';

export type TaskPhase = 'idle' | 'working' | 'awaiting_approval' | 'settled';

export interface TaskBoardUpdate {
  execution?: 'waiting'|'uncertain';
  runId: string;
  title?: string;
  note?: string;
  status?: string | null;
  progress?: string | null;
  running?: boolean;
  activityAt?: number;
  sessionId?: string | null;
  /** 异步抓到的 Git 锚点；缺省表示本轮不更新（非 Git 目录即缺省） */
  gitContext?: GitContext;
  /** 并发调度与交叉验证字段（可选，向后兼容旧卡） */
  parentCardId?: string;
  workRole?: CardWorkRole;
  executorId?: string;
  verifierId?: string;
  independentSubSession?: boolean;
  verifyRound?: number;
  subState?: CardSubState;
  leaseExpiresAt?: number;
  verifySummary?: string;
}

export interface TaskTargetOverride {
  taskId?: string;
  leader?: 'codex' | 'agy';
  valid?: () => boolean;
  context?: string;
  raw?: string;
  audit?: import('./agent/adapter').StartTaskInput['audit'];
  workProject?: string;
  memoryTopic?: string;
  referenceProject?: string;
  group?: string;
  mentions?: string[];
  /** 用户要求原样写入/转交的负载；存在时硬拼到最终任务文本末尾，一字不改 */
  verbatimContent?: string;
}

export interface TaskRunnerHooks {
  recall?: (topic: string, from: string | undefined, cwd: string, raw:string) => Promise<{ matches: unknown[]; clarify?: unknown[] }>;
  loadConfig: () => LingxiConfig;
  adapter: CodingAgentAdapter;
  /** 以项目 BOT 的身份在群聊里回一条消息 */
  bot: (source: string, text: string) => void;
  /** 群聊「系统」行：派单出站指令等需要留痕的内容 */
  note?: (text: string) => void;
  /** 让灵犀用语音播报（主进程按「语音/文字」开关决定是否真的开口） */
  speak: (text: string) => void;
  /** 任务阶段变化：由主进程映射成 taskState / orbState 并刷新快照 */
  onChange: (phase: TaskPhase) => void;
  /** 获取默认派单目标（群与默认负责人），便于工具回传与看板备注 */
  resolveDefaultTarget?: () => { group: string; mentions: string[] };
  /** 实时同步任务状态到 Trello 看板 */
  onBoardUpdate?: (update: TaskBoardUpdate) => void;
  /** 结算时的轻量语义沉淀；实现方必须自己兜住所有异常，不许阻塞结算 */
  onSettle?: (info: SettleInfo) => void;
  /** 阶段 2：静音进度轨（仅状态条，零弹窗/零默认语音打断） */
  onProgress?: (event: ProgressEvent) => void;
  /** 阶段 2：打断轨（仅 error / needs_decision / ready_for_acceptance） */
  onInterrupt?: (event: InterruptEvent) => void;
}

/** 任务结算时交给 SessionSettler 的原始材料。 */
export interface SettleInfo {
  taskId: string;
  projectName: string;
  projectPath: string;
  instruction: string;
  outcome: 'completed' | 'failed' | 'cancelled';
  actor: string;
  result: string;
  startedAt: number;
  endedAt: number;
}

const MAX_PROGRESS_POSTS = 24;

/** 被 L3 守卫拦下、等用户点头后才真正派发的任务。 */
interface HeldDispatch extends Pick<TaskTargetOverride, "leader" | "audit" | "valid"> {
  reference?: string;
  taskId: string;
  instruction: string;
  projectId: string;
  projectPath: string;
  group?: string;
  mentions?: string[];
  /** 原样负载：存在时硬拼到任务文本末尾，禁止任何改写 */
  verbatimContent?: string;
  riskLevel: 'L1' | 'L2' | 'L3';
  riskReason: string;
  createdAt: number;
}

/** 原样负载在最终任务文本里的硬分隔标题；下游据此原封不动落盘。 */
const VERBATIM_HEADER = '【原样写入内容（严禁改写或缩略）】';

/** 把原样负载硬拼到任务文本末尾：只在有负载时追加，正文一个字符都不动。 */
function composeInstruction(instruction: string, verbatimContent?: string): string {
  const payload = verbatimContent ?? '';
  if (!payload.trim()) return instruction;
  return `${instruction}\n${VERBATIM_HEADER}\n${payload}`;
}

/** 看板卡片备注：同样把原样负载整段写进 note，供下游原封不动取用。 */
function composeCardNote(
  routeLabel: string,
  projectName: string,
  instruction: string,
  verbatimContent?: string,
): string {
  const payload = verbatimContent ?? '';
  if (!payload.trim()) {
    return `派单目标：${routeLabel}\n项目：${projectName}\n任务详情：${clip(instruction, 1500)}`;
  }
  return [
    `派单目标：${routeLabel}`,
    `项目：${projectName}`,
    `任务详情：${clip(instruction, 1500)}`,
    VERBATIM_HEADER,
    payload,
  ].join('\n');
}

/** 单行播报总上限（含省略号）：群聊一句话摘要的硬约束。 */
const ONE_LINER_LIMIT = 60;
/** 「完成：」前缀也占字数，正文上限还要给 clip 的省略号留一位。 */
const COMPLETION_PREFIX = '完成：';
const COMPLETION_LINE_LIMIT = ONE_LINER_LIMIT - COMPLETION_PREFIX.length - 1;
/** 「失败：」播报同样按单行上限收口，保持群聊两类播报一致。 */
const FAILURE_PREFIX = '失败：';
const FAILURE_LINE_LIMIT = ONE_LINER_LIMIT - FAILURE_PREFIX.length - 1;
/** firstSentence 的输出上限（含省略号）。 */
const FIRST_SENTENCE_LIMIT = 56;

function clip(text: string, limit: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
}

/** 群聊/播报用的一句话摘要：去掉代码块、markdown 与常见工单头，取核心结果。 */
export function firstSentence(text: string): string {
  const clean = text
    .replace(/```[\s\S]*?```/g, ' ')
    .replace(/^\s*\[[^\]]+\]\s*(?:@[^\s|]+\s*)?(?:PASS|FAIL|OK)\s*\|\s*/i, '')
    .replace(/[#*`>|]/g, '')
    .replace(/\s+/g, ' ')
    .trim();
  // 句读命中时含标点最多 56 字；没命中就截到 55 字再补省略号，同样不超 56
  const match = clean.match(/^[^。！？!?\n]{0,55}[。！？!?]/);
  const one = match ? match[0] : clip(clean, FIRST_SENTENCE_LIMIT - 1);
  return one.trim() || '任务完成';
}

/**
 * 指令里点名了哪个项目就用哪个，否则回落到当前项目。
 * 真名命中优先于别名命中：唤醒词「灵犀」同时也是 lingxi-agi 的别名，几乎每条语音指令都带它，
 * 不能让一个别名盖过指令里真正点名的项目（「灵犀，给 myapp 加个登录页」要落到 myapp）。
 */
export function pickProject(cfg: LingxiConfig, instruction: string): ProjectWhitelistItem | null {
  const named =
    namedProject(cfg, instruction) ??
    cfg.projects.find((p) =>
      p.aliases.some((alias) => alias.trim() !== '' && instruction.includes(alias)),
    );
  return named ?? currentProject(cfg);
}

/**
 * 语音工具到主脑任务的桥：assign_coding_task / respond_to_approval / get_task_status。
 * 不依赖 electron，可用真实 DshAdapter 在 Node 里跑通。
 */
export class TaskRunner {
  private eventRevision=0;
  private waiting = false;
  private stopping: 'pending'|'uncertain'|undefined;
  private task: TaskSummary | null = null;
  private approval: PendingApproval | null = null;
  private pending: HeldDispatch | null = null;
  private seq = 0;
  private progressPosts = 0;
  private activeGroup = '';
  private activeMentions: string[] = [];
  private lastActor = '';
  private lastResult = '';
  private lastActivityAt = 0;
  /** 当前任务的仓库目录，结算沉淀与 Git 比对都要用；不外泄到快照里。 */
  private activeProjectPath = '';
  /** 同步互斥锁：防止 assign() 在异步探活期间并发重入。 */
  private assignInFlight = false;
  /** 3 秒同文本防抖：避免连击或重复回调短时重发，但不阻断失败/取消后重派。 */
  private lastAssignFingerprint: { text: string; at: number } | null = null;
  /** 派前探测到的目标群是否忙碌，用于在 accepted 阶段区分排队提示。 */
  private activeGroupBusy: 'busy' | 'idle' | 'unknown' = 'unknown';
  readonly dispatchEngine: DispatchEngine;
  private leaseSweepTimer: ReturnType<typeof setInterval> | null = null;

  constructor(private readonly hooks: TaskRunnerHooks) {
    this.dispatchEngine = new DispatchEngine({
      onProgress: (ev) => this.hooks.onProgress?.(ev),
      onInterrupt: (ev) => this.hooks.onInterrupt?.(ev),
    });
  }

  /** 启动周期性租约回收定时器（退出时务必调用 dispose / stopLeaseSweep）。 */
  startLeaseSweep(intervalMs = 15_000): void {
    this.stopLeaseSweep();
    if (intervalMs <= 0) return;
    this.leaseSweepTimer = setInterval(() => {
      this.dispatchEngine.sweepExpiredLeases();
    }, intervalMs);
    this.leaseSweepTimer.unref?.();
  }

  stopLeaseSweep(): void {
    if (this.leaseSweepTimer) {
      clearInterval(this.leaseSweepTimer);
      this.leaseSweepTimer = null;
    }
  }

  dispose(): void {
    this.stopLeaseSweep();
  }

  heartbeatSubtask(subtaskId: string, ownerId: string, leaseDurationMs?: number) {
    return this.dispatchEngine.heartbeat(subtaskId, ownerId, leaseDurationMs);
  }

  completeSubtask(subtaskId: string, executorId: string, outputSummary: string) {
    return this.dispatchEngine.onExecutorDone(subtaskId, executorId, outputSummary);
  }

  submitVerifiedResult(subtaskId: string, verifierId: string, result: VerifyResultInput) {
    return this.dispatchEngine.onVerifyResult(subtaskId, verifierId, result);
  }

  /**
   * 异步补一张 Git 锚点：绝不阻塞派单主流程；抓不到（非 Git 目录 / 超时 / 无 git）就什么也不发。
   */
  private attachGitContext(taskId: string, projectPath: string): void {
    void captureGitContext(projectPath)
      .then((ctx) => {
        if (!ctx) return;
        this.hooks.onBoardUpdate?.({ runId: taskId, gitContext: ctx });
      })
      .catch(() => undefined);
  }

  getTask(): TaskSummary | null {
    return this.task;
  }

  getApproval(): PendingApproval | null {
    return this.approval;
  }

  assign(instruction: string, respond: ToolResponder, target?: TaskTargetOverride): void {
    if (this.assignInFlight) {
      respond(
        JSON.stringify({
          ok: false,
          error: '正在核验上一条派单请求，请稍候再试',
        }),
      );
      return;
    }
    this.assignInFlight = true;
    let answered = false;
    const finish = (json: string) => {
      if (answered) return;
      answered = true;
      this.assignInFlight = false;
      respond(json);
    };
    void this.assignInternal(instruction, finish, target).catch(() =>
      finish(JSON.stringify({ ok: false, error: '派单核验异常，请查询当前任务状态后再试' })));
  }

  private async assignInternal(
    instruction: string,
    respond: ToolResponder,
    target?: TaskTargetOverride,
  ): Promise<void> {
    const trimmed = instruction.trim();
    if (!trimmed) {
      respond(JSON.stringify({ ok: false, error: '任务指令为空' }));
      return;
    }
    const now = Date.now();
    if (
      this.lastAssignFingerprint &&
      now - this.lastAssignFingerprint.at < 3000 &&
      this.lastAssignFingerprint.text === trimmed
    ) {
      respond(JSON.stringify({ ok: false, error: '3 秒内已提交过相同指令，请勿重复派单' }));
      return;
    }

    const active = this.task;
    if (this.stopping) return respond(JSON.stringify({ok:false,error:'上次停止尚未确认，未重复启动'}));
    if (active && (active.status === 'running' || active.status === 'awaiting_approval')) {
      if (active.status === 'running' && this.hooks.adapter.isTaskAlive) {
        const alive = await this.hooks.adapter.isTaskAlive(active.taskId).catch(() => 'unknown' as const);
        if (this.task !== active || active.status !== 'running' || this.stopping)
          return respond(JSON.stringify({ok:false,error:'上一项状态刚刚变化，请核对最新结果'}));
        if (alive === 'terminated' && this.hooks.adapter.id==='desktop-brain') {
          this.onEvent({type:'failed',taskId:active.taskId,error:'主脑会话已结束，缺少最终回执。请核对结果。'});
          return respond(JSON.stringify({ok:false,error:'上一项缺少回执，未重复启动'}));
        }
        if (alive === 'terminated') {
          active.status = 'failed';
          active.endedAt = Date.now();
          active.error = 'DSH 侧已结束，自动核销本地状态';
          active.progressText = '已由 DSH 核销';
          this.approval = null;
          this.pending = null;
          this.hooks.onBoardUpdate?.({
            runId: active.taskId,
            status: 'blocked',
            running: false,
            progress: 'DSH 已结束（自动核销）',
            activityAt: Date.now(),
          });
          this.hooks.note?.(`检测到上一条任务（${clip(active.instruction, 30)}）已在 DSH 结束，已自动核销并放行新任务`);
        } else if (alive === 'unknown') {
          respond(
            JSON.stringify({
              ok: false,
              error: `无法确认上一条任务（${clip(active.instruction, 30)}）是否已结束，暂保留任务锁`,
            }),
          );
          return;
        } else {
          respond(
            JSON.stringify({
              ok: false,
              error: `已有任务在执行：${clip(active.instruction, 40)}，请等它结束或先问用户`,
            }),
          );
          return;
        }
      } else {
        respond(
          JSON.stringify({
            ok: false,
            error: `已有任务在执行：${clip(active.instruction, 40)}，请等它结束或先问用户`,
          }),
        );
        return;
      }
    }

    const cfg = this.hooks.loadConfig();
    const work = target?.workProject?.trim().toLowerCase();
    // 缺少结构化字段时，不能把“参考 A 的设计”误解析为“去修改 A”。
    const referenceCue = instruction.match(/(?:参考|借鉴|复用|照搬|沿用|模仿)([^，。！？\n]{1,60})/u);
    if (!target?.referenceProject && referenceCue && cfg.projects.some(p =>
      p.id !== currentProject(cfg)?.id && [p.name, ...p.aliases].some(alias => alias && referenceCue[1].includes(alias)))) {
      respond(JSON.stringify({ ok: false, error: '检测到跨项目参考。请分别填写工作项目、reference_project 和 memory_topic，尚未派单。' }));
      return;
    }
    const named = work ? cfg.projects.filter(p => [p.name, p.id, ...p.aliases].some(v => v.toLowerCase() === work)) : [];
    if (work && named.length !== 1) {
      respond(JSON.stringify({ ok: false, error: '执行项目不在白名单或重名，请确认要修改哪个项目' }));
      return;
    }
    const project = named[0] ?? (target?.referenceProject ? currentProject(cfg) : pickProject(cfg, instruction));
    if (!project) {
      respond(JSON.stringify({ ok: false, error: '还没有配置项目白名单，请先在灵犀设置里添加项目目录' }));
      return;
    }

    const fallbackTarget = this.hooks.resolveDefaultTarget?.() ?? { group: '', mentions: [] };
    const resolvedGroup = target?.group?.trim() || fallbackTarget.group;
    const explicitMentions = (target?.mentions ?? []).map((m) => m.trim()).filter(Boolean);
    const resolvedMentions = explicitMentions.length > 0 ? explicitMentions : fallbackTarget.mentions;
    // 原样负载只跟任务走，不参与项目名/风险判定，避免把负载里的词当指令去匹配
    const verbatimContent =
      typeof target?.verbatimContent === 'string' && target.verbatimContent.trim()
        ? target.verbatimContent
        : undefined;

    // 派单前分级守卫：L3 高危不可逆操作先在本地拦下，没有用户明确同意绝不启动 Adapter
    const verdict = classifyRisk(composeInstruction(instruction, verbatimContent));
    const riskLevel: 'L1' | 'L2' | 'L3' = verdict.level;

    // 绝对禁止（凭据外传 / 动系统目录）：用户点头也不放行，所以连审批卡都不发，直接拒绝
    if (verdict.hardBlock) {
      this.hooks.note?.(`已拒绝 · ${project.name}：${clip(instruction, 60)}（${verdict.reason}）`);
      respond(
        JSON.stringify({
          ok: false,
          error: `这条指令被安全守卫直接拒绝，不会派发，也不需要征询用户：${verdict.reason}。请原样告知用户原因，不要换个说法重试。`,
        }),
      );
      return;
    }

    const desktop = this.hooks.adapter.id === 'desktop-brain';
    if (desktop && !target?.leader) return respond(JSON.stringify({ok:false,error:'请先选择这次的主脑'}));
    let reference = target?.context;
    if (target?.referenceProject || target?.memoryTopic) {
      try {
        if (!target.memoryTopic || !this.hooks.recall) throw Error('请指定要参考的主题');
        const found = await this.hooks.recall(target.memoryTopic, target.referenceProject, project.path, target.raw ?? instruction);
        if (found.clarify || !found.matches.length) {
          respond(JSON.stringify({ ok: false, error: '没有唯一匹配，先确认参考来源或关键词，尚未派单', choices: found.clarify }));
          return;
        }
        const excerpt = JSON.stringify(found.matches);
        target.audit?.({stage:'参考出处',text:excerpt});
        reference = reference ? reference + '\n' + excerpt : excerpt;
      } catch (e) {
        respond(JSON.stringify({ ok: false, error: '无法读取参考资料，尚未派单：' + String(e) }));
        return;
      }
    }
    const brainName = desktop ? (target?.leader === 'codex' ? 'Codex' : '反重力') : this.hooks.adapter.displayName;
    if (!await this.hooks.adapter.isAvailable(target?.leader).catch(() => false)) {
      respond(JSON.stringify({ ok: false, error: desktop
        ? brainName + ' 不可用，请检查桌面主脑配置和 CLI 安装，不会转交 DSH'
        : '本地没有可用的派单后端：DS Bot 群聊、DSH 智能体、agy CLI 均不可用。' }));
      return;
    }
    if (target?.valid && !target.valid()) return respond(JSON.stringify({ok:false,error:'任务已撤销或项目发生变化'}));
    const task: TaskSummary = {
      taskId: target?.taskId ?? `task-${Date.now().toString(36)}-${++this.seq}`,
      projectId: project.id,
      projectName: project.name,
      instruction,
      status: 'running',
      progressText: desktop ? '正在提交给 ' + brainName : resolvedMentions.length
        ? `已受理，正在投递给 ${resolvedMentions.join('、')}…`
        : '已受理，正在投递到 DSH…',
      stepCount: 0,
      startedAt: Date.now(),
    };
    this.lastAssignFingerprint = { text: trimmed, at: Date.now() };
    this.waiting = desktop;
    this.task = task;
    this.lastActivityAt = task.startedAt;
    this.approval = null;
    this.progressPosts = 0;
    this.activeGroup = resolvedGroup;
    this.activeMentions = resolvedMentions;
    this.lastActor = desktop ? brainName : '';
    this.lastResult = '';
    this.pending = null;
    this.activeProjectPath = project.path;
    this.activeGroupBusy = 'unknown';

    const routeLabel = desktop ? brainName : resolvedGroup
      ? `${resolvedGroup}${resolvedMentions.length ? ` @${resolvedMentions.join(' @')}` : ''}`
      : resolvedMentions.length
        ? `DSH @${resolvedMentions.join(' @')}`
        : 'DSH';

    if (riskLevel === 'L3') {
      // 硬拦截：不写派单记录、不通知 Adapter，先把审批卡和语音询问交给用户
      this.pending = {
        leader: target?.leader, audit: target?.audit, valid: target?.valid,
        reference,
        taskId: task.taskId,
        instruction,
        projectId: project.id,
        projectPath: project.path,
        group: resolvedGroup || undefined,
        mentions: resolvedMentions.length > 0 ? resolvedMentions : undefined,
        verbatimContent,
        riskLevel,
        riskReason: verdict.reason,
        createdAt: Date.now(),
      };
      this.approval = {
        approvalId: `risk-${task.taskId}`,
        taskId: task.taskId,
        riskLevel,
        riskReason: verdict.reason,
        actionSummary: clip(instruction, 80),
        createdAt: Date.now(),
      };
      task.status = 'awaiting_approval';
      task.progressText = `高危操作待确认：${verdict.reason}`;
      this.hooks.note?.(`高危拦截 · ${project.name}：${clip(instruction, 60)}（${verdict.reason}）`);
      this.hooks.speak(
        `这条指令属于高危不可逆操作，${verdict.reason}。要执行「${clip(instruction, 40)}」吗？同意还是拒绝？`,
      );
      this.hooks.onChange('awaiting_approval');
      respond(
        JSON.stringify({
          ok: true,
          taskId: task.taskId,
          project: project.name,
          status: 'awaiting_approval',
          riskLevel,
          riskReason: verdict.reason,
          note: `这是 L3 高危操作，已拦下等待用户确认（${verdict.reason}）。请原样转告用户风险，并问他同意还是拒绝；他表态后调用 respond_to_approval，批准前不要宣称任务已开始`,
        }),
      );
      return;
    }

    if (!desktop && this.hooks.adapter.isGroupBusy) {
      this.activeGroupBusy = await this.hooks.adapter.isGroupBusy(resolvedGroup).catch(() => 'unknown' as const);
    }

    // 三段式回执第 1 段（本地受理，尚未拿到 DSH runId）：绝不提前宣称“已接单”
    this.hooks.note?.(`派单 → ${routeLabel} · ${project.name}：${clip(instruction, 60)}（详情见看板）`);
    this.hooks.bot(
      resolvedMentions[0] ?? project.name,
      desktop ? `已收到任务，等待 ${brainName} 启动回执。` : this.activeGroupBusy === 'busy'
        ? `正在投递到 ${routeLabel}（群当前忙碌，将进入排队）…`
        : `正在投递到 ${routeLabel}…`,
    );
    this.hooks.onBoardUpdate?.({
      runId: task.taskId,
      title: clip(instruction, 60),
      note: composeCardNote(routeLabel, project.name, instruction, verbatimContent),
      status: 'in_progress',
      running: !desktop,
      execution: desktop ? 'waiting' : undefined,
      progress: '正在提交给 ' + routeLabel,
      activityAt: Date.now(),
      workRole: 'leader',
      executorId: target?.leader ?? (desktop ? 'codex' : resolvedMentions[0] ?? 'dsh'),
      subState: 'queued',
      verifyRound: 0,
    });
    this.hooks.onChange(desktop ? 'idle' : 'working');
    this.attachGitContext(task.taskId, project.path);

    this.dispatch(task, {
      leader: target?.leader, audit: target?.audit, valid: target?.valid,
      reference,
      taskId: task.taskId,
      instruction,
      projectId: project.id,
      projectPath: project.path,
      group: resolvedGroup || undefined,
      mentions: resolvedMentions.length > 0 ? resolvedMentions : undefined,
      verbatimContent,
      riskLevel,
      riskReason: verdict.reason,
      createdAt: Date.now(),
    });

    respond(
      JSON.stringify({
        ok: true,
        taskId: task.taskId,
        project: project.name,
        group: resolvedGroup || undefined,
        mentions: resolvedMentions,
        riskLevel,
        groupBusy: this.activeGroupBusy,
        note: desktop ? '已受理，等待 ' + brainName + ' 启动回执。尚未确认执行，不能宣称已开工或已交给 DSH。' :
          this.activeGroupBusy === 'busy'
            ? '任务已受理并正在投递到 DSH（该群当前有其他任务在跑，将自动排队）。请用一句简短的话告知用户，完成后会自动播报'
            : '任务已受理并正在投递到 DSH。请用一句简短的话告知用户已派给哪个群的哪位成员；完成后会自动播报结果，不要逐字复述任务内容',
      }),
    );
  }

  respondApproval(approved: boolean, respond?: ToolResponder): boolean {
    const task = this.task;
    const approval = this.approval;
    if (!task || !approval || task.status !== 'awaiting_approval') {
      respond?.(JSON.stringify({ ok: false, error: '当前没有等待确认的操作' }));
      return false;
    }
    this.approval = null;

    // 本地 L3 拦截的分支：批准后才第一次真正调用 Adapter；拒绝则直接取消，Adapter 从未被调用
    const held = this.pending;
    if (held && held.taskId === task.taskId && approval.riskLevel === 'L3') {
      this.pending = null;
      if (!approved) {
        task.status = 'cancelled';
        task.endedAt = Date.now();
        task.progressText = `已拒绝高危操作：${held.riskReason}`;
        this.hooks.onBoardUpdate?.({
          runId: task.taskId,
          status: 'blocked',
          running: false,
          progress: `已拒绝：${clip(held.instruction, 60)}`,
          activityAt: Date.now(),
        });
        this.hooks.onChange('settled');
        this.settle({ taskId: task.taskId, projectName: task.projectName, projectPath: held.projectPath, instruction: task.instruction, outcome: 'cancelled', actor: this.lastActor, result: task.progressText, startedAt: task.startedAt, endedAt: task.endedAt });
        respond?.(JSON.stringify({ ok: true, approved: false, taskId: task.taskId, status: 'cancelled' }));
        return true;
      }
      task.status = 'running';
      this.lastActivityAt = Date.now();
      task.progressText = '高危操作已获批准，正在启动…';
      respond?.(JSON.stringify({ ok: true, approved: true, taskId: task.taskId, riskLevel: 'L3' }));
      this.dispatch(task, held);
      return true;
    }

    task.status = 'running';
    this.lastActivityAt = Date.now();
    task.progressText = approved ? '已批准，等待执行反馈' : '已拒绝，等待 DSH 处理';
    respond?.(JSON.stringify({ ok: true, approved }));
    this.waiting=true;
    this.hooks.onBoardUpdate?.({runId:task.taskId,execution:'waiting',running:false,progress:task.progressText,activityAt:Date.now()});
    this.hooks.onChange('idle');
    void this.hooks.adapter
      .respondApproval(task.taskId, approval.approvalId, approved)
      .catch(() => undefined);
    return true;
  }

  /** 真正把任务交给 Adapter：正常派单与 L3 批准后都走这里，保证只有一处启动点。 */
  private dispatch(task: TaskSummary, held: HeldDispatch): void {
    const routeLabel = this.hooks.adapter.id === 'desktop-brain' ? this.lastActor : held.group
      ? `${held.group}${held.mentions?.length ? ` @${held.mentions.join(' @')}` : ''}`
      : held.mentions?.length
        ? `DSH @${held.mentions.join(' @')}`
        : 'DSH';
    if (held.riskLevel === 'L3') {
      this.hooks.note?.(
        `派单 → ${routeLabel} · ${task.projectName}：${clip(held.instruction, 60)}（L3 已获批准，详情见看板）`,
      );
      this.hooks.bot(held.mentions?.[0] ?? task.projectName, `正在投递到 ${routeLabel}…`);
      this.hooks.onBoardUpdate?.({
        runId: task.taskId,
        title: clip(held.instruction, 60),
        note: [
          `派单目标：${routeLabel}`,
          `项目：${task.projectName}`,
          `风险等级：L3（${held.riskReason}）已获用户批准`,
          `任务详情：${clip(held.instruction, 1500)}`,
          ...(held.verbatimContent?.trim() ? [VERBATIM_HEADER, held.verbatimContent] : []),
        ].join('\n'),
        status: 'in_progress',
        running: false,
        execution: 'waiting',
        progress: '正在提交给 ' + routeLabel,
        activityAt: Date.now(),
      });
      this.hooks.onChange('idle');
      this.attachGitContext(task.taskId, held.projectPath);
    }
    if (held.valid && !held.valid()) {
      this.onEvent({ type: 'failed', taskId: task.taskId, error: '项目或任务已变更，未执行。' });
      return;
    }
    void this.hooks.adapter
      .startTask(
        {
          taskId: task.taskId,
          leader: held.leader, audit: held.audit,
          projectPath: held.projectPath,
          reference: held.reference,
          instruction: composeInstruction(held.instruction, held.verbatimContent),
          group: held.group,
          mentions: held.mentions,
        },
        (ev) => this.onEvent(ev),
      )
      .then(() => {
        // BrainAdapter 的 Promise 覆盖完整执行周期，其他适配器可能只确认接单。
        if (this.hooks.adapter.id === 'desktop-brain' && task.status === 'running') {
          this.onEvent({ type: 'failed', taskId: task.taskId, error: '主脑已返回但缺少最终结果，未确认完成' });
        }
      })
      .catch((err: unknown) => {
        this.onEvent({
          type: 'failed',
          taskId: task.taskId,
          error: err instanceof Error ? err.message : String(err),
        });
      });
  }

  cancel(respond?: ToolResponder): boolean {
    const task = this.task;
    if (!task || (task.status !== 'running' && task.status !== 'awaiting_approval')) {
      respond?.(JSON.stringify({ ok: false, error: '当前没有正在执行的任务' }));
      return false;
    }
    if (this.stopping==='pending') {
      respond?.(JSON.stringify({ok:true,status:'stopping',message:'已请求停止，等待确认。'}));
      return true;
    }
    const held = !!this.pending;
    this.approval = null;
    this.pending = null;
    if (held) {
      this.finishCancel(task);
      respond?.(JSON.stringify({ok:true,taskId:task.taskId,status:'cancelled'}));
      return true;
    }
    task.status='running';
    this.stopping='pending';
    this.waiting=true;
    const update=(text:string)=>{
      task.progressText=text;
      this.hooks.onBoardUpdate?.({runId:task.taskId,execution:'uncertain',running:false,progress:text,activityAt:Date.now()});
      this.hooks.onChange('idle');
    };
    update('已请求停止，正在等待停止回执。');
    respond?.(JSON.stringify({ok:true,taskId:task.taskId,status:'stopping',message:task.progressText}));
    const timer=setTimeout(()=>{
      if(this.task===task && this.stopping==='pending')update('尚未收到停止回执，无法确认已停止。下一项仍在等待。');
    },10000);
    timer.unref?.();
    void this.hooks.adapter.cancelTask(task.taskId).then(()=>{
      clearTimeout(timer);
      if (this.task===task) this.finishCancel(task);
    },(error:unknown)=>{
      clearTimeout(timer);
      if (this.task!==task) return;
      if(error instanceof Error && error.name==='AlreadyEnded'){
        this.stopping=undefined;
        this.onEvent({type:'failed',taskId:task.taskId,error:error.message});
        return;
      }
      this.stopping='uncertain';
      update('未能确认已停止，暂不启动下一项。请核对后重试停止。');
      this.hooks.bot(this.lastActor||task.projectName,task.progressText);
    });
    return true;
  }

  private finishCancel(task:TaskSummary) {
    this.stopping=undefined;
    const taskId=task.taskId;
    task.status = 'cancelled';
    task.endedAt = Date.now();
    task.progressText = '已取消';
    this.hooks.bot(this.activeMentions[0] ?? task.projectName, '已取消任务');
    this.hooks.onBoardUpdate?.({
      runId: taskId,
      status: 'blocked',
      running: false,
      progress: '已取消',
      activityAt: Date.now(),
    });
    this.hooks.onChange('settled');
    this.settle({
      taskId,
      projectName: task.projectName,
      projectPath: this.activeProjectPath,
      instruction: task.instruction,
      outcome: 'cancelled',
      actor: this.activeMentions[0] ?? task.projectName,
      result: '用户取消',
      startedAt: task.startedAt,
      endedAt: task.endedAt ?? Date.now(),
    });
    return true;
  }

  /**
   * 结算钩子：异步交给 SessionSettler，任何异常都在这里吞掉，绝不影响结算与语音挂断。
   */
  private settle(info: SettleInfo): void {
    try {
      this.hooks.onSettle?.(info);
    } catch {
      // 结算沉淀失败不影响任务结算
    }
  }

  async queryStatus<T>(includeDsh: boolean, probe: () => Promise<T>) {
    const dsh = includeDsh ? await probe().catch(() => null) : null;
    const task=this.task;
    if(task?.status==='running' && !this.stopping && this.hooks.adapter.id==='desktop-brain' && this.hooks.adapter.isTaskAlive){
      const stamp=this.eventRevision;
      const state=await this.hooks.adapter.isTaskAlive?.(task.taskId).catch(()=>'unknown');
      if(this.task===task && stamp===this.eventRevision && task.status==='running' && !this.stopping){
        if(state==='terminated')this.onEvent({type:'failed',taskId:task.taskId,error:'主脑会话已结束，未收到最终结果'});
        else if(state!=='alive' && !this.waiting)this.onEvent({type:'waiting',taskId:task.taskId,uncertain:true,summary:'暂时无法确认执行状态，等待新回执。'});
      }
    }
    return { local: this.statusPayload(), dsh };
  }

  localVerdict(now = Date.now()): string {
    const task = this.task;
    if (!task) return '灵犀暂无本地任务记录。';
    const label = task.projectName + ' · ';
    if (task.status === 'awaiting_approval') return label + '等待你确认。' + (this.approval?.actionSummary ?? task.progressText);
    if (task.status !== 'running') {
      const state = { completed: '已完成', failed: '未通过', cancelled: '已取消' }[task.status];
      return label + state + '。' + task.progressText;
    }
    if (this.stopping || this.waiting) return label+task.progressText;
    const age = Math.max(0, Math.floor((now - this.lastActivityAt) / 1000));
    return label + (age >= 120
      ? Math.floor(age / 60) + ' 分钟没有新消息，无法确认仍在执行。上次记录为 '
      : age + ' 秒前的进展为 ') + task.progressText;
  }

  statusPayload(): Record<string, unknown> {
    const task = this.task;
    if (!task) return { ok: true, task: null };
    return {
      ok: true,
      task: {
        taskId: task.taskId,
        project: task.projectName,
        group: this.activeGroup || undefined,
        assignee: this.lastActor || this.activeMentions[0] || undefined,
        instruction: clip(task.instruction, 120),
        status: task.status === 'running' && (this.waiting || Date.now() - this.lastActivityAt >= 120_000) ? 'unconfirmed' : task.status,
        lastActivityAt: task.endedAt ?? this.lastActivityAt,
        progress: task.progressText,
        result: this.lastResult || undefined,
        steps: task.stepCount,
      },
      pendingApproval: this.approval
        ? { actionSummary: this.approval.actionSummary, riskReason: this.approval.riskReason }
        : null,
    };
  }

  private onEvent(event: AgentTaskEvent): void {
    const task = this.task;
    if (
      !task ||
      this.stopping || event.taskId !== task.taskId ||
      task.status === 'completed' ||
      task.status === 'failed' ||
      task.status === 'cancelled'
    ) {
      return;
    }
    this.eventRevision++;
    this.lastActivityAt = Date.now();
    const source = this.lastActor || this.activeMentions[0] || task.projectName;

    switch (event.type) {
      case 'waiting': {
        this.waiting=true;
        task.progressText=event.summary;
        this.hooks.onBoardUpdate?.({runId:task.taskId,execution:event.uncertain?'uncertain':'waiting',running:false,progress:event.summary,activityAt:Date.now()});
        this.hooks.onChange('idle');
        return;
      }
      case 'accepted': {
        if (event.group) this.activeGroup = event.group;
        const queued = this.activeGroupBusy === 'busy';
        const msg = queued ? `DSH 已接收（${event.runId}，排队中）` : `DSH 已接收（${event.runId}）`;
        task.progressText = queued ? 'DSH 已接收，排队等待开工' : 'DSH 已接收，等待开工';
        this.hooks.bot(source, msg);
        this.hooks.onBoardUpdate?.({
          runId: task.taskId,
          status: 'in_progress',
          running: true,
          progress: task.progressText,
          activityAt: Date.now(),
          workRole: 'executor',
          subState: 'executing',
        });
        this.hooks.onChange('working');
        return;
      }
      case 'started':
        this.waiting=false;
        if (event.conversationId) task.conversationId = event.conversationId;
        if (event.group) this.activeGroup = event.group;
        if (event.mentions && event.mentions.length > 0) this.activeMentions = event.mentions;
        task.progressText = (this.activeMentions[0] ?? source) + ' 已开工';
        this.hooks.bot(this.activeMentions[0] ?? source, task.progressText);
        this.hooks.onBoardUpdate?.({
          runId: task.taskId,
          status: 'in_progress',
          running: true,
          progress: task.progressText,
          activityAt: Date.now(),
          sessionId: event.conversationId ?? null,
          workRole: 'executor',
          executorId: this.lastActor || this.activeMentions[0] || undefined,
          subState: 'executing',
        });
        this.hooks.onChange('working');
        return;
      case 'progress':
        this.waiting=false;
        if (event.actor) this.lastActor = event.actor;
        task.progressText = clip(event.summary, 160);
        task.stepCount += 1;
        if (this.progressPosts < MAX_PROGRESS_POSTS) {
          this.progressPosts += 1;
          this.hooks.bot(event.actor || source, event.summary);
        } else if (this.progressPosts === MAX_PROGRESS_POSTS) {
          this.progressPosts += 1;
          this.hooks.bot(source, '后续回执可在任务详情查看');
        }
        this.hooks.onBoardUpdate?.({
          runId: task.taskId,
          status: 'in_progress',
          running: true,
          progress: clip(event.summary, 120),
          activityAt: Date.now(),
          executorId: event.actor || this.lastActor || undefined,
          subState: /验证|复核|review|pending_verify/i.test(event.summary) ? 'pending_verify' : 'executing',
        });
        this.hooks.onChange('working');
        return;
      case 'notice':
        task.progressText = clip(event.text, 160);
        this.hooks.bot(source, event.text);
        this.hooks.speak(event.text);
        this.hooks.onChange('working');
        return;
      case 'approval_needed': {
        this.approval = {
          approvalId: event.approvalId,
          taskId: event.taskId,
          riskLevel: 'L2',
          riskReason: event.riskReason,
          actionSummary: event.actionSummary,
          createdAt: Date.now(),
        };
        task.status = 'awaiting_approval';
        task.progressText = `等待你确认：${clip(event.actionSummary, 60)}`;
        this.hooks.bot(source, `需要你确认：${clip(event.actionSummary, 60)}`);
        this.hooks.onBoardUpdate?.({
          runId: task.taskId,
          status: 'in_progress',
          running: false,
          progress: `等待确认：${clip(event.actionSummary, 60)}`,
          activityAt: Date.now(),
        });
        this.hooks.onChange('awaiting_approval');
        this.hooks.speak(`有个操作需要你确认：${clip(event.actionSummary, 60)}。同意还是拒绝？`);
        return;
      }
      case 'completed': {
        if (event.conversationId) task.conversationId = event.conversationId;
        const who = event.actor || this.lastActor || this.activeMentions[0] || task.projectName;
        const oneLiner = firstSentence(event.summary);
        // 「完成：${oneLiner}」整行必须 <= 60 字（含省略号），前缀另算
        const completionLine = `${COMPLETION_PREFIX}${clip(oneLiner, COMPLETION_LINE_LIMIT)}`;
        const genericOnly = /^任务(已)?完成[。!！]?$|^已完成[。!！]?$/.test(oneLiner);
        const voiceReport = genericOnly
          ? `${who} 完成了「${clip(task.instruction, 24)}」任务。`
          : `${who} 完成了任务：${oneLiner}`;
        this.lastActor = who;
        this.lastResult = clip(event.summary, 400);
        task.status = 'completed';
        task.endedAt = Date.now();
        task.progressText = `${who} 已完成：${oneLiner}`;
        this.approval = null;
        this.hooks.bot(who, completionLine);
        this.hooks.onBoardUpdate?.({
          runId: task.taskId,
          status: 'done',
          running: false,
          note: `派单目标：${this.activeGroup || who}${this.activeGroup && this.activeMentions.length ? ` @${this.activeMentions.join(' @')}` : ''}\n执行人：${who}\n任务详情：${clip(task.instruction, 800)}\n完成反馈：${this.lastResult || oneLiner}`,
          progress: `${who} 完成：${clip(oneLiner, 52)}`,
          activityAt: Date.now(),
          sessionId: task.conversationId ?? null,
          workRole: 'verifier',
          executorId: who,
          verifierId: who === 'codex' ? 'agy' : who === 'agy' ? 'codex' : `${who}-verifier`,
          independentSubSession: who === 'codex' || who === 'agy' ? undefined : true,
          subState: 'verified',
          verifySummary: clip(oneLiner, 120),
        });
        this.hooks.speak(voiceReport);
        this.hooks.onChange('settled');
        this.settle({
          taskId: task.taskId,
          projectName: task.projectName,
          projectPath: this.activeProjectPath,
          instruction: task.instruction,
          outcome: 'completed',
          actor: who,
          result: event.summary || oneLiner,
          startedAt: task.startedAt,
          endedAt: task.endedAt ?? Date.now(),
        });
        return;
      }
      case 'failed': {
        const who = event.actor || this.lastActor || this.activeMentions[0] || task.projectName;
        task.status = 'failed';
        task.endedAt = Date.now();
        task.error = event.error;
        task.progressText = clip(event.error, 160);
        this.approval = null;
        this.hooks.bot(who, `${FAILURE_PREFIX}${clip(event.error, FAILURE_LINE_LIMIT)}`);
        this.hooks.onBoardUpdate?.({
          runId: task.taskId,
          status: 'blocked',
          running: false,
          progress: `${who} 失败：${clip(event.error, 80)}`,
          activityAt: Date.now(),
          executorId: who,
          subState: 'escalated',
          verifySummary: clip(event.error, 120),
        });
        this.hooks.speak(`${who} 执行任务出错了：${clip(event.error, 80)}`);
        this.hooks.onChange('settled');
        this.settle({
          taskId: task.taskId,
          projectName: task.projectName,
          projectPath: this.activeProjectPath,
          instruction: task.instruction,
          outcome: 'failed',
          actor: who,
          result: event.error,
          startedAt: task.startedAt,
          endedAt: task.endedAt ?? Date.now(),
        });
        return;
      }
    }
  }
}
