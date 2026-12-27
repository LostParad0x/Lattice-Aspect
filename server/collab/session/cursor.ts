import { createCipheriv, createDecipheriv } from 'node:crypto';
import { buf, canonicalBytes, concat, fromB64url, hmac, parseBoundedJson, sameBytes, toB64url, utf8, type RandomSource } from '../core/bytes.js';

/**
 * Sealed cursors (package 2C; third fix pass, 2026-11-22). A cursor tells the host where a member's stream stands, so
 * the member can resume from it; the member must learn nothing from it, not even whether two cursors differ for a
 * reason they cannot see.
 *
 * What is inside: the project, the incarnation, the member, their access revision, and their place as an anchor (a list
 * of theirs in the host's index and a position in it, with a check value of the event there; `visible.ts`). Every one
 * of those is a function of what that member was sent: no global sequence, head or count of anyone else's events.
 *
 * How it is sealed: deterministically, with the SIV construction (Rogaway and Shrimpton's deterministic authenticated
 * encryption): the IV is HMAC-SHA-256 over the plaintext under one key, truncated to 16 bytes, and the plaintext is
 * encrypted with AES-256-CTR under another key from that IV; opening decrypts and checks the IV again. So the same place
 * gives the same bytes and another place other bytes, and that is all the bytes say. A fresh random nonce each time
 * (the earlier design) made a reused snapshot's cursor identical and a rebuilt one's different, which told a member
 * whether anything hidden had happened between two subscriptions (third review, item 1); with a deterministic cursor
 * there is no reuse-or-rebuild difference to see, and the host draws no randomness for anyone's cursor.
 *
 * The plaintext is padded to one length, so every cursor has `SEALED_CURSOR_CHARS` characters.
 */

const ENC_KEY_DOMAIN = utf8('lattice-collab/session-cursor-enc/v3\n');
const SIV_KEY_DOMAIN = utf8('lattice-collab/session-cursor-siv/v3\n');
const SIV_AAD = utf8('lattice-collab/session-cursor/v3\n');
const PREFIX = 's3.';
const IV = 16;
/**
 * Every cursor's plaintext is exactly this long: a 2-byte big-endian length, the canonical JSON body, then zeros. The
 * body's fields have fixed or bounded lengths (ids of fixed shape, a list id and a check value of 22 characters, two
 * numbers of at most 16 digits): under 260 bytes, so 320 holds any of them.
 */
const PLAIN = 320;
/** The one length every sealed cursor has. */
export const SEALED_CURSOR_CHARS = PREFIX.length + Math.ceil(((IV + PLAIN) * 4) / 3);

/** A member's place, as a cursor carries it: a list's short name, a position in it and the check value of the event there. */
export interface SealedAnchor {
  k: string;
  o: number;
  t: string;
}

export interface CursorBody {
  projectId: string;
  incarnationId: string;
  personId: string;
  accessRevision: number;
  /** Null when the member's view held no event when the cursor was made (resume from the start of their lists). */
  anchor: SealedAnchor | null;
}

export type CursorUnseal = { ok: true; body: CursorBody } | { ok: false; code: 'malformed' | 'forged' };

export class CursorSealer {
  private readonly encKey: Uint8Array;
  private readonly sivKey: Uint8Array;

  /** `random` is accepted for the signature this class always had; sealing draws no randomness (see above). */
  constructor(cursorKey: Uint8Array, _random?: RandomSource) {
    if (cursorKey.byteLength < 32) throw new Error('a cursor key is at least 32 bytes');
    this.encKey = hmac(cursorKey, ENC_KEY_DOMAIN);
    this.sivKey = hmac(cursorKey, SIV_KEY_DOMAIN);
  }

  /** The sealed cursor for one place: the same place always gives the same characters. */
  seal(body: CursorBody): string {
    const inner = canonicalBytes({ v: 3, p: body.projectId, i: body.incarnationId, r: body.personId, a: body.accessRevision, k: body.anchor?.k ?? null, o: body.anchor?.o ?? null, t: body.anchor?.t ?? null });
    if (inner.byteLength > PLAIN - 2) throw new Error('the cursor body is longer than a sealed cursor holds');
    const plain = new Uint8Array(PLAIN);
    plain[0] = inner.byteLength >> 8;
    plain[1] = inner.byteLength & 0xff;
    plain.set(inner, 2);
    const iv = hmac(this.sivKey, SIV_AAD, plain).subarray(0, IV);
    const cipher = createCipheriv('aes-256-ctr', buf(this.encKey), buf(iv));
    return PREFIX + toB64url(concat(iv, new Uint8Array(cipher.update(buf(plain))), new Uint8Array(cipher.final())));
  }

  /** Opens a sealed cursor: anything not sealed by this key, or not in the expected shape, is `forged` or `malformed`. */
  unseal(sealed: string): CursorUnseal {
    if (typeof sealed !== 'string' || sealed.length !== SEALED_CURSOR_CHARS || !sealed.startsWith(PREFIX)) return { ok: false, code: 'malformed' };
    const bytes = fromB64url(sealed.slice(PREFIX.length));
    if (!bytes || bytes.byteLength !== IV + PLAIN) return { ok: false, code: 'malformed' };
    const iv = bytes.subarray(0, IV);
    const decipher = createDecipheriv('aes-256-ctr', buf(this.encKey), buf(iv));
    const plain = new Uint8Array(Buffer.concat([decipher.update(buf(bytes.subarray(IV))), decipher.final()]));
    if (!sameBytes(iv, hmac(this.sivKey, SIV_AAD, plain).subarray(0, IV))) return { ok: false, code: 'forged' };
    const length = (plain[0]! << 8) | plain[1]!;
    if (length > PLAIN - 2 || plain.subarray(2 + length).some((b) => b !== 0)) return { ok: false, code: 'malformed' };
    const parsed = parseBoundedJson(plain.subarray(2, 2 + length), PLAIN, 2);
    const c = parsed.ok ? (parsed.value as Record<string, unknown>) : null;
    if (!c || c.v !== 3 || typeof c.p !== 'string' || typeof c.i !== 'string' || typeof c.r !== 'string' || typeof c.a !== 'number') return { ok: false, code: 'malformed' };
    const anchored = typeof c.k === 'string' && typeof c.o === 'number' && typeof c.t === 'string';
    if (!anchored && (c.k !== null || c.o !== null || c.t !== null)) return { ok: false, code: 'malformed' };
    return { ok: true, body: { projectId: c.p, incarnationId: c.i, personId: c.r, accessRevision: c.a, anchor: anchored ? { k: c.k as string, o: c.o as number, t: c.t as string } : null } };
  }
}
