import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('HOST PROCESS ACCESS FORBIDDEN IN TEAM FIXTURES'); } }));
vi.mock('../providers/common.js', async original => ({ ...await original<object>(), endOwnedChild: () => { throw Error('BARE PID TERMINATION FORBIDDEN'); } }));
import type { ProcessInspector } from '../agents/managed/custody.js';
import { ManagedSessions } from '../agents/managed/service.js';
import { RoomService, type RoomState } from '../orchestration/rooms.js';
import { createRoomStorage } from '../orchestration/rooms-storage.js';
import { hostTools } from '../agents/managed/host-tools.js';
import type { HostTools, RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../agents/managed/contract.js';
import type { Backend, OwnedProcessIdentity } from '../../shared/unified.js';
import { call, createApp, ownerAct, submitLikeARuntime, testApp, waitFor } from './helpers.js';

/**
 * The Orchestrator (2026-10-11): a scripted Orchestrator calls the real tools; scripted subordinates reply. It plans,
 * starts independent work in parallel, processes a result into a review, keeps independent work moving while one task is
 * blocked, and cannot grant itself anything, direct itself, or bypass the user.
 */
const identity: OwnedProcessIdentity = { pid: 700501, createdAt: '133700000000000501', executable: 'C:\\synthetic\\runtime.exe' };
type Step = (tools: HostTools, spec: RuntimeSpec) => Promise<string> | string;
class Scripted implements RuntimeAdapter {
  id = 'orch-scripted'; received: RuntimeSpec[] = []; hold = new Set<string>(); private held: Array<{ session: string; run: () => void }> = [];
  private steps = new Map<string, Array<Step | string>>();
  constructor(readonly provider: Backend) {}
  script(sessionId: string, ...steps: Array<Step | string>) { this.steps.set(sessionId, [...(this.steps.get(sessionId) ?? []), ...steps]); }
  texts(sessionId: string) { return this.received.filter(s => s.osId === sessionId).map(s => s.text); }
  release(sessionId: string) { for (const h of this.held.filter(x => x.session === sessionId)) h.run(); this.held = this.held.filter(x => x.session !== sessionId); }
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    this.received.push(spec);
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>(r => { finish = r; }), exited = new Promise<void>(r => { exit = r; });
    sink.process?.(identity);
    // as every real adapter does: submitted after beforeSubmit (the checks that guard input are joined there); the reply
    // waits for that submission
    const submitted = submitLikeARuntime(sink, (error) => { finish({ state: 'failed', error }); exit(); }, () => { sink.identified?.(spec.nativeId ?? `native-${this.provider}-${spec.osId}`); sink.acknowledged(`turn-${spec.actionId}`); });
    const run = () => void (async () => {
      if (!await submitted) return;
      const step = this.steps.get(spec.osId)?.shift() ?? `${this.provider} reply`;
      let reply: string;
      try { reply = typeof step === 'string' ? step : await step(spec.hostTools!, spec); } catch (e) { reply = `script error: ${(e as Error).message}`; }
      sink.event({ kind: 'text', text: reply, nativeTurnId: `turn-${spec.actionId}` }); finish({ state: 'finished' }); exit();
    })();
    if (this.hold.has(spec.osId)) this.held.push({ session: spec.osId, run }); else setTimeout(run, 5);
    return { generation: spec.generation!, done, exited, cleanupCause: () => 'cooperative', close: async () => { finish({ state: 'unknown' }); exit(); }, interrupt: async () => { finish({ state: 'interrupted' }); exit(); return 'fixture'; } };
  }
}
const block = (...actions: unknown[]) => `\n\n\`\`\`agentic-os-actions\n${JSON.stringify(actions)}\n\`\`\``;
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanup.splice(0)) await close(); });

function fixture() {
  const h = testApp(); void h.ctx.rooms.stop();
  h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
  const cwd = path.join(h.root, 'work'); fs.mkdirSync(cwd); h.ctx.store.state.projects.push({ id: 'orch-project', name: 'Orch project', rootPath: cwd, archived: false } as any);
  const claude = new Scripted('claude'), codex = new Scripted('codex');
  let rooms!: RoomService;
  // A stand-in user configuration with one MCP server, so nothing here reads the real one (2026-10-13).
  const mcpDir = path.join(h.root, 'mcp-config'); fs.mkdirSync(mcpDir);
  fs.writeFileSync(path.join(mcpDir, '.claude.json'), JSON.stringify({ mcpServers: { maya: { type: 'stdio', command: 'python' } } })); fs.writeFileSync(path.join(mcpDir, 'config.toml'), '');
  const managed = new ManagedSessions({ config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes, adapters: { claude, codex }, mcpSources: { claude: path.join(mcpDir, '.claude.json'), codex: path.join(mcpDir, 'config.toml') }, hostTools: (s, a) => { const t = rooms?.teams.orchestratorTools(s, a) ?? []; return t.length ? hostTools(t) : undefined; }, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector });
  h.ctx.agents.managed = managed;
  const make = (provider: Backend, title: string, role: 'review' | 'edit' | 'coordinate') => managed.create({ provider, title, projectId: 'orch-project', idempotencyKey: randomUUID(), config: { model: provider === 'codex' ? 'gpt-fixture' : 'claude-fixture', policy: role === 'edit' ? 'workspace' : 'review', role, trustRuntime: true } });
  const lead = make('claude', 'Lead', 'coordinate'), builder = make('codex', 'Builder', 'edit'), researcher = make('codex', 'Researcher', 'review'), reviewer = make('claude', 'Reviewer', 'review');
  // the Orchestrator runs at high reasoning itself, so the efforts it gives here are within its spending cap (2026-11-13)
  managed.configure(lead.id, lead.configVersion, { ...lead.config, effort: 'high' }, true);
  const dataDir = path.join(h.root, 'rooms-data');
  const open = () => { rooms = new RoomService({ floor: 'addressed', dataDir, managed, drafts: h.ctx.drafts, files: h.ctx.files, notes: h.ctx.notes, projects: () => h.ctx.store.state.projects, custodyWaitMs: 1500 }); rooms.start(); return rooms; };
  open();
  cleanup.push(async () => { await rooms.stop(); await managed.shutdown(); managed.detachForQuit(false); });
  const snap = rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Orchestrated team', objective: 'Ship multiply with a review; research the docs in parallel.', participants: [{ sessionId: builder.id, handle: 'builder', role: 'Implementer' }, { sessionId: researcher.id, handle: 'researcher', role: 'Researcher' }, { sessionId: reviewer.id, handle: 'reviewer', role: 'Reviewer' }] });
  return {
    h, managed, claude, codex, lead, builder, researcher, reviewer, teamId: snap.team.id,
    get rooms() { return rooms; },
    snap: () => rooms.teams.snapshot(snap.team.id),
    stored: () => createRoomStorage({ dataDir }).load().state,
    saveStored: (state: RoomState) => createRoomStorage({ dataDir }).save(state),
    restart: async (beforeOpen?: (file: string) => void) => { await rooms.stop(); beforeOpen?.(path.join(dataDir, 'rooms', 'rooms.json')); return open(); },
  };
}

it('supervises subordinates: plans, runs independent work in parallel, turns a result into a review, and keeps going while one task is blocked', async () => {
  const f = fixture();
  const answers: Record<string, string> = {};
  const call = async (tools: HostTools, name: string, input: unknown) => { const r = await tools.call(name, input, { callId: randomUUID() }); answers[name] = r.text; return r; };
  // Kickoff: plan three tasks, start the two independent ones at once, and get refused for what is out of bounds.
  f.claude.script(f.lead.id, async (tools) => {
    expect((await call(tools, 'team_status', {})).text).toContain('@builder');
    await call(tools, 'create_task', { title: 'Add multiply(a, b)', owner: 'builder', kind: 'implement', acceptance: ['multiply(3, 4) is 12'] });
    await call(tools, 'create_task', { title: 'Find the docs for the test runner', owner: 'researcher' });
    await call(tools, 'create_task', { title: 'Release notes', owner: 'builder', depends_on: ['T1'] });
    expect((await call(tools, 'start_task', { task: 'T1' })).success).toBe(true);
    expect((await call(tools, 'start_task', { task: 'T2' })).success).toBe(true);
    const early = await call(tools, 'start_task', { task: 'T3' });
    expect(early).toMatchObject({ success: false, text: expect.stringContaining('depends on T1') });
    expect(await call(tools, 'create_task', { title: 'Do it myself', owner: 'lead' })).toMatchObject({ success: false, text: expect.stringContaining('cannot direct yourself') });
    // Beyond its envelope (network off): a request to the user, not a change.
    expect(await call(tools, 'configure_agent', { agent: 'researcher', network: 'on' })).toMatchObject({ success: true, text: expect.stringContaining('Asked the user') });
    await call(tools, 'report', { summary: 'T1 and T2 started in parallel; T3 waits for T1.' });
    return 'Work is underway.';
  });
  f.codex.hold.add(f.builder.id); f.codex.hold.add(f.researcher.id);
  f.codex.script(f.builder.id, `multiply added.${block({ action: 'complete', task: 'T1', summary: 'multiply exported', files: ['arithmetic.js'] })}`);
  // The researcher is blocked, and tries to hand its task to the Orchestrator (refused: it takes no tasks).
  f.codex.script(f.researcher.id, `I need the network for the docs.${block({ action: 'blocked', task: 'T2', reason: 'Needs network access to read the docs' }, { action: 'handoff', task: 'T2', to: 'lead' })}`);
  // Wake 1: route T1 to review (started at once), and keep independent work moving while T2 is blocked.
  f.claude.script(f.lead.id, async (tools, spec) => {
    expect(spec.text).toContain('Since your last turn:');
    expect(spec.text).not.toContain('omitted'); // Herdr H2: a digest of 30 or fewer is unchanged
    expect(spec.text).toMatch(/@builder finished its turn on T1 .* is now done/);
    expect(spec.text).toMatch(/@researcher finished its turn on T2 .* is now blocked/);
    expect((await call(tools, 'request_review', { task: 'T1', reviewer: 'reviewer', start: true })).text).toContain('Started T4');
    expect((await call(tools, 'start_task', { task: 'T3' })).success).toBe(true);
    await call(tools, 'report', { summary: 'T1 in review; T3 started; T2 blocked on network (asked the user).' });
    return 'Routing done.';
  });
  f.claude.script(f.reviewer.id, `Approved.${block({ action: 'complete', task: 'T4', summary: 'multiply is correct' })}`);
  f.codex.script(f.builder.id, `Notes written.${block({ action: 'complete', task: 'T3', summary: 'release notes added' })}`);
  f.claude.script(f.lead.id, (tools) => tools.call('report', { summary: 'T1, T3, T4 done; T2 waits for the user.' }, { callId: randomUUID() }).then(() => 'Waiting.'));

  // The owner makes the Coordinate conversation the Orchestrator and starts the orchestration (the kickoff is its first turn).
  f.rooms.teams.setOrchestrator(f.teamId, { key: randomUUID(), sessionId: f.lead.id, handle: 'lead' });
  expect(f.rooms.teams.orchestratorTools(f.managed.get(f.builder.id))).toEqual([]); // a teammate never gets the tools
  f.rooms.teams.startRun(f.teamId, { key: randomUUID(), mode: 'orchestrated' });
  // Both independent tasks are running at the same time.
  await waitFor(() => f.codex.texts(f.builder.id).length === 1 && f.codex.texts(f.researcher.id).length === 1, 15000);
  expect(f.snap().schedule.working).toBe(2);
  f.codex.release(f.builder.id); f.codex.release(f.researcher.id); f.codex.hold.clear();
  await waitFor(() => f.snap().tasks.find(t => t.number === 3)?.status === 'done' && f.snap().tasks.find(t => t.number === 4)?.status === 'done', 30000);
  await waitFor(() => f.claude.texts(f.lead.id).length >= 3 && !f.snap().busy, 30000);
  const s = f.snap();
  expect(s.tasks.map(t => [t.number, t.status])).toEqual([[1, 'done'], [2, 'blocked'], [3, 'done'], [4, 'done']]);
  expect(s.tasks[3]).toMatchObject({ kind: 'review', provenance: { by: 'agent', approvedBy: 'orchestrator' } });
  // The Orchestrator's own turns: kickoff and wakes, never assigned tasks.
  expect(s.participants.find(p => p.handle === 'lead')).toMatchObject({ orchestrator: true });
  expect(s.participants.find(p => p.handle === 'builder')).toMatchObject({ reportsTo: s.participants.find(p => p.handle === 'lead')!.id });
  expect(s.tasks.every(t => t.ownerId !== s.participants.find(p => p.handle === 'lead')!.id)).toBe(true);
  // Every call is audited with its outcome; the refused ones changed nothing.
  const log = s.orchestration!.log;
  expect(log.filter(a => a.outcome === 'refused').map(a => a.tool)).toEqual(['start_task', 'create_task']);
  expect(log.filter(a => a.outcome === 'requested').map(a => a.tool)).toEqual(['configure_agent']);
  expect(s.actions.find(a => a.action.action === 'handoff')).toMatchObject({ fate: 'invalid', reason: expect.stringContaining('takes no tasks') });
  // What needs the owner: the permission request; the researcher's network is unchanged until he answers.
  const req = s.orchestration!.requests.find(r => r.state === 'pending')!;
  expect(req).toMatchObject({ kind: 'permission', target: { config: { network: 'on' } } });
  expect(f.managed.get(f.researcher.id).config.network).toBeUndefined();
  expect(s.team.orchestrator?.report?.text).toContain('T2 waits for the user');
}, 90000);

it('its own turn never takes a teammate slot: with two at once, both subordinates start while it is still planning', async () => {
  const f = fixture();
  f.rooms.teams.update(f.teamId, { parallel: 2 });
  let both = false;
  f.claude.script(f.lead.id, async (tools) => {
    await tools.call('create_task', { title: 'Add multiply(a, b)', owner: 'builder' }, { callId: randomUUID() });
    await tools.call('create_task', { title: 'Find the docs', owner: 'researcher' }, { callId: randomUUID() });
    await tools.call('start_task', { task: 'T1' }, { callId: randomUUID() });
    await tools.call('start_task', { task: 'T2' }, { callId: randomUUID() });
    // Still in its own turn: both subordinates are already running.
    try { await waitFor(() => f.codex.texts(f.builder.id).length === 1 && f.codex.texts(f.researcher.id).length === 1, 8000); both = true; } catch { both = false; }
    return 'Started both.';
  });
  f.codex.hold.add(f.builder.id); f.codex.hold.add(f.researcher.id);
  f.rooms.teams.setOrchestrator(f.teamId, { key: randomUUID(), sessionId: f.lead.id, handle: 'lead' });
  f.rooms.teams.startRun(f.teamId, { key: randomUUID(), mode: 'orchestrated' });
  await waitFor(() => f.claude.texts(f.lead.id).length === 1 && f.codex.texts(f.builder.id).length === 1 && f.codex.texts(f.researcher.id).length === 1, 20000);
  await waitFor(() => f.claude.received.length >= 1 && both, 10000);
  expect(both).toBe(true);
  expect(f.snap().schedule).toMatchObject({ parallel: 2, working: 2 });
  f.codex.release(f.builder.id); f.codex.release(f.researcher.id); f.codex.hold.clear();
  f.rooms.teams.stopRun(f.teamId);
}, 60000);

it('saves a turn-limit edit on a persisted delegation scope from before runtime retirement', async () => {
  const f = fixture();
  f.rooms.teams.setOrchestrator(f.teamId, { key: randomUUID(), sessionId: f.lead.id, handle: 'lead' });
  const providers = ['codex', 'claude', 'antigravity', 'grok', 'cursor', 'opencode', 'local'];
  const rooms = await f.restart(file => {
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    saved.teams[0].orchestrator.scope.agents.providers = providers;
    fs.writeFileSync(file, JSON.stringify(saved));
  });
  const scope = f.snap().team.orchestrator!.scope;
  expect(scope.agents.providers).toEqual(providers);
  const edited = { ...scope, limits: { ...scope.limits, turns: 30 } };
  const app = createApp({ ...f.h.ctx, rooms });
  const result = await call(app, 'PATCH', '/api/teams/' + f.teamId + '/orchestrator', { scope: edited }, ownerAct(f.h.ctx));
  expect(result.status).toBe(200);
  expect(result.json.team.orchestrator.scope).toEqual(edited);
  await f.restart();
  expect(f.snap().team.orchestrator!.scope).toEqual(edited);
  expect(f.claude.received).toHaveLength(0);
});

it('attaches only standalone conversations: a member of another team stays with its own team', async () => {
  const f = fixture();
  f.rooms.teams.setOrchestrator(f.teamId, { key: randomUUID(), sessionId: f.lead.id, handle: 'lead' });
  const config = { model: 'gpt-fixture', policy: 'review' as const, trustRuntime: true as const };
  const solo = f.managed.create({ provider: 'codex', title: 'Solo', projectId: 'orch-project', idempotencyKey: randomUUID(), config });
  const member = f.managed.create({ provider: 'codex', title: 'Other team member', projectId: 'orch-project', idempotencyKey: randomUUID(), config });
  f.rooms.teams.create({ idempotencyKey: randomUUID(), name: 'Other team', objective: 'Elsewhere.', participants: [{ sessionId: member.id, handle: 'other', role: 'Builder' }] });
  expect(f.rooms.teams.members()).toEqual(expect.arrayContaining([expect.objectContaining({ sessionId: member.id, team: 'Other team', archived: false })]));
  expect(f.rooms.teams.members().some(m => m.sessionId === solo.id)).toBe(false);
  expect(() => f.rooms.teams.updateDelegation(f.teamId, { attached: [member.id] })).toThrow(/belongs to the team "Other team"/);
  // no wall clock and an unlimited turn budget (the owner, 2026-11-08): turns 0 is accepted, a legacy minutes value is dropped
  expect(() => f.rooms.teams.updateDelegation(f.teamId, { limits: { turns: -1 } })).toThrow(/turns limit must be a whole number from 0 to 1000 \(0: no limit\)/);
  const widened = f.rooms.teams.updateDelegation(f.teamId, { limits: { turns: 0, minutes: 5 } as { turns: number; tasks?: number } });
  expect(widened.team.orchestrator!.scope.limits).toEqual({ turns: 0, tasks: 20 });
  expect(f.snap().activity.some(a => a.text.includes('limits no turn limit, 20 new tasks per run'))).toBe(true);
  expect(f.rooms.teams.updateDelegation(f.teamId, { attached: [solo.id] }).team.orchestrator?.scope.attached).toEqual([solo.id]);
}, 30000);

it('cannot widen itself, act outside its scope, or keep acting after the user narrows it; restart pauses without resending', async () => {
  const f = fixture();
  const results: Array<{ name: string; success: boolean; text: string }> = [];
  const call = async (tools: HostTools, name: string, input: unknown) => { const r = await tools.call(name, input, { callId: randomUUID() }); results.push({ name, ...r }); return r; };
  f.claude.script(f.lead.id, async (tools) => {
    await call(tools, 'create_task', { title: 'One', owner: 'builder' });
    // Its own permissions and the user's approvals are out of its reach: no such tools, and it cannot direct itself.
    await call(tools, 'configure_agent', { agent: 'lead', network: 'on' });
    await call(tools, 'create_agent', { provider: 'codex', model: 'gpt-fixture', handle: 'extra', title: 'Extra', role: 'edit' });
    return 'Planned.';
  });
  f.rooms.teams.setOrchestrator(f.teamId, { key: randomUUID(), sessionId: f.lead.id, handle: 'lead', scope: { subordinates: 'all', agents: { max: 0, providers: ['codex'] } } });
  const names = f.rooms.teams.orchestratorTools(f.managed.get(f.lead.id)).map(t => t.name);
  expect(names).not.toEqual(expect.arrayContaining(['answer_request', 'grant_network', 'set_scope']));
  f.rooms.teams.startRun(f.teamId, { key: randomUUID(), mode: 'orchestrated' });
  await waitFor(() => results.length === 3, 15000);
  expect(results[1]).toMatchObject({ success: false, text: expect.stringContaining('cannot direct yourself') });
  expect(results[2]).toMatchObject({ success: false, text: expect.stringContaining('does not include creating agents') });
  // The user narrows the scope: starting work is no longer allowed, effective for its next call.
  f.rooms.teams.updateDelegation(f.teamId, { tasks: { start: false } });
  const tools = hostTools(f.rooms.teams.orchestratorTools(f.managed.get(f.lead.id)));
  await waitFor(() => !f.snap().busy, 10000);
  expect(await tools.call('start_task', { task: 'T1' }, { callId: randomUUID() })).toMatchObject({ success: false, text: expect.stringContaining('does not include starting tasks') });
  // A retried provider call gets the same answer and does not act twice.
  const id = randomUUID();
  const first = await tools.call('create_task', { title: 'Two', owner: 'builder' }, { callId: id }), again = await tools.call('create_task', { title: 'Two', owner: 'builder' }, { callId: id });
  expect(first).toEqual(again); expect(f.snap().tasks.filter(t => t.title === 'Two')).toHaveLength(1);
  // What the user granted stays the user's: the reviewer already asks for the network for docs.example.com (wider than
  // the envelope). Changing only its reasoning is inside the envelope; turning its network on is not, and the request
  // names only that widening.
  const rv = f.managed.get(f.reviewer.id);
  f.managed.configure(rv.id, rv.configVersion, { ...rv.config, network: 'ask', domains: ['docs.example.com'] }, true);
  expect(await tools.call('configure_agent', { agent: 'reviewer', effort: 'high' }, { callId: randomUUID() })).toMatchObject({ success: true, text: expect.stringContaining('Reconfigured @reviewer') });
  expect(f.managed.get(rv.id).config).toMatchObject({ effort: 'high', network: 'ask', domains: ['docs.example.com'] });
  expect((await tools.call('configure_agent', { agent: 'reviewer', network: 'on' }, { callId: randomUUID() })).text).toContain('Asked the user');
  expect(f.snap().orchestration!.requests.at(-1)).toMatchObject({ state: 'pending', title: 'Change @reviewer: network on (envelope: off)' });
  expect(f.managed.get(rv.id).config.network).toBe('ask');
  // MCP servers the user named for an agent (2026-10-13) stay exactly as the user set them through its changes.
  const rv2 = f.managed.get(rv.id);
  f.managed.configure(rv2.id, rv2.configVersion, { ...rv2.config, mcp: ['maya'] }, true);
  expect(await tools.call('configure_agent', { agent: 'reviewer', effort: 'low' }, { callId: randomUUID() })).toMatchObject({ success: true });
  expect(f.managed.get(rv.id).config).toMatchObject({ effort: 'low', mcp: ['maya'], accessContract: 4 });
  // Restart while the run is open: it pauses and nothing is resent.
  const sent = f.claude.received.length + f.codex.received.length;
  await f.restart();
  const after = f.snap();
  expect(after.team.run).toMatchObject({ mode: 'orchestrated', state: 'paused' });
  expect(after.team.orchestrator?.scope.tasks.start).toBe(false);
  await new Promise(r => setTimeout(r, 1500));
  expect(f.claude.received.length + f.codex.received.length).toBe(sent);
  // The user approves its pending request (none here) or removes the role: the tools are gone from its next turn.
  f.rooms.teams.removeOrchestrator(f.teamId);
  expect(f.rooms.teams.orchestratorTools(f.managed.get(f.lead.id))).toEqual([]);
  expect(f.snap().team.run?.state).toBe('stopped');
}, 60000);

it('Aura can lead a team from outside (2026-10-25): no roster seat, its calls decided and audited, updates read instead of a wake', async () => {
  const f = fixture();
  f.codex.hold.add(f.builder.id);
  f.codex.script(f.builder.id, `multiply added.${block({ action: 'complete', task: 'T1', summary: 'multiply exported' })}`);
  const call = (from: string, action: string, args: Record<string, unknown> = {}, id = randomUUID()) => f.rooms.teams.externalCall(from, f.teamId, action, args, id);
  f.rooms.teams.setExternalOrchestrator(f.teamId, { key: randomUUID(), agent: 'aura' });
  const before = f.snap();
  expect(before.team.orchestrator).toMatchObject({ participantId: 'xaura', external: { id: 'aura', name: 'Aura', platform: 'ChatGPT' } });
  expect(before.participants.map(p => p.handle)).toEqual(['builder', 'researcher', 'reviewer']);
  expect(before.participants.every(p => p.reportsTo === 'xaura')).toBe(true);
  // only the agent the owner chose leads it, and a second Orchestrator is refused
  await expect(call('nova', 'team_status')).rejects.toThrow(/not this team's Orchestrator/);
  expect(() => f.rooms.teams.setExternalOrchestrator(f.teamId, { key: randomUUID(), agent: 'nova' })).toThrow(/already has an Orchestrator \(Aura \(ChatGPT\)\)/);
  expect(await call('aura', 'help')).toMatch(/- create_task \{title, detail\?, acceptance\?, kind\?, owner\?, depends_on\?\}/);
  expect(await call('aura', 'team_status')).toContain('No orchestration run is open');
  expect(await call('aura', 'create_task', { title: 'Add multiply(a, b)', owner: 'builder' })).toContain('T1');
  // nothing starts before the owner starts the run; bad args and unknown actions change nothing
  await expect(call('aura', 'start_task', { task: 'T1' })).rejects.toThrow(/only the user starts one/);
  await expect(call('aura', 'start_task', { task: 'nope' })).rejects.toThrow(/Invalid args for start_task/);
  await expect(call('aura', 'grant_myself', {})).rejects.toThrow(/Unknown action/);
  f.rooms.teams.startRun(f.teamId, { key: randomUUID(), mode: 'orchestrated' });
  expect(f.claude.received).toHaveLength(0); // no runtime is woken for Aura
  const kickoff = await call('aura', 'check_updates');
  expect(kickoff).toMatch(/The user started an orchestration run: you lead @builder, @researcher, @reviewer/);
  // Herdr H2 (2026-11-06): an update stays until acknowledged with the answer's cursor
  expect(await call('aura', 'check_updates', { after: Number(/Cursor: (\d+)/.exec(kickoff)![1]) })).toContain('Nothing new since your last check.');
  const started = await call('aura', 'start_task', { task: 'T1' }, 'start-t1-once');
  expect(started).toContain('check_updates shows its result');
  expect(await call('aura', 'start_task', { task: 'T1' }, 'start-t1-once')).toBe(started); // a retried request gets the same answer
  await waitFor(() => f.codex.texts(f.builder.id).length === 1, 15000);
  expect(f.codex.texts(f.builder.id)[0]).toContain('Orchestrator: Aura (ChatGPT) directs the team');
  f.codex.release(f.builder.id); f.codex.hold.clear();
  await waitFor(() => f.snap().tasks[0]?.status === 'done' && !f.snap().busy, 20000);
  expect(await call('aura', 'check_updates')).toMatch(/@builder finished its turn on T1 .* is now done/);
  expect(f.claude.received).toHaveLength(0);
  const s = f.snap();
  expect(s.orchestration!.log.map(a => [a.tool, a.outcome, a.by])).toEqual([['team_status', 'applied', 'xaura'], ['create_task', 'applied', 'xaura'], ['start_task', 'refused', 'xaura'], ['start_task', 'applied', 'xaura']]);
  expect(s.activity.some(a => a.text.includes('Aura (ChatGPT) (Orchestrator) did: create task'))).toBe(true);
  f.rooms.teams.removeOrchestrator(f.teamId);
  await expect(call('aura', 'team_status')).rejects.toThrow(/not this team's Orchestrator/);
  expect(f.snap().team.run?.state).toBe('stopped');
}, 60000);

/**
 * Herdr H2 (2026-11-06): check_updates acknowledges with a cursor instead of emptying the inbox on read. Pattern after
 * herdr-core ad23942 (Apache-2.0): news counts as seen only when the reader says it looked.
 */
const seqsOf = (text: string) => [...text.matchAll(/^- #(\d+) /gm)].map(m => Number(m[1]));
function externalLead() {
  const f = fixture();
  f.rooms.teams.setExternalOrchestrator(f.teamId, { key: randomUUID(), agent: 'aura' });
  f.rooms.teams.startRun(f.teamId, { key: randomUUID(), mode: 'orchestrated' });
  const call = (args: Record<string, unknown> = {}, id = randomUUID()) => f.rooms.teams.externalAnswer('aura', f.teamId, 'check_updates', args, id);
  const updates = (n: number) => { for (let i = 0; i < n; i++) f.rooms.teams.updateDelegation(f.teamId, {}); };
  return { f, call, updates };
}

it('H2 check_updates: a lost answer and its retry give the same items, and nothing leaves until a cursor acknowledges it', async () => {
  const { f, call, updates } = externalLead();
  updates(2);
  const first = await call({}, 'lost-answer-0001');
  expect(first).toMatchObject({ replayed: false, cursor: 3 });
  expect(seqsOf(first.text)).toEqual([1, 2, 3]);
  // the answer was lost: a retry with the same request id is the same answer, even after more updates arrived
  updates(1);
  const retry = await call({}, 'lost-answer-0001');
  expect(retry).toEqual({ ...first, replayed: true });
  // a new request without a cursor still shows everything unacknowledged, now with the later update too
  expect(seqsOf((await call()).text)).toEqual([1, 2, 3, 4]);
  // the cursor acknowledges exactly what it covers
  const acked = await call({ after: first.cursor });
  expect(seqsOf(acked.text)).toEqual([4]);
  expect(acked.cursor).toBe(4);
  expect(f.snap().team.orchestrator!.inbox.map(e => e.seq)).toEqual([4]);
  // a cursor beyond anything handed out acknowledges only what exists, never a later update
  expect((await call({ after: 99 })).text).toContain('Nothing new since your last check.');
  updates(1);
  expect(seqsOf((await call()).text)).toEqual([5]);
  await expect(call({ cursor: 3 })).rejects.toThrow(/the only arg is after/);
}, 60000);

it('H2 check_updates: 41 updates lose nothing silently, and the bound reports what it dropped unread', async () => {
  const { f, call, updates } = externalLead();
  updates(40); // with the kickoff, 41 updates
  const page1 = await call();
  expect(seqsOf(page1.text)).toEqual(Array.from({ length: 30 }, (_, i) => i + 1));
  expect(page1.text).toContain('11 more updates wait after these.');
  const page2 = await call({ after: page1.cursor });
  expect(seqsOf(page2.text)).toEqual(Array.from({ length: 11 }, (_, i) => i + 31));
  expect(page2.text).not.toContain('more update');
  expect((await call({ after: page2.cursor })).text).toContain('Nothing new');
  // past the bound of 200 the oldest unread go, and the answer says how many until a cursor passes the drop
  updates(205);
  const bounded = await call();
  expect(f.snap().team.orchestrator!.inbox).toHaveLength(200);
  expect(seqsOf(bounded.text)[0]).toBe(47);
  expect(bounded.text).toContain('5 earlier updates were dropped unread: the inbox keeps the latest 200.');
  let cursor = bounded.cursor, last = bounded.text;
  for (let i = 0; i < 10 && !last.includes('Nothing new'); i++) { const r = await call({ after: cursor }); cursor = r.cursor; last = r.text; }
  expect(last).toContain('Nothing new');
  expect(last).not.toContain('dropped unread');
}, 60000);

it('H2 check_updates: a service restart keeps the cursor and the unacknowledged updates (rooms.json stays schema 2)', async () => {
  const { f, call, updates } = externalLead();
  updates(3);
  const before = await call({}, 'before-restart-01');
  await f.restart();
  const stored = f.stored();
  expect(stored.schemaVersion).toBe(2);
  expect((f.rooms as unknown as { unavailable?: string }).unavailable).toBeUndefined();
  // the same request id after the restart is still the same answer; acknowledging continues from the same numbers
  expect(await call({}, 'before-restart-01')).toEqual({ ...before, replayed: true });
  updates(1);
  const after = await call({ after: 2 });
  expect(seqsOf(after.text)).toEqual([3, 4, 5]);
  // entries an older build saved without a seq are numbered on the next touch, after the ones already numbered
  await f.rooms.stop();
  const raw = f.stored();
  (raw.teams.find((t) => t.id === f.teamId)!.orchestrator!.inbox as unknown as Array<{ at: string; kind: string; text: string }>).push({ at: new Date().toISOString(), kind: 'note', text: 'Saved by an older build.' });
  f.saveStored(raw);
  await f.restart();
  const legacy = await call({ after: 5 });
  expect(legacy.text).toMatch(/- #6 \d\d:\d\d UTC Saved by an older build\./);
}, 60000);

it('H2 managed digest: unchanged at 30 updates or fewer, and says how many earlier ones it left out beyond that', async () => {
  const f = fixture();
  f.claude.hold.add(f.lead.id);
  f.rooms.teams.setOrchestrator(f.teamId, { key: randomUUID(), sessionId: f.lead.id, handle: 'lead' });
  f.rooms.teams.startRun(f.teamId, { key: randomUUID(), mode: 'orchestrated' });
  await waitFor(() => f.claude.texts(f.lead.id).length === 1, 15000);
  // while the kickoff turn runs, 35 updates wait; the next wake shows the latest 30 and names the 5 it leaves out
  for (let i = 0; i < 35; i++) f.rooms.teams.updateDelegation(f.teamId, {});
  f.claude.script(f.lead.id, 'Kicked off.', 'Read the digest.');
  f.claude.release(f.lead.id); f.claude.hold.clear();
  await waitFor(() => f.claude.texts(f.lead.id).length === 2, 15000);
  const digest = f.claude.texts(f.lead.id)[1]!;
  expect(digest).toContain('Since your last turn:\n(5 earlier updates omitted; team_status shows the board as it is now.)\n- The user changed your delegation scope');
  expect(digest.match(/^- The user changed your delegation scope/gm)).toHaveLength(30);
  expect(f.snap().activity.some(a => a.text === '@lead was woken with 30 updates.')).toBe(true);
  expect(f.snap().team.orchestrator!.inbox).toEqual([]);
}, 60000);

it('its spending cap (2026-11-13): a teammate\'s model at no higher than its own effort applies; anything dearer becomes a request naming it, and approving applies it', async () => {
  const f = fixture();
  f.rooms.teams.setOrchestrator(f.teamId, { key: randomUUID(), sessionId: f.lead.id, handle: 'lead', scope: { subordinates: 'all' } });
  const tools = hostTools(f.rooms.teams.orchestratorTools(f.managed.get(f.lead.id)));
  // the builder's model, at medium (the lead runs at high): within
  expect((await tools.call('configure_agent', { agent: 'researcher', model: 'gpt-fixture', effort: 'medium' }, { callId: randomUUID() })).text).toMatch(/^Reconfigured @researcher/);
  // a model nobody here runs, at max: the owner's to approve, and nothing changes until he does
  expect((await tools.call('configure_agent', { agent: 'researcher', model: 'gpt-dear', effort: 'max' }, { callId: randomUUID() })).text).toContain('Asked the user');
  const req = f.snap().orchestration!.requests.at(-1)!;
  expect(req).toMatchObject({ state: 'pending', title: 'Change @researcher: model gpt-dear, max reasoning', target: { config: { model: 'gpt-dear', effort: 'max' } } });
  expect(req.detail).toMatch(/An Orchestrator may give a teammate its own model, one a teammate already runs on or your default for that runtime.* It asked for model gpt-dear \(.*\); max reasoning \(above the Orchestrator's own \(high\)\)\./);
  expect(f.managed.get(f.researcher.id).config).toMatchObject({ model: 'gpt-fixture', effort: 'medium' });
  await f.rooms.teams.decideOrchestratorRequest(f.teamId, req.id, { decision: 'approve' });
  expect(f.managed.get(f.researcher.id).config).toMatchObject({ model: 'gpt-dear', effort: 'max' });
  expect(f.snap().activity.map(a => a.text).join('\n')).toMatch(/Applied to @researcher: .*model gpt-dear, max reasoning\./);
}, 60000);

it('never widens what a Trusted agent may do (review of 2026-11-10), and a role adds no tool to a Trusted agent (2026-11-12): a Trusted reviewer raised to edits inside its envelope is applied, saying it runs Trusted; narrowing drops Trusted where the mode cannot hold it, and says so', async () => {
  const f = fixture();
  // The owner makes the Codex researcher Trusted (in the Review role, as Claude has always allowed)
  const r = f.managed.get(f.researcher.id);
  f.managed.configure(r.id, r.configVersion, { ...r.config, access: 'standard', network: 'on', approvals: 'trusted' }, true);
  f.rooms.teams.setOrchestrator(f.teamId, { key: randomUUID(), sessionId: f.lead.id, handle: 'lead', scope: { subordinates: 'all' } });
  const tools = hostTools(f.rooms.teams.orchestratorTools(f.managed.get(f.lead.id)));
  // Trusted in Standard Local has every tool in any role (the owner, 2026-11-12), so the Edit role widens nothing: inside the
  // default envelope, which allows edits, the change applies, and the activity line says the agent runs Trusted
  expect((await tools.call('configure_agent', { agent: 'researcher', role: 'edit' }, { callId: randomUUID() })).text).toMatch(/^Reconfigured @researcher/);
  expect(f.snap().orchestration?.requests ?? []).toEqual([]);
  expect(f.managed.get(r.id).config).toMatchObject({ policy: 'workspace', approvals: 'trusted' });
  expect(f.snap().activity.map(a => a.text).join('\n')).toMatch(/reconfigured @researcher within its envelope: role edit\. @researcher runs Trusted: its edits and commands run without asking and act as you \(Codex’s own full access, no sandbox\)\./);
  // a change that widens nothing is applied, and the activity line says the agent runs Trusted
  expect(await tools.call('configure_agent', { agent: 'researcher', effort: 'high' }, { callId: randomUUID() })).toMatchObject({ success: true });
  expect(f.snap().activity.map(a => a.text).join('\n')).toMatch(/reconfigured @researcher within its envelope: high reasoning[^.]*\. @researcher runs Trusted/);
  // narrowing to Project Restricted (inside the envelope) drops Trusted, which that mode cannot hold, and says so
  expect(await tools.call('configure_agent', { agent: 'researcher', access: 'restricted' }, { callId: randomUUID() })).toMatchObject({ success: true });
  expect(f.managed.get(r.id).config).toMatchObject({ access: 'restricted', approvals: 'scoped' });
  expect(f.snap().activity.map(a => a.text).join('\n')).toMatch(/Project Restricted\. Trusted is dropped \(Within scope instead\): Trusted gives Codex full access with no sandbox/);
}, 60000);

// The 2026-11-20 cross-check. A stand-in worktree service whose ensure takes a moment, as git's does: the window in which two
// create_agent calls used to both pass the cap, and in which the same call sent twice used to run twice.
function slowWorktrees(f: ReturnType<typeof fixture>, opts: { agentWorktree?: () => boolean } = {}) {
  const work = f.h.ctx.store.state.projects.find(p => p.id === 'orch-project')!.rootPath!;
  const ensured: string[] = [], discarded: Array<{ path: string; branch: string }> = [];
  const place = (handle: string) => ({ path: path.join(f.h.root, 'agent-worktrees', handle), branch: `agentic-os/fixture/${handle}` });
  const stub = {
    locate: async ({ handle }: { handle: string }) => place(handle),
    ensure: async ({ handle }: { handle: string }) => { await new Promise(r => setTimeout(r, 150)); ensured.push(handle); return { ...place(handle), cwd: work, base: 'fixture', baseAt: new Date().toISOString(), repoTop: work, rel: '' }; },
    discard: async (rec: { path: string; branch: string }) => { discarded.push(rec); return { outcome: 'removed' as const }; },
    describe: () => undefined,
    isAgentWorktree: () => opts.agentWorktree?.() ?? true,
  };
  (f.rooms.teams as any).core.worktrees = stub;
  (f.managed as any).deps.worktrees = stub;
  // editors in their own worktrees, as a team in a git project is
  (f.rooms as any).state.teams.find((t: { id: string }) => t.id === f.teamId).isolation = 'worktree';
  return { ensured, discarded };
}
async function runningOrchestration(f: ReturnType<typeof fixture>, max: number) {
  f.claude.script(f.lead.id, 'Ready.');
  f.rooms.teams.setOrchestrator(f.teamId, { key: randomUUID(), sessionId: f.lead.id, handle: 'lead', scope: { subordinates: 'all', agents: { max, providers: ['codex'] } } });
  f.rooms.teams.startRun(f.teamId, { key: randomUUID(), mode: 'orchestrated' });
  await waitFor(() => f.claude.texts(f.lead.id).length === 1 && !f.snap().busy, 15000);
  return hostTools(f.rooms.teams.orchestratorTools(f.managed.get(f.lead.id)));
}

it('two create_agent calls at once with room for one: one agent is made, the other is refused before its worktree, and the count is right; an agent not created gives its worktree back', async () => {
  const f = fixture();
  let agentWorktree = false;
  const wts = slowWorktrees(f, { agentWorktree: () => agentWorktree });
  const tools = await runningOrchestration(f, 1);
  const extra = (handle: string) => ({ provider: 'codex', model: 'gpt-fixture', handle, title: 'Extra', role: 'edit', access: 'restricted' });
  // the conversation cannot be created in the worktree it was given: refused, the worktree taken back, nothing counted
  const failed = await tools.call('create_agent', extra('extra0'), { callId: randomUUID() });
  expect(failed).toMatchObject({ success: false, text: expect.stringContaining('not an agent worktree of this project') });
  expect(wts.discarded.map(d => d.branch)).toEqual(['agentic-os/fixture/extra0']);
  expect(f.snap().team.orchestrator?.used.agents ?? 0).toBe(0);
  agentWorktree = true;
  const [a, b] = await Promise.all([tools.call('create_agent', extra('extra1'), { callId: randomUUID() }), tools.call('create_agent', extra('extra2'), { callId: randomUUID() })]);
  expect([a.success, b.success]).toEqual([true, false]);
  expect(b.text).toContain('You may create 1 agent per run, and 1 is being created now');
  expect(wts.ensured).toEqual(['extra0', 'extra1']);
  const s = f.snap();
  expect(s.team.orchestrator?.used.agents).toBe(1);
  expect(s.participants.filter(p => p.handle.startsWith('extra')).map(p => p.handle)).toEqual(['extra1']);
  // and the cap now holds with nothing in flight
  expect((await tools.call('create_agent', extra('extra3'), { callId: randomUUID() })).text).toContain('You may create 1 agent per run');
  expect(wts.discarded).toHaveLength(1);
}, 60000);

it('the same Orchestrator call sent twice at once runs once, and both get its answer', async () => {
  const f = fixture();
  const wts = slowWorktrees(f);
  const tools = await runningOrchestration(f, 2);
  const id = randomUUID();
  const [one, two] = await Promise.all([tools.call('create_task', { title: 'Twice at once', owner: 'builder' }, { callId: id }), tools.call('create_task', { title: 'Twice at once', owner: 'builder' }, { callId: id })]);
  expect(two).toEqual(one);
  expect(f.snap().tasks.filter(t => t.title === 'Twice at once')).toHaveLength(1);
  // a call that waits on a worktree: the duplicate is handed the first one's answer, not refused as "being created"
  const made = randomUUID(), input = { provider: 'codex', model: 'gpt-fixture', handle: 'helper', title: 'Helper', role: 'edit', access: 'restricted' };
  const [first, again] = await Promise.all([tools.call('create_agent', input, { callId: made }), tools.call('create_agent', input, { callId: made })]);
  expect(first.success).toBe(true);
  expect(again).toEqual(first);
  expect(f.snap().participants.filter(p => p.handle === 'helper')).toHaveLength(1);
  expect(f.snap().team.orchestrator?.used.agents).toBe(1);
  expect(f.snap().orchestration!.log.filter(a => a.callId === made)).toHaveLength(1);
  expect(wts.ensured).toEqual(['helper']);
}, 60000);
