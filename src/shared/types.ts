export type VoiceState =
  | 'STANDBY'
  | 'GREETING'
  | 'LISTENING'
  | 'SPEAKING'
  | 'ERROR';

/**
 * 语音输入三档：
 * - vad：自由说，服务端判断停顿，说完就答
 * - ptt：按住说，松手才提交本轮
 * - cue：口令结束，只转写不回答，攒成整段指令后由结束口令一次性提交
 */
export type VoiceInputMode = 'vad' | 'ptt' | 'cue';

export type TaskState =
  | 'IDLE'
  | 'WORKING_SILENT'
  | 'AWAITING_APPROVAL'
  | 'REPORTING';

export type OrbVisualState =
  | 'STANDBY'
  | 'LISTENING'
  | 'SPEAKING'
  | 'WORKING_SILENT'
  | 'AWAITING_APPROVAL'
  | 'ERROR';

export interface TranscriptItem {
  id: string;
  role: 'user' | 'assistant' | 'system' | 'bot';
  text: string;
  timestamp: number;
  final: boolean;
  /** Bot 消息来源 */
  source?: string;
}

export interface ProjectWhitelistItem {
  id: string;
  name: string;
  aliases: string[];
  path: string;
  defaultAgent: 'agy' | 'claude-code' | 'codex' | 'opencode' | 'dsh';
  lastConversationId?: string;
}

export interface PendingApproval {
  approvalId: string;
  taskId: string;
  riskLevel: 'L1' | 'L2' | 'L3';
  riskReason: string;
  actionSummary: string;
  createdAt: number;
}

export interface TaskSummary {
  taskId: string;
  projectId: string;
  projectName: string;
  instruction: string;
  status: 'running' | 'awaiting_approval' | 'completed' | 'failed' | 'cancelled';
  progressText: string;
  stepCount: number;
  conversationId?: string;
  startedAt: number;
  endedAt?: number;
  error?: string;
}

export type BoardColumnId = 'acceptance' | 'attention' | 'running' | 'recent';

export interface BoardSignal {
  label: string;
  text: string;
  /** 优先级，0 最高，3 最低 */
  rank: number;
}

export interface BoardTaskView {
  id: string;
  title: string;
  status: string;
  attention: string | null;
  priority: string | null;
  workspace: string;
  sessionId: string | null;
  progressLabel: string;
  subtasksDone: number;
  subtasksTotal: number;
  running: boolean;
  signal: BoardSignal | null;
  reason: string | null;
  nextStep: string | null;
  tags: string[];
  activityAt: number;
  review: { at: number; sessionId: string } | null;
}

export type UsageRow = { day:string; project:string; task:string; taskKey:string; session:string; requests:number; compression:number; input:number; output:number; read:number; write:number };
export type UsageReport = { rows:UsageRow[]; compared:number; drift:number; scanned:number; missing:number; estimates:number; generatedAt:number; sourceMissing:boolean };
export interface BoardAnalytics {
  totals: { tasks: number; backlog: number; in_progress: number; blocked: number; done: number };
  completionTrend: { day: string; count: number }[];
  cycleTimeHours: { median: number; p90: number; sample: number };
  byWorkspace: { name: string; active: number; done: number }[];
  tokens: {
    sessions: number;
    totalTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
    maxPressure: number;
  };
  failures: { count: number; rate: number };
  activity: { day: string; count: number }[];
}

/** DSH 看板只读镜像 */
export interface BoardSnapshot {
  ok: boolean;
  error: string | null;
  generatedAt: number;
  savedAt: number | null;
  columns: Record<BoardColumnId, BoardTaskView[]>;
  /** 各列完整条数，含未展示项 */
  counts: Record<BoardColumnId, number>;
  analytics: BoardAnalytics | null;
  /** 供语音模型读取的限长摘要 */
  digest: string;
}

export interface BoardChecklistItem {
  id: string;
  text: string;
  done: boolean;
}

export type TrelloPriority = '' | 'low' | 'normal' | 'high';

/** 工单协作角色：主脑 / 执行副手 / 交叉验证者 */
export type CardWorkRole = 'leader' | 'executor' | 'verifier';

/** 4 列看板内的工单细粒度子状态与徽标数据（不增加列数） */
export type CardSubState =
  | 'queued'
  | 'executing'
  | 'pending_verify'
  | 'verified'
  | 'rework'
  | 'escalated';

/** 灵犀本地看板卡片 */
export interface TrelloCard {
  id: string;
  columnId: string;
  title: string;
  note: string;
  tags: string[];
  priority: TrelloPriority;
  due: string | null;
  checklist: BoardChecklistItem[];
  createdAt: number;
  updatedAt: number;
  /** 关联的 DSH 任务编号 */
  dshTaskId: string | null;
  /** 灵犀发往群聊或 Bot 的运行编号，与导入的任务区分 */
  runId: string | null;
  /**
   * 系统放置为 true，手动拖动后为 false，恢复默认列时保留手动位置 */
  autoPlaced: boolean;
  dshStatus: string | null;
  dshSignal: string | null;
  dshProgress: string | null;
  dshRunning: boolean;
  dshActivityAt: number;
  sessionId: string | null;
  /** 派单/结算时抓到的 Git 实时锚点；非 Git 目录或抓取失败时保持 undefined（旧 board.json 无此字段） */
  gitContext?: GitContext;
  /** 可选：乐观锁版本号（旧记录缺省视为 0） */
  revision?: number;
  /** 可选：单写者认领持有方 */
  claimedBy?: string | null;
  /** 可选：认领时间戳（ms） */
  claimedAt?: number | null;
  /** 可选：真父子工单 ID（不与 V1→V2 的 parentId 混淆） */
  parentCardId?: string;
  /** 可选：当前工单协作角色 */
  workRole?: CardWorkRole;
  /** 可选：执行副手 ID */
  executorId?: string;
  /** 可选：交叉验证者 ID */
  verifierId?: string;
  /** 可选：单路可用时是否启用独立只读子会话兜底验证 */
  independentSubSession?: boolean;
  /** 可选：当前返工/验证轮次（默认 0，上限 2） */
  verifyRound?: number;
  /** 可选：看板 4 列内部的细粒度子状态 */
  subState?: CardSubState;
  /** 可选：当前认领租约过期时间戳（ms） */
  leaseExpiresAt?: number;
  /** 可选：限长精简交叉验证结论 */
  verifySummary?: string;
}

/** 异步 git 指纹：分支、HEAD 提交、脏文件数。抓不到就是 undefined，绝不抛错。 */
export interface GitContext {
  repoPath: string;
  branch: string;
  headCommit: string;
  dirtyFiles: number;
  capturedAt: number;
}

export interface TrelloColumn {
  id: string;
  title: string;
}

export interface TrelloCardPatch {
  title?: string;
  note?: string;
  tags?: string[];
  priority?: TrelloPriority;
  due?: string | null;
  checklist?: BoardChecklistItem[];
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

export type TrelloAction =
  | { type: 'add-column'; title: string }
  | { type: 'rename-column'; id: string; title: string }
  | { type: 'remove-column'; id: string }
  | { type: 'move-column'; id: string; index: number }
  | { type: 'add-card'; columnId: string; title: string; note?: string }
  | { type: 'update-card'; id: string; patch: TrelloCardPatch }
  | { type: 'remove-card'; id: string }
  | { type: 'move-card'; id: string; columnId: string; index: number }
  | { type: 'set-auto-sync'; enabled: boolean }
  | { type: 'restore-columns' }
  | { type: 'sync-dsh' }
  /** 灵犀派单的执行进展 */
  | {
      type: 'run-update';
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
      parentCardId?: string;
      workRole?: CardWorkRole;
      executorId?: string;
      verifierId?: string;
      independentSubSession?: boolean;
      verifyRound?: number;
      subState?: CardSubState;
      leaseExpiresAt?: number;
      verifySummary?: string;
    };

export const TRELLO_MAX_COLUMNS = 12;
export const TRELLO_MAX_CARDS = 240;

export interface TrelloSnapshot {
  /** 语音查看或提醒点击的一次性定位提示，不落盘。 */
  reviewCardId?: string;
  ok: boolean;
  error: string | null;
  revision: number;
  updatedAt: number;
  autoSync: boolean;
  columns: TrelloColumn[];
  /** 数组顺序决定同列卡片的显示顺序 */
  cards: TrelloCard[];
  counts: Record<string, number>;
  /** 供语音模型读取的限长摘要 */
  digest: string;
}

export interface LingxiConfig {
  dashscopeApiKey: string;
  dashscopeWorkspaceId: string;
  realtimeEndpoint: string;
  realtimeModel: string;
  voice: string;
  wakeWordHotkey: string;
  silenceTimeoutSec: number;
  autoLaunch: boolean;
  /** 是否语音反馈任务结果 */
  taskVoiceFeedback: boolean;
  /** 实时语音累计 token 上限；0 表示不设上限，正整数表示上限（达到 90% 预警线暂停） */
  voiceTokenLimit: number;
  /** 本地文字测试模式 HTTP 接口（如本机 Magpie /v1/chat/completions） */
  textTestEndpoint?: string;
  /** 本地文字测试模式模型名 */
  textTestModel?: string;
  /** 本地文字测试模式可选 API Key */
  textTestApiKey?: string;
  /** 可选：显式指定 Codex CLI 路径 */
  codexPath?: string;
  /** 可选：显式绑定 Codex Desktop 调度对话线程 ID（用于 queue 推送） */
  codexThreadId?: string;
  /** 可选：显式指定 Antigravity (agy) CLI 路径 */
  agyPath?: string;
  /** 可选：首次环境体检引导是否已点击“跳过先用” */
  envSetupSkipped?: boolean;
  workspaceRoot: string;
  activeProjectId: string;
  projects: ProjectWhitelistItem[];
  /** 派单目标群聊 */
  dsBotGroup?: string;
  /** 派单时提及的成员 */
  dsBotMentions?: string[];
  /** 可选：DSH 三角色（executor/verifier/coordinator）对应的群成员名 */
  dsBotRoleMentions?: Partial<Record<'executor' | 'verifier' | 'coordinator', string>>;
}

/** 供界面使用的配置，不含密钥原文 */
export interface LingxiConfigView extends Omit<LingxiConfig, 'dashscopeApiKey'> {
  dashscopeApiKey: '';
  hasDashscopeApiKey: boolean;
  dashscopeApiKeyMasked: string;
  /** 开机启动是否实际生效 */
  autoLaunchApplied: boolean;
  /** 当前实时语音累计已用 token 数 */
  voiceTokenUsed: number;
  /** 实时语音预警暂停百分比（默认 90） */
  voiceTokenPausePercent: number;
}

/** 项目白名单管理调用的返回：view 永远是最新配置视图，error 存在时给用户看。 */
export interface ProjectManageResult {
  view: LingxiConfigView;
  error?: string;
}

export type EnvItemStatus = 'ready' | 'missing' | 'unreachable' | 'missing_token';

export interface EnvBriefItem {
  id: 'codex' | 'agy' | 'dsh' | 'text_gateway';
  status: EnvItemStatus;
  path?: string;
  endpoint?: string;
  source?: 'config' | 'env' | 'path' | 'fallback';
  reason: string;
  hint: string;
}

export interface EnvironmentBrief {
  checkedAt: number;
  recommendedBrain: 'codex' | 'agy' | null;
  items: EnvBriefItem[];
}

export interface EnvironmentCheckResult {
  agyAvailable: boolean;
  agyPath?: string;
  codexAvailable?: boolean;
  codexPath?: string;
  dshAvailable: boolean;
  dshPath?: string;
  sherpaAvailable: boolean;
  sherpaExports?: string[];
  kwsModelReady: boolean;
  ownerVoice?: 'ready'|'locked';
  kwsModelDir?: string;
  dashscopeKeyConfigured: boolean;
  brief?: EnvironmentBrief;
}

export interface RealtimeConnectivityTestInput {
  apiKey: string;
  workspaceId?: string;
  endpoint?: string;
  model?: string;
  voice?: string;
}

export interface RealtimeConnectivityTestResult {
  ok: boolean;
  latencyMs: number;
  endpoint: string;
  model: string;
  voice: string;
  sessionId?: string;
  message: string;
}

export type Leader = 'codex' | 'agy';
export type DeskState = 'draft' | 'queued' | 'starting' | 'running' | 'approval' | 'stale' | 'interrupted' | 'failed' | 'cancelled' | 'verified';
export type Attention = 'normal' | 'watch' | 'open' | 'quiet';
export interface DeskWorkerStatus {
  group: string;
  mention: string;
  runId?: string;
  status: 'waiting' | 'running' | 'completed' | 'failed';
}
export interface DeskItem {
  disposition?: 'partial'|'paused'|'closed'|'accepted';
  superseded?: boolean;
  acceptedParts?: string[];
  remaining?: string;
  decisionNote?: string;
  id: string;
  projectId: string;
  project: string;
  title: string;
  state: DeskState;
  leader?: Leader;
  attention: Attention;
  version: number;
  parentId?: string;
  lastActivityAt: number;
  message: string;
  workerStatus?: DeskWorkerStatus;
  preview?: boolean;
  unsaved?: boolean;
}
export interface DeskSummary {
  items: DeskItem[];
  popup?: DeskItem;
  thumbnail?: string;
  quiet: boolean;
  reportId?: string;
  revision: number;
}
export interface DeskReport extends DeskItem {
  instruction: string;
  workspace: string;
  files: string[];
  entries: { at:number; stage:string; text:string }[];
}
export interface DeskAction {
  type: 'decide' | 'choose' | 'later' | 'show' | 'report' | 'preview' | 'dismiss' | 'quiet' | 'watch' | 'cancel' | 'command' | 'submit' | 'continue' | 'handoff' | 'link-work' | 'advice' | 'read' | 'thumbnail' | 'retry-save';
  id?: string;
  workId?: string;
  decision?:'partial'|'pause'|'close'|'accept'|'reopen';
  parts?:string[];
  remaining?:string;
  expectedAt?:number;
  leader?: Leader;
  text?: string;
}
export interface DeskReply { ok:boolean; message:string; dispatched?:boolean; needsLeader?:boolean; report?:DeskReport; thumbnail?:string }
export interface LingxiSnapshot {
  /** 运行中应用包的完整版本，首个主进程快照到达前为空。 */
  appVersion?: string;
  desk?: DeskSummary;
  voiceState: VoiceState;
  taskState: TaskState;
  orbState: OrbVisualState;
  islandExpanded: boolean;
  activeProject: ProjectWhitelistItem | null;
  activeTask: TaskSummary | null;
  pendingApproval: PendingApproval | null;
  transcripts: TranscriptItem[];
  lastError: string | null;
  pttMode?: boolean;
  pttHolding?: boolean;
  /** 语音输入模式三档：自由说（自动断句）/ 按住说（手动收尾）/ 口令结束（蓄水池） */
  voiceInputMode?: VoiceInputMode;
  /** 口令结束模式下的蓄水草稿：已录但尚未提交的整段指令 */
  cueDraft?: string;
  /** 口令结束模式下正在蓄水（一段转写已到手、等后续或等口令） */
  cuePending?: boolean;
  /** 待机唤醒词监听中（主进程要求渲染层上送唤醒帧）；缺模型 / 会话中恒为 false。 */
  wakeListening?: boolean;
  /** 当天静默晨报；null 表示今天没有待办或已经推送过。默认绝不自动发声。 */
  morningDigest?: MorningDigest | null;
  /** 两段式续做：用户点了「续做」但还没二次确认时的预览条；null 表示没有待确认项。 */
  resumePreview?: ResumePreview | null;
  /** 记忆库水位：pinned 固定不淘汰的条数、active 可淘汰条数、total 合计；主进程读不到时为 undefined */
  memoryStats?: MemoryStats;
  /** 聊天记录已分离成独立悬浮窗；灵动岛里只留一个收回入口 */
  chatDetached?: boolean;
  /** 看板窗口当前是否可见；灵动岛上的「看板」按钮据此点亮 */
  boardOpen?: boolean;
  /** 阶段 2：静音调度状态条（零弹窗、不打断语音） */
  dispatchStatus?: {
    text: string;
    at: number;
    projectId?: string;
    subtaskId?: string;
    subState?: CardSubState;
  } | null;
  /** 阶段 2：主动打断事件（仅 error / needs_decision / ready_for_acceptance） */
  dispatchInterrupt?: {
    kind: 'error' | 'needs_decision' | 'ready_for_acceptance';
    title: string;
    summary: string;
    projectId: string;
    subtaskId?: string;
    cardId?: string;
    at: number;
  } | null;
  env: EnvironmentCheckResult;
}

/** Local display data only. Never broadcast memory text in a shared snapshot. */
export interface LibraryEntry {
  kind: 'personal' | 'project' | 'summary' | 'decision' | 'unavailable';
  decision?: 'confirmed' | 'revoked';
  temporary?: { id:number; state:'active'|'pending'|'expired'|'ended'|'superseded'; expiresAt:number|null; note:string; reason:string };
  original?: string;
  history?: { time: number; text: string }[];
  project: string;
  title: string;
  text: string;
  pinned: boolean;
  time: number;
}

/** 结构化记忆的条数水位，供灵动岛与看板展示。 */
export interface MemoryStats {
  pinned: number;
  active: number;
  total: number;
}

/** 晨报里的一条待办（来自看板 todo / doing 列）。 */
export interface MorningDigestItem {
  cardId: string;
  title: string;
  columnId: string;
  columnTitle: string;
  /** 卡片关联的项目目录；老卡片可能没有 */
  projectPath: string | null;
  gitContext?: GitContext;
}

/** 每日一次、幂等的静默晨报。 */
export interface MorningDigest {
  /** 本地日期 YYYY-MM-DD，幂等水位就是它 */
  date: string;
  total: number;
  items: MorningDigestItem[];
  createdAt: number;
}

/** 续做预览：只描述「点了续做之后会发生什么」，尚未派单。 */
export interface ResumePreview {
  cardId: string;
  title: string;
  instruction: string;
  projectPath: string | null;
  /** 命中拦截的原因码：branch-changed / head-changed / dirty */
  blockers: string[];
  /** 给用户看的高亮提示，最多两条 */
  messages: string[];
  /** 目标目录当前实时指纹；非 Git 仓库为 undefined（此时不拦截） */
  gitCurrent?: GitContext;
  createdAt: number;
}

/**
 * 运行状态汇总的成色。
 * fresh / partial 才带计数；stale、missing、unreadable、oversize、clock 都是降级态，
 * 一律不带计数，免得拿旧数字冒充现状。
 */
export type RuntimeHealthQuality =
  | 'fresh'
  | 'partial'
  | 'stale'
  | 'missing'
  | 'unreadable'
  | 'oversize'
  | 'clock';

/** 异常分类计数，对应 health.cjs 的六路来源。 */
export interface RuntimeHealthCounts {
  balance: number;
  limit: number;
  handoff: number;
  context: number;
  permission: number;
  gateway: number;
}

/** 额度窗口：已知 / 未知 / 接近上限 / 已耗尽。 */
export interface RuntimeHealthQuota {
  known: number;
  unknown: number;
  near: number;
  exhausted: number;
}

/**
 * 工作台能看到的全部运行状态：只有汇总，没有原文。
 * 主进程固定样本路径，渲染层既不能指定文件，也拿不到 health.json 内容。
 */
export interface RuntimeHealthReport {
  ok: boolean;
  quality: RuntimeHealthQuality | 'error';
  /** 失败原因码，只用于展示，不含原文；ok 为 true 时不存在 */
  reason?: string;
  /** 样本自带的采样时刻；降级态可能为 null */
  sampledAt: number | null;
  /** 主进程这次读取的时刻，用来判断渲染层手里是不是旧样本 */
  readAt: number;
  /** 观测覆盖到的范围 */
  coverage: string[];
  /** 明确没覆盖到的范围 */
  unobserved: string[];
  counts: RuntimeHealthCounts;
  quota: RuntimeHealthQuota;
}

export interface WindowRect {
  cutout?: boolean;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface LingxiIpcApi {
  getSnapshot(): Promise<LingxiSnapshot>;
  onSnapshot(callback: (snapshot: LingxiSnapshot) => void): () => void;
  /** 上报主窗口里可交互区域（相对窗口左上角，CSS px），主进程据此决定主窗口吃不吃鼠标 */
  setInteractiveRects(rects: WindowRect[]): void;
  /** 正在拖窗口：期间主窗口不许再切回穿透，否则拖拽会断 */
  setDragging(dragging: boolean): void;
  /** 主进程轮询系统光标的结果：光标是不是落在主窗口可交互区域里（悬停自动展开靠它驱动） */
  onCursorHover(callback: (inside: boolean) => void): () => void;
  setFocusable(focusable: boolean): void;
  /** 拖窗口：越过阈值时先 begin（主进程记下系统光标与窗口原点），之后每次移动调 moveWindow */
  beginWindowDrag(): void;
  /**
   * 拖拽移动一步。位置由主进程读系统光标重算（渲染层 screenX 在窗口自移动时会失真），
   * 所以不需要传位移量。
   */
  moveWindow(): void;
  /** 悬浮窗右下角拖拽缩放（聊天窗用）。 */
  resizeWindow(deltaWidth: number, deltaHeight: number): void;
  setIslandExpanded(expanded: boolean): Promise<LingxiSnapshot>;
  getConfig(): Promise<LingxiConfigView>;
  /** 未指定 dashscopeApiKey 时保留原值 */
  saveConfig(partial: Partial<LingxiConfig>): Promise<LingxiConfigView>;
  /** 清零实时语音累计已用 token 账本并返回最新配置视图 */
  resetVoiceUsage(): Promise<LingxiConfigView>;
  /** 本地文字测试模式：复用桌面选区/门禁/动作主链，并通过本地 HTTP 模型回复（不走实时语音） */
  sendTextTest(text: string): Promise<{ ok: boolean; reply: string; route: string }>;
  /** 弹出系统目录选择框让用户挑项目目录；取消返回 null。 */
  browseFolder(): Promise<string | null>;
  /** 项目白名单管理：add（带 path）/ remove、setActive（带 id）；返回 { view, error? }。 */
  manageProjects(
    action: 'add' | 'remove' | 'setActive',
    payload: { id?: string; path?: string },
  ): Promise<ProjectManageResult>;
  checkEnvironment(): Promise<EnvironmentCheckResult>;
  /** 打开系统文件选择器手动指定 codex / agy 可执行文件并重探环境；取消返回 null。 */
  pickBrainPath?(brain: 'codex' | 'agy'): Promise<EnvironmentCheckResult | null>;
  testQwenConnection(
    input?: Partial<RealtimeConnectivityTestInput>,
  ): Promise<RealtimeConnectivityTestResult>;
  quitApp(): void;
  /** 上传一块 16 kHz PCM 音频 */
  sendAudioChunk(pcm16kBase64: string): void;
  /** 开始语音会话，可配置问候 */
  startVoiceSession(options?: { greeting?: boolean }): Promise<LingxiSnapshot>;
  /** 挂断当前会话 */
  stopVoiceSession(): Promise<LingxiSnapshot>;
  /** 切换「按住说话（手动收尾）」与「自由对话（自动停顿识别）」；内部映射到三档模式。 */
  setPttMode?(enabled: boolean): Promise<LingxiSnapshot>;
  /** 直接切三档语音输入模式：vad / ptt / cue。 */
  setVoiceInputMode?(mode: VoiceInputMode): Promise<LingxiSnapshot>;
  /** 口令结束模式：立即把蓄水草稿作为一条完整指令提交。 */
  commitCueDraft?(): Promise<LingxiSnapshot>;
  /** 口令结束模式：清空蓄水草稿，不派单。 */
  clearCueDraft?(): Promise<LingxiSnapshot>;
  /** 按下开麦 */
  pttStart?(): Promise<LingxiSnapshot>;
  /** 松开关麦并提交 */
  pttStop?(): Promise<LingxiSnapshot>;
  /** 批准或拒绝待确认的操作 */
  respondApproval(approved: boolean): Promise<LingxiSnapshot>;
  /** 请求取消当前任务 */
  deskAction(action: DeskAction): Promise<DeskReply>;
  cancelTask(): Promise<LingxiSnapshot>;
  /** 接收主进程下发的 24 kHz 音频 */
  onReportAudio(callback:(id:number, chunks:string[])=>void):()=>void;
  reportEnded(id:number,stage:'started'|'played'|'interrupted'|'stopped'|'idle'):void;
  onAudioDelta(callback: (pcm24kBase64: string) => void): () => void;
  /** 打断并清空待播音频；带编号时播放线程要回一条同号回执 */
  onClearPlayback(callback: (reportId?: number) => void): () => void;
  /** 主进程请求切换麦克风状态 */
  onMicControl(callback: (active: boolean) => void): () => void;
  /** 上传 16 kHz 音频块 */
  sendWakeAudioChunk(pcm16kBase64: string): void;
  /** 打开独立看板 */
  openBoard(): void;
  selectReviewCard?(id: string): void;
  /** 把聊天记录分离成独立悬浮窗：可拖到桌面任意位置、可缩放、半透明。x/y 是拖出时的指针屏幕坐标。 */
  openChat(x?: number, y?: number): void;
  /** 从卡片里把聊天区拖出来：过阈值后开始，窗口跟着系统光标实时走，松手才决定留不留下。 */
  beginChatDrag(): void;
  chatDragMove(): void;
  endChatDrag(): void;
  /** 收回聊天窗，聊天记录回到灵动岛里。 */
  closeChat(): void;
  /** 聊天窗松手时调用：指针落在灵动岛卡片上就吸附回内嵌聊天区。 */
  snapChat(): void;
  /** DSH 看板镜像快照 */
  getUsage(): Promise<UsageReport>;
  getBoard(): Promise<BoardSnapshot>;
  onBoard(callback: (board: BoardSnapshot) => void): () => void;
  /** 灵犀本地看板快照 */
  getTrello(): Promise<TrelloSnapshot>;
  onBoardPage(callback:(page:'home'|'board')=>void):()=>void;
  onTrello(callback: (board: TrelloSnapshot) => void): () => void;
  trelloDispatch(action: TrelloAction): Promise<TrelloSnapshot>;
  /** 阶段 3 窄 IPC：最小权限只读看板摘要（脱敏）。 */
  boardShow?(input: { id: string }): Promise<{ id: string; title: string; columnId: string; revision: number; claimedBy: string | null } | null>;
  boardBrief?(): Promise<{ total: number; claimed: number; byColumn: Record<string, number>; cards: Array<{ id: string; title: string; columnId: string; revision: number; claimedBy: string | null }> } | null>;
  /** 阶段 3 窄 IPC：单写者认领卡片。 */
  boardClaim?(input: { id: string; owner: string; expectedRevision: number }): Promise<{ ok: boolean; reason?: string; revision?: number; claimedBy?: string | null; currentRevision?: number }>;
  /** 阶段 3 窄 IPC：释放卡片认领。 */
  boardUnclaim?(input: { id: string; owner: string; expectedRevision: number }): Promise<{ ok: boolean; reason?: string; revision?: number; claimedBy?: string | null; currentRevision?: number }>;
  /** 阶段 3 窄 IPC：带乐观锁的状态列流转。 */
  boardTransition?(input: { id: string; columnId: string; expectedRevision: number; owner?: string }): Promise<{ ok: boolean; reason?: string; revision?: number; currentRevision?: number; claimedBy?: string }>;
  /** 将 DSH 桌面窗口带到前台 */
  focusDsh(): void;
  /** 静默晨报：取当天摘要（幂等，不发声）。 */
  getMorningDigest(): Promise<MorningDigest | null>;
  /** 晨报「语音播报」按钮：只有用户点这一下才开口。 */
  speakMorningDigest(): Promise<boolean>;
  /** 运行状态：主进程只读汇总 CO-002 的 health.json，不接收渲染层路径、不返回原文。 */
  endTemporary(id:number):Promise<DeskReply>;
  onMemoryChanged(listener:()=>void):()=>void;
  getMemoryLibrary(): Promise<LibraryEntry[]>;
  getRuntimeHealth(): Promise<RuntimeHealthReport>;
  /** 第一段：点通知/续做 → 只弹确认条 + 后台比对 Git，不派单。 */
  requestResume(cardId: string): Promise<ResumePreview | null>;
  /** 第二段：用户确认后才真正派单。 */
  confirmResume(cardId: string): Promise<boolean>;
  /** 收起续做确认条。 */
  dismissResume(): Promise<LingxiSnapshot>;
  /** 阶段 2：用户对合并验收卡或升级卡的拍板（通过 / 返工）。 */
  dispatchDecision?(input: {
    cardId?: string;
    projectId?: string;
    subtaskId?: string;
    decision: 'accept' | 'rework';
    feedback?: string;
  }): Promise<{ ok: boolean; message: string }>;
  /** 自动更新（仅打包版生效）。 */
  getUpdaterState?(): Promise<UpdaterState>;
  checkForUpdates?(): Promise<UpdaterState>;
  downloadUpdate?(): Promise<UpdaterState>;
  installUpdate?(): Promise<{ ok: boolean }>;
  onUpdaterState?(callback: (state: UpdaterState) => void): () => void;
}

export type UpdaterStatus =
  | 'idle'
  | 'checking'
  | 'available'
  | 'downloading'
  | 'downloaded'
  | 'up_to_date'
  | 'error';

export interface UpdaterState {
  status: UpdaterStatus;
  currentVersion: string;
  version?: string;
  percent?: number;
  error?: string;
}

declare global {
  interface Window {
    lingxi?: LingxiIpcApi;
  }
}

