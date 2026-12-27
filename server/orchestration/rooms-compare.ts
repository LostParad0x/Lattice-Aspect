import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import type { Room, RoomDelivery, RoomFloor, RoomMessage } from '../../shared/rooms.js';
import { ALLOWED_BACKENDS, AgentHandleSchema, AgentRoleDefaultsSchema, type AllowedBackend } from '../../shared/runtime-contract-v2.js';
import type { OutsideWatchMarker } from '../../shared/watchers.js';
import { redactSecrets } from '../agents/redact.js';
import type { LatticeDb } from '../db/lattice-db.js';
import { runLatticeMigrations } from '../db/migrations/index.js';
import { CollaborationError, GroupCollaborationEngine } from './rooms-sqlite.js';

export const COMPARE_MAX_PENDING = 32;
export const COMPARE_DEFAULT_MAX_HISTORY = 20;
export const COMPARE_DEFAULT_MAX_WARNINGS = 20;

export const ROOMS_COMPARE_KINDS = ['send', 'fanOut', 'admission', 'reservation', 'stop', 'cancel'] as const;
export type RoomsCompareKind = (typeof ROOMS_COMPARE_KINDS)[number];

export interface CompareRoomParticipantSnapshot {
  readonly id: string;
  readonly handle: string;
  readonly provider: string;
  readonly removedAt?: string;
}

export interface CompareRoomSnapshot {
  readonly id: string;
  readonly title: string;
  readonly ordering?: Room['ordering'];
  readonly openTurns?: number;
  readonly archivedAt?: string;
  readonly defaultRecipients: readonly string[];
  readonly participants: readonly CompareRoomParticipantSnapshot[];
}

export interface ComparePriorMessageSnapshot {
  readonly seq: number;
  readonly author: string;
  readonly replyTo?: number;
  readonly key?: string;
  readonly at: string;
  readonly text?: string;
}

export interface CompareDeliverySnapshot {
  readonly id: string;
  readonly messageSeq: number;
  readonly participantId: string;
  readonly state: RoomDelivery['state'];
  readonly depth?: number;
  readonly choice?: boolean;
  readonly peer?: boolean;
  readonly outsideWatcher?: OutsideWatchMarker;
  readonly shared?: true;
  readonly taskId?: string;
  readonly createdAt: string;
  readonly updatedAt?: string;
}

/** Builds a minimal immutable room snapshot for async compare (never clones full room history/briefs). */
export function snapshotRoomForCompare(room: Room): CompareRoomSnapshot {
  return {
    id: room.id,
    title: room.title,
    ...(room.ordering !== undefined ? { ordering: room.ordering } : {}),
    ...(room.openTurns !== undefined ? { openTurns: room.openTurns } : {}),
    ...(room.archivedAt !== undefined ? { archivedAt: room.archivedAt } : {}),
    defaultRecipients: [...room.defaultRecipients],
    participants: room.participants.map((p) => ({
      id: p.id,
      handle: p.handle,
      provider: p.provider,
      ...(p.removedAt !== undefined ? { removedAt: p.removedAt } : {}),
    })),
  };
}

/** Builds a minimal immutable, body-free delivery snapshot for async compare. */
export function snapshotDeliveryForCompare(d: RoomDelivery): CompareDeliverySnapshot {
  return {
    id: d.id,
    messageSeq: d.messageSeq,
    participantId: d.participantId,
    state: d.state,
    ...(d.depth !== undefined ? { depth: d.depth } : {}),
    ...(d.choice !== undefined ? { choice: d.choice } : {}),
    ...(d.peer !== undefined ? { peer: d.peer } : {}),
    ...(d.outsideWatcher ? { outsideWatcher: { ...d.outsideWatcher } } : {}),
    ...(d.shared ? { shared: true as const } : {}),
    ...(d.taskId !== undefined ? { taskId: d.taskId } : {}),
    createdAt: d.createdAt,
    ...(d.updatedAt !== undefined ? { updatedAt: d.updatedAt } : {}),
  };
}

/** Builds minimal body-free prior message/delivery snapshots needed for open-floor settle comparison. */
export function snapshotSettlePriorForCompare(
  roomMessages: readonly RoomMessage[],
  roomDeliveries: readonly RoomDelivery[],
  settlingDelivery: RoomDelivery,
): {
  readonly priorMessages: readonly ComparePriorMessageSnapshot[];
  readonly priorDeliveries: readonly CompareDeliverySnapshot[];
  readonly settlingDelivery: CompareDeliverySnapshot;
} {
  // GroupCollaborationEngine.settleTurn only uses last_seq and the last human/assignment request seq
  // (never prior message bodies), so keep only the boundary messages without any text bodies.
  let lastReqIdx = -1;
  for (let i = roomMessages.length - 1; i >= 0; i -= 1) {
    const m = roomMessages[i]!;
    if (m.author === 'user' || m.kind === 'assignment') {
      lastReqIdx = i;
      break;
    }
  }
  const startIdx = lastReqIdx >= 0 ? lastReqIdx : Math.max(0, roomMessages.length - 1);
  const lastReqSeq = lastReqIdx >= 0 ? roomMessages[lastReqIdx]!.seq : 0;
  const priorMessages: ComparePriorMessageSnapshot[] = [];
  for (let i = startIdx; i < roomMessages.length; i += 1) {
    const m = roomMessages[i]!;
    priorMessages.push({
      seq: m.seq,
      author: m.author,
      ...(m.replyTo !== undefined ? { replyTo: m.replyTo } : {}),
      ...(m.key !== undefined ? { key: m.key } : {}),
      at: m.at,
    });
  }

  const priorDeliveries: CompareDeliverySnapshot[] = [];
  for (const d of roomDeliveries) {
    if (d.id === settlingDelivery.id || !d.peer) continue;
    if (lastReqSeq > 0 && d.messageSeq < lastReqSeq) continue;
    priorDeliveries.push({
      id: d.id,
      messageSeq: d.messageSeq,
      participantId: d.participantId,
      state: d.state,
      ...(d.depth !== undefined ? { depth: d.depth } : {}),
      peer: true,
      createdAt: d.createdAt,
      updatedAt: d.updatedAt,
    });
  }

  return {
    priorMessages,
    priorDeliveries,
    settlingDelivery: {
      id: settlingDelivery.id,
      messageSeq: settlingDelivery.messageSeq,
      participantId: settlingDelivery.participantId,
      state: settlingDelivery.state,
      ...(settlingDelivery.depth !== undefined ? { depth: settlingDelivery.depth } : {}),
      ...(settlingDelivery.choice !== undefined ? { choice: settlingDelivery.choice } : {}),
      ...(settlingDelivery.peer !== undefined ? { peer: settlingDelivery.peer } : {}),
      ...(settlingDelivery.outsideWatcher ? { outsideWatcher: { ...settlingDelivery.outsideWatcher } } : {}),
      ...(settlingDelivery.shared ? { shared: true as const } : {}),
      ...(settlingDelivery.taskId !== undefined ? { taskId: settlingDelivery.taskId } : {}),
      createdAt: settlingDelivery.createdAt,
      updatedAt: settlingDelivery.updatedAt,
    },
  };
}

export interface RoomDeliveryComparisonEntry {
  readonly at: string;
  readonly kind: RoomsCompareKind;
  readonly roomId: string;
  readonly matched: boolean;
  readonly diffs: readonly string[];
  readonly legacy: {
    readonly ok: boolean;
    readonly recipients: readonly string[];
    readonly externalMentions?: readonly string[];
    readonly choice?: boolean;
    readonly passed?: boolean;
    readonly postedReply?: boolean;
    readonly errorCode?: string;
  };
  readonly engine: {
    readonly ok: boolean;
    readonly recipients: readonly string[];
    readonly externalMentions?: readonly string[];
    readonly choice?: boolean;
    readonly passed?: boolean;
    readonly postedReply?: boolean;
    readonly errorCode?: string;
    readonly diagnostics?: readonly string[];
  };
}

export interface RoomsCompareDiffMeta {
  readonly at: string;
  readonly kind: RoomsCompareKind;
  readonly roomId: string;
  readonly diffs: readonly string[];
  readonly legacyOk: boolean;
  readonly engineOk: boolean;
  readonly legacyRecipientCount: number;
  readonly engineRecipientCount: number;
  readonly legacyErrorCode?: string;
  readonly engineErrorCode?: string;
}

export interface RoomsCompareSummary {
  readonly enabled: boolean;
  readonly comparisonsRun: number;
  readonly diffsFound: number;
  readonly dropped: number;
  readonly lastDiffAt?: string;
  readonly recentDiffs: readonly RoomsCompareDiffMeta[];
}

export interface RoomDeliveryCompareStats {
  readonly enabled: boolean;
  readonly comparedCount: number;
  readonly matchedCount: number;
  readonly diffCount: number;
  readonly errorCount: number;
  readonly droppedCount: number;
  readonly suppressedWarnings: number;
  readonly recentDiffs: readonly RoomDeliveryComparisonEntry[];
}

export interface RoomsDeliveryComparatorOptions {
  readonly now?: () => Date;
  readonly log?: (message: string) => void;
  readonly onComparison?: (entry: RoomDeliveryComparisonEntry) => void;
  readonly maxHistory?: number;
  readonly maxPending?: number;
  readonly maxWarnings?: number;
}

export interface CompareSendInput {
  readonly room: CompareRoomSnapshot;
  readonly floor: RoomFloor;
  readonly pausedParticipantIds: ReadonlySet<string>;
  readonly watcherParticipantIds: ReadonlySet<string>;
  readonly request: {
    readonly idempotencyKey: string;
    readonly text: string;
    readonly recipients?: readonly string[];
    readonly literal?: boolean;
    readonly quiet?: boolean;
    readonly choice?: boolean;
    readonly externalMentions?: readonly string[];
    readonly outsideWatcher?: OutsideWatchMarker;
  };
  readonly legacy:
    | {
        readonly ok: true;
        readonly recipients: readonly string[];
        readonly externalMentions: readonly string[];
        readonly body: string;
        readonly choice: boolean;
      }
    | {
        readonly ok: false;
        readonly errorCode?: string;
      };
}

export interface CompareSettleInput {
  readonly room: CompareRoomSnapshot;
  readonly floor: RoomFloor;
  readonly pausedParticipantIds: ReadonlySet<string>;
  readonly watcherParticipantIds: ReadonlySet<string>;
  readonly orchestratingParticipantId?: string;
  readonly priorMessages: readonly ComparePriorMessageSnapshot[];
  readonly priorDeliveries: readonly CompareDeliverySnapshot[];
  readonly settlingDelivery: CompareDeliverySnapshot;
  readonly outcome: 'finished' | 'failed' | 'interrupted' | 'cancelled' | 'unknown';
  readonly replyText: string;
  readonly complete: boolean;
  readonly legacy: {
    readonly passed: boolean;
    readonly postedReply: boolean;
    readonly fanOutRecipients: readonly string[];
  };
}

export interface CompareAdmissionChosen {
  readonly deliveryId: string;
  readonly participantId: string;
  readonly messageSeq: number;
}

export interface CompareAdmissionInput {
  readonly phase: 'ready' | 'gate';
  readonly room: CompareRoomSnapshot;
  readonly floor: RoomFloor;
  readonly pausedParticipantIds: ReadonlySet<string>;
  readonly watcherParticipantIds: ReadonlySet<string>;
  readonly sendingDeliveries?: readonly CompareDeliverySnapshot[];
  readonly queuedDeliveries?: readonly CompareDeliverySnapshot[];
  readonly busyParticipantIds?: ReadonlySet<string>;
  readonly runtimeHeldDeliveryIds?: ReadonlySet<string>;
  readonly gateDelivery?: CompareDeliverySnapshot;
  readonly messageMissing?: boolean;
  readonly outsideReady?: boolean;
  readonly alreadyReadPeer?: boolean;
  readonly legacy:
    | {
        readonly chosen: readonly CompareAdmissionChosen[];
      }
    | {
        readonly gateOutcome: 'admitted' | 'cancelled' | 'failed';
        readonly participantId: string;
      };
}

export interface CompareReservationExpectation {
  readonly participantId: string;
  readonly triggerSeq: number;
  readonly hopDepth: number;
  readonly state: 'reserved' | 'dispatched';
  readonly orderingScope: 'room' | 'agent';
}

export interface CompareReservationInput {
  readonly operation: 'send' | 'acceptShared' | 'admit' | 'fanOut';
  readonly room: CompareRoomSnapshot;
  readonly floor: RoomFloor;
  readonly pausedParticipantIds: ReadonlySet<string>;
  readonly watcherParticipantIds: ReadonlySet<string>;
  readonly orchestratingParticipantId?: string;
  readonly idempotentReplay?: boolean;
  readonly priorLastSeq?: number;
  readonly sendRequest?: CompareSendInput['request'];
  readonly sharedKey?: string;
  readonly sharedTitle?: string;
  readonly admittedDelivery?: CompareDeliverySnapshot;
  readonly priorMessages?: readonly ComparePriorMessageSnapshot[];
  readonly priorDeliveries?: readonly CompareDeliverySnapshot[];
  readonly settlingDelivery?: CompareDeliverySnapshot;
  readonly replyText?: string;
  readonly legacy: {
    readonly ok: boolean;
    readonly idempotentReplay?: boolean;
    readonly reservations: readonly CompareReservationExpectation[];
    readonly retargetedParticipantIds?: readonly string[];
  };
}

export interface CompareStopInput {
  readonly trigger: 'archive' | 'floor_addressed' | 'cancel_queued' | 'interrupt_sending' | 'late_settle';
  readonly room: CompareRoomSnapshot;
  readonly floor: RoomFloor;
  readonly pausedParticipantIds: ReadonlySet<string>;
  readonly watcherParticipantIds: ReadonlySet<string>;
  readonly lastSeq: number;
  readonly priorDeliveries: readonly CompareDeliverySnapshot[];
  readonly targetDeliveryId?: string;
  readonly reason?: string;
  readonly legacy: {
    readonly ok: boolean;
    readonly cancelledParticipantIds: readonly string[];
    readonly remainingActiveCount: number;
    readonly postStopWakes: number;
    readonly postedReply?: boolean;
    readonly errorCode?: string;
  };
}

export interface CompareCancelInput {
  readonly operation: 'cancel_delivery' | 'cancel_outside' | 'cancel_queued' | 'admit_self_cancel';
  readonly room: CompareRoomSnapshot;
  readonly floor: RoomFloor;
  readonly pausedParticipantIds: ReadonlySet<string>;
  readonly watcherParticipantIds: ReadonlySet<string>;
  readonly priorDeliveries: readonly CompareDeliverySnapshot[];
  readonly targetDeliveryId?: string;
  readonly activation?: string;
  readonly reason?: string;
  readonly legacy: {
    readonly ok: boolean;
    readonly cancelledParticipantIds: readonly string[];
    readonly previousState?: 'reserved' | 'dispatched';
    readonly errorCode?: string;
  };
}

type QueuedCompareItem =
  | { readonly kind: 'send'; readonly input: CompareSendInput }
  | { readonly kind: 'settle'; readonly input: CompareSettleInput }
  | { readonly kind: 'admission'; readonly input: CompareAdmissionInput }
  | { readonly kind: 'reservation'; readonly input: CompareReservationInput }
  | { readonly kind: 'stop'; readonly input: CompareStopInput }
  | { readonly kind: 'cancel'; readonly input: CompareCancelInput };

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function isAllowedBackend(value: string): value is AllowedBackend {
  return (ALLOWED_BACKENDS as readonly string[]).includes(value);
}

function safeHandle(raw: string, seed: string, used: Set<string>): string {
  const lower = raw.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').replace(/-{2,}/g, '-');
  const prefixed = /^[a-z]/.test(lower) ? lower : `a-${lower}`.replace(/-+$/, '');
  const base = prefixed.slice(0, 24).replace(/-+$/, '');
  if (AgentHandleSchema.safeParse(base).success && !used.has(base)) {
    used.add(base);
    return base;
  }
  const fallback = `a-${sha256Hex(seed).slice(0, 10)}`;
  used.add(fallback);
  return fallback;
}

function toDiffMeta(entry: RoomDeliveryComparisonEntry): RoomsCompareDiffMeta {
  return {
    at: entry.at,
    kind: entry.kind,
    roomId: entry.roomId,
    diffs: entry.diffs.map((d) => redactSecrets(d).slice(0, 200)),
    legacyOk: entry.legacy.ok,
    engineOk: entry.engine.ok,
    legacyRecipientCount: entry.legacy.recipients.length,
    engineRecipientCount: entry.engine.recipients.length,
    ...(entry.legacy.errorCode ? { legacyErrorCode: entry.legacy.errorCode } : {}),
    ...(entry.engine.errorCode ? { engineErrorCode: entry.engine.errorCode } : {}),
  };
}

/**
 * Minimal in-memory `LatticeDb`-compatible harness over `DatabaseSync(':memory:')` so
 * `GroupCollaborationEngine` (`server/orchestration/rooms-sqlite.ts:711`) computes delivery
 * decisions with zero disk I/O, zero locks, and zero mutation of `rooms.json` or `lattice.sqlite`.
 */
function createInMemoryLatticeDb(now: () => Date): { db: LatticeDb; rawDb: DatabaseSync; close: () => void } {
  const rawDb = new DatabaseSync(':memory:');
  rawDb.exec('PRAGMA foreign_keys = ON;');
  runLatticeMigrations(rawDb, { now });
  let txDepth = 0;
  let closed = false;

  const shim = {
    rawDb,
    readOnly: false,
    schemaTooNew: false,
    schemaVersion: 4,
    dbPath: ':memory:',
    dataDir: ':memory:',
    transaction<T>(fn: (db: DatabaseSync) => T): T {
      const nested = txDepth > 0;
      const sp = `cmp_sp_${txDepth}`;
      if (nested) rawDb.exec(`SAVEPOINT ${sp}`);
      else rawDb.exec('BEGIN IMMEDIATE');
      txDepth += 1;
      try {
        const res = fn(rawDb);
        if (nested) rawDb.exec(`RELEASE SAVEPOINT ${sp}`);
        else rawDb.exec('COMMIT');
        return res;
      } catch (err) {
        try {
          if (nested) rawDb.exec(`ROLLBACK TO SAVEPOINT ${sp}; RELEASE SAVEPOINT ${sp};`);
          else rawDb.exec('ROLLBACK');
        } catch {
          // ignore rollback error
        }
        throw err;
      } finally {
        txDepth -= 1;
      }
    },
    close(): void {
      if (closed) return;
      closed = true;
      rawDb.close();
    },
  };

  return {
    db: shim as unknown as LatticeDb,
    rawDb,
    close: () => shim.close(),
  };
}

/**
 * Observe-only compare harness gated behind `LATTICE_NATIVE_ROOMS_COMPARE` (default OFF).
 * Runs `GroupCollaborationEngine` (`rooms-sqlite.ts`) beside legacy `RoomService` off the
 * synchronous `send`/`settle` paths via a bounded `setImmediate` queue (`MAX_PENDING = 32`),
 * caps console warnings, and records a bounded zero-body metadata summary for System.
 * Legacy `RoomService` ALWAYS decides; this comparator NEVER alters decisions or throws into callers.
 */
export class RoomsDeliveryComparator {
  private readonly now: () => Date;
  private readonly log: (message: string) => void;
  private readonly onComparison?: (entry: RoomDeliveryComparisonEntry) => void;
  private readonly maxHistory: number;
  private readonly maxPending: number;
  private readonly maxWarnings: number;

  private mem: { db: LatticeDb; rawDb: DatabaseSync; close: () => void } | undefined;
  private engine: GroupCollaborationEngine | undefined;
  private closed = false;

  private readonly pending: QueuedCompareItem[] = [];
  private drainImmediate: NodeJS.Immediate | undefined;
  private drainTimer: NodeJS.Timeout | undefined;
  private readonly drainWaiters: Array<() => void> = [];

  private comparedCount = 0;
  private matchedCount = 0;
  private diffCount = 0;
  private errorCount = 0;
  private droppedCount = 0;
  private warningsEmitted = 0;
  private suppressedWarnings = 0;
  private capNoticeEmitted = false;
  private lastDiffAt?: string;
  private readonly diffsHistory: RoomDeliveryComparisonEntry[] = [];
  private readonly summaryDiffsHistory: RoomsCompareDiffMeta[] = [];

  constructor(options: RoomsDeliveryComparatorOptions = {}) {
    this.now = options.now ?? (() => new Date());
    this.log = options.log ?? ((msg) => console.warn(msg));
    this.onComparison = options.onComparison;
    this.maxHistory = Math.max(1, Math.min(100, options.maxHistory ?? COMPARE_DEFAULT_MAX_HISTORY));
    this.maxPending = Math.max(1, options.maxPending ?? COMPARE_MAX_PENDING);
    this.maxWarnings = Math.max(0, options.maxWarnings ?? COMPARE_DEFAULT_MAX_WARNINGS);
  }

  private enqueueItem(item: QueuedCompareItem): boolean {
    if (this.closed) return false;
    if (this.pending.length >= this.maxPending) {
      this.droppedCount += 1;
      return false;
    }
    this.pending.push(item);
    this.scheduleDrain();
    return true;
  }

  /** Enqueues a `send` decision comparison asynchronously off the synchronous delivery path. */
  enqueueSendComparison(input: CompareSendInput): boolean {
    return this.enqueueItem({ kind: 'send', input });
  }

  /** Enqueues a `settle` decision comparison asynchronously off the synchronous delivery path. */
  enqueueSettleComparison(input: CompareSettleInput): boolean {
    return this.enqueueItem({ kind: 'settle', input });
  }

  /** Enqueues an `admission` decision comparison asynchronously off the synchronous delivery path. */
  enqueueAdmissionComparison(input: CompareAdmissionInput): boolean {
    return this.enqueueItem({ kind: 'admission', input });
  }

  /** Enqueues a `reservation` decision comparison asynchronously off the synchronous delivery path. */
  enqueueReservationComparison(input: CompareReservationInput): boolean {
    return this.enqueueItem({ kind: 'reservation', input });
  }

  /** Enqueues a `stop` decision comparison asynchronously off the synchronous delivery path. */
  enqueueStopComparison(input: CompareStopInput): boolean {
    return this.enqueueItem({ kind: 'stop', input });
  }

  /** Enqueues a `cancel` decision comparison asynchronously off the synchronous delivery path. */
  enqueueCancelComparison(input: CompareCancelInput): boolean {
    return this.enqueueItem({ kind: 'cancel', input });
  }

  /** Records a fail-open capture or enqueue failure from RoomService without throwing or leaking message bodies. */
  recordCaptureFailure(kind: RoomsCompareKind, roomId?: string, error?: unknown): void {
    if (this.closed) return;
    this.errorCount += 1;
    this.droppedCount += 1;
    try {
      const safeRoomId = typeof roomId === 'string' && roomId
        ? redactSecrets(roomId).replace(/[\r\n]+/g, ' ').slice(0, 64)
        : 'unknown';
      const errName = error instanceof Error && typeof error.name === 'string' && error.name
        ? error.name.replace(/[\r\n]+/g, ' ').slice(0, 64)
        : 'Error';
      let errCode = '';
      if (error && typeof error === 'object') {
        try {
          const codeVal = (error as { code?: unknown }).code;
          if (typeof codeVal === 'string' && codeVal) {
            errCode = `(${codeVal.replace(/[\r\n]+/g, ' ').slice(0, 32)})`;
          }
        } catch {
          // ignore hostile getter
        }
      }
      this.emitBoundedWarningLine(`[rooms-compare] capture failure (${kind}) room=${safeRoomId}: ${errName}${errCode}`);
    } catch {
      // Capture failure accounting must never throw into RoomService.
    }
  }

  private clearDrainHandle(): void {
    if (this.drainImmediate !== undefined) {
      clearImmediate(this.drainImmediate);
      this.drainImmediate = undefined;
    }
    if (this.drainTimer !== undefined) {
      clearTimeout(this.drainTimer);
      this.drainTimer = undefined;
    }
  }

  private runDrainStep(): void {
    this.drainImmediate = undefined;
    this.drainTimer = undefined;
    if (this.closed) {
      this.resolveDrainWaiters();
      return;
    }
    const next = this.pending.shift();
    if (next) {
      try {
        if (next.kind === 'send') {
          this.compareSendDecision(next.input);
        } else if (next.kind === 'settle') {
          this.compareSettleDecision(next.input);
        } else if (next.kind === 'admission') {
          this.compareAdmissionDecision(next.input);
        } else if (next.kind === 'reservation') {
          this.compareReservationDecision(next.input);
        } else if (next.kind === 'stop') {
          this.compareStopDecision(next.input);
        } else {
          this.compareCancelDecision(next.input);
        }
      } catch {
        this.errorCount += 1;
      }
    }
    if (!this.closed && this.pending.length > 0) {
      this.scheduleDrain();
    } else {
      this.resolveDrainWaiters();
    }
  }

  private scheduleDrain(): void {
    if (this.closed || this.drainImmediate !== undefined || this.drainTimer !== undefined) return;
    if (this.drainWaiters.length > 0) {
      // Keep the drain handle ref'd while drain() / RoomService.stop() awaits completion so libuv never stalls.
      this.drainImmediate = setImmediate(() => this.runDrainStep());
      return;
    }
    // Without active drain waiters, use an unref'd timer (0 ms) so background work runs promptly on idle servers
    // without keeping Node alive on exit or stalling behind libuv's unref'd setImmediate backend timeout on Windows.
    this.drainTimer = setTimeout(() => this.runDrainStep(), 0);
    this.drainTimer.unref?.();
  }

  private resolveDrainWaiters(): void {
    while (this.drainWaiters.length > 0) {
      this.drainWaiters.shift()!();
    }
  }

  /** Resolves once all currently queued comparisons finish or the comparator closes. */
  async drain(): Promise<void> {
    if (this.closed || (this.pending.length === 0 && this.drainImmediate === undefined && this.drainTimer === undefined)) {
      return;
    }
    await new Promise<void>((resolve) => {
      this.drainWaiters.push(resolve);
      if (this.drainTimer !== undefined) {
        clearTimeout(this.drainTimer);
        this.drainTimer = undefined;
      }
      if (this.drainImmediate !== undefined) {
        this.drainImmediate.ref?.();
      } else {
        this.scheduleDrain();
      }
    });
  }

  private ensureEngine(): { raw: DatabaseSync; engine: GroupCollaborationEngine } {
    if (!this.mem || !this.engine) {
      this.mem = createInMemoryLatticeDb(this.now);
      this.engine = new GroupCollaborationEngine(this.mem.db, { now: () => this.now().getTime() });
    }
    const raw = this.mem.rawDb;
    // Reset scratch tables quickly before each independent decision evaluation.
    raw.exec(`
      DELETE FROM outbox_results;
      DELETE FROM execution_events;
      DELETE FROM outbox;
      DELETE FROM turn_reservations;
      DELETE FROM messages;
      DELETE FROM threads;
      DELETE FROM room_shadow_meta;
      DELETE FROM conversations;
      DELETE FROM agents;
      DELETE FROM metadata;
    `);
    return { raw, engine: this.engine };
  }

  private seedRoom(
    raw: DatabaseSync,
    engine: GroupCollaborationEngine,
    room: CompareRoomSnapshot,
    floor: RoomFloor,
    pausedParticipantIds: ReadonlySet<string>,
    watcherParticipantIds: ReadonlySet<string>,
    excludeAgentIds: ReadonlySet<string> = new Set(),
  ): {
    convId: string;
    participantToAgent: Map<string, string>;
    agentToParticipant: Map<string, string>;
  } {
    const nowIso = this.now().toISOString();
    const usedHandles = new Set<string>();
    const participantToAgent = new Map<string, string>();
    const agentToParticipant = new Map<string, string>();
    const activeAgentIds: string[] = [];
    const roleDefaultsJson = JSON.stringify(AgentRoleDefaultsSchema.parse({ role: 'review', policy: 'review', network: 'off' }));

    const insertAgent = raw.prepare(`
      INSERT INTO agents (
        id, handle, display_name, hue, persona, role_defaults_json, trust_tier, preferred_provider,
        preferred_account_id, preferred_host_id, status, config_version, created_at, updated_at, archived_at, tombstoned_at
      ) VALUES (?, ?, ?, 180, '', ?, 'standard', ?, NULL, NULL, ?, 1, ?, ?, ?, NULL)
    `);

    for (let i = 0; i < room.participants.length; i += 1) {
      const p = room.participants[i]!;
      const agentId = `agent_${sha256Hex(`${room.id}:${p.id}`).slice(0, 16)}`;
      const handle = safeHandle(p.handle || p.id, `${room.id}:${p.id}:${i}`, usedHandles);
      const provider: AllowedBackend = isAllowedBackend(p.provider) ? p.provider : 'claude';
      const status = p.removedAt ? 'archived' : pausedParticipantIds.has(p.id) ? 'paused' : 'active';
      insertAgent.run(agentId, handle, handle, roleDefaultsJson, provider, status, nowIso, nowIso, p.removedAt ?? null);
      participantToAgent.set(p.id, agentId);
      agentToParticipant.set(agentId, p.id);
      if (!excludeAgentIds.has(p.id)) {
        activeAgentIds.push(agentId);
      }
    }

    const defaultRecipients = room.defaultRecipients
      .map((pid) => participantToAgent.get(pid))
      .filter((id): id is string => Boolean(id));
    const watcherAgentIds = [...watcherParticipantIds]
      .map((pid) => participantToAgent.get(pid))
      .filter((id): id is string => Boolean(id));

    const convId = `conv_${sha256Hex(room.id).slice(0, 16)}`;
    engine.createConversation({
      id: convId,
      title: room.title || 'Compare Room',
      participantAgentIds: activeAgentIds,
      floor,
      ordering: room.ordering ?? 'parallel',
      defaultRecipients,
      watcherAgentIds,
      ...(room.openTurns !== undefined ? { openTurns: room.openTurns } : {}),
      legacyRoomId: room.id,
      nowMs: this.now().getTime(),
    });

    return { convId, participantToAgent, agentToParticipant };
  }

  compareSendDecision(input: CompareSendInput): RoomDeliveryComparisonEntry | undefined {
    if (this.closed) return undefined;
    try {
      const { raw, engine } = this.ensureEngine();
      const { convId, participantToAgent, agentToParticipant } = this.seedRoom(
        raw,
        engine,
        input.room,
        input.floor,
        input.pausedParticipantIds,
        input.watcherParticipantIds,
      );

      const mappedRecipients = input.request.recipients
        ? input.request.recipients.map((ref) => {
            const p = input.room.participants.find((x) => !x.removedAt && (x.id === ref || x.handle === ref.toLowerCase()));
            return p ? (participantToAgent.get(p.id) ?? ref) : ref;
          })
        : undefined;

      let engineOk = false;
      let engineRecipients: string[] = [];
      let engineExternal: string[] = [];
      let engineBody = '';
      let engineChoice = false;
      let engineErrorCode: string | undefined;
      let engineDiagnostics: string[] = [];

      try {
        const res = engine.postMessage({
          conversationId: convId,
          operationId: `cmp_${sha256Hex(input.request.idempotencyKey || `${Date.now()}`).slice(0, 24)}`,
          authorKind: 'human',
          authorId: 'user',
          body: input.request.text,
          ...(mappedRecipients ? { recipients: mappedRecipients } : {}),
          ...(input.request.literal ? { literal: true } : {}),
          ...(input.request.quiet ? { quiet: true } : {}),
          ...(input.request.choice ? { choice: true } : {}),
          ...(input.request.externalMentions ? { externalMentions: input.request.externalMentions } : {}),
          ...(input.request.outsideWatcher ? { outsideWatcher: input.request.outsideWatcher } : {}),
          nowMs: this.now().getTime(),
        });
        engineOk = true;
        engineRecipients = res.reservations.map((r) => agentToParticipant.get(r.agentId) ?? r.agentId);
        engineExternal = [...res.externalMentions];
        engineBody = res.message.body;
        engineDiagnostics = res.diagnostics.map((d) => d.kind);
        // Read choice from first outbox payload when present.
        if (res.outboxItems.length > 0) {
          try {
            const parsed = JSON.parse(res.outboxItems[0]!.payloadJson) as { choice?: boolean };
            engineChoice = Boolean(parsed.choice);
          } catch {
            engineChoice = Boolean(input.request.choice);
          }
        } else {
          engineChoice = Boolean(input.request.choice);
        }
      } catch (err) {
        engineOk = false;
        engineErrorCode = err instanceof CollaborationError ? err.code : 'ERROR';
      }

      const diffs: string[] = [];
      if (input.legacy.ok !== engineOk) {
        diffs.push(`ok(legacy=${input.legacy.ok}, engine=${engineOk}${engineErrorCode ? `:${engineErrorCode}` : ''})`);
      } else if (input.legacy.ok && engineOk) {
        if (input.legacy.recipients.join(',') !== engineRecipients.join(',')) {
          diffs.push(`recipients(legacy=[${input.legacy.recipients.join(',')}], engine=[${engineRecipients.join(',')}])`);
        }
        const legExt = [...input.legacy.externalMentions].sort().join(',');
        const engExt = [...engineExternal].sort().join(',');
        if (legExt !== engExt) {
          diffs.push(`externalMentions(legacy=[${legExt}], engine=[${engExt}])`);
        }
        if (input.legacy.body !== engineBody) {
          diffs.push(`body(legacyLen=${input.legacy.body.length}, engineLen=${engineBody.length})`);
        }
        if (input.legacy.recipients.length > 0 && input.legacy.choice !== engineChoice) {
          diffs.push(`choice(legacy=${input.legacy.choice}, engine=${engineChoice})`);
        }
      }

      const entry: RoomDeliveryComparisonEntry = {
        at: this.now().toISOString(),
        kind: 'send',
        roomId: input.room.id,
        matched: diffs.length === 0,
        diffs,
        legacy: input.legacy.ok
          ? {
              ok: true,
              recipients: [...input.legacy.recipients],
              externalMentions: [...input.legacy.externalMentions],
              choice: input.legacy.choice,
            }
          : {
              ok: false,
              recipients: [],
              ...(input.legacy.errorCode ? { errorCode: input.legacy.errorCode } : {}),
            },
        engine: {
          ok: engineOk,
          recipients: engineRecipients,
          externalMentions: engineExternal,
          ...(engineOk ? { choice: engineChoice } : {}),
          ...(engineErrorCode ? { errorCode: engineErrorCode } : {}),
          ...(engineDiagnostics.length ? { diagnostics: engineDiagnostics } : {}),
        },
      };
      this.recordEntry(entry);
      return entry;
    } catch {
      this.errorCount += 1;
      return undefined;
    }
  }

  compareSettleDecision(input: CompareSettleInput): RoomDeliveryComparisonEntry | undefined {
    if (this.closed) return undefined;
    try {
      const { raw, engine } = this.ensureEngine();
      const exclude = new Set<string>();
      if (input.orchestratingParticipantId) {
        exclude.add(input.orchestratingParticipantId);
      }
      const { convId, participantToAgent, agentToParticipant } = this.seedRoom(
        raw,
        engine,
        input.room,
        input.floor,
        input.pausedParticipantIds,
        input.watcherParticipantIds,
        exclude,
      );

      const nowMs = this.now().getTime();
      const nowIso = new Date(nowMs).toISOString();

      // Seed prior messages so last_seq and openTurns window align (never needs prior message body text).
      let maxSeq = 0;
      const insertMsg = raw.prepare(`
        INSERT INTO messages (
          id, conversation_id, thread_id, seq, author_kind, author_id,
          body, mentioned_agent_ids_json, reply_to_seq, operation_id, created_at
        ) VALUES (?, ?, NULL, ?, ?, ?, ?, '[]', ?, ?, ?)
      `);
      for (const m of input.priorMessages) {
        if (m.seq > maxSeq) maxSeq = m.seq;
        const authorKind = m.author === 'user' ? 'human' : m.author === 'system' ? 'system' : 'agent';
        const authorId = authorKind === 'human' ? 'user' : authorKind === 'system' ? 'system' : (participantToAgent.get(m.author) ?? m.author);
        insertMsg.run(
          `msg_${sha256Hex(`${convId}:${m.seq}`).slice(0, 16)}`,
          convId,
          m.seq,
          authorKind,
          authorId,
          '',
          m.replyTo ?? null,
          m.key ?? null,
          m.at || nowIso,
        );
      }
      raw.prepare('UPDATE conversations SET last_seq = ? WHERE id = ?').run(maxSeq, convId);

      // Seed prior peer deliveries in the current request window so openTurns counting matches.
      const insertRes = raw.prepare(`
        INSERT INTO turn_reservations (
          id, conversation_id, thread_id, agent_id, operation_id,
          conversation_revision, trigger_seq, hop_depth, seen_chain_json,
          state, created_at, updated_at
        ) VALUES (?, ?, NULL, ?, ?, 0, ?, ?, ?, ?, ?, ?)
      `);
      for (const d of input.priorDeliveries) {
        if (d.id === input.settlingDelivery.id || !d.peer) continue;
        const aid = participantToAgent.get(d.participantId);
        if (!aid) continue;
        const rState = d.state === 'queued' ? 'reserved' : d.state === 'sending' ? 'dispatched' : d.state === 'finished' ? 'settled' : 'cancelled';
        const rId = `res_${sha256Hex(`prior:${d.id}`).slice(0, 16)}`;
        const opId = `cmp_prior_${sha256Hex(d.id).slice(0, 20)}`;
        insertRes.run(rId, convId, aid, opId, d.messageSeq, Math.max(1, d.depth ?? 1), '[]', rState, d.createdAt || nowIso, d.updatedAt || nowIso);
        if (rState === 'reserved') {
          engine.outbox.enqueueInTx(raw, {
            operationId: opId,
            orderingScope: `conv:${convId}:agent:${aid}`,
            fencingEpoch: 0,
            kind: 'conversation_delivery',
            requiresConservativeReconciliation: true,
            payloadJson: JSON.stringify({
              reservationId: rId,
              conversationId: convId,
              agentId: aid,
              triggerSeq: d.messageSeq,
              conversationRevision: 0,
              hopDepth: Math.max(1, d.depth ?? 1),
              seenChain: [],
              choice: true,
              peer: true,
            }),
            nowMs,
          });
        }
      }

      const settlingAgentId = participantToAgent.get(input.settlingDelivery.participantId);
      if (!settlingAgentId) return undefined;

      const settlingResId = `res_${sha256Hex(`settle:${input.settlingDelivery.id}`).slice(0, 16)}`;
      const settlingOpId = `cmp_settle_${sha256Hex(input.settlingDelivery.id).slice(0, 20)}`;
      const hopDepth = Math.max(0, input.settlingDelivery.depth ?? 0);
      insertRes.run(
        settlingResId,
        convId,
        settlingAgentId,
        settlingOpId,
        input.settlingDelivery.messageSeq,
        hopDepth,
        '[]',
        'dispatched',
        input.settlingDelivery.createdAt || nowIso,
        nowIso,
      );
      engine.outbox.enqueueInTx(raw, {
        operationId: settlingOpId,
        orderingScope: `conv:${convId}:agent:${settlingAgentId}`,
        fencingEpoch: 0,
        kind: 'conversation_delivery',
        requiresConservativeReconciliation: true,
        payloadJson: JSON.stringify({
          reservationId: settlingResId,
          conversationId: convId,
          agentId: settlingAgentId,
          triggerSeq: input.settlingDelivery.messageSeq,
          conversationRevision: 0,
          hopDepth,
          seenChain: [],
          choice: Boolean(input.settlingDelivery.choice),
          peer: Boolean(input.settlingDelivery.peer),
          ...(input.settlingDelivery.outsideWatcher ? { outsideWatcher: input.settlingDelivery.outsideWatcher } : {}),
          ...(input.settlingDelivery.shared ? { shared: true as const } : {}),
          ...(input.settlingDelivery.taskId ? { taskId: input.settlingDelivery.taskId } : {}),
        }),
        nowMs,
      });

      const settled = engine.settleTurn({
        reservationId: settlingResId,
        outcome: input.outcome,
        replyText: input.replyText,
        complete: input.complete,
        nowMs,
      });

      const engineRecipients = settled.followUpReservations.map((r) => agentToParticipant.get(r.agentId) ?? r.agentId);
      const enginePosted = Boolean(settled.replyMessage);
      const engineDiagnostics = settled.diagnostics.map((d) => d.kind);

      const diffs: string[] = [];
      if (input.legacy.passed !== settled.passed) {
        diffs.push(`passed(legacy=${input.legacy.passed}, engine=${settled.passed})`);
      }
      if (input.legacy.postedReply !== enginePosted) {
        diffs.push(`postedReply(legacy=${input.legacy.postedReply}, engine=${enginePosted})`);
      }
      if (input.legacy.fanOutRecipients.join(',') !== engineRecipients.join(',')) {
        diffs.push(`fanOut(legacy=[${input.legacy.fanOutRecipients.join(',')}], engine=[${engineRecipients.join(',')}])`);
      }

      const entry: RoomDeliveryComparisonEntry = {
        at: nowIso,
        kind: 'fanOut',
        roomId: input.room.id,
        matched: diffs.length === 0,
        diffs,
        legacy: {
          ok: true,
          recipients: [...input.legacy.fanOutRecipients],
          passed: input.legacy.passed,
          postedReply: input.legacy.postedReply,
        },
        engine: {
          ok: true,
          recipients: engineRecipients,
          passed: settled.passed,
          postedReply: enginePosted,
          ...(engineDiagnostics.length ? { diagnostics: engineDiagnostics } : {}),
        },
      };
      this.recordEntry(entry);
      return entry;
    } catch {
      this.errorCount += 1;
      return undefined;
    }
  }

  private scopeFor(convId: string, ordering: Room['ordering'] | undefined, agentId: string): string {
    return ordering === 'sequential' ? `conv:${convId}` : `conv:${convId}:agent:${agentId}`;
  }

  private classifyScope(scope: string, convId: string, agentId: string): 'room' | 'agent' | 'other' {
    if (scope === `conv:${convId}`) return 'room';
    if (scope === `conv:${convId}:agent:${agentId}`) return 'agent';
    return 'other';
  }

  private seedDelivery(
    raw: DatabaseSync,
    engine: GroupCollaborationEngine,
    convId: string,
    ordering: Room['ordering'] | undefined,
    delivery: CompareDeliverySnapshot,
    agentId: string,
    seedNowMs: number,
    opts: { readonly enqueueOutbox?: boolean; readonly outboxState?: 'reserved' | 'submitted' | 'completed' | 'cancelled' | 'failed'; readonly keyPrefix?: string } = {},
  ): { readonly resId: string; readonly opId: string; readonly orderingScope: string } {
    const resState =
      delivery.state === 'queued'
        ? 'reserved'
        : delivery.state === 'sending'
          ? 'dispatched'
          : delivery.state === 'cancelled'
            ? 'cancelled'
            : 'settled';
    const hopDepth = delivery.peer ? Math.max(1, delivery.depth ?? 1) : Math.max(0, delivery.depth ?? 0);
    const prefix = opts.keyPrefix ?? 'cmp';
    const resId = `res_${sha256Hex(`${prefix}:${convId}:${delivery.id}`).slice(0, 16)}`;
    const opId = `${prefix}_${sha256Hex(`${convId}:${delivery.id}`).slice(0, 20)}`;
    const createdIso = new Date(seedNowMs).toISOString();
    const orderingScope = this.scopeFor(convId, ordering, agentId);

    raw
      .prepare(
        `INSERT INTO turn_reservations (
          id, conversation_id, thread_id, agent_id, operation_id,
          conversation_revision, trigger_seq, hop_depth, seen_chain_json,
          state, created_at, updated_at
        ) VALUES (?, ?, NULL, ?, ?, 0, ?, ?, '[]', ?, ?, ?)`,
      )
      .run(resId, convId, agentId, opId, delivery.messageSeq, hopDepth, resState, createdIso, createdIso);

    if (opts.enqueueOutbox !== false) {
      engine.outbox.enqueueInTx(raw, {
        operationId: opId,
        orderingScope,
        fencingEpoch: 0,
        kind: 'conversation_delivery',
        requiresConservativeReconciliation: true,
        payloadJson: JSON.stringify({
          reservationId: resId,
          conversationId: convId,
          agentId,
          triggerSeq: delivery.messageSeq,
          conversationRevision: 0,
          hopDepth,
          seenChain: [],
          choice: Boolean(delivery.choice),
          peer: Boolean(delivery.peer),
          ...(delivery.outsideWatcher ? { outsideWatcher: delivery.outsideWatcher } : {}),
          ...(delivery.shared ? { shared: true as const } : {}),
          ...(delivery.taskId ? { taskId: delivery.taskId } : {}),
        }),
        nowMs: seedNowMs,
      });

      const targetOutboxState =
        opts.outboxState
        ?? (resState === 'reserved'
          ? 'reserved'
          : resState === 'dispatched'
            ? 'submitted'
            : resState === 'cancelled'
              ? 'cancelled'
              : delivery.state === 'finished'
                ? 'completed'
                : 'failed');

      if (targetOutboxState !== 'reserved') {
        raw
          .prepare('UPDATE outbox SET state = ?, updated_at = ? WHERE operation_id = ?')
          .run(targetOutboxState, createdIso, opId);
      }
    }

    return { resId, opId, orderingScope };
  }

  compareAdmissionDecision(input: CompareAdmissionInput): RoomDeliveryComparisonEntry | undefined {
    if (this.closed) return undefined;
    try {
      const { raw, engine } = this.ensureEngine();
      const nowMs = this.now().getTime();
      const nowIso = new Date(nowMs).toISOString();
      const { convId, participantToAgent, agentToParticipant } = this.seedRoom(
        raw,
        engine,
        input.room,
        input.floor,
        input.pausedParticipantIds,
        input.watcherParticipantIds,
      );
      if (input.room.archivedAt) {
        engine.archiveConversation(convId, nowMs);
      }

      if (input.phase === 'gate' && 'gateOutcome' in input.legacy) {
        const d = input.gateDelivery;
        let engineOutcome: 'admitted' | 'cancelled' | 'failed' = 'failed';
        let engineRecipients: string[] = [];
        if (d && !input.messageMissing) {
          const aid = participantToAgent.get(d.participantId);
          if (aid) {
            const seeded = this.seedDelivery(raw, engine, convId, input.room.ordering, { ...d, state: 'queued' }, aid, nowMs, {
              keyPrefix: 'admitg',
            });
            if (input.outsideReady === false) {
              if (d.outsideWatcher) {
                engine.cancelOutsideWatcher(d.outsideWatcher.activation, nowMs);
              } else {
                engine.cancelReservation(seeded.resId, { reason: 'Outside watcher revoked or participant paused', nowMs });
              }
              engineOutcome = 'cancelled';
            } else if (input.alreadyReadPeer) {
              engine.cancelReservation(seeded.resId, { reason: 'Already read in an earlier turn', nowMs });
              engineOutcome = 'cancelled';
            } else {
              const claimed = engine.claimNextTurn({
                leaseOwner: 'cmp-admit-gate',
                leaseMs: 30_000,
                conversationId: convId,
                agentId: aid,
                nowMs: nowMs + 10,
              });
              if (claimed) {
                engineOutcome = 'admitted';
                engineRecipients = [agentToParticipant.get(claimed.reservation.agentId) ?? d.participantId];
              } else {
                engineOutcome = 'cancelled';
              }
            }
          }
        }
        const legacyRecipients = input.legacy.gateOutcome === 'admitted' ? [input.legacy.participantId] : [];
        const diffs: string[] = [];
        if (input.legacy.gateOutcome !== engineOutcome) {
          diffs.push(`gateOutcome(legacy=${input.legacy.gateOutcome}, engine=${engineOutcome})`);
        }
        const entry: RoomDeliveryComparisonEntry = {
          at: nowIso,
          kind: 'admission',
          roomId: input.room.id,
          matched: diffs.length === 0,
          diffs,
          legacy: { ok: input.legacy.gateOutcome !== 'failed', recipients: legacyRecipients },
          engine: { ok: engineOutcome !== 'failed', recipients: engineRecipients },
        };
        this.recordEntry(entry);
        return entry;
      }

      const sendingDeliveries = input.sendingDeliveries ?? [];
      const queuedDeliveries = input.queuedDeliveries ?? [];
      const busyIds = input.busyParticipantIds ?? new Set<string>();
      const runtimeHeld = input.runtimeHeldDeliveryIds ?? new Set<string>();
      const isSequential = input.room.ordering === 'sequential';
      const sendingParticipantIds = new Set<string>();

      // Seed active 'sending' deliveries as dispatched + submitted outbox items so SQLite enforces real serialization.
      for (let i = 0; i < sendingDeliveries.length; i += 1) {
        const d = sendingDeliveries[i]!;
        const aid = participantToAgent.get(d.participantId);
        if (!aid) continue;
        sendingParticipantIds.add(d.participantId);
        this.seedDelivery(raw, engine, convId, input.room.ordering, { ...d, state: 'sending' }, aid, nowMs - 1000 + i, {
          keyPrefix: 'admits',
          outboxState: 'submitted',
        });
      }

      // In parallel rooms, externally busy participants (active in another room/chat) block their own per-agent scope.
      if (!isSequential) {
        let extIdx = 0;
        for (const pid of busyIds) {
          if (sendingParticipantIds.has(pid)) continue;
          const aid = participantToAgent.get(pid);
          if (!aid) continue;
          const opId = `cmp_busy_${sha256Hex(`${convId}:${pid}:${extIdx}`).slice(0, 20)}`;
          extIdx += 1;
          engine.outbox.enqueueInTx(raw, {
            operationId: opId,
            orderingScope: this.scopeFor(convId, input.room.ordering, aid),
            fencingEpoch: 0,
            kind: 'conversation_delivery',
            requiresConservativeReconciliation: true,
            payloadJson: JSON.stringify({ externalBusy: true }),
            nowMs: nowMs - 500,
          });
          raw.prepare("UPDATE outbox SET state = 'submitted' WHERE operation_id = ?").run(opId);
        }
      }

      const participantById = new Map(input.room.participants.map((p) => [p.id, p]));
      for (let i = 0; i < queuedDeliveries.length; i += 1) {
        const d = queuedDeliveries[i]!;
        const p = participantById.get(d.participantId);
        const aid = participantToAgent.get(d.participantId);
        if (!p || !aid) continue;
        const excludedByStatus = Boolean(p.removedAt) || input.pausedParticipantIds.has(d.participantId);
        const excludedByRuntime = runtimeHeld.has(d.id);
        const excludedByExternalSeqBusy = isSequential && busyIds.has(d.participantId) && !sendingParticipantIds.has(d.participantId);
        this.seedDelivery(raw, engine, convId, input.room.ordering, { ...d, state: 'queued' }, aid, nowMs + i, {
          keyPrefix: 'admitq',
          enqueueOutbox: !excludedByStatus && !excludedByRuntime && !excludedByExternalSeqBusy,
        });
      }

      const engineChosen: Array<{ participantId: string; messageSeq: number }> = [];
      const maxClaims = queuedDeliveries.length + 2;
      for (let step = 0; step < maxClaims; step += 1) {
        const claimed = engine.claimNextTurn({
          leaseOwner: `cmp-admit-${step}`,
          leaseMs: 30_000,
          conversationId: convId,
          nowMs: nowMs + queuedDeliveries.length + 100,
        });
        if (!claimed) break;
        const pid = agentToParticipant.get(claimed.reservation.agentId) ?? claimed.reservation.agentId;
        engineChosen.push({ participantId: pid, messageSeq: claimed.reservation.triggerSeq });
      }

      const legacyChosen = 'chosen' in input.legacy ? input.legacy.chosen : [];
      const legacyTuples = legacyChosen.map((c) => `${c.participantId}@${c.messageSeq}`);
      const engineTuples = engineChosen.map((c) => `${c.participantId}@${c.messageSeq}`);
      const diffs: string[] = [];
      if (legacyTuples.join(',') !== engineTuples.join(',')) {
        diffs.push(`admitted(legacy=[${legacyTuples.join(',')}], engine=[${engineTuples.join(',')}])`);
      }

      const entry: RoomDeliveryComparisonEntry = {
        at: nowIso,
        kind: 'admission',
        roomId: input.room.id,
        matched: diffs.length === 0,
        diffs,
        legacy: { ok: true, recipients: legacyChosen.map((c) => c.participantId) },
        engine: { ok: true, recipients: engineChosen.map((c) => c.participantId) },
      };
      this.recordEntry(entry);
      return entry;
    } catch {
      this.errorCount += 1;
      return undefined;
    }
  }

  compareReservationDecision(input: CompareReservationInput): RoomDeliveryComparisonEntry | undefined {
    if (this.closed) return undefined;
    try {
      const { raw, engine } = this.ensureEngine();
      const nowMs = this.now().getTime();
      const nowIso = new Date(nowMs).toISOString();
      const diffs: string[] = [];
      let engineOk = true;
      let engineErrorCode: string | undefined;
      let engineReservations: CompareReservationExpectation[] = [];
      let engineIdempotentReplay: boolean | undefined;
      let engineRetargeted: string[] | undefined;
      let engineDiagnostics: string[] = [];

      if (input.operation === 'acceptShared') {
        const sharedKey = input.sharedKey ?? `shared_${input.room.id}`;
        const agentId = `agent_${sha256Hex(`${input.room.id}:agent`).slice(0, 16)}`;
        const roleDefaultsJson = JSON.stringify(AgentRoleDefaultsSchema.parse({ role: 'review', policy: 'review', network: 'off' }));
        raw
          .prepare(
            `INSERT INTO agents (
              id, handle, display_name, hue, persona, role_defaults_json, trust_tier, preferred_provider,
              preferred_account_id, preferred_host_id, status, config_version, created_at, updated_at, archived_at, tombstoned_at
            ) VALUES (?, 'agent', 'agent', 180, '', ?, 'standard', 'claude', NULL, NULL, 'active', 1, ?, ?, NULL, NULL)`,
          )
          .run(agentId, roleDefaultsJson, nowIso, nowIso);
        try {
          const first = engine.acceptSharedRun({
            key: sharedKey,
            title: input.sharedTitle ?? (input.room.title || 'Shared Run'),
            agentId,
            text: 'shared-run',
            nowMs,
          });
          const res = input.idempotentReplay
            ? engine.acceptSharedRun({
                key: sharedKey,
                title: input.sharedTitle ?? (input.room.title || 'Shared Run'),
                agentId,
                text: 'shared-run',
                nowMs: nowMs + 1,
              })
            : first;
          engineIdempotentReplay = res.idempotentReplay;
          const allRes = engine.listReservations(res.conversationId);
          engineReservations = allRes.map((r) => {
            const item = engine.outbox.getByOperationId(r.operationId);
            const scopeKind = item ? this.classifyScope(item.orderingScope, res.conversationId, r.agentId) : 'other';
            return {
              participantId: 'agent',
              triggerSeq: r.triggerSeq,
              hopDepth: r.hopDepth,
              state: r.state === 'dispatched' ? 'dispatched' : 'reserved',
              orderingScope: scopeKind === 'room' ? 'room' : 'agent',
            };
          });
          if (input.idempotentReplay && res.reservationId !== first.reservationId) {
            diffs.push('sharedReplay(reservationId_changed)');
          }
        } catch (err) {
          engineOk = false;
          engineErrorCode = err instanceof CollaborationError ? err.code : 'ERROR';
        }
      } else {
        const exclude = new Set<string>();
        if (input.orchestratingParticipantId) exclude.add(input.orchestratingParticipantId);
        const { convId, participantToAgent, agentToParticipant } = this.seedRoom(
          raw,
          engine,
          input.room,
          input.floor,
          input.pausedParticipantIds,
          input.watcherParticipantIds,
          exclude,
        );

        try {
          if (input.operation === 'send' && input.sendRequest) {
            if (input.priorLastSeq && input.priorLastSeq > 0) {
              raw.prepare('UPDATE conversations SET last_seq = ? WHERE id = ?').run(input.priorLastSeq, convId);
            }
            const mappedRecipients = input.sendRequest.recipients
              ? input.sendRequest.recipients.map((ref) => {
                  const p = input.room.participants.find((x) => !x.removedAt && (x.id === ref || x.handle === ref.toLowerCase()));
                  return p ? (participantToAgent.get(p.id) ?? ref) : ref;
                })
              : undefined;
            const postParams = {
              conversationId: convId,
              operationId: `cmp_res_${sha256Hex(input.sendRequest.idempotencyKey || `${nowMs}`).slice(0, 20)}`,
              authorKind: 'human' as const,
              authorId: 'user',
              body: input.sendRequest.text,
              ...(mappedRecipients ? { recipients: mappedRecipients } : {}),
              ...(input.sendRequest.literal ? { literal: true } : {}),
              ...(input.sendRequest.quiet ? { quiet: true } : {}),
              ...(input.sendRequest.choice ? { choice: true } : {}),
              ...(input.sendRequest.externalMentions ? { externalMentions: input.sendRequest.externalMentions } : {}),
              ...(input.sendRequest.outsideWatcher ? { outsideWatcher: input.sendRequest.outsideWatcher } : {}),
              nowMs,
            };
            const first = engine.postMessage(postParams);
            const result = input.idempotentReplay ? engine.postMessage({ ...postParams, nowMs: nowMs + 1 }) : first;
            engineIdempotentReplay = result.idempotentReplay;
            engineDiagnostics = result.diagnostics.map((d) => d.kind);
            engineReservations = result.reservations.map((r, idx) => {
              const outbox = result.outboxItems[idx] ?? engine.outbox.getByOperationId(r.operationId);
              const scopeKind = outbox ? this.classifyScope(outbox.orderingScope, convId, r.agentId) : 'other';
              return {
                participantId: agentToParticipant.get(r.agentId) ?? r.agentId,
                triggerSeq: r.triggerSeq,
                hopDepth: r.hopDepth,
                state: r.state === 'dispatched' ? 'dispatched' : 'reserved',
                orderingScope: scopeKind === 'room' ? 'room' : 'agent',
              };
            });
          } else if (input.operation === 'admit' && input.admittedDelivery) {
            const d = input.admittedDelivery;
            const aid = participantToAgent.get(d.participantId);
            if (!aid) return undefined;
            this.seedDelivery(raw, engine, convId, input.room.ordering, { ...d, state: 'queued' }, aid, nowMs, {
              keyPrefix: 'resadmit',
            });
            const claimed = engine.claimNextTurn({
              leaseOwner: 'cmp-res-admit',
              leaseMs: 30_000,
              conversationId: convId,
              agentId: aid,
              nowMs: nowMs + 10,
            });
            if (claimed) {
              const scopeKind = this.classifyScope(claimed.outboxItem.orderingScope, convId, claimed.reservation.agentId);
              engineReservations = [
                {
                  participantId: agentToParticipant.get(claimed.reservation.agentId) ?? d.participantId,
                  triggerSeq: claimed.reservation.triggerSeq,
                  hopDepth: claimed.reservation.hopDepth,
                  state: claimed.reservation.state === 'dispatched' ? 'dispatched' : 'reserved',
                  orderingScope: scopeKind === 'room' ? 'room' : 'agent',
                },
              ];
            }
          } else if (input.operation === 'fanOut' && input.settlingDelivery) {
            let maxSeq = 0;
            const insertMsg = raw.prepare(`
              INSERT INTO messages (
                id, conversation_id, thread_id, seq, author_kind, author_id,
                body, mentioned_agent_ids_json, reply_to_seq, operation_id, created_at
              ) VALUES (?, ?, NULL, ?, ?, ?, '', '[]', ?, ?, ?)
            `);
            for (const m of input.priorMessages ?? []) {
              if (m.seq > maxSeq) maxSeq = m.seq;
              const authorKind = m.author === 'user' ? 'human' : m.author === 'system' ? 'system' : 'agent';
              const authorId = authorKind === 'human' ? 'user' : authorKind === 'system' ? 'system' : (participantToAgent.get(m.author) ?? m.author);
              insertMsg.run(`msg_${sha256Hex(`${convId}:${m.seq}`).slice(0, 16)}`, convId, m.seq, authorKind, authorId, m.replyTo ?? null, m.key ?? null, m.at || nowIso);
            }
            raw.prepare('UPDATE conversations SET last_seq = ? WHERE id = ?').run(maxSeq, convId);
            for (let i = 0; i < (input.priorDeliveries ?? []).length; i += 1) {
              const pd = input.priorDeliveries![i]!;
              if (pd.id === input.settlingDelivery.id || !pd.peer) continue;
              const aid = participantToAgent.get(pd.participantId);
              if (!aid) continue;
              this.seedDelivery(raw, engine, convId, input.room.ordering, pd, aid, nowMs - 100 + i, {
                keyPrefix: 'resprior',
                enqueueOutbox: pd.state === 'queued',
              });
            }
            const settlingAid = participantToAgent.get(input.settlingDelivery.participantId);
            if (!settlingAid) return undefined;
            const seededSettle = this.seedDelivery(raw, engine, convId, input.room.ordering, { ...input.settlingDelivery, state: 'sending' }, settlingAid, nowMs, {
              keyPrefix: 'ressettle',
            });
            const settled = engine.settleTurn({
              reservationId: seededSettle.resId,
              outcome: 'finished',
              replyText: input.replyText?.trim() ? input.replyText : 'reply',
              complete: true,
              nowMs: nowMs + 10,
            });
            engineDiagnostics = settled.diagnostics.map((d) => d.kind);
            engineRetargeted = settled.diagnostics
              .filter((d): d is Extract<typeof d, { kind: 'reservation_superseded' }> => d.kind === 'reservation_superseded')
              .map((d) => agentToParticipant.get(d.agentId) ?? d.agentId);
            engineReservations = settled.followUpReservations.map((r, idx) => {
              const outbox = settled.followUpOutboxItems[idx] ?? engine.outbox.getByOperationId(r.operationId);
              const scopeKind = outbox ? this.classifyScope(outbox.orderingScope, convId, r.agentId) : 'other';
              return {
                participantId: agentToParticipant.get(r.agentId) ?? r.agentId,
                triggerSeq: r.triggerSeq,
                hopDepth: r.hopDepth,
                state: r.state === 'dispatched' ? 'dispatched' : 'reserved',
                orderingScope: scopeKind === 'room' ? 'room' : 'agent',
              };
            });
          }
        } catch (err) {
          engineOk = false;
          engineErrorCode = err instanceof CollaborationError ? err.code : 'ERROR';
        }
      }

      if (input.legacy.ok !== engineOk) {
        diffs.push(`ok(legacy=${input.legacy.ok}, engine=${engineOk}${engineErrorCode ? `:${engineErrorCode}` : ''})`);
      } else if (input.legacy.ok && engineOk) {
        if (input.legacy.idempotentReplay !== undefined && input.legacy.idempotentReplay !== engineIdempotentReplay) {
          diffs.push(`idempotentReplay(legacy=${input.legacy.idempotentReplay}, engine=${engineIdempotentReplay})`);
        }
        const compareScope = input.operation !== 'acceptShared';
        const fmt = (r: CompareReservationExpectation) =>
          `${r.participantId}@${r.triggerSeq}:h${r.hopDepth}:${r.state}${compareScope ? `:${r.orderingScope}` : ''}`;
        const legStr = input.legacy.reservations.map(fmt).join(',');
        const engStr = engineReservations.map(fmt).join(',');
        if (legStr !== engStr) {
          diffs.push(`reservations(legacy=[${legStr}], engine=[${engStr}])`);
        }
        if (input.legacy.retargetedParticipantIds !== undefined && engineRetargeted !== undefined) {
          const legRet = [...input.legacy.retargetedParticipantIds].sort().join(',');
          const engRet = [...engineRetargeted].sort().join(',');
          if (legRet !== engRet) {
            diffs.push(`retargeted(legacy=[${legRet}], engine=[${engRet}])`);
          }
        }
      }

      const entry: RoomDeliveryComparisonEntry = {
        at: nowIso,
        kind: 'reservation',
        roomId: input.room.id,
        matched: diffs.length === 0,
        diffs,
        legacy: { ok: input.legacy.ok, recipients: input.legacy.reservations.map((r) => r.participantId) },
        engine: {
          ok: engineOk,
          recipients: engineReservations.map((r) => r.participantId),
          ...(engineErrorCode ? { errorCode: engineErrorCode } : {}),
          ...(engineDiagnostics.length ? { diagnostics: engineDiagnostics } : {}),
        },
      };
      this.recordEntry(entry);
      return entry;
    } catch {
      this.errorCount += 1;
      return undefined;
    }
  }

  compareStopDecision(input: CompareStopInput): RoomDeliveryComparisonEntry | undefined {
    if (this.closed) return undefined;
    try {
      const { raw, engine } = this.ensureEngine();
      const nowMs = this.now().getTime();
      const nowIso = new Date(nowMs).toISOString();
      const { convId, participantToAgent, agentToParticipant } = this.seedRoom(
        raw,
        engine,
        input.room,
        input.floor,
        input.pausedParticipantIds,
        input.watcherParticipantIds,
      );
      raw.prepare('UPDATE conversations SET last_seq = ? WHERE id = ?').run(input.lastSeq, convId);

      const deliveryToRes = new Map<string, { resId: string; participantId: string; initialState: RoomDelivery['state'] }>();
      const resToParticipant = new Map<string, string>();
      for (let i = 0; i < input.priorDeliveries.length; i += 1) {
        const d = input.priorDeliveries[i]!;
        const aid = participantToAgent.get(d.participantId);
        if (!aid) continue;
        const seeded = this.seedDelivery(raw, engine, convId, input.room.ordering, d, aid, nowMs - 100 + i, {
          keyPrefix: 'stopd',
        });
        deliveryToRes.set(d.id, { resId: seeded.resId, participantId: d.participantId, initialState: d.state });
        resToParticipant.set(seeded.resId, d.participantId);
      }

      let engineOk = true;
      let engineErrorCode: string | undefined;
      let engineCancelledParticipants: string[] = [];
      let enginePostStopWakes = 0;
      let enginePostedReply: boolean | undefined;

      try {
        if (input.trigger === 'archive') {
          const stopped = engine.archiveConversation(convId, nowMs);
          engineCancelledParticipants = stopped.cancelledReservationIds.map((rid) => resToParticipant.get(rid) ?? rid);
          if (engine.claimNextTurn({ leaseOwner: 'cmp-post-stop', leaseMs: 30_000, conversationId: convId, nowMs: nowMs + 10 })) {
            enginePostStopWakes += 1;
          }
        } else if (input.trigger === 'floor_addressed') {
          engine.updateConversation(convId, { floor: 'addressed', nowMs });
          const cancelledRows = raw
            .prepare("SELECT id FROM turn_reservations WHERE conversation_id = ? AND state = 'cancelled'")
            .all(convId) as Array<{ id: string }>;
          const newlyCancelled = cancelledRows.filter((row) => {
            const orig = [...deliveryToRes.values()].find((v) => v.resId === row.id);
            return orig && orig.initialState !== 'cancelled';
          });
          engineCancelledParticipants = newlyCancelled.map((row) => resToParticipant.get(row.id) ?? row.id);
          // Verify zero cancelled peer reservations can be claimed.
          for (const row of newlyCancelled) {
            const res = engine.getReservation(row.id);
            const item = res ? engine.outbox.getByOperationId(res.operationId) : undefined;
            if (item && item.state !== 'cancelled') enginePostStopWakes += 1;
          }
        } else if (input.trigger === 'cancel_queued') {
          const hasDispatched = input.priorDeliveries.some((d) => d.state === 'sending');
          if (!hasDispatched) {
            const stopped = engine.stopConversation(convId, { reason: input.reason ?? 'Cancelled queued work', nowMs });
            engineCancelledParticipants = stopped.cancelledReservationIds.map((rid) => resToParticipant.get(rid) ?? rid);
            if (engine.claimNextTurn({ leaseOwner: 'cmp-post-stop', leaseMs: 30_000, conversationId: convId, nowMs: nowMs + 10 })) {
              enginePostStopWakes += 1;
            }
          } else {
            for (const info of deliveryToRes.values()) {
              if (info.initialState !== 'queued') continue;
              const cancelled = engine.cancelReservation(info.resId, { reason: input.reason ?? 'Cancelled queued work', nowMs });
              engineCancelledParticipants.push(info.participantId);
              if (cancelled.outboxItem && cancelled.outboxItem.state !== 'cancelled') {
                enginePostStopWakes += 1;
              }
            }
          }
        } else if (input.trigger === 'interrupt_sending') {
          const target = input.targetDeliveryId ? deliveryToRes.get(input.targetDeliveryId) : undefined;
          if (!target) {
            throw new CollaborationError('NOT_FOUND', 'Target delivery not found');
          }
          engine.cancelReservation(target.resId, { reason: input.reason ?? 'Interrupted active turn', nowMs });
          engineCancelledParticipants = [target.participantId];
          // Confirm late reply after stop/interrupt is strictly rejected with zero wakes.
          try {
            const late = engine.settleTurn({
              reservationId: target.resId,
              outcome: 'finished',
              replyText: 'late post-stop reply',
              nowMs: nowMs + 10,
            });
            enginePostStopWakes += late.followUpReservations.length + (late.replyMessage ? 1 : 0);
          } catch (lateErr) {
            if (!(lateErr instanceof CollaborationError) || (lateErr.code !== 'RESERVATION_NOT_ACTIVE' && lateErr.code !== 'STOPPED')) {
              throw lateErr;
            }
          }
        } else if (input.trigger === 'late_settle') {
          const target = input.targetDeliveryId ? deliveryToRes.get(input.targetDeliveryId) : undefined;
          if (!target) {
            throw new CollaborationError('NOT_FOUND', 'Target delivery not found');
          }
          const settled = engine.settleTurn({
            reservationId: target.resId,
            outcome: 'cancelled',
            replyText: '',
            complete: true,
            nowMs,
          });
          engineCancelledParticipants = [agentToParticipant.get(settled.reservation.agentId) ?? target.participantId];
          enginePostedReply = Boolean(settled.replyMessage);
          enginePostStopWakes = settled.followUpReservations.length;
        }
      } catch (err) {
        engineOk = false;
        engineErrorCode = err instanceof CollaborationError ? err.code : 'ERROR';
      }

      const activeRow = raw
        .prepare("SELECT COUNT(*) AS cnt FROM turn_reservations WHERE conversation_id = ? AND state IN ('reserved', 'dispatched')")
        .get(convId) as { cnt: number };
      const engineRemainingActive = Number(activeRow.cnt);

      const diffs: string[] = [];
      if (input.legacy.ok !== engineOk) {
        diffs.push(`ok(legacy=${input.legacy.ok}, engine=${engineOk}${engineErrorCode ? `:${engineErrorCode}` : ''})`);
      } else if (input.legacy.ok && engineOk) {
        const legCanc = [...input.legacy.cancelledParticipantIds].sort().join(',');
        const engCanc = [...engineCancelledParticipants].sort().join(',');
        if (legCanc !== engCanc) {
          diffs.push(`cancelled(legacy=[${legCanc}], engine=[${engCanc}])`);
        }
        if (input.legacy.remainingActiveCount !== engineRemainingActive) {
          diffs.push(`remainingActive(legacy=${input.legacy.remainingActiveCount}, engine=${engineRemainingActive})`);
        }
        if (input.legacy.postStopWakes !== enginePostStopWakes) {
          diffs.push(`postStopWakes(legacy=${input.legacy.postStopWakes}, engine=${enginePostStopWakes})`);
        }
        if (input.legacy.postedReply !== undefined && enginePostedReply !== undefined && input.legacy.postedReply !== enginePostedReply) {
          diffs.push(`postedReply(legacy=${input.legacy.postedReply}, engine=${enginePostedReply})`);
        }
      }

      const entry: RoomDeliveryComparisonEntry = {
        at: nowIso,
        kind: 'stop',
        roomId: input.room.id,
        matched: diffs.length === 0,
        diffs,
        legacy: {
          ok: input.legacy.ok,
          recipients: [...input.legacy.cancelledParticipantIds],
          ...(input.legacy.postedReply !== undefined ? { postedReply: input.legacy.postedReply } : {}),
          ...(input.legacy.errorCode ? { errorCode: input.legacy.errorCode } : {}),
        },
        engine: {
          ok: engineOk,
          recipients: engineCancelledParticipants,
          ...(enginePostedReply !== undefined ? { postedReply: enginePostedReply } : {}),
          ...(engineErrorCode ? { errorCode: engineErrorCode } : {}),
        },
      };
      this.recordEntry(entry);
      return entry;
    } catch {
      this.errorCount += 1;
      return undefined;
    }
  }

  compareCancelDecision(input: CompareCancelInput): RoomDeliveryComparisonEntry | undefined {
    if (this.closed) return undefined;
    try {
      const { raw, engine } = this.ensureEngine();
      const nowMs = this.now().getTime();
      const nowIso = new Date(nowMs).toISOString();
      const { convId, participantToAgent } = this.seedRoom(
        raw,
        engine,
        input.room,
        input.floor,
        input.pausedParticipantIds,
        input.watcherParticipantIds,
      );

      const deliveryToRes = new Map<string, { resId: string; participantId: string; initialState: RoomDelivery['state'] }>();
      const resToParticipant = new Map<string, string>();
      for (let i = 0; i < input.priorDeliveries.length; i += 1) {
        const d = input.priorDeliveries[i]!;
        const aid = participantToAgent.get(d.participantId);
        if (!aid) continue;
        const seeded = this.seedDelivery(raw, engine, convId, input.room.ordering, d, aid, nowMs - 100 + i, {
          keyPrefix: 'canceld',
        });
        deliveryToRes.set(d.id, { resId: seeded.resId, participantId: d.participantId, initialState: d.state });
        resToParticipant.set(seeded.resId, d.participantId);
      }

      let engineOk = true;
      let engineErrorCode: string | undefined;
      let enginePreviousState: 'reserved' | 'dispatched' | undefined;
      let engineCancelledParticipants: string[] = [];

      try {
        if (input.operation === 'cancel_delivery') {
          const target = input.targetDeliveryId ? deliveryToRes.get(input.targetDeliveryId) : undefined;
          const resId = target?.resId ?? `res_missing_${sha256Hex(input.targetDeliveryId ?? 'none').slice(0, 12)}`;
          const cancelled = engine.cancelReservation(resId, { reason: input.reason, nowMs });
          enginePreviousState = cancelled.previousState;
          engineCancelledParticipants = [resToParticipant.get(cancelled.reservation.id) ?? cancelled.reservation.agentId];
        } else if (input.operation === 'cancel_outside') {
          const cancelled = engine.cancelOutsideWatcher(input.activation ?? '', nowMs);
          engineCancelledParticipants = cancelled.cancelledReservationIds.map((rid) => resToParticipant.get(rid) ?? rid);
        } else if (input.operation === 'cancel_queued') {
          for (const info of deliveryToRes.values()) {
            if (info.initialState !== 'queued') continue;
            const cancelled = engine.cancelReservation(info.resId, { reason: input.reason, nowMs });
            engineCancelledParticipants.push(resToParticipant.get(cancelled.reservation.id) ?? info.participantId);
          }
        } else if (input.operation === 'admit_self_cancel') {
          if (input.activation) {
            const cancelled = engine.cancelOutsideWatcher(input.activation, nowMs);
            engineCancelledParticipants = cancelled.cancelledReservationIds.map((rid) => resToParticipant.get(rid) ?? rid);
          } else {
            const target = input.targetDeliveryId ? deliveryToRes.get(input.targetDeliveryId) : undefined;
            const resId = target?.resId ?? `res_missing_${sha256Hex(input.targetDeliveryId ?? 'none').slice(0, 12)}`;
            const cancelled = engine.cancelReservation(resId, { reason: input.reason, nowMs });
            enginePreviousState = cancelled.previousState;
            engineCancelledParticipants = [resToParticipant.get(cancelled.reservation.id) ?? cancelled.reservation.agentId];
          }
        }
      } catch (err) {
        engineOk = false;
        engineErrorCode = err instanceof CollaborationError ? err.code : 'ERROR';
      }

      const diffs: string[] = [];
      if (input.legacy.ok !== engineOk) {
        diffs.push(`ok(legacy=${input.legacy.ok}, engine=${engineOk}${engineErrorCode ? `:${engineErrorCode}` : ''})`);
      } else if (!input.legacy.ok && !engineOk) {
        if (input.legacy.errorCode && engineErrorCode && input.legacy.errorCode !== engineErrorCode) {
          diffs.push(`errorCode(legacy=${input.legacy.errorCode}, engine=${engineErrorCode})`);
        }
      } else {
        const legCanc = [...input.legacy.cancelledParticipantIds].sort().join(',');
        const engCanc = [...engineCancelledParticipants].sort().join(',');
        if (legCanc !== engCanc) {
          diffs.push(`cancelled(legacy=[${legCanc}], engine=[${engCanc}])`);
        }
        if (input.legacy.previousState !== undefined && enginePreviousState !== undefined && input.legacy.previousState !== enginePreviousState) {
          diffs.push(`previousState(legacy=${input.legacy.previousState}, engine=${enginePreviousState})`);
        }
      }

      const entry: RoomDeliveryComparisonEntry = {
        at: nowIso,
        kind: 'cancel',
        roomId: input.room.id,
        matched: diffs.length === 0,
        diffs,
        legacy: {
          ok: input.legacy.ok,
          recipients: [...input.legacy.cancelledParticipantIds],
          ...(input.legacy.errorCode ? { errorCode: input.legacy.errorCode } : {}),
        },
        engine: {
          ok: engineOk,
          recipients: engineCancelledParticipants,
          ...(engineErrorCode ? { errorCode: engineErrorCode } : {}),
        },
      };
      this.recordEntry(entry);
      return entry;
    } catch {
      this.errorCount += 1;
      return undefined;
    }
  }

  private emitBoundedWarningLine(rawLine: string): void {
    try {
      if (this.warningsEmitted < this.maxWarnings) {
        this.warningsEmitted += 1;
        const safeLine = redactSecrets(rawLine).slice(0, 600);
        this.log(safeLine);
        return;
      }
      this.suppressedWarnings += 1;
      if (!this.capNoticeEmitted) {
        this.capNoticeEmitted = true;
        this.log(`[rooms-compare] warning cap (${this.maxWarnings}) reached; suppressing further console warnings (inspect System rooms-compare summary)`);
      }
    } catch {
      // Logger errors must never escape into RoomService.
    }
  }

  private emitBoundedWarning(entry: RoomDeliveryComparisonEntry): void {
    this.emitBoundedWarningLine(
      `[rooms-compare] diff (${entry.kind}) room=${entry.roomId}: ${entry.diffs.join('; ')}${entry.engine.diagnostics?.length ? ` [diagnostics: ${entry.engine.diagnostics.join(',')}]` : ''}`,
    );
  }

  private recordEntry(entry: RoomDeliveryComparisonEntry): void {
    this.comparedCount += 1;
    if (entry.matched) {
      this.matchedCount += 1;
    } else {
      this.diffCount += 1;
      this.lastDiffAt = entry.at;
      this.diffsHistory.push(entry);
      if (this.diffsHistory.length > this.maxHistory) {
        this.diffsHistory.splice(0, this.diffsHistory.length - this.maxHistory);
      }
      this.summaryDiffsHistory.push(toDiffMeta(entry));
      if (this.summaryDiffsHistory.length > this.maxHistory) {
        this.summaryDiffsHistory.splice(0, this.summaryDiffsHistory.length - this.maxHistory);
      }
      this.emitBoundedWarning(entry);
    }
    if (this.onComparison) {
      try {
        this.onComparison(entry);
      } catch {
        // Observer errors must never escape into RoomService.
      }
    }
  }

  getCompareSummary(): RoomsCompareSummary {
    return {
      enabled: !this.closed,
      comparisonsRun: this.comparedCount,
      diffsFound: this.diffCount,
      dropped: this.droppedCount,
      ...(this.lastDiffAt ? { lastDiffAt: this.lastDiffAt } : {}),
      recentDiffs: [...this.summaryDiffsHistory],
    };
  }

  stats(): RoomDeliveryCompareStats {
    return {
      enabled: !this.closed,
      comparedCount: this.comparedCount,
      matchedCount: this.matchedCount,
      diffCount: this.diffCount,
      errorCount: this.errorCount,
      droppedCount: this.droppedCount,
      suppressedWarnings: this.suppressedWarnings,
      recentDiffs: [...this.diffsHistory],
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.clearDrainHandle();
    this.pending.length = 0;
    this.resolveDrainWaiters();
    try {
      this.mem?.close();
    } catch {
      // ignore teardown errors
    }
    this.mem = undefined;
    this.engine = undefined;
  }
}
