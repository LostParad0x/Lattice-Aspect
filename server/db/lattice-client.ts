import { performance } from 'node:perf_hooks';
import type { Worker } from 'node:worker_threads';
import { spawnDbWorker } from './db-worker.js';
import type { ConversationShadowSnapshot } from '../../shared/native-architecture-contracts.js';
import type {
  AgentStatus,
  PersistentAgent,
  TransactionalOutboxItem,
} from '../../shared/runtime-contract-v2.js';
import type {
  CreateAgentInput,
  CreateSessionInput,
  CustodyReleaseConfirmation,
  DeleteAgentResult,
  ManagedExecutionSession,
  RotateProviderSessionOptions,
  TransitionSessionPatch,
  UpdateAgentPatch,
} from '../agents/registry.js';
import type { LatticeSchemaMarker } from './data-schema.js';
import type { LatticeCheckpointMode, LatticeCheckpointResult } from './lattice-db.js';
import type {
  LatencyStats,
  LatticeWorkerInbound,
  LatticeWorkerOp,
  LatticeWorkerOutbound,
  OutboxCommittedResult,
  PersistedExecutionEvent,
  WorkerHealthInfo,
  WorkerOpenInfo,
  WorkerReturnTypes,
  WorkerTransitionOptions,
} from './lattice-worker.js';
import type {
  CancelScopeResult,
  ClaimNextOptions,
  EnqueueOutboxInput,
  EnqueueOutboxResult,
  HostOperationQueryFn,
  OutboxRetryProof,
  ReconciliationReport,
} from './outbox.js';
import type { DualReadSnapshot, ShadowImportSummary } from './shadow-import.js';

export class LatticeClientError extends Error {
  readonly code: string;
  readonly outcomeUnknown: boolean;

  constructor(code: string, message: string, cause?: unknown, outcomeUnknown = false) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'LatticeClientError';
    this.code = code;
    this.outcomeUnknown = outcomeUnknown;
  }
}

export interface LatticeClientOpenOptions {
  readonly maxQueueDepth?: number;
  readonly timeoutMs?: number;
  readonly allowTestSlowOp?: boolean;
  readonly readOnly?: boolean;
  readonly onWorkerLost?: (error: Error) => void;
}

export interface LatticeCallOptions {
  readonly timeoutMs?: number;
}

export interface LatticeClientMetrics {
  readonly queueDepth: number;
  readonly inFlightTimedOutCount: number;
  readonly completedOps: number;
  readonly timedOutOps: number;
  readonly queueWaitMs: LatencyStats;
  readonly transactionMs: LatencyStats;
  readonly opDurationMs: LatencyStats;
}

interface PendingRequest {
  readonly id: number;
  readonly dispatchedAtMs: number;
  readonly timer: ReturnType<typeof setTimeout>;
  timedOut: boolean;
  readonly resolve: (value: unknown) => void;
  readonly reject: (error: Error) => void;
}

interface ClientLatencyAcc {
  count: number;
  totalMs: number;
  lastMs: number;
  maxMs: number;
}

function recordClientSample(acc: ClientLatencyAcc, durationMs: number): void {
  const normalized = Number.isFinite(durationMs) && durationMs >= 0 ? durationMs : 0;
  acc.count += 1;
  acc.totalMs += normalized;
  acc.lastMs = normalized;
  if (normalized > acc.maxMs) acc.maxMs = normalized;
}

function readClientStats(acc: ClientLatencyAcc): LatencyStats {
  return {
    count: acc.count,
    lastMs: acc.lastMs,
    avgMs: acc.count > 0 ? acc.totalMs / acc.count : 0,
    maxMs: acc.maxMs,
  };
}

/**
 * Main-thread async client supervising the dedicated off-event-loop SQLite worker (`WP-1` A1).
 * Enforces bounded queue depth (`QUEUE_FULL`), per-command timeouts (`TIMEOUT`), and clean crash/exit rejection.
 */
export class LatticeDbClient {
  readonly maxQueueDepth: number;
  readonly defaultTimeoutMs: number;
  readonly openInfo: WorkerOpenInfo;

  private readonly worker: Worker;
  private readonly pending = new Map<number, PendingRequest>();
  private readonly onWorkerLost?: (error: Error) => void;
  private readonly queueWaitAcc: ClientLatencyAcc = { count: 0, totalMs: 0, lastMs: 0, maxMs: 0 };
  private readonly transactionAcc: ClientLatencyAcc = { count: 0, totalMs: 0, lastMs: 0, maxMs: 0 };
  private readonly opDurationAcc: ClientLatencyAcc = { count: 0, totalMs: 0, lastMs: 0, maxMs: 0 };
  private nextId = 1;
  private closing = false;
  private exited = false;
  private activeTimedOutCount = 0;
  private completedOps = 0;
  private timedOutOps = 0;
  private activeHostProbe?: HostOperationQueryFn;

  private constructor(
    worker: Worker,
    openInfo: WorkerOpenInfo,
    options: LatticeClientOpenOptions,
  ) {
    this.worker = worker;
    this.openInfo = openInfo;
    this.maxQueueDepth = options.maxQueueDepth ?? 256;
    this.defaultTimeoutMs = options.timeoutMs ?? 15_000;
    this.onWorkerLost = options.onWorkerLost;
    this.attachWorkerListeners();
  }

  static async open(dataDir: string, options: LatticeClientOpenOptions = {}): Promise<LatticeDbClient> {
    const maxQueueDepth = options.maxQueueDepth ?? 256;
    if (!Number.isInteger(maxQueueDepth) || maxQueueDepth < 1) {
      throw new LatticeClientError('INVALID_INPUT', `maxQueueDepth must be a positive integer: ${maxQueueDepth}`);
    }
    const defaultTimeoutMs = options.timeoutMs ?? 15_000;
    if (!Number.isFinite(defaultTimeoutMs) || defaultTimeoutMs <= 0) {
      throw new LatticeClientError('INVALID_INPUT', `timeoutMs must be positive: ${defaultTimeoutMs}`);
    }

    const worker = spawnDbWorker('lattice-worker');
    try {
      const openInfo = await new Promise<WorkerOpenInfo>((resolve, reject) => {
        let settled = false;
        const timer = setTimeout(() => {
          if (settled) return;
          settled = true;
          reject(new LatticeClientError('TIMEOUT', `Lattice worker open timed out after ${defaultTimeoutMs}ms`));
        }, defaultTimeoutMs);

        const cleanupInit = () => {
          clearTimeout(timer);
          worker.removeListener('message', onMessage);
          worker.removeListener('error', onError);
          worker.removeListener('exit', onExit);
        };

        const onMessage = (msg: LatticeWorkerOutbound) => {
          if (msg.kind !== 'response' || msg.id !== 0) return;
          if (settled) return;
          settled = true;
          cleanupInit();
          if (msg.ok) resolve(msg.result as WorkerOpenInfo);
          else reject(new LatticeClientError(msg.error.code, msg.error.message));
        };

        const onError = (err: Error) => {
          if (settled) return;
          settled = true;
          cleanupInit();
          reject(new LatticeClientError('WORKER_ERROR', err.message, err));
        };

        const onExit = (code: number) => {
          if (settled) return;
          settled = true;
          cleanupInit();
          reject(new LatticeClientError('WORKER_EXITED', `Lattice worker exited during open (code ${code})`));
        };

        worker.on('message', onMessage);
        worker.once('error', onError);
        worker.once('exit', onExit);
        const openReq: LatticeWorkerInbound = {
          kind: 'request',
          id: 0,
          op: 'open',
          dataDir,
          allowTestSlowOp: options.allowTestSlowOp,
          readOnly: options.readOnly,
        };
        worker.postMessage(openReq);
      });

      return new LatticeDbClient(worker, openInfo, { ...options, maxQueueDepth, timeoutMs: defaultTimeoutMs });
    } catch (error) {
      try { await worker.terminate(); } catch {}
      throw error;
    }
  }

  get queueDepth(): number {
    return this.pending.size;
  }

  get inFlightTimedOutCount(): number {
    return this.activeTimedOutCount;
  }

  getMetrics(): LatticeClientMetrics {
    return {
      queueDepth: this.pending.size,
      inFlightTimedOutCount: this.activeTimedOutCount,
      completedOps: this.completedOps,
      timedOutOps: this.timedOutOps,
      queueWaitMs: readClientStats(this.queueWaitAcc),
      transactionMs: readClientStats(this.transactionAcc),
      opDurationMs: readClientStats(this.opDurationAcc),
    };
  }

  get isClosed(): boolean {
    return this.closing || this.exited;
  }

  private attachWorkerListeners(): void {
    this.worker.on('message', (msg: LatticeWorkerOutbound) => {
      if (msg.kind === 'callback' && msg.action === 'queryHostOperation') {
        void this.handleHostCallback(msg.callbackId, msg.operationId, msg.item);
        return;
      }
      if (msg.kind === 'response') {
        const entry = this.pending.get(msg.id);
        if (!entry) return;
        this.pending.delete(msg.id);
        clearTimeout(entry.timer);
        this.completedOps += 1;
        const roundTripMs = Math.max(0, performance.now() - entry.dispatchedAtMs);
        const observedQueueWaitMs = Math.max(msg.metrics.queueWaitMs, Math.max(0, roundTripMs - msg.metrics.opDurationMs));
        recordClientSample(this.queueWaitAcc, observedQueueWaitMs);
        recordClientSample(this.opDurationAcc, msg.metrics.opDurationMs);
        if (msg.metrics.transactionMs !== undefined) {
          recordClientSample(this.transactionAcc, msg.metrics.transactionMs);
        }
        if (entry.timedOut) {
          this.activeTimedOutCount = Math.max(0, this.activeTimedOutCount - 1);
          return;
        }
        if (msg.ok) entry.resolve(msg.result);
        else entry.reject(new LatticeClientError(msg.error.code, msg.error.message));
      }
    });

    const failAll = (error: LatticeClientError) => {
      if (this.exited) return;
      this.exited = true;
      for (const [id, entry] of this.pending) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        if (entry.timedOut) {
          this.activeTimedOutCount = Math.max(0, this.activeTimedOutCount - 1);
        } else {
          entry.reject(error);
        }
      }
      if (!this.closing) {
        this.onWorkerLost?.(error);
      }
    };

    this.worker.once('error', (err) => {
      failAll(new LatticeClientError('WORKER_ERROR', `${err.message}; in-flight worker command outcome is unknown`, err, true));
    });
    this.worker.once('exit', (code) => {
      failAll(new LatticeClientError('WORKER_EXITED', `Lattice worker exited unexpectedly (code ${code}); in-flight command outcome is unknown`, undefined, true));
    });
  }

  private async handleHostCallback(callbackId: number, operationId: string, item: TransactionalOutboxItem): Promise<void> {
    if (this.exited) return;
    const probe = this.activeHostProbe;
    if (!probe) {
      const reply: LatticeWorkerInbound = { kind: 'callback_reply', callbackId, ok: false, error: 'No active host probe registered' };
      this.worker.postMessage(reply);
      return;
    }
    try {
      const result = await probe(operationId, item);
      if (this.exited) return;
      const reply: LatticeWorkerInbound = { kind: 'callback_reply', callbackId, ok: true, result };
      this.worker.postMessage(reply);
    } catch (error) {
      if (this.exited) return;
      const reply: LatticeWorkerInbound = {
        kind: 'callback_reply',
        callbackId,
        ok: false,
        error: error instanceof Error ? error.message : String(error),
      };
      this.worker.postMessage(reply);
    }
  }

  private invoke<K extends LatticeWorkerOp['op']>(
    payload: Extract<LatticeWorkerOp, { op: K }>,
    callOpts: LatticeCallOptions = {},
    allowDuringClose = false,
  ): Promise<WorkerReturnTypes[K]> {
    if (this.exited || (this.closing && !allowDuringClose)) {
      return Promise.reject(new LatticeClientError('CLOSED', 'LatticeDbClient is closed'));
    }
    if (!allowDuringClose && this.pending.size >= this.maxQueueDepth) {
      return Promise.reject(
        new LatticeClientError('QUEUE_FULL', `LatticeDbClient pending queue reached cap (${this.maxQueueDepth})`),
      );
    }

    const id = this.nextId;
    this.nextId += 1;
    const timeoutMs = callOpts.timeoutMs ?? this.defaultTimeoutMs;

    return new Promise<WorkerReturnTypes[K]>((resolve, reject) => {
      const dispatchedAtMs = performance.now();
      const reqEntry: PendingRequest = {
        id,
        dispatchedAtMs,
        timer: setTimeout(() => {
          if (reqEntry.timedOut || !this.pending.has(id)) return;
          reqEntry.timedOut = true;
          this.activeTimedOutCount += 1;
          this.timedOutOps += 1;
          // Retain the slot in `this.pending` until the worker replies so `queueDepth` / `maxQueueDepth`
          // cannot grow past its cap during a stall; report post-dispatch timeout as outcome unknown.
          reject(
            new LatticeClientError(
              'TIMEOUT',
              `Lattice worker op "${payload.op}" timed out after ${timeoutMs}ms after dispatch; outcome is unknown (slot retained until worker replies)`,
              undefined,
              true,
            ),
          );
        }, timeoutMs),
        timedOut: false,
        resolve: (value) => resolve(value as WorkerReturnTypes[K]),
        reject,
      };

      this.pending.set(id, reqEntry);

      const msg: LatticeWorkerInbound = { kind: 'request', id, sentAtWallMs: performance.timeOrigin + dispatchedAtMs, ...payload };
      this.worker.postMessage(msg);
    });
  }

  health(callOpts?: LatticeCallOptions): Promise<WorkerHealthInfo> {
    return this.invoke({ op: 'health' }, callOpts);
  }

  checkpoint(mode?: LatticeCheckpointMode, callOpts?: LatticeCallOptions): Promise<LatticeCheckpointResult> {
    return this.invoke({ op: 'checkpoint', mode }, callOpts);
  }

  markSqliteOnlyFeature(feature: string, callOpts?: LatticeCallOptions): Promise<LatticeSchemaMarker> {
    return this.invoke({ op: 'markSqliteOnlyFeature', feature }, callOpts);
  }

  createAgent(input: CreateAgentInput, callOpts?: LatticeCallOptions): Promise<PersistentAgent> {
    return this.invoke({ op: 'agentCreate', input }, callOpts);
  }

  getAgent(agentId: string, callOpts?: LatticeCallOptions): Promise<PersistentAgent | undefined> {
    return this.invoke({ op: 'agentGet', agentId }, callOpts);
  }

  getAgentByHandle(handle: string, callOpts?: LatticeCallOptions): Promise<PersistentAgent | undefined> {
    return this.invoke({ op: 'agentGetByHandle', handle }, callOpts);
  }

  listAgents(filter?: { readonly status?: AgentStatus; readonly includeTombstoned?: boolean }, callOpts?: LatticeCallOptions): Promise<PersistentAgent[]> {
    return this.invoke({ op: 'agentList', filter }, callOpts);
  }

  updateAgent(agentId: string, patch: UpdateAgentPatch, callOpts?: LatticeCallOptions): Promise<PersistentAgent> {
    return this.invoke({ op: 'agentUpdate', agentId, patch }, callOpts);
  }

  pauseAgent(agentId: string, callOpts?: LatticeCallOptions): Promise<PersistentAgent> {
    return this.invoke({ op: 'agentPause', agentId }, callOpts);
  }

  resumeAgent(agentId: string, callOpts?: LatticeCallOptions): Promise<PersistentAgent> {
    return this.invoke({ op: 'agentResume', agentId }, callOpts);
  }

  archiveAgent(agentId: string, callOpts?: LatticeCallOptions): Promise<PersistentAgent> {
    return this.invoke({ op: 'agentArchive', agentId }, callOpts);
  }

  deleteAgent(agentId: string, callOpts?: LatticeCallOptions): Promise<DeleteAgentResult> {
    return this.invoke({ op: 'agentDelete', agentId }, callOpts);
  }

  createSession(input: CreateSessionInput, callOpts?: LatticeCallOptions): Promise<ManagedExecutionSession> {
    return this.invoke({ op: 'sessionCreate', input }, callOpts);
  }

  getSession(sessionId: string, callOpts?: LatticeCallOptions): Promise<ManagedExecutionSession | undefined> {
    return this.invoke({ op: 'sessionGet', sessionId }, callOpts);
  }

  listSessionsForAgent(agentId: string, filter?: { readonly activeOnly?: boolean }, callOpts?: LatticeCallOptions): Promise<ManagedExecutionSession[]> {
    return this.invoke({ op: 'sessionListForAgent', agentId, filter }, callOpts);
  }

  transitionSession(sessionId: string, patch: TransitionSessionPatch, callOpts?: LatticeCallOptions): Promise<ManagedExecutionSession> {
    return this.invoke({ op: 'sessionTransition', sessionId, patch }, callOpts);
  }

  rotateProviderSession(
    sessionId: string,
    opts?: RotateProviderSessionOptions,
    callOpts?: LatticeCallOptions,
  ): Promise<{ readonly previousSession: ManagedExecutionSession; readonly session: ManagedExecutionSession }> {
    return this.invoke({ op: 'sessionRotateProvider', sessionId, opts }, callOpts);
  }

  endSession(
    sessionId: string,
    finalState?: 'stopped' | 'failed',
    confirmation?: CustodyReleaseConfirmation,
    callOpts?: LatticeCallOptions,
  ): Promise<ManagedExecutionSession> {
    return this.invoke({ op: 'sessionEnd', sessionId, finalState, confirmation }, callOpts);
  }

  releaseCustody(sessionId: string, confirmation: CustodyReleaseConfirmation, callOpts?: LatticeCallOptions): Promise<ManagedExecutionSession> {
    return this.invoke({ op: 'sessionReleaseCustody', sessionId, confirmation }, callOpts);
  }

  enqueueOutbox(input: EnqueueOutboxInput, callOpts?: LatticeCallOptions): Promise<EnqueueOutboxResult> {
    return this.invoke({ op: 'outboxEnqueue', input }, callOpts);
  }

  claimNextOutbox(options: ClaimNextOptions, callOpts?: LatticeCallOptions): Promise<TransactionalOutboxItem | undefined> {
    return this.invoke({ op: 'outboxClaimNext', options }, callOpts);
  }

  markOutboxSubmitted(operationId: string, options: WorkerTransitionOptions, callOpts?: LatticeCallOptions): Promise<TransactionalOutboxItem> {
    return this.invoke({ op: 'outboxMarkSubmitted', operationId, options }, callOpts);
  }

  markOutboxAcknowledged(operationId: string, options: WorkerTransitionOptions, callOpts?: LatticeCallOptions): Promise<TransactionalOutboxItem> {
    return this.invoke({ op: 'outboxMarkAcknowledged', operationId, options }, callOpts);
  }

  markOutboxCompleted(operationId: string, options: WorkerTransitionOptions, callOpts?: LatticeCallOptions): Promise<TransactionalOutboxItem> {
    return this.invoke({ op: 'outboxMarkCompleted', operationId, options }, callOpts);
  }

  markOutboxFailed(operationId: string, errorMessage: string, options: WorkerTransitionOptions, callOpts?: LatticeCallOptions): Promise<TransactionalOutboxItem> {
    return this.invoke({ op: 'outboxMarkFailed', operationId, errorMessage, options }, callOpts);
  }

  markOutboxUncertain(operationId: string, reason: string, options: WorkerTransitionOptions, callOpts?: LatticeCallOptions): Promise<TransactionalOutboxItem> {
    return this.invoke({ op: 'outboxMarkUncertain', operationId, reason, options }, callOpts);
  }

  scheduleOutboxRetry(
    operationId: string,
    nextAttemptAtMs: number,
    options: WorkerTransitionOptions & { readonly reason?: string; readonly retryProof?: OutboxRetryProof },
    callOpts?: LatticeCallOptions,
  ): Promise<TransactionalOutboxItem> {
    return this.invoke({ op: 'outboxScheduleRetry', operationId, nextAttemptAtMs, options }, callOpts);
  }

  cancelOutboxScope(orderingScope: string, reason: string, nowMs?: number, callOpts?: LatticeCallOptions): Promise<CancelScopeResult> {
    return this.invoke({ op: 'outboxCancelScope', orderingScope, reason, nowMs }, callOpts);
  }

  reclaimExpiredOutboxLeases(nowMs?: number, callOpts?: LatticeCallOptions): Promise<TransactionalOutboxItem[]> {
    return this.invoke({ op: 'outboxReclaimExpiredLeases', nowMs }, callOpts);
  }

  async reconcileOutboxOnStartup(
    queryHostOperation: HostOperationQueryFn,
    options?: {
      readonly nowMs?: number;
      readonly maxAttempts?: number;
      readonly onlyExpiredSubmitting?: boolean;
      readonly stoppedScopes?: readonly string[];
      readonly paused?: boolean;
    },
    callOpts?: LatticeCallOptions,
  ): Promise<ReconciliationReport> {
    this.activeHostProbe = queryHostOperation;
    try {
      return await this.invoke({ op: 'outboxReconcileOnStartup', options }, callOpts);
    } finally {
      if (this.activeHostProbe === queryHostOperation) {
        this.activeHostProbe = undefined;
      }
    }
  }

  getOutboxOperation(operationId: string, callOpts?: LatticeCallOptions): Promise<TransactionalOutboxItem | undefined> {
    return this.invoke({ op: 'outboxGet', operationId }, callOpts);
  }

  getOutboxResult(operationId: string, callOpts?: LatticeCallOptions): Promise<OutboxCommittedResult | undefined> {
    return this.invoke({ op: 'outboxGetResult', operationId }, callOpts);
  }

  listExecutionEvents(operationId: string, callOpts?: LatticeCallOptions): Promise<PersistedExecutionEvent[]> {
    return this.invoke({ op: 'outboxListEvents', operationId }, callOpts);
  }

  listUncertainOutbox(callOpts?: LatticeCallOptions): Promise<TransactionalOutboxItem[]> {
    return this.invoke({ op: 'outboxListUncertain' }, callOpts);
  }

  listOutboxByScope(orderingScope: string, callOpts?: LatticeCallOptions): Promise<TransactionalOutboxItem[]> {
    return this.invoke({ op: 'outboxListByScope', orderingScope }, callOpts);
  }

  shadowImport(dataDir?: string, callOpts?: LatticeCallOptions & { readonly sqliteAuthoritative?: boolean }): Promise<ShadowImportSummary> {
    return this.invoke({ op: 'shadowImport', dataDir, sqliteAuthoritative: callOpts?.sqliteAuthoritative }, callOpts);
  }

  shadowMirrorRooms(
    snapshot: ConversationShadowSnapshot,
    sourcePath?: string,
    callOpts?: LatticeCallOptions,
  ): Promise<{ readonly mirrored: boolean; readonly status: 'completed' | 'skipped'; readonly sourceSha256: string }> {
    return this.invoke({ op: 'shadowMirrorRooms', snapshot, sourcePath }, callOpts);
  }

  dualRead(callOpts?: LatticeCallOptions): Promise<DualReadSnapshot> {
    return this.invoke({ op: 'dualRead' }, callOpts);
  }

  /** Test-only stall probe (requires `allowTestSlowOp: true` at `open()`). */
  debugSleepMs(ms: number, callOpts?: LatticeCallOptions): Promise<{ readonly sleptMs: number }> {
    return this.invoke({ op: 'debugSleepMs', ms }, callOpts);
  }

  async close(timeoutMs = 5000): Promise<void> {
    if (this.exited) {
      this.closing = true;
      return;
    }
    this.closing = true;
    try {
      await this.invoke({ op: 'close' }, { timeoutMs }, true);
    } catch {
      // Force termination if worker failed to acknowledge close within timeout.
    } finally {
      for (const [id, entry] of this.pending) {
        this.pending.delete(id);
        clearTimeout(entry.timer);
        if (entry.timedOut) {
          this.activeTimedOutCount = Math.max(0, this.activeTimedOutCount - 1);
        } else {
          entry.reject(new LatticeClientError('CLOSED', 'LatticeDbClient closed'));
        }
      }
      this.exited = true;
      try { await this.worker.terminate(); } catch {}
    }
  }
}
