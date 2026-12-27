import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { PanelRecord, SerializedLayout, WorkspaceRecord } from '@shared/workspaces';
import { layoutPanelIds } from '@shared/workspaces';

/**
 * Several windows (2026-11-03, docs/MULTI-MONITOR.md milestones 3-5): a dock per window, each with its own workspace and
 * its own landscape and portrait arrangements, and window presets restored from what is open. Dockview is a stand-in
 * here (it lays nothing out); what is checked is what each dock asks of it and what it saves.
 */

const saved = vi.hoisted(() => ({ puts: [] as Array<{ ws: WorkspaceRecord; base: number }> }));
vi.mock('../api', () => ({
  wsApi: {
    put: vi.fn(async (ws: WorkspaceRecord, base: number) => {
      saved.puts.push({ ws: JSON.parse(JSON.stringify(ws)), base });
      return { ...ws, revision: base + 1, updatedAt: '2026-11-03T12:00:00.000Z' };
    }),
    prefs: vi.fn(async () => ({})),
    pushClosed: vi.fn(async (c: object) => ({ ...c, id: 'closed_1', closedAt: '2026-11-03T12:00:00.000Z' })),
    load: vi.fn(),
    create: vi.fn(),
  },
}));

import { appendToLayout, dock, docks, type DockController } from '../dock';
import { mainThemeWorkspace, useWorkspaces } from '../store';
import { useApp } from '../../store';
import { planRestore } from '../presets';
import { wsApi } from '../api';

type Listener = (e?: unknown) => void;
/** A window stand-in: a size, its listeners, and timers that follow vitest's fake clock. */
function fakeWindow(innerWidth: number, innerHeight: number) {
  const listeners = new Map<string, Listener[]>();
  const w = {
    innerWidth,
    innerHeight,
    name: '',
    closed: false,
    document: { querySelector: () => null },
    addEventListener: (t: string, f: Listener) => void listeners.set(t, [...(listeners.get(t) ?? []), f]),
    removeEventListener: (t: string, f: Listener) => void listeners.set(t, (listeners.get(t) ?? []).filter((x) => x !== f)),
    setTimeout: (f: () => void, ms?: number) => setTimeout(f, ms),
    clearTimeout: (id?: number) => clearTimeout(id),
    focus: vi.fn(),
    fire: (t: string, e: unknown = {}) => (listeners.get(t) ?? []).forEach((f) => f(e)),
    resize(width: number, height: number) {
      w.innerWidth = width;
      w.innerHeight = height;
      w.fire('resize');
    },
  };
  return w;
}

/** A Dockview stand-in: it keeps the layout it was given, and adds panels to it as Dockview would. */
function fakeApi() {
  let layout: SerializedLayout | null = null;
  const panels: Array<{ id: string; title: string; group: { panels: unknown[] }; api: Record<string, unknown> }> = [];
  const removed: Listener[] = [];
  const make = (id: string) => {
    const p = {
      id,
      title: '',
      group: { panels: [] as unknown[] },
      api: {
        location: { type: 'grid' },
        isVisible: true,
        setTitle: (t: string) => void (p.title = t),
        setActive: () => undefined,
        close: () => {
          panels.splice(panels.indexOf(p), 1);
          removed.forEach((f) => f(p));
        },
      },
    };
    return p;
  };
  const ev = () => ({ dispose: () => undefined });
  const api = {
    width: 1600,
    height: 900,
    groups: [] as unknown[],
    activeGroup: undefined,
    activePanel: undefined,
    fromJSONCalls: [] as SerializedLayout[],
    get panels() {
      return panels;
    },
    onDidLayoutChange: ev,
    onDidRemovePanel: (f: Listener) => {
      removed.push(f);
      return { dispose: () => undefined };
    },
    onDidAddPanel: ev,
    onDidActivePanelChange: ev,
    onDidMaximizedGroupChange: ev,
    onDidAddPopoutGroup: ev,
    onDidRemovePopoutGroup: ev,
    onDidOpenPopoutWindowFail: ev,
    hasMaximizedGroup: () => false,
    clear: () => {
      layout = null;
      panels.length = 0;
    },
    fromJSON: (l: SerializedLayout) => {
      api.fromJSONCalls.push(JSON.parse(JSON.stringify(l)));
      layout = JSON.parse(JSON.stringify(l));
      panels.length = 0;
      for (const id of layoutPanelIds(l)) panels.push(make(id));
    },
    toJSON: () => layout,
    getPanel: (id: string) => panels.find((p) => p.id === id),
    addPanel: (o: { id: string; component: string; title: string }) => {
      layout = appendToLayout(layout, { id: o.id, type: o.component, params: {}, context: { mode: 'follow' }, createdAt: '' }, o.title);
      panels.push(make(o.id));
    },
  };
  return api;
}

const rec = (id: string): PanelRecord => ({ id, type: 'notes', params: {}, context: { mode: 'pinned' }, createdAt: '2026-11-03T00:00:00.000Z' });
const leaf = (id: string, views: string[], size = 400) => ({ type: 'leaf' as const, data: { id, views, activeView: views[0] }, size });
const twoColumns = (a: string, b: string): SerializedLayout => ({
  grid: { root: { type: 'branch', size: 1400, data: [leaf('g1', [a], 1700), leaf('g2', [b], 1700)] }, width: 3400, height: 1400, orientation: 'HORIZONTAL' },
  panels: { [a]: { id: a, contentComponent: 'notes', title: a }, [b]: { id: b, contentComponent: 'notes', title: b } },
});
const workspace = (id: string, panels: string[]): WorkspaceRecord => ({ id, name: id === 'ws_a' ? 'Build' : 'Research', projectId: null, layout: twoColumns(panels[0]!, panels[1]!), panels: Object.fromEntries(panels.map((p) => [p, rec(p)])), createdAt: '2026-11-03T00:00:00.000Z', updatedAt: '2026-11-03T00:00:00.000Z', revision: 1 });

let mainWin: ReturnType<typeof fakeWindow>;
const opened: DockController[] = [];

beforeEach(() => {
  vi.useFakeTimers();
  saved.puts.length = 0;
  mainWin = fakeWindow(3440, 1392);
  vi.stubGlobal('window', mainWin);
  useWorkspaces.setState({ status: 'ready', convoFocus: {}, workspaces: [workspace('ws_a', ['p_a1', 'p_a2']), workspace('ws_b', ['p_b1', 'p_b2'])], order: ['ws_a', 'ws_b'], activeId: 'ws_a', wins: {}, closed: [], save: { state: 'saved' }, readOnly: undefined, form: 'landscape' });
  useApp.setState({ toasts: [] });
});

afterEach(() => {
  for (const c of opened.splice(0)) docks.drop(c.name);
  docks.main.detach();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Home appearance', () => {
  it('keeps the last main workspace theme without opening it, and drops a removed workspace', async () => {
    const previous = useWorkspaces.getState().prefs;
    try {
      useWorkspaces.getState().setPrefs({ activeWorkspaceId: 'ws_a' });
      docks.main.attach(fakeApi() as never, mainWin as never);
      await vi.advanceTimersByTimeAsync(10);
      await docks.main.switchTo('ws_b');
      expect(mainThemeWorkspace(useWorkspaces.getState())).toBe('ws_b');
      await docks.main.showHome();
      const home = useWorkspaces.getState();
      expect(home.active()).toBeUndefined();
      expect(mainThemeWorkspace(home)).toBe('ws_b');
      expect(mainThemeWorkspace({ ...home, workspaces: home.workspaces.filter(w => w.id !== 'ws_b') })).toBeUndefined();
      expect(mainThemeWorkspace({ ...home, prefs: { ...home.prefs, activeWorkspaceId: undefined } })).toBeUndefined();
    } finally {
      useWorkspaces.setState({ prefs: previous });
    }
  });
});

describe('Tool placement notices', () => {
  it('keeps the location hint separate from alerts and expires it after the usual interval', async () => {
    docks.main.attach(fakeApi() as never, mainWin as never);
    await vi.advanceTimersByTimeAsync(10);
    dock.open('notes', {}, { another: true });
    const { toast } = useApp.getState();
    toast('Check the connection', 'danger');
    expect(useApp.getState().toasts).toMatchObject([
      { kind: 'placement', text: expect.stringMatching(/^Opened .+ in the main layout\.$/) },
      { kind: 'danger', text: 'Check the connection' },
    ]);
    await vi.advanceTimersByTimeAsync(4500);
    expect(useApp.getState().toasts).toMatchObject([{ kind: 'danger', text: 'Check the connection' }]);
  });
});

describe('Opening an inspection panel from the workspace', () => {
  it('pins the last shown managed conversation in this window only, without retargeting an existing pin', async () => {
    docks.main.attach(fakeApi() as never, mainWin as never);
    await vi.advanceTimersByTimeAsync(10);
    const a = 'a'.repeat(32), b = 'b'.repeat(32);
    const record = (id: string) => useWorkspaces.getState().active()!.panels[id]!;
    useWorkspaces.getState().setConvoFocus('ws_b', b);
    dock.open('conversation', { sessionKey: `codex:${a}` });
    useWorkspaces.getState().setConvoFocus('ws_a', a);
    for (const type of ['managed-activity', 'managed-context', 'managed-requests', 'managed-changes']) {
      const other = dock.open(type, { sessionId: b })!;
      const id = dock.open(type)!;
      expect(id).not.toBe(other);
      expect(record(other).params.sessionId).toBe(b);
      expect(record(id).context.mode).toBe('pinned');
      expect(record(id).params.sessionId).toBe(a);
      expect(dock.open(type)).toBe(id);
    }
    // A closed conversation can remain in the last-shown record. It is not a current selection.
    useWorkspaces.getState().setConvoFocus('ws_a', 'c'.repeat(32));
    expect(record(dock.open('managed-requests')!).params.sessionId).toBeUndefined();
    await vi.advanceTimersByTimeAsync(2000);
  });
});

describe('New agent drafts', () => {
  it('opens the requested project without retargeting scratch, another project, or an unfinished creation', async () => {
    docks.main.attach(fakeApi() as never, mainWin as never);
    await vi.advanceTimersByTimeAsync(10);
    const open = (projectId: string) => dock.open('new-managed', { projectId })!;
    const scratch = open('one');
    dock.setParams(scratch, { projectId: '', provider: 'claude', brief: 'Keep this in scratch' });
    const one = open('one');
    expect(one).not.toBe(scratch);
    dock.setParams(one, { provider: 'grok', brief: 'First project' });
    const two = open('two');
    expect(two).not.toBe(one);
    expect(open('one')).toBe(one);
    const record = (id: string) => useWorkspaces.getState().active()!.panels[id]!.params;
    expect(record(one)).toMatchObject({ provider: 'grok', projectId: 'one', brief: 'First project' });
    expect(record(scratch)).toMatchObject({ provider: 'claude', projectId: '', brief: 'Keep this in scratch' });
    dock.setParams(one, { createdSessionId: 'prior' });
    expect(open('one')).not.toBe(one);
    expect(record(one).createdSessionId).toBe('prior');
    await vi.advanceTimersByTimeAsync(2000);
  });
});

describe('the main window’s portrait arrangement', () => {
  it('restacks when the window turns portrait, saves portrait changes apart, and switches back on its own', async () => {
    const api = fakeApi();
    docks.main.attach(api as never, mainWin as never);
    await vi.advanceTimersByTimeAsync(10);
    expect(api.fromJSONCalls.at(-1)?.grid.orientation).toBe('HORIZONTAL');

    // the window is turned (or resized) taller than wide: once it settles, the arrangement is restacked
    mainWin.resize(1440, 2512);
    await vi.advanceTimersByTimeAsync(600);
    expect(useWorkspaces.getState().form).toBe('portrait');
    expect(api.fromJSONCalls.at(-1)?.grid.orientation).toBe('VERTICAL');
    expect(layoutPanelIds(api.fromJSONCalls.at(-1)!)).toEqual(['p_a1', 'p_a2']);
    // just looking at it saves nothing
    await vi.advanceTimersByTimeAsync(2000);
    expect(saved.puts).toHaveLength(0);

    // a tool added in portrait is saved in the portrait arrangement; the landscape one stays as it was
    const added = docks.main.open('notes', {}, { another: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(saved.puts).toHaveLength(1);
    const put = saved.puts[0]!.ws;
    expect(layoutPanelIds(put.portraitLayout!).sort()).toEqual(['p_a1', 'p_a2', added!].sort());
    expect(put.layout).toEqual(twoColumns('p_a1', 'p_a2'));

    // back to landscape: the landscape arrangement, with the new tool recovered into it as a tab
    mainWin.resize(3440, 1392);
    await vi.advanceTimersByTimeAsync(600);
    expect(useWorkspaces.getState().form).toBe('landscape');
    const back = api.fromJSONCalls.at(-1)!;
    expect(back.grid.orientation).toBe('HORIZONTAL');
    expect(api.panels.map((p) => p.id).sort()).toEqual(['p_a1', 'p_a2', added!].sort());
  });

  it('restacks this shape from the other on request, and Undo brings the arrangement back', async () => {
    const api = fakeApi();
    // Build has a portrait arrangement of its own: one column of tabs
    const own: SerializedLayout = { grid: { root: { type: 'branch', data: [leaf('g9', ['p_a2', 'p_a1'])] }, width: 1400, height: 3400, orientation: 'VERTICAL' }, panels: twoColumns('p_a1', 'p_a2').panels };
    useWorkspaces.setState((s) => ({ workspaces: s.workspaces.map((w) => (w.id === 'ws_a' ? { ...w, portraitLayout: own } : w)) }));
    docks.main.attach(api as never, mainWin as never);
    await vi.advanceTimersByTimeAsync(10);
    docks.main.restackFromOther();
    await vi.advanceTimersByTimeAsync(10);
    expect(api.fromJSONCalls.at(-1)!.grid.orientation).toBe('HORIZONTAL');
    expect(layoutPanelIds(api.fromJSONCalls.at(-1)!)).toEqual(['p_a2', 'p_a1']);
    expect(useWorkspaces.getState().history.canUndo).toBe(true);
    await docks.main.undo();
    expect(api.fromJSONCalls.at(-1)!.grid).toEqual(twoColumns('p_a1', 'p_a2').grid);
  });

  it('keeps landscape while the window is resized but stays wider than tall', async () => {
    const api = fakeApi();
    docks.main.attach(api as never, mainWin as never);
    await vi.advanceTimersByTimeAsync(10);
    const before = api.fromJSONCalls.length;
    mainWin.resize(1920, 1040);
    await vi.advanceTimersByTimeAsync(600);
    mainWin.resize(1200, 1300);
    await vi.advanceTimersByTimeAsync(600);
    expect(api.fromJSONCalls.length).toBe(before);
    expect(useWorkspaces.getState().form).toBe('landscape');
  });
});

describe('a workspace in its own window', () => {
  const second = async () => {
    const main = fakeApi();
    docks.main.attach(main as never, mainWin as never);
    const win = fakeWindow(1440, 2512);
    const api = fakeApi();
    const c = docks.create('aos-ws-t1');
    opened.push(c);
    c.bindWindow(win as never, 'ws_b');
    c.attach(api as never, win as never);
    await vi.advanceTimersByTimeAsync(10);
    return { main, win, api, c };
  };

  it('has its own dock and workspace, in its own window’s shape', async () => {
    const { main, api, c } = await second();
    expect(layoutPanelIds(main.fromJSONCalls.at(-1)!)).toEqual(['p_a1', 'p_a2']);
    // the portrait monitor: Research shows its portrait arrangement there
    expect(layoutPanelIds(api.fromJSONCalls.at(-1)!)).toEqual(['p_b1', 'p_b2']);
    expect(api.fromJSONCalls.at(-1)!.grid.orientation).toBe('VERTICAL');
    expect(c.wsId()).toBe('ws_b');
    expect(useWorkspaces.getState().wins['aos-ws-t1']).toMatchObject({ workspaceId: 'ws_b', form: 'portrait' });
    expect(useWorkspaces.getState().activeId).toBe('ws_a');
  });

  it('takes commands in the window used last, and a panel’s own window always', async () => {
    const { main, win, api } = await second();
    const inMain = dock.open('notes', {}, { another: true })!;
    expect(main.getPanel(inMain)).toBeDefined();
    expect(useWorkspaces.getState().workspaces.find((w) => w.id === 'ws_a')!.panels[inMain]).toBeDefined();
    // a click in the workspace window: what has no panel of its own goes there
    win.fire('pointerdown');
    const inSecond = dock.open('notes', {}, { another: true })!;
    expect(api.getPanel(inSecond)).toBeDefined();
    expect(useWorkspaces.getState().workspaces.find((w) => w.id === 'ws_b')!.panels[inSecond]).toBeDefined();
    expect(useWorkspaces.getState().workspaces.find((w) => w.id === 'ws_a')!.panels[inSecond]).toBeUndefined();
    // a call naming a panel goes to the window holding it, whichever was used last
    dock.setParams(inMain, { noteId: 'n1' });
    expect(useWorkspaces.getState().workspaces.find((w) => w.id === 'ws_a')!.panels[inMain]!.params).toEqual({ noteId: 'n1' });
    expect(dock.workspaceOf('p_b1')?.id).toBe('ws_b');
  });

  it('saves its own workspace with its own save state, and the main window’s is untouched', async () => {
    const { win } = await second();
    win.fire('pointerdown');
    dock.open('notes', {}, { another: true });
    await vi.advanceTimersByTimeAsync(1000);
    expect(saved.puts.map((p) => p.ws.id)).toEqual(['ws_b']);
    // in portrait there, so Research's portrait arrangement is the one saved
    expect(saved.puts[0]!.ws.portraitLayout).toBeDefined();
    expect(useWorkspaces.getState().wins['aos-ws-t1']!.save.state).toBe('saved');
    expect(useWorkspaces.getState().save.state).toBe('saved');
  });

  it('never shows one workspace in two windows: the window showing it comes forward instead', async () => {
    const { win, c } = await second();
    await docks.main.switchTo('ws_b');
    expect(useWorkspaces.getState().activeId).toBe('ws_a');
    expect(win.focus).toHaveBeenCalled();
    await c.switchTo('ws_a');
    expect(c.wsId()).toBe('ws_b');
    const said = useApp.getState().toasts.map((t) => t.text);
    expect(said).toContain('“Research” is open in its own window.');
    expect(said).toContain('“Build” is open in the main window.');
  });

  it('moves a panel into the workspace shown in another window, the same record, live', async () => {
    const { main, api } = await second();
    await dock.moveToWorkspace('p_a1', 'ws_b');
    expect(main.getPanel('p_a1')).toBeUndefined();
    expect(api.getPanel('p_a1')).toBeDefined();
    const st = useWorkspaces.getState();
    expect(st.workspaces.find((w) => w.id === 'ws_b')!.panels.p_a1).toEqual(rec('p_a1'));
    expect(st.workspaces.find((w) => w.id === 'ws_a')!.panels.p_a1).toBeUndefined();
  });
});

describe('restoring a window preset', () => {
  const names = (ids: string[]) => (id: string) => (ids.includes(id) ? `name of ${id}` : undefined);
  const place = { bounds: { x: 0, y: -1440, width: 3440, height: 1392 }, displayId: 2 };

  it('keeps a window already showing a preset’s workspace, closes the others and opens the rest', () => {
    const plan = planRestore({ main: { workspaceId: 'ws_build' }, windows: [{ workspaceId: 'ws_research', placement: place }, { workspaceId: 'ws_monitor' }] }, [{ name: 'aos-ws-1', workspaceId: 'ws_notes' }, { name: 'aos-ws-2', workspaceId: 'ws_research' }], names(['ws_build', 'ws_research', 'ws_monitor', 'ws_notes']), 'ws_notes');
    expect(plan).toEqual({ main: 'ws_build', keep: [{ name: 'aos-ws-2', placement: place }], close: ['aos-ws-1'], open: [{ workspaceId: 'ws_monitor' }], skipped: [] });
  });

  it('frees the main window’s workspace from a window first, and skips what is gone', () => {
    const plan = planRestore({ main: { workspaceId: 'ws_build' }, windows: [{ workspaceId: 'ws_gone' }, { workspaceId: 'ws_research' }] }, [{ name: 'aos-ws-1', workspaceId: 'ws_build' }], names(['ws_build', 'ws_research']), 'ws_research');
    // Build is in a window now: that window closes, the main window shows Build, Research opens in its own window
    expect(plan.close).toEqual(['aos-ws-1']);
    expect(plan.main).toBe('ws_build');
    expect(plan.open).toEqual([{ workspaceId: 'ws_research' }]);
    expect(plan.skipped).toEqual(['a window whose workspace was removed']);
  });

  it('leaves the main window showing its own when the preset’s workspace was removed', () => {
    const plan = planRestore({ main: { workspaceId: 'ws_gone' }, windows: [{ workspaceId: 'ws_research' }] }, [], names(['ws_research']), 'ws_research');
    expect(plan.main).toBe('ws_research');
    expect(plan.open).toEqual([]);
    expect(plan.skipped).toHaveLength(2);
  });
});

describe('a click on Home (2026-11-20 cross-check, F1)', () => {
  // Home shows in the main window while no workspace is open there: no active workspace and no dock attached
  const onHome = (newer: string) => useWorkspaces.setState((s) => ({ activeId: undefined, workspaces: s.workspaces.map((w) => (w.id === newer ? { ...w, updatedAt: '2026-11-20T09:00:00.000Z' } : w)) }));
  const inOwnWindow = (name: string, workspaceId: string) => {
    const c = docks.create(name);
    opened.push(c);
    c.bindWindow(fakeWindow(1440, 2512) as never, workspaceId);
    return c;
  };
  const settle = (p: Promise<boolean>) => {
    const out: { value?: boolean } = {};
    void p.then((v) => (out.value = v));
    return out;
  };

  it('opens in the newest workspace no other window shows, and answers only once the dock is ready', async () => {
    onHome('ws_a');
    // Build, the newer, is open in its own window: choosing it would only bring that window forward and open nothing
    inOwnWindow('aos-ws-home1', 'ws_a');
    const answer = settle(dock.showForHome(null));
    await vi.advanceTimersByTimeAsync(100);
    expect(useWorkspaces.getState().activeId).toBe('ws_b');
    expect(useApp.getState().toasts).toHaveLength(0);
    // the workspace is chosen but its dock has not attached yet (React draws DockHost after the switch): no answer yet
    expect(answer.value).toBeUndefined();
    docks.main.attach(fakeApi() as never, mainWin as never);
    await vi.advanceTimersByTimeAsync(50);
    expect(answer.value).toBe(true);
  });

  it('answers false when the dock never attaches, so the click opens nothing rather than into no dock', async () => {
    onHome('ws_b');
    const answer = settle(dock.showForHome(null));
    await vi.advanceTimersByTimeAsync(500);
    expect(useWorkspaces.getState().activeId).toBe('ws_b');
    expect(answer.value).toBeUndefined();
    await vi.advanceTimersByTimeAsync(600);
    expect(answer.value).toBe(false);
  });

  it('makes a new Empty workspace when every one is shown in another window, and is ready at once while one is open here', async () => {
    onHome('ws_a');
    inOwnWindow('aos-ws-home2', 'ws_a');
    inOwnWindow('aos-ws-home3', 'ws_b');
    const made: WorkspaceRecord = { id: 'ws_new', name: 'Empty', projectId: 'p1', layout: null, panels: {}, createdAt: '2026-11-20T09:00:00.000Z', updatedAt: '2026-11-20T09:00:00.000Z', revision: 0 };
    vi.mocked(wsApi.create).mockResolvedValueOnce(made);
    const answer = settle(dock.showForHome('p1'));
    await vi.advanceTimersByTimeAsync(100);
    expect(vi.mocked(wsApi.create).mock.calls.at(-1)?.[0]).toMatchObject({ templateId: 'empty', projectId: 'p1', panels: {} });
    expect(useWorkspaces.getState().activeId).toBe('ws_new');
    docks.main.attach(fakeApi() as never, mainWin as never);
    await vi.advanceTimersByTimeAsync(50);
    expect(answer.value).toBe(true);
    // a workspace open in the main window with its dock attached: nothing is switched or made
    const calls = vi.mocked(wsApi.create).mock.calls.length;
    expect(await dock.showForHome(null)).toBe(true);
    expect(vi.mocked(wsApi.create).mock.calls.length).toBe(calls);
    expect(useWorkspaces.getState().activeId).toBe('ws_new');
  });

  it('a tool asked for from Home with no workspace at all (a new install): an Empty one is made, then the tool opens in it', async () => {
    // package T2, the live trial: the navigation's entries did nothing from Home before the first workspace existed
    useWorkspaces.setState({ activeId: undefined, workspaces: [] });
    const made: WorkspaceRecord = { id: 'ws_first', name: 'Empty', projectId: null, layout: null, panels: {}, createdAt: '2026-11-22T09:00:00.000Z', updatedAt: '2026-11-22T09:00:00.000Z', revision: 0 };
    vi.mocked(wsApi.create).mockResolvedValueOnce(made);
    expect(dock.open('projects')).toBeUndefined();
    await vi.advanceTimersByTimeAsync(100);
    expect(vi.mocked(wsApi.create).mock.calls.at(-1)?.[0]).toMatchObject({ templateId: 'empty', panels: {} });
    expect(useWorkspaces.getState().activeId).toBe('ws_first');
  });
});
