import type { BackoffOptions } from './constants.js';

/**
 * A peer's connection state as a small typed state machine the page can later show (Shared projects package 2A,
 * 2026-11-22; docs/collab/BRIEF.md 5.2 names the states a person sees). Every change carries a reason code.
 */

export type PeerState = 'connecting' | 'connected-direct' | 'connected-relay' | 'reconnecting' | 'closed';

export type PeerReason =
  | 'dialing' // a dial the caller asked for is under way
  | 'inbound' // the peer connected to this node
  | 'connected' // the connection is up and both hellos agreed
  | 'route-changed' // a better or other route took over
  | 'connection-lost' // the last connection ended; this node is trying again
  | 'requested' // the caller disconnected the peer
  | 'remote-closed' // the peer ended the connection and this node is not the one that reconnects
  | 'mode-change' // the node's mode changed, which closes every connection
  | 'stopped' // the node was stopped
  | 'denied' // the connection gate refused the peer
  | 'identity-mismatch' // the answer came from another identity than the one expected
  | 'version-incompatible' // the peer's protocol major differs
  | 'hello-timeout' // the peer never said its hello
  | 'dial-failed' // the dial did not reach the peer
  | 'reconnect-exhausted' // every reconnect try failed
  | 'misbehaving'; // the peer broke the protocol's limits repeatedly (strikes) and its connections were closed

/** The changes the machine allows. Anything else is refused, so a late event cannot revive a closed peer by accident. */
export const PEER_TRANSITIONS: Readonly<Record<PeerState, readonly PeerState[]>> = {
  connecting: ['connected-direct', 'connected-relay', 'reconnecting', 'closed'],
  'connected-direct': ['connected-relay', 'reconnecting', 'closed'],
  'connected-relay': ['connected-direct', 'reconnecting', 'closed'],
  reconnecting: ['connected-direct', 'connected-relay', 'closed'],
  closed: ['connecting', 'connected-direct', 'connected-relay'],
};

export const canTransition = (from: PeerState, to: PeerState): boolean => PEER_TRANSITIONS[from].includes(to);

/** Reasons after which the node never reconnects by itself: the caller has to decide again. */
export const TERMINAL_REASONS: ReadonlySet<PeerReason> = new Set<PeerReason>(['requested', 'mode-change', 'stopped', 'denied', 'identity-mismatch', 'version-incompatible', 'reconnect-exhausted', 'misbehaving']);

export type Route = 'direct' | 'relay' | 'none';

export const routeOf = (state: PeerState): Route => state === 'connected-direct' ? 'direct' : state === 'connected-relay' ? 'relay' : 'none';

/** The wait before reconnect try `attempt` (0 for the first): grows by `factor` and never passes `maxMs`. */
export function backoffDelay(attempt: number, options: BackoffOptions): number {
  return Math.min(options.maxMs, Math.round(options.baseMs * Math.pow(options.factor, Math.max(0, attempt))));
}
