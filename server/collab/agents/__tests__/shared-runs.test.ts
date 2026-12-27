import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../../../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: () => { throw Error('HOST PROCESS ACCESS FORBIDDEN IN SHARED-RUN FIXTURES'); } }));
vi.mock('../../../providers/common.js', async (original) => ({ ...await original<object>(), endOwnedChild: () => { throw Error('BARE PID TERMINATION FORBIDDEN'); } }));
import type { RunView } from '../../../../shared/collab/agents.js';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import { appToolsChannel } from '../../../../shared/runtime-contract.js';
import type { Backend, ManagedConfig, OwnedProcessIdentity } from '../../../../shared/unified.js';
import type { ProcessInspector } from '../../../agents/managed/custody.js';
import type { RuntimeAdapter, RuntimeHandle, RuntimeSink, RuntimeSpec } from '../../../agents/managed/contract.js';
import { hostTools } from '../../../agents/managed/host-tools.js';
import { ManagedSessions } from '../../../agents/managed/service.js';
import { RoomService } from '../../../orchestration/rooms.js';
import { submitLikeARuntime, testApp } from '../../../__tests__/helpers.js';
import { Caps, LOOPBACK_LAN, makeDevice, makePerson, testRoot } from '../../binding/__tests__/harness.js';
import { knowledgeService } from '../../knowledge/engine.js';
import { SharedRunCoordinator } from '../coordinator.js';
import { AppSharedRunScheduler } from '../scheduler.js';
import { sharedProjectHostTools } from '../tools.js';
import { AgentsTestEngine, stopAll } from './harness.js';

/**
 * Package 5B: shared runs through the app's own scheduler, with stand-in runtimes (never a real CLI, agent or account).
 * One in-process engine hosts the project; the service side is the real RoomService and ManagedSessions with a stand-in
 * runtime adapter per provider, the real scheduler side (scheduler.ts) and 5A's real coordination adapter. The stand-in
 * calls the `project_*` tools it is handed on its spec, exactly as a runtime calls the app's tools.
 *
 * Caps: one libp2p node per test and a second for the guest, six in the file (Caps(6); 127.0.0.1 only, no multicast), no process started (the stand-in
 * starts none; process inspection and PID termination are mocked to throw), every engine stopped in afterEach, the room
 * timer stopped there too, each test limited by its timeout.
 */

const caps = new Caps(6);
const cleanup: Array<() => unknown> = [];
afterEach(async () => { for (const fn of cleanup.splice(0).reverse()) { try { await fn(); } catch { /* the next one still runs */ } } await stopAll(); }, 30_000);

const identity: OwnedProcessIdentity = { pid: 700511, createdAt: '133700000000000511', executable: 'C:\\synthetic\\runtime.exe' };
type Call = { name: string; input: Record<string, unknown> };

/** A stand-in runtime: records its spec, calls the tools its plan names, then answers (or holds until interrupted). */
class StandIn implements RuntimeAdapter {
  id = 'shared-run-stand-in';
  readonly specs: RuntimeSpec[] = [];
  readonly results: Array<{ action: string; name: string; text: string; success: boolean }> = [];
  readonly interrupts: string[] = [];
  hold = false;
  holdInterrupt = false;
  plan: (spec: RuntimeSpec) => Call[] = () => [];
  private released: Array<() => void> = [];
  constructor(readonly provider: Backend) {}
  confirmInterrupts(): void { for (const r of this.released.splice(0)) r(); }
  start(spec: RuntimeSpec, sink: RuntimeSink): RuntimeHandle {
    this.specs.push(spec);
    let finish!: (r: Awaited<RuntimeHandle['done']>) => void, exit!: () => void;
    const done = new Promise<Awaited<RuntimeHandle['done']>>((r) => { finish = r; }), exited = new Promise<void>((r) => { exit = r; });
    sink.process?.(identity);
    const submitted = submitLikeARuntime(sink, (error) => { finish({ state: 'failed', error }); exit(); }, () => { sink.identified?.(spec.nativeId ?? `native-${this.provider}-${spec.osId}`); sink.acknowledged(`turn-${spec.actionId}`); });
    void (async () => {
      if (!await submitted) return;
      let i = 0;
      for (const c of this.plan(spec)) {
        const r = await spec.hostTools?.call(c.name, c.input, { callId: `call-${spec.actionId}-${i++}` }) ?? { text: 'no tools on this turn', success: false };
        this.results.push({ action: spec.actionId, name: c.name, ...r });
      }
      if (this.hold) return;
      sink.event({ kind: 'text', text: `${this.provider} says the almanac is in the archive.`, nativeTurnId: `turn-${spec.actionId}` });
      finish({ state: 'finished' }); exit();
    })();
    return {
      generation: spec.generation!, done, exited, cleanupCause: () => 'cooperative',
      close: async () => { finish({ state: 'unknown' }); exit(); },
      interrupt: async () => {
        this.interrupts.push(spec.actionId);
        if (this.holdInterrupt) await new Promise<void>((r) => this.released.push(r));
        finish({ state: 'interrupted' }); exit();
        return 'fixture';
      },
    };
  }
}

async function until(check: () => boolean | Promise<boolean>, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`Timed out after ${ms} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const PROVIDERS: Backend[] = ['claude', 'codex', 'grok', 'antigravity', 'local'];
/** Local runs as Local · Hermes here (Local · Strata checks its model against a live server's list, which a stand-in has not). */
const configFor = (provider: Backend): ManagedConfig => (provider === 'opencode'
  ? { model: 'lattice-local-fixture/model', localEndpoint: 'fixture', policy: 'review', access: 'standard', network: 'on', approvals: 'ask', trustRuntime: true }
  : provider === 'local'
  ? { model: 'hermes:default', policy: 'review', access: 'standard', network: 'on', localRuntime: 'hermes', trustRuntime: true }
  : { model: 'fixture', policy: 'review', trustRuntime: true }) as ManagedConfig;

async function world() {
  // the app's side: its RoomService and managed conversations, with a stand-in runtime for every provider
  const h = testApp(); void h.ctx.rooms.stop();
  h.config.appRoot = path.join(h.root, 'application'); fs.mkdirSync(h.config.appRoot);
  h.config.local = { ...h.config.local, endpoints: [{ id: 'fixture', label: 'Fixture', baseUrl: 'http://127.0.0.1:8999/v1', healthPath: '/v1/models', startTimeoutSec: 5 }] };
  const cwd = path.join(h.root, 'work'); fs.mkdirSync(cwd);
  h.ctx.store.state.projects.push({ id: 'local-field-notes', name: 'Field notes', rootPath: cwd, archived: false } as never);
  const standIns = Object.fromEntries([...PROVIDERS, 'opencode' as const].map((p) => [p, new StandIn(p)])) as Record<Backend, StandIn>;
  // made below, read by the managed conversations' turn tools when a turn starts
  const late: { scheduler?: AppSharedRunScheduler; engine?: AgentsTestEngine } = {};
  const managed = new ManagedSessions({
    config: h.config, store: h.ctx.store, providers: h.ctx.providers, operations: h.ctx.orchestration.store, files: h.ctx.files, notes: h.ctx.notes,
    adapters: standIns, checkWriter: async () => undefined, inspectProcess: (async () => ({ state: 'gone' })) as ProcessInspector,
    // turnTools as app.ts has it for a shared run's conversation: the project tools, exclusively
    hostTools: (s) => { const t = sharedProjectHostTools(late.scheduler, late.engine, s.id); return t?.length ? hostTools(t) : undefined; },
  });
  h.ctx.agents.managed = managed;
  const rooms = new RoomService({ floor: 'addressed', dataDir: path.join(h.root, 'rooms-data'), managed, drafts: h.ctx.drafts, custodyWaitMs: 1500, tickMs: 100 });
  rooms.start();
  cleanup.push(async () => { await rooms.stop(); await managed.shutdown(); managed.detachForQuit(false); });

  // the engine's side: the owner hosts a shared project and offers their agents
  const owner = makePerson('Owner'), ownerDev = await makeDevice(owner);
  const engine = await AgentsTestEngine.start('host', testRoot('shared-runs'), caps, {}, [() => knowledgeService({ tickMs: 50, eventFlushMs: 20 })]);
  late.engine = engine;
  await engine.ok('net.configure', LOOPBACK_LAN);
  await engine.provide(ownerDev);
  const { projectId } = await engine.ok('project.create', { name: 'Field notes' });
  const scheduler = late.scheduler = new AppSharedRunScheduler({ rooms: () => rooms, managed: () => managed, localProject: () => ({ id: 'local-field-notes', name: 'Field notes' }), engine, pollMs: 50, stopWaitMs: 600 });
  const coordinator = new SharedRunCoordinator(engine, scheduler, { claimDelayMs: 100 }).attach();
  cleanup.push(() => { coordinator.detach(); scheduler.stopAll(); });

  const agentRef = (localAgentId: string) => ({ personId: owner.key.personId, deviceId: ownerDev.device.deviceId, localAgentId });
  /** An agent of the owner's (a managed conversation here), offered to the project with terms. */
  const offer = async (provider: Backend, label: string, categories: Array<'discussion' | 'research' | 'planning'> = ['discussion', 'research', 'planning']) => {
    const agent = managed.create({ provider, projectId: 'local-field-notes', idempotencyKey: randomUUID(), title: `${label} (private)`, config: configFor(provider) });
    await engine.ok('project.submit', { projectId, type: 'agent.offer', payload: { localAgentId: agent.id, label, runtime: provider } });
    await until(async () => (await engine.ok('agents.offers', { projectId })).offers.some((o) => o.ref.localAgentId === agent.id), 10_000, 'the offer');
    const set = await engine.ok('agents.offer.set', { projectId, localAgentId: agent.id, provider: 'stand-in', capacity: 1, scopes: ['project'], categories, paused: false, usageShare: 'detail', maxTurns: 10, maxHops: 0 });
    expect(set.durability).toBe('accepted');
    return { agent, ref: agentRef(agent.id) };
  };
  /** A second person joins on their own engine (no app side: they only ask for work). */
  const guestJoins = async () => {
    const guest = makePerson('Guest'), guestDev = await makeDevice(guest);
    const g = await AgentsTestEngine.start('guest', testRoot('shared-runs-guest'), caps);
    await g.ok('net.configure', LOOPBACK_LAN);
    await g.provide(guestDev);
    const inv = await engine.ok('project.invite', { projectId, role: 'contributor', internet: false });
    await g.ok('project.join', { text: inv.text });
    await until(() => g.replica(projectId).state === 'connected', 20_000, 'the guest connected');
    return { guest, guestDev, g };
  };
  const assign = (ref: ReturnType<typeof agentRef>, brief: string, key: string, category: 'discussion' | 'research' | 'planning' = 'research', discussionOnly = category === 'discussion', by: AgentsTestEngine = engine) => by.ok('agents.assign', {
    projectId, agent: ref, category, scopeId: 'project', taskId: null, expectedTaskRevision: null, dependsOn: [], source: { kind: 'none', ref: null, hash: null },
    brief, budget: { turns: 3 }, output: { kind: 'conversation', id: 'main' }, initiating: { kind: 'request', id: `req-${key}` }, discussionOnly, parentRunId: null, grantId: null, idempotent: false, requestKey: key,
  });
  const run = async (runId: string): Promise<RunView> => (await engine.ok('agents.run', { projectId, runId: runId as never })).run;
  const receipts = async (runId: string) => (await engine.ok('agents.run', { projectId, runId: runId as never })).receipts;
  const shared = () => managed.list().filter((s) => s.title.startsWith('Shared run'));
  return { h, managed, rooms, standIns, engine, projectId: projectId as SharedProjectId, owner, ownerDev, offer, assign, run, receipts, shared, scheduler, coordinator, agentRef, guestJoins };
}

describe('shared runs through the app\'s scheduler (package 5B)', () => {
  it('an accepted run starts one managed turn in a new conversation; its project_reply lands in the shared room as the agent for its owner; a duplicate starts nothing; the agent\'s own conversation is untouched', { timeout: 90_000 }, async () => {
    const w = await world();
    const claude = w.standIns.claude;
    const scout = await w.offer('claude', 'Scout');
    // the agent's own private conversation, with one turn of its own before any shared run
    await w.managed.send(scout.agent.id, { idempotencyKey: randomUUID(), text: 'A private question.' });
    await until(() => w.managed.get(scout.agent.id).execution === 'finished', 10_000, 'the private turn');
    const privateBefore = JSON.stringify({ events: w.managed.snapshot(scout.agent.id).events, actions: w.managed.snapshot(scout.agent.id).actions.map((a) => a.id), native: w.managed.get(scout.agent.id).binding.nativeId });
    const privateSpecs = claude.specs.length;

    claude.plan = () => [{ name: 'project_read_brief', input: {} }, { name: 'project_reply', input: { body: 'Hello from Scout: the almanac is in the archive.' } }];
    const first = await w.assign(scout.ref, 'Say where the 1931 almanac is kept, in the main conversation.', 'assign-scout-1');
    expect(first.durability).toBe('accepted');
    await until(async () => (await w.run(first.runId)).status === 'completed', 30_000, 'the run completed');

    // one turn, in a new conversation made for this run, in the shared project's local folder, with the project tools only
    expect(w.shared()).toHaveLength(1);
    const conversation = w.shared()[0]!;
    expect(conversation.id).not.toBe(scout.agent.id);
    expect(conversation).toMatchObject({ provider: 'claude', projectId: 'local-field-notes', config: expect.objectContaining({ model: 'fixture', policy: 'review' }) });
    const specs = claude.specs.slice(privateSpecs);
    expect(specs).toHaveLength(1);
    expect(specs[0]!.text).toMatch(/^\[Lattice Aspect shared project "Field notes": a shared run\./);
    expect(specs[0]!.text).toContain('Say where the 1931 almanac is kept');
    // package W1 added the source and artifact reads for every kind of work
    expect(specs[0]!.hostTools!.specs.map((t) => t.name).sort()).toEqual(['project_artifacts_read', 'project_knowledge_contribute', 'project_knowledge_search', 'project_read_brief', 'project_read_conversation', 'project_read_documents', 'project_read_task', 'project_reply', 'project_source_diff', 'project_source_proposals']);
    expect(claude.results.filter((r) => r.action === specs[0]!.actionId).map((r) => [r.name, r.success])).toEqual([['project_read_brief', true], ['project_reply', true]]);

    // the message is in the shared room, attributed to the agent and its owner
    const messages = (await w.engine.ok('room.messages', { projectId: w.projectId, conversationId: 'main' })).messages;
    const posted = messages.find((m) => m.body === 'Hello from Scout: the almanac is in the archive.');
    expect(posted?.author).toEqual({ personId: w.owner.key.personId, deviceId: w.ownerDev.device.deviceId, agent: scout.ref });
    // the run's result is the agent's answer; its receipts name the start, the tool and the end
    const done = await w.run(first.runId);
    expect(done).toMatchObject({ status: 'completed', result: 'claude says the almanac is in the archive.', requester: w.owner.key.personId });
    expect((await w.receipts(first.runId)).map((r) => r.stage)).toEqual(expect.arrayContaining(['started', 'tool', 'finished']));

    // a duplicate: the same request key, the ready event again, and the scheduler asked again, start nothing more
    expect((await w.assign(scout.ref, 'Say where the 1931 almanac is kept, in the main conversation.', 'assign-scout-1')).runId).toBe(first.runId);
    await w.coordinator.onEvent({ kind: 'event', event: 'agent-run-ready', projectId: w.projectId, runId: first.runId as never, attempt: 1 });
    const replay = { finished: async () => undefined, unknown: async () => undefined, running: async () => undefined, stage: async () => undefined };
    const claim = await w.engine.ok('agents.claim', { projectId: w.projectId, runId: first.runId as never, attempt: 1 });
    expect(claim.claimed).toBe(false);
    await w.scheduler.start({ projectId: w.projectId, runId: first.runId, operationId: done.operationId, attempt: 1, conversationKey: `shared-run:${w.projectId}:${first.runId}:1`, fresh: true, agent: scout.ref, requester: w.owner.key.personId, category: 'research', scopeId: 'project', brief: 'again', task: null, history: [], source: { kind: 'none', ref: null, hash: null }, policy: { discussionOnly: false, turns: 3, hopsLeft: 0, grantId: null, output: { kind: 'conversation', id: 'main' }, maxTurns: 10 }, tools: ['project.reply'], vault: 'owner-only', inputHash: '0'.repeat(64) } as never, replay);
    await new Promise((r) => setTimeout(r, 1500));
    expect(w.shared()).toHaveLength(1);
    expect(claude.specs.slice(privateSpecs)).toHaveLength(1);
    expect((await w.engine.ok('room.messages', { projectId: w.projectId, conversationId: 'main' })).messages.filter((m) => m.author.agent)).toHaveLength(1);

    // the agent's own conversation: not sent into, resumed or warmed by any of it
    expect(JSON.stringify({ events: w.managed.snapshot(scout.agent.id).events, actions: w.managed.snapshot(scout.agent.id).actions.map((a) => a.id), native: w.managed.get(scout.agent.id).binding.nativeId })).toBe(privateBefore);
  });

  it('a stop reaches the runtime and stays "stop requested" until the runtime confirms; a project action outside the run\'s kind of work, or after its end, is refused', { timeout: 90_000 }, async () => {
    const w = await world();
    const codex = w.standIns.codex;
    const scout = await w.offer('codex', 'Tides');
    // a discussion-only run: it may read and reply, and is handed nothing else
    codex.hold = true;
    codex.plan = () => [{ name: 'project_knowledge_contribute', input: { title: 'Tides', text: 'High water at noon.' } }, { name: 'project_reply', input: { body: 'Working on it.' } }];
    const r = await w.assign(scout.ref, 'Discuss the tide tables.', 'assign-tides-1', 'research', true);
    await until(async () => (await w.run(r.runId)).status === 'running' && codex.results.length === 2, 30_000, 'the run running');
    expect(codex.results.map((x) => [x.name, x.success])).toEqual([['project_knowledge_contribute', false], ['project_reply', true]]);
    expect(codex.results[0]!.text).toMatch(/Unknown Lattice Aspect tool/);
    // asked of the engine directly, the action outside the run's kind of work is refused there too, and nothing is written
    const outside = await w.engine.request('agents.act', { projectId: w.projectId, runId: r.runId as never, attempt: 1, tool: 'project.knowledge.contribute', input: { title: 'Tides', text: 'High water at noon.' }, callId: 'outside-call-1' });
    expect(outside).toMatchObject({ ok: false, code: 'not-allowed' });
    expect((await w.engine.ok('knowledge.items', { projectId: w.projectId })).items).toHaveLength(0);
    // a conversation that does not exist is not there for it
    const nowhere = await w.engine.request('agents.act', { projectId: w.projectId, runId: r.runId as never, attempt: 1, tool: 'project.reply', input: { body: 'x', conversationId: `conv_${'a'.repeat(32)}` }, callId: 'nowhere-call-1' });
    expect(nowhere).toMatchObject({ ok: false, code: 'not-found' });

    // the stop: asked of the runtime, not confirmed yet, so the run shows "stop requested"
    codex.holdInterrupt = true;
    await w.engine.ok('agents.cancel', { projectId: w.projectId, runId: r.runId as never });
    await until(() => codex.interrupts.length >= 1, 15_000, 'the stop reaching the runtime');
    const asked = await w.run(r.runId);
    expect(asked).toMatchObject({ state: 'cancel-requested', status: 'running', cancelRequested: true });
    await new Promise((resolve) => setTimeout(resolve, 1200));
    expect((await w.run(r.runId)).state).toBe('cancel-requested');
    // the runtime confirms: the run is stopped, and the stop is recorded as confirmed
    codex.confirmInterrupts();
    await until(async () => (await w.run(r.runId)).status === 'stopped', 20_000, 'the stop confirmed');
    expect(await w.run(r.runId)).toMatchObject({ state: 'stopped', cancellation: 'confirmed', outcome: 'stopped' });
    // after its end, its project actions are closed
    const late = await w.engine.request('agents.act', { projectId: w.projectId, runId: r.runId as never, attempt: 1, tool: 'project.reply', input: { body: 'too late' }, callId: 'late-call-1' });
    expect(late).toMatchObject({ ok: false, code: 'not-allowed' });
    expect(sharedProjectHostTools(w.scheduler, w.engine, w.shared()[0]!.id)).toEqual([]);
  });

  it('a run for an agent that was not offered is refused by the host; an offered agent not on this device fails without starting anything', { timeout: 60_000 }, async () => {
    const w = await world();
    const before = w.managed.list().length;
    const never = await w.assign(w.agentRef(`never-offered-${'0'.repeat(8)}`), 'Do something.', 'assign-never-1');
    expect(never.durability).toBe('rejected');
    // offered by its owner, but no such agent here: the claim holds, the start is refused, nothing is made or run
    await w.engine.ok('project.submit', { projectId: w.projectId, type: 'agent.offer', payload: { localAgentId: 'ghost-agent', label: 'Ghost', runtime: 'claude' } });
    await until(async () => (await w.engine.ok('agents.offers', { projectId: w.projectId })).offers.some((o) => o.ref.localAgentId === 'ghost-agent'), 10_000, 'the ghost offered');
    await w.engine.ok('agents.offer.set', { projectId: w.projectId, localAgentId: 'ghost-agent', provider: 'stand-in', capacity: 1, scopes: ['project'], categories: ['discussion'], paused: false, usageShare: 'none', maxTurns: 5, maxHops: 0 });
    const ghost = await w.assign(w.agentRef('ghost-agent'), 'Do something.', 'assign-ghost-1', 'discussion');
    await until(async () => (await w.run(ghost.runId)).status === 'failed', 20_000, 'the ghost run declined');
    expect(await w.run(ghost.runId)).toMatchObject({ status: 'failed', reason: 'agent-unavailable' });
    expect(w.managed.list().length).toBe(before);
    expect(Object.values(w.standIns).every((s) => s.specs.length === 0)).toBe(true);
  });

  it('every runtime eligible for a shared run gets the same project actions through the common path', { timeout: 120_000 }, async () => {
    const w = await world();
    for (const provider of PROVIDERS) {
      // each reaches the app's own tools during a turn (natively or through the tool bridge), so the project tools ride with them
      expect(appToolsChannel(provider, configFor(provider))).toMatch(/^(native|bridge)$/);
      const s = w.standIns[provider];
      s.plan = () => [{ name: 'project_reply', input: { body: `Hello from the ${provider} agent.` } }];
      const a = await w.offer(provider, `Agent ${provider}`);
      const r = await w.assign(a.ref, `Say hello as the ${provider} agent.`, `assign-every-${provider}`);
      await until(async () => (await w.run(r.runId)).status === 'completed', 30_000, `the ${provider} run completed`);
      expect(s.specs).toHaveLength(1);
      expect(s.specs[0]!.hostTools!.specs.map((t) => t.name)).toContain('project_reply');
      expect(s.results).toEqual([expect.objectContaining({ name: 'project_reply', success: true })]);
      const m = (await w.engine.ok('room.messages', { projectId: w.projectId, conversationId: 'main' })).messages.find((x) => x.body === `Hello from the ${provider} agent.`);
      expect(m?.author.agent).toEqual(a.ref);
    }
  });

  it('a collaborator\'s request: the reply is made for that member under the owner\'s grant, the host accepts it so, and a revoked grant closes the run\'s project actions', { timeout: 120_000 }, async () => {
    const w = await world();
    const claude = w.standIns.claude;
    // the guest joins first: a member who joins later has no terms from before on their device (5A.md, as the room's history)
    const { guest, g } = await w.guestJoins();
    // The same peer receives an explicit project grant for OpenCode. Private admission must still refuse.
    {
      const offered = await w.offer('opencode', 'Private OpenCode');
      const grantId = `grant_${'d'.repeat(32)}`;
      await w.engine.ok('project.submit', { projectId: w.projectId, type: 'grant.set', payload: { grantId, grantee: { kind: 'members' }, agents: [offered.agent.id], actions: ['agent.run'], scopes: ['project'], duration: { kind: 'membership' }, expiresAt: null } });
      await until(async () => (await g.ok('agents.offers', { projectId: w.projectId })).offers.some(o => o.ref.localAgentId === offered.agent.id && o.termsSet), 15_000, 'peer saw the offered agent');
      const count = w.managed.list().length;
      const asked = await w.assign(offered.ref, 'Check the shared brief.', 'peer-private-opencode', 'research', false, g);
      await until(async () => (await w.run(asked.runId)).status === 'failed', 20_000, 'private admission declined the run');
      expect((await w.run(asked.runId)).reason).toBe('private-runtime');
      expect(w.standIns.opencode.specs).toHaveLength(0);
      expect(w.managed.list()).toHaveLength(count);
    }
    const alpha = await w.offer('claude', 'Alpha');
    const grantId = `grant_${'c'.repeat(32)}`;
    await w.engine.ok('project.submit', { projectId: w.projectId, type: 'grant.set', payload: { grantId, grantee: { kind: 'members' }, agents: [alpha.agent.id], actions: ['agent.run'], scopes: ['project'], duration: { kind: 'membership' }, expiresAt: null } });
    await until(async () => (await g.ok('agents.offers', { projectId: w.projectId })).offers.some((o) => o.ref.localAgentId === alpha.agent.id && o.termsSet), 15_000, 'the offer on the guest\'s device');

    claude.plan = () => [{ name: 'project_reply', input: { body: 'Alpha, for the guest: the almanac is in the archive.' } }];
    const asked = await w.assign(alpha.ref, 'Where is the 1931 almanac kept?', 'guest-asks-alpha-1', 'research', false, g);
    await until(async () => (await w.run(asked.runId)).status === 'completed', 30_000, 'the guest\'s run completed on the owner\'s device');
    expect(await w.run(asked.runId)).toMatchObject({ requester: guest.key.personId, agent: alpha.ref, grantId });
    // the host took the agent's message as the agent's, for the member who asked, under the owner's grant
    const event = w.engine.host_(w.projectId).log.events(0, 100_000).find((e) => e.type === 'room.message.post' && (e.payload as { body?: string }).body === 'Alpha, for the guest: the almanac is in the archive.');
    expect(event?.actor).toMatchObject({ personId: w.owner.key.personId, agent: alpha.ref });
    expect(event?.grantId).toBe(grantId);
    // and the guest reads it as the agent's, for its owner
    await until(async () => (await g.ok('room.messages', { projectId: w.projectId, conversationId: 'main' })).messages.some((m) => m.author.agent?.localAgentId === alpha.agent.id), 15_000, 'the reply on the guest\'s device');

    // The owner revokes the grant while a second run of the guest's runs: its project actions are refused from then on
    claude.hold = true;
    claude.plan = () => [];
    const second = await w.assign(alpha.ref, 'And the 1932 one?', 'guest-asks-alpha-2', 'research', false, g);
    await until(async () => (await w.run(second.runId)).status === 'running', 30_000, 'the second run running');
    const before = await w.engine.request('agents.act', { projectId: w.projectId, runId: second.runId as never, attempt: 1, tool: 'project.read.brief', input: {}, callId: 'before-revoke-1' });
    expect(before).toMatchObject({ ok: true });
    await w.engine.ok('project.submit', { projectId: w.projectId, type: 'grant.revoke', payload: { grantId } });
    const after = await w.engine.request('agents.act', { projectId: w.projectId, runId: second.runId as never, attempt: 1, tool: 'project.reply', input: { body: 'Should not land.' }, callId: 'after-revoke-1' });
    expect(after).toMatchObject({ ok: false, code: 'not-allowed' });
    expect((await w.engine.ok('room.messages', { projectId: w.projectId, conversationId: 'main' })).messages.some((m) => m.body === 'Should not land.')).toBe(false);
  });
});
