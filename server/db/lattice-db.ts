import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { DatabaseSync } from 'node:sqlite';
import { finishUndoDiscards } from './undo-discard.js';
import { clearAbandonedBackups, takeLatticeBackup } from './lattice-backups.js';
import {
  LATTICE_AUTHORITY_MIN_READER,
  LATTICE_MIN_READER,
  LATTICE_SCHEMA_VERSION,
  LATTICE_STORE,
  formatOlderBuildCutoverRefusalMessage,
  latticeSchemaMarker,
  latticeSchemaMarkerPath,
  latticeSchemaTooNew,
  markSqliteOnlyFeatureWritten,
  optionalMigrationTransitionPath,
  readAgentsAuthorityMarker,
  readLatticeSchemaMarker,
  readOptionalMigrationTransition,
  removeOptionalMigrationTransition,
  requiredMinReaderForFeatures,
  restoreLatticeSchemaCompatibilityMarker,
  writeLatticeSchemaMarker,
  writeOptionalMigrationTransition,
  type LatticeSchemaMarker,
} from './data-schema.js';
import {
  LATTICE_OPTIONAL_MIGRATIONS,
  applyOptionalLatticeMigration,
  inspectOptionalMigrationState,
  requiredOptionalMigrationVersionForFeature,
  runLatticeMigrations,
  type ApplyOptionalMigrationResult,
} from './migrations/index.js';
import {
  acquireSyncWriterLock,
  isValidActiveOsWriterLock,
  isValidActiveSyncWriterLock,
  WriterLockError,
  type OsWriterLockHandle,
  type ProcessInspector,
  type SyncWriterLockHandle,
} from './writer-lock.js';

export type LatticeDbErrorCode =
  | 'INVALID_PATH'
  | 'UNSAFE_FILE'
  | 'SCHEMA_TOO_NEW'
  | 'WRITER_LOCKED'
  | 'LOCK_INSPECT_FAILED'
  | 'READ_ONLY'
  | 'MIGRATION_FAILED'
  | 'MIGRATION_RECOVERY_REQUIRED'
  | 'CLOSED';

export type LatticeCheckpointMode = 'PASSIVE' | 'FULL' | 'RESTART' | 'TRUNCATE';

export interface LatticeCheckpointResult {
  readonly busy: number;
  readonly log: number;
  readonly checkpointed: number;
}

export interface LatticeDbOpenOptions {
  readonly readOnly?: boolean;
  /** Unforgeable handle returned by `acquireOsWriterLock(dbPath)` for the dedicated DB worker. */
  readonly osLockHandle?: OsWriterLockHandle;
  /** Internal unforgeable handle for an in-process `LatticePersistenceOwner.open` awaiting OS lock bind. */
  readonly syncLockHandle?: SyncWriterLockHandle;
  readonly onTransactionComplete?: (durationMs: number) => void;
  readonly onBeforeMigrationCommit?: (version: number) => void;
  readonly now?: () => Date;
  readonly inspector?: ProcessInspector;
}

const DB_FILE = 'lattice.sqlite';
const WRITER_LOCK_FILE = 'lattice.writer.lock';
const SQLITE_ONLY_FEATURES_META_KEY = 'sqlite_only_features';

/**
 * SQLite-only tables whose presence of any row requires raising `minReader` and flipping `ignoredByOlder: false`
 * on open (backfilling existing v2 DBs created before A2's `minReader: 5` downgrade enforcement).
 * Shadow-only tables (`agents`, `execution_sessions`, `conversations`, `messages`, `room_shadow_meta`, etc.)
 * are intentionally omitted so shadow-only DBs remain safely rollable-back.
 */
const SQLITE_ONLY_TABLE_FEATURES: ReadonlyArray<readonly [table: string, feature: string]> = [
  ['diff_annotations', 'revision_annotations'],
  ['worktree_pool_entries', 'worktree_pool'],
  ['runs', 'orchestration_v2'],
  ['tasks', 'orchestration_v2'],
  ['dispatches', 'orchestration_v2'],
  ['decisions', 'orchestration_v2'],
  ['reviews', 'orchestration_v2'],
  ['review_findings', 'orchestration_v2'],
  ['mailbox', 'orchestration_v2'],
  ['mailbox_messages', 'orchestration_v2'],
  ['host_pairings', 'headless_host'],
  ['host_session_tokens', 'headless_host'],
  ['paired_devices', 'headless_host'],
  ['compute_allocations', 'compute_allocations'],
  ['compute_allocation_events', 'compute_allocations'],
];

function detectExistingSqliteOnlyFeatures(db: DatabaseSync): string[] {
  const existingTables = new Set(
    (db.prepare("SELECT name FROM sqlite_master WHERE type = 'table'").all() as Array<{ name: string }>).map((r) => r.name),
  );
  const detected = new Set<string>();
  for (const [table, feature] of SQLITE_ONLY_TABLE_FEATURES) {
    if (!existingTables.has(table) || detected.has(feature)) continue;
    const row = db.prepare(`SELECT 1 AS present FROM "${table}" LIMIT 1`).get() as { present?: number } | undefined;
    if (row?.present === 1) {
      detected.add(feature);
    }
  }
  if (existingTables.has('metadata')) {
    const authRow = db.prepare("SELECT value FROM metadata WHERE key = 'rooms_sqlite_authoritative'").get() as { value?: unknown } | undefined;
    if (authRow?.value === '1') {
      detected.add('rooms_sqlite');
    }
    const agentsAuthRow = db.prepare("SELECT value FROM metadata WHERE key = 'agents_sqlite_authoritative'").get() as { value?: unknown } | undefined;
    if (agentsAuthRow?.value === '1') {
      detected.add('agents_sqlite');
    }
  }
  if (existingTables.has('schema_migrations')) {
    const provRow = db.prepare('SELECT 1 AS present FROM schema_migrations WHERE version = 7 LIMIT 1').get() as { present?: number } | undefined;
    if (provRow?.present === 1) {
      detected.add('revision_annotation_provenance');
    }
  }
  return [...detected];
}

export class LatticeDbError extends Error {
  readonly code: LatticeDbErrorCode;

  constructor(code: LatticeDbErrorCode, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'LatticeDbError';
    this.code = code;
  }
}

export function codedError(code: LatticeDbErrorCode, message: string, cause?: unknown): LatticeDbError {
  return new LatticeDbError(code, message, cause);
}

function assertNotNetworkPath(target: string): void {
  if (!target || typeof target !== 'string' || target.includes('\0')) {
    throw codedError('INVALID_PATH', 'LatticeDb requires a non-empty local directory path');
  }
  if (target.startsWith('\\\\') || target.startsWith('//') || !path.isAbsolute(target)) {
    throw codedError('INVALID_PATH', `LatticeDb requires an absolute local path without UNC or device prefixes: ${target}`);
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
  assertNoSymlinkOrHardlinkFile(`${dbPath}-journal`);
  if (fs.lstatSync(path.join(latticeDir, 'restore.pending'), { throwIfNoEntry: false })) {
    throw codedError('MIGRATION_RECOVERY_REQUIRED', 'An interrupted restore needs recovery before the database can open. Use Backups and restore in the desktop app.');
  }
  assertNoSymlinkOrHardlinkFile(latticeSchemaMarkerPath(dataDir));
  assertNoSymlinkOrHardlinkFile(optionalMigrationTransitionPath(dataDir));
  assertNoSymlinkOrHardlinkFile(lockPath);

  return { latticeDir, dbPath, lockPath };
}

function probeExistingUserVersion(dbPath: string): number {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(dbPath);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined;
    if (code === 'ENOENT') return 0;
    throw error;
  }
  if (st.size === 0) return 0;
  const probeDb = new DatabaseSync(dbPath, { readOnly: true });
  try {
    probeDb.exec('PRAGMA busy_timeout = 5000;');
    return Number((probeDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  } finally {
    probeDb.close();
  }
}

function readPersistedSqliteOnlyFeatures(db: DatabaseSync): string[] {
  const row = db.prepare('SELECT value FROM metadata WHERE key = ?').get(SQLITE_ONLY_FEATURES_META_KEY) as { value?: unknown } | undefined;
  if (!row || typeof row.value !== 'string') return [];
  try {
    const parsed: unknown = JSON.parse(row.value);
    if (!Array.isArray(parsed)) return [];
    return [...new Set(parsed.filter((v): v is string => typeof v === 'string' && v.trim().length > 0).map((v) => v.trim()))];
  } catch {
    return [];
  }
}

function readMaxAppliedMigrationVersion(db: DatabaseSync): number {
  const hasTable = db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations' LIMIT 1")
    .get() as { present?: number } | undefined;
  if (hasTable?.present !== 1) return 0;
  const row = db.prepare('SELECT COALESCE(MAX(version), 0) AS max_ver FROM schema_migrations').get() as { max_ver?: number } | undefined;
  return Number(row?.max_ver ?? 0);
}

/**
 * Authoritative local SQLite runtime store for Lattice Aspect (`WP-1`).
 * Enforces single-writer ownership (via external OS lock or hardened sync file lock), WAL + `synchronous = FULL`,
 * forward-only migrations, symlink/hardlink/UNC guards, durable downgrade markers backed by SQLite `metadata`,
 * and read-only refusal when encountering newer schemas.
 */
export class LatticeDb {
  readonly rawDb: DatabaseSync;
  readonly readOnly: boolean;
  readonly schemaTooNew: boolean;
  readonly schemaVersion: number;
  readonly dbPath: string;
  readonly dataDir: string;

  private readonly lockHandle: SyncWriterLockHandle | undefined;
  private readonly now: () => Date;
  private readonly onTransactionComplete?: (durationMs: number) => void;
  private closed = false;
  private txDepth = 0;

  private constructor(params: {
    rawDb: DatabaseSync;
    readOnly: boolean;
    schemaTooNew: boolean;
    schemaVersion: number;
    dbPath: string;
    dataDir: string;
    lockHandle: SyncWriterLockHandle | undefined;
    now: () => Date;
    onTransactionComplete?: (durationMs: number) => void;
  }) {
    this.rawDb = params.rawDb;
    this.readOnly = params.readOnly;
    this.schemaTooNew = params.schemaTooNew;
    this.schemaVersion = params.schemaVersion;
    this.dbPath = params.dbPath;
    this.dataDir = params.dataDir;
    this.lockHandle = params.lockHandle;
    this.now = params.now;
    this.onTransactionComplete = params.onTransactionComplete;
  }

  static open(dataDir: string, options: LatticeDbOpenOptions = {}): LatticeDb {
    const now = options.now ?? (() => new Date());
    const { latticeDir, dbPath, lockPath } = assertSafeStorageLayout(dataDir);

    const existingMarker = readLatticeSchemaMarker(dataDir);
    const markerTooNew = existingMarker ? latticeSchemaTooNew(existingMarker) : false;

    const openReadOnly = (schemaTooNew: boolean): LatticeDb => {
      if (!fs.existsSync(dbPath)) {
        throw codedError(
          schemaTooNew ? 'SCHEMA_TOO_NEW' : 'READ_ONLY',
          schemaTooNew
            ? 'Refusing to initialize a new database when schema marker declares a newer reader version'
            : `Cannot open non-existent Lattice database in read-only mode: ${dbPath}`,
        );
      }
      const roDb = new DatabaseSync(dbPath, { readOnly: true });
      try {
        roDb.exec('PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');
        const userVersion = Number((roDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
        const schemaVersion = userVersion > LATTICE_SCHEMA_VERSION
          ? userVersion
          : Math.max(userVersion, existingMarker?.version ?? 0);
        return new LatticeDb({
          rawDb: roDb,
          readOnly: true,
          schemaTooNew,
          schemaVersion,
          dbPath,
          dataDir,
          lockHandle: undefined,
          now,
        });
      } catch (error) {
        roDb.close();
        throw error;
      }
    };

    if (markerTooNew || Boolean(options.readOnly)) {
      const probedVersion = probeExistingUserVersion(dbPath);
      const dbTooNew = probedVersion > LATTICE_SCHEMA_VERSION;
      return openReadOnly(markerTooNew || dbTooNew);
    }

    // Acquire/validate single-writer exclusion BEFORE probing SQLite so racing writable openers
    // always resolve deterministically with WRITER_LOCKED rather than SQLite database-is-locked errors.
    fs.mkdirSync(latticeDir, { recursive: true });
    let lockHandle: SyncWriterLockHandle | undefined;
    if (options.osLockHandle !== undefined) {
      if (!isValidActiveOsWriterLock(options.osLockHandle, dbPath)) {
        throw codedError('WRITER_LOCKED', `Invalid or inactive OS writer lock handle for ${dbPath}`);
      }
    } else if (options.syncLockHandle !== undefined) {
      if (!isValidActiveSyncWriterLock(options.syncLockHandle, dbPath)) {
        throw codedError('WRITER_LOCKED', `Invalid or inactive sync writer lock handle for ${dbPath}`);
      }
    } else {
      try {
        lockHandle = acquireSyncWriterLock(lockPath, {
          dbPath,
          now,
          inspector: options.inspector,
        });
      } catch (error) {
        if (error instanceof WriterLockError) {
          throw codedError(error.code, error.message, error);
        }
        throw error;
      }
    }

    let probedVersion: number;
    try {
      probedVersion = probeExistingUserVersion(dbPath);
    } catch (error) {
      lockHandle?.release();
      throw error;
    }
    if (probedVersion > LATTICE_SCHEMA_VERSION) {
      lockHandle?.release();
      return openReadOnly(true);
    }

    let rwDb: DatabaseSync | undefined;
    try {
      try { clearAbandonedBackups(dataDir); }
      catch { console.warn('[lattice] Could not remove an unfinished backup. It will be checked again at the next writable open.'); }
      if (options.osLockHandle) {
        try { finishUndoDiscards(dataDir, options.osLockHandle); }
        catch { console.warn('[lattice] Could not check for unfinished undo deletions.'); }
      }
      rwDb = new DatabaseSync(dbPath);
      rwDb.exec('PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL; PRAGMA busy_timeout = 5000; PRAGMA foreign_keys = ON;');

      try {
        // Bootstrap of an empty store has no prior work. For an upgrade, snapshot each committed
        // version separately before the next BEGIN, while the same writer lock is still held.
        const existing = probedVersion > 0 || !!rwDb.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' LIMIT 1").get();
        runLatticeMigrations(rwDb, {
          maxSupportedVersion: LATTICE_SCHEMA_VERSION,
          onBeforeMigrationStart: existing ? version => { takeLatticeBackup(dataDir, version); } : undefined,
          onBeforeMigrationCommit: options.onBeforeMigrationCommit,
          now,
        });
      } catch (error) {
        if (error instanceof LatticeDbError) throw error;
        throw codedError('MIGRATION_FAILED', `LatticeDb migration failed: ${error instanceof Error ? error.message : String(error)}`, error);
      }

      const migratedVersion = Number((rwDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
      const schemaVersion = Math.max(LATTICE_SCHEMA_VERSION, migratedVersion);
      let currentMarker = existingMarker;
      const persistedFeatures = readPersistedSqliteOnlyFeatures(rwDb);
      const detectedFeatures = detectExistingSqliteOnlyFeatures(rwDb);

      // Reconcile durable optional-migration intent journal (`optional-migration-transition.json`)
      // against authoritative SQLite evidence (`schema_migrations`, checksums, DDL columns, `PRAGMA user_version`).
      // NEVER fabricate `PRAGMA user_version = 7` or `metadata(sqlite_only_features)` from an uncommitted
      // `schema.json` marker, and NEVER blindly lower a conservative fence without valid intent evidence.
      const transitionInfo = readOptionalMigrationTransition(dataDir);
      if (transitionInfo.present && (transitionInfo.unreadable || !transitionInfo.record)) {
        throw codedError(
          'MIGRATION_RECOVERY_REQUIRED',
          `Corrupt or unreadable optional migration transition journal (${optionalMigrationTransitionPath(dataDir)}); refusing to modify SQLite or lower schema.json. Inspect in read-only mode or restore from backup.`,
        );
      }
      if (transitionInfo.present && transitionInfo.record) {
        const rec = transitionInfo.record;
        const optState = inspectOptionalMigrationState(rwDb, rec.migrationVersion);
        const mappedVersion = requiredOptionalMigrationVersionForFeature(rec.feature);
        if (!optState.known || (mappedVersion !== undefined && mappedVersion !== rec.migrationVersion)) {
          throw codedError(
            'MIGRATION_RECOVERY_REQUIRED',
            `Optional migration transition journal declares unsupported migration ${rec.migrationVersion} / feature "${rec.feature}"; refusing to modify SQLite or lower schema.json.`,
          );
        }
        if (optState.committed) {
          // Case A: SQLite committed the optional migration; verify checksum & DDL, sync schema.json, remove journal.
          if (!optState.checksumValid || optState.partialSchemaMismatch) {
            throw codedError(
              'MIGRATION_RECOVERY_REQUIRED',
              `Optional migration ${rec.migrationVersion} is recorded in schema_migrations but failed verification (${optState.detail ?? 'checksum mismatch'}); refusing to remove transition journal.`,
            );
          }
          const syncedFeatures = [...new Set([...persistedFeatures, ...detectedFeatures, rec.feature])];
          for (const feature of syncedFeatures) {
            markSqliteOnlyFeatureWritten(dataDir, feature, now());
          }
          removeOptionalMigrationTransition(dataDir);
          currentMarker = readLatticeSchemaMarker(dataDir);
        } else {
          // Case B: Demonstrably uncommitted ONLY when NO schema_migrations row, NO partial DDL artifacts,
          // PRAGMA user_version < migrationVersion, and neither SQLite metadata nor priorMarker claims the feature.
          const priorClaimedFeature = Boolean(rec.priorMarker?.sqliteOnlyFeatures?.includes(rec.feature));
          const demonstrablyUncommitted = !optState.partialSchemaMismatch
            && optState.userVersion < rec.migrationVersion
            && !persistedFeatures.includes(rec.feature)
            && !detectedFeatures.includes(rec.feature)
            && !priorClaimedFeature;
          if (!demonstrablyUncommitted) {
            throw codedError(
              'MIGRATION_RECOVERY_REQUIRED',
              `Interrupted optional migration ${rec.migrationVersion} ("${rec.feature}") is ambiguous (${optState.detail ?? `PRAGMA user_version=${optState.userVersion}`}); refusing to fabricate migration state or lower schema.json.`,
            );
          }
          const priorFeatures = (rec.priorMarker?.sqliteOnlyFeatures ?? []).filter((f) => f !== rec.feature);
          const remainingFeatures = [...new Set([...persistedFeatures, ...detectedFeatures, ...priorFeatures])].filter(
            (f) => f !== rec.feature,
          );
          restoreLatticeSchemaCompatibilityMarker(dataDir, {
            priorMarker: rec.priorMarker,
            removedFeature: rec.feature,
            remainingFeatures,
            minAppliedMigration: readMaxAppliedMigrationVersion(rwDb),
            now: now(),
          });
          removeOptionalMigrationTransition(dataDir);
          currentMarker = readLatticeSchemaMarker(dataDir);
        }
      }

      // Case C: Verify no partial DDL mismatch, no orphan optional-migration feature claims, and no
      // orphan v7+ schema.json fence without committed SQLite evidence. Fail closed!
      for (const optMigration of LATTICE_OPTIONAL_MIGRATIONS) {
        const optState = inspectOptionalMigrationState(rwDb, optMigration.version);
        if (optState.partialSchemaMismatch || (optState.committed && !optState.checksumValid)) {
          throw codedError(
            'MIGRATION_RECOVERY_REQUIRED',
            `Optional migration ${optMigration.version} (${optMigration.name}) is in an inconsistent state (${optState.detail ?? 'checksum mismatch'}); refusing to open read-write.`,
          );
        }
      }
      const markerFeatures = currentMarker?.sqliteOnlyFeatures ?? [];
      for (const claimedFeature of [...new Set([...markerFeatures, ...persistedFeatures])]) {
        const reqOptVer = requiredOptionalMigrationVersionForFeature(claimedFeature);
        if (reqOptVer === undefined) continue;
        const optState = inspectOptionalMigrationState(rwDb, reqOptVer);
        if (!optState.committed || !optState.checksumValid || optState.partialSchemaMismatch) {
          throw codedError(
            'MIGRATION_RECOVERY_REQUIRED',
            `Feature "${claimedFeature}" is declared without committed optional migration ${reqOptVer} in schema_migrations (no transition journal authorizes rollback); refusing to fabricate PRAGMA user_version = ${reqOptVer} or lower schema.json.`,
          );
        }
      }
      const committedSqlFeatures = [...new Set([...persistedFeatures, ...detectedFeatures])];
      const committedSqlRequired = requiredMinReaderForFeatures(committedSqlFeatures);
      const maxAppliedMigration = readMaxAppliedMigrationVersion(rwDb);
      if (
        currentMarker
        && currentMarker.minReader > LATTICE_AUTHORITY_MIN_READER
        && maxAppliedMigration < currentMarker.minReader
        && committedSqlRequired < currentMarker.minReader
        && migratedVersion < currentMarker.minReader
      ) {
        throw codedError(
          'MIGRATION_RECOVERY_REQUIRED',
          `schema.json requires minReader ${currentMarker.minReader} with no committed migration >= ${currentMarker.minReader} and no optional-migration transition journal; refusing to fabricate PRAGMA user_version = ${currentMarker.minReader} or lower schema.json.`,
        );
      }
      if (
        migratedVersion > LATTICE_AUTHORITY_MIN_READER
        && maxAppliedMigration < migratedVersion
        && committedSqlRequired < migratedVersion
      ) {
        throw codedError(
          'MIGRATION_RECOVERY_REQUIRED',
          `SQLite PRAGMA user_version is ${migratedVersion} without committed migration ${migratedVersion} or persisted v${migratedVersion} feature evidence; refusing to open read-write.`,
        );
      }

      // Never blindly promote optional-migration features from schema.json into SQLite; committed optional
      // migrations are already reported authoritatively via `detectExistingSqliteOnlyFeatures(rwDb)`.
      const trustedMarkerFeatures = markerFeatures.filter(
        (f) => requiredOptionalMigrationVersionForFeature(f) === undefined,
      );
      const allFeatures = [...new Set([...persistedFeatures, ...detectedFeatures, ...trustedMarkerFeatures])];

      const instance = new LatticeDb({
        rawDb: rwDb,
        readOnly: false,
        schemaTooNew: false,
        schemaVersion,
        dbPath,
        dataDir,
        lockHandle,
        now,
        onTransactionComplete: options.onTransactionComplete,
      });

      if (allFeatures.length > 0) {
        const requiredMinReader = requiredMinReaderForFeatures(allFeatures);
        const targetUserVersion = requiredMinReader >= LATTICE_AUTHORITY_MIN_READER ? requiredMinReader : 0;
        const markerNeedsUpgrade = !currentMarker
          || currentMarker.ignoredByOlder
          || currentMarker.minReader < requiredMinReader
          || currentMarker.version < requiredMinReader
          || allFeatures.some((f) => !markerFeatures.includes(f));
        const metaNeedsUpgrade = allFeatures.some((f) => !persistedFeatures.includes(f));
        const userVerNeedsUpgrade = targetUserVersion > 0 && migratedVersion < targetUserVersion;
        if (markerNeedsUpgrade) {
          for (const feature of allFeatures) {
            markSqliteOnlyFeatureWritten(dataDir, feature, now());
          }
        }
        if (metaNeedsUpgrade || userVerNeedsUpgrade) {
          instance.transaction((raw) => {
            if (metaNeedsUpgrade) {
              const existing = readPersistedSqliteOnlyFeatures(raw);
              const next = [...new Set([...existing, ...allFeatures])];
              raw.prepare('INSERT OR REPLACE INTO metadata(key, value) VALUES (?, ?)').run(SQLITE_ONLY_FEATURES_META_KEY, JSON.stringify(next));
            }
            if (userVerNeedsUpgrade) {
              const currentUserVersion = Number((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
              if (currentUserVersion < targetUserVersion) {
                raw.exec(`PRAGMA user_version = ${targetUserVersion};`);
              }
            }
          });
        }
      } else if (!currentMarker) {
        writeLatticeSchemaMarker(dataDir, latticeSchemaMarker(now()));
      } else if (currentMarker.version < schemaVersion) {
        writeLatticeSchemaMarker(dataDir, {
          ...currentMarker,
          version: schemaVersion,
          writtenAt: now().toISOString(),
        });
      }

      return instance;
    } catch (error) {
      if (rwDb) {
        try { rwDb.close(); } catch {}
      }
      lockHandle?.release();
      throw error;
    }
  }

  private assertOpen(): void {
    if (this.closed) {
      throw codedError('CLOSED', 'LatticeDb connection is closed');
    }
  }

  private assertWritable(): void {
    this.assertOpen();
    if (this.schemaTooNew) {
      const agentsMarker = readAgentsAuthorityMarker(this.dataDir);
      const msg = agentsMarker?.authoritative
        ? formatOlderBuildCutoverRefusalMessage({
            dataDir: this.dataDir,
            supportedReaderVersion: LATTICE_SCHEMA_VERSION,
            requiredReaderVersion: Math.max(this.schemaVersion, agentsMarker.minReaderVersion),
            cutoverSnapshotPath: agentsMarker.cutoverSnapshotPath,
            cutoverAt: agentsMarker.cutoverAt,
          })
        : `LatticeDb opened read-only because stored schema exceeds supported version ${LATTICE_SCHEMA_VERSION}. Re-open this folder with a newer Lattice Aspect build or export agents via: node scripts/export-agents-json.mjs --data-dir "${this.dataDir}"`;
      throw codedError('SCHEMA_TOO_NEW', msg);
    }
    if (this.readOnly) {
      throw codedError('READ_ONLY', 'LatticeDb connection is read-only');
    }
  }

  transaction<T>(fn: (db: DatabaseSync) => T): T {
    this.assertWritable();
    const nested = this.txDepth > 0;
    const savepoint = `lattice_sp_${this.txDepth}`;
    const startedAt = nested ? 0 : performance.now();

    if (nested) {
      this.rawDb.exec(`SAVEPOINT ${savepoint}`);
    } else {
      this.rawDb.exec('BEGIN IMMEDIATE');
    }
    this.txDepth += 1;

    try {
      const value = fn(this.rawDb);
      if (nested) {
        this.rawDb.exec(`RELEASE SAVEPOINT ${savepoint}`);
      } else {
        this.rawDb.exec('COMMIT');
      }
      return value;
    } catch (error) {
      try {
        if (nested) {
          this.rawDb.exec(`ROLLBACK TO SAVEPOINT ${savepoint}; RELEASE SAVEPOINT ${savepoint};`);
        } else {
          this.rawDb.exec('ROLLBACK');
        }
      } catch {
        // Best-effort rollback if SQLite already rolled back the active transaction.
      }
      throw error;
    } finally {
      this.txDepth -= 1;
      if (!nested && this.onTransactionComplete) {
        this.onTransactionComplete(Math.max(0, performance.now() - startedAt));
      }
    }
  }

  checkpoint(mode: LatticeCheckpointMode = 'PASSIVE'): LatticeCheckpointResult {
    this.assertWritable();
    const row = this.rawDb.prepare(`PRAGMA wal_checkpoint(${mode})`).get() as { busy: number; log: number; checkpointed: number };
    return {
      busy: Number(row.busy),
      log: Number(row.log),
      checkpointed: Number(row.checkpointed),
    };
  }

  applyOptionalMigration(
    version: number,
    options: {
      readonly feature?: string;
      readonly onBeforeMigrationCommit?: (version: number) => void;
    } = {},
  ): ApplyOptionalMigrationResult {
    this.assertWritable();
    const trimmedFeature = options.feature !== undefined ? options.feature.trim() : undefined;
    if (options.feature !== undefined && !trimmedFeature) {
      throw new Error('SQLite-only feature name must be non-empty');
    }

    const snapshot = () => {
      const state = inspectOptionalMigrationState(this.rawDb, version);
      if (state.known && !state.committed) takeLatticeBackup(this.dataDir, version);
    };
    if (!trimmedFeature) {
      try {
        snapshot();
        if (this.txDepth > 0) {
          return this.transaction((raw) => applyOptionalLatticeMigration(raw, version, {
            inTransaction: true,
            now: this.now,
            ...(options.onBeforeMigrationCommit ? { onBeforeMigrationCommit: options.onBeforeMigrationCommit } : {}),
          }));
        }
        return applyOptionalLatticeMigration(this.rawDb, version, {
          now: this.now,
          ...(options.onBeforeMigrationCommit ? { onBeforeMigrationCommit: options.onBeforeMigrationCommit } : {}),
        });
      } catch (error) {
        if (error instanceof LatticeDbError) throw error;
        throw codedError(
          'MIGRATION_FAILED',
          `LatticeDb optional migration ${version} failed: ${error instanceof Error ? error.message : String(error)}`,
          error,
        );
      }
    }

    // Snapshot pre-migration compatibility boundary BEFORE touching disk or SQLite.
    const priorMarker = readLatticeSchemaMarker(this.dataDir) ?? null;
    const priorUserVersion = Number((this.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    const mappedVersion = requiredOptionalMigrationVersionForFeature(trimmedFeature);
    if (mappedVersion !== undefined && mappedVersion !== version) {
      throw codedError(
        'MIGRATION_FAILED',
        `Feature "${trimmedFeature}" requires optional migration ${mappedVersion}, not ${version}`,
      );
    }

    snapshot();
    // Step 1: Write durable intent journal BEFORE raising schema.json or opening the SQLite transaction,
    // so an abrupt process kill leaves deterministic recovery evidence distinguishing intent from commit.
    writeOptionalMigrationTransition(this.dataDir, {
      version: 1,
      migrationVersion: version,
      feature: trimmedFeature,
      state: 'migrating',
      priorMarker,
      priorUserVersion,
      startedAt: this.now().toISOString(),
    });

    // Step 2: Conservatively raise schema.json (minReader >= 7, ignoredByOlder: false) BEFORE committing SQLite DDL.
    markSqliteOnlyFeatureWritten(this.dataDir, trimmedFeature, this.now());

    try {
      const requiredMinReader = requiredMinReaderForFeatures([trimmedFeature]);
      const targetUserVersion = Math.max(
        requiredMinReader >= LATTICE_AUTHORITY_MIN_READER ? requiredMinReader : 0,
        version >= LATTICE_AUTHORITY_MIN_READER ? version : 0,
      );
      // Step 3: Run ONE atomic SQLite BEGIN IMMEDIATE transaction (DDL + schema_migrations checksum +
      // PRAGMA user_version + metadata(sqlite_only_features)).
      const result = this.transaction((raw) => {
        const applied = applyOptionalLatticeMigration(raw, version, {
          inTransaction: true,
          now: this.now,
          ...(options.onBeforeMigrationCommit ? { onBeforeMigrationCommit: options.onBeforeMigrationCommit } : {}),
        });
        const existing = readPersistedSqliteOnlyFeatures(raw);
        if (!existing.includes(trimmedFeature)) {
          const next = [...new Set([...existing, trimmedFeature])];
          raw.prepare('INSERT OR REPLACE INTO metadata(key, value) VALUES (?, ?)').run(
            SQLITE_ONLY_FEATURES_META_KEY,
            JSON.stringify(next),
          );
        }
        if (targetUserVersion > 0) {
          const currentUserVersion = Number((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
          if (currentUserVersion < targetUserVersion) {
            raw.exec(`PRAGMA user_version = ${targetUserVersion};`);
          }
        }
        return applied;
      });
      // Step 4: Remove intent journal AFTER SQLite commit succeeds.
      removeOptionalMigrationTransition(this.dataDir);
      return result;
    } catch (error) {
      // SQLite rolled back cleanly; restore schema.json and remove intent journal ONLY if the optional
      // migration is demonstrably uncommitted in SQLite, NEVER lowering any pre-existing v5/v6/v7 fence.
      try {
        const optStateAfter = inspectOptionalMigrationState(this.rawDb, version);
        const persistedAfter = readPersistedSqliteOnlyFeatures(this.rawDb);
        const detectedAfter = detectExistingSqliteOnlyFeatures(this.rawDb);
        if (optStateAfter.committed && optStateAfter.checksumValid && !optStateAfter.partialSchemaMismatch) {
          removeOptionalMigrationTransition(this.dataDir);
        } else if (
          !optStateAfter.committed
          && !optStateAfter.partialSchemaMismatch
          && optStateAfter.userVersion < version
          && !persistedAfter.includes(trimmedFeature)
          && !detectedAfter.includes(trimmedFeature)
        ) {
          const priorFeatures = (priorMarker?.sqliteOnlyFeatures ?? []).filter((f) => f !== trimmedFeature);
          const remainingFeatures = [...new Set([...persistedAfter, ...detectedAfter, ...priorFeatures])].filter(
            (f) => f !== trimmedFeature,
          );
          restoreLatticeSchemaCompatibilityMarker(this.dataDir, {
            priorMarker,
            removedFeature: trimmedFeature,
            remainingFeatures,
            minAppliedMigration: readMaxAppliedMigrationVersion(this.rawDb),
            now: this.now(),
          });
          removeOptionalMigrationTransition(this.dataDir);
        }
      } catch {
        // Best-effort unwind; retaining conservative schema.json + transition journal enables deterministic recovery on reopen.
      }
      if (error instanceof LatticeDbError) throw error;
      throw codedError(
        'MIGRATION_FAILED',
        `LatticeDb optional migration ${version} failed: ${error instanceof Error ? error.message : String(error)}`,
        error,
      );
    }
  }

  markSqliteOnlyFeature(feature: string): LatticeSchemaMarker {
    this.assertWritable();
    const trimmed = feature.trim();
    if (!trimmed) {
      throw new Error('SQLite-only feature name must be non-empty');
    }
    const requiredOptMigration = requiredOptionalMigrationVersionForFeature(trimmed);
    if (requiredOptMigration !== undefined) {
      const optState = inspectOptionalMigrationState(this.rawDb, requiredOptMigration);
      if (!optState.committed || !optState.checksumValid || optState.partialSchemaMismatch) {
        throw codedError(
          'MIGRATION_FAILED',
          `Cannot mark feature "${trimmed}" before optional migration ${requiredOptMigration} is committed in SQLite`,
        );
      }
    }
    // Ordering invariant: durably flip schema.json BEFORE committing the SQLite metadata/feature write.
    const marker = markSqliteOnlyFeatureWritten(this.dataDir, trimmed, this.now());
    const requiredMinReader = requiredMinReaderForFeatures([trimmed]);
    const targetUserVersion = requiredMinReader >= LATTICE_AUTHORITY_MIN_READER ? requiredMinReader : 0;
    this.transaction((raw) => {
      const existing = readPersistedSqliteOnlyFeatures(raw);
      const next = [...new Set([...existing, trimmed])];
      raw.prepare('INSERT OR REPLACE INTO metadata(key, value) VALUES (?, ?)').run(SQLITE_ONLY_FEATURES_META_KEY, JSON.stringify(next));
      if (targetUserVersion > 0) {
        const currentUserVersion = Number((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
        if (currentUserVersion < targetUserVersion) {
          raw.exec(`PRAGMA user_version = ${targetUserVersion};`);
        }
      }
    });
    return marker;
  }

  /**
   * Safely removes an uncommitted feature from `sqlite_only_features` metadata and restores the
   * pre-transition `schema.json` + `PRAGMA user_version` compatibility boundary ONLY when no
   * remaining active/detected feature (such as `rooms_sqlite`, `agents_sqlite`, or
   * `revision_annotation_provenance`) still requires `>= LATTICE_AUTHORITY_MIN_READER`.
   * Never lowers an active v6/v7 store's compatibility fence.
   */
  restoreSchemaCompatibilityBoundary(options: {
    readonly removedFeature: string;
    readonly priorMarker?: LatticeSchemaMarker | null;
    readonly priorUserVersion?: number;
  }): { readonly restored: boolean; readonly retainedMinReader: number; readonly reason?: string } {
    this.assertWritable();
    const removed = options.removedFeature.trim();
    if (!removed) {
      throw new Error('removedFeature must be non-empty');
    }

    const persisted = readPersistedSqliteOnlyFeatures(this.rawDb).filter((f) => f !== removed);
    const detected = detectExistingSqliteOnlyFeatures(this.rawDb);
    let existingMarker: LatticeSchemaMarker | undefined;
    try {
      existingMarker = readLatticeSchemaMarker(this.dataDir);
    } catch {
      existingMarker = undefined;
    }
    const markerFeatures = (existingMarker?.sqliteOnlyFeatures ?? []).filter((f) => f !== removed);

    if (detected.includes(removed)) {
      const retained = Math.max(
        existingMarker?.minReader ?? LATTICE_AUTHORITY_MIN_READER,
        requiredMinReaderForFeatures([...persisted, ...detected, ...markerFeatures]),
      );
      return {
        restored: false,
        retainedMinReader: retained,
        reason: `Feature "${removed}" is still detected as active in SQLite; refusing to lower compatibility boundary.`,
      };
    }

    const maxAppliedMigration = readMaxAppliedMigrationVersion(this.rawDb);
    const remainingFeatures = [...new Set([...persisted, ...detected, ...markerFeatures])];
    const remainingRequired = requiredMinReaderForFeatures(remainingFeatures);
    const priorMinReader = options.priorMarker?.minReader ?? LATTICE_MIN_READER;
    const canRestoreUserVersion = remainingRequired < LATTICE_AUTHORITY_MIN_READER
      && priorMinReader < LATTICE_AUTHORITY_MIN_READER
      && maxAppliedMigration < LATTICE_AUTHORITY_MIN_READER
      && (options.priorUserVersion === undefined || options.priorUserVersion >= maxAppliedMigration);

    // Inverse ordering invariant: update SQLite metadata + user_version FIRST, then restore schema.json
    // so an interrupted undo never leaves schema.json lower than SQLite's header.
    this.transaction((raw) => {
      if (remainingFeatures.length > 0) {
        raw.prepare('INSERT OR REPLACE INTO metadata(key, value) VALUES (?, ?)').run(
          SQLITE_ONLY_FEATURES_META_KEY,
          JSON.stringify(remainingFeatures),
        );
      } else {
        raw.prepare('DELETE FROM metadata WHERE key = ?').run(SQLITE_ONLY_FEATURES_META_KEY);
      }
      if (
        canRestoreUserVersion
        && typeof options.priorUserVersion === 'number'
        && Number.isInteger(options.priorUserVersion)
        && options.priorUserVersion >= 1
        && options.priorUserVersion >= maxAppliedMigration
        && options.priorUserVersion < LATTICE_AUTHORITY_MIN_READER
      ) {
        const currentUserVersion = Number((raw.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
        if (currentUserVersion > options.priorUserVersion) {
          raw.exec(`PRAGMA user_version = ${options.priorUserVersion};`);
        }
      }
    });

    const markerRes = restoreLatticeSchemaCompatibilityMarker(this.dataDir, {
      priorMarker: options.priorMarker,
      removedFeature: removed,
      remainingFeatures,
      minAppliedMigration: maxAppliedMigration,
      now: this.now(),
    });
    const retainedMinReader = Math.max(
      markerRes.retainedMinReader,
      maxAppliedMigration >= LATTICE_AUTHORITY_MIN_READER ? maxAppliedMigration : LATTICE_MIN_READER,
    );
    const reason = markerRes.reason ?? (
      !canRestoreUserVersion && maxAppliedMigration >= LATTICE_AUTHORITY_MIN_READER
        ? `Committed SQL migration ${maxAppliedMigration} requires PRAGMA user_version >= ${maxAppliedMigration}; refusing to lower compatibility boundary.`
        : !canRestoreUserVersion && options.priorUserVersion !== undefined && options.priorUserVersion < maxAppliedMigration
          ? `Requested priorUserVersion ${options.priorUserVersion} is lower than committed SQL migration ${maxAppliedMigration}; refusing to lower PRAGMA user_version.`
          : undefined
    );

    return {
      restored: markerRes.restored && canRestoreUserVersion,
      retainedMinReader,
      ...(reason ? { reason } : {}),
    };
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      if (!this.readOnly) {
        try {
          // A reader may still hold a snapshot. Never spend the normal writer's
          // five-second busy timeout on an optional final checkpoint. SQLite keeps
          // committed WAL frames until they can be checkpointed.
          this.rawDb.exec('PRAGMA busy_timeout = 0; PRAGMA wal_checkpoint(TRUNCATE)');
        } catch {
          // Best-effort checkpoint during teardown when readers may hold snapshots.
        }
      }
    } finally {
      try {
        this.rawDb.close();
      } finally {
        this.lockHandle?.release();
      }
    }
  }
}
