import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { RuntimeDetector, locateFromConfig, type Located } from '../agents/managed/runtime-detection.js';
import { parseClaudeAuthStatus, parseCodexLoginStatus, parseOpenCodeAccounts } from '../agents/managed/sign-in-probes.js';
import { pinRuntimeBinary } from '../agents/managed/binary-identity.js';
import { runCliOffThread } from '../providers/cli-thread.js';
import { ProviderRegistry } from '../providers/index.js';
import { clearResolvedBinaryCache, resolveBinaryAsync, runCli, selectedBinary, type CliResult, type ResolvedBinary } from '../providers/common.js';
import type { RuntimeKey } from '../../shared/runtimes.js';
import { call, fakeShim, NO_PAGE_KEY, testApp, testConfig, tmpDir } from './helpers.js';

/**
 * Detection and sign-in (upgrade plan 3.2, 2026-11-10). Every tool here is a stand-in: a small node script that prints
 * what a signed-in or a signed-out tool would. No real tool is run, and nothing signs in or out.
 */

const result = (code: number | null, stdout = '', stderr = '', timedOut = false): CliResult => ({ ok: code === 0 && !timedOut, code, stdout, stderr, timedOut, command: 'x' });

describe('the probes’ parsers', () => {
  it('claude auth status: signed in, signed out, garbage and a timeout', () => {
    expect(parseClaudeAuthStatus(result(0, JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', email: 'a@b.c' })))).toEqual({ signedIn: 'yes', reason: 'claude auth status answered: signed in.', method: 'claude.ai', apiProvider: 'firstParty' });
    expect(parseClaudeAuthStatus(result(0, JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', planDisplayName: 'Claude Pro', email: 'a@b.c' })))).toEqual({ signedIn: 'yes', reason: 'claude auth status answered: signed in.', method: 'claude.ai', apiProvider: 'firstParty', subscriptionType: 'Claude Pro', reportedPlan: 'Claude Pro' });
    expect(parseClaudeAuthStatus(result(0, JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', subscriptionType: 'max' })))).toMatchObject({ subscriptionType: 'Claude Max' });
    // A bounded plan label is display-only: a fresh first-party claude.ai sign-in, not a plan name, authorizes the chooser.
    expect(parseClaudeAuthStatus(result(0, JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', planDisplayName: 'Claude Enterprise' })))).toMatchObject({ reportedPlan: 'Claude Enterprise' });
    expect(parseClaudeAuthStatus(result(0, JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', planDisplayName: 'Claude Business Plus' })))).toMatchObject({ reportedPlan: 'Claude Business Plus' });
    expect(parseClaudeAuthStatus(result(0, JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', planDisplayName: 'Max 5x' })))).toMatchObject({ reportedPlan: 'Max 5x' });
    expect(parseClaudeAuthStatus(result(0, JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', planDisplayName: 'max_20x' })))).toMatchObject({ reportedPlan: 'max_20x' });
    expect(parseClaudeAuthStatus(result(0, JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', planDisplayName: 'Education' })))).toMatchObject({ reportedPlan: 'Education' });
    expect(parseClaudeAuthStatus(result(0, JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'thirdParty' })))).toMatchObject({ signedIn: 'yes', method: 'claude.ai', apiProvider: 'other' });
    const arbitrary = parseClaudeAuthStatus(result(0, JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', planDisplayName: 'Claude Enterprise token should not escape' })));
    expect(arbitrary).not.toHaveProperty('subscriptionType');
    expect(arbitrary).not.toHaveProperty('unrecognizedSubscriptionLabel');
    expect(JSON.stringify(arbitrary)).not.toContain('token should not escape');
    for (const label of ['Enterprise\nExtra', 'A'.repeat(32), 'member@example.test']) {
      expect(parseClaudeAuthStatus(result(0, JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', planDisplayName: label })))).not.toHaveProperty('reportedPlan');
    }
    expect(parseClaudeAuthStatus(result(0, JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', planDisplayName: 'constructor' })))).not.toHaveProperty('unrecognizedSubscriptionLabel');
    expect(parseClaudeAuthStatus(result(1, JSON.stringify({ loggedIn: false, authMethod: 'none' })))).toMatchObject({ signedIn: 'no' });
    expect(parseClaudeAuthStatus(result(1, JSON.stringify({ authMethod: 'none' })))).toMatchObject({ signedIn: 'no' });
    // garbage, contradictions and undocumented codes are unknown, never "signed out"
    expect(parseClaudeAuthStatus(result(0, 'Logged in!'))).toMatchObject({ signedIn: 'unknown' });
    expect(parseClaudeAuthStatus(result(1, 'error: unknown command auth'))).toMatchObject({ signedIn: 'unknown' });
    expect(parseClaudeAuthStatus(result(0, JSON.stringify({ authMethod: 'none' })))).toMatchObject({ signedIn: 'unknown' });
    expect(parseClaudeAuthStatus(result(1, JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' })))).toMatchObject({ signedIn: 'unknown' });
    expect(parseClaudeAuthStatus(result(2, JSON.stringify({ authMethod: 'none' })))).toMatchObject({ signedIn: 'unknown' });
    expect(parseClaudeAuthStatus(result(0, JSON.stringify({ authMethod: 'something_new' })))).toMatchObject({ signedIn: 'unknown' });
    expect(parseClaudeAuthStatus(result(null, '', '', true))).toEqual({ signedIn: 'unknown', reason: 'claude auth status did not answer within the time limit.' });
    expect(parseClaudeAuthStatus(result(null, '', 'spawn ENOENT'))).toMatchObject({ signedIn: 'unknown', reason: 'claude auth status could not be run.' });
  });

  it('OpenCode reports configured providers without keeping account identities or treating broken output as signed out', () => {
    const rows = [{ id: 'example', name: 'Example', connections: [{ name: 'private-account@example.test' }] }];
    const found = parseOpenCodeAccounts(result(0, JSON.stringify(rows)));
    expect(found.signedIn).toBe('yes');
    expect(JSON.stringify(found)).not.toContain('private-account');
    expect(parseOpenCodeAccounts(result(0, '[]')).signedIn).toBe('no');
    expect(parseOpenCodeAccounts(result(0, '[{"id":"example","connections":[]}]')).signedIn).toBe('no');
    for (const response of [result(0, '{}'), result(1, '[]'), result(0, '[{'), result(null, '', '', true)]) {
      expect(parseOpenCodeAccounts(response).signedIn).toBe('unknown');
    }
  });

  it('codex login status: by exit code and its stderr words, which are never kept', () => {
    const chatgpt = parseCodexLoginStatus(result(0, '', 'Logged in using ChatGPT'));
    expect(chatgpt).toMatchObject({ signedIn: 'yes', method: 'ChatGPT' });
    const key = parseCodexLoginStatus(result(0, '', 'API key configured - sk-proj-***ABCD\nAuthentication is checked when you send a request.'));
    expect(key).toMatchObject({ signedIn: 'yes', method: 'API key' });
    expect(JSON.stringify(key)).not.toContain('sk-proj');
    expect(parseCodexLoginStatus(result(1, '', 'Not logged in'))).toMatchObject({ signedIn: 'no' });
    expect(parseCodexLoginStatus(result(1, '', 'Error checking login status: permission denied'))).toMatchObject({ signedIn: 'unknown' });
    expect(parseCodexLoginStatus(result(0, 'something else'))).toMatchObject({ signedIn: 'unknown' });
    expect(parseCodexLoginStatus(result(null, '', '', true))).toMatchObject({ signedIn: 'unknown', reason: expect.stringMatching(/time limit/) });
  });

});

/** A stand-in tool: `--version` prints `version`; any other argument line is answered by `answers` (else exit 9). */
function standIn(dir: string, name: string, version: string, answers: Record<string, { out?: string; err?: string; code?: number; hang?: boolean }>): ResolvedBinary {
  const file = path.join(dir, `${name}.js`);
  fs.writeFileSync(file, `const a = process.argv.slice(2).join(' ');
const answers = ${JSON.stringify(answers)};
if (a === '--version') { process.stdout.write(${JSON.stringify(version)} + '\\n'); }
else if (answers[a]) {
  const x = answers[a];
  if (x.hang) setTimeout(() => {}, 60000);
  else { if (x.out) process.stdout.write(x.out + '\\n'); if (x.err) process.stderr.write(x.err + '\\n'); process.exitCode = x.code ?? 0; }
} else process.exitCode = 9;
`);
  return { path: process.execPath, needsShell: false, prefixArgs: [file] };
}

const CLAUDE_IN = { 'auth status --json': { out: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', email: 'someone@example.com', orgName: 'Somebody’s org' }) } };
const CLAUDE_OUT = { 'auth status --json': { out: JSON.stringify({ loggedIn: false, authMethod: 'none' }), code: 1 } };

/** A detector over stand-ins, recording each command run (by runtime) and how many ran at once. */
function harness(bins: Partial<Record<RuntimeKey, ResolvedBinary>>, opts: { timeoutMs?: number; delayMs?: number; now?: () => number } = {}) {
  const ran: Array<{ key: string; args: string }> = [];
  let active = 0, most = 0;
  const keyOf = (bin: ResolvedBinary) => (Object.entries(bins).find(([, b]) => b === bin)?.[0] ?? '?');
  const detector = new RuntimeDetector({
    locate: async (key): Promise<Located> => (key === 'local-strata' ? { installed: true, where: '1 model server configured' } : bins[key] ? { bin: bins[key] } : {}),
    run: async (bin, args, timeoutMs) => {
      ran.push({ key: keyOf(bin), args: args.join(' ') });
      active++; most = Math.max(most, active);
      try {
        if (opts.delayMs) await new Promise((r) => setTimeout(r, opts.delayMs));
        return await runCliOffThread(bin, args, { timeoutMs });
      } finally { active--; }
    },
    ...(opts.timeoutMs ? { timeoutMs: opts.timeoutMs } : {}),
    ...(opts.now ? { now: opts.now } : {}),
  });
  return { detector, ran, most: () => most };
}

describe('detection over stand-in tools', () => {
  it('finds each tool, reads its version against what the adapter accepts and asks the tool itself', async () => {
    const dir = tmpDir('aos-detect-');
    const { detector } = harness({
      claude: standIn(dir, 'claude', '2.1.322 (Claude Code)', CLAUDE_IN),
      codex: standIn(dir, 'codex', 'codex-cli 0.167.0', { 'login status': { err: 'Not logged in', code: 1 } }),
      cursor: standIn(dir, 'retired', '2026.10.30-27dcf5f', { 'status': { out: JSON.stringify({ isAuthenticated: true }) } }),
    });
    const r = await detector.read();
    expect(r.runtimes.map((x) => x.key)).toEqual(['claude', 'codex', 'grok', 'antigravity', 'opencode', 'local-strata', 'local-hermes']);
    const by = Object.fromEntries(r.runtimes.map((x) => [x.key, x]));
    expect(by.claude).toMatchObject({ installed: true, version: '2.1.322 (Claude Code)', versionAccepted: true, versionNewer: false, signedIn: 'yes', method: 'claude.ai', probe: 'claude auth status --json', signInCommand: 'claude auth login' });
    // Codex: no release is compared since 2026-11-10, so 0.167.0 is accepted; its turns check what it offers against its own schema
    expect(by.codex).toMatchObject({ installed: true, version: 'codex-cli 0.167.0', versionAccepted: true, versionNewer: false, signedIn: 'no', probe: 'codex login status', signInCommand: 'codex login' });
    expect(by.cursor).toBeUndefined();
    // not found: nothing was asked
    expect(by.grok).toMatchObject({ installed: false, signedIn: 'unknown', reason: 'Grok CLI was not found on this PC. Install it, then select Check again. Nothing was asked.' });
    expect(by['local-strata']).toMatchObject({ installed: true, signedIn: 'not-needed' });
    // nothing but the state and the method is kept: no email, no organization
    expect(JSON.stringify(r)).not.toMatch(/someone@example\.com|Somebody/);
    expect(Date.parse(r.freshUntil) - Date.parse(r.checkedAt)).toBe(5 * 60_000);
  });

  it('a signed-out tool, a tool that prints garbage and one that never answers', async () => {
    const dir = tmpDir('aos-detect-');
    const { detector } = harness({
      claude: standIn(dir, 'claude-out', '2.1.322 (Claude Code)', CLAUDE_OUT),
      opencode: standIn(dir, 'opencode-hang', '1.0.0', { 'auth list --format json --standalone': { hang: true } }),
      codex: standIn(dir, 'codex-garbage', 'codex-cli 0.160.0', { 'login status': { out: '¯\\_(ツ)_/¯' } }),
      cursor: standIn(dir, 'cursor-hang', '2026.10.30-27dcf5f', { 'status': { hang: true } }),
    }, { timeoutMs: 1500 });
    const started = Date.now();
    const by = Object.fromEntries((await detector.read()).runtimes.map((x) => [x.key, x]));
    expect(by.claude).toMatchObject({ signedIn: 'no', reason: 'claude auth status answered: not signed in.' });
    expect(by.codex).toMatchObject({ signedIn: 'unknown', versionAccepted: true });
    expect(by.cursor).toBeUndefined();
    // the limit really ends the wait (the worker's own limit plus its answer margin at most)
    expect(Date.now() - started).toBeLessThan(15_000);
  }, 30_000);

  it('runs no command for the sign-in of a runtime with no probe: unknown, with the reason', async () => {
    const dir = tmpDir('aos-detect-');
    const tool = (n: string, v: string) => standIn(dir, n, v, { '': { out: 'should never run' } });
    const { detector, ran } = harness({ antigravity: tool('agy', '1.5.3'), grok: tool('grok', 'grok 1.0.70 (f50904eaee6c) [stable]'), 'local-hermes': tool('hermes', 'Hermes Agent v0.23.0 (2026.9.24)') });
    const by = Object.fromEntries((await detector.read()).runtimes.map((x) => [x.key, x]));
    for (const k of ['antigravity', 'grok', 'local-hermes']) {
      expect(by[k]).toMatchObject({ installed: true, signedIn: 'unknown', reason: expect.stringMatching(/^No safe way to ask: /) });
      expect(by[k]!.probe).toBeUndefined();
      expect(ran.filter((x) => x.key === k).map((x) => x.args)).toEqual(['--version']);
    }
    expect(by.antigravity).toMatchObject({ version: '1.5.3', versionAccepted: true, signInCommand: 'agy acp --login' });
    expect(by.grok).toMatchObject({ versionAccepted: true, signInCommand: 'grok login' });
    expect(by['local-hermes']).toMatchObject({ versionAccepted: true, signInCommand: 'hermes model' });
    // the only commands run at all were the versions
    expect(ran.every((x) => x.args === '--version')).toBe(true);
  });

  it('keeps the answer five minutes: a read before then runs nothing, Check again asks afresh', async () => {
    const dir = tmpDir('aos-detect-');
    let now = Date.parse('2026-11-10T10:00:00Z');
    const { detector, ran } = harness({ claude: standIn(dir, 'claude', '2.1.322 (Claude Code)', CLAUDE_IN) }, { now: () => now });
    const first = await detector.read();
    expect(ran).toHaveLength(2);
    now += 4 * 60_000;
    // the same answer (a model server over HTTP is read again, which runs nothing: 2026-11-23)
    expect((await detector.read()).checkedAt).toBe(first.checkedAt);
    expect(ran).toHaveLength(2);
    now += 60_000 + 1;
    const second = await detector.read();
    expect(second).not.toBe(first);
    expect(ran).toHaveLength(4);
    await detector.checkAgain();
    expect(ran).toHaveLength(6);
  });

  it('a local model set up in Local models counts, and is seen at once inside the five minutes (list 3 real use, F7)', async () => {
    // Home said "No AI tool found yet" while the one-press card's own server ran and an agent was on it: only endpoints in
    // data/config.json counted, and the answer was kept five minutes
    let profiles: Array<{ profile: { backend: string }; startable: boolean; state: string }> = [];
    const ctx = { config: { local: { endpoints: [] } }, localProfiles: { report: () => ({ profiles }) } } as never;
    const detector = new RuntimeDetector({ locate: async (key) => (key === 'local-strata' ? locateFromConfig(ctx)(key) : {}), run: async () => { throw new Error('nothing runs'); } });
    const before = await detector.read();
    expect(before.runtimes.find((r) => r.key === 'local-strata')).toMatchObject({ installed: false, where: 'No local model server is configured.' });
    profiles = [{ profile: { backend: 'llama-cpp' }, startable: true, state: 'running' }];
    const after = await detector.read();
    expect(after.runtimes.find((r) => r.key === 'local-strata')).toMatchObject({ installed: true, where: '1 set up in Local models, 1 running', signedIn: 'not-needed' });
    expect(after.runtimes.find((r) => r.key === 'local-strata')?.localServerState).toBe('running');
    profiles[0]!.state = 'stopped';
    const stopped = await detector.read();
    expect(stopped.runtimes.find((r) => r.key === 'local-strata')).toMatchObject({ installed: true, localServerState: 'not-running' });
    const external = await locateFromConfig({ config: { local: { endpoints: [{}] } } } as never)('local-strata');
    expect(external).toMatchObject({ installed: true, localServerState: 'configured' });
    expect(after.checkedAt).toBe(before.checkedAt);
  });

  it('runs one command at a time, and callers at the same moment share one detection', async () => {
    const dir = tmpDir('aos-detect-');
    const { detector, ran, most } = harness({
      claude: standIn(dir, 'claude', '2.1.322 (Claude Code)', CLAUDE_IN),
      codex: standIn(dir, 'codex', 'codex-cli 0.160.0', { 'login status': { err: 'Logged in using ChatGPT' } }),
      antigravity: standIn(dir, 'agy', '1.5.3', {}),
    }, { delayMs: 40 });
    const [a, b, c] = await Promise.all([detector.read(), detector.checkAgain(), detector.read()]);
    expect(c).toBe(a);
    expect(b).not.toBe(a);
    expect(most()).toBe(1);
    expect(ran).toHaveLength(10);
  });

  it('can freshly check one runtime without replacing the report a page is reading', async () => {
    const dir = tmpDir('aos-detect-');
    const { detector, ran } = harness({ claude: standIn(dir, 'claude', '2.1.322 (Claude Code)', { 'auth status --json': { out: JSON.stringify({ loggedIn: true, authMethod: 'claude.ai', apiProvider: 'firstParty', planDisplayName: 'Claude Ultra', email: 'never-kept@example.com' }) } }) });
    const report = await detector.read();
    const before = ran.length;
    const claude = await detector.checkRuntime('claude');
    expect(claude).toMatchObject({ installed: true, signedIn: 'yes', apiProvider: 'firstParty', reportedPlan: 'Claude Ultra', subscriptionType: 'Claude Ultra' });
    expect(ran.slice(before).map((entry) => entry.args)).toEqual(['--version', 'auth status --json']);
    expect(detector.lastKnown()).toBe(report);
    expect(JSON.stringify(claude)).not.toContain('never-kept@example.com');
  });

  it('does not probe a removed executable even when its location is supplied', async () => {
    const { detector, ran } = harness({ cursor: { path: 'removed.exe', needsShell: false } });
    expect((await detector.read()).runtimes.some(r => r.key === 'cursor')).toBe(false);
    expect(ran).toHaveLength(0);
  });

  it('gives every missing program one next step that a fresh scan can perform', async () => {
    const { detector } = harness({});
    const report = await detector.read();
    for (const runtime of report.runtimes.filter((runtime) => runtime.key !== 'local-strata')) {
      expect(runtime.reason).toMatch(/Install it, then select Check again\. Nothing was asked\.$/);
    }
  });
});

describe('fresh Windows CLI lookup', () => {
  it('finds a Claude Code stand-in in its documented install folder outside PATH, then starts it by its resolved path', async () => {
    const root = tmpDir('aos-known-claude-'), bin = path.join(root, '.local', 'bin');
    const previous = process.env.USERPROFILE;
    process.env.USERPROFILE = root;
    try {
      fakeShim(bin, 'claude', `if (process.argv.slice(2).join(' ') === 'turn') process.stdout.write('stand-in turn ran'); else process.exitCode = 9;`);
      const found = await resolveBinaryAsync('claude', { fresh: true, skipPathSearch: true, readWindowsPath: () => [] });
      expect(found).toMatchObject({ path: process.execPath, needsShell: false });
      await expect(runCli(found!, ['turn'], { env: { PATH: '' } })).resolves.toMatchObject({ ok: true, stdout: 'stand-in turn ran' });
    } finally {
      if (previous === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previous;
      clearResolvedBinaryCache('claude');
    }
  });

  it('bypasses a stale miss when a user refreshes after Windows PATH changes', async () => {
    const bin = path.join(tmpDir('aos-registry-path-'), 'bin');
    const name = 'aos-registry-standin';
    let registryPath: string[] = [];
    const lookup = (fresh = false) => resolveBinaryAsync(name, { fresh, skipPathSearch: true, readWindowsPath: () => registryPath });
    await expect(lookup()).resolves.toBeUndefined();
    fakeShim(bin, name, `process.stdout.write('ready');`);
    registryPath = [bin];
    // The ordinary one-minute name cache still has the original miss.
    await expect(lookup()).resolves.toBeUndefined();
    const found = await lookup(true);
    expect(found).toMatchObject({ path: process.execPath, needsShell: false });
    await expect(runCli(found!, [], { env: { PATH: '' } })).resolves.toMatchObject({ ok: true, stdout: 'ready' });
    clearResolvedBinaryCache(name);
  });

  it('reconsiders a previous miss when another full detection supplies a new Windows PATH snapshot', async () => {
    const name = 'aos-new-snapshot', bin = path.join(tmpDir('aos-passive-path-'), 'new');
    try {
      await expect(resolveBinaryAsync(name, { windowsPath: [], skipPathSearch: true })).resolves.toBeUndefined();
      fakeShim(bin, name, "process.stdout.write('new');");
      const found = await resolveBinaryAsync(name, { windowsPath: [bin], skipPathSearch: true });
      expect(found?.identityFiles?.[0]).toBe(path.join(bin, name + '.cmd'));
    } finally { clearResolvedBinaryCache(name); }
  });

  it('uses the current registry PATH before an older inherited PATH on an explicit refresh', async () => {
    const root = tmpDir('aos-registry-precedence-'), oldBin = path.join(root, 'old'), currentBin = path.join(root, 'current');
    const name = 'aos-registry-precedence';
    const previous = process.env.PATH;
    process.env.PATH = oldBin;
    try {
      fakeShim(oldBin, name, `process.stdout.write('old');`);
      fakeShim(currentBin, name, `process.stdout.write('current');`);
      const stale = await resolveBinaryAsync(name, { windowsPath: [] });
      await expect(runCli(stale!, [], { env: { PATH: '' } })).resolves.toMatchObject({ ok: true, stdout: 'old' });
      const found = await resolveBinaryAsync(name, { fresh: true, windowsPath: [currentBin] });
      await expect(runCli(found!, [], { env: { PATH: '' } })).resolves.toMatchObject({ ok: true, stdout: 'current' });
    } finally {
      if (previous === undefined) delete process.env.PATH;
      else process.env.PATH = previous;
      clearResolvedBinaryCache(name);
    }
  });

  it('gives a fresh selection to ProviderRegistry over its old cached program, and pins the exact stand-in before launch', async () => {
    const root = tmpDir('aos-provider-refresh-'), oldBin = path.join(root, 'old'), currentBin = path.join(root, 'current');
    const previous = process.env.PATH, previousHome = process.env.USERPROFILE;
    let now = Date.parse('2026-11-26T21:30:00Z');
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => now);
    process.env.PATH = '';
    process.env.USERPROFILE = root;
    try {
      fakeShim(oldBin, 'claude', `process.stdout.write('old');`);
      fakeShim(currentBin, 'claude', `process.stdout.write('current');`);
      const { config } = testConfig();
      config.providers.claudeBinary = 'claude';
      const providers = new ProviderRegistry(config);
      await resolveBinaryAsync('claude', { fresh: true, skipPathSearch: true, windowsPath: [oldBin] });
      const old = providers.resolve('claude')!;
      await expect(runCli(old, [], { env: { PATH: '' } })).resolves.toMatchObject({ ok: true, stdout: 'old' });
      // Provider capability refresh takes the same explicit fresh snapshot as the Runtime detector, rather than
      // falling back to the desktop process's inherited PATH.
      await providers.status('claude', true, [currentBin]);
      const current = providers.resolve('claude')!;
      await expect(runCli(current, [], { env: { PATH: '' } })).resolves.toMatchObject({ ok: true, stdout: 'current' });
      const pin = await pinRuntimeBinary(current);
      pin();
      await expect(pin.verify()).resolves.toBeUndefined();
      // The ordinary 60 s lookup cache is deliberately irrelevant to a delayed first turn: the detector's last
      // registry-backed selection remains until another detector scan replaces it.
      now += 61_000;
      expect(providers.resolve('claude')?.prefixArgs).toEqual(current.prefixArgs);
      // A later detector miss is equally authoritative: it removes ProviderRegistry's old positive cache.
      await resolveBinaryAsync('claude', { fresh: true, skipPathSearch: true, windowsPath: [] });
      expect(providers.resolve('claude')).toBeUndefined();
    } finally {
      if (previous === undefined) delete process.env.PATH;
      else process.env.PATH = previous;
      if (previousHome === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousHome;
      clock.mockRestore();
      clearResolvedBinaryCache('claude');
    }
  });

  it('does not let an older registry lookup publish after a newer detector result', async () => {
    const root = tmpDir('aos-registry-race-'), oldBin = path.join(root, 'old'), currentBin = path.join(root, 'current');
    const previousHome = process.env.USERPROFILE;
    process.env.USERPROFILE = root;
    let release!: () => void;
    const waitForOldPath = new Promise<void>((resolve) => { release = resolve; });
    try {
      fakeShim(oldBin, 'claude', `process.stdout.write('old');`);
      fakeShim(currentBin, 'claude', `process.stdout.write('current');`);
      const old = resolveBinaryAsync('claude', {
        fresh: true,
        skipPathSearch: true,
        readWindowsPath: async () => { await waitForOldPath; return [oldBin]; },
      });
      const current = await resolveBinaryAsync('claude', { fresh: true, skipPathSearch: true, windowsPath: [currentBin] });
      release();
      await old;
      expect(selectedBinary('claude')).toMatchObject({ known: true, bin: { prefixArgs: current?.prefixArgs } });
      await expect(resolveBinaryAsync('claude')).resolves.toMatchObject({ prefixArgs: current?.prefixArgs });
    } finally {
      if (previousHome === undefined) delete process.env.USERPROFILE;
      else process.env.USERPROFILE = previousHome;
      clearResolvedBinaryCache('claude');
    }
  });

  it('rejects drive-relative, unresolved-variable, UNC and device PATH entries', async () => {
    const name = 'aos-invalid-path-entry';
    await expect(resolveBinaryAsync(name, { fresh: true, skipPathSearch: true, readWindowsPath: () => ['\\relative-to-current-drive', '%NOT_DEFINED%\\bin', '\\\\server\\share\\bin', '\\\\?\\C:\\tools'] })).resolves.toBeUndefined();
    clearResolvedBinaryCache(name);
  });
});

describe('detector Windows PATH preparation', () => {
  it('reads Windows PATH once per full scan and gives the same bounded snapshot to every runtime lookup', async () => {
    const snapshot = ['C:\\newly-installed\\bin'];
    let reads = 0;
    const seen: Array<readonly string[] | undefined> = [];
    const detector = new RuntimeDetector({
      windowsPath: async () => { reads++; return snapshot; },
      locate: async (_key, options) => { seen.push(options?.windowsPath); return {}; },
      run: async () => { throw new Error('no program is present'); },
    });
    await detector.checkAgain();
    expect(reads).toBe(1);
    expect(seen.length).toBeGreaterThan(1);
    expect(seen.every((entry) => entry === snapshot)).toBe(true);
  });
});

describe('the routes', () => {
  it('list the contract and the detection read only; Check again needs the page key', async () => {
    const { app, ctx } = testApp();
    const dir = tmpDir('aos-detect-route-');
    const script = (version: string, answers: string) => `const a = process.argv.slice(2).join(' ');\nif (a === '--version') process.stdout.write(${JSON.stringify(version)} + '\\n');\nelse { ${answers} }\n`;
    ctx.config.providers.claudeBinary = fakeShim(dir, 'claude', script('2.1.322 (Claude Code)', `if (a === 'auth status --json') process.stdout.write(JSON.stringify({ loggedIn: true, authMethod: 'claude.ai' }) + '\\n'); else process.exitCode = 9;`));
    ctx.config.providers.codexBinary = fakeShim(dir, 'codex', script('codex-cli 0.160.0', `if (a === 'login status') { process.stderr.write('Not logged in\\n'); process.exitCode = 1; } else process.exitCode = 9;`));

    const contract = await call(app, 'GET', '/api/runtimes/contract');
    expect(contract.status).toBe(200);
    expect(contract.json.runtimes.map((d: { key: string }) => d.key)).toEqual(['claude', 'codex', 'grok', 'antigravity', 'opencode', 'local-strata', 'local-hermes']);

    const read = await call(app, 'GET', '/api/runtimes/detection');
    expect(read.status).toBe(200);
    expect(Object.keys(read.json).sort()).toEqual(['checkedAt', 'freshUntil', 'runtimes']);
    const by = Object.fromEntries(read.json.runtimes.map((x: { key: string }) => [x.key, x]));
    expect(by.claude).toMatchObject({ installed: true, version: '2.1.322 (Claude Code)', signedIn: 'yes', method: 'claude.ai' });
    expect(by.codex).toMatchObject({ installed: true, versionAccepted: true, signedIn: 'no', signInCommand: 'codex login' });
    // the test configuration names programs that do not exist
    for (const k of ['grok', 'antigravity', 'local-hermes']) expect(by[k]).toMatchObject({ installed: false, signedIn: 'unknown' });

    // a second read is the kept answer
    expect((await call(app, 'GET', '/api/runtimes/detection')).json.checkedAt).toBe(read.json.checkedAt);

    // Check again is a change: without the page key it is refused and runs nothing
    const refused = await call(app, 'POST', '/api/runtimes/detection/check', {}, NO_PAGE_KEY);
    expect(refused.status).toBe(403);
    expect((await call(app, 'GET', '/api/runtimes/detection')).json.checkedAt).toBe(read.json.checkedAt);
    await new Promise((r) => setTimeout(r, 5));
    const again = await call(app, 'POST', '/api/runtimes/detection/check', {});
    expect(again.status).toBe(200);
    expect(again.json.checkedAt > read.json.checkedAt).toBe(true);
  }, 60_000);
});
