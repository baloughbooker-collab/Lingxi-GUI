import { useEffect, useState } from 'react';
import { Clock3, BookOpen, ChevronDown, Folder, MessageSquareText, Pin, RefreshCw, Search, UserRound, X } from 'lucide-react';
import type { LibraryEntry } from '../../shared/types';
import './memory-library.css';

const kinds = { decision: '当前约定', all: '全部记忆', personal: '个人', project: '项目', summary: '会话摘要' };
type Tab = keyof typeof kinds;
const date = new Intl.DateTimeFormat('zh-CN', { year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', hour12:false });

const inclusive = new Intl.DateTimeFormat('zh-CN',{year:'numeric',month:'long',day:'numeric',weekday:'short'});
function endLabel(at:number) {
  const d=new Date(at);
  return !d.getHours() && !d.getMinutes() && !d.getSeconds() && !d.getMilliseconds()
    ? '有效至 '+inclusive.format(at-1)+' 当天结束'
    : date.format(at)+' 自动结束';
}
const states = { active:'临时生效',pending:'期限待定 · 未生效',expired:'已到期',ended:'已结束',superseded:'已被新约定替代' };
function Entry({ entry, end, paused }: { entry: LibraryEntry; end:(id:number)=>void; paused:boolean }) {
  const [open, setOpen] = useState(false);
  const { kind, text, time, title, project, pinned } = entry;
  if (kind === 'decision') {
    const temp=entry.temporary;
    const live=temp?.state==='active'||temp?.state==='pending';
    const off = temp ? !live : entry.decision === 'revoked';
    return <li className={'ml-rule' + (off ? ' ml-off' : '')}>
      <div className="ml-byline">
        <span className="ml-seal">{temp ? states[temp.state] : off ? '已撤销' : paused ? '长期约定 · 临时偏好结束后恢复' : '你已确认 · 长期'}</span>
        <span>{project}</span>
        <time>{date.format(time)}</time>
      </div>
      <h3>{title}</h3>
      <p>{temp && title==='主脑建议' && !live ? '原偏好已停用。' : temp?.state==='pending' ? '补充期限后，'+text : text}</p>
      {temp && <div className="ml-period">
        <Clock3 size={14} aria-hidden="true"/>
        <span>{temp.state==='pending' ? '补充截止日期后才会生效' :
          temp.state==='ended' ? temp.reason :
          temp.state==='superseded' ? '以最近的约定为准' :
          temp.expiresAt ? (live ? endLabel(temp.expiresAt) : date.format(temp.expiresAt)+' 已到期') : ''}</span>
        {live && <button className="ml-end" onClick={()=>end(temp.id)} type="button">
          {temp.state==='pending'?'取消待定':'提前结束'}
        </button>}
      </div>}
      <button type="button" className="ml-expand" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? '收起依据' : '看你的原话'}{entry.history?.length ? ' · 含变更记录' : ''}<ChevronDown size={14}/>
      </button>
      {open && <div className="ml-sources">
        <div><span>本次原话</span><p>{entry.original}</p></div>
        {temp?.note && <div><span>补充期限</span><p>{temp.note}</p></div>}
        {entry.history?.map((h,i)=><div key={i}><span>{date.format(h.time)} · 历史记录，已失效</span><p>{h.text}</p></div>)}
      </div>}
    </li>;
  }
  const Icon = kind === 'personal' ? UserRound : kind === 'project' ? Folder : MessageSquareText;
  const long = text.length > 116 || text.split('\n').length > 2;
  const when = time > 0 && Number.isFinite(new Date(time).getTime()) ? date.format(time) : '时间未知';
  return <li className="ml-row">
    <span className={'ml-symbol ml-' + kind}><Icon size={17} /></span>
    <div className="ml-body">
      <div className="ml-byline">
        <strong>{project || '个人'}</strong>
        <span>{title}</span>
        {pinned && <span className="ml-pinned" title="固定条目会保留，不代表已确认"><Pin size={12}/>固定</span>}
        <time>{when}</time>
      </div>
      <p>{long && !open ? Array.from(text).slice(0,100).join('').split('\n').slice(0,2).join('\n') + '…' : text}</p>
      {long && <button className="ml-expand" aria-expanded={open} onClick={() => setOpen(!open)}>
        {open ? '收起' : '展开全文'} <ChevronDown size={14}/>
      </button>}
    </div>
  </li>;
}

export function MemoryLibrary() {
  const [tab, setTab] = useState<Tab>('all');
  const [first, setFirst] = useState(true);
  const [unavailable,setUnavailable] = useState(false);
  const [query, setQuery] = useState('');
  const [scope, setScope] = useState('');
  const [limit, setLimit] = useState(30);
  const [rows, setRows] = useState<LibraryEntry[]>([]);
  const [status, setStatus] = useState<'loading'|'ready'|'error'>('loading');
  const [revision, refresh] = useState(0);
  const [notice, setNotice] = useState('');
  const end = async (id:number) => {
    try {setNotice((await window.lingxi!.endTemporary(id)).message);}
    catch {setNotice('未核实这次更改，请查看最新状态。');}
    refresh(n=>n+1);
  };
  useEffect(() => {
    const times=rows.flatMap(r=>r.temporary?.state==='active' && r.temporary.expiresAt ? [r.temporary.expiresAt] : []);
    if (!times.length) return;
    const timer=setTimeout(()=>refresh(n=>n+1),Math.max(50,Math.min(2147483647,Math.min(...times)-Date.now()+25)));
    return ()=>clearTimeout(timer);
  },[rows]);
  useEffect(() => {
    const onFocus = () => refresh(n => n+1);
    window.addEventListener('focus',onFocus);
    const unsubscribe = window.lingxi!.onMemoryChanged(()=>{setNotice(''); onFocus();});
    return () => {window.removeEventListener('focus',onFocus);unsubscribe();};
  }, []);
  useEffect(() => {
    let live = true;
    setStatus('loading');
    (async () => {
      try {
        const items = await window.lingxi!.getMemoryLibrary();
        if (!live) return;
        if (first) {
          if (items.some(item => item.kind === 'decision')) setTab('decision');
          setFirst(false);
        }
        setUnavailable(items.some(item => item.kind === 'unavailable'));
        setRows(items.filter(item => item.kind !== 'unavailable')); setStatus('ready');
      } catch {
        if (live) { setRows([]); setStatus('error'); }
      }
    })();
    return () => { live = false; };
  }, [revision]);

  const select = (kind: Tab) => rows.filter(r => kind === 'all' ? r.kind !== 'summary' && r.kind !== 'decision' : r.kind === kind);
  const category = select(tab);
  const paused=new Set(rows.filter(r=>r.temporary?.state==='active').map(r=>r.title));
  if (paused.has('沟通风格')) paused.add('沟通');
  if (paused.has('汇报')) paused.add('项目汇报');
  const projects = [...new Set(category.map(r => r.project).filter(Boolean))].sort((a,b)=>a.localeCompare(b, 'zh-CN'));
  const active = projects.includes(scope) ? scope : '';
  const term = query.trim().toLowerCase();
  const hits = category.filter(r => (!active || r.project === active) &&
    [r.project, r.title, r.text, r.original ?? '', r.temporary?.note ?? '', ...(r.history ?? []).map(h=>h.text)].some(s => s.toLowerCase().includes(term)));
  const change = (t: Tab) => { setTab(t); setScope(''); setQuery(''); setLimit(30); };
  return <section className="studio-feed ml-library" aria-label="灵犀记忆">
    <div className="ml-toolbar">
      <div className="ml-tabs" role="group" aria-label="记忆分类">
        {(Object.keys(kinds) as Tab[]).map(t =>
          <button key={t} aria-pressed={tab === t} onClick={() => change(t)}>{kinds[t]} <small>{select(t).length}</small></button>)}
      </div>
      <div className="ml-find">
        {(tab === 'project' || tab === 'summary') && projects.length > 0 &&
          <select aria-label="按项目筛选" value={active} onChange={e => { setScope(e.target.value); setLimit(30); }}>
            <option value="">所有项目</option>{projects.map(p => <option key={p}>{p}</option>)}
          </select>}
        <label><Search size={15}/><input type="text" aria-label="搜索记忆" placeholder="搜索内容或项目" value={query}
          onChange={e => { setQuery(e.target.value); setLimit(30); }}/>
          {query && <button aria-label="清除搜索" onClick={() => setQuery('')}><X size={15}/></button>}
        </label>
        <button className="ml-refresh" title="刷新记忆" aria-label="刷新记忆" disabled={status==='loading'} onClick={() => refresh(n => n+1)}><RefreshCw size={16}/></button>
      </div>
    </div>
    {notice && tab==='decision' && <p role="status">{notice}</p>}
    {unavailable && <p role="status">当前约定暂时无法核实。历史记录仍可查看，请稍后刷新。</p>}
    <div className="ml-note">
      {tab === 'decision' ? '仅限当前项目。临时偏好到期自动结束，保留长期约定和原话。' :
        tab === 'summary' ? '这里是最近的对话摘要，最多显示 512 条。它们不计入长期记忆。' :
        tab === 'personal' ? '适用于不同项目的个人档案与偏好。' :
        tab === 'project' ? '按所属项目整理。无法确定归属的旧记录会单独标明。' :
        '这里是个人偏好和历史项目记录。固定只代表保留，现行规则请看「当前约定」。'}
      {(term || active) && <span>找到 {hits.length} 条</span>}
    </div>
    {status !== 'ready' ? <p className="ml-empty" role="status">{status==='loading' ? '正在读取本机记忆…' : '读取失败，请刷新重试。'}</p>
      : !hits.length ? <div className="ml-empty"><BookOpen size={25}/>
        <p>{term || active ? '没有找到匹配的记录' : tab === 'decision' ? (unavailable ? '暂时无法读取约定' : '当前项目还没有可核实的约定') : '这里还没有记录'}</p>
        {(term || active) && <button onClick={() => change(tab)}>清除筛选</button>}
      </div>
      : <ul className="ml-list">{hits.slice(0,limit).map(r => <Entry key={r.temporary?'t'+r.temporary.id:rows.indexOf(r)} entry={r} end={end} paused={paused.has(r.title)}/>)}</ul>}
    {hits.length > limit && <button className="ml-more" onClick={() => setLimit(n=>n+30)}>再看 30 条</button>}
  </section>;
}
