/**
 * The peer network layer's errors carry a code the engine and later the page can act on and show, never only words
 * (Shared projects package 2A, 2026-11-22).
 */
export type NetErrorCode =
  | 'identity-mismatch' // the peer that answered is not the one the dial expected
  | 'denied' // the connection gate refused the peer
  | 'mode-off' // the node is off: nothing listens and nothing is dialled
  | 'not-connected' // no connection to that peer, and it is not one this node is reconnecting to
  | 'peer-closed' // the peer was closed (disconnected, refused, gave up reconnecting) while the frame waited
  | 'queue-full' // the peer's queue for that channel is full and enough callers already wait on it
  | 'frame-too-large' // a frame above the channel's ceiling
  | 'deadline' // a request's answer did not come in time
  | 'connection-lost' // the connection ended while the frame was being written; the caller may send it again
  | 'version-incompatible' // the peer speaks a different protocol major
  | 'hello-timeout' // the peer never said its version hello
  | 'wrong-mode' // the call needs another mode (nearby discovery runs only in lan mode)
  | 'stopped' // the node was stopped
  | 'listen-failed' // a listen address could not be opened
  | 'remote-error' // the peer's request handler failed
  | 'dial-failed' // no address of the peer could be reached
  | 'invalid-address' // a multiaddr that cannot be used for what was asked
  | 'invalid-frame' // bytes that are not a frame
  | 'frame-timeout' // a frame was begun and not finished in time, or a stream held data without progress
  | 'stream-overrun' // a peer sent more on a stream than that stream may carry (or anything back on one this node writes)
  | 'protocol-refused' // a stream of a protocol the peer may not open (protocols.ts), or one this node does not speak
  | 'rate-exceeded' // a peer sent frames this node must answer (pings, stream opens) faster than their rate
  | 'guard-unavailable' // the installed libp2p no longer has what the stream guard attaches to: refused, never run unguarded
  | 'aborted'; // the caller's signal ended the wait

export class NetError extends Error {
  readonly code: NetErrorCode;

  constructor(code: NetErrorCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'NetError';
    this.code = code;
  }
}

export const isNetError = (error: unknown, code?: NetErrorCode): error is NetError =>
  error instanceof NetError && (code === undefined || error.code === code);
