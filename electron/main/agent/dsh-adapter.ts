import fs from 'node:fs';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import type { AgentTaskEvent, CodingAgentAdapter, StartTaskInput } from './adapter';

/**
 * DSH（DeepSeek Harness）适配器：走 `dsh --profile acp` 的 JSON-RPC stdio，
 * 把 ACP 的会话事件映射成灵犀已有的任务事件。DSH 自己负责模型、工具与持久化。
 */

interface JsonRpcResponse {
  jsonrpc: '2.0';
  id?: number | string;
  method?: string;
  params?: Record<string, unknown>;
  result?: unknown;
  error?: { code: number; message: string; data?: unknown };
}

interface PendingRequest {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer?: ReturnType<typeof setTimeout>;
  method: string;
  /** 空闲超时（毫秒）：收到子进程任何一条消息就重新计时 */
  idleTimeoutMs: number;
}

interface PermissionSlot {
  requestId: number | string;
  allowOptionId?: string;
  rejectOptionId?: string;
}

interface TaskSlot {
  input: StartTaskInput;
  onEvent: (event: AgentTaskEvent) => void;
  child: ChildProcess;
  sessionId?: string;
  buffer: string;
  stderrTail: string;
  nextId: number;
  pending: Map<number | string, PendingRequest>;
  permissions: Map<string, PermissionSlot>;
  assistantText: string;
  lastProgress: string;
  lastToolTitle: string;
  steps: number;
  cancelling: boolean;
  settled: boolean;
}

/** dsh 的 ACP 入口：优先环境变量，其次桌面端默认安装位置。 */
export function resolveDshBinPath(): string | null {
  const candidates: string[] = [];
  if (process.env.DSH_ACP_BIN) candidates.push(process.env.DSH_ACP_BIN);
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    candidates.push(
      path.join(
        localAppData,
        'Programs',
        'DeepSeek Harness',
        'resources',
        'app',
        'dsh',
        'node_modules',
        '@deepseek-ai',
        'dsh',
        'lib',
        'bin.js',
      ),
    );
  }
  for (const candidate of candidates) {
    try {
      if (fs.existsSync(candidate)) return candidate;
    } catch {
      // 忽略不可访问的路径
    }
  }
  return null;
}

/**
 * DSH 的 CLI 要求支持的 Electron 运行时（43+），灵犀自带的 Electron 35 不行。
 * 优先借 DSH 桌面端自带的 Electron 当 Node 用，其次回落到 PATH 里的 node。
 */
export function resolveNodeRuntime(): string {
  const explicit = process.env.LINGXI_NODE_BIN?.trim();
  if (explicit) return explicit;
  const localAppData = process.env.LOCALAPPDATA;
  if (localAppData) {
    const desktopExe = path.join(localAppData, 'Programs', 'DeepSeek Harness', 'DeepSeek Harness.exe');
    try {
      if (fs.existsSync(desktopExe)) return desktopExe;
    } catch {
      // 忽略
    }
  }
  return 'node';
}

function truncate(text: string, limit: number): string {
  const clean = text.replace(/\s+/g, ' ').trim();
  return clean.length > limit ? clean.slice(0, limit) + '…' : clean;
}

const DEFAULT_REQUEST_TIMEOUT_MS = 30_000;

/** session/prompt 是一个完整回合，模型思考和工具执行期间可能几十秒没有任何包；按空闲计时而不是总时长。 */
const PROMPT_IDLE_TIMEOUT_MS = 300_000;

/** 请求级超时：构造选项优先，其次 LINGXI_DSH_REQUEST_TIMEOUT_MS，最后默认 30s。 */
function resolveRequestTimeoutMs(explicit?: number): number {
  if (typeof explicit === 'number' && Number.isFinite(explicit) && explicit > 0) {
    return Math.floor(explicit);
  }
  const raw = process.env.LINGXI_DSH_REQUEST_TIMEOUT_MS?.trim();
  if (raw) {
    const parsed = Number(raw);
    if (Number.isFinite(parsed) && parsed > 0) return Math.floor(parsed);
  }
  return DEFAULT_REQUEST_TIMEOUT_MS;
}

function extractContentText(content: unknown): string {
  if (!content) return '';
  if (Array.isArray(content)) return content.map(extractContentText).join('');
  if (typeof content === 'object' && (content as { type?: string }).type === 'text') {
    return String((content as { text?: unknown }).text ?? '');
  }
  return '';
}

export class DshAdapter implements CodingAgentAdapter {
  readonly id = 'dsh';
  readonly displayName = 'DeepSeek Harness';

  private readonly tasks = new Map<string, TaskSlot>();

  /** 请求级超时（毫秒）：子进程假死不回包时也要能结算，别把 TaskRunner 单飞槽永久占住。 */
  private readonly requestTimeoutMs: number;

  constructor(options: { requestTimeoutMs?: number } = {}) {
    this.requestTimeoutMs = resolveRequestTimeoutMs(options.requestTimeoutMs);
  }

  async resolveExecutable(): Promise<string | null> {
    return resolveDshBinPath();
  }

  async isAvailable(): Promise<boolean> {
    return resolveDshBinPath() !== null;
  }

  async startTask(input: StartTaskInput, onEvent: (event: AgentTaskEvent) => void): Promise<void> {
    const bin = resolveDshBinPath();
    if (!bin) {
      onEvent({ type: 'failed', taskId: input.taskId, error: '找不到 DeepSeek Harness 的 ACP 入口（可用环境变量 DSH_ACP_BIN 指定）' });
      return;
    }
    if (this.tasks.has(input.taskId)) {
      onEvent({ type: 'failed', taskId: input.taskId, error: '同名任务已在执行' });
      return;
    }

    // 灵犀自己的 Electron 35 跑不了 DSH 的 CLI，这里用 DSH 桌面端的 Electron 当 Node。
    const nodeRuntime = resolveNodeRuntime();
    const child = spawn(nodeRuntime, [bin, '--profile', 'acp'], {
      cwd: input.projectPath,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: { ...process.env, ELECTRON_RUN_AS_NODE: '1' },
    });

    const slot: TaskSlot = {
      input,
      onEvent,
      child,
      buffer: '',
      stderrTail: '',
      nextId: 1,
      pending: new Map(),
      permissions: new Map(),
      assistantText: '',
      lastProgress: '正在连接 DeepSeek Harness…',
      lastToolTitle: '',
      steps: 0,
      cancelling: false,
      settled: false,
    };
    this.tasks.set(input.taskId, slot);

    child.stdout?.setEncoding('utf8').on('data', (data: string) => this.onStdout(slot, data));
    child.stderr?.setEncoding('utf8').on('data', (data: string) => {
      slot.stderrTail = (slot.stderrTail + data).slice(-2000);
    });
    child.on('error', (error) => this.settle(slot, 'failed', `启动失败：${error.message}`));
    child.on('exit', (code, signal) => {
      if (slot.settled) return;
      const tail = truncate(slot.stderrTail.split('\n').filter(Boolean).slice(-3).join(' '), 300);
      this.settle(slot, 'failed', `DSH 进程退出（code=${code ?? '-'} signal=${signal ?? '-'}）${tail ? '：' + tail : ''}`);
    });

    onEvent({ type: 'started', taskId: input.taskId });
    try {
      await this.request(slot, 'initialize', {
        protocolVersion: 1,
        clientCapabilities: { fs: { readTextFile: false, writeTextFile: false }, terminal: false },
      });
      const session = (await this.request(slot, 'session/new', {
        cwd: input.projectPath,
        mcpServers: [],
      })) as { sessionId?: string };
      slot.sessionId = session?.sessionId;
      if (!slot.sessionId) throw new Error('session/new 没有返回 sessionId');
      onEvent({ type: 'started', taskId: input.taskId, conversationId: slot.sessionId });
      this.progress(slot, 'DSH 已接收任务，开始执行');
      const result = (await this.request(slot, 'session/prompt', {
        sessionId: slot.sessionId,
        prompt: [{ type: 'text', text: input.instruction }],
      })) as { stopReason?: string };
      const stopReason = result?.stopReason ?? 'end_turn';
      if (slot.cancelling || stopReason === 'cancelled') {
        this.settle(slot, 'completed', '任务已取消。');
      } else if (stopReason === 'end_turn') {
        const summary = truncate(slot.assistantText, 400) || '任务完成，没有文字输出。';
        this.settle(slot, 'completed', summary);
      } else {
        this.settle(slot, 'failed', `任务未正常结束（${stopReason}）`);
      }
    } catch (error) {
      this.settle(slot, 'failed', error instanceof Error ? error.message : String(error));
    }
  }

  async respondApproval(taskId: string, approvalId: string, approved: boolean): Promise<void> {
    const slot = this.tasks.get(taskId);
    if (!slot) return;
    const permission = slot.permissions.get(approvalId);
    if (!permission) return;
    slot.permissions.delete(approvalId);
    const optionId = approved ? permission.allowOptionId : permission.rejectOptionId;
    this.send(slot, {
      jsonrpc: '2.0',
      id: permission.requestId,
      result: optionId
        ? { outcome: { outcome: 'selected', optionId } }
        : { outcome: { outcome: 'cancelled' } },
    });
    this.progress(slot, approved ? '已批准，继续执行' : '已拒绝，任务暂停');
  }

  async cancelTask(taskId: string): Promise<void> {
    const slot = this.tasks.get(taskId);
    if (!slot || slot.settled) return;
    slot.cancelling = true;
    if (slot.sessionId) {
      this.send(slot, { jsonrpc: '2.0', method: 'session/cancel', params: { sessionId: slot.sessionId } });
    }
    const child = slot.child;
    setTimeout(() => {
      if (!slot.settled) {
        try {
          child.kill();
        } catch {
          // 忽略
        }
      }
    }, 5000);
  }

  async disposeAll(): Promise<void> {
    for (const slot of this.tasks.values()) {
      slot.settled = true;
      for (const req of slot.pending.values()) {
        if (req.timer) clearTimeout(req.timer);
        req.reject(new Error('DSH 适配器已关闭'));
      }
      slot.pending.clear();
      try {
        slot.child.kill();
      } catch {
        // 忽略
      }
    }
    this.tasks.clear();
  }

  private send(slot: TaskSlot, message: Record<string, unknown>): void {
    try {
      slot.child.stdin?.write(JSON.stringify(message) + '\n');
    } catch {
      // 子进程可能已退出
    }
  }

  private request(slot: TaskSlot, method: string, params: Record<string, unknown>): Promise<unknown> {
    const id = slot.nextId++;
    const idleTimeoutMs = method === 'session/prompt' ? PROMPT_IDLE_TIMEOUT_MS : this.requestTimeoutMs;
    return new Promise((resolve, reject) => {
      const pending: PendingRequest = { resolve, reject, method, idleTimeoutMs };
      // 子进程假死（存活但不回包）时，靠这条超时把 Promise 掀翻，让 startTask 的 catch 走 settle('failed')
      pending.timer = this.armIdleTimer(slot, id, pending);
      slot.pending.set(id, pending);
      this.send(slot, { jsonrpc: '2.0', id, method, params });
    });
  }

  private armIdleTimer(slot: TaskSlot, id: number | string, pending: PendingRequest) {
    const timer = setTimeout(() => {
      if (!slot.pending.has(id)) return;
      slot.pending.delete(id);
      pending.reject(new Error(`DSH 请求超时（${pending.method}，${pending.idleTimeoutMs}ms 无响应）`));
    }, pending.idleTimeoutMs);
    timer.unref?.();
    return timer;
  }

  /** 子进程只要还在说话就算活着：给所有在途请求续期。 */
  private touchPending(slot: TaskSlot): void {
    for (const [id, pending] of slot.pending) {
      if (pending.timer) clearTimeout(pending.timer);
      pending.timer = this.armIdleTimer(slot, id, pending);
    }
  }

  private onStdout(slot: TaskSlot, chunk: string): void {
    slot.buffer += chunk;
    let index: number;
    while ((index = slot.buffer.indexOf('\n')) >= 0) {
      const line = slot.buffer.slice(0, index).trim();
      slot.buffer = slot.buffer.slice(index + 1);
      if (!line) continue;
      let message: JsonRpcResponse;
      try {
        message = JSON.parse(line) as JsonRpcResponse;
      } catch {
        // 非协议输出（插件日志）忽略，不能污染会话
        continue;
      }
      this.onMessage(slot, message);
    }
  }

  private onMessage(slot: TaskSlot, message: JsonRpcResponse): void {
    this.touchPending(slot);
    if (message.id !== undefined && message.method === undefined && (message.result !== undefined || message.error !== undefined)) {
      const pending = slot.pending.get(message.id);
      if (!pending) return;
      slot.pending.delete(message.id);
      if (pending.timer) clearTimeout(pending.timer);
      if (message.error) pending.reject(new Error(message.error.message || 'DSH 返回错误'));
      else pending.resolve(message.result);
      return;
    }
    if (message.method === 'session/update') {
      this.onUpdate(slot, (message.params?.update ?? {}) as Record<string, unknown>);
      return;
    }
    if (message.method === 'session/request_permission') {
      this.onPermission(slot, message);
      return;
    }
    if (message.id !== undefined && message.method !== undefined) {
      // 未知的服务端请求：明确拒绝，避免子进程一直等
      this.send(slot, { jsonrpc: '2.0', id: message.id, error: { code: -32601, message: 'unsupported' } });
    }
  }

  private onUpdate(slot: TaskSlot, update: Record<string, unknown>): void {
    const kind = String(update.sessionUpdate ?? '');
    if (kind === 'agent_message_chunk') {
      const text = extractContentText(update.content);
      if (text) slot.assistantText += text;
      return;
    }
    if (kind === 'tool_call') {
      const title = String(update.title ?? '工具调用');
      slot.lastToolTitle = title;
      slot.steps += 1;
      this.progress(slot, `正在执行：${truncate(title, 60)}`, title);
      return;
    }
    if (kind === 'tool_call_update') {
      const status = String(update.status ?? '');
      if (status === 'completed' || status === 'failed') {
        slot.steps += 1;
        const title = String(update.title ?? '步骤');
        this.progress(slot, status === 'completed' ? `已完成：${truncate(title, 60)}` : `步骤失败：${truncate(title, 60)}`);
      }
      return;
    }
    if (kind === 'usage_update' && slot.lastProgress === '正在连接 DeepSeek Harness…') {
      this.progress(slot, 'DSH 正在思考…');
    }
  }

  private onPermission(slot: TaskSlot, message: JsonRpcResponse): void {
    const params = (message.params ?? {}) as Record<string, unknown>;
    const options = Array.isArray(params.options) ? (params.options as Array<Record<string, unknown>>) : [];
    const allow = options.find((option) => String(option.kind ?? '').startsWith('allow'));
    const reject = options.find((option) => String(option.kind ?? '').startsWith('reject'));
    const approvalId = `${slot.input.taskId}:${String(message.id)}`;
    if (message.id === undefined) return;
    slot.permissions.set(approvalId, {
      requestId: message.id,
      allowOptionId: allow ? String(allow.optionId) : undefined,
      rejectOptionId: reject ? String(reject.optionId) : undefined,
    });
    const rawTitle = (params.toolCall as { title?: string } | undefined)?.title;
    const title = rawTitle || slot.lastToolTitle || '需要确认的操作';
    slot.onEvent({
      type: 'approval_needed',
      taskId: slot.input.taskId,
      approvalId,
      riskReason: truncate(title, 120),
      actionSummary: truncate(title, 120),
    });
  }

  private progress(slot: TaskSlot, summary: string, step?: string): void {
    if (slot.settled) return;
    // ACP 对同一次工具调用会连发 tool_call / tool_call_update，去重避免刷屏
    if (summary === slot.lastProgress) return;
    slot.lastProgress = summary;
    slot.onEvent({ type: 'progress', taskId: slot.input.taskId, summary, step });
  }

  private settle(slot: TaskSlot, kind: 'completed' | 'failed', text: string): void {
    if (slot.settled) return;
    slot.settled = true;
    this.tasks.delete(slot.input.taskId);
    // 立刻释放所有挂起的 JSON-RPC Promise，避免子进程异常退出导致 startTask 永久挂起
    if (slot.pending.size > 0) {
      const err = new Error(text || 'DSH 会话已结束');
      for (const req of slot.pending.values()) {
        if (req.timer) clearTimeout(req.timer);
        req.reject(err);
      }
      slot.pending.clear();
    }
    if (kind === 'completed') {
      slot.onEvent({ type: 'completed', taskId: slot.input.taskId, conversationId: slot.sessionId, summary: text });
    } else {
      slot.onEvent({ type: 'failed', taskId: slot.input.taskId, error: text });
    }
    // 若子进程已退出，无需再发 session/close 或挂载 4.5s 清理定时器
    if (slot.child.exitCode !== null || slot.child.killed) {
      return;
    }
    // 收尾：先留出时间让 DSH 把 turn/end 落盘，再关会话、结束子进程。
    // 过早关闭会让看板把这次会话判成「没有完整的轮次结束标记」。
    const t1 = setTimeout(() => {
      if (slot.sessionId) {
        try {
          this.send(slot, { jsonrpc: '2.0', id: slot.nextId++, method: 'session/close', params: { sessionId: slot.sessionId } });
        } catch {
          // 忽略
        }
      }
      const t2 = setTimeout(() => {
        try {
          slot.child.stdin?.end();
        } catch {
          // 忽略
        }
        const t3 = setTimeout(() => {
          try {
            slot.child.kill();
          } catch {
            // 忽略
          }
        }, 1500);
        t3.unref?.();
      }, 1500);
      t2.unref?.();
    }, 1500);
    t1.unref?.();
  }
}
