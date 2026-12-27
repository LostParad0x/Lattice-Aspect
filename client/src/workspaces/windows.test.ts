import { afterEach, describe, expect, it, vi } from 'vitest';
import type { WindowGeometry } from '@shared/windows';
import { WindowsController } from './windows';
import { autoScaleForDisplay } from './scale';
import { popoutPanelIds, splitDirection, windowLabel } from './placement';

afterEach(() => vi.unstubAllGlobals());

const root = () => {
  const attrs = new Map<string, string>();
  return { style: {} as Record<string, string>, dataset: {} as Record<string, string>, attrs, getAttribute: (a: string) => attrs.get(a) ?? null, setAttribute: (a: string, v: string) => void attrs.set(a, v), removeAttribute: (a: string) => void attrs.delete(a) };
};
type Fake = { name: string; closed: boolean; innerWidth: number; innerHeight: number; document: { documentElement: ReturnType<typeof root> }; listeners: Record<string, () => void>; addEventListener: (t: string, f: () => void) => void; removeEventListener: () => void };
function fakeWindow(name: string, innerWidth: number, innerHeight: number): Fake {
  const w: Fake = { name, closed: false, innerWidth, innerHeight, document: { documentElement: root() }, listeners: {}, addEventListener: (t, f) => void (w.listeners[t] = f), removeEventListener: () => undefined };
  return w;
}

// The owner’s 3440 x 1440 main monitor, a 1080 x 1920 portrait and a 4K, all at Windows' 100 %
const geo = (name: string, displayId: number, workArea: WindowGeometry['workArea'], maximized = false): WindowGeometry => ({ name, bounds: { x: workArea.x + 40, y: workArea.y + 40, width: 900, height: 700 }, workArea, displayId, scaleFactor: 1, maximized });
const MAIN = { x: 0, y: 0, width: 3440, height: 1400 };
const PORTRAIT = { x: -1080, y: -240, width: 1080, height: 1880 };
const FOURK = { x: 3440, y: 0, width: 3840, height: 2120 };

function setup() {
  let publish!: (g: WindowGeometry[]) => void;
  const place = vi.fn();
  const main = fakeWindow('main', 2752, 1120);
  const doc = { documentElement: root() };
  vi.stubGlobal('document', doc);
  vi.stubGlobal('window', { ...main, setTimeout: (f: () => void) => (f(), 1), aosDesktop: { windows: { geometry: async () => null, onGeometry: (cb: typeof publish) => ((publish = cb), () => undefined), place } } });
  const c = new WindowsController();
  c.start();
  return { c, publish: (g: WindowGeometry[]) => publish(g), place, doc };
}

describe('each window at its own monitor’s scale', () => {
  it('gives a popout the main window’s workspace frame and takes it away again, and leaves its theme to its own host (2026-11-20)', () => {
    const { c, doc, publish } = setup();
    doc.documentElement.setAttribute('data-identity', 'signal');
    doc.documentElement.setAttribute('data-frame', 'workspace');
    const pop = fakeWindow('dv-g1', 900, 700);
    pop.document.documentElement.setAttribute('data-shell', 'spatial');
    // the popout's own theme host put another workspace's motif there: the main window's is never copied over it
    pop.document.documentElement.setAttribute('data-identity', 'ember');
    c.attach(pop as unknown as Window, () => ['p_a']);
    expect(pop.document.documentElement.getAttribute('data-identity')).toBe('ember');
    expect(pop.document.documentElement.getAttribute('data-frame')).toBe('workspace');
    expect(pop.document.documentElement.getAttribute('data-shell')).toBe('spatial');
    // ?frame=off on the main window's page: the next update of the popout follows it
    doc.documentElement.removeAttribute('data-frame');
    publish([geo('main', 1, MAIN), geo('dv-g1', 1, MAIN)]);
    expect(pop.document.documentElement.getAttribute('data-frame')).toBeNull();
    expect(pop.document.documentElement.getAttribute('data-identity')).toBe('ember');
  });

  it('corrects the zoom every same-origin window shares, per popout, and follows a move to another monitor', () => {
    const { c, publish } = setup();
    c.setMain(1.25, 'auto', 1);
    const pop = fakeWindow('dv-g1', 900, 1700);
    publish([geo('main', 1, MAIN), geo('dv-g1', 2, PORTRAIT)]);
    c.attach(pop as unknown as Window, () => ['p_a']);
    // portrait 1080 x 1880 at 100 %: automatic is 100 %, under the main window's 125 %
    expect(c.targetFor('dv-g1')).toBe(1);
    expect(pop.document.documentElement.style.zoom).toBe('0.8');
    expect(pop.document.documentElement.dataset.form).toBe('portrait');
    // dragged onto the 4K: that monitor's own 160 %, and landscape once it is resized wide
    pop.innerWidth = 1800;
    pop.innerHeight = 1000;
    publish([geo('main', 1, MAIN), geo('dv-g1', 3, FOURK)]);
    expect(c.targetFor('dv-g1')).toBe(1.6);
    expect(pop.document.documentElement.style.zoom).toBe('1.28');
    expect(pop.document.documentElement.dataset.form).toBe('landscape');
    // back on the main monitor: no correction at all
    publish([geo('main', 1, MAIN), geo('dv-g1', 1, MAIN)]);
    expect(pop.document.documentElement.style.zoom).toBe('');
  });

  it('beside the main window on its monitor, a popout reads exactly like it (even when the main window is small)', () => {
    const { c, publish } = setup();
    // a 1600 x 1000 main window on the 3440 x 1440 monitor keeps 100 % (it needs the room); the monitor alone would say 125 %
    c.setMain(1, 'auto', 1);
    const pop = fakeWindow('dv-g5', 900, 1300);
    publish([geo('main', 1, MAIN), geo('dv-g5', 1, MAIN)]);
    c.attach(pop as unknown as Window, () => ['p_e']);
    expect(c.targetFor('dv-g5')).toBe(1);
    expect(pop.document.documentElement.style.zoom).toBe('');
    expect(pop.document.documentElement.dataset.form).toBe('portrait');
  });

  it('a chosen scale is the same in every window, so no popout needs a correction', () => {
    const { c, publish } = setup();
    c.setMain(1.4, 'fixed', 1.4);
    const pop = fakeWindow('dv-g2', 1000, 800);
    publish([geo('main', 1, MAIN), geo('dv-g2', 2, PORTRAIT)]);
    c.attach(pop as unknown as Window, () => ['p_b']);
    expect(pop.document.documentElement.style.zoom).toBe('');
  });

  it('gives a popout reopened from a layout its saved place, and remembers where a live one is', () => {
    const { c, publish, place } = setup();
    const saved = { bounds: { x: -1000, y: -200, width: 900, height: 1600 }, displayId: 2, maximized: true };
    c.expect([{ panelIds: ['p_x', 'p_y'], placement: saved }]);
    c.attach(fakeWindow('dv-g3', 900, 1600) as unknown as Window, () => ['p_y']);
    expect(place).toHaveBeenCalledWith('dv-g3', saved);
    // only once: the same panels opening again later are not moved back
    c.attach(fakeWindow('dv-g4', 900, 1600) as unknown as Window, () => ['p_x']);
    expect(place).toHaveBeenCalledTimes(1);
    publish([geo('main', 1, MAIN), geo('dv-g3', 2, PORTRAIT, true)]);
    expect(c.placementOf('dv-g3')).toEqual({ bounds: { x: -1040, y: -200, width: 900, height: 700 }, displayId: 2, maximized: true });
  });

  it('tells listeners when a window moved (so the arrangement saves), not when nothing changed', () => {
    const { c, publish } = setup();
    const cb = vi.fn();
    c.subscribe(cb);
    publish([geo('main', 1, MAIN), geo('dv-g1', 2, PORTRAIT)]);
    publish([geo('main', 1, MAIN), geo('dv-g1', 2, PORTRAIT)]);
    expect(cb).toHaveBeenCalledTimes(1);
    publish([geo('main', 1, MAIN), geo('dv-g1', 3, FOURK)]);
    expect(cb).toHaveBeenCalledTimes(2);
  });

  it('marks the main window’s own form from its size', () => {
    const { doc } = setup();
    expect(doc.documentElement.dataset.form).toBe('landscape');
  });
});

describe('automatic scale per monitor', () => {
  it('matches the main window’s rule for representative monitors', () => {
    expect(autoScaleForDisplay({ width: 1920, height: 1040 })).toBe(1);
    expect(autoScaleForDisplay({ width: 2560, height: 1400 })).toBe(1.25);
    expect(autoScaleForDisplay({ width: 3440, height: 1400 })).toBe(1.25);
    expect(autoScaleForDisplay({ width: 3840, height: 2120 })).toBe(1.6);
    expect(autoScaleForDisplay({ width: 1080, height: 1880 })).toBe(1);
    expect(autoScaleForDisplay({ width: 0, height: 0 })).toBe(1);
  });
});

describe('placement in a window’s own shape', () => {
  it('splits right when wide, stacks below when tall and narrow, else tabs', () => {
    expect(splitDirection(1800, 900, 320, 200)).toBe('right');
    expect(splitDirection(900, 1700, 520, 200)).toBe('below');
    expect(splitDirection(600, 500, 320, 200)).toBe('within');
    expect(splitDirection(700, 1000, 520, 500)).toBe('within');
  });

  it('names a panel window in menus by its first tabs', () => {
    expect(windowLabel(['Canvas'])).toBe('Canvas');
    expect(windowLabel(['Agents', 'Canvas'])).toBe('Agents, Canvas');
    expect(windowLabel(['Agents', ' ', 'Canvas', 'Terminal', 'Notes'])).toBe('Agents, Canvas +2');
    expect(windowLabel([])).toBe('Panel window');
  });

  it('lists the panels of a saved popout, single group or split', () => {
    expect(popoutPanelIds({ position: null, data: { id: 'g1', views: ['p_a', 'p_b'] } as never })).toEqual(['p_a', 'p_b']);
    const grid = { root: { type: 'branch', size: 1, data: [{ type: 'leaf', size: 1, data: { id: 'g1', views: ['p_a'] } }, { type: 'leaf', size: 1, data: { id: 'g2', views: ['p_c', 'p_d'] } }] }, width: 1, height: 1, orientation: 'VERTICAL' };
    expect(popoutPanelIds({ position: null, grid: grid as never })).toEqual(['p_a', 'p_c', 'p_d']);
  });
});
