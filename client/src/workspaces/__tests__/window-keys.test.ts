import { afterEach, describe, expect, it, vi } from 'vitest';
import { attachWindowKeys, setPaletteOpener } from '../keys';
import { useWorkspaces } from '../store';

/**
 * The shell's keys in a panel or workspace window (2026-11-03): that window's elements belong to its own page, so they
 * are not instances of the main page's Element and HTMLElement. Found while checking workspace windows: menus there
 * closed before a click, and a terminal or a text field there was not recognised.
 */

afterEach(() => {
  setPaletteOpener(undefined);
  vi.unstubAllGlobals();
});

type Listener = (e: unknown) => void;
function fakeWindow() {
  const listeners = new Map<string, Listener[]>();
  return {
    document: { querySelector: () => null },
    addEventListener: (t: string, f: Listener) => void listeners.set(t, [...(listeners.get(t) ?? []), f]),
    removeEventListener: (t: string, f: Listener) => void listeners.set(t, (listeners.get(t) ?? []).filter((x) => x !== f)),
    fire: (t: string, e: unknown) => (listeners.get(t) ?? []).forEach((f) => f(e)),
  };
}

describe('keys in a panel or workspace window', () => {
  it('know a terminal and a text field there, though its elements are not this page’s', () => {
    // this page's own element classes; the window's elements are another page's, as in a real second window
    vi.stubGlobal('Element', class {});
    vi.stubGlobal('HTMLElement', class {});
    const win = fakeWindow();
    const palette = vi.fn();
    setPaletteOpener(palette);
    const off = attachWindowKeys(win as never);
    const key = (k: string, target: object, mods: { ctrl?: boolean; alt?: boolean } = {}) => win.fire('keydown', { key: k, ctrlKey: !!mods.ctrl, metaKey: false, shiftKey: false, altKey: !!mods.alt, target, preventDefault: vi.fn() });
    const terminal = { tagName: 'DIV', isContentEditable: false, closest: (sel: string) => (sel.includes('.xterm') ? {} : null) };
    const field = { tagName: 'INPUT', isContentEditable: false, closest: () => null };
    // Ctrl+K in the window's terminal is the terminal's, not the palette's
    key('k', terminal, { ctrl: true });
    expect(palette).not.toHaveBeenCalled();
    // and Ctrl+B while typing in a field there leaves the navigation alone
    const before = useWorkspaces.getState().prefs.library.open;
    key('b', field, { ctrl: true });
    expect(useWorkspaces.getState().prefs.library.open).toBe(before);
    // elsewhere in that window Ctrl+K opens the palette
    key('k', { tagName: 'DIV', isContentEditable: false, closest: () => null }, { ctrl: true });
    expect(palette).toHaveBeenCalledTimes(1);
    off();
  });
});

