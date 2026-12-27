/**
 * The peer network layer's names and starting limits (Shared projects package 2A, 2026-11-22; docs/collab/ARCHITECTURE.md
 * decisions 11 and 12, docs/collab/BRIEF.md 6.3). Everything here is a default the caller can override through the
 * options of createPeerNode; nothing reads the app's configuration.
 */

/** Each channel is its own libp2p protocol, so a slow bulk stream never holds up a control frame on the same connection. */
// `call` (package 6A, 2026-11-22): call signalling and presence-like call state, small and interactive; never media
export const CHANNELS = ['control', 'events', 'docs', 'agent', 'presence', 'blobs', 'tunnel', 'call'] as const;
export type Channel = typeof CHANNELS[number];

export const PROTOCOL_PREFIX = '/lattice/collab/1/';
export const protocolFor = (channel: Channel): string => `${PROTOCOL_PREFIX}${channel}`;
export const channelFor = (protocol: string): Channel | undefined => {
  if (!protocol.startsWith(PROTOCOL_PREFIX)) return undefined;
  const name = protocol.slice(PROTOCOL_PREFIX.length);
  return (CHANNELS as readonly string[]).includes(name) ? name as Channel : undefined;
};

/** Served first, before anything else on the same peer. */
export const CONTROL_CHANNELS: readonly Channel[] = ['control'];
/** Served after control and before bulk, in turn. */
export const INTERACTIVE_CHANNELS: readonly Channel[] = ['events', 'docs', 'agent', 'presence', 'call'];
/** Served only while nothing above is waiting, so a large transfer cannot starve the conversation. */
export const BULK_CHANNELS: readonly Channel[] = ['blobs', 'tunnel'];
export const isBulk = (channel: Channel): boolean => BULK_CHANNELS.includes(channel);

const MiB = 1024 * 1024;
/** Room for the frame header (kind, id) around a full 1 MiB chunk: the id is at most 255 bytes. */
export const FRAME_OVERHEAD_BYTES = 4 * 1024;

export interface NetLimits {
  /** The largest decoded frame each channel accepts. A length prefix above it is refused before the frame is collected. */
  frameCeiling: Record<Channel, number>;
  /**
   * Frames queued or being written per peer and channel. A full queue makes `send` wait, then refuse. `blobs` is the
   * brief's eight chunks in flight per peer; `presence` is always one, the latest (a newer tick replaces a waiting one).
   */
  queueFrames: Record<Channel, number>;
  /** Callers allowed to wait on a full queue before `send` refuses with `queue-full`, per peer and channel. */
  queueWaiters: number;
  /** Bulk transfers at once per participant (the brief's four). */
  bulkTransfersPerParticipant: number;
  /** Bulk frames are written in slices this size, so control frames can go between them. */
  bulkSliceBytes: number;
  /** Requests a peer may have this node working on at once; more wait in the stream, which slows that peer only. */
  inboundRequestsPerPeer: number;
  /** How long a request waits for its answer when the caller names no deadline. */
  requestTimeoutMs: number;
  /** How long a new connection may take to say its version hello before it is closed. */
  helloTimeoutMs: number;
  /** How long one dial may take. */
  dialTimeoutMs: number;
  /** Connections one peer may hold to this node at once (a relayed one and a direct one during an upgrade). */
  connectionsPerPeer: number;
  /** Streams a peer may open per channel and connection: each side writes one stream per channel, and one more may still be closing. */
  inboundStreamsPerChannel: number;
  /** Frames read but not yet handled on one stream before it is paused, whatever their size. */
  pendingFramesPerStream: number;
  /**
   * Pieces a frame may arrive in before the stream is paused. Each piece costs a message event however small it is, so a
   * peer that sends a frame a byte at a time is slowed like one that sends too many frames.
   */
  pendingChunksPerStream: number;
  /**
   * A stream that holds data must make progress: with part of a frame and no new bytes, or with frames waiting and the
   * handler taking none, for this long, it is reset. The clock runs while the stream is paused too.
   */
  frameIdleMs: number;
  /** A frame begun must be finished within this long, however slowly its bytes keep coming (the handler taking a frame restarts it). */
  frameDeadlineMs: number;
  /** The longest piece of a peer's own text (an error it sends back) this node keeps or shows. */
  peerTextMax: number;
  /** Protocol violations by one peer within ten minutes after which its connections are closed (`misbehaving`). */
  strikesBeforeClose: number;
  /** How long an address nearby discovery reported stays dialable. Nearby discovery is unauthenticated. */
  sightingTtlMs: number;
  /** How many addresses one nearby sighting may make dialable. */
  sightingAddresses: number;
}

export const DEFAULT_LIMITS: NetLimits = {
  // `call`: an SDP of at most 64 K characters (shared/collab/call.ts) with its JSON and headers fits in 160 KiB
  frameCeiling: { control: MiB, events: MiB, docs: MiB, agent: MiB, presence: 64 * 1024, blobs: MiB + FRAME_OVERHEAD_BYTES, tunnel: MiB + FRAME_OVERHEAD_BYTES, call: 160 * 1024 },
  queueFrames: { control: 64, events: 256, docs: 256, agent: 256, presence: 1, blobs: 8, tunnel: 64, call: 128 },
  queueWaiters: 64,
  bulkTransfersPerParticipant: 4,
  bulkSliceBytes: 64 * 1024,
  inboundRequestsPerPeer: 32,
  requestTimeoutMs: 30_000,
  helloTimeoutMs: 5_000,
  dialTimeoutMs: 10_000,
  connectionsPerPeer: 2,
  inboundStreamsPerChannel: 2,
  pendingFramesPerStream: 1024,
  pendingChunksPerStream: 4096,
  frameIdleMs: 30_000,
  frameDeadlineMs: 120_000,
  peerTextMax: 200,
  strikesBeforeClose: 5,
  sightingTtlMs: 60_000,
  sightingAddresses: 8,
};

/** The window in which strikes against a peer count toward `strikesBeforeClose`. */
export const STRIKE_WINDOW_MS = 10 * 60_000;

/**
 * Streams one connection may carry at once in each direction (yamux's own limit, 1,000 by default). A peer needs eight
 * channels (seven, and `call` since package 6A) times two streams (one closing while its replacement opens), plus identify, ping and the direct-connection
 * upgrade; 32 leaves room. Note that every connection relayed to this node is one inbound stream on the relay's
 * connection, so at most about 28 peers can reach this node through one relay at once.
 */
export const MUX_MAX_STREAMS = 32;

/** How long a peer has to agree a protocol on a new stream (libp2p's default is 10 s; one round trip is needed). */
export const NEGOTIATION_TIMEOUT_MS = 5_000;

/**
 * What a stream may carry before its protocol is agreed. Agreeing takes two or three lines of at most 1 KiB each;
 * libp2p's own reader would hold 4 MiB there, a byte at a time, for the whole negotiation timeout.
 */
export const PRE_NEGOTIATION_MAX_BYTES = 4 * 1024;
export const PRE_NEGOTIATION_MAX_CHUNKS = 32;

/**
 * Pieces a collaboration stream may leave in libp2p's own read buffer (between negotiation and the reader attaching).
 * Each piece there is a separate object of about 100 bytes, however small.
 */
export const LIBP2P_BUFFERED_MAX_CHUNKS = 1024;

/**
 * What one stream of libp2p's small protocols (identify, ping, the direct-connection upgrade) may carry in all: their
 * messages are a few kilobytes, and their readers buffer up to 4 MiB a piece at a time.
 */
export const SMALL_PROTOCOL_MAX_BYTES = 64 * 1024;
export const SMALL_PROTOCOL_MAX_CHUNKS = 256;

// ---- the whole-connection and whole-node budget (fix pass 3, 2026-11-22) ------------------------------------------
//
// Three reviews each found memory a peer could make this node hold somewhere the previous pass had not looked: chunk
// overhead, then yamux's announced frames, then the outbound buffer and libp2p's own protocols. So besides the bound on
// each path, everything one connection makes this node hold is added up in one ledger (stream-guard.ts) and the
// connection is ended when the sum passes CONNECTION_BUDGET_BYTES; the sum over every connection and every handshake
// not yet admitted is held under NODE_BUDGET_BYTES. docs/collab/progress/2A.md, "Fix pass 3", has the arithmetic.

/**
 * What one connection may make this node hold in all: frames read and not yet handled, partial frames, bytes queued for
 * a peer that has not taken them, every stream's libp2p buffers (libp2p's own protocols included) and an estimate of
 * each stream's bookkeeping. A peer whose handlers here keep up holds about one frame per stream; a blob transfer
 * against a slow disk holds about one reader's high water and one window (3.3 MiB). Past this the connection is ended.
 */
export const CONNECTION_BUDGET_BYTES = 32 * MiB;

/**
 * What every connection and every handshake not yet admitted may hold together. When a charge would pass it, the
 * connection holding the most is ended (the newcomer itself when it is the largest), so one peer cannot crowd out others.
 */
export const NODE_BUDGET_BYTES = 256 * MiB;

/**
 * Bytes, and separate pieces, queued for a peer and not yet taken by the socket (the encrypted stream's write buffer,
 * the transport's, and the socket's own). An honest peer reads its socket continuously; this layer writes at most two
 * frames at once (one control or interactive, one bulk slice), so honest traffic stays near 2 MiB even on a slow link.
 * A peer that stops reading while making this node answer it (yamux pings, window updates) is ended here, measured at
 * about 238 bytes of memory per 12-byte answer before this pass.
 */
export const OUTBOUND_QUEUE_MAX_BYTES = 4 * MiB;
export const OUTBOUND_QUEUE_MAX_PIECES = 8192;

/** The memory one queued piece costs beyond its bytes (measured 2026-11-22: about 238 bytes per 12-byte yamux answer). */
export const PIECE_COST_BYTES = 240;
/** The ledger's estimate of one open stream's bookkeeping in libp2p and yamux (objects, listeners, timers). */
export const STREAM_COST_BYTES = 16 * 1024;
/** The ledger's estimate of one connection's fixed cost (the muxer, the encrypted stream, the socket, the framers' floors). */
export const CONNECTION_COST_BYTES = 64 * 1024;

/** A token bucket: `burst` at once, refilled at `perSecond`. */
export interface Rate { burst: number; perSecond: number }

/**
 * yamux frames a peer can send that make this node answer or work without carrying data, per connection (stream-guard's
 * MuxFramer counts them at the header). Past its rate the connection is ended and the peer struck: it provably sent them.
 * - pings: yamux keep-alive pings once every 30 s; each is answered at once.
 * - opens: a new stream (SYN); the design needs about 10 per connection, and one more each time a stream is replaced.
 * - control: window updates and empty data frames; an honest peer sends one window update per data frame this node
 *   sends, about 1,900 a second for a 1 Gbit/s bulk transfer in 64 KiB slices.
 */
export const MUX_PING_RATE: Rate = { burst: 32, perSecond: 4 };
export const MUX_OPEN_RATE: Rate = { burst: 128, perSecond: 32 };
export const MUX_CONTROL_RATE: Rate = { burst: 16_384, perSecond: 8_192 };

/**
 * How long an inbound connection has from its first byte to being admitted: the Noise handshake, the gate and the muxer
 * (libp2p's default is 10 s). Measured on loopback 2026-11-22: a direct handshake completes in a few milliseconds and a
 * relayed one in tens (collab-net-budget.test.ts logs both); 5 s leaves room for a relayed handshake across continents
 * (three round trips of up to 800 ms through a relay) and for the caller's `allow`.
 */
export const INBOUND_UPGRADE_TIMEOUT_MS = 5_000;

/**
 * Inbound handshakes in progress, before anyone is known (fix pass 3, item 5). libp2p's own cap (10 in total, shared)
 * let a stranger shut out every honest inbound connection, relayed ones included. Here: at most `perHost` from one
 * address that nothing gave this node reason to expect, at most `strangers` of those in all, and `expected` more places
 * kept for addresses it does expect (configured relays, addresses given to `connect`, and `expectedAddresses`), each of
 * those at most `perExpectedHost` (every relayed connection arrives from its relay's address).
 */
export const PENDING_HANDSHAKES = { perHost: 4, strangers: 8, expected: 8, perExpectedHost: 8 } as const;
/** libp2p's own count of inbound upgrades is kept above the places this layer gives out, as an outer bound. */
export const LIBP2P_MAX_PENDING_INBOUND = 32;

/** The largest Noise message (its 2-byte length allows 65,535 bytes); a partial one waits in one buffer of its own. */
export const NOISE_MESSAGE_MAX_BYTES = 65_535;

/**
 * The circuit relay's own messages (a stop request from a relay, a hop answer to this node) are a few hundred bytes:
 * one larger than this resets the stream at its length prefix, before libp2p would collect it piece by piece.
 */
export const CARRIER_MESSAGE_MAX_BYTES = 8 * 1024;

/** Dials an address that only nearby discovery reported may cause, node-wide (fix pass 3, item 6). */
export const SIGHTING_DIAL_RATE: Rate = { burst: 4, perSecond: 0.4 };

export interface BackoffOptions {
  /** The first wait before a reconnect. */
  baseMs: number;
  /** Each further wait is this many times the last. */
  factor: number;
  /** No wait is longer than this. */
  maxMs: number;
  /** After this many tries the peer is closed with `reconnect-exhausted`; the caller may connect again. */
  maxAttempts: number;
}

export const DEFAULT_BACKOFF: BackoffOptions = { baseMs: 250, factor: 2, maxMs: 10_000, maxAttempts: 30 };

/** The version this build says in its hello. A different major is refused; minor differences are left to the caller. */
export const PROTOCOL_MAJOR = 1;
export const PROTOCOL_MINOR = 0;

/**
 * The most a peer may send on one stream ahead of this side's reading (yamux's stream window; libp2p's default is
 * 16 MiB, above the stream's own 4 MiB read buffer, so a paused reader could be overrun). Twice a full blob frame keeps
 * a LAN transfer moving.
 */
export const STREAM_WINDOW_MAX_BYTES = 2 * MiB;

/**
 * libp2p's own read buffer per stream (4 MiB by default), used only before a reader attaches. Since a paused collaboration
 * stream stops the window rather than buffering in libp2p, one window and a little more is enough.
 */
export const READ_BUFFER_MAX_BYTES = STREAM_WINDOW_MAX_BYTES + 64 * 1024;

/**
 * What a peer may send back on a stream this node writes, per channel. Each side writes its own stream per channel and
 * answers go on the answerer's own stream, so nothing ever comes back: the first byte that does is a violation.
 */
export const OUTBOUND_REPLY_BYTES: Readonly<Record<Channel, number>> = { control: 0, events: 0, docs: 0, agent: 0, presence: 0, blobs: 0, tunnel: 0, call: 0 };

/** How many recent dial attempts, refusals and mismatches the diagnostic report keeps. */
export const DIAGNOSTIC_HISTORY = 50;
