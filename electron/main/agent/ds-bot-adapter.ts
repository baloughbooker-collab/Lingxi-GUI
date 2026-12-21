/**
 * 把灵犀的派单投进 DSH 自己的群聊（或 Bot），再把 DSH 的 run 事件流翻译成灵犀的任务事件。
 *
 * 以前灵犀是自己另开一个隐藏的 `dsh --profile acp` 会话去干活：活是真干了，但用户在 DSH 的
 * 聊天框里看不到、也没法 @ 人，看板只能靠镜像 DSH 的任务文件被动发现。现在改成走 DS Bot 的
 * 本地 API：消息直接出现在用户正盯着的那个群里，回复和工具调用通过 SSE 实时回传。
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';

export function appendDispatchDiag(entry: {
  stage: string;
  settled?: boolean;
  aborted?: boolean;
  phase?: string;
  error?: string;
}): void {
  try {
    const envDir = process.env.LINGXI_DIAG_DIR;
    const dir = envDir || (require('electron') as typeof import('electron'))?.app?.getPath?.('userData');
    if (!dir) return;
    const payload = {
      at: Date.now(),
      stage: entry.stage,
      ...(typeof entry.settled === 'boolean' ? { settled: entry.settled } : {}),
      ...(typeof entry.aborted === 'boolean' ? { aborted: entry.aborted } : {}),
      ...(entry.phase ? { phase: entry.phase } : {}),
      ...(entry.error ? { error: String(entry.error).slice(0, 160) } : {}),
    };
    fs.appendFileSync(path.join(dir, 'dispatch-diag.jsonl'), `${JSON.stringify(payload)}\n`);
  } catch {
    /* diagnostics must never break dispatch */
  }
}
import type {
  AgentTaskEvent,
  CodingAgentAdapter,
  GroupBusyState,
  StartTaskInput,
  TaskAliveState,
} from './adapter';
import { DsBotApiError, DsBotClient, type DsBotRun, type DsBotRunEvent } from './ds-bot-client';

/** 喂给看板的 run 进度，字段与 TrelloAction 的 run-update 对齐。 */
export interface RunProgress {
  runId: string;
  title?: string;
  note?: string;
  status?: string | null;
  progress?: string | null;
  running?: boolean;
  activityAt?: number;
  sessionId?: string | null;
}

export type DsBotDispatchRole = 'executor' | 'verifier' | 'coordinator' | 'leader';
export type DsBotRoleMentions = Partial<Record<'executor' | 'verifier' | 'coordinator', string>>;

export const DEFAULT_DS_BOT_ROLE_MENTIONS: Readonly<Record<'executor' | 'verifier' | 'coordinator', string>> = {
  executor: '灵犀主程',
  verifier: '灵犀质检',
  coordinator: 'Chief',
};

export function resolveRoleMention(
  role: DsBotDispatchRole,
  roleMentions?: DsBotRoleMentions,
): string {
  const key = role === 'leader' ? 'coordinator' : role;
  return roleMentions?.[key]?.trim() || DEFAULT_DS_BOT_ROLE_MENTIONS[key];
}

export interface DsBotAdapterOptions {
  /** 灵犀数据目录：token 明文放在这里的 ds-bot-token.txt */
  dataDir: string;
  /** 投递到哪个群、@ 谁；每次派单都重新读，改设置立刻生效 */
  resolveTarget: () => { group: string; mentions: string[]; roleMentions?: DsBotRoleMentions };
  /** run 进度变化时通知主进程刷看板 */
  onRunProgress?: (progress: RunProgress) => void;
  receiptTimeoutMs?: number;
  receiptPollMs?: number;
  startStallMs?: number;
  midStallMs?: number;
  now?: () => number;
}

interface Slot {
  input: StartTaskInput;
  onEvent: (event: AgentTaskEvent) => void;
  client: DsBotClient;
  controller: AbortController;
  runId: string | null;
  notifyStop?: () => void;
  acceptedEmitted: boolean;
  sessionId: string | null;
  pending: Map<string, { runId: string; actionId: string }>;
  assistantText: string;
  lastMessage: string;
  lastActor: string;
  lastProgress: string;
  settled: boolean;
  cancelling: boolean;
  settlingPromise: Promise<void> | null;
  queueTimer: ReturnType<typeof setTimeout> | null;
  watchTimer: ReturnType<typeof setInterval> | null;
  groupId: string;
  groupName: string;
  mentions: string[];
  startedAt: number;
  lastEventAt: number;
  hasActivity: boolean;
  escalations: number;
  coordinatorMention: string;
  lastActivityState: string;
  receipt: string;
  assigneeId?: string;
}

export const DEFAULT_RECEIPT_TIMEOUT_MS = 900_000;
export const START_STALL_MS = 180_000;
export const MID_STALL_MS = 360_000;
export const MAX_CHIEF_ESCALATIONS = 1;

const MAX_STREAM_RETRIES = 6;
const RETRY_DELAY_MS = 1500;
const QUEUE_HINT_MS = 20000;
/** 活性看门狗：DSH 的 run 有时一直挂在 running 不发完成标记，不能死等 */
const WATCH_MS = 5000;
const QUIET_MS = 45000;
const NO_REPLY_MS = 180000;
const TERMINAL_STATUSES = new Set(['completed', 'failed', 'stopped']);

function buildChiefEscalationText(params: {
  escTag: string;
  receipt: string;
  coordinatorMention: string;
  stalledTarget: string;
  idleSeconds: number;
  lastState: string;
}): string {
  return [
    `@${params.coordinatorMention} 【${params.escTag}】原工单 ${params.receipt}（${params.stalledTarget || '原成员'}）已静默 ${params.idleSeconds} 秒（最后状态：${params.lastState || '等待开工'}）。`,
    `请帮看一下这个任务并推进完成（换模型、拉替补子 agent 或你直接接手都可以，哪种最快用哪种）；中间进度带 ${params.escTag}，真正完成后带原 ${params.receipt}（如「${params.receipt} 完成：...」）把结果交回即可。`,
  ].join('\n');
}

function clip(text: unknown, limit: number): string {
  if (typeof text !== 'string') return '';
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > limit ? `${clean.slice(0, limit)}…` : clean;
}

// A transport "completed" event can carry a provider error instead of a deliverable.
// Test the reply's leading status only. A report discussing limits is valid work.
function isWorkerFault(body: string): boolean {
  const status = body
    .replace(/^完成[\s:：，,。-]+/, '')
    .replace(/^(?:API\s*)?(?:错误|请求失败|调用失败|报错|error|failed)\s*[:：-]\s*/i, '')
    .trim();
  const limit = /^(?:(?:账户|账号|可用|当前|模型|调用|本月|今日|免费|API)\s*){0,3}(?:(?:余额|额度|配额|用量)(?:已|已经)?(?:不足|用完|用尽|耗尽|超限|达到上限)|(?:超出|超过)(?:可用)?(?:配额|额度)|请求过于频繁|触发限流|已被限流|限流)(?=$|[，,。.!！：:；;、\s])/i;
  const provider = /^(?:(?:HTTP(?:\/[\d.]+)?(?:\s+Error)?\s*[:：]?\s*(?:429|402))(?=$|[\s:：,，.-])|(?:429[\s:：-]+)?too many requests\b|(?:402[\s:：-]+)?(?:payment required\b|insufficient[ _-](?:balance|quota)\b)|rate[ _-]limit(?:[ _-](?:exceeded|error|reached)|ed)\b)/i;
  return limit.test(status) || provider.test(status);
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function errorText(error: unknown): string {
  if (error instanceof DsBotApiError) return error.message;
  return error instanceof Error ? error.message : String(error);
}

export interface ReceiptEvidenceEntry {
  sender: string;
  role: 'executor' | 'verifier' | 'coordinator' | 'other';
  timestamp: number;
  isoTime: string;
  receiptId: string;
  text: string;
}

export interface ReceiptVerification {
  receiptId: string;
  entries: ReceiptEvidenceEntry[];
  distinctActors: string[];
  hasExecutor: boolean;
  hasVerifier: boolean;
  independentPair: boolean;
  chronological: boolean;
}

function classifyReceiptActorRole(sender: string, text: string): ReceiptEvidenceEntry['role'] {
  if (/灵犀质检|质检|子检/.test(sender) || /质检项/.test(text)) return 'verifier';
  if (/灵犀主程|主程/.test(sender) || /主程项/.test(text)) return 'executor';
  if (/^Chief$/i.test(sender.trim()) || /coordinator/i.test(sender)) return 'coordinator';
  return 'other';
}

export function verifyReceiptEvidence(
  items: ReadonlyArray<{ kind?: string; name?: string; sessionId?: string; time?: number; text?: string }>,
  opts: { session: string; anchorTime: number; receipt: string; maxItems?: number; maxChars?: number },
): ReceiptVerification | null {
  const maxItems = opts.maxItems ?? 10;
  const maxChars = opts.maxChars ?? 1800;
  const matched = items
    .filter(
      (item) =>
        item.kind === 'bot' &&
        Boolean(item.name) &&
        item.sessionId === opts.session &&
        typeof item.time === 'number' &&
        item.time >= opts.anchorTime &&
        typeof item.text === 'string' &&
        item.text.includes(opts.receipt),
    )
    .sort((a, b) => (a.time ?? 0) - (b.time ?? 0))
    .slice(0, maxItems);
  if (matched.length < 2) return null;
  const candidates = matched
    .map((item) => {
      const snippet = clip(item.text, 420);
      if (!snippet) return null;
      const sender = item.name!;
      const timestamp = item.time!;
      const isoTime = new Date(timestamp).toISOString();
      const role = classifyReceiptActorRole(sender, snippet);
      const estLen = isoTime.length + sender.length + role.length + snippet.length + 16;
      const priority =
        role === 'executor' || role === 'verifier'
          ? 0
          : role === 'coordinator' && /完成|结论|汇总|已核/.test(snippet)
            ? 1
            : 2;
      return { sender, role, timestamp, isoTime, receiptId: opts.receipt, text: snippet, estLen, priority };
    })
    .filter((e): e is NonNullable<typeof e> => e !== null);
  const selected: typeof candidates = [];
  let used = 0;
  for (const entry of [...candidates].sort((a, b) => a.priority - b.priority || a.timestamp - b.timestamp)) {
    if (selected.length >= maxItems) break;
    if (used + entry.estLen > maxChars && selected.length > 0) continue;
    selected.push(entry);
    used += entry.estLen;
  }
  const entries: ReceiptEvidenceEntry[] = selected
    .sort((a, b) => a.timestamp - b.timestamp)
    .map(({ estLen: _estLen, priority: _priority, ...rest }) => rest);
  if (entries.length < 2) return null;
  const distinctActors = [...new Set(entries.map((e) => e.sender))];
  const executorEntries = entries.filter((e) => e.role === 'executor');
  const verifierEntries = entries.filter((e) => e.role === 'verifier');
  const hasExecutor = executorEntries.length > 0;
  const hasVerifier = verifierEntries.length > 0;
  const independentPair = executorEntries.some((ex) =>
    verifierEntries.some((vf) => vf.sender !== ex.sender),
  );
  const chronological = entries.every((e, i) => i === 0 || e.timestamp >= entries[i - 1].timestamp);
  return {
    receiptId: opts.receipt,
    entries,
    distinctActors,
    hasExecutor,
    hasVerifier,
    independentPair,
    chronological,
  };
}

export function collectReceiptEvidence(
  items: ReadonlyArray<{ kind?: string; name?: string; sessionId?: string; time?: number; text?: string }>,
  opts: { session: string; anchorTime: number; receipt: string; maxItems?: number; maxChars?: number },
): string {
  const v = verifyReceiptEvidence(items, opts);
  if (!v) return '';
  const header =
    `receiptId=${v.receiptId} independentPair=${v.independentPair} hasExecutor=${v.hasExecutor} ` +
    `hasVerifier=${v.hasVerifier} chronological=${v.chronological} distinctActors=[${v.distinctActors.join(', ')}]`;
  const lines = v.entries.map((e) => `[${e.isoTime}] ${e.sender} (${e.role}): ${e.text}`);
  return [header, ...lines].join('\n');
}

export class DsBotAdapter implements CodingAgentAdapter {
  readonly id = 'ds-bot';
  readonly displayName = 'DeepSeek Harness 群聊';

  private readonly tasks = new Map<string, Slot>();
  private readonly stopping = new Map<string, Pick<Slot, 'client'|'runId'|'groupId'|'receipt'>>();
  private readonly runIds = new Map<string, string>();
  private approvalScope: boolean | null = null;

  constructor(private readonly options: DsBotAdapterOptions) {}

  async isTaskAlive(taskId: string): Promise<TaskAliveState> {
    const slot = this.tasks.get(taskId);
    if (slot) {
      if (slot.cancelling) return 'unknown';
      if (slot.settled) return 'terminated';
      if (slot.settlingPromise || !slot.runId) return 'unknown';
      return this.probeRunAlive(slot.client, slot.runId);
    }
    if(this.stopping.has(taskId))return 'unknown';
    const runId = this.runIds.get(taskId);
    if (!runId) return 'unknown';
    const client = DsBotClient.create(this.options.dataDir);
    if (!client) return 'unknown';
    return this.probeRunAlive(client, runId);
  }

  private async probeRunAlive(client: DsBotClient, runId: string): Promise<TaskAliveState> {
    try {
      const run = await Promise.race([
        client.getRun(runId),
        new Promise<null>((resolve) => setTimeout(() => resolve(null), 1500)),
      ]);
      if (!run) return 'unknown';
      if(run.runId!==runId)return 'unknown';
      return TERMINAL_STATUSES.has(run.status) ? 'terminated' : run.status==='running'?'alive':'unknown';
    } catch (error) {
      return 'unknown';
    }
  }

  async isGroupBusy(group?: string): Promise<GroupBusyState> {
    const client = DsBotClient.create(this.options.dataDir);
    if (!client) return 'unknown';
    const targetGroup = group?.trim() || this.options.resolveTarget().group;
    if (!targetGroup) return 'unknown';
    try {
      const found = await Promise.race([
        client.findGroup(targetGroup),
        new Promise<undefined>((resolve) => setTimeout(() => resolve(undefined), 1500)),
      ]);
      if (!found) return 'unknown';
      return found.busy === true ? 'busy' : 'idle';
    } catch {
      return 'unknown';
    }
  }

  async resolveExecutable(): Promise<string | null> {
    return DsBotClient.create(this.options.dataDir) === null ? null : 'ds-bot-api';
  }

  async isAvailable(): Promise<boolean> {
    const client = DsBotClient.create(this.options.dataDir);
    if (!client) return false;
    try {
      const health = await client.health();
      return health.ok === true;
    } catch {
      return false;
    }
  }

  private readonly pendingStarts = new Set<string>();
  private readonly withdrawn = new Set<string>();
  async startTask(input: StartTaskInput, onEvent: (event: AgentTaskEvent) => void): Promise<void> {
    const id=input.taskId;
    if(this.pendingStarts.has(id) || this.stopping.has(id) || this.runIds.has(id)){
      onEvent({type:'failed',taskId:id,error:'该编号已登记，未重复投递'});
      return;
    }
    this.pendingStarts.add(id);
    try {await this.dispatchOnce(input,onEvent)}
    finally {this.pendingStarts.delete(id);this.withdrawn.delete(id)}
  }

  private async dispatchOnce(input: StartTaskInput, onEvent: (event: AgentTaskEvent) => void): Promise<void> {
    if (this.tasks.has(input.taskId)) {
      onEvent({ type: 'failed', taskId: input.taskId, error: '同名任务已在执行' });
      return;
    }
    const client = DsBotClient.create(this.options.dataDir);
    if (!client) {
      onEvent({
        type: 'failed',
        taskId: input.taskId,
        error: 'DS Bot 本地 API 不可用：没找到 api-endpoint.json 或 ds-bot-token.txt（先跑 node scripts/dsh-bot-token.mjs）',
      });
      return;
    }

    const defaultTarget = this.options.resolveTarget();
    const targetGroup = input.group?.trim() || defaultTarget.group;
    const requestedMentions =
      input.mentions && input.mentions.length > 0
        ? input.mentions.map((name) => name.trim()).filter(Boolean)
        : input.role
          ? [resolveRoleMention(input.role, defaultTarget.roleMentions)]
          : defaultTarget.mentions;
    let group;
    try {
      group = await client.findGroup(targetGroup);
    } catch (error) {
      onEvent({ type: 'failed', taskId: input.taskId, error: `连不上 DSH 本地 API：${errorText(error)}` });
      return;
    }
    if (!group) {
      let names = '';
      try {
        names = (await client.listGroups())
          .map((item) => item.name)
          .join('、');
      } catch {
        /* 列表拿不到就不给了 */
      }
      onEvent({
        type: 'failed',
        taskId: input.taskId,
        error: `DSH 里没有群「${targetGroup}」${names ? `，现有群：${names}` : ''}`,
      });
      return;
    }

    const members = new Set((group.members ?? []).map((member) => member.name));
    const mentions = requestedMentions.filter((name) => members.has(name));
    if (input.signal && (group.name !== targetGroup && group.id !== targetGroup || !mentions.length || mentions.length !== requestedMentions.length)) {
      onEvent({ type: 'failed', taskId: input.taskId, error: '协作群或负责人不匹配，未投递' });
      return;
    }
    if(input.signal && mentions.length!==1){
      onEvent({type:'failed',taskId:input.taskId,error:'需要唯一的协作负责人，未向多人派发。'});
      return;
    }
    const receipt = 'LX-' + randomUUID().slice(0, 12);
    const text = this.composeText(input, group.notice ?? '', mentions) +
      '\n【工单 ' + receipt + '】最终回复请以「' + receipt + ' 完成」或「' + receipt +
      ' 失败」开头，接实际成果位置或失败原因。中间进展不要使用这个前缀。';
    if (this.approvalScope === null) {
      try {
        const capabilities = await client.capabilities();
        this.approvalScope = capabilities.token.scopes.includes('approval');
      } catch {
        this.approvalScope = false;
      }
    }

    if (input.signal?.aborted || this.withdrawn.has(input.taskId)) return;
    const slot: Slot = {
      input,
      onEvent,
      client,
      controller: new AbortController(),
      runId: null,
      acceptedEmitted: false,
      sessionId: null,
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
      groupId: group.id,
      groupName: group.name,
      mentions,
      startedAt: this.options.now?.() ?? Date.now(),
      lastEventAt: this.options.now?.() ?? Date.now(),
      hasActivity: false,
      escalations: 0,
      coordinatorMention: resolveRoleMention('coordinator', defaultTarget.roleMentions),
      lastActivityState: '等待开工',
      receipt,
      assigneeId: group.members?.find(m => m.name === mentions[0])?.id,
    };
    this.tasks.set(input.taskId, slot);
    // 让用户一眼知道任务派给了谁：群名 + 实际 @ 到的人
    this.waiting(
      slot,
      mentions.length
        ? `正在联系 DSH 群聊「${group.name}」，@${mentions.join(' @')}`
        : `正在联系 DSH 群聊「${group.name}」`,
    );
    if (requestedMentions.length > 0 && mentions.length === 0) {
      this.notice(slot, `指定的 @对象（${requestedMentions.join('、')}）不在「${group.name}」里，消息已直接发进群聊`);
    }
    // 等待超时只能说明还没有开工回执。
    const queueWatch = setTimeout(() => {
      if (!slot.settled && slot.sessionId === null) {
        this.waiting(slot, `DSH 群「${group.name}」尚未返回开工信息，暂时无法确认状态`);
      }
    }, QUEUE_HINT_MS);
    queueWatch.unref?.();
    slot.queueTimer = queueWatch;

    let lastEventId: string | undefined;
    const handle = (event: DsBotRunEvent): void => {
      if (slot.cancelling && !slot.runId && typeof event.data.runId === 'string' && event.data.runId) {
        slot.runId = event.data.runId;
        this.runIds.set(input.taskId, slot.runId);
        slot.notifyStop?.();
      }
      if(slot.settled||slot.cancelling||input.signal?.aborted)return;
      if(slot.runId && event.data.runId && event.data.runId!==slot.runId)return;
      if (event.id) lastEventId = event.id;
      slot.lastEventAt = this.options.now?.() ?? Date.now();
      if (event.event === 'run.started') this.clearQueueTimer(slot);
      this.onRunEvent(slot, event);
    };
    const cancel = () => {
      slot.cancelling = true;
      // 让同一轮 cancelTask 有机会先接住首个编号。
      queueMicrotask(() => { if (!slot.notifyStop) slot.controller.abort(); });
    };
    input.signal?.addEventListener('abort', cancel, { once: true });
    const deadline = setTimeout(() => {
      if (!slot.settled && !slot.settlingPromise && !slot.pending.size) {
        this.settle(slot, 'failed', 'DSH 长时间没有最终回执，请核实原工单，未重复派单。', 'blocked');
      }
    }, 30 * 60_000);
    deadline.unref?.();
    slot.watchTimer = setInterval(() => void this.watch(slot), WATCH_MS);
    slot.watchTimer.unref?.();

    try {
      const posted = await client.sendToGroupStreaming(
        {
          group: group.id,
          text,
          mentions,
          // 幂等键必须每次派单都唯一：灵犀重启后 taskId 会从 task-1 重号，
          // 撞上旧键会被 DSH 当成重复请求，直接回放旧结果而根本没派单。
          idempotencyKey: input.taskId + '-' + receipt,
        },
        handle,
        slot.controller.signal,
      );
      if(slot.cancelling || input.signal?.aborted){
        if(posted.run?.runId && !slot.runId) this.runIds.set(input.taskId,posted.run.runId);
        this.settle(slot,'failed','本地已中断，远端停止状态以回执为准','blocked');
        return;
      }
      if (slot.runId === null && posted.run) {
        this.markAccepted(slot, posted.run.runId);
      }
      if (slot.settled) return;

      let terminal = posted.terminal;
      let attempt = 0;
      while (!terminal && !slot.settlingPromise && slot.runId && attempt < MAX_STREAM_RETRIES) {
        attempt += 1;
        try {
          terminal = await client.streamRun(slot.runId, handle, {
            lastEventId,
            signal: slot.controller.signal,
          });
        } catch (error) {
          if (slot.controller.signal.aborted) break;
          if (attempt >= MAX_STREAM_RETRIES) throw error;
          await sleep(RETRY_DELAY_MS);
          continue;
        }
        if (terminal || slot.settled) break;
        const run = await client.getRun(slot.runId).catch(() => null);
        if (!run) break;
        if (TERMINAL_STATUSES.has(run.status)) {
          await this.settleFromRun(slot, run);
          return;
        }
        await sleep(RETRY_DELAY_MS);
      }
      if (!slot.settled && !slot.cancelling) {
        await this.awaitSettlement(slot);
      }
      if (!slot.settled) {
        if (slot.cancelling) this.settle(slot, 'failed', '已请求停止，等待远端核实。', 'blocked');
        else this.settle(slot, 'failed', 'DSH 的事件流断了，任务状态未知（去 DSH 里看结果）');
      }
    } catch (error) {
      if (!slot.settled && !slot.cancelling && !(error instanceof DsBotApiError && error.status < 500)) {
        await this.awaitSettlement(slot);
      }
      if (!slot.settled) this.settle(slot, 'failed', slot.cancelling ? '停止请求尚待核实' : errorText(error));
    } finally {
      appendDispatchDiag({
        stage: 'ds_bot_startTask_finally',
        settled: slot.settled,
        aborted: Boolean(input.signal?.aborted),
      });
      clearTimeout(deadline);
      input.signal?.removeEventListener('abort', cancel);
      this.clearQueueTimer(slot);
      this.clearWatchTimer(slot);
      this.tasks.delete(input.taskId);
      slot.notifyStop?.();
    }
  }

  async respondApproval(taskId: string, approvalId: string, approved: boolean): Promise<void> {
    const slot = this.tasks.get(taskId);
    const pending = slot?.pending.get(approvalId);
    if (!slot || !pending) return;
    slot.pending.delete(approvalId);
    try {
      await slot.client.respondRun(pending.runId, {
        actionId: pending.actionId,
        choice: approved ? 'allow' : 'reject',
      });
      this.waiting(slot, approved ? '已批准，等待执行回执' : '已拒绝，等待 DSH 回执');
    } catch (error) {
      // DSH 不认灵犀代批（token 没有 approval 权限）时要说清楚，别让用户以为点过了。
      this.notice(slot, `DSH 没接受灵犀代批（${errorText(error)}），请到 DeepSeek Harness 里点同意或拒绝`);
    }
  }

  async cancelTask(taskId: string): Promise<void> {
    const slot = this.tasks.get(taskId);
    if(!slot && this.pendingStarts.has(taskId)) this.withdrawn.add(taskId);
    if(slot && !slot.settled){
      const {client, runId, groupId, receipt} = slot;
      this.stopping.set(taskId, {client, runId, groupId, receipt});
      slot.cancelling=true;
      if (!runId && !slot.controller.signal.aborted) {
        // 只接收原请求的编号，不再处理任务输出，也不重新投递。
        await new Promise<void>(resolve => {
          const timer = setTimeout(resolve, 3000);
          slot.notifyStop = () => { clearTimeout(timer); resolve(); };
        });
        slot.notifyStop = undefined;
      }
      slot.controller.abort();
    }
    const pending=this.stopping.get(taskId);
    if(!pending)return;
    const id=pending.runId ?? this.runIds.get(taskId);
    if (!id) {
      // 首次取消保留工单。用户核对后重试，必须原请求已结束且目标群明确空闲。
      if (!slot && !this.pendingStarts.has(taskId)) {
        const group = await pending.client.getGroup(pending.groupId);
        if (group.id === pending.groupId && group.busy === false && !group.working?.length) {
          const activity = await pending.client.groupActivity(pending.groupId);
          if (!activity.running && !activity.speaking) {
            this.stopping.delete(taskId);
            throw Object.assign(Error(pending.receipt + ' 所在群已空闲，未取得停止回执，请核对改动。'), {name:'AlreadyEnded'});
          }
        }
      }
      throw Error(pending.receipt + ' 未收到 DSH 编号，请核对群内任务后重试停止');
    }
    const receipt=await pending.client.cancelRun(id).catch(()=>null);
    const confirmed=receipt?.runId===id && receipt.status==='stopped'
      ? receipt : await pending.client.getRun(id).catch(()=>null);
    if(confirmed?.runId===id && (confirmed.status==='completed'||confirmed.status==='failed')){
      this.stopping.delete(taskId);
      throw Object.assign(Error('DSH 已结束，但没有停止回执。未采纳迟到结果，请核对改动。'),{name:'AlreadyEnded'});
    }
    if(!confirmed || confirmed.runId!==id || confirmed.status!=='stopped')
      throw Error('未收到匹配的 DSH 停止回执');
    this.stopping.delete(taskId);
  }

  async disposeAll(): Promise<void> {
    for (const slot of this.tasks.values()) {
      slot.cancelling = true;
      this.clearQueueTimer(slot);
      this.clearWatchTimer(slot);
      slot.controller.abort();
    }
    this.tasks.clear();
  }

  /** 群里已经写明工作目录就不再重复；有指定负责人时在正文开头带 @，标注灵犀调度中心与看板闭环规则，并要求群内一句话简报，避免刷屏占上下文。 */
  private composeText(input: StartTaskInput, notice: string, mentions: string[]): string {
    const rawInstruction = input.instruction.trim();
    const mentionPrefix =
      mentions.length > 0 && !rawInstruction.startsWith('@')
        ? `@${mentions.join(' @')} `
        : '';
    const leaderLabel =
      input.leader === 'codex' ? 'Codex' : input.leader === 'agy' ? '反重力' : '灵犀';
    const roleLabel =
      input.role === 'verifier'
        ? '子检（独立跨平台/跨模型交叉验证）'
        : input.role === 'coordinator' || input.role === 'leader'
          ? '主 bot / 统筹（Chief）'
          : '主程序（拆解重活/常规子单）';
    const boardHeader = [
      '【来源/目标】灵犀调度中心与看板（非外部聊天助手）',
      `【工单】${input.taskId} · 主脑：${leaderLabel} · 分配角色：${roleLabel}`,
      '【闭环预期】DSH 主程序负责拆出的重活或常规子单；DSH 子检做独立跨平台/跨模型交叉验证并将结论回帖看板，与另一平台复核并列供主脑反驳或返工（返工上限 2 轮）；DSH 主 bot（Chief）负责复杂任务拆解、拉起子 bot 跟进长任务或协调 token/异常。',
    ].join('\n');
    const replyRule =
      '【群聊规范】请仅用一句话汇报最终结论或核心进度（<=60字），勿在群内长篇大论占上下文；允许写文件时再把详细产物落盘或写入文档，只读任务直接回复核心结论摘要，不新建文件。';
    const body = `${mentionPrefix}${boardHeader}\n${rawInstruction}\n${replyRule}`;
    if (!input.projectPath || notice.toLowerCase().includes(input.projectPath.toLowerCase())) {
      return body;
    }
    return `项目目录：${input.projectPath}\n${body}`;
  }

  private markAccepted(slot: Slot, runId: string): void {
    slot.runId = runId;
    if (this.runIds.size >= 50) {
      const firstKey = this.runIds.keys().next().value;
      if (firstKey) this.runIds.delete(firstKey);
    }
    this.runIds.set(slot.input.taskId, runId);
    if (!slot.acceptedEmitted) {
      slot.acceptedEmitted = true;
      slot.onEvent({
        type: 'accepted',
        taskId: slot.input.taskId,
        runId,
        group: slot.groupName,
      });
    }
  }

  private boardKey(slot: Slot): string {
    return slot.input.taskId;
  }

  private onRunEvent(slot: Slot, event: DsBotRunEvent): void {
    if (slot.settled) return;
    const data = event.data;
    const runId = typeof data.runId === 'string' ? data.runId : slot.runId;
    if (runId && slot.runId === null) {
      this.markAccepted(slot, runId);
      this.options.onRunProgress?.({
        runId: this.boardKey(slot),
        title: clip(slot.input.instruction, 60),
        note: `DSH 群「${slot.groupName}」${slot.mentions.length ? ` · 负责人：@${slot.mentions.join(' @')}` : ''}`,
        status: 'in_progress',
        running: true,
        activityAt: Date.now(),
      });
    }
    const now = Date.now();

    switch (event.event) {
      case 'run.started': {
        const sessionId = typeof data.sessionId === 'string' ? data.sessionId : null;
        if (sessionId) {
          slot.sessionId = sessionId;
          slot.onEvent({
            type: 'started',
            taskId: slot.input.taskId,
            conversationId: sessionId,
            group: slot.groupName,
            mentions: slot.mentions,
          });
        }
        this.waiting(slot, 'DSH 已接单，等待执行结果');
        this.options.onRunProgress?.({
          runId: this.boardKey(slot),
          status: 'in_progress',
          running: true,
          progress: 'DSH 已接单',
          activityAt: now,
          sessionId,
        });
        return;
      }
      case 'group.message': {
        const message = (data.message ?? {}) as { name?: unknown; text?: unknown };
        const name = clip(message.name, 24) || 'DSH';
        const text = clip(message.text, 200);
        if (!text) return;
        slot.hasActivity = true;
        slot.lastActivityState = `收到群消息（${name}）`;
        slot.lastMessage = text;
        if (name !== 'DSH') slot.lastActor = name;
        this.waiting(slot, '收到群聊消息，等待本任务的可核实结果');
        this.options.onRunProgress?.({
          runId: this.boardKey(slot),
          status: 'in_progress',
          running: true,
          progress: `${name}：${clip(text, 60)}`,
          activityAt: now,
        });
        return;
      }
      case 'tool.call': {
        const name = clip(data.name, 40);
        if (!name) return;
        slot.hasActivity = true;
        slot.lastActivityState = `工具调用 · ${name}`;
        this.progress(slot, `收到工具调用记录 · ${name}`);
        this.options.onRunProgress?.({
          runId: this.boardKey(slot),
          status: 'in_progress',
          running: true,
          progress: `正在执行：${name}`,
          activityAt: now,
        });
        return;
      }
      case 'delta': {
        const text = typeof data.text === 'string' ? data.text : '';
        if (text) {
          slot.hasActivity = true;
          slot.lastActivityState = '正在输出内容';
          slot.assistantText += text;
        }
        return;
      }
      case 'run.resumed':
        this.waiting(slot, 'DSH 已恢复连接，等待执行回执');
        return;
      case 'human.required': {
        const action = (data.pendingAction ?? {}) as {
          kind?: unknown;
          actionId?: unknown;
          summary?: unknown;
          canRespondViaApi?: unknown;
        };
        const summary = clip(action.summary, 80) || '需要你处理的操作';
        const actionId = typeof action.actionId === 'string' ? action.actionId : '';
        const answerable =
          action.kind === 'approval' &&
          action.canRespondViaApi === true &&
          this.approvalScope === true &&
          actionId !== '' &&
          slot.runId !== null;
        if (answerable && slot.runId) {
          const approvalId = `${slot.input.taskId}:${actionId}`;
          slot.pending.set(approvalId, { runId: slot.runId, actionId });
          slot.onEvent({
            type: 'approval_needed',
            taskId: slot.input.taskId,
            approvalId,
            riskReason: summary,
            actionSummary: summary,
          });
        } else {
          this.notice(slot, `DSH 在等你处理：${summary}（请到 DeepSeek Harness 里操作）`);
        }
        this.options.onRunProgress?.({
          runId: this.boardKey(slot),
          status: 'in_progress',
          running: false,
          progress: `等待你处理：${summary}`,
          activityAt: now,
        });
        return;
      }
      case 'run.completed': {
        const output = (data.output ?? {}) as { text?: unknown; messages?: unknown };
        const messages = Array.isArray(output.messages) ? output.messages : [];
        const lastMsg = messages.length
          ? (messages[messages.length - 1] as { name?: unknown; text?: unknown })
          : null;
        const lastActor = lastMsg ? clip(lastMsg.name, 24) : '';
        if (lastActor) slot.lastActor = lastActor;
        const last = lastMsg ? clip(lastMsg.text, 400) : '';
        const directSummary =
          last || clip(output.text, 1200);
        if (directSummary) {
          this.acceptDirectWithEvidence(slot, directSummary, lastActor);
        } else {
          if (typeof data.sessionId === 'string') slot.sessionId ??= data.sessionId;
          this.waitForReceipt(slot);
        }
        return;
      }
      case 'run.failed': {
        const error = (data.error ?? {}) as { message?: unknown };
        this.settle(slot, 'failed', clip(error.message, 200) || 'DSH 任务失败', 'blocked');
        return;
      }
      case 'run.stopped':
        this.settle(slot, 'failed', 'DSH 任务已停止，未确认交付。', 'blocked');
        return;
      default:
        return;
    }
  }

  private async settleFromRun(slot: Slot, run: DsBotRun): Promise<void> {
    if (run.status === 'completed') {
      const messages = Array.isArray(run.output?.messages) ? run.output!.messages! : [];
      const lastMsg = messages.length ? messages[messages.length - 1] : null;
      if (lastMsg?.name) slot.lastActor = clip(lastMsg.name, 24) || slot.lastActor;
      const direct =
        (lastMsg ? clip(lastMsg.text, 400) : '') ||
        clip(run.output?.text, 1200);
      if (direct) {
        this.acceptDirect(slot, direct, lastMsg?.name);
      } else {
        slot.sessionId ??= run.sessionId ?? null;
        await this.waitForReceipt(slot);
      }
    } else if (run.status === 'stopped') {
      this.settle(slot, 'failed', 'DSH 任务已停止，未确认交付。', 'blocked');
    } else {
      this.settle(slot, 'failed', clip(run.error?.message, 200) || `任务未正常结束（${run.status}）`, 'blocked');
    }
  }

  private acceptDirectWithEvidence(slot: Slot, text: string, actor?: string): Promise<void> {
    if (slot.settled || slot.cancelling || slot.input.signal?.aborted) return Promise.resolve();
    let pending!: Promise<void>;
    pending = (async () => {
      let evidence = '';
      try {
        const readSignal = AbortSignal.timeout(3000);
        const page = await slot.client.readGroupMessages(slot.groupId, 50, readSignal);
        const anchor = page.items.find(
          (item) => item.kind === 'user' && item.text?.includes('【工单 ' + slot.receipt + '】'),
        );
        const session = slot.sessionId || anchor?.sessionId;
        const anchorTime = anchor?.time ?? slot.startedAt;
        if (session) {
          evidence = collectReceiptEvidence(page.items, { session, anchorTime, receipt: slot.receipt });
        }
      } catch {
        /* fallback to settling without structured evidence */
      } finally {
        if (slot.settlingPromise === pending) slot.settlingPromise = null;
      }
      this.acceptDirect(slot, text, actor, evidence || undefined);
      if (!slot.settled && slot.settlingPromise && slot.settlingPromise !== pending) {
        await slot.settlingPromise;
      }
    })();
    if (!slot.settlingPromise) slot.settlingPromise = pending;
    return pending;
  }

  // Drain any active receipt/evidence promise (including chained handoffs) before falling back.
  private async awaitSettlement(slot: Slot): Promise<void> {
    while (!slot.settled && !slot.cancelling && !slot.controller.signal.aborted) {
      if (!slot.settlingPromise) {
        this.waitForReceipt(slot);
      }
      const active = slot.settlingPromise;
      if (!active) break;
      await active;
      if (slot.settlingPromise === active) break;
    }
  }

  private acceptDirect(slot: Slot, text: string, actor?: string, receiptEvidence?: string): void {
    if (slot.settled || slot.cancelling || slot.input.signal?.aborted) return;
    if ((slot.escalations === 0 && actor && slot.mentions.length && !slot.mentions.includes(actor)) ||
        (/^LX-/i.test(text) && !text.startsWith(slot.receipt)) ||
        /^(收到|已接单|处理中|执行中|正在|稍等|开始执行)/.test(text)) {
      this.waitForReceipt(slot);
      return;
    }
    const body = text.startsWith(slot.receipt) ? text.slice(slot.receipt.length).trim() : text;
    if (/^(失败|未完成|已取消|已停止|受阻)/.test(body) || isWorkerFault(body)) {
      this.settle(slot, 'failed', text, 'blocked');
    } else if (text.startsWith(slot.receipt) && !/^完成[\s:：，,。-]+\S/.test(body)) {
      this.waitForReceipt(slot);
    } else {
      const summary = receiptEvidence
        ? `${text}\n\n【结构化回执核验（本地程序确定性校验）】\n${receiptEvidence}`
        : text;
      this.settle(slot, 'completed', summary, 'done');
    }
  }

  // Some DSH versions complete the HTTP run when the group accepts a message.
  // Keep the parent pending until a correlated final answer arrives. Never POST again.
  private waitForReceipt(slot: Slot): Promise<void> {
    if (slot.settled || slot.cancelling) return Promise.resolve();
    if (!slot.settlingPromise) {
      this.clearQueueTimer(slot);
      this.clearWatchTimer(slot);
      slot.settlingPromise = this.collectReceipt(slot);
    }
    return slot.settlingPromise;
  }

  private async collectReceipt(slot: Slot): Promise<void> {
    const signal = slot.controller.signal;
    const now = () => this.options.now?.() ?? Date.now();
    const start = now();
    const end = start + (this.options.receiptTimeoutMs ?? DEFAULT_RECEIPT_TIMEOUT_MS);
    const startStallMs = this.options.startStallMs ?? START_STALL_MS;
    const midStallMs = this.options.midStallMs ?? MID_STALL_MS;
    const escTag = 'ESC-' + slot.receipt;
    let statusAt = start;
    let reason = '尚未收到对应负责人的最终回执';
    this.waiting(slot, '正在核对群聊回执 ' + slot.receipt + '，暂未确认交付');
    while (!slot.settled && !slot.cancelling && !signal.aborted && now() < end) {
      try {
        const readSignal = AbortSignal.any([signal, AbortSignal.timeout(Math.max(1, Math.min(8000, end - now())))]);
        const page = await slot.client.readGroupMessages(slot.groupId, 50, readSignal);
        if (slot.settled || slot.cancelling || signal.aborted) return;
        if (now() >= end) break;
        const anchor = page.items.find(item => item.kind === 'user' && item.text?.includes('【工单 ' + slot.receipt + '】'));
        const session = slot.sessionId || anchor?.sessionId;
        const anchorTime = anchor?.time ?? slot.startedAt;
        for (const item of page.items) {
          if (item.kind !== 'bot' || !item.name) continue;
          if (!session || item.sessionId !== session || (anchor && anchor.sessionId !== session)) continue;
          if (typeof item.time !== 'number' || item.time < anchorTime) continue;
          const reply = clip(item.text, 1200);
          if (!reply) continue;
          const isEscalationChatter = reply.includes(escTag) && !reply.startsWith(slot.receipt);
          const isOriginalAssignee =
            slot.mentions.includes(item.name) && (!slot.assigneeId || item.botId === slot.assigneeId);
          // 原负责人在本会话内的任意新消息都刷新活性水位；ESC-* 排查过程不冒充原任务活性或终态
          if (isOriginalAssignee && !isEscalationChatter && item.time > slot.lastEventAt) {
            slot.hasActivity = true;
            slot.lastEventAt = item.time;
            slot.lastActivityState = `收到群回复（${item.name}）`;
          }
          // 防误关：只含 ESC-* 标记或过程性寒暄的消息绝不能提前结算工单
          if (isEscalationChatter) continue;
          if (/^(?:收到|已收到|正在排查|正在处理|已接单|处理中|执行中|稍等|排查中)/.test(reply)) continue;
          // 升级前仅接受原指派负责人；升级给 @Chief 后接受原负责人、Chief 或任意替补子 agent 的真实 LX-* 终态回执
          if (slot.escalations === 0 && !isOriginalAssignee) continue;
          if (!reply.startsWith(slot.receipt)) continue;
          const body = reply.slice(slot.receipt.length).trim();
          if (!/^(完成|失败|已取消|已停止|受阻|未完成)[\s:：，,。-]+\S/.test(body) && !isWorkerFault(body)) continue;
          slot.lastActor = item.name;
          slot.sessionId = session;
          const evidence = collectReceiptEvidence(page.items, {
            session,
            anchorTime,
            receipt: slot.receipt,
          });
          this.acceptDirect(slot, reply, item.name, evidence || undefined);
          return;
        }
        reason = page.running || page.speaking ? '群内仍有活动，等待本单回执' : '尚未收到对应负责人的最终回执';
      } catch (err) {
        if (signal.aborted) return;
        reason = '群聊查询暂时失败';
        if (err instanceof DsBotApiError && [401,403,404].includes(err.status)) {
          reason = '当前无法读取指定群的回执';
          break;
        }
      }
      const ts = now();
      const elapsed = ts - start;
      const sinceLastEvent = ts - slot.lastEventAt;
      const targetIsChief = slot.mentions.some(
        (m) => m.trim().toLowerCase() === slot.coordinatorMention.trim().toLowerCase(),
      );
      const stalled =
        (!slot.hasActivity && elapsed >= startStallMs) ||
        (slot.hasActivity && sinceLastEvent >= midStallMs);
      if (!targetIsChief && slot.escalations < MAX_CHIEF_ESCALATIONS && stalled && ts < end) {
        slot.escalations += 1;
        const idleSeconds = Math.max(0, Math.round((slot.hasActivity ? sinceLastEvent : elapsed) / 1000));
        const escText = buildChiefEscalationText({
          escTag,
          receipt: slot.receipt,
          coordinatorMention: slot.coordinatorMention,
          stalledTarget: slot.mentions.join('、'),
          idleSeconds,
          lastState: slot.lastActivityState,
        });
        try {
          await slot.client.sendToGroup({
            group: slot.groupId,
            text: escText,
            mentions: [slot.coordinatorMention],
            idempotencyKey: `${slot.input.taskId}-${slot.receipt}-escalate-1`,
          });
          slot.input.audit?.({
            stage: '升级协调',
            text: `已升级 @${slot.coordinatorMention} 排查（${escTag}）`,
          });
          this.waiting(slot, `已升级 @${slot.coordinatorMention} 排查（${escTag}）`);
        } catch (escErr) {
          const msg = errorText(escErr);
          slot.input.audit?.({
            stage: '升级协调',
            text: `升级 @${slot.coordinatorMention} 失败（${escTag}）：${msg}`,
          });
        }
      }
      if (now() - statusAt >= 45000) {
        statusAt = now();
        this.waiting(slot, reason + '，已等待 ' + Math.round((statusAt - start) / 1000) + ' 秒 · ' + slot.receipt);
      }
      const poll = this.options.receiptPollMs ?? (now() - start < 60000 ? 2500 : 6500);
      await delay(Math.max(1, Math.min(end - now(), poll)), undefined, { signal }).catch(() => undefined);
    }
    if (!slot.settled && !slot.cancelling && !signal.aborted) {
      this.settle(slot, 'failed', slot.receipt + ' ' + reason + '，请核实交付，未重复派单。', 'blocked');
    }
  }

  private clearQueueTimer(slot: Slot): void {
    if (slot.queueTimer) {
      clearTimeout(slot.queueTimer);
      slot.queueTimer = null;
    }
  }

  private clearWatchTimer(slot: Slot): void {
    if (slot.watchTimer) {
      clearInterval(slot.watchTimer);
      slot.watchTimer = null;
    }
  }

  /**
   * DSH 的群 run 偶尔会一直挂在 running、不发完成标记（Bot 已经回完话、群也空闲）。
   * 这里自己判断「还能不能收尾」，免得灵犀永远等着、用户永远看不到结果。
   */
  private async watch(slot: Slot): Promise<void> {
    if (slot.settled || slot.cancelling || slot.settlingPromise || slot.pending.size) return;
    const quiet = Date.now() - slot.lastEventAt;
    try {
      if (slot.runId) {
        const run = await slot.client.getRun(slot.runId);
        if (slot.settled || slot.cancelling || slot.settlingPromise || slot.pending.size) return;
        if (TERMINAL_STATUSES.has(run.status)) {
          await this.settleFromRun(slot, run);
          return;
        }
        // 还在等人处理：等事件，别自作主张收尾
        if (run.status === 'waiting_human') return;
      }
      const replied = slot.lastMessage !== '' || slot.assistantText.trim() !== '';
      if (!replied && quiet < NO_REPLY_MS) return;
      if (replied && quiet < QUIET_MS) return;
      const activity = await slot.client.groupActivity(slot.groupId);
      if (activity.running || activity.speaking) return;
      const detail = await slot.client.getGroup(slot.groupId);
      if (detail.busy === true || (detail.working ?? []).length > 0) return;

      if (slot.input.signal) {
        await this.waitForReceipt(slot);
        return;
      }
      if (replied) {
        const run = slot.runId ? await slot.client.getRun(slot.runId).catch(() => null) : null;
        const reply = clip(run?.output?.text, 400) || clip(slot.lastMessage, 400) || clip(slot.assistantText, 400);
        if (reply) this.acceptDirect(slot, reply, slot.lastActor || undefined);
        else await this.waitForReceipt(slot);
      } else {
        this.settle(
          slot,
          'failed',
          'DSH 群里一直没动静：消息进去了，但没有任何 Bot 接单（去 DeepSeek Harness 里看看这个群）',
          'blocked',
        );
      }
    } catch {
      if (!slot.pending.size && !slot.cancelling && Date.now() - slot.lastEventAt >= NO_REPLY_MS) {
        await this.waitForReceipt(slot);
      }
    }
  }

  private waiting(slot: Slot, summary:string) {
    if (slot.settled || slot.cancelling || summary===slot.lastProgress) return;
    slot.lastProgress=summary;
    slot.onEvent({type:'waiting',taskId:slot.input.taskId,summary,uncertain:/无法确认|暂未确认|已等待/.test(summary)});
  }

  private progress(slot: Slot, summary: string, actor?: string): void {
    if (slot.settled || slot.cancelling || summary === slot.lastProgress) return;
    slot.lastProgress = summary;
    slot.onEvent({ type: 'progress', taskId: slot.input.taskId, summary, actor });
  }

  private notice(slot: Slot, text: string): void {
    if (slot.settled) return;
    slot.onEvent({ type: 'notice', taskId: slot.input.taskId, text });
  }

  private settle(
    slot: Slot,
    kind: 'completed' | 'failed',
    text: string,
    boardStatus?: 'done' | 'blocked',
  ): void {
    if (slot.settled) return;
    slot.settled = true;
    this.clearQueueTimer(slot);
    this.clearWatchTimer(slot);
    // 事件流可能还开着（DSH 不发终态），主动断开，别让 startTask 一直挂着
    slot.controller.abort();
    const actor = slot.lastActor || slot.mentions[0] || undefined;
    this.options.onRunProgress?.({
      runId: this.boardKey(slot),
      status: boardStatus ?? (kind === 'completed' ? 'done' : 'blocked'),
      running: false,
      progress: actor ? `${actor}：${clip(text, 100)}` : clip(text, 120),
      activityAt: Date.now(),
      sessionId: slot.sessionId,
    });
    if (kind === 'completed') {
      slot.onEvent({
        type: 'completed',
        taskId: slot.input.taskId,
        conversationId: slot.sessionId ?? undefined,
        summary: text,
        actor,
        group: slot.groupName,
      });
    } else {
      slot.onEvent({
        type: 'failed',
        taskId: slot.input.taskId,
        error: text,
        actor,
        group: slot.groupName,
      });
    }
  }
}
