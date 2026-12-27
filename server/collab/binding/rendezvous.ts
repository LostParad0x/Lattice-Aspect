import { createCipheriv, createDecipheriv, hkdfSync } from 'node:crypto';
import { z } from 'zod/v3';
import { deviceIdSchema } from '../../../shared/collab/ids.js';
import { toB64url, utf8, type RandomSource } from '../core/bytes.js';

/**
 * The rendezvous client (Shared projects package 2D; package 2B's HTTP endpoints, docs/collab/progress/2B.md "HTTP
 * endpoints"). For an invitation shared over the internet, the host publishes an expiring record under a random handle
 * the invitation carries, holding the host's current addresses; the guest looks it up when it joins, and the host deletes
 * it once the invitation is used, cancelled or expired.
 *
 * The record is opaque to the service: it is sealed with AES-256-GCM under a key derived (HKDF-SHA-256) from the
 * invitation's secret, bound to the project, the invitation and the handle, so the service, which sees the handle and the
 * blob, learns no address it could not already see on its own connections. Only someone holding the invitation can read it.
 *
 * The HTTP calls: `fetch` with a time limit, a bounded answer (read in pieces, cut off past the limit), https unless the
 * host is loopback (tests), and the service grant only in the `Authorization` header 2B defines, never in an address or
 * a log line. Nothing here throws to its caller: every outcome is a code.
 */

export const RENDEZVOUS_TIMEOUT_MS = 5_000;
export const RENDEZVOUS_ANSWER_MAX = 16 * 1024;
/** The service keeps a record at most a day (`RELAY_RECORD_MAX_TTL_SECONDS`); a longer invitation is published again. */
export const RENDEZVOUS_TTL_MAX_SECONDS = 86_400;
const HANDLE_RE = /^[A-Za-z0-9_-]{22,128}$/;
const RECORD_VERSION = 1;
/** Plain http only to these literal addresses: a name (`localhost` included) is resolved by something else and may not be loopback. */
const LOOPBACK = new Set(['127.0.0.1', '[::1]']);

export type Fetch = typeof fetch;
export type RendezvousOutcome<T> = ({ ok: true } & T) | { ok: false; code: string };

/** The service's base address, if it is one this client will talk to: https, or http to this machine only. */
export function checkRendezvousUrl(text: string): { ok: true; url: URL } | { ok: false; message: string } {
  let url: URL;
  try { url = new URL(text); } catch { return { ok: false, message: 'The relay service address is not a web address.' }; }
  if (url.username || url.password) return { ok: false, message: 'The relay service address must not carry a user name or password.' };
  if (url.search || url.hash) return { ok: false, message: 'The relay service address must not carry a query or a fragment.' };
  if (url.protocol === 'https:') return { ok: true, url };
  if (url.protocol === 'http:' && LOOPBACK.has(url.hostname)) return { ok: true, url };
  return { ok: false, message: 'The relay service must be reached over https (plain http only on this machine).' };
}

/** A fresh record handle: 24 random bytes, base64url (32 characters). */
export const newHandle = (random: RandomSource): string => toB64url(random(24));
export const isHandle = (text: unknown): text is string => typeof text === 'string' && HANDLE_RE.test(text);

const recordSchema = z.object({ v: z.literal(RECORD_VERSION), peerId: deviceIdSchema, addrs: z.array(z.string().min(4).max(256).regex(/^\/[\x21-\x7e]+$/)).max(8), at: z.number().int().nonnegative() }).strict();
export type RendezvousRecord = z.infer<typeof recordSchema>;

function recordKey(secret: string, projectId: string, invitationId: string, handle: string): Buffer {
  return Buffer.from(hkdfSync('sha256', utf8(secret), utf8('lattice-collab/rendezvous-record/v1'), utf8(`${projectId}\n${invitationId}\n${handle}`), 32));
}
const aad = (handle: string) => Buffer.from(`lattice-collab/rendezvous-record/v1\n${handle}`, 'utf8');

/** Seals a record: version byte, 12-byte nonce, ciphertext, 16-byte tag, as base64url. */
export function sealRecord(input: { secret: string; projectId: string; invitationId: string; handle: string; random: RandomSource }, record: RendezvousRecord): string {
  const key = recordKey(input.secret, input.projectId, input.invitationId, input.handle);
  const nonce = Buffer.from(input.random(12));
  const cipher = createCipheriv('aes-256-gcm', key, nonce);
  cipher.setAAD(aad(input.handle));
  const body = Buffer.concat([cipher.update(JSON.stringify(recordSchema.parse(record)), 'utf8'), cipher.final()]);
  key.fill(0);
  return Buffer.concat([Buffer.from([RECORD_VERSION]), nonce, body, cipher.getAuthTag()]).toString('base64url');
}

/** Opens a record with the invitation's secret; null for anything that does not open and check. */
export function openRecord(input: { secret: string; projectId: string; invitationId: string; handle: string }, blob: string): RendezvousRecord | null {
  try {
    const bytes = Buffer.from(blob, 'base64');
    if (bytes.length < 1 + 12 + 16 + 2 || bytes[0] !== RECORD_VERSION) return null;
    const key = recordKey(input.secret, input.projectId, input.invitationId, input.handle);
    const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(1, 13));
    decipher.setAAD(aad(input.handle));
    decipher.setAuthTag(bytes.subarray(bytes.length - 16));
    const plain = Buffer.concat([decipher.update(bytes.subarray(13, bytes.length - 16)), decipher.final()]);
    key.fill(0);
    const parsed = recordSchema.safeParse(JSON.parse(plain.toString('utf8')));
    return parsed.success ? parsed.data : null;
  } catch {
    return null;
  }
}

/** Reads an answer's body up to the limit; past it the answer is dropped. */
async function readBounded(res: Response, max: number): Promise<string | null> {
  if (!res.body) return '';
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > max) { await reader.cancel().catch(() => undefined); return null; }
      chunks.push(value);
    }
  } catch {
    return null;
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function call(fetcher: Fetch, url: URL, init: RequestInit, timeoutMs: number): Promise<{ status: number; json: unknown } | { failed: string }> {
  let res: Response;
  try { res = await fetcher(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) }); }
  catch (error) { return { failed: (error as { name?: string }).name === 'TimeoutError' ? 'timeout' : 'unreachable' }; }
  const text = await readBounded(res, RENDEZVOUS_ANSWER_MAX);
  if (text === null) return { failed: 'too-large' };
  let json: unknown = null;
  if (text) { try { json = JSON.parse(text); } catch { json = null; } }
  return { status: res.status, json };
}

const recordUrl = (base: URL, handle: string) => new URL(`v1/records/${handle}`, base.href.endsWith('/') ? base : new URL(`${base.href}/`));
const errorCode = (json: unknown, status: number) => {
  const e = json && typeof json === 'object' ? (json as { error?: unknown }).error : undefined;
  return typeof e === 'string' && /^[a-z-]{1,40}$/.test(e) ? e : `http-${status}`;
};

/** Publishes (or replaces) a record; the service may cut the time it keeps it, and says until when. */
export async function putRecord(o: { base: URL; grant: string; fetch?: Fetch; timeoutMs?: number }, handle: string, blob: string, ttlSeconds: number): Promise<RendezvousOutcome<{ expiresAt: number }>> {
  if (!isHandle(handle)) return { ok: false, code: 'bad-handle' };
  const ttl = Math.max(1, Math.min(RENDEZVOUS_TTL_MAX_SECONDS, Math.floor(ttlSeconds)));
  const r = await call(o.fetch ?? fetch, recordUrl(o.base, handle), {
    method: 'PUT', headers: { authorization: `Bearer ${o.grant}`, 'content-type': 'application/json' }, body: JSON.stringify({ ttlSeconds: ttl, blob }),
  }, o.timeoutMs ?? RENDEZVOUS_TIMEOUT_MS);
  if ('failed' in r) return { ok: false, code: r.failed };
  if (r.status !== 200 && r.status !== 201) return { ok: false, code: errorCode(r.json, r.status) };
  const at = r.json && typeof r.json === 'object' ? Date.parse(String((r.json as { expiresAt?: unknown }).expiresAt)) : NaN;
  return { ok: true, expiresAt: Number.isFinite(at) ? at : Date.now() + ttl * 1000 };
}

/** Looks a record up by its handle (no grant: the handle is the capability). */
export async function getRecord(o: { base: URL; fetch?: Fetch; timeoutMs?: number }, handle: string): Promise<RendezvousOutcome<{ blob: string }>> {
  if (!isHandle(handle)) return { ok: false, code: 'bad-handle' };
  const r = await call(o.fetch ?? fetch, recordUrl(o.base, handle), { method: 'GET' }, o.timeoutMs ?? RENDEZVOUS_TIMEOUT_MS);
  if ('failed' in r) return { ok: false, code: r.failed };
  if (r.status !== 200) return { ok: false, code: errorCode(r.json, r.status) };
  const blob = r.json && typeof r.json === 'object' ? (r.json as { blob?: unknown }).blob : undefined;
  if (typeof blob !== 'string' || blob.length > 8192) return { ok: false, code: 'malformed' };
  return { ok: true, blob };
}

/** Deletes a record this grant wrote. A record already gone counts as deleted. */
export async function deleteRecord(o: { base: URL; grant: string; fetch?: Fetch; timeoutMs?: number }, handle: string): Promise<RendezvousOutcome<object>> {
  if (!isHandle(handle)) return { ok: false, code: 'bad-handle' };
  const r = await call(o.fetch ?? fetch, recordUrl(o.base, handle), { method: 'DELETE', headers: { authorization: `Bearer ${o.grant}` } }, o.timeoutMs ?? RENDEZVOUS_TIMEOUT_MS);
  if ('failed' in r) return { ok: false, code: r.failed };
  if (r.status === 204 || r.status === 404) return { ok: true };
  return { ok: false, code: errorCode(r.json, r.status) };
}
