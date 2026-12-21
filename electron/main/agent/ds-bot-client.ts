/**
 * DS Bot 本地 API 客户端：灵犀把任务投进 DSH 的群聊/Bot，再把 run 的事件流接回来。
 *
 * DSH 桌面端自己在 127.0.0.1 上开着这个 API（~/.dsh/bot/api-endpoint.json），所有请求都要
 * Bearer token；token 明文只放在灵犀数据目录的 ds-bot-token.txt 里（scripts/dsh-bot-token.mjs 签发）。
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

export interface DsBotEndpoint {
  baseUrl: string;
  mcpUrl: string;
  file: string;
}

export interface DsBotGroupMember {
  id: string;
  name: string;
}

export interface DsBotGroup {
  id: string;
  name: string;
  notice?: string;
  busy?: boolean;
  working?: unknown[];
  members?: DsBotGroupMember[];
}

export interface DsBotPendingAction {
  kind: string;
  actionId: string;
  summary: string;
  options?: string[];
  canRespondViaApi?: boolean;
  botId?: string;
  sessionId?: string;
}

export interface DsBotRunMessage {
  botId?: string;
  name: string;
  text: string;
  time?: number;
}

export interface DsBotGroupMessage {
  sessionId?: string;
  turn?: number;
  id?: string;
  kind?: string;
  botId?: string;
  name?: string;
  text?: string;
  time?: number;
}

export interface DsBotGroupMessagesResponse {
  items: DsBotGroupMessage[];
  running: boolean;
  speaking: boolean;
}

export interface DsBotRun {
  runId: string;
  status: string;
  sessionId?: string;
  target?: { kind: string; id: string; name: string };
  output?: { text?: string; messages?: DsBotRunMessage[] };
  pendingAction?: DsBotPendingAction | null;
  error?: { code?: string; message?: string } | null;
}

export interface DsBotRunEvent {
  id?: string;
  event: string;
  data: Record<string, unknown>;
}

export interface DsBotCapabilities {
  apiVersion: string;
  pluginVersion: string;
  capabilities: string[];
  token: { keyId: string; name: string; scopes: string[]; targetScope: string };
}

const TERMINAL_EVENTS = new Set(['run.completed', 'run.failed', 'run.stopped']);

export function isLoopbackHost(host: string): boolean {
  const clean = host.toLowerCase();
  if (clean === '::1' || clean === '[::1]') return true;
  const bare = clean.replace(/^\[|\]$/g, '');
  if (bare === 'localhost') return true;
  return /^127(?:\.\d{1,3}){3}$/.test(bare);
}

function readJson(file: string): unknown {
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch {
    return null;
  }
}

function normalizeBaseUrl(value: string): string | null {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'http:' || !isLoopbackHost(url.hostname) || url.username || url.password) return null;
  return value.replace(/\/+$/, '');
}

/** 按 ds-bot CLI 的顺序找本地 API：环境变量 → ~/.dsh/bot → 桌面端数据目录 → ~/.ds-bot。 */
export function discoverEndpoint(): DsBotEndpoint | null {
  const explicit = process.env.DS_BOT_API_ENDPOINT?.trim();
  if (explicit) {
    const baseUrl = normalizeBaseUrl(explicit);
    return baseUrl ? { baseUrl, mcpUrl: `${baseUrl}/mcp`, file: '(env)' } : null;
  }
  const home = os.homedir();
  const roots = [path.join(home, '.dsh', 'bot'), path.join(home, '.ds-bot', 'bot')];
  const appData = process.env.APPDATA;
  if (appData) {
    const locations = readJson(path.join(appData, 'DS Bot', 'locations.json')) as { dataDir?: unknown } | null;
    if (typeof locations?.dataDir === 'string' && locations.dataDir.trim()) {
      roots.splice(1, 0, path.join(locations.dataDir.trim(), 'bot'));
    }
  }
  for (const dir of roots) {
    const file = path.join(dir, 'api-endpoint.json');
    const parsed = readJson(file) as { baseUrl?: unknown; mcpUrl?: unknown } | null;
    if (typeof parsed?.baseUrl !== 'string') continue;
    const baseUrl = normalizeBaseUrl(parsed.baseUrl);
    if (!baseUrl) continue;
    const mcpUrl = typeof parsed.mcpUrl === 'string' ? normalizeBaseUrl(parsed.mcpUrl) : null;
    return { baseUrl, mcpUrl: mcpUrl ?? `${baseUrl}/mcp`, file };
  }
  return null;
}

export function resolveToken(dataDir: string): string {
  const env = process.env.DS_BOT_API_TOKEN?.trim();
  if (env) return env;
  const candidates = [path.join(dataDir, 'ds-bot-token.txt')];
  if (process.env.APPDATA) {
    const daily = path.join(process.env.APPDATA, 'lingxi-agi', 'ds-bot-token.txt');
    if (path.resolve(daily).toLowerCase() !== path.resolve(candidates[0]).toLowerCase()) {
      candidates.push(daily);
    }
  }
  for (const file of candidates) {
    try {
      const val = fs.readFileSync(file, 'utf8').trim();
      if (val) return val;
    } catch {
      // try next candidate
    }
  }
  return '';
}

function parseSseBlock(block: string): DsBotRunEvent | null {
  let id: string | undefined;
  let event = 'message';
  const dataLines: string[] = [];
  for (const line of block.split(/\r?\n/u)) {
    if (line.startsWith('id:')) {
      const value = line.slice(3).trim();
      if (value && !value.includes('\0')) id = value;
    } else if (line.startsWith('event:')) {
      event = line.slice(6).trim();
    } else if (line.startsWith('data:')) {
      dataLines.push(line.slice(5).replace(/^ /u, ''));
    }
  }
  const payload = dataLines.join('\n').trim();
  if (payload === '' || payload === '[DONE]') return null;
  try {
    const data = JSON.parse(payload) as unknown;
    return {
      ...(id ? { id } : {}),
      event,
      data: data && typeof data === 'object' ? (data as Record<string, unknown>) : {},
    };
  } catch {
    return null;
  }
}

async function readSse(
  body: ReadableStream<Uint8Array>,
  onEvent: (event: DsBotRunEvent) => void,
): Promise<void> {
  const reader = body.getReader();
  const decoder = new TextDecoder();
  let buffer = '';
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    buffer += decoder.decode(value, { stream: true });
    let match: RegExpExecArray | null;
    while ((match = /\r?\n\r?\n/u.exec(buffer)) !== null) {
      const parsed = parseSseBlock(buffer.slice(0, match.index));
      buffer = buffer.slice(match.index + match[0].length);
      if (parsed) onEvent(parsed);
    }
  }
  buffer += decoder.decode();
  const tail = buffer.trim() === '' ? null : parseSseBlock(buffer);
  if (tail) onEvent(tail);
}

export class DsBotApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code?: string,
  ) {
    super(message);
    this.name = 'DsBotApiError';
  }
}

export class DsBotClient {
  private constructor(
    readonly endpoint: DsBotEndpoint,
    private readonly token: string,
  ) {}

  /** 端点和 token 都在就算可用；真正的连通性由 health() 确认。 */
  static create(dataDir: string): DsBotClient | null {
    const endpoint = discoverEndpoint();
    if (!endpoint) return null;
    const token = resolveToken(dataDir);
    if (!token) return null;
    return new DsBotClient(endpoint, token);
  }

  private async request<T>(method: string, route: string, body?: unknown, signal?: AbortSignal): Promise<T> {
    const res = await fetch(`${this.endpoint.baseUrl}${route}`, {
      method,
      signal: signal ?? AbortSignal.timeout(15000),
      headers: {
        Authorization: `Bearer ${this.token}`,
        ...(body === undefined ? {} : { 'Content-Type': 'application/json' }),
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      /* 非 JSON 响应按原文报错 */
    }
    if (!res.ok) {
      const payload = parsed as { error?: { message?: string; code?: string } } | null;
      throw new DsBotApiError(
        payload?.error?.message || text || `HTTP ${res.status}`,
        res.status,
        payload?.error?.code,
      );
    }
    return parsed as T;
  }

  health(): Promise<{ ok: boolean; pluginVersion: string; holdsLock?: boolean }> {
    return this.request('GET', '/v1/health');
  }

  capabilities(): Promise<DsBotCapabilities> {
    return this.request('GET', '/v1/capabilities');
  }

  async listGroups(): Promise<DsBotGroup[]> {
    const data = await this.request<{ groups?: DsBotGroup[] }>('GET', '/v1/groups');
    return data.groups ?? [];
  }

  getGroup(id: string): Promise<DsBotGroup> {
    return this.request('GET', `/v1/groups/${encodeURIComponent(id)}`);
  }

  /** 群此刻有没有在跑/在说话：DSH 的 run 有时不会发完成标记，得靠这个判断能不能收尾。 */
  async groupActivity(groupId: string): Promise<{ running: boolean; speaking: boolean }> {
    const data = await this.readGroupMessages(groupId, 1);
    return { running: data.running, speaking: data.speaking };
  }

  /** 拉取群聊最近消息：当 run.completed 的 output 为空时，从这里捞回群里真实的 Bot 文字回复。 */
  async readGroupMessages(groupId: string, limit = 10, signal?: AbortSignal): Promise<DsBotGroupMessagesResponse> {
    const data = await this.request<{ items?: unknown; running?: unknown; speaking?: unknown }>(
      'GET',
      `/v1/groups/${encodeURIComponent(groupId)}/messages?limit=${Math.max(1, Math.min(50, limit))}`,
      undefined,
      signal,
    );
    const items = Array.isArray(data.items)
      ? (data.items.filter((item) => item && typeof item === 'object') as DsBotGroupMessage[])
      : [];
    return {
      items,
      running: data.running === true,
      speaking: Boolean(data.speaking),
    };
  }

  /** 群名或 id 都能定位；找不到就返回 null，让上层把可选的群名报给用户。 */
  async findGroup(nameOrId: string): Promise<DsBotGroup | null> {
    const wanted = nameOrId.trim();
    if (!wanted) return null;
    const groups = await this.listGroups();
    const exact = groups.find((group) => group.id === wanted || group.name === wanted);
    if (exact) return exact;
    const loose = groups.filter((group) => group.name.includes(wanted));
    return loose.length === 1 ? loose[0]! : null;
  }

  async sendToGroup(input: {
    group: string;
    text: string;
    mentions?: string[];
    idempotencyKey?: string;
    wait?: number;
  }): Promise<DsBotRun> {
    const { group, ...body } = input;
    const res = await fetch(`${this.endpoint.baseUrl}/v1/groups/${encodeURIComponent(group)}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
        ...(input.idempotencyKey ? { 'Idempotency-Key': input.idempotencyKey } : {}),
      },
      body: JSON.stringify(body),
    });
    return this.readRunResponse(res);
  }

  getRun(runId: string): Promise<DsBotRun> {
    return this.request('GET', `/v1/runs/${encodeURIComponent(runId)}`);
  }

  cancelRun(runId: string): Promise<DsBotRun> {
    return this.request('POST', `/v1/runs/${encodeURIComponent(runId)}/cancel`);
  }

  respondRun(runId: string, body: { actionId: string; choice?: 'allow' | 'reject'; answer?: string }): Promise<DsBotRun> {
    return this.request('POST', `/v1/runs/${encodeURIComponent(runId)}/respond`, body);
  }

  /**
   * 订阅 run 事件直到终态。POST 派单时带上 stream:true 就能直接拿到这条流；
   * 中途断线用 Last-Event-ID 续订，run 已被回收时返回 false。
   */
  async streamRun(
    runId: string,
    onEvent: (event: DsBotRunEvent) => void,
    options: { lastEventId?: string; signal?: AbortSignal } = {},
  ): Promise<boolean> {
    const res = await fetch(`${this.endpoint.baseUrl}/v1/runs/${encodeURIComponent(runId)}/events`, {
      headers: {
        Authorization: `Bearer ${this.token}`,
        Accept: 'text/event-stream',
        ...(options.lastEventId ? { 'Last-Event-ID': options.lastEventId } : {}),
      },
      ...(options.signal ? { signal: options.signal } : {}),
    });
    if (res.status === 404) return false;
    if (!res.ok || res.body === null) {
      throw new DsBotApiError(`事件流 HTTP ${res.status}`, res.status);
    }
    let terminal = false;
    await readSse(res.body, (event) => {
      if (TERMINAL_EVENTS.has(event.event)) terminal = true;
      onEvent(event);
    });
    return terminal;
  }

  /** POST 群消息并直接消费它的事件流；返回 run 与「是否读到了终态」。 */
  async sendToGroupStreaming(
    input: { group: string; text: string; mentions?: string[]; idempotencyKey?: string },
    onEvent: (event: DsBotRunEvent) => void,
    signal?: AbortSignal,
  ): Promise<{ run: DsBotRun | null; terminal: boolean }> {
    const res = await fetch(`${this.endpoint.baseUrl}/v1/groups/${encodeURIComponent(input.group)}/messages`, {
      method: 'POST',
      headers: {
        Authorization: `Bearer ${this.token}`,
        'Content-Type': 'application/json',
        Accept: 'text/event-stream',
        ...(input.idempotencyKey ? { 'Idempotency-Key': input.idempotencyKey } : {}),
      },
      body: JSON.stringify({ text: input.text, mentions: input.mentions ?? [], stream: true }),
      ...(signal ? { signal } : {}),
    });
    if (!res.ok) return { run: await this.readRunResponse(res), terminal: false };
    if (res.body === null) return { run: null, terminal: false };
    let runId = '';
    let terminal = false;
    await readSse(res.body, (event) => {
      const id = event.data.runId;
      if (typeof id === 'string' && id) runId = id;
      if (TERMINAL_EVENTS.has(event.event)) terminal = true;
      onEvent(event);
    });
    return { run: runId ? { runId, status: terminal ? 'completed' : 'running' } : null, terminal };
  }

  private async readRunResponse(res: Response): Promise<DsBotRun> {
    const text = await res.text();
    let parsed: unknown = null;
    try {
      parsed = text ? JSON.parse(text) : null;
    } catch {
      /* 非 JSON */
    }
    if (!res.ok) {
      const payload = parsed as { error?: { message?: string; code?: string } } | null;
      throw new DsBotApiError(
        payload?.error?.message || text || `HTTP ${res.status}`,
        res.status,
        payload?.error?.code,
      );
    }
    return parsed as DsBotRun;
  }
}
