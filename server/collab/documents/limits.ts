import { HELD_LIMITS, REBUILD_LIMITS, type HeldLimits, type RebuildLimits } from '../docs/session.js';

/**
 * Every bound the documents service keeps (package 4C), in one object so the host, the replica, the IPC ops and the tests
 * agree. A test narrows them through the service's `limits` option; nothing here reads the app's configuration.
 */
export interface DocServiceLimits {
  /** Per author (person) on the host: updates and bytes accepted in each window; past either, `rate-limited`. */
  updatesPerWindow: number;
  updateBytesPerWindow: number;
  rateWindowMs: number;
  /** Refused updates from one peer in a window before it is disconnected from the project (and struck in the multiplexer). */
  refusalsToDisconnect: number;
  refusalWindowMs: number;
  /** Documents loaded at once, per project and per engine; idle ones are unloaded first, and after `idleUnloadMs`. */
  openPerProject: number;
  openPerEngine: number;
  idleUnloadMs: number;
  /** Client ids one document epoch gives out (each writer of each actor holds one). */
  assignmentsPerEpoch: number;
  /** A frame's JSON header. */
  headerBytes: number;
  /** Large answers go in parts: bytes kept per peer and in all, and how long a part may wait to be fetched. */
  partCachePerPeer: number;
  partCacheTotal: number;
  partTtlMs: number;
  /** The largest answer assembled from parts (a 4 MiB text's snapshot and a page of entries, with room). */
  replyMaxBytes: number;
  /** Accepted entries one sync answer carries before `more`. */
  syncEntries: number;
  /** Documents one list answer names. */
  listMax: number;
  /** Cursors and selections: per peer per document per second, and bytes each. */
  awarePerSecond: number;
  awareBytes: number;
  /** How long a request on the `docs` channel waits. */
  requestTimeoutMs: number;
  /** A replica sends again an update the host held (waiting for what it builds on) after this. */
  resendAfterMs: number;
  /** A replica asks each loaded document for what it missed this often while connected, and the list this often. */
  periodicSyncMs: number;
  listRefreshMs: number;
  /** How often the service's own loop runs. */
  tickMs: number;
  /** One update over IPC (base64url in JSON under the IPC's 256 KiB), and one part of a state read over IPC. */
  ipcUpdateBytes: number;
  ipcPartBytes: number;
  /** Text the page reads in one answer (`doc.text`). */
  ipcTextChars: number;
  /** Editor sessions open at once in the engine. */
  editorsPerEngine: number;
  /** Folders bridged at once in the engine. */
  bridgesPerEngine: number;
  /** A local change is applied in transactions of at most this many inserted characters, so each update fits a frame. */
  localEditChars: number;
  /** Drafts kept per project (the oldest past it are dropped, never the newest). */
  draftsPerProject: number;
  /** The document layer's held-update budgets and rebuild strikes, as the engine sets them. */
  held: HeldLimits;
  rebuild: RebuildLimits;
}

export const DOC_SERVICE_LIMITS: DocServiceLimits = {
  updatesPerWindow: 600,
  updateBytesPerWindow: 8 * 1024 * 1024,
  rateWindowMs: 10_000,
  refusalsToDisconnect: 25,
  refusalWindowMs: 60_000,
  openPerProject: 64,
  openPerEngine: 256,
  idleUnloadMs: 60_000,
  assignmentsPerEpoch: 512,
  headerBytes: 1024 * 1024,
  partCachePerPeer: 32 * 1024 * 1024,
  partCacheTotal: 96 * 1024 * 1024,
  partTtlMs: 30_000,
  replyMaxBytes: 32 * 1024 * 1024,
  syncEntries: 500,
  listMax: 2048,
  awarePerSecond: 10,
  awareBytes: 4096,
  requestTimeoutMs: 10_000,
  resendAfterMs: 5_000,
  periodicSyncMs: 5_000,
  listRefreshMs: 15_000,
  tickMs: 200,
  ipcUpdateBytes: 160 * 1024,
  ipcPartBytes: 160 * 1024,
  ipcTextChars: 160 * 1024,
  editorsPerEngine: 64,
  bridgesPerEngine: 16,
  localEditChars: 128 * 1024,
  draftsPerProject: 500,
  held: HELD_LIMITS,
  rebuild: REBUILD_LIMITS,
};
