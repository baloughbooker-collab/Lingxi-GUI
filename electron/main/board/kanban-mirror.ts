/**
 * DSH 看板镜像：灵犀不自己存任务，唯一数据源是 DSH 的 super-kanban 状态文件。
 * 只读 state.json（任务/列）+ session_projcache（token 与上下文压力），按插件同一套规则分列。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type {
  BoardAnalytics,
  BoardColumnId,
  BoardSnapshot,
  BoardTaskView,
} from '../../../src/shared/types';

const DAY_MS = 86_400_000;
const POLL_MS = 5000;
const DEBOUNCE_MS = 500;
const MAX_COLUMN_ITEMS = 30;
// Only the synchronous board pressure sample is capped. The usage worker reads all sessions.
const MAX_TOKEN_SESSIONS = 24;
const TREND_DAYS = 7;
const CYCLE_WINDOW_DAYS = 30;

interface RawHistoryEntry {
  at?: string | number;
  by?: string;
  kind?: string;
  from?: string;
  to?: string;
  note?: string;
}

interface RawArtifact {
  id?: string;
  name?: string;
  path?: string;
  absPath?: string;
  kind?: string;
  time?: number;
  missing?: boolean;
}

interface RawTask {
  id: string;
  title?: string;
  status?: string;
  attention?: string | null;
  priority?: string | null;
  tags?: string[];
  origin?: string;
  projectName?: string;
  workspaceId?: string | null;
  workspaceTitle?: string | null;
  workspacePath?: string | null;
  primarySessionId?: string | null;
  progress?: number | null;
  completionBasis?: string | null;
  subtasks?: { text?: string; done?: boolean }[];
  milestones?: { text?: string; done?: boolean }[];
  artifacts?: RawArtifact[];
  sessionContext?: {
    sessionId?: string;
    title?: string;
    isLive?: boolean;
    lastTurnEnd?: string;
    lastActivityAt?: number;
    turnCount?: number;
  };
  issues?: { text?: string; severity?: string; sessionId?: string }[];
  nextSteps?: string[];
  acceptanceCriteria?: string;
  ai?: { reason?: string; engine?: string; confidence?: number };
  createdAt?: string | number;
  updatedAt?: string | number;
  lastActivityAt?: string | number;
  archived?: boolean;
  pinned?: boolean;
  dueDate?: string | null;
  relations?: { type?: string; taskId?: string }[];
  history?: RawHistoryEntry[];
  review?: { at?: number; sessionId?: string; kind?: string } | null;
}

interface RawState {
  savedAt?: string;
  tasks?: RawTask[];
  settings?: { initialDays?: number };
  activity?: { day: string; count: number }[];
}

interface Signal {
  label: string;
  text: string;
  rank: number;
}

const ATTENTION_LABELS: Record<string, string> = {
  waiting_user: '待你确认',
  review: '待确认进度',
  acceptance: '待验收',
  interrupted: '执行中断',
};

function timeValue(value: unknown): number {
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isNaN(parsed) ? 0 : parsed;
  }
  return 0;
}

function clip(text: string, limit: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
}

function localDayKey(ms: number): string {
  const date = new Date(ms);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part) => String(part).padStart(2, '0'))
    .join('-');
}

function taskActivityAt(task: RawTask): number {
  const base = timeValue(task.lastActivityAt) || timeValue(task.createdAt);
  const userEdits = (task.history ?? [])
    .filter((entry) => entry?.by === 'user')
    .map((entry) => timeValue(entry.at));
  return Math.max(base, ...userEdits);
}

function isRunning(task: RawTask): boolean {
  return task.sessionContext?.isLive === true;
}

function subtasksOf(task: RawTask): { text: string; done: boolean }[] {
  const raw = Array.isArray(task.subtasks) ? task.subtasks : null;
  if (raw) {
    return raw
      .filter((item) => item && typeof item.text === 'string' && item.text.trim())
      .map((item) => ({ text: item.text!.trim(), done: item.done === true }));
  }
  return (Array.isArray(task.milestones) ? task.milestones : [])
    .filter((item) => item && typeof item.text === 'string' && item.text.trim())
    .slice(0, 12)
    .map((item) => ({ text: item.text!.trim(), done: item.done === true }));
}

function primaryArtifact(task: RawTask): RawArtifact | null {
  const list = (Array.isArray(task.artifacts) ? task.artifacts : []).filter(
    (item) => item && (item.path || item.absPath) && item.missing !== true,
  );
  list.sort(
    (left, right) =>
      Number(right.kind === 'deliverable') - Number(left.kind === 'deliverable') ||
      (Number(right.time) || 0) - (Number(left.time) || 0),
  );
  return list[0] ?? null;
}

function isAccepted(task: RawTask): boolean {
  return task.status === 'done' && task.completionBasis === 'user';
}

function canAcceptTask(task: RawTask, artifact: RawArtifact | null): boolean {
  return Boolean(
    isAccepted(task) ||
      (!isRunning(task) &&
        (task.acceptanceCriteria ||
          artifact?.kind === 'deliverable' ||
          task.status === 'done' ||
          task.review?.sessionId)),
  );
}

/** 与插件 taskSignal 同构；灵犀没有宿主会话状态，所以没有「待处理请求」这一档。 */
function computeSignal(task: RawTask, index: Map<string, RawTask>, now: number): Signal | null {
  if (task.status === 'done') return null;
  const running = isRunning(task);
  const dependency = (task.relations ?? []).find(
    (link) => link.type === 'depends_on' && index.get(link.taskId ?? '')?.status !== 'done',
  );
  if (dependency) {
    const target = index.get(dependency.taskId ?? '');
    return { label: '等待依赖', text: target?.title ?? '关联任务不可用', rank: 1 };
  }
  const issue =
    task.issues?.find((item) => item.severity === 'high') ?? task.issues?.[0] ?? null;
  if (!running && task.sessionContext?.lastTurnEnd === 'error') {
    return { label: '执行失败', text: issue?.text || task.ai?.reason || '', rank: 1 };
  }
  if (task.status === 'blocked' || issue) {
    return { label: '待处理问题', text: issue?.text || task.nextSteps?.[0] || '', rank: 1 };
  }
  if (!running && (task.attention === 'review' || task.attention === 'acceptance')) {
    const artifact = primaryArtifact(task);
    const deliverable = artifact?.kind === 'deliverable' ? artifact : null;
    const ready = Boolean(deliverable) || task.attention === 'acceptance';
    return {
      label: ready ? '待验收' : ATTENTION_LABELS.review!,
      text: deliverable?.name || task.ai?.reason || '',
      rank: 2,
    };
  }
  if (!running && task.attention && ATTENTION_LABELS[task.attention]) {
    return {
      label: ATTENTION_LABELS[task.attention]!,
      text: task.nextSteps?.[0] || task.ai?.reason || '',
      rank: task.attention === 'waiting_user' ? 1 : 2,
    };
  }
  const today = localDayKey(now);
  if (task.dueDate && task.dueDate <= today) {
    return {
      label: task.dueDate < today ? '已逾期' : '今天到期',
      text: task.dueDate,
      rank: 2,
    };
  }
  if (!running && task.status === 'in_progress' && now - taskActivityAt(task) > 7 * DAY_MS) {
    return { label: '久未更新', text: task.nextSteps?.[0] || '', rank: 3 };
  }
  return null;
}

function progressLabel(task: RawTask): string {
  const items = subtasksOf(task);
  if (items.length) return `${items.filter((item) => item.done).length}/${items.length} 项`;
  if (task.status === 'done') return '已完成';
  const value = typeof task.progress === 'number' ? Math.round(task.progress) : null;
  return value === null ? '进度未知' : `${value}%`;
}

function toView(task: RawTask, signal: Signal | null): BoardTaskView {
  const items = subtasksOf(task);
  return {
    id: task.id,
    title: clip(task.title ?? '未命名任务', 80),
    status: task.status ?? 'in_progress',
    attention: task.attention ?? null,
    priority: task.priority ?? null,
    workspace: task.workspaceTitle || task.projectName || '未分组',
    sessionId: task.sessionContext?.sessionId || task.primarySessionId || null,
    progressLabel: progressLabel(task),
    subtasksDone: items.filter((item) => item.done).length,
    subtasksTotal: items.length,
    running: isRunning(task),
    signal,
    reason: task.ai?.reason ? clip(task.ai.reason, 80) : null,
    nextStep: task.nextSteps?.[0] ? clip(task.nextSteps[0], 80) : null,
    tags: (task.tags ?? []).slice(0, 4),
    activityAt: taskActivityAt(task),
    review: task.review?.sessionId
      ? { at: Number(task.review.at) || 0, sessionId: task.review.sessionId }
      : null,
  };
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const at = Math.min(sorted.length - 1, Math.max(0, Math.round((sorted.length - 1) * p)));
  return sorted[at]!;
}

export interface KanbanMirrorOptions {
  /** DSH_HOME；默认取环境变量或 ~/.dsh */
  dshHome?: string;
  onChange?: (snapshot: BoardSnapshot) => void;
}

export class KanbanMirror {
  private readonly statePath: string;
  private readonly cacheDir: string;
  private readonly onChange?: (snapshot: BoardSnapshot) => void;
  private cached: BoardSnapshot | null = null;
  private views: BoardTaskView[] = [];
  private signature = '';
  private timer: NodeJS.Timeout | null = null;
  private poll: NodeJS.Timeout | null = null;
  private watcher: fs.FSWatcher | null = null;
  private readonly projcache = new Map<string, { mtimeMs: number; value: ProjcacheUsage }>();

  constructor(options: KanbanMirrorOptions = {}) {
    const home = options.dshHome || process.env.DSH_HOME || path.join(os.homedir(), '.dsh');
    this.statePath = path.join(home, 'storages', 'super-kanban', 'state.json');
    this.cacheDir = path.join(home, 'storages', 'session_projcache', 'sessions');
    this.onChange = options.onChange;
  }

  start(): void {
    if (this.poll) return;
    this.poll = setInterval(() => this.check(), POLL_MS);
    this.poll.unref?.();
    try {
      this.watcher = fs.watch(path.dirname(this.statePath), { persistent: false }, () =>
        this.schedule(),
      );
    } catch {
      // 目录不存在或不支持监听：靠轮询兜底
    }
    this.check(true);
  }

  dispose(): void {
    if (this.poll) clearInterval(this.poll);
    if (this.timer) clearTimeout(this.timer);
    this.poll = null;
    this.timer = null;
    this.watcher?.close();
    this.watcher = null;
  }

  snapshot(): BoardSnapshot {
    return this.cached ?? this.refresh();
  }

  /** 给语音模型用的定长摘要：每次重新生成，不追加历史。 */
  digest(): string {
    return this.snapshot().digest;
  }

  /** 未截断的任务视图：灵犀自己的看板用它来同步 DSH 状态。 */
  allTasks(): BoardTaskView[] {
    if (!this.cached) this.refresh();
    return this.views;
  }

  refresh(): BoardSnapshot {
    const snapshot = this.build();
    this.cached = snapshot;
    return snapshot;
  }

  private schedule(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.check(true), DEBOUNCE_MS);
  }

  private check(force = false): void {
    let signature = '';
    try {
      const stat = fs.statSync(this.statePath);
      signature = `${stat.mtimeMs}:${stat.size}`;
    } catch {
      signature = 'missing';
    }
    if (!force && signature === this.signature) return;
    this.signature = signature;
    const snapshot = this.refresh();
    this.onChange?.(snapshot);
  }

  private build(): BoardSnapshot {
    const now = Date.now();
    let raw: RawState;
    try {
      raw = JSON.parse(fs.readFileSync(this.statePath, 'utf8')) as RawState;
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.views = [];
      return {
        ok: false,
        error: `读不到 DSH 看板数据（${this.statePath}）：${message}`,
        generatedAt: now,
        savedAt: null,
        columns: { acceptance: [], attention: [], running: [], recent: [] },
        counts: { acceptance: 0, attention: 0, running: 0, recent: 0 },
        analytics: null,
        digest: '看板数据暂时读不到。',
      };
    }

    const tasks = (raw.tasks ?? []).filter((task) => task && task.id && !task.archived);
    const index = new Map(tasks.map((task) => [task.id, task]));
    const cutoff = now - (Number(raw.settings?.initialDays) || 7) * DAY_MS;

    const rows = tasks
      .filter((task) => {
        const at = taskActivityAt(task);
        const historical =
          at > 0 &&
          at < cutoff &&
          task.origin !== 'manual' &&
          !task.pinned &&
          !(task.dueDate && task.status !== 'done') &&
          !isRunning(task);
        return !historical;
      })
      .map((task) => ({
        task,
        signal: computeSignal(task, index, now),
        artifact: primaryArtifact(task),
      }));
    rows.sort((a, b) => taskActivityAt(b.task) - taskActivityAt(a.task) || a.task.id.localeCompare(b.task.id));

    const acceptance = rows
      .filter(
        ({ task, signal, artifact }) =>
          signal?.label === '待验收' && !isAccepted(task) && canAcceptTask(task, artifact),
      )
      .map(({ task, signal }) => toView(task, signal));
    const attention = rows.filter(({ signal }) => signal).map(({ task, signal }) => toView(task, signal));
    const running = rows.filter(({ task }) => isRunning(task)).map(({ task, signal }) => toView(task, signal));
    const recent = rows.map(({ task, signal }) => toView(task, signal));
    this.views = recent;

    const columns: Record<BoardColumnId, BoardTaskView[]> = {
      acceptance: acceptance.slice(0, MAX_COLUMN_ITEMS),
      attention: attention.slice(0, MAX_COLUMN_ITEMS),
      running: running.slice(0, MAX_COLUMN_ITEMS),
      recent: recent.slice(0, MAX_COLUMN_ITEMS),
    };

    const counts = {
      acceptance: acceptance.length,
      attention: attention.length,
      running: running.length,
      recent: recent.length,
    };

    return {
      ok: true,
      error: null,
      generatedAt: now,
      savedAt: timeValue(raw.savedAt) || null,
      columns,
      counts,
      analytics: this.analytics(tasks, rows, raw, now),
      digest: this.buildDigest(columns, counts, tasks, now),
    };
  }

  private analytics(
    tasks: RawTask[],
    rows: { task: RawTask; signal: Signal | null }[],
    raw: RawState,
    now: number,
  ): BoardAnalytics {
    const byStatus = { backlog: 0, in_progress: 0, blocked: 0, done: 0 };
    for (const task of tasks) {
      const key = task.status as keyof typeof byStatus;
      if (key in byStatus) byStatus[key] += 1;
    }

    // 完成趋势与周期：只认 history 里真正落到 done 的时间点
    const doneAt = new Map<string, number>();
    for (const task of tasks) {
      for (const entry of task.history ?? []) {
        if (entry?.kind === 'status' && entry.to === 'done') {
          const at = timeValue(entry.at);
          const prev = doneAt.get(task.id) ?? 0;
          if (at > prev) doneAt.set(task.id, at);
        }
      }
    }
    const trend: { day: string; count: number }[] = [];
    for (let offset = TREND_DAYS - 1; offset >= 0; offset -= 1) {
      trend.push({ day: localDayKey(now - offset * DAY_MS), count: 0 });
    }
    const trendIndex = new Map(trend.map((item) => [item.day, item]));
    for (const at of doneAt.values()) {
      const bucket = trendIndex.get(localDayKey(at));
      if (bucket) bucket.count += 1;
    }

    const createdAt = new Map(tasks.map((task) => [task.id, timeValue(task.createdAt)]));
    const cycles: number[] = [];
    for (const [taskId, at] of doneAt) {
      if (now - at > CYCLE_WINDOW_DAYS * DAY_MS) continue;
      const created = createdAt.get(taskId) ?? 0;
      if (created > 0 && at > created) cycles.push((at - created) / 3_600_000);
    }
    cycles.sort((a, b) => a - b);

    const workspaces = new Map<string, { name: string; active: number; done: number }>();
    for (const task of tasks) {
      const name = task.workspaceTitle || task.projectName || '未分组';
      const bucket = workspaces.get(name) ?? { name, active: 0, done: 0 };
      if (task.status === 'done') bucket.done += 1;
      else bucket.active += 1;
      workspaces.set(name, bucket);
    }

    const sessionIds = new Set<string>();
    for (const { task } of rows) {
      const id = task.sessionContext?.sessionId || task.primarySessionId;
      if (id && sessionIds.size < MAX_TOKEN_SESSIONS && /^[a-zA-Z0-9_-]+$/.test(id)) sessionIds.add(id);
    }
    const usage = { sessions: 0, totalTokens: 0, outputTokens: 0, cacheReadTokens: 0, maxPressure: 0 };
    for (const id of sessionIds) {
      const row = this.readProjcache(id);
      if (!row) continue;
      usage.sessions += 1;
      usage.totalTokens += row.totalTokens;
      usage.outputTokens += row.outputTokens;
      usage.cacheReadTokens += row.cacheReadTokens;
      usage.maxPressure = Math.max(usage.maxPressure, row.pressure);
    }

    // 只算「现在还要你处理」的异常：已完成任务上挂的历史问题不算失败
    const failed = rows.filter(
      ({ signal }) => signal?.label === '执行失败' || signal?.label === '待处理问题',
    ).length;

    const activity = (raw.activity ?? [])
      .filter((item) => item && typeof item.day === 'string')
      .slice(-TREND_DAYS)
      .map((item) => ({ day: item.day, count: Number(item.count) || 0 }));

    return {
      totals: { tasks: tasks.length, ...byStatus },
      completionTrend: trend,
      cycleTimeHours: {
        median: Number(percentile(cycles, 0.5).toFixed(1)),
        p90: Number(percentile(cycles, 0.9).toFixed(1)),
        sample: cycles.length,
      },
      byWorkspace: [...workspaces.values()]
        .sort((a, b) => b.active + b.done - (a.active + a.done))
        .slice(0, 6),
      tokens: usage,
      failures: {
        count: failed,
        rate: rows.length > 0 ? Number((failed / rows.length).toFixed(3)) : 0,
      },
      activity,
    };
  }

  private buildDigest(
    columns: Record<BoardColumnId, BoardTaskView[]>,
    counts: Record<BoardColumnId, number>,
    tasks: RawTask[],
    now: number,
  ): string {
    const doneRecent = tasks.filter((task) => {
      if (task.status !== 'done') return false;
      const at = taskActivityAt(task);
      return at > 0 && now - at <= TREND_DAYS * DAY_MS;
    }).length;
    const head = `看板：待验收 ${counts.acceptance} · 待处理 ${counts.attention} · 运行中 ${counts.running} · 近7天完成 ${doneRecent}。`;
    const top = [...columns.attention]
      .sort((a, b) => (a.signal?.rank ?? 9) - (b.signal?.rank ?? 9) || b.activityAt - a.activityAt)
      .slice(0, 3)
      .map((item, i) => `${i + 1}) ${clip(item.title, 24)}（${item.signal?.label ?? '待处理'}）`)
      .join(' ');
    return top ? `${head}待处理：${top}` : head;
  }

  private readProjcache(sessionId: string): ProjcacheUsage | null {
    const file = path.join(this.cacheDir, `${sessionId}.json`);
    let stat: fs.Stats;
    try {
      stat = fs.statSync(file);
    } catch {
      return null;
    }
    const cached = this.projcache.get(sessionId);
    if (cached && cached.mtimeMs === stat.mtimeMs) return cached.value;
    try {
      const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as {
        record?: {
          rows?: {
            tokenUsage?: { val?: { totals?: Record<string, number> } };
            contextPressure?: { val?: { pressureTokens?: number; contextWindow?: number } };
          };
        };
      };
      const rows = parsed.record?.rows;
      const totals = rows?.tokenUsage?.val?.totals ?? {};
      const pressure = rows?.contextPressure?.val;
      const totalTokens =
        (totals.uncachedInputTokens ?? 0) +
        (totals.outputTokens ?? 0) +
        (totals.cacheReadTokens ?? 0) +
        (totals.cacheWriteTokens ?? 0);
      const window = pressure?.contextWindow ?? 0;
      const value: ProjcacheUsage = {
        totalTokens,
        outputTokens: totals.outputTokens ?? 0,
        cacheReadTokens: totals.cacheReadTokens ?? 0,
        pressure: window > 0 ? Number(((pressure?.pressureTokens ?? 0) / window).toFixed(3)) : 0,
      };
      this.projcache.set(sessionId, { mtimeMs: stat.mtimeMs, value });
      return value;
    } catch {
      return null;
    }
  }
}

interface ProjcacheUsage {
  totalTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  pressure: number;
}
