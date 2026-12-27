import type { Role } from '../../../shared/collab/access.js';
import { COLLAB_LIMITS } from '../../../shared/collab/limits.js';
import type { DeviceId, InvitationId, PersonId, SharedProjectId } from '../../../shared/collab/ids.js';
import { invitationTokenSchema, type InvitationToken } from '../../../shared/collab/protocol.js';
import { buf, canonicalBytes, fromB64url, hmac, parseBoundedJson, sameBytes, sha256Hex, toB64url, utf8, type RandomSource } from './bytes.js';

/**
 * Invitations (BRIEF.md 5.2, acceptance A08): the checks that need no network. An invitation is bound to its project,
 * its inviter and the role proposed, and carries a 256-bit secret. The host keeps only a hash of the secret, bound to
 * the project and the invitation, so a copied hash opens nothing elsewhere. The short comparison code both people read
 * out loud is derived from the secret; it confirms they hold the same link and is never accepted in the secret's place.
 */

const SECRET_DOMAIN = utf8('lattice-collab/invitation-secret/v1\n');
const CODE_DOMAIN = utf8('lattice-collab/invitation-code/v1\n');
const TOKEN_PREFIX = 'li1.';

/** The hash the host keeps for an invitation's secret. */
export function invitationSecretHash(projectId: SharedProjectId, invitationId: InvitationId, secret: string): string {
  return sha256Hex(SECRET_DOMAIN, utf8(`${projectId}\n${invitationId}\n`), utf8(secret));
}

/** Whether a presented secret is the invitation's, compared in constant time. */
export function secretMatches(storedHash: string, projectId: SharedProjectId, invitationId: InvitationId, secret: string): boolean {
  return sameBytes(Buffer.from(invitationSecretHash(projectId, invitationId, secret), 'hex'), Buffer.from(storedHash, 'hex'));
}

/** Six digits both people compare, bound to the project and the inviting device as well as the secret. */
export function comparisonCode(projectId: SharedProjectId, inviterDeviceId: DeviceId, secret: string): string {
  const mac = hmac(utf8(secret), CODE_DOMAIN, utf8(`${projectId}\n${inviterDeviceId}`));
  const n = buf(mac).readUInt32BE(0) % 1_000_000;
  const digits = String(n).padStart(6, '0');
  return `${digits.slice(0, 3)} ${digits.slice(3)}`;
}

export interface NewInvitation {
  invitationId: InvitationId;
  /** The credential: goes in the link, never in a log, an event or an outcome. */
  secret: string;
  comparisonCode: string;
  token: string;
  /** The payload of the `invite.create` command: the hash, not the secret. */
  payload: { invitationId: InvitationId; role: Role; secretHash: string; expiresAt: number; invitee: PersonId | null; note: string };
}

/** Makes an invitation on the inviting device: the secret, its hash for the host, the link token and the comparison code. */
export function newInvitation(input: {
  random: RandomSource; projectId: SharedProjectId; inviter: { personId: PersonId; deviceId: DeviceId }; role: Role; now: number;
  lifetimeMs: number; invitee?: PersonId | null; note?: string; projectLabel?: string; addrs?: string[];
}): NewInvitation {
  if (!(input.lifetimeMs > 0 && input.lifetimeMs <= COLLAB_LIMITS.invitationLifetimeMs)) throw new Error('an invitation lasts more than nothing and at most the longest allowed');
  const invitationId = `inv_${buf(input.random(16)).toString('hex')}`;
  const secret = toB64url(input.random(32));
  const expiresAt = input.now + input.lifetimeMs;
  const token = encodeInvitationToken({
    v: 1, projectId: input.projectId, invitationId, secret, inviter: input.inviter, expiresAt,
    ...(input.projectLabel ? { projectLabel: input.projectLabel } : {}), addrs: input.addrs ?? [],
  });
  return {
    invitationId, secret, token,
    comparisonCode: comparisonCode(input.projectId, input.inviter.deviceId, secret),
    payload: { invitationId, role: input.role, secretHash: invitationSecretHash(input.projectId, invitationId, secret), expiresAt, invitee: input.invitee ?? null, note: input.note ?? '' },
  };
}

export function encodeInvitationToken(token: InvitationToken): string {
  const text = TOKEN_PREFIX + toB64url(canonicalBytes(invitationTokenSchema.parse(token)));
  if (text.length > COLLAB_LIMITS.tokenChars) throw new Error('the invitation token is too long');
  return text;
}

export type TokenCheck = { ok: true; token: InvitationToken } | { ok: false; code: 'malformed' | 'unsupported'; detail: string };

/**
 * Reads an invitation token from a link a person pasted or clicked. Anything malformed is refused before it is used for
 * anything, with a reason that never repeats the token's contents.
 */
export function decodeInvitationToken(text: string): TokenCheck {
  if (typeof text !== 'string' || text.length > COLLAB_LIMITS.tokenChars) return { ok: false, code: 'malformed', detail: 'This invitation link is not valid.' };
  if (!text.startsWith(TOKEN_PREFIX)) return /^li\d+\./.test(text) ? { ok: false, code: 'unsupported', detail: 'This invitation was made by a newer version of Lattice Aspect.' } : { ok: false, code: 'malformed', detail: 'This invitation link is not valid.' };
  const bytes = fromB64url(text.slice(TOKEN_PREFIX.length));
  const parsed = bytes ? parseBoundedJson(bytes, COLLAB_LIMITS.tokenChars, 4) : null;
  const token = parsed?.ok ? invitationTokenSchema.safeParse(parsed.value) : null;
  if (!token?.success) return { ok: false, code: 'malformed', detail: 'This invitation link is not valid.' };
  return { ok: true, token: token.data };
}

/**
 * On the joining device, before redeeming: the peer it reached must be the inviting device the link names, and the
 * link must not have expired. The host checks expiry again with its own clock; this only spares a doomed attempt.
 */
export function checkInvitationPeer(token: InvitationToken, transportPeer: DeviceId, now: number): { ok: true } | { ok: false; code: 'wrong-peer' | 'expired'; detail: string } {
  if (transportPeer !== token.inviter.deviceId) return { ok: false, code: 'wrong-peer', detail: 'The device that answered is not the one that sent the invitation.' };
  if (now > token.expiresAt) return { ok: false, code: 'expired', detail: 'This invitation has expired; ask for a new one.' };
  return { ok: true };
}
