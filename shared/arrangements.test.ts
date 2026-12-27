import { describe, expect, it } from 'vitest';
import { arrangementForm, boxOnDisplay, displayLabel, type DisplayInfo } from './windows.js';
import { keepPanelWindows, layoutForForm, layoutPanelIds, restackLayout, sanitizePresets, sanitizeWindows, withFormLayout, WS_LIMITS, type SerializedLayout, type WorkspaceRecord } from './workspaces.js';

/** Portrait arrangements, workspace windows and window presets (2026-11-03, docs/MULTI-MONITOR.md milestones 3-5). */

const leaf = (id: string, views: string[], size = 400) => ({ type: 'leaf' as const, data: { id, views, activeView: views[0] }, size });
const panelsOf = (ids: string[]) => Object.fromEntries(ids.map((id) => [id, { id, contentComponent: 'notes', title: id }]));
/** Explorer | (Editor over Terminal) | Conversation, as Dockview serializes a 3440 x 1440 window. */
const landscape = (): SerializedLayout => ({
  grid: {
    root: { type: 'branch', size: 1400, data: [leaf('g1', ['p_exp'], 600), { type: 'branch', size: 1900, data: [leaf('g2', ['p_ed'], 900), leaf('g3', ['p_term'], 500)] }, leaf('g4', ['p_conv'], 940)] },
    width: 3440,
    height: 1400,
    orientation: 'HORIZONTAL',
  },
  panels: panelsOf(['p_exp', 'p_ed', 'p_term', 'p_conv']),
});

// The owner’s monitors (2026-11-03): two 3440 x 1440, the primary at 0,0 and one above it, and a 1440 x 2560 portrait on the left
const PRIMARY: DisplayInfo = { id: 1, bounds: { x: 0, y: 0, width: 3440, height: 1440 }, workArea: { x: 0, y: 0, width: 3440, height: 1392 }, scaleFactor: 1, primary: true, label: '' };
const ABOVE: DisplayInfo = { id: 2, bounds: { x: 0, y: -1440, width: 3440, height: 1440 }, workArea: { x: 0, y: -1440, width: 3440, height: 1392 }, scaleFactor: 1, primary: false, label: 'DELL U3423WE' };
const PORTRAIT: DisplayInfo = { id: 3, bounds: { x: -1440, y: -560, width: 1440, height: 2560 }, workArea: { x: -1440, y: -560, width: 1440, height: 2512 }, scaleFactor: 1, primary: false, label: '' };

describe('which arrangement a window shows', () => {
  it('is portrait only while the window is taller than 1.1 × its width, a narrow strip included', () => {
    expect(arrangementForm(3440, 1392)).toBe('landscape');
    expect(arrangementForm(1440, 2512)).toBe('portrait');
    // the portrait monitor at 150 %, and a narrow strip that is tall: portrait, not a third arrangement
    expect(arrangementForm(960, 1675)).toBe('portrait');
    expect(arrangementForm(600, 1300)).toBe('portrait');
    expect(arrangementForm(700, 400)).toBe('landscape');
    // square-ish stays landscape, so dragging through square does not flip back and forth
    expect(arrangementForm(1000, 1050)).toBe('landscape');
    expect(arrangementForm(0, 0)).toBe('landscape');
  });
});

describe('the portrait arrangement', () => {
  it('restacks the landscape one: columns become rows, the splits inside them turn, proportions stay', () => {
    const r = restackLayout(landscape());
    expect(r.grid.orientation).toBe('VERTICAL');
    expect([r.grid.width, r.grid.height]).toEqual([1400, 3440]);
    // the same panels in the same order and the same sizes (now heights, of a height that is the old width)
    expect(layoutPanelIds(r)).toEqual(['p_exp', 'p_ed', 'p_term', 'p_conv']);
    expect((r.grid.root.data as Array<{ size?: number }>).map((n) => n.size)).toEqual([600, 1900, 940]);
    // turning it back gives the landscape one, and the original is not changed
    expect(restackLayout(r)).toEqual(landscape());
  });

  it('is the workspace’s own once it has one, else restacked from the other; none without either', () => {
    const own = restackLayout(landscape());
    own.grid.root = { type: 'branch', data: [leaf('g9', ['p_conv', 'p_exp', 'p_ed', 'p_term'])] };
    expect(layoutForForm({ layout: landscape() }, 'landscape')).toEqual(landscape());
    expect(layoutForForm({ layout: landscape() }, 'portrait')?.grid.orientation).toBe('VERTICAL');
    expect(layoutForForm({ layout: landscape(), portraitLayout: own }, 'portrait')).toBe(own);
    // a workspace first arranged in portrait has no landscape one yet
    expect(layoutForForm({ layout: null, portraitLayout: own }, 'landscape')?.grid.orientation).toBe('HORIZONTAL');
    expect(layoutForForm({ layout: null }, 'portrait')).toBeNull();
  });

  it('is saved in its own place, leaving the other shape’s as it was', () => {
    const ws: Pick<WorkspaceRecord, 'layout' | 'portraitLayout' | 'name'> = { layout: landscape(), name: 'Build' };
    const p = restackLayout(landscape());
    const saved = withFormLayout(ws, 'portrait', p);
    expect(saved.layout).toEqual(landscape());
    expect(saved.portraitLayout).toBe(p);
    expect(withFormLayout(saved, 'landscape', null).portraitLayout).toBe(p);
    // nothing left to show in portrait: the next portrait view is restacked again
    expect('portraitLayout' in withFormLayout(saved, 'portrait', null)).toBe(false);
  });

  it('keeps the panel windows open now when the window changes shape', () => {
    const shown = landscape();
    // the terminal is in its own window on the portrait monitor
    shown.grid.root = { type: 'branch', size: 1400, data: [leaf('g1', ['p_exp']), leaf('g2', ['p_ed']), leaf('g4', ['p_conv'])] };
    shown.popoutGroups = [{ data: { id: 'g7', views: ['p_term'] }, gridReferenceGroup: 'g2', position: { left: -1400, top: 0, width: 900, height: 1200 }, window: { bounds: { x: -1400, y: 0, width: 900, height: 1200 }, displayId: 3 } }];
    const target = restackLayout(landscape());
    // the target's own window (a stale one) gives way to the window open now
    target.popoutGroups = [{ data: { id: 'g8', views: ['p_conv'] }, position: null }];
    const out = keepPanelWindows(target, shown)!;
    expect(out.popoutGroups).toEqual(shown.popoutGroups);
    expect(layoutPanelIds({ ...out, popoutGroups: undefined }).sort()).toEqual(['p_conv', 'p_ed', 'p_exp']);
    expect(layoutPanelIds(out).filter((id) => id === 'p_term')).toHaveLength(1);
    expect(out.panels.p_term).toBeDefined();
    // g2 is in the target too, so the window still knows where to go back
    expect(out.popoutGroups![0]!.gridReferenceGroup).toBe('g2');
    // without panel windows the target is used as it is
    expect(keepPanelWindows(landscape(), landscape())).toEqual(landscape());
  });

  it('keeps one empty group when every panel is in a window of its own, and lets go of a group that is not there', () => {
    const shown: SerializedLayout = { ...landscape(), popoutGroups: [{ grid: landscape().grid, gridReferenceGroup: 'gone', position: null }] };
    const out = keepPanelWindows(landscape(), shown)!;
    expect(out.grid.root.type).toBe('branch');
    expect(layoutPanelIds({ ...out, popoutGroups: undefined })).toEqual([]);
    expect(out.popoutGroups![0]!.gridReferenceGroup).toBeUndefined();
  });
});

describe('workspace windows as stored', () => {
  it('keeps known shapes, one window per workspace, sane places, only workspaces that exist', () => {
    const known = new Set(['ws_a', 'ws_b', 'ws_c']);
    const raw = [
      { id: 'abc123', workspaceId: 'ws_a', placement: { bounds: { x: -1440, y: -560, width: 1440, height: 2512 }, displayId: 3, maximized: true } },
      { id: 'abc123', workspaceId: 'ws_b' },
      { id: 'def456', workspaceId: 'ws_a' },
      { id: 'BAD ID', workspaceId: 'ws_b' },
      { id: 'ghi789', workspaceId: 'ws_gone' },
      { id: 'jkl012', workspaceId: 'ws_c', placement: { bounds: { x: 0, y: 0, width: 5, height: 5 } } },
      'junk',
    ];
    expect(sanitizeWindows(raw, known)).toEqual([
      { id: 'abc123', workspaceId: 'ws_a', placement: { bounds: { x: -1440, y: -560, width: 1440, height: 2512 }, displayId: 3, maximized: true } },
      { id: 'jkl012', workspaceId: 'ws_c' },
    ]);
    expect(sanitizeWindows(Array.from({ length: 20 }, (_, i) => ({ id: `w${i}`, workspaceId: `ws_${i}` })))).toHaveLength(WS_LIMITS.windows);
    expect(sanitizeWindows({ not: 'a list' })).toEqual([]);
  });
});

describe('window presets as stored', () => {
  it('keeps a named set of windows, never one workspace twice or the main window’s again', () => {
    const at = '2026-11-03T12:00:00.000Z';
    const out = sanitizePresets([
      {
        id: 'wp_mission',
        name: '  Mission\u0007 Control ',
        main: { workspaceId: 'ws_build', placement: { bounds: { x: 0, y: 0, width: 3440, height: 1392 }, displayId: 1, maximized: true } },
        windows: [{ workspaceId: 'ws_research', placement: { bounds: { x: 0, y: -1440, width: 3440, height: 1392 }, displayId: 2 } }, { workspaceId: 'ws_research' }, { workspaceId: 'ws_build' }, { workspaceId: 'ws_monitor', placement: 'junk' }],
        createdAt: at,
        updatedAt: at,
      },
      { id: 'wp_mission', name: 'Duplicate id', main: {}, windows: [] },
      { id: 'wp_blank', name: '   ', main: {}, windows: [] },
      { id: 'bad id', name: 'x', main: {}, windows: [] },
    ]);
    expect(out).toEqual([
      {
        id: 'wp_mission',
        name: 'Mission  Control',
        main: { workspaceId: 'ws_build', placement: { bounds: { x: 0, y: 0, width: 3440, height: 1392 }, displayId: 1, maximized: true } },
        windows: [{ workspaceId: 'ws_research', placement: { bounds: { x: 0, y: -1440, width: 3440, height: 1392 }, displayId: 2 } }, { workspaceId: 'ws_monitor' }],
        createdAt: at,
        updatedAt: at,
      },
    ]);
  });
});

describe('monitors in the preset editor', () => {
  it('names Robin’s three by shape, size and where they sit', () => {
    const all = [PRIMARY, ABOVE, PORTRAIT];
    expect(displayLabel(PRIMARY, all)).toBe('Primary · 3440 × 1440');
    expect(displayLabel(ABOVE, all)).toBe('Above · 3440 × 1440 (DELL U3423WE)');
    expect(displayLabel(PORTRAIT, all)).toBe('Portrait, left · 1440 × 2560');
    expect(displayLabel({ ...ABOVE, scaleFactor: 1.25, bounds: { ...ABOVE.bounds, width: 2752, height: 1152 } }, all)).toBe('Above · 3440 × 1440 (DELL U3423WE)');
  });

  it('moves a window onto another monitor keeping its share of the area and its spot, always inside', () => {
    // the right half of the primary, onto the portrait monitor
    const half = { x: 1720, y: 0, width: 1720, height: 1392 };
    expect(boxOnDisplay(half, PRIMARY.workArea, PORTRAIT.workArea)).toEqual({ x: -720, y: -560, width: 720, height: 2512 });
    // a box hanging off the edge comes back inside
    const off = boxOnDisplay({ x: 3300, y: 1300, width: 900, height: 700 }, PRIMARY.workArea, ABOVE.workArea);
    expect(off.x + off.width).toBeLessThanOrEqual(3440);
    expect(off.y + off.height).toBeLessThanOrEqual(-1440 + 1392);
    // never smaller than a usable window
    expect(boxOnDisplay({ x: 0, y: 0, width: 10, height: 10 }, PRIMARY.workArea, PORTRAIT.workArea)).toMatchObject({ width: 320, height: 200 });
  });
});
