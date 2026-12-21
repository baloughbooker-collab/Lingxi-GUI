/**
 * T-35 工作台「运行状态」。
 *
 * 只做三件事：把主进程给的一次汇总摊开、按质量降级说明、记住「运行风险提示」开关。
 * 不轮询、不发请求、不碰任务与语音；读取时机由 Studio 统一管（打开、重新聚焦、进本页、手动刷新）。
 * 唯一的时间装置是一个一次性 setTimeout：到 sampledAt + 420001 就让眼前这份样本失效，不做常驻轮询。
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, RefreshCw } from 'lucide-react';
import type {
  RuntimeHealthCounts,
  RuntimeHealthQuality,
  RuntimeHealthReport,
} from '../../shared/types';
import './runtime-health.css';

/** 提示偏好单独存一个键，不跟其他界面状态混在一起。 */
const PREF_KEY = 'lingxi:runtime-health-hint';
const PREF_EVENT = 'lingxi:runtime-health-hint-change';
/** 与 health.cjs 的过期阈值同源：超过这个时长，眼前这份就不能再算新。 */
const STALE_MS = 420000;

const QUALITY_LABEL: Record<RuntimeHealthQuality | 'error', string> = {
  fresh: '未见风险',
  partial: '部分可见',
  stale: '样本过期',
  missing: '没有样本',
  unreadable: '样本损坏',
  oversize: '样本超限',
  clock: '时钟异常',
  error: '读取失败',
};

const COUNTS: { key: keyof RuntimeHealthCounts; label: string }[] = [
  { key: 'balance', label: '余额不足' },
  { key: 'limit', label: '限流' },
  { key: 'handoff', label: '交接' },
  { key: 'context', label: '上下文' },
  { key: 'permission', label: '权限' },
  { key: 'gateway', label: '网关' },
];

const COVERAGE: Record<string, string> = {
  dshDiagnostics: 'Harness 自检',
  magpieQuota: '额度窗口',
};

const UNOBSERVED: Record<string, string> = {
  voice: '语音',
  mainBrain: '主脑',
  ui: '界面',
  userAcceptance: '你的验收',
  jobCompletion: '任务完成',
};

const clock = (ms: number) =>
  new Date(ms).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });

const name = (map: Record<string, string>, key: string) => map[key] ?? key;

/** 新样本也可能带风险：先看计数与额度，再看质量。 */
export function needsAttention(report: RuntimeHealthReport | null, failed = false): boolean {
  if (failed) return true;
  if (!report) return false;
  if (!report.ok || report.quality !== 'fresh') return true;
  return (
    Object.values(report.counts).some((n) => n > 0) ||
    report.quota.near > 0 ||
    report.quota.exhausted > 0 ||
    report.quota.unknown > 0
  );
}

/** fresh 的措辞跟着风险走，不能一见到 fresh 就报平安。 */
const label = (quality: RuntimeHealthQuality | 'error', attention: boolean) =>
  quality === 'fresh' && attention ? '有异常待核实' : QUALITY_LABEL[quality];

function readPref(): boolean {
  try {
    return window.localStorage.getItem(PREF_KEY) !== 'off';
  } catch {
    return true;
  }
}

/** 「运行风险提示」开关：默认开，重开窗口沿用上次选择。 */
export function useRiskHint(): [boolean, (next: boolean) => void] {
  const [enabled, setEnabled] = useState(readPref);
  useEffect(() => {
    const sync = () => setEnabled(readPref());
    window.addEventListener('storage', sync);
    window.addEventListener(PREF_EVENT, sync);
    return () => {
      window.removeEventListener('storage', sync);
      window.removeEventListener(PREF_EVENT, sync);
    };
  }, []);
  const update = useCallback((next: boolean) => {
    try {
      window.localStorage.setItem(PREF_KEY, next ? 'on' : 'off');
    } catch {
      // 存不下也不影响本次使用
    }
    setEnabled(next);
    window.dispatchEvent(new Event(PREF_EVENT));
  }, []);
  return [enabled, update];
}

/** 只读一次；失败就把旧状态清掉，不留一个看起来新鲜的旧数字。 */
export function useRuntimeHealth() {
  const [report, setReport] = useState<RuntimeHealthReport | null>(null);
  const [busy, setBusy] = useState(false);
  const [failed, setFailed] = useState(false);
  /** 已经为哪个 sampledAt 强制重读过：同一样本只触发一次，避免 refresh 回同样本时原地打转。 */
  const forcedFor = useRef<number | null>(null);
  const refresh = useCallback(async () => {
    setBusy(true);
    try {
      const next = await window.lingxi!.getRuntimeHealth();
      setReport(next);
      setFailed(false);
    } catch {
      setReport(null);
      setFailed(true);
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => {
    void refresh();
    const onFocus = () => void refresh();
    window.addEventListener('focus', onFocus);
    return () => window.removeEventListener('focus', onFocus);
  }, [refresh]);
  // 到期处理只针对 fresh / partial：到期就重读一次，让主进程给出 stale，不再显新。
  // 已经过期的样本（stale/missing 等）不再排下一次，避免定时器自我循环。
  useEffect(() => {
    if (!report?.ok || !report.sampledAt) return;
    if (report.quality !== 'fresh' && report.quality !== 'partial') return;
    const force = () => {
      if (forcedFor.current === report.sampledAt) return;
      forcedFor.current = report.sampledAt;
      void refresh();
    };
    const left = report.sampledAt + STALE_MS + 1 - Date.now();
    if (left <= 0) {
      // 已经到期却还标着新鲜：不能就这么停在「未见风险」，立刻重读一次。
      force();
      return;
    }
    const timer = setTimeout(force, left);
    return () => clearTimeout(timer);
  }, [report, refresh]);
  return { report, busy, failed, refresh };
}

function sentence(report: RuntimeHealthReport | null, failed: boolean, attention: boolean): string {
  if (failed) return '这次没能读到运行状态，下面的信息已清空，稍后可以刷新再试。';
  if (!report) return '正在读取运行状态。';
  if (!report.ok) return '运行状态读取失败，下面的信息已清空。';
  switch (report.quality) {
    case 'fresh':
      return attention
        ? '样本是新的，但观测范围内仍有异常或额度风险，见下面各项。'
        : '观测范围内未见风险。没覆盖到的部分见下方说明。';
    case 'partial':
      return '部分数据暂时无法核实，以下只列出已知记录。';
    case 'stale':
      return '样本已过期，下面不再显示计数，请刷新或稍后再看。';
    case 'missing':
      return '没有找到运行状态样本，暂时无法判断。';
    case 'oversize':
      return '样本超过大小上限，已停止解析。';
    case 'clock':
      return '样本时间比本机还晚，时钟可能不一致，暂不采信。';
    default:
      return '样本读不出来，暂时无法判断。';
  }
}

interface Props {
  report: RuntimeHealthReport | null;
  busy: boolean;
  failed: boolean;
  onRefresh: () => void;
  hint: boolean;
  onHintChange: (next: boolean) => void;
}

export function RuntimeHealth({ report, busy, failed, onRefresh, hint, onHintChange }: Props) {
  const quality = failed || !report ? null : report.quality;
  const attention = needsAttention(report, failed);
  const showNumbers = !!report?.ok && (report.quality === 'fresh' || report.quality === 'partial');
  return (
    <section className={'rh' + (attention ? ' is-attention' : '')} aria-label="运行状态">
      <header className="rh-head">
        <h2>
          <Activity size={17} />
          运行状态
        </h2>
        <span className={'rh-pill' + (quality ? ' rh-' + quality : '')}>
          {failed ? '读取失败' : quality ? label(quality, attention) : '读取中…'}
        </span>
        <button className="rh-refresh" onClick={onRefresh} disabled={busy}>
          <RefreshCw size={14} className={busy ? 'is-spin' : undefined} />
          {busy ? '刷新中…' : '刷新'}
        </button>
        <label className="rh-toggle" title="只在导航上标出待核实的运行状态">
          <input type="checkbox" checked={hint} onChange={(e) => onHintChange(e.target.checked)} />
          运行风险提示
        </label>
      </header>
      <p className="rh-note">{sentence(report, failed, attention)}</p>
      {report && (
        <>
          <div className="rh-meta">
            <span>最近采样 {report.sampledAt ? clock(report.sampledAt) : '未知'}</span>
            <span>读取于 {clock(report.readAt)}</span>
          </div>
          <p className="rh-caption">近 90 分钟的诊断异常（次）</p>
          <div className="rh-counts">
            {COUNTS.map(({ key, label: text }) => (
              <div key={key} className={showNumbers && report.counts[key] > 0 ? 'is-hot' : undefined}>
                <b>{showNumbers ? report.counts[key] : '—'}</b>
                <span>{text}</span>
              </div>
            ))}
          </div>
          <div className="rh-quota">
            <span>
              额度窗口 已知 <b>{showNumbers ? report.quota.known : '—'}</b>
            </span>
            <span>
              未知 <b>{showNumbers ? report.quota.unknown : '—'}</b>
            </span>
            <span className={showNumbers && report.quota.near > 0 ? 'is-hot' : undefined}>
              接近上限 <b>{showNumbers ? report.quota.near : '—'}</b>
            </span>
            <span className={showNumbers && report.quota.exhausted > 0 ? 'is-hot' : undefined}>
              已耗尽 <b>{showNumbers ? report.quota.exhausted : '—'}</b>
            </span>
          </div>
          <div className="rh-scope">
            <div>
              <b>覆盖</b>
              {report.coverage.length
                ? report.coverage.map((c) => <span key={c}>{name(COVERAGE, c)}</span>)
                : <span>无</span>}
            </div>
            <div>
              <b>未覆盖</b>
              {report.unobserved.map((u) => <span key={u}>{name(UNOBSERVED, u)}</span>)}
            </div>
          </div>
          <p className="rh-foot">
            只统计执行环境的异常记录，无法据此判断某个任务是否完成。
          </p>
        </>
      )}
    </section>
  );
}
