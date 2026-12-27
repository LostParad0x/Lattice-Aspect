import { afterEach, describe, expect, it } from 'vitest';
import { AGENT_LIMITS, type RunView } from '../../../../shared/collab/agents.js';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import { Caps, LOOPBACK_LAN, makeDevice, makePerson, testRoot, waitFor } from '../../binding/__tests__/harness.js';
import { SharedRunCoordinator } from '../coordinator.js';
import { AgentsTestEngine, StandInRuntime, stopAll } from './harness.js';

/**
 * Both people's agents in one shared project, on two real in-process engines over loopback (package 5A). Each person
 * offers a stand-in agent on their own device; each device runs the service's real coordination adapter over a stand-in
 * runtime (nothing starts a process or an agent).
 *
 * - An assignment is accepted by the host, claimed once by the agent's own device, run there, and its receipts replicate
 *   to the other device; a duplicate delivery (the same request key, the same initiating event under another key, the
 *   ready event again, a second claim command) starts nothing more.
 * - A cut after the runtime finished and before the host heard of it: the run shows disconnected, then outcome unknown
 *   (the engine's clock moved past the bound); the device restarts, its adapter asks the runtime's own record, and the run
 *   reconciles to completed without running again.
 * - A stop shows "stop requested" on both devices until the runtime confirms it.
 * - Another member cannot widen an offer; a removed member's accepted work is refused at the claim and declined.
 * - Usage detail reaches the other member only as each owner shares it.
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 3: two engines and the member's again after its restart), no
 * engine process, every engine stopped in afterEach even on failure, the test limited by its timeout, 127.0.0.1 only, no
 * multicast. Clocks: each agents service reads its own injected clock for receipts and the unknown-outcome bound.
 */

const caps = new Caps(6);
afterEach(async () => { await stopAll(); }, 30_000);

async function until(check: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`Timed out after ${ms} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}

const addressesOf = async (e: AgentsTestEngine) => (await e.ok('net.status', {})).listen.filter((l) => l.startsWith('/ip4/127.0.0.1/tcp/'));
const runOn = async (e: AgentsTestEngine, projectId: SharedProjectId, runId: string): Promise<RunView | null> => {
  const r = await e.request('agents.run', { projectId, runId: runId as never });
  return r.ok ? r.run : null;
};
const stateOn = async (e: AgentsTestEngine, projectId: SharedProjectId, runId: string) => (await runOn(e, projectId, runId))?.state ?? null;
const terms = { provider: 'anthropic', capacity: 1, scopes: ['project'], categories: ['discussion', 'research', 'editing'] as const, paused: false, maxTurns: 20, maxHops: 1 };
const ask = (agent: { personId: string; deviceId: string; localAgentId: string }, initiating: string, requestKey?: string) => ({
  agent, category: 'research' as const, scopeId: 'project', taskId: null, expectedTaskRevision: null, dependsOn: [], source: { kind: 'none' as const, ref: null, hash: null },
  brief: 'Find the 1931 almanac and say where it is kept.', budget: { turns: 5 }, output: { kind: 'conversation' as const, id: 'main' },
  initiating: { kind: 'message' as const, id: initiating }, discussionOnly: false, parentRunId: null, grantId: null, idempotent: false, ...(requestKey ? { requestKey } : {}),
});

describe('both people\'s agents in a shared project, on two engines', () => {
  it('assigns, claims once, runs on the right device, replicates receipts, reconciles a cut, confirms stops and refuses what it must', { timeout: 240_000 }, async () => {
    const owner = makePerson('Owner'), guest = makePerson('Guest');
    const ownerDev = await makeDevice(owner), guestDev = await makeDevice(guest);
    const rootA = testRoot('agents-a'), rootB = testRoot('agents-b');
    let skewA = 0;
    const a = await AgentsTestEngine.start('host', rootA, caps, { now: () => Date.now() + skewA });
    let b = await AgentsTestEngine.start('member', rootB, caps);
    for (const e of [a, b]) await e.ok('net.configure', LOOPBACK_LAN);
    await a.provide(ownerDev);
    await b.provide(guestDev);
    const { projectId } = await a.ok('project.create', { name: 'Field notes' });
    const inv = await a.ok('project.invite', { projectId, role: 'contributor', internet: false });
    await b.ok('project.join', { text: inv.text });
    await waitFor(() => b.replica(projectId).state === 'connected', 20_000, 'member connected');

    // each person offers a stand-in agent on their own device, says what it may do, and lets members use it
    const alpha = { personId: owner.key.personId, deviceId: ownerDev.device.deviceId, localAgentId: 'alpha' };
    const beta = { personId: guest.key.personId, deviceId: guestDev.device.deviceId, localAgentId: 'beta' };
    await a.ok('project.submit', { projectId, type: 'agent.offer', payload: { localAgentId: 'alpha', label: 'Alpha', runtime: 'claude' } });
    await b.ok('project.submit', { projectId, type: 'agent.offer', payload: { localAgentId: 'beta', label: 'Beta', runtime: 'codex' } });
    await until(async () => (await a.ok('agents.offers', { projectId })).offers.length === 2, 15_000, 'both offers on the host');
    expect((await a.ok('agents.offer.set', { projectId, localAgentId: 'alpha', ...terms, categories: [...terms.categories], usageShare: 'summary' })).durability).toBe('accepted');
    expect((await b.ok('agents.offer.set', { projectId, localAgentId: 'beta', ...terms, provider: 'openai', categories: [...terms.categories], usageShare: 'detail' })).durability).toBe('accepted');
    const grant = (localAgentId: string, n: string) => ({ grantId: `grant_${n.repeat(32)}`, grantee: { kind: 'members' }, agents: [localAgentId], actions: ['agent.run'], scopes: ['project'], duration: { kind: 'membership' }, expiresAt: null });
    await a.ok('project.submit', { projectId, type: 'grant.set', payload: grant('alpha', 'a') });
    await b.ok('project.submit', { projectId, type: 'grant.set', payload: grant('beta', 'b') });
    await until(async () => {
      const [x, y] = await Promise.all([a.ok('agents.offers', { projectId }), b.ok('agents.offers', { projectId })]);
      return [...x.offers, ...y.offers].every((o) => o.termsSet) && x.offers.length === 2 && y.offers.length === 2;
    }, 15_000, 'both offers with their terms on both devices');

    // another member cannot widen the owner's offer: refused by the host, the terms unchanged everywhere
    const widen = await b.ok('project.submit', { projectId, type: 'agent.terms.set', payload: { agent: alpha, ...terms, categories: ['deploy'], capacity: 8, usageShare: 'detail' }, requestKey: 'widen-alpha-1' });
    await until(async () => b.replica(projectId).commands.find((c) => c.key === widen.commandKey)?.durability === 'rejected', 15_000, 'the widening refused');
    expect(b.replica(projectId).commands.find((c) => c.key === widen.commandKey)?.reason?.code).toMatch(/not-allowed/i);
    expect((await b.ok('agents.offers', { projectId })).offers.find((o) => o.ref.localAgentId === 'alpha')).toMatchObject({ capacity: 1, categories: ['discussion', 'research', 'editing'], mine: false, here: false });

    // who would answer, before anything is sent
    const plan = await b.ok('agents.plan', { projectId, agents: [alpha, beta], category: 'research', scopeId: 'project' });
    expect(plan.entries.map((e) => [e.ref.localAgentId, e.answer])).toEqual([['alpha', 'available'], ['beta', 'available']]);
    expect((await b.ok('agents.plan', { projectId, agents: [alpha], category: 'testing', scopeId: 'project' })).entries[0]!.answer).toBe('not-for-this');

    // each device's adapter over its own stand-in runtime
    const runtimeA = new StandInRuntime('Alpha'), runtimeB = new StandInRuntime('Beta');
    let coordA = new SharedRunCoordinator(a, runtimeA, { claimDelayMs: 100 }).attach();
    let coordB = new SharedRunCoordinator(b, runtimeB, { claimDelayMs: 100 }).attach();

    // ---- 1. the guest asks the owner's agent: accepted by the host, claimed once on the owner's device, receipts replicate
    const first = await b.ok('agents.assign', { projectId, ...ask(alpha, 'msg-almanac-1', 'assign-alpha-1') });
    expect((await b.ok('agents.assign', { projectId, ...ask(alpha, 'msg-almanac-1', 'assign-alpha-1') })).runId).toBe(first.runId);
    // the same initiating event under another key plans nothing more
    const again = await b.ok('agents.assign', { projectId, ...ask(alpha, 'msg-almanac-1', 'assign-alpha-2') });
    expect([again.durability, again.code]).toEqual(['rejected', 'exists']);
    await until(async () => (await stateOn(b, projectId, first.runId)) === 'completed', 20_000, 'the first run completed, seen by the guest');
    const seen = (await b.ok('agents.run', { projectId, runId: first.runId as never }));
    expect(seen.run).toMatchObject({ requester: guest.key.personId, agent: alpha, status: 'completed', outcome: 'completed', result: 'Alpha found the 1931 almanac.', attempt: 1 });
    expect(seen.receipts.map((r) => [r.stage, r.status, r.deviceId, r.requester])).toEqual([['started', 'running', alpha.deviceId, guest.key.personId], ['finished', 'completed', alpha.deviceId, guest.key.personId]]);
    expect(seen.receipts.every((r) => r.operationId === first.operationId && r.inputHash === runtimeA.contexts.get(first.runId)!.inputHash)).toBe(true);
    // run on the owner's device, from a fresh conversation, with typed project actions only
    expect(runtimeA.starts.get(first.runId)).toBe(1);
    expect(runtimeB.starts.size).toBe(0);
    const ctx = runtimeA.contexts.get(first.runId)!;
    expect(ctx).toMatchObject({ fresh: true, conversationKey: `shared-run:${projectId}:${first.runId}:1`, vault: 'owner-only', requester: guest.key.personId });
    expect(ctx.tools.every((t) => t.startsWith('project.'))).toBe(true);
    // a duplicate delivery: the ready event again, and a second claim command, start nothing
    await coordA.onEvent({ kind: 'event', event: 'agent-run-ready', projectId, runId: first.runId, attempt: 1 });
    await coordA.onEvent({ kind: 'event', event: 'agent-run-ready', projectId, runId: first.runId, attempt: 1 });
    const second = await a.ok('project.submit', { projectId, type: 'agent.run.claim', payload: { runId: first.runId, attempt: 1 } });
    expect([second.durability, second.code]).toEqual(['rejected', 'no-change']);
    expect(runtimeA.starts.get(first.runId)).toBe(1);

    // ---- 2. The owner asks the guest's agent; the guest's device is cut after its runtime finished and before the host heard
    runtimeB.mode = 'hold';
    const cut = await a.ok('agents.assign', { projectId, ...ask(beta, 'msg-tides-1', 'assign-beta-1') });
    await until(async () => runtimeB.starts.get(cut.runId) === 1 && (await stateOn(a, projectId, cut.runId)) === 'running', 20_000, 'the guest\'s agent running');
    await runtimeB.finish(cut.runId, true); // the runtime's own record says finished; the adapter never heard
    coordB.detach();
    await b.stop();
    await until(async () => (await stateOn(a, projectId, cut.runId)) === 'disconnected', 20_000, 'the run shown disconnected');
    expect((await runOn(a, projectId, cut.runId))).toMatchObject({ status: 'running', link: 'disconnected', outcome: 'pending' });
    skewA += AGENT_LIMITS.unknownAfterMs + 1_000;
    expect(await runOn(a, projectId, cut.runId)).toMatchObject({ state: 'outcome-unknown', outcome: 'unknown', status: 'running' });
    // the guest's device starts again from its data folder; its adapter asks the runtime's record and reports, never reruns
    b = await AgentsTestEngine.start('member again', rootB, caps);
    await b.ok('net.configure', LOOPBACK_LAN);
    await b.provide(guestDev);
    await b.ok('project.retry', { projectId, addrs: await addressesOf(a) });
    await waitFor(() => b.replica(projectId).state === 'connected', 20_000, 'member reconnected');
    coordB = new SharedRunCoordinator(b, runtimeB, { claimDelayMs: 100 }).attach();
    await until(async () => (await b.request('agents.local', { projectId })).ok === true, 10_000, 'the member\'s copy open');
    await coordB.reconcile(projectId);
    await until(async () => (await stateOn(a, projectId, cut.runId)) === 'completed', 20_000, 'the cut run reconciled to completed');
    expect(await runOn(a, projectId, cut.runId)).toMatchObject({ outcome: 'completed', link: 'connected', result: 'Beta found the 1931 almanac.' });
    expect(runtimeB.starts.get(cut.runId)).toBe(1);
    expect((await a.ok('agents.run', { projectId, runId: cut.runId as never })).receipts.at(-1)).toMatchObject({ stage: 'reconciled', status: 'completed', deviceId: beta.deviceId });

    // ---- 3. a stop stays "stop requested" on both devices until the runtime confirms it
    runtimeA.mode = 'hold';
    runtimeA.holdStops = true;
    const long = await b.ok('agents.assign', { projectId, ...ask(alpha, 'msg-long-1', 'assign-alpha-long') });
    await until(async () => (await stateOn(b, projectId, long.runId)) === 'running', 20_000, 'the long run running');
    const stop = await b.ok('agents.cancel', { projectId, runId: long.runId as never });
    expect(stop.durability).toBe('accepted');
    await until(async () => runtimeA.stopAsked.has(long.runId), 15_000, 'the owner\'s runtime asked to stop');
    await until(async () => (await stateOn(b, projectId, long.runId)) === 'cancel-requested', 15_000, 'stop requested on the guest');
    expect(await stateOn(a, projectId, long.runId)).toBe('cancel-requested');
    await new Promise((resolve) => setTimeout(resolve, 800));
    expect([await stateOn(a, projectId, long.runId), await stateOn(b, projectId, long.runId)]).toEqual(['cancel-requested', 'cancel-requested']);
    runtimeA.confirmStop(long.runId);
    await until(async () => (await stateOn(b, projectId, long.runId)) === 'stopped', 15_000, 'the stop confirmed on the guest');
    expect(await runOn(a, projectId, long.runId)).toMatchObject({ state: 'stopped', cancellation: 'confirmed', outcome: 'stopped' });

    // usage: each owner's own sharing choice decides what the other member sees; nothing is added into one allowance
    const usageOnB = (await b.ok('agents.usage', { projectId })).people;
    expect(usageOnB.find((p) => p.personId === owner.key.personId)).toMatchObject({ shared: 'summary', measured: { runs: 1, tokensIn: 0, tokensOut: 0, durationMs: 1500 } });
    const usageOnA = (await a.ok('agents.usage', { projectId })).people;
    expect(usageOnA.find((p) => p.personId === guest.key.personId)).toMatchObject({ shared: 'detail', measured: { runs: 1, tokensIn: 120, tokensOut: 30 } });

    // ---- 4. a removed member's accepted work is refused at the claim and declined; they can ask for nothing more
    coordA.detach();
    runtimeA.mode = 'auto';
    const late = await b.ok('agents.assign', { projectId, ...ask(alpha, 'msg-late-1', 'assign-alpha-late') });
    expect(late.durability).toBe('accepted');
    await a.ok('project.submit', { projectId, type: 'member.remove', payload: { personId: guest.key.personId } });
    coordA = new SharedRunCoordinator(a, runtimeA, { claimDelayMs: 100 }).attach();
    await until(async () => (await runOn(a, projectId, late.runId))?.status === 'failed', 20_000, 'the removed member\'s run declined');
    expect(await runOn(a, projectId, late.runId)).toMatchObject({ reason: 'access', outcome: 'failed' });
    expect(runtimeA.starts.get(late.runId)).toBeUndefined();
    const after = await b.request('agents.assign', { projectId, ...ask(alpha, 'msg-after-1', 'assign-alpha-after') });
    expect(after.ok === false || after.durability === 'rejected' || after.durability === 'reconcile').toBe(true);
    coordA.detach();
    coordB.detach();
  });
});
