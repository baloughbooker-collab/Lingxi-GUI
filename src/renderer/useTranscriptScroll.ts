import { useEffect, useLayoutEffect, useRef } from 'react';
import type { LingxiSnapshot } from '../shared/types';

/** 新消息、流式追加、切回对话或调整窗口大小时跟随最新消息。 */
export function useTranscriptScroll(snapshot: LingxiSnapshot, showSettings?: boolean) {
  const ref = useRef<HTMLDivElement>(null);
  const { transcripts, cueDraft } = snapshot;
  const last = transcripts[transcripts.length - 1];
  // 独立聊天窗没有灵动岛的设置、任务和审批面板。
  const island = showSettings !== undefined;
  const chatDetached = island && snapshot.chatDetached;
  const hasTask = island && Boolean(snapshot.activeTask);
  const hasApproval = island && Boolean(snapshot.pendingApproval);
  const hasPreview = island && Boolean(snapshot.resumePreview);

  useLayoutEffect(() => {
    const el = ref.current;
    if (!el) return;
    const scroll = () => {
      el.scrollTop = el.scrollHeight;
    };
    scroll();
    const frame = requestAnimationFrame(scroll);
    return () => cancelAnimationFrame(frame);
  }, [transcripts.length, last?.id, last?.text.length, cueDraft, showSettings, hasTask, hasApproval, hasPreview]);

  useEffect(() => {
    const el = ref.current;
    if (!el || typeof ResizeObserver === 'undefined') return;
    const observer = new ResizeObserver(() => {
      el.scrollTop = el.scrollHeight;
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, [showSettings, chatDetached]);

  return ref;
}
