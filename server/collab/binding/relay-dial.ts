import type { ModeConfig, PeerNode } from '../net/index.js';

/**
 * The one seam for a replica's relays (Shared projects package 2D, third fix pass, item 3).
 *
 * A replica connects to its host and never needs to be reached. But 2A's modes that name relays (relay-only, and LAN with
 * relays) also take a reservation on each relay, so while a replica dials or waits with relays configured, it has a
 * `/p2p-circuit` address at each relay and anyone the relay serves can open a connection to it there. Those connections
 * reach 2A's gate, which the binding answers `false` for every inbound connection while no host is open, so they reach
 * no session; but the replica is reachable through the relay, which the state table used to deny.
 *
 * 2A offers no way yet to dial through a relay without reserving on it. When it does, this function asks for it: it is
 * given the mode the binding would set for a replica that only dials, and returns that mode with reservations turned off
 * (the one line marked below). Until then it returns the mode unchanged: today's behaviour, reservations included.
 *
 * What 2A would need to expose (docs/collab/progress/2D.md, "Third fix pass"): a mode option, for example
 * `reserve: false` on `relay-only` and on `lan` with `relays`, under which the node keeps the circuit transport so it can
 * dial `/p2p-circuit` addresses through the named relays (connecting to a relay on demand, and the relay's grant still
 * presented on that connection), makes no reservation, advertises no `/p2p-circuit` listen address, and reports each
 * relay as not reserving (a relay state such as `dial-only`) rather than `reserved`.
 */
export function dialThroughRelaysWithoutReservation(_node: PeerNode | null, config: ModeConfig): ModeConfig {
  // when 2A offers it: `return 'relays' in config && config.relays?.length ? { ...config, reserve: false } : config;`
  return config;
}
