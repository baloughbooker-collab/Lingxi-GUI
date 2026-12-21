import net from 'node:net';
import type { EnvBriefItem, EnvironmentBrief } from '../../src/shared/types';
import type { BrainSource } from './agent/brain-cli';

const CTRL_SPLIT_RE = /[\r\n]/;
const CTRL_CHAR_RE = /[\x00-\x1f\x7f]/g;
const BRACKET_IPV6_RE = /^\[([^\]]+)\]$/;

export function sanitizeEndpointForBrief(raw: string): string {
  const firstLine = (raw || '').trim().split(CTRL_SPLIT_RE, 1)[0] ?? '';
  const cleaned = firstLine.replace(CTRL_CHAR_RE, '').trim();
  if (!cleaned) return '';
  try {
    const u = new URL(cleaned);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return '';
    return u.origin === 'null' ? '' : u.origin;
  } catch {
    return '';
  }
}

export function probeTcpPort(host: string, port: number, timeoutMs = 400): Promise<boolean> {
  const trimmedHost = (host || '').trim();
  if (!trimmedHost || !Number.isInteger(port) || port < 1 || port > 65535) {
    return Promise.resolve(false);
  }
  const normalizedHost = trimmedHost.replace(BRACKET_IPV6_RE, '$1');
  const safeTimeout = Number.isFinite(timeoutMs) && timeoutMs > 0 ? Math.min(Math.floor(timeoutMs), 10_000) : 400;
  return new Promise((resolve) => {
    let settled = false;
    let socket: net.Socket | undefined;
    const done = (ok: boolean) => {
      if (settled) return;
      settled = true;
      try { socket?.destroy(); } catch {}
      resolve(ok);
    };
    try {
      socket = net.createConnection({ host: normalizedHost, port });
      socket.setTimeout(safeTimeout);
      socket.unref?.();
      socket.once('connect', () => done(true));
      socket.once('timeout', () => done(false));
      socket.once('error', () => done(false));
    } catch {
      done(false);
    }
  });
}

export interface EnvBriefInput {
  codex: { path?: string; source?: BrainSource };
  agy: { path?: string; source?: BrainSource };
  dsh: { reachable: boolean; hasToken: boolean; endpoint?: string };
  textGateway: { reachable: boolean; endpoint?: string };
  checkedAt?: number;
}

export function buildEnvironmentBrief(input: EnvBriefInput): EnvironmentBrief {
  const codexReady = Boolean(input.codex.path);
  const agyReady = Boolean(input.agy.path);

  const codexItem: EnvBriefItem = codexReady
    ? {
        id: 'codex',
        status: 'ready',
        path: input.codex.path,
        source: input.codex.source,
        reason: `已找到 Codex CLI（来源：${input.codex.source ?? 'unknown'}）`,
        hint: '可正常作为 Codex 主脑使用。',
      }
    : {
        id: 'codex',
        status: 'missing',
        reason: '未找到 Codex CLI 可执行文件',
        hint: agyReady ? '可在配置中填写 codexPath 或设置 CODEX_PATH，暂可用 Antigravity (agy)。' : '请安装 Codex CLI 或在配置中指定 codexPath。',
      };

  const agyItem: EnvBriefItem = agyReady
    ? {
        id: 'agy',
        status: 'ready',
        path: input.agy.path,
        source: input.agy.source,
        reason: `已找到 Antigravity CLI（来源：${input.agy.source ?? 'unknown'}）`,
        hint: '可正常作为 Antigravity 主脑使用。',
      }
    : {
        id: 'agy',
        status: 'missing',
        reason: '未找到 Antigravity CLI (agy.exe)',
        hint: '请安装 Antigravity 或在配置中指定 agyPath / AGY_PATH。',
      };

  const dshEndpoint = sanitizeEndpointForBrief(input.dsh.endpoint || 'http://127.0.0.1:17830');
  const dshSuffix = dshEndpoint ? `（${dshEndpoint}）` : '';
  const dshItem: EnvBriefItem = input.dsh.reachable
    ? input.dsh.hasToken
      ? {
          id: 'dsh',
          status: 'ready',
          ...(dshEndpoint ? { endpoint: dshEndpoint } : {}),
          reason: `DSH 本地接口可达${dshSuffix}`,
          hint: 'DSH 派单与探针已就绪。',
        }
      : {
          id: 'dsh',
          status: 'missing_token',
          ...(dshEndpoint ? { endpoint: dshEndpoint } : {}),
          reason: `DSH 端口可达${dshSuffix}，但缺少鉴权 token`,
          hint: '请运行 scripts/dsh-bot-token.mjs 或设置 DS_BOT_API_TOKEN。',
        }
    : {
        id: 'dsh',
        status: 'unreachable',
        ...(dshEndpoint ? { endpoint: dshEndpoint } : {}),
        reason: `DSH 本地接口未监听或不可达${dshSuffix}`,
        hint: '请先启动 DeepSeek Harness 并确认本地 API 已开启。',
      };

  const gwEndpoint = sanitizeEndpointForBrief(input.textGateway.endpoint || 'http://127.0.0.1:3425');
  const gwSuffix = gwEndpoint ? `（${gwEndpoint}）` : '';
  const gwItem: EnvBriefItem = input.textGateway.reachable
    ? {
        id: 'text_gateway',
        status: 'ready',
        ...(gwEndpoint ? { endpoint: gwEndpoint } : {}),
        reason: `文本模型网关可达${gwSuffix}`,
        hint: '文字测试、翻译与记忆检索可正常调用。',
      }
    : {
        id: 'text_gateway',
        status: 'unreachable',
        ...(gwEndpoint ? { endpoint: gwEndpoint } : {}),
        reason: `文本模型网关未监听或不可达${gwSuffix}`,
        hint: '请确认本地 3425 网关（MagpieGateway3425）已启动，或检查配置中的 textTestEndpoint。',
      };

  const recommendedBrain = codexReady ? 'codex' : agyReady ? 'agy' : null;
  return {
    checkedAt: input.checkedAt ?? Date.now(),
    recommendedBrain,
    items: [codexItem, agyItem, dshItem, gwItem],
  };
}
