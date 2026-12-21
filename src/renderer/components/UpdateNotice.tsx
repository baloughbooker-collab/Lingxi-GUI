import React, { useEffect, useState } from 'react';
import type { UpdaterState } from '../../shared/types';

export function UpdateNotice() {
  const [state, setState] = useState<UpdaterState | null>(null);

  useEffect(() => {
    const api = window.lingxi;
    if (!api?.getUpdaterState || !api?.onUpdaterState) return;
    let active = true;
    void api.getUpdaterState().then((initial) => {
      if (active) setState(initial);
    }).catch(() => {});
    const off = api.onUpdaterState((next) => {
      if (active) setState(next);
    });
    return () => {
      active = false;
      off();
    };
  }, []);

  if (!state || (state.status !== 'available' && state.status !== 'downloading' && state.status !== 'downloaded')) {
    return null;
  }

  const label =
    state.status === 'available'
      ? `发现新版本 v${state.version ?? ''} · 下载更新`
      : state.status === 'downloading'
        ? `正在下载更新 ${state.percent ?? 0}%`
        : '更新已就绪 · 重启安装';

  const handleClick = () => {
    if (state.status === 'available') {
      void window.lingxi?.downloadUpdate?.();
    } else if (state.status === 'downloaded') {
      void window.lingxi?.installUpdate?.();
    }
  };

  return (
    <button
      type="button"
      className="interactive-zone"
      onClick={handleClick}
      disabled={state.status === 'downloading'}
      style={{
        position: 'fixed',
        top: 6,
        right: 8,
        zIndex: 999,
        padding: '4px 10px',
        borderRadius: 999,
        border: '1px solid rgba(255,255,255,0.22)',
        background: 'rgba(18, 24, 38, 0.86)',
        color: '#f4f7ff',
        fontSize: 12,
        lineHeight: '16px',
        cursor: state.status === 'downloading' ? 'default' : 'pointer',
        backdropFilter: 'blur(12px)',
        WebkitAppRegion: 'no-drag',
      } as React.CSSProperties}
    >
      {label}
    </button>
  );
}
