import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  IsoTimestampSchema,
  OperationIdSchema,
  OutboxStateSchema,
  type OutboxState,
  type TransactionalOutboxItem,
} from '../../shared/runtime-contract-v2.js';
import { redactSecrets } from '../agents/redact.js';
import type { LatticeDb } from './lattice-db.js';

export type OutboxErrorCode =
  | 'CONFLICT'
  | 'NOT_FOUND'
  | 'INVALID_TRANSITION'
  | 'LEASE_MISMATCH'
  | 'LEASE_EXPIRED'
  | 'STALE_EPOCH'
  | 'INVALID_INPUT';

export class OutboxError extends Error {
  readonly code: OutboxErrorCode;

  constructor(code: OutboxErrorCode, message: string) {
    super(message);
    this.name = 'OutboxError';
    this.code = code;
  }
}

export function codedError(message: string, code: OutboxErrorCode): OutboxError {
  return new OutboxError(code, message);
}

export type OutboxKind = TransactionalOutboxItem['kind'];

export interface EnqueueOutboxInput {
  readonly operationId: string;
  readonly orderingScope: string;
  readonly fencingEpoch?: number;
  readonly kind: OutboxKind;
  readonly requiresConservativeReconciliation: boolean;
  readonly payloadJson: string;
  readonly nextAttemptAtMs?: number;
  readonly nowMs?: number;
}

export interface EnqueueOutboxResult {
  readonly item: TransactionalOutboxItem;
  readonly inserted: boolean;
}

export interface ClaimNextOptions {
  readonly leaseOwner: string;
  readonly leaseMs: number;
  readonly orderingScope?: string;
  readonly nowMs?: number;
}

export interface ClaimByOperationIdOptions {
  readonly leaseOwner: string;
  readonly leaseMs: number;
  readonly nowMs?: number;
  /** Allow claiming a specific reserved operation even when older reserved operations sit in the same scope. */
  readonly allowBypassReserved?: boolean;
  /** Allow claiming a specific reserved operation even when a prior operation in the same scope is 'uncertain'. */
  readonly allowBypassUncertain?: boolean;
}

export interface ReclaimSubmittingForKindOptions {
  readonly nowMs?: number;
  readonly onlyExpired?: boolean;
  readonly reason?: string;
}

export const OutboxRetryProofSchema = z.object({
  hostStatus: z.literal('not_received'),
  verifiedBy: z.string().trim().min(1),
  verifiedAt: IsoTimestampSchema,
  evidence: z.string().trim().min(1).optional(),
}).strict();
export type OutboxRetryProof = z.infer<typeof OutboxRetryProofSchema>;

export type TransitionOptions = (
  | {
      readonly expectedFencingEpoch: number;
      readonly forceRecovery?: boolean;
    }
  | {
      readonly forceRecovery: true;
      readonly expectedFencingEpoch?: number;
    }
) & {
  readonly leaseOwner?: string;
  readonly leaseMs?: number;
  readonly nowMs?: number;
};

export interface CancelScopeResult {
  readonly cancelledCount: number;
  readonly cancelledOperationIds: string[];
}

export type HostOperationStatus = 'not_received' | 'running' | 'completed' | 'failed' | 'stopped' | 'cancelled' | 'unreachable' | 'unknown';

export interface HostOperationProbeResult {
  readonly status: HostOperationStatus;
  readonly error?: string;
  readonly replayEvents?: unknown[];
  readonly resultPayload?: unknown;
}

export type HostOperationQueryFn = (
  operationId: string,
  item: TransactionalOutboxItem,
) => Promise<HostOperationStatus | HostOperationProbeResult>;

export interface ReconcileOptions {
  /** Delegate only explicitly owned attempts after converting crashed submissions to uncertain. */
  readonly reconciledByOwner?: (item: TransactionalOutboxItem) => boolean;
  readonly nowMs?: number;
  readonly maxAttempts?: number;
  readonly onlyExpiredSubmitting?: boolean;
  readonly isScopeStopped?: (orderingScope: string, item: TransactionalOutboxItem) => boolean;
  readonly isPaused?: () => boolean;
  readonly onReplayEvents?: (rawDb: DatabaseSync, item: TransactionalOutboxItem, events: unknown[]) => void;
  readonly onCommitCompletedResult?: (rawDb: DatabaseSync, item: TransactionalOutboxItem, resultPayload: unknown) => void;
}

export interface ReconciliationAction {
  readonly operationId: string;
  readonly previousState: OutboxState;
  readonly nextState: OutboxState;
  readonly hostStatus: HostOperationStatus;
  readonly requiresManualResolution: boolean;
}

export interface ReconciliationReport {
  readonly reconciled: ReconciliationAction[];
  readonly manualResolutionRequired: TransactionalOutboxItem[];
  readonly revertedToReserved: number;
  readonly adoptedAcknowledged: number;
  readonly adoptedCompleted: number;
  readonly remainedUncertain: number;
  readonly markedFailed: number;
  readonly cancelledStopped: number;
  readonly paused: boolean;
}

interface OutboxRow {
  operation_id: string;
  ordering_scope: string;
  fencing_epoch: number;
  kind: OutboxKind;
  state: OutboxState;
  requires_conservative_reconciliation: number;
  lease_owner: string | null;
  lease_until: string | null;
  attempts: number;
  next_attempt_at: string;
  payload_json: string;
  error: string | null;
  acknowledged_at: string | null;
  created_at: string;
  updated_at: string;
}

const VALID_KINDS = new Set<OutboxKind>([
  'conversation_delivery',
  'provider_submit',
  'task_dispatch',
  'mailbox_wake',
  'decision_publish',
  'compute_action',
]);

const ALLOWED_TRANSITIONS: Record<OutboxState, readonly OutboxState[]> = {
  reserved: ['submitting', 'cancelled'],
  submitting: ['submitted', 'acknowledged', 'completed', 'failed', 'uncertain', 'reserved'],
  submitted: ['acknowledged', 'completed', 'failed', 'uncertain', 'reserved'],
  acknowledged: ['completed', 'failed', 'uncertain'],
  uncertain: ['reserved', 'acknowledged', 'completed', 'failed', 'cancelled'],
  completed: [],
  failed: [],
  cancelled: [],
};

const SELECT_OUTBOX_COLS = `operation_id, ordering_scope, fencing_epoch, kind, state, requires_conservative_reconciliation,
  lease_owner, lease_until, attempts, next_attempt_at, payload_json, error, acknowledged_at, created_at, updated_at`;

function toIso(ms: number): string {
  if (!Number.isFinite(ms)) throw codedError(`Invalid timestamp ms: ${ms}`, 'INVALID_INPUT');
  return new Date(ms).toISOString();
}

function sanitizeText(value: string | undefined): string | null {
  if (value === undefined) return null;
  return redactSecrets(value).slice(0, 2000);
}

function selectRowById(rawDb: DatabaseSync, operationId: string): OutboxRow | undefined {
  return rawDb
    .prepare(`SELECT ${SELECT_OUTBOX_COLS} FROM outbox WHERE operation_id = ?`)
    .get(operationId) as unknown as OutboxRow | undefined;
}

function rowToItem(row: OutboxRow): TransactionalOutboxItem {
  return {
    operationId: row.operation_id,
    orderingScope: row.ordering_scope,
    fencingEpoch: Number(row.fencing_epoch),
    kind: row.kind,
    state: row.state,
    requiresConservativeReconciliation: Boolean(row.requires_conservative_reconciliation),
    ...(row.lease_owner !== null ? { leaseOwner: row.lease_owner } : {}),
    ...(row.lease_until !== null ? { leaseUntil: row.lease_until } : {}),
    attempts: Number(row.attempts),
    nextAttemptAt: row.next_attempt_at,
    payloadJson: row.payload_json,
    ...(row.error !== null ? { error: row.error } : {}),
    ...(row.acknowledged_at !== null ? { acknowledgedAt: row.acknowledged_at } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function validateEnqueueInput(input: EnqueueOutboxInput): void {
  if (!OperationIdSchema.safeParse(input.operationId).success) {
    throw codedError(`Invalid operationId: ${input.operationId}`, 'INVALID_INPUT');
  }
  if (!input.orderingScope.trim()) {
    throw codedError('orderingScope must be non-empty', 'INVALID_INPUT');
  }
  if (!VALID_KINDS.has(input.kind)) {
    throw codedError(`Invalid outbox kind: ${String(input.kind)}`, 'INVALID_INPUT');
  }
  const epoch = input.fencingEpoch ?? 0;
  if (!Number.isInteger(epoch) || epoch < 0) {
    throw codedError(`Invalid fencingEpoch: ${String(input.fencingEpoch)}`, 'INVALID_INPUT');
  }
  if (typeof input.payloadJson !== 'string') {
    throw codedError('payloadJson must be a string', 'INVALID_INPUT');
  }
}

/**
 * Durable SQLite transactional outbox built atop `LatticeDb` (`WP-1`).
 * Guarantees strict per-`orderingScope` FIFO ordering, deterministic `operationId` idempotency,
 * mandatory lease/expiry/epoch checks, atomic crash recovery, and conservative reconciliation.
 */
export class TransactionalOutbox {
  private readonly db: LatticeDb;

  constructor(db: LatticeDb) {
    this.db = db;
  }

  enqueue(input: EnqueueOutboxInput): EnqueueOutboxResult {
    return this.db.transaction((raw) => this.enqueueInTx(raw, input));
  }

  enqueueInTx(rawDb: DatabaseSync, input: EnqueueOutboxInput): EnqueueOutboxResult {
    validateEnqueueInput(input);
    const existingRow = selectRowById(rawDb, input.operationId);
    const epoch = input.fencingEpoch ?? 0;

    if (existingRow) {
      const existing = rowToItem(existingRow);
      if (
        existing.orderingScope === input.orderingScope
        && existing.fencingEpoch === epoch
        && existing.kind === input.kind
        && existing.payloadJson === input.payloadJson
        && existing.requiresConservativeReconciliation === input.requiresConservativeReconciliation
      ) {
        return { item: existing, inserted: false };
      }
      throw codedError(`Outbox conflict for operationId ${input.operationId}: mismatched scope, fencingEpoch, kind, conservative flag, or payload`, 'CONFLICT');
    }

    const nowMs = input.nowMs ?? Date.now();
    const nowIso = toIso(nowMs);
    const nextIso = toIso(input.nextAttemptAtMs ?? nowMs);
    const conservative = input.requiresConservativeReconciliation ? 1 : 0;

    rawDb
      .prepare(
        `INSERT INTO outbox(
          operation_id, ordering_scope, fencing_epoch, kind, state, requires_conservative_reconciliation,
          lease_owner, lease_until, attempts, next_attempt_at, payload_json, error, acknowledged_at, created_at, updated_at
        ) VALUES (?, ?, ?, ?, 'reserved', ?, NULL, NULL, 0, ?, ?, NULL, NULL, ?, ?)`,
      )
      .run(input.operationId, input.orderingScope, epoch, input.kind, conservative, nextIso, input.payloadJson, nowIso, nowIso);

    return { item: rowToItem(selectRowById(rawDb, input.operationId)!), inserted: true };
  }

  claimNext(options: ClaimNextOptions): TransactionalOutboxItem | undefined {
    if (!options.leaseOwner.trim()) {
      throw codedError('leaseOwner must be non-empty', 'INVALID_INPUT');
    }
    if (!Number.isFinite(options.leaseMs) || options.leaseMs <= 0) {
      throw codedError(`leaseMs must be positive: ${options.leaseMs}`, 'INVALID_INPUT');
    }

    return this.db.transaction((raw) => {
      const nowMs = options.nowMs ?? Date.now();
      const nowIso = toIso(nowMs);
      const leaseUntilIso = toIso(nowMs + options.leaseMs);
      const scopeClause = options.orderingScope !== undefined ? 'AND o.ordering_scope = ?' : '';
      const params: Array<string> = [nowIso];
      if (options.orderingScope !== undefined) params.push(options.orderingScope);

      // Strict per-scope FIFO: claim ONLY each scope's oldest 'reserved' row (by created_at, rowid)
      // when that oldest row is due and no active/uncertain item sits ahead of it in the same scope.
      const candidate = raw
        .prepare(
          `SELECT ${SELECT_OUTBOX_COLS.split(',').map((c) => `o.${c.trim()}`).join(', ')}
           FROM outbox AS o
           WHERE o.state = 'reserved'
             AND o.next_attempt_at <= ?
             ${scopeClause}
             AND NOT EXISTS (
               SELECT 1 FROM outbox AS active
               WHERE active.ordering_scope = o.ordering_scope
                 AND active.state IN ('submitting', 'submitted', 'acknowledged', 'uncertain')
             )
             AND NOT EXISTS (
               SELECT 1 FROM outbox AS earlier
               WHERE earlier.ordering_scope = o.ordering_scope
                 AND earlier.state = 'reserved'
                 AND (earlier.created_at < o.created_at OR (earlier.created_at = o.created_at AND earlier.rowid < o.rowid))
             )
           ORDER BY o.next_attempt_at ASC, o.created_at ASC, o.rowid ASC
           LIMIT 1`,
        )
        .get(...params) as OutboxRow | undefined;

      if (!candidate) return undefined;

      const updated = raw
        .prepare(
          `UPDATE outbox
           SET state = 'submitting', lease_owner = ?, lease_until = ?, attempts = attempts + 1, updated_at = ?
           WHERE operation_id = ? AND state = 'reserved'`,
        )
        .run(options.leaseOwner, leaseUntilIso, nowIso, candidate.operation_id);

      if (updated.changes !== 1) return undefined;
      return rowToItem(selectRowById(raw, candidate.operation_id)!);
    });
  }

  /**
   * Claims a specific `reserved` outbox item by `operationId`.
   *
   * Used by targeted mailbox wakes so an immediate wake delivers the exact message the owner sent
   * (rather than an older `wake: false` queued item) and is not permanently deadlocked by an
   * earlier interrupted wake sitting in `'uncertain'`, while still serializing against any
   * actively in-flight (`submitting` / `submitted` / `acknowledged`) operation in the same scope.
   */
  claimByOperationId(operationId: string, options: ClaimByOperationIdOptions): TransactionalOutboxItem | undefined {
    if (!OperationIdSchema.safeParse(operationId).success) {
      throw codedError(`Invalid operationId: ${operationId}`, 'INVALID_INPUT');
    }
    if (!options.leaseOwner.trim()) {
      throw codedError('leaseOwner must be non-empty', 'INVALID_INPUT');
    }
    if (!Number.isFinite(options.leaseMs) || options.leaseMs <= 0) {
      throw codedError(`leaseMs must be positive: ${options.leaseMs}`, 'INVALID_INPUT');
    }

    return this.db.transaction((raw) => {
      const nowMs = options.nowMs ?? Date.now();
      const nowIso = toIso(nowMs);
      const leaseUntilIso = toIso(nowMs + options.leaseMs);
      const activeStatesSql = options.allowBypassUncertain
        ? "('submitting', 'submitted', 'acknowledged')"
        : "('submitting', 'submitted', 'acknowledged', 'uncertain')";
      const earlierReservedClause = options.allowBypassReserved
        ? ''
        : `AND NOT EXISTS (
             SELECT 1 FROM outbox AS earlier
             WHERE earlier.ordering_scope = o.ordering_scope
               AND earlier.state = 'reserved'
               AND (earlier.created_at < o.created_at OR (earlier.created_at = o.created_at AND earlier.rowid < o.rowid))
           )`;

      const candidate = raw
        .prepare(
          `SELECT ${SELECT_OUTBOX_COLS.split(',').map((c) => `o.${c.trim()}`).join(', ')}
           FROM outbox AS o
           WHERE o.operation_id = ?
             AND o.state = 'reserved'
             AND o.next_attempt_at <= ?
             AND NOT EXISTS (
               SELECT 1 FROM outbox AS active
               WHERE active.ordering_scope = o.ordering_scope
                 AND active.operation_id <> o.operation_id
                 AND active.state IN ${activeStatesSql}
             )
             ${earlierReservedClause}
           LIMIT 1`,
        )
        .get(operationId, nowIso) as OutboxRow | undefined;

      if (!candidate) return undefined;

      const updated = raw
        .prepare(
          `UPDATE outbox
           SET state = 'submitting', lease_owner = ?, lease_until = ?, attempts = attempts + 1, updated_at = ?
           WHERE operation_id = ? AND state = 'reserved'`,
        )
        .run(options.leaseOwner, leaseUntilIso, nowIso, candidate.operation_id);

      if (updated.changes !== 1) return undefined;
      return rowToItem(selectRowById(raw, candidate.operation_id)!);
    });
  }

  private transitionState(
    operationId: string,
    targetState: OutboxState,
    options: TransitionOptions & { errorText?: string | null; clearError?: boolean; clearLease?: boolean; nextAttemptAtMs?: number; retryProof?: OutboxRetryProof },
  ): TransactionalOutboxItem {
    if (!OutboxStateSchema.safeParse(targetState).success) {
      throw codedError(`Invalid target state: ${String(targetState)}`, 'INVALID_INPUT');
    }
    if (!options.forceRecovery && (options.expectedFencingEpoch === undefined || !Number.isInteger(options.expectedFencingEpoch) || options.expectedFencingEpoch < 0)) {
      throw codedError(`expectedFencingEpoch is mandatory for ${operationId} unless forceRecovery: true`, 'INVALID_INPUT');
    }

    return this.db.transaction((raw) => {
      const currentRow = selectRowById(raw, operationId);
      if (!currentRow) {
        throw codedError(`Outbox operation not found: ${operationId}`, 'NOT_FOUND');
      }
      if (!ALLOWED_TRANSITIONS[currentRow.state].includes(targetState)) {
        throw codedError(`Invalid outbox transition for ${operationId}: ${currentRow.state} -> ${targetState}`, 'INVALID_TRANSITION');
      }
      if (options.expectedFencingEpoch !== undefined && Number(currentRow.fencing_epoch) !== options.expectedFencingEpoch) {
        throw codedError(
          `Stale fencing epoch for ${operationId}: expected ${currentRow.fencing_epoch}, got ${options.expectedFencingEpoch}`,
          'STALE_EPOCH',
        );
      }

      if (targetState === 'reserved') {
        if (currentRow.acknowledged_at !== null) {
          throw codedError(
            `Cannot revert previously acknowledged outbox operation ${operationId} (acknowledgedAt=${currentRow.acknowledged_at}) to reserved`,
            'INVALID_TRANSITION',
          );
        }
        if (currentRow.state === 'uncertain') {
          const parsedProof = OutboxRetryProofSchema.safeParse(options.retryProof);
          if (!parsedProof.success) {
            throw codedError(
              `Retrying uncertain outbox operation ${operationId} requires valid hostStatus="not_received" retryProof`,
              'INVALID_TRANSITION',
            );
          }
        }
      }

      const nowMs = options.nowMs ?? Date.now();
      const nowIso = toIso(nowMs);

      if (currentRow.lease_owner !== null && !options.forceRecovery) {
        if (!options.leaseOwner || currentRow.lease_owner !== options.leaseOwner) {
          throw codedError(
            `Lease owner mismatch for ${operationId}: expected ${currentRow.lease_owner}, got ${String(options.leaseOwner)}`,
            'LEASE_MISMATCH',
          );
        }
        if (currentRow.lease_until !== null && currentRow.lease_until < nowIso) {
          throw codedError(
            `Lease expired for ${operationId}: lease_until ${currentRow.lease_until} < ${nowIso}`,
            'LEASE_EXPIRED',
          );
        }
      }

      const nextLeaseOwner = options.clearLease ? null : currentRow.lease_owner;
      const nextLeaseUntil = options.clearLease
        ? null
        : options.leaseMs !== undefined
          ? toIso(nowMs + options.leaseMs)
          : currentRow.lease_until;
      const nextError = options.clearError ? null : (options.errorText !== undefined ? options.errorText : currentRow.error);
      const nextAttemptAt = options.nextAttemptAtMs !== undefined ? toIso(options.nextAttemptAtMs) : currentRow.next_attempt_at;
      const nextAcknowledgedAt = targetState === 'acknowledged'
        ? (currentRow.acknowledged_at ?? nowIso)
        : currentRow.acknowledged_at;

      raw
        .prepare(
          `UPDATE outbox
           SET state = ?, lease_owner = ?, lease_until = ?, next_attempt_at = ?, error = ?, acknowledged_at = ?, updated_at = ?
           WHERE operation_id = ?`,
        )
        .run(targetState, nextLeaseOwner, nextLeaseUntil, nextAttemptAt, nextError, nextAcknowledgedAt, nowIso, operationId);

      return rowToItem(selectRowById(raw, operationId)!);
    });
  }

  markSubmitted(operationId: string, options: TransitionOptions): TransactionalOutboxItem {
    return this.transitionState(operationId, 'submitted', { ...options, clearLease: false });
  }

  markAcknowledged(operationId: string, options: TransitionOptions): TransactionalOutboxItem {
    return this.transitionState(operationId, 'acknowledged', { ...options, clearLease: false });
  }

  markCompleted(operationId: string, options: TransitionOptions): TransactionalOutboxItem {
    return this.transitionState(operationId, 'completed', { ...options, clearError: true, clearLease: true });
  }

  markFailed(operationId: string, errorMessage: string, options: TransitionOptions): TransactionalOutboxItem {
    return this.transitionState(operationId, 'failed', { ...options, errorText: sanitizeText(errorMessage), clearLease: true });
  }

  markUncertain(operationId: string, reason: string, options: TransitionOptions): TransactionalOutboxItem {
    return this.transitionState(operationId, 'uncertain', { ...options, errorText: sanitizeText(reason), clearLease: true });
  }

  scheduleRetry(operationId: string, nextAttemptAtMs: number, options: TransitionOptions & { readonly reason?: string; readonly retryProof?: OutboxRetryProof }): TransactionalOutboxItem {
    return this.transitionState(operationId, 'reserved', {
      ...options,
      nextAttemptAtMs,
      errorText: options.reason !== undefined ? sanitizeText(options.reason) : undefined,
      clearError: options.reason === undefined,
      clearLease: true,
      retryProof: options.retryProof,
    });
  }

  cancelScope(orderingScope: string, reason: string, nowMs: number = Date.now()): CancelScopeResult {
    if (!orderingScope.trim()) {
      throw codedError('orderingScope must be non-empty', 'INVALID_INPUT');
    }
    const nowIso = toIso(nowMs);
    const safeReason = sanitizeText(reason);

    return this.db.transaction((raw) => {
      const targets = raw
        .prepare("SELECT operation_id FROM outbox WHERE ordering_scope = ? AND state = 'reserved' ORDER BY created_at ASC, rowid ASC")
        .all(orderingScope) as Array<{ operation_id: string }>;
      if (targets.length === 0) {
        return { cancelledCount: 0, cancelledOperationIds: [] };
      }

      raw
        .prepare(
          `UPDATE outbox
           SET state = 'cancelled', lease_owner = NULL, lease_until = NULL, error = ?, updated_at = ?
           WHERE ordering_scope = ? AND state = 'reserved'`,
        )
        .run(safeReason, nowIso, orderingScope);

      return {
        cancelledCount: targets.length,
        cancelledOperationIds: targets.map((r) => r.operation_id),
      };
    });
  }

  reclaimExpiredLeases(nowMs: number = Date.now()): TransactionalOutboxItem[] {
    const nowIso = toIso(nowMs);
    return this.db.transaction((raw) => {
      const expired = raw
        .prepare(
          `SELECT operation_id FROM outbox
           WHERE state = 'submitting' AND (lease_until IS NULL OR lease_until < ?)
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(nowIso) as Array<{ operation_id: string }>;
      if (expired.length === 0) return [];

      raw
        .prepare(
          `UPDATE outbox
           SET state = 'uncertain', lease_owner = NULL, lease_until = NULL,
               error = COALESCE(error, 'Lease expired while submitting'), updated_at = ?
           WHERE state = 'submitting' AND (lease_until IS NULL OR lease_until < ?)`,
        )
        .run(nowIso, nowIso);

      return expired.map((row) => rowToItem(selectRowById(raw, row.operation_id)!));
    });
  }

  /**
   * Moves interrupted `submitting` outbox rows of `kind` to `'uncertain'` without auto-replaying them.
   * When `onlyExpired` is true, only rows whose lease has already elapsed are transitioned; when false
   * (startup after a restart/crash), every in-flight `submitting` row for `kind` is settled to `'uncertain'`.
   */
  reclaimStaleSubmittingForKind(
    kind: OutboxKind,
    options: ReclaimSubmittingForKindOptions = {},
  ): TransactionalOutboxItem[] {
    const nowMs = options.nowMs ?? Date.now();
    const nowIso = toIso(nowMs);
    const onlyExpired = options.onlyExpired ?? true;
    const safeReason = redactSecrets(
      options.reason ?? (onlyExpired ? 'Lease expired while submitting' : 'Interrupted while submitting before restart'),
    );

    return this.db.transaction((raw) => {
      const whereClause = onlyExpired
        ? "WHERE kind = ? AND state = 'submitting' AND (lease_until IS NULL OR lease_until < ?)"
        : "WHERE kind = ? AND state = 'submitting'";
      const queryParams = onlyExpired ? [kind, nowIso] : [kind];
      const targets = raw
        .prepare(`SELECT operation_id FROM outbox ${whereClause} ORDER BY created_at ASC, rowid ASC`)
        .all(...queryParams) as Array<{ operation_id: string }>;
      if (targets.length === 0) return [];

      const updateParams = onlyExpired ? [safeReason, nowIso, kind, nowIso] : [safeReason, nowIso, kind];
      raw
        .prepare(
          `UPDATE outbox
           SET state = 'uncertain', lease_owner = NULL, lease_until = NULL,
               error = COALESCE(error, ?), updated_at = ?
           ${whereClause}`,
        )
        .run(...updateParams);

      return targets.map((row) => rowToItem(selectRowById(raw, row.operation_id)!));
    });
  }

  async reconcileOnStartup(
    queryHostOperation: HostOperationQueryFn,
    nowMsOrOptions: number | ReconcileOptions = {},
  ): Promise<ReconciliationReport> {
    const opts: ReconcileOptions = typeof nowMsOrOptions === 'number' ? { nowMs: nowMsOrOptions } : nowMsOrOptions;
    const nowMs = opts.nowMs ?? Date.now();
    const nowIso = toIso(nowMs);
    const maxAttempts = opts.maxAttempts ?? 5;
    const onlyExpiredSubmitting = opts.onlyExpiredSubmitting ?? false;

    const reconciled: ReconciliationAction[] = [];
    const manualResolutionRequired: TransactionalOutboxItem[] = [];
    let revertedToReserved = 0;
    let adoptedAcknowledged = 0;
    let adoptedCompleted = 0;
    let remainedUncertain = 0;
    let markedFailed = 0;
    let cancelledStopped = 0;

    // Step 1: Cancel any 'reserved' items whose scope was stopped before restart, convert crashed 'submitting'
    // rows to 'uncertain', and gather in-flight candidates inside one atomic transaction.
    const candidates = this.db.transaction((raw) => {
      if (opts.isScopeStopped) {
        const reservedRows = raw
          .prepare(`SELECT ${SELECT_OUTBOX_COLS} FROM outbox WHERE state = 'reserved' ORDER BY created_at ASC, rowid ASC`)
          .all() as unknown as OutboxRow[];
        for (const r of reservedRows) {
          const item = rowToItem(r);
          if (opts.isScopeStopped(item.orderingScope, item)) {
            raw
              .prepare(
                `UPDATE outbox
                 SET state = 'cancelled', lease_owner = NULL, lease_until = NULL, error = ?, updated_at = ?
                 WHERE operation_id = ? AND state = 'reserved'`,
              )
              .run('Scope stopped prior to dispatch', nowIso, item.operationId);
            cancelledStopped += 1;
            reconciled.push({
              operationId: item.operationId,
              previousState: 'reserved',
              nextState: 'cancelled',
              hostStatus: 'not_received',
              requiresManualResolution: false,
            });
          }
        }
      }

      if (onlyExpiredSubmitting) {
        raw
          .prepare(
            `UPDATE outbox
             SET state = 'uncertain', lease_owner = NULL, lease_until = NULL,
                 error = COALESCE(error, 'Lease expired while submitting'), updated_at = ?
             WHERE state = 'submitting' AND (lease_until IS NULL OR lease_until < ?)`,
          )
          .run(nowIso, nowIso);
      } else {
        raw
          .prepare(
            `UPDATE outbox
             SET state = 'uncertain', lease_owner = NULL, lease_until = NULL,
                 error = COALESCE(error, 'Process restarted while submitting'), updated_at = ?
             WHERE state = 'submitting'`,
          )
          .run(nowIso);
      }

      const rows = raw
        .prepare(
          `SELECT ${SELECT_OUTBOX_COLS} FROM outbox
           WHERE state IN ('uncertain', 'submitted', 'acknowledged')
             AND (lease_owner IS NULL OR lease_until IS NULL OR lease_until < ?)
           ORDER BY created_at ASC, rowid ASC`,
        )
        .all(nowIso) as unknown as OutboxRow[];
      return rows.map(rowToItem).filter(item => !opts.reconciledByOwner?.(item));
    });

    // Step 2: Query ExecutionHost outside SQLite write lock, then commit each resolution + side effects atomically
    // using compare-and-set against the exact Step 1 snapshot so stale host responses never overwrite live mutations.
    for (const item of candidates) {
      let rawProbe: HostOperationStatus | HostOperationProbeResult;
      try {
        rawProbe = await queryHostOperation(item.operationId, item);
      } catch (error) {
        rawProbe = {
          status: 'unreachable',
          error: error instanceof Error ? error.message : String(error),
        };
      }
      const hostStatus: HostOperationStatus = typeof rawProbe === 'string' ? rawProbe : rawProbe.status;
      const probeError = typeof rawProbe === 'string' ? undefined : rawProbe.error;
      const replayEvents = typeof rawProbe === 'string' ? undefined : rawProbe.replayEvents;
      const resultPayload = typeof rawProbe === 'string' ? undefined : rawProbe.resultPayload;

      const resolved = this.db.transaction((raw) => {
        const freshRow = selectRowById(raw, item.operationId);
        if (
          !freshRow
          || freshRow.state !== item.state
          || freshRow.updated_at !== item.updatedAt
          || (freshRow.lease_owner ?? undefined) !== item.leaseOwner
          || (freshRow.lease_until ?? undefined) !== item.leaseUntil
          || Number(freshRow.fencing_epoch) !== item.fencingEpoch
          || (freshRow.acknowledged_at ?? undefined) !== item.acknowledgedAt
        ) {
          return undefined;
        }
        const prev = freshRow.state;
        const freshItem = rowToItem(freshRow);
        const wasAcknowledged = prev === 'acknowledged' || freshRow.acknowledged_at !== null;
        const canCommitCompleted = typeof opts.onCommitCompletedResult === 'function' && resultPayload !== undefined;

        const casUpdate = (
          setClause: string,
          setParams: Array<string | number | null>,
        ): boolean => {
          const res = raw
            .prepare(
              `UPDATE outbox SET ${setClause} WHERE operation_id = ? AND state = ? AND updated_at = ? AND fencing_epoch = ?`,
            )
            .run(...setParams, item.operationId, item.state, item.updatedAt, item.fencingEpoch);
          return res.changes === 1;
        };

        let applied = false;
        if (hostStatus === 'completed') {
          if (canCommitCompleted) {
            if (replayEvents && replayEvents.length > 0) {
              opts.onReplayEvents?.(raw, freshItem, replayEvents);
            }
            opts.onCommitCompletedResult!(raw, freshItem, resultPayload);
            applied = casUpdate(
              "state = 'completed', lease_owner = NULL, lease_until = NULL, error = NULL, updated_at = ?",
              [nowIso],
            );
          } else {
            const msg = sanitizeText(
              probeError ?? 'Host reported completed without resultPayload or onCommitCompletedResult committer; escalated to uncertain',
            );
            applied = casUpdate(
              "state = 'uncertain', lease_owner = NULL, lease_until = NULL, error = ?, updated_at = ?",
              [msg, nowIso],
            );
          }
        } else if (hostStatus === 'failed') {
          if (replayEvents && replayEvents.length > 0) {
            opts.onReplayEvents?.(raw, freshItem, replayEvents);
          }
          const msg = sanitizeText(probeError ?? 'Host reported operation failed');
          applied = casUpdate(
            "state = 'failed', lease_owner = NULL, lease_until = NULL, error = ?, updated_at = ?",
            [msg, nowIso],
          );
        } else if (hostStatus === 'stopped') {
          // S7.6: Distinguish a turn started on the host and stopped partway (acknowledged_at stamped + distinct
          // hostStatus 'stopped') from an unsent turn cancelled before dispatch (acknowledged_at NULL).
          if (replayEvents && replayEvents.length > 0) {
            opts.onReplayEvents?.(raw, freshItem, replayEvents);
          }
          const msg = sanitizeText(probeError ?? 'Operation started on host and stopped partway');
          applied = casUpdate(
            "state = 'cancelled', lease_owner = NULL, lease_until = NULL, acknowledged_at = COALESCE(acknowledged_at, ?), error = ?, updated_at = ?",
            [nowIso, msg, nowIso],
          );
        } else if (hostStatus === 'cancelled') {
          if (replayEvents && replayEvents.length > 0) {
            opts.onReplayEvents?.(raw, freshItem, replayEvents);
          }
          const msg = sanitizeText(probeError ?? 'Host reported operation cancelled prior to completion');
          applied = casUpdate(
            "state = 'cancelled', lease_owner = NULL, lease_until = NULL, error = ?, updated_at = ?",
            [msg, nowIso],
          );
        } else if (wasAcknowledged) {
          // Once acknowledged by ExecutionHost, NEVER revert back to 'reserved' (even if host later says not_received).
          if (hostStatus === 'running') {
            if (replayEvents && replayEvents.length > 0) {
              opts.onReplayEvents?.(raw, freshItem, replayEvents);
            }
            applied = casUpdate(
              "state = 'acknowledged', lease_owner = NULL, lease_until = NULL, error = NULL, acknowledged_at = COALESCE(acknowledged_at, ?), updated_at = ?",
              [nowIso, nowIso],
            );
          } else {
            const msg = sanitizeText(probeError ?? `Previously acknowledged operation reported host status ${hostStatus}; escalated to uncertain`);
            applied = casUpdate(
              "state = 'uncertain', lease_owner = NULL, lease_until = NULL, error = ?, updated_at = ?",
              [msg, nowIso],
            );
          }
        } else if (hostStatus === 'not_received') {
          applied = casUpdate(
            "state = 'reserved', lease_owner = NULL, lease_until = NULL, next_attempt_at = ?, error = NULL, updated_at = ?",
            [nowIso, nowIso],
          );
        } else if (hostStatus === 'running') {
          if (replayEvents && replayEvents.length > 0) {
            opts.onReplayEvents?.(raw, freshItem, replayEvents);
          }
          applied = casUpdate(
            "state = 'acknowledged', lease_owner = NULL, lease_until = NULL, error = NULL, acknowledged_at = COALESCE(acknowledged_at, ?), updated_at = ?",
            [nowIso, nowIso],
          );
        } else {
          const conservative = Boolean(freshRow.requires_conservative_reconciliation);
          if (conservative) {
            const msg = sanitizeText(probeError ?? `Host status ${hostStatus}; conservative reconciliation refuses blind retry`);
            applied = casUpdate(
              "state = 'uncertain', lease_owner = NULL, lease_until = NULL, error = ?, updated_at = ?",
              [msg, nowIso],
            );
          } else if (freshRow.attempts < maxAttempts) {
            applied = casUpdate(
              "state = 'reserved', lease_owner = NULL, lease_until = NULL, next_attempt_at = ?, error = ?, updated_at = ?",
              [nowIso, sanitizeText(probeError ?? `Retrying non-conservative operation after host status ${hostStatus}`), nowIso],
            );
          } else {
            applied = casUpdate(
              "state = 'failed', lease_owner = NULL, lease_until = NULL, error = ?, updated_at = ?",
              [sanitizeText(probeError ?? `Max attempts (${maxAttempts}) exhausted while host status ${hostStatus}`), nowIso],
            );
          }
        }

        if (!applied) return undefined;
        return { previousState: prev, item: rowToItem(selectRowById(raw, item.operationId)!) };
      });

      if (!resolved) continue;

      const requiresManualResolution = resolved.item.state === 'uncertain';
      reconciled.push({
        operationId: item.operationId,
        previousState: resolved.previousState,
        nextState: resolved.item.state,
        hostStatus,
        requiresManualResolution,
      });

      if (resolved.item.state === 'reserved') revertedToReserved += 1;
      else if (resolved.item.state === 'acknowledged') adoptedAcknowledged += 1;
      else if (resolved.item.state === 'completed') adoptedCompleted += 1;
      else if (resolved.item.state === 'uncertain') {
        remainedUncertain += 1;
        manualResolutionRequired.push(resolved.item);
      } else if (resolved.item.state === 'failed') markedFailed += 1;
      else if (resolved.item.state === 'cancelled') cancelledStopped += 1;
    }

    return {
      reconciled,
      manualResolutionRequired,
      revertedToReserved,
      adoptedAcknowledged,
      adoptedCompleted,
      remainedUncertain,
      markedFailed,
      cancelledStopped,
      paused: Boolean(opts.isPaused?.()),
    };
  }

  getByOperationId(operationId: string): TransactionalOutboxItem | undefined {
    const row = selectRowById(this.db.rawDb, operationId);
    return row ? rowToItem(row) : undefined;
  }

  listUncertain(): TransactionalOutboxItem[] {
    const rows = this.db.rawDb
      .prepare(`SELECT ${SELECT_OUTBOX_COLS} FROM outbox WHERE state = 'uncertain' ORDER BY created_at ASC, rowid ASC`)
      .all() as unknown as OutboxRow[];
    return rows.map(rowToItem);
  }

  listByScope(orderingScope: string): TransactionalOutboxItem[] {
    const rows = this.db.rawDb
      .prepare(`SELECT ${SELECT_OUTBOX_COLS} FROM outbox WHERE ordering_scope = ? ORDER BY created_at ASC, rowid ASC`)
      .all(orderingScope) as unknown as OutboxRow[];
    return rows.map(rowToItem);
  }
}
