import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ManifestEntry } from '@shared/teams';
import { SIDE_MIN } from '../side-work';
import {
  WORK_CHAT, WORK_MIN, WORK_PANE_MIN, appliedFiles, applyWords, changeTasks, changesNews, changesPointerWords, changesRunKey, decisionsFor, entryRow, footCount, footSentence, hunkLines, hunkOn,
  initialPicks, integrationSet, lineCounts, openingCount, projectFile, rowFor, sideBeside, tickOf, tickedCount, toggleFile, toggleHunk, transcriptLines, transcriptSet, workFits, workInit, workOfferWords, workShown, workStep, type WorkModel,
} from '../changes-work';
import { APPLIED, DIFFS, ENTRIES, OWNER, reviewTask, teamWith } from './work-fixtures';

/**
 * The work view and changes (2026-12-01, slice 4 of the agent-work experience; adapted from Beautiful UI's harness main pane,
 * DiffTable and CodeBlock, MIT, THIRD_PARTY_NOTICES.md): its width, when it opens by itself and when it must not, how it
 * shares the space with the side panel, the ticks and their mixed state, the decisions the ticks make, the foot's words and
 * the diff's gutter, and a sheet that takes every colour from the theme.
 */

const reading = (m: WorkModel, count: number | undefined, o: { fresh?: boolean; stored?: 'open' | 'closed'; wide?: boolean; typing?: boolean } = {}) =>
  workStep(m, { type: 'reading', count, fresh: o.fresh ?? false, stored: o.stored, wide: o.wide ?? true, typing: o.typing ?? false });

describe('the width at which the work view shows', () => {
  it('is the side panel’s 964px: the docked thread’s 400px and the changes’ 564px', () => {
    expect(WORK_CHAT).toBe(400);
    expect(WORK_MIN).toBe(SIDE_MIN);
    expect(WORK_MIN).toBe(964);
    expect(WORK_PANE_MIN).toBe(564);
    expect(workFits(964)).toBe(true);
    expect(workFits(963)).toBe(false);
    expect(workFits(1063)).toBe(true);
    expect(workFits(Number.NaN)).toBe(false);
  });
  it('matches the stylesheet’s docked column', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '..', 'work-view.css'), 'utf8');
    expect(css).toContain(`--wv-chat: ${WORK_CHAT}px;`);
    expect(css).toContain('grid-template-columns: calc(100% - var(--wv-chat)) var(--wv-chat) 0px;');
  });
});

describe('what opens the work view by itself, once', () => {
  it('a first reading only sets the baseline, unless its changes were recorded after the conversation was shown', () => {
    expect(changesNews(undefined, 4, false)).toEqual({ base: true, open: false });
    expect(changesNews(undefined, 4, true)).toEqual({ base: true, open: true });
    expect(changesNews(undefined, 0, true)).toEqual({ base: false, open: false });
    expect(changesNews(undefined, undefined, true)).toEqual({ base: undefined, open: false });
  });
  it('changes after an empty reading open it, once', () => {
    let m = reading(workInit(0), 0);
    expect(m.own).toBeUndefined();
    m = reading(m, 3);
    expect(m.own).toBe('open');
    expect(m.goto).toBe(1);
    expect(reading(workStep(m, { type: 'close' }), 5).own).toBe('closed');
    // emptied and changed again: still once
    expect(reading(reading(m, 0), 2).goto).toBe(1);
  });
  it('never opens while the person is typing: the tab bar offers it instead', () => {
    const m = reading(reading(workInit(0), 0), 4, { typing: true });
    expect(m.own).toBeUndefined();
    expect(m.offer).toBe(4);
    expect(workOfferWords(4)).toBe('Changes · 4');
    expect(workStep(m, { type: 'show' })).toMatchObject({ own: 'open', offer: undefined });
  });
  it('closed, it stays closed for that conversation; too narrow, it does not open', () => {
    expect(reading(reading(workInit(0), 0, { stored: 'closed' }), 3, { stored: 'closed' }).own).toBeUndefined();
    expect(reading(reading(workInit(0), 0, { wide: false }), 3, { wide: false }).own).toBeUndefined();
  });
  it('a file chip opens it at that row', () => {
    const m = workStep(workInit(0), { type: 'show', file: 'shared/teams.ts' });
    expect(m).toMatchObject({ own: 'open', file: 'shared/teams.ts', goto: 1 });
    expect(workShown(m, undefined, true)).toBe(true);
    expect(workShown(m, undefined, false)).toBe(false);
    expect(workShown(workInit(0), 'open', true)).toBe(true);
  });
  it('counts only changes that wait for a decision or are already applied', () => {
    expect(openingCount(integrationSet(reviewTask()))).toBe(4);
    expect(openingCount(integrationSet(reviewTask(ENTRIES, 'conflict')))).toBe(0);
    expect(openingCount(integrationSet(reviewTask(ENTRIES, 'integrated')))).toBe(0);
    expect(openingCount(transcriptSet(APPLIED, { mode: 'applied' }))).toBe(2);
    expect(openingCount(transcriptSet(APPLIED, { mode: 'worktree' }))).toBe(0);
    expect(openingCount(undefined)).toBe(0);
  });
});

describe('the work view and the side panel share the space', () => {
  it('one at a time: the work view replaces the side panel while open, and the side panel returns when it closes', () => {
    expect(sideBeside(true, true)).toBe(false);
    expect(sideBeside(true, false)).toBe(true);
    expect(sideBeside(false, false)).toBe(false);
  });
});

describe('the rows', () => {
  it('say what the manifest holds: the kind, +A −D, a tick where it can be included, hunks for a changed text file', () => {
    const rows = ENTRIES.map(entryRow);
    expect(rows.map((r) => r.kind)).toEqual(['added', 'changed', 'changed', 'removed']);
    expect(rows[0]).toMatchObject({ name: 'Meter.tsx', dir: 'client/src/ui', adds: 42, dels: 0, selectable: true, hunkable: false });
    expect(rows[1]!.hunkable).toBe(true);
    expect(entryRow({ ...ENTRIES[1]!, kind: 'binary' })).toMatchObject({ form: 'binary', hunkable: false });
    expect(entryRow({ ...ENTRIES[1]!, unsafe: 'a credentials-like path' })).toMatchObject({ locked: 'a credentials-like path', selectable: false });
  });
  it('take the task that needs the person, and its modes follow the integration’s state', () => {
    const team = teamWith(reviewTask());
    expect(changeTasks(team, new Set([OWNER.id])).map((t) => t.id)).toEqual(['t0000abcd']);
    expect(changeTasks(team, new Set(['someone-else']))).toEqual([]);
    expect(integrationSet(reviewTask())).toMatchObject({ mode: 'integrate', title: 'Proposed changes', team: { manifestId: 'm-2026-12-01-1', taskLabel: 'T3 · Add the meter' } });
    expect(integrationSet(reviewTask(ENTRIES, 'conflict'))!.mode).toBe('conflict');
    expect(integrationSet(reviewTask(ENTRIES, 'running'))!.mode).toBe('busy');
    expect(integrationSet(reviewTask(ENTRIES, 'integrated'))!.mode).toBe('settled');
  });
  it('from a transcript: merged per file, in order, with the kind of its latest change', () => {
    const edit = (path: string, extra: object = {}) => ({ id: path, name: 'Edit', done: true, work: { edits: [{ path, added: 2, removed: 1, lines: [{ t: 'add', s: 'x' }], op: 'update', ...extra }] } });
    const rows = [
      { key: 'r1', steps: [edit('src/a.ts'), { id: 'x', name: 'Read', done: true }] },
      { key: 'm1', kind: 'text', text: 'done' },
      { key: 'r2', steps: [edit('src/a.ts', { added: undefined }), edit('src/b.ts', { op: 'delete' }), { ...edit('src/c.ts'), failed: true }] },
    ];
    const files = appliedFiles(rows);
    expect(files.map((f) => f.path)).toEqual(['src/a.ts', 'src/b.ts']);
    expect(files[0]).toMatchObject({ removed: 2 });
    expect(files[0]!.added).toBeUndefined();
    expect(transcriptSet(files, { mode: 'applied' }).rows.map((r) => r.kind)).toEqual(['changed', 'removed']);
    expect(changesRunKey(rows)).toBe('r2');
    expect(changesRunKey(rows.slice(0, 2))).toBe('r1');
    expect(changesRunKey([{ key: 'r3', steps: [{ id: 'y', name: 'Read', done: true }] }])).toBeUndefined();
  });
  it('a chip finds its row by the same path or a relative one; an applied file opens in its project', () => {
    const rows = ENTRIES.map(entryRow);
    expect(rowFor(rows, 'C:\\Projects\\demo\\shared\\teams.ts')?.path).toBe('shared/teams.ts');
    expect(rowFor(rows, 'shared/teams.ts')?.path).toBe('shared/teams.ts');
    expect(rowFor(rows, 'nowhere.ts')).toBeUndefined();
    const roots = new Map([['proj1', 'C:\\Projects\\demo']]);
    expect(projectFile('C:\\Projects\\demo\\src\\app.ts', undefined, roots)).toEqual({ root: 'project:proj1', path: 'src/app.ts' });
    expect(projectFile('src/app.ts', 'C:\\Projects\\demo', roots)).toEqual({ root: 'project:proj1', path: 'src/app.ts' });
    expect(projectFile('D:\\elsewhere\\x.ts', undefined, roots)).toBeUndefined();
  });
});

describe('the ticks', () => {
  const all = DIFFS['client/src/panels/ConversationTabs.tsx']!.hunks.map((h) => h.id);
  const p = 'client/src/panels/ConversationTabs.tsx';
  it('start from the decisions: included is on, with its hunks when only some are taken', () => {
    const picks = initialPicks([{ ...ENTRIES[0]!, decision: 'review' }, { ...ENTRIES[1]!, hunks: ['h2'] }, ENTRIES[2]!, { ...ENTRIES[3]!, unsafe: 'protected' }]);
    expect(tickOf(picks[ENTRIES[0]!.path])).toBe('off');
    expect(tickOf(picks[p])).toBe('mixed');
    expect(tickOf(picks[p], 2)).toBe('mixed');
    expect(tickOf(picks['shared/teams.ts'])).toBe('on');
    expect(picks[ENTRIES[3]!.path]).toBeUndefined();
  });
  it('ticking a file ticks all its hunks; a hunk at a time makes it mixed; none left is the file off', () => {
    let picks = initialPicks(ENTRIES);
    picks = toggleHunk(picks, p, 'h1', all);
    expect(picks[p]).toEqual({ on: true, hunks: ['h2'] });
    expect(tickOf(picks[p], 2)).toBe('mixed');
    expect(hunkOn(picks[p], 'h1')).toBe(false);
    expect(hunkOn(picks[p], 'h2')).toBe(true);
    expect(toggleHunk(picks, p, 'h2', all)[p]).toEqual({ on: false, hunks: null });
    expect(toggleHunk(picks, p, 'h1', all)[p]).toEqual({ on: true, hunks: null });
    // a mixed file ticked goes to all; ticked again, off
    picks = toggleFile(picks, p);
    expect(picks[p]).toEqual({ on: true, hunks: null });
    picks = toggleFile(picks, p);
    expect(tickOf(picks[p])).toBe('off');
  });
  it('change only the decisions that differ: ticked is Include (with hunks), an unticked included file goes back to Review', () => {
    let picks = initialPicks(ENTRIES);
    expect(decisionsFor(ENTRIES, picks)).toEqual({});
    picks = toggleFile(picks, ENTRIES[3]!.path);
    picks = toggleHunk(picks, p, 'h1', all);
    expect(decisionsFor(ENTRIES, picks)).toEqual({ [p]: { decision: 'include', hunks: ['h2'] }, [ENTRIES[3]!.path]: { decision: 'review', hunks: null } });
    const excluded: ManifestEntry[] = ENTRIES.map((e, i) => (i === 0 ? { ...e, decision: 'exclude' } : e));
    const fromExcluded = initialPicks(excluded);
    expect(decisionsFor(excluded, fromExcluded)).toEqual({});
    expect(decisionsFor(excluded, toggleFile(fromExcluded, ENTRIES[0]!.path))).toEqual({ [ENTRIES[0]!.path]: { decision: 'include', hunks: null } });
  });
  it('the foot counts what is ticked in the app’s words, and the primary uses the inspector’s verb', () => {
    const rows = ENTRIES.map(entryRow);
    let picks = initialPicks(ENTRIES);
    expect(footCount(rows, picks)).toBe('4 files · 1 added, 2 changed, 1 removed');
    expect(tickedCount(rows, picks)).toBe(4);
    expect(applyWords(4)).toBe('Integrate 4 changes');
    picks = toggleFile(toggleFile(picks, ENTRIES[0]!.path), ENTRIES[3]!.path);
    expect(footCount(rows, picks)).toBe('2 files · 2 changed');
    expect(applyWords(1)).toBe('Integrate 1 change');
    expect(footCount(rows, toggleFile(toggleFile(picks, ENTRIES[1]!.path), ENTRIES[2]!.path))).toBe('Nothing ticked');
  });
  it('says plainly where there is nothing to apply', () => {
    expect(footSentence(transcriptSet(APPLIED, { mode: 'applied', who: 'Claude' }))).toBe('Already in the project: Claude edited these files directly, so there is nothing to integrate.');
    expect(footSentence(transcriptSet(APPLIED, { mode: 'worktree', who: '@kepler' }))).toMatch(/^In @kepler's own worktree, not in the project/);
    expect(footSentence(integrationSet(reviewTask(ENTRIES, 'integrated'))!)).toBe('Integrated');
  });
});

describe('the diff (their CodeBlock anatomy)', () => {
  it('numbers each line from the hunk’s header: a removed line keeps its old number, others the new one', () => {
    const lines = hunkLines(DIFFS['client/src/panels/ConversationTabs.tsx']!.hunks[0]!);
    expect(lines[0]).toEqual({ t: 'more', s: '1 unchanged line' });
    expect(lines.slice(1, 3)).toEqual([{ t: 'ctx', s: 'import { b } from \'./b\';', n: 10 }, { t: 'ctx', s: 'import { c } from \'./c\';', n: 11 }]);
    expect(lines.slice(3, 8)).toEqual([{ t: 'ctx', s: 'const x = 1;', n: 12 }, { t: 'del', s: 'const y = 2;', n: 13 }, { t: 'add', s: 'const y = 3;', n: 13 }, { t: 'add', s: 'const z = 4;', n: 14 }, { t: 'ctx', s: 'export {};', n: 15 }]);
    expect(lines.at(-1)).toEqual({ t: 'ctx', s: '// end of imports', n: 17 });
    const h2 = hunkLines(DIFFS['client/src/panels/ConversationTabs.tsx']!.hunks[1]!);
    expect(h2.at(-1)).toEqual({ t: 'more', s: '1 unchanged line' });
  });
  it('a transcript’s lines carry no numbers, and a long one says how many more', () => {
    const many = Array.from({ length: 90 }, (_, i) => ({ t: 'add' as const, s: String(i) }));
    const out = transcriptLines(many, false);
    expect(out).toHaveLength(81);
    expect(out[0]).toEqual({ t: 'add', s: '0' });
    expect(out.at(-1)).toEqual({ t: 'more', s: '10 more lines' });
    expect(transcriptLines([{ t: 'add', s: 'x' }], true).at(-1)).toEqual({ t: 'more', s: 'The record keeps only part of this change' });
  });
  it('the line under the run says how many files changed', () => {
    expect(changesPointerWords(5)).toBe('5 files changed · Review');
    expect(changesPointerWords(1)).toBe('1 file changed · Review');
  });
});

describe('the conversation fills its panel in every state (slice 4 review: it measured 971px in a 1252px panel)', () => {
  const side = fs.readFileSync(path.resolve(__dirname, '..', 'side-panel.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const work = fs.readFileSync(path.resolve(__dirname, '..', 'work-view.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
  const rule = (css: string, selector: string) => new RegExp(`(?:^|\\n)${selector.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} \\{([^}]*)\\}`).exec(css)?.[1] ?? '';
  const vars: Record<string, number> = { '--sp-track': 368, '--wv-chat': 400 };
  /** One track's width in a container this wide: 0px, Npx, N%, var(--x), calc(A - B). */
  const track = (t: string, w: number): number => {
    const v = t.replace(/var\((--[\w-]+)\)/g, (_m, n: string) => `${vars[n]}px`);
    const one = (s: string) => (s.trim().endsWith('%') ? (parseFloat(s) / 100) * w : parseFloat(s));
    const calc = /^calc\((.+) - (.+)\)$/.exec(v);
    return calc ? one(calc[1]!) - one(calc[2]!) : one(v);
  };
  const tracks = (value: string) => value.replace(/var\((--[\w-]+)\)/g, (_m, n: string) => `${vars[n]}px`).match(/calc\([^)]*\)|\S+/g)!;
  it('the grid takes its panel’s width, never its content’s', () => {
    const base = rule(side, '.fr-convo.sp-wide');
    expect(base).toMatch(/width: 100%;/);
    expect(base).toMatch(/min-width: 0;/);
    expect(base).toMatch(/box-sizing: border-box;/);
    expect(base).not.toMatch(/fit-content|max-content|justify-content/);
  });
  it('in each state the tracks add up to the whole panel at 964, 1252 and 3440px: plain, side panel open, work view open', () => {
    const states = [rule(side, '.fr-convo.sp-wide'), rule(side, '.fr-convo.sp-wide.sp-open'), rule(work, '.fr-convo.sp-wide.wv-open')].map((r) => /grid-template-columns: ([^;]+);/.exec(r)![1]!);
    expect(states).toHaveLength(3);
    for (const s of states) for (const w of [964, 1252, 3440]) expect(tracks(s).reduce((n, t) => n + track(t, w), 0), `${s} at ${w}px`).toBe(w);
    // the work view: the thread keeps 400px and the work takes the rest (844px in a 1252px panel)
    expect(track(tracks(states[2]!)[0]!, 1252)).toBe(852);
    expect(track(tracks(states[2]!)[1]!, 1252)).toBe(400);
  });
});

describe('a row’s line counts', () => {
  it('show only the sides that are not zero, in the row, its title and its words', () => {
    expect(lineCounts(42, 0)).toEqual({ add: 42, text: '+42', words: '42 lines added' });
    expect(lineCounts(0, 27)).toEqual({ del: 27, text: '−27', words: '27 lines removed' });
    expect(lineCounts(9, 4)).toEqual({ add: 9, del: 4, text: '+9 −4', words: '9 lines added, 4 lines removed' });
    expect(lineCounts(1, undefined)).toEqual({ add: 1, text: '+1', words: '1 line added' });
    expect(lineCounts(0, 0)).toEqual({ text: '', words: 'no lines added or removed' });
    expect(lineCounts(undefined, undefined)).toEqual({ text: '', words: '' });
  });
});

describe('work-view.css', () => {
  const raw = fs.readFileSync(path.resolve(__dirname, '..', 'work-view.css'), 'utf8');
  const css = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  it('takes every colour, corner and face from the theme and keeps the type on the scale', () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\(\s*\d/i);
    expect(css).not.toMatch(/\bhsla?\(\s*\d/i);
    expect(css).not.toMatch(/border-radius:\s*\d/);
    expect(css).not.toMatch(/font-family:(?!\s*var\(--font-)/);
    expect(css).not.toMatch(/!important/);
    expect(css).not.toMatch(/(?:font-size:|font:[^;]*?)\s(?:9|1[0-7])(?:\.\d+)?px/);
  });
  it('eases the thread on the long glide through the shared grid, rows open by their grid rows, and all motion stops when reduced', () => {
    const side = fs.readFileSync(path.resolve(__dirname, '..', 'side-panel.css'), 'utf8');
    expect(side).toContain('grid-template-columns: 0px 100% 0px;');
    expect(side).toContain('grid-template-columns: 0px calc(100% - var(--sp-track)) var(--sp-track);');
    expect(side).toMatch(/transition: grid-template-columns 280ms var\(--sp-glide\);/);
    expect(side).toContain('--sp-glide: cubic-bezier(0.16, 1, 0.3, 1);');
    expect(css).toContain('--wv-glide: cubic-bezier(0.16, 1, 0.3, 1);');
    expect(css).toMatch(/\.wv-row\.is-open > \.wv-row-body \{\s*grid-template-rows: 1fr;/);
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*:root:not\(\[data-motion='on'\]\) :is\(\.wv-pane, \.wv-row, \.wv-foot, \.wv-roll, \.fr-work-offer\)/);
    expect(css).toContain(":root[data-motion='off'] :is(.wv-pane, .wv-row, .wv-foot, .wv-roll, .fr-work-offer) {");
  });
});
