import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
// What this file checks is how teammates of each runtime reach each other, not the repository observation around each turn.
// That observation is the part a busy PC breaks: two evidence-worker jobs running Git per turn, 0.4 to 1.6 s each (measured
// 2026-11-11, the day this file timed out beside other suites). Here it answers at once that nothing could be observed;
// managed-service and the managed evidence tests cover it. The stand-in CLIs and the stand-in Strata server are still real.
vi.mock('../lib/evidence.js', async original => ({ ...await original<object>(), treeEvidence: async () => undefined, writerRootEvidence: async () => undefined }));
import type { ProcessInspector } from '../agents/managed/custody.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { GrokManagedAdapter } from '../agents/managed/grok.js';
import { LocalManagedAdapter } from '../agents/managed/local.js';
import { OpenCodeManagedAdapter } from '../agents/managed/opencode.js';
import { hostTools } from '../agents/managed/host-tools.js';
import { TOOL_BRIDGE_NAME, TurnToolRegistry } from '../agents/managed/turn-tools.js';
import { openCodeTurnTools } from './fixtures/opencode-turn-tools.js';
import { RoomService } from '../orchestration/rooms.js';
import { DEFAULT_DELEGATION, DELEGATE_RUNTIMES, ORCHESTRATOR_RUNTIMES, TEAM_RUNTIMES } from '../../shared/teams.js';
import type { HostTools, RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { Backend, ManagedConfig, OwnedProcessIdentity } from '../../shared/unified.js';
import { startStandIn, STANDIN_MODEL, type StandIn } from './local-standin.js';
import { call, createApp, submitLikeARuntime, testApp, waitFor } from './helpers.js';

/**
 * Teams of every runtime (2026-11-06, the owner: "setup to add Grok, Cursor, and Local.. the largest problem I wanted to solve
 * was my different agents being able to talk and interact with each other"). Grok, Cursor and Local run on their real
 * adapters against stand-ins (fixtures/fake-grok.cjs and fake-opencode.mjs speaking ACP, fixtures/fake-cursor.cjs speaking
 * stream-json, and the stand-in Strata server); Claude, Codex and Gemini are scripted. No real CLI, server or provider is touched.
 */
const identity: OwnedProcessIdentity = { pid: 700611, createdAt: '133700000000000611', executable: 'C:\\synthetic\\runtime.exe' };
type Step = (tools: HostTools, spec: RuntimeSpec) => Promise<string> | string;
class Scripted implements RuntimeAdapter {
  id = 'all-runtimes-scripted'; received: RuntimeSpec[] = []; private steps = new Map<string, Array<Step | string>>();
  constructor(readonly provider: Backend) {}
  script(sessionId: string, ...steps: Array<Step | string>) { this.steps.set(sessionId, [...(this.steps.get(sessionId) ?? []), ...steps]); }
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    this.received.push(spec);
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(r => { finish = r; }), exited = new Promise<void>(r => { exit = r; });
    sink.process?.(identity);
    // as every real adapter does: submitted after beforeSubmit (the checks that guard input are joined there); the reply
    // waits for that submission
    const submitted = submitLikeARuntime(sink, (error) => { finish({ state: 'failed', error }); exit(); }, () => { sink.identified?.(spec.nativeId ?? `native-${this.provider}-${spec.osId}`); sink.acknowledged(`turn-${spec.actionId}`); });
    setTimeout(() => void (async () => {
      if (!await submitted) return;
      const step = this.steps.get(spec.osId)?.shift() ?? `${this.provider} scripted reply`;
      let reply: string;
      try { reply = typeof step === 'string' ? step : await step(spec.hostTools!, spec); } catch (e) { reply = `script error: ${(e as Error).message}`; }
      sink.event({ kind: 'text', text: reply, nativeTurnId: `turn-${spec.actionId}` }); finish({ state: 'finished' }); exit();
    })(), 5);
    return { generation: spec.generation!, done, exited, cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); exit(); }, interrupt: async () => { finish({ state: 'interrupted' }); exit(); return 'fixture'; } };
  }
}
const FIXTURES = path.join(__dirname, 'fixtures');
const LOCAL_MODEL = `strata:${STANDIN_MODEL}`;
const OPENCODE_MODEL = 'lattice-local-fixture/model';
const CONFIG: Record<Backend, Omit<ManagedConfig, 'policy' | 'trustRuntime'>> = {
  claude: { model: 'claude-fixture' }, codex: { model: 'gpt-fixture' }, antigravity: { model: 'gemini-fixture' },
  grok: { model: 'grok-4.6' }, cursor: { model: 'gpt-5', network: 'on' }, opencode: { model: OPENCODE_MODEL, localEndpoint: 'fixture', access: 'standard', network: 'on', approvals: 'ask' }, local: { model: LOCAL_MODEL, access: 'restricted' },
};

let standin: StandIn;
beforeAll(async () => { standin = await startStandIn(); });
afterAll(async () => { await standin?.close(); });
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

function fixture(includeMemberTools = false) {
  const h = testApp(); void h.ctx.rooms.stop();
  h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
  h.config.local = { ...h.config.local, endpoints: [{ id: 'fixture', label: 'Fixture', baseUrl: 'http://127.0.0.1:8999/v1', healthPath: '/v1/models', startTimeoutSec: 5 }] };
  const cwd = path.join(h.root, 'work'); fs.mkdirSync(cwd); h.ctx.store.state.projects.push({ id: 'mix-project', name: 'Mixed project', rootPath: cwd, archived: false } as any);
  const fakeRoot = path.join(h.root, 'stand-ins'); fs.mkdirSync(fakeRoot);
  const env = { ...process.env, AOS_FIXTURE_ROOT: fakeRoot };
  const claude = new Scripted('claude'), codex = new Scripted('codex'), antigravity = new Scripted('antigravity');
  const opencodeProfile = path.join(h.root, 'opencode-profile'); fs.mkdirSync(opencodeProfile);
  const adapters: Record<string, RuntimeAdapter> = {
    claude, codex, antigravity,
    grok: new GrokManagedAdapter({ path: process.execPath, prefixArgs: [path.join(FIXTURES, 'fake-grok.cjs')], needsShell: false }, env, path.join(fakeRoot, 'home')),
    opencode: new OpenCodeManagedAdapter({
      bin: { path: process.execPath, prefixArgs: [path.join(FIXTURES, 'fake-opencode.mjs')], needsShell: false, identityFiles: [path.join(FIXTURES, 'fake-opencode.mjs')] },
      env: { PATH: process.env.PATH, PATHEXT: process.env.PATHEXT, SYSTEMROOT: process.env.SYSTEMROOT, WINDIR: process.env.WINDIR, COMSPEC: process.env.COMSPEC },
      privateProfile: { path: opencodeProfile, root: h.root, owned: true }, privateRoom: true, testOnlyLauncher: true, conformanceFixture: true,
      localRoute: { providerId: 'lattice-local-fixture', modelId: 'model', baseUrl: 'http://127.0.0.1:8999/v1' },
    }),
    local: new LocalManagedAdapter({ url: standin.url, keyEnv: 'AOS_TEST_NO_KEY', dataDir: h.config.dataDir }),
  };
  const held: { rooms?: RoomService } = {};
  const registry = new TurnToolRegistry(); let bridgeUrl = 'http://127.0.0.1:9';
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters, hostTools: (s, a) => { const t = held.rooms ? [...held.rooms.teams.orchestratorTools(s, a), ...(includeMemberTools ? held.rooms.teams.memberTools(s, a) : [])] : []; return t.length ? hostTools(t) : undefined; }, turnTools: { registry, url: () => bridgeUrl }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
  h.ctx.agents.managed = managed;
  // addressed floor, as teams.test.ts: one reply per addressed message (the open floor, 2026-11-07, lets members answer each other)
  const rooms = held.rooms = new RoomService({ floor: 'addressed', dataDir: path.join(h.root, 'rooms-data'), managed, drafts: h.ctx.drafts, files: h.ctx.files, notes: h.ctx.notes, projects: () => h.ctx.store.state.projects, custodyWaitMs: 1500 });
  rooms.start();
  (h.ctx as { rooms: RoomService }).rooms = rooms;
  cleanup.push(async () => { await rooms.stop(); await managed.shutdown(); managed.detachForQuit(false); });
  const make = (provider: Backend, title: string, role: 'review' | 'edit' | 'coordinate' = 'review') => managed.create({ provider, title, projectId: 'mix-project', idempotencyKey: randomUUID(), config: { ...CONFIG[provider], policy: role === 'edit' ? 'workspace' : 'review', ...(role === 'coordinate' ? { role } : {}), trustRuntime: true } });
  const page = { origin: 'http://127.0.0.1:4871', 'x-agentic-os-approval': h.ctx.orchestration.approvalToken };
  // the routes hold the room service they were registered with: an app built after the swap reaches this fixture's
  const app = createApp(h.ctx);
  const bridge = async () => {
    const bound = await openCodeTurnTools(registry);
    bridgeUrl = 'http://127.0.0.1:' + bound.port;
    return bound.close;
  };
  return { h, fakeRoot, managed, rooms, claude, codex, antigravity, make, bridge, page, api: (method: string, url: string, body?: unknown) => call(app, method, url, body, page) };
}
const texts = (f: ReturnType<typeof fixture>, roomId: string, author: string) => f.rooms.snapshot(roomId).messages.filter(m => m.author === author).map(m => m.text);

describe('teams of every runtime', () => {
  it('the shared lists: seven teammate runtimes, seven an Orchestrator may create, seven that may lead (OpenCode included)', () => {
    expect([...TEAM_RUNTIMES].sort()).toEqual(['antigravity', 'claude', 'codex', 'grok', 'local', 'opencode']);
    expect(DELEGATE_RUNTIMES).toEqual(TEAM_RUNTIMES);
    expect(ORCHESTRATOR_RUNTIMES).toEqual(['claude', 'codex', 'antigravity', 'grok', 'opencode', 'local']);
    expect([...DEFAULT_DELEGATION.agents.providers].sort()).toEqual([...TEAM_RUNTIMES].sort());
  });

  it('the team routes take every runtime as a participant: create, add, update, and the card says what each cannot do', async () => {
    const f = fixture();
    const [codex, claude, gemini, grok, opencode, local] = (['codex', 'claude', 'antigravity', 'grok', 'opencode', 'local'] as const).map(p => f.make(p, `Mixed · ${p}`, p === 'codex' ? 'edit' : 'review'));
    const created = await f.api('POST', '/api/teams', { idempotencyKey: randomUUID(), name: 'Six runtimes', objective: 'Every runtime on one team.', participants: [codex, claude, gemini, grok, opencode].map((s, i) => ({ sessionId: s!.id, handle: ['kepler', 'orion', 'nebula', 'vega', 'opencode'][i] })) });
    expect(created.status, JSON.stringify(created.json)).toBe(200);
    const teamId = created.json.team.id as string;
    // a Local teammate joins through the add-teammate route
    const added = await f.api('POST', `/api/teams/${teamId}/participants`, { sessionId: local!.id, handle: 'strata', role: 'Reviewer' });
    expect(added.status, JSON.stringify(added.json)).toBe(200);
    const roster = added.json.participants as Array<{ id: string; handle: string; provider: Backend; limit?: string; available: boolean }>;
    expect(roster.map(p => [p.handle, p.provider])).toEqual([['kepler', 'codex'], ['orion', 'claude'], ['nebula', 'antigravity'], ['vega', 'grok'], ['opencode', 'opencode'], ['strata', 'local']]);
    expect(roster.filter(p => !p.available).map(p => [p.handle, (p as { detail?: string }).detail])).toEqual([]);
    const limit = Object.fromEntries(roster.map(p => [p.handle, p.limit]));
    expect(limit.kepler).toBeUndefined(); expect(limit.orion).toBeUndefined();
    expect(limit.vega).toMatch(/Standard Local only on Windows/);
    expect(limit.opencode).toMatch(/Standard Local.*Network On/i);
    expect(limit.strata).toMatch(/only Lattice Aspect's file tools in its folder/);
    expect(limit.nebula).toMatch(/^Gemini in Project Restricted has no shell or web tools and no MCP server but Lattice Aspect's own tool bridge/);
    // the participant routes work on each new runtime
    const vega = roster.find(p => p.handle === 'vega')!, strata = roster.find(p => p.handle === 'strata')!;
    const renamed = await f.api('PATCH', `/api/teams/${teamId}/participants/${vega.id}`, { handle: 'vega-2', role: 'Second reader', paused: true });
    expect(renamed.status, JSON.stringify(renamed.json)).toBe(200);
    expect(renamed.json.participants.find((p: { id: string }) => p.id === vega.id)).toMatchObject({ handle: 'vega-2', role: 'Second reader', state: 'paused' });
    expect((await f.api('PATCH', `/api/teams/${teamId}/participants/${vega.id}`, { paused: false })).status).toBe(200);
    expect((await f.api('POST', `/api/teams/${teamId}/participants/${strata.id}/remove`)).status).toBe(200);
    expect((await f.api('POST', `/api/teams/${teamId}/participants`, { sessionId: local!.id, handle: 'strata' })).json.participants.find((p: { handle: string }) => p.handle === 'strata')).toMatchObject({ provider: 'local', state: 'available' });
    // the team conversation knows each of them by handle
    const room = f.rooms.snapshot(created.json.team.conversations[0]);
    expect(room.room.participants.filter(p => !p.removedAt).map(p => p.provider).sort()).toEqual(['antigravity', 'claude', 'codex', 'grok', 'local', 'opencode']);
  }, 30000);

  it('an OpenCode Orchestrator gets the real turn-scoped MCP bridge and keeps its native fixture/model identity', async () => {
    const f = fixture(true);
    f.h.config.appRoot = path.resolve(__dirname, '..', '..');
    const agent = f.make('opencode', 'OpenCode', 'coordinate');
    const team = f.rooms.teams.create({ idempotencyKey: randomUUID(), name: 'OpenCode bridge', objective: 'Check OpenCode MCP handoff.', participants: [{ sessionId: agent.id, handle: 'opencode' }] });
    f.rooms.teams.setOrchestrator(team.team.id, { key: randomUUID(), sessionId: agent.id, handle: 'opencode' });
    const closeBridge = await f.bridge();
    try {
      await f.managed.send(agent.id, { idempotencyKey: randomUUID(), text: '[bridge] Check the team status.' });
      await waitFor(() => f.managed.get(agent.id).execution === 'finished' || undefined, 20_000);
      expect(f.managed.snapshot(agent.id).requests).toHaveLength(0);
      const calls = fs.readFileSync(path.join(path.dirname(agent.cwd), 'opencode-calls.jsonl'), 'utf8').trim().split(/\r?\n/).filter(Boolean).map(line => JSON.parse(line));
      // The registered turn bridge is configured privately with Code Mode off; session/new carries owner MCPs only.
      expect(calls.find(call => call.new)?.new).toMatchObject({ mcpServers: [] });
      expect(calls.find(call => call.bridgePermission)?.bridgePermission).toEqual({ outcome: { outcome: 'selected', optionId: 'once' } });
      expect(calls.find(call => call.bridgeCall)?.bridgeCall).toMatchObject({ tool: 'team_brief', listed: expect.arrayContaining(['team_brief']), isError: false });
      expect(f.managed.get(agent.id)).toMatchObject({ provider: 'opencode', config: { model: OPENCODE_MODEL, localEndpoint: 'fixture', access: 'standard', network: 'on', approvals: 'ask' } });
      expect(f.managed.get(agent.id).effective?.runtime).toMatchObject({ mcpServers: [TOOL_BRIDGE_NAME], model: OPENCODE_MODEL, approvals: 'ask' });
    } finally { await closeBridge(); }
  }, 30_000);

  it('a team of Grok, Local and Codex: each answers a team message through its own adapter, and the next message carries the others\' replies', async () => {
    const f = fixture();
    const grok = f.make('grok', 'Vega'), local = f.make('local', 'Strata'), codex = f.make('codex', 'Kepler');
    const snap = f.rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Mixed crew', objective: 'Talk to each other.', participants: [{ sessionId: grok.id, handle: 'vega' }, { sessionId: local.id, handle: 'strata' }, { sessionId: codex.id, handle: 'kepler' }] });
    const roomId = snap.team.conversations[0]!, ids = Object.fromEntries(snap.participants.map(p => [p.handle, p.id]));
    f.codex.script(codex.id, 'Kepler here: the plan looks sound.', 'Kepler again: I read what Vega and Strata said.');
    f.rooms.send(roomId, { idempotencyKey: randomUUID(), text: '@all Say hello to the team.' });
    try { await waitFor(() => ['vega', 'strata', 'kepler'].every(h => texts(f, roomId, ids[h]!).length === 1) || undefined, 30000); } catch (e) { console.log(JSON.stringify({ messages: f.rooms.snapshot(roomId).messages.map(m => [m.author, m.text.slice(0, 200)]), people: f.rooms.teams.snapshot(snap.team.id).participants.map(p => [p.handle, p.state, p.detail, p.execution]), errs: [grok, local].map(s => [f.managed.get(s.id).execution, f.managed.get(s.id).error, f.managed.snapshot(s.id).events.slice(-4).map(e => [e.kind, e.text.slice(0, 200)])]) }, null, 1)); throw e; }
    expect(texts(f, roomId, ids.vega!)[0]).toMatch(/^Grok stand-in:\s+turn 1 heard \d+ characters\.$/);
    expect(texts(f, roomId, ids.strata!)[0]!.length).toBeGreaterThan(0);
    expect(texts(f, roomId, ids.kepler!)[0]).toBe('Kepler here: the plan looks sound.');
    // every member received the same framed team delivery (who it is, who it works with, the user's message quoted)
    for (const [s, handle] of [[grok, 'vega'], [local, 'strata'], [codex, 'kepler']] as const) {
      const first = f.managed.snapshot(s.id).actions.find(a => a.kind === 'send')!;
      expect(first.text).toContain(`you are @${handle}`);
      expect(first.text).toContain('Say hello to the team.');
    }
    await waitFor(() => !f.rooms.teams.snapshot(snap.team.id).busy || undefined, 20000);
    // the second message: each member's delivery quotes what the others answered since its last turn
    f.rooms.send(roomId, { idempotencyKey: randomUUID(), text: '@all Answer what the others said.' });
    try { await waitFor(() => ['vega', 'strata', 'kepler'].every(h => texts(f, roomId, ids[h]!).length === 2) || undefined, 30000); } catch (e) { console.log(JSON.stringify({ messages: f.rooms.snapshot(roomId).messages.map(m => [m.author, m.text.slice(0, 200)]), people: f.rooms.teams.snapshot(snap.team.id).participants.map(p => [p.handle, p.state, p.detail, p.execution]), errs: [grok, local].map(s => [f.managed.get(s.id).execution, f.managed.get(s.id).error, f.managed.snapshot(s.id).events.slice(-4).map(e => [e.kind, e.text.slice(0, 200)])]) }, null, 1)); throw e; }
    expect(texts(f, roomId, ids.vega!)[1]).toMatch(/^Grok stand-in:\s+turn 2 heard/);
    // teammates are delivered in turn, so a reply that landed before a member's first turn reached it then, and one that
    // landed after, with its second: either way each member has heard the others (timing decides which delivery)
    const heard = (id: string) => f.managed.snapshot(id).actions.filter(a => a.kind === 'send').slice(0, 2).map(a => a.text ?? '').join('\n');
    expect(heard(grok.id)).toContain('Kepler here: the plan looks sound.');
    expect(heard(codex.id)).toMatch(/Grok stand-in:[\s>]+turn 1/);
    // each runtime continued its own saved conversation (one native identity per member)
    for (const s of [grok, local]) expect(f.managed.get(s.id).binding.nativeId).toBeTruthy();
    // the team card shows what each adapter confirmed before input
    const verified = Object.fromEntries(f.rooms.teams.snapshot(snap.team.id).participants.map(p => [p.handle, p.verified?.detail ?? '']));
    expect(verified.vega).toBe('Grok\'s ACP session confirmed before input: started in plan mode, it reported default (never always-approve); every edit and command waits for you; review: anything but reading and searching is refused; web search, fetch and MCP denied; not confined to its folder on Windows');
    expect(verified.strata).toMatch(new RegExp(`^Local · Strata confirmed before input: ${STANDIN_MODEL} listed on 127\\.0\\.0\\.1:\\d+; list_files, read_file, search_files run by Lattice Aspect in its folder only; no shell, no network; review: no write tools$`));
  }, 60000);

  it('delegation: the Orchestrator creates Grok and Cursor subordinates within its envelope, and a Grok subordinate answers its task', async () => {
    const f = fixture();
    const lead = f.make('claude', 'Lead', 'coordinate'), builder = f.make('codex', 'Builder', 'edit');
    const snap = f.rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Delegating team', objective: 'Grow the team.', participants: [{ sessionId: builder.id, handle: 'builder', role: 'Implementer' }] });
    const teamId = snap.team.id;
    // a narrow envelope first: Project Restricted, network off
    f.rooms.teams.setOrchestrator(teamId, { key: randomUUID(), sessionId: lead.id, handle: 'lead', scope: { agents: { max: 3, providers: ['grok'] }, envelope: { policy: 'review', access: 'restricted', network: 'off' } } });
    const results: Array<{ name: string; success: boolean; text: string }> = [];
    const use = async (tools: HostTools, name: string, input: unknown) => { const r = await tools.call(name, input, { callId: randomUUID() }); results.push({ name, ...r }); return r; };
    f.claude.script(lead.id, async (tools) => {
      await use(tools, 'create_agent', { provider: 'grok', model: 'grok-4.6', handle: 'vega', title: 'Reader', role: 'review' });
      await use(tools, 'create_agent', { provider: 'local', model: LOCAL_MODEL, handle: 'strata', title: 'Reader', role: 'review' });
      return 'Tried.';
    });
    f.rooms.teams.startRun(teamId, { key: randomUUID(), mode: 'orchestrated' });
    await waitFor(() => results.length === 2 || undefined, 15000);
    expect(results[0]).toMatchObject({ success: false, text: expect.stringContaining('Standard Local (envelope: Project Restricted)') });
    expect(results[1]).toMatchObject({ success: false, text: expect.stringContaining('allows new agents on grok only') });
    await waitFor(() => !f.rooms.teams.snapshot(teamId).busy || undefined, 15000);
    f.rooms.teams.stopRun(teamId);
    // the user widens it to Standard Local: Grok fits, Cursor's unconfined network is still beyond "network off"
    f.rooms.teams.updateDelegation(teamId, { envelope: { policy: 'review', access: 'standard', network: 'off' } });
    // its spending cap (2026-11-13): a model it may give is the owner's own default for that runtime, here what each CLI's
    // own list marks (Grok's "(default)", Cursor's "(current)"), read with the catalog as New agent reads it
    expect((await f.managed.catalog('grok')).defaults?.model).toBe('grok-4.6');
    const tools = hostTools(f.rooms.teams.orchestratorTools(f.managed.get(lead.id)));
    f.rooms.teams.startRun(teamId, { key: randomUUID(), mode: 'orchestrated' });
    const made = await tools.call('create_agent', { provider: 'grok', model: 'grok-4.6', handle: 'vega', title: 'Reader', role: 'review' }, { callId: randomUUID() });
    expect(made, made.text).toMatchObject({ success: true, text: expect.stringContaining('Created @vega (Grok grok-4.6, review)') });
    f.rooms.teams.updateDelegation(teamId, { envelope: { policy: 'review', access: 'standard', network: 'on' } });
    // a model no one here runs and the owner's CLI does not use is his to approve; its own default needs no one
    let s = f.rooms.teams.snapshot(teamId);
    const vega = s.participants.find(p => p.handle === 'vega')!;
    expect(vega).toMatchObject({ provider: 'grok', createdBy: expect.any(String), reportsTo: expect.any(String) });
    // a Grok subordinate takes a task like any teammate: its stand-in receives the assignment and its reply lands
    const fresh = hostTools(f.rooms.teams.orchestratorTools(f.managed.get(lead.id)));
    expect((await fresh.call('create_task', { title: 'Read the README', owner: 'vega', kind: 'review' }, { callId: randomUUID() })).success).toBe(true);
    const started = await fresh.call('start_task', { task: 'T1' }, { callId: randomUUID() });
    expect(started, started.text).toMatchObject({ success: true });
    await waitFor(() => texts(f, s.team.conversations[0]!, vega.id).length === 1 || undefined, 20000);
    expect(texts(f, s.team.conversations[0]!, vega.id)[0]).toMatch(/^Grok stand-in:\s+turn 1 heard \d+ characters\.$/);
    expect(f.managed.snapshot(vega.sessionId).actions.find(a => a.kind === 'send')!.text).toContain('Your assignment now (task T1');
    s = f.rooms.teams.snapshot(teamId);
    expect(s.activity.map(a => a.text).join('\n')).toMatch(/created @vega \(Reader, Grok · grok-4\.6, review, network off\) within its envelope/);
  }, 60000);

  it('who may lead (package 3.3; every runtime since 2026-11-20): Cursor, Gemini in Project Restricted, Grok and Local lead; the delegation route takes the six runtimes and nothing else', async () => {
    const f = fixture();
    const builder = f.make('codex', 'Builder', 'edit');
    const team = f.rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Lead check', objective: 'Who leads.', participants: [{ sessionId: builder.id, handle: 'builder' }] }).team.id;
    // Cursor, Gemini (Project Restricted here) and Grok through the tool bridge, Local · Strata because Agentic OS runs its
    // every tool call: they lead, then step down
    for (const p of ['antigravity', 'grok', 'local'] as const) {
      const s = f.make(p, `Lead · ${p}`);
      expect(f.rooms.teams.setOrchestrator(team, { key: randomUUID(), sessionId: s.id }).team.orchestrator, p).toBeDefined();
      f.rooms.teams.removeOrchestrator(team);
    }
    const lead = f.make('claude', 'Lead', 'coordinate');
    const set = await f.api('POST', `/api/teams/${team}/orchestrator`, { key: randomUUID(), sessionId: lead.id, handle: 'lead', scope: { agents: { max: 2, providers: ['grok', 'local', 'antigravity', 'claude', 'codex'] } } });
    expect(set.status, JSON.stringify(set.json)).toBe(200);
    expect(set.json.team.orchestrator.scope.agents.providers).toEqual(['grok', 'local', 'antigravity', 'claude', 'codex']);
    expect((await f.api('PATCH', `/api/teams/${team}/orchestrator`, { scope: { agents: { providers: ['hermes'] } } })).status).toBe(400);
    const narrowed = await f.api('PATCH', `/api/teams/${team}/orchestrator`, { scope: { agents: { max: 1, providers: ['local', 'local'] } } });
    expect(narrowed.json.team.orchestrator.scope.agents.providers).toEqual(['local']);
  }, 30000);

  // the owner, 2026-11-08. Nova (Grok Bot, through the MCP gateway) leads
  // exactly as Aura does, its delegation scope takes the same six runtimes, and it is never a row in the roster.
  it('Nova leads only as an external Orchestrator, never as a teammate', async () => {
    const f = fixture();
    const builder = f.make('codex', 'Builder', 'edit');
    const team = f.rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Nova leads', objective: 'Nova directs.', participants: [{ sessionId: builder.id, handle: 'builder' }] }).team.id;
    expect((await f.api('POST', `/api/teams/${team}/participants`, { sessionId: 'nova', handle: 'nova' })).status).toBe(400);
    const set = await f.api('POST', `/api/teams/${team}/orchestrator/external`, { key: randomUUID(), agent: 'nova', scope: { agents: { max: 1, providers: ['grok'] } } });
    expect(set.status, JSON.stringify(set.json)).toBe(200);
    expect(set.json.team.orchestrator).toMatchObject({ participantId: 'xnova', external: { id: 'nova', name: 'Nova', platform: 'Grok Bot' } });
    expect(set.json.team.orchestrator.scope.agents.providers).toEqual(['grok']);
    expect(set.json.participants.map((p: { handle: string }) => p.handle)).toEqual(['builder']);
    expect((await f.api('POST', `/api/teams/${team}/orchestrator/external`, { key: randomUUID(), agent: 'aura' })).status).toBe(409);
    expect((await f.api('POST', `/api/teams/${team}/orchestrator/external`, { key: randomUUID(), agent: 'grok' })).status).toBe(400);
  }, 30000);
});
