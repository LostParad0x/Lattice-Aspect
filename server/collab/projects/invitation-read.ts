import { scrypt } from 'node:crypto';
import { COLLAB_LIMITS } from '../../../shared/collab/limits.js';
import { INVITATION_FORMAT, INVITATION_TEXT_PREFIX, SYNC_LIMITS, invitationPayloadSchema, type InvitationPayload, type InvitationTextRefusal } from '../../../shared/collab/sync.js';
import { buf, canonicalBytes, fromB64url, parseBoundedJson, sameBytes, sha256Hex, utf8 } from '../core/bytes.js';
import { INVITATION_CLOCK_TOLERANCE_MS, INVITATION_CODE_DIGITS, INVITATION_CODE_SALT, INVITATION_CODE_SCRYPT } from '../session/invitation.js';

/**
 * Reading a pasted invitation in the service without blocking it (the first review, item D). Package 2C's
 * `parseInvitationText` works the comparison code out with `scryptSync` (32 MiB, about 45 ms), on the thread that runs
 * the whole service, which in the installed app is the window's main process. This reads the same text the same way,
 * in the same order and with the same answers, but derives the code with the asynchronous `scrypt`, on Node's worker
 * pool, so the service keeps answering while it runs. The service's routes also limit how often it is asked.
 *
 * The derivation's parameters are package 2C's, repeated here because that file exports only the synchronous function;
 * `__tests__/review.test.ts` checks that both give the same code and the same answer for the same texts, so a change on
 * either side fails there.
 */

// the derivation's constants are the session layer's own, so a format change there cannot leave this copy behind
const CODE_SALT = INVITATION_CODE_SALT;
const CODE_SCRYPT = INVITATION_CODE_SCRYPT;
const CODE_DIGITS = INVITATION_CODE_DIGITS;
const codeCache = new Map<string, string>();

const MALFORMED: InvitationTextRefusal = { ok: false, code: 'malformed', detail: 'This is not a valid Lattice Aspect invitation.' };

/** The twelve-digit comparison code, as package 2C's `invitationCode` gives it, worked out off the service's thread. */
export function invitationCodeAsync(payload: Omit<InvitationPayload, 'code'>): Promise<string> {
  const { code: _ignored, ...fields } = payload as InvitationPayload;
  const input = canonicalBytes(fields);
  const key = sha256Hex(input);
  const known = codeCache.get(key);
  if (known) return Promise.resolve(known);
  return new Promise((resolve, reject) => {
    scrypt(buf(input), buf(CODE_SALT), 8, CODE_SCRYPT, (error, bytes) => {
      if (error) { reject(error); return; }
      const n = bytes.readBigUInt64BE(0) % 10n ** BigInt(CODE_DIGITS);
      const digits = n.toString().padStart(CODE_DIGITS, '0');
      const code = `${digits.slice(0, 4)} ${digits.slice(4, 8)} ${digits.slice(8)}`;
      codeCache.set(key, code);
      if (codeCache.size > 16) codeCache.delete(codeCache.keys().next().value!);
      resolve(code);
    });
  });
}

/**
 * The invitation's fields without checking its code (no derivation): for a text the engine itself just made, whose
 * addresses the service reads back. Null for anything that is not one in its strict shape.
 */
export function decodeInvitation(input: unknown): InvitationPayload | null {
  if (typeof input !== 'string' || input.length > SYNC_LIMITS.invitationChars + 64) return null;
  const text = input.trim();
  if (text.length > SYNC_LIMITS.invitationChars || !text.startsWith(INVITATION_TEXT_PREFIX)) return null;
  const bytes = fromB64url(text.slice(INVITATION_TEXT_PREFIX.length));
  if (!bytes) return null;
  const parsed = parseBoundedJson(bytes, SYNC_LIMITS.invitationChars, 4);
  if (!parsed.ok) return null;
  const shaped = invitationPayloadSchema.safeParse(parsed.value);
  return shaped.success ? shaped.data : null;
}

/**
 * The comparison code could not be worked out just now (the key derivation, async scrypt with 32 MiB, failed). That
 * says nothing about the text, so it is not called a bad invitation (2026-11-26).
 */
export type InvitationCheckBusy = { ok: false; code: 'busy'; detail: string };
export const INVITATION_CHECK_BUSY: InvitationCheckBusy = { ok: false, code: 'busy', detail: 'This invitation could not be checked just now. Nothing was changed. Try again in a moment.' };

/**
 * package 2C's `parseInvitationText`, step for step, with the code derived asynchronously. Never throws. A failed
 * derivation is `busy`, never `malformed`. `derive` is for tests only (a derivation that fails).
 */
export async function readInvitationText(input: unknown, now: number, derive: typeof invitationCodeAsync = invitationCodeAsync): Promise<{ ok: true; payload: InvitationPayload } | InvitationTextRefusal | InvitationCheckBusy> {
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
    const payload = decodeInvitation(text);
    if (!payload || !Number.isSafeInteger(now)) return MALFORMED;
    if (payload.expiresAt > now + COLLAB_LIMITS.invitationLifetimeMs + INVITATION_CLOCK_TOLERANCE_MS) {
      return { ok: false, code: 'malformed', detail: 'This invitation expires too far ahead: more than 30 days from now by this device\'s clock. Check this device\'s clock, or ask for a new invitation.' };
    }
    let expected: string;
    try { expected = await derive(payload); } catch { return INVITATION_CHECK_BUSY; }
    if (!sameBytes(utf8(expected), utf8(payload.code))) return { ok: false, code: 'code-mismatch', detail: 'This invitation was changed after it was made; ask for a new one.' };
    return { ok: true, payload };
  } catch {
    return MALFORMED;
  }
}
