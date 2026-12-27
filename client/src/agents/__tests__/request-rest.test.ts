import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ManagedEvent } from '@shared/unified';
import { REST_GAP, restDelta, restNeeded, type RestState } from '../thread-scroll';
import { StepCard } from '../TurnParts';
import { lineDiff, runFiles, sumChanges } from '../work';
import { managedRows, type Step, type StepRun } from '../steps';
import { collectSources } from '../../panels/side-work';
import { lineCounts, transcriptSet } from '../../panels/changes-work';
import type { ActivityEvent } from '@shared/activity';

/**
 * Defects from the first real agent turn on slice 4 (2026-12-01): a waiting request left under the composer when the
 * thread was docked, line counts that were wrong and disagreed between places, the two lines under a run overlapping,
 * folders as full forward-slash paths, and a settled run that hid a call with no result.
 */

describe('a waiting request rests above the composer every time it must', () => {
  /** Drives restNeeded as the conversation's effect and observer do, and records each time it rests. */
  const drive = (states: RestState[]) => { let prev: RestState | undefined; const rests: string[] = []; for (const s of states) if (restNeeded(prev, s)) { prev = s; rests.push(`${s.request}@${s.width}/${s.dock}/${s.card}`); } return rests; };
  it('two requests in one turn: each rests when it starts waiting, keyed by its id', () => {
    expect(drive([
      { request: 'r1', width: 1124, dock: 142, card: 380 },
      { request: 'r1', width: 1124, dock: 142, card: 380 },
      { request: undefined, width: 1124, dock: 142, card: 0 },
      { request: 'r2', width: 1124, dock: 142, card: 380 },
    ])).toEqual(['r1@1124/142/380', 'r2@1124/142/380']);
  });
  it('the thread docked by the work view, the composer growing and the card laying out each bring it to rest again', () => {
    expect(drive([
      { request: 'r4', width: 1124, dock: 142, card: 300 },
      { request: 'r4', width: 400, dock: 142, card: 300 },
      { request: 'r4', width: 400, dock: 142, card: 382 },
      { request: 'r4', width: 400, dock: 190, card: 382 },
    ])).toEqual(['r4@1124/142/300', 'r4@400/142/300', 'r4@400/142/382', 'r4@400/190/382']);
    expect(restNeeded(undefined, { width: 400, dock: 142, card: 0 })).toBe(false);
  });
  it('with the measured case (thread docked at 400px): the decisions end above the dock, within the transcript’s scroll', () => {
    // the transcript from y 0 to 1259 with the dock's top at 1117 (142px); the decisions' foot at 1480; scrollTop 142 of 536
    const room = { top: 0, bottom: 1259 }, dock = 1259 - 1117;
    const d = restDelta({ top: 1392, bottom: 1480 }, room, dock);
    expect(1480 - d).toBe(1117 - REST_GAP);
    expect(142 + d).toBeLessThanOrEqual(536);
  });
  it('the conversation watches the transcript and the card, and follows the dock’s height', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '..', 'ManagedConversation.tsx'), 'utf8');
    expect(src).toContain('if (!restNeeded(rested.current, now)) return;');
    expect(src).toContain('ro?.observe(t);');
    expect(src).toContain('ro?.observe(card);');
    expect(src).toContain('}, [inlineRequest, visible, dockH]);');
  });
});

let seq = 0;
const ev = (kind: ManagedEvent['kind'], text: string, extra: Partial<ManagedEvent> = {}): ManagedEvent => ({ seq: ++seq, id: `e${seq}`, sessionId: 's', generation: 'g', kind, text, observedAt: '2026-12-01T10:00:00Z', ...extra });
const steps = (events: ManagedEvent[]): Step[] => (managedRows(events, true).find((r) => 'steps' in r) as StepRun).steps;
const edit = (id: string, oldS: string, newS: string, phase = 'completed') => ev('change', 'Edit', { itemId: id, detail: { phase, name: 'Edit', arguments: { file_path: 'C:\\Temp\\proj\\src\\app.js', old_string: oldS, new_string: newS } } });

describe('one rule for line counts, everywhere', () => {
  it('a text ending with a newline has as many lines as newlines', () => {
    expect(lineDiff('const name = \'world\';\n', '')).toEqual([{ t: 'del', s: 'const name = \'world\';' }]);
    expect(lineDiff('a\n', 'b\n')).toEqual([{ t: 'del', s: 'a' }, { t: 'add', s: 'b' }]);
  });
  it('the measured turn: one line replaced, one removed, put back, and an identical edit with no result give +2 −2 across 3 edits', () => {
    const s = steps([
      edit('e1', 'const greeting = \'hi\';\n', 'const greeting = \'hello\';\n'),
      edit('e2', 'const name = \'world\';\n', ''),
      edit('e3', 'console.log(greeting);\n', 'const name = \'world\';\nconsole.log(greeting);\n'),
      ev('tool', 'Edit', { itemId: 'e4', detail: { phase: 'proposed', name: 'Edit', arguments: { file_path: 'C:\\Temp\\proj\\src\\app.js', old_string: 'x', new_string: 'x' } } }),
    ]);
    const [f] = runFiles(s);
    expect(f).toMatchObject({ added: 2, removed: 2, edits: 3 });
    expect(f!.lines.some((l) => l.s === '')).toBe(false);
    expect(lineCounts(f!.added, f!.removed).text).toBe('+2 −2');
  });
  it('an edit whose old and new text are the same is no change, even with a result', () => {
    expect(runFiles(steps([edit('e5', 'same\n', 'same\n')]))).toEqual([]);
  });
  it('the rule: only completed changes count, each side only while every counted change recorded it', () => {
    expect(sumChanges([{ completed: true, added: 1, removed: 1 }, { completed: false }, { completed: true, added: 0, removed: 1 }])).toEqual({ added: 1, removed: 2, edits: 2 });
    expect(sumChanges([{ completed: true, added: 3 }])).toEqual({ added: 3, edits: 1 });
    expect(sumChanges([{ completed: false, added: 3, removed: 1 }])).toEqual({ edits: 0 });
  });
  it('the source card follows it: a change with no result no longer drops the counts, and a zero side is left out', () => {
    const e = (id: string, applied: 'confirmed' | 'pending', lines?: { add: number; del: number }): ActivityEvent => ({ id, rev: 1, provider: 'claude', sessionId: 's', sessionKey: 'claude:s', category: 'edit', operation: 'Edit', status: applied === 'confirmed' ? 'succeeded' : 'requested', change: { proposed: true, applied, ...(lines ? { lines } : {}) }, target: { kind: 'file', path: 'C:\\Temp\\proj\\src\\app.js' }, at: `2026-12-01T10:00:0${id}Z` } as unknown as ActivityEvent);
    const [s] = collectSources([e('1', 'confirmed', { add: 1, del: 0 }), e('2', 'pending')]);
    expect(s!.lines).toEqual({ add: 1, del: 0 });
    expect(lineCounts(s!.lines!.add, s!.lines!.del).text).toBe('+1');
    const [u] = collectSources([e('1', 'confirmed', { add: 1, del: 0 }), e('2', 'confirmed')]);
    expect(u!.lines).toBeUndefined();
  });
});

describe('folders in the work view', () => {
  it('inside the conversation’s project: from the project’s root; outside: as the platform writes the path', () => {
    const roots = new Map([['p', 'C:\\Temp\\aos-bui-trial\\proj']]);
    const set = transcriptSet([{ path: 'C:\\Temp\\aos-bui-trial\\proj\\src\\app.js', lines: [], cut: false }, { path: 'D:\\other\\notes\\x.md', lines: [], cut: false }], { mode: 'applied', roots });
    expect(set.rows.map((r) => [r.name, r.dir, r.path])).toEqual([['app.js', 'src', 'C:\\Temp\\aos-bui-trial\\proj\\src\\app.js'], ['x.md', 'D:\\other\\notes', 'D:\\other\\notes\\x.md']]);
  });
});

describe('a settled run with a call that has no result', () => {
  const run: StepRun = { id: 'steps:1', steps: [{ id: 'a', name: 'Read', arg: 'a.js', done: true, failed: false }, { id: 'b', name: 'Edit', arg: 'app.js', done: false, failed: false }] };
  it('closes as any other and says nothing about it (the owner, 2026-12-23); the row keeps its neutral mark', () => {
    const html = renderToStaticMarkup(createElement(StepCard, { run, running: false }));
    expect(html).not.toMatch(/without a result|no result<|tp-fold is-open/);
    expect(html).toContain('st-none');
  });
});

describe('the lines under a run', () => {
  it('each is a block of its own, never two inline boxes whose margins overlap', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '..', 'turn.css'), 'utf8').replace(/\/\*[\s\S]*?\*\//g, '');
    const rule = css.slice(css.indexOf('.tp-side-ptr {'), css.indexOf('}', css.indexOf('.tp-side-ptr {')));
    expect(rule).toMatch(/display: flex;/);
    expect(rule).toMatch(/width: fit-content;/);
    expect(rule).not.toMatch(/display: inline-flex;/);
  });
});
