import { useEffect, useRef } from 'react';

/**
 * The orb (2026-10-30): the voice call's energy orb (VoiceOrb.tsx, from the reference Aura showed the owner) made the one
 * drawing for every orb in the workspace frame: the call's large orb with its reflecting floor and orbit rings, and each
 * agent's small orb in its identity hue. Canvas, drawn from refs on one shared animation loop (never React state), which
 * runs only while some orb is mounted and the page is visible. Energy always reads real state (the call's levels, an
 * agent's execution). With reduced motion an orb holds still and only brightens with its energy.
 */
export type Rgb = [number, number, number];
/**
 * An orb's colours: its hue, a light tint for highlights and a paler one for the third strand (an agent's identity, or
 * the call's), and the glass's specular light, which is the theme's (Theme Studio, 2026-11-20): absent, it is white.
 */
export interface OrbPalette { a: Rgb; hi: Rgb; alt: Rgb; spec?: Rgb }
/** One orb's running state: its eased energy, its clock and the floor's ripple phase. */
export interface OrbState { e: number; t: number; ripple: number }

/** Signal's warning, the fallback when a document's theme cannot be read. */
export const WARN: Rgb = [245, 166, 35];
export const parseRgb = (v: string, fallback: Rgb): Rgb => {
  const [r, g, b] = v.trim().split(/[\s,]+/).map(Number);
  return r !== undefined && g !== undefined && b !== undefined && [r, g, b].every((x) => Number.isFinite(x)) ? [r, g, b] : fallback;
};
export const hexRgb = (hex: string): Rgb => {
  const n = parseInt(hex.replace('#', ''), 16);
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
};
export const mixRgb = (a: Rgb, b: Rgb, t: number): Rgb => [Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t), Math.round(a[2] + (b[2] - a[2]) * t)];
export const rgba = (c: Rgb, a: number) => `rgba(${c[0]},${c[1]},${c[2]},${Math.max(0, Math.min(1, a)).toFixed(3)})`;
const WHITE: Rgb = [255, 255, 255];
/** A palette from one hue: the hue, a light tint for highlights and a paler one for the third strand. */
export const hueOrb = (c: Rgb, spec?: Rgb): OrbPalette => ({ a: c, hi: mixRgb(c, WHITE, 0.5), alt: mixRgb(c, WHITE, 0.18), ...(spec ? { spec } : {}) });
/** The orb of something waiting for you, in a warning colour (the theme's: `warnOrb(theme.warn)`). */
export const warnOrb = (warn: Rgb, spec?: Rgb): OrbPalette => ({ a: warn, hi: mixRgb(warn, WHITE, 0.45), alt: warn, ...(spec ? { spec } : {}) });
export const WARN_ORB: OrbPalette = warnOrb(WARN);
/**
 * What an orb takes from its document's theme: the warning colour and the glass's specular light (on a dark theme the ink
 * lifted toward white; on a light one white, kept a soft highlight, as a sheen is in any theme).
 */
export function orbTheme(theme: { kind: 'dark' | 'light'; vars: Record<string, string> } | undefined): { warn: Rgb; spec: Rgb } {
  const v = theme?.vars ?? {};
  const ink = parseRgb(v['--th-text-primary-rgb'] ?? '', WHITE);
  return { warn: parseRgb(v['--th-status-warn-rgb'] ?? '', WARN), spec: theme?.kind === 'light' ? WHITE : mixRgb(ink, WHITE, 0.5) };
}

export const still = () => typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;

// ------------------------------------------------------------------ the shared loop
const draws = new Set<{ current: (dt: number) => void }>();
let raf = 0, last = 0;
function frame(now: number): void {
  const dt = Math.min(0.1, (now - last) / 1000);
  last = now;
  if (typeof document === 'undefined' || !document.hidden) for (const d of draws) d.current(dt);
  raf = draws.size ? requestAnimationFrame(frame) : 0;
}
/** Calls draw on every animation frame while the component is mounted; every orb shares one loop. */
export function useFrame(draw: (dt: number) => void): void {
  const fn = useRef(draw);
  fn.current = draw;
  useEffect(() => {
    const entry = fn;
    draws.add(entry);
    if (!raf && typeof requestAnimationFrame === 'function') {
      last = performance.now();
      raf = requestAnimationFrame(frame);
    }
    return () => {
      draws.delete(entry);
      if (!draws.size && raf) {
        cancelAnimationFrame(raf);
        raf = 0;
      }
    };
  }, []);
}

export function fit(canvas: HTMLCanvasElement, w: number, h: number): CanvasRenderingContext2D | null {
  const dpr = Math.min(2, window.devicePixelRatio || 1);
  const pw = Math.round(w * dpr), ph = Math.round(h * dpr);
  if (canvas.width !== pw || canvas.height !== ph) { canvas.width = pw; canvas.height = ph; }
  const ctx = canvas.getContext('2d');
  ctx?.setTransform(dpr, 0, 0, dpr, 0, 0);
  return ctx;
}

const STARS = Array.from({ length: 46 }, (_, i) => ({ r: Math.sqrt(((i * 0.6180339) % 1)) * 0.92, a: i * 2.39996, s: 0.4 + ((i * 7) % 5) / 6, tw: i * 1.7 }));

/**
 * Draws one frame of an orb. goal is the energy the orb eases toward (0 still to about 1.5 at full voice); dim fades a
 * finished or idle one. With floor, the call's large orb: the reflecting floor and two orbit rings; without, an agent's
 * small orb, centred, with finer strands.
 */
export function drawOrb(ctx: CanvasRenderingContext2D, W: number, H: number, st: OrbState, pal: OrbPalette, goal: number, dt: number, opts: { floor: boolean; dim?: number }): void {
  const { a, hi, alt } = pal;
  st.e += (goal - st.e) * 0.12;
  const e = st.e, dim = opts.dim ?? 1, big = opts.floor;
  if (!still()) { st.t += dt * (0.35 + e * 1.4); st.ripple = (st.ripple + dt * (0.18 + e * 0.5)) % 1; }
  const t = st.t;
  const R = big ? W * 0.3 : W * 0.34, cx = W / 2, cy = big ? H * 0.42 : H / 2, floor = cy + R * 1.22;

  ctx.clearRect(0, 0, W, H);
  ctx.globalCompositeOperation = 'source-over';

  // ambient light, fading out inside the canvas so no edge shows
  let g = ctx.createRadialGradient(cx, cy, R * 0.4, cx, cy, Math.min(cx, cy) - 1);
  g.addColorStop(0, rgba(a, 0.22 * e * dim + 0.04));
  g.addColorStop(1, rgba(a, 0));
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, W, H);
  if (big) {
    // the reflecting floor
    for (let k = 0; k < 4; k++) {
      const p = (k / 4 + st.ripple) % 1;
      const rx = R * (0.75 + p * 1.05), ry = rx * 0.17;
      ctx.beginPath();
      ctx.ellipse(cx, floor, rx, ry, 0, 0, Math.PI * 2);
      ctx.strokeStyle = rgba(k % 2 ? hi : a, (1 - p) * (0.18 + e * 0.35) * dim);
      ctx.lineWidth = 1.2;
      ctx.stroke();
    }
    g = ctx.createRadialGradient(cx, floor, 0, cx, floor, R * 1.1);
    g.addColorStop(0, rgba(hi, 0.3 * e * dim));
    g.addColorStop(1, rgba(a, 0));
    ctx.fillStyle = g;
    ctx.beginPath();
    ctx.ellipse(cx, floor, R * 1.1, R * 0.2, 0, 0, Math.PI * 2);
    ctx.fill();
    // orbit rings behind the sphere's glass
    const ring = (tilt: number, sx: number, sy: number, alpha: number, speed: number, col: Rgb) => {
      ctx.beginPath();
      ctx.ellipse(cx, cy, R * sx, R * sy, tilt, 0, Math.PI * 2);
      ctx.strokeStyle = rgba(col, alpha * dim);
      ctx.lineWidth = 1;
      ctx.stroke();
      const u = t * speed;
      const x = Math.cos(u) * R * sx, y = Math.sin(u) * R * sy;
      const gx = cx + x * Math.cos(tilt) - y * Math.sin(tilt), gy = cy + x * Math.sin(tilt) + y * Math.cos(tilt);
      const gg = ctx.createRadialGradient(gx, gy, 0, gx, gy, 6 + e * 6);
      gg.addColorStop(0, rgba(hi, 0.9 * dim));
      gg.addColorStop(1, rgba(hi, 0));
      ctx.fillStyle = gg;
      ctx.fillRect(gx - 14, gy - 14, 28, 28);
    };
    ring(-0.32, 1.42, 0.36, 0.22 + e * 0.2, 0.7, hi);
    ring(0.24, 1.28, 0.3, 0.14 + e * 0.15, -0.5, a);
  }

  // the sphere
  g = ctx.createRadialGradient(cx - R * 0.32, cy - R * 0.38, R * 0.1, cx, cy, R);
  g.addColorStop(0, rgba(hi, 0.16 * dim));
  g.addColorStop(0.55, 'rgba(10,8,22,0.9)');
  g.addColorStop(0.86, rgba(a, 0.16 * dim));
  g.addColorStop(1, rgba(a, (0.45 + e * 0.3) * dim));
  ctx.save();
  ctx.shadowColor = rgba(a, 0.75 * dim);
  ctx.shadowBlur = big ? 18 + e * 34 : 6 + e * 12;
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.fill();
  ctx.restore();

  // energy strands and stars inside the glass
  ctx.save();
  ctx.beginPath();
  ctx.arc(cx, cy, R * 0.985, 0, Math.PI * 2);
  ctx.clip();
  ctx.globalCompositeOperation = 'lighter';
  const amp = 0.45 + e * 0.75, fine = big ? 1 : 0.6;
  for (let k = 0; k < 7; k++) {
    const rot = k * 0.9 + t * (0.22 + k * 0.05) * (k % 2 ? -1 : 1);
    const cr = Math.cos(rot), sr = Math.sin(rot);
    const P = (x: number, y: number): [number, number] => [cx + (x * cr - y * sr) * R, cy + (x * sr + y * cr) * R];
    const off = Math.sin(t * 0.9 + k * 1.3) * 0.35;
    const [x0, y0] = P(-1.05, off), [x3, y3] = P(1.05, -off * 0.6);
    const [x1, y1] = P(-0.35, amp * Math.sin(t * 1.3 + k)), [x2, y2] = P(0.35, -amp * Math.cos(t * 1.1 + k * 1.7));
    const col = k % 3 === 0 ? hi : k % 3 === 1 ? a : alt;
    ctx.beginPath();
    ctx.moveTo(x0, y0);
    ctx.bezierCurveTo(x1, y1, x2, y2, x3, y3);
    ctx.strokeStyle = rgba(col, (0.22 + e * 0.45) * dim);
    ctx.lineWidth = (0.8 + (k % 3) * 0.7 + e * 1.6) * fine;
    ctx.shadowColor = rgba(col, 0.9);
    ctx.shadowBlur = (10 + e * 12) * fine;
    ctx.stroke();
  }
  ctx.shadowBlur = 0;
  for (const star of STARS) {
    const ang = star.a + t * 0.08 * star.s;
    const x = cx + Math.cos(ang) * star.r * R, y = cy + Math.sin(ang) * star.r * R * 0.96;
    ctx.fillStyle = rgba(hi, (0.25 + 0.5 * Math.abs(Math.sin(t * 1.5 + star.tw))) * (0.4 + e) * dim);
    ctx.fillRect(x, y, star.s * 1.4 * fine, star.s * 1.4 * fine);
  }
  g = ctx.createRadialGradient(cx, cy, 0, cx, cy, R * 0.5);
  g.addColorStop(0, rgba(hi, (0.12 + e * 0.35) * dim));
  g.addColorStop(1, rgba(a, 0));
  ctx.fillStyle = g;
  ctx.fillRect(cx - R, cy - R, R * 2, R * 2);
  ctx.restore();

  // rim light and the glass highlight
  ctx.save();
  const rim = ctx.createLinearGradient(cx - R, cy - R, cx + R, cy + R);
  rim.addColorStop(0, rgba(hi, 0.95 * dim));
  rim.addColorStop(0.5, rgba(a, 0.5 * dim));
  rim.addColorStop(1, rgba(alt, 0.8 * dim));
  ctx.strokeStyle = rim;
  ctx.lineWidth = big ? 1.6 : 1.2;
  ctx.shadowColor = rgba(a, 0.9 * dim);
  ctx.shadowBlur = big ? 12 + e * 20 : 5 + e * 8;
  ctx.beginPath();
  ctx.arc(cx, cy, R, 0, Math.PI * 2);
  ctx.stroke();
  ctx.restore();
  const spec = pal.spec ?? WHITE;
  g = ctx.createRadialGradient(cx - R * 0.42, cy - R * 0.5, 0, cx - R * 0.42, cy - R * 0.5, R * 0.55);
  g.addColorStop(0, rgba(spec, 0.2 * dim));
  g.addColorStop(1, rgba(spec, 0));
  ctx.fillStyle = g;
  ctx.beginPath();
  ctx.arc(cx, cy, R * 0.98, 0, Math.PI * 2);
  ctx.fill();
}
