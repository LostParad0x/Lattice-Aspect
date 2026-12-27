/** Shared projects package 7A: the standby replica, "Move hosting" and recovery after a lost host. docs/collab/progress/7A.md. */
export { HostingNode, type HostingNodeOptions, type HostingRole } from './node.js';
export { ask, encodeLane, decodeLaneRequest, decodeLaneReply, LANE_FRAME_BYTES, type HostingLane } from './lane.js';
export { appendPairs, pairsAfter, storeHead, eventAt, type Pair, type Head } from './log-copy.js';
export { MoveSource, MoveDestination } from './move.js';
export { StandbyFeed, StandbyCopy } from './standby.js';
export { inspectReplica, recoverFromReplica, checkSuperseded, divergentAfter } from './recovery.js';
export { MemoryHostingStore, SqliteHostingStore, emptyHostingRecord, type HostingRecord, type HostingStore } from './store.js';
