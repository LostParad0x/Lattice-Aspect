import fs from 'node:fs';
import path from 'node:path';
import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ManagedEvent } from '@shared/unified';
import { StepCard, turnPill } from '../TurnParts';
import { managedRows, turnHeads, type Step, type StepRun } from '../steps';

/**
 * An agent's turn (2026-11-30, TurnParts.tsx and turn.css; anatomy and motion adapted from Beautiful UI, MIT): where its
 * head goes, what its step card's header, rows and chips say from the real transcript, and a sheet that holds no colour.
 */
let seq = 0;
const ev = (kind: ManagedEvent['kind'], text: string, extra: Partial<ManagedEvent> = {}): ManagedEvent => ({ seq: ++seq, id: `e${seq}`, sessionId: 's', generation: 'g', kind, text, observedAt: '2026-11-30T10:00:00Z', ...extra });
const t = (s: number) => new Date(Date.UTC(2026, 10, 30, 10, 0, s)).toISOString();
const card = (over: Partial<StepRun> = {}): StepRun => ({
  id: 'steps:1', startedAt: t(0), endedAt: t(12),
  steps: [
    { id: 'a', name: 'Read', arg: 'src/a.ts', done: true, failed: false },
    { id: 'b', name: 'Bash', arg: 'npm test', done: true, failed: false },
    { id: 'c', name: 'Read', arg: 'src/b.ts', done: true, failed: false },
  ],
  ...over,
});
const draw = (run: StepRun, running = false) => renderToStaticMarkup(createElement(StepCard, { run, running }));

describe('the turn’s head', () => {
  it('starts each of the agent’s turns once: after each message of the person’s, and at the top', () => {
    const rows = managedRows([
      ev('text', 'Earlier reply', { actionId: 'a0' }),
      ev('user', 'Check it', { actionId: 'a1' }),
      ev('text', 'Looking.', { actionId: 'a1' }),
      ev('tool', 'Read', { actionId: 'a1', itemId: 't1', detail: { phase: 'proposed', name: 'Read' } }),
      ev('text', 'Done.', { actionId: 'a1' }),
      ev('user', 'And this?', { actionId: 'a2' }),
      ev('tool', 'Grep', { actionId: 'a2', itemId: 't2', detail: { phase: 'proposed', name: 'Grep' } }),
    ], true);
    const heads = turnHeads(rows);
    expect(rows.filter((r) => heads.includes(r.key)).map((r) => ('steps' in r ? 'steps' : r.text))).toEqual(['Earlier reply', 'Looking.', 'steps']);
    // a turn of the person's alone has no head
    expect(turnHeads(managedRows([ev('user', 'Hello', { actionId: 'x' })], true))).toEqual([]);
  });

  it('shows Working only while the agent is in its turn, and waiting for the person in the warning colour', () => {
    expect(turnPill('running')).toEqual({ word: 'Working', tone: 'ok' });
    expect(turnPill('starting')).toEqual({ word: 'Working', tone: 'ok' });
    expect(turnPill('awaiting-approval')?.tone).toBe('warn');
    for (const s of ['idle', 'finished', 'failed', 'interrupted', 'unknown'] as const) expect(turnPill(s)).toBeUndefined();
  });
});

describe('the fold (2026-12-01, Beautiful UI’s ToolChips)', () => {
  it('settled: a quiet fold line that says how many tool calls, starts closed, and keeps every row (and its existing classes) behind it', () => {
    const html = draw(card());
    expect(html).toContain('class="fr-steps tp-fold"');
    expect(html).toMatch(/<button type="button" class="tp-fold-head" aria-expanded="false"/);
    expect(html).toContain('>3 tool calls</span>');
    expect(html).not.toContain('tp-time');
    expect(html).toMatch(/class="tp-fold-body"[^>]*inert=""/);
    expect(html).toContain('role="list" aria-label="3 tool calls"');
    expect((html.match(/class="fr-step tp-call st-ok/g) ?? []).length).toBe(3);
    expect(html).toContain('<b class="tp-label">Read</b>');
    expect(html).toContain('<span class="fr-step-arg tp-target is-mono" title="src/a.ts">a.ts</span>');
    expect(html).not.toContain('tp-shimmer');
  });

  it('a row with nothing more recorded is plain; one with more is a button that opens behind a rule, with a chevron for its icon', () => {
    const plain = draw(card({ steps: [{ id: 'a', name: 'Read', arg: 'a.ts', done: true, failed: false }] }));
    expect(plain).not.toContain('tp-call-body');
    expect(plain).not.toContain('tp-ico-chev');
    const run = card({ steps: [{ id: 'b', name: 'Bash', arg: 'npm test', done: true, failed: false, work: { desc: 'Rebuild and verify', target: 'npm test', output: '34 checks passed', exit: 0 } }] });
    const html = draw(run);
    expect(html).toContain('class="fr-step tp-call st-ok k-command can-open"');
    expect(html).toMatch(/<button type="button" class="tp-call-head" aria-expanded="false"/);
    expect(html).toContain('<b class="tp-label">Rebuild and verify</b>');
    expect(html).toContain('tp-ico-chev');
    expect(html).toMatch(/class="tp-call-body"[^>]*inert=""/);
    expect(html).toContain('<span class="tp-dl-text">34 checks passed</span>');
    expect(html).toContain('<span class="tp-dl-text">Exit code 0</span>');
  });

  it('settled with a failure: stays open, says what failed in its own words, and marks the row in the danger state', () => {
    const html = draw(card({ steps: [...card().steps.slice(0, 2), { id: 'c', name: 'Bash', arg: 'npm run lint', done: true, failed: true }] }));
    expect(html).toMatch(/aria-expanded="true"/);
    expect(html).toContain('3 tool calls<span class="tp-failed"> · 1 failed</span>');
    expect(html).toContain('class="fr-step tp-call st-err');
    expect(html).toContain('tp-bad');
    expect(html).not.toMatch(/class="tp-fold-body"[^>]*inert/);
  });

  it('running: open, a plain phrase for the call now running with the shimmer, a spinner on it, and no made-up time', () => {
    const run = card({ steps: [card().steps[0]!, { id: 'b', name: 'run_command', arg: 'npm test', done: false, failed: false }], startedAt: undefined, endedAt: undefined });
    const html = draw(run, true);
    expect(html).toMatch(/aria-expanded="true"/);
    expect(html).toContain('class="tp-fold-title tp-shimmer">Running a command</span>');
    expect(html).toContain('class="fr-step tp-call st-run');
    expect(html).toContain('tp-spin');
    expect(html).not.toContain('tp-time');
    expect(draw(card(), true)).toContain('tp-shimmer">Working</span>');
  });

  it('a reasoning row opens to its text drawn as a reply is, with no markup characters; its chip keeps the cleaned first line', () => {
    const html = draw(card({ steps: [{ id: 'r', name: 'reasoning', arg: '', type: 'reasoning', done: true, failed: false, work: { thought: '**Planning the churn schedule**\n\nWeekend demand carries pistachio.' } }] }));
    expect(html).toContain('>Planning the churn schedule</span>');
    expect(html).toMatch(/class="[^"]*tp-md[^"]*"/);
    expect(html).toMatch(/<strong>Planning the churn schedule<\/strong>/);
    expect(html).not.toContain('**');
  });

  it('a step with no result keeps the neutral state, and the agent’s notes are counted as messages and drawn in their place', () => {
    const html = draw(card({ steps: [{ id: 'x', name: 'Read', arg: 'a', done: false, failed: false }] }));
    expect(html).toContain('class="fr-step tp-call st-none');
    // (the owner, 2026-12-23: no developer readouts in the chats) nothing about a missing result in words, and the fold closes
    expect(html).toContain('>1 tool call</span>');
    expect(html).not.toMatch(/result<|without a result|is-open/);
    const notes = draw(card({ notes: [{ key: 't:a:2', text: 'Now the tests.', at: 1 }] }));
    expect(notes).toContain('>3 tool calls, 1 message</span>');
    expect(notes.indexOf('Now the tests.')).toBeGreaterThan(notes.indexOf('>a.ts<'));
    expect(notes.indexOf('Now the tests.')).toBeLessThan(notes.indexOf('>npm test<'));
  });

  it('file chips: one per file the run changed with only the counts the record supports, at most three and then "+N more"', () => {
    const edit = (id: string, path: string, added?: number, removed?: number): Step => ({ id, name: 'Edit', arg: path, done: true, failed: false, work: { edits: [{ path, lines: [{ t: 'add', s: 'x' }], ...(added !== undefined ? { added } : {}), ...(removed !== undefined ? { removed } : {}) }] } });
    const html = draw(card({ steps: [edit('1', 'src/flavors.css', 13, 0), edit('2', 'src/ChurnSchedule.tsx', 74, 41), edit('3', 'menu.ts', 8, 2), edit('4', 'a.ts'), edit('5', 'b.ts')] }));
    expect(html).toContain('<span class="tp-file-name">flavors.css</span><span class="tp-add">+13</span></button>');
    expect(html).toContain('<span class="tp-file-name">ChurnSchedule.tsx</span><span class="tp-add">+74</span><span class="tp-del">−41</span>');
    expect((html.match(/class="tp-file"/g) ?? []).length).toBe(3);
    expect(html).toContain('>+2 more</button>');
    expect(html).not.toContain('files read');
  });
});

describe('turn.css', () => {
  const css = fs.readFileSync(path.resolve(__dirname, '..', 'turn.css'), 'utf8');
  it('takes every colour from the theme (no hex, rgb or hsl literal) and its corners from the theme', () => {
    expect(css).toContain('.tp-fold');
    expect(css).toContain('.tp-composer');
    expect(css).not.toMatch(/#[0-9a-fA-F]{3,8}\b/);
    expect(css).not.toMatch(/\brgba?\(\s*\d/i);
    expect(css).not.toMatch(/\bhsla?\(\s*\d/i);
    expect(css).not.toMatch(/border-radius:\s*\d/);
    expect(css).not.toMatch(/font-family:/);
  });
  it('draws a row’s label at medium weight at most, for the managed conversation’s folds only', () => {
    const rule = /\.managed-conversation \.tp-fold \.fr-step\.tp-call \.tp-label \{([^}]*)\}/.exec(css)?.[1] ?? '';
    expect(rule).toMatch(/font-weight: 500;/);
    expect(rule).toMatch(/color: var\(--fg-0\);/);
  });
  it('honours reduced motion: no shimmer, stagger, pulse or turning, and the trace opens at once', () => {
    const reduced = css.slice(css.indexOf('@media (prefers-reduced-motion: reduce)'));
    for (const name of ['.tp-shimmer', '.tp-fold .tp-call', '.tp-spin', '.tp-dot', '.tp-fold-body', '.tp-call-body', '.tp-ico-chev', '.tp-file']) expect(reduced).toContain(name);
    expect(css).toContain(":root[data-motion='off']");
  });
  it('opens the fold and a row by their grid rows on the house easing in about 300ms, and holds no literal font size', () => {
    expect(css).toMatch(/transition: grid-template-rows 300ms var\(--tp-ease\), opacity 300ms var\(--tp-ease\);/);
    expect(css).toContain('--tp-ease: cubic-bezier(0.23, 1, 0.32, 1);');
    expect(css).not.toMatch(/font(-size)?:[^;]*\b(9|1[0-7])px/);
    expect(css).not.toContain('!important');
  });
  it('keeps room under the thread for the floating composer, by its measured height and the reading scale', () => {
    expect(css).toContain('padding-bottom: calc((var(--tp-dock-h, 0px) + 16px) / var(--reading-scale, 1));');
    // a focused or scrolled-to row stops clear of the dock (scroll-padding by the same measurement)
    expect(css).toContain('scroll-padding-bottom: calc((var(--tp-dock-h, 0px) + 16px) / var(--reading-scale, 1));');
    expect(css).toMatch(/\.managed-conversation \.tp-column \{[^}]*max-width: 720px;/);
  });
});
