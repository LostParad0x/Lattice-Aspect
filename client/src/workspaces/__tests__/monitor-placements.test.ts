import { afterEach, describe, expect, it, vi } from 'vitest';
import { describeDisplay, matchDisplay, type DisplayInfo, type WindowGeometry } from '@shared/windows';
import { WindowsController } from '../windows';
import { placeOn } from '../PresetsDialog';

/** Saved places carry their monitor's descriptor (2026-11-06, Herdr H4): every place the page saves, and one picked by hand. */

afterEach(() => vi.unstubAllGlobals());

const primary: DisplayInfo = { id: 1, bounds: { x: 0, y: 0, width: 3440, height: 1440 }, workArea: { x: 0, y: 0, width: 3440, height: 1392 }, scaleFactor: 1, primary: true, label: 'DELL AW3423DW' };
const portrait: DisplayInfo = { id: 2, bounds: { x: -1152, y: -300, width: 1152, height: 2048 }, workArea: { x: -1152, y: -300, width: 1152, height: 2000 }, scaleFactor: 1.25, primary: false, label: 'LG HDR QHD' };
const all = [primary, portrait];

describe('saved places keep their monitor’s descriptor', () => {
  it('placementOf copies the descriptor the shell reported (workspace windows, presets and popouts all read it)', () => {
    let publish!: (g: WindowGeometry[]) => void;
    vi.stubGlobal('document', { documentElement: { style: {}, dataset: {}, getAttribute: () => null, setAttribute: () => undefined, removeAttribute: () => undefined } });
    vi.stubGlobal('window', { name: 'main', innerWidth: 2752, innerHeight: 1120, setTimeout: (f: () => void) => (f(), 1), addEventListener: () => undefined, removeEventListener: () => undefined, aosDesktop: { windows: { geometry: async () => null, onGeometry: (cb: typeof publish) => ((publish = cb), () => undefined), place: vi.fn() } } });
    const c = new WindowsController();
    c.start();
    const monitor = describeDisplay(portrait, all);
    publish([{ name: 'aos-ws-w1', bounds: { x: -1100, y: -200, width: 1000, height: 1600 }, workArea: portrait.workArea, displayId: 2, scaleFactor: 1.25, maximized: false, monitor }, { name: 'main', bounds: { x: 40, y: 40, width: 900, height: 700 }, workArea: primary.workArea, displayId: 1, scaleFactor: 1, maximized: false }]);
    expect(c.placementOf('aos-ws-w1')).toEqual({ bounds: { x: -1100, y: -200, width: 1000, height: 1600 }, displayId: 2, maximized: false, monitor });
    // an older shell reports no descriptor: the place is as before
    expect(c.placementOf('main')).toEqual({ bounds: { x: 40, y: 40, width: 900, height: 700 }, displayId: 1, maximized: false });
  });

  it('a monitor picked by hand in the presets editor is saved with its own descriptor, and found again renumbered', () => {
    const p = placeOn({ bounds: { x: 100, y: 100, width: 1720, height: 1000 }, displayId: 1 }, portrait, all);
    expect(p.displayId).toBe(2);
    expect(p.monitor).toEqual(describeDisplay(portrait, all));
    const renumbered = [{ ...primary, id: 11 }, { ...portrait, id: 12 }];
    expect(matchDisplay(p, renumbered)?.id).toBe(12);
    // moving it on from a monitor that was renumbered since: the old place is found by its descriptor
    const again = placeOn({ ...p, displayId: 99 }, renumbered[0]!, renumbered);
    expect(again.bounds.x).toBeGreaterThanOrEqual(0);
    expect(again.monitor!.side).toBe('primary');
  });
});
