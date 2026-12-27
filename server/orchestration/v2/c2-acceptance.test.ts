import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type {
  ConversationWakeBridge,
  ConversationWakeNotice,
  NativeWorkspaceOverviewSnapshot,
  ReviewFindingRouteToIssueRequest,
  WakeDispatchAdapter,
  WakeDispatchRequest,
  WakeDispatchResult,
} from '../../../shared/native-architecture-contracts.js';
import type { WakeCapabilityMode } from '../../../shared/runtime-contract-v2.js';
import { readLatticeSchemaMarker } from '../../db/data-schema.js';
import { LatticeDb } from '../../db/lattice-db.js';
import { OutboxError } from '../../db/outbox.js';
import { DEFAULT_NATIVE_HOST_FLAGS, readNativeHostFlags } from '../../native-hosts/flags.js';
import {
  syncManagedAgentsToRegistry,
  toPersistentAgentId,
  type ManagedSessionLike,
  type ManagedWakeTarget,
} from './live-bridges.js';
import {
  createAppHumanOwnerVerifier,
  DecisionLedgerError,
  OrchestrationV2Facade,
  OrchestrationV2FacadeError,
  type DecisionCaller,
} from './index.js';

const tempDirs: string[] = [];
const openDbs: LatticeDb[] = [];

const BASE_TIME_MS = 1_764_800_000_000;
const BOOT_APPROVAL_TOKEN = 'test-per-boot-approval-token-harbor-echo-99';
const SAMPLE_SHA = 'c'.repeat(64);
const SAMPLE_SCOPE_HASH = 'd'.repeat(64);

/**
 * Clearly labelled STAND-IN `WakeDispatchAdapter` for Checkpoint C2 acceptance tests.
 * Proves event-driven wake negotiation and delivery without launching any live provider CLI.
 */
class StandInWakeDispatchAdapter implements WakeDispatchAdapter {
  readonly requests: WakeDispatchRequest[] = [];
  readonly notifications: WakeDispatchRequest[] = [];

  async dispatch(request: WakeDispatchRequest): Promise<WakeDispatchResult> {
    this.requests.push(request);
    if (request.capability.mode === 'notification_only') {
      this.notifications.push(request);
      return {
        outcome: 'notified',
        mode: 'notification_only',
        detail: 'Stand-in notification emitted without claiming turn execution',
      };
    }
    if (request.capability.mode === 'native_managed' || request.capability.mode === 'external_auto') {
      return {
        outcome: 'delivered',
        mode: request.capability.mode,
        detail: `Stand-in push wake delivered (${request.capability.mode})`,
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

interface C2Fixture {
  readonly dir: string;
  readonly db: LatticeDb;
  readonly wakeAdapter: StandInWakeDispatchAdapter;
  readonly wakeBridge: StandInConversationWakeBridge;
  readonly routedIssues: ReviewFindingRouteToIssueRequest[];
  readonly facade: OrchestrationV2Facade;
  readonly ownerCaller: Extract<DecisionCaller, { readonly kind: 'human_owner' }>;
}

function seedAgent(db: LatticeDb, id: string, handle: string, nowIso: string): void {
  db.rawDb
    .prepare(
      `INSERT INTO agents(
        id, handle, display_name, hue, persona, role_defaults_json, trust_tier,
        preferred_provider, status, config_version, created_at, updated_at
      ) VALUES (?, ?, ?, 215, 'Harbor Echo teammate', '{"role":"edit","policy":"workspace","network":"off"}',
        'standard', 'claude', 'active', 1, ?, ?)`,
    )
    .run(id, handle, handle, nowIso, nowIso);
}

function seedExecutionSession(db: LatticeDb, id: string, agentId: string, nowIso: string): void {
  db.rawDb
    .prepare(
      `INSERT INTO execution_sessions(
        id, agent_id, project_id, host_id, cwd, provider, mode, access,
        fencing_epoch, custody_state, state, agent_config_version, context_scope_hash,
        created_at, updated_at
      ) VALUES (?, ?, 'proj_he', 'host_local', 'C:/workspace/harbor-echo', 'claude', 'structured_turn', 'write',
        1, 'owned', 'running', 1, ?, ?, ?)`,
    )
    .run(id, agentId, SAMPLE_SCOPE_HASH, nowIso, nowIso);
}

function setupC2Fixture(options: { readonly includeBacklogCreator?: boolean; readonly approvalToken?: () => string | undefined } = {}): C2Fixture {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-c2-accept-'));
  tempDirs.push(dir);
  const db = LatticeDb.open(dir);
  openDbs.push(db);

  const nowIso = new Date(BASE_TIME_MS).toISOString();
  db.transaction((raw) => {
    raw
      .prepare(
        `INSERT INTO execution_hosts(id, name, transport, endpoint, status, capabilities_json, created_at, updated_at)
         VALUES ('host_local', 'Local Stand-In Host', 'local_pipe', '\\\\.\\pipe\\standin-c2', 'online',
           '{"protocolVersion":1,"platform":"win32","providers":["claude","codex"],"supportsWorktrees":true,"supportsJobCustody":true,"allowedRoots":["C:/workspace"]}',
           ?, ?)`,
      )
      .run(nowIso, nowIso);

    raw
      .prepare(
        `INSERT INTO conversations(id, project_id, kind, title, participant_agent_ids_json, open_floor, revision, stopped_through_seq, last_seq, created_at, updated_at)
         VALUES ('conv_he', 'proj_he', 'room', 'Harbor Echo Command Room', '[]', 1, 0, 0, 0, ?, ?)`,
      )
      .run(nowIso, nowIso);
  });

  for (const [id, handle] of [
    ['agent_coord', 'he-coordinator'],
    ['agent_shader', 'he-shader'],
    ['agent_audio', 'he-audio'],
    ['agent_physics', 'he-physics'],
    ['agent_composer', 'he-composer'],
    ['agent_reviewer', 'he-reviewer'],
    ['agent_ext', 'he-external-auto'],
    ['agent_notify', 'he-notify-only'],
    ['agent_offline', 'he-disconnected'],
    ['agent_poll', 'he-polling-only'],
  ] as const) {
    seedAgent(db, id, handle, nowIso);
  }

  for (const [execId, agentId] of [
    ['exec_shader', 'agent_shader'],
    ['exec_audio', 'agent_audio'],
    ['exec_physics', 'agent_physics'],
    ['exec_composer', 'agent_composer'],
    ['exec_coord', 'agent_coord'],
  ] as const) {
    seedExecutionSession(db, execId, agentId, nowIso);
  }

  const clock = () => new Date(BASE_TIME_MS);
  const wakeAdapter = new StandInWakeDispatchAdapter();
  const wakeBridge = new StandInConversationWakeBridge();
  const routedIssues: ReviewFindingRouteToIssueRequest[] = [];
  const tokenProvider = options.approvalToken ?? (() => BOOT_APPROVAL_TOKEN);
  const verifyHumanOwner = createAppHumanOwnerVerifier({
    expectedApprovalToken: tokenProvider,
    expectedOwnerId: 'owner_horizon',
  });

  const facade = new OrchestrationV2Facade({
    db,
    verifyHumanOwner,
    wakeAdapter,
    conversationWakeBridge: wakeBridge,
    now: clock,
    ...(options.includeBacklogCreator !== false
      ? {
          createBacklogIssue: async (request) => {
            routedIssues.push(request);
            return {
              routed: true,
              targetKind: 'backlog_issue',
              targetRef: `ISS-HE-${routedIssues.length + 100}`,
              standIn: true,
            };
          },
        }
      : {}),
  });

  return {
    dir,
    db,
    wakeAdapter,
    wakeBridge,
    routedIssues,
    facade,
    ownerCaller: {
      kind: 'human_owner',
      actorId: 'owner_horizon',
      ownerCredential: BOOT_APPROVAL_TOKEN,
    },
  };
}

function expectCodedError<T extends { code: string }>(
  fn: () => unknown,
  ctor: new (...args: any[]) => T,
  code: string,
): T {
  let caught: unknown;
  try {
    fn();
  } catch (error) {
    caught = error;
  }
  expect(caught).toBeInstanceOf(ctor);
  expect((caught as T).code).toBe(code);
  return caught as T;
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

describe('Checkpoint C2 — WP-4 Harbor Echo Orchestration Acceptance', () => {
  it('executes a 5-task parallel DAG (T1..T5) with dependency blocking/unblocking and event-driven coordinator worker_done wakes without polling', async () => {
    const { facade, wakeAdapter, wakeBridge } = setupC2Fixture();

    // Coordinator sleeps in native_managed mode; zero polling loops are ever invoked.
    facade.wakeNegotiator.registerCapability('agent_coord', {
      mode: 'native_managed',
      maxBatchBytes: 32_768,
      nowMs: BASE_TIME_MS,
    });

    const run = facade.runs.createRun({
      id: 'run_he_c2',
      projectId: 'proj_he',
      conversationId: 'conv_he',
      coordinatorAgentId: 'agent_coord',
      title: 'Harbor Echo vertical slice milestone',
      initialStatus: 'running',
      nowMs: BASE_TIME_MS,
    });

    // T1, T2, T3 run in parallel; T4 depends on [T1, T2]; T5 depends on [T3, T4].
    const t1 = facade.runs.createTask({
      id: 'task_he_t1',
      runId: run.id,
      assignedAgentId: 'agent_shader',
      title: 'T1: Volumetric shader pass',
      description: 'Implement volumetric lighting pass',
      acceptanceCriteria: ['AC-T1: Zero shader compile errors'],
      nowMs: BASE_TIME_MS + 1,
    });
    const t2 = facade.runs.createTask({
      id: 'task_he_t2',
      runId: run.id,
      assignedAgentId: 'agent_audio',
      title: 'T2: Spatial audio DSP graph',
      description: 'Implement reverb and occlusion mix',
      acceptanceCriteria: ['AC-T2: Zero clipping at peak load'],
      nowMs: BASE_TIME_MS + 2,
    });
    const t3 = facade.runs.createTask({
      id: 'task_he_t3',
      runId: run.id,
      assignedAgentId: 'agent_physics',
      title: 'T3: Deterministic physics step',
      description: 'Implement fixed-timestep rigidbody solver',
      acceptanceCriteria: ['AC-T3: Replay checksum stable'],
      nowMs: BASE_TIME_MS + 3,
    });
    const t4 = facade.runs.createTask({
      id: 'task_he_t4',
      runId: run.id,
      assignedAgentId: 'agent_composer',
      title: 'T4: Scene composer integration',
      description: 'Bind volumetric shader + spatial audio in scene',
      dependsOnTaskIds: [t1.id, t2.id],
      acceptanceCriteria: ['AC-T4: Scene renders with synced audio'],
      nowMs: BASE_TIME_MS + 4,
    });
    const t5 = facade.runs.createTask({
      id: 'task_he_t5',
      runId: run.id,
      assignedAgentId: 'agent_coord',
      title: 'T5: Harbor Echo milestone verification',
      description: 'Integrate physics + composed scene for review',
      dependsOnTaskIds: [t3.id, t4.id],
      acceptanceCriteria: ['AC-T5: All subsystems pass vertical slice'],
      nowMs: BASE_TIME_MS + 5,
    });

    expect(facade.runs.listReadyTasks(run.id).map((t) => t.id)).toEqual(['task_he_t1', 'task_he_t2', 'task_he_t3']);
    expect(facade.runs.getTask(t4.id)?.status).toBe('blocked');
    expect(facade.runs.getTask(t5.id)?.status).toBe('blocked');

    // Dispatch T1, T2, T3 concurrently.
    const d1 = facade.runs.createDispatch({ id: 'disp_he_t1', taskId: t1.id, agentId: 'agent_shader', executionSessionId: 'exec_shader', nowMs: BASE_TIME_MS + 10 });
    const d2 = facade.runs.createDispatch({ id: 'disp_he_t2', taskId: t2.id, agentId: 'agent_audio', executionSessionId: 'exec_audio', nowMs: BASE_TIME_MS + 11 });
    const d3 = facade.runs.createDispatch({ id: 'disp_he_t3', taskId: t3.id, agentId: 'agent_physics', executionSessionId: 'exec_physics', nowMs: BASE_TIME_MS + 12 });

    for (const d of [d1.dispatch, d2.dispatch, d3.dispatch]) {
      facade.runs.updateExecutionState(d.id, 'running', { nowMs: BASE_TIME_MS + 20 });
      facade.runs.recordResult(d.id, 'succeeded', { summary: `Completed ${d.taskId}`, nowMs: BASE_TIME_MS + 21 });
      facade.runs.updateExecutionState(d.id, 'execution_ended', { nowMs: BASE_TIME_MS + 22 });
      facade.runs.updateResourceState(d.id, 'resources_released', { nowMs: BASE_TIME_MS + 23 });
    }

    // Complete T1 -> T4 still blocked (needs T2); coordinator wakes immediately via event-driven push.
    const c1 = facade.runs.completeTask(t1.id, { nowMs: BASE_TIME_MS + 30 });
    expect(c1.unblockedTaskIds).toEqual([]);
    expect(facade.runs.getTask(t4.id)?.status).toBe('blocked');
    const w1 = await facade.mailbox.enqueueAndDispatch(
      { recipientAgentId: 'agent_coord', senderKind: 'worker', senderId: 'agent_shader', runId: run.id, taskId: t1.id, dispatchId: d1.dispatch.id, kind: 'worker_done', payload: { taskId: t1.id }, nowMs: BASE_TIME_MS + 31 },
      { conversationId: 'conv_he', nowMs: BASE_TIME_MS + 31 },
    );
    expect(w1.outcome).toBe('delivered');
    expect(w1.turnExecutionClaimed).toBe(true);

    // Complete T2 -> T4 atomically unblocks; T5 remains blocked (needs T3 + T4).
    const c2 = facade.runs.completeTask(t2.id, { nowMs: BASE_TIME_MS + 40 });
    expect(c2.unblockedTaskIds).toEqual([t4.id]);
    expect(facade.runs.getTask(t4.id)?.status).toBe('ready');
    expect(facade.runs.getTask(t5.id)?.status).toBe('blocked');
    const w2 = await facade.mailbox.enqueueAndDispatch(
      { recipientAgentId: 'agent_coord', senderKind: 'worker', senderId: 'agent_audio', runId: run.id, taskId: t2.id, dispatchId: d2.dispatch.id, kind: 'worker_done', payload: { taskId: t2.id, unblockedTaskIds: c2.unblockedTaskIds }, nowMs: BASE_TIME_MS + 41 },
      { conversationId: 'conv_he', nowMs: BASE_TIME_MS + 41 },
    );
    expect(w2.outcome).toBe('delivered');

    // Complete T3 -> T5 still blocked until T4 completes.
    const c3 = facade.runs.completeTask(t3.id, { nowMs: BASE_TIME_MS + 50 });
    expect(c3.unblockedTaskIds).toEqual([]);
    expect(facade.runs.getTask(t5.id)?.status).toBe('blocked');
    const w3 = await facade.mailbox.enqueueAndDispatch(
      { recipientAgentId: 'agent_coord', senderKind: 'worker', senderId: 'agent_physics', runId: run.id, taskId: t3.id, dispatchId: d3.dispatch.id, kind: 'worker_done', payload: { taskId: t3.id }, nowMs: BASE_TIME_MS + 51 },
      { conversationId: 'conv_he', nowMs: BASE_TIME_MS + 51 },
    );
    expect(w3.outcome).toBe('delivered');

    // Dispatch & complete T4 -> T5 atomically unblocks.
    const d4 = facade.runs.createDispatch({ id: 'disp_he_t4', taskId: t4.id, agentId: 'agent_composer', executionSessionId: 'exec_composer', nowMs: BASE_TIME_MS + 60 });
    facade.runs.updateExecutionState(d4.dispatch.id, 'running', { nowMs: BASE_TIME_MS + 61 });
    facade.runs.recordResult(d4.dispatch.id, 'succeeded', { summary: 'Scene composed', nowMs: BASE_TIME_MS + 62 });
    facade.runs.updateExecutionState(d4.dispatch.id, 'execution_ended', { nowMs: BASE_TIME_MS + 63 });
    facade.runs.updateResourceState(d4.dispatch.id, 'resources_released', { nowMs: BASE_TIME_MS + 64 });
    const c4 = facade.runs.completeTask(t4.id, { nowMs: BASE_TIME_MS + 65 });
    expect(c4.unblockedTaskIds).toEqual([t5.id]);
    expect(facade.runs.getTask(t5.id)?.status).toBe('ready');

    const w4 = await facade.mailbox.enqueueAndDispatch(
      { recipientAgentId: 'agent_coord', senderKind: 'worker', senderId: 'agent_composer', runId: run.id, taskId: t4.id, dispatchId: d4.dispatch.id, kind: 'worker_done', payload: { taskId: t4.id, unblockedTaskIds: c4.unblockedTaskIds }, nowMs: BASE_TIME_MS + 66 },
      { conversationId: 'conv_he', nowMs: BASE_TIME_MS + 66 },
    );
    expect(w4.outcome).toBe('delivered');

    // Dispatch & complete T5 and complete the run.
    const d5 = facade.runs.createDispatch({ id: 'disp_he_t5', taskId: t5.id, agentId: 'agent_coord', executionSessionId: 'exec_coord', nowMs: BASE_TIME_MS + 70 });
    facade.runs.updateExecutionState(d5.dispatch.id, 'running', { nowMs: BASE_TIME_MS + 71 });
    facade.runs.recordResult(d5.dispatch.id, 'succeeded', { summary: 'Harbor Echo verified', nowMs: BASE_TIME_MS + 72 });
    facade.runs.updateExecutionState(d5.dispatch.id, 'execution_ended', { nowMs: BASE_TIME_MS + 73 });
    facade.runs.updateResourceState(d5.dispatch.id, 'resources_released', { nowMs: BASE_TIME_MS + 74 });
    facade.runs.completeTask(t5.id, { nowMs: BASE_TIME_MS + 75 });
    const completedRun = facade.runs.transitionRun(run.id, 'completed', { nowMs: BASE_TIME_MS + 76 });
    expect(completedRun.status).toBe('completed');

    // Verify all 4 worker_done wakes reached coordinator directly with zero polling.
    expect(wakeAdapter.requests.map((r) => r.message.taskId)).toEqual([t1.id, t2.id, t3.id, t4.id]);
    expect(wakeBridge.notices).toHaveLength(4);
    expect(facade.mailbox.countPendingMessages()).toBe(0);
  });

  it('negotiates all 5 wake modes including notification_only checkUpdates+acknowledge, disconnected offline queue drain on reconnect, and polling_only', async () => {
    const { facade, wakeAdapter, wakeBridge } = setupC2Fixture();

    const assignments: Array<readonly [string, WakeCapabilityMode, number]> = [
      ['agent_coord', 'native_managed', 16_384],
      ['agent_ext', 'external_auto', 16_384],
      ['agent_notify', 'notification_only', 8192],
      ['agent_offline', 'disconnected', 130],
      ['agent_poll', 'polling_only', 4096],
    ];
    for (const [agentId, mode, maxBatchBytes] of assignments) {
      const cap = facade.wakeNegotiator.registerCapability(agentId, { mode, maxBatchBytes, nowMs: BASE_TIME_MS });
      expect(cap.mode).toBe(mode);
    }

    // 1. native_managed -> push wake delivered immediately
    const nativeRes = await facade.mailbox.enqueueAndDispatch({
      recipientAgentId: 'agent_coord',
      senderKind: 'system',
      senderId: 'coordinator-scheduler',
      kind: 'wake_notice',
      payload: { event: 'slice_ready' },
      nowMs: BASE_TIME_MS + 10,
    });
    expect(nativeRes.outcome).toBe('delivered');
    expect(nativeRes.turnExecutionClaimed).toBe(true);
    expect(nativeRes.message.status).toBe('delivered');

    // 2. external_auto -> push wake delivered immediately
    const extRes = await facade.mailbox.enqueueAndDispatch({
      recipientAgentId: 'agent_ext',
      senderKind: 'agent',
      senderId: 'agent_coord',
      kind: 'peer_note',
      payload: { note: 'sync shader headers' },
      nowMs: BASE_TIME_MS + 20,
    });
    expect(extRes.outcome).toBe('delivered');
    expect(extRes.turnExecutionClaimed).toBe(true);
    expect(extRes.message.status).toBe('delivered');

    // 3. notification_only -> emits notification without claiming turn execution; drains via checkUpdates + acknowledge
    const notifyRes = await facade.mailbox.enqueueAndDispatch(
      {
        id: 'mail_c2_notify',
        recipientAgentId: 'agent_notify',
        senderKind: 'agent',
        senderId: 'agent_coord',
        kind: 'approval_needed',
        payload: { prompt: 'Check audio mix balance' },
        nowMs: BASE_TIME_MS + 30,
      },
      { conversationId: 'conv_he', nowMs: BASE_TIME_MS + 30 },
    );
    expect(notifyRes.outcome).toBe('notified');
    expect(notifyRes.turnExecutionClaimed).toBe(false);
    expect(notifyRes.retainedPending).toBe(true);
    expect(notifyRes.message.status).toBe('pending');
    expect(wakeAdapter.notifications).toHaveLength(1);
    expect(wakeBridge.notices).toHaveLength(1);

    const notifyPull = facade.mailbox.checkUpdates('agent_notify', { nowMs: BASE_TIME_MS + 35 });
    expect(notifyPull.messages.map((m) => m.id)).toEqual(['mail_c2_notify']);
    const notifyAck = facade.mailbox.acknowledge('agent_notify', ['mail_c2_notify'], { nowMs: BASE_TIME_MS + 36 });
    expect(notifyAck.acknowledgedIds).toEqual(['mail_c2_notify']);
    expect(facade.mailbox.checkUpdates('agent_notify').messages).toEqual([]);

    // 4. polling_only -> zero push adapter invocations; retained pending until checkUpdates + acknowledge
    const pushCountBeforePullModes = wakeAdapter.requests.length;
    const pollRes = await facade.mailbox.enqueueAndDispatch({
      id: 'mail_c2_poll',
      recipientAgentId: 'agent_poll',
      senderKind: 'agent',
      senderId: 'agent_coord',
      kind: 'question',
      payload: { question: 'Ready for physics signoff?' },
      nowMs: BASE_TIME_MS + 40,
    });
    expect(pollRes.outcome).toBe('queued_for_pull');
    expect(pollRes.retainedPending).toBe(true);
    expect(wakeAdapter.requests.length).toBe(pushCountBeforePullModes);

    const pollPull = facade.mailbox.checkUpdates('agent_poll', { nowMs: BASE_TIME_MS + 45 });
    expect(pollPull.messages.map((m) => m.id)).toEqual(['mail_c2_poll']);
    facade.mailbox.acknowledge('agent_poll', ['mail_c2_poll'], { nowMs: BASE_TIME_MS + 46 });
    expect(facade.mailbox.checkUpdates('agent_poll').messages).toEqual([]);

    // 5. disconnected -> queues 3 durable messages offline with zero push adapter calls, drains on reconnect
    for (const [idx, id] of [[1, 'mail_c2_off_1'], [2, 'mail_c2_off_2'], [3, 'mail_c2_off_3']] as const) {
      const queued = await facade.mailbox.enqueueAndDispatch({
        id,
        recipientAgentId: 'agent_offline',
        senderKind: 'worker',
        senderId: 'agent_shader',
        kind: 'worker_done',
        payload: { seq: idx, detail: `Offline update #${idx} ${'X'.repeat(45)}` },
        nowMs: BASE_TIME_MS + 50 + idx,
      });
      expect(queued.outcome).toBe('queued_for_pull');
      expect(queued.message.status).toBe('pending');
    }
    expect(wakeAdapter.requests.length).toBe(pushCountBeforePullModes);

    // Reconnect and drain bounded batches respecting maxBatchBytes (130 bytes)
    facade.wakeNegotiator.setMode('agent_offline', 'native_managed', { nowMs: BASE_TIME_MS + 80 });
    const drained: string[] = [];
    let batchCount = 0;
    for (let guard = 0; guard < 6; guard += 1) {
      const batch = facade.mailbox.checkUpdates('agent_offline', { nowMs: BASE_TIME_MS + 81 + guard });
      if (batch.messages.length === 0) break;
      batchCount += 1;
      const ack = facade.mailbox.acknowledge('agent_offline', batch.messages.map((m) => m.id), { nowMs: BASE_TIME_MS + 90 + guard });
      drained.push(...ack.acknowledgedIds);
    }
    expect(batchCount).toBeGreaterThan(1);
    expect(drained).toEqual(['mail_c2_off_1', 'mail_c2_off_2', 'mail_c2_off_3']);
    expect(facade.mailbox.countPendingMessages()).toBe(0);
  });

  it('enforces createAppHumanOwnerVerifier fail-closed timing-safe verification and never leaks expected approval token', () => {
    let activeToken: string | undefined = BOOT_APPROVAL_TOKEN;
    const verifier = createAppHumanOwnerVerifier({
      expectedApprovalToken: () => activeToken,
      expectedOwnerId: 'owner_horizon',
    });

    // Rejects missing credential, wrong credential, different-length credential, and mismatched ownerId.
    expect(verifier({ kind: 'human_owner', actorId: 'owner_horizon' })).toBe(false);
    expect(verifier({ kind: 'human_owner', actorId: 'owner_horizon', ownerCredential: '' })).toBe(false);
    expect(verifier({ kind: 'human_owner', actorId: 'owner_horizon', ownerCredential: '   ' })).toBe(false);
    expect(verifier({ kind: 'human_owner', actorId: 'owner_horizon', ownerCredential: 'wrong-token' })).toBe(false);
    expect(verifier({ kind: 'human_owner', actorId: 'owner_horizon', ownerCredential: `${BOOT_APPROVAL_TOKEN.slice(0, -1)}0` })).toBe(false);
    expect(verifier({ kind: 'human_owner', actorId: 'other_human', ownerCredential: BOOT_APPROVAL_TOKEN })).toBe(false);

    // Rejects agent_* claims case-insensitively even if ownerId is not pinned.
    const unpinnedVerifier = createAppHumanOwnerVerifier({ expectedApprovalToken: () => activeToken });
    expect(unpinnedVerifier({ kind: 'human_owner', actorId: 'agent_w1', ownerCredential: BOOT_APPROVAL_TOKEN })).toBe(false);
    expect(unpinnedVerifier({ kind: 'human_owner', actorId: 'Agent_Coord', ownerCredential: BOOT_APPROVAL_TOKEN })).toBe(false);
    expect(unpinnedVerifier({ kind: 'human_owner', actorId: 'AGENT_ADMIN', ownerCredential: BOOT_APPROVAL_TOKEN })).toBe(false);

    // Rejects non-human_owner runtime caller objects.
    expect(
      unpinnedVerifier({ kind: 'delegated_authority', actorId: 'owner_horizon', ownerCredential: BOOT_APPROVAL_TOKEN } as unknown as Extract<DecisionCaller, { readonly kind: 'human_owner' }>),
    ).toBe(false);
    expect(
      unpinnedVerifier({ kind: 'human_owner', actorId: 'owner_horizon', ownerCredential: BOOT_APPROVAL_TOKEN, authority: 'delegated_authority' } as unknown as Extract<DecisionCaller, { readonly kind: 'human_owner' }>),
    ).toBe(false);

    // Fails closed when server approval token is undefined, empty, whitespace, or getter throws.
    activeToken = undefined;
    expect(verifier({ kind: 'human_owner', actorId: 'owner_horizon', ownerCredential: BOOT_APPROVAL_TOKEN })).toBe(false);
    activeToken = '';
    expect(verifier({ kind: 'human_owner', actorId: 'owner_horizon', ownerCredential: BOOT_APPROVAL_TOKEN })).toBe(false);
    activeToken = '   ';
    expect(verifier({ kind: 'human_owner', actorId: 'owner_horizon', ownerCredential: BOOT_APPROVAL_TOKEN })).toBe(false);

    const throwingVerifier = createAppHumanOwnerVerifier({
      expectedApprovalToken: () => {
        throw new Error('token store unavailable');
      },
    });
    expect(throwingVerifier({ kind: 'human_owner', actorId: 'owner_horizon', ownerCredential: BOOT_APPROVAL_TOKEN })).toBe(false);

    // Accepts exact per-boot approval token.
    activeToken = BOOT_APPROVAL_TOKEN;
    expect(verifier({ kind: 'human_owner', actorId: 'owner_horizon', ownerCredential: BOOT_APPROVAL_TOKEN })).toBe(true);
    expect(unpinnedVerifier({ kind: 'human_owner', actorId: 'any_human_owner', ownerCredential: BOOT_APPROVAL_TOKEN })).toBe(true);

    // End-to-end through DecisionLedger: bad credential throws AUTHORITY_DENIED without leaking expected token.
    const { facade } = setupC2Fixture();
    const err = expectCodedError(
      () =>
        facade.decisions.recordDecision({
          projectId: 'proj_he',
          scope: 'project',
          targetIds: ['proj_he'],
          revisionRef: 'rev-he-auth',
          decisionText: 'Attempt with wrong token',
          caller: { kind: 'human_owner', actorId: 'owner_horizon', ownerCredential: 'bad-cred' },
          authority: 'human_owner',
          nowMs: BASE_TIME_MS + 10,
        }),
      DecisionLedgerError,
      'AUTHORITY_DENIED',
    );
    expect(err.message).not.toContain(BOOT_APPROVAL_TOKEN);
  });

  it('classifies F1/F2/F3 findings, routes F3 via createReviewFindingRoutingAdapter (mailbox, backlog callback, UNAVAILABLE fail-closed), enforces verified waiver anti-churn, and restores open+blocked on supersede', async () => {
    const { facade, routedIssues, ownerCaller } = setupC2Fixture({ includeBacklogCreator: true });

    const run = facade.runs.createRun({
      id: 'run_he_review_c2',
      projectId: 'proj_he',
      title: 'Harbor Echo C2 review cycle',
      initialStatus: 'running',
      nowMs: BASE_TIME_MS,
    });
    const task = facade.runs.createTask({
      id: 'task_he_rev_target',
      runId: run.id,
      projectId: 'proj_he',
      assignedAgentId: 'agent_shader',
      title: 'Deliver Harbor Echo volumetric shader v1',
      description: 'Revision rev-he-c2-001',
      acceptanceCriteria: ['AC-1: No VRAM leak', 'AC-2: Frame budget <= 16.6ms', 'AC-3: Follow-up tooling'],
      nowMs: BASE_TIME_MS + 1,
    });
    facade.runs.transitionTask(task.id, 'in_progress', { nowMs: BASE_TIME_MS + 2 });
    facade.runs.transitionTask(task.id, 'in_review', { nowMs: BASE_TIME_MS + 3 });

    const review = facade.reviews.createReview({
      id: 'rev_he_c2_1',
      projectId: 'proj_he',
      taskId: task.id,
      reviewerAgentId: 'agent_reviewer',
      targetRef: 'rev-he-c2-001',
      snapshotSha: SAMPLE_SHA,
      acceptanceCriteriaSnapshot: task.acceptanceCriteria,
      nowMs: BASE_TIME_MS + 10,
    });

    // F1 (blocking_defect), F2 (advisory), F3 (follow_up_task)
    const f1 = facade.reviews.fileFinding({
      id: 'find_he_f1',
      reviewId: review.id,
      severity: 'blocking_defect',
      criterionRef: 'AC-1',
      summary: 'Render target leak on camera reset',
      evidence: 'Heap snapshot grows +64MB per reset',
      fileRange: { path: 'src/render/volumetric.ts', startLine: 88, endLine: 112 },
      nowMs: BASE_TIME_MS + 11,
    });
    const f2 = facade.reviews.fileFinding({
      id: 'find_he_f2',
      reviewId: review.id,
      severity: 'advisory',
      criterionRef: 'AC-2',
      summary: 'Extra debug pass runs when HUD disabled',
      evidence: 'Adds 0.4ms per frame on reference scene',
      nowMs: BASE_TIME_MS + 12,
    });
    const f3 = facade.reviews.fileFinding({
      id: 'find_he_f3',
      reviewId: review.id,
      severity: 'follow_up_task',
      criterionRef: 'AC-3',
      summary: 'Add shader hot-reload telemetry counter',
      evidence: 'Useful follow-up diagnostic for Harbor Echo authors',
      nowMs: BASE_TIME_MS + 13,
    });

    expect(facade.reviews.getReview(review.id)?.verdict).toBe('blocked');
    expectCodedError(() => facade.reviews.finalizeVerdict(review.id, 'approved'), DecisionLedgerError, 'BLOCKING_DEFECT_OPEN');

    // Route F3 via live OrchestrationV2Facade ReviewFindingRoutingAdapter:
    // 1) routeToAgent -> durable mailbox message + atomic conservative outbox row
    const routingAdapter = facade.createReviewFindingRoutingAdapter();
    const mailboxRoute = await routingAdapter.routeToAgent({
      projectId: 'proj_he',
      revisionRef: 'rev-he-c2-001',
      recipientAgentId: 'agent_shader',
      severity: f3.severity,
      finding: f3,
    });
    expect(mailboxRoute.routed).toBe(true);
    expect(mailboxRoute.targetKind).toBe('agent_mailbox');
    const persistedMail = facade.mailbox.getMessage(mailboxRoute.targetRef);
    expect(persistedMail).toBeDefined();
    expect(persistedMail?.kind).toBe('question');
    expect(persistedMail?.status).toBe('pending');
    expect(persistedMail?.taskId).toBe(task.id);
    expect(persistedMail?.runId).toBe(run.id);
    const mailOutbox = facade.outbox.getByOperationId(persistedMail!.operationId!);
    expect(mailOutbox?.kind).toBe('mailbox_wake');
    expect(mailOutbox?.state).toBe('reserved');
    expect(mailOutbox?.requiresConservativeReconciliation).toBe(true);

    // Also route advisory F2 -> peer_note mailbox message.
    const advisoryRoute = await routingAdapter.routeToAgent({
      projectId: 'proj_he',
      revisionRef: 'rev-he-c2-001',
      recipientAgentId: 'agent_shader',
      severity: f2.severity,
      finding: f2,
    });
    expect(facade.mailbox.getMessage(advisoryRoute.targetRef)?.kind).toBe('peer_note');

    // 2) routeToIssue -> invokes injected createBacklogIssue callback
    const issueRoute = await routingAdapter.routeToIssue({
      projectId: 'proj_he',
      revisionRef: 'rev-he-c2-001',
      title: f3.summary,
      severity: f3.severity,
      finding: f3,
    });
    expect(issueRoute).toEqual({
      routed: true,
      targetKind: 'backlog_issue',
      targetRef: 'ISS-HE-101',
      standIn: true,
    });
    expect(routedIssues).toHaveLength(1);
    expect(routedIssues[0].finding.id).toBe(f3.id);

    // 3) routeToIssue without createBacklogIssue callback fails closed with coded UNAVAILABLE error
    const noBacklogFixture = setupC2Fixture({ includeBacklogCreator: false });
    const unconfiguredAdapter = noBacklogFixture.facade.createReviewFindingRoutingAdapter();
    let unavailableErr: unknown;
    try {
      await unconfiguredAdapter.routeToIssue({
        projectId: 'proj_he',
        revisionRef: 'rev-he-c2-001',
        title: f3.summary,
        severity: f3.severity,
        finding: f3,
      });
    } catch (error) {
      unavailableErr = error;
    }
    expect(unavailableErr).toBeInstanceOf(OrchestrationV2FacadeError);
    expect((unavailableErr as OrchestrationV2FacadeError).code).toBe('UNAVAILABLE');

    // Waive F2 (advisory) via verified human_owner decision with explicit reopenConditions.
    const f2Waiver = facade.reviews.waiveFinding(f2.id, {
      decisionText: 'Accept 0.4ms debug pass overhead for rev-he-c2-001',
      acceptedRisks: ['Minor idle GPU frame overhead'],
      reopenConditions: ['p99_frame_time_ms > 16.6'],
      caller: ownerCaller,
      authority: 'human_owner',
      nowMs: BASE_TIME_MS + 20,
    });
    expect(f2Waiver.updatedFindingIds).toEqual([f2.id]);
    expect(facade.reviews.getFinding(f2.id)?.status).toBe('waived');

    // Waive F1 (blocking_defect) via verified human_owner so review becomes approved, then test supersede restoration!
    const f1Waiver = facade.reviews.waiveFinding(f1.id, {
      decisionText: 'Temporarily waive F1 pending hotfix capture',
      acceptedRisks: ['Bounded reset leak in sandbox test'],
      reopenConditions: ['vram_delta_mb > 32'],
      caller: ownerCaller,
      authority: 'human_owner',
      nowMs: BASE_TIME_MS + 25,
    });
    expect(facade.reviews.getFinding(f1.id)?.status).toBe('waived');
    expect(facade.reviews.getReview(review.id)?.verdict).toBe('approved');

    // Supersede F1 waiver without re-waiving F1 -> atomically restores finding='open' + review='blocked'.
    const f1Revoke = facade.decisions.recordDecision({
      id: 'dec_he_revoke_f1',
      projectId: 'proj_he',
      scope: 'task',
      targetIds: [task.id],
      revisionRef: 'rev-he-c2-001',
      decisionText: 'Revoke F1 temporary waiver; require fix before ship',
      supersedesId: f1Waiver.decision.id,
      caller: ownerCaller,
      authority: 'human_owner',
      nowMs: BASE_TIME_MS + 30,
    });
    expect(f1Revoke.updatedFindingIds).toContain(f1.id);
    expect(facade.reviews.getFinding(f1.id)?.status).toBe('open');
    expect(facade.reviews.getReview(review.id)?.verdict).toBe('blocked');

    // Fix F1 -> review approved -> task completes.
    facade.reviews.markFindingFixed(f1.id, { nowMs: BASE_TIME_MS + 35 });
    expect(facade.reviews.getReview(review.id)?.verdict).toBe('approved');
    facade.runs.completeTask(task.id, { nowMs: BASE_TIME_MS + 40 });
    expect(facade.runs.getTask(task.id)?.status).toBe('completed');

    // Anti-churn: F2 cannot reopen task at same revisionRef without a matching reopenCondition.
    expectCodedError(
      () =>
        facade.reviews.reopenTaskFromFinding(facade.runs, {
          projectId: 'proj_he',
          taskId: task.id,
          findingId: f2.id,
          revisionRef: 'rev-he-c2-001',
          triggeredConditions: ['unrelated_style_nit'],
          nowMs: BASE_TIME_MS + 45,
        }),
      DecisionLedgerError,
      'WAIVER_BLOCKS_REOPEN',
    );
    expect(facade.runs.getTask(task.id)?.status).toBe('completed');

    // Firing the exact reopenCondition cleanly reopens the task at the same revisionRef.
    const reopened = facade.reviews.reopenTaskFromFinding(facade.runs, {
      projectId: 'proj_he',
      taskId: task.id,
      findingId: f2.id,
      revisionRef: 'rev-he-c2-001',
      triggeredConditions: ['p99_frame_time_ms > 16.6'],
      nowMs: BASE_TIME_MS + 50,
    });
    expect(reopened.evaluation.allowed).toBe(true);
    expect(reopened.evaluation.reason).toBe('reopen_condition_triggered');
    expect(reopened.task.status).toBe('in_progress');
  });

  it('verifies all 5 conservative outbox crash boundaries with zero duplicate or blind retries', async () => {
    const { db, facade, ownerCaller } = setupC2Fixture();

    const run = facade.runs.createRun({
      id: 'run_c2_crash',
      projectId: 'proj_he',
      title: 'Conservative outbox 5-boundary verification',
      initialStatus: 'running',
      nowMs: BASE_TIME_MS,
    });
    const tActive = facade.runs.createTask({ id: 'task_c2_b_active', runId: run.id, title: 'Active task', description: 'Active', nowMs: BASE_TIME_MS + 1 });
    const tStopped = facade.runs.createTask({ id: 'task_c2_b_stopped', runId: run.id, title: 'Stopped task', description: 'Stopped', nowMs: BASE_TIME_MS + 2 });
    const tSubmitting = facade.runs.createTask({ id: 'task_c2_b_sub', runId: run.id, title: 'Submitting task', description: 'Submitting', nowMs: BASE_TIME_MS + 3 });
    const tAccepted = facade.runs.createTask({ id: 'task_c2_b_acc', runId: run.id, title: 'Accepted task', description: 'Accepted', nowMs: BASE_TIME_MS + 4 });
    const tCompleted = facade.runs.createTask({ id: 'task_c2_b_done', runId: run.id, title: 'Completed task', description: 'Completed', nowMs: BASE_TIME_MS + 5 });

    // Crash Boundary 1: Crash before 'reserved' commit rolls back domain row + outbox row atomically.
    expect(() => {
      db.transaction((raw) => {
        facade.outbox.enqueueInTx(raw, {
          operationId: 'op_c2_boundary_1',
          orderingScope: 'task:task_c2_b_active',
          fencingEpoch: 0,
          kind: 'task_dispatch',
          requiresConservativeReconciliation: true,
          payloadJson: '{"boundary":1}',
          nowMs: BASE_TIME_MS + 10,
        });
        throw new Error('Simulated crash before SQLite COMMIT');
      });
    }).toThrow('Simulated crash before SQLite COMMIT');
    expect(facade.outbox.getByOperationId('op_c2_boundary_1')).toBeUndefined();

    // Crash Boundary 5 setup: Row already 'acknowledged' when host completed.
    // First simulate a mid-commit failure while only this item is in-flight to prove atomicity (row stays 'acknowledged').
    const completedDisp = facade.runs.createDispatch({
      id: 'disp_c2_b5_done',
      taskId: tCompleted.id,
      agentId: 'agent_coord',
      executionSessionId: 'exec_coord',
      operationId: 'op_c2_b5_done',
      nowMs: BASE_TIME_MS + 15,
    });
    facade.outbox.claimNext({ leaseOwner: 'crashed-proc', leaseMs: 5000, orderingScope: completedDisp.outboxItem.orderingScope, nowMs: BASE_TIME_MS + 16 });
    facade.outbox.markAcknowledged(completedDisp.dispatch.operationId, { leaseOwner: 'crashed-proc', expectedFencingEpoch: 0, nowMs: BASE_TIME_MS + 17 });

    await expect(
      facade.outbox.reconcileOnStartup(
        async () => ({ status: 'completed', resultPayload: { dispatchId: completedDisp.dispatch.id, summary: 'recovered result' } }),
        {
          nowMs: BASE_TIME_MS + 10_000,
          onCommitCompletedResult: () => {
            throw new Error('Simulated crash during result commit');
          },
        },
      ),
    ).rejects.toThrow('Simulated crash during result commit');
    expect(facade.outbox.getByOperationId(completedDisp.dispatch.operationId)?.state).toBe('acknowledged');

    // Crash Boundary 2: Committed 'reserved' rows -> stopped scope cancelled, active scope stays reserved (zero duplicate send).
    const activeDisp = facade.runs.createDispatch({
      id: 'disp_c2_b2_active',
      taskId: tActive.id,
      agentId: 'agent_shader',
      executionSessionId: 'exec_shader',
      operationId: 'op_c2_b2_active',
      nowMs: BASE_TIME_MS + 20,
    });
    const stoppedDisp = facade.runs.createDispatch({
      id: 'disp_c2_b2_stopped',
      taskId: tStopped.id,
      agentId: 'agent_audio',
      executionSessionId: 'exec_audio',
      operationId: 'op_c2_b2_stopped',
      nowMs: BASE_TIME_MS + 21,
    });

    // Crash Boundary 3: Crash during 'submitting' -> unreachable conservative item escalates to 'uncertain';
    // host-proven 'not_received' item reverts cleanly to 'reserved'.
    const submittingDisp = facade.runs.createDispatch({
      id: 'disp_c2_b3_sub',
      taskId: tSubmitting.id,
      agentId: 'agent_physics',
      executionSessionId: 'exec_physics',
      operationId: 'op_c2_b3_sub',
      nowMs: BASE_TIME_MS + 30,
    });
    const decisionNotReceived = facade.decisions.recordDecision({
      id: 'dec_c2_b3_not_recv',
      projectId: 'proj_he',
      scope: 'project',
      targetIds: ['proj_he'],
      revisionRef: 'rev-he-c2-crash',
      decisionText: 'Publish conservative decision',
      caller: ownerCaller,
      authority: 'human_owner',
      operationId: 'op_c2_b3_not_recv',
      nowMs: BASE_TIME_MS + 31,
    });
    expect(facade.outbox.claimNext({ leaseOwner: 'crashed-proc', leaseMs: 5000, orderingScope: submittingDisp.outboxItem.orderingScope, nowMs: BASE_TIME_MS + 32 })?.state).toBe('submitting');
    expect(facade.outbox.claimNext({ leaseOwner: 'crashed-proc', leaseMs: 5000, orderingScope: decisionNotReceived.outboxItem.orderingScope, nowMs: BASE_TIME_MS + 33 })?.state).toBe('submitting');

    // Crash Boundary 4: Crash after host acceptance ('submitted') with missed stream replayEvents.
    const acceptedDisp = facade.runs.createDispatch({
      id: 'disp_c2_b4_acc',
      taskId: tAccepted.id,
      agentId: 'agent_composer',
      executionSessionId: 'exec_composer',
      operationId: 'op_c2_b4_acc',
      nowMs: BASE_TIME_MS + 40,
    });
    facade.outbox.claimNext({ leaseOwner: 'crashed-proc', leaseMs: 5000, orderingScope: acceptedDisp.outboxItem.orderingScope, nowMs: BASE_TIME_MS + 41 });
    facade.outbox.markSubmitted(acceptedDisp.dispatch.operationId, { leaseOwner: 'crashed-proc', expectedFencingEpoch: 0, nowMs: BASE_TIME_MS + 42 });

    // Now run full startup reconciliation across Boundaries 2, 3, 4, and 5 (leases expired at BASE_TIME_MS + 25_000).
    const replayed: Array<{ readonly opId: string; readonly count: number }> = [];
    const committed: string[] = [];
    const report = await facade.outbox.reconcileOnStartup(
      async (opId) => {
        if (opId === submittingDisp.dispatch.operationId) return 'unreachable';
        if (opId === decisionNotReceived.outboxItem.operationId) return 'not_received';
        if (opId === acceptedDisp.dispatch.operationId) {
          return { status: 'running', replayEvents: [{ seq: 1, type: 'progress' }, { seq: 2, type: 'stdout' }] };
        }
        if (opId === completedDisp.dispatch.operationId) {
          return { status: 'completed', resultPayload: { dispatchId: completedDisp.dispatch.id, summary: 'Recovered completion' } };
        }
        return 'unreachable';
      },
      {
        nowMs: BASE_TIME_MS + 25_000,
        isScopeStopped: (scope) => scope === stoppedDisp.outboxItem.orderingScope,
        onReplayEvents: (_raw, item, events) => {
          replayed.push({ opId: item.operationId, count: events.length });
        },
        onCommitCompletedResult: (raw, item, payload) => {
          const parsed = payload as { dispatchId: string; summary: string };
          raw
            .prepare("UPDATE dispatches SET result_state = 'succeeded', execution_state = 'execution_ended', resource_state = 'resources_released', summary = ? WHERE id = ?")
            .run(parsed.summary, parsed.dispatchId);
          committed.push(item.operationId);
        },
      },
    );

    // Boundary 2 checks:
    expect(report.cancelledStopped).toBe(1);
    expect(facade.outbox.getByOperationId(stoppedDisp.dispatch.operationId)?.state).toBe('cancelled');
    expect(facade.outbox.getByOperationId(activeDisp.dispatch.operationId)?.state).toBe('reserved');

    // Boundary 3 checks (conservative escalation + zero blind retry):
    expect(report.remainedUncertain).toBe(1);
    expect(report.revertedToReserved).toBe(1);
    expect(facade.outbox.getByOperationId(submittingDisp.dispatch.operationId)?.state).toBe('uncertain');
    expect(facade.outbox.getByOperationId(decisionNotReceived.outboxItem.operationId)?.state).toBe('reserved');
    expectCodedError(
      () => facade.outbox.scheduleRetry(submittingDisp.dispatch.operationId, BASE_TIME_MS + 26_000, { expectedFencingEpoch: 0, nowMs: BASE_TIME_MS + 25_100 }),
      OutboxError,
      'INVALID_TRANSITION',
    );

    // Boundary 4 checks (replayed events + adopted acknowledged + never reverts to reserved):
    expect(report.adoptedAcknowledged).toBe(1);
    expect(replayed).toEqual([{ opId: acceptedDisp.dispatch.operationId, count: 2 }]);
    expect(facade.outbox.getByOperationId(acceptedDisp.dispatch.operationId)?.state).toBe('acknowledged');
    const secondReconcile = await facade.outbox.reconcileOnStartup(
      async (opId) => (opId === acceptedDisp.dispatch.operationId ? 'not_received' : 'unreachable'),
      { nowMs: BASE_TIME_MS + 30_000 },
    );
    expect(secondReconcile.revertedToReserved).toBe(0);
    expect(facade.outbox.getByOperationId(acceptedDisp.dispatch.operationId)?.state).toBe('uncertain');

    // Boundary 5 checks (atomic result commit + completed):
    expect(report.adoptedCompleted).toBe(1);
    expect(committed).toEqual([completedDisp.dispatch.operationId]);
    expect(facade.outbox.getByOperationId(completedDisp.dispatch.operationId)?.state).toBe('completed');
    const settledDisp = facade.runs.getDispatch(completedDisp.dispatch.id);
    expect(settledDisp?.resultState).toBe('succeeded');
    expect(settledDisp?.executionState).toBe('execution_ended');
    expect(settledDisp?.resourceState).toBe('resources_released');
  });

  it('produces strictly sanitized bounded getOverviewSnapshot() and status() matching shared contracts and flips ignoredByOlder === false on SQLite-only writes', () => {
    const { dir, facade, ownerCaller } = setupC2Fixture();

    // Seed 28 runs (> 25 bound) and 28 decisions (> 25 bound) including secret-like tokens to prove redaction.
    for (let i = 1; i <= 28; i += 1) {
      facade.runs.createRun({
        id: `run_ov_${i}`,
        projectId: 'proj_he',
        title: i === 28 ? 'Latest run with Bearer secret-run-token-9999999999' : `Harbor Echo Run #${i}`,
        initialStatus: i === 28 ? 'running' : 'completed',
        nowMs: BASE_TIME_MS + i * 10,
      });

      facade.decisions.recordDecision({
        id: `dec_ov_${i}`,
        projectId: 'proj_he',
        scope: 'project',
        targetIds: ['proj_he'],
        revisionRef: `rev-ov-${i}`,
        decisionText: i === 28 ? 'Decision with Bearer secret-dec-token-8888888888' : `Decision record #${i}`,
        caller: ownerCaller,
        authority: 'human_owner',
        signature: `raw-signature-value-${i}`,
        nowMs: BASE_TIME_MS + 1000 + i * 10,
      });
    }

    // Add 1 active task, 1 blocked task, 1 uncertain dispatch, 1 pending mailbox message, 1 open blocking finding.
    const activeTask = facade.runs.createTask({
      id: 'task_ov_active',
      runId: 'run_ov_28',
      assignedAgentId: 'agent_shader',
      title: 'Active shader task',
      description: 'Active work',
      nowMs: BASE_TIME_MS + 2000,
    });
    facade.runs.createTask({
      id: 'task_ov_blocked',
      runId: 'run_ov_28',
      assignedAgentId: 'agent_composer',
      title: 'Blocked composer task',
      description: 'Waiting on active shader task',
      dependsOnTaskIds: [activeTask.id],
      nowMs: BASE_TIME_MS + 2001,
    });
    const uncertainDisp = facade.runs.createDispatch({
      id: 'disp_ov_uncertain',
      taskId: activeTask.id,
      agentId: 'agent_shader',
      executionSessionId: 'exec_shader',
      nowMs: BASE_TIME_MS + 2002,
    });
    facade.runs.updateExecutionState(uncertainDisp.dispatch.id, 'uncertain', { nowMs: BASE_TIME_MS + 2003 });

    facade.mailbox.send({
      id: 'mail_ov_pending',
      recipientAgentId: 'agent_coord',
      senderKind: 'worker',
      senderId: 'agent_shader',
      kind: 'peer_note',
      payload: { secretBodyMarker: 'RAW_MAILBOX_BODY_MUST_NOT_APPEAR_IN_SNAPSHOT' },
      nowMs: BASE_TIME_MS + 2004,
    });

    const rev = facade.reviews.createReview({
      id: 'rev_ov_1',
      projectId: 'proj_he',
      taskId: activeTask.id,
      reviewerAgentId: 'agent_reviewer',
      targetRef: 'rev-ov-28',
      nowMs: BASE_TIME_MS + 2005,
    });
    facade.reviews.fileFinding({
      id: 'find_ov_blocker',
      reviewId: rev.id,
      severity: 'blocking_defect',
      criterionRef: 'AC-OV',
      summary: 'Open blocking defect for overview count',
      evidence: 'Observed in snapshot test',
      nowMs: BASE_TIME_MS + 2006,
    });

    const overview: NativeWorkspaceOverviewSnapshot['orchestration'] = facade.getOverviewSnapshot();
    expect(overview.enabled).toBe(true);
    expect(overview.runs).toBe(28);
    expect(overview.activeTasks).toBe(1);
    expect(overview.blockedTasks).toBe(1);
    expect(overview.pendingMail).toBe(1);
    expect(overview.uncertainDispatches).toBe(1);
    expect(overview.decisions).toBe(28);
    expect(overview.openBlockingFindings).toBe(1);
    expect(overview.items).toHaveLength(25);
    expect(overview.recentDecisions).toHaveLength(25);
    expect(overview.items[0].id).toBe('run_ov_28');
    expect(overview.recentDecisions[0].id).toBe('dec_ov_28');

    // Strict sanitization verification: zero secrets, zero credentials, zero signatures, zero raw mailbox payload bodies.
    const serialized = JSON.stringify(overview);
    expect(serialized).not.toContain('secret-run-token-9999999999');
    expect(serialized).not.toContain('secret-dec-token-8888888888');
    expect(serialized).not.toContain(BOOT_APPROVAL_TOKEN);
    expect(serialized).not.toContain('raw-signature-value-');
    expect(serialized).not.toContain('RAW_MAILBOX_BODY_MUST_NOT_APPEAR_IN_SNAPSHOT');
    expect(overview.items[0].title).toContain('[redacted');
    expect(overview.recentDecisions[0].decisionText).toContain('[redacted');

    // Verify status() exact contract shape.
    expect(facade.status()).toEqual({
      enabled: true,
      active: true,
      routing: 'sqlite-shadow-orchestration',
      runCount: 28,
      activeTaskCount: 1,
      pendingMailCount: 1,
      uncertainDispatchCount: 1,
      decisionCount: 28,
    });

    // A2 downgrade marker: real SQLite-only orchestration writes flip ignoredByOlder to false before commit.
    const marker = readLatticeSchemaMarker(dir);
    expect(marker).toBeDefined();
    expect(marker?.ignoredByOlder).toBe(false);
    expect(marker?.sqliteOnlyFeatures).toContain('orchestration_v2');
  });

  it('A2 downgrade marker: flips ignoredByOlder to false durably BEFORE the first SQLite-only write commits', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-c2-a2-'));
    tempDirs.push(dir);
    const db = LatticeDb.open(dir);
    openDbs.push(db);

    // Before any SQLite-only write, schema.json remains rollback-safe (ignoredByOlder: true).
    expect(readLatticeSchemaMarker(dir)?.ignoredByOlder).toBe(true);

    // Observe schema.json from a SQLite BEFORE INSERT trigger firing inside the transaction before COMMIT.
    let markerIgnoredDuringInsert: boolean | undefined;
    db.rawDb.function('check_marker_before_commit', () => {
      markerIgnoredDuringInsert = readLatticeSchemaMarker(dir)?.ignoredByOlder;
      return 1;
    });
    db.rawDb.exec(
      `CREATE TRIGGER trg_check_marker_before_commit
       BEFORE INSERT ON runs
       BEGIN
         SELECT check_marker_before_commit();
       END;`,
    );

    const facade = new OrchestrationV2Facade({ db, verifyHumanOwner: () => true });
    const run = facade.runs.createRun({ title: 'A2 downgrade marker proof' });
    expect(run.id).toMatch(/^run_/);
    // Marker was already durably flipped on disk BEFORE the INSERT / COMMIT completed.
    expect(markerIgnoredDuringInsert).toBe(false);
    const after = readLatticeSchemaMarker(dir);
    expect(after?.ignoredByOlder).toBe(false);
    expect(after?.sqliteOnlyFeatures).toContain('orchestration_v2');
  });

  it('R11a lifecycle acceptance: provisions new scoped workers by default, allows explicit opt-in attachment without mutating prior identity, enforces mandatory RunGrant on start/dispatch/wake, and keeps orchestrationV2 OFF by default in v1', async () => {
    expect(DEFAULT_NATIVE_HOST_FLAGS.orchestrationV2).toBe(false);
    expect(readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v1' }).orchestrationV2).toBe(false);
    expect(readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2' }).orchestrationV2).toBe(true);
    expect(readNativeHostFlags({ LATTICE_INSTALL_CHANNEL: 'v2' }).voiceSwarm).toBe(false);

    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-c2-r11a-'));
    tempDirs.push(dir);
    const db = LatticeDb.open(dir);
    openDbs.push(db);

    const existingSessions: Array<ManagedSessionLike & { execution: string }> = [
      {
        id: 'sess-he-existing-1',
        title: 'Harbor Echo Veteran',
        provider: 'claude',
        projectId: 'proj_he',
        cwd: 'C:/workspace/harbor-echo/veteran',
        configVersion: 5,
        execution: 'idle',
      },
    ];
    let scopedSeq = 0;
    const sentCalls: Array<{ readonly sessionId: string; readonly text: string }> = [];
    const managedTarget: ManagedWakeTarget = {
      list: () => existingSessions,
      send: async (sessionId, input) => {
        sentCalls.push({ sessionId, text: input.text });
        return { id: `act_c2_${sentCalls.length}`, delivery: 'acknowledged' };
      },
      interrupt: async () => ({ ok: true }),
    };

    const facade = new OrchestrationV2Facade({
      db,
      verifyHumanOwner: createAppHumanOwnerVerifier({ expectedApprovalToken: () => BOOT_APPROVAL_TOKEN }),
      getManaged: () => managedTarget,
      provisionScopedWorker: (req) => {
        scopedSeq += 1;
        const session: ManagedSessionLike & { execution: string } = {
          id: `sess-he-scoped-${scopedSeq}`,
          title: `Scoped ${req.label ?? scopedSeq}`,
          provider: req.provider ?? 'codex',
          projectId: 'proj_he',
          cwd: req.worktreePath ?? `C:/worktrees/harbor-echo/${req.runId}/w${scopedSeq}`,
          execution: 'idle',
        };
        existingSessions.push(session);
        return { session, worktreePath: session.cwd!, branch: `swarm/${req.runId}/w${scopedSeq}` };
      },
      now: () => new Date(BASE_TIME_MS),
    });
    facade.dispatcher.setScopeResolvers({
      getProjects: () => [{ id: 'proj_he', name: 'harbor-echo' }],
    });

    syncManagedAgentsToRegistry({
      db,
      wakeNegotiator: facade.wakeNegotiator,
      sessions: existingSessions,
      now: () => new Date(BASE_TIME_MS),
    });

    const existingId = toPersistentAgentId('sess-he-existing-1');
    const priorRow = db.rawDb
      .prepare('SELECT id, handle, display_name, preferred_provider, config_version FROM agents WHERE id = ?')
      .get(existingId);

    const run = facade.runs.createRun({
      id: 'run_he_r11a',
      projectId: 'proj_he',
      coordinatorAgentId: existingId,
      title: 'Harbor Echo R11a Lifecycle Proof',
      initialStatus: 'pending',
      nowMs: BASE_TIME_MS,
    });

    // Mandatory RunGrant enforced on startRun (Orion Q2).
    expectCodedError(() => facade.startRun(run.id, { nowMs: BASE_TIME_MS + 1 }), OrchestrationV2FacadeError, 'AUTHORITY_DENIED');

    // Authorize scoped grant without attachAgentIds -> defaults to new scoped workers.
    facade.authorizeRunGrant(run.id, {
      authorizedBy: 'owner_horizon',
      maxAgents: 3,
      maxDispatches: 4,
      allowedTools: ['dispatch_task'],
      allowedRepos: ['repo:harbor-echo'],
      expiresAt: new Date(BASE_TIME_MS + 600_000).toISOString(),
    });
    expect(facade.startRun(run.id, { nowMs: BASE_TIME_MS + 2 }).status).toBe('running');

    // Default dispatch provisions a fresh scoped worker on an independent worktree.
    const tScoped = facade.runs.createTask({
      runId: run.id,
      title: 'Scoped terrain shader',
      description: 'Runs in isolated worktree',
      nowMs: BASE_TIME_MS + 3,
    });
    const dScoped = await facade.dispatchTask({
      runId: run.id,
      taskId: tScoped.id,
      toolName: 'dispatch_task',
      repoKey: 'repo:harbor-echo',
      trustedRepoAliases: ['repo:harbor-echo'],
      nowMs: BASE_TIME_MS + 4,
    });
    expect(dScoped.lifecycleKind).toBe('scoped_worker');
    expect(dScoped.managedSessionId).toBe('sess-he-scoped-1');
    expect(path.resolve(dScoped.worktreePath).toLowerCase()).toBe(
      path.resolve(`C:/worktrees/harbor-echo/${run.id}/w1`).toLowerCase(),
    );

    // Implicit reuse of existing agent fails closed with AUTHORITY_DENIED.
    const tExisting = facade.runs.createTask({
      runId: run.id,
      title: 'Existing veteran task',
      description: 'Requires explicit attachment',
      assignedAgentId: existingId,
      nowMs: BASE_TIME_MS + 5,
    });
    await expect(
      facade.dispatchTask({
        runId: run.id,
        taskId: tExisting.id,
        agentId: existingId,
        toolName: 'dispatch_task',
        repoKey: 'repo:harbor-echo',
        nowMs: BASE_TIME_MS + 6,
      }),
    ).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });

    // Explicit opt-in attachment matching the session's real cwd succeeds and preserves prior identity untouched.
    const attached = facade.attachExistingAgent(run.id, {
      agentId: existingId,
      attachedBy: 'owner_horizon',
      worktreePath: existingSessions[0]!.cwd,
      nowMs: BASE_TIME_MS + 7,
    });
    expect(attached.kind).toBe('attached_existing');
    const dAttached = await facade.dispatchTask({
      runId: run.id,
      taskId: tExisting.id,
      agentId: existingId,
      toolName: 'dispatch_task',
      repoKey: 'repo:harbor-echo',
      trustedRepoAliases: ['repo:harbor-echo'],
      nowMs: BASE_TIME_MS + 8,
    });
    expect(dAttached.lifecycleKind).toBe('attached_existing');
    expect(path.resolve(dAttached.worktreePath).toLowerCase()).toBe(path.resolve(existingSessions[0]!.cwd!).toLowerCase());
    expect(
      db.rawDb
        .prepare('SELECT id, handle, display_name, preferred_provider, config_version FROM agents WHERE id = ?')
        .get(existingId),
    ).toEqual(priorRow);

    // Out-of-scope repo or tool fails closed with AUTHORITY_DENIED.
    const tBadScope = facade.runs.createTask({ runId: run.id, title: 'Out of scope', description: 'Blocked', nowMs: BASE_TIME_MS + 9 });
    await expect(
      facade.dispatchTask({ runId: run.id, taskId: tBadScope.id, toolName: 'forbidden_tool', repoKey: 'repo:harbor-echo', nowMs: BASE_TIME_MS + 10 }),
    ).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });
    await expect(
      facade.dispatchTask({ runId: run.id, taskId: tBadScope.id, toolName: 'dispatch_task', repoKey: 'repo:unrelated', nowMs: BASE_TIME_MS + 11 }),
    ).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });

    const stopped = await facade.stopRun(run.id, { nowMs: BASE_TIME_MS + 20 });
    expect(stopped.stopState).toBe('stopped');
    expect(stopped.run.status).toBe('cancelled');
    facade.close();
  });

  it('BB-3 & BB-4 acceptance RED/GREEN: refuses omitted-hint repo/tool bypass, refuses startRun without Lead, and refuses unguarded Complete while active custody exists', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-c2-bb34-'));
    tempDirs.push(dir);
    const db = LatticeDb.open(dir);
    openDbs.push(db);

    const sessions: Array<ManagedSessionLike & { execution: string }> = [
      {
        id: 'sess-c2-lead',
        title: 'C2 Lead',
        provider: 'claude',
        projectId: 'proj_he',
        cwd: 'C:/worktrees/harbor-echo/lead',
        execution: 'idle',
      },
    ];
    let scopedSeq = 0;
    const sentCalls: Array<{ readonly sessionId: string; readonly text: string }> = [];
    const managedTarget: ManagedWakeTarget = {
      list: () => sessions,
      send: async (sessionId, input) => {
        sentCalls.push({ sessionId, text: input.text });
        return { id: `act_bb34_${sentCalls.length}`, delivery: 'acknowledged' };
      },
      interrupt: async () => ({ ok: true }),
    };

    const facade = new OrchestrationV2Facade({
      db,
      verifyHumanOwner: createAppHumanOwnerVerifier({ expectedApprovalToken: () => BOOT_APPROVAL_TOKEN }),
      getManaged: () => managedTarget,
      provisionScopedWorker: (req) => {
        scopedSeq += 1;
        const session: ManagedSessionLike & { execution: string } = {
          id: `sess-bb34-scoped-${scopedSeq}`,
          title: `Scoped ${req.label ?? scopedSeq}`,
          provider: req.provider ?? 'codex',
          projectId: req.projectId ?? 'proj_he',
          cwd: req.worktreePath ?? `C:/worktrees/harbor-echo/${req.runId}/w${scopedSeq}`,
          execution: 'idle',
        };
        sessions.push(session);
        return { session, worktreePath: session.cwd!, branch: `swarm/${req.runId}/w${scopedSeq}` };
      },
      now: () => new Date(BASE_TIME_MS),
    });

    syncManagedAgentsToRegistry({
      db,
      wakeNegotiator: facade.wakeNegotiator,
      sessions,
      now: () => new Date(BASE_TIME_MS),
    });

    const futureExpiry = new Date(BASE_TIME_MS + 3_600_000).toISOString();

    // Server refuses startRun when Lead is missing even with a valid RunGrant.
    const noLeadRun = facade.runs.createRun({
      id: 'run_c2_nolead',
      projectId: 'proj_he',
      title: 'Leadless Run',
      initialStatus: 'pending',
      nowMs: BASE_TIME_MS,
    });
    facade.authorizeRunGrant(noLeadRun.id, { authorizedBy: 'owner_horizon', expiresAt: futureExpiry });
    expectCodedError(() => facade.startRun(noLeadRun.id, { nowMs: BASE_TIME_MS + 1 }), OrchestrationV2FacadeError, 'CONFLICT');

    // Run with Lead + restrictive grant: omitting toolName/repoKey MUST NOT bypass allowedTools/allowedRepos!
    const leadId = toPersistentAgentId('sess-c2-lead');
    const scopedRun = facade.runs.createRun({
      id: 'run_c2_bb34',
      projectId: 'proj_he',
      coordinatorAgentId: leadId,
      title: 'Harbor Echo BB3/BB4 Custody Proof',
      initialStatus: 'pending',
      nowMs: BASE_TIME_MS,
    });
    facade.authorizeRunGrant(scopedRun.id, {
      authorizedBy: 'owner_horizon',
      allowedTools: ['check_updates'],
      allowedRepos: ['repo:he'],
      expiresAt: futureExpiry,
    });
    facade.startRun(scopedRun.id, { nowMs: BASE_TIME_MS + 2 });

    const task = facade.runs.createTask({
      runId: scopedRun.id,
      title: 'Disallowed dispatch without caller hint',
      description: 'Must fail closed',
      nowMs: BASE_TIME_MS + 3,
    });
    await expect(
      facade.dispatchTask({ runId: scopedRun.id, taskId: task.id, nowMs: BASE_TIME_MS + 4 }),
    ).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });
    expect(sentCalls).toHaveLength(0);

    // Allow dispatch_task on wrong repo (omitting repoKey) -> STILL refused!
    facade.authorizeRunGrant(scopedRun.id, {
      authorizedBy: 'owner_horizon',
      allowedTools: ['dispatch_task'],
      allowedRepos: ['repo:completely-different'],
      expiresAt: futureExpiry,
    });
    await expect(
      facade.dispatchTask({ runId: scopedRun.id, taskId: task.id, nowMs: BASE_TIME_MS + 5 }),
    ).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });
    expect(sentCalls).toHaveLength(0);

    // Allow dispatch_task on matching derived repo ('proj_he' <-> 'repo:he') -> succeeds!
    facade.authorizeRunGrant(scopedRun.id, {
      authorizedBy: 'owner_horizon',
      allowedTools: ['dispatch_task'],
      allowedRepos: ['repo:he'],
      expiresAt: futureExpiry,
    });
    const d1 = await facade.dispatchTask({ runId: scopedRun.id, taskId: task.id, nowMs: BASE_TIME_MS + 6 });
    expect(d1.dispatch.executionState).toBe('running');
    expect(sentCalls).toHaveLength(1);

    // Complete MUST fail closed while d1 is still active (BOTH via facade.transitionRun AND facade.runs.transitionRun)!
    expect(() => facade.transitionRun(scopedRun.id, 'completed', { nowMs: BASE_TIME_MS + 7 })).toThrowError(/ACTIVE_CUSTODY_PRESENT/);
    expect(() => facade.runs.transitionRun(scopedRun.id, 'completed', { nowMs: BASE_TIME_MS + 7 })).toThrowError(/ACTIVE_CUSTODY_PRESENT/);

    const stopRes = await facade.stopRun(scopedRun.id, { nowMs: BASE_TIME_MS + 8 });
    expect(stopRes.stopState).toBe('stopped');
    facade.close();
  });

  it('Q2 finite RunGrant acceptance: rejects missing/malformed/past/now expiresAt, fails closed on persisted legacy indefinite grant, and allows Stop/inspection + explicit renewal', async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-c2-q2-'));
    tempDirs.push(dir);
    const db = LatticeDb.open(dir);
    openDbs.push(db);

    let clockMs = BASE_TIME_MS;
    const sessions: Array<ManagedSessionLike & { execution: string }> = [
      {
        id: 'sess-q2-lead',
        title: 'Q2 Lead',
        provider: 'claude',
        projectId: 'proj_he',
        cwd: 'C:/worktrees/harbor-echo/q2-lead',
        execution: 'idle',
      },
    ];
    let scopedSeq = 0;
    let sendCount = 0;
    const managedTarget: ManagedWakeTarget = {
      list: () => sessions,
      send: async () => {
        sendCount += 1;
        return { id: `act_q2_${sendCount}`, delivery: 'acknowledged' };
      },
      interrupt: async () => ({ ok: true }),
    };

    const facade = new OrchestrationV2Facade({
      db,
      verifyHumanOwner: createAppHumanOwnerVerifier({ expectedApprovalToken: () => BOOT_APPROVAL_TOKEN }),
      getManaged: () => managedTarget,
      provisionScopedWorker: (req) => {
        scopedSeq += 1;
        const session: ManagedSessionLike & { execution: string } = {
          id: `sess-q2-worker-${scopedSeq}`,
          title: `Q2 Worker ${scopedSeq}`,
          provider: 'codex',
          projectId: 'proj_he',
          cwd: `C:/worktrees/harbor-echo/${req.runId}/q2-w${scopedSeq}`,
          execution: 'idle',
        };
        sessions.push(session);
        return { session, worktreePath: session.cwd!, branch: `swarm/${req.runId}/q2-w${scopedSeq}` };
      },
      now: () => new Date(clockMs),
    });

    syncManagedAgentsToRegistry({
      db,
      wakeNegotiator: facade.wakeNegotiator,
      sessions,
      now: () => new Date(clockMs),
    });

    const leadId = toPersistentAgentId('sess-q2-lead');
    const run = facade.runs.createRun({
      id: 'run_c2_q2',
      projectId: 'proj_he',
      coordinatorAgentId: leadId,
      title: 'Q2 Finite Grant Acceptance',
      initialStatus: 'pending',
      nowMs: clockMs,
    });

    // Missing, empty, malformed, past, and equal-to-now expiresAt MUST all be rejected with INVALID_INPUT.
    expectCodedError(() => facade.authorizeRunGrant(run.id, { authorizedBy: 'owner_horizon' }), OrchestrationV2FacadeError, 'INVALID_INPUT');
    expectCodedError(() => facade.authorizeRunGrant(run.id, { authorizedBy: 'owner_horizon', expiresAt: '   ' }), OrchestrationV2FacadeError, 'INVALID_INPUT');
    expectCodedError(() => facade.authorizeRunGrant(run.id, { authorizedBy: 'owner_horizon', expiresAt: 'not-a-date' }), OrchestrationV2FacadeError, 'INVALID_INPUT');
    expectCodedError(
      () => facade.authorizeRunGrant(run.id, { authorizedBy: 'owner_horizon', expiresAt: new Date(clockMs - 1_000).toISOString() }),
      OrchestrationV2FacadeError,
      'INVALID_INPUT',
    );
    expectCodedError(
      () => facade.authorizeRunGrant(run.id, { authorizedBy: 'owner_horizon', expiresAt: new Date(clockMs).toISOString() }),
      OrchestrationV2FacadeError,
      'INVALID_INPUT',
    );

    // Legacy persisted indefinite grant in SQLite (no expiresAt) MUST fail closed on start, dispatch, provision, and wake!
    db.rawDb
      .prepare('INSERT INTO metadata(key, value) VALUES (?, ?)')
      .run(
        `orch_v2:run_grant:${run.id}`,
        JSON.stringify({
          runId: run.id,
          authorizedBy: 'legacy_owner',
          authorizedAt: new Date(clockMs - 60_000).toISOString(),
          allowScopedWorkers: true,
          autoWakeCoordinator: true,
        }),
      );
    expectCodedError(() => facade.startRun(run.id), OrchestrationV2FacadeError, 'AUTHORITY_DENIED');
    await expect(facade.provisionScopedWorker(run.id)).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });

    // Force run to 'running' in DB to verify legacy indefinite grant STILL fails closed on dispatch & wake!
    db.rawDb.prepare("UPDATE runs SET status = 'running' WHERE id = ?").run(run.id);
    const task = facade.runs.createTask({ runId: run.id, title: 'Q2 gated task', description: 'Needs finite grant', nowMs: clockMs });
    await expect(facade.dispatchTask({ runId: run.id, taskId: task.id })).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });
    expect(facade.validateWakeGrant(run.id, { recipientAgentId: leadId })).toMatch(/finite|expiresAt|renewal/i);
    expect(sendCount).toBe(0);

    // Explicit owner renewal with finite future expiresAt (optional caps omitted -> unbounded!) re-enables execution!
    facade.authorizeRunGrant(run.id, {
      authorizedBy: 'owner_horizon',
      expiresAt: new Date(clockMs + 30_000).toISOString(),
    });
    const d1 = await facade.dispatchTask({ runId: run.id, taskId: task.id });
    expect(d1.dispatch.executionState).toBe('running');
    expect(sendCount).toBe(1);

    // Advance clock past expiry -> new dispatch, provision, and wake are denied; live dispatch is NOT pretended stopped; Stop remains allowed!
    clockMs += 60_000;
    const task2 = facade.runs.createTask({ runId: run.id, title: 'After expiry task', description: 'Must be denied', nowMs: clockMs });
    await expect(facade.dispatchTask({ runId: run.id, taskId: task2.id })).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });
    await expect(facade.provisionScopedWorker(run.id)).rejects.toMatchObject({ code: 'AUTHORITY_DENIED' });
    expect(facade.validateWakeGrant(run.id, { recipientAgentId: leadId })).toMatch(/expired/i);
    expect(facade.runs.getDispatch(d1.dispatch.id)?.executionState).toBe('running');
    expect(sendCount).toBe(1);

    // Stop remains fully available on expired grant!
    const stopAfterExpiry = await facade.stopRun(run.id);
    expect(stopAfterExpiry.stopState).toBe('stopped');
    facade.close();
  });
});
