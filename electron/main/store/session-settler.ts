/**
 * 轻量节点结算器：任务收尾时用一次极短的模型调用，把「这次到底卡在哪」提炼成一句语义卡点。
 *
 * 死规则（T-09 P0-3）：
 * - 无 Key / 无网 / 超时 / 报错 → 100% 静默降级，只往 sessions.jsonl 追加一条本地记录；
 * - 任何情况下都不抛错、不 await 阻塞调用方，TaskRunner 结算与语音挂断照常走完；
 * - HTTP 超时硬顶 5s（实际按 4500ms 留余量），永不无限等待。
 */
import type { MemoryStore, SessionSummaryRecord } from './memory-store';
import { projectKey } from './memory-store';

/** 提炼调用的硬超时上限（要求 <= 5s，这里留 500ms 余量）。 */
export const SETTLE_TIMEOUT_MS = 4500;

const SETTLE_ENDPOINT = 'https://dashscope.aliyuncs.com/compatible-mode/v1/chat/completions';
const SETTLE_MODEL = 'qwen-plus';

export interface SettleInput {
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

export interface SessionSettlerOptions {
  memory: Pick<MemoryStore, 'appendSessionSummary' | 'upsertMemory'>;
  /** 每次调用现取，避免 Key 换了还拿旧值 */
  loadApiKey: () => string;
  /** 测试注入点：默认走 globalThis.fetch */
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

const OUTCOME_LABEL: Record<SettleInput['outcome'], string> = {
  completed: '完成',
  failed: '失败',
  cancelled: '取消',
};

/** 本地兜底摘要：不依赖网络，永远能写出一句人话。 */
export function localSummary(input: SettleInput): string {
  const who = input.actor || input.projectName;
  const label = OUTCOME_LABEL[input.outcome];
  const detail = input.result.replace(/\s+/g, ' ').trim().slice(0, 120);
  return `${who} ${label}「${input.instruction.replace(/\s+/g, ' ').trim().slice(0, 40)}」${detail ? `：${detail}` : ''}`;
}

export class SessionSettler {
  private readonly memory: SessionSettlerOptions['memory'];
  private readonly loadApiKey: () => string;
  private readonly fetchImpl: typeof fetch;
  private readonly timeoutMs: number;

  constructor(options: SessionSettlerOptions) {
    this.memory = options.memory;
    this.loadApiKey = options.loadApiKey;
    this.fetchImpl = options.fetchImpl ?? globalThis.fetch.bind(globalThis);
    this.timeoutMs = Math.min(options.timeoutMs ?? SETTLE_TIMEOUT_MS, SETTLE_TIMEOUT_MS);
  }

  /**
   * 结算入口：立刻返回，全部工作在后台跑。任何异常都在内部吞掉。
   */
  settle(input: SettleInput): void {
    void this.run(input).catch(() => undefined);
  }

  private async run(input: SettleInput): Promise<void> {
    // 第一步永远先落本地：即便后面模型调用炸了，这条会话也不会丢
    const fallback = localSummary(input);
    this.appendSession(input, fallback);

    const key = this.safeKey();
    if (!key) return; // 无 Key：静默降级，本地记录已写好

    const distilled = await this.distill(input, key);
    if (!distilled) return; // 无网 / 超时 / 报错：同样静默降级

    // 拿到语义卡点就补一条更准的记录，并把项目备注写进结构化记忆
    this.appendSession(input, distilled);
    this.safeRemember(input, distilled);
  }

  private safeKey(): string {
    try {
      const key = this.loadApiKey();
      return typeof key === 'string' ? key.trim() : '';
    } catch {
      return '';
    }
  }

  private appendSession(input: SettleInput, summary: string): void {
    try {
      const record: SessionSummaryRecord = {
        timestamp: new Date(input.endedAt).toISOString(),
        project: input.projectName || 'unknown',
        repo: projectKey(input.projectPath),
        summary,
        outcome: input.outcome === 'completed' ? 'completed' : input.outcome === 'failed' ? 'failed' : 'cancelled',
      };
      this.memory.appendSessionSummary(record);
    } catch {
      // 写盘失败也不能影响主流程
    }
  }

  private safeRemember(input: SettleInput, summary: string): void {
    try {
      this.memory.upsertMemory({
        key: 'last_task',
        value: summary.slice(0, 200),
        scope: 'repo',
        repoKey: projectKey(input.projectPath),
      });
    } catch {
      // 记忆写入失败同样静默
    }
  }

  /** 一次短请求提炼卡点；任何非 200 或异常都返回 null。 */
  private async distill(input: SettleInput, key: string): Promise<string | null> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), this.timeoutMs);
    try {
      const prompt = [
        '把下面这次编程任务的收尾情况，提炼成一句不超过 40 字的中文卡点记录。',
        '只写结果与关键卡点，不要客套、不要列表、不要代码。',
        '',
        `任务：${input.instruction.slice(0, 300)}`,
        `结果：${OUTCOME_LABEL[input.outcome]}`,
        `执行人：${input.actor}`,
        `反馈：${input.result.slice(0, 400)}`,
      ].join('\n');

      const response = await this.fetchImpl(SETTLE_ENDPOINT, {
        method: 'POST',
        signal: controller.signal,
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${key}`,
        },
        body: JSON.stringify({
          model: SETTLE_MODEL,
          messages: [{ role: 'user', content: prompt }],
          max_tokens: 120,
          temperature: 0.2,
        }),
      });
      if (!response.ok) return null;
      const payload = (await response.json()) as {
        choices?: Array<{ message?: { content?: unknown } }>;
      };
      const content = payload.choices?.[0]?.message?.content;
      if (typeof content !== 'string') return null;
      const text = content.replace(/\s+/g, ' ').trim().slice(0, 120);
      return text || null;
    } catch {
      return null;
    } finally {
      clearTimeout(timer);
    }
  }
}
