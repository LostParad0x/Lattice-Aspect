import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { ThemeView } from '../runtime';
import { onThemeFor } from '../useTheme';

/** The theme hosts as onThemeFor uses them: apply listeners, each document's view, and which documents have a host. */
const hosts = vi.hoisted(() => {
  const listeners = new Set<(doc: Document, view: unknown) => void>();
  const views = new Map<unknown, unknown>();
  const offs: Array<ReturnType<typeof vi.fn>> = [];
  return {
    listeners,
    views,
    offs,
    themeHosts: {
      onApply: vi.fn((fn: (doc: Document, view: unknown) => void) => {
        listeners.add(fn);
        const off = vi.fn(() => void listeners.delete(fn));
        offs.push(off);
        return off;
      }),
      of: (doc: unknown) => (doc && views.has(doc) ? { view: views.get(doc) } : undefined),
      viewFor: (doc: unknown) => (doc && views.has(doc) ? views.get(doc) : views.get((globalThis as { document?: unknown }).document)),
    },
  };
});
vi.mock('../runtime', () => ({ themeHosts: hosts.themeHosts }));

const doc = (name: string) => ({ name }) as unknown as Document;
const view = (name: string) => ({ name }) as unknown as ThemeView;
const apply = (d: Document, v: ThemeView) => {
  hosts.views.set(d, v);
  for (const fn of [...hosts.listeners]) fn(d, v);
};

beforeEach(() => {
  hosts.listeners.clear();
  hosts.views.clear();
  hosts.offs.length = 0;
});
afterEach(() => vi.unstubAllGlobals());

describe('onThemeFor (Theme Studio, 2026-11-20)', () => {
  it("calls back now and after each apply to the element's own document, never another's", () => {
    const main = doc('main'), panel = doc('panel');
    hosts.views.set(main, view('main-1'));
    hosts.views.set(panel, view('panel-1'));
    const el = { ownerDocument: panel } as unknown as Element;
    const seen: string[] = [];
    onThemeFor(() => el, (v) => seen.push((v as unknown as { name: string }).name));
    expect(seen).toEqual(['panel-1']);
    apply(main, view('main-2'));
    expect(seen).toEqual(['panel-1']);
    apply(panel, view('panel-2'));
    expect(seen).toEqual(['panel-1', 'panel-2']);
  });

  it('follows the element when it moves to another document, with no render in between', () => {
    const main = doc('main'), panel = doc('panel');
    hosts.views.set(main, view('main-1'));
    hosts.views.set(panel, view('panel-1'));
    const el = { ownerDocument: main } as { ownerDocument: Document };
    const seen: string[] = [];
    onThemeFor(() => el as unknown as Element, (v) => seen.push((v as unknown as { name: string }).name));
    // moved into the panel window (Dockview moves the element; React does not render it again)
    el.ownerDocument = panel;
    apply(panel, view('panel-2'));
    expect(seen).toEqual(['main-1', 'panel-2']);
    // the window it left changes: not its theme any more
    apply(main, view('main-2'));
    expect(seen).toEqual(['main-1', 'panel-2']);
    // moved back while nothing was applied there: the next apply anywhere hands it its document's view
    el.ownerDocument = main;
    apply(panel, view('panel-3'));
    expect(seen).toEqual(['main-1', 'panel-2', 'main-2']);
    apply(main, view('main-3'));
    expect(seen).toEqual(['main-1', 'panel-2', 'main-2', 'main-3']);
  });

  it('an element in a document with no host follows the main document', () => {
    const main = doc('main'), stray = doc('stray');
    vi.stubGlobal('document', main);
    hosts.views.set(main, view('main-1'));
    const el = { ownerDocument: stray } as unknown as Element;
    const seen: string[] = [];
    onThemeFor(() => el, (v) => seen.push((v as unknown as { name: string }).name));
    apply(main, view('main-2'));
    expect(seen).toEqual(['main-1', 'main-2']);
  });

  it('stops after the unsubscribe and leaves no listener behind', () => {
    const main = doc('main');
    hosts.views.set(main, view('main-1'));
    const el = { ownerDocument: main } as unknown as Element;
    const fn = vi.fn();
    const off = onThemeFor(() => el, fn);
    expect(hosts.listeners.size).toBe(1);
    off();
    expect(hosts.offs[0]).toHaveBeenCalledTimes(1);
    expect(hosts.listeners.size).toBe(0);
    apply(main, view('main-2'));
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('waits for an element that is not there yet, and ignores applies while it is gone', () => {
    const main = doc('main');
    hosts.views.set(main, view('main-1'));
    let el: Element | null = null;
    const fn = vi.fn();
    onThemeFor(() => el, fn);
    expect(fn).not.toHaveBeenCalled();
    apply(main, view('main-2'));
    expect(fn).not.toHaveBeenCalled();
    el = { ownerDocument: main } as unknown as Element;
    apply(main, view('main-3'));
    expect(fn).toHaveBeenCalledTimes(1);
  });
});
