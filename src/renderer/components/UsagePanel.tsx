import React, { useCallback, useEffect, useState } from 'react';
import {
  RefreshCw,
  ArrowDownLeft,
  ArrowUpRight,
  Database,
  Layers3,
  ChartNoAxesCombined,
  ChevronDown,
} from 'lucide-react';
import type { UsageReport, UsageRow } from '../../shared/types';

export const compactTokens = (n: number) =>
  n >= 1e9
    ? (n / 1e9).toFixed(2) + ' B'
    : n >= 1e6
      ? (n / 1e6).toFixed(2) + ' M'
      : n >= 1e4
        ? (n / 1e3).toFixed(1) + ' K'
        : n.toLocaleString('en-US');
const exact = (n: number) => n.toLocaleString('en-US');
const sum = (r: UsageRow) => r.input + r.read + r.write + r.output;
const total = (rows: UsageRow[]) => rows.reduce((a, r) => a + sum(r), 0);
const dayAt = (offset: number) => {
  const d = new Date();
  d.setDate(d.getDate() + offset);
  return [d.getFullYear(), String(d.getMonth() + 1).padStart(2, '0'), String(d.getDate()).padStart(2, '0')].join('-');
};
const pct = (part: number, all: number) => (all ? ((100 * part) / all).toFixed(1) + '%' : '—');
export function useUsage(active: boolean) {
  const [report, setReport] = useState<UsageReport>();
  const [busy, setBusy] = useState(true);
  const [error, setError] = useState(false);
  const refresh = useCallback(async () => {
    setBusy(true);
    try {
      const result = await window.lingxi!.getUsage();
      setReport(result);
      setError(false);
    } catch {
      setError(true);
    } finally {
      setBusy(false);
    }
  }, []);
  useEffect(() => {
    void refresh();
    if (active) {
      const t = setInterval(() => void refresh(), 60000);
      return () => clearInterval(t);
    }
  }, [active, refresh]);
  return { busy, error, refresh, report, today: total(report?.rows.filter((r) => r.day === dayAt(0)) ?? []) };
}
const periods = ['今天', '近 7 天', '本月', '全部'];
export function UsagePanel({ usage }: { usage: ReturnType<typeof useUsage> }) {
  const { report, busy, error, refresh } = usage;
  const [period, setPeriod] = useState(1);
  const [project, setProject] = useState('');
  const [task, setTask] = useState('');
  const [session, setSession] = useState('');
  const [selected, setSelected] = useState('');
  const [limit, setLimit] = useState(6);
  const [tab, setTab] = useState(0);
  if (!report || report.sourceMissing || !report.rows.length)
    return (
      <section className="studio-empty">
        <ChartNoAxesCombined size={32} />
        <h2>{busy ? '正在读取本机 DSH 用量' : error ? '用量暂时不可用' : '还没有可统计的 DSH 记录'}</h2>
        <p>{busy ? '首次汇总可能需要几十秒，可以先去看板处理任务。' : '请检查本机 DSH 会话记录，也可以稍后刷新。'}</p>
        <button className="studio-secondary" disabled={busy} onClick={refresh}>
          重新读取
        </button>
      </section>
    );
  const days = Array.from({ length: period === 2 ? new Date().getDate() : 7 }, (_, i) => i).map((_, i, all) =>
    dayAt(i - all.length + 1),
  );
  const all = report.rows.filter(
    (r) => (!project || r.project === project) && (!task || r.taskKey === task) && (!session || r.session === session),
  );
  const range =
    period === 3 ? all : all.filter((r) => r.day >= (period === 0 ? dayAt(0) : days[0]) && r.day <= dayAt(0));
  const rows = selected ? range.filter((r) => r.day.startsWith(selected)) : range;
  const amount = total(rows);
  const groups = new Map<
    string,
    {
      label: string;
      value: number;
      last: string;
      project: string;
      taskKey: string;
      requests: number;
      sids: Set<string>;
    }
  >();
  for (const r of rows) {
    const label = tab === 0 ? r.project : tab === 1 ? r.task : '会话 ' + r.session.slice(0, 7);
    const id = tab === 0 ? r.project : tab === 1 ? JSON.stringify([r.project, r.taskKey]) : r.session;
    const item = groups.get(id) ?? {
      label,
      value: 0,
      last: '',
      project: r.project,
      taskKey: r.taskKey,
      requests: 0,
      sids: new Set<string>(),
    };
    item.value += sum(r);
    item.sids.add(r.session);
    item.requests += r.requests;
    if (r.day > item.last) item.last = r.day;
    groups.set(id, item);
  }
  const sorted = [...groups].sort((a, b) => b[1].value - a[1].value);
  const timeline =
    period === 3
      ? [...new Set(range.map((r) => r.day.slice(0, 7)))].filter(Boolean).sort()
      : period === 0
        ? [dayAt(0)]
        : days;
  const bars = timeline.map((day) => ({ day, n: total(range.filter((r) => r.day.startsWith(day))) }));
  const max = Math.max(1, ...bars.map((b) => b.n));
  const count = (k: keyof Pick<UsageRow, 'input' | 'output' | 'read' | 'write' | 'compression'>) =>
    rows.reduce((s, r) => s + r[k], 0);
  const input = count('input'),
    read = count('read'),
    output = count('output'),
    write = count('write');
  const segments = [
    { name: '未缓存输入', n: input, Icon: ArrowDownLeft, color: '#18755f' },
    { name: '输出', n: output, Icon: ArrowUpRight, color: '#5f82ad' },
    { name: '缓存读取', n: read, Icon: Database, color: '#8cc9b3' },
    { name: '缓存写入', n: write, Icon: Layers3, color: '#d1a867' },
  ];
  const reset = () => {
    setLimit(6);
    setSelected('');
  };
  return (
    <section className="studio-feed usage-page">
      <div className="usage-top">
        <span className="usage-source">DeepSeek Harness</span>
        <label>
          <select
            value={project}
            onChange={(e) => {
              setProject(e.target.value);
              setTask('');
              setSession('');
              reset();
            }}
            aria-label="按项目筛选"
          >
            <option value="">所有项目</option>
            {[...new Set(report.rows.map((r) => r.project))].sort().map((s) => (
              <option key={s} value={s}>
                {s}
              </option>
            ))}
          </select>
          <ChevronDown size={14} />
        </label>
        <div className="usage-tabs">
          {periods.map((p, i) => (
            <button
              aria-pressed={i === period}
              key={p}
              onClick={() => {
                setPeriod(i);
                reset();
              }}
            >
              {p}
            </button>
          ))}
        </div>
        <button
          className="usage-refresh"
          aria-label="刷新用量"
          disabled={busy}
          title="刷新用量"
          onClick={() => void refresh()}
        >
          <RefreshCw size={16} />
        </button>
      </div>
      {(task || session) && (
        <div className="usage-scope">
          <span>
            {task ? report.rows.find((r) => r.taskKey === task && r.project === project)?.task : ''}{' '}
            {session ? '会话 ' + session.slice(0, 7) : ''}
          </span>
          <button
            className="studio-secondary"
            onClick={() => {
              setTask('');
              setSession('');
              setTab(1);
              setLimit(6);
            }}
          >
            清除明细筛选
          </button>
        </div>
      )}
      {error && <p role="alert">刷新失败，目前显示上次的结果。</p>}
      <div className="usage-highlight">
        <div>
          <span>{selected || periods[period]}用量 · Tokens</span>
          <b>{rows.length ? exact(amount) : '—'}</b>
        </div>
        <div>
          <span>有消耗的会话</span>
          <b>{new Set(rows.map((r) => r.session)).size}</b>
        </div>
        <div>
          <span title="缓存读取占输入总量的比例">输入缓存命中率</span>
          <b>{pct(read, input + read + write)}</b>
        </div>
        <div>
          <span>上下文压缩用量</span>
          <b title={exact(count('compression'))}>{compactTokens(count('compression'))}</b>
        </div>
      </div>
      <div className="usage-viz">
        <article>
          <header>
            消耗趋势{' '}
            <small>{selected ? '再点一次取消筛选' : period === 3 ? '点击柱形查看当月' : '点击柱形查看当日'}</small>
          </header>
          <div className={'usage-bars' + (bars.length > 10 ? ' dense' : '')}>
            {bars.map(({ day, n }, i) => (
              <button
                key={day}
                aria-pressed={selected === day}
                onClick={() => {
                  setSelected(day === selected ? '' : day);
                  setLimit(6);
                }}
                title={day + ' · ' + exact(n) + ' tokens'}
              >
                <span style={{ height: Math.max(n ? 2 : 0, (n / max) * 96) + 'px' }}>
                  <em>{compactTokens(n)}</em>
                </span>
                <small>{bars.length < 11 || i % 5 === 0 ? day.slice(5).replace('-', '/') : ''}</small>
              </button>
            ))}
          </div>
        </article>
        <article>
          <header>用量构成</header>
          <div className="usage-stack">
            {segments.map((s) => (
              <i key={s.name} style={{ width: pct(s.n, amount), background: s.color }} />
            ))}
          </div>
          {segments.map((s) => (
            <div className="usage-pair" key={s.name}>
              <s.Icon size={15} color={s.color} />
              {s.name}
              <strong title={exact(s.n)}>{compactTokens(s.n)}</strong>
              <span>{pct(s.n, amount)}</span>
            </div>
          ))}
        </article>
      </div>
      <div className="studio-section">
        用量明细
        <div className="studio-filters">
          {['项目', '任务', '会话'].map((t, i) => (
            <button
              key={t}
              aria-pressed={tab === i}
              onClick={() => {
                setTab(i);
                setLimit(6);
                setTask('');
                setSession('');
              }}
            >
              {t}
            </button>
          ))}
        </div>
      </div>
      <div className="studio-list usage-table">
        <div className="usage-rank label">
          <span>{['项目', '任务', '会话'][tab]}</span>
          <span>占比</span>
          <span>会话数</span>
          <span>最后使用</span>
          <span>Tokens</span>
        </div>
        {sorted.slice(0, limit).map(([id, r]) => (
          <div className="usage-rank" key={id}>
            <button
              title={r.label + ' · ' + r.project}
              onClick={() => {
                setProject(r.project);
                setLimit(6);
                if (tab === 1) setTask(r.taskKey);
                if (tab === 2) setSession(id);
                setTab(tab === 0 ? 1 : 2);
              }}
            >
              {r.label}
            </button>
            <div>
              <i>
                <b style={{ width: pct(r.value, amount) }} />
              </i>
              {pct(r.value, amount)}
            </div>
            <span>{r.sids.size}</span>
            <span>{r.last || '日期未知'}</span>
            <strong>{exact(r.value)}</strong>
          </div>
        ))}
        {!rows.length && <p className="studio-none">这个时段没有可统计的记录</p>}
      </div>
      {sorted.length > limit && (
        <button className="studio-secondary" onClick={() => setLimit((n) => n + 12)}>
          更多明细
        </button>
      )}
      <details className="usage-note">
        <summary>
          本地会话 {report.scanned} 份　·　{new Date(report.generatedAt).toLocaleTimeString('zh-CN')} 更新　·　统计说明
        </summary>
        <p>
          按本机时间统计 DSH 助手回复及上下文压缩事件，压缩已计入总数。Token 量不等同于费用。缓存命中率按输入 Token
          计算。跨项目共享会话只统计一次，不能定位到任务的用量单列。
        </p>
        <p>
          可对照缓存的会话有 {report.compared} 份，其中 {report.drift}{' '}
          份助手回复用量有差异，优先按原始记录计算。只有累计缓存的 {report.estimates} 份仅计入全部。无法读取{' '}
          {report.missing} 份。已删除且无记录的会话无法还原。
        </p>
      </details>
    </section>
  );
}
