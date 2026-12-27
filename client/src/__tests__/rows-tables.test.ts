import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

/**
 * Rows and tables (2026-11-30, UI package 3; adapted from Beautiful UI's TextRow, TaskRows, RecordsTable and FilterTable,
 * MIT, THIRD_PARTY_NOTICES.md): one row standard by kind, the glide on the interactive row lists, one table class on every
 * table, RecordsTable's quiet row boxes where a list ticks rows, and even digits on the count lines.
 */
const src = path.resolve(__dirname, '..');
const read = (rel: string) => fs.readFileSync(path.join(src, rel), 'utf8');
const css = read('styles/ide-refine.css').replace(/\/\*[\s\S]*?\*\//g, '');
const fxAt = css.indexOf('[data-identity][data-fx] {');
const main = css.slice(0, fxAt);
const fx = css.slice(fxAt, css.indexOf('.ui-ring {'));

describe('the row standard', () => {
  it('names the heights and paddings once, on the bridge root', () => {
    for (const v of ['--ui-row-ctl: 44px;', '--ui-row-fact: 36px;', '--ui-row-1: 32px;', '--ui-row-2: 44px;', '--ui-row-pad: 10px;', '--ui-row-gap: 10px;']) expect(css).toContain(v);
  });
  it('gives settings rows the 44px of TextRow, and one and two line list rows their steps', () => {
    expect(main).toMatch(/\.set-row \{\s*min-height: var\(--ui-row-ctl\);/);
    expect(main).toMatch(/:is\(\.fr-row, \.fb-row, \.act-mini-row\) \{\s*min-height: var\(--ui-row-1\);/);
    expect(main).toMatch(/:is\(\.is-row, \.vc-row, \.rl-row, \.nt-item, \.hf-row, \.sw-memory-hits button\) \{\s*min-height: var\(--ui-row-2\);/);
  });
  it('leaves the families with a job of their own alone', () => {
    // the conversation and the Tests panel (tp-*), Home's rows, the health rows, Start here, the touch view
    for (const s of ['.tp-', '.hm-row', '.hl-row', '.sh-row', '.tv-']) expect(css).not.toContain(s);
  });
});

describe('the glide on the row lists', () => {
  it('is wired on each list by its rows', () => {
    expect(read('issues/Triage.tsx')).toMatch(/useGlideRef\(\{ rows: '\.is-row'/);
    expect(read('panels/VaultChangesPanel.tsx')).toMatch(/useGlide\(listRef, \{ rows: '\.vc-row'/);
    expect(read('panels/NotesPanel.tsx')).toMatch(/useGlideRef\(\{ rows: '\.nt-item'/);
    expect(read('panels/MemoryPanel.tsx')).toMatch(/useGlideRef\(\{ rows: 'li > button'/);
    expect(read('panels/ReleasesPanel.tsx').match(/useGlideRef\(\{ rows: '\.rl-row'/g)).toHaveLength(2);
    expect(read('panels/LocalHubSearch.tsx').match(/useGlideRef\(\{ rows: '\.hf-item'/g)).toHaveLength(2);
    // the team board's rows; since slice 3 (2026-12-01) the files are cards (WorkSide.tsx SourceCards), not glide rows
    expect(read('panels/ConversationTabs.tsx').match(/useGlideRef\(\{ rows: '\.fr-row'/g)).toHaveLength(1);
    expect(read('activity/ActivityTrail.tsx')).toMatch(/useGlideRef\(\{ rows: '\.act-mini-row'/);
    expect(read('projects/ProjectsView.tsx')).toMatch(/useGlideRef\(\{ rows: '\.pj-rail-item'/);
    expect(read('setup/BrowsePath.tsx')).toMatch(/useGlide\(listRef, \{ rows: '\.fb-row', active: '\.highlighted'/);
  });
  it('draws the layer and lifts the rows’ own fill only where motion is allowed', () => {
    expect(fx).toContain('.ui-glide.g-row {');
    expect(fx).toContain('.is-rows[data-glide] .is-row:hover:not(.sel)');
    expect(main).not.toContain('[data-glide]');
  });
});

describe('the table standard', () => {
  it('is on every table, beside its own class', () => {
    const tables: string[] = [];
    const walk = (dir: string) => {
      for (const e of fs.readdirSync(dir, { withFileTypes: true })) {
        const p = path.join(dir, e.name);
        if (e.isDirectory()) { if (e.name !== '__tests__') walk(p); }
        else if (/\.tsx$/.test(e.name)) for (const m of fs.readFileSync(p, 'utf8').matchAll(/<table className="([^"]+)"/g)) tables.push(m[1]!);
      }
    };
    walk(src);
    expect(tables.length).toBeGreaterThanOrEqual(9);
    for (const t of tables) expect(t.split(' ')).toContain('ui-table');
  });
  it('draws the head faint at the smallest size and 500, cells 10px 12px, hairlines between rows only', () => {
    expect(main).toMatch(/\.ui-table thead th \{[^}]*color: var\(--fg-3\);[^}]*font-size: var\(--fs-0\);[^}]*font-weight: 500;/);
    expect(main).toMatch(/\.ui-table :is\(th, td\) \{\s*padding: 10px 12px;\s*border: 0;\s*border-bottom: 1px solid var\(--line-0\);/);
    expect(main).toMatch(/\.ui-table tbody tr:is\(\.sel, \[aria-selected='true'\]\) > \* \{\s*background-color: var\(--dp-accent-wash\);/);
    expect(main).not.toMatch(/\.ui-table[^{]*\{[^}]*text-transform/);
  });
});

describe('selection', () => {
  it('keeps a row’s box quiet until the row is reached or any row is ticked, and the head box shows the mixed state', () => {
    expect(main).toMatch(/\.vc-row\.note \.vc-check \{\s*opacity: 0;/);
    expect(main).toContain('.vc-group:has(.vc-row.on) .vc-row.note .vc-check');
    expect(read('panels/VaultChangesPanel.tsx')).toContain('el.indeterminate = some');
  });
});
