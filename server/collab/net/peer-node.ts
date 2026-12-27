import net from 'node:net';
import { createLibp2p, type Libp2p } from 'libp2p';
import { tcp } from '@libp2p/tcp';
import { webSockets } from '@libp2p/websockets';
import { noise } from '@libp2p/noise';
import { identify } from '@libp2p/identify';
import { ping } from '@libp2p/ping';
import { circuitRelayTransport } from '@libp2p/circuit-relay-v2';
import { dcutr } from '@libp2p/dcutr';
import { mdns, type MulticastDNSComponents } from '@libp2p/mdns';
import { peerIdFromPrivateKey, peerIdFromString } from '@libp2p/peer-id';
import { multiaddr, type Multiaddr } from '@multiformats/multiaddr';
import type { ComponentLogger, Connection, Listener, PeerId, PeerInfo, PrivateKey, Stream } from '@libp2p/interface';
import { CHANNELS, CONTROL_CHANNELS, INTERACTIVE_CHANNELS, BULK_CHANNELS, DEFAULT_BACKOFF, DEFAULT_LIMITS, DIAGNOSTIC_HISTORY, INBOUND_UPGRADE_TIMEOUT_MS, LIBP2P_MAX_PENDING_INBOUND, MUX_MAX_STREAMS, NEGOTIATION_TIMEOUT_MS, OUTBOUND_REPLY_BYTES, PROTOCOL_MAJOR, PROTOCOL_MINOR, PROTOCOL_PREFIX, READ_BUFFER_MAX_BYTES, SIGHTING_DIAL_RATE, STREAM_WINDOW_MAX_BYTES, STRIKE_WINDOW_MS, isBulk, protocolFor, type BackoffOptions, type Channel, type NetLimits } from './constants.js';
import { NetError, type NetErrorCode } from './errors.js';
import { FrameKind, FrameReader, encodeFrame, type Frame, type ReadFrame } from './frames.js';
import { GUARD_TRIPS, GuardRegistry, TokenBucket, type GuardTrip } from './stream-guard.js';
import { PendingHandshakes } from './handshakes.js';
import { admitProtocol, ruleFor } from './protocols.js';
import { compareHello, checkHello, decodeHello, encodeHello, type Hello } from './hello.js';
import { ChannelQueue, Slots, type QueuedFrame, type SendOutcome } from './queue.js';
import { TERMINAL_REASONS, backoffDelay, canTransition, routeOf, type PeerReason, type PeerState, type Route } from './state.js';

/**
 * The peer network layer (Shared projects package 2A, 2026-11-22; docs/collab/ARCHITECTURE.md decisions 11 and 12).
 * It moves bounded, framed bytes between authenticated peers and reports how each peer is reached. It knows nothing of
 * projects, permissions or documents: who may connect is the caller's `allow`, and what the bytes mean is the caller's.
 *
 * One libp2p node is made from the device key the caller supplies and lives as long as the PeerNode. Modes change on that
 * same node, so the identity never changes: `off` (no listener, no discovery, no dialling, the default), `lan` (TCP on
 * exactly the addresses the caller names) and `relay-only` (no inbound listener at all; reservations on the configured
 * relays). libp2p has no public call to open or close a listener on a running node, so the mode switch uses the
 * transport manager that libp2p hands to every service (a service here does nothing but keep that reference); the
 * alternative, a new libp2p node for every mode change, would rebuild the node each time someone shares or stops.
 *
 * Every mode change and `stop` close listeners, nearby discovery, relay reservations, connections, streams and timers.
 * After a mode change the caller connects again: nothing is dialled behind its back.
 */

export type NetMode = 'off' | 'lan' | 'relay-only';

export type ModeConfig =
  | { mode: 'off' }
  /**
   * `listen`: `/ip4/<address>/tcp/<port>` or `/ip6/<address>/tcp/<port>` (optionally ending `/ws`), port 0 allowed. Only
   * literal addresses: a host name (dns, dns4, dns6, dnsaddr) is refused, since it can resolve to every interface. A
   * wildcard in any spelling (0.0.0.0, ::, 0:0:0:0:0:0:0:0, ::ffff:0.0.0.0, ::ffff:0:0) is refused unless `allowWildcard`
   * is true: it would listen on every interface, and nearby discovery would advertise them all. `relays`: optional
   * relay multiaddrs (each ending in /p2p/<relay id>) as a fallback route.
   */
  | { mode: 'lan'; listen: string[]; relays?: string[]; allowWildcard?: boolean }
  | { mode: 'relay-only'; relays: string[] };

export interface GateContext {
  direction: 'inbound' | 'outbound';
  remoteAddr: string;
  /** Whether the connection runs through a relay. */
  relayed: boolean;
}

/** Nearby discovery as the node uses it: mDNS by default, a stand-in in tests so no multicast is ever sent. */
export interface NearbyDiscovery {
  start(): void | Promise<void>;
  stop(): void | Promise<void>;
  addEventListener(type: 'peer', listener: (event: CustomEvent<PeerInfo>) => void): void;
  removeEventListener(type: 'peer', listener: (event: CustomEvent<PeerInfo>) => void): void;
}
export type NearbyFactory = (components: MulticastDNSComponents) => NearbyDiscovery;

export interface PeerNodeOptions {
  /** The device's libp2p Ed25519 private key: the node's identity. */
  privateKey: PrivateKey;
  /** Consulted for every inbound and outbound connection after the handshake and before any stream; false or a throw refuses it. */
  allow(peerId: string, context: GateContext): boolean | Promise<boolean>;
  limits?: Partial<Omit<NetLimits, 'frameCeiling' | 'queueFrames'>> & { frameCeiling?: Partial<NetLimits['frameCeiling']>; queueFrames?: Partial<NetLimits['queueFrames']> };
  reconnect?: Partial<BackoffOptions>;
  /** The hello this node says. Defaults to this build's protocol version with no capabilities. */
  hello?: Partial<Hello>;
  /** Makes the nearby discovery service; defaults to libp2p's mDNS. */
  nearby?: NearbyFactory;
  /** Maps a peer to the participant whose bulk transfers it counts against; defaults to the peer itself. */
  participantOf?(peerId: string): string;
  /**
   * Addresses (multiaddrs; only the host part is used) this node has reason to expect inbound connections from: known
   * members' last addresses, say. Consulted for each inbound connection before its handshake; those hosts get places of
   * their own among the pending handshakes, so strangers cannot shut them out (fix pass 3, item 5). Configured relays and
   * the addresses given to `connect` are expected without it.
   */
  expectedAddresses?(): Iterable<string>;
}

export interface ConnectionInfo {
  id: string;
  route: 'direct' | 'relay';
  remoteAddr: string;
  direction: 'inbound' | 'outbound';
  encryption: string | null;
  multiplexer: string | null;
  /** What a relay limits the connection to, if anything (bytes as a decimal string). */
  limits: { bytes?: string; seconds?: number } | null;
  ready: boolean;
  remoteHello: Hello | null;
}

export interface PeerStatus {
  peer: string;
  state: PeerState;
  reason: PeerReason;
  route: Route;
  since: number;
  /** Reconnect tries made since the last connection. */
  attempt: number;
  connections: ConnectionInfo[];
  queues: Record<Channel, { queued: number; waiting: number; capacity: number; full: boolean }>;
}

export type RelayState = 'idle' | 'reserving' | 'reserved' | 'failed' | 'lost';

export interface DialRecord { at: number; peer: string; addresses: string[]; ok: boolean; code?: NetErrorCode; error?: string }
export interface RefusalRecord { at: number; peer: string; direction: 'inbound' | 'outbound'; remoteAddr: string; reason: 'gate' | 'too-many-connections' }
export interface MismatchRecord { at: number; expected: string; addresses: string[]; error: string }

export interface NetDiagnostics {
  peerId: string;
  started: boolean;
  mode: NetMode;
  listenAddresses: string[];
  dialAttempts: DialRecord[];
  relays: Array<{ address: string; peer: string; state: RelayState; attempt: number; error: string | null }>;
  identityMismatches: MismatchRecord[];
  refused: RefusalRecord[];
  rejectedFrames: Array<{ at: number; peer: string; channel: Channel; code: NetErrorCode; error: string }>;
  discovery: { enabled: boolean; error: string | null; found: Array<{ peer: string; addresses: string[]; at: number }> };
  lateResponses: number;
  /** Times a stream was paused because its frames were read faster than handled. */
  readPauses: number;
  /** Peers with protocol violations in the last ten minutes, each with the latest; `strikesBeforeClose` of them close the peer. */
  strikes: Array<{ peer: string; count: number; at: number; code: NetErrorCode; error: string }>;
  /** Streams or connections the guard below the readers ended, by what they tried (stream-guard.ts). */
  guardTrips: Record<GuardTrip, number>;
  /**
   * Times this layer could not take a finished relay listener's handlers off libp2p's reservation store because the
   * installed circuit relay no longer has the fields it uses: a library update broke that cleanup. Should stay 0.
   */
  circuitCleanupMisses: number;
  listenFailures: ListenFailure[];
  /**
   * The guard and the budget (fix pass 3): connections and streams it guarded, connections it refused because it could
   * not attach, streams found without it (each ends its connection; should stay 0), what all connections hold now and
   * the largest of them, and streams admitted or refused per protocol (protocols.ts; an unlisted one counts under
   * '(unlisted)').
   */
  guard: {
    connections: number; refusedConnections: number; streams: { inbound: number; outbound: number }; unguarded: number;
    heldBytes: number; largest: Array<{ peer: string | null; heldBytes: number }>;
    admitted: Record<string, number>; refused: Record<string, number>;
  };
  /** Inbound handshakes in progress before the gate, and those refused for want of a place or of memory (fix pass 3, item 5). */
  handshakes: { strangers: number; expected: number; refused: number };
  /** Dials to addresses only nearby discovery reported, refused by their rate (fix pass 3, item 6). */
  sightingDialsRefused: number;
  peers: PeerStatus[];
}

/** A listen address that could not be opened, and the system's reason (its error code, or a short message). */
export interface ListenFailure { address: string; error: string }

export interface PeerNodeEvents {
  state: { peer: string; state: PeerState; previous: PeerState; reason: PeerReason; attempt?: number; delayMs?: number };
  route: { peer: string; from: Route; to: Route };
  discovered: { peer: string; addresses: string[] };
  'frame-rejected': { peer: string; channel: Channel; code: NetErrorCode; error: string };
  queue: { peer: string; channel: Channel; full: boolean };
  incompatible: { peer: string; local: { major: number; minor: number }; remote: { major: number; minor: number } };
  relay: { address: string; peer: string; state: RelayState; error?: string };
  refused: RefusalRecord;
  'handler-error': { peer: string; channel: Channel; error: Error };
}

export type MessageHandler = (peer: string, body: Uint8Array, id: string) => void | Promise<void>;
export type RequestHandler = (peer: string, id: string, body: Uint8Array) => Uint8Array | Promise<Uint8Array>;

export interface PeerNode {
  readonly peerId: string;
  readonly mode: NetMode;
  start(): Promise<void>;
  stop(): Promise<void>;
  setMode(config: ModeConfig): Promise<void>;
  setNearby(enabled: boolean): Promise<void>;
  connect(peerId: string, addresses: string[], options?: { signal?: AbortSignal }): Promise<PeerStatus>;
  disconnect(peerId: string): Promise<void>;
  send(peerId: string, channel: Channel, body: Uint8Array, options?: { id?: string; signal?: AbortSignal }): Promise<SendOutcome>;
  request(peerId: string, channel: Channel, id: string, body: Uint8Array, options?: { timeoutMs?: number; signal?: AbortSignal }): Promise<Uint8Array>;
  onMessage(channel: Channel, handler: MessageHandler): () => void;
  onRequest(channel: Channel, handler: RequestHandler): () => void;
  acquireBulkTransfer(peerId: string, options?: { signal?: AbortSignal }): Promise<() => void>;
  /**
   * One bounded exchange with a relay the current mode names (by its peer id; never any other peer), on a protocol of
   * the relay's own (its service grant, for one; added for package 2D): opens a stream, sends `request`, and returns what
   * the relay sends until it closes the stream. At most `maxReplyBytes` (and 64 KiB) come back, within `timeoutMs` (and
   * 60 s). Refuses `stopped`, `mode-off`, `invalid-address` (not a configured relay), `invalid-frame` (a collaboration
   * protocol, a malformed one, or a bound out of range), `frame-too-large` (the answer passed its bound), `deadline`,
   * `dial-failed`, `connection-lost`.
   */
  exchangeWithRelay(relayPeerId: string, protocol: string, request: Uint8Array, options: { maxReplyBytes: number; timeoutMs: number; signal?: AbortSignal }): Promise<Uint8Array>;
  /**
   * Package Z2/Z3: dials one direct address whose peer is not known yet (an invite code names where to reach a host, not
   * its key) and resolves with the peer id Noise authenticated, once its hello is through. The caller's gate still decides
   * (outbound, with that remote address); the dial guard allows exactly this address for the length of this one dial;
   * at most `PROBE_DIAL_RATE` such dials (burst 4, then one every 10 s); lan mode only; never a relay circuit, a name or
   * this node itself. Refuses `stopped`, `mode-off`, `wrong-mode`, `invalid-address`, `rate-exceeded`, `dial-failed`,
   * `denied`, `aborted`, and what the hello refuses.
   */
  probe(address: string, options?: { signal?: AbortSignal }): Promise<string>;
  peer(peerId: string): PeerStatus | undefined;
  peers(): PeerStatus[];
  listenAddresses(): string[];
  /** The listen addresses the current mode asked for that could not be opened, each with why (the others listen). */
  listenFailures?(): ListenFailure[];
  diagnostics(): NetDiagnostics;
  on<K extends keyof PeerNodeEvents>(event: K, listener: (detail: PeerNodeEvents[K]) => void): () => void;
}

/** The peer id string of a device key, for callers that need it before a node exists. */
export const peerIdOfKey = (privateKey: PrivateKey): string => peerIdFromPrivateKey(privateKey).toString();

/** The address of `peerId` through the relay at `relayAddress` (which ends in /p2p/<relay id>). */
export const circuitAddress = (relayAddress: string, peerId: string): string => `${relayAddress}/p2p-circuit/p2p/${peerId}`;

/** What the hooks service keeps: the parts of libp2p's components the mode switch and nearby discovery need. */
interface HookComponents extends MulticastDNSComponents {
  transportManager: { listen(addrs: Multiaddr[]): Promise<void>; getListeners(): Listener[] };
  logger: ComponentLogger;
}
type Services = { latticeHooks: { components: HookComponents }; identify: unknown; ping: unknown; dcutr: unknown };

interface Deferred<T> { promise: Promise<T>; resolve(value: T): void; reject(error: Error): void; settled: boolean }
function deferred<T>(): Deferred<T> {
  const out = { settled: false } as Deferred<T>;
  out.promise = new Promise<T>((resolve, reject) => {
    out.resolve = (value) => { out.settled = true; resolve(value); };
    out.reject = (error) => { out.settled = true; reject(error); };
  });
  // A rejection nobody waits for (a connection that closed before anyone asked) must not end the process.
  out.promise.catch(() => {});
  return out;
}

interface ConnLink {
  conn: Connection;
  relayed: boolean;
  out: Map<Channel, Promise<Stream>>;
  helloSent: Deferred<void>;
  helloReceived: Deferred<Hello>;
  ready: boolean;
  whenReady: Promise<void>;
  remote: Hello | null;
  helloTimer: ReturnType<typeof setTimeout> | null;
}

interface PeerLink {
  key: string;
  peerId: PeerId;
  state: PeerState;
  reason: PeerReason;
  since: number;
  /** The addresses to reconnect to, while the caller wants this peer; null for a peer that connected to us. */
  wanted: Multiaddr[] | null;
  conns: Map<string, ConnLink>;
  queues: Map<Channel, ChannelQueue>;
  pumping: { priority: boolean; bulk: boolean };
  turn: number;
  idleWaiters: Array<() => void>;
  attempt: number;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  inboundRequests: number;
  requestWaiters: Array<() => void>;
}

interface RelayEntry {
  address: Multiaddr;
  /** The relay's address without peer ids, which a direct dial must match exactly. */
  hostKey: string;
  peer: string;
  /** The libp2p listeners made for this relay, so their handlers can be taken off the reservation store when done. */
  listeners: Listener[];
  state: RelayState;
  attempt: number;
  error: string | null;
  timer: ReturnType<typeof setTimeout> | null;
}

interface PendingRequest {
  promise: Promise<Uint8Array>;
  resolve(body: Uint8Array): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

const isCircuit = (address: Multiaddr): boolean => address.getComponents().some((component) => component.name === 'p2p-circuit');
const lastPeerIn = (address: Multiaddr): string | undefined => address.getComponents().filter((component) => component.name === 'p2p').pop()?.value;
const message = (error: unknown): string => error instanceof Error ? error.message : String(error);
/** Why one listen address did not open: the system's code (EADDRINUSE, EACCES, EADDRNOTAVAIL) when there is one. */
const listenReason = (error: unknown): string => {
  const code = (error as { code?: unknown } | null)?.code;
  if (typeof code === 'string' && /^E[A-Z]{2,20}$/.test(code)) return code;
  // libp2p wraps the socket's error in its own message ("…: listen EADDRINUSE: address already in use …")
  const text = message(error);
  return /\b(E[A-Z]{3,20})\b/.exec(text)?.[1] ?? text.slice(0, 160);
};
/** An address with every /p2p/<id> part removed: the host, port and transport a dial would reach. */
const withoutPeers = (address: Multiaddr): string => address.toString().replace(/\/p2p\/[^/]+/g, '');

/** Unspecified addresses as Node writes them back (it is the canonical form `lanListenAddress` compares). */
const UNSPECIFIED = new Set(['0.0.0.0', '::', '::ffff:0.0.0.0']);

/**
 * A lan listen address checked and rewritten in its one canonical spelling, before anything listens. Only the shape
 * `/ip4|ip6/<literal>/tcp/<port>[/ws]` passes: a host name could resolve to every interface (libp2p's TCP transport would
 * hand `/dns4/0.0.0.0` straight to Node as host 0.0.0.0), and any other component is not a plain listener. The address is
 * parsed and printed back by Node, so 0:0:0:0:0:0:0:0, 0::0, ::0.0.0.0 and ::ffff:0:0 are all recognised as the
 * unspecified address; the listener is given that canonical text, so what was checked is what listens.
 */
function lanListenAddress(text: string, allowWildcard: boolean): Multiaddr {
  const shown = cleanPeerText(text, 200);
  const refuse = (why: string) => new NetError('invalid-address', `${shown} ${why}`);
  const address = parseAddress(text);
  const [host, port, ws, ...rest] = address.getComponents();
  if (!host || (host.name !== 'ip4' && host.name !== 'ip6') || port?.name !== 'tcp' || (ws !== undefined && ws.name !== 'ws') || rest.length > 0) {
    throw refuse('is not a literal IPv4 or IPv6 address with a TCP port (optionally /ws); lan mode never listens on a host name.');
  }
  let canonical: string;
  try { canonical = new net.SocketAddress({ address: host.value ?? '', family: host.name === 'ip4' ? 'ipv4' : 'ipv6' }).address; }
  catch { throw refuse('is not a literal IP address.'); }
  const portNumber = Number(port.value);
  if (!Number.isInteger(portNumber) || portNumber < 0 || portNumber > 65535) throw refuse('has no valid TCP port.');
  if (!allowWildcard && UNSPECIFIED.has(canonical.toLowerCase())) throw refuse('would listen on every interface; name the addresses, or pass allowWildcard: true.');
  return multiaddr(`/${host.name}/${canonical}/tcp/${portNumber}${ws ? '/ws' : ''}`);
}
/**
 * A peer's own text cut to `max` characters with control, zero-width and direction-changing characters replaced, so
 * what a peer sends can neither flood a diagnostic nor disguise itself in one.
 */
export const cleanPeerText = (text: string, max: number): string =>
  // Control characters are exactly what this takes out, so the pattern has to name them.
  // eslint-disable-next-line no-control-regex
  text.replace(/[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u2028\u2029\u202a-\u202e\u2066-\u2069\ufeff]/g, ' ').slice(0, max);

/**
 * Takes a finished circuit listener's handlers off libp2p's shared reservation store. The installed circuit relay
 * (4.2.17) leaves its `relay:created-reservation` handler behind on close, and a listener whose listen failed is never
 * closed until the mode changes, so without this every reservation attempt would leave one more handler.
 *
 * It uses fields libp2p does not promise to keep. Returns false when they are gone, so the caller can say so: a library
 * update that silently broke this would bring the handler pile-up back unnoticed.
 */
function detachCircuitListener(listener: Listener): boolean {
  const inner = listener as unknown as { reservationStore?: { removeEventListener?(type: string, handler: unknown): void }; _onAddRelayPeer?: unknown; _onRemoveRelayPeer?: unknown };
  const store = inner.reservationStore;
  if (!store || typeof store.removeEventListener !== 'function' || typeof inner._onAddRelayPeer !== 'function' || typeof inner._onRemoveRelayPeer !== 'function') return false;
  store.removeEventListener('relay:created-reservation', inner._onAddRelayPeer);
  store.removeEventListener('relay:removed', inner._onRemoveRelayPeer);
  return true;
}

/**
 * The guard's trips that a peer provably caused, and the code each strike carries (fix pass 3, item 3). The others are
 * not strikes: `libp2p-buffered` depends on when this node's reader attaches, `outbound-overflow` looks the same as a
 * slow link, the budgets can be reached through this node's own slow handlers, and `unguarded` is a library fault.
 */
const GUARD_STRIKES: Partial<Record<GuardTrip, NetErrorCode>> = {
  'mux-frame-too-large': 'frame-too-large', 'control-rate': 'rate-exceeded', 'before-negotiation': 'stream-overrun', 'small-protocol': 'stream-overrun',
  'carrier-message': 'stream-overrun', 'unlisted-protocol': 'protocol-refused',
};

/** Things that can only be noticed, said once per process to the log so it cannot be flooded. */
const saidOnce = new Set<string>();
function sayOnce(key: string, text: string): void {
  if (saidOnce.has(key)) return;
  saidOnce.add(key);
  console.warn(`[collab/net] ${text}`);
}

/**
 * Pauses a stream's sender without parking its bytes in libp2p. `stream.pause()` stops yamux's window updates but also
 * keeps every later chunk in libp2p's own buffer, one object per chunk however small, with no timer running. The yamux
 * stream's `sendPause` stops only the window updates, so the chunks a peer may still send within the window keep reaching
 * this layer's reader, which copies them compactly. Falls back to `pause()` (bounded by the stream guard) if absent.
 */
function flowControl(stream: Stream): { pause(): void; resume(): void; soft: boolean } {
  const muxed = stream as unknown as { sendPause?: () => void; sendResume?: () => void };
  if (typeof muxed.sendPause === 'function' && typeof muxed.sendResume === 'function') {
    return { soft: true, pause: () => muxed.sendPause!(), resume: () => muxed.sendResume!() };
  }
  return { soft: false, pause: () => { if (stream.readStatus === 'readable') stream.pause(); }, resume: () => { if (stream.readStatus === 'paused') stream.resume(); } };
}
const push = <T>(list: T[], item: T): void => { list.push(item); if (list.length > DIAGNOSTIC_HISTORY) list.shift(); };

/** Every error in a chain of causes and aggregates, for finding the one that says what happened. */
function errorChain(error: unknown, out: Error[] = [], depth = 0): Error[] {
  if (!(error instanceof Error) || depth > 8) return out;
  out.push(error);
  if (error.cause) errorChain(error.cause, out, depth + 1);
  if (error instanceof AggregateError) for (const inner of error.errors) errorChain(inner, out, depth + 1);
  return out;
}

function parseAddress(text: string): Multiaddr {
  try { return multiaddr(text); }
  catch (error) { throw new NetError('invalid-address', `Not a multiaddr: ${text}`, { cause: error }); }
}

function mergeLimits(given: PeerNodeOptions['limits']): NetLimits {
  return {
    ...DEFAULT_LIMITS,
    ...given,
    frameCeiling: { ...DEFAULT_LIMITS.frameCeiling, ...given?.frameCeiling },
    queueFrames: { ...DEFAULT_LIMITS.queueFrames, ...given?.queueFrames, presence: 1 },
  };
}

class Libp2pPeerNode implements PeerNode {
  readonly peerId: string;
  private readonly node: Libp2p<Services>;
  private readonly allow: PeerNodeOptions['allow'];
  private readonly limits: NetLimits;
  private readonly backoff: BackoffOptions;
  private readonly hello: Hello;
  private readonly nearbyFactory: NearbyFactory;
  private readonly participantOf: (peerId: string) => string;
  private currentMode: NetMode = 'off';
  private started = false;
  /** Raised by every mode change and stop, so work begun under an earlier mode drops out instead of acting on the new one. */
  private epoch = 0;
  private serial: Promise<void> = Promise.resolve();
  private readonly links = new Map<string, PeerLink>();
  private relays: RelayEntry[] = [];
  private relayChain: Promise<void> = Promise.resolve();
  private readonly relayIds = new Set<string>();
  private readonly pending = new Map<string, PendingRequest>();
  private readonly messageHandlers = new Map<Channel, Set<MessageHandler>>();
  private readonly requestHandlers = new Map<Channel, RequestHandler>();
  private readonly bulkSlots = new Map<string, Slots>();
  private readonly listeners = new Map<keyof PeerNodeEvents, Set<(detail: never) => void>>();
  private nearby: { service: NearbyDiscovery; onPeer: (event: CustomEvent<PeerInfo>) => void } | null = null;
  private nearbyError: string | null = null;
  private readonly found = new Map<string, { peer: string; addresses: string[]; at: number }>();
  private readonly dialAttempts: DialRecord[] = [];
  private readonly mismatches: MismatchRecord[] = [];
  private readonly refused: RefusalRecord[] = [];
  private readonly rejectedFrames: NetDiagnostics['rejectedFrames'] = [];
  /** Peers the gate refused on an outbound connection of a dial still in progress, so the dial's error can say `denied`. */
  private readonly refusedDuringDial = new Set<string>();
  /** Peers this node is dialling right now. A refusal is remembered only for these, so strangers cannot grow the set. */
  private readonly dialing = new Set<string>();
  /** Relay listens libp2p has not finished; a mode change waits for them before closing, so none can finish afterwards. */
  private readonly inflightListens = new Set<Promise<void>>();
  private lateResponses = 0;
  /** How many times a reader paused a stream because its handlers fell behind: backpressure at work. */
  private readPauses = 0;
  /**
   * Connections the gate has let through for each peer that libp2p has not yet opened. Counted before the gate's first
   * await, so connections arriving together cannot all see the same open count and all pass (fix pass 2, item 8).
   */
  private readonly reservations = new Map<string, Array<ReturnType<typeof setTimeout>>>();
  private readonly strikes = new Map<string, { times: number[]; at: number; code: NetErrorCode; error: string }>();
  readonly guardTrips = Object.fromEntries(GUARD_TRIPS.map((trip) => [trip, 0])) as Record<GuardTrip, number>;
  private circuitCleanupMisses = 0;
  /** The current mode's listen addresses that did not open (setMode keeps listening on the rest). */
  private failedListens: ListenFailure[] = [];
  /** The stream guard and the budget for this node's connections (stream-guard.ts). */
  private readonly registry: GuardRegistry;
  private readonly expectedAddresses: (() => Iterable<string>) | undefined;
  /** Inbound handshakes not yet past the gate (handshakes.ts). */
  readonly handshakes = new PendingHandshakes();
  /** Protocols an `exchangeWithRelay` call has open right now, with how many calls: the only ones it may open. */
  private readonly exchanges = new Map<string, number>();
  private readonly admitted: Record<string, number> = {};
  private readonly refusedStreams: Record<string, number> = {};
  /** Dials to an address only nearby discovery reported: unauthenticated multicast may cause only a few (fix pass 3, item 6). */
  private readonly sightingDials = new TokenBucket(SIGHTING_DIAL_RATE);
  /** Package Z3: addresses a `probe` is dialling right now (the dial guard allows exactly these), and their rate. */
  private readonly probing = new Set<string>();
  private readonly probeDials = new TokenBucket({ burst: 4, perSecond: 0.1 });
  private sightingDialsRefused = 0;
  /** Circuit listeners this node made, so a failed cleanup is reported for those only (a TCP listener has nothing to clean). */
  private readonly circuitListeners = new Set<Listener>();
  /** Each live channel reader's memory, for the diagnostics test that proves a reader holds memory in proportion to bytes. */
  private readonly liveReaders = new Set<{ capacity(): number; held(): number }>();

  constructor(node: Libp2p<Services>, options: PeerNodeOptions, registry: GuardRegistry) {
    this.node = node;
    this.registry = registry;
    this.peerId = node.peerId.toString();
    this.allow = options.allow;
    this.limits = mergeLimits(options.limits);
    this.backoff = { ...DEFAULT_BACKOFF, ...options.reconnect };
    this.hello = checkHello({ major: options.hello?.major ?? PROTOCOL_MAJOR, minor: options.hello?.minor ?? PROTOCOL_MINOR, capabilities: options.hello?.capabilities ?? [] });
    this.nearbyFactory = options.nearby ?? ((components) => mdns()(components) as unknown as NearbyDiscovery);
    this.participantOf = options.participantOf ?? ((peerId) => peerId);
    this.expectedAddresses = options.expectedAddresses;
    // Every stream, inbound and outbound, of every protocol, libp2p's own included, passes here once its protocol is
    // agreed and before any handler sees it: the one place the protocol table is enforced (protocols.ts).
    node.use((stream, connection, next) => this.admitStream(stream, connection, next));
    node.addEventListener('connection:open', (event) => {
      this.releaseReservation(event.detail.remotePeer.toString());
      if (this.overConnectionCap(event.detail)) return;
      this.ensureConnLink(event.detail);
    });
    node.addEventListener('connection:close', (event) => { this.onConnectionClose(event.detail); });
  }

  get mode(): NetMode {
    return this.currentMode;
  }

  /**
   * The one place the protocol table is applied (protocols.ts), as libp2p global middleware: after a stream's protocol
   * is agreed and before its handler (inbound) or its opener (outbound) gets it. A throw here resets the stream.
   *
   * It also checks that the stream passed the guard: if a libp2p change ever routed a stream around it, the connection
   * is ended rather than run unguarded (fix pass 3, item 4).
   */
  private admitStream(stream: Stream, connection: Connection, next: (stream: Stream, connection: Connection) => void): void {
    const protocol = stream.protocol ?? '';
    const key = connection.remotePeer.toString();
    if (!this.registry.isGuarded(stream)) {
      this.registry.counters.unguarded++;
      sayOnce('unguarded', 'A stream reached libp2p\'s handlers without passing the stream guard; its connection was ended. Check server/collab/net/stream-guard.ts against the installed yamux.');
      const error = new NetError('guard-unavailable', 'This stream did not pass the stream guard.');
      connection.abort(error);
      throw error;
    }
    const verdict = admitProtocol(protocol, { direction: stream.direction, remoteIsRelay: this.relayIds.has(key), lanMode: this.currentMode === 'lan', exchangeOpen: (name) => this.exchanges.has(name) });
    const label = verdict.rule ? verdict.rule.protocol : '(unlisted)';
    if (!verdict.ok) {
      this.refusedStreams[label] = (this.refusedStreams[label] ?? 0) + 1;
      const error = new NetError('protocol-refused', verdict.why);
      if (verdict.strike) this.strikePeer(key, null, error);
      throw error;
    }
    this.admitted[label] = (this.admitted[label] ?? 0) + 1;
    const deadline = verdict.rule.deadlineMs;
    if (stream.direction === 'inbound' && deadline !== null) {
      // libp2p's small protocols bound each read, not a stream's life; a peer may not hold one open longer than this.
      const timer = setTimeout(() => { if (stream.status === 'open') stream.abort(new NetError('deadline', `A ${verdict.rule.name} stream stayed open past ${deadline} ms.`)); }, deadline);
      timer.unref?.();
      stream.addEventListener('close', () => clearTimeout(timer), { once: true });
    }
    next(stream, connection);
  }

  /**
   * Refuses libp2p protocols this layer does not list (protocols.ts) when the node starts: a library update that added
   * one must be reviewed before anything can open it.
   */
  private checkProtocols(): void {
    const unlisted = this.node.getProtocols().filter((protocol) => !ruleFor(protocol, () => false));
    if (unlisted.length > 0) throw new NetError('guard-unavailable', `libp2p registered protocols the protocol table does not list: ${unlisted.join(', ')}. Add each to server/collab/net/protocols.ts with who may open it and its bounds.`);
  }

  /** The host an inbound connection comes from: its IP address, or for a relayed connection its relay's. */
  private hostOf(address: Multiaddr): string {
    const first = address.getComponents()[0];
    return `${first?.name ?? '?'}/${first?.value ?? ''}`;
  }

  /** Whether the node has reason to expect a connection from `host`: a configured relay, an address given to `connect`, or the caller's list. */
  private expectedHost(host: string): boolean {
    const hosts = new Set<string>();
    const add = (text: string | Multiaddr) => {
      try { hosts.add(this.hostOf(typeof text === 'string' ? multiaddr(text) : text)); }
      catch { /* not an address */ }
    };
    for (const relay of this.relays) add(relay.address);
    for (const link of this.links.values()) for (const address of link.wanted ?? []) add(address);
    if (this.expectedAddresses) {
      let count = 0;
      try { for (const text of this.expectedAddresses()) { if (++count > 1024) break; add(text); } }
      catch { /* the caller's list failed: nothing extra is expected */ }
    }
    return hosts.has(host);
  }

  /**
   * Before any handshake: the node must be on, have memory to spare and a place for the handshake (handshakes.ts). The
   * place is released when the handshake ends (the encrypter tells), when the connection closes, or by the backstop.
   */
  private denyInbound(connection: { remoteAddr: Multiaddr; addEventListener?(type: string, listener: () => void, options?: object): void }): boolean {
    if (!this.started || this.currentMode === 'off') return true;
    if (this.registry.nodeHeld() >= this.registry.budgets.node) { this.handshakes.refused++; return true; }
    const host = this.hostOf(connection.remoteAddr);
    if (!this.handshakes.admit(connection, host, this.expectedHost(host), INBOUND_UPGRADE_TIMEOUT_MS + 1_000)) return true;
    connection.addEventListener?.('close', () => this.handshakes.release(connection), { once: true });
    // From its first byte the connection is bounded (stream-guard.ts guardTransport); one the guard cannot attach to is refused.
    if (!this.registry.guardTransport(connection)) { this.handshakes.release(connection); return true; }
    return false;
  }

  /** Whether an `exchangeWithRelay` call has `protocol` open right now (the protocol table's relay exchange rule). */
  hasExchange(protocol: string): boolean {
    return this.exchanges.has(protocol);
  }

  /** What the guard reports. A trip a peer provably caused is a strike; the rest (our own slowness, a slow link) are not. */
  onGuardTrip(trip: GuardTrip, peer: string | undefined, why: string): void {
    this.guardTrips[trip]++;
    const code = GUARD_STRIKES[trip];
    if (peer && code) this.strikePeer(peer, null, new NetError(code, why));
  }

  /** The gate libp2p consults. Configured relays pass by themselves: they carry traffic, they are not members. */
  gate() {
    return {
      denyDialMultiaddr: (address: Multiaddr) => this.denyDial(address),
      denyInboundConnection: (connection: { remoteAddr: Multiaddr }) => this.denyInbound(connection),
      // An outbound connection's transport is bounded from its first byte too; one the guard cannot attach to is refused.
      denyOutboundConnection: (_peer: PeerId, connection: object) => !this.started || this.currentMode === 'off' || !this.registry.guardTransport(connection),
      denyInboundEncryptedConnection: (peer: PeerId, connection: { remoteAddr: Multiaddr }) => this.denyPeer(peer, 'inbound', connection.remoteAddr),
      denyOutboundEncryptedConnection: (peer: PeerId, connection: { remoteAddr: Multiaddr }) => this.denyPeer(peer, 'outbound', connection.remoteAddr),
    };
  }

  /**
   * Which addresses this node may dial at all. A circuit only through a configured relay. A direct address only when it
   * is exactly a configured relay's address, or (in lan mode) an address the caller gave `connect` for that peer or nearby
   * discovery reported for it. Everything else is refused, so a peer cannot make this machine open a connection to a
   * host it picks (DCUtR dials addresses the remote supplies).
   */
  private denyDial(address: Multiaddr): boolean {
    if (!this.started || this.currentMode === 'off') return true;
    if (isCircuit(address)) return !this.viaConfiguredRelay(address);
    const key = withoutPeers(address);
    const peer = lastPeerIn(address);
    if (this.relays.some((relay) => relay.hostKey === key && (!peer || peer === relay.peer))) return false;
    if (this.currentMode === 'relay-only') return true;
    // package Z3: the one address a probe is dialling, for that dial only (it names no peer: Noise says who answered)
    if (!peer && this.probing.has(key)) return false;
    const known = this.knownAddress(peer, key);
    if (known === 'given') return false;
    if (known === 'sighting') {
      // A sighting is unauthenticated multicast naming a host and port: it may steer only a few dials (the peer id is
      // still checked by Noise, but each costs a TCP connect and a first handshake message to a host someone else picked).
      if (this.sightingDials.take()) return false;
      this.sightingDialsRefused++;
    }
    return true;
  }

  /** Whether a circuit address goes through a configured relay: its relay part must be that relay's exact address and id. */
  private viaConfiguredRelay(address: Multiaddr): boolean {
    const text = address.toString();
    const relayText = text.slice(0, text.indexOf('/p2p-circuit'));
    if (!relayText) return false;
    let relayAddress: Multiaddr;
    try { relayAddress = multiaddr(relayText); }
    catch { return false; }
    const relayPeer = lastPeerIn(relayAddress);
    const key = withoutPeers(relayAddress);
    return relayPeer !== undefined && this.relays.some((relay) => relay.peer === relayPeer && relay.hostKey === key);
  }

  /**
   * Whether `key` is a direct address the caller gave `connect` for `peer` ('given'), or one nearby discovery reported
   * for a peer the caller has asked to connect to ('sighting'). A sighting for any other peer allows nothing: multicast
   * is unauthenticated, and only the caller decides whom this node dials (fix pass 3, item 6).
   */
  private knownAddress(peer: string | undefined, key: string): 'given' | 'sighting' | null {
    const direct = (addresses: Iterable<Multiaddr | string>) => {
      for (const entry of addresses) {
        let address: Multiaddr;
        try { address = typeof entry === 'string' ? multiaddr(entry) : entry; }
        catch { continue; }
        if (!isCircuit(address) && withoutPeers(address) === key) return true;
      }
      return false;
    };
    const links = peer ? [this.links.get(peer)] : [...this.links.values()];
    if (links.some((link) => link?.wanted ? direct(link.wanted) : false)) return 'given';
    if (!peer || !this.links.get(peer)?.wanted) return null;
    const sighting = this.found.get(peer);
    return sighting && sighting.at >= Date.now() - this.limits.sightingTtlMs && direct(sighting.addresses) ? 'sighting' : null;
  }

  private async denyPeer(peer: PeerId, direction: 'inbound' | 'outbound', remoteAddr: Multiaddr): Promise<boolean> {
    const key = peer.toString();
    if (this.relayIds.has(key)) return false;
    let reason: RefusalRecord['reason'] | null = null;
    // Each connection holds streams and buffers; a peer needs one, or two while an upgrade replaces a relayed route.
    // Connections already let through and not yet open count too, and this one is counted before the first await, so
    // connections that arrive together are counted one after another, never all against the same total.
    if (this.connectionsOf(key) >= this.limits.connectionsPerPeer) reason = 'too-many-connections';
    else {
      const release = this.holdPlace(key);
      let allowed = false;
      try { allowed = await this.allow(key, { direction, remoteAddr: remoteAddr.toString(), relayed: isCircuit(remoteAddr) }); }
      catch { allowed = false; }
      if (allowed !== true) { reason = 'gate'; release(); }
    }
    if (reason === null) return false;
    this.recordRefusal(key, direction, remoteAddr.toString(), reason);
    return true;
  }

  private recordRefusal(key: string, direction: 'inbound' | 'outbound', remoteAddr: string, reason: RefusalRecord['reason']): void {
    const record: RefusalRecord = { at: Date.now(), peer: key, direction, remoteAddr, reason };
    push(this.refused, record);
    if (direction === 'outbound' && this.dialing.has(key)) this.refusedDuringDial.add(key);
    this.emit('refused', record);
  }

  /** Open connections to a peer plus those the gate let through that libp2p has not opened yet. */
  private connectionsOf(key: string): number {
    const open = this.started ? this.node.getConnections(peerIdFromString(key)).filter((connection) => connection.status === 'open').length : 0;
    return open + (this.reservations.get(key)?.length ?? 0);
  }

  /**
   * Holds a place for a connection the gate is letting through, until libp2p opens it (`connection:open` releases one)
   * or the upgrade could not have finished (the dial deadline). Returns a release for a refusal.
   */
  private holdPlace(key: string): () => void {
    let list = this.reservations.get(key);
    if (!list) { list = []; this.reservations.set(key, list); }
    const timer = setTimeout(() => drop(), this.limits.dialTimeoutMs);
    timer.unref?.();
    const drop = () => {
      const current = this.reservations.get(key);
      const index = current?.indexOf(timer) ?? -1;
      if (!current || index < 0) return;
      clearTimeout(timer);
      current.splice(index, 1);
      if (current.length === 0) this.reservations.delete(key);
    };
    list.push(timer);
    return drop;
  }

  private releaseReservation(key: string): void {
    const list = this.reservations.get(key);
    const timer = list?.shift();
    if (timer) clearTimeout(timer);
    if (list && list.length === 0) this.reservations.delete(key);
  }

  /** The backstop behind the reservations: a connection that opens beyond the cap anyway is closed at once. */
  private overConnectionCap(connection: Connection): boolean {
    const key = connection.remotePeer.toString();
    if (this.relayIds.has(key)) return false;
    const open = this.node.getConnections(connection.remotePeer).filter((entry) => entry.status === 'open').length;
    if (open <= this.limits.connectionsPerPeer) return false;
    this.recordRefusal(key, connection.direction, connection.remoteAddr.toString(), 'too-many-connections');
    connection.abort(new NetError('denied', 'Too many connections from this peer.'));
    return true;
  }

  async registerHandlers(): Promise<void> {
    for (const channel of CHANNELS) {
      await this.node.handle(protocolFor(channel), (stream, connection) => { this.readStream(channel, stream, connection); }, { runOnLimitedConnection: true, force: true, maxInboundStreams: this.limits.inboundStreamsPerChannel, maxOutboundStreams: this.limits.inboundStreamsPerChannel });
    }
  }

  // ---- lifecycle -------------------------------------------------------------------------------------------------

  private exclusive<T>(work: () => Promise<T>): Promise<T> {
    const run = this.serial.then(work, work);
    this.serial = run.then(() => {}, () => {});
    return run;
  }

  async start(): Promise<void> {
    return this.exclusive(async () => {
      if (this.started) return;
      await this.node.start();
      try {
        await this.registerHandlers();
        this.checkProtocols();
      } catch (error) {
        await this.node.stop();
        throw error;
      }
      this.started = true;
      this.currentMode = 'off';
    });
  }

  async stop(): Promise<void> {
    return this.exclusive(async () => {
      if (!this.started) return;
      await this.closeEverything('stopped');
      this.started = false;
      this.currentMode = 'off';
      for (const [key, request] of this.pending) { clearTimeout(request.timer); request.reject(new NetError('stopped', 'The node was stopped before the answer came.')); this.pending.delete(key); }
      for (const slots of this.bulkSlots.values()) slots.failAll(new NetError('stopped', 'The node was stopped.'));
      this.bulkSlots.clear();
      await this.node.stop();
    });
  }

  async setMode(config: ModeConfig): Promise<void> {
    // Checked and rewritten before anything else happens, so a refused address never reaches a listener.
    const listen = config.mode === 'lan' ? config.listen.map((text) => lanListenAddress(text, config.allowWildcard === true)) : [];
    const relays = config.mode === 'off' ? [] : (config.relays ?? []).map((text) => {
      const address = parseAddress(text);
      const peer = lastPeerIn(address);
      if (!peer || isCircuit(address)) throw new NetError('invalid-address', `A relay address must end in /p2p/<relay id> and name no circuit: ${text}`);
      return { address, peer };
    });
    if (config.mode === 'lan' && listen.length === 0) throw new NetError('invalid-address', 'Lan mode needs at least one listen address; this layer never picks interfaces by itself.');
    if (config.mode === 'relay-only' && relays.length === 0) throw new NetError('invalid-address', 'Relay-only mode needs at least one relay address.');
    return this.exclusive(async () => {
      if (!this.started) throw new NetError('stopped', 'Start the node before choosing a mode.');
      await this.closeEverything('mode-change');
      this.failedListens = [];
      this.currentMode = config.mode;
      this.relays = relays.map(({ address, peer }) => ({ address, hostKey: withoutPeers(address), peer, listeners: [], state: 'idle', attempt: 0, error: null, timer: null }));
      for (const relay of this.relays) this.relayIds.add(relay.peer);
      if (config.mode === 'off') return;
      if (listen.length > 0) {
        // one address at a time: libp2p fails the whole listen when any one address cannot be opened (an address another
        // program holds there, a port Windows reserves on one adapter, an adapter going away), which left a host listening
        // on nothing at all (2026-11-23, the owner's PC after a restart). The node listens wherever it can and keeps the
        // failures to report; only when no address opens is the mode refused
        const manager = this.hooks().transportManager;
        const failures: ListenFailure[] = [];
        let lastError: unknown = null;
        for (const address of listen) {
          const before = new Set(manager.getListeners());
          try { await manager.listen([address]); }
          catch (error) {
            lastError = error;
            failures.push({ address: address.toString(), error: listenReason(error) });
            // the listener libp2p made for the failed address never opened: it goes, so nothing half-made stays behind. A
            // listener that never opened says no 'close' of its own, and libp2p drops it from its list only on that event
            await Promise.allSettled(manager.getListeners().filter((l) => !before.has(l)).map(async (l) => {
              await l.close();
              if (l.getAddrs().length === 0) (l as unknown as EventTarget).dispatchEvent(new Event('close'));
            }));
          }
        }
        this.failedListens = failures;
        if (failures.length === listen.length) {
          await this.closeEverything('mode-change');
          this.currentMode = 'off';
          throw new NetError('listen-failed', `Could not listen on ${failures.map((f) => `${f.address} (${f.error})`).join(', ')}`, { cause: lastError });
        }
      }
      const epoch = this.epoch;
      for (const relay of this.relays) void this.reserve(relay, epoch);
    });
  }

  /** Closes everything a mode holds. Called inside `exclusive`. */
  private async closeEverything(reason: 'mode-change' | 'stopped'): Promise<void> {
    this.epoch++;
    await this.stopNearby();
    // Sightings came from unauthenticated multicast under the old mode; none may make an address dialable in the new one.
    this.found.clear();
    for (const relay of this.relays) if (relay.timer) clearTimeout(relay.timer);
    // Emptied before the connections close, so a relay connection closing below is not taken for a lost relay to retry.
    this.relays = [];
    const error = reason === 'stopped' ? new NetError('stopped', 'The node was stopped.') : new NetError('peer-closed', 'The node changed mode, which closes every connection.');
    for (const link of this.links.values()) {
      link.wanted = null;
      if (link.reconnectTimer) { clearTimeout(link.reconnectTimer); link.reconnectTimer = null; }
      this.setState(link, 'closed', reason);
      this.failQueues(link, error);
    }
    // A relay listen libp2p has not finished would otherwise complete after this, leaving a reservation, an advertised
    // circuit address and a refresh timer behind. libp2p bounds each (5 s to reach the relay, 5 s to reserve).
    if (this.inflightListens.size > 0) {
      let cap: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.allSettled([...this.inflightListens]), new Promise((resolve) => { cap = setTimeout(resolve, 20_000); })]);
      clearTimeout(cap);
    }
    const listeners = this.started ? this.hooks().transportManager.getListeners() : [];
    for (const listener of listeners) this.detachCircuit(listener);
    this.circuitListeners.clear();
    await Promise.allSettled(listeners.map((listener) => listener.close()));
    await Promise.allSettled(this.node.getConnections().map((connection) => this.closeConnection(connection)));
    for (const link of this.links.values()) for (const cl of link.conns.values()) this.dropConnLink(link, cl, error);
    this.links.clear();
    this.relayIds.clear();
    this.refusedDuringDial.clear();
    for (const timers of this.reservations.values()) for (const timer of timers) clearTimeout(timer);
    this.reservations.clear();
    this.handshakes.clear();
  }

  /**
   * Takes a finished listener's handlers off the reservation store. A listener this node made for a relay whose fields
   * are gone is counted and said once to the log; any other listener (TCP) has nothing to take off.
   */
  private detachCircuit(listener: Listener): void {
    if (detachCircuitListener(listener) || !this.circuitListeners.has(listener)) return;
    this.circuitCleanupMisses++;
    sayOnce('circuit-cleanup', 'The installed circuit relay no longer has the fields this layer uses to take a finished relay listener\'s handlers off its reservation store; each relay retry may now leave a handler behind until the next mode change. Check server/collab/net/peer-node.ts detachCircuitListener against the library.');
  }

  private async closeConnection(connection: Connection): Promise<void> {
    try { await connection.close({ signal: AbortSignal.timeout(2_000) }); }
    catch (error) { connection.abort(error instanceof Error ? error : new Error(String(error))); }
  }

  private hooks(): HookComponents {
    return this.node.services.latticeHooks.components;
  }

  // ---- nearby discovery ------------------------------------------------------------------------------------------

  async setNearby(enabled: boolean): Promise<void> {
    return this.exclusive(async () => {
      if (!enabled) return this.stopNearby();
      if (!this.started) throw new NetError('stopped', 'Start the node before turning nearby discovery on.');
      if (this.currentMode !== 'lan') throw new NetError('wrong-mode', 'Nearby discovery runs only in lan mode, while this node listens on the local network.');
      if (this.nearby) return;
      const service = this.nearbyFactory(this.hooks());
      const onPeer = (event: CustomEvent<PeerInfo>) => {
        const peer = event.detail.id.toString();
        if (peer === this.peerId) return;
        // A sighting is unauthenticated multicast: only its first few direct addresses are kept, cleaned and cut short
        // (they reach the diagnostics), and they make a dial allowed only until `sightingTtlMs` has passed.
        const addresses: string[] = [];
        for (const address of event.detail.multiaddrs) {
          if (addresses.length >= this.limits.sightingAddresses) break;
          let text: string;
          try { text = address.toString(); }
          catch { continue; }
          // One that cleaning would change is dropped rather than kept altered: what is dialable must be exactly what was seen.
          if (text.length > 200 || isCircuit(address) || cleanPeerText(text, 200) !== text) continue;
          addresses.push(text);
        }
        // Bounded: the oldest sighting goes once 64 peers have been seen.
        this.found.delete(peer);
        this.found.set(peer, { peer, addresses, at: Date.now() });
        if (this.found.size > 64) this.found.delete(this.found.keys().next().value!);
        this.emit('discovered', { peer, addresses });
      };
      service.addEventListener('peer', onPeer);
      try { await service.start(); this.nearbyError = null; }
      catch (error) {
        service.removeEventListener('peer', onPeer);
        this.nearbyError = message(error);
        throw new NetError('listen-failed', `Nearby discovery could not start: ${message(error)}`, { cause: error });
      }
      this.nearby = { service, onPeer };
    });
  }

  private async stopNearby(): Promise<void> {
    const nearby = this.nearby;
    this.nearby = null;
    // Turning nearby discovery off withdraws what it reported: those addresses are no longer dialable.
    this.found.clear();
    if (!nearby) return;
    nearby.service.removeEventListener('peer', nearby.onPeer);
    try { await nearby.service.stop(); }
    catch (error) { this.nearbyError = message(error); }
  }

  // ---- relays ----------------------------------------------------------------------------------------------------

  /** Queues a reservation behind any other: two begun together left the second waiting for ever (measured, 2026-11-22). */
  private reserve(relay: RelayEntry, epoch: number): Promise<void> {
    relay.timer = null;
    const run = this.relayChain.then(() => this.reserveNow(relay, epoch));
    this.relayChain = run.catch(() => {});
    return run;
  }

  /**
   * One reservation attempt. libp2p's listen takes no abort signal, so it is never abandoned: it is awaited to the end
   * (libp2p bounds it: 5 s to reach the relay, 5 s to reserve), tracked so a mode change waits for it before closing,
   * and the listener it made is remembered so its handlers come off libp2p's reservation store when it is done with.
   */
  private async reserveNow(relay: RelayEntry, epoch: number): Promise<void> {
    if (epoch !== this.epoch) return;
    this.setRelay(relay, 'reserving');
    const transports = this.hooks().transportManager;
    // An earlier listener for this relay (a failed try, or one whose reservation was lost) is finished with.
    for (const old of relay.listeners) this.detachCircuit(old);
    const before = new Set(transports.getListeners());
    const listening = transports.listen([relay.address.encapsulate('/p2p-circuit')]);
    // libp2p adds the new listener to its list before its first wait, so it can be told apart now.
    relay.listeners = transports.getListeners().filter((listener) => !before.has(listener));
    for (const listener of relay.listeners) this.circuitListeners.add(listener);
    const tracked = listening.then(() => {}, () => {});
    this.inflightListens.add(tracked);
    void tracked.then(() => { this.inflightListens.delete(tracked); });
    try {
      await listening;
      if (epoch !== this.epoch) return;
      relay.attempt = 0;
      relay.error = null;
      this.setRelay(relay, 'reserved');
    } catch (error) {
      for (const listener of relay.listeners) this.detachCircuit(listener);
      if (epoch !== this.epoch) return;
      relay.error = cleanPeerText(message(error), 400);
      this.setRelay(relay, 'failed', relay.error);
      this.retryRelay(relay, epoch);
    }
  }

  /**
   * Tries a relay again after a bounded wait. Each try that fails leaves one closed listener record inside libp2p until
   * the next mode change clears them all, so the tries are capped (the reconnect backoff's attempts).
   */
  private retryRelay(relay: RelayEntry, epoch: number): void {
    if (relay.timer || relay.attempt >= this.backoff.maxAttempts) return;
    const delay = backoffDelay(relay.attempt, this.backoff);
    relay.attempt++;
    relay.timer = setTimeout(() => { void this.reserve(relay, epoch); }, delay);
  }

  private setRelay(relay: RelayEntry, state: RelayState, error?: string): void {
    relay.state = state;
    this.emit('relay', { address: relay.address.toString(), peer: relay.peer, state, ...(error ? { error } : {}) });
  }

  // ---- connections -----------------------------------------------------------------------------------------------

  async connect(peerId: string, addresses: string[], options: { signal?: AbortSignal } = {}): Promise<PeerStatus> {
    if (!this.started) throw new NetError('stopped', 'The node is stopped.');
    if (this.currentMode === 'off') throw new NetError('mode-off', 'The node is off: it dials nothing until a mode is chosen.');
    let expected: PeerId;
    try { expected = peerIdFromString(peerId); }
    catch (error) { throw new NetError('invalid-address', `Not a peer id: ${peerId}`, { cause: error }); }
    if (expected.equals(this.node.peerId)) throw new NetError('invalid-address', 'A node cannot connect to itself.');
    const parsed: Multiaddr[] = [];
    for (const text of addresses) {
      const address = parseAddress(text);
      const named = lastPeerIn(address);
      // An address that names its own peer must name the expected one; anything else is refused before any dial.
      if (named && named !== peerId && !(isCircuit(address) && address.toString().endsWith('/p2p-circuit'))) {
        const record: MismatchRecord = { at: Date.now(), expected: peerId, addresses, error: `The address names ${named}.` };
        push(this.mismatches, record);
        throw new NetError('identity-mismatch', `The address ${text} names ${named}, not the expected ${peerId}.`);
      }
      const full = named === peerId ? address : address.encapsulate(`/p2p/${peerId}`);
      // Relays come only from the mode's configuration: a circuit through any other host is refused outright.
      if (isCircuit(full) && !this.viaConfiguredRelay(full)) throw new NetError('invalid-address', `${text} goes through a relay this node was not configured with.`);
      if (this.currentMode === 'relay-only' && !isCircuit(full)) continue;
      parsed.push(full);
    }
    if (parsed.length === 0) throw new NetError('invalid-address', this.currentMode === 'relay-only' ? 'Relay-only mode dials only relay circuit addresses, and none was given.' : 'No address to dial.');
    const link = this.links.get(peerId) ?? this.newLink(expected);
    link.wanted = parsed;
    if (this.readyConn(link)) return this.status(link);
    if (link.state === 'closed') this.setState(link, 'connecting', 'dialing');
    try {
      await this.dialLink(link, options.signal);
    } catch (error) {
      const code = error instanceof NetError ? error.code : 'dial-failed';
      if (link.state !== 'closed') {
        link.wanted = null;
        this.setState(link, 'closed', code === 'identity-mismatch' || code === 'denied' || code === 'version-incompatible' || code === 'hello-timeout' ? code : 'dial-failed');
        this.failQueues(link, new NetError('peer-closed', `The connection to ${peerId} could not be made.`));
      }
      throw error;
    }
    return this.status(link);
  }

  private async dialLink(link: PeerLink, signal?: AbortSignal): Promise<void> {
    const epoch = this.epoch;
    const addresses = link.wanted ?? [];
    const timeout = AbortSignal.timeout(this.limits.dialTimeoutMs);
    this.refusedDuringDial.delete(link.key);
    this.dialing.add(link.key);
    let connection: Connection;
    try {
      connection = await this.node.dial(addresses, { signal: signal ? AbortSignal.any([signal, timeout]) : timeout });
    } catch (error) {
      this.dialing.delete(link.key);
      const chain = errorChain(error);
      let code: NetErrorCode = 'dial-failed';
      // libp2p's upgrader rewraps Noise's UnexpectedPeerError as an EncryptionFailedError carrying only its words.
      if (chain.some((inner) => inner.name === 'UnexpectedPeerError' || /does not match expected remote peer/i.test(inner.message))) code = 'identity-mismatch';
      else if (this.refusedDuringDial.has(link.key)) code = 'denied';
      else if (signal?.aborted) code = 'aborted';
      const text = cleanPeerText(chain.map((inner) => inner.message).filter(Boolean).slice(0, 3).join(' / ') || message(error), 400);
      this.refusedDuringDial.delete(link.key);
      push(this.dialAttempts, { at: Date.now(), peer: link.key, addresses: addresses.map(String), ok: false, code, error: text });
      if (code === 'identity-mismatch') push(this.mismatches, { at: Date.now(), expected: link.key, addresses: addresses.map(String), error: text });
      throw new NetError(code, code === 'identity-mismatch' ? `The peer that answered is not ${link.key}: ${text}` : code === 'denied' ? `The connection gate refused ${link.key}.` : `Could not reach ${link.key}: ${text}`, { cause: error });
    }
    this.dialing.delete(link.key);
    if (epoch !== this.epoch) { await this.closeConnection(connection); throw new NetError('peer-closed', 'The node changed mode during the dial.'); }
    if (!connection.remotePeer.equals(link.peerId)) {
      // libp2p checks the peer during the handshake; this second check costs nothing and keeps the promise explicit.
      await this.closeConnection(connection);
      push(this.mismatches, { at: Date.now(), expected: link.key, addresses: addresses.map(String), error: `Answered by ${connection.remotePeer.toString()}.` });
      throw new NetError('identity-mismatch', `The peer that answered is ${connection.remotePeer.toString()}, not ${link.key}.`);
    }
    const cl = this.ensureConnLink(connection);
    if (!cl) throw new NetError('dial-failed', 'The connection closed before it could be used.');
    try { await cl.whenReady; }
    catch (error) {
      // The words can carry what libp2p said about the peer's own bytes: cleaned and cut short like every peer text here.
      push(this.dialAttempts, { at: Date.now(), peer: link.key, addresses: addresses.map(String), ok: false, code: error instanceof NetError ? error.code : 'dial-failed', error: cleanPeerText(message(error), 400) });
      throw error;
    }
    push(this.dialAttempts, { at: Date.now(), peer: link.key, addresses: addresses.map(String), ok: true });
  }

  async probe(address: string, options: { signal?: AbortSignal } = {}): Promise<string> {
    if (!this.started) throw new NetError('stopped', 'The node is stopped.');
    if (this.currentMode === 'off') throw new NetError('mode-off', 'The node is off: it dials nothing until a mode is chosen.');
    if (this.currentMode !== 'lan') throw new NetError('wrong-mode', 'A probe dials directly, which relay-only never does.');
    const parsed = parseAddress(address);
    const parts = parsed.getComponents();
    if (parts.length !== 2 || (parts[0]!.name !== 'ip4' && parts[0]!.name !== 'ip6') || parts[1]!.name !== 'tcp') throw new NetError('invalid-address', 'A probe dials one IP address and TCP port, and nothing else.');
    const key = withoutPeers(parsed);
    if (!this.probeDials.take()) throw new NetError('rate-exceeded', 'Too many dials to unknown peers just now; try again in a few seconds.');
    const epoch = this.epoch;
    const timeout = AbortSignal.timeout(this.limits.dialTimeoutMs);
    this.probing.add(key);
    let connection: Connection;
    try {
      connection = await this.node.dial(parsed, { signal: options.signal ? AbortSignal.any([options.signal, timeout]) : timeout });
    } catch (error) {
      const chain = errorChain(error);
      const text = cleanPeerText(chain.map((inner) => inner.message).filter(Boolean).slice(0, 3).join(' / ') || message(error), 400);
      const code: NetErrorCode = options.signal?.aborted ? 'aborted' : /gate|denied|refus/i.test(text) ? 'denied' : 'dial-failed';
      push(this.dialAttempts, { at: Date.now(), peer: '(probe)', addresses: [parsed.toString()], ok: false, code, error: text });
      throw new NetError(code, `Could not reach ${parsed.toString()}: ${text}`, { cause: error });
    } finally {
      this.probing.delete(key);
    }
    if (epoch !== this.epoch) { await this.closeConnection(connection); throw new NetError('peer-closed', 'The node changed mode during the dial.'); }
    if (connection.remotePeer.equals(this.node.peerId)) { await this.closeConnection(connection); throw new NetError('invalid-address', 'That address is this node itself.'); }
    const remote = connection.remotePeer.toString();
    const link = this.links.get(remote) ?? this.newLink(connection.remotePeer);
    if (link.state === 'closed') this.setState(link, 'connecting', 'dialing');
    const cl = this.ensureConnLink(connection);
    if (!cl) throw new NetError('dial-failed', 'The connection closed before it could be used.');
    await cl.whenReady;
    push(this.dialAttempts, { at: Date.now(), peer: remote, addresses: [parsed.toString()], ok: true });
    return remote;
  }

  async disconnect(peerId: string): Promise<void> {
    const link = this.links.get(peerId);
    if (!link) return;
    link.wanted = null;
    if (link.reconnectTimer) { clearTimeout(link.reconnectTimer); link.reconnectTimer = null; }
    this.setState(link, 'closed', 'requested');
    this.failQueues(link, new NetError('peer-closed', `${peerId} was disconnected.`));
    await Promise.allSettled([...link.conns.values()].map((cl) => this.closeConnection(cl.conn)));
  }

  private newLink(peerId: PeerId): PeerLink {
    const link: PeerLink = {
      key: peerId.toString(), peerId, state: 'closed', reason: 'requested', since: Date.now(), wanted: null, conns: new Map(), queues: new Map(),
      pumping: { priority: false, bulk: false }, turn: 0, idleWaiters: [], attempt: 0, reconnectTimer: null, inboundRequests: 0, requestWaiters: [],
    };
    this.links.set(link.key, link);
    return link;
  }

  /** The record of a connection to a peer (not to a relay), made once; sends this side's hello on it. */
  private ensureConnLink(connection: Connection): ConnLink | undefined {
    const key = connection.remotePeer.toString();
    if (this.relayIds.has(key) || connection.status !== 'open' || !this.started) return undefined;
    const link = this.links.get(key) ?? this.newLink(connection.remotePeer);
    const existing = link.conns.get(connection.id);
    if (existing) return existing;
    const cl: ConnLink = {
      conn: connection, relayed: isCircuit(connection.remoteAddr), out: new Map(), helloSent: deferred<void>(), helloReceived: deferred<Hello>(),
      ready: false, whenReady: Promise.resolve(), remote: null, helloTimer: null,
    };
    link.conns.set(connection.id, cl);
    cl.helloTimer = setTimeout(() => {
      cl.helloTimer = null;
      if (cl.helloReceived.settled) return;
      cl.helloReceived.reject(new NetError('hello-timeout', `${key} did not say its version hello within ${this.limits.helloTimeoutMs} ms.`));
    }, this.limits.helloTimeoutMs);
    cl.whenReady = Promise.all([cl.helloSent.promise, cl.helloReceived.promise]).then(() => { this.onConnReady(link, cl); });
    cl.whenReady.catch((error: unknown) => { void this.onConnFailed(link, cl, error); });
    void this.sendHello(cl);
    return cl;
  }

  private async sendHello(cl: ConnLink): Promise<void> {
    try {
      const stream = await this.outStream(cl, 'control');
      await this.writeAll(stream, encodeFrame({ kind: FrameKind.hello, id: '', body: encodeHello(this.hello) }, this.limits.frameCeiling.control));
      cl.helloSent.resolve();
    } catch (error) {
      cl.helloSent.reject(new NetError('connection-lost', `Could not send the version hello: ${message(error)}`, { cause: error }));
    }
  }

  private onConnReady(link: PeerLink, cl: ConnLink): void {
    if (!link.conns.has(cl.conn.id) || cl.conn.status !== 'open') return;
    cl.ready = true;
    if (cl.helloTimer) { clearTimeout(cl.helloTimer); cl.helloTimer = null; }
    link.attempt = 0;
    if (link.reconnectTimer) { clearTimeout(link.reconnectTimer); link.reconnectTimer = null; }
    const wasConnected = link.state === 'connected-direct' || link.state === 'connected-relay';
    this.updateRoute(link, wasConnected ? 'route-changed' : link.wanted ? 'connected' : 'inbound');
    this.kick(link);
  }

  private async onConnFailed(link: PeerLink, cl: ConnLink, error: unknown): Promise<void> {
    if (error instanceof NetError && error.code === 'version-incompatible') {
      link.wanted = null;
      this.setState(link, 'closed', 'version-incompatible');
      this.failQueues(link, error);
      // Let this side's own hello reach the peer first, so both can show why.
      await Promise.race([cl.helloSent.promise.catch(() => {}), new Promise((resolve) => setTimeout(resolve, 1_000).unref())]);
    } else if (error instanceof NetError && error.code === 'hello-timeout' && link.wanted === null && this.readyConn(link) === undefined) {
      this.setState(link, 'closed', 'hello-timeout');
    }
    await this.closeConnection(cl.conn);
  }

  private onConnectionClose(connection: Connection): void {
    const key = connection.remotePeer.toString();
    if (this.relayIds.has(key)) {
      // A relay whose last connection closed has dropped this node's reservation with it.
      const open = this.node.getConnections(connection.remotePeer).some((other) => other.id !== connection.id && other.status === 'open');
      if (!open) {
        for (const relay of this.relays) {
          if (relay.peer !== key || relay.state !== 'reserved') continue;
          relay.error = 'The connection to the relay closed.';
          this.setRelay(relay, 'lost', relay.error);
          this.retryRelay(relay, this.epoch);
        }
      }
      return;
    }
    const link = this.links.get(key);
    const cl = link?.conns.get(connection.id);
    if (!link || !cl) return;
    this.dropConnLink(link, cl, new NetError('connection-lost', 'The connection closed.'));
    if (this.readyConn(link)) { this.updateRoute(link, 'route-changed'); return; }
    if (link.conns.size > 0) return; // another connection is still saying its hello
    if (link.state === 'closed') return;
    if (link.wanted && !TERMINAL_REASONS.has(link.reason)) {
      this.setState(link, 'reconnecting', 'connection-lost');
      this.scheduleReconnect(link);
    } else if (link.state === 'connecting' || link.state === 'reconnecting') {
      // A dial in progress decides for itself.
    } else {
      this.setState(link, 'closed', 'remote-closed');
      this.failQueues(link, new NetError('peer-closed', `${link.key} closed the connection.`));
    }
  }

  private dropConnLink(link: PeerLink, cl: ConnLink, error: NetError): void {
    link.conns.delete(cl.conn.id);
    if (cl.helloTimer) { clearTimeout(cl.helloTimer); cl.helloTimer = null; }
    cl.ready = false;
    if (!cl.helloSent.settled) cl.helloSent.reject(error);
    if (!cl.helloReceived.settled) cl.helloReceived.reject(error);
    cl.out.clear();
  }

  private scheduleReconnect(link: PeerLink): void {
    if (link.reconnectTimer || !link.wanted) return;
    if (link.attempt >= this.backoff.maxAttempts) {
      link.wanted = null;
      this.setState(link, 'closed', 'reconnect-exhausted');
      this.failQueues(link, new NetError('peer-closed', `Gave up reconnecting to ${link.key} after ${link.attempt} tries.`));
      return;
    }
    const delay = backoffDelay(link.attempt, this.backoff);
    link.attempt++;
    this.emit('state', { peer: link.key, state: link.state, previous: link.state, reason: link.reason, attempt: link.attempt, delayMs: delay });
    const epoch = this.epoch;
    link.reconnectTimer = setTimeout(() => {
      link.reconnectTimer = null;
      if (epoch !== this.epoch || link.state !== 'reconnecting' || !link.wanted) return;
      this.dialLink(link).catch((error: unknown) => {
        if (epoch !== this.epoch || link.state !== 'reconnecting') return;
        const code = error instanceof NetError ? error.code : 'dial-failed';
        if (code === 'identity-mismatch' || code === 'denied' || code === 'version-incompatible') {
          link.wanted = null;
          this.setState(link, 'closed', code);
          this.failQueues(link, new NetError('peer-closed', `Stopped reconnecting to ${link.key}: ${code}.`));
        } else {
          this.scheduleReconnect(link);
        }
      });
    }, delay);
  }

  /** The connection frames go on: a ready direct one before a ready relayed one. */
  private readyConn(link: PeerLink): ConnLink | undefined {
    let best: ConnLink | undefined;
    for (const cl of link.conns.values()) {
      if (!cl.ready || cl.conn.status !== 'open') continue;
      if (!best || (best.relayed && !cl.relayed)) best = cl;
    }
    return best;
  }

  private updateRoute(link: PeerLink, reason: PeerReason): void {
    const best = this.readyConn(link);
    if (!best) return;
    this.setState(link, best.relayed ? 'connected-relay' : 'connected-direct', reason);
  }

  private setState(link: PeerLink, state: PeerState, reason: PeerReason): void {
    const previous = link.state;
    if (previous === state || !canTransition(previous, state)) return;
    link.state = state;
    link.reason = reason;
    link.since = Date.now();
    this.emit('state', { peer: link.key, state, previous, reason });
    const from = routeOf(previous);
    const to = routeOf(state);
    if (from !== to) this.emit('route', { peer: link.key, from, to });
  }

  // ---- streams and frames ----------------------------------------------------------------------------------------

  private outStream(cl: ConnLink, channel: Channel): Promise<Stream> {
    let opening = cl.out.get(channel);
    if (!opening) {
      // negotiateFully: a lazily negotiated stream takes every write into a buffer of its own until the peer confirms the
      // protocol, so `send` would report room that is not there (measured: 60 MiB "written" in 15 ms, none received).
      opening = cl.conn.newStream(protocolFor(channel), { runOnLimitedConnection: true, negotiateFully: true, signal: AbortSignal.timeout(this.limits.dialTimeoutMs) });
      cl.out.set(channel, opening);
      const current = opening;
      opening.then((stream) => {
        // A stream that ends (reset, idle, the peer's reader refused a frame) is replaced by the next write.
        stream.addEventListener('close', () => { if (cl.out.get(channel) === current) cl.out.delete(channel); }, { once: true });
        this.watchReplies(cl, channel, stream);
      }, () => { if (cl.out.get(channel) === current) cl.out.delete(channel); });
    }
    return opening;
  }

  /**
   * Nothing is ever sent back on a stream this node writes (OUTBOUND_REPLY_BYTES). Without a reader, libp2p would keep
   * whatever came back, up to 4 MiB a piece at a time, and then abort the stream with this node's frames still on it.
   * Listening here keeps libp2p from holding any of it, and the first byte past the allowance ends the stream (the frame
   * being written is reported as not sent; queued frames go on a new stream) and is a strike against the peer.
   */
  private watchReplies(cl: ConnLink, channel: Channel, stream: Stream): void {
    const allowance = OUTBOUND_REPLY_BYTES[channel];
    let received = 0;
    const onReply = (event: { data: { byteLength: number } }) => {
      received += event.data.byteLength;
      if (received <= allowance) return;
      stream.removeEventListener('message', onReply);
      const error = new NetError('stream-overrun', `The peer sent bytes back on this node's ${channel} stream, which carries frames one way only.`);
      const link = this.links.get(cl.conn.remotePeer.toString());
      if (link) this.strike(link, channel, error);
      stream.abort(error);
    };
    stream.addEventListener('message', onReply);
  }

  /** A frame refused on a channel: recorded and reported, and a strike when the peer provably caused it. */
  private strike(link: PeerLink, channel: Channel, error: NetError): void {
    this.strikePeer(link.key, channel, error);
  }

  private rejected(link: PeerLink, channel: Channel, error: NetError): void {
    const text = cleanPeerText(error.message, 400);
    push(this.rejectedFrames, { at: Date.now(), peer: link.key, channel, code: error.code, error: text });
    this.emit('frame-rejected', { peer: link.key, channel, code: error.code, error: text });
  }

  /**
   * A strike for a violation the peer provably committed (fix pass 3, item 3): a frame above a ceiling, bytes that are
   * not frames, more than a stream may carry (or anything back on one this node writes), a protocol it may not open, or
   * control frames past their rate. Never for a stall, which this node's own handler or a relay can cause.
   * `strikesBeforeClose` of them within STRIKE_WINDOW_MS close the peer (`misbehaving`): each violation already costs the
   * peer its stream or connection, and this stops one from repeating it for ever. `channel` is null for a violation
   * below the channels (the guard's, or a refused protocol).
   */
  private strikePeer(key: string, channel: Channel | null, error: NetError): void {
    const now = Date.now();
    const text = cleanPeerText(error.message, 400);
    const link = this.links.get(key);
    if (channel && link) this.rejected(link, channel, error);
    const record = this.strikes.get(key) ?? { times: [], at: now, code: error.code, error: text };
    record.times = record.times.filter((at) => now - at < STRIKE_WINDOW_MS);
    record.times.push(now);
    Object.assign(record, { at: now, code: error.code, error: text });
    this.strikes.delete(key);
    this.strikes.set(key, record);
    // Bounded like every diagnostic: the peer struck longest ago is forgotten first.
    if (this.strikes.size > 64) this.strikes.delete(this.strikes.keys().next().value!);
    if (record.times.length < this.limits.strikesBeforeClose) return;
    // A configured relay is not a member: what it did already cost it the stream or connection, and its reservation is
    // this node's own to keep or retry.
    if (this.relayIds.has(key)) return;
    void this.closeMisbehaving(link ?? this.newLink(peerIdFromString(key)));
  }

  private async closeMisbehaving(link: PeerLink): Promise<void> {
    link.wanted = null;
    if (link.reconnectTimer) { clearTimeout(link.reconnectTimer); link.reconnectTimer = null; }
    if (link.state === 'closed') {
      // Already closed (its connection ended for the last violation): it still has to be reported as misbehaving, which
      // is terminal and which the caller bans on. A same-state change is not a transition, so it is said directly.
      if (link.reason !== 'misbehaving') {
        link.reason = 'misbehaving';
        link.since = Date.now();
        this.emit('state', { peer: link.key, state: 'closed', previous: 'closed', reason: 'misbehaving' });
      }
    } else {
      this.setState(link, 'closed', 'misbehaving');
    }
    this.failQueues(link, new NetError('peer-closed', `${link.key} was disconnected after repeated protocol violations; nothing queued for it was sent.`));
    const open = this.started ? this.node.getConnections(link.peerId) : [];
    await Promise.allSettled([...new Set([...[...link.conns.values()].map((cl) => cl.conn), ...open])].map((connection) => this.closeConnection(connection)));
  }

  /**
   * Hands bytes to the stream and resolves once its write buffer is empty, that is once yamux has taken them within the
   * peer's window. This is the backpressure every queue above relies on. It waits for the stream's own `idle` event
   * rather than `onDrain()`: in the installed @libp2p/utils (7.4.5) the drain promise is never renewed after the first
   * drain, so every later `onDrain()` resolves at once (measured: 60 MiB "written" in 16 ms with nothing received).
   */
  private async writeAll(stream: Stream, bytes: Uint8Array): Promise<void> {
    stream.send(bytes);
    if (stream.writeBufferLength === 0) return;
    await new Promise<void>((resolve, reject) => {
      const done = (error?: Error) => {
        clearTimeout(timer);
        stream.removeEventListener('idle', onIdle);
        stream.removeEventListener('close', onClose);
        if (error) reject(error); else resolve();
      };
      // libp2p also says `idle` when it throws unsent bytes away (an abort, or the peer closing its reading end), before
      // it says `close`. Taken as written, the frame would be reported sent when it never left (fix pass 2, item 5).
      const onIdle = () => done(stream.status !== 'open' || stream.writeStatus === 'closed' || stream.remoteReadStatus === 'closed'
        ? new NetError('connection-lost', 'The stream ended with these bytes unsent.') : undefined);
      const onClose = () => done(new NetError('connection-lost', 'The stream closed before its bytes were written.'));
      const timer = setTimeout(() => done(new NetError('connection-lost', `The peer took none of a write for ${this.limits.requestTimeoutMs} ms.`)), this.limits.requestTimeoutMs);
      stream.addEventListener('idle', onIdle);
      stream.addEventListener('close', onClose);
      if (stream.writeBufferLength === 0) onIdle();
    });
  }

  /**
   * Reads frames from a peer's stream with real backpressure, holding memory in proportion to the bytes it holds.
   *
   * It listens for the stream's messages (its async iterator buffers without a limit) and copies each chunk into the
   * frame reader's one buffer as it arrives (FrameReader says why). It pauses the peer once the frames waiting for their
   * handlers reach `highWater` bytes on the wire (whole frames, header included, so empty frames count),
   * `pendingFramesPerStream` frames, or `pendingChunksPerStream` pieces of one frame. Pausing stops yamux's window
   * updates (flowControl), so the peer can send at most the rest of one window (STREAM_WINDOW_MAX_BYTES), which still
   * reaches this reader and is copied; its `send` then reports a full stream and its queue for this channel fills, so a
   * slow handler here becomes a visible full queue there. More than a window allows (`holdCap`) resets the stream.
   *
   * Two clocks run whether the stream is paused or not, and either resets it with `frame-timeout`. Idle: a stream that
   * holds data must make progress (new bytes while the peer may send, or the handler taking a frame) within
   * `frameIdleMs`. Deadline: the frame at the front must be finished within `frameDeadlineMs` of its first byte or of
   * the handler last taking a frame, so a peer trickling a byte now and then cannot hold a stream for ever.
   */
  private readStream(channel: Channel, stream: Stream, connection: Connection): void {
    const cl = this.ensureConnLink(connection);
    const link = this.links.get(connection.remotePeer.toString());
    if (!cl || !link) { stream.abort(new Error('This node does not take streams from that peer.')); return; }
    const ceiling = this.limits.frameCeiling[channel];
    const reader = new FrameReader(ceiling);
    const highWater = Math.max(ceiling, 256 * 1024);
    // Below highWater when the pause came, plus at most the one window the peer had already been granted.
    const holdCap = highWater + STREAM_WINDOW_MAX_BYTES;
    const maxFrames = this.limits.pendingFramesPerStream;
    const maxChunks = this.limits.pendingChunksPerStream;
    const flow = flowControl(stream);
    const frames: ReadFrame[] = [];
    let held = 0;
    /** Pieces received since a frame was last completed: how finely the current frame is being cut. */
    let chunks = 0;
    let paused = false;
    let processing = false;
    let failed = false;
    let closed = false;
    let idle: ReturnType<typeof setTimeout> | null = null;
    let deadline: ReturnType<typeof setTimeout> | null = null;
    const stats = { capacity: () => reader.capacity, held: () => held + reader.pending };
    this.liveReaders.add(stats);
    // The connection's ledger counts this reader's buffer, its waiting frames and their objects (150 bytes each, measured
    // in the second fix pass), so the whole-connection budget sees what the channels hold.
    const ledger = this.registry.ledgerOf(stream);
    const memory = { memory: () => reader.capacity + held + frames.length * 150 };
    ledger?.readers.add(memory);
    const holding = () => frames.length > 0 || reader.midFrame;
    const stopClocks = () => {
      if (idle) { clearTimeout(idle); idle = null; }
      if (deadline) { clearTimeout(deadline); deadline = null; }
    };
    const fail = (error: unknown) => {
      if (failed) return;
      failed = true;
      stopClocks();
      frames.length = 0;
      held = 0;
      reader.release();
      this.liveReaders.delete(stats);
      ledger?.readers.delete(memory);
      stream.removeEventListener('message', onMessage);
      if (error instanceof NetError) {
        // A frame too large, bytes that are not frames, or more than one window past the pause: the peer provably did
        // these. A stall (`frame-timeout`) is not a strike: this node's own handler stalling, a relay or the network
        // stalling mid-frame all look the same from here (fix pass 3, item 3). It still resets the stream and is reported.
        if (error.code === 'frame-too-large' || error.code === 'invalid-frame' || error.code === 'stream-overrun') this.strike(link, channel, error);
        else if (error.code === 'frame-timeout') this.rejected(link, channel, error);
      }
      stream.abort(error instanceof Error ? error : new Error(String(error)));
    };
    /** Progress: the idle clock starts again, or stops when nothing is held. */
    const progressed = () => {
      if (idle) { clearTimeout(idle); idle = null; }
      if (failed || closed || !holding()) return;
      idle = setTimeout(() => fail(new NetError('frame-timeout', `The ${channel} stream held data with no progress for ${this.limits.frameIdleMs} ms.`)), this.limits.frameIdleMs);
    };
    /**
     * The front frame's deadline: runs while part of a frame is in and not yet whole (a whole frame not yet taken waits
     * on this side, not on the peer), and starts again when `restart` says the front moved.
     */
    const frameClock = (restart: boolean) => {
      if (deadline && (restart || failed || closed || !reader.midFrame || reader.hasWholeFrame)) { clearTimeout(deadline); deadline = null; }
      if (deadline || failed || closed || !reader.midFrame || reader.hasWholeFrame) return;
      deadline = setTimeout(() => fail(new NetError('frame-timeout', `A frame on ${channel} was begun and not finished within ${this.limits.frameDeadlineMs} ms.`)), this.limits.frameDeadlineMs);
    };
    const parse = () => {
      while (frames.length < maxFrames) {
        const frame = reader.next();
        if (!frame) break;
        frames.push(frame);
        held += frame.wireBytes;
        chunks = 0;
        frameClock(true);
      }
    };
    const pause = () => {
      if (paused || closed || stream.status !== 'open') return;
      paused = true;
      this.readPauses++;
      flow.pause();
    };
    const resumeIfRoom = () => {
      if (!paused || frames.length >= maxFrames / 2 || held + reader.pending >= highWater / 2 || chunks >= maxChunks / 2) return;
      paused = false;
      if (!closed && stream.status === 'open') flow.resume();
    };
    const drain = async () => {
      if (processing) return;
      processing = true;
      try {
        while (!failed) {
          parse();
          const frame = frames.shift();
          if (!frame) break;
          held -= frame.wireBytes;
          // The handler taking a frame is progress on this side: both clocks start again.
          progressed();
          frameClock(true);
          resumeIfRoom();
          await this.onFrame(link, cl, channel, frame);
        }
      } catch (error) {
        fail(error);
      } finally {
        processing = false;
        progressed();
      }
    };
    const take = (part: Uint8Array) => {
      if (part.length === 0) return;
      reader.append(part);
      chunks++;
    };
    const onMessage = (event: { data: Uint8Array | Iterable<Uint8Array> }) => {
      if (failed) return;
      try {
        if (event.data instanceof Uint8Array) take(event.data);
        else for (const part of event.data) take(part);
        parse();
      } catch (error) { fail(error); return; }
      if (held + reader.pending > holdCap) { fail(new NetError('stream-overrun', `The peer had ${held + reader.pending} bytes waiting on ${channel}; one window past the pause allows at most ${holdCap}.`)); return; }
      if (!paused && (frames.length >= maxFrames || held + reader.pending >= highWater || chunks >= maxChunks)) pause();
      // New bytes are the peer's progress only while it may send; once paused, only the handler taking frames counts.
      if (!paused || !idle) progressed();
      frameClock(false);
      void drain();
    };
    stream.addEventListener('message', onMessage);
    // Frames already read are still handed on after a close; only the clocks and the reading stop.
    stream.addEventListener('close', () => { closed = true; stopClocks(); stream.removeEventListener('message', onMessage); this.liveReaders.delete(stats); ledger?.readers.delete(memory); }, { once: true });
  }

  private async onFrame(link: PeerLink, cl: ConnLink, channel: Channel, frame: Frame): Promise<void> {
    if (frame.kind === FrameKind.hello) {
      if (channel !== 'control' || cl.helloReceived.settled) throw new NetError('invalid-frame', 'A version hello may come only once, first, on the control channel.');
      const remote = decodeHello(frame.body);
      const verdict = compareHello(this.hello, remote);
      if (!verdict.ok) {
        this.emit('incompatible', { peer: link.key, local: verdict.local, remote: verdict.remote });
        cl.helloReceived.reject(new NetError('version-incompatible', `${link.key} speaks protocol ${verdict.remote.major}.${verdict.remote.minor}; this node speaks ${verdict.local.major}.${verdict.local.minor}.`));
        return;
      }
      cl.remote = remote;
      cl.helloReceived.resolve(remote);
      return;
    }
    // The version comes first: frames that overtake the hello on another stream wait for it.
    await cl.helloReceived.promise;
    if (frame.kind === FrameKind.message) {
      for (const handler of this.messageHandlers.get(channel) ?? []) {
        try { await handler(link.key, frame.body, frame.id); }
        catch (error) { this.emit('handler-error', { peer: link.key, channel, error: error instanceof Error ? error : new Error(String(error)) }); }
      }
    } else if (frame.kind === FrameKind.request) {
      while (link.inboundRequests >= this.limits.inboundRequestsPerPeer) await new Promise<void>((resolve) => link.requestWaiters.push(resolve));
      link.inboundRequests++;
      void this.answer(link, channel, frame).finally(() => { link.inboundRequests--; link.requestWaiters.shift()?.(); });
    } else {
      const request = this.pending.get(this.pendingKey(link.key, channel, frame.id));
      if (!request) { this.lateResponses++; return; }
      if (frame.kind === FrameKind.response) request.resolve(frame.body);
      // Only the first few hundred bytes of a peer's words are read, cleaned and kept.
      else request.reject(new NetError('remote-error', `${link.key} could not answer: ${cleanPeerText(new TextDecoder().decode(frame.body.subarray(0, this.limits.peerTextMax * 4)), this.limits.peerTextMax)}`));
    }
  }

  private async answer(link: PeerLink, channel: Channel, frame: Frame): Promise<void> {
    const handler = this.requestHandlers.get(channel);
    let kind: FrameKind = FrameKind.response;
    let body: Uint8Array;
    if (!handler) { kind = FrameKind.errorResponse; body = new TextEncoder().encode(`No request handler on ${channel}.`); }
    else {
      try { body = await handler(link.key, frame.id, frame.body); }
      catch (error) { kind = FrameKind.errorResponse; body = new TextEncoder().encode(cleanPeerText(message(error), this.limits.peerTextMax)); }
    }
    try { await this.enqueue(link, channel, { kind, id: frame.id, body }); }
    catch { /* The asker retries under the same id if the answer is lost. */ }
  }

  // ---- sending ---------------------------------------------------------------------------------------------------

  private queue(link: PeerLink, channel: Channel): ChannelQueue {
    let queue = link.queues.get(channel);
    if (!queue) {
      queue = new ChannelQueue({
        capacity: this.limits.queueFrames[channel], maxWaiters: this.limits.queueWaiters, coalesce: channel === 'presence',
        onReady: () => this.kick(link), onFullChange: (full) => this.emit('queue', { peer: link.key, channel, full }),
      });
      link.queues.set(channel, queue);
    }
    return queue;
  }

  private enqueue(link: PeerLink, channel: Channel, frame: Frame, signal?: AbortSignal): Promise<SendOutcome> {
    const bytes = encodeFrame(frame, this.limits.frameCeiling[channel]);
    return this.queue(link, channel).enqueue(bytes, signal);
  }

  private sendable(peerId: string): PeerLink {
    if (!this.started) throw new NetError('stopped', 'The node is stopped.');
    const link = this.links.get(peerId);
    if (!link || (link.state === 'closed' && !link.wanted)) throw new NetError('not-connected', `No connection to ${peerId}.`);
    return link;
  }

  async send(peerId: string, channel: Channel, body: Uint8Array, options: { id?: string; signal?: AbortSignal } = {}): Promise<SendOutcome> {
    return this.enqueue(this.sendable(peerId), channel, { kind: FrameKind.message, id: options.id ?? '', body }, options.signal);
  }

  async request(peerId: string, channel: Channel, id: string, body: Uint8Array, options: { timeoutMs?: number; signal?: AbortSignal } = {}): Promise<Uint8Array> {
    if (channel === 'presence') throw new NetError('invalid-frame', 'Presence is latest-wins; a request there could be replaced before it is sent.');
    if (!id) throw new NetError('invalid-frame', 'A request needs the caller\'s own id.');
    const link = this.sendable(peerId);
    const key = this.pendingKey(peerId, channel, id);
    let entry = this.pending.get(key);
    const created = !entry;
    if (!entry) {
      const timeoutMs = options.timeoutMs ?? this.limits.requestTimeoutMs;
      const made = {} as PendingRequest;
      made.promise = new Promise<Uint8Array>((resolve, reject) => {
        made.resolve = (value) => { clearTimeout(made.timer); this.pending.delete(key); resolve(value); };
        made.reject = (error) => { clearTimeout(made.timer); this.pending.delete(key); reject(error); };
      });
      made.promise.catch(() => {});
      made.timer = setTimeout(() => made.reject(new NetError('deadline', `${peerId} did not answer request ${id} on ${channel} within ${timeoutMs} ms.`)), timeoutMs);
      this.pending.set(key, made);
      entry = made;
    }
    const current = entry;
    const onAbort = () => current.reject(new NetError('aborted', `Request ${id} was cancelled.`));
    options.signal?.addEventListener('abort', onAbort, { once: true });
    try {
      // A request sent again under the same id (after a reconnect, say) joins the one already waiting.
      await this.enqueue(link, channel, { kind: FrameKind.request, id, body }, options.signal);
    } catch (error) {
      options.signal?.removeEventListener('abort', onAbort);
      if (created) current.reject(error instanceof Error ? error : new Error(String(error)));
      throw error;
    }
    try { return await current.promise; }
    finally { options.signal?.removeEventListener('abort', onAbort); }
  }

  private pendingKey(peer: string, channel: Channel, id: string): string {
    return `${peer}\n${channel}\n${id}`;
  }

  private failQueues(link: PeerLink, error: Error): void {
    for (const queue of link.queues.values()) queue.failAll(error);
    this.wakeIdle(link);
  }

  /** Starts the two writers for a peer if they are not running: one for control and interactive work, one for bulk. */
  private kick(link: PeerLink): void {
    if (!link.pumping.priority) void this.pumpPriority(link);
    if (!link.pumping.bulk) void this.pumpBulk(link);
  }

  private nextFrom(link: PeerLink, channels: readonly Channel[], rotate: boolean): { channel: Channel; item: QueuedFrame } | undefined {
    for (let i = 0; i < channels.length; i++) {
      const channel = channels[rotate ? (link.turn + i) % channels.length : i]!;
      const item = link.queues.get(channel)?.shift();
      if (item) {
        if (rotate) link.turn = (link.turn + i + 1) % channels.length;
        return { channel, item };
      }
    }
    return undefined;
  }

  private hasPriorityWork(link: PeerLink): boolean {
    if (link.pumping.priority) return true;
    for (const channel of [...CONTROL_CHANNELS, ...INTERACTIVE_CHANNELS]) if ((link.queues.get(channel)?.length ?? 0) > 0) return true;
    return false;
  }

  private wakeIdle(link: PeerLink): void {
    const waiters = link.idleWaiters;
    link.idleWaiters = [];
    for (const wake of waiters) wake();
  }

  private async pumpPriority(link: PeerLink): Promise<void> {
    link.pumping.priority = true;
    try {
      for (;;) {
        const cl = this.readyConn(link);
        if (!cl) return; // resumed by kick() once a connection is ready
        const next = this.nextFrom(link, CONTROL_CHANNELS, false) ?? this.nextFrom(link, INTERACTIVE_CHANNELS, true);
        if (!next) return;
        await this.writeFrame(cl, next.channel, next.item, null);
      }
    } finally {
      link.pumping.priority = false;
      this.wakeIdle(link);
    }
  }

  private async pumpBulk(link: PeerLink): Promise<void> {
    link.pumping.bulk = true;
    try {
      for (;;) {
        const cl = this.readyConn(link);
        if (!cl) return;
        const next = this.nextFrom(link, BULK_CHANNELS, true);
        if (!next) return;
        await this.writeFrame(cl, next.channel, next.item, link);
      }
    } finally {
      link.pumping.bulk = false;
    }
  }

  /** Writes one frame. Bulk frames go in slices, and before each slice any control or interactive work goes first. */
  private async writeFrame(cl: ConnLink, channel: Channel, item: QueuedFrame, bulkOf: PeerLink | null): Promise<void> {
    try {
      const stream = await this.outStream(cl, channel);
      if (!bulkOf || !isBulk(channel)) {
        await this.writeAll(stream, item.bytes);
      } else {
        for (let offset = 0; offset < item.bytes.length; offset += this.limits.bulkSliceBytes) {
          while (this.hasPriorityWork(bulkOf) && this.readyConn(bulkOf)) await new Promise<void>((resolve) => bulkOf.idleWaiters.push(resolve));
          if (cl.conn.status !== 'open') throw new NetError('connection-lost', 'The connection closed during the frame.');
          await this.writeAll(stream, item.bytes.subarray(offset, offset + this.limits.bulkSliceBytes));
        }
      }
      item.resolve('sent');
    } catch (error) {
      cl.out.delete(channel);
      item.reject(new NetError('connection-lost', `The frame on ${channel} may not have arrived: ${message(error)}`, { cause: error }));
    }
  }

  // ---- handlers, slots, status -----------------------------------------------------------------------------------

  onMessage(channel: Channel, handler: MessageHandler): () => void {
    let set = this.messageHandlers.get(channel);
    if (!set) { set = new Set(); this.messageHandlers.set(channel, set); }
    set.add(handler);
    return () => { set.delete(handler); };
  }

  onRequest(channel: Channel, handler: RequestHandler): () => void {
    this.requestHandlers.set(channel, handler);
    return () => { if (this.requestHandlers.get(channel) === handler) this.requestHandlers.delete(channel); };
  }

  async acquireBulkTransfer(peerId: string, options: { signal?: AbortSignal } = {}): Promise<() => void> {
    if (!this.started) throw new NetError('stopped', 'The node is stopped.');
    const participant = this.participantOf(peerId);
    let slots = this.bulkSlots.get(participant);
    if (!slots) { slots = new Slots(this.limits.bulkTransfersPerParticipant, this.limits.queueWaiters); this.bulkSlots.set(participant, slots); }
    const owned = slots;
    const release = await owned.acquire(options.signal);
    return () => {
      release();
      if (owned.inUse === 0 && owned.waiting === 0 && this.bulkSlots.get(participant) === owned) this.bulkSlots.delete(participant);
    };
  }

  async exchangeWithRelay(relayPeerId: string, protocol: string, request: Uint8Array, options: { maxReplyBytes: number; timeoutMs: number; signal?: AbortSignal }): Promise<Uint8Array> {
    if (!this.started) throw new NetError('stopped', 'The node is stopped.');
    if (this.currentMode === 'off') throw new NetError('mode-off', 'The node is off: it contacts no relay until a mode names one.');
    const relay = this.relays.find((entry) => entry.peer === relayPeerId);
    if (!relay) throw new NetError('invalid-address', 'That peer is not a relay this node\'s mode names.');
    if (!/^\/[A-Za-z0-9._/-]{1,127}$/.test(protocol) || protocol.startsWith(PROTOCOL_PREFIX)) throw new NetError('invalid-frame', 'Not a relay protocol this call carries.');
    const { maxReplyBytes, timeoutMs } = options;
    if (request.byteLength > 64 * 1024 || !Number.isInteger(maxReplyBytes) || maxReplyBytes < 1 || maxReplyBytes > 64 * 1024 || !Number.isInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 60_000) {
      throw new NetError('invalid-frame', 'The exchange\'s bounds are out of range.');
    }
    // The protocol table lets this node open the protocol to a configured relay only while this call runs.
    this.exchanges.set(protocol, (this.exchanges.get(protocol) ?? 0) + 1);
    try { return await this.exchangeNow(relay, protocol, request, options); }
    finally {
      const left = (this.exchanges.get(protocol) ?? 1) - 1;
      if (left <= 0) this.exchanges.delete(protocol); else this.exchanges.set(protocol, left);
    }
  }

  private async exchangeNow(relay: RelayEntry, protocol: string, request: Uint8Array, options: { maxReplyBytes: number; timeoutMs: number; signal?: AbortSignal }): Promise<Uint8Array> {
    const { maxReplyBytes, timeoutMs } = options;
    const deadline = AbortSignal.timeout(timeoutMs);
    const signal = options.signal ? AbortSignal.any([options.signal, deadline]) : deadline;
    let stream: Stream;
    try { stream = await this.node.dialProtocol(relay.address, protocol, { signal }); }
    catch (error) { throw new NetError(deadline.aborted ? 'deadline' : signal.aborted ? 'aborted' : 'dial-failed', `Could not open ${protocol} to the relay: ${cleanPeerText(message(error), 400)}`, { cause: error }); }
    const onAbort = () => stream.abort(new Error('the exchange ran out of time'));
    signal.addEventListener('abort', onAbort, { once: true });
    // The deadline may have passed while the stream was being opened, before anyone listened for it.
    if (signal.aborted) onAbort();
    // Copied into one buffer of the most that may come back, so an answer cut into tiny pieces costs no more than its bytes.
    const out = new Uint8Array(maxReplyBytes);
    let size = 0;
    try {
      if (signal.aborted) throw new NetError(deadline.aborted ? 'deadline' : 'aborted', 'The exchange with the relay ran out of time while its stream was being opened.');
      stream.send(request);
      for await (const chunk of stream) {
        for (const part of chunk instanceof Uint8Array ? [chunk] : chunk) {
          if (size + part.byteLength > maxReplyBytes) throw new NetError('frame-too-large', `The relay's answer passed ${maxReplyBytes} bytes.`);
          out.set(part, size);
          size += part.byteLength;
        }
      }
    } catch (error) {
      stream.abort(error instanceof Error ? error : new Error(String(error)));
      if (error instanceof NetError) throw error;
      throw new NetError(deadline.aborted ? 'deadline' : signal.aborted ? 'aborted' : 'connection-lost', `The exchange with the relay ended early: ${cleanPeerText(message(error), 400)}`, { cause: error });
    } finally {
      signal.removeEventListener('abort', onAbort);
    }
    // Closing can wait on the relay too, so it has a deadline of its own (at most 2 s); past it the stream is reset.
    try { await stream.close({ signal: AbortSignal.timeout(Math.max(250, Math.min(2_000, timeoutMs))) }); }
    catch (error) { stream.abort(error instanceof Error ? error : new Error(String(error))); }
    return out.slice(0, size);
  }

  private status(link: PeerLink): PeerStatus {
    const queues = {} as PeerStatus['queues'];
    for (const channel of CHANNELS) {
      const queue = link.queues.get(channel);
      queues[channel] = { queued: queue?.length ?? 0, waiting: queue?.waiting ?? 0, capacity: this.limits.queueFrames[channel], full: queue?.full ?? false };
    }
    return {
      peer: link.key, state: link.state, reason: link.reason, route: routeOf(link.state), since: link.since, attempt: link.attempt, queues,
      connections: [...link.conns.values()].map((cl) => ({
        id: cl.conn.id, route: cl.relayed ? 'relay' : 'direct', remoteAddr: cl.conn.remoteAddr.toString(), direction: cl.conn.direction,
        encryption: cl.conn.encryption ?? null, multiplexer: cl.conn.multiplexer ?? null,
        limits: cl.conn.limits ? { ...(cl.conn.limits.bytes !== undefined ? { bytes: cl.conn.limits.bytes.toString() } : {}), ...(cl.conn.limits.seconds !== undefined ? { seconds: cl.conn.limits.seconds } : {}) } : null,
        ready: cl.ready, remoteHello: cl.remote,
      })),
    };
  }

  peer(peerId: string): PeerStatus | undefined {
    const link = this.links.get(peerId);
    return link ? this.status(link) : undefined;
  }

  peers(): PeerStatus[] {
    return [...this.links.values()].map((link) => this.status(link));
  }

  listenAddresses(): string[] {
    return this.started ? this.node.getMultiaddrs().map((address) => address.toString()) : [];
  }

  listenFailures(): ListenFailure[] {
    return this.currentMode === 'off' ? [] : this.failedListens.map((f) => ({ ...f }));
  }

  diagnostics(): NetDiagnostics {
    return {
      peerId: this.peerId, started: this.started, mode: this.currentMode, listenAddresses: this.listenAddresses(),
      dialAttempts: [...this.dialAttempts], identityMismatches: [...this.mismatches], refused: [...this.refused], rejectedFrames: [...this.rejectedFrames],
      relays: this.relays.map((relay) => ({ address: relay.address.toString(), peer: relay.peer, state: relay.state, attempt: relay.attempt, error: relay.error })),
      discovery: { enabled: this.nearby !== null, error: this.nearbyError, found: [...this.found.values()].filter((sighting) => sighting.at >= Date.now() - this.limits.sightingTtlMs).map((sighting) => ({ ...sighting, addresses: [...sighting.addresses] })) },
      lateResponses: this.lateResponses, readPauses: this.readPauses,
      strikes: [...this.strikes].map(([peer, record]) => ({ peer, count: record.times.filter((at) => Date.now() - at < STRIKE_WINDOW_MS).length, at: record.at, code: record.code, error: record.error })),
      guardTrips: { ...this.guardTrips }, circuitCleanupMisses: this.circuitCleanupMisses, listenFailures: this.listenFailures(),
      guard: {
        connections: this.registry.counters.connections, refusedConnections: this.registry.counters.refusedConnections,
        streams: { ...this.registry.counters.streams }, unguarded: this.registry.counters.unguarded, heldBytes: this.registry.nodeHeld(),
        largest: this.registry.largest(5).map((entry) => ({ peer: entry.peer ?? null, heldBytes: entry.held })),
        admitted: { ...this.admitted }, refused: { ...this.refusedStreams },
      },
      handshakes: { ...this.handshakes.pending, refused: this.handshakes.refused },
      sightingDialsRefused: this.sightingDialsRefused,
      peers: this.peers(),
    };
  }

  on<K extends keyof PeerNodeEvents>(event: K, listener: (detail: PeerNodeEvents[K]) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) { set = new Set(); this.listeners.set(event, set); }
    set.add(listener as (detail: never) => void);
    return () => { set.delete(listener as (detail: never) => void); };
  }

  private emit<K extends keyof PeerNodeEvents>(event: K, detail: PeerNodeEvents[K]): void {
    for (const listener of this.listeners.get(event) ?? []) {
      // A listener's mistake must not break the network layer's own bookkeeping.
      try { (listener as (detail: PeerNodeEvents[K]) => void)(detail); }
      catch { /* ignored */ }
    }
  }
}

/**
 * Makes and starts a peer node in `off` mode: nothing listens, nothing is discovered and nothing is dialled until the
 * caller chooses a mode. No DHT, no public bootstrap and no content routing are configured.
 */
export async function createPeerNode(options: PeerNodeOptions): Promise<PeerNode> {
  if (options.privateKey.type !== 'Ed25519') throw new NetError('invalid-address', 'The device key must be an Ed25519 key.');
  const made: { node?: Libp2pPeerNode } = {};
  const exchangeOpen = (protocol: string) => made.node?.hasExchange(protocol) ?? false;
  // The guard is made first, so the encrypter and the muxer libp2p is given are already the guarded ones; it reaches the
  // PeerNode once it is made. Its self-test refuses the node if it cannot attach to the installed yamux (fix pass 3, item 4).
  const registry = new GuardRegistry({
    classify: (protocol) => ruleFor(protocol, exchangeOpen)?.guard,
    onTrip: (trip, peer, why) => { made.node?.onGuardTrip(trip, peer, why); },
    onHandshakeEnd: (connection) => { made.node?.handshakes.release(connection); },
  });
  try { registry.selfTest(); }
  catch (error) {
    throw new NetError('guard-unavailable', `The stream guard cannot attach to the installed libp2p, so the node is not made: ${message(error)}`, { cause: error });
  }
  // The gate is needed before the node exists; it reaches the PeerNode once it is made, and refuses everything before.
  const gate = {
    denyDialMultiaddr: (address: Multiaddr) => made.node ? made.node.gate().denyDialMultiaddr(address) : true,
    denyInboundConnection: (connection: { remoteAddr: Multiaddr }) => made.node ? made.node.gate().denyInboundConnection(connection) : true,
    denyOutboundConnection: (peer: PeerId, connection: object) => made.node ? made.node.gate().denyOutboundConnection(peer, connection) : true,
    denyInboundEncryptedConnection: (peer: PeerId, connection: { remoteAddr: Multiaddr }) => made.node ? made.node.gate().denyInboundEncryptedConnection(peer, connection) : true,
    denyOutboundEncryptedConnection: (peer: PeerId, connection: { remoteAddr: Multiaddr }) => made.node ? made.node.gate().denyOutboundEncryptedConnection(peer, connection) : true,
  };
  const node = await createLibp2p<Services>({
    privateKey: options.privateKey,
    // Identify tells peers this; keep it to the protocol's own name, never the machine or the app's version.
    nodeInfo: { name: 'lattice-collab', version: '1', userAgent: 'lattice-collab/1' },
    addresses: { listen: [] },
    transports: [tcp(), webSockets(), circuitRelayTransport()],
    // Noise with the guard's framer on every transport, so a partial message costs its bytes, during the handshake too.
    connectionEncrypters: [registry.encrypter(noise())],
    // The window caps what a peer may send ahead of this side's reading; a paused reader then holds at most this much.
    // Streams per connection are what the design needs, not yamux's 1,000, and libp2p's own read buffer (used only
    // before a reader attaches) is one window. The guard bounds what libp2p itself can be made to hold and keeps each
    // connection's ledger (stream-guard.ts).
    streamMuxers: [registry.muxer({
      maxInboundStreams: MUX_MAX_STREAMS, maxOutboundStreams: MUX_MAX_STREAMS,
      streamOptions: { maxStreamWindowSize: STREAM_WINDOW_MAX_BYTES, maxReadBufferLength: READ_BUFFER_MAX_BYTES },
    })],
    connectionGater: gate,
    // Reconnecting is this layer's own (bounded, with states); libp2p's automatic reconnect is off. A new stream's
    // protocol must be agreed within NEGOTIATION_TIMEOUT_MS (libp2p's default is 10 s). An inbound connection must be
    // admitted within INBOUND_UPGRADE_TIMEOUT_MS (libp2p's is 10 s), and libp2p's own count of inbound upgrades is only
    // the outer bound behind the places this layer gives out per address (handshakes.ts).
    connectionManager: {
      dialTimeout: mergeLimits(options.limits).dialTimeoutMs, reconnectRetries: 0,
      inboundStreamProtocolNegotiationTimeout: NEGOTIATION_TIMEOUT_MS, outboundStreamProtocolNegotiationTimeout: NEGOTIATION_TIMEOUT_MS,
      inboundUpgradeTimeout: INBOUND_UPGRADE_TIMEOUT_MS, maxIncomingPendingConnections: LIBP2P_MAX_PENDING_INBOUND,
    },
    services: {
      latticeHooks: (components: HookComponents) => ({ components }),
      identify: identify(),
      ping: ping(),
      dcutr: dcutr(),
    },
    start: false,
  });
  const peerNode = new Libp2pPeerNode(node, options, registry);
  made.node = peerNode;
  await peerNode.start();
  return peerNode;
}
