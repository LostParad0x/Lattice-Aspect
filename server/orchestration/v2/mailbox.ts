import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type {
  ConversationWakeBridge,
  ConversationWakeNotice,
  WakeDispatchAdapter,
  WakeDispatchResult,
} from '../../../shared/native-architecture-contracts.js';
import {
  DispatchIdSchema,
  IsoTimestampSchema,
  MailboxMessageIdSchema,
  MailboxMessageSchema,
  OperationIdSchema,
  OrchestrationRunIdSchema,
  PersistentAgentIdSchema,
  TaskIdSchema,
  WakeCapabilityModeSchema,
  WakeCapabilitySchema,
  type MailboxMessageRecord,
  type TransactionalOutboxItem,
  type WakeCapability,
  type WakeCapabilityMode,
} from '../../../shared/runtime-contract-v2.js';
import { redactSecrets } from '../../agents/redact.js';
import type { LatticeDb } from '../../db/lattice-db.js';
import type { TransactionalOutbox } from '../../db/outbox.js';

export type MailboxErrorCode =
  | 'NOT_FOUND'
  | 'INVALID_INPUT'
  | 'INVALID_TRANSITION'
  | 'FORBIDDEN'
  | 'CONFLICT';

export class MailboxError extends Error {
  readonly code: MailboxErrorCode;

  constructor(code: MailboxErrorCode, message: string) {
    super(message);
    this.name = 'MailboxError';
    this.code = code;
  }
}

export type MailboxMessageKind = MailboxMessageRecord['kind'];
export type MailboxSenderKind = MailboxMessageRecord['senderKind'];
export type MailboxMessageStatus = MailboxMessageRecord['status'];
export type WakeDeliveryStrategy = 'push_wake' | 'notify_only' | 'retain_for_pull';

export interface RegisteredWakeCapability extends WakeCapability {
  readonly agentId: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly updatedAt: string;
}

export interface RegisterWakeCapabilityInput {
  readonly mode: WakeCapabilityMode;
  readonly maxBatchBytes?: number;
  readonly lastSeenAt?: string;
  readonly metadata?: Readonly<Record<string, unknown>>;
  readonly nowMs?: number;
}

export interface EnqueueMailboxMessageInput {
  readonly id?: string;
  readonly recipientAgentId: string;
  readonly senderKind: MailboxSenderKind;
  readonly senderId: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly dispatchId?: string;
  readonly kind: MailboxMessageKind;
  readonly payload: unknown;
  readonly operationId?: string;
  readonly fencingEpoch?: number;
  readonly requiresConservativeReconciliation?: boolean;
  readonly nowMs?: number;
}

export interface EnqueueMailboxMessageResult {
  readonly message: MailboxMessageRecord;
  readonly outboxItem: TransactionalOutboxItem;
}

export interface DispatchWakeOptions {
  readonly leaseOwner?: string;
  readonly leaseMs?: number;
  readonly conversationId?: string;
  readonly nowMs?: number;
}

export interface MailboxWakeOutcome {
  readonly outcome: WakeDispatchResult['outcome'];
  readonly mode: WakeCapabilityMode;
  readonly strategy: WakeDeliveryStrategy;
  readonly turnExecutionClaimed: boolean;
  readonly retainedPending: boolean;
  readonly message: MailboxMessageRecord;
  readonly outboxItem: TransactionalOutboxItem;
  readonly detail?: string;
  readonly bridgeNotified?: boolean;
}

export interface CheckUpdatesOptions {
  readonly runId?: string;
  readonly maxBatchBytes?: number;
  readonly includeDelivered?: boolean;
  readonly markDelivered?: boolean;
  readonly nowMs?: number;
}

export interface TruthfulWakeStatus {
  readonly agentId: string;
  readonly mode: WakeCapabilityMode;
  readonly strategy: WakeDeliveryStrategy;
  readonly lastSeenAt: string;
  readonly autoWakeSupported: boolean;
  readonly requiresPullCatchUp: boolean;
  readonly pendingCount: number;
}

export interface CheckUpdatesResult {
  readonly messages: MailboxMessageRecord[];
  readonly hasMore: boolean;
  readonly totalMatching: number;
  readonly batchBytes: number;
  readonly maxBatchBytes: number;
  readonly wakeStatus: TruthfulWakeStatus;
}

export interface AcknowledgeResult {
  readonly acknowledgedIds: string[];
  readonly alreadyAcknowledgedIds: string[];
}

export interface AgentMailboxServiceOptions {
  readonly canSubmitManagedWake?: (runId: string, agentId: string) => boolean;
  readonly wakeAdapter?: WakeDispatchAdapter;
  readonly conversationWakeBridge?: ConversationWakeBridge;
  readonly now?: () => Date;
  readonly defaultLeaseOwner?: string;
  readonly defaultLeaseMs?: number;
}

interface WakeCapabilityRow {
  agent_id: string;
  mode: WakeCapabilityMode;
  max_batch_bytes: number;
  last_seen_at: string;
  metadata_json: string;
  updated_at: string;
}

interface MailboxRow {
  id: string;
  recipient_agent_id: string;
  sender_kind: MailboxSenderKind;
  sender_id: string;
  run_id: string | null;
  task_id: string | null;
  dispatch_id: string | null;
  kind: MailboxMessageKind;
  payload_json: string;
  status: MailboxMessageStatus;
  operation_id: string | null;
  created_at: string;
  delivered_at: string | null;
}

const DEFAULT_MAX_BATCH_BYTES = 64 * 1024;
const MAX_ALLOWED_BATCH_BYTES = 16 * 1024 * 1024;
const DEFAULT_LEASE_MS = 30_000;

const WAKE_CAP_COLS = 'agent_id, mode, max_batch_bytes, last_seen_at, metadata_json, updated_at';
const MAILBOX_COLS = 'id, recipient_agent_id, sender_kind, sender_id, run_id, task_id, dispatch_id, kind, payload_json, status, operation_id, created_at, delivered_at';

function toIso(ms: number): string {
  if (!Number.isFinite(ms)) throw new MailboxError('INVALID_INPUT', `Invalid timestamp ms: ${ms}`);
  return new Date(ms).toISOString();
}

function parseMetadata(raw: string): Record<string, unknown> {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>;
    }
  } catch {
    // Fall back to empty metadata on malformed persisted JSON.
  }
  return {};
}

function rowToWakeCapability(row: WakeCapabilityRow): RegisteredWakeCapability {
  const validated = WakeCapabilitySchema.parse({
    mode: row.mode,
    maxBatchBytes: Number(row.max_batch_bytes),
    lastSeenAt: row.last_seen_at,
  });
  return {
    agentId: row.agent_id,
    ...validated,
    metadata: parseMetadata(row.metadata_json),
    updatedAt: row.updated_at,
  };
}

function rowToMailboxMessage(row: MailboxRow): MailboxMessageRecord {
  return MailboxMessageSchema.parse({
    id: row.id,
    recipientAgentId: row.recipient_agent_id,
    senderKind: row.sender_kind,
    senderId: row.sender_id,
    ...(row.run_id !== null ? { runId: row.run_id } : {}),
    ...(row.task_id !== null ? { taskId: row.task_id } : {}),
    ...(row.dispatch_id !== null ? { dispatchId: row.dispatch_id } : {}),
    kind: row.kind,
    payloadJson: row.payload_json,
    status: row.status,
    ...(row.operation_id !== null ? { operationId: row.operation_id } : {}),
    createdAt: row.created_at,
    ...(row.delivered_at !== null ? { deliveredAt: row.delivered_at } : {}),
  });
}

function selectMailboxRow(rawDb: DatabaseSync, id: string): MailboxRow | undefined {
  return rawDb.prepare(`SELECT ${MAILBOX_COLS} FROM mailbox WHERE id = ?`).get(id) as unknown as MailboxRow | undefined;
}

function assertValidOptionalId(schema: { safeParse: (v: unknown) => { success: boolean } }, value: string | undefined, label: string): void {
  if (value !== undefined && !schema.safeParse(value).success) {
    throw new MailboxError('INVALID_INPUT', `Invalid ${label}: ${value}`);
  }
}

/**
 * Durable per-agent wake capability registry and delivery strategy negotiator (`wake_capabilities` table).
 * Covers all 5 wake modes: `native_managed`, `external_auto`, `notification_only`, `disconnected`, `polling_only`.
 */
export class WakeNegotiator {
  private readonly db: LatticeDb;
  private readonly now: () => Date;

  constructor(db: LatticeDb, options: { readonly now?: () => Date } = {}) {
    this.db = db;
    this.now = options.now ?? (() => new Date());
  }

  private nowMs(override?: number): number {
    return override ?? this.now().getTime();
  }

  registerCapability(agentId: string, input: RegisterWakeCapabilityInput): RegisteredWakeCapability {
    if (!PersistentAgentIdSchema.safeParse(agentId).success) {
      throw new MailboxError('INVALID_INPUT', `Invalid agentId: ${agentId}`);
    }
    if (!WakeCapabilityModeSchema.safeParse(input.mode).success) {
      throw new MailboxError('INVALID_INPUT', `Invalid wake mode: ${String(input.mode)}`);
    }
    const maxBatchBytes = input.maxBatchBytes ?? DEFAULT_MAX_BATCH_BYTES;
    if (!Number.isInteger(maxBatchBytes) || maxBatchBytes < 1 || maxBatchBytes > MAX_ALLOWED_BATCH_BYTES) {
      throw new MailboxError('INVALID_INPUT', `maxBatchBytes must be an integer between 1 and ${MAX_ALLOWED_BATCH_BYTES}`);
    }
    const nowIso = toIso(this.nowMs(input.nowMs));
    const lastSeenAt = input.lastSeenAt ?? nowIso;
    if (!IsoTimestampSchema.safeParse(lastSeenAt).success) {
      throw new MailboxError('INVALID_INPUT', `Invalid lastSeenAt timestamp: ${lastSeenAt}`);
    }
    const metadataJson = JSON.stringify(input.metadata ?? {});

    return this.db.transaction((raw) => {
      const agentExists = raw.prepare('SELECT id FROM agents WHERE id = ?').get(agentId) as { id: string } | undefined;
      if (!agentExists) {
        throw new MailboxError('NOT_FOUND', `Agent not found: ${agentId}`);
      }
      raw
        .prepare(
          `INSERT INTO wake_capabilities(agent_id, mode, max_batch_bytes, last_seen_at, metadata_json, updated_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(agent_id) DO UPDATE SET
             mode = excluded.mode,
             max_batch_bytes = excluded.max_batch_bytes,
             last_seen_at = excluded.last_seen_at,
             metadata_json = excluded.metadata_json,
             updated_at = excluded.updated_at`,
        )
        .run(agentId, input.mode, maxBatchBytes, lastSeenAt, metadataJson, nowIso);
      const row = raw
        .prepare(`SELECT ${WAKE_CAP_COLS} FROM wake_capabilities WHERE agent_id = ?`)
        .get(agentId) as unknown as WakeCapabilityRow;
      return rowToWakeCapability(row);
    });
  }

  aliasesForSession(sessionId: string): string[] {
    const rows = this.db.rawDb.prepare(`SELECT agent_id FROM wake_capabilities
      WHERE CASE WHEN json_valid(metadata_json) THEN json_extract(metadata_json, '$.managedSessionId') END = ?`)
      .all(sessionId) as Array<{ agent_id: string }>;
    return rows.map(row => row.agent_id);
  }

  getCapability(agentId: string): RegisteredWakeCapability | undefined {
    const row = this.db.rawDb
      .prepare(`SELECT ${WAKE_CAP_COLS} FROM wake_capabilities WHERE agent_id = ?`)
      .get(agentId) as unknown as WakeCapabilityRow | undefined;
    return row ? rowToWakeCapability(row) : undefined;
  }

  resolveCapability(agentId: string, nowMs?: number): WakeCapability {
    const registered = this.getCapability(agentId);
    if (registered) {
      return {
        mode: registered.mode,
        maxBatchBytes: registered.maxBatchBytes,
        lastSeenAt: registered.lastSeenAt,
      };
    }
    return {
      mode: 'disconnected',
      maxBatchBytes: DEFAULT_MAX_BATCH_BYTES,
      lastSeenAt: toIso(this.nowMs(nowMs)),
    };
  }

  listCapabilities(mode?: WakeCapabilityMode): RegisteredWakeCapability[] {
    if (mode !== undefined && !WakeCapabilityModeSchema.safeParse(mode).success) {
      throw new MailboxError('INVALID_INPUT', `Invalid wake mode filter: ${String(mode)}`);
    }
    const rows = (mode !== undefined
      ? this.db.rawDb.prepare(`SELECT ${WAKE_CAP_COLS} FROM wake_capabilities WHERE mode = ? ORDER BY agent_id ASC`).all(mode)
      : this.db.rawDb.prepare(`SELECT ${WAKE_CAP_COLS} FROM wake_capabilities ORDER BY agent_id ASC`).all()
    ) as unknown as WakeCapabilityRow[];
    return rows.map(rowToWakeCapability);
  }

  heartbeat(agentId: string, nowMs?: number): RegisteredWakeCapability {
    const nowIso = toIso(this.nowMs(nowMs));
    return this.db.transaction((raw) => {
      const updated = raw
        .prepare('UPDATE wake_capabilities SET last_seen_at = ?, updated_at = ? WHERE agent_id = ?')
        .run(nowIso, nowIso, agentId);
      if (updated.changes !== 1) {
        throw new MailboxError('NOT_FOUND', `Wake capability not registered for agent: ${agentId}`);
      }
      const row = raw
        .prepare(`SELECT ${WAKE_CAP_COLS} FROM wake_capabilities WHERE agent_id = ?`)
        .get(agentId) as unknown as WakeCapabilityRow;
      return rowToWakeCapability(row);
    });
  }

  setMode(agentId: string, mode: WakeCapabilityMode, options: { readonly nowMs?: number } = {}): RegisteredWakeCapability {
    if (!WakeCapabilityModeSchema.safeParse(mode).success) {
      throw new MailboxError('INVALID_INPUT', `Invalid wake mode: ${String(mode)}`);
    }
    const nowIso = toIso(this.nowMs(options.nowMs));
    return this.db.transaction((raw) => {
      const updated = raw
        .prepare('UPDATE wake_capabilities SET mode = ?, last_seen_at = ?, updated_at = ? WHERE agent_id = ?')
        .run(mode, nowIso, nowIso, agentId);
      if (updated.changes !== 1) {
        throw new MailboxError('NOT_FOUND', `Wake capability not registered for agent: ${agentId}`);
      }
      const row = raw
        .prepare(`SELECT ${WAKE_CAP_COLS} FROM wake_capabilities WHERE agent_id = ?`)
        .get(agentId) as unknown as WakeCapabilityRow;
      return rowToWakeCapability(row);
    });
  }

  negotiateStrategy(capability: Pick<WakeCapability, 'mode'>): WakeDeliveryStrategy {
    switch (capability.mode) {
      case 'native_managed':
      case 'external_auto':
        return 'push_wake';
      case 'notification_only':
        return 'notify_only';
      case 'disconnected':
      case 'polling_only':
        return 'retain_for_pull';
    }
  }
}

/**
 * Durable event-driven agent mailbox built atop `LatticeDb`, `TransactionalOutbox`, and `WakeNegotiator`.
 * Atomically persists mail + `mailbox_wake` outbox entries, dispatches push wakes immediately for
 * `native_managed`/`external_auto` (zero polling), emits non-executing notifications for `notification_only`,
 * and retains durable `pending` mail for `disconnected`/`polling_only` pull reconciliation.
 */
export class AgentMailboxService {
  private readonly canSubmitManagedWake?: AgentMailboxServiceOptions['canSubmitManagedWake'];
  private readonly submitting = new Set<string>();

  isSubmitting(operationId: string): boolean {
    return this.submitting.has(operationId);
  }

  private readonly db: LatticeDb;
  private readonly outbox: TransactionalOutbox;
  private readonly wakeNegotiator: WakeNegotiator;
  private readonly wakeAdapter?: WakeDispatchAdapter;
  private readonly conversationWakeBridge?: ConversationWakeBridge;
  private readonly now: () => Date;
  private readonly defaultLeaseOwner: string;
  private readonly defaultLeaseMs: number;
  private markedSqliteOnly = false;

  constructor(
    db: LatticeDb,
    outbox: TransactionalOutbox,
    wakeNegotiator: WakeNegotiator,
    options: AgentMailboxServiceOptions = {},
  ) {
    this.db = db;
    this.outbox = outbox;
    this.wakeNegotiator = wakeNegotiator;
    this.wakeAdapter = options.wakeAdapter;
    this.canSubmitManagedWake = options.canSubmitManagedWake;
    this.conversationWakeBridge = options.conversationWakeBridge;
    this.now = options.now ?? (() => new Date());
    this.defaultLeaseOwner = options.defaultLeaseOwner ?? 'mailbox-dispatcher';
    this.defaultLeaseMs = options.defaultLeaseMs ?? DEFAULT_LEASE_MS;
  }

  private nowMs(override?: number): number {
    return override ?? this.now().getTime();
  }

  enqueueMessage(input: EnqueueMailboxMessageInput): EnqueueMailboxMessageResult {
    const id = input.id ?? `mail_${randomUUID()}`;
    if (!MailboxMessageIdSchema.safeParse(id).success) {
      throw new MailboxError('INVALID_INPUT', `Invalid mailbox message id: ${id}`);
    }
    if (!PersistentAgentIdSchema.safeParse(input.recipientAgentId).success) {
      throw new MailboxError('INVALID_INPUT', `Invalid recipientAgentId: ${input.recipientAgentId}`);
    }
    if (!input.senderId.trim()) {
      throw new MailboxError('INVALID_INPUT', 'senderId must be non-empty');
    }
    assertValidOptionalId(OrchestrationRunIdSchema, input.runId, 'runId');
    assertValidOptionalId(TaskIdSchema, input.taskId, 'taskId');
    assertValidOptionalId(DispatchIdSchema, input.dispatchId, 'dispatchId');

    const operationId = input.operationId ?? `op_mail_${id}`;
    if (!OperationIdSchema.safeParse(operationId).success) {
      throw new MailboxError('INVALID_INPUT', `Invalid operationId: ${operationId}`);
    }

    const payloadJson = typeof input.payload === 'string' ? input.payload : JSON.stringify(input.payload ?? {});
    const nowMs = this.nowMs(input.nowMs);
    const nowIso = toIso(nowMs);
    const conservative = input.requiresConservativeReconciliation ?? true;

    const result = this.db.transaction((raw) => {
      if (selectMailboxRow(raw, id)) {
        throw new MailboxError('CONFLICT', `Mailbox message already exists: ${id}`);
      }
      const agentExists = raw.prepare('SELECT id FROM agents WHERE id = ?').get(input.recipientAgentId) as { id: string } | undefined;
      if (!agentExists) {
        throw new MailboxError('NOT_FOUND', `Recipient agent not found: ${input.recipientAgentId}`);
      }
      if (!this.markedSqliteOnly) {
        this.db.markSqliteOnlyFeature('orchestration_v2');
      }

      raw
        .prepare(
          `INSERT INTO mailbox(
            id, recipient_agent_id, sender_kind, sender_id, run_id, task_id, dispatch_id,
            kind, payload_json, status, operation_id, created_at, delivered_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?, NULL)`,
        )
        .run(
          id,
          input.recipientAgentId,
          input.senderKind,
          input.senderId.trim(),
          input.runId ?? null,
          input.taskId ?? null,
          input.dispatchId ?? null,
          input.kind,
          payloadJson,
          operationId,
          nowIso,
        );

      const { item: outboxItem } = this.outbox.enqueueInTx(raw, {
        operationId,
        orderingScope: `mailbox:${input.recipientAgentId}`,
        fencingEpoch: input.fencingEpoch ?? 0,
        kind: 'mailbox_wake',
        requiresConservativeReconciliation: conservative,
        payloadJson: JSON.stringify({
          mailboxMessageId: id,
          recipientAgentId: input.recipientAgentId,
          kind: input.kind,
          ...(input.runId !== undefined ? { runId: input.runId } : {}),
          ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
          ...(input.dispatchId !== undefined ? { dispatchId: input.dispatchId } : {}),
        }),
        nowMs,
      });

      return {
        message: rowToMailboxMessage(selectMailboxRow(raw, id)!),
        outboxItem,
      };
    });
    this.markedSqliteOnly = true;
    return result;
  }

  /**
   * Durable alias for `enqueueMessage()`: atomically persists the mailbox row and its conservative
   * `mailbox_wake` outbox entry inside the same `BEGIN IMMEDIATE` transaction.
   */
  send(input: EnqueueMailboxMessageInput): EnqueueMailboxMessageResult {
    return this.enqueueMessage(input);
  }

  /**
   * Atomically persists a durable mailbox message + outbox entry and immediately performs
   * event-driven wake negotiation/dispatch for that exact message (zero polling for
   * `native_managed` and `external_auto`).
   */
  async enqueueAndDispatch(
    input: EnqueueMailboxMessageInput,
    options: DispatchWakeOptions = {},
  ): Promise<MailboxWakeOutcome> {
    const { message } = this.enqueueMessage(input);
    const outcome = await this.dispatchMessageWake(message.recipientAgentId, message.id, {
      ...options,
      nowMs: options.nowMs ?? input.nowMs,
    });
    if (!outcome) {
      const currentOutbox = this.outbox.getByOperationId(message.operationId!);
      const capability = this.wakeNegotiator.resolveCapability(message.recipientAgentId, options.nowMs ?? input.nowMs);
      const strategy = this.wakeNegotiator.negotiateStrategy(capability);
      return {
        outcome: 'queued_for_pull',
        mode: capability.mode,
        strategy,
        turnExecutionClaimed: false,
        retainedPending: true,
        message: this.getMessage(message.id)!,
        outboxItem: currentOutbox!,
        detail: 'Queued behind an earlier in-flight mailbox wake in the same agent orderingScope',
      };
    }
    return outcome;
  }

  /**
   * Startup reconciliation for mailbox wakes: transitions any `mailbox_wake` outbox rows left in
   * `'submitting'` from an earlier crashed/restarted process into `'uncertain'` without replaying
   * them, so interrupted wakes never block future wakes for that agent.
   */
  reconcileInterruptedWakesOnStartup(nowMs?: number): TransactionalOutboxItem[] {
    return this.outbox.reclaimStaleSubmittingForKind('mailbox_wake', {
      nowMs: this.nowMs(nowMs),
      onlyExpired: false,
      reason: 'Interrupted before wake completed; reconciled on startup without automatic replay',
    });
  }

  /**
   * Claims and dispatches the wake for a specific `messageId` addressed to `recipientAgentId`.
   * Reclaims expired `submitting` leases first, delivers the targeted message rather than an
   * earlier queued `wake: false` message, and is never permanently blocked by a prior `'uncertain'`
   * interrupted wake in the same agent orderingScope.
   */
  async dispatchMessageWake(
    recipientAgentId: string,
    messageId: string,
    options: DispatchWakeOptions = {},
  ): Promise<MailboxWakeOutcome | undefined> {
    if (!PersistentAgentIdSchema.safeParse(recipientAgentId).success) {
      throw new MailboxError('INVALID_INPUT', `Invalid recipientAgentId: ${recipientAgentId}`);
    }
    if (!MailboxMessageIdSchema.safeParse(messageId).success) {
      throw new MailboxError('INVALID_INPUT', `Invalid messageId: ${messageId}`);
    }
    const nowMs = this.nowMs(options.nowMs);
    const leaseOwner = options.leaseOwner ?? this.defaultLeaseOwner;
    const leaseMs = options.leaseMs ?? this.defaultLeaseMs;

    this.outbox.reclaimStaleSubmittingForKind('mailbox_wake', { nowMs, onlyExpired: true });

    const message = this.getMessage(messageId);
    if (!message) {
      throw new MailboxError('NOT_FOUND', `Mailbox message not found: ${messageId}`);
    }
    if (message.recipientAgentId !== recipientAgentId) {
      throw new MailboxError('FORBIDDEN', `Mailbox message ${messageId} is addressed to ${message.recipientAgentId}, not ${recipientAgentId}`);
    }
    if (!message.operationId) {
      throw new MailboxError('INVALID_INPUT', `Mailbox message ${messageId} has no outbox operationId`);
    }

    const claimed = this.outbox.claimByOperationId(message.operationId, {
      leaseOwner,
      leaseMs,
      nowMs,
      allowBypassReserved: true,
      allowBypassUncertain: true,
    });
    if (!claimed) return undefined;

    return this.executeClaimedWake(recipientAgentId, claimed, options, nowMs, leaseOwner);
  }

  /**
   * Retries a failed wake for an existing pending mailbox message without creating a duplicate
   * mailbox row: leaves the prior `'failed'` outbox entry immutable, enqueues one fresh
   * `mailbox_wake` outbox operation pointing to the same `messageId`, updates `mailbox.operation_id`,
   * and dispatches it. Refuses to auto-replay `'uncertain'` outbox entries (preserving conservative
   * reconciliation).
   */
  async retryFailedMessageWake(
    recipientAgentId: string,
    messageId: string,
    options: DispatchWakeOptions & { readonly retryOperationId?: string } = {},
  ): Promise<MailboxWakeOutcome | undefined> {
    if (!PersistentAgentIdSchema.safeParse(recipientAgentId).success) {
      throw new MailboxError('INVALID_INPUT', `Invalid recipientAgentId: ${recipientAgentId}`);
    }
    if (!MailboxMessageIdSchema.safeParse(messageId).success) {
      throw new MailboxError('INVALID_INPUT', `Invalid messageId: ${messageId}`);
    }
    const nowMs = this.nowMs(options.nowMs);
    this.outbox.reclaimStaleSubmittingForKind('mailbox_wake', { nowMs, onlyExpired: true });

    const initial = this.getMessage(messageId);
    if (!initial) {
      throw new MailboxError('NOT_FOUND', `Mailbox message not found: ${messageId}`);
    }
    if (initial.recipientAgentId !== recipientAgentId) {
      throw new MailboxError('FORBIDDEN', `Mailbox message ${messageId} is addressed to ${initial.recipientAgentId}, not ${recipientAgentId}`);
    }
    if (initial.status !== 'pending') {
      return undefined;
    }

    const plan = this.db.transaction((raw):
      | { readonly kind: 'dispatch' }
      | { readonly kind: 'skip' }
      | { readonly kind: 'uncertain'; readonly message: MailboxMessageRecord; readonly outboxItem: TransactionalOutboxItem } => {
      const row = selectMailboxRow(raw, messageId);
      if (!row || row.status !== 'pending' || !row.operation_id) {
        return { kind: 'skip' };
      }
      const currentOutbox = this.outbox.getByOperationId(row.operation_id);
      if (!currentOutbox) {
        return { kind: 'skip' };
      }
      if (currentOutbox.state === 'reserved') {
        return { kind: 'dispatch' };
      }
      if (currentOutbox.state === 'uncertain') {
        return { kind: 'uncertain', message: rowToMailboxMessage(row), outboxItem: currentOutbox };
      }
      if (currentOutbox.state !== 'failed') {
        return { kind: 'skip' };
      }
      const retryOpId = options.retryOperationId ?? `op_mr_${randomUUID().replace(/-/g, '').slice(0, 20)}`;
      if (!OperationIdSchema.safeParse(retryOpId).success) {
        throw new MailboxError('INVALID_INPUT', `Invalid retryOperationId: ${retryOpId}`);
      }
      this.outbox.enqueueInTx(raw, {
        operationId: retryOpId,
        orderingScope: `mailbox:${recipientAgentId}`,
        fencingEpoch: currentOutbox.fencingEpoch,
        kind: 'mailbox_wake',
        requiresConservativeReconciliation: true,
        payloadJson: currentOutbox.payloadJson,
        nowMs,
      });
      raw
        .prepare("UPDATE mailbox SET operation_id = ? WHERE id = ? AND status = 'pending' AND operation_id = ?")
        .run(retryOpId, messageId, currentOutbox.operationId);
      return { kind: 'dispatch' };
    });

    if (plan.kind === 'uncertain') {
      const capability = this.wakeNegotiator.resolveCapability(recipientAgentId, nowMs);
      const strategy = this.wakeNegotiator.negotiateStrategy(capability);
      return {
        outcome: 'failed',
        mode: capability.mode,
        strategy,
        turnExecutionClaimed: false,
        retainedPending: true,
        message: plan.message,
        outboxItem: plan.outboxItem,
        detail: 'Previous wake outcome is uncertain and requires reconciliation before retrying.',
      };
    }
    if (plan.kind === 'skip') {
      return undefined;
    }
    return this.dispatchMessageWake(recipientAgentId, messageId, options);
  }

  /**
   * Claims the oldest due `mailbox_wake` outbox item for `recipientAgentId`, resolves its current
   * `WakeCapability`, executes the mode-appropriate strategy, and settles both `mailbox` and `outbox`.
   */
  async dispatchNextWake(
    recipientAgentId: string,
    options: DispatchWakeOptions = {},
  ): Promise<MailboxWakeOutcome | undefined> {
    const nowMs = this.nowMs(options.nowMs);
    const leaseOwner = options.leaseOwner ?? this.defaultLeaseOwner;
    const leaseMs = options.leaseMs ?? this.defaultLeaseMs;
    this.outbox.reclaimStaleSubmittingForKind('mailbox_wake', { nowMs, onlyExpired: true });
    const claimed = this.outbox.claimNext({
      leaseOwner,
      leaseMs,
      orderingScope: `mailbox:${recipientAgentId}`,
      nowMs,
    });
    if (!claimed) return undefined;

    return this.executeClaimedWake(recipientAgentId, claimed, options, nowMs, leaseOwner);
  }

  private async executeClaimedWake(
    recipientAgentId: string,
    claimed: TransactionalOutboxItem,
    options: DispatchWakeOptions,
    nowMs: number,
    leaseOwner: string,
  ): Promise<MailboxWakeOutcome> {

    const payload = JSON.parse(claimed.payloadJson) as { mailboxMessageId?: string };
    const messageId = payload.mailboxMessageId;
    if (!messageId) {
      const failedOutbox = this.outbox.markFailed(claimed.operationId, 'Missing mailboxMessageId in outbox payload', {
        leaseOwner,
        expectedFencingEpoch: claimed.fencingEpoch,
        nowMs,
      });
      throw new MailboxError('INVALID_INPUT', `Malformed mailbox outbox item ${failedOutbox.operationId}`);
    }

    const message = this.getMessage(messageId);
    if (!message) {
      this.outbox.markFailed(claimed.operationId, `Mailbox message not found: ${messageId}`, {
        leaseOwner,
        expectedFencingEpoch: claimed.fencingEpoch,
        nowMs,
      });
      throw new MailboxError('NOT_FOUND', `Mailbox message not found: ${messageId}`);
    }

    const capability = this.wakeNegotiator.resolveCapability(recipientAgentId, nowMs);
    const strategy = this.wakeNegotiator.negotiateStrategy(capability);

    if (strategy === 'retain_for_pull') {
      const completedOutbox = this.outbox.markCompleted(claimed.operationId, {
        leaseOwner,
        expectedFencingEpoch: claimed.fencingEpoch,
        nowMs,
      });
      return {
        outcome: 'queued_for_pull',
        mode: capability.mode,
        strategy,
        turnExecutionClaimed: false,
        retainedPending: true,
        message,
        outboxItem: completedOutbox,
        detail: `Agent mode=${capability.mode}; retained durable pending mail for pull reconciliation`,
      };
    }

    if (strategy === 'notify_only') {
      let notifyOutcome: WakeDispatchResult['outcome'] = 'notified';
      let detail: string | undefined;
      let bridgeNotified: boolean | undefined;

      try {
        if (this.wakeAdapter) {
          const adapterRes = await this.wakeAdapter.dispatch({ message, capability });
          // notification_only NEVER claims turn execution regardless of adapter label.
          notifyOutcome = adapterRes.outcome === 'failed' ? 'failed' : 'notified';
          detail = adapterRes.detail;
        }
        if (this.conversationWakeBridge && options.conversationId) {
          const notice: ConversationWakeNotice = {
            conversationId: options.conversationId,
            agentId: recipientAgentId,
            ...(message.runId !== undefined ? { runId: message.runId } : {}),
            ...(message.taskId !== undefined ? { taskId: message.taskId } : {}),
            mailboxMessageId: message.id,
            reason: `mailbox:${message.kind}`,
            createdAt: toIso(nowMs),
          };
          const bridgeRes = await this.conversationWakeBridge.notifyWake(notice);
          bridgeNotified = bridgeRes.delivered;
          if (!detail && bridgeRes.detail) detail = bridgeRes.detail;
        }
      } catch (error) {
        const safeErr = redactSecrets(error instanceof Error ? error.message : String(error));
        const uncertainOutbox = this.outbox.markUncertain(claimed.operationId, safeErr, {
          leaseOwner,
          expectedFencingEpoch: claimed.fencingEpoch,
          nowMs,
        });
        return {
          outcome: 'failed',
          mode: capability.mode,
          strategy,
          turnExecutionClaimed: false,
          retainedPending: true,
          message,
          outboxItem: uncertainOutbox,
          detail: safeErr,
        };
      }

      if (notifyOutcome === 'failed') {
        const failedOutbox = this.outbox.markFailed(claimed.operationId, detail ?? 'Notification dispatch failed', {
          leaseOwner,
          expectedFencingEpoch: claimed.fencingEpoch,
          nowMs,
        });
        return {
          outcome: 'failed',
          mode: capability.mode,
          strategy,
          turnExecutionClaimed: false,
          retainedPending: true,
          message,
          outboxItem: failedOutbox,
          detail,
          bridgeNotified,
        };
      }

      const completedOutbox = this.outbox.markCompleted(claimed.operationId, {
        leaseOwner,
        expectedFencingEpoch: claimed.fencingEpoch,
        nowMs,
      });
      return {
        outcome: 'notified',
        mode: capability.mode,
        strategy,
        turnExecutionClaimed: false,
        retainedPending: true,
        message,
        outboxItem: completedOutbox,
        detail: detail ?? 'Notification emitted without claiming turn execution; message retained pending',
        bridgeNotified,
      };
    }

    // strategy === 'push_wake' (`native_managed` or `external_auto`)
    if (!this.wakeAdapter) {
      const uncertainOutbox = this.outbox.markUncertain(claimed.operationId, 'No WakeDispatchAdapter configured for push wake', {
        leaseOwner,
        expectedFencingEpoch: claimed.fencingEpoch,
        nowMs,
      });
      return {
        outcome: 'failed',
        mode: capability.mode,
        strategy,
        turnExecutionClaimed: false,
        retainedPending: true,
        message,
        outboxItem: uncertainOutbox,
        detail: 'No WakeDispatchAdapter configured for push wake',
      };
    }

    const isSubmissionCurrent = () => {
      const item = this.outbox.getByOperationId(claimed.operationId);
      const live = this.getMessage(message.id);
      return item?.state === 'submitting' && item.fencingEpoch === claimed.fencingEpoch
        && item.leaseOwner === leaseOwner && live?.operationId === claimed.operationId && live.status === 'pending'
        && (capability.mode !== 'native_managed' || !message.runId || this.canSubmitManagedWake?.(message.runId, recipientAgentId) !== false);
    };
    let dispatchRes: WakeDispatchResult;
    this.submitting.add(claimed.operationId);
    try {
      dispatchRes = isSubmissionCurrent() ? await this.wakeAdapter.dispatch({ message, capability, isSubmissionCurrent })
        : { outcome: 'failed', mode: capability.mode, detail: 'Wake refused while stopped or superseded.', preSubmitRefusal: true };
    } catch (error) {
      const safeErr = redactSecrets(error instanceof Error ? error.message : String(error));
      const uncertainOutbox = this.outbox.markUncertain(claimed.operationId, safeErr, {
        leaseOwner,
        expectedFencingEpoch: claimed.fencingEpoch,
        nowMs,
      });
      return {
        outcome: 'failed',
        mode: capability.mode,
        strategy,
        turnExecutionClaimed: false,
        retainedPending: true,
        message,
        outboxItem: uncertainOutbox,
        detail: safeErr,
      };
    } finally {
      this.submitting.delete(claimed.operationId);
    }

    let current = this.outbox.getByOperationId(claimed.operationId);
    const live = this.getMessage(message.id);
    if (current && current.fencingEpoch === claimed.fencingEpoch && live?.operationId === claimed.operationId) {
      if (dispatchRes.preSubmitRefusal && current.state === 'uncertain') {
        current = this.outbox.markFailed(claimed.operationId, dispatchRes.detail ?? 'Cancelled before sending.',
          { forceRecovery: true, expectedFencingEpoch: claimed.fencingEpoch, nowMs });
      } else if (current.state === 'submitting' && current.leaseOwner === leaseOwner
        && (dispatchRes.uncertain || (dispatchRes.outcome === 'delivered' && !isSubmissionCurrent()))) {
        current = this.outbox.markUncertain(claimed.operationId, dispatchRes.detail ?? 'Wake outcome unknown.',
          { leaseOwner, expectedFencingEpoch: claimed.fencingEpoch, nowMs });
      }
    }
    if (!current || current.state !== 'submitting' || current.fencingEpoch !== claimed.fencingEpoch
      || current.leaseOwner !== leaseOwner || live?.operationId !== claimed.operationId || live.status !== 'pending') {
      return {
        outcome: 'failed', mode: capability.mode, strategy, turnExecutionClaimed: false, retainedPending: live?.status === 'pending',
        message: live ?? message, outboxItem: current ?? claimed, detail: 'Wake stopped or superseded during submission.',
      };
    }

    if (dispatchRes.outcome === 'delivered') {
      const nowIso = toIso(nowMs);
      const { updatedMessage, completedOutbox } = this.db.transaction((raw) => {
        raw
          .prepare("UPDATE mailbox SET status = 'delivered', delivered_at = COALESCE(delivered_at, ?) WHERE id = ? AND status = 'pending'")
          .run(nowIso, message.id);
        this.outbox.markAcknowledged(claimed.operationId, {
          leaseOwner,
          expectedFencingEpoch: claimed.fencingEpoch,
          nowMs,
        });
        const settled = this.outbox.markCompleted(claimed.operationId, {
          leaseOwner,
          expectedFencingEpoch: claimed.fencingEpoch,
          nowMs,
        });
        return {
          updatedMessage: rowToMailboxMessage(selectMailboxRow(raw, message.id)!),
          completedOutbox: settled,
        };
      });

      let bridgeNotified: boolean | undefined;
      if (this.conversationWakeBridge && options.conversationId) {
        const bridgeRes = await this.conversationWakeBridge.notifyWake({
          conversationId: options.conversationId,
          agentId: recipientAgentId,
          ...(message.runId !== undefined ? { runId: message.runId } : {}),
          ...(message.taskId !== undefined ? { taskId: message.taskId } : {}),
          mailboxMessageId: message.id,
          reason: `mailbox:${message.kind}`,
          createdAt: nowIso,
        });
        bridgeNotified = bridgeRes.delivered;
      }

      return {
        outcome: 'delivered',
        mode: capability.mode,
        strategy,
        turnExecutionClaimed: true,
        retainedPending: false,
        message: updatedMessage,
        outboxItem: completedOutbox,
        detail: dispatchRes.detail,
        bridgeNotified,
      };
    }

    if (dispatchRes.outcome === 'queued_for_pull' || dispatchRes.outcome === 'notified') {
      const completedOutbox = this.outbox.markCompleted(claimed.operationId, {
        leaseOwner,
        expectedFencingEpoch: claimed.fencingEpoch,
        nowMs,
      });
      return {
        outcome: dispatchRes.outcome,
        mode: capability.mode,
        strategy,
        turnExecutionClaimed: false,
        retainedPending: true,
        message,
        outboxItem: completedOutbox,
        detail: dispatchRes.detail,
      };
    }

    const failedOutbox = this.outbox.markFailed(claimed.operationId, dispatchRes.detail ?? 'Wake dispatch failed', {
      leaseOwner,
      expectedFencingEpoch: claimed.fencingEpoch,
      nowMs,
    });
    return {
      outcome: 'failed',
      mode: capability.mode,
      strategy,
      turnExecutionClaimed: false,
      retainedPending: true,
      message,
      outboxItem: failedOutbox,
      detail: dispatchRes.detail,
    };
  }

  /**
   * Returns truthful wake status for any client/agent kind (`native_managed`, `external_auto`,
   * `notification_only`, `disconnected`, `polling_only`), including whether automatic push wake
   * is supported or pull catch-up via `checkUpdates` is required.
   */
  getWakeStatus(recipientAgentId: string, nowMs?: number): TruthfulWakeStatus {
    if (!PersistentAgentIdSchema.safeParse(recipientAgentId).success) {
      throw new MailboxError('INVALID_INPUT', `Invalid recipientAgentId: ${recipientAgentId}`);
    }
    const capability = this.wakeNegotiator.resolveCapability(recipientAgentId, nowMs);
    const strategy = this.wakeNegotiator.negotiateStrategy(capability);
    const row = this.db.rawDb
      .prepare("SELECT COUNT(*) AS count FROM mailbox WHERE recipient_agent_id = ? AND status = 'pending'")
      .get(recipientAgentId) as { count: number };
    return {
      agentId: recipientAgentId,
      mode: capability.mode,
      strategy,
      lastSeenAt: capability.lastSeenAt,
      autoWakeSupported: strategy === 'push_wake',
      requiresPullCatchUp: strategy !== 'push_wake',
      pendingCount: Number(row.count),
    };
  }

  /**
   * Pull reconciliation for disconnected, polling-only, or reconnecting agents.
   * Respects `maxBatchBytes` from the agent's registered `WakeCapability` (or explicit override).
   */
  checkUpdates(recipientAgentId: string, options: CheckUpdatesOptions = {}): CheckUpdatesResult {
    if (!PersistentAgentIdSchema.safeParse(recipientAgentId).success) {
      throw new MailboxError('INVALID_INPUT', `Invalid recipientAgentId: ${recipientAgentId}`);
    }
    assertValidOptionalId(OrchestrationRunIdSchema, options.runId, 'runId');
    const capability = this.wakeNegotiator.resolveCapability(recipientAgentId, options.nowMs);
    const strategy = this.wakeNegotiator.negotiateStrategy(capability);
    const maxBatchBytes = options.maxBatchBytes ?? capability.maxBatchBytes;
    if (!Number.isInteger(maxBatchBytes) || maxBatchBytes < 1) {
      throw new MailboxError('INVALID_INPUT', `maxBatchBytes must be a positive integer: ${String(maxBatchBytes)}`);
    }

    const statusFilter = options.includeDelivered ? "('pending', 'delivered')" : "('pending')";
    const nowIso = toIso(this.nowMs(options.nowMs));

    const selectAndBatch = (raw: DatabaseSync): CheckUpdatesResult => {
      const rows = (options.runId !== undefined
        ? raw
          .prepare(
            `SELECT ${MAILBOX_COLS} FROM mailbox
             WHERE recipient_agent_id = ? AND run_id = ? AND status IN ${statusFilter}
             ORDER BY created_at ASC, rowid ASC`,
          )
          .all(recipientAgentId, options.runId)
        : raw
          .prepare(
            `SELECT ${MAILBOX_COLS} FROM mailbox
             WHERE recipient_agent_id = ? AND status IN ${statusFilter}
             ORDER BY created_at ASC, rowid ASC`,
          )
          .all(recipientAgentId)) as unknown as MailboxRow[];

      const selected: MailboxMessageRecord[] = [];
      let batchBytes = 0;

      for (const row of rows) {
        const size = Buffer.byteLength(row.payload_json, 'utf8');
        if (selected.length > 0 && batchBytes + size > maxBatchBytes) {
          break;
        }
        selected.push(rowToMailboxMessage(row));
        batchBytes += size;
      }

      if (options.markDelivered && selected.length > 0) {
        for (let i = 0; i < selected.length; i += 1) {
          const msg = selected[i];
          if (msg && msg.status === 'pending') {
            raw
              .prepare("UPDATE mailbox SET status = 'delivered', delivered_at = COALESCE(delivered_at, ?) WHERE id = ? AND status = 'pending'")
              .run(nowIso, msg.id);
            selected[i] = rowToMailboxMessage(selectMailboxRow(raw, msg.id)!);
          }
        }
      }

      const pendingRow = (options.runId !== undefined
        ? raw
          .prepare("SELECT COUNT(*) AS count FROM mailbox WHERE recipient_agent_id = ? AND run_id = ? AND status = 'pending'")
          .get(recipientAgentId, options.runId)
        : raw
          .prepare("SELECT COUNT(*) AS count FROM mailbox WHERE recipient_agent_id = ? AND status = 'pending'")
          .get(recipientAgentId)) as { count: number };

      return {
        messages: selected,
        hasMore: selected.length < rows.length,
        totalMatching: rows.length,
        batchBytes,
        maxBatchBytes,
        wakeStatus: {
          agentId: recipientAgentId,
          mode: capability.mode,
          strategy,
          lastSeenAt: capability.lastSeenAt,
          autoWakeSupported: strategy === 'push_wake',
          requiresPullCatchUp: strategy !== 'push_wake',
          pendingCount: Number(pendingRow.count),
        },
      };
    };

    return options.markDelivered
      ? this.db.transaction((raw) => selectAndBatch(raw))
      : selectAndBatch(this.db.rawDb);
  }

  /**
   * Durably acknowledges mailbox messages belonging to `recipientAgentId` (and `options.runId` when scoped).
   * Validates EVERY requested message ID before executing ANY mutation to `mailbox` or `outbox` (all-or-nothing).
   */
  acknowledge(
    recipientAgentId: string,
    messageIds: readonly string[],
    options: { readonly runId?: string; readonly nowMs?: number } = {},
  ): AcknowledgeResult {
    if (!PersistentAgentIdSchema.safeParse(recipientAgentId).success) {
      throw new MailboxError('INVALID_INPUT', `Invalid recipientAgentId: ${recipientAgentId}`);
    }
    assertValidOptionalId(OrchestrationRunIdSchema, options.runId, 'runId');
    const uniqueIds = [...new Set(messageIds)];
    if (uniqueIds.length === 0) {
      return { acknowledgedIds: [], alreadyAcknowledgedIds: [] };
    }
    const nowIso = toIso(this.nowMs(options.nowMs));

    return this.db.transaction((raw) => {
      const toAcknowledge: MailboxRow[] = [];
      const alreadyAcknowledgedIds: string[] = [];

      // Phase 1: Validate every requested ID before mutating any mailbox or outbox row.
      for (const id of uniqueIds) {
        const row = selectMailboxRow(raw, id);
        if (!row) {
          throw new MailboxError('NOT_FOUND', `Mailbox message not found: ${id}`);
        }
        if (row.recipient_agent_id !== recipientAgentId) {
          throw new MailboxError('FORBIDDEN', `Agent ${recipientAgentId} cannot acknowledge mail addressed to ${row.recipient_agent_id}`);
        }
        if (options.runId !== undefined && row.run_id !== options.runId) {
          throw new MailboxError(
            'FORBIDDEN',
            `Mailbox message ${id} belongs to run ${row.run_id ?? '<none>'}, not authorized run ${options.runId}.`,
          );
        }
        if (row.status === 'expired') {
          throw new MailboxError('INVALID_TRANSITION', `Cannot acknowledge expired mailbox message: ${id}`);
        }
        if (row.status === 'acknowledged') {
          alreadyAcknowledgedIds.push(id);
          continue;
        }
        toAcknowledge.push(row);
      }

      // Phase 2: All validations succeeded; apply mutations atomically inside the transaction.
      const acknowledgedIds: string[] = [];
      for (const row of toAcknowledge) {
        raw
          .prepare("UPDATE mailbox SET status = 'acknowledged', delivered_at = COALESCE(delivered_at, ?) WHERE id = ?")
          .run(nowIso, row.id);
        if (row.operation_id) {
          raw
            .prepare(
              `UPDATE outbox
               SET state = 'cancelled', lease_owner = NULL, lease_until = NULL,
                   error = COALESCE(error, 'Resolved by mailbox acknowledgement'), updated_at = ?
               WHERE operation_id = ? AND state IN ('reserved', 'uncertain')`,
            )
            .run(nowIso, row.operation_id);
        }
        acknowledgedIds.push(row.id);
      }

      return { acknowledgedIds, alreadyAcknowledgedIds };
    });
  }

  expirePendingBefore(olderThanIso: string): number {
    if (!IsoTimestampSchema.safeParse(olderThanIso).success) {
      throw new MailboxError('INVALID_INPUT', `Invalid olderThanIso: ${olderThanIso}`);
    }
    return this.db.transaction((raw) => {
      const res = raw
        .prepare("UPDATE mailbox SET status = 'expired' WHERE status = 'pending' AND created_at < ?")
        .run(olderThanIso);
      return Number(res.changes);
    });
  }

  getMessage(messageId: string): MailboxMessageRecord | undefined {
    const row = selectMailboxRow(this.db.rawDb, messageId);
    return row ? rowToMailboxMessage(row) : undefined;
  }

  listMessages(
    filter: {
      readonly recipientAgentId?: string;
      readonly runId?: string;
      readonly taskId?: string;
      readonly status?: MailboxMessageStatus;
      readonly kind?: MailboxMessageKind;
    } = {},
  ): MailboxMessageRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.recipientAgentId !== undefined) {
      clauses.push('recipient_agent_id = ?');
      params.push(filter.recipientAgentId);
    }
    if (filter.runId !== undefined) {
      clauses.push('run_id = ?');
      params.push(filter.runId);
    }
    if (filter.taskId !== undefined) {
      clauses.push('task_id = ?');
      params.push(filter.taskId);
    }
    if (filter.status !== undefined) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    if (filter.kind !== undefined) {
      clauses.push('kind = ?');
      params.push(filter.kind);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.rawDb
      .prepare(`SELECT ${MAILBOX_COLS} FROM mailbox ${where} ORDER BY created_at ASC, rowid ASC`)
      .all(...params) as unknown as MailboxRow[];
    return rows.map(rowToMailboxMessage);
  }

  countPendingMessages(): number {
    const row = this.db.rawDb
      .prepare("SELECT COUNT(*) AS count FROM mailbox WHERE status = 'pending'")
      .get() as { count: number };
    return Number(row.count);
  }
}
