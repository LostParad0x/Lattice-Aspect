import { yamux } from '@libp2p/yamux';
import {
  CARRIER_MESSAGE_MAX_BYTES, CONNECTION_BUDGET_BYTES, CONNECTION_COST_BYTES, LIBP2P_BUFFERED_MAX_CHUNKS, MUX_CONTROL_RATE, MUX_OPEN_RATE, MUX_PING_RATE, NODE_BUDGET_BYTES,
  OUTBOUND_QUEUE_MAX_BYTES, OUTBOUND_QUEUE_MAX_PIECES, PIECE_COST_BYTES, PRE_NEGOTIATION_MAX_BYTES, PRE_NEGOTIATION_MAX_CHUNKS, SMALL_PROTOCOL_MAX_BYTES,
  SMALL_PROTOCOL_MAX_CHUNKS, STREAM_COST_BYTES, STREAM_WINDOW_MAX_BYTES, type Rate,
} from './constants.js';
import type { GuardClass } from './protocols.js';

/**
 * Bounds on what a peer can make libp2p itself hold, below this layer's own readers, and one ledger of everything a
 * connection holds (Shared projects package 2A; second fix pass and third fix pass, 2026-11-22). Every byte here comes
 * from another person's computer.
 *
 * Each review found memory held somewhere the previous pass had not looked, so this module does two things:
 *
 * 1. Bounds each path it knows, at the cheapest point:
 *    - the encrypted transport: a partial Noise message waits in one buffer (NoiseFramer), so a stranger trickling a
 *      handshake a byte at a time costs its bytes, not about 217 bytes of objects per byte (measured before this pass);
 *    - the muxer: yamux's decoder is only ever handed whole frames, a data frame larger than any window ends the
 *      connection at its header, and the frames a peer can make this node answer or work on (pings, stream opens,
 *      window updates) are rate limited (MuxFramer);
 *    - each stream: what may arrive before its protocol is agreed, and per protocol class afterwards (guardStream);
 *    - outbound: what is queued for a peer that is not taking it (the encrypted stream's, the transport's and the
 *      socket's buffers), in bytes and in pieces. yamux answers every ping and libp2p sets no write-buffer limit, so a
 *      peer that stopped reading and kept pinging made this node hold 118.8 MB after 500,000 pings (measured).
 * 2. Adds up, per connection, everything that connection makes this node hold (ConnectionLedger: inbound not yet
 *    handled, outbound not yet taken, every stream's libp2p buffers whatever its protocol, and an estimate of each
 *    stream's bookkeeping) and ends the connection past CONNECTION_BUDGET_BYTES; across every connection and every
 *    handshake not yet admitted, the node is held under NODE_BUDGET_BYTES by ending the largest connection.
 *
 * The guard fails closed. It reaches into yamux's muxer and stream objects (`onData`, `onRemoteStream`, `createStream`,
 * `send`, `streams`, `protocol`) and the transports' `onData`; if a later version renames them, the connection is
 * refused, and `selfTest` (run when the node is made) refuses the node. Every stream libp2p hands this node is checked
 * against the guard's record by the protocol middleware (peer-node.ts) and by the ledger, so a library change that
 * stopped routing streams through the guard ends those connections instead of running them unguarded.
 */

export type GuardTrip =
  | 'mux-frame-too-large' | 'before-negotiation' | 'libp2p-buffered' | 'small-protocol'
  | 'control-rate' | 'outbound-overflow' | 'connection-budget' | 'node-budget' | 'carrier-message' | 'unlisted-protocol' | 'unguarded';

export const GUARD_TRIPS: readonly GuardTrip[] = ['mux-frame-too-large', 'before-negotiation', 'libp2p-buffered', 'small-protocol', 'control-rate', 'outbound-overflow', 'connection-budget', 'node-budget', 'carrier-message', 'unlisted-protocol', 'unguarded'];

type Chunk = Uint8Array | Iterable<Uint8Array> & { byteLength: number };
interface PieceList { byteLength?: number; bufs?: unknown[] }

interface GuardableStream {
  protocol?: string;
  direction?: string;
  readStatus?: string;
  readBufferLength?: number;
  writeBufferLength?: number;
  readBuffer?: PieceList;
  writeBuffer?: PieceList;
  onData(data: Chunk): void;
  abort(error: Error): void;
  listenerCount?(type: string): number;
}

interface WriteSide { writeBufferLength?: number; writeBuffer?: PieceList; stream?: unknown; socket?: { writableLength?: number } }

interface GuardableMuxer {
  onData(data: Chunk): void;
  onRemoteStream(stream: GuardableStream): void;
  createStream(options?: unknown): Promise<GuardableStream>;
  send(data: unknown): boolean;
  abort(error: Error): void;
  streams: GuardableStream[];
  maConn: WriteSide & { abort(error: Error): void; addEventListener(type: string, listener: () => void, options?: object): void };
}

interface RawConnection { onData(data: Chunk): void; stream?: unknown; abort(error: Error): void; addEventListener(type: string, listener: () => void, options?: object): void }

export interface GuardOptions {
  /** How a protocol's streams are bounded (protocols.ts); undefined for a protocol this node does not speak. */
  classify(protocol: string): GuardClass | undefined;
  /** A stream or connection the guard ended, with the remote peer when the connection is past its handshake. */
  onTrip(trip: GuardTrip, peer: string | undefined, why: string): void;
  /** An inbound handshake ended either way: its place among the pending handshakes is free again. */
  onHandshakeEnd(connection: object): void;
}

export class GuardError extends Error {
  readonly trip: GuardTrip;
  constructor(trip: GuardTrip, message: string) {
    super(message);
    this.name = 'GuardError';
    this.trip = trip;
  }
}

/** The installed libp2p no longer has what the guard attaches to: the node or the connection is refused. */
export class GuardUnavailableError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'GuardUnavailableError';
  }
}

/** The bytes as one array of their own: a view onto a larger buffer would keep all of it alive while it waits. */
export function compactCopy(data: Chunk): Uint8Array {
  if (data instanceof Uint8Array) return new Uint8Array(data);
  const out = new Uint8Array(data.byteLength);
  let at = 0;
  for (const part of data) { out.set(part, at); at += part.byteLength; }
  return out;
}

const piecesOf = (list: PieceList | undefined): number => Array.isArray(list?.bufs) ? list.bufs.length : 0;

/** A token bucket. `take` refuses once the burst is spent faster than it refills. */
export class TokenBucket {
  private tokens: number;
  private last: number;
  private readonly rate: Rate;
  private readonly now: () => number;

  constructor(rate: Rate, now: () => number = Date.now) {
    this.rate = rate;
    this.tokens = rate.burst;
    this.now = now;
    this.last = now();
  }

  take(count = 1): boolean {
    const at = this.now();
    this.tokens = Math.min(this.rate.burst, this.tokens + ((at - this.last) / 1000) * this.rate.perSecond);
    this.last = at;
    if (this.tokens < count) return false;
    this.tokens -= count;
    return true;
  }
}

/**
 * One growing buffer for bytes that wait for the rest of their unit (a yamux frame, a Noise message). It is at most a
 * fixed slack larger than what it holds, shrinks once under a quarter full and is released when empty, so what it costs
 * follows its bytes however finely they arrive.
 */
class Stash {
  buf = new Uint8Array(0);
  len = 0;

  push(part: Uint8Array): void {
    const needed = this.len + part.length;
    if (needed > this.buf.length) {
      const grown = new Uint8Array(Math.max(needed, 4096, Math.min(this.buf.length * 2, needed + 256 * 1024)));
      grown.set(this.buf.subarray(0, this.len));
      this.buf = grown;
    }
    this.buf.set(part, this.len);
    this.len = needed;
  }

  /** Takes the first `count` bytes out as a copy. */
  take(count: number): Uint8Array {
    const out = this.buf.slice(0, count);
    this.buf.copyWithin(0, count, this.len);
    this.len -= count;
    if (this.len === 0 && this.buf.length > 64 * 1024) this.buf = new Uint8Array(0);
    else if (this.buf.length > 256 * 1024 && this.len * 4 < this.buf.length) {
      const smaller = new Uint8Array(Math.max(this.len * 2, 4096));
      smaller.set(this.buf.subarray(0, this.len));
      this.buf = smaller;
    }
    return out;
  }

  release(): void {
    this.buf = new Uint8Array(0);
    this.len = 0;
  }
}

/** Splits arrivals into whole units, keeping only a partial unit's bytes, in one Stash. */
abstract class UnitFramer {
  protected readonly stash = new Stash();

  get pending(): number {
    return this.stash.len;
  }

  get capacity(): number {
    return this.stash.buf.length;
  }

  release(): void {
    this.stash.release();
  }

  /** The whole units now available (possibly none), in order: as they came when they came whole, else as one copy. */
  feed(data: Chunk): Uint8Array[] {
    const out: Uint8Array[] = [];
    const parts = data instanceof Uint8Array ? [data] : [...data];
    for (const part of parts) {
      if (part.length === 0) continue;
      if (this.stash.len === 0) {
        // Nothing waiting: whole units at the front of this part go on as they are, and only a partial tail is copied.
        const whole = this.wholeUnits(part, part.length);
        if (whole > 0) out.push(part.subarray(0, whole));
        if (whole < part.length) this.stash.push(part.subarray(whole));
        continue;
      }
      this.stash.push(part);
      const whole = this.wholeUnits(this.stash.buf, this.stash.len);
      if (whole > 0) out.push(this.stash.take(whole));
    }
    return out;
  }

  /** How many bytes from the start of `bytes` (of which `length` are filled) make whole units; may throw. */
  protected abstract wholeUnits(bytes: Uint8Array, length: number): number;
}

const YAMUX_HEADER = 12;
const YAMUX_DATA = 0;
const YAMUX_WINDOW_UPDATE = 1;
const YAMUX_PING = 2;
const YAMUX_SYN = 1;

/**
 * Re-cuts a connection's decrypted bytes on yamux frame boundaries, and counts at each frame's completion the frames
 * that cost this node an answer or work without carrying data (constants.ts, MUX_*_RATE). A data frame whose announced
 * length is above `maxData` throws at its header, and so does a frame past its rate.
 */
export class MuxFramer extends UnitFramer {
  private readonly maxData: number;
  private readonly pings: TokenBucket;
  private readonly opens: TokenBucket;
  private readonly control: TokenBucket;

  constructor(maxData: number, rates: { ping: Rate; open: Rate; control: Rate } = { ping: MUX_PING_RATE, open: MUX_OPEN_RATE, control: MUX_CONTROL_RATE }) {
    super();
    this.maxData = maxData;
    this.pings = new TokenBucket(rates.ping);
    this.opens = new TokenBucket(rates.open);
    this.control = new TokenBucket(rates.control);
  }

  protected wholeUnits(bytes: Uint8Array, length: number): number {
    let at = 0;
    while (length - at >= YAMUX_HEADER) {
      const type = bytes[at + 1]!;
      const flags = (bytes[at + 2]! << 8) + bytes[at + 3]!;
      const announced = ((bytes[at + 8]! << 24) >>> 0) + (bytes[at + 9]! << 16) + (bytes[at + 10]! << 8) + bytes[at + 11]!;
      if (type === YAMUX_DATA && announced > this.maxData) {
        throw new GuardError('mux-frame-too-large', `A peer announced a ${announced}-byte data frame; no stream window here is larger than ${this.maxData} bytes.`);
      }
      const size = YAMUX_HEADER + (type === YAMUX_DATA ? announced : 0);
      if (length - at < size) break;
      this.count(type, flags, type === YAMUX_DATA ? announced : 0);
      at += size;
    }
    return at;
  }

  private count(type: number, flags: number, payload: number): void {
    let bucket: TokenBucket | null = null;
    let what = '';
    if (type === YAMUX_PING && (flags & YAMUX_SYN) !== 0) { bucket = this.pings; what = 'pings'; }
    else if ((type === YAMUX_DATA || type === YAMUX_WINDOW_UPDATE) && (flags & YAMUX_SYN) !== 0) { bucket = this.opens; what = 'stream opens'; }
    else if (type === YAMUX_WINDOW_UPDATE || (type === YAMUX_DATA && payload === 0)) { bucket = this.control; what = 'window updates and empty frames'; }
    if (bucket && !bucket.take()) throw new GuardError('control-rate', `The peer sent ${what} faster than this node answers them.`);
  }
}

/**
 * Re-cuts a transport's bytes on Noise message boundaries (a 2-byte length, then up to 65,535 bytes), during the
 * handshake and after it. libp2p's handshake reader and Noise's decoder both keep every piece as it came, so a stranger
 * sending a handshake message a byte at a time held about 217 bytes per byte for libp2p's whole upgrade deadline.
 */
export class NoiseFramer extends UnitFramer {
  protected wholeUnits(bytes: Uint8Array, length: number): number {
    let at = 0;
    while (length - at >= 2) {
      const size = 2 + ((bytes[at]! << 8) | bytes[at + 1]!);
      if (length - at < size) break;
      at += size;
    }
    return at;
  }
}

/** A reader's memory, as peer-node.ts reports it: its buffer, the frames it holds and their objects. */
export interface ReaderMemory { memory(): number }

interface StreamState { ledger: ConnectionLedger; carrying: boolean; class: GuardClass | 'none' | 'unlisted' }
interface TransportState { framer: NoiseFramer | null; preBytes: number; preChunks: number; tripped: boolean }

/**
 * Everything one connection makes this node hold, added up when the connection reads or writes. It reads the libp2p
 * objects' own counters (buffer lengths and piece counts) rather than keeping a parallel count, so a path a future
 * review finds is counted as long as it sits in one of those buffers.
 */
export class ConnectionLedger {
  readonly peer: string | undefined;
  readonly muxer: GuardableMuxer;
  readonly framer: MuxFramer;
  noise: NoiseFramer | undefined;
  readonly readers = new Set<ReaderMemory>();
  /** The total at the last evaluation, as counted in the node's sum. */
  last = 0;
  ended = false;
  /** A stream seen in the muxer's list without the guard's record, waiting for a second look. */
  suspect = false;

  constructor(peer: string | undefined, muxer: GuardableMuxer, framer: MuxFramer) {
    this.peer = peer;
    this.muxer = muxer;
    this.framer = framer;
  }

  /** Bytes and pieces queued for the peer and not yet taken by the socket, down the chain of transports. */
  outbound(): { bytes: number; pieces: number } {
    let bytes = 0;
    let pieces = 0;
    let side: WriteSide | undefined = this.muxer.maConn;
    // The encrypted stream, the transport under it (TCP, WebSocket, or a relayed stream's connection) and, for a relayed
    // connection, the stream on the relay's connection that carries it.
    for (let depth = 0; side && depth < 4; depth++) {
      bytes += side.writeBufferLength ?? 0;
      pieces += piecesOf(side.writeBuffer);
      if (side.socket && typeof side.socket.writableLength === 'number') bytes += side.socket.writableLength;
      side = typeof side.stream === 'object' && side.stream !== null ? side.stream as WriteSide : undefined;
    }
    return { bytes, pieces };
  }

  /** The whole connection's holding: `out` is `outbound()`, already taken. Calls `unguarded` for a stream not in `known`. */
  total(out: { bytes: number; pieces: number }, known: WeakMap<object, StreamState>): { total: number; unguarded: boolean } {
    let sum = CONNECTION_COST_BYTES + this.framer.capacity + (this.noise?.capacity ?? 0) + out.bytes + out.pieces * PIECE_COST_BYTES;
    for (const reader of this.readers) sum += reader.memory();
    let unguarded = false;
    for (const stream of this.muxer.streams) {
      const state = known.get(stream);
      if (!state) unguarded = true;
      sum += STREAM_COST_BYTES + (stream.readBufferLength ?? 0) + piecesOf(stream.readBuffer) * PIECE_COST_BYTES;
      // A carrier's own write buffer holds a relayed connection's bytes, which that connection's ledger counts (its
      // outbound chain runs down to this stream): counting it here too would let one slow relayed peer end the relay.
      if (state?.class !== 'carrier') sum += (stream.writeBufferLength ?? 0) + piecesOf(stream.writeBuffer) * PIECE_COST_BYTES;
    }
    return { total: sum, unguarded };
  }
}

const GUARDED = Symbol('lattice-guarded');

/**
 * The guard for one node: wraps the connection encrypter and the muxer libp2p is given, keeps every connection's ledger
 * and the node's sum, and records which streams it guards.
 */
export class GuardRegistry {
  private readonly options: GuardOptions;
  /** The ceilings; tests lower them through the internals seam to reach them quickly. */
  readonly budgets = { connection: CONNECTION_BUDGET_BYTES, node: NODE_BUDGET_BYTES, outboundBytes: OUTBOUND_QUEUE_MAX_BYTES, outboundPieces: OUTBOUND_QUEUE_MAX_PIECES };
  readonly counters = { connections: 0, refusedConnections: 0, streams: { inbound: 0, outbound: 0 }, unguarded: 0 };
  private readonly streams = new WeakMap<object, StreamState>();
  private readonly peers = new WeakMap<object, string>();
  private readonly framers = new WeakMap<object, NoiseFramer>();
  private readonly transports = new WeakMap<object, TransportState>();
  /** Noise framers of connections not yet made into a muxed connection: handshakes, counted in the node's sum. */
  private readonly pendingFramers = new Set<NoiseFramer>();
  readonly ledgers = new Set<ConnectionLedger>();
  /** The sum of every ledger's last total. */
  private held = 0;

  constructor(options: GuardOptions) {
    this.options = options;
  }

  /** Whether the guard is on a stream (for the protocol middleware, which refuses a stream without it). */
  isGuarded(stream: object): boolean {
    return this.streams.has(stream);
  }

  /** The ledger of the connection a stream belongs to, so a channel reader can report its memory there. */
  ledgerOf(stream: object): ConnectionLedger | undefined {
    return this.streams.get(stream)?.ledger;
  }

  /** What every connection and handshake holds now, as last counted. */
  nodeHeld(): number {
    let pending = 0;
    for (const framer of this.pendingFramers) pending += framer.capacity + CONNECTION_COST_BYTES;
    return this.held + pending;
  }

  /** The largest connections, for the diagnostics. */
  largest(count: number): Array<{ peer: string | undefined; held: number }> {
    return [...this.ledgers].sort((a, b) => b.last - a.last).slice(0, count).map((ledger) => ({ peer: ledger.peer, held: ledger.last }));
  }

  // ---- the encrypter ---------------------------------------------------------------------------------------------

  /** Noise with a NoiseFramer on every connection's transport and the remote peer remembered for the muxer's ledger. */
  encrypter<C, E>(factory: (components: C) => E): (components: C) => E {
    return (components: C) => {
      const inner = factory(components) as E & Record<'secureInbound' | 'secureOutbound', ((connection: RawConnection, options?: unknown) => Promise<{ connection: object; remotePeer: { toString(): string } }>) | undefined>;
      if (typeof inner.secureInbound !== 'function' || typeof inner.secureOutbound !== 'function') throw new GuardUnavailableError('The connection encrypter no longer has secureInbound and secureOutbound.');
      for (const method of ['secureInbound', 'secureOutbound'] as const) {
        const original = inner[method]!.bind(inner);
        inner[method] = async (connection: RawConnection, options?: unknown) => {
          const framer = this.attachNoiseFramer(connection);
          // A relayed connection's transport is a stream on the relay's connection: from here on it carries that whole
          // connection, whose bytes are this connection's to bound.
          if (typeof connection.stream === 'object' && connection.stream !== null) this.markCarrying(connection.stream);
          try {
            const result = await original(connection, options);
            this.peers.set(result.connection, result.remotePeer.toString());
            this.framers.set(result.connection, framer);
            return result;
          } finally {
            if (method === 'secureInbound') this.options.onHandshakeEnd(connection);
          }
        };
      }
      return inner;
    };
  }

  /**
   * Guards a transport connection from its first byte (the gate calls this for an inbound connection before anything
   * reads it, and for an outbound one before its upgrade). Until encryption starts, libp2p negotiates the encrypter
   * with multistream-select, whose reader keeps every piece that arrives, up to 4 MiB: at most PRE_NEGOTIATION_MAX_BYTES
   * in PRE_NEGOTIATION_MAX_CHUNKS pieces may arrive then (the negotiation is about 30 bytes), handed on as compact copies.
   * From the handshake on, a NoiseFramer cuts the bytes into whole Noise messages. Returns false if it cannot attach.
   */
  guardTransport(connection: object): boolean {
    const raw = connection as RawConnection;
    if (this.transports.has(raw)) return true;
    if (typeof raw.onData !== 'function' || typeof raw.addEventListener !== 'function' || typeof raw.abort !== 'function') return false;
    const state: TransportState = { framer: null, preBytes: 0, preChunks: 0, tripped: false };
    this.transports.set(raw, state);
    // The wrapper below needs the transport as its own `this`, so the registry's calls are bound here.
    const tripped = (why: string) => this.options.onTrip('before-negotiation', undefined, why);
    const original = raw.onData;
    raw.onData = function guardedTransportOnData(this: RawConnection, data: Chunk): void {
      if (state.tripped) return;
      if (state.framer) {
        for (const message of state.framer.feed(data)) original.call(this, message);
        return;
      }
      state.preBytes += data.byteLength;
      state.preChunks++;
      if (state.preBytes > PRE_NEGOTIATION_MAX_BYTES || state.preChunks > PRE_NEGOTIATION_MAX_CHUNKS) {
        state.tripped = true;
        const why = `More than ${PRE_NEGOTIATION_MAX_BYTES} bytes or ${PRE_NEGOTIATION_MAX_CHUNKS} pieces arrived before the connection's encryption was agreed.`;
        tripped(why);
        raw.abort(new GuardError('before-negotiation', why));
        return;
      }
      original.call(this, compactCopy(data));
    };
    raw.addEventListener('close', () => {
      if (state.framer) { this.pendingFramers.delete(state.framer); state.framer.release(); }
    }, { once: true });
    return true;
  }

  private attachNoiseFramer(connection: RawConnection): NoiseFramer {
    if (!this.guardTransport(connection)) throw new GuardUnavailableError('A transport connection no longer has onData; the guard cannot bound its handshake.');
    const state = this.transports.get(connection)!;
    if (!state.framer) {
      state.framer = new NoiseFramer();
      this.pendingFramers.add(state.framer);
      // Bytes multistream-select read past its last line were pushed back into the connection's buffer: they are the
      // start of the Noise stream, so they go through the framer too, or its message boundaries would be off by them.
      const rest = (connection as unknown as { readBuffer?: { byteLength: number; subarray(): Uint8Array; consume(count: number): void } }).readBuffer;
      if (rest && rest.byteLength > 0) {
        if (typeof rest.subarray !== 'function' || typeof rest.consume !== 'function') throw new GuardUnavailableError('A transport connection\'s read buffer no longer has subarray and consume.');
        const bytes = rest.subarray();
        rest.consume(rest.byteLength);
        connection.onData(bytes);
      }
    }
    return state.framer;
  }

  private markCarrying(stream: object): void {
    const state = this.streams.get(stream);
    if (state) state.carrying = true;
  }

  // ---- the muxer -------------------------------------------------------------------------------------------------

  /** yamux with the guard on every connection it makes. */
  muxer(init: Parameters<typeof yamux>[0]): ReturnType<typeof yamux> {
    const make = yamux(init);
    return () => {
      const factory = make();
      const create = factory.createStreamMuxer.bind(factory);
      factory.createStreamMuxer = (connection) => {
        const muxer = create(connection);
        try { this.attach(muxer as unknown as GuardableMuxer, connection as unknown as object); }
        catch (error) {
          this.counters.refusedConnections++;
          try { (muxer as unknown as GuardableMuxer).abort(error instanceof Error ? error : new Error(String(error))); } catch { /* ended anyway */ }
          throw error;
        }
        return muxer;
      };
      return factory;
    };
  }

  private attach(muxer: GuardableMuxer, encrypted: object): ConnectionLedger {
    for (const method of ['onData', 'onRemoteStream', 'createStream', 'send', 'abort'] as const) {
      if (typeof muxer[method] !== 'function') throw new GuardUnavailableError(`The yamux muxer no longer has ${method}; the connection is refused rather than run unguarded.`);
    }
    if (!Array.isArray(muxer.streams) || typeof muxer.maConn?.writeBufferLength !== 'number' || typeof muxer.maConn.addEventListener !== 'function') {
      throw new GuardUnavailableError('The yamux muxer no longer exposes its streams and its connection\'s write buffer; the connection is refused rather than run unguarded.');
    }
    const ledger = new ConnectionLedger(this.peers.get(encrypted), muxer, new MuxFramer(STREAM_WINDOW_MAX_BYTES));
    const noise = this.framers.get(encrypted);
    if (noise) { ledger.noise = noise; this.pendingFramers.delete(noise); }
    this.ledgers.add(ledger);
    this.counters.connections++;
    // The wrappers below need the muxer as their own `this`, so the registry's calls are bound here.
    const onTrip = (trip: GuardTrip, peer: string | undefined, why: string) => this.options.onTrip(trip, peer, why);
    const evaluate = () => this.evaluate(ledger);
    const guard = (stream: GuardableStream) => this.guardStream(stream, ledger);

    const onData = muxer.onData;
    // A throw here reaches the muxer's own handler, which ends the muxer and the connection.
    muxer.onData = function framedOnData(this: GuardableMuxer, data: Chunk): void {
      if (ledger.ended) return;
      let frames: Uint8Array[];
      try { frames = ledger.framer.feed(data); }
      catch (error) { if (error instanceof GuardError) { ledger.ended = true; onTrip(error.trip, ledger.peer, error.message); } throw error; }
      for (const frame of frames) {
        if (ledger.ended) return;
        onData.call(this, frame);
      }
      evaluate();
    };
    const send = muxer.send;
    muxer.send = function ledgerSend(this: GuardableMuxer, data: unknown): boolean {
      // An ended connection takes nothing more: its own goodbye frames and any answer still being made are dropped.
      if (ledger.ended) return false;
      const result = send.call(this, data);
      evaluate();
      return result;
    };
    const onRemoteStream = muxer.onRemoteStream;
    muxer.onRemoteStream = function guardedRemoteStream(this: GuardableMuxer, stream: GuardableStream): void {
      guard(stream);
      onRemoteStream.call(this, stream);
    };
    const createStream = muxer.createStream;
    muxer.createStream = async function guardedCreateStream(this: GuardableMuxer, createOptions?: unknown): Promise<GuardableStream> {
      const stream = await createStream.call(this, createOptions);
      guard(stream);
      return stream;
    };
    for (const method of [muxer.onData, muxer.send, muxer.onRemoteStream, muxer.createStream]) (method as unknown as Record<symbol, boolean>)[GUARDED] = true;
    muxer.maConn.addEventListener('close', () => this.forget(ledger), { once: true });
    return ledger;
  }

  private forget(ledger: ConnectionLedger): void {
    if (!this.ledgers.delete(ledger)) return;
    // A closed connection takes nothing more and is counted no more: a late send or read must not add it back.
    ledger.ended = true;
    this.held -= ledger.last;
    ledger.last = 0;
    ledger.readers.clear();
    ledger.framer.release();
    ledger.noise?.release();
  }

  /** Counts what a connection holds and ends it past a ceiling; past the node's ceiling, ends the largest connection. */
  private evaluate(ledger: ConnectionLedger): void {
    if (ledger.ended || !this.ledgers.has(ledger)) return;
    const out = ledger.outbound();
    if (out.bytes > this.budgets.outboundBytes || out.pieces > this.budgets.outboundPieces) {
      return this.end(ledger, 'outbound-overflow', `The peer took none of ${out.bytes} bytes in ${out.pieces} pieces queued for it (at most ${this.budgets.outboundBytes} bytes or ${this.budgets.outboundPieces} pieces).`);
    }
    const { total, unguarded } = ledger.total(out, this.streams);
    this.held += total - ledger.last;
    ledger.last = total;
    if (unguarded && !ledger.suspect) {
      // A stream libp2p is still adding to its list may not have reached the guard yet: look again once that is done.
      ledger.suspect = true;
      setTimeout(() => {
        ledger.suspect = false;
        if (ledger.ended || !this.ledgers.has(ledger)) return;
        if (ledger.muxer.streams.some((stream) => !this.streams.has(stream))) {
          this.counters.unguarded++;
          this.end(ledger, 'unguarded', 'A stream reached libp2p without passing the guard; the connection is ended rather than run unguarded.');
        }
      }, 0).unref?.();
    }
    if (total > this.budgets.connection) {
      return this.end(ledger, 'connection-budget', `The connection held ${total} bytes; one connection may hold at most ${this.budgets.connection}.`);
    }
    if (this.held > this.budgets.node || this.nodeHeld() > this.budgets.node) {
      let largest = ledger;
      for (const other of this.ledgers) if (!other.ended && other.last > largest.last) largest = other;
      this.end(largest, 'node-budget', `The node held ${this.nodeHeld()} bytes across its connections (at most ${this.budgets.node}); its largest connection is ended.`);
    }
  }

  private end(ledger: ConnectionLedger, trip: GuardTrip, why: string): void {
    if (ledger.ended) return;
    ledger.ended = true;
    this.options.onTrip(trip, ledger.peer, why);
    // Ended after the current call returns, so a send or a read in progress inside libp2p is not torn down under it.
    queueMicrotask(() => {
      const error = new GuardError(trip, why);
      try { ledger.muxer.abort(error); } catch { /* ended anyway */ }
      try { ledger.muxer.maConn.abort(error); } catch { /* ended anyway */ }
    });
  }

  // ---- streams ---------------------------------------------------------------------------------------------------

  /** Limits one stream's arrivals by its protocol's class (protocols.ts). */
  guardStream(stream: GuardableStream, ledger: ConnectionLedger): void {
    if (this.streams.has(stream)) return;
    if (typeof stream.onData !== 'function' || typeof stream.abort !== 'function') {
      throw new GuardUnavailableError('A yamux stream no longer has onData and abort.');
    }
    const state: StreamState = { ledger, carrying: false, class: 'none' };
    this.streams.set(stream, state);
    this.counters.streams[stream.direction === 'inbound' ? 'inbound' : 'outbound']++;
    // The wrapper below needs the stream as its own `this`, so the registry's calls are bound here.
    const onTrip = (trip: GuardTrip, why: string) => this.options.onTrip(trip, ledger.peer, why);
    const classify = (protocol: string) => this.options.classify(protocol);
    const original = stream.onData;
    let preBytes = 0;
    let preChunks = 0;
    let bufferedChunks = 0;
    let classBytes = 0;
    let classChunks = 0;
    let tripped = false;
    const trip = (kind: GuardTrip, message: string) => {
      tripped = true;
      onTrip(kind, message);
      stream.abort(new GuardError(kind, message));
    };
    /** Bytes waiting in libp2p's own buffer for a reader that is paused or not yet attached: bounded and compacted. */
    const buffered = () => stream.readStatus === 'paused' || (stream.listenerCount?.('message') ?? 1) === 0;
    stream.onData = function guardedOnData(this: GuardableStream, data: Chunk): void {
      if (tripped) return;
      const size = data.byteLength;
      const protocol = stream.protocol ?? '';
      if (protocol === '') {
        preBytes += size;
        preChunks++;
        if (preBytes > PRE_NEGOTIATION_MAX_BYTES || preChunks > PRE_NEGOTIATION_MAX_CHUNKS) return trip('before-negotiation', `More than ${PRE_NEGOTIATION_MAX_BYTES} bytes or ${PRE_NEGOTIATION_MAX_CHUNKS} pieces arrived before the stream's protocol was agreed.`);
        return original.call(this, compactCopy(data));
      }
      if (state.class === 'none') state.class = classify(protocol) ?? 'unlisted';
      switch (state.class) {
        case 'own':
        case 'carrier': {
          if (state.class === 'carrier' && !state.carrying) {
            // Before it carries a connection, a relay stream holds only the relay's own message, read by libp2p's
            // message reader a piece at a time: a few hundred bytes in a piece or two, never more than this.
            classBytes += size;
            classChunks++;
            if (classBytes > CARRIER_MESSAGE_MAX_BYTES || classChunks > PRE_NEGOTIATION_MAX_CHUNKS * 2) return trip('carrier-message', `A ${protocol.slice(0, 80)} stream sent more than ${CARRIER_MESSAGE_MAX_BYTES} bytes or ${PRE_NEGOTIATION_MAX_CHUNKS * 2} pieces before it carried a connection.`);
            return original.call(this, compactCopy(data));
          }
          // The channel's reader (or the relayed connection's transport) copies what it is handed; only bytes libp2p
          // keeps for it are limited and compacted here.
          if (!buffered()) { bufferedChunks = 0; return original.call(this, data); }
          if (++bufferedChunks > LIBP2P_BUFFERED_MAX_CHUNKS) return trip('libp2p-buffered', `More than ${LIBP2P_BUFFERED_MAX_CHUNKS} pieces waited in libp2p's buffer for the stream's reader.`);
          return original.call(this, compactCopy(data));
        }
        case 'small': {
          classBytes += size;
          classChunks++;
          if (classBytes > SMALL_PROTOCOL_MAX_BYTES || classChunks > SMALL_PROTOCOL_MAX_CHUNKS) return trip('small-protocol', `A ${protocol.slice(0, 80)} stream carried more than ${SMALL_PROTOCOL_MAX_BYTES} bytes or ${SMALL_PROTOCOL_MAX_CHUNKS} pieces.`);
          return original.call(this, compactCopy(data));
        }
        default:
          // The protocol middleware refuses an unlisted protocol before its handler runs; this is the backstop.
          return trip('unlisted-protocol', `${protocol.slice(0, 80)} is not a protocol this node speaks.`);
      }
    };
  }

  // ---- self-test -------------------------------------------------------------------------------------------------

  /**
   * Proves on the installed yamux that the guard attaches and that a stream the remote opens reaches it, by building a
   * muxer over a stand-in connection and handing it one stream-opening frame. Throws GuardUnavailableError if not, so
   * the node is refused rather than run unguarded. Nothing is sent anywhere.
   */
  selfTest(): void {
    const log = Object.assign(() => {}, { trace: () => {}, error: () => {}, enabled: false }) as unknown as Record<string, unknown>;
    log.newScope = () => log;
    const standIn = Object.assign(new EventTarget(), { direction: 'outbound', log, status: 'open', writeBufferLength: 0, writeBuffer: { bufs: [] }, send: () => true, abort: () => {} });
    const before = this.counters.streams.inbound;
    const factory = this.muxer({ enableKeepAlive: false })();
    let muxer: GuardableMuxer | undefined;
    try {
      muxer = factory.createStreamMuxer(standIn as never) as unknown as GuardableMuxer;
      for (const method of [muxer.onData, muxer.send, muxer.onRemoteStream, muxer.createStream]) {
        if (!(method as unknown as Record<symbol, boolean>)[GUARDED]) throw new GuardUnavailableError('The guard did not attach to the yamux muxer.');
      }
      // A window update with SYN for stream 2: the remote opening a stream on an outbound connection.
      muxer.onData(new Uint8Array([0, YAMUX_WINDOW_UPDATE, 0, YAMUX_SYN, 0, 0, 0, 2, 0, 0, 0, 0]));
      const opened = muxer.streams.find((stream) => (stream as unknown as { streamId?: number }).streamId === 2);
      if (this.counters.streams.inbound !== before + 1 || !opened || !this.streams.has(opened)) {
        throw new GuardUnavailableError('A stream the remote opened did not pass the guard: the installed yamux no longer calls onRemoteStream.');
      }
    } finally {
      if (muxer) {
        try { muxer.abort(new Error('guard self-test done')); } catch { /* a stand-in */ }
        for (const ledger of this.ledgers) if (ledger.muxer === muxer) { ledger.ended = true; this.forget(ledger); }
      }
      this.counters.connections = 0;
      this.counters.streams.inbound = before;
    }
  }
}
