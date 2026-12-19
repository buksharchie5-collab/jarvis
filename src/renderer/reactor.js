'use strict';
// Animated "arc reactor" core for the HUD. Canvas 2D, devicePixelRatio aware.
// States: idle | listening | thinking | speaking | alert
(function () {
  const PALETTE = {
    idle: { core: [79, 216, 255], glow: 0.55 },
    listening: { core: [150, 240, 255], glow: 0.95 },
    thinking: { core: [255, 196, 92], glow: 0.8 },
    speaking: { core: [90, 225, 255], glow: 0.85 },
    alert: { core: [255, 70, 85], glow: 1.0 },
  };

  class ArcReactor {
    constructor(canvas, { compact = false } = {}) {
      this.canvas = canvas;
      this.ctx = canvas.getContext('2d');
      this.compact = compact;
      this.state = 'idle';
      this.level = 0;          // live mic level 0..1
      this.smooth = 0;         // smoothed energy
      this.t = 0;
      this.color = [...PALETTE.idle.core];
      this.glow = PALETTE.idle.glow;
      this.alertUntil = 0;
      this.resize = this.resize.bind(this);
      window.addEventListener('resize', this.resize);
      this.resize();
      this.frame = this.frame.bind(this);
      requestAnimationFrame(this.frame);
    }

    resize() {
      const r = this.canvas.getBoundingClientRect();
      const dpr = window.devicePixelRatio || 1;
      this.canvas.width = Math.max(1, Math.round(r.width * dpr));
      this.canvas.height = Math.max(1, Math.round(r.height * dpr));
      this.ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      this.w = r.width;
      this.h = r.height;
    }

    setState(state) { if (PALETTE[state]) this.state = state; }
    setLevel(level) { this.level = Math.max(0, Math.min(1, level || 0)); }
    flashAlert(ms = 1600) { this.alertUntil = performance.now() + ms; }

    frame(now) {
      // Save CPU/GPU: ~20 fps when idle, nothing when the HUD tab is hidden; full rate when active.
      const calm = this.state === 'idle' && now >= this.alertUntil;
      if ((calm && now - (this.last || 0) < 48) || this.canvas.offsetParent === null) { requestAnimationFrame(this.frame); return; }
      const dt = Math.min(0.05, (now - (this.last || now)) / 1000);
      this.last = now;
      this.t += dt;
      const state = now < this.alertUntil ? 'alert' : this.state;
      const target = PALETTE[state];
      for (let i = 0; i < 3; i++) this.color[i] += (target.core[i] - this.color[i]) * Math.min(1, dt * 4);
      this.glow += (target.glow - this.glow) * Math.min(1, dt * 3);

      let energy;
      if (state === 'listening') energy = 0.25 + this.level * 1.6;
      else if (state === 'speaking') energy = 0.35 + 0.25 * Math.abs(Math.sin(this.t * 7.3)) * (0.6 + 0.4 * Math.sin(this.t * 2.1));
      else if (state === 'thinking') energy = 0.3 + 0.1 * Math.sin(this.t * 4);
      else energy = 0.12 + 0.05 * Math.sin(this.t * 1.4);
      this.smooth += (Math.min(1.2, energy) - this.smooth) * Math.min(1, dt * 10);

      this.draw(state);
      requestAnimationFrame(this.frame);
    }

    rgba(a, mul = 1) {
      const [r, g, b] = this.color.map((v) => Math.min(255, v * mul));
      return `rgba(${r | 0},${g | 0},${b | 0},${a})`;
    }

    draw(state) {
      const { ctx, w, h } = this;
      ctx.clearRect(0, 0, w, h);
      const cx = w / 2;
      const cy = h / 2;
      const R = Math.min(w, h) * 0.46;
      const e = this.smooth;
      const spin = state === 'thinking' ? 2.6 : state === 'listening' ? 1.4 : 0.5;

      // ambient glow
      const g = ctx.createRadialGradient(cx, cy, R * 0.05, cx, cy, R * 1.1);
      g.addColorStop(0, this.rgba(0.35 * this.glow + e * 0.25));
      g.addColorStop(0.45, this.rgba(0.08 * this.glow));
      g.addColorStop(1, 'rgba(0,0,0,0)');
      ctx.fillStyle = g;
      ctx.beginPath(); ctx.arc(cx, cy, R * 1.1, 0, Math.PI * 2); ctx.fill();

      ctx.lineCap = 'round';
      ctx.shadowColor = this.rgba(0.9);
      ctx.shadowBlur = this.compact ? 6 : 14;

      // outer tick ring
      const ticks = this.compact ? 48 : 90;
      for (let i = 0; i < ticks; i++) {
        const a = (i / ticks) * Math.PI * 2 + this.t * 0.08;
        const long = i % 5 === 0;
        const r1 = R * 0.98;
        const r2 = R * (long ? 0.9 : 0.94);
        ctx.strokeStyle = this.rgba(long ? 0.75 : 0.35);
        ctx.lineWidth = long ? 2 : 1;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(a) * r1, cy + Math.sin(a) * r1);
        ctx.lineTo(cx + Math.cos(a) * r2, cy + Math.sin(a) * r2);
        ctx.stroke();
      }

      // segmented rotating arcs
      const arcRing = (radius, segments, gapFrac, width, speed, alpha) => {
        ctx.lineWidth = width;
        ctx.strokeStyle = this.rgba(alpha);
        const seg = (Math.PI * 2) / segments;
        for (let i = 0; i < segments; i++) {
          const a0 = i * seg + this.t * speed;
          ctx.beginPath();
          ctx.arc(cx, cy, radius, a0, a0 + seg * (1 - gapFrac));
          ctx.stroke();
        }
      };
      arcRing(R * 0.82, 3, 0.18, this.compact ? 3 : 5, 0.35 * spin, 0.85);
      arcRing(R * 0.74, 12, 0.45, 2, -0.6 * spin, 0.55);
      arcRing(R * 0.66, 6, 0.3, this.compact ? 4 : 8, 0.25 * spin, 0.35 + e * 0.3);

      // audio-reactive radial bars
      const bars = this.compact ? 40 : 72;
      for (let i = 0; i < bars; i++) {
        const a = (i / bars) * Math.PI * 2 - this.t * 0.3;
        const n = 0.5 + 0.5 * Math.sin(i * 1.7 + this.t * 9) * Math.cos(i * 0.6 - this.t * 5);
        const len = R * (0.02 + e * 0.12 * n);
        const r0 = R * 0.53;
        ctx.strokeStyle = this.rgba(0.35 + 0.5 * n * e);
        ctx.lineWidth = 2;
        ctx.beginPath();
        ctx.moveTo(cx + Math.cos(a) * r0, cy + Math.sin(a) * r0);
        ctx.lineTo(cx + Math.cos(a) * (r0 + len), cy + Math.sin(a) * (r0 + len));
        ctx.stroke();
      }

      // inner housing: ten trapezoid "coils"
      const coils = 10;
      for (let i = 0; i < coils; i++) {
        const a = (i / coils) * Math.PI * 2 - this.t * 0.15 * spin;
        const span = (Math.PI * 2) / coils * 0.62;
        ctx.fillStyle = this.rgba(0.18 + e * 0.25);
        ctx.strokeStyle = this.rgba(0.7);
        ctx.lineWidth = 1;
        ctx.beginPath();
        ctx.arc(cx, cy, R * 0.47, a, a + span);
        ctx.arc(cx, cy, R * 0.33, a + span * 0.92, a + span * 0.08, true);
        ctx.closePath();
        ctx.fill();
        ctx.stroke();
      }

      // core
      const coreR = R * (0.22 + e * 0.05);
      const cg = ctx.createRadialGradient(cx, cy, 0, cx, cy, coreR);
      cg.addColorStop(0, 'rgba(255,255,255,0.98)');
      cg.addColorStop(0.35, this.rgba(0.95, 1.15));
      cg.addColorStop(1, this.rgba(0.05));
      ctx.shadowBlur = this.compact ? 16 : 40;
      ctx.fillStyle = cg;
      ctx.beginPath(); ctx.arc(cx, cy, coreR, 0, Math.PI * 2); ctx.fill();

      ctx.shadowBlur = 0;
      ctx.strokeStyle = this.rgba(0.9);
      ctx.lineWidth = 1.5;
      ctx.beginPath(); ctx.arc(cx, cy, R * 0.25, 0, Math.PI * 2); ctx.stroke();

      // listening ripple
      if (state === 'listening') {
        const p = (this.t * 1.2) % 1;
        ctx.strokeStyle = this.rgba(0.5 * (1 - p));
        ctx.lineWidth = 2;
        ctx.beginPath(); ctx.arc(cx, cy, R * (0.3 + p * 0.75), 0, Math.PI * 2); ctx.stroke();
      }
    }
  }

  window.ArcReactor = ArcReactor;
})();
