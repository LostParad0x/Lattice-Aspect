import fs from 'node:fs';
import path from 'node:path';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { codexContract } from '../agents/managed/codex-contract.js';
import { bundledClaudeBinary, claudeSdkBuild } from '../agents/managed/claude-preflight.js';
import { describe, expect, it } from 'vitest';
import { testApp, tmpDir } from './helpers.js';
import { healthChecks, type HealthSources } from '../health/checks.js';
import { parseFolderAccess, rightsWord } from '../lib/folder-access.js';
import { StoredSignInUsage } from '../platform/signin/scheduler.js';
import type { HealthFinding } from '../health/service.js';
import type { NewsFeedState, NewsStatus } from '../home/news.js';
import type { GatewayStatus } from '../mcp-gateway/status.js';
import type { BackendState } from '../mcp-gateway/backend-state.js';
import type { LeaseReport, LeaseHolder } from '../../shared/leases.js';
import type { ProviderUsage } from '../../shared/orchestration.js';
import type { RuntimeRow, RuntimeVersionSeen, RuntimesReport } from '../../shared/runtimes.js';

/**
 * Health in one place (upgrade plan 1.7, 2026-11-10): every check's fine, warning and failing answers, against fixtures.
 * Nothing here is asked of the PC: each check is handed the fact it would otherwise ask a service for.
 */
const NOW = Date.parse('2026-11-10T12:00:00Z');
const MIN = 60_000, HOUR = 60 * MIN, DAY = 24 * HOUR, GB = 1024 ** 3;
const at = (msAgo: number) => new Date(NOW - msAgo).toISOString();
const STAMP = 'a'.repeat(16);

const news = (feeds: NewsFeedState[] = [], more: Partial<NewsStatus> = {}): NewsStatus => ({ enabled: true, refreshMinutes: 60, refreshing: false, fetchedAt: at(10 * MIN), feeds, items: [], ...more });
const feed = (name: string, more: Partial<NewsFeedState> = {}): NewsFeedState => ({ name, url: `https://${name.toLowerCase().replace(/\W+/g, '')}.example/feed`, kind: 'feed', fetchedAt: at(10 * MIN), count: 5, ...more });
const runtimes = (rows: RuntimeRow[] = [], rules: RuntimesReport['nebulaRules'] = { ok: true, missing: [], problems: [] }): RuntimesReport => ({ checkedAt: at(0), runtimes: rows, nebulaRules: rules });
const status = (more: Partial<GatewayStatus> = {}): GatewayStatus => ({ version: 1, writtenAt: at(2 * MIN), startedAt: at(3 * HOUR), pid: 4321, port: 4875, contracts: STAMP, codeChanged: false, clients: [], ...more });
const reads = (more: Partial<BackendState> = {}): BackendState => ({ version: 1, pid: 4321, port: 4875, backend: 4871, state: 'proven', checkedAt: at(10_000), since: at(HOUR), ...more });
const usage = (state: ProviderUsage['state'], provider: 'claude' | 'codex', ago = 30 * MIN): ProviderUsage => ({ provider, state, source: 'a reading', scope: 'this account', windows: [], notes: [], ...(state === 'unavailable' ? {} : { observedAt: at(ago) }) });
const leases = (more: Partial<Extract<LeaseReport, { available: true }>> = {}): LeaseReport => ({ available: true, dir: 'L', at: at(0), heartbeatMs: 5000, staleAfterMs: 60_000, classes: [], leases: [], waiters: [], recent: [], ...more });
const lease = (more: Partial<LeaseHolder> = {}): LeaseHolder => ({ id: 'a'.repeat(36), class: 'exclusive', pid: 4242, label: 'Orion: the full check', command: 'node scripts/check-isolated.mjs', cwd: 'C:\\Dev\\X', began: at(12 * MIN), heartbeatAt: at(0), state: 'held', ...more });

/** Everything as it should be; a test changes the one fact it is about. */
function sources(over: Partial<HealthSources> = {}): HealthSources {
  return {
    now: () => NOW,
    news: () => news([feed('OpenAI')]),
    runtimes: async () => runtimes(),
    gatewayAnswers: async () => true,
    gatewayFiles: () => ({ port: 4875, setUp: true, status: status(), contracts: STAMP, servicePort: 4871, backend: reads(), backendWriterAlive: true }),
    usage: () => ({ providers: [usage('observed', 'claude'), usage('observed', 'codex')], installed: { claude: true, codex: true }, statusLineSeenAt: at(HOUR), codexAccountOn: true }),
    vault: () => ({ path: 'V:\\Vault', available: true }),
    pause: () => ({ level: 'off' }),
    leases: async () => leases(),
    updateMarker: () => ({ file: 'C:\\Users\\t\\.agentic-os\\updating.json' }),
    writeProbe: () => undefined,
    disk: () => ({ path: 'C:\\', totalBytes: 1000 * GB, freeBytes: 400 * GB, usedPercent: 60 }),
    homeGit: () => undefined,
    folderAccess: async () => undefined,
    claudeAppIndex: () => undefined,
    remoteDoor: () => ({ enabled: false, listening: false, port: 4873 }),
    ...over,
  };
}
async function run(id: string, over: Partial<HealthSources> = {}): Promise<HealthFinding[]> {
  const check = healthChecks(sources(over)).find((c) => c.id === id);
  if (!check) throw new Error(`no check ${id}`);
  return check.run();
}
const one = async (id: string, over: Partial<HealthSources> = {}) => { const rows = await run(id, over); expect(rows).toHaveLength(1); return rows[0]!; };

describe('every check has an id of its own, a slow interval and a time limit', () => {
  it('lists the checks the health list keeps', () => {
    const checks = healthChecks(sources());
    expect(checks.map((c) => c.id)).toEqual(['gateway', 'gateway-reads', 'gateway-keys', 'runtimes', 'starter', 'usage', 'news', 'vault', 'data-folder', 'disk', 'pause', 'leases', 'update-marker', 'remote-door', 'claude-app-index', 'home-git', 'modules', 'folder-access']);
    for (const c of checks) { expect(c.everyMs).toBeGreaterThanOrEqual(5 * MIN); expect(c.timeoutMs ?? 20_000).toBeLessThanOrEqual(90_000); }
  });

  it('is all fine when everything is as it should be', async () => {
    for (const c of healthChecks(sources())) for (const row of await c.run()) expect(`${c.id}: ${row.state}`).toBe(`${c.id}: ok`);
  });
});

// the third review of the spawn package (7): a starter kept after it left a start unanswered says so, in one plain line
describe('Lattice Aspect\'s starter', () => {
  it('fine while no start waits on it; a warning, since when, while its starts go the usual way', async () => {
    expect(await one('starter')).toMatchObject({ state: 'ok', sentence: 'No agent start is waiting on Lattice Aspect’s starter.' });
    expect(await one('starter', { starter: () => at(12 * MIN) })).toMatchObject({ state: 'warning', sentence: 'Lattice Aspect’s starter stopped answering 12 min ago. Agents still start, but each start can make the app pause for up to a second. This lasts until the starter answers again or the terminals, commands and agents it started have ended.' });
  });
});

describe('news sources: each one\'s last result', () => {
  it('fine: a source that gave headlines; off: nothing is read', async () => {
    expect(await one('news')).toMatchObject({ part: 'openai', title: 'News: OpenAI', state: 'ok', sentence: 'OpenAI: 5 headlines, read 10 min ago.' });
    expect(await one('news', { news: () => news([], { enabled: false }) })).toMatchObject({ state: 'ok', sentence: 'AI news is off, so no source is read.' });
  });

  it('warning: a source that answered with nothing, and one whose last read failed but that worked within the day', async () => {
    const rows = await run('news', { news: () => news([feed('OpenAI'), feed('Anthropic', { kind: 'page', count: 0 }), feed('r/codex', { error: 'answered 503', fetchedAt: at(3 * HOUR), count: 4 })]) });
    expect(rows.map((r) => [r.part, r.state])).toEqual([['openai', 'ok'], ['anthropic', 'warning'], ['r-codex', 'warning']]);
    expect(rows[1]).toMatchObject({ sentence: 'Anthropic answered but gave no headline from the last 8 days.' });
    expect(rows[1]!.fix).toMatch(/headline path in Connections/);
    expect(rows[2]).toMatchObject({ sentence: 'r/codex gave nothing at the last read (answered 503); its last good read was 3 h ago.' });
    expect(rows[2]!.fix).toMatch(/remove it in Connections and add it again/);
  });

  it('warning, never failing: a source whose host asked the reader to slow down (429), however old its last good read; its fix sends nowhere', async () => {
    const retry = NOW + 25 * MIN, retryAt = new Date(retry).toISOString();
    const p = (x: number) => String(x).padStart(2, '0'), d = new Date(retry);
    const clock = `${p(d.getHours())}:${p(d.getMinutes())}${d.getDate() === new Date(NOW).getDate() ? '' : ' tomorrow'}`;
    const rows = await run('news', { news: () => news([feed('r/OpenAI', { slowedBy: 'reddit.com', retryAt, fetchedAt: at(27.6 * HOUR), triedAt: at(5 * MIN), count: 8 }), feed('r/codex', { slowedBy: 'reddit.com', retryAt, fetchedAt: undefined, count: 0 })]) });
    expect(rows.map((r) => [r.part, r.state])).toEqual([['r-openai', 'warning'], ['r-codex', 'warning']]);
    expect(rows[0]!.sentence).toBe(`r/OpenAI: asked to slow down by reddit.com; next try at ${clock}; showing what it read 27.6 h ago.`);
    expect(rows[1]!.sentence).toBe(`r/codex: asked to slow down by reddit.com; next try at ${clock}; nothing read from it yet.`);
    for (const r of rows) expect(r.fix).toBe('Nothing to do. The reader waits, then tries reddit.com again automatically.');
    // nor is the reader itself late while every source's host has asked it to wait
    const all = await run('news', { news: () => news([feed('r/OpenAI', { slowedBy: 'reddit.com', retryAt, fetchedAt: at(5 * HOUR) })], { fetchedAt: at(5 * HOUR) }) });
    expect(all.map((r) => [r.part, r.state])).toEqual([['r-openai', 'warning']]);
  });

  it('fine: a held source whose headlines were read within three schedules (two hours at least) still says who asked it to wait and until when; a warning past that', async () => {
    const retry = NOW + 50 * 1000, retryAt = new Date(retry).toISOString();
    const p = (x: number) => String(x).padStart(2, '0'), d = new Date(retry);
    const clock = `${p(d.getHours())}:${p(d.getMinutes())}${d.getDate() === new Date(NOW).getDate() ? '' : ' tomorrow'}`;
    const rows = await run('news', { news: () => news([feed('r/OpenAI', { slowedBy: 'reddit.com', retryAt, fetchedAt: at(10 * MIN), count: 8 }), feed('r/codex', { slowedBy: 'reddit.com', retryAt, fetchedAt: at(5 * HOUR), count: 8 })]) });
    expect(rows.map((r) => [r.part, r.state])).toEqual([['r-openai', 'ok'], ['r-codex', 'warning']]);
    expect(rows[0]!.sentence).toBe(`r/OpenAI: asked to slow down by reddit.com; next try at ${clock}; showing what it read 10 min ago.`);
    expect(rows[0]!.fix).toBeUndefined();
    expect(rows[1]!.sentence).toBe(`r/codex: asked to slow down by reddit.com; next try at ${clock}; showing what it read 5 h ago.`);
    expect(rows[1]!.fix).toBe('Nothing to do. The reader waits, then tries reddit.com again automatically.');
    // left for later by its host's stated budget (no 429, no slowedBy): the same rule, named for what it is
    const reddit = (sub: string) => `https://www.reddit.com/r/${sub}/top/.rss`;
    const left = await run('news', { news: () => news([feed('r/ClaudeAI', { url: reddit('ClaudeAI'), retryAt, fetchedAt: at(70 * MIN), count: 8 }), feed('r/LocalLLaMA', { url: reddit('LocalLLaMA'), retryAt, fetchedAt: at(4 * HOUR), count: 8 }), feed('r/new', { url: reddit('new'), retryAt, fetchedAt: undefined, count: 0 })]) });
    expect(left.map((r) => [r.part, r.state])).toEqual([['r-claudeai', 'ok'], ['r-localllama', 'warning'], ['r-new', 'warning']]);
    expect(left[0]!.sentence).toBe(`r/ClaudeAI: left for a later read to keep within reddit.com’s request limit; next read at ${clock}; showing what it read 70 min ago.`);
    expect(left[0]!.fix).toBeUndefined();
    expect(left[2]!.sentence).toBe(`r/new: left for a later read to keep within reddit.com’s request limit; next read at ${clock}; nothing read from it yet.`);
    expect(left[2]!.fix).toBe('Nothing to do. The reader tries again as soon as reddit.com allows.');
  });

  it('failing: a source with no good read for a day, or none ever', async () => {
    const rows = await run('news', { news: () => news([feed('r/OpenAI', { error: 'no answer within 12 s', fetchedAt: at(3 * DAY), count: 0 }), feed('In the World of AI', { kind: 'page', error: 'answered 404', fetchedAt: undefined, count: 0 })]) });
    expect(rows.map((r) => r.state)).toEqual(['failing', 'failing']);
    expect(rows[0]!.sentence).toBe('r/OpenAI gave nothing at the last read (no answer within 12 s); its last good read was 3 days ago.');
    expect(rows[1]!.sentence).toBe('In the World of AI gave nothing at the last read (answered 404); its last good read was never.');
    expect(rows.every((r) => r.fix)).toBe(true);
  });

  it('not known before the first read; a warning when the reader itself has stopped', async () => {
    expect(await one('news', { news: () => news([feed('OpenAI')], { fetchedAt: undefined }) })).toMatchObject({ state: 'unknown' });
    const rows = await run('news', { news: () => news([feed('OpenAI', { fetchedAt: at(9 * HOUR) })], { fetchedAt: at(9 * HOUR) }) });
    expect(rows[0]).toMatchObject({ part: 'reader', state: 'warning', sentence: 'The news was last read 9 h ago, but it should be read every 60 min.' });
  });
});

describe('runtimes: found, and since 2026-11-11 what the record of versions seen says (Codex: its own schema check)', () => {
  const row = (key: RuntimeRow['key'], more: Partial<RuntimeRow> = {}): RuntimeRow => ({ key, provider: key.startsWith('local') ? 'local' : (key as RuntimeRow['provider']), found: true, checks: 'any release', ...more });
  const report = (rows: RuntimeRow[], rules?: RuntimesReport['nebulaRules']) => ({ runtimes: async () => runtimes(rows, rules) });
  const seen = (runtime: RuntimeVersionSeen['runtime'], version: string, more: Partial<RuntimeVersionSeen> = {}): RuntimeVersionSeen => ({ runtime, binary: `C:\\bin\\${runtime}.exe`, version, firstSeen: at(30 * DAY), lastSeen: at(HOUR), turns: 4, firstTurnAt: at(30 * DAY), lastTurnAt: at(HOUR), checks: { result: 'passed', at: at(HOUR) }, ...more });
  const sdk = claudeSdkBuild();

  it('fine: any release runs; a release turns ran on says how many and how its checks went, one no turn ran on yet says so', async () => {
    const rows = await run('runtimes', report([
      row('claude', { seen: [seen('claude', '2.1.285')] }), row('codex', { version: 'codex-cli 0.160.0' }), row('antigravity', { version: '1.6.0', seen: [seen('antigravity', '1.6.0')] }),
      row('grok', { version: 'grok 1.1.0 (abc1234) [stable]', seen: [seen('grok', '1.0.70')] }), row('cursor', { version: '2026.11.12-14-30-05-0123abc' }),
    ]));
    expect(rows.map((r) => [r.part, r.state])).toEqual([['claude', 'ok'], ['codex', 'ok'], ['antigravity', 'ok'], ['grok', 'ok'], ['cursor', 'ok']]);
    // 2026-11-11: managed Claude runs the installed Claude Code, the SDK's bundled build only when it cannot drive it
    expect(rows[0]!.sentence).toBe(`Claude Code was found. Agents run it through Lattice Aspect’s Claude SDK ${sdk.sdk} (made with ${sdk.claudeCode}), or the SDK’s built-in Claude Code when it can’t use this one; last used 2.1.285 (4 replies here, its checks passed). Any version works. Each message checks the options it uses and what the tool reports back.`);
    expect(rows[1]!.sentence).toBe('Codex 0.160.0 was found: no reply from this version here yet; the first one checks what it needs. Any version works if it has what Lattice Aspect uses, and each version is checked for that.');
    expect(rows[2]!.sentence).toBe('Antigravity CLI (agy) 1.6.0 was found: 4 replies here, the first 30 days ago; its checks passed. Any version works. Each message checks the options it uses and what the tool reports back.');
    // grok's own line names the release as the record keys it
    expect(rows[3]!.sentence).toBe('Grok CLI 1.1.0 was found: no reply from this version here yet; the first one checks what it needs. Any version works. Each message checks the options it uses and what the tool reports back.');
    for (const r of rows) expect(r.fix).toBeUndefined();
  });

  it('information, never a request: the first turn on a release is said for a week, how its checks went first and in three ways', async () => {
    const rows = await run('runtimes', report([row('antigravity', { version: '1.6.0', seen: [seen('antigravity', '1.6.0', { firstTurnAt: at(2 * HOUR), turns: 1 })] })]));
    expect(rows).toEqual([
      { part: 'antigravity-first', title: 'AI tool: Antigravity CLI (agy)', state: 'ok', sentence: 'First reply from Antigravity CLI (agy) 1.6.0 2 h ago: its checks passed.' },
      expect.objectContaining({ part: 'antigravity', state: 'ok' }),
    ]);
    // review of 2026-11-11 (F2): a help that could not be read is never "its checks passed"
    const unread = await run('runtimes', report([row('antigravity', { version: '1.6.0', seen: [seen('antigravity', '1.6.0', { firstTurnAt: at(2 * HOUR), turns: 1, checks: { result: 'unchecked', at: at(HOUR), unread: ['--help: no answer within 15 s'] } })] })]));
    expect(unread[0]!.sentence).toBe('First reply from Antigravity CLI (agy) 1.6.0 2 h ago: its options were not checked against its help (--help: no answer within 15 s).');
    expect(unread[1]!.sentence).toMatch(/its options were not checked against its help \(--help: no answer within 15 s\)\. Any version works/);
    expect(JSON.stringify(unread)).not.toContain('checks passed');
    const hermes = await run('runtimes', report([row('local-hermes', { localRuntime: 'hermes', note: 'hermes acp; its version is read at the start of each turn.', seen: [seen('local-hermes', '0.24.0', { firstTurnAt: at(DAY), checks: undefined })] })]));
    expect(hermes[0]).toMatchObject({ part: 'local-hermes-first', state: 'ok', sentence: 'First reply from Local · Hermes 0.24.0 24 h ago: it identified itself and confirmed its mode before input.' });
    const later = await run('runtimes', report([row('antigravity', { version: '1.6.0', seen: [seen('antigravity', '1.6.0', { firstTurnAt: at(8 * DAY) })] })]));
    expect(later.map((r) => r.part)).toEqual(['antigravity']);
  });

  // review of 2026-11-11 (F3): failing only when turns were refused; otherwise a warning naming who passes the option, and no
  // advice to go back to an earlier install
  it('a release whose help lacks options is a warning naming who passes them; failing only once a turn on it was refused and none ran since', async () => {
    const lacks = { result: 'missing' as const, at: at(10 * MIN), missing: ['--settings', '--add-dir'] };
    const warn = await one('runtimes', report([row('antigravity', { version: '1.7.0', seen: [seen('antigravity', '1.7.0', { turns: 0, firstTurnAt: undefined, lastTurnAt: undefined, checks: lacks })] })]));
    expect(warn).toMatchObject({ part: 'antigravity', state: 'warning', sentence: 'Antigravity CLI (agy) 1.7.0 doesn’t list --settings (Standard Local agents, and Project Restricted agents handed Lattice Aspect\'s own tools), --add-dir (agents with added folders or Lattice Aspect\'s own tools) in its help. A message from a restricted agent that needs one of these is refused before anything is sent. Other messages go through and say what’s missing.' });
    const refusal = { at: at(10 * MIN), turns: 2, reason: 'agy 1.7.0 does not list --settings (this turn\'s own rules in place of your settings file\'s deny list), which Lattice Aspect passes to keep this agent\'s restrictions, so this agent cannot run on it as configured. Nothing was sent.' };
    const failing = await one('runtimes', report([row('antigravity', { version: '1.7.0', seen: [seen('antigravity', '1.7.0', { lastTurnAt: at(HOUR), checks: lacks, refused: refusal })] })]));
    expect(failing).toMatchObject({ state: 'failing', sentence: 'Antigravity CLI (agy) 1.7.0: 2 messages refused before anything was sent, the last 10 min ago (agy 1.7.0 does not list --settings (this turn\'s own rules in place of your settings file\'s deny list), which Lattice Aspect passes to keep this agent\'s restrictions, so this agent cannot run on it as configured).', fix: 'Those agents can’t run with their current settings on this version until Lattice Aspect is updated for it. Agents set to Trusted aren’t affected.' });
    for (const r of [warn, failing]) expect(`${r.sentence} ${r.fix ?? ''}`).not.toMatch(/earlier install|providers” › “antigravityBinary/);
    // a turn ran after the refusal: back to the warning
    expect((await one('runtimes', report([row('antigravity', { version: '1.7.0', seen: [seen('antigravity', '1.7.0', { lastTurnAt: at(MIN), checks: lacks, refused: refusal })] })]))).state).toBe('warning');
    // an earlier release's entry does not stand for the one found now
    expect((await one('runtimes', report([row('antigravity', { version: '1.7.1', seen: [seen('antigravity', '1.7.0', { checks: lacks, refused: refusal })] })]))).state).toBe('ok');
  });

  // Codex since 2026-11-10 (the owner: "Pinning to one version is not a solution"): no release number is compared. Health reads the record
  // of versions seen like the others', and when no turn has recorded its check yet, the check of its own schema made in this service's life.
  // second review of 2026-11-11 (F-E): a gap in what every turn uses refuses every Codex turn, so it fails from the start;
  // a gap only a reader uses (the usage read) stays a warning
  it('Codex: a newer release is fine; a schema gap every turn uses is failing at once, a reader-only gap a warning', async () => {
    expect(await one('runtimes', report([row('codex', { version: 'codex-cli 0.167.0' })]))).toMatchObject({ part: 'codex', title: 'AI tool: Codex', state: 'ok' });
    expect((await one('runtimes', report([row('codex', { version: 'codex-cli 0.160.0-alpha.2' })]))).state).toBe('ok');
    const dir = tmpDir('aos-health-codex-'), env = { ...process.env, AOS_FIXTURE_ROOT: dir };
    await codexContract({ path: process.execPath, prefixArgs: [runtimeFixture(dir, 'codex', 'normal')], needsShell: false }, '0.170.0', env);
    expect(await one('runtimes', report([row('codex', { version: 'codex-cli 0.170.0' })]))).toMatchObject({ state: 'ok', sentence: expect.stringMatching(/^Codex 0\.170\.0 was found: no reply from this version here yet; its checks passed \(checked .* ago\)\. Any version works if it has what Lattice Aspect uses/) });
    await codexContract({ path: process.execPath, prefixArgs: [runtimeFixture(dir, 'codex', 'schema-no-turn-completed')], needsShell: false }, '0.171.0', env);
    const r = await one('runtimes', report([row('codex', { version: 'codex-cli 0.171.0' })]));
    expect(r).toMatchObject({ state: 'failing', sentence: 'Codex 0.171.0 is missing something every Codex message needs (the notification turn/completed is not sent). Every Codex message is refused before anything is sent until Codex has it again.' });
    await codexContract({ path: process.execPath, prefixArgs: [runtimeFixture(dir, 'codex', 'schema-no-ratelimits')], needsShell: false }, '0.172.0', env);
    expect(await one('runtimes', report([row('codex', { version: 'codex-cli 0.172.0' })]))).toMatchObject({ state: 'warning', sentence: expect.stringMatching(/^Codex 0\.172\.0 is missing some things Lattice Aspect uses \(.*account\/rateLimits\/read.*\)\. Only some readings need them/) });
    const refused = await one('runtimes', report([row('codex', { version: 'codex-cli 0.171.0', seen: [seen('codex', '0.171.0', { turns: 0, firstTurnAt: undefined, lastTurnAt: undefined, checks: { result: 'missing', at: at(MIN), missing: ['the notification turn/completed is not sent'] }, refused: { at: at(MIN), turns: 1, reason: 'This Codex (0.171.0) does not offer everything Lattice Aspect\'s Codex adapter uses: the notification turn/completed is not sent. Nothing was sent.' } })] })]));
    expect(refused).toMatchObject({ state: 'failing', fix: 'Updating Codex may bring back what it lacks (npm install -g @openai/codex). The first version that has it again will work.' });
  });

  it('Claude Code: an installed build that is not used (a wrapper) is said, with the bundled build that runs instead (second review, F-B 5)', async () => {
    const r = await one('runtimes', report([row('claude', { skipped: 'claude.cmd is a command wrapper (.cmd or .bat) whose process tree Lattice Aspect cannot own and end, so it does not run managed turns through it; point providers.claudeBinary at Claude Code\'s executable or its npm entry' })]));
    expect(r).toMatchObject({ part: 'claude', state: 'warning', sentence: expect.stringMatching(/^Claude Code was found, but agents use the built-in Claude Code \(.*\) instead: claude\.cmd is a command wrapper/) });
  });

  it('Claude Code: a turn that could not drive the installed build and ran on the bundled one is said for a week; none installed runs the bundled build', async () => {
    const fell = seen('claude', '2.1.322', { turns: 0, firstTurnAt: undefined, lastTurnAt: undefined, checks: undefined, fallback: { at: at(HOUR), turns: 1, reason: 'it refused --restricted, which this turn passes', ranOn: '2.1.285' } });
    const rows = await run('runtimes', report([row('claude', { seen: [fell, seen('claude', '2.1.285')] })]));
    expect(rows[0]).toEqual({ part: 'claude-fallback', title: 'AI tool: Claude Code', state: 'ok', sentence: 'Lattice Aspect couldn’t use Claude Code 2.1.322 (it refused --restricted, which this turn passes), so the built-in 2.1.285 ran instead, last 60 min ago.' });
    const none = await run('runtimes', report([row('claude', { found: false, realTurn: { at: at(DAY), agents: 2 } })]));
    expect(none[0]).toMatchObject({ part: 'claude', state: bundledClaudeBinary() ? 'ok' : 'failing' });
  });


  it('no failing row for a release only because it is new: agy, grok and cursor-agent past the releases they were measured on', async () => {
    const rows = await run('runtimes', report([row('antigravity', { version: '1.9.0' }), row('grok', { version: 'grok 2.0.0 (abc) [stable]' }), row('cursor', { version: '2031.1.5-abcdef1' })]));
    expect(rows.map((r) => [r.part, r.state])).toEqual([['antigravity', 'ok'], ['grok', 'ok'], ['cursor', 'ok']]);
    expect(JSON.stringify(rows)).not.toMatch(/checked release|checked line|pin/);
  });

  it('failing: a launcher with no complete build, and a runtime that agents here ran on and that is gone', async () => {
    const none = await one('runtimes', report([row('cursor', { note: 'No complete Cursor CLI build (a versions\\<date>-<commit> folder holding node.exe and index.js) is installed beside cursor-agent.cmd.' })]));
    expect(none).toMatchObject({ state: 'failing', sentence: 'No complete Cursor CLI build (a versions\\<date>-<commit> folder holding node.exe and index.js) is installed beside cursor-agent.cmd.', fix: 'Reinstall it, or let it finish updating: run it once yourself in a terminal.' });
    const gone = await one('runtimes', report([row('grok', { found: false, realTurn: { at: at(2 * DAY), agents: 3 } })]));
    expect(gone).toMatchObject({ state: 'failing', sentence: 'Grok CLI isn’t on this PC any more, and 3 agents here used it (last 2 days ago).' });
    expect(gone.fix).toMatch(/grokBinary/);
  });

  it('warning: Nebula\'s rules are not in place; not known: a runtime that gave no version', async () => {
    const rules = await one('runtimes', report([row('antigravity', { version: '1.5.3' })], { ok: false, missing: ['Read(~/.ssh/**)'], problems: [] }));
    expect(rules).toMatchObject({ state: 'warning', fix: 'Add them with the button under System › AI tools.' });
    expect(rules.sentence).toBe('Antigravity CLI (agy) 1.5.3 runs, but its rules for Project Restricted are not in place (missing: Read(~/.ssh/**)).');
    expect(await one('runtimes', report([row('grok', { note: 'Found; it did not report a version.' })]))).toMatchObject({ state: 'unknown' });
  });

  it('leaves out a runtime that is not installed and was never used, and says so when there is none at all', async () => {
    const rows = await run('runtimes', report([row('claude'), row('grok', { found: false }), row('local-hermes', { found: false, localRuntime: 'hermes' })]));
    expect(rows.map((r) => r.part)).toEqual(['claude']);
    expect(await one('runtimes', report([row('grok', { found: false })]))).toMatchObject({ state: 'ok', sentence: 'No AI tool that runs agents is installed or in use on this PC.' });
    expect(await one('runtimes', report([row('local-strata', { localRuntime: 'strata', found: false, realTurn: { at: at(DAY), agents: 1 }, note: 'No Local model server is configured.' })]))).toMatchObject({ state: 'warning' });
  });
});

describe('the MCP gateway: reachable, and on the service\'s build', () => {
  const files = (more: Partial<ReturnType<HealthSources['gatewayFiles']>> = {}) => ({ gatewayFiles: () => ({ port: 4875, setUp: true, status: status(), contracts: STAMP, ...more }) });

  it('fine: it answers and runs the same build; and fine where no gateway was ever set up', async () => {
    expect(await one('gateway')).toMatchObject({ state: 'ok', sentence: 'The MCP gateway is running on port 4875, on the same version as Lattice Aspect (started 3 h ago).' });
    expect(await one('gateway', { gatewayAnswers: async () => false, ...files({ setUp: false, status: undefined }) })).toMatchObject({ state: 'ok', sentence: 'No MCP gateway is set up on this PC, so there is nothing to reach.' });
  });

  it('does not knock on the port of a gateway that just said, from a process that is still there, that it runs', async () => {
    let knocks = 0;
    const knock = async () => { knocks++; return true; };
    // published two minutes ago by a live process: taken at its word, and its audit log is left to its clients' calls
    expect(await one('gateway', { gatewayAnswers: knock, ...files({ writerAlive: true }) })).toMatchObject({ state: 'ok' });
    expect(knocks).toBe(0);
    // no status, an old one, another port's, or a writer that is gone: the port is tried
    for (const more of [{ status: undefined }, { writerAlive: true, status: status({ writtenAt: at(20 * MIN) }) }, { writerAlive: true, status: status({ port: 4999 }) }, { writerAlive: false }]) await one('gateway', { gatewayAnswers: knock, ...files(more) });
    expect(knocks).toBe(4);
  });

  it('OR-26 distinguishes a beta installation that starts no gateway from an actual outage', async () => {
    for (const id of ['gateway-reads', 'gateway-keys']) {
      const row = await one(id, { releaseInstall: true, ...files({ setUp: true, status: undefined, backend: undefined }) });
      expect(row.state).toBe('ok');
      expect(row.off).toBeUndefined();
      expect(row.fix).toBeUndefined();
    }
    const r = await one('gateway', { releaseInstall: true, gatewayAnswers: async () => false, ...files({ setUp: true, status: undefined }) });
    expect(r).toMatchObject({ state: 'ok', sentence: 'The MCP gateway module is on. No gateway has connected yet.' });
    expect(r.off).toBeUndefined();
    expect(r.fix).toBeUndefined();
    expect((await one('gateway', { releaseInstall: true, gatewayAnswers: async () => false, ...files({ status: undefined, backend: reads() }) })).state).toBe('failing');
    expect(JSON.stringify(r)).not.toContain('MCP-GATEWAY.md');
    expect((await one('gateway', { releaseInstall: true, gatewayAnswers: async () => false, ...files({ setUp: true, status: status({ writtenAt: at(2 * DAY) }) }) })).state).toBe('failing');
  });

  it('failing: it is set up and does not answer (the outage of 2026-11-08)', async () => {
    const r = await one('gateway', { gatewayAnswers: async () => false });
    expect(r).toMatchObject({ state: 'failing', sentence: 'The MCP gateway isn’t answering on port 4875, so agents that reach Lattice Aspect through it are cut off.' });
    expect(r.fix).toMatch(/^Start the gateway/);
    // a status left by a gateway that is gone still counts as set up
    expect((await one('gateway', { gatewayAnswers: async () => false, ...files({ setUp: false, status: status({ writtenAt: at(2 * DAY) }) }) })).state).toBe('failing');
  });

  it('warning: a gateway from before this list, one built with other contracts, one whose code changed since it started', async () => {
    const old = await one('gateway', files({ status: undefined }));
    expect(old).toMatchObject({ state: 'warning', fix: 'Restart the gateway once so it runs the installed version.' });
    expect(old.sentence).toMatch(/doesn’t report its status, so it’s an older version/);
    // a status that is too old, or another gateway's, is no status
    expect((await one('gateway', files({ status: status({ writtenAt: at(13 * MIN) }) }))).sentence).toBe(old.sentence);
    expect((await one('gateway', files({ status: status({ port: 4999 }) }))).sentence).toBe(old.sentence);
    const skew = await one('gateway', files({ status: status({ contracts: 'b'.repeat(16) }) }));
    expect(skew).toMatchObject({ state: 'warning', sentence: 'The MCP gateway and Lattice Aspect are different versions, so some gateway answers can fail (BACKEND_INVALID) until both run the same version.' });
    const stale = await one('gateway', files({ status: status({ codeChanged: true }) }));
    expect(stale).toMatchObject({ state: 'warning', sentence: 'The MCP gateway was updated after it started (3 h ago), so it’s still running the older version.', fix: 'Restart the gateway so it runs the current version.' });
  });

  it('after the PC slept: an old status is still believed while the process that wrote it runs and its port answers', async () => {
    const night = { status: status({ writtenAt: at(9 * HOUR), startedAt: at(2 * DAY), clients: [{ id: 'nova', expiresAt: new Date(NOW + 20 * DAY).toISOString() }] }), writerAlive: true };
    const checks = healthChecks(sources(files(night)));
    const run = (id: string) => checks.find((c) => c.id === id)!.run();
    // the key check has not seen the port answer yet: an old status alone tells it nothing
    expect(await run('gateway-keys')).toEqual([expect.objectContaining({ state: 'unknown' })]);
    expect(await run('gateway')).toEqual([expect.objectContaining({ state: 'ok', sentence: 'The MCP gateway is running on port 4875, on the same version as Lattice Aspect (started 2 days ago).' })]);
    expect(await run('gateway-keys')).toEqual([expect.objectContaining({ part: 'nova', state: 'ok' })]);
    // the writer gone, or the port silent: the old status is no status
    expect((await one('gateway', files({ ...night, writerAlive: false }))).state).toBe('warning');
    const silent = healthChecks(sources({ gatewayAnswers: async () => false, ...files(night) }));
    expect(await silent.find((c) => c.id === 'gateway')!.run()).toEqual([expect.objectContaining({ state: 'failing' })]);
    expect(await silent.find((c) => c.id === 'gateway-keys')!.run()).toEqual([expect.objectContaining({ state: 'unknown' })]);
  });
});

describe('the MCP gateway\'s reads from this app (second review of claude/upgrade-sec-reads, item 2)', () => {
  const files = (more: Partial<ReturnType<HealthSources['gatewayFiles']>> = {}) => ({ gatewayFiles: () => ({ port: 4875, setUp: true, status: status(), contracts: STAMP, servicePort: 4871, backend: reads(), backendWriterAlive: true, ...more }) });

  it('fine: this service proved it holds the gateway\'s key at the gateway\'s last look; fine where no gateway was ever set up', async () => {
    expect(await one('gateway-reads')).toMatchObject({ state: 'ok', sentence: 'The MCP gateway can read from Lattice Aspect. Both use the same key (checked 10 s ago).' });
    expect(await one('gateway-reads', files({ setUp: false, status: undefined, backend: undefined }))).toMatchObject({ state: 'ok' });
  });

  it('warning: a gateway that does not say, as one from before the key check does, with the command that restarts it', async () => {
    const old = await one('gateway-reads', files({ backend: undefined }));
    expect(old).toMatchObject({ state: 'warning', sentence: 'The MCP gateway doesn’t say whether it can read from Lattice Aspect, so it’s an older version. Its tools that read (agents, teams, status, messages) fail with this version. Its tools that write still work.' });
    expect(old.fix).toMatch(/scripts\\restart-gateway\.ps1/);
    // a word that is another gateway's, or old from a writer that is gone, is no word
    expect((await one('gateway-reads', files({ backend: reads({ port: 4999 }) }))).sentence).toBe(old.sentence);
    expect((await one('gateway-reads', files({ backend: reads({ checkedAt: at(30 * MIN) }), backendWriterAlive: false }))).sentence).toBe(old.sentence);
    // after the PC slept: old, from a writer that is still there, is still its word
    expect((await one('gateway-reads', files({ backend: reads({ checkedAt: at(9 * HOUR) }) }))).state).toBe('ok');
  });

  it('failing: the two hold different delivery keys, or the gateway has none; a warning when it reads from another port', async () => {
    const key = await one('gateway-reads', files({ backend: reads({ state: 'refused' }) }));
    expect(key).toMatchObject({ state: 'failing' });
    expect(key.sentence).toMatch(/The MCP gateway and Lattice Aspect use different keys, so every gateway tool fails/);
    expect(key.fix).toMatch(/^Restart Lattice Aspect\. It reads data\\mcp\\delivery\.key only when it starts\./);
    expect(await one('gateway-reads', files({ backend: reads({ state: 'unavailable' }) }))).toMatchObject({ state: 'failing', sentence: 'The MCP gateway has no key for Lattice Aspect, so everything it asks for fails.' });
    expect(await one('gateway-reads', files({ backend: reads({ backend: 4881 }) }))).toMatchObject({ state: 'warning', sentence: 'The MCP gateway reads from port 4881, not from Lattice Aspect’s port 4871.' });
  });

  it('not known: the gateway does not answer, or it last found the app gone (it asks again every few seconds)', async () => {
    const checks = healthChecks(sources({ gatewayAnswers: async () => false, ...files({ status: undefined, writerAlive: false }) }));
    await checks.find((c) => c.id === 'gateway')!.run();
    expect(await checks.find((c) => c.id === 'gateway-reads')!.run()).toEqual([expect.objectContaining({ state: 'unknown', sentence: 'The MCP gateway isn’t answering, so it’s not known whether it can read from Lattice Aspect.' })]);
    expect((await one('gateway-reads', files({ backend: reads({ state: 'absent' }) }))).state).toBe('unknown');
    expect((await one('gateway-reads', files({ backend: reads({ state: 'silent' }) }))).sentence).toMatch(/last found no answer on Lattice Aspect’s port/);
  });
});

describe('usage readings: their age, and whether the two readings of 2026-11-05 are switched on', () => {
  const facts = (more: Partial<ReturnType<HealthSources['usage']>>) => ({ usage: () => ({ providers: [usage('observed', 'claude'), usage('observed', 'codex')], installed: { claude: true, codex: true }, statusLineSeenAt: at(HOUR), codexAccountOn: true, ...more }) });

  it('fine: a recent figure, and it says whether each reading is on', async () => {
    const rows = await run('usage', facts({ statusLineSeenAt: undefined, codexAccountOn: false }));
    expect(rows.map((r) => [r.part, r.state, r.sentence])).toEqual([
      ['claude', 'ok', 'Claude’s usage was last reported 30 min ago (the status line reading is off).'],
      ['codex', 'ok', 'Codex’s usage was last reported 30 min ago (the account reading is off).'],
    ]);
    expect((await run('usage'))[0]!.sentence).toBe('Claude’s usage was last reported 30 min ago (the status line reading is on).');
  });

  it('keeps disabled readings out of warnings and shows the age and optional Settings path', async () => {
    const rows = await run('usage', facts({ providers: [usage('stale', 'claude', 9 * HOUR), usage('stale', 'codex', 2 * DAY)], statusLineSeenAt: undefined, codexAccountOn: false }));
    expect(rows.map(r => r.state)).toEqual(['ok', 'ok']);
    expect(rows.every(r => r.off && !r.fix)).toBe(true);
    expect(rows[0]!.sentence).toContain('9 h ago. To turn it on, open Settings › Usage › Claude.');
    expect(rows[1]!.sentence).toContain('2 days ago. To turn it on, open Settings › Usage › Codex.');
    // nothing reported at all, and nothing switched on to report it
    const none = await run('usage', facts({ providers: [usage('unavailable', 'claude'), usage('unavailable', 'codex')], statusLineSeenAt: undefined, codexAccountOn: false }));
    expect(none.map(r => r.state)).toEqual(['ok', 'ok']);
    expect(none.every(r => r.off && !r.fix)).toBe(true);
    expect(none[0]!.sentence).toBe('Claude usage reading is off. To turn it on, open Settings › Usage › Claude.');
  });

  it('with the readings on: Claude\'s old figure is no fault (it writes only while Claude Code runs); Codex\'s is', async () => {
    const rows = await run('usage', facts({ providers: [usage('stale', 'claude', 9 * HOUR), usage('stale', 'codex', 9 * HOUR)] }));
    expect(rows[0]).toMatchObject({ state: 'ok', sentence: 'Claude’s usage was last reported 9 h ago. It updates after Claude Code’s next reply, because the status line reading is on.' });
    expect(rows[1]).toMatchObject({ state: 'warning', sentence: 'Codex’s usage figure is from 9 h ago although the account reading is switched on.' });
    expect((await run('usage', facts({ providers: [usage('unavailable', 'claude'), usage('observed', 'codex')] })))[0]).toMatchObject({ state: 'unknown' });
  });

  it('with the live reading through the tool\'s own sign-in on, that reading is the one named, and the two others are never offered (2026-11-10)', async () => {
    const off = { statusLineSeenAt: undefined, codexAccountOn: false };
    const live = (state: 'ok' | 'waiting' | 'failed' | 'paused' | 'skipped', reason?: string) => ({ claude: { on: true, tool: 'Claude Code', state, ...(reason ? { reason } : {}) }, codex: { on: true, tool: 'Codex', state, ...(reason ? { reason } : {}) } });
    // a current figure: it says which reading is on, not that the status line or the account read is off
    const fine = await run('usage', facts({ ...off, live: live('ok') }));
    expect(fine.map((r) => [r.state, r.sentence])).toEqual([
      ['ok', 'Claude’s usage was last reported 30 min ago (live usage through Claude Code’s sign-in is on).'],
      ['ok', 'Codex’s usage was last reported 30 min ago (live usage through Codex’s sign-in is on).'],
    ]);
    // just switched on, the figures still old: no warning and no instruction for the other readings
    const old = [usage('stale', 'claude', 59 * HOUR), usage('stale', 'codex', 33 * HOUR)];
    const waiting = await run('usage', facts({ ...off, providers: old, live: live('waiting') }));
    expect(waiting.map((r) => [r.state, r.sentence, r.fix])).toEqual([
      ['unknown', 'Claude’s usage figure is from 2 days ago, and live usage through Claude Code’s sign-in is on. The first figure comes within a minute.', undefined],
      ['unknown', 'Codex’s usage figure is from 33 h ago, and live usage through Codex’s sign-in is on. The first figure comes within a minute.', undefined],
    ]);
    // on and failing: the reason in plain words, and a fix that is about that reading
    const lapsed = 'Claude Code\'s sign-in has lapsed. Open Claude Code once and it renews it; this app never does.';
    const failing = await run('usage', facts({ ...off, providers: old, live: live('failed', lapsed) }));
    expect(failing[0]).toMatchObject({ state: 'warning', sentence: `Claude’s usage figure is from 2 days ago although live usage through Claude Code’s sign-in is on, and its last check failed: ${lapsed.replace(/\.$/, '')}.`, fix: 'It’s checked again within five minutes. Settings › Usage shows how each check went.' });
    for (const r of [...waiting, ...failing]) expect(`${r.sentence} ${r.fix ?? ''}`).not.toMatch(/statusLine|status line|codexAccountUsage|account reading|config\.json/);
    // a current figure from another source while the last live ask failed: fine, with the failure said beside it
    expect((await run('usage', facts({ ...off, live: live('failed', lapsed) })))[0]).toMatchObject({ state: 'ok', sentence: `Claude’s usage was last reported 30 min ago (live usage through Claude Code’s sign-in is on; its last check failed: ${lapsed.replace(/\.$/, '')}).` });
    // an old figure while the last live ask went well (a reading older than six hours, as after a pause or a sleep)
    expect((await run('usage', facts({ ...off, providers: old, live: live('ok') })))[0]).toMatchObject({ state: 'warning', sentence: 'Claude’s usage figure is from 2 days ago although live usage through Claude Code’s sign-in is on.', fix: 'It’s checked again within five minutes. Settings › Usage shows how each check went.' });
    expect((await run('usage', facts({ ...off, providers: [usage('unavailable', 'claude'), usage('unavailable', 'codex')], live: live('paused') })))[0]).toMatchObject({ state: 'unknown', sentence: 'Claude has reported no usage to this PC yet, and live usage through Claude Code’s sign-in is on. Nothing is checked while Lattice Aspect is paused.' });
    // nothing to read and no fault (here the tool is not signed in on this PC): unknown, never a warning, and no other
    // reading is offered (2026-11-12)
    const signedOut = 'Claude Code has no sign-in on this PC. Sign in with Claude Code itself.';
    const skipped = (await run('usage', facts({ ...off, providers: old, live: live('skipped', signedOut) })))[0]!;
    expect(skipped).toMatchObject({ state: 'unknown', sentence: `Claude’s usage figure is from 2 days ago, and live usage through Claude Code’s sign-in is on, but there’s nothing to read: ${signedOut}` });
    // Claude asked through its own CLI first (2026-11-19): the reading is named as both
    const cli = { claude: { on: true, tool: 'Claude Code', state: 'ok' as const, via: 'cli' as const } };
    expect((await run('usage', facts({ ...off, live: cli })))[0]).toMatchObject({ state: 'ok', sentence: 'Claude’s usage was last reported 30 min ago (live usage through Claude Code and its sign-in is on).' });
    expect(skipped.fix).toBeUndefined();
    expect((await run('usage', facts({ ...off, providers: old, live: { claude: { on: false, tool: 'Claude Code', state: 'off' } } })))[0]).toMatchObject({ state: 'ok', off: true, sentence: expect.stringContaining('Settings › Usage › Claude') });
  });

  it('only for a runtime that is installed here', async () => {
    expect((await run('usage', facts({ installed: { claude: true, codex: false } }))).map((r) => r.part)).toEqual(['claude']);
    expect(await one('usage', facts({ installed: { claude: false, codex: false } }))).toMatchObject({ state: 'ok', sentence: 'No AI tool that reports its usage is installed here.' });
  });
});

describe('the vault, the pause, the data folder and its drive', () => {
  it('vault: fine when reachable or not configured, failing when its folder is gone', async () => {
    expect(await one('vault')).toMatchObject({ state: 'ok', sentence: 'Your notes folder can be reached (V:\\Vault).' });
    expect(await one('vault', { vault: () => ({ path: null, available: false }) })).toMatchObject({ state: 'ok' });
    const gone = await one('vault', { vault: () => ({ path: 'V:\\Vault', available: false }) });
    expect(gone).toMatchObject({ state: 'failing', sentence: 'Your notes folder can’t be reached (V:\\Vault), so agents and tools that use your notes can’t read them.' });
    expect(gone.fix).toMatch(/“vaultPath”/);
  });

  it('pause: reads the level without the pause\'s own look at what is in flight (which keeps that pause\'s account)', async () => {
    const t = testApp();
    await t.ctx.pause.setLevel('hold', 'a test');
    const end = t.ctx.pause.track({ title: 'A build', startedBy: 'a test' });
    // the health check runs while the job is in flight, and again after it ended
    expect((await t.ctx.health.run('pause')).rows[0]).toMatchObject({ state: 'warning' });
    end();
    await t.ctx.health.run('pause');
    expect(t.ctx.pause.standing).toMatchObject({ level: 'hold', by: 'a test' });
    // the pause never saw that job through the health list's eyes, so it does not list it as stopped
    expect(t.ctx.pause.status().work).toEqual([]);
    await t.ctx.pause.setLevel('off', 'a test');
    expect(t.ctx.pause.standing).toEqual({ level: 'off' });
  });

  it('pause: fine while running, a warning at any other level, with who set it and when', async () => {
    expect(await one('pause')).toMatchObject({ state: 'ok' });
    for (const [level, word] of [['hold', 'holding new work'], ['drain', 'letting work finish'], ['cancel', 'cancelling'], ['force', 'forced']] as const) {
      const r = await one('pause', { pause: () => ({ level, since: at(20 * MIN), by: 'Robin (from the tray menu)' }) });
      expect(r).toMatchObject({ state: 'warning', sentence: `Lattice Aspect is paused (${word}), set 20 min ago by Robin (from the tray menu). Nothing new starts.` });
      expect(r.fix).toMatch(/^When work should carry on, end the pause from the pause control/);
    }
  });

  it('data folder: fine when a file can be written, failing with the reason when not', async () => {
    expect(await one('data-folder')).toMatchObject({ state: 'ok', sentence: 'Lattice Aspect can save to its data folder.' });
    const r = await one('data-folder', { writeProbe: () => { throw Object.assign(new Error('EPERM: operation not permitted, open'), { code: 'EPERM' }); } });
    expect(r).toMatchObject({ state: 'failing', sentence: 'Lattice Aspect can’t save to its data folder (EPERM), so nothing it records is kept.' });
  });

  it('data drive: fine with room, a warning when low, failing when almost full, not known when it cannot be measured', async () => {
    const disk = (freeGb: number, totalGb = 1000) => ({ disk: () => ({ path: 'C:\\', totalBytes: totalGb * GB, freeBytes: freeGb * GB, usedPercent: 0 }) });
    expect(await one('disk')).toMatchObject({ state: 'ok', sentence: '400 GB free of 1000 GB on C:\\.' });
    expect(await one('disk', disk(3))).toMatchObject({ state: 'warning', sentence: 'The data drive is running low: 3.0 GB free of 1000 GB on C:\\.' });
    expect((await one('disk', disk(20, 1000))).state).toBe('warning'); // under 3 % free
    expect(await one('disk', disk(0.5))).toMatchObject({ state: 'failing', sentence: 'The data drive is almost full: 0.5 GB free of 1000 GB on C:\\.' });
    expect(await one('disk', { disk: () => null })).toMatchObject({ state: 'unknown' });
  });
});

describe('heavy jobs, the install\'s marker, the remote door, the Claude app\'s index, the home folder', () => {
  it('leases: fine with none or with one at work; a warning for one nobody holds, one past its own limit, a hold left behind', async () => {
    expect(await one('leases')).toMatchObject({ state: 'ok', sentence: 'No heavy job is running, and none was left behind.' });
    expect(await one('leases', { leases: async () => leases({ leases: [lease()], waiters: [{ id: 'w', class: 'light', pid: 1, label: 'x', command: 'c', cwd: 'd', since: at(MIN), position: 1 }] }) })).toMatchObject({ state: 'ok', sentence: '1 heavy job is running (Orion: the full check, for 12 min), and 1 waiting.' });
    const gone = await one('leases', { leases: async () => leases({ leases: [lease({ state: 'gone' })] }) });
    expect(gone).toMatchObject({ state: 'warning', sentence: '“Orion: the full check” still holds an exclusive place, but its program has ended.' });
    expect(gone.fix).toMatch(/node scripts\/job\.mjs release --stale/);
    expect((await one('leases', { leases: async () => leases({ leases: [lease({ state: 'silent' })] }) })).sentence).toMatch(/its program has stopped responding/);
    const late = await one('leases', { leases: async () => leases({ leases: [lease({ began: at(3 * HOUR), limitMs: 30 * MIN })] }) });
    expect(late).toMatchObject({ state: 'warning', sentence: '“Orion: the full check” has run for 3 h, past its 30 min time limit. Other heavy jobs are waiting for it.' });
    expect(late.fix).toContain('PID 4242');
    const hold = await one('leases', { leases: async () => leases({ hold: { by: 'Robin', level: 'hold', since: at(HOUR), pid: 9, heartbeatAt: at(HOUR), state: 'lapsed', note: 'its service (PID 9) is gone' } }) });
    expect(hold).toMatchObject({ state: 'warning', sentence: 'An earlier pause of Lattice Aspect is still holding back heavy jobs (its service (PID 9) is gone).' });
    // a hold that is in force is the pause's own row, not a fault here
    expect((await one('leases', { leases: async () => leases({ hold: { by: 'Robin', level: 'hold', since: at(MIN), pid: 9, heartbeatAt: at(0), state: 'in force' } }) })).state).toBe('ok');
    expect(await one('leases', { leases: async () => ({ available: false, at: at(0), reason: 'The heavy-job leases cannot be read: no folder.' }) })).toMatchObject({ state: 'unknown', sentence: 'The heavy-job leases cannot be read: no folder.' });
  });

  it('install marker: fine with none or a live one, a warning for one left behind, naming the file to delete', async () => {
    expect(await one('update-marker')).toMatchObject({ state: 'ok' });
    const file = 'C:\\Users\\t\\.agentic-os\\updating.json';
    expect(await one('update-marker', { updateMarker: () => ({ file, marker: { began: at(MIN), expires: at(-30 * MIN), fresh: true } }) })).toMatchObject({ state: 'ok' });
    const left = await one('update-marker', { updateMarker: () => ({ file, marker: { began: at(2 * HOUR), expires: at(90 * MIN), fresh: false, why: 'it is past its expiry' } }) });
    expect(left).toMatchObject({ state: 'warning', sentence: 'An earlier update left its “updating” note behind (started 2 h ago; it is past its expiry).', fix: `Delete ${file}. The gateway already ignores it.` });
  });

  it('remote door: fine when off or listening, failing when it is on and could not take its port', async () => {
    expect(await one('remote-door')).toMatchObject({ state: 'ok', sentence: 'Remote access is off.' });
    expect(await one('remote-door', { remoteDoor: () => ({ enabled: true, listening: true, port: 4873 }) })).toMatchObject({ state: 'ok' });
    const shut = await one('remote-door', { remoteDoor: () => ({ enabled: true, listening: false, port: 4873, error: 'Port 4873 is in use by another program.' }) });
    expect(shut).toMatchObject({ state: 'failing', sentence: 'Remote access is on, but it can’t use port 4873 (Port 4873 is in use by another program).' });
    expect(await one('remote-door', { remoteDoor: () => ({ enabled: true, listening: false, port: 4873 }) })).toMatchObject({ state: 'unknown' });
  });

  it('the Claude desktop app\'s index and a .git folder in the home folder: a warning each when found', async () => {
    expect(await one('claude-app-index')).toMatchObject({ state: 'ok' });
    const problem = 'The Claude desktop app\'s conversation index was not found (C:\\x). Its conversations will read as plain Claude Code sessions until it is.';
    expect(await one('claude-app-index', { claudeAppIndex: () => problem })).toMatchObject({ state: 'warning', sentence: problem });
    expect(await one('home-git')).toMatchObject({ state: 'ok', sentence: 'No .git folder sits in your home folder.' });
    const stray = await one('home-git', { homeGit: () => 'C:\\Users\\t\\.git' });
    expect(stray).toMatchObject({ state: 'warning', sentence: 'A .git folder sits in your home folder (C:\\Users\\t\\.git), so git treats every folder under it as part of one repository unless the folder has its own.' });
    expect(stray.fix).toMatch(/rename or remove it/);
  });

  it('modules: fine when every module that is switched on started; a warning for each that did not, with why (upgrade plan 5.2)', async () => {
    expect(await one('modules')).toMatchObject({ state: 'ok', sentence: 'Every module that is switched on started.' });
    const rows = await run('modules', { modulesFailed: () => [{ id: 'news', label: 'AI news', reason: 'its cache folder cannot be read.' }, { id: 'voice', label: 'Voice', reason: 'no audio device' }] });
    expect(rows.map((r) => [r.part, r.state])).toEqual([['news', 'warning'], ['voice', 'warning']]);
    expect(rows[0]).toMatchObject({ title: 'Module: AI news', sentence: 'AI news is on but didn’t start, so it’s off until Lattice Aspect restarts: its cache folder cannot be read.' });
    expect(rows[0]!.fix).toMatch(/^Restart Lattice Aspect\. If it fails again, switch AI news off in Settings › Modules/);
  });

  it('who can open the app\'s folders: one row, ok on an ordinary single-user PC, a warning only beyond that (review of 2026-11-11)', async () => {
    const me = 'S-1-5-21-1-2-3-1001';
    const folders = (others: Array<{ sid: string; name: string; inherited?: boolean }>) => [{ dir: 'C:\\Dev\\Agentic-OS\\data', what: 'The data folder', others }, { dir: 'C:\\Dev\\Agentic-OS', what: 'Lattice Aspect\'s own folder', others }];
    const drive = [{ sid: 'S-1-5-32-545', name: 'BUILTIN\\Users', inherited: true }, { sid: 'S-1-5-11', name: 'NT AUTHORITY\\Authenticated Users', inherited: true }];
    expect(await one('folder-access')).toMatchObject({ state: 'ok', sentence: expect.stringMatching(/only by the real service/) });
    expect(await one('folder-access', { folderAccess: async () => ({ sid: me, folders: folders([]), otherAccounts: [] }) })).toMatchObject({ state: 'ok', sentence: 'Only your account, SYSTEM and Administrators can open Lattice Aspect\'s folders.' });
    // the drive root's inherited groups, and Codex's sandbox group, on a PC where nobody else signs in: said, nothing to do
    const ordinary = await one('folder-access', { folderAccess: async () => ({ sid: me, folders: folders([...drive, { sid: 'S-1-5-21-9-9-9-1010', name: 'PC\\CodexSandboxUsers' }]), otherAccounts: [] }) });
    expect(ordinary).toMatchObject({ state: 'ok', sentence: expect.stringMatching(/This PC has one account that signs in, yours, so nothing has to change/) });
    // the command reads the same in PowerShell and cmd (SIDs, no %USERNAME%), and says what narrowing the app's folder costs
    expect(ordinary.fix).toContain(`icacls "C:\\Dev\\Agentic-OS" /inheritance:r /grant:r "*${me}:(OI)(CI)F" "*S-1-5-18:(OI)(CI)F" "*S-1-5-32-544:(OI)(CI)F"`);
    expect(ordinary.fix).not.toMatch(/%USER/);
    expect(ordinary.fix).toMatch(/Some AI tools run their agents under other Windows accounts/);
    // beyond that: an explicit grant, or another account that signs in here
    expect(await one('folder-access', { folderAccess: async () => ({ sid: me, folders: folders([...drive, { sid: 'S-1-5-21-1-2-3-1002', name: 'PC\\guest-user', inherited: false }]), otherAccounts: [] }) })).toMatchObject({ state: 'warning', sentence: expect.stringMatching(/PC\\guest-user: another account could read/) });
    expect(await one('folder-access', { folderAccess: async () => ({ sid: me, folders: folders(drive), otherAccounts: ['PC\\sam'] }) })).toMatchObject({ state: 'warning', sentence: expect.stringMatching(/the other account that signs in here \(PC\\sam\)/) });
  });

  it('who can open the app\'s folders: a disabled account does not sign in, and Codex\'s sandbox accounts are named for what they are (2026-11-12)', async () => {
    const me = 'S-1-5-21-1-2-3-1001';
    const listed = [{ dir: 'C:\\Dev\\Agentic-OS\\data', what: 'The data folder' }, { dir: 'C:\\Dev\\Agentic-OS', what: 'Lattice Aspect\'s own folder' }];
    const where = 'The data folder (C:\\Dev\\Agentic-OS\\data), Lattice Aspect\'s own folder (C:\\Dev\\Agentic-OS)';
    // the drive root's grants as READ_ALL prints them: Authenticated Users' Modify comes as two rules, the second its
    // inherit-only generic form, which PowerShell's [int] makes negative
    const drive = [{ sid: 'S-1-5-18', name: 'NT AUTHORITY\\SYSTEM', inherited: true, rights: 0x1f01ff }, { sid: 'S-1-5-32-545', name: 'BUILTIN\\Users', inherited: true, rights: 0x1200a9 }, { sid: 'S-1-5-11', name: 'NT AUTHORITY\\Authenticated Users', inherited: true, rights: 0x1301bf }, { sid: 'S-1-5-11', name: 'NT AUTHORITY\\Authenticated Users', inherited: true, rights: -536805376 }];
    const profile = (rid: number, name: string) => ({ sid: `S-1-5-21-1-2-3-${rid}`, name: `PC\\${name}` });
    const account = (rid: number, name: string, disabled: boolean | null) => ({ sid: `S-1-5-21-1-2-3-${rid}`, name, disabled });
    const windows = [account(500, 'Administrator', true), account(501, 'Guest', true), account(503, 'DefaultAccount', true), account(504, 'WDAGUtilityAccount', true), account(1001, 'owner', false), account(1003, 'WsiAccount', true)];
    const sandbox = [account(1004, 'CodexSandboxOffline', false), account(1005, 'CodexSandboxOnline', false)];
    const stdout = (profiles: unknown[], accounts: unknown, allow: unknown[] = drive) => JSON.stringify({ folders: listed.map((l) => ({ dir: l.dir, allow })), profiles, accounts });
    const finding = (out: string) => one('folder-access', { folderAccess: async () => parseFolderAccess(out, listed, me) });
    const sentenceToday = (who: string) => `${where} can be opened by the other account that signs in here (${who}): another account could read the data folder's keys and change the code Lattice Aspect runs as you.`;

    // a disabled account with a profile of its own (Windows' WsiAccount) is not another account that signs in here
    expect(parseFolderAccess(stdout([profile(1001, 'owner'), profile(1003, 'WsiAccount')], windows), listed, me)).toMatchObject({ otherAccounts: [] });
    expect(await finding(stdout([profile(1001, 'owner'), profile(1003, 'WsiAccount')], windows))).toMatchObject({ state: 'ok', sentence: `${where} can be opened by the groups every folder outside a user folder inherits (Users, Authenticated Users). This PC has one account that signs in, yours, so nothing has to change.` });

    // a second person's enabled account reads exactly as before, with or without Codex's sandbox accounts beside it
    const sam = [profile(1001, 'owner'), profile(1002, 'sam'), profile(1003, 'WsiAccount')];
    expect(await finding(stdout(sam, [...windows, account(1002, 'sam', false)]))).toMatchObject({ state: 'warning', sentence: sentenceToday('PC\\sam') });
    expect(await finding(stdout([...sam, profile(1004, 'CodexSandboxOffline')], [...windows, account(1002, 'sam', false), ...sandbox]))).toMatchObject({ state: 'warning', sentence: sentenceToday('PC\\sam') });

    // only Codex's sandbox accounts beside the owner (one with a profile, one without): named for what they are, and what the
    // folders grant them decides; the drive's Authenticated Users: Modify lets a command run as them change the folders
    const codex = stdout([profile(1001, 'owner'), profile(1003, 'WsiAccount'), profile(1004, 'CodexSandboxOffline')], [...windows, ...sandbox]);
    expect(parseFolderAccess(codex, listed, me)).toMatchObject({ otherAccounts: [], sandboxAccounts: ['CodexSandboxOffline', 'CodexSandboxOnline'] });
    const changed = await finding(codex);
    expect(changed).toMatchObject({ state: 'warning', sentence: `${where} can be changed by the accounts Codex's sandbox uses to run confined commands (CodexSandboxOffline, CodexSandboxOnline), since the folders grant Users (read), Authenticated Users (modify): they are not people, but a command run as them could change Lattice Aspect's data and the code it runs as you.` });
    expect(changed.sentence).not.toMatch(/signs in here/);
    expect(changed.fix).toMatch(/Some AI tools run their agents under other Windows accounts/);
    // folders that only let them read: said, nothing has to change
    const readOnly = [{ sid: 'S-1-5-32-545', name: 'BUILTIN\\Users', inherited: true, rights: 0x1200a9 }, { sid: 'S-1-5-21-1-2-3-1010', name: 'PC\\CodexSandboxUsers', inherited: false, rights: 0x1200a9 }];
    expect(await finding(stdout([profile(1001, 'owner'), profile(1004, 'CodexSandboxOffline')], [...windows, ...sandbox], readOnly))).toMatchObject({ state: 'ok', sentence: `${where} can be read by the accounts Codex's sandbox uses to run confined commands (CodexSandboxOffline, CodexSandboxOnline), since the folders grant Users (read), CodexSandboxUsers (read); they are not people, and yours is the one account that signs in on this PC.` });
    // a grant whose rights are not known is not taken to be read only
    expect(await one('folder-access', { folderAccess: async () => ({ sid: me, folders: [{ ...listed[1]!, others: [{ sid: 'S-1-5-32-545', name: 'BUILTIN\\Users', inherited: true }] }], otherAccounts: [], sandboxAccounts: ['CodexSandboxOffline'] }) })).toMatchObject({ state: 'warning', sentence: expect.stringMatching(/^Lattice Aspect's own folder \(C:\\Dev\\Agentic-OS\) can be changed by .*\(CodexSandboxOffline\), since the folder grants Users: they are not people/) });
    // Codex's sandbox accounts that are disabled are not counted either
    expect(await finding(stdout([profile(1001, 'owner'), profile(1004, 'CodexSandboxOffline')], [...windows, account(1004, 'CodexSandboxOffline', true), account(1005, 'CodexSandboxOnline', true)]))).toMatchObject({ state: 'ok', sentence: expect.stringMatching(/This PC has one account that signs in, yours/) });

    // the disabled state could not be read: for the whole PC (Win32_UserAccount failed) or for one account, it counts as before
    expect(await finding(stdout([profile(1001, 'owner'), profile(1003, 'WsiAccount')], null))).toMatchObject({ state: 'warning', sentence: sentenceToday('PC\\WsiAccount') });
    expect(await finding(stdout([profile(1001, 'owner'), profile(1003, 'WsiAccount')], [account(1001, 'owner', false), account(1003, 'WsiAccount', null)]))).toMatchObject({ state: 'warning', sentence: sentenceToday('PC\\WsiAccount') });
    expect(parseFolderAccess('not json', listed, me)).toBeUndefined();

    // what a grant allows, in the Security tab's words
    expect([0x1f01ff, 0x10000000, 0x1301bf, -536805376, 0x116, 0x1200a9, 0x120089, undefined].map(rightsWord)).toEqual(['full control', 'full control', 'modify', 'write', 'write', 'read', 'read', undefined]);
  });
});

describe('the service\'s own sources: each check asks the service that holds the fact', () => {
  it('vault, data folder, home folder and the install\'s marker, on a disposable app', async () => {
    const t = testApp({ vault: true, vaultFiles: { 'Note.md': '# Note' } });
    const row = async (id: string) => (await t.ctx.health.run(id)).rows.find((x) => x.check === id)!;
    expect(await row('vault')).toMatchObject({ state: 'ok' });
    fs.rmSync(t.ctx.vault.root!, { recursive: true, force: true });
    expect(await row('vault')).toMatchObject({ state: 'failing' });

    expect(await row('data-folder')).toMatchObject({ state: 'ok' });
    expect(fs.readdirSync(path.join(t.config.dataDir, 'health')).filter((n) => n.startsWith('.write-probe'))).toEqual([]); // its probe file is gone again

    // the machine of a disposable app is a folder of its own: a .git there is found, the real home is never looked at
    const home = path.join(t.config.dataDir, 'health', 'no-home');
    expect(await row('home-git')).toMatchObject({ state: 'ok' });
    fs.mkdirSync(path.join(home, '.git'), { recursive: true });
    expect(await row('home-git')).toMatchObject({ state: 'warning' });

    const marker = path.join(home, '.agentic-os', 'updating.json');
    fs.mkdirSync(path.dirname(marker), { recursive: true });
    fs.writeFileSync(marker, JSON.stringify({ began: new Date(Date.now() - 2 * HOUR).toISOString(), expires: new Date(Date.now() - HOUR).toISOString(), pid: process.pid }));
    const left = await row('update-marker');
    expect(left).toMatchObject({ state: 'warning', fix: `Delete ${marker}. The gateway already ignores it.` });
    expect(left.sentence).toMatch(/it is past its expiry/);
  });


  it('a usage reading that is switched off is said for a runtime that is installed, from its folder alone', async () => {
    const t = testApp();
    const home = path.join(t.config.dataDir, 'health', 'no-home');
    expect((await t.ctx.health.run('usage')).rows).toEqual([expect.objectContaining({ id: 'usage', state: 'ok', sentence: 'No AI tool that reports its usage is installed here.' })]);
    fs.mkdirSync(path.join(home, '.claude'), { recursive: true });
    fs.mkdirSync(path.join(home, '.codex'), { recursive: true });
    const rows = (await t.ctx.health.run('usage')).rows;
    expect(rows.map((x) => [x.id, x.state, x.off])).toEqual([['usage:claude', 'ok', true], ['usage:codex', 'ok', true]]);
    expect(rows[0]!.sentence).toContain('Claude usage reading is off.');
    expect(rows[1]!.sentence).toContain('Codex usage reading is off.');
    // switched on in the configuration: no longer a thing to switch on
    t.config.providers.codexAccountUsage = true;
    expect((await t.ctx.health.run('usage')).rows.find((x) => x.id === 'usage:codex')).toMatchObject({ state: 'unknown' });
  });

  it('the live readings reach the health list through the service\'s own wiring, from the reader the context holds (2026-11-10)', async () => {
    const t = testApp();
    const home = path.join(t.config.dataDir, 'health', 'no-home');
    for (const d of ['.claude', '.codex']) fs.mkdirSync(path.join(home, d), { recursive: true });
    // Claude's live reading switched on, not asked yet (the reader of a disposable app is never started); Codex's off
    t.config.usage = { storedSignIn: { claude: true, codex: false, grok: false } };
    const rows = (await t.ctx.health.run('usage')).rows;
    expect(rows.find((x) => x.id === 'usage:claude')).toMatchObject({ state: 'unknown', sentence: 'Claude has reported no usage to this PC yet, and live usage through Claude Code’s sign-in is on. The first figure comes within a minute.' });
    expect(rows.find((x) => x.id === 'usage:claude')!.fix).toBeUndefined();
    expect(rows.find((x) => x.id === 'usage:codex')).toMatchObject({ state: 'ok', off: true, sentence: expect.stringContaining('Codex usage reading is off.') });
    // a reader put in the context afterwards (as a test does) is the one the list asks
    t.ctx.signInUsage = new StoredSignInUsage({ allowed: (id) => id === 'claude', paused: () => 'Lattice Aspect is paused.', home: path.join(t.root, 'no-sign-ins'), env: {}, fetch: (async () => { throw new Error('nothing is asked here'); }) as unknown as typeof fetch });
    expect((await t.ctx.health.run('usage')).rows.find((x) => x.id === 'usage:claude')).toMatchObject({ state: 'unknown', sentence: 'Claude has reported no usage to this PC yet, and live usage through Claude Code’s sign-in is on. Nothing is checked while Lattice Aspect is paused.' });
  });
});
