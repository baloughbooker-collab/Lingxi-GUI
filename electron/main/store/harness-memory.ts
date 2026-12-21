import { Context } from '@deepseek-ai/cordis';
import Sessions, { type Session, type UserMessage } from '@deepseek-ai/dsh-session';
import SessionSearch from '@deepseek-ai/dsh-session-query-sqlite';
import type { LingxiConfig } from '../../../src/shared/types';
import { currentProject } from '../projects';
import type { MemoryDocument, MemoryStore } from './memory-store';

// DSH 使用 unicode61。显式拆分汉字，使“光球”能命中“蓝色光球效果”。
function tokenize(text: string) {
  return text.normalize('NFKC').replace(/(\p{Script=Han})/gu, ' $1 ').replace(/\s+/g, ' ').trim();
}

const QUERY_FILLER = /(?:是什么|是多少|有哪些|哪些|哪个|什么|怎么|如何|多少|为什么|为何|记住的|记下的|记录的|保存的|刚才|之前|上次|时候|提到|说过|告诉|请问|帮我|查一下|一下|记住|记下|记录|保存|提醒|吗|呢|啊|呀|吧|[？?。！!，,：:；;])/g;

function extractRecallTerms(topic: string): string[] {
  const cleaned = topic.normalize('NFKC').toLowerCase().replace(QUERY_FILLER, ' ');
  const rawTokens = cleaned.match(/[a-z0-9_]+|\p{Script=Han}+/gu) ?? [];
  const terms = new Set<string>();
  for (const tok of rawTokens) {
    if (/^[a-z0-9_]+$/.test(tok)) {
      if (tok.length >= 2) terms.add(tok);
      continue;
    }
    const stripped = tok.replace(/^[我你他她它的了着过在是有时]+|[我你他她它的了着过在是有时]+$/g, '');
    if (!stripped) continue;
    for (const part of stripped.split(/[的时是在有]/).filter(Boolean)) {
      if (part.length >= 2 && part.length <= 3) {
        terms.add(part);
      } else if (part.length >= 4) {
        for (let i = 0; i <= part.length - 2; i += 2) {
          terms.add(part.slice(i, i + 2));
        }
        if (part.length % 2 === 1) terms.add(part.slice(-2));
      }
    }
  }
  return Array.from(terms);
}

function fallbackSearch(rows: MemoryDocument[], topic: string): { matches: MemoryDocument[]; clarify?: Array<{ name: string; id: string }> } {
  const terms = extractRecallTerms(topic);
  if (!terms.length) return { matches: [] };
  const minHits = terms.length <= 2 ? terms.length : Math.max(2, Math.ceil(terms.length * 0.6));
  const scored: Array<{ doc: MemoryDocument; hits: number }> = [];
  for (const doc of rows) {
    const hay = doc.text.normalize('NFKC').toLowerCase();
    let hits = 0;
    for (const term of terms) {
      if (hay.includes(term)) hits += 1;
    }
    if (hits >= minHits) scored.push({ doc, hits });
  }
  if (!scored.length) return { matches: [] };
  const projectMap = new Map<string, { name: string; id: string }>();
  for (const { doc } of scored) {
    if (doc.source.startsWith('global:')) continue;
    projectMap.set(doc.projectId, { name: doc.project, id: doc.projectId });
  }
  if (projectMap.size > 1) return { clarify: Array.from(projectMap.values()), matches: [] };
  scored.sort((a, b) => b.hits - a.hits || b.doc.time - a.doc.time);
  return { matches: scored.map((s) => s.doc) };
}

async function createIndex(rows: MemoryDocument[]) {
  const ctx = new Context();
  try {
    await ctx.plugin(Sessions);
    await ctx.plugin(SessionSearch, { path: ':memory:', openAt: 'first-search' });
    const sessions = new Map<string, Session>();
    const records = new Map<string, MemoryDocument>();
    for (const row of rows) {
      const session = sessions.get(row.projectId) ?? ctx.sessions.create();
      sessions.set(row.projectId, session);
      const event = session.append('user/message', {
        role: 'user', id: ('memory-' + records.size) as UserMessage['id'], source: { kind: 'user' },
        content: [{ type: 'text', text: tokenize(row.text) }],
      }, { surfaceOp: 'append' });
      records.set(session.id + ':' + event.seq, row);
    }
    return {
      close: () => ctx.fiber.dispose(),
      async find(query: string) {
        const groups = await ctx.sessionQuery.searchSessions({ query, limit: 5 });
        if (!groups.items.length) return { matches: [] };
        const matched: MemoryDocument[] = [];
        for (const group of groups.items) {
          const sessionId = group.header.id;
          const page = await ctx.sessionQuery.searchEvents({ sessionId, query, limit: 64 });
          for (const hit of page.items) {
            const doc = records.get(sessionId + ':' + hit.seq);
            if (doc) matched.push(doc);
          }
        }
        const projectMap = new Map<string, { name: string; id: string }>();
        for (const doc of matched) {
          if (doc.source.startsWith('global:')) continue;
          projectMap.set(doc.projectId, { name: doc.project, id: doc.projectId });
        }
        if (projectMap.size > 1) {
          return { clarify: Array.from(projectMap.values()), matches: [] };
        }
        matched.sort((a, b) => b.time - a.time);
        return { matches: matched };
      },
    };
  } catch (err) {
    await ctx.fiber.dispose();
    throw err;
  }
}

export async function probeHarness() {
  const index = await createIndex([{ projectId: 'test', project: 'test', source: 'probe', time: 1, text: '本地会话检索' }]);
  try { return (await index.find('会 话')).matches.length === 1; }
  finally { await index.close(); }
}

export interface RecallRequest {
  topic: string;
  /** 默认仅查当前工作项目。明确引用时指定来源名，回忆类似经验时用 *。 */
  from?: string;
}

export class HarnessMemory {
  private index?: Awaited<ReturnType<typeof createIndex>>;
  private indexed = '';
  private queue: Promise<void> = Promise.resolve();
  constructor(private store: MemoryStore, private load: () => LingxiConfig) {}

  recall(request: RecallRequest, workDir?: string) {
    const job = this.queue.then(() => this.search(request, workDir));
    this.queue = job.then(() => {}, () => {});
    return job;
  }

  private async search({ topic, from }: RecallRequest, workDir?: string) {
    if (typeof topic !== 'string' || topic.length > 48 || !/[\p{L}\p{N}]/u.test(topic)) throw Error('请提供简短的检索词');
    const cfg = this.load();
    const active = workDir ? cfg.projects.find(p => p.path === workDir) : currentProject(cfg);
    if (!active) throw Error('当前项目不在白名单');
    const source = from?.trim().toLowerCase();
    const projects = !source ? [active] : source === '*' ? cfg.projects :
      cfg.projects.filter(p => [p.id, p.name, ...p.aliases].some(a => a.toLowerCase() === source));
    if (!projects.length) throw Error('参考项目不在白名单');
    if (source !== '*' && projects.length > 1) throw Error('参考项目重名，请明确来源');
    const rows = this.store.documents(cfg.projects, projects);
    const query = tokenize(topic);
    if (!rows.length) return { matches: [] };
    const key = JSON.stringify(rows);
    if (!this.index || this.indexed !== key) {
      await this.index?.close();
      this.index = undefined;
      this.index = await createIndex(rows);
      this.indexed = key;
    }
    const fts = await this.index.find(query);
    const { matches, clarify } = (!fts.clarify && !fts.matches.length) ? fallbackSearch(rows, topic) : fts;
    if (clarify) return { clarify, matches: [] };
    const seen = new Set<string>();
    return { matches: matches.filter(row => {
      if (seen.has(row.text)) return false;
      seen.add(row.text);
      return true;
    }).slice(0, 3).map(row => {
      const start = Math.max(0, row.text.toLowerCase().indexOf(topic.toLowerCase()) - 80);
      return { ...row, text: row.text.slice(start, start + 240) };
    }) };
  }

  async close() {
    await this.queue;
    await this.index?.close();
    this.index = undefined;
  }
}
