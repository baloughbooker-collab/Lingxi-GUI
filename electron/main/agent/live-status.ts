import { DsBotClient } from './ds-bot-client';

interface LiveDshGroupStatus {
  id: string;
  name: string;
  busy: boolean;
  working: string[];
  members: string[];
}

interface LiveDshStatusResult {
  reachable: boolean;
  groups: LiveDshGroupStatus[];
}

const LIVE_DSH_CACHE_TTL_MS = 3000;
let liveDshCache: { at: number; value: LiveDshStatusResult } | null = null;

function extractWorkingNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  const names: string[] = [];
  for (const item of raw) {
    if (typeof item === 'string' && item.trim()) {
      names.push(item.trim());
    } else if (item && typeof item === 'object') {
      const obj = item as { name?: unknown; botName?: unknown; id?: unknown };
      const label =
        (typeof obj.name === 'string' && obj.name.trim()) ||
        (typeof obj.botName === 'string' && obj.botName.trim()) ||
        (typeof obj.id === 'string' && obj.id.trim()) ||
        '';
      if (label) names.push(label);
    }
  }
  return names;
}

/** DSH 实时 SSOT 探针：带 1500ms 超时与 3s 内存 TTL 缓存，只返回实时运行态，绝不混入历史看板。 */
export async function queryLiveDshStatus(dataDir:string,timeoutMs = 1500): Promise<LiveDshStatusResult> {
  if (liveDshCache && Date.now() - liveDshCache.at < LIVE_DSH_CACHE_TTL_MS && liveDshCache.value.reachable) {
    return liveDshCache.value;
  }
  const client = DsBotClient.create(dataDir);
  if (!client) {
    return { reachable: false, groups: [] };
  }
  const started = Date.now();
  try {
    const rawGroups = await Promise.race([
      client.listGroups(),
      new Promise<null>((resolve) => setTimeout(() => resolve(null), timeoutMs)),
    ]);
    if (!Array.isArray(rawGroups)) {
      return { reachable: false, groups: [] };
    }
    const groups: LiveDshGroupStatus[] = await Promise.all(
      rawGroups.slice(0, 8).map(async (g) => {
        let busy = g.busy === true;
        let working = extractWorkingNames(g.working);
        let members = (g.members ?? []).map((m) => m.name).filter(Boolean);
        // 若群在忙但 listGroups 未带 working 详情，且预算还够，补查一次 getGroup
        const remaining = timeoutMs - (Date.now() - started);
        if (busy && working.length === 0 && remaining > 250) {
          try {
            const detail = await Promise.race([
              client.getGroup(g.id),
              new Promise<null>((resolve) => setTimeout(() => resolve(null), Math.min(remaining, 700))),
            ]);
            if (detail) {
              busy = detail.busy === true;
              working = extractWorkingNames(detail.working);
              if (members.length === 0) {
                members = (detail.members ?? []).map((m) => m.name).filter(Boolean);
              }
            }
          } catch {
            /* 忽略单群补查失败 */
          }
        }
        return { id: g.id, name: g.name, busy, working, members };
      }),
    );
    const result: LiveDshStatusResult = { reachable: true, groups };
    liveDshCache = { at: Date.now(), value: result };
    return result;
  } catch {
    return { reachable: false, groups: [] };
  }
}

export function groupVerdict(liveDsh: LiveDshStatusResult | null): string {
  if (!liveDsh?.reachable) return 'DSH 群状态未知。';
  const busyGroups = liveDsh.groups.filter((g) => g.busy);
  if (busyGroups.length > 0) {
    const detail = busyGroups
      .map((g) => `「${g.name}」${g.working.length ? `（执行中：${g.working.join('、')}）` : '（忙碌中）'}`)
      .join('、');
    return `DSH 群报告忙碌，不能据此判断本任务进度。${detail}。`;
  }
  return 'DSH 未报告忙碌群。';
}

