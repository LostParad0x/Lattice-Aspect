import { z } from 'zod/v3';
import { capabilitySchema, executionActionSchema, type Capability, type ExecutionAction, type ProjectPolicy, type Role } from './access.js';
import { COLLAB_LIMITS } from './limits.js';
import {
  localAgentIdSchema, personIdSchema, tokenSchema,
  type AgentRef, type DeviceId, type GrantId, type IncarnationId, type InvitationId, type LocalAgentId, type PersonId, type ResourceId, type ScopeId, type SharedProjectId,
} from './ids.js';

/**
 * Shared projects: the stable records of the brief's 6.2 that the core keeps (membership, devices, scopes, grants,
 * invitations, host authority) and the project state the log's state machine holds. Later packages keep their own
 * records under `ProjectState.ext`, each under its own name.
 */

export type MemberStatus = 'active' | 'removed' | 'left';

export interface Membership {
  personId: PersonId;
  role: Role;
  /** A label the person chose; never used to authorise anything. */
  label: string;
  status: MemberStatus;
  /** Capabilities given beyond the role (MEMBER_GRANTS in access.ts). */
  grants: Capability[];
  /** The sequence of the event that made this person a member (the latest one, after a return). */
  joinedSeq: number;
  /**
   * Goes up whenever what this person may receive changes (role, member grants, which scopes they hold, whether they are
   * a member). A sync cursor made under an older revision is refused, and the person gets a fresh permitted snapshot.
   */
  accessRevision: number;
  /** What the revision was worked out from, kept so the next change can be told apart from no change. */
  accessFingerprint: string;
}

/** One person's override in a scope: content capabilities added or taken away for the resources in it. */
export interface ScopeOverride {
  personId: PersonId;
  add: Capability[];
  remove: Capability[];
  /** The part of `remove` an owner set: only an owner can lift it (second fix pass, 2026-11-22). Kept by the host. */
  ownerRemoved?: Capability[];
}
export const scopeOverrideSchema = z.object({
  personId: personIdSchema,
  add: z.array(capabilitySchema).max(16),
  remove: z.array(capabilitySchema).max(16),
}).strict();

/**
 * An access scope. Every resource, event and snapshot entry belongs to one. A restricted scope is held only by the people
 * it lists and by owners (an owner holds every scope, so there is always someone who can host and recover the whole
 * project). Differently protected material lives in different scopes, never in one scope with parts hidden by the page.
 */
export interface ResourceScope {
  id: ScopeId;
  label: string;
  restricted: boolean;
  overrides: ScopeOverride[];
  /**
   * An owner made it restricted: only an owner can unrestrict it or list someone new in it (second fix pass,
   * 2026-11-22). Kept by the host.
   */
  ownerRestricted?: boolean;
}

/** A resource the project knows by name: a document, a file, an artifact. Its name is visible only inside its scope. */
export interface Resource {
  id: ResourceId;
  kind: string;
  name: string;
  scopeId: ScopeId;
}

export type GrantDuration = { kind: 'once'; actionKey: string } | { kind: 'session'; sessionId: string } | { kind: 'membership' };
export const grantDurationSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('once'), actionKey: tokenSchema }).strict(),
  z.object({ kind: z.literal('session'), sessionId: tokenSchema }).strict(),
  z.object({ kind: z.literal('membership') }).strict(),
]);
export type GrantGrantee = { kind: 'person'; personId: PersonId } | { kind: 'members' };
export const grantGranteeSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('person'), personId: personIdSchema }).strict(),
  z.object({ kind: z.literal('members') }).strict(),
]);

/**
 * What a device's owner allows other members' requests to make that device do: which offered agents, which actions,
 * which scopes, for whom, and for how long (one action, one session or the membership). Signed by the device itself.
 */
export interface ExecutionGrant {
  id: GrantId;
  deviceId: DeviceId;
  grantedBy: PersonId;
  grantee: GrantGrantee;
  /** 'all': every agent the device offers while the grant lasts. */
  agents: 'all' | LocalAgentId[];
  actions: ExecutionAction[];
  scopes: ScopeId[];
  duration: GrantDuration;
  /** The host's clock; null lasts until revoked. */
  expiresAt: number | null;
  revoked: boolean;
  givenSeq: number;
  /**
   * A one-action grant is used up by the first accepted command under it: that event's command key and sequence.
   * A session grant lasts until its owner ends the session (`session.end`) or revokes it.
   */
  usedBy?: string | null;
  usedSeq?: number | null;
}
export const grantAgentsSchema = z.union([z.literal('all'), z.array(localAgentIdSchema).min(1).max(COLLAB_LIMITS.agentsPerGrant)]);
export const grantActionsSchema = z.array(executionActionSchema).min(1).max(COLLAB_LIMITS.actionsPerGrant);

/** An agent a device offers to the project. Offering is not a grant: running it for someone else still needs one. */
export interface AgentOffer {
  ref: AgentRef;
  label: string;
  runtime: string;
  withdrawn: boolean;
  offeredSeq: number;
}

/** A device the project has seen act, with the newest delegation it showed. */
export interface DeviceRecord {
  deviceId: DeviceId;
  personId: PersonId;
  delegationSeq: number;
  /** The newest delegation's end; null lasts until revoked. */
  notAfter: number | null;
  label: string | null;
  firstSeq: number;
  lastSeq: number;
}

/**
 * A person's revocations, merged. A delegation is void when its sequence is below `floorSeq`, or when it names a device
 * listed here and its sequence is below that device's entry. Merging takes maxima, so the result is the same in any order
 * and an old statement replayed later changes nothing.
 */
export interface RevocationState {
  floorSeq: number;
  devices: Record<DeviceId, number>;
}

export type InvitationStatus = 'open' | 'redeemed' | 'cancelled';
export interface Invitation {
  id: InvitationId;
  role: Role;
  inviter: { personId: PersonId; deviceId: DeviceId };
  /** SHA-256 over the project, the invitation and its secret; the secret itself is never stored or logged. */
  secretHash: string;
  expiresAt: number;
  /** When set, only this person can redeem it. */
  invitee: PersonId | null;
  note: string;
  status: InvitationStatus;
  redeemedBy: PersonId | null;
  createdSeq: number;
  closedSeq: number | null;
}

export interface OwnershipTransfer {
  from: PersonId;
  to: PersonId;
  offeredSeq: number;
}

/** Who holds the authoritative log, in which lineage and epoch. Only commands naming the current pair are accepted. */
export interface HostAuthority {
  incarnationId: IncarnationId;
  epoch: number;
  hostDeviceId: DeviceId;
  checkpoint: { seq: number; hash: string } | null;
}

export type ProjectLifecycle = 'active' | 'archived' | 'deleted';

/** What effective access is worked out from. */
export interface AccessState {
  members: Record<PersonId, Membership>;
  scopes: Record<ScopeId, ResourceScope>;
  grants: Record<GrantId, ExecutionGrant>;
  agents: Record<string, AgentOffer>;
  devices: Record<DeviceId, DeviceRecord>;
  revocations: Record<PersonId, RevocationState>;
  policy: ProjectPolicy;
}

/**
 * Bumped when ProjectState's shape changes; a snapshot of another version is ignored and the log is replayed instead.
 * 2 (fix pass, 2026-11-22): `recentCommands`. 3 (second fix pass): grants record their use, scopes who restricted
 * them, `recentCommands` is keyed by the deduplication key and pruned in steps, and pruned targets leave no revision.
 */
export const PROJECT_STATE_VERSION = 3;

export interface ProjectState extends AccessState {
  version: number;
  projectId: SharedProjectId;
  name: string;
  lifecycle: ProjectLifecycle;
  authority: HostAuthority;
  head: { seq: number; hash: string | null };
  /** Every live target's current revision, by `targetKey`; a pruned target's entry goes with it, so the map is bounded. */
  revisions: Record<string, number>;
  /**
   * Accepted commands of the last `COLLAB_LIMITS.replayHorizonEvents` events, by command key: the content hash and the
   * event's sequence. Kept in the state (so snapshots and compaction keep it) to refuse an id reused with other bytes.
   */
  recentCommands: Record<string, { hash: string; seq: number }>;
  resources: Record<ResourceId, Resource>;
  invitations: Record<InvitationId, Invitation>;
  transfer: OwnershipTransfer | null;
  /** Event types this build does not know, met while replaying: they are kept, and the log opens read-only. */
  unknownTypes: string[];
  /** State later packages' command types keep, each under its own name. */
  ext: Record<string, unknown>;
}

/** What one recipient may have of the project's state (server/collab/core/projection.ts). */
export interface ProjectSnapshot {
  projectId: SharedProjectId;
  name: string;
  lifecycle: ProjectLifecycle;
  authority: { incarnationId: IncarnationId; epoch: number; hostDeviceId: DeviceId };
  headSeq: number;
  accessRevision: number;
  members: Array<{ personId: PersonId; role: Role; label: string; status: MemberStatus; devices: DeviceId[] }>;
  scopes: ResourceScope[];
  resources: Resource[];
  invitations: Array<Omit<Invitation, 'secretHash'>>;
  grants: ExecutionGrant[];
  agents: AgentOffer[];
  transfer: OwnershipTransfer | null;
}
