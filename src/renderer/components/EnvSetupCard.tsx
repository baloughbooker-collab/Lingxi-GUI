import React from 'react';
import type { EnvBriefItem, EnvironmentBrief } from '../../shared/types';
import { isAllowedBrainId } from '../../shared/env-setup';

interface EnvSetupCardProps {
  brief: EnvironmentBrief;
  busy?: boolean;
  isManualOpen?: boolean;
  onRecheck: () => void;
  onPickBrainPath: (brain: 'codex' | 'agy') => void;
  onSkip: () => void;
  onClose?: () => void;
}

const ITEM_LABELS: Record<EnvBriefItem['id'], string> = {
  codex: 'Codex CLI',
  agy: 'Antigravity (agy)',
  dsh: 'DSH 本地接口',
  text_gateway: '文本模型网关',
};

const STATUS_META: Record<EnvBriefItem['status'], { label: string; color: string }> = {
  ready: { label: '就绪', color: '#2ea043' },
  missing: { label: '缺失', color: '#d29922' },
  missing_token: { label: '缺 Token', color: '#d29922' },
  unreachable: { label: '不可达', color: '#e5484d' },
};

export const EnvSetupCard: React.FC<EnvSetupCardProps> = ({
  brief,
  busy = false,
  isManualOpen = false,
  onRecheck,
  onPickBrainPath,
  onSkip,
  onClose,
}) => {
  const hasMissing = brief.items.some((item) => item.status !== 'ready');

  return (
    <div
      className="resume-card"
      role="region"
      aria-label="环境体检与首次引导"
      style={{ margin: '6px 0', padding: '10px 12px', gap: '6px' }}
    >
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', gap: '8px' }}>
        <div className="resume-title" style={{ margin: 0 }}>
          {hasMissing ? '环境体检（可跳过先用）' : '环境体检（全部就绪）'}
        </div>
        <div style={{ display: 'flex', gap: '6px' }}>
          <button type="button" className="mini-btn" disabled={busy} onClick={onRecheck}>
            {busy ? '检测中...' : '重新检测'}
          </button>
          {isManualOpen && onClose ? (
            <button type="button" className="mini-btn" disabled={busy} onClick={onClose}>
              收起
            </button>
          ) : (
            <button type="button" className="mini-btn" disabled={busy} onClick={onSkip}>
              跳过先用
            </button>
          )}
        </div>
      </div>

      <div style={{ display: 'flex', flexDirection: 'column', gap: '6px', marginTop: '4px' }}>
        {brief.items.map((item) => {
          const meta = STATUS_META[item.status];
          const detail = item.path || item.endpoint || '';
          const canPick = isAllowedBrainId(item.id);
          return (
            <div
              key={item.id}
              style={{
                display: 'flex',
                flexDirection: 'column',
                gap: '2px',
                padding: '6px 8px',
                borderRadius: '8px',
                background: 'rgba(128, 128, 128, 0.08)',
                fontSize: '11px',
                lineHeight: 1.4,
              }}
            >
              <div style={{ display: 'flex', alignItems: 'center', justifyContent: 'space-between', gap: '6px' }}>
                <span style={{ display: 'flex', alignItems: 'center', gap: '6px', fontWeight: 600 }}>
                  <span
                    aria-hidden="true"
                    style={{
                      width: '7px',
                      height: '7px',
                      borderRadius: '50%',
                      background: meta.color,
                      display: 'inline-block',
                      flexShrink: 0,
                    }}
                  />
                  {ITEM_LABELS[item.id]}
                  <span style={{ fontWeight: 400, opacity: 0.78 }}>{meta.label}</span>
                  {item.source && (
                    <span
                      style={{
                        fontSize: '10px',
                        padding: '0 5px',
                        borderRadius: '999px',
                        background: 'rgba(128,128,128,0.16)',
                        fontWeight: 400,
                      }}
                    >
                      {item.source}
                    </span>
                  )}
                </span>
                {canPick && (
                  <button
                    type="button"
                    className="mini-btn"
                    disabled={busy}
                    onClick={() => onPickBrainPath(item.id as 'codex' | 'agy')}
                  >
                    手动选择路径
                  </button>
                )}
              </div>
              <div style={{ opacity: 0.88 }}>{item.reason}</div>
              {detail && (
                <div
                  title={detail}
                  style={{
                    opacity: 0.65,
                    fontSize: '10px',
                    whiteSpace: 'nowrap',
                    overflow: 'hidden',
                    textOverflow: 'ellipsis',
                  }}
                >
                  {detail}
                </div>
              )}
              {item.status !== 'ready' && item.hint && (
                <div style={{ opacity: 0.78, color: meta.color }}>{item.hint}</div>
              )}
            </div>
          );
        })}
      </div>
    </div>
  );
};
