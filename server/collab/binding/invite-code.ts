import { createCipheriv, createDecipheriv, createHmac, hkdfSync, scrypt, timingSafeEqual } from 'node:crypto';
import type { RandomSource } from '../core/bytes.js';

/**
 * The invite code's two-way proof (Shared projects package Z3). An invite code carries where to reach the host and an
 * 80-bit secret, nothing else; the joiner's app learns the rest from the host, and only after both sides have proved they
 * know the secret without sending it.
 *
 * - Both sides stretch the secret into a 32-byte key K with scrypt (N = 2^15, r = 8, p = 1, as the comparison code is), so
 *   a guess costs a derivation as well as a connection.
 * - The joiner dials the code's address and learns the host's peer id from the encrypted connection (Noise). It sends a
 *   fresh 16-byte nonce and HMAC(K, "guest" ‖ host peer ‖ guest peer ‖ nonce).
 * - The host compares that with the same HMAC under each code it holds open (constant-time, every one, a fixed number of
 *   times) and answers after a fixed delay either way. With a match it answers HMAC(K, "host" ‖ host ‖ guest ‖ nonce) and
 *   the invitation's text sealed under a key from K; otherwise one refusal, the same for a wrong, used, cancelled, expired
 *   or never-made code.
 * - The joiner checks the host's HMAC before it opens or shows anything.
 *
 * Why that is sound: each proof is bound to both peer ids Noise authenticated and to a fresh nonce, so it cannot be
 * replayed on another connection or relayed by a device in the middle (which would have to answer as itself, under its own
 * peer id). A device at the code's address that does not hold the secret cannot make the host's proof, and what it sees of
 * the joiner's (an HMAC under a key stretched from 80 random bits) gives it no way to the secret short of 2^80 derivations.
 */

export const CODE_KEY_SCRYPT = { N: 2 ** 15, r: 8, p: 1, maxmem: 64 * 1024 * 1024 } as const;
const SALT = Buffer.from('lattice-collab/invite-code/v1\n', 'utf8');
/** How long the host takes to answer a code, whatever the answer, so timing says nothing of which codes exist. */
export const CODE_ANSWER_MS = 300;
/** The codes a host compares an attempt against, at least: padded with stand-ins so the count says nothing either. */
export const CODE_COMPARE_SLOTS = 16;

export function codeKey(secret: Uint8Array): Promise<Buffer> {
  return new Promise((resolve, reject) => scrypt(Buffer.from(secret), SALT, 32, CODE_KEY_SCRYPT, (error, key) => (error ? reject(error) : resolve(key))));
}

const mac = (key: Buffer, label: string, host: string, guest: string, nonce: Uint8Array) => createHmac('sha256', key).update(`lattice-collab/invite-code-proof/v1\n${label}\n${host}\n${guest}\n`).update(nonce).digest();
export const guestProof = (key: Buffer, host: string, guest: string, nonce: Uint8Array) => mac(key, 'guest', host, guest, nonce);
export const hostProof = (key: Buffer, host: string, guest: string, nonce: Uint8Array) => mac(key, 'host', host, guest, nonce);
export const sameProof = (a: Uint8Array, b: Uint8Array) => a.length === b.length && timingSafeEqual(a, b);

const detailsKey = (key: Buffer) => Buffer.from(hkdfSync('sha256', key, SALT, 'invitation-details', 32));

export function sealDetails(key: Buffer, text: string, random: RandomSource): string {
  const nonce = Buffer.from(random(12));
  const cipher = createCipheriv('aes-256-gcm', detailsKey(key), nonce);
  const body = Buffer.concat([cipher.update(text, 'utf8'), cipher.final()]);
  return Buffer.concat([nonce, body, cipher.getAuthTag()]).toString('base64url');
}

export function openDetails(key: Buffer, blob: string): string | null {
  try {
    const b = Buffer.from(blob, 'base64url');
    if (b.length < 12 + 16 + 1) return null;
    const d = createDecipheriv('aes-256-gcm', detailsKey(key), b.subarray(0, 12));
    d.setAuthTag(b.subarray(b.length - 16));
    return Buffer.concat([d.update(b.subarray(12, b.length - 16)), d.final()]).toString('utf8');
  } catch { return null; }
}

// ---------------------------------------------------------------- the two messages

export interface CodeAsk { nonce: Uint8Array; proof: Uint8Array }
export type CodeAnswer = { ok: true; proof: Uint8Array; sealed: string } | { ok: false };

const B64 = /^[A-Za-z0-9_-]{1,6000}$/;
export const encodeAsk = (a: CodeAsk) => new TextEncoder().encode(JSON.stringify({ v: 1, nonce: Buffer.from(a.nonce).toString('base64url'), proof: Buffer.from(a.proof).toString('base64url') }));
export function decodeAsk(body: Uint8Array): CodeAsk | null {
  try {
    const v = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) as { v?: unknown; nonce?: unknown; proof?: unknown };
    if (v.v !== 1 || typeof v.nonce !== 'string' || typeof v.proof !== 'string' || !B64.test(v.nonce) || !B64.test(v.proof)) return null;
    const nonce = Buffer.from(v.nonce, 'base64url'), proof = Buffer.from(v.proof, 'base64url');
    return nonce.length === 16 && proof.length === 32 ? { nonce, proof } : null;
  } catch { return null; }
}
export const encodeAnswer = (a: CodeAnswer) => new TextEncoder().encode(JSON.stringify(a.ok ? { v: 1, ok: true, proof: Buffer.from(a.proof).toString('base64url'), sealed: a.sealed } : { v: 1, ok: false }));
export function decodeAnswer(body: Uint8Array): CodeAnswer | null {
  try {
    const v = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(body)) as { v?: unknown; ok?: unknown; proof?: unknown; sealed?: unknown };
    if (v.v !== 1) return null;
    if (v.ok === false) return { ok: false };
    if (v.ok !== true || typeof v.proof !== 'string' || typeof v.sealed !== 'string' || !B64.test(v.proof) || !B64.test(v.sealed)) return null;
    const proof = Buffer.from(v.proof, 'base64url');
    return proof.length === 32 ? { ok: true, proof, sealed: v.sealed } : null;
  } catch { return null; }
}
