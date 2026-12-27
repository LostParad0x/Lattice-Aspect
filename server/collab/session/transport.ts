import type { DeviceId } from '../../../shared/collab/ids.js';
import type { SyncChannel } from '../../../shared/collab/sync.js';

/**
 * What the session layer needs from a transport (package 2C). It is the shape of package 2A's peer node
 * (server/collab/net/peer-node.ts), cut down to what synchronisation uses, so binding one to the other is a few lines:
 *
 * - `send` is 2A's `send(peerId, channel, body)`; `request` its `request(peerId, channel, id, body, { timeoutMs })`.
 * - `onMessage` and `onRequest` are 2A's, without the frame id on messages (this layer numbers its own items).
 * - `onConnect` fires when 2A's peer state becomes `connected-direct` or `connected-relay` from anything else, and
 *   `onDisconnect` when it leaves them (`reconnecting` or `closed`), with the reason code.
 * - `connect` is 2A's `connect(peerId, addresses)`, which fails with `identity-mismatch` when another peer answers.
 *
 * The peer id handed to every callback is the one the transport authenticated (Noise over libp2p): it is the device id,
 * and nothing in a message can change it. Bodies are bounded framed bytes; the session layer encodes and checks its own.
 */
export interface SessionTransport {
  /** This device's peer id. */
  readonly localPeer: DeviceId;
  /** Dials a peer at the given addresses. Rejects with a `TransportError`; `identity-mismatch` when another peer answered. */
  connect?(peer: DeviceId, addresses: readonly string[]): Promise<void>;
  disconnect(peer: DeviceId): void;
  /** One message, at most once. A rejection (`not-connected`, `queue-full`) means it was not sent. */
  send(peer: DeviceId, channel: SyncChannel, body: Uint8Array): Promise<unknown>;
  /** A request with the caller's id and a deadline. Rejects with a `TransportError` (`deadline`, `connection-lost`, ...). */
  request(peer: DeviceId, channel: SyncChannel, id: string, body: Uint8Array, options: { timeoutMs: number }): Promise<Uint8Array>;
  onMessage(channel: SyncChannel, handler: (peer: DeviceId, body: Uint8Array) => void): () => void;
  onRequest(channel: SyncChannel, handler: (peer: DeviceId, id: string, body: Uint8Array) => Uint8Array | Promise<Uint8Array>): () => void;
  onConnect(handler: (peer: DeviceId) => void): () => void;
  onDisconnect(handler: (peer: DeviceId, reason: string) => void): () => void;
}

/** A transport failure, with 2A's `NetError` codes (and any other a transport reports). */
export class TransportError extends Error {
  readonly code: string;
  constructor(code: string, message = code) {
    super(message);
    this.code = code;
  }
}

/** The code of whatever a transport call rejected with. */
export const transportCode = (error: unknown): string =>
  error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string' ? (error as { code: string }).code : 'transport-error';
