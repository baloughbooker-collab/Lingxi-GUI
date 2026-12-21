import React, { useState } from 'react';
import { Check, CircleCheck, CircleDashed, Pause, Archive, RotateCcw, ListChecks, PencilLine } from 'lucide-react';
import type { DeskAction, DeskReport } from '../../shared/types';
import { decisionLabel } from '../../shared/disposition';

const verbs = { accept: '确认验收', partial: '分项验收', pause: '暂停跟进', close: '结束归档', reopen: '重新打开' };
export function Acceptance({ report: r, onContinue }: { report: DeskReport; onContinue: (text: string) => void }) {
  const [op, setOp] = useState<DeskAction['decision']>();
  const [parts, setParts] = useState(r.acceptedParts ?? []);
  const [extra, setExtra] = useState('');
  const [rest, setRest] = useState(r.remaining ?? '');
  const [note, setNote] = useState('');
  const [msg, setMsg] = useState('');
  const [busy, setBusy] = useState(false);
  if (!['verified', 'failed', 'interrupted'].includes(r.state)) return null;
  const checks = (r.entries.filter((e) => e.stage === '验收').at(-1)?.text ?? '')
    .split('\n')
    .map((s) => /^([✓×]) (.+?) · (.*)$/.exec(s))
    .filter((m): m is RegExpExecArray => !!m);
  const pending = checks.filter((c) => c[1] === '×');
  const choices = [...new Set([...checks.map((c) => c[2]), ...(r.acceptedParts ?? [])])];
  const locked = ['accepted', 'paused', 'closed'].includes(r.disposition ?? '');
  const userReview = r.state !== 'verified' || !!r.remaining;
  const noteRequired = op === 'accept' && userReview;
  const reason =
    op === 'close'
      ? '保留全部记录并停止提醒。这项工作不会被记成已验收。'
      : op === 'pause'
        ? '任务移入归档，暂停后续跟进。可以随时重新打开。'
        : op === 'accept'
          ? userReview
            ? '仍有技术检查或待办未结。请写清实际认可的范围，原检查结果会保留。'
            : '确认本次交付满足要求后，卡片会进入已完成。'
          : op === 'reopen'
            ? '恢复到待处理列表。不会自动派单。'
            : '';
  const begin = (type: DeskAction['decision']) => {
    setMsg('');
    setNote('');
    setOp(type);
  };
  const save = async () => {
    if (!op || busy) return;
    setBusy(true);
    try {
      const res = await window.lingxi!.deskAction({
        type: 'decide',
        id: r.id,
        expectedAt: r.lastActivityAt,
        decision: op,
        parts: op === 'partial' ? [...parts, ...extra.split(/[\n、]/)] : undefined,
        remaining: op === 'partial' ? rest : undefined,
        text: note,
      });
      setMsg(res.message);
      if (res.ok) {
        setOp(undefined);
        setExtra('');
        if (op === 'partial')
          setParts([...new Set([...parts, ...extra.split(/[\n、]/)].map((p) => p.trim()).filter(Boolean))]);
        if (op === 'accept') setRest('');
      }
    } catch {
      setMsg('未能确认保存结果，请重新打开报告核对。');
    } finally {
      setBusy(false);
    }
  };
  return (
    <section className="review-actions">
      <header>
        <ListChecks size={17} />
        交付验收<span>{decisionLabel(r) || '请核对'}</span>
      </header>
      <div className="review-tech">
        {r.state === 'verified' ? '技术检查通过' : r.state === 'failed' ? '技术检查未通过' : '执行已中断'}
        {checks.length > 0 && (
          <span>
            · {checks.length - pending.length} / {checks.length} 项通过
          </span>
        )}
      </div>
      {!!checks.length && op !== 'partial' && (
        <details>
          <summary>查看各项检查依据</summary>
          {checks.map((c, i) => (
            <div key={i} className="review-check">
              {c[1] === '✓' ? <CircleCheck size={15} /> : <CircleDashed size={15} />}
              <div>
                {c[2]}
                <small>{c[3]}</small>
              </div>
            </div>
          ))}
        </details>
      )}
      {!!r.acceptedParts?.length && <p>已认可　{r.acceptedParts.join('、')}</p>}
      {r.remaining && <p>待处理　{r.remaining}</p>}
      {r.decisionNote && <p>你的说明　{r.decisionNote}</p>}
      {!r.superseded &&
        (!op ? (
          <div className="review-options">
            {locked ? (
              <button data-decision="reopen" onClick={() => begin('reopen')}>
                <RotateCcw />
                重新打开
              </button>
            ) : (
              <>
                <button data-decision="partial" onClick={() => begin('partial')}>
                  <ListChecks />
                  {r.remaining ? '调整范围' : '分项验收'}
                </button>
                <button
                  data-decision="accept"
                  disabled={r.state !== 'verified' && !r.entries.some((e) => e.stage === '执行报告')}
                  onClick={() => begin('accept')}
                >
                  <Check />
                  确认验收
                </button>
                <button data-decision="pause" onClick={() => begin('pause')}>
                  <Pause />
                  暂停
                </button>
                <button data-decision="close" onClick={() => begin('close')}>
                  <Archive />
                  结束
                </button>
                {r.remaining && (
                  <button onClick={() => onContinue('保留已确认的成果。接下来请完成' + r.remaining)}>
                    <PencilLine />
                    填入剩余工作
                  </button>
                )}
              </>
            )}
          </div>
        ) : (
          <div className="review-form">
            {op === 'partial' ? (
              <>
                <strong>勾选你已认可的部分</strong>
                {choices.length > 0 && (
                  <div className="review-choices">
                    {choices.map((label, i) => (
                      <label key={i}>
                        <input
                          type="checkbox"
                          checked={parts.includes(label)}
                          onChange={(e) =>
                            setParts(e.target.checked ? [...parts, label] : parts.filter((s) => s !== label))
                          }
                        />
                        <span>{label}</span>
                      </label>
                    ))}
                  </div>
                )}
                <textarea
                  aria-label="其他已确认部分"
                  value={extra}
                  onChange={(e) => setExtra(e.target.value)}
                  placeholder="也可以直接写，例如商城前端、购物车"
                />
                <strong>还需要做什么</strong>
                <textarea
                  aria-label="待处理工作"
                  value={rest}
                  onChange={(e) => setRest(e.target.value)}
                  placeholder="例如后端接口、订单保存和联调"
                />
                <small>保存后，任务保留在待验收。需要继续做时可填入剩余工作，再由你选择负责人。</small>
              </>
            ) : (
              <>
                <strong>{verbs[op]}</strong>
                <p>{reason}</p>
                {op !== 'reopen' && (
                  <textarea
                    aria-label="处理说明"
                    value={note}
                    onChange={(e) => setNote(e.target.value)}
                    placeholder={noteRequired ? '必填，例如只验收静态首页，后端另立任务' : '补充说明（选填）'}
                  />
                )}
              </>
            )}
            <div className="review-options">
              <button
                data-confirm={op}
                className="lx-primary"
                disabled={
                  busy ||
                  (noteRequired && !note.trim()) ||
                  (op === 'partial' && ((!parts.length && !extra.trim()) || !rest.trim()))
                }
                onClick={() => void save()}
              >
                {op === 'partial' ? '保存分项' : verbs[op]}
              </button>
              <button disabled={busy} onClick={() => begin(undefined)}>
                返回
              </button>
            </div>
          </div>
        ))}
      {r.superseded && <p>已有后续版本，请到最新一版处理。</p>}
      {msg && <p role="status">{msg}</p>}
    </section>
  );
}
