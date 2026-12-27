import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { backup as sqliteBackup, type DatabaseSync } from 'node:sqlite';
import {
  NO_REPLY,
  NO_REPLY_RE,
  OPEN_FLOOR,
  parseRecipients,
  type Addressable,
  type Room,
  type RoomDelivery,
  type RoomDeliveryState,
  type RoomFloor,
  type RoomMessage,
  type RoomOrdering,
  type RoomParticipant,
  type RoomVia,
} from '../../shared/rooms.js';
import type { OutsideWatchMarker } from '../../shared/watchers.js';
import { canonicalManagedAgentId } from '../agents/agent-id.js';
import {
  ALLOWED_BACKENDS,
  AgentHandleSchema,
  AgentRoleDefaultsSchema,
  ConversationIdSchema,
  ConversationMessageIdSchema,
  ConversationThreadIdSchema,
  OperationIdSchema,
  PersistentAgentIdSchema,
  TurnReservationIdSchema,
  type AllowedBackend,
  type ConversationMessageRecord,
  type ConversationRecord,
  type ConversationThreadRecord,
  type TransactionalOutboxItem,
  type TurnReservationRecord,
} from '../../shared/runtime-contract-v2.js';
import type { ConversationShadowSnapshot } from '../../shared/native-architecture-contracts.js';
import { redactSecrets } from '../agents/redact.js';
import type { LatticeDb } from '../db/lattice-db.js';
import {
  TransactionalOutbox,
  type HostOperationQueryFn,
  type ReconcileOptions,
  type ReconciliationReport,
} from '../db/outbox.js';

export { NO_REPLY, NO_REPLY_RE, parseRecipients };

export type CollaborationErrorCode =
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'CONFLICT'
  | 'ARCHIVED'
  | 'STOPPED'
  | 'STALE_REVISION'
  | 'RESERVATION_NOT_ACTIVE'
  | 'LEASE_MISMATCH'
  | 'UNKNOWN_RECIPIENT'
  | 'NO_RECIPIENTS';

export class CollaborationError extends Error {
  readonly code: CollaborationErrorCode;

  constructor(code: CollaborationErrorCode, message: string) {
    super(message);
    this.name = 'CollaborationError';
    this.code = code;
  }
}

function collabError(code: CollaborationErrorCode, message: string): CollaborationError {
  return new CollaborationError(code, message);
}

export type SqliteRoomOrdering = 'concurrent' | 'sequential';

export interface RoomShadowMetaRecord {
  readonly conversationId: string;
  readonly legacyRoomId?: string;
  readonly floor: RoomFloor;
  readonly ordering: SqliteRoomOrdering;
  readonly archived: boolean;
  readonly maxAgentHops: number;
  readonly maxFanoutPerTurn: number;
  readonly sourceSha256?: string;
  readonly updatedAt: string;
}

export interface ConversationMetaExtra {
  readonly defaultRecipients?: readonly string[];
  readonly watcherAgentIds?: readonly string[];
  readonly openTurns?: number;
  readonly cwd?: string;
  readonly sharedKey?: string;
}

export interface ConversationView {
  readonly conversation: ConversationRecord;
  readonly meta: RoomShadowMetaRecord;
  readonly extra: ConversationMetaExtra;
}

export interface MessageCompatMetadata {
  readonly outsideWatcher?: OutsideWatchMarker;
  readonly sender?: RoomMessage['sender'];
  readonly externalMentions?: readonly string[];
  readonly kind?: RoomMessage['kind'];
  readonly taskId?: string;
  readonly via?: RoomVia;
  readonly shared?: true;
  readonly outcome?: RoomMessage['outcome'];
  readonly legacyDeliveryId?: string;
  readonly legacyKey?: string;
  readonly legacyRecipients?: readonly string[];
  readonly legacyAuthor?: string;
  readonly attachments?: RoomMessage['attachments'];
}

export interface StoredConversationMessage {
  readonly message: ConversationMessageRecord;
  readonly metadata?: MessageCompatMetadata;
}

export interface ConversationDeliveryPayload {
  readonly reservationId: string;
  readonly conversationId: string;
  readonly threadId?: string;
  readonly agentId: string;
  readonly triggerSeq: number;
  readonly conversationRevision: number;
  readonly hopDepth: number;
  readonly seenChain: readonly string[];
  readonly choice: boolean;
  readonly peer: boolean;
  readonly outsideWatcher?: OutsideWatchMarker;
  readonly shared?: true;
  readonly sender?: RoomMessage['sender'];
  readonly taskId?: string;
}

export type CollaborationDiagnostic =
  | {
      readonly kind: 'fanout_bounded';
      readonly limit: number;
      readonly requestedCount: number;
      readonly reservedCount: number;
      readonly droppedAgentIds: readonly string[];
    }
  | {
      readonly kind: 'hop_limit_exceeded';
      readonly hopDepth: number;
      readonly maxAgentHops: number;
      readonly blockedAgentIds: readonly string[];
    }
  | {
      readonly kind: 'cycle_detected';
      readonly agentId: string;
      readonly hopDepth: number;
      readonly seenChain: readonly string[];
    }
  | {
      readonly kind: 'open_turns_limit_reached';
      readonly limit: number;
      readonly turnsSinceRequest: number;
      readonly blockedAgentIds: readonly string[];
    }
  | {
      readonly kind: 'reservation_superseded';
      readonly agentId: string;
      readonly supersededReservationId: string;
      readonly supersededOperationId: string;
    };

export interface CreateConversationInput {
  readonly id?: string;
  readonly projectId?: string;
  readonly teamId?: string;
  readonly kind?: 'direct' | 'room' | 'shared_room';
  readonly title: string;
  readonly participantAgentIds: readonly string[];
  readonly floor?: RoomFloor;
  readonly ordering?: SqliteRoomOrdering | RoomOrdering;
  readonly maxAgentHops?: number;
  readonly maxFanoutPerTurn?: number;
  readonly legacyRoomId?: string;
  readonly defaultRecipients?: readonly string[];
  readonly watcherAgentIds?: readonly string[];
  readonly openTurns?: number;
  readonly cwd?: string;
  readonly sharedKey?: string;
  readonly nowMs?: number;
}

export interface UpdateConversationInput {
  readonly title?: string;
  readonly participantAgentIds?: readonly string[];
  readonly floor?: RoomFloor;
  readonly ordering?: SqliteRoomOrdering | RoomOrdering;
  readonly maxAgentHops?: number;
  readonly maxFanoutPerTurn?: number;
  readonly defaultRecipients?: readonly string[];
  readonly watcherAgentIds?: readonly string[];
  readonly openTurns?: number;
  readonly nowMs?: number;
}

export interface CreateThreadInput {
  readonly id?: string;
  readonly conversationId: string;
  readonly parentMessageSeq?: number;
  readonly title?: string;
  readonly nowMs?: number;
}

export interface PostMessageInput {
  readonly conversationId: string;
  readonly operationId: string;
  readonly authorKind: 'human' | 'agent' | 'system';
  readonly authorId: string;
  readonly body: string;
  readonly threadId?: string;
  readonly replyToSeq?: number;
  readonly expectedRevision?: number;
  readonly recipients?: readonly string[];
  readonly literal?: boolean;
  readonly quiet?: boolean;
  readonly choice?: boolean;
  readonly externalHandles?: readonly string[];
  readonly externalMentions?: readonly string[];
  readonly outsideWatcher?: OutsideWatchMarker;
  readonly sender?: RoomMessage['sender'];
  readonly kind?: RoomMessage['kind'];
  readonly taskId?: string;
  readonly via?: RoomVia;
  readonly shared?: true;
  readonly nowMs?: number;
  /** Test-only fault-injection hook invoked inside `BEGIN IMMEDIATE` right before commit. */
  readonly onBeforeCommit?: () => void;
}

export interface PostMessageResult {
  readonly idempotentReplay: boolean;
  readonly message: ConversationMessageRecord;
  readonly externalMentions: readonly string[];
  readonly reservations: readonly TurnReservationRecord[];
  readonly outboxItems: readonly TransactionalOutboxItem[];
  readonly diagnostics: readonly CollaborationDiagnostic[];
}

export interface ClaimTurnOptions {
  readonly leaseOwner: string;
  readonly leaseMs: number;
  readonly conversationId?: string;
  readonly agentId?: string;
  readonly nowMs?: number;
}

export interface ClaimedTurn {
  readonly reservation: TurnReservationRecord;
  readonly outboxItem: TransactionalOutboxItem;
  readonly payload: ConversationDeliveryPayload;
}

export interface SettleTurnInput {
  readonly reservationId?: string;
  readonly operationId?: string;
  readonly outcome: 'finished' | 'failed' | 'interrupted' | 'cancelled' | 'unknown';
  readonly replyText?: string;
  readonly complete?: boolean;
  readonly replyOperationId?: string;
  readonly leaseOwner?: string;
  readonly expectedRevision?: number;
  readonly error?: string;
  readonly nowMs?: number;
  /** Test-only fault-injection hook invoked inside `BEGIN IMMEDIATE` right before commit. */
  readonly onBeforeCommit?: () => void;
}

export interface SettleTurnResult {
  readonly idempotentReplay: boolean;
  readonly reservation: TurnReservationRecord;
  readonly outboxItem: TransactionalOutboxItem;
  readonly passed: boolean;
  readonly replyMessage?: ConversationMessageRecord;
  readonly followUpReservations: readonly TurnReservationRecord[];
  readonly followUpOutboxItems: readonly TransactionalOutboxItem[];
  readonly diagnostics: readonly CollaborationDiagnostic[];
}

export interface StopConversationResult {
  readonly conversationId: string;
  readonly stoppedThroughSeq: number;
  readonly revision: number;
  readonly cancelledReservationIds: readonly string[];
  readonly cancelledOutboxOperationIds: readonly string[];
}

export interface CancelReservationOptions {
  readonly reason?: string;
  readonly nowMs?: number;
}

export interface CancelReservationResult {
  readonly reservation: TurnReservationRecord;
  readonly outboxItem?: TransactionalOutboxItem;
  readonly previousState: 'reserved' | 'dispatched';
}

export interface AcceptSharedRunInput {
  readonly key: string;
  readonly title: string;
  readonly agentId: string;
  readonly text: string;
  readonly projectId?: string;
  readonly cwd?: string;
  readonly nowMs?: number;
}

export interface AcceptSharedRunResult {
  readonly idempotentReplay: boolean;
  readonly conversationId: string;
  readonly reservationId: string;
  readonly operationId: string;
  readonly messageSeq: number;
}

export interface SharedRunStatus {
  readonly conversationId: string;
  readonly reservationId: string;
  readonly operationId: string;
  readonly agentId: string;
  readonly reservationState: TurnReservationRecord['state'];
  readonly outboxState: TransactionalOutboxItem['state'];
  readonly error?: string;
}

export interface LegacyRoomsStateLike {
  readonly schemaVersion?: number;
  readonly rooms: readonly (Room & { key?: string })[];
  readonly messages: readonly RoomMessage[];
  readonly deliveries: readonly RoomDelivery[];
  readonly nextSeq: Readonly<Record<string, number>>;
  readonly teams?: ReadonlyArray<{
    readonly id: string;
    readonly participants?: ReadonlyArray<{
      readonly id?: string;
      readonly handle?: string;
      readonly role?: string;
      readonly sessionId?: string;
      readonly color?: number;
    }>;
  }>;
}

export interface ImportLegacyRoomsOptions {
  readonly sourcePath?: string;
  readonly sourceSha256?: string;
  readonly force?: boolean;
  /** When false, disables incremental per-room/per-message diffing and forces a full rewrite. Defaults to true. */
  readonly incremental?: boolean;
  /** When false, skips taking the pre-first-copy backup. Defaults to true. */
  readonly takeFirstCopyBackup?: boolean;
  /** When true (SQLite rooms authoritative), never reads or copies rooms.json for shadow backups. */
  readonly skipRoomsJsonBackup?: boolean;
  /**
   * When true, permits taking the one-time WAL-safe SQLite snapshot (`VACUUM INTO`) if missing.
   * Defaults to `false` on save/mirror paths so `RoomService.save()` NEVER executes `VACUUM INTO` inline.
   */
  readonly allowSqliteVacuumBackup?: boolean;
  /** Optional hook executed inside the same `BEGIN IMMEDIATE` transaction right before commit. */
  readonly afterSyncInTx?: (raw: DatabaseSync) => void;
  readonly now?: () => Date;
  readonly onBeforeCommit?: () => void;
}

export interface ImportLegacyRoomsSummary {
  readonly status: 'completed' | 'skipped';
  readonly receiptId: string;
  readonly sourceSha256: string;
  readonly importedRooms: number;
  readonly importedMessages: number;
  readonly importedDeliveries: number;
  readonly skippedCursorParticipants: number;
  readonly archivedPrunedRooms: number;
  readonly deletedRooms: number;
  readonly deletedMessages: number;
  readonly skippedUnchangedRooms: number;
  readonly backupPath?: string;
}

export interface RoomsShadowComparisonReport {
  readonly equivalent: boolean;
  readonly missingInShadowRooms: string[];
  readonly extraInShadowRooms: string[];
  readonly missingInShadowMessages: Array<{ roomId: string; seq: number }>;
  readonly extraInShadowMessages: Array<{ roomId: string; seq: number }>;
  readonly mismatchedMessages: Array<{ roomId: string; seq: number; field: string }>;
}

export interface SemanticEquivalenceMismatch {
  readonly scope: 'rooms' | 'room' | 'participants' | 'messages' | 'deliveries';
  readonly roomId?: string;
  readonly detail: string;
}

export interface RoomsSemanticEquivalenceReport {
  readonly equivalent: boolean;
  readonly checkedRooms: number;
  readonly checkedMessages: number;
  readonly checkedDeliveries: number;
  readonly mismatches: readonly SemanticEquivalenceMismatch[];
}

interface ConversationRow {
  id: string;
  project_id: string | null;
  team_id: string | null;
  kind: 'direct' | 'room' | 'shared_room';
  title: string;
  participant_agent_ids_json: string;
  open_floor: number;
  revision: number;
  stopped_through_seq: number;
  last_seq: number;
  created_at: string;
  updated_at: string;
}

interface RoomShadowMetaRow {
  conversation_id: string;
  legacy_room_id: string | null;
  floor: RoomFloor;
  ordering: SqliteRoomOrdering;
  archived: number;
  max_agent_hops: number;
  max_fanout_per_turn: number;
  source_sha256: string | null;
  updated_at: string;
}

interface ThreadRow {
  id: string;
  conversation_id: string;
  parent_message_seq: number | null;
  title: string | null;
  status: 'open' | 'resolved' | 'archived';
  created_at: string;
  updated_at: string;
}

interface MessageRow {
  id: string;
  conversation_id: string;
  thread_id: string | null;
  seq: number;
  author_kind: 'human' | 'agent' | 'system';
  author_id: string;
  body: string;
  mentioned_agent_ids_json: string;
  reply_to_seq: number | null;
  operation_id: string | null;
  created_at: string;
}

interface ReservationRow {
  id: string;
  conversation_id: string;
  thread_id: string | null;
  agent_id: string;
  operation_id: string;
  conversation_revision: number;
  trigger_seq: number;
  hop_depth: number;
  seen_chain_json: string;
  state: TurnReservationRecord['state'];
  created_at: string;
  updated_at: string;
}

interface AgentRow {
  id: string;
  handle: string;
  status: 'active' | 'paused' | 'archived' | 'tombstoned';
  archived_at: string | null;
  tombstoned_at: string | null;
  updated_at: string;
}

interface LegacyRoomShadowBlob {
  readonly legacyRoomId: string;
  readonly conversationId: string;
  readonly key?: string;
  readonly title: string;
  readonly cwd: string;
  readonly projectId?: string;
  readonly teamId?: string;
  readonly floor: RoomFloor;
  readonly rawFloor?: RoomFloor;
  readonly ordering: SqliteRoomOrdering;
  readonly rawOrdering?: RoomOrdering;
  readonly openTurns?: number;
  readonly revision: number;
  readonly createdAt?: string;
  readonly updatedAt?: string;
  readonly archivedAt?: string;
  readonly defaultRecipients: readonly string[];
  readonly nextSeq: number;
  readonly participants: readonly (RoomParticipant & { readonly agentId?: string })[];
}

interface LegacyDeliveryShadowEntry {
  readonly id: string;
  readonly roomId: string;
  readonly messageSeq: number;
  readonly participantId: string;
  readonly sessionId: string;
  readonly key: string;
  readonly state: RoomDeliveryState;
  readonly actionId?: string;
  readonly replySeq?: number;
  readonly passed?: boolean;
  readonly choice?: boolean;
  readonly peer?: boolean;
  readonly shared?: true;
  readonly outsideWatcher?: OutsideWatchMarker;
  readonly waitKind?: RoomDelivery['waitKind'];
  readonly waiting?: string;
  readonly error?: string;
  readonly depth?: number;
  readonly submitted?: boolean;
  readonly automated?: boolean;
  readonly taskId?: string;
  readonly contextSeqs?: readonly number[];
  readonly contextFrom?: number;
  readonly contextTo?: number;
  readonly contextHash?: string;
  readonly omitted?: number;
  readonly teamRevision?: number;
  readonly brief?: RoomDelivery['brief'];
  readonly told?: RoomDelivery['told'];
  readonly createdAt: string;
  readonly updatedAt: string;
}

const DEFAULT_MAX_AGENT_HOPS = 6;
const DEFAULT_MAX_FANOUT_PER_TURN = 12;
const META_CONV_EXTRA_PREFIX = 'collab:conv_extra:';
const META_MSG_COMPAT_PREFIX = 'collab:msg_meta:';
const META_RES_PASSED_PREFIX = 'collab:res_passed:';
const META_SHARED_KEY_PREFIX = 'collab:shared_key:';
const META_LEGACY_ROOM_PREFIX = 'room_shadow:room:';
const META_LEGACY_DELIVERIES_PREFIX = 'room_shadow:deliveries:';
const META_LEGACY_ROOM_DIGEST_PREFIX = 'room_shadow:digest:';
const META_FIRST_COPY_BACKUP_KEY = 'room_shadow:first_copy_backup';

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function deterministicId(prefix: string, seed: string): string {
  return `${prefix}_${sha256Hex(`${prefix}:${seed}`).slice(0, 16)}`;
}

function randomPrefixedId(prefix: string): string {
  return `${prefix}_${randomBytes(8).toString('hex')}`;
}

function toIso(ms: number): string {
  if (!Number.isFinite(ms)) throw collabError('INVALID_INPUT', `Invalid timestamp ms: ${ms}`);
  return new Date(ms).toISOString();
}

function normalizeOrdering(value: SqliteRoomOrdering | RoomOrdering | undefined): SqliteRoomOrdering {
  if (value === 'sequential') return 'sequential';
  return 'concurrent';
}

function parseJsonStringArray(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.filter((v): v is string => typeof v === 'string') : [];
  } catch {
    return [];
  }
}

function readMetaJson<T>(rawDb: DatabaseSync, key: string): T | undefined {
  const row = rawDb.prepare('SELECT value FROM metadata WHERE key = ?').get(key) as { value?: string } | undefined;
  if (!row?.value) return undefined;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return undefined;
  }
}

function writeMetaJson(rawDb: DatabaseSync, key: string, value: unknown): void {
  rawDb
    .prepare('INSERT INTO metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, JSON.stringify(value));
}

function rowToConversation(row: ConversationRow): ConversationRecord {
  return {
    id: row.id,
    ...(row.project_id ? { projectId: row.project_id } : {}),
    ...(row.team_id ? { teamId: row.team_id } : {}),
    kind: row.kind,
    title: row.title,
    participantAgentIds: parseJsonStringArray(row.participant_agent_ids_json),
    openFloor: Boolean(row.open_floor),
    revision: Number(row.revision),
    stoppedThroughSeq: Number(row.stopped_through_seq),
    lastSeq: Number(row.last_seq),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToShadowMeta(row: RoomShadowMetaRow): RoomShadowMetaRecord {
  return {
    conversationId: row.conversation_id,
    ...(row.legacy_room_id ? { legacyRoomId: row.legacy_room_id } : {}),
    floor: row.floor,
    ordering: row.ordering,
    archived: Boolean(row.archived),
    maxAgentHops: Number(row.max_agent_hops),
    maxFanoutPerTurn: Number(row.max_fanout_per_turn),
    ...(row.source_sha256 ? { sourceSha256: row.source_sha256 } : {}),
    updatedAt: row.updated_at,
  };
}

function rowToThread(row: ThreadRow): ConversationThreadRecord {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    ...(row.parent_message_seq !== null ? { parentMessageSeq: Number(row.parent_message_seq) } : {}),
    ...(row.title !== null ? { title: row.title } : {}),
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function rowToMessage(row: MessageRow): ConversationMessageRecord {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    ...(row.thread_id ? { threadId: row.thread_id } : {}),
    seq: Number(row.seq),
    authorKind: row.author_kind,
    authorId: row.author_id,
    body: row.body,
    mentionedAgentIds: parseJsonStringArray(row.mentioned_agent_ids_json),
    ...(row.reply_to_seq !== null ? { replyToSeq: Number(row.reply_to_seq) } : {}),
    ...(row.operation_id ? { operationId: row.operation_id } : {}),
    createdAt: row.created_at,
  };
}

function rowToReservation(row: ReservationRow): TurnReservationRecord {
  return {
    id: row.id,
    conversationId: row.conversation_id,
    ...(row.thread_id ? { threadId: row.thread_id } : {}),
    agentId: row.agent_id,
    operationId: row.operation_id,
    conversationRevision: Number(row.conversation_revision),
    triggerSeq: Number(row.trigger_seq),
    hopDepth: Number(row.hop_depth),
    seenChain: parseJsonStringArray(row.seen_chain_json),
    state: row.state,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function orderingScopeFor(conversationId: string, ordering: SqliteRoomOrdering, agentId: string): string {
  return ordering === 'sequential' ? `conv:${conversationId}` : `conv:${conversationId}:agent:${agentId}`;
}

function reservationOperationId(seed: string): string {
  return `cdel_${sha256Hex(seed).slice(0, 24)}`;
}

function parseDeliveryPayload(rawJson: string): ConversationDeliveryPayload | undefined {
  try {
    const parsed = JSON.parse(rawJson) as Partial<ConversationDeliveryPayload>;
    if (!parsed || typeof parsed !== 'object' || typeof parsed.reservationId !== 'string' || typeof parsed.conversationId !== 'string') {
      return undefined;
    }
    return parsed as ConversationDeliveryPayload;
  } catch {
    return undefined;
  }
}

function sanitizeHandleBase(raw: string, fallbackSeed: string): string {
  const scrubbed = redactSecrets(raw).replace(/\[redacted[^\]]*\]/gi, '');
  const lower = scrubbed.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').replace(/-{2,}/g, '-');
  const prefixed = /^[a-z]/.test(lower) ? lower : `a-${lower}`.replace(/-+$/, '');
  const trimmed = prefixed.slice(0, 24).replace(/-+$/, '');
  if (AgentHandleSchema.safeParse(trimmed).success) return trimmed;
  return `a-${sha256Hex(fallbackSeed).slice(0, 10)}`;
}

function disambiguateHandle(base: string, seed: string, used: Set<string>): string {
  const suffixBase = sha256Hex(seed).slice(0, 6);
  const candidate = `${base.slice(0, 17).replace(/-+$/, '')}-${suffixBase}`;
  if (!used.has(candidate) && AgentHandleSchema.safeParse(candidate).success) return candidate;
  for (let i = 0; i < 1000; i += 1) {
    const tag = `${i}`;
    const alt = `${base.slice(0, 23 - tag.length).replace(/-+$/, '')}-${tag}`;
    if (!used.has(alt) && AgentHandleSchema.safeParse(alt).success) return alt;
  }
  return `agent-${sha256Hex(`${seed}:fallback`).slice(0, 12)}`;
}

function isAllowedProvider(provider: unknown): provider is AllowedBackend {
  return typeof provider === 'string' && (ALLOWED_BACKENDS as readonly string[]).includes(provider);
}

function legacyDeliveryStateToReservationState(state: RoomDeliveryState): TurnReservationRecord['state'] {
  switch (state) {
    case 'queued':
      return 'reserved';
    case 'sending':
      return 'dispatched';
    case 'finished':
      return 'settled';
    case 'cancelled':
    case 'failed':
    case 'held':
    case 'unknown':
    default:
      return 'cancelled';
  }
}

function canonicalRoomsStateJson(state: LegacyRoomsStateLike): string {
  return JSON.stringify({
    rooms: state.rooms,
    messages: state.messages,
    deliveries: state.deliveries,
    nextSeq: state.nextSeq,
  });
}

function assertPositiveInt(value: number, name: string): void {
  if (!Number.isInteger(value) || value < 1) {
    throw collabError('INVALID_INPUT', `${name} must be a positive integer (got ${String(value)})`);
  }
}

/**
 * Transactional SQLite group collaboration engine built atop `LatticeDb` + `TransactionalOutbox` (`CP-3.3`).
 *
 * Guarantees:
 * - Atomic `BEGIN IMMEDIATE` transactions across `conversations`, `room_shadow_meta`, `threads`, `messages`,
 *   `turn_reservations`, and `outbox` (`kind: 'conversation_delivery'`).
 * - Verbatim mention parity via `parseRecipients`, `NO_REPLY`, and `NO_REPLY_RE` from `shared/rooms.ts`.
 * - Atomic `stopped_through_seq` stop boundaries and strict late-event / late-reply rejection.
 * - Bounded fan-out (`max_fanout_per_turn`) and cycle / hop-depth protection (`max_agent_hops`, `seen_chain_json`).
 * - Idempotent `operation_id` replay and crash recovery with zero duplicate messages or turns.
 * - Strictly additive compatibility (`ignoredByOlder` is never flipped to `false`).
 */
export class GroupCollaborationEngine {
  readonly db: LatticeDb;
  readonly outbox: TransactionalOutbox;
  private readonly now: () => number;

  constructor(db: LatticeDb, options: { readonly outbox?: TransactionalOutbox; readonly now?: () => number } = {}) {
    this.db = db;
    this.outbox = options.outbox ?? new TransactionalOutbox(db);
    this.now = options.now ?? (() => Date.now());
  }

  private getConversationRows(raw: DatabaseSync, conversationId: string): { conv: ConversationRow; meta: RoomShadowMetaRow } {
    const conv = raw
      .prepare('SELECT * FROM conversations WHERE id = ?')
      .get(conversationId) as unknown as ConversationRow | undefined;
    if (!conv) {
      throw collabError('NOT_FOUND', `Conversation not found: ${conversationId}`);
    }
    const meta = raw
      .prepare('SELECT * FROM room_shadow_meta WHERE conversation_id = ?')
      .get(conversationId) as unknown as RoomShadowMetaRow | undefined;
    if (!meta) {
      const nowIso = conv.updated_at;
      const fallback: RoomShadowMetaRow = {
        conversation_id: conv.id,
        legacy_room_id: null,
        floor: conv.open_floor ? 'open' : 'addressed',
        ordering: 'concurrent',
        archived: 0,
        max_agent_hops: DEFAULT_MAX_AGENT_HOPS,
        max_fanout_per_turn: DEFAULT_MAX_FANOUT_PER_TURN,
        source_sha256: null,
        updated_at: nowIso,
      };
      return { conv, meta: fallback };
    }
    return { conv, meta };
  }

  private loadParticipantsInOrder(raw: DatabaseSync, participantAgentIds: readonly string[]): {
    addressables: Addressable[];
    byId: Map<string, AgentRow>;
  } {
    const byId = new Map<string, AgentRow>();
    const addressables: Addressable[] = [];
    const stmt = raw.prepare('SELECT id, handle, status, archived_at, tombstoned_at, updated_at FROM agents WHERE id = ?');
    for (const agentId of participantAgentIds) {
      const row = stmt.get(agentId) as unknown as AgentRow | undefined;
      if (!row) continue;
      byId.set(row.id, row);
      const removed = row.status === 'archived' || row.status === 'tombstoned';
      addressables.push({
        id: row.id,
        handle: row.handle,
        ...(removed ? { removedAt: row.archived_at ?? row.tombstoned_at ?? row.updated_at } : {}),
        ...(row.status === 'paused' ? { paused: true } : {}),
      });
    }
    return { addressables, byId };
  }

  private assertAgentsExist(raw: DatabaseSync, agentIds: readonly string[]): void {
    const stmt = raw.prepare('SELECT id FROM agents WHERE id = ?');
    for (const agentId of agentIds) {
      if (!PersistentAgentIdSchema.safeParse(agentId).success) {
        throw collabError('INVALID_INPUT', `Invalid participant agentId: ${agentId}`);
      }
      const found = stmt.get(agentId) as { id?: string } | undefined;
      if (!found?.id) {
        throw collabError('NOT_FOUND', `Participant agent not found: ${agentId}`);
      }
    }
  }

  private assertThreadBelongs(raw: DatabaseSync, conversationId: string, threadId: string | undefined): void {
    if (!threadId) return;
    const row = raw
      .prepare('SELECT id, conversation_id, status FROM threads WHERE id = ?')
      .get(threadId) as { id: string; conversation_id: string; status: string } | undefined;
    if (!row || row.conversation_id !== conversationId) {
      throw collabError('NOT_FOUND', `Thread ${threadId} not found in conversation ${conversationId}`);
    }
    if (row.status === 'archived') {
      throw collabError('ARCHIVED', `Thread ${threadId} is archived`);
    }
  }

  createConversation(input: CreateConversationInput): ConversationView {
    const title = input.title.trim();
    if (!title || title.length > 200) {
      throw collabError('INVALID_INPUT', 'Conversation title must be 1 to 200 characters');
    }
    const id = input.id ?? randomPrefixedId('conv');
    if (!ConversationIdSchema.safeParse(id).success) {
      throw collabError('INVALID_INPUT', `Invalid conversationId: ${id}`);
    }
    const kind = input.kind ?? 'room';
    const floor: RoomFloor = input.floor ?? 'open';
    const ordering = normalizeOrdering(input.ordering);
    const maxAgentHops = input.maxAgentHops ?? DEFAULT_MAX_AGENT_HOPS;
    const maxFanoutPerTurn = input.maxFanoutPerTurn ?? DEFAULT_MAX_FANOUT_PER_TURN;
    assertPositiveInt(maxAgentHops, 'maxAgentHops');
    assertPositiveInt(maxFanoutPerTurn, 'maxFanoutPerTurn');
    if (input.openTurns !== undefined) {
      if (!Number.isInteger(input.openTurns) || input.openTurns < OPEN_FLOOR.min || input.openTurns > OPEN_FLOOR.max) {
        throw collabError('INVALID_INPUT', `openTurns must be an integer between ${OPEN_FLOOR.min} and ${OPEN_FLOOR.max}`);
      }
    }
    const participantAgentIds = [...new Set(input.participantAgentIds)];
    const nowIso = toIso(input.nowMs ?? this.now());

    return this.db.transaction((raw) => {
      const existing = raw.prepare('SELECT id FROM conversations WHERE id = ?').get(id) as { id?: string } | undefined;
      if (existing) {
        throw collabError('CONFLICT', `Conversation already exists: ${id}`);
      }
      this.assertAgentsExist(raw, participantAgentIds);

      raw
        .prepare(
          `INSERT INTO conversations (
            id, project_id, team_id, kind, title, participant_agent_ids_json,
            open_floor, revision, stopped_through_seq, last_seq, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, 0, 0, ?, ?)`,
        )
        .run(
          id,
          input.projectId ?? null,
          input.teamId ?? null,
          kind,
          title,
          JSON.stringify(participantAgentIds),
          floor === 'open' ? 1 : 0,
          nowIso,
          nowIso,
        );

      raw
        .prepare(
          `INSERT INTO room_shadow_meta (
            conversation_id, legacy_room_id, floor, ordering, archived,
            max_agent_hops, max_fanout_per_turn, source_sha256, updated_at
          ) VALUES (?, ?, ?, ?, 0, ?, ?, NULL, ?)`,
        )
        .run(id, input.legacyRoomId ?? null, floor, ordering, maxAgentHops, maxFanoutPerTurn, nowIso);

      const extra: ConversationMetaExtra = {
        ...(input.defaultRecipients ? { defaultRecipients: [...input.defaultRecipients] } : {}),
        ...(input.watcherAgentIds ? { watcherAgentIds: [...input.watcherAgentIds] } : {}),
        ...(input.openTurns !== undefined ? { openTurns: input.openTurns } : {}),
        ...(input.cwd ? { cwd: input.cwd } : {}),
        ...(input.sharedKey ? { sharedKey: input.sharedKey } : {}),
      };
      if (Object.keys(extra).length > 0) {
        writeMetaJson(raw, `${META_CONV_EXTRA_PREFIX}${id}`, extra);
      }

      const { conv, meta } = this.getConversationRows(raw, id);
      return { conversation: rowToConversation(conv), meta: rowToShadowMeta(meta), extra };
    });
  }

  getConversation(conversationId: string): ConversationView | undefined {
    const conv = this.db.rawDb
      .prepare('SELECT * FROM conversations WHERE id = ?')
      .get(conversationId) as unknown as ConversationRow | undefined;
    if (!conv) return undefined;
    const meta = this.db.rawDb
      .prepare('SELECT * FROM room_shadow_meta WHERE conversation_id = ?')
      .get(conversationId) as unknown as RoomShadowMetaRow | undefined;
    const extra = readMetaJson<ConversationMetaExtra>(this.db.rawDb, `${META_CONV_EXTRA_PREFIX}${conversationId}`) ?? {};
    return {
      conversation: rowToConversation(conv),
      meta: meta
        ? rowToShadowMeta(meta)
        : {
            conversationId: conv.id,
            floor: conv.open_floor ? 'open' : 'addressed',
            ordering: 'concurrent',
            archived: false,
            maxAgentHops: DEFAULT_MAX_AGENT_HOPS,
            maxFanoutPerTurn: DEFAULT_MAX_FANOUT_PER_TURN,
            updatedAt: conv.updated_at,
          },
      extra,
    };
  }

  listConversations(options: { readonly includeArchived?: boolean } = {}): ConversationView[] {
    const rows = this.db.rawDb
      .prepare(
        `SELECT c.id FROM conversations AS c
         LEFT JOIN room_shadow_meta AS m ON m.conversation_id = c.id
         WHERE (? = 1 OR COALESCE(m.archived, 0) = 0)
         ORDER BY c.updated_at DESC, c.id ASC`,
      )
      .all(options.includeArchived ? 1 : 0) as Array<{ id: string }>;
    return rows.map((r) => this.getConversation(r.id)!).filter(Boolean);
  }

  updateConversation(conversationId: string, patch: UpdateConversationInput): ConversationView {
    if (patch.title !== undefined && (!patch.title.trim() || patch.title.trim().length > 200)) {
      throw collabError('INVALID_INPUT', 'Conversation title must be 1 to 200 characters');
    }
    if (patch.maxAgentHops !== undefined) assertPositiveInt(patch.maxAgentHops, 'maxAgentHops');
    if (patch.maxFanoutPerTurn !== undefined) assertPositiveInt(patch.maxFanoutPerTurn, 'maxFanoutPerTurn');
    if (patch.openTurns !== undefined && (!Number.isInteger(patch.openTurns) || patch.openTurns < OPEN_FLOOR.min || patch.openTurns > OPEN_FLOOR.max)) {
      throw collabError('INVALID_INPUT', `openTurns must be an integer between ${OPEN_FLOOR.min} and ${OPEN_FLOOR.max}`);
    }
    const nowIso = toIso(patch.nowMs ?? this.now());

    return this.db.transaction((raw) => {
      const { conv, meta } = this.getConversationRows(raw, conversationId);
      if (meta.archived) {
        throw collabError('ARCHIVED', `Conversation is archived: ${conversationId}`);
      }
      const nextParticipants = patch.participantAgentIds ? [...new Set(patch.participantAgentIds)] : parseJsonStringArray(conv.participant_agent_ids_json);
      if (patch.participantAgentIds) {
        this.assertAgentsExist(raw, nextParticipants);
      }
      const nextFloor: RoomFloor = patch.floor ?? meta.floor;
      const nextOrdering: SqliteRoomOrdering = patch.ordering ? normalizeOrdering(patch.ordering) : meta.ordering;
      const nextTitle = patch.title !== undefined ? patch.title.trim() : conv.title;
      const nextHops = patch.maxAgentHops ?? meta.max_agent_hops;
      const nextFanout = patch.maxFanoutPerTurn ?? meta.max_fanout_per_turn;
      const nextRevision = Number(conv.revision) + 1;

      raw
        .prepare(
          `UPDATE conversations
           SET title = ?, participant_agent_ids_json = ?, open_floor = ?, revision = ?, updated_at = ?
           WHERE id = ?`,
        )
        .run(nextTitle, JSON.stringify(nextParticipants), nextFloor === 'open' ? 1 : 0, nextRevision, nowIso, conversationId);

      raw
        .prepare(
          `INSERT INTO room_shadow_meta (
             conversation_id, legacy_room_id, floor, ordering, archived,
             max_agent_hops, max_fanout_per_turn, source_sha256, updated_at
           ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?)
           ON CONFLICT(conversation_id) DO UPDATE SET
             floor = excluded.floor,
             ordering = excluded.ordering,
             max_agent_hops = excluded.max_agent_hops,
             max_fanout_per_turn = excluded.max_fanout_per_turn,
             updated_at = excluded.updated_at`,
        )
        .run(conversationId, meta.legacy_room_id, nextFloor, nextOrdering, nextHops, nextFanout, meta.source_sha256, nowIso);

      // Turning open floor off cancels pending peer-triggered reservations and their reserved outbox rows.
      if (meta.floor === 'open' && nextFloor === 'addressed') {
        const peerRows = raw
          .prepare("SELECT id, operation_id FROM turn_reservations WHERE conversation_id = ? AND hop_depth > 0 AND state = 'reserved'")
          .all(conversationId) as Array<{ id: string; operation_id: string }>;
        if (peerRows.length > 0) {
          raw
            .prepare("UPDATE turn_reservations SET state = 'cancelled', updated_at = ? WHERE conversation_id = ? AND hop_depth > 0 AND state = 'reserved'")
            .run(nowIso, conversationId);
          const cancelOutbox = raw.prepare(
            "UPDATE outbox SET state = 'cancelled', lease_owner = NULL, lease_until = NULL, error = ?, updated_at = ? WHERE operation_id = ? AND state = 'reserved'",
          );
          for (const row of peerRows) {
            cancelOutbox.run('Open floor was turned off before this was sent.', nowIso, row.operation_id);
          }
        }
      }

      const prevExtra = readMetaJson<ConversationMetaExtra>(raw, `${META_CONV_EXTRA_PREFIX}${conversationId}`) ?? {};
      const nextExtra: ConversationMetaExtra = {
        ...prevExtra,
        ...(patch.defaultRecipients !== undefined ? { defaultRecipients: [...patch.defaultRecipients] } : {}),
        ...(patch.watcherAgentIds !== undefined ? { watcherAgentIds: [...patch.watcherAgentIds] } : {}),
        ...(patch.openTurns !== undefined ? { openTurns: patch.openTurns } : {}),
      };
      if (Object.keys(nextExtra).length > 0) {
        writeMetaJson(raw, `${META_CONV_EXTRA_PREFIX}${conversationId}`, nextExtra);
      }

      const updated = this.getConversationRows(raw, conversationId);
      return { conversation: rowToConversation(updated.conv), meta: rowToShadowMeta(updated.meta), extra: nextExtra };
    });
  }

  archiveConversation(conversationId: string, nowMs: number = this.now()): StopConversationResult {
    const nowIso = toIso(nowMs);
    return this.db.transaction((raw) => {
      const { meta } = this.getConversationRows(raw, conversationId);
      const stopped = this.stopConversationInTx(raw, conversationId, 'Conversation archived', nowIso);
      raw
        .prepare(
          `INSERT INTO room_shadow_meta (
             conversation_id, legacy_room_id, floor, ordering, archived,
             max_agent_hops, max_fanout_per_turn, source_sha256, updated_at
           ) VALUES (?, ?, ?, ?, 1, ?, ?, ?, ?)
           ON CONFLICT(conversation_id) DO UPDATE SET archived = 1, updated_at = excluded.updated_at`,
        )
        .run(
          conversationId,
          meta.legacy_room_id,
          meta.floor,
          meta.ordering,
          meta.max_agent_hops,
          meta.max_fanout_per_turn,
          meta.source_sha256,
          nowIso,
        );
      return stopped;
    });
  }

  createThread(input: CreateThreadInput): ConversationThreadRecord {
    const id = input.id ?? randomPrefixedId('thread');
    if (!ConversationThreadIdSchema.safeParse(id).success) {
      throw collabError('INVALID_INPUT', `Invalid threadId: ${id}`);
    }
    if (input.parentMessageSeq !== undefined) {
      assertPositiveInt(input.parentMessageSeq, 'parentMessageSeq');
    }
    const title = input.title !== undefined ? input.title.trim() : undefined;
    if (title !== undefined && (!title || title.length > 200)) {
      throw collabError('INVALID_INPUT', 'Thread title must be 1 to 200 characters');
    }
    const nowIso = toIso(input.nowMs ?? this.now());

    return this.db.transaction((raw) => {
      const { conv, meta } = this.getConversationRows(raw, input.conversationId);
      if (meta.archived) {
        throw collabError('ARCHIVED', `Conversation is archived: ${input.conversationId}`);
      }
      if (input.parentMessageSeq !== undefined && input.parentMessageSeq > Number(conv.last_seq)) {
        throw collabError('NOT_FOUND', `Parent message seq ${input.parentMessageSeq} does not exist in ${input.conversationId}`);
      }
      const existing = raw.prepare('SELECT id FROM threads WHERE id = ?').get(id) as { id?: string } | undefined;
      if (existing) {
        throw collabError('CONFLICT', `Thread already exists: ${id}`);
      }
      raw
        .prepare(
          `INSERT INTO threads (id, conversation_id, parent_message_seq, title, status, created_at, updated_at)
           VALUES (?, ?, ?, ?, 'open', ?, ?)`,
        )
        .run(id, input.conversationId, input.parentMessageSeq ?? null, title ?? null, nowIso, nowIso);

      const row = raw.prepare('SELECT * FROM threads WHERE id = ?').get(id) as unknown as ThreadRow;
      return rowToThread(row);
    });
  }

  listThreads(conversationId: string): ConversationThreadRecord[] {
    const rows = this.db.rawDb
      .prepare('SELECT * FROM threads WHERE conversation_id = ? ORDER BY created_at ASC, id ASC')
      .all(conversationId) as unknown as ThreadRow[];
    return rows.map(rowToThread);
  }

  updateThreadStatus(threadId: string, status: 'open' | 'resolved' | 'archived', nowMs: number = this.now()): ConversationThreadRecord {
    const nowIso = toIso(nowMs);
    return this.db.transaction((raw) => {
      const existing = raw.prepare('SELECT * FROM threads WHERE id = ?').get(threadId) as unknown as ThreadRow | undefined;
      if (!existing) {
        throw collabError('NOT_FOUND', `Thread not found: ${threadId}`);
      }
      raw.prepare('UPDATE threads SET status = ?, updated_at = ? WHERE id = ?').run(status, nowIso, threadId);
      const updated = raw.prepare('SELECT * FROM threads WHERE id = ?').get(threadId) as unknown as ThreadRow;
      return rowToThread(updated);
    });
  }

  listMessages(
    conversationId: string,
    options: { readonly threadId?: string; readonly afterSeq?: number; readonly limit?: number } = {},
  ): StoredConversationMessage[] {
    const clauses = ['conversation_id = ?'];
    const params: Array<string | number> = [conversationId];
    if (options.threadId !== undefined) {
      clauses.push('thread_id = ?');
      params.push(options.threadId);
    }
    if (options.afterSeq !== undefined) {
      clauses.push('seq > ?');
      params.push(options.afterSeq);
    }
    const limitClause = options.limit !== undefined ? 'LIMIT ?' : '';
    if (options.limit !== undefined) {
      assertPositiveInt(options.limit, 'limit');
      params.push(options.limit);
    }
    const rows = this.db.rawDb
      .prepare(`SELECT * FROM messages WHERE ${clauses.join(' AND ')} ORDER BY seq ASC ${limitClause}`)
      .all(...params) as unknown as MessageRow[];
    return rows.map((row) => {
      const message = rowToMessage(row);
      const metadata = readMetaJson<MessageCompatMetadata>(this.db.rawDb, `${META_MSG_COMPAT_PREFIX}${conversationId}:${message.seq}`);
      return metadata ? { message, metadata } : { message };
    });
  }

  listReservations(
    conversationId: string,
    options: { readonly state?: TurnReservationRecord['state']; readonly agentId?: string } = {},
  ): TurnReservationRecord[] {
    const clauses = ['conversation_id = ?'];
    const params: string[] = [conversationId];
    if (options.state) {
      clauses.push('state = ?');
      params.push(options.state);
    }
    if (options.agentId) {
      clauses.push('agent_id = ?');
      params.push(options.agentId);
    }
    const rows = this.db.rawDb
      .prepare(`SELECT * FROM turn_reservations WHERE ${clauses.join(' AND ')} ORDER BY trigger_seq ASC, created_at ASC, rowid ASC`)
      .all(...params) as unknown as ReservationRow[];
    return rows.map(rowToReservation);
  }

  getReservation(reservationId: string): TurnReservationRecord | undefined {
    const row = this.db.rawDb
      .prepare('SELECT * FROM turn_reservations WHERE id = ?')
      .get(reservationId) as unknown as ReservationRow | undefined;
    return row ? rowToReservation(row) : undefined;
  }

  getReservationByOperationId(operationId: string): TurnReservationRecord | undefined {
    const row = this.db.rawDb
      .prepare('SELECT * FROM turn_reservations WHERE operation_id = ?')
      .get(operationId) as unknown as ReservationRow | undefined;
    return row ? rowToReservation(row) : undefined;
  }

  /**
   * Atomically appends an ordered message (monotonic `seq` under `BEGIN IMMEDIATE`), resolves recipients using
   * verbatim `parseRecipients` from `shared/rooms.ts`, enforces bounded fan-out (`max_fanout_per_turn`),
   * writes durable `turn_reservations`, and enqueues `conversation_delivery` rows in `outbox`.
   */
  postMessage(input: PostMessageInput): PostMessageResult {
    if (!OperationIdSchema.safeParse(input.operationId).success) {
      throw collabError('INVALID_INPUT', `Invalid operationId: ${input.operationId}`);
    }
    if (!input.authorId.trim()) {
      throw collabError('INVALID_INPUT', 'authorId must be non-empty');
    }
    if (input.replyToSeq !== undefined) {
      assertPositiveInt(input.replyToSeq, 'replyToSeq');
    }

    const nowMs = input.nowMs ?? this.now();
    const nowIso = toIso(nowMs);

    return this.db.transaction((raw) => {
      const { conv, meta } = this.getConversationRows(raw, input.conversationId);
      if (meta.archived) {
        throw collabError('ARCHIVED', `Conversation is archived: ${input.conversationId}`);
      }
      this.assertThreadBelongs(raw, input.conversationId, input.threadId);

      // Idempotency check by (conversation_id, operation_id) BEFORE revision/stop checks so safe replays succeed.
      const priorMsgRow = raw
        .prepare('SELECT * FROM messages WHERE conversation_id = ? AND operation_id = ?')
        .get(input.conversationId, input.operationId) as unknown as MessageRow | undefined;

      const extra = readMetaJson<ConversationMetaExtra>(raw, `${META_CONV_EXTRA_PREFIX}${input.conversationId}`) ?? {};
      const participantIds = parseJsonStringArray(conv.participant_agent_ids_json);
      const { addressables, byId } = this.loadParticipantsInOrder(raw, participantIds);
      const watchers = new Set(extra.watcherAgentIds ?? []);
      const externalHandles = input.externalHandles ?? ['aura'];

      const resolveRecipientRef = (ref: string): string | undefined => {
        const lower = ref.toLowerCase();
        const found = addressables.find((p) => !p.removedAt && (p.id === ref || p.handle === lower));
        return found?.id;
      };

      let normalizedBody = input.body.trim();
      let targetAgentIds: string[] = [];
      let externalMentions: string[] = [...new Set(input.externalMentions ?? [])];
      let choice = Boolean(input.choice);

      if (input.authorKind === 'human') {
        const fallback = input.recipients
          ? input.recipients.map(resolveRecipientRef).filter((id): id is string => Boolean(id))
          : [...(extra.defaultRecipients ?? [])];
        if (input.recipients && fallback.length !== input.recipients.length) {
          throw collabError('UNKNOWN_RECIPIENT', 'A chosen recipient is not an active participant in this conversation.');
        }

        const parsed = input.literal
          ? {
              recipients: fallback.filter((id) => addressables.some((p) => p.id === id && !p.removedAt)),
              body: input.body.trim(),
              addressed: false,
              unknown: [] as string[],
              externalRecipients: [] as string[],
            }
          : parseRecipients(input.body, addressables, fallback, externalHandles);

        if (parsed.unknown.length > 0) {
          throw collabError(
            'UNKNOWN_RECIPIENT',
            `No participant here is called ${parsed.unknown.map((h) => `@${h}`).join(', ')}. Nothing was sent.`,
          );
        }

        normalizedBody = parsed.body;
        const everyone = !input.quiet && !parsed.addressed && !input.recipients && meta.floor === 'open';
        targetAgentIds = input.quiet
          ? []
          : everyone
            ? addressables.filter((p) => !p.removedAt && !p.paused && !watchers.has(p.id)).map((p) => p.id)
            : parsed.recipients;
        externalMentions = [...new Set([...(parsed.externalRecipients ?? []), ...(input.externalMentions ?? [])])];
        choice = Boolean(input.choice || everyone);
      } else if (input.authorKind === 'system') {
        const resolved = (input.recipients ?? []).map(resolveRecipientRef).filter((id): id is string => Boolean(id));
        if (input.recipients && resolved.length !== input.recipients.length) {
          throw collabError('UNKNOWN_RECIPIENT', 'A chosen recipient is not an active participant in this conversation.');
        }
        targetAgentIds = input.quiet ? [] : resolved;
      } else {
        // Agent messages NEVER parse @mentions from agent text to wake peers.
        targetAgentIds = [];
      }

      if (priorMsgRow) {
        const prior = rowToMessage(priorMsgRow);
        const priorCompat = readMetaJson<MessageCompatMetadata>(raw, `${META_MSG_COMPAT_PREFIX}${input.conversationId}:${prior.seq}`);
        const priorExternal = priorCompat?.externalMentions ?? [];
        const sameExternal = [...priorExternal].sort().join(',') === [...externalMentions].sort().join(',');
        if (
          prior.authorKind !== input.authorKind
          || prior.authorId !== input.authorId
          || prior.body !== normalizedBody
          || (prior.threadId ?? undefined) !== input.threadId
          || (prior.replyToSeq ?? undefined) !== input.replyToSeq
          || !sameExternal
        ) {
          throw collabError('CONFLICT', `Operation ${input.operationId} was already used for a different message.`);
        }
        const existingReservations = (
          raw
            .prepare('SELECT * FROM turn_reservations WHERE conversation_id = ? AND trigger_seq = ? ORDER BY created_at ASC, rowid ASC')
            .all(input.conversationId, prior.seq) as unknown as ReservationRow[]
        ).map(rowToReservation);
        const existingOutbox = existingReservations
          .map((r) => this.outbox.getByOperationId(r.operationId))
          .filter((item): item is TransactionalOutboxItem => Boolean(item));
        return {
          idempotentReplay: true,
          message: prior,
          externalMentions: priorExternal,
          reservations: existingReservations,
          outboxItems: existingOutbox,
          diagnostics: [],
        };
      }

      // Late-event / stale-revision guards for non-replay posts.
      if (input.expectedRevision !== undefined && input.expectedRevision < Number(conv.revision)) {
        throw collabError(
          'STALE_REVISION',
          `Conversation revision advanced (${conv.revision} > ${input.expectedRevision}); rejecting stale post.`,
        );
      }
      if (input.authorKind === 'agent' && input.replyToSeq !== undefined && input.replyToSeq <= Number(conv.stopped_through_seq)) {
        throw collabError(
          'STOPPED',
          `Reply target seq ${input.replyToSeq} is at or before stopped_through_seq (${conv.stopped_through_seq}).`,
        );
      }
      if (!normalizedBody) {
        throw collabError('INVALID_INPUT', 'Message body must be non-empty.');
      }
      if (input.authorKind === 'human' && !input.quiet && targetAgentIds.length === 0 && externalMentions.length === 0) {
        throw collabError('NO_RECIPIENTS', 'Choose who receives this message.');
      }

      const nextSeq = Number(conv.last_seq) + 1;
      const messageId = deterministicId('msg', `${input.conversationId}:${nextSeq}:${input.operationId}`);
      if (!ConversationMessageIdSchema.safeParse(messageId).success) {
        throw collabError('INVALID_INPUT', `Failed to derive valid messageId for ${input.conversationId}`);
      }

      // Apply bounded fan-out limit cleanly with explicit diagnostic.
      const diagnostics: CollaborationDiagnostic[] = [];
      const boundedTargets = targetAgentIds.slice(0, meta.max_fanout_per_turn);
      const droppedTargets = targetAgentIds.slice(meta.max_fanout_per_turn);
      if (droppedTargets.length > 0) {
        diagnostics.push({
          kind: 'fanout_bounded',
          limit: meta.max_fanout_per_turn,
          requestedCount: targetAgentIds.length,
          reservedCount: boundedTargets.length,
          droppedAgentIds: droppedTargets,
        });
      }

      raw
        .prepare(
          `INSERT INTO messages (
            id, conversation_id, thread_id, seq, author_kind, author_id,
            body, mentioned_agent_ids_json, reply_to_seq, operation_id, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          messageId,
          input.conversationId,
          input.threadId ?? null,
          nextSeq,
          input.authorKind,
          input.authorId,
          normalizedBody,
          JSON.stringify(boundedTargets),
          input.replyToSeq ?? null,
          input.operationId,
          nowIso,
        );

      raw
        .prepare('UPDATE conversations SET last_seq = ?, updated_at = ? WHERE id = ?')
        .run(nextSeq, nowIso, input.conversationId);

      const compatMeta: MessageCompatMetadata = {
        ...(input.outsideWatcher ? { outsideWatcher: input.outsideWatcher } : {}),
        ...(input.sender ? { sender: input.sender } : {}),
        ...(externalMentions.length > 0 ? { externalMentions } : {}),
        ...(input.kind ? { kind: input.kind } : {}),
        ...(input.taskId ? { taskId: input.taskId } : {}),
        ...(input.via ? { via: input.via } : {}),
        ...(input.shared ? { shared: true as const } : {}),
      };
      if (Object.keys(compatMeta).length > 0) {
        writeMetaJson(raw, `${META_MSG_COMPAT_PREFIX}${input.conversationId}:${nextSeq}`, compatMeta);
      }

      const reservations: TurnReservationRecord[] = [];
      const outboxItems: TransactionalOutboxItem[] = [];

      for (const agentId of boundedTargets) {
        if (!byId.has(agentId)) continue;
        const resOpId = reservationOperationId(`${input.conversationId}:${input.operationId}:${nextSeq}:${agentId}`);
        const resId = deterministicId('res', `${input.conversationId}:${nextSeq}:${agentId}:${resOpId}`);
        if (!TurnReservationIdSchema.safeParse(resId).success) {
          throw collabError('INVALID_INPUT', `Failed to derive valid reservationId for ${agentId}`);
        }

        raw
          .prepare(
            `INSERT INTO turn_reservations (
              id, conversation_id, thread_id, agent_id, operation_id,
              conversation_revision, trigger_seq, hop_depth, seen_chain_json,
              state, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, '[]', 'reserved', ?, ?)`,
          )
          .run(
            resId,
            input.conversationId,
            input.threadId ?? null,
            agentId,
            resOpId,
            Number(conv.revision),
            nextSeq,
            nowIso,
            nowIso,
          );

        const payload: ConversationDeliveryPayload = {
          reservationId: resId,
          conversationId: input.conversationId,
          ...(input.threadId ? { threadId: input.threadId } : {}),
          agentId,
          triggerSeq: nextSeq,
          conversationRevision: Number(conv.revision),
          hopDepth: 0,
          seenChain: [],
          choice,
          peer: false,
          ...(input.outsideWatcher ? { outsideWatcher: input.outsideWatcher } : {}),
          ...(input.shared ? { shared: true as const } : {}),
          ...(input.sender ? { sender: input.sender } : {}),
          ...(input.taskId ? { taskId: input.taskId } : {}),
        };

        const enqueued = this.outbox.enqueueInTx(raw, {
          operationId: resOpId,
          orderingScope: orderingScopeFor(input.conversationId, meta.ordering, agentId),
          fencingEpoch: Number(conv.revision),
          kind: 'conversation_delivery',
          requiresConservativeReconciliation: true,
          payloadJson: JSON.stringify(payload),
          nowMs,
        });

        const resRow = raw.prepare('SELECT * FROM turn_reservations WHERE id = ?').get(resId) as unknown as ReservationRow;
        reservations.push(rowToReservation(resRow));
        outboxItems.push(enqueued.item);
      }

      input.onBeforeCommit?.();

      const msgRow = raw.prepare('SELECT * FROM messages WHERE id = ?').get(messageId) as unknown as MessageRow;
      return {
        idempotentReplay: false,
        message: rowToMessage(msgRow),
        externalMentions,
        reservations,
        outboxItems,
        diagnostics,
      };
    });
  }

  /**
   * Claims the next eligible `conversation_delivery` outbox item and transitions its `turn_reservation`
   * from `'reserved'` to `'dispatched'` inside one atomic transaction, automatically rejecting and cancelling
   * any stale or stopped reservation.
   */
  claimNextTurn(options: ClaimTurnOptions): ClaimedTurn | undefined {
    const nowMs = options.nowMs ?? this.now();
    const nowIso = toIso(nowMs);
    let orderingScope: string | undefined;
    if (options.conversationId) {
      const view = this.getConversation(options.conversationId);
      if (!view) return undefined;
      if (view.meta.ordering === 'sequential') {
        orderingScope = `conv:${options.conversationId}`;
      } else if (options.agentId) {
        orderingScope = `conv:${options.conversationId}:agent:${options.agentId}`;
      }
    }

    for (let guard = 0; guard < 100; guard += 1) {
      const claimed = this.outbox.claimNext({
        leaseOwner: options.leaseOwner,
        leaseMs: options.leaseMs,
        ...(orderingScope ? { orderingScope } : {}),
        nowMs,
      });
      if (!claimed) return undefined;
      if (claimed.kind !== 'conversation_delivery') {
        return undefined;
      }

      const payload = parseDeliveryPayload(claimed.payloadJson);
      if (!payload) {
        this.outbox.markFailed(claimed.operationId, 'Corrupt conversation_delivery payload', {
          expectedFencingEpoch: claimed.fencingEpoch,
          leaseOwner: options.leaseOwner,
          nowMs,
        });
        continue;
      }

      const outcome = this.db.transaction((raw): ClaimedTurn | 'skip' => {
        const resRow = raw
          .prepare('SELECT * FROM turn_reservations WHERE id = ?')
          .get(payload.reservationId) as unknown as ReservationRow | undefined;
        const convRow = raw
          .prepare('SELECT * FROM conversations WHERE id = ?')
          .get(payload.conversationId) as unknown as ConversationRow | undefined;
        const metaRow = raw
          .prepare('SELECT * FROM room_shadow_meta WHERE conversation_id = ?')
          .get(payload.conversationId) as unknown as RoomShadowMetaRow | undefined;

        const staleOrStopped =
          !resRow
          || !convRow
          || Boolean(metaRow?.archived)
          || resRow.state !== 'reserved'
          || Number(resRow.trigger_seq) <= Number(convRow.stopped_through_seq)
          || Number(resRow.conversation_revision) < Number(convRow.revision);

        if (staleOrStopped) {
          if (resRow && (resRow.state === 'reserved' || resRow.state === 'dispatched')) {
            raw
              .prepare("UPDATE turn_reservations SET state = 'cancelled', updated_at = ? WHERE id = ?")
              .run(nowIso, resRow.id);
          }
          raw
            .prepare(
              `UPDATE outbox
               SET state = 'cancelled', lease_owner = NULL, lease_until = NULL,
                   error = 'Reservation stopped or superseded prior to dispatch', updated_at = ?
               WHERE operation_id = ?`,
            )
            .run(nowIso, claimed.operationId);
          return 'skip';
        }

        raw
          .prepare("UPDATE turn_reservations SET state = 'dispatched', updated_at = ? WHERE id = ? AND state = 'reserved'")
          .run(nowIso, resRow.id);

        const updatedRes = raw.prepare('SELECT * FROM turn_reservations WHERE id = ?').get(resRow.id) as unknown as ReservationRow;
        return {
          reservation: rowToReservation(updatedRes),
          outboxItem: claimed,
          payload,
        };
      });

      if (outcome !== 'skip') {
        return outcome;
      }
    }
    return undefined;
  }

  /**
   * Atomically settles a turn reservation.
   * - Rejects late replies (`trigger_seq <= stopped_through_seq`, `conversation_revision < current revision`,
   *   or reservation `state` in `cancelled`/`superseded`) with ZERO side effects.
   * - Honours Open Floor `(no reply)` (`NO_REPLY_RE` from `shared/rooms.ts`) by settling cleanly without posting
   *   a message or waking any peers.
   * - Fans out peer reservations on Open Floor within `max_agent_hops`, `seen_chain_json` cycle detection,
   *   and `max_fanout_per_turn`, all in the SAME `BEGIN IMMEDIATE` transaction.
   */
  settleTurn(input: SettleTurnInput): SettleTurnResult {
    const nowMs = input.nowMs ?? this.now();
    return this.db.transaction((raw) => this.settleTurnInTx(raw, input, nowMs, false));
  }

  private settleTurnInTx(raw: DatabaseSync, input: SettleTurnInput, nowMs: number, skipOutboxUpdate: boolean): SettleTurnResult {
    if (!input.reservationId && !input.operationId) {
      throw collabError('INVALID_INPUT', 'settleTurn requires reservationId or operationId');
    }
    const nowIso = toIso(nowMs);
    const resRow = input.reservationId
      ? (raw.prepare('SELECT * FROM turn_reservations WHERE id = ?').get(input.reservationId) as unknown as ReservationRow | undefined)
      : (raw.prepare('SELECT * FROM turn_reservations WHERE operation_id = ?').get(input.operationId!) as unknown as ReservationRow | undefined);

    if (!resRow) {
      throw collabError('NOT_FOUND', `Turn reservation not found: ${input.reservationId ?? input.operationId}`);
    }

    const { conv, meta } = this.getConversationRows(raw, resRow.conversation_id);
    const outboxRow = raw
      .prepare('SELECT * FROM outbox WHERE operation_id = ?')
      .get(resRow.operation_id) as { state: TransactionalOutboxItem['state']; lease_owner: string | null; payload_json: string } | undefined;
    const payload = outboxRow ? parseDeliveryPayload(outboxRow.payload_json) : undefined;
    const replyOpId = input.replyOperationId ?? `reply:${resRow.operation_id}`;

    // Idempotent replay when already settled cleanly with the same replyOperationId / pass state.
    if (resRow.state === 'settled') {
      const existingReply = raw
        .prepare('SELECT * FROM messages WHERE conversation_id = ? AND operation_id = ?')
        .get(resRow.conversation_id, replyOpId) as unknown as MessageRow | undefined;
      const wasPassed = readMetaJson<{ passed?: boolean }>(raw, `${META_RES_PASSED_PREFIX}${resRow.id}`)?.passed === true;
      const outboxItem = this.outbox.getByOperationId(resRow.operation_id)!;
      if (existingReply) {
        if (input.replyText !== undefined && existingReply.body !== input.replyText) {
          throw collabError('CONFLICT', `Reservation ${resRow.id} already settled with different reply text.`);
        }
        const followUps = (
          raw
            .prepare('SELECT * FROM turn_reservations WHERE conversation_id = ? AND trigger_seq = ? ORDER BY created_at ASC, rowid ASC')
            .all(resRow.conversation_id, existingReply.seq) as unknown as ReservationRow[]
        ).map(rowToReservation);
        const followUpOutbox = followUps
          .map((r) => this.outbox.getByOperationId(r.operationId))
          .filter((item): item is TransactionalOutboxItem => Boolean(item));
        return {
          idempotentReplay: true,
          reservation: rowToReservation(resRow),
          outboxItem,
          passed: false,
          replyMessage: rowToMessage(existingReply),
          followUpReservations: followUps,
          followUpOutboxItems: followUpOutbox,
          diagnostics: [],
        };
      }
      if (wasPassed) {
        const trimmed = (input.replyText ?? '').trim();
        if (input.outcome === 'finished' && trimmed.length > 0 && !NO_REPLY_RE.test(trimmed)) {
          throw collabError('CONFLICT', `Reservation ${resRow.id} already settled as (no reply) pass.`);
        }
        return {
          idempotentReplay: true,
          reservation: rowToReservation(resRow),
          outboxItem,
          passed: true,
          followUpReservations: [],
          followUpOutboxItems: [],
          diagnostics: [],
        };
      }
      if (input.outcome !== 'finished') {
        return {
          idempotentReplay: true,
          reservation: rowToReservation(resRow),
          outboxItem,
          passed: false,
          followUpReservations: [],
          followUpOutboxItems: [],
          diagnostics: [],
        };
      }
      throw collabError('RESERVATION_NOT_ACTIVE', `Reservation ${resRow.id} is already settled.`);
    }

    // Strict late-reply & stop-boundary protection: NEVER resurrect a cancelled/superseded/stopped/stale reservation.
    if (meta.archived) {
      throw collabError('ARCHIVED', `Conversation is archived: ${resRow.conversation_id}`);
    }
    if (resRow.state === 'cancelled' || resRow.state === 'superseded') {
      throw collabError('RESERVATION_NOT_ACTIVE', `Cannot settle ${resRow.state} reservation ${resRow.id}.`);
    }
    if (Number(resRow.trigger_seq) <= Number(conv.stopped_through_seq)) {
      throw collabError(
        'STOPPED',
        `Reservation ${resRow.id} trigger_seq ${resRow.trigger_seq} is at or before stopped_through_seq (${conv.stopped_through_seq}).`,
      );
    }
    if (Number(resRow.conversation_revision) < Number(conv.revision)) {
      throw collabError(
        'STALE_REVISION',
        `Reservation ${resRow.id} revision ${resRow.conversation_revision} is stale (current ${conv.revision}).`,
      );
    }
    if (input.expectedRevision !== undefined && input.expectedRevision < Number(conv.revision)) {
      throw collabError(
        'STALE_REVISION',
        `Expected revision ${input.expectedRevision} is stale (current ${conv.revision}).`,
      );
    }
    if (outboxRow && outboxRow.lease_owner !== null && input.leaseOwner !== undefined && outboxRow.lease_owner !== input.leaseOwner) {
      throw collabError(
        'LEASE_MISMATCH',
        `Lease owner mismatch for ${resRow.operation_id}: expected ${outboxRow.lease_owner}, got ${input.leaseOwner}.`,
      );
    }

    const complete = input.complete !== false;
    const trimmedReply = (input.replyText ?? '').trim();
    const canPass = Boolean(payload?.choice || payload?.peer);
    const isNoReplyPass = input.outcome === 'finished' && complete && canPass && NO_REPLY_RE.test(trimmedReply);

    let replyMessage: ConversationMessageRecord | undefined;
    const followUpReservations: TurnReservationRecord[] = [];
    const followUpOutboxItems: TransactionalOutboxItem[] = [];
    const diagnostics: CollaborationDiagnostic[] = [];

    if (isNoReplyPass) {
      writeMetaJson(raw, `${META_RES_PASSED_PREFIX}${resRow.id}`, { passed: true, at: nowIso });
    } else if (trimmedReply.length > 0 && (input.outcome === 'finished' || input.outcome === 'interrupted' || input.outcome === 'unknown')) {
      const nextSeq = Number(conv.last_seq) + 1;
      const msgId = deterministicId('msg', `${resRow.conversation_id}:${nextSeq}:${replyOpId}`);
      raw
        .prepare(
          `INSERT INTO messages (
            id, conversation_id, thread_id, seq, author_kind, author_id,
            body, mentioned_agent_ids_json, reply_to_seq, operation_id, created_at
          ) VALUES (?, ?, ?, ?, 'agent', ?, ?, '[]', ?, ?, ?)`,
        )
        .run(
          msgId,
          resRow.conversation_id,
          resRow.thread_id,
          nextSeq,
          resRow.agent_id,
          input.replyText!,
          Number(resRow.trigger_seq),
          replyOpId,
          nowIso,
        );

      raw
        .prepare('UPDATE conversations SET last_seq = ?, updated_at = ? WHERE id = ?')
        .run(nextSeq, nowIso, resRow.conversation_id);

      const compatMeta: MessageCompatMetadata = {
        outcome: input.outcome,
        ...(payload?.outsideWatcher ? { outsideWatcher: payload.outsideWatcher } : {}),
        ...(payload?.taskId ? { taskId: payload.taskId } : {}),
        ...(payload?.shared ? { shared: true as const } : {}),
      };
      writeMetaJson(raw, `${META_MSG_COMPAT_PREFIX}${resRow.conversation_id}:${nextSeq}`, compatMeta);

      const insertedMsg = raw.prepare('SELECT * FROM messages WHERE id = ?').get(msgId) as unknown as MessageRow;
      replyMessage = rowToMessage(insertedMsg);

      // Open Floor peer fan-out (only on finished non-watcher, non-outsideWatcher, non-shared replies).
      const extra = readMetaJson<ConversationMetaExtra>(raw, `${META_CONV_EXTRA_PREFIX}${resRow.conversation_id}`) ?? {};
      const watchers = new Set(extra.watcherAgentIds ?? []);
      const allowFanOut =
        input.outcome === 'finished'
        && meta.floor === 'open'
        && !payload?.outsideWatcher
        && !payload?.shared
        && !watchers.has(resRow.agent_id);

      if (allowFanOut) {
        const participantIds = parseJsonStringArray(conv.participant_agent_ids_json);
        const { addressables } = this.loadParticipantsInOrder(raw, participantIds);
        const candidates = addressables
          .filter((p) => !p.removedAt && !p.paused && p.id !== resRow.agent_id && !watchers.has(p.id))
          .map((p) => p.id);

        if (candidates.length > 0) {
          const nextHopDepth = Number(resRow.hop_depth) + 1;
          const nextSeenChain = [...parseJsonStringArray(resRow.seen_chain_json), resRow.agent_id];

          if (nextHopDepth > meta.max_agent_hops) {
            diagnostics.push({
              kind: 'hop_limit_exceeded',
              hopDepth: nextHopDepth,
              maxAgentHops: meta.max_agent_hops,
              blockedAgentIds: candidates,
            });
          } else {
            const nonCyclic: string[] = [];
            for (const peerId of candidates) {
              if (nextSeenChain.includes(peerId)) {
                diagnostics.push({
                  kind: 'cycle_detected',
                  agentId: peerId,
                  hopDepth: nextHopDepth,
                  seenChain: nextSeenChain,
                });
              } else {
                nonCyclic.push(peerId);
              }
            }

            // Optional per-request openTurns cap matching legacy Room.openTurns semantics.
            let windowEligible = nonCyclic;
            if (extra.openTurns !== undefined && nonCyclic.length > 0) {
              const lastReqRow = raw
                .prepare("SELECT COALESCE(MAX(seq), 0) AS max_seq FROM messages WHERE conversation_id = ? AND author_kind IN ('human', 'system')")
                .get(resRow.conversation_id) as { max_seq: number };
              const peerCountRow = raw
                .prepare(
                  `SELECT COUNT(*) AS cnt FROM turn_reservations
                   WHERE conversation_id = ? AND hop_depth > 0 AND trigger_seq > ? AND state != 'superseded'`,
                )
                .get(resRow.conversation_id, Number(lastReqRow.max_seq)) as { cnt: number };
              const remaining = Math.max(0, extra.openTurns - Number(peerCountRow.cnt));
              if (remaining === 0) {
                diagnostics.push({
                  kind: 'open_turns_limit_reached',
                  limit: extra.openTurns,
                  turnsSinceRequest: Number(peerCountRow.cnt),
                  blockedAgentIds: nonCyclic,
                });
                windowEligible = [];
              } else if (nonCyclic.length > remaining) {
                diagnostics.push({
                  kind: 'open_turns_limit_reached',
                  limit: extra.openTurns,
                  turnsSinceRequest: Number(peerCountRow.cnt) + remaining,
                  blockedAgentIds: nonCyclic.slice(remaining),
                });
                windowEligible = nonCyclic.slice(0, remaining);
              }
            }

            const selectedPeers = windowEligible.slice(0, meta.max_fanout_per_turn);
            const droppedPeers = windowEligible.slice(meta.max_fanout_per_turn);
            if (droppedPeers.length > 0) {
              diagnostics.push({
                kind: 'fanout_bounded',
                limit: meta.max_fanout_per_turn,
                requestedCount: windowEligible.length,
                reservedCount: selectedPeers.length,
                droppedAgentIds: droppedPeers,
              });
            }

            for (const peerId of selectedPeers) {
              // Supersede any existing un-dispatched peer reservation for the same agent in this conversation/thread.
              const priorPending = raw
                .prepare(
                  `SELECT id, operation_id FROM turn_reservations
                   WHERE conversation_id = ? AND COALESCE(thread_id, '') = COALESCE(?, '')
                     AND agent_id = ? AND hop_depth > 0 AND state = 'reserved'`,
                )
                .all(resRow.conversation_id, resRow.thread_id, peerId) as Array<{ id: string; operation_id: string }>;

              for (const old of priorPending) {
                raw
                  .prepare("UPDATE turn_reservations SET state = 'superseded', updated_at = ? WHERE id = ?")
                  .run(nowIso, old.id);
                raw
                  .prepare(
                    `UPDATE outbox
                     SET state = 'cancelled', lease_owner = NULL, lease_until = NULL,
                         error = 'Superseded by newer open-floor reply', updated_at = ?
                     WHERE operation_id = ? AND state = 'reserved'`,
                  )
                  .run(nowIso, old.operation_id);
                diagnostics.push({
                  kind: 'reservation_superseded',
                  agentId: peerId,
                  supersededReservationId: old.id,
                  supersededOperationId: old.operation_id,
                });
              }

              const peerOpId = reservationOperationId(`${resRow.conversation_id}:${replyOpId}:${nextSeq}:${peerId}`);
              const peerResId = deterministicId('res', `${resRow.conversation_id}:${nextSeq}:${peerId}:${peerOpId}`);

              raw
                .prepare(
                  `INSERT INTO turn_reservations (
                    id, conversation_id, thread_id, agent_id, operation_id,
                    conversation_revision, trigger_seq, hop_depth, seen_chain_json,
                    state, created_at, updated_at
                  ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'reserved', ?, ?)`,
                )
                .run(
                  peerResId,
                  resRow.conversation_id,
                  resRow.thread_id,
                  peerId,
                  peerOpId,
                  Number(conv.revision),
                  nextSeq,
                  nextHopDepth,
                  JSON.stringify(nextSeenChain),
                  nowIso,
                  nowIso,
                );

              const peerPayload: ConversationDeliveryPayload = {
                reservationId: peerResId,
                conversationId: resRow.conversation_id,
                ...(resRow.thread_id ? { threadId: resRow.thread_id } : {}),
                agentId: peerId,
                triggerSeq: nextSeq,
                conversationRevision: Number(conv.revision),
                hopDepth: nextHopDepth,
                seenChain: nextSeenChain,
                choice: true,
                peer: true,
              };

              const enqueued = this.outbox.enqueueInTx(raw, {
                operationId: peerOpId,
                orderingScope: orderingScopeFor(resRow.conversation_id, meta.ordering, peerId),
                fencingEpoch: Number(conv.revision),
                kind: 'conversation_delivery',
                requiresConservativeReconciliation: true,
                payloadJson: JSON.stringify(peerPayload),
                nowMs,
              });

              const peerRow = raw.prepare('SELECT * FROM turn_reservations WHERE id = ?').get(peerResId) as unknown as ReservationRow;
              followUpReservations.push(rowToReservation(peerRow));
              followUpOutboxItems.push(enqueued.item);
            }
          }
        }
      }
    }

    const nextResState: TurnReservationRecord['state'] = input.outcome === 'cancelled' ? 'cancelled' : 'settled';
    raw
      .prepare('UPDATE turn_reservations SET state = ?, updated_at = ? WHERE id = ?')
      .run(nextResState, nowIso, resRow.id);

    if (!skipOutboxUpdate && outboxRow && !['completed', 'failed', 'cancelled'].includes(outboxRow.state)) {
      const nextOutboxState: TransactionalOutboxItem['state'] =
        input.outcome === 'finished'
          ? 'completed'
          : input.outcome === 'cancelled'
            ? 'cancelled'
            : input.outcome === 'unknown'
              ? 'uncertain'
              : 'failed';
      const safeErr =
        nextOutboxState === 'completed'
          ? null
          : redactSecrets(input.error ?? `Turn ended with outcome ${input.outcome}`).slice(0, 2000);
      raw
        .prepare(
          `UPDATE outbox
           SET state = ?, lease_owner = NULL, lease_until = NULL, error = ?, updated_at = ?
           WHERE operation_id = ?`,
        )
        .run(nextOutboxState, safeErr, nowIso, resRow.operation_id);
    }

    input.onBeforeCommit?.();

    const finalRes = raw.prepare('SELECT * FROM turn_reservations WHERE id = ?').get(resRow.id) as unknown as ReservationRow;
    const finalOutbox = this.outbox.getByOperationId(resRow.operation_id)!;

    return {
      idempotentReplay: false,
      reservation: rowToReservation(finalRes),
      outboxItem: finalOutbox,
      passed: isNoReplyPass,
      ...(replyMessage ? { replyMessage } : {}),
      followUpReservations,
      followUpOutboxItems,
      diagnostics,
    };
  }

  /**
   * Atomically stops a conversation: sets `stopped_through_seq = last_seq`, increments `revision`,
   * cancels all `reserved` and `dispatched` `turn_reservations`, and cancels all pending `outbox` items
   * for that conversation inside one `BEGIN IMMEDIATE` transaction.
   */
  stopConversation(conversationId: string, options: { readonly reason?: string; readonly nowMs?: number } = {}): StopConversationResult {
    const nowIso = toIso(options.nowMs ?? this.now());
    const reason = options.reason ?? 'Conversation stopped by user';
    return this.db.transaction((raw) => this.stopConversationInTx(raw, conversationId, reason, nowIso));
  }

  private stopConversationInTx(raw: DatabaseSync, conversationId: string, reason: string, nowIso: string): StopConversationResult {
    const { conv } = this.getConversationRows(raw, conversationId);
    const nextStoppedThrough = Number(conv.last_seq);
    const nextRevision = Number(conv.revision) + 1;
    const safeReason = redactSecrets(reason).slice(0, 2000);

    raw
      .prepare('UPDATE conversations SET stopped_through_seq = ?, revision = ?, updated_at = ? WHERE id = ?')
      .run(nextStoppedThrough, nextRevision, nowIso, conversationId);

    const activeReservations = raw
      .prepare(
        `SELECT id, operation_id FROM turn_reservations
         WHERE conversation_id = ? AND state IN ('reserved', 'dispatched')
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(conversationId) as Array<{ id: string; operation_id: string }>;

    if (activeReservations.length > 0) {
      raw
        .prepare(
          `UPDATE turn_reservations
           SET state = 'cancelled', updated_at = ?
           WHERE conversation_id = ? AND state IN ('reserved', 'dispatched')`,
        )
        .run(nowIso, conversationId);
    }

    const scopeExact = `conv:${conversationId}`;
    const scopePrefix = `conv:${conversationId}:%`;
    const pendingOutbox = raw
      .prepare(
        `SELECT operation_id, state FROM outbox
         WHERE state IN ('reserved', 'submitting', 'submitted', 'acknowledged', 'uncertain')
           AND (
             ordering_scope = ?
             OR ordering_scope LIKE ?
             OR operation_id IN (SELECT operation_id FROM turn_reservations WHERE conversation_id = ?)
           )
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(scopeExact, scopePrefix, conversationId) as Array<{ operation_id: string; state: TransactionalOutboxItem['state'] }>;

    if (pendingOutbox.length > 0) {
      const cancelStmt = raw.prepare(
        `UPDATE outbox
         SET state = 'cancelled',
             lease_owner = NULL,
             lease_until = NULL,
             acknowledged_at = CASE WHEN state IN ('submitted', 'acknowledged') THEN COALESCE(acknowledged_at, ?) ELSE acknowledged_at END,
             error = ?,
             updated_at = ?
         WHERE operation_id = ? AND state IN ('reserved', 'submitting', 'submitted', 'acknowledged', 'uncertain')`,
      );
      for (const row of pendingOutbox) {
        cancelStmt.run(nowIso, safeReason, nowIso, row.operation_id);
      }
    }

    return {
      conversationId,
      stoppedThroughSeq: nextStoppedThrough,
      revision: nextRevision,
      cancelledReservationIds: activeReservations.map((r) => r.id),
      cancelledOutboxOperationIds: pendingOutbox.map((r) => r.operation_id),
    };
  }

  /**
   * Atomically cancels a single `reserved` or `dispatched` turn reservation and its matching `outbox` row.
   * Throws coded `NOT_FOUND` when missing and `CONFLICT` when already settled, cancelled, or superseded.
   */
  cancelReservation(reservationId: string, options: CancelReservationOptions = {}): CancelReservationResult {
    const nowIso = toIso(options.nowMs ?? this.now());
    const safeReason = redactSecrets(options.reason ?? 'Cancelled by user').slice(0, 2000);
    return this.db.transaction((raw) => {
      const resRow = raw
        .prepare('SELECT * FROM turn_reservations WHERE id = ?')
        .get(reservationId) as unknown as ReservationRow | undefined;
      if (!resRow) {
        throw collabError('NOT_FOUND', `Turn reservation not found: ${reservationId}`);
      }
      if (resRow.state !== 'reserved' && resRow.state !== 'dispatched') {
        throw collabError('CONFLICT', `Cannot cancel ${resRow.state} reservation ${reservationId}.`);
      }
      const previousState: 'reserved' | 'dispatched' = resRow.state;

      raw
        .prepare("UPDATE turn_reservations SET state = 'cancelled', updated_at = ? WHERE id = ? AND state IN ('reserved', 'dispatched')")
        .run(nowIso, reservationId);

      raw
        .prepare(
          `UPDATE outbox
           SET state = 'cancelled',
               lease_owner = NULL,
               lease_until = NULL,
               acknowledged_at = CASE WHEN state IN ('submitted', 'acknowledged') THEN COALESCE(acknowledged_at, ?) ELSE acknowledged_at END,
               error = ?,
               updated_at = ?
           WHERE operation_id = ? AND state IN ('reserved', 'submitting', 'submitted', 'acknowledged', 'uncertain')`,
        )
        .run(nowIso, safeReason, nowIso, resRow.operation_id);

      const finalRes = raw.prepare('SELECT * FROM turn_reservations WHERE id = ?').get(reservationId) as unknown as ReservationRow;
      const finalOutbox = this.outbox.getByOperationId(resRow.operation_id);
      return {
        reservation: rowToReservation(finalRes),
        ...(finalOutbox ? { outboxItem: finalOutbox } : {}),
        previousState,
      };
    });
  }

  /**
   * WatcherService compatibility: atomically cancels queued reservations and pending outbox items
   * tagged with a revoked `outsideWatcher.activation`.
   */
  cancelOutsideWatcher(activation: string, nowMs: number = this.now()): { readonly cancelledReservationIds: readonly string[] } {
    const nowIso = toIso(nowMs);
    return this.db.transaction((raw) => {
      const rows = raw
        .prepare(
          `SELECT r.id, r.operation_id, o.payload_json
           FROM turn_reservations AS r
           JOIN outbox AS o ON o.operation_id = r.operation_id
           WHERE r.state = 'reserved' AND o.kind = 'conversation_delivery'`,
        )
        .all() as Array<{ id: string; operation_id: string; payload_json: string }>;

      const cancelled: string[] = [];
      for (const row of rows) {
        const payload = parseDeliveryPayload(row.payload_json);
        if (payload?.outsideWatcher?.activation !== activation) continue;
        raw.prepare("UPDATE turn_reservations SET state = 'cancelled', updated_at = ? WHERE id = ?").run(nowIso, row.id);
        raw
          .prepare(
            `UPDATE outbox
             SET state = 'cancelled', lease_owner = NULL, lease_until = NULL,
                 error = 'The outside Watcher source was stopped before this notice could wake its teammate.', updated_at = ?
             WHERE operation_id = ? AND state = 'reserved'`,
          )
          .run(nowIso, row.operation_id);
        cancelled.push(row.id);
      }
      return { cancelledReservationIds: cancelled };
    });
  }

  /**
   * Shared projects (`server/collab/`) compatibility: idempotently accepts a shared run into a dedicated
   * `shared_room` (`floor: 'addressed'`, `shared: true`) without queueing duplicate turns on repeated key.
   */
  acceptSharedRun(input: AcceptSharedRunInput): AcceptSharedRunResult {
    const key = input.key.trim();
    if (!key) throw collabError('INVALID_INPUT', 'Shared run key must be non-empty');
    if (!input.text.trim()) throw collabError('INVALID_INPUT', 'Shared run text must be non-empty');
    const nowMs = input.nowMs ?? this.now();

    return this.db.transaction((raw) => {
      const existing = readMetaJson<{ conversationId: string; reservationId: string; operationId: string; messageSeq: number }>(
        raw,
        `${META_SHARED_KEY_PREFIX}${key}`,
      );
      if (existing) {
        return { idempotentReplay: true, ...existing };
      }

      const convId = deterministicId('conv', `shared:${key}`);
      const created = this.createConversation({
        id: convId,
        projectId: input.projectId,
        kind: 'shared_room',
        title: input.title.slice(0, 200),
        participantAgentIds: [input.agentId],
        floor: 'addressed',
        ordering: 'sequential',
        defaultRecipients: [input.agentId],
        cwd: input.cwd,
        sharedKey: key,
        nowMs,
      });

      const posted = this.postMessage({
        conversationId: created.conversation.id,
        operationId: `shared:${sha256Hex(key).slice(0, 24)}`,
        authorKind: 'system',
        authorId: 'system',
        kind: 'assignment',
        body: input.text,
        recipients: [input.agentId],
        shared: true,
        nowMs,
      });

      const reservation = posted.reservations[0]!;
      const record = {
        conversationId: created.conversation.id,
        reservationId: reservation.id,
        operationId: reservation.operationId,
        messageSeq: posted.message.seq,
      };
      writeMetaJson(raw, `${META_SHARED_KEY_PREFIX}${key}`, record);
      return { idempotentReplay: false, ...record };
    });
  }

  getSharedRunStatus(key: string): SharedRunStatus | undefined {
    const entry = readMetaJson<{ conversationId: string; reservationId: string; operationId: string }>(
      this.db.rawDb,
      `${META_SHARED_KEY_PREFIX}${key}`,
    );
    if (!entry) return undefined;
    const res = this.getReservation(entry.reservationId);
    const item = this.outbox.getByOperationId(entry.operationId);
    if (!res || !item) return undefined;
    return {
      conversationId: entry.conversationId,
      reservationId: res.id,
      operationId: res.operationId,
      agentId: res.agentId,
      reservationState: res.state,
      outboxState: item.state,
      ...(item.error ? { error: item.error } : {}),
    };
  }

  /**
   * Crash-recovery reconciliation bridging `TransactionalOutbox.reconcileOnStartup` and `turn_reservations`:
   * - Never retries a delivery whose conversation was stopped (`trigger_seq <= stopped_through_seq`) or revision advanced.
   * - Reverts `not_received` in-flight turns back to `'reserved'` so the SAME `operation_id` retries cleanly once.
   * - Commits already-completed host replies atomically (idempotent, zero duplicate messages or turns) while
   *   refusing late replies for stopped conversations.
   * - Marks host-failed / host-cancelled / host-stopped reservations cleanly without resurrecting them.
   */
  async reconcileDeliveriesOnStartup(
    queryHostOperation: HostOperationQueryFn,
    options: Omit<ReconcileOptions, 'isScopeStopped' | 'onCommitCompletedResult'> & {
      readonly isScopeStopped?: ReconcileOptions['isScopeStopped'];
    } = {},
  ): Promise<ReconciliationReport> {
    const nowMs = options.nowMs ?? this.now();
    const nowIso = toIso(nowMs);

    const isStoppedForItem = (orderingScope: string, item: TransactionalOutboxItem): boolean => {
      if (options.isScopeStopped?.(orderingScope, item)) return true;
      if (item.kind !== 'conversation_delivery') return false;
      const payload = parseDeliveryPayload(item.payloadJson);
      if (!payload) return true;
      const conv = this.db.rawDb
        .prepare('SELECT revision, stopped_through_seq FROM conversations WHERE id = ?')
        .get(payload.conversationId) as { revision: number; stopped_through_seq: number } | undefined;
      const meta = this.db.rawDb
        .prepare('SELECT archived FROM room_shadow_meta WHERE conversation_id = ?')
        .get(payload.conversationId) as { archived: number } | undefined;
      const res = this.db.rawDb
        .prepare('SELECT state, trigger_seq, conversation_revision FROM turn_reservations WHERE id = ?')
        .get(payload.reservationId) as { state: string; trigger_seq: number; conversation_revision: number } | undefined;
      if (!conv || !res || Boolean(meta?.archived)) return true;
      return (
        res.state === 'cancelled'
        || res.state === 'superseded'
        || Number(res.trigger_seq) <= Number(conv.stopped_through_seq)
        || Number(res.conversation_revision) < Number(conv.revision)
      );
    };

    const report = await this.outbox.reconcileOnStartup(queryHostOperation, {
      ...options,
      nowMs,
      isScopeStopped: isStoppedForItem,
      onCommitCompletedResult: (raw, item, resultPayload) => {
        if (item.kind !== 'conversation_delivery') return;
        const payload = parseDeliveryPayload(item.payloadJson);
        if (!payload) return;
        const resultObj = (resultPayload && typeof resultPayload === 'object' ? resultPayload : {}) as {
          replyText?: string;
          complete?: boolean;
          outcome?: SettleTurnInput['outcome'];
        };
        const resRow = raw
          .prepare('SELECT * FROM turn_reservations WHERE id = ?')
          .get(payload.reservationId) as unknown as ReservationRow | undefined;
        const convRow = raw
          .prepare('SELECT revision, stopped_through_seq FROM conversations WHERE id = ?')
          .get(payload.conversationId) as { revision: number; stopped_through_seq: number } | undefined;
        const metaRow = raw
          .prepare('SELECT archived FROM room_shadow_meta WHERE conversation_id = ?')
          .get(payload.conversationId) as { archived: number } | undefined;

        const lateOrStopped =
          !resRow
          || !convRow
          || Boolean(metaRow?.archived)
          || resRow.state === 'cancelled'
          || resRow.state === 'superseded'
          || Number(resRow.trigger_seq) <= Number(convRow.stopped_through_seq)
          || Number(resRow.conversation_revision) < Number(convRow.revision);

        if (lateOrStopped) {
          // Stopped before completion arrived: never post a late reply or resurrect the reservation.
          if (resRow && (resRow.state === 'reserved' || resRow.state === 'dispatched')) {
            raw.prepare("UPDATE turn_reservations SET state = 'cancelled', updated_at = ? WHERE id = ?").run(nowIso, resRow.id);
          }
          return;
        }

        this.settleTurnInTx(
          raw,
          {
            reservationId: payload.reservationId,
            outcome: resultObj.outcome ?? 'finished',
            replyText: resultObj.replyText,
            complete: resultObj.complete,
            nowMs,
          },
          nowMs,
          true,
        );
      },
    });

    // Synchronize turn_reservations state with any outbox transitions reconciled above.
    this.db.transaction((raw) => {
      for (const action of report.reconciled) {
        const res = raw
          .prepare('SELECT id, conversation_id, state, trigger_seq, conversation_revision FROM turn_reservations WHERE operation_id = ?')
          .get(action.operationId) as
          | { id: string; conversation_id: string; state: TurnReservationRecord['state']; trigger_seq: number; conversation_revision: number }
          | undefined;
        if (!res) continue;

        if (action.nextState === 'reserved') {
          const conv = raw
            .prepare('SELECT revision, stopped_through_seq FROM conversations WHERE id = ?')
            .get(res.conversation_id) as { revision: number; stopped_through_seq: number } | undefined;
          const stopped =
            !conv
            || res.state === 'cancelled'
            || res.state === 'superseded'
            || Number(res.trigger_seq) <= Number(conv.stopped_through_seq)
            || Number(res.conversation_revision) < Number(conv.revision);
          if (stopped) {
            raw
              .prepare("UPDATE turn_reservations SET state = 'cancelled', updated_at = ? WHERE id = ? AND state IN ('reserved', 'dispatched')")
              .run(nowIso, res.id);
            raw
              .prepare(
                `UPDATE outbox
                 SET state = 'cancelled', lease_owner = NULL, lease_until = NULL,
                     error = 'Conversation stopped prior to retry', updated_at = ?
                 WHERE operation_id = ? AND state = 'reserved'`,
              )
              .run(nowIso, action.operationId);
          } else if (res.state === 'dispatched') {
            raw.prepare("UPDATE turn_reservations SET state = 'reserved', updated_at = ? WHERE id = ?").run(nowIso, res.id);
          }
        } else if (action.nextState === 'cancelled' || action.nextState === 'failed') {
          if (res.state === 'reserved' || res.state === 'dispatched') {
            raw.prepare("UPDATE turn_reservations SET state = 'cancelled', updated_at = ? WHERE id = ?").run(nowIso, res.id);
          }
        }
      }
    });

    return report;
  }
}

function resolveLegacyParticipantAgentId(room: Pick<Room, 'teamId'>, participant: Pick<RoomParticipant, 'id' | 'sessionId'>): string {
  const sessionId = typeof participant.sessionId === 'string' ? participant.sessionId.trim() : '';
  if (sessionId) return canonicalManagedAgentId(sessionId);
  const seed = room.teamId
    ? `team:${room.teamId}:participant:${participant.id}`
    : `participant:${participant.id}`;
  return deterministicId('agent', seed);
}

function ensureLegacyAgentRow(
  raw: DatabaseSync,
  agentId: string,
  participant: RoomParticipant,
  nowIso: string,
  usedHandles: Set<string>,
): void {
  const existing = raw.prepare('SELECT id, handle FROM agents WHERE id = ?').get(agentId) as { id: string; handle: string } | undefined;
  if (existing) return;

  const baseHandle = sanitizeHandleBase(participant.handle || participant.id, `${agentId}:${participant.sessionId}`);
  const handle = usedHandles.has(baseHandle) ? disambiguateHandle(baseHandle, `${agentId}:${participant.sessionId}`, usedHandles) : baseHandle;
  usedHandles.add(handle);

  const hue = parseInt(sha256Hex(agentId).slice(0, 4), 16) % 360;
  const roleDefaults = AgentRoleDefaultsSchema.parse({ role: 'review', policy: 'review', network: 'off' });
  const status = participant.removedAt ? 'archived' : 'active';

  raw
    .prepare(
      `INSERT INTO agents (
        id, handle, display_name, hue, persona, role_defaults_json, trust_tier, preferred_provider,
        preferred_account_id, preferred_host_id, status, config_version, created_at, updated_at, archived_at, tombstoned_at
      ) VALUES (?, ?, ?, ?, '', ?, 'standard', ?, NULL, NULL, ?, 1, ?, ?, ?, NULL)`,
    )
    .run(
      agentId,
      handle,
      handle,
      hue,
      JSON.stringify(roleDefaults),
      participant.provider,
      status,
      nowIso,
      nowIso,
      participant.removedAt ?? null,
    );
}

interface RoomIncrementalCacheEntry {
  headerJson: string;
  msgSigs: Map<number, string>;
  delivSigs: Map<string, string>;
  // IDs depend only on the legacy room and delivery IDs. Never cache custody or status here.
  reservationIds?: Map<string, string>;
  participantAgentMap: Map<string, string>;
  skippedCursorCount: number;
}

interface RoomsMirrorIncrementalCache {
  rooms: Map<string, RoomIncrementalCacheEntry>;
  knownHandles: Set<string>;
  knownAgents: Set<string>;
  backupPath?: string;
  backupChecked: boolean;
}

const incrementalMirrorCaches = new WeakMap<DatabaseSync, RoomsMirrorIncrementalCache>();

function messageDigestKey(m: RoomMessage): string {
  return `${m.seq}\0${m.author}\0${m.text}\0${m.at}\0${m.replyTo ?? ''}\0${m.deliveryId ?? ''}\0${m.key ?? ''}\0${m.kind ?? ''}\0${m.taskId ?? ''}\0${m.outcome ?? ''}\0${m.recipients?.join(',') ?? ''}\0${m.externalMentions?.join(',') ?? ''}\0${m.outsideWatcher ? `${m.outsideWatcher.source}:${m.outsideWatcher.activation}` : ''}\0${m.sender ? `${m.sender.id}:${m.sender.name}:${m.sender.platform}` : ''}\0${m.via ? JSON.stringify(m.via) : ''}\0${m.attachments?.length ? JSON.stringify(m.attachments) : ''}`;
}

function deliveryDigestKey(d: RoomDelivery): string {
  return `${d.id}\0${d.messageSeq}\0${d.participantId}\0${d.sessionId}\0${d.key}\0${d.state}\0${d.actionId ?? ''}\0${d.replySeq ?? ''}\0${d.passed ? 1 : 0}\0${d.choice ? 1 : 0}\0${d.peer ? 1 : 0}\0${d.shared ? 1 : 0}\0${d.waitKind ?? ''}\0${d.waiting ?? ''}\0${d.error ?? ''}\0${d.depth ?? ''}\0${d.submitted ? 1 : 0}\0${d.automated ? 1 : 0}\0${d.taskId ?? ''}\0${d.updatedAt}\0${d.createdAt}\0${d.outsideWatcher ? `${d.outsideWatcher.source}:${d.outsideWatcher.activation}` : ''}\0${d.contextFrom ?? ''}\0${d.contextTo ?? ''}\0${d.contextHash ?? ''}\0${d.omitted ?? ''}\0${d.teamRevision ?? ''}\0${d.brief ?? ''}\0${d.contextSeqs?.join(',') ?? ''}\0${d.told ? JSON.stringify(d.told) : ''}`;
}

function buildDeliveryShadowEntry(d: RoomDelivery): LegacyDeliveryShadowEntry {
  return {
    id: d.id,
    roomId: d.roomId,
    messageSeq: d.messageSeq,
    participantId: d.participantId,
    sessionId: d.sessionId,
    key: d.key,
    state: d.state,
    ...(d.actionId ? { actionId: d.actionId } : {}),
    ...(d.replySeq !== undefined ? { replySeq: d.replySeq } : {}),
    ...(d.passed !== undefined ? { passed: d.passed } : {}),
    ...(d.choice !== undefined ? { choice: d.choice } : {}),
    ...(d.peer !== undefined ? { peer: d.peer } : {}),
    ...(d.shared ? { shared: true as const } : {}),
    ...(d.outsideWatcher ? { outsideWatcher: d.outsideWatcher } : {}),
    ...(d.waitKind ? { waitKind: d.waitKind } : {}),
    ...(d.waiting ? { waiting: d.waiting } : {}),
    ...(d.error ? { error: d.error } : {}),
    ...(d.depth !== undefined ? { depth: d.depth } : {}),
    ...(d.submitted !== undefined ? { submitted: d.submitted } : {}),
    ...(d.automated !== undefined ? { automated: d.automated } : {}),
    ...(d.taskId ? { taskId: d.taskId } : {}),
    ...(d.contextSeqs ? { contextSeqs: [...d.contextSeqs] } : {}),
    ...(d.contextFrom !== undefined ? { contextFrom: d.contextFrom } : {}),
    ...(d.contextTo !== undefined ? { contextTo: d.contextTo } : {}),
    ...(d.contextHash ? { contextHash: d.contextHash } : {}),
    ...(d.omitted !== undefined ? { omitted: d.omitted } : {}),
    ...(d.teamRevision !== undefined ? { teamRevision: d.teamRevision } : {}),
    ...(d.brief ? { brief: d.brief } : {}),
    ...(d.told ? { told: d.told } : {}),
    createdAt: d.createdAt,
    updatedAt: d.updatedAt,
  };
}

function deleteLegacyRoomRows(raw: DatabaseSync, convId: string, legacyRoomId: string): number {
  const msgCountRow = raw
    .prepare('SELECT COUNT(*) AS cnt FROM messages WHERE conversation_id = ?')
    .get(convId) as { cnt: number } | undefined;
  const deletedMessages = Number(msgCountRow?.cnt ?? 0);

  const resRows = raw
    .prepare('SELECT id FROM turn_reservations WHERE conversation_id = ?')
    .all(convId) as Array<{ id: string }>;
  const delMetaStmt = raw.prepare('DELETE FROM metadata WHERE key = ?');
  for (const r of resRows) {
    delMetaStmt.run(`${META_RES_PASSED_PREFIX}${r.id}`);
  }

  raw.prepare('UPDATE runs SET conversation_id = NULL WHERE conversation_id = ?').run(convId);
  raw.prepare('DELETE FROM turn_reservations WHERE conversation_id = ?').run(convId);
  raw.prepare('DELETE FROM messages WHERE conversation_id = ?').run(convId);
  raw.prepare('DELETE FROM threads WHERE conversation_id = ?').run(convId);
  raw.prepare('DELETE FROM room_shadow_meta WHERE conversation_id = ?').run(convId);
  raw.prepare('DELETE FROM conversations WHERE id = ?').run(convId);

  delMetaStmt.run(`${META_LEGACY_ROOM_PREFIX}${legacyRoomId}`);
  delMetaStmt.run(`${META_LEGACY_DELIVERIES_PREFIX}${legacyRoomId}`);
  delMetaStmt.run(`${META_LEGACY_ROOM_DIGEST_PREFIX}${legacyRoomId}`);
  delMetaStmt.run(`${META_CONV_EXTRA_PREFIX}${convId}`);
  raw.prepare('DELETE FROM metadata WHERE key LIKE ?').run(`${META_MSG_COMPAT_PREFIX}${convId}:%`);
  return deletedMessages;
}

interface FirstCopyBackupRecord {
  readonly takenAt: string;
  readonly roomsJsonBackup?: string;
  readonly sqliteBackup?: string;
}

function quoteSqlLiteral(value: string): string {
  for (let i = 0; i < value.length; i += 1) {
    const code = value.charCodeAt(i);
    if (code <= 0x1f || code === 0x7f) {
      throw new Error('Refusing SQLite backup path containing NUL or control characters.');
    }
  }
  return `'${value.replace(/'/g, "''")}'`;
}

function isDbInTransaction(rawDb: DatabaseSync): boolean {
  const probe = rawDb as unknown as { isTransaction?: boolean; inTransaction?: boolean };
  return Boolean(probe.isTransaction || probe.inTransaction);
}

/**
 * Creates a WAL-consistent standalone SQLite snapshot using `VACUUM INTO` to a temp file + atomic rename.
 * Executes ONLY when `!isDbInTransaction(rawDb)` and never calls `fs.copyFileSync(dbPath, ...)` on a live WAL DB.
 */
function snapshotSqliteVacuumInto(latticeDb: LatticeDb, target: string): string | undefined {
  if (fs.existsSync(target)) return target;
  if (isDbInTransaction(latticeDb.rawDb)) return undefined;
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const tmpPath = `${target}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    latticeDb.rawDb.exec(`VACUUM INTO ${quoteSqlLiteral(tmpPath)}`);
    try {
      fs.linkSync(tmpPath, target);
      fs.rmSync(tmpPath, { force: true });
      return target;
    } catch (linkErr) {
      const code = (linkErr as NodeJS.ErrnoException)?.code;
      if (code === 'EEXIST') {
        fs.rmSync(tmpPath, { force: true });
        return target;
      }
      fs.renameSync(tmpPath, target);
      return target;
    }
  } catch {
    fs.rmSync(tmpPath, { force: true });
    return fs.existsSync(target) ? target : undefined;
  }
}

function isRoomsSqliteAuthoritativeInDb(raw: DatabaseSync): boolean {
  const row = raw.prepare("SELECT value FROM metadata WHERE key = 'rooms_sqlite_authoritative'").get() as { value?: unknown } | undefined;
  return row?.value === '1';
}

function ensurePreFirstCopyBackup(
  latticeDb: LatticeDb,
  nowIso: string,
  options?: { readonly skipRoomsJson?: boolean; readonly allowSqliteVacuumBackup?: boolean },
): { readonly record?: FirstCopyBackupRecord; readonly needsMetaWrite: boolean; readonly backupPath?: string } {
  const existing = readMetaJson<FirstCopyBackupRecord>(latticeDb.rawDb, META_FIRST_COPY_BACKUP_KEY);
  const skipRoomsJson = Boolean(options?.skipRoomsJson) || isRoomsSqliteAuthoritativeInDb(latticeDb.rawDb);
  const allowSqliteVacuum = Boolean(options?.allowSqliteVacuumBackup);
  if (skipRoomsJson) {
    if (existing?.sqliteBackup) {
      return { record: existing, needsMetaWrite: false, backupPath: existing.sqliteBackup };
    }
    let sqliteBackupPath: string | undefined = existing?.sqliteBackup;
    if (!sqliteBackupPath && allowSqliteVacuum && fs.existsSync(latticeDb.dbPath) && !isDbInTransaction(latticeDb.rawDb)) {
      const target = `${latticeDb.dbPath}.pre-rooms-shadow.bak`;
      sqliteBackupPath = snapshotSqliteVacuumInto(latticeDb, target);
    }
    if (!sqliteBackupPath) {
      return { record: existing, needsMetaWrite: false, backupPath: existing?.sqliteBackup };
    }
    const record: FirstCopyBackupRecord = {
      takenAt: existing?.takenAt ?? nowIso,
      ...(existing?.roomsJsonBackup ? { roomsJsonBackup: existing.roomsJsonBackup } : {}),
      sqliteBackup: sqliteBackupPath,
    };
    const changed = !existing || existing.sqliteBackup !== record.sqliteBackup;
    return { record, needsMetaWrite: changed, backupPath: sqliteBackupPath };
  }
  const roomsJsonPath = path.join(latticeDb.dataDir, 'rooms', 'rooms.json');
  const roomsJsonExists = fs.existsSync(roomsJsonPath);
  if (existing && (existing.roomsJsonBackup || !roomsJsonExists) && (!allowSqliteVacuum || existing.sqliteBackup)) {
    return { record: existing, needsMetaWrite: false, backupPath: existing.roomsJsonBackup ?? existing.sqliteBackup };
  }

  let roomsJsonBackup: string | undefined = existing?.roomsJsonBackup;
  let sqliteBackupPath: string | undefined = existing?.sqliteBackup;

  if (!roomsJsonBackup && roomsJsonExists) {
    const target = `${roomsJsonPath}.pre-shadow-copy.bak`;
    try {
      if (!fs.existsSync(target)) {
        fs.copyFileSync(roomsJsonPath, target, fs.constants.COPYFILE_EXCL);
      }
      roomsJsonBackup = target;
    } catch {
      if (fs.existsSync(target)) roomsJsonBackup = target;
    }
  }

  if (!sqliteBackupPath && allowSqliteVacuum && fs.existsSync(latticeDb.dbPath) && !isDbInTransaction(latticeDb.rawDb)) {
    const target = `${latticeDb.dbPath}.pre-rooms-shadow.bak`;
    sqliteBackupPath = snapshotSqliteVacuumInto(latticeDb, target);
  }

  const record: FirstCopyBackupRecord = {
    takenAt: existing?.takenAt ?? nowIso,
    ...(roomsJsonBackup ? { roomsJsonBackup } : {}),
    ...(sqliteBackupPath ? { sqliteBackup: sqliteBackupPath } : {}),
  };
  const changed = !existing
    || existing.roomsJsonBackup !== record.roomsJsonBackup
    || existing.sqliteBackup !== record.sqliteBackup;
  return {
    record,
    needsMetaWrite: changed,
    backupPath: roomsJsonBackup ?? sqliteBackupPath,
  };
}

/**
 * Takes the one-time WAL-safe pre-first-copy rooms shadow backup (`VACUUM INTO`) at shadow startup
 * (strictly outside any save transaction) and persists its metadata marker.
 */
export function prepareRoomsShadowBackup(
  latticeDb: LatticeDb,
  now: () => Date = () => new Date(),
  options?: { readonly skipRoomsJson?: boolean },
): string | undefined {
  if (latticeDb.readOnly || latticeDb.schemaTooNew || isDbInTransaction(latticeDb.rawDb)) {
    return undefined;
  }
  const info = ensurePreFirstCopyBackup(latticeDb, now().toISOString(), {
    skipRoomsJson: options?.skipRoomsJson,
    allowSqliteVacuumBackup: true,
  });
  if (info.needsMetaWrite && info.record) {
    latticeDb.transaction((raw) => {
      writeMetaJson(raw, META_FIRST_COPY_BACKUP_KEY, info.record);
    });
  }
  return info.backupPath;
}

/**
 * Async startup-only variant of `prepareRoomsShadowBackup`: yields off the boot/save path and uses
 * `node:sqlite`'s async `backup()` API (falling back safely if cancelled or closed) so `RoomService.save()`
 * and `startServer()` never stall on synchronous `VACUUM INTO`.
 */
export async function prepareRoomsShadowBackupAsync(
  latticeDb: LatticeDb,
  options?: {
    readonly now?: () => Date;
    readonly skipRoomsJson?: boolean;
    readonly isCancelled?: () => boolean;
  },
): Promise<string | undefined> {
  const cancelled = () => Boolean(options?.isCancelled?.())
    || (latticeDb.rawDb as { isOpen?: boolean }).isOpen === false
    || latticeDb.readOnly
    || latticeDb.schemaTooNew;
  if (cancelled()) return undefined;
  await new Promise<void>((resolve) => {
    const imm = setImmediate(resolve);
    imm.unref?.();
  });
  if (cancelled() || isDbInTransaction(latticeDb.rawDb)) return undefined;

  const nowIso = (options?.now ?? (() => new Date()))().toISOString();
  const skipRoomsJson = Boolean(options?.skipRoomsJson) || isRoomsSqliteAuthoritativeInDb(latticeDb.rawDb);
  const existing = readMetaJson<FirstCopyBackupRecord>(latticeDb.rawDb, META_FIRST_COPY_BACKUP_KEY);

  // Copy rooms.json pre-shadow backup once if legacy-json is authoritative.
  let roomsJsonBackup: string | undefined = existing?.roomsJsonBackup;
  if (!skipRoomsJson && !roomsJsonBackup) {
    const roomsJsonPath = path.join(latticeDb.dataDir, 'rooms', 'rooms.json');
    if (fs.existsSync(roomsJsonPath)) {
      const target = `${roomsJsonPath}.pre-shadow-copy.bak`;
      try {
        if (!fs.existsSync(target)) {
          fs.copyFileSync(roomsJsonPath, target, fs.constants.COPYFILE_EXCL);
        }
        roomsJsonBackup = target;
      } catch {
        if (fs.existsSync(target)) roomsJsonBackup = target;
      }
    }
  }

  let sqliteBackupPath: string | undefined = existing?.sqliteBackup;
  if (!sqliteBackupPath && fs.existsSync(latticeDb.dbPath)) {
    const target = `${latticeDb.dbPath}.pre-rooms-shadow.bak`;
    if (fs.existsSync(target)) {
      sqliteBackupPath = target;
    } else if (!cancelled() && !isDbInTransaction(latticeDb.rawDb)) {
      fs.mkdirSync(path.dirname(target), { recursive: true });
      const tmpPath = `${target}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
      try {
        await sqliteBackup(latticeDb.rawDb, tmpPath);
        if (cancelled()) {
          fs.rmSync(tmpPath, { force: true });
          return undefined;
        }
        try {
          fs.linkSync(tmpPath, target);
          fs.rmSync(tmpPath, { force: true });
        } catch (linkErr) {
          const code = (linkErr as NodeJS.ErrnoException)?.code;
          if (code === 'EEXIST') {
            fs.rmSync(tmpPath, { force: true });
          } else {
            fs.renameSync(tmpPath, target);
          }
        }
        sqliteBackupPath = target;
      } catch {
        fs.rmSync(tmpPath, { force: true });
        if (fs.existsSync(target)) sqliteBackupPath = target;
      }
    }
  }

  if (cancelled()) return undefined;
  const record: FirstCopyBackupRecord = {
    takenAt: existing?.takenAt ?? nowIso,
    ...(roomsJsonBackup ? { roomsJsonBackup } : {}),
    ...(sqliteBackupPath ? { sqliteBackup: sqliteBackupPath } : {}),
  };
  const changed = !existing
    || existing.roomsJsonBackup !== record.roomsJsonBackup
    || existing.sqliteBackup !== record.sqliteBackup;
  if (changed && (roomsJsonBackup || sqliteBackupPath)) {
    latticeDb.transaction((raw) => {
      writeMetaJson(raw, META_FIRST_COPY_BACKUP_KEY, record);
    });
  }
  return roomsJsonBackup ?? sqliteBackupPath;
}

/**
 * Idempotently imports legacy `rooms.json` state (from disk or an in-memory snapshot) into `LatticeDb`
 * inside one `BEGIN IMMEDIATE` transaction, recording an `import_receipts` row with SHA-256.
 *
 * Incremental by default: skips unchanged rooms and unchanged messages/deliveries within modified rooms,
 * takes a pre-first-copy backup before the first copy, and deletes SQLite rows for deleted rooms and
 * deleted messages so bidirectional comparison stays drift-free.
 *
 * Strictly additive: NEVER modifies `rooms.json` and NEVER flips `ignoredByOlder` to `false`.
 */
export function importLegacyRoomsState(
  latticeDb: LatticeDb,
  source: LegacyRoomsStateLike | string | ConversationShadowSnapshot,
  options: ImportLegacyRoomsOptions = {},
): ImportLegacyRoomsSummary {
  const now = options.now ?? (() => new Date());
  const nowIso = now().toISOString();
  const useIncremental = options.incremental !== false && !options.force;
  const takeBackup = options.takeFirstCopyBackup !== false;

  let state: LegacyRoomsStateLike;
  let sourcePath = options.sourcePath ?? 'rooms/rooms.json';
  let sourceSha256 = options.sourceSha256;

  if (typeof source === 'string') {
    const filePath = source.endsWith('.json') ? source : path.join(source, 'rooms', 'rooms.json');
    sourcePath = options.sourcePath ?? 'rooms/rooms.json';
    if (!fs.existsSync(filePath)) {
      const emptySha = sha256Hex('');
      const receiptId = deterministicId('rcpt', `legacy_rooms:${emptySha}`);
      latticeDb.transaction((raw) => {
        options.afterSyncInTx?.(raw);
    options.onBeforeCommit?.();
        raw
          .prepare(
            `INSERT INTO import_receipts (id, source_kind, source_path, source_sha256, imported_count, status, details_json, imported_at)
             VALUES (?, 'legacy_rooms_state', ?, ?, 0, 'skipped', ?, ?)
             ON CONFLICT(id) DO UPDATE SET imported_at = excluded.imported_at`,
          )
          .run(receiptId, sourcePath, emptySha, JSON.stringify({ missing: true }), nowIso);
      });
      return {
        status: 'skipped',
        receiptId,
        sourceSha256: emptySha,
        importedRooms: 0,
        importedMessages: 0,
        importedDeliveries: 0,
        skippedCursorParticipants: 0,
        archivedPrunedRooms: 0,
        deletedRooms: 0,
        deletedMessages: 0,
        skippedUnchangedRooms: 0,
      };
    }
    const bytes = fs.readFileSync(filePath);
    sourceSha256 = sourceSha256 ?? createHash('sha256').update(bytes).digest('hex');
    const parsed = JSON.parse(bytes.toString('utf8')) as Partial<LegacyRoomsStateLike>;
    state = {
      schemaVersion: parsed.schemaVersion,
      rooms: Array.isArray(parsed.rooms) ? parsed.rooms : [],
      messages: Array.isArray(parsed.messages) ? parsed.messages : [],
      deliveries: Array.isArray(parsed.deliveries) ? parsed.deliveries : [],
      nextSeq: parsed.nextSeq && typeof parsed.nextSeq === 'object' ? parsed.nextSeq : {},
    };
  } else {
    const candidate = source as Partial<LegacyRoomsStateLike & ConversationShadowSnapshot>;
    state = {
      schemaVersion: (candidate as LegacyRoomsStateLike).schemaVersion,
      rooms: Array.isArray(candidate.rooms) ? (candidate.rooms as Array<Room & { key?: string }>) : [],
      messages: Array.isArray(candidate.messages) ? (candidate.messages as RoomMessage[]) : [],
      deliveries: Array.isArray(candidate.deliveries) ? (candidate.deliveries as RoomDelivery[]) : [],
      nextSeq: candidate.nextSeq && typeof candidate.nextSeq === 'object' ? candidate.nextSeq : {},
    };
    sourceSha256 = sourceSha256 ?? (typeof candidate.sourceSha256 === 'string' && candidate.sourceSha256 ? candidate.sourceSha256 : sha256Hex(canonicalRoomsStateJson(state)));
  }

  const receiptId = deterministicId('rcpt', `legacy_rooms:${sourceSha256}`);

  const cache = incrementalMirrorCaches.get(latticeDb.rawDb);
  let backupInfo: { readonly record?: FirstCopyBackupRecord; readonly needsMetaWrite: boolean; readonly backupPath?: string } = {
    needsMetaWrite: false,
    backupPath: cache?.backupPath,
  };
  if (takeBackup && !cache?.backupChecked) {
    backupInfo = ensurePreFirstCopyBackup(latticeDb, nowIso, {
      skipRoomsJson: options.skipRoomsJsonBackup,
      allowSqliteVacuumBackup: Boolean(options.allowSqliteVacuumBackup),
    });
  }

  let stagedRoomsCache: Map<string, RoomIncrementalCacheEntry> | undefined;
  let stagedKnownHandles: Set<string> | undefined;
  let stagedKnownAgents: Set<string> | undefined;

  const summary = latticeDb.transaction((raw) => {
    // Import receipts describe history, not the current contents of an authoritative store.
    // A transactional save must synchronize even when a prior revision has the same digest
    // (A -> B -> A). Ordinary, one-time imports retain their idempotent receipt check.
    const existingReceipt = options.afterSyncInTx || options.force ? undefined : raw
      .prepare("SELECT id, status, details_json FROM import_receipts WHERE id = ? AND source_kind = 'legacy_rooms_state'")
      .get(receiptId) as { id: string; status: string; details_json: string } | undefined;

    if (existingReceipt?.status === 'completed') {
      let parsedDetails: {
        importedRooms?: number;
        importedMessages?: number;
        importedDeliveries?: number;
        skippedCursorParticipants?: number;
        archivedPrunedRooms?: number;
        deletedRooms?: number;
        deletedMessages?: number;
        skippedUnchangedRooms?: number;
        backupPath?: string;
      } = {};
      try {
        parsedDetails = JSON.parse(existingReceipt.details_json) as typeof parsedDetails;
      } catch {
        parsedDetails = {};
      }
      return {
        status: 'skipped' as const,
        receiptId,
        sourceSha256: sourceSha256!,
        importedRooms: parsedDetails.importedRooms ?? state.rooms.length,
        importedMessages: parsedDetails.importedMessages ?? state.messages.length,
        importedDeliveries: parsedDetails.importedDeliveries ?? state.deliveries.length,
        skippedCursorParticipants: parsedDetails.skippedCursorParticipants ?? 0,
        archivedPrunedRooms: parsedDetails.archivedPrunedRooms ?? 0,
        deletedRooms: parsedDetails.deletedRooms ?? 0,
        deletedMessages: parsedDetails.deletedMessages ?? 0,
        skippedUnchangedRooms: parsedDetails.skippedUnchangedRooms ?? state.rooms.length,
        ...(parsedDetails.backupPath ?? backupInfo.backupPath ? { backupPath: parsedDetails.backupPath ?? backupInfo.backupPath } : {}),
      };
    }

    if (backupInfo.needsMetaWrite && backupInfo.record) {
      writeMetaJson(raw, META_FIRST_COPY_BACKUP_KEY, backupInfo.record);
    }

    const usedHandles = cache
      ? new Set<string>(cache.knownHandles)
      : new Set<string>((raw.prepare('SELECT handle FROM agents').all() as Array<{ handle: string }>).map((r) => r.handle));
    const knownAgents = cache
      ? new Set<string>(cache.knownAgents)
      : new Set<string>((raw.prepare('SELECT id FROM agents').all() as Array<{ id: string }>).map((r) => r.id));
    const nextRoomsCache = new Map<string, RoomIncrementalCacheEntry>();

    let importedRooms = 0;
    let importedMessages = 0;
    let importedDeliveries = 0;
    let skippedCursorParticipants = 0;
    let deletedRooms = 0;
    let deletedMessages = 0;
    let skippedUnchangedRooms = 0;

    const messagesByRoom = new Map<string, RoomMessage[]>();
    for (const msg of state.messages) {
      const list = messagesByRoom.get(msg.roomId);
      if (list) list.push(msg);
      else messagesByRoom.set(msg.roomId, [msg]);
    }

    const deliveriesByRoom = new Map<string, RoomDelivery[]>();
    for (const deliv of state.deliveries) {
      const list = deliveriesByRoom.get(deliv.roomId);
      if (list) list.push(deliv);
      else deliveriesByRoom.set(deliv.roomId, [deliv]);
    }

    const upsertConv = raw.prepare(`
      INSERT INTO conversations (
        id, project_id, team_id, kind, title, participant_agent_ids_json,
        open_floor, revision, stopped_through_seq, last_seq, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        project_id = excluded.project_id,
        team_id = excluded.team_id,
        kind = excluded.kind,
        title = excluded.title,
        participant_agent_ids_json = excluded.participant_agent_ids_json,
        open_floor = excluded.open_floor,
        revision = excluded.revision,
        last_seq = excluded.last_seq,
        updated_at = excluded.updated_at
    `);

    const upsertShadowMeta = raw.prepare(`
      INSERT INTO room_shadow_meta (
        conversation_id, legacy_room_id, floor, ordering, archived,
        max_agent_hops, max_fanout_per_turn, source_sha256, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id) DO UPDATE SET
        legacy_room_id = excluded.legacy_room_id,
        floor = excluded.floor,
        ordering = excluded.ordering,
        archived = excluded.archived,
        source_sha256 = excluded.source_sha256,
        updated_at = excluded.updated_at
    `);

    const upsertMsg = raw.prepare(`
      INSERT INTO messages (
        id, conversation_id, thread_id, seq, author_kind, author_id,
        body, mentioned_agent_ids_json, reply_to_seq, operation_id, created_at
      ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(conversation_id, seq) DO UPDATE SET
        author_kind = excluded.author_kind,
        author_id = excluded.author_id,
        body = excluded.body,
        mentioned_agent_ids_json = excluded.mentioned_agent_ids_json,
        reply_to_seq = excluded.reply_to_seq,
        operation_id = excluded.operation_id,
        created_at = excluded.created_at
    `);

    const deleteMsgStmt = raw.prepare('DELETE FROM messages WHERE conversation_id = ? AND seq = ?');
    const deleteMetaStmt = raw.prepare('DELETE FROM metadata WHERE key = ?');

    const upsertRes = raw.prepare(`
      INSERT INTO turn_reservations (
        id, conversation_id, thread_id, agent_id, operation_id,
        conversation_revision, trigger_seq, hop_depth, seen_chain_json,
        state, created_at, updated_at
      ) VALUES (?, ?, NULL, ?, ?, ?, ?, ?, '[]', ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        conversation_revision = excluded.conversation_revision,
        trigger_seq = excluded.trigger_seq,
        hop_depth = excluded.hop_depth,
        state = excluded.state,
        updated_at = excluded.updated_at
    `);
    const deleteResStmt = raw.prepare('DELETE FROM turn_reservations WHERE id = ?');

    const incomingLegacyRoomIds = new Set<string>();

    for (const room of state.rooms) {
      incomingLegacyRoomIds.add(room.id);
      const convId = deterministicId('conv', room.id);
      const rawRoomMessages = messagesByRoom.get(room.id) ?? [];
      const roomMessages = rawRoomMessages.length > 1 ? [...rawRoomMessages].sort((a, b) => a.seq - b.seq) : rawRoomMessages;
      const rawRoomDeliveries = deliveriesByRoom.get(room.id) ?? [];
      const roomDeliveries =
        rawRoomDeliveries.length > 1
          ? [...rawRoomDeliveries].sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id))
          : rawRoomDeliveries;

      const maxMsgSeq = roomMessages.reduce((acc, m) => Math.max(acc, m.seq), 0);
      const nextSeqVal = state.nextSeq[room.id] ?? maxMsgSeq + 1;
      const headerJson = JSON.stringify({ r: room, n: nextSeqVal });

      const msgSigs = new Map<number, string>();
      for (const msg of roomMessages) {
        msgSigs.set(msg.seq, messageDigestKey(msg));
      }
      const delivSigs = new Map<string, string>();
      for (const d of roomDeliveries) {
        delivSigs.set(d.id, deliveryDigestKey(d));
      }

      const cachedRoom = useIncremental ? cache?.rooms.get(room.id) : undefined;
      if (cachedRoom) {
        const sameHeader = cachedRoom.headerJson === headerJson;
        let sameMsgs = cachedRoom.msgSigs.size === msgSigs.size;
        if (sameMsgs) {
          for (const [seq, sig] of msgSigs) {
            if (cachedRoom.msgSigs.get(seq) !== sig) {
              sameMsgs = false;
              break;
            }
          }
        }
        let sameDelivs = cachedRoom.delivSigs.size === delivSigs.size;
        if (sameDelivs) {
          for (const [did, sig] of delivSigs) {
            if (cachedRoom.delivSigs.get(did) !== sig) {
              sameDelivs = false;
              break;
            }
          }
        }
        if (sameHeader && sameMsgs && sameDelivs) {
          skippedUnchangedRooms += 1;
          skippedCursorParticipants += cachedRoom.skippedCursorCount;
          nextRoomsCache.set(room.id, cachedRoom);
          continue;
        }
      }

      const roomDigest = sha256Hex(
        `${headerJson}\n${[...msgSigs.values()].join('\n')}\n${[...delivSigs.values()].join('\n')}`,
      );

      if (useIncremental && !cachedRoom) {
        const storedDigest = readMetaJson<{ digest?: string; skippedCursor?: number }>(
          raw,
          `${META_LEGACY_ROOM_DIGEST_PREFIX}${room.id}`,
        );
        const existingMetaRow = raw
          .prepare('SELECT conversation_id FROM room_shadow_meta WHERE legacy_room_id = ?')
          .get(room.id) as { conversation_id: string } | undefined;
        if (existingMetaRow && storedDigest?.digest === roomDigest) {
          const participantAgentMap = new Map<string, string>();
          let skippedCursor = 0;
          for (const p of room.participants) {
            if (!isAllowedProvider(p.provider)) {
              skippedCursor += 1;
              continue;
            }
            participantAgentMap.set(p.id, resolveLegacyParticipantAgentId(room, p));
          }
          skippedUnchangedRooms += 1;
          skippedCursorParticipants += skippedCursor;
          nextRoomsCache.set(room.id, {
            headerJson,
            msgSigs,
            delivSigs,
            participantAgentMap,
            skippedCursorCount: skippedCursor,
          });
          continue;
        }
      }

      const participantAgentMap = new Map<string, string>();
      const activeAgentIds: string[] = [];
      const shadowParticipants: Array<RoomParticipant & { agentId?: string }> = [];
      let roomSkippedCursor = 0;

      for (const p of room.participants) {
        if (!isAllowedProvider(p.provider)) {
          skippedCursorParticipants += 1;
          roomSkippedCursor += 1;
          shadowParticipants.push({ ...p });
          continue;
        }
        const agentId = resolveLegacyParticipantAgentId(room, p);
        if (!knownAgents.has(agentId)) {
          ensureLegacyAgentRow(raw, agentId, p, nowIso, usedHandles);
          knownAgents.add(agentId);
        }
        participantAgentMap.set(p.id, agentId);
        activeAgentIds.push(agentId);
        shadowParticipants.push({ ...p, agentId });
      }

      const floor: RoomFloor = room.floor ?? 'open';
      const ordering: SqliteRoomOrdering = normalizeOrdering(room.ordering);
      const isShared = roomDeliveries.some((d) => d.shared === true);
      const kind: ConversationRecord['kind'] = isShared ? 'shared_room' : 'room';
      const lastSeq = Math.max(maxMsgSeq, Math.max(0, nextSeqVal - 1));

      const normalizedProjectId = room.projectId
        ? (/^proj_[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(room.projectId) ? room.projectId : deterministicId('proj', room.projectId))
        : null;
      const normalizedTeamId = room.teamId
        ? (/^team_[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(room.teamId) ? room.teamId : deterministicId('team', room.teamId))
        : null;

      upsertConv.run(
        convId,
        normalizedProjectId,
        normalizedTeamId,
        kind,
        room.title || 'Untitled conversation',
        JSON.stringify(activeAgentIds),
        floor === 'open' ? 1 : 0,
        Math.max(0, Number.isInteger(room.revision) ? room.revision : 0),
        lastSeq,
        room.createdAt || nowIso,
        room.updatedAt || room.createdAt || nowIso,
      );

      upsertShadowMeta.run(
        convId,
        room.id,
        floor,
        ordering,
        room.archivedAt ? 1 : 0,
        DEFAULT_MAX_AGENT_HOPS,
        DEFAULT_MAX_FANOUT_PER_TURN,
        sourceSha256!,
        nowIso,
      );

      const shadowBlob: LegacyRoomShadowBlob = {
        legacyRoomId: room.id,
        conversationId: convId,
        ...(room.key ? { key: room.key } : {}),
        title: room.title,
        cwd: room.cwd,
        ...(room.projectId ? { projectId: room.projectId } : {}),
        ...(room.teamId ? { teamId: room.teamId } : {}),
        floor,
        ...(room.floor ? { rawFloor: room.floor } : {}),
        ordering,
        ...(room.ordering ? { rawOrdering: room.ordering } : {}),
        ...(room.openTurns !== undefined ? { openTurns: room.openTurns } : {}),
        revision: room.revision,
        ...(room.createdAt ? { createdAt: room.createdAt } : {}),
        ...(room.updatedAt ? { updatedAt: room.updatedAt } : {}),
        ...(room.archivedAt ? { archivedAt: room.archivedAt } : {}),
        defaultRecipients: [...room.defaultRecipients],
        nextSeq: nextSeqVal,
        participants: shadowParticipants,
      };
      writeMetaJson(raw, `${META_LEGACY_ROOM_PREFIX}${room.id}`, shadowBlob);
      writeMetaJson(raw, `${META_LEGACY_ROOM_DIGEST_PREFIX}${room.id}`, { digest: roomDigest, skippedCursor: roomSkippedCursor });
      importedRooms += 1;

      // Incremental message upsert + deletion of removed messages in this room.
      const prevMsgSigs = cachedRoom?.msgSigs;
      const existingSeqs: number[] = prevMsgSigs
        ? [...prevMsgSigs.keys()]
        : (raw.prepare('SELECT seq FROM messages WHERE conversation_id = ?').all(convId) as Array<{ seq: number }>).map((r) => Number(r.seq));

      for (const existingSeq of existingSeqs) {
        if (!msgSigs.has(existingSeq)) {
          deleteMsgStmt.run(convId, existingSeq);
          deleteMetaStmt.run(`${META_MSG_COMPAT_PREFIX}${convId}:${existingSeq}`);
          deletedMessages += 1;
        }
      }

      for (const msg of roomMessages) {
        const sig = msgSigs.get(msg.seq)!;
        if (prevMsgSigs && prevMsgSigs.get(msg.seq) === sig) {
          continue;
        }
        const authorKind: ConversationMessageRecord['authorKind'] =
          msg.author === 'user' ? 'human' : msg.author === 'system' ? 'system' : 'agent';
        const authorId =
          authorKind === 'human'
            ? (msg.sender?.id ?? 'user')
            : authorKind === 'system'
              ? 'system'
              : (participantAgentMap.get(msg.author) ?? msg.author);
        const mentionedAgentIds = (msg.recipients ?? [])
          .map((pid) => participantAgentMap.get(pid))
          .filter((id): id is string => Boolean(id));
        const msgId = deterministicId('msg', `legacy:${room.id}:${msg.seq}`);

        upsertMsg.run(
          msgId,
          convId,
          msg.seq,
          authorKind,
          authorId,
          msg.text,
          JSON.stringify(mentionedAgentIds),
          msg.replyTo ?? null,
          msg.key ?? null,
          msg.at || nowIso,
        );

        const msgCompat: MessageCompatMetadata = {
          ...(msg.outsideWatcher ? { outsideWatcher: msg.outsideWatcher } : {}),
          ...(msg.sender ? { sender: msg.sender } : {}),
          ...(msg.externalMentions?.length ? { externalMentions: [...msg.externalMentions] } : {}),
          ...(msg.kind ? { kind: msg.kind } : {}),
          ...(msg.taskId ? { taskId: msg.taskId } : {}),
          ...(msg.via ? { via: msg.via } : {}),
          ...(msg.outcome ? { outcome: msg.outcome } : {}),
          ...(msg.deliveryId ? { legacyDeliveryId: msg.deliveryId } : {}),
          ...(msg.key ? { legacyKey: msg.key } : {}),
          ...(msg.recipients ? { legacyRecipients: [...msg.recipients] } : {}),
          ...(authorKind === 'agent' ? { legacyAuthor: msg.author } : {}),
          ...(msg.attachments?.length ? { attachments: msg.attachments } : {}),
        };
        if (Object.keys(msgCompat).length > 0) {
          writeMetaJson(raw, `${META_MSG_COMPAT_PREFIX}${convId}:${msg.seq}`, msgCompat);
        } else {
          deleteMetaStmt.run(`${META_MSG_COMPAT_PREFIX}${convId}:${msg.seq}`);
        }
        importedMessages += 1;
      }

      // Incremental delivery upsert + deletion of removed deliveries in this room.
      const prevDelivSigs = cachedRoom?.delivSigs;
      let delivsChanged = !prevDelivSigs || prevDelivSigs.size !== delivSigs.size;
      if (!delivsChanged && prevDelivSigs) {
        for (const [did, sig] of delivSigs) {
          if (prevDelivSigs.get(did) !== sig) {
            delivsChanged = true;
            break;
          }
        }
      }

      let reservationIds = cachedRoom?.reservationIds;
      if (delivsChanged) {
        // Stage a fresh map. A failed transaction keeps the last committed cache intact.
        reservationIds = new Map<string, string>();
        const incomingResIds = new Set<string>();
        const deliveryEntries: LegacyDeliveryShadowEntry[] = [];
        for (const d of roomDeliveries) {
          deliveryEntries.push(buildDeliveryShadowEntry(d));
          const agentId = participantAgentMap.get(d.participantId);
          const resId = agentId ? cachedRoom?.reservationIds?.get(d.id) ?? deterministicId('res', `legacy:${room.id}:${d.id}`) : undefined;
          if (resId) { incomingResIds.add(resId); reservationIds.set(d.id, resId); }
          if (prevDelivSigs && prevDelivSigs.get(d.id) === delivSigs.get(d.id)) {
            continue;
          }
          if (agentId && resId) {
            const opId = `legacy_deliv_${sha256Hex(`${room.id}:${d.id}`).slice(0, 24)}`;
            upsertRes.run(
              resId,
              convId,
              agentId,
              opId,
              Math.max(0, Number.isInteger(room.revision) ? room.revision : 0),
              Math.max(0, d.messageSeq),
              Math.max(0, d.depth ?? 0),
              legacyDeliveryStateToReservationState(d.state),
              d.createdAt || nowIso,
              d.updatedAt || d.createdAt || nowIso,
            );
            if (d.passed) {
              writeMetaJson(raw, `${META_RES_PASSED_PREFIX}${resId}`, { passed: true, at: d.updatedAt || nowIso });
            } else {
              deleteMetaStmt.run(`${META_RES_PASSED_PREFIX}${resId}`);
            }
          }
          importedDeliveries += 1;
        }

        // Remove stale turn_reservations for deleted deliveries in this room.
        const existingResRows = raw
          .prepare('SELECT id FROM turn_reservations WHERE conversation_id = ?')
          .all(convId) as Array<{ id: string }>;
        for (const row of existingResRows) {
          if (!incomingResIds.has(row.id)) {
            deleteResStmt.run(row.id);
            deleteMetaStmt.run(`${META_RES_PASSED_PREFIX}${row.id}`);
          }
        }

        writeMetaJson(raw, `${META_LEGACY_DELIVERIES_PREFIX}${room.id}`, deliveryEntries);
      }

      nextRoomsCache.set(room.id, {
        headerJson,
        msgSigs,
        delivSigs,
        reservationIds,
        participantAgentMap,
        skippedCursorCount: roomSkippedCursor,
      });
    }

    // Delete SQLite rows for rooms removed/pruned from legacy rooms.json.
    const existingShadowRows = raw
      .prepare('SELECT conversation_id, legacy_room_id FROM room_shadow_meta WHERE legacy_room_id IS NOT NULL')
      .all() as unknown as Array<{ conversation_id: string; legacy_room_id: string }>;
    for (const row of existingShadowRows) {
      if (!incomingLegacyRoomIds.has(row.legacy_room_id)) {
        deletedMessages += deleteLegacyRoomRows(raw, row.conversation_id, row.legacy_room_id);
        deletedRooms += 1;
      }
    }

    const details = {
      sourceSha256: sourceSha256!,
      importedRooms,
      importedMessages,
      importedDeliveries,
      skippedCursorParticipants,
      archivedPrunedRooms: 0,
      deletedRooms,
      deletedMessages,
      skippedUnchangedRooms,
      ...(backupInfo.backupPath ? { backupPath: backupInfo.backupPath } : {}),
    };

    options.afterSyncInTx?.(raw);
    options.onBeforeCommit?.();

    raw
      .prepare(
        `INSERT INTO import_receipts (id, source_kind, source_path, source_sha256, imported_count, status, details_json, imported_at)
         VALUES (?, 'legacy_rooms_state', ?, ?, ?, 'completed', ?, ?)
         ON CONFLICT(id) DO UPDATE SET
           imported_count = excluded.imported_count,
           status = excluded.status,
           details_json = excluded.details_json,
           imported_at = excluded.imported_at`,
      )
      .run(
        receiptId,
        sourcePath,
        sourceSha256!,
        importedRooms + importedMessages + importedDeliveries,
        JSON.stringify(details),
        nowIso,
      );

    stagedRoomsCache = nextRoomsCache;
    stagedKnownHandles = usedHandles;
    stagedKnownAgents = knownAgents;

    return {
      status: 'completed' as const,
      receiptId,
      sourceSha256: sourceSha256!,
      importedRooms,
      importedMessages,
      importedDeliveries,
      skippedCursorParticipants,
      archivedPrunedRooms: 0,
      deletedRooms,
      deletedMessages,
      skippedUnchangedRooms,
      ...(backupInfo.backupPath ? { backupPath: backupInfo.backupPath } : {}),
    };
  });

  // Update the in-memory incremental cache ONLY after the SQLite transaction has committed.
  if (stagedRoomsCache && stagedKnownHandles && stagedKnownAgents) {
    incrementalMirrorCaches.set(latticeDb.rawDb, {
      rooms: stagedRoomsCache,
      knownHandles: stagedKnownHandles,
      knownAgents: stagedKnownAgents,
      backupPath: backupInfo.backupPath,
      backupChecked: true,
    });
  } else if (backupInfo.backupPath && cache && !cache.backupChecked) {
    cache.backupPath = backupInfo.backupPath;
    cache.backupChecked = true;
  }

  return summary;
}

/**
 * Reconstructs `LegacyRoomsStateLike` directly from SQLite relational tables (`conversations`,
 * `room_shadow_meta`, `messages`, `turn_reservations`) and their companion `metadata` entries.
 * Read-only; used by `SqliteRoomStorage` to load rooms without touching `rooms.json`.
 */
export function loadLegacyRoomsStateFromSqlite(latticeDb: LatticeDb): LegacyRoomsStateLike {
  const raw = latticeDb.rawDb;
  const metaRows = raw
    .prepare(
      `SELECT rsm.conversation_id, rsm.legacy_room_id, rsm.floor, rsm.ordering, rsm.archived,
              c.title, c.project_id, c.team_id, c.revision, c.last_seq, c.created_at, c.updated_at
       FROM room_shadow_meta AS rsm
       INNER JOIN conversations AS c ON c.id = rsm.conversation_id
       WHERE rsm.legacy_room_id IS NOT NULL
       ORDER BY c.created_at ASC, rsm.legacy_room_id ASC`,
    )
    .all() as unknown as Array<{
    conversation_id: string;
    legacy_room_id: string;
    floor: RoomFloor;
    ordering: SqliteRoomOrdering;
    archived: number;
    title: string;
    project_id: string | null;
    team_id: string | null;
    revision: number;
    last_seq: number;
    created_at: string;
    updated_at: string;
  }>;

  const rooms: Array<Room & { key?: string }> = [];
  const messages: RoomMessage[] = [];
  const deliveries: RoomDelivery[] = [];
  const nextSeq: Record<string, number> = {};

  const msgStmt = raw.prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY seq ASC');

  for (const row of metaRows) {
    const legacyRoomId = row.legacy_room_id;
    const convId = row.conversation_id;
    const blob = readMetaJson<LegacyRoomShadowBlob>(raw, `${META_LEGACY_ROOM_PREFIX}${legacyRoomId}`);

    const participants: RoomParticipant[] = (blob?.participants ?? []).map((p) => {
      const { agentId: _agentId, ...rest } = p;
      return rest;
    });

    const room: Room & { key?: string } = {
      id: legacyRoomId,
      ...(blob?.key ? { key: blob.key } : {}),
      version: 2,
      title: blob?.title ?? row.title,
      cwd: blob?.cwd ?? '',
      ...(blob?.projectId ? { projectId: blob.projectId } : {}),
      ...(blob?.teamId ? { teamId: blob.teamId } : {}),
      participants,
      defaultRecipients: [...(blob?.defaultRecipients ?? [])],
      ...(blob?.rawOrdering ? { ordering: blob.rawOrdering } : row.ordering === 'sequential' ? { ordering: 'sequential' } : {}),
      ...(blob?.rawFloor ? { floor: blob.rawFloor } : {}),
      ...(blob?.openTurns !== undefined ? { openTurns: blob.openTurns } : {}),
      revision: Number(row.revision),
      createdAt: blob?.createdAt ?? row.created_at,
      updatedAt: blob?.updatedAt ?? row.updated_at,
      ...(blob?.archivedAt ? { archivedAt: blob.archivedAt } : {}),
    };
    rooms.push(room);

    const dbMsgs = msgStmt.all(convId) as unknown as MessageRow[];
    let maxSeq = 0;
    for (const dm of dbMsgs) {
      const seq = Number(dm.seq);
      if (seq > maxSeq) maxSeq = seq;
      const compat = readMetaJson<MessageCompatMetadata>(raw, `${META_MSG_COMPAT_PREFIX}${convId}:${seq}`);
      const author =
        dm.author_kind === 'human'
          ? 'user'
          : dm.author_kind === 'system'
            ? 'system'
            : (compat?.legacyAuthor ?? dm.author_id);
      const msg: RoomMessage = {
        seq,
        roomId: legacyRoomId,
        author,
        text: dm.body,
        at: dm.created_at,
        ...(compat?.legacyRecipients ? { recipients: [...compat.legacyRecipients] } : {}),
        ...(dm.reply_to_seq !== null ? { replyTo: Number(dm.reply_to_seq) } : {}),
        ...(compat?.legacyDeliveryId ? { deliveryId: compat.legacyDeliveryId } : {}),
        ...(compat?.legacyKey ?? dm.operation_id ? { key: compat?.legacyKey ?? dm.operation_id! } : {}),
        ...(compat?.kind ? { kind: compat.kind } : {}),
        ...(compat?.taskId ? { taskId: compat.taskId } : {}),
        ...(compat?.via ? { via: compat.via } : {}),
        ...(compat?.outcome ? { outcome: compat.outcome } : {}),
        ...(compat?.sender ? { sender: compat.sender } : {}),
        ...(compat?.externalMentions?.length ? { externalMentions: [...compat.externalMentions] } : {}),
        ...(compat?.outsideWatcher ? { outsideWatcher: compat.outsideWatcher } : {}),
        ...(compat?.attachments?.length ? { attachments: compat.attachments } : {}),
      };
      messages.push(msg);
    }

    const storedNextSeq = blob?.nextSeq ?? Math.max(Number(row.last_seq) + 1, maxSeq + 1);
    if (storedNextSeq > 1 || dbMsgs.length > 0 || blob?.nextSeq !== undefined) {
      nextSeq[legacyRoomId] = storedNextSeq;
    }

    const shadowDelivs = readMetaJson<LegacyDeliveryShadowEntry[]>(raw, `${META_LEGACY_DELIVERIES_PREFIX}${legacyRoomId}`) ?? [];
    for (const sd of shadowDelivs) {
      const delivery: RoomDelivery = {
        id: sd.id,
        roomId: sd.roomId,
        messageSeq: sd.messageSeq,
        participantId: sd.participantId,
        sessionId: sd.sessionId,
        key: sd.key,
        state: sd.state,
        ...(sd.actionId ? { actionId: sd.actionId } : {}),
        ...(sd.replySeq !== undefined ? { replySeq: sd.replySeq } : {}),
        ...(sd.passed !== undefined ? { passed: sd.passed } : {}),
        ...(sd.choice !== undefined ? { choice: sd.choice } : {}),
        ...(sd.peer !== undefined ? { peer: sd.peer } : {}),
        ...(sd.shared ? { shared: true as const } : {}),
        ...(sd.outsideWatcher ? { outsideWatcher: sd.outsideWatcher } : {}),
        ...(sd.waitKind ? { waitKind: sd.waitKind } : {}),
        ...(sd.waiting ? { waiting: sd.waiting } : {}),
        ...(sd.error ? { error: sd.error } : {}),
        ...(sd.depth !== undefined ? { depth: sd.depth } : {}),
        ...(sd.submitted !== undefined ? { submitted: sd.submitted } : {}),
        ...(sd.automated !== undefined ? { automated: sd.automated } : {}),
        ...(sd.taskId ? { taskId: sd.taskId } : {}),
        ...(sd.contextSeqs ? { contextSeqs: [...sd.contextSeqs] } : {}),
        ...(sd.contextFrom !== undefined ? { contextFrom: sd.contextFrom } : {}),
        ...(sd.contextTo !== undefined ? { contextTo: sd.contextTo } : {}),
        ...(sd.contextHash ? { contextHash: sd.contextHash } : {}),
        ...(sd.omitted !== undefined ? { omitted: sd.omitted } : {}),
        ...(sd.teamRevision !== undefined ? { teamRevision: sd.teamRevision } : {}),
        ...(sd.brief ? { brief: sd.brief } : {}),
        ...(sd.told ? { told: sd.told } : {}),
        createdAt: sd.createdAt,
        updatedAt: sd.updatedAt,
      };
      deliveries.push(delivery);
    }
  }

  return {
    schemaVersion: 2,
    rooms,
    messages,
    deliveries,
    nextSeq,
  };
}

/**
 * Verifies exact semantic equivalence between legacy `rooms.json` state and the SQLite projection in `LatticeDb`:
 * rooms, participants, floor/ordering, messages, monotonic sequences, Watcher/shared metadata, and delivery states.
 */
export function verifyRoomsSemanticEquivalence(
  legacyState: LegacyRoomsStateLike,
  latticeDb: LatticeDb,
): RoomsSemanticEquivalenceReport {
  const raw = latticeDb.rawDb;
  const mismatches: SemanticEquivalenceMismatch[] = [];
  let checkedRooms = 0;
  let checkedMessages = 0;
  let checkedDeliveries = 0;

  const dbMetaRows = raw
    .prepare('SELECT * FROM room_shadow_meta WHERE legacy_room_id IS NOT NULL')
    .all() as unknown as RoomShadowMetaRow[];
  const metaByLegacyId = new Map<string, RoomShadowMetaRow>(dbMetaRows.map((m) => [m.legacy_room_id!, m]));

  for (const room of legacyState.rooms) {
    checkedRooms += 1;
    const meta = metaByLegacyId.get(room.id);
    if (!meta) {
      mismatches.push({ scope: 'rooms', roomId: room.id, detail: `Missing room_shadow_meta for legacy room ${room.id}` });
      continue;
    }

    const conv = raw
      .prepare('SELECT * FROM conversations WHERE id = ?')
      .get(meta.conversation_id) as unknown as ConversationRow | undefined;
    if (!conv) {
      mismatches.push({ scope: 'room', roomId: room.id, detail: `Missing conversations row ${meta.conversation_id}` });
      continue;
    }

    const expectedFloor: RoomFloor = room.floor ?? 'open';
    const expectedOrdering: SqliteRoomOrdering = normalizeOrdering(room.ordering);
    const expectedArchived = Boolean(room.archivedAt);

    if (conv.title !== (room.title || 'Untitled conversation')) {
      mismatches.push({ scope: 'room', roomId: room.id, detail: `Title mismatch: legacy="${room.title}" sqlite="${conv.title}"` });
    }
    if (meta.floor !== expectedFloor || Boolean(conv.open_floor) !== (expectedFloor === 'open')) {
      mismatches.push({ scope: 'room', roomId: room.id, detail: `Floor mismatch: legacy="${expectedFloor}" sqlite="${meta.floor}"` });
    }
    if (meta.ordering !== expectedOrdering) {
      mismatches.push({ scope: 'room', roomId: room.id, detail: `Ordering mismatch: legacy="${expectedOrdering}" sqlite="${meta.ordering}"` });
    }
    if (Boolean(meta.archived) !== expectedArchived) {
      mismatches.push({ scope: 'room', roomId: room.id, detail: `Archived mismatch: legacy=${expectedArchived} sqlite=${Boolean(meta.archived)}` });
    }
    if (Number(conv.revision) !== Math.max(0, Number.isInteger(room.revision) ? room.revision : 0)) {
      mismatches.push({ scope: 'room', roomId: room.id, detail: `Revision mismatch: legacy=${room.revision} sqlite=${conv.revision}` });
    }

    const shadowBlob = readMetaJson<LegacyRoomShadowBlob>(raw, `${META_LEGACY_ROOM_PREFIX}${room.id}`);
    if (!shadowBlob) {
      mismatches.push({ scope: 'participants', roomId: room.id, detail: `Missing shadow participant metadata for ${room.id}` });
    } else {
      const legacyParticipants = room.participants.map((p) => `${p.id}:${p.handle}:${p.provider}:${p.sessionId}:${p.cursor}:${p.removedAt ?? ''}`);
      const sqliteParticipants = shadowBlob.participants.map((p) => `${p.id}:${p.handle}:${p.provider}:${p.sessionId}:${p.cursor}:${p.removedAt ?? ''}`);
      if (legacyParticipants.join('|') !== sqliteParticipants.join('|')) {
        mismatches.push({ scope: 'participants', roomId: room.id, detail: `Participant list mismatch in room ${room.id}` });
      }
      if (room.defaultRecipients.join(',') !== shadowBlob.defaultRecipients.join(',')) {
        mismatches.push({ scope: 'participants', roomId: room.id, detail: `defaultRecipients mismatch in room ${room.id}` });
      }
    }

    // Verify messages and monotonic sequences.
    const legacyMsgs = legacyState.messages.filter((m) => m.roomId === room.id).sort((a, b) => a.seq - b.seq);
    const dbMsgs = raw
      .prepare('SELECT * FROM messages WHERE conversation_id = ? ORDER BY seq ASC')
      .all(conv.id) as unknown as MessageRow[];

    const expectedNextSeq = legacyState.nextSeq[room.id] ?? (legacyMsgs.at(-1)?.seq ?? 0) + 1;
    const expectedLastSeq = Math.max(legacyMsgs.at(-1)?.seq ?? 0, Math.max(0, expectedNextSeq - 1));
    if (Number(conv.last_seq) !== expectedLastSeq) {
      mismatches.push({ scope: 'messages', roomId: room.id, detail: `last_seq mismatch: expected ${expectedLastSeq}, got ${conv.last_seq}` });
    }

    if (legacyMsgs.length !== dbMsgs.length) {
      mismatches.push({ scope: 'messages', roomId: room.id, detail: `Message count mismatch: legacy=${legacyMsgs.length} sqlite=${dbMsgs.length}` });
    } else {
      for (let i = 0; i < legacyMsgs.length; i += 1) {
        checkedMessages += 1;
        const lm = legacyMsgs[i]!;
        const dm = dbMsgs[i]!;
        if (lm.seq !== Number(dm.seq) || lm.text !== dm.body || (lm.replyTo ?? null) !== dm.reply_to_seq) {
          mismatches.push({
            scope: 'messages',
            roomId: room.id,
            detail: `Message mismatch at index ${i} (legacy seq=${lm.seq}, sqlite seq=${dm.seq})`,
          });
        }
        const compat = readMetaJson<MessageCompatMetadata>(raw, `${META_MSG_COMPAT_PREFIX}${conv.id}:${lm.seq}`);
        if (lm.outsideWatcher && compat?.outsideWatcher?.activation !== lm.outsideWatcher.activation) {
          mismatches.push({ scope: 'messages', roomId: room.id, detail: `outsideWatcher mismatch at seq ${lm.seq}` });
        }
        if ((lm.externalMentions ?? []).join(',') !== (compat?.externalMentions ?? []).join(',')) {
          mismatches.push({ scope: 'messages', roomId: room.id, detail: `externalMentions mismatch at seq ${lm.seq}` });
        }
      }
    }

    // Verify deliveries and turn_reservations alignment.
    const legacyDelivs = legacyState.deliveries
      .filter((d) => d.roomId === room.id)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    const shadowDelivs = readMetaJson<LegacyDeliveryShadowEntry[]>(raw, `${META_LEGACY_DELIVERIES_PREFIX}${room.id}`) ?? [];
    if (legacyDelivs.length !== shadowDelivs.length) {
      mismatches.push({
        scope: 'deliveries',
        roomId: room.id,
        detail: `Delivery count mismatch: legacy=${legacyDelivs.length} sqlite=${shadowDelivs.length}`,
      });
    } else {
      for (let i = 0; i < legacyDelivs.length; i += 1) {
        checkedDeliveries += 1;
        const ld = legacyDelivs[i]!;
        const sd = shadowDelivs[i]!;
        if (
          ld.id !== sd.id
          || ld.messageSeq !== sd.messageSeq
          || ld.participantId !== sd.participantId
          || ld.state !== sd.state
          || Boolean(ld.passed) !== Boolean(sd.passed)
          || Boolean(ld.shared) !== Boolean(sd.shared)
          || ld.replySeq !== sd.replySeq
          || ld.outsideWatcher?.activation !== sd.outsideWatcher?.activation
        ) {
          mismatches.push({ scope: 'deliveries', roomId: room.id, detail: `Delivery mismatch for ${ld.id}` });
        }
        const participant = room.participants.find((p) => p.id === ld.participantId);
        if (participant && isAllowedProvider(participant.provider)) {
          const resId = deterministicId('res', `legacy:${room.id}:${ld.id}`);
          const resRow = raw
            .prepare('SELECT state, trigger_seq FROM turn_reservations WHERE id = ?')
            .get(resId) as { state: string; trigger_seq: number } | undefined;
          const expectedResState = legacyDeliveryStateToReservationState(ld.state);
          if (!resRow || resRow.state !== expectedResState || Number(resRow.trigger_seq) !== ld.messageSeq) {
            mismatches.push({
              scope: 'deliveries',
              roomId: room.id,
              detail: `turn_reservations projection mismatch for delivery ${ld.id}`,
            });
          }
        }
      }
    }
  }

  return {
    equivalent: mismatches.length === 0,
    checkedRooms,
    checkedMessages,
    checkedDeliveries,
    mismatches,
  };
}

/**
 * Performs a strictly read-only, bidirectional comparison between a legacy `rooms.json` snapshot
 * and the SQLite shadow tables (`conversations`, `room_shadow_meta`, `messages`).
 * Never mutates `rooms.json` or SQLite.
 */
export function compareRoomsWithShadow(
  db: LatticeDb,
  snapshot: LegacyRoomsStateLike | ConversationShadowSnapshot,
): RoomsShadowComparisonReport {
  const raw = db.rawDb;
  const candidate = snapshot as Partial<LegacyRoomsStateLike & ConversationShadowSnapshot>;
  const legacyRooms = Array.isArray(candidate.rooms) ? (candidate.rooms as readonly (Room & { key?: string })[]) : [];
  const legacyMessages = Array.isArray(candidate.messages) ? (candidate.messages as readonly RoomMessage[]) : [];

  const legacyRoomById = new Map<string, Room & { key?: string }>();
  for (const room of legacyRooms) {
    legacyRoomById.set(room.id, room);
  }

  const shadowMetaRows = raw
    .prepare('SELECT conversation_id, legacy_room_id, archived FROM room_shadow_meta WHERE legacy_room_id IS NOT NULL')
    .all() as unknown as Array<{ conversation_id: string; legacy_room_id: string; archived: number }>;

  const convIdSet = new Set<string>(
    (raw.prepare('SELECT id FROM conversations').all() as unknown as Array<{ id: string }>).map((r) => r.id),
  );

  const shadowConvByLegacyRoomId = new Map<string, string>();
  for (const meta of shadowMetaRows) {
    if (convIdSet.has(meta.conversation_id)) {
      shadowConvByLegacyRoomId.set(meta.legacy_room_id, meta.conversation_id);
    }
  }

  const missingInShadowRooms: string[] = [];
  const extraInShadowRooms: string[] = [];

  for (const roomId of legacyRoomById.keys()) {
    if (!shadowConvByLegacyRoomId.has(roomId)) {
      missingInShadowRooms.push(roomId);
    }
  }
  for (const legacyRoomId of shadowConvByLegacyRoomId.keys()) {
    if (!legacyRoomById.has(legacyRoomId)) {
      extraInShadowRooms.push(legacyRoomId);
    }
  }
  missingInShadowRooms.sort((a, b) => a.localeCompare(b));
  extraInShadowRooms.sort((a, b) => a.localeCompare(b));

  const legacyMsgMap = new Map<string, RoomMessage>();
  for (const msg of legacyMessages) {
    legacyMsgMap.set(`${msg.roomId}\0${msg.seq}`, msg);
  }

  const shadowMsgRows = raw
    .prepare(
      `SELECT m.id, m.conversation_id, m.thread_id, m.seq, m.author_kind, m.author_id,
              m.body, m.mentioned_agent_ids_json, m.reply_to_seq, m.operation_id, m.created_at,
              rsm.legacy_room_id AS legacy_room_id
       FROM messages m
       INNER JOIN room_shadow_meta rsm ON rsm.conversation_id = m.conversation_id
       INNER JOIN conversations c ON c.id = m.conversation_id
       WHERE rsm.legacy_room_id IS NOT NULL`,
    )
    .all() as unknown as Array<MessageRow & { legacy_room_id: string }>;

  const shadowMsgMap = new Map<string, MessageRow & { legacy_room_id: string }>();
  for (const row of shadowMsgRows) {
    shadowMsgMap.set(`${row.legacy_room_id}\0${Number(row.seq)}`, row);
  }

  const missingInShadowMessages: Array<{ roomId: string; seq: number }> = [];
  const extraInShadowMessages: Array<{ roomId: string; seq: number }> = [];
  const mismatchedMessages: Array<{ roomId: string; seq: number; field: string }> = [];

  for (const [key, lm] of legacyMsgMap) {
    const dm = shadowMsgMap.get(key);
    if (!dm) {
      missingInShadowMessages.push({ roomId: lm.roomId, seq: lm.seq });
      continue;
    }

    if (lm.text !== dm.body) {
      mismatchedMessages.push({ roomId: lm.roomId, seq: lm.seq, field: 'body' });
    }
    const shadowReplyTo = dm.reply_to_seq === null ? null : Number(dm.reply_to_seq);
    if ((lm.replyTo ?? null) !== shadowReplyTo) {
      mismatchedMessages.push({ roomId: lm.roomId, seq: lm.seq, field: 'replyTo' });
    }

    const expectedAuthorKind: ConversationMessageRecord['authorKind'] =
      lm.author === 'user' ? 'human' : lm.author === 'system' ? 'system' : 'agent';
    if (expectedAuthorKind !== dm.author_kind) {
      mismatchedMessages.push({ roomId: lm.roomId, seq: lm.seq, field: 'authorKind' });
    }

    const room = legacyRoomById.get(lm.roomId);
    let expectedAuthorId: string;
    if (expectedAuthorKind === 'human') {
      expectedAuthorId = lm.sender?.id ?? 'user';
    } else if (expectedAuthorKind === 'system') {
      expectedAuthorId = 'system';
    } else {
      const participant = room?.participants.find((p) => p.id === lm.author);
      expectedAuthorId =
        room && participant && isAllowedProvider(participant.provider)
          ? resolveLegacyParticipantAgentId(room, participant)
          : lm.author;
    }
    if (expectedAuthorId !== dm.author_id) {
      mismatchedMessages.push({ roomId: lm.roomId, seq: lm.seq, field: 'authorId' });
    }

    if ((lm.key ?? null) !== (dm.operation_id ?? null)) {
      mismatchedMessages.push({ roomId: lm.roomId, seq: lm.seq, field: 'operationId' });
    }
    if (lm.at && lm.at !== dm.created_at) {
      mismatchedMessages.push({ roomId: lm.roomId, seq: lm.seq, field: 'createdAt' });
    }
  }

  for (const [key, dm] of shadowMsgMap) {
    if (!legacyMsgMap.has(key)) {
      extraInShadowMessages.push({ roomId: dm.legacy_room_id, seq: Number(dm.seq) });
    }
  }

  const byRef = (a: { roomId: string; seq: number }, b: { roomId: string; seq: number }): number =>
    a.roomId.localeCompare(b.roomId) || a.seq - b.seq;
  missingInShadowMessages.sort(byRef);
  extraInShadowMessages.sort(byRef);
  mismatchedMessages.sort((a, b) => byRef(a, b) || a.field.localeCompare(b.field));

  const equivalent =
    missingInShadowRooms.length === 0
    && extraInShadowRooms.length === 0
    && missingInShadowMessages.length === 0
    && extraInShadowMessages.length === 0
    && mismatchedMessages.length === 0;

  return {
    equivalent,
    missingInShadowRooms,
    extraInShadowRooms,
    missingInShadowMessages,
    extraInShadowMessages,
    mismatchedMessages,
  };
}
