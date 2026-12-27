import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { afterEach, describe, expect, it } from 'vitest';
import type { AppContext } from '../app.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { acpAnswer, acpScope } from '../agents/managed/acp-turn.js';
import type { RuntimeAdapter, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import { appToolsAsk, appToolsChannel } from '../../shared/runtime-contract.js';
import { leadProblem, ORCHESTRATOR_RUNTIMES, TEAM_RUNTIMES } from '../../shared/teams.js';
import { permissionOptions, permissionProblem, runsTrusted, takesNamedMcp, type AccessMode, type Approvals, type WorkRole } from '../../shared/access.js';
import { LOCAL_MODEL_TOOLS, MEDIA_TOOLS, changesThePc } from '../../shared/local-agent-tools.js';
import { RUNTIME_NAME } from '../../shared/identity.js';
import { LOCAL_RUNTIMES, type LocalRuntime } from '../../shared/local-runtimes.js';
import { WHOLE_VAULT_FOR_AGENTS } from '../../shared/trust.js';
import type { Backend, ManagedAction, ManagedConfig, ManagedSession } from '../../shared/unified.js';
import { submitLikeARuntime, testApp, tmpDir, waitFor } from './helpers.js';

// Every available runtime is exercised against stand-ins.
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch { /* the next one still runs */ } } });

const USER = { kind: 'user' as const };
const FILES = { '00 - Start Here/Home.md': '# Home\n\nneedle-cursor in the shared essentials.\n', '05 - Timeline/2026-11.md': '# November\n\nNot for every agent.\n' };
type Runtime = { name: string; provider: Backend; localRuntime?: LocalRuntime };
const RUNTIMES: Runtime[] = [
  ...(Object.keys(RUNTIME_NAME) as Backend[]).filter((b) => b !== 'local' && b !== 'cursor').map((b) => ({ name: b, provider: b })),
  ...LOCAL_RUNTIMES.map((r) => ({ name: `local:${r}`, provider: 'local' as const, localRuntime: r })),
];
const ROLES: Record<string, WorkRole[]> = { claude: ['review', 'edit', 'test', 'coordinate'], codex: ['review', 'edit', 'test', 'coordinate'] };
const rolesOf = (r: Runtime): WorkRole[] => ROLES[r.name] ?? ['review', 'edit'];
const places = (r: Runtime): Array<{ access: AccessMode; approvals: Approvals }> => (['restricted', 'standard'] as AccessMode[]).flatMap((access) => permissionOptions(r.provider, access, undefined, r.localRuntime).approvals.filter((c) => c.available).map((c) => ({ access, approvals: c.value })));
const names = (ctx: AppContext, s: ManagedSession, scope?: ManagedAction['scope']): string[] => (ctx.agents.managed as unknown as { deps: { hostTools: (s: ManagedSession, a: ManagedAction) => { specs: Array<{ name: string }> } | undefined } }).deps.hostTools(s, { id: randomUUID(), ...(scope ? { scope } : {}) } as ManagedAction)?.specs.map((t) => t.name) ?? [];

describe('the sweep: every runtime, mode, level and role reaches Lattice Aspect\'s tools', () => {
  it('appToolsChannel names a way for every one, every runtime may lead, and the app tools are available at each offered approval level', () => {
    expect([...ORCHESTRATOR_RUNTIMES].sort()).toEqual([...TEAM_RUNTIMES].sort());
    for (const r of RUNTIMES) {
      const offered = places(r);
      expect(offered.length, `${r.name} offers no place at all`).toBeGreaterThan(0);
      for (const p of offered) {
        const config = { ...p, ...(r.localRuntime === 'hermes' ? { localRuntime: 'hermes' as const } : {}) };
        expect(appToolsChannel(r.provider, config), `${r.name} ${p.access} ${p.approvals}`).toMatch(/^(native|bridge)$/);
        expect(leadProblem(r.provider, config), `${r.name} ${p.access}`).toBeUndefined();
        const asks = appToolsAsk(r.provider, config);
        expect(asks, `${r.name} ${p.access} ${p.approvals}`).toBeUndefined();
      }
    }
  });

  it('the owner\'s MCP servers named for an agent reach every runtime in every mode it offers but Project Restricted\'s own denials; Grok and Hermes are handed their definitions by the service', async () => {
    // the rule: every runtime and mode takes them, but Gemini's and Local · Strata's Project Restricted (that mode's own
    // denials, the owner's choice of mode)
    for (const r of RUNTIMES) for (const p of places(r)) {
      const confined = p.access === 'restricted' && (r.provider === 'antigravity' || r.localRuntime === 'strata');
      expect(takesNamedMcp(r.provider, p.access, r.localRuntime), `${r.name} ${p.access}`).toBe(!confined);
      // and the form does not refuse naming one there (Read and act; Read is each runtime's own question)
      if (!confined) expect(permissionProblem(r.provider, { model: 'm', policy: 'review', access: p.access, approvals: p.approvals, network: 'on', trustRuntime: true, mcp: ['docs'], ...(r.localRuntime ? { localRuntime: r.localRuntime } : {}) } as ManagedConfig) ?? '', `${r.name} ${p.access} ${p.approvals}`).not.toMatch(/MCP server|named/i);
    }
    // the service: the definitions read from his configurations for this turn, handed to the runtime's adapter
    const h = testApp(); void h.ctx.rooms.stop();
    const src = tmpDir('aos-named-src-'), sources = { claude: path.join(src, '.claude.json'), codex: path.join(src, 'config.toml'), antigravity: path.join(src, 'mcp_config.json'), grok: path.join(src, 'grok-config.toml') };
    const docs = { type: 'stdio' as const, command: 'docs-mcp.exe', args: ['--root', 'C:\\Notes'], env: { DOCS_KEY: 'named-secret' } };
    fs.writeFileSync(sources.claude, JSON.stringify({ mcpServers: { docs } }));
    const specs: RuntimeSpec[] = [];
    const capture: RuntimeAdapter = { id: 'capture', start(s: RuntimeSpec, sink: RuntimeSink) {
      specs.push(s);
      let finish!: (r: { state: 'finished' | 'failed'; error?: string }) => void;
      const done = new Promise<{ state: 'finished' | 'failed'; error?: string }>((r) => { finish = r; });
      sink.process?.({ pid: 700640, createdAt: '133700000000000640', executable: 'C:\\synthetic\\runtime.exe' });
      const submitted = submitLikeARuntime(sink, (error) => finish({ state: 'failed', error }), () => { sink.identified?.(`native-${s.osId}`); sink.acknowledged(`turn-${s.actionId}`); });
      setTimeout(() => void submitted.then((ok) => { if (ok) finish({ state: 'finished' }); }), 5);
      return { generation: s.generation!, done, exited: done.then(() => undefined), cleanupCause: () => 'cooperative' as const, close: async () => { finish({ state: 'finished' }); }, interrupt: async () => 'fixture' };
    } } as RuntimeAdapter;
    const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { grok: capture, local: capture }, trust: h.ctx.trust, checkWriter: async () => undefined, mcpSources: sources, turnTools: { registry: h.ctx.turnTools } });
    cleanup.push(() => { void managed.shutdown(); managed.detachForQuit(false); });
    const made = [
      managed.create({ provider: 'grok', idempotencyKey: randomUUID(), config: { model: 'grok-4.6', policy: 'review', trustRuntime: true, mcp: ['docs'] } }),
      managed.create({ provider: 'local', idempotencyKey: randomUUID(), config: { model: 'hermes:default', policy: 'review', access: 'standard', network: 'on', localRuntime: 'hermes', trustRuntime: true, mcp: ['docs'] } }),
    ];
    for (const [i, s] of made.entries()) {
      await managed.send(s.id, { idempotencyKey: randomUUID(), text: 'Use docs.' });
      await waitFor(() => (specs.length === i + 1 && managed.get(s.id).execution === 'finished') || undefined, 20_000);
      expect(specs[i]!.mcpServers, s.provider).toEqual({ docs });
    }
  }, 60_000);

  it('approved locations: every runtime takes writable ones in every mode but Gemini\'s Project Restricted (its folder confinement), and read-only ones wherever its reads are limited; Grok and Hermes answer requests in them as in their folder', () => {
    for (const r of RUNTIMES) for (const p of places(r)) {
      const o = permissionOptions(r.provider, p.access, undefined, r.localRuntime), label = `${r.name} ${p.access}`;
      const confined = r.provider === 'antigravity' && p.access === 'restricted';
      expect(o.locations.write, label).toBe(!confined);
      // reads are not limited in Claude's and Codex's Standard Local, so a read-only location adds nothing there
      expect(o.locations.read, label).toBe(!confined && !((r.provider === 'claude' || r.provider === 'codex') && p.access === 'standard'));
    }
    // Grok's and Hermes' requests (acp-turn.ts acpScope, acpAnswer): an edit in a writable location and a read in a read-only
    // one are answered as inside its folder (Within scope); an edit in a read-only one still asks
    const work = tmpDir('aos-acp-scope-'), wr = path.join(work, '..', `${path.basename(work)}-w`), ro = path.join(work, '..', `${path.basename(work)}-r`);
    for (const d of [wr, ro]) fs.mkdirSync(d, { recursive: true });
    const scope = acpScope({ cwd: work, config: { model: 'm', policy: 'workspace', locations: [{ path: wr, write: true }, { path: ro, write: false }], trustRuntime: true } }, true);
    expect(scope).toEqual({ roots: [work, wr], readRoots: [ro] });
    const ask = (kind: string, file: string) => acpAnswer({ approvals: 'scoped', kind, locations: [{ path: file }], ...scope }).answer;
    expect(ask('edit', path.join(wr, 'a.txt'))).toBe('allow');
    expect(ask('read', path.join(ro, 'a.txt'))).toBe('allow');
    expect(ask('edit', path.join(ro, 'a.txt'))).toBe('ask');
    expect(acpScope({ cwd: work, config: { model: 'm', policy: 'review', locations: [{ path: wr, write: true }], trustRuntime: true }, attachmentRoots: [ro] }, false)).toEqual({ roots: [work], readRoots: [wr, ro] });
    expect(permissionProblem('grok', { model: 'm', policy: 'workspace', access: 'standard', approvals: 'scoped', network: 'off', trustRuntime: true, locations: [{ path: wr, write: true }, { path: ro, write: false }] } as ManagedConfig)).toBeUndefined();
    expect(permissionProblem('local', { model: 'hermes:default', policy: 'workspace', access: 'standard', approvals: 'scoped', network: 'on', localRuntime: 'hermes', trustRuntime: true, locations: [{ path: wr, write: true }] } as ManagedConfig)).toBeUndefined();
  });

  it('each is handed exactly the tool sets a Claude agent in the same place is: vault, propose, issues, team, Orchestrator, Image and video, Local models', async () => {
    const h = testApp({ vault: true, vaultFiles: FILES });
    h.config.vault = { ...h.config.vault!, contextPack: false };
    const cwd = path.join(h.root, 'work'); fs.mkdirSync(cwd, { recursive: true });
    // a ComfyUI install added (its files only; nothing runs), so the media tools that need one are handed (2026-11-23)
    const comfy = path.join(h.root, 'ComfyUI_windows_portable');
    for (const [f, text] of [['python_embeded/python.exe', 'not a real python'], ['ComfyUI/main.py', '# stand-in\n'], ['ComfyUI/comfyui_version.py', '__version__ = "0.42.1"\n']] as const) { fs.mkdirSync(path.dirname(path.join(comfy, f)), { recursive: true }); fs.writeFileSync(path.join(comfy, f), text); }
    fs.mkdirSync(path.join(comfy, 'ComfyUI', 'comfy'), { recursive: true });
    expect((await h.ctx.localMedia!.addInstalls({ folder: comfy })).added).toHaveLength(1);
    const at = new Date().toISOString();
    h.ctx.store.state.projects.push({ id: 'aos', name: 'Agentic OS', kind: 'software', description: '', rootPath: cwd, tags: [], archived: false, createdAt: at, updatedAt: at } as never);
    h.ctx.trust.give(USER, WHOLE_VAULT_FOR_AGENTS);
    // one real member of a team, its Orchestrator: every record below keeps its id, so the team tools follow it
    const lead = h.ctx.agents.managed!.create({ provider: 'claude', projectId: 'aos', idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true } });
    const member = h.ctx.agents.managed!.create({ provider: 'claude', projectId: 'aos', idempotencyKey: randomUUID(), config: { model: 'fixture', policy: 'review', trustRuntime: true } });
    const teamId = h.ctx.rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Crew', objective: 'Sweep.', participants: [{ sessionId: lead.id, handle: 'lead' }, { sessionId: member.id, handle: 'member' }], projectId: 'aos' }).team.id;
    h.ctx.rooms.teams.setOrchestrator(teamId, { key: randomUUID(), sessionId: lead.id });
    const as = (base: ManagedSession, r: Runtime, config: Partial<ManagedConfig>): ManagedSession => ({ ...base, provider: r.provider, config: { model: 'fixture', trustRuntime: true, ...config, ...(r.localRuntime === 'hermes' ? { localRuntime: 'hermes' as const } : {}) } as ManagedConfig });
    const sets = (list: string[]) => ({ vault: list.filter((n) => n.startsWith('vault_')), issues: list.filter((n) => n.startsWith('issues_')), team: list.filter((n) => n === 'team_brief'), media: list.filter((n) => n.startsWith('media_')), localModels: list.filter((n) => n.startsWith('local_models_')), orchestrator: list.filter((n) => !/^(vault_|issues_|team_brief$|network_request$|media_|local_models_)/.test(n)) });
    let checked = 0, trusted = 0;
    for (const r of RUNTIMES) for (const p of places(r)) for (const role of rolesOf(r)) {
      const config: Partial<ManagedConfig> = { access: p.access, approvals: p.approvals, role, policy: role === 'edit' || role === 'test' ? 'workspace' : 'review', network: 'on' };
      for (const base of [lead, member]) {
        const mine = names(h.ctx, as(base, r, config), { teamId }), claude = names(h.ctx, as(base, { name: 'claude', provider: 'claude' }, config), { teamId });
        const label = `${r.name} ${p.access} ${p.approvals} ${role} ${base === lead ? 'Orchestrator' : 'teammate'}`;
        // the vault, issue, team and Orchestrator sets are the same as Claude's in the same place; the Image and video and
        // Local models sets follow the one rule (shared/local-agent-tools.ts) for the mode this runtime enforces there
        const { media: _m, localModels: _l, ...shared } = sets(mine), { media: _cm, localModels: _cl, ...claudeShared } = sets(claude);
        expect(shared, label).toEqual(claudeShared);
        expect(sets(mine).vault.length, label).toBeGreaterThanOrEqual(3);
        expect(sets(mine).issues, label).toEqual(['issues_read', 'issues_write']);
        expect(sets(mine).team, label).toEqual(['team_brief']);
        if (base === lead) expect(sets(mine).orchestrator.length, label).toBeGreaterThan(0);
        // Image and video, and Local models (2026-11-23): every tool for a Trusted agent, in every role, on every runtime;
        // below Trusted, the reading ones, and those that change this PC where its permissions do (network on here)
        const pc = changesThePc(r.provider, { ...config, ...(r.localRuntime === 'hermes' ? { localRuntime: 'hermes' as const } : {}) });
        if (runsTrusted(r.provider, { ...config, ...(r.localRuntime === 'hermes' ? { localRuntime: 'hermes' as const } : {}) })) { expect(pc, label).toBe(true); trusted++; }
        expect(sets(mine).media, label).toEqual(pc ? [...MEDIA_TOOLS] : ['media_models']);
        expect(sets(mine).localModels, label).toEqual(pc ? [...LOCAL_MODEL_TOOLS] : ['local_models_status', 'local_models_search', 'local_models_open', 'local_models_compare']);
        checked++;
      }
    }
    // a Trusted place on every runtime, Local by sub-runtime, was walked in every role it has
    expect(trusted).toBeGreaterThanOrEqual(RUNTIMES.length * 2);
    // every runtime walked, in every place it offers (a count, so a row that silently drops out is seen)
    expect(checked).toBe(RUNTIMES.reduce((count, r) => count + places(r).length * rolesOf(r).length * 2, 0));

    // usage parity (2026-11-13 rule): what the bridge serves a Cursor or Gemini turn at tools/list is, byte for byte, what it
    // serves Grok and Local · Hermes in the same place (turn-tool-routes.ts: name, description, JSON Schema), so the new
    // runtimes cost no more per turn in tool definitions than the bridge runtimes before them. Measured and said.
    const listed = (s: ManagedSession, scope: ManagedAction['scope']) => JSON.stringify(((h.ctx.agents.managed as unknown as { deps: { hostTools: (s: ManagedSession, a: ManagedAction) => { specs: Array<{ name: string; description: string; input: z.ZodObject }> } | undefined } }).deps.hostTools(s, { id: randomUUID(), scope } as ManagedAction)?.specs ?? []).map((t) => { const { $schema: _d, ...inputSchema } = z.toJSONSchema(t.input) as Record<string, unknown>; void _d; return { name: t.name, description: t.description, inputSchema }; }));
    const place: Partial<ManagedConfig> = { access: 'standard', approvals: 'scoped', policy: 'review', role: 'review', network: 'on' };
    const sizes: string[] = [];
    for (const [base, who] of [[member, 'teammate'], [lead, 'Orchestrator']] as const) {
      const grok = listed(as(base, { name: 'grok', provider: 'grok' }, place), { teamId });
      for (const r of [{ name: 'antigravity', provider: 'antigravity' as const }, { name: 'antigravity restricted', provider: 'antigravity' as const }, { name: 'local:hermes', provider: 'local' as const, localRuntime: 'hermes' as const }]) {
        const config = r.name === 'antigravity restricted' ? { ...place, access: 'restricted' as const, network: 'off' as const } : place;
        // Gemini held to its folder runs with its network off here, so the two tools that reach Hugging Face (2026-11-23) are
        // not handed to it: the rest is byte for byte Grok's
        const expected = config.network === 'off' ? JSON.stringify((JSON.parse(grok) as Array<{ name: string }>).filter((t) => !['local_models_search', 'local_models_open', 'local_models_compare'].includes(t.name))) : grok;
        expect(listed(as(base, r, config), { teamId }), `${r.name} ${who}`).toBe(expected);
      }
      sizes.push(`${who} ${grok.length} bytes (about ${Math.round(grok.length / 4)} tokens, ${JSON.parse(grok).length} tools)`);
    }
    console.log(`[app tools every runtime] the bridge's tools/list per turn, the same for Grok, Hermes and Gemini in either mode: ${sizes.join('; ')}`);
  }, 60_000);
});
