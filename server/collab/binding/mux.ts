import type { DeviceId } from '../../../shared/collab/ids.js';
import type { SyncChannel } from '../../../shared/collab/sync.js';
import { DEFAULT_LIMITS, MAX_ID_BYTES, NetError, type PeerNode, type PeerNodeEvents, type PeerState } from '../net/index.js';
import { ExpiringMap, SlidingWindow } from '../session/rate.js';
import { TransportError, type SessionTransport } from '../session/transport.js';
import { FrameType, HEADER_BYTES, NO_PROJECT, decodeProjectFrame, encodeClose, encodeProjectFrame, encodeWhere } from './frames.js';

/**
 * One peer node, many shared projects (Shared projects package 2D). Package 2C's sessions each want a transport of their
 * own; package 2A gives the engine one node with one connection per peer. This multiplexer gives every project its own
 * `SessionTransport` over that node, with the project named in a fixed header in front of every frame (frames.ts), and
 * keeps the projects apart:
 *
 * - A peer speaks for a project only after that project let it in. The side that wants a project (a replica) sends
 *   `open` on the connection; the other side (the host) answers `opened` only if that project's own session admits the
 *   peer (2C's `admits`), and only then is the session told the peer connected. Either side may `close` one project
 *   without touching the others on the same connection, so a session that lets a peer go (a stranger past its deadline,
 *   a removed member) never cuts another project's traffic.
 * - A frame for a project this engine does not hold, or from a peer that project did not let in, never reaches a session:
 *   it is dropped and counted as a strike against the peer. Five strikes in ten minutes and the peer is disconnected and
 *   refused at the gate for a minute (the same bounds as 2C's host). Frames still in flight just after a project closed
 *   between the two are dropped without a strike, since a well-behaved peer sends those too.
 * - Presence is latest-wins per project: 2A keeps one presence frame per peer, so this keeps one per project and peer and
 *   sends them in turn, and one project's presence never replaces another's.
 * - The gate (`allow`, 2A's) admits a peer only while some attached project admits it; with no project attached it
 *   refuses everyone.
 *
 * Every map here is bounded: by the projects attached (at most the engine's open stores), by the connections 2A allows,
 * or by `recordsKept` with expiry for what is kept per peer id.
 */

export interface MuxProject {
  /** Whether this project lets `peer` open it now (a host: 2C's `admits`; a replica: its host only). */
  admits(peer: string): boolean;
  /** A host's projects are opened by the peer; a replica's only by this side, so an inbound open for one is refused. */
  acceptsOpen: boolean;
  /**
   * Whether `peer` is past the project's door (a host: 2C's door, `HostSession.passedDoor`). A peer that is open for the
   * project but not past its door (a device the project does not know, still to prove an invitation or present a member's
   * delegation) reaches the `control` channel alone, where the door is: nothing it sends on any other channel or lane
   * (events, presence, docs, blobs, tunnel, call) is delivered to a handler, every such frame is dropped and struck, and
   * nothing is sent to it there either. Left out: every open peer is past it (a replica's one peer, its host).
   */
  passed?(peer: string): boolean;
}

export interface MuxLimits {
  /** A connected peer that opens no project within this is disconnected. */
  openDeadlineMs: number;
  /** How long an open waits for its answer. */
  openTimeoutMs: number;
  strikesToBan: number;
  strikeWindowMs: number;
  banMs: number;
  /** How long frames for a project just closed between two peers are dropped without a strike. */
  lingerMs: number;
  /** Peers this keeps strikes, bans and lingering closes for; each expires anyway. */
  recordsKept: number;
}

export const MUX_LIMITS: MuxLimits = { openDeadlineMs: 10_000, openTimeoutMs: 10_000, strikesToBan: 5, strikeWindowMs: 10 * 60_000, banMs: 60_000, lingerMs: 30_000, recordsKept: 4096 };

/** The channels sessions use (2C's), each a 2A channel. */
export const MUX_CHANNELS: readonly SyncChannel[] = ['control', 'events', 'presence'];

/**
 * Package 4C: the `docs` channel, carried for each project exactly as the session channels are (the project header in
 * front, only for peers that project let in, a frame for a project not held or from a peer not admitted dropped and
 * struck), but not part of a session's transport: the documents service reaches it through `docsLane`.
 */
export type MuxChannel = SyncChannel | 'docs' | 'blobs' | 'tunnel' | 'call';
/** Package 4D: the `blobs` channel (2A's bulk channel) is carried the same way, for source proposals' content (`blobsLane`). */
/** Package 6B added `tunnel` the same way 4C added `docs`: offered terminals and previews reach it through `tunnelLane`. */
/** Package 6A: the `call` channel (call signalling, presence-like call state), carried exactly as `docs` is (`callLane`). */
const CARRIED: readonly MuxChannel[] = [...MUX_CHANNELS, 'docs', 'blobs', 'tunnel', 'call'];

/** The packages that share a project's `blobs` channel, each behind its own one-byte tag (see `blobsLane`). */
export type BlobsPart = 'source' | 'work' | 'hosting';
const BLOBS_PART_TAG: Record<BlobsPart, number> = { source: 1, work: 2, hosting: 3 };
type BlobsParts = Map<number, (peer: DeviceId, id: string, body: Uint8Array) => Uint8Array | Promise<Uint8Array>>;

/** One project's `docs` channel, for the documents service (package 4C), or its `call` channel (package 6A). Bounded like every other channel here. */
export interface DocsLane {
  readonly localPeer: DeviceId;
  /** The largest body one frame carries after the project header. */
  readonly maxBody: number;
  /** The peers this project is open with now. */
  peers(): DeviceId[];
  send(peer: DeviceId, body: Uint8Array): Promise<unknown>;
  request(peer: DeviceId, id: string, body: Uint8Array, timeoutMs: number): Promise<Uint8Array>;
  onMessage(handler: (peer: DeviceId, body: Uint8Array) => void): () => void;
  onRequest(handler: (peer: DeviceId, id: string, body: Uint8Array) => Uint8Array | Promise<Uint8Array>): () => void;
  /** Lets one peer go for this project (its session and its documents alike); other projects keep the connection. */
  disconnect(peer: DeviceId, reason: string): void;
  /** A strike against a peer that keeps sending what the documents service refuses (the multiplexer's own bounds apply). */
  strike(peer: DeviceId): void;
}

export interface MuxOptions {
  node: PeerNode;
  limits?: Partial<MuxLimits>;
  /** The frame ceilings the node was made with (2A's defaults unless narrowed), so an oversized frame is refused here. */
  frameCeiling?: Partial<Record<MuxChannel, number>>;
  now?: () => number;
  /** A project's peer connected or went, or its route changed: for the binding's events. Ids and route only. */
  onPeer?(projectId: string, peer: string, connected: boolean, route: 'direct' | 'relay' | null): void;
  /**
   * Before this side dials a peer for a project (second fix pass, item 1): the binding puts the node in a mode that can
   * dial, since a replica waiting between dials holds no listener. A throw fails the dial.
   */
  beforeDial?(projectId: string): Promise<void>;
  /** Once an open this side started has settled either way: the binding sees whether the project still needs the node. */
  afterDial?(projectId: string): void;
  /**
   * Package Z2: a peer the project admits says where it is reached now (`where` frames). The binding keeps a member's
   * addresses (host) or follows its host to them (replica). Never called for a peer the project does not admit.
   */
  onWhere?(projectId: string, peer: string, addrs: string[]): void;
  /** Package Z3: an invite code's proof from a peer (binding/invite-code.ts); the answer goes back as a `code` frame. */
  onCode?(peer: string, body: Uint8Array): Promise<Uint8Array>;
}

type MessageHandler = (peer: DeviceId, body: Uint8Array) => void;
type RequestHandler = (peer: DeviceId, id: string, body: Uint8Array) => Uint8Array | Promise<Uint8Array>;

interface Slot {
  projectId: string;
  hex: string;
  project: MuxProject;
  open: Set<string>;
  opening: Map<string, Promise<void>>;
  messages: Map<MuxChannel, Set<MessageHandler>>;
  requests: Map<MuxChannel, RequestHandler>;
  connects: Set<(peer: DeviceId) => void>;
  disconnects: Set<(peer: DeviceId, reason: string) => void>;
}

interface PresenceItem { frame: Uint8Array; settle(outcome: unknown): void; fail(error: Error): void }
interface PresenceLane { inflight: boolean; pending: Map<string, PresenceItem> }

const connectedState = (state: PeerState | undefined): boolean => state === 'connected-direct' || state === 'connected-relay';
const routeOfState = (state: PeerState | undefined): 'direct' | 'relay' | null => state === 'connected-direct' ? 'direct' : state === 'connected-relay' ? 'relay' : null;
const sleep = (ms: number) => new Promise<void>((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });

/** A transport failure in 2C's terms: 2A's code when it gave one. */
export function asTransportError(error: unknown): TransportError {
  if (error instanceof TransportError) return error;
  if (error instanceof NetError) return new TransportError(error.code, error.message);
  return new TransportError('transport-error', error instanceof Error ? error.message : String(error));
}

export class ProjectMux {
  readonly node: PeerNode;
  private readonly limits: MuxLimits;
  private readonly ceiling: Record<MuxChannel, number>;
  private readonly now: () => number;
  private readonly slots = new Map<string, Slot>();
  /** Each project slot's parts of the blobs channel (see `blobsLane`); gone with its slot. */
  private readonly blobParts = new WeakMap<Slot, BlobsParts>();
  private readonly strikes: ExpiringMap<SlidingWindow>;
  private readonly bans: ExpiringMap<true>;
  private readonly lingering: ExpiringMap<true>;
  /** Opens refused per peer and project id this strike window (third fix pass, item 2): each is charged once. */
  private readonly probed: ExpiringMap<true>;
  private readonly idle = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly presence = new Map<string, PresenceLane>();
  private readonly unsubscribe: Array<() => void> = [];
  private opens = 0;
  private closed = false;
  readonly counters = { strikes: 0, dropped: 0, bans: 0 };
  private readonly o: MuxOptions;

  constructor(o: MuxOptions) {
    this.o = o;
    this.node = o.node;
    this.limits = { ...MUX_LIMITS, ...o.limits };
    this.ceiling = { control: DEFAULT_LIMITS.frameCeiling.control, events: DEFAULT_LIMITS.frameCeiling.events, presence: DEFAULT_LIMITS.frameCeiling.presence, docs: DEFAULT_LIMITS.frameCeiling.docs, blobs: DEFAULT_LIMITS.frameCeiling.blobs, tunnel: DEFAULT_LIMITS.frameCeiling.tunnel, call: DEFAULT_LIMITS.frameCeiling.call, ...o.frameCeiling };
    this.now = o.now ?? Date.now;
    this.strikes = new ExpiringMap(this.limits.recordsKept);
    this.bans = new ExpiringMap(this.limits.recordsKept);
    this.lingering = new ExpiringMap(this.limits.recordsKept);
    this.probed = new ExpiringMap(this.limits.recordsKept);
    for (const channel of CARRIED) {
      this.unsubscribe.push(this.node.onMessage(channel, (peer, body) => this.onMessage(channel, peer, body)));
      this.unsubscribe.push(this.node.onRequest(channel, (peer, id, body) => this.onRequest(channel, peer, id, body)));
    }
    this.unsubscribe.push(this.node.on('state', (e) => this.onState(e)));
    this.unsubscribe.push(this.node.on('route', (e) => this.onRoute(e)));
  }

  // ---------------------------------------------------------------- the gate and the projects

  /** 2A's `allow`: a peer gets in only while some attached project admits it, and never while banned here. */
  allow(peer: string): boolean {
    if (this.closed || this.banned(peer)) return false;
    for (const slot of this.slots.values()) {
      try { if (slot.project.admits(peer)) return true; } catch { /* a project's fault refuses, never admits */ }
    }
    return false;
  }

  /** Gives a project its transport over the node. One transport per project id. */
  attach(projectId: string, project: MuxProject): SessionTransport {
    if (this.closed) throw new Error('the multiplexer is closed');
    if (this.slots.has(projectId)) throw new Error('that project already has a transport');
    const slot: Slot = {
      projectId, hex: projectId.slice(3), project, open: new Set(), opening: new Map(),
      messages: new Map(), requests: new Map(), connects: new Set(), disconnects: new Set(),
    };
    this.slots.set(projectId, slot);
    return this.transportFor(slot);
  }

  /** Takes a project off the node: every peer open for it is told it closed, and its handlers go. */
  detach(projectId: string, reason = 'left'): void {
    const slot = this.slots.get(projectId);
    if (!slot) return;
    this.slots.delete(projectId);
    for (const peer of [...slot.open]) {
      slot.open.delete(peer);
      this.linger(peer, projectId);
      const sent = this.node.send(peer, 'control', encodeClose(projectId, reason)).catch(() => undefined);
      this.fireDisconnect(slot, peer, reason);
      void this.dropIfUnused(peer, sent);
    }
  }

  /**
   * A project's `docs` channel (package 4C), over the same slot as its session's transport, so it opens and closes with it:
   * a peer is reachable on it only while the project is open with that peer, and a detach takes its handlers away. Null
   * when the project has no transport here.
   */
  docsLane(projectId: string): DocsLane | null {
    return this.lane(projectId, 'docs');
  }

  /**
   * A project's `blobs` channel, shared by two packages: source proposals' content (4D, part `source`) and artifact bytes
   * (3C, part `work`), and by hosting (7A, part `hosting`: the standby feed, a move's transfer, a recovery's notice). The
   * channel has one request handler per project, so each part gets a lane of its own inside it:
   * every body starts with the part's one-byte tag, and what arrives goes to that part's handlers only. Both ends run
   * this code, so the tag never leaves the multiplexer's callers; a request for a part nobody serves is answered empty.
   */
  blobsLane(projectId: string, part: BlobsPart): DocsLane | null {
    const lane = this.lane(projectId, 'blobs');
    const slot = this.slots.get(projectId);
    if (!lane || !slot) return null;
    const tag = BLOBS_PART_TAG[part];
    let parts = this.blobParts.get(slot);
    if (!parts) {
      const made: BlobsParts = new Map();
      this.blobParts.set(slot, (parts = made));
      lane.onRequest((peer, id, body) => made.get(body[0] ?? -1)?.(peer, id, body.subarray(1)) ?? new Uint8Array(0));
    }
    const serving = parts;
    const tagged = (body: Uint8Array) => { const out = new Uint8Array(body.length + 1); out[0] = tag; out.set(body, 1); return out; };
    return {
      ...lane,
      maxBody: lane.maxBody - 1,
      send: (peer, body) => lane.send(peer, tagged(body)),
      request: (peer, id, body, timeoutMs) => lane.request(peer, id, tagged(body), timeoutMs),
      onMessage: (handler) => lane.onMessage((peer, body) => { if (body[0] === tag) handler(peer, body.subarray(1)); }),
      onRequest: (handler) => {
        serving.set(tag, handler);
        return () => { if (serving.get(tag) === handler) serving.delete(tag); };
      },
    };
  }

  /**
   * A project's `tunnel` channel (package 6B: offered terminals' output and input, previews' HTTP and WebSocket bytes),
   * carried exactly as `docs` is. 2A serves it as bulk: only while no control or interactive frame waits for that peer, so
   * a flood of terminal output never holds up a message, a command or a stop.
   */
  tunnelLane(projectId: string): DocsLane | null {
    return this.lane(projectId, 'tunnel');
  }

  /** Package 6A: a project's `call` channel, the same shape and rules as `docsLane`. */
  callLane(projectId: string): DocsLane | null {
    return this.lane(projectId, 'call');
  }

  private lane(projectId: string, channel: 'docs' | 'blobs' | 'tunnel' | 'call'): DocsLane | null {
    const slot = this.slots.get(projectId);
    if (!slot) return null;
    const live = () => !this.closed && this.slots.get(projectId) === slot;
    return {
      localPeer: this.node.peerId,
      maxBody: this.maxBody(channel),
      // only peers past the project's door: a lane never sees a device still at it
      peers: () => (live() ? [...slot.open].filter((peer) => this.passed(slot, peer)) : []),
      send: (peer, body) => (live() ? this.send(slot, peer, channel, body) : Promise.reject(new TransportError('stopped'))),
      request: (peer, id, body, timeoutMs) => (live() ? this.request(slot, peer, channel, id, body, timeoutMs) : Promise.reject(new TransportError('stopped'))),
      onMessage: (handler) => {
        let set = slot.messages.get(channel);
        if (!set) slot.messages.set(channel, (set = new Set()));
        set.add(handler);
        return () => { set!.delete(handler); };
      },
      onRequest: (handler) => {
        slot.requests.set(channel, handler);
        return () => { if (slot.requests.get(channel) === handler) slot.requests.delete(channel); };
      },
      disconnect: (peer, reason) => { if (live()) this.disconnectLocal(slot, peer, reason); },
      strike: (peer) => { if (live()) this.strike(peer, `${channel}-refused`); },
    };
  }

  /**
   * Package 7A: a project's hosting lane, on 2A's bulk `blobs` channel over the same slot (so only peers the project let in,
   * and a detach takes its handler away). `connect` opens the project with a peer from this side, as a replica's dial does.
   */
  hostingLane(projectId: string): { localPeer: string; request(peer: string, id: string, body: Uint8Array, timeoutMs: number): Promise<Uint8Array>; onRequest(handler: (peer: string, id: string, body: Uint8Array) => Uint8Array | Promise<Uint8Array>): () => void; connect(peer: string, addrs: readonly string[]): Promise<void> } | null {
    const slot = this.slots.get(projectId);
    // its own part of the blobs channel, beside source proposals' and artifacts' (see `blobsLane`)
    const lane = this.blobsLane(projectId, 'hosting');
    if (!slot || !lane) return null;
    const live = () => !this.closed && this.slots.get(projectId) === slot;
    return {
      localPeer: this.node.peerId,
      request: (peer, id, body, timeoutMs) => lane.request(peer as DeviceId, id, body, timeoutMs),
      onRequest: (handler) => lane.onRequest((peer, id, body) => handler(peer, id, body)),
      connect: (peer, addrs) => (live() ? this.connect(slot, peer, addrs) : Promise.reject(new TransportError('stopped'))),
    };
  }

  /** The peers open for a project, with how each is reached. */
  peersOf(projectId: string): Array<{ peer: string; route: 'direct' | 'relay' | null }> {
    const slot = this.slots.get(projectId);
    // a device still at the project's door is not one of its peers (it reaches nothing but the door)
    return slot ? [...slot.open].filter((peer) => this.passed(slot, peer)).map((peer) => ({ peer, route: routeOfState(this.node.peer(peer)?.state) })) : [];
  }

  /** The devices open for a project that are still at its door (MuxProject.passed), for tests and the diagnostic. */
  atDoor(projectId: string): string[] {
    const slot = this.slots.get(projectId);
    return slot ? [...slot.open].filter((peer) => !this.passed(slot, peer)) : [];
  }

  /** Whether a project has a peer open, or an open this side started still in progress (a replica dialling its host). */
  busy(projectId: string): boolean {
    const slot = this.slots.get(projectId);
    return !!slot && (slot.open.size > 0 || slot.opening.size > 0);
  }

  /** How many projects each peer is open for, for the diagnostic. */
  projectsOf(peer: string): number {
    let n = 0;
    for (const slot of this.slots.values()) if (slot.open.has(peer)) n++;
    return n;
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const u of this.unsubscribe.splice(0)) u();
    for (const t of this.idle.values()) clearTimeout(t);
    this.idle.clear();
    for (const peer of [...this.presence.keys()]) this.failPresence(peer, new TransportError('stopped'));
    this.slots.clear();
  }

  // ---------------------------------------------------------------- per-project transport

  private transportFor(slot: Slot): SessionTransport {
    return {
      // a node's peer id is its device key's and never changes
      localPeer: this.node.peerId,
      connect: (peer, addresses) => this.connect(slot, peer, addresses),
      disconnect: (peer) => this.disconnectLocal(slot, peer, 'closed'),
      send: (peer, channel, body) => this.send(slot, peer, channel, body),
      request: (peer, channel, id, body, options) => this.request(slot, peer, channel, id, body, options.timeoutMs),
      onMessage: (channel, handler) => {
        let set = slot.messages.get(channel);
        if (!set) slot.messages.set(channel, (set = new Set()));
        set.add(handler);
        return () => { set!.delete(handler); };
      },
      onRequest: (channel, handler) => {
        slot.requests.set(channel, handler);
        return () => { if (slot.requests.get(channel) === handler) slot.requests.delete(channel); };
      },
      onConnect: (handler) => { slot.connects.add(handler); return () => { slot.connects.delete(handler); }; },
      onDisconnect: (handler) => { slot.disconnects.add(handler); return () => { slot.disconnects.delete(handler); }; },
    };
  }

  private connect(slot: Slot, peer: string, addresses: readonly string[]): Promise<void> {
    if (slot.open.has(peer)) return Promise.resolve();
    let pending = slot.opening.get(peer);
    if (!pending) {
      pending = this.openOutbound(slot, peer, addresses).finally(() => {
        slot.opening.delete(peer);
        try { this.o.afterDial?.(slot.projectId); } catch { /* the binding's own */ }
      });
      slot.opening.set(peer, pending);
    }
    return pending;
  }

  /** Dials the peer if no connection is up (2A checks the identity that answers), then asks it to open this project. */
  private async openOutbound(slot: Slot, peer: string, addresses: readonly string[]): Promise<void> {
    if (this.closed || this.slots.get(slot.projectId) !== slot) throw new TransportError('stopped');
    if (this.banned(peer)) throw new TransportError('denied', 'This peer is refused here for a while.');
    if (!connectedState(this.node.peer(peer)?.state)) {
      // the open is already recorded as in progress (busy), so the mode the binding sets now holds through the dial
      try { await this.o.beforeDial?.(slot.projectId); } catch (error) { throw asTransportError(error); }
      if (this.closed || this.slots.get(slot.projectId) !== slot) throw new TransportError('stopped');
      try { await this.node.connect(peer, [...addresses]); } catch (error) { throw asTransportError(error); }
    }
    let reply: Uint8Array;
    try {
      reply = await this.node.request(peer, 'control', `open.${slot.hex}.${++this.opens}`, encodeProjectFrame(FrameType.open, slot.projectId), { timeoutMs: this.limits.openTimeoutMs });
    } catch (error) { throw asTransportError(error); }
    const f = decodeProjectFrame(reply);
    if (!f.ok || f.projectId !== slot.projectId) throw new TransportError('invalid-frame', 'The peer answered the open with something else.');
    if (f.type === FrameType.close) throw new TransportError(f.reason === 'denied' ? 'denied' : f.reason, 'The peer did not open the project for this device.');
    if (f.type !== FrameType.opened) throw new TransportError('invalid-frame', 'The peer answered the open with something else.');
    if (this.closed || this.slots.get(slot.projectId) !== slot) throw new TransportError('stopped');
    slot.open.add(peer);
    this.clearIdle(peer);
    this.fireConnect(slot, peer);
  }

  /** This side lets a peer go for one project: the peer is told, and the connection closes once no project uses it. */
  private disconnectLocal(slot: Slot, peer: string, reason: string): void {
    if (!slot.open.delete(peer)) return;
    this.linger(peer, slot.projectId);
    const sent = this.node.send(peer, 'control', encodeClose(slot.projectId, reason)).catch(() => undefined);
    // told after the caller's own clean-up, as a transport that saw the connection go would
    queueMicrotask(() => this.fireDisconnect(slot, peer, 'requested'));
    void this.dropIfUnused(peer, sent);
  }

  private async dropIfUnused(peer: string, sent: Promise<unknown>): Promise<void> {
    await Promise.race([sent, sleep(2_000)]);
    if (!this.closed && !this.inUse(peer)) await this.node.disconnect(peer).catch(() => undefined);
  }

  private maxBody(channel: MuxChannel): number {
    return this.ceiling[channel] - HEADER_BYTES - 2 - MAX_ID_BYTES;
  }

  private send(slot: Slot, peer: string, channel: MuxChannel, body: Uint8Array): Promise<unknown> {
    if (!slot.open.has(peer)) return Promise.reject(new TransportError('not-connected', 'The project is not open with that peer.'));
    if (channel !== 'control' && !this.passed(slot, peer)) return Promise.reject(new TransportError('not-connected', 'That peer has not passed the project\'s door.'));
    if (body.byteLength > this.maxBody(channel)) return Promise.reject(new TransportError('frame-too-large', `The message is larger than the ${channel} channel carries.`));
    const frame = encodeProjectFrame(FrameType.data, slot.projectId, body);
    if (channel === 'presence') return this.sendPresence(peer, slot.projectId, frame);
    return this.node.send(peer, channel, frame).catch((error: unknown) => { throw asTransportError(error); });
  }

  private async request(slot: Slot, peer: string, channel: MuxChannel, id: string, body: Uint8Array, timeoutMs: number): Promise<Uint8Array> {
    if (!slot.open.has(peer)) throw new TransportError('not-connected', 'The project is not open with that peer.');
    if (channel !== 'control' && !this.passed(slot, peer)) throw new TransportError('not-connected', 'That peer has not passed the project\'s door.');
    if (!id || id.length > 200) throw new TransportError('invalid-frame', 'A request id is 1 to 200 characters.');
    if (body.byteLength > this.maxBody(channel)) throw new TransportError('frame-too-large', `The request is larger than the ${channel} channel carries.`);
    let reply: Uint8Array;
    // the project's id in front of the caller's keeps two projects' requests apart in 2A's table of waiting requests
    try { reply = await this.node.request(peer, channel, `${slot.hex}.${id}`, encodeProjectFrame(FrameType.data, slot.projectId, body), { timeoutMs }); }
    catch (error) { throw asTransportError(error); }
    const f = decodeProjectFrame(reply);
    if (!f.ok || f.projectId !== slot.projectId) throw new TransportError('invalid-frame', 'The answer is for another project.');
    if (f.type === FrameType.close) {
      if (slot.open.delete(peer)) { this.linger(peer, slot.projectId); this.fireDisconnect(slot, peer, f.reason); }
      throw new TransportError('peer-closed', 'The peer closed the project for this device.');
    }
    if (f.type !== FrameType.data) throw new TransportError('invalid-frame', 'The answer is not data.');
    return f.body.slice();
  }

  // ---------------------------------------------------------------- inbound

  private onMessage(channel: MuxChannel, peer: string, body: Uint8Array): void {
    const f = decodeProjectFrame(body);
    if (!f.ok) { this.strike(peer, 'malformed'); return; }
    const slot = this.slots.get(f.projectId);
    if (f.type === FrameType.close) {
      if (slot && slot.open.delete(peer)) { this.linger(peer, slot.projectId); this.fireDisconnect(slot, peer, f.reason); void this.dropIfUnused(peer, Promise.resolve()); }
      return;
    }
    if (f.type !== FrameType.data) { this.strike(peer, 'unexpected'); return; }
    if (!slot || !slot.open.has(peer)) { this.refuseFrame(peer, f.projectId); return; }
    // a peer still at the project's door reaches the door (control) and nothing else
    if (channel !== 'control' && !this.passed(slot, peer)) { this.counters.dropped++; this.strike(peer, 'before-door'); return; }
    const copy = f.body.slice();
    for (const handler of [...(slot.messages.get(channel) ?? [])]) {
      try { handler(peer, copy); } catch { /* a session's own fault; the session notes it */ }
    }
  }

  private async onRequest(channel: MuxChannel, peer: string, id: string, body: Uint8Array): Promise<Uint8Array> {
    const f = decodeProjectFrame(body);
    if (!f.ok) { this.strike(peer, 'malformed'); throw new Error('The request is not in the expected form.'); }
    if (f.type === FrameType.open) {
      if (channel !== 'control') { this.strike(peer, 'unexpected'); throw new Error('An open goes on the control channel.'); }
      return this.onOpen(peer, f.projectId);
    }
    if (f.type === FrameType.where) {
      if (channel !== 'control') { this.strike(peer, 'unexpected'); throw new Error('A where goes on the control channel.'); }
      return this.onWhere(peer, f.projectId, f.addrs);
    }
    if (f.type === FrameType.code) {
      if (channel !== 'control' || !this.o.onCode || this.banned(peer)) { this.strike(peer, 'unexpected'); throw new Error('Not taken here.'); }
      return encodeProjectFrame(FrameType.code, NO_PROJECT, await this.o.onCode(peer, f.body.slice()));
    }
    if (f.type !== FrameType.data) { this.strike(peer, 'unexpected'); throw new Error('The request is not data.'); }
    const slot = this.slots.get(f.projectId);
    if (!slot || !slot.open.has(peer)) {
      this.refuseFrame(peer, f.projectId);
      // one answer whether this engine holds the project or not (third fix pass, item 2): a peer the project did not let
      // in learns nothing about which projects are here
      return encodeClose(f.projectId, 'not-held');
    }
    // a peer still at the door: the same answer as a project not held, and a strike; no handler hears of it
    if (channel !== 'control' && !this.passed(slot, peer)) { this.counters.dropped++; this.strike(peer, 'before-door'); return encodeClose(f.projectId, 'not-held'); }
    const handler = slot.requests.get(channel);
    if (!handler) return encodeClose(f.projectId, 'no-handler');
    const reply = await handler(peer, id, f.body.slice());
    return encodeProjectFrame(FrameType.data, f.projectId, reply);
  }

  /**
   * A peer asks to speak for a project: only a project that takes opens and admits this peer says yes. Every other open
   * gets the same answer by the same path (third fix pass, item 2), whether the project is not held here, held as a
   * replica (which takes no opens) or hosted and not admitting this peer: `not-held`, so a peer learns nothing about which
   * projects this engine holds, and probing costs it a strike (`refuseOpen`). Only a peer some project admitted got past
   * the gate to ask at all.
   */
  private async onOpen(peer: string, projectId: string): Promise<Uint8Array> {
    const slot = this.slots.get(projectId);
    let admitted = false;
    try { admitted = !!slot && slot.project.acceptsOpen && !this.banned(peer) && slot.project.admits(peer); } catch { admitted = false; }
    if (!slot || !admitted) return this.refuseOpen(peer, projectId);
    // the open may overtake 2A's own bookkeeping of the new connection; the session hears of the peer once it is up
    await this.whenConnected(peer, this.limits.openTimeoutMs);
    if (this.slots.get(projectId) !== slot) return encodeClose(projectId, 'not-held');
    if (slot.open.has(peer)) { slot.open.delete(peer); this.fireDisconnect(slot, peer, 'reopened'); }
    slot.open.add(peer);
    this.clearIdle(peer);
    this.fireConnect(slot, peer);
    // the session may have let the peer go at once (banned, no slot free): then the open is refused
    return slot.open.has(peer) ? encodeProjectFrame(FrameType.opened, projectId) : encodeClose(projectId, 'not-held');
  }

  /**
   * Package Z2: a peer says where it is reached now. Heard only from a peer the project admits (a host: its members'
   * devices; a replica: its host), by the same refusal as an open otherwise, so a stranger learns nothing and is struck.
   */
  private onWhere(peer: string, projectId: string, addrs: string[]): Uint8Array {
    const slot = this.slots.get(projectId);
    let admitted = false;
    try { admitted = !!slot && !this.banned(peer) && slot.project.admits(peer); } catch { admitted = false; }
    if (!slot || !admitted) return this.refuseOpen(peer, projectId);
    try { this.o.onWhere?.(projectId, peer, addrs); } catch { /* the binding's own */ }
    return encodeProjectFrame(FrameType.opened, projectId);
  }

  /** Package Z3: an invite code's proof to a peer this node just reached by `probe`; the peer's answer, or null. */
  async requestCode(peer: string, body: Uint8Array, timeoutMs: number): Promise<Uint8Array | null> {
    if (this.closed) return null;
    try {
      const reply = await this.node.request(peer, 'control', `code.${++this.opens}`, encodeProjectFrame(FrameType.code, NO_PROJECT, body), { timeoutMs });
      const f = decodeProjectFrame(reply);
      return f.ok && f.type === FrameType.code ? f.body.slice() : null;
    } catch {
      return null;
    }
  }

  /**
   * Package Z2: tells a peer where this device is reached now. When the peer is not connected and `dial` names where it
   * was last reached, it is dialled first (2A checks the identity that answers). True when the peer took it.
   */
  async tellWhere(projectId: string, peer: string, addrs: readonly string[], dial: readonly string[] = []): Promise<boolean> {
    const slot = this.slots.get(projectId);
    if (!slot || this.closed || this.banned(peer)) return false;
    try {
      if (!connectedState(this.node.peer(peer)?.state)) {
        if (!dial.length) return false;
        await this.node.connect(peer, [...dial]);
      }
      const reply = await this.node.request(peer, 'control', `where.${slot.hex}.${++this.opens}`, encodeWhere(projectId, addrs), { timeoutMs: this.limits.openTimeoutMs });
      const f = decodeProjectFrame(reply);
      return f.ok && f.type === FrameType.opened && f.projectId === projectId;
    } catch {
      return false;
    }
  }

  /**
   * An open this side will not answer `opened` (third fix pass, item 2): always `not-held`, and a strike the first time in
   * a strike window that this peer asks for this project id. Probing many ids reaches the ban quickly; a member of a
   * project this engine left or closed, asking again on its own backoff for that one id, is charged once per window and
   * never banned for it (which would cut every other project it shares with this engine). A project just closed between
   * the two is not charged at all, as with frames.
   */
  private refuseOpen(peer: string, projectId: string): Uint8Array {
    const now = this.now(), key = `${peer}|${projectId}`;
    if (!this.lingering.get(key, now) && !this.probed.get(key, now)) {
      this.probed.set(key, true, now + this.limits.strikeWindowMs);
      this.strike(peer, 'probe');
    }
    return encodeClose(projectId, 'not-held');
  }

  /** Whether a peer open for a project is past its door (see MuxProject.passed); a project's fault refuses. */
  private passed(slot: Slot, peer: string): boolean {
    if (!slot.project.passed) return true;
    try { return slot.project.passed(peer) === true; } catch { return false; }
  }

  private refuseFrame(peer: string, projectId: string): void {
    this.counters.dropped++;
    if (!this.lingering.get(`${peer}|${projectId}`, this.now())) this.strike(peer, 'not-admitted');
  }

  private whenConnected(peer: string, ms: number): Promise<void> {
    if (connectedState(this.node.peer(peer)?.state)) return Promise.resolve();
    return new Promise<void>((resolve, reject) => {
      const off = this.node.on('state', (e) => { if (e.peer === peer && connectedState(e.state)) { done(); resolve(); } });
      const timer = setTimeout(() => { done(); reject(new Error('The connection did not come up.')); }, ms);
      const done = () => { off(); clearTimeout(timer); };
    });
  }

  private onState(e: PeerNodeEvents['state']): void {
    if (connectedState(e.state)) {
      if (!this.inUse(e.peer)) this.armIdle(e.peer);
      return;
    }
    if (e.state === 'connecting') return;
    // 2A closed the peer for breaking the protocol's limits again and again (`misbehaving`, terminal): it is gone, not to
    // be dialled again at once; refused here for a while, so a replica's next dial waits out its own growing backoff
    if (e.reason === 'misbehaving' && !this.banned(e.peer)) { this.bans.set(e.peer, true, this.now() + this.limits.banMs); this.counters.bans++; }
    for (const slot of this.slots.values()) {
      if (slot.open.delete(e.peer)) this.fireDisconnect(slot, e.peer, e.reason);
    }
    this.failPresence(e.peer, new TransportError('connection-lost'));
    this.clearIdle(e.peer);
  }

  private onRoute(e: PeerNodeEvents['route']): void {
    if (e.to === 'none') return;
    for (const slot of this.slots.values()) if (slot.open.has(e.peer)) this.o.onPeer?.(slot.projectId, e.peer, true, e.to);
  }

  // ---------------------------------------------------------------- helpers

  private fireConnect(slot: Slot, peer: string): void {
    for (const h of [...slot.connects]) { try { h(peer); } catch { /* the session's own */ } }
    try { this.o.onPeer?.(slot.projectId, peer, true, routeOfState(this.node.peer(peer)?.state)); } catch { /* the listener's own */ }
  }

  private fireDisconnect(slot: Slot, peer: string, reason: string): void {
    for (const h of [...slot.disconnects]) { try { h(peer, reason); } catch { /* the session's own */ } }
    try { this.o.onPeer?.(slot.projectId, peer, false, null); } catch { /* the listener's own */ }
  }

  private inUse(peer: string): boolean {
    for (const slot of this.slots.values()) if (slot.open.has(peer) || slot.opening.has(peer)) return true;
    return false;
  }

  private armIdle(peer: string): void {
    if (this.idle.has(peer) || this.closed) return;
    const t = setTimeout(() => {
      this.idle.delete(peer);
      if (!this.closed && !this.inUse(peer)) void this.node.disconnect(peer).catch(() => undefined);
    }, this.limits.openDeadlineMs);
    t.unref?.();
    this.idle.set(peer, t);
  }

  private clearIdle(peer: string): void {
    const t = this.idle.get(peer);
    if (t) { clearTimeout(t); this.idle.delete(peer); }
  }

  private linger(peer: string, projectId: string): void {
    this.lingering.set(`${peer}|${projectId}`, true, this.now() + this.limits.lingerMs);
  }

  banned(peer: string): boolean {
    return !!this.bans.get(peer, this.now());
  }

  private strike(peer: string, _why: string): void {
    const now = this.now();
    this.counters.strikes++;
    let window = this.strikes.get(peer, now);
    if (!window) window = new SlidingWindow(Math.max(0, this.limits.strikesToBan - 1), this.limits.strikeWindowMs);
    this.strikes.set(peer, window, now + this.limits.strikeWindowMs);
    if (window.take(now).ok) return;
    if (this.banned(peer)) return;
    this.bans.set(peer, true, now + this.limits.banMs);
    this.counters.bans++;
    for (const slot of this.slots.values()) if (slot.open.delete(peer)) this.fireDisconnect(slot, peer, 'banned');
    this.failPresence(peer, new TransportError('denied'));
    void this.node.disconnect(peer).catch(() => undefined);
  }

  /** One presence frame per project and peer, sent in turn, so 2A's single presence slot never drops another project's. */
  private sendPresence(peer: string, projectId: string, frame: Uint8Array): Promise<unknown> {
    let lane = this.presence.get(peer);
    if (!lane) { lane = { inflight: false, pending: new Map() }; this.presence.set(peer, lane); }
    const prior = lane.pending.get(projectId);
    if (prior) { lane.pending.delete(projectId); prior.settle('superseded'); }
    const owned = lane;
    return new Promise((settle, fail) => {
      owned.pending.set(projectId, { frame, settle, fail });
      this.pumpPresence(peer, owned);
    });
  }

  private pumpPresence(peer: string, lane: PresenceLane): void {
    if (lane.inflight) return;
    const next = lane.pending.entries().next();
    if (next.done) { if (this.presence.get(peer) === lane) this.presence.delete(peer); return; }
    const [projectId, item] = next.value;
    lane.pending.delete(projectId);
    lane.inflight = true;
    this.node.send(peer, 'presence', item.frame).then(
      (outcome) => item.settle(outcome),
      (error: unknown) => item.fail(asTransportError(error)),
    ).finally(() => { lane.inflight = false; this.pumpPresence(peer, lane); });
  }

  private failPresence(peer: string, error: Error): void {
    const lane = this.presence.get(peer);
    if (!lane) return;
    this.presence.delete(peer);
    for (const item of lane.pending.values()) item.fail(error);
    lane.pending.clear();
  }
}
