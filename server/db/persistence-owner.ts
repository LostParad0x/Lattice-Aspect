import fs from 'node:fs';
import path from 'node:path';
import { spawnDbWorker } from './db-worker.js';
import type { ConversationShadowSnapshot } from '../../shared/native-architecture-contracts.js';
import { redactSecrets } from '../agents/redact.js';
import { RoomsShadowAdapter, type RoomsShadowStats } from '../orchestration/rooms-shadow-adapter.js';
import {
  compareRoomsWithShadow,
  prepareRoomsShadowBackupAsync,
  type LegacyRoomsStateLike,
  type RoomsShadowComparisonReport,
} from '../orchestration/rooms-sqlite.js';
import {
  LATTICE_STORE,
  latticeSchemaMarkerPath,
  latticeSchemaTooNew,
  readLatticeSchemaMarker,
} from './data-schema.js';
import {
  codedError,
  LatticeDb,
  type LatticeCheckpointMode,
  type LatticeCheckpointResult,
} from './lattice-db.js';
import {
  acquireOsWriterLock,
  WriterLockError,
  type OsWriterLockHandle,
  type ProcessInspector,
  type SyncWriterLockHandle,
} from './writer-lock.js';

const DB_FILE = 'lattice.sqlite';
const WRITER_LOCK_FILE = 'lattice.writer.lock';

interface StartingPersistenceOwnerEntry {
  readonly dataDir: string;
  readonly options: LatticePersistenceOwnerOptions;
  syncLock?: SyncWriterLockHandle;
  db?: LatticeDb;
}

const activeOwnersByDataDir = new Map<string, LatticePersistenceOwner>();
const startingOwnersByDataDir = new Map<string, StartingPersistenceOwnerEntry>();

function normalizeOwnerDir(dataDir: string): string {
  const resolved = path.resolve(dataDir);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * Returns the open `LatticePersistenceOwner` for `dataDir` in this process, if any.
 * Used by `SqliteRoomStorage` so saves during startup never collide with the single writer lock.
 */
export function getOpenPersistenceOwner(dataDir: string): LatticePersistenceOwner | undefined {
  const owner = activeOwnersByDataDir.get(normalizeOwnerDir(dataDir));
  return owner?.isOpen ? owner : undefined;
}

/**
 * Returns the shared `LatticeDb` handle for `dataDir` in this process — either from an already-open
 * `LatticePersistenceOwner` OR from an in-flight `LatticePersistenceOwner.open(dataDir)` that has
 * already acquired the process-exclusive `lattice.writer.lock` and is finishing async OS pipe/socket
 * startup. Eliminates the `WRITER_LOCKED` race when synchronous room saves run during owner startup.
 */
export function getOpenOrStartingPersistenceDb(dataDir: string): LatticeDb | undefined {
  const key = normalizeOwnerDir(dataDir);
  const owner = activeOwnersByDataDir.get(key);
  if (owner?.isOpen) {
    return owner.db;
  }
  const starting = startingOwnersByDataDir.get(key);
  if (!starting) return undefined;
  if (starting.db) return starting.db;
  if (!starting.syncLock) return undefined;
  const db = LatticeDb.open(starting.dataDir, {
    syncLockHandle: starting.syncLock,
    onTransactionComplete: starting.options.onTransactionComplete,
    onBeforeMigrationCommit: starting.options.onBeforeMigrationCommit,
    now: starting.options.now,
    inspector: starting.options.inspector,
  });
  starting.db = db;
  return db;
}

export interface RoomsShadowDriftSummary {
  readonly checked: boolean;
  readonly equivalent: boolean;
  readonly checkedAt?: string;
  readonly ageMs?: number;
  readonly checkCount: number;
  readonly driftCount: number;
  readonly missingRooms: number;
  readonly extraRooms: number;
  readonly missingMessages: number;
  readonly extraMessages: number;
  readonly mismatchedMessages: number;
  readonly lastError?: string;
}

export interface RoomsComparisonScheduleOptions {
  readonly getSnapshot: () => ConversationShadowSnapshot | LegacyRoomsStateLike;
  readonly intervalMs?: number;
  readonly runImmediately?: boolean;
  readonly onSummary?: (summary: RoomsShadowDriftSummary, report?: RoomsShadowComparisonReport) => void;
}

export interface LatticePersistenceOwnerOptions {
  readonly readOnly?: boolean;
  readonly sourcePath?: string;
  readonly now?: () => Date;
  readonly inspector?: ProcessInspector;
  readonly onTransactionComplete?: (durationMs: number) => void;
  readonly onBeforeMigrationCommit?: (version: number) => void;
  readonly onRoomsShadowError?: (errorMessage: string) => void;
  readonly onRoomsDriftSummary?: (summary: RoomsShadowDriftSummary, report?: RoomsShadowComparisonReport) => void;
  readonly beforeRoomsMirror?: (snapshot: ConversationShadowSnapshot) => void;
  readonly onLockLost?: (error: Error) => void;
}

export interface LatticePersistenceOwnerHealth {
  readonly ok: boolean;
  readonly isOpen: boolean;
  readonly schemaVersion: number;
  readonly readOnly: boolean;
  readonly schemaTooNew: boolean;
  readonly ownerMode: 'unified-single-owner';
  readonly activeConsumers: readonly string[];
  readonly roomsShadow: RoomsShadowStats;
  readonly authoritativeStore: 'legacy-json';
}

export interface RoomsMirrorResult {
  readonly mirrored: boolean;
  readonly error?: string;
}

function assertNotNetworkPath(target: string): void {
  if (!target || typeof target !== 'string' || target.includes('\0')) {
    throw codedError('INVALID_PATH', 'LatticePersistenceOwner requires a non-empty local directory path');
  }
  if (target.startsWith('\\\\') || target.startsWith('//') || !path.isAbsolute(target)) {
    throw codedError('INVALID_PATH', `LatticePersistenceOwner requires an absolute local path without UNC or device prefixes: ${target}`);
  }
}

function assertNoSymlinkOrHardlinkFile(filePath: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(filePath);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined;
    if (code === 'ENOENT') return;
    throw codedError('UNSAFE_FILE', `Unable to inspect Lattice database file: ${filePath}`, error);
  }
  if (st.isSymbolicLink() || !st.isFile() || st.nlink > 1) {
    throw codedError('UNSAFE_FILE', `Refusing symlinked, non-regular, or hardlinked Lattice file: ${filePath}`);
  }
}

function assertSafeDirectory(dirPath: string): void {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dirPath);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined;
    if (code === 'ENOENT') return;
    throw codedError('UNSAFE_FILE', `Unable to inspect Lattice directory: ${dirPath}`, error);
  }
  if (st.isSymbolicLink() || !st.isDirectory()) {
    throw codedError('UNSAFE_FILE', `Refusing symlinked or non-directory path: ${dirPath}`);
  }
  const real = fs.realpathSync(dirPath);
  if (real.startsWith('\\\\') || real.startsWith('//')) {
    throw codedError('INVALID_PATH', `Refusing network-backed Lattice directory: ${dirPath}`);
  }
}

function assertSafeStorageLayout(dataDir: string): { latticeDir: string; dbPath: string; lockPath: string } {
  assertNotNetworkPath(dataDir);
  assertSafeDirectory(dataDir);

  const latticeDir = path.join(dataDir, LATTICE_STORE);
  assertSafeDirectory(latticeDir);

  const dbPath = path.join(latticeDir, DB_FILE);
  const lockPath = path.join(latticeDir, WRITER_LOCK_FILE);
  assertNoSymlinkOrHardlinkFile(dbPath);
  assertNoSymlinkOrHardlinkFile(`${dbPath}-wal`);
  assertNoSymlinkOrHardlinkFile(`${dbPath}-shm`);
  assertNoSymlinkOrHardlinkFile(latticeSchemaMarkerPath(dataDir));
  assertNoSymlinkOrHardlinkFile(lockPath);

  return { latticeDir, dbPath, lockPath };
}

/**
 * Unified single-owner SQLite persistence coordinator for Lattice Aspect (`Act-B`).
 *
 * Eliminates the `WRITER_LOCKED` collision between the `shadowDb` worker and Tracks C–F by holding
 * one unified cross-process writer lock (canonical `lattice.writer.lock` + OS named pipe / POSIX UDS
 * via `acquireOsWriterLock`) over a single shared `LatticeDb` handle.
 *
 * Invariants:
 * - Strictly non-authoritative: `authoritativeStore` is always `'legacy-json'` and `ignoredByOlder`
 *   remains `true` (never calls `markSqliteOnlyFeatureWritten`).
 * - Blocks external `LatticePersistenceOwner.open`, direct `LatticeDb.open`, and worker `LatticeDbClient.open`
 *   deterministically with `WRITER_LOCKED` while open in writable mode.
 * - Fails closed without holding writer locks when `readOnly: true` or when the stored schema is newer
 *   than this build supports (`schemaTooNew: true`).
 */
export class LatticePersistenceOwner {
  readonly db: LatticeDb;
  readonly dataDir: string;
  readonly authoritativeStore = 'legacy-json' as const;
  readonly roomsShadow: RoomsShadowAdapter;

  private osLock: OsWriterLockHandle | undefined;
  private backupTimer?: NodeJS.Timeout;
  private backupWorker?: ReturnType<typeof spawnDbWorker>;
  private readonly consumers = new Set<string>();
  private readonly now: () => Date;
  private readonly onLockLost?: (error: Error) => void;
  private readonly driftListeners = new Set<(summary: RoomsShadowDriftSummary, report?: RoomsShadowComparisonReport) => void>();
  private comparisonTimer: NodeJS.Timeout | undefined;
  private shadowBackupCancelled = false;
  private shadowBackupPromise: Promise<string | undefined> | undefined;
  private lastDriftSummary: RoomsShadowDriftSummary = {
    checked: false,
    equivalent: true,
    checkCount: 0,
    driftCount: 0,
    missingRooms: 0,
    extraRooms: 0,
    missingMessages: 0,
    extraMessages: 0,
    mismatchedMessages: 0,
  };
  private closed = false;
  private lockLost = false;
  private closePromise: Promise<void> | undefined;

  private constructor(
    db: LatticeDb,
    osLock: OsWriterLockHandle | undefined,
    options: LatticePersistenceOwnerOptions,
  ) {
    this.db = db;
    this.dataDir = db.dataDir;
    this.osLock = osLock;
    this.now = options.now ?? (() => new Date());
    this.onLockLost = options.onLockLost;
    if (options.onRoomsDriftSummary) {
      this.driftListeners.add(options.onRoomsDriftSummary);
    }
    this.roomsShadow = new RoomsShadowAdapter({
      db: () => (this.closed || this.lockLost ? undefined : this.db),
      sourcePath: options.sourcePath,
      now: this.now,
      onError: options.onRoomsShadowError,
      beforeMirror: options.beforeRoomsMirror,
    });
    if (osLock && !db.readOnly) this.scheduleBackup(5_000);
  }

  private scheduleBackup(delay: number): void {
    if (this.closed || this.lockLost) return;
    const retry = () => {
      if (this.closed) return;
      console.warn('[lattice] Could not verify a regular SQLite backup. Retrying in 15 minutes.');
      this.scheduleBackup(15 * 60_000);
    };
    this.backupTimer = setTimeout(() => {
      if (this.closed || this.lockLost) return;
      try {
        const worker = this.backupWorker = spawnDbWorker('backup-worker', this.dataDir);
        let due = 0;
        worker.once('message', (when: number) => { due = when; });
        worker.once('error', () => { /* exit reports the failure without logging file paths */ });
        worker.once('exit', code => {
          this.backupWorker = undefined;
          if (code || !due) retry();
          else this.scheduleBackup(Math.max(1_000, due - Date.now()));
        });
        worker.unref();
      } catch { retry(); }
    }, delay);
    this.backupTimer.unref();
  }

  static async open(dataDir: string, options: LatticePersistenceOwnerOptions = {}): Promise<LatticePersistenceOwner> {
    const { dbPath } = assertSafeStorageLayout(dataDir);
    const existingMarker = readLatticeSchemaMarker(dataDir);
    const markerTooNew = existingMarker ? latticeSchemaTooNew(existingMarker) : false;

    if (Boolean(options.readOnly) || markerTooNew) {
      const roDb = LatticeDb.open(dataDir, {
        readOnly: true,
        now: options.now,
        inspector: options.inspector,
      });
      return new LatticePersistenceOwner(roDb, undefined, options);
    }

    const ownerKey = normalizeOwnerDir(dataDir);
    const startingEntry: StartingPersistenceOwnerEntry = { dataDir, options };
    let registeredStarting = false;
    let ownerRef: LatticePersistenceOwner | undefined;
    let preConstructLockLostError: Error | undefined;
    let osLock: OsWriterLockHandle | undefined;
    try {
      // `acquireOsWriterLock` acquires the canonical `lattice.writer.lock` sync file lock FIRST
      // and binds the OS Named Pipe / POSIX UDS second, giving atomic cross-process exclusion
      // against external `LatticePersistenceOwner`, direct `LatticeDb.open`, and worker `LatticeDbClient.open`.
      osLock = await acquireOsWriterLock(dbPath, {
        now: options.now,
        inspector: options.inspector,
        onSyncLockAcquired: (syncLock) => {
          startingEntry.syncLock = syncLock;
          startingOwnersByDataDir.set(ownerKey, startingEntry);
          registeredStarting = true;
        },
        onLost: (err) => {
          if (ownerRef) {
            ownerRef.handleLockLost(err);
          } else {
            preConstructLockLostError = err;
          }
        },
      });
    } catch (error) {
      if (registeredStarting && startingOwnersByDataDir.get(ownerKey) === startingEntry) {
        startingOwnersByDataDir.delete(ownerKey);
      }
      if (startingEntry.db) {
        try { startingEntry.db.close(); } catch {}
        startingEntry.db = undefined;
      }
      if (error instanceof WriterLockError) {
        throw codedError(error.code, error.message, error);
      }
      throw error;
    }

    try {
      const db = startingEntry.db ?? LatticeDb.open(dataDir, {
        osLockHandle: osLock,
        onTransactionComplete: options.onTransactionComplete,
        onBeforeMigrationCommit: options.onBeforeMigrationCommit,
        now: options.now,
        inspector: options.inspector,
      });
      startingEntry.db = db;

      // If SQLite itself has a newer `user_version` (even when `schema.json` was older or missing),
      // `LatticeDb.open` falls back to read-only (`schemaTooNew: true`). Release the writer lock so
      // a read-only owner never holds exclusive writer locks.
      if (db.readOnly || db.schemaTooNew) {
        const lockToRelease = osLock;
        osLock = undefined;
        try {
          await lockToRelease.release();
        } catch (releaseErr) {
          try { db.close(); } catch {}
          throw releaseErr;
        }
        if (startingOwnersByDataDir.get(ownerKey) === startingEntry) {
          startingOwnersByDataDir.delete(ownerKey);
        }
        return new LatticePersistenceOwner(db, undefined, options);
      }

      if (preConstructLockLostError) {
        try { db.close(); } catch {}
        throw codedError('WRITER_LOCKED', preConstructLockLostError.message, preConstructLockLostError);
      }

      ownerRef = new LatticePersistenceOwner(db, osLock, options);
      activeOwnersByDataDir.set(normalizeOwnerDir(ownerRef.dataDir), ownerRef);
      if (startingOwnersByDataDir.get(ownerKey) === startingEntry) {
        startingOwnersByDataDir.delete(ownerKey);
      }
      return ownerRef;
    } catch (error) {
      if (startingOwnersByDataDir.get(ownerKey) === startingEntry) {
        startingOwnersByDataDir.delete(ownerKey);
      }
      if (startingEntry.db && (!ownerRef || startingEntry.db !== ownerRef.db)) {
        try { startingEntry.db.close(); } catch {}
        startingEntry.db = undefined;
      }
      if (osLock) {
        try {
          await osLock.release();
        } catch {}
      }
      throw error;
    }
  }

  get isOpen(): boolean {
    return !this.closed && !this.lockLost;
  }

  get readOnly(): boolean {
    return this.db.readOnly;
  }

  get schemaTooNew(): boolean {
    return this.db.schemaTooNew;
  }

  get schemaVersion(): number {
    return this.db.schemaVersion;
  }

  get lockEndpoint(): string | undefined {
    return this.osLock?.endpoint;
  }

  get firstCopyBackupPath(): string | undefined {
    return this.roomsShadow.firstCopyBackupPath;
  }

  get isRoomsComparisonScheduled(): boolean {
    return this.comparisonTimer !== undefined;
  }

  registerConsumer(name: string): void {
    const trimmed = name.trim();
    if (!trimmed) {
      throw new Error('Persistence consumer name must be non-empty');
    }
    this.consumers.add(trimmed);
  }

  unregisterConsumer(name: string): void {
    const trimmed = name.trim();
    if (!trimmed) return;
    this.consumers.delete(trimmed);
  }

  activeConsumers(): readonly string[] {
    return [...this.consumers].sort((a, b) => a.localeCompare(b));
  }

  mirrorRooms(snapshot: ConversationShadowSnapshot): RoomsMirrorResult {
    if (this.closed || this.lockLost) {
      return { mirrored: false, error: 'LatticePersistenceOwner is closed' };
    }
    try {
      return this.roomsShadow.mirrorState(snapshot);
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      return { mirrored: false, error: redactSecrets(raw).slice(0, 500) };
    }
  }

  compareRooms(snapshot: ConversationShadowSnapshot | LegacyRoomsStateLike): RoomsShadowComparisonReport {
    if (this.closed || this.lockLost) {
      throw codedError('CLOSED', 'LatticePersistenceOwner is closed');
    }
    return compareRoomsWithShadow(this.db, snapshot);
  }

  /** Subscribes to structured rooms JSON-vs-SQLite drift summaries for System reporting. */
  onRoomsDriftSummary(
    listener: (summary: RoomsShadowDriftSummary, report?: RoomsShadowComparisonReport) => void,
  ): () => void {
    this.driftListeners.add(listener);
    return () => {
      this.driftListeners.delete(listener);
    };
  }

  /** Returns the latest sanitized rooms drift summary (zero message bodies, zero secrets; pure arithmetic ageMs). */
  getRoomsDriftSummary(): RoomsShadowDriftSummary {
    const parsedCheckedAt = this.lastDriftSummary.checkedAt ? Date.parse(this.lastDriftSummary.checkedAt) : Number.NaN;
    const ageMs = Number.isFinite(parsedCheckedAt) ? Math.max(0, this.now().getTime() - parsedCheckedAt) : undefined;
    return {
      ...this.lastDriftSummary,
      ...(ageMs !== undefined ? { ageMs } : {}),
    };
  }

  /**
   * Schedules the one-time WAL-safe rooms shadow backup strictly off the room-save path via a yielded async step
   * (`node:sqlite` `backup()`). Cancelled cleanly on `close()` / `handleLockLost()`.
   */
  scheduleRoomsShadowBackup(options?: { readonly skipRoomsJson?: boolean }): Promise<string | undefined> {
    if (this.closed || this.lockLost || this.db.readOnly || this.db.schemaTooNew) {
      return Promise.resolve(undefined);
    }
    if (this.shadowBackupPromise) {
      return this.shadowBackupPromise;
    }
    this.shadowBackupCancelled = false;
    const work = prepareRoomsShadowBackupAsync(this.db, {
      now: this.now,
      skipRoomsJson: options?.skipRoomsJson,
      isCancelled: () => this.shadowBackupCancelled || this.closed || this.lockLost,
    }).catch((error) => {
      console.warn(`[rooms-shadow] pre-first-copy SQLite backup skipped: ${(error as Error).message}`);
      return undefined;
    });
    this.shadowBackupPromise = work;
    return work;
  }

  /** Executes `compareRooms` safely, updates structured drift telemetry, and notifies System listeners. */
  runRoomsComparisonNow(snapshot: ConversationShadowSnapshot | LegacyRoomsStateLike): RoomsShadowDriftSummary {
    const checkedAt = this.now().toISOString();
    if (this.closed || this.lockLost) {
      const next: RoomsShadowDriftSummary = {
        ...this.lastDriftSummary,
        checkedAt,
        lastError: 'LatticePersistenceOwner is closed',
      };
      this.lastDriftSummary = next;
      return { ...next };
    }
    try {
      const report = this.compareRooms(snapshot);
      const next: RoomsShadowDriftSummary = {
        checked: true,
        equivalent: report.equivalent,
        checkedAt,
        checkCount: this.lastDriftSummary.checkCount + 1,
        driftCount: this.lastDriftSummary.driftCount + (report.equivalent ? 0 : 1),
        missingRooms: report.missingInShadowRooms.length,
        extraRooms: report.extraInShadowRooms.length,
        missingMessages: report.missingInShadowMessages.length,
        extraMessages: report.extraInShadowMessages.length,
        mismatchedMessages: report.mismatchedMessages.length,
      };
      this.lastDriftSummary = next;
      this.emitRoomsDriftSummary(next, report);
      return { ...next };
    } catch (error) {
      const raw = error instanceof Error ? error.message : String(error);
      const safeError = redactSecrets(raw).slice(0, 500);
      const next: RoomsShadowDriftSummary = {
        ...this.lastDriftSummary,
        checked: true,
        equivalent: false,
        checkedAt,
        checkCount: this.lastDriftSummary.checkCount + 1,
        driftCount: this.lastDriftSummary.driftCount + 1,
        lastError: safeError,
      };
      this.lastDriftSummary = next;
      this.emitRoomsDriftSummary(next);
      return { ...next };
    }
  }

  /**
   * Starts startup + periodic read-only JSON-vs-SQLite rooms drift checks.
   * Cleanly stopped by the returned disposer, `stopRoomsComparisonSchedule()`, and `close()`.
   */
  startRoomsComparisonSchedule(options: RoomsComparisonScheduleOptions): () => void {
    this.stopRoomsComparisonSchedule();
    const unlisten = options.onSummary ? this.onRoomsDriftSummary(options.onSummary) : undefined;
    const runOnce = () => {
      if (this.closed || this.lockLost) {
        this.stopRoomsComparisonSchedule();
        return;
      }
      try {
        const snapshot = options.getSnapshot();
        this.runRoomsComparisonNow(snapshot);
      } catch (error) {
        const raw = error instanceof Error ? error.message : String(error);
        const safeError = redactSecrets(raw).slice(0, 500);
        const next: RoomsShadowDriftSummary = {
          ...this.lastDriftSummary,
          checked: true,
          equivalent: false,
          checkedAt: this.now().toISOString(),
          checkCount: this.lastDriftSummary.checkCount + 1,
          driftCount: this.lastDriftSummary.driftCount + 1,
          lastError: safeError,
        };
        this.lastDriftSummary = next;
        this.emitRoomsDriftSummary(next);
      }
    };

    if (options.runImmediately !== false) {
      runOnce();
    }

    const intervalMs = Math.max(25, Math.floor(options.intervalMs ?? 60_000));
    if (!this.closed && !this.lockLost) {
      this.comparisonTimer = setInterval(runOnce, intervalMs);
      this.comparisonTimer.unref?.();
    }

    return () => {
      this.stopRoomsComparisonSchedule();
      unlisten?.();
    };
  }

  /** Stops the periodic rooms drift comparison timer if active. */
  stopRoomsComparisonSchedule(): void {
    if (this.comparisonTimer !== undefined) {
      clearInterval(this.comparisonTimer);
      this.comparisonTimer = undefined;
    }
  }

  private emitRoomsDriftSummary(summary: RoomsShadowDriftSummary, report?: RoomsShadowComparisonReport): void {
    const snapshot = { ...summary };
    for (const listener of [...this.driftListeners]) {
      try {
        listener(snapshot, report);
      } catch {
        // Observer errors must never interrupt persistence or room checks.
      }
    }
  }

  health(): LatticePersistenceOwnerHealth {
    const open = this.isOpen;
    return {
      ok: open && !this.db.schemaTooNew,
      isOpen: open,
      schemaVersion: this.db.schemaVersion,
      readOnly: this.db.readOnly,
      schemaTooNew: this.db.schemaTooNew,
      ownerMode: 'unified-single-owner',
      activeConsumers: this.activeConsumers(),
      roomsShadow: this.roomsShadow.getStats(),
      authoritativeStore: 'legacy-json',
    };
  }

  checkpoint(mode?: LatticeCheckpointMode): LatticeCheckpointResult {
    if (this.closed || this.lockLost) {
      throw codedError('CLOSED', 'LatticePersistenceOwner is closed');
    }
    return this.db.checkpoint(mode);
  }

  async close(): Promise<void> {
    if (this.closePromise) {
      return this.closePromise;
    }
    this.closed = true;
    this.shadowBackupCancelled = true;
    const ownerKey = normalizeOwnerDir(this.dataDir);
    if (activeOwnersByDataDir.get(ownerKey) === this) {
      activeOwnersByDataDir.delete(ownerKey);
    }
    this.stopRoomsComparisonSchedule();
    this.driftListeners.clear();
    this.consumers.clear();
    const lock = this.osLock;
    this.osLock = undefined;
    const pendingBackup = this.shadowBackupPromise;
    clearTimeout(this.backupTimer);

    this.closePromise = (async () => {
      await this.backupWorker?.terminate().catch(() => undefined);
      if (pendingBackup) {
        await pendingBackup.catch(() => undefined);
      }
      try {
        this.db.close();
      } finally {
        if (lock) {
          await lock.release();
        }
      }
    })();

    return this.closePromise;
  }

  private handleLockLost(error: Error): void {
    if (this.closed || this.lockLost) return;
    this.lockLost = true;
    this.closed = true;
    clearTimeout(this.backupTimer);
    void this.backupWorker?.terminate().catch(() => undefined);
    this.shadowBackupCancelled = true;
    const ownerKey = normalizeOwnerDir(this.dataDir);
    if (activeOwnersByDataDir.get(ownerKey) === this) {
      activeOwnersByDataDir.delete(ownerKey);
    }
    this.stopRoomsComparisonSchedule();
    this.driftListeners.clear();
    this.osLock = undefined;
    this.consumers.clear();
    try {
      this.db.close();
    } catch {
      // Best-effort close on unexpected lock loss so subsequent writes fail closed.
    }
    if (this.onLockLost) {
      try {
        this.onLockLost(error);
      } catch {
        // Never allow listener errors to escape OS socket event callbacks.
      }
    }
  }
}
