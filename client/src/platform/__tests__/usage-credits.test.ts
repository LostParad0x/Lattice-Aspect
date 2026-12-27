import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import type { ConnectedAgentUsage, CrewUsageWindow } from '@shared/platform';
import type { UsageHistoryReport } from '@shared/usage-pace';
import { CrewUsageView } from '../CrewUsage';
import { homeUsageFigures, runUsageLines } from '../usage-pace-view';
import { usageCard } from '../usage-page-view';
import { usageRow, usageSummary } from '../usage-view';
import { HOUR, KEPLER_RESET, MIN, NOW, iso } from './fixtures';

// the owner, 2026-12-23: every place that shows usage says when credits have taken over from the week, and stops by itself.
const report = { staleAfterMs: 6 * HOUR };
const week = (used: number, over: Partial<CrewUsageWindow> = {}): CrewUsageWindow => ({ kind: 'weekly', label: 'weekly window (primary)', usedPercent: used, remainingPercent: 100 - used, resetsAt: KEPLER_RESET, resetSinceReading: false, observedAt: iso(NOW - 4 * MIN), ...(used >= 100 ? { overage: true } : {}), ...over });
const codex = (w: CrewUsageWindow, over: Partial<ConnectedAgentUsage> = {}): ConnectedAgentUsage => ({ id: 'codex', name: 'Codex', state: 'observed', source: 'test', observedAt: iso(NOW - 4 * MIN), weekly: w, windows: [w], credits: { name: 'credits', balance: 48210.75 }, notes: [], ...over });
const out = codex(week(100));

describe('credits in every usage view', () => {
  it('the side bar says credits are paying, how many are left, and keeps the week and its reset under it', () => {
    const r = usageRow(out, report, NOW);
    expect(r).toMatchObject({ figure: 'Using credits', tone: 'warm', detail: '48,210 credits left · read 4m ago', models: [{ name: 'Weekly', figure: '0% left', left: 0, tone: 'hot', reset: 'resets Sat 31 Oct' }] });
    expect(r.left).toBeUndefined();
    expect(r.sentence).toBe('Codex: using credits · 48,210 credits left · Weekly 0% left, resets Sat 31 Oct');
    expect(r.title).toContain('The weekly limit is used up, so credits are paying.');
  });

  it('with room in the week it reads as before, and the credits wait in the tooltip', () => {
    const r = usageRow(codex(week(60)), report, NOW);
    expect(r).toMatchObject({ figure: '40% left', left: 40 });
    expect(r.paying).toBeUndefined();
    expect(r.title).toContain('48,210 credits left, used once a limit runs out');
  });

  it('goes back once the week has reset, without a new reading', () => {
    const after = Date.parse(KEPLER_RESET) + MIN;
    expect(usageRow(out, report, after)).toMatchObject({ figure: 'unknown', detail: expect.stringContaining('reset since the last reading') });
    expect(usageCard(out, report, undefined, undefined, after).state).toBe('reset');
  });

  it('the Usage card leads with the credits', () => {
    expect(usageCard(out, report, undefined, undefined, NOW)).toMatchObject({ state: 'credits', headline: '48,210', unit: 'credits left', tone: 'warm', sub: expect.stringMatching(/^Using credits · weekly limit used up · resets /), windows: [{ name: 'Weekly', figure: '0% left' }] });
    const claude = codex(week(100), { id: 'claude', name: 'Claude', credits: { name: 'extra usage', spent: 12.4, limit: 50, currency: 'USD' } });
    expect(usageCard(claude, report, undefined, undefined, NOW)).toMatchObject({ headline: '$12.40', unit: 'of $50.00 extra usage spent' });
    // no amount given: the words stand in the figure's place
    expect(usageCard({ ...claude, credits: { name: 'extra usage' } }, report, undefined, undefined, NOW)).toMatchObject({ headline: 'Using extra usage', unit: '' });
  });

  it('Home, the status bar and System say it too', () => {
    expect(homeUsageFigures({ checkedAt: iso(NOW), ...report, agents: [out] }, undefined, NOW)).toMatchObject([{ value: '48.2K', label: 'Codex credits left', note: 'using credits · weekly limit resets Sat 31 Oct', high: true }]);
    const crew = { checkedAt: iso(NOW), ...report, crew: [{ ...out, platform: 'Codex' }] };
    const s = usageSummary(crew, NOW);
    expect(s.known).toMatchObject([{ text: 'Codex using credits', reset: 'weekly limit resets Sat 31 Oct', tone: 'warm' }]);
    expect(s.lines[0]).toContain('using credits, 48,210 credits left');
    expect(renderToStaticMarkup(createElement(CrewUsageView, { data: crew, now: NOW }))).toContain('The weekly limit is used up: 48,210 credits left.');
  });

  it('a team run that would spend credits says so before it starts', () => {
    const latest = { at: iso(NOW - 4 * MIN), usedPercent: 100, resetsAt: KEPLER_RESET, source: 'test' };
    const provider = (id: string, paying?: object) => ({ provider: id, name: id, state: 'observed', windows: [{ key: 'weekly window', kind: 'weekly', label: 'weekly window', latest, pace: { state: 'not-enough', readings: 1 }, paceText: '' }], ...(paying ? { paying } : {}) });
    const h = { schemaVersion: 1, checkedAt: iso(NOW), keepDays: 30, staleAfterMs: 6 * HOUR, providers: [provider('codex', out.credits), provider('claude')] } as unknown as UsageHistoryReport;
    const [a, b] = runUsageLines(['codex', 'claude'], h, NOW);
    expect(a).toMatchObject({ text: expect.stringContaining('using credits, 48,210 credits left'), warn: 'Note: this run spends credits. Starting is still up to you.' });
    expect(b!.text).toContain('0% left of the weekly window');
  });
});
