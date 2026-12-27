import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it, vi } from 'vitest';
import type * as Zustand from 'zustand';
import { BUILTIN_THEMES, builtinRecords, builtinRevision, type ThemesPayload } from '@shared/themes';

/**
 * Every store selector the theme views use returns a stable value (Theme Studio walkthrough, 2026-11-21). Zustand 5 hands
 * a selector to React's useSyncExternalStore, which re-renders whenever the selection is a new value: a selector that
 * builds a function, an object or an array on each call (`(s) => (id) => s.workspaces.find(...)`) re-rendered Settings ›
 * Appearance and Theme Studio forever (React error #185) the first time either was opened in a browser. A static render
 * never loops (the server snapshot is read once), so here each store's hook runs its selector twice on the same state and
 * fails when the two answers differ, which is exactly the condition React loops on.
 */
vi.mock('zustand', async (importOriginal) => {
  const z = await importOriginal<typeof Zustand>();
  type Store = ((selector: (s: unknown) => unknown) => unknown) & { getState: () => unknown };
  const make = z.create as unknown as (init: unknown) => Store;
  const strict = (store: Store) => {
    const hook = (selector: (s: unknown) => unknown = (s) => s) => {
      const state = store.getState();
      const a = selector(state), b = selector(state);
      if (!Object.is(a, b)) throw new Error(`A store selector returned a new value on each call: ${String(selector).slice(0, 160)}`);
      return store(selector);
    };
    return Object.assign(hook, store);
  };
  const create = ((init?: unknown) => (init === undefined ? (fn: unknown) => strict(make(fn)) : strict(make(init)))) as unknown as typeof z.create;
  return { ...z, create };
});

const payload = (): ThemesPayload => ({ schemaVersion: 1, themes: builtinRecords(), assignments: { rev: 1, workspaces: {}, clients: {}, app: { mode: 'fixed', ref: { themeId: 'paper', revision: builtinRevision(BUILTIN_THEMES.find((t) => t.id === 'paper')!) } } }, profile: 'tab' });

describe('theme views keep their store selections stable', () => {
  it('Settings › Appearance › Theme renders without an unstable selector, before and after the service answers', async () => {
    const { ThemeSettings } = await import('../ThemeSettings');
    const { useThemes } = await import('../runtime');
    const { useWorkspaces } = await import('../../workspaces/store');
    expect(() => renderToStaticMarkup(createElement(ThemeSettings))).not.toThrow();
    useThemes.setState({ payload: payload(), status: 'ready' });
    useWorkspaces.setState({ activeId: 'ws_a', workspaces: [{ id: 'ws_a', name: 'Alpha' }] as never });
    // (a static render draws the stores' first state; the check above runs each selector on the state set here)
    expect(renderToStaticMarkup(createElement(ThemeSettings))).toContain('data-setting="theme"');
  });

  it('Theme Studio renders without an unstable selector', async () => {
    const { default: ThemeStudioPanel } = await import('../studio/ThemeStudioPanel');
    expect(() => renderToStaticMarkup(createElement(ThemeStudioPanel, {} as never))).not.toThrow();
  });

  it('the check itself catches a selector that builds a function', async () => {
    const { useWorkspaces } = await import('../../workspaces/store');
    expect(() => useWorkspaces((s) => (id: string) => s.workspaces.find((w) => w.id === id))).toThrow(/new value on each call/);
  });
});

describe('the preview strip’s Escape', () => {
  it('does not count Theme Studio’s sample menus, dialogs and palette (inside .th-scope) as open overlays', async () => {
    const { OVERLAYS } = await import('../previewStrip');
    // the walkthrough found Escape never ended a preview while the studio showed its first scene, which draws a sample palette
    for (const part of OVERLAYS.split(', ')) expect(part.endsWith(':not(.th-scope *)')).toBe(true);
    expect(OVERLAYS).toContain('.sw-palette:not(.th-scope *)');
  });
});
