import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { ClaudeStatusLineView } from '../ClaudeStatusLine';
import { sourceLines } from '../UsageStatus';
import { MIN, NOW, iso, liveReport } from './fixtures';

/** P4 (2026-11-05): the status bar's tooltip names where each figure came from, and Settings shows the statusLine entry. */

describe('the usage tooltip names each figure’s source', () => {
  it('one line per member: the weekly window’s own source when it has one, otherwise the member’s, with its age', () => {
    const r = liveReport();
    const orion = r.crew.find((m) => m.callsign === 'orion')!;
    const withWeekly = { ...r, crew: r.crew.map((m) => (m === orion ? { ...m, state: 'observed' as const, weekly: { kind: 'weekly' as const, label: 'weekly window', usedPercent: 41, remainingPercent: 59, resetSinceReading: false, observedAt: iso(NOW - 2 * MIN), source: 'Claude Code status line' } } : m)) };
    const lines = sourceLines(withWeekly, NOW);
    expect(lines[0]).toBe('Where each figure comes from:');
    expect(lines).toContain('Orion (Claude): Claude Code status line, read 2m ago');
    expect(lines).toContain('Kepler (Codex): Codex rollout (token_count rate limits), read 4m ago');
    expect(lines).toContain('Aura (ChatGPT): not reported to this PC');
    expect(lines).toHaveLength(withWeekly.crew.length + 1);
  });

  it('says nothing when no agent is connected', () => {
    expect(sourceLines({ ...liveReport(), crew: [] }, NOW)).toEqual([]);
  });
});

describe('the statusLine entry in the System panel', () => {
  const command = 'node "C:/Dev/Agentic-OS/scripts/claude-statusline.mjs" "C:/Dev/Agentic-OS/data/usage/claude-statusline.json"';
  const setup = { entry: JSON.stringify({ statusLine: { type: 'command', command } }, null, 2), command, script: 'C:/Dev/Agentic-OS/scripts/claude-statusline.mjs', file: 'C:/Dev/Agentic-OS/data/usage/claude-statusline.json' };
  it('shows the entry with a copy button, says it is not written yet, and that the app edits nothing', () => {
    const html = renderToStaticMarkup(createElement(ClaudeStatusLineView, { setup, now: NOW }));
    expect(html).toContain('statusLine');
    expect(html).toContain('claude-statusline.mjs');
    expect(html).toContain('Copy the entry');
    expect(html).toContain('Not written yet');
    expect(html).toContain('never edits your Claude settings');
    expect(html).toContain('Settings › Usage › Claude');
    expect(html).toContain('without installing Node.js');
  });
  it('says when the file was last written', () => {
    const html = renderToStaticMarkup(createElement(ClaudeStatusLineView, { setup: { ...setup, seenAt: iso(NOW - 5 * MIN) }, now: NOW }));
    expect(html).toContain('Last written 5m ago');
  });
  it('while Claude\'s live reading is on, says the status line is not needed and offers no paste (2026-11-10)', () => {
    const html = renderToStaticMarkup(createElement(ClaudeStatusLineView, { setup, now: NOW, live: true }));
    // since 2026-11-19 the live reading asks the Claude CLI first and reads the sign-in only when the CLI gives none
    expect(html).toContain('Claude’s usage already comes live from Claude Code (Settings › Usage), so you don’t need the status line.');
    expect(html).not.toContain('Copy the entry');
    expect(html).not.toContain('claude-statusline.mjs');
    expect(html).not.toContain('pf-snippet');
    // off again: the entry is offered as before
    expect(renderToStaticMarkup(createElement(ClaudeStatusLineView, { setup, now: NOW, live: false }))).toContain('Copy the entry');
  });
});
