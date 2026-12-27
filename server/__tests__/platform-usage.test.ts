import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import type { DetectedAgent } from '../../shared/agent-detect.js';
import type { UsageReport, UsageWindow } from '../../shared/orchestration.js';
import { CREW, NO_USAGE_SOURCE, allowanceWindow } from '../../shared/platform.js';
import { claudeUsage, claudeWindow, codexWindows } from '../orchestration/usage.js';
import { agentPlaces } from '../platform/routes.js';
import { connectedUsage, crewUsage, crewWindow, installUsage } from '../platform/usage.js';
import { call, testApp, tmpDir } from './helpers.js';

/**
 * Usage by crew member (the owner, 2026-10-24): weekly use left and each weekly reset, only as the providers report them.
 * Everything here is synthetic; the route test reads the disposable app's own outbox.
 */

const NOW = Date.parse('2026-10-24T23:50:00.000Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();
const epoch = (iso: string) => Date.parse(iso) / 1000;

describe('Claude keeps each limit type it reports', () => {
  it('a weekly report survives a later 5-hour one, each with its own time', () => {
    const weekly = { observedAt: ago(90), info: { status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.62, resetsAt: epoch('2026-10-28T17:00:00.000Z') } };
    const fiveHour = { observedAt: ago(5), info: { status: 'allowed', rateLimitType: 'five_hour', resetsAt: epoch('2026-10-25T02:00:00.000Z') } };
    const u = claudeUsage(fiveHour, new Map(), NOW, { seven_day: weekly, five_hour: fiveHour });
    expect(u.state).toBe('observed');
    expect(u.observedAt).toBe(ago(5));
    expect(u.windows).toEqual([
      { name: '5-hour window', kind: 'five-hour', status: 'allowed', resetsAt: '2026-10-25T02:00:00.000Z', observedAt: ago(5) },
      { name: 'weekly window', kind: 'weekly', status: 'allowed_warning', usedPercent: 62, resetsAt: '2026-10-28T17:00:00.000Z', observedAt: ago(90) },
    ]);
    expect(u.notes.join(' ')).not.toMatch(/has not reported its weekly window/);
  });

  it('names per-model weekly windows and says when no weekly window was seen', () => {
    const opus = { observedAt: ago(10), info: { status: 'allowed', rateLimitType: 'seven_day_opus', utilization: 0.3 } };
    const u = claudeUsage(undefined, new Map(), NOW, { seven_day_opus: opus });
    expect(u.windows).toEqual([{ name: 'weekly window (Opus)', kind: 'weekly', status: 'allowed', usedPercent: 30, observedAt: ago(10) }]);
    expect(u.notes.join(' ')).toMatch(/has not reported its weekly window/);
    // the Fable limit under the name the live sign-in reading gives it, so both readings keep one line of history, and
    // listed straight after the general weekly window
    const fable = { observedAt: ago(8), info: { status: 'allowed', rateLimitType: 'seven_day_overage_included', utilization: 0.35 } };
    const all = { observedAt: ago(8), info: { status: 'allowed_warning', rateLimitType: 'seven_day', utilization: 0.95 } };
    expect(claudeUsage(undefined, new Map(), NOW, { seven_day_opus: opus, seven_day_overage_included: fable, seven_day: all }).windows.map((w) => w.name)).toEqual(['weekly window', 'weekly window (Fable)', 'weekly window (Opus)']);
  });

  it('an untyped reading gives way to a newer typed one, and a newer transcript quota wins its type', () => {
    const untyped = { observedAt: ago(60), info: { status: 'allowed' } };
    const typed = { observedAt: ago(30), info: { status: 'allowed', rateLimitType: 'five_hour' } };
    expect(claudeUsage(untyped, new Map(), NOW, { five_hour: typed }).windows.map((w) => w.name)).toEqual(['5-hour window']);
    const quota = new Map([['k', { meta: { quota: { at: ago(1), status: 'rejected', rateLimitType: 'five_hour', resetsAt: epoch('2026-10-25T01:00:00.000Z') } } } as any]]);
    const u = claudeUsage(typed, quota, NOW, { five_hour: typed });
    expect(u.windows).toMatchObject([{ name: '5-hour window', status: 'rejected', observedAt: ago(1) }]);
    expect(u.source).toMatch(/quotaLimits/);
  });
});

describe("Claude's real rate_limit_event carries its figures in unifiedWindows", () => {
  // Word for word what real managed turns reported (data/orchestration/state.json on the owner’s install, 2026-10-28 and 2026-10-31):
  // all 73 reports in his history have this shape, none has a top-level utilization.
  const overage = { overageStatus: 'rejected', overageDisabledReason: 'org_level_disabled', isUsingOverage: false };
  const WEEKLY = { status: 'allowed', resetsAt: 1793678400, rateLimitType: 'seven_day', ...overage, unifiedWindows: { seven_day: { utilization: 0.43, resetsAt: 1793678400 } } };
  const FIVE_HOUR = { status: 'allowed', resetsAt: 1793176800, rateLimitType: 'five_hour', ...overage, unifiedWindows: { five_hour: { utilization: 0.16, resetsAt: 1793176800 }, seven_day: { utilization: 0.17, resetsAt: 1793678400 } } };
  const found: DetectedAgent = { id: 'claude-code', name: 'Claude Code', tier: 'native', installed: true, evidence: 'stand-in' };
  const row = (u: UsageReport['providers'][number]) => connectedUsage({ checkedAt: new Date(NOW).toISOString(), providers: [u] }, [found], false, NOW).agents[0]!;

  it('the weekly event gives the Pinned row its figure', () => {
    const reading = { observedAt: ago(5), info: WEEKLY };
    const u = claudeUsage(reading, new Map(), NOW, { seven_day: reading });
    expect(u.windows).toEqual([{ name: 'weekly window', kind: 'weekly', status: 'allowed', usedPercent: 43, resetsAt: '2026-11-03T04:00:00.000Z', observedAt: ago(5) }]);
    expect(row(u).weekly).toMatchObject({ usedPercent: 43, remainingPercent: 57, resetsAt: '2026-11-03T04:00:00.000Z', status: 'allowed' });
  });

  it("a 5-hour event carries the weekly figure too, without lending it the 5-hour window's status", () => {
    const u = claudeUsage({ observedAt: ago(5), info: FIVE_HOUR }, new Map(), NOW);
    expect(u.windows).toEqual([
      { name: '5-hour window', kind: 'five-hour', status: 'allowed', usedPercent: 16, resetsAt: '2026-10-28T08:40:00.000Z', observedAt: ago(5) },
      { name: 'weekly window', kind: 'weekly', usedPercent: 17, resetsAt: '2026-11-03T04:00:00.000Z', observedAt: ago(5) },
    ]);
    expect(u.notes.join(' ')).not.toMatch(/has not reported its weekly window/);
    expect(claudeUsage({ observedAt: ago(5), info: { ...WEEKLY, isUsingOverage: true, unifiedWindows: { five_hour: FIVE_HOUR.unifiedWindows.five_hour, ...WEEKLY.unifiedWindows } } }, new Map(), NOW).notes).toContain('Claude reported using overage.');
  });

  it('what the outbox saved on the real install: the newest figure for each window wins', () => {
    const older = { observedAt: ago(90), info: FIVE_HOUR };
    const newer = { observedAt: ago(5), info: WEEKLY };
    const windows = claudeUsage(newer, new Map(), NOW, { five_hour: older, seven_day: newer }).windows;
    expect(windows.map((w) => [w.name, w.usedPercent, w.observedAt])).toEqual([['5-hour window', 16, ago(90)], ['weekly window', 43, ago(5)]]);
    // and the other way round: a 5-hour event newer than the last weekly one has the fresher weekly figure
    const later = claudeUsage({ observedAt: ago(1), info: { ...FIVE_HOUR, unifiedWindows: { ...FIVE_HOUR.unifiedWindows, seven_day: { utilization: 0.5, resetsAt: 1793678400 } } } }, new Map(), NOW, { seven_day: newer }).windows;
    expect(later.find((w) => w.kind === 'weekly')).toMatchObject({ usedPercent: 50, observedAt: ago(1) });
  });

  it('a window past its cap reads as over 100%, not as a sliver: the CLI documents values above 1 on this scale', () => {
    const over = { ...WEEKLY, unifiedWindows: { seven_day: { utilization: 1.02, resetsAt: 1793678400 } } };
    const u = claudeUsage({ observedAt: ago(5), info: over }, new Map(), NOW);
    expect(u.windows[0]).toMatchObject({ usedPercent: 102 });
    expect(row(u).weekly).toMatchObject({ remainingPercent: 0 });
  });

  it('nothing is made up from a broken entry, and the event\'s own reset still stands', () => {
    const broken = { status: 'allowed', resetsAt: 1793678400, rateLimitType: 'seven_day', unifiedWindows: { seven_day: { utilization: 'lots' }, five_hour: null, 'Not A Window': { utilization: 0.5, resetsAt: 1793678400 } } };
    expect(claudeUsage({ observedAt: ago(5), info: broken }, new Map(), NOW).windows).toEqual([{ name: 'weekly window', kind: 'weekly', status: 'allowed', resetsAt: '2026-11-03T04:00:00.000Z', observedAt: ago(5) }]);
  });

  it('a reading saved by the removed /usage ask still loads: it gives no figure, and the next event replaces it, through the outbox to the route', async () => {
    const { ctx, app } = testApp();
    ctx.config.remoteAgents = true;
    const orion = async () => { const { status, json } = await call(app, 'GET', '/api/platform/usage'); expect(status).toBe(200); return json.crew.find((m: any) => m.callsign === 'orion'); };
    const reset = Math.floor(Date.now() / 1000) + 2 * 86400;
    ctx.providers.onUsage?.('claude', { rateLimitType: 'seven_day', reportedBy: 'usage', usedPercent: 44, resetsAt: reset }, new Date(Date.now() - 3000).toISOString());
    const before = await orion();
    expect(before.weekly).toMatchObject({ kind: 'weekly', resetSinceReading: false });
    expect(before.weekly.usedPercent).toBeUndefined();
    ctx.providers.onUsage?.('claude', { ...WEEKLY, resetsAt: reset, unifiedWindows: { seven_day: { utilization: 0.43, resetsAt: reset } } }, new Date().toISOString());
    expect(await orion()).toMatchObject({ state: 'observed', weekly: { usedPercent: 43, remainingPercent: 57, status: 'allowed', resetSinceReading: false } });
  });
});

describe('usage by crew member', () => {
  const report = (providers: UsageReport['providers']): Pick<UsageReport, 'checkedAt' | 'providers'> => ({ checkedAt: new Date(NOW).toISOString(), providers });
  const codex = (rl: unknown, at = ago(18)): UsageReport['providers'][number] => ({ provider: 'codex', state: 'observed', source: 'Codex rollout telemetry', observedAt: at, scope: 'the Codex account', ...codexWindows(rl) });

  it('Kepler shows what Codex reports as left of its weekly window, and when it resets', () => {
    const r = crewUsage(report([codex({ primary: { used_percent: 8, window_minutes: 10080, resets_at: epoch('2026-10-31T10:04:59.000Z') }, plan_type: 'prolite' }), { provider: 'claude', state: 'unavailable', source: 'Claude Code turn output and transcripts', scope: 'x', windows: [], notes: ['none'] }]), NOW);
    expect(r.crew.map((m) => m.callsign)).toEqual(CREW.map((m) => m.callsign));
    const kepler = r.crew.find((m) => m.callsign === 'kepler')!;
    expect(kepler).toMatchObject({ state: 'observed', observedAt: ago(18), weekly: { kind: 'weekly', usedPercent: 8, remainingPercent: 92, resetsAt: '2026-10-31T10:04:59.000Z', resetSinceReading: false } });
    expect(kepler.notes).toContain('Plan reported by Codex: prolite.');
    expect(r.crew.find((m) => m.callsign === 'orion')).toMatchObject({ state: 'unknown', windows: [] });
  });

  it('members without a provider-reported source are unknown, with the reason, never zero', () => {
    const r = crewUsage(report([]), NOW);
    for (const callsign of ['aura', 'nova', 'odyssey'] as const) {
      const m = r.crew.find((x) => x.callsign === callsign)!;
      expect(m.state).toBe('unknown');
      expect(m.weekly).toBeUndefined();
      expect(m.windows).toEqual([]);
      expect(m.notes[0]).toMatch(/reports no usage|cannot|no usage|that reading is off/i);
    }
    // Nova (Grok Bot) shares the Grok CLI's allowance, read through the Grok CLI's sign-in: with that reading off it says
    // so and where to turn it on (2026-11-12)
    expect(r.crew.find((x) => x.callsign === 'nova')!.notes[0]).toMatch(/Grok CLI and Grok Bot share one allowance.*that reading is off\. It can be turned on in Settings\.$/);
  });

  it('a passed reset is shown as such: no remaining number from before it', () => {
    const w = crewWindow({ name: 'weekly window (primary)', usedPercent: 97, windowMinutes: 10080, resetsAt: ago(3) }, ago(400), NOW);
    // its reported length is carried (2026-11-10: only a known length over a week may stand in for a weekly window)
    expect(w).toEqual({ kind: 'weekly', label: 'weekly window (primary)', usedPercent: 97, resetsAt: ago(3), resetSinceReading: true, observedAt: ago(400), windowMinutes: 10080 });
    expect(crewWindow({ name: 'weekly window', usedPercent: 140 }, undefined, NOW)).toMatchObject({ usedPercent: 140, remainingPercent: 0 });
  });

  it('a 5-hour reading alone is not shown as a weekly one', () => {
    const r = crewUsage(report([{ provider: 'claude', state: 'stale', source: "Claude Code's rate_limit_event", observedAt: ago(3000), scope: 'the Claude account', windows: [{ name: '5-hour window', kind: 'five-hour', status: 'allowed', resetsAt: ago(2860) }], notes: [] }]), NOW);
    const orion = r.crew.find((m) => m.callsign === 'orion')!;
    expect(orion.state).toBe('stale');
    expect(orion.weekly).toBeUndefined();
    expect(orion.windows).toMatchObject([{ kind: 'five-hour', resetSinceReading: true }]);
    expect(orion.notes[0]).toMatch(/has not reported a weekly window/);
  });
});

describe('usage by connected agent (2026-10-31, the Pinned section)', () => {
  const report = (providers: UsageReport['providers']): Pick<UsageReport, 'checkedAt' | 'providers'> => ({ checkedAt: new Date(NOW).toISOString(), providers });
  const found = (id: string, name: string, tier: DetectedAgent['tier'] = 'native', mcp?: DetectedAgent['mcp']): DetectedAgent => ({ id, name, tier, installed: true, evidence: 'stand-in', ...(mcp ? { mcp } : {}) });
  const codex: UsageReport['providers'][number] = { provider: 'codex', state: 'observed', source: 'Codex rollout telemetry', observedAt: ago(4), scope: 'the Codex account', ...codexWindows({ primary: { used_percent: 24, window_minutes: 10080, resets_at: epoch('2026-10-31T10:04:59.000Z') } }) };

  it('nothing connected is an empty list, with no one\'s names in it', () => {
    const r = connectedUsage(report([codex]), [{ ...found('codex', 'Codex'), installed: false }, found('windsurf', 'Windsurf', 'mcp', { format: 'mcpServers-serverUrl', configured: false })], false, NOW);
    expect(r.agents).toEqual([]);
    expect(JSON.stringify(r)).not.toMatch(/Aura|Orion|Nova|Polaris|Kepler|Odyssey/);
  });

  it('a row per connected runtime: the provider\'s figure where it reports one, the reason where it does not', () => {
    const r = connectedUsage(report([codex, claudeUsage(undefined, new Map(), NOW)]), [found('claude-code', 'Claude Code'), found('claude-desktop', 'Claude desktop app', 'observed'), found('codex', 'Codex'), found('antigravity', 'Antigravity CLI (Gemini)'), found('cursor', 'Cursor', 'observed'), found('gemini-cli', 'Gemini CLI', 'mcp', { format: 'mcpServers-httpUrl', configured: true })], false, NOW);
    expect(r.agents.map((a) => [a.id, a.name])).toEqual([['claude', 'Claude'], ['codex', 'Codex'], ['antigravity', 'Antigravity'], ['gemini-cli', 'Gemini CLI']]);
    const by = (id: string) => r.agents.find((a) => a.id === id)!;
    expect(by('codex')).toMatchObject({ state: 'observed', observedAt: ago(4), weekly: { usedPercent: 24, remainingPercent: 76, resetsAt: '2026-10-31T10:04:59.000Z' } });
    for (const id of ['claude', 'antigravity', 'gemini-cli']) {
      expect(by(id)).toMatchObject({ state: 'unknown', windows: [] });
      expect(by(id).weekly).toBeUndefined();
      expect(by(id).notes[0]).toBeTruthy();
    }
    expect(by('antigravity').notes[0]).toMatch(/interactive \/usage panel/);
  });

  it('the one Grok row carries its reader\'s few words for why it has no figure, and a tool with nothing to read is told apart from it (2026-11-12)', () => {
    const grok: UsageReport['providers'][number] = { provider: 'grok', state: 'unavailable', source: "Grok CLI's own sign-in on this PC, asked live of cli-chat-proxy.grok.com", scope: 'x', windows: [], notes: ['Grok CLI has no sign-in on this PC. Sign in with Grok CLI itself.'], brief: 'not signed in to Grok CLI' };
    const r = connectedUsage(report([grok]), [found('grok-cli', 'Grok CLI'), found('cursor', 'Cursor', 'observed')], false, NOW);
    const by = (id: string) => r.agents.find((a) => a.id === id)!;
    expect(by('grok')).toMatchObject({ name: 'Grok', state: 'unknown', brief: 'not signed in to Grok CLI', notes: [grok.notes[0]], windows: [] });
    expect(by('grok').source).not.toBe(NO_USAGE_SOURCE);
    expect(by('cursor')).toBeUndefined();
    // a tool with nothing to read at all (ChatGPT) keeps no words of its own: the list says it reports no usage
    const aura = connectedUsage(report([]), [], true, NOW).agents.find((a) => a.name === 'ChatGPT (Aura)')!;
    expect(aura).toMatchObject({ state: 'unknown', source: NO_USAGE_SOURCE });
    expect(aura.brief).toBeUndefined();
  });

  it('the owner\'s remote agents appear only with "remoteAgents" on', () => {
    const on = connectedUsage(report([]), [], true, NOW);
    // Grok Bot (Nova) is the one Grok row, since it shares the Grok CLI's allowance (2026-11-12)
    expect(on.agents.map((a) => a.name)).toEqual(['ChatGPT (Aura)', 'Grok']);
    expect(on.agents.every((a) => a.state === 'unknown' && !a.weekly)).toBe(true);
    expect(connectedUsage(report([]), [], false, NOW).agents).toEqual([]);
  });

  it('GET /api/platform/usage/connected reads the stand-in machine and starts nothing', async () => {
    const { ctx, app } = testApp();
    const root = tmpDir('aos-connected-usage-');
    fs.mkdirSync(path.join(root, '.codex'));
    agentPlaces.set(ctx, { home: root, localAppData: path.join(root, 'l'), appData: path.join(root, 'a'), env: { PATH: '' }, platform: 'win32', registryFile: path.join(root, 'clients.json'), gatewayPort: 1 });
    const { status, json } = await call(app, 'GET', '/api/platform/usage/connected');
    expect(status).toBe(200);
    expect(json.agents.map((a: any) => a.id)).toEqual(['codex']);
    expect(json.staleAfterMs).toBeGreaterThan(0);
  });
});

describe('a window standing in for a weekly one a provider does not report (2026-11-10, a second review)', () => {
  const found = (id: string, name: string): DetectedAgent => ({ id, name, tier: 'native', installed: true, evidence: 'stand-in' });

  it('none of the short or unmeasured windows the readers give for Claude and Codex; only a known length over a week', () => {
    const seen = ago(4);
    // as the readers make them: Claude's untyped "current window", its "extra usage" and the status line's "spend limit";
    // Codex's window whose length was not reported (in Codex's layout, normally its 5-hour one), and a typed 5-hour one
    const short = [
      claudeWindow({ status: 'allowed', utilization: 0.3 }),
      claudeWindow({ rateLimitType: 'overage', utilization: 0.2 }),
      claudeWindow({ rateLimitType: 'spend_limit', utilization: 0.5 }),
      ...codexWindows({ primary: { used_percent: 30 } }).windows,
      ...codexWindows({ primary: { used_percent: 30, window_minutes: 300 } }).windows,
    ].map((w) => crewWindow(w, seen, NOW));
    expect(short.map((w) => [w.label, w.kind, w.windowMinutes])).toEqual([['current window', 'other', undefined], ['extra usage', 'other', undefined], ['spend limit', 'other', undefined], ['window (primary)', 'other', undefined], ['5-hour window (primary)', 'five-hour', 300]]);
    expect(allowanceWindow(short)).toBeUndefined();
    // a 30-day window with its length reported stands in
    const month = crewWindow(codexWindows({ secondary: { used_percent: 30, window_minutes: 43200 } }).windows[0]!, seen, NOW);
    expect(month).toMatchObject({ label: '30-day window (secondary)', kind: 'other', windowMinutes: 43200, remainingPercent: 70 });
    expect(allowanceWindow([...short, month])).toBe(month);
    // Cursor's total usage stands in whatever length was reported: it is the plan's whole cycle by its meaning (2026-11-19,
    // Cursor read "no weekly figure" beside its 99%); any other window of a week or of no length still does not
    const weekLong = { ...month, label: 'cycle', windowMinutes: 10080 }, cursorTotal = { ...month, label: 'total usage', windowMinutes: undefined };
    expect(allowanceWindow([...short, weekLong])).toBeUndefined();
    expect(allowanceWindow([...short, cursorTotal])).toBe(cursorTotal);
    expect(allowanceWindow([...short, { ...cursorTotal, windowMinutes: 10080 }])).toMatchObject({ label: 'total usage' });
    expect(allowanceWindow([...short, { ...month, label: 'auto usage', windowMinutes: undefined }])).toBeUndefined();
    // the row's note names it, and with none says no weekly window was reported
    const row = (windows: UsageWindow[]) => connectedUsage({ checkedAt: ago(0), providers: [{ provider: 'codex', state: 'observed', source: 'Codex rollout telemetry', observedAt: seen, scope: 'x', windows, notes: [] }] }, [found('codex', 'Codex')], false, NOW).agents[0]!;
    expect(row(codexWindows({ primary: { used_percent: 30 } }).windows).notes[0]).toBe('Codex has not reported a weekly window to this PC.');
    expect(row(codexWindows({ secondary: { used_percent: 30, window_minutes: 43200 } }).windows).notes[0]).toBe('Codex reports its 30-day window to this PC, not a weekly window.');
  });
});

describe('GET /api/platform/usage', () => {
  it('serves the crew with what the outbox kept, weekly and 5-hour apart', async () => {
    const { ctx, app } = testApp();
    ctx.config.remoteAgents = true;
    const reset = Math.floor(Date.now() / 1000) + 3 * 86400;
    ctx.providers.onUsage?.('claude', { status: 'allowed', rateLimitType: 'seven_day', utilization: 0.4, resetsAt: reset }, new Date(Date.now() - 60_000).toISOString());
    ctx.providers.onUsage?.('claude', { status: 'allowed', rateLimitType: 'five_hour', utilization: 0.1, resetsAt: reset - 86400 }, new Date().toISOString());
    const { status, json } = await call(app, 'GET', '/api/platform/usage');
    expect(status).toBe(200);
    expect(json.crew).toHaveLength(6);
    const orion = json.crew.find((m: any) => m.callsign === 'orion');
    expect(orion).toMatchObject({ state: 'observed', weekly: { kind: 'weekly', usedPercent: 40, remainingPercent: 60, resetSinceReading: false } });
    expect(orion.windows.map((w: any) => w.kind)).toEqual(['weekly', 'five-hour']);
    // the outbox's own report keeps its shape for the MCP gateway: Claude's windows are listed there too
    const legacy = await call(app, 'GET', '/api/orchestration/usage');
    expect(legacy.json.providers.find((p: any) => p.provider === 'claude').windows.map((w: any) => w.name)).toEqual(['5-hour window', 'weekly window']);
  });
});

describe('usage on an install without "remoteAgents" (2026-10-31)', () => {
  const CALLSIGN = /aura|orion|nova|polaris|kepler|odyssey/i;
  const report = (providers: UsageReport['providers']): Pick<UsageReport, 'checkedAt' | 'providers'> => ({ checkedAt: new Date(NOW).toISOString(), providers });
  const codex: UsageReport['providers'][number] = { provider: 'codex', state: 'observed', source: 'Codex rollout telemetry', observedAt: ago(4), scope: 'the Codex account', ...codexWindows({ primary: { used_percent: 24, window_minutes: 10080, resets_at: epoch('2026-10-31T10:04:59.000Z') } }) };
  const found = (id: string, name: string): DetectedAgent => ({ id, name, tier: 'native', installed: true, evidence: 'stand-in' });

  it('lists what is connected under the runtimes\' own names, with no callsign anywhere in it', () => {
    const r = installUsage(report([codex]), () => [found('codex', 'Codex'), found('cursor', 'Cursor')], false, NOW);
    expect(r.crew.map((m) => [m.id, m.name, m.platform])).toEqual([['codex', 'Codex', 'Codex']]);
    expect(r.crew[0]).toMatchObject({ state: 'observed', weekly: { remainingPercent: 76 } });
    expect(r.crew[0]).not.toHaveProperty('callsign');
    expect(JSON.stringify(r)).not.toMatch(CALLSIGN);
  });

  it('nothing connected is an empty list', () => {
    expect(installUsage(report([codex]), () => [], false, NOW).crew).toEqual([]);
  });

  it('with "remoteAgents" on it is the whole crew, whatever is connected, and detection is not asked', () => {
    const r = installUsage(report([codex]), () => { throw new Error('detection was asked'); }, true, NOW);
    expect(r.crew.map((m) => m.callsign)).toEqual(CREW.map((m) => m.callsign));
    expect(r.crew.find((m) => m.callsign === 'kepler')).toMatchObject({ id: 'kepler', name: 'Kepler', platform: 'Codex', weekly: { remainingPercent: 76 } });
  });

  it('GET /api/platform/usage follows the install\'s config', async () => {
    const { ctx, app } = testApp();
    const root = tmpDir('aos-install-usage-');
    fs.mkdirSync(path.join(root, '.codex'));
    agentPlaces.set(ctx, { home: root, localAppData: path.join(root, 'l'), appData: path.join(root, 'a'), env: { PATH: '' }, platform: 'win32', registryFile: path.join(root, 'clients.json'), gatewayPort: 1 });
    const shared = await call(app, 'GET', '/api/platform/usage');
    expect(shared.status).toBe(200);
    expect(shared.json.crew.map((m: any) => m.id)).toEqual(['codex']);
    expect(JSON.stringify(shared.json)).not.toMatch(CALLSIGN);
    ctx.config.remoteAgents = true;
    const owner = await call(app, 'GET', '/api/platform/usage');
    expect(owner.json.crew.map((m: any) => m.name)).toEqual(CREW.map((m) => m.name));
  });
});
