import { NetError, type PeerNode } from '../net/index.js';

/**
 * Presenting the service grant to a relay (Shared projects package 2D; package 2B's protocol, docs/collab/progress/2B.md
 * "Grant presentation protocol"). The relay serves only peers bound to a valid grant, both the peer it reserves a slot for
 * and, by default, the peer that dials through it, and it binds a grant to the peer id Noise authenticated on the
 * connection the grant arrives on. So the grant goes on a stream over this device's own connection to the relay, before
 * (or while) the node reserves.
 *
 * Wire: protocol `/lattice/relay/1/grant`; one request and one reply, each a two-byte big-endian length (1 to 4096) and
 * that many bytes of UTF-8 JSON. Request `{ v: 1, grant }`; reply `{ v: 1, ok: true, ... }` or `{ v: 1, ok: false, error }`.
 * The relay closes the stream after its reply. The grant is a secret: it goes on that stream and nowhere else, and no
 * result, event or log line here holds it.
 *
 * The exchange goes through 2A's `exchangeWithRelay`, which opens a stream only to a relay the node's current mode names
 * (by its peer id) and bounds the answer and the time (the fix pass added it; before, this reached inside the node).
 */

export const GRANT_PROTOCOL = '/lattice/relay/1/grant';
const MAX_FRAME = 4096;

/** What came of one presentation, as codes only. */
export type GrantOutcome =
  | { ok: true; expiresAt: number; budgetSpent: boolean }
  | { ok: false; code: 'not-a-relay' | 'unreachable' | 'timeout' | 'malformed' | `refused-${string}` };

function frame(message: unknown): Uint8Array {
  const body = new TextEncoder().encode(JSON.stringify(message));
  if (body.length < 1 || body.length > MAX_FRAME) throw new Error('frame size');
  const out = new Uint8Array(2 + body.length);
  out[0] = body.length >> 8;
  out[1] = body.length & 0xff;
  out.set(body, 2);
  return out;
}

/** The one frame of a relay's answer, parsed; null when the bytes are not exactly one well-formed frame. */
function readFrame(bytes: Uint8Array): unknown {
  if (bytes.length < 3) return null;
  const len = (bytes[0]! << 8) | bytes[1]!;
  if (len < 1 || len > MAX_FRAME || bytes.length < 2 + len) return null;
  try { return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(2, 2 + len))); } catch { return null; }
}

/** Presents `grant` to the configured relay with this peer id, and reads its answer. */
export async function presentGrant(node: PeerNode, relayPeerId: string, grant: string, timeoutMs = 5_000): Promise<GrantOutcome> {
  let answer: Uint8Array;
  try {
    answer = await node.exchangeWithRelay(relayPeerId, GRANT_PROTOCOL, frame({ v: 1, grant }), { maxReplyBytes: MAX_FRAME + 2, timeoutMs });
  } catch (error) {
    const code = error instanceof NetError ? error.code : 'dial-failed';
    return { ok: false, code: code === 'invalid-address' ? 'not-a-relay' : code === 'deadline' ? 'timeout' : code === 'frame-too-large' || code === 'invalid-frame' ? 'malformed' : 'unreachable' };
  }
  const reply = readFrame(answer) as { v?: unknown; ok?: unknown; error?: unknown; expiresAt?: unknown; budgetUsed?: unknown; limits?: { budgetBytes?: unknown } } | null;
  if (!reply || typeof reply !== 'object' || reply.v !== 1) return { ok: false, code: 'malformed' };
  if (reply.ok === true) {
    const used = typeof reply.budgetUsed === 'number' ? reply.budgetUsed : 0;
    const budget = typeof reply.limits?.budgetBytes === 'number' ? reply.limits.budgetBytes : Infinity;
    return { ok: true, expiresAt: typeof reply.expiresAt === 'number' ? reply.expiresAt : 0, budgetSpent: used >= budget };
  }
  const error = typeof reply.error === 'string' && /^[a-z-]{1,32}$/.test(reply.error) ? reply.error : 'unknown';
  return { ok: false, code: `refused-${error}` };
}
