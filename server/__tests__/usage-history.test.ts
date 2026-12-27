import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { ProviderUsage } from '../../shared/orchestration.js';
import { USAGE_HISTORY_VERSION, currentWindow, paceOf, paceSentence, type UsageReading } from '../../shared/usage-pace.js';
import { HISTORY_MAX_PER_WINDOW, UsageHistory, observeUsage, usageHistoryFile, usageSwitchOn } from '../platform/usage-history.js';
import { claudeStatusLineSetup } from '../platform/usage.js';
import { NotificationCenter } from '../notifications/center.js';
import { call, testApp, tmpDir } from './helpers.js';

/**
 * Usage history, pace and alerts (upgrade plan 3.5). Every reading here is a fixture; nothing reads a provider.
 */

const NOW = Date.parse('2026-11-10T12:00:00.000Z');
const H = 3600_000;
const at = (hoursAgo: number) => new Date(NOW - hoursAgo * H).toISOString();
const ahead = (hours: number) => new Date(NOW + hours * H).toISOString();
const RESET = ahead(72);

/** null: no reset time reported. */
const claude = (used: number, observedAt: string, resetsAt: string | null = RESET, name = 'weekly window'): ProviderUsage => ({
  provider: 'claude', state: 'observed', source: 'Claude Code status line', observedAt, scope: 'the Claude account', notes: [],
  windows: [{ name, kind: name.startsWith('5-hour') ? 'five-hour' : 'weekly', usedPercent: used, ...(resetsAt ? { resetsAt } : {}), observedAt }],
});
const reading = (hoursAgo: number, used: number, resetsAt: string | null = RESET): UsageReading => ({ at: at(hoursAgo), usedPercent: used, ...(resetsAt ? { resetsAt } : {}), source: 'fixture' });
const history = (now = NOW) => new UsageHistory(tmpDir('aos-usage-'), { now: () => now });

describe('the reading history', () => {
  it('appends each reading once, ignores providers with nothing to report, and keeps a schema version', () => {
    const dir = tmpDir('aos-usage-');
    const h = new UsageHistory(dir, { now: () => NOW });
    expect(h.record([claude(40, at(2))])).toBe(1);
    // the same reading offered again (every poll of the row offers it) is not kept twice
    expect(h.record([claude(40, at(2))])).toBe(0);
    expect(h.record([{ provider: 'codex', state: 'unavailable', source: 'x', scope: 'x', windows: [], notes: [] }])).toBe(0);
    expect(h.readings('claude', 'weekly window')).toEqual([{ at: at(2), usedPercent: 40, resetsAt: RESET, source: 'Claude Code status line' }]);
    const file = JSON.parse(fs.readFileSync(usageHistoryFile(dir), 'utf8'));
    expect(file.version).toBe(USAGE_HISTORY_VERSION);
    expect(file.windows[0]).toMatchObject({ provider: 'claude', key: 'weekly window', kind: 'weekly' });
    // a new instance reads what was kept
    expect(new UsageHistory(dir, { now: () => NOW }).readings('claude', 'weekly window')).toHaveLength(1);
  });

  it("drops Codex's slot words from the window, and starts again from a file of another version", () => {
    const dir = tmpDir('aos-usage-');
    fs.mkdirSync(path.dirname(usageHistoryFile(dir)), { recursive: true });
    fs.writeFileSync(usageHistoryFile(dir), JSON.stringify({ version: 99, windows: [{ provider: 'claude', label: 'weekly window', kind: 'weekly', readings: [reading(1, 5)] }] }));
    const h = new UsageHistory(dir, { now: () => NOW });
    expect(h.readings('claude', 'weekly window')).toEqual([]);
    h.record([{ provider: 'codex', state: 'observed', source: 'Codex rollout telemetry', observedAt: at(1), scope: 'x', notes: [], windows: [{ name: 'weekly window (secondary)', kind: 'weekly', windowMinutes: 10080, usedPercent: 12 }] }]);
    expect(h.readings('codex', 'weekly window')).toHaveLength(1);
    expect(h.report([]).providers.find((p) => p.provider === 'codex')!.windows[0]!.label).toBe('weekly window');
  });

  it('keeps one reading per ten minutes inside a window and a flat run as its first and newest reading', () => {
    const h = history();
    for (const [min, used] of [[60, 10], [57, 11], [54, 12], [51, 13]] as const) h.record([claude(used, at(min / 60))]);
    // the first stays; the readings after it inside ten minutes replace one another
    expect(h.readings('claude', 'weekly window').map((r) => r.usedPercent)).toEqual([10, 13]);
    h.record([claude(14, at(45 / 60))]);
    expect(h.readings('claude', 'weekly window').map((r) => r.usedPercent)).toEqual([10, 13, 14]);
    for (const hrs of [0.5, 0.25, 0]) h.record([claude(14, at(hrs))]);
    const rs = h.readings('claude', 'weekly window');
    expect(rs.map((r) => r.usedPercent)).toEqual([10, 13, 14, 14]);
    expect(rs[rs.length - 1]!.at).toBe(at(0));
  });

  it('puts a late reading in its place and never thins across a reset', () => {
    const h = history();
    h.record([claude(10, at(5))]);
    h.record([claude(30, at(1))]);
    h.record([claude(20, at(3))]);
    expect(h.readings('claude', 'weekly window').map((r) => r.usedPercent)).toEqual([10, 20, 30]);
    // a new window three minutes later is kept, not folded into the reading before it
    h.record([claude(1, at(0.95), ahead(240))]);
    expect(h.readings('claude', 'weekly window').map((r) => r.usedPercent)).toEqual([10, 20, 30, 1]);
  });

  it('is bounded: 60 days, and at most 3,000 readings a window', () => {
    const dir = tmpDir('aos-usage-');
    const old = [reading(61 * 24, 1, null)];
    const many = Array.from({ length: HISTORY_MAX_PER_WINDOW + 100 }, (_, i) => reading((HISTORY_MAX_PER_WINDOW + 100 - i) / 3, i % 100, null));
    fs.mkdirSync(path.dirname(usageHistoryFile(dir)), { recursive: true });
    fs.writeFileSync(usageHistoryFile(dir), JSON.stringify({ version: 1, windows: [{ provider: 'claude', label: 'weekly window', kind: 'weekly', readings: [...old, ...many] }, { provider: 'codex', label: 'weekly window', kind: 'weekly', readings: old }] }));
    const h = new UsageHistory(dir, { now: () => NOW });
    h.record([]);
    const rs = h.readings('claude', 'weekly window');
    expect(rs).toHaveLength(HISTORY_MAX_PER_WINDOW);
    expect(rs.every((r) => Date.parse(r.at) >= NOW - 60 * 24 * H)).toBe(true);
    // a window left with nothing goes
    expect(h.readings('codex', 'weekly window')).toEqual([]);
    expect(JSON.parse(fs.readFileSync(usageHistoryFile(dir), 'utf8')).windows).toHaveLength(1);
  });
});

describe('pace, as an honest estimate', () => {
  const noWill = (s: string) => expect(s).not.toMatch(/\bwill\b/i);

  it('steady use that ends under the limit: on track to finish the week with about a figure left, the unit the rows are in', () => {
    const rs = [reading(6, 10), reading(4, 11), reading(2, 12), reading(0, 13)];
    const p = paceOf(rs, NOW);
    expect(p).toMatchObject({ state: 'estimate', readings: 4, ratePerHour: 0.5, endPercent: 49 });
    const s = paceSentence(p, NOW, 'weekly');
    expect(s).toBe('Estimate from 4 readings, newest just now: on track to finish the week with about 50% left');
    noWill(s);
  });

  it('steady use that reaches the limit first: at this pace, none left by a time', () => {
    const rs = [reading(6, 48), reading(3, 54), reading(0, 60)];
    const p = paceOf(rs, NOW);
    expect(p).toMatchObject({ state: 'estimate', ratePerHour: 2, fullAt: ahead(20) });
    expect(paceSentence(p, NOW + 12 * 60_000, 'weekly')).toMatch(/^Estimate from 3 readings, newest 12 min ago: at this pace, none left by \w{3} \d{2}:\d{2}$/);
  });

  it('a burst counts over the whole window, not as the rate of its last minutes', () => {
    const rs = [reading(30, 10), reading(20, 11), reading(10, 12), reading(1, 13), reading(0.5, 25), reading(0, 40)];
    const p = paceOf(rs, NOW);
    expect(p.ratePerHour).toBe(1);
    expect(p.fullAt).toBe(ahead(60));
  });

  it('a reset mid-history: only the readings since it count', () => {
    const before = [reading(60, 60, at(40)), reading(50, 70, at(40))];
    const since = [reading(30, 2), reading(20, 6), reading(10, 10), reading(0, 14)];
    expect(currentWindow([...before, ...since])).toEqual(since);
    const p = paceOf([...before, ...since], NOW);
    expect(p).toMatchObject({ state: 'estimate', readings: 4, ratePerHour: 0.4 });
    expect(p.endPercent).toBeCloseTo(42.8, 5);
    // without reset times, a fall in the figure marks the reset
    expect(currentWindow([reading(9, 60, null), reading(8, 70, null), reading(4, 5, null), reading(2, 8, null), reading(0, 12, null)])).toHaveLength(3);
  });

  it('too few readings: says so and gives no estimate', () => {
    const p = paceOf([reading(3, 10), reading(0, 20)], NOW);
    expect(p).toMatchObject({ state: 'not-enough', readings: 2 });
    expect(p.fullAt).toBeUndefined();
    expect(paceSentence(p, NOW)).toBe('No estimate yet: it needs a few more readings');
    expect(paceOf([], NOW)).toMatchObject({ state: 'not-enough', readings: 0, reason: 'no readings yet' });
  });

  it('an old reading: no estimate from a newest reading over six hours old, nor from readings within an hour', () => {
    const p = paceOf([reading(12, 10), reading(10, 20), reading(7, 30)], NOW);
    expect(p).toMatchObject({ state: 'not-enough', readings: 3, newestAt: at(7) });
    expect(paceSentence(p, NOW)).toBe('No estimate: the newest reading is 7 h old');
    expect(paceOf([reading(0.5, 10), reading(0.25, 12), reading(0, 14)], NOW)).toMatchObject({ state: 'not-enough', reason: 'the readings span under an hour' });
  });

  it('a window that reset after its newest reading has no estimate; no rise reads as such; no reset time is said', () => {
    expect(paceOf([reading(9, 10, at(1)), reading(5, 20, at(1)), reading(2, 30, at(1))], NOW)).toMatchObject({ state: 'reset' });
    const flat = paceOf([reading(5, 30), reading(3, 30), reading(0, 30)], NOW);
    expect(paceSentence(flat, NOW, 'weekly')).toBe('Estimate from 3 readings, newest just now: no use across the readings, about 70% left at the reset');
    const unknown = paceOf([reading(4, 10, null), reading(2, 20, null), reading(0, 30, null)], NOW);
    expect(paceSentence(unknown, NOW)).toMatch(/at this pace, none left by .+ \(reset time not reported\)$/);
  });
});

describe('alerts at 80% and 95%', () => {
  const setup = () => {
    let now = NOW;
    const dir = tmpDir('aos-usage-');
    const h = new UsageHistory(dir, { now: () => now });
    const center = new NotificationCenter(dir, {}, { now: () => now });
    const offer = (p: ProviderUsage) => observeUsage(h, [p], center, now);
    return { h, center, offer, setNow: (t: number) => { now = t; }, notices: () => center.pending().items };
  };

  it('each fires once per window, and again after a reset', () => {
    const { offer, notices, setNow } = setup();
    offer(claude(70, at(1)));
    expect(notices()).toHaveLength(0);
    offer(claude(82, at(0.5)));
    offer(claude(84, at(0.1)));
    expect(notices()).toHaveLength(1);
    const first = notices()[0]!;
    expect(first).toMatchObject({ kind: 'needs', target: { kind: 'app' } });
    expect(first.title).toBe('Claude: weekly window past 80% (82% used)');
    expect(first.body).toMatch(/^18% left \(82% used\), read 30 min ago · resets \w{3} \d{2}:\d{2} · /);
    offer(claude(96, at(0)));
    expect(notices().map((n) => n.title)).toEqual(['Claude: weekly window past 80% (82% used)', 'Claude: weekly window past 95% (96% used)']);
    setNow(NOW + 10 * 60_000);
    offer(claude(97, new Date(NOW + 5 * 60_000).toISOString()));
    expect(notices()).toHaveLength(2);
    // the window resets and the new one passes 80% too (the earlier notices have left the queue: news for an hour)
    setNow(NOW + 80 * H);
    offer(claude(85, new Date(NOW + 79 * H).toISOString(), ahead(80 + 168)));
    expect(notices().map((n) => n.title)).toEqual(['Claude: weekly window past 80% (85% used)']);
  });

  it('first seen at 96%: one notice, for 95%, and none later for 80% in that window', () => {
    const { offer, notices } = setup();
    offer(claude(96, at(2), null));
    expect(notices().map((n) => n.title)).toEqual(['Claude: weekly window past 95% (96% used)']);
    expect(notices()[0]!.body).toMatch(/read 2 h ago · reset time not reported/);
    offer(claude(97, at(1), null));
    expect(notices()).toHaveLength(1);
  });

  it('with Needs you off they are let go, not saved up for later', () => {
    const { offer, notices, center } = setup();
    center.update({ needs: false });
    offer(claude(90, at(1)));
    expect(notices()).toHaveLength(0);
    center.update({ needs: true });
    offer(claude(91, at(0.5)));
    expect(notices()).toHaveLength(0);
  });

  it("the center's timer offers the readings every five minutes, so notices come with no page open", async () => {
    let now = NOW, calls = 0;
    const center = new NotificationCenter(tmpDir('aos-usage-'), { usage: () => void calls++ }, { now: () => now });
    await center.check();
    await center.check();
    expect(calls).toBe(1);
    now += 5 * 60_000;
    await center.check();
    expect(calls).toBe(2);
  });
});

describe('how to switch a reading on', () => {
  const unavailable = (provider: 'claude' | 'codex'): ProviderUsage => ({ provider, state: 'unavailable', source: 'x', scope: 'x', windows: [], notes: [] });

  it('offers the built-in Claude usage switch on an installation without requiring a separate runtime', () => {
    const opts = { appRoot: 'C:/a', dataDir: tmpDir('aos-usage-'), statusLineSeen: false, codexRouteApproved: false, releaseInstall: true };
    const hint = usageSwitchOn(opts, [unavailable('claude')]).claude;
    expect(hint?.text).toContain('Settings › Usage › Claude');
    expect(hint?.paste).toBeUndefined();
    expect(usageSwitchOn({ ...opts, signIn: { claude: true } }, [unavailable('claude')]).claude).toBeUndefined();
  });

  it("gives Claude's exact statusLine entry and the Codex setting when neither has a current reading", () => {
    const dataDir = tmpDir('aos-usage-');
    const on = usageSwitchOn({ appRoot: 'C:\\Apps\\Lattice Aspect', dataDir, statusLineSeen: false, codexAccountUsage: false, codexRouteApproved: false }, [unavailable('claude'), unavailable('codex')]);
    expect(on.claude!.paste).toBe(JSON.stringify({ statusLine: { type: 'command', command: claudeStatusLineSetup('C:\\Apps\\Lattice Aspect', dataDir).command } }));
    expect(on.claude!.paste).toContain('scripts/claude-statusline.mjs');
    expect(on.codex!.text).toContain('Settings › Usage › Codex');
    expect(JSON.stringify(on.codex)).not.toMatch(/config\.json|codexAccountUsage/);
  });

  it('says nothing for a provider with a current reading or a reading already on, and names the route when only it is missing', () => {
    const dataDir = tmpDir('aos-usage-');
    expect(usageSwitchOn({ appRoot: 'C:/a', dataDir, statusLineSeen: false, codexAccountUsage: false, codexRouteApproved: false }, [claude(10, at(0)), { ...unavailable('codex'), state: 'observed' }])).toEqual({});
    expect(usageSwitchOn({ appRoot: 'C:/a', dataDir, statusLineSeen: true, codexAccountUsage: true, codexRouteApproved: true }, [unavailable('claude'), unavailable('codex')])).toEqual({});
    // a stale reading is no current reading
    expect(usageSwitchOn({ appRoot: 'C:/a', dataDir, statusLineSeen: false, codexAccountUsage: true, codexRouteApproved: false }, [{ ...claude(10, at(40)), state: 'stale' }, unavailable('codex')])).toMatchObject({ claude: { source: 'Claude Code status line' }, codex: { configKey: 'providers.codexManagedRoute' } });
  });

  it('offers neither while that provider\'s live reading through its own sign-in is on, whatever its other readings say (2026-11-10)', () => {
    const dataDir = tmpDir('aos-usage-');
    const off = { appRoot: 'C:/a', dataDir, statusLineSeen: false, codexAccountUsage: false, codexRouteApproved: false };
    // The owner’s evening: Claude's newest reading 59 hours old with its reset passed, Codex's 33 hours old, no live ask yet
    const old: ProviderUsage[] = [{ ...claude(58, at(59), at(21)), state: 'stale' }, { ...unavailable('codex'), state: 'stale', observedAt: at(33) }];
    expect(usageSwitchOn({ ...off, signIn: { claude: true, codex: true, grok: true } }, old)).toEqual({});
    expect(Object.keys(usageSwitchOn({ ...off, signIn: { claude: true, codex: false, grok: false } }, old))).toEqual(['codex']);
    expect(Object.keys(usageSwitchOn({ ...off, signIn: { claude: false, codex: true, grok: false } }, old))).toEqual(['claude']);
    // switched off, the two other readings are offered as before
    expect(Object.keys(usageSwitchOn({ ...off, signIn: { claude: false, codex: false, grok: false } }, old))).toEqual(['claude', 'codex']);
  });
});

describe('GET /api/platform/usage/history', () => {
  it('reads the kept readings, each window with its pace, and how to switch on what is off', async () => {
    const { ctx, app } = testApp();
    const reset = Math.floor(Date.now() / 1000) + 2 * 86400;
    ctx.providers.onUsage?.('claude', { status: 'allowed', rateLimitType: 'seven_day', utilization: 0.43, resetsAt: reset }, new Date().toISOString());
    const { status, json } = await call(app, 'GET', '/api/platform/usage/history');
    expect(status).toBe(200);
    expect(json).toMatchObject({ schemaVersion: 1, keepDays: 60, staleAfterMs: 6 * H });
    expect(json.providers.map((p: any) => p.provider)).toEqual(['claude', 'codex']);
    const c = json.providers[0];
    expect(c).toMatchObject({ name: 'Claude', state: 'observed' });
    expect(c.switchOn).toBeUndefined();
    expect(c.windows[0]).toMatchObject({ key: 'weekly window', kind: 'weekly', label: 'weekly window', latest: { usedPercent: 43 }, pace: { state: 'not-enough', readings: 1 } });
    expect(c.windows[0].paceText).toBe('No estimate yet: it needs a few more readings');
    expect(c.windows[0].readings).toHaveLength(1);
    expect(json.providers[1]).toMatchObject({ provider: 'codex', state: 'unavailable', windows: [], switchOn: { text: expect.stringContaining('Settings › Usage › Codex') } });
    expect(fs.existsSync(usageHistoryFile(ctx.config.dataDir))).toBe(true);
    // days=0: the pace alone, no readings
    const brief = await call(app, 'GET', '/api/platform/usage/history?days=0');
    expect(brief.json.providers[0].windows[0].readings).toBeUndefined();
    expect(brief.json.providers[0].windows[0].latest.usedPercent).toBe(43);
  });
});
