import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { UsageAnalytics as Tracker } from '../UsageAnalytics';
import { UsageDashboard } from '../UsageDashboard';
import { byDay, cacheRatio, type UsageFact, type UsageAnalytics } from '@shared/usage-analytics';
import { activityCounts, aggregateHistory, nameOf, totals, valueOf } from '../usage-analysis';
import { allUsage, dailyRows, optionsFor, periodDays, reportedCost, scopedReport, within, type Selection } from '../usage-dashboard';
import { combine, parseSummary } from '../usage-import';
import { activityView } from '../usage-activity-view';

const today = '2026-03-09';
const a: UsageFact = { day: today, runtime: 'codex', turns: 1, counted: 5, sessionId: 'native', agentId: 'a', actionId: 'act', projectId: 'p', model: 'v1', total: 100 };
const b: UsageFact = { day: today, runtime: 'claude', turns: 0, counted: 2, worker: true, sessionId: 'native', model: 'v1', total: 25 };
function report(...facts: UsageFact[]): UsageAnalytics {
  const report = { schemaVersion: 1, checkedAt: today + 'T12:00:00', days: 90, names: {} as UsageAnalytics['report']['names'], rows: byDay(facts) };
  return { ...aggregateHistory(report), facts, today, projects: { p: 'Project' }, zone: 'America/New_York' };
}
describe('Usage dashboard selection', () => {
  it('connects Gemini totals to their source and names missing conversations', () => {
    const data = report({ ...a, runtime: 'antigravity' });
    data.antigravityHistory = { status: 'partial', missing: 2, skipped: 0 };
    const html = renderToStaticMarkup(createElement(Tracker, {
      data, direct: data, cards: [], now: 0, range: 30, onRange: () => {}, details: null, refresh: () => {}, refreshing: false,
    }));
    expect(html).toContain('Gemini totals include tokens that Antigravity records');
    expect(html).toContain('Gemini conversations left out because the app couldn’t read a transcript: 2.');
    expect(html).toContain('Gemini history from Antigravity');
  });

  it('shows the last successful poll time without changing the report or chart markup', () => {
    const data = report(a), original = data.report.checkedAt;
    const render = (lastCheck: number) => renderToStaticMarkup(createElement(Tracker, {
      data, direct: data, lastCheck, cards: [], now: 0, range: 30, onRange: () => {}, details: null, refresh: () => {}, refreshing: false,
    }));
    const start = Date.parse('2026-03-09T14:15:00Z');
    const outputs = [0, 1, 2].map(i => {
      const at = start + i * 60000;
      const text = new Date(at).toLocaleString(undefined, { timeZone: data.zone });
      const html = render(at);
      expect(html).toContain(text);
      return html.replace(text, '');
    });
    expect(new Set(outputs).size).toBe(1);
    expect(data.report.checkedAt).toBe(original);
  });

  it('explains first use, an empty filter result and a period with no activity separately', () => {
    const empty = (selection: Selection, allData = report()) => renderToStaticMarkup(createElement(UsageDashboard, {
      allData, data: scopedReport(allData, selection), selection, days: ['2026-03-08'], rows: [], select: () => {}, choose: () => {},
    }));
    expect(empty(allUsage)).toContain('Usage appears here after your first conversation with an AI tool.');
    expect(empty(allUsage)).not.toContain('Try clearing a filter');
    expect(empty(allUsage, report(a))).toContain('Try a different date range');
    for (const pick of [{ project: '' }, { provider: 'Codex' }, { model: ['v1'] }, { agent: 'a' }, { session: 'native' }]) {
      expect(empty({ ...allUsage, ...pick })).toContain('Try clearing a filter');
    }
  });

  it('keeps providers distinct and exposes siblings after filtering', () => {
    const r = report(a, b);
    const selected = { ...allUsage, provider: nameOf(a) };
    expect(optionsFor(r, [today], selected, 'provider')).toHaveLength(2);
    expect(optionsFor(r, [today], selected, 'model')).toHaveLength(1);
    expect(scopedReport(r, { model: [valueOf(a, 'model')] }).facts).toEqual([a]);
    expect(scopedReport(r, { model: [valueOf(a, 'model'), valueOf(b, 'model')] }).facts).toEqual([a, b]);
    expect(scopedReport(r, { model: [], project: '' }).facts).toEqual([b]);
    expect(scopedReport(r, { model: [], project: 'p', session: valueOf(b, 'session') }).facts).toEqual([]);
    expect(dailyRows([a, b])[0]?.totals.total).toBe(125);
  });
  it('joins a session cost once and excludes unrelated money and unknown costs', () => {
    const r = report(a, b);
    r.costs = [{ runtime: 'codex', actionId: 'act', sessionId: 'managed', day: today, reportedCostUsd: 3 },
      { runtime: 'claude', actionId: 'other', day: today, reportedCostUsd: 7 }];
    const s = scopedReport(r, { project: 'p', agent: 'a', session: valueOf(a, 'session'), model: [valueOf(a, 'model')] });
    expect(reportedCost(s.facts, s.costs, [today])).toBe(3);
    expect(reportedCost(s.facts, s.costs, ['2026-03-08'])).toBeUndefined();
    expect(reportedCost([{ ...b, reportedCostUsd: 0 }], [], [today])).toBe(0);
  });
  it('keeps multi-billion totals exact and never adds a reasoning subset or a second session', () => {
    const data = report({ ...a, input: 18374459, cacheRead: 2635548102, cacheWrite: 0, output: 4828262,
      total: 2658750823, reasoning: 692264, turns: 22, counted: 100 });
    const r = scopedReport(data, { model: [valueOf(a, 'model')] });
    expect(dailyRows(r.facts)[0]?.totals.total).toBe(2658750823);
    expect(cacheRatio(r.facts)).toBeCloseTo(.99307649, 8);
    expect(activityCounts(r.facts)).toMatchObject({ sessions: 1, prompts: 22, responses: 100 });
  });
  it('uses inclusive local days over the spring clock change, clipping to retention', () => {
    const selected = periodDays(today, ['2026-03-07', '2026-03-08']);
    expect(selected).toEqual(['2026-03-07', '2026-03-08']);
    expect(within(a, selected)).toBe(false);
    expect(periodDays(today, ['2020-01-01', '2028-01-01'])).toHaveLength(90);
    expect(periodDays(today, 'month')).toHaveLength(9);
    expect(periodDays(today, 'today')).toEqual([today]);
  });
  it('splits prompts, response records, known sessions and managed turns', () => {
    expect(activityCounts([a, b, { ...b, origin: 'summary' }, { runtime: 'grok', day: today, turns: 3, counted: 1 }]))
      .toEqual({ sessions: 2, workers: 1, prompts: 1, responses: 7, managed: 3, measured: 1 });
    expect(activityCounts([{ ...a, origin: 'external' }]).prompts).toBeUndefined();
  });
});

const raw = { source: 'codex', model: 'v1', hour_start: '2026-03-09T09:00:00Z', input_tokens: 20, cache_creation_input_tokens: 4,
  cached_input_tokens: 5, output_tokens: 6, reasoning_output_tokens: 2, total_tokens: 35 };
const read = (...rows: object[]) => parseSummary(rows.map(r => JSON.stringify(r)).join('\n'), 'America/New_York');
describe('optional aggregate-only history', () => {
  it('projects only usage, takes the last revision, and includes separate reasoning once', () => {
    const parsed = read(raw, { ...raw, hour_start: '2026-03-09T05:00:00-04:00', total_tokens: 37, title: 'SECRET', session: 'SECRET' });
    expect(parsed.replaced).toBe(1);
    expect(parsed.facts[0]).toMatchObject({ total: 37, output: 8, reasoning: 2, turns: 0, counted: 0, day: today, hour: 5 });
    expect(JSON.stringify(parsed)).not.toContain('SECRET');
    expect(read(raw).facts[0]?.output).toBe(6);
  });
  it('ignores unsupported tools, malformed counters, paths, timestamps and bad totals', () => {
    const bad = read(...[{ source: 'future' }, { model: 'C:/secret' }, { total_tokens: 8 }, { hour_start: '2026-02-30T04:00:00Z' },
      { input_tokens: -2 }, { output_tokens: 0.5 }, { hour_start: '2026-01-01' }, { reasoning_output_tokens: 8 }].map(delta => ({ ...raw, ...delta })));
    expect(bad).toMatchObject({ facts: [], ignored: 8 });
    expect(parseSummary('invalid\n{}\n', 'UTC').ignored).toBe(2);
  });
  it('a provider day is either native or imported, with no provider calls or mutation', () => {
    const source = report(a);
    const extra = read({ ...raw, model: 'different' }, { ...raw, source: 'antigravity' }, { ...raw, source: 'opencode', hour_start: '2025-01-01T00:00:00Z' });
    const union = combine(source, extra);
    expect(union).toMatchObject({ added: 1, excluded: 2 });
    expect(totals(union.data.facts).total).toBe(135);
    expect(activityView(union.data.report, 7, Date.parse(today + 'T12:00:00')).rows.find(r => r.runtime === 'antigravity')?.total).toBe('35');
    expect(source.facts).toEqual([a]);
    expect(combine(source, undefined).data).toBe(source);
    expect(combine(report(a, { ...b, runtime: 'antigravity' }), extra).added).toBe(0);
  });
  it('reserves indexing days and ambiguous local days, preserving the repeated autumn hour', () => {
    const source = report({ runtime: 'local', day: today, turns: 1, counted: 0 });
    source.report.sources = { codex: { kind: 'sessions', reading: { files: 1, bytes: 1 } } } as UsageAnalytics['report']['sources'];
    expect(combine(source, read(raw, { ...raw, source: 'hermes' })).added).toBe(0);
    const folds = read(...['-04:00', '-05:00'].map(offset => ({ ...raw, hour_start: '2025-11-02T01:00:00' + offset })));
    expect(folds.facts.map(f => f.hour)).toEqual([1, 1]);
  });
});
