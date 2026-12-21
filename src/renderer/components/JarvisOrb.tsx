import {getGlassEngine} from '../vendor/liquid-glass/engine';
import {Dolphin} from './Dolphin';
import React, { useEffect, useRef, useState } from 'react';
import type { OrbVisualState } from '../../shared/types';

interface JarvisOrbProps {
  state: OrbVisualState;
  audioEnergy?: number;
  /** 点球本体：开麦 / 挂断。球是唯一的语音入口。 */
  onMicToggle: () => void;
  /** 点球以外的药丸区域：展开/收起灵动岛。 */
  onToggleExpand: () => void;
  onDraggingChange?: (dragging: boolean) => void;
  /** 药丸中部状态短标签 */
  statusLabel?: string;
  /** 药丸中部项目名（可空） */
  projectName?: string | null;
  /** 灵动岛是否展开，决定右侧箭头方向 */
  expanded?: boolean;
  /** 语音会话活跃（LISTENING/SPEAKING/GREETING）：药丸形变为双行实时条 */
  speaking?: boolean;
  /** 正在干活（语音会话 / 任务在跑 / 等你批准）：边缘流光流动，否则静止 */
  working?: boolean;
  /** 双行条上行：最新用户 ASR 识别句 */
  asrText?: string;
  /** 双行条下行：最新 AI 回复句 */
  replyText?: string;
  /** 运行中任务的开始时间戳；null 表示没有运行中的任务，不显示计时 */
  taskStartedAt?: number | null;
  /** 右端热键微标 */
  hotkeyHint?: string;
  /** 双行条右侧挂断按钮 */
  onHangup?: () => void;
}

interface Palette {
  core: [number, number, number];
  ring: [number, number, number];
  glow: [number, number, number];
  pulseSpeed: number;
  waveAmp: number;
  orbitSpeed: number;
}

const PALETTES: Record<OrbVisualState, Palette> = {
  STANDBY: {
    core: [228, 228, 232],
    ring: [161, 161, 170],
    glow: [82, 82, 91],
    pulseSpeed: 1.4,
    waveAmp: 1.5,
    orbitSpeed: 0.45,
  },
  LISTENING: {
    core: [255, 255, 255],
    ring: [212, 212, 216],
    glow: [113, 113, 122],
    pulseSpeed: 3.4,
    waveAmp: 4.8,
    orbitSpeed: 1.35,
  },
  SPEAKING: {
    core: [255, 255, 255],
    ring: [228, 228, 231],
    glow: [148, 163, 184],
    pulseSpeed: 4.2,
    waveAmp: 5.5,
    orbitSpeed: 1.65,
  },
  WORKING_SILENT: {
    core: [134, 239, 172],
    ring: [89, 212, 153],
    glow: [39, 166, 108],
    pulseSpeed: 2.2,
    waveAmp: 2.2,
    orbitSpeed: 2.8,
  },
  AWAITING_APPROVAL: {
    core: [251, 191, 36],
    ring: [245, 158, 11],
    glow: [217, 119, 6],
    pulseSpeed: 4.8,
    waveAmp: 3.6,
    orbitSpeed: 1.9,
  },
  ERROR: {
    core: [248, 113, 113],
    ring: [239, 68, 68],
    glow: [185, 28, 28],
    pulseSpeed: 6.2,
    waveAmp: 4.0,
    orbitSpeed: 2.4,
  },
};

/** 平时态呼吸光点画布边长（CSS px） */
const ORB_SIZE_IDLE = 24;
/** 说话态声纹左侧光点画布边长（CSS px） */
const ORB_SIZE_SPEAKING = 30;

function rgba(rgb: [number, number, number], alpha: number): string {
  return `rgba(${rgb[0]}, ${rgb[1]}, ${rgb[2]}, ${alpha})`;
}

/** 运行中任务的秒表：只在有 startedAt 时每秒自增，避免父层反复 setState */
function useElapsedSeconds(startedAt: number | null | undefined): number | null {
  const [elapsed, setElapsed] = useState<number | null>(() =>
    startedAt ? Math.max(0, Math.floor((Date.now() - startedAt) / 1000)) : null,
  );

  // Warm the shared shader after the pet's first paint, before the first hover.
  useEffect(() => {
    const timer = window.setTimeout(() => getGlassEngine(), 850);
    return () => window.clearTimeout(timer);
  }, []);
  useEffect(() => {
    if (!startedAt) {
      setElapsed(null);
      return;
    }
    const tick = () => setElapsed(Math.max(0, Math.floor((Date.now() - startedAt) / 1000)));
    tick();
    const timer = setInterval(tick, 1000);
    return () => clearInterval(timer);
  }, [startedAt]);

  return elapsed;
}

export const JarvisOrb: React.FC<JarvisOrbProps> = ({
  state,
  audioEnergy = 0,
  onMicToggle,
  onToggleExpand,
  onDraggingChange,
  statusLabel,
  projectName,
  expanded = false,
  speaking = false,
  working = false,
  asrText,
  replyText,
  taskStartedAt = null,
  hotkeyHint = 'Alt+Shift+Space',
  onHangup,
}) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const stateRef = useRef<OrbVisualState>(state);
  const energyRef = useRef<number>(audioEnergy);
  const dragRef = useRef<{
    dragging: boolean;
    startX: number;
    startY: number;
    moved: boolean;
    onMic: boolean;
  }>({
    dragging: false,
    startX: 0,
    startY: 0,
    moved: false,
    onMic: false,
  });

  stateRef.current = state;
  energyRef.current = audioEnergy;

  const orbSize = speaking ? ORB_SIZE_SPEAKING : ORB_SIZE_IDLE;
  const elapsedSec = useElapsedSeconds(taskStartedAt);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const size = orbSize;
    const dpr = window.devicePixelRatio || 1;
    canvas.width = size * dpr;
    canvas.height = size * dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.scale(dpr, dpr);

    const cx = size / 2;
    const cy = size / 2;
    const baseR = size * 0.225;
    const haloR = size * 0.47;

    let rafId = 0;
    const startTime = performance.now();

    const render = (now: number) => {
      const t = (now - startTime) / 1000;
      const palette = PALETTES[stateRef.current];
      const energyBoost = Math.min(1, energyRef.current) * 2.4;

      ctx.clearRect(0, 0, size, size);
      const breath = Math.sin(t * palette.pulseSpeed) * 0.5 + 0.5;
      const radius = baseR + breath * (size * 0.085) + energyBoost * 0.4;

      // 1. 外层柔光晕
      const glowGrad = ctx.createRadialGradient(cx, cy, radius * 0.4, cx, cy, haloR);
      glowGrad.addColorStop(0, rgba(palette.core, 0.65));
      glowGrad.addColorStop(0.55, rgba(palette.glow, 0.28 + breath * 0.14));
      glowGrad.addColorStop(1, rgba(palette.glow, 0));
      ctx.fillStyle = glowGrad;
      ctx.beginPath();
      ctx.arc(cx, cy, haloR, 0, Math.PI * 2);
      ctx.fill();

      // 1b. 呼吸外环：随呼吸一涨一收，让「它在喘气」肉眼可见
      ctx.beginPath();
      ctx.arc(cx, cy, radius + size * (0.07 + breath * 0.13), 0, Math.PI * 2);
      ctx.strokeStyle = rgba(palette.ring, 0.16 + breath * 0.36);
      ctx.lineWidth = 1;
      ctx.stroke();

      // 2. 声波 / 能量有机外环
      ctx.save();
      ctx.beginPath();
      const segments = 36;
      for (let i = 0; i <= segments; i++) {
        const theta = (i / segments) * Math.PI * 2;
        const ripple =
          Math.sin(theta * 5 + t * palette.pulseSpeed * 1.6) *
          (palette.waveAmp * (0.45 + breath * 0.55) + energyBoost);
        const r = radius + size * 0.045 + ripple * 0.22;
        const px = cx + Math.cos(theta) * r;
        const py = cy + Math.sin(theta) * r;
        if (i === 0) ctx.moveTo(px, py);
        else ctx.lineTo(px, py);
      }
      ctx.closePath();
      ctx.strokeStyle = rgba(palette.ring, 0.68 + breath * 0.25);
      ctx.lineWidth = 1.2;
      ctx.stroke();
      ctx.restore();

      // 3. 后台工作双轨脉冲光环
      if (stateRef.current === 'WORKING_SILENT') {
        for (let idx = 0; idx < 2; idx++) {
          const angleStart = t * palette.orbitSpeed * (idx === 0 ? 1 : -0.8) + idx * Math.PI;
          ctx.beginPath();
          ctx.arc(cx, cy, radius + size * 0.09 + idx * 2, angleStart, angleStart + Math.PI * 0.65);
          ctx.strokeStyle = rgba(palette.ring, 0.9 - idx * 0.2);
          ctx.lineWidth = 1.6;
          ctx.lineCap = 'round';
          ctx.stroke();
        }
      }

      // 4. 核心能量球体
      const coreGrad = ctx.createRadialGradient(cx - 1.5, cy - 2, 0.8, cx, cy, radius);
      coreGrad.addColorStop(0, 'rgba(248, 250, 252, 0.96)');
      coreGrad.addColorStop(0.42, rgba(palette.core, 0.92));
      coreGrad.addColorStop(1, rgba(palette.glow, 0.88));
      ctx.fillStyle = coreGrad;
      ctx.beginPath();
      ctx.arc(cx, cy, radius, 0, Math.PI * 2);
      ctx.fill();

      rafId = requestAnimationFrame(render);
    };

    rafId = requestAnimationFrame(render);
    return () => cancelAnimationFrame(rafId);
  }, [orbSize]);

  const handlePointerDown = (e: React.PointerEvent<HTMLDivElement>) => {
    // 只认左键：右键/中键按下不进入拖拽，也不会在抬起时触发唤醒
    if (e.button !== 0) return;
    const target = e.target as HTMLElement | null;
    // 双行条上的挂断按钮自己处理点击
    if (target?.closest('button')) return;
    // 先落拖拽状态：指针捕获只是优化，失败也不能让拖拽失效
    dragRef.current = {
      dragging: true,
      startX: e.screenX,
      startY: e.screenY,
      moved: false,
      onMic: Boolean(target?.closest('.top-pill-mic')),
    };
    onDraggingChange?.(true);
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      /* 非活跃 pointerId 捕获会抛，忽略 */
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const drag = dragRef.current;
    if (!drag.dragging) return;
    if (!drag.moved) {
      if (Math.hypot(e.screenX - drag.startX, e.screenY - drag.startY) <= 2) return;
      drag.moved = true;
      window.lingxi?.beginWindowDrag();
    }
    window.lingxi?.moveWindow();
  };

  const handlePointerUp = (e: React.PointerEvent<HTMLDivElement>) => {
    // 非左键抬起（如右键/中键）不当作点击：待机态否则会误触发唤醒
    if (e.button !== 0) {
      dragRef.current.dragging = false;
      dragRef.current.moved = false;
      onDraggingChange?.(false);
      return;
    }
    const { moved: wasMoved, onMic: wasMic } = dragRef.current;
    dragRef.current.dragging = false;
    dragRef.current.moved = false;
    onDraggingChange?.(false);
    // 拖拽（位移 > 2px）只移动窗口，绝不触发点击
    if (wasMoved) return;
    if (wasMic) onMicToggle();
    else onToggleExpand();
  };

  const workingSilent = state === 'WORKING_SILENT';
  const orbTone = speaking || workingSilent ? 'orb-pulse' : 'orb-breathe';

  return (
    <div
      className={`top-pill interactive-zone${!speaking && !working && state==='STANDBY'?' island-rest':''} liquid-glass state-${state}${speaking ? ' is-speaking' : ''}${
        working ? ' is-working' : ''
      }`}
      onPointerDown={handlePointerDown}
      onPointerMove={handlePointerMove}
      onPointerUp={handlePointerUp}
      onPointerCancel={() => {dragRef.current.dragging=false;onDraggingChange?.(false)}}
      onLostPointerCapture={() => {if(dragRef.current.dragging){dragRef.current.dragging=false;onDraggingChange?.(false)}}}
      onContextMenu={(e) => e.preventDefault()}
    >
      <div
        className="top-pill-mic"
        role="button"
        tabIndex={0}
        aria-label={speaking ? '挂断语音' : '开始语音对话'}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' && e.key !== ' ') return;
          e.preventDefault();
          e.stopPropagation();
          onMicToggle();
        }}
      >
        {!speaking&&!working&&state==='STANDBY'&&<Dolphin/>}
        <canvas
          ref={canvasRef}
          className={`top-pill-orb ${orbTone}`}
          style={{ width: orbSize, height: orbSize, display: 'block' }}
        />
      </div>

      {speaking ? (
        <div className="speaking-bar">
          <div className="speaking-lines">
            <div className="speaking-line speaking-line-user">
              <span className="speaking-tag">你</span>
              <span className="speaking-text">{asrText?.trim() || '在听…'}</span>
            </div>
            <div className="speaking-line speaking-line-ai">
              <span className="speaking-tag">灵犀</span>
              <span className="speaking-text">{replyText?.trim() || '…'}</span>
            </div>
          </div>
          <div className="speaking-wave" aria-hidden="true">
            <span />
            <span />
            <span />
            <span />
            <span />
          </div>
          <span className="speaking-mode">{statusLabel ?? '语音'}</span>
          {onHangup && (
            <button className="top-pill-hangup" onClick={onHangup}>
              挂断
            </button>
          )}
        </div>
      ) : (
        <div className="top-pill-text">
          <strong className="pill-brand">灵犀</strong>
          {projectName && (
            <span className="top-pill-project">{projectName}</span>
          )}
          <span className="top-pill-sep" aria-hidden="true">
            ·
          </span>
          <span className="top-pill-status">{statusLabel ?? '灵犀'}</span>
          {elapsedSec !== null && (
            <span className="pill-timer">{elapsedSec}s</span>
          )}
        </div>
      )}

      {!speaking && hotkeyHint && <span className="top-pill-hotkey">{hotkeyHint}</span>}

      <span className={`top-pill-chevron${expanded ? ' is-open' : ''}`} role="button" tabIndex={0}
        aria-expanded={expanded} aria-label={expanded?'收起助理面板':'展开助理面板'}
        onKeyDown={e=>{if((e.key==='Enter'||e.key===' ')&&!e.repeat){e.preventDefault();onToggleExpand()}}}>
        ▾
      </span>
    </div>
  );
};
