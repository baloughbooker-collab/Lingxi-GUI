import { decisionLabel, retired, needsDecision } from '../../shared/disposition';
import React, { useEffect, useRef, useState } from 'react';
import {
  LayoutGrid,
  Columns3,
  Images,
  ChartNoAxesCombined,
  NotebookPen,
  BookOpen,
  Plus,
  ArrowUpRight,
  FileText,
  BellOff,
  Bell,
  Search,
  X,
  CircleDashed,
  Folder,
  CircleAlert,
  ImageOff,
  ArrowRight,
  AudioLines,
  ChevronRight,
  FolderOpen,
} from 'lucide-react';
import type { DeskItem, DeskAction, LingxiSnapshot, TrelloSnapshot, BoardSnapshot } from '../../shared/types';
import { BrandIcon } from './Pearl';
import { UsagePanel, useUsage, compactTokens } from './UsagePanel';
import { taskTitle as title, taskSummary as summary } from './taskLabel';
import { Detail } from './DeskCard';
import { MemoryLibrary } from './MemoryLibrary';
import { RuntimeHealth, needsAttention, useRiskHint, useRuntimeHealth } from './RuntimeHealth';

const send = (a: DeskAction) => window.lingxi!.deskAction(a);
const labels = {
  draft: '待选主脑',
  queued: '排队中',
  starting: '等回执',
  running: '有回报',
  stale: '待核实',
  approval: '待确认',
  interrupted: '已中断',
  failed: '未通过',
  cancelled: '已取消',
  verified: '待你验收',
};
const state = (r: DeskItem) => decisionLabel(r) || labels[r.state];
const owner = (r: DeskItem) => (r.leader === 'codex' ? 'Codex' : r.leader === 'agy' ? '反重力' : '待选择');
const running = (r: DeskItem) => ['running', 'starting', 'queued'].includes(r.state);
const attention = needsDecision;
const stamp = (r: DeskItem) =>
  new Date(r.lastActivityAt).toLocaleString('zh-CN', {
    month: 'numeric',
    day: 'numeric',
    hour: '2-digit',
    minute: '2-digit',
  });
const pages = [
  { id: 'home', label: '工作台', Icon: LayoutGrid },
  { id: 'board', label: '任务看板', Icon: Columns3 },
  { id: 'gallery', label: '成果库', Icon: Images },
  { id: 'tokens', label: 'Token 用量', Icon: ChartNoAxesCombined },
  { id: 'analytics', label: '工作简报', Icon: NotebookPen },
  { id: 'memory', label: '灵犀记忆', Icon: BookOpen },
] as const;
type Page = (typeof pages)[number]['id'];

export function Thumbnail({ item, compact = false }: { item: DeskItem; compact?: boolean }) {
  const [src, setSrc] = useState<string>();
  const [loading, setLoading] = useState(true);
  useEffect(() => {
    let active = true;
    setLoading(true);
    setSrc(undefined);
    void send({ type: 'thumbnail', id: item.id })
      .then((r) => {
        if (active) setSrc(r.thumbnail);
      })
      .catch(() => {})
      .finally(() => {
        if (active) setLoading(false);
      });
    return () => {
      active = false;
    };
  }, [item.id]);
  return (
    <span className={'studio-shot' + (compact ? ' compact' : '')}>
      {src ? (
        <img alt={title(item) + '实际预览'} src={src} />
      ) : loading ? (
        <span>正在载入预览…</span>
      ) : (
        <span>
          <ImageOff size={18} /> 暂无缩略图
        </span>
      )}
    </span>
  );
}

function Badge({ item: r }: { item: DeskItem }) {
  return (
    <span
      className={
        'studio-badge s-' +
        (retired(r) ? 'cancelled' : r.disposition === 'accepted' ? 'verified' : needsDecision(r) ? 'draft' : r.state)
      }
    >
      <i />
      {state(r)}
    </span>
  );
}
function Assignee({ item: r }: { item: DeskItem }) {
  return (
    <span className="studio-person">
      <i className={r.leader}>{r.leader === 'codex' ? 'C' : r.leader === 'agy' ? 'A' : '?'}</i>
      {owner(r)}
    </span>
  );
}

interface Props {
  snapshot: LingxiSnapshot;
  trello: TrelloSnapshot | null;
  mirror: BoardSnapshot | null;
  children: React.ReactNode;
  analytics: React.ReactNode;
}
export function Studio({ snapshot, trello, mirror, children, analytics }: Props) {
  const desk = snapshot.desk;
  const items = desk?.items ?? [];
  const [page, setPage] = useState<Page>('home');
  const [filter, setFilter] = useState(0);
  const [query, setQuery] = useState('');
  const [entry, setEntry] = useState('');
  const [compose, setCompose] = useState(false);
  const [hint, setHint] = useState('');
  const [busy, setBusy] = useState(false);
  const [limit, setLimit] = useState(12);
  const search = useRef<HTMLInputElement>(null);
  // 运行状态：读取时机只有打开、重新聚焦、进本页和手动刷新，旧样本不会一直显新鲜。
  const health = useRuntimeHealth();
  const [riskHint, setRiskHint] = useRiskHint();
  const healthAttention = riskHint && needsAttention(health.report, health.failed);
  const report = items.find((r) => r.id === desk?.reportId);
  const project = snapshot.activeProject;
  const actions = items.filter(attention);
  const active = items.filter(running);
  const ready = items.filter((r) => r.preview && !['paused', 'closed'].includes(r.disposition ?? ''));
  const views = [
    items.filter((r) => !retired(r)),
    actions,
    active,
    items.filter((r) => r.disposition === 'accepted' && !retired(r)),
    items.filter(retired),
  ];
  const byPriority = (a: DeskItem, b: DeskItem) =>
    Number(b.projectId === project?.id) - Number(a.projectId === project?.id) ||
    Number(['watch', 'open'].includes(b.attention)) - Number(['watch', 'open'].includes(a.attention)) ||
    b.lastActivityAt - a.lastActivityAt;
  const focus = ready.filter((r) => !retired(r) && r.disposition !== 'accepted').sort(byPriority)[0];
  const visible = (page === 'gallery' ? ready : views[filter]).filter((r) =>
    [r.title, r.project, owner(r), state(r)].join(' ').toLowerCase().includes(query.trim().toLowerCase()),
  );
  const hot = items.find((r) => r.state === 'approval') ?? items.find((r) => r.state === 'draft');
  const newest = hot ?? focus ?? active[0] ?? actions[0];
  const go = (p: Page) => {
    setPage(p);
    setQuery('');
    setFilter(0);
    setLimit(12);
    setHint('');
    setCompose(false);
  };
  const close = () => {
    if (report) void send({ type: 'dismiss', id: 'report' });
    setCompose(false);
    setHint('');
  };
  const notify = (s: string) => setHint(s);
  useEffect(() => window.lingxi?.onBoardPage?.(go), []);
  // 每次进「工作简报」都重读一次，避免拿几小时前的样本当现状。
  useEffect(() => {
    if (page === 'analytics') void health.refresh();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [page]);
  useEffect(() => {
    const listener = (event: Event) => notify((event as CustomEvent).detail);
    window.addEventListener('studio-notice', listener);
    return () => window.removeEventListener('studio-notice', listener);
  }, []);
  useEffect(() => {
    if (!hint) return;
    const timer = setTimeout(() => setHint(''), 8500);
    return () => clearTimeout(timer);
  }, [hint]);
  useEffect(() => {
    function key(e: KeyboardEvent) {
      if (e.key === 'Escape' && (compose || report || hint)) {
        e.preventDefault();
        close();
      }
      if (e.ctrlKey && e.key.toLowerCase() === 'k' && search.current) {
        e.preventDefault();
        search.current.focus();
      }
    }
    window.addEventListener('keydown', key);
    return () => window.removeEventListener('keydown', key);
  }, [compose, report, hint]);
  async function act(type: DeskAction['type'], item?: DeskItem) {
    try {
      const result = await send({ type, id: item?.id });
      if (!result.ok || type === 'quiet') notify(result.message);
    } catch {
      notify('暂时无法打开，请重新加载工作台。');
    }
  }
  async function submit(type: 'submit' | 'command') {
    if (!entry.trim() || busy) return;
    setBusy(true);
    try {
      const result = await send({ type, text: entry });
      if (result.ok) {
        setCompose(false);
        setEntry('');
      }
      if (!result.ok || type === 'command') notify(result.message);
    } catch {
      notify('提交失败，请重试。');
    } finally {
      setBusy(false);
    }
  }
  function primary(item: DeskItem) {
    return item.preview ? 'preview' : item.state === 'draft' ? 'show' : 'report';
  }
  const newTask = () => {
    setHint('');
    setCompose(true);
  };
  const hero = (r: DeskItem) => (
    <article className={'studio-feature' + (r.preview ? '' : ' plain')}>
      {r.preview && (
        <button className="studio-cover" aria-label={'打开预览 ' + title(r)} onClick={() => void act('preview', r)}>
          <Thumbnail key={r.id} item={r} />
          <span>
            <ArrowUpRight size={19} />
          </span>
        </button>
      )}
      <div className="studio-story">
        <div className="studio-meta">
          <Badge item={r} />
          <span>V{r.version}</span>
          <span>{stamp(r)}</span>
        </div>
        <h2 title={r.title}>{title(r)}</h2>
        <p title={r.message}>{summary(r)}</p>
        <div className="studio-meta">
          <Assignee item={r} />
          <span className="studio-project">
            <Folder size={14} />
            {r.project}
          </span>
        </div>
        <div className="studio-cta">
          {primary(r) !== 'report' && (
            <button className="studio-primary" onClick={() => void act(primary(r), r)}>
              {r.preview ? (r.state === 'verified' ? '打开成品' : '打开试用版') : '选择主脑'}
              <ArrowUpRight size={16} />
            </button>
          )}
          <button className="studio-secondary" onClick={() => void act('report', r)}>
            <FileText size={15} />
            {r.state === 'draft' ? '任务详情' : needsDecision(r) ? '验收与报告' : '看报告'}
          </button>
        </div>
      </div>
    </article>
  );
  const usage = useUsage(page === 'tokens');
  const cardCount = trello?.cards.length ?? 0;
  return (
    <div className="bd-root tb-root studio">
      <aside className="studio-rail">
        <div className="studio-brand">
          <BrandIcon size={34} />
          灵犀 <span>Lingxi</span>
        </div>
        <div className="studio-space" title={project?.path}>
          <FolderOpen size={17} />
          <span>{project?.name ?? '未选择项目'}</span>
        </div>
        <nav aria-label="工作区">
          {pages.map(({ id, Icon, label }) => (
            <button key={id} aria-current={page === id ? 'page' : undefined} onClick={() => go(id)} title={label}>
              <Icon size={17} />
              <span>{label}</span>
              {id === 'gallery' && ready.length > 0 && <small>{ready.length}</small>}
              {id === 'board' && cardCount > 0 && <small>{cardCount}</small>}
              {id === 'analytics' && healthAttention && <i className="studio-health-dot" aria-label="运行状态待核实" />}
            </button>
          ))}
        </nav>
        <div className="studio-nav-section">
          <b>任务</b>
          <button
            title="待你决定"
            onClick={() => {
              go('home');
              setFilter(1);
            }}
          >
            <CircleAlert size={16} />
            <span>待你决定</span>
            <small>{actions.length}</small>
          </button>
          <button
            title="跟进中"
            onClick={() => {
              go('home');
              setFilter(2);
            }}
          >
            <CircleDashed size={16} />
            <span>跟进中</span>
            <small>{active.length}</small>
          </button>
        </div>
        <div className="studio-rail-end">
          <button className="studio-usage" title="查看 DSH 全部用量" onClick={() => go('tokens')}>
            <span>DSH · 今日 Token</span>
            <b>
              {usage.report && !usage.report.sourceMissing
                ? compactTokens(usage.today)
                : usage.busy
                  ? '正在统计…'
                  : '暂无数据'}
            </b>
          </button>
          <button title="免打扰" aria-pressed={!!desk?.quiet} onClick={() => void act('quiet')}>
            {desk?.quiet ? <BellOff size={17} /> : <Bell size={17} />}
            <span>{desk?.quiet ? '免打扰已开启' : '免打扰'}</span>
            <i />
          </button>
        </div>
      </aside>
      <main className="studio-content">
        <header className="studio-head">
          <h1>{pages.find((p) => p.id === page)?.label}</h1>
          {(page === 'home' || page === 'gallery') && (
            <label>
              <Search size={16} />
              <input
                ref={search}
                placeholder="搜索任务或项目"
                value={query}
                onChange={(e) => {
                  setQuery(e.target.value);
                  setLimit(12);
                }}
              />
              {query ? (
                <button aria-label="清除" onClick={() => setQuery('')}>
                  <X size={16} />
                </button>
              ) : (
                <kbd>Ctrl K</kbd>
              )}
            </label>
          )}
          <button className="studio-primary" onClick={newTask}>
            <Plus size={16} />
            新任务
          </button>
        </header>
        {page === 'home' && (
          <section className="studio-feed">
            {!query &&
              filter === 0 &&
              (newest ? (
                <>
                  <div className="studio-section">
                    {hot
                      ? '需要你确认'
                      : newest.preview
                        ? ['watch', 'open'].includes(newest.attention)
                          ? '你关注的成果'
                          : '最近成果'
                        : '当前任务'}
                    {ready.length > 0 && (
                      <button onClick={() => go('gallery')}>
                        全部成果 <ChevronRight size={15} />
                      </button>
                    )}
                  </div>
                  {hero(newest)}
                </>
              ) : (
                <section className="studio-empty">
                  <AudioLines size={34} />
                  <h2>{items.length ? '目前没有待处理事项' : '从一句话开始'}</h2>
                  <p>
                    按 Alt + Shift + Space 说出需求，或用文字创建任务。
                    <br />
                    选择负责人后，进度和成品会出现在这里。
                  </p>
                  <button className="studio-secondary" onClick={newTask}>
                    写下第一个任务 <ArrowRight size={15} />
                  </button>
                </section>
              ))}
            <div className="studio-section">
              任务动态 <small>{visible.length}</small>
              <div className="studio-filters">
                {['当前', '待你决定', '跟进中', '已验收', '归档'].map((t, i) => (
                  <button
                    key={t}
                    aria-pressed={filter === i}
                    onClick={() => {
                      setFilter(i);
                      setLimit(12);
                    }}
                  >
                    {t}
                  </button>
                ))}
              </div>
            </div>
            <div className="studio-list">
              <div className="studio-row studio-cols">
                <span>任务名称</span>
                <span>负责人</span>
                <span>状态</span>
                <span>更新时间</span>
                <span>操作</span>
              </div>
              {visible.slice(0, limit).map((r) => (
                <div className="studio-row" key={r.id}>
                  <button className="studio-name" title={r.title} onClick={() => void act('report', r)}>
                    <span>{title(r)}</span>
                    <small>
                      {r.project}　·　V{r.version}
                    </small>
                  </button>
                  <Assignee item={r} />
                  <div>
                    <Badge item={r} />
                  </div>
                  <time>{stamp(r)}</time>
                  <div>
                    {primary(r) !== 'report' && (
                      <button onClick={() => void act(primary(r), r)}>{r.preview ? '预览' : '选择'}</button>
                    )}
                    <button onClick={() => void act('report', r)}>
                      {needsDecision(r) && ['verified', 'failed'].includes(r.state) ? '验收' : '详情'}
                    </button>
                  </div>
                </div>
              ))}
              {visible.length === 0 && <p className="studio-none">{query ? '没有匹配的任务' : '这里暂时没有任务'}</p>}
            </div>
            {visible.length > limit && (
              <button className="studio-secondary" onClick={() => setLimit((n) => n + 12)}>
                显示更多
              </button>
            )}
          </section>
        )}
        {page === 'gallery' && (
          <section className="studio-feed">
            <div className="studio-section">
              可预览的版本 <small>{visible.length}</small>
            </div>
            <div className="studio-grid">
              {visible.slice(0, limit).map((r) => (
                <React.Fragment key={r.id}>{hero(r)}</React.Fragment>
              ))}
            </div>
            {!visible.length && (
              <p className="studio-none">{query ? '没有匹配的成果' : '项目中有可预览的文件后，会在这里展示。'}</p>
            )}
            {visible.length > limit && (
              <button className="studio-secondary" onClick={() => setLimit((n) => n + 12)}>
                显示更多
              </button>
            )}
          </section>
        )}
        {page === 'tokens' && <UsagePanel usage={usage} />}
        {page === 'memory' && <MemoryLibrary />}
        {page === 'analytics' && (
          <section className="studio-feed studio-analytics">
            <RuntimeHealth
              report={health.report}
              busy={health.busy}
              failed={health.failed}
              onRefresh={() => void health.refresh()}
              hint={riskHint}
              onHintChange={setRiskHint}
            />
            {analytics}
            <p>用量来自 DeepSeek Harness 的本地统计。Codex 和反重力的额度在各自客户端查看。</p>
          </section>
        )}
        {page === 'board' && <section className="studio-kanban">{children}</section>}
      </main>
      {compose && (
        <div className="studio-scrim" onClick={close}>
          <section role="dialog" aria-label="新任务" className="studio-compose" onClick={(e) => e.stopPropagation()}>
            <header>
              新任务
              <button aria-label="关闭" onClick={close}>
                <X size={19} />
              </button>
            </header>
            <div className="studio-project">
              <Folder size={16} />
              {project?.path ?? '请先在灵犀设置中选择项目'}
            </div>
            <textarea
              autoFocus
              value={entry}
              onChange={(e) => setEntry(e.target.value)}
              onKeyDown={(e) => {
                if (e.ctrlKey && e.key === 'Enter') void submit('submit');
              }}
              placeholder="交代一项工作，或输入「我想看看」「半小时后提醒我」"
            />
            <footer>
              <button
                className="studio-secondary"
                disabled={!entry.trim() || busy}
                onClick={() => void submit('command')}
              >
                执行口令
              </button>
              <button className="studio-primary" disabled={!entry.trim() || busy} onClick={() => void submit('submit')}>
                提交任务 <ArrowRight size={16} />
              </button>
            </footer>
          </section>
        </div>
      )}
      {desk && report && (
        <div className="lx lx-back" onClick={close}>
          <section className="lx-drawer" onClick={(e) => e.stopPropagation()} role="dialog" aria-label="交付报告">
            <header className="lx-row">
              <FileText size={17} /> 交付报告
              <button className="lx-link lx-end" onClick={close}>
                关闭　✕
              </button>
            </header>
            <Detail
              key={report.id}
              item={report}
              revision={desk.revision}
              onClose={close}
              project={project?.name ?? ''}
              workId={project?.id}
            />
          </section>
        </div>
      )}
      {hint && (
        <button role="status" className="studio-hint" onClick={() => setHint('')}>
          {hint}　×
        </button>
      )}
    </div>
  );
}
