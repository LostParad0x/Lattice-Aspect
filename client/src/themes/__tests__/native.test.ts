import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { ThemeView } from '../runtime';

/** The theme hosts and the desktop bridge as native.ts uses them. */
const env = vi.hoisted(() => {
  const listeners = new Set<(doc: Document, view: unknown) => void>();
  const kinds = new Map<unknown, string>();
  const views = new Map<unknown, unknown>();
  const state = { payload: {} as unknown, boot: { safe: false, off: false, override: undefined as string | undefined, cache: null as null | { native?: unknown } } };
  return {
    listeners,
    kinds,
    views,
    state,
    bridge: undefined as undefined | { window: Record<string, unknown> },
    themeHosts: {
      onApply: (fn: (doc: Document, view: unknown) => void) => {
        listeners.add(fn);
        return () => void listeners.delete(fn);
      },
      of: (doc: unknown) => (kinds.has(doc) ? { kind: kinds.get(doc), view: views.get(doc) } : undefined),
    },
  };
});
vi.mock('../runtime', () => ({ themeHosts: env.themeHosts, useThemes: { getState: () => env.state } }));
vi.mock('../../workspaces/desktop', () => ({ desktop: { get bridge() { return env.bridge; } } }));

import { nativeAppearanceSupported, startNativeAppearance } from '../native';

const main = { name: 'main' } as unknown as Document;
const popout = { name: 'popout' } as unknown as Document;
const view = (background: string, titleBar = '#111111', symbol = '#cccccc', previewing = false) => ({ compiled: { native: { background, titleBar, symbol } }, previewing }) as unknown as ThemeView;
const apply = (doc: Document, v: ThemeView) => {
  env.views.set(doc, v);
  for (const fn of [...env.listeners]) fn(doc, v);
};

let stop: (() => void) | undefined;
beforeEach(() => {
  stop?.();
  env.listeners.clear();
  env.kinds.clear();
  env.views.clear();
  env.kinds.set(main, 'main');
  env.kinds.set(popout, 'popout');
  env.state.payload = {};
  env.state.boot = { safe: false, off: false, override: undefined, cache: null };
  env.bridge = undefined;
  vi.stubGlobal('document', main);
});

describe('the window frame in the theme’s colours (Theme Studio, 2026-11-20)', () => {
  it('tells the shell once per changed appearance, for the main document only', () => {
    const setAppearance = vi.fn();
    env.bridge = { window: { setAppearance } };
    env.views.set(main, view('#07050a'));
    stop = startNativeAppearance();
    expect(nativeAppearanceSupported()).toBe(true);
    expect(setAppearance).toHaveBeenCalledTimes(1);
    expect(setAppearance).toHaveBeenLastCalledWith({ background: '#07050a', titleBar: '#111111', symbol: '#cccccc' });
    // the same colours again (another compile of the same theme, a refresh): nothing is sent
    apply(main, view('#07050a'));
    expect(setAppearance).toHaveBeenCalledTimes(1);
    // a panel window's theme is never the frame's
    apply(popout, view('#e7e4de', '#efede8', '#34313d'));
    expect(setAppearance).toHaveBeenCalledTimes(1);
    // the main window's theme changes: sent once
    apply(main, view('#e7e4de', '#efede8', '#34313d'));
    expect(setAppearance).toHaveBeenCalledTimes(2);
    expect(setAppearance).toHaveBeenLastCalledWith({ background: '#e7e4de', titleBar: '#efede8', symbol: '#34313d' });
    apply(main, view('#e7e4de', '#efede8', '#34313d'));
    expect(setAppearance).toHaveBeenCalledTimes(2);
    // after the stop nothing more is sent
    stop();
    stop = undefined;
    apply(main, view('#000000'));
    expect(setAppearance).toHaveBeenCalledTimes(2);
  });

  it('does nothing in a browser tab or a shell without the call, and breaks nothing', () => {
    env.views.set(main, view('#07050a'));
    stop = startNativeAppearance();
    expect(nativeAppearanceSupported()).toBe(false);
    expect(() => apply(main, view('#e7e4de'))).not.toThrow();
    // an older shell: the window bridge is there, setAppearance is not
    const setZoom = vi.fn();
    env.bridge = { window: { setZoom } };
    expect(nativeAppearanceSupported()).toBe(false);
    expect(() => apply(main, view('#ffffff'))).not.toThrow();
    expect(setZoom).not.toHaveBeenCalled();
  });

  it('before the service answers, tells the frame what the page shows: the cached appearance, not the stand-in', () => {
    const setAppearance = vi.fn();
    env.bridge = { window: { setAppearance } };
    env.state.payload = undefined;
    env.state.boot.cache = { native: { background: '#e7e4de', titleBar: '#efede8', symbol: '#34313d' } };
    env.views.set(main, view('#07050a'));
    stop = startNativeAppearance();
    expect(setAppearance).toHaveBeenLastCalledWith({ background: '#e7e4de', titleBar: '#efede8', symbol: '#34313d' });
    // the service answers with the same theme: nothing new to send
    env.state.payload = {};
    apply(main, view('#e7e4de', '#efede8', '#34313d'));
    expect(setAppearance).toHaveBeenCalledTimes(1);
  });

  it('leaves the frame alone under ?identity=off, which has no theme layer', () => {
    const setAppearance = vi.fn();
    env.bridge = { window: { setAppearance } };
    env.state.boot.off = true;
    env.views.set(main, view('#07050a'));
    stop = startNativeAppearance();
    apply(main, view('#e7e4de'));
    expect(setAppearance).not.toHaveBeenCalled();
  });
});
