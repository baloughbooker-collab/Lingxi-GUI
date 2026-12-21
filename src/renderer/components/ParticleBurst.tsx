import React, { useEffect, useRef } from 'react';

interface ParticleBurstProps {
  /** 每次自增代表一次新的粒子扩散；变化时重放动画 */
  burstKey: number;
  /** 画布尺寸（CSS px），默认 640 覆盖整个主窗口宽度 */
  size?: number;
}

interface Particle {
  angle: number;
  speed: number;
  radius: number;
  life: number;
  maxLife: number;
  thickness: number;
}

/**
 * 态 4 的轻量粒子：点开完整面板时从顶部药丸中心向外扩散一圈冷青粒子，
 * 纯 Canvas 绘制、无第三方依赖，动画结束即停帧（不常驻 RAF）。
 */
export const ParticleBurst: React.FC<ParticleBurstProps> = ({ burstKey, size = 640 }) => {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const dpr = window.devicePixelRatio || 1;
    canvas.width = size * dpr;
    canvas.height = size * dpr;
    ctx.setTransform(1, 0, 0, 1, 0, 0);
    ctx.scale(dpr, dpr);

    const cx = size / 2;
    const cy = 17; // 药丸中心：34px 高的一半
    const count = 46;
    const particles: Particle[] = Array.from({ length: count }, (_, i) => {
      const maxLife = 620 + Math.random() * 420;
      return {
        angle: (i / count) * Math.PI * 2 + (Math.random() - 0.5) * 0.35,
        speed: 0.055 + Math.random() * 0.075,
        radius: 4 + Math.random() * 3,
        life: 0,
        maxLife,
        thickness: 0.7 + Math.random() * 1.1,
      };
    });

    let rafId = 0;
    let last = performance.now();

    const render = (now: number) => {
      const delta = Math.min(48, now - last);
      last = now;
      ctx.clearRect(0, 0, size, size);

      let alive = false;
      for (const p of particles) {
        p.life += delta;
        if (p.life >= p.maxLife) continue;
        alive = true;
        const progress = p.life / p.maxLife;
        const distance = p.radius + p.speed * p.life;
        const alpha = (1 - progress) * 0.75;
        const x = cx + Math.cos(p.angle) * distance;
        const y = cy + Math.sin(p.angle) * distance * 0.55;
        ctx.beginPath();
        ctx.arc(x, y, p.thickness * (1 - progress * 0.5), 0, Math.PI * 2);
        ctx.fillStyle = `rgba(103, 232, 249, ${alpha.toFixed(3)})`;
        ctx.fill();
      }

      // 中心一圈冷青脉冲环
      const ringProgress = Math.min(1, particles[0].life / 520);
      if (ringProgress < 1) {
        alive = true;
        ctx.beginPath();
        ctx.arc(cx, cy, 14 + ringProgress * 120, 0, Math.PI * 2);
        ctx.strokeStyle = `rgba(34, 211, 238, ${((1 - ringProgress) * 0.5).toFixed(3)})`;
        ctx.lineWidth = 1.4;
        ctx.stroke();
      }

      if (alive) rafId = requestAnimationFrame(render);
    };

    rafId = requestAnimationFrame(render);
    return () => cancelAnimationFrame(rafId);
  }, [burstKey, size]);

  return (
    <canvas
      ref={canvasRef}
      className="particle-burst"
      style={{ width: size, height: size, display: 'block' }}
      aria-hidden="true"
    />
  );
};
