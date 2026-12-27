import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  HeadlessHostArtifactTransferSpec,
  HeadlessHostCapabilities,
  HeadlessHostStatusSummary,
} from '../../shared/native-architecture-contracts.js';
import {
  ArtifactIdSchema,
  assertAllowedBackend,
  Sha256HexSchema,
  type AllowedBackend,
} from '../../shared/runtime-contract-v2.js';
import {
  assertAllowedTaskEnv,
  assertNoAmbientSecretForwarding,
  assertPathWithinAllowedRoots,
  assertSafeRelativeArtifactPath,
  type AllowedRootsOptions,
  type MountForwardingSpec,
} from './allowlist.js';
import { HeadlessHostRegistryError, type HeadlessHostRegistry } from './pairing.js';
import type { VerifiedTaskProcessIdentity } from './process-custody.js';

export const EXECUTION_HOST_PROTOCOL_VERSION = 1 as const;
export const DEFAULT_MAX_ARTIFACT_BYTES = 16 * 1024 * 1024;

export type HeadlessExecutionHostErrorCode =
  | 'UNSUPPORTED_BACKEND'
  | 'INVALID_OPERATION'
  | 'DUPLICATE_OPERATION'
  | 'OPERATION_NOT_FOUND'
  | 'TOKEN_HOST_MISMATCH'
  | 'STALE_FENCING_EPOCH'
  | 'FENCING_EPOCH_MISMATCH'
  | 'HOST_UNCERTAIN_UNREACHABLE'
  | 'ARTIFACT_TOO_LARGE'
  | 'ARTIFACT_SIZE_MISMATCH'
  | 'ARTIFACT_DIGEST_MISMATCH'
  | 'ARTIFACT_INVALID_SPEC'
  | 'ARTIFACT_ID_CONFLICT';

export class HeadlessExecutionHostError extends Error {
  readonly code: HeadlessExecutionHostErrorCode;

  constructor(code: HeadlessExecutionHostErrorCode, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'HeadlessExecutionHostError';
    this.code = code;
  }
}

export type HeadlessOperationEventType =
  | 'accepted'
  | 'started'
  | 'stdout'
  | 'stderr'
  | 'progress'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'termination_uncertain';

export type HeadlessOperationState =
  | 'submitting'
  | 'accepted'
  | 'starting'
  | 'running'
  | 'completed'
  | 'failed'
  | 'stopped'
  | 'termination_uncertain'
  | 'uncertain_unreachable'
  | 'not_received';

export type HeadlessArtifactKind = 'diff_snapshot' | 'log_spool' | 'report' | 'bundle' | 'media' | 'binary';

export interface HeadlessOperationJournalEvent {
  readonly operationId: string;
  readonly seq: number;
  readonly at: string;
  readonly type: HeadlessOperationEventType;
  readonly payload?: unknown;
}

export interface HeadlessSubmitOperationRequest {
  readonly operationId: string;
  readonly orderingScope: string;
  readonly hostId: string;
  readonly sessionToken: string;
  readonly fencingEpoch: number;
  readonly provider: AllowedBackend | string;
  readonly worktreePath: string;
  readonly cwd?: string;
  readonly mutating?: boolean;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly mounts?: readonly (string | MountForwardingSpec)[];
  readonly payload?: unknown;
  /** Coordinator uses `'submitting'` to write durable intent BEFORE sending remote HTTP request. */
  readonly initialState?: 'submitting' | 'running';
  readonly remoteBootId?: string;
  readonly hostInstanceId?: string;
}

export interface HeadlessOperationRecord {
  readonly operationId: string;
  readonly orderingScope: string;
  readonly hostId: string;
  readonly provider: AllowedBackend;
  readonly worktreePath: string;
  readonly cwd: string;
  readonly fencingEpoch: number;
  readonly mutating: boolean;
  readonly state: HeadlessOperationState;
  readonly lastSeq: number;
  readonly events: readonly HeadlessOperationJournalEvent[];
  readonly error?: string;
  readonly remoteBootId?: string;
  readonly hostInstanceId?: string;
  readonly processIdentity?: VerifiedTaskProcessIdentity;
  readonly createdAt: string;
  readonly updatedAt: string;
}

export interface RemoteOperationQueryResult {
  readonly status: 'not_received' | 'starting' | 'running' | 'completed' | 'failed' | 'stopped' | 'termination_uncertain' | 'unknown';
  readonly hostId?: string;
  readonly events?: readonly HeadlessOperationJournalEvent[];
  readonly error?: string;
  readonly bootId?: string;
  readonly hostInstanceId?: string;
  readonly fencingEpoch?: number;
  readonly durableReceiptKnown?: boolean;
  readonly processIdentity?: VerifiedTaskProcessIdentity;
}

export interface OperationRevocationEvidence {
  readonly operationId: string;
  readonly terminationStatus: 'confirmed_stopped' | 'termination_uncertain';
  readonly verified: boolean;
  readonly reason?: string;
  readonly processIdentity?: VerifiedTaskProcessIdentity;
}

export interface RemoteAcceptedConfirmation {
  readonly state: HeadlessOperationState;
  readonly events?: readonly HeadlessOperationJournalEvent[];
  readonly error?: string;
  readonly bootId?: string;
  readonly hostInstanceId?: string;
  readonly processIdentity?: VerifiedTaskProcessIdentity;
}

export type RemoteOperationQueryFn = (
  operationId: string,
  afterSeq: number,
) => Promise<RemoteOperationQueryResult> | RemoteOperationQueryResult;

export interface MarkUnreachableResult {
  readonly hostId: string;
  readonly transitionedOperationIds: readonly string[];
}

export interface HostReconnectReconciliationResult {
  readonly hostId: string;
  readonly reconciledCount: number;
  readonly replayedEventCount: number;
  readonly resolvedNotReceivedIds: readonly string[];
  readonly stillUncertainIds: readonly string[];
  readonly hostOnline: boolean;
}

export interface StageArtifactInput {
  readonly artifactId?: string;
  readonly relativePath: string;
  readonly bytes: Buffer | Uint8Array;
  readonly mediaType: string;
  readonly kind?: HeadlessArtifactKind;
  readonly projectId?: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly producerSessionId?: string;
}

export interface StagedHeadlessArtifact {
  readonly spec: HeadlessHostArtifactTransferSpec;
  readonly bytes: Buffer;
  readonly kind: HeadlessArtifactKind;
  readonly projectId?: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly producerSessionId?: string;
}

export interface VerifyAndStoreArtifactInput {
  readonly spec: HeadlessHostArtifactTransferSpec;
  readonly bytes: Buffer | Uint8Array;
  readonly kind?: HeadlessArtifactKind;
  readonly projectId?: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly producerSessionId?: string;
  readonly sessionToken?: string;
  readonly hostId?: string;
}

export interface StoredHeadlessArtifact {
  readonly artifactId: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly mediaType: string;
  readonly relativePath: string;
  readonly kind: HeadlessArtifactKind;
  readonly storedPath: string;
  readonly createdAt: string;
}

/**
 * Transport-agnostic worker protocol interface for local/loopback execution host stand-ins (`ExecutionHostProtocolV1`).
 */
export interface ExecutionHostWorkerV1 {
  readonly protocolVersion: typeof EXECUTION_HOST_PROTOCOL_VERSION;
  readonly bootId?: string;
  onDispatch?(op: HeadlessOperationRecord, payload?: unknown): void;
  queryOperation(operationId: string, afterSeq: number): Promise<RemoteOperationQueryResult> | RemoteOperationQueryResult;
}

/**
 * Transport-agnostic coordinator/worker contract (`ExecutionHostProtocolV1`).
 */
export interface ExecutionHostProtocolV1 {
  readonly protocolVersion: typeof EXECUTION_HOST_PROTOCOL_VERSION;
  getCapabilities(allowedRoots?: readonly string[]): HeadlessHostCapabilities;
  submitOperation(request: HeadlessSubmitOperationRequest): HeadlessOperationRecord;
  getOperation(operationId: string): HeadlessOperationRecord | undefined;
  appendOperationEvent(operationId: string, type: HeadlessOperationEventType, payload?: unknown): HeadlessOperationJournalEvent;
  markUnreachable(hostId: string, reason?: string): MarkUnreachableResult;
  reconcileOnReconnect(hostId: string, queryRemoteOperation: RemoteOperationQueryFn): Promise<HostReconnectReconciliationResult>;
  stageArtifact(input: StageArtifactInput): StagedHeadlessArtifact;
  verifyAndStoreArtifact(input: VerifyAndStoreArtifactInput): StoredHeadlessArtifact;
  getStatusSummary(options?: { readonly enabled?: boolean }): HeadlessHostStatusSummary;
}

export interface HeadlessExecutionHostOptions {
  readonly registry: HeadlessHostRegistry;
  readonly artifactStoreDir?: string;
  readonly maxArtifactBytes?: number;
  readonly allowlistOptions?: AllowedRootsOptions;
  readonly requiredExecuteScope?: string;
  readonly requiredArtifactScope?: string;
  readonly worker?: ExecutionHostWorkerV1;
  readonly now?: () => Date;
}

interface MutableOperationRecord {
  readonly operationId: string;
  readonly orderingScope: string;
  readonly hostId: string;
  readonly provider: AllowedBackend;
  readonly worktreePath: string;
  readonly cwd: string;
  readonly fencingEpoch: number;
  readonly mutating: boolean;
  state: HeadlessOperationState;
  lastSeq: number;
  readonly events: HeadlessOperationJournalEvent[];
  error?: string;
  remoteBootId?: string;
  hostInstanceId?: string;
  processIdentity?: VerifiedTaskProcessIdentity;
  acknowledgedAt?: string;
  readonly createdAt: string;
  updatedAt: string;
}

interface PersistedOutboxPayload {
  readonly headlessHostOp: true;
  readonly hostId: string;
  readonly provider: AllowedBackend;
  readonly worktreePath: string;
  readonly cwd: string;
  readonly mutating: boolean;
  readonly headlessState: HeadlessOperationState;
  readonly remoteBootId?: string;
  readonly hostInstanceId?: string;
  readonly processIdentity?: VerifiedTaskProcessIdentity;
}

interface OutboxDbRow {
  readonly operation_id: string;
  readonly ordering_scope: string;
  readonly fencing_epoch: number;
  readonly state: string;
  readonly requires_conservative_reconciliation: number;
  readonly lease_owner: string | null;
  readonly payload_json: string;
  readonly error: string | null;
  readonly acknowledged_at: string | null;
  readonly created_at: string;
  readonly updated_at: string;
}

interface OutboxResultDbRow {
  readonly operation_id: string;
  readonly result_json: string;
}

interface ExecutionEventDbRow {
  readonly operation_id: string;
  readonly seq: number;
  readonly event_type: string;
  readonly payload_json: string;
  readonly recorded_at: string;
}

const VALID_ARTIFACT_KINDS = new Set<HeadlessArtifactKind>([
  'diff_snapshot',
  'log_spool',
  'report',
  'bundle',
  'media',
  'binary',
]);

const VALID_EVENT_TYPES = new Set<HeadlessOperationEventType>([
  'accepted',
  'started',
  'stdout',
  'stderr',
  'progress',
  'completed',
  'failed',
  'stopped',
  'termination_uncertain',
]);

const VALID_OPERATION_STATES = new Set<HeadlessOperationState>([
  'submitting',
  'accepted',
  'starting',
  'running',
  'completed',
  'failed',
  'stopped',
  'termination_uncertain',
  'uncertain_unreachable',
  'not_received',
]);

function fail(code: HeadlessExecutionHostErrorCode, message: string, cause?: unknown): never {
  throw new HeadlessExecutionHostError(code, message, cause);
}

function sha256Hex(bytes: Buffer | Uint8Array): string {
  return crypto.createHash('sha256').update(bytes).digest('hex');
}

function isBlockingUncertainState(state: HeadlessOperationState): boolean {
  return state === 'uncertain_unreachable' || state === 'termination_uncertain';
}

function isConfirmedTerminalState(state: HeadlessOperationState): boolean {
  return state === 'completed' || state === 'failed' || state === 'stopped';
}

function isActiveInFlightState(state: HeadlessOperationState): boolean {
  return state === 'submitting' || state === 'accepted' || state === 'starting' || state === 'running';
}

function toOutboxState(state: HeadlessOperationState): 'submitting' | 'submitted' | 'acknowledged' | 'completed' | 'failed' | 'cancelled' | 'uncertain' {
  switch (state) {
    case 'submitting':
      return 'submitting';
    case 'accepted':
    case 'starting':
      return 'submitted';
    case 'running':
      return 'acknowledged';
    case 'completed':
      return 'completed';
    case 'failed':
      return 'failed';
    case 'stopped':
    case 'not_received':
      return 'cancelled';
    case 'uncertain_unreachable':
    case 'termination_uncertain':
      return 'uncertain';
  }
}

function shouldCommitOutboxResult(state: HeadlessOperationState): boolean {
  return state === 'completed'
    || state === 'failed'
    || state === 'stopped'
    || state === 'not_received'
    || state === 'uncertain_unreachable'
    || state === 'termination_uncertain';
}

function cloneOperation(op: MutableOperationRecord): HeadlessOperationRecord {
  return {
    operationId: op.operationId,
    orderingScope: op.orderingScope,
    hostId: op.hostId,
    provider: op.provider,
    worktreePath: op.worktreePath,
    cwd: op.cwd,
    fencingEpoch: op.fencingEpoch,
    mutating: op.mutating,
    state: op.state,
    lastSeq: op.lastSeq,
    events: op.events.map((e) => ({ ...e })),
    ...(op.error ? { error: op.error } : {}),
    ...(op.remoteBootId ? { remoteBootId: op.remoteBootId } : {}),
    ...(op.hostInstanceId ? { hostInstanceId: op.hostInstanceId } : {}),
    ...(op.processIdentity ? { processIdentity: { ...op.processIdentity } } : {}),
    createdAt: op.createdAt,
    updatedAt: op.updatedAt,
  };
}

function stateFromEventType(type: HeadlessOperationEventType, current: HeadlessOperationState): HeadlessOperationState {
  if (isConfirmedTerminalState(current)) return current;
  if (type === 'completed') return 'completed';
  if (type === 'failed') return 'failed';
  if (type === 'stopped') return 'stopped';
  if (type === 'termination_uncertain') return 'termination_uncertain';
  if (current === 'termination_uncertain') return current;
  if (type === 'started' || type === 'stdout' || type === 'stderr' || type === 'progress') return 'running';
  return current;
}

function safeParseJson(raw: string): unknown {
  try {
    return JSON.parse(raw);
  } catch {
    return undefined;
  }
}

/**
 * In-process local/loopback worker implementing `ExecutionHostWorkerV1` for deterministic testing
 * of monotonic journal buffering across simulated network partitions and reconnect replay.
 */
export class LoopbackExecutionWorker implements ExecutionHostWorkerV1 {
  readonly protocolVersion = EXECUTION_HOST_PROTOCOL_VERSION;
  readonly bootId: string;
  private readonly now: () => Date;
  private readonly states = new Map<string, {
    status: RemoteOperationQueryResult['status'];
    events: HeadlessOperationJournalEvent[];
    error?: string;
  }>();

  constructor(options: { readonly now?: () => Date; readonly bootId?: string } = {}) {
    this.now = options.now ?? (() => new Date());
    this.bootId = options.bootId ?? `boot_worker_${crypto.randomBytes(6).toString('hex')}`;
  }

  onDispatch(op: HeadlessOperationRecord): void {
    this.states.set(op.operationId, {
      status: 'running',
      events: op.events.map((e) => ({ ...e })),
    });
  }

  recordWorkerEvent(operationId: string, type: HeadlessOperationEventType, payload?: unknown, error?: string): HeadlessOperationJournalEvent {
    let entry = this.states.get(operationId);
    if (!entry) {
      entry = { status: 'running', events: [] };
      this.states.set(operationId, entry);
    }
    const nextSeq = (entry.events.at(-1)?.seq ?? 0) + 1;
    const evt: HeadlessOperationJournalEvent = {
      operationId,
      seq: nextSeq,
      at: this.now().toISOString(),
      type,
      ...(payload !== undefined ? { payload } : {}),
    };
    entry.events.push(evt);
    if (type === 'completed') entry.status = 'completed';
    else if (type === 'failed') {
      entry.status = 'failed';
      if (error) entry.error = error;
    } else if (type === 'stopped') {
      entry.status = 'stopped';
      if (error) entry.error = error;
    } else if (type === 'termination_uncertain') {
      entry.status = 'termination_uncertain';
      if (error) entry.error = error;
    } else {
      entry.status = 'running';
    }
    return evt;
  }

  markNotReceived(operationId: string): void {
    this.states.set(operationId, { status: 'not_received', events: [] });
  }

  queryOperation(operationId: string, afterSeq: number): RemoteOperationQueryResult {
    const entry = this.states.get(operationId);
    if (!entry) {
      return { status: 'not_received', events: [], bootId: this.bootId, durableReceiptKnown: true };
    }
    return {
      status: entry.status,
      events: entry.events.filter((e) => e.seq > afterSeq).map((e) => ({ ...e })),
      ...(entry.error ? { error: entry.error } : {}),
      bootId: this.bootId,
      durableReceiptKnown: true,
    };
  }
}

/**
 * WP-6 local/loopback headless execution host coordinator/worker runtime.
 * Persists durable operation intents, outcomes, fences, and monotonic journal events in existing
 * SQLite `outbox`, `outbox_results`, and `execution_events` tables (ZERO new DDL, NEVER storing
 * plaintext bearer tokens!), and rehydrates active/uncertain state cleanly across restarts.
 */
export class HeadlessExecutionHost implements ExecutionHostProtocolV1 {
  readonly protocolVersion = EXECUTION_HOST_PROTOCOL_VERSION;
  readonly registry: HeadlessHostRegistry;
  readonly artifactStoreDir: string;
  readonly maxArtifactBytes: number;

  private readonly allowlistOptions: AllowedRootsOptions | undefined;
  private readonly requiredExecuteScope: string;
  private readonly requiredArtifactScope: string;
  private readonly worker: ExecutionHostWorkerV1 | undefined;
  private readonly now: () => Date;

  private readonly operations = new Map<string, MutableOperationRecord>();
  private readonly unreachableHosts = new Set<string>();
  private readonly highestObservedHostEpoch = new Map<string, number>();

  constructor(options: HeadlessExecutionHostOptions) {
    this.registry = options.registry;
    this.artifactStoreDir = options.artifactStoreDir
      ? path.resolve(options.artifactStoreDir)
      : path.join(options.registry.db.dataDir, 'lattice', 'headless-artifacts');
    this.maxArtifactBytes = options.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
    if (!Number.isInteger(this.maxArtifactBytes) || this.maxArtifactBytes < 1) {
      fail('ARTIFACT_INVALID_SPEC', `maxArtifactBytes must be a positive integer; received ${String(options.maxArtifactBytes)}`);
    }
    this.allowlistOptions = options.allowlistOptions;
    this.requiredExecuteScope = options.requiredExecuteScope ?? 'execute';
    this.requiredArtifactScope = options.requiredArtifactScope ?? 'artifact';
    this.worker = options.worker;
    this.now = options.now ?? (() => new Date());

    this.rehydrateFromDb();
  }

  private persistOperationSync(op: MutableOperationRecord, newEvents: readonly HeadlessOperationJournalEvent[] = []): void {
    const outboxPayload: PersistedOutboxPayload = {
      headlessHostOp: true,
      hostId: op.hostId,
      provider: op.provider,
      worktreePath: op.worktreePath,
      cwd: op.cwd,
      mutating: op.mutating,
      headlessState: op.state,
      ...(op.remoteBootId ? { remoteBootId: op.remoteBootId } : {}),
      ...(op.hostInstanceId ? { hostInstanceId: op.hostInstanceId } : {}),
      ...(op.processIdentity ? { processIdentity: { ...op.processIdentity } } : {}),
    };
    const outboxState = toOutboxState(op.state);
    const payloadJson = JSON.stringify(outboxPayload);

    this.registry.db.transaction((raw) => {
      raw.prepare(
        `INSERT INTO outbox(
           operation_id, ordering_scope, fencing_epoch, kind, state,
           requires_conservative_reconciliation, lease_owner, lease_until,
           attempts, next_attempt_at, payload_json, error, acknowledged_at, created_at, updated_at
         ) VALUES (?, ?, ?, 'task_dispatch', ?, ?, ?, NULL, 1, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(operation_id) DO UPDATE SET
           ordering_scope = excluded.ordering_scope,
           fencing_epoch = excluded.fencing_epoch,
           state = excluded.state,
           requires_conservative_reconciliation = excluded.requires_conservative_reconciliation,
           lease_owner = excluded.lease_owner,
           payload_json = excluded.payload_json,
           error = excluded.error,
           acknowledged_at = COALESCE(excluded.acknowledged_at, outbox.acknowledged_at),
           updated_at = excluded.updated_at`,
      ).run(
        op.operationId,
        op.orderingScope,
        op.fencingEpoch,
        outboxState,
        op.mutating ? 1 : 0,
        op.hostId,
        op.updatedAt,
        payloadJson,
        op.error ?? null,
        op.acknowledgedAt ?? null,
        op.createdAt,
        op.updatedAt,
      );

      if (newEvents.length > 0) {
        const insertEvent = raw.prepare(
          `INSERT OR IGNORE INTO execution_events(
             operation_id, ordering_scope, seq, event_type, payload_json, recorded_at
           ) VALUES (?, ?, ?, ?, ?, ?)`,
        );
        for (const evt of newEvents) {
          insertEvent.run(
            op.operationId,
            op.orderingScope,
            evt.seq,
            evt.type,
            JSON.stringify(evt.payload ?? null),
            evt.at,
          );
        }
      }

      if (shouldCommitOutboxResult(op.state)) {
        const resultPayload = {
          headlessHostOp: true,
          hostId: op.hostId,
          state: op.state,
          fencingEpoch: op.fencingEpoch,
          lastSeq: op.lastSeq,
          ...(op.remoteBootId ? { remoteBootId: op.remoteBootId } : {}),
          ...(op.hostInstanceId ? { hostInstanceId: op.hostInstanceId } : {}),
          ...(op.processIdentity ? { processIdentity: { ...op.processIdentity } } : {}),
          ...(op.error ? { error: op.error } : {}),
        };
        raw.prepare(
          `INSERT INTO outbox_results(operation_id, ordering_scope, fencing_epoch, result_json, committed_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(operation_id) DO UPDATE SET
             fencing_epoch = excluded.fencing_epoch,
             result_json = excluded.result_json,
             committed_at = excluded.committed_at`,
        ).run(
          op.operationId,
          op.orderingScope,
          op.fencingEpoch,
          JSON.stringify(resultPayload),
          op.updatedAt,
        );
      }
    });
  }

  private rehydrateFromDb(): void {
    const pairings = this.registry.listPairings();
    const revokedHosts = new Set<string>();
    for (const p of pairings) {
      this.highestObservedHostEpoch.set(p.hostId, Math.max(this.highestObservedHostEpoch.get(p.hostId) ?? 1, p.fencingEpoch));
      if (p.status === 'revoked') {
        revokedHosts.add(p.hostId);
      }
    }

    const hostRows = this.registry.db.rawDb.prepare(
      'SELECT id, status FROM execution_hosts',
    ).all() as unknown as Array<{ id: string; status: string }>;
    for (const h of hostRows) {
      if (h.status === 'offline') {
        this.unreachableHosts.add(h.id);
      }
    }

    const rows = this.registry.db.rawDb.prepare(
      `SELECT operation_id, ordering_scope, fencing_epoch, state, requires_conservative_reconciliation,
              lease_owner, payload_json, error, acknowledged_at, created_at, updated_at
       FROM outbox
       WHERE kind = 'task_dispatch'
       ORDER BY created_at ASC, operation_id ASC`,
    ).all() as unknown as OutboxDbRow[];

    if (rows.length === 0) return;

    const resultRows = this.registry.db.rawDb.prepare(
      'SELECT operation_id, result_json FROM outbox_results',
    ).all() as unknown as OutboxResultDbRow[];
    const resultByOp = new Map<string, Record<string, unknown>>();
    for (const r of resultRows) {
      const parsed = safeParseJson(r.result_json);
      if (parsed && typeof parsed === 'object') {
        resultByOp.set(r.operation_id, parsed as Record<string, unknown>);
      }
    }

    const eventRows = this.registry.db.rawDb.prepare(
      `SELECT operation_id, seq, event_type, payload_json, recorded_at
       FROM execution_events
       ORDER BY operation_id ASC, seq ASC`,
    ).all() as unknown as ExecutionEventDbRow[];
    const eventsByOp = new Map<string, HeadlessOperationJournalEvent[]>();
    for (const e of eventRows) {
      if (!VALID_EVENT_TYPES.has(e.event_type as HeadlessOperationEventType)) continue;
      const list = eventsByOp.get(e.operation_id) ?? [];
      const payload = safeParseJson(e.payload_json);
      list.push({
        operationId: e.operation_id,
        seq: Number(e.seq),
        at: e.recorded_at,
        type: e.event_type as HeadlessOperationEventType,
        ...(payload !== null && payload !== undefined ? { payload } : {}),
      });
      eventsByOp.set(e.operation_id, list);
    }

    const nowIso = this.now().toISOString();
    const toPersistAfterRestart: MutableOperationRecord[] = [];

    for (const row of rows) {
      const parsed = safeParseJson(row.payload_json);
      if (!parsed || typeof parsed !== 'object') continue;
      const rec = parsed as Partial<PersistedOutboxPayload>;
      if (rec.headlessHostOp !== true || typeof rec.hostId !== 'string' || typeof rec.worktreePath !== 'string') {
        continue;
      }

      const committed = resultByOp.get(row.operation_id);
      const rawState = (typeof committed?.state === 'string' ? committed.state : rec.headlessState) as HeadlessOperationState | undefined;
      let state: HeadlessOperationState = rawState && VALID_OPERATION_STATES.has(rawState)
        ? rawState
        : 'uncertain_unreachable';

      const events = eventsByOp.get(row.operation_id) ?? [];
      const lastSeq = events.at(-1)?.seq ?? (typeof committed?.lastSeq === 'number' ? committed.lastSeq : 0);
      const processIdentity = (committed?.processIdentity ?? rec.processIdentity) as VerifiedTaskProcessIdentity | undefined;
      const remoteBootId = (typeof committed?.remoteBootId === 'string' ? committed.remoteBootId : rec.remoteBootId);
      const hostInstanceId = (typeof committed?.hostInstanceId === 'string' ? committed.hostInstanceId : rec.hostInstanceId);
      let error = row.error ?? (typeof committed?.error === 'string' ? committed.error : undefined);
      let updatedAt = row.updated_at;
      let mutatedOnRestart = false;

      // Conservative crash/restart recovery: any operation still in flight when the coordinator stopped
      // MUST transition to `uncertain_unreachable` until reconciled with the remote host.
      if (isActiveInFlightState(state)) {
        state = 'uncertain_unreachable';
        error = error ?? 'Coordinator restarted while operation was in flight; reconcile before retrying.';
        updatedAt = nowIso;
        mutatedOnRestart = true;
        if (!revokedHosts.has(rec.hostId)) {
          this.unreachableHosts.add(rec.hostId);
        }
      } else if (state === 'uncertain_unreachable' && !revokedHosts.has(rec.hostId)) {
        this.unreachableHosts.add(rec.hostId);
      }

      const epoch = Number(row.fencing_epoch);
      this.highestObservedHostEpoch.set(rec.hostId, Math.max(this.highestObservedHostEpoch.get(rec.hostId) ?? 1, epoch));

      const op: MutableOperationRecord = {
        operationId: row.operation_id,
        orderingScope: row.ordering_scope,
        hostId: rec.hostId,
        provider: rec.provider ?? 'claude',
        worktreePath: rec.worktreePath,
        cwd: rec.cwd ?? rec.worktreePath,
        fencingEpoch: epoch,
        mutating: rec.mutating !== false,
        state,
        lastSeq,
        events,
        ...(error ? { error } : {}),
        ...(remoteBootId ? { remoteBootId } : {}),
        ...(hostInstanceId ? { hostInstanceId } : {}),
        ...(processIdentity ? { processIdentity: { ...processIdentity } } : {}),
        ...(row.acknowledged_at ? { acknowledgedAt: row.acknowledged_at } : {}),
        createdAt: row.created_at,
        updatedAt,
      };
      this.operations.set(op.operationId, op);
      if (mutatedOnRestart) {
        toPersistAfterRestart.push(op);
      }
    }

    for (const op of toPersistAfterRestart) {
      this.persistOperationSync(op);
      if (!revokedHosts.has(op.hostId)) {
        try {
          this.registry.markHostStatus(op.hostId, 'offline');
        } catch {
          // Host may be revoked or missing in synthetic test DBs.
        }
      }
    }
  }

  isHostUnreachable(hostId: string): boolean {
    return this.unreachableHosts.has(hostId);
  }

  getCapabilities(allowedRoots: readonly string[] = []): HeadlessHostCapabilities {
    const platform: 'win32' | 'darwin' | 'linux' = process.platform === 'win32'
      ? 'win32'
      : process.platform === 'darwin'
        ? 'darwin'
        : 'linux';
    return {
      protocolVersion: 1,
      platform,
      // Truthful: scoped stand-in execution only; no real provider CLIs are executed on headless host.
      providers: [],
      supportsWorktrees: true,
      supportsJobCustody: true,
      allowedRoots: [...allowedRoots],
    };
  }

  submitOperation(request: HeadlessSubmitOperationRequest): HeadlessOperationRecord {
    const operationId = typeof request.operationId === 'string' ? request.operationId.trim() : '';
    const orderingScope = typeof request.orderingScope === 'string' ? request.orderingScope.trim() : '';
    if (!operationId || !orderingScope) {
      fail('INVALID_OPERATION', 'operationId and orderingScope must be non-empty strings.');
    }

    let provider: AllowedBackend;
    try {
      provider = assertAllowedBackend(request.provider, 'provider');
    } catch (err) {
      fail('UNSUPPORTED_BACKEND', `Headless execution host refused unsupported or retired provider: ${String(request.provider)}`, err);
    }

    // Refuse any ambient vault/SSH/SecretStore/credential env or mount forwarding and enforce strict task env allowlist (Orion §19).
    assertNoAmbientSecretForwarding({
      env: request.env,
      mounts: request.mounts,
      vaultPaths: this.allowlistOptions?.vaultPaths,
      homeDir: this.allowlistOptions?.homeDir,
    });
    assertAllowedTaskEnv(request.env, this.allowlistOptions);

    // Verify hashed capability token, scope, expiry, revocation, and token fencing epoch.
    const verifiedToken = this.registry.verifySessionToken(request.sessionToken, this.requiredExecuteScope);
    if (verifiedToken.hostId !== request.hostId) {
      fail('TOKEN_HOST_MISMATCH', `Session capability token belongs to host ${verifiedToken.hostId}, not ${request.hostId}.`);
    }

    // Enforce monotonic fencing epoch against both host pairing epoch and highest seen epoch.
    if (!Number.isInteger(request.fencingEpoch) || request.fencingEpoch < 1) {
      fail('STALE_FENCING_EPOCH', `Invalid fencing epoch: ${String(request.fencingEpoch)}`);
    }
    const observedHigh = Math.max(verifiedToken.fencingEpoch, this.highestObservedHostEpoch.get(request.hostId) ?? 1);
    if (request.fencingEpoch < observedHigh) {
      fail(
        'STALE_FENCING_EPOCH',
        `Rejected stale fencing epoch ${request.fencingEpoch} for host ${request.hostId} (current epoch is ${observedHigh}).`,
      );
    }
    if (request.fencingEpoch > verifiedToken.fencingEpoch) {
      fail(
        'FENCING_EPOCH_MISMATCH',
        `Request fencing epoch ${request.fencingEpoch} exceeds host ${request.hostId} active epoch ${verifiedToken.fencingEpoch}.`,
      );
    }
    this.highestObservedHostEpoch.set(request.hostId, observedHigh);

    // Enforce root allowlist on BOTH worktreePath and cwd using the target host's platform semantics
    // (cross-platform Windows <-> Linux/POSIX normalization without assuming local existence).
    const remotePlatform = verifiedToken.remotePlatform ?? this.registry.getHostPlatform(request.hostId);
    const effectiveAllowlistOpts: AllowedRootsOptions | undefined = remotePlatform
      ? { ...this.allowlistOptions, remotePlatform }
      : this.allowlistOptions;
    const safeWorktreePath = assertPathWithinAllowedRoots(request.worktreePath, verifiedToken.allowedRoots, effectiveAllowlistOpts);
    const safeCwd = assertPathWithinAllowedRoots(request.cwd ?? request.worktreePath, verifiedToken.allowedRoots, effectiveAllowlistOpts);

    const mutating = request.mutating !== false;

    // Partition & conservative safety: refuse dispatch to an unreachable host AND refuse blind mutating reassignment
    // on any orderingScope that still has an `uncertain_unreachable` or `termination_uncertain` operation on any host!
    if (this.unreachableHosts.has(request.hostId)) {
      fail(
        'HOST_UNCERTAIN_UNREACHABLE',
        `Host ${request.hostId} is currently unreachable; reconcile on reconnect before dispatching ${operationId}.`,
      );
    }

    const existing = this.operations.get(operationId);
    if (existing) {
      if (isBlockingUncertainState(existing.state)) {
        fail(
          'HOST_UNCERTAIN_UNREACHABLE',
          `Operation ${operationId} is ${existing.state} on host ${existing.hostId}; reconcile before retrying.`,
        );
      }
      if (existing.state !== 'not_received') {
        fail('DUPLICATE_OPERATION', `Operation ${operationId} already exists in state ${existing.state}.`);
      }
    }

    if (mutating) {
      for (const op of this.operations.values()) {
        if (op.orderingScope === orderingScope && isBlockingUncertainState(op.state)) {
          fail(
            'HOST_UNCERTAIN_UNREACHABLE',
            `Refusing blind mutating reassignment for orderingScope "${orderingScope}": operation ${op.operationId} on host ${op.hostId} is ${op.state} until reconciled.`,
          );
        }
      }
    }

    const nowIso = this.now().toISOString();
    const initialState = request.initialState ?? 'running';
    const acceptedEvent: HeadlessOperationJournalEvent = {
      operationId,
      seq: 1,
      at: nowIso,
      type: 'accepted',
      payload: { hostId: request.hostId, provider, fencingEpoch: request.fencingEpoch },
    };

    const initialEvents: HeadlessOperationJournalEvent[] = [acceptedEvent];
    if (initialState === 'running') {
      initialEvents.push({
        operationId,
        seq: 2,
        at: nowIso,
        type: 'started',
        payload: { worktreePath: safeWorktreePath, cwd: safeCwd },
      });
    }

    const remoteBootId = request.remoteBootId ?? this.worker?.bootId;
    const record: MutableOperationRecord = {
      operationId,
      orderingScope,
      hostId: request.hostId,
      provider,
      worktreePath: safeWorktreePath,
      cwd: safeCwd,
      fencingEpoch: request.fencingEpoch,
      mutating,
      state: initialState,
      lastSeq: initialEvents.at(-1)!.seq,
      events: initialEvents,
      ...(remoteBootId ? { remoteBootId } : {}),
      ...(request.hostInstanceId ? { hostInstanceId: request.hostInstanceId } : {}),
      ...(initialState === 'running' ? { acknowledgedAt: nowIso } : {}),
      createdAt: nowIso,
      updatedAt: nowIso,
    };

    // Persist durable intent (and events) BEFORE returning or dispatching to remote transport!
    if (existing?.state === 'not_received') {
      this.registry.db.transaction((raw) => {
        raw.prepare('DELETE FROM outbox_results WHERE operation_id = ?').run(operationId);
        raw.prepare('DELETE FROM execution_events WHERE operation_id = ?').run(operationId);
      });
    }
    this.persistOperationSync(record, initialEvents);
    this.operations.set(operationId, record);

    const snapshot = cloneOperation(record);
    if (initialState === 'running') {
      this.worker?.onDispatch?.(snapshot, request.payload);
    }
    return snapshot;
  }

  confirmRemoteOperationAccepted(operationId: string, remote: RemoteAcceptedConfirmation): HeadlessOperationRecord {
    const op = this.operations.get(operationId);
    if (!op) {
      fail('OPERATION_NOT_FOUND', `Unknown headless operation: ${operationId}`);
    }
    const nowIso = this.now().toISOString();
    if (remote.bootId) op.remoteBootId = remote.bootId;
    if (remote.hostInstanceId) op.hostInstanceId = remote.hostInstanceId;
    if (remote.processIdentity) op.processIdentity = { ...remote.processIdentity };
    op.acknowledgedAt = op.acknowledgedAt ?? nowIso;

    const addedEvents: HeadlessOperationJournalEvent[] = [];
    const incoming = [...(remote.events ?? [])].sort((a, b) => a.seq - b.seq);
    for (const evt of incoming) {
      if (evt.operationId !== operationId) continue;
      if (!Number.isInteger(evt.seq) || evt.seq <= op.lastSeq) continue;
      const copy: HeadlessOperationJournalEvent = { ...evt };
      op.events.push(copy);
      op.lastSeq = copy.seq;
      addedEvents.push(copy);
    }

    // Do not overwrite an already-uncertain or revoked/stopped transition with stale 'running'.
    if (op.state === 'submitting' || op.state === 'starting' || op.state === 'accepted' || op.state === 'running') {
      if (remote.state === 'completed' || remote.state === 'failed' || remote.state === 'stopped' || remote.state === 'termination_uncertain') {
        op.state = remote.state;
      } else if (remote.state === 'starting') {
        op.state = 'starting';
      } else {
        op.state = 'running';
      }
    }
    if (remote.error) op.error = remote.error;
    op.updatedAt = nowIso;
    this.persistOperationSync(op, addedEvents);
    return cloneOperation(op);
  }

  markOperationUncertain(
    operationId: string,
    reason: string,
    options: { readonly markHostUnreachable?: boolean } = {},
  ): HeadlessOperationRecord {
    const op = this.operations.get(operationId);
    if (!op) {
      fail('OPERATION_NOT_FOUND', `Unknown headless operation: ${operationId}`);
    }
    const nowIso = this.now().toISOString();
    if (op.state !== 'completed' && op.state !== 'failed' && op.state !== 'stopped' && op.state !== 'termination_uncertain') {
      op.state = 'uncertain_unreachable';
      op.error = reason;
      op.updatedAt = nowIso;
      this.persistOperationSync(op);
    }
    if (options.markHostUnreachable) {
      this.unreachableHosts.add(op.hostId);
      try {
        this.registry.markHostStatus(op.hostId, 'offline');
      } catch {
        // Host may already be revoked.
      }
    }
    return cloneOperation(op);
  }

  markOperationTerminationUncertain(
    operationId: string,
    reason: string,
    processIdentity?: VerifiedTaskProcessIdentity,
    stopReason?: string,
  ): HeadlessOperationRecord {
    const op = this.operations.get(operationId);
    if (!op) {
      fail('OPERATION_NOT_FOUND', `Unknown headless operation: ${operationId}`);
    }
    if (isConfirmedTerminalState(op.state)) {
      return cloneOperation(op);
    }
    const nowIso = this.now().toISOString();
    if (processIdentity) {
      op.processIdentity = { ...processIdentity };
    }
    const evt: HeadlessOperationJournalEvent = {
      operationId: op.operationId,
      seq: op.lastSeq + 1,
      at: nowIso,
      type: 'termination_uncertain',
      payload: { reason, ...(stopReason ? { stopReason } : {}), verified: false },
    };
    op.events.push(evt);
    op.lastSeq = evt.seq;
    op.state = 'termination_uncertain';
    op.error = reason;
    op.updatedAt = nowIso;
    this.persistOperationSync(op, [evt]);
    return cloneOperation(op);
  }

  private applyRemoteQueryToOperation(
    op: MutableOperationRecord,
    remote: RemoteOperationQueryResult,
    nowIso: string,
  ): {
    readonly addedEvents: readonly HeadlessOperationJournalEvent[];
    readonly outcome: 'reconciled' | 'not_received' | 'still_uncertain' | 'unchanged_terminal';
  } {
    // Capture pre-existing authenticated boot/instance identity and state BEFORE reading incoming response.
    const priorBootId = op.remoteBootId;
    const priorHostInstanceId = op.hostInstanceId;
    const priorState = op.state;

    // C3R-1: Verify authenticated remote hostId & hostInstanceId BEFORE mutating operation state or appending events.
    // A different host or hostInstanceId MUST NEVER falsely settle or clear an old operation's fence!
    const hostIdMismatch = remote.hostId !== undefined && remote.hostId.trim() !== op.hostId;
    const hostInstanceMismatch = Boolean(
      priorHostInstanceId
      && (!remote.hostInstanceId || remote.hostInstanceId.trim() !== priorHostInstanceId),
    );
    if (hostIdMismatch || hostInstanceMismatch) {
      if (isConfirmedTerminalState(priorState)) {
        return { addedEvents: [], outcome: 'unchanged_terminal' };
      }
      if (priorState === 'termination_uncertain') {
        op.state = 'termination_uncertain';
      } else {
        op.state = 'uncertain_unreachable';
      }
      op.error = hostIdMismatch
        ? `Remote response hostId (${String(remote.hostId)}) does not match operation hostId (${op.hostId}); retaining ${op.state}.`
        : `Remote response hostInstanceId (${String(remote.hostInstanceId ?? 'missing')}) does not match operation hostInstanceId (${priorHostInstanceId}); retaining ${op.state}.`;
      op.updatedAt = nowIso;
      return { addedEvents: [], outcome: 'still_uncertain' };
    }

    if (remote.processIdentity) {
      op.processIdentity = { ...remote.processIdentity };
    }
    // NEVER populate remoteBootId or hostInstanceId from a `not_received` response.
    if (remote.status !== 'not_received') {
      if (remote.bootId && !op.remoteBootId) op.remoteBootId = remote.bootId;
      if (remote.hostInstanceId && !op.hostInstanceId) op.hostInstanceId = remote.hostInstanceId;
    }

    const addedEvents: HeadlessOperationJournalEvent[] = [];
    const incoming = [...(remote.events ?? [])].sort((a, b) => a.seq - b.seq);
    for (const evt of incoming) {
      if (evt.operationId !== op.operationId) continue;
      if (!Number.isInteger(evt.seq) || evt.seq <= op.lastSeq) continue;
      const copy: HeadlessOperationJournalEvent = { ...evt };
      op.events.push(copy);
      op.lastSeq = copy.seq;
      addedEvents.push(copy);
    }

    // Terminal-state monotonicity: confirmed terminal states NEVER regress.
    if (isConfirmedTerminalState(priorState)) {
      if (addedEvents.length > 0) {
        op.updatedAt = nowIso;
      }
      return { addedEvents, outcome: 'unchanged_terminal' };
    }

    if (remote.status === 'completed' || remote.status === 'failed' || remote.status === 'stopped') {
      op.state = remote.status;
      op.error = remote.status === 'completed' ? undefined : (remote.error ?? op.error);
      op.updatedAt = nowIso;
      return { addedEvents, outcome: 'reconciled' };
    }

    if (remote.status === 'termination_uncertain') {
      op.state = 'termination_uncertain';
      op.error = remote.error ?? op.error ?? 'Remote host reports termination_uncertain; custody requires verification.';
      op.updatedAt = nowIso;
      return { addedEvents, outcome: 'still_uncertain' };
    }

    if (remote.status === 'not_received') {
      // `termination_uncertain` NEVER silently becomes `not_received`.
      if (priorState === 'termination_uncertain') {
        op.state = 'termination_uncertain';
        op.error = op.error ?? 'Remote host returned not_received for an operation with termination_uncertain; retaining termination_uncertain.';
        op.updatedAt = nowIso;
        return { addedEvents, outcome: 'still_uncertain' };
      }

      // Require strict pre-existing authenticated bootId match OR durable receipt proof with
      // pre-existing hostInstanceId match and non-regressing fencingEpoch.
      const sameBootProven = Boolean(priorBootId && remote.bootId && priorBootId === remote.bootId);
      const durableReceiptProven = remote.durableReceiptKnown === true
        && Boolean(priorHostInstanceId && remote.hostInstanceId && priorHostInstanceId === remote.hostInstanceId)
        && typeof remote.fencingEpoch === 'number'
        && Number.isInteger(remote.fencingEpoch)
        && remote.fencingEpoch >= op.fencingEpoch;

      if (sameBootProven || durableReceiptProven) {
        op.state = 'not_received';
        op.error = undefined;
        op.updatedAt = nowIso;
        return { addedEvents, outcome: 'not_received' };
      }

      op.state = 'uncertain_unreachable';
      op.error = remote.error
        ?? 'Remote host reported not_received without matching pre-existing bootId or durable hostInstanceId/epoch confirmation; keeping uncertain_unreachable.';
      op.updatedAt = nowIso;
      return { addedEvents, outcome: 'still_uncertain' };
    }

    if (remote.status === 'running' || remote.status === 'starting') {
      if (priorState === 'termination_uncertain') {
        op.updatedAt = nowIso;
        return { addedEvents, outcome: 'still_uncertain' };
      }
      op.state = remote.status;
      op.error = undefined;
      op.updatedAt = nowIso;
      return { addedEvents, outcome: 'reconciled' };
    }

    // Conservative fallback for 'unknown': retain uncertain state so blind reassignment remains blocked.
    if (priorState === 'termination_uncertain') {
      op.state = 'termination_uncertain';
    } else if (priorState === 'uncertain_unreachable') {
      op.state = 'uncertain_unreachable';
    }
    op.error = remote.error ?? op.error ?? 'Remote host returned unknown operation outcome.';
    op.updatedAt = nowIso;
    return { addedEvents, outcome: 'still_uncertain' };
  }

  applyRecoveredOperationState(operationId: string, remote: RemoteOperationQueryResult): HeadlessOperationRecord {
    const op = this.operations.get(operationId);
    if (!op) {
      fail('OPERATION_NOT_FOUND', `Unknown headless operation: ${operationId}`);
    }
    const nowIso = this.now().toISOString();
    const { addedEvents } = this.applyRemoteQueryToOperation(op, remote, nowIso);
    this.persistOperationSync(op, addedEvents);
    return cloneOperation(op);
  }

  getOperation(operationId: string): HeadlessOperationRecord | undefined {
    const op = this.operations.get(operationId);
    return op ? cloneOperation(op) : undefined;
  }

  listOperations(hostId?: string): HeadlessOperationRecord[] {
    const out: HeadlessOperationRecord[] = [];
    for (const op of this.operations.values()) {
      if (!hostId || op.hostId === hostId) {
        out.push(cloneOperation(op));
      }
    }
    return out;
  }

  appendOperationEvent(
    operationId: string,
    type: HeadlessOperationEventType,
    payload?: unknown,
    error?: string,
    processIdentity?: VerifiedTaskProcessIdentity,
  ): HeadlessOperationJournalEvent {
    const op = this.operations.get(operationId);
    if (!op) {
      fail('OPERATION_NOT_FOUND', `Unknown headless operation: ${operationId}`);
    }
    if (op.state === 'uncertain_unreachable') {
      fail('HOST_UNCERTAIN_UNREACHABLE', `Operation ${operationId} is uncertain_unreachable; reconcile via reconcileOnReconnect().`);
    }
    const nowIso = this.now().toISOString();
    const evt: HeadlessOperationJournalEvent = {
      operationId,
      seq: op.lastSeq + 1,
      at: nowIso,
      type,
      ...(payload !== undefined ? { payload } : {}),
    };
    op.events.push(evt);
    op.lastSeq = evt.seq;
    op.state = stateFromEventType(type, op.state);
    if (error) op.error = error;
    if (processIdentity) op.processIdentity = { ...processIdentity };
    op.updatedAt = nowIso;
    this.persistOperationSync(op, [evt]);
    return { ...evt };
  }

  markUnreachable(hostId: string, reason = 'Network partition: host became unreachable'): MarkUnreachableResult {
    const pairing = this.registry.getPairing(hostId);
    if (!pairing) {
      throw new HeadlessHostRegistryError('HOST_NOT_FOUND', `Headless host not found: ${hostId}`);
    }
    if (pairing.status === 'revoked') {
      throw new HeadlessHostRegistryError('HOST_REVOKED', `Headless host is already revoked: ${hostId}`);
    }

    this.unreachableHosts.add(hostId);
    this.registry.markHostStatus(hostId, 'offline');

    const nowIso = this.now().toISOString();
    const transitionedOperationIds: string[] = [];
    for (const op of this.operations.values()) {
      if (op.hostId === hostId && isActiveInFlightState(op.state)) {
        op.state = 'uncertain_unreachable';
        op.error = reason;
        op.updatedAt = nowIso;
        this.persistOperationSync(op);
        transitionedOperationIds.push(op.operationId);
      }
    }

    return { hostId, transitionedOperationIds };
  }

  /**
   * Transitions in-flight/uncertain operations on a revoked host truthfully using per-operation
   * termination evidence (BC-1):
   * - ONLY marks an operation `'stopped'` when per-operation evidence confirms `terminationStatus === 'confirmed_stopped'` and `verified === true`.
   * - Marks `'termination_uncertain'` (preserving processIdentity) when remote termination failed or was unverifiable.
   * - Marks `'uncertain_unreachable'` when remote host was unreachable or provided no per-operation confirmation.
   * NEVER blindly equates an HTTP revoke ACK with confirmed remote termination.
   */
  markHostRevokedOperations(
    hostId: string,
    reason: string,
    terminationEvidence?: readonly OperationRevocationEvidence[],
  ): readonly string[] {
    const nowIso = this.now().toISOString();
    const evidenceByOp = new Map<string, OperationRevocationEvidence>();
    if (Array.isArray(terminationEvidence)) {
      for (const item of terminationEvidence) {
        evidenceByOp.set(item.operationId, item);
      }
    }

    const transitioned: string[] = [];
    for (const op of this.operations.values()) {
      if (op.hostId !== hostId) continue;
      if (!isActiveInFlightState(op.state) && !isBlockingUncertainState(op.state)) continue;

      const ev = evidenceByOp.get(op.operationId);
      if (ev?.processIdentity) {
        op.processIdentity = { ...ev.processIdentity };
      }

      if (ev && ev.terminationStatus === 'confirmed_stopped' && ev.verified === true) {
        const evt: HeadlessOperationJournalEvent = {
          operationId: op.operationId,
          seq: op.lastSeq + 1,
          at: nowIso,
          type: 'stopped',
          payload: { reason: `Host revoked: ${reason}`, stopReason: ev.reason ?? 'host_revoked', verified: true },
        };
        op.events.push(evt);
        op.lastSeq = evt.seq;
        op.state = 'stopped';
        op.error = `Host revoked: ${reason}`;
        op.updatedAt = nowIso;
        this.persistOperationSync(op, [evt]);
      } else if (ev) {
        const evt: HeadlessOperationJournalEvent = {
          operationId: op.operationId,
          seq: op.lastSeq + 1,
          at: nowIso,
          type: 'termination_uncertain',
          payload: {
            reason: `Host revoked (${ev.reason ?? 'termination_uncertain'}): ${reason}`,
            stopReason: ev.reason ?? 'termination_uncertain',
            verified: ev.verified,
          },
        };
        op.events.push(evt);
        op.lastSeq = evt.seq;
        op.state = 'termination_uncertain';
        op.error = `Host revoked but termination unconfirmed (${ev.reason ?? 'termination_uncertain'}): ${reason}`;
        op.updatedAt = nowIso;
        this.persistOperationSync(op, [evt]);
      } else {
        op.state = 'uncertain_unreachable';
        op.error = `Host revoked without confirmed termination evidence: ${reason}`;
        op.updatedAt = nowIso;
        this.persistOperationSync(op);
      }
      transitioned.push(op.operationId);
    }
    return transitioned;
  }

  async reconcileOnReconnect(
    hostId: string,
    queryRemoteOperation: RemoteOperationQueryFn,
    options: { readonly markOnlineOnClear?: boolean } = {},
  ): Promise<HostReconnectReconciliationResult> {
    const pairing = this.registry.getPairing(hostId);
    if (!pairing) {
      throw new HeadlessHostRegistryError('HOST_NOT_FOUND', `Headless host not found: ${hostId}`);
    }
    if (pairing.status === 'revoked') {
      throw new HeadlessHostRegistryError('HOST_REVOKED', `Refusing to reconcile revoked host: ${hostId}`);
    }

    const nowIso = this.now().toISOString();
    let reconciledCount = 0;
    let replayedEventCount = 0;
    const resolvedNotReceivedIds: string[] = [];
    const stillUncertainIds: string[] = [];

    for (const op of this.operations.values()) {
      if (op.hostId !== hostId || !isBlockingUncertainState(op.state)) continue;

      const remote = await queryRemoteOperation(op.operationId, op.lastSeq);
      // Re-verify live revocation across async query boundary before mutating local operation state.
      const livePairing = this.registry.getPairing(hostId);
      if (!livePairing) {
        throw new HeadlessHostRegistryError('HOST_NOT_FOUND', `Headless host not found during reconnect: ${hostId}`);
      }
      if (livePairing.status === 'revoked') {
        throw new HeadlessHostRegistryError('HOST_REVOKED', `Refusing to apply reconnect state for revoked host: ${hostId}`);
      }

      const { addedEvents, outcome } = this.applyRemoteQueryToOperation(op, remote, nowIso);
      replayedEventCount += addedEvents.length;

      if (outcome === 'not_received') {
        reconciledCount += 1;
        resolvedNotReceivedIds.push(op.operationId);
      } else if (outcome === 'reconciled') {
        reconciledCount += 1;
      } else if (outcome === 'still_uncertain') {
        stillUncertainIds.push(op.operationId);
      }

      this.persistOperationSync(op, addedEvents);
    }

    const allCleared = stillUncertainIds.length === 0;
    const markOnline = options.markOnlineOnClear !== false;
    const hostOnline = allCleared && markOnline;
    if (allCleared) {
      this.unreachableHosts.delete(hostId);
      this.registry.recordHeartbeat(hostId, { markOnline: true });
    } else {
      this.registry.markHostStatus(hostId, 'degraded');
    }

    return {
      hostId,
      reconciledCount,
      replayedEventCount,
      resolvedNotReceivedIds,
      stillUncertainIds,
      hostOnline,
    };
  }

  stageArtifact(input: StageArtifactInput): StagedHeadlessArtifact {
    const safeRelPath = assertSafeRelativeArtifactPath(input.relativePath, this.allowlistOptions);
    const buf = Buffer.isBuffer(input.bytes) ? input.bytes : Buffer.from(input.bytes);
    if (buf.byteLength > this.maxArtifactBytes) {
      fail(
        'ARTIFACT_TOO_LARGE',
        `Artifact "${safeRelPath}" is ${buf.byteLength} bytes, exceeding maxArtifactBytes (${this.maxArtifactBytes}).`,
      );
    }

    const mediaType = typeof input.mediaType === 'string' ? input.mediaType.trim() : '';
    if (!mediaType) {
      fail('ARTIFACT_INVALID_SPEC', 'Artifact mediaType must be a non-empty string.');
    }

    const kind: HeadlessArtifactKind = input.kind ?? 'bundle';
    if (!VALID_ARTIFACT_KINDS.has(kind)) {
      fail('ARTIFACT_INVALID_SPEC', `Unsupported artifact kind: ${String(kind)}`);
    }

    const sha256 = sha256Hex(buf);
    const artifactId = input.artifactId ?? `sha256:${sha256}`;
    if (!ArtifactIdSchema.safeParse(artifactId).success) {
      fail('ARTIFACT_INVALID_SPEC', `Invalid artifactId: ${String(artifactId)}`);
    }

    return {
      spec: {
        artifactId,
        relativePath: safeRelPath,
        sha256,
        sizeBytes: buf.byteLength,
        mediaType,
      },
      bytes: buf,
      kind,
      ...(input.projectId ? { projectId: input.projectId } : {}),
      ...(input.runId ? { runId: input.runId } : {}),
      ...(input.taskId ? { taskId: input.taskId } : {}),
      ...(input.producerSessionId ? { producerSessionId: input.producerSessionId } : {}),
    };
  }

  verifyAndStoreArtifact(input: VerifyAndStoreArtifactInput): StoredHeadlessArtifact {
    if (input.sessionToken !== undefined) {
      const verified = this.registry.verifySessionToken(input.sessionToken, this.requiredArtifactScope);
      if (input.hostId && verified.hostId !== input.hostId) {
        fail('TOKEN_HOST_MISMATCH', `Artifact session token belongs to host ${verified.hostId}, not ${input.hostId}.`);
      }
    }

    const { spec } = input;
    if (!spec || typeof spec !== 'object') {
      fail('ARTIFACT_INVALID_SPEC', 'Missing artifact transfer specification.');
    }
    if (!ArtifactIdSchema.safeParse(spec.artifactId).success) {
      fail('ARTIFACT_INVALID_SPEC', `Invalid artifactId: ${String(spec.artifactId)}`);
    }
    if (!Sha256HexSchema.safeParse(spec.sha256).success) {
      fail('ARTIFACT_INVALID_SPEC', `Invalid artifact sha256 digest format: ${String(spec.sha256)}`);
    }
    const safeRelPath = assertSafeRelativeArtifactPath(spec.relativePath, this.allowlistOptions);
    const mediaType = typeof spec.mediaType === 'string' ? spec.mediaType.trim() : '';
    if (!mediaType) {
      fail('ARTIFACT_INVALID_SPEC', 'Artifact mediaType must be a non-empty string.');
    }

    const kind: HeadlessArtifactKind = input.kind ?? 'bundle';
    if (!VALID_ARTIFACT_KINDS.has(kind)) {
      fail('ARTIFACT_INVALID_SPEC', `Unsupported artifact kind: ${String(kind)}`);
    }

    const buf = Buffer.isBuffer(input.bytes) ? input.bytes : Buffer.from(input.bytes);
    if (buf.byteLength > this.maxArtifactBytes || !Number.isInteger(spec.sizeBytes) || spec.sizeBytes < 0 || spec.sizeBytes > this.maxArtifactBytes) {
      fail(
        'ARTIFACT_TOO_LARGE',
        `Artifact "${safeRelPath}" exceeds maxArtifactBytes (${this.maxArtifactBytes}).`,
      );
    }
    if (buf.byteLength !== spec.sizeBytes) {
      fail(
        'ARTIFACT_SIZE_MISMATCH',
        `Artifact "${safeRelPath}" byte length (${buf.byteLength}) does not match declared sizeBytes (${spec.sizeBytes}).`,
      );
    }

    const actualSha256 = sha256Hex(buf);
    const expectedBuf = Buffer.from(spec.sha256, 'hex');
    const actualBuf = Buffer.from(actualSha256, 'hex');
    if (expectedBuf.length !== actualBuf.length || !crypto.timingSafeEqual(expectedBuf, actualBuf)) {
      fail(
        'ARTIFACT_DIGEST_MISMATCH',
        `Artifact "${safeRelPath}" SHA-256 verification failed (expected ${spec.sha256}, computed ${actualSha256}).`,
      );
    }

    if (spec.artifactId.startsWith('sha256:')) {
      const idDigestHex = spec.artifactId.slice('sha256:'.length);
      if (!Sha256HexSchema.safeParse(idDigestHex).success) {
        fail('ARTIFACT_INVALID_SPEC', `Invalid content-addressed artifactId digest: ${spec.artifactId}`);
      }
      const idDigestBuf = Buffer.from(idDigestHex, 'hex');
      if (idDigestBuf.length !== actualBuf.length || !crypto.timingSafeEqual(idDigestBuf, actualBuf)) {
        fail(
          'ARTIFACT_DIGEST_MISMATCH',
          `Artifact "${safeRelPath}" content-addressed artifactId (${spec.artifactId}) does not match computed SHA-256 (${actualSha256}).`,
        );
      }
    }

    const shardDir = path.join(this.artifactStoreDir, actualSha256.slice(0, 2));
    const storedPath = path.join(shardDir, actualSha256);
    fs.mkdirSync(shardDir, { recursive: true });
    if (!fs.existsSync(storedPath)) {
      const tmpPath = `${storedPath}.tmp.${process.pid}.${crypto.randomBytes(6).toString('hex')}`;
      fs.writeFileSync(tmpPath, buf);
      fs.renameSync(tmpPath, storedPath);
    }

    const nowIso = this.now().toISOString();
    const createdAt = this.registry.db.transaction((raw) => {
      const existing = raw.prepare('SELECT id, sha256, created_at FROM artifacts WHERE id = ?').get(spec.artifactId) as
        | { id: string; sha256: string; created_at: string }
        | undefined;
      if (existing) {
        if (existing.sha256 !== actualSha256) {
          fail('ARTIFACT_ID_CONFLICT', `Artifact id "${spec.artifactId}" already exists with a different SHA-256 digest.`);
        }
        return existing.created_at;
      }

      raw.prepare(
        `INSERT INTO artifacts(
           id, project_id, run_id, task_id, producer_session_id,
           kind, sha256, size_bytes, media_type, relative_path, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        spec.artifactId,
        input.projectId ?? null,
        input.runId ?? null,
        input.taskId ?? null,
        input.producerSessionId ?? null,
        kind,
        actualSha256,
        buf.byteLength,
        mediaType,
        safeRelPath,
        nowIso,
      );
      return nowIso;
    });

    return {
      artifactId: spec.artifactId,
      sha256: actualSha256,
      sizeBytes: buf.byteLength,
      mediaType,
      relativePath: safeRelPath,
      kind,
      storedPath,
      createdAt,
    };
  }

  getStatusSummary(options: { readonly enabled?: boolean; readonly fallbackReason?: string } = {}): HeadlessHostStatusSummary {
    return this.registry.getStatusSummary({
      enabled: options.enabled,
      unreachableHostIds: this.unreachableHosts,
      fallbackReason: options.fallbackReason,
    });
  }
}
