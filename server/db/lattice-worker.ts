import { performance } from 'node:perf_hooks';
import { isMainThread, parentPort } from 'node:worker_threads';
import type { ConversationShadowSnapshot } from '../../shared/native-architecture-contracts.js';
import type {
  AgentStatus,
  PersistentAgent,
  TransactionalOutboxItem,
} from '../../shared/runtime-contract-v2.js';
import { importLegacyRoomsState } from '../orchestration/rooms-sqlite.js';
import { redactSecrets } from '../agents/redact.js';
import {
  AgentRegistry,
  type CreateAgentInput,
  type CreateSessionInput,
  type CustodyReleaseConfirmation,
  type DeleteAgentResult,
  type ManagedExecutionSession,
  type RotateProviderSessionOptions,
  type TransitionSessionPatch,
  type UpdateAgentPatch,
} from '../agents/registry.js';
import type { LatticeSchemaMarker } from './data-schema.js';
import {
  LatticeDb,
  type LatticeCheckpointMode,
  type LatticeCheckpointResult,
} from './lattice-db.js';
import {
  TransactionalOutbox,
  type CancelScopeResult,
  type ClaimNextOptions,
  type EnqueueOutboxInput,
  type EnqueueOutboxResult,
  type HostOperationProbeResult,
  type HostOperationStatus,
  type OutboxRetryProof,
  type ReconciliationReport,
} from './outbox.js';

/** Worker-facing outbox transition options: `expectedFencingEpoch` is mandatory and `forceRecovery` is disallowed. */
export interface WorkerTransitionOptions {
  readonly expectedFencingEpoch: number;
  readonly leaseOwner?: string;
  readonly leaseMs?: number;
  readonly nowMs?: number;
}

export interface OutboxCommittedResult {
  readonly operationId: string;
  readonly orderingScope: string;
  readonly fencingEpoch: number;
  readonly resultJson: string;
  readonly committedAt: string;
}

export interface PersistedExecutionEvent {
  readonly id: number;
  readonly operationId: string;
  readonly orderingScope: string;
  readonly seq: number;
  readonly eventType: string;
  readonly payloadJson: string;
  readonly recordedAt: string;
}
import {
  importLegacyManagedState,
  LegacyManagedDualReader,
  type DualReadSnapshot,
  type ShadowImportSummary,
} from './shadow-import.js';
import { acquireOsWriterLock, type OsWriterLockHandle } from './writer-lock.js';

export type LatticeWorkerOp =
  | { readonly op: 'open'; readonly dataDir: string; readonly allowTestSlowOp?: boolean; readonly readOnly?: boolean }
  | { readonly op: 'health' }
  | { readonly op: 'checkpoint'; readonly mode?: LatticeCheckpointMode }
  | { readonly op: 'markSqliteOnlyFeature'; readonly feature: string }
  | { readonly op: 'close' }
  | { readonly op: 'agentCreate'; readonly input: CreateAgentInput }
  | { readonly op: 'agentGet'; readonly agentId: string }
  | { readonly op: 'agentGetByHandle'; readonly handle: string }
  | { readonly op: 'agentList'; readonly filter?: { readonly status?: AgentStatus; readonly includeTombstoned?: boolean } }
  | { readonly op: 'agentUpdate'; readonly agentId: string; readonly patch: UpdateAgentPatch }
  | { readonly op: 'agentPause'; readonly agentId: string }
  | { readonly op: 'agentResume'; readonly agentId: string }
  | { readonly op: 'agentArchive'; readonly agentId: string }
  | { readonly op: 'agentDelete'; readonly agentId: string }
  | { readonly op: 'sessionCreate'; readonly input: CreateSessionInput }
  | { readonly op: 'sessionGet'; readonly sessionId: string }
  | { readonly op: 'sessionListForAgent'; readonly agentId: string; readonly filter?: { readonly activeOnly?: boolean } }
  | { readonly op: 'sessionTransition'; readonly sessionId: string; readonly patch: TransitionSessionPatch }
  | { readonly op: 'sessionRotateProvider'; readonly sessionId: string; readonly opts?: RotateProviderSessionOptions }
  | { readonly op: 'sessionEnd'; readonly sessionId: string; readonly finalState?: 'stopped' | 'failed'; readonly confirmation?: CustodyReleaseConfirmation }
  | { readonly op: 'sessionReleaseCustody'; readonly sessionId: string; readonly confirmation: CustodyReleaseConfirmation }
  | { readonly op: 'outboxEnqueue'; readonly input: EnqueueOutboxInput }
  | { readonly op: 'outboxClaimNext'; readonly options: ClaimNextOptions }
  | { readonly op: 'outboxMarkSubmitted'; readonly operationId: string; readonly options: WorkerTransitionOptions }
  | { readonly op: 'outboxMarkAcknowledged'; readonly operationId: string; readonly options: WorkerTransitionOptions }
  | { readonly op: 'outboxMarkCompleted'; readonly operationId: string; readonly options: WorkerTransitionOptions }
  | { readonly op: 'outboxMarkFailed'; readonly operationId: string; readonly errorMessage: string; readonly options: WorkerTransitionOptions }
  | { readonly op: 'outboxMarkUncertain'; readonly operationId: string; readonly reason: string; readonly options: WorkerTransitionOptions }
  | { readonly op: 'outboxScheduleRetry'; readonly operationId: string; readonly nextAttemptAtMs: number; readonly options: WorkerTransitionOptions & { readonly reason?: string; readonly retryProof?: OutboxRetryProof } }
  | { readonly op: 'outboxCancelScope'; readonly orderingScope: string; readonly reason: string; readonly nowMs?: number }
  | { readonly op: 'outboxReclaimExpiredLeases'; readonly nowMs?: number }
  | {
      readonly op: 'outboxReconcileOnStartup';
      readonly options?: {
        readonly nowMs?: number;
        readonly maxAttempts?: number;
        readonly onlyExpiredSubmitting?: boolean;
        readonly stoppedScopes?: readonly string[];
        readonly paused?: boolean;
      };
    }
  | { readonly op: 'outboxGet'; readonly operationId: string }
  | { readonly op: 'outboxGetResult'; readonly operationId: string }
  | { readonly op: 'outboxListEvents'; readonly operationId: string }
  | { readonly op: 'outboxListUncertain' }
  | { readonly op: 'outboxListByScope'; readonly orderingScope: string }
  | { readonly op: 'shadowImport'; readonly dataDir?: string; readonly sqliteAuthoritative?: boolean }
  | { readonly op: 'shadowMirrorRooms'; readonly snapshot: ConversationShadowSnapshot; readonly sourcePath?: string }
  | { readonly op: 'dualRead' }
  | { readonly op: 'debugSleepMs'; readonly ms: number };

export type LatticeWorkerInbound =
  | ({ readonly kind: 'request'; readonly id: number; readonly sentAtWallMs?: number } & LatticeWorkerOp)
  | { readonly kind: 'callback_reply'; readonly callbackId: number; readonly ok: true; readonly result: HostOperationStatus | HostOperationProbeResult }
  | { readonly kind: 'callback_reply'; readonly callbackId: number; readonly ok: false; readonly error: string };

export interface LatencyStats {
  readonly count: number;
  readonly lastMs: number;
  readonly avgMs: number;
  readonly maxMs: number;
}

export interface WorkerLatencySnapshot {
  readonly completedOps: number;
  readonly queueWaitMs: LatencyStats;
  readonly transactionMs: LatencyStats;
  readonly opDurationMs: LatencyStats;
}

export interface WorkerOpMetrics {
  readonly queueWaitMs: number;
  readonly opDurationMs: number;
  readonly transactionMs?: number;
}

export type LatticeWorkerOutbound =
  | { readonly kind: 'response'; readonly id: number; readonly ok: true; readonly result: unknown; readonly metrics: WorkerOpMetrics }
  | { readonly kind: 'response'; readonly id: number; readonly ok: false; readonly error: { readonly code: string; readonly message: string }; readonly metrics: WorkerOpMetrics }
  | { readonly kind: 'callback'; readonly callbackId: number; readonly action: 'queryHostOperation'; readonly operationId: string; readonly item: TransactionalOutboxItem };

export interface WorkerOpenInfo {
  readonly dataDir: string;
  readonly dbPath: string;
  readonly schemaVersion: number;
  readonly readOnly: boolean;
  readonly schemaTooNew: boolean;
  readonly lockEndpoint: string | undefined;
}

export interface WorkerHealthInfo {
  readonly ok: boolean;
  readonly isOpen: boolean;
  readonly dataDir?: string;
  readonly dbPath?: string;
  readonly schemaVersion?: number;
  readonly readOnly?: boolean;
  readonly metrics: WorkerLatencySnapshot;
}

export type WorkerReturnTypes = {
  open: WorkerOpenInfo;
  health: WorkerHealthInfo;
  checkpoint: LatticeCheckpointResult;
  markSqliteOnlyFeature: LatticeSchemaMarker;
  close: { readonly closed: true };
  agentCreate: PersistentAgent;
  agentGet: PersistentAgent | undefined;
  agentGetByHandle: PersistentAgent | undefined;
  agentList: PersistentAgent[];
  agentUpdate: PersistentAgent;
  agentPause: PersistentAgent;
  agentResume: PersistentAgent;
  agentArchive: PersistentAgent;
  agentDelete: DeleteAgentResult;
  sessionCreate: ManagedExecutionSession;
  sessionGet: ManagedExecutionSession | undefined;
  sessionListForAgent: ManagedExecutionSession[];
  sessionTransition: ManagedExecutionSession;
  sessionRotateProvider: { readonly previousSession: ManagedExecutionSession; readonly session: ManagedExecutionSession };
  sessionEnd: ManagedExecutionSession;
  sessionReleaseCustody: ManagedExecutionSession;
  outboxEnqueue: EnqueueOutboxResult;
  outboxClaimNext: TransactionalOutboxItem | undefined;
  outboxMarkSubmitted: TransactionalOutboxItem;
  outboxMarkAcknowledged: TransactionalOutboxItem;
  outboxMarkCompleted: TransactionalOutboxItem;
  outboxMarkFailed: TransactionalOutboxItem;
  outboxMarkUncertain: TransactionalOutboxItem;
  outboxScheduleRetry: TransactionalOutboxItem;
  outboxCancelScope: CancelScopeResult;
  outboxReclaimExpiredLeases: TransactionalOutboxItem[];
  outboxReconcileOnStartup: ReconciliationReport;
  outboxGet: TransactionalOutboxItem | undefined;
  outboxGetResult: OutboxCommittedResult | undefined;
  outboxListEvents: PersistedExecutionEvent[];
  outboxListUncertain: TransactionalOutboxItem[];
  outboxListByScope: TransactionalOutboxItem[];
  shadowImport: ShadowImportSummary;
  shadowMirrorRooms: { readonly mirrored: boolean; readonly status: 'completed' | 'skipped'; readonly sourceSha256: string };
  dualRead: DualReadSnapshot;
  debugSleepMs: { readonly sleptMs: number };
};

interface WorkerState {
  db?: LatticeDb;
  osLock?: OsWriterLockHandle;
  registry?: AgentRegistry;
  outbox?: TransactionalOutbox;
  dualReader?: LegacyManagedDualReader;
  allowTestSlowOp: boolean;
}

function assertNoWorkerForceRecovery<T extends WorkerTransitionOptions>(options: T): T {
  if (options && typeof options === 'object' && 'forceRecovery' in (options as unknown as Record<string, unknown>)) {
    throw makeCodedError('FORBIDDEN', 'forceRecovery is not permitted through the worker command surface');
  }
  return options;
}

function makeCodedError(code: string, message: string): Error & { code: string } {
  const err = new Error(message) as Error & { code: string };
  err.code = code;
  return err;
}

function extractErrorInfo(error: unknown): { code: string; message: string } {
  if (error && typeof error === 'object') {
    const rec = error as { code?: unknown; message?: unknown };
    return {
      code: typeof rec.code === 'string' ? rec.code : 'WORKER_ERROR',
      message: typeof rec.message === 'string' ? rec.message : String(error),
    };
  }
  return { code: 'WORKER_ERROR', message: String(error) };
}

interface MutableLatencyAccumulator {
  count: number;
  totalMs: number;
  lastMs: number;
  maxMs: number;
}

function createLatencyAccumulator(): MutableLatencyAccumulator {
  return { count: 0, totalMs: 0, lastMs: 0, maxMs: 0 };
}

function recordLatencySample(acc: MutableLatencyAccumulator, durationMs: number): void {
  const normalized = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
  acc.count += 1;
  acc.totalMs += normalized;
  acc.lastMs = normalized;
  if (normalized > acc.maxMs) acc.maxMs = normalized;
}

function snapshotLatency(acc: MutableLatencyAccumulator): LatencyStats {
  return {
    count: acc.count,
    lastMs: acc.lastMs,
    avgMs: acc.count > 0 ? acc.totalMs / acc.count : 0,
    maxMs: acc.maxMs,
  };
}

function startWorkerRuntime(): void {
  const port = parentPort;
  if (!port) return;

  const state: WorkerState = { allowTestSlowOp: false };
  const callbackWaiters = new Map<number, { resolve: (v: HostOperationStatus | HostOperationProbeResult) => void; reject: (e: Error) => void }>();
  let nextCallbackId = 1;
  let chain: Promise<void> = Promise.resolve();
  let completedOps = 0;
  const queueWaitAcc = createLatencyAccumulator();
  const transactionAcc = createLatencyAccumulator();
  const opDurationAcc = createLatencyAccumulator();

  const queryHostOverPort = (operationId: string, item: TransactionalOutboxItem): Promise<HostOperationStatus | HostOperationProbeResult> => {
    const callbackId = nextCallbackId;
    nextCallbackId += 1;
    return new Promise((resolve, reject) => {
      callbackWaiters.set(callbackId, { resolve, reject });
      const msg: LatticeWorkerOutbound = { kind: 'callback', callbackId, action: 'queryHostOperation', operationId, item };
      port.postMessage(msg);
    });
  };

  const requireOpen = () => {
    if (!state.db || !state.registry || !state.outbox || !state.dualReader) {
      throw makeCodedError('NOT_OPEN', 'Lattice worker database is not open');
    }
    return {
      db: state.db,
      registry: state.registry,
      outbox: state.outbox,
      dualReader: state.dualReader,
    };
  };

  const teardown = async (): Promise<void> => {
    const db = state.db;
    const lock = state.osLock;
    state.db = undefined;
    state.osLock = undefined;
    state.registry = undefined;
    state.outbox = undefined;
    state.dualReader = undefined;

    if (db) {
      try {
        if (!db.readOnly) db.checkpoint('PASSIVE');
      } catch {
        // Best-effort passive checkpoint on shutdown.
      }
      db.close();
    }
    if (lock) {
      await lock.release();
    }
  };

  const executeOp = async (req: LatticeWorkerOp): Promise<unknown> => {
    switch (req.op) {
      case 'open': {
        if (state.db) {
          throw makeCodedError('ALREADY_OPEN', 'Lattice worker already has an open database');
        }
        state.allowTestSlowOp = Boolean(req.allowTestSlowOp);
        const targetDbPath = `${req.dataDir.replace(/[\\/]+$/, '')}${process.platform === 'win32' ? '\\' : '/'}lattice${process.platform === 'win32' ? '\\' : '/'}lattice.sqlite`;
        let osLock: OsWriterLockHandle | undefined;
        if (!req.readOnly) {
          osLock = await acquireOsWriterLock(targetDbPath, {
            onLost: () => {
              void teardown();
            },
          });
        }
        try {
          const db = LatticeDb.open(req.dataDir, {
            osLockHandle: osLock,
            readOnly: req.readOnly,
            onTransactionComplete: (durationMs) => {
              recordLatencySample(transactionAcc, durationMs);
            },
          });
          state.osLock = osLock;
          state.db = db;
          state.registry = new AgentRegistry(db);
          state.outbox = new TransactionalOutbox(db);
          state.dualReader = new LegacyManagedDualReader(db, req.dataDir);
          const info: WorkerOpenInfo = {
            dataDir: db.dataDir,
            dbPath: db.dbPath,
            schemaVersion: db.schemaVersion,
            readOnly: db.readOnly,
            schemaTooNew: db.schemaTooNew,
            lockEndpoint: osLock?.endpoint,
          };
          return info;
        } catch (error) {
          if (osLock) {
            try { await osLock.release(); } catch {}
          }
          throw error;
        }
      }
      case 'health': {
        const health: WorkerHealthInfo = {
          ok: true,
          isOpen: Boolean(state.db),
          ...(state.db ? { dataDir: state.db.dataDir, dbPath: state.db.dbPath, schemaVersion: state.db.schemaVersion, readOnly: state.db.readOnly } : {}),
          metrics: {
            completedOps,
            queueWaitMs: snapshotLatency(queueWaitAcc),
            transactionMs: snapshotLatency(transactionAcc),
            opDurationMs: snapshotLatency(opDurationAcc),
          },
        };
        return health;
      }
      case 'checkpoint':
        return requireOpen().db.checkpoint(req.mode);
      case 'markSqliteOnlyFeature':
        return requireOpen().db.markSqliteOnlyFeature(req.feature);
      case 'close':
        await teardown();
        return { closed: true };
      case 'agentCreate':
        return requireOpen().registry.createAgent(req.input);
      case 'agentGet':
        return requireOpen().registry.getAgent(req.agentId);
      case 'agentGetByHandle':
        return requireOpen().registry.getAgentByHandle(req.handle);
      case 'agentList':
        return requireOpen().registry.listAgents(req.filter);
      case 'agentUpdate':
        return requireOpen().registry.updateAgent(req.agentId, req.patch);
      case 'agentPause':
        return requireOpen().registry.pauseAgent(req.agentId);
      case 'agentResume':
        return requireOpen().registry.resumeAgent(req.agentId);
      case 'agentArchive':
        return requireOpen().registry.archiveAgent(req.agentId);
      case 'agentDelete':
        return requireOpen().registry.deleteAgent(req.agentId);
      case 'sessionCreate':
        return requireOpen().registry.createSession(req.input);
      case 'sessionGet':
        return requireOpen().registry.getSession(req.sessionId);
      case 'sessionListForAgent':
        return requireOpen().registry.listSessionsForAgent(req.agentId, req.filter);
      case 'sessionTransition':
        return requireOpen().registry.transitionSession(req.sessionId, req.patch);
      case 'sessionRotateProvider':
        return requireOpen().registry.rotateProviderSession(req.sessionId, req.opts);
      case 'sessionEnd':
        return requireOpen().registry.endSession(req.sessionId, req.finalState, req.confirmation);
      case 'sessionReleaseCustody':
        return requireOpen().registry.releaseCustody(req.sessionId, req.confirmation);
      case 'outboxEnqueue':
        return requireOpen().outbox.enqueue(req.input);
      case 'outboxClaimNext':
        return requireOpen().outbox.claimNext(req.options);
      case 'outboxMarkSubmitted':
        return requireOpen().outbox.markSubmitted(req.operationId, assertNoWorkerForceRecovery(req.options));
      case 'outboxMarkAcknowledged':
        return requireOpen().outbox.markAcknowledged(req.operationId, assertNoWorkerForceRecovery(req.options));
      case 'outboxMarkCompleted':
        return requireOpen().outbox.markCompleted(req.operationId, assertNoWorkerForceRecovery(req.options));
      case 'outboxMarkFailed':
        return requireOpen().outbox.markFailed(req.operationId, req.errorMessage, assertNoWorkerForceRecovery(req.options));
      case 'outboxMarkUncertain':
        return requireOpen().outbox.markUncertain(req.operationId, req.reason, assertNoWorkerForceRecovery(req.options));
      case 'outboxScheduleRetry':
        return requireOpen().outbox.scheduleRetry(req.operationId, req.nextAttemptAtMs, assertNoWorkerForceRecovery(req.options));
      case 'outboxCancelScope':
        return requireOpen().outbox.cancelScope(req.orderingScope, req.reason, req.nowMs);
      case 'outboxReclaimExpiredLeases':
        return requireOpen().outbox.reclaimExpiredLeases(req.nowMs);
      case 'outboxReconcileOnStartup': {
        const { outbox } = requireOpen();
        const stopped = new Set(req.options?.stoppedScopes ?? []);
        const tsIso = new Date(req.options?.nowMs ?? Date.now()).toISOString();
        return await outbox.reconcileOnStartup(queryHostOverPort, {
          nowMs: req.options?.nowMs,
          maxAttempts: req.options?.maxAttempts,
          onlyExpiredSubmitting: req.options?.onlyExpiredSubmitting,
          isScopeStopped: req.options?.stoppedScopes ? (scope) => stopped.has(scope) : undefined,
          isPaused: req.options?.paused !== undefined ? () => Boolean(req.options?.paused) : undefined,
          onReplayEvents: (raw, item, events) => {
            const stmt = raw.prepare(
              'INSERT OR IGNORE INTO execution_events(operation_id, ordering_scope, seq, event_type, payload_json, recorded_at) VALUES (?, ?, ?, ?, ?, ?)',
            );
            for (let i = 0; i < events.length; i += 1) {
              const ev = events[i];
              const rec = ev && typeof ev === 'object' ? (ev as Record<string, unknown>) : undefined;
              const seq = typeof rec?.seq === 'number' && Number.isInteger(rec.seq) && rec.seq >= 1 ? rec.seq : i + 1;
              const eventType = typeof rec?.type === 'string' && rec.type.trim() ? rec.type.trim().slice(0, 120) : 'replay';
              const payloadJson = redactSecrets(JSON.stringify(ev ?? null));
              stmt.run(item.operationId, item.orderingScope, seq, eventType, payloadJson, tsIso);
            }
          },
          onCommitCompletedResult: (raw, item, resultPayload) => {
            const resultJson = redactSecrets(JSON.stringify(resultPayload));
            raw
              .prepare(
                'INSERT OR REPLACE INTO outbox_results(operation_id, ordering_scope, fencing_epoch, result_json, committed_at) VALUES (?, ?, ?, ?, ?)',
              )
              .run(item.operationId, item.orderingScope, item.fencingEpoch, resultJson, tsIso);
          },
        });
      }
      case 'outboxGet':
        return requireOpen().outbox.getByOperationId(req.operationId);
      case 'outboxGetResult': {
        const row = requireOpen().db.rawDb
          .prepare('SELECT operation_id, ordering_scope, fencing_epoch, result_json, committed_at FROM outbox_results WHERE operation_id = ?')
          .get(req.operationId) as { operation_id: string; ordering_scope: string; fencing_epoch: number; result_json: string; committed_at: string } | undefined;
        if (!row) return undefined;
        const result: OutboxCommittedResult = {
          operationId: row.operation_id,
          orderingScope: row.ordering_scope,
          fencingEpoch: Number(row.fencing_epoch),
          resultJson: row.result_json,
          committedAt: row.committed_at,
        };
        return result;
      }
      case 'outboxListEvents': {
        const rows = requireOpen().db.rawDb
          .prepare('SELECT id, operation_id, ordering_scope, seq, event_type, payload_json, recorded_at FROM execution_events WHERE operation_id = ? ORDER BY seq ASC, id ASC')
          .all(req.operationId) as Array<{ id: number; operation_id: string; ordering_scope: string; seq: number; event_type: string; payload_json: string; recorded_at: string }>;
        return rows.map((r): PersistedExecutionEvent => ({
          id: Number(r.id),
          operationId: r.operation_id,
          orderingScope: r.ordering_scope,
          seq: Number(r.seq),
          eventType: r.event_type,
          payloadJson: r.payload_json,
          recordedAt: r.recorded_at,
        }));
      }
      case 'outboxListUncertain':
        return requireOpen().outbox.listUncertain();
      case 'outboxListByScope':
        return requireOpen().outbox.listByScope(req.orderingScope);
      case 'shadowImport': {
        const { db } = requireOpen();
        return importLegacyManagedState(db, {
          dataDir: req.dataDir ?? db.dataDir,
          sqliteAuthoritative: req.sqliteAuthoritative,
        });
      }
      case 'shadowMirrorRooms': {
        const { db } = requireOpen();
        const summary = importLegacyRoomsState(db, req.snapshot, {
          sourcePath: req.sourcePath ?? 'rooms/rooms.json',
          sourceSha256: req.snapshot.sourceSha256,
        });
        return { mirrored: true, status: summary.status, sourceSha256: summary.sourceSha256 };
      }
      case 'dualRead':
        return requireOpen().dualReader.read();
      case 'debugSleepMs': {
        requireOpen();
        if (!state.allowTestSlowOp) {
          throw makeCodedError('FORBIDDEN', 'debugSleepMs is disabled unless allowTestSlowOp: true is set');
        }
        const boundedMs = Math.max(0, Math.min(10_000, Math.floor(req.ms)));
        if (boundedMs > 0) {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, boundedMs);
        }
        return { sleptMs: boundedMs };
      }
    }
  };

  port.on('message', (msg: LatticeWorkerInbound) => {
    if (msg.kind === 'callback_reply') {
      const waiter = callbackWaiters.get(msg.callbackId);
      if (!waiter) return;
      callbackWaiters.delete(msg.callbackId);
      if (msg.ok) waiter.resolve(msg.result);
      else waiter.reject(new Error(msg.error));
      return;
    }

    if (msg.kind === 'request') {
      const enqueuedAt = performance.now();
      chain = chain.then(async () => {
        const startedAt = performance.now();
        const startedWallMs = performance.timeOrigin + startedAt;
        const ipcAndChainWait = msg.sentAtWallMs !== undefined ? startedWallMs - msg.sentAtWallMs : 0;
        const queueWaitMs = Math.max(0, startedAt - enqueuedAt, ipcAndChainWait);
        const txCountBefore = transactionAcc.count;
        const txTotalBefore = transactionAcc.totalMs;
        recordLatencySample(queueWaitAcc, queueWaitMs);

        try {
          const result = await executeOp(msg);
          const opDurationMs = Math.max(0, performance.now() - startedAt);
          recordLatencySample(opDurationAcc, opDurationMs);
          completedOps += 1;
          const txDelta = transactionAcc.count > txCountBefore ? Math.max(0, transactionAcc.totalMs - txTotalBefore) : undefined;
          const metrics: WorkerOpMetrics = {
            queueWaitMs,
            opDurationMs,
            ...(txDelta !== undefined ? { transactionMs: txDelta } : {}),
          };
          const reply: LatticeWorkerOutbound = { kind: 'response', id: msg.id, ok: true, result, metrics };
          port.postMessage(reply);
          if (msg.op === 'close') {
            port.close();
          }
        } catch (error) {
          const opDurationMs = Math.max(0, performance.now() - startedAt);
          recordLatencySample(opDurationAcc, opDurationMs);
          completedOps += 1;
          const txDelta = transactionAcc.count > txCountBefore ? Math.max(0, transactionAcc.totalMs - txTotalBefore) : undefined;
          const metrics: WorkerOpMetrics = {
            queueWaitMs,
            opDurationMs,
            ...(txDelta !== undefined ? { transactionMs: txDelta } : {}),
          };
          const reply: LatticeWorkerOutbound = { kind: 'response', id: msg.id, ok: false, error: extractErrorInfo(error), metrics };
          port.postMessage(reply);
        }
      });
    }
  });

  port.once('close', () => {
    for (const waiter of callbackWaiters.values()) {
      waiter.reject(new Error('Worker port closed'));
    }
    callbackWaiters.clear();
    void teardown();
  });
}

if (!isMainThread && parentPort) {
  startWorkerRuntime();
}
