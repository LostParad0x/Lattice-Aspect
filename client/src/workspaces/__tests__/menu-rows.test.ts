import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { menuRow, MenuList, type MenuEntry } from '../Menu';

/**
 * A submenu opens beside its own row (2026-11-20 cross-check, F8). The rows were found as the n-th `[data-mi]` for entry n,
 * but entries count separators and headings and rows do not, so a submenu after either opened beside a row further down
 * (or at the menu's corner when there was none). Each row now carries its entry's index and is found by it.
 */

const entries: MenuEntry[] = [
  { id: 'a', label: 'First' },
  'separator',
  { heading: 'Move' },
  { id: 'to', label: 'Move to workspace', items: [{ id: 'w1', label: 'Build' }] },
  'separator',
  { id: 'z', label: 'Close' },
];

describe('menu rows', () => {
  it('each item row carries its own index in the entries, separators and headings counted', () => {
    const html = renderToStaticMarkup(createElement(MenuList, { state: { x: 0, y: 0, entries, doc: {} as Document }, depth: 0, onClose: () => undefined }));
    const rows = [...html.matchAll(/<button data-mi="(\d+)"[^>]*>.*?<span class="mi-label">([^<]+)<\/span>/g)].map((m) => [Number(m[1]), m[2]]);
    expect(rows).toEqual([
      [0, 'First'],
      [3, 'Move to workspace'],
      [5, 'Close'],
    ]);
  });

  it('the submenu of entry 3 is anchored to the row marked 3, not to the fourth row', () => {
    const asked: string[] = [];
    const row = { getBoundingClientRect: () => ({ right: 200, top: 40 }) } as unknown as HTMLElement;
    const root = { querySelector: (sel: string) => (asked.push(sel), sel === '[data-mi="3"]' ? row : null) } as unknown as ParentNode;
    expect(menuRow(root, 3)).toBe(row);
    expect(asked).toEqual(['[data-mi="3"]']);
    // no menu drawn yet: no row, so the submenu falls back to the menu's own corner as before
    expect(menuRow(null, 3)).toBeNull();
  });
});
