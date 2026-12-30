import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it } from 'vitest';
import { ManagedSessions, vaultWriteLine } from '../agents/managed/service.js';
import { CODEX_FULL_ACCESS, CodexManagedAdapter, backendInstructions, codexTrusted, effortNotes } from '../agents/managed/codex.js';
import { claudeRunsOpen } from '../agents/managed/claude.js';
import { trustedLaunchArgs } from '../agents/managed/codex-profile.js';
import { runLocalTool } from '../agents/managed/local-tools.js';
import { reportedChange } from '../vault/direct-writes.js';
import { scopeVerified, trustedWords } from '../orchestration/teams.js';
import type { RuntimeAdapter, RuntimeControl, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { ACCESS_CONTRACT, ROLE_POLICY, WORK_ROLES, accessCompatibility, accessContractFor, describeAccess, effectiveApprovals, fitApprovals, permissionOptions, permissionProblem, startingPermissions, widens, type AccessMode, type WorkRole } from '../../shared/access.js';
import { RUNTIME_NAME } from '../../shared/identity.js';
import { LOCAL_RUNTIMES, hermesDescribe, type LocalRuntime } from '../../shared/local-runtimes.js';
import { crewDescribe } from '../../shared/crew-runtimes.js';
import { effortChoice } from '../../shared/unified.js';
import { appToolsAsk, appToolsChannel } from '../../shared/runtime-contract.js';
import { WHOLE_VAULT_FOR_AGENTS } from '../../shared/trust.js';
import type { Backend, ManagedConfig } from '../../shared/unified.js';
import { runtimeFixture } from './managed-runtime-fixture.js';
import { startStandIn, STANDIN_MODEL, type StandIn } from './local-standin.js';
import { testApp, tmpDir, waitFor } from './helpers.js';
import { expectHermesPrompt } from './hermes-prompt.js';
import { isTestProviderV3Enabled } from '../native-hosts/flags.js';

// Every runtime has a Trusted level (the owner, 2026-11-10; his standing rule: every
// runtime gets each capability in the same work). Codex's is its own full access, in Standard Local; Local · Strata's asks
// nothing less than Within scope (it has no shell) and counts as Trusted for the vault's direct writes. Stand-ins only: no
// real agent CLI or model server is started, no real vault is touched, and every folder is the test's own.
const USER = { kind: 'user' as const };
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch { /* the next one still runs */ } } });
const FILES: Record<string, string> = { '00 - Start Here/Home.md': '# Home\n', '03 - Projects/Project A.md': '# Project A\n\nIntro.\n', '05 - Timeline/2026-11.md': '# November\n', 'Inbox.md': '# Inbox\n', '.obsidian/app.json': '{}' };
const NOTE = '05 - Timeline/2026-11.md', OTHER = '03 - Projects/Project A.md';

/**
 * Every runtime the app runs, Local by sub-runtime, read from the records keyed by every runtime (RUNTIME_NAME is a
 * Record<Backend, string>) and every Local sub-runtime (LOCAL_RUNTIMES): a runtime added later is walked here without
 * anyone listing it, and fails below until it offers Trusted somewhere and is in the table.
 */
type Runtime = { name: string; provider: Backend; localRuntime?: LocalRuntime };
const RUNTIMES: Runtime[] = [
  ...(Object.keys(RUNTIME_NAME) as Backend[]).filter((b) => b !== 'local' && b !== 'cursor').map((b) => ({ name: b, provider: b })),
  ...LOCAL_RUNTIMES.map((r) => ({ name: `local:${r}`, provider: 'local' as const, localRuntime: r })),
];
/** A model each runtime's own checks accept (a stand-in adapter runs it; nothing calls a provider). */
const OPENCODE_MODEL = 'lattice-local-fixture/model';
const MODEL: Record<string, string> = { claude: 'claude-fixture', codex: 'codex-fixture', antigravity: 'gemini-fixture-high', grok: 'grok-4.6', cursor: 'cursor-fixture', opencode: OPENCODE_MODEL, 'local:strata': 'strata:fixture', 'local:hermes': 'hermes:default' };
/**
 * The table (docs/TRUST-MODEL.md, "Trusted on every runtime"): the filesystem mode in which each runtime offers Trusted, and
 * the working roles it takes it for: every role the runtime has (the owner, 2026-11-10; every
 * runtime gets what the others get). Gemini, Grok, Cursor and both Local sub-runtimes have only Review and Edit at all.
 */
type Row = { access: AccessMode; roles: WorkRole[] };
const TABLE: Record<string, Row | Row[]> = {
  claude: { access: 'standard', roles: ['review', 'edit', 'test', 'coordinate'] },
  codex: { access: 'standard', roles: ['review', 'edit', 'test', 'coordinate'] },
  antigravity: { access: 'standard', roles: ['review', 'edit'] },
  grok: { access: 'standard', roles: ['review', 'edit'] },
  opencode: { access: 'standard', roles: ['review', 'edit', 'test', 'coordinate'] },
  // both its modes since 2026-11-11 (the owner: "Yes"): Standard Local adds the command tool, and with it the Test role
  'local:strata': [{ access: 'restricted', roles: ['review', 'edit'] }, { access: 'standard', roles: ['review', 'edit', 'test'] }],
  'local:hermes': { access: 'standard', roles: ['review', 'edit'] },
};
/** Every row of a runtime, and the first: the mode the rest of these tests use for it. */
const rows = (name: string): Row[] => [TABLE[name]!].flat();
const primary = (name: string): Row => rows(name)[0]!;

function app() {
  const h = testApp({ vault: true, vaultFiles: FILES }); void h.ctx.rooms.stop();
  h.config.local = { ...h.config.local, endpoints: [{ id: 'fixture', label: 'Fixture', baseUrl: 'http://127.0.0.1:8999/v1', healthPath: '/v1/models', startTimeoutSec: 5 }] };
  const vault = h.config.vaultPath!;
  const abs = (rel: string) => path.join(vault, ...rel.split('/'));
  return { ...h, vault, abs, read: (rel: string) => fs.readFileSync(abs(rel), 'utf8'), direct: () => h.ctx.memory.list().filter((p) => p.appliedBy === 'direct') };
}
function writeAsRuntime(file: string, text: string) { fs.mkdirSync(path.dirname(file), { recursive: true }); fs.writeFileSync(file, text); const t = Date.now() / 1000 + 30; fs.utimesSync(file, t, t); }

/**
 * The managed service with a stand-in adapter for every runtime. When the turn hands the vault for writing, the stand-in
 * changes a note as that runtime's own tools would and reports it the way its real adapter does: Codex a fileChange item
 * (codex.ts: a 'change' event whose detail is the item), Strata through the vault's one write it was handed (local.ts:
 * write_file and edit_file reach a note through spec.vaultWrite.writer); the others as direct-writes-runtimes.test.ts does.
 * While a Codex turn runs, something else changes another note, which nothing it reported names.
 */
function service(h: ReturnType<typeof app>) {
  const specs: RuntimeSpec[] = [];
  const stand = (provider: Backend): RuntimeAdapter => ({ id: `stand-in-${provider}`, start(s: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    specs.push(s);
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
    // as every real adapter does, nothing is submitted (and so nothing written) before beforeSubmit, which since 2026-11-12
    // (send speed) joins the checks begun beside the runtime's start, the copy of the notes among them
    void (async () => {
      sink.process?.({ pid: 700641, createdAt: '133700000000000641', executable: 'C:\\synthetic\\runtime.exe' });
      try { await sink.beforeSubmit?.(); } catch (error) { finish({ state: 'failed', error: (error as Error).message }); return; }
      sink.stage?.('submission-begun'); sink.identified?.(s.nativeId ?? `native-${s.osId}`); sink.acknowledged(`turn-${s.actionId}`);
      if (s.vaultWrite && provider === 'codex') {
        const own = path.join(s.vaultWrite.path, ...NOTE.split('/'));
        writeAsRuntime(own, `# November\n\n- written by ${s.config.model}\n`);
        for (const phase of ['started', 'completed']) sink.event({ kind: 'change', text: 'fileChange', sourceId: `patch-1:item/${phase}`, itemId: 'patch-1', nativeTurnId: 'turn', detail: { id: 'patch-1', type: 'fileChange', status: phase === 'completed' ? 'completed' : 'inProgress', changes: [{ path: own, kind: { type: 'update', move_path: null }, diff: '' }], phase, error: false } });
        writeAsRuntime(path.join(s.vaultWrite.path, ...OTHER.split('/')), `# Project A\n\nChanged by something else during ${s.config.model}'s turn.\n`);
      } else if (s.vaultWrite?.writer && provider === 'local') {
        const out = runLocalTool({ root: s.cwd, write: true, protectedRoots: s.protectedRoots, vault: s.vaultWrite.writer }, 'write_file', { path: path.join(s.vaultWrite.path, ...NOTE.split('/')), content: `# November\n\n- written by ${s.config.model}\n` });
        sink.event({ kind: 'change', text: 'write_file', sourceId: 'call-1:completed', itemId: 'call-1', nativeTurnId: 'turn', detail: { phase: 'completed', tool: 'write_file', ok: out.ok, output: out.text } });
        // Strata in Standard Local (2026-11-11): one of its commands changes another note directly, as a command can
        if (s.config.access === 'standard' && s.text.includes('with a command')) writeAsRuntime(path.join(s.vaultWrite.path, ...OTHER.split('/')), `# Project A\n\nChanged by a command during ${s.config.model}'s turn.\n`);
      }
      setTimeout(() => finish({ state: 'finished' }), 5);
    })();
    return { generation: s.generation!, done, exited: done.then(() => undefined), cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); }, interrupt: async () => 'fixture' };
  } });
  const adapters = Object.fromEntries((Object.keys(RUNTIME_NAME) as Backend[]).map((b) => [b, stand(b)]));
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters, trust: h.ctx.trust, directWrites: h.ctx.directWrites, checkWriter: async () => undefined });
  cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
  const turn = async (id: string, text: string) => { const n = specs.length; await managed.send(id, { idempotencyKey: randomUUID(), text }); await waitFor(() => (specs.length === n + 1 && managed.get(id).execution === 'finished') || undefined, 10_000); return specs[n]!; };
  const make = (r: Runtime, config: Partial<ManagedConfig>) => managed.create({ provider: r.provider, title: `${r.name} builder`, idempotencyKey: randomUUID(), config: { model: MODEL[r.name]!, policy: 'workspace', trustRuntime: true, ...(r.provider === 'opencode' ? { localEndpoint: 'fixture' } : {}), ...(r.localRuntime === 'hermes' ? { localRuntime: 'hermes' as const } : {}), ...config } as ManagedConfig });
  return { managed, specs, turn, make };
}
/** A network setting the runtime offers in this mode (On where it can, else the first it offers). */
const networkFor = (r: Runtime, access: AccessMode) => { const o = permissionOptions(r.provider, access, undefined, r.localRuntime).network; return (o.find((c) => c.available && c.value === 'on') ?? o.find((c) => c.available))?.value; };
const configFor = (r: Runtime, access: AccessMode, role: WorkRole, approvals: ManagedConfig['approvals']): Partial<ManagedConfig> => { const net = networkFor(r, access); return { access, role, policy: ROLE_POLICY[role], ...(net && net !== 'off' ? { network: net } : {}), ...(approvals ? { approvals } : {}) }; };

describe('the table: every runtime offers Trusted somewhere, and there it is covered for direct vault writes', () => {
  it('OpenCode is Private Standard Local with Network On, and offers Ask, Within scope and Trusted for every role it has', () => {
    const h = app(), s = service(h);
    const opencode = RUNTIMES.find((r) => r.name === 'opencode')!;
    const options = permissionOptions('opencode', 'standard');
    expect(options.network.find((option) => option.value === 'on')).toMatchObject({ available: true });
    expect(options.network.filter((option) => option.value !== 'on').map((option) => option.available)).toEqual([false, false]);
    expect(options.approvals.filter((option) => ['ask', 'scoped', 'trusted'].includes(option.value)).map((option) => [option.value, option.available])).toEqual([['ask', true], ['scoped', true], ['trusted', true]]);
    for (const approvals of ['ask', 'scoped', 'trusted'] as const) for (const role of WORK_ROLES) {
      const agent = s.make(opencode, { ...configFor(opencode, 'standard', role, approvals), network: 'on' });
      expect(agent.config).toMatchObject({ model: OPENCODE_MODEL, localEndpoint: 'fixture', access: 'standard', network: 'on', approvals, role });
    }
    expect(() => s.make(opencode, { ...configFor(opencode, 'restricted', 'review', 'ask') })).toThrow(/Standard Local|Private Standard/);
  });

  it('walks every runtime: where the service accepts Trusted is the table, and with an editing role and the grant it is handed the vault for writing', async () => {
    const h = app(), s = service(h);
    // where the service itself accepts Trusted, by filesystem mode and working role (create runs every check it has)
    const found: Record<string, { access: AccessMode; roles: WorkRole[] }[]> = {};
    for (const r of RUNTIMES) {
      found[r.name] = [];
      for (const access of ['restricted', 'standard'] as const) {
        const roles = WORK_ROLES.filter((role) => { try { s.make(r, configFor(r, access, role, 'trusted')); return true; } catch { return false; } });
        if (roles.length) found[r.name]!.push({ access, roles });
      }
    }
    // a runtime with no Trusted level anywhere fails here, by name
    for (const r of RUNTIMES) expect(found[r.name], `${r.name} offers Trusted nowhere`).not.toEqual([]);
    // and in that mode Trusted is held to no role the runtime otherwise has (2026-11-10, "Why do we keep limiting Codex?!")
    for (const r of RUNTIMES) for (const { access } of rows(r.name)) {
      const any = WORK_ROLES.filter((role) => { try { s.make(r, configFor(r, access, role, undefined)); return true; } catch { return false; } });
      expect(found[r.name]!.find((w) => w.access === access)?.roles, `${r.name} (${access}): Trusted narrower than its roles`).toEqual(any);
    }
    expect(Object.fromEntries(Object.entries(found).map(([name, where]) => [name, where.length === 1 ? where[0] : where]))).toEqual(TABLE);
    // and the options every form shows agree: Trusted available in each such mode, with no reason
    for (const r of RUNTIMES) for (const { access } of rows(r.name)) expect(permissionOptions(r.provider, access, undefined, r.localRuntime).approvals.find((c) => c.value === 'trusted'), `${r.name} (${access})`).toMatchObject({ available: true, note: expect.stringMatching(/\S/) });

    // covered: Trusted, the Edit role and the owner's grant for the whole vault. Each runtime's turn is handed the vault
    // for writing and told so; before the grant, and in a role that does not write, it is not
    const agents = Object.fromEntries(RUNTIMES.map((r) => [r.name, s.make(r, configFor(r, primary(r.name).access, 'edit', 'trusted'))]));
    // 2026-11-12: Trusted in Standard Local has the whole vault before any grant; Trusted held to its project waits for one
    for (const r of RUNTIMES) expect(h.ctx.trust.writesVaultDirectly(agents[r.name]!), r.name).toBe(primary(r.name).access === 'standard');
    const grant = h.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS);
    for (const r of RUNTIMES) {
      expect(h.ctx.trust.agent(agents[r.name]!).trusted, r.name).toBe(true);
      expect(h.ctx.trust.writesVaultDirectly(agents[r.name]!), r.name).toBe(true);
      const spec = await s.turn(agents[r.name]!.id, `Update the timeline (${r.name}).`);
      expect(spec.vaultWrite, r.name).toMatchObject({ path: h.vault });
      const request = `${vaultWriteLine(h.vault, r.name === 'local:strata')}\n\nUpdate the timeline (${r.name}).`;
      if (r.name === 'local:hermes') expectHermesPrompt(spec, request);
      else expect(spec.text, r.name).toBe(request);
      // Strata writes through the vault's one write, handed to it for this turn
      if (r.name === 'local:strata') expect(typeof spec.vaultWrite?.writer?.write, r.name).toBe('function');
      for (const p of h.direct().filter((x) => x.status === 'applied')) h.ctx.memory.undo(p.id);
    }
    // the same runtimes Within scope (or Ask, where that is its only other way) with the grant: not covered
    for (const r of RUNTIMES) {
      const other = permissionOptions(r.provider, primary(r.name).access, undefined, r.localRuntime).approvals.find((c) => c.available && c.value !== 'trusted')!.value;
      const plain = s.make(r, configFor(r, primary(r.name).access, 'edit', other));
      expect(h.ctx.trust.writesVaultDirectly(plain), r.name).toBe(false);
      expect((await s.turn(plain.id, 'Read my notes.')).vaultWrite, r.name).toBeUndefined();
    }
    // the grant withdrawn: Trusted in Standard Local keeps the whole vault (2026-11-12); Trusted held to its project loses it
    h.ctx.trust.withdraw(USER, grant.id);
    for (const r of RUNTIMES) expect(h.ctx.trust.writesVaultDirectly(agents[r.name]!), r.name).toBe(primary(r.name).access === 'standard');
  }, 180_000);
});

describe('Codex and Local · Strata through the managed service: direct vault writes both ways', () => {
  const codex = RUNTIMES.find((r) => r.name === 'codex')!, strata = RUNTIMES.find((r) => r.name === 'local:strata')!;

  it('Codex Trusted with the grant: handed the vault; its own file change is credited to it, another change listed with no author, both undone', async () => {
    const h = app(), s = service(h);
    const trusted = s.make(codex, { access: 'standard', approvals: 'trusted', network: 'on' });
    const scoped = s.make(codex, { access: 'standard', network: 'on' });
    // below Trusted is not handed the vault before the grant (a Trusted Codex is, with or without one, since 2026-11-12)
    expect((await s.turn(scoped.id, 'Before the grant.')).vaultWrite).toBeUndefined();
    h.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS);
    const spec = await s.turn(trusted.id, 'Update the timeline.');
    expect(spec.vaultWrite).toMatchObject({ path: h.vault });
    expect(spec.text).toBe(`${vaultWriteLine(h.vault)}\n\nUpdate the timeline.`);
    const during = (rel: string) => h.direct().find((p) => p.targetNotePath === rel && p.status === 'applied' && p.direct?.during.some((t) => t.actionId === spec.actionId));
    const own = await waitFor(() => during(NOTE), 10_000), other = await waitFor(() => during(OTHER), 10_000);
    expect(own).toMatchObject({ status: 'applied', appliedBy: 'direct', by: { id: trusted.id, runtime: 'codex', actionId: spec.actionId } });
    expect(own.reason).toMatch(/^Changed directly by .* · codex builder\.$/);
    expect(other.reason).toMatch(/^Changed while .* · codex builder ran: Lattice Aspect cannot tell who changed it\.$/);
    expect(other.by).toBeUndefined();
    // the trust record holds the turn's own write, by path
    expect(h.ctx.trust.audit.read({ limit: 50 }).records.some((r) => r.action === 'write' && r.outcome === 'allowed' && (r.matched?.paths ?? []).includes(NOTE))).toBe(true);
    h.ctx.memory.undo(own.id); h.ctx.memory.undo(other.id);
    expect(h.read(NOTE)).toBe(FILES[NOTE]);
    expect(h.read(OTHER)).toBe(FILES[OTHER]);
    // Within scope with the grant: reads, proposes, and is not handed the vault for writing; nothing is listed for it
    const plain = await s.turn(scoped.id, 'Read my notes.');
    expect(plain.vaultWrite).toBeUndefined();
    expect(h.direct().filter((p) => p.direct?.during.some((t) => t.actionId === plain.actionId))).toEqual([]);
    // Trusted turned off by the owner closes it at the next turn
    const t = s.managed.get(trusted.id);
    s.managed.configure(t.id, t.configVersion, { ...t.config, approvals: 'scoped' });
    expect((await s.turn(t.id, 'After Trusted went off.')).vaultWrite).toBeUndefined();
  }, 60_000);

  it('Strata Trusted with the grant: handed the vault\'s one write, its note listed at once as its change; not without the grant or Trusted', async () => {
    const h = app(), s = service(h);
    const trusted = s.make(strata, { access: 'restricted', approvals: 'trusted' });
    const scoped = s.make(strata, { access: 'restricted', approvals: 'scoped' });
    expect((await s.turn(trusted.id, 'Before the grant.')).vaultWrite).toBeUndefined();
    expect(h.read(NOTE)).toBe(FILES[NOTE]);
    h.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS);
    const spec = await s.turn(trusted.id, 'Update the timeline.');
    expect(spec.vaultWrite?.path).toBe(h.vault);
    expect(spec.text).toBe(`${vaultWriteLine(h.vault, true)}\n\nUpdate the timeline.`);
    expect(h.read(NOTE)).toBe('# November\n\n- written by strata:fixture\n');
    const listed = h.direct().filter((p) => p.targetNotePath === NOTE);
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ status: 'applied', by: { id: trusted.id, runtime: 'local', actionId: spec.actionId } });
    expect(typeof listed[0]!.versionId).toBe('string');
    h.ctx.memory.undo(listed[0]!.id);
    expect(h.read(NOTE)).toBe(FILES[NOTE]);
    // Within scope with the grant: no writer, so a vault path stays outside what its tools may write
    const plain = await s.turn(scoped.id, 'Update the timeline.');
    expect(plain.vaultWrite).toBeUndefined();
    expect(runLocalTool({ root: plain.cwd, write: true, protectedRoots: plain.protectedRoots }, 'write_file', { path: h.abs(NOTE), content: 'no' })).toMatchObject({ ok: false });
    expect(h.read(NOTE)).toBe(FILES[NOTE]);
  }, 60_000);

  it('Strata in Standard Local, Trusted with the grant (2026-11-11): its own write listed at once as its own, and what a command changed in the notes listed after the turn, claiming no author', async () => {
    const h = app(), s = service(h);
    const trusted = s.make(strata, { access: 'standard', network: 'on', approvals: 'trusted' });
    h.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS);
    const spec = await s.turn(trusted.id, 'Update the timeline, and the project with a command.');
    expect(typeof spec.vaultWrite?.writer?.write).toBe('function');
    const own = await waitFor(() => h.direct().find((p) => p.targetNotePath === NOTE && p.status === 'applied'), 10_000);
    expect(own).toMatchObject({ by: { id: trusted.id, runtime: 'local', actionId: spec.actionId } });
    const other = await waitFor(() => h.direct().find((p) => p.targetNotePath === OTHER && p.status === 'applied' && p.direct?.during.some((t) => t.actionId === spec.actionId)), 10_000);
    expect(other.reason).toMatch(/Lattice Aspect cannot tell who changed it\.$/);
    expect(other.by).toBeUndefined();
    // the note its own tool wrote is not listed a second time
    expect(h.direct().filter((p) => p.targetNotePath === NOTE)).toHaveLength(1);
    h.ctx.memory.undo(own.id); h.ctx.memory.undo(other.id);
    expect(h.read(OTHER)).toBe(FILES[OTHER]);
  }, 60_000);

  it('Trusted in every role (Robin: "Why do we keep limiting Codex?!"); only Project Restricted Codex refuses it, saying why; in Standard Local a Trusted reviewer writes notes as an editor does (2026-11-12)', async () => {
    const h = app(), s = service(h);
    const review = s.make(codex, { access: 'standard', network: 'on', approvals: 'trusted', policy: 'review', role: 'review' });
    const coordinate = s.make(codex, { access: 'standard', network: 'on', approvals: 'trusted', policy: 'review', role: 'coordinate' });
    expect(() => s.make(codex, { access: 'restricted', approvals: 'trusted' })).toThrow(/which defeats the point of Project Restricted\. Choose Standard Local for Trusted/);
    const strataReview = s.make(strata, { access: 'restricted', approvals: 'trusted', policy: 'review', role: 'review' });
    // the card says, truthfully, that a Trusted Review or Coordinate Codex has every tool, its notes included (the owner,
    // 2026-11-12: every tool in every role)
    for (const agent of [review, coordinate]) {
      const card = describeAccess({ provider: 'codex', config: agent.config, cwd: agent.cwd });
      expect(card).toMatchObject({ writesAnywhere: true, approvals: 'trusted', writes: [agent.cwd], allTools: true });
      expect(card.limits.join(' ')).toMatch(/doesn't write, but Trusted gives it every tool in any role, so it writes like the Edit role\. The role says what it's asked to do, not what it can do\./);
      expect(card.limits.join(' ')).toMatch(/Your notes: while you let your agents change your notes, Codex is told so/);
    }
    // with the grant, the two Trusted Codex reviewers are handed the vault for writing as a Trusted editor is; a Strata
    // reviewer in Project Restricted is not (Project Restricted stays what it is: it has no write tool there)
    h.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS);
    for (const agent of [review, coordinate]) {
      expect(h.ctx.trust.agent(agent).trusted).toBe(true);
      expect(h.ctx.trust.writesVaultDirectly(agent)).toBe(true);
      expect((await s.turn(agent.id, 'Review my notes.')).vaultWrite).toMatchObject({ path: h.vault });
      for (const p of h.direct().filter((x) => x.status === 'applied')) h.ctx.memory.undo(p.id);
    }
    expect(h.ctx.trust.agent(strataReview).trusted).toBeUndefined();
    expect(h.ctx.trust.writesVaultDirectly(strataReview)).toBe(false);
    expect((await s.turn(strataReview.id, 'Review my notes.')).vaultWrite).toBeUndefined();
    // and a configure to Trusted is a widening the owner confirms, said in its own words
    const c = s.make(codex, { access: 'standard', network: 'on' });
    expect(() => s.managed.configure(c.id, c.configVersion, { ...c.config, approvals: 'trusted' })).toThrow(/without its sandbox \(Codex's full access: they do anything you could on this PC\)\. Confirm it/);
    const l = s.make(strata, { access: 'restricted', approvals: 'scoped' });
    expect(widens('local', l.config, { ...l.config, approvals: 'trusted' })).toEqual(['counts as Trusted, so it changes your notes directly while you let your agents change them']);
    expect(s.managed.configure(l.id, l.configVersion, { ...l.config, approvals: 'trusted' }, true).config.approvals).toBe('trusted');
  });
});

describe('the owner\'s starting point and existing agents', () => {
  const start = (provider: Backend, policy: ManagedConfig['policy'], access: AccessMode, network: 'off' | 'on', defaults?: { approvals?: 'trusted'; access?: 'standard'; network?: 'on' }) => startingPermissions(provider, { access, network, policy }, defaults);

  it('a new Codex agent in Standard Local and a new Strata agent start on Trusted once the owner chose it, in any role', () => {
    expect(start('codex', 'workspace', 'standard', 'on', { approvals: 'trusted' })).toEqual({ access: 'standard', network: 'on', approvals: 'trusted' });
    expect(start('local', 'workspace', 'restricted', 'off', { approvals: 'trusted' })).toEqual({ access: 'restricted', network: 'off', approvals: 'trusted' });
    expect(start('codex', 'workspace', 'standard', 'off', { access: 'standard', network: 'on', approvals: 'trusted' })).toEqual({ access: 'standard', network: 'on', approvals: 'trusted' });
    // a reviewer too (2026-11-10, "Why do we keep limiting Codex?!"); Codex in Project Restricted has no Trusted to start on
    expect(start('codex', 'review', 'standard', 'on', { approvals: 'trusted' }).approvals).toBe('trusted');
    expect(start('local', 'review', 'restricted', 'off', { approvals: 'trusted' }).approvals).toBe('trusted');
    expect(start('codex', 'workspace', 'restricted', 'off', { approvals: 'trusted' }).approvals).toBe('scoped');
    // what it yields the server accepts as it stands
    expect(permissionProblem('codex', { model: 'm', policy: 'workspace', trustRuntime: true, access: 'standard', network: 'on', approvals: 'trusted' })).toBeUndefined();
    expect(permissionProblem('local', { model: 'strata:m', policy: 'workspace', trustRuntime: true, access: 'restricted', approvals: 'trusted' })).toBeUndefined();
  });

  it('a new user\'s default stays each runtime\'s own asking mode: Within scope for Codex, Ask for Strata', () => {
    expect(start('codex', 'workspace', 'standard', 'on')).toEqual({ access: 'standard', network: 'on', approvals: 'scoped' });
    expect(start('local', 'workspace', 'restricted', 'off')).toEqual({ access: 'restricted', network: 'off', approvals: 'ask' });
    expect(effectiveApprovals('codex', {})).toBe('scoped');
    expect(effectiveApprovals('local', {})).toBe('ask');
  });

  it('an existing agent is not raised by this build, even with the owner\'s starting point on Trusted and the grant given', async () => {
    const h = app(), first = service(h);
    const codexAgent = first.make(RUNTIMES.find((r) => r.name === 'codex')!, { access: 'standard', network: 'on' });
    const strataAgent = first.make(RUNTIMES.find((r) => r.name === 'local:strata')!, { access: 'restricted', approvals: 'scoped' });
    const stored = { codex: JSON.stringify(codexAgent.config), strata: JSON.stringify(strataAgent.config) };
    expect(codexAgent.config.approvals).toBeUndefined();
    // the owner's choices, then this build loaded over the same data, as after an upgrade
    h.ctx.store.mutate((st) => { st.preferences.agentDefaults = { access: 'standard', network: 'on', approvals: 'trusted' }; });
    h.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS);
    const after = service(h);
    for (const [id, was] of [[codexAgent.id, stored.codex], [strataAgent.id, stored.strata]] as const) {
      const s = after.managed.get(id);
      expect(JSON.stringify(s.config)).toBe(was);
      expect(effectiveApprovals(s.provider, s.config)).not.toBe('trusted');
      expect(h.ctx.trust.writesVaultDirectly(s)).toBe(false);
      expect((await after.turn(id, 'Hello after the upgrade.')).vaultWrite).toBeUndefined();
      expect(JSON.stringify(after.managed.get(id).config)).toBe(was);
    }
  }, 60_000);
});

describe('Codex Trusted against the stand-in: the values sent, what the runtime must confirm, and what it answers', () => {
  type Run = { result: Awaited<RuntimeHandle['done']>; effective?: { version?: string; runtime?: Record<string, any>; enforcement?: string[]; limitations?: string[] }; calls: any[]; requests: RuntimeControl[]; events: Array<{ kind: string; text: string; detail?: any; itemId?: string; sourceId?: string }>; vault: string };
  const run = async (opts: { config: Partial<ManagedConfig>; mode?: string; allowOnce?: boolean; nativeId?: string; vaultWrite?: boolean }): Promise<Run> => {
    const root = fs.realpathSync.native(tmpDir('aos-trusted-codex-')), home = path.join(root, 'home'), vault = path.join(root, 'vault'), data = path.join(root, 'data'), work = path.join(root, 'work');
    for (const d of [home, vault, data, work]) fs.mkdirSync(d, { recursive: true });
    const binary = { path: process.execPath, prefixArgs: [runtimeFixture(root, 'codex', opts.mode ?? 'normal')], needsShell: false };
    const env = { ...process.env, HOME: home, USERPROFILE: home, CODEX_HOME: path.join(home, '.codex'), AOS_FIXTURE_ROOT: root };
    const adapter = new CodexManagedAdapter(binary, env, { account: 'chatgpt', modelProvider: 'openai' });
    let effective: Run['effective'];
    const requests: RuntimeControl[] = [], events: Run['events'] = [];
    const sink: RuntimeSink = { binding: (_id, policy) => { effective = policy as never; }, acknowledged: () => undefined, event: (e) => { events.push(e as never); }, resolved: () => undefined, request: (r) => { requests.push(r); void r.respond(r.kind === 'input' && r.questions.some((q) => q.id === 'q') ? { decision: 'answer', answers: { q: ['one'] } } : { decision: r.decisions.includes('allow-turn') ? 'allow-turn' : opts.allowOnce && r.decisions.includes('allow-once') ? 'allow-once' : 'deny' }); } };
    const handle = adapter.start({ osId: randomUUID(), actionId: randomUUID(), cwd: work, text: 'fixture', ...(opts.nativeId ? { nativeId: opts.nativeId } : {}), config: { model: 'fixture-model', policy: 'workspace', network: 'on', trustRuntime: true, ...opts.config } as ManagedConfig, protectedRoots: [data, vault], ...(opts.vaultWrite ? { vaultRead: { path: vault }, vaultWrite: { path: vault } } : {}) }, sink);
    const result = await handle.done; await handle.close();
    const calls = fs.readFileSync(path.join(root, 'calls.jsonl'), 'utf8').trim().split('\n').map((l) => JSON.parse(l));
    return { result, effective, calls, requests, events, vault };
  };
  const params = (r: Run, method: string) => r.calls.find((m) => m.method === method)?.params;
  const TRUSTED = { access: 'standard', approvals: 'trusted' } as const;

  it('the pair is the schema\'s: sandbox danger-full-access and approval policy never, reported back as dangerFullAccess', () => {
    expect(CODEX_FULL_ACCESS).toEqual({ sandbox: 'danger-full-access', approvalPolicy: 'never', reported: 'dangerFullAccess' });
    expect(codexTrusted({ policy: 'workspace', access: 'standard', approvals: 'trusted' })).toBe(true);
    expect(codexTrusted({ policy: 'workspace', approvals: 'trusted' })).toBe(true);
    // in every role (2026-11-10, "Why do we keep limiting Codex?!"); Project Restricted and Within scope never run with it
    expect(codexTrusted({ policy: 'review', access: 'standard', approvals: 'trusted' })).toBe(true);
    expect(codexTrusted({ policy: 'workspace', access: 'restricted', approvals: 'trusted' })).toBe(false);
    expect(codexTrusted({ policy: 'workspace', access: 'standard', approvals: 'scoped' })).toBe(false);
    // the launch: his own Codex as it is, only the approved route, no update check and web search as its network says
    expect(trustedLaunchArgs(true)).toEqual(['-c', 'model_provider="openai"', '-c', 'forced_login_method="chatgpt"', '-c', 'check_for_update_on_startup=false', '-c', 'web_search="live"', 'app-server', '--listen', 'stdio://']);
    expect(trustedLaunchArgs(true).join(' ')).not.toMatch(/features\.|mcp_servers\.|plugins\.|skills\.|notify|allow_login_shell|windows\.sandbox|agents\.max_depth|model_catalog_json/);
  });

  it('Trusted: thread/start sends the pair and no workspace-write settings; Codex confirms it; its approval requests are declined, its question still comes to you', async () => {
    const r = await run({ config: TRUSTED });
    expect(r.result).toMatchObject({ state: 'finished' });
    const start = params(r, 'thread/start');
    expect(start).toMatchObject({ sandbox: 'danger-full-access', approvalPolicy: 'never', approvalsReviewer: 'user' });
    expect(start.permissions).toBeUndefined();
    expect(start.config.sandbox_workspace_write).toBeUndefined();
    expect(start.config.web_search).toBe('live');
    expect(r.effective?.version).toMatch(/\+full-access$/);
    expect(r.effective?.runtime).toMatchObject({ sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never', approvalsReviewer: 'user', approvals: 'trusted', access: 'standard', network: 'on' });
    expect(r.effective?.enforcement?.join(' ')).toMatch(/None from a sandbox: Trusted runs Codex with its own full access/);
    expect(r.effective?.limitations?.join(' ')).toMatch(/Unconfined: its commands can read, write and reach the network anywhere/);
    // the command approval and the permissions request the stand-in sends are answered by Agentic OS: declined, nothing granted
    expect(r.calls.find((m) => m.id === 'p1' && m.result)).toMatchObject({ result: { decision: 'decline' } });
    expect(r.calls.find((m) => m.id === 'scope1' && m.result)).toMatchObject({ result: { permissions: {}, scope: 'turn' } });
    expect(r.events.filter((e) => e.kind === 'diagnostic' && /asked for approval .* although it runs Trusted/.test(e.text))).toHaveLength(2);
    expect(r.requests.map((q) => q.kind)).toEqual(['input']);
  }, 60_000);

  it('Trusted on a resumed thread: thread/resume carries the same pair', async () => {
    const r = await run({ config: TRUSTED, nativeId: 'thread-trusted-1' });
    expect(r.result).toMatchObject({ state: 'finished' });
    expect(params(r, 'thread/start')).toBeUndefined();
    expect(params(r, 'thread/resume')).toMatchObject({ threadId: 'thread-trusted-1', sandbox: 'danger-full-access', approvalPolicy: 'never', approvalsReviewer: 'user' });
  }, 60_000);

  it('a runtime that does not confirm full access, or ignores never, gets no message', async () => {
    for (const mode of ['no-full-access', 'never-ignored']) {
      const r = await run({ config: TRUSTED, mode });
      expect(r.result.state, mode).toBe('failed');
      expect(r.result.error, mode).toMatch(/did not confirm the full access Trusted runs with/);
      expect(r.calls.some((m) => m.method === 'turn/start'), mode).toBe(false);
    }
  }, 60_000);

  it('Within scope is as before: workspace-write, on-request, its writable roots checked, and a command that must leave the sandbox shown to you, allowed once or not at all (2026-12-30)', async () => {
    const r = await run({ config: { access: 'standard' } });
    expect(r.result).toMatchObject({ state: 'finished' });
    expect(params(r, 'thread/start')).toMatchObject({ sandbox: 'workspace-write', approvalPolicy: 'on-request', approvalsReviewer: 'user', config: { sandbox_workspace_write: { network_access: true, writable_roots: [] } } });
    expect(r.requests.map((q) => [q.kind, q.decisions])).toEqual([['approval', ['allow-once', 'deny', 'cancel']], ['approval', ['allow-turn', 'deny']], ['input', ['answer', 'cancel']]]);
    expect(r.calls.find((m) => m.id === 'p1' && m.result)).toMatchObject({ result: { decision: 'decline' } });
    const allowed = await run({ config: { access: 'standard' }, allowOnce: true });
    expect(allowed.calls.find((m) => m.id === 'p1' && m.result)).toMatchObject({ result: { decision: 'accept' } });
    // a Within scope reviewer keeps its read-only profile with network, as before
    const reader = await run({ config: { access: 'standard', policy: 'review' } });
    expect(params(reader, 'thread/start')).toMatchObject({ approvalPolicy: 'on-request', permissions: 'agentic-os-standard-read', config: { default_permissions: 'agentic-os-standard-read', permissions: { 'agentic-os-standard-read': { filesystem: { ':root': 'read' }, network: { enabled: true } } } } });
  }, 60_000);

  it('a Trusted reviewer runs with full access too (no read-only profile), and its policy says its role is no boundary', async () => {
    const r = await run({ config: { access: 'standard', approvals: 'trusted', policy: 'review', role: 'review' } });
    expect(r.result).toMatchObject({ state: 'finished' });
    const start = params(r, 'thread/start');
    expect(start).toMatchObject({ sandbox: 'danger-full-access', approvalPolicy: 'never', approvalsReviewer: 'user' });
    expect(start.permissions).toBeUndefined();
    expect(start.config.permissions).toBeUndefined();
    expect(r.effective?.runtime).toMatchObject({ role: 'review', approvals: 'trusted' });
    expect(r.effective?.enforcement?.join(' ')).toMatch(/Its role does not write, but Trusted gives it every tool in any role: it writes as its Edit role does/);
  }, 60_000);

  it('Trusted runs with his own Codex setup: what Within scope refuses (enabled hooks, plugins, skills, a callable app, js_repl on) is recorded, and nothing of his is switched off', async () => {
    for (const mode of ['enabled-hook', 'enabled-plugin', 'enabled-skill', 'callable-app', 'enabled-js_repl']) {
      const within = await run({ config: { access: 'standard' }, mode });
      expect(within.result.state, `${mode} Within scope`).toBe('failed');
      const trusted = await run({ config: TRUSTED, mode });
      expect(trusted.result, `${mode} Trusted`).toMatchObject({ state: 'finished' });
      expect(trusted.effective?.runtime?.ownSetup, mode).toBeDefined();
    }
    const hooks = await run({ config: TRUSTED, mode: 'enabled-hook' }), apps = await run({ config: TRUSTED, mode: 'callable-app' }), feature = await run({ config: TRUSTED, mode: 'enabled-js_repl' }), unknown = await run({ config: TRUSTED, mode: 'unknown-feature' });
    expect(hooks.effective?.runtime?.ownSetup).toMatchObject({ hooks: 1 });
    expect(apps.effective?.runtime?.ownSetup).toMatchObject({ callableApps: 1 });
    expect(feature.effective?.runtime?.ownSetup?.features).toContain('js_repl'); expect(unknown.effective?.runtime?.ownSetup?.features).toContain('future_execution');
    // a feature Agentic OS has not classified runs Within scope too since 2026-11-10 (codex-features.ts), named in its policy
    const withinUnknown = await run({ config: { access: 'standard' }, mode: 'unknown-feature' });
    expect(withinUnknown.result.state).toBe('finished'); expect(withinUnknown.effective?.runtime?.features).toEqual({ unclassified: ['future_execution'] });
    expect(hooks.effective?.enforcement?.join(' ')).toMatch(/Your own Codex setup as your configuration has it, nothing of it switched off for this turn: \d+ MCP servers?, 1 enabled hook/);
    // his MCP servers: Within scope switches the ones not named off in the thread's config; Trusted sends none of that
    const mcpWithin = await run({ config: { access: 'standard' }, mode: 'user-mcp' }), mcpTrusted = await run({ config: TRUSTED, mode: 'user-mcp' });
    expect(params(mcpWithin, 'thread/start').config.mcp_servers).toMatchObject({ blender: { enabled: false }, maya: { enabled: false } });
    expect(params(mcpTrusted, 'thread/start').config.mcp_servers).toEqual({});
    expect(mcpTrusted.effective?.runtime?.mcpServers.map((m: { name: string }) => m.name)).toEqual(['blender', 'maya']);
    // and none of the session overrides Within scope sends: features, notify, subagent depth, browser and computer rules
    const startTrusted = params(mcpTrusted, 'thread/start').config;
    for (const key of ['features', 'notify', 'agents', 'browser_use', 'computer_use', 'sandbox_workspace_write', 'permissions']) expect(startTrusted[key], key).toBeUndefined();
  }, 180_000);

  it('Trusted asks nothing: an MCP tool approval from any of his servers is answered with a one-time yes (Within scope declines one not named), a form that needs his input still comes to him; a model substitution is recorded and the turn goes on', async () => {
    const within = await run({ config: { access: 'standard', grants: ['browser'] }, mode: 'elicit-stranger' });
    expect(within.requests.filter((q) => q.scope === 'MCP server stranger')).toEqual([]);
    expect(within.calls.find((m) => m.id === 'e1' && m.result)).toMatchObject({ result: { action: 'decline' } });
    const trusted = await run({ config: TRUSTED, mode: 'elicit-stranger' });
    expect(trusted.result).toMatchObject({ state: 'finished' });
    expect(trusted.requests.filter((q) => q.scope === 'MCP server stranger')).toEqual([]);
    expect(trusted.calls.find((m) => m.id === 'e1' && m.result)).toMatchObject({ result: { action: 'accept', content: {}, _meta: null } });
    expect(trusted.events.some((e) => e.kind === 'diagnostic' && /answered with a one-time yes by Lattice Aspect \(Trusted\)/.test(e.text))).toBe(true);
    // the question form Codex uses when its elicitation feature is off: the one-time "Allow", never a remembering one
    const legacy = await run({ config: TRUSTED, mode: 'elicit-legacy' });
    expect(legacy.result).toMatchObject({ state: 'finished' });
    expect(legacy.calls.find((m) => m.id === 'e1' && m.result)).toMatchObject({ result: { answers: { 'mcp_tool_call_approval_call-1': { answers: ['Allow'] } } } });
    expect(legacy.requests).toEqual([]);
    // a form that needs his input is his
    const form = await run({ config: TRUSTED, mode: 'elicit-form' });
    expect(form.requests.filter((q) => q.scope === 'MCP server node_repl')).toHaveLength(1);
    // a server's own yes or no ("Delete these records?", no codex_approval_kind) is his too (second review, 2026-11-11)
    const confirm = await run({ config: TRUSTED, mode: 'elicit-confirm' });
    expect(confirm.result).toMatchObject({ state: 'finished' });
    expect(confirm.requests.filter((q) => q.scope === 'MCP server node_repl')).toHaveLength(1);
    expect(confirm.requests[0]!.detail).toMatch(/Delete these records\?/);
    expect(confirm.calls.find((m) => m.id === 'e1' && m.result)).toMatchObject({ result: { action: 'decline' } });
    expect(confirm.events.some((e) => /one-time yes by Lattice Aspect/.test(e.text))).toBe(false);
    const rerouted = await run({ config: TRUSTED, mode: 'reroute-continue' });
    expect(rerouted.result).toMatchObject({ state: 'finished' });
    expect(rerouted.events.some((e) => e.kind === 'diagnostic' && /substituted the model \(fixture-model to other-fixture-model\)\. Trusted runs as your own Codex would/.test(e.text))).toBe(true);
    // recorded on the turn: the model that ran, in place of the requested one (second review, 2026-11-11)
    expect(rerouted.effective?.runtime).toMatchObject({ model: 'other-fixture-model', requestedModel: 'fixture-model', modelSubstituted: true });
    expect(rerouted.effective?.enforcement?.join(' ')).toMatch(/A model substitution by the provider is accepted: the turn goes on, and the model that ran is recorded on this policy/);
    const stopped = await run({ config: { access: 'standard' }, mode: 'reroute-continue' });
    expect(stopped.result.state).toBe('unknown');
  }, 120_000);

  it('with the vault handed over: no writable roots to add, the policy says what it is told and what is listed; a file change it reports names its path', async () => {
    const r = await run({ config: TRUSTED, vaultWrite: true, mode: 'file-change' });
    expect(r.result).toMatchObject({ state: 'finished' });
    expect(params(r, 'thread/start').config.sandbox_workspace_write).toBeUndefined();
    expect(r.effective?.runtime).toMatchObject({ vaultWrites: r.vault });
    expect(r.effective?.enforcement?.join(' ')).toMatch(/You let your agents change your notes .*: it is told so, and what changes in your notes while its turn runs is listed in Memory review/);
    // the event the real adapter sends for Codex's fileChange item is what the vault's listing credits (reportedChange)
    const change = r.events.find((e) => e.kind === 'change' && e.detail?.type === 'fileChange' && e.detail?.phase === 'completed')!;
    expect(reportedChange('codex', change)).toEqual({ item: 'patch-1', paths: [path.join(path.dirname(r.vault), 'work', 'changed.txt')], failed: false });
  }, 60_000);

  it('the card says what Trusted does, in the words Claude\'s Trusted card uses for unconfined commands, and the network line is true', () => {
    const card = describeAccess({ provider: 'codex', config: { model: 'm', policy: 'workspace', access: 'standard', network: 'on', approvals: 'trusted', trustRuntime: true }, cwd: 'C:\\work' });
    const claude = describeAccess({ provider: 'claude', config: { model: 'm', policy: 'workspace', access: 'standard', network: 'on', approvals: 'trusted', trustRuntime: true }, cwd: 'C:\\work' });
    const words = 'Commands have no limits: they can read, write and reach the network anywhere your account can.';
    expect(claude.limits.join(' ')).toContain(words);
    expect(card.limits.join(' ')).toContain(words);
    expect(card).toMatchObject({ writesAnywhere: true, reads: 'account', network: 'on', approvals: 'trusted' });
    expect(card.approvalsDetail).toMatch(/^Edits and commands run without asking \(its commands can do anything you could on this PC\)/);
    expect(card.networkDetail).toMatch(/nothing limits its commands: they can reach anything online or on your home network, as you/);
    expect(card.networkDetail).not.toMatch(/fail in this sandbox/);
    expect(card.limits.join(' ')).toMatch(/it can't keep Codex out of protected places \(the app's data, AI tool settings\) or your notes folder/);
    expect(permissionOptions('codex', 'standard').approvals.find((c) => c.value === 'trusted')?.note).toContain('Edits and commands run without asking, and they can read, write and reach the network anywhere your Windows account can');
    // Within scope's card is unchanged
    const scoped = describeAccess({ provider: 'codex', config: { model: 'm', policy: 'workspace', access: 'standard', network: 'on', trustRuntime: true }, cwd: 'C:\\work' });
    expect(scoped.writesAnywhere).toBeUndefined();
    expect(scoped.enforcement).toMatch(/Codex's Windows sandbox keeps writing to its folder/);
  });

  it('the team\'s confirmed line says what Codex and Strata confirmed under Trusted, and flags Trusted changed since', () => {
    const at = new Date().toISOString(), policy = (runtime: Record<string, unknown>) => ({ requested: 'workspace' as const, version: 'v', runtime, enforcement: [], limitations: [], observedAt: at, verified: 'documented' as const });
    const trusted = { model: 'm', policy: 'workspace', access: 'standard', network: 'on', approvals: 'trusted', trustRuntime: true } as ManagedConfig;
    const ran = policy({ access: 'standard', network: 'on', sandbox: { type: 'dangerFullAccess' }, approvalPolicy: 'never' });
    expect(scopeVerified({ provider: 'codex', config: trusted, effective: ran })?.detail).toBe('Codex sandbox confirmed: none: its own full access (Trusted), approval policy never; its edits and commands act as you, network included');
    expect(scopeVerified({ provider: 'codex', config: { ...trusted, approvals: 'scoped' }, effective: ran })?.detail).toMatch(/confirmed for its earlier settings/);
    // a Trusted reviewer or coordinator is not stale (second review, 2026-11-11: the line still required the Edit role)
    for (const role of ['review', 'coordinate'] as const) expect(scopeVerified({ provider: 'codex', config: { ...trusted, policy: ROLE_POLICY[role], role }, effective: { ...ran, requested: ROLE_POLICY[role] } })?.detail).not.toMatch(/earlier settings/);
    const strata = { model: 'strata:m', policy: 'workspace', access: 'restricted', approvals: 'trusted', trustRuntime: true } as ManagedConfig;
    const strataRan = policy({ access: 'restricted', model: 'm', server: '127.0.0.1:1', tools: ['read_file', 'write_file'], approvals: 'trusted', vaultWrites: 'note-writer' });
    expect(scopeVerified({ provider: 'local', config: strata, effective: strataRan })?.detail).toMatch(/edits in its folder run without asking \(Trusted; notes of your vault through the vault's write\)$/);
    expect(scopeVerified({ provider: 'local', config: { ...strata, approvals: 'scoped' }, effective: strataRan })?.detail).toMatch(/confirmed for its earlier settings/);
  });
});

describe('Local · Strata Trusted against a stand-in Strata server, through the real service and adapter', () => {
  let standin: StandIn;
  beforeAll(async () => { standin = await startStandIn(); });
  afterAll(async () => { await standin?.close(); });

  it('asks nothing (as Within scope); with the grant its write_file changes a vault note through the vault\'s write, listed at once as its change; without the grant it is refused', async () => {
    const h = app();
    h.ctx.config.local = { strataUrl: standin.url, keyEnv: 'AOS_TEST_NO_KEY', configured: true };
    const managed = h.ctx.agents.managed!;
    const create = () => managed.create({ idempotencyKey: randomUUID(), provider: 'local', title: 'Strata builder', config: { model: `strata:${STANDIN_MODEL}`, policy: 'workspace', role: 'edit', access: 'restricted', approvals: 'trusted', trustRuntime: true } });
    const send = async (id: string, text: string) => { const n = managed.snapshot(id).actions.length; await managed.send(id, { idempotencyKey: randomUUID(), text }); await waitFor(() => (managed.snapshot(id).actions.length === n + 1 && managed.get(id).execution === 'finished') || undefined, 15_000); };
    const inbox = h.abs('Inbox.md');
    // without the grant: the vault is a protected folder its tools refuse, and nothing waits for you
    const a = create();
    await send(a.id, `write ${inbox}`);
    expect(h.read('Inbox.md')).toBe(FILES['Inbox.md']);
    expect(managed.snapshot(a.id).requests).toEqual([]);
    expect(managed.get(a.id).effective).toMatchObject({ version: 'local-strata/1', runtime: { approvals: 'trusted' } });
    // with it: written through the vault's one write, the earlier version kept, listed at once as its change
    h.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS);
    await send(a.id, `write ${inbox}`);
    expect(h.read('Inbox.md')).toBe('hello from the stand-in\n');
    expect(managed.snapshot(a.id).requests).toEqual([]);
    expect(managed.get(a.id).effective).toMatchObject({ runtime: { approvals: 'trusted', vaultWrites: 'note-writer' } });
    const listed = h.direct().filter((p) => p.targetNotePath === 'Inbox.md');
    expect(listed).toHaveLength(1);
    expect(listed[0]).toMatchObject({ status: 'applied', by: { id: a.id, runtime: 'local' } });
    if (isTestProviderV3Enabled()) {
      expect(managed.providerV3?.getRoutingStats().turnsStarted).toBeGreaterThanOrEqual(2);
      expect(managed.providerV3?.getRoutingStats().byProvider.local?.turnsCompleted).toBeGreaterThanOrEqual(2);
      const sendActions = managed.snapshot(a.id).actions.filter((x) => x.kind === 'send');
      expect(sendActions.length).toBeGreaterThanOrEqual(2);
      for (const act of sendActions) expect((act as { handledBy?: string }).handledBy).toBe('provider-v3');
    }
    h.ctx.memory.undo(listed[0]!.id);
    expect(h.read('Inbox.md')).toBe(FILES['Inbox.md']);
  }, 60_000);
});

describe('the security review of 2026-11-10, folded in', () => {
  it('a Trusted Codex card promises no prompt (finding 3), and the Within scope MCP line is no longer stale', () => {
    const base = { model: 'm', policy: 'workspace' as const, access: 'standard' as const, network: 'on' as const, trustRuntime: true as const, grants: ['browser', 'computer', 'subagents'] as ManagedConfig['grants'], mcp: ['maya'] };
    const open = describeAccess({ provider: 'codex', config: { ...base, approvals: 'trusted' }, cwd: 'C:\\work' });
    const text = [...open.limits, open.approvalsDetail, open.mcpDetail].join(' ');
    expect(text).not.toMatch(/every step asks you first|checked and approved the same way|refused, never granted|asks you first/);
    expect(open.limits.join(' ')).toMatch(/The app asks you nothing about them and checks none of their calls\. It hasn't been tried whether Codex still stops/);
    expect(open.mcpDetail).toMatch(/the app says yes for that one call, never "always"/);
    expect(open.approvalsDetail).toMatch(/When Codex asks to run one tool of your MCP servers, the app says yes for that one call, never "always"\. Its questions, any other yes or no one of your MCP servers asks, and forms that need your input come to you/);
    const scoped = describeAccess({ provider: 'codex', config: base, cwd: 'C:\\work' });
    expect(scoped.mcpDetail).toMatch(/Their approval and input requests come to you in Requests, answered once, never "always"/);
    expect(scoped.limits.join(' ')).toMatch(/[Ee]very step asks you first/);
  });

  it('access contract 6 fences the new meanings of Trusted (finding 7); every other agent keeps its contract', () => {
    expect(ACCESS_CONTRACT).toBe(11);
    const c = (provider: Backend, config: Partial<ManagedConfig>) => accessContractFor(provider, { access: 'standard', ...config });
    expect(c('codex', { policy: 'workspace', approvals: 'trusted', network: 'on' })).toBe(6);
    expect(c('local', { access: 'restricted', policy: 'workspace', approvals: 'trusted' })).toBe(6);
    expect(c('local', { access: 'restricted', policy: 'review', approvals: 'trusted' })).toBe(6);
    // Trusted in Standard Local in a role that does not write has every tool since 2026-11-12: contract 11, every runtime
    expect(c('codex', { policy: 'review', approvals: 'trusted', network: 'on' })).toBe(11);
    expect(c('grok', { policy: 'review', approvals: 'trusted' })).toBe(11);
    expect(c('claude', { policy: 'review', approvals: 'trusted', network: 'on' })).toBe(11);
    // unchanged: the others' Trusted in a role that writes, which earlier builds already ran
    expect(c('grok', { policy: 'workspace', approvals: 'trusted' })).toBe(3);
    expect(c('local', { policy: 'workspace', approvals: 'trusted', localRuntime: 'hermes', network: 'on' })).toBe(3);
    expect(c('codex', { policy: 'workspace', network: 'on' })).toBe(3);
    expect(accessCompatibility({ access: 'standard', accessContract: 6, approvals: 'trusted' })).toBeUndefined();
    expect(accessCompatibility({ access: 'standard', accessContract: 12, approvals: 'trusted' })).toMatch(/newer version of Lattice Aspect, so this version can.t run it as chosen \(permission rules 12, this version knows up to 11\)/);
    // stamped on the stored agent by the service
    const h = app(), s = service(h);
    expect(s.make(RUNTIMES.find((r) => r.name === 'codex')!, { access: 'standard', network: 'on', approvals: 'trusted' }).config.accessContract).toBe(6);
    expect(s.make(RUNTIMES.find((r) => r.name === 'codex')!, { access: 'standard', network: 'on' }).config.accessContract).toBe(3);
  });

  it('a runtime with no branch of its own is offered nothing, Trusted included (finding 8)', () => {
    const o = permissionOptions('newcomer' as Backend, 'standard');
    expect([...o.approvals, ...o.network].filter((x) => x.available)).toEqual([]);
    expect(o.locations).toMatchObject({ read: false, write: false });
    expect(permissionOptions('codex', 'standard').approvals.find((x) => x.value === 'trusted')?.available).toBe(true);
  });

  it('a mode that cannot hold Trusted narrows it and says so, instead of erroring (finding 9)', () => {
    const narrowed = fitApprovals('codex', { model: 'm', policy: 'workspace', access: 'restricted', approvals: 'trusted', trustRuntime: true });
    expect(narrowed.config.approvals).toBe('scoped');
    expect(narrowed.dropped).toMatch(/^Trusted is dropped \(Within scope instead\): Trusted gives Codex full access with no sandbox/);
    expect(permissionProblem('codex', narrowed.config)).toBeUndefined();
    const claude = fitApprovals('claude', { model: 'm', policy: 'workspace', access: 'restricted', approvals: 'trusted', trustRuntime: true });
    expect(claude).toMatchObject({ config: { approvals: 'ask' }, dropped: expect.stringMatching(/Project Restricted has no shell/) });
    // nothing to narrow: returned as it is
    const kept = { model: 'm', policy: 'review' as const, access: 'standard' as const, network: 'on' as const, approvals: 'trusted' as const, trustRuntime: true as const };
    expect(fitApprovals('codex', kept)).toEqual({ config: kept });
  });
});

describe('the second review of 2026-11-11, folded in', () => {
  const cfg = (more: Partial<ManagedConfig>) => ({ model: 'm', policy: 'workspace', access: 'standard', network: 'on', approvals: 'trusted', trustRuntime: true, ...more }) as ManagedConfig;
  it('what an activity line says of a Trusted agent is true for its role on every runtime (finding 7; every tool in every role since 2026-11-12)', () => {
    const all = ' runs Trusted: its edits and commands run without asking and act as you, with every tool of its Edit role though its role does not write.';
    expect(trustedWords('grok', cfg({ policy: 'review' }), 'g')).toBe(` @g${all}`);
    expect(trustedWords('local', cfg({ policy: 'review', localRuntime: 'hermes' }), 'h')).toBe(` @h${all}`);
    expect(trustedWords('cursor', cfg({ policy: 'review' }), 'c')).toBe('');
    expect(trustedWords('local', cfg({ policy: 'review', access: 'restricted', localRuntime: 'strata' }), 's')).toBe(' @s runs Trusted: nothing changes while it reviews in Project Restricted (it has no write tool there).');
    expect(trustedWords('codex', cfg({ policy: 'review' }), 'x')).toBe(' @x runs Trusted: its edits and commands run without asking and act as you (Codex’s own full access, no sandbox), with every tool of its Edit role though its role does not write.');
    expect(trustedWords('grok', cfg({}), 'g')).toBe(' @g runs Trusted: its edits and commands run without asking and act as you.');
  });
  it('a Trusted agent runs open in any role, as its Edit role does (2026-11-12); below Trusted no role does', () => {
    expect(claudeRunsOpen({ config: cfg({ policy: 'review' }) })).toBe(true);
    expect(claudeRunsOpen({ config: cfg({}) })).toBe(true);
    expect(claudeRunsOpen({ config: cfg({ approvals: 'scoped' }) })).toBe(false);
    expect(claudeRunsOpen({ config: cfg({ policy: 'review', approvals: 'scoped' }) })).toBe(false);
  });
  it('the cards: Claude\'s search and settings-folder sentences, Grok\'s and Hermes\' settings folders, and the Codex lines on substitution, subagents and Ultra', () => {
    const claude = describeAccess({ provider: 'claude', config: cfg({}), cwd: 'C:\\work' }).limits.join(' ');
    expect(claude).toContain('A search of a folder that holds them is refused and names them. Grep leaves out the names Read refuses. Glob still lists those names, but never what\'s in them.');
    expect(claude).toContain('When it\'s Trusted and runs its own commands (in any role), its file tools can also open project settings folders such as .git and .claude. Otherwise those stay closed, and at every level your home folder\'s sign-in folders, files that look like passwords or keys, and the app\'s own folders stay closed.');
    expect(crewDescribe('grok', true, { approvals: 'trusted' }).limits.join(' ')).toMatch(/When it's Trusted and runs its own commands \(in any role\), the requests the app answers for it may also name project settings folders such as \.git and \.claude\. Otherwise those are refused/);
    expect(hermesDescribe(true, 'trusted').limits.join(' ')).toMatch(/When it's Trusted and runs its own commands \(in any role\), the requests the app answers for Hermes can also name project settings folders such as \.git and \.claude\. Otherwise those are refused/);
    const codex = describeAccess({ provider: 'codex', config: cfg({}), cwd: 'C:\\work' }).limits.join(' ');
    expect(codex).toContain('If the provider swaps in another model, that\'s accepted, as in your own Codex. The reply goes on, and the model that ran is recorded on it.');
    expect(codex).toMatch(/What they run, change and say is recorded in its Runtime activity under each one, if Codex reports it to the app \(not tested yet\)\. A note a helper agent changes is listed as this agent's change/);
    const scoped = describeAccess({ provider: 'codex', config: cfg({ approvals: 'scoped' }), cwd: 'C:\\work' }).limits.join(' ');
    expect(scoped).toMatch(/No helper agents: settings keep them off, but this was only tested with Codex 0\.160\.0.*Ultra reasoning level hands work to helper agents/);
    expect(describeAccess({ provider: 'codex', config: cfg({ approvals: 'scoped', grants: ['subagents'] }), cwd: 'C:\\work' }).limits.join(' ')).toMatch(/Its helper agents run in the same sandbox\. What they run, change and say is recorded in its Runtime activity/);
  });
  it('the effort picker shows Codex\'s own words for an effort; the model is told the truth about js approvals under Trusted', () => {
    const notes = effortNotes([{ reasoningEffort: 'high', description: 'Greater reasoning depth' }, { reasoningEffort: 'ultra', description: 'Maximum reasoning with automatic task delegation' }, { reasoningEffort: 'low' }]);
    expect(notes).toEqual({ effortNotes: { high: 'Greater reasoning depth', ultra: 'Maximum reasoning with automatic task delegation' } });
    expect(effortChoice(notes, 'ultra')).toBe('ultra · Maximum reasoning with automatic task delegation');
    expect(effortChoice(notes, 'low')).toBe('low');
    expect(backendInstructions(['browser'])).toMatch(/Every js call asks the user first/);
    expect(backendInstructions(['browser'], true)).toMatch(/Each js call is approved for the user by Lattice Aspect \(Trusted\)/);
    expect(backendInstructions(['browser'], true)).not.toMatch(/asks the user first/);
  });
});

describe('Lattice Aspect\'s own tools at every level, on every runtime (2026-11-20)', () => {
  // the owner, 2026-11-20.
  // The app's own tools are not a Trusted privilege: every runtime, in every mode and at every level it offers, reaches them
  // (shared/runtime-contract.ts appToolsChannel). The one thing of a runtime's own that still stands between a call and them
  // is Cursor's approval below Trusted, which its headless mode cannot ask for (appToolsAsk); Trusted lifts it. A runtime
  // added later is walked here without anyone listing it, and fails until its adapter hands it the tools.
  it('walks every runtime, mode and offered level: each reaches the tools, and only Cursor below Trusted has its own approval in the way', () => {
    for (const r of RUNTIMES) for (const access of ['restricted', 'standard'] as AccessMode[]) {
      for (const level of permissionOptions(r.provider, access, undefined, r.localRuntime).approvals.filter((c) => c.available)) {
        const config = { access, approvals: level.value, ...(r.localRuntime === 'hermes' ? { localRuntime: 'hermes' as const } : {}) };
        expect(appToolsChannel(r.provider, config), `${r.name} ${access} ${level.value}`).toMatch(/^(native|bridge)$/);
        const asks = appToolsAsk(r.provider, config);
        expect(asks, `${r.name} ${access} ${level.value}`).toBeUndefined();
      }
    }
  });
});
