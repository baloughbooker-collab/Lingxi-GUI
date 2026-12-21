import type { EnvironmentBrief, EnvBriefItem } from './types';

const CTRL_SPLIT_RE = /[\r\n]/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/g;
const SECRET_HINT_RE = /(?:sk-[a-zA-Z0-9_-]{6,}|Bearer\s+\S+|token=[^&\s]+|api_key=[^&\s]+)/gi;

export function isAllowedBrainId(value: unknown): value is 'codex' | 'agy' {
  return value === 'codex' || value === 'agy';
}

function sanitizeUiEndpoint(raw?: string): string | undefined {
  const firstLine = (raw || '').trim().split(CTRL_SPLIT_RE, 1)[0] ?? '';
  const cleaned = firstLine.replace(CTRL_CHAR_RE, '').trim();
  if (!cleaned) return undefined;
  try {
    const u = new URL(cleaned);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return undefined;
    return u.origin === 'null' ? undefined : u.origin;
  } catch {
    return undefined;
  }
}

export function sanitizeBriefForUi(brief: EnvironmentBrief | undefined): EnvironmentBrief | undefined {
  if (!brief) return undefined;
  const items: EnvBriefItem[] = brief.items.map((item) => {
    const endpoint = item.endpoint ? sanitizeUiEndpoint(item.endpoint) : undefined;
    const reason = (item.reason || '').replace(SECRET_HINT_RE, '[已脱敏]');
    const hint = (item.hint || '').replace(SECRET_HINT_RE, '[已脱敏]');
    return {
      ...item,
      ...(endpoint ? { endpoint } : { endpoint: undefined }),
      reason,
      hint,
    };
  });
  return {
    checkedAt: brief.checkedAt,
    recommendedBrain: brief.recommendedBrain,
    items,
  };
}

export function shouldShowEnvOnboarding(
  brief: EnvironmentBrief | undefined,
  envSetupSkipped: boolean | undefined,
): boolean {
  if (!brief || envSetupSkipped) return false;
  return brief.items.some((item) => item.status !== 'ready');
}

export function buildDegradationSummary(brief: EnvironmentBrief | undefined): string {
  if (!brief) return '';
  const byId = new Map(brief.items.map((item) => [item.id, item]));
  const parts: string[] = [];

  const codex = byId.get('codex');
  const agy = byId.get('agy');
  if (codex?.status !== 'ready' && agy?.status === 'ready') {
    parts.push('codex 缺失时自动使用 agy');
  } else if (codex?.status !== 'ready' && agy?.status !== 'ready') {
    parts.push('未检测到主脑 CLI（codex / agy），暂仅支持对话与界面操作');
  }

  const dsh = byId.get('dsh');
  if (dsh && dsh.status !== 'ready') {
    parts.push(
      dsh.status === 'missing_token'
        ? 'DSH 缺少鉴权 token，暂缓子任务派发'
        : 'DSH 未监听时暂缓子任务派发',
    );
  }

  const gw = byId.get('text_gateway');
  if (gw && gw.status !== 'ready') {
    parts.push('文本网关不可达时暂停文字测试/翻译');
  }

  return parts.join(' · ');
}
