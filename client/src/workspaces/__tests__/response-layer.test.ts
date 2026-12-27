import { describe, expect, it } from 'vitest';
import { attachResponseLayer, motionAllowed, overlays, rippleReach, tiltAt } from '../response-layer';

describe('the response layer (2026-10-28)', () => {
  it('moves only when the Motion setting or, without one, the system allows it', () => {
    expect(motionAllowed('on', true)).toBe(true);
    expect(motionAllowed('off', false)).toBe(false);
    expect(motionAllowed(null, false)).toBe(true);
    expect(motionAllowed(null, true)).toBe(false);
  });

  it('turns a card away on the side the pointer presses, flat at its centre, at most its reach at the edges', () => {
    expect(tiltAt(0.5, 0.5, { x: 6, y: 8 })).toEqual({ rx: 0, ry: 0 });
    expect(tiltAt(1, 0, { x: 6, y: 8 })).toEqual({ rx: 6, ry: 8 });
    expect(tiltAt(0, 1, { x: 6, y: 8 })).toEqual({ rx: -6, ry: -8 });
    // outside the card it holds at the edge
    expect(tiltAt(3, -2, { x: 6, y: 8 })).toEqual({ rx: 6, ry: 8 });
  });

  it('grows the ripple until it reaches the farthest corner', () => {
    expect(rippleReach(0, 0, 160, 0)).toBe(20);
    expect(rippleReach(80, 15, 160, 30)).toBeCloseTo((Math.hypot(80, 15) * 2) / 16);
  });

  it('traces a panel content overlay back to the group it sits over, not a neighbour', () => {
    const group = { left: 615, right: 1373, top: 60, bottom: 785 };
    expect(overlays({ left: 616, right: 1372, top: 101, bottom: 784 }, group)).toBe(true);
    expect(overlays({ left: 616, right: 1372, top: 796, bottom: 1039 }, group)).toBe(false);
    expect(overlays({ left: 252, right: 605, top: 101, bottom: 544 }, group)).toBe(false);
  });

  it('does nothing without a window to answer in', () => {
    const detach = attachResponseLayer({ defaultView: null, documentElement: {} } as unknown as Document);
    expect(() => detach()).not.toThrow();
  });
});
