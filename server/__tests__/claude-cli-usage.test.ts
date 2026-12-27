import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CLAUDE_CLI_SOURCE, CLAUDE_CLI_USAGE_ARGS, ClaudeCliUsage, claudeCliEnvironment, claudeCliReading, claudeCliUsage, claudeCliUsageStopped, cliWords, forgetClaudeCliUsageStop } from '../platform/claude-cli-usage.js';
import { ASK_HOLD_MAX_MS, ASK_UNKNOWN_BACKOFF_MS, SIGNIN_INTERVAL_MS, SIGNIN_RETRY_MS, StoredSignInUsage, type ToolAskOutcome, type ToolUsageAsk } from '../platform/signin/scheduler.js';
import { parseClaudeUsage, readStoredSignInUsage } from '../platform/signin/readers.js';
import { CLAUDE_SOURCE } from '../platform/signin/specs.js';
import { UsageHistory } from '../platform/usage-history.js';
import { storedSignInExplain, type StoredSignInProvider } from '../../shared/usage-signin.js';
import type { ResolvedBinary } from '../providers/common.js';
import { StandIns } from './stand-in-ends.js';

/**
 * Claude's usage asked of the Claude CLI itself (the owner, 2026-11-19). Every CLI here is a stand-in
 * (fixtures/fake-claude-usage.mjs) run on this Node: no real Claude Code is started, no sign-in is read and nothing reaches
 * the network. The answer it gives is the cleaned real one from the probe on the owner's PC (fixtures/claude-get-usage.sample.json).
 */
const here = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const FIXTURE = path.join(here, 'fixtures', 'fake-claude-usage.mjs');
const SAMPLE = JSON.parse(fs.readFileSync(path.join(here, 'fixtures', 'claude-get-usage.sample.json'), 'utf8'));
const ANSWER = SAMPLE.usageControlResponse.response;
const NOW = 1_800_000_000_000;
const TOKEN = 'fixture-cli-usage-TOKEN-QQQQ7777';
/** What Node's own process start on Windows adds to any child's environment when it is missing (libuv's required
 * variables), whatever the parent passes: not the reader's. */
const WINDOWS_ADDS = process.platform === 'win32' ? ['LOGONSERVER', 'SYSTEMDRIVE', 'USERDOMAIN', 'USERNAME'] : [];

const dirs: string[] = [];
// a test that ended early leaves nothing running: each stand-in it started is ended by its exact identity, never by a number
// that may be another process's by then (stand-in-ends.ts; open fault 2, 2026-11-23)
const stands = new StandIns();
afterEach(async () => {
  forgetClaudeCliUsageStop();
  vi.restoreAllMocks();
  await stands.endAll();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
});

function dir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'claude-cli-usage-'));
  dirs.push(d);
  return d;
}
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };
async function gone(pid: number) { for (let i = 0; i < 100 && alive(pid); i++) await new Promise((r) => setTimeout(r, 50)); return !alive(pid); }

/** A reader on the stand-in CLI in one of its modes, with a log of what the stand-in saw. */
function reader(mode = 'ok', over: Partial<ConstructorParameters<typeof ClaudeCliUsage>[0]> = {}) {
  const d = dir(), log = path.join(d, 'log.jsonl'), workRoot = path.join(d, 'work');
  const binary: ResolvedBinary = { path: process.execPath, needsShell: false, prefixArgs: [FIXTURE, log, mode] };
  const env = { ...process.env, ANTHROPIC_API_KEY: 'test-not-real', ANTHROPIC_BASE_URL: 'http://127.0.0.1:9', CLAUDE_CODE_OAUTH_TOKEN: TOKEN, CLAUDECODE: '1', CLAUDE_CODE_ENTRYPOINT: 'cli', OPENAI_API_KEY: 'sk-test-not-real', NODE_OPTIONS: '--inspect', HTTPS_PROXY: 'http://127.0.0.1:9' };
  const r = new ClaudeCliUsage({ find: () => binary, env, workRoot, now: () => NOW, ...over });
  // each stand-in it starts is recorded the moment it is started (its process held by the reader), for the end below
  let last: number | undefined;
  Object.defineProperty(r, 'lastPid', { configurable: true, get: () => last, set: (pid: number | undefined) => { last = pid; stands.push(pid); } });
  const read = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const sent = () => read().filter((e) => e.event === 'in' || e.event === 'in-unparsed');
  return { r, read, sent, workRoot, spawn: () => read().find((e) => e.event === 'spawn') };
}

describe('the get_usage answer, against the real sample (Claude Code 2.1.329, 2026-11-19)', () => {
  it('becomes Claude\'s reading with the same window names and kinds as the sign-in reading, so the kept history carries on', async () => {
    const out = claudeCliReading(ANSWER, new Date(NOW).toISOString());
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    expect(out.usage).toMatchObject({ provider: 'claude', state: 'observed', source: CLAUDE_CLI_SOURCE, observedAt: new Date(NOW).toISOString(), scope: 'the Claude account signed in to Claude Code on this PC' });
    expect(out.usage.source).toMatch(/Claude CLI/);
    expect(out.usage.windows.map(({ name, kind, windowMinutes, usedPercent, resetsAt }) => ({ name, kind, windowMinutes, usedPercent, resetsAt }))).toEqual([
      { name: 'weekly window', kind: 'weekly', windowMinutes: 10080, usedPercent: 20, resetsAt: '2026-11-24T03:59:59.561Z' },
      { name: 'weekly window (Fable)', kind: 'weekly', windowMinutes: 10080, usedPercent: 19, resetsAt: '2026-11-24T03:59:59.561Z' },
    ]);
    expect(out.usage.windows.every((w) => w.source === CLAUDE_CLI_SOURCE && w.observedAt === new Date(NOW).toISOString())).toBe(true);
    expect(out.usage.notes).toEqual(['Plan reported by Claude Code: max.']);
    // exactly what the sign-in reading makes of the same figures from Anthropic's address (its parser, readers.ts)
    const signIn = parseClaudeUsage(ANSWER.response.rate_limits);
    expect(signIn.ok && signIn.windows).toEqual(out.usage.windows.map(({ source: _s, observedAt: _o, ...w }) => w));
    // and the history keeps one line per window whichever of the two read it
    const history = new UsageHistory(dir(), { now: () => NOW + 60_000 });
    const viaSignIn = { ...out.usage, source: 'Claude Code\'s own sign-in on this PC, asked live of api.anthropic.com', observedAt: new Date(NOW - 60_000).toISOString(), windows: out.usage.windows.map((w) => ({ ...w, usedPercent: 18, observedAt: new Date(NOW - 60_000).toISOString(), source: 'sign-in' })) };
    history.record([viaSignIn], NOW - 60_000);
    history.record([out.usage], NOW);
    expect(history.readings('claude', 'weekly window').map((r) => [r.usedPercent, r.source])).toEqual([[18, 'sign-in'], [20, CLAUDE_CLI_SOURCE]]);
    expect(history.readings('claude', 'weekly window (Fable)')).toHaveLength(2);
  });

  it('ignores every key it does not know, and says "no reading" in plain words for an error, no limits, or a shape it cannot read', () => {
    const at = new Date(NOW).toISOString();
    expect(claudeCliReading({ subtype: 'error', request_id: 'u1', error: 'Unknown control request subtype: get_usage' }, at)).toEqual({ ok: false, kind: 'unknown-request', reason: 'The Claude CLI does not know the usage request (its words: "Unknown control request subtype: get_usage").' });
    expect(claudeCliReading({ subtype: 'error', request_id: 'u1', error: 'Not logged in for owner@personal.example' }, at)).toEqual({ ok: false, kind: 'no-reading', reason: 'The Claude CLI answered the usage request with an error (its words: "Not logged in for [email]").' });
    expect(claudeCliReading({ subtype: 'success', response: { ...ANSWER.response, rate_limits_available: false } }, at)).toMatchObject({ ok: false, kind: 'no-reading', reason: expect.stringContaining('rate_limits_available is false') });
    expect(claudeCliReading({ subtype: 'success', response: { ...ANSWER.response, rate_limits: { five_hour: null, limits: [] } } }, at)).toMatchObject({ ok: false, kind: 'no-reading' });
    expect(claudeCliReading({ subtype: 'success', response: null }, at)).toMatchObject({ ok: false, kind: 'no-reading' });
    expect(claudeCliReading('nonsense', at)).toMatchObject({ ok: false, kind: 'no-reading' });
    // a five-hour window when the plan has one, and new keys beside it change nothing
    const more = { ...ANSWER.response, brand_new_key: { deep: [1, 2] }, rate_limits: { ...ANSWER.response.rate_limits, five_hour: { utilization: 7, resets_at: '2026-11-20T09:00:00Z' }, another_new_window: { utilization: 99 } } };
    const out = claudeCliReading({ subtype: 'success', response: more }, at);
    expect(out.ok && out.usage.windows.map((w) => [w.name, w.kind, w.usedPercent])).toEqual([['5-hour window', 'five-hour', 7], ['weekly window', 'weekly', 20], ['weekly window (Fable)', 'weekly', 19]]);
  });

  it('keeps the CLI\'s words to one bounded line with no email', () => {
    expect(cliWords('line one\n\tline two  owner@personal.example')).toBe('line one line two [email]');
    expect(cliWords('x'.repeat(500))).toHaveLength(240);
    expect(cliWords(undefined)).toBe('');
  });
});

describe('the CLI\'s own ask, against a stand-in CLI', () => {
  it('starts the CLI the probe proved, in a new empty folder of its own with an explicit small environment, writes the two control requests and never a user message, closes its input after the answer, and leaves nothing behind', async () => {
    const s = reader('ok', { env: { ...process.env, CLAUDECODE: '1', ANTHROPIC_API_KEY: 'test-not-real', CLAUDE_CODE_OAUTH_TOKEN: TOKEN, OPENAI_API_KEY: 'sk-test-not-real', NODE_OPTIONS: '--inspect', HTTPS_PROXY: 'http://127.0.0.1:9', CLAUDE_CONFIG_DIR: path.join(os.tmpdir(), 'claude-config-stand-in') } });
    const out = await s.r.ask();
    expect(out).toMatchObject({ ok: true, usage: { provider: 'claude', state: 'observed', source: CLAUDE_CLI_SOURCE } });
    const spawn = s.spawn();
    // the launch: print mode, stream-json both ways, no MCP server, no hooks, no session file, no tool at all
    expect(spawn.launch).toEqual([...CLAUDE_CLI_USAGE_ARGS]);
    const after = (f: string) => spawn.launch[spawn.launch.indexOf(f) + 1];
    expect(after('--input-format')).toBe('stream-json');
    expect(after('--output-format')).toBe('stream-json');
    expect(after('--settings')).toBe('{"disableAllHooks":true}');
    expect(after('--tools')).toBe('');
    for (const f of ['-p', '--strict-mcp-config', '--no-session-persistence', '--verbose']) expect(spawn.launch).toContain(f);
    expect(spawn.launch).not.toContain('--mcp-config');
    // its folder: new, empty, under the app's own root, and gone afterwards
    expect(spawn.cwdEntries).toEqual([]);
    expect(fs.realpathSync.native(path.dirname(spawn.cwd)).toLowerCase()).toBe(fs.realpathSync.native(s.workRoot).toLowerCase());
    expect(fs.existsSync(spawn.cwd)).toBe(false);
    // its environment: the platform allow-list, the switches the probe ran with and the owner's Claude folder; no key,
    // token, proxy, Node option or nested-session marker
    expect(spawn.env.keys.filter((k: string) => /ANTHROPIC|OPENAI|TOKEN|PROXY|NODE_OPTIONS|^CLAUDECODE$|ENTRYPOINT/.test(k))).toEqual([]);
    expect(spawn.env).toMatchObject({ mcp: 'false', ide: '0', config: path.join(os.tmpdir(), 'claude-config-stand-in') });
    expect(spawn.env.keys.filter((k: string) => !['PATH','PATHEXT', 'SYSTEMROOT', 'WINDIR', 'COMSPEC', 'TEMP', 'TMP', 'HOME', 'USERPROFILE', 'HOMEDRIVE', 'HOMEPATH', 'APPDATA', 'LOCALAPPDATA', 'LANG', 'LC_ALL', 'ENABLE_CLAUDEAI_MCP_SERVERS', 'CLAUDE_CODE_AUTO_CONNECT_IDE', 'CLAUDE_CONFIG_DIR', ...WINDOWS_ADDS].includes(k))).toEqual([]);
    // what it was sent: exactly the two control requests, no user message, and then its input closed
    const events = s.read();
    expect(s.sent().map((e) => e.message)).toEqual([
      { type: 'control_request', request_id: 'i1', request: { subtype: 'initialize' } },
      { type: 'control_request', request_id: 'u1', request: { subtype: 'get_usage', skip_behaviors: true } },
    ]);
    expect(events.some((e) => e.event === 'in' && e.message.type === 'user')).toBe(false);
    expect(events.map((e) => e.event)).toContain('stdin-closed');
    expect(await gone(s.r.lastPid!)).toBe(true);
    // nothing of the initialize answer (its account and email) is kept
    expect(JSON.stringify(out)).not.toMatch(/personal\.example|Claude Ultra|organization/);
    expect(s.r.started).toBe(1);
  });

  it('the environment holds only an absolute, plain local Claude folder', () => {
    expect(claudeCliEnvironment({ PATH: 'p', CLAUDE_CONFIG_DIR: '\\\\server\\share\\claude' }).CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(claudeCliEnvironment({ PATH: 'p', CLAUDE_CONFIG_DIR: 'relative\\claude' }).CLAUDE_CONFIG_DIR).toBeUndefined();
    expect(claudeCliEnvironment({ PATH: 'p', ANTHROPIC_AUTH_TOKEN: TOKEN, CLAUDE_CODE_USE_BEDROCK: '1' })).toEqual({ PATH: 'p', ENABLE_CLAUDEAI_MCP_SERVERS: 'false', CLAUDE_CODE_AUTO_CONNECT_IDE: '0' });
  });

  it('one process at a time: a second ask while one runs gets the same answer', async () => {
    const s = reader('ok');
    const [a, b] = await Promise.all([s.r.ask(), s.r.ask()]);
    expect(a).toBe(b);
    expect(s.r.started).toBe(1);
    expect(s.read().filter((e) => e.event === 'spawn')).toHaveLength(1);
  });

  it('a CLI that does not answer is ended by the hard timer, by its own handle, and the ask says why', async () => {
    const s = reader('silent', { killMs: 1500 });
    const started = Date.now();
    const out = await s.r.ask();
    expect(out).toEqual({ ok: false, kind: 'no-reading', reason: 'The Claude CLI gave no usage answer within 1.5 seconds, so it was ended.' });
    expect(Date.now() - started).toBeLessThan(10_000);
    expect(await gone(s.r.lastPid!)).toBe(true);
  });

  it('a CLI that answers but does not leave when its input closes is ended by its handle a few seconds later; the reading stands', async () => {
    const s = reader('stubborn');
    const out = await s.r.ask();
    expect(out.ok).toBe(true);
    expect(s.read().map((e) => e.event)).toContain('stdin-closed');
    expect(await gone(s.r.lastPid!)).toBe(true);
  });

  it('usage parity: an assistant or result message ends it at once, is recorded, and the CLI is never asked again in this service\'s life', async () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const s = reader('spend-before');
    const out = await s.r.ask();
    expect(out).toMatchObject({ ok: false, kind: 'stopped', reason: expect.stringContaining('wrote a "assistant" message, which means a model turn') });
    expect(await gone(s.r.lastPid!)).toBe(true);
    expect(claudeCliUsageStopped()).toMatchObject({ reason: expect.stringContaining('does not ask the Claude CLI for usage again'), at: new Date(NOW).toISOString() });
    expect(warn).toHaveBeenCalledTimes(1);
    // no second process: not from this reader, nor from another one made in the same process
    expect(await s.r.ask()).toMatchObject({ ok: false, kind: 'stopped' });
    const other = reader('ok');
    expect(await other.r.ask()).toMatchObject({ ok: false, kind: 'stopped' });
    expect(s.r.started + other.r.started).toBe(1);
    // a result after the answer: the reading is not kept, and the stop holds the same way
    forgetClaudeCliUsageStop();
    const after = reader('spend-after');
    expect(await after.r.ask()).toMatchObject({ ok: false, kind: 'stopped', reason: expect.stringContaining('"result"') });
    expect(claudeCliUsageStopped()).toBeDefined();
  });

  it('an error answer, no limits, an early exit or a refused option is "no reading from the CLI" with its own words kept; an unknown request or option says so', async () => {
    expect(await reader('error-unknown').r.ask()).toMatchObject({ ok: false, kind: 'unknown-request', reason: expect.stringContaining('does not know the usage request') });
    expect(await reader('error-other').r.ask()).toEqual({ ok: false, kind: 'no-reading', reason: 'The Claude CLI answered the usage request with an error (its words: "stand-in: not logged in, [email]").' });
    expect(await reader('unavailable').r.ask()).toMatchObject({ ok: false, kind: 'no-reading', reason: expect.stringContaining('rate_limits_available is false') });
    expect(await reader('garbage').r.ask()).toMatchObject({ ok: false, kind: 'no-reading', reason: expect.stringContaining('held no usage window') });
    expect(await reader('exit-unknown-option').r.ask()).toEqual({ ok: false, kind: 'unknown-request', reason: 'The Claude CLI did not accept how this reading starts it (its words: "error: unknown option \'--no-session-persistence\'").' });
    expect(await reader('exit-plain').r.ask()).toEqual({ ok: false, kind: 'no-reading', reason: 'The Claude CLI ended before it answered the usage request (exit code 2; its words: "Something went wrong [email] fatal: stand-in failure").' });
  });

  it('reads past a warning line, other messages and its own requests to the host (never answered), and refuses an answer too large to be one', async () => {
    expect((await reader('noise').r.ask()).ok).toBe(true);
    const asks = reader('asks-back');
    expect((await asks.r.ask()).ok).toBe(true);
    // nothing was written back to it: still only the two control requests
    expect(asks.sent()).toHaveLength(2);
    const huge = reader('huge');
    expect(await huge.r.ask()).toMatchObject({ ok: false, kind: 'no-reading', reason: expect.stringContaining('more than a usage answer holds') });
    expect(await gone(huge.r.lastPid!)).toBe(true);
  });

  it('finds the CLI the way the app does, starts no wrapper and nothing when none is installed, and knows when a managed Claude turn is starting', async () => {
    const asked: string[] = [];
    let work: Array<{ provider: string; phase: string }> = [];
    const r = claudeCliUsage({ resolve: (p) => { asked.push(p); return undefined; } }, () => ({ work: () => work }));
    expect(await r.ask()).toEqual({ ok: false, kind: 'missing', reason: 'Claude Code (claude) was not found on this PC, so the Claude CLI was not asked.' });
    expect(asked).toEqual(['claude']);
    expect(r.started).toBe(0);
    expect(r.held()).toBe(false);
    work = [{ provider: 'codex', phase: 'starting' }, { provider: 'claude', phase: 'running' }];
    expect(r.held()).toBe(false);
    work = [{ provider: 'claude', phase: 'starting' }];
    expect(r.held()).toBe(true);
    const wrapper = new ClaudeCliUsage({ find: () => ({ path: 'C:\\tools\\claude.cmd', needsShell: true }) });
    expect(await wrapper.ask()).toMatchObject({ ok: false, kind: 'missing', reason: expect.stringContaining('command wrapper') });
    const broken = new ClaudeCliUsage({ find: () => ({ path: 'x', needsShell: false, unavailableReason: 'The launcher has no supported executable.' }) });
    expect(await broken.ask()).toMatchObject({ ok: false, kind: 'missing', reason: expect.stringContaining('no supported executable') });
    expect(wrapper.started + broken.started).toBe(0);
  });
});

// ------------------------------------------------------------------------------------------- the scheduler's order

/** Claude's sign-in in a fixture home, and Anthropic's address as a fake fetch: the fallback, exactly as before. */
function signedIn(): string {
  const d = dir();
  fs.mkdirSync(path.join(d, '.claude'), { recursive: true });
  fs.writeFileSync(path.join(d, '.claude', '.credentials.json'), JSON.stringify({ claudeAiOauth: { accessToken: TOKEN, expiresAt: NOW + 7 * 86_400_000, subscriptionType: 'max' } }));
  return d;
}
const anthropic = { seven_day: { utilization: 33, resets_at: '2027-01-19T08:00:00Z' } };
function fetcher(status = 200) {
  const calls: string[] = [];
  const fn = (async (url: URL | string) => { calls.push(String(url)); return new Response(JSON.stringify(status === 200 ? anthropic : { error: 'x' }), { status, headers: { 'content-type': 'application/json' } }); }) as unknown as typeof fetch;
  return { fn, calls };
}
/** A stand-in for the tool's ask that answers what the test says and counts the asks. */
function standIn(answers: Array<ToolAskOutcome | (() => ToolAskOutcome)>) {
  let i = 0, busy = false;
  const ask: ToolUsageAsk & { asks: number; busy: (b: boolean) => void } = {
    name: 'the Claude CLI', asks: 0,
    held: () => busy,
    busy: (b) => { busy = b; },
    ask: async () => { ask.asks++; const a = answers[Math.min(i++, answers.length - 1)]!; return typeof a === 'function' ? a() : a; },
  };
  return ask;
}
const cliReading = (): ToolAskOutcome => claudeCliReading(ANSWER, new Date(NOW).toISOString());
function scheduler(ask: ToolUsageAsk | undefined, opts: { status?: number; on?: StoredSignInProvider[]; paused?: () => string | undefined } = {}) {
  const clock = { t: NOW }, on = new Set(opts.on ?? ['claude']), f = fetcher(opts.status);
  const s = new StoredSignInUsage({ allowed: (id) => on.has(id), paused: opts.paused ?? (() => undefined), home: signedIn(), env: {}, fetch: f.fn, now: () => clock.t, version: '9.9.9', ...(ask ? { asks: { claude: ask } } : {}) });
  return { s, clock, on, f };
}

describe('the order when Claude\'s switch is on: the CLI first, then the sign-in exactly as before', () => {
  it('the CLI\'s reading stands and the sign-in is not read; the switch\'s paragraph and the report say how', async () => {
    const ask = standIn([cliReading]);
    const { s, f } = scheduler(ask);
    expect(await s.tick()).toBe(true);
    expect(ask.asks).toBe(1);
    expect(f.calls).toEqual([]);
    expect(s.readings()).toEqual([expect.objectContaining({ provider: 'claude', state: 'observed', source: CLAUDE_CLI_SOURCE })]);
    const claude = s.report().providers[0]!;
    expect(claude).toMatchObject({ provider: 'claude', on: true, state: 'ok', via: 'cli', lastReadVia: 'cli' });
    expect(claude.explain).toBe(storedSignInExplain('Claude Code', 'Anthropic', undefined, 'the Claude CLI'));
    expect(claude.explain).toMatch(/^Lattice Aspect asks the Claude CLI on this PC for your usage figure first, with no message and no model turn: Claude Code uses its own sign-in for that and renews it itself when it has lapsed/);
    expect(claude.explain).toMatch(/If Claude Code is signed out, sign in with Claude Code itself\./);
    // the other providers keep their own paragraph and way
    expect(s.report().providers[1]).toMatchObject({ provider: 'codex', via: 'sign-in', explain: storedSignInExplain('Codex', 'OpenAI') });
  });

  it('no reading from the CLI: the sign-in is read as before, with the CLI\'s words beside the figure', async () => {
    const ask = standIn([{ ok: false, kind: 'no-reading', reason: 'The Claude CLI answered the usage request with an error (its words: "x").' }]);
    const { s, f } = scheduler(ask);
    await s.tick();
    expect(f.calls).toEqual([CLAUDE_SOURCE.url]);
    const row = s.readings()[0]!;
    expect(row).toMatchObject({ provider: 'claude', state: 'observed', source: expect.stringContaining('Claude Code\'s own sign-in') });
    expect(row.windows.map((w) => [w.name, w.usedPercent])).toEqual([['weekly window', 33]]);
    expect(row.notes).toContain('The Claude CLI answered the usage request with an error (its words: "x"). This figure was read through Claude Code\'s own sign-in instead.');
    expect(s.report().providers[0]).toMatchObject({ state: 'ok', lastReadVia: 'sign-in' });
  });

  it('both give nothing: one failure with both reasons, retried on the scheduler\'s terms (one minute, then five), the CLI asked each time', async () => {
    const ask = standIn([{ ok: false, kind: 'no-reading', reason: 'The Claude CLI gave no usage answer within 15 seconds, so it was ended.' }]);
    const { s, clock } = scheduler(ask, { status: 503 });
    await s.tick();
    expect(s.report().providers[0]).toMatchObject({ state: 'failed', reason: 'The Claude CLI gave no usage answer within 15 seconds, so it was ended. Anthropic answered with an error (503).' });
    expect(s.readings()[0]!.notes[0]).toMatch(/^The live reading through the Claude CLI and Claude Code's own sign-in failed just now: The Claude CLI gave no usage answer/);
    clock.t = NOW + SIGNIN_RETRY_MS - 1;
    expect(await s.tick()).toBe(false);
    clock.t = NOW + SIGNIN_RETRY_MS;
    expect(await s.tick()).toBe(true);
    clock.t += SIGNIN_RETRY_MS;
    expect(await s.tick()).toBe(false);
    expect(ask.asks).toBe(2);
  });

  it('a CLI that does not know the request is left unasked for six hours while the sign-in is read every five minutes', async () => {
    const ask = standIn([{ ok: false, kind: 'unknown-request', reason: 'The Claude CLI does not know the usage request (its words: "Unknown control request subtype: get_usage").' }, cliReading]);
    const { s, clock, f } = scheduler(ask);
    await s.tick();
    expect(ask.asks).toBe(1);
    expect(f.calls).toHaveLength(1);
    expect(s.readings()[0]!.notes).toContain('The Claude CLI does not know the usage request (its words: "Unknown control request subtype: get_usage"); it is not asked again for six hours. This figure was read through Claude Code\'s own sign-in instead.');
    for (let k = 1; k * SIGNIN_INTERVAL_MS < ASK_UNKNOWN_BACKOFF_MS; k++) { clock.t = NOW + k * SIGNIN_INTERVAL_MS; expect(await s.tick()).toBe(true); }
    expect(ask.asks).toBe(1);
    expect(f.calls.length).toBeGreaterThan(60);
    clock.t = NOW + ASK_UNKNOWN_BACKOFF_MS + SIGNIN_INTERVAL_MS;
    await s.tick();
    expect(ask.asks).toBe(2);
    expect(s.report().providers[0]).toMatchObject({ state: 'ok', lastReadVia: 'cli' });
  });

  it('waits while a managed Claude turn of the app\'s is starting (at most two minutes), and asks nothing while paused or with the switch off', async () => {
    let paused: string | undefined;
    const ask = standIn([cliReading]);
    const { s, clock, on, f } = scheduler(ask, { paused: () => paused });
    ask.busy(true);
    expect(await s.tick()).toBe(false);
    clock.t += 30_000;
    expect(await s.tick()).toBe(false);
    ask.busy(false);
    expect(await s.tick()).toBe(true);
    expect(ask.asks).toBe(1);
    // held past the cap: it goes ahead
    clock.t += SIGNIN_INTERVAL_MS;
    ask.busy(true);
    expect(await s.tick()).toBe(false);
    clock.t += ASK_HOLD_MAX_MS;
    expect(await s.tick()).toBe(true);
    expect(ask.asks).toBe(2);
    // paused: neither the CLI nor the sign-in
    paused = 'Lattice Aspect is paused.';
    clock.t += SIGNIN_INTERVAL_MS;
    ask.busy(false);
    expect(await s.tick()).toBe(false);
    paused = undefined;
    // switched off: nothing runs, and the reading goes
    on.delete('claude');
    s.changed('claude');
    expect(await s.tick()).toBe(false);
    expect(ask.asks).toBe(2);
    expect(f.calls).toEqual([]);
    expect(s.readings()).toEqual([]);
    expect(s.report().providers[0]).toMatchObject({ on: false, state: 'off', via: 'cli' });
  });

  it('with the real reader on a stand-in CLI: the reading comes from the CLI and no sign-in is opened or sent', async () => {
    const s0 = reader('ok');
    const { s, f } = scheduler(s0.r);
    expect(await s.tick()).toBe(true);
    expect(f.calls).toEqual([]);
    expect(s.readings()[0]).toMatchObject({ provider: 'claude', state: 'observed', source: CLAUDE_CLI_SOURCE });
    expect(JSON.stringify([s.readings(), s.report()])).not.toContain(TOKEN);
    // and its usage parity stop stays visible on the row read through the sign-in afterwards
    forgetClaudeCliUsageStop();
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const spend = reader('spend-before');
    const second = scheduler(spend.r);
    await second.s.tick();
    expect(second.f.calls).toEqual([CLAUDE_SOURCE.url]);
    expect(second.s.readings()[0]!.notes.some((n) => /means a model turn/.test(n) && /read through Claude Code's own sign-in instead/.test(n))).toBe(true);
  });

  it('a scheduler with no ask is exactly as before (the stand-in and test services are given none)', async () => {
    const { s, f } = scheduler(undefined);
    await s.tick();
    expect(f.calls).toEqual([CLAUDE_SOURCE.url]);
    expect(s.report().providers[0]).toMatchObject({ via: 'sign-in', explain: storedSignInExplain('Claude Code', 'Anthropic') });
    expect(s.report().providers[0]!.lastReadVia).toBeUndefined();
    const direct = await readStoredSignInUsage(CLAUDE_SOURCE, { allowed: () => true, home: signedIn(), env: {}, fetch: fetcher().fn, now: () => NOW });
    expect(direct.ok && direct.usage.windows).toEqual(s.readings()[0]!.windows);
  });
});

describe('the guard', () => {
  const root = path.resolve(here, '..', '..');
  const src = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

  it('the CLI reader reads no credential and opens no sign-in, sits outside platform/signin/, and only the real service hands it in', () => {
    const text = src('server/platform/claude-cli-usage.ts');
    expect(text).not.toMatch(/\.credentials\.json|openStoredSignIn|readStoredSignInUsage|authorization|bearer|\bfetch\s*\(|readFileSync|readFile\(/i);
    expect(text).not.toMatch(/taskkill|\/IM\b|killall/i);
    // the scheduler runs no program itself: it is handed the ask
    expect(src('server/platform/signin/scheduler.ts')).not.toMatch(/node:child_process|claude-cli-usage\.js'/);
    const app = src('server/app.ts');
    expect(app).toMatch(/const asks = real \? \{ asks: \{ claude: claudeCliUsage\(providers, \(\) => agents\.managed\) \} \} : \{\};/);
    const importers = ['server', 'shared', 'client/src'].flatMap((d) => fs.readdirSync(path.join(root, d), { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && /\.tsx?$/.test(e.name) && !/__tests__|\.test\./.test(path.join(e.parentPath, e.name))).map((e) => path.relative(root, path.join(e.parentPath, e.name)).replace(/\\/g, '/'))).filter((rel) => /claude-cli-usage\.js'/.test(src(rel)));
    expect(importers).toEqual(['server/app.ts']);
  });
});
