import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * The shell's polish (2026-11-03, the daily-use audit's wave 2): the new keys act on the window they are pressed in and
 * never while typing, focus moves between groups by where they are drawn, a ninth panel window is refused with a word
 * instead of silently, and the panels' glow reads the same crew as the strip.
 */

vi.mock('../api', () => ({ wsApi: { prefs: vi.fn(async () => ({})), put: vi.fn(), pushClosed: vi.fn(), load: vi.fn(), create: vi.fn() } }));

import { attachWindowKeys, SHORTCUTS } from '../keys';
import { docks, neighbourGroup } from '../dock';
import { useWorkspaces } from '../store';
import { useApp } from '../../store';
import { glowCrew } from '../IdentityMotif';
import { heatOf } from '../identity';
import type { CrewMember } from '../crew';

type Listener = (e: unknown) => void;
function fakeWindow(name = '') {
  const listeners = new Map<string, Listener[]>();
  const attrs = new Set<string>();
  const w = {
    name,
    closed: false,
    document: { querySelector: () => null, documentElement: { toggleAttribute: (a: string) => (attrs.has(a) ? attrs.delete(a) : attrs.add(a)) } },
    attrs,
    addEventListener: (t: string, f: Listener) => void listeners.set(t, [...(listeners.get(t) ?? []), f]),
    removeEventListener: (t: string, f: Listener) => void listeners.set(t, (listeners.get(t) ?? []).filter((x) => x !== f)),
    dispatchEvent: vi.fn(),
    requestAnimationFrame: (f: () => void) => f(),
    fire: (t: string, e: unknown) => (listeners.get(t) ?? []).forEach((f) => f(e)),
  };
  Object.assign(w.document, { defaultView: w });
  return w;
}
const plain = { tagName: 'DIV', isContentEditable: false, closest: () => null };
const field = { tagName: 'TEXTAREA', isContentEditable: false, closest: () => null };
function press(win: ReturnType<typeof fakeWindow>, key: string, mods: { ctrl?: boolean; alt?: boolean; shift?: boolean; altGr?: boolean; code?: string } = {}, target: object = plain) {
  const e = { key, code: mods.code, ctrlKey: !!mods.ctrl, metaKey: false, shiftKey: !!mods.shift, altKey: !!mods.alt, target, preventDefault: vi.fn(), getModifierState: (m: string) => m === 'AltGraph' && !!mods.altGr };
  win.fire('keydown', e);
  return e;
}

const main = docks.main;
const saved = { api: main.api, win: main.win };
afterEach(() => {
  main.api = saved.api;
  main.win = saved.win;
  vi.restoreAllMocks();
});

describe('the new keys', () => {
  let win: ReturnType<typeof fakeWindow>;
  let off: () => void;
  beforeEach(() => {
    win = fakeWindow();
    main.win = win as never;
    main.api = { activePanel: { id: 'p1' }, activeGroup: undefined, panels: [] } as never;
    off = attachWindowKeys(win as never);
  });
  afterEach(() => off());

  it('Ctrl+Alt+Z and Ctrl+Alt+Y undo and redo the layout of the window they are pressed in', () => {
    const undo = vi.spyOn(main, 'undo').mockResolvedValue();
    const redo = vi.spyOn(main, 'redo').mockResolvedValue();
    expect(press(win, 'z', { ctrl: true, alt: true }).preventDefault).toHaveBeenCalled();
    press(win, 'y', { ctrl: true, alt: true });
    expect(undo).toHaveBeenCalledTimes(1);
    expect(redo).toHaveBeenCalledTimes(1);
    // the key's place counts (a QWERTZ keyboard's Z is where Y is on QWERTY)
    press(win, 'y', { ctrl: true, alt: true, code: 'KeyZ' });
    expect(undo).toHaveBeenCalledTimes(2);
  });

  it('leave text alone: not while typing in a field, nor with AltGr (a character on many layouts), nor plain Ctrl+Z', () => {
    const undo = vi.spyOn(main, 'undo').mockResolvedValue();
    press(win, 'z', { ctrl: true, alt: true }, field);
    press(win, 'z', { ctrl: true, alt: true, altGr: true });
    press(win, 'z', { ctrl: true });
    expect(undo).not.toHaveBeenCalled();
  });

  it('Ctrl+Alt+Shift+Arrow moves focus between groups; Ctrl+Alt+Arrow still splits', () => {
    const focusGroup = vi.spyOn(main, 'focusGroup').mockImplementation(() => undefined);
    const split = vi.spyOn(main, 'split').mockImplementation(() => undefined);
    press(win, 'ArrowRight', { ctrl: true, alt: true, shift: true });
    press(win, 'ArrowUp', { ctrl: true, alt: true, shift: true });
    expect(focusGroup.mock.calls).toEqual([['right'], ['above']]);
    press(win, 'ArrowLeft', { ctrl: true, alt: true });
    expect(split).toHaveBeenCalledWith('p1', 'left');
    // in a terminal, neither
    press(win, 'ArrowDown', { ctrl: true, alt: true, shift: true }, { tagName: 'DIV', isContentEditable: false, closest: (s: string) => (s.includes('.xterm') ? {} : null) });
    expect(focusGroup).toHaveBeenCalledTimes(2);
  });

  it('Ctrl+Shift+M puts the cursor in the active conversation’s message box, else the first conversation’s', () => {
    const focus = vi.fn();
    const textarea = { focus };
    const content = { isConnected: true, querySelector: (sel: string) => (sel.includes('.ag-composer textarea') ? textarea : null) };
    const conv = { id: 'c1', view: { content: { element: content } }, group: { element: { ownerDocument: win.document } } };
    vi.spyOn(main, 'ws').mockReturnValue({ panels: { p1: { type: 'editor' }, c1: { type: 'conversation' } } } as never);
    const bring = vi.spyOn(main, 'focus').mockImplementation(() => undefined);
    main.api = { activePanel: { id: 'p1' }, panels: [{ id: 'p1' }, conv] } as never;
    expect(press(win, 'M', { ctrl: true, shift: true }).preventDefault).toHaveBeenCalled();
    expect(bring).toHaveBeenCalledWith('c1');
    expect(focus).toHaveBeenCalledTimes(1);
    // the active one when it is a conversation, without moving anything
    main.api = { activePanel: conv, panels: [conv] } as never;
    press(win, 'm', { ctrl: true, shift: true });
    expect(bring).toHaveBeenCalledTimes(1);
    expect(focus).toHaveBeenCalledTimes(2);
  });

  it('Ctrl+B in a workspace window acts on that window, not the main window’s navigation', () => {
    const wsWin = fakeWindow('aos-ws-abc123');
    const offWs = attachWindowKeys(wsWin as never);
    const before = useWorkspaces.getState().prefs.library.open;
    press(wsWin, 'b', { ctrl: true });
    expect(useWorkspaces.getState().prefs.library.open).toBe(before);
    expect(wsWin.attrs.has('data-wswin-bare')).toBe(true);
    press(wsWin, 'b', { ctrl: true });
    expect(wsWin.attrs.has('data-wswin-bare')).toBe(false);
    // in the main window it is still the navigation
    press(win, 'b', { ctrl: true });
    expect(useWorkspaces.getState().prefs.library.open).toBe(!before);
    offWs();
  });

  it('the cheat sheet lists every binding, the tab gestures included', () => {
    const keys = SHORTCUTS.flatMap((g) => g.items.map((i) => i.keys));
    for (const k of ['Ctrl+K', 'Ctrl+Shift+P', 'Ctrl+Shift+W', 'Ctrl+Shift+T', 'Ctrl+Shift+Enter', 'Ctrl+Tab', 'Ctrl+Shift+M', 'Ctrl+Alt+Arrow', 'Ctrl+Alt+Shift+Arrow', 'Ctrl+Alt+Z', 'Ctrl+Alt+Y', 'Ctrl+1 … Ctrl+9', 'Ctrl+B', 'Double-click a tab', 'Middle-click a tab']) expect(keys, k).toContain(k);
  });
});

describe('focus between groups', () => {
  // a 2 x 2 grid with a wide one below: left top, right top, then the bottom spanning both
  const groups = [
    { id: 'lt', box: { x: 0, y: 0, w: 500, h: 400 } },
    { id: 'rt', box: { x: 510, y: 0, w: 500, h: 400 } },
    { id: 'bot', box: { x: 0, y: 410, w: 1010, h: 300 } },
    { id: 'hidden', box: { x: 2000, y: 0, w: 0, h: 0 } },
  ];
  const from = (id: string) => groups.find((g) => g.id === id)!.box;
  const others = (id: string) => groups.filter((g) => g.id !== id);
  it('goes to the group drawn next to it that way, and nowhere past an edge', () => {
    expect(neighbourGroup(from('lt'), others('lt'), 'right')).toBe('rt');
    expect(neighbourGroup(from('lt'), others('lt'), 'below')).toBe('bot');
    expect(neighbourGroup(from('rt'), others('rt'), 'left')).toBe('lt');
    expect(neighbourGroup(from('bot'), others('bot'), 'above')).toBeDefined();
    expect(neighbourGroup(from('rt'), others('rt'), 'right')).toBeUndefined();
    expect(neighbourGroup(from('lt'), others('lt'), 'above')).toBeUndefined();
  });
});

describe('the panel-window limit', () => {
  it('a ninth panel window is refused with a toast, not dropped silently', async () => {
    const toast = vi.fn();
    const keep = useApp.getState().toast;
    useApp.setState({ toast });
    const popouts = Array.from({ length: 8 }, (_, i) => ({ id: `g${i}`, panels: [], api: { location: { type: 'popout', getWindow: () => ({ name: `pw${i}` }) } } }));
    const addPopoutGroup = vi.fn(async () => true);
    const panel = { id: 'p9', api: { location: { type: 'grid' } }, group: { panels: [] } };
    main.api = { groups: popouts, getPanel: (id: string) => (id === 'p9' ? panel : undefined), addPopoutGroup } as never;
    await main.popout('p9');
    await main.popoutGroup('p9');
    expect(addPopoutGroup).not.toHaveBeenCalled();
    expect(toast).toHaveBeenCalledTimes(2);
    expect(String(toast.mock.calls[0]![0])).toMatch(/At most 8 panel windows/);
    // with one fewer, it opens
    main.api = { groups: popouts.slice(1), getPanel: () => panel, addPopoutGroup } as never;
    await main.popout('p9');
    expect(addPopoutGroup).toHaveBeenCalledTimes(1);
    useApp.setState({ toast: keep });
  });
});

describe('the panels’ glow', () => {
  it('reads the merged crew: a conversation panel showing a working observed session glows', () => {
    const member = { key: 'o:claude:abc', kind: 'session', sessionKey: 'claude:abc', provider: 'claude', slot: 5, tone: 'busy' } as unknown as CrewMember;
    const idle = { key: 'o:codex:z', kind: 'session', sessionKey: 'codex:z', provider: 'codex', slot: 2, tone: 'idle' } as unknown as CrewMember;
    const crew = glowCrew([member, idle]);
    expect(crew.busy).toBe(1);
    const heat = heatOf({ p1: { type: 'conversation', params: { sessionKey: 'claude:abc' } }, p2: { type: 'conversation', params: { sessionKey: 'codex:z' } } }, crew, false);
    expect(heat.get('p1')?.slot).toBe(5);
    expect(heat.has('p2')).toBe(false);
  });
});
