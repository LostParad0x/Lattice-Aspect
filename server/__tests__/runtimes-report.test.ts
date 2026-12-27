import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { nativePeFixture } from './fixtures/native-pe.js';
import { describe, expect, it } from 'vitest';
import { addNebulaRules, antigravityPaths, nebulaRules, rulesReason } from '../agents/managed/antigravity-settings.js';
import { askVersion, realTurns, RUNTIME_CHECKS, runtimesReporter } from '../agents/managed/runtimes.js';
import { describeAccess, permissionOptions } from '../../shared/access.js';
import type { ManagedSession } from '../../shared/unified.js';

/** System › Runtimes (wave 5 P3, 2026-11-05): found version, what each adapter checks (no runtime has a pin since
 * 2026-11-11), the versions seen, Nebula's rules and the latest real turn recorded. */
const home = () => fs.mkdtempSync(path.join(os.tmpdir(), 'aos-runtimes-'));
type S = Pick<ManagedSession, 'provider' | 'config' | 'binding' | 'effective'>;
const session = (provider: S['provider'], at?: string, extra: Partial<S['config']> = {}, nativeId = 'n1'): S => ({
  provider, config: { model: 'm', policy: 'review', trustRuntime: true, ...extra }, binding: { executor: 'owned-process', writer: 'os', ...(nativeId ? { nativeId } : {}) },
  ...(at ? { effective: { requested: 'review', version: `${provider}-v`, runtime: {}, enforcement: [], limitations: [], observedAt: at, verified: 'fixture-tested' } } : {}),
});

describe('the real-turn record', () => {
  it('takes the latest turn each runtime confirmed, counting agents, with Local split into Strata and Hermes', () => {
    const turns = realTurns([
      session('grok', '2026-11-04T10:00:00.000Z'), session('grok', '2026-11-05T10:00:00.000Z'), session('grok', '2026-11-03T10:00:00.000Z'),
      session('local', '2026-11-04T11:00:00.000Z', { localRuntime: 'hermes' }), session('local', '2026-11-04T12:00:00.000Z'),
      session('cursor'), session('antigravity', '2026-11-05T08:00:00.000Z', {}, ''),
    ]);
    expect(turns.grok).toEqual({ at: '2026-11-05T10:00:00.000Z', agents: 3, version: 'grok-v' });
    expect(turns['local-hermes']?.at).toBe('2026-11-04T11:00:00.000Z');
    expect(turns['local-strata']?.at).toBe('2026-11-04T12:00:00.000Z');
    // no confirmation, or no native conversation: nothing recorded
    expect(turns.cursor).toBeUndefined();
    expect(turns.antigravity).toBeUndefined();
  });
});

describe('the report', () => {
  it('lists all eight rows with what each adapter checks, found state, versions seen and turns, asks each CLI its version once and keeps it', async () => {
    const h = home(), asked: string[] = [];
    const openCode = path.join(h, 'opencode.exe'); fs.writeFileSync(openCode, nativePeFixture());
    const seen = { runtime: 'antigravity' as const, binary: 'C:\\bin\\antigravity.exe', version: '1.6.0', firstSeen: '2026-11-11T09:00:00.000Z', lastSeen: '2026-11-11T09:30:00.000Z', turns: 2, firstTurnAt: '2026-11-11T09:00:00.000Z', checks: { passed: true, at: '2026-11-11T09:30:00.000Z' } };
    const report = runtimesReporter({
      sessions: () => [session('antigravity', '2026-11-05T09:00:00.000Z') as ManagedSession],
      providerVersion: async p => (p === 'claude' ? { available: true, version: '2.1.300' } : { available: false }),
      resolve: p => (p === 'cursor' ? undefined : { path: p === 'opencode' ? openCode : `C:\\bin\\${p}.exe`, needsShell: false }),
      localServers: 2, paths: antigravityPaths(h),
      askVersion: async bin => { asked.push(bin.path); return bin.path.includes('grok') ? 'grok 1.0.70' : '1.5.0'; },
      versions: key => (key === 'antigravity' ? [seen] : []),
    });
    const r = await report();
    expect(r.runtimes.map(x => x.key)).toEqual(['claude', 'codex', 'grok', 'antigravity', 'opencode', 'local-strata', 'local-hermes']);
    // no runtime has a pin since 2026-11-11 (Codex since 2026-11-10): each row says what its adapter checks instead
    expect(r.runtimes.find(x => x.key === 'claude')).toMatchObject({ found: true, version: '2.1.300', checks: RUNTIME_CHECKS.claude });
    expect(r.runtimes.find(x => x.key === 'codex')).toMatchObject({ found: false, checks: expect.stringMatching(/^Any version\. Before each reply, the app checks that this version understands every request/) });
    expect(r.runtimes.find(x => x.key === 'grok')).toMatchObject({ found: true, version: 'grok 1.0.70', checks: expect.stringMatching(/^Any version\. The app checks it accepts the options/) });
    expect(r.runtimes.find(x => x.key === 'cursor')).toBeUndefined();
    expect(r.runtimes.find(x => x.key === 'antigravity')).toMatchObject({ found: true, version: '1.5.0', seen: [seen], realTurn: { at: '2026-11-05T09:00:00.000Z', agents: 1 } });
    expect(JSON.stringify(r.runtimes)).not.toMatch(/"pin"/);
    expect(r.runtimes.find(x => x.key === 'local-strata')).toMatchObject({ found: true });
    expect(r.runtimes.find(x => x.key === 'local-hermes')).toMatchObject({ found: false });
    expect(r.nebulaRules).toMatchObject({ ok: false, missing: ['command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)'], file: antigravityPaths(h).settings });
    await report();
    expect(asked).toHaveLength(3);
    expect(asked).toContain(openCode);
    // two npm shims that unwrap to the same node.exe are two programs
    const shims: string[] = [];
    const r2 = await runtimesReporter({ sessions: () => [], providerVersion: async () => undefined, localServers: 0, paths: antigravityPaths(h),
      resolve: p => ({ path: 'C:\node.exe', needsShell: false, prefixArgs: [`${p}.js`] }),
      askVersion: async bin => { shims.push(bin.prefixArgs![0]!); return `${bin.prefixArgs![0]} 1`; } })();
    expect(r2.runtimes.find(x => x.key === 'grok')?.version).toBe('grok.js 1');
    expect(r2.runtimes.find(x => x.key === 'opencode')?.version).toBeUndefined();
    expect(shims).not.toContain('opencode.js');
    expect(shims).toHaveLength(2);
  });

  it('shows the rules in place once they are added', async () => {
    const h = home(), paths = antigravityPaths(h);
    addNebulaRules(paths);
    const r = await runtimesReporter({ sessions: () => [], providerVersion: async () => undefined, resolve: () => undefined, localServers: 0, paths })();
    expect(r.nebulaRules).toMatchObject({ ok: true, missing: [] });
  });

  it('ends a --version that does not answer in time', async () => {
    const dir = home(), script = path.join(dir, 'hang.js');
    fs.writeFileSync(script, 'setTimeout(() => {}, 60000);\n');
    const started = Date.now();
    expect(await askVersion({ path: process.execPath, needsShell: false, prefixArgs: [script] }, 500)).toBeUndefined();
    expect(Date.now() - started).toBeLessThan(5000);
    fs.writeFileSync(script, 'console.log("9.9.9")\n');
    expect(await askVersion({ path: process.execPath, needsShell: false, prefixArgs: [script] }, 5000)).toBe('9.9.9');
  });
});

describe('Nebula’s message and policy text tell the truth', () => {
  it('names the settings file and where the button is', () => {
    const h = home(), state = nebulaRules(antigravityPaths(h));
    const text = rulesReason(state);
    expect(text).toContain(antigravityPaths(h).settings);
    expect(text).toContain('New agent');
    expect(text).toContain('System › AI tools');
  });
  it('says what the rules block, what they do not name, and where plan mode writes', () => {
    const review = describeAccess({ provider: 'antigravity', config: { model: 'm', policy: 'review', trustRuntime: true }, cwd: 'C:\\work' });
    const all = [review.enforcement, review.tools, review.networkDetail, ...review.limits].join(' ');
    for (const t of ['command(*)', 'read_url(*)', 'execute_url(*)', 'mcp(*)', 'send_message', 'generate_image', 'search_web', 'browser', 'in the background anything that asks is refused', 'Review read-only', 'implementation_plan.md', '~/.gemini/antigravity-cli/brain/']) expect(all).toContain(t);
    expect(all).not.toMatch(/no shell, web or MCP tools/);
    const edit = describeAccess({ provider: 'antigravity', config: { model: 'm', policy: 'workspace', trustRuntime: true }, cwd: 'C:\\work' });
    expect(edit.limits.join(' ')).not.toContain('implementation_plan.md');
    expect(permissionOptions('antigravity', 'restricted', { provider: 'antigravity', mode: 'restricted', available: true }).network[0]!.note).toMatch(/send_message/);
  });
});
