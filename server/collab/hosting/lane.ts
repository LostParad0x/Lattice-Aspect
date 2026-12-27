import type { DeviceId } from '../../../shared/collab/ids.js';
import { HOSTING_LIMITS, laneReplySchema, laneRequestSchema, type LaneReply, type LaneRequest } from '../../../shared/collab/hosting.js';
import { decodeMessage, encodeMessage } from '../session/codec.js';

/**
 * The hosting lane (package 7A): one project's engine-to-engine channel for the standby feed, a planned move's transfer
 * and a recovered host's notice to the old one. It is bulk traffic, carried on 2A's `blobs` channel by the multiplexer
 * (binding/mux.ts, `hostingLane`) only for peers that project let in, so it never crowds control or interactive frames.
 * Requests and answers only: canonical JSON out, a bounded parse and a strict schema in. Never throws on what a peer sends.
 */
export interface HostingLane {
  readonly localPeer: DeviceId;
  request(peer: DeviceId, id: string, body: Uint8Array, timeoutMs: number): Promise<Uint8Array>;
  onRequest(handler: (peer: DeviceId, id: string, body: Uint8Array) => Uint8Array | Promise<Uint8Array>): () => void;
  /** Dials a peer for this project (a recovered host reaching the old one). Optional: a lane over a connection the other side made has none. */
  connect?(peer: DeviceId, addrs: readonly string[]): Promise<void>;
}

/** Frames on the lane are bounded by the bulk channel's ceiling (1 MiB and its overhead). */
export const LANE_FRAME_BYTES = 1024 * 1024 + 16 * 1024;

export const encodeLane = (value: LaneRequest | LaneReply): Uint8Array => encodeMessage(value);
export const decodeLaneRequest = (bytes: Uint8Array) => decodeMessage(bytes, laneRequestSchema, LANE_FRAME_BYTES);
export const decodeLaneReply = (bytes: Uint8Array) => decodeMessage(bytes, laneReplySchema, LANE_FRAME_BYTES);
export const refusedReply = (code: string, detail: string): LaneReply => ({ t: 'refused', code, detail: detail.slice(0, 300) });

let counter = 0;
/** One request with its own id and the lane's deadline; the answer decoded, or a refusal standing for what went wrong. */
export async function ask(lane: HostingLane, peer: DeviceId, body: LaneRequest, timeoutMs: number = HOSTING_LIMITS.requestTimeoutMs): Promise<LaneReply> {
  try {
    const bytes = await lane.request(peer, `hosting-${++counter}`, encodeLane(body), timeoutMs);
    const decoded = decodeLaneReply(bytes);
    return decoded.ok ? decoded.value : refusedReply('malformed-reply', `The answer could not be read: ${decoded.reason}`);
  } catch (error) {
    const code = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : 'unreachable';
    return refusedReply(code.slice(0, 48), 'The other device did not answer.');
  }
}
