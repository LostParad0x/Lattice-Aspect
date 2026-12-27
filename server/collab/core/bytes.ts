import { createHash, createHmac, timingSafeEqual } from 'node:crypto';
import { B64URL_RE } from '../../../shared/collab/ids.js';

/**
 * Bytes for the collaboration core: base64url, canonical JSON and bounded decoding. Pure functions: nothing here reads
 * a clock, a file or the network.
 */

/** A source of random bytes. The core never draws its own: callers pass one (`cryptoRandom` in production, a seeded one in tests). */
export type RandomSource = (bytes: number) => Uint8Array;
/** A clock in milliseconds since the epoch. Passed in, so expiry is testable and nothing in the core reads the time itself. */
export type Clock = () => number;

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export const utf8 = (text: string): Uint8Array => encoder.encode(text);
export const buf = (b: Uint8Array): Buffer => Buffer.from(b.buffer, b.byteOffset, b.byteLength);
export const toB64url = (b: Uint8Array): string => buf(b).toString('base64url');

/** Decodes base64url, refusing anything that is not exactly how this side would have written it (no padding, no stray characters). */
export function fromB64url(text: string): Uint8Array | null {
  if (!B64URL_RE.test(text)) return null;
  const bytes = Buffer.from(text, 'base64url');
  if (bytes.toString('base64url') !== text) return null;
  return new Uint8Array(bytes);
}

export function concat(...parts: Uint8Array[]): Uint8Array {
  return new Uint8Array(Buffer.concat(parts.map(buf)));
}

export function sha256Hex(...parts: Uint8Array[]): string {
  const h = createHash('sha256');
  for (const p of parts) h.update(p);
  return h.digest('hex');
}

export function hmac(key: Uint8Array, ...parts: Uint8Array[]): Uint8Array {
  const h = createHmac('sha256', key);
  for (const p of parts) h.update(p);
  return new Uint8Array(h.digest());
}

/** Equal bytes, compared in constant time for equal lengths (secrets, MACs). */
export function sameBytes(a: Uint8Array, b: Uint8Array): boolean {
  return a.byteLength === b.byteLength && timingSafeEqual(a, b);
}

export class CanonicalError extends Error {}

/**
 * JSON with object keys sorted and no whitespace, so one value always has one encoding and one hash. Refuses what JSON
 * cannot carry faithfully (undefined in an array, non-finite numbers, bytes, class instances) instead of guessing.
 */
export function canonicalJson(value: unknown, depth = 0): string {
  if (depth > 64) throw new CanonicalError('nested too deeply');
  if (value === null) return 'null';
  switch (typeof value) {
    case 'boolean': return value ? 'true' : 'false';
    case 'number':
      if (!Number.isFinite(value)) throw new CanonicalError('not a finite number');
      return JSON.stringify(value);
    case 'string': return JSON.stringify(value);
    case 'object': {
      if (Array.isArray(value)) return `[${value.map((v) => { if (v === undefined) throw new CanonicalError('undefined in an array'); return canonicalJson(v, depth + 1); }).join(',')}]`;
      const proto = Object.getPrototypeOf(value);
      if (proto !== Object.prototype && proto !== null) throw new CanonicalError('not a plain object');
      const entries = Object.keys(value).sort().filter((k) => (value as Record<string, unknown>)[k] !== undefined);
      return `{${entries.map((k) => `${JSON.stringify(k)}:${canonicalJson((value as Record<string, unknown>)[k], depth + 1)}`).join(',')}}`;
    }
    default: throw new CanonicalError(`cannot encode ${typeof value}`);
  }
}

export const canonicalBytes = (value: unknown): Uint8Array => utf8(canonicalJson(value));

/**
 * Parses JSON bytes from a peer within a size and nesting bound. The nesting is measured before parsing, in one pass,
 * so a hostile document cannot make the parser recurse without limit.
 */
export function parseBoundedJson(bytes: Uint8Array, maxBytes: number, maxDepth: number): { ok: true; value: unknown } | { ok: false; reason: string } {
  if (bytes.byteLength > maxBytes) return { ok: false, reason: `larger than ${maxBytes} bytes` };
  let text: string;
  try { text = decoder.decode(bytes); } catch { return { ok: false, reason: 'not UTF-8' }; }
  let depth = 0, inString = false, escaped = false;
  for (let i = 0; i < text.length; i++) {
    const c = text.charCodeAt(i);
    if (inString) {
      if (escaped) escaped = false;
      else if (c === 0x5c) escaped = true;
      else if (c === 0x22) inString = false;
      continue;
    }
    if (c === 0x22) inString = true;
    else if (c === 0x7b || c === 0x5b) { if (++depth > maxDepth) return { ok: false, reason: `nested deeper than ${maxDepth}` }; }
    else if (c === 0x7d || c === 0x5d) depth--;
  }
  try { return { ok: true, value: JSON.parse(text) as unknown }; } catch { return { ok: false, reason: 'not JSON' }; }
}
