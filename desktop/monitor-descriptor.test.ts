import { describe, expect, it } from 'vitest';
import { rescueBox, parseSettings } from './policy.js';
import { describeDisplay, displayLabel, matchDisplay, parsePlacement, placeOnDisplay, withMonitor, type DisplayInfo, type WindowPlacement } from '../shared/windows.js';

/**
 * Remembering monitors by more than Electron's id (2026-11-06, Herdr H4): a placement keeps a descriptor of its monitor
 * and is matched by it when Windows renumbers the displays; when nothing matches, the existing rescue applies. The shell
 * composes the two exactly so (desktop/main.ts `landing`).
 */

// The owner’s three monitors (2026-11-03): two 3440 × 1440 at 100 %, the primary and one above it, and a 1440 × 2560 portrait
// on the left at 125 % (1152 × 2048 device-independent pixels). Work areas leave the taskbar out.
const primary: DisplayInfo = { id: 101, bounds: { x: 0, y: 0, width: 3440, height: 1440 }, workArea: { x: 0, y: 0, width: 3440, height: 1392 }, scaleFactor: 1, primary: true, label: 'DELL AW3423DW' };
const above: DisplayInfo = { id: 102, bounds: { x: 0, y: -1440, width: 3440, height: 1440 }, workArea: { x: 0, y: -1440, width: 3440, height: 1392 }, scaleFactor: 1, primary: false, label: 'DELL AW3423DW' };
const portrait: DisplayInfo = { id: 103, bounds: { x: -1152, y: -300, width: 1152, height: 2048 }, workArea: { x: -1152, y: -300, width: 1152, height: 2000 }, scaleFactor: 1.25, primary: false, label: 'LG HDR QHD' };
const before = [primary, above, portrait];
/** The same monitors after Windows handed out new ids (a driver update, a dock): same places, new numbers. */
const renumbered = before.map((d) => ({ ...d, id: d.id + 900 }));
const landing = (p: WindowPlacement, displays: DisplayInfo[]) => {
  const at = placeOnDisplay(p, displays);
  return rescueBox(at.bounds, [displays.find((d) => d.primary)!, ...displays.filter((d) => !d.primary)].map((d) => ({ id: d.id, workArea: d.workArea })), at.displayId);
};
const savedOn = (d: DisplayInfo, bounds = { x: d.workArea.x + 100, y: d.workArea.y + 80, width: 1000, height: 900 }): WindowPlacement => ({ bounds, displayId: d.id, monitor: describeDisplay(d, before) });

describe('a monitor found again after Windows renumbers it', () => {
  it('describes a monitor as displayLabel names it: its own name, physical size, scaling and side of the primary', () => {
    expect(describeDisplay(portrait, before)).toEqual({ name: 'LG HDR QHD', width: 1440, height: 2560, scale: 1.25, side: 'left', area: portrait.workArea });
    expect(describeDisplay(above, before).side).toBe('above');
    expect(displayLabel(portrait, before)).toBe('Portrait, left · 1440 × 2560 (LG HDR QHD)');
    expect(displayLabel(above, before)).toBe('Above · 3440 × 1440 (DELL AW3423DW)');
  });

  it('places the window on the matching monitor when the ids changed, telling the two identical monitors apart by side', () => {
    for (const d of before) {
      const p = savedOn(d);
      const now = renumbered.find((x) => x.label === d.label && x.bounds.y === d.bounds.y)!;
      expect(matchDisplay(p, renumbered)?.id).toBe(now.id);
      expect(landing(p, renumbered)).toEqual(p.bounds);
    }
    // without the descriptor (an older placement) the id is simply gone: the rescue keeps the box only if it is reachable
    const old = { bounds: savedOn(above).bounds, displayId: above.id };
    expect(matchDisplay(old, renumbered)).toBeUndefined();
  });

  it('moves the window with its monitor when that monitor now sits elsewhere on the desktop', () => {
    const p = savedOn(portrait);
    // the portrait monitor moved to the right of the primary and came back with a new id
    const moved = { ...portrait, id: 777, bounds: { x: 3440, y: 0, width: 1152, height: 2048 }, workArea: { x: 3440, y: 0, width: 1152, height: 2000 } };
    const now = [primary, above, moved];
    // its side changed, but it is the only monitor of its kind, so it is still found
    expect(matchDisplay(p, now)?.id).toBe(777);
    const box = landing(p, now);
    expect(box.x).toBeGreaterThanOrEqual(3440);
    expect(box.x + box.width).toBeLessThanOrEqual(3440 + 1152);
    expect(box).toMatchObject({ y: 80, width: 1000, height: 900 });
  });

  it('when nothing matches, or the match is not unique, the existing rescue applies', () => {
    // the portrait monitor is unplugged: its window comes back centred on the primary
    const p = savedOn(portrait, { x: -1100, y: -200, width: 1000, height: 1800 });
    const without = renumbered.filter((d) => d.label !== 'LG HDR QHD');
    expect(matchDisplay(p, without)).toBeUndefined();
    expect(landing(p, without)).toEqual(rescueBox(p.bounds, [without[0]!, without[1]!].map((d) => ({ id: d.id, workArea: d.workArea }))));
    expect(landing(p, without)).toEqual({ x: 1220, y: 70, width: 1000, height: 1253 });
    // two identical monitors and neither on the saved side: ambiguous, so rescued rather than guessed
    const sideless = { ...savedOn(above), monitor: { ...describeDisplay(above, before), side: 'below' as const } };
    expect(matchDisplay(sideless, renumbered)).toBeUndefined();
  });

  it('keeps the descriptor through every stored placement, and drops a damaged one', () => {
    const p = savedOn(above);
    expect(parsePlacement(JSON.parse(JSON.stringify(p)))).toEqual(p);
    expect(parseSettings({ mainWindow: p }).mainWindow).toEqual(p);
    expect(parsePlacement({ ...p, monitor: { ...p.monitor, side: 'sideways' } })).toEqual({ bounds: p.bounds, displayId: p.displayId });
    expect(parsePlacement({ ...p, monitor: { ...p.monitor, width: 1e9 } })!.monitor).toBeUndefined();
    expect(withMonitor({ bounds: p.bounds }, { monitor: p.monitor })).toEqual({ bounds: p.bounds, monitor: p.monitor });
    expect(withMonitor({ bounds: p.bounds }, undefined)).toEqual({ bounds: p.bounds });
  });
});
