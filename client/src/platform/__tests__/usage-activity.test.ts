import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { dayOf, type TokenDay, type TokenNames, type TokenSource, type TokenUsageReport } from '@shared/usage-tokens';
import type { ConnectedUsageReport } from '@shared/platform';
import type { Backend } from '@shared/unified';
import { activityView, bytesText, MANAGED_NOTE, rangeOf, SESSIONS_NOTE, tokenText, TURNS_NOTE } from '../usage-activity-view';
import { ActivitySection, dateUnder } from '../UsageActivity';
import { UsageView } from '../UsagePage';

/**
 * The Usage page's Activity section (2026-11-19): a stacked bar a day of each runtime's tokens and a row per runtime, all
 * every runtime always listed. Fixture reports shaped as GET /api/platform/usage/tokens answers. A figure no turn reported reads
 * "not reported", never 0; a runtime with nothing counted says so; "not confirmed yet" is on the runtime's own row.
 */
const NOW = new Date(2026, 10, 19, 15, 0).getTime();
const DAY = 24 * 60 * 60_000;
const day = (back: number) => dayOf(NOW - back * DAY);
const names = (over: Partial<Record<Backend, Partial<TokenNames>>> = {}): Record<Backend, TokenNames> => ({
  claude: { established: true, keys: [], ...over.claude }, codex: { established: false, keys: [], ...over.codex }, antigravity: { established: false, keys: [], ...over.antigravity },
  grok: { established: false, keys: [], ...over.grok }, cursor: { established: false, keys: [], ...over.cursor }, opencode: { established: false, keys: [], ...over.opencode }, local: { established: true, keys: [], ...over.local },
});
const sources = (claude: Partial<TokenSource> = {}, managedSince: string | null = day(40)): Record<Backend, TokenSource> => ({
  claude: { kind: 'sessions', since: day(60), ...claude }, codex: { kind: 'sessions', since: day(20) },
  antigravity: { kind: 'managed', ...(managedSince ? { since: managedSince } : {}) }, grok: { kind: 'managed', ...(managedSince ? { since: managedSince } : {}) }, cursor: { kind: 'managed', ...(managedSince ? { since: managedSince } : {}) }, opencode: { kind: 'managed', ...(managedSince ? { since: managedSince } : {}) }, local: { kind: 'managed', ...(managedSince ? { since: managedSince } : {}) },
});
const report = (rows: TokenDay[], over: Partial<TokenUsageReport> = {}): TokenUsageReport => ({ schemaVersion: 1, checkedAt: new Date(NOW).toISOString(), days: 7, firstDay: day(40), rows, names: names({ codex: { seenAt: '2026-11-18T10:00:00.000Z', keys: ['tokenUsage.total.inputTokens'] } }), ...over });
const ROWS: TokenDay[] = [
  { day: day(2), runtimes: { claude: { turns: 3, counted: 3, input: 120, cacheRead: 90000, cacheWrite: 4000, output: 6000, total: 100120, reportedCostUsd: 1.2 }, codex: { turns: 2, counted: 2, input: 3000, cacheRead: 20000, output: 900, total: 23900 } } },
  { day: day(0), runtimes: { claude: { turns: 1, counted: 1, input: 10, output: 500, total: 510 }, grok: { turns: 2, counted: 0 }, opencode: { turns: 1, counted: 1, input: 42, output: 8, total: 50 }, local: { turns: 1, counted: 1, input: 700, output: 40, total: 740 } } },
];

describe('the Activity view', () => {
  it('one bar a day across the range, stacked by runtime, with the tallest day as the scale', () => {
    const v = activityView(report(ROWS), 7, NOW);
    expect(v.days).toHaveLength(7);
    expect(v.days[4]).toMatchObject({ day: day(2), total: 124020, segments: [{ runtime: 'claude', tokens: 100120 }, { runtime: 'codex', tokens: 23900 }] });
    expect(v.days[6]!.segments.map((s) => s.runtime)).toEqual(['claude', 'opencode', 'local']);
    expect(v.days[5]!.sentence).toMatch(/nothing counted$/);
    expect(v.days[6]!.sentence).toContain('Claude 510');
    expect(v.max).toBe(124020);
    expect(v.legend).toEqual(['claude', 'codex', 'opencode', 'local']);
    // a report from before sources were reported still says where each runtime's counts come from
    expect(v.notes).toEqual(['Claude and Codex: every conversation saved on this PC; none has a count yet.', `Gemini, Grok, OpenCode and Local count only what ran in Lattice Aspect, since ${Number(day(40).slice(8))} Oct 2026.`]);
  });

  it('a row per runtime: counts, "not reported" for what no turn gave, and plainly when nothing was counted', () => {
    const rows = activityView(report(ROWS), 7, NOW).rows;
    expect(rows.map((r) => r.runtime)).toEqual(['claude', 'codex', 'antigravity', 'grok', 'opencode', 'local']);
    // read fresh is the input plus what was written to the cache
    expect(rows[0]).toMatchObject({ turns: 4, fresh: '4,130', cached: '90k', written: '6,500', total: '100.6k', cost: '$1.20 as the tool itself reported it', notYetSeen: false });
    expect(rows[1]).toMatchObject({ turns: 2, fresh: '3,000', cached: '20k', written: '900', total: '23.9k', notYetSeen: false });
    expect(rows[2]).toMatchObject({ turns: 0, empty: 'Nothing counted in this range', notYetSeen: true });
    expect(rows[3]).toMatchObject({ turns: 2, empty: '2 turns, no token figure reported', notYetSeen: true });
    expect(rows.find(row => row.runtime === 'opencode')).toMatchObject({ fresh: '42', cached: 'not reported', written: '8', total: '50', notYetSeen: true });
    expect(rows.find(row => row.runtime === 'local')).toMatchObject({ fresh: '700', cached: 'not reported', written: '40', total: '740' });
    expect(rows[0]!.exact).toContain('read fresh: 4,130');
    // each row says where its counts come from, so an empty one is explained
    expect(rows.map((r) => r.sourceNote)).toEqual([SESSIONS_NOTE, SESSIONS_NOTE, MANAGED_NOTE, MANAGED_NOTE, MANAGED_NOTE, MANAGED_NOTE]);
    expect(MANAGED_NOTE).toBe('counts only what ran in Lattice Aspect');
  });

  it('a session file\'s day with tokens and no new prompt is counted, not "nothing counted"', () => {
    const row = activityView(report([{ day: day(1), runtimes: { claude: { turns: 0, counted: 4, input: 10, cacheRead: 5000, output: 300, total: 5310 } } }], { sources: sources() }), 7, NOW).rows[0]!;
    expect(row).toMatchObject({ turns: 0, total: '5,310', source: 'sessions' });
    expect(row.empty).toBeUndefined();
  });

  it('Local is two runtimes: its row names Hermes when Hermes\' field names are unseen, though Strata\'s are established', () => {
    const local = (parts: TokenNames['parts'], byLocal: Partial<Record<'strata' | 'hermes', number>>) => activityView(report([{ day: day(0), runtimes: { local: { turns: 3, counted: 3, input: 10, output: 2, total: 12, local: byLocal } } }], { names: names({ local: { parts } }) }), 7, NOW).rows.find(row => row.runtime === 'local')!;
    const unseen = { strata: { established: true, keys: [] }, hermes: { established: false, keys: [] } };
    expect(local(unseen, { strata: 1, hermes: 2 })).toMatchObject({ notYetSeen: true, unseenNote: 'Hermes figures not confirmed yet' });
    // only Strata turns in the range: nothing to say
    expect(local(unseen, { strata: 3 })).toMatchObject({ notYetSeen: false });
    expect(local(unseen, { strata: 3 }).unseenNote).toBeUndefined();
    // Hermes' names seen on a real turn
    expect(local({ ...unseen, hermes: { established: false, seenAt: '2026-11-19T10:00:00.000Z', keys: ['inputTokens'] } }, { hermes: 3 }).notYetSeen).toBe(false);
    const page = renderToStaticMarkup(createElement(ActivitySection, { report: report([{ day: day(0), runtimes: { local: { turns: 2, counted: 2, total: 5, local: { hermes: 2 } } } }], { names: names({ local: { parts: unseen } }) }), range: 7, now: NOW }));
    expect(page).toContain('Hermes figures not confirmed yet');
  });

  it('says since when each source has counts, and how much is left while the session files are first read', () => {
    const [files, managed] = activityView(report(ROWS, { sources: sources() }), 7, NOW).notes;
    expect(files).toBe(`Claude and Codex: every conversation saved on this PC, with counts from ${Number(day(60).slice(8))} Sep 2026.`);
    expect(managed).toMatch(/^Gemini, Grok, OpenCode and Local count only what ran in Lattice Aspect, since \d+ Oct 2026\.$/);
    const reading = activityView(report([], { sources: { ...sources({ reading: { files: 900, bytes: 4.5 * 1024 ** 3 } }), codex: { kind: 'sessions', reading: { files: 3, bytes: 5 * 1024 ** 2 } } } }), 30, NOW);
    expect(reading.notes[0]).toBe('Reading Claude and Codex’s saved conversations from the last 90 days: 903 files (4.5 GB) left. The figures fill in as it goes.');
    expect(activityView(report([], { sources: sources({ reading: { files: 0, bytes: 0 } }) }), 30, NOW).notes[0]).toMatch(/are about to be read/);
    const none = activityView(report([], { firstDay: undefined, sources: sources({ since: undefined }, null) }), 30, NOW);
    expect(none.empty).toBe(true);
    expect(none.notes[1]).toBe('Gemini, Grok, OpenCode and Local count only what ran in Lattice Aspect; none has been counted yet.');
    expect(none.rows.every((r) => r.empty === 'Nothing counted in this range')).toBe(true);
    expect([800, 5 * 1024 ** 2, 1.25 * 1024 ** 3].map(bytesText)).toEqual(['1 kB', '5 MB', '1.3 GB']);
  });

  it('dates the bars without two running together', () => {
    const labelled = (count: number, range: number) => [...Array(count).keys()].filter((i) => dateUnder(i, count, range));
    expect(labelled(30, 30)).toEqual([0, 8, 15, 22, 29]);
    expect(labelled(7, 7)).toHaveLength(7);
    expect(labelled(90, 90).every((i, k, a) => k === 0 || i - a[k - 1]! >= 4)).toBe(true);
  });

  it('writes counts short, and keeps the range to 7, 30 or 90', () => {
    expect([999, 12_345, 1_234_567, 2_500_000_000].map(tokenText)).toEqual(['999', '12.3k', '1.23M', '2.5B']);
    expect([7, 30, 90, 12, 'x', undefined].map(rangeOf)).toEqual([7, 30, 90, 30, 30, 30]);
  });
});

describe('the Activity section', () => {
  const html = (r?: TokenUsageReport, range: 7 | 30 | 90 = 7) => renderToStaticMarkup(createElement(ActivitySection, { report: r, range, onRange: () => undefined, now: NOW }));
  it('has its heading, the range choice, the chart and a row for each runtime', () => {
    const page = html(report(ROWS));
    expect(page).toContain('<h3>Activity</h3>');
    for (const r of ['7 days', '30 days', '90 days']) expect(page).toContain(r);
    expect(page).toContain('aria-checked="true"');
    expect(page.match(/class="up-col"/g)).toHaveLength(7);
    expect(page.match(/<tr/g)).toHaveLength(7);
    for (const words of ['Read fresh', 'Read from cache', 'Written', 'Nothing counted in this range', 'not reported', 'figures not confirmed yet', 'not a price Lattice Aspect works out', 'counts only what ran in Lattice Aspect', 'every conversation saved on this PC', 'Turns: for Claude and Codex, the prompts you sent']) expect(page).toContain(words);
    expect(page).toContain('count only what ran in Lattice Aspect');
    expect(TURNS_NOTE).toMatch(/prompts you sent.*each reply that ran in Lattice Aspect/);
    expect(page).not.toMatch(/\$\d[^<]*(estimate|would cost)/);
  });
  it('says plainly when the range has nothing, and while it reads', () => {
    expect(html(report([]), 30)).toContain('Nothing counted in the last 30 days.');
    expect(html(undefined)).toContain('Reading…');
  });
});

describe('a card with no figure', () => {
  it('puts its explanation under the headline and only the time at its foot', () => {
    const connected: ConnectedUsageReport = { checkedAt: new Date(NOW).toISOString(), staleAfterMs: 6 * 3_600_000, agents: [{ id: 'antigravity', name: 'Antigravity', state: 'unknown', source: 'x', windows: [], notes: [] }] };
    const signIn = { checkedAt: new Date(NOW).toISOString(), providers: [{ provider: 'antigravity' as const, tool: 'Antigravity', company: 'Google', on: true, state: 'failed' as const, reason: 'Google refused the sign-in.', lastAttemptAt: new Date(NOW - 120_000).toISOString(), explain: 'x' }] };
    const page = renderToStaticMarkup(createElement(UsageView, { report: connected, signIn, now: NOW }));
    const headline = page.indexOf('Reading failed'), why = page.indexOf('Google refused the sign-in.'), stamp = page.indexOf('Last asked 2m ago');
    expect(headline).toBeGreaterThan(-1);
    expect(why).toBeGreaterThan(headline);
    expect(stamp).toBeGreaterThan(why);
    expect(page).toContain('up-note error lead');
    expect(page).toContain('class="up-stamp"');
  });
});
