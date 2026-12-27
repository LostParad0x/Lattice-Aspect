import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { openStoredSignIn, tomlSetsKey, type SignInDeps } from '../platform/signin/core.js';
import { CLAUDE_SOURCE, CODEX_SOURCE, GROK_SOURCE, USAGE_SOURCES } from '../platform/signin/specs.js';
import { parseClaudeUsage, parseCodexUsage, parseGrokUsage, readStoredSignInUsage } from '../platform/signin/readers.js';
import { SIGNIN_INTERVAL_MS, SIGNIN_RETRY_MS, StoredSignInUsage, mergeStoredSignIn } from '../platform/signin/scheduler.js';
import { UsageHistory } from '../platform/usage-history.js';
import { storedSignInExplain, type StoredSignInProvider } from '../../shared/usage-signin.js';
import type { ProviderUsage } from '../../shared/orchestration.js';
import type { DetectedAgent } from '../../shared/agent-detect.js';
import { checkConfig } from '../config/schema.js';
import { connectedUsage, crewUsage } from '../platform/usage.js';
import { agentPlaces } from '../platform/routes.js';
import { call, testApp, NO_PAGE_KEY } from './helpers.js';

// Live usage through each tool's own sign-in (upgrade plan, 2026-11-10; the Grok CLI's again since 2026-11-12). Every
// sign-in here is a fixture file in a temporary home and every provider is a fake fetch: no real tool's file is opened
// and no provider is asked.
const TOKEN = 'fixture-live-usage-TOKEN-ZZZZ9999yyyy8888';
// Grok's sign-in file: the entry the CLI's README named (until 2026-11-12 the only one read), and an entry as Grok 1.0.77
// and OpenQuota's fixtures lay it out, an address and a client id; any entry's `key` counts now
const GROK_README_ENTRY = 'https://accounts.x.ai/sign-in';
const GROK_ENTRY = 'https://auth.x.ai::fixture-client-id';
const NOW = 1_800_000_000_000;
const ORIGIN = 'http://127.0.0.1:4871';
const homes: string[] = [];
afterEach(() => { for (const d of homes.splice(0)) fs.rmSync(d, { recursive: true, force: true }); vi.restoreAllMocks(); });

function home(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'signin-usage-'));
  homes.push(dir);
  return dir;
}
function put(dir: string, segs: string[], name: string, doc: unknown): void {
  fs.mkdirSync(path.join(dir, ...segs), { recursive: true });
  fs.writeFileSync(path.join(dir, ...segs, name), JSON.stringify(doc));
}
/** A JWT with only an `exp` (seconds), as a sign-in's token may be; the signature is never checked here or by the app. */
const jwt = (expMs: number, tag = 'a') => `eyJhbGciOiJub25lIn0.${Buffer.from(JSON.stringify({ exp: Math.floor(expMs / 1000), tag })).toString('base64url')}.fixture-signature`;
/** A home holding the three tools' sign-ins, shaped as docs/research/usage-sources.md and OpenQuota describe them. */
function signedInHome(over: { claudeExpires?: number } = {}): string {
  const dir = home();
  put(dir, ['.claude'], '.credentials.json', { claudeAiOauth: { accessToken: TOKEN, refreshToken: 'fixture-refresh-never-used', expiresAt: over.claudeExpires ?? NOW + 3_600_000, subscriptionType: 'max', rateLimitTier: 'default_claude_max_20x' } });
  put(dir, ['.codex'], 'auth.json', { OPENAI_API_KEY: null, tokens: { access_token: TOKEN, refresh_token: 'fixture-refresh-never-used', id_token: 'fixture-id', account_id: 'acct-fixture-1' }, last_refresh: '2026-11-01T00:00:00Z' });
  put(dir, ['.grok'], 'auth.json', { [GROK_ENTRY]: { key: TOKEN, refresh_token: 'fixture-refresh-never-used', expires_at: new Date(NOW + 3_600_000).toISOString() } });
  return dir;
}

type Call = { url: string; init: RequestInit };
function fetcher(answer: (c: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fn = (async (url: URL | string, init: RequestInit) => { const c = { url: String(url), init }; calls.push(c); return answer(c); }) as unknown as typeof fetch;
  return { fn, calls };
}
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } });
const header = (c: Call, name: string) => Object.entries((c.init.headers ?? {}) as Record<string, string>).find(([k]) => k.toLowerCase() === name.toLowerCase())?.[1];
const deps = (dir: string, over: Partial<SignInDeps> = {}): SignInDeps => ({ allowed: () => true, home: dir, env: {}, now: () => NOW, version: '9.9.9', ...over });

const CLAUDE_ANSWER = { five_hour: { utilization: 23, resets_at: '2027-01-15T10:00:00Z' }, seven_day: { utilization: 61.5, resets_at: '2027-01-19T08:00:00Z' }, seven_day_sonnet: { utilization: 12, resets_at: '2027-01-19T08:00:00Z' }, seven_day_opus: null, extra_usage: { is_enabled: false, used_credits: 0, monthly_limit: null } };
const CODEX_ANSWER = { plan_type: 'plus', rate_limit: { allowed: true, limit_reached: false, primary_window: { used_percent: 34, limit_window_seconds: 18000, reset_after_seconds: 3600, reset_at: 1_800_003_600 }, secondary_window: { used_percent: 71, limit_window_seconds: 604800, reset_after_seconds: 200000, reset_at: 1_800_200_000 } }, credits: { has_credits: false, balance: '0' } };
/** xAI's billing answer, in the shape of OpenQuota's captured fixture (grok/fixtures/credits.json), with a month for its period. */
const GROK_ANSWER = { config: { creditUsagePercent: 42, currentPeriod: { type: 'USAGE_PERIOD_TYPE_MONTHLY', start: '2027-01-01T00:00:00Z', end: '2027-02-01T00:00:00Z' }, onDemandCap: { val: 0 }, isUnifiedBillingUser: true } };
const GROK_SETTINGS = { subscription_tier_display: 'SuperGrok' };
const answerFor = (url: string): unknown => (url.includes('anthropic') ? CLAUDE_ANSWER : url.includes('chatgpt') ? CODEX_ANSWER : url.endsWith('/v1/settings') ? GROK_SETTINGS : GROK_ANSWER);

describe('the specs, against fixture files', () => {
  it('Claude Code: ~/.claude/.credentials.json (or CLAUDE_CONFIG_DIR), its token, expiry and plan; api.anthropic.com only', async () => {
    const h = await openStoredSignIn(CLAUDE_SOURCE.signIn, deps(signedInHome()));
    expect(h.state).toBe('ready');
    expect(h.facts).toEqual({ plan: 'max', tier: 'default_claude_max_20x' });
    expect(h.expiresAt).toBe(NOW + 3_600_000);
    const other = home();
    put(other, [], '.credentials.json', { claudeAiOauth: { accessToken: TOKEN } });
    expect((await openStoredSignIn(CLAUDE_SOURCE.signIn, deps(home(), { env: { CLAUDE_CONFIG_DIR: other } }))).state).toBe('ready');
    expect(CLAUDE_SOURCE.signIn.hosts).toEqual(['api.anthropic.com']);
  });

  it('Codex: ~/.codex/auth.json (or CODEX_HOME, or ~/.config/codex), tokens.access_token and the account id; chatgpt.com only', async () => {
    const h = await openStoredSignIn(CODEX_SOURCE.signIn, deps(signedInHome()));
    expect(h.state).toBe('ready');
    expect(h.facts).toEqual({ account: 'acct-fixture-1' });
    const cfg = home();
    put(cfg, ['.config', 'codex'], 'auth.json', { tokens: { access_token: TOKEN, account_id: 'acct-2' } });
    expect((await openStoredSignIn(CODEX_SOURCE.signIn, deps(cfg))).facts).toEqual({ account: 'acct-2' });
    const named = home();
    put(named, [], 'auth.json', { tokens: { access_token: TOKEN } });
    expect((await openStoredSignIn(CODEX_SOURCE.signIn, deps(home(), { env: { CODEX_HOME: named } }))).state).toBe('ready');
    // an API-key-only file holds no sign-in this reader uses
    const keyOnly = home();
    put(keyOnly, ['.codex'], 'auth.json', { OPENAI_API_KEY: 'sk-fixture' });
    expect((await openStoredSignIn(CODEX_SOURCE.signIn, deps(keyOnly))).state).toBe('unreadable');
    expect(CODEX_SOURCE.signIn.hosts).toEqual(['chatgpt.com']);
  });

  it('Grok CLI: ~/.grok/auth.json (or GROK_HOME), the `key` of any entry, so Grok 1.0.77\'s layout reads and the README\'s entry still does; cli-chat-proxy.grok.com only (2026-11-12)', async () => {
    // the owner's block said "sign-in file was found but holds no sign-in this app can use": the key was under another entry
    expect(await openStoredSignIn(GROK_SOURCE.signIn, deps(signedInHome()))).toMatchObject({ state: 'ready', expiresAt: NOW + 3_600_000 });
    const readme = home();
    put(readme, ['.grok'], 'auth.json', { [GROK_README_ENTRY]: { key: TOKEN } });
    expect((await openStoredSignIn(GROK_SOURCE.signIn, deps(readme))).state).toBe('ready');
    const named = home();
    put(named, [], 'auth.json', { 'any-name-at-all': { key: TOKEN } });
    expect((await openStoredSignIn(GROK_SOURCE.signIn, deps(home(), { env: { GROK_HOME: named } }))).state).toBe('ready');
    // nothing there: not signed in, which is no fault, with its few words for the row
    expect(await openStoredSignIn(GROK_SOURCE.signIn, deps(home()))).toMatchObject({ state: 'none', reason: 'Grok CLI has no sign-in on this PC. Sign in with Grok CLI itself.', brief: 'not signed in to Grok CLI' });
    expect(GROK_SOURCE.signIn.hosts).toEqual(['cli-chat-proxy.grok.com']);
  });

  it('Grok CLI: only an entry\'s own `key` is a sign-in; the first entry that holds one is the one sent, nothing else of the file', async () => {
    const open = async (doc: unknown) => { const dir = home(); put(dir, ['.grok'], 'auth.json', doc); const f = fetcher(() => json(GROK_ANSWER)); const h = await openStoredSignIn(GROK_SOURCE.signIn, deps(dir, { fetch: f.fn })); if (h.state === 'ready') await h.get(GROK_SOURCE.url, GROK_SOURCE.headers); return { h, f }; };
    const several = await open({ key: 'fixture-top-level-never-sent', empty: { refresh_token: 'fixture-refresh-never-used' }, [GROK_ENTRY]: { key: ` ${TOKEN} `, refresh_token: 'fixture-refresh-never-used' }, 'https://auth.x.ai::other': { key: 'fixture-second-entry-not-sent' } });
    expect(several.h.state).toBe('ready');
    expect(several.f.calls.map((c) => header(c, 'Authorization'))).toEqual([`Bearer ${TOKEN}`]);
    const unreadable = { state: 'unreadable', reason: 'Grok CLI\'s sign-in file was found but holds no sign-in this app can use.' };
    for (const doc of [{ key: TOKEN }, { [GROK_ENTRY]: [TOKEN] }, { [GROK_ENTRY]: { key: 12345 } }, { [GROK_ENTRY]: { key: { value: TOKEN } } }, { [GROK_ENTRY]: { key: 'has a space' } }, { [GROK_ENTRY]: { refresh_token: 'fixture-refresh-never-used' } }, []]) {
      const { h, f } = await open(doc);
      expect(h, JSON.stringify(doc)).toMatchObject(unreadable);
      expect(f.calls).toHaveLength(0);
    }
  });

  it('Grok CLI: a lapsed sign-in asks nothing, by the token\'s own JWT exp first, else the entry\'s expires_at or expires; an unlapsed entry is used before a lapsed one', async () => {
    const lapsed = { state: 'expired', reason: 'Grok CLI\'s sign-in has lapsed. Open the Grok CLI once so it renews it, or run grok login. This app never renews it.' };
    const open = async (doc: unknown) => { const dir = home(); put(dir, ['.grok'], 'auth.json', doc); const f = fetcher(() => json(GROK_ANSWER)); const out = await readStoredSignInUsage(GROK_SOURCE, deps(dir, { fetch: f.fn })); return { out, f, h: await openStoredSignIn(GROK_SOURCE.signIn, deps(dir)) }; };
    for (const doc of [{ a: { key: jwt(NOW - 1000) } }, { a: { key: TOKEN, expires_at: new Date(NOW - 1000).toISOString() } }, { a: { key: TOKEN, expires: new Date(NOW - 60_000).toISOString() } }, { a: { key: jwt(NOW - 1000), expires_at: new Date(NOW + 86_400_000).toISOString() } }]) {
      const { out, f, h } = await open(doc);
      expect(h, JSON.stringify(doc)).toMatchObject(lapsed);
      expect(out).toEqual({ ok: false, stage: 'expired', reason: lapsed.reason });
      expect(f.calls).toHaveLength(0);
    }
    // the JWT's exp is read before the entry's: an entry date that has passed does not lapse a token whose exp has not
    expect((await open({ a: { key: jwt(NOW + 3_600_000), expires_at: new Date(NOW - 1000).toISOString() } })).h).toMatchObject({ state: 'ready', expiresAt: Math.floor((NOW + 3_600_000) / 1000) * 1000 });
    // a lapsed first entry gives way to one that has not lapsed; Go's zero time is no expiry
    const second = await open({ old: { key: jwt(NOW - 1000, 'old') }, fresh: { key: jwt(NOW + 3_600_000, 'fresh') } });
    expect(second.h.state).toBe('ready');
    expect(header(second.f.calls[0]!, 'Authorization')).toBe(`Bearer ${jwt(NOW + 3_600_000, 'fresh')}`);
    expect((await open({ a: { key: TOKEN, expires_at: '0001-01-01T00:00:00Z' } })).h.state).toBe('ready');
  });

  it('Grok CLI set up for a company sign-in: this app does not read its usage, and opens and sends nothing (2026-11-10, two reviews)', async () => {
    const company = (what: string) => ({ state: 'company', reason: `Set up for a company sign-in (${what}), so this app does not read its usage.`, brief: 'company sign-in, not read' });
    const f = fetcher(() => json(GROK_ANSWER));
    // the README's company proxy, its own sign-in program and its own OIDC sign-in, in the environment
    for (const name of ['GROK_CLI_CHAT_PROXY_BASE_URL', 'GROK_AUTH_PROVIDER_COMMAND', 'GROK_OIDC_ISSUER', 'GROK_OIDC_CLIENT_ID']) {
      expect(await openStoredSignIn(GROK_SOURCE.signIn, deps(signedInHome(), { fetch: f.fn, env: { [name]: 'https://corp.example.com/x' } }))).toMatchObject(company(`${name} is set`));
    }
    // or in its config.toml (under GROK_HOME when that is set), checked before any sign-in file: here there is none at all
    const cfgHome = (toml: string) => { const dir = home(); fs.mkdirSync(path.join(dir, '.grok'), { recursive: true }); fs.writeFileSync(path.join(dir, '.grok', 'config.toml'), toml); return dir; };
    const command = 'an auth_provider_command in its config.toml', oidc = 'an OIDC sign-in in its config.toml';
    for (const toml of ["[auth]\nauth_provider_command = 'C:\\corp\\grok-auth.exe'\nauth_provider_label = \"Example Corp\"\n", '[auth]\n"auth_provider_command" = "/usr/local/bin/corp-auth"\n', "auth.auth_provider_command = 'corp-auth'\n", 'auth = { auth_provider_command = "corp-auth", auth_token_ttl = 3600 }\n']) {
      expect(await openStoredSignIn(GROK_SOURCE.signIn, deps(cfgHome(toml), { fetch: f.fn })), toml).toMatchObject(company(command));
    }
    for (const toml of ['[grok_com_config.oidc]\nissuer = "https://corp.example.com"\nclient_id = "x"\n', "grok_com_config.oidc.issuer = 'https://corp.example.com'\n", 'grok_com_config = { oidc = { issuer = "https://corp.example.com" } }\n']) {
      expect(await openStoredSignIn(GROK_SOURCE.signIn, deps(cfgHome(toml), { fetch: f.fn })), toml).toMatchObject(company(oidc));
    }
    const named = home();
    fs.writeFileSync(path.join(named, 'config.toml'), '[auth]\n  auth_provider_command = "/usr/local/bin/corp-auth"\n');
    expect((await openStoredSignIn(GROK_SOURCE.signIn, deps(home(), { fetch: f.fn, env: { GROK_HOME: named } }))).state).toBe('company');
    // a commented-out line, a look-alike key, or another setting, is no company sign-in
    const plain = signedInHome();
    fs.writeFileSync(path.join(plain, '.grok', 'config.toml'), '# auth_provider_command = "/usr/local/bin/corp-auth"\n  # [grok_com_config.oidc]\nmy_auth_provider_command = "x"\nauth_provider_label = "Example Corp"\n[ui]\ntheme = "dark"\n');
    expect((await openStoredSignIn(GROK_SOURCE.signIn, deps(plain, { fetch: f.fn }))).state).toBe('ready');
    expect(await readStoredSignInUsage(GROK_SOURCE, deps(signedInHome(), { fetch: f.fn, env: { GROK_CLI_CHAT_PROXY_BASE_URL: 'https://grok-proxy.example.com/v1' } }))).toEqual({ ok: false, stage: 'company', reason: company('GROK_CLI_CHAT_PROXY_BASE_URL is set').reason, brief: 'company sign-in, not read' });
    expect(f.calls).toHaveLength(0);
  });

  it('a TOML key is found in each spelling and only where it is the key itself (tomlSetsKey)', () => {
    for (const text of ['auth_provider_command = 1', '  auth_provider_command="x"', '"auth_provider_command" = 1', "'auth_provider_command'=1", 'auth.auth_provider_command = 1', 'auth = { auth_provider_command = 1 }', 'auth = {x = 1, auth_provider_command = 2}', '[auth.auth_provider_command]']) expect(tomlSetsKey(text, 'auth_provider_command'), text).toBe(true);
    for (const text of ['# auth_provider_command = 1', '   #auth_provider_command = 1', 'my_auth_provider_command = 1', 'auth_provider_commandX = 1', 'auth_provider_label = 1', 'x = "auth_provider_command"']) expect(tomlSetsKey(text, 'auth_provider_command'), text).toBe(false);
    expect(tomlSetsKey('[grok_com_config.oidc]', 'oidc')).toBe(true);
    expect(tomlSetsKey('a.b = 1', 'a.b')).toBe(false);
  });

  it('a folder a tool\'s environment variable names that is a network, device or unusual path is refused before any file is touched, for every provider (2026-11-10)', async () => {
    const stat = vi.spyOn(fsp, 'stat'), read = vi.spyOn(fsp, 'readFile');
    const f = fetcher(() => json({}));
    for (const [spec, name] of [[CLAUDE_SOURCE, 'CLAUDE_CONFIG_DIR'], [CODEX_SOURCE, 'CODEX_HOME'], [GROK_SOURCE, 'GROK_HOME']] as const) {
      for (const value of ['\\\\files.example.invalid\\share\\sign-in', '//files.example.invalid/share/sign-in', '\\\\?\\C:\\sign-in', '\\\\.\\pipe\\sign-in', '\\sign-in']) {
        const h = await openStoredSignIn(spec.signIn, deps(home(), { fetch: f.fn, env: { [name]: value } }));
        expect(h, `${name}=${value}`).toMatchObject({ state: 'unreadable', reason: `${name} names a folder this app does not read a sign-in from (a network, device or unusual path).` });
      }
    }
    // not one file was looked at, and nothing was asked
    expect(stat).not.toHaveBeenCalled();
    expect(read).not.toHaveBeenCalled();
    expect(f.calls).toHaveLength(0);
    // a plain local folder is used as before
    const named = home();
    put(named, [], '.credentials.json', { claudeAiOauth: { accessToken: TOKEN } });
    expect((await openStoredSignIn(CLAUDE_SOURCE.signIn, deps(home(), { env: { CLAUDE_CONFIG_DIR: named } }))).state).toBe('ready');
    expect(stat).toHaveBeenCalled();
  });

  it('a refused sign-in says what the tool\'s own documentation says to do: Grok CLI, open it once or grok login; the others, open the tool once', async () => {
    const denied = fetcher(() => json({}, 401));
    expect(await readStoredSignInUsage(CLAUDE_SOURCE, deps(signedInHome(), { fetch: denied.fn }))).toEqual({ ok: false, stage: 'answer', reason: 'Claude Code\'s provider did not accept the sign-in (401). Open Claude Code once so it renews it.' });
    const forbidden = fetcher(() => json({}, 403));
    expect(await readStoredSignInUsage(GROK_SOURCE, deps(signedInHome(), { fetch: forbidden.fn }))).toEqual({ ok: false, stage: 'answer', reason: 'Grok CLI\'s provider did not accept the sign-in (403). Open the Grok CLI once so it renews it, or run grok login.' });
    // a refused billing ask is the end of it: the plan's address is not asked
    expect(forbidden.calls.map((c) => c.url)).toEqual([GROK_SOURCE.url]);
  });

  it('every usage address is https on the spec\'s own host; no spec sets the headers the core owns', () => {
    for (const s of USAGE_SOURCES) {
      for (const url of [s.url, ...(s.fallbackUrls ?? []), ...(s.plan ? [s.plan.url] : [])]) {
        const u = new URL(url);
        expect(u.protocol).toBe('https:');
        expect(s.signIn.hosts).toContain(u.hostname);
        // never the reset-credit addresses (one of them spends a credit), never a token renewal
        expect(url).not.toMatch(/reset-credits|consume|oauth\/token|oauth2|refresh/);
      }
      expect(Object.keys(s.headers).map((k) => k.toLowerCase())).not.toEqual(expect.arrayContaining(['authorization']));
      expect(Object.keys(s.headers).map((k) => k.toLowerCase())).not.toContain('user-agent');
    }
  });
});

describe('the parsers', () => {
  it('Claude: a realistic answer, a partial one and garbage', () => {
    const full = parseClaudeUsage(CLAUDE_ANSWER);
    expect(full).toEqual({ ok: true, notes: [], windows: [
      { name: '5-hour window', kind: 'five-hour', windowMinutes: 300, usedPercent: 23, resetsAt: '2027-01-15T10:00:00.000Z' },
      { name: 'weekly window', kind: 'weekly', windowMinutes: 10080, usedPercent: 61.5, resetsAt: '2027-01-19T08:00:00.000Z' },
      { name: 'weekly window (Sonnet)', kind: 'weekly', windowMinutes: 10080, usedPercent: 12, resetsAt: '2027-01-19T08:00:00.000Z' },
    ] });
    // the Fable limit (the owner, 2026-11-12: Claude's own card showed all models at 95% and Fable at 35%, the app one unnamed
    // bar): Anthropic's key for it is seven_day_overage_included, listed after the general weekly window; the answer's
    // keys with no name in Claude Code are not windows here
    const fable = parseClaudeUsage({ seven_day: { utilization: 95, resets_at: '2027-01-19T08:00:00Z' }, seven_day_overage_included: { utilization: 35, resets_at: '2027-01-19T08:00:00Z' }, seven_day_opus: null, seven_day_omelette: { utilization: 4 }, seven_day_oauth_apps: null });
    expect(fable).toEqual({ ok: true, notes: [], windows: [
      { name: 'weekly window', kind: 'weekly', windowMinutes: 10080, usedPercent: 95, resetsAt: '2027-01-19T08:00:00.000Z' },
      { name: 'weekly window (Fable)', kind: 'weekly', windowMinutes: 10080, usedPercent: 35, resetsAt: '2027-01-19T08:00:00.000Z' },
    ] });
    // what the answer really holds for it (his row still showed one meter after the first fix): `limits`, one entry per
    // model with its own name, percent used and reset; the shape is Claude Code's own and OpenQuota's fixture
    const scoped = parseClaudeUsage({ seven_day: { utilization: 96, resets_at: '2027-01-19T08:00:00Z' }, seven_day_sonnet: null, limits: [
      { kind: 'weekly_scoped', group: 'weekly', percent: 37, resets_at: '2027-01-19T08:00:00Z', scope: { model: { display_name: 'Fable' } } },
      { kind: 'weekly_scoped', percent: 12, scope: { model: { display_name: 'Opus' } } },
      // not a per-model weekly limit, no model, no figure, or a name that is not a plain word: none is a window
      { kind: 'session', percent: 5, scope: { model: { display_name: 'Fable' } } },
      { kind: 'weekly_scoped', percent: 5, scope: {} },
      { kind: 'weekly_scoped', percent: 'lots', scope: { model: { display_name: 'Haiku' } } },
      { kind: 'weekly_scoped', percent: 5, scope: { model: { display_name: '<b>x</b>' } } },
      'x', null,
    ] });
    expect(scoped).toEqual({ ok: true, notes: [], windows: [
      { name: 'weekly window', kind: 'weekly', windowMinutes: 10080, usedPercent: 96, resetsAt: '2027-01-19T08:00:00.000Z' },
      { name: 'weekly window (Fable)', kind: 'weekly', windowMinutes: 10080, usedPercent: 37, resetsAt: '2027-01-19T08:00:00.000Z' },
      { name: 'weekly window (Opus)', kind: 'weekly', windowMinutes: 10080, usedPercent: 12 },
    ] });
    // named both ways in one answer, it is one window
    expect((parseClaudeUsage({ seven_day_overage_included: { utilization: 35 }, limits: [{ kind: 'weekly_scoped', percent: 36, scope: { model: { display_name: 'Fable' } } }] }) as { windows: unknown[] }).windows).toHaveLength(1);
    const partial = parseClaudeUsage({ seven_day: { utilization: 5 }, five_hour: { utilization: 'lots' } });
    expect(partial).toEqual({ ok: true, notes: [], windows: [{ name: 'weekly window', kind: 'weekly', windowMinutes: 10080, usedPercent: 5 }] });
    for (const g of [null, 'x', [], {}, { five_hour: { utilization: -3 } }, { seven_day: { utilization: Infinity } }, { seven_day: 7 }]) expect(parseClaudeUsage(g)).toMatchObject({ ok: false, reason: expect.stringMatching(/Anthropic/) });
  });

  it('Codex: a realistic answer, a partial one and garbage', () => {
    const full = parseCodexUsage(CODEX_ANSWER, NOW);
    expect(full).toMatchObject({ ok: true, plan: 'plus', windows: [
      { name: '5-hour window (primary)', usedPercent: 34, windowMinutes: 300, kind: 'five-hour', resetsAt: new Date(1_800_003_600_000).toISOString() },
      { name: 'weekly window (secondary)', usedPercent: 71, windowMinutes: 10080, kind: 'weekly', resetsAt: new Date(1_800_200_000_000).toISOString() },
    ], notes: ['Plan reported by Codex: plus.'] });
    const partial = parseCodexUsage({ rate_limit: { secondary_window: { used_percent: 9, reset_after_seconds: 60 } } }, NOW);
    expect(partial).toEqual({ ok: true, notes: [], windows: [{ name: 'window (secondary)', usedPercent: 9, resetsAt: new Date(NOW + 60_000).toISOString() }] });
    for (const g of [null, 'x', {}, { rate_limit: [] }, { rate_limit: { primary_window: { used_percent: '34' } } }, { rate_limit: { primary_window: null } }]) expect(parseCodexUsage(g, NOW)).toMatchObject({ ok: false, reason: expect.stringMatching(/OpenAI/) });
  });

  it('Grok: OpenQuota\'s captured answer, a month, a percentage left out, partial ones and garbage (2026-11-12)', () => {
    // OpenQuota's grok/fixtures/credits.json: a weekly period, 99 % used
    const captured = { config: { creditUsagePercent: 99.0, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2026-06-30T21:36:52.140114+00:00', end: '2026-07-07T21:36:52.140114+00:00' }, onDemandCap: { val: 0 }, onDemandUsed: { val: 0 }, isUnifiedBillingUser: true, prepaidBalance: { val: 0 }, topUpMethod: 'TOP_UP_METHOD_SAVED_PAYMENT_METHOD', billingPeriodStart: '2026-06-30T21:36:52.140114+00:00', billingPeriodEnd: '2026-07-07T21:36:52.140114+00:00' } };
    expect(parseGrokUsage(captured)).toEqual({ ok: true, notes: [], windows: [{ name: 'weekly window', kind: 'weekly', usedPercent: 99, windowMinutes: 10080, resetsAt: '2026-07-07T21:36:52.140Z' }] });
    // any other period is the billing period, by that name, with its length
    expect(parseGrokUsage(GROK_ANSWER)).toEqual({ ok: true, notes: [], windows: [{ name: 'billing period', kind: 'other', usedPercent: 42, windowMinutes: 31 * 1440, resetsAt: '2027-02-01T00:00:00.000Z' }] });
    // a seven-day span is weekly whatever its type says; a percentage written as text is read
    expect(parseGrokUsage({ config: { creditUsagePercent: '3.5', currentPeriod: { start: '2027-01-01T00:00:00Z', end: '2027-01-08T00:00:00Z' } } })).toMatchObject({ ok: true, windows: [{ name: 'weekly window', kind: 'weekly', usedPercent: 3.5, windowMinutes: 10080 }] });
    // the answer leaves a zero out: with its period named, a missing percentage is 0; with neither, there is no reading
    expect(parseGrokUsage({ config: { currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: '2027-01-01T00:00:00Z', end: '2027-01-08T00:00:00Z' } } })).toMatchObject({ ok: true, windows: [{ name: 'weekly window', usedPercent: 0 }] });
    expect(parseGrokUsage({ config: { creditUsagePercent: 10 } })).toEqual({ ok: true, notes: [], windows: [{ name: 'billing period', kind: 'other', usedPercent: 10 }] });
    expect(parseGrokUsage({ config: { creditUsagePercent: 10, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY' } } })).toEqual({ ok: true, notes: [], windows: [{ name: 'weekly window', kind: 'weekly', usedPercent: 10, windowMinutes: 10080 }] });
    for (const g of [null, 'x', [], {}, { creditUsagePercent: 10 }, { config: {} }, { config: { creditUsagePercent: 'half' } }, { config: { creditUsagePercent: -1 } }, { config: { creditUsagePercent: 5, currentPeriod: { start: '2027-01-08T00:00:00Z', end: '2027-01-01T00:00:00Z' } } }]) expect(parseGrokUsage(g), JSON.stringify(g)).toMatchObject({ ok: false, reason: expect.stringMatching(/xAI/) });
  });
});

describe('one read through the core', () => {
  it('asks each provider\'s usage address once, with its named headers, and gives a reading marked as the tool\'s own sign-in', async () => {
    const dir = signedInHome();
    const f = fetcher((c) => json(answerFor(c.url)));
    // the three read from a file; Cursor's and Antigravity's stores are signin-usage-stores.test.ts's
    for (const s of [CLAUDE_SOURCE, CODEX_SOURCE, GROK_SOURCE]) {
      const out = await readStoredSignInUsage(s, deps(dir, { fetch: f.fn }));
      expect(out.ok, s.provider).toBe(true);
      if (!out.ok) continue;
      expect(out.usage).toMatchObject({ provider: s.provider, state: 'observed', source: expect.stringContaining(`${s.signIn.tool}'s own sign-in`), observedAt: new Date(NOW).toISOString() });
      expect(out.usage.windows.length).toBeGreaterThan(0);
    }
    // the Grok CLI's billing address, then its plan's (a GET each)
    expect(f.calls.map((c) => c.url)).toEqual([CLAUDE_SOURCE.url, CODEX_SOURCE.url, GROK_SOURCE.url, GROK_SOURCE.plan!.url]);
    expect(f.calls.every((c) => c.init.method === 'GET' && c.init.redirect === 'manual' && c.init.body === undefined)).toBe(true);
    expect(header(f.calls[0]!, 'anthropic-beta')).toBe('oauth-2025-04-20');
    expect(header(f.calls[1]!, 'ChatGPT-Account-Id')).toBe('acct-fixture-1');
    expect(f.calls.slice(2).map((c) => [header(c, 'X-XAI-Token-Auth'), header(c, 'Accept'), header(c, 'Authorization')])).toEqual([['xai-grok-cli', 'application/json', `Bearer ${TOKEN}`], ['xai-grok-cli', 'application/json', `Bearer ${TOKEN}`]]);
    // the core's own User-Agent, never another program's
    expect(f.calls.every((c) => header(c, 'User-Agent') === 'AgenticOS/9.9.9 (usage reading)')).toBe(true);
  });

  it('Grok: the plan comes from its settings address; that address failing or naming nothing is no fault and no plan', async () => {
    const dir = signedInHome();
    const ok = await readStoredSignInUsage(GROK_SOURCE, deps(dir, { fetch: fetcher((c) => json(answerFor(c.url))).fn }));
    expect(ok).toEqual({ ok: true, usage: { provider: 'grok', state: 'observed', source: 'Grok CLI\'s own sign-in on this PC, asked live of cli-chat-proxy.grok.com', observedAt: new Date(NOW).toISOString(), scope: 'the xAI account signed in to the Grok CLI on this PC', notes: ['Plan reported by xAI: SuperGrok.'], windows: [{ name: 'billing period', kind: 'other', usedPercent: 42, windowMinutes: 31 * 1440, resetsAt: '2027-02-01T00:00:00.000Z', observedAt: new Date(NOW).toISOString(), source: 'Grok CLI\'s own sign-in on this PC, asked live of cli-chat-proxy.grok.com' }] } });
    for (const settings of [() => json({}, 500), () => json({ subscription_tier_display: { name: 'x' } }), () => json({ other: 1 })]) {
      const out = await readStoredSignInUsage(GROK_SOURCE, deps(dir, { fetch: fetcher((c) => (c.url.endsWith('/v1/settings') ? settings() : json(GROK_ANSWER))).fn }));
      expect(out).toMatchObject({ ok: true, usage: { notes: [] } });
    }
  });

  it('an answer that is not a usage reading is no reading, with why; an error answer gives the core\'s sentence', async () => {
    const dir = signedInHome();
    const odd = await readStoredSignInUsage(CLAUDE_SOURCE, deps(dir, { fetch: fetcher(() => json({ hello: 'world' })).fn }));
    expect(odd).toEqual({ ok: false, stage: 'answer', reason: 'Anthropic’s answer held no usage window this app recognises.' });
    const denied = await readStoredSignInUsage(CODEX_SOURCE, deps(dir, { fetch: fetcher(() => json({}, 401)).fn }));
    expect(denied).toEqual({ ok: false, stage: 'answer', reason: 'Codex\'s provider did not accept the sign-in (401). Open Codex once so it renews it.' });
    const grok = await readStoredSignInUsage(GROK_SOURCE, deps(dir, { fetch: fetcher(() => json({ credits: 120 })).fn }));
    expect(grok).toEqual({ ok: false, stage: 'answer', reason: 'xAI’s billing answer held no config section.' });
  });

  it('a provider that is off opens nothing and asks nothing', async () => {
    for (const spec of [CLAUDE_SOURCE, GROK_SOURCE]) {
      let touched = 0;
      const f = fetcher(() => json(CLAUDE_ANSWER));
      const d: SignInDeps = { allowed: () => false, get home() { touched++; return signedInHome(); }, get env() { touched++; return {}; }, fetch: f.fn };
      const out = await readStoredSignInUsage(spec, d);
      expect(out).toMatchObject({ ok: false, stage: 'off' });
      expect(touched).toBe(0);
      expect(f.calls).toHaveLength(0);
    }
  });

  it('an expired sign-in asks nothing and gives the core\'s message', async () => {
    const f = fetcher(() => json(CLAUDE_ANSWER));
    const out = await readStoredSignInUsage(CLAUDE_SOURCE, deps(signedInHome({ claudeExpires: NOW - 1000 }), { fetch: f.fn }));
    expect(out).toEqual({ ok: false, stage: 'expired', reason: 'Claude Code\'s sign-in has lapsed. Open Claude Code once and it renews it; this app never does.' });
    expect(f.calls).toHaveLength(0);
  });

  it('a request is a GET or a POST to the spec\'s own host, over https; the core\'s headers and a body on a GET are refused', async () => {
    const f = fetcher(() => json({}));
    const h = await openStoredSignIn(GROK_SOURCE.signIn, deps(signedInHome(), { fetch: f.fn }));
    const refused = [
      await h.request('https://elsewhere.example.com/v1/billing'),
      await h.request('http://cli-chat-proxy.grok.com/v1/billing'),
      await h.request(GROK_SOURCE.url, { method: 'DELETE' as 'GET' }),
      await h.request(GROK_SOURCE.url, { headers: { Authorization: 'Bearer other' } }),
      await h.request(GROK_SOURCE.url, { headers: { 'user-agent': 'grok-cli/1.0.77' } }),
      await h.request(GROK_SOURCE.url, { body: {} }),
      await h.request(GROK_SOURCE.url, { method: 'POST', body: { big: 'x'.repeat(5000) } }),
    ];
    expect(refused.every((a) => !a.ok && a.status === 0 && /^Refused/.test(a.error ?? ''))).toBe(true);
    expect(f.calls).toHaveLength(0);
    // a POST carries the spec's small JSON body, as JSON
    await h.request(GROK_SOURCE.url, { method: 'POST', body: {} });
    expect(f.calls).toHaveLength(1);
    expect(f.calls[0]!.init).toMatchObject({ method: 'POST', body: '{}', redirect: 'manual' });
    expect(header(f.calls[0]!, 'Content-Type')).toBe('application/json');
  });
});

/** A scheduler on fixtures with a clock the test moves. */
function scheduler(opts: { on?: StoredSignInProvider[]; paused?: () => string | undefined; fetch: typeof fetch; dir?: string; clock?: { t: number }; env?: Record<string, string> }) {
  const clock = opts.clock ?? { t: NOW };
  const on = new Set(opts.on ?? ['claude']);
  const s = new StoredSignInUsage({ allowed: (id) => on.has(id), paused: opts.paused ?? (() => undefined), home: opts.dir ?? signedInHome(), env: opts.env ?? {}, fetch: opts.fetch, now: () => clock.t, version: '9.9.9' });
  return { s, clock, on };
}

describe('the schedule', () => {
  it('asks a provider at most every five minutes', async () => {
    const f = fetcher((c) => json(answerFor(c.url)));
    const { s, clock } = scheduler({ fetch: f.fn });
    expect(await s.tick()).toBe(true);
    expect(s.report().providers[0]).toMatchObject({ provider: 'claude', on: true, state: 'ok', lastReadingAt: new Date(NOW).toISOString() });
    clock.t += 60_000;
    expect(await s.tick()).toBe(false);
    clock.t = NOW + SIGNIN_INTERVAL_MS - 1;
    expect(await s.tick()).toBe(false);
    clock.t = NOW + SIGNIN_INTERVAL_MS;
    expect(await s.tick()).toBe(true);
    expect(f.calls).toHaveLength(2);
  });

  it('a failure backs off one minute, then five, and is shown with its reason and age; it raises nothing', async () => {
    const f = fetcher(() => json({ error: 'busy' }, 503));
    const { s, clock } = scheduler({ fetch: f.fn });
    await s.tick();
    expect(s.report().providers[0]).toMatchObject({ state: 'failed', reason: 'Anthropic answered with an error (503).', lastAttemptAt: new Date(NOW).toISOString() });
    clock.t = NOW + SIGNIN_RETRY_MS - 1;
    expect(await s.tick()).toBe(false);
    clock.t = NOW + SIGNIN_RETRY_MS;
    expect(await s.tick()).toBe(true);
    const second = clock.t;
    clock.t = second + SIGNIN_RETRY_MS;
    expect(await s.tick()).toBe(false);
    clock.t = second + SIGNIN_INTERVAL_MS;
    expect(await s.tick()).toBe(true);
    clock.t += 3 * 60_000;
    // the row says why and how long ago, and has no figure
    expect(s.readings()).toEqual([expect.objectContaining({ provider: 'claude', state: 'unavailable', windows: [], notes: ['The live reading through Claude Code\'s own sign-in failed 3 minutes ago: Anthropic answered with an error (503).'] })]);
    expect(f.calls).toHaveLength(3);
  });

  it('asks one at a time, across providers', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const f = fetcher(async (c) => { await gate; return json(answerFor(c.url)); });
    const { s } = scheduler({ on: ['claude', 'codex', 'grok'], fetch: f.fn });
    const first = s.tick();
    await new Promise((r) => setTimeout(r, 20));
    expect(await s.tick()).toBe(false);
    expect(await s.tick()).toBe(false);
    expect(f.calls).toHaveLength(1);
    release();
    expect(await first).toBe(true);
    expect(await s.tick()).toBe(true);
    expect(await s.tick()).toBe(true);
    expect(await s.tick()).toBe(false);
    expect(f.calls.map((c) => new URL(c.url).hostname)).toEqual(['api.anthropic.com', 'chatgpt.com', 'cli-chat-proxy.grok.com', 'cli-chat-proxy.grok.com']);
    expect(s.report().providers.filter((p) => p.on).map((p) => p.state)).toEqual(['ok', 'ok', 'ok']);
  });

  it('nothing to read and no fault (not signed in, a company sign-in) is a skip, never a failed ask: a plain note with its few words, asked again in five minutes (2026-11-12)', async () => {
    const f = fetcher((c) => json(answerFor(c.url)));
    const empty = home();
    const { s, clock } = scheduler({ on: ['claude', 'grok'], fetch: f.fn, dir: empty });
    await s.tick(); await s.tick();
    expect(s.report().providers.filter((p) => p.on).map((p) => [p.provider, p.state, p.reason])).toEqual([
      ['claude', 'skipped', 'Claude Code has no sign-in on this PC. Sign in with Claude Code itself.'],
      ['grok', 'skipped', 'Grok CLI has no sign-in on this PC. Sign in with Grok CLI itself.'],
    ]);
    expect(s.readings().map((r) => [r.provider, r.state, r.brief, r.notes])).toEqual([
      ['claude', 'unavailable', 'not signed in to Claude Code', ['Claude Code has no sign-in on this PC. Sign in with Claude Code itself.']],
      ['grok', 'unavailable', 'not signed in to Grok CLI', ['Grok CLI has no sign-in on this PC. Sign in with Grok CLI itself.']],
    ]);
    expect(JSON.stringify([s.readings(), s.report()])).not.toMatch(/fail/i);
    expect(f.calls).toHaveLength(0);
    // no one-minute retry; at five minutes it looks again, and a sign-in made meanwhile is read
    clock.t += SIGNIN_RETRY_MS;
    expect(await s.tick()).toBe(false);
    put(empty, ['.grok'], 'auth.json', { [GROK_ENTRY]: { key: TOKEN } });
    clock.t = NOW + SIGNIN_INTERVAL_MS;
    await s.tick(); await s.tick();
    expect(s.report().providers.filter((p) => p.on).map((p) => p.state)).toEqual(['skipped', 'ok']);
    // a company sign-in is a skip in its own words
    const company = scheduler({ on: ['grok'], fetch: f.fn, env: { GROK_OIDC_ISSUER: 'https://corp.example.com' } });
    await company.s.tick();
    expect(company.s.report().providers.find((p) => p.provider === 'grok')).toMatchObject({ state: 'skipped', reason: 'Set up for a company sign-in (GROK_OIDC_ISSUER is set), so this app does not read its usage.' });
    expect(company.s.readings()[0]!.brief).toBe('company sign-in, not read');
  });

  it('asks nothing while paused, and only providers that are on', async () => {
    let paused: string | undefined = 'Lattice Aspect is paused.';
    const f = fetcher((c) => json(answerFor(c.url)));
    const { s, on } = scheduler({ on: ['codex'], fetch: f.fn, paused: () => paused });
    expect(await s.tick()).toBe(false);
    expect(s.report().providers.find((p) => p.provider === 'codex')).toMatchObject({ state: 'paused', reason: expect.stringMatching(/paused/) });
    expect(s.report().providers.filter((p) => p.state === 'off').map((p) => p.provider)).toEqual(['claude', 'grok', 'antigravity']);
    paused = undefined;
    expect(await s.tick()).toBe(true);
    expect(await s.tick()).toBe(false);
    expect(f.calls.map((c) => c.url)).toEqual([CODEX_SOURCE.url]);
    expect(s.readings().map((r) => r.provider)).toEqual(['codex']);
    // turned off: the reading goes at once and nothing more is asked
    on.delete('codex');
    s.changed('codex');
    expect(s.readings()).toEqual([]);
    expect(s.asked).toBe(1);
  });
});

describe('the readings join the usage row and its history', () => {
  it('a newer live reading stands for its provider, Grok gets a row, and the history keeps it like any other source', async () => {
    const dir = home();
    const f = fetcher((c) => json(answerFor(c.url)));
    const { s } = scheduler({ on: ['claude', 'codex', 'grok'], fetch: f.fn, dir: signedInHome() });
    await s.tick(); await s.tick(); await s.tick();
    const older: ProviderUsage = { provider: 'codex', state: 'observed', source: 'Codex rollout telemetry', observedAt: new Date(NOW - 60_000).toISOString(), scope: 'x', windows: [], notes: [] };
    const none: ProviderUsage = { provider: 'claude', state: 'unavailable', source: 'Claude Code turn output', scope: 'y', windows: [], notes: [] };
    const merged = mergeStoredSignIn([none, older], s.readings());
    expect(merged.map((p) => [p.provider, p.state])).toEqual([['claude', 'observed'], ['codex', 'observed'], ['grok', 'observed']]);
    expect(merged.every((p) => p.source.includes('own sign-in'))).toBe(true);
    const history = new UsageHistory(dir, { now: () => NOW });
    expect(history.record(merged, NOW)).toBe(6);
    expect(history.readings('claude', 'weekly window')).toEqual([{ at: new Date(NOW).toISOString(), usedPercent: 61.5, resetsAt: '2027-01-19T08:00:00.000Z', source: expect.stringContaining('Claude Code\'s own sign-in') }]);
    expect(history.readings('codex', 'weekly window (secondary)')[0]?.usedPercent).toBe(71);
    expect(history.readings('grok', 'billing period')).toEqual([{ at: new Date(NOW).toISOString(), usedPercent: 42, resetsAt: '2027-02-01T00:00:00.000Z', source: expect.stringContaining('Grok CLI\'s own sign-in') }]);
    // a newer reading from another source keeps its place
    const newer = { ...older, observedAt: new Date(NOW + 60_000).toISOString() };
    expect(mergeStoredSignIn([newer], s.readings()).find((p) => p.provider === 'codex')?.source).toBe('Codex rollout telemetry');
  });

  it('a reading that is on with no figure says why in its own words, and stands for a provider that reported nothing else (2026-11-10)', async () => {
    let paused: string | undefined;
    const f = fetcher(() => json({ error: 'busy' }, 503));
    const { s } = scheduler({ on: ['claude', 'codex'], fetch: f.fn, paused: () => paused });
    // switched on, not asked yet
    expect(s.readings().map((r) => [r.provider, r.state, r.notes])).toEqual([
      ['claude', 'unavailable', ['The live reading through Claude Code\'s own sign-in is on; the first reading comes within a minute.']],
      ['codex', 'unavailable', ['The live reading through Codex\'s own sign-in is on; the first reading comes within a minute.']],
    ]);
    paused = 'Lattice Aspect is paused.';
    expect(s.readings()[0]!.notes).toEqual(['The live reading through Claude Code\'s own sign-in is on; nothing is asked while Lattice Aspect is paused.']);
    paused = undefined;
    await s.tick();
    // Claude reported nothing else: the live reading's failure is the row, not "reads no credentials ... status line"
    const nothing: ProviderUsage = { provider: 'claude', state: 'unavailable', source: 'Claude Code turn output, transcripts and its status line', scope: 'y', windows: [], notes: ['Lattice Aspect reads no credentials and calls no private endpoint, so ... its statusLine entry ...'] };
    const merged = mergeStoredSignIn([nothing], s.readings()).find((p) => p.provider === 'claude')!;
    expect(merged).toMatchObject({ state: 'unavailable', source: expect.stringContaining('Claude Code\'s own sign-in'), notes: ['The live reading through Claude Code\'s own sign-in failed just now: Anthropic answered with an error (503).'] });
    // an older reading from another source keeps its figure, with the live reading's sentence beside it
    const old: ProviderUsage = { provider: 'codex', state: 'stale', source: 'Codex rollout telemetry', observedAt: new Date(NOW - 33 * 3_600_000).toISOString(), scope: 'x', windows: [{ name: 'weekly window (primary)', kind: 'weekly', usedPercent: 5 }], notes: [] };
    expect(mergeStoredSignIn([old], s.readings()).find((p) => p.provider === 'codex')).toMatchObject({ state: 'stale', source: 'Codex rollout telemetry', notes: ['The live reading through Codex\'s own sign-in is on; the first reading comes within a minute.'] });
    // a live reading gone stale (seven hours, as after a pause) still stands over an older one, and over nothing, as stale
    const liveOld: ProviderUsage = { ...old, source: 'Codex\'s own sign-in on this PC, asked live of chatgpt.com', observedAt: new Date(NOW - 7 * 3_600_000).toISOString() };
    expect(mergeStoredSignIn([old], [liveOld])[0]).toMatchObject({ state: 'stale', source: liveOld.source });
    expect(mergeStoredSignIn([{ ...nothing, provider: 'codex' }], [liveOld])[0]).toMatchObject({ state: 'stale', source: liveOld.source });
    expect(mergeStoredSignIn([{ ...old, state: 'observed', observedAt: new Date(NOW - 60_000).toISOString() }], [liveOld])[0]!.source).toBe('Codex rollout telemetry');
  });
});

describe('the config key and the one Grok row', () => {
  it('usage.storedSignIn.<provider> is checked as true or false, and reads off when not set', () => {
    expect(checkConfig({ usage: { storedSignIn: { claude: true, grok: false } } })).toEqual({ config: { usage: { storedSignIn: { claude: true, grok: false } } }, problems: [] });
    expect(checkConfig({ usage: { storedSignIn: { codex: 'yes' } } }).problems).toEqual(['"usage.storedSignIn.codex" must be true or false; it was left out.']);
    expect(testApp().config.usage).toEqual({ storedSignIn: { claude: false, codex: false, grok: false, cursor: false, antigravity: false } });
  });

  const grokReading: ProviderUsage = { provider: 'grok', state: 'observed', source: 'Grok CLI\'s own sign-in', observedAt: new Date(NOW).toISOString(), scope: 'z', windows: [{ name: 'weekly window', kind: 'weekly', usedPercent: 30, resetsAt: new Date(NOW + 86_400_000).toISOString() }], notes: [] };
  const at = new Date(NOW).toISOString();
  const cli = { id: 'grok-cli', name: 'Grok CLI', installed: true } as DetectedAgent;

  it('an installed Grok CLI has one row, "Grok": its live reading when on, and where to turn it on when off', () => {
    const off = connectedUsage({ checkedAt: at, providers: [] }, [cli], false, NOW).agents;
    expect(off).toEqual([expect.objectContaining({ id: 'grok', name: 'Grok', state: 'unknown', source: 'No provider-reported source on this PC', windows: [] })]);
    expect(off[0]!.notes[0]).toMatch(/read only through the sign-in the Grok CLI keeps on this PC, and that reading is off\. It can be turned on in Settings\.$/);
    const row = connectedUsage({ checkedAt: at, providers: [grokReading] }, [cli], false, NOW).agents[0];
    expect(row).toMatchObject({ id: 'grok', name: 'Grok', state: 'observed', weekly: { remainingPercent: 70 } });
    // on and not signed in: the reading's own few words stand
    const signedOut: ProviderUsage = { provider: 'grok', state: 'unavailable', source: 'Grok CLI\'s own sign-in on this PC', scope: 'z', windows: [], notes: ['Grok CLI has no sign-in on this PC. Sign in with Grok CLI itself.'], brief: 'not signed in to Grok CLI' };
    expect(connectedUsage({ checkedAt: at, providers: [signedOut] }, [cli], false, NOW).agents[0]).toMatchObject({ id: 'grok', state: 'unknown', brief: 'not signed in to Grok CLI', notes: signedOut.notes });
  });

  it('Grok Bot (Nova) and the Grok CLI are one allowance: one row named Grok, never "Grok CLI" beside "Grok Bot (Nova)", and Nova takes the Grok reading (the owner, 2026-11-12)', () => {
    const both = connectedUsage({ checkedAt: at, providers: [grokReading] }, [cli], true, NOW).agents;
    expect(both.map((a) => a.name)).toEqual(['Grok', 'ChatGPT (Aura)']);
    expect(both[0]).toMatchObject({ id: 'grok', state: 'observed', weekly: { remainingPercent: 70 } });
    // with no Grok CLI installed, the row is still the one Grok row, from Nova
    const remote = connectedUsage({ checkedAt: at, providers: [grokReading] }, [], true, NOW).agents;
    expect(remote.map((a) => [a.id, a.name, a.state])).toEqual([['aura', 'ChatGPT (Aura)', 'unknown'], ['grok', 'Grok', 'observed']]);
    expect(JSON.stringify([both, remote])).not.toMatch(/Grok CLI"|Grok Bot \(Nova\)/);
    // the crew: Nova shows the Grok reading, or where to turn it on, never "reports no usage"
    const nova = (providers: ProviderUsage[]) => crewUsage({ checkedAt: at, providers }, NOW).crew.find((m) => m.callsign === 'nova')!;
    expect(nova([grokReading])).toMatchObject({ platform: 'Grok Bot', state: 'observed', weekly: { remainingPercent: 70 } });
    expect(nova([]).notes[0]).toMatch(/the Grok CLI and Grok Bot share one allowance/);
  });

  it('a monthly billing period is no weekly window: the row carries it under its own name and says so, never as weekly (2026-11-10)', async () => {
    const out = await readStoredSignInUsage(GROK_SOURCE, deps(signedInHome(), { fetch: fetcher((c) => json(answerFor(c.url))).fn }));
    expect(out.ok).toBe(true);
    if (!out.ok) return;
    const row = connectedUsage({ checkedAt: at, providers: [out.usage] }, [cli], false, NOW).agents[0]!;
    expect(row).toMatchObject({ id: 'grok', state: 'observed', windows: [{ kind: 'other', label: 'billing period', usedPercent: 42, remainingPercent: 58, windowMinutes: 31 * 1440 }] });
    expect(row.weekly).toBeUndefined();
    expect(row.notes[0]).toBe('Grok reports its billing period to this PC, not a weekly window.');
  });
});

describe('the settings route', () => {
  it('keeps a saved, disabled Cursor usage setting visible after reopening', async () => {
    const first = testApp();
    const route = '/api/platform/usage/signin';
    expect((await call(first.app, 'GET', route)).json.removedCursorSetting).toBeUndefined();
    fs.writeFileSync(path.join(first.config.dataDir, 'config.json'), JSON.stringify({ usage: { storedSignIn: { cursor: false } } }));
    const resumed = await call(testApp({ dataDir: first.config.dataDir }).app, 'GET', route);
    expect(resumed.json.removedCursorSetting).toBe(true);
    expect(resumed.json.providers.some((row: { provider: string }) => row.provider === 'cursor')).toBe(false);
  });

  it('reads every switch off with its paragraph; changing one needs the page key, the app\'s origin and the approval token, and writes data/config.json', async () => {
    const h = testApp();
    const f = fetcher((c) => json(answerFor(c.url)));
    h.ctx.signInUsage = new StoredSignInUsage({ allowed: (id) => h.ctx.config.usage?.storedSignIn[id] === true, paused: () => h.ctx.pause.holding(), home: signedInHome(), env: {}, fetch: f.fn, now: () => NOW });
    h.ctx.orchestration.storedSignIn = () => h.ctx.signInUsage!.readings();
    const read = await call(h.app, 'GET', '/api/platform/usage/signin');
    expect(read.status).toBe(200);
    expect(read.json.providers.map((p: any) => [p.provider, p.on, p.state, p.via])).toEqual([['claude', false, 'off', 'sign-in'], ['codex', false, 'off', 'sign-in'], ['grok', false, 'off', 'sign-in'], ['antigravity', false, 'off', 'sign-in']]);
    expect(read.json.providers[0].explain).toBe('Lattice Aspect reads the sign-in Claude Code keeps on this PC and asks Anthropic for your usage figure. It never signs in for you, never renews the sign-in, and never sends it anywhere else.');
    expect(read.json.providers[1].explain).toBe(storedSignInExplain('Codex', 'OpenAI'));
    expect(read.json.providers[2].explain).toBe('Lattice Aspect reads the sign-in Grok CLI keeps in its own sign-in file on this PC and asks xAI for your usage figure. It never signs in for you, never renews the sign-in, and never sends it anywhere else.');

    const page = { origin: ORIGIN, 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
    const file = path.join(h.ctx.config.dataDir, 'config.json');
    expect((await call(h.app, 'POST', '/api/platform/usage/signin', { provider: 'claude', on: true }, { ...page, ...NO_PAGE_KEY })).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/platform/usage/signin', { provider: 'claude', on: true })).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/platform/usage/signin', { provider: 'claude', on: true }, { origin: ORIGIN, 'x-agentic-os-approval': 'an-earlier-start' })).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/platform/usage/signin', { provider: 'claude', on: true }, { origin: 'http://evil.example', 'x-agentic-os-approval': page['x-agentic-os-approval'] })).status).toBe(403);
    expect((await call(h.app, 'POST', '/api/platform/usage/signin', { provider: 'gemini', on: true }, page)).status).toBe(400);
    expect(fs.existsSync(file)).toBe(false);
    expect(h.ctx.signInUsage.asked).toBe(0);

    fs.writeFileSync(file, JSON.stringify({ configVersion: 1, ownerName: 'Fixture', providers: { codexAccountUsage: false } }, null, 2));
    const on = await call(h.app, 'POST', '/api/platform/usage/signin', { provider: 'claude', on: true }, page);
    expect(on.status).toBe(200);
    expect(on.json.providers[0]).toMatchObject({ provider: 'claude', on: true, state: 'waiting' });
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ configVersion: 1, ownerName: 'Fixture', providers: { codexAccountUsage: false }, usage: { storedSignIn: { claude: true } } });
    expect(h.ctx.config.usage?.storedSignIn.claude).toBe(true);
    // the route asked nothing by itself; the schedule asks at its next tick
    expect(f.calls).toHaveLength(0);
    await h.ctx.signInUsage.tick();
    const hist = await call(h.app, 'GET', '/api/platform/usage/history?days=1');
    const claude = hist.json.providers.find((p: any) => p.provider === 'claude');
    expect(claude.state).toBe('observed');
    expect(claude.windows.map((w: any) => w.label)).toEqual(expect.arrayContaining(['weekly window', '5-hour window']));

    // a file that cannot be read as settings is never overwritten
    fs.writeFileSync(file, '{ not json');
    const refused = await call(h.app, 'POST', '/api/platform/usage/signin', { provider: 'claude', on: false }, page);
    expect(refused.status).toBe(409);
    expect(refused.json.error).toMatch(/not valid JSON .*The switch was not changed\.$/);
    expect(fs.readFileSync(file, 'utf8')).toBe('{ not json');
  });

  it('a service that is not the real one never looks at this PC\'s home or asks a provider, even with a switch on', async () => {
    const h = testApp();
    h.ctx.config.usage = { storedSignIn: { claude: true, codex: true, grok: true, cursor: true, antigravity: true } };
    for (let i = 0; i < USAGE_SOURCES.length; i++) expect(await h.ctx.signInUsage!.tick()).toBe(true);
    // its home is an empty folder of its own and its environment names no APPDATA: nothing is signed in there, no fault
    expect(h.ctx.signInUsage!.report().providers.map((p) => [p.state, p.reason])).toEqual([
      ['skipped', 'Claude Code has no sign-in on this PC. Sign in with Claude Code itself.'],
      ['skipped', 'Codex has no sign-in on this PC. Sign in with Codex itself.'],
      ['skipped', 'Grok CLI has no sign-in on this PC. Sign in with Grok CLI itself.'],
      // and it is handed no reader of Windows Credential Manager at all
      ['skipped', 'Antigravity keeps its sign-in in its Windows Credential Manager entry, which this service does not read.'],
    ]);
  });
});

describe('the usage block with every reading on (the owner, 2026-11-10)', () => {
  it('before the first asks no older mechanism is offered and the old readings stay marked old; after them the live figures stand', async () => {
    const now = Date.now(), HOUR = 3_600_000;
    const dir = home();
    put(dir, ['.claude'], '.credentials.json', { claudeAiOauth: { accessToken: TOKEN, expiresAt: now + 3 * HOUR, subscriptionType: 'max' } });
    put(dir, ['.codex'], 'auth.json', { tokens: { access_token: TOKEN, account_id: 'acct-fixture-1' } });
    // Grok 1.0.77's layout, which the reader before 2026-11-12 (evening) did not find
    put(dir, ['.grok'], 'auth.json', { [GROK_ENTRY]: { key: jwt(now + 3 * HOUR) } });
    const f = fetcher((c) => json(c.url.includes('anthropic')
      ? { seven_day: { utilization: 16, resets_at: new Date(now + 6 * 24 * HOUR).toISOString() } }
      : c.url.includes('chatgpt')
        ? { plan_type: 'prolite', rate_limit: { primary_window: { used_percent: 5, limit_window_seconds: 604800, reset_at: Math.floor((now + 10 * HOUR) / 1000) } } }
        : c.url.endsWith('/v1/settings') ? GROK_SETTINGS
          : { config: { creditUsagePercent: 20, currentPeriod: { type: 'USAGE_PERIOD_TYPE_WEEKLY', start: new Date(now - 2 * 24 * HOUR).toISOString(), end: new Date(now + 5 * 24 * HOUR).toISOString() } } }));
    const h = testApp();
    h.ctx.config.remoteAgents = true;
    h.ctx.config.usage = { storedSignIn: { claude: true, codex: true, grok: true, cursor: false, antigravity: false } };
    h.ctx.signInUsage = new StoredSignInUsage({ allowed: (id) => h.ctx.config.usage?.storedSignIn[id] === true, paused: () => undefined, home: dir, env: {}, fetch: f.fn });
    h.ctx.orchestration.storedSignIn = () => h.ctx.signInUsage!.readings();
    // the readings from before the switches: Claude's of 59 hours ago, its weekly reset passed 21 hours ago; Codex's of 33 hours ago
    h.ctx.providers.onUsage?.('claude', { status: 'allowed', rateLimitType: 'seven_day', utilization: 0.58, resetsAt: Math.floor((now - 21 * HOUR) / 1000) }, new Date(now - 59 * HOUR).toISOString());
    h.ctx.orchestration.codexAccount = () => ({ observedAt: new Date(now - 33 * HOUR).toISOString(), info: { rateLimits: { primary: { used_percent: 5, window_minutes: 10080, resets_at: Math.floor((now + 10 * HOUR) / 1000) } } } });
    agentPlaces.set(h.ctx, { home: dir, localAppData: path.join(dir, 'l'), appData: path.join(dir, 'a'), env: { PATH: '' }, platform: 'win32', registryFile: path.join(dir, 'clients.json'), gatewayPort: 1 });
    const read = async () => ({ signin: (await call(h.app, 'GET', '/api/platform/usage/signin')).json, connected: (await call(h.app, 'GET', '/api/platform/usage/connected')).json, history: (await call(h.app, 'GET', '/api/platform/usage/history?days=0')).json });
    const row = (r: Awaited<ReturnType<typeof read>>, id: string) => r.connected.agents.find((a: any) => a.id === id);
    const offered = (r: Awaited<ReturnType<typeof read>>) => r.history.providers.filter((p: any) => p.switchOn).map((p: any) => p.provider);

    const before = await read();
    expect(before.signin.providers.map((p: any) => [p.provider, p.on, p.state])).toEqual([['claude', true, 'waiting'], ['codex', true, 'waiting'], ['grok', true, 'waiting'], ['antigravity', false, 'off']]);
    // the reading from before Claude's reset carries no figure; Codex's is kept, marked stale
    expect(row(before, 'claude')).toMatchObject({ state: 'stale', weekly: { usedPercent: 58, resetSinceReading: true } });
    expect(row(before, 'claude').weekly.remainingPercent).toBeUndefined();
    expect(row(before, 'codex')).toMatchObject({ state: 'stale', weekly: { remainingPercent: 95 } });
    // Grok, read no other way, has its one row (the CLI's and Nova's) from the switch on, saying its first reading is coming
    expect(row(before, 'grok')).toMatchObject({ name: 'Grok', state: 'unknown', notes: ['The live reading through Grok CLI\'s own sign-in is on; the first reading comes within a minute.'] });
    // neither the status line nor the account read is offered while the readings he switched on are on
    expect(offered(before)).toEqual([]);
    expect(f.calls).toHaveLength(0);

    for (let i = 0; i < 3; i++) await h.ctx.signInUsage.tick();
    const after = await read();
    // Grok's figure, never "sign-in file was found but holds no sign-in" (the owner’s block, 2026-11-12)
    expect(after.signin.providers.map((p: any) => p.state)).toEqual(['ok', 'ok', 'ok', 'off']);
    expect(row(after, 'claude')).toMatchObject({ state: 'observed', source: expect.stringContaining('Claude Code\'s own sign-in'), weekly: { remainingPercent: 84 } });
    expect(row(after, 'codex')).toMatchObject({ state: 'observed', source: expect.stringContaining('Codex\'s own sign-in'), weekly: { remainingPercent: 95 } });
    expect(row(after, 'grok')).toMatchObject({ name: 'Grok', state: 'observed', source: expect.stringContaining('Grok CLI\'s own sign-in'), weekly: { label: 'weekly window', remainingPercent: 80 } });
    expect(after.connected.agents.filter((a: any) => /Grok/.test(a.name))).toHaveLength(1);
    expect(JSON.stringify(after)).not.toMatch(/was found but holds no sign-in/);
    expect(offered(after)).toEqual([]);

    // switched off again: the live readings go, the old ones stand, and the two other readings are offered once more
    for (const p of ['claude', 'codex', 'grok'] as const) { h.ctx.config.usage!.storedSignIn[p] = false; h.ctx.signInUsage.changed(p); }
    expect(offered(await read())).toEqual(['claude', 'codex']);
  });
});

describe('the guard', () => {
  const root = path.resolve(__dirname, '..', '..');
  const mine = ['server/platform/signin/specs.ts', 'server/platform/signin/readers.ts', 'server/platform/signin/scheduler.ts', 'server/platform/routes.ts', 'server/config/file.ts', 'client/src/platform/SignInUsage.tsx', 'shared/usage-signin.ts'];
  const src = (rel: string) => fs.readFileSync(path.join(root, rel), 'utf8');

  it('none of this package\'s files reads a store, fetches, or sets the sign-in header: only core.ts does, with stores.ts\'s two readers', () => {
    for (const rel of mine) {
      const text = src(rel);
      expect(text, rel).not.toMatch(/authorization/i);
      expect(text, rel).not.toMatch(/bearer/i);
      expect(text, rel).not.toMatch(/\bfetch\s*\(/);
      expect(text, rel).not.toMatch(/proxy-authorization|cookie\s*:/i);
      if (rel.startsWith('server/platform/signin/') || rel.startsWith('client/') || rel.startsWith('shared/')) {
        expect(text, rel).not.toMatch(/from 'node:fs|from 'fs|require\(|readFile|createReadStream|openSync|node:sqlite|node:child_process|CredRead/);
        expect(text, rel).not.toMatch(/node:os|homedir/);
      }
      // a tool's sign-in folder or file is named only in specs.ts, as data the core reads
      if (rel !== 'server/platform/signin/specs.ts') expect(text, rel).not.toMatch(/\.credentials\.json|'\.codex'|'\.grok'|'\.claude'|auth\.json|state\.vscdb|cursorAuth|gemini:antigravity/);
    }
    // the readers reach a sign-in only through the core's openStoredSignIn
    const readers = src('server/platform/signin/readers.ts');
    expect(readers).toMatch(/import \{ openStoredSignIn, type SignInDeps, type SignInState \} from '\.\/core\.js';/);
    expect(readers).not.toMatch(/\.token\b/);
    // stores.ts reads raw values for the core and does nothing else: it never fetches, never names a header or a token
    // place, and only the real service (app.ts) imports it
    const stores = src('server/platform/signin/stores.ts');
    expect(stores).not.toMatch(/\bfetch\s*\(|authorization|bearer|https?:\/\/|shell:\s*true|\bexec\(|execSync|writeFile|INSERT|UPDATE|DELETE|CredWrite|CredDelete/i);
    const importers = ['server', 'shared', 'client/src'].flatMap((d) => fs.readdirSync(path.join(root, d), { recursive: true, withFileTypes: true }).filter((e) => e.isFile() && /\.tsx?$/.test(e.name) && !/__tests__|\.test\./.test(path.join(e.parentPath, e.name))).map((e) => path.relative(root, path.join(e.parentPath, e.name)).replace(/\\/g, '/'))).filter((rel) => /from '[./]*(?:platform\/signin\/)?stores\.js'/.test(src(rel)));
    expect(importers).toEqual(['server/app.ts']);
    // the Grok CLI's own usage command is gone (2026-11-12, evening): no reading runs a program but stores.ts's one script
    expect(fs.existsSync(path.join(root, 'server/platform/signin/grok-usage.ts'))).toBe(false);
  });
});

describe('the token never comes back out', () => {
  it('appears in no reading, report, route answer, log line or error', async () => {
    const logs: string[] = [];
    for (const m of ['log', 'warn', 'error', 'info', 'debug'] as const) vi.spyOn(console, m).mockImplementation((...a: unknown[]) => { logs.push(a.map(String).join(' ')); });
    const dir = signedInHome();
    let n = 0;
    // a provider that echoes the sign-in back in every way it can: a body field, an error body, a thrown error
    const f = fetcher((c) => {
      n++;
      if (n === 1) return json({ ...CLAUDE_ANSWER, echo: TOKEN, five_hour: { utilization: 1, resets_at: TOKEN } });
      if (n === 2) return new Response(`denied ${TOKEN}`, { status: 500 });
      throw new Error(`socket closed for ${header(c, 'Authorization')}`);
    });
    const h = testApp();
    h.ctx.config.usage = { storedSignIn: { claude: true, codex: true, grok: true, cursor: false, antigravity: false } };
    let t = NOW;
    h.ctx.signInUsage = new StoredSignInUsage({ allowed: (id) => h.ctx.config.usage?.storedSignIn[id] === true, paused: () => undefined, home: dir, env: {}, fetch: f.fn, now: () => t });
    h.ctx.orchestration.storedSignIn = () => h.ctx.signInUsage!.readings();
    await h.ctx.signInUsage.tick(); await h.ctx.signInUsage.tick(); await h.ctx.signInUsage.tick();
    // Codex's and Grok's failed asks are tried again a minute later: this time the provider throws with the sign-in in its message
    t += SIGNIN_RETRY_MS;
    await h.ctx.signInUsage.tick(); await h.ctx.signInUsage.tick();
    expect(f.calls).toHaveLength(5);
    // the health list too: its usage rows carry the live readings' states and reasons, for runtimes installed here by folder
    const noHome = path.join(h.config.dataDir, 'health', 'no-home');
    for (const d of ['.claude', '.codex']) fs.mkdirSync(path.join(noHome, d), { recursive: true });
    const healthRows = JSON.stringify(await h.ctx.health.run('usage'));
    expect(healthRows).toContain('its last check failed');
    const seen = [
      JSON.stringify(h.ctx.signInUsage.readings()),
      JSON.stringify(h.ctx.signInUsage.report()),
      JSON.stringify((await call(h.app, 'GET', '/api/platform/usage/signin')).json),
      JSON.stringify((await call(h.app, 'GET', '/api/platform/usage/history?days=60')).json),
      JSON.stringify(h.ctx.orchestration.providerUsage()),
      healthRows,
      JSON.stringify((await call(h.app, 'GET', '/api/system/health')).json),
      JSON.stringify((await call(h.app, 'POST', '/api/platform/usage/signin', { provider: 'grok', on: false }, { origin: ORIGIN, 'x-agentic-os-approval': h.ctx.orchestration.approvalToken })).json),
      ...logs,
    ].join('\n');
    expect(seen).not.toContain(TOKEN);
    // the failures did reach the page, scrubbed
    expect(seen).toContain('[sign-in removed]');
    expect(JSON.parse(JSON.stringify(h.ctx.signInUsage.report())).providers.map((p: any) => p.state)).toEqual(['ok', 'failed', 'off', 'off']);
  });
});
