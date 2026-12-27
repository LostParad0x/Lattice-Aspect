import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';
import { CREW } from '../../shared/platform.js';
import { CODEX_ACCOUNT_SOURCE, CODEX_ROLLOUT_SOURCE, STATUS_LINE_SOURCE, claudeStatusLineFile, claudeUsage, codexUsage, readClaudeStatusLine } from '../orchestration/usage.js';
import { accountRateLimits, CodexManagedAdapter } from '../agents/managed/codex.js';
import { CodexAccountUsage, type RateLimitReader } from '../platform/codex-account-usage.js';
import { claudeStatusLineSetup, crewUsage } from '../platform/usage.js';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { call, testApp, tmpDir } from './helpers.js';

/**
 * Usage that is current (wave 5, P4, 2026-11-05): Claude's figures from its own status line, Codex's from
 * account/rateLimits/read behind its flag, and Nebula in the crew. Everything is synthetic: the status-line input is the
 * documented example's shape (https://code.claude.com/docs/en/statusline) and Codex is the owned fixture process.
 */

const SCRIPT = path.resolve('scripts/claude-statusline.mjs');
const NOW = Date.parse('2026-11-05T12:00:00.000Z');
const ago = (min: number) => new Date(NOW - min * 60_000).toISOString();

/** The documented stdin, with the fields that must never reach the file. */
const INPUT = {
  hook_event_name: 'Status',
  session_id: 'secret-session-id',
  transcript_path: 'C:/Users/someone/.claude/projects/x/secret.jsonl',
  cwd: 'C:/private/project',
  model: { id: 'claude-opus-5-5', display_name: 'Opus' },
  workspace: { current_dir: 'C:/private/project', project_dir: 'C:/private/project' },
  cost: { total_cost_usd: 1.23, total_lines_added: 9 },
  context_window: { used_percentage: 8 },
  rate_limits: { five_hour: { used_percentage: 23.5, resets_at: 1738425600 }, seven_day: { used_percentage: 41.2, resets_at: 1738857600 } },
};

function runScript(out: string, input: string) {
  return spawnSync(process.execPath, [SCRIPT, out], { input, encoding: 'utf8', timeout: 10_000, windowsHide: true });
}

describe('scripts/claude-statusline.mjs', () => {
  it('keeps only the documented rate limits and the model, and prints a short line', () => {
    const out = path.join(tmpDir('aos-statusline-'), 'usage', 'claude-statusline.json');
    const r = runScript(out, JSON.stringify(INPUT));
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('Opus · 5h 24% · week 41%');
    const text = fs.readFileSync(out, 'utf8');
    for (const secret of ['secret-session-id', 'secret.jsonl', 'private', 'total_cost_usd', 'context_window']) expect(text).not.toContain(secret);
    const rec = JSON.parse(text);
    expect(Object.keys(rec).sort()).toEqual(['model', 'rate_limits', 'version', 'writtenAt']);
    expect(rec.model).toEqual({ id: 'claude-opus-5-5', display_name: 'Opus' });
    expect(rec.rate_limits).toEqual(INPUT.rate_limits);
    expect(fs.readdirSync(path.dirname(out))).toEqual(['claude-statusline.json']);
  });

  it('leaves the file as it was when the input has no rate limits, and never fails the status line', () => {
    const out = path.join(tmpDir('aos-statusline-'), 'claude-statusline.json');
    expect(runScript(out, JSON.stringify(INPUT)).status).toBe(0);
    const before = fs.readFileSync(out, 'utf8');
    const { rate_limits: _drop, ...noLimits } = INPUT;
    void _drop;
    const r = runScript(out, JSON.stringify(noLimits));
    expect(r.status).toBe(0);
    expect(r.stdout.trim()).toBe('Opus');
    expect(fs.readFileSync(out, 'utf8')).toBe(before);
    const broken = runScript(out, '{not json');
    expect(broken.status).toBe(0);
    expect(broken.stdout.trim()).toBe('Claude');
    expect(fs.readFileSync(out, 'utf8')).toBe(before);
  });

  it('drops a malformed window and keeps the good one', () => {
    const out = path.join(tmpDir('aos-statusline-'), 'claude-statusline.json');
    runScript(out, JSON.stringify({ ...INPUT, rate_limits: { five_hour: { used_percentage: 'lots' }, seven_day: { used_percentage: 41.2, resets_at: 1738857600 } } }));
    expect(JSON.parse(fs.readFileSync(out, 'utf8')).rate_limits).toEqual({ seven_day: { used_percentage: 41.2, resets_at: 1738857600 } });
  });
});

describe('Claude Code status line as a usage source', () => {
  const write = (dir: string, rec: unknown) => {
    const file = claudeStatusLineFile(dir);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify(rec));
    return file;
  };

  it('is the newest reading when it is newer than the turns', () => {
    const file = write(tmpDir(), { version: 1, writtenAt: ago(2), rate_limits: INPUT.rate_limits });
    const sl = readClaudeStatusLine(file, NOW)!;
    expect(sl.observedAt).toBe(ago(2));
    const older = { observedAt: ago(120), info: { status: 'allowed', rateLimitType: 'seven_day', utilization: 0.3, resetsAt: 1738857600 } };
    const u = claudeUsage(older, new Map(), NOW, { seven_day: older }, sl);
    expect(u.observedAt).toBe(ago(2));
    expect(u.source).toBe(STATUS_LINE_SOURCE);
    expect(u.scope).toMatch(/signed in to Claude Code/);
    expect(u.windows.map((w) => [w.name, w.usedPercent, w.observedAt])).toEqual([['5-hour window', 23.5, ago(2)], ['weekly window', 41.2, ago(2)]]);
    expect(u.windows[1]!.resetsAt).toBe(new Date(1738857600 * 1000).toISOString());
  });

  it('gives way to a newer turn, and each window names its own source when they differ', () => {
    const file = write(tmpDir(), { version: 1, writtenAt: ago(30), rate_limits: INPUT.rate_limits });
    const newer = { observedAt: ago(1), info: { status: 'allowed', rateLimitType: 'seven_day', utilization: 0.5, resetsAt: 1738857600 } };
    const u = claudeUsage(newer, new Map(), NOW, { seven_day: newer }, readClaudeStatusLine(file, NOW));
    const weekly = u.windows.find((w) => w.kind === 'weekly')!;
    expect(weekly).toMatchObject({ usedPercent: 50, observedAt: ago(1), source: "Claude Code's rate_limit_event, in a turn Lattice Aspect ran" });
    expect(u.windows.find((w) => w.kind === 'five-hour')).toMatchObject({ usedPercent: 23.5, source: STATUS_LINE_SOURCE });
    // the crew row carries the weekly window's own source for the status bar's tooltip
    const orion = crewUsage({ checkedAt: ago(0), providers: [u] }, NOW).crew.find((m) => m.callsign === 'orion')!;
    expect(orion.weekly?.source).toMatch(/rate_limit_event/);
  });

  it('a missing, foreign, oversized or future file is handled without a made-up figure', () => {
    const dir = tmpDir();
    expect(readClaudeStatusLine(claudeStatusLineFile(dir), NOW)).toBeUndefined();
    expect(readClaudeStatusLine(write(dir, { version: 2, writtenAt: ago(1), rate_limits: INPUT.rate_limits }), NOW)).toBeUndefined();
    expect(readClaudeStatusLine(write(tmpDir(), { version: 1, writtenAt: ago(1), rate_limits: { seven_day: { used_percentage: -4 } } }), NOW)).toBeUndefined();
    const big = claudeStatusLineFile(tmpDir());
    fs.mkdirSync(path.dirname(big), { recursive: true });
    fs.writeFileSync(big, ' '.repeat(20_000));
    expect(readClaudeStatusLine(big, NOW)).toBeUndefined();
    // a clock ahead of this PC's is taken as now, so it cannot outrank later readings for long
    expect(readClaudeStatusLine(write(tmpDir(), { version: 1, writtenAt: new Date(NOW + 3600_000).toISOString(), rate_limits: INPUT.rate_limits }), NOW)?.observedAt).toBe(new Date(NOW).toISOString());
  });

  it('the setup entry is the documented shape, with forward slashes, and says when the file was written', () => {
    const data = tmpDir();
    const s = claudeStatusLineSetup('C:\\Dev\\Lattice Aspect', data, NOW);
    expect(s.command).toBe(`node "C:/Dev/Lattice Aspect/scripts/claude-statusline.mjs" "${claudeStatusLineFile(data).replace(/\\/g, '/')}"`);
    expect(JSON.parse(s.entry)).toEqual({ statusLine: { type: 'command', command: s.command } });
    expect(s.seenAt).toBeUndefined();
    write(data, { version: 1, writtenAt: ago(3), rate_limits: INPUT.rate_limits });
    expect(claudeStatusLineSetup('C:\\Dev\\Lattice Aspect', data, NOW).seenAt).toBe(ago(3));
  });

  it('GET /api/platform/usage/claude-statusline serves the entry and edits nothing', async () => {
    const { app, config } = testApp();
    const { status, json } = await call(app, 'GET', '/api/platform/usage/claude-statusline');
    expect(status).toBe(200);
    expect(json.command).toContain('scripts/claude-statusline.mjs');
    expect(json.file).toBe(claudeStatusLineFile(config.dataDir));
    expect(fs.existsSync(json.file)).toBe(false);
  });

  it('the usage route reads the file as Claude Code status line', async () => {
    const { app, ctx } = testApp({ remoteAgents: true });
    write(ctx.config.dataDir, { version: 1, writtenAt: new Date().toISOString(), rate_limits: INPUT.rate_limits });
    const { json } = await call(app, 'GET', '/api/platform/usage');
    const orion = json.crew.find((m: any) => m.callsign === 'orion');
    expect(orion).toMatchObject({ state: 'observed', source: STATUS_LINE_SOURCE, weekly: { usedPercent: 41.2 } });
  });
});

describe('Codex account/rateLimits/read', () => {
  const RESULT = { ordinaryUsageAllowed: true, accountId: 'acct-1', rateLimits: { limitId: 'codex', primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1762400000 }, secondary: { usedPercent: 35, windowDurationMins: 10080, resetsAt: 1762900000 }, credits: { hasCredits: true }, planType: 'pro', rateLimitReachedType: null }, rateLimitUpsell: { x: 1 } };

  it('keeps the windows, the plan, the credits and the allowance flag, never the account id', () => {
    const r = accountRateLimits(RESULT)!;
    expect(r).toEqual({ rateLimits: { primary: RESULT.rateLimits.primary, secondary: RESULT.rateLimits.secondary, planType: 'pro', credits: { hasCredits: true, unlimited: false } }, ordinaryUsageAllowed: true });
    expect(JSON.stringify(r)).not.toContain('acct-1');
    expect(accountRateLimits({ rateLimits: { primary: null, secondary: null } })).toBeUndefined();
    expect(accountRateLimits({ rateLimits: { primary: { usedPercent: 'x' } } })).toBeUndefined();
    expect(accountRateLimits(null)).toBeUndefined();
  });

  it('is the newest Codex reading when it is newer than the rollouts and the daemon', () => {
    const u = codexUsage(tmpDir(), { observedAt: ago(60), info: { rateLimits: { primary: { usedPercent: 90, windowDurationMins: 10080 } } } }, NOW, { observedAt: ago(1), info: accountRateLimits(RESULT)! });
    expect(u).toMatchObject({ state: 'observed', source: CODEX_ACCOUNT_SOURCE, observedAt: ago(1) });
    expect(u.windows.map((w) => [w.kind, w.usedPercent])).toEqual([['five-hour', 12], ['weekly', 35]]);
    const older = codexUsage(tmpDir(), { observedAt: ago(1), info: { rateLimits: { primary: { usedPercent: 90, windowDurationMins: 10080 } } } }, NOW, { observedAt: ago(60), info: accountRateLimits(RESULT)! });
    expect(older.source).not.toBe(CODEX_ACCOUNT_SOURCE);
    expect(CODEX_ROLLOUT_SOURCE).toMatch(/rollout/);
  });

  const ROUTE = { account: 'chatgpt' as const, modelProvider: 'openai' as const };
  function poller(over: { enabled?: boolean; route?: typeof ROUTE | undefined; reader?: RateLimitReader; timeoutMs?: number } = {}) {
    let clock = NOW;
    const calls: string[] = [];
    const reader: RateLimitReader = over.reader ?? { rateLimits: async (cwd) => (calls.push(cwd), accountRateLimits(RESULT)) };
    const p = new CodexAccountUsage({ enabled: () => over.enabled ?? true, route: () => ('route' in over ? over.route : ROUTE), reader: () => reader, cwd: () => 'C:/data', now: () => clock, ...(over.timeoutMs ? { timeoutMs: over.timeoutMs } : {}) });
    return { p, calls, tick: (ms: number) => (clock += ms) };
  }

  it('reads nothing while the flag is off or no Codex route is approved', async () => {
    for (const over of [{ enabled: false }, { route: undefined }]) {
      const { p, calls } = poller(over);
      expect(p.poll()).toBeUndefined();
      await p.settled();
      expect(calls).toEqual([]);
      expect(p.started).toBe(0);
    }
  });

  it('starts at most one read per poll, never two at once, and at least five minutes apart', async () => {
    const { p, calls, tick } = poller();
    expect(p.poll()).toBeUndefined();
    expect(p.poll()).toBeUndefined();
    await p.settled();
    expect(calls).toEqual(['C:/data']);
    expect(p.poll()?.info).toEqual(accountRateLimits(RESULT));
    tick(4 * 60_000);
    p.poll();
    expect(p.started).toBe(1);
    tick(60_000);
    p.poll();
    await p.settled();
    expect(p.started).toBe(2);
  });

  it('drops its reading when the route goes, and a failure or a hang keeps the older one', async () => {
    let route: typeof ROUTE | undefined = ROUTE;
    let mode: 'ok' | 'fail' | 'hang' = 'ok';
    let clock = NOW;
    const p = new CodexAccountUsage({ enabled: () => true, route: () => route, cwd: () => 'C:/data', now: () => clock, timeoutMs: 50, minIntervalMs: 1, reader: () => ({ rateLimits: () => (mode === 'ok' ? Promise.resolve(accountRateLimits(RESULT)) : mode === 'fail' ? Promise.reject(new Error('refused')) : new Promise(() => undefined)) }) });
    p.poll();
    await p.settled();
    const first = p.reading();
    expect(first).toBeTruthy();
    mode = 'fail';
    clock += 10;
    p.poll();
    await p.settled();
    expect(p.reading()).toBe(first);
    expect(p.lastError).toBe('refused');
    mode = 'hang';
    clock += 10;
    p.poll();
    await p.settled();
    expect(p.lastError).toMatch(/did not answer in time/);
    expect(p.reading()).toBe(first);
    route = undefined;
    expect(p.reading()).toBeUndefined();
  });

  it('goes through the owned app-server read path: initialize and the account check, then the one read, and no thread or turn', async () => {
    const root = tmpDir('aos-codex-ratelimits-');
    const adapter = new CodexManagedAdapter({ path: process.execPath, prefixArgs: [runtimeFixture(root, 'codex')], needsShell: false }, { ...process.env, AOS_FIXTURE_ROOT: root, CODEX_HOME: root }, ROUTE);
    expect(await adapter.rateLimits(root)).toEqual({ rateLimits: { primary: { usedPercent: 12, windowDurationMins: 300, resetsAt: 1762400000 }, secondary: { usedPercent: 35, windowDurationMins: 10080, resetsAt: 1762900000 }, planType: 'pro', credits: { hasCredits: false, unlimited: false } }, ordinaryUsageAllowed: true });
    const calls = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map((line) => JSON.parse(line));
    const methods = calls.map((m) => m.method).filter(Boolean);
    expect(methods.indexOf('initialize')).toBeLessThan(methods.indexOf('account/read'));
    expect(methods.indexOf('account/read')).toBeLessThan(methods.indexOf('account/rateLimits/read'));
    expect(calls.filter((m) => m.method === 'account/rateLimits/read')).toEqual([expect.objectContaining({ params: { excludeResetCreditDetails: true } })]);
    expect(methods.filter((m) => /^(thread|turn)\//.test(m))).toEqual([]);
  }, 30_000);
});

describe('Nebula in the crew', () => {
  it('is listed with its reason and reads as unknown, never zero, while its live reading is off (2026-11-12)', () => {
    const nebula = CREW.find((m) => m.callsign === 'nebula')!;
    // read through the sign-in agy keeps once its live reading is on (server/platform/signin/), as OpenQuota reads it
    expect(nebula).toMatchObject({ name: 'Nebula', platform: 'Antigravity', usageSource: 'antigravity' });
    expect(nebula.usageUnknownReason).toBeUndefined();
    const row = crewUsage({ checkedAt: ago(0), providers: [] }, NOW).crew.find((m) => m.callsign === 'nebula')!;
    expect(row).toMatchObject({ state: 'unknown', windows: [] });
    expect(row.notes[0]).toMatch(/reports no quota.*\/usage panel.*that reading is off/);
  });
});
