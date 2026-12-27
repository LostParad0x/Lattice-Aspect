import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { BILLING_PERIOD_WINDOW, type ConnectedAgentUsage, type CrewUsageReport, type CrewUsageWindow } from '@shared/platform';
import { CrewUsageView } from '../CrewUsage';
import type { LocalServerState, LocalUsageState, WithLocal } from '@shared/local-runtimes';
import { agoText, leftText, localStamp, memberView, meterTone, NOT_REPORTED, orderCrew, remainingOf, resetPassed, resetText, RESET_UNKNOWN, serverCommands, serverLine, shortReset, unknownReason, untilText, usageRow, usageSummary, windowLabel, windowSentence, windowView } from '../usage-view';
import { CLAUDE_NOTE, CLAUDE_NO_WEEKLY, DAY, HOUR, KEPLER_RESET, MIN, NOW, iso, liveReport, local } from './fixtures';

const weekly = (over: Partial<CrewUsageWindow> = {}): CrewUsageWindow => ({ kind: 'weekly', label: 'weekly window', resetSinceReading: false, ...over });
const opts = { staleAfterMs: 30 * MIN };

describe('a row in the Pinned section (2026-10-31)', () => {
  const report = { staleAfterMs: 6 * HOUR };
  const agent = (over: Partial<ConnectedAgentUsage> = {}): ConnectedAgentUsage => ({ id: 'codex', name: 'Codex', state: 'observed', source: 'Codex rollout', observedAt: iso(NOW - 4 * MIN), windows: [], notes: [], ...over });
  const withWeekly = (w: Partial<CrewUsageWindow>, over: Partial<ConnectedAgentUsage> = {}) => { const window = weekly({ observedAt: iso(NOW - 4 * MIN), ...w }); return agent({ weekly: window, windows: [window], ...over }); };

  it('keeps Claude and Codex weekly headings even on a partial response with only named limits', () => {
    const first = weekly({ label: 'weekly window (Opus)', remainingPercent: 76, usedPercent: 24 });
    const second = weekly({ label: 'weekly window (Sonnet)', remainingPercent: 41, usedPercent: 59 });
    for (const id of ['claude', 'codex']) {
      expect(usageRow(agent({ id, weekly: first, windows: [first, second] }), report, NOW)).toMatchObject({ figure: '76% left', models: [{ figure: '41% left' }] });
    }
  });

  it('keeps the weekly heading when there is a general limit or the other family has only an unrelated extra', () => {
    const first = weekly({ label: 'weekly window (Gemini)', remainingPercent: 76 });
    const second = weekly({ label: 'weekly window (Claude)', remainingPercent: 41 });
    const general = weekly({ kind: 'five-hour', label: '5-hour window', remainingPercent: 12 });
    for (const windows of [[first, second, general], [first, { ...second, kind: 'other' as const }]]) {
      expect(usageRow(agent({ id: 'antigravity', weekly: first, windows }), report, NOW).figure).toBe('76% left');
    }
  });

  it('shows what is left, a meter, the reset and how old the reading is', () => {
    const r = usageRow(withWeekly({ usedPercent: 24, remainingPercent: 76, resetsAt: KEPLER_RESET }), report, NOW);
    expect(r).toMatchObject({ name: 'Codex', figure: '76% left', left: 76, tone: '', stale: false, detail: 'resets Sat 31 Oct · read 4m ago' });
    expect(r.title).toContain('Source: Codex rollout');
  });

  it('0% left is a real figure with a meter and the hot tone; a missing figure is neither', () => {
    expect(usageRow(withWeekly({ usedPercent: 100, remainingPercent: 0, resetsAt: KEPLER_RESET }), report, NOW)).toMatchObject({ figure: '0% left', left: 0, tone: 'hot' });
    const none = usageRow(withWeekly({ status: 'allowed', resetsAt: KEPLER_RESET }), report, NOW);
    expect(none).toMatchObject({ figure: 'allowed', left: undefined, tone: '', detail: 'use not reported · resets Sat 31 Oct · read 4m ago' });
    expect(none.figure).not.toMatch(/\d/);
  });

  it('no weekly window reads "not reported", with no meter, the reason in its tooltip and the time last seen', () => {
    const five = { kind: 'five-hour' as const, label: '5-hour window', status: 'allowed', resetsAt: iso(NOW - 2 * HOUR), resetSinceReading: true, observedAt: iso(NOW - 3 * DAY) };
    const r = usageRow(agent({ id: 'claude', name: 'Claude', state: 'stale', observedAt: iso(NOW - 3 * DAY), windows: [five], notes: ['Claude has not reported its weekly window.'] }), report, NOW);
    expect(r).toMatchObject({ figure: NOT_REPORTED, left: undefined, detail: 'no weekly figure · last report 3d ago' });
    expect(r.title).toContain('Claude has not reported its weekly window.');
    const never = usageRow(agent({ id: 'antigravity', name: 'Antigravity', state: 'unknown', observedAt: undefined, notes: ['Only its own panel.'] }), report, NOW);
    expect(never).toMatchObject({ figure: NOT_REPORTED, left: undefined, detail: undefined });
  });

  it('an old reading keeps its figure, marked stale; a passed reset shows no figure at all', () => {
    const old = iso(NOW - 8 * HOUR);
    expect(usageRow(withWeekly({ usedPercent: 24, remainingPercent: 76, resetsAt: KEPLER_RESET, observedAt: old }, { observedAt: old }), report, NOW)).toMatchObject({ figure: '76% left', stale: true, detail: 'resets Sat 31 Oct · stale, read 8h ago' });
    const passed = usageRow(withWeekly({ usedPercent: 97, resetsAt: iso(NOW - HOUR), resetSinceReading: true, observedAt: old }, { observedAt: old }), report, NOW);
    expect(passed).toMatchObject({ figure: 'unknown', left: undefined, tone: '', detail: 'reset since the last reading, 8h ago' });
  });

  it('a per-model window standing in for the general one says so; Codex\'s slot names do not', () => {
    expect(usageRow(withWeekly({ label: 'weekly window (Opus)', usedPercent: 30, remainingPercent: 70, resetsAt: KEPLER_RESET }), report, NOW).detail).toBe('Opus only · resets Sat 31 Oct · read 4m ago');
    expect(usageRow(withWeekly({ label: 'weekly window (primary)', usedPercent: 30, remainingPercent: 70, resetsAt: KEPLER_RESET }), report, NOW).detail).toBe('resets Sat 31 Oct · read 4m ago');
  });

  it('no weekly window, but the Grok CLI\'s billing period: its figure, the period named beside it, never as weekly (2026-11-10)', () => {
    const period: CrewUsageWindow = { kind: 'other', label: BILLING_PERIOD_WINDOW, usedPercent: 42, remainingPercent: 58, resetsAt: KEPLER_RESET, resetSinceReading: false, observedAt: iso(NOW - 4 * MIN) };
    const r = usageRow(agent({ id: 'grok-cli', name: 'Grok CLI', windows: [period], notes: ['Grok CLI reports its billing period to this PC, not a weekly window.'] }), report, NOW);
    expect(r).toMatchObject({ figure: '58% left', left: 58, period: 'billing period', detail: 'resets Sat 31 Oct · read 4m ago' });
    expect(r.sentence).toBe('Grok CLI: Billing period, 58% left · resets Sat 31 Oct, 06:04 · in 6 days');
    expect(r.sentence).not.toMatch(/weekly/i);
    // after its reset: no figure, and the period still named
    const passed = usageRow(agent({ id: 'grok-cli', name: 'Grok CLI', windows: [{ ...period, resetsAt: iso(NOW - HOUR), resetSinceReading: true }] }), report, NOW);
    expect(passed).toMatchObject({ figure: 'unknown', left: undefined, period: 'billing period', detail: 'reset since the last reading, 4m ago' });
    // a window with no figure never stands in
    expect(usageRow(agent({ windows: [{ kind: 'other', label: BILLING_PERIOD_WINDOW, status: 'allowed', resetSinceReading: false }] }), report, NOW).figure).toBe(NOT_REPORTED);
  });

  it('no other window stands in unless its reported length is over a week: none of Claude\'s or Codex\'s short or unmeasured ones (2026-11-10, a second review)', () => {
    const seen = iso(NOW - 4 * MIN), other = (label: string, more: Partial<CrewUsageWindow> = {}): CrewUsageWindow => ({ kind: 'other', label, usedPercent: 30, remainingPercent: 70, resetSinceReading: false, observedAt: seen, ...more });
    // as the service gives them (server/__tests__/platform-usage.test.ts builds each from the readers themselves): Claude's
    // untyped "current window", its "extra usage" and the status line's "spend limit", none with a length; Codex's window
    // whose length was not reported (in Codex's layout, normally its 5-hour one), and a typed 5-hour one
    const short = [other('current window'), other('extra usage'), other('spend limit'), other('window (primary)'), { ...other('5-hour window (primary)', { windowMinutes: 300 }), kind: 'five-hour' as const }];
    for (const w of short) {
      const r = usageRow(agent({ windows: [w] }), report, NOW);
      // none is the row's own figure. A typed 5-hour one is shown as a pool under the runtime's name (2026-11-12), never
      // in the figure's place, where it would read as the allowance
      expect(r.figure, w.label).toBe(w.kind === 'five-hour' ? '' : NOT_REPORTED);
      expect(r.left, w.label).toBeUndefined();
      expect(r.period, w.label).toBeUndefined();
      expect(r.models?.map((m) => `${m.name} ${m.figure}`), w.label).toEqual(w.kind === 'five-hour' ? ['5-hour 70% left'] : undefined);
    }
    // a 30-day window, its length reported: it stands in, named as such, and is never called weekly
    const month = other('30-day window (secondary)', { windowMinutes: 43200, resetsAt: KEPLER_RESET });
    const r = usageRow(agent({ windows: [...short, month] }), report, NOW);
    expect(r).toMatchObject({ figure: '70% left', left: 70, period: '30-day window', detail: 'resets Sat 31 Oct · read 4m ago' });
    expect(r.sentence).not.toMatch(/weekly/i);
    // a week or shorter, though measured, does not
    expect(usageRow(agent({ windows: [other('7-day window', { windowMinutes: 10080 })] }), report, NOW).figure).toBe(NOT_REPORTED);
    // the status bar says the same as the navigation: the figure under its window's name, not "unknown"
    const crew: CrewUsageReport = { checkedAt: seen, staleAfterMs: 6 * HOUR, crew: [{ id: 'codex', name: 'Codex', platform: 'Codex', state: 'observed', source: 'x', observedAt: seen, windows: [month], notes: [] }] };
    expect(usageSummary(crew, NOW)).toMatchObject({ known: [{ text: 'Codex 70% left · 30-day window' }], unknown: [] });
    expect(usageSummary(crew, NOW).lines[0]).toBe('Codex: 30-day window, 70% left · resets Sat 31 Oct, 06:04 · in 6 days');
    expect(usageSummary({ ...crew, crew: [{ ...crew.crew[0]!, windows: short }] }, NOW)).toMatchObject({ known: [], unknown: ['Codex'] });
  });

  it('turns stale on the page without a new report', () => {
    const r = usageRow(withWeekly({ usedPercent: 24, remainingPercent: 76, resetsAt: KEPLER_RESET }), report, NOW + 7 * HOUR);
    expect(r.stale).toBe(true);
    expect(r.detail).toContain('stale, read 7h ago');
  });
});

describe('what is left of a window (2026-10-24)', () => {
  it('reads the reported use, rounded down so what is left is never overstated', () => {
    expect(leftText(remainingOf(weekly({ usedPercent: 8, remainingPercent: 92 }), NOW))).toBe('92% left');
    expect(leftText(remainingOf(weekly({ usedPercent: 8 }), NOW))).toBe('92% left');
    expect(leftText(remainingOf(weekly({ usedPercent: 8.4 }), NOW))).toBe('91% left');
    expect(leftText(remainingOf(weekly({ usedPercent: 99.6 }), NOW))).toBe('<1% left');
    expect(leftText(remainingOf(weekly({ usedPercent: 100 }), NOW))).toBe('0% left');
    expect(leftText(remainingOf(weekly({ usedPercent: 130 }), NOW))).toBe('0% left');
    expect(leftText(remainingOf(weekly({ remainingPercent: 140 }), NOW))).toBe('100% left');
  });

  it('a window with no reported use is unknown, or the provider’s own word, never a full or empty meter', () => {
    const none = windowView(weekly({ resetsAt: KEPLER_RESET }), NOW, opts);
    expect(none.left).toBeUndefined();
    expect(none.leftText).toBe('unknown');
    expect(none.note).toBe('use not reported');
    expect(none.usedText).toBeUndefined();
    const word = windowView(weekly({ status: 'allowed_warning', resetsAt: KEPLER_RESET }), NOW, opts);
    expect(word.left).toBeUndefined();
    expect(word.leftText).toBe('allowed, near the limit');
    expect(word.tone).toBe('warm');
    expect(windowSentence(word)).toBe('allowed, near the limit, use not reported · resets Sat 31 Oct, 06:04 · in 6 days');
  });

  it('a window that started over since the reading has no current figure', () => {
    const flagged = windowView(weekly({ usedPercent: 97, resetsAt: iso(NOW - HOUR), resetSinceReading: true }), NOW, opts);
    expect(flagged.left).toBeUndefined();
    expect(flagged.leftText).toBe('unknown');
    expect(flagged.note).toBe(RESET_UNKNOWN);
    expect(flagged.usedText).toBeUndefined();
    expect(flagged.tone).toBe('');
    expect(windowSentence(flagged)).toBe('reset since the last reading — current use unknown');
    // the server read it before the reset; the reset time passed while the page kept showing it
    const passed = weekly({ usedPercent: 40, resetsAt: iso(NOW - 1000) });
    expect(resetPassed(passed, NOW)).toBe(true);
    expect(windowView(passed, NOW, opts).note).toBe(RESET_UNKNOWN);
    expect(resetPassed(weekly({ usedPercent: 40, resetsAt: iso(NOW + 1000) }), NOW)).toBe(false);
  });

  it('tones the meter warm from 75% used and hot from 90%', () => {
    expect(meterTone(0)).toBe('');
    expect(meterTone(74.9)).toBe('');
    expect(meterTone(75)).toBe('warm');
    expect(meterTone(89.9)).toBe('warm');
    expect(meterTone(90)).toBe('hot');
    expect(meterTone(100)).toBe('hot');
    expect(meterTone(undefined, 'rejected')).toBe('hot');
    expect(meterTone(undefined, 'allowed')).toBe('');
    expect(meterTone(undefined)).toBe('');
    expect(windowView(weekly({ remainingPercent: 8 }), NOW, opts).tone).toBe('hot');
  });
});

describe('when a window starts over', () => {
  it('says the reset in local time and how far off it is', () => {
    expect(resetText(KEPLER_RESET, NOW)).toBe('resets Sat 31 Oct, 06:04 · in 6 days');
    expect(localStamp(local(2027, 1, 2, 9, 5), local(2026, 12, 30))).toBe('Sat 2 Jan 2027, 09:05');
    expect(resetText(iso(NOW - 5 * MIN), NOW)).toBe('reset at Sat 24 Oct, 22:01');
    expect(resetText(undefined, NOW)).toBeUndefined();
    expect(resetText('not a date', NOW)).toBeUndefined();
  });

  it('counts down in days, then hours, then minutes, always rounded down', () => {
    expect(untilText(6 * DAY + 23 * HOUR)).toBe('in 6 days');
    expect(untilText(2 * DAY)).toBe('in 2 days');
    expect(untilText(DAY + 4 * HOUR + 59 * MIN)).toBe('in 1 day 4 h');
    expect(untilText(DAY + 30 * MIN)).toBe('in 1 day');
    expect(untilText(5 * HOUR + 12 * MIN + 59_000)).toBe('in 5 h 12 min');
    expect(untilText(3 * HOUR)).toBe('in 3 h');
    expect(untilText(42 * MIN + 30_000)).toBe('in 42 min');
    expect(untilText(59_000)).toBe('in under a minute');
  });

  it('the status bar’s short form never names a bare weekday that could mean today', () => {
    expect(shortReset(KEPLER_RESET, NOW)).toBe('resets Sat 31 Oct');
    expect(shortReset(iso(local(2026, 10, 24, 23, 30)), NOW)).toBe('resets today 23:30');
    expect(shortReset(iso(local(2026, 10, 25, 6, 4)), NOW)).toBe('resets tomorrow 06:04');
    expect(shortReset(iso(local(2026, 10, 27, 9, 0)), NOW)).toBe('resets Tue 27 Oct');
    expect(shortReset(iso(NOW - MIN), NOW)).toBeUndefined();
  });

  it('labels windows as the reader names them, without Codex’s slot names', () => {
    expect(windowLabel({ kind: 'weekly', label: 'weekly window (Opus)' })).toBe('Weekly window (Opus)');
    expect(windowLabel({ kind: 'weekly', label: 'weekly window (secondary)' })).toBe('Weekly window');
    expect(windowLabel({ kind: 'five-hour', label: '5-hour window (primary)' })).toBe('5-hour window');
    expect(windowLabel({ kind: 'five-hour', label: '' })).toBe('5-hour window');
    expect(agoText(iso(NOW - 4 * MIN), NOW)).toBe('4m ago');
    expect(agoText(iso(NOW - 7 * HOUR), NOW)).toBe('7h ago');
    expect(agoText(iso(NOW - 3 * DAY), NOW)).toBe('3d ago');
  });
});

describe('the crew', () => {
  it('lists members with a weekly window first, then the rest in crew order', () => {
    expect(orderCrew(liveReport().crew).map((u) => u.callsign)).toEqual(['kepler', 'aura', 'orion', 'nova', 'odyssey']);
    const both = liveReport();
    const orion = both.crew.find((u) => u.callsign === 'orion')!;
    orion.weekly = weekly({ usedPercent: 40 });
    expect(orderCrew(both.crew).map((u) => u.callsign)).toEqual(['orion', 'kepler', 'aura', 'nova', 'odyssey']);
  });

  it('shows today’s live data as the providers reported it', () => {
    const r = liveReport();
    const kepler = memberView(r.crew.find((u) => u.callsign === 'kepler')!, r, NOW);
    expect(kepler.state).toBe('observed');
    expect(kepler.stateText).toBe('observed 4m ago');
    expect(kepler.weekly?.label).toBe('Weekly window');
    expect(kepler.weekly?.leftText).toBe('92% left');
    expect(kepler.weekly?.usedText).toBe('8% used');
    expect(kepler.weekly?.resetText).toBe('resets Sat 31 Oct, 06:04 · in 6 days');
    expect(kepler.fiveHour?.leftText).toBe('69% left');
    expect(kepler.fiveHour?.resetText).toBe('resets Sun 25 Oct, 00:11 · in 2 h 5 min');
    expect(kepler.others).toEqual([]);
    expect(kepler.unknownReason).toBeUndefined();

    const orion = memberView(r.crew.find((u) => u.callsign === 'orion')!, r, NOW);
    expect(orion.state).toBe('stale');
    expect(orion.stateText).toBe('stale · read 7h ago');
    expect(orion.weekly).toBeUndefined();
    // the service's own first note says why, and is not repeated below it
    expect(orion.unknownReason).toBe(CLAUDE_NO_WEEKLY);
    expect(orion.notes).toEqual([CLAUDE_NOTE]);
    expect(orion.fiveHour?.note).toBe(RESET_UNKNOWN);
    expect(orion.fiveHour?.stale).toBe(true);

    const aura = memberView(r.crew.find((u) => u.callsign === 'aura')!, r, NOW);
    expect(aura.state).toBe('unknown');
    expect(aura.stateText).toBe('unknown');
    expect(aura.unknownReason).toMatch(/^ChatGPT reports no usage or reset times to this PC/);
    // the crew's reason is shown once, not again among the notes
    expect(aura.notes).toEqual([]);
    // Polaris (Cursor) has a reading of its own since 2026-11-12: with no weekly window its reason is the service's note
    expect(unknownReason({ callsign: 'polaris', platform: 'Cursor', notes: ['Cursor reports its total usage to this PC, not a weekly window.'] })).toBe('Cursor reports its total usage to this PC, not a weekly window.');
    expect(unknownReason({ callsign: 'orion', platform: 'Claude', notes: [] })).toBe('Claude has reported no weekly window that Lattice Aspect can read.');
  });

  it('a reading that ages past the stale limit while it is shown reads as stale', () => {
    const r = liveReport();
    const later = NOW + 6 * HOUR + MIN;
    const kepler = memberView(r.crew.find((u) => u.callsign === 'kepler')!, r, later);
    expect(kepler.state).toBe('stale');
    expect(kepler.stateText).toBe('stale · read 6h ago');
    expect(kepler.weekly?.stale).toBe(true);
    expect(kepler.weekly?.leftText).toBe('92% left');
    expect(windowSentence(kepler.weekly!)).toBe('92% left · resets Sat 31 Oct, 06:04 · in 6 days · stale, read 6h ago');
  });

  it('without a usable stale limit, keeps the server’s own state', () => {
    for (const staleAfterMs of [0, -1, Number.NaN]) {
      const r = { ...liveReport(), staleAfterMs };
      const kepler = memberView(r.crew.find((u) => u.callsign === 'kepler')!, r, NOW + DAY);
      expect(kepler.state).toBe('observed');
      expect(kepler.weekly?.stale).toBe(false);
    }
  });

  it('keeps every other window the provider reported', () => {
    const r = liveReport();
    const kepler = r.crew.find((u) => u.callsign === 'kepler')!;
    kepler.windows.push({ kind: 'weekly', label: 'weekly window (Opus)', usedPercent: 50, resetSinceReading: false }, { kind: 'other', label: 'monthly credits', status: 'allowed', resetSinceReading: false });
    const m = memberView(kepler, r, NOW);
    expect(m.weekly?.label).toBe('Weekly window');
    expect(m.others.map((w) => `${w.label}: ${w.leftText}`)).toEqual(['Weekly window (Opus): 50% left', 'Monthly credits: allowed']);
  });
});

describe('the status bar’s readout', () => {
  it('names who has a weekly figure and counts the rest as unknown', () => {
    const s = usageSummary(liveReport(), NOW);
    // the provider's name, as the navigation's usage rows write it; the callsign only in the tooltip's lines (2026-11-03)
    expect(s.known).toEqual([{ id: 'kepler', name: 'Codex', text: 'Codex 92% left', reset: 'resets Sat 31 Oct', tone: '', stale: false }]);
    expect(s.unknown).toEqual(['ChatGPT', 'Claude', 'Grok Bot', 'GPT Work']);
    expect(s.lines[0]).toBe('Codex (Kepler): 92% left · resets Sat 31 Oct, 06:04 · in 6 days');
    expect(s.lines[1]).toBe('ChatGPT (Aura): weekly usage unknown');
    expect(s.lines).toHaveLength(5);
  });

  it('a weekly window that started over counts as unknown, never as a full allowance', () => {
    const r = liveReport();
    const k = r.crew.find((u) => u.callsign === 'kepler')!;
    k.weekly = { ...k.weekly!, resetsAt: iso(NOW - MIN), resetSinceReading: true };
    const s = usageSummary(r, NOW);
    expect(s.known).toEqual([]);
    expect(s.unknown).toContain('Codex');
    expect(s.lines[0]).toBe('Codex (Kepler): reset since the last reading — current use unknown');
  });
});

describe('an install without "remoteAgents" (2026-10-31)', () => {
  const CALLSIGN = /Aura|Orion|Nova|Polaris|Kepler|Odyssey/;
  const shared = (): CrewUsageReport => {
    const { callsign: _callsign, ...codex } = liveReport().crew.find((u) => u.callsign === 'kepler')!;
    return { ...liveReport(), crew: [{ id: 'cursor', name: 'Cursor', platform: 'Cursor', state: 'unknown', source: 'No provider-reported source on this PC', windows: [], notes: ['Cursor reports nothing here.'] }, { ...codex, id: 'codex', name: 'Codex', platform: 'Codex' }] };
  };

  it('the readout and its tooltip use the runtime’s name, once', () => {
    const r = shared();
    const s = usageSummary(r, NOW);
    expect(s.known.map((k) => k.text)).toEqual(['Codex 92% left']);
    expect(s.unknown).toEqual(['Cursor']);
    expect(s.lines).toEqual(['Codex: 92% left · resets Sat 31 Oct, 06:04 · in 6 days', 'Cursor: weekly usage unknown']);
    expect(JSON.stringify(s)).not.toMatch(CALLSIGN);
  });

  it('a figure comes first, then the rest as the service listed them, each with its reason', () => {
    const r = shared();
    expect(orderCrew(r.crew).map((u) => u.id)).toEqual(['codex', 'cursor']);
    expect(memberView(r.crew[0]!, r, NOW)).toMatchObject({ id: 'cursor', unknownReason: 'Cursor reports nothing here.' });
    expect(JSON.stringify(r.crew.map((u) => memberView(u, r, NOW)))).not.toMatch(CALLSIGN);
  });

  it('nothing connected says nothing about anyone', () => {
    expect(usageSummary({ ...liveReport(), crew: [] }, NOW)).toEqual({ known: [], unknown: [], lines: [] });
  });

  it('the panel shows no callsign and no second copy of the name, and says when nothing is connected', () => {
    const html = renderToStaticMarkup(createElement(CrewUsageView, { data: shared(), now: NOW }));
    expect(html).toContain('<b>Codex</b>');
    expect(html).not.toContain('<span class="faint">Codex</span>');
    expect(html).not.toMatch(CALLSIGN);
    const empty = renderToStaticMarkup(createElement(CrewUsageView, { data: { ...liveReport(), crew: [] }, now: NOW }));
    expect(empty).toContain('No agent is connected yet.');
    expect(empty).not.toContain('pf-crew');
  });

  it('the owner’s crew shows the platform first and its callsign beside it', () => {
    const html = renderToStaticMarkup(createElement(CrewUsageView, { data: liveReport(), now: NOW }));
    for (const name of ['Aura', 'Orion', 'Nova', 'Kepler', 'Odyssey']) expect(html).toContain(`<span class="faint">${name}</span>`);
    expect(html).toContain('<b>Codex</b>');
  });
});

describe('Local servers at a glance (wave 5 P2, 2026-11-05)', () => {
  const report = { staleAfterMs: 6 * HOUR };
  const server: LocalServerState = { id: 'strata-flash-next', label: 'Strata · Flash Next', host: '127.0.0.1:8081', state: 'not-running', canStart: true, canStop: true, timeoutSec: 300, contextTokens: 262144 };
  const row = (local: LocalUsageState, over: Partial<ConnectedAgentUsage> = {}): WithLocal<ConnectedAgentUsage> => ({ id: 'local', name: 'Local · Strata · Flash Next', state: 'unknown', source: 'Strata · Flash Next at 127.0.0.1:8081', observedAt: iso(NOW), windows: [], notes: ['not running · set up for 262,144 tokens', 'local · no quota'], local, ...over });
  const member = (local: LocalUsageState, name = 'Local · Strata · Flash Next') => ({ ...row(local, { name }), platform: name }) as CrewUsageReport['crew'][number];

  it('a Local row reads "no quota · not running", never "not reported", with the window it is set up for', () => {
    const r = usageRow(row({ kind: 'server', endpoint: 'strata-flash-next', state: 'not-running', contextTokens: 262144 }), report, NOW);
    expect(r).toMatchObject({ figure: 'no quota · not running', detail: 'set up for 262,144 tokens', tone: '', stale: false });
    expect(r.left).toBeUndefined();
    expect(r.figure).not.toBe(NOT_REPORTED);
    expect(r.sentence).toBe('Local · Strata · Flash Next: no quota · not running · set up for 262,144 tokens');
    expect(r.warn).toBeUndefined();
    expect(usageRow(row({ kind: 'server', state: 'starting' }), report, NOW).figure).toBe('no quota · starting');
    expect(usageRow(row({ kind: 'server', state: 'failed' }), report, NOW).figure).toBe('no quota · start failed');
    expect(usageRow(row({ kind: 'server', endpoint: 'strata-flash-next' }), report, NOW).figure).toBe('no quota · not read yet');
  });

  it('a running server shows its model and window; one amber line when it serves less than 262,144', () => {
    const full = usageRow(row({ kind: 'server', state: 'running', model: 'qwen3.8-flash-next-iq3_xxs', context: 262144, contextTokens: 262144 }), report, NOW);
    expect(full).toMatchObject({ figure: 'no quota · running', detail: 'qwen3.8-flash-next-iq3_xxs · 262,144 tokens' });
    expect(full.warn).toBeUndefined();
    const short = usageRow(row({ kind: 'server', state: 'running', model: 'm', context: 201520, contextTokens: 262144, contextShort: true }, { name: 'Local · Qwen 27B · DFlash' }), report, NOW);
    expect(short.warn).toBe('Local · Qwen 27B · DFlash is serving a 201,520 tokens window, less than the 262,144 tokens it is set up for.');
    expect(short.title.split('\n')[1]).toBe(short.warn);
  });

  it('Hermes reads "no quota" with its model, as a local runtime', () => {
    expect(usageRow(row({ kind: 'hermes', model: 'qwen-27b' }, { id: 'local-hermes', name: 'Local · Hermes' }), report, NOW)).toMatchObject({ figure: 'no quota', detail: 'local runtime · qwen-27b' });
  });

  it('the status bar counts a Local row as neither known nor unknown, and its tooltip line says its state', () => {
    const base = liveReport();
    const s = usageSummary({ ...base, crew: [...base.crew, member({ kind: 'server', state: 'not-running' })] }, NOW);
    const before = usageSummary(base, NOW);
    expect(s.unknown).toEqual(before.unknown);
    expect(s.known).toEqual(before.known);
    expect(s.lines.at(-1)).toBe('Local · Strata · Flash Next: no quota · not running');
  });

  it('System › Usage heads a Local row "Local server", not "Weekly usage", and shows the amber line', () => {
    const base = liveReport();
    const crew = [member({ kind: 'server', state: 'running', model: 'm', context: 201520, contextTokens: 262144, contextShort: true }, 'Local · Qwen 27B · DFlash')];
    const m = memberView(crew[0]!, base, NOW);
    expect(m).toMatchObject({ localText: 'no quota · running', localDetail: 'm · 201,520 tokens' });
    expect(m.unknownReason).toBeUndefined();
    expect(m.notes).not.toContain('local · no quota');
    const html = renderToStaticMarkup(createElement(CrewUsageView, { data: { ...base, crew }, now: NOW }));
    expect(html).toContain('<b>Local server:</b> no quota · running · m · 201,520 tokens.');
    expect(html).not.toContain('Weekly usage: unknown.');
    expect(html).toContain('is serving a 201,520 tokens window, less than the 262,144 tokens it is set up for.');
  });

  it('a rail line per endpoint: state, model and window, Start while down, Stop while running, the amber line', () => {
    expect(serverLine(server)).toEqual({ word: 'not running', tone: 'quiet', detail: 'set up for 262,144 tokens', start: 'Start', stop: false, sentence: 'Strata · Flash Next: not running · set up for 262,144 tokens' });
    expect(serverLine({ ...server, canStart: false })).toMatchObject({ detail: 'set up for 262,144 tokens · no launcher configured' });
    expect(serverLine({ ...server, canStart: false }).start).toBeUndefined();
    expect(serverLine({ ...server, state: 'starting', elapsedSec: 42 })).toEqual({ word: 'starting', tone: 'progress', detail: '42 s of up to 300 s', stop: false, sentence: 'Strata · Flash Next: starting · 42 s of up to 300 s' });
    expect(serverLine({ ...server, state: 'running', model: 'qwen3.8-flash-next-iq3_xxs', context: 262144 })).toMatchObject({ word: 'running', tone: 'ok', detail: 'qwen3.8-flash-next-iq3_xxs · 262,144 tokens', stop: true });
    expect(serverLine({ ...server, state: 'running', model: 'm', context: 201520, contextShort: true })).toMatchObject({ tone: 'warn', warn: 'Strata · Flash Next is serving a 201,520 tokens window, less than the 262,144 tokens it is set up for.' });
    expect(serverLine({ ...server, state: 'running', canStop: false }).stop).toBe(false);
    expect(serverLine({ ...server, state: 'failed', detail: 'exit code 1' })).toMatchObject({ word: 'start failed', tone: 'error', detail: 'exit code 1', start: 'Try again' });
  });

  it('the palette offers Start <server> while it is down and Stop <server>… while it runs, greyed otherwise', () => {
    const qwen: LocalServerState = { ...server, id: 'qwen-27b-dflash', label: 'Qwen 27B · DFlash', state: 'running' };
    const cmds = serverCommands([server, qwen]);
    expect(cmds.map((c) => [c.label, c.hint, c.disabled])).toEqual([
      ['Start Strata · Flash Next', 'not running', false],
      ['Stop Strata · Flash Next…', 'not running', true],
      ['Start Qwen 27B · DFlash', 'running', true],
      ['Stop Qwen 27B · DFlash…', 'running', false],
    ]);
    expect(serverCommands([{ ...server, state: 'failed' }])[0]!.disabled).toBe(false);
    expect(serverCommands([{ ...server, canStart: false, canStop: false }])).toEqual([]);
  });
});
