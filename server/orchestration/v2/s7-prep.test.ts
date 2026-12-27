import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { Hono, type Context } from 'hono';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  canonicalManagedAgentId,
  formatAmbiguousAgentIdError,
  legacyParticipantAgentId,
  legacyTeamParticipantAgentId,
  resolveAgentIdTarget,
} from '../../agents/agent-id.js';
import type { ManagedSessions } from '../../agents/managed/service.js';
import { LatticePersistenceOwner } from '../../db/persistence-owner.js';
import { OutboxError } from '../../db/outbox.js';
import { coded } from '../../lib/http.js';
import { sameKey } from '../../lib/page-key.js';
import { DEFAULT_NATIVE_HOST_FLAGS, readNativeHostFlags } from '../../native-hosts/flags.js';
import { TeamEngineExclusionGuard } from '../engine-guard.js';
import { RoomService } from '../rooms.js';
import { RevisionReviewStore } from '../revision-reviews.js';
import { DraftStore } from '../../drafts/store.js';
import {
  createIssueServiceBacklogAdapter,
  createManagedWakeDispatchAdapter,
  fromPersistentAgentId,
  legacyOrchestrationAgentId,
  matchesManagedSessionAgentId,
  OWNER_REVIEW_AGENT_ID,
  resolvePersistentAgentId,
  resolveSessionAgentIds,
  syncManagedAgentsToRegistry,
  toLegacyPersistentAgentId,
  toPersistentAgentId,
  type ManagedActionOutcomeLike,
  type ManagedSessionLike,
  type ManagedWakeTarget,
} from './live-bridges.js';
import { createAppHumanOwnerVerifier } from './owner-verifier.js';
import { registerSwarmRoutes, type SwarmNativeHostsLike, type SwarmStateResponse } from './routes.js';
import { DecisionLedgerError } from './decision-ledger.js';
import { OrchestrationV2Facade, OrchestrationV2FacadeError } from './service-facade.js';

const APPROVAL_TOKEN = 's7-prep-approval-token-7a6b5c4d3e2f1098';
const TRUSTED_ORIGIN = 'http://127.0.0.1:4871';
const BASE_MS = 1_765_000_000_000;

function futureGrantExpiry(offsetMs = 3_600_000): string {
  return new Date(Date.now() + offsetMs).toISOString();
}

function createDirLink(targetDir: string, linkPath: string): void {
  fs.symlinkSync(targetDir, linkPath, process.platform === 'win32' ? 'junction' : 'dir');
}

interface FakeManagedAction {
  id: string;
  sessionId: string;
  idempotencyKey: string;
  text: string;
  delivery: 'pending' | 'acknowledged' | 'failed' | 'cancelled' | 'unknown';
  settled: boolean;
  uncertain: boolean;
  error?: string;
  terminalResult?: { state: string; error?: string };
}

interface S7Harness {
  readonly dir: string;
  readonly owner: LatticePersistenceOwner;
  readonly facade: OrchestrationV2Facade;
  readonly reviews: RevisionReviewStore;
  readonly engineGuard: TeamEngineExclusionGuard;
  readonly sessions: Array<ManagedSessionLike & { execution: string }>;
  readonly actions: Map<string, FakeManagedAction>;
  readonly managedSend: ReturnType<typeof vi.fn>;
  readonly managedInterrupt: ReturnType<typeof vi.fn>;
  readonly managedCancel: ReturnType<typeof vi.fn>;
  readonly managedTarget: ManagedWakeTarget;
  readonly settleAction: (actionId: string, state: 'finished' | 'failed' | 'cancelled' | 'unknown', opts?: { error?: string; replyText?: string }) => void;
  readonly app: Hono;
  readonly offApp: Hono;
  pauseReason: string | undefined;
}

const activeOwners: LatticePersistenceOwner[] = [];
const tempDirs: string[] = [];

afterEach(async () => {
  while (activeOwners.length > 0) {
    await activeOwners.pop()!.close();
  }
  while (tempDirs.length > 0) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

function makeRequireApproval(): (c: Context) => void {
  return (c: Context) => {
    if (c.req.header('origin') !== TRUSTED_ORIGIN) {
      throw coded('Confirmations are accepted only from the Lattice Aspect page itself.', 'FORBIDDEN');
    }
    if (!sameKey(c.req.header('x-agentic-os-approval'), APPROVAL_TOKEN)) {
      throw coded('This confirmation is from an earlier start of Lattice Aspect.', 'FORBIDDEN');
    }
  };
}

function approvedHeaders(): Record<string, string> {
  return {
    'content-type': 'application/json',
    origin: TRUSTED_ORIGIN,
    'x-agentic-os-approval': APPROVAL_TOKEN,
  };
}

async function createS7Harness(options: { readonly wired?: boolean; readonly initialPause?: string } = {}): Promise<S7Harness> {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-s7-prep-'));
  tempDirs.push(dir);
  const owner = await LatticePersistenceOwner.open(dir);
  activeOwners.push(owner);

  let pauseReason = options.initialPause;
  const projects = [{ id: 'alpha', name: 'Alpha Project' }];
  const sessions: Array<ManagedSessionLike & { execution: string }> = [
    { id: 'sess-coord-1', title: 'Coordinator', provider: 'claude', projectId: 'alpha', cwd: 'C:/worktrees/alpha/coord-1', configVersion: 3, execution: 'idle' },
    { id: 'sess-worker-1', title: 'Worker One', provider: 'codex', projectId: 'alpha', cwd: 'C:/worktrees/alpha/worker-1', configVersion: 2, execution: 'idle' },
    { id: 'sess-worker-2', title: 'Worker Two', provider: 'local', projectId: 'alpha', cwd: 'C:/worktrees/alpha/worker-2', configVersion: 4, execution: 'idle' },
    { id: 'sess-cursor-old', title: 'Retired Cursor', provider: 'cursor', projectId: 'alpha', cwd: 'C:/worktrees/alpha/cursor-old', execution: 'idle' },
  ];
  let scopedWorkerSeq = 0;

  const actions = new Map<string, FakeManagedAction>();
  const actionTexts = new Map<string, string>();
  const changeListeners = new Set<() => void>();
  let actionSeq = 0;

  const emitChange = (): void => {
    for (const listener of [...changeListeners]) {
      listener();
    }
  };

  const managedSend = vi.fn(
    async (
      sessionId: string,
      input: { idempotencyKey: string; text: string },
      opts?: { onlyIf?: () => string | undefined; messageOrigin?: 'aura' | 'room' | 'agent-review' | 'swarm' },
    ) => {
      const refusal = opts?.onlyIf?.();
      if (refusal) {
        throw coded(refusal, 'CONFLICT');
      }
      const existing = [...actions.values()].find((a) => a.idempotencyKey === input.idempotencyKey);
      if (existing) return existing;
      const session = sessions.find((s) => s.id === sessionId);
      if (!session) throw coded('Managed session not found.', 'NOT_FOUND');
      if (session.provider === 'cursor') throw coded('Cursor (removed)', 'UNAVAILABLE');
      actionSeq += 1;
      const id = `act_${actionSeq}`;
      const act: FakeManagedAction = {
        id,
        sessionId,
        idempotencyKey: input.idempotencyKey,
        text: input.text,
        delivery: 'acknowledged',
        settled: false,
        uncertain: false,
      };
      actions.set(id, act);
      session.execution = 'running';
      return act;
    },
  );

  const managedInterrupt = vi.fn(async (sessionId: string) => {
    const session = sessions.find((s) => s.id === sessionId);
    if (!session || session.execution !== 'running') {
      throw coded('No active turn owned by this service is running.', 'CONFLICT');
    }
    session.execution = 'idle';
    for (const act of actions.values()) {
      if (act.sessionId === sessionId && !act.settled) {
        act.delivery = 'cancelled';
        act.settled = true;
        act.terminalResult = { state: 'cancelled', error: 'Interrupted by Swarm Stop' };
      }
    }
    emitChange();
    return { ok: true };
  });

  const managedCancel = vi.fn((actionId: string) => {
    const act = actions.get(actionId);
    if (act && act.delivery === 'pending') {
      act.delivery = 'cancelled';
      act.settled = true;
      emitChange();
    }
  });

  const managedTarget: ManagedWakeTarget = {
    list: () => sessions,
    send: managedSend,
    interrupt: managedInterrupt,
    cancel: managedCancel,
    actionOutcome: (actionId: string): ManagedActionOutcomeLike | undefined => {
      const act = actions.get(actionId);
      if (!act) return undefined;
      return {
        action: {
          id: act.id,
          sessionId: act.sessionId,
          delivery: act.delivery,
          ...(act.error ? { error: act.error } : {}),
          ...(act.terminalResult ? { terminalResult: act.terminalResult } : {}),
        },
        settled: act.settled,
        uncertain: act.uncertain,
      };
    },
    actionText: (actionId: string) => ({ text: actionTexts.get(actionId) ?? '' }),
    onChange: (listener: () => void) => {
      changeListeners.add(listener);
      return () => {
        changeListeners.delete(listener);
      };
    },
  };

  const settleAction = (
    actionId: string,
    state: 'finished' | 'failed' | 'cancelled' | 'unknown',
    opts: { error?: string; replyText?: string } = {},
  ): void => {
    const act = actions.get(actionId);
    if (!act) throw new Error(`Unknown fake action: ${actionId}`);
    if (opts.replyText) actionTexts.set(actionId, opts.replyText);
    act.settled = true;
    act.uncertain = state === 'unknown';
    act.delivery = state === 'cancelled' ? 'cancelled' : state === 'unknown' ? 'unknown' : 'acknowledged';
    act.error = opts.error;
    act.terminalResult = { state, ...(opts.error ? { error: opts.error } : {}) };
    const session = sessions.find((s) => s.id === act.sessionId);
    if (session) session.execution = state === 'unknown' ? 'unknown' : 'idle';
    emitChange();
  };

  const engineGuard = new TeamEngineExclusionGuard();
  const ownerVerifier = createAppHumanOwnerVerifier({
    expectedApprovalToken: () => APPROVAL_TOKEN,
    expectedOwnerId: 'owner',
  });

  const ref: { facade?: OrchestrationV2Facade } = {};
  const wakeAdapter = createManagedWakeDispatchAdapter({
    getManaged: () => managedTarget,
    getWakeNegotiator: () => ref.facade?.wakeNegotiator,
    getPause: () => ({ holding: () => pauseReason }),
    isRunBlocked: (runId) => Boolean(ref.facade?.isRunStoppedOrPaused(runId)),
    isAgentRemoved: (runId, agentId) => Boolean(ref.facade?.isAgentRemovedFromRun(runId, agentId)),
    ...(options.wired ? {
      validateRunGrant: info => ref.facade?.validateWakeGrant(info.runId, { ...info, includeCurrentMessageInCap: true }),
      onWakeActionDispatched: info => ref.facade?.recordWakeActionDispatched(info),
    } : {}),
  });

  const facade = new OrchestrationV2Facade({
    db: owner.db,
    verifyHumanOwner: ownerVerifier,
    wakeAdapter,
    getManaged: () => managedTarget,
    provisionScopedWorker: (req) => {
      scopedWorkerSeq += 1;
      const id = `sess-scoped-${scopedWorkerSeq}`;
      const worktreePath = req.worktreePath ?? `C:/worktrees/${req.runId}/scoped-${scopedWorkerSeq}`;
      const session: ManagedSessionLike & { execution: string } = {
        id,
        title: `Scoped ${req.label ?? `Worker ${scopedWorkerSeq}`}`,
        provider: req.provider ?? 'codex',
        projectId: 'alpha',
        cwd: worktreePath,
        execution: 'idle',
        config: {
          role: req.role ?? 'edit',
          policy: req.policy ?? 'workspace',
          network: req.network ?? 'off',
        },
      };
      sessions.push(session);
      return { session, worktreePath, branch: `swarm/${req.runId}/scoped-${scopedWorkerSeq}` };
    },
    getPause: () => ({ holding: () => pauseReason }),
    engineGuard,
    createBacklogIssue: createIssueServiceBacklogAdapter({
      getIssues: () => undefined,
      getProjects: () => projects,
    }),
  });
  ref.facade = facade;

  const reviews = new RevisionReviewStore(owner.db, {
    reviewService: facade.reviews,
    routingAdapter: facade.createReviewFindingRoutingAdapter(),
    verifyHumanOwner: ownerVerifier,
  });

  const mount = (enabled: boolean): Hono => {
    const hosts: SwarmNativeHostsLike = {
      flags: { ...DEFAULT_NATIVE_HOST_FLAGS, orchestrationV2: enabled, worktreePool: enabled },
      orchestrationV2: enabled ? facade : undefined,
      revisionReviews: enabled ? reviews : undefined,
      worktreePool: undefined,
      supervisedRuntimeHost: undefined,
    };
    const app = new Hono();
    const api = new Hono();
    registerSwarmRoutes(api, {
      getNativeHosts: () => hosts,
      getManaged: () => managedTarget,
      getProjects: () => projects,
      getIssues: () => undefined,
      getPause: () => ({ holding: () => pauseReason }),
      requireApproval: makeRequireApproval(),
    });
    app.route('/api', api);
    return app;
  };

  return {
    dir,
    owner,
    facade,
    reviews,
    engineGuard,
    sessions,
    actions,
    managedSend,
    managedInterrupt,
    managedCancel,
    managedTarget,
    settleAction,
    app: mount(true),
    offApp: mount(false),
    get pauseReason() {
      return pauseReason;
    },
    set pauseReason(next: string | undefined) {
      pauseReason = next;
    },
  };
}

describe('Stage 7 Prep — WP-4 Orchestration Backend', () => {
  it('Req 1: dispatches parallel workers through ordinary send path, wakes coordinator on worker_done with zero polling/human relay, and enforces run grant + pause', async () => {
    const h = await createS7Harness();
    syncManagedAgentsToRegistry({
      db: h.owner.db,
      wakeNegotiator: h.facade.wakeNegotiator,
      sessions: h.sessions,
    });

    const coordId = toPersistentAgentId('sess-coord-1');
    const w1Id = toPersistentAgentId('sess-worker-1');
    const w2Id = toPersistentAgentId('sess-worker-2');

    const run = h.facade.runs.createRun({
      title: 'Parallel Worker Dispatch & Wake',
      projectId: 'proj_alpha',
      coordinatorAgentId: coordId,
      initialStatus: 'running',
    });

    // Authorize run grant scope (Amendment 4 + R11a explicit opt-in attachment): allows w1 + w2 up to 2 dispatches inside this grant.
    h.facade.authorizeRunGrant(run.id, {
      authorizedBy: 'owner',
      allowedAgentIds: [w1Id, w2Id],
      attachAgentIds: [w1Id, w2Id],
      maxDispatches: 2,
      expiresAt: futureGrantExpiry(),
    });

    const t1 = h.facade.runs.createTask({
      runId: run.id,
      title: 'Build shader',
      description: 'Implement shader pass',
      assignedAgentId: w1Id,
    });
    const t2 = h.facade.runs.createTask({
      runId: run.id,
      title: 'Build audio',
      description: 'Implement audio DSP',
      assignedAgentId: w2Id,
    });
    const t3 = h.facade.runs.createTask({
      runId: run.id,
      title: 'Compose scene',
      description: 'Needs T1 + T2',
      assignedAgentId: w1Id,
      dependsOnTaskIds: [t1.id, t2.id],
    });

    // Global pause blocks dispatch with zero sends.
    h.pauseReason = 'Paused by owner';
    await expect(
      h.facade.dispatchTask({ runId: run.id, taskId: t1.id, agentId: w1Id }),
    ).rejects.toThrowError(/pause/i);
    expect(h.managedSend).toHaveBeenCalledTimes(0);

    // Release pause -> dispatch T1 and T2 concurrently through ordinary managed.send path.
    h.pauseReason = undefined;
    const d1 = await h.facade.dispatchTask({ runId: run.id, taskId: t1.id, agentId: w1Id });
    const d2 = await h.facade.dispatchTask({ runId: run.id, taskId: t2.id, agentId: w2Id });

    expect(d1.dispatch.executionState).toBe('running');
    expect(d2.dispatch.executionState).toBe('running');
    expect(d1.actionId).toBeTruthy();
    expect(d2.actionId).toBeTruthy();
    expect(h.managedSend).toHaveBeenCalledTimes(2);
    expect(h.managedSend.mock.calls[0]![2]?.messageOrigin).toBe('swarm');

    // Beyond grant (3rd dispatch when maxDispatches=2) requires new authorization!
    const tExtra = h.facade.runs.createTask({
      runId: run.id,
      title: 'Extra task beyond grant',
      description: 'Exceeds maxDispatches',
      assignedAgentId: w1Id,
    });
    await expect(
      h.facade.dispatchTask({ runId: run.id, taskId: tExtra.id, agentId: w1Id }),
    ).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });

    // Worker 1 finishes -> reactive onChange settles d1, completes t1, and wakes coordinator via worker_done with ZERO polling!
    h.settleAction(d1.actionId!, 'finished', { replyText: 'Shader compiled cleanly' });
    await h.facade.flushSettlements();

    expect(h.facade.runs.getDispatch(d1.dispatch.id)?.resultState).toBe('succeeded');
    expect(h.facade.runs.getDispatch(d1.dispatch.id)?.executionState).toBe('execution_ended');
    expect(h.facade.runs.getTask(t1.id)?.status).toBe('completed');
    expect(h.facade.runs.getTask(t3.id)?.status).toBe('blocked');
    // Coordinator received worker_done wake through ordinary send path!
    expect(h.managedSend).toHaveBeenCalledTimes(3);
    expect(h.managedSend.mock.calls[2]![0]).toBe('sess-coord-1');
    expect(h.managedSend.mock.calls[2]![1].text).toContain('worker_done');

    // Settle coordinator's first wake turn, then Worker 2 finishes -> unblocks T3 and wakes coordinator again!
    const coordAction1 = (await h.managedSend.mock.results[2]!.value) as FakeManagedAction;
    h.settleAction(coordAction1.id, 'finished');
    h.settleAction(d2.actionId!, 'finished', { replyText: 'Audio DSP green' });
    await h.facade.flushSettlements();

    expect(h.facade.runs.getTask(t2.id)?.status).toBe('completed');
    expect(h.facade.runs.getTask(t3.id)?.status).toBe('ready');
    expect(h.managedSend).toHaveBeenCalledTimes(4);
    expect(h.managedSend.mock.calls[3]![0]).toBe('sess-coord-1');
    expect(h.managedSend.mock.calls[3]![1].text).toContain('worker_done');
  });

  it('Req 2 (CRITICAL): stopRun stops run + interrupts every active turn and never restarts; stopAgent and removeAgent isolate a single agent; HTTP routes are page-key + flag guarded', async () => {
    const h = await createS7Harness();
    syncManagedAgentsToRegistry({
      db: h.owner.db,
      wakeNegotiator: h.facade.wakeNegotiator,
      sessions: h.sessions,
    });

    const coordId = toPersistentAgentId('sess-coord-1');
    const w1Id = toPersistentAgentId('sess-worker-1');
    const w2Id = toPersistentAgentId('sess-worker-2');

    // Create Run A with 2 running agents and test stopAgent + removeAgent on w1 while w2 keeps running.
    const runA = h.facade.runs.createRun({
      title: 'Single-Agent Stop & Remove Run',
      projectId: 'proj_alpha',
      coordinatorAgentId: coordId,
      initialStatus: 'running',
    });
    h.facade.authorizeRunGrant(runA.id, { authorizedBy: 'owner', attachAgentIds: [w1Id, w2Id], expiresAt: futureGrantExpiry() });
    const tA1 = h.facade.runs.createTask({ runId: runA.id, title: 'Worker 1 job', description: 'Run 1', assignedAgentId: w1Id });
    const tA2 = h.facade.runs.createTask({ runId: runA.id, title: 'Worker 2 job', description: 'Run 2', assignedAgentId: w2Id });

    const dA1 = await h.facade.dispatchTask({ runId: runA.id, taskId: tA1.id, agentId: w1Id });
    const dA2 = await h.facade.dispatchTask({ runId: runA.id, taskId: tA2.id, agentId: w2Id });

    // Truthful active-run / active-agent status in GET /swarm/state BEFORE stop.
    const stateBefore = (await (await h.app.request('/api/native-hosts/swarm/state')).json()) as SwarmStateResponse;
    const runAStateBefore = stateBefore.runs.find((r) => r.id === runA.id)!;
    expect(runAStateBefore.runningAgentIds).toEqual(expect.arrayContaining([w1Id, w2Id]));
    expect(runAStateBefore.canStop).toBe(true);

    // Unapproved stopAgent -> 403; flag-OFF stopRun -> 409.
    const unauthStop = await h.app.request(`/api/native-hosts/swarm/runs/${runA.id}/stop`, {
      method: 'POST',
      headers: { origin: TRUSTED_ORIGIN },
    });
    expect(unauthStop.status).toBe(403);

    const offStop = await h.offApp.request(`/api/native-hosts/swarm/runs/${runA.id}/stop`, {
      method: 'POST',
      headers: approvedHeaders(),
    });
    expect(offStop.status).toBe(409);

    // Stop ONLY Worker 1 via HTTP route.
    const stopW1Res = await h.app.request(`/api/native-hosts/swarm/runs/${runA.id}/agents/${w1Id}/stop`, {
      method: 'POST',
      headers: approvedHeaders(),
    });
    expect(stopW1Res.status).toBe(200);
    const stopW1Body = (await stopW1Res.json()) as { result: { interruptedTurn: boolean; stoppedDispatchIds: string[] } };
    expect(stopW1Body.result.interruptedTurn).toBe(true);
    expect(stopW1Body.result.stoppedDispatchIds).toContain(dA1.dispatch.id);
    expect(h.managedInterrupt).toHaveBeenCalledWith('sess-worker-1', expect.any(String));
    // Worker 2 and Run A are still running!
    expect(h.facade.runs.getRun(runA.id)?.status).toBe('running');
    expect(h.facade.runs.getDispatch(dA2.dispatch.id)?.executionState).toBe('running');

    // Remove Worker 1 from Run A via DELETE route.
    const removeW1Res = await h.app.request(`/api/native-hosts/swarm/runs/${runA.id}/agents/${w1Id}`, {
      method: 'DELETE',
      headers: approvedHeaders(),
    });
    expect(removeW1Res.status).toBe(200);
    const removeW1Body = (await removeW1Res.json()) as { result: { removed: boolean; unassignedTaskIds: string[] } };
    expect(removeW1Body.result.removed).toBe(true);
    expect(removeW1Body.result.unassignedTaskIds).toContain(tA1.id);
    expect(h.facade.runs.getTask(tA1.id)?.assignedAgentId).toBeUndefined();
    // Removed agent cannot be re-dispatched into this run!
    await expect(
      h.facade.dispatchTask({ runId: runA.id, taskId: tA1.id, agentId: w1Id }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    // Now stop the ENTIRE Run A via POST /runs/:id/stop -> interrupts Worker 2 immediately!
    const sendCountBeforeStop = h.managedSend.mock.calls.length;
    const stopRunRes = await h.app.request(`/api/native-hosts/swarm/runs/${runA.id}/stop`, {
      method: 'POST',
      headers: approvedHeaders(),
    });
    expect(stopRunRes.status).toBe(200);
    const stopRunBody = (await stopRunRes.json()) as {
      result: { run: { status: string }; stoppedDispatchIds: string[]; interruptedAgentIds: string[]; cancelledTaskIds: string[] };
    };
    expect(stopRunBody.result.run.status).toBe('cancelled');
    expect(stopRunBody.result.stoppedDispatchIds).toContain(dA2.dispatch.id);
    expect(stopRunBody.result.interruptedAgentIds).toContain(w2Id);
    expect(stopRunBody.result.cancelledTaskIds).toContain(tA2.id);
    expect(h.managedInterrupt).toHaveBeenCalledWith('sess-worker-2', expect.any(String));

    // Stopped run NEVER restarts by itself:
    await h.facade.flushSettlements();
    expect(h.managedSend.mock.calls.length).toBe(sendCountBeforeStop);
    expect(h.facade.runs.getRun(runA.id)?.status).toBe('cancelled');
    expect(() => h.facade.runs.transitionRun(runA.id, 'running')).toThrow();
    await expect(
      h.facade.dispatchTask({ runId: runA.id, taskId: tA2.id, agentId: w2Id }),
    ).rejects.toMatchObject({ code: 'INVALID_TRANSITION' });

    // State reflects truthful stopped status (canStop = false, runningAgentIds = []).
    const stateAfter = (await (await h.app.request('/api/native-hosts/swarm/state')).json()) as SwarmStateResponse;
    const runAStateAfter = stateAfter.runs.find((r) => r.id === runA.id)!;
    expect(runAStateAfter.status).toBe('cancelled');
    expect(runAStateAfter.runningAgentIds).toEqual([]);
    expect(runAStateAfter.removedAgentIds).toContain(w1Id);
    expect(runAStateAfter.canStop).toBe(false);
  });

  it('Req 3: handles legacy 2026-12-05 agent IDs safely across lookup, wake delivery, swarm state, and stop/remove without crashing or losing rows', async () => {
    const h = await createS7Harness();
    syncManagedAgentsToRegistry({
      db: h.owner.db,
      wakeNegotiator: h.facade.wakeNegotiator,
      sessions: h.sessions,
    });

    // Compute legacy 2026-12-05 agent ID for 'sess-worker-1' ('agent_sess-worker-1') and retired cursor ('agent_sess-cursor-old').
    const legacyW1 = toLegacyPersistentAgentId('sess-worker-1');
    const canonicalW1 = canonicalManagedAgentId('sess-worker-1');
    expect(legacyW1).toBe('agent_sess-worker-1');
    expect(legacyW1).not.toBe(canonicalW1);
    expect(matchesManagedSessionAgentId('sess-worker-1', legacyW1)).toBe(true);
    expect(matchesManagedSessionAgentId('sess-worker-1', canonicalW1)).toBe(true);

    // Reverse lookup resolves legacy 2026-12-05 ID back to the live managed session!
    expect(fromPersistentAgentId(legacyW1, h.sessions, h.facade.wakeNegotiator)?.id).toBe('sess-worker-1');

    // Seed pre-existing 2026-12-05 SQLite rows using the legacy agent ID.
    const nowIso = new Date(BASE_MS).toISOString();
    h.owner.db.rawDb
      .prepare(
        `INSERT INTO agents(
          id, handle, display_name, hue, persona, role_defaults_json, trust_tier,
          preferred_provider, status, config_version, created_at, updated_at
        ) VALUES (?, 'legacy-worker-one', 'Legacy Worker One', 180, '', '{"role":"edit","policy":"workspace","network":"off"}',
          'standard', 'codex', 'active', 1, ?, ?)`,
      )
      .run(legacyW1, nowIso, nowIso);
    h.facade.wakeNegotiator.registerCapability(legacyW1, { mode: 'native_managed', nowMs: BASE_MS });

    const legacyRun = h.facade.runs.createRun({
      title: '2026-12-05 Trial Run',
      projectId: 'proj_alpha',
      coordinatorAgentId: legacyW1,
      initialStatus: 'running',
    });
    const legacyTask = h.facade.runs.createTask({
      runId: legacyRun.id,
      title: 'Legacy trial task',
      description: 'Created under legacy ID scheme',
      assignedAgentId: legacyW1,
    });
    h.facade.mailbox.send({
      recipientAgentId: legacyW1,
      senderKind: 'human',
      senderId: 'owner',
      runId: legacyRun.id,
      taskId: legacyTask.id,
      kind: 'peer_note',
      payload: { text: 'Legacy queued note' },
    });

    // GET /swarm/state reads cleanly without crashing and surfaces legacy pending mail on the live agent!
    const stateRes = await h.app.request('/api/native-hosts/swarm/state');
    expect(stateRes.status).toBe(200);
    const state = (await stateRes.json()) as SwarmStateResponse;
    expect(state.runs.some((r) => r.id === legacyRun.id)).toBe(true);
    const w1Summary = state.agents.find((a) => a.managedSessionId === 'sess-worker-1');
    expect(w1Summary?.pendingMailCount).toBe(1);

    // Wake dispatch to legacy ID resolves live session and delivers!
    const legacyWake = await h.facade.mailbox.enqueueAndDispatch({
      recipientAgentId: legacyW1,
      senderKind: 'system',
      senderId: 'coordinator',
      runId: legacyRun.id,
      kind: 'wake_notice',
      payload: { text: 'Legacy wake delivery check' },
    });
    expect(legacyWake.outcome).toBe('delivered');
    expect(h.managedSend).toHaveBeenCalledWith('sess-worker-1', expect.anything(), expect.anything());

    // Retired cursor legacy ID is STILL blocked!
    const legacyCursor = toLegacyPersistentAgentId('sess-cursor-old');
    const cursorRoute = await h.app.request('/api/native-hosts/swarm/mailbox/send', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ recipientAgentId: legacyCursor, kind: 'peer_note', text: 'Must fail' }),
    });
    expect(cursorRoute.status).toBe(403);

    // removeAgent with canonical ID cleans up the legacy-ID task & coordinator on the 2026-12-05 run!
    const removed = await h.facade.removeAgent(legacyRun.id, canonicalW1);
    expect(removed.removed).toBe(true);
    expect(removed.unassignedTaskIds).toContain(legacyTask.id);
    expect(removed.clearedCoordinator).toBe(true);
  });

  it('Req 4: enforces single-engine mutual exclusion between legacy TeamService and OrchestrationV2Facade on the same team', async () => {
    const h = await createS7Harness();
    syncManagedAgentsToRegistry({
      db: h.owner.db,
      wakeNegotiator: h.facade.wakeNegotiator,
      sessions: h.sessions,
    });
    const teamDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-s7-team-'));
    tempDirs.push(teamDataDir);
    const teamWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-s7-repo-'));
    tempDirs.push(teamWorkDir);

    const fakeManagedSession = {
      id: 'sess-worker-1',
      key: 'k1',
      provider: 'codex',
      title: 'Worker One',
      cwd: teamWorkDir,
      projectId: 'alpha',
      execution: 'idle',
      binding: { kind: 'pending' },
      config: { role: 'edit', policy: 'workspace', access: 'restricted', network: 'off', approvals: 'ask' },
      createdAt: new Date(BASE_MS).toISOString(),
      updatedAt: new Date(BASE_MS).toISOString(),
    };
    const fakeManaged = {
      get: (id: string) => {
        if (id === 'sess-worker-1') return fakeManagedSession;
        throw coded('Not found', 'NOT_FOUND');
      },
      list: () => [fakeManagedSession],
      activation: () => undefined,
      liveView: () => ({ pending: 0 }),
      hasPending: () => false,
      onMessageJournal: () => () => {},
      onChange: () => () => {},
      sendActionId: () => undefined,
      actionOutcome: () => undefined,
    } as unknown as ManagedSessions;

    const rooms = new RoomService({
      dataDir: teamDataDir,
      managed: fakeManaged,
      drafts: new DraftStore(teamDataDir),
      projects: () => [{ id: 'alpha', name: 'Alpha', rootPath: teamWorkDir }],
      engineGuard: h.engineGuard,
    });

    const createdTeam = rooms.teams.create({
      idempotencyKey: 'team-mutex-1',
      name: 'Mutex Team',
      objective: 'Verify single engine per team',
      projectId: 'alpha',
      participants: [{ sessionId: 'sess-worker-1', handle: 'worker', role: 'Implementer' }],
    });
    const teamId = createdTeam.team.id;

    // 1) Legacy Team Run starts -> Orchestration V2 MUST be blocked on the same teamId!
    rooms.teams.startRun(teamId, { key: 'legacy-run-1' });
    expect(h.engineGuard.ownerOf(teamId)?.engine).toBe('legacy');

    const v2Run = h.facade.runs.createRun({
      title: 'Blocked V2 Run',
      projectId: 'proj_alpha',
      coordinatorAgentId: toPersistentAgentId('sess-coord-1'),
      initialStatus: 'pending',
    });
    h.facade.bindRunToTeam(v2Run.id, teamId);
    // Orion Q2: starting without a RunGrant fails closed with AUTHORITY_DENIED.
    try {
      h.facade.startRun(v2Run.id);
      expect.unreachable('Expected AUTHORITY_DENIED for grantless startRun');
    } catch (err) {
      expect(err).toBeInstanceOf(OrchestrationV2FacadeError);
      expect((err as OrchestrationV2FacadeError).code).toBe('AUTHORITY_DENIED');
    }
    h.facade.authorizeRunGrant(v2Run.id, { authorizedBy: 'owner', expiresAt: futureGrantExpiry() });
    expect(() => h.facade.startRun(v2Run.id)).toThrowError(OrchestrationV2FacadeError);
    try {
      h.facade.startRun(v2Run.id);
    } catch (err) {
      expect((err as OrchestrationV2FacadeError).code).toBe('CONFLICT');
    }

    // Stop legacy run -> guard releases -> V2 run can now start!
    rooms.teams.stopRun(teamId);
    expect(h.engineGuard.ownerOf(teamId)).toBeUndefined();

    const startedV2 = h.facade.startRun(v2Run.id);
    expect(startedV2.status).toBe('running');
    expect(h.engineGuard.ownerOf(teamId)?.engine).toBe('v2');

    // 2) While V2 owns teamId -> legacy TeamService.startRun MUST throw CONFLICT and schedule() returns false!
    let legacyBlocked: unknown;
    try {
      rooms.teams.startRun(teamId, { key: 'legacy-run-2' });
    } catch (err) {
      legacyBlocked = err;
    }
    expect((legacyBlocked as { code?: string })?.code).toBe('CONFLICT');
    expect(rooms.teams.schedule(teamId)).toBe(false);

    // Stopping V2 run releases guard -> legacy Team Run can start again cleanly!
    await h.facade.stopRun(v2Run.id);
    expect(h.engineGuard.ownerOf(teamId)).toBeUndefined();
    const restartedLegacy = rooms.teams.startRun(teamId, { key: 'legacy-run-3' });
    expect(restartedLegacy.team.run?.state).toBe('running');
    rooms.teams.stopRun(teamId);
    await rooms.stop();
  });

  it('Req 5 (Must-Hold 4): 5-point outbox crash recovery produces explicit uncertain state on dispatch + swarm state and refuses blind retry', async () => {
    const h = await createS7Harness();
    syncManagedAgentsToRegistry({
      db: h.owner.db,
      wakeNegotiator: h.facade.wakeNegotiator,
      sessions: h.sessions,
    });
    const w1Id = toPersistentAgentId('sess-worker-1');
    const w2Id = toPersistentAgentId('sess-worker-2');

    const run = h.facade.runs.createRun({ title: 'Crash Recovery Run', projectId: 'proj_alpha', initialStatus: 'running' });
    h.facade.authorizeRunGrant(run.id, { authorizedBy: 'owner', attachAgentIds: [w1Id, w2Id], expiresAt: futureGrantExpiry() });
    const tSubmitting = h.facade.runs.createTask({ runId: run.id, title: 'Crash at submitting', description: 'Paid turn', assignedAgentId: w1Id });
    const tStopped = h.facade.runs.createTask({ runId: run.id, title: 'Cancelled before send', description: 'Stopped scope', assignedAgentId: w2Id });

    // Create dispatches directly (simulating pre-crash durable writes)
    const execW1 = h.facade.ensureExecutionSession(w1Id, h.sessions[1]!);
    const execW2 = h.facade.ensureExecutionSession(w2Id, h.sessions[2]!);

    const dSub = h.facade.runs.createDispatch({
      id: 'disp_s7_submitting',
      taskId: tSubmitting.id,
      agentId: w1Id,
      executionSessionId: execW1,
      operationId: 'op_s7_submitting',
      nowMs: BASE_MS,
    });
    const dStopped = h.facade.runs.createDispatch({
      id: 'disp_s7_stopped',
      taskId: tStopped.id,
      agentId: w2Id,
      executionSessionId: execW2,
      operationId: 'op_s7_stopped',
      nowMs: BASE_MS + 1,
    });

    // Claim dSub -> state='submitting' (Boundary 3 crash before host reply).
    h.facade.outbox.claimNext({
      leaseOwner: 'crashed-worker',
      leaseMs: 5000,
      orderingScope: dSub.outboxItem.orderingScope,
      nowMs: BASE_MS + 2,
    });

    // Reconcile on startup: host unreachable for dSub, stopped scope for dStopped.
    const report = await h.facade.reconcileDispatchesOnStartup(
      async (opId) => (opId === dSub.dispatch.operationId ? 'unreachable' : 'not_received'),
      {
        nowMs: BASE_MS + 20_000,
        isScopeStopped: (scope) => scope === dStopped.outboxItem.orderingScope,
      },
    );
    expect(report.remainedUncertain).toBe(1);
    expect(report.cancelledStopped).toBe(1);
    expect(h.facade.outbox.getByOperationId(dSub.dispatch.operationId)?.state).toBe('uncertain');
    // Dispatch row itself is escalated to executionState='uncertain'!
    expect(h.facade.runs.getDispatch(dSub.dispatch.id)?.executionState).toBe('uncertain');

    // Blind retry on outbox OR blind re-dispatch of uncertain task is REFUSED!
    expect(() =>
      h.facade.outbox.scheduleRetry(dSub.dispatch.operationId, BASE_MS + 25_000, {
        expectedFencingEpoch: 0,
        nowMs: BASE_MS + 21_000,
      }),
    ).toThrowError(OutboxError);
    await expect(
      h.facade.dispatchTask({ runId: run.id, taskId: tSubmitting.id, agentId: w1Id }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    // GET /swarm/state explicitly surfaces the 'uncertain' card!
    const state = (await (await h.app.request('/api/native-hosts/swarm/state')).json()) as SwarmStateResponse;
    expect(state.uncertainItems?.some((item) => item.operationId === dSub.dispatch.operationId && item.state === 'uncertain')).toBe(true);
    const runView = state.runs.find((r) => r.id === run.id)!;
    expect(runView.uncertainDispatches.some((u) => u.dispatch.id === dSub.dispatch.id && u.executionUncertain)).toBe(true);
  });

  it('Req 5 (Must-Hold 5): external notification_only client catches up via check_updates with truthful wake status across all modes', async () => {
    const h = await createS7Harness();
    const nowIso = new Date(BASE_MS).toISOString();
    h.owner.db.rawDb
      .prepare(
        `INSERT INTO agents(
          id, handle, display_name, hue, persona, role_defaults_json, trust_tier,
          preferred_provider, status, config_version, created_at, updated_at
        ) VALUES ('agent_ext_notify', 'ext-notify', 'External Notify Client', 140, '', '{"role":"coordinate","policy":"review","network":"off"}',
          'standard', 'local', 'active', 1, ?, ?)`,
      )
      .run(nowIso, nowIso);
    h.facade.wakeNegotiator.registerCapability('agent_ext_notify', {
      mode: 'notification_only',
      maxBatchBytes: 4096,
      nowMs: BASE_MS,
    });

    const sent = await h.facade.mailbox.enqueueAndDispatch({
      recipientAgentId: 'agent_ext_notify',
      senderKind: 'worker',
      senderId: 'agent_w1',
      kind: 'worker_done',
      payload: { summary: 'Worker finished task T1' },
      nowMs: BASE_MS + 10,
    });
    expect(sent.outcome).toBe('notified');
    expect(sent.turnExecutionClaimed).toBe(false);
    expect(sent.retainedPending).toBe(true);

    // Direct checkUpdates returns truthful wakeStatus!
    const pull = h.facade.mailbox.checkUpdates('agent_ext_notify', { nowMs: BASE_MS + 20 });
    expect(pull.messages).toHaveLength(1);
    expect(pull.wakeStatus).toEqual({
      agentId: 'agent_ext_notify',
      mode: 'notification_only',
      strategy: 'notify_only',
      lastSeenAt: nowIso,
      autoWakeSupported: false,
      requiresPullCatchUp: true,
      pendingCount: 1,
    });

    // HTTP route POST /native-hosts/swarm/mailbox/check-updates exposes catch-up + truthful wakeStatus!
    const httpPullRes = await h.app.request('/api/native-hosts/swarm/mailbox/check-updates', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ recipientAgentId: 'agent_ext_notify' }),
    });
    expect(httpPullRes.status).toBe(200);
    const httpPull = (await httpPullRes.json()) as {
      messages: Array<{ id: string }>;
      wakeStatus: { mode: string; strategy: string; autoWakeSupported: boolean; requiresPullCatchUp: boolean };
    };
    expect(httpPull.messages).toHaveLength(1);
    expect(httpPull.wakeStatus.mode).toBe('notification_only');
    expect(httpPull.wakeStatus.strategy).toBe('notify_only');
    expect(httpPull.wakeStatus.autoWakeSupported).toBe(false);
    expect(httpPull.wakeStatus.requiresPullCatchUp).toBe(true);

    // Acknowledge drains catch-up queue.
    h.facade.mailbox.acknowledge('agent_ext_notify', [sent.message.id], { nowMs: BASE_MS + 30 });
    const afterAck = h.facade.mailbox.checkUpdates('agent_ext_notify', { nowMs: BASE_MS + 35 });
    expect(afterAck.messages).toEqual([]);
    expect(afterAck.wakeStatus.pendingCount).toBe(0);
  });

  it('Req 5 (Must-Hold 6): enforces scoped review waivers (project, scope, revision, authority proof), revocation reopening, and advisory anti-churn', async () => {
    const h = await createS7Harness();
    syncManagedAgentsToRegistry({
      db: h.owner.db,
      wakeNegotiator: h.facade.wakeNegotiator,
      sessions: h.sessions,
    });
    const w1Id = toPersistentAgentId('sess-worker-1');

    const run = h.facade.runs.createRun({ title: 'Scoped Waiver Proof', projectId: 'proj_alpha', initialStatus: 'running' });
    const taskA = h.facade.runs.createTask({ runId: run.id, title: 'Task A', description: 'First task', assignedAgentId: w1Id });
    const taskB = h.facade.runs.createTask({ runId: run.id, title: 'Task B', description: 'Second task', assignedAgentId: w1Id });
    h.facade.runs.transitionTask(taskA.id, 'in_progress');
    h.facade.runs.transitionTask(taskA.id, 'in_review');

    // Ensure owner review agent exists.
    const reviewA = h.facade.reviews.createReview({
      projectId: 'proj_alpha',
      taskId: taskA.id,
      reviewerAgentId: w1Id,
      targetRef: 'rev-scoped-1',
    });
    const blockingA = h.facade.reviews.fileFinding({
      reviewId: reviewA.id,
      severity: 'blocking_defect',
      criterionRef: 'AC-1',
      summary: 'Null deref on edge input',
      evidence: 'Trace at line 42',
    });
    const advisoryA = h.facade.reviews.fileFinding({
      reviewId: reviewA.id,
      severity: 'advisory',
      criterionRef: 'AC-2',
      summary: 'Prefer memoized helper',
      evidence: 'Observed minor allocation',
    });

    const verifiedOwner = { kind: 'human_owner' as const, actorId: 'owner', ownerCredential: APPROVAL_TOKEN };

    // 1. Scope enforcement: task-scoped waiver targeting taskB CANNOT waive a finding belonging to taskA!
    expect(() =>
      h.facade.decisions.recordDecision({
        projectId: 'proj_alpha',
        scope: 'task',
        targetIds: [taskB.id],
        revisionRef: 'rev-scoped-1',
        decisionText: 'Wrong scope target',
        waivedFindingIds: [blockingA.id],
        caller: verifiedOwner,
        authority: 'human_owner',
      }),
    ).toThrowError(DecisionLedgerError);

    // 2. Owner authority requires proof: bad credential fails closed with AUTHORITY_DENIED.
    expect(() =>
      h.facade.reviews.waiveFinding(blockingA.id, {
        decisionText: 'Forged owner attempt',
        caller: { kind: 'human_owner', actorId: 'owner', ownerCredential: 'wrong-proof' },
        authority: 'human_owner',
      }),
    ).toThrowError(DecisionLedgerError);

    // 3. Valid owner-verified waiver for blockingA -> approves reviewA.
    const blockingWaiver = h.facade.reviews.waiveFinding(blockingA.id, {
      decisionText: 'Temporary owner waiver on rev-scoped-1',
      caller: verifiedOwner,
      authority: 'human_owner',
    });
    expect(h.facade.reviews.getFinding(blockingA.id)?.status).toBe('waived');
    expect(h.facade.reviews.getReview(reviewA.id)?.verdict).toBe('approved');

    // 4. Revoking the waiver via HTTP POST /decisions/:id/revoke reopens blockingA and blocks reviewA again!
    const revokeRes = await h.app.request(`/api/native-hosts/swarm/decisions/${blockingWaiver.decision.id}/revoke`, {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ reason: 'Owner revoked temporary waiver' }),
    });
    expect(revokeRes.status).toBe(200);
    expect(h.facade.reviews.getFinding(blockingA.id)?.status).toBe('open');
    expect(h.facade.reviews.getReview(reviewA.id)?.verdict).toBe('blocked');

    // 5. Fix blockingA, waive advisoryA with reopenCondition, complete taskA -> advisory stays waived unless reopenCondition fires!
    h.facade.reviews.markFindingFixed(blockingA.id);
    h.facade.reviews.waiveFinding(advisoryA.id, {
      decisionText: 'Accept minor allocation at rev-scoped-1',
      reopenConditions: ['memory_regression > 10%'],
      caller: verifiedOwner,
      authority: 'human_owner',
    });
    h.facade.runs.completeTask(taskA.id);

    expect(() =>
      h.facade.reviews.reopenTaskFromFinding(h.facade.runs, {
        projectId: 'proj_alpha',
        taskId: taskA.id,
        findingId: advisoryA.id,
        revisionRef: 'rev-scoped-1',
        triggeredConditions: ['unrelated_event'],
      }),
    ).toThrowError(DecisionLedgerError);
    expect(h.facade.runs.getTask(taskA.id)?.status).toBe('completed');

    const reopened = h.facade.reviews.reopenTaskFromFinding(h.facade.runs, {
      projectId: 'proj_alpha',
      taskId: taskA.id,
      findingId: advisoryA.id,
      revisionRef: 'rev-scoped-1',
      triggeredConditions: ['memory_regression > 10%'],
    });
    expect(reopened.evaluation.allowed).toBe(true);
    expect(reopened.task.status).toBe('in_progress');
    expect(OWNER_REVIEW_AGENT_ID).toBe('agent_owner');
  });

  it('RED/GREEN 1A (Orion §19 Stop honesty — stopRun): never finalizes dispatch as ended when session is unresolvable, interrupt is missing, or interrupt is unconfirmed/throws', async () => {
    const h = await createS7Harness();
    syncManagedAgentsToRegistry({
      db: h.owner.db,
      wakeNegotiator: h.facade.wakeNegotiator,
      sessions: h.sessions,
    });
    const w1Id = toPersistentAgentId('sess-worker-1');
    const w2Id = toPersistentAgentId('sess-worker-2');

    // Case 1: Unresolvable session after restart (fresh facade where managed.list() no longer has sess-worker-1).
    const runUnres = h.facade.runs.createRun({ title: 'Stop Unresolvable Session', projectId: 'proj_alpha', initialStatus: 'running' });
    h.facade.authorizeRunGrant(runUnres.id, { authorizedBy: 'owner', attachAgentIds: [w1Id], expiresAt: futureGrantExpiry() });
    const tUnres = h.facade.runs.createTask({ runId: runUnres.id, title: 'Orphaned worker job', description: 'Session vanishes', assignedAgentId: w1Id });
    const dUnres = await h.facade.dispatchTask({ runId: runUnres.id, taskId: tUnres.id, agentId: w1Id });

    const facadeNoSession = new OrchestrationV2Facade({
      db: h.owner.db,
      verifyHumanOwner: createAppHumanOwnerVerifier({ expectedApprovalToken: () => APPROVAL_TOKEN, expectedOwnerId: 'owner' }),
      getManaged: () => ({ list: () => [], send: h.managedSend, interrupt: h.managedInterrupt }),
    });
    const stopUnres = await facadeNoSession.stopRun(runUnres.id);
    expect(stopUnres.stopState).toBe('stop_unconfirmed');
    expect(h.facade.runs.getDispatch(dUnres.dispatch.id)?.executionState).toBe('uncertain');
    expect(h.facade.runs.getDispatch(dUnres.dispatch.id)?.resourceState).toBe('release_unconfirmed');
    expect(stopUnres.unconfirmedAgentIds).toContain(w1Id);
    expect(stopUnres.unconfirmedDispatchIds).toContain(dUnres.dispatch.id);
    expect(stopUnres.stoppedDispatchIds).not.toContain(dUnres.dispatch.id);
    facadeNoSession.close();

    // Case 2: managedTarget lacks interrupt().
    const runNoInt = h.facade.runs.createRun({ title: 'Stop Missing Interrupt', projectId: 'proj_alpha', initialStatus: 'running' });
    h.facade.authorizeRunGrant(runNoInt.id, { authorizedBy: 'owner', attachAgentIds: [w2Id], expiresAt: futureGrantExpiry() });
    const tNoInt = h.facade.runs.createTask({ runId: runNoInt.id, title: 'No interrupt support', description: 'Cannot confirm stop', assignedAgentId: w2Id });
    const dNoInt = await h.facade.dispatchTask({ runId: runNoInt.id, taskId: tNoInt.id, agentId: w2Id });

    const facadeNoInterrupt = new OrchestrationV2Facade({
      db: h.owner.db,
      verifyHumanOwner: createAppHumanOwnerVerifier({ expectedApprovalToken: () => APPROVAL_TOKEN, expectedOwnerId: 'owner' }),
      getManaged: () => ({ list: () => h.sessions, send: h.managedSend }),
    });
    const stopNoInt = await facadeNoInterrupt.stopRun(runNoInt.id);
    expect(stopNoInt.stopState).toBe('stop_unconfirmed');
    expect(h.facade.runs.getDispatch(dNoInt.dispatch.id)?.executionState).toBe('uncertain');
    expect(h.facade.runs.getDispatch(dNoInt.dispatch.id)?.resourceState).toBe('release_unconfirmed');
    expect(stopNoInt.unconfirmedAgentIds).toContain(w2Id);
    expect(stopNoInt.unconfirmedDispatchIds).toContain(dNoInt.dispatch.id);
    expect(stopNoInt.stoppedDispatchIds).not.toContain(dNoInt.dispatch.id);
    facadeNoInterrupt.close();

    // Reconcile both old runs before reusing their sessions in the next scenarios.
    expect((await h.facade.stopRun(runUnres.id)).stopState).toBe('stopped');
    expect((await h.facade.stopRun(runNoInt.id)).stopState).toBe('stopped');

    // Case 3: managed.interrupt returns delivery: 'unknown' (unconfirmed).
    const runUnk = h.facade.runs.createRun({ title: 'Stop Unconfirmed Return', projectId: 'proj_alpha', initialStatus: 'running' });
    h.facade.authorizeRunGrant(runUnk.id, { authorizedBy: 'owner', attachAgentIds: [w1Id], expiresAt: futureGrantExpiry() });
    const tUnk = h.facade.runs.createTask({ runId: runUnk.id, title: 'Unconfirmed interrupt receipt', description: 'Interrupt returns unknown', assignedAgentId: w1Id });
    const dUnk = await h.facade.dispatchTask({ runId: runUnk.id, taskId: tUnk.id, agentId: w1Id });
    h.managedInterrupt.mockResolvedValueOnce({ id: 'int_1', delivery: 'unknown', error: 'Handle did not acknowledge interrupt' });
    const stopUnk = await h.facade.stopRun(runUnk.id);
    expect(stopUnk.stopState).toBe('stop_unconfirmed');
    expect(h.facade.runs.getDispatch(dUnk.dispatch.id)?.executionState).toBe('uncertain');
    expect(h.facade.runs.getDispatch(dUnk.dispatch.id)?.resourceState).toBe('release_unconfirmed');
    expect(stopUnk.unconfirmedAgentIds).toContain(w1Id);
    expect(stopUnk.unconfirmedDispatchIds).toContain(dUnk.dispatch.id);
    expect(stopUnk.stoppedDispatchIds).not.toContain(dUnk.dispatch.id);

    // Case 4: managed.interrupt throws a non-CONFLICT runtime error -> must remain uncertain and report unconfirmed.
    const runThrow = h.facade.runs.createRun({ title: 'Stop Interrupt Throws', projectId: 'proj_alpha', initialStatus: 'running' });
    h.facade.authorizeRunGrant(runThrow.id, { authorizedBy: 'owner', attachAgentIds: [w2Id], expiresAt: futureGrantExpiry() });
    const tThrow = h.facade.runs.createTask({ runId: runThrow.id, title: 'Interrupt throws', description: 'Transport failure', assignedAgentId: w2Id });
    const dThrow = await h.facade.dispatchTask({ runId: runThrow.id, taskId: tThrow.id, agentId: w2Id });
    h.managedInterrupt.mockRejectedValueOnce(coded('Storage failed; interrupt unconfirmed', 'UNKNOWN'));
    const stopThrow = await h.facade.stopRun(runThrow.id);
    expect(stopThrow.stopState).toBe('stop_unconfirmed');
    expect(h.facade.runs.getDispatch(dThrow.dispatch.id)?.executionState).toBe('uncertain');
    expect(h.facade.runs.getDispatch(dThrow.dispatch.id)?.resourceState).toBe('release_unconfirmed');
    expect(stopThrow.unconfirmedAgentIds).toContain(w2Id);
    expect(stopThrow.unconfirmedDispatchIds).toContain(dThrow.dispatch.id);
    expect(stopThrow.stoppedDispatchIds).not.toContain(dThrow.dispatch.id);
  });

  it('blocks new dispatches only for the participant whose Stop Agent interrupt is pending', async () => {
    const h = await createS7Harness();
    syncManagedAgentsToRegistry({ db: h.owner.db, wakeNegotiator: h.facade.wakeNegotiator, sessions: h.sessions });
    const agentId = toPersistentAgentId('sess-worker-1'), other = toPersistentAgentId('sess-worker-2');
    const run = h.facade.runs.createRun({ title: 'Agent Stop fence', projectId: 'proj_alpha', initialStatus: 'running' });
    h.facade.authorizeRunGrant(run.id, { authorizedBy: 'owner', attachAgentIds: [agentId, other], expiresAt: futureGrantExpiry() });
    const task = (id: string) => h.facade.runs.createTask({ runId: run.id, title: 'Send', description: 'Stop scope', assignedAgentId: id });
    const first = task(agentId), next = task(agentId), independent = task(other);
    await h.facade.dispatchTask({ runId: run.id, taskId: first.id, agentId });
    const interrupt = h.managedInterrupt.getMockImplementation()!;
    let finish!: () => void;
    const held = new Promise<void>(resolve => { finish = resolve; });
    h.managedInterrupt.mockImplementationOnce(async session => { await held; return interrupt(session); });
    const stopping = h.facade.stopAgent(run.id, 'sess-worker-1');
    try {
      expect(h.managedInterrupt).toHaveBeenCalled();
      expect(h.facade.dispatcher.validateWakeGrant(run.id, { recipientAgentId: agentId })).toMatch(/being stopped/);
      const count = () => h.owner.db.rawDb.prepare('SELECT count(*) AS n FROM outbox').get();
      const before = count();
      await expect(h.facade.dispatchTask({ runId: run.id, taskId: next.id, agentId })).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(count()).toEqual(before);
      expect(h.managedSend).toHaveBeenCalledTimes(1);
      await h.facade.dispatchTask({ runId: run.id, taskId: independent.id, agentId: other });
    } finally {
      finish();
      await stopping;
    }
    expect((await stopping).stopState).toBe('stopped');
    const accepted = await h.facade.dispatchTask({ runId: run.id, taskId: next.id, agentId });
    expect(accepted.dispatch.executionState).toBe('running');
  });

  it.each(['remove', 'agent', 'run'])('keeps a late send uncertain when %s wins before its receipt', async mode => {
    const h = await createS7Harness();
    syncManagedAgentsToRegistry({ db: h.owner.db, wakeNegotiator: h.facade.wakeNegotiator, sessions: h.sessions });
    const agentId = toPersistentAgentId('sess-worker-1');
    const run = h.facade.runs.createRun({ title: 'Pending receipt', projectId: 'proj_alpha', initialStatus: 'running' });
    h.facade.authorizeRunGrant(run.id, { authorizedBy: 'owner', attachAgentIds: [agentId], expiresAt: futureGrantExpiry() });
    const task = h.facade.runs.createTask({ runId: run.id, title: 'Hold delivery', description: 'Race stop with send', assignedAgentId: agentId });
    let admitted!: () => void, finish!: () => void;
    const started = new Promise<void>(resolve => { admitted = resolve; });
    const held = new Promise<void>(resolve => { finish = resolve; });
    const send = h.managedSend.getMockImplementation()!;
    h.managedSend.mockImplementationOnce(async (session, input, opts) => {
      const refusal = opts.onlyIf();
      if (refusal) throw coded(refusal, 'CONFLICT');
      admitted();
      await held;
      return send(session, input, { ...opts, onlyIf: undefined });
    });
    const sending = h.facade.dispatchTask({ runId: run.id, taskId: task.id, agentId });
    await Promise.race([started, sending]);
    const row = h.owner.db.rawDb.prepare('SELECT id, operation_id FROM dispatches WHERE run_id = ?').get(run.id) as { id: string; operation_id: string };
    const outbox = () => h.owner.db.rawDb.prepare('SELECT state FROM outbox WHERE operation_id = ?').get(row.operation_id);
    expect(outbox()).toMatchObject({ state: 'submitting' });
    const result = mode === 'run' ? await h.facade.stopRun(run.id)
      : mode === 'agent' ? await h.facade.stopAgent(run.id, agentId)
      : (await h.facade.removeAgent(run.id, agentId)).stopResult;
    finish();
    const response = await sending.then(() => 'admitted', (error: { code: string }) => error.code);
    expect(result.stopState).toBe('stop_unconfirmed');
    expect(result.unconfirmedDispatchIds).toContain(row.id);
    expect(result.stoppedDispatchIds).not.toContain(row.id);
    expect(response).toBe('CONFLICT');
    expect(h.facade.runs.getDispatch(row.id)).toMatchObject({
      resultState: 'cancelled', executionState: 'uncertain', resourceState: 'release_unconfirmed',
    });
    expect(outbox()).toMatchObject({ state: 'uncertain' });
    expect(h.managedSend).toHaveBeenCalledTimes(1);
    expect(h.facade.runs.getTask(task.id)?.status).not.toBe('done');
  });

  it('RED/GREEN 1B (Orion §19 Stop honesty — stopAgent): never finalizes dispatch as ended when session is unresolvable, interrupt is missing, or interrupt is unconfirmed/throws', async () => {
    const h = await createS7Harness();
    syncManagedAgentsToRegistry({
      db: h.owner.db,
      wakeNegotiator: h.facade.wakeNegotiator,
      sessions: h.sessions,
    });
    const w1Id = toPersistentAgentId('sess-worker-1');
    const w2Id = toPersistentAgentId('sess-worker-2');

    // Case 1: Session missing on stopAgent.
    const run1 = h.facade.runs.createRun({ title: 'StopAgent Missing Session', projectId: 'proj_alpha', initialStatus: 'running' });
    h.facade.authorizeRunGrant(run1.id, { authorizedBy: 'owner', attachAgentIds: [w1Id], expiresAt: futureGrantExpiry() });
    const t1 = h.facade.runs.createTask({ runId: run1.id, title: 'Worker 1 job', description: 'Session disappears', assignedAgentId: w1Id });
    const d1 = await h.facade.dispatchTask({ runId: run1.id, taskId: t1.id, agentId: w1Id });

    const facadeNoSession = new OrchestrationV2Facade({
      db: h.owner.db,
      verifyHumanOwner: createAppHumanOwnerVerifier({ expectedApprovalToken: () => APPROVAL_TOKEN, expectedOwnerId: 'owner' }),
      getManaged: () => ({ list: () => [], send: h.managedSend, interrupt: h.managedInterrupt }),
    });
    const res1 = await facadeNoSession.stopAgent(run1.id, w1Id);
    expect(res1.stopState).toBe('stop_unconfirmed');
    expect(res1.interruptedConfirmation).toBe('unconfirmed');
    expect(h.facade.runs.getDispatch(d1.dispatch.id)?.executionState).toBe('uncertain');
    expect(h.facade.runs.getDispatch(d1.dispatch.id)?.resourceState).toBe('release_unconfirmed');
    expect(res1.unconfirmedDispatchIds).toContain(d1.dispatch.id);
    expect(res1.stoppedDispatchIds).not.toContain(d1.dispatch.id);
    facadeNoSession.close();

    // Case 2: managed lacks interrupt() on stopAgent.
    const run2 = h.facade.runs.createRun({ title: 'StopAgent No Interrupt', projectId: 'proj_alpha', initialStatus: 'running' });
    h.facade.authorizeRunGrant(run2.id, { authorizedBy: 'owner', attachAgentIds: [w2Id], expiresAt: futureGrantExpiry() });
    const t2 = h.facade.runs.createTask({ runId: run2.id, title: 'Worker 2 job', description: 'No interrupt method', assignedAgentId: w2Id });
    const d2 = await h.facade.dispatchTask({ runId: run2.id, taskId: t2.id, agentId: w2Id });

    const facadeNoInterrupt = new OrchestrationV2Facade({
      db: h.owner.db,
      verifyHumanOwner: createAppHumanOwnerVerifier({ expectedApprovalToken: () => APPROVAL_TOKEN, expectedOwnerId: 'owner' }),
      getManaged: () => ({ list: () => h.sessions, send: h.managedSend }),
    });
    const res2 = await facadeNoInterrupt.stopAgent(run2.id, w2Id);
    expect(res2.stopState).toBe('stop_unconfirmed');
    expect(res2.interruptedConfirmation).toBe('unconfirmed');
    expect(h.facade.runs.getDispatch(d2.dispatch.id)?.executionState).toBe('uncertain');
    expect(h.facade.runs.getDispatch(d2.dispatch.id)?.resourceState).toBe('release_unconfirmed');
    expect(res2.unconfirmedDispatchIds).toContain(d2.dispatch.id);
    expect(res2.stoppedDispatchIds).not.toContain(d2.dispatch.id);
    facadeNoInterrupt.close();
  });

  it('RED/GREEN 2 (Orion §19 mandatory run-grant enforcement): refuses grantless runs on BOTH dispatch and completion wake with AUTHORITY_DENIED', async () => {
    const h = await createS7Harness();
    syncManagedAgentsToRegistry({
      db: h.owner.db,
      wakeNegotiator: h.facade.wakeNegotiator,
      sessions: h.sessions,
    });
    const coordId = toPersistentAgentId('sess-coord-1');
    const w1Id = toPersistentAgentId('sess-worker-1');

    // 1. Grantless run MUST fail closed on dispatchTask with AUTHORITY_DENIED and 0 sends.
    const grantlessRun = h.facade.runs.createRun({
      title: 'Grantless Run',
      projectId: 'proj_alpha',
      coordinatorAgentId: coordId,
      initialStatus: 'running',
    });
    const tGrantless = h.facade.runs.createTask({
      runId: grantlessRun.id,
      title: 'Must refuse without grant',
      description: 'No run grant present',
      assignedAgentId: w1Id,
    });
    await expect(
      h.facade.dispatchTask({ runId: grantlessRun.id, taskId: tGrantless.id, agentId: w1Id }),
    ).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });
    expect(h.managedSend).toHaveBeenCalledTimes(0);

    // 2. Empty allowedAgentIds: [] MUST fail closed with AUTHORITY_DENIED (not treated as unrestricted!).
    const emptyScopeRun = h.facade.runs.createRun({
      title: 'Empty Allowed Agents Scope',
      projectId: 'proj_alpha',
      coordinatorAgentId: coordId,
      initialStatus: 'running',
    });
    h.facade.authorizeRunGrant(emptyScopeRun.id, { authorizedBy: 'owner', allowedAgentIds: [], expiresAt: futureGrantExpiry() });
    const tEmpty = h.facade.runs.createTask({
      runId: emptyScopeRun.id,
      title: 'Empty allowlist task',
      description: 'Zero agents allowed',
      assignedAgentId: w1Id,
    });
    await expect(
      h.facade.dispatchTask({ runId: emptyScopeRun.id, taskId: tEmpty.id, agentId: w1Id }),
    ).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });
    expect(h.managedSend).toHaveBeenCalledTimes(0);

    // 3. Grant removed before worker finishes -> completion wake MUST refuse (0 coordinator sends)!
    const wakeRun = h.facade.runs.createRun({
      title: 'Grantless Wake Refusal Run',
      projectId: 'proj_alpha',
      coordinatorAgentId: coordId,
      initialStatus: 'running',
    });
    h.facade.authorizeRunGrant(wakeRun.id, { authorizedBy: 'owner', allowedAgentIds: [w1Id], attachAgentIds: [w1Id], maxDispatches: 2, expiresAt: futureGrantExpiry() });
    const tWake = h.facade.runs.createTask({
      runId: wakeRun.id,
      title: 'Worker completes after grant disappears',
      description: 'Completion wake must fail closed without grant',
      assignedAgentId: w1Id,
    });
    const dWake = await h.facade.dispatchTask({ runId: wakeRun.id, taskId: tWake.id, agentId: w1Id });
    expect(h.managedSend).toHaveBeenCalledTimes(1);

    // Simulate missing grant row at wake time (e.g. legacy grantless run settling).
    h.owner.db.rawDb.prepare('DELETE FROM metadata WHERE key = ?').run(`orch_v2:run_grant:${wakeRun.id}`);
    h.settleAction(dWake.actionId!, 'finished', { replyText: 'Completed work' });
    await h.facade.flushSettlements();
    // Coordinator MUST NOT have been woken!
    expect(h.managedSend).toHaveBeenCalledTimes(1);
  });

  it('RED/GREEN 3 (Shared S3+S7 agent-ID contract): refuses ambiguous legacy agent-ID matches instead of silently picking the first session', async () => {
    const h = await createS7Harness();
    h.sessions.push(
      { id: 'sess/ambig', title: 'Ambig One', provider: 'codex', projectId: 'alpha', execution: 'idle' },
      { id: 'sess:ambig', title: 'Ambig Two', provider: 'local', projectId: 'alpha', execution: 'idle' },
    );
    syncManagedAgentsToRegistry({
      db: h.owner.db,
      wakeNegotiator: h.facade.wakeNegotiator,
      sessions: h.sessions,
    });

    const collidingLegacyId = toLegacyPersistentAgentId('sess/ambig');
    expect(collidingLegacyId).toBe('agent_sess-ambig');
    expect(toLegacyPersistentAgentId('sess:ambig')).toBe(collidingLegacyId);

    // fromPersistentAgentId MUST refuse ambiguity (never silently pick 'sess/ambig'!).
    expect(fromPersistentAgentId(collidingLegacyId, h.sessions, h.facade.wakeNegotiator)).toBeUndefined();

    // createManagedWakeDispatchAdapter MUST fail closed with diagnostic ambiguity detail and 0 sends.
    const wakeAdapter = createManagedWakeDispatchAdapter({
      getManaged: () => h.managedTarget,
      getWakeNegotiator: () => h.facade.wakeNegotiator,
      getPause: () => ({ holding: () => h.pauseReason }),
    });
    const wakeRes = await wakeAdapter.dispatch({
      message: {
        id: 'mail_ambig01',
        recipientAgentId: collidingLegacyId,
        senderKind: 'system',
        senderId: 'coordinator',
        kind: 'wake_notice',
        payloadJson: JSON.stringify({ text: 'Must fail closed on ambiguity' }),
        status: 'pending',
        createdAt: new Date(BASE_MS).toISOString(),
      },
      capability: { mode: 'native_managed', lastSeenAt: new Date(BASE_MS).toISOString(), maxBatchBytes: 65_536 },
    });
    expect(wakeRes.outcome).toBe('failed');
    expect(wakeRes.detail).toMatch(/ambiguous/i);
    expect(h.managedSend).toHaveBeenCalledTimes(0);
  });

  it('RED/GREEN 4 (Owned-work boundaries): stopAgent and removeAgent on Run A never kill Run B active session turn', async () => {
    const h = await createS7Harness();
    syncManagedAgentsToRegistry({
      db: h.owner.db,
      wakeNegotiator: h.facade.wakeNegotiator,
      sessions: h.sessions,
    });
    const w1Id = toPersistentAgentId('sess-worker-1');

    // Run B actively dispatches sess-worker-1.
    const runB = h.facade.runs.createRun({ title: 'Run B Owner', projectId: 'proj_alpha', initialStatus: 'running' });
    h.facade.authorizeRunGrant(runB.id, { authorizedBy: 'owner', attachAgentIds: [w1Id], expiresAt: futureGrantExpiry() });
    const tB = h.facade.runs.createTask({ runId: runB.id, title: 'Run B active work', description: 'Owned by Run B', assignedAgentId: w1Id });
    const dB = await h.facade.dispatchTask({ runId: runB.id, taskId: tB.id, agentId: w1Id });

    // Run A only has a ready (NOT dispatched) task assigned to sess-worker-1.
    const runA = h.facade.runs.createRun({ title: 'Run A Bystander', projectId: 'proj_alpha', initialStatus: 'running' });
    h.facade.authorizeRunGrant(runA.id, { authorizedBy: 'owner', expiresAt: futureGrantExpiry() });
    const tA = h.facade.runs.createTask({ runId: runA.id, title: 'Run A unstarted task', description: 'Not running', assignedAgentId: w1Id });

    // Stopping or removing w1 from Run A MUST NOT interrupt sess-worker-1 (owned by Run B)!
    const stopResA = await h.facade.stopAgent(runA.id, w1Id);
    expect(stopResA.interruptedTurn).toBe(false);
    expect(stopResA.interruptedConfirmation).toBe('not_running');
    expect(h.managedInterrupt).toHaveBeenCalledTimes(0);
    expect(h.facade.runs.getDispatch(dB.dispatch.id)?.executionState).toBe('running');

    const remResA = await h.facade.removeAgent(runA.id, w1Id);
    expect(remResA.removed).toBe(true);
    expect(remResA.unassignedTaskIds).toContain(tA.id);
    expect(h.managedInterrupt).toHaveBeenCalledTimes(0);
    expect(h.facade.runs.getDispatch(dB.dispatch.id)?.executionState).toBe('running');

    // Even if Run C has a stale/orphaned running DB dispatch on sess-worker-1 while Run B actively owns sess-worker-1,
    // stopRun(runC) MUST NOT interrupt Run B's live session and marks Run C's unresolved dispatch as uncertain!
    const execW1 = h.facade.ensureExecutionSession(w1Id, h.sessions[1]!);
    const runC = h.facade.runs.createRun({ title: 'Run C Stale Owner', projectId: 'proj_alpha', initialStatus: 'running' });
    h.facade.authorizeRunGrant(runC.id, { authorizedBy: 'owner', expiresAt: futureGrantExpiry() });
    const tC = h.facade.runs.createTask({ runId: runC.id, title: 'Stale task', description: 'DB row only', assignedAgentId: w1Id });
    const staleDisp = h.facade.runs.createDispatch({
      runId: runC.id,
      taskId: tC.id,
      agentId: w1Id,
      executionSessionId: execW1,
      nowMs: BASE_MS + 100,
    });
    h.facade.runs.updateExecutionState(staleDisp.dispatch.id, 'running', { nowMs: BASE_MS + 101 });
    const stopC = await h.facade.stopRun(runC.id);
    expect(h.managedInterrupt).toHaveBeenCalledTimes(0);
    expect(h.facade.runs.getDispatch(dB.dispatch.id)?.executionState).toBe('running');
    expect(h.facade.runs.getDispatch(staleDisp.dispatch.id)?.executionState).toBe('uncertain');
    expect(stopC.unconfirmedDispatchIds).toContain(staleDisp.dispatch.id);
  });

  it('RED/GREEN 5 (Grant caps, pause-respect on wake, durable fences across restart, and S3+S7 agent-ID contract)', async () => {
    const h = await createS7Harness();
    h.sessions.push(
      { id: 'sess/ambig', title: 'Ambig One', provider: 'codex', projectId: 'alpha', execution: 'idle' },
      { id: 'sess:ambig', title: 'Ambig Two', provider: 'local', projectId: 'alpha', execution: 'idle' },
    );
    syncManagedAgentsToRegistry({
      db: h.owner.db,
      wakeNegotiator: h.facade.wakeNegotiator,
      sessions: h.sessions,
    });
    const coordId = toPersistentAgentId('sess-coord-1');
    const w1Id = toPersistentAgentId('sess-worker-1');
    const w2Id = toPersistentAgentId('sess-worker-2');

    // 1. Direct shared Stage 3 + Stage 7 contract checks on resolveAgentIdTarget & resolvePersistentAgentId.
    const teamLegacy = legacyTeamParticipantAgentId('team_1', 'p_1');
    const partLegacy = legacyParticipantAgentId('p_1');
    expect(legacyOrchestrationAgentId('sess-worker-1')).toBe(toLegacyPersistentAgentId('sess-worker-1'));
    expect(resolveSessionAgentIds('sess-worker-1', { teamId: 'team_1', participantId: 'p_1' })).toEqual([
      canonicalManagedAgentId('sess-worker-1'),
      toLegacyPersistentAgentId('sess-worker-1'),
      teamLegacy,
      partLegacy,
    ]);

    const targets = [
      { id: 'sess-worker-1', teamId: 'team_1', participantId: 'p_1' },
      { id: 'sess-worker-1', teamId: 'team_1', participantId: 'p_1' }, // duplicate same target deduplicated
      { id: 'sess/ambig' },
      { id: 'sess:ambig' },
    ];
    expect(resolveAgentIdTarget(canonicalManagedAgentId('sess-worker-1'), targets)).toEqual({
      ok: true,
      id: 'sess-worker-1',
      canonicalAgentId: canonicalManagedAgentId('sess-worker-1'),
      scheme: 'canonical_session',
    });
    expect(resolveAgentIdTarget(teamLegacy, targets)).toEqual({
      ok: true,
      id: 'sess-worker-1',
      canonicalAgentId: canonicalManagedAgentId('sess-worker-1'),
      scheme: 'legacy_team_participant',
    });
    expect(resolveAgentIdTarget(partLegacy, targets)).toEqual({
      ok: true,
      id: 'sess-worker-1',
      canonicalAgentId: canonicalManagedAgentId('sess-worker-1'),
      scheme: 'legacy_participant',
    });
    expect(resolveAgentIdTarget('agent_nonexistent_000', targets)).toEqual({ ok: false, reason: 'not_found' });

    const ambigRes = resolvePersistentAgentId('agent_sess-ambig', h.sessions, h.facade.wakeNegotiator);
    expect(ambigRes.ok).toBe(false);
    if (!ambigRes.ok && ambigRes.reason === 'ambiguous') {
      expect(ambigRes.candidates.map((c) => c.id)).toEqual(['sess/ambig', 'sess:ambig']);
      expect(formatAmbiguousAgentIdError('agent_sess-ambig', ambigRes.candidates)).toContain('sess/ambig');
    } else {
      expect.unreachable('Expected ambiguous resolution result');
    }

    // HTTP route fails closed (409 CONFLICT) on ambiguous legacy agent ID.
    const ambigRouteRes = await h.app.request('/api/native-hosts/swarm/mailbox/send', {
      method: 'POST',
      headers: approvedHeaders(),
      body: JSON.stringify({ recipientAgentId: 'agent_sess-ambig', kind: 'peer_note', text: 'Must fail closed' }),
    });
    expect(ambigRouteRes.status).toBe(409);

    // 2. Grant scope limits: maxAgents, maxParallel, maxWakes, expiresAt, and pause-respect on completion wake.
    const testNow = Date.now();
    const expiryMs = testNow + 600_000;
    const run = h.facade.runs.createRun({
      title: 'Scoped Budget & Wake Caps',
      projectId: 'proj_alpha',
      coordinatorAgentId: coordId,
      initialStatus: 'running',
    });
    h.facade.authorizeRunGrant(run.id, {
      authorizedBy: 'owner',
      attachAgentIds: [w1Id],
      maxDispatches: 5,
      maxAgents: 1,
      maxParallel: 1,
      maxWakes: 1,
      expiresAt: new Date(expiryMs).toISOString(),
    });
    const t1 = h.facade.runs.createTask({ runId: run.id, title: 'T1', description: 'First', assignedAgentId: w1Id });
    const t2 = h.facade.runs.createTask({ runId: run.id, title: 'T2', description: 'Second', assignedAgentId: w2Id });
    const t3 = h.facade.runs.createTask({ runId: run.id, title: 'T3', description: 'Third', assignedAgentId: w1Id });

    const d1 = await h.facade.dispatchTask({ runId: run.id, taskId: t1.id, agentId: w1Id, nowMs: testNow + 1000 });
    // maxParallel=1 blocks second concurrent dispatch with CONFLICT.
    await expect(
      h.facade.dispatchTask({ runId: run.id, taskId: t3.id, agentId: w1Id, nowMs: testNow + 1100 }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    // Global pause active when worker finishes -> durable mailbox message persisted, 0 live coordinator sends!
    h.pauseReason = 'Paused during completion';
    h.settleAction(d1.actionId!, 'finished', { replyText: 'Done while paused' });
    await h.facade.flushSettlements();
    expect(h.managedSend).toHaveBeenCalledTimes(1); // Only the initial worker dispatch; NO coordinator send!
    const coordUpdates = h.facade.mailbox.checkUpdates(coordId);
    expect(coordUpdates.messages.some((m) => m.kind === 'worker_done' && m.taskId === t1.id)).toBe(true);

    // Release pause: maxWakes=1 is now exhausted -> assertRunGrantAllowsWake rejects with AUTHORITY_DENIED!
    h.pauseReason = undefined;
    expect(() => h.facade.assertRunGrantAllowsWake(run.id, testNow + 2000)).toThrowError(OrchestrationV2FacadeError);
    try {
      h.facade.assertRunGrantAllowsWake(run.id, testNow + 2000);
    } catch (err) {
      expect((err as OrchestrationV2FacadeError).code).toBe('AUTHORITY_DENIED');
    }

    // maxAgents=1 blocks dispatching a 2nd distinct worker (w2Id) with AUTHORITY_DENIED!
    await expect(
      h.facade.dispatchTask({ runId: run.id, taskId: t2.id, agentId: w2Id, nowMs: testNow + 2100 }),
    ).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });

    // Expired grant blocks dispatch with AUTHORITY_DENIED!
    await expect(
      h.facade.dispatchTask({ runId: run.id, taskId: t3.id, agentId: w1Id, nowMs: expiryMs + 60_000 }),
    ).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });

    // 3. Durable fences survive restart (fresh OrchestrationV2Facade on same DB).
    await h.facade.stopRun(run.id);
    const restartedFacade = new OrchestrationV2Facade({
      db: h.owner.db,
      verifyHumanOwner: createAppHumanOwnerVerifier({ expectedApprovalToken: () => APPROVAL_TOKEN, expectedOwnerId: 'owner' }),
      getManaged: () => h.managedTarget,
      getPause: () => ({ holding: () => h.pauseReason }),
    });
    expect(restartedFacade.isRunStopped(run.id)).toBe(true);
    expect(() => restartedFacade.startRun(run.id)).toThrowError(OrchestrationV2FacadeError);
    await expect(
      restartedFacade.dispatchTask({ runId: run.id, taskId: t3.id, agentId: w1Id }),
    ).rejects.toMatchObject({ code: 'INVALID_TRANSITION' });
    expect(() => restartedFacade.assertRunGrantAllowsWake(run.id)).toThrowError(OrchestrationV2FacadeError);
    restartedFacade.close();
  });

  it('R11a Default Scoped Workers: creates new isolated scoped workers by default, refuses implicit existing-agent reuse, and keeps orchestrationV2 OFF by default in v1', async () => {
    // orchestrationV2 stays OFF by default in v1 and the non-live defaults; since 2026-12-10 (the owner) it is ON by default in v2.
    expect(DEFAULT_NATIVE_HOST_FLAGS.orchestrationV2).toBe(false);
    expect(readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v1' }).orchestrationV2).toBe(false);
    expect(readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2' }).orchestrationV2).toBe(true);
    expect(readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2' }).voiceSwarm).toBe(false);

    const h = await createS7Harness();
    syncManagedAgentsToRegistry({
      db: h.owner.db,
      wakeNegotiator: h.facade.wakeNegotiator,
      sessions: h.sessions,
    });
    const coordId = toPersistentAgentId('sess-coord-1');
    const existingW1 = toPersistentAgentId('sess-worker-1');
    const initialSessionIds = new Set(h.sessions.map((s) => s.id));

    const run = h.facade.runs.createRun({
      title: 'R11a Default Scoped Workers Run',
      projectId: 'proj_alpha',
      coordinatorAgentId: coordId,
      initialStatus: 'pending',
    });

    // Orion Q2: starting without a RunGrant fails closed with AUTHORITY_DENIED.
    expect(() => h.facade.startRun(run.id)).toThrowError(OrchestrationV2FacadeError);
    try {
      h.facade.startRun(run.id);
    } catch (err) {
      expect((err as OrchestrationV2FacadeError).code).toBe('AUTHORITY_DENIED');
    }

    // Authorize a scoped RunGrant WITHOUT attachAgentIds -> defaults to new scoped workers.
    h.facade.authorizeRunGrant(run.id, {
      authorizedBy: 'owner',
      maxAgents: 3,
      maxDispatches: 4,
      expiresAt: futureGrantExpiry(),
    });
    const started = h.facade.startRun(run.id);
    expect(started.status).toBe('running');

    // Unassigned tasks automatically provision brand-new scoped workers with independent worktrees.
    const t1 = h.facade.runs.createTask({ runId: run.id, title: 'Scoped task 1', description: 'Worker 1 work' });
    const t2 = h.facade.runs.createTask({ runId: run.id, title: 'Scoped task 2', description: 'Worker 2 work' });

    const d1 = await h.facade.dispatchTask({ runId: run.id, taskId: t1.id });
    const d2 = await h.facade.dispatchTask({ runId: run.id, taskId: t2.id });

    expect(d1.lifecycleKind).toBe('scoped_worker');
    expect(d2.lifecycleKind).toBe('scoped_worker');
    expect(initialSessionIds.has(d1.managedSessionId)).toBe(false);
    expect(initialSessionIds.has(d2.managedSessionId)).toBe(false);
    expect(d1.managedSessionId).not.toBe(d2.managedSessionId);
    expect(d1.worktreePath).not.toBe(d2.worktreePath);

    // SQLite execution_sessions holds distinct worktree cwds and distinct context_scope_hashes.
    const exec1 = h.owner.db.rawDb
      .prepare('SELECT cwd, context_scope_hash FROM execution_sessions WHERE id = ?')
      .get(d1.dispatch.executionSessionId) as { cwd: string; context_scope_hash: string };
    const exec2 = h.owner.db.rawDb
      .prepare('SELECT cwd, context_scope_hash FROM execution_sessions WHERE id = ?')
      .get(d2.dispatch.executionSessionId) as { cwd: string; context_scope_hash: string };
    expect(exec1.cwd).toBe(d1.worktreePath);
    expect(exec2.cwd).toBe(d2.worktreePath);
    expect(exec1.context_scope_hash).not.toBe(exec2.context_scope_hash);

    // R11a Anti-Implicit-Reuse: dispatching directly to pre-existing sess-worker-1 without explicit opt-in attachment MUST fail closed!
    const tImplicit = h.facade.runs.createTask({
      runId: run.id,
      title: 'Implicit reuse attempt',
      description: 'Must be refused',
      assignedAgentId: existingW1,
    });
    const sendCountBefore = h.managedSend.mock.calls.length;
    await expect(
      h.facade.dispatchTask({ runId: run.id, taskId: tImplicit.id, agentId: existingW1 }),
    ).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });
    expect(h.managedSend.mock.calls.length).toBe(sendCountBefore);

    // A misbehaving provisioner that attempts to alias an existing session MUST fail closed with CONFLICT.
    const rogueFacade = new OrchestrationV2Facade({
      db: h.owner.db,
      verifyHumanOwner: createAppHumanOwnerVerifier({ expectedApprovalToken: () => APPROVAL_TOKEN, expectedOwnerId: 'owner' }),
      getManaged: () => h.managedTarget,
      provisionScopedWorker: () => ({
        session: h.sessions[1]!, // pre-existing sess-worker-1!
        worktreePath: 'C:/worktrees/rogue/w1',
      }),
    });
    await expect(rogueFacade.provisionScopedWorker(run.id)).rejects.toMatchObject({ code: 'CONFLICT' });
    rogueFacade.close();
  });

  it('R11a Explicit Existing-Agent Attachment: preserves prior identity/history, enforces worktree isolation, ambiguous ID refusal, pause/resume grant checks, and no resurrection', async () => {
    const h = await createS7Harness();
    h.sessions.push(
      { id: 'sess/ambig', title: 'Ambig One', provider: 'codex', projectId: 'alpha', cwd: 'C:/worktrees/alpha/amb1', execution: 'idle' },
      { id: 'sess:ambig', title: 'Ambig Two', provider: 'local', projectId: 'alpha', cwd: 'C:/worktrees/alpha/amb2', execution: 'idle' },
    );
    syncManagedAgentsToRegistry({
      db: h.owner.db,
      wakeNegotiator: h.facade.wakeNegotiator,
      sessions: h.sessions,
    });
    const w1Id = toPersistentAgentId('sess-worker-1');
    const w2Id = toPersistentAgentId('sess-worker-2');
    const cursorId = toPersistentAgentId('sess-cursor-old');

    // Snapshot existing agent's prior SQLite identity before attaching.
    const priorAgentRow = h.owner.db.rawDb
      .prepare('SELECT id, handle, display_name, persona, preferred_provider, config_version FROM agents WHERE id = ?')
      .get(w1Id) as Record<string, unknown>;
    const priorSessionSnapshot = { ...h.sessions[1]! };

    const testNow = BASE_MS + 50_000;
    const expiryMs = testNow + 300_000;
    const run = h.facade.runs.createRun({
      title: 'R11a Explicit Attachment & Pause/Resume Run',
      projectId: 'proj_alpha',
      coordinatorAgentId: toPersistentAgentId('sess-coord-1'),
      initialStatus: 'pending',
    });
    h.facade.authorizeRunGrant(
      run.id,
      {
        authorizedBy: 'owner',
        maxAgents: 3,
        expiresAt: new Date(expiryMs).toISOString(),
      },
      { nowMs: testNow },
    );

    // Ambiguous legacy agent ID refused fail-closed on attach.
    expect(() => h.facade.attachExistingAgent(run.id, { agentId: 'agent_sess-ambig', attachedBy: 'owner' })).toThrowError(OrchestrationV2FacadeError);
    try {
      h.facade.attachExistingAgent(run.id, { agentId: 'agent_sess-ambig', attachedBy: 'owner' });
    } catch (err) {
      expect((err as OrchestrationV2FacadeError).code).toBe('CONFLICT');
    }

    // Retired cursor refused fail-closed on attach.
    try {
      h.facade.attachExistingAgent(run.id, { agentId: cursorId, attachedBy: 'owner' });
      expect.unreachable('Expected FORBIDDEN for retired cursor');
    } catch (err) {
      expect((err as OrchestrationV2FacadeError).code).toBe('FORBIDDEN');
    }

    // Explicitly attach w1 using its real session cwd (never spoofed caller label).
    const boundW1 = h.facade.attachExistingAgent(run.id, {
      agentId: w1Id,
      attachedBy: 'owner',
      worktreePath: priorSessionSnapshot.cwd,
      nowMs: testNow,
    });
    expect(boundW1.kind).toBe('attached_existing');
    expect(path.resolve(boundW1.worktreePath).toLowerCase()).toBe(path.resolve(priorSessionSnapshot.cwd!).toLowerCase());
    expect(boundW1.preservedIdentity).toMatchObject({
      title: priorSessionSnapshot.title,
      provider: priorSessionSnapshot.provider,
      cwd: priorSessionSnapshot.cwd,
      configVersion: priorSessionSnapshot.configVersion,
    });

    // Worktree collision: attaching another existing session whose real cwd is identical to w1's cwd fails closed with CONFLICT!
    h.sessions.push({
      id: 'sess-worker-collide',
      title: 'Colliding Worker',
      provider: 'codex',
      projectId: 'alpha',
      cwd: priorSessionSnapshot.cwd,
      configVersion: 1,
      execution: 'idle',
    });
    const collideId = toPersistentAgentId('sess-worker-collide');
    try {
      h.facade.attachExistingAgent(run.id, {
        agentId: collideId,
        attachedBy: 'owner',
        nowMs: testNow + 1,
      });
      expect.unreachable('Expected CONFLICT on colliding worktreePath');
    } catch (err) {
      expect((err as OrchestrationV2FacadeError).code).toBe('CONFLICT');
    }

    // Also verify attaching w2 with a caller-spoofed worktreePath mismatching w2's real cwd fails closed with FORBIDDEN!
    try {
      h.facade.attachExistingAgent(run.id, {
        agentId: w2Id,
        attachedBy: 'owner',
        worktreePath: priorSessionSnapshot.cwd,
        nowMs: testNow + 2,
      });
      expect.unreachable('Expected FORBIDDEN on mismatched explicit worktreePath');
    } catch (err) {
      expect((err as OrchestrationV2FacadeError).code).toBe('FORBIDDEN');
    }

    // Start, dispatch, pause, refuse dispatch while paused, resume while grant valid, refuse resume after expiry/revocation.
    h.facade.startRun(run.id, { nowMs: testNow + 10 });
    const t1 = h.facade.runs.createTask({ runId: run.id, title: 'Attached agent task', description: 'Run on w1', assignedAgentId: w1Id });
    const d1 = await h.facade.dispatchTask({ runId: run.id, taskId: t1.id, agentId: w1Id, nowMs: testNow + 20 });
    expect(d1.lifecycleKind).toBe('attached_existing');
    expect(path.resolve(d1.worktreePath).toLowerCase()).toBe(path.resolve(priorSessionSnapshot.cwd!).toLowerCase());

    // Prior identity & history of attached existing agent are completely untouched!
    const afterAgentRow = h.owner.db.rawDb
      .prepare('SELECT id, handle, display_name, persona, preferred_provider, config_version FROM agents WHERE id = ?')
      .get(w1Id) as Record<string, unknown>;
    expect(afterAgentRow).toEqual(priorAgentRow);
    expect(h.sessions[1]!.title).toBe(priorSessionSnapshot.title);
    expect(h.sessions[1]!.cwd).toBe(priorSessionSnapshot.cwd);
    expect(h.sessions[1]!.configVersion).toBe(priorSessionSnapshot.configVersion);

    // Pause run -> dispatch refused with CONFLICT.
    const paused = h.facade.pauseRun(run.id, { nowMs: testNow + 30 });
    expect(paused.status).toBe('paused');
    const t2 = h.facade.runs.createTask({ runId: run.id, title: 'Paused task', description: 'Blocked while paused', assignedAgentId: w1Id });
    await expect(
      h.facade.dispatchTask({ runId: run.id, taskId: t2.id, agentId: w1Id, nowMs: testNow + 35 }),
    ).rejects.toMatchObject({ code: 'CONFLICT' });

    // Resume past grant expiry -> refused with AUTHORITY_DENIED; resume before expiry -> succeeds!
    try {
      h.facade.resumeRun(run.id, { nowMs: expiryMs + 1000 });
      expect.unreachable('Expected AUTHORITY_DENIED for expired grant on resume');
    } catch (err) {
      expect((err as OrchestrationV2FacadeError).code).toBe('AUTHORITY_DENIED');
    }
    const resumed = h.facade.resumeRun(run.id, { nowMs: testNow + 40 });
    expect(resumed.status).toBe('running');

    // Remove attached agent w1 -> prevents re-attach AND re-dispatch (no resurrection), while existing agent record remains intact!
    const interrupt = h.managedInterrupt.getMockImplementation()!;
    let release!: () => void;
    const waiting = new Promise<void>(resolve => { release = resolve; });
    h.managedInterrupt.mockImplementationOnce(async session => {
      await waiting;
      return interrupt(session);
    });
    const sends = h.managedSend.mock.calls.length;
    const outbox = () => h.owner.db.rawDb.prepare('SELECT operation_id FROM outbox ORDER BY operation_id').all();
    const prior = outbox();
    const removing = h.facade.removeAgent(run.id, w1Id, { nowMs: testNow + 50 });
    try {
      expect(h.managedInterrupt).toHaveBeenCalled();
      expect(h.facade.dispatcher.isAgentRemovedFromRun(run.id, w1Id)).toBe(true);
      expect(h.facade.listRunAgents(run.id).some(b => b.agentId === w1Id)).toBe(false);
      await expect(h.facade.dispatchTask({ runId: run.id, taskId: t2.id, agentId: w1Id, nowMs: testNow + 51 })).rejects.toMatchObject({ code: 'CONFLICT' });
      expect(h.managedSend.mock.calls.length).toBe(sends);
      expect(outbox()).toEqual(prior);
    } finally {
      release();
      await removing;
    }
    const removed = await removing;
    expect(removed.removed).toBe(true);
    expect(removed.stopResult.stopState).toBe('stopped');
    expect(h.facade.listRunAgents(run.id).some((b) => b.agentId === w1Id)).toBe(false);
    try {
      h.facade.attachExistingAgent(run.id, { agentId: w1Id, attachedBy: 'owner', worktreePath: priorSessionSnapshot.cwd, nowMs: testNow + 55 });
      expect.unreachable('Expected CONFLICT preventing resurrection on re-attach');
    } catch (err) {
      expect((err as OrchestrationV2FacadeError).code).toBe('CONFLICT');
    }
    expect(h.owner.db.rawDb.prepare('SELECT id FROM agents WHERE id = ?').get(w1Id)).toBeDefined();

    // Revoking grant blocks resume after pause!
    h.facade.pauseRun(run.id, { nowMs: testNow + 60 });
    h.facade.revokeRunGrant(run.id, { nowMs: testNow + 65 });
    try {
      h.facade.resumeRun(run.id, { nowMs: testNow + 70 });
      expect.unreachable('Expected AUTHORITY_DENIED after grant revocation');
    } catch (err) {
      expect((err as OrchestrationV2FacadeError).code).toBe('AUTHORITY_DENIED');
    }
  });

  it('BB-3 RED/GREEN: atomic concurrent admission reservation (maxAgents=1, maxDispatches=1, maxParallel=1), post-await revalidation + cleanup, and live queued-wake grant validation', async () => {
    const h = await createS7Harness();
    syncManagedAgentsToRegistry({
      db: h.owner.db,
      wakeNegotiator: h.facade.wakeNegotiator,
      sessions: h.sessions,
    });
    const coordId = toPersistentAgentId('sess-coord-1');

    let clockMs = BASE_MS + 100_000;
    let scopedSeq = 0;
    let cleanedUpCount = 0;
    const gateQueue: Array<() => void> = [];
    const provisionStarted: number[] = [];

    const makeGatedFacade = () => {
      const ref: { facade?: OrchestrationV2Facade } = {};
      const gatedWakeAdapter = createManagedWakeDispatchAdapter({
        getManaged: () => h.managedTarget,
        getWakeNegotiator: () => ref.facade?.wakeNegotiator,
        getPause: () => ({ holding: () => h.pauseReason }),
        isRunBlocked: (runId) => Boolean(ref.facade?.isRunStoppedOrPaused(runId)),
        isAgentRemoved: (runId, agentId) => Boolean(ref.facade?.isAgentRemovedFromRun(runId, agentId)),
      });
      const f = new OrchestrationV2Facade({
        db: h.owner.db,
        verifyHumanOwner: createAppHumanOwnerVerifier({ expectedApprovalToken: () => APPROVAL_TOKEN, expectedOwnerId: 'owner' }),
        wakeAdapter: gatedWakeAdapter,
        getManaged: () => h.managedTarget,
        provisionScopedWorker: async (req) => {
          scopedSeq += 1;
          const seq = scopedSeq;
          provisionStarted.push(seq);
          await new Promise<void>((resolve) => {
            gateQueue.push(resolve);
          });
          const id = `sess-bb3-scoped-${seq}`;
          const worktreePath = req.worktreePath ?? `C:/worktrees/bb3/${req.runId}/w-${seq}`;
          const session: ManagedSessionLike & { execution: string } = {
            id,
            title: `BB3 Scoped ${seq}`,
            provider: req.provider ?? 'codex',
            projectId: 'alpha',
            cwd: worktreePath,
            execution: 'idle',
          };
          h.sessions.push(session);
          const result: { session: ManagedSessionLike; worktreePath: string; branch: string; cleanup: () => void } = {
            session,
            worktreePath,
            branch: `swarm/${req.runId}/w-${seq}`,
            cleanup: () => {
              cleanedUpCount += 1;
              const idx = h.sessions.findIndex((s) => s.id === id);
              if (idx >= 0) h.sessions.splice(idx, 1);
            },
          };
          return result;
        },
        getPause: () => ({ holding: () => h.pauseReason }),
        engineGuard: h.engineGuard,
        now: () => new Date(clockMs),
      });
      ref.facade = f;
      return f;
    };

    const f = makeGatedFacade();

    // 1) Overlapping concurrent provisionScopedWorker with maxAgents=1 -> only 1 admitted!
    const runAgentsCap = f.runs.createRun({
      title: 'BB3 Concurrent maxAgents=1',
      projectId: 'proj_alpha',
      coordinatorAgentId: coordId,
      initialStatus: 'pending',
    });
    f.authorizeRunGrant(runAgentsCap.id, { authorizedBy: 'owner', maxAgents: 1, allowedTools: ['provision_worker', 'dispatch_task'], allowedRepos: ['repo:alpha'], expiresAt: new Date(clockMs + 60_000).toISOString() });
    f.startRun(runAgentsCap.id);

    const pAgent1 = f.provisionScopedWorker(runAgentsCap.id, { label: 'w-a' });
    const pAgent2 = f.provisionScopedWorker(runAgentsCap.id, { label: 'w-b' });
    await expect(pAgent2).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });
    expect(provisionStarted).toHaveLength(1);
    gateQueue.shift()!();
    await expect(pAgent1).resolves.toMatchObject({ kind: 'scoped_worker' });
    expect(f.listRunAgents(runAgentsCap.id)).toHaveLength(1);

    // 2) Overlapping concurrent dispatchTask with maxDispatches=1 -> only 1 admitted, 1 send!
    const runDispCap = f.runs.createRun({
      title: 'BB3 Concurrent maxDispatches=1',
      projectId: 'proj_alpha',
      coordinatorAgentId: coordId,
      initialStatus: 'pending',
    });
    f.authorizeRunGrant(runDispCap.id, { authorizedBy: 'owner', maxAgents: 5, maxDispatches: 1, maxParallel: 5, expiresAt: new Date(clockMs + 60_000).toISOString() });
    f.startRun(runDispCap.id);
    const td1 = f.runs.createTask({ runId: runDispCap.id, title: 'T1', description: 'First' });
    const td2 = f.runs.createTask({ runId: runDispCap.id, title: 'T2', description: 'Second' });
    const sendsBeforeDisp = h.managedSend.mock.calls.length;

    const pDisp1 = f.dispatchTask({ runId: runDispCap.id, taskId: td1.id });
    const pDisp2 = f.dispatchTask({ runId: runDispCap.id, taskId: td2.id });
    await expect(pDisp2).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });
    gateQueue.shift()!();
    await expect(pDisp1).resolves.toMatchObject({ lifecycleKind: 'scoped_worker' });
    expect(h.managedSend.mock.calls.length - sendsBeforeDisp).toBe(1);
    expect(f.runs.listDispatches({ runId: runDispCap.id })).toHaveLength(1);

    // 3) Overlapping concurrent dispatchTask with maxParallel=1 -> only 1 admitted, 2nd fails CONFLICT!
    const runParCap = f.runs.createRun({
      title: 'BB3 Concurrent maxParallel=1',
      projectId: 'proj_alpha',
      coordinatorAgentId: coordId,
      initialStatus: 'pending',
    });
    f.authorizeRunGrant(runParCap.id, { authorizedBy: 'owner', maxAgents: 5, maxDispatches: 5, maxParallel: 1, expiresAt: new Date(clockMs + 60_000).toISOString() });
    f.startRun(runParCap.id);
    const tp1 = f.runs.createTask({ runId: runParCap.id, title: 'P1', description: 'First' });
    const tp2 = f.runs.createTask({ runId: runParCap.id, title: 'P2', description: 'Second' });
    const sendsBeforePar = h.managedSend.mock.calls.length;

    const pPar1 = f.dispatchTask({ runId: runParCap.id, taskId: tp1.id });
    const pPar2 = f.dispatchTask({ runId: runParCap.id, taskId: tp2.id });
    await expect(pPar2).rejects.toMatchObject({ code: 'CONFLICT' });
    gateQueue.shift()!();
    await expect(pPar1).resolves.toMatchObject({ lifecycleKind: 'scoped_worker' });
    expect(h.managedSend.mock.calls.length - sendsBeforePar).toBe(1);

    // 4) Grant revoked WHILE async provisionScopedWorker is pending -> rejects AUTHORITY_DENIED, cleans up, 0 sends, 0 orphaned bindings!
    const runRevokeRace = f.runs.createRun({
      title: 'BB3 Revoke During Async Provision',
      projectId: 'proj_alpha',
      coordinatorAgentId: coordId,
      initialStatus: 'pending',
    });
    f.authorizeRunGrant(runRevokeRace.id, {
      authorizedBy: 'owner',
      maxAgents: 2,
      maxDispatches: 2,
      expiresAt: new Date(clockMs + 60_000).toISOString(),
    });
    f.startRun(runRevokeRace.id);
    const tr1 = f.runs.createTask({ runId: runRevokeRace.id, title: 'Revoke Race', description: 'Pending provision' });
    const sendsBeforeRevoke = h.managedSend.mock.calls.length;
    const cleanupsBeforeRevoke = cleanedUpCount;

    const pRevokeRace = f.dispatchTask({ runId: runRevokeRace.id, taskId: tr1.id });
    f.revokeRunGrant(runRevokeRace.id);
    gateQueue.shift()!();
    await expect(pRevokeRace).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });
    expect(h.managedSend.mock.calls.length).toBe(sendsBeforeRevoke);
    expect(cleanedUpCount).toBe(cleanupsBeforeRevoke + 1);
    expect(f.listRunAgents(runRevokeRace.id)).toHaveLength(0);
    expect(f.runs.listDispatches({ runId: runRevokeRace.id })).toHaveLength(0);

    // 5) Grant narrowed / expired WHILE async provision is pending -> rejects AUTHORITY_DENIED, cleans up, 0 sends!
    const runNarrowRace = f.runs.createRun({
      title: 'BB3 Narrow & Expire During Async Provision',
      projectId: 'proj_alpha',
      coordinatorAgentId: coordId,
      initialStatus: 'pending',
    });
    f.authorizeRunGrant(runNarrowRace.id, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task'],
      allowedRepos: ['repo:alpha'],
      expiresAt: new Date(clockMs + 10_000).toISOString(),
    });
    f.startRun(runNarrowRace.id);
    const tn1 = f.runs.createTask({ runId: runNarrowRace.id, title: 'Narrow Race', description: 'Scope narrowed mid-provision' });
    const sendsBeforeNarrow = h.managedSend.mock.calls.length;
    const cleanupsBeforeNarrow = cleanedUpCount;

    const pNarrow = f.dispatchTask({ runId: runNarrowRace.id, taskId: tn1.id });
    f.authorizeRunGrant(runNarrowRace.id, {
      authorizedBy: 'owner',
      allowedTools: ['check_updates'],
      allowedRepos: ['repo:alpha'],
      expiresAt: new Date(clockMs + 10_000).toISOString(),
    });
    gateQueue.shift()!();
    await expect(pNarrow).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });
    expect(h.managedSend.mock.calls.length).toBe(sendsBeforeNarrow);
    expect(cleanedUpCount).toBe(cleanupsBeforeNarrow + 1);
    expect(f.listRunAgents(runNarrowRace.id)).toHaveLength(0);

    // 6) Live wake grant validator (`validateWakeGrant` / `canDispatchWake`) refuses after revoke, expiry, or narrowing!
    const runWakeVal = f.runs.createRun({
      title: 'BB3 Queued Wake Grant Validation',
      projectId: 'proj_alpha',
      coordinatorAgentId: coordId,
      initialStatus: 'pending',
    });
    f.authorizeRunGrant(runWakeVal.id, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'wake_coordinator'],
      allowedRepos: ['repo:alpha'],
      maxWakes: 2,
      expiresAt: new Date(clockMs + 5_000).toISOString(),
    });
    f.startRun(runWakeVal.id);
    expect(f.dispatcher.validateWakeGrant(runWakeVal.id)).toBeUndefined();
    expect(f.dispatcher.canDispatchWake(runWakeVal.id)).toBe(true);

    // Narrow allowedTools to exclude wake/dispatch/check -> refused!
    f.authorizeRunGrant(runWakeVal.id, {
      authorizedBy: 'owner',
      allowedTools: ['read_only_audit'],
      allowedRepos: ['repo:alpha'],
      expiresAt: new Date(clockMs + 5_000).toISOString(),
    });
    expect(f.dispatcher.validateWakeGrant(runWakeVal.id)).toMatch(/scope|tool|outside/i);
    expect(f.dispatcher.canDispatchWake(runWakeVal.id)).toBe(false);

    // Restore tools, then advance clock past expiry -> refused!
    f.authorizeRunGrant(runWakeVal.id, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task'],
      allowedRepos: ['repo:alpha'],
      expiresAt: new Date(clockMs + 5_000).toISOString(),
    });
    expect(f.dispatcher.canDispatchWake(runWakeVal.id)).toBe(true);
    clockMs += 10_000;
    expect(f.dispatcher.validateWakeGrant(runWakeVal.id)).toMatch(/expired/i);
    expect(f.dispatcher.canDispatchWake(runWakeVal.id)).toBe(false);

    // Fresh grant then revoke -> refused!
    f.authorizeRunGrant(runWakeVal.id, {
      authorizedBy: 'owner',
      expiresAt: new Date(clockMs + 60_000).toISOString(),
    });
    expect(f.dispatcher.canDispatchWake(runWakeVal.id)).toBe(true);
    f.revokeRunGrant(runWakeVal.id);
    expect(f.dispatcher.validateWakeGrant(runWakeVal.id)).toMatch(/revoked/i);
    expect(f.dispatcher.canDispatchWake(runWakeVal.id)).toBe(false);

    // 7) Deferred managed.send `onlyIf` revalidates narrowed grant scope (allowedTools/allowedRepos) at actual side-effect admission!
    const runOnlyIf = f.runs.createRun({
      title: 'BB3 onlyIf Narrowed Grant Revalidation',
      projectId: 'proj_alpha',
      coordinatorAgentId: coordId,
      initialStatus: 'pending',
    });
    const w1Id = toPersistentAgentId('sess-worker-1');
    f.authorizeRunGrant(runOnlyIf.id, {
      authorizedBy: 'owner',
      attachAgentIds: [w1Id],
      allowedTools: ['dispatch_task'],
      allowedRepos: ['repo:alpha'],
      expiresAt: new Date(clockMs + 60_000).toISOString(),
    });
    f.startRun(runOnlyIf.id);
    const tOnlyIf = f.runs.createTask({ runId: runOnlyIf.id, title: 'Delayed Send Check', description: 'Verify onlyIf', assignedAgentId: w1Id });

    h.managedSend.mockImplementationOnce(
      async (
        _sessionId: string,
        _input: { idempotencyKey: string; text: string },
        opts?: { onlyIf?: () => string | undefined },
      ) => {
        // Simulate grant narrowing while queued inside managed.send before provider launch.
        f.authorizeRunGrant(runOnlyIf.id, {
          authorizedBy: 'owner',
          attachAgentIds: [w1Id],
          allowedTools: ['check_updates'],
          allowedRepos: ['repo:alpha'],
          expiresAt: new Date(clockMs + 60_000).toISOString(),
        });
        const refusal = opts?.onlyIf?.();
        if (refusal) {
          throw coded(refusal, 'CONFLICT');
        }
        return { id: 'act_should_never_happen', delivery: 'acknowledged' };
      },
    );
    await expect(
      f.dispatchTask({ runId: runOnlyIf.id, taskId: tOnlyIf.id, agentId: w1Id }),
    ).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });
    expect(f.runs.listDispatches({ runId: runOnlyIf.id })[0]?.executionState).toBe('execution_ended');

    // 8) Run without projectId (unresolved repo) fails closed when grant defines allowedRepos!
    const runUnresolvedRepo = f.runs.createRun({
      title: 'BB3 Unresolved Repo Fail-Closed',
      coordinatorAgentId: coordId,
      initialStatus: 'pending',
    });
    f.authorizeRunGrant(runUnresolvedRepo.id, {
      authorizedBy: 'owner',
      allowedRepos: ['repo:alpha'],
      expiresAt: new Date(clockMs + 60_000).toISOString(),
    });
    f.startRun(runUnresolvedRepo.id);
    const tUnres = f.runs.createTask({ runId: runUnresolvedRepo.id, title: 'Unresolved Repo Task', description: 'Must refuse' });
    await expect(
      f.dispatchTask({ runId: runUnresolvedRepo.id, taskId: tUnres.id }),
    ).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });

    // 9) P1-1: Caller-supplied repoKey MUST NEVER bypass a disallowed run project (in dispatch OR wake validation)!
    const runSecretProj = f.runs.createRun({
      title: 'P1-1 Spoofed RepoKey Bypass Check',
      projectId: 'proj_secret',
      coordinatorAgentId: coordId,
      initialStatus: 'pending',
    });
    f.authorizeRunGrant(runSecretProj.id, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'wake_coordinator'],
      allowedRepos: ['repo:alpha'],
      expiresAt: new Date(clockMs + 60_000).toISOString(),
    });
    f.startRun(runSecretProj.id);
    const tSecret = f.runs.createTask({ runId: runSecretProj.id, title: 'Secret Project Task', description: 'Must not run via spoofed repoKey' });
    await expect(
      f.dispatchTask({ runId: runSecretProj.id, taskId: tSecret.id, toolName: 'dispatch_task', repoKey: 'repo:alpha' }),
    ).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });
    expect(
      f.dispatcher.validateWakeGrant(runSecretProj.id, { toolName: 'wake_coordinator', repoKey: 'repo:alpha' }),
    ).toMatch(/repository|scope|outside/i);

    f.close();
  });

  it('BB-4 RED/GREEN: persists one-engine guard across restart, holds fence during blocked/unconfirmed Stop, refuses Complete with live workers/wakes, and releases strictly when confirmed clear', async () => {
    const h = await createS7Harness();
    syncManagedAgentsToRegistry({
      db: h.owner.db,
      wakeNegotiator: h.facade.wakeNegotiator,
      sessions: h.sessions,
    });
    const coordId = toPersistentAgentId('sess-coord-1');
    const w1Id = toPersistentAgentId('sess-worker-1');
    const w2Id = toPersistentAgentId('sess-worker-2');

    const teamDataDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-bb4-team-'));
    tempDirs.push(teamDataDir);
    const teamWorkDir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-bb4-repo-'));
    tempDirs.push(teamWorkDir);

    const fakeManagedSession = {
      id: 'sess-worker-1',
      key: 'k1',
      provider: 'codex',
      title: 'Worker One',
      cwd: teamWorkDir,
      projectId: 'alpha',
      execution: 'idle',
      binding: { kind: 'pending' },
      config: { role: 'edit', policy: 'workspace', access: 'restricted', network: 'off', approvals: 'ask' },
      createdAt: new Date(BASE_MS).toISOString(),
      updatedAt: new Date(BASE_MS).toISOString(),
    };
    const fakeManaged = {
      get: (id: string) => {
        if (id === 'sess-worker-1') return fakeManagedSession;
        throw coded('Not found', 'NOT_FOUND');
      },
      list: () => [fakeManagedSession],
      activation: () => undefined,
      liveView: () => ({ pending: 0 }),
      hasPending: () => false,
      onMessageJournal: () => () => {},
      onChange: () => () => {},
      sendActionId: () => undefined,
      actionOutcome: () => undefined,
    } as unknown as ManagedSessions;

    const rooms = new RoomService({
      dataDir: teamDataDir,
      managed: fakeManaged,
      drafts: new DraftStore(teamDataDir),
      projects: () => [{ id: 'alpha', name: 'Alpha', rootPath: teamWorkDir }],
      engineGuard: h.engineGuard,
    });
    const createdTeam = rooms.teams.create({
      idempotencyKey: 'bb4-team-1',
      name: 'BB4 Custody Team',
      objective: 'Verify persisted one-engine fence',
      projectId: 'alpha',
      participants: [{ sessionId: 'sess-worker-1', handle: 'worker', role: 'Implementer' }],
    });
    const teamId = createdTeam.team.id;

    // Create and start v2 run bound to teamId with a live worker turn.
    const run = h.facade.runs.createRun({
      title: 'BB4 Guarded Stop & Complete Run',
      projectId: 'proj_alpha',
      coordinatorAgentId: coordId,
      initialStatus: 'pending',
    });
    h.facade.bindRunToTeam(run.id, teamId);
    h.facade.authorizeRunGrant(run.id, { authorizedBy: 'owner', attachAgentIds: [w1Id], expiresAt: futureGrantExpiry() });
    h.facade.startRun(run.id);
    const t1 = h.facade.runs.createTask({ runId: run.id, title: 'Live work', description: 'In flight', assignedAgentId: w1Id });
    await h.facade.dispatchTask({ runId: run.id, taskId: t1.id, agentId: w1Id });

    // Also start an unrelated Run B on team-b + w2 to verify zero cross-run interference!
    const runB = h.facade.runs.createRun({
      title: 'BB4 Unrelated Run B',
      projectId: 'proj_alpha',
      coordinatorAgentId: coordId,
      initialStatus: 'pending',
    });
    h.facade.bindRunToTeam(runB.id, 'team-unrelated-b');
    h.facade.authorizeRunGrant(runB.id, { authorizedBy: 'owner', attachAgentIds: [w2Id], expiresAt: futureGrantExpiry() });
    h.facade.startRun(runB.id);
    const tB = h.facade.runs.createTask({ runId: runB.id, title: 'Run B work', description: 'Isolated', assignedAgentId: w2Id });
    const dB = await h.facade.dispatchTask({ runId: runB.id, taskId: tB.id, agentId: w2Id });

    // 1) Complete & Failed MUST be refused 409 CONFLICT (ACTIVE_CUSTODY_PRESENT) while worker is live!
    const completeLiveRes = await h.app.request(`/api/native-hosts/swarm/runs/${run.id}`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ status: 'completed' }),
    });
    expect(completeLiveRes.status).toBe(409);
    const completeLiveBody = await completeLiveRes.json() as { error: string; code?: string };
    expect(completeLiveBody.code).toBe('CONFLICT');
    expect(completeLiveBody.error).toContain('ACTIVE_CUSTODY_PRESENT');
    expect(h.facade.runs.getRun(run.id)?.status).toBe('running');
    expect(h.engineGuard.ownerOf(teamId)?.runId).toBe(run.id);

    const failLiveRes = await h.app.request(`/api/native-hosts/swarm/runs/${run.id}`, {
      method: 'PATCH',
      headers: approvedHeaders(),
      body: JSON.stringify({ status: 'failed' }),
    });
    expect(failLiveRes.status).toBe(409);
    expect(h.engineGuard.ownerOf(teamId)?.runId).toBe(run.id);

    // 2) Block managed.interrupt on a deferred gate -> while Stop is awaiting interrupt, team MUST remain fenced!
    let resolveBlockedInterrupt!: (value: unknown) => void;
    h.managedInterrupt.mockImplementationOnce(
      () => new Promise((resolve) => {
        resolveBlockedInterrupt = resolve;
      }),
    );

    const stopInFlightPromise = h.facade.stopRun(run.id, { reason: 'Blocked interrupt test' });
    // Yield a microtask so Phase 1 commits and Phase 2 awaits interrupt.
    await Promise.resolve();

    // While interrupt is blocked: legacy start AND another v2 start on teamId MUST be blocked!
    expect(h.engineGuard.ownerOf(teamId)?.engine).toBe('v2');
    expect(() => rooms.teams.startRun(teamId, { key: 'legacy-during-blocked-stop' })).toThrow();
    expect(rooms.teams.schedule(teamId)).toBe(false);

    const competingV2 = h.facade.runs.createRun({
      title: 'Competing V2 During Blocked Stop',
      projectId: 'proj_alpha',
      coordinatorAgentId: coordId,
      initialStatus: 'pending',
    });
    h.facade.bindRunToTeam(competingV2.id, teamId);
    h.facade.authorizeRunGrant(competingV2.id, { authorizedBy: 'owner', expiresAt: futureGrantExpiry() });
    expect(() => h.facade.startRun(competingV2.id)).toThrowError(OrchestrationV2FacadeError);

    // 3) Resolve blocked interrupt as UNCONFIRMED -> stop_unconfirmed MUST KEEP team fenced AND keep Stop retryable!
    resolveBlockedInterrupt({ ok: false, confirmed: false, delivery: 'unknown' });
    const stopUnconfirmed = await stopInFlightPromise;
    expect(stopUnconfirmed.stopState).toBe('stop_unconfirmed');
    expect(h.engineGuard.ownerOf(teamId)?.engine).toBe('v2');
    expect(h.engineGuard.ownerOf(teamId)?.runId).toBe(run.id);
    expect(() => rooms.teams.startRun(teamId, { key: 'legacy-after-unconfirmed-stop' })).toThrow();
    expect(() => h.facade.startRun(competingV2.id)).toThrowError(OrchestrationV2FacadeError);

    // GET /state keeps canStop=true so owner can retry Stop Run!
    const stateUnconfirmed = await (await h.app.request('/api/native-hosts/swarm/state')).json() as SwarmStateResponse;
    const runStateUnconfirmed = stateUnconfirmed.runs.find((r) => r.id === run.id)!;
    expect(runStateUnconfirmed.hasUncertainCustody).toBe(true);
    expect(runStateUnconfirmed.canStop).toBe(true);

    // 4) Simulate RESTART (brand-new TeamEngineExclusionGuard + OrchestrationV2Facade + RoomService on same SQLite DB):
    //    Persisted `team_engine_guard:<teamId>` row MUST exist in SQLite metadata and block legacy BEFORE any v2 facade even boots!
    const persistedGuardRow = h.owner.db.rawDb
      .prepare('SELECT value FROM metadata WHERE key = ?')
      .get(`team_engine_guard:${teamId}`) as { value?: string } | undefined;
    expect(persistedGuardRow?.value).toBeTruthy();
    expect(JSON.parse(persistedGuardRow!.value!)).toMatchObject({
      teamId,
      engine: 'v2',
      runId: run.id,
      custodyState: 'stop_unconfirmed',
    });

    await rooms.stop();
    const restartedGuard = new TeamEngineExclusionGuard({ db: h.owner.db });
    expect(restartedGuard.ownerOf(teamId)).toMatchObject({
      teamId,
      engine: 'v2',
      runId: run.id,
      custodyState: 'stop_unconfirmed',
    });
    const restartedFacade = new OrchestrationV2Facade({
      db: h.owner.db,
      verifyHumanOwner: createAppHumanOwnerVerifier({ expectedApprovalToken: () => APPROVAL_TOKEN, expectedOwnerId: 'owner' }),
      getManaged: () => h.managedTarget,
      engineGuard: restartedGuard,
    });
    await restartedFacade.reconcileDispatchesOnStartup(async () => 'unreachable');

    const restartedRooms = new RoomService({
      dataDir: teamDataDir,
      managed: fakeManaged,
      drafts: new DraftStore(teamDataDir),
      projects: () => [{ id: 'alpha', name: 'Alpha', rootPath: teamWorkDir }],
      engineGuard: restartedGuard,
    });
    expect(restartedGuard.ownerOf(teamId)?.engine).toBe('v2');
    expect(restartedGuard.ownerOf(teamId)?.runId).toBe(run.id);
    expect(() => restartedRooms.teams.startRun(teamId, { key: 'legacy-after-restart' })).toThrow();
    expect(() => restartedFacade.startRun(competingV2.id)).toThrowError(OrchestrationV2FacadeError);

    // 5) Retry Stop Run after restart when interrupt now confirms -> releases fence strictly once confirmed clear!
    const retryStop = await restartedFacade.stopRun(run.id, { reason: 'Retry stop after restart' });
    expect(retryStop.stopState).toBe('stopped');
    expect(restartedGuard.ownerOf(teamId)).toBeUndefined();
    // Unrelated Run B on team-unrelated-b is completely unaffected!
    expect(restartedGuard.ownerOf('team-unrelated-b')?.runId).toBe(runB.id);
    expect(restartedFacade.runs.getDispatch(dB.dispatch.id)?.executionState).toBe('running');

    // Now legacy TeamService can start cleanly on teamId!
    const legacyStarted = restartedRooms.teams.startRun(teamId, { key: 'legacy-after-confirmed-release' });
    expect(legacyStarted.team.run?.state).toBe('running');
    restartedRooms.teams.stopRun(teamId);

    // 6) Active coordinator wake turn ALSO blocks Complete until settled, then Complete releases team fence!
    const runWakeComplete = restartedFacade.runs.createRun({
      title: 'BB4 Complete Blocked By Active Wake',
      projectId: 'proj_alpha',
      coordinatorAgentId: coordId,
      initialStatus: 'pending',
    });
    restartedFacade.bindRunToTeam(runWakeComplete.id, teamId);
    restartedFacade.authorizeRunGrant(runWakeComplete.id, { authorizedBy: 'owner', expiresAt: futureGrantExpiry() });
    restartedFacade.startRun(runWakeComplete.id);
    // Simulate an active unsettled wake turn on coordinator.
    const wakeAct = await h.managedTarget.send('sess-coord-1', { idempotencyKey: 'bb4-wake-act-1', text: 'wake' }) as { id: string };
    restartedFacade.recordWakeActionDispatched({
      runId: runWakeComplete.id,
      agentId: coordId,
      managedSessionId: 'sess-coord-1',
      actionId: wakeAct.id,
      messageId: 'mail_bb4_wake_1',
    });
    expect(() => restartedFacade.transitionRun(runWakeComplete.id, 'completed')).toThrowError(/ACTIVE_CUSTODY_PRESENT/);
    expect(restartedGuard.ownerOf(teamId)?.runId).toBe(runWakeComplete.id);

    // Settle the wake turn -> Complete now succeeds and releases the team fence!
    h.settleAction(wakeAct.id, 'finished');
    const completed = restartedFacade.transitionRun(runWakeComplete.id, 'completed');
    expect(completed.status).toBe('completed');
    expect(restartedGuard.ownerOf(teamId)).toBeUndefined();

    await restartedRooms.stop();
    restartedFacade.close();
  });

  it('BB-3 & Q2 RED/GREEN (dispatcher direct): refuses union/OR scope bypass, mid-queue onlyIf CWD drift, symlink escape into Repo B, and legacy indefinite/expired grants', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-s7-bb3-q2-'));
    tempDirs.push(dir);
    const repoA = path.join(dir, 'repo-a');
    const repoB = path.join(dir, 'repo-b');
    const wtA = path.join(repoA, 'agent-a');
    const wtB = path.join(repoB, 'agent-b');
    const symlinkEscape = path.join(repoA, 'link-to-b');
    fs.mkdirSync(wtA, { recursive: true });
    fs.mkdirSync(wtB, { recursive: true });
    createDirLink(repoB, symlinkEscape);

    const owner = await LatticePersistenceOwner.open(path.join(dir, 'data'));
    activeOwners.push(owner);

    let clockMs = BASE_MS + 500_000;
    const projects = [
      { id: 'repo-a', name: 'Repo A', rootPath: repoA },
      { id: 'repo-b', name: 'Repo B', rootPath: repoB },
    ];
    const sessions: Array<ManagedSessionLike & { execution: string; cwd?: string }> = [
      { id: 'sess-a-lead', title: 'Lead A', provider: 'claude', projectId: 'repo-a', cwd: repoA, execution: 'idle' },
      { id: 'sess-a-worker', title: 'Worker A', provider: 'codex', projectId: 'repo-a', cwd: wtA, execution: 'idle' },
      { id: 'sess-b-worker', title: 'Worker B', provider: 'codex', projectId: 'repo-b', cwd: wtB, execution: 'idle' },
      { id: 'sess-link-worker', title: 'Symlink Worker', provider: 'codex', projectId: 'repo-a', cwd: symlinkEscape, execution: 'idle' },
    ];

    const managedSend = vi.fn(
      async (
        _sessionId: string,
        _input: { idempotencyKey: string; text: string },
        opts?: { onlyIf?: () => string | undefined },
      ) => {
        const refusal = opts?.onlyIf?.();
        if (refusal) throw coded(refusal, 'CONFLICT');
        return { id: `act_bb3_q2_${managedSend.mock.calls.length}`, delivery: 'acknowledged' };
      },
    );
    const managedTarget: ManagedWakeTarget = {
      list: () => sessions,
      send: managedSend,
      interrupt: async () => ({ ok: true }),
    };

    const facade = new OrchestrationV2Facade({
      db: owner.db,
      verifyHumanOwner: createAppHumanOwnerVerifier({ expectedApprovalToken: () => APPROVAL_TOKEN, expectedOwnerId: 'owner' }),
      getManaged: () => managedTarget,
      now: () => new Date(clockMs),
    });
    facade.dispatcher.setScopeResolvers({ getProjects: () => projects });
    syncManagedAgentsToRegistry({
      db: owner.db,
      wakeNegotiator: facade.wakeNegotiator,
      sessions,
      now: () => new Date(clockMs),
    });

    const leadAId = toPersistentAgentId('sess-a-lead');
    const workerAId = toPersistentAgentId('sess-a-worker');
    const workerBId = toPersistentAgentId('sess-b-worker');
    const linkId = toPersistentAgentId('sess-link-worker');

    const run = facade.runs.createRun({
      title: 'BB-3 Direct Scope & Q2 Proof',
      projectId: 'proj_repo-a',
      coordinatorAgentId: leadAId,
      initialStatus: 'pending',
      nowMs: clockMs,
    });

    // Q2: authorizeRunGrant rejects missing/empty/malformed/past/now expiresAt with INVALID_INPUT.
    for (const badExpiry of [undefined, '', '  ', 'invalid', new Date(clockMs - 1).toISOString(), new Date(clockMs).toISOString()]) {
      try {
        facade.authorizeRunGrant(run.id, {
          authorizedBy: 'owner',
          ...(badExpiry !== undefined ? { expiresAt: badExpiry } : {}),
        });
        expect.unreachable(`Expected INVALID_INPUT for expiresAt=${String(badExpiry)}`);
      } catch (err) {
        expect((err as OrchestrationV2FacadeError).code).toBe('INVALID_INPUT');
      }
    }

    // BB-3: authorizeRunGrant refuses attaching Repo B session even with caller-labeled Repo A attachWorktreePaths!
    try {
      facade.authorizeRunGrant(run.id, {
        authorizedBy: 'owner',
        allowedRepos: ['repo-a'],
        attachAgentIds: [workerBId],
        attachWorktreePaths: { [workerBId]: wtA },
        expiresAt: new Date(clockMs + 60_000).toISOString(),
      });
      expect.unreachable('Expected FORBIDDEN on spoofed attachWorktreePaths');
    } catch (err) {
      expect((err as OrchestrationV2FacadeError).code).toBe('FORBIDDEN');
    }

    // BB-3: symlink escape inside Repo A pointing to Repo B is refused at attach AND Lead assignment!
    try {
      facade.attachExistingAgent(run.id, { agentId: linkId, attachedBy: 'owner', nowMs: clockMs });
      expect.unreachable('Expected AUTHORITY_DENIED on symlink escape');
    } catch (err) {
      expect((err as OrchestrationV2FacadeError).code).toBe('AUTHORITY_DENIED');
    }
    await expect(
      facade.assignRunLead(run.id, { mode: 'existing', agentId: linkId, nowMs: clockMs }),
    ).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });

    // Valid grant + attach Worker A -> starts cleanly.
    facade.authorizeRunGrant(run.id, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'wake_coordinator'],
      allowedRepos: ['repo-a'],
      attachAgentIds: [workerAId],
      expiresAt: new Date(clockMs + 60_000).toISOString(),
    });
    facade.startRun(run.id, { nowMs: clockMs });

    // Wrong task.projectId ('proj_repo-b') inside Repo A run -> refused even though run.projectId & trustedRepoAliases match Repo A!
    const crossRepoTask = facade.runs.createTask({
      runId: run.id,
      projectId: 'proj_repo-b',
      title: 'Repo B Task Inside Repo A Run',
      description: 'Must not bypass via run alias union',
      assignedAgentId: workerAId,
      nowMs: clockMs,
    });
    await expect(
      facade.dispatchTask({
        runId: run.id,
        taskId: crossRepoTask.id,
        agentId: workerAId,
        trustedRepoAliases: ['repo-a', repoA],
        nowMs: clockMs,
      }),
    ).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });
    expect(managedSend).toHaveBeenCalledTimes(0);

    // Mid-queue onlyIf CWD drift: Worker A's cwd mutates to Repo B while queued inside managed.send -> refused!
    const driftTask = facade.runs.createTask({
      runId: run.id,
      projectId: 'proj_repo-a',
      title: 'Mid-queue CWD drift task',
      description: 'Session cwd drifts while queued',
      assignedAgentId: workerAId,
      nowMs: clockMs,
    });
    managedSend.mockImplementationOnce(
      async (
        _sessionId: string,
        _input: { idempotencyKey: string; text: string },
        opts?: { onlyIf?: () => string | undefined },
      ) => {
        sessions.find((s) => s.id === 'sess-a-worker')!.cwd = wtB;
        const refusal = opts?.onlyIf?.();
        if (refusal) throw coded(refusal, 'CONFLICT');
        return { id: 'act_should_never_happen', delivery: 'acknowledged' };
      },
    );
    await expect(
      facade.dispatchTask({ runId: run.id, taskId: driftTask.id, agentId: workerAId, nowMs: clockMs }),
    ).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });

    // Wake validation also refuses drifted workerA!
    expect(
      facade.dispatcher.validateWakeGrant(run.id, {
        recipientAgentId: workerAId,
        taskId: driftTask.id,
        nowMs: clockMs,
      }),
    ).toMatch(/changed|stale|outside/i);

    // Restore Worker A cwd, advance clock past expiry -> dispatch & wake fail closed, Stop succeeds, explicit renewal re-enables!
    sessions.find((s) => s.id === 'sess-a-worker')!.cwd = wtA;
    clockMs += 120_000;
    const afterExpTask = facade.runs.createTask({
      runId: run.id,
      projectId: 'proj_repo-a',
      title: 'Post-expiry task',
      description: 'Needs renewal',
      assignedAgentId: workerAId,
      nowMs: clockMs,
    });
    await expect(
      facade.dispatchTask({ runId: run.id, taskId: afterExpTask.id, agentId: workerAId, nowMs: clockMs }),
    ).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });
    expect(facade.dispatcher.validateWakeGrant(run.id, { recipientAgentId: leadAId, nowMs: clockMs })).toMatch(/expired/i);

    // Explicit owner renewal re-enables dispatch!
    facade.authorizeRunGrant(run.id, {
      authorizedBy: 'owner',
      allowedTools: ['dispatch_task', 'wake_coordinator'],
      allowedRepos: ['repo-a'],
      attachAgentIds: [workerAId],
      expiresAt: new Date(clockMs + 300_000).toISOString(),
    });
    const renewedDisp = await facade.dispatchTask({ runId: run.id, taskId: afterExpTask.id, agentId: workerAId, nowMs: clockMs });
    expect(renewedDisp.dispatch.executionState).toBe('running');

    const stopped = await facade.stopRun(run.id, { nowMs: clockMs });
    expect(stopped.stopState).toBe('stopped');
    facade.close();
  });
});

describe('RC custody — admission follows the managed session', () => {
  const sid = 'sess-worker-1', agentId = toPersistentAgentId(sid);
  const team = legacyTeamParticipantAgentId('team1', sid), participant = legacyParticipantAgentId(sid);
  const aliases = [agentId, sid, legacyOrchestrationAgentId(sid), team, participant];
  async function setup() {
    const h = await createS7Harness({ wired: true });
    syncManagedAgentsToRegistry({ db: h.owner.db, wakeNegotiator: h.facade.wakeNegotiator, sessions: h.sessions });
    for (const alias of [team, participant]) {
      h.owner.db.rawDb.prepare(`INSERT OR IGNORE INTO agents(id,handle,display_name,hue,persona,role_defaults_json,trust_tier,
        preferred_provider,status,config_version,created_at,updated_at)
        SELECT ?,?,display_name,hue,persona,role_defaults_json,trust_tier,preferred_provider,status,config_version,created_at,updated_at
        FROM agents WHERE id=?`).run(alias, alias, agentId);
      h.facade.wakeNegotiator.registerCapability(alias, { mode: 'native_managed', metadata: { managedSessionId: sid } });
    }
    const runId = h.facade.runs.createRun({ title: 'Custody', projectId: 'proj_alpha', coordinatorAgentId: agentId, initialStatus: 'running' }).id;
    h.facade.authorizeRunGrant(runId, { authorizedBy: 'owner', attachAgentIds: [agentId, team], expiresAt: futureGrantExpiry() });
    const dispatch = (orch = h.facade, agent = agentId) => {
      const taskId = orch.runs.createTask({ runId, title: 'Work', description: 'Unassigned' }).id;
      return orch.dispatchTask({ runId, taskId, agentId: agent });
    };
    const wake = (recipientAgentId = agentId) => h.facade.mailbox.enqueueAndDispatch({
      recipientAgentId, senderKind: 'human', senderId: 'owner', runId, kind: 'wake_notice', payload: { text: 'Check in' },
    });
    return { h, runId, dispatch, wake };
  }
  function barrier() {
    let release!: () => void;
    const wait = new Promise<void>(resolve => { release = resolve; });
    return { wait, release };
  }
  async function reopen(h: S7Harness) {
    h.facade.close();
    await h.owner.close();
    activeOwners.splice(activeOwners.indexOf(h.owner), 1);
    const owner = await LatticePersistenceOwner.open(h.dir);
    activeOwners.push(owner);
    return new OrchestrationV2Facade({ db: owner.db, getManaged: () => h.managedTarget,
      verifyHumanOwner: createAppHumanOwnerVerifier({ expectedApprovalToken: () => APPROVAL_TOKEN, expectedOwnerId: 'owner' }) });
  }

  it.each([false, true])('S1 blocks unrelated tasks and wakes after unconfirmed Stop (restart %s), releases on confirmation', async restart => {
    const { h, runId, dispatch } = await setup();
    const first = await dispatch();
    h.managedInterrupt.mockRejectedValueOnce(new Error('not confirmed'));
    expect((await h.facade.stopAgent(runId, agentId)).stopState).toBe('stop_unconfirmed');
    const orch = restart ? await reopen(h) : h.facade;
    try {
      const admission = await dispatch(orch).then(d => d.dispatch.id, () => 'blocked');
      expect.soft(admission).toBe('blocked');
      expect.soft(h.managedSend).toHaveBeenCalledTimes(1);
      for (const id of aliases) expect.soft(orch.validateWakeGrant(runId, { recipientAgentId: id, senderKind: 'human', messageKind: 'wake_notice' })).toBeTruthy();
      expect((await orch.stopAgent(runId, team)).stopState).toBe('stopped');
      expect(orch.runs.getDispatch(first.dispatch.id)).toMatchObject({ executionState: 'execution_ended', resourceState: 'resources_released' });
      expect((await dispatch(orch)).dispatch.executionState).toBe('running');
    } finally { orch.close(); }
  });

  it.each(['stop', 'remove'])('S5 releases an unassigned task on %s', async mode => {
    const { h, runId, dispatch } = await setup();
    const { dispatch: d } = await dispatch();
    expect(h.facade.runs.getTask(d.taskId)?.status).toBe('in_progress');
    const result = mode === 'remove' ? (await h.facade.removeAgent(runId, agentId)).stopResult : await h.facade.stopAgent(runId, agentId);
    expect(result.stopState).toBe('stopped');
    expect.soft(result.affectedTaskIds).toContain(d.taskId);
    expect(h.facade.runs.getTask(d.taskId)?.status).toBe('ready');
  });

  it.each(['team', 'grantless'])('S9 no %s wake during interrupt', async kind => {
    const { h, runId, dispatch, wake } = await setup();
    await dispatch();
    if (kind === 'grantless') h.owner.db.rawDb.prepare('DELETE FROM metadata WHERE key = ?').run('orch_v2:run_grant:' + runId);
    const held = barrier(), entered = barrier(), interrupt = h.managedInterrupt.getMockImplementation()!;
    h.managedInterrupt.mockImplementationOnce(async id => { entered.release(); await held.wait; return interrupt(id); });
    const stopping = h.facade.stopAgent(runId, agentId);
    try {
      await Promise.race([entered.wait, stopping]);
      for (const id of aliases) expect.soft(h.facade.dispatcher.isParticipantStopping(runId, id), id).toBe(true);
      const target = kind === 'team' ? team : agentId;
      expect.soft(h.facade.validateWakeGrant(runId, { recipientAgentId: target, senderKind: 'human', messageKind: 'wake_notice' })).toBeTruthy();
      expect.soft((await wake(target)).outcome).not.toBe('delivered');
      expect(h.managedSend).toHaveBeenCalledTimes(1);
    } finally { held.release(); await stopping; }
  });

  it.each(['refused', 'unknown', 'superseded'])('settles only a verified mailbox cancellation (%s)', async mode => {
    const { h, runId, wake } = await setup();
    const entered = barrier(), held = barrier();
    h.managedSend.mockImplementationOnce(async (_id, _input, opts) => {
      entered.release();
      await held.wait;
      const reason = opts.onlyIf();
      expect(reason).toBeTruthy();
      return { id: 'no-send', delivery: mode === 'superseded' ? 'acknowledged' : 'cancelled',
        settled: true, uncertain: mode === 'unknown', error: reason };
    });
    const sending = wake(team);
    await Promise.race([entered.wait, sending]);
    if (mode === 'superseded') {
      h.owner.db.rawDb.prepare("UPDATE outbox SET fencing_epoch=fencing_epoch+1 WHERE kind='mailbox_wake'").run();
    } else {
      expect((await h.facade.stopAgent(runId, agentId)).stopState).toBe('stop_unconfirmed');
    }
    held.release();
    expect((await sending).outcome).toBe('failed');
    const op = h.owner.db.rawDb.prepare("SELECT state FROM outbox WHERE kind='mailbox_wake'").get();
    expect(op).toMatchObject({ state: mode === 'refused' ? 'failed' : mode === 'unknown' ? 'uncertain' : 'submitting' });
    expect(h.facade.listRunningAgentIds(runId)).not.toContain(agentId);
    expect(h.facade.dispatcher.isParticipantStopping(runId, sid)).toBe(mode === 'unknown');
  });

  it.each(['remove', 'stop', 'run'])('S2 %s wins a mailbox race after onlyIf', async mode => {
    const { h, runId, wake } = await setup();
    const held = barrier(), entered = barrier(), send = h.managedSend.getMockImplementation()!;
    h.managedSend.mockImplementationOnce(async (session, input, opts) => {
      expect(opts.onlyIf()).toBeUndefined();
      entered.release();
      await held.wait;
      return send(session, input, { ...opts, onlyIf: undefined });
    });
    const sending = wake();
    await Promise.race([entered.wait, sending]);
    const outbox = () => h.owner.db.rawDb.prepare("SELECT state FROM outbox WHERE kind = 'mailbox_wake'").get();
    expect(outbox()).toMatchObject({ state: 'submitting' });
    const result = mode === 'run' ? await h.facade.stopRun(runId)
      : mode === 'remove' ? (await h.facade.removeAgent(runId, agentId)).stopResult : await h.facade.stopAgent(runId, agentId);
    held.release();
    const late = await sending;
    expect.soft(result.stopState).toBe('stop_unconfirmed');
    expect.soft(late.outcome).not.toBe('delivered');
    expect.soft(outbox()).toMatchObject({ state: 'uncertain' });
    expect(h.facade.listRunningAgentIds(runId)).not.toContain(agentId);
    if (mode !== 'run') {
      const fresh = await reopen(h);
      try {
        expect(fresh.dispatcher.isParticipantStopping(runId, team)).toBe(true);
        expect((await fresh.stopAgent(runId, sid)).stopState).toBe('stopped');
        expect(fresh.dispatcher.isParticipantStopping(runId, agentId)).toBe(false);
        expect(fresh.isAgentRemovedFromRun(runId, team)).toBe(mode === 'remove');
      } finally { fresh.close(); }
    }
  });

  it.each(['cancelled', 'uncertain', 'released', 'new epoch'])('rejects a late task receipt after %s', async mode => {
    const { h, runId, dispatch } = await setup();
    const gate = barrier(), entered = barrier(), send = h.managedSend.getMockImplementation()!;
    h.managedSend.mockImplementationOnce(async (session, input, opts) => {
      expect(opts.onlyIf()).toBeUndefined();
      entered.release();
      await gate.wait;
      return send(session, input);
    });
    const pending = dispatch();
    await Promise.race([entered.wait, pending]);
    const d = h.facade.runs.listDispatches({ runId })[0]!;
    if (mode === 'cancelled') h.facade.runs.transitionRun(runId, 'cancelled');
    if (mode === 'uncertain') h.facade.runs.updateExecutionState(d.id, 'uncertain');
    if (mode === 'released') {
      h.facade.runs.updateExecutionState(d.id, 'execution_ended');
      h.facade.runs.updateResourceState(d.id, 'resources_released');
    }
    if (mode === 'new epoch') h.owner.db.rawDb.prepare('UPDATE outbox SET fencing_epoch = fencing_epoch + 1 WHERE operation_id = ?').run(d.operationId);
    gate.release();
    await expect(pending).rejects.toMatchObject({ code: 'CONFLICT' });
    expect(h.facade.outbox.getByOperationId(d.operationId)?.state).not.toBe('acknowledged');
    if (mode === 'released') expect(h.facade.runs.getDispatch(d.id)?.executionState).toBe('execution_ended');
    if (mode === 'uncertain') expect(h.facade.runs.getDispatch(d.id)?.executionState).toBe('uncertain');
  });

  it('blocks a managed task and human mailbox wake from another run while work is owned', async () => {
    const { h, dispatch } = await setup();
    await dispatch();
    const runId = h.facade.runs.createRun({ title: 'Another run', projectId: 'proj_alpha', coordinatorAgentId: agentId, initialStatus: 'running' }).id;
    const mail = await h.facade.mailbox.enqueueAndDispatch({ recipientAgentId: team, senderKind: 'human',
      senderId: 'owner', runId, kind: 'wake_notice', payload: { text: 'Check in' } });
    expect(mail.outcome).not.toBe('delivered');
    expect(() => h.facade.authorizeRunGrant(runId, { authorizedBy: 'owner', attachAgentIds: [agentId], expiresAt: futureGrantExpiry() })).toThrow(/boundary collision/);
    expect(h.managedSend).toHaveBeenCalledTimes(1);
  });

  it('blocks a managed task while a grantless human wake in another run owns the session', async () => {
    const { h, dispatch } = await setup();
    const runId = h.facade.runs.createRun({ title: 'Second', projectId: 'proj_alpha', coordinatorAgentId: agentId, initialStatus: 'running' }).id;
    const mail = await h.facade.mailbox.enqueueAndDispatch({ recipientAgentId: agentId, senderKind: 'human',
      senderId: 'owner', runId, kind: 'wake_notice', payload: { text: 'Check in' } });
    expect(mail.outcome).toBe('delivered');
    await expect(dispatch()).rejects.toThrow(/being stopped|another run/);
    expect(h.managedSend).toHaveBeenCalledTimes(1);
  });

  it('uses durable state even for an interrupted stop before its promise settles', async () => {
    const { h, runId, dispatch } = await setup();
    await dispatch();
    const held = barrier(), entered = barrier();
    h.managedInterrupt.mockImplementationOnce(async () => { entered.release(); await held.wait; return { ok: false }; });
    const stop = h.facade.stopAgent(runId, team);
    await Promise.race([entered.wait, stop]);
    const resumed = new OrchestrationV2Facade({ db: h.owner.db, getManaged: () => h.managedTarget,
      verifyHumanOwner: createAppHumanOwnerVerifier({ expectedApprovalToken: () => APPROVAL_TOKEN, expectedOwnerId: 'owner' }) });
    try {
      expect(resumed.dispatcher.isParticipantStopping(runId, sid)).toBe(true);
      await expect(dispatch(resumed, agentId)).rejects.toBeDefined();
      expect(h.managedSend).toHaveBeenCalledTimes(1);
    } finally { resumed.close(); held.release(); await stop; }
  });

  it.each(['running', 'interrupt-requested'])('keeps an acknowledged but still %s execution fenced and allows an unrelated participant', async execution => {
    const { h, runId, dispatch } = await setup();
    await dispatch();
    const session = h.sessions.find(s => s.id === sid)!;
    h.managedInterrupt.mockImplementationOnce(async () => { session.execution = execution; return { delivery: 'acknowledged' }; });
    expect((await h.facade.stopAgent(runId, participant)).stopState).toBe('stop_unconfirmed');
    expect(h.facade.dispatcher.isParticipantStopping(runId, agentId)).toBe(true);
    expect(h.facade.dispatcher.isParticipantStopping(runId, 'sess-worker-2')).toBe(false);
    await expect(dispatch()).rejects.toBeDefined();
    session.execution = 'idle';
    expect((await h.facade.stopAgent(runId, sid)).stopState).toBe('stopped');
    expect(h.facade.dispatcher.isParticipantStopping(runId, team)).toBe(false);
  });

  it.each([true, false])('releases a verified finished wake when evidence arrives before reopen = %s', async before => {
    const { h, runId, wake, dispatch } = await setup();
    expect((await wake(team)).outcome).toBe('delivered');
    const action = [...h.actions.keys()][0];
    h.facade.close();
    if (before) h.settleAction(action, 'finished');
    const fresh = await reopen(h);
    try {
      if (!before) {
        expect(fresh.dispatcher.isParticipantStopping(runId, sid)).toBe(true);
        h.settleAction(action, 'finished');
      }
      expect(fresh.dispatcher.isParticipantStopping(runId, sid)).toBe(false);
      expect(fresh.dispatcher.uncertainParticipants(runId)).toEqual([]);
      expect((await dispatch(fresh)).dispatch.executionState).toBe('running');
    } finally { fresh.close(); }
  });

  it('restores an acknowledged mailbox turn without reviving its removal after restart', async () => {
    const { h, runId, wake } = await setup();
    expect((await wake(team)).outcome).toBe('delivered');
    const fresh = await reopen(h);
    try {
      expect(fresh.dispatcher.isParticipantStopping(runId, agentId)).toBe(true);
      expect((await fresh.removeAgent(runId, agentId)).stopResult.stopState).toBe('stopped');
      expect(h.managedInterrupt).toHaveBeenCalledWith(sid, expect.any(String));
      expect(fresh.isAgentRemovedFromRun(runId, participant)).toBe(true);
      expect(fresh.dispatcher.isParticipantStopping(runId, team)).toBe(false);
    } finally { fresh.close(); }
  });

  it('retains custody when a send receipt says delivery is unknown', async () => {
    const { h, runId, dispatch } = await setup();
    h.managedSend.mockResolvedValueOnce({ id: 'lost', delivery: 'unknown', uncertain: true });
    await expect(dispatch()).rejects.toBeDefined();
    expect(h.facade.dispatcher.isParticipantStopping(runId, team)).toBe(true);
    await expect(dispatch()).rejects.toBeDefined();
    expect(h.managedSend).toHaveBeenCalledTimes(1);
  });

  it('S8 positive pre-submit cancellation settles a concurrently stopped dispatch', async () => {
    const { h, runId, dispatch } = await setup();
    const held = barrier(), entered = barrier();
    h.managedSend.mockImplementationOnce(async (_s, _input, opts) => {
      entered.release();
      await held.wait;
      const refusal = opts.onlyIf();
      expect(refusal).toBeTruthy();
      return { id: 'never-sent', delivery: 'cancelled', settled: true, uncertain: false, error: refusal };
    });
    const sending = dispatch();
    await Promise.race([entered.wait, sending]);
    const stop = await h.facade.stopAgent(runId, agentId);
    expect(stop.stopState).toBe('stop_unconfirmed');
    held.release();
    await expect(sending).rejects.toBeDefined();
    expect(h.actions.size).toBe(0);
    const d = h.facade.runs.getDispatch(stop.unconfirmedDispatchIds[0]!)!;
    expect.soft(d).toMatchObject({ resultState: 'cancelled', executionState: 'execution_ended', resourceState: 'resources_released' });
    expect.soft(h.owner.db.rawDb.prepare('SELECT state FROM outbox WHERE operation_id = ?').get(d.operationId)).not.toMatchObject({ state: 'uncertain' });
    expect(h.facade.dispatcher.isParticipantStopping(runId, team)).toBe(false);
    expect((await dispatch()).dispatch.executionState).toBe('running');
  });
});

describe('Packet S recovery', () => {
  const worker = toPersistentAgentId('sess-worker-1'), lead = toPersistentAgentId('sess-coord-1');
  async function openRun() {
    const h = await createS7Harness({ wired: true });
    syncManagedAgentsToRegistry({ db: h.owner.db, wakeNegotiator: h.facade.wakeNegotiator, sessions: h.sessions });
    const runId = h.facade.runs.createRun({ title: 'Recovery', projectId: 'proj_alpha', coordinatorAgentId: lead, initialStatus: 'running' }).id;
    h.facade.authorizeRunGrant(runId, { authorizedBy: 'owner', attachAgentIds: [worker, lead], expiresAt: futureGrantExpiry() });
    const taskId = h.facade.runs.createTask({ runId, title: 'Finish once', description: 'Recovery' }).id;
    const dispatch = (orch = h.facade, completeTaskOnSuccess = true) => orch.dispatchTask({ runId, taskId, agentId: worker, completeTaskOnSuccess });
    const wake = (recipientAgentId: string) => h.facade.mailbox.enqueueAndDispatch({
      runId, senderKind: 'human', senderId: 'owner', recipientAgentId, kind: 'wake_notice', payload: { text: 'Check in' },
    });
    let owner = h.owner;
    async function reopen(prev = h.facade) {
      prev.close();
      await owner.close();
      activeOwners.splice(activeOwners.indexOf(owner), 1);
      owner = await LatticePersistenceOwner.open(h.dir);
      activeOwners.push(owner);
      const wakeAdapter = createManagedWakeDispatchAdapter({
        getManaged: () => h.managedTarget, getWakeNegotiator: () => orch.wakeNegotiator,
        validateRunGrant: info => orch.validateWakeGrant(info.runId, { ...info, includeCurrentMessageInCap: true }),
        onWakeActionDispatched: info => orch.recordWakeActionDispatched(info),
        isRunBlocked: id => orch.isRunStoppedOrPaused(id), isAgentRemoved: (id, agent) => orch.isAgentRemovedFromRun(id, agent),
      });
      const orch = new OrchestrationV2Facade({ db: owner.db, wakeAdapter, getManaged: () => h.managedTarget,
        verifyHumanOwner: createAppHumanOwnerVerifier({ expectedApprovalToken: () => APPROVAL_TOKEN, expectedOwnerId: 'owner' }) });
      return orch;
    }
    const notices = () => owner.db.rawDb.prepare("SELECT id, status, kind FROM mailbox WHERE run_id = ? AND kind IN ('worker_done','worker_failed')").all(runId);
    return { h, runId, taskId, dispatch, wake, reopen, notices };
  }

  it('S-1 settles an exact acknowledged success once, without a startup send or later cancellation', async () => {
    const { h, runId, taskId, dispatch, reopen, notices } = await openRun();
    const d = await dispatch();
    h.facade.close();
    h.settleAction(d.actionId!, 'finished');
    const orch = await reopen();
    try {
      for (let i = 0; i < 2; i++) await orch.reconcileDispatchesOnStartup(async () => ({ status: 'completed' }));
      expect.soft(orch.runs.getDispatch(d.dispatch.id)).toMatchObject({ resultState: 'succeeded', executionState: 'execution_ended', resourceState: 'resources_released' });
      expect.soft(orch.outbox.getByOperationId(d.dispatch.operationId)?.state).toBe('completed');
      expect.soft(orch.runs.getTask(taskId)?.status).toBe('completed');
      expect.soft(notices()).toEqual([expect.objectContaining({ kind: 'worker_done', status: 'pending' })]);
      expect(h.managedSend).toHaveBeenCalledTimes(1);
      orch.resumeRun(runId);
      await orch.flushSettlements();
      expect(h.managedSend).toHaveBeenCalledTimes(2);
      h.settleAction([...h.actions.keys()][1]!, 'finished');
      await orch.flushSettlements();
      expect(orch.transitionRun(runId, 'completed').status).toBe('completed');
    } finally { orch.close(); }
  });


  it.each(['failed', 'cancelled', 'unknown'] as const)('S-1 maps %s without inventing success or submitting twice', async state => {
    const { h, dispatch, reopen, notices } = await openRun();
    const d = await dispatch();
    h.facade.close();
    h.settleAction(d.actionId!, state);
    const orch = await reopen();
    try {
      await orch.reconcileDispatchesOnStartup(async () => ({ status: 'completed' }));
      expect(orch.runs.getDispatch(d.dispatch.id)?.resultState).toBe(state === 'unknown' ? 'pending' : state);
      expect(notices().map(m => m.kind)).toEqual(state === 'failed' ? ['worker_failed'] : []);
      if (state === 'unknown') {
        await expect(dispatch(orch)).rejects.toThrow();
        h.settleAction(d.actionId!, 'finished');
        await orch.flushSettlements();
        expect(orch.runs.getDispatch(d.dispatch.id)?.resultState).toBe('succeeded');
      }
      expect(h.managedSend.mock.calls.filter(c => c[0] === 'sess-worker-1')).toHaveLength(1);
    } finally { orch.close(); }
  });

  it('S-1 distinguishes execution from resource custody through restart and preserves optional completion', async () => {
    const { h, taskId, runId, dispatch, reopen, notices } = await openRun();
    let held = true;
    Object.assign(h.managedTarget, { custodyFor: () => ({ recoveryAvailable: true, record: { state: held ? 'cleanup-pending' : 'released' } }) });
    const d = await dispatch(h.facade, false);
    h.settleAction(d.actionId!, 'finished');
    await h.facade.flushSettlements();
    expect.soft(h.facade.runs.getDispatch(d.dispatch.id)).toMatchObject({ executionState: 'execution_ended', resourceState: 'release_unconfirmed' });
    expect.soft(h.facade.dispatcher.isParticipantStopping(runId, worker)).toBe(true);
    expect.soft(notices()).toHaveLength(0);
    const orch = await reopen();
    try {
      await orch.reconcileDispatchesOnStartup(async () => 'unknown');
      expect(orch.dispatcher.isParticipantStopping(runId, worker)).toBe(true);
      held = false;
      h.settleAction(d.actionId!, 'finished');
      await orch.flushSettlements();
      expect(orch.runs.getDispatch(d.dispatch.id)).toMatchObject({ resultState: 'succeeded', resourceState: 'resources_released' });
      expect(orch.runs.getTask(taskId)?.status).toBe('in_progress');
      expect(orch.dispatcher.isParticipantStopping(runId, worker)).toBe(false);
      expect(notices()).toHaveLength(1);
    } finally { orch.close(); }
  });

  it('S-1 restores running turns, rejects another session’s outcome and releases on exact proof', async () => {
    const { h, runId, dispatch, reopen } = await openRun();
    const d = await dispatch();
    const orch = await reopen();
    try {
      await orch.reconcileDispatchesOnStartup(async () => 'running');
      const action = h.actions.get(d.actionId!)!;
      action.sessionId = 'sess-worker-2';
      h.settleAction(action.id, 'finished');
      await orch.flushSettlements();
      expect(orch.runs.getDispatch(d.dispatch.id)?.resultState).toBe('pending');
      expect(orch.dispatcher.isParticipantStopping(runId, worker)).toBe(true);
      action.sessionId = 'sess-worker-1';
      h.settleAction(action.id, 'finished');
      await orch.flushSettlements();
      expect(orch.runs.getDispatch(d.dispatch.id)?.resultState).toBe('succeeded');
    } finally { orch.close(); }
  });

  it.each([false, true])('S-3 clears confirmed stop custody without reviving cancelled work (restart %s)', async restart => {
    const { h, runId, dispatch, reopen, notices } = await openRun();
    const d = await dispatch();
    h.managedInterrupt.mockRejectedValueOnce(new Error('No receipt'));
    expect((await h.facade.stopAgent(runId, worker)).stopState).toBe('stop_unconfirmed');
    const orch = restart ? await reopen() : h.facade;
    try {
      if (restart) await orch.reconcileDispatchesOnStartup(async () => 'running');
      await expect(dispatch(orch)).rejects.toThrow();
      h.settleAction(d.actionId!, 'finished');
      await orch.flushSettlements();
      expect(orch.runs.getDispatch(d.dispatch.id)).toMatchObject({ resultState: 'cancelled', resourceState: 'resources_released' });
      expect(notices()).toHaveLength(0);
      expect((await dispatch(orch)).dispatch.executionState).toBe('running');
    } finally { orch.close(); }
  });

  it('S-3 retains an unconfirmed stopped wake until the same turn ends, then admits new authorized work', async () => {
    const { h, runId, wake, dispatch } = await openRun();
    await wake(worker);
    const actionId = [...h.actions.keys()][0]!;
    h.managedInterrupt.mockRejectedValueOnce(new Error('Still running'));
    expect((await h.facade.stopAgent(runId, worker)).stopState).toBe('stop_unconfirmed');
    await expect(dispatch()).rejects.toThrow();
    h.settleAction(actionId, 'finished');
    await h.facade.flushSettlements();
    expect.soft(h.facade.dispatcher.isParticipantStopping(runId, worker)).toBe(false);
    expect((await dispatch()).dispatch.executionState).toBe('running');
  });

  it.each(['participant', 'participant without auto-completion', 'run', 'run without auto-completion'])('S-1 retains verified success if Stop arrives between execution and release (%s)', async target => {
    const { h, runId, taskId, dispatch, reopen } = await openRun();
    let held = true;
    Object.assign(h.managedTarget, { custodyFor: () => ({ recoveryAvailable: true, record: { state: held ? 'cleanup-pending' : 'released' } }) });
    const autoComplete = !target.endsWith('without auto-completion');
    const participant = target.startsWith('participant');
    const d = await dispatch(h.facade, autoComplete);
    h.settleAction(d.actionId!, 'finished');
    expect.soft(h.facade.runs.getDispatch(d.dispatch.id)).toMatchObject({ resultState: 'succeeded', resourceState: 'release_unconfirmed' });
    h.managedInterrupt.mockRejectedValueOnce(new Error('cleanup pending'));
    if (participant) expect((await h.facade.stopAgent(runId, worker)).stopState).toBe('stop_unconfirmed');
    else {
      const stop = await h.facade.stopRun(runId);
      expect(stop.stopState).toBe('stop_unconfirmed');
      expect(stop.cancelledTaskIds.includes(taskId)).toBe(!autoComplete);
    }
    expect.soft(h.facade.runs.getDispatch(d.dispatch.id)?.resultState).toBe('succeeded');
    if (participant) expect(h.facade.runs.getTask(taskId)?.status).toBe('in_progress');
    held = false;
    const orch = await reopen();
    try {
      await orch.reconcileDispatchesOnStartup(async () => 'unknown');
      expect(orch.runs.getDispatch(d.dispatch.id)).toMatchObject({ resultState: 'succeeded', resourceState: 'resources_released' });
      expect(orch.runs.getTask(taskId)?.status).toBe(autoComplete ? 'completed' : participant ? 'ready' : 'cancelled');
      if (!participant) expect(orch.runs.getRun(runId)?.status).toBe('cancelled');
      if (participant && !autoComplete) {
        await orch.reconcileDispatchesOnStartup(async () => 'unknown');
        expect(orch.runs.getTask(taskId)?.status).toBe('ready');
      }
      expect(orch.outbox.getByOperationId(d.dispatch.operationId)?.state).toBe('completed');
      expect(h.managedSend).toHaveBeenCalledTimes(1);
    } finally { orch.close(); }
  });

  it('S-4 keeps the reserved completion undelivered after revocation and rechecks authority on explicit resume', async () => {
    const { h, runId, dispatch, wake, notices } = await openRun();
    await wake(lead);
    const action = [...h.actions.keys()][0]!;
    const d = await dispatch();
    h.settleAction(d.actionId!, 'finished');
    await h.facade.flushSettlements();
    expect(notices()).toHaveLength(1);
    h.facade.revokeRunGrant(runId);
    h.settleAction(action, 'finished');
    await h.facade.flushSettlements();
    expect(h.managedSend).toHaveBeenCalledTimes(2);
    h.facade.authorizeRunGrant(runId, { authorizedBy: 'owner', attachAgentIds: [worker, lead], expiresAt: futureGrantExpiry() });
    h.facade.resumeRun(runId);
    await h.facade.flushSettlements();
    h.facade.resumeRun(runId);
    await h.facade.flushSettlements();
    expect(h.managedSend).toHaveBeenCalledTimes(3);
    expect(notices()).toHaveLength(1);
  });

  it('S-4 keeps one completion pending through a running Coordinator restart and delivers once when free', async () => {
    const { h, runId, wake, dispatch, reopen, notices } = await openRun();
    await wake(lead);
    const action = [...h.actions.keys()][0]!;
    const orch = await reopen();
    try {
      await orch.reconcileDispatchesOnStartup(async () => 'running');
      expect(h.managedSend).toHaveBeenCalledTimes(1);
      const d = await dispatch(orch);
      h.settleAction(d.actionId!, 'finished');
      await orch.flushSettlements();
      expect.soft(notices()).toEqual([expect.objectContaining({ kind: 'worker_done', status: 'pending' })]);
      expect(h.managedSend).toHaveBeenCalledTimes(2);
      h.settleAction(action, 'finished');
      await orch.flushSettlements();
      h.settleAction(action, 'finished');
      await orch.flushSettlements();
      expect.soft(notices()).toHaveLength(1);
      expect.soft(h.managedSend).toHaveBeenCalledTimes(3);
      expect(h.managedSend.mock.calls[2]?.[1].text).toContain('worker_done');
      expect(orch.dispatcher.isParticipantStopping(runId, lead)).toBe(false);
    } finally { orch.close(); }
  });
});
