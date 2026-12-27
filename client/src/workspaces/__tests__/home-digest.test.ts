import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { Digest, DigestEntry } from '@shared/digest';
import { DigestView } from '../HomeDigest';
import { agoFrom, digestCountWords, digestFigures, digestToShow, sinceWords } from '../homeData';
import { REPORT_EVERY_MS, reportDue } from '../lastActive';

/**
 * Home's "Since you were last here" (upgrade plan 2.5): the region shows only when there is something to show, says each
 * thread's state as a word with the figures that are known and when, and clears once "seen" is pressed.
 */
const NOW = Date.parse('2026-11-10T08:00:00.000Z');
const entry = (key: string, extra: Partial<DigestEntry> = {}): DigestEntry => ({ key, provider: 'claude', title: `Thread ${key}`, state: 'finished', source: 'transcript', at: '2026-11-10T06:00:00.000Z', ...extra });
const digest = (entries: DigestEntry[], more = 0): Digest => ({ since: '2026-11-09T23:14:00.000Z', sinceFrom: 'last-active', checkedAt: '2026-11-10T07:59:00.000Z', entries, more, counts: {} });
const render = (d?: Digest, clearedAt?: string) => renderToStaticMarkup(createElement(DigestView, { digest: d, clearedAt, names: new Map([['p1', 'Lattice Aspect']]), now: NOW, onOpen: () => undefined, onSeen: () => undefined }));

describe('the Home region', () => {
  it('shows each thread with its state word, figures, project and time, and a Seen control', () => {
    const html = render(digest([
      entry('claude:a', { state: 'waiting', why: 'Push to main?', projectId: 'p1', turns: 3, source: 'managed' }),
      entry('codex:b', { provider: 'codex', state: 'failed', why: 'exit 1', turns: 1, source: 'app-turn', at: '2026-11-10T05:00:00.000Z' }),
      entry('codex:c', { provider: 'codex', state: 'finished', said: { text: 'Merged.' }, team: { name: 'Crew', changes: ['src/a.ts', 'src/b.ts'], moreChanges: 0, tests: [{ command: 'npm test', result: '212 passed' }], moreTests: 0 }, turns: 2, source: 'managed' }),
    ], 2));
    expect(html).toContain('Since you were last here');
    expect(html).toContain('waiting on you');
    expect(html).toContain('Push to main?');
    expect(html).toContain('Lattice Aspect');
    expect(html).toContain('3 turns');
    expect(html).toContain('2 files changed · 1 test reported');
    expect(html).toContain('tests it reported: npm test → 212 passed');
    expect(html).toContain('2 h ago');
    expect(html).toContain('>Seen</button>');
    expect(html).toContain('2 more not shown');
    expect(html).toContain('1 waiting on you · 1 failed · 1 finished');
    // the tooltip says where a watched session's state came from; the test report is labelled as the agent's
    expect(render(digest([entry('claude:d')]))).toContain('Lattice Aspect only watches');
    expect(html).toContain('Tests the agent says it ran (Lattice Aspect didn’t run them)');
  });

  it('is not drawn when there is nothing to show, when only work in progress is left, or once seen', () => {
    expect(render(undefined)).toBe('');
    expect(render(digest([]))).toBe('');
    expect(render(digest([entry('claude:w', { state: 'working' })]))).toBe('');
    const d = digest([entry('claude:a'), entry('claude:w', { state: 'working', at: '2026-11-10T07:58:00.000Z' })]);
    expect(render(d)).toContain('Thread claude:a');
    // pressing Seen at 07:00 leaves only the working one, which the thread cards already show
    expect(render(d, '2026-11-10T07:00:00.000Z')).toBe('');
    expect(digestToShow(d, '2026-11-10T07:00:00.000Z')).toEqual([]);
    expect(digestToShow(d).map((e) => e.key)).toEqual(['claude:a', 'claude:w']);
  });

  it('says its figures only when known', () => {
    expect(digestFigures(entry('a'))).toEqual([]);
    expect(digestFigures(entry('a', { turns: 1 }))).toEqual(['1 turn']);
    expect(digestCountWords([entry('a'), entry('b', { state: 'quiet' }), entry('c')])).toBe('1 went quiet · 2 finished');
    // local days, whatever the machine's time zone
    const noon = new Date(2026, 10, 10, 12, 0).getTime();
    expect(sinceWords(new Date(2026, 10, 10, 11, 30).toISOString(), noon)).toMatch(/^since \d/);
    expect(sinceWords(new Date(2026, 10, 1, 11, 30).toISOString(), noon)).toMatch(/^since \S+ \d/);
    expect([agoFrom('2026-11-10T07:59:40.000Z', NOW), agoFrom('2026-11-10T07:30:00.000Z', NOW), agoFrom(undefined, NOW)]).toEqual(['just now', '30 min ago', '']);
  });
});

describe('the page’s last-active report', () => {
  it('goes out only from a visible, focused window, and at most once a minute', () => {
    const page = { focused: true, hidden: false };
    expect(reportDue(undefined, NOW, page)).toBe(true);
    expect(reportDue(NOW, NOW + REPORT_EVERY_MS - 1, page)).toBe(false);
    expect(reportDue(NOW, NOW + REPORT_EVERY_MS, page)).toBe(true);
    expect(reportDue(undefined, NOW, { focused: false, hidden: false })).toBe(false);
    expect(reportDue(undefined, NOW, { focused: true, hidden: true })).toBe(false);
  });
});
