/** The disk bridge (package 4B): a local checkout folder tied to a shared project's documents. See docs/collab/progress/4B.md. */
export { DiskBridge, DEFAULT_TIMING, LeakRefused, type BridgeTiming, type DiskBridgeOptions } from './bridge.js';
export { StateFolderInUse, type LockHolder } from './lock.js';
export { nodeFs, systemClock, type ArtifactReport, type Clock, type DocumentPort, type DocumentView, type ExternalChange, type FileStats, type FsPort, type ProjectChange, type SubmitResult, type WatchHandle } from './ports.js';
export { checkProjectPath, detectCaseInsensitive, mappingCollisions, pathKey, resolveInRoot, verifyWritten, type PathCheck, type Resolved, type ResolveContext } from './paths.js';
export { stableRead, type StableRead, type StableReadTiming } from './stable-read.js';
export { BridgeStore, type BridgeRecord, type HeldState, type PendingProjection, type RecordOrigin } from './store.js';
