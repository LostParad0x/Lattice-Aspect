import { describe, expect, it } from 'vitest';
import { builtinTheme, compileTheme } from '@shared/themes';
import { backdropPalette, paint } from '../Backdrop';

/**
 * A 2D context stand-in that records what is filled (rectangles, and arcs filled as discs) with what (a colour, or a
 * linear or radial gradient and its stops), and composites them at one pixel the way the canvas would (source-over).
 * Strokes and the clip are thin decoration and are left out of the sample.
 */
type Rgba = [number, number, number, number];
interface Grad { kind: 'linear' | 'radial'; c: number[]; stops: Array<[number, Rgba]>; addColorStop(at: number, color: string): void }
function parse(color: string): Rgba {
  const hex = /^#([0-9a-f]{6})$/i.exec(color);
  if (hex) return [parseInt(hex[1]!.slice(0, 2), 16), parseInt(hex[1]!.slice(2, 4), 16), parseInt(hex[1]!.slice(4, 6), 16), 1];
  const m = /^rgba?\(\s*([\d.]+)[,\s]+([\d.]+)[,\s]+([\d.]+)(?:\s*[,/]\s*([\d.]+))?\s*\)$/.exec(color);
  if (!m) throw new Error(`a colour the stand-in cannot read: ${color}`);
  return [Number(m[1]), Number(m[2]), Number(m[3]), m[4] === undefined ? 1 : Number(m[4])];
}
function recorder() {
  const ops: Array<{ shape: { rect: [number, number, number, number] } | { disc: [number, number, number] }; style: string | Grad }> = [];
  let path: Array<[number, number, number]> = [];
  const state = { fillStyle: '#000000' as string | Grad, strokeStyle: '', lineWidth: 1 };
  const grad = (kind: Grad['kind'], c: number[]): Grad => {
    const g: Grad = { kind, c, stops: [], addColorStop: (at, color) => void g.stops.push([at, parse(color)]) };
    return g;
  };
  const g = {
    get fillStyle() { return state.fillStyle; },
    set fillStyle(v: string | Grad) { state.fillStyle = v; },
    strokeStyle: '',
    lineWidth: 1,
    createLinearGradient: (...c: number[]) => grad('linear', c),
    createRadialGradient: (...c: number[]) => grad('radial', c),
    fillRect: (x: number, y: number, w: number, h: number) => void ops.push({ shape: { rect: [x, y, w, h] }, style: state.fillStyle }),
    beginPath: () => void (path = []),
    arc: (x: number, y: number, r: number) => void path.push([x, y, r]),
    fill: () => { for (const d of path) ops.push({ shape: { disc: d }, style: state.fillStyle }); },
    stroke: () => undefined,
    save: () => undefined,
    restore: () => undefined,
    clip: () => undefined,
  };
  const at = (style: string | Grad, x: number, y: number): Rgba => {
    if (typeof style === 'string') return parse(style);
    let t: number;
    if (style.kind === 'linear') {
      const [x0, y0, x1, y1] = style.c as [number, number, number, number];
      const dx = x1 - x0, dy = y1 - y0;
      t = ((x - x0) * dx + (y - y0) * dy) / (dx * dx + dy * dy || 1);
    } else {
      // the outer circle's centre and radius (the inner circle's offset is ignored: close enough to sample)
      const [, , r0, x1, y1, r1] = style.c as [number, number, number, number, number, number];
      t = (Math.hypot(x - x1, y - y1) - r0) / (r1 - r0 || 1);
    }
    t = Math.max(0, Math.min(1, t));
    const s = style.stops;
    if (t <= s[0]![0]) return s[0]![1];
    for (let i = 1; i < s.length; i++) {
      if (t <= s[i]![0]) {
        const [a, ca] = s[i - 1]!, [b, cb] = s[i]!;
        const k = (t - a) / (b - a || 1);
        return ca.map((v, j) => v + (cb[j]! - v) * k) as Rgba;
      }
    }
    return s[s.length - 1]![1];
  };
  /** The pixel at (x, y) after every fill that covers it, over an empty canvas. */
  const sample = (x: number, y: number): [number, number, number] => {
    let px: [number, number, number] = [0, 0, 0];
    for (const op of ops) {
      const inside = 'rect' in op.shape
        ? x >= op.shape.rect[0] && x < op.shape.rect[0] + op.shape.rect[2] && y >= op.shape.rect[1] && y < op.shape.rect[1] + op.shape.rect[3]
        : Math.hypot(x - op.shape.disc[0], y - op.shape.disc[1]) <= op.shape.disc[2];
      if (!inside) continue;
      const [r, gg, b, a] = at(op.style, x, y);
      px = [px[0] + (r - px[0]) * a, px[1] + (gg - px[1]) * a, px[2] + (b - px[2]) * a];
    }
    return px;
  };
  return { g: g as unknown as CanvasRenderingContext2D, sample };
}
const luminance = ([r, g, b]: [number, number, number]) => (0.2126 * r + 0.7152 * g + 0.0722 * b) / 255;

const dark = backdropPalette(compileTheme(builtinTheme('signal')!.appearance));
const light = backdropPalette(compileTheme(builtinTheme('paper')!.appearance));
const W = 1600, H = 1000;
// near the top (sky and light only), mid-left, and low on the right (inside the planet in the scene)
const POINTS: Array<[number, number]> = [[W * 0.5 + 0.37, 9.41], [W * 0.21 + 0.13, H * 0.48 + 0.29], [W * 0.66 + 0.17, H - 6.53]];

describe('the backdrop in the theme’s colours (Theme Studio, 2026-11-20)', () => {
  for (const kind of ['scene', 'abstract', 'plain'] as const) {
    it(`${kind}: a light theme paints light where a dark theme paints dark`, () => {
      const d = recorder();
      paint(d.g, W, H, kind, dark);
      const l = recorder();
      paint(l.g, W, H, kind, light);
      for (const [x, y] of POINTS) {
        expect(luminance(d.sample(x, y)), `dark at ${x},${y}`).toBeLessThan(0.08);
        expect(luminance(l.sample(x, y)), `light at ${x},${y}`).toBeGreaterThan(0.75);
      }
    });
  }

  it('keeps the three kinds distinct on a light theme: the plain stage is flat, the others carry their light and planet', () => {
    const shots = Object.fromEntries((['scene', 'abstract', 'plain'] as const).map((kind) => {
      const r = recorder();
      paint(r.g, W, H, kind, light);
      return [kind, POINTS.map(([x, y]) => r.sample(x, y))];
    }));
    const differs = (a: Array<[number, number, number]>, b: Array<[number, number, number]>) => a.some((p, i) => p.some((v, j) => Math.abs(v - b[i]![j]!) > 1.5));
    expect(differs(shots.plain!, shots.abstract!)).toBe(true);
    expect(differs(shots.abstract!, shots.scene!)).toBe(true);
    expect(differs(shots.plain!, shots.scene!)).toBe(true);
  });

  it('takes its colours from the theme: the stage and the accent, and a light theme is marked light', () => {
    expect(light.dark).toBe(false);
    expect(dark.dark).toBe(true);
    const paper = compileTheme(builtinTheme('paper')!.appearance);
    expect(light.stage.join(' ')).toBe(paper.vars['--th-surface-stage-rgb']);
    expect(light.accent.join(' ')).toBe(paper.vars['--th-accent-base-rgb']);
    expect(light.key).not.toBe(dark.key);
    expect(backdropPalette(paper).key).toBe(light.key);
  });
});
