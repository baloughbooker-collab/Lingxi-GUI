import React, { useEffect, useRef } from 'react';
import { useTranscriptScroll } from '../useTranscriptScroll';
import { useSnapshot } from '../useSnapshot';
import { formatClock, speakerOf } from '../format';
import { VoiceControls } from './VoiceControls';

function usePointerDrag(resize: boolean) {
  const drag = useRef<{id:number; x:number; y:number; moved:boolean} | null>(null);
  function finish(e: React.PointerEvent) {
    const p = drag.current;
    if (!p || p.id !== e.pointerId) return;
    drag.current = null;
    if (!resize && p.moved && e.type === 'pointerup') window.lingxi?.snapChat();
  }
  return {
    onPointerDown(e: React.PointerEvent) {
      if (drag.current || e.button !== 0 || (e.target as Element).closest('button')) return;
      if (e.nativeEvent.isTrusted) e.currentTarget.setPointerCapture(e.pointerId);
      drag.current = {id:e.pointerId, x:e.screenX, y:e.screenY, moved:false};
    },
    onPointerMove(e: React.PointerEvent) {
      const p = drag.current;
      if (!p || p.id !== e.pointerId) return;
      const dx = e.screenX - p.x, dy = e.screenY - p.y;
      if (!dx && !dy) return;
      if (resize) {
        p.x = e.screenX;
        p.y = e.screenY;
        window.lingxi?.resizeWindow(dx, dy);
        return;
      }
      if (!p.moved) {
        if (Math.hypot(dx,dy) <= 2) return;
        p.moved = true;
        window.lingxi?.beginWindowDrag();
      }
      window.lingxi?.moveWindow();
    },
    onPointerUp: finish,
    onPointerCancel: finish,
    onLostPointerCapture: finish,
  };
}

function readTint() {
  try { return localStorage.getItem('lingxi.island.tint') === 'night' ? 'night' : 'day'; }
  catch { return 'day'; }
}

export function ChatPanel() {
  const [snapshot] = useSnapshot();
  const listRef = useTranscriptScroll(snapshot);
  const drag = usePointerDrag(false);
  const resize = usePointerDrag(true);
  const [tint, setTint] = React.useState(readTint);
  useEffect(() => {
    const sync = () => setTint(readTint());
    window.addEventListener('storage', sync);
    return () => window.removeEventListener('storage', sync);
  }, []);

  return (
    <div className="chat-window" data-tide={tint}>
      <div className="chat-window-bar" {...drag}>
        <span className="chat-window-dot" />
        <span className="chat-window-title">灵犀 · 聊天记录</span>
        <button
          className="chat-window-close"
          onClick={() => window.lingxi?.closeChat()}
        >
          收回
        </button>
      </div>
      <div className="chat-window-list" ref={listRef}>
        {snapshot.transcripts.length === 0 ? (
          <div className="chat-window-empty">还没有对话</div>
        ) : (
          snapshot.transcripts.map((item) => (
            <div key={item.id} className={`chat-line chat-line-${item.role}`}>
              <span className="chat-line-time">{formatClock(item.timestamp)}</span>
              <span className="chat-line-speaker">{speakerOf(item)}</span>
              <span className="chat-line-text">
                {item.text}
                {!item.final && <span className="transcript-caret">…</span>}
              </span>
            </div>
          ))
        )}
      </div>
      <div className="chat-window-voice">
        <VoiceControls optical snapshot={snapshot} />
      </div>
      <div
        className="chat-window-grip"
        {...resize}
      />
    </div>
  );
}
