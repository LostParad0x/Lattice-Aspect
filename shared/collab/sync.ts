import { z } from 'zod/v3';
import { roleSchema, type Role } from './access.js';
import { COLLAB_LIMITS } from './limits.js';
import {
  B64URL_RE, agentRefSchema, deviceIdSchema, hashSchema, incarnationIdSchema, jsonValueSchema, labelSchema, msSchema, personIdSchema, secretSchema,
  seqSchema, sharedProjectIdSchema, tokenSchema,
  type DeviceId, type PersonId, type ScopeId, type SharedProjectId,
} from './ids.js';
import { DURABILITY_LABEL, REJECT_CODES, signedStatementSchema, type DurabilityState } from './protocol.js';
import type { AgentOffer, ExecutionGrant, Invitation, MemberStatus, ProjectLifecycle, Resource, ResourceScope } from './records.js';

/**
 * Shared projects: how two or more installations hold one project (package 2C; docs/collab/ARCHITECTURE.md, decisions 8,
 * 9, 10 and 12; BRIEF.md 5.2, 6.3 and 13.1). The wire messages between a host and its replicas, the invitation a guest
 * pastes, the states the page shows and every bound the session layer keeps. Nothing here imports a Node module, so the
 * page can read the types and labels; the codecs live in server/collab/session/.
 *
 * What never crosses the wire: the log's global sequence numbers and its hash chain. A member who cannot see part of the
 * project would learn how much happened there by counting the gaps between the sequence numbers they do see, so each
 * recipient gets its own positions instead (`pos`, counting only what was delivered to it in one subscription), cursors
 * the host has sealed so nobody can read the sequence inside them, and outcomes and snapshots without sequence numbers.
 */

/** Every bound the session layer keeps, in one place (package 2C). Reaching one has a visible, recoverable effect. */
export const SYNC_LIMITS = {
  /** How long a request waits for its answer before the caller tries again. */
  requestTimeoutMs: 10_000,
  /** A peer that has not negotiated within this after connecting is disconnected. */
  helloDeadlineMs: 10_000,
  /** Commands one peer may send: a token bucket of this rate and burst. Past it the host refuses `rate-limited`, storing nothing. */
  commandsPerSecond: 20,
  commandBurst: 60,
  /**
   * Subscriptions one peer may start: each builds a projected snapshot and sends up to a window, so they are limited
   * like commands (fix pass, 2026-11-22). Past it the host refuses `rate-limited` with a retry time.
   */
  subscribesPerSecond: 1,
  subscribeBurst: 4,
  /**
   * Signature checks the host runs for one peer (a command costs two, a subscription two), counted before any is run, so
   * a peer cannot make the host verify without limit. Past it the host refuses `rate-limited`.
   */
  signatureChecksPerSecond: 40,
  signatureChecksBurst: 80,
  /** Malformed or unauthorised messages a peer may send in `strikeWindowMs` before it is disconnected and refused for `banMs`. */
  strikesToDisconnect: 5,
  strikeWindowMs: 10 * 60_000,
  banMs: 60_000,
  /** Invitation redeem attempts from peers that are not members: per peer in a window, and from all of them per minute. */
  redeemPerPeer: 5,
  redeemPerPeerWindowMs: 10 * 60_000,
  redeemAllPerMinute: 30,
  /**
   * Redeem attempts one invitation takes from peers that are not members, over its life. Fresh peer ids cost nothing,
   * so a budget per peer alone does not bound the tries at one invitation; past this one it is refused `rate-limited`
   * and the inviter makes a new one.
   */
  redeemPerInvitation: 50,
  /**
   * Connections from peers that are not (yet) members, at once: devices still at the door (presenting) and peers that
   * proved they hold an invitation's secret, together (second fix pass, 2026-11-22).
   */
  nonMemberConnections: 16,
  /**
   * Of those, this many only a peer that proved an invitation (or a member) can take: devices still presenting share the
   * rest, and when that share is full the oldest of them is let go to make room for a newcomer, so strangers who cannot
   * prove anything never hold the door against a guest who can.
   */
  nonMemberReserved: 4,
  /**
   * Of the non-member slots, this many peers that proved an invitation never take (third fix pass, 2026-11-22): a
   * member's device the project has not seen yet, which presents its person's delegation at the door, always finds room
   * there, however many guests hold places. Each invitation holds at most one proven connection at a time.
   */
  memberDeviceReserved: 4,
  /**
   * The door's own budget of signature verifications, for all devices together, in two shares so neither kind of attempt
   * can use up the other's (third fix pass): proofs of an invitation, and members' devices presenting a delegation. An
   * attempt past its share is answered `rate-limited` with a retry time and costs nothing. The transport's connection
   * acceptance is the outer ceiling; these bound what the door itself verifies.
   */
  doorProofsPerSecond: 10,
  doorProofBurst: 20,
  doorPresentsPerSecond: 10,
  doorPresentBurst: 20,
  /**
   * A device the project does not know must prove it holds an invitation's secret, or present a delegation from an active
   * member naming it, within this after connecting, or it is disconnected. Nothing is recorded about it by its peer id.
   */
  presentingDeadlineMs: 5_000,
  /**
   * A peer that proved an invitation, or a known device that is not yet a member's authorised one, must become a member
   * (redeem, or subscribe with a delegation the project accepts) within this after connecting, or it is disconnected.
   */
  presentDeadlineMs: 30_000,
  /** Peers the host remembers strikes, bans and redeem attempts for; past it the oldest records go, and each expires anyway. */
  peerRecordsKept: 4096,
  /** Devices one person may act from in a project: those that acted and those that presented a delegation (the core's bound). */
  devicesPerPerson: COLLAB_LIMITS.devicesPerPerson,
  /** Items a replica lets the host send ahead of its acknowledgement (credit), and the most in one message. */
  deliveryWindow: 64,
  batchItems: 32,
  /** A delivery message is kept under this many bytes (a single larger item goes alone, under the frame ceiling). */
  batchBytes: 256 * 1024,
  /**
   * Items the host keeps waiting for one member. Past it the waiting items are thrown away and the member is sent a
   * fresh permitted snapshot instead: a slow member never holds an unbounded backlog on the host.
   */
  memberQueueItems: 1024,
  /** Entries in one snapshot part. */
  snapshotPartEntries: 256,
  /**
   * Entries a replica accepts in one snapshot, all fields together, before it treats the host as faulty: the most the
   * core's bounds allow (resources, scopes, members, grants, invitations and agents with their closed records kept).
   */
  snapshotEntriesMax: 130_000,
  /**
   * Bytes a replica accepts for its copy (the snapshot and the items after it, as canonical JSON), checked as snapshot
   * parts arrive and as events are applied (second fix pass, 2026-11-22). Past it, or past `snapshotEntriesMax` entries,
   * the replica stops syncing in the `too-large` state rather than grow: a hostile host cannot fill the device.
   */
  copyBytesMax: 128 * 1024 * 1024,
  /** Out-of-order items a replica holds while it waits for the gap before them to fill. */
  reorderBuffer: 128,
  /** A replica that sees no progress for this long while it waits for something resubscribes from its cursor. */
  stallMs: 5_000,
  /** A replica repeats its acknowledgement at least this often while subscribed, so a lost one cannot stall the stream. */
  ackRepeatMs: 5_000,
  /** Commands waiting to be sent, and drafts and settled commands kept, on one replica. */
  outboxPending: 1000,
  outboxSettledKept: 1000,
  /** Items a replica keeps after its snapshot before it folds them into a new local snapshot. */
  replicaItemsKept: 20_000,
  /** Events of types this build does not know that a replica carries past a fold (newest kept; the host keeps them all). */
  carriedUnknownKept: 1000,
  /** Presence: how long a reported state lasts without a refresh, and how often one device may send one. */
  presenceTtlMs: 60_000,
  presencePerSecond: 4,
  presenceBurst: 8,
  /** Devices whose presence a replica keeps, whatever the host sends. */
  presenceEntriesKept: 1024,
  /**
   * How often the host may start a new deduplication generation (see `basis` below), on its own schedule: it does so at
   * a scheduled moment only if an event every member saw happened since the last one, so the change tells nobody of
   * hidden activity. A command signed two generations ago is refused as too old.
   */
  basisGenerationMs: 24 * 3600_000,
  /** How long the host keeps a removed member's connection open so the notice reaches them, before it disconnects. */
  removeLingerMs: 2_000,
  /** Redial backoff for a replica that cannot reach its host. */
  dialBackoffMs: 1_000,
  dialBackoffMaxMs: 60_000,
  /** The brief's default invitation lifetime (BRIEF.md 5.2); an authorised inviter may choose another, up to the core's maximum. */
  invitationLifetimeMs: 15 * 60_000,
  /** A pasted invitation: at most this many characters, before anything else is looked at. */
  invitationChars: 4096,
  /** Candidate addresses and the rendezvous handle in an invitation: opaque strings, never a path or a command. */
  addresses: 8,
  addressChars: 256,
  rendezvousChars: 256,
} as const;

/** The transport channels this layer uses (2A's names; documents and blobs come with their own packages). */
export const SYNC_CHANNELS = ['control', 'events', 'presence'] as const;
export type SyncChannel = (typeof SYNC_CHANNELS)[number];

// ---------------------------------------------------------------- states the page shows

/** Where a replica stands with its project. */
export const SYNC_STATES = [
  'idle', 'connecting', 'waiting-for-host', 'verifying-invitation', 'joining', 'synchronising', 'connected', 'reconnecting',
  'invitation-expired', 'invitation-used', 'invitation-cancelled', 'invitation-refused', 'wrong-peer', 'version-incompatible',
  'access-removed', 'delegation-refused', 'floor-too-low', 'too-large', 'stopped',
  // package 7A: a recovered continuation waits for the person to recognise it; hosting moved to this very device
  'recovered', 'hosting-here',
] as const;
export type SyncState = (typeof SYNC_STATES)[number];

export const SYNC_STATE_LABEL: Record<SyncState, string> = {
  idle: 'Not started',
  connecting: 'Connecting',
  'waiting-for-host': 'Waiting for the host',
  'verifying-invitation': 'Verifying the invitation',
  joining: 'Joining',
  synchronising: 'Synchronising',
  connected: 'Connected',
  reconnecting: 'Reconnecting',
  'invitation-expired': 'Invitation expired',
  'invitation-used': 'Invitation already used',
  'invitation-cancelled': 'Invitation cancelled',
  'invitation-refused': 'Invitation not accepted',
  'wrong-peer': 'Another device answered, not the host the invitation names',
  'version-incompatible': 'Versions do not match',
  'access-removed': 'Access removed',
  'delegation-refused': 'This device needs a new delegation from its person',
  'floor-too-low': 'This device\'s delegation is older than a restore of its person\'s key: the person must issue a new one',
  'too-large': 'This project is larger than this device accepts',
  stopped: 'Stopped',
  recovered: 'This project was recovered on another device: recognise the new host to continue',
  'hosting-here': 'This device now hosts the project',
};

/** States that end the attempt: nothing is retried until the person acts (a new invitation, an update, a new delegation). */
export const FINAL_SYNC_STATES: ReadonlySet<SyncState> = new Set<SyncState>([
  'invitation-expired', 'invitation-used', 'invitation-cancelled', 'invitation-refused', 'wrong-peer', 'version-incompatible', 'access-removed',
  'delegation-refused', 'floor-too-low', 'too-large', 'stopped', 'recovered', 'hosting-here',
]);

const ACTIVE: SyncState[] = ['connecting', 'waiting-for-host', 'verifying-invitation', 'joining', 'synchronising', 'connected', 'reconnecting'];
const ENDS: SyncState[] = [...FINAL_SYNC_STATES];
/** The moves the replica's machine makes; any other is a fault in the session layer and is refused. */
export const SYNC_TRANSITIONS: Record<SyncState, readonly SyncState[]> = {
  idle: ['connecting', 'reconnecting', 'version-incompatible', 'invitation-expired', 'stopped', 'hosting-here'],
  connecting: [...ACTIVE, ...ENDS],
  'waiting-for-host': [...ACTIVE, ...ENDS],
  'verifying-invitation': [...ACTIVE, ...ENDS],
  joining: [...ACTIVE, ...ENDS],
  synchronising: [...ACTIVE, ...ENDS],
  connected: [...ACTIVE, ...ENDS],
  reconnecting: [...ACTIVE, ...ENDS],
  'invitation-expired': ['stopped'],
  'invitation-used': ['stopped'],
  'invitation-cancelled': ['stopped'],
  'invitation-refused': ['stopped'],
  // the person may try again: with other addresses, or after updating the app
  'wrong-peer': ['connecting', 'reconnecting', 'stopped'],
  'version-incompatible': ['connecting', 'reconnecting', 'stopped'],
  'access-removed': ['stopped'],
  // a new delegation from the person lets the replica try again
  'delegation-refused': ['connecting', 'reconnecting', 'stopped'],
  // the person key's holder re-issues above the floor the host reported, and the replica tries again with the same commands
  'floor-too-low': ['connecting', 'reconnecting', 'stopped'],
  // the copy reached this device's bounds: syncing stopped; the person may try again (a host that shrank, larger bounds)
  'too-large': ['connecting', 'reconnecting', 'stopped'],
  stopped: [],
  // the person recognises the recovered continuation (or points this device at another host) and it connects again
  recovered: ['connecting', 'reconnecting', 'stopped'],
  // the binding closes this replica and opens the project as its host
  'hosting-here': ['stopped'],
};
export const canMoveSync = (from: SyncState, to: SyncState): boolean => from === to || SYNC_TRANSITIONS[from].includes(to);

export interface SyncProgress {
  phase: 'snapshot' | 'events' | 'done';
  /** Items applied in this synchronisation. */
  received: number;
  /** Items to apply in all, once the host has said (null until then). */
  total: number | null;
}

/** The last thing that went wrong, with a code the page can act on and a sentence it can show. */
export interface SyncError {
  code: string;
  detail: string;
  at: number;
  /**
   * With `floor-too-low`: the revocation floor the host knows for this device's person, so the identity service can
   * issue a delegation above it (the core's `reissueAboveFloor`) and the replica try again.
   */
  floor?: number;
}

/**
 * The label of each command state as the page shows it: the core's, except `reconcile`, which here means a command
 * the host refused as too old after an earlier attempt that may have reached it (fix pass, 2026-11-22): it may already
 * be in the log, so the person is told not to redo it before checking.
 */
export const COMMAND_DURABILITY_LABEL: Record<DurabilityState, string> = {
  ...DURABILITY_LABEL,
  reconcile: 'May have been accepted: check the project before doing it again',
};

/** One of this replica's own commands, as the page shows it. Pending work is never shown as accepted. */
export interface CommandStatus {
  commandKey: string;
  type: string;
  target: { type: string; id: string };
  durability: DurabilityState;
  label: string;
  /** Why the host did not accept it (a draft), or the last refusal while it waits. */
  reason: { code: string; detail: string } | null;
  createdAt: number;
  attempts: number;
  /**
   * Package 7A, the fourth fact: true once the host said its standby holds this accepted command, false while it has
   * not, null when the host does not say (to a member who does not see every scope it would show hidden activity).
   */
  standby?: boolean | null;
}

export type DeviceConnection = 'connected' | 'away' | 'disconnected';
export interface PresenceFocus {
  scopeId: ScopeId;
  resourceId: string | null;
}
export interface MemberRow {
  personId: PersonId;
  label: string;
  role: Role;
  status: MemberStatus;
  devices: Array<{ deviceId: DeviceId; connection: DeviceConnection; focus: PresenceFocus | null }>;
}

export interface ReplicaStatus {
  role: 'replica';
  projectId: SharedProjectId;
  host: DeviceId;
  state: SyncState;
  label: string;
  progress: SyncProgress | null;
  mode: 'full' | 'read-only';
  /** What negotiation noted (an older schema on one side, a schema kept but not read). */
  notes: string[];
  members: MemberRow[];
  commands: CommandStatus[];
  pending: { saved: number; sent: number };
  drafts: number;
  lastError: SyncError | null;
}

/** `presenting`: a device the project does not know, at the door until it proves an invitation or presents a delegation. */
export type HostPeerPhase = 'presenting' | 'negotiating' | 'negotiated' | 'synchronising' | 'live' | 'removed';
export interface HostStatus {
  role: 'host';
  projectId: SharedProjectId;
  state: 'hosting' | 'read-only';
  readOnlyReason: string | null;
  members: MemberRow[];
  peers: Array<{ peer: DeviceId; personId: PersonId | null; phase: HostPeerPhase; queued: number; strikes: number }>;
  /** The most items waiting for any one member right now, the most ever, and the ceiling. */
  queues: { queued: number; maxQueued: number; ceiling: number };
  basis: number;
  /** Work the host did for peers, for the diagnostics page and the tests that bound it. */
  /**
   * `delegationsVerified` counts delegation signatures actually verified (a verified delegation is cached by its bytes,
   * so re-checking a connected member after an event costs none); `doorRefused` counts devices let go at the door
   * (no proof, a wrong proof, anything but a proof or a delegation first, or the deadline), each kept on its connection only.
   */
  /** `doorVerifications` counts the signatures the door verified (proofs and presented delegations, one each, always; third fix pass). */
  counters: { signatureChecks: number; snapshotsBuilt: number; snapshotsReused: number; rateLimited: number; strikes: number; delegationsVerified: number; doorRefused: number; doorVerifications: number };
  lastError: SyncError | null;
}

// ---------------------------------------------------------------- the invitation a guest pastes

/**
 * The invitation text's format version 3 (third fix pass, 2026-11-22). The fields are those of version 2 (a
 * twelve-digit comparison code derived with scrypt over every field); what changed is what the secret means to the
 * host: the log keeps the hash of a public key derived from it, and the guest proves the invitation at the door with
 * that key's signature (server/collab/session/invitation.ts, `invitationDoorKey`), so a version-2 invitation would be
 * refused by a version-3 host and the other way round. Versions 1 and 2 (`lsi1.`, `lsi2.`) are refused `unsupported`
 * as made by an older version.
 */
export const INVITATION_FORMAT = 3;
export const INVITATION_TEXT_PREFIX = 'lsi3.';
/** An opaque address or handle: printable ASCII, no spaces or controls. It is handed to the transport as data, nothing else. */
const opaqueString = (max: number) => z.string().min(1).max(max).regex(/^[\x21-\x7e]+$/, 'not an opaque printable string');

/**
 * What a guest needs to join (BRIEF.md 5.2): the project, who invites and from which device, the host's peer id and
 * where to reach it, the role proposed, what the guest's app must speak, when it expires, the single-use secret and the
 * comparison code both people read out loud. The code is derived from every other field and checked again when read
 * (server/collab/session/invitation.ts `invitationCode` says what it protects against and what it does not).
 */
export const invitationPayloadSchema = z.object({
  v: z.literal(INVITATION_FORMAT),
  projectId: sharedProjectIdSchema,
  projectLabel: labelSchema.optional(),
  invitationId: tokenSchema,
  secret: secretSchema,
  inviter: z.object({ personId: personIdSchema, deviceId: deviceIdSchema }).strict(),
  host: z.object({
    peerId: deviceIdSchema,
    addrs: z.array(opaqueString(SYNC_LIMITS.addressChars)).max(SYNC_LIMITS.addresses),
    rendezvous: opaqueString(SYNC_LIMITS.rendezvousChars).nullable(),
  }).strict(),
  role: roleSchema,
  protocol: z.object({ major: z.number().int().min(0).max(65_535), minor: z.number().int().min(0).max(65_535), requires: z.array(tokenSchema).max(32) }).strict(),
  expiresAt: msSchema,
  /** Twelve digits in three groups of four, read out loud and compared over another channel. */
  code: z.string().regex(/^\d{4} \d{4} \d{4}$/),
}).strict();
export type InvitationPayload = z.infer<typeof invitationPayloadSchema>;

/** Why a pasted invitation was not taken. The detail never repeats what was pasted. */
export type InvitationTextRefusal = { ok: false; code: 'malformed' | 'unsupported' | 'code-mismatch'; detail: string };

// ---------------------------------------------------------------- wire messages

const subIdSchema = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
const cursorSchema = z.string().min(4).max(2048).regex(/^[A-Za-z0-9_.-]+$/);
const posSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const codeSchema = z.string().regex(/^[a-z0-9-]{1,48}$/);
const detailText = z.string().max(COLLAB_LIMITS.detail);

export const authoritySchema = z.object({ incarnationId: incarnationIdSchema, epoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER), hostDeviceId: deviceIdSchema }).strict();
export type SyncAuthority = z.infer<typeof authoritySchema>;

/**
 * Requests a replica sends on `control`. `hello` comes first, always: anything else before a successful hello ends the
 * connection. `basis` in the answers is what replicas put in a command's `basisSeq`: a deduplication generation the host
 * advances on its own clock, never a log sequence (see docs/collab/progress/2C.md, "What is sent instead of the global sequence").
 */
export const helloSchema = z.object({ t: z.literal('hello'), projectId: sharedProjectIdSchema, offer: z.unknown() }).strict();
export const subscribeSchema = z.object({
  t: z.literal('subscribe'),
  /** Chosen by the replica, so it recognises deliveries that arrive before the answer. */
  sub: subIdSchema,
  delegation: signedStatementSchema,
  cursor: cursorSchema.nullable(),
  window: z.number().int().min(1).max(SYNC_LIMITS.deliveryWindow),
}).strict();
export const commandRequestSchema = z.object({ t: z.literal('command'), envelope: z.string().regex(B64URL_RE).min(4).max(Math.ceil(((COLLAB_LIMITS.commandBytes + 8192) * 4) / 3) + 8) }).strict();

/**
 * The door (second fix pass, 2026-11-22; the proof's construction is the third pass's). A device the project does not
 * know may send only these, in this order, before anything else: `door` (answered with a fresh challenge for this
 * connection and the step it must take), then either `prove` (it holds an invitation's secret: `key` is the public half
 * of the Ed25519 key the secret derives, 32 bytes, and `proof` that key's signature over the challenge, 64 bytes; see
 * server/collab/session/invitation.ts `invitationDoorKey`) or `present` (a delegation signed by an active member's
 * person key naming this very device). Anything else first, a wrong proof or a delegation that does not check ends the
 * connection. A device the project knows may skip the door, or ask it and be told `hello`.
 */
const nonceSchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const doorKeySchema = z.string().regex(/^[A-Za-z0-9_-]{43}$/);
const proofSchema = z.string().regex(/^[A-Za-z0-9_-]{86}$/);
export const doorSchema = z.object({ t: z.literal('door') }).strict();
export const proveSchema = z.object({ t: z.literal('prove'), invitationId: tokenSchema, key: doorKeySchema, proof: proofSchema }).strict();
export const presentSchema = z.object({ t: z.literal('present'), delegation: signedStatementSchema }).strict();
/**
 * Package 7A: which of this member's own accepted commands the host's standby already holds (the fourth fact). Asked
 * only by a negotiated member; answered with the keys it holds, and `shown: false` to a member who does not see every
 * scope (the standby's progress depends on hidden activity, so it is not told to them).
 */
export const storedAskSchema = z.object({ t: z.literal('stored'), keys: z.array(z.string().max(240)).min(1).max(64) }).strict();
export const controlRequestSchema = z.discriminatedUnion('t', [helloSchema, subscribeSchema, commandRequestSchema, doorSchema, proveSchema, presentSchema, storedAskSchema]);
export type ControlRequest = z.infer<typeof controlRequestSchema>;

/**
 * With `floor-too-low`: the person-signed revocation statement whose floor the host relies on (package 2D's fix pass). A
 * replica believes a floor only from its own person's signature on this statement, never from the host's number alone,
 * since a re-issue above it voids the person's other devices.
 */
const floorStatementSchema = signedStatementSchema;

/** A refusal's code is open-ended: a newer host may send one this build does not know, which is shown, never a crash. */
export const refusedReplySchema = z.object({ t: z.literal('refused'), code: codeSchema, detail: detailText, reconcile: z.boolean(), retryAfterMs: msSchema.optional(), floor: seqSchema.optional(), floorStatement: floorStatementSchema.optional() }).strict();
export const helloOkSchema = z.object({ t: z.literal('hello-ok'), offer: z.unknown(), authority: authoritySchema, basis: seqSchema, mode: z.enum(['full', 'read-only']) }).strict();
export const helloRefusedSchema = z.object({ t: z.literal('hello-refused'), code: z.enum(['unknown-project', 'incompatible', 'banned', 'busy']), detail: detailText, offer: z.unknown().optional() }).strict();
export const subscribedSchema = z.object({ t: z.literal('subscribed'), sub: subIdSchema, from: z.enum(['cursor', 'snapshot']), reason: codeSchema.nullable(), basis: seqSchema }).strict();

/** A command's outcome as it crosses the wire: the core's, without the log sequence it was given. */
export const wireOutcomeSchema = z.discriminatedUnion('status', [
  z.object({ status: z.literal('accepted'), commandKey: z.string().max(240), target: z.object({ type: tokenSchema, id: tokenSchema }).strict(), revision: seqSchema, duplicate: z.boolean() }).strict(),
  z.object({ status: z.literal('rejected'), commandKey: z.string().max(240), code: z.enum(REJECT_CODES), detail: detailText, duplicate: z.boolean() }).strict(),
  z.object({ status: z.literal('refused'), code: codeSchema, detail: detailText, reconcile: z.boolean(), retryAfterMs: msSchema.optional(), floor: seqSchema.optional(), floorStatement: floorStatementSchema.optional() }).strict(),
]);
export type WireOutcome = z.infer<typeof wireOutcomeSchema>;
export const outcomeReplySchema = z.object({ t: z.literal('outcome'), outcome: wireOutcomeSchema }).strict();
/** The door's answer: this connection's challenge (32 bytes, base64url) and whether to greet now or prove first. */
export const doorReplySchema = z.object({ t: z.literal('door'), nonce: nonceSchema, step: z.enum(['hello', 'present']) }).strict();
/** A proof or a delegation was taken at the door: greet next. */
export const provenReplySchema = z.object({ t: z.literal('proven') }).strict();
/** Package 7A: the answer to `stored`. */
export const storedReplySchema = z.object({ t: z.literal('stored'), keys: z.array(z.string().max(240)).max(64), shown: z.boolean() }).strict();
/**
 * Package 7A: a device that hosted this project and moved hosting away answers every request with where it went: the
 * authority its own log ends in (the next epoch and the new host) and the addresses its transfer named.
 */
export const hostMovedReplySchema = z.object({
  t: z.literal('host-moved'), projectId: sharedProjectIdSchema, authority: authoritySchema,
  host: z.object({ peerId: deviceIdSchema, addrs: z.array(z.string().min(1).max(300)).max(8) }).strict(), detail: detailText,
}).strict();
export const controlReplySchema = z.discriminatedUnion('t', [helloOkSchema, helloRefusedSchema, subscribedSchema, outcomeReplySchema, refusedReplySchema, doorReplySchema, provenReplySchema, storedReplySchema, hostMovedReplySchema]);
export type ControlReply = z.infer<typeof controlReplySchema>;

/** Notices the host sends on `control`. */
export const accessRemovedSchema = z.object({ t: z.literal('access-removed'), code: codeSchema, detail: detailText, floor: seqSchema.optional(), floorStatement: floorStatementSchema.optional() }).strict();
export const basisNoticeSchema = z.object({ t: z.literal('basis'), basis: seqSchema }).strict();
export const controlNoticeSchema = z.discriminatedUnion('t', [accessRemovedSchema, basisNoticeSchema]);
export type ControlNotice = z.infer<typeof controlNoticeSchema>;

/**
 * An event as a recipient receives it: the core's `LogEvent` without `seq`, `prevHash` and `hash` (they would show how
 * many events the recipient did not receive). Unknown fields from a newer minor are kept, never dropped.
 */
export const wireEventSchema = z.object({
  projectId: sharedProjectIdSchema,
  incarnationId: incarnationIdSchema,
  epoch: z.number().int().min(1),
  type: tokenSchema,
  commandKey: z.string().max(240).nullable(),
  commandHash: hashSchema.nullable(),
  causationId: tokenSchema.nullable(),
  actor: z.object({ personId: personIdSchema, deviceId: deviceIdSchema, agent: agentRefSchema.optional(), delegationSeq: seqSchema, delegationNotAfter: msSchema.nullable() }).strict(),
  target: z.object({ type: tokenSchema, id: tokenSchema }).strict(),
  revision: seqSchema,
  scopeId: tokenSchema,
  audience: z.string().max(40).nullable(),
  withdrawFrom: tokenSchema.nullable(),
  issuedAt: msSchema,
  payload: jsonValueSchema,
}).passthrough();
export type WireEvent = z.infer<typeof wireEventSchema>;

/** The parts of a snapshot that can be long; each is sent in parts of at most `snapshotPartEntries` entries. */
export const SNAPSHOT_FIELDS = ['members', 'scopes', 'resources', 'invitations', 'grants', 'agents'] as const;
export type SnapshotField = (typeof SNAPSHOT_FIELDS)[number];

/** A snapshot as a recipient receives it: the core's `ProjectSnapshot` without the head sequence and without the sequence each record was made at. */
export interface SyncSnapshot {
  projectId: SharedProjectId;
  name: string;
  lifecycle: ProjectLifecycle;
  authority: SyncAuthority;
  accessRevision: number;
  members: Array<{ personId: PersonId; role: Role; label: string; status: MemberStatus; devices: DeviceId[] }>;
  scopes: ResourceScope[];
  resources: Resource[];
  invitations: Array<Omit<Invitation, 'secretHash' | 'createdSeq' | 'closedSeq'>>;
  grants: Array<Omit<ExecutionGrant, 'givenSeq' | 'usedSeq'>>;
  agents: Array<Omit<AgentOffer, 'offeredSeq'>>;
  transfer: { from: PersonId; to: PersonId } | null;
}

const snapshotBaseSchema = z.object({
  projectId: sharedProjectIdSchema,
  name: z.string().max(COLLAB_LIMITS.label),
  lifecycle: z.enum(['active', 'archived', 'deleted']),
  authority: authoritySchema,
  accessRevision: seqSchema,
  transfer: z.object({ from: personIdSchema, to: personIdSchema }).strict().nullable(),
}).strict();
const entrySchema = z.record(z.string().max(64), z.unknown());

/** One item of a recipient's stream, at its position. Cursors ride on the items after which a replica may resume. */
export const wireItemSchema = z.discriminatedUnion('k', [
  z.object({ k: z.literal('snap-begin'), pos: posSchema, base: snapshotBaseSchema }).strict(),
  z.object({ k: z.literal('snap-part'), pos: posSchema, field: z.enum(SNAPSHOT_FIELDS), entries: z.array(entrySchema).max(SYNC_LIMITS.snapshotPartEntries) }).strict(),
  z.object({ k: z.literal('snap-end'), pos: posSchema, cursor: cursorSchema }).strict(),
  z.object({ k: z.literal('event'), pos: posSchema, event: wireEventSchema, redacted: z.boolean(), cursor: cursorSchema }).strict(),
  z.object({ k: z.literal('withdrawn'), pos: posSchema, target: z.object({ type: tokenSchema, id: tokenSchema }).strict(), cursor: cursorSchema }).strict(),
]);
export type WireItem = z.infer<typeof wireItemSchema>;
/** An item before the host gives it its position in one recipient's stream. */
export type UnplacedItem = WireItem extends infer T ? (T extends unknown ? Omit<T, 'pos'> : never) : never;

/** Messages on `events`: deliveries and stream notices from the host, acknowledgements from the replica. */
export const deliverSchema = z.object({ t: z.literal('deliver'), sub: subIdSchema, items: z.array(wireItemSchema).min(1).max(SYNC_LIMITS.batchItems) }).strict();
/** Once the replica has applied `pos` in this subscription it holds everything the host had for it then. */
export const syncedSchema = z.object({ t: z.literal('synced'), sub: subIdSchema, pos: seqSchema }).strict();
/** The host no longer has this subscription (it restarted, or replaced it): subscribe again. */
export const resyncSchema = z.object({ t: z.literal('resync'), sub: subIdSchema, reason: codeSchema }).strict();
export const ackSchema = z.object({ t: z.literal('ack'), sub: subIdSchema, pos: seqSchema }).strict();
export const eventsFromHostSchema = z.discriminatedUnion('t', [deliverSchema, syncedSchema, resyncSchema]);
export type EventsFromHost = z.infer<typeof eventsFromHostSchema>;

/** Presence: ephemeral, latest wins by `n`, never written to the log, projected like everything else. */
const focusSchema = z.object({ scopeId: tokenSchema, resourceId: tokenSchema.nullable() }).strict();
export const presenceUpSchema = z.object({ t: z.literal('presence'), n: seqSchema, state: z.enum(['active', 'away']), focus: focusSchema.nullable() }).strict();
export const presenceDownSchema = z.object({
  t: z.literal('presence-list'),
  entries: z.array(z.object({ personId: personIdSchema, deviceId: deviceIdSchema, n: seqSchema, state: z.enum(['active', 'away', 'disconnected']), focus: focusSchema.nullable() }).strict()).max(COLLAB_LIMITS.members * 4),
}).strict();

/** Codes the session layer refuses with, beside the core's `REFUSE_CODES`. */
export const SESSION_REFUSE_CODES = ['rate-limited', 'busy', 'stale-subscription', 'too-many-devices', 'not-negotiated', 'unknown-project', 'not-proven', 'stopped'] as const;
export type SessionRefuseCode = (typeof SESSION_REFUSE_CODES)[number];
