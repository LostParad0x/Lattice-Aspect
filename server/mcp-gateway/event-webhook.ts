import { lookup as dnsLookup } from 'node:dns/promises';
import { request as httpsRequest, type RequestOptions } from 'node:https';
import { isIP } from 'node:net';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import ipaddr from 'ipaddr.js';
import { Webhook } from 'standardwebhooks';

/** This module never logs a URL, secret, response body, or exception from a callback. */
export type CallbackFailure = 'invalid_destination' | 'invalid_secret' | 'timeout' | 'unreachable' | 'challenge_failed';
export class CallbackError extends Error {
  constructor(readonly reason: CallbackFailure) { super(reason); }
}

type Address = { address: string; family: number };
type Resolver = (host: string) => Promise<Address[]>;
type Response = { status: number; body: Buffer };
type Sender = (url: URL, address: Address, headers: Record<string, string>, body: Buffer, signal: AbortSignal, expectBody: boolean) => Promise<Response>;
export interface CallbackDependencies { resolve?: Resolver; send?: Sender; now?: () => number; signal?: AbortSignal; beforeSend?: () => Promise<void> | void }
export interface CallbackSubscription { id: string; url: string; secret: string; previousSecret?: string }

const MAX_BODY = 256 * 1024;
const MAX_RESPONSE = 16 * 1024;
const TIMEOUT = 10_000;

/** Conservative allow-list: exclude all special-use IP ranges, including mapped and transition IPv6 addresses. */
export function isPublicAddress(value: string): boolean {
  if (!isIP(value)) return false;
  try {
    const address = ipaddr.parse(value);
    if (address.range() !== 'unicast') return false;
    if (address.kind() === 'ipv4') {
      const a = (address as ipaddr.IPv4).octets;
      // ipaddr.js 1.x does not classify the benchmarking network as special-use.
      return !(a[0] === 198 && (a[1] === 18 || a[1] === 19));
    }
    const p = (address as ipaddr.IPv6).parts;
    // Globally routable unicast only; exclude protocol-assignment and documentation blocks conservatively.
    return (p[0]! & 0xe000) === 0x2000 && !(p[0] === 0x2001 && p[1]! < 0x0200) && !(p[0] === 0x3fff && p[1]! < 0x1000);
  } catch { return false; }
}

export function signingSecret(secret: string): boolean {
  if (!/^whsec_[A-Za-z0-9+/]+={0,2}$/.test(secret)) return false;
  const encoded = secret.slice(6), decoded = Buffer.from(encoded, 'base64');
  const canonical = decoded.toString('base64');
  return decoded.length >= 24 && decoded.length <= 64 && (encoded === canonical || encoded === canonical.replace(/=+$/, ''));
}

function callbackUrl(value: string): URL {
  try {
    if (value.length > 2048) throw new Error();
    const url = new URL(value);
    if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.hash) throw new Error();
    return url;
  } catch { throw new CallbackError('invalid_destination'); }
}

const resolveDefault: Resolver = async (host) => dnsLookup(host, { all: true, verbatim: true });

/** Fresh DNS resolution on every connection. A mixed public/private answer is refused, not selectively trusted. */
async function destination(url: URL, resolve: Resolver, signal: AbortSignal): Promise<Address> {
  if (signal.aborted) throw new CallbackError('timeout');
  const host = url.hostname.replace(/^\[|\]$/g, '');
  let addresses: Address[];
  try {
    const literal = isIP(host);
    addresses = literal ? [{ address: host, family: literal }] : await Promise.race([
      resolve(host),
      new Promise<never>((_resolve, reject) => signal.addEventListener('abort', () => reject(new CallbackError('timeout')), { once: true })),
    ]);
  } catch { throw new CallbackError(signal.aborted ? 'timeout' : 'invalid_destination'); }
  if (!addresses.length || addresses.length > 64 || addresses.some(a => a.family !== isIP(a.address) || !isPublicAddress(a.address))) throw new CallbackError('invalid_destination');
  return addresses[0]!;
}

/** Revalidate cached callbacks too; delivery will resolve again and pin its own connection. */
export async function validateCallbackDestination(value: string, deps: CallbackDependencies = {}): Promise<void> {
  const timeout = AbortSignal.timeout(TIMEOUT), signal = deps.signal ? AbortSignal.any([timeout, deps.signal]) : timeout;
  await destination(callbackUrl(value), deps.resolve ?? resolveDefault, signal);
}

/** A direct socket pinned to the validated address; URL hostname remains the TLS identity. No proxy or redirects. */
const sendDefault: Sender = (url, address, headers, body, signal, expectBody) => new Promise((resolve, reject) => {
  const options: RequestOptions & { autoSelectFamily: boolean } = {
    method: 'POST', agent: false, headers, signal, family: address.family, autoSelectFamily: false,
    lookup: (_host, _options, callback) => callback(null, address.address, address.family),
  };
  const req = httpsRequest(url, options, res => {
    if (!expectBody) { const status = res.statusCode ?? 0; res.destroy(); resolve({ status, body: Buffer.alloc(0) }); return; }
    const chunks: Buffer[] = []; let size = 0;
    res.on('data', (chunk: Buffer) => {
      size += chunk.length;
      if (size > MAX_RESPONSE) { res.destroy(); reject(new CallbackError('unreachable')); return; }
      chunks.push(chunk);
    });
    res.once('end', () => resolve({ status: res.statusCode ?? 0, body: Buffer.concat(chunks) }));
    res.once('error', () => reject(new CallbackError(signal.aborted ? 'timeout' : 'unreachable')));
  });
  req.once('error', () => reject(new CallbackError(signal.aborted ? 'timeout' : 'unreachable')));
  req.end(body);
});

/** Serialize once; the ID, timestamp and exact sent bytes are covered by each Standard Webhooks signature. */
export async function postCallback(subscription: CallbackSubscription, id: string, body: Buffer, deps: CallbackDependencies = {}, expectBody = false): Promise<Response> {
  if (!signingSecret(subscription.secret) || (subscription.previousSecret && !signingSecret(subscription.previousSecret))) throw new CallbackError('invalid_secret');
  if (!/^[A-Za-z0-9_-]{1,200}$/.test(id) || !/^[A-Za-z0-9_-]{1,200}$/.test(subscription.id) || body.length > MAX_BODY) throw new CallbackError('unreachable');
  // The signing library interprets buffers as UTF-8. Reject anything that would be transformed before signing.
  try {
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(body);
    if (!Buffer.from(decoded, 'utf8').equals(body)) throw new Error();
    JSON.parse(decoded);
  } catch { throw new CallbackError('unreachable'); }
  const url = callbackUrl(subscription.url), timeout = AbortSignal.timeout(TIMEOUT), signal = deps.signal ? AbortSignal.any([timeout, deps.signal]) : timeout;
  const address = await destination(url, deps.resolve ?? resolveDefault, signal);
  await deps.beforeSend?.();
  if (signal.aborted) throw new CallbackError('timeout');
  const at = new Date((deps.now ?? Date.now)());
  const signature = [subscription.secret, ...(subscription.previousSecret ? [subscription.previousSecret] : [])].map(secret => new Webhook(`whsec_${Buffer.from(secret.slice(6), 'base64').toString('base64')}`).sign(id, at, body)).join(' ');
  const headers = { 'Content-Type': 'application/json', 'Content-Length': String(body.length), 'webhook-id': id, 'webhook-timestamp': String(Math.floor(at.getTime() / 1000)), 'webhook-signature': signature, 'X-MCP-Subscription-Id': subscription.id };
  try { return await (deps.send ?? sendDefault)(url, address, headers, body, signal, expectBody); }
  catch { throw new CallbackError(signal.aborted ? 'timeout' : 'unreachable'); }
}

/** A subscription becomes active only after a signed, one-use challenge is echoed exactly. */
export async function verifyCallback(subscription: CallbackSubscription, deps: CallbackDependencies = {}): Promise<void> {
  const challenge = randomBytes(32).toString('base64url'), id = `msg_verification_${randomUUID()}`;
  const body = Buffer.from(JSON.stringify({ type: 'verification', challenge }), 'utf8');
  const response = await postCallback(subscription, id, body, deps, true);
  try {
    if (response.status < 200 || response.status >= 300 || response.body.length > MAX_RESPONSE) throw new Error();
    const value: unknown = JSON.parse(response.body.toString('utf8'));
    if (!value || typeof value !== 'object' || typeof (value as { challenge?: unknown }).challenge !== 'string') throw new Error();
    const actual = Buffer.from((value as { challenge: string }).challenge), expected = Buffer.from(challenge);
    if (actual.length !== expected.length || !timingSafeEqual(actual, expected)) throw new Error();
  } catch { throw new CallbackError('challenge_failed'); }
}
