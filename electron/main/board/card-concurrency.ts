/**
 * Phase 3: Backward-compatible board concurrency primitives & least-privilege gateway.
 * - revision optimistic locking (missing revision defaults to 0)
 * - claim / unclaim single-writer mutual exclusion
 * - least-privilege agent action allowlist (brief, show, claim, unclaim, transition)
 */

export type BoardWorkRole = 'leader' | 'executor' | 'verifier';

export type BoardCardSubState =
  | 'queued'
  | 'executing'
  | 'pending_verify'
  | 'verified'
  | 'rework'
  | 'escalated';

export const MAX_VERIFY_ROUNDS = 2;
export const MAX_VERIFY_SUMMARY_LEN = 360;

export interface BoardConcurrencyFields {
  revision?: number;
  claimedBy?: string | null;
  claimedAt?: number | null;
  parentCardId?: string;
  workRole?: BoardWorkRole;
  executorId?: string;
  verifierId?: string;
  independentSubSession?: boolean;
  verifyRound?: number;
  subState?: BoardCardSubState;
  leaseExpiresAt?: number;
  verifySummary?: string;
}

export interface BoardCardLike extends BoardConcurrencyFields {
  id: string;
  title: string;
  columnId: string;
  updatedAt?: number;
}

export type RevisionResult<T extends BoardConcurrencyFields> =
  | { ok: true; card: T; revision: number }
  | { ok: false; reason: 'revision_conflict'; currentRevision: number };

export type ClaimResult<T extends BoardConcurrencyFields> =
  | { ok: true; card: T; revision: number; claimedBy: string | null }
  | { ok: false; reason: 'invalid_owner' }
  | { ok: false; reason: 'already_claimed'; claimedBy: string }
  | { ok: false; reason: 'not_claim_owner'; claimedBy: string }
  | { ok: false; reason: 'revision_conflict'; currentRevision: number };

export type VerifierClaimResult<T extends BoardConcurrencyFields> =
  | {
      ok: true;
      card: T;
      revision: number;
      verifierId: string;
      independentSubSession: boolean;
    }
  | { ok: false; reason: 'invalid_owner' }
  | { ok: false; reason: 'self_verify_forbidden'; executorId: string; verifierId: string }
  | { ok: false; reason: 'already_claimed'; claimedBy: string }
  | { ok: false; reason: 'revision_conflict'; currentRevision: number };

export interface LeaseReclaimedEvent {
  type: 'lease_reclaimed';
  cardId?: string;
  previousOwner: string;
  expiredAt: number;
  reclaimedAt: number;
  previousSubState?: BoardCardSubState;
  nextSubState?: BoardCardSubState;
}

export type ReclaimLeaseResult<T extends BoardConcurrencyFields> =
  | { ok: true; reclaimed: false; card: T; revision: number }
  | { ok: true; reclaimed: true; card: T; revision: number; event: LeaseReclaimedEvent };

export const ALLOWED_BOARD_AGENT_ACTIONS = new Set([
  'brief',
  'show',
  'claim',
  'unclaim',
  'transition',
] as const);

export type BoardAgentActionName = 'brief' | 'show' | 'claim' | 'unclaim' | 'transition';

export interface BoardBriefCard {
  id: string;
  title: string;
  columnId: string;
  revision: number;
  claimedBy: string | null;
}

export interface BoardBrief {
  total: number;
  claimed: number;
  byColumn: Record<string, number>;
  cards: BoardBriefCard[];
}

export interface BoardAgentRequest {
  action: string;
  id?: string;
  owner?: string;
  columnId?: string;
  expectedRevision?: number;
  force?: boolean;
  now?: number;
}

const MAX_OWNER_LEN = 64;
const RESERVED_OWNER_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ANSI_ESCAPE_RE = /\x1b\[[0-9;]*[A-Za-z]/g;
const URL_AUTH_RE = /([a-z][a-z0-9+.-]*:\/\/[^/\s:@]+:)[^\s@]+(@)/gi;
const SECRET_TOKEN_RE = /(?:sk-[a-zA-Z0-9_-]{6,}|ghp_[a-zA-Z0-9]{12,}|Bearer\s+\S+|(?:api_key|token|password|secret)\s*[:=]\s*[^\s&]+)/gi;

function redactText(raw: string): string {
  if (!raw) return '';
  let text = raw;
  if (text.includes('\x1b')) text = text.replace(ANSI_ESCAPE_RE, '');
  if (text.includes('://') && text.includes('@')) text = text.replace(URL_AUTH_RE, '$1[已脱敏]$2');
  text = text.replace(SECRET_TOKEN_RE, '[已脱敏]');
  if (CONTROL_CHAR_RE.test(text)) text = text.replace(/[\x00-\x1f\x7f]+/g, ' ');
  return text.trim();
}

export function normalizeOwner(owner: unknown): string | null {
  if (typeof owner !== 'string') return null;
  const clean = owner.trim();
  if (!clean || clean.length > MAX_OWNER_LEN) return null;
  if (CONTROL_CHAR_RE.test(clean) || RESERVED_OWNER_KEYS.has(clean)) return null;
  return clean;
}

export function getClaimedBy(card: BoardConcurrencyFields): string | null {
  return normalizeOwner(card.claimedBy);
}

export function getCardRevision(card: BoardConcurrencyFields): number {
  const r = card.revision;
  return typeof r === 'number' && Number.isInteger(r) && r >= 0 ? r : 0;
}

export function applyCardWithRevision<T extends BoardConcurrencyFields & { updatedAt?: number }>(
  card: T,
  expectedRevision: number,
  patch: Partial<T>,
  now = Date.now(),
): RevisionResult<T> {
  const currentRevision = getCardRevision(card);
  if (expectedRevision !== currentRevision) {
    return { ok: false, reason: 'revision_conflict', currentRevision };
  }
  const nextRevision = currentRevision + 1;
  return {
    ok: true,
    revision: nextRevision,
    card: {
      ...card,
      ...patch,
      revision: nextRevision,
      updatedAt: now,
    },
  };
}

export function claimCard<T extends BoardConcurrencyFields & { updatedAt?: number }>(
  card: T,
  owner: string,
  opts?: { expectedRevision?: number; force?: boolean; now?: number },
): ClaimResult<T> {
  const cleanOwner = normalizeOwner(owner);
  if (!cleanOwner) return { ok: false, reason: 'invalid_owner' };

  const currentRevision = getCardRevision(card);
  if (opts?.expectedRevision !== undefined && opts.expectedRevision !== currentRevision) {
    return { ok: false, reason: 'revision_conflict', currentRevision };
  }

  const currentOwner = getClaimedBy(card);
  if (currentOwner === cleanOwner) {
    return { ok: true, card, revision: currentRevision, claimedBy: currentOwner };
  }
  if (currentOwner && !opts?.force) {
    return { ok: false, reason: 'already_claimed', claimedBy: currentOwner };
  }

  const now = opts?.now ?? Date.now();
  const nextRevision = currentRevision + 1;
  return {
    ok: true,
    revision: nextRevision,
    claimedBy: cleanOwner,
    card: {
      ...card,
      claimedBy: cleanOwner,
      claimedAt: now,
      revision: nextRevision,
      updatedAt: now,
    },
  };
}

export function unclaimCard<T extends BoardConcurrencyFields & { updatedAt?: number }>(
  card: T,
  owner: string,
  opts?: { expectedRevision?: number; force?: boolean; now?: number },
): ClaimResult<T> {
  const currentRevision = getCardRevision(card);
  if (opts?.expectedRevision !== undefined && opts.expectedRevision !== currentRevision) {
    return { ok: false, reason: 'revision_conflict', currentRevision };
  }

  const currentOwner = getClaimedBy(card);
  if (!currentOwner) {
    return { ok: true, card, revision: currentRevision, claimedBy: null };
  }

  const cleanOwner = normalizeOwner(owner);
  if (currentOwner !== cleanOwner && !opts?.force) {
    return { ok: false, reason: 'not_claim_owner', claimedBy: currentOwner };
  }

  const now = opts?.now ?? Date.now();
  const nextRevision = currentRevision + 1;
  return {
    ok: true,
    revision: nextRevision,
    claimedBy: null,
    card: {
      ...card,
      claimedBy: null,
      claimedAt: null,
      revision: nextRevision,
      updatedAt: now,
    },
  };
}

/** 将验证结论清洗并压缩为最多 3 行、限长精简文本 */
export function summarizeVerifyConclusion(
  input: string | readonly string[],
  maxLen = MAX_VERIFY_SUMMARY_LEN,
): string {
  const rawLines = Array.isArray(input) ? input : String(input ?? '').split(/\r?\n/);
  const cleaned = rawLines
    .map((line) => redactText(String(line ?? '')))
    .filter(Boolean)
    .slice(0, 3)
    .join('\n');
  if (cleaned.length <= maxLen) return cleaned;
  return cleaned.slice(0, Math.max(0, maxLen - 1)).trimEnd() + '…';
}

/**
 * 原子认领交叉验证者：
 * - 非 independentSubSession 模式下严禁自审（verifierId === executorId -> self_verify_forbidden）
 * - 防止重复认领（已被其他持有方认领且未 force -> already_claimed）
 */
export function claimVerifier<T extends BoardConcurrencyFields & { updatedAt?: number }>(
  card: T,
  verifierId: string,
  opts?: {
    expectedRevision?: number;
    independentSubSession?: boolean;
    force?: boolean;
    now?: number;
    leaseDurationMs?: number;
  },
): VerifierClaimResult<T> {
  const cleanVerifier = normalizeOwner(verifierId);
  if (!cleanVerifier) return { ok: false, reason: 'invalid_owner' };

  const currentRevision = getCardRevision(card);
  if (opts?.expectedRevision !== undefined && opts.expectedRevision !== currentRevision) {
    return { ok: false, reason: 'revision_conflict', currentRevision };
  }

  const executorId = normalizeOwner(card.executorId);
  const independentSubSession = Boolean(opts?.independentSubSession);
  if (executorId && executorId === cleanVerifier && !independentSubSession) {
    return {
      ok: false,
      reason: 'self_verify_forbidden',
      executorId,
      verifierId: cleanVerifier,
    };
  }

  const currentOwner = getClaimedBy(card);
  if (currentOwner && currentOwner !== cleanVerifier && !opts?.force) {
    return { ok: false, reason: 'already_claimed', claimedBy: currentOwner };
  }

  const now = opts?.now ?? Date.now();
  const leaseExpiresAt =
    typeof opts?.leaseDurationMs === 'number' && opts.leaseDurationMs > 0
      ? now + opts.leaseDurationMs
      : card.leaseExpiresAt;
  const nextRevision = currentRevision + 1;

  return {
    ok: true,
    revision: nextRevision,
    verifierId: cleanVerifier,
    independentSubSession,
    card: {
      ...card,
      workRole: 'verifier',
      verifierId: cleanVerifier,
      independentSubSession,
      claimedBy: cleanVerifier,
      claimedAt: now,
      ...(leaseExpiresAt !== undefined ? { leaseExpiresAt } : {}),
      revision: nextRevision,
      updatedAt: now,
    },
  };
}

/**
 * 原子回收超时失联租约：
 * - 无认领或未设置/未超过 leaseExpiresAt 时直接返回 reclaimed: false
 * - 超时则清空 claimedBy/claimedAt/leaseExpiresAt，递增 revision，并返回结构化事件
 */
export function reclaimExpiredLease<
  T extends BoardConcurrencyFields & { id?: string; columnId?: string; updatedAt?: number },
>(
  card: T,
  now = Date.now(),
  opts?: { nextSubState?: BoardCardSubState },
): ReclaimLeaseResult<T> {
  const currentRevision = getCardRevision(card);
  const previousOwner = getClaimedBy(card);
  const expiredAt = card.leaseExpiresAt;
  if (!previousOwner || typeof expiredAt !== 'number' || !Number.isFinite(expiredAt) || now < expiredAt) {
    return { ok: true, reclaimed: false, card, revision: currentRevision };
  }

  const previousSubState = card.subState;
  const nextSubState: BoardCardSubState | undefined =
    opts?.nextSubState ??
    (previousSubState === 'executing' ? 'queued' : previousSubState);
  const nextRevision = currentRevision + 1;
  const nextCard: T = {
    ...card,
    claimedBy: null,
    claimedAt: null,
    leaseExpiresAt: undefined,
    ...(nextSubState !== undefined ? { subState: nextSubState } : {}),
    ...(previousSubState === 'executing' && card.columnId !== undefined
      ? { columnId: 'todo' }
      : {}),
    revision: nextRevision,
    updatedAt: now,
  };

  return {
    ok: true,
    reclaimed: true,
    revision: nextRevision,
    card: nextCard,
    event: {
      type: 'lease_reclaimed',
      ...(typeof card.id === 'string' ? { cardId: card.id } : {}),
      previousOwner,
      expiredAt,
      reclaimedAt: now,
      ...(previousSubState !== undefined ? { previousSubState } : {}),
      ...(nextSubState !== undefined ? { nextSubState } : {}),
    },
  };
}

export function buildBoardBrief<T extends BoardCardLike>(cards: readonly T[]): BoardBrief {
  const byColumn: Record<string, number> = Object.create(null);
  let claimed = 0;
  const briefCards: BoardBriefCard[] = cards.map((c) => {
    const col = c.columnId || 'todo';
    byColumn[col] = (byColumn[col] ?? 0) + 1;
    const owner = getClaimedBy(c);
    if (owner) claimed += 1;
    return {
      id: c.id,
      title: redactText(c.title),
      columnId: col,
      revision: getCardRevision(c),
      claimedBy: owner,
    };
  });
  return { total: cards.length, claimed, byColumn, cards: briefCards };
}

export function dispatchBoardAgentAction<T extends BoardCardLike>(
  cards: readonly T[],
  req: BoardAgentRequest,
):
  | { ok: true; brief: BoardBrief }
  | { ok: true; card: BoardBriefCard }
  | { ok: true; card: T; revision: number; claimedBy?: string | null }
  | { ok: false; reason: string; currentRevision?: number; claimedBy?: string } {
  if (!ALLOWED_BOARD_AGENT_ACTIONS.has(req.action as BoardAgentActionName)) {
    return { ok: false, reason: 'action_not_allowed' };
  }
  if (req.action === 'brief') {
    return { ok: true, brief: buildBoardBrief(cards) };
  }
  const target = cards.find((c) => c.id === req.id);
  if (!target) {
    return { ok: false, reason: 'card_not_found' };
  }
  if (req.action === 'show') {
    return {
      ok: true,
      card: {
        id: target.id,
        title: redactText(target.title),
        columnId: target.columnId,
        revision: getCardRevision(target),
        claimedBy: getClaimedBy(target),
      },
    };
  }
  if (req.action === 'claim') {
    return claimCard(target, req.owner || '', {
      expectedRevision: req.expectedRevision,
      force: req.force,
      now: req.now,
    });
  }
  if (req.action === 'unclaim') {
    return unclaimCard(target, req.owner || '', {
      expectedRevision: req.expectedRevision,
      force: req.force,
      now: req.now,
    });
  }
  // action === 'transition'
  if (typeof req.expectedRevision !== 'number') {
    return { ok: false, reason: 'expected_revision_required', currentRevision: getCardRevision(target) };
  }
  const nextCol = (req.columnId || '').trim();
  if (!nextCol) {
    return { ok: false, reason: 'invalid_column' };
  }
  const owner = normalizeOwner(req.owner);
  const currentOwner = getClaimedBy(target);
  if (currentOwner && currentOwner !== owner && !req.force) {
    return { ok: false, reason: 'already_claimed', claimedBy: currentOwner };
  }
  return applyCardWithRevision(target, req.expectedRevision, { columnId: nextCol } as Partial<T>, req.now);
}
