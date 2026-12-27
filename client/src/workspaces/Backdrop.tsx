import { Component, useEffect, useRef, type ReactNode } from 'react';
import type { BackdropKind } from '@shared/workspaces';
import { DEFAULT_THEME_ID, builtinTheme, compileTheme, type CompiledTheme } from '@shared/themes';
import { themeHosts } from '../themes/runtime';
import { onThemeFor } from '../themes/useTheme';

/**
 * Whether the window has a size worth painting (2026-10-22). A window still opening can measure 0×0 on its first frame
 * (the desktop app's browser pane did); the scene waits for the resize that gives it a size instead of painting it.
 */
export function paintable(w: number, h: number): boolean {
  return w >= 2 && h >= 2;
}

/**
 * The scene behind the workspace: deep space with a planet's lit limb and a warm sunrise along its edge (scene), soft
 * light only (abstract) or the plain stage, in the theme's colours. Drawn once per window size and once per theme change
 * on a 2D canvas, never animated, so it costs nothing per frame; `dim` darkens it under the panels. It never takes space
 * the panels could use, and a failure in it shows nothing rather than taking the app down with it.
 */
export function Backdrop({ kind, dim }: { kind: BackdropKind; dim: number }) {
  return (
    <BackdropBoundary>
      <Scene kind={kind} dim={dim} />
    </BackdropBoundary>
  );
}

/** Decoration only: an error drawing it leaves the space behind the panels empty and the app running. */
class BackdropBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  override state = { failed: false };
  static getDerivedStateFromError() {
    return { failed: true };
  }
  override componentDidCatch(error: Error) {
    console.error('[backdrop]', error);
  }
  override render() {
    return this.state.failed ? null : this.props.children;
  }
}

function Scene({ kind, dim }: { kind: BackdropKind; dim: number }) {
  const ref = useRef<HTMLCanvasElement>(null);
  useEffect(() => {
    const canvas = ref.current;
    if (!canvas) return;
    let raf = 0;
    // the theme of the window it is drawn in; a change of it paints the still scene once more, nothing else
    const shown = themeHosts.viewFor(canvas.ownerDocument);
    let palette = shown ? backdropPalette(shown.compiled) : signalPalette();
    const draw = () => {
      raf = 0;
      const dpr = Math.min(2, window.devicePixelRatio || 1);
      const w = window.innerWidth;
      const h = window.innerHeight;
      if (!paintable(w, h)) return;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      const g = canvas.getContext('2d');
      if (!g) return;
      g.setTransform(dpr, 0, 0, dpr, 0, 0);
      paint(g, w, h, kind, palette);
    };
    const queue = () => {
      if (!raf) raf = requestAnimationFrame(draw);
    };
    draw();
    const offTheme = onThemeFor(() => canvas, (v) => {
      const next = backdropPalette(v.compiled);
      if (next.key === palette.key) return;
      palette = next;
      queue();
    });
    window.addEventListener('resize', queue);
    return () => {
      offTheme();
      window.removeEventListener('resize', queue);
      cancelAnimationFrame(raf);
    };
  }, [kind]);
  return (
    <div className="sw-backdrop" aria-hidden>
      <canvas ref={ref} />
      <div className="sw-backdrop-dim" style={{ opacity: Math.max(0, Math.min(1, dim)) }} />
    </div>
  );
}

function rng(seed: number) {
  let s = seed >>> 0;
  return () => {
    s = (s + 0x6d2b79f5) >>> 0;
    let t = s;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

type Rgb = readonly [number, number, number];

/**
 * The colours the backdrop takes from its window's theme (Theme Studio, 2026-11-20): the stage, a tone beyond it (deeper
 * on a dark theme, lighter on a light one), the accent and the ink. On a dark theme the scene is the night it always was,
 * on the theme's own stage; on a light one the same composition is drawn in the stage's tones, soft and low in contrast,
 * so white panels never sit on a black sky.
 */
export interface BackdropPalette {
  dark: boolean;
  stage: Rgb;
  deep: Rgb;
  accent: Rgb;
  ink: Rgb;
  /** Equal for two palettes that paint the same: a theme change that keeps these repaints nothing. */
  key: string;
}

const triplet = (v: string | undefined, fallback: Rgb): Rgb => {
  const parts = (v ?? '').trim().split(/[\s,]+/).map(Number);
  return parts.length === 3 && parts.every((n) => Number.isFinite(n)) ? (parts as unknown as Rgb) : fallback;
};
const hexRgb = (v: string | undefined, fallback: Rgb): Rgb => (v && /^#[0-9a-f]{6}$/i.test(v) ? [parseInt(v.slice(1, 3), 16), parseInt(v.slice(3, 5), 16), parseInt(v.slice(5, 7), 16)] : fallback);
const mixRgb = (a: Rgb, b: Rgb, t: number): Rgb => [Math.round(a[0] + (b[0] - a[0]) * t), Math.round(a[1] + (b[1] - a[1]) * t), Math.round(a[2] + (b[2] - a[2]) * t)];
const rgba = (c: Rgb, a: number) => `rgba(${c[0]}, ${c[1]}, ${c[2]}, ${Math.round(Math.max(0, Math.min(1, a)) * 1000) / 1000})`;
const WHITE: Rgb = [255, 255, 255];
const BLACK: Rgb = [0, 0, 0];

export function backdropPalette(theme: Pick<CompiledTheme, 'kind' | 'vars'>): BackdropPalette {
  const v = theme.vars;
  const dark = theme.kind !== 'light';
  const stage = triplet(v['--th-surface-stage-rgb'], dark ? [7, 5, 10] : [231, 228, 222]);
  const deep = dark ? hexRgb(v['--th-stage-deep'], mixRgb(stage, BLACK, 0.45)) : mixRgb(stage, WHITE, 0.55);
  const accent = triplet(v['--th-accent-base-rgb'], dark ? [169, 112, 255] : [101, 53, 201]);
  const ink = triplet(v['--th-text-primary-rgb'], dark ? [247, 245, 251] : [28, 26, 34]);
  return { dark, stage, deep, accent, ink, key: [dark ? 'd' : 'l', stage, deep, accent, ink].join('|') };
}

let signal: BackdropPalette | undefined;
/** Signal's palette: the scene before any theme is known. */
export const signalPalette = (): BackdropPalette => (signal ??= backdropPalette(compileTheme(builtinTheme(DEFAULT_THEME_ID)!.appearance)));

export function paint(g: CanvasRenderingContext2D, w: number, h: number, kind: BackdropKind, palette: BackdropPalette = signalPalette()) {
  const { dark, stage, deep, accent, ink } = palette;
  const base = g.createLinearGradient(0, 0, 0, h);
  // dark: the stage, lifted a hair toward the ink at the foot; light: lighter at the top, settling on the stage
  base.addColorStop(0, rgba(dark ? stage : deep, 1));
  base.addColorStop(1, rgba(dark ? mixRgb(stage, ink, 0.02) : stage, 1));
  g.fillStyle = base;
  g.fillRect(0, 0, w, h);
  if (kind === 'plain') return;
  const r = rng(20261008);

  // soft light: warm high left, cool low right (dark); on a light stage, a pool of paler light and a breath of the accent
  const glow = (x: number, y: number, rad: number, color: Rgb, a: number) => {
    const gr = g.createRadialGradient(x, y, 0, x, y, rad);
    gr.addColorStop(0, rgba(color, a));
    gr.addColorStop(1, rgba(color, 0));
    g.fillStyle = gr;
    g.fillRect(0, 0, w, h);
  };
  if (dark) {
    glow(w * 0.18, h * 0.12, Math.max(w, h) * 0.55, [120, 78, 32], 0.16);
    glow(w * 0.86, h * 0.9, Math.max(w, h) * 0.6, [36, 64, 92], 0.14);
  } else {
    glow(w * 0.18, h * 0.12, Math.max(w, h) * 0.55, WHITE, 0.5);
    glow(w * 0.86, h * 0.9, Math.max(w, h) * 0.6, accent, 0.06);
  }
  if (kind === 'abstract') {
    glow(w * 0.62, h * 0.35, Math.max(w, h) * 0.45, dark ? [160, 104, 40] : accent, dark ? 0.07 : 0.045);
    return;
  }

  // stars: many faint, a few bright with a soft halo (on a light stage: faint specks of ink, and a few accent glints)
  const stars = Math.round((w * h) / 900);
  for (let i = 0; i < stars; i++) {
    const x = r() * w;
    const y = r() * h;
    const a = 0.12 + r() * r() * 0.7;
    const warm = r() < 0.25;
    g.fillStyle = dark ? (warm ? rgba([255, 214, 170], a) : rgba([206, 220, 255], a)) : rgba(warm ? accent : ink, a * 0.16);
    const s = r() < 0.04 ? 1.4 : 0.8;
    g.fillRect(x, y, s, s);
  }
  for (let i = 0; i < Math.round(stars / 220); i++) {
    const x = r() * w;
    const y = r() * h * 0.7;
    const gr = g.createRadialGradient(x, y, 0, x, y, 5 + r() * 5);
    gr.addColorStop(0, dark ? rgba([255, 240, 220], 0.85) : rgba(accent, 0.2));
    gr.addColorStop(0.25, dark ? rgba([255, 210, 160], 0.25) : rgba(accent, 0.07));
    gr.addColorStop(1, dark ? 'rgba(0, 0, 0, 0)' : rgba(accent, 0));
    g.fillStyle = gr;
    g.fillRect(x - 12, y - 12, 24, 24);
  }

  // a planet rising from the lower edge: its night side faint, its limb lit warm by a sun just beyond it (on a light
  // stage: a disc a shade deeper than the stage, its limb lit with the paler tone)
  const R = Math.max(w, h) * 1.15;
  const cx = w * 0.62;
  const cy = h + R * 0.78;
  const body = g.createRadialGradient(cx - R * 0.2, cy - R * 0.4, R * 0.2, cx, cy, R);
  body.addColorStop(0, rgba(dark ? mixRgb(stage, ink, 0.03) : mixRgb(stage, ink, 0.035), 1));
  body.addColorStop(0.92, rgba(dark ? mixRgb(stage, ink, 0.012) : mixRgb(stage, ink, 0.055), 1));
  body.addColorStop(1, rgba(dark ? mixRgb(stage, [255, 190, 120], 0.05) : mixRgb(stage, accent, 0.1), 1));
  g.beginPath();
  g.arc(cx, cy, R, 0, Math.PI * 2);
  g.fillStyle = body;
  g.fill();
  // city lights scattered on the night side near the limb
  g.save();
  g.beginPath();
  g.arc(cx, cy, R - 2, 0, Math.PI * 2);
  g.clip();
  for (let i = 0; i < 900; i++) {
    const ang = -Math.PI / 2 + (r() - 0.5) * 1.2;
    const depth = R - 6 - r() * r() * R * 0.18;
    const x = cx + Math.cos(ang) * depth;
    const y = cy + Math.sin(ang) * depth;
    if (y > h || x < 0 || x > w) continue;
    const green = 170 + Math.round(r() * 50);
    const blue = 90 + Math.round(r() * 40);
    const a = 0.18 + r() * 0.4;
    g.fillStyle = dark ? rgba([255, green, blue], a) : rgba(accent, a * 0.22);
    g.fillRect(x, y, 1, 1);
  }
  g.restore();
  // the lit atmosphere along the limb
  const limb: ReadonlyArray<readonly [number, Rgb, number]> = dark
    ? [[26, [255, 150, 60], 0.05], [10, [255, 176, 92], 0.14], [3, [255, 214, 160], 0.55], [1, [255, 244, 228], 0.85]]
    : [[26, accent, 0.035], [10, accent, 0.06], [3, WHITE, 0.55], [1, WHITE, 0.85]];
  for (const [width, color, a] of limb) {
    g.beginPath();
    g.arc(cx, cy, R, Math.PI * 1.2, Math.PI * 1.8);
    g.strokeStyle = rgba(color, a);
    g.lineWidth = width;
    g.stroke();
  }
  // sunrise glare where the limb is brightest
  const sx = cx + Math.cos(-Math.PI / 2 + 0.18) * R;
  const sy = cy + Math.sin(-Math.PI / 2 + 0.18) * R;
  const sun = g.createRadialGradient(sx, sy, 0, sx, sy, Math.max(w, h) * 0.35);
  sun.addColorStop(0, dark ? rgba([255, 236, 205], 0.55) : rgba(WHITE, 0.6));
  sun.addColorStop(0.08, dark ? rgba([255, 186, 110], 0.18) : rgba(mixRgb(WHITE, accent, 0.25), 0.16));
  sun.addColorStop(1, dark ? 'rgba(0, 0, 0, 0)' : rgba(WHITE, 0));
  g.fillStyle = sun;
  g.fillRect(0, 0, w, h);
}
