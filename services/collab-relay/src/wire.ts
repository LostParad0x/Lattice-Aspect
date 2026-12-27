import type { Stream } from '@libp2p/interface';

/**
 * The grant presentation protocol, `/lattice/relay/1/grant`: how a peer shows the relay its service grant before it
 * reserves a slot. It runs on a libp2p stream, so the relay knows the presenter by the peer id Noise authenticated, and
 * that is the peer id the grant is bound to; a grant shown on one connection cannot be used by another peer.
 *
 * One request and one reply, each a frame: a two-byte big-endian length (1 to 4096), then that many bytes of UTF-8 JSON.
 *   request   { "v": 1, "grant": "<token>" }
 *   accepted  { "v": 1, "ok": true, "grantId": "g_…", "expiresAt": <unix s>, "reservationTtlSeconds": n,
 *               "limits": { "reservations": n, "relayBytes": n, "relaySeconds": n, "relayedPerPeer": n } }
 *   refused   { "v": 1, "ok": false, "error": "malformed" | "invalid" | "expired" | "revoked" | "peer-not-bound" |
 *               "grant-peers-full" | "unavailable" | "version" | "rate-limited" }
 * A request that has not arrived within RELAY_GRANT_PRESENT_TIMEOUT_MS gets no reply: the stream is reset.
 * The relay closes the stream after its reply. The binding lasts until the peer's last connection to the relay closes
 * or the grant expires or is revoked; a peer that reconnects presents its grant again.
 */
export const GRANT_PROTOCOL = '/lattice/relay/1/grant';
export const MAX_FRAME = 4096;

/**
 * The notice protocol, `/lattice/relay/1/notice` (third fix pass, 2026-11-22): how the relay tells a peer why a relayed
 * connection was reset or refused, which the relayed bytes themselves cannot carry. The RELAY opens the stream, on a
 * connection the peer already has to it (it never dials), sends one frame in the grant protocol's framing and closes it:
 *   { "v": 1, "event": "relayed-connection-reset" | "relayed-connection-refused",
 *     "reason": "budget-spent" | "peer-budget-spent", "peer": "<the other end's peer id>" }
 * "budget-spent": your grant has spent its relay byte budget for the window, so you can send nothing more through the
 * relay until enough of the window passes (your grant reply's `budgetUsed` and `limits.budgetBytes` say how far).
 * "peer-budget-spent": the other end's grant has; your own budget is untouched and you may relay to anyone else.
 * A peer that does not handle the protocol simply does not receive notices; the relay never waits on one.
 */
export const NOTICE_PROTOCOL = '/lattice/relay/1/notice';
export interface RelayNotice { v: 1; event: 'relayed-connection-reset' | 'relayed-connection-refused'; reason: 'budget-spent' | 'peer-budget-spent'; peer: string }

export interface GrantRequest { v: 1; grant: string }
export interface GrantAccepted {
  v: 1; ok: true; grantId: string; expiresAt: number; reservationTtlSeconds: number;
  limits: {
    reservations: number; relayBytes: number; relaySeconds: number; relayedPerPeer: number; devices: number; budgetBytes: number; budgetWindowSeconds: number; connectsPerDestinationPerMinute: number;
    /** Connections one peer id may hold to the relay at once (second fix pass). */
    connectionsPerPeer: number;
    /** Connections the peers of this grant may hold together (second fix pass). */
    connectionsPerGrant: number;
  };
  /**
   * Bytes this grant has been charged over the last budget window (sliding, never below the truth): the bytes its peers
   * SENT through relayed connections, as dialer or as destination, plus, as a destination, what grantless dialers sent
   * it when the operator lets them in (third fix pass; before, bytes in both directions were charged to the dialer).
   */
  budgetUsed: number;
}
export interface GrantRefused { v: 1; ok: false; error: 'malformed' | 'invalid' | 'expired' | 'revoked' | 'peer-not-bound' | 'grant-peers-full' | 'unavailable' | 'version' | 'rate-limited' }
export type GrantReply = GrantAccepted | GrantRefused;

export function encodeFrame(message: unknown): Uint8Array {
  const body = new TextEncoder().encode(JSON.stringify(message));
  if (body.length < 1 || body.length > MAX_FRAME) throw new Error(`A frame holds 1 to ${MAX_FRAME} bytes (this one is ${body.length}).`);
  const out = new Uint8Array(2 + body.length);
  out[0] = body.length >> 8;
  out[1] = body.length & 0xff;
  out.set(body, 2);
  return out;
}

/**
 * Reads one frame from a stream and parses its JSON. Throws when the stream ends first, when the length is out of
 * bounds, when the bytes are not JSON, or when `timeoutMs` passes (the stream is then aborted).
 */
export class FrameTimeoutError extends Error {
  constructor() { super('the frame did not arrive in time'); this.name = 'FrameTimeoutError'; }
}

export async function readFrame(stream: Stream, timeoutMs: number): Promise<unknown> {
  let timedOut = false;
  const timer = setTimeout(() => { timedOut = true; stream.abort(new FrameTimeoutError()); }, timeoutMs);
  try {
    let buf = new Uint8Array(0);
    for await (const chunk of stream) {
      const bytes = chunk instanceof Uint8Array ? chunk : chunk.subarray();
      if (buf.length + bytes.length > MAX_FRAME + 2) throw new Error('frame too long');
      const next = new Uint8Array(buf.length + bytes.length);
      next.set(buf);
      next.set(bytes, buf.length);
      buf = next;
      if (buf.length < 2) continue;
      const len = (buf[0]! << 8) | buf[1]!;
      if (len < 1 || len > MAX_FRAME) throw new Error('frame length out of bounds');
      if (buf.length >= 2 + len) return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buf.subarray(2, 2 + len)));
    }
    throw new Error('the stream ended before a whole frame');
  } catch (error) {
    throw timedOut ? new FrameTimeoutError() : error;
  } finally {
    clearTimeout(timer);
  }
}

/**
 * The client side, for tests and as the reference the app's network layer follows: open the protocol on a connection
 * to the relay, send the grant, read the reply. `dial` is `libp2p.dialProtocol` bound to the relay's address.
 */
export async function presentGrant(dial: () => Promise<Stream>, token: string, timeoutMs = 5000): Promise<GrantReply> {
  const stream = await dial();
  try {
    stream.send(encodeFrame({ v: 1, grant: token } satisfies GrantRequest));
    return (await readFrame(stream, timeoutMs)) as GrantReply;
  } finally {
    await stream.close().catch(() => {});
  }
}
