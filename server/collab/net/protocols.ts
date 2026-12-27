import { CHANNELS, PROTOCOL_PREFIX, SMALL_PROTOCOL_MAX_BYTES, SMALL_PROTOCOL_MAX_CHUNKS, CARRIER_MESSAGE_MAX_BYTES, LIBP2P_BUFFERED_MAX_CHUNKS, protocolFor } from './constants.js';

/**
 * Every protocol this node speaks, who may open it, what it may carry and for how long (Shared projects package 2A,
 * fix pass 3, 2026-11-22). The third review found that libp2p's circuit relay stop protocol was open to any admitted
 * peer, exempt from the guard's limits, and able to make this node start a relay reservation through that peer. So the
 * rules for every protocol now live in this one table, and one function (`admitStream`, run by libp2p for every stream
 * in both directions as global middleware, peer-node.ts) applies them. The node refuses to start when libp2p registers
 * a protocol this table does not list (peer-node.ts, `checkProtocols`), and the stream guard resets any stream whose
 * agreed protocol is not listed, as a backstop.
 *
 * `inbound` is who may open the protocol to this node, `outbound` whom this node may open it to:
 * - `anyone`: any peer the gate admitted (members, and configured relays, which pass by themselves).
 * - `relays`: configured relays only.
 * - `nobody`.
 *
 * `guard` is how the stream guard (stream-guard.ts) bounds what arrives on it:
 * - `own`: a collaboration channel; its reader copies every chunk and bounds itself (peer-node.ts readStream), and the
 *   guard bounds only what waits in libp2p's buffer before the reader attaches.
 * - `small`: SMALL_PROTOCOL_MAX_BYTES and SMALL_PROTOCOL_MAX_CHUNKS in all, compact copies.
 * - `carrier`: the circuit relay's streams. The first message from the far side (a stop request, a hop answer) may be at
 *   most CARRIER_MESSAGE_MAX_BYTES and is collected in one buffer; after it the stream carries a whole relayed connection,
 *   whose bytes go straight on into another guarded connection (its own ledger), and only what waits in libp2p's buffer
 *   is bounded.
 *
 * `strikeOnRefusal`: whether a peer opening it when it may not counts as a strike. Only where no honest node of ours
 * would ever do it: a stop stream from a peer that is not a configured relay, a hop stream to this node. The
 * direct-connection upgrade is refused in relay-only mode without a strike, since an honest peer in lan mode tries it.
 */

export type Opener = 'anyone' | 'relays' | 'nobody';
export type GuardClass = 'own' | 'small' | 'carrier';

export interface ProtocolRule {
  /** The exact protocol id; the relay exchange's rule matches the protocols an `exchangeWithRelay` call has open. */
  protocol: string;
  name: string;
  inbound: Opener;
  outbound: Opener;
  /** Refused both ways outside lan mode. */
  lanOnly: boolean;
  guard: GuardClass;
  /** What may arrive on one stream of it, in words, for the notes and the diagnostics. */
  inboundBound: string;
  /** How long an inbound stream of it may stay open at most; null where the frame clocks or the carried connection decide. */
  deadlineMs: number | null;
  strikeOnRefusal: boolean;
}

export const IDENTIFY_PROTOCOL = '/ipfs/id/1.0.0';
export const IDENTIFY_PUSH_PROTOCOL = '/ipfs/id/push/1.0.0';
export const PING_PROTOCOL = '/ipfs/ping/1.0.0';
export const DCUTR_PROTOCOL = '/libp2p/dcutr';
export const HOP_PROTOCOL = '/libp2p/circuit/relay/0.2.0/hop';
export const STOP_PROTOCOL = '/libp2p/circuit/relay/0.2.0/stop';
/** The table's name for the protocols `exchangeWithRelay` opens: whatever the caller names, while the call runs. */
export const RELAY_EXCHANGE_RULE = '(relay exchange)';

const small = `${SMALL_PROTOCOL_MAX_BYTES} bytes or ${SMALL_PROTOCOL_MAX_CHUNKS} pieces in all`;
const carrier = `first message at most ${CARRIER_MESSAGE_MAX_BYTES} bytes in one buffer; then ${LIBP2P_BUFFERED_MAX_CHUNKS} pieces in libp2p's buffer`;

export const PROTOCOL_TABLE: readonly ProtocolRule[] = [
  { protocol: IDENTIFY_PROTOCOL, name: 'identify', inbound: 'anyone', outbound: 'anyone', lanOnly: false, guard: 'small', inboundBound: small, deadlineMs: 10_000, strikeOnRefusal: false },
  // Not registered here (libp2p's identify-push is a separate service this node does not run): listed so that an
  // honest peer pushing is refused at negotiation, without a strike.
  { protocol: IDENTIFY_PUSH_PROTOCOL, name: 'identify push', inbound: 'nobody', outbound: 'nobody', lanOnly: false, guard: 'small', inboundBound: 'refused at negotiation', deadlineMs: null, strikeOnRefusal: false },
  { protocol: PING_PROTOCOL, name: 'ping', inbound: 'anyone', outbound: 'anyone', lanOnly: false, guard: 'small', inboundBound: small, deadlineMs: 15_000, strikeOnRefusal: false },
  { protocol: DCUTR_PROTOCOL, name: 'direct-connection upgrade', inbound: 'anyone', outbound: 'anyone', lanOnly: true, guard: 'small', inboundBound: small, deadlineMs: 15_000, strikeOnRefusal: false },
  { protocol: HOP_PROTOCOL, name: 'circuit relay hop', inbound: 'nobody', outbound: 'relays', lanOnly: false, guard: 'carrier', inboundBound: carrier, deadlineMs: null, strikeOnRefusal: true },
  { protocol: STOP_PROTOCOL, name: 'circuit relay stop', inbound: 'relays', outbound: 'nobody', lanOnly: false, guard: 'carrier', inboundBound: carrier, deadlineMs: null, strikeOnRefusal: true },
  ...CHANNELS.map((channel): ProtocolRule => ({ protocol: protocolFor(channel), name: `collaboration ${channel}`, inbound: 'anyone', outbound: 'anyone', lanOnly: false, guard: 'own', inboundBound: 'the channel reader\'s own bounds (frame ceiling, high water, one window)', deadlineMs: null, strikeOnRefusal: true })),
  { protocol: RELAY_EXCHANGE_RULE, name: 'relay exchange (service grant)', inbound: 'nobody', outbound: 'relays', lanOnly: false, guard: 'small', inboundBound: `${small}; the call itself takes at most its maxReplyBytes`, deadlineMs: null, strikeOnRefusal: false },
];

const byProtocol = new Map(PROTOCOL_TABLE.filter((rule) => rule.protocol !== RELAY_EXCHANGE_RULE).map((rule) => [rule.protocol, rule]));
const exchangeRule = PROTOCOL_TABLE.find((rule) => rule.protocol === RELAY_EXCHANGE_RULE)!;

/** The rule for a protocol, given which protocols an `exchangeWithRelay` call has open right now; undefined if unlisted. */
export function ruleFor(protocol: string, exchangeOpen: (protocol: string) => boolean): ProtocolRule | undefined {
  const rule = byProtocol.get(protocol);
  if (rule) return rule;
  // A relay exchange never names a collaboration protocol (exchangeWithRelay refuses it), so it cannot shadow one.
  if (!protocol.startsWith(PROTOCOL_PREFIX) && exchangeOpen(protocol)) return exchangeRule;
  return undefined;
}

export interface AdmissionContext {
  direction: 'inbound' | 'outbound';
  /** Whether the remote peer is one of the current mode's configured relays. */
  remoteIsRelay: boolean;
  lanMode: boolean;
  exchangeOpen(protocol: string): boolean;
}

export type Admission = { ok: true; rule: ProtocolRule } | { ok: false; rule: ProtocolRule | undefined; strike: boolean; why: string };

/** Whether a stream of `protocol` may run on this connection in this direction. Pure, so it can be tested alone. */
export function admitProtocol(protocol: string, context: AdmissionContext): Admission {
  const rule = ruleFor(protocol, context.exchangeOpen);
  // Unlisted: an inbound one is a strike (a listed protocol is the only kind this node ever agrees); an outbound one is
  // this node's own mistake and only refused.
  if (!rule) return { ok: false, rule, strike: context.direction === 'inbound', why: `${protocol.slice(0, 80)} is not a protocol this node speaks.` };
  const opener = context.direction === 'inbound' ? rule.inbound : rule.outbound;
  if (opener === 'nobody') return { ok: false, rule, strike: context.direction === 'inbound' && rule.strikeOnRefusal, why: `Nobody may open ${rule.name} ${context.direction === 'inbound' ? 'to' : 'from'} this node.` };
  if (opener === 'relays' && !context.remoteIsRelay) return { ok: false, rule, strike: context.direction === 'inbound' && rule.strikeOnRefusal, why: `Only a configured relay may ${context.direction === 'inbound' ? 'open' : 'be opened'} ${rule.name}.` };
  if (rule.lanOnly && !context.lanMode) return { ok: false, rule, strike: false, why: `${rule.name} runs only in lan mode.` };
  return { ok: true, rule };
}
