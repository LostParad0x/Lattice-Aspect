import net from 'node:net';
import os from 'node:os';
import { createLibp2p } from 'libp2p';
import type { Libp2p } from 'libp2p';
import { tcp } from '@libp2p/tcp';
import { webSockets } from '@libp2p/websockets';
import { noise } from '@libp2p/noise';
import { identify } from '@libp2p/identify';
import { ping } from '@libp2p/ping';
import { circuitRelayServer, RELAY_V2_HOP_CODEC, RELAY_V2_STOP_CODEC } from '@libp2p/circuit-relay-v2';
import type { CircuitRelayService } from '@libp2p/circuit-relay-v2';
import type { Connection, MultiaddrConnection, PeerId, PrivateKey, Stream } from '@libp2p/interface';
import type { Multiaddr } from '@multiformats/multiaddr';
import { BudgetBook } from './budgets.js';
import type { RelayConfig } from './config.js';
import { FrontGate, type Ticket } from './front-gate.js';
import { effective, type GrantClaims, type GrantStore } from './grants.js';
import { shortPeer, type Logger } from './log.js';
import type { Metrics } from './metrics.js';
import { clientKey } from './net-addr.js';
import { RateLimiter } from './ratelimit.js';
import { statePaths } from './state.js';
import { startTcpFront, type TcpFront } from './tcp-front.js';
import { encodeFrame, FrameTimeoutError, GRANT_PROTOCOL, NOTICE_PROTOCOL, readFrame, type GrantReply, type RelayNotice } from './wire.js';
import { freeLoopbackPort, proxyWatch, startWsFront, type WsFront } from './ws-front.js';
import { checkYamuxGuard, relayYamux } from './yamux-guard.js';

/**
 * The relay: a libp2p node running the Circuit Relay v2 server over TCP and WebSockets with Noise and yamux, identify
 * and ping. It forwards encrypted peer traffic and nothing else: it never dials out, never runs a DHT or discovery, and
 * relays only between peers that showed it a valid service grant.
 *
 * How unauthorised peers are refused. The relay server module (@libp2p/circuit-relay-v2 4.2.17) has no hook of its own
 * for authorising a reservation, but before accepting one it asks the node's connection gater
 * (`denyInboundRelayReservation`), and before joining two peers it asks again (`denyOutboundRelayedConnection`):
 *   - with RELAY_REQUIRE_DIALER_GRANT on (the default), every hop stream (reserve or connect) from a peer without a
 *     grant is answered PERMISSION_DENIED by this module before the relay server reads it, after the same wait for a
 *     late grant either way. The server looks up the destination's reservation before it asks the gater, so a grantless
 *     dialer would otherwise learn from NO_RESERVATION against PERMISSION_DENIED which peer ids hold a reservation;
 *   - a reservation is allowed only for a peer bound to a valid grant through the grant protocol (src/wire.ts), within
 *     that grant's reservation count. A reservation that arrives before its grant waits up to RELAY_GRANT_WAIT_MS for it;
 *   - a relayed connection is allowed only between a destination and a dialer that both hold valid grants (unless the
 *     operator turned RELAY_REQUIRE_DIALER_GRANT off), within the dialer grant's byte budget, the limits on new relayed
 *     connections per minute (per destination, for dialers it has not exchanged with before, and per dialer grant) and
 *     the limit on relayed connections open at once per peer. The destination grant's lower byte and duration limits
 *     are applied to the connection.
 *
 * How the connection slots are kept (first fix pass, then the second, 2026-11-22):
 *   - every new socket reaches libp2p through a front (src/ws-front.ts, src/tcp-front.ts) and its gate
 *     (src/front-gate.ts): per-client and global limits on sockets still in the handshake, a deadline for finishing it,
 *     and places reserved for clients that recently presented a valid grant, so stalled handshakes cannot fill libp2p's
 *     pending count and lock everyone out;
 *   - admission (`denyInboundConnection`) holds grantless connections to a few per client and a share of the total;
 *   - after Noise, a peer id may hold RELAY_MAX_CONNECTIONS_PER_PEER connections and the peers of one grant together a
 *     capped number, never more than RELAY_GRANT_SHARE_PERCENT of all slots, grant or no grant (the newest over a cap is
 *     refused or closed);
 *   - a grantless connection is closed after RELAY_UNBOUND_IDLE_SECONDS unless it carries a relayed connection the
 *     gater allowed, and after RELAY_UNBOUND_MAX_AGE_SECONDS whatever it carries.
 *
 * Who pays (third fix pass, 2026-11-22). Bytes are counted on the relay's stop stream to the destination, which carries
 * both directions, and each direction is charged to the grant of the end that SENT the bytes: what the dialer writes to
 * the grant the dialer presented, what the destination writes to the destination's grant. (A dialer without a grant,
 * let in only with RELAY_REQUIRE_DIALER_GRANT off, has no budget: its bytes are charged to the destination's grant.) So
 * neither end can spend the other's budget, whichever of them dialed. When an end's grant passes its budget, that end
 * can no longer send: the relayed connection is reset, new relayed connections from it are refused (`budget-spent`) and
 * so are new ones to it (`destination-budget-spent`), until enough of the sliding window has passed (src/budgets.ts).
 * Both ends are told why on the notice protocol (src/wire.ts): "budget-spent" to the end whose grant ran out,
 * "peer-budget-spent" to the other.
 *
 * Memory held for strangers (third fix pass). Every byte a socket sends before its peer is bound to a grant is counted
 * by the fronts against a per-socket allowance and a whole-process total (src/front-gate.ts); libp2p's WebSocket server
 * keeps at most WS_MAX_PAYLOAD of an unfinished frame (the `ws` default was 100 MiB); yamux refuses a data frame longer
 * than its largest receive window as soon as the header is read, and holds a capped number of streams
 * (src/yamux-guard.ts). docs/collab/progress/2B.md lists every input with its bound.
 */
export interface Relay {
  node: Libp2p<{ relay: CircuitRelayService }>;
  peerId: PeerId;
  /** The addresses peers are told to use, each ending in /p2p/<relay peer id>. */
  addresses(): string[];
  /** The public TCP port (the front), when TCP is on. */
  tcpPort(): number | undefined;
  /** The public WebSocket port (the front), when WebSockets are on. */
  wsPort(): number | undefined;
  listening(): boolean;
  boundPeers(): number;
  /** Rereads revocations and drops every binding whose grant is revoked or expired, hanging up on those peers. */
  sweepGrants(): Promise<number>;
  /** The size of every map the relay keeps, for the leak tests. */
  sizes(): Record<string, number>;
  stop(): Promise<void>;
}

interface Binding { grant: GrantClaims; peer: PeerId }
type Waiter = (b: Binding | undefined) => void;
/**
 * A relayed connection the gater allowed, matched to its stop stream by both ends. Each end's grant pays for the bytes
 * that end sends; `srcGrant` is undefined for a grantless dialer (whose bytes the destination's grant pays for).
 */
interface Pair { src: string; srcPeer: PeerId; srcBytes: Uint8Array; dst: string; srcGrant: GrantClaims | undefined; dstGrant: GrantClaims; at: number }

export interface RelayOptions { config: RelayConfig; grants: GrantStore; privateKey: PrivateKey; log: Logger; metrics: Metrics; now?: () => number }

const listenAddr = (host: string, port: number, ws: boolean) => `/${net.isIPv6(host) ? 'ip6' : 'ip4'}/${host}/tcp/${port}${ws ? '/ws' : ''}`;
/** Host and port of a connection's address, without the peer id part. */
function hostPort(addr: Multiaddr): { host: string; port: number } | undefined {
  const m = /^\/(?:ip4|ip6|dns4|dns6)\/([^/]+)\/tcp\/(\d+)/.exec(addr.toString());
  return m ? { host: m[1]!, port: Number(m[2]) } : undefined;
}
const LOOPBACK = new Set(['127.0.0.1', '::1']);
/** A relayed connection the gater allowed has its stop stream opened within this time, or the pairing is dropped. */
const PAIR_WAIT_MS = 35_000;
/** Most dialer and destination pairs remembered as having exchanged bytes (oldest forgotten first). */
const EXCHANGED_MAX = 50_000;
/**
 * The largest WebSocket message libp2p's WebSocket server will keep while it arrives (the `ws` default is 100 MiB, held
 * whole until the frame ends). What travels over a libp2p WebSocket is Noise frames: at most 65,535 bytes of ciphertext
 * after a 2-byte length, and js-libp2p sends the length and the ciphertext as separate messages, so its largest message
 * is 65,535 bytes. Twice a whole Noise frame leaves room for an implementation that sends a frame and its length
 * together; yamux frames travel inside Noise and do not change this.
 */
export const WS_MAX_PAYLOAD = 128 * 1024;
/** How long the relay spends handing a notice to a peer before giving up (it is a courtesy, never waited on). */
const NOTICE_TIMEOUT_MS = 3000;
/** HopMessage { type: STATUS, status: PERMISSION_DENIED (202) }, length-prefixed, as the relay server writes it. */
const HOP_PERMISSION_DENIED = Uint8Array.from([5, 0x08, 0x02, 0x28, 0xca, 0x01]);

/** Reads a protobuf varint; undefined when the bytes end first. */
function varint(b: Uint8Array, at: number): [number, number] | undefined {
  let v = 0, shift = 0;
  for (let i = at; i < b.length && shift < 35; i++) { v += (b[i]! & 0x7f) * 2 ** shift; shift += 7; if (!(b[i]! & 0x80)) return [v, i + 1]; }
  return undefined;
}

/**
 * The source peer's multihash in the relay's own StopMessage (`{ type: CONNECT, peer: { id }, limit }`, length-prefixed),
 * which is the first thing the relay server writes on a stop stream. Undefined when it cannot be read.
 */
export function stopMessageSource(frame: Uint8Array): Uint8Array | undefined {
  const len = varint(frame, 0);
  if (!len || frame.length < len[1] + len[0]) return undefined;
  const msg = frame.subarray(len[1], len[1] + len[0]);
  for (let at = 0; at < msg.length;) {
    const tag = varint(msg, at); if (!tag) return undefined;
    at = tag[1];
    const field = Math.floor(tag[0] / 8), wire = tag[0] & 7;
    if (wire === 0) { const v = varint(msg, at); if (!v) return undefined; at = v[1]; continue; }
    if (wire !== 2) return undefined;
    const l = varint(msg, at); if (!l) return undefined;
    const body = msg.subarray(l[1], l[1] + l[0]);
    at = l[1] + l[0];
    if (field !== 2) continue;
    // Peer { id = 1 (bytes), addrs = 2 (repeated bytes) }
    for (let p = 0; p < body.length;) {
      const t = varint(body, p); if (!t) return undefined;
      const pl = varint(body, t[1]); if (!pl || (t[0] & 7) !== 2) return undefined;
      if (t[0] >> 3 === 1) return body.subarray(pl[1], pl[1] + pl[0]);
      p = pl[1] + pl[0];
    }
  }
  return undefined;
}

const sameBytes = (a: Uint8Array, b: Uint8Array) => a.length === b.length && a.every((x, i) => x === b[i]);
const pairKey = (a: string, b: string) => (a < b ? `${a}|${b}` : `${b}|${a}`);
const byOpen = (a: Connection, b: Connection) => a.timeline.open - b.timeline.open;

/** Addresses for the fronts when the operator announced none: the listen host, or this host's own addresses for a wildcard. */
function frontAddresses(host: string, ports: { tcp?: number; ws?: number }): string[] {
  let hosts = [host];
  if (host === '0.0.0.0' || host === '::') {
    const family = host === '::' ? 'IPv6' : 'IPv4';
    hosts = Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === family && !i.address.startsWith('fe80')).map((i) => i!.address);
  }
  const out: string[] = [];
  for (const h of hosts) {
    if (ports.tcp !== undefined) out.push(listenAddr(h, ports.tcp, false));
    if (ports.ws !== undefined) out.push(listenAddr(h, ports.ws, true));
  }
  return out;
}

export async function startRelay(opts: RelayOptions): Promise<Relay> {
  const { config, grants, log, metrics } = opts;
  const now = opts.now ?? Date.now;
  const bindings = new Map<string, Binding>();
  const waiters = new Map<string, Set<Waiter>>();
  const presentations = new RateLimiter({ now });
  const destinationRate = new RateLimiter({ now });
  const dialerRate = new RateLimiter({ now });
  /** Notices about refusals, per dialer: a dialer that keeps dialing a spent destination is told a few times a minute. */
  const noticeRate = new RateLimiter({ now });
  /** Relayed connections allowed but whose stop stream is not open yet, and those open, by peer. */
  let pendingPairs: Pair[] = [];
  const liveFrom = new Map<string, number>(), liveTo = new Map<string, number>();
  /** Dialer and destination pairs that have had a relayed connection carry bytes both ways (bounded, oldest out). */
  const exchanged = new Map<string, number>();
  const budgets = new BudgetBook({ file: statePaths(config.stateDir).budgets, windowMs: config.grantBudgetWindowSeconds * 1000, now });
  const gate = new FrontGate({
    perClient: config.pendingPerClient, max: config.pendingMax, reserved: config.pendingReserved, deadlineMs: config.handshakeDeadlineMs,
    ratePerSecond: config.connectionsPerSecondPerHost, recentMs: config.recentGrantMinutes * 60_000, recentMax: config.recentGrantClients,
    unboundBytesPerSocket: config.unboundMaxBytes, unboundBytesTotal: config.unboundBytesTotal, now,
  });
  let wsFront: WsFront | undefined;
  let tcpFront: TcpFront | undefined;
  let started = false;
  const maxUnbound = Math.max(1, Math.floor((config.maxConnections * config.unboundSharePercent) / 100));
  const grantShareCap = Math.max(1, Math.floor((config.maxConnections * config.grantSharePercent) / 100));

  const refusedReservation = metrics.counter('relay_reservations_refused_total', 'Reservation requests refused before the relay took them, by reason');
  const allowedReservation = metrics.counter('relay_reservations_allowed_total', 'Reservation requests allowed by grant');
  const refusedHop = metrics.counter('relay_hop_refused_total', 'Hop streams (reserve or connect) refused before the relay server read them, by reason');
  const refusedConnect = metrics.counter('relay_connections_refused_total', 'Relayed connection requests refused, by reason');
  const allowedConnect = metrics.counter('relay_connections_allowed_total', 'Relayed connection requests allowed');
  const presented = metrics.counter('relay_grant_presentations_total', 'Grant presentations, by result');
  const closedUnbound = metrics.counter('relay_idle_connections_closed_total', 'Connections without a grant closed, by reason (idle, max-age)');
  const refusedInbound = metrics.counter('relay_inbound_refused_total', 'New connections refused at the fronts or at admission, or closed over a cap, by reason');
  const admittedInbound = metrics.counter('relay_inbound_admitted_total', 'New connections admitted by the connection gater');
  const relayedBytes = metrics.counter('relay_relayed_bytes_total', 'Bytes carried by relayed connections, both directions');
  const budgetResets = metrics.counter('relay_budget_resets_total', 'Relayed connections reset because a grant spent its byte budget, by the end whose grant it was (dialer, destination)');
  const noticesSent = metrics.counter('relay_notices_total', 'Notices handed to peers on the notice protocol, by reason and result (sent, failed: the peer does not speak it or went away)');

  const loaded = budgets.load();
  if (loaded.error) log.warn('the budget file could not be read; budgets start empty', { error: loaded.error });
  else if (loaded.loaded) log.info('grant budgets loaded', { grants: loaded.loaded });

  const valid = (b: Binding) => b.grant.exp * 1000 > now() && !grants.isRevoked(b.grant.id);
  const add = (m: Map<string, number>, k: string, by: number) => { const v = (m.get(k) ?? 0) + by; if (v > 0) m.set(k, v); else m.delete(k); };
  const devicesFor = (g: GrantClaims) => Math.min(config.maxPeersPerGrantLimit, g.lim?.devices ?? config.maxPeersPerGrant);
  const budgetFor = (g: GrantClaims) => effective(g, 'budgetBytes', config.grantBudgetBytes);
  const grantCap = (g: GrantClaims) => Math.max(1, Math.min(config.maxConnectionsPerGrant ?? devicesFor(g) * config.maxConnectionsPerPeer, grantShareCap));
  const spent = (g: GrantClaims) => budgets.used(g.id) >= budgetFor(g);

  /**
   * Hands a peer one notice on the notice protocol over a connection it already has (the relay never dials). A courtesy:
   * a peer that does not speak the protocol, or has gone, simply does not get it; nothing waits on it, and at most two
   * notice streams are open on a connection at once.
   */
  const notify = (peer: PeerId, notice: RelayNotice) => {
    const conn = node.getConnections(peer).find((c) => c.status === 'open');
    if (!conn) return;
    void (async () => {
      try {
        const s = await conn.newStream(NOTICE_PROTOCOL, { signal: AbortSignal.timeout(NOTICE_TIMEOUT_MS), runOnLimitedConnection: true, maxOutboundStreams: 2 });
        s.send(encodeFrame(notice));
        await s.close({ signal: AbortSignal.timeout(NOTICE_TIMEOUT_MS) });
        noticesSent({ reason: notice.reason, result: 'sent' });
      } catch {
        noticesSent({ reason: notice.reason, result: 'failed' });
      }
    })();
  };

  /** Stops counting a peer's sockets against the allowance for strangers: it holds a grant (or was let relay without). */
  const releaseMeter = (peer: PeerId) => { for (const c of node.getConnections(peer)) ticketFor(c.remoteAddr)?.bound(); };

  const prune = () => {
    const t = now();
    if (pendingPairs.length) pendingPairs = pendingPairs.filter((p) => t - p.at < PAIR_WAIT_MS);
  };

  const waitForBinding = (key: string, ms: number) => new Promise<Binding | undefined>((resolve) => {
    const set = waiters.get(key) ?? new Set<Waiter>();
    waiters.set(key, set);
    const done: Waiter = (b) => { clearTimeout(timer); set.delete(done); if (!set.size) waiters.delete(key); resolve(b); };
    const timer = setTimeout(() => done(undefined), ms);
    set.add(done);
  });

  /** Removes a peer's reservation and stops its timer (the server module does not stop it on removal). */
  const dropReservation = (peer: PeerId) => {
    const r = node.services.relay.reservations.get(peer);
    if (!r) return;
    r.signal.clear();
    node.services.relay.reservations.delete(peer);
  };

  /** The front's gate ticket for a connection address, when the connection came through a front (they all do). */
  function ticketFor(addr: Multiaddr): Ticket | undefined {
    const hp = hostPort(addr);
    if (!hp || !LOOPBACK.has(hp.host)) return undefined;
    return addr.toString().includes('/ws') ? wsFront?.ticketFor(hp.port) : tcpFront?.ticketFor(hp.port);
  }
  /** The client key a connection belongs to: the front's record for its loopback port, or its own host. */
  function clientFor(addr: Multiaddr): string {
    const t = ticketFor(addr);
    if (t) return t.key;
    const hp = hostPort(addr);
    return hp ? clientKey(hp.host) : addr.toString();
  }

  /**
   * Admission, after the front's gate: grantless connections per client and in total. Connections still upgrading count
   * from the moment this admits them until they open or end, however they end (the gate's ticket releases them), so a
   * failed upgrade leaves nothing behind.
   */
  async function denyInbound(maConn: MultiaddrConnection): Promise<boolean> {
    let ticket = ticketFor(maConn.remoteAddr);
    // the TCP front records the loopback port when its own connect completes, and libp2p's listener may see the same
    // connection a moment before that: wait a few turns of the event loop for the record (never long: both ends are here)
    const hp = hostPort(maConn.remoteAddr);
    for (let i = 0; !ticket && hp && LOOPBACK.has(hp.host) && i < 50; i++) { await new Promise((r) => setTimeout(r, i < 10 ? 0 : 5)); ticket = ticketFor(maConn.remoteAddr); }
    const client = ticket?.key ?? clientFor(maConn.remoteAddr);
    const refuse = (reason: string) => { refusedInbound({ reason }); log.debug('connection refused at admission', { reason }); return true; };
    let unbound = gate.gatedTotal(), mine = gate.gatedFor(client);
    const open: Connection[] = [];
    for (const c of node.getConnections()) {
      if (c.status !== 'open' || bindings.has(c.remotePeer.toString())) continue;
      unbound++;
      open.push(c);
      if (clientFor(c.remoteAddr) === client) mine++;
    }
    if (mine >= config.unboundPerAddress) return refuse('address-full');
    // a client that presented a valid grant recently is not held back by strangers filling the grantless share. Anyone
    // else, when the share is full, gets in by closing the OLDEST grantless connection (third fix pass): refusing the
    // newcomer let a few addresses reconnecting every few seconds keep out every member who was new or whose address had
    // changed; now an attacker must reconnect faster than honest clients arrive and present their grants (milliseconds).
    // A connection carrying a relayed connection the relay allowed goes last
    if (unbound >= maxUnbound && !gate.isRecent(client)) {
      open.sort(byOpen);
      const victim = open.find((c) => !(liveFrom.get(c.remotePeer.toString()) ?? 0)) ?? open[0];
      if (!victim) return refuse('unbound-full');
      closedUnbound({ reason: 'evicted' });
      log.debug('oldest connection without a grant closed to make room', { peer: shortPeer(victim.remotePeer) });
      victim.abort(new Error('closed: the share for connections without a grant is full (oldest closed first)'));
    }
    ticket?.gated();
    admittedInbound();
    return false;
  }

  const connectionsOfGrant = (id: string) => { const out: Connection[] = []; for (const b of bindings.values()) if (b.grant.id === id) out.push(...node.getConnections(b.peer)); return out; };

  /** After Noise, before the connection exists: a peer id and a grant may hold only so many connections. */
  function denyUpgraded(peer: PeerId): boolean {
    const refuse = (reason: string) => { refusedInbound({ reason }); log.debug('connection refused over a cap', { peer: shortPeer(peer), reason }); return true; };
    if (node.getConnections(peer).length >= config.maxConnectionsPerPeer) return refuse('peer-full');
    const b = bindings.get(peer.toString());
    if (b && valid(b) && connectionsOfGrant(b.grant.id).length >= grantCap(b.grant)) return refuse('grant-full');
    return false;
  }

  /**
   * The same caps once a connection is open or a peer binds a grant, closing the newest connections over them. Needed as
   * well as the refusal above: two upgrades finishing together both pass it, and a peer can bind a grant that already
   * has connections.
   */
  function enforceCaps(peer: PeerId, extra?: Connection): void {
    const close = (list: Connection[], cap: number, reason: string) => {
      for (const c of list.sort(byOpen).slice(cap)) { if (c.status !== 'open') continue; refusedInbound({ reason }); log.info('connection closed over a cap', { peer: shortPeer(c.remotePeer), reason }); c.abort(new Error(`closed: ${reason}`)); }
    };
    const mine = node.getConnections(peer);
    if (extra && !mine.includes(extra)) mine.push(extra);
    close(mine.filter((c) => c.status === 'open'), config.maxConnectionsPerPeer, 'peer-full');
    const b = bindings.get(peer.toString());
    if (!b) return;
    const all = connectionsOfGrant(b.grant.id);
    if (extra && !all.includes(extra)) all.push(extra);
    close(all.filter((c) => c.status === 'open'), grantCap(b.grant), 'grant-full');
  }

  async function denyReservation(peer: PeerId): Promise<boolean> {
    const key = peer.toString();
    let b = bindings.get(key);
    if (!b && config.grantWaitMs > 0) b = await waitForBinding(key, config.grantWaitMs);
    if (!b) { refusedReservation({ reason: 'no-grant' }); log.info('reservation refused', { peer: shortPeer(peer), reason: 'no-grant' }); return true; }
    if (!valid(b)) { bindings.delete(key); refusedReservation({ reason: 'grant-ended' }); log.info('reservation refused', { peer: shortPeer(peer), reason: 'grant-ended' }); return true; }
    const limit = effective(b.grant, 'reservations', config.maxReservationsPerGrant);
    let held = 0;
    for (const [k, other] of bindings) if (k !== key && other.grant.id === b.grant.id && node.services.relay.reservations.has(other.peer)) held++;
    if (held >= limit) { refusedReservation({ reason: 'grant-full' }); log.info('reservation refused', { peer: shortPeer(peer), reason: 'grant-full', grantId: b.grant.id }); return true; }
    allowedReservation();
    log.info('reservation allowed', { peer: shortPeer(peer), grantId: b.grant.id });
    return false;
  }

  async function denyConnect(src: PeerId, dst: PeerId): Promise<boolean> {
    prune();
    const refuse = (reason: string) => { refusedConnect({ reason }); log.info('relayed connection refused', { from: shortPeer(src), to: shortPeer(dst), reason }); return true; };
    const [s, d] = [src.toString(), dst.toString()];
    const db = bindings.get(d);
    if (!db || !valid(db)) { dropReservation(dst); return refuse('destination-grant'); }
    const sb = bindings.get(s);
    const sValid = sb !== undefined && valid(sb);
    if (config.requireDialerGrant && !sValid) return refuse('dialer-grant');
    // each end pays for what it sends. A grantless dialer (only with RELAY_REQUIRE_DIALER_GRANT off) has no budget, so
    // the destination's grant pays for its bytes as well: the operator chose to let such dialers in
    const dialerPays = sValid ? sb!.grant : db.grant;
    if (spent(dialerPays)) return refuse('budget-spent');
    // a destination whose grant is spent cannot send, not even its half of the handshake: refused, and the dialer is told
    if (spent(db.grant)) {
      if (noticeRate.take(s, 6)) notify(src, { v: 1, event: 'relayed-connection-refused', reason: 'peer-budget-spent', peer: d });
      return refuse('destination-budget-spent');
    }
    const perPeer = config.maxRelayedPerPeer;
    const pendingTo = pendingPairs.filter((p) => p.dst === d).length, pendingFrom = pendingPairs.filter((p) => p.src === s).length;
    if ((liveTo.get(d) ?? 0) + pendingTo >= perPeer) return refuse('destination-busy');
    if ((liveFrom.get(s) ?? 0) + pendingFrom >= perPeer) return refuse('dialer-busy');
    // new relayed connections a minute: per dialer grant always, and per destination from dialers it has not exchanged
    // bytes with before, so a stranger cannot use up the destination's allowance and lock out the peers it works with
    if (sValid && !dialerRate.take(sb!.grant.id, config.connectsPerDestinationPerMinute)) return refuse('dialer-rate');
    if (!exchanged.has(pairKey(s, d)) && !destinationRate.take(d, config.connectsPerDestinationPerMinute)) return refuse('destination-rate');
    const r = node.services.relay.reservations.get(dst);
    if (r) {
      // the grant may lower the relay's byte and duration limits for connections to its holder, never raise them
      const bytes = effective(db.grant, 'relayBytes', config.connectionMaxBytes);
      const seconds = effective(db.grant, 'relaySeconds', config.connectionMaxSeconds);
      r.limit = { data: BigInt(bytes), duration: seconds * 1000 };
    }
    pendingPairs.push({ src: s, srcPeer: src, srcBytes: src.toMultihash().bytes, dst: d, srcGrant: sValid ? sb!.grant : undefined, dstGrant: db.grant, at: now() });
    // a grantless dialer the operator lets relay sends its relayed bytes over its own connection: it is no longer held to
    // the allowance for strangers, which would cut it off after a few kilobytes (its connection still ends at max age)
    if (!sValid) releaseMeter(src);
    allowedConnect();
    log.info('relayed connection allowed', { from: shortPeer(src), to: shortPeer(dst) });
    return false;
  }

  const listen: string[] = [];
  // libp2p's own listeners sit on loopback behind the fronts, which own the public ports
  const innerTcpPort = config.tcpPort !== undefined ? await freeLoopbackPort() : undefined;
  const innerWsPort = config.wsPort !== undefined ? await freeLoopbackPort() : undefined;
  if (innerTcpPort !== undefined) listen.push(listenAddr('127.0.0.1', innerTcpPort, false));
  if (innerWsPort !== undefined) listen.push(listenAddr('127.0.0.1', innerWsPort, true));

  const onRefused = (reason: string) => refusedInbound({ reason });
  const stopFronts = async () => { await wsFront?.close(); await tcpFront?.close(); };
  try {
    // the fronts start first, so their public ports are known for the addresses libp2p announces; a socket that arrives
    // before libp2p listens is simply refused by the loopback port and closed
    if (innerTcpPort !== undefined) tcpFront = await startTcpFront({ host: config.listenHost, port: config.tcpPort!, innerPort: innerTcpPort, maxSockets: config.maxConnections, gate, log, onRefused });
    if (innerWsPort !== undefined) {
      wsFront = await startWsFront({
        host: config.listenHost, port: config.wsPort!, innerPort: innerWsPort, trustProxy: config.trustProxy, trustedProxies: config.trustedProxies,
        maxSockets: config.maxConnections, gate, log, onRefused, watch: proxyWatch(metrics, log, 'websocket'),
      });
    }
  } catch (error) {
    await stopFronts();
    throw error;
  }
  const announce = config.announce.length ? config.announce : frontAddresses(config.listenHost, { tcp: tcpFront?.port(), ws: wsFront?.port() });

  let node: Libp2p<{ relay: CircuitRelayService }>;
  try {
    // the yamux frame guard reads yamux internals: prove it on this yamux before anyone can connect, or refuse to start
    checkYamuxGuard();
    node = await createLibp2p({
      privateKey: opts.privateKey,
      addresses: { listen, announce },
      transports: [tcp(), webSockets()],
      connectionEncrypters: [noise()],
      // a peer of the relay opens identify, ping, two grant presentations and its hop streams; yamux would allow 1000
      streamMuxers: [relayYamux({ maxInboundStreams: config.maxRelayedPerPeer + 16 })],
      connectionManager: {
        maxConnections: config.maxConnections,
        // admission limits each real client; libp2p's own per-host limit would lump every client together under the
        // fronts' loopback address, so it is set out of the way
        inboundConnectionThreshold: 100_000,
        // the second line behind the gate: the gate keeps sockets still in the handshake to RELAY_PENDING_MAX, so this
        // is never what refuses a connection, and an upgrade the gate somehow missed still ends a little after its deadline
        maxIncomingPendingConnections: config.pendingMax + 16,
        inboundUpgradeTimeout: config.handshakeDeadlineMs + 1000,
      },
      connectionGater: {
        // the relay only answers: it has no reason to open a connection to anyone, so it never does
        denyDialMultiaddr: () => true,
        denyInboundConnection: denyInbound,
        denyInboundUpgradedConnection: (peer: PeerId) => denyUpgraded(peer),
        denyInboundRelayReservation: denyReservation,
        denyOutboundRelayedConnection: denyConnect,
      },
      services: {
        identify: identify(),
        ping: ping(),
        relay: circuitRelayServer({
          // one hop stream per live relayed connection plus room for a reservation; a peer cannot hold dozens open
          maxInboundHopStreams: config.maxRelayedPerPeer + 2,
          reservations: {
            maxReservations: config.maxReservations,
            reservationTtl: config.reservationTtlSeconds * 1000,
            applyDefaultLimit: true,
            defaultDurationLimit: config.connectionMaxSeconds * 1000,
            defaultDataLimit: BigInt(config.connectionMaxBytes),
          },
        }),
      },
    });
  } catch (error) {
    await stopFronts();
    throw error;
  }

  // libp2p's WebSocket listener (@libp2p/websockets 10.1.25) hands each `ws` socket on without an 'error' listener, so a
  // frame the `ws` library rejects (an unmasked client frame, a bad close code, invalid UTF-8) becomes an uncaught
  // exception and ends the whole process: one frame from anyone on the internet. Found in the second pass's
  // failed-upgrade test. The listener's per-socket hook is wrapped to add the missing listener; `ws` has already closed
  // the socket by then, and libp2p sees an unclean close.
  // The same listener builds its `ws` server with the default maxPayload of 100 MiB, and `ws` keeps a frame's bytes until
  // the whole frame has arrived: one socket announcing a 60 MB frame made the process hold all it sent (third fix pass).
  // It is lowered here to WS_MAX_PAYLOAD (read back to be sure). If a later libp2p moves either, the relay refuses to
  // start rather than run exposed.
  if (innerWsPort !== undefined) {
    const wsErrors = metrics.counter('relay_websocket_errors_total', 'WebSocket protocol errors from clients, an over-long frame included (the socket is closed)');
    type WsListener = { wsServer?: { options?: { maxPayload?: number } }; onWsServerConnection?: (this: unknown, socket: { on(e: 'error', f: (err: Error) => void): void }, req: unknown) => void };
    const listeners = ((node as unknown as { components: { transportManager: { getListeners(): WsListener[] } } }).components.transportManager.getListeners())
      .filter((l) => l.wsServer !== undefined && typeof l.onWsServerConnection === 'function');
    for (const l of listeners) if (l.wsServer?.options && typeof l.wsServer.options === 'object') l.wsServer.options.maxPayload = WS_MAX_PAYLOAD;
    if (!listeners.length || listeners.some((l) => l.wsServer?.options?.maxPayload !== WS_MAX_PAYLOAD)) {
      await node.stop(); await stopFronts();
      throw new Error('The WebSocket listener could not be guarded against protocol errors and over-long frames (libp2p internals changed); refusing to start with WebSockets on.');
    }
    for (const l of listeners) {
      const original = l.onWsServerConnection!;
      l.onWsServerConnection = function (socket, req) {
        socket.on('error', (err) => { wsErrors(); log.debug('websocket protocol error from a client; closed', { error: err.message }); });
        return original.call(this, socket, req);
      };
    }
  }

  // a hop stream from a peer without a grant never reaches the relay server (with dialer grants required): the server
  // would look the destination's reservation up before asking the gater, and its two answers would tell a stranger
  // which peer ids hold one. Reserve and connect alike get PERMISSION_DENIED after the same wait for a late grant
  if (config.requireDialerGrant) {
    node.use(RELAY_V2_HOP_CODEC, async (stream: Stream, connection: Connection, next: (s: Stream, c: Connection) => void) => {
      const key = connection.remotePeer.toString();
      let b = bindings.get(key);
      if (!b && config.grantWaitMs > 0) b = await waitForBinding(key, config.grantWaitMs);
      if (b && valid(b)) { next(stream, connection); return; }
      refusedHop({ reason: b ? 'grant-ended' : 'no-grant' });
      log.info('hop stream refused', { peer: shortPeer(connection.remotePeer), reason: b ? 'grant-ended' : 'no-grant' });
      try { stream.send(HOP_PERMISSION_DENIED); await stream.close({ signal: AbortSignal.timeout(2000) }); } catch { /* the peer went away */ }
      // ending the middleware chain with an error is how libp2p is told the stream is finished; it aborts it, which is
      // nothing once it is closed, and no handler runs
      throw new Error('hop refused: no grant');
    });
  }

  // the stop stream the relay opens to a destination carries the whole relayed connection, both ways: it is where a
  // relayed connection is matched (by both ends) to the request the gater allowed, counted as live, and metered
  node.use(RELAY_V2_STOP_CODEC, (stream: Stream, connection: Connection, next: (s: Stream, c: Connection) => void) => {
    const d = connection.remotePeer.toString();
    let pair: Pair | undefined;
    let first = true, fromDst = 0, toDst = 0, reset = false;
    // bytes are charged to the grant of the end that sent them: written to the destination, the dialer sent them; read
    // from it, the destination did (a grantless dialer's bytes go to the destination's grant, see the top of this file)
    const charge = (from: 'dialer' | 'destination', n: number) => {
      relayedBytes(undefined, n);
      if (!pair || reset) return;
      const g = from === 'dialer' ? pair.srcGrant ?? pair.dstGrant : pair.dstGrant;
      budgets.add(g.id, n);
      if (budgets.used(g.id) <= budgetFor(g) || stream.status !== 'open') return;
      // that end can send no more: the relayed connection is reset, and both ends are told whose budget ran out
      reset = true;
      const side = g === pair.srcGrant ? 'dialer' : 'destination';
      budgetResets({ side });
      log.info('grant byte budget spent; resetting the relayed connection', { grantId: g.id, side });
      stream.abort(new Error('the grant of the end that sent these bytes has spent its relay byte budget for this window'));
      const spentEnd = side === 'dialer' ? pair.srcPeer : connection.remotePeer, otherEnd = side === 'dialer' ? connection.remotePeer : pair.srcPeer;
      notify(spentEnd, { v: 1, event: 'relayed-connection-reset', reason: 'budget-spent', peer: otherEnd.toString() });
      notify(otherEnd, { v: 1, event: 'relayed-connection-reset', reason: 'peer-budget-spent', peer: spentEnd.toString() });
    };
    const send = stream.send.bind(stream);
    stream.send = (data) => {
      if (first) {
        // the relay server's first write is its StopMessage, which names the dialer: the pair is matched here, by both ends
        first = false;
        prune();
        const srcBytes = stopMessageSource(data instanceof Uint8Array ? data : data.subarray());
        const i = srcBytes ? pendingPairs.findIndex((p) => p.dst === d && sameBytes(p.srcBytes, srcBytes)) : -1;
        if (i < 0) { log.warn('a stop stream matched no allowed relayed connection; closed', { to: shortPeer(connection.remotePeer) }); stream.abort(new Error('no relayed connection was allowed for this pair')); return false; }
        const p = pendingPairs.splice(i, 1)[0]!;
        pair = p;
        add(liveTo, p.dst, 1);
        add(liveFrom, p.src, 1);
        stream.addEventListener('close', () => {
          add(liveTo, p.dst, -1);
          add(liveFrom, p.src, -1);
          if (fromDst > 0 && toDst > 0) {
            const k = pairKey(p.src, p.dst);
            exchanged.delete(k);
            exchanged.set(k, now());
            while (exchanged.size > EXCHANGED_MAX) exchanged.delete(exchanged.keys().next().value!);
          }
        }, { once: true });
        return send(data);
      }
      toDst += data.byteLength;
      // charged first: when this chunk spends the dialer's budget the stream is reset and the send below throws, which
      // is how the relay server's pipe learns of it and closes the dialer's side too; the chunk is never delivered
      charge('dialer', data.byteLength);
      return send(data);
    };
    stream.addEventListener('message', (evt) => { if (!pair) return; fromDst += evt.data.byteLength; charge('destination', evt.data.byteLength); });
    next(stream, connection);
  });

  /** Reads one presentation and decides it; binds the peer when the grant is good. */
  async function answer(stream: Stream, connection: Connection): Promise<GrantReply> {
    const peer = connection.remotePeer;
    const refuse = (error: Extract<GrantReply, { ok: false }>['error'], grantId?: string): GrantReply => {
      presented({ result: error });
      log.info('grant refused', { peer: shortPeer(peer), reason: error, ...(grantId ? { grantId } : {}) });
      return { v: 1, ok: false, error };
    };
    if (!presentations.take(peer.toString(), 30)) return refuse('rate-limited');
    const msg = (await readFrame(stream, config.grantPresentTimeoutMs)) as { v?: unknown; grant?: unknown } | null;
    if (!msg || typeof msg !== 'object') return refuse('malformed');
    if (msg.v !== 1) return refuse('version');
    const r = grants.verify(msg.grant);
    if (!r.ok) return refuse(r.reason);
    const key = peer.toString();
    if (r.grant.peers && !r.grant.peers.includes(key)) return refuse('peer-not-bound', r.grant.id);
    let others = 0;
    for (const [k, b] of bindings) if (k !== key && b.grant.id === r.grant.id) others++;
    if (others >= devicesFor(r.grant)) return refuse('grant-peers-full', r.grant.id);
    const binding: Binding = { grant: r.grant, peer };
    bindings.set(key, binding);
    // the client this came from may use the gate's reserved places for a while, so it gets back in during a flood
    gate.rememberGrant(clientFor(connection.remoteAddr));
    // its sockets are no longer strangers': the allowance for bytes before a grant stops applying to them
    releaseMeter(peer);
    for (const w of [...(waiters.get(key) ?? [])]) w(binding);
    presented({ result: 'accepted' });
    log.info('grant accepted', { peer: shortPeer(peer), grantId: r.grant.id });
    return {
      v: 1, ok: true, grantId: r.grant.id, expiresAt: r.grant.exp, reservationTtlSeconds: config.reservationTtlSeconds,
      limits: {
        reservations: effective(r.grant, 'reservations', config.maxReservationsPerGrant),
        relayBytes: effective(r.grant, 'relayBytes', config.connectionMaxBytes),
        relaySeconds: effective(r.grant, 'relaySeconds', config.connectionMaxSeconds),
        relayedPerPeer: config.maxRelayedPerPeer,
        devices: devicesFor(r.grant),
        budgetBytes: budgetFor(r.grant),
        budgetWindowSeconds: config.grantBudgetWindowSeconds,
        connectsPerDestinationPerMinute: config.connectsPerDestinationPerMinute,
        connectionsPerPeer: config.maxConnectionsPerPeer,
        connectionsPerGrant: grantCap(r.grant),
      },
      budgetUsed: Math.ceil(budgets.used(r.grant.id)),
    };
  }

  await node.handle(GRANT_PROTOCOL, async (stream: Stream, connection: Connection) => {
    const peer = connection.remotePeer;
    try {
      const reply = await answer(stream, connection);
      stream.send(encodeFrame(reply));
      // every answer, a refusal included, closes the stream: a half-closed one would still count against the two
      // presentation streams a connection may hold, and the peer's next presentation would be reset
      await stream.close({ signal: AbortSignal.timeout(config.grantPresentTimeoutMs) });
      // a newly bound grant may already hold more connections than it is allowed: the newest go
      if (reply.ok) enforceCaps(peer);
    } catch (error) {
      presented({ result: error instanceof FrameTimeoutError ? 'timeout' : 'error' });
      log.debug('grant stream failed', { peer: shortPeer(peer), error });
      stream.abort(error as Error);
    }
  }, { maxInboundStreams: 2 });

  // an upgrade that finished: the gate stops counting it as pending, and the per-peer and per-grant caps are applied
  node.addEventListener('connection:open', (evt) => {
    const ticket = ticketFor(evt.detail.remoteAddr);
    ticket?.upgraded();
    // a peer already bound to a grant opening another connection: that socket is not a stranger's either
    const b = bindings.get(evt.detail.remotePeer.toString());
    if (b && valid(b)) ticket?.bound();
    enforceCaps(evt.detail.remotePeer, evt.detail);
  });

  // a binding belongs to a connected peer: when its last connection closes, the binding and its reservation go too
  node.addEventListener('peer:disconnect', (evt) => {
    const peer = evt.detail;
    if (bindings.delete(peer.toString())) log.debug('peer left', { peer: shortPeer(peer) });
    dropReservation(peer);
  });

  // a connection without a grant has a short life: idle unless it carries a relayed connection the gater allowed, and
  // a hard age limit whatever streams it holds, so streams a peer opens itself never keep a slot
  const unboundSweep = setInterval(() => {
    const t = now();
    for (const c of node.getConnections()) {
      const key = c.remotePeer.toString();
      if (bindings.has(key)) continue;
      const age = t - c.timeline.open;
      const reason = age > config.unboundMaxAgeSeconds * 1000 ? 'max-age' : age > config.unboundIdleSeconds * 1000 && !(liveFrom.get(key) ?? 0) ? 'idle' : undefined;
      if (!reason) continue;
      closedUnbound({ reason });
      c.abort(new Error(`closed: no grant (${reason})`));
    }
  }, Math.min(1000, config.unboundIdleSeconds * 1000));
  unboundSweep.unref();

  // what time alone makes useless is dropped every few seconds: lapsed grant memories, full rate buckets, stale pairs
  const housekeeping = setInterval(() => {
    prune();
    gate.sweep();
    presentations.prune();
    destinationRate.prune();
    dialerRate.prune();
    noticeRate.prune();
  }, 5000);
  housekeeping.unref();

  const saveBudgets = () => { try { budgets.save(); } catch (error) { log.error('the budget file could not be written', { error }); } };
  const budgetSaver = setInterval(saveBudgets, config.budgetSaveSeconds * 1000);
  budgetSaver.unref();

  started = true;
  log.info('relay listening', { peerId: node.peerId.toString(), listen: frontAddresses(config.listenHost, { tcp: tcpFront?.port(), ws: wsFront?.port() }), announce });

  return {
    node,
    peerId: node.peerId,
    addresses: () => node.getMultiaddrs().map((m) => m.toString()),
    tcpPort: () => tcpFront?.port(),
    wsPort: () => wsFront?.port(),
    listening: () => started && node.status === 'started',
    boundPeers: () => bindings.size,
    async sweepGrants() {
      grants.refreshRevocations();
      let dropped = 0;
      for (const [key, b] of [...bindings]) {
        if (valid(b)) continue;
        bindings.delete(key);
        dropReservation(b.peer);
        dropped++;
        log.info('grant ended; hanging up on its peer', { peer: shortPeer(b.peer), grantId: b.grant.id });
        await node.hangUp(b.peer).catch(() => {});
      }
      budgets.prune();
      return dropped;
    },
    sizes: () => ({
      ...gate.sizes(), ...(wsFront?.sizes() ?? {}), ...(tcpFront?.sizes() ?? {}),
      bindings: bindings.size, waiters: waiters.size, pendingPairs: pendingPairs.length, liveFrom: liveFrom.size, liveTo: liveTo.size,
      exchanged: exchanged.size, budgets: budgets.size, presentationBuckets: presentations.size, destinationBuckets: destinationRate.size, dialerBuckets: dialerRate.size, noticeBuckets: noticeRate.size,
      connections: node.getConnections().length,
    }),
    async stop() {
      started = false;
      clearInterval(unboundSweep);
      clearInterval(housekeeping);
      clearInterval(budgetSaver);
      for (const set of waiters.values()) for (const w of [...set]) w(undefined);
      for (const [peer] of node.services.relay.reservations.entries()) dropReservation(peer);
      await stopFronts();
      await node.stop();
      // written last, after the relayed connections have stopped adding to it
      saveBudgets();
    },
  };
}
