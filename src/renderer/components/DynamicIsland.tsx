import {ArrowUpRight, ChevronUp, FileText, Power,Folder,Sun,Moon} from 'lucide-react';
import {retired,decisionLabel} from '../../shared/disposition';
import {taskTitle} from './taskLabel';
import React, { useEffect, useRef, useState } from 'react';
import { useTranscriptScroll } from '../useTranscriptScroll';
import type {
  LingxiConfig,
  LingxiConfigView,
  LingxiSnapshot,
  MemoryStats,
  RealtimeConnectivityTestResult,
} from '../../shared/types';
import { formatClock, speakerOf, STATE_LABELS } from '../format';
import { VoiceControls } from './VoiceControls';
import { EnvSetupCard } from './EnvSetupCard';
import {
  buildDegradationSummary,
  sanitizeBriefForUi,
  shouldShowEnvOnboarding,
} from '../../shared/env-setup';

interface DynamicIslandProps {
  snapshot: LingxiSnapshot;
  /** 正在干活（语音会话 / 任务在跑 / 等你批准）：边缘流光流动，否则静止 */
  working?: boolean;
  onCollapse: () => void;
  onBeforeVoiceStart?: () => void;
  /** 顶栏空白区域辅助拖拽：按下/抬起时通知外层暂停穿透 */
  onDraggingChange?: (dragging: boolean) => void;
}

/**
 * 态 4：记忆库水位条。
 * pinned 是永不淘汰的固定条目，active 是可淘汰条目；满槽上限 24 条/槽，这里按 24 展示填充度。
 */
const MEMORY_SLOT_CAP = 24;

const MemoryWatermark: React.FC<{ stats: MemoryStats }> = ({ stats }) => {
  const fill = Math.min(100, Math.round((stats.total / MEMORY_SLOT_CAP) * 100));
  return (
    <div className="memory-watermark">
      <span>记忆</span>
      <span className="memory-watermark-bar">
        <span className="memory-watermark-fill" style={{ width: `${fill}%` }} />
      </span>
      <span className="memory-watermark-value">
        固定 {stats.pinned} · 活跃 {stats.active} · 共 {stats.total}
      </span>
    </div>
  );
};

/**
 * 灵动岛：单行顶栏 + 一行环境状态条 + 宽敞对话字幕区。
 * 任务清单归看板（Board.tsx）；这里只在续做确认、审批、运行中任务时才临时弹出交互条。
 */
export const DynamicIsland: React.FC<DynamicIslandProps> = ({
  snapshot,
  working = false,
  onCollapse,
  onBeforeVoiceStart,
  onDraggingChange,
}) => {
  const [night,setNight]=useState(()=>{
    try {return localStorage.getItem('lingxi.island.tint')==='night'} catch {return false}
  });
  const sweep=useRef<HTMLSpanElement>(null);
  function switchTint(){
    const next=!night;
    setNight(next);
    try {localStorage.setItem('lingxi.island.tint',next?'night':'day')} catch { /* session only */ }
    const beam=sweep.current;
    if(!beam||matchMedia('(prefers-reduced-motion: reduce)').matches)return;
    beam.getAnimations().forEach(animation=>animation.cancel());
    beam.animate([{transform:'translateX(0) skewX(-18deg)'},{transform:'translateX(330%) skewX(-18deg)'}],
      {duration:590,easing:'cubic-bezier(.22,.65,.26,1)',direction:next?'reverse':'normal'});
  }
  const [previewIssue,setPreviewIssue]=useState('');
  const [showSettings, setShowSettings] = useState(false);
  const [showEnvCheck, setShowEnvCheck] = useState(false);
  const [envBusy, setEnvBusy] = useState(false);
  const [config, setConfig] = useState<LingxiConfigView | null>(null);
  const [apiKeyDraft, setApiKeyDraft] = useState('');
  const [workspaceIdDraft, setWorkspaceIdDraft] = useState('');
  const [modelDraft, setModelDraft] = useState('qwen3.8-omni-flash-realtime');
  const [voiceDraft, setVoiceDraft] = useState('Tina');
  const [endpointDraft, setEndpointDraft] = useState('');
  const [autoLaunchDraft, setAutoLaunchDraft] = useState(false);
  const [taskVoiceFeedbackDraft, setTaskVoiceFeedbackDraft] = useState(true);
  const [voiceTokenLimitDraft, setVoiceTokenLimitDraft] = useState('4000000');
  const [voiceUnlimitedDraft, setVoiceUnlimitedDraft] = useState(false);
  const [resettingVoiceUsage, setResettingVoiceUsage] = useState(false);
  const [textTestEndpointDraft, setTextTestEndpointDraft] = useState('http://127.0.0.1:3425/v1/chat/completions');
  const [textTestModelDraft, setTextTestModelDraft] = useState('auto/glm-5.3-flash');
  const [textTestApiKeyDraft, setTextTestApiKeyDraft] = useState('');
  const [textTestInput, setTextTestInput] = useState('');
  const [textTestBusy, setTextTestBusy] = useState(false);
  const [hotkeyDraft, setHotkeyDraft] = useState('Alt+Shift+Space');
  const [savedHint, setSavedHint] = useState('');
  const [testingConn, setTestingConn] = useState(false);
  const [connResult, setConnResult] = useState<RealtimeConnectivityTestResult | null>(null);
  /** 项目白名单操作进行中：按钮统一禁用，防连点 */
  const [projectBusy, setProjectBusy] = useState(false);
  const hintTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null);
  /** 顶栏空白区辅助拖拽：只认左键，位移 > 2px 才算拖拽，绝不吞掉按钮点击 */
  const headerDragRef = useRef<{ dragging: boolean; startX: number; startY: number; moved: boolean }>({
    dragging: false,
    startX: 0,
    startY: 0,
    moved: false,
  });

  const handleHeaderPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    // 顶栏里的按钮/输入框自己处理交互，空白区才当抓手
    if ((e.target as HTMLElement | null)?.closest('button, input, select, textarea, a')) return;
    // 先落拖拽状态：指针捕获只是优化，失败也不能让拖拽失效
    headerDragRef.current = { dragging: true, startX: e.screenX, startY: e.screenY, moved: false };
    onDraggingChange?.(true);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* 非活跃 pointerId 捕获会抛，忽略 */
    }
  };

  const handleHeaderPointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = headerDragRef.current;
    if (!drag.dragging) return;
    if (!drag.moved) {
      if (Math.hypot(e.screenX - drag.startX, e.screenY - drag.startY) <= 2) return;
      drag.moved = true;
      window.lingxi?.beginWindowDrag();
    }
    window.lingxi?.moveWindow();
  };

  const handleHeaderPointerUp = () => {
    if (!headerDragRef.current.dragging) return;
    headerDragRef.current.dragging = false;
    onDraggingChange?.(false);
  };

  /** 聊天区按住左键拖出卡片即分离：位移过阈值才算拖拽，滚轮滚动与文本选中不受影响 */
  const detachRef = useRef<{ active: boolean; fired: boolean; startX: number; startY: number }>({
    active: false,
    fired: false,
    startX: 0,
    startY: 0,
  });

  const handleTranscriptPointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    if (e.button !== 0) return;
    if ((e.target as HTMLElement).closest('.chat-content')) return;
    const box=e.currentTarget;
    if(e.clientX-box.getBoundingClientRect().left>=box.clientWidth)return;
    detachRef.current = { active: true, fired: false, startX: e.clientX, startY: e.clientY };
    // 拖拽期间主窗口不许切回穿透，否则光标一离开卡片就收不到移动事件
    onDraggingChange?.(true);
  };

  // 移动/抬起挂在 window 上：聊天窗一出现卡片就收成极简条，被按住的元素会卸载
  useEffect(() => {
    const handleMove = (e: PointerEvent) => {
      const drag = detachRef.current;
      if (!drag.active) return;
      if (!drag.fired) {
        if (Math.hypot(e.clientX - drag.startX, e.clientY - drag.startY) < 8) return;
        drag.fired = true;
        window.lingxi?.beginChatDrag();
      }
      window.lingxi?.chatDragMove();
    };
    const handleEnd = () => {
      const drag = detachRef.current;
      if (!drag.active) return;
      drag.active = false;
      onDraggingChange?.(false);
      if (drag.fired) window.lingxi?.endChatDrag();
    };
    window.addEventListener('pointermove', handleMove);
    window.addEventListener('pointerup', handleEnd);
    window.addEventListener('pointercancel', handleEnd);
    return () => {
      window.removeEventListener('pointermove', handleMove);
      window.removeEventListener('pointerup', handleEnd);
      window.removeEventListener('pointercancel', handleEnd);
    };
  }, [onDraggingChange]);

  const flashSavedHint = (message: string, durationMs: number) => {
    if (hintTimerRef.current) clearTimeout(hintTimerRef.current);
    setSavedHint(message);
    hintTimerRef.current = setTimeout(() => {
      hintTimerRef.current = null;
      setSavedHint('');
    }, durationMs);
  };

  useEffect(() => {
    return () => {
      if (hintTimerRef.current) clearTimeout(hintTimerRef.current);
    };
  }, []);

  const applyConfigView = (cfg: LingxiConfigView) => {
    setConfig(cfg);
    // 明文 Key 永不下发：输入框留空 + 掩码占位，留空保存即保留原 Key
    setApiKeyDraft('');
    setWorkspaceIdDraft(cfg.dashscopeWorkspaceId);
    setModelDraft(cfg.realtimeModel);
    setVoiceDraft(cfg.voice || 'Tina');
    setEndpointDraft(cfg.realtimeEndpoint);
    setAutoLaunchDraft(cfg.autoLaunch);
    setTaskVoiceFeedbackDraft(cfg.taskVoiceFeedback);
    const unlimited = cfg.voiceTokenLimit === 0;
    setVoiceUnlimitedDraft(unlimited);
    if (!unlimited) {
      setVoiceTokenLimitDraft(String(cfg.voiceTokenLimit || 4_000_000));
    }
    setTextTestEndpointDraft(cfg.textTestEndpoint || 'http://127.0.0.1:3425/v1/chat/completions');
    setTextTestModelDraft(cfg.textTestModel || 'auto/glm-5.3-flash');
    setTextTestApiKeyDraft(cfg.textTestApiKey || '');
    setHotkeyDraft(cfg.wakeWordHotkey);
  };

  useEffect(() => {
    window.lingxi?.getConfig().then(applyConfigView);
  }, []);

  useEffect(() => {
    if (showSettings) {
      window.lingxi?.getConfig().then(applyConfigView);
    }
  }, [showSettings]);

  const transcriptRef = useTranscriptScroll(snapshot, showSettings);

  const [saveError, setSaveError] = useState('');
  const persist = async (partial: Partial<LingxiConfig>) => {
    setSaveError('');
    try {
      return await window.lingxi?.saveConfig(partial);
    } catch (error) {
      const detail = String(error);
      setSaveError(detail.includes('配置读取失败') ? '未保存，请修复配置文件后重启灵犀。'
        : detail.includes('其他窗口') ? '配置已被修改，请重启灵犀后再保存。'
        : '保存失败，请检查配置目录是否可写。');
      flashSavedHint('', 0);
      return undefined;
    }
  };

  const handleSaveSettings = async () => {
    if (!window.lingxi) return;
    let nextVoiceTokenLimit = 0;
    if (!voiceUnlimitedDraft) {
      const cleaned = voiceTokenLimitDraft.replace(/[,\s_]/g, '');
      const parsed = Number(cleaned);
      if (!cleaned || !Number.isSafeInteger(parsed) || parsed <= 0) {
        setSaveError('实时语音 Token 上限需为大于 0 的整数，或勾选“不设上限”。');
        flashSavedHint('', 0);
        return;
      }
      nextVoiceTokenLimit = parsed;
    }
    const trimmedKey = apiKeyDraft.trim();
    const view = await persist({
      ...(trimmedKey ? { dashscopeApiKey: trimmedKey } : {}),
      dashscopeWorkspaceId: workspaceIdDraft.trim(),
      realtimeModel: modelDraft.trim() || 'qwen3.8-omni-flash-realtime',
      voice: voiceDraft.trim() || 'Tina',
      realtimeEndpoint: endpointDraft.trim(),
      autoLaunch: autoLaunchDraft,
      taskVoiceFeedback: taskVoiceFeedbackDraft,
      voiceTokenLimit: nextVoiceTokenLimit,
      textTestEndpoint: textTestEndpointDraft.trim() || 'http://127.0.0.1:3425/v1/chat/completions',
      textTestModel: textTestModelDraft.trim() || 'auto/glm-5.3-flash',
      textTestApiKey: textTestApiKeyDraft.trim(),
      wakeWordHotkey: hotkeyDraft.trim() || 'Alt+Shift+Space',
    });
    if (!view) return;
    applyConfigView(view);
    const pendingAutoLaunch = view.autoLaunch && !view.autoLaunchApplied;
    flashSavedHint(
      pendingAutoLaunch ? '配置已保存，开机自启将在打包安装后生效' : '已保存',
      pendingAutoLaunch ? 4000 : 1800,
    );
  };

  const handleResetVoiceUsage = async () => {
    if (!window.lingxi || resettingVoiceUsage) return;
    setResettingVoiceUsage(true);
    setSaveError('');
    try {
      const view = await window.lingxi.resetVoiceUsage();
      applyConfigView(view);
      flashSavedHint('已重置实时语音累计用量', 2200);
    } catch {
      setSaveError('重置语音用量失败，请稍后重试。');
    } finally {
      setResettingVoiceUsage(false);
    }
  };

  const handleSendTextTest = async () => {
    const text = textTestInput.trim();
    if (!window.lingxi?.sendTextTest || !text || textTestBusy) return;
    setTextTestBusy(true);
    setTextTestInput('');
    try {
      await window.lingxi.sendTextTest(text);
    } finally {
      setTextTestBusy(false);
    }
  };

  const handleClearApiKey = async () => {
    if (!window.lingxi) return;
    const view = await persist({ dashscopeApiKey: '' });
    if (!view) return;
    applyConfigView(view);
    flashSavedHint('已清除 Key', 1800);
  };

  // 头部快捷开关：任务反馈是语音播报还是只看群聊文字
  const handleToggleTaskVoice = async () => {
    if (!window.lingxi || !config) return;
    const view = await persist({ taskVoiceFeedback: !config.taskVoiceFeedback });
    if (view) applyConfigView(view);
  };

  const handleTestConnection = async () => {
    if (!window.lingxi || testingConn) return;
    setTestingConn(true);
    setConnResult(null);
    try {
      const res = await window.lingxi.testQwenConnection({
        apiKey: apiKeyDraft.trim() || undefined,
        workspaceId: workspaceIdDraft.trim(),
        endpoint: endpointDraft.trim(),
        model: modelDraft.trim() || 'qwen3.8-omni-flash-realtime',
        voice: voiceDraft.trim() || 'Tina',
      });
      setConnResult(res);
    } catch (err) {
      setConnResult({
        ok: false,
        latencyMs: 0,
        endpoint: endpointDraft.trim(),
        model: modelDraft.trim(),
        voice: voiceDraft.trim(),
        message: err instanceof Error ? err.message : String(err),
      });
    } finally {
      setTestingConn(false);
    }
  };

  const manageProject = async (action: 'add' | 'remove' | 'setActive', id?: string) => {
    const api = window.lingxi;
    if (!api || projectBusy) return;
    setProjectBusy(true);
    try {
      const path = action === 'add' ? await api.browseFolder() : undefined;
      if (action === 'add' && !path) return;
      const { view, error } = await api.manageProjects(action, path ? { path } : { id });
      applyConfigView(view);
      if (error) flashSavedHint(error, 3600);
    } finally {
      setProjectBusy(false);
    }
  };

  const envItems: { key: string; ok: boolean; label: string }[] = [
    {
      key: 'dsh',
      ok: snapshot.env.dshAvailable,
      label: snapshot.env.dshAvailable ? 'DSH' : '无 DSH',
    },
    {
      key: 'agy',
      ok: snapshot.env.agyAvailable,
      label: 'agy',
    },
    {
      key: 'codex',
      ok: Boolean(snapshot.env.codexAvailable),
      label: 'codex',
    },
    {
      key: 'kws',
      ok: snapshot.env.sherpaAvailable && snapshot.env.kwsModelReady && snapshot.env.ownerVoice!=='locked',
      label: snapshot.env.sherpaAvailable
        ? snapshot.env.kwsModelReady
          ? (snapshot.env.ownerVoice==='ready'?'本人声纹':snapshot.env.ownerVoice==='locked'?'声纹异常':'KWS')
          : '缺模型'
        : 'KWS 异常',
    },
    {
      key: 'key',
      ok: snapshot.env.dashscopeKeyConfigured,
      label: snapshot.env.dashscopeKeyConfigured ? '语音Key' : '未配Key',
    },
  ];

  // 聊天记录已拖成悬浮窗：岛只留这一排小字导航，说话按钮跟着聊天窗走（见 ChatPanel）
  const latest = snapshot.desk?.items.find(row=>row.projectId===snapshot.activeProject?.id && row.preview && !retired(row) && row.disposition!=='accepted');
  const messages=snapshot.transcripts.filter(row=>row.id!=='t0'||row.role!=='system');
  const navRow = (
    <div className="island-nav">
      {config && (
        <button className="float-chip" onClick={() => void handleToggleTaskVoice()}>
          {config.taskVoiceFeedback ? '语音播报' : '文字播报'}
        </button>
      )}
      <button
        className={`float-chip${snapshot.boardOpen ? ' lit' : ''}`}
        onClick={() => window.lingxi?.openBoard()}
      >
        看板
      </button>
      <button
        className={`float-chip${showSettings ? ' lit' : ''}`}
        onClick={() => setShowSettings((prev) => !prev)}
      >
        {showSettings ? '返回' : '设置'}
      </button>
      <button className="float-chip" onClick={() => window.lingxi?.closeChat()}>
        收回聊天
      </button>
      <button
        className="float-chip danger"
        onClick={() => window.lingxi?.quitApp()}
        title="退出灵犀"
      >
        退出
      </button>
    </div>
  );

  return (
    <div
      data-tide={snapshot.chatDetached?undefined:night?'night':'day'}
      className={`island-card interactive-zone liquid-glass${snapshot.chatDetached ? ' island-minimal' : ''}${
        showSettings ? ' settings-open' : ''
      }${snapshot.pendingApproval || snapshot.resumePreview ? ' decision-open' : ''}${
        working ? ' is-working' : ''
      }`}
    >
      {snapshot.chatDetached ? (
        navRow
      ) : (
        <>
      <span className="tide-sweep" aria-hidden="true" ref={sweep}/>
      <div
        className="island-header"
        onPointerDown={handleHeaderPointerDown}
        onPointerMove={handleHeaderPointerMove}
        onPointerUp={handleHeaderPointerUp}
        onPointerCancel={handleHeaderPointerUp}
      >
        <div className="island-title-group">
          <div className="island-identity">
            <span className="island-project" title={snapshot.activeProject?.name}><Folder size={15}/><b>{snapshot.activeProject?.name || '灵犀'}</b></span>
            {snapshot.appVersion && (
              <small className="island-version" title={`灵犀完整版本 ${snapshot.appVersion}`}>
                v{snapshot.appVersion.replace(/-assistant\.(\d+)$/, '.$1')}
              </small>
            )}
          </div>
          <span className={`state-badge state-${snapshot.orbState}`}>{STATE_LABELS[snapshot.orbState]}</span>
        </div>
        <nav className="reef-tools" aria-label="灵犀快捷操作">
        <button title={config?.taskVoiceFeedback?'语音播报已开，点击切换到文字':'文字播报中，点击开启语音'} disabled={!config} aria-label="语音播报" aria-pressed={!!config?.taskVoiceFeedback} onClick={()=>void handleToggleTaskVoice()}>
          <svg viewBox="0 0 40 36" aria-hidden="true">{[6,13,21,12,26,15,7].map((h,i)=>
            <path className="reef-bar" key={i} style={{animationDelay:-i*.21+'s'}} d={`M${5+i*5} ${18-h/2}v${h}`}/>)}</svg>
        </button>
        <button title="工作台" aria-label="工作台" onClick={()=>window.lingxi?.openBoard()}>
          <svg viewBox="0 0 40 36" aria-hidden="true"><rect x="5" y="5" width="30" height="26" rx="5"/><path d="M11 12v12m6-12v7m6-7v11m6-11v4"/><circle className="reef-point reef-scan" cx="29" cy="23" r="2.3"/></svg>
        </button>
        <button title="独立对话窗口" aria-label="独立对话窗口" onClick={()=>window.lingxi?.openChat()}>
          <svg viewBox="0 0 40 36" aria-hidden="true"><path d="M14 6h12a10 10 0 010 20h-7l-8 6 1-6A10 10 0 0114 6Z"/>{[13,20,27].map((x,i)=><circle key={x} className="reef-point reef-type" style={{animationDelay:i*.18+'s'}} cx={x} cy="16" r="1.8"/>)}</svg>
        </button>
        <button title={showSettings?'返回':'设置'} aria-label="设置" aria-pressed={showSettings} onClick={()=>setShowSettings(prev=>!prev)}>
          <svg viewBox="0 0 40 36" aria-hidden="true"><path d="M5 9h30M5 18h30M5 27h30"/><circle cx="14" cy="9" r="3"/><circle className="reef-point reef-switch" cx="26" cy="18" r="3.4"/><circle cx="17" cy="27" r="3"/></svg>
        </button>
        </nav>
        <div className="island-header-actions">
          <button className="tide-toggle" title={night?'切换到日间':'切换到夜间'} aria-label="夜间外观" aria-pressed={night} onClick={switchTint}>{night?<Sun/>:<Moon/>}</button>
          <button title="退出灵犀" aria-label="退出灵犀" className="exit" onClick={()=>window.lingxi?.quitApp()}><Power/></button>
          <button title="收起" aria-label="收起" onClick={onCollapse}><ChevronUp/></button>
        </div>
      </div>
      <div className="env-strip">
        {envItems.map((item) => (
          <span className="env-item" key={item.key}>
            <span className={`dot ${item.ok ? 'ok' : 'warn'}`} />
            {item.label}
          </span>
        ))}
      </div>

      {showSettings && snapshot.memoryStats && <MemoryWatermark stats={snapshot.memoryStats} />}

      {saveError && <div role="alert" className="error-banner">{saveError}</div>}
      {snapshot.lastError && <div className="error-banner">{snapshot.lastError}</div>}

      {(() => {
        const safeBrief = sanitizeBriefForUi(snapshot.env?.brief);
        const autoOpen = shouldShowEnvOnboarding(safeBrief, config?.envSetupSkipped);
        const showCard = Boolean(safeBrief && (autoOpen || showEnvCheck));
        const degText = buildDegradationSummary(safeBrief);
        const handleRecheck = async () => {
          if (!window.lingxi) return;
          setEnvBusy(true);
          try {
            await window.lingxi.checkEnvironment();
          } finally {
            setEnvBusy(false);
          }
        };
        const handlePick = async (brain: 'codex' | 'agy') => {
          if (!window.lingxi?.pickBrainPath) return;
          setEnvBusy(true);
          try {
            await window.lingxi.pickBrainPath(brain);
          } catch (err) {
            setSaveError(err instanceof Error ? err.message : '选择路径失败');
          } finally {
            setEnvBusy(false);
          }
        };
        const handleSkip = async () => {
          setEnvBusy(true);
          try {
            const next = await persist({ envSetupSkipped: true });
            if (next) applyConfigView(next);
            setShowEnvCheck(false);
          } finally {
            setEnvBusy(false);
          }
        };
        return (
          <>
            {showCard && safeBrief && (
              <EnvSetupCard
                brief={safeBrief}
                busy={envBusy}
                isManualOpen={showEnvCheck && !autoOpen}
                onRecheck={() => void handleRecheck()}
                onPickBrainPath={(brain) => void handlePick(brain)}
                onSkip={() => void handleSkip()}
                onClose={() => setShowEnvCheck(false)}
              />
            )}
            {!showCard && degText && (
              <div
                role="status"
                className="resume-warn"
                style={{
                  display: 'flex',
                  alignItems: 'center',
                  justifyContent: 'space-between',
                  gap: '8px',
                  fontSize: '11px',
                  margin: '4px 0',
                }}
              >
                <span>{degText}</span>
                <button
                  type="button"
                  className="mini-btn"
                  style={{ whiteSpace: 'nowrap', flexShrink: 0 }}
                  onClick={() => setShowEnvCheck(true)}
                >
                  环境体检
                </button>
              </div>
            )}
          </>
        );
      })()}

      {snapshot.resumePreview && (
        <div
          className={`resume-card decision-amber${
            snapshot.resumePreview.blockers.length ? ' resume-blocked' : ''
          }`}
        >
          <div className="resume-title">
            {snapshot.resumePreview.blockers.length ? '确认续做（有变更需注意）' : '确认续做'}
          </div>
          <div className="resume-body">{snapshot.resumePreview.title}</div>
          {snapshot.resumePreview.messages.map((message) => (
            <div className="resume-warn" key={message}>
              {message}
            </div>
          ))}
          <div className="resume-actions">
            <button
              className="primary-btn"
              onClick={() => void window.lingxi?.confirmResume(snapshot.resumePreview!.cardId)}
            >
              确认派单
            </button>
            <button className="secondary-btn" onClick={() => void window.lingxi?.dismissResume()}>
              先不做
            </button>
          </div>
          <div className="decision-keys">
            <span className="decision-key">Y</span>
            <span className="decision-key">Enter</span>
            <span>确认</span>
            <span className="decision-key">N</span>
            <span className="decision-key">Esc</span>
            <span>取消</span>
          </div>
        </div>
      )}

      {snapshot.pendingApproval && (
        <div className="approval-card decision-amber">
          <div className="approval-title">待你确认（高风险操作）</div>
          <div className="approval-body">{snapshot.pendingApproval.actionSummary}</div>
          <div className="approval-actions">
            <button
              className="primary-btn"
              onClick={() => void window.lingxi?.respondApproval(true)}
            >
              批准执行
            </button>
            <button
              className="secondary-btn"
              onClick={() => void window.lingxi?.respondApproval(false)}
            >
              拒绝
            </button>
          </div>
          <div className="decision-keys">
            <span className="decision-key">Y</span>
            <span className="decision-key">Enter</span>
            <span>放行</span>
            <span className="decision-key">N</span>
            <span className="decision-key">Esc</span>
            <span>拦截</span>
          </div>
        </div>
      )}

      {snapshot.activeTask &&
        (snapshot.activeTask.status === 'running' ||
          snapshot.activeTask.status === 'awaiting_approval') && (
          <div className="task-banner">
            <div className="task-banner-info">
              <span className="task-banner-project">{snapshot.activeTask.projectName}</span>
              <span className="task-banner-progress">{snapshot.desk?.items.find(r=>r.id===snapshot.activeTask?.taskId)?.message??snapshot.activeTask.progressText}</span>
            </div>
            <button className="icon-btn" onClick={() => void window.lingxi?.cancelTask()}>
              取消
            </button>
          </div>
        )}

      {snapshot.dispatchStatus?.text && !snapshot.dispatchInterrupt && (
        <div className="task-banner" style={{ opacity: 0.85, fontSize: 12 }} aria-live="polite">
          <div className="task-banner-info">
            <span className="task-banner-progress">{snapshot.dispatchStatus.text}</span>
          </div>
        </div>
      )}

      {snapshot.dispatchInterrupt && (
        <div className="approval-card" role="alert">
          <div className="approval-title">{snapshot.dispatchInterrupt.title}</div>
          <div className="approval-body">{snapshot.dispatchInterrupt.summary}</div>
          <div className="approval-actions">
            <button
              className="tb-primary-btn"
              onClick={() =>
                void window.lingxi?.dispatchDecision?.({
                  cardId: snapshot.dispatchInterrupt?.cardId,
                  projectId: snapshot.dispatchInterrupt?.projectId,
                  subtaskId: snapshot.dispatchInterrupt?.subtaskId,
                  decision: 'accept',
                })
              }
            >
              通过
            </button>
            <button
              className="secondary-btn"
              onClick={() =>
                void window.lingxi?.dispatchDecision?.({
                  cardId: snapshot.dispatchInterrupt?.cardId,
                  projectId: snapshot.dispatchInterrupt?.projectId,
                  subtaskId: snapshot.dispatchInterrupt?.subtaskId,
                  decision: 'rework',
                  feedback: '用户要求返工修正',
                })
              }
            >
              返工
            </button>
          </div>
        </div>
      )}

      <div
        ref={transcriptRef}
        className="transcript-box transcript-list transcript-main" aria-label="最近聊天" title="拖动名字或时间可分离对话，划选正文可复制"
        onPointerDown={handleTranscriptPointerDown}
      >
        {messages.length === 0
          ? <span className="empty-chat">还没有对话，点「开始对话」和我说话。</span>
          : messages.map((item) => (
              <div key={item.id} className={`transcript-line ${item.role}`}>
                <span className="transcript-time">{formatClock(item.timestamp)}</span>
                <span className="transcript-speaker">{speakerOf(item)}</span>
                <span className="chat-content">{item.text}</span>
                {!item.final && <span className="transcript-caret">…</span>}
              </div>
            ))}
      </div>

      {!showSettings && latest && !snapshot.pendingApproval && !snapshot.resumePreview &&
        <div className="island-latest">

          <div><small>{decisionLabel(latest)}</small><b title={latest.title}>{taskTitle(latest)}</b></div>
          <button className="float-chip" onClick={()=>void window.lingxi?.deskAction({type:'preview',id:latest.id}).then(reply=>{if(!reply.ok)setPreviewIssue(reply.message)})}>
            {latest.state==='verified'?'打开成品':'打开试用版'} <ArrowUpRight size={15}/>
          </button>
          <button className="float-chip" onClick={()=>void window.lingxi?.deskAction({type:'report',id:latest.id})} title="看报告" aria-label="看报告"><FileText size={16}/></button>
        </div>}
      {previewIssue&&<div role="status" className="resume-warn">{previewIssue}</div>}
      <div style={{ display: 'flex', gap: '6px', alignItems: 'center', margin: '6px 0 4px' }}>
        <input
          type="text"
          className="text-input"
          style={{ flex: 1, fontSize: '12px', padding: '6px 10px' }}
          disabled={textTestBusy}
          value={textTestInput}
          placeholder="文字测试（0语音额度）：如 解释一下 / 翻译一下 / 打开QQ"
          onChange={(e) => setTextTestInput(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.nativeEvent.isComposing) {
              e.preventDefault();
              void handleSendTextTest();
            }
          }}
        />
        <button
          type="button"
          className="secondary-btn"
          style={{ whiteSpace: 'nowrap', padding: '6px 12px', fontSize: '12px' }}
          disabled={textTestBusy || !textTestInput.trim()}
          onClick={() => void handleSendTextTest()}
        >
          {textTestBusy ? '处理中...' : '发送'}
        </button>
      </div>
      <VoiceControls optical snapshot={snapshot} onBeforeVoiceStart={onBeforeVoiceStart} />
        </>
      )}

      {showSettings && config && (
        <div className="settings-panel">
          <label className="field-label">项目白名单（灵犀只在这些目录里改代码）</label>
          {(config.projects.length ?? 0) === 0 ? (
            <div className="field-hint">
              还没有项目：先添加一个目录，灵犀才有地方派单改代码。语音里说目录名即可切换。
            </div>
          ) : (
            config.projects.map((p) => (
              <div className="project-row" key={p.id}>
                <span className={`project-name${p.id === config.activeProjectId ? ' active' : ''}`}>{p.name}</span>
                <span className="project-path" title={p.path}>
                  {p.path}
                </span>
                {p.id !== config.activeProjectId && (
                  <button
                    className="mini-btn"
                    disabled={projectBusy}
                    onClick={() => void manageProject('setActive', p.id)}
                  >
                    设为当前
                  </button>
                )}
                <button
                  className="mini-btn"
                  disabled={projectBusy}
                  onClick={() => void manageProject('remove', p.id)}
                >
                  删除
                </button>
              </div>
            ))
          )}
          <div className="project-add-row" style={{ gap: '6px' }}>
            <button className="secondary-btn" disabled={projectBusy} onClick={() => void manageProject('add')}>
              添加项目目录…
            </button>
            <button
              type="button"
              className="secondary-btn"
              onClick={() => {
                setShowEnvCheck(true);
                setShowSettings(false);
              }}
            >
              环境体检 / 引导
            </button>
          </div>
          <label className="field-label">
            DashScope API Key
            {config?.hasDashscopeApiKey && (
              <span className="field-hint">已配置 {config.dashscopeApiKeyMasked}，留空保存则保持不变</span>
            )}
            <input
              type="password"
              className="text-input"
              value={apiKeyDraft}
              placeholder={config?.hasDashscopeApiKey ? '输入新 Key 以替换' : 'sk-...'}
              onChange={(e) => setApiKeyDraft(e.target.value)}
            />
          </label>
          {config?.hasDashscopeApiKey && (
            <button className="secondary-btn clear-key-btn" onClick={() => void handleClearApiKey()}>
              清除已保存的 Key
            </button>
          )}
          <label className="field-label">
            Workspace ID（百炼业务空间 ID，可选）
            <input
              type="text"
              className="text-input"
              value={workspaceIdDraft}
              placeholder="留空走通用北京端点，填了自动切专属域名"
              onChange={(e) => setWorkspaceIdDraft(e.target.value)}
            />
          </label>
          <div className="settings-row-2col">
            <label className="field-label">
              实时语音模型
              <input
                type="text"
                className="text-input"
                value={modelDraft}
                onChange={(e) => setModelDraft(e.target.value)}
              />
            </label>
            <label className="field-label">
              默认音色
              <input
                type="text"
                className="text-input"
                value={voiceDraft}
                placeholder="Tina"
                onChange={(e) => setVoiceDraft(e.target.value)}
              />
            </label>
          </div>
          {(() => {
            const used = config.voiceTokenUsed ?? 0;
            const limit = config.voiceTokenLimit ?? 4_000_000;
            const pct = config.voiceTokenPausePercent ?? 90;
            const pauseAt = limit > 0 ? Math.max(1, Math.floor((limit * pct) / 100)) : 0;
            const pausedNow = limit > 0 && used >= pauseAt;
            return (
              <>
                <label className="field-label">
                  实时语音累计 Token 上限
                  <span className="field-hint">
                    {limit === 0
                      ? `当前累计已用 ${used.toLocaleString('en-US')} tokens（当前不设上限）`
                      : `当前累计已用 ${used.toLocaleString('en-US')} / ${limit.toLocaleString('en-US')} tokens（${pct}% 预警暂停线：${pauseAt.toLocaleString('en-US')}）`}
                  </span>
                  {pausedNow && (
                    <span className="field-hint" style={{ color: '#e5484d' }}>
                      已达到预警暂停线：可调高上限、勾选下方“不设上限”后保存，或直接重置已用量。
                    </span>
                  )}
                  <div style={{ display: 'flex', gap: '8px', alignItems: 'center' }}>
                    <input
                      type="text"
                      inputMode="numeric"
                      className="text-input"
                      style={{ flex: 1 }}
                      disabled={voiceUnlimitedDraft}
                      value={voiceUnlimitedDraft ? '不设上限' : voiceTokenLimitDraft}
                      placeholder="例如 4000000 或 10000000"
                      onChange={(e) => setVoiceTokenLimitDraft(e.target.value)}
                    />
                    <button
                      type="button"
                      className="secondary-btn"
                      disabled={resettingVoiceUsage}
                      onClick={() => void handleResetVoiceUsage()}
                    >
                      {resettingVoiceUsage ? '重置中...' : '重置已用量'}
                    </button>
                  </div>
                </label>
                <label className="checkbox-row">
                  <span>实时语音不设 Token 上限（仅统计用量，不自动暂停通话）</span>
                  <input
                    type="checkbox"
                    checked={voiceUnlimitedDraft}
                    onChange={(e) => setVoiceUnlimitedDraft(e.target.checked)}
                  />
                </label>
              </>
            );
          })()}
          <label className="field-label">
            自定义 Endpoint（可选，支持新加坡等地域）
            <input
              type="text"
              className="text-input"
              value={endpointDraft}
              placeholder="wss://dashscope.aliyuncs.com/api-ws/v1/realtime?model=..."
              onChange={(e) => setEndpointDraft(e.target.value)}
            />
          </label>
          <label className="field-label">
            本地文字测试 HTTP 接口（如本机 Magpie，0 实时语音额度）
            <input
              type="text"
              className="text-input"
              value={textTestEndpointDraft}
              placeholder="http://127.0.0.1:3425/v1/chat/completions"
              onChange={(e) => setTextTestEndpointDraft(e.target.value)}
            />
          </label>
          <div className="settings-row-2col">
            <label className="field-label">
              文字测试模型
              <input
                type="text"
                className="text-input"
                value={textTestModelDraft}
                placeholder="auto/glm-5.3-flash"
                onChange={(e) => setTextTestModelDraft(e.target.value)}
              />
            </label>
            <label className="field-label">
              文字测试 Key（可选）
              <input
                type="password"
                className="text-input"
                value={textTestApiKeyDraft}
                placeholder="本机免鉴权可留空"
                onChange={(e) => setTextTestApiKeyDraft(e.target.value)}
              />
            </label>
          </div>
          <label className="field-label">
            唤醒热键（Electron 快捷键写法，如 Alt+Shift+Space；注册失败会在上方提示，可在此更换）
            <input
              type="text"
              className="text-input"
              value={hotkeyDraft}
              onChange={(e) => setHotkeyDraft(e.target.value)}
            />
          </label>
          <label className="checkbox-row">
            <span>Windows 登录开机自启</span>
            <input
              type="checkbox"
              checked={autoLaunchDraft}
              onChange={(e) => setAutoLaunchDraft(e.target.checked)}
            />
          </label>
          <label className="checkbox-row">
            <span>任务完成时语音播报（关闭则只在群聊里看文字）</span>
            <input
              type="checkbox"
              checked={taskVoiceFeedbackDraft}
              onChange={(e) => setTaskVoiceFeedbackDraft(e.target.checked)}
            />
          </label>
          {autoLaunchDraft && config && !config.autoLaunchApplied && (
            <div className="field-hint">
              当前为开发态/未打包：开机自启配置会保存，但要在打包安装后才生效
            </div>
          )}
          <div className="settings-foot">
            <span className="settings-saved">{savedHint}</span>
            <div className="settings-foot-actions">
              <button
                className="secondary-btn"
                disabled={testingConn}
                onClick={() => void handleTestConnection()}
              >
                {testingConn ? '测试中...' : '测试连通'}
              </button>
              <button className="primary-btn" onClick={() => void handleSaveSettings()}>
                保存配置
              </button>
            </div>
          </div>
          {connResult && (
            <div className={`conn-result ${connResult.ok ? 'ok' : 'err'}`}>
              {connResult.ok ? '✅ ' : '❌ '}
              {connResult.message}
            </div>
          )}
        </div>
      )}
    </div>
  );
};
