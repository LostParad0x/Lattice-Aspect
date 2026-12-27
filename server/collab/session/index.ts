/**
 * Shared projects, package 2C: host and replica synchronisation. A library with no sockets, files or timers of its own;
 * the engine binds it to 2A's peer node, 1C's store and its own tick (docs/collab/progress/2C.md).
 */
export { HostSession, MemoryHostMetaStore, type HostSessionOptions, type HostMeta, type HostMetaStore, type MemberWork } from './host.js';
export {
  ReplicaSession, MemoryReplicaStore, type ReplicaSessionOptions, type ReplicaStore, type ReplicaLoaded, type ReplicaMeta, type OutboxEntry, type CopyItem, type FloorRequest, type SessionAction,
} from './replica.js';
export { TransportError, transportCode, type SessionTransport } from './transport.js';
export { CursorSealer, SEALED_CURSOR_CHARS, type CursorBody, type SealedAnchor } from './cursor.js';
export {
  draftInvitation, encodeInvitationText, parseInvitationText, invitationCode, checkInvitationHost, checkInvitationUsable, proveInvitation, invitationDoorKey, invitationRedeemSecret, checkInvitationProof,
  INVITATION_CLOCK_TOLERANCE_MS, type InvitationDraft, type InvitationCheck,
} from './invitation.js';
export { applyItem, buildView, normaliseView } from './view.js';
export { toWireEvent, toWireSnapshot, toWireOutcome, snapshotItems, assembleSnapshot } from './wire.js';
export { buildCommand, type LocalIdentity } from './local.js';
export { syncLimits, type SyncLimits } from './limits.js';
