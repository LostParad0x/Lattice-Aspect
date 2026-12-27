import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { domainAllowed, needsContract3, normalDomain, permissionOptions, permissionProblem } from '../../shared/access.js';
import { canonicalClaudeInput, claudeAutoAllowed, claudeToolAllowed, claudeTools } from '../agents/managed/claude.js';
import { CodexManagedAdapter, STANDARD_READ_PROFILE } from '../agents/managed/codex.js';
import { NetworkGrants } from '../agents/managed/network-grants.js';
import { scopeVerified } from '../orchestration/teams.js';
import { ManagedSessions } from '../agents/managed/service.js';
import type { ProcessInspector } from '../agents/managed/custody.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { ManagedConfig } from '../../shared/unified.js';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { submitLikeARuntime, testApp, waitFor } from './helpers.js';

/**
 * Unified permissions and network (2026-10-11, the owner’s "Agent Operations" brief): one model for every managed agent,
 * where each choice is only offered when the runtime can enforce it on this PC, and network grants that are scoped,
 * audited and revocable.
 */
const cleanup: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const c of cleanup.splice(0)) await c(); });
const tmp = (name: string) => { const d = fs.mkdtempSync(path.join(os.tmpdir(), `aos-perm-${name}-`)); cleanup.push(() => fs.rmSync(d, { recursive: true, force: true })); return d; };

describe('what each runtime can enforce', () => {
  it('never offers a network setting the runtime cannot keep, and says why', () => {
    const codexStd = permissionOptions('codex', 'standard');
    expect(codexStd.network.filter(c => c.available).map(c => c.value)).toEqual(['on']);
    expect(codexStd.network.find(c => c.value === 'off')!.reason).toMatch(/Codex can't be kept offline on this PC/);
    expect(codexStd.domains.available).toBe(false);
    const codexRestricted = permissionOptions('codex', 'restricted', { provider: 'codex', mode: 'restricted', available: true, network: { available: true } });
    expect(codexRestricted.network.every(c => c.available)).toBe(true);
    const unmeasured = permissionOptions('codex', 'restricted', { provider: 'codex', mode: 'restricted', available: true, network: { available: false, reason: 'Network self-test did not pass.' } });
    expect(unmeasured.network.find(c => c.value === 'on')).toMatchObject({ available: false, reason: 'Network self-test did not pass.' });
    const claudeStd = permissionOptions('claude', 'standard'), claudeRestricted = permissionOptions('claude', 'restricted');
    expect(claudeStd.network.find(c => c.value === 'off')).toMatchObject({ available: false });
    expect(claudeStd.approvals.find(c => c.value === 'trusted')!.available).toBe(true);
    expect(claudeRestricted.approvals.find(c => c.value === 'trusted')!.available).toBe(false);
    expect(claudeRestricted.network.every(c => c.available)).toBe(true);
    expect(claudeRestricted.domains.available).toBe(true);
  });
  it('refuses a combination it cannot enforce, but keeps running what was chosen before contract 3', () => {
    const base: ManagedConfig = { model: 'm', policy: 'workspace', trustRuntime: true };
    expect(permissionProblem('codex', { ...base })).toBeUndefined(); // legacy Standard Local: kept, its network disclosed as unconfined
    expect(permissionProblem('codex', { ...base, network: 'off' })).toMatch(/Codex can't be kept offline on this PC/);
    expect(permissionProblem('codex', { ...base, network: 'on' })).toBeUndefined();
    expect(permissionProblem('codex', { ...base, access: 'restricted', network: 'on', domains: ['example.com'] })).toMatch(/can't be limited to certain websites/);
    expect(permissionProblem('claude', { ...base, network: 'off', domains: ['example.com'] })).toMatch(/only applies when the network is On or Ask when needed/);
    // Codex never asks per command; Standard Local has Within scope and (2026-11-10) Trusted, its own full access
    expect(permissionProblem('codex', { ...base, network: 'on', approvals: 'ask' })).toMatch(/Choose Within scope, or Trusted for full access/);
    expect(permissionProblem('codex', { ...base, access: 'restricted', approvals: 'ask' })).toMatch(/Within scope is the only choice here/);
    expect(permissionProblem('codex', { ...base, network: 'on', locations: [{ path: 'C:\\x', write: false }] })).toMatch(/Read-only folders don't apply/);
    expect(permissionProblem('claude', { ...base, policy: 'review', locations: [{ path: 'C:\\x', write: true }] })).toMatch(/needs a role that writes/);
    expect(permissionProblem('claude', { ...base, role: 'review' })).toMatch(/policy must match/);
    expect(needsContract3('codex', { network: 'off' })).toBe(false);
    expect(needsContract3('claude', { access: 'standard' })).toBe(true);
  });
  it('matches destinations exactly (no lookalikes) and stores them normalized', () => {
    expect(domainAllowed('www.example.com', ['example.com'])).toBe(true);
    expect(domainAllowed('example.com', ['example.com'])).toBe(true);
    expect(domainAllowed('evil-example.com', ['example.com'])).toBe(false);
    expect(domainAllowed('a.example.com', ['example.com'])).toBe(false);
    expect(domainAllowed('a.docs.org', ['*.docs.org'])).toBe(true);
    expect(domainAllowed('docs.org', ['*.docs.org'])).toBe(false);
    expect(normalDomain('Docs.Example.com.')).toBe('docs.example.com');
    expect(normalDomain('https://example.com')).toBeUndefined();
  });
});

describe('Claude tool policy by mode, network, locations and approvals', () => {
  const spec = (cwd: string, config: Partial<ManagedConfig>, extra: Partial<RuntimeSpec> = {}): RuntimeSpec => ({ osId: 's', actionId: 'a', cwd, text: '', protectedRoots: [], config: { model: 'm', policy: 'workspace', trustRuntime: true, ...config }, ...extra });
  it('gives web tools only with network, checks every URL against the destinations, and forces web search to them', () => {
    const cwd = tmp('claude-web');
    expect(claudeToolAllowed(spec(cwd, {}), 'WebFetch', { url: 'https://example.com', prompt: 'p' })).toMatch(/Network is off/);
    const s = spec(cwd, { network: 'on', domains: ['docs.example.com'] });
    expect(claudeToolAllowed(s, 'WebFetch', { url: 'https://docs.example.com/page', prompt: 'p' })).toBeUndefined();
    expect(claudeToolAllowed(s, 'WebFetch', { url: 'https://evil.test/', prompt: 'p' })).toMatch(/outside this agent's network destinations/);
    expect(claudeToolAllowed(s, 'WebFetch', { url: 'ftp://docs.example.com/x', prompt: 'p' })).toMatch(/plain http or https/);
    expect(claudeToolAllowed(s, 'WebFetch', { url: 'https://user:pw@docs.example.com/', prompt: 'p' })).toMatch(/no credentials/);
    expect(canonicalClaudeInput(s, 'WebSearch', { query: 'vitest' })).toEqual({ query: 'vitest', allowed_domains: ['docs.example.com'] });
    expect(claudeToolAllowed(s, 'WebSearch', { query: 'x', allowed_domains: ['other.test'] })).toMatch(/limited to/);
    expect(claudeTools(spec(cwd, { network: 'ask' }), true).allowed).toEqual(expect.arrayContaining(['WebFetch', 'WebSearch']));
    expect(claudeTools(spec(cwd, {}), true).allowed).not.toContain('WebFetch');
  });
  it('Standard Local: reads anywhere outside protected locations, edits only in its folder and approved locations, shell only when it writes', () => {
    const cwd = tmp('claude-std'), outside = tmp('claude-out'), loc = tmp('claude-loc'), secret = tmp('claude-protected');
    fs.writeFileSync(path.join(outside, 'notes.txt'), 'x'); fs.writeFileSync(path.join(secret, 'data.json'), '{}');
    const s = spec(cwd, { access: 'standard', network: 'on', locations: [{ path: loc, write: true }] }, { protectedRoots: [secret] });
    expect(claudeToolAllowed(s, 'Read', { file_path: path.join(outside, 'notes.txt') })).toBeUndefined();
    expect(claudeToolAllowed(s, 'Read', { file_path: path.join(secret, 'data.json') })).toMatch(/protected/);
    expect(claudeToolAllowed(s, 'Edit', { file_path: path.join(outside, 'notes.txt'), old_string: 'x', new_string: 'y' })).toMatch(/outside the selected work location/);
    expect(claudeToolAllowed(s, 'Write', { file_path: path.join(loc, 'new.txt'), content: 'ok' })).toBeUndefined();
    expect(claudeToolAllowed(s, 'Bash', { command: 'npm test' })).toBeUndefined();
    // a background shell runs where the shell does (2026-11-20; refused by Agentic OS's own rule until then), in the turn's job
    expect(claudeToolAllowed(s, 'Bash', { command: 'npm run dev', run_in_background: true })).toBeUndefined();
    expect(claudeToolAllowed(spec(cwd, { access: 'standard', policy: 'review', network: 'on' }), 'Bash', { command: 'ls' })).toMatch(/whose role writes/);
    expect(claudeToolAllowed(spec(cwd, { network: 'on' }), 'PowerShell', { command: 'ls' })).toMatch(/Standard Local/);
    expect(claudeTools(s, true).allowed).toEqual(expect.arrayContaining(['Glob', 'Grep', 'Bash', 'PowerShell', 'Edit', 'Write']));
  });
  it('Standard Local with the owner\'s whole-vault grant (2026-11-10): its read tools open the notes, never .obsidian or .trash, and nothing writes there', () => {
    const cwd = tmp('claude-vr'), vault = tmp('claude-vault'), data = tmp('claude-data');
    for (const d of ['03 - Projects', '.obsidian', '.trash']) fs.mkdirSync(path.join(vault, d));
    fs.writeFileSync(path.join(vault, '03 - Projects', 'Lattice Aspect.md'), '# note'); fs.writeFileSync(path.join(vault, '.obsidian', 'plugins.json'), '{}'); fs.writeFileSync(path.join(vault, '.trash', 'old.md'), 'x');
    const note = path.join(vault, '03 - Projects', 'Lattice Aspect.md');
    const config = { access: 'standard' as const, network: 'on' as const };
    const granted = spec(cwd, config, { protectedRoots: [data, vault], vaultRead: { path: vault } });
    expect(claudeToolAllowed(granted, 'Read', { file_path: note })).toBeUndefined();
    expect(canonicalClaudeInput(granted, 'Read', { file_path: note }).file_path).toBe(fs.realpathSync.native(note));
    expect(claudeToolAllowed(granted, 'Grep', { path: note, pattern: 'note' })).toBeUndefined();
    // never its settings, its bin, its git history or a credential-like file, and no tool walks a folder there (review of
    // 2026-11-10: a Glob or a Grep of a folder would list or search them), or a write
    for (const d of ['.git', 'sub']) fs.mkdirSync(path.join(vault, d));
    fs.writeFileSync(path.join(vault, '.git', 'config'), 'x'); fs.writeFileSync(path.join(vault, 'sub', 'token.json'), '{}'); fs.writeFileSync(path.join(vault, 'sub', 'b.md'), '# b');
    for (const [pattern, at] of [['**/*.md', vault], ['.obsidian/**', vault], ['.trash/**', vault], ['**/*', vault], ['**/*', path.join(vault, 'sub')], ['*.md', path.join(vault, '03 - Projects')]] as const) {
      expect(claudeToolAllowed(granted, 'Glob', { pattern, path: at })).toMatch(/unsupported or protected/);
    }
    expect(claudeToolAllowed(granted, 'Read', { file_path: path.join(vault, '.obsidian', 'plugins.json') })).toMatch(/protected/);
    expect(claudeToolAllowed(granted, 'Read', { file_path: path.join(vault, '.trash', 'old.md') })).toMatch(/protected/);
    expect(claudeToolAllowed(granted, 'Read', { file_path: path.join(vault, '.git', 'config') })).toMatch(/protected/);
    expect(claudeToolAllowed(granted, 'Read', { file_path: path.join(vault, 'sub', 'token.json') })).toMatch(/protected/);
    expect(claudeToolAllowed(granted, 'Read', { file_path: path.join(vault, 'sub') })).toMatch(/protected/);
    expect(claudeToolAllowed(granted, 'Read', { file_path: path.join(vault, 'sub', 'b.md') })).toBeUndefined();
    expect(claudeToolAllowed(granted, 'Grep', { path: vault, pattern: 'x' })).toMatch(/protected/);
    expect(claudeToolAllowed(granted, 'Grep', { path: path.join(vault, 'sub'), pattern: 'x' })).toMatch(/protected/);
    // its own folder is listed as before
    expect(claudeToolAllowed(granted, 'Glob', { pattern: '**/*.md', path: cwd })).toBeUndefined();
    expect(claudeToolAllowed(granted, 'Edit', { file_path: note, old_string: '#', new_string: '##' })).toMatch(/outside the selected work location/);
    expect(claudeToolAllowed(granted, 'Write', { file_path: path.join(vault, 'new.md'), content: 'x' })).toMatch(/outside the selected work location/);
    // the other protected folders stay closed; without the grant, so does the vault (as before); Project Restricted too
    expect(claudeToolAllowed(granted, 'Read', { file_path: path.join(data, 'x.json') })).toMatch(/protected/);
    expect(claudeToolAllowed(spec(cwd, config, { protectedRoots: [data, vault] }), 'Read', { file_path: note })).toMatch(/protected/);
    expect(claudeToolAllowed(spec(cwd, { network: 'on' }, { protectedRoots: [data, vault], vaultRead: { path: vault } }), 'Read', { file_path: note })).toMatch(/outside the selected work location/);
  });
  it('Project Restricted: approved locations are checked like its folder; a read-only location takes no edits', () => {
    const cwd = tmp('claude-r'), ro = tmp('claude-ro');
    fs.writeFileSync(path.join(ro, 'spec.md'), '# spec');
    const s = spec(cwd, { locations: [{ path: ro, write: false }] });
    expect(claudeToolAllowed(s, 'Read', { file_path: path.join(ro, 'spec.md') })).toBeUndefined();
    expect(claudeToolAllowed(s, 'Edit', { file_path: path.join(ro, 'spec.md'), old_string: '#', new_string: '##' })).toMatch(/outside the selected work location/);
    expect(claudeToolAllowed(spec(cwd, {}), 'Read', { file_path: path.join(ro, 'spec.md') })).toMatch(/outside the selected work location/);
  });
  it('asks or runs by the approvals setting, and lets a standing network grant cover a request', () => {
    const cwd = tmp('claude-appr');
    expect(claudeAutoAllowed(spec(cwd, {}), 'Edit', {})).toBe(false); // before 2026-10-11: every edit asked
    expect(claudeAutoAllowed(spec(cwd, { approvals: 'scoped' }), 'Edit', {})).toBe(true);
    expect(claudeAutoAllowed(spec(cwd, { access: 'standard', approvals: 'scoped', network: 'on' }), 'Bash', {})).toBe(false);
    expect(claudeAutoAllowed(spec(cwd, { access: 'standard', approvals: 'trusted', network: 'on' }), 'Bash', {})).toBe(true);
    expect(claudeAutoAllowed(spec(cwd, { access: 'standard', approvals: 'trusted', network: 'ask' }), 'Bash', {})).toBe(false);
    const covered = { granted: false, scopes: ['action' as const, 'agent' as const], grant: () => undefined, covered: ({ host }: { host?: string }) => host === 'docs.example.com' };
    expect(claudeAutoAllowed(spec(cwd, { network: 'ask' }, { network: covered }), 'WebFetch', { url: 'https://docs.example.com/a' })).toBe(true);
    expect(claudeAutoAllowed(spec(cwd, { network: 'ask' }, { network: covered }), 'WebFetch', { url: 'https://other.test/a' })).toBe(false);
    expect(claudeAutoAllowed(spec(cwd, { network: 'on' }), 'WebSearch', { query: 'x' })).toBe(true);
  });
});

describe('network grants', () => {
  it('cover exactly their scope, are audited, end with their run, and stop when revoked', () => {
    const dir = tmp('grants'), g = new NetworkGrants(dir);
    const task = g.grant({ sessionId: 's1', provider: 'codex', scope: 'task', taskId: 't00000001' })!;
    expect(g.covering('s1', { taskId: 't00000001' })?.id).toBe(task.id);
    expect(g.covering('s1', { taskId: 't00000002' })).toBeUndefined();
    expect(g.covering('s2', { taskId: 't00000001' })).toBeUndefined();
    const run = g.grant({ sessionId: 's1', provider: 'codex', scope: 'run', runId: 'r00000001' })!;
    expect(g.covering('s1', { runId: 'r00000001' })?.id).toBe(run.id);
    g.endRun('r00000001');
    expect(g.covering('s1', { runId: 'r00000001' })).toBeUndefined();
    g.revoke(task.id);
    expect(g.covering('s1', { taskId: 't00000001' })).toBeUndefined();
    const agent = g.grant({ sessionId: 's1', provider: 'codex', scope: 'agent' })!;
    g.used(agent, 'a turn');
    const again = new NetworkGrants(dir); // durable
    expect(again.covering('s1', {})).toMatchObject({ id: agent.id, uses: 1 });
    expect(again.forSession('s1').audit.map(a => a.kind)).toEqual(['granted', 'granted', 'revoked', 'revoked', 'granted', 'used']);
    expect(() => g.grant({ sessionId: 's1', provider: 'codex', scope: 'task' })).toThrow(/needs the task/);
  });
  it('OR-1 consumes Allow once exactly once in the correct task and run, including across restart', () => {
    const dir = tmp('once'), grants = new NetworkGrants(dir);
    const scope = { teamId: 'team', taskId: 't00000001', runId: 'r00000001' };
    const request = grants.request({ sessionId: 's', provider: 'codex', reason: 'Check current docs', via: 'tool', ...scope });
    grants.decide(request.id, { allow: true, scope: 'action' });
    const fresh = new NetworkGrants(dir);
    expect(fresh.covering('s', scope)).toBeUndefined();
    expect(fresh.takeOnce('other', 'codex', scope)).toBeUndefined();
    expect(fresh.takeOnce('s', 'claude', scope)).toBeUndefined();
    expect(fresh.takeOnce('s', 'codex', { ...scope, taskId: 't00000002' })).toBeUndefined();
    expect(fresh.takeOnce('s', 'codex', { ...scope, runId: 'r00000002' })).toBeUndefined();
    expect(fresh.takeOnce('s', 'codex', scope)).toBe(request.id);
    expect(fresh.takeOnce('s', 'codex', scope)).toBeUndefined();
    expect(new NetworkGrants(dir).takeOnce('s', 'codex', scope)).toBeUndefined();
    const next = fresh.request({ sessionId: 's', provider: 'codex', reason: 'Check current docs', via: 'tool', ...scope });
    fresh.decide(next.id, { allow: true, scope: 'action' });
    fresh.endRun(scope.runId);
    expect(new NetworkGrants(dir).takeOnce('s', 'codex', scope)).toBeUndefined();
  });
  it('turns a request into a grant only when the user decides it, and reuses a pending request', () => {
    const g = new NetworkGrants(tmp('requests'));
    const r = g.request({ sessionId: 's1', provider: 'codex', reason: 'Install the test runner', host: 'registry.npmjs.org', taskId: 't00000001', via: 'tool' });
    expect(g.request({ sessionId: 's1', provider: 'codex', reason: 'again', taskId: 't00000001', via: 'tool' }).id).toBe(r.id);
    expect(g.covering('s1', { taskId: 't00000001' })).toBeUndefined();
    const out = g.decide(r.id, { allow: true, scope: 'task' });
    expect(out.request).toMatchObject({ state: 'granted', scope: 'task' });
    expect(g.covering('s1', { taskId: 't00000001' })?.id).toBe(out.grant!.id);
    expect(() => g.decide(r.id, { allow: false })).toThrow(/already granted/);
  });
});

describe('managed turns carry their network and the request tool', () => {
  class Capture implements RuntimeAdapter {
    id = 'capture'; specs: RuntimeSpec[] = [];
    async access() { return [{ provider: 'codex' as const, mode: 'standard' as const, available: true }, { provider: 'codex' as const, mode: 'restricted' as const, available: true, network: { available: true } }]; }
    start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
      this.specs.push(spec);
      let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
      const done = new Promise<Awaited<RuntimeHandle['done']>>(r => { finish = r; }), exited = new Promise<void>(r => { exit = r; });
      sink.process?.({ pid: 700401, createdAt: '133700000000000401', executable: 'C:\\synthetic\\runtime.exe' });
      // as every real adapter does: submitted after beforeSubmit (the checks that guard input are joined there); what
      // follows waits for that submission
      const submitted = submitLikeARuntime(sink, (error) => { finish({ state: 'failed', error }); exit(); }, () => { sink.identified?.(spec.nativeId ?? `native-${spec.osId}`); sink.acknowledged(`turn-${spec.actionId}`); });
      setTimeout(() => void submitted.then((ok) => { if (!ok) return; sink.event({ kind: 'text', text: 'ok', nativeTurnId: `turn-${spec.actionId}` }); finish({ state: 'finished' }); exit(); }), 5);
      return { generation: spec.generation!, done, exited, cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); exit(); }, interrupt: async () => 'fixture' };
    }
  }
  it('a standing grant turns an "ask" agent\'s turn network on (recorded), and the request tool creates a request', async () => {
    const h = testApp(); void h.ctx.rooms.stop();
    const capture = new Capture(), grants = new NetworkGrants(path.join(h.root, 'grants'));
    const { hostTools, networkRequestTool } = await import('../agents/managed/host-tools.js');
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude: capture, codex: capture }, grants, hostTools: (s, a) => hostTools([networkRequestTool(grants, s, a.scope ?? {})]), checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
    cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
    await managed.accessModes('codex').catch(() => undefined);
    const s = managed.create({ provider: 'codex', idempotencyKey: randomUUID(), config: { model: 'm', policy: 'review', access: 'restricted', network: 'ask', trustRuntime: true } });
    expect(s.config).toMatchObject({ network: 'ask', accessContract: 3 });
    await managed.send(s.id, { idempotencyKey: randomUUID(), text: 'first' });
    await waitFor(() => capture.specs.length === 1 && managed.get(s.id).execution === 'finished', 15_000);
    expect(capture.specs[0]!.network).toMatchObject({ granted: false, scopes: ['action', 'agent'] });
    const answer = await capture.specs[0]!.hostTools!.call('request_network_access', { reason: 'Read the npm registry for vitest', host: 'registry.npmjs.org' }, { callId: 'c1' });
    expect(answer).toMatchObject({ success: true, text: expect.stringContaining('waiting for the user') });
    expect(grants.pending()).toHaveLength(1);
    expect(() => managed.grantNetwork(s.id, { scope: 'task' })).toThrow(/needs the task/);
    managed.grantNetwork(s.id, { scope: 'agent' });
    await managed.send(s.id, { idempotencyKey: randomUUID(), text: 'second' });
    await waitFor(() => capture.specs.length === 2, 15_000);
    expect(capture.specs[1]!.network).toMatchObject({ granted: true });
    const action = h.ctx.orchestration.store.state.managed.actions.filter(a => a.sessionId === s.id).at(-1)!;
    expect(action.networkGrant).toBe(capture.specs[1]!.network!.grantId);
    // Revoked: the next turn starts offline again.
    const g = managed.network(s.id).grants[0]!; grants.revoke(g.id);
    await waitFor(() => managed.get(s.id).execution === 'finished', 15_000);
    await managed.send(s.id, { idempotencyKey: randomUUID(), text: 'third' });
    await waitFor(() => capture.specs.length === 3, 15_000);
    expect(capture.specs[2]!.network).toMatchObject({ granted: false });
  }, 60_000);
  it('approved additional locations must be real folders outside protected locations', () => {
    const h = testApp(); void h.ctx.rooms.stop();
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude: new Capture(), codex: new Capture() }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
    cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
    const ok = tmp('location');
    const s = managed.create({ provider: 'claude', idempotencyKey: randomUUID(), config: { model: 'm', policy: 'workspace', locations: [{ path: ok, write: true }], trustRuntime: true } });
    expect(s.config.locations).toEqual([{ path: fs.realpathSync.native(ok), write: true }]);
    expect(() => managed.create({ provider: 'claude', idempotencyKey: randomUUID(), config: { model: 'm', policy: 'workspace', locations: [{ path: h.config.dataDir, write: true }], trustRuntime: true } })).toThrow(/protected|overlaps/);
    expect(() => managed.create({ provider: 'claude', idempotencyKey: randomUUID(), config: { model: 'm', policy: 'workspace', locations: [{ path: path.join(ok, 'missing'), write: true }], trustRuntime: true } })).toThrow();
    expect(() => managed.create({ provider: 'claude', idempotencyKey: randomUUID(), config: { model: 'm', policy: 'workspace', locations: [{ path: path.parse(ok).root, write: false }], trustRuntime: true } })).toThrow();
  });
});

describe('Codex network through the pinned protocol (fixture runtime)', () => {
  const run = async (config: ManagedConfig, network?: RuntimeSpec['network']) => {
    const root = tmp('codex-net'), home = path.join(root, 'home'); fs.mkdirSync(home);
    const binary = { path: process.execPath, prefixArgs: [runtimeFixture(root, 'codex')], needsShell: false };
    const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), AOS_FIXTURE_ROOT: root };
    const adapter = new CodexManagedAdapter(binary, env, { account: 'chatgpt', modelProvider: 'openai' });
    let effective: Record<string, unknown> | undefined;
    const sink: RuntimeSink = {
      binding: (_id, policy) => { effective = policy.runtime; }, acknowledged: () => undefined, event: () => undefined, resolved: () => undefined,
      request: (r) => { void r.respond(r.kind === 'input' ? { decision: 'answer', answers: { q: ['one'] } } : { decision: r.decisions.includes('allow-turn') ? 'allow-turn' : 'deny' }); },
    };
    const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: root, text: 'fixture', config, ...(network ? { network } : {}) }, sink);
    const result = await handle.done; await handle.close();
    const calls = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map(l => JSON.parse(l));
    return { result, effective, start: calls.find(m => m.method === 'thread/start')?.params };
  };
  it('turns network on only as configured or granted, confirms it from the runtime, and uses the read profile for reviewers', async () => {
    const off = await run({ model: 'fixture-model', policy: 'workspace', trustRuntime: true });
    expect(off.result.error).toBeUndefined(); expect(off.result.state).toBe("finished");
    expect(off.start.config.sandbox_workspace_write.network_access).toBe(false); expect(off.start.config.web_search).toBe('disabled');
    expect(off.effective).toMatchObject({ network: 'off' });
    const on = await run({ model: 'fixture-model', policy: 'workspace', network: 'on', trustRuntime: true });
    expect(on.result.state).toBe('finished');
    expect(on.start.config.sandbox_workspace_write.network_access).toBe(true); expect(on.start.config.web_search).toBe('live');
    expect(on.effective).toMatchObject({ network: 'on', webSearch: 'live' });
    const granted = await run({ model: 'fixture-model', policy: 'workspace', access: 'standard', network: 'ask', trustRuntime: true }, { granted: true, grantId: 'ng0000000001', scopes: ['action'], covered: () => true, grant: () => undefined });
    expect(granted.start.config.sandbox_workspace_write.network_access).toBe(true);
    expect(granted.effective).toMatchObject({ network: 'on', networkGrant: 'ng0000000001' });
    const reviewer = await run({ model: 'fixture-model', policy: 'review', network: 'on', trustRuntime: true });
    expect(reviewer.result.state).toBe('finished');
    expect(reviewer.start.permissions).toBe(STANDARD_READ_PROFILE); expect(reviewer.start.sandbox).toBeUndefined();
    expect(reviewer.start.config.permissions[STANDARD_READ_PROFILE]).toEqual({ filesystem: { ':root': 'read' }, network: { enabled: true } });
    expect(reviewer.effective).toMatchObject({ network: 'on', permissionProfile: STANDARD_READ_PROFILE });
  }, 60000);
});

describe('the runtime confirmation on a teammate (2026-10-11)', () => {
  const at = '2026-10-11T12:00:00.000Z';
  it('says what the runtime reported: Codex network on or off, Claude tools, path checks and web access', () => {
    const codexOn = scopeVerified({ provider: 'codex', config: { model: 'm', policy: 'review', access: 'restricted', network: 'on', trustRuntime: true }, effective: { requested: 'review', runtime: { access: 'restricted', network: 'on', runtimeWorkspaceRoots: ['C:\\w'] }, enforcement: [], limitations: [], observedAt: at, verified: 'documented', version: 'v' } } as never);
    expect(codexOn?.detail).toBe('Codex container confirmed: project-only profile for C:\\w, reads there only, network on (any destination)');
    const codexStd = scopeVerified({ provider: 'codex', config: { model: 'm', policy: 'workspace', trustRuntime: true }, effective: { requested: 'workspace', runtime: { access: 'standard', network: 'off', sandbox: { type: 'workspaceWrite', writableRoots: [], networkAccess: false } }, enforcement: [], limitations: [], observedAt: at, verified: 'documented', version: 'v' } } as never);
    expect(codexStd?.detail).toBe('Codex sandbox confirmed: workspace write, network off as requested (not enforced for every program on Windows)');
    const claudeAsk = scopeVerified({ provider: 'claude', config: { model: 'm', policy: 'review', network: 'ask', trustRuntime: true }, effective: { requested: 'review', runtime: { access: 'restricted', network: 'ask', tools: ['AskUserQuestion', 'Read', 'WebFetch', 'WebSearch'] }, enforcement: [], limitations: [], observedAt: at, verified: 'documented', version: 'v' } } as never);
    expect(claudeAsk?.detail).toBe('Claude confirmed its tools: Read, WebFetch, WebSearch. Every path is checked against its folder. Web requests wait for your approval or a grant.');
    const claudeStd = scopeVerified({ provider: 'claude', config: { model: 'm', policy: 'workspace', access: 'standard', network: 'on', trustRuntime: true }, effective: { requested: 'workspace', runtime: { access: 'standard', network: 'on', tools: ['Bash', 'Edit', 'Read', 'WebFetch', 'mcp__agentic_os__team_status'] }, enforcement: [], limitations: [], observedAt: at, verified: 'documented', version: 'v' } } as never);
    expect(claudeStd?.detail).toBe('Claude confirmed its tools: Bash, Edit, Read, WebFetch, and the app\'s tools. Edits are checked against its folder. Reads and shell commands aren\'t limited. Web requests run without asking.');
    // a setting changed since the last turn is flagged until the next turn confirms it
    const changed = scopeVerified({ provider: 'claude', config: { model: 'm', policy: 'review', network: 'on', trustRuntime: true }, effective: { requested: 'review', runtime: { access: 'restricted', network: 'ask', tools: ['Read'] }, enforcement: [], limitations: [], observedAt: at, verified: 'documented', version: 'v' } } as never);
    expect(changed?.detail).toMatch(/confirmed for its earlier settings/);
  });
});

