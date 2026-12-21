export type ReadTurnPath = 'tool' | 'followup';

export type ReadTurnKind =
  | 'selection'
  | 'path'
  | 'children'
  | 'dialog'
  | 'window'
  | 'chat'
  | 'report'
  | 'none'
  | 'deny'
  | 'clarify';

export type ReadTurnOutcome =
  | 'ok'
  | 'empty'
  | 'denied'
  | 'clarify'
  | 'window_changed'
  | 'window_unverified'
  | 'cancelled'
  | 'error';

/** 如实标注可观测边界，绝不把开始播报请求虚报为实际播放完成。 */
export type ReadTurnFirstAudioBoundary =
  | 'local_audio_sent'
  | 'local_play_request'
  | 'remote_audio_sent';

export interface ReadTurnTimingRecord {
  seq: number;
  path: ReadTurnPath;
  kind?: ReadTurnKind;
  outcome: ReadTurnOutcome;
  asrToIntentStartMs?: number;
  intentMs?: number;
  asrToReadStartMs?: number;
  readMs?: number;
  asrToLocalPlayRequestMs?: number;
  asrToFirstAudioSentMs?: number;
  firstAudioBoundary?: ReadTurnFirstAudioBoundary;
}

const ALLOWED_PATHS = new Set<ReadTurnPath>(['tool', 'followup']);
const ALLOWED_KINDS = new Set<ReadTurnKind>([
  'selection',
  'path',
  'children',
  'dialog',
  'window',
  'chat',
  'report',
  'none',
  'deny',
  'clarify',
]);
const ALLOWED_OUTCOMES = new Set<ReadTurnOutcome>([
  'ok',
  'empty',
  'denied',
  'clarify',
  'window_changed',
  'window_unverified',
  'cancelled',
  'error',
]);
const ALLOWED_BOUNDARIES = new Set<ReadTurnFirstAudioBoundary>([
  'local_audio_sent',
  'local_play_request',
  'remote_audio_sent',
]);

/**
 * 新诊断开关：仅在开发态或显式开关（LINGXI_READ_TIMING=1/true）时启用；
 * 打包发布默认关闭，避免额外写盘。
 */
export function isReadTimingEnabled(options?: {
  explicit?: boolean;
  isPackaged?: boolean;
  env?: NodeJS.ProcessEnv;
}): boolean {
  if (options?.explicit !== undefined) return Boolean(options.explicit);
  const env = options?.env ?? process.env;
  const flag = String(env.LINGXI_READ_TIMING ?? '').trim().toLowerCase();
  if (flag === '1' || flag === 'true') return true;
  if (flag === '0' || flag === 'false') return false;
  if (options?.isPackaged === false) return true;
  if (env.NODE_ENV === 'development') return true;
  return false;
}

/** 计算单调耗时（ms）；任一边界缺失或倒退一律返回 undefined，绝不填假零。 */
export function computeElapsedMs(start?: number, end?: number): number | undefined {
  if (typeof start !== 'number' || typeof end !== 'number') return undefined;
  if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) return undefined;
  return Math.round(end - start);
}

function validMs(v: unknown): number | undefined {
  if (typeof v !== 'number' || !Number.isFinite(v) || v < 0) return undefined;
  return Math.round(v);
}

/** 严格白名单脱敏：仅允许短序号、枚举与非负单调毫秒，绝不含原文、窗口或真实标识。 */
export function sanitizeReadTurnTiming(record: ReadTurnTimingRecord): ReadTurnTimingRecord {
  const out: ReadTurnTimingRecord = {
    seq: Number.isSafeInteger(record.seq) && record.seq > 0 ? record.seq : 1,
    path: ALLOWED_PATHS.has(record.path) ? record.path : 'tool',
    outcome: ALLOWED_OUTCOMES.has(record.outcome) ? record.outcome : 'error',
  };
  if (record.kind && ALLOWED_KINDS.has(record.kind)) out.kind = record.kind;
  const asrToIntentStartMs = validMs(record.asrToIntentStartMs);
  if (asrToIntentStartMs !== undefined) out.asrToIntentStartMs = asrToIntentStartMs;
  const intentMs = validMs(record.intentMs);
  if (intentMs !== undefined) out.intentMs = intentMs;
  const asrToReadStartMs = validMs(record.asrToReadStartMs);
  if (asrToReadStartMs !== undefined) out.asrToReadStartMs = asrToReadStartMs;
  const readMs = validMs(record.readMs);
  if (readMs !== undefined) out.readMs = readMs;
  const asrToLocalPlayRequestMs = validMs(record.asrToLocalPlayRequestMs);
  if (asrToLocalPlayRequestMs !== undefined) out.asrToLocalPlayRequestMs = asrToLocalPlayRequestMs;
  const asrToFirstAudioSentMs = validMs(record.asrToFirstAudioSentMs);
  if (asrToFirstAudioSentMs !== undefined) out.asrToFirstAudioSentMs = asrToFirstAudioSentMs;
  if (record.firstAudioBoundary && ALLOWED_BOUNDARIES.has(record.firstAudioBoundary)) {
    out.firstAudioBoundary = record.firstAudioBoundary;
  }
  return out;
}
