/**
 * The peer network layer (Shared projects package 2A, 2026-11-22): bounded, framed bytes between authenticated peers,
 * and how each peer is reached. docs/collab/progress/2A.md describes the API, its limits and how the engine drives it.
 */
export { createPeerNode, circuitAddress, cleanPeerText, peerIdOfKey } from './peer-node.js';
export type { ConnectionInfo, DialRecord, GateContext, MessageHandler, MismatchRecord, ModeConfig, NearbyDiscovery, NearbyFactory, NetDiagnostics, NetMode, PeerNode, PeerNodeEvents, PeerNodeOptions, PeerStatus, RefusalRecord, RelayState, RequestHandler } from './peer-node.js';
export { BULK_CHANNELS, CHANNELS, CONTROL_CHANNELS, DEFAULT_BACKOFF, DEFAULT_LIMITS, FRAME_OVERHEAD_BYTES, INTERACTIVE_CHANNELS, PROTOCOL_MAJOR, PROTOCOL_MINOR, PROTOCOL_PREFIX, channelFor, protocolFor } from './constants.js';
export type { GuardTrip } from './stream-guard.js';
export type { BackoffOptions, Channel, NetLimits } from './constants.js';
export { NetError, isNetError } from './errors.js';
export type { NetErrorCode } from './errors.js';
export { FrameKind, FrameReader, MAX_ID_BYTES, decodePayload, encodeFrame } from './frames.js';
export type { Frame, ReadFrame } from './frames.js';
export { compareHello, decodeHello, encodeHello } from './hello.js';
export type { Hello, HelloVerdict } from './hello.js';
export { ChannelQueue, Slots } from './queue.js';
export type { SendOutcome } from './queue.js';
export { PEER_TRANSITIONS, TERMINAL_REASONS, backoffDelay, canTransition } from './state.js';
export type { PeerReason, PeerState, Route } from './state.js';
