import { describe, expect, it } from 'vitest';
import { CHILD_LIMITS, childAllowed, childKind, parseSettings, popoutAllowed, reachable, rescueBox, type DisplayArea } from './policy.js';

// Three monitors as Windows reports them in device-independent pixels: a 2560 x 1440 primary at 100 %, a portrait
// 1080 x 1920 on its left, and a 4K at 150 % (2560 x 1440 DIP) on its right. Work areas leave the taskbar out.
const primary: DisplayArea = { id: 1, workArea: { x: 0, y: 0, width: 2560, height: 1400 } };
const portrait: DisplayArea = { id: 2, workArea: { x: -1080, y: -240, width: 1080, height: 1880 } };
const fourK: DisplayArea = { id: 3, workArea: { x: 2560, y: 0, width: 2560, height: 1400 } };

describe('window rescue across monitors', () => {
  it('keeps a window on its own monitor while that monitor is connected', () => {
    const box = { x: -1000, y: -200, width: 900, height: 1700 };
    expect(rescueBox(box, [primary, portrait, fourK], 2)).toEqual(box);
    expect(rescueBox({ x: 3000, y: 100, width: 1200, height: 900 }, [primary, portrait, fourK], 3)).toEqual({ x: 3000, y: 100, width: 1200, height: 900 });
  });

  it('brings a window back when its monitor is unplugged: centred on the primary, never off-screen', () => {
    const onPortrait = { x: -1000, y: -200, width: 900, height: 1700 };
    const placed = rescueBox(onPortrait, [primary, fourK], 2);
    expect(placed).toEqual({ x: 830, y: 70, width: 900, height: 1260 });
    expect(reachable(placed, [primary.workArea])).toBe(true);
    const onFourK = rescueBox({ x: 3000, y: 100, width: 1200, height: 900 }, [primary], 3);
    expect(onFourK).toEqual({ x: 680, y: 250, width: 1200, height: 900 });
  });

  it('leaves a reachable window where it is when it has no remembered monitor', () => {
    expect(rescueBox({ x: 100, y: 100, width: 800, height: 600 }, [primary])).toEqual({ x: 100, y: 100, width: 800, height: 600 });
  });

  it('pulls a window whose title strip slipped past an edge back inside', () => {
    expect(reachable({ x: 100, y: -500, width: 800, height: 600 }, [primary.workArea])).toBe(false);
    const placed = rescueBox({ x: 100, y: -500, width: 800, height: 600 }, [primary]);
    expect(reachable(placed, [primary.workArea])).toBe(true);
    expect(placed.y).toBeGreaterThanOrEqual(0);
  });

  it('shrinks a window larger than the display it lands on', () => {
    const placed = rescueBox({ x: -5000, y: -5000, width: 5000, height: 3000 }, [primary]);
    expect(placed.width).toBeLessThanOrEqual(2560);
    expect(placed.height).toBeLessThanOrEqual(1400);
    expect(reachable(placed, [primary.workArea])).toBe(true);
  });

  it('with no displays reported, changes nothing', () => {
    expect(rescueBox({ x: 1, y: 2, width: 300, height: 200 }, [])).toEqual({ x: 1, y: 2, width: 300, height: 200 });
  });
});

describe('main window placement in desktop settings', () => {
  it('keeps a valid placement and drops a damaged one without refusing the settings', () => {
    expect(parseSettings({ repoPath: 'C:\\Dev\\Agentic-OS', mainWindow: { bounds: { x: -1080, y: 0, width: 1080, height: 1880 }, displayId: 2, maximized: false } })).toEqual({ repoPath: 'C:\\Dev\\Agentic-OS', mainWindow: { bounds: { x: -1080, y: 0, width: 1080, height: 1880 }, displayId: 2, maximized: false } });
    expect(parseSettings({ repoPath: 'C:\\Dev\\Agentic-OS', mainWindow: { bounds: 'big' } })).toEqual({ repoPath: 'C:\\Dev\\Agentic-OS' });
  });
});

describe('workspace windows beside panel windows (2026-11-03)', () => {
  it('tells a workspace window from a panel window by its frame name, the app’s own popout page either way', () => {
    expect(childKind('aos-ws-k3j2h1')).toBe('workspace');
    expect(childKind('dv-1-g4')).toBe('panel');
    const origin = 'http://127.0.0.1:4872';
    expect(popoutAllowed(origin + '/popout.html', 'aos-ws-k3j2h1', origin)).toBe(true);
    expect(popoutAllowed(origin + '/', 'aos-ws-k3j2h1', origin)).toBe(false);
  });

  it('counts each kind against its own limit, so eight panel windows never stop a workspace window', () => {
    const panels = Array.from({ length: CHILD_LIMITS.panel }, (_, i) => `dv-1-g${i}`);
    expect(childAllowed('dv-1-g99', panels)).toBe(false);
    expect(childAllowed('aos-ws-one', panels)).toBe(true);
    const workspaces = Array.from({ length: CHILD_LIMITS.workspace }, (_, i) => `aos-ws-w${i}`);
    expect(childAllowed('aos-ws-seven', [...panels, ...workspaces])).toBe(false);
    expect(childAllowed('dv-1-g0', workspaces)).toBe(true);
    // a window already counted (adopted after it was allowed) is not counted twice
    expect(childAllowed('aos-ws-w0', workspaces)).toBe(true);
  });
});
