import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ConversationWakeBridge,
  ConversationWakeNotice,
  WakeDispatchAdapter,
  WakeDispatchRequest,
  WakeDispatchResult,
} from '../../../shared/native-architecture-contracts.js';
import type { WakeCapabilityMode } from '../../../shared/runtime-contract-v2.js';
import { LatticeDb } from '../../db/lattice-db.js';
import { OutboxError, TransactionalOutbox } from '../../db/outbox.js';
import {
  AgentMailboxService,
  DecisionLedger,
  DecisionLedgerError,
  MailboxError,
  ReviewService,
  RunTaskStore,
  RunTaskStoreError,
  WakeNegotiator,
} from './index.js';

const tempDirs: string[] = [];
const openDbs: LatticeDb[] = [];

const BASE_TIME_MS = 1_764_700_000_000;
const SAMPLE_SHA = 'a'.repeat(64);
const SAMPLE_SCOPE_HASH = 'b'.repeat(64);

/**
 * Clearly labelled STAND-IN `WakeDispatchAdapter` for WP-4 foundation tests.
 * Proves event-driven wake negotiation and delivery without invoking any live provider runtime.
 */
class StandInWakeDispatchAdapter implements WakeDispatchAdapter {
  readonly requests: WakeDispatchRequest[] = [];
  readonly notifications: WakeDispatchRequest[] = [];
  private readonly failForAgent = new Map<string, 'throw' | 'failed'>();

  setFailureMode(agentId: string, mode: 'throw' | 'failed' | undefined): void {
    if (mode === undefined) this.failForAgent.delete(agentId);
    else this.failForAgent.set(agentId, mode);
  }

  async dispatch(request: WakeDispatchRequest): Promise<WakeDispatchResult> {
    this.requests.push(request);
    const fault = this.failForAgent.get(request.message.recipientAgentId);
    if (fault === 'throw') {
      throw new Error(`Stand-in adapter simulated crash for ${request.message.recipientAgentId} with Bearer secret-leak-token-1234567890`);
    }
    if (fault === 'failed') {
      return {
        outcome: 'failed',
        mode: request.capability.mode,
        detail: 'Stand-in adapter explicit rejection',
      };
    }
    if (request.capability.mode === 'notification_only') {
      this.notifications.push(request);
      return {
        outcome: 'notified',
        mode: 'notification_only',
        detail: 'Stand-in notification emitted (no turn execution claimed)',
      };
    }
    if (request.capability.mode === 'native_managed' || request.capability.mode === 'external_auto') {
      return {
        outcome: 'delivered',
        mode: request.capability.mode,
        detail: `Stand-in immediate wake delivered (${request.capability.mode})`,
      };
    }
    return {
      outcome: 'queued_for_pull',
      mode: request.capability.mode,
      detail: 'Stand-in retained for pull',
    };
  }
}

/**
 * Clearly labelled STAND-IN `ConversationWakeBridge` recording emitted wake notices.
 */
class StandInConversationWakeBridge implements ConversationWakeBridge {
  readonly notices: ConversationWakeNotice[] = [];

  async notifyWake(notice: ConversationWakeNotice): Promise<{ readonly delivered: boolean; readonly detail?: string }> {
    this.notices.push(notice);
    return { delivered: true, detail: 'Stand-in conversation wake bridge recorded notice' };
  }
}

interface TestFixture {
  readonly dir: string;
  readonly db: LatticeDb;
  readonly outbox: TransactionalOutbox;
  readonly runTaskStore: RunTaskStore;
  readonly wakeNegotiator: WakeNegotiator;
  readonly wakeAdapter: StandInWakeDispatchAdapter;
  readonly wakeBridge: StandInConversationWakeBridge;
  readonly mailbox: AgentMailboxService;
  readonly decisionLedger: DecisionLedger;
  readonly reviewService: ReviewService;
}

function seedAgent(db: LatticeDb, id: string, handle: string, nowIso: string): void {
  db.rawDb
    .prepare(
      `INSERT INTO agents(
        id, handle, display_name, hue, persona, role_defaults_json, trust_tier,
        preferred_provider, status, config_version, created_at, updated_at
      ) VALUES (?, ?, ?, 210, 'Test teammate', '{"role":"edit","policy":"workspace","network":"off"}',
        'standard', 'claude', 'active', 1, ?, ?)`,
    )
    .run(id, handle, handle, nowIso, nowIso);
}

function seedExecutionSession(db: LatticeDb, id: string, agentId: string, hostId: string, nowIso: string): void {
  db.rawDb
    .prepare(
      `INSERT INTO execution_sessions(
        id, agent_id, project_id, host_id, cwd, provider, mode, access,
        fencing_epoch, custody_state, state, agent_config_version, context_scope_hash,
        created_at, updated_at
      ) VALUES (?, ?, 'proj_wp4', ?, 'C:/workspace/test', 'claude', 'structured_turn', 'write',
        1, 'owned', 'running', 1, ?, ?, ?)`,
    )
    .run(id, agentId, hostId, SAMPLE_SCOPE_HASH, nowIso, nowIso);
}

function setupFixture(): TestFixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-orch-v2-test-'));
  tempDirs.push(dir);
  const db = LatticeDb.open(dir);
  openDbs.push(db);

  const nowIso = new Date(BASE_TIME_MS).toISOString();
  db.transaction((raw) => {
    raw
      .prepare(
        `INSERT INTO execution_hosts(id, name, transport, endpoint, status, capabilities_json, created_at, updated_at)
         VALUES ('host_local', 'Local Test Host', 'local_pipe', '\\\\.\\pipe\\standin', 'online',
           '{"protocolVersion":1,"platform":"win32","providers":["claude","codex"],"supportsWorktrees":true,"supportsJobCustody":true,"allowedRoots":["C:/workspace"]}',
           ?, ?)`,
      )
      .run(nowIso, nowIso);

    raw
      .prepare(
        `INSERT INTO conversations(id, project_id, kind, title, participant_agent_ids_json, open_floor, revision, stopped_through_seq, last_seq, created_at, updated_at)
         VALUES ('conv_orch', 'proj_wp4', 'room', 'Orchestration Room', '[]', 1, 0, 0, 0, ?, ?)`,
      )
      .run(nowIso, nowIso);
  });

  for (const [id, handle] of [
    ['agent_coord', 'coord'],
    ['agent_w1', 'worker-one'],
    ['agent_w2', 'worker-two'],
    ['agent_w3', 'worker-three'],
    ['agent_reviewer', 'reviewer'],
    ['agent_ext', 'external-auto'],
    ['agent_notify', 'notify-only'],
    ['agent_offline', 'offline-agent'],
    ['agent_poll', 'polling-agent'],
  ] as const) {
    seedAgent(db, id, handle, nowIso);
  }

  seedExecutionSession(db, 'exec_w1', 'agent_w1', 'host_local', nowIso);
  seedExecutionSession(db, 'exec_w2', 'agent_w2', 'host_local', nowIso);
  seedExecutionSession(db, 'exec_w3', 'agent_w3', 'host_local', nowIso);

  const clock = () => new Date(BASE_TIME_MS);
  const outbox = new TransactionalOutbox(db);
  const runTaskStore = new RunTaskStore(db, outbox, { now: clock });
  const wakeNegotiator = new WakeNegotiator(db, { now: clock });
  const wakeAdapter = new StandInWakeDispatchAdapter();
  const wakeBridge = new StandInConversationWakeBridge();
  const mailbox = new AgentMailboxService(db, outbox, wakeNegotiator, {
    wakeAdapter,
    conversationWakeBridge: wakeBridge,
    now: clock,
  });
  const decisionLedger = new DecisionLedger(db, outbox, {
    now: clock,
    verifyHumanOwner: (caller) => caller.actorId === 'owner_primary',
  });
  const reviewService = new ReviewService(db, decisionLedger, { now: clock });

  return {
    dir,
    db,
    outbox,
    runTaskStore,
    wakeNegotiator,
    wakeAdapter,
    wakeBridge,
    mailbox,
    decisionLedger,
    reviewService,
  };
}

function expectCodedError<T extends { code: string }>(
  fn: () => unknown,
  ctor: new (...args: any[]) => T,
  code: string,
): void {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ctor);
  expect((caught as T).code).toBe(code);
}

afterEach(() => {
  while (openDbs.length > 0) {
    try { openDbs.pop()!.close(); } catch {}
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  }
});

describe('WP-4 Independent Orchestration Foundations (Track C)', () => {
  it('runs a 3-worker parallel DAG with cycle rejection, automatic unblocking, zero-polling worker_done coordinator wake (stand-in adapter), and strict 3-state dispatch separation', async () => {
    const { runTaskStore, wakeNegotiator, wakeAdapter, wakeBridge, mailbox, outbox } = setupFixture();

    // Register coordinator as native_managed for immediate zero-polling wakes.
    wakeNegotiator.registerCapability('agent_coord', {
      mode: 'native_managed',
      maxBatchBytes: 32_768,
      nowMs: BASE_TIME_MS,
    });

    // Run lifecycle: pending -> running -> paused -> running -> completed.
    const run = runTaskStore.createRun({
      id: 'run_dag_1',
      projectId: 'proj_wp4',
      conversationId: 'conv_orch',
      coordinatorAgentId: 'agent_coord',
      title: 'Three-worker parallel build',
      nowMs: BASE_TIME_MS,
    });
    expect(run.status).toBe('pending');

    const runningRun = runTaskStore.transitionRun(run.id, 'running', { nowMs: BASE_TIME_MS + 10 });
    expect(runningRun.status).toBe('running');
    expect(runningRun.endedAt).toBeUndefined();

    // Create 3 independent worker tasks + 1 downstream join task depending on all 3.
    const t1 = runTaskStore.createTask({
      id: 'task_w1',
      runId: run.id,
      assignedAgentId: 'agent_w1',
      title: 'Worker 1 slice',
      description: 'Implement module A',
      acceptanceCriteria: ['Module A tests pass'],
      nowMs: BASE_TIME_MS + 20,
    });
    const t2 = runTaskStore.createTask({
      id: 'task_w2',
      runId: run.id,
      assignedAgentId: 'agent_w2',
      title: 'Worker 2 slice',
      description: 'Implement module B',
      acceptanceCriteria: ['Module B tests pass'],
      nowMs: BASE_TIME_MS + 21,
    });
    const t3 = runTaskStore.createTask({
      id: 'task_w3',
      runId: run.id,
      assignedAgentId: 'agent_w3',
      title: 'Worker 3 slice',
      description: 'Implement module C',
      acceptanceCriteria: ['Module C tests pass'],
      nowMs: BASE_TIME_MS + 22,
    });
    const tJoin = runTaskStore.createTask({
      id: 'task_join',
      runId: run.id,
      assignedAgentId: 'agent_coord',
      title: 'Integrate 3 slices',
      description: 'Combine outputs from all 3 workers',
      dependsOnTaskIds: [t1.id, t2.id, t3.id],
      acceptanceCriteria: ['Integrated build passes'],
      nowMs: BASE_TIME_MS + 23,
    });

    expect(t1.status).toBe('ready');
    expect(t2.status).toBe('ready');
    expect(t3.status).toBe('ready');
    expect(tJoin.status).toBe('blocked');
    expect(runTaskStore.listReadyTasks(run.id).map((t) => t.id)).toEqual(['task_w1', 'task_w2', 'task_w3']);

    // Dependency cycle rejections (self-cycle and transitive cycle) + blocked dispatch refusal.
    expectCodedError(
      () => runTaskStore.setTaskDependencies(t1.id, [t1.id]),
      RunTaskStoreError,
      'CYCLE_DETECTED',
    );
    expectCodedError(
      () => runTaskStore.setTaskDependencies(t1.id, [tJoin.id]),
      RunTaskStoreError,
      'CYCLE_DETECTED',
    );
    expectCodedError(
      () =>
        runTaskStore.createDispatch({
          runId: run.id,
          taskId: tJoin.id,
          agentId: 'agent_coord',
          executionSessionId: 'exec_w1',
        }),
      RunTaskStoreError,
      'UNMET_DEPENDENCIES',
    );

    // Dispatch all 3 workers in parallel; verify atomic conservative task_dispatch outbox entries.
    const d1 = runTaskStore.createDispatch({
      id: 'disp_w1_1',
      taskId: t1.id,
      agentId: 'agent_w1',
      executionSessionId: 'exec_w1',
      payload: { slice: 'A' },
      nowMs: BASE_TIME_MS + 100,
    });
    const d2 = runTaskStore.createDispatch({
      id: 'disp_w2_1',
      taskId: t2.id,
      agentId: 'agent_w2',
      executionSessionId: 'exec_w2',
      payload: { slice: 'B' },
      nowMs: BASE_TIME_MS + 101,
    });
    const d3 = runTaskStore.createDispatch({
      id: 'disp_w3_1',
      taskId: t3.id,
      agentId: 'agent_w3',
      executionSessionId: 'exec_w3',
      payload: { slice: 'C' },
      nowMs: BASE_TIME_MS + 102,
    });

    expect(d1.dispatch.attempt).toBe(1);
    expect(d1.dispatch.resultState).toBe('pending');
    expect(d1.dispatch.executionState).toBe('pending');
    expect(d1.dispatch.resourceState).toBe('held');
    expect(d1.outboxItem.kind).toBe('task_dispatch');
    expect(d1.outboxItem.requiresConservativeReconciliation).toBe(true);
    expect(outbox.getByOperationId(d1.dispatch.operationId)?.state).toBe('reserved');
    expect(runTaskStore.getTask(t1.id)?.status).toBe('in_progress');
    expect(runTaskStore.getTask(t2.id)?.status).toBe('in_progress');
    expect(runTaskStore.getTask(t3.id)?.status).toBe('in_progress');

    // Strict 3-state separation on d1: result_recorded != execution_ended != resources_released.
    runTaskStore.updateExecutionState(d1.dispatch.id, 'running', { nowMs: BASE_TIME_MS + 110 });
    const d1ResultOnly = runTaskStore.recordResult(d1.dispatch.id, 'succeeded', {
      summary: 'Module A completed',
      nowMs: BASE_TIME_MS + 120,
    });
    expect(d1ResultOnly.resultState).toBe('succeeded');
    expect(d1ResultOnly.executionState).toBe('running');
    expect(d1ResultOnly.resourceState).toBe('held');
    expect(runTaskStore.isDispatchFullySettled(d1ResultOnly)).toBe(false);

    // Single-attempt immutability: cannot overwrite resultState on the same dispatch.
    expectCodedError(
      () => runTaskStore.recordResult(d1.dispatch.id, 'failed', { error: 'late error' }),
      RunTaskStoreError,
      'INVALID_TRANSITION',
    );

    // Simulate execution uncertain + resource release_unconfirmed AFTER result succeeded.
    runTaskStore.updateExecutionState(d1.dispatch.id, 'uncertain', { error: 'Host disconnect after result', nowMs: BASE_TIME_MS + 130 });
    runTaskStore.updateResourceState(d1.dispatch.id, 'release_unconfirmed', { error: 'Worktree handle pending', nowMs: BASE_TIME_MS + 131 });

    const unsettled = runTaskStore.listSucceededWithUnsettledExecutionOrResources({ runId: run.id });
    expect(unsettled).toHaveLength(1);
    expect(unsettled[0].dispatch.id).toBe(d1.dispatch.id);
    expect(unsettled[0].resultRecorded).toBe(true);
    expect(unsettled[0].executionUncertain).toBe(true);
    expect(unsettled[0].resourceReleaseUnconfirmed).toBe(true);

    // Recovery confirmation settles d1 cleanly and removes it from unsettled recovery queries.
    runTaskStore.updateExecutionState(d1.dispatch.id, 'execution_ended', { nowMs: BASE_TIME_MS + 140 });
    const d1Settled = runTaskStore.updateResourceState(d1.dispatch.id, 'resources_released', { nowMs: BASE_TIME_MS + 141 });
    expect(runTaskStore.isDispatchFullySettled(d1Settled)).toBe(true);
    expect(runTaskStore.listSucceededWithUnsettledExecutionOrResources({ runId: run.id })).toEqual([]);

    // Settle d2 and d3 as well.
    for (const d of [d2.dispatch, d3.dispatch]) {
      runTaskStore.updateExecutionState(d.id, 'running', { nowMs: BASE_TIME_MS + 150 });
      runTaskStore.recordResult(d.id, 'succeeded', { summary: 'Done', nowMs: BASE_TIME_MS + 151 });
      runTaskStore.updateExecutionState(d.id, 'execution_ended', { nowMs: BASE_TIME_MS + 152 });
      runTaskStore.updateResourceState(d.id, 'resources_released', { nowMs: BASE_TIME_MS + 153 });
    }

    // Complete tasks 1, 2, 3 and emit worker_done wakes to coordinator; task_join unblocks ONLY when all 3 complete.
    const c1 = runTaskStore.completeTask(t1.id, { nowMs: BASE_TIME_MS + 200 });
    expect(c1.unblockedTaskIds).toEqual([]);
    expect(runTaskStore.getTask(tJoin.id)?.status).toBe('blocked');

    const wake1 = await mailbox.enqueueAndDispatch(
      {
        recipientAgentId: 'agent_coord',
        senderKind: 'worker',
        senderId: 'agent_w1',
        runId: run.id,
        taskId: t1.id,
        dispatchId: d1.dispatch.id,
        kind: 'worker_done',
        payload: { taskId: t1.id, summary: 'Module A completed' },
        nowMs: BASE_TIME_MS + 201,
      },
      { conversationId: 'conv_orch', nowMs: BASE_TIME_MS + 201 },
    );
    expect(wake1.outcome).toBe('delivered');
    expect(wake1.turnExecutionClaimed).toBe(true);
    expect(wake1.retainedPending).toBe(false);
    expect(wake1.message.status).toBe('delivered');
    expect(wake1.outboxItem.state).toBe('completed');

    const c2 = runTaskStore.completeTask(t2.id, { nowMs: BASE_TIME_MS + 210 });
    expect(c2.unblockedTaskIds).toEqual([]);

    const wake2 = await mailbox.enqueueAndDispatch(
      {
        recipientAgentId: 'agent_coord',
        senderKind: 'worker',
        senderId: 'agent_w2',
        runId: run.id,
        taskId: t2.id,
        dispatchId: d2.dispatch.id,
        kind: 'worker_done',
        payload: { taskId: t2.id, summary: 'Module B completed' },
        nowMs: BASE_TIME_MS + 211,
      },
      { conversationId: 'conv_orch', nowMs: BASE_TIME_MS + 211 },
    );
    expect(wake2.outcome).toBe('delivered');

    const c3 = runTaskStore.completeTask(t3.id, { nowMs: BASE_TIME_MS + 220 });
    expect(c3.unblockedTaskIds).toEqual([tJoin.id]);
    expect(runTaskStore.getTask(tJoin.id)?.status).toBe('ready');

    const wake3 = await mailbox.enqueueAndDispatch(
      {
        recipientAgentId: 'agent_coord',
        senderKind: 'worker',
        senderId: 'agent_w3',
        runId: run.id,
        taskId: t3.id,
        dispatchId: d3.dispatch.id,
        kind: 'worker_done',
        payload: { taskId: t3.id, unblockedTaskIds: c3.unblockedTaskIds },
        nowMs: BASE_TIME_MS + 221,
      },
      { conversationId: 'conv_orch', nowMs: BASE_TIME_MS + 221 },
    );
    expect(wake3.outcome).toBe('delivered');
    // Zero polling: stand-in adapter was invoked directly on every worker_done event, and bridge received all 3 notices.
    expect(wakeAdapter.requests.map((r) => r.message.taskId)).toEqual([t1.id, t2.id, t3.id]);
    expect(wakeBridge.notices).toHaveLength(3);

    // Pause, resume, and complete run.
    const paused = runTaskStore.transitionRun(run.id, 'paused', { nowMs: BASE_TIME_MS + 300 });
    expect(paused.status).toBe('paused');
    const resumed = runTaskStore.transitionRun(run.id, 'running', { nowMs: BASE_TIME_MS + 310 });
    expect(resumed.status).toBe('running');
    runTaskStore.transitionTask(tJoin.id, 'in_progress', { nowMs: BASE_TIME_MS + 320 });
    runTaskStore.completeTask(tJoin.id, { nowMs: BASE_TIME_MS + 330 });
    const completedRun = runTaskStore.transitionRun(run.id, 'completed', { nowMs: BASE_TIME_MS + 340 });
    expect(completedRun.status).toBe('completed');
    expect(completedRun.endedAt).toBeTruthy();
    expectCodedError(() => runTaskStore.transitionRun(run.id, 'running'), RunTaskStoreError, 'INVALID_TRANSITION');
  });

  it('supports all 5 WakeCapability modes, offline queueing, maxBatchBytes pull pagination, and reconnect checkUpdates drain', async () => {
    const { wakeNegotiator, wakeAdapter, wakeBridge, mailbox } = setupFixture();

    const modeAssignments: Array<readonly [string, WakeCapabilityMode, number]> = [
      ['agent_coord', 'native_managed', 16_384],
      ['agent_ext', 'external_auto', 16_384],
      ['agent_notify', 'notification_only', 16_384],
      ['agent_offline', 'disconnected', 140],
      ['agent_poll', 'polling_only', 4096],
    ];

    for (const [agentId, mode, maxBatchBytes] of modeAssignments) {
      const cap = wakeNegotiator.registerCapability(agentId, {
        mode,
        maxBatchBytes,
        metadata: { source: 'wp4-test' },
        nowMs: BASE_TIME_MS,
      });
      expect(cap.mode).toBe(mode);
      expect(cap.maxBatchBytes).toBe(maxBatchBytes);
    }
    expect(wakeNegotiator.listCapabilities()).toHaveLength(5);

    // 1. native_managed -> immediate push wake
    const rNative = await mailbox.enqueueAndDispatch({
      recipientAgentId: 'agent_coord',
      senderKind: 'system',
      senderId: 'orchestrator',
      kind: 'wake_notice',
      payload: { msg: 'native wake' },
      nowMs: BASE_TIME_MS + 10,
    });
    expect(rNative.outcome).toBe('delivered');
    expect(rNative.mode).toBe('native_managed');
    expect(rNative.turnExecutionClaimed).toBe(true);
    expect(rNative.message.status).toBe('delivered');

    // 2. external_auto -> immediate push wake
    const rExt = await mailbox.enqueueAndDispatch({
      recipientAgentId: 'agent_ext',
      senderKind: 'agent',
      senderId: 'agent_coord',
      kind: 'peer_note',
      payload: { msg: 'external wake' },
      nowMs: BASE_TIME_MS + 20,
    });
    expect(rExt.outcome).toBe('delivered');
    expect(rExt.mode).toBe('external_auto');
    expect(rExt.turnExecutionClaimed).toBe(true);
    expect(rExt.message.status).toBe('delivered');

    // 3. notification_only -> emits notification WITHOUT claiming turn execution; mail stays pending
    const rNotify = await mailbox.enqueueAndDispatch(
      {
        recipientAgentId: 'agent_notify',
        senderKind: 'agent',
        senderId: 'agent_coord',
        kind: 'approval_needed',
        payload: { msg: 'please review' },
        nowMs: BASE_TIME_MS + 30,
      },
      { conversationId: 'conv_orch', nowMs: BASE_TIME_MS + 30 },
    );
    expect(rNotify.outcome).toBe('notified');
    expect(rNotify.mode).toBe('notification_only');
    expect(rNotify.turnExecutionClaimed).toBe(false);
    expect(rNotify.retainedPending).toBe(true);
    expect(rNotify.message.status).toBe('pending');
    expect(rNotify.bridgeNotified).toBe(true);
    expect(wakeAdapter.notifications).toHaveLength(1);
    expect(wakeBridge.notices).toHaveLength(1);

    // 4. polling_only -> retains durable pending mail, zero push adapter calls
    const beforePullCalls = wakeAdapter.requests.length;
    const rPoll = await mailbox.enqueueAndDispatch({
      recipientAgentId: 'agent_poll',
      senderKind: 'agent',
      senderId: 'agent_coord',
      kind: 'question',
      payload: { question: 'Ready to merge?' },
      nowMs: BASE_TIME_MS + 40,
    });
    expect(rPoll.outcome).toBe('queued_for_pull');
    expect(rPoll.mode).toBe('polling_only');
    expect(rPoll.turnExecutionClaimed).toBe(false);
    expect(rPoll.retainedPending).toBe(true);
    expect(rPoll.message.status).toBe('pending');
    expect(wakeAdapter.requests.length).toBe(beforePullCalls);

    // 5. disconnected -> queues 3 durable messages offline with zero push adapter calls
    const m1 = await mailbox.enqueueAndDispatch({
      id: 'mail_off_1',
      recipientAgentId: 'agent_offline',
      senderKind: 'worker',
      senderId: 'agent_w1',
      kind: 'worker_done',
      payload: { seq: 1, text: 'First offline payload with padding AAAAAAAAAAAAAAAAAAAA' },
      nowMs: BASE_TIME_MS + 50,
    });
    const m2 = await mailbox.enqueueAndDispatch({
      id: 'mail_off_2',
      recipientAgentId: 'agent_offline',
      senderKind: 'worker',
      senderId: 'agent_w2',
      kind: 'worker_done',
      payload: { seq: 2, text: 'Second offline payload with padding BBBBBBBBBBBBBBBBBBB' },
      nowMs: BASE_TIME_MS + 51,
    });
    const m3 = await mailbox.enqueueAndDispatch({
      id: 'mail_off_3',
      recipientAgentId: 'agent_offline',
      senderKind: 'worker',
      senderId: 'agent_w3',
      kind: 'worker_failed',
      payload: { seq: 3, text: 'Third offline payload with padding CCCCCCCCCCCCCCCCCCCC' },
      nowMs: BASE_TIME_MS + 52,
    });
    expect(m1.outcome).toBe('queued_for_pull');
    expect(m2.outcome).toBe('queued_for_pull');
    expect(m3.outcome).toBe('queued_for_pull');
    expect(wakeAdapter.requests.length).toBe(beforePullCalls);

    // Agent reconnects and drains queued offline updates respecting maxBatchBytes (140 bytes -> splits batches).
    wakeNegotiator.setMode('agent_offline', 'native_managed', { nowMs: BASE_TIME_MS + 100 });
    const batch1 = mailbox.checkUpdates('agent_offline', { nowMs: BASE_TIME_MS + 101 });
    expect(batch1.totalMatching).toBe(3);
    expect(batch1.messages.length).toBeLessThan(3);
    expect(batch1.messages[0].id).toBe('mail_off_1');
    expect(batch1.hasMore).toBe(true);

    // Cross-agent acknowledge is forbidden.
    expectCodedError(
      () => mailbox.acknowledge('agent_poll', [batch1.messages[0].id]),
      MailboxError,
      'FORBIDDEN',
    );

    // Acknowledge batch 1, then drain remaining offline messages to empty.
    const ack1 = mailbox.acknowledge('agent_offline', batch1.messages.map((m) => m.id), { nowMs: BASE_TIME_MS + 105 });
    expect(ack1.acknowledgedIds).toEqual(batch1.messages.map((m) => m.id));
    // Re-acknowledging is idempotent.
    const ack1Repeat = mailbox.acknowledge('agent_offline', [batch1.messages[0].id], { nowMs: BASE_TIME_MS + 106 });
    expect(ack1Repeat.alreadyAcknowledgedIds).toEqual([batch1.messages[0].id]);

    const drainedIds = [...ack1.acknowledgedIds];
    for (let guard = 0; guard < 5; guard += 1) {
      const next = mailbox.checkUpdates('agent_offline', { nowMs: BASE_TIME_MS + 110 + guard });
      if (next.messages.length === 0) break;
      const ack = mailbox.acknowledge('agent_offline', next.messages.map((m) => m.id), { nowMs: BASE_TIME_MS + 120 + guard });
      drainedIds.push(...ack.acknowledgedIds);
    }
    expect(drainedIds).toEqual(['mail_off_1', 'mail_off_2', 'mail_off_3']);
    expect(mailbox.checkUpdates('agent_offline').messages).toEqual([]);
  });

  it('enforces Harbor Echo simulated review cycle: typed findings, human_owner governance boundary, advisory waiver non-reopen, and reopen_condition / new revisionRef re-evaluation', () => {
    const { runTaskStore, decisionLedger, reviewService, outbox } = setupFixture();

    const run = runTaskStore.createRun({
      id: 'run_he_review',
      projectId: 'proj_he',
      title: 'Harbor Echo simulated review cycle',
      initialStatus: 'running',
      nowMs: BASE_TIME_MS,
    });
    const task = runTaskStore.createTask({
      id: 'task_he_render',
      runId: run.id,
      projectId: 'proj_he',
      assignedAgentId: 'agent_w1',
      title: 'Implement shader pipeline pass',
      description: 'Deliver revision rev-he-1001',
      acceptanceCriteria: ['AC-1: Zero frame-drop blocking defects', 'AC-2: Clean log verbosity'],
      nowMs: BASE_TIME_MS + 10,
    });
    const followUpTask = runTaskStore.createTask({
      id: 'task_he_followup',
      runId: run.id,
      projectId: 'proj_he',
      title: 'Follow-up profiling overlay',
      description: 'Non-blocking profiling polish',
      nowMs: BASE_TIME_MS + 11,
    });
    runTaskStore.transitionTask(task.id, 'in_progress', { nowMs: BASE_TIME_MS + 20 });
    runTaskStore.transitionTask(task.id, 'in_review', { nowMs: BASE_TIME_MS + 30 });

    const review = reviewService.createReview({
      id: 'rev_he_1',
      projectId: 'proj_he',
      taskId: task.id,
      reviewerAgentId: 'agent_reviewer',
      targetRef: 'rev-he-1001',
      snapshotSha: SAMPLE_SHA,
      acceptanceCriteriaSnapshot: task.acceptanceCriteria,
      nowMs: BASE_TIME_MS + 40,
    });

    // File advisory, follow_up_task, and blocking_defect findings.
    const advisory = reviewService.fileFinding({
      id: 'find_he_adv',
      reviewId: review.id,
      severity: 'advisory',
      criterionRef: 'AC-2',
      summary: 'Debug log prints extra frame counter',
      evidence: 'Observed 2 extra stdout lines per frame',
      fileRange: { path: 'src/render/pass.ts', startLine: 42, endLine: 48 },
      nowMs: BASE_TIME_MS + 50,
    });
    const followUp = reviewService.fileFinding({
      id: 'find_he_follow',
      reviewId: review.id,
      severity: 'follow_up_task',
      criterionRef: 'AC-2',
      summary: 'Add optional GPU timing overlay',
      evidence: 'Nice-to-have diagnostic overlay',
      spawnedTaskId: followUpTask.id,
      nowMs: BASE_TIME_MS + 51,
    });
    expect(followUp.status).toBe('spawned_issue');
    // Before blocking_defect is filed, advisory + follow_up_task do NOT block approval.
    expect(reviewService.computeVerdict(review.id, { persist: false }).canApprove).toBe(true);

    const blocker = reviewService.fileFinding({
      id: 'find_he_block',
      reviewId: review.id,
      severity: 'blocking_defect',
      criterionRef: 'AC-1',
      summary: 'Unbounded texture allocation leaks GPU memory',
      evidence: 'VRAM grows +120MB per scene reload',
      nowMs: BASE_TIME_MS + 52,
    });

    const blockedVerdict = reviewService.computeVerdict(review.id, { nowMs: BASE_TIME_MS + 53 });
    expect(blockedVerdict.verdict).toBe('blocked');
    expect(blockedVerdict.canApprove).toBe(false);
    expect(blockedVerdict.openBlockingDefectIds).toEqual([blocker.id]);

    // Cannot approve review while blocking_defect is open.
    expectCodedError(
      () => reviewService.finalizeVerdict(review.id, 'approved'),
      DecisionLedgerError,
      'BLOCKING_DEFECT_OPEN',
    );

    // Governance boundary 1: Agent CANNOT forge human_owner authority.
    expectCodedError(
      () =>
        decisionLedger.recordDecision({
          projectId: 'proj_he',
          scope: 'task',
          targetIds: [task.id],
          revisionRef: 'rev-he-1001',
          decisionText: 'Forged owner approval',
          waivedFindingIds: [blocker.id],
          caller: { kind: 'agent', agentId: 'agent_w1' },
          authority: 'human_owner',
        }),
      DecisionLedgerError,
      'AUTHORITY_DENIED',
    );

    // Governance boundary 2: Delegated caller CANNOT forge human_owner authority.
    expectCodedError(
      () =>
        decisionLedger.recordDecision({
          projectId: 'proj_he',
          scope: 'task',
          targetIds: [task.id],
          revisionRef: 'rev-he-1001',
          decisionText: 'Delegated claiming owner',
          caller: { kind: 'delegated_authority', actorId: 'delegate_1' },
          authority: 'human_owner',
        }),
      DecisionLedgerError,
      'AUTHORITY_DENIED',
    );

    // Governance boundary 3: Registered agent ID CANNOT spoof human_owner caller.
    expectCodedError(
      () =>
        decisionLedger.recordDecision({
          projectId: 'proj_he',
          scope: 'task',
          targetIds: [task.id],
          revisionRef: 'rev-he-1001',
          decisionText: 'Agent spoofing human_owner caller',
          caller: { kind: 'human_owner', actorId: 'agent_w1' },
          authority: 'human_owner',
        }),
      DecisionLedgerError,
      'AUTHORITY_DENIED',
    );

    // Governance boundary 4: Agent/delegated caller CANNOT waive a blocking_defect under delegated_authority.
    expectCodedError(
      () =>
        reviewService.waiveFinding(blocker.id, {
          decisionText: 'Attempt to waive blocker without owner',
          caller: { kind: 'agent', agentId: 'agent_reviewer' },
          authority: 'delegated_authority',
        }),
      DecisionLedgerError,
      'AUTHORITY_DENIED',
    );

    // Revision binding: cannot waive advisory against the wrong revisionRef.
    expectCodedError(
      () =>
        reviewService.waiveFinding(advisory.id, {
          revisionRef: 'rev-he-WRONG',
          decisionText: 'Wrong revision waiver',
          caller: { kind: 'delegated_authority', actorId: 'lead_delegate' },
          authority: 'delegated_authority',
        }),
      DecisionLedgerError,
      'REVISION_MISMATCH',
    );

    // Waive advisory cleanly with explicit reopen_condition + conservative decision_publish outbox.
    const advWaiver = reviewService.waiveFinding(advisory.id, {
      decisionText: 'Accept extra debug frame counter for rev-he-1001',
      acceptedRisks: ['Slightly higher stdout volume in dev builds'],
      reopenConditions: ['frame_budget_exceeded > 16ms', 'log_rate > 1000 lines/s'],
      caller: { kind: 'human_owner', actorId: 'owner_primary' },
      authority: 'human_owner',
      nowMs: BASE_TIME_MS + 60,
    });
    expect(advWaiver.updatedFindingIds).toEqual([advisory.id]);
    expect(advWaiver.outboxItem.kind).toBe('decision_publish');
    expect(advWaiver.outboxItem.requiresConservativeReconciliation).toBe(true);
    expect(outbox.getByOperationId(advWaiver.outboxItem.operationId)?.state).toBe('reserved');

    // Governance boundary 5: Agent/delegated caller CANNOT supersede a human_owner decision.
    expectCodedError(
      () =>
        decisionLedger.recordDecision({
          projectId: 'proj_he',
          scope: 'task',
          targetIds: [task.id],
          revisionRef: 'rev-he-1001',
          decisionText: 'Agent trying to overturn owner waiver',
          supersedesId: advWaiver.decision.id,
          caller: { kind: 'agent', agentId: 'agent_reviewer' },
          authority: 'delegated_authority',
        }),
      DecisionLedgerError,
      'AUTHORITY_DENIED',
    );

    // Fix the blocking_defect (or owner could waive it) -> review becomes approved.
    reviewService.markFindingFixed(blocker.id, { nowMs: BASE_TIME_MS + 70 });
    const approvedEval = reviewService.computeVerdict(review.id, { nowMs: BASE_TIME_MS + 71 });
    expect(approvedEval.verdict).toBe('approved');
    expect(approvedEval.canApprove).toBe(true);
    expect(approvedEval.waivedAdvisoryIds).toEqual([advisory.id]);
    expect(approvedEval.followUpTaskFindingIds).toEqual([followUp.id]);

    // Complete task after approval.
    runTaskStore.completeTask(task.id, { nowMs: BASE_TIME_MS + 80 });
    expect(runTaskStore.getTask(task.id)?.status).toBe('completed');

    // Harbor Echo waiver anti-churn: waived advisory CANNOT reopen task at same revisionRef without a fired reopen_condition.
    const deniedSameRev = reviewService.evaluateReopenAttempt({
      projectId: 'proj_he',
      findingId: advisory.id,
      revisionRef: 'rev-he-1001',
      triggeredConditions: ['stylistic_preference'],
    });
    expect(deniedSameRev.allowed).toBe(false);
    expect(deniedSameRev.reason).toBe('waived_at_same_revision');
    expect(deniedSameRev.waivedDecisionId).toBe(advWaiver.decision.id);

    expectCodedError(
      () =>
        reviewService.reopenTaskFromFinding(runTaskStore, {
          projectId: 'proj_he',
          taskId: task.id,
          findingId: advisory.id,
          revisionRef: 'rev-he-1001',
        }),
      DecisionLedgerError,
      'WAIVER_BLOCKS_REOPEN',
    );
    expect(runTaskStore.getTask(task.id)?.status).toBe('completed');

    // Triggering an explicit reopen_condition at the SAME revisionRef cleanly reopens the task.
    const reopenedByCondition = reviewService.reopenTaskFromFinding(runTaskStore, {
      projectId: 'proj_he',
      taskId: task.id,
      findingId: advisory.id,
      revisionRef: 'rev-he-1001',
      triggeredConditions: ['frame_budget_exceeded > 16ms'],
      nowMs: BASE_TIME_MS + 90,
    });
    expect(reopenedByCondition.evaluation.allowed).toBe(true);
    expect(reopenedByCondition.evaluation.reason).toBe('reopen_condition_triggered');
    expect(reopenedByCondition.evaluation.matchedConditions).toEqual(['frame_budget_exceeded > 16ms']);
    expect(reopenedByCondition.task.status).toBe('in_progress');

    // Re-complete and verify a NEW revisionRef re-evaluates cleanly without needing the old reopen_condition.
    runTaskStore.completeTask(task.id, { nowMs: BASE_TIME_MS + 100 });
    const reopenedByNewRevision = reviewService.reopenTaskFromFinding(runTaskStore, {
      projectId: 'proj_he',
      taskId: task.id,
      findingId: advisory.id,
      revisionRef: 'rev-he-2002',
      nowMs: BASE_TIME_MS + 110,
    });
    expect(reopenedByNewRevision.evaluation.allowed).toBe(true);
    expect(reopenedByNewRevision.evaluation.reason).toBe('new_revision_ref');
    expect(reopenedByNewRevision.task.status).toBe('in_progress');
  });

  it('preserves conservative outbox semantics across crash, unreachable probe, retry proof, and mailbox adapter failure', async () => {
    const { dir, db, outbox, runTaskStore, wakeNegotiator, wakeAdapter, mailbox, decisionLedger } = setupFixture();

    const run = runTaskStore.createRun({
      id: 'run_crash',
      projectId: 'proj_crash',
      title: 'Conservative outbox recovery test',
      initialStatus: 'running',
      nowMs: BASE_TIME_MS,
    });
    const task = runTaskStore.createTask({
      id: 'task_crash_1',
      runId: run.id,
      title: 'Conservative dispatch task',
      description: 'Verify crash recovery',
      nowMs: BASE_TIME_MS + 10,
    });

    // 1. Enqueue task_dispatch & decision_publish, claim both, then simulate crash while submitting.
    const { dispatch, outboxItem: dispOutbox } = runTaskStore.createDispatch({
      id: 'disp_crash_1',
      taskId: task.id,
      agentId: 'agent_w1',
      executionSessionId: 'exec_w1',
      nowMs: BASE_TIME_MS + 20,
    });
    const { outboxItem: decOutbox } = decisionLedger.recordDecision({
      id: 'dec_crash_1',
      projectId: 'proj_crash',
      scope: 'project',
      targetIds: ['proj_crash'],
      revisionRef: 'rev-crash-1',
      decisionText: 'Adopt conservative publish',
      caller: { kind: 'human_owner', actorId: 'owner_primary' },
      authority: 'human_owner',
      nowMs: BASE_TIME_MS + 21,
    });

    const claimedDisp = outbox.claimNext({
      leaseOwner: 'crashed-worker',
      leaseMs: 5000,
      orderingScope: dispOutbox.orderingScope,
      nowMs: BASE_TIME_MS + 30,
    });
    const claimedDec = outbox.claimNext({
      leaseOwner: 'crashed-worker',
      leaseMs: 5000,
      orderingScope: decOutbox.orderingScope,
      nowMs: BASE_TIME_MS + 31,
    });
    expect(claimedDisp?.state).toBe('submitting');
    expect(claimedDec?.state).toBe('submitting');

    // Startup reconciliation after simulated crash:
    // - task_dispatch host unreachable -> conservatively escalated to 'uncertain' (NO blind retry)
    // - decision_publish host proves 'not_received' -> safely reverted to 'reserved'
    const reconcileReport = await outbox.reconcileOnStartup(
      async (opId) => {
        if (opId === dispatch.operationId) return 'unreachable';
        if (opId === decOutbox.operationId) return 'not_received';
        return 'unreachable';
      },
      { nowMs: BASE_TIME_MS + 10_000 },
    );

    expect(reconcileReport.remainedUncertain).toBe(1);
    expect(reconcileReport.revertedToReserved).toBe(1);
    expect(outbox.getByOperationId(dispatch.operationId)?.state).toBe('uncertain');
    expect(outbox.getByOperationId(decOutbox.operationId)?.state).toBe('reserved');

    // Uncertain task_dispatch refuses retry without hostStatus='not_received' proof.
    expectCodedError(
      () => outbox.scheduleRetry(dispatch.operationId, BASE_TIME_MS + 11_000, { expectedFencingEpoch: 0, nowMs: BASE_TIME_MS + 10_100 }),
      OutboxError,
      'INVALID_TRANSITION',
    );
    const retried = outbox.scheduleRetry(dispatch.operationId, BASE_TIME_MS + 11_000, {
      expectedFencingEpoch: 0,
      nowMs: BASE_TIME_MS + 10_100,
      retryProof: {
        hostStatus: 'not_received',
        verifiedBy: 'recovery-probe',
        verifiedAt: new Date(BASE_TIME_MS + 10_100).toISOString(),
      },
    });
    expect(retried.state).toBe('reserved');

    // 2. Mailbox stand-in adapter crash mid-dispatch: mail stays 'pending', outbox enters 'uncertain' with secret redacted.
    wakeNegotiator.registerCapability('agent_coord', {
      mode: 'native_managed',
      maxBatchBytes: 8192,
      nowMs: BASE_TIME_MS + 10_200,
    });
    wakeAdapter.setFailureMode('agent_coord', 'throw');

    const crashWake = await mailbox.enqueueAndDispatch({
      id: 'mail_crash_1',
      recipientAgentId: 'agent_coord',
      senderKind: 'worker',
      senderId: 'agent_w1',
      kind: 'worker_done',
      payload: { ok: true },
      nowMs: BASE_TIME_MS + 10_210,
    });
    expect(crashWake.outcome).toBe('failed');
    expect(crashWake.retainedPending).toBe(true);
    expect(crashWake.message.status).toBe('pending');
    expect(crashWake.outboxItem.state).toBe('uncertain');
    expect(crashWake.outboxItem.error).not.toContain('secret-leak-token-1234567890');
    expect(crashWake.outboxItem.error).toContain('[redacted');

    // 3. Durability across SQLite close & reopen.
    db.close();
    const reopened = LatticeDb.open(dir);
    openDbs.push(reopened);
    const reopenedOutbox = new TransactionalOutbox(reopened);
    const reopenedRuns = new RunTaskStore(reopened, reopenedOutbox);
    const reopenedWake = new WakeNegotiator(reopened);
    const reopenedMail = new AgentMailboxService(reopened, reopenedOutbox, reopenedWake);
    const reopenedLedger = new DecisionLedger(reopened, reopenedOutbox, {
      verifyHumanOwner: (caller) => caller.actorId === 'owner_primary',
    });

    expect(reopenedRuns.getDispatch(dispatch.id)?.operationId).toBe(dispatch.operationId);
    expect(reopenedWake.getCapability('agent_coord')?.mode).toBe('native_managed');
    expect(reopenedMail.getMessage('mail_crash_1')?.status).toBe('pending');
    expect(reopenedLedger.getDecision('dec_crash_1')?.authority).toBe('human_owner');
  });

  it('enforces 3-node DAG cycles, multi-attempt dispatch numbering, secret redaction, atomic outbox rollback, and human_owner blocking_defect waiver + superseding', async () => {
    const { runTaskStore, wakeNegotiator, mailbox, decisionLedger, reviewService, outbox } = setupFixture();

    const run = runTaskStore.createRun({
      id: 'run_edge',
      projectId: 'proj_edge',
      title: 'Edge case invariants',
      initialStatus: 'running',
      nowMs: BASE_TIME_MS,
    });
    const tA = runTaskStore.createTask({ id: 'task_a', runId: run.id, title: 'A', description: 'A', nowMs: BASE_TIME_MS + 1 });
    const tB = runTaskStore.createTask({ id: 'task_b', runId: run.id, title: 'B', description: 'B', dependsOnTaskIds: [tA.id], nowMs: BASE_TIME_MS + 2 });
    const tC = runTaskStore.createTask({ id: 'task_c', runId: run.id, title: 'C', description: 'C', dependsOnTaskIds: [tB.id], nowMs: BASE_TIME_MS + 3 });

    // 3-node transitive cycle A -> C -> B -> A must be rejected.
    expectCodedError(() => runTaskStore.setTaskDependencies(tA.id, [tC.id]), RunTaskStoreError, 'CYCLE_DETECTED');

    // Attempt 1 fails with secret in error -> secret redacted; retry creates attempt 2 with distinct dispatch + operationId.
    const a1 = runTaskStore.createDispatch({
      id: 'disp_retry_1',
      taskId: tA.id,
      agentId: 'agent_w1',
      executionSessionId: 'exec_w1',
      nowMs: BASE_TIME_MS + 10,
    });
    const failedA1 = runTaskStore.recordResult(a1.dispatch.id, 'failed', {
      error: 'Auth error Bearer super-secret-value-9876543210',
      nowMs: BASE_TIME_MS + 11,
    });
    expect(failedA1.error).not.toContain('super-secret-value-9876543210');
    expect(failedA1.error).toContain('[redacted');

    runTaskStore.transitionTask(tA.id, 'ready', { nowMs: BASE_TIME_MS + 12 });
    const a2 = runTaskStore.createDispatch({
      id: 'disp_retry_2',
      taskId: tA.id,
      agentId: 'agent_w1',
      executionSessionId: 'exec_w1',
      nowMs: BASE_TIME_MS + 13,
    });
    expect(a2.dispatch.attempt).toBe(2);
    expect(a2.dispatch.operationId).not.toBe(a1.dispatch.operationId);

    // Duplicate dispatch operationId throws RunTaskStoreError('CONFLICT') cleanly.
    expectCodedError(
      () =>
        runTaskStore.createDispatch({
          id: 'disp_dup_op',
          taskId: tA.id,
          agentId: 'agent_w1',
          executionSessionId: 'exec_w1',
          operationId: a1.dispatch.operationId,
          nowMs: BASE_TIME_MS + 14,
        }),
      RunTaskStoreError,
      'CONFLICT',
    );
    expect(runTaskStore.getDispatch('disp_dup_op')).toBeUndefined();

    // Atomic rollback on outbox operationId conflict: pre-existing outbox row rolls back dispatches INSERT cleanly.
    outbox.enqueue({
      operationId: 'op_preexisting_conflict',
      orderingScope: 'scope:other',
      kind: 'provider_submit',
      requiresConservativeReconciliation: true,
      payloadJson: '{"other":true}',
      nowMs: BASE_TIME_MS + 14,
    });
    expectCodedError(
      () =>
        runTaskStore.createDispatch({
          id: 'disp_conflict',
          taskId: tA.id,
          agentId: 'agent_w1',
          executionSessionId: 'exec_w1',
          operationId: 'op_preexisting_conflict',
          payload: { different: true },
          nowMs: BASE_TIME_MS + 15,
        }),
      OutboxError,
      'CONFLICT',
    );
    expect(runTaskStore.getDispatch('disp_conflict')).toBeUndefined();

    // Oversized single mailbox payload still makes forward progress on checkUpdates (never deadlocks queue).
    wakeNegotiator.registerCapability('agent_poll', { mode: 'polling_only', maxBatchBytes: 32, nowMs: BASE_TIME_MS + 20 });
    await mailbox.enqueueAndDispatch({
      id: 'mail_oversized',
      recipientAgentId: 'agent_poll',
      senderKind: 'system',
      senderId: 'orchestrator',
      kind: 'peer_note',
      payload: { big: 'X'.repeat(200) },
      nowMs: BASE_TIME_MS + 21,
    });
    const oversizedPull = mailbox.checkUpdates('agent_poll');
    expect(oversizedPull.messages).toHaveLength(1);
    expect(oversizedPull.messages[0].id).toBe('mail_oversized');
    expect(oversizedPull.hasMore).toBe(false);

    // Blocking defect cannot be downgraded to spawned_issue; CAN be waived explicitly by human_owner,
    // and superseding that waiver re-allows reopening at the same revisionRef.
    const review = reviewService.createReview({
      id: 'rev_edge_1',
      projectId: 'proj_edge',
      taskId: tA.id,
      reviewerAgentId: 'agent_reviewer',
      targetRef: 'rev-edge-1',
      acceptanceCriteriaSnapshot: ['Zero critical defects'],
      nowMs: BASE_TIME_MS + 30,
    });
    const blocker = reviewService.fileFinding({
      id: 'find_edge_block',
      reviewId: review.id,
      severity: 'blocking_defect',
      criterionRef: 'AC-1',
      summary: 'Edge case race',
      evidence: 'Observed under load',
      nowMs: BASE_TIME_MS + 31,
    });
    expectCodedError(
      () => reviewService.markFindingSpawnedTask(blocker.id),
      DecisionLedgerError,
      'INVALID_TRANSITION',
    );

    const ownerWaiver = reviewService.waiveFinding(blocker.id, {
      decisionText: 'Owner accepts risk with mitigation plan',
      acceptedRisks: ['Bounded retry handles race'],
      reopenConditions: ['crash_rate > 0.1%'],
      caller: { kind: 'human_owner', actorId: 'owner_primary' },
      authority: 'human_owner',
      nowMs: BASE_TIME_MS + 32,
    });
    expect(ownerWaiver.decision.authority).toBe('human_owner');
    expect(reviewService.getFinding(blocker.id)?.status).toBe('waived');
    expect(reviewService.getReview(review.id)?.verdict).toBe('approved');
    expect(outbox.getByOperationId(ownerWaiver.outboxItem.operationId)?.kind).toBe('decision_publish');

    // C-2: Superseding the waiver with a new owner decision that drops the waived finding restores the
    // finding to 'open', flips the review verdict back from 'approved' to 'blocked', and re-enables reopening.
    const revokeRes = decisionLedger.recordDecision({
      id: 'dec_edge_revoke',
      projectId: 'proj_edge',
      scope: 'task',
      targetIds: [tA.id],
      revisionRef: 'rev-edge-1',
      decisionText: 'Revoke prior waiver after incident review',
      supersedesId: ownerWaiver.decision.id,
      caller: { kind: 'human_owner', actorId: 'owner_primary' },
      authority: 'human_owner',
      nowMs: BASE_TIME_MS + 33,
    });
    expect(revokeRes.updatedFindingIds).toContain(blocker.id);
    expect(reviewService.getFinding(blocker.id)?.status).toBe('open');
    expect(reviewService.getReview(review.id)?.verdict).toBe('blocked');
    const afterRevoke = reviewService.evaluateReopenAttempt({
      projectId: 'proj_edge',
      findingId: blocker.id,
      revisionRef: 'rev-edge-1',
    });
    expect(afterRevoke.allowed).toBe(true);
    expect(afterRevoke.reason).toBe('open_blocking_defect');
  });

  it('C-1: fails closed when no human_owner verifier is configured and enforces ownerCredential/signature verification', () => {
    const { db, outbox } = setupFixture();

    // Missing verifier: even a caller passing kind='human_owner' with a non-agent ID MUST be refused.
    const unconfiguredLedger = new DecisionLedger(db, outbox, {} as unknown as ConstructorParameters<typeof DecisionLedger>[2]);
    const unconfiguredReviews = new ReviewService(db, unconfiguredLedger);
    const rev = unconfiguredReviews.createReview({
      id: 'rev_c1_noverify',
      projectId: 'proj_c1',
      reviewerAgentId: 'agent_reviewer',
      targetRef: 'rev-c1-1',
      nowMs: BASE_TIME_MS,
    });
    const defect = unconfiguredReviews.fileFinding({
      id: 'find_c1_blocker',
      reviewId: rev.id,
      severity: 'blocking_defect',
      criterionRef: 'AC-C1',
      summary: 'Critical issue requiring proven human owner',
      evidence: 'Test evidence',
      nowMs: BASE_TIME_MS + 1,
    });

    expectCodedError(
      () =>
        unconfiguredLedger.recordDecision({
          id: 'dec_c1_unverified',
          projectId: 'proj_c1',
          scope: 'project',
          targetIds: ['proj_c1'],
          revisionRef: 'rev-c1-1',
          decisionText: 'Unverified claim to be owner',
          caller: { kind: 'human_owner', actorId: 'claimed_human' },
          authority: 'human_owner',
          nowMs: BASE_TIME_MS + 2,
        }),
      DecisionLedgerError,
      'AUTHORITY_DENIED',
    );
    expectCodedError(
      () =>
        unconfiguredReviews.waiveFinding(defect.id, {
          decisionText: 'Unverified waiver attempt',
          caller: { kind: 'human_owner', actorId: 'claimed_human' },
          authority: 'human_owner',
          nowMs: BASE_TIME_MS + 3,
        }),
      DecisionLedgerError,
      'AUTHORITY_DENIED',
    );
    expect(unconfiguredReviews.getFinding(defect.id)?.status).toBe('open');
    expect(unconfiguredReviews.getReview(rev.id)?.verdict).toBe('blocked');

    // Configured verifier checking ownerCredential and signature admits only matching proofs.
    const strictLedger = new DecisionLedger(db, outbox, {
      verifyHumanOwner: (caller, signature) =>
        caller.actorId === 'owner_primary' && caller.ownerCredential === 'cred-ok' && signature === 'sig-ok',
    });
    const strictReviews = new ReviewService(db, strictLedger);

    expectCodedError(
      () =>
        strictReviews.waiveFinding(defect.id, {
          decisionText: 'Bad credential waiver',
          caller: { kind: 'human_owner', actorId: 'owner_primary', ownerCredential: 'cred-wrong' },
          authority: 'human_owner',
          signature: 'sig-ok',
          nowMs: BASE_TIME_MS + 4,
        }),
      DecisionLedgerError,
      'AUTHORITY_DENIED',
    );
    expectCodedError(
      () =>
        strictReviews.waiveFinding(defect.id, {
          decisionText: 'Bad signature waiver',
          caller: { kind: 'human_owner', actorId: 'owner_primary', ownerCredential: 'cred-ok' },
          authority: 'human_owner',
          signature: 'sig-wrong',
          nowMs: BASE_TIME_MS + 5,
        }),
      DecisionLedgerError,
      'AUTHORITY_DENIED',
    );
    const proven = strictReviews.waiveFinding(defect.id, {
      decisionText: 'Verified owner waiver',
      caller: { kind: 'human_owner', actorId: 'owner_primary', ownerCredential: 'cred-ok' },
      authority: 'human_owner',
      signature: 'sig-ok',
      nowMs: BASE_TIME_MS + 6,
    });
    expect(proven.decision.authority).toBe('human_owner');
    expect(strictReviews.getFinding(defect.id)?.status).toBe('waived');
    expect(strictReviews.getReview(rev.id)?.verdict).toBe('approved');
  });
});
