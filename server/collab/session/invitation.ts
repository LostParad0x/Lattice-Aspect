import type { Role } from '../../../shared/collab/access.js';
import { COLLAB_LIMITS } from '../../../shared/collab/limits.js';
import type { DeviceId, InvitationId, PersonId, SharedProjectId } from '../../../shared/collab/ids.js';
import { COLLAB_PROTOCOL } from '../../../shared/collab/protocol.js';
import { INVITATION_FORMAT, INVITATION_TEXT_PREFIX, SYNC_LIMITS, invitationPayloadSchema, type InvitationPayload, type InvitationTextRefusal } from '../../../shared/collab/sync.js';
import { createPublicKey, hkdfSync, scryptSync, verify } from 'node:crypto';
import { buf, canonicalBytes, concat, fromB64url, parseBoundedJson, sameBytes, sha256Hex, toB64url, utf8, type RandomSource } from '../core/bytes.js';
import { personKeyFromSeed, signBytes } from '../core/identity.js';
import { invitationSecretHash, newInvitation, type NewInvitation } from '../core/invitations.js';

/**
 * The invitation a guest pastes or opens (BRIEF.md 5.2, acceptance A08). The core makes the secret and the invitation's
 * id (server/collab/core/invitations.ts); this adds what joining over the network needs (the host's peer id and where
 * to reach it, the role, the protocol the guest must speak), a compact text form, its own comparison code, and (format
 * 3) the door key derived from the secret, whose public half is what the log keeps the hash of and what a redeem carries.
 *
 * Reading one is reading hostile input: a bounded length first, a fixed prefix, strict base64url, a bounded JSON parse,
 * a strict schema, a bounded expiry, then the comparison code worked out again from every field. It never throws, never
 * repeats what was pasted in its reasons, and its addresses and rendezvous handle are opaque strings handed to the
 * transport as data.
 */

/**
 * The comparison code's derivation, fixed by the format version and never read from the text: scrypt with N = 2^15,
 * r = 8, p = 1 (32 MiB, about 45 ms on the PC this was measured on, 2026-11-22), over the canonical JSON of every field
 * of the invitation but the code (the format number `v` included), salted with this domain (`v3` since format 3).
 */
export const INVITATION_CODE_SALT = utf8('lattice-collab/invitation-code/v3\n');
export const INVITATION_CODE_SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;
export const INVITATION_CODE_DIGITS = 12;
const CODE_SALT = INVITATION_CODE_SALT;
const CODE_SCRYPT = INVITATION_CODE_SCRYPT;
const CODE_DIGITS = INVITATION_CODE_DIGITS;
/** A few recent derivations, so reading the same text twice does not pay twice. */
const codeCache = new Map<string, string>();

/**
 * The twelve digits both people read out loud and compare, derived from every other field of the invitation (fix pass,
 * 2026-11-22; version 1's six digits from an HMAC could be ground in seconds).
 *
 * What it protects against: someone who sees the text on its way and changes it (to send the guest to their own device
 * as the host, say) before it reaches the guest. The text carries the secret, so such a person can work out the code
 * of any text they like; what they cannot do is find a changed text whose code equals the original one, because each
 * try costs one scrypt derivation (about 45 ms, 32 MiB each) and there are 10^12 codes: about 1,400 years of one core's
 * work on average for one invitation, and over a year on a thousand cores, against an invitation that lives 15 minutes
 * by default and 30 days at most (ten digits would have been five days on a thousand cores, inside that). Every field is
 * covered, so there is no
 * field to change for free, and a reader refuses an expiry beyond the longest lifetime an inviter may set.
 *
 * What it does not protect against: anything, if the two people do not compare the code over another channel (out
 * loud, in person, on a call they trust). Someone who has the text can always redeem it first, and a guest who never
 * compares codes would join whichever host a changed text names. The secret is the credential; the code only lets two
 * people confirm they hold the same invitation. The guest also never sends anything to a peer whose transport-
 * authenticated id is not the host the text names (`checkInvitationHost`).
 */
export function invitationCode(payload: Omit<InvitationPayload, 'code'>): string {
  const { code: _ignored, ...fields } = payload as InvitationPayload;
  const input = canonicalBytes(fields);
  const key = sha256Hex(input);
  const known = codeCache.get(key);
  if (known) return known;
  const bytes = scryptSync(buf(input), buf(CODE_SALT), 8, CODE_SCRYPT);
  const n = bytes.readBigUInt64BE(0) % 10n ** BigInt(CODE_DIGITS);
  const digits = n.toString().padStart(CODE_DIGITS, '0');
  const code = `${digits.slice(0, 4)} ${digits.slice(4, 8)} ${digits.slice(8)}`;
  codeCache.set(key, code);
  if (codeCache.size > 16) codeCache.delete(codeCache.keys().next().value!);
  return code;
}

export interface InvitationDraft {
  invitation: NewInvitation;
  payload: InvitationPayload;
  text: string;
}

/**
 * Makes an invitation on the inviting device: the core's secret and `invite.create` payload, and the guest's text.
 * Since format 3 the payload's `secretHash` is the core's hash of the invitation's redeem secret (the public half of its
 * door key, `invitationRedeemSecret`), not of the secret in the text: nothing in the log, or in the host's state, can
 * then make a door proof (third fix pass, item 2).
 */
export function draftInvitation(input: {
  random: RandomSource; projectId: SharedProjectId; projectLabel?: string; inviter: { personId: PersonId; deviceId: DeviceId };
  host: { peerId: DeviceId; addrs?: string[]; rendezvous?: string | null }; role: Role; now: number; lifetimeMs?: number;
  invitee?: PersonId | null; note?: string; requires?: string[];
}): InvitationDraft {
  const made = newInvitation({
    random: input.random, projectId: input.projectId, inviter: input.inviter, role: input.role, now: input.now,
    lifetimeMs: input.lifetimeMs ?? SYNC_LIMITS.invitationLifetimeMs, invitee: input.invitee ?? null, note: input.note ?? '',
  });
  const redeem = invitationRedeemSecret({ projectId: input.projectId, invitationId: made.invitationId, secret: made.secret });
  const invitation: NewInvitation = { ...made, payload: { ...made.payload, secretHash: invitationSecretHash(input.projectId, made.invitationId, redeem) } };
  const unsigned: Omit<InvitationPayload, 'code'> = {
    v: INVITATION_FORMAT, projectId: input.projectId, ...(input.projectLabel ? { projectLabel: input.projectLabel } : {}),
    invitationId: invitation.invitationId, secret: invitation.secret, inviter: input.inviter,
    host: { peerId: input.host.peerId, addrs: input.host.addrs ?? [], rendezvous: input.host.rendezvous ?? null },
    role: input.role, protocol: { major: COLLAB_PROTOCOL.major, minor: COLLAB_PROTOCOL.minor, requires: input.requires ?? ['envelope.v1'] },
    expiresAt: invitation.payload.expiresAt,
  };
  const payload: InvitationPayload = invitationPayloadSchema.parse({ ...unsigned, code: invitationCode(unsigned) });
  return { invitation, payload, text: encodeInvitationText(payload) };
}

export function encodeInvitationText(payload: InvitationPayload): string {
  const text = INVITATION_TEXT_PREFIX + toB64url(canonicalBytes(invitationPayloadSchema.parse(payload)));
  if (text.length > SYNC_LIMITS.invitationChars) throw new Error('the invitation text is too long');
  return text;
}

const MALFORMED: InvitationTextRefusal = { ok: false, code: 'malformed', detail: 'This is not a valid Lattice Aspect invitation.' };

/**
 * How far behind the inviter's clock a reader's may be when it checks that an invitation lasts no longer than any can
 * (second fix pass, 2026-11-22): a guest whose clock was six minutes slow was refused a 30-day invitation as malformed.
 * Ten minutes, twice the core's skew allowance; the host still decides expiry by its own clock.
 */
export const INVITATION_CLOCK_TOLERANCE_MS = 10 * 60_000;

// ---------------------------------------------------------------- the guest's proof at the door

/**
 * The door's construction (third fix pass, 2026-11-22, item 2). The second pass keyed an HMAC proof by a key derived
 * from the secret's hash, which the host keeps and which every member who manages membership receives in the
 * `invite.create` event: anyone holding that hash, including a manager removed since, could make proofs. Now:
 *
 * - From the invitation's secret S (the 32 random bytes in the text, which only the guest and the inviter ever hold)
 *   HKDF-SHA-256 derives an Ed25519 seed, bound to the project and the invitation: `invitationDoorKey`. Its public key
 *   P is the invitation's redeem secret: the `secret` its `invite.redeem` carries (`invitationRedeemSecret`).
 * - The log, and so the host's state, keeps only the core's hash of P (`invite.create`'s `secretHash`), so the core's
 *   own check of a redeem is unchanged.
 * - At the door the guest sends P and an Ed25519 signature by its private key over the host's fresh challenge for this
 *   connection, the project, the invitation and both peer ids. The host checks that the hash of P is the one it keeps,
 *   and the signature with P: one SHA-256 and one signature verification, for a known invitation and an unknown one
 *   alike (an unknown one is compared with a stand-in hash, and its signature is verified all the same).
 *
 * Why that is sound: making a proof needs the private key, which only S gives (HKDF is a one-way function of S). The
 * hash in the log gives neither P (SHA-256 is preimage resistant) nor the private key; P itself, which the host learns
 * from proofs and redeems, still gives no private key, and a signature over one challenge does not verify over another
 * (Ed25519 is unforgeable under chosen messages), and each connection's challenge is fresh and names both peers, so a
 * proof cannot be replayed on another connection or by another device. Nothing a member can read lets them prove.
 */
const DOOR_KEY_SALT = utf8('lattice-collab/invitation-door-key/v3\n');
const DOOR_PROOF_DOMAIN = 'lattice-collab/invitation-door-proof/v3\n';
/** What the hash of a presented key is compared with when the invitation is unknown: no key hashes to it in practice. */
const NO_INVITATION_HASH = new Uint8Array(32);

/** An invitation's door key pair, from its secret alone (see above). */
export function invitationDoorKey(input: { projectId: string; invitationId: string; secret: string }): { seed: Uint8Array; publicKey: Uint8Array } {
  const ikm = fromB64url(input.secret) ?? utf8(input.secret);
  const seed = new Uint8Array(hkdfSync('sha256', buf(ikm), buf(DOOR_KEY_SALT), buf(utf8(`${input.projectId}\n${input.invitationId}`)), 32));
  return { seed, publicKey: personKeyFromSeed(seed).publicKey };
}

/** The `secret` an invitation's `invite.redeem` carries, and whose hash the log keeps: the public half of its door key. */
export function invitationRedeemSecret(input: { projectId: string; invitationId: string; secret: string }): string {
  return toB64url(invitationDoorKey(input).publicKey);
}

/** What a door proof signs: the project, the invitation, the host's and the guest's peer ids, then the challenge. */
function doorTranscript(input: { projectId: string; invitationId: string; host: string; guest: string; nonce: string }): Uint8Array {
  return concat(utf8(`${input.projectId}\n${input.invitationId}\n${input.host}\n${input.guest}\n`), fromB64url(input.nonce) ?? new Uint8Array());
}

/** The guest's side: the door key's public half and its signature over this connection's challenge, both base64url. */
export function proveInvitation(payload: InvitationPayload, input: { host: string; guest: string; nonce: string }): { key: string; proof: string } {
  const key = invitationDoorKey(payload);
  const message = doorTranscript({ projectId: payload.projectId, invitationId: payload.invitationId, ...input });
  return { key: toB64url(key.publicKey), proof: toB64url(signBytes(key.seed, DOOR_PROOF_DOMAIN, message)) };
}

/**
 * An Ed25519 verification on its own key object, never the core's cache of public keys: keys presented at the door are
 * a stranger's to choose, and must not push members' keys out of that cache.
 */
function verifyDoorSignature(publicKey: Uint8Array | null, message: Uint8Array, signature: Uint8Array | null): boolean {
  try {
    if (!publicKey || publicKey.byteLength !== 32 || !signature || signature.byteLength !== 64) return false;
    const key = createPublicKey({ key: { kty: 'OKP', crv: 'Ed25519', x: toB64url(publicKey) }, format: 'jwk' });
    return verify(null, Buffer.concat([Buffer.from(DOOR_PROOF_DOMAIN, 'utf8'), buf(message)]), key, buf(signature));
  } catch {
    return false;
  }
}

/**
 * The host's side: whether a door proof is right. `storedHash` is the hash the log keeps for the invitation, null for
 * an unknown one. It always computes one SHA-256 and verifies one signature, and compares in constant time, so a known
 * invitation and an unknown one cost the same (item 8).
 */
export function checkInvitationProof(input: { storedHash: string | null; projectId: string; invitationId: string; host: string; guest: string; nonce: string; key: string; proof: string }): boolean {
  const presented = Buffer.from(invitationSecretHash(input.projectId as SharedProjectId, input.invitationId as InvitationId, input.key), 'hex');
  const stored = input.storedHash && /^[0-9a-f]{64}$/.test(input.storedHash) ? new Uint8Array(Buffer.from(input.storedHash, 'hex')) : NO_INVITATION_HASH;
  const hashOk = sameBytes(new Uint8Array(presented), stored);
  const signed = verifyDoorSignature(fromB64url(input.key), doorTranscript(input), fromB64url(input.proof));
  return hashOk && signed && stored !== NO_INVITATION_HASH;
}

/**
 * Reads pasted invitation text, at `now` by this device's clock. Whitespace around it is ignored (a paste often carries
 * some); nothing else is forgiven. The cheap checks come first, so only a text in its strict shape costs a derivation.
 */
export function parseInvitationText(input: unknown, now: number): { ok: true; payload: InvitationPayload } | InvitationTextRefusal {
  try {
    if (typeof input !== 'string' || input.length > SYNC_LIMITS.invitationChars + 64) return MALFORMED;
    const text = input.trim();
    if (text.length > SYNC_LIMITS.invitationChars) return MALFORMED;
    if (!text.startsWith(INVITATION_TEXT_PREFIX)) {
      const version = /^lsi(\d{1,3})\./.exec(text);
      if (!version) return MALFORMED;
      return Number(version[1]) > INVITATION_FORMAT
        ? { ok: false, code: 'unsupported', detail: 'This invitation was made by a newer version of Lattice Aspect; update the app to join.' }
        : { ok: false, code: 'unsupported', detail: 'This invitation was made by an older version of Lattice Aspect; ask for a new one.' };
    }
    const bytes = fromB64url(text.slice(INVITATION_TEXT_PREFIX.length));
    if (!bytes) return MALFORMED;
    const parsed = parseBoundedJson(bytes, SYNC_LIMITS.invitationChars, 4);
    if (!parsed.ok) return MALFORMED;
    const shaped = invitationPayloadSchema.safeParse(parsed.value);
    if (!shaped.success) return MALFORMED;
    const payload = shaped.data;
    if (!Number.isSafeInteger(now)) return MALFORMED;
    // no invitation lasts longer than an inviter may set: a later expiry is a field changed on the way, not slack. The
    // reader's clock may be behind the inviter's by up to the stated tolerance; the reason says what was wrong, not
    // that the text was unreadable (the code stays `malformed`, which callers already map)
    if (payload.expiresAt > now + COLLAB_LIMITS.invitationLifetimeMs + INVITATION_CLOCK_TOLERANCE_MS) {
      return { ok: false, code: 'malformed', detail: 'This invitation expires too far ahead: more than 30 days from now by this device\'s clock. Check this device\'s clock, or ask for a new invitation.' };
    }
    // the code is derived from every other field: one that does not match was changed or mistyped
    const expected = invitationCode(payload);
    if (!sameBytes(utf8(expected), utf8(payload.code))) return { ok: false, code: 'code-mismatch', detail: 'This invitation was changed after it was made; ask for a new one.' };
    return { ok: true, payload };
  } catch {
    return MALFORMED;
  }
}

export type InvitationCheck =
  | { ok: true }
  | { ok: false; code: 'wrong-peer' | 'expired' | 'version-incompatible'; detail: string };

/**
 * On the guest, before anything is sent: the peer the transport authenticated must be the host the invitation names,
 * and the invitation must not have expired by this device's clock, allowing for the skew between machines (the host
 * decides by its own clock; this only spares an attempt that cannot work).
 */
export function checkInvitationHost(payload: InvitationPayload, transportPeer: DeviceId, now: number): InvitationCheck {
  if (transportPeer !== payload.host.peerId) return { ok: false, code: 'wrong-peer', detail: 'The device that answered is not the host this invitation names. Nothing was sent to it.' };
  return checkInvitationUsable(payload, now);
}

/** What can be checked before connecting at all: the protocol the invitation requires and its expiry. */
export function checkInvitationUsable(payload: InvitationPayload, now: number): InvitationCheck {
  if (payload.protocol.major !== COLLAB_PROTOCOL.major) {
    const update = payload.protocol.major > COLLAB_PROTOCOL.major ? 'Update this app to join.' : 'The host runs an older version; it needs updating first.';
    return { ok: false, code: 'version-incompatible', detail: `The project speaks protocol ${payload.protocol.major}; this app speaks ${COLLAB_PROTOCOL.major}. ${update}` };
  }
  if (now - COLLAB_LIMITS.clockSkewMs > payload.expiresAt) return { ok: false, code: 'expired', detail: 'This invitation has expired; ask for a new one.' };
  return { ok: true };
}
