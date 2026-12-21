import {decisionLabel} from '../../shared/disposition';
import {taskTitle,taskSummary} from './taskLabel';
import { Studio, Thumbnail } from './Studio';
import type { DeskItem } from '../../shared/types';
import { useSnapshot } from '../useSnapshot';
import React, { useEffect, useMemo, useRef, useState } from 'react';
import { TRELLO_MAX_CARDS, TRELLO_MAX_COLUMNS } from '../../shared/types';
import type {
  BoardAnalytics,
  BoardChecklistItem,
  BoardSnapshot,
  MorningDigest,
  TrelloAction,
  TrelloCard,
  TrelloColumn,
  TrelloPriority,
  TrelloSnapshot,
} from '../../shared/types';

const STATUS_LABELS: Record<string, string> = {
  backlog: '待办',
  in_progress: '进行中',
  blocked: '受阻',
  done: '已完成',
};

const PRIORITY_LABELS: Record<TrelloPriority, string> = { high: '高', normal: '中', low: '低', '': '' };

function subStateBadge(card: TrelloCard): { label: string; className: string } | null {
  switch (card.subState) {
    case 'queued':
      return { label: '排队中', className: 'bd-chip' };
    case 'executing':
      return { label: '执行中', className: 'bd-chip bd-running' };
    case 'pending_verify':
      return { label: '待验证', className: 'bd-chip bd-status-in_progress' };
    case 'verified':
      return { label: '已验证', className: 'studio-badge s-verified' };
    case 'rework':
      return { label: `返工中 r${card.verifyRound ?? 1}`, className: 'bd-chip bd-status-blocked' };
    case 'escalated':
      return { label: '已升级', className: 'studio-badge s-failed' };
    default:
      return null;
  }
}

function fmtAgo(ms: number, now: number): string {
  if (!ms) return '—';
  const min = Math.round((now - ms) / 60000);
  if (min < 1) return '刚刚';
  if (min < 60) return `${min} 分钟前`;
  const hours = Math.round(min / 60);
  if (hours < 24) return `${hours} 小时前`;
  return `${Math.round(hours / 24)} 天前`;
}

function fmtTokens(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(2)}M`;
  if (n >= 1000) return `${(n / 1000).toFixed(1)}k`;
  return String(n);
}

function shortDay(day: string): string {
  return day.slice(5);
}

function todayKey(now: number): string {
  const date = new Date(now);
  return [date.getFullYear(), date.getMonth() + 1, date.getDate()]
    .map((part) => String(part).padStart(2, '0'))
    .join('-');
}

const Analytics: React.FC<{ data: BoardAnalytics }> = ({ data }) => {
  const maxTrend = Math.max(1, ...data.completionTrend.map((item) => item.count));
  const maxLoad = Math.max(1, ...data.byWorkspace.map((item) => item.active + item.done));
  return (
    <section className="bd-analytics">
      <div className="bd-panel">
        <div className="bd-panel-title">DSH 任务分布</div>
        <div className="bd-kpis">
          <div className="bd-kpi">
            <span className="bd-kpi-value">{data.totals.in_progress}</span>
            <span className="bd-kpi-label">进行中</span>
          </div>
          <div className="bd-kpi">
            <span className="bd-kpi-value">{data.totals.blocked}</span>
            <span className="bd-kpi-label">受阻</span>
          </div>
          <div className="bd-kpi">
            <span className="bd-kpi-value">{data.totals.done}</span>
            <span className="bd-kpi-label">已完成</span>
          </div>
          <div className="bd-kpi">
            <span className="bd-kpi-value">{data.totals.backlog}</span>
            <span className="bd-kpi-label">待办</span>
          </div>
        </div>
        <div className="bd-panel-foot">
          异常待处理 {data.failures.count} 项（占当前看板 {Math.round(data.failures.rate * 100)}%）
        </div>
      </div>

      <div className="bd-panel">
        <div className="bd-panel-title">近 7 天完成</div>
        <div className="bd-bars">
          {data.completionTrend.map((item) => (
            <div className="bd-bar-col" key={item.day} title={`${item.day}：${item.count} 项`}>
              <div className="bd-bar-track">
                <div
                  className="bd-bar-fill"
                  style={{ height: `${Math.round((item.count / maxTrend) * 100)}%` }}
                />
              </div>
              <span className="bd-bar-value">{item.count}</span>
              <span className="bd-bar-label">{shortDay(item.day)}</span>
            </div>
          ))}
        </div>
        <div className="bd-panel-foot">
          中位周期 {data.cycleTimeHours.median}h · P90 {data.cycleTimeHours.p90}h（{data.cycleTimeHours.sample} 项）
        </div>
      </div>

      <div className="bd-panel">
        <div className="bd-panel-title">项目负载</div>
        <div className="bd-rows">
          {data.byWorkspace.map((item) => (
            <div className="bd-row" key={item.name}>
              <span className="bd-row-name" title={item.name}>
                {item.name}
              </span>
              <span className="bd-row-bar">
                <span
                  className="bd-row-fill"
                  style={{ width: `${Math.round(((item.active + item.done) / maxLoad) * 100)}%` }}
                />
              </span>
              <span className="bd-row-value">
                {item.active} / {item.done}
              </span>
            </div>
          ))}
        </div>
        <div className="bd-panel-foot">进行中 / 已完成</div>
      </div>
    </section>
  );
};

/**
 * 今日待办晨报条：从灵动岛搬来的「今日待办」在这里常驻。
 * 播报只在你点这一下才发声；「续做」只走两段式第一段（弹确认条 + 后台比对 Git），绝不直连派单。
 */
const MorningBar: React.FC<{ digest: MorningDigest | null; onResume: (cardId: string) => void }> = ({
  digest,
  onResume,
}) => {
  const total = digest?.total ?? 0;
  const first = digest?.items[0] ?? null;
  return (
    <section className="bd-panel bd-morning">
      <div className="bd-morning-head">
        <div className="bd-panel-title">
          今日待办 <span className="bd-morning-count">{total}</span> 项
        </div>
        <div className="bd-morning-actions">
          <button
            className="tb-primary-btn"
            title="只在点击这一下才发声，绝不自动播报"
            onClick={() => void window.lingxi?.speakMorningDigest()}
          >
            播报晨报
          </button>
          <button
            className="secondary-btn"
            disabled={!first}
            title="先弹确认条并比对 Git 变更，你二次确认后才真正派单"
            onClick={() => first && onResume(first.cardId)}
          >
            续做{first ? `：${first.title.slice(0, 8)}` : ''}
          </button>
        </div>
      </div>
      {digest && digest.items.length > 0 ? (
        <div className="bd-morning-list">
          {digest.items.slice(0, 3).map((item) => (
            <div className="bd-morning-item" key={item.cardId}>
              <span className="bd-morning-title" title={item.projectPath ?? item.title}>
                {item.title}
              </span>
              <span className="bd-morning-col">{item.columnTitle}</span>
            </div>
          ))}
        </div>
      ) : (
        <div className="bd-panel-foot">今天没有未完成待办，安心开工。</div>
      )}
    </section>
  );
};

/** Token 与上下文指标：和晨报条并排的紧凑指标块。 */
const TokenPanel: React.FC<{ data: BoardAnalytics | null }> = ({
  data,
}) => (
  <section className="bd-panel bd-tokens">
    <div className="bd-panel-title">当前看板 · 上下文</div>
    <div className="bd-kpis">
      <div className="bd-kpi">
        <span className="bd-kpi-value">{data ? fmtTokens(data.tokens.totalTokens) : '—'}</span>
        <span className="bd-kpi-label">看板样本用量</span>
      </div>
      <div className="bd-kpi">
        <span className="bd-kpi-value">{data ? fmtTokens(data.tokens.outputTokens) : '—'}</span>
        <span className="bd-kpi-label">输出</span>
      </div>
      <div className="bd-kpi">
        <span className="bd-kpi-value">{data ? `${Math.round(data.tokens.maxPressure * 100)}%` : '—'}</span>
        <span className="bd-kpi-label">最高压力</span>
      </div>
    </div>
    <div className="bd-panel-foot">
      {data ? `看板抽样 ${data.tokens.sessions} 个会话，最多 24 个。完整统计请打开「Token 用量」` : 'DSH 镜像还没同步过来'}
    </div>
  </section>
);

interface CardProps {
  task?:DeskItem;
  ownerLabel?: string;
  card: TrelloCard;
  now: number;
  dragging: boolean;
  dropBefore: boolean;
  onOpen: () => void;
  onDragStart: (event: React.DragEvent) => void;
  onDragEnd: () => void;
  onDragOver: (event: React.DragEvent) => void;
  onDrop: (event: React.DragEvent) => void;
}

const Card: React.FC<CardProps> = ({
  card,ownerLabel,task,
  now,
  dragging,
  dropBefore,
  onOpen,
  onDragStart,
  onDragEnd,
  onDragOver,
  onDrop,
}) => {
  const done = card.checklist.filter((item) => item.done).length;
  const overdue = Boolean(card.due && card.due < todayKey(now));
  return (
    <article
      data-review-id={card.id}
      className={`tb-card${dragging ? ' tb-dragging' : ''}${dropBefore ? ' tb-drop-before' : ''}`}
      draggable
      onDragStart={onDragStart}
      onDragEnd={onDragEnd}
      onDragOver={onDragOver}
      onDrop={onDrop}
      onClick={onOpen}
    >
      <div className="bd-card-top">
        {task && decisionLabel(task) ? <span className={'studio-badge '+(task.disposition==='accepted'?'s-verified':'s-failed')}><i/>{ownerLabel} · {decisionLabel(task)}</span> : card.dshStatus ? (
          <span className={`bd-chip bd-status-${card.dshStatus}`}>
            {ownerLabel ?? 'DSH'} {STATUS_LABELS[card.dshStatus] ?? card.dshStatus}
          </span>
        ) : card.dshRunning ? (
          <span className="bd-chip bd-running">运行中</span>
        ) : card.priority ? (
          <span className={`bd-chip tb-priority-${card.priority}`}>优先级 {PRIORITY_LABELS[card.priority]}</span>
        ) : null}
        {card.due && (
          <span className={`bd-chip${overdue ? ' tb-overdue' : ''}`}>
            {overdue ? '逾期 ' : '截止 '}
            {card.due}
          </span>
        )}
        {(() => {
          const badge = subStateBadge(card);
          return badge ? (
            <span
              className={badge.className}
              title={
                card.independentSubSession
                  ? '单路兜底：独立只读子会话验证'
                  : card.verifierId
                    ? `验证者：${card.verifierId}`
                    : card.executorId
                      ? `执行者：${card.executorId}`
                      : undefined
              }
            >
              {badge.label}
              {card.independentSubSession ? ' · 独立验证' : ''}
            </span>
          ) : null;
        })()}
        {((card.revision ?? 0) > 0 || card.claimedBy) && (
          <span
            className="bd-chip"
            title={card.claimedBy ? `当前认领持有方：${card.claimedBy}` : `乐观锁版本 r${card.revision ?? 0}`}
          >
            {`r${card.revision ?? 0}${card.claimedBy ? ` · 认领: ${card.claimedBy}` : ''}`}
          </span>
        )}
      </div>
      {task?.preview && <Thumbnail item={task} compact/>}
      <div className="bd-card-title" title={card.title}>{task && task.title===card.title ? taskTitle(task):card.title}</div>
      {(card.verifySummary || card.dshProgress || card.note) && (
        <div className="bd-card-note tb-clamp">{card.verifySummary || (task?.disposition||task?.state==='failed'&&task.preview ? taskSummary(task!) : card.dshProgress || card.note)}</div>
      )}
      <div className={'tb-card-foot'+(task?.preview?' has-preview':'')}>
        <span>
          {card.tags[0] ? `${card.tags[0]} · ` : ''}
          {card.checklist.length > 0 ? `☑ ${done}/${card.checklist.length} · ` : ''}
          {fmtAgo(card.dshActivityAt || card.updatedAt, now)}
        </span>
        {task?.preview && <button className="studio-open" onClick={event=>{
          event.stopPropagation();
          void window.lingxi?.deskAction({type:'preview',id:task.id}).then(r=>{if(!r.ok)window.dispatchEvent(new CustomEvent('studio-notice',{detail:r.message}))});
        }}>{task.state==='verified'?'看成品':'试用'}</button>}
        {card.runId && /^task-[a-f0-9-]{36}$/.test(card.runId) && <button className="lx-report-link" onClick={e=>{
          e.stopPropagation();void window.lingxi?.deskAction({type:'report',id:card.runId!});
        }}>看报告 ↗</button>}
      </div>
    </article>
  );
};

interface EditorProps {
  card: TrelloCard;
  onClose: () => void;
  onSave: (patch: {
    title: string;
    note: string;
    priority: TrelloPriority;
    due: string | null;
    tags: string[];
    checklist: BoardChecklistItem[];
  }) => void;
  onDelete: () => void;
}

const CardEditor: React.FC<EditorProps> = ({ card, onClose, onSave, onDelete }) => {
  const [title, setTitle] = useState(card.title);
  const [note, setNote] = useState(card.note);
  const [priority, setPriority] = useState<TrelloPriority>(card.priority);
  const [due, setDue] = useState(card.due ?? '');
  const [tags, setTags] = useState(card.tags.join('，'));
  const [checklist, setChecklist] = useState<BoardChecklistItem[]>(card.checklist);
  const [draft, setDraft] = useState('');

  const addCheck = () => {
    const text = draft.trim();
    if (!text) return;
    setChecklist((items) => [
      ...items,
      { id: `chk_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 6)}`, text, done: false },
    ]);
    setDraft('');
  };

  return (
    <div className="tb-modal-backdrop" onClick={onClose}>
      <div className="tb-modal" onClick={(event) => event.stopPropagation()}>
        <div className="tb-modal-head">
          <span>编辑卡片</span>
          <button className="tb-icon-btn" onClick={onClose} title="关闭">
            ×
          </button>
        </div>
        <label className="tb-field">
          <span>标题</span>
          <input value={title} onChange={(event) => setTitle(event.target.value)} maxLength={120} />
        </label>
        <label className="tb-field">
          <span>备注</span>
          <textarea
            value={note}
            rows={4}
            maxLength={2000}
            onChange={(event) => setNote(event.target.value)}
          />
        </label>
        <div className="tb-field-row">
          <label className="tb-field">
            <span>优先级</span>
            <select
              value={priority}
              onChange={(event) => setPriority(event.target.value as TrelloPriority)}
            >
              <option value="">无</option>
              <option value="high">高</option>
              <option value="normal">中</option>
              <option value="low">低</option>
            </select>
          </label>
          <label className="tb-field">
            <span>截止日期</span>
            <input type="date" value={due} onChange={(event) => setDue(event.target.value)} />
          </label>
          <label className="tb-field">
            <span>标签（逗号分隔）</span>
            <input value={tags} onChange={(event) => setTags(event.target.value)} />
          </label>
        </div>
        <div className="tb-field">
          <span>清单</span>
          <div className="tb-checklist">
            {checklist.map((item) => (
              <div className="tb-check-row" key={item.id}>
                <input
                  type="checkbox"
                  checked={item.done}
                  onChange={(event) =>
                    setChecklist((items) =>
                      items.map((entry) =>
                        entry.id === item.id ? { ...entry, done: event.target.checked } : entry,
                      ),
                    )
                  }
                />
                <span className={item.done ? 'tb-check-done' : ''}>{item.text}</span>
                <button
                  className="tb-icon-btn"
                  onClick={() => setChecklist((items) => items.filter((entry) => entry.id !== item.id))}
                  title="删除这一项"
                >
                  ×
                </button>
              </div>
            ))}
            <div className="tb-check-add">
              <input
                value={draft}
                placeholder="加一条清单项，回车确认"
                onChange={(event) => setDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') {
                    event.preventDefault();
                    addCheck();
                  }
                }}
              />
              <button className="secondary-btn" onClick={addCheck}>
                添加
              </button>
            </div>
          </div>
        </div>
        <div className="tb-modal-foot">
          <button className="tb-danger-btn" onClick={onDelete}>
            删除卡片
          </button>
          <div className="tb-modal-actions">
            <button className="secondary-btn" onClick={onClose}>
              取消
            </button>
            <button
              className="tb-primary-btn"
              onClick={() =>
                onSave({
                  title: title.trim() || card.title,
                  note,
                  priority,
                  due: due || null,
                  tags: tags
                    .split(/[,，]/)
                    .map((tag) => tag.trim())
                    .filter(Boolean),
                  checklist,
                })
              }
            >
              保存
            </button>
          </div>
        </div>
      </div>
    </div>
  );
};

export const Board: React.FC = () => {
  const [snapshot] = useSnapshot();
  const [trello, setTrello] = useState<TrelloSnapshot | null>(null);
  const [mirror, setMirror] = useState<BoardSnapshot | null>(null);
  const [showAnalytics, setShowAnalytics] = useState(false);
  const [editing, setEditing] = useState<TrelloCard | null>(null);
  const [drag, setDrag] = useState<{ kind: 'card' | 'column'; id: string } | null>(null);
  const [hint, setHint] = useState<{ columnId: string; index: number } | null>(null);
  const [columnHint, setColumnHint] = useState<number | null>(null);
  const [addingCard, setAddingCard] = useState<string | null>(null);
  const [cardDraft, setCardDraft] = useState('');
  const [addingColumn, setAddingColumn] = useState(false);
  const [columnDraft, setColumnDraft] = useState('');
  const [renaming, setRenaming] = useState<string | null>(null);
  const [armed, setArmed] = useState<{ id: string; revision: number } | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [renameDraft, setRenameDraft] = useState('');
  const [digest, setDigest] = useState<MorningDigest | null>(null);
  const revision = useRef(0);
  const columnsRef = useRef<HTMLDivElement | null>(null);
  const [reviewTarget, setReviewTarget] = useState<{ id: string } | null>(null);
  useEffect(() => {
    if (!reviewTarget || editing) return;
    const node = columnsRef.current?.querySelector<HTMLElement>('[data-review-id="' + CSS.escape(reviewTarget.id) + '"]');
    if (node) {
      node.scrollIntoView({ block: 'nearest', inline: 'nearest' });
      node.animate([{ outline: '2px solid #85c6ff', outlineOffset: '-2px' },
        { outline: '2px solid transparent', outlineOffset: '-2px' }], 3200);
    }
    setReviewTarget(null);
  }, [reviewTarget, editing]);
  const hintRef = useRef<{ columnId: string; index: number } | null>(null);

  const apply = (next: TrelloSnapshot | null) => {
    if (!next) return;
    if (next.reviewCardId) setReviewTarget({ id: next.reviewCardId });
    if (next.revision < revision.current) return;
    revision.current = next.revision;
    setTrello(next);
  };

  useEffect(() => {
    if (!window.lingxi) return;
    void window.lingxi.getTrello().then(apply);
    void window.lingxi.getBoard().then((snap) => snap && setMirror(snap));
    void window.lingxi.getMorningDigest?.().then((d) => d && setDigest(d));
    const offTrello = window.lingxi.onTrello(apply);
    const offBoard = window.lingxi.onBoard(setMirror);
    const offSnapshot = window.lingxi.onSnapshot((snap) => {
      setDigest(snap.morningDigest ?? null);
    });
    return () => {
      offTrello();
      offBoard();
      offSnapshot();
    };
  }, []);

  /** 续做只走两段式第一段：聚焦灵动岛弹确认条 + 后台比对 Git，确认前绝不派单。 */
  const requestResume = (cardId: string) => {
    if (!cardId) return;
    setNotice('已请求续做：请到灵动岛的确认条里二次确认，确认后才派单');
    void window.lingxi?.requestResume(cardId);
  };

  useEffect(() => {
    if (!addingColumn) return;
    const node = columnsRef.current;
    if (node) node.scrollTo({ left: node.scrollWidth, behavior: 'smooth' });
  }, [addingColumn]);

  // 看板一变（同步、恢复、别处改动），指着旧列的输入框和拖拽落点都要作废
  useEffect(() => {
    const ids = new Set((trello?.columns ?? []).map((column) => column.id));
    setAddingCard((current) => (current && !ids.has(current) ? null : current));
    setRenaming((current) => (current && !ids.has(current) ? null : current));
    if (hintRef.current && !ids.has(hintRef.current.columnId)) setDropHint(null);
  }, [trello]);

  const dispatch = async (action: TrelloAction) => {
    setNotice(null);
    try {
      const next = await window.lingxi?.trelloDispatch(action);
      if (!next) {
        setNotice('看板还没准备好，这次改动没有生效');
        return;
      }
      if (!next.ok) setNotice(next.error ?? '看板改动失败');
      apply(next);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : String(error));
    }
  };

  useEffect(() => {
    if (!notice) return;
    const timer = window.setTimeout(() => setNotice(null), 8000);
    return () => window.clearTimeout(timer);
  }, [notice]);

  const setDropHint = (next: { columnId: string; index: number } | null) => {
    hintRef.current = next;
    setHint(next);
  };

  const cardsByColumn = useMemo(() => {
    const map = new Map<string, TrelloCard[]>();
    for (const column of trello?.columns ?? []) map.set(column.id, []);
    for (const card of trello?.cards ?? []) {
      const list = map.get(card.columnId);
      if (list) list.push(card);
    }
    return map;
  }, [trello]);

  const now = Date.now();
  // 看板只要变过（同步、恢复、别处改动），上一次的「确认删除」就作废，避免误删刚补回来的列
  const armedId = armed && trello && armed.revision === trello.revision ? armed.id : null;
  const columnLimitReached = (trello?.columns.length ?? 0) >= TRELLO_MAX_COLUMNS;
  const cardLimitReached = (trello?.cards.length ?? 0) >= TRELLO_MAX_CARDS;

  const handleDrop = (columnId: string, fallbackIndex: number) => {
    if (!drag) return;
    if (drag.kind === 'column') {
      const index = trello?.columns.findIndex((column) => column.id === columnId) ?? -1;
      if (index >= 0) void dispatch({ type: 'move-column', id: drag.id, index });
    } else {
      const target = hintRef.current;
      void dispatch({
        type: 'move-card',
        id: drag.id,
        columnId: target?.columnId ?? columnId,
        index: target?.index ?? fallbackIndex,
      });
    }
    setDrag(null);
    setDropHint(null);
    setColumnHint(null);
  };

  const commitCard = (columnId: string) => {
    const title = cardDraft.trim();
    if (title) void dispatch({ type: 'add-card', columnId, title });
    setCardDraft('');
    setAddingCard(null);
  };

  const commitColumn = () => {
    const title = columnDraft.trim();
    if (title) void dispatch({ type: 'add-column', title });
    setColumnDraft('');
    setAddingColumn(false);
  };

  const commitRename = (column: TrelloColumn) => {
    const title = renameDraft.trim();
    if (title && title !== column.title) void dispatch({ type: 'rename-column', id: column.id, title });
    setRenaming(null);
  };

  return (
    <Studio snapshot={snapshot} trello={trello} mirror={mirror} analytics={<>
      <div className="bd-top-duo">
        <MorningBar digest={digest} onResume={requestResume} />
        <TokenPanel data={mirror?.analytics ?? null} />
      </div>
      {mirror?.analytics && <Analytics data={mirror.analytics}/>}
      {mirror && !mirror.ok && <div className="bd-error">{mirror.error}</div>}
    </>}>
      <header className="bd-header">
        <div className="bd-actions">
          <label className="tb-toggle" title="DSH 有新任务时自动建卡">
            <input
              type="checkbox"
              checked={trello?.autoSync ?? true}
              onChange={(event) =>
                void dispatch({ type: 'set-auto-sync', enabled: event.target.checked })
              }
            />
            自动同步
          </label>
          <button
            className="float-chip"
            title="把被删掉的 待办/进行中/待验收/已完成 补回来，并把默认列里的 DSH 卡片按最新 DSH 状态归位；自定义列和里面的卡片不动"
            onClick={() => void dispatch({ type: 'restore-columns' })}
          >
            恢复默认列
          </button>
          <button
            className="float-chip"
            disabled={columnLimitReached}
            title={columnLimitReached ? `最多 ${TRELLO_MAX_COLUMNS} 列` : '新建一列'}
            onClick={() => setAddingColumn(true)}
          >
            + 新建列
          </button>
          <button
            className={`float-chip${showAnalytics ? ' lit' : ''}`}
            onClick={() => setShowAnalytics((v) => !v)}
          >
            {showAnalytics ? '收起分析' : 'DSH 分析'}
          </button>
          <button className="float-chip" onClick={() => window.lingxi?.focusDsh()}>
            切到 DSH
          </button>
          <button className="primary-btn" onClick={() => void dispatch({ type: 'sync-dsh' })}>
            同步 DSH
          </button>
        </div>
      </header>

      {notice && <div className="bd-error">{notice}</div>}

      {showAnalytics && mirror?.analytics && <Analytics data={mirror.analytics} />}

      <div className="tb-columns" ref={columnsRef}>
        {(trello?.columns ?? []).map((column, columnIndex) => {
          const cards = cardsByColumn.get(column.id) ?? [];
          return (
            <section
              className={`tb-col${columnHint === columnIndex ? ' tb-col-target' : ''}`}
              key={column.id}
              onDragOver={(event) => {
                if (!drag) return;
                event.preventDefault();
                if (drag.kind === 'column') {
                  setColumnHint(columnIndex);
                  return;
                }
                setDropHint({ columnId: column.id, index: cards.length });
              }}
              onDrop={(event) => {
                event.preventDefault();
                handleDrop(column.id, cards.length);
              }}
            >
              <header
                className="tb-col-head"
                draggable={renaming !== column.id}
                onDragStart={(event) => {
                  event.dataTransfer.effectAllowed = 'move';
                  event.dataTransfer.setData('text/plain', column.id);
                  setDrag({ kind: 'column', id: column.id });
                }}
                onDragEnd={() => {
                  setDrag(null);
                  setColumnHint(null);
                }}
              >
                {renaming === column.id ? (
                  <input
                    className="tb-inline-input"
                    value={renameDraft}
                    autoFocus
                    maxLength={24}
                    onChange={(event) => setRenameDraft(event.target.value)}
                    onBlur={() => commitRename(column)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter') commitRename(column);
                      if (event.key === 'Escape') setRenaming(null);
                    }}
                  />
                ) : (
                  <span
                    className="tb-col-title"
                    title="双击改名，按住可拖动整列"
                    onDoubleClick={() => {
                      setRenaming(column.id);
                      setRenameDraft(column.title);
                    }}
                  >
                    {column.title}
                  </span>
                )}
                <span className="bd-col-count">{cards.length}</span>
                <button
                  className={`tb-icon-btn${armedId === column.id ? ' tb-armed' : ''}`}
                  disabled={(trello?.columns.length ?? 0) <= 1}
                  title={
                    (trello?.columns.length ?? 0) <= 1
                      ? '至少留一列'
                      : armedId === column.id
                        ? '再点一次确认删除（卡片会挪到第一列）'
                        : '删除这一列（卡片会挪到第一列）'
                  }
                  onClick={() => {
                    if (armedId === column.id) {
                      setArmed(null);
                      void dispatch({ type: 'remove-column', id: column.id });
                    } else {
                      setArmed({ id: column.id, revision: trello?.revision ?? 0 });
                    }
                  }}
                >
                  {armedId === column.id ? '确认' : '×'}
                </button>
              </header>

              <div className="tb-col-body">
                {cards.map((card, index) => (
                  <Card
                    task={snapshot.desk?.items.find(r=>r.id===card.runId)}
                    ownerLabel={card.runId ? ({codex:'Codex',agy:'反重力'} as Record<string,string>)[snapshot.desk?.items.find(r=>r.id===card.runId)?.leader??''] : undefined}
                    key={card.id}
                    card={card}
                    now={now}
                    dragging={drag?.kind === 'card' && drag.id === card.id}
                    dropBefore={
                      drag?.kind === 'card' &&
                      hint?.columnId === column.id &&
                      hint.index === index &&
                      drag.id !== card.id
                    }
                    onOpen={() => {
                      window.lingxi?.selectReviewCard?.(card.id);
                      setEditing(card);
                    }}
                    onDragStart={(event) => {
                      event.dataTransfer.effectAllowed = 'move';
                      event.dataTransfer.setData('text/plain', card.id);
                      setDrag({ kind: 'card', id: card.id });
                    }}
                    onDragEnd={() => {
                      setDrag(null);
                      setDropHint(null);
                    }}
                    onDragOver={(event) => {
                      if (!drag || drag.kind !== 'card') return;
                      event.preventDefault();
                      event.stopPropagation();
                      const rect = event.currentTarget.getBoundingClientRect();
                      const after = event.clientY > rect.top + rect.height / 2;
                      setDropHint({ columnId: column.id, index: after ? index + 1 : index });
                    }}
                    onDrop={(event) => {
                      event.preventDefault();
                      event.stopPropagation();
                      handleDrop(column.id, cards.length);
                    }}
                  />
                ))}
                {cards.length === 0 && <div className="bd-empty">拖卡片到这里</div>}
              </div>

              {addingCard === column.id ? (
                <div className="tb-add-box">
                  <textarea
                    className="tb-add-input"
                    value={cardDraft}
                    autoFocus
                    rows={2}
                    maxLength={120}
                    placeholder="卡片标题，回车创建"
                    onChange={(event) => setCardDraft(event.target.value)}
                    onKeyDown={(event) => {
                      if (event.key === 'Enter' && !event.shiftKey) {
                        event.preventDefault();
                        commitCard(column.id);
                      }
                      if (event.key === 'Escape') setAddingCard(null);
                    }}
                  />
                  <div className="tb-add-actions">
                    <button className="tb-primary-btn" onClick={() => commitCard(column.id)}>
                      添加
                    </button>
                    <button className="secondary-btn" onClick={() => setAddingCard(null)}>
                      取消
                    </button>
                  </div>
                </div>
              ) : (
                <button
                  className="tb-add-btn"
                  disabled={cardLimitReached}
                  title={cardLimitReached ? `最多 ${TRELLO_MAX_CARDS} 张卡片` : undefined}
                  onClick={() => setAddingCard(column.id)}
                >
                  + 添加卡片
                </button>
              )}
            </section>
          );
        })}

        {addingColumn && (
          <section className="tb-col tb-col-new">
            <div className="tb-add-box">
              <input
                className="tb-inline-input"
                value={columnDraft}
                autoFocus
                maxLength={24}
                placeholder="列名，回车创建"
                onChange={(event) => setColumnDraft(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Enter') commitColumn();
                  if (event.key === 'Escape') setAddingColumn(false);
                }}
              />
              <div className="tb-add-actions">
                <button className="tb-primary-btn" onClick={commitColumn}>
                  添加
                </button>
                <button className="secondary-btn" onClick={() => setAddingColumn(false)}>
                  取消
                </button>
              </div>
            </div>
          </section>
        )}
      </div>

      {editing && (
        <CardEditor
          card={editing}
          onClose={() => setEditing(null)}
          onSave={(patch) => {
            void dispatch({ type: 'update-card', id: editing.id, patch });
            setEditing(null);
          }}
          onDelete={() => {
            void dispatch({ type: 'remove-card', id: editing.id });
            setEditing(null);
          }}
        />
      )}
    </Studio>
  );
};
