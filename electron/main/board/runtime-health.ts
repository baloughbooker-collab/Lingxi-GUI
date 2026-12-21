/**
 * T-35 运行状态桥：把 CO-002 的只读汇总接进工作台。
 *
 * 四条硬规矩（对应工单「实现边界」）：
 * 1. 静态依赖：health.cjs 用字面量 require 打进包，运行时不再拼路径；
 * 2. 固定样本：只读运行目录的 health.json，渲染层传什么都不影响；
 * 3. 只给汇总：readHealth 的输出已过白名单，本模块再收一次，禁止把原文递出去；
 * 4. 不采集：不轮询、不写盘、不派单、不碰语音，只在被调用时读一次。
 */
import type { RuntimeHealthCounts, RuntimeHealthQuota, RuntimeHealthReport } from '../../../src/shared/types';

/** health.cjs 的形态（只声明用到的部分）。 */
type ReadHealth = (
  file: string,
  now?: number,
) => {
  version: number;
  sampledAt: number | null;
  coverage: string[];
  unobserved: string[];
  quality?: string;
  counts?: Record<string, number>;
  quota?: RuntimeHealthQuota;
};

/**
 * 静态 require：字面量路径让打包器把 docs/collaboration/health.cjs 直接收进 dist/main/index.cjs，
 * 开发态和打包态用的是同一份字节，不依赖运行时文件布局。
 */
function loadReadHealth(): ReadHealth {
  const mod = require('../../../docs/collaboration/health.cjs') as { readHealth?: ReadHealth };
  if (typeof mod.readHealth !== 'function') throw new Error('health-bridge-missing');
  return mod.readHealth;
}

/** 固定样本：不接参数、不读配置，避免渲染层借路径读任意文件。 */
import { join } from 'node:path';
import { opsRun } from './ops-path';
const HEALTH_SAMPLE = join(opsRun, 'health.json');

const SOURCES: (keyof RuntimeHealthCounts)[] = [
  'balance',
  'limit',
  'handoff',
  'context',
  'permission',
  'gateway',
];
const DEGRADED = ['stale', 'missing', 'unreadable', 'oversize', 'clock'] as const;

const emptyCounts = () =>
  SOURCES.reduce((acc, name) => ({ ...acc, [name]: 0 }), {} as RuntimeHealthCounts);

const emptyQuota = (): RuntimeHealthQuota => ({ known: 0, unknown: 0, near: 0, exhausted: 0 });

const isDegraded = (quality: string) => (DEGRADED as readonly string[]).includes(quality);

/**
 * 读一次运行状态。
 * - 只有 fresh / partial 带计数；降级态一律清零，避免旧数字看起来新鲜。
 * - 任何异常（样本损坏、桥接缺失）都返回 error + 空计数，绝不冒充正常。
 */
export function readRuntimeHealth(now: number = Date.now()): RuntimeHealthReport {
  const base = {
    sampledAt: null as number | null,
    readAt: now,
    coverage: [] as string[],
    unobserved: [] as string[],
    counts: emptyCounts(),
    quota: emptyQuota(),
  };
  let readHealth: ReadHealth;
  try {
    readHealth = loadReadHealth();
  } catch (error) {
    return {
      ...base,
      ok: false,
      quality: 'error',
      reason: error instanceof Error ? error.message : 'health-bridge-missing',
    };
  }
  let raw: ReturnType<ReadHealth>;
  try {
    raw = readHealth(HEALTH_SAMPLE, now);
  } catch {
    return { ...base, ok: false, quality: 'error', reason: 'health-read-failed' };
  }
  const quality = raw.quality ?? 'unreadable';
  const degraded = isDegraded(quality) || (quality !== 'fresh' && quality !== 'partial');
  const counts = emptyCounts();
  const quota = emptyQuota();
  if (!degraded) {
    for (const name of SOURCES) counts[name] = raw.counts?.[name] ?? 0;
    quota.known = raw.quota?.known ?? 0;
    quota.unknown = raw.quota?.unknown ?? 0;
    quota.near = raw.quota?.near ?? 0;
    quota.exhausted = raw.quota?.exhausted ?? 0;
  }
  return {
    ok: true,
    quality: quality as RuntimeHealthReport['quality'],
    sampledAt: raw.sampledAt ?? null,
    readAt: now,
    coverage: raw.coverage ?? [],
    unobserved: raw.unobserved ?? [],
    counts,
    quota,
  };
}
