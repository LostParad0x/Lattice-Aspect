import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { glideBox } from '../glide';
import { matchParts, saysNothingFound } from '../search';

/**
 * The glide and search lists (2026-11-30, UI package 2; adapted from Beautiful UI's GlideMenu and Search, MIT): where the one
 * highlight goes for a row, which lists carry it, that the sheet gives way to it only with motion allowed, and that a list
 * says "nothing matches" only for a query that means something.
 */

describe('glideBox', () => {
  it('puts the layer on the row, relative to the list’s padding edge', () => {
    expect(glideBox({ top: 140, left: 30, width: 200, height: 28 }, { top: 100, left: 20, width: 220, height: 300 }, { top: 0, left: 0 }, { top: 1, left: 1 })).toEqual({ top: 39, left: 9, width: 200, height: 28 });
  });
  it('measures in the scrolled content, so the layer scrolls with its row', () => {
    const box = glideBox({ top: 110, left: 20, width: 200, height: 32 }, { top: 100, left: 20, width: 220, height: 300 }, { top: 480, left: 0 }, { top: 0, left: 0 });
    expect(box.top).toBe(490);
  });
});

describe('search lists', () => {
  it('says nothing was found only from three letters', () => {
    expect(saysNothingFound('')).toBe(false);
    expect(saysNothingFound(' ab ')).toBe(false);
    expect(saysNothingFound('abc')).toBe(true);
  });
  it('marks each word’s first exact match, ignoring case, and merges touching matches', () => {
    expect(matchParts('Open Agents', ['agents'])).toEqual([
      { text: 'Open ', hit: false },
      { text: 'Agents', hit: true },
    ]);
    expect(matchParts('Reopen closed panel', ['open', 'reop'])).toEqual([
      { text: 'Reopen', hit: true },
      { text: ' closed panel', hit: false },
    ]);
    expect(matchParts('Layout', ['zz'])).toEqual([{ text: 'Layout', hit: false }]);
    expect(matchParts('Layout', [])).toEqual([{ text: 'Layout', hit: false }]);
  });
});

describe('where the glide is used', () => {
  const src = path.resolve(__dirname, '..', '..');
  const read = (rel: string) => fs.readFileSync(path.join(src, rel), 'utf8');
  it('the shared menu, the palette, the places, Settings’ categories and the session pickers', () => {
    expect(read('workspaces/Menu.tsx')).toMatch(/useGlide\(ref, \{ rows: '\.sw-menu-item', active: '\.focus'/);
    expect(read('workspaces/Palette.tsx')).toMatch(/useGlide\(listRef, \{ rows: '\.sw-palette-item', active: '\.sel'/);
    expect(read('workspaces/NavRail.tsx')).toMatch(/useGlide\(nav, \{ rows: '\.ide-place'/);
    expect(read('workspaces/settings/SettingsWindow.tsx')).toMatch(/useGlide\(cats, \{ rows: '\.set-cat'/);
    expect(read('panels/ConversationPanel.tsx')).toMatch(/useGlide\(rows, \{ rows: '\.sw-agent-main'/);
    expect(read('panels/AgentsPanel.tsx')).toMatch(/useGlide\(rowsRef, \{ rows: '\.sw-agent'/);
  });
  it('the sheet draws the layer and lifts the rows’ own fill only where motion is allowed', () => {
    const css = read('styles/ide-refine.css').replace(/\/\*[\s\S]*?\*\//g, '');
    const fx = css.slice(css.indexOf("[data-identity][data-fx] {"));
    expect(fx).toMatch(/\[data-glide\] > \.ui-glide \{[^}]*display: block;[^}]*transition: top 220ms var\(--ui-ease\)[^}]*opacity 150ms ease/);
    expect(fx).toContain('.sw-menu[data-glide] .sw-menu-item:is(:hover, :focus-visible, .focus):not(:disabled)');
    expect(css.slice(0, css.indexOf("[data-identity][data-fx] {"))).not.toContain('[data-glide]');
    expect(css).toMatch(/\n\.ui-glide \{\s*display: none;/);
  });
});
