import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { createHash, randomUUID } from 'node:crypto';
export const VOICE_LIMIT = 4_000_000, PAUSE_PERCENT = 90, VOICE_PAUSE = (VOICE_LIMIT / 100) * PAUSE_PERCENT;
export const voiceLedger = () => path.join(process.env.LOCALAPPDATA || os.homedir(), 'LingxiVoiceBudget', 'v1');
const RECEIPT = /^[a-f0-9]{64}-(\d+)\.tokens$/, valid = (n: unknown): n is number => Number.isSafeInteger(n) && Number(n) >= 0;
let cache: { dir: string; mtimeNs: bigint; total: number } | undefined;
export const normalizeVoiceTokenLimit = (raw: unknown): number =>
  raw === 0 ? 0 : typeof raw === 'number' && Number.isFinite(raw) && raw >= 1 && raw <= Number.MAX_SAFE_INTEGER ? Math.floor(raw) : VOICE_LIMIT;
export const voicePauseAt = (limit: number): number => {
  const n = normalizeVoiceTokenLimit(limit);
  return n === 0 ? 0 : Math.max(1, Math.floor(n / 100) * PAUSE_PERCENT + Math.floor(((n % 100) * PAUSE_PERCENT) / 100));
};
export function voiceUsage(): number {
  const dir = voiceLedger();
  let st: fs.BigIntStats;
  try { st = fs.statSync(dir, { bigint: true }); } catch { fs.mkdirSync(dir, { recursive: true }); st = fs.statSync(dir, { bigint: true }); }
  if (cache && cache.dir === dir && cache.mtimeNs === st.mtimeNs && BigInt(Date.now()) * 1_000_000n - st.mtimeNs > 50_000_000n) return cache.total;
  let total = 0;
  for (const f of fs.readdirSync(dir)) {
    if (!f.endsWith('.tokens')) continue;
    const hit = RECEIPT.exec(f), v = hit ? Number(hit[1]) : NaN;
    if (!valid(v) || !Number.isSafeInteger(total + v)) throw Error('invalid receipt');
    total += v;
  }
  cache = { dir, mtimeNs: st.mtimeNs, total };
  return total;
}
export function resetVoiceUsage(): number {
  const dir = voiceLedger(); cache = undefined;
  if (!fs.existsSync(dir)) return 0;
  let removed = 0;
  for (const f of fs.readdirSync(dir)) if (f.endsWith('.tokens')) { fs.rmSync(path.join(dir, f), { force: true }); removed++; }
  return removed;
}
type Reply = { id?: string; status?: string; usage?: { total_tokens?: number; input_tokens?: number; output_tokens?: number } };
export class VoiceBudget {
  private interval?: ReturnType<typeof setInterval>; private session: string = randomUUID(); private paused = false; private seen = new Set<string>();
  constructor(private readonly pause: (message: string) => void, private readonly getLimit: () => number = () => VOICE_LIMIT) {}
  private limit() { try { return normalizeVoiceTokenLimit(this.getLimit()); } catch { return VOICE_LIMIT; } }
  private stop(message: string) { if (!this.paused) { this.paused = true; this.close(); this.pause(message); } return false; }
  check() {
    if (this.paused) return false;
    const lim = this.limit();
    if (lim === 0) return true;
    try {
      const n = voiceUsage();
      return n < voicePauseAt(lim) ? true : this.stop(`实时语音累计 ${n.toLocaleString('en-US')} / ${lim.toLocaleString('en-US')} tokens，已达到 ${PAUSE_PERCENT}% 预警线，通话已暂停。可在设置中调高上限、开启不设上限或重置已用量。`);
    } catch { return this.stop('暂时无法核对语音用量，通话已暂停。'); }
  }
  start() { this.close(); if (!this.check()) throw Error('语音额度已暂停'); this.interval = setInterval(() => this.check(), 400); this.interval.unref(); }
  close() { if (this.interval) clearInterval(this.interval); this.interval = undefined; }
  record(e: Record<string, unknown>) {
    if (e.type === 'session.created') { this.session = String((e.session as Reply)?.id || randomUUID()); this.seen.clear(); }
    if (e.type !== 'response.done') return !this.paused;
    const r = (e.response || {}) as Reply, u = r.usage, id = String(r.id || e.event_id || randomUUID());
    if (this.seen.has(id)) return !this.paused;
    const lim = this.limit(), n = valid(u?.total_tokens) ? u.total_tokens : valid(u?.input_tokens) && valid(u?.output_tokens) ? u.input_tokens + u.output_tokens : undefined;
    if (!valid(n)) return lim === 0 ? !this.paused : !u && (r.status === 'cancelled' || r.status === 'failed') ? this.check() : this.stop('本轮未返回有效用量，已暂停发送语音。');
    const dir = voiceLedger(), file = path.join(dir, createHash('sha256').update(this.session + '\n' + id).digest('hex') + '-' + n + '.tokens');
    try {
      fs.mkdirSync(dir, { recursive: true });
      fs.writeFileSync(file, '', { flag: 'wx' });
      cache = undefined;
    } catch (err) { if ((err as NodeJS.ErrnoException).code !== 'EEXIST' && lim !== 0) return this.stop('未能保存语音用量，通话已暂停。'); }
    this.seen.add(id);
    return this.check();
  }
}
