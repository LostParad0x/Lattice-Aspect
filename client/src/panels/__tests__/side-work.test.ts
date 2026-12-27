import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ActivityEvent } from '@shared/activity';
import type { AgentPlan } from '@shared/plan';
import { claudeOffersNoTaskList } from '@shared/tools';
import { READING_MIN, READING_MIN_W, READING_W, SIDE_FULL, SIDE_MIN, SIDE_TRACK, readingColumn, SIDE_W, autoOpen, collectSources, isTyping, noPlanWords, offerWords, planCapsules, planCount, pointerWords, sectionAt, sideFits, sideSections, sourceCard, workNews } from '../side-work';
import { pointerRunKey } from '../../agents/side-context';
import { continueRows, rowParts, rowState, runningPhrase, stepOf } from '../../agents/steps';
import type { ManagedEvent } from '@shared/unified';

/**
 * The side panel, tasks and sources (2026-12-01, slice 3 of the agent-work experience; adapted from Beautiful UI's harness
 * side pane, TaskRows and ContextCards, MIT, THIRD_PARTY_NOTICES.md): when it shows, when it opens by itself and when it
 * must not, what a capsule marks, what a source card may show, and a sheet that takes every colour from the theme.
 */

describe('the width at which the side panel shows', () => {
  it('is the narrowest reading column with its gutters and the side panel with its margin: 596 + 368 = 964px', () => {
    expect(READING_MIN).toBe(560);
    expect(READING_MIN_W).toBe(596);
    expect(SIDE_MIN).toBe(964);
    expect(sideFits(964)).toBe(true);
    expect(sideFits(963)).toBe(false);
    // three panels side by side on a 3440px screen
    expect(sideFits(1063)).toBe(true);
  });
  it('narrows the reading column fluidly below 1124px, never under 560px, and leaves it at 720px from 1124px up', () => {
    expect(readingColumn(964)).toBe(560);
    expect(readingColumn(1063)).toBe(659);
    expect(readingColumn(1124)).toBe(720);
    expect(readingColumn(2000)).toBe(720);
    expect(readingColumn(900)).toBe(560);
  });
  it('keeps the full column from 756 + 368 = 1124px up', () => {
    expect(READING_W).toBe(756);
    expect(SIDE_FULL).toBe(1124);
    expect(SIDE_W).toBe(360);
    expect(SIDE_TRACK).toBe(368);
    expect(sideFits(1124)).toBe(true);
    expect(sideFits(0)).toBe(false);
    expect(sideFits(Number.NaN)).toBe(false);
  });
  it('matches the stylesheet’s track and panel widths', () => {
    const css = fs.readFileSync(path.resolve(__dirname, '..', 'side-panel.css'), 'utf8');
    expect(css).toContain(`--sp-w: ${SIDE_W}px;`);
    expect(css).toContain(`--sp-track: ${SIDE_TRACK}px;`);
  });
});

describe('what opens the side panel by itself', () => {
  it('a first reading only sets the baseline: work already there never opens it', () => {
    expect(workNews({}, { plan: true, sources: 4 })).toEqual({ base: { plan: true, sources: true }, open: undefined });
    expect(workNews({}, { plan: false, sources: 0 })).toEqual({ base: { plan: false, sources: false }, open: undefined });
    expect(workNews({}, {})).toEqual({ base: {}, open: undefined });
  });
  it('a plan where the conversation had none opens it at Tasks, once', () => {
    const first = workNews({ plan: false, sources: true }, { plan: true, sources: 3 });
    expect(first.open).toBe('tasks');
    expect(workNews(first.base, { plan: true, sources: 3 }).open).toBeUndefined();
    // cleared and written again: still once
    expect(workNews(workNews(first.base, { plan: false }).base, { plan: true }).open).toBeUndefined();
  });
  it('sources where it had none open it at Sources; the plan wins when both arrive together', () => {
    expect(workNews({ plan: true, sources: false }, { plan: true, sources: 2 }).open).toBe('sources');
    expect(workNews({ plan: false, sources: false }, { plan: true, sources: 2 })).toEqual({ base: { plan: true, sources: true }, open: 'tasks' });
  });
  it('a part not read in this reading leaves its baseline alone', () => {
    expect(workNews({ plan: false }, { sources: 1 })).toEqual({ base: { plan: false, sources: true }, open: undefined });
    expect(workNews({ plan: false }, { sources: 1, plan: true }).open).toBe('tasks');
  });
});

describe('when it must not open', () => {
  const at = { stored: undefined, fits: true, typing: false, open: false } as const;
  it('opens when the panel is wide enough and nothing holds it back', () => {
    expect(autoOpen(at)).toBe('open');
    expect(autoOpen({ ...at, stored: 'open' })).toBe('open');
  });
  it('never once the person closed it for this conversation, in a narrow panel, or when it is open already', () => {
    expect(autoOpen({ ...at, stored: 'closed' })).toBe('none');
    expect(autoOpen({ ...at, fits: false })).toBe('none');
    expect(autoOpen({ ...at, open: true })).toBe('none');
    expect(autoOpen({ ...at, stored: 'closed', typing: true })).toBe('none');
  });
  it('waits, offered in the header, while the person types in the conversation', () => {
    expect(autoOpen({ ...at, typing: true })).toBe('defer');
    expect(offerWords('tasks', 3)).toBe('Tasks · 3');
    expect(offerWords('sources', 12)).toBe('Sources · 12');
  });
  it('counts as typing a text field, a text area or an editable element inside the conversation, nothing else', () => {
    const el = (tag: string, attrs: Record<string, string> = {}, editable = false) => ({ tagName: tag.toUpperCase(), getAttribute: (k: string) => attrs[k] ?? null, isContentEditable: editable }) as unknown as Element;
    const inside = (child: Element) => ({ contains: (c: Element) => c === child }) as unknown as Element;
    const area = el('textarea'), text = el('input'), check = el('input', { type: 'checkbox' }), button = el('button'), edit = el('div', {}, true);
    expect(isTyping(area, inside(area))).toBe(true);
    expect(isTyping(text, inside(text))).toBe(true);
    expect(isTyping(edit, inside(edit))).toBe(true);
    expect(isTyping(check, inside(check))).toBe(false);
    expect(isTyping(button, inside(button))).toBe(false);
    expect(isTyping(area, inside(button))).toBe(false);
    expect(isTyping(null, inside(area))).toBe(false);
    expect(isTyping(area, null)).toBe(false);
  });
});

describe('a plan as capsules', () => {
  const plan: AgentPlan = { steps: [{ text: 'Read the config', status: 'completed' }, { text: 'Change the loader', status: 'in_progress' }, { text: 'Run the tests', status: 'pending' }], at: '2026-12-01T10:00:00Z' };
  it('marks each step by its recorded state, numbered from 1 and keyed by position', () => {
    expect(planCapsules(plan)).toEqual([
      { key: '0', n: 1, text: 'Read the config', mark: 'done', word: 'Done', tone: 'ok' },
      { key: '1', n: 2, text: 'Change the loader', mark: 'live', word: 'In progress', tone: 'accent' },
      { key: '2', n: 3, text: 'Run the tests', mark: 'waiting', word: 'To do', tone: 'neutral' },
    ]);
    expect(planCount(plan)).toBe('1 of 3 done');
  });
  it('never marks a step failed and never adds a figure: a plan records neither', () => {
    for (const c of planCapsules(plan)) { expect(c.mark).not.toBe('failed'); expect(Object.keys(c).sort()).toEqual(['key', 'mark', 'n', 'text', 'tone', 'word']); }
  });
  it('updates in place when the plan is written again (the same keys)', () => {
    const next: AgentPlan = { steps: plan.steps.map((s, i) => ({ ...s, status: i < 2 ? 'completed' : 'in_progress' })) };
    expect(planCapsules(next).map((c) => c.key)).toEqual(planCapsules(plan).map((c) => c.key));
    expect(planCapsules(next).map((c) => c.mark)).toEqual(['done', 'done', 'live']);
  });
});

describe('what a source card may show', () => {
  let n = 0;
  const ev = (category: 'read' | 'edit', rel: string, at: string, lines?: { add: number; del: number }): ActivityEvent => ({
    id: `e${++n}`, rev: 1, provider: 'claude', sessionId: 's', sessionKey: 'claude:s', category, operation: category === 'read' ? 'Read' : 'Edit', status: 'completed',
    ...(category === 'edit' ? { change: { proposed: false, applied: 'confirmed' as const, ...(lines ? { lines } : {}) } } : {}),
    target: { kind: 'file', path: `C:\\p\\${rel.replace(/\//g, '\\')}`, rel, projectId: 'p' }, at, observedAt: at, updatedAt: at, source: { kind: 'transcript' }, basis: 'observed', attribution: 'provider', coverage: 'complete', summary: '',
  }) as unknown as ActivityEvent;
  it('lists files once, changed ones first, newest first, with how often each was read and changed', () => {
    const s = collectSources([ev('read', 'src/a.ts', '2026-12-01T10:00:00Z'), ev('read', 'src/a.ts', '2026-12-01T10:01:00Z'), ev('edit', 'src/b.ts', '2026-12-01T09:00:00Z'), ev('read', 'README', '2026-12-01T10:02:00Z')]);
    expect(s.map((x) => [x.label, x.dir, x.changed, x.reads, x.edits])).toEqual([['b.ts', 'src', true, 0, 1], ['README', '', false, 1, 0], ['a.ts', 'src', false, 2, 0]]);
  });
  it('gives lines added and removed only when every change to the file recorded them', () => {
    const all = collectSources([ev('edit', 'a.ts', '2026-12-01T10:00:00Z', { add: 3, del: 1 }), ev('edit', 'a.ts', '2026-12-01T10:01:00Z', { add: 2, del: 0 })]);
    expect(all[0]!.lines).toEqual({ add: 5, del: 1 });
    const some = collectSources([ev('edit', 'a.ts', '2026-12-01T10:00:00Z', { add: 3, del: 1 }), ev('edit', 'a.ts', '2026-12-01T10:01:00Z')]);
    expect(some[0]!.lines).toBeUndefined();
    const after = collectSources([ev('edit', 'a.ts', '2026-12-01T10:00:00Z'), ev('edit', 'a.ts', '2026-12-01T10:01:00Z', { add: 3, del: 1 })]);
    expect(after[0]!.lines).toBeUndefined();
  });
  it('shows the name, folder, a type badge and the recorded counts, and never an excerpt or a size', () => {
    const [b] = collectSources([ev('edit', 'src/b.ts', '2026-12-01T10:00:00Z', { add: 4, del: 2 }), ev('read', 'src/b.ts', '2026-12-01T10:01:00Z')]);
    const card = sourceCard(b!);
    expect(card).toEqual({ title: 'b.ts', dir: 'src', badge: 'TS', changed: true, what: 'changed 1×, read 1×', lines: { add: 4, del: 2 } });
    expect(card).not.toHaveProperty('excerpt');
    expect(card).not.toHaveProperty('size');
    expect(sourceCard({ ...b!, label: 'Makefile', lines: undefined }).badge).toBe('FILE');
    expect(sourceCard({ ...b!, label: 'archive.tar.gzipped', lines: undefined }).badge).toBe('FILE');
    expect(sourceCard({ ...b!, label: 'notes.json', lines: undefined }).badge).toBe('JSON');
  });
});

describe('a change counts only once it completed (second real turn, 2026-12-01)', () => {
  const edit = (rev: number, applied: 'pending' | 'confirmed', status: string, lines?: { add: number; del: number }): ActivityEvent => ({
    id: 'claude:s:call1', rev, provider: 'claude', sessionId: 's', sessionKey: 'claude:s', category: 'edit', operation: 'Edit', status,
    change: { proposed: true, applied, kind: 'update', ...(lines ? { lines } : {}) },
    target: { kind: 'file', path: 'C:\\p\\src\\app.js', rel: 'src/app.js', projectId: 'p' }, at: '2026-12-01T10:00:00Z', observedAt: '2026-12-01T10:00:00Z', updatedAt: `2026-12-01T10:00:0${rev}Z`, source: { kind: 'transcript' }, basis: 'observed', attribution: 'provider', coverage: 'call-only', summary: '',
  }) as unknown as ActivityEvent;
  const read: ActivityEvent = { ...edit(1, 'pending', 'succeeded'), id: 'claude:s:call0', category: 'read', operation: 'Read', change: undefined } as unknown as ActivityEvent;
  it('a proposed edit waiting on its approval is said as proposed, never as changed', () => {
    const [s] = collectSources([read, edit(1, 'pending', 'requested')]);
    expect(s).toMatchObject({ changed: false, edits: 0, proposed: 1, reads: 1 });
    expect(sourceCard(s!).what).toBe('read 1×, 1 change proposed');
    expect(sourceCard(s!).what).not.toMatch(/changed/);
    expect(sourceCard(s!).changed).toBe(false);
  });
  it('its completion turns it into a change, counted once even when the feed holds both revisions', () => {
    const done = edit(2, 'confirmed', 'succeeded', { add: 1, del: 0 });
    for (const events of [[read, done], [read, edit(1, 'pending', 'requested'), done], [read, done, edit(1, 'pending', 'requested')]]) {
      const [s] = collectSources(events);
      expect(s).toMatchObject({ changed: true, edits: 1, proposed: 0, lines: { add: 1, del: 0 } });
      expect(sourceCard(s!).what).toBe('changed 1×, read 1×');
    }
  });
  it('an edit that failed, was declined or never got a result is neither changed nor proposed', () => {
    for (const [applied, status] of [['failed', 'failed'], ['declined', 'declined'], ['pending', 'unknown'], ['pending', 'interrupted']] as const) {
      const [s] = collectSources([{ ...edit(2, 'pending', status), change: { proposed: true, applied } } as unknown as ActivityEvent]);
      expect(s, `${applied} ${status}`).toMatchObject({ changed: false, edits: 0, proposed: 0 });
      expect(sourceCard(s!).what).toBe('');
    }
  });
});

describe('the no-plan note names the permission only when it is missing (second real turn, 2026-12-01)', () => {
  const plain = 'It hasn’t written a plan in this conversation.';
  it('a managed Claude agent with "Plan and task list" granted: only that no plan has been written', () => {
    expect(noPlanWords({ provider: 'claude', grants: ['planning'] })).toBe(plain);
    expect(noPlanWords({ provider: 'claude', grants: ['shell', 'planning', 'web'] })).toBe(plain);
  });
  it('a managed Claude agent without it: the permission is named', () => {
    expect(noPlanWords({ provider: 'claude', grants: [] })).toBe(`${plain} Agents keep one when a job has several steps; a managed Claude agent needs “Plan and task list” in its permissions.`);
    expect(noPlanWords({ provider: 'claude' })).toMatch(/needs “Plan and task list” in its permissions\.$/);
  });
  it('an agent that always keeps a plan, or a conversation whose configuration is not known: the plain line', () => {
    expect(noPlanWords({ provider: 'codex' })).toBe(plain);
    expect(noPlanWords(undefined)).toBe(plain);
  });
  it('granted, but the Claude Code it last ran on offered no task-list tool: says so plainly (from its effective policy)', () => {
    const second = { grantTools: { planning: { offered: ['EnterPlanMode', 'ExitPlanMode'], notOffered: ['TodoWrite', 'TaskCreate', 'TaskUpdate', 'TaskList', 'TaskGet'] } } };
    const words = noPlanWords({ provider: 'claude', grants: ['planning'], noTaskList: claudeOffersNoTaskList(second) });
    expect(words).toBe(`${plain} The Claude Code it last ran on offers no task-list tool, so it cannot keep one here, although “Plan and task list” is on in its permissions.`);
    // offered one, or not recorded: the plain line; without the grant the permission is still what is named
    expect(noPlanWords({ provider: 'claude', grants: ['planning'], noTaskList: claudeOffersNoTaskList({ grantTools: { planning: { offered: ['TaskCreate', 'TaskUpdate'] } } }) })).toBe(plain);
    expect(noPlanWords({ provider: 'claude', grants: ['planning'], noTaskList: claudeOffersNoTaskList({}) })).toBe(plain);
    expect(noPlanWords({ provider: 'claude', grants: [], noTaskList: true })).toMatch(/needs “Plan and task list” in its permissions\.$/);
    expect(noPlanWords({ provider: 'codex', noTaskList: true })).toBe(plain);
  });
});

describe('the side panel’s sections and the pointer under a turn', () => {
  it('holds Tasks, then Sources while Live Activity is on', () => {
    expect(sideSections(true)).toEqual(['tasks', 'sources']);
    expect(sideSections(false)).toEqual(['tasks']);
  });
  it('puts Sources first when Tasks holds only its note (no plan), so the work is at the top', () => {
    expect(sideSections(true, true)).toEqual(['sources', 'tasks']);
    expect(sideSections(true, false)).toEqual(['tasks', 'sources']);
    expect(sideSections(false, true)).toEqual(['tasks']);
  });
  it('names the section being read from where its body is scrolled', () => {
    expect(sectionAt([0, 400], 0)).toBe(0);
    expect(sectionAt([0, 400], 380)).toBe(1);
    expect(sectionAt([0, 400], 200)).toBe(0);
    expect(sectionAt([], 50)).toBe(0);
  });
  it('says where the work went in one quiet line', () => {
    expect(pointerWords('tasks', 3)).toBe('Plan in the side panel · 3 steps');
    expect(pointerWords('tasks', 1)).toBe('Plan in the side panel · 1 step');
    expect(pointerWords('sources', 2)).toBe('Sources in the side panel · 2 files');
  });
  it('goes under the newest run that wrote the plan, or for sources the newest run that read or changed a file before it opened', () => {
    const run = (key: string, names: string[], startedAt?: string) => ({ key, id: key, startedAt, steps: names.map((name, i) => ({ id: `${key}${i}`, name, arg: '', done: true, failed: false })) });
    const rows = [run('r1', ['TodoWrite', 'Read'], '2026-12-01T10:00:00Z'), { key: 't1', kind: 'text' }, run('r2', ['Bash'], '2026-12-01T10:01:00Z'), run('r3', ['update_plan', 'Edit'], '2026-12-01T10:02:00Z'), run('r4', ['Read'], '2026-12-01T10:05:00Z')];
    expect(pointerRunKey(rows, { section: 'tasks', at: 0 })).toBe('r3');
    // the run's times are the agent's clock and the opening time this PC's: they are not compared (review, 2026-12-01)
    expect(pointerRunKey(rows, { section: 'sources', at: 0 })).toBe('r4');
    expect(pointerRunKey(rows.slice(0, 4), { section: 'sources', at: 0 })).toBe('r3');
    expect(pointerRunKey([run('r2', ['Bash'])], { section: 'tasks', at: 0 })).toBeUndefined();
    expect(pointerRunKey(rows, undefined)).toBeUndefined();
  });
});

describe('a plan call as a sentence row', () => {
  const ev = (name: string, args: unknown, phase = 'completed') => stepOf({ seq: 1, id: 'e1', sessionId: 's', generation: 'g', kind: 'tool', itemId: 'c1', text: name, observedAt: '2026-12-01T10:00:00Z', detail: { name, phase, arguments: args } } as ManagedEvent);
  it('reads "Updated the plan" with "3 steps" from the recorded list, for Claude, Codex and the desktop app alike', () => {
    const claude = rowParts(ev('TodoWrite', { todos: [{ content: 'a', status: 'completed' }, { content: 'b', status: 'in_progress' }, { content: 'c', status: 'pending' }] }));
    expect(claude.facts).toEqual({ kind: 'plan', label: 'Updated the plan', chip: { text: '3 steps', title: 'Done: a\nIn progress: b\nTo do: c', mono: false } });
    expect(claude.detail?.lines).toEqual([{ t: 'ctx', s: 'Done: a' }, { t: 'ctx', s: 'In progress: b' }, { t: 'ctx', s: 'To do: c' }]);
    expect(rowParts(ev('update_plan', { plan: [{ step: 'x', status: 'inProgress' }] })).facts).toMatchObject({ label: 'Updated the plan', chip: { text: '1 step' } });
    expect(rowParts(ev('mcp__ccd_turn__update_plan', { items: [{ content: 'x', status: 'pending' }, { content: 'y', status: 'pending' }] })).facts).toMatchObject({ label: 'Updated the plan', chip: { text: '2 steps' } });
  });
  it('gives no count when the call only moved the list along, and never shows its raw arguments', () => {
    const moved = rowParts(ev('mcp__ccd_turn__update_plan', { advance: true }));
    expect(moved.facts).toEqual({ kind: 'plan', label: 'Updated the plan' });
    expect(moved.detail).toBeUndefined();
    expect(rowParts(ev('mcp__ccd_turn__wrap_up', {})).facts).toEqual({ kind: 'plan', label: 'Checked off the plan' });
    expect(runningPhrase(ev('TodoWrite', { todos: [] }, 'started'))).toBe('Updating the plan');
  });
  it('Claude Code’s task tools: one task at a time, in words, with the task in the chip (2026-12-01)', () => {
    expect(rowParts(ev('TaskCreate', { subject: 'Change the greeting', description: 'In src/app.js' })).facts).toEqual({ kind: 'plan', label: 'Added to the plan', chip: { text: 'Change the greeting', title: 'Change the greeting', mono: false } });
    expect(rowParts(ev('TaskUpdate', { taskId: '1', status: 'completed' })).facts).toEqual({ kind: 'plan', label: 'Updated the plan', chip: { text: 'Done: Task #1', title: 'Done: Task #1', mono: false } });
    expect(rowParts(ev('TaskList', {})).facts).toEqual({ kind: 'plan', label: 'Read the plan' });
    expect(rowParts(ev('TaskCreate', { subject: 'x', description: 'y' })).detail).toBeUndefined();
    expect(runningPhrase(ev('TaskCreate', { subject: 'x' }, 'started'))).toBe('Updating the plan');
  });
  it('names a TaskUpdate’s task by the subject its TaskCreate gave it, as the third real turn recorded (2026-12-01)', () => {
    // the record's own shapes (C:\Temp\aos-bui-trial3\events.txt): a TaskCreate's call and its result naming the id, then
    // TaskUpdates by id alone
    let seq = 0;
    const tool = (itemId: string, name: string, args: unknown, phase: string, text = name, extra: Partial<ManagedEvent> = {}) => ({ seq: ++seq, id: `e${seq}`, sessionId: 's', generation: 'g', kind: 'tool', itemId, text, actionId: 'a1', observedAt: `2026-12-01T17:03:${String(10 + seq).padStart(2, '0')}Z`, detail: { phase, name, arguments: args, ...(phase === 'completed' ? { error: false } : {}) }, ...extra } as ManagedEvent);
    const create = (id: string, n: string, subject: string) => [tool(id, 'TaskCreate', { subject, description: 'd' }, 'proposed'), tool(id, 'TaskCreate', { subject, description: 'd' }, 'completed', `Task #${n} created successfully: ${subject}`)];
    const update = (id: string, args: Record<string, unknown>, n: string) => [tool(id, 'TaskUpdate', args, 'proposed'), tool(id, 'TaskUpdate', args, 'completed', `Updated task #${n} status`)];
    const events = [
      ...create('c1', '1', 'Read src/app.js'), ...create('c2', '2', 'Test no-op Edit on src/app.js'),
      ...update('u1', { taskId: '1', status: 'completed' }, '1'), ...update('u2', { taskId: '2', status: 'in_progress' }, '2'),
      ...update('u3', { taskId: '9', status: 'completed' }, '9'),
      ...update('u4', { taskId: '2', subject: 'Try an Edit that changes nothing' }, '2'), ...update('u5', { taskId: '2', status: 'completed' }, '2'),
      // a sub-agent's task #1 is its own
      ...update('u6', { taskId: '1', status: 'in_progress' }, '1').map((e) => ({ ...e, parentId: 'sub' })),
    ];
    const steps = rowState(events, true).rows.flatMap((r) => ('steps' in r ? r.steps : []));
    const by = (id: string) => rowParts(steps.find((s) => s.id === id)!);
    expect(by('c1').facts).toEqual({ kind: 'plan', label: 'Added to the plan', chip: { text: 'Read src/app.js', title: 'Read src/app.js', mono: false } });
    expect(by('u1').facts).toEqual({ kind: 'plan', label: 'Updated the plan', chip: { text: 'Done: Read src/app.js', title: 'Done: Read src/app.js', mono: false } });
    expect(by('u2').facts.chip?.text).toBe('In progress: Test no-op Edit on src/app.js');
    // the row opens to the subject, the number and the state it moved to
    expect(by('u1').detail).toEqual({ lines: [{ t: 'ctx', s: 'Read src/app.js' }, { t: 'note', s: 'Task #1' }, { t: 'note', s: 'Moved to Done' }], more: 0, mono: false });
    // a task the record never named keeps its number, and does not open
    expect(by('u3').facts.chip?.text).toBe('Done: Task #9');
    expect(by('u3').detail).toBeUndefined();
    // a rename is the subject from then on
    expect(by('u4').facts.chip?.text).toBe('Try an Edit that changes nothing');
    expect(by('u5').facts.chip?.text).toBe('Done: Try an Edit that changes nothing');
    expect(by('u6').facts.chip?.text).toBe('In progress: Task #1');
    // the provisional stream continues from the journal's rows with what they learned
    const state = rowState(events.slice(0, 4), true);
    const more = continueRows(state, update('u7', { taskId: '2', status: 'pending' }, '2'), true);
    expect(rowParts(more.rows.flatMap((r) => ('steps' in r ? r.steps : [])).find((s) => s.id === 'u7')!).facts.chip?.text).toBe('To do: Test no-op Edit on src/app.js');
    expect(state.tasks.size).toBe(2);
  });
});

describe('the capsules as drawn', () => {
  const plan: AgentPlan = { steps: [{ text: 'Read the config', status: 'completed' }, { text: 'Change the loader', status: 'in_progress' }, { text: 'Run the tests', status: 'pending' }] };
  it('draws a check disc, the live ring and a waiting ring, each with its state in words, and no figure', async () => {
    const { PlanCapsules } = await import('../WorkSide');
    const html = renderToStaticMarkup(createElement(PlanCapsules, { plan }));
    expect(html).toContain('1 of 3 done');
    expect(html.match(/class="fr-plan-step s-\w+ sp-cap m-\w+"/g)).toEqual(['class="fr-plan-step s-completed sp-cap m-done"', 'class="fr-plan-step s-in_progress sp-cap m-live"', 'class="fr-plan-step s-pending sp-cap m-waiting"']);
    expect(html).toContain('class="sp-disc t-ok"');
    expect(html).toContain('<span class="ui-step-ring s-current sp-ring" aria-hidden="true">2</span>');
    expect(html).toContain('<span class="ui-step-ring s-todo sp-ring" aria-hidden="true">3</span>');
    for (const w of ['Done', 'In progress', 'To do']) expect(html).toContain(`>${w}</span>`);
    expect(html).toContain('title="Change the loader"');
  });
});

describe('side-panel.css', () => {
  const raw = fs.readFileSync(path.resolve(__dirname, '..', 'side-panel.css'), 'utf8');
  const css = raw.replace(/\/\*[\s\S]*?\*\//g, '');
  it('takes every colour, corner and face from the theme and keeps the type on the scale', () => {
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\(\s*\d/i);
    expect(css).not.toMatch(/\bhsla?\(\s*\d/i);
    expect(css).not.toMatch(/border-radius:\s*\d/);
    expect(css).not.toMatch(/font-family:/);
    expect(css).not.toMatch(/!important/);
    expect(css).not.toMatch(/(?:font-size:|font:[^;]*?)\s(?:9|1[0-7])(?:\.\d+)?px/);
  });
  it('slides the panel in on their long glide while the thread’s column eases, and stops all motion when motion is reduced', () => {
    expect(css).toMatch(/transition: grid-template-columns 280ms var\(--sp-glide\);/);
    expect(css).toContain('--sp-glide: cubic-bezier(0.16, 1, 0.3, 1);');
    expect(css).toMatch(/@media \(prefers-reduced-motion: reduce\) \{\s*:root:not\(\[data-motion='on'\]\)/);
    expect(css).toContain(":root[data-motion='off'] :is(.sp-side,");
    expect(css).toContain(":root[data-motion='off'] :is(.fr-convo.sp-wide,");
  });
  it('never lets a step’s text set the width: every box from the section down to the text is held to its parent (third real turn, 2026-12-01)', () => {
    const block = (sel: string) => {
      const esc = sel.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const m = css.match(new RegExp(`(?:^|\\})\\s*${esc}\\s*\\{([^}]*)\\}`));
      expect(m, sel).toBeTruthy();
      return m![1]!;
    };
    // the grids, the side panel's section and the tab's list among them: one column that may be narrower than its content
    const grids = block(':is(.sp-section, .fr-ctab-list, .fr-sec, .fr-agent-plan, .fr-plan.sp-plan, .sp-sources, .sp-cards)');
    expect(grids).toMatch(/grid-template-columns:\s*minmax\(0, 1fr\);/);
    expect(grids).toMatch(/min-width:\s*0;/);
    // the list and the capsule
    expect(block('.fr-plan.sp-plan > .fr-plan-steps.sp-caps')).toMatch(/min-width:\s*0;/);
    const cap = block('.fr-plan-steps.sp-caps > .fr-plan-step.sp-cap');
    expect(cap).toMatch(/min-width:\s*0;/);
    expect(cap).toMatch(/max-width:\s*100%;/);
    expect(cap).not.toMatch(/max-content|nowrap/);
    // the row: full width, its text the one part that shrinks and ends in an ellipsis; the pill and chevron stay whole
    const head = block('.sp-cap-head');
    expect(head).toMatch(/width:\s*100%;/);
    expect(head).toMatch(/min-width:\s*0;/);
    const text = block('.sp-cap-text');
    for (const r of [/flex:\s*1 1 auto;/, /min-width:\s*0;/, /overflow:\s*hidden;/, /text-overflow:\s*ellipsis;/, /white-space:\s*nowrap;/]) expect(text).toMatch(r);
    expect(block('.sp-cap-head .ui-value.sp-pill')).toMatch(/flex:\s*none;/);
    expect(block('.sp-cap-chev')).toMatch(/flex:\s*none;/);
    // the count line and the source card's bar give way the same way
    const count = block('.fr-plan-head.sp-count > span');
    for (const r of [/min-width:\s*0;/, /text-overflow:\s*ellipsis;/, /white-space:\s*nowrap;/]) expect(count).toMatch(r);
    const fig = block('.sp-card-fig');
    for (const r of [/flex:\s*0 1 auto;/, /min-width:\s*0;/, /text-overflow:\s*ellipsis;/]) expect(fig).toMatch(r);
    expect(block('.sp-card-title > span')).toMatch(/text-overflow:\s*ellipsis;/);
    expect(block('.sp-card')).toMatch(/min-width:\s*0;/);
    // no box in the chain sizes itself to its content
    expect(css).not.toMatch(/width:\s*(?:max-content|fit-content)/);
  });
  it('keeps the whole step in the text’s title, so a cut step can still be read', async () => {
    const { PlanCapsules } = await import('../WorkSide');
    const long = 'Change name so greeting says Hello, Lattice, and then check every other greeting in the project too';
    const html = renderToStaticMarkup(createElement(PlanCapsules, { plan: { steps: [{ text: long, status: 'in_progress' }] } }));
    expect(html).toContain(`<span class="sp-cap-text" title="${long}">${long}</span>`);
  });
  it('lays its capsules over the Tasks tab’s classes, which stay on the markup', () => {
    const src = fs.readFileSync(path.resolve(__dirname, '..', 'WorkSide.tsx'), 'utf8');
    for (const c of ['fr-plan sp-plan', 'fr-plan-head sp-count', 'fr-plan-steps sp-caps', 'fr-plan-step s-${status} sp-cap', 'fr-plan-mark sp-cap-mark']) expect(src).toContain(c);
  });
});
