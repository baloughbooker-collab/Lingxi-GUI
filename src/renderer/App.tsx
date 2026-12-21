import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { OrbVisualState, WindowRect } from '../shared/types';
import { Board } from './components/Board';
import { ChatPanel } from './components/ChatPanel';
import { DynamicIsland } from './components/DynamicIsland';
import { JarvisOrb } from './components/JarvisOrb';
import { ParticleBurst } from './components/ParticleBurst';
import { AudioEngine } from './audio/audio-engine';
import { STATE_LABELS } from './format';
import { DeskCard } from './components/DeskCard';
import { UpdateNotice } from './components/UpdateNotice';
import { useSnapshot } from './useSnapshot';

/** 语音会话活跃的三种状态：药丸形变为双行实时条 */
const SPEAKING_STATES: ReadonlySet<OrbVisualState> = new Set<OrbVisualState>([
  'LISTENING',
  'SPEAKING',
]);

export default function App() {
  const view = new URLSearchParams(window.location.search).get('view');
  if (view === 'board') {
    return <Board />;
  }
  if (view === 'chat') {
    return <ChatPanel />;
  }
  return <IslandApp />;
}

function IslandApp() {
  const [snapshot, setSnapshot] = useSnapshot();
  const [audioEnergy, setAudioEnergy] = useState(0);
  const [burstKey, setBurstKey] = useState(0);
  const engineRef = useRef<AudioEngine | null>(null);
  /** 这次展开是不是悬停带来的：只有悬停展开的卡片才会在鼠标移开后自动收起 */
  const hoverOpenedRef = useRef(false);
  const hoverInside = useRef(false);
  const [closing,setClosing]=useState(false);
  const hoverTimerRef = useRef<number | null>(null);

  // 音频管线：主进程控制开/停麦，下发 24k 音频块与打断指令；能量实时驱动光球
  useEffect(() => {
    if (!window.lingxi) return;
    const engine = new AudioEngine();
    engineRef.current = engine;
    const api = window.lingxi;
    const offs = [
      api.onReportAudio((id,chunks)=>{
        void Promise.all(chunks.map((pcm,i)=>engine.enqueuePcm24k(pcm,i===chunks.length-1?id:undefined)))
          .catch(()=>api.reportEnded(id,'interrupted'));
      }),
      api.onAudioDelta((pcm) => {
        engine.enqueuePcm24k(pcm).catch((err: unknown) => {
          console.error('[audio] enqueuePcm24k failed', err);
        });
      }),
      api.onClearPlayback((reportId) => void engine.clearPlayback(reportId)),
      api.onMicControl((active) => engine.setCallCapture(active)),
    ];
    const offEnergy = engine.onEnergy(setAudioEnergy);
    return () => {
      offs.forEach((off) => off());
      offEnergy();
      engine.dispose();
      engineRef.current = null;
    };
  }, []);

  // 鼠标穿透由主进程轮询系统光标决定，这里只负责上报当前可交互矩形（相对窗口左上角）。
  const lastRects=useRef('');
  const reportRects = useCallback(() => {
    const api = window.lingxi;
    if (!api?.setInteractiveRects) return;
    const rects: WindowRect[] = [];
    document.querySelectorAll('.interactive-zone').forEach((node) => {
      const rect = node.getBoundingClientRect();
      if (rect.width > 0 && rect.height > 0) {
        rects.push({ cutout:node.classList.contains('island-rest'), x: rect.x, y: rect.y, width: rect.width, height: rect.height });
      }
    });
    const key=JSON.stringify(rects);
    if(key===lastRects.current)return;
    lastRects.current=key;
    api.setInteractiveRects(rects);
  }, []);

  React.useLayoutEffect(() => {
    const observer=new ResizeObserver(reportRects);
    document.querySelectorAll('.interactive-zone').forEach(node=>observer.observe(node));
    window.addEventListener('resize',reportRects);
    reportRects();
    return ()=>{
      observer.disconnect();
      window.removeEventListener('resize',reportRects);
    };
  }, [snapshot.islandExpanded,snapshot.orbState,snapshot.chatDetached,snapshot.desk?.popup?.id,
      snapshot.pendingApproval?.approvalId,snapshot.resumePreview?.cardId,reportRects]);

  // 待机唤醒词：只在主进程确认（模型就绪、无会话、未按住说话）时上送唤醒帧
  useEffect(() => {
    engineRef.current?.setWakeCapture(Boolean(snapshot.wakeListening));
  }, [snapshot.wakeListening]);

  const handleDraggingChange = useCallback((dragging: boolean) => {
    window.lingxi?.setDragging(dragging);
  }, []);

  const handleBeforeVoiceStart = useCallback(() => {
    void engineRef.current?.warmupPlayback();
  }, []);

  const handleToggleExpand = useCallback(async () => {
    // 手动开合：之后不再被悬停收回去
    hoverOpenedRef.current = false;
    setClosing(false);
    if(hoverTimerRef.current!==null)window.clearTimeout(hoverTimerRef.current);
    if (!window.lingxi) {
      setSnapshot((prev) => ({ ...prev, islandExpanded: !prev.islandExpanded }));
      return;
    }
    const next = await window.lingxi.setIslandExpanded(!snapshot.islandExpanded);
    setSnapshot(next);
  }, [snapshot.islandExpanded]);

  /**
   * 由主进程采样系统光标，进出均防抖，避免穿透和跨过面板间隙造成误收起。
   */
  const snapshotRef = useRef(snapshot);
  useEffect(() => {
    snapshotRef.current = snapshot;
  }, [snapshot]);

  useEffect(() => {
    const api = window.lingxi;
    if (!api?.onCursorHover) return;
    const clearTimer = () => {
      if (hoverTimerRef.current !== null) {
        window.clearTimeout(hoverTimerRef.current);
        hoverTimerRef.current = null;
      }
    };
    const leave = () => {
      if (!hoverOpenedRef.current || hoverInside.current) return;
      if (snapshotRef.current.pendingApproval || snapshotRef.current.resumePreview ||
          snapshotRef.current.pttHolding || document.querySelector('.settings-open, .island-card input:focus, .island-card textarea:focus'))return;
      setClosing(true);
      hoverTimerRef.current = window.setTimeout(() => {
        if (hoverInside.current || !hoverOpenedRef.current) return;
        hoverOpenedRef.current=false;
        void api.setIslandExpanded(false).then(s=>{setSnapshot(s);setClosing(false);});
      },145);
    };
    const off = api.onCursorHover((inside) => {
      hoverInside.current=inside;
      clearTimer();
      setClosing(false);
      if (inside) {
        if (snapshotRef.current.islandExpanded || snapshotRef.current.desk?.popup) return;
        hoverTimerRef.current = window.setTimeout(() => {
          const now=snapshotRef.current;
          if (!hoverInside.current || now.islandExpanded || now.desk?.popup) return;
          hoverOpenedRef.current = true;
          void api.setIslandExpanded(true).then(setSnapshot);
        },85);
      } else if (hoverOpenedRef.current) {
        hoverTimerRef.current=window.setTimeout(leave,125);
      }
    });
    return () => {
      clearTimer();
      off();
    };
  }, []);

  /**
   * 点球本体：开麦 / 挂断。球是唯一的语音入口。
   * 「看状态」和「跟它说话」彻底分开：展开面板走药丸其余区域、热键。
   */
  const handleMicToggle = useCallback(async () => {
    const api = window.lingxi;
    if (!api) return;
    const active = snapshot.voiceState !== 'STANDBY' && snapshot.voiceState !== 'ERROR';
    if (active) {
      await api.stopVoiceSession();
      return;
    }
    void engineRef.current?.warmupPlayback();
    await api.startVoiceSession({});
  }, [snapshot.voiceState]);

  /** 展开完整面板：顺手打一发冷青粒子，收起时不动 */
  const handleExpandWithBurst = useCallback(() => {
    setBurstKey((key) => key + 1);
    void handleToggleExpand();
  }, [handleToggleExpand]);

  // 态 2：语音会话活跃（LISTENING / SPEAKING / GREETING）且未手动展开完整抽屉时，药丸形变为双行条
  const sessionActive =
    snapshot.voiceState === 'LISTENING' ||
    snapshot.voiceState === 'SPEAKING' ||
    snapshot.voiceState === 'GREETING' ||
    SPEAKING_STATES.has(snapshot.orbState);
  const speaking = sessionActive && !snapshot.islandExpanded;

  // 卡片进展晚于上次对话时，不能让已经失效的选人问题挂在成品上方。
  const { asrText, replyText } = useMemo(() => {
    let user: string | undefined;
    let ai: string | undefined;
    let lastSpoken = 0;
    for (let i = snapshot.transcripts.length - 1; i >= 0; i -= 1) {
      const item = snapshot.transcripts[i];
      if (item.role === 'user' || item.role === 'assistant') lastSpoken = Math.max(lastSpoken,item.timestamp);
      if (user === undefined && item.role === 'user') user = item.text;
      if (ai === undefined && item.role === 'assistant') ai = item.text;
      if (user !== undefined && ai !== undefined) break;
    }
    const task = snapshot.desk?.popup ?? snapshot.desk?.items.find(r => r.id === snapshot.activeTask?.taskId);
    if (task && task.state !== 'draft' && task.lastActivityAt >= lastSpoken && task.attention !== 'quiet' && !snapshot.desk?.quiet) {
      ai = task.message;
    }
    return { asrText: user, replyText: ai };
  }, [snapshot.transcripts,snapshot.desk,snapshot.activeTask]);

  // 态 1：运行中任务的计时基准；非 running 一律不显示秒表
  const stale=snapshot.desk?.items.some(r=>['stale','starting'].includes(r.state)&&r.id===snapshot.activeTask?.taskId);
  const taskStartedAt =
    !stale && snapshot.activeTask && snapshot.activeTask.status === 'running'
      ? snapshot.activeTask.startedAt
      : null;

  // 态 3：决策卡激活时（审批 / 续做预览）才挂键盘监听，平时绝不劫持键盘
  const decisionActive = Boolean(snapshot.pendingApproval || snapshot.resumePreview);

  /** 边缘流光只在「它在干活」时流动：语音会话中、任务在跑、或等你批准。 */
  const working =
    sessionActive ||
    decisionActive ||
    (!stale && snapshot.activeTask?.status === 'running') ||
    snapshot.activeTask?.status === 'awaiting_approval';

  useEffect(() => {
    if (!decisionActive) return;
    const api = window.lingxi;
    if (!api) return;

    const handleKeyDown = (event: KeyboardEvent) => {
      const target = event.target as HTMLElement | null;
      if (target?.isContentEditable || target?.closest?.(
        'button, a, input, textarea, select, summary, [role="button"], [role="link"], [tabindex]'
      )) {
        return;
      }
      if (event.ctrlKey || event.metaKey || event.altKey) return;

      const key = event.key;
      const isConfirm = key === 'y' || key === 'Y' || key === 'Enter';
      const isCancel = key === 'n' || key === 'N' || key === 'Escape';
      if (!isConfirm && !isCancel) return;

      event.preventDefault();
      event.stopPropagation();

      // 续做预览优先于审批：它是用户刚点出来的那一条
      if (snapshot.resumePreview) {
        const cardId = snapshot.resumePreview.cardId;
        if (isConfirm) void api.confirmResume(cardId);
        else void api.dismissResume();
        return;
      }
      const approvalId = snapshot.pendingApproval?.approvalId;
      if (!approvalId || event.repeat) return;
      void api.getSnapshot().then(current => {
        if (!current.resumePreview && current.pendingApproval?.approvalId === approvalId &&
            snapshotRef.current.pendingApproval?.approvalId === approvalId) {
          return api.respondApproval(isConfirm);
        }
      });
    };

    window.addEventListener('keydown', handleKeyDown, true);
    return () => window.removeEventListener('keydown', handleKeyDown, true);
  }, [decisionActive, snapshot.pendingApproval, snapshot.resumePreview]);

  const handleHangup = useCallback(() => {
    void window.lingxi?.stopVoiceSession();
  }, []);

  return (
    <div className={'lingxi-stage'+(closing?' retracting':'')} onKeyDown={event=>{
        const el=event.target as HTMLElement;
        if(event.key==='Escape'&&snapshot.islandExpanded&&!snapshot.desk?.popup&&!decisionActive&&!el.closest('input,textarea,select,[contenteditable]')){
          void handleToggleExpand();
          document.querySelector<HTMLElement>('.top-pill-chevron')?.focus({preventScroll:true});
        }
      }} onTransitionEnd={reportRects}
      onAnimationEnd={reportRects} onPointerMove={event=>{
        event.currentTarget.style.setProperty('--light', (100*event.clientX/window.innerWidth).toFixed(1)+'%');
      }}>
      {/* 顶部可拖拽药丸：DOM 与视觉均为第一顺位，收起/展开态都留在最上方作抓手 */}
      <JarvisOrb
        state={stale&&!sessionActive?'STANDBY':snapshot.orbState}
        audioEnergy={audioEnergy}
        statusLabel={stale&&!sessionActive?'等待核实':STATE_LABELS[snapshot.orbState]}
        projectName={snapshot.activeProject?.name ?? null}
        expanded={snapshot.islandExpanded}
        speaking={speaking}
        working={working}
        asrText={asrText}
        replyText={replyText}
        taskStartedAt={taskStartedAt}
        onMicToggle={() => void handleMicToggle()}
        onToggleExpand={handleExpandWithBurst}
        onDraggingChange={handleDraggingChange}
        onHangup={handleHangup}
      />
      {burstKey > 0 && <ParticleBurst burstKey={burstKey} />}
      <UpdateNotice />
      {snapshot.desk?.popup && !snapshot.pendingApproval && !snapshot.resumePreview ?
        <DeskCard desk={snapshot.desk} key={snapshot.desk.popup.id}/> : snapshot.islandExpanded && (
        <DynamicIsland
          snapshot={snapshot}
          working={working}
          onCollapse={() => void handleToggleExpand()}
          onBeforeVoiceStart={handleBeforeVoiceStart}
          onDraggingChange={handleDraggingChange}
        />
      )}
    </div>
  );
}
