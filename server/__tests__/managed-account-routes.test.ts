import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { call, fakeShim, testApp, tmpDir } from './helpers.js';
import { loadConfig } from '../config.js';
import { claudeRoute, selectedClaudeChooserRoute, verifyClaudeAccount, verifyClaudeSubscriptionSignIn } from '../agents/managed/claude-preflight.js';
import { accountRoutes } from '../agents/managed/account-routes.js';
import { resolveBinaryAsync } from '../providers/common.js';
import { runCliOffThread } from '../providers/cli-thread.js';

/**
 * A fresh install's managed agents (2026-10-31). Until now the only way past "activation requires an authorized route"
 * was to edit data/config.json by hand, so a friend's New managed agent, Team and Shared conversation forms were dead
 * ends. The person now chooses the account in the app: a record of their own choice, with no secret in it.
 */
const URL = '/api/managed/account-routes';
const saved = { anthropic: process.env.ANTHROPIC_API_KEY, openai: process.env.OPENAI_API_KEY, claudeOauth: process.env.CLAUDE_CODE_OAUTH_TOKEN, claudeConfig: process.env.CLAUDE_CONFIG_DIR };
function fresh() {
  const h = testApp();
  return { ...h, headers: { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken }, file: path.join(h.config.dataDir, 'config.json'), managed: h.ctx.agents.managed! };
}
afterEach(() => {
  for (const [k, v] of [['ANTHROPIC_API_KEY', saved.anthropic], ['OPENAI_API_KEY', saved.openai], ['CLAUDE_CODE_OAUTH_TOKEN', saved.claudeOauth], ['CLAUDE_CONFIG_DIR', saved.claudeConfig]] as const) if (v === undefined) delete process.env[k]; else process.env[k] = v;
});

describe('refreshing model discovery', () => {
  it('offers OpenCode only live, routable, credential-free loopback models without asking its CLI', async () => {
    const { managed, config } = fresh();
    config.local = { ...config.local, endpoints: [
      { id: 'good', label: 'Good', baseUrl: 'http://127.0.0.1:11434/v1' },
      { id: 'private', label: 'Private', baseUrl: 'http://localhost:1234/v1', keyEnv: 'FIXTURE_API_KEY' },
      { id: 'closed', label: 'Closed', baseUrl: 'http://localhost:1222/v1' },
    ] } as typeof config.local;
    const activation = vi.spyOn(managed as any, 'activationState').mockReturnValue({});
    const adapter = vi.spyOn(managed as any, 'adapter');
    const freshness: boolean[] = [];
    (managed as any).deps.openCodeServers = async (fresh: boolean) => { freshness.push(fresh); return ['good', 'private', 'closed', 'unknown'].map(id => ({
      id, label: id, state: id === 'closed' ? 'not-running' : 'running', models: [{ id: 'fixture', loaded: true }, { id: 'constructor', loaded: true }],
    })); };
    try {
      expect((await managed.catalog('opencode')).models.map(m => m.id)).toEqual(['lattice-local-good/fixture']);
      expect((await managed.catalog('opencode', true)).models.map(m => m.id)).toEqual(['lattice-local-good/fixture']);
      expect(freshness).toEqual([false, true]);
      expect(adapter).not.toHaveBeenCalled();
    } finally { activation.mockRestore(); adapter.mockRestore(); }
  });

  it('coalesces explicit refreshes, ignores late old results and retries a cached refusal', async () => {
    const { managed, app, headers } = fresh();
    const activation = vi.spyOn(managed as any, 'activationState').mockReturnValue({});
    let finish!: (result: unknown[]) => void;
    const models = vi.fn().mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }))
      .mockResolvedValueOnce([{ id: 'current', label: 'Current', efforts: [] }])
      .mockRejectedValueOnce(new Error('Model service unavailable'))
      .mockResolvedValueOnce([{ id: 'restored', label: 'Restored', efforts: [] }]);
    const adapter = vi.spyOn(managed as any, 'adapter').mockReturnValue({ models });
    try {
      expect((await call(app, 'POST', '/api/managed/catalog/codex/refresh', {}, { origin: headers.origin })).status).toBe(403);
      expect(models).not.toHaveBeenCalled();
      const stale = managed.catalog('codex');
      const refresh = () => call(app, 'POST', '/api/managed/catalog/codex/refresh', {}, headers);
      const [a, b] = await Promise.all([managed.catalog('codex', true), managed.catalog('codex', true)]);
      expect(a.models[0]?.id).toBe('current');
      expect(b).toEqual(a);
      expect(models).toHaveBeenCalledTimes(2);
      finish([{ id: 'old', label: 'Old', efforts: [] }]);
      await stale;
      expect((await managed.catalog('codex')).models[0]?.id).toBe('current');
      expect((await refresh()).json.unavailable).toMatch(/unavailable/);
      expect((await refresh()).json.models[0].id).toBe('restored');
      await call(app, 'POST', '/api/runtimes/detection/check', {});
      expect(managed.knownModels('codex')).toBeUndefined();
    } finally { adapter.mockRestore(); activation.mockRestore(); }
  });
});

describe('choosing the account a managed runtime runs on', () => {
  it('starts with none chosen, offers what can be chosen, and leaves the runtimes blocked', async () => {
    delete process.env.ANTHROPIC_API_KEY; delete process.env.OPENAI_API_KEY;
    const { app, managed } = fresh();
    const r = await call(app, 'GET', URL);
    expect(r.status).toBe(200);
    expect(r.json.codex.current).toBeNull();
    expect(r.json.claude.current).toBeNull();
    expect(r.json.codex.choices.map((c: { id: string }) => c.id)).toEqual(['chatgpt', 'apiKey']);
    expect(r.json.codex.choices[0].available).toBe(true);
    expect(r.json.codex.choices[1]).toMatchObject({ available: false, reason: expect.stringContaining('OPENAI_API_KEY'), note: 'Codex uses OPENAI_API_KEY. OpenAI bills it separately from any ChatGPT subscription.' });
    expect(r.json.claude.choices.map((c: { id: string }) => c.id)).toEqual(['subscription', 'api-key']);
    expect(r.json.claude.choices[0]).toMatchObject({ available: false, reason: 'Lattice Aspect has not checked Claude Code yet. Press Check again, then choose your subscription.' });
    expect(r.json.claude.choices[1]).toMatchObject({ available: false, reason: expect.stringContaining('ANTHROPIC_API_KEY'), note: 'Claude uses ANTHROPIC_API_KEY. Anthropic bills it separately from any Claude subscription.' });
    expect(managed.activation('codex')).toMatch(/Codex CLI \(codex\) isn’t installed/);
    expect(managed.activation('claude')).toMatch(/Claude Code \(claude\) was not found/);
    await expect(managed.catalog('codex')).resolves.toMatchObject({ unavailable: expect.stringContaining('Codex CLI (codex) isn’t installed'), unavailableKind: 'program-missing' });
    await expect(managed.catalog('claude')).resolves.toMatchObject({ unavailable: expect.stringContaining('Claude Code (claude) was not found'), unavailableKind: 'program-missing' });
    for (const reason of [managed.activation('claude'), (await managed.catalog('claude')).unavailable]) {
      expect(reason).toContain('https://docs.claude.com/en/docs/claude-code');
      expect(reason).toContain('claude auth login');
      expect(reason).toContain('reopen Lattice Aspect');
    }
  });

  it('checks installation before an account choice, but keeps an approved Claude route usable through the bundled fallback', () => {
    const { config, managed } = fresh();
    const fallback = { path: 'C:\\sdk\\claude.exe', needsShell: false as const };
    const setup = vi.spyOn(managed, 'claudeSetup').mockReturnValue({ route: undefined, profile: undefined, bin: fallback, installed: undefined });
    expect(managed.activation('claude')).toMatch(/Claude Code \(claude\) was not found/);
    expect(managed.activation('codex')).toMatch(/Codex CLI \(codex\) isn’t installed/);

    const route = { apiProvider: 'firstParty', credential: 'subscription-oauth', subscriptionType: 'Claude Ultra' } as const;
    Object.assign(config.providers, { claudeManagedAuth: 'provider-approved', claudeManagedRoute: route });
    setup.mockReturnValue({ route, profile: undefined, bin: fallback, installed: undefined });
    expect(managed.activation('claude')).toBeUndefined();

    const keyRoute = claudeRoute('api-key-approved', undefined)!;
    Object.assign(config.providers, { claudeManagedAuth: 'api-key-approved', claudeManagedRoute: undefined });
    setup.mockReturnValue({ route: keyRoute, profile: undefined, bin: fallback, installed: undefined });
    expect(managed.activation('claude')).toBeUndefined();
  });

  it('does not probe an executable or mislabel a global managed-agent stop as a missing program', async () => {
    const { config, ctx, managed } = fresh();
    config.providers.allowManagedSessions = false;
    const resolve = vi.spyOn(ctx.providers, 'resolve').mockImplementation(() => { throw new Error('must not resolve while managed agents are off'); });
    await expect(managed.catalog('codex')).resolves.toMatchObject({ unavailable: expect.stringContaining('Managed agents are turned off') });
    expect(resolve).not.toHaveBeenCalled();
  });

  it('offers in-place consent only for installed, enabled runtimes and refreshes after approval and revocation', async () => {
    const { app, config, ctx, headers } = fresh();
    const status = async () => (await call(app, 'GET', '/api/managed/status')).json;
    const probe = vi.spyOn(ctx.providers, 'resolveNonBlocking').mockReturnValue({ path: 'C:\\fixture\\tool.exe', needsShell: false });
    const pending = vi.spyOn(ctx.providers, 'binaryLookupPending').mockReturnValue(true);
    expect((await status()).setup).toMatchObject({ claude: 'checking', codex: 'checking' });
    pending.mockReturnValue(false);
    probe.mockReturnValue(undefined);
    expect((await status()).setup).toMatchObject({ claude: 'program-missing', codex: 'program-missing' });
    probe.mockReturnValue({ path: 'C:\\fixture\\tool.exe', needsShell: false });
    config.providers.allowManagedSessions = false;
    expect((await status()).setup).toEqual({});
    config.providers.allowManagedSessions = true;
    expect((await status()).setup).toMatchObject({ claude: 'account-choice', codex: 'account-choice' });
    expect((await call(app, 'PUT', `${URL}/codex`, { choice: 'chatgpt' }, headers)).status).toBe(200);
    const allowed = await status();
    expect(allowed.setup.codex).toBeUndefined();
    expect(allowed.availability.codex).toBeNull();
    expect(allowed.sessions).toHaveLength(0);
    expect((await call(app, 'PUT', `${URL}/codex`, { choice: null }, headers)).status).toBe(200);
    expect((await status()).setup.codex).toBe('account-choice');
  });

  it('turns Codex on from the app, for this run and the next, keeping what the file already held', async () => {
    const { app, config, ctx, file, headers, managed } = fresh();
    const codexStandIn = { path: 'C:\\stand-in\\codex.exe', needsShell: false };
    vi.spyOn(ctx.providers, 'resolve').mockReturnValue(codexStandIn);
    vi.spyOn(ctx.providers, 'resolveAvailability').mockReturnValue(codexStandIn);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, JSON.stringify({ ownerName: 'Sam', providers: { claudeBinary: 'x' } }));
    expect((await managed.catalog('codex')).unavailable).toMatch(/press Use my ChatGPT sign-in/);
    const r = await call(app, 'PUT', `${URL}/codex`, { choice: 'chatgpt' }, headers);
    expect(r.status).toBe(200);
    expect(r.json.codex.current).toMatchObject({ id: 'chatgpt', fixed: false });
    expect(config.providers.codexManagedRoute).toEqual({ account: 'chatgpt', modelProvider: 'openai' });
    expect(managed.activation('codex')).toBeUndefined();
    // the forms read the catalog, which must not keep answering from before the choice
    expect((await managed.catalog('codex')).unavailable ?? '').not.toMatch(/press Use my ChatGPT sign-in/);
    const onDisk = JSON.parse(fs.readFileSync(file, 'utf8'));
    expect(onDisk).toEqual({ ownerName: 'Sam', providers: { claudeBinary: 'x', codexManagedRoute: { account: 'chatgpt', modelProvider: 'openai' } } });
    expect(loadConfig({ dataDir: config.dataDir }).providers.codexManagedRoute).toEqual({ account: 'chatgpt', modelProvider: 'openai' });
  });

  it('turns Claude on with an API key that is already there, and never writes the key', async () => {
    delete process.env.ANTHROPIC_API_KEY;
    const { app, config, file, headers, managed } = fresh();
    const refused = await call(app, 'PUT', `${URL}/claude`, { choice: 'api-key' }, headers);
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.json.error).toContain('ANTHROPIC_API_KEY');
    expect(fs.existsSync(file)).toBe(false);
    process.env.ANTHROPIC_API_KEY = 'stand-in-value-for-a-presence-check';
    const r = await call(app, 'PUT', `${URL}/claude`, { choice: 'api-key' }, headers);
    expect(r.status).toBe(200);
    expect(r.json.claude.current).toMatchObject({ id: 'api-key', fixed: false });
    expect(config.providers.claudeManagedAuth).toBe('api-key-approved');
    expect(managed.activation('claude') ?? '').not.toMatch(/subscription.*terminal/i);
    const text = fs.readFileSync(file, 'utf8');
    expect(text).not.toContain('stand-in-value');
    expect(JSON.parse(text).providers).toEqual({ claudeManagedAuth: 'api-key-approved' });
    expect(JSON.stringify(r.json)).not.toContain('stand-in-value');
  });

  it('writes a freshly confirmed Claude subscription route, then lets its own chooser turn it off', async () => {
    const { app, config, file, headers, managed } = fresh();
    const dir = tmpDir('aos-claude-subscription-');
    config.providers.claudeBinary = fakeShim(dir, 'claude', `const args = process.argv.slice(2).join(' ');
if (args === '--version') process.stdout.write('2.1.322 (Claude Code)\\n');
else if (args === 'auth status --json') process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', planDisplayName: 'Claude Pro', email: 'fixture@example.com' }) + '\\n');
else process.exitCode = 9;`);
    // GET is snapshot-only: it starts no program and says what to do before System has checked Claude Code.
    expect((await call(app, 'GET', URL)).json.claude.choices[0]).toMatchObject({ id: 'subscription', available: false, reason: expect.stringMatching(/not checked Claude Code/i) });
    const checked = await call(app, 'GET', '/api/runtimes/detection');
    expect(checked.json.runtimes.find((runtime: { key: string }) => runtime.key === 'claude')).toMatchObject({ signedIn: 'yes', subscriptionType: 'Claude Pro' });
    // A plan label can change between reads. The fresh first-party claude.ai sign-in, not that label, authorizes the choice.
    config.providers.claudeBinary = fakeShim(dir, 'claude-refreshed', `const args = process.argv.slice(2).join(' ');
if (args === '--version') process.stdout.write('2.1.322 (Claude Code)\\n');
else if (args === 'auth status --json') process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', planDisplayName: 'Claude Ultra' }) + '\\n');
else process.exitCode = 9;`);
    const changed = await call(app, 'PUT', `${URL}/claude`, { choice: 'subscription' }, headers);
    expect(changed.status).toBe(200);
    expect(changed.json.claude.current).toEqual({ id: 'subscription', label: 'Your Claude subscription', fixed: false });
    expect((await call(app, 'GET', URL)).json.claude.choices[0]).toMatchObject({ available: true, note: expect.stringContaining('Use your Claude subscription') });
    expect(accountRoutes(config, process.env, { key: 'claude', label: 'Claude', installed: true, accepts: 'any', signedIn: 'yes', method: 'claude.ai', reportedPlan: 'Claude Ultra', reason: '', checkedAt: new Date().toISOString() }).claude.choices[0]!.note).toContain('Claude Code reports “Claude Ultra”');
    const saved = changed;
    const route = { apiProvider: 'firstParty', credential: 'subscription-oauth', selection: 'claude.ai' };
    expect(config.providers).toMatchObject({ claudeManagedAuth: 'provider-approved', claudeManagedRoute: route, claudeManagedRouteChoice: { choice: 'subscription', route } });
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).providers).toMatchObject({ claudeManagedAuth: 'provider-approved', claudeManagedRoute: route, claudeManagedRouteChoice: { choice: 'subscription', route } });
    expect(JSON.stringify(saved.json)).not.toContain('fixture@example.com');
    expect(managed.list()).toEqual([]);
    const off = await call(app, 'PUT', `${URL}/claude`, { choice: null }, headers);
    expect(off.status).toBe(200);
    expect(config.providers.claudeManagedAuth).toBe('blocked');
    expect(config.providers.claudeManagedRoute).toBeUndefined();
    expect(config.providers.claudeManagedRouteChoice).toBeUndefined();
  });

  it('checks and saves a Claude subscription in the selected turn environment, never an ambient key or profile file', async () => {
    const { app, config, headers } = fresh();
    const root = tmpDir('aos-claude-probe-env-'), profileHome = path.join(root, 'selected-profile', '.claude'), profileUserHome = path.join(root, 'selected-user'), profileTemp = path.join(root, 'selected-temp'), ambientHome = path.join(root, 'ambient-profile', '.claude'), ambientUserHome = path.join(root, 'ambient-user'), audit = path.join(root, 'probe-audit.jsonl');
    for (const dir of [profileHome, profileUserHome, profileTemp, ambientHome, ambientUserHome]) fs.mkdirSync(dir, { recursive: true });
    const sentinel = path.join(profileHome, '.credentials.json');
    fs.writeFileSync(sentinel, 'synthetic-fixture-credential-sentinel');
    process.env.CLAUDE_CONFIG_DIR = ambientHome;
    process.env.ANTHROPIC_API_KEY = 'ambient-api-key-stand-in';
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'ambient-oauth-token-stand-in';
    config.providers.claudeBinary = fakeShim(path.join(root, 'bin'), 'claude', `
      const fs = require('fs');
      const args = process.argv.slice(2).join(' '), home = process.env.CLAUDE_CONFIG_DIR;
      const line = { args, home, userHome: process.env.HOME, hasApiKey: !!process.env.ANTHROPIC_API_KEY, hasOauthToken: !!process.env.CLAUDE_CODE_OAUTH_TOKEN };
      fs.appendFileSync(${JSON.stringify(audit)}, JSON.stringify(line) + '\\n');
      if (args === 'auth status --json') {
        process.stdout.write(JSON.stringify(line.hasApiKey || line.hasOauthToken ? { loggedIn: true, authMethod: 'api_key' } : { loggedIn: true, authMethod: 'claude.ai', planDisplayName: 'Claude Pro' }) + '\\n');
      } else if (args === '--version') process.stdout.write('2.1.322 (Claude Code)\\n');
      else process.exitCode = 9;
    `);
    const bin = await resolveBinaryAsync(config.providers.claudeBinary);
    expect(bin).toBeDefined();
    config.providers.claudeProfile = { home: profileHome, userHome: profileUserHome, tempDir: profileTemp, executableSha256: createHash('sha256').update(fs.readFileSync(bin!.path)).digest('hex') };
    // This is the old broad-environment outcome, exercised only against the fixture CLI: either override hid the subscription.
    const before = await runCliOffThread(bin!, ['auth', 'status', '--json'], { timeoutMs: 10_000, env: { PATH: process.env.PATH, SystemRoot: process.env.SystemRoot, SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR, COMSPEC: process.env.COMSPEC, CLAUDE_CONFIG_DIR: ambientHome, HOME: ambientUserHome, USERPROFILE: ambientUserHome, ANTHROPIC_API_KEY: 'ambient-api-key-stand-in', CLAUDE_CODE_OAUTH_TOKEN: 'ambient-oauth-token-stand-in' } });
    expect(JSON.parse(before.stdout)).toMatchObject({ authMethod: 'api_key' });
    const attemptedProfileReads: string[] = [];
    function guarded<T extends (...args: never[]) => unknown>(method: T): T {
      return new Proxy(method, { apply(target, receiver, args) {
        const first = args[0];
        const file = first instanceof globalThis.URL ? fileURLToPath(first) : Buffer.isBuffer(first) ? first.toString() : first;
        if (typeof file === 'string') {
          const relative = path.relative(profileHome, file);
          if (!path.isAbsolute(relative) && relative !== '..' && !relative.startsWith('..' + path.sep)) {
            attemptedProfileReads.push(file);
            throw new Error('profile read attempted');
          }
        }
        return Reflect.apply(target, receiver, args);
      } });
    }
    for (const key of ['openSync', 'open', 'readFileSync', 'readFile', 'createReadStream'] as const) {
      const original = fs[key];
      vi.spyOn(fs, key).mockImplementation(guarded(original));
    }
    for (const key of ['open', 'readFile'] as const) {
      const original = fs.promises[key];
      vi.spyOn(fs.promises, key).mockImplementation(guarded(original));
    }
    try {
      // Positive control: this guard would fail on any newly introduced service-side profile read, including one caught internally.
      expect(() => fs.readFileSync(sentinel, 'utf8')).toThrow(/profile read attempted/);
      attemptedProfileReads.length = 0;
      const detected = await call(app, 'GET', '/api/runtimes/detection');
      expect(detected.json.runtimes.find((runtime: { key: string }) => runtime.key === 'claude')).toMatchObject({ signedIn: 'yes', method: 'claude.ai', subscriptionType: 'Claude Pro' });
      const savedRoute = await call(app, 'PUT', `${URL}/claude`, { choice: 'subscription' }, headers);
      expect(savedRoute.status, JSON.stringify(savedRoute.json)).toBe(200);
      expect(attemptedProfileReads).toEqual([]);
      const reads = fs.readFileSync(audit, 'utf8').trim().split('\n').map((line) => JSON.parse(line));
      expect(reads.map(read => read.args)).toEqual(['auth status --json', '--version', 'auth status --json', '--version', 'auth status --json']);
      expect(reads[0]).toMatchObject({ hasApiKey: true, hasOauthToken: true, home: ambientHome, userHome: ambientUserHome });
      for (const read of reads.slice(1)) expect(read).toMatchObject({ hasApiKey: false, hasOauthToken: false, home: profileHome, userHome: profileUserHome });
      config.providers.claudeProfile = { ...config.providers.claudeProfile!, executableSha256: '0'.repeat(64) };
      const rejected = await call(app, 'POST', '/api/runtimes/detection/check', {});
      expect(rejected.json.runtimes.find((runtime: { key: string }) => runtime.key === 'claude')).toMatchObject({ signedIn: 'unknown', reason: 'The selected Claude runtime profile could not be verified, so nothing was asked.' });
      expect(fs.readFileSync(audit, 'utf8').trim().split('\n')).toHaveLength(5);
      expect(attemptedProfileReads).toEqual([]);
    } finally { vi.restoreAllMocks(); }
  });

  it('states the one next step for missing, signed-out, and unsupported Claude account snapshots', async () => {
    const { app, config } = fresh();
    const shown = await call(app, 'GET', '/api/runtimes/detection');
    expect(shown.status).toBe(200);
    expect((await call(app, 'GET', URL)).json.claude.choices[0].reason).toMatch(/was not found on this PC/i);
    const dir = tmpDir('aos-claude-status-');
    const source = (status: Record<string, unknown>, code = 0) => `const args = process.argv.slice(2).join(' ');
if (args === '--version') process.stdout.write('2.1.322 (Claude Code)\\n');
else if (args === 'auth status --json') { process.stdout.write(JSON.stringify(${JSON.stringify(status)}) + '\\n'); process.exitCode = ${code}; }
else process.exitCode = 9;`;
    config.providers.claudeBinary = fakeShim(dir, 'claude-out', source({ loggedIn: false, authMethod: 'none' }, 1));
    await call(app, 'POST', '/api/runtimes/detection/check', {});
    expect((await call(app, 'GET', URL)).json.claude.choices[0].reason).toMatch(/Sign in to Claude Code/i);
    config.providers.claudeBinary = fakeShim(dir, 'claude-unknown-plan', source({ loggedIn: true, authMethod: 'claude.ai', planDisplayName: 'Claude Enterprise' }));
    await call(app, 'POST', '/api/runtimes/detection/check', {});
    const unknownPlan = (await call(app, 'GET', URL)).json.claude;
    expect(unknownPlan.choices[0]).toMatchObject({ available: true, note: expect.stringContaining('Use your Claude subscription') });
    expect(unknownPlan.claudeSubscription).toMatchObject({ state: 'ready' });
    config.providers.claudeBinary = fakeShim(dir, 'claude-api-key', source({ loggedIn: true, authMethod: 'api_key', planDisplayName: 'Claude Pro' }));
    await call(app, 'POST', '/api/runtimes/detection/check', {});
    expect((await call(app, 'GET', URL)).json.claude.choices[0].reason).toMatch(/did not report a Claude subscription sign-in/i);
  });

  it('can be turned off again', async () => {
    const { app, config, ctx, file, headers, managed } = fresh();
    const codexStandIn = { path: 'C:\\stand-in\\codex.exe', needsShell: false };
    vi.spyOn(ctx.providers, 'resolve').mockReturnValue(codexStandIn);
    vi.spyOn(ctx.providers, 'resolveAvailability').mockReturnValue(codexStandIn);
    await call(app, 'PUT', `${URL}/codex`, { choice: 'chatgpt' }, headers);
    const r = await call(app, 'PUT', `${URL}/codex`, { choice: null }, headers);
    expect(r.status).toBe(200);
    expect(r.json.codex.current).toBeNull();
    expect(config.providers.codexManagedRoute).toBeUndefined();
    expect(managed.activation('codex')).toMatch(/press Use my ChatGPT sign-in/);
    expect(JSON.parse(fs.readFileSync(file, 'utf8')).providers).toEqual({});
  });

  it('refuses anything but the app\'s own page, and any choice it does not offer', async () => {
    const { app, config, file, headers } = fresh();
    expect((await call(app, 'PUT', `${URL}/codex`, { choice: 'chatgpt' })).status).toBe(403);
    expect((await call(app, 'PUT', `${URL}/codex`, { choice: 'chatgpt' }, { origin: headers.origin })).status).toBe(403);
    for (const [provider, choice] of [['codex', 'somewhere-else'], ['claude', 'subscription-oauth'], ['claude', 'provider-approved'], ['claude', 'chatgpt'], ['antigravity', 'chatgpt'], ['codex', { account: 'chatgpt', modelProvider: 'evil' }]] as const) {
      const r = await call(app, 'PUT', `${URL}/${provider}`, { choice }, headers);
      expect(r.status, `${provider} ${JSON.stringify(choice)}`).toBeGreaterThanOrEqual(400);
    }
    expect(fs.existsSync(file)).toBe(false);
    expect(config.providers.codexManagedRoute).toBeUndefined();
    expect(config.providers.claudeManagedAuth).toBe('blocked');
  });

  it('shows a route set by hand and will not change it (the owner\'s Claude subscription)', async () => {
    const { app, config, file, headers, managed } = fresh();
    const route = { apiProvider: 'firstParty', credential: 'subscription-oauth', subscriptionType: 'Claude Ultra' } as const;
    config.providers.claudeManagedAuth = 'provider-approved';
    config.providers.claudeManagedRoute = route;
    const shown = await call(app, 'GET', URL);
    expect(shown.json.claude.current).toEqual({ id: null, label: 'Claude Ultra subscription', fixed: true });
    for (const choice of ['subscription', 'api-key', null]) {
      const r = await call(app, 'PUT', `${URL}/claude`, { choice }, headers);
      expect(r.status).toBe(409);
    }
    expect(config.providers.claudeManagedRoute).toEqual(route);
    expect(managed.activation('claude') ?? '').not.toMatch(/subscription.*terminal/i);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('keeps a subscription route fixed when its chooser marker is stale or malformed', async () => {
    const { app, config, headers, file } = fresh();
    const route = { apiProvider: 'firstParty', credential: 'subscription-oauth', subscriptionType: 'Claude Pro' } as const;
    config.providers.claudeManagedAuth = 'provider-approved';
    config.providers.claudeManagedRoute = route;
    config.providers.claudeManagedRouteChoice = { choice: 'subscription', route: { ...route, subscriptionType: 'Claude Max' } };
    expect((await call(app, 'GET', URL)).json.claude.current).toEqual({ id: null, label: 'Claude Pro subscription', fixed: true });
    expect((await call(app, 'PUT', `${URL}/claude`, { choice: null }, headers)).status).toBe(409);
    expect(config.providers.claudeManagedRoute).toEqual(route);
    expect(fs.existsSync(file)).toBe(false);
  });

  it('shows a valid preexisting plan-bearing chooser record as Your Claude subscription', async () => {
    const { app, config, headers, file } = fresh();
    const route = { apiProvider: 'firstParty', credential: 'subscription-oauth', subscriptionType: 'Claude Max' } as const;
    Object.assign(config.providers, { claudeManagedAuth: 'provider-approved', claudeManagedRoute: route, claudeManagedRouteChoice: { choice: 'subscription' as const, route } });
    expect((await call(app, 'GET', URL)).json.claude.current).toEqual({ id: 'subscription', label: 'Your Claude subscription', fixed: false });
    expect((await call(app, 'PUT', `${URL}/claude`, { choice: null }, headers)).status).toBe(200);
    expect(fs.existsSync(file)).toBe(true);
  });

  it('leaves a data/config.json it cannot read alone', async () => {
    const { app, config, file, headers } = fresh();
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, '{ not json');
    const r = await call(app, 'PUT', `${URL}/codex`, { choice: 'chatgpt' }, headers);
    expect(r.status).toBe(409);
    expect(fs.readFileSync(file, 'utf8')).toBe('{ not json');
    expect(config.providers.codexManagedRoute).toBeUndefined();
  });
});

describe('the Claude subscription preflight diagnostic', () => {
  const chooserRoute = () => claudeRoute('provider-approved', { apiProvider: 'firstParty', credential: 'subscription-oauth', selection: 'claude.ai' })!;
  const account = (value: Record<string, unknown>) => value as never;

  it('accepts a chooser route despite a different reported plan or an OAuth token source, but names each failed account check without exposing values', () => {
    const route = chooserRoute();
    expect(route).toMatchObject({ credential: 'subscription-oauth', selection: 'claude.ai' });
    expect(() => verifyClaudeAccount(account({ apiProvider: 'firstParty', apiKeySource: 'none', tokenSource: 'oauth', subscriptionType: 'Claude Max' }), route)).not.toThrow();
    expect(() => verifyClaudeAccount(account({ apiProvider: 'firstParty', apiKeySource: 'ANTHROPIC_API_KEY' }), route)).toThrow('Claude Code reported an API key in use for this turn. Nothing was sent.');
    expect(() => verifyClaudeAccount(account({ apiKeySource: 'none' }), route)).toThrow('Claude Code did not confirm its first-party Claude account for this turn. Nothing was sent.');
    expect(() => verifyClaudeAccount(account({ apiProvider: 'third-party', apiKeySource: 'none' }), route)).toThrow('Claude Code did not confirm its first-party Claude account for this turn. Nothing was sent.');
  });

  it('keeps a plan-bearing hand-written route working after a plan rename', () => {
    const route = claudeRoute('provider-approved', { apiProvider: 'firstParty', credential: 'subscription-oauth', subscriptionType: 'Claude Ultra' })!;
    expect(() => verifyClaudeAccount(account({ apiProvider: 'firstParty', apiKeySource: 'none', subscriptionType: 'Claude Max' }), route)).not.toThrow();
  });

  it('rechecks a chooser-owned legacy route in its selected profile before input, but leaves a fixed route untouched', async () => {
    const root = tmpDir('aos-claude-chooser-signin-'), home = path.join(root, 'profile', '.claude'), userHome = path.join(root, 'profile'), tempDir = path.join(root, 'temp');
    fs.mkdirSync(home, { recursive: true }); fs.mkdirSync(tempDir, { recursive: true });
    const profile = { home, userHome, tempDir };
    const binary = async (name: string, status: Record<string, unknown>, code = 0) => resolveBinaryAsync(fakeShim(path.join(root, name), 'claude', `const args = process.argv.slice(2).join(' '); if (args === 'auth status --json') { process.stdout.write(JSON.stringify(${JSON.stringify(status)})); process.exitCode = ${code}; } else if (args === '--version') process.stdout.write('2.1.322 (Claude Code)'); else process.exitCode = 9;`));
    const previous = { apiProvider: 'firstParty', credential: 'subscription-oauth', subscriptionType: 'Claude Max' } as const;
    const marker = { choice: 'subscription' as const, route: previous };
    const chooser = selectedClaudeChooserRoute(claudeRoute('provider-approved', previous), marker)!;
    expect(chooser).toMatchObject({ selection: 'claude.ai' });
    await expect(verifyClaudeSubscriptionSignIn((await binary('signed-out', { loggedIn: false, authMethod: 'none' }, 1))!, process.env, profile)).rejects.toThrow('Claude Code did not confirm that you are signed in for this turn. Nothing was sent.');
    await expect(verifyClaudeSubscriptionSignIn((await binary('console', { loggedIn: true, authMethod: 'claude.ai', apiProvider: 'console' }))!, process.env, profile)).rejects.toThrow('Claude Code did not confirm its first-party Claude provider for this turn. Nothing was sent.');
    expect(selectedClaudeChooserRoute(claudeRoute('provider-approved', previous), undefined)).toEqual(claudeRoute('provider-approved', previous));
  });
});

describe('the version the service reports', () => {
  const root = (h: ReturnType<typeof testApp>) => { const dir = path.join(h.root, 'app'); fs.mkdirSync(dir, { recursive: true }); h.config.appRoot = dir; return dir; };

  it('is the release version on an installed shared build', async () => {
    const h = testApp(), dir = root(h);
    fs.writeFileSync(path.join(dir, 'bundle.json'), JSON.stringify({ appId: 'app.agentic-os.shared' }));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '0.4.0' }));
    expect((await call(h.app, 'GET', '/api/health')).json.version).toBe('0.4.0');
  });

  it('is the share packet\'s version on a copy made from the zip', async () => {
    const h = testApp(), dir = root(h);
    fs.writeFileSync(path.join(dir, 'share-version.json'), JSON.stringify({ version: '2026.10.27.1' }));
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version: '0.1.0' }));
    expect((await call(h.app, 'GET', '/api/health')).json.version).toBe('2026.10.27.1');
  });

  it('reports the package from each app root, including prereleases without a share stamp', async () => {
    const earlier = testApp(), beta = testApp(), missing = testApp();
    fs.writeFileSync(path.join(root(earlier), 'package.json'), JSON.stringify({ version: '0.1.0' }));
    fs.writeFileSync(path.join(root(beta), 'package.json'), JSON.stringify({ version: '1.0.0-beta.1' }));
    root(missing);
    expect((await call(earlier.app, 'GET', '/api/health')).json.version).toBe('0.1.0');
    expect((await call(beta.app, 'GET', '/api/health')).json.version).toBe('1.0.0-beta.1');
    expect((await call(missing.app, 'GET', '/api/health')).json.version).toBe('unknown');
  });

  it('says it does not know on a shared build whose version cannot be read', async () => {
    const h = testApp(), dir = root(h);
    fs.writeFileSync(path.join(dir, 'bundle.json'), '{}');
    fs.writeFileSync(path.join(dir, 'package.json'), '{ not json');
    expect((await call(h.app, 'GET', '/api/health')).json.version).toBe('unknown');
  });
});
