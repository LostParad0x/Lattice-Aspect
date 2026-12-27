import { describe, expect, it } from 'vitest';
import { paint, paintable } from '../Backdrop';

/** A 2D context stand-in that, like the browser's, refuses a negative arc radius, and records every radius it got. */
function stubContext() {
  const radii: number[] = [];
  const gradient = { addColorStop: () => undefined };
  const g = new Proxy({} as Record<string, unknown>, {
    get(target, key) {
      if (key === 'arc') return (_x: number, _y: number, r: number) => {
        if (r < 0) throw new Error(`Failed to execute 'arc' on 'CanvasRenderingContext2D': The radius provided (${r}) is negative.`);
        radii.push(r);
      };
      if (key === 'createLinearGradient' || key === 'createRadialGradient') return () => gradient;
      if (typeof key === 'string' && key in target) return target[key];
      return () => undefined;
    },
    set(target, key, value) {
      target[key as string] = value;
      return true;
    },
  });
  return { g: g as unknown as CanvasRenderingContext2D, radii };
}

describe('the backdrop at any window size (2026-10-22)', () => {
  it('waits for a window with a real size before painting', () => {
    expect(paintable(0, 0)).toBe(false);
    expect(paintable(1, 1)).toBe(false);
    expect(paintable(1, 600)).toBe(false);
    expect(paintable(2, 2)).toBe(true);
    expect(paintable(375, 820)).toBe(true);
  });

  it('paints every kind without a negative radius, from 2×2 to 3440×1440', () => {
    for (const [w, h] of [[2, 2], [375, 820], [507, 1024], [1180, 820], [3440, 1440]] as const) {
      for (const kind of ['scene', 'abstract', 'plain'] as const) {
        const { g, radii } = stubContext();
        expect(() => paint(g, w, h, kind)).not.toThrow();
        expect(radii.every((r) => r >= 0)).toBe(true);
      }
    }
  });

  it('the 1×1 window that blanked the app is the one the size check keeps out', () => {
    const { g } = stubContext();
    expect(() => paint(g, 1, 1, 'scene')).toThrow(/negative/);
    expect(paintable(1, 1)).toBe(false);
  });
});
