import { GlassLens } from '../vendor/liquid-glass/glass-lens';
import {Mic} from 'lucide-react';
import React, { useEffect, useRef, useState } from 'react';
import type { LingxiSnapshot, VoiceInputMode } from '../../shared/types';

interface VoiceControlsProps {
  optical?: boolean;
  snapshot: LingxiSnapshot;
  /** 开麦前先把播放管线热起来（只有主窗口有音频引擎，聊天窗没有就跳过） */
  onBeforeVoiceStart?: () => void;
}

/** 三档模式：自由说（自动断句）/ 按住说（手动收尾）/ 口令结束（蓄水池）。 */
const MODES: Array<{ id: VoiceInputMode; label: string; hint: string }> = [
  { id: 'vad', label: '自由说', hint: '自动断句，说完就答' },
  { id: 'ptt', label: '按住说', hint: '按住 Space 说话，松开发送' },
  { id: 'cue', label: '口令结束', hint: '只转写不回答，说「完成了」才提交整段指令' },
];

/**
 * 三枚语音标签 + 按住说话条 + 蓄水草稿条：岛内嵌聊天区与拖出去的聊天窗共用同一份，
 * 说话按钮永远跟着对话内容走，谁渲染它谁接管空格键。
 */
export const VoiceControls: React.FC<VoiceControlsProps> = ({ snapshot, onBeforeVoiceStart, optical }) => {
  const [voiceBusy, setVoiceBusy] = useState(false);
  const pttKeyHeldRef = useRef(false);

  const sessionActive = snapshot.voiceState !== 'STANDBY' && snapshot.voiceState !== 'ERROR';
  const mode: VoiceInputMode = snapshot.voiceInputMode ?? (snapshot.pttMode ? 'ptt' : 'vad');
  const pttMode = mode === 'ptt';
  const cueMode = mode === 'cue';
  const pttHolding = Boolean(snapshot.pttHolding);
  const cueDraft = (snapshot.cueDraft ?? '').trim();

  const handleVoice = async (action: () => Promise<unknown>) => {
    setVoiceBusy(true);
    try {
      await action();
    } finally {
      setVoiceBusy(false);
    }
  };

  const handleStopVoice = () => {
    const api = window.lingxi;
    if (!api) return Promise.resolve();
    return handleVoice(() => api.stopVoiceSession());
  };

  const handleStartVoice = () => {
    const api = window.lingxi;
    if (!api) return;
    onBeforeVoiceStart?.();
    void handleVoice(() => api.startVoiceSession({}));
  };

  const handleSelectMode = (next: VoiceInputMode) => {
    if (next === mode) return;
    const api = window.lingxi;
    if (api?.setVoiceInputMode) {
      void api.setVoiceInputMode(next);
    } else {
      void api?.setPttMode?.(next === 'ptt');
    }
  };

  const handlePttDown = (e?: React.PointerEvent<HTMLButtonElement>) => {
    const api = window.lingxi;
    if (!api) return;
    if (e) {
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore pointer capture error
      }
    }
    onBeforeVoiceStart?.();
    void api.pttStart?.();
  };

  const handlePttUp = () => {
    void window.lingxi?.pttStop?.();
  };

  const handleCommitCue = () => {
    void window.lingxi?.commitCueDraft?.();
  };

  const handleClearCue = () => {
    void window.lingxi?.clearCueDraft?.();
  };

  // 键盘「按住空格说话、松开即发送」：仅在按住说话模式且焦点不在输入框时生效
  useEffect(() => {
    if (!pttMode) {
      pttKeyHeldRef.current = false;
      return;
    }
    const isTypingTarget = (target: EventTarget | null) => {
      const el = target as HTMLElement | null;
      if (!el) return false;
      const tag = el.tagName;
      return tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || el.isContentEditable;
    };
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || e.repeat || e.ctrlKey || e.altKey || e.metaKey) return;
      if (isTypingTarget(e.target)) return;
      e.preventDefault();
      if (pttKeyHeldRef.current) return;
      pttKeyHeldRef.current = true;
      onBeforeVoiceStart?.();
      void window.lingxi?.pttStart?.();
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code !== 'Space' || !pttKeyHeldRef.current) return;
      e.preventDefault();
      pttKeyHeldRef.current = false;
      void window.lingxi?.pttStop?.();
    };
    const onBlur = () => {
      if (!pttKeyHeldRef.current) return;
      pttKeyHeldRef.current = false;
      void window.lingxi?.pttStop?.();
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    window.addEventListener('blur', onBlur);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
      window.removeEventListener('blur', onBlur);
    };
  }, [pttMode, onBeforeVoiceStart]);

  return (
    <div className="voice-controls">
      <div className="voice-seg" data-glass-host={optical || undefined} role={optical?'radiogroup':'group'} aria-label="语音输入模式"
        onKeyDown={e=>{
          if (!optical || !['ArrowLeft','ArrowRight','ArrowUp','ArrowDown'].includes(e.key)) return;
          e.preventDefault();
          const delta=['ArrowLeft','ArrowUp'].includes(e.key)?-1:1;
          const i=(MODES.findIndex(item=>item.id===mode)+delta+MODES.length)%MODES.length;
          const button=e.currentTarget.querySelectorAll('button')[i];
          button.focus();
          button.click();
        }}>
        {optical && <GlassLens value={mode}/>}
        {MODES.map((item) => (
          <button
            key={item.id}
            className={`voice-seg-btn${mode === item.id ? ' active' : ''}`}
            role={optical?'radio':undefined}
            aria-checked={optical?mode===item.id:undefined}
            tabIndex={optical && mode!==item.id?-1:0}
            aria-pressed={optical?undefined:mode===item.id}
            title={item.hint}
            onClick={() => handleSelectMode(item.id)}
          >
            {optical && mode===item.id && <span data-glass-highlight className="tide-lens" aria-hidden/>}
            <span>{item.label}</span>
          </button>
        ))}
      </div>
      {pttMode ? (
        <div className="voice-cta-group">
          <button
            className={`primary-btn ptt-hold-btn ${pttHolding ? 'holding' : ''}`}
            disabled={voiceBusy}
            onPointerDown={handlePttDown}
            onPointerUp={handlePttUp}
            onPointerCancel={handlePttUp}
            onLostPointerCapture={handlePttUp}
          >
            {pttHolding ? '松开发送…' : '按住说话 / Space'}
          </button>
          {sessionActive && (
            <button className="secondary-btn" disabled={voiceBusy} onClick={() => void handleStopVoice()}>
              挂断
            </button>
          )}
        </div>
      ) : cueMode ? (
        <div className="voice-cta-group">
          {sessionActive ? (
            <button className="secondary-btn" disabled={voiceBusy} onClick={() => void handleStopVoice()}>
              挂断
            </button>
          ) : (
            <button className="primary-btn" disabled={voiceBusy} onClick={handleStartVoice}>
              <Mic size={15}/> 开始对话
            </button>
          )}
        </div>
      ) : sessionActive ? (
        <button className="secondary-btn" disabled={voiceBusy} onClick={() => void handleStopVoice()}>
          挂断
        </button>
      ) : (
        <button className="primary-btn" disabled={voiceBusy} onClick={handleStartVoice}>
          <Mic size={15}/> 开始对话
        </button>
      )}
      {cueMode && (cueDraft.length > 0 || snapshot.cuePending) && (
        <div className="cue-draft-bar" role="status" aria-live="polite">
          <span className="cue-draft-label">蓄水中</span>
          <span className="cue-draft-text" title={cueDraft}>
            {cueDraft || '（已录到一段，等待后续或结束口令）'}
          </span>
          <button
            className="cue-draft-btn"
            disabled={!cueDraft}
            onClick={handleCommitCue}
            title="立即把整段草稿作为一条指令提交"
          >
            提交
          </button>
          <button
            className="cue-draft-btn"
            disabled={!cueDraft}
            onClick={handleClearCue}
            title="清空草稿，不派单"
          >
            清空
          </button>
        </div>
      )}
    </div>
  );
};
