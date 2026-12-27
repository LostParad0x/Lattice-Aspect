import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it } from 'vitest';
import { ManagedSessions, vaultWriteLine } from '../agents/managed/service.js';
import { claudeAutoAllowed, claudeDisallowed, claudeRunsOpen, claudeToolAllowed, claudeTools } from '../agents/managed/claude.js';
import { codexTrusted } from '../agents/managed/codex.js';
import { nebulaMode } from '../agents/managed/antigravity.js';
import { grokArgs, grokRoleRefuses } from '../agents/managed/grok.js';
import { hermesRoleRefuses } from '../agents/managed/hermes.js';
import { strataFilesOpen, strataWrites } from '../agents/managed/local.js';
import { localToolSpecs } from '../agents/managed/local-tools.js';
import { strataMcpReviewOnly } from '../agents/managed/local-mcp.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { ACCESS_CONTRACT, ROLE_POLICY, WORK_ROLES, accessCompatibility, accessContractFor, describeAccess, editingTools, fitApprovals, permissionOptions, permissionProblem, roleNote, runsTrusted, toolRowState, widens, type WorkRole } from '../../shared/access.js';
import { strataCommandProblem } from '../../shared/strata-tools.js';
import { RUNTIME_NAME } from '../../shared/identity.js';
import { LOCAL_RUNTIMES, type LocalRuntime } from '../../shared/local-runtimes.js';
import { leadWrites } from '../../shared/teams.js';
import { WHOLE_VAULT_FOR_AGENTS } from '../../shared/trust.js';
import type { Backend, ManagedConfig } from '../../shared/unified.js';
import { testApp, tmpDir, waitFor } from './helpers.js';

// the owner, 2026-11-12, after finding his Trusted Claude agent in the Review role had no shell: "I have said repeatedly that I
// want them to have access to ALL OF THERE TOOLS. What is so hard to understand about that?" Asked whether a Trusted Claude
// agent should get its shell in the Review role as Codex does: "Of course do it". The rule: a Trusted agent (Standard Local,
// the mode where every runtime's Trusted applies) has every tool its runtime has, in every role; levels below Trusted keep
// their role's limits. Stand-ins and temporary folders only: no real agent CLI or model server is started.
const USER = { kind: 'user' as const };
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch { /* the next one still runs */ } } });

/** Every runtime the app runs, Local by sub-runtime, read from the records keyed by every runtime and sub-runtime, so one
 * added later is walked here without anyone listing it, and fails by name until the table has a row for it. */
type Runtime = { name: string; provider: Backend; localRuntime?: LocalRuntime };
const RUNTIMES: Runtime[] = [
  ...(Object.keys(RUNTIME_NAME) as Backend[]).filter((b) => b !== 'local' && b !== 'cursor').map((b) => ({ name: b, provider: b })),
  ...LOCAL_RUNTIMES.map((r) => ({ name: `local:${r}`, provider: 'local' as const, localRuntime: r })),
];
const OPENCODE_MODEL = 'lattice-local-fixture/model';
const MODEL: Record<string, string> = { claude: 'claude-fixture', codex: 'codex-fixture', antigravity: 'gemini-fixture-high', grok: 'grok-4.6', cursor: 'cursor-fixture', opencode: OPENCODE_MODEL, 'local:strata': 'strata:fixture', 'local:hermes': 'hermes:default' };
/** The roles each runtime has in Standard Local (checked against what the service itself accepts, below). */
const ROLES: Record<string, WorkRole[]> = {
  claude: ['review', 'edit', 'test', 'coordinate'], codex: ['review', 'edit', 'test', 'coordinate'],
  antigravity: ['review', 'edit'], grok: ['review', 'edit'], cursor: ['review', 'edit'], opencode: ['review', 'edit', 'test', 'coordinate'],
  'local:strata': ['review', 'edit', 'test'], 'local:hermes': ['review', 'edit'],
};
const WORK = fs.realpathSync.native(tmpDir('aos-all-tools-'));
fs.writeFileSync(path.join(WORK, 'notes.txt'), 'x');

/**
 * What a turn of each runtime is offered, read from the very functions its adapter calls to build the turn: Claude's tool
 * list, its shell and write checks, whether those run unasked, and whether its file tools run open; Codex's full access;
 * agy's mode; Grok's command line and its role filter; Cursor's command line and its Review stop; Hermes's role filter;
 * Strata's file tools, its command tool and its MCP tools. OpenCode's four-role Trusted matrix and the controlled
 * permission cases run through OpenCodeManagedAdapter in opencode-acp.test.ts. Its service role coverage stays here.
 */
const OFFERED: Record<string, (config: ManagedConfig) => unknown> = {
  claude: (c) => {
    const spec = { osId: 'o', actionId: 'a', cwd: WORK, text: 'x', config: c } as RuntimeSpec;
    const call = (name: string, input: Record<string, unknown>) => ({ refused: claudeToolAllowed(spec, name, input) ?? null, unasked: claudeAutoAllowed(spec, name, input) });
    return { tools: [...claudeTools(spec, false).allowed].sort(), required: [...claudeTools(spec, false).required].sort(), open: claudeRunsOpen(spec), shell: call('PowerShell', { command: 'git status' }), bash: call('Bash', { command: 'ls' }), write: call('Write', { file_path: path.join(WORK, 'new.txt'), content: 'y' }), edit: call('Edit', { file_path: path.join(WORK, 'notes.txt'), old_string: 'x', new_string: 'z' }), web: call('WebFetch', { url: 'https://example.com/', prompt: 'p' }) };
  },
  codex: (c) => ({ fullAccess: codexTrusted(c) }),
  antigravity: (c) => ({ mode: nebulaMode(c) }),
  // its command line holds its own MCP servers (MCPTool(*) denied or not) and its sandbox (none for Trusted; review fixes)
  grok: (c) => ({ args: grokArgs({ config: c }, 'C:\\home'), refusesForRole: grokRoleRefuses(c) }),
  // off Windows too (its sandbox), and with a help that lists --approve-mcps (review fixes, 2026-11-12)
  'local:hermes': (c) => ({ refusesForRole: hermesRoleRefuses(c) }),
  'local:strata': (c) => ({ files: (localToolSpecs(strataWrites(c), false) as Array<{ function: { name: string } }>).map((t) => t.function.name), commands: strataCommandProblem(c) ?? 'offered', mcpReviewOnly: strataMcpReviewOnly(c), settingsFolders: strataFilesOpen(c) ? 'open' : 'closed' }),
};
const config = (r: Runtime, role: WorkRole, approvals: ManagedConfig['approvals'], extra: Partial<ManagedConfig> = {}): ManagedConfig => {
  const o = permissionOptions(r.provider, 'standard', undefined, r.localRuntime).network, net = (o.find((x) => x.available && x.value === 'on') ?? o.find((x) => x.available))?.value;
  return { model: MODEL[r.name]!, policy: ROLE_POLICY[role], ...(role === 'test' || role === 'coordinate' ? { role } : {}), access: 'standard', ...(net && net !== 'off' ? { network: net } : {}), ...(approvals ? { approvals } : {}), ...(r.provider === 'opencode' ? { localEndpoint: 'fixture' } : {}), ...(r.localRuntime === 'hermes' ? { localRuntime: 'hermes' as const } : {}), trustRuntime: true, ...extra };
};
/** The approval each runtime asks with below Trusted in Standard Local (its first available one but Trusted). */
const below = (r: Runtime) => permissionOptions(r.provider, 'standard', undefined, r.localRuntime).approvals.find((c) => c.available && c.value !== 'trusted')!.value;

function app() {
  const h = testApp({ vault: true, vaultFiles: { '05 - Timeline/2026-11.md': '# November\n', 'Inbox.md': '# Inbox\n' } }); void h.ctx.rooms.stop();
  h.config.local = { ...(h.config.local ?? {}), endpoints: [{ id: 'fixture', label: 'Fixture', baseUrl: 'http://127.0.0.1:9/v1', healthPath: '/v1/models', startTimeoutSec: 30 }] };
  return { ...h, vault: h.config.vaultPath!, direct: () => h.ctx.memory.list().filter((p) => p.appliedBy === 'direct') };
}
/**
 * The managed service with one stand-in adapter for every runtime. Each turn is recorded; it finishes at once unless held.
 * With the vault handed for writing, it changes a note as Claude's Write would and reports the call as the Claude adapter
 * does. checkWriter records what the service asked of it.
 */
function service(h: ReturnType<typeof app>, opts: { hold?: boolean } = {}) {
  const specs: RuntimeSpec[] = [], held: Array<() => void> = [], writers: Array<{ cwd: string; writes: boolean }> = [], gate = { released: new Set<string>() };
  const stand: RuntimeAdapter = { id: 'stand-in', start(s: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    specs.push(s);
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; });
    // as every real adapter does, nothing is submitted (and so nothing written) before beforeSubmit, which since 2026-11-12
    // (send speed) joins the checks begun beside the runtime's start, the copy of the notes among them
    void (async () => {
      sink.process?.({ pid: 700901, createdAt: '133700000000000901', executable: 'C:\\synthetic\\runtime.exe' });
      try { await sink.beforeSubmit?.(); } catch (error) { finish({ state: 'failed', error: (error as Error).message }); return; }
      sink.stage?.('submission-begun'); sink.identified?.(s.nativeId ?? `native-${s.osId}`); sink.acknowledged(`turn-${s.actionId}`);
      if (s.vaultWrite) {
        const own = path.join(s.vaultWrite.path, '05 - Timeline', '2026-11.md');
        fs.writeFileSync(own, `# November\n\n- written by ${s.config.model}\n`); const t = Date.now() / 1000 + 30; fs.utimesSync(own, t, t);
        for (const phase of ['proposed', 'completed']) sink.event({ kind: 'change', text: 'Write', sourceId: `m:${phase}`, itemId: 'toolu_1', nativeTurnId: 'turn', detail: { phase, name: 'Write', arguments: { file_path: own, content: 'x' }, ...(phase === 'completed' ? { error: false } : {}) } });
      }
      if (opts.hold && !gate.released.has(s.actionId)) held.push(() => finish({ state: 'finished' })); else setTimeout(() => finish({ state: 'finished' }), 5);
    })();
    return { generation: s.generation!, done, exited: done.then(() => undefined), cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); }, interrupt: async () => 'fixture' };
  } };
  const adapters = Object.fromEntries((Object.keys(RUNTIME_NAME) as Backend[]).map((b) => [b, stand]));
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters, trust: h.ctx.trust, directWrites: h.ctx.directWrites, checkWriter: async (cwd, _native, _provider, writes) => { writers.push({ cwd, writes }); } });
  cleanup.push(() => { for (const f of held.splice(0)) f(); void managed.shutdown(); managed.detachForQuit(false); });
  // a turn started before a release that is still before its input finishes once it gets there
  const release = () => { for (const s of specs) gate.released.add(s.actionId); for (const f of held.splice(0)) f(); };
  return { managed, specs, writers, release };
}

describe('Trusted agents are offered the same tools as in their editing role', () => {
  it('walks every runtime covered by the tool inventory table and every role it has', () => {
    for (const r of RUNTIMES) {
      expect(ROLES[r.name], `${r.name} has no roles in the table`).toBeDefined();
    }
    for (const r of RUNTIMES) {
      if (r.name === 'opencode') continue;
      expect(OFFERED[r.name], `${r.name} has no row in the table of what a turn is offered`).toBeTypeOf('function');
      const editor = OFFERED[r.name]!(config(r, 'edit', 'trusted'));
      for (const role of ROLES[r.name]!) {
        expect(runsTrusted(r.provider, config(r, role, 'trusted')), `${r.name} ${role}: runs Trusted`).toBe(true);
        expect(editingTools(r.provider, config(r, role, 'trusted')), `${r.name} ${role}: has its editing tools`).toBe(true);
        expect(OFFERED[r.name]!(config(r, role, 'trusted')), `${r.name} ${role}: offered what its Edit role is`).toEqual(editor);
      }
    }
  });

  it('the roles in the table are every role the service accepts for each runtime in Standard Local, Trusted included', () => {
    const { managed } = service(app());
    for (const r of RUNTIMES) {
      const accepted = WORK_ROLES.filter((role) => { try { managed.create({ provider: r.provider, title: `${r.name} ${role}`, idempotencyKey: randomUUID(), config: config(r, role, 'trusted') }); return true; } catch { return false; } });
      expect(accepted, `${r.name}: the roles it takes Trusted in`).toEqual(ROLES[r.name]);
    }
  }, 60_000);

  it('below Trusted every role keeps its limits exactly as before: a reviewer is offered less than an editor', () => {
    for (const r of RUNTIMES) {
      if (r.name === 'opencode') continue;
      const a = below(r), reviewer = OFFERED[r.name]!(config(r, 'review', a)), editor = OFFERED[r.name]!(config(r, 'edit', a));
      expect(runsTrusted(r.provider, config(r, 'review', a)), r.name).toBe(false);
      // Codex below Trusted has no full access in either role; every other runtime's reviewer is offered less
      if (r.name === 'codex') expect(reviewer).toEqual({ fullAccess: false });
      else expect(reviewer, `${r.name} reviewer (${a}) is offered what its editor is`).not.toEqual(editor);
    }
    // as each runtime ran a reviewer below Trusted before 2026-11-12, spelled out
    const c = (name: string) => RUNTIMES.find((r) => r.name === name)!;
    const claude = OFFERED.claude!(config(c('claude'), 'review', 'scoped')) as { tools: string[]; shell: { refused: string | null }; write: { refused: string | null }; open: boolean };
    expect(claude.tools).not.toContain('PowerShell'); expect(claude.tools).not.toContain('Bash'); expect(claude.tools).not.toContain('Edit'); expect(claude.tools).not.toContain('Write');
    expect(claude.shell.refused).toMatch(/whose role writes \(Edit or Test\) or that is set to Trusted/);
    expect(claude.write.refused).toMatch(/outside the session tool policy/);
    expect(claude.open).toBe(false);
    expect(OFFERED.antigravity!(config(c('antigravity'), 'review', 'scoped'))).toEqual({ mode: 'plan' });
    const grok = OFFERED.grok!(config(c('grok'), 'review', 'ask')) as { args: string[]; refusesForRole: boolean };
    expect(grok.args.join(' ')).toMatch(/--permission-mode plan .*MCPTool\(\*\).*--sandbox read-only/); expect(grok.refusesForRole).toBe(true);
    expect(OFFERED['local:hermes']!(config(c('local:hermes'), 'review', 'ask'))).toEqual({ refusesForRole: true });
    expect(OFFERED['local:strata']!(config(c('local:strata'), 'review', 'scoped'))).toEqual({ files: ['list_files', 'read_file', 'search_files'], commands: expect.stringMatching(/^No command tool in a role that doesn't write, below Trusted/), mcpReviewOnly: true, settingsFolders: 'closed' });
  });

  it('what the review of 2026-11-12 found the app still withheld is given to a Trusted agent in every role: its own MCP servers, no sandbox of the app\'s, its settings folders', () => {
    const c = (name: string) => RUNTIMES.find((r) => r.name === name)!;
    for (const role of ROLES.grok!) {
      const grok = OFFERED.grok!(config(c('grok'), role, 'trusted')) as { args: string[] };
      expect(grok.args, `grok ${role}`).not.toContain('MCPTool(*)'); expect(grok.args, `grok ${role}`).not.toContain('--sandbox');
    }
    for (const role of ROLES['local:strata']!) expect(OFFERED['local:strata']!(config(c('local:strata'), role, 'trusted')), `strata ${role}`).toMatchObject({ settingsFolders: 'open' });
  });

  it('Project Restricted stays what it is: a Strata agent Trusted there in the Review role has no write tool', () => {
    const strata = RUNTIMES.find((r) => r.name === 'local:strata')!;
    const restricted = { ...config(strata, 'review', 'trusted'), access: 'restricted' as const }; delete restricted.network;
    expect(runsTrusted('local', restricted)).toBe(false);
    expect(OFFERED['local:strata']!(restricted)).toEqual({ files: ['list_files', 'read_file', 'search_files'], commands: expect.stringMatching(/^No command tool in Project Restricted/), mcpReviewOnly: true, settingsFolders: 'closed' });
    // and Trusted cannot be chosen in a confined mode where its runtime has none there (Claude, Codex, Gemini): unchanged
    expect(permissionOptions('claude', 'restricted').approvals.find((x) => x.value === 'trusted')?.available).toBe(false);
    expect(permissionOptions('codex', 'restricted').approvals.find((x) => x.value === 'trusted')?.available).toBe(false);
  });

  it('access contract 11 fences the new meaning; every other agent keeps the contract it had', () => {
    expect(ACCESS_CONTRACT).toBe(11);
    for (const r of RUNTIMES) {
      for (const role of ROLES[r.name]!.filter((x) => ROLE_POLICY[x] === 'review')) expect(accessContractFor(r.provider, config(r, role, 'trusted')), `${r.name} ${role}`).toBe(11);
      expect(accessContractFor(r.provider, config(r, 'edit', 'trusted')), `${r.name} edit`).not.toBe(11);
      expect(accessContractFor(r.provider, config(r, 'review', below(r))), `${r.name} reviewer below Trusted`).not.toBe(11);
    }
    expect(accessCompatibility({ access: 'standard', accessContract: 11, approvals: 'trusted', network: 'on' })).toBeUndefined();
    expect(accessCompatibility({ access: 'standard', accessContract: 12 })).toMatch(/newer version of Lattice Aspect, so this version can.t run it as chosen \(permission rules 12, this version knows up to 11\)/);
  });
});

describe('the owner\'s case: Claude, Review, Standard Local, Trusted, network on', () => {
  const owner: ManagedConfig = { model: 'claude-fixture', policy: 'review', access: 'standard', approvals: 'trusted', network: 'on', trustRuntime: true };
  const spec = (): RuntimeSpec => ({ osId: randomUUID(), actionId: randomUUID(), cwd: WORK, text: 'x', config: owner });

  it('its shell, Edit, Write and web tools are offered, and run without asking', () => {
    const { allowed, required } = claudeTools(spec(), false);
    for (const tool of ['PowerShell', 'Bash', 'Edit', 'Write', 'WebFetch', 'WebSearch', 'Read', 'Grep', 'Glob']) expect(allowed, tool).toContain(tool);
    expect(required).toEqual(expect.arrayContaining(['Edit', 'Write']));
    expect(claudeDisallowed(allowed, false)).not.toEqual(expect.arrayContaining(['PowerShell']));
    expect(claudeDisallowed(allowed, false)).not.toContain('Bash');
    const s = spec();
    expect(claudeToolAllowed(s, 'PowerShell', { command: 'npm test' })).toBeUndefined();
    expect(claudeToolAllowed(s, 'Bash', { command: 'ls' })).toBeUndefined();
    expect(claudeToolAllowed(s, 'Write', { file_path: path.join(WORK, 'out.md'), content: 'hi' })).toBeUndefined();
    expect(claudeToolAllowed(s, 'Edit', { file_path: path.join(WORK, 'notes.txt'), old_string: 'x', new_string: 'y' })).toBeUndefined();
    expect(claudeToolAllowed(s, 'WebFetch', { url: 'https://example.com/', prompt: 'p' })).toBeUndefined();
    for (const [name, input] of [['PowerShell', { command: 'npm test' }], ['Write', { file_path: path.join(WORK, 'out.md'), content: 'hi' }], ['WebSearch', { query: 'q' }]] as const) expect(claudeAutoAllowed(s, name, input), name).toBe(true);
    expect(claudeRunsOpen(s)).toBe(true);
    // what its card and form say of it, and the Tools rows that are not tool groups for Claude
    const card = describeAccess({ provider: 'claude', config: owner, cwd: WORK });
    expect(card).toMatchObject({ allTools: true, writes: [WORK] });
    expect(card.tools).toMatch(/^Read, Grep, Glob, Edit, Write, PowerShell and Bash commands, web fetch and web search/);
    expect(roleNote('review', true)).toMatch(/It's Trusted in Standard Local, so it has every tool anyway/);
    expect(toolRowState('claude', 'shell', owner)).toEqual({ on: true, why: 'Trusted in Standard Local (PowerShell and Bash, every command runs without asking; in the foreground or the background, and Stop ends them)' });
    expect(toolRowState('claude', 'web', owner)).toEqual({ on: true, why: 'its network is On' });
  });

  it('through the service: accepted, stamped 11, and its turn runs with that configuration', async () => {
    const { managed, specs } = service(app());
    const agent = managed.create({ provider: 'claude', title: 'reviewer', idempotencyKey: randomUUID(), config: owner });
    expect(agent.config).toMatchObject({ policy: 'review', approvals: 'trusted', access: 'standard', network: 'on', accessContract: 11 });
    await managed.send(agent.id, { idempotencyKey: randomUUID(), text: 'Review and fix the build.' });
    await waitFor(() => (specs.length === 1 && managed.get(agent.id).execution === 'finished') || undefined, 10_000);
    const tools = claudeTools(specs[0]!, false).allowed;
    for (const tool of ['PowerShell', 'Bash', 'Edit', 'Write', 'WebFetch', 'WebSearch']) expect(tools, tool).toContain(tool);
  }, 60_000);
});

describe('two writers: a Trusted reviewer is treated as a Trusted Codex reviewer always was', () => {
  it('it neither waits for nor holds the folder against a writer, so both write at once; its notes are written and listed as an editor\'s', async () => {
    const h = app(), NOTE = '05 - Timeline/2026-11.md';
    // every turn is held until released, so the editor's is still running when the reviewer's starts
    const { managed, specs, writers, release } = service(h, { hold: true });
    const folder = path.join(h.root, 'shared-work'); fs.mkdirSync(folder);
    h.ctx.store.state.projects.push({ id: 'two-writers', name: 'Two writers', rootPath: folder, archived: false } as never);
    const make = (title: string, c: Partial<ManagedConfig>) => managed.create({ provider: 'claude', title, projectId: 'two-writers', idempotencyKey: randomUUID(), config: { model: `claude-${title}`, access: 'standard', network: 'on', trustRuntime: true, policy: 'workspace', ...c } as ManagedConfig });
    const editor = make('editor', { approvals: 'scoped' }), reviewer = make('reviewer', { policy: 'review', approvals: 'trusted' });
    h.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS);
    // the editor's turn holds the folder's writer lock and keeps running
    await managed.send(editor.id, { idempotencyKey: randomUUID(), text: 'Edit the code.' });
    await waitFor(() => (specs.length === 1 && managed.custody.get(editor.id)?.state !== 'released') || undefined, 10_000);
    // the Trusted reviewer starts beside it in the same folder: no wait for the writer, no hold on the folder
    await managed.send(reviewer.id, { idempotencyKey: randomUUID(), text: 'Review it and fix what you find.' });
    const spec = await waitFor(() => specs.find((s) => s.osId === reviewer.id), 10_000);
    expect(managed.get(editor.id).execution).not.toBe('finished');
    expect(managed.custody.get(editor.id)?.access).toBe('write');
    expect(managed.custody.get(reviewer.id)?.access).toBe('read');
    expect(managed.get(reviewer.id).cwd).toBe(managed.get(editor.id).cwd);
    expect(writers).toEqual([{ cwd: managed.get(editor.id).cwd, writes: true }, { cwd: managed.get(editor.id).cwd, writes: false }]);
    // every tool of its runtime, and the owner's notes handed to it for writing exactly as to a Trusted editor
    expect(claudeTools(spec, false).allowed).toEqual(expect.arrayContaining(['PowerShell', 'Bash', 'Edit', 'Write']));
    expect(spec.vaultWrite).toMatchObject({ path: h.vault });
    expect(spec.text).toBe(`${vaultWriteLine(h.vault)}\n\nReview it and fix what you find.`);
    release();
    await waitFor(() => (managed.get(reviewer.id).execution === 'finished' && managed.get(editor.id).execution === 'finished') || undefined, 10_000);
    // what its turn changed in the notes is listed after it, as its own change (its reported Write named the note)
    const listed = await waitFor(() => h.direct().find((p) => p.targetNotePath === NOTE && p.direct?.during.some((t) => t.actionId === spec.actionId)), 30_000);
    expect(listed).toMatchObject({ status: 'applied', appliedBy: 'direct' });
    expect(h.ctx.trust.agent(managed.get(reviewer.id)).trusted).toBe(true);
    // below Trusted the same reviewer is not handed the notes, and proposes
    const plain = make('plain-reviewer', { policy: 'review', approvals: 'scoped' });
    expect(h.ctx.trust.agent(managed.get(plain.id)).trusted).toBeUndefined();
    expect(h.ctx.trust.writesVaultDirectly(managed.get(plain.id))).toBe(false);
  }, 90_000);
});

describe('words and choices that follow the rule', () => {
  it('the Tools rows that no tick decides show the real state, on or off and why; truly missing tools keep their reasons', () => {
    const claude = (c: Partial<ManagedConfig>) => ({ model: 'm', policy: 'review' as const, access: 'standard' as const, network: 'on' as const, trustRuntime: true as const, ...c });
    expect(toolRowState('claude', 'shell', claude({ approvals: 'scoped' }))).toEqual({ on: false, why: 'its role doesn\'t write and it isn\'t Trusted (Trusted in Standard Local gives every tool in any role)' });
    expect(toolRowState('claude', 'shell', claude({ policy: 'workspace', approvals: 'ask' }))).toMatchObject({ on: true, why: expect.stringMatching(/^Standard Local in a role that writes/) });
    expect(toolRowState('claude', 'shell', { model: 'm', policy: 'workspace', access: 'restricted', network: 'off' })).toEqual({ on: false, why: 'Project Restricted has no shell (Standard Local has one)' });
    expect(toolRowState('claude', 'web', { model: 'm', policy: 'review', access: 'restricted', network: 'off' })).toMatchObject({ on: false, why: expect.stringMatching(/^this agent's network is Off/) });
    expect(toolRowState('claude', 'web', claude({ approvals: 'trusted', network: 'ask' }))).toMatchObject({ on: true, why: expect.stringMatching(/Ask when needed/) });
    // Claude's image generation and computer use are not its to have: their own reasons stay, no state is made up
    expect(toolRowState('claude', 'images', claude({ approvals: 'trusted' }))).toBeUndefined();
    expect(toolRowState('claude', 'computer', claude({ approvals: 'trusted' }))).toBeUndefined();
    // the equivalents on the others
    expect(toolRowState('codex', 'planning', { model: 'm', policy: 'review' })).toEqual({ on: true, why: 'Codex always has its plan tool' });
    expect(toolRowState('codex', 'shell', { model: 'm', policy: 'review', access: 'standard', approvals: 'trusted' })).toMatchObject({ on: true, why: expect.stringMatching(/full access/) });
    expect(toolRowState('antigravity', 'subagents', { model: 'm', policy: 'review', access: 'standard', approvals: 'trusted', network: 'on' })).toMatchObject({ on: true });
    expect(toolRowState('antigravity', 'subagents', { model: 'm', policy: 'review', access: 'standard', approvals: 'scoped', network: 'on' })).toMatchObject({ on: false });
    expect(toolRowState('grok', 'shell', { model: 'm', policy: 'review', approvals: 'trusted' })).toMatchObject({ on: true });
    expect(toolRowState('grok', 'shell', { model: 'm', policy: 'review', approvals: 'ask' })).toMatchObject({ on: false });
    expect(toolRowState('local', 'shell', { model: 'strata:m', policy: 'review', access: 'standard', approvals: 'trusted', network: 'on' })).toMatchObject({ on: true, why: expect.stringMatching(/^the app's command tool/) });
    expect(toolRowState('local', 'shell', { model: 'strata:m', policy: 'review', access: 'standard', approvals: 'scoped', network: 'on' })).toMatchObject({ on: false, why: expect.stringMatching(/^no command tool in a role that doesn't write/) });
  });

  it('a writable location follows the editing tools; narrowing from Trusted keeps it, read only', () => {
    const reviewer: ManagedConfig = { model: 'm', policy: 'review', access: 'standard', approvals: 'trusted', network: 'on', locations: [{ path: 'C:\\Shared\\out', write: true }], trustRuntime: true };
    expect(permissionProblem('claude', reviewer)).toBeUndefined();
    expect(permissionProblem('claude', { ...reviewer, approvals: 'scoped' })).toMatch(/needs a role that writes \(Edit or Test\), or Trusted in Standard Local/);
    const narrowed = fitApprovals('claude', { ...reviewer, access: 'restricted' });
    expect(narrowed.config).toMatchObject({ approvals: 'ask', locations: [{ path: 'C:\\Shared\\out', write: false }] });
    expect(narrowed.dropped).toMatch(/extra folders become read only/);
  });

  it('what changing the role or the approvals widens says what is true', () => {
    const base = { access: 'standard' as const, network: 'on' as const, tools: undefined };
    // a Trusted reviewer moved to Edit gains nothing it did not have
    expect(widens('claude', { ...base, policy: 'review', approvals: 'trusted' }, { ...base, policy: 'workspace', approvals: 'trusted' })).toEqual([]);
    // a reviewer made Trusted gains its shell, Edit and Write, said so
    expect(widens('claude', { ...base, policy: 'review', approvals: 'scoped' }, { ...base, policy: 'review', approvals: 'trusted' })).toEqual(['writes in its folder', 'runs its edits and commands without asking you, and has PowerShell, Bash, Edit and Write though its role doesn\'t write']);
    // an editor made Trusted reads as before
    expect(widens('grok', { ...base, policy: 'workspace' }, { ...base, policy: 'workspace', approvals: 'trusted' })).toEqual(['runs its commands without asking you']);
  });

  it('the Orchestrator\'s line says a Trusted one has every tool; below Trusted what holds it is said as before', () => {
    for (const p of ['claude', 'codex', 'grok', 'antigravity', 'local'] as Backend[]) expect(leadWrites(p, { access: 'standard', approvals: 'trusted' }), p).toMatch(/^Set to Trusted, it has every tool of its runtime in its (Coordinate|Review) role .*so it can write project files/);
    expect(leadWrites('claude', { access: 'standard', approvals: 'scoped' })).toBe('It writes no project files: Lattice Aspect gives its Coordinate role no tool that writes.');
    expect(leadWrites('local', { access: 'restricted', approvals: 'trusted' })).toBe('It writes no project files: Lattice Aspect runs its every tool call, and offers none that writes in Review.');
  });
});
