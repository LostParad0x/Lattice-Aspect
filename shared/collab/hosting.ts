import { z } from 'zod/v3';
import { deviceIdSchema, hashSchema, incarnationIdSchema, personIdSchema, seqSchema, sharedProjectIdSchema } from './ids.js';
import { logEventSchema, signedStatementSchema } from './protocol.js';

/**
 * Shared projects package 7A: the standby replica, "Move hosting" and recovery after a lost host (BRIEF.md 13.1 to 13.4).
 * The command payloads the core checks (server/collab/core/commands-hosting.ts), the messages of the hosting lane between
 * two engines (server/collab/hosting/), and what the page reads of them. Nothing here imports a Node module.
 *
 * One host serialises the project. Its authority is the log's own `authority` record (incarnation, epoch, host device,
 * checkpoint). Hosting moves only through two log events: the owner's `hosting.move.begin` (the final-acceptance barrier)
 * and the old host's `hosting.transfer` (its relinquishment and fence, bound to the new host, the next epoch, the lineage
 * and the final checkpoint). A recovery from a replica is one event, `hosting.recover`, that starts a new incarnation of
 * the same lineage on the device that holds the replica. No standby ever promotes itself on a timeout.
 */

export const MOVE_ID_RE = /^mv_[0-9a-f]{32}$/;
export const moveIdSchema = z.string().regex(MOVE_ID_RE, 'not a move id');
const addrsSchema = z.array(z.string().min(1).max(300)).max(8);
const checkpointSchema = z.object({ seq: seqSchema.min(1), hash: hashSchema }).strict();
export type HostingCheckpoint = z.infer<typeof checkpointSchema>;

export const HOSTING_LIMITS = {
  /** Events in one page of the standby feed or of a move's transfer. */
  pageEvents: 200,
  /** Bytes of events in one page, before it is cut (the bulk channel's frame is 1 MiB). */
  pageBytes: 512 * 1024,
  /** Outcomes of rejected commands in one page of a move's transfer. */
  pageOutcomes: 500,
  /** How often a standby asks its host for more while it is behind, and while it is current. */
  pullBusyMs: 50,
  pullIdleMs: 1000,
  /** A standby that has not asked for this long is shown as absent, and durability as reduced. */
  standbyAbsentMs: 10_000,
  /** A standby this many events behind the host is shown as lagging. */
  standbyLagEvents: 1000,
  /** How long one hosting request waits for its answer. */
  requestTimeoutMs: 10_000,
  /** How often a move's source drives its next step (on the tick). */
  moveStepMs: 250,
  /** Retired hosts and recovered lineages remembered in the project state. */
  retiredKept: 32,
  lineageKept: 16,
  /** Command keys one "stored?" question may name. */
  storedAskKeys: 64,
  /** Reconciliation items kept from one returning host. */
  reconcileItems: 2000,
  /** Package 7C: documents and contents one move or one status carries. */
  documents: 4096,
  contentItems: 4096,
  /** Raw bytes of document data in one page of a move (base64 makes it about a third larger), and of one content chunk. */
  docPageBytes: 400 * 1024,
  blobChunkBytes: 256 * 1024,
} as const;

// ---------------------------------------------------------------- package 7C: documents and contents in a move

const b64Schema = z.string().regex(/^[A-Za-z0-9_-]*$/).max(Math.ceil((600 * 1024 * 4) / 3) + 8);
const docIdSchema = z.string().regex(/^doc_[0-9a-f]{32}$/);
/**
 * What one device holds of a document's current epoch: its snapshot's sequence, its accepted entries after it, the highest
 * document sequence, and a digest over all of it (the snapshot's hash and every entry's sequence and hash, in order). Two
 * devices with the same coverage hold the same accepted document.
 */
export const docCoverageSchema = z.object({ docId: docIdSchema, epoch: seqSchema, snapshotSeq: seqSchema, lastSeq: seqSchema, entries: seqSchema, digest: hashSchema }).strict();
export type DocCoverage = z.infer<typeof docCoverageSchema>;
/** A content the new host must hold: its SHA-256, length, and the reference that keeps it (an artifact version, a proposal's patch). */
export const blobWantSchema = z.object({ hash: hashSchema, length: seqSchema, ref: z.string().min(1).max(260) }).strict();
export type BlobWant = z.infer<typeof blobWantSchema>;

// ---------------------------------------------------------------- command payloads (the core checks these)

/** The owner (or a delegate with `hosting.manage`) picks the standby replica, or clears it with null. */
export const standbySetPayload = z.object({ deviceId: deviceIdSchema.nullable() }).strict();
export type StandbySetPayload = z.infer<typeof standbySetPayload>;

/**
 * Starts a planned move: the destination and the addresses its peers will reach it at. Accepted, it is the durable
 * final-acceptance barrier: from then on the host accepts only hosting commands until the move completes or is cancelled.
 */
export const moveBeginPayload = z.object({ moveId: moveIdSchema, to: deviceIdSchema, addrs: addrsSchema }).strict();
export type MoveBeginPayload = z.infer<typeof moveBeginPayload>;

export const moveCancelPayload = z.object({ moveId: moveIdSchema, reason: z.string().max(300) }).strict();
export type MoveCancelPayload = z.infer<typeof moveCancelPayload>;

/**
 * The old host's relinquishment and fence: the last event of its epoch. It binds the move the owner authorised, the old
 * and new host, the lineage, the next epoch and the final checkpoint (the event before this one, which the destination
 * verified it holds), and the addresses peers will reach the new host at.
 */
export const transferPayload = z.object({
  moveId: moveIdSchema, from: deviceIdSchema, to: deviceIdSchema, incarnationId: incarnationIdSchema, nextEpoch: z.number().int().min(2).max(Number.MAX_SAFE_INTEGER),
  checkpoint: checkpointSchema, addrs: addrsSchema,
}).strict();
export type TransferPayload = z.infer<typeof transferPayload>;

/**
 * A recovered continuation: the device that holds a replica starts a new incarnation of the project's lineage, from the
 * last event it holds. `fenced` says whether the old host was proven to have stopped (it never can be from a replica
 * alone, so recoveries today say false); `knownMissing` is how many events the replica knew the old host had that it
 * does not.
 */
export const recoverPayload = z.object({
  newIncarnationId: incarnationIdSchema,
  from: z.object({ incarnationId: incarnationIdSchema, epoch: z.number().int().min(1), hostDeviceId: deviceIdSchema }).strict(),
  checkpoint: checkpointSchema, fenced: z.boolean(), knownMissing: seqSchema, addrs: addrsSchema,
}).strict();
export type RecoverPayload = z.infer<typeof recoverPayload>;

/** A member's device says it can keep the whole project, and where it is reached; the owner may then choose it. */
export const deviceReadyPayload = z.object({ addrs: addrsSchema }).strict();

export const HOSTING_COMMAND_TYPES = ['hosting.standby.set', 'hosting.move.begin', 'hosting.move.cancel', 'hosting.transfer', 'hosting.recover', 'hosting.device.ready'] as const;
export const isHostingCommand = (type: string): boolean => type.startsWith('hosting.');

// ---------------------------------------------------------------- what the project state keeps (ext.hosting)

export interface HostingExt {
  standby: { deviceId: string; personId: string; s: number } | null;
  move: { moveId: string; from: string; to: string; by: string; addrs: string[]; epoch: number; s: number } | null;
  /** Hosts that gave up hosting, each for the epoch it ended (the newest `retiredKept`). */
  retired: Array<{ deviceId: string; incarnationId: string; epoch: number; s: number }>;
  /** Earlier incarnations this one continues (the newest `lineageKept`). */
  lineage: Array<{ incarnationId: string; epoch: number; hostDeviceId: string; seq: number; hash: string; recoveredBy: string; recoveredOn: string; fenced: boolean; knownMissing: number; s: number }>;
}

// ---------------------------------------------------------------- the hosting lane (engine to engine)

const outcomeSchema = z.object({ commandKey: z.string().max(260), commandHash: hashSchema, basisSeq: seqSchema, outcome: z.record(z.unknown()) }).strict();
export type WireStoredOutcome = z.infer<typeof outcomeSchema>;
const pairSchema = z.object({ event: logEventSchema, outcome: outcomeSchema.nullable() }).strict();
const headSchema = z.object({ seq: seqSchema, hash: hashSchema.nullable() }).strict();

export const laneRequestSchema = z.discriminatedUnion('t', [
  /** A standby asks for the events after the last it holds. */
  z.object({ t: z.literal('standby-pull'), projectId: sharedProjectIdSchema, after: seqSchema, hash: hashSchema.nullable(), max: z.number().int().min(1).max(HOSTING_LIMITS.pageEvents) }).strict(),
  /** The move's source asks the destination whether it can host, and what it already holds. */
  /** Package 7C: `content` is what the new host must hold that the source can send (artifact and proposal bytes, by hash). */
  z.object({ t: z.literal('move-preflight'), projectId: sharedProjectIdSchema, moveId: moveIdSchema, from: deviceIdSchema, epoch: z.number().int().min(1), incarnationId: incarnationIdSchema, content: z.array(blobWantSchema).max(HOSTING_LIMITS.contentItems).optional() }).strict(),
  /** Package 7C: the source's coverage of each document; the destination answers with its own for the same documents. */
  z.object({ t: z.literal('move-docs'), projectId: sharedProjectIdSchema, moveId: moveIdSchema, docs: z.array(docCoverageSchema).max(HOSTING_LIMITS.documents) }).strict(),
  /**
   * Package 7C: one page of one document's current epoch: its record (staged until the destination hosts), a slice of its
   * snapshot, and accepted entries at the host's document sequences.
   */
  z.object({
    t: z.literal('move-doc'), projectId: sharedProjectIdSchema, moveId: moveIdSchema, docId: docIdSchema, epoch: seqSchema, lastSeq: seqSchema, record: z.unknown().optional(),
    snapshot: z.object({ seq: seqSchema, total: z.number().int().min(0).max(64 * 1024 * 1024), offset: z.number().int().min(0), data: b64Schema }).strict().nullable(),
    entries: z.array(z.object({ seq: seqSchema, author: z.string().min(1).max(1024), data: b64Schema }).strict()).max(HOSTING_LIMITS.pageEvents),
  }).strict(),
  /** Package 7C: which of these contents the destination lacks, and its free space. */
  z.object({ t: z.literal('move-blobs'), projectId: sharedProjectIdSchema, moveId: moveIdSchema, blobs: z.array(blobWantSchema).max(HOSTING_LIMITS.contentItems) }).strict(),
  /** Package 7C: one step of one content's transfer into the destination's store: begin (the manifest), a chunk, or finish. */
  z.object({
    t: z.literal('move-blob'), projectId: sharedProjectIdSchema, moveId: moveIdSchema, op: z.enum(['begin', 'chunk', 'finish']), hash: hashSchema, length: seqSchema,
    chunkSize: z.number().int().min(1).max(1024 * 1024), chunkHashes: z.array(hashSchema).max(65_536).optional(), index: z.number().int().min(0).optional(), data: b64Schema.optional(), ref: z.string().max(260),
  }).strict(),
  /** One page of the transfer: events after the destination's head, with their outcomes. */
  z.object({ t: z.literal('move-events'), projectId: sharedProjectIdSchema, moveId: moveIdSchema, pairs: z.array(pairSchema).max(HOSTING_LIMITS.pageEvents) }).strict(),
  /** One page of stored outcomes of rejected commands (the deduplication state the events do not carry). */
  z.object({ t: z.literal('move-outcomes'), projectId: sharedProjectIdSchema, moveId: moveIdSchema, outcomes: z.array(outcomeSchema).max(HOSTING_LIMITS.pageOutcomes) }).strict(),
  /** The destination verifies its whole copy against the source's head, floor and outcome count. */
  z.object({ t: z.literal('move-verify'), projectId: sharedProjectIdSchema, moveId: moveIdSchema, head: headSchema, floor: seqSchema, docs: z.array(docCoverageSchema).max(HOSTING_LIMITS.documents).optional(), blobs: z.array(hashSchema).max(HOSTING_LIMITS.contentItems).optional() }).strict(),
  /** The fence: the source's `hosting.transfer` event and its outcome, for the destination to append and accept. */
  z.object({ t: z.literal('move-commit'), projectId: sharedProjectIdSchema, moveId: moveIdSchema, pair: pairSchema }).strict(),
  /** The destination asks a source that may have restarted where the move stands (and for the fence, if it is down). */
  z.object({ t: z.literal('move-status'), projectId: sharedProjectIdSchema, moveId: moveIdSchema }).strict(),
  /**
   * A recovered host tells the old host its lineage was continued elsewhere: the owner's signed `hosting.recover` command
   * (the envelope's bytes and signature in base64url, with the device's delegation) is the proof.
   */
  z.object({ t: z.literal('superseded'), projectId: sharedProjectIdSchema, command: z.string().max(64 * 1024), signature: z.string().max(200), delegation: signedStatementSchema, addrs: addrsSchema }).strict(),
]);
export type LaneRequest = z.infer<typeof laneRequestSchema>;

export const laneReplySchema = z.discriminatedUnion('t', [
  z.object({ t: z.literal('standby-batch'), pairs: z.array(pairSchema).max(HOSTING_LIMITS.pageEvents), head: headSchema, more: z.boolean() }).strict(),
  z.object({ t: z.literal('preflight'), ok: z.boolean(), reasons: z.array(z.string().max(300)).max(16), have: headSchema, app: z.string().max(80), addrs: addrsSchema }).strict(),
  z.object({ t: z.literal('taken'), have: headSchema }).strict(),
  z.object({ t: z.literal('verified'), ok: z.boolean(), reason: z.string().max(300).nullable(), have: headSchema }).strict(),
  z.object({ t: z.literal('docs-have'), docs: z.array(docCoverageSchema).max(HOSTING_LIMITS.documents) }).strict(),
  z.object({ t: z.literal('blobs-have'), lacking: z.array(hashSchema).max(HOSTING_LIMITS.contentItems), free: z.number().int().min(0) }).strict(),
  z.object({ t: z.literal('blob-state'), state: z.string().max(24), missing: z.array(z.number().int().min(0)).max(256), verified: z.number().int().min(0) }).strict(),
  z.object({ t: z.literal('accepted'), have: headSchema }).strict(),
  z.object({ t: z.literal('move-state'), step: z.string().max(40), commit: pairSchema.nullable() }).strict(),
  z.object({ t: z.literal('superseded-ok'), divergent: z.array(logEventSchema).max(HOSTING_LIMITS.reconcileItems), truncated: z.boolean() }).strict(),
  z.object({ t: z.literal('refused'), code: z.string().max(48), detail: z.string().max(300) }).strict(),
]);
export type LaneReply = z.infer<typeof laneReplySchema>;

// ---------------------------------------------------------------- what the page and the routes read

/** The steps of a planned move, in order, as both ends record them. */
export const MOVE_STEPS = ['preflight', 'barrier', 'transferring', 'verified', 'fenced', 'accepted', 'announced', 'retired', 'cancelled', 'failed'] as const;
export type MoveStep = (typeof MOVE_STEPS)[number];
export const MOVE_STEP_LABEL: Record<MoveStep, string> = {
  preflight: 'Checking the destination',
  barrier: 'Changes paused for the move',
  transferring: 'Copying the project to the destination',
  verified: 'The destination holds a verified copy',
  fenced: 'This device gave up hosting',
  accepted: 'The destination accepted hosting',
  announced: 'Members told where the project is now',
  retired: 'Moved',
  cancelled: 'Move cancelled',
  failed: 'Move could not finish',
};

/** The four facts a change can have, kept apart (BRIEF.md 13.1). */
export interface DurabilityFacts {
  savedLocally: boolean;
  sent: boolean;
  hostAccepted: boolean;
  /** True: the standby holds it. False: not yet. Null: not known to this device (it would show hidden activity). */
  standbyReplicated: boolean | null;
}

export interface StandbyHealth {
  deviceId: string | null;
  personId: string | null;
  /** None chosen, chosen and current, behind, or not heard from. */
  state: 'none' | 'current' | 'lagging' | 'absent' | 'ineligible';
  /** Events the host holds that the standby does not. */
  missing: number | null;
  lastSeenAt: number | null;
  /** Why the chosen device cannot hold the project, when it cannot. */
  reason: string | null;
}

export interface HostingStatus {
  projectId: string;
  role: 'host' | 'replica' | 'standby' | 'retired' | 'superseded' | 'recovered';
  authority: { incarnationId: string; epoch: number; hostDeviceId: string } | null;
  /** Reduced when no current standby holds what the host accepted. */
  durability: 'full' | 'reduced' | 'unknown';
  standby: StandbyHealth;
  move: { moveId: string; to: string; from: string; step: MoveStep; label: string; reason: string | null } | null;
  lineage: HostingExt['lineage'];
  /** On a recovered continuation's host: what the old host may still hold. */
  recovered: { from: string; at: number; knownMissing: number; fenced: boolean } | null;
  /** On an old host told it was superseded: the incarnation that continues it. */
  superseded: { by: string; at: number; divergent: number } | null;
  reconcile: { pending: number; decided: number };
  /** Package 7C: on a host, what the project's documents and contents are (what a move carries), and what is held by nobody here. */
  content?: { documents: number; blobs: number; blobBytes: number; notHeld: number };
  /** The devices this person may choose as the standby or as a move's destination, from the project's members. */
  candidates?: Array<{ deviceId: string; personId: string; label: string; ready: boolean; reason: string | null }>;
  /** This device. */
  device?: string;
  /** On a member's device: where its sync stands (2C's state), and a recovered continuation it was offered, if any. */
  replicaState?: string | null;
  offered?: { incarnationId: string; epoch: number; hostDeviceId: string } | null;
}

/** What "Recover this project from this replica" reports before anything is done (BRIEF.md 13.4). */
export interface RecoveryReport {
  projectId: string;
  canRecover: boolean;
  reasons: string[];
  lastConfirmed: { seq: number; hash: string | null; epoch: number; incarnationId: string; hostDeviceId: string } | null;
  integrity: 'verified' | 'broken' | 'empty';
  coverage: 'complete' | 'partial';
  /** Events the old host was last known to hold beyond this copy (0 when it was current). */
  knownMissing: number;
  lastHeardFromHostAt: number | null;
  /** Agent runs that were starting, running, waiting or of unknown outcome: their effects may already have happened. */
  uncertainWork: Array<{ runId: string; status: string; agentDeviceId: string }>;
  /** Hosting cannot be proven to have stopped on the old device: a recovery is a new incarnation, said so. */
  oldHostFenced: boolean;
  /**
   * Package 7C: each document this copy should hold, what it holds (null: nothing of it), and whether that is known to be
   * short of what the log recorded (its last checkpoint is past what is held).
   */
  documents?: Array<{ docId: string; path: string; held: { epoch: number; lastSeq: number; entries: number } | null; checkpointSeq: number | null; knownMissing: boolean }>;
  /** Package 7C: contents the project names (artifact versions, proposals' patches) and how many this device does not hold. */
  content?: { referenced: number; missing: number; missingBytes: number };
}

export const RECONCILE_STATUSES = ['pending', 'accepted', 'dismissed'] as const;
export type ReconcileStatus = (typeof RECONCILE_STATUSES)[number];
export interface ReconcileItem {
  id: string;
  /** The returning host's event, from the incarnation it kept hosting. */
  incarnationId: string;
  seq: number;
  type: string;
  actor: { personId: string; deviceId: string };
  issuedAt: number;
  payload: unknown;
  status: ReconcileStatus;
  decidedBy: string | null;
  /** When accepted: the new command's outcome in the current incarnation. */
  outcome: { status: string; code: string | null } | null;
}
export const RECONCILE_ID_RE = /^rc_[0-9a-f]{32}$/;
export const reconcileDecisionSchema = z.object({ accept: z.boolean() }).strict();
export const personRefSchema = personIdSchema;

// ---------------------------------------------------------------- engine ops (spread into shared/collab/ipc.ts) and route bodies

const refusalCode = z.string().regex(/^[a-z0-9-]{1,48}$/);
const hostingRefusal = z.object({ ok: z.literal(false), code: refusalCode, message: z.string().max(500) }).passthrough();
const hostingAnswer = <T extends z.ZodRawShape>(shape: T) => z.union([z.object({ ok: z.literal(true), ...shape }).strict(), hostingRefusal]);
const pid = sharedProjectIdSchema;
const done = { done: z.boolean(), code: refusalCode.nullable(), detail: z.string().max(500).nullable() };
/** Our own engine's structured answers, checked as objects (their fields are the types above). */
const record = z.record(z.unknown());

export const HOSTING_OPS = {
  /** Who hosts, durability, the standby's health, a move in progress, lineage, recovery and reconciliation counts. */
  'hosting.status': { body: z.object({ projectId: pid }).strict(), result: hostingAnswer({ status: record }) },
  /** This device says it can keep the whole project (a member's device). */
  'hosting.ready': { body: z.object({ projectId: pid }).strict(), result: hostingAnswer(done) },
  /** The owner picks the standby replica, or clears it. */
  'hosting.standby': { body: z.object({ projectId: pid, deviceId: deviceIdSchema.nullable() }).strict(), result: hostingAnswer(done) },
  /** The owner starts a planned move to a device. */
  'hosting.move': { body: z.object({ projectId: pid, to: deviceIdSchema }).strict(), result: hostingAnswer({ ...done, moveId: moveIdSchema.nullable() }) },
  'hosting.move.cancel': { body: z.object({ projectId: pid }).strict(), result: hostingAnswer(done) },
  /** "Recover this project from this replica": what would be recovered and why it can or cannot be, before anything is done. */
  'recovery.inspect': { body: z.object({ projectId: pid }).strict(), result: hostingAnswer({ report: record }) },
  'recovery.recover': { body: z.object({ projectId: pid, confirm: z.literal(true) }).strict(), result: hostingAnswer({ done: z.boolean(), reasons: z.array(z.string().max(500)).max(16), incarnationId: incarnationIdSchema.nullable() }) },
  /** A member's device takes a recovered continuation it was offered. */
  'recovery.recognise': { body: z.object({ projectId: pid, incarnationId: incarnationIdSchema }).strict(), result: hostingAnswer(done) },
  /** A member's device follows another member's device as the host (one that recovered the project). */
  'recovery.repoint': { body: z.object({ projectId: pid, peerId: deviceIdSchema, addrs: addrsSchema }).strict(), result: hostingAnswer(done) },
  /** What a returning old host kept accepting, to compare and decide item by item. */
  'recovery.reconcile': { body: z.object({ projectId: pid }).strict(), result: hostingAnswer({ items: z.array(record).max(HOSTING_LIMITS.reconcileItems) }) },
  'recovery.reconcile.decide': { body: z.object({ projectId: pid, id: z.string().regex(RECONCILE_ID_RE), accept: z.boolean() }).strict(), result: hostingAnswer({ ...done, item: record.nullable() }) },
  /** A superseded old host's device joins the recovered continuation as a replica. */
  'recovery.join': { body: z.object({ projectId: pid }).strict(), result: hostingAnswer(done) },
} as const;
export type HostingOp = keyof typeof HOSTING_OPS;
export const HOSTING_OP_NAMES = Object.keys(HOSTING_OPS) as HostingOp[];
const HOSTING_READ_OPS: ReadonlySet<HostingOp> = new Set<HostingOp>(['hosting.status', 'recovery.inspect', 'recovery.reconcile']);
export const HOSTING_OP_DEADLINE_MS: Readonly<Record<HostingOp, number>> = Object.fromEntries(HOSTING_OP_NAMES.map((op) => [op, HOSTING_READ_OPS.has(op) ? 5_000 : op === 'hosting.move' ? 30_000 : 15_000])) as Record<HostingOp, number>;

/** What the routes read (each POST body is at most this). */
export const HOSTING_BODY_MAX = 4 * 1024;
export const hostingRouteBodies = {
  standby: z.object({ deviceId: deviceIdSchema.nullable() }).strict(),
  move: z.object({ to: deviceIdSchema }).strict(),
  empty: z.object({}).strict(),
  recover: z.object({ confirm: z.literal(true) }).strict(),
  recognise: z.object({ incarnationId: incarnationIdSchema }).strict(),
  repoint: z.object({ peerId: deviceIdSchema, addrs: addrsSchema }).strict(),
  decide: reconcileDecisionSchema,
};
