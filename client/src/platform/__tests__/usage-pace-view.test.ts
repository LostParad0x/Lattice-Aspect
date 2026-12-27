import { describe, expect, it } from 'vitest';
import type { ConnectedUsageReport } from '@shared/platform';
import { paceOf, paceSentence, windowKey, type UsageHistoryReport, type UsageProviderHistory, type UsageReading, type UsageSwitchOn, type UsageWindowHistory } from '@shared/usage-pace';
import { runtimeWithCallsign } from '@shared/identity';
import { homeUsageFigures, paceLine, rowProvider, runUsageLines, switchOnFor, switchOnText } from '../usage-pace-view';

/**
 * Usage pace in words (upgrade plan 3.5): the Team Run dialog's lines, the pace line under a figure and the line saying
 * how to switch a reading on. Fixture readings only.
 */

const NOW = Date.parse('2026-11-10T12:00:00.000Z');
const H = 3600_000;
const at = (hoursAgo: number) => new Date(NOW - hoursAgo * H).toISOString();
const RESET = new Date(NOW + 72 * H).toISOString();
const r = (hoursAgo: number, used: number, resetsAt = RESET): UsageReading => ({ at: at(hoursAgo), usedPercent: used, resetsAt, source: 'fixture' });

function win(readings: UsageReading[], label = 'weekly window', kind: UsageWindowHistory['kind'] = 'weekly'): UsageWindowHistory {
  const pace = paceOf(readings, NOW);
  return { key: windowKey(label), kind, label, ...(readings.length ? { latest: readings[readings.length - 1] } : {}), pace, paceText: paceSentence(pace, NOW, kind) };
}
const provider = (id: 'claude' | 'codex', windows: UsageWindowHistory[], extra: Partial<UsageProviderHistory> = {}): UsageProviderHistory => ({ provider: id, name: id === 'claude' ? 'Claude' : 'Codex', state: windows.length ? 'observed' : 'unavailable', windows, ...extra });
const report = (...providers: UsageProviderHistory[]): UsageHistoryReport => ({ schemaVersion: 1, checkedAt: new Date(NOW).toISOString(), keepDays: 60, staleAfterMs: 6 * H, providers });

const CODEX_ON: UsageSwitchOn = { source: 'Codex account read', text: 'Switch on Codex’s account read: set "providers": { "codexAccountUsage": true } in C:/data/config.json and restart Lattice Aspect.', configKey: 'providers.codexAccountUsage', file: 'C:/data/config.json' };
const CLAUDE_ON: UsageSwitchOn = { source: 'Claude Code status line', text: 'Switch on Claude Code’s status-line reading: add this to your Claude Code settings (~/.claude/settings.json).', paste: '{"statusLine":{"type":"command","command":"node \\"C:/app/scripts/claude-statusline.mjs\\" \\"C:/data/usage/claude-statusline.json\\""}}', file: '~/.claude/settings.json' };

describe('the Team Run dialog: one line per provider the team would use', () => {
  const claude = runtimeWithCallsign('claude');

  it('under 80%: the figure, its age and the estimate, no warning', () => {
    const h = report(provider('claude', [win([r(6, 51), r(3, 57), r(0.2, 63)]), win([r(1, 20, new Date(NOW + 3 * H).toISOString()), r(0.2, 40, new Date(NOW + 3 * H).toISOString())], '5-hour window', 'five-hour')]));
    const [line] = runUsageLines(['claude'], h, NOW);
    expect(line).toMatchObject({ provider: 'claude', name: claude, text: `${claude}: 37% left of the weekly window (63% used), read 12 min ago · 5-hour window 60% left` });
    expect(line!.pace).toMatch(/^Estimate from 3 readings, newest 12 min ago: /);
    expect(line!.warn).toBeUndefined();
  });

  it('at or over 80%: a plain note that never blocks the start or says the run will fit', () => {
    const [line] = runUsageLines(['claude'], report(provider('claude', [win([r(6, 70), r(3, 78), r(0, 85)])])), NOW);
    expect(line!.warn).toBe('Note: the weekly window has 15% left, 20% or under. Starting is still up to you.');
    expect(`${line!.text} ${line!.pace} ${line!.warn}`).not.toMatch(/\bwill\b/i);
  });

  it('a stale reading: says how old and that the figure may be out of date, with no estimate', () => {
    const [line] = runUsageLines(['claude'], report(provider('claude', [win([r(12, 30), r(10, 35), r(7, 40)])])), NOW);
    expect(line!.text).toBe(`${claude}: 60% left of the weekly window (40% used), read 7 h ago`);
    expect(line!.pace).toBe('No estimate: the newest reading is 7 h old');
    expect(line!.warn).toBe('Note: the newest reading is 7 h old, so the figure may be out of date. Starting is still up to you.');
  });

  it('a provider with no reading says how to switch one on; local and non-reporting runtimes say what they are; each once', () => {
    const lines = runUsageLines(['codex', 'local', 'grok', 'codex'], report(provider('codex', [], { switchOn: CODEX_ON })), NOW);
    expect(lines.map((l) => l.provider)).toEqual(['codex', 'local', 'grok']);
    expect(lines[0]).toMatchObject({ text: `${runtimeWithCallsign('codex')}: no usage reading yet`, switchOn: CODEX_ON });
    expect(lines[1]!.text).toBe(`${runtimeWithCallsign('local')}: local · no quota`);
    expect(lines[2]!.text).toBe(`${runtimeWithCallsign('grok')}: reports no usage to this PC`);
    expect(runUsageLines(['claude'], undefined, NOW)[0]!.text).toBe(`${claude}: usage not read yet`);
  });

  it('a window that reset since its newest reading: current use unknown, no 80% note', () => {
    const [line] = runUsageLines(['claude'], report(provider('claude', [win([r(9, 80, at(1)), r(5, 85, at(1)), r(2, 90, at(1))])])), NOW);
    expect(line!.text).toBe(`${claude}: the weekly window reset since the newest reading (2 h ago), current use unknown`);
    expect(line!.warn).toBeUndefined();
  });
});

describe('the pace line and the switch-on line', () => {
  const h = report(provider('claude', [win([r(6, 10), r(4, 11), r(2, 12), r(0, 13)])]), provider('codex', [], { switchOn: CODEX_ON }));

  it('the rows of the runtime and of the crew both find their provider', () => {
    expect([rowProvider('claude'), rowProvider('orion'), rowProvider('codex'), rowProvider('kepler'), rowProvider('cursor')]).toEqual(['claude', 'claude', 'codex', 'codex', undefined]);
    expect(paceLine(h, 'orion', 'weekly window', NOW)).toBe('Estimate from 4 readings, newest just now: on track to finish the week with about 50% left');
    expect(paceLine(h, 'codex', 'weekly window (secondary)', NOW)).toBeUndefined();
    expect(paceLine(h, 'cursor', undefined, NOW)).toBeUndefined();
    // the navigation says nothing until there is an estimate (2026-12-23), while the Team Run dialog still says why
    const few = report(provider('claude', [win([r(0, 13)])]));
    expect(paceLine(few, 'claude', 'weekly window', NOW)).toBeUndefined();
    expect(runUsageLines(['claude'], few, NOW)[0]!.pace).toBe('No estimate yet: it needs a few more readings');
  });

  it('how to switch on: the sentence with the exact paste for Claude and the exact key for Codex', () => {
    expect(switchOnFor(h, 'kepler')).toBe(CODEX_ON);
    expect(switchOnText(CODEX_ON)).toBe(`${CODEX_ON.text} Key: providers.codexAccountUsage`);
    expect(switchOnText(CLAUDE_ON)).toBe(`${CLAUDE_ON.text} Paste: ${CLAUDE_ON.paste}`);
    expect(CLAUDE_ON.paste).toContain('scripts/claude-statusline.mjs');
  });

  it("Home's figures: the pace under a figure, a stale figure kept stale, and the switch-on note", () => {
    const connected: ConnectedUsageReport = {
      checkedAt: new Date(NOW).toISOString(), staleAfterMs: 6 * H,
      agents: [
        { id: 'claude', name: 'Claude', state: 'observed', source: 'Claude Code status line', observedAt: at(0), windows: [], notes: [], weekly: { kind: 'weekly', label: 'weekly window', usedPercent: 13, remainingPercent: 87, resetsAt: RESET, resetSinceReading: false, observedAt: at(0) } },
        { id: 'codex', name: 'Codex', state: 'unknown', source: 'Codex rollouts and daemon notifications', windows: [], notes: ['No Codex rate-limit report has been recorded in recent rollouts.'] },
        { id: 'cursor', name: 'Cursor', state: 'unknown', source: 'x', windows: [], notes: [] },
      ],
    };
    const figs = homeUsageFigures(connected, h, NOW);
    expect(figs.map((f) => f.id)).toEqual(['claude', 'codex']);
    expect(figs[0]).toMatchObject({ value: '87%', label: 'Claude weekly left', note: 'estimate · on track to finish the week with about 50% left', stale: false, high: false });
    expect(figs[0]!.title).toContain('Estimate from 4 readings');
    expect(figs[1]).toMatchObject({ value: '–', note: 'reading off · how to switch on in Weekly usage' });
    expect(figs[1]!.title).toContain('Key: providers.codexAccountUsage');
    const stale = { ...connected, agents: [{ ...connected.agents[0]!, state: 'stale' as const, observedAt: at(39), weekly: { ...connected.agents[0]!.weekly!, observedAt: at(39) } }] };
    expect(homeUsageFigures(stale, report(provider('claude', [win([r(41, 5), r(40, 9), r(39, 13)])])), NOW)[0]).toMatchObject({ stale: true, note: 'stale · read 39h ago' });
  });

  it('a window standing in for a weekly one is named on Home, never called weekly, and paced only from its own readings (2026-11-10)', () => {
    const month = { kind: 'other' as const, label: '30-day window (secondary)', usedPercent: 30, remainingPercent: 70, windowMinutes: 43200, resetsAt: new Date(NOW + 20 * 24 * H).toISOString(), resetSinceReading: false, observedAt: at(1) };
    const connected: ConnectedUsageReport = { checkedAt: at(0), staleAfterMs: 6 * H, agents: [{ id: 'codex', name: 'Codex', state: 'observed', source: 'Codex rollout telemetry', observedAt: at(1), windows: [month], notes: [] }] };
    // the history holds an old weekly window too: its estimate must not be shown as the 30-day window's
    const h = report(provider('codex', [win([r(30, 10), r(20, 20), r(10, 30)]), win([r(1, 30)], '30-day window', 'other')]));
    const [fig] = homeUsageFigures(connected, h, NOW);
    expect(fig).toMatchObject({ id: 'codex', value: '70%', label: 'Codex 30-day window left' });
    expect(`${fig!.label} ${fig!.note} ${fig!.title}`).not.toMatch(/weekly/i);
    // a window of unknown length (Codex's unmeasured one) is no stand-in: no figure, and the usual label
    const unmeasured = { ...connected, agents: [{ ...connected.agents[0]!, windows: [{ kind: 'other' as const, label: 'window (primary)', usedPercent: 30, remainingPercent: 70, resetSinceReading: false, observedAt: at(1) }] }] };
    expect(homeUsageFigures(unmeasured, h, NOW)[0]).toMatchObject({ value: '–', label: 'Codex weekly left' });
  });
});
