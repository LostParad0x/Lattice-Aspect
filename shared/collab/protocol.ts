import { z } from 'zod/v3';
import type { Capability } from './access.js';
import { COLLAB_LIMITS } from './limits.js';
import {
  B64URL_RE, agentRefSchema, commandIdSchema, deviceIdSchema, incarnationIdSchema, jsonValueSchema, labelSchema, msSchema, personIdSchema,
  secretSchema, seqSchema, sharedProjectIdSchema, signatureSchema, tokenSchema,
  type AgentRef, type DeviceId, type IncarnationId, type PersonId, type ScopeId, type SharedProjectId,
} from './ids.js';

/**
 * Shared projects: the protocol envelope of the brief's 6.3 (docs/collab/ARCHITECTURE.md, decision 10). A command is
 * encoded once to bytes and signed by the device key over exactly those bytes; the host checks it, appends an event and
 * stores the outcome with it in one write, and a retry returns that outcome. Order is the log's sequence: `issuedAt` is
 * for display and never orders anything.
 */

/** This build's protocol. A different major is refused; minors are compatible both ways (negotiate.ts). */
export const COLLAB_PROTOCOL = { major: 1, minor: 0 } as const;
export const protocolVersionSchema = z.object({ major: z.number().int().min(0).max(65_535), minor: z.number().int().min(0).max(65_535) }).strict();
export type ProtocolVersion = z.infer<typeof protocolVersionSchema>;

/** Who sends a command. The transport's authenticated peer must be `deviceId`, and the device's delegation must name `personId`. */
export const actorSchema = z.object({ personId: personIdSchema, deviceId: deviceIdSchema, agent: agentRefSchema.optional() }).strict();
export type Actor = z.infer<typeof actorSchema>;

export const targetSchema = z.object({ type: tokenSchema, id: tokenSchema, expectedRevision: seqSchema.optional() }).strict();

export const commandSchema = z.object({
  protocol: protocolVersionSchema,
  projectId: sharedProjectIdSchema,
  incarnationId: incarnationIdSchema,
  authorityEpoch: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  commandId: commandIdSchema,
  /** The command or event this one answers, if any: a causal link, never an order. */
  causationId: tokenSchema.nullable(),
  /**
   * The newest log sequence the sender had seen when it made the command. A command whose basis is below the host's
   * deduplication floor may have been accepted already and forgotten, so it is refused for reconciliation, never run as new.
   */
  basisSeq: seqSchema,
  /** The sender's clock when it made the command: shown to people, never used to order or accept anything. */
  issuedAt: msSchema,
  actor: actorSchema,
  target: targetSchema,
  type: tokenSchema,
  /** For an agent's command: the execution grant it acts under, from its device's owner. */
  grantId: tokenSchema.optional(),
  /**
   * For an agent's command: the member whose request it carries out, when that is not its owner. The host intersects
   * that member's rights with the owner's and the grant's (access.ts `effectiveAccess`).
   */
  onBehalfOf: personIdSchema.optional(),
  sourceCheckpointId: tokenSchema.optional(),
  payload: jsonValueSchema,
}).strict();
export type Command = z.infer<typeof commandSchema> & { payload: unknown };

/**
 * An event's actor: the command's, checked, with the delegation the device showed (its sequence and end), so a replica
 * replaying the log knows the same devices as the host did.
 */
export interface EventActor {
  personId: PersonId;
  deviceId: DeviceId;
  agent?: AgentRef;
  delegationSeq: number;
  delegationNotAfter: number | null;
}

/**
 * An accepted event. `hash` is SHA-256 over the canonical JSON of every other field; `prevHash` chains it to the event
 * before. `scopeId` and `audience` decide who may receive it (projection.ts); `withdrawFrom` names the scope a resource
 * left, so the people who held only that one learn it left without learning where it went.
 */
export interface LogEvent {
  seq: number;
  projectId: SharedProjectId;
  incarnationId: IncarnationId;
  epoch: number;
  type: string;
  /**
   * `<deviceId>/<commandId>#<commandHash>` (second fix pass, 2026-11-22): unique per event, so two events never share a
   * key even when an author re-signs an id beyond the replay horizon. The outcome's `commandKey` stays
   * `<deviceId>/<commandId>` (the deduplication key); never assume the two are equal.
   */
  commandKey: string | null;
  commandHash: string | null;
  causationId: string | null;
  prevHash: string | null;
  actor: EventActor;
  target: { type: string; id: string };
  revision: number;
  scopeId: ScopeId;
  audience: Capability | null;
  withdrawFrom: ScopeId | null;
  issuedAt: number;
  payload: unknown;
  /** The execution grant an agent's command was accepted under, when it used one (a one-action grant is then used up). */
  grantId?: string;
  hash: string;
}

/** The event schema, for events read back from a store or received from a host. Unknown types are kept, not refused. */
export const logEventSchema = z.object({
  seq: seqSchema.min(1),
  projectId: sharedProjectIdSchema,
  incarnationId: incarnationIdSchema,
  epoch: z.number().int().min(1),
  type: tokenSchema,
  commandKey: z.string().max(240).nullable(),
  commandHash: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  causationId: tokenSchema.nullable(),
  prevHash: z.string().regex(/^[0-9a-f]{64}$/).nullable(),
  actor: z.object({ personId: personIdSchema, deviceId: deviceIdSchema, agent: agentRefSchema.optional(), delegationSeq: seqSchema, delegationNotAfter: msSchema.nullable() }).strict(),
  target: z.object({ type: tokenSchema, id: tokenSchema }).strict(),
  revision: seqSchema,
  scopeId: tokenSchema,
  audience: z.string().max(40).nullable(),
  withdrawFrom: tokenSchema.nullable(),
  issuedAt: msSchema,
  payload: jsonValueSchema,
  grantId: tokenSchema.optional(),
  hash: z.string().regex(/^[0-9a-f]{64}$/),
}).strict();

/** Why the host refused a command it checked: stored as the outcome, so a retry gets the same answer. */
export const REJECT_CODES = [
  'invalid-payload', 'target-mismatch', 'revision-conflict', 'not-allowed', 'last-owner', 'self-promotion', 'no-change', 'exists', 'limit',
  'unknown-member', 'unknown-scope', 'scope-not-held', 'unknown-resource', 'unknown-agent', 'unknown-grant', 'unknown-invitation',
  'invitation-invalid', 'invitation-used', 'invitation-cancelled', 'invitation-expired', 'invitation-wrong-person', 'invitation-inviter-lost',
  'already-member', 'bad-expiry', 'bad-statement', 'too-many-devices', 'project-exists', 'project-closed', 'no-transfer',
] as const;
export type RejectCode = (typeof REJECT_CODES)[number];

/**
 * Why the host would not take a command at all: nothing is stored, so the command can still be sent again where and when
 * it can be checked (to the right host, after a reconnect, after reconciliation). Authentication failures are here too:
 * an outcome is never stored under a key the sender did not prove it owns.
 */
export const REFUSE_CODES = [
  'malformed', 'protocol-major', 'bad-signature', 'bad-delegation', 'wrong-peer', 'device-revoked', 'delegation-not-yet-valid', 'delegation-expired',
  'agent-mismatch', 'agent-not-offered', 'command-id-reused', 'unknown-project', 'wrong-project', 'stale-incarnation', 'stale-epoch', 'epoch-ahead',
  'not-host', 'too-old', 'basis-ahead', 'unsupported-command', 'not-member', 'read-only',
  /** The host failed while checking the command (a fault in a command type): nothing was stored, nothing changed. */
  'host-error',
  /**
   * The device's delegation is below the floor this host knows for its person (after an earlier restore). The refusal
   * carries that floor (`Refusal.floor`), so the holder of the person key can re-issue above it (identity.ts
   * `reissueAboveFloor`). It tells the person nothing they may not know: it is their own counter.
   */
  'floor-too-low',
] as const;
export type RefuseCode = (typeof REFUSE_CODES)[number];

export type CommandOutcome =
  | { status: 'accepted'; commandKey: string; seq: number; eventHash: string; target: { type: string; id: string }; revision: number }
  | { status: 'rejected'; commandKey: string; code: RejectCode; detail: string };

/** `reconcile`: the command may already be in the log; the sender reconciles from a snapshot before deciding anything. */
export interface Refusal {
  status: 'refused';
  code: RefuseCode;
  detail: string;
  reconcile: boolean;
  /** With `floor-too-low`: the floor this host knows for the person. */
  floor?: number;
}

/** A statement signed by a person key: a device delegation or a revocation. `body` is the canonical JSON, in base64url. */
export const signedStatementSchema = z.object({
  body: z.string().regex(B64URL_RE).min(4).max(Math.ceil((COLLAB_LIMITS.statementBytes * 4) / 3)),
  signature: signatureSchema,
}).strict();
export type SignedStatement = z.infer<typeof signedStatementSchema>;

/** A person signs this for each device they authorise. `seq` shares one counter with their revocations. */
export const delegationBodySchema = z.object({
  v: z.literal(1),
  kind: z.literal('device-delegation'),
  personId: personIdSchema,
  deviceId: deviceIdSchema,
  seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  notBefore: msSchema,
  notAfter: msSchema.nullable(),
  label: labelSchema.optional(),
}).strict();
export type DelegationBody = z.infer<typeof delegationBodySchema>;

/**
 * A person signs this to void delegations: every one below `floorSeq`, and those of the listed devices below this
 * statement's own `seq`. Restoring a person key from a backup issues one with a new floor, so no old device is
 * authorised by the restore alone.
 */
export const revocationBodySchema = z.object({
  v: z.literal(1),
  kind: z.literal('device-revocation'),
  personId: personIdSchema,
  seq: z.number().int().min(1).max(Number.MAX_SAFE_INTEGER),
  floorSeq: seqSchema,
  devices: z.array(deviceIdSchema).max(COLLAB_LIMITS.revokedDevicesPerStatement),
}).strict();
export type RevocationBody = z.infer<typeof revocationBodySchema>;

/** A signed command as it travels: the command's bytes, the device's signature over them and the device's delegation. */
export const envelopeWireSchema = z.object({
  v: z.literal(1),
  command: z.string().regex(B64URL_RE).min(4).max(Math.ceil((COLLAB_LIMITS.commandBytes * 4) / 3) + 4),
  signature: signatureSchema,
  delegation: signedStatementSchema,
}).strict();

/**
 * What an invitation link carries. The secret is the credential; the comparison code both sides read out loud is derived
 * from it and is never accepted in its place.
 */
export const invitationTokenSchema = z.object({
  v: z.literal(1),
  projectId: sharedProjectIdSchema,
  invitationId: tokenSchema,
  secret: secretSchema,
  inviter: z.object({ personId: personIdSchema, deviceId: deviceIdSchema }).strict(),
  expiresAt: msSchema,
  projectLabel: labelSchema.optional(),
  addrs: z.array(z.string().min(1).max(COLLAB_LIMITS.multiaddrChars)).max(COLLAB_LIMITS.multiaddrs).default([]),
}).strict();
export type InvitationToken = z.infer<typeof invitationTokenSchema>;

/** What a peer says it speaks, before anything else is exchanged (server/collab/core/negotiate.ts). */
export const protocolOfferSchema = z.object({
  protocol: protocolVersionSchema,
  /** The app's build, for diagnostics only. */
  app: z.string().max(COLLAB_LIMITS.label),
  /** Each durable schema this side writes: its version, the oldest version that can read it, and whether a peer must know it. */
  schemas: z.record(tokenSchema, z.object({ version: z.number().int().min(0).max(65_535), minReader: z.number().int().min(0).max(65_535), required: z.boolean() }).strict())
    .refine((r) => Object.keys(r).length <= 64, 'too many schemas'),
  /** Features this side supports, and features it requires the other side to support. */
  features: z.array(tokenSchema).max(128),
  requires: z.array(tokenSchema).max(128),
  bounds: z.object({
    frameBytes: z.number().int().min(1).max(64 * 1024 * 1024),
    chunkBytes: z.number().int().min(1).max(64 * 1024 * 1024),
    inFlightChunks: z.number().int().min(1).max(1024),
    bulkTransfers: z.number().int().min(1).max(1024),
  }).strict(),
}).strict();
export type ProtocolOffer = z.infer<typeof protocolOfferSchema>;

/** Where a piece of work stands, as the page shows it. Pending work is never shown as accepted. */
export const DURABILITY_STATES = ['local', 'queued', 'sent', 'accepted', 'rejected', 'reconcile'] as const;
export type DurabilityState = (typeof DURABILITY_STATES)[number];
export const DURABILITY_LABEL: Record<DurabilityState, string> = {
  local: 'Saved on this device only',
  queued: 'Waiting to send',
  sent: 'Sent, waiting for the host',
  accepted: 'Accepted by the host',
  rejected: 'Not accepted',
  reconcile: 'Needs reconciling with the host',
};

/** How this device is connected to a shared project, as the page shows it. */
export const CONNECTION_STATES = ['off', 'offline', 'connecting', 'direct', 'relayed', 'reconnecting', 'incompatible', 'stopped'] as const;
export type ConnectionState = (typeof CONNECTION_STATES)[number];
export const CONNECTION_LABEL: Record<ConnectionState, string> = {
  off: 'Sharing is off',
  offline: 'Offline',
  connecting: 'Connecting',
  direct: 'Connected directly',
  relayed: 'Connected through a relay',
  reconnecting: 'Reconnecting',
  incompatible: 'Versions do not match',
  stopped: 'Stopped',
};
