import { NetError } from './errors.js';

/**
 * The version hello each side sends first on a new connection's control channel (Shared projects package 2A,
 * 2026-11-22). It is deliberately small: protocol major and minor and a list of capability names. A different major is
 * refused with a reason both sides can show; everything richer (schema versions, codecs, transfer bounds) is negotiated
 * by the core above this layer, after the hello.
 */

export interface Hello {
  major: number;
  minor: number;
  capabilities: string[];
}

export type HelloVerdict = { ok: true } | { ok: false; reason: 'major-mismatch'; local: { major: number; minor: number }; remote: { major: number; minor: number } };

const MAX_CAPABILITIES = 64;
const MAX_CAPABILITY_LENGTH = 64;
const CAPABILITY = /^[a-z0-9][a-z0-9._/-]*$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

const isVersionPart = (value: unknown): value is number => Number.isInteger(value) && (value as number) >= 0 && (value as number) <= 65535;

/** Throws `invalid-frame` for a hello this side would refuse to send or to read. */
export function checkHello(hello: Hello): Hello {
  if (!isVersionPart(hello.major) || !isVersionPart(hello.minor)) throw new NetError('invalid-frame', 'A hello needs a whole-number major and minor between 0 and 65535.');
  if (!Array.isArray(hello.capabilities) || hello.capabilities.length > MAX_CAPABILITIES) throw new NetError('invalid-frame', `A hello lists at most ${MAX_CAPABILITIES} capabilities.`);
  for (const capability of hello.capabilities) {
    if (typeof capability !== 'string' || capability.length > MAX_CAPABILITY_LENGTH || !CAPABILITY.test(capability)) throw new NetError('invalid-frame', `A capability name must be lower-case letters, digits and . _ / -, at most ${MAX_CAPABILITY_LENGTH} long.`);
  }
  return { major: hello.major, minor: hello.minor, capabilities: [...hello.capabilities] };
}

export function encodeHello(hello: Hello): Uint8Array {
  return encoder.encode(JSON.stringify(checkHello(hello)));
}

export function decodeHello(body: Uint8Array): Hello {
  let parsed: unknown;
  try { parsed = JSON.parse(decoder.decode(body)); }
  catch (error) { throw new NetError('invalid-frame', 'A hello is not JSON.', { cause: error }); }
  if (!parsed || typeof parsed !== 'object') throw new NetError('invalid-frame', 'A hello is not an object.');
  const { major, minor, capabilities } = parsed as Record<string, unknown>;
  return checkHello({ major: major as number, minor: minor as number, capabilities: capabilities as string[] });
}

export function compareHello(local: Hello, remote: Hello): HelloVerdict {
  if (local.major === remote.major) return { ok: true };
  return { ok: false, reason: 'major-mismatch', local: { major: local.major, minor: local.minor }, remote: { major: remote.major, minor: remote.minor } };
}
