import { ArrowUpRight, Terminal, Orbit, FileText, X } from 'lucide-react';
import { taskTitle, taskSummary } from './taskLabel';
import { Pearl } from './Pearl';
import { Acceptance } from './Acceptance';
import { decisionLabel } from '../../shared/disposition';
import React, { useEffect, useState } from 'react';
import type { DeskAction, DeskItem, DeskReport, DeskSummary } from '../../shared/types';
import './desk.css';

const labels = {
  draft: '等你选',
  queued: '已排队',
  starting: '准备中',
  running: '有回报',
  approval: '待确认',
  stale: '状态未知',
  interrupted: '已中断',
  failed: '未通过',
  cancelled: '已取消',
  verified: '待你验收',
};
const time = (ms: number) =>
  new Date(ms).toLocaleString('zh-CN', { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
const owner = (r: DeskItem) => (r.leader === 'agy' ? '反重力' : r.leader === 'codex' ? 'Codex' : '待你指定');
const send = async (a: DeskAction) => await window.lingxi!.deskAction(a);
const ColorDot = () => <Pearl small />;

export function DeskCard({ desk }: { desk: DeskSummary }) {
  const [hint, setHint] = useState('');
  const r = desk.popup!;
  const choose = r.state === 'draft',
    done = r.state === 'verified';
  async function act(type: DeskAction['type'], leader?: DeskAction['leader']) {
    const reply = await send({ type, id: r.id, leader });
    if (!reply.ok || type === 'advice') setHint(reply.message);
  }
  return (
    <section className="interactive-zone lx-pop lx liquid-glass" aria-live="polite">
      <div className="lx-row lx-label">
        <ColorDot />
        灵犀 <span> / </span>
        {r.project} · V{r.version}
        <button className="lx-link lx-end" aria-label="收起" onClick={() => void act('later')}>
          <X size={16} />
        </button>
      </div>
      <h2>
        {choose ? '这次让谁带队？' : done ? '这一版可以验收了' : r.preview ? '可以先试用这一版' : '这一步需要你看看'}
      </h2>
      <p className="lx-title" title={r.title}>
        {done ? r.title.split(/[。\n]/)[0].slice(0, 42) : r.title}
      </p>
      {choose ? (
        <>
          <div className="lx-choices">
            <button onClick={() => void act('choose', 'codex')}>
              <Terminal size={22} />
              <b>Codex</b>
              <span>选它带队</span>
            </button>
            <button onClick={() => void act('choose', 'agy')}>
              <Orbit size={22} />
              <b>反重力</b>
              <span>选它带队</span>
            </button>
          </div>
          <div className="lx-row">
            <button className="lx-link" onClick={() => void act('advice')}>
              听听建议
            </button>
            <button className="lx-link lx-end" onClick={() => void act('later')}>
              稍后再选
            </button>
          </div>
        </>
      ) : (
        <>
          {desk.thumbnail && (
            <img className="lx-thumb" src={desk.thumbnail} alt={done ? '已核对的成品缩略图' : '试用版预览'} />
          )}
          <p className="lx-status">
            {owner(r)} · {r.message}
          </p>
          {r.workerStatus && (
            <p className="lx-foot" data-testid="desk-dsh-status">
              DSH · {r.workerStatus.group || 'DSH'} @{r.workerStatus.mention || '灵犀主程'} · {r.workerStatus.status}
            </p>
          )}
          <div className="lx-row">
            {r.preview && (
              <button className="lx-primary" onClick={() => void act('preview')}>
                {done ? '看成品' : '打开试用版'} <ArrowUpRight size={16} />
              </button>
            )}
            <button onClick={() => void act('report')}>
              <FileText size={15} />
              {done ? '看板报告' : '查看原因'}
            </button>
            <button className="lx-link lx-end" onClick={() => void act('later')}>
              稍后看
            </button>
          </div>
        </>
      )}
      <div className="lx-foot">
        {hint ||
          (r.unsaved
            ? '尚未保存，请先在交付记录里重试。'
            : choose
              ? '直接说名字也可以。选好之前，任务留在草稿里。'
              : '可以说“我在忙，半小时后提醒我”。')}
      </div>
    </section>
  );
}

export function Detail({
  item,
  revision,
  onClose,
  project,
  workId,
}: {
  item: DeskItem;
  revision: number;
  onClose: () => void;
  project: string;
  workId?: string;
}) {
  const [report, setReport] = useState<DeskReport>();
  const [hint, setHint] = useState('');
  const [text, setText] = useState('');
  const active = ['running', 'stale', 'starting', 'approval'].includes(item.state);
  useEffect(() => {
    let valid = true;
    void send({ type: 'read', id: item.id }).then((r) => {
      if (valid) setReport(r.report);
    });
    return () => {
      valid = false;
    };
  }, [item.id, revision]);
  async function act(type: DeskAction['type']) {
    const res = await send({ type, id: item.id, text, workId });
    setHint(res.message);
    if (res.ok && ['show', 'handoff', 'continue', 'link-work'].includes(type)) onClose();
  }
  return (
    <div className="lx-detail">
      <div className="lx-row">
        <span
          className={
            'lx-state ' +
            (item.disposition === 'accepted' ? 'verified' : item.state === 'verified' ? 'draft' : item.state)
          }
        >
          {decisionLabel(item) || labels[item.state]}
        </span>
        <span className="lx-label">
          {owner(item)} · V{item.version} · {time(item.lastActivityAt)}
        </span>
        {item.preview && (
          <button className="lx-primary lx-end" onClick={() => void act('preview')}>
            {item.state === 'verified' ? '看成品' : '打开试用版'} ↗
          </button>
        )}
      </div>
      <h2 title={item.title}>{taskTitle(item)}</h2>
      <p className="lx-status">
        {item.disposition || (item.state === 'failed' && item.preview) ? taskSummary(item) : item.message}
      </p>
      {item.unsaved && <button onClick={() => void act('retry-save')}>记录尚未保存 · 点击重试</button>}
      <div className="lx-row">
        {item.state === 'draft' && (
          <button className="lx-primary" onClick={() => void act('show')}>
            选择主脑
          </button>
        )}
        {active && (
          <button onClick={() => void act('watch')}>
            {['watch', 'open'].includes(item.attention) ? '取消关注' : '我在等，做好叫我'}
          </button>
        )}
        {(active || ['draft', 'queued'].includes(item.state)) && (
          <button onClick={() => void act('cancel')}>取消这项任务</button>
        )}
      </div>
      {report && (
        <Acceptance
          report={report}
          onContinue={(value) => {
            setText(value);
            requestAnimationFrame(() =>
              document.querySelector<HTMLInputElement>('.lx-detail .lx-compose input')?.focus(),
            );
          }}
        />
      )}
      {item.leader &&
        item.state !== 'queued' &&
        !item.superseded &&
        !['closed', 'paused'].includes(item.disposition ?? '') && (
          <div className="lx-compose">
            <input
              value={text}
              onChange={(e) => setText(e.target.value)}
              placeholder={active ? '补充要求，验收后接着做' : '写下这一版还要怎么改'}
            />
            <div className="lx-row">
              <button disabled={!text.trim()} onClick={() => void act('continue')}>
                {owner(item)} 接着做
              </button>
              <button disabled={!text.trim()} onClick={() => void act('handoff')}>
                重新选主脑
              </button>
              {workId && project !== item.project && item.state === 'verified' && (
                <button
                  disabled={!text.trim()}
                  title="只关联任务编号，重新选主脑。不会自动带入原项目内容。"
                  onClick={() => void act('link-work')}
                >
                  在「{project}」接续
                </button>
              )}
            </div>
          </div>
        )}
      {hint && (
        <p role="status" className="lx-status">
          {hint}
        </p>
      )}
      {report && (
        <>
          <section className="lx-files">
            <strong>工作目录</strong>
            <p>{report.workspace}</p>
            {report.files.length > 0 && (
              <>
                <details>
                  <summary>
                    {item.state === 'verified' ? '已核对的文件' : '本地文件清单'} · {report.files.length} 项
                  </summary>
                  <pre>{report.files.join('\n')}</pre>
                </details>
              </>
            )}
          </section>
          <div className="lx-label">完整记录 · 只读</div>
          {report.instruction !== report.entries[0]?.text && <pre>{report.instruction}</pre>}
          {report.entries.map((e, i) => (
            <article key={i}>
              <div className="lx-row">
                <strong>{e.stage}</strong>
                <time className="lx-end">{time(e.at)}</time>
              </div>
              <pre>{e.text}</pre>
            </article>
          ))}
          <div className="lx-label">{item.id}</div>
        </>
      )}
    </div>
  );
}
