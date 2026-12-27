import { createHash } from 'node:crypto';
import { z } from 'zod/v3';
import { DEVICE_ID_RE, labelSchema, type DeviceId } from '../../../shared/collab/ids.js';
import { signedStatementSchema, type SignedStatement } from '../../../shared/collab/protocol.js';
import { IDENTITY_CODE_REVOCATIONS, IDENTITY_DELEGATION_CODE_MAX } from '../../../shared/collab/identity-api.js';
import { canonicalBytes, fromB64url, parseBoundedJson, toB64url } from '../core/bytes.js';
import { publicKeyOfDevice, publicKeyOfPerson } from '../core/identity.js';

/**
 * The two codes a person pastes between their own installations to authorise a second device (package 1D):
 *
 *   device code      LDV1-<deviceId>-<check>   shown by the installation that wants to become a device; pasted where the
 *                                              person key is. The check is six characters of a hash of the id, so a code
 *                                              cut short or mistyped is refused rather than authorising some other key
 *                                              (a peer id carries no checksum of its own).
 *   delegation code  LDG1-<base64url JSON>     given back by the installation that holds the person key: the signed
 *                                              delegation, the revocations the device needs to judge it, and the
 *                                              person's display name as a label.
 *
 * Neither carries anything private: a device id is a public key and a delegation is a signed public statement. What
 * makes a delegation count is the person's signature, checked when it is imported (service.ts), never the code's shape.
 */

const DEVICE_PREFIX = 'LDV1-', DELEGATION_PREFIX = 'LDG1-';

/** Crockford's base32 alphabet: no I, L, O or U, so a code read aloud or retyped is not misread. */
const BASE32 = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';

/**
 * A person's comparison code (fix pass, 2026-11-22): 80 bits of a hash of their public key, as four groups of four
 * characters. Every installation of the person shows the same code, so before a device imports a delegation the person
 * compares the code its preview shows with the one their own installation shows. 80 bits is far past what anyone could
 * match by making keys until one fits.
 */
export function personFingerprint(personId: string): string {
  const key = publicKeyOfPerson(personId);
  const digest = createHash('sha256').update('lattice-collab/person-fingerprint/v1\n').update(key ?? Buffer.from(personId, 'utf8')).digest();
  let bits = 0, value = 0, out = '';
  for (const byte of digest.subarray(0, 10)) {
    value = (value << 8) | byte;
    bits += 8;
    while (bits >= 5) { out += BASE32[(value >>> (bits - 5)) & 31]; bits -= 5; }
    value &= (1 << bits) - 1;
  }
  return out.match(/.{4}/g)!.join('-');
}

const deviceCheck = (deviceId: string): string => createHash('sha256').update(`lattice-collab/device-code/v1\n${deviceId}`).digest('base64url').slice(0, 6);

export const deviceCode = (deviceId: DeviceId): string => `${DEVICE_PREFIX}${deviceId}-${deviceCheck(deviceId)}`;

export type DeviceCodeRead = { ok: true; deviceId: DeviceId } | { ok: false; detail: string };

export function readDeviceCode(text: string): DeviceCodeRead {
  const code = text.trim();
  const m = /^LDV1-(12D3KooW[1-9A-HJ-NP-Za-km-z]{44})-([A-Za-z0-9_-]{6})$/.exec(code);
  if (!m) return { ok: false, detail: 'That is not a device code. Copy the whole code the other copy of Lattice Aspect shows; it starts with LDV1-.' };
  const deviceId = m[1]!;
  if (m[2] !== deviceCheck(deviceId) || !DEVICE_ID_RE.test(deviceId) || !publicKeyOfDevice(deviceId)) return { ok: false, detail: 'That device code is damaged or incomplete. Copy it again from the other copy of Lattice Aspect.' };
  return { ok: true, deviceId };
}

const delegationCodeSchema = z.object({
  v: z.literal(1),
  delegation: signedStatementSchema,
  revocations: z.array(signedStatementSchema).max(IDENTITY_CODE_REVOCATIONS),
  displayName: labelSchema.optional(),
}).strict();
export type DelegationCodeContent = z.infer<typeof delegationCodeSchema>;

export function delegationCode(content: { delegation: SignedStatement; revocations: SignedStatement[]; displayName?: string | null }): string {
  const body = delegationCodeSchema.parse({ v: 1, delegation: content.delegation, revocations: content.revocations.slice(-IDENTITY_CODE_REVOCATIONS), ...(content.displayName ? { displayName: content.displayName } : {}) });
  return `${DELEGATION_PREFIX}${toB64url(canonicalBytes(body))}`;
}

export type DelegationCodeRead = { ok: true; content: DelegationCodeContent } | { ok: false; detail: string };

/** Reads a delegation code strictly: bounded size and nesting before parsing, exact fields after. Signatures are checked by the caller. */
export function readDelegationCode(text: string): DelegationCodeRead {
  const code = text.trim();
  const bad = { ok: false as const, detail: 'That is not a delegation code. Copy the whole code your other copy of Lattice Aspect gave; it starts with LDG1-.' };
  if (!code.startsWith(DELEGATION_PREFIX) || code.length > IDENTITY_DELEGATION_CODE_MAX) return bad;
  const bytes = fromB64url(code.slice(DELEGATION_PREFIX.length));
  if (!bytes) return bad;
  const parsed = parseBoundedJson(bytes, IDENTITY_DELEGATION_CODE_MAX, 4);
  if (!parsed.ok) return bad;
  const content = delegationCodeSchema.safeParse(parsed.value);
  return content.success ? { ok: true, content: content.data } : bad;
}
