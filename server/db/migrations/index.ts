import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { MIGRATION_001_INITIAL, type LatticeMigration } from './001-initial.js';
import { MIGRATION_002_WP2_RUNTIME } from './002-wp2-runtime.js';
import { MIGRATION_003_WP3_4_5_FOUNDATIONS } from './003-wp3-4-5-foundations.js';
import { MIGRATION_004_WP6_7_8_FOUNDATIONS } from './004-wp6-7-8-foundations.js';
import { MIGRATION_007_WP5_ANNOTATION_PROVENANCE } from './007-wp5-annotation-provenance.js';

export type { LatticeMigration } from './001-initial.js';

export const RESERVED_MIGRATION_VERSIONS: ReadonlySet<number> = new Set([5, 6]);
export const NEXT_AVAILABLE_MIGRATION_VERSION = 7 as const;

export const LATTICE_MIGRATIONS: readonly LatticeMigration[] = [
  MIGRATION_001_INITIAL,
  MIGRATION_002_WP2_RUNTIME,
  MIGRATION_003_WP3_4_5_FOUNDATIONS,
  MIGRATION_004_WP6_7_8_FOUNDATIONS,
];

/**
 * Opt-in lazy migrations applied atomically only when a feature persists state requiring them.
 * Never auto-applied on ordinary startup so `PRAGMA user_version` stays at `4` by default.
 */
export const LATTICE_OPTIONAL_MIGRATIONS: readonly LatticeMigration[] = [
  MIGRATION_007_WP5_ANNOTATION_PROVENANCE,
];

/**
 * Optional-migration-backed SQLite-only features mapped to the `schema_migrations.version`
 * whose committed SQL row MUST exist before the feature may be treated as applied.
 */
export const OPTIONAL_MIGRATION_FEATURES: Readonly<Record<string, number>> = {
  revision_annotation_provenance: 7,
};

export const MIGRATION_007_PROVENANCE_COLUMNS: readonly string[] = [
  'origin_revision_ref',
  'origin_start_line',
  'origin_end_line',
  'reanchored_from_ref',
  'reanchored_at',
];

export const MIGRATION_007_PROVENANCE_INDEX = 'idx_diff_annotations_repo_rev_status' as const;

export function requiredOptionalMigrationVersionForFeature(feature: string): number | undefined {
  return OPTIONAL_MIGRATION_FEATURES[feature.trim()];
}

export interface OptionalMigrationInspection {
  readonly version: number;
  readonly known: boolean;
  readonly committed: boolean;
  readonly checksumValid: boolean;
  readonly userVersion: number;
  readonly expectedChecksum?: string;
  readonly recordedChecksum?: string;
  readonly partialSchemaMismatch: boolean;
  readonly detail?: string;
}

/**
 * Inspects authoritative SQLite evidence (`schema_migrations` row + SHA-256 checksum + DDL
 * columns/indexes + `PRAGMA user_version`) for an optional migration without mutating the database.
 */
export function inspectOptionalMigrationState(
  db: DatabaseSync,
  version: number,
  optionalMigrations: readonly LatticeMigration[] = LATTICE_OPTIONAL_MIGRATIONS,
): OptionalMigrationInspection {
  const userVersion = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  const migration = optionalMigrations.find((m) => m.version === version);
  if (!migration) {
    return {
      version,
      known: false,
      committed: false,
      checksumValid: false,
      userVersion,
      partialSchemaMismatch: false,
      detail: `Unknown optional migration version ${version}`,
    };
  }

  const expectedChecksum = migrationChecksum(migration.sql);
  const hasMigrationsTable = db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'schema_migrations' LIMIT 1")
    .get() as { present?: number } | undefined;
  const recorded = hasMigrationsTable?.present === 1
    ? (db.prepare('SELECT version, name, checksum FROM schema_migrations WHERE version = ?').get(version) as
        | { version: number; name: string; checksum: string }
        | undefined)
    : undefined;

  const committed = Boolean(recorded);
  const checksumValid = Boolean(recorded && recorded.checksum === expectedChecksum);
  let partialSchemaMismatch = false;
  let detail: string | undefined;

  if (version === 7) {
    const hasDiffAnnotations = db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = 'diff_annotations' LIMIT 1")
      .get() as { present?: number } | undefined;
    const cols = hasDiffAnnotations?.present === 1
      ? new Set((db.prepare('PRAGMA table_info(diff_annotations)').all() as Array<{ name: string }>).map((c) => c.name))
      : new Set<string>();
    const presentCols = MIGRATION_007_PROVENANCE_COLUMNS.filter((c) => cols.has(c));
    const missingCols = MIGRATION_007_PROVENANCE_COLUMNS.filter((c) => !cols.has(c));
    const idxRow = db
      .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'index' AND name = ? LIMIT 1")
      .get(MIGRATION_007_PROVENANCE_INDEX) as { present?: number } | undefined;
    const hasIndex = idxRow?.present === 1;

    if (committed) {
      if (missingCols.length > 0) {
        partialSchemaMismatch = true;
        detail = `schema_migrations records version 7 but diff_annotations is missing columns: ${missingCols.join(', ')}`;
      }
    } else if (presentCols.length > 0 || hasIndex) {
      partialSchemaMismatch = true;
      detail = `Uncommitted migration 7 DDL artifacts found in SQLite without schema_migrations row 7 (columns: ${presentCols.join(', ') || 'none'}, index: ${hasIndex ? 'present' : 'absent'})`;
    }
  }

  return {
    version,
    known: true,
    committed,
    checksumValid,
    userVersion,
    expectedChecksum,
    ...(recorded ? { recordedChecksum: recorded.checksum } : {}),
    partialSchemaMismatch,
    ...(detail ? { detail } : {}),
  };
}

export interface RunMigrationsOptions {
  readonly migrations?: readonly LatticeMigration[];
  readonly optionalMigrations?: readonly LatticeMigration[];
  readonly maxSupportedVersion?: number;
  readonly onBeforeMigrationStart?: (version: number) => void;
  readonly onBeforeMigrationCommit?: (version: number) => void;
  readonly now?: () => Date;
}

export interface ApplyOptionalMigrationOptions {
  readonly optionalMigrations?: readonly LatticeMigration[];
  readonly inTransaction?: boolean;
  readonly onBeforeMigrationCommit?: (version: number) => void;
  readonly now?: () => Date;
}

export interface ApplyOptionalMigrationResult {
  readonly applied: boolean;
  readonly version: number;
  readonly currentVersion: number;
}

export interface MigrationRunResult {
  readonly previousVersion: number;
  readonly currentVersion: number;
  readonly appliedVersions: number[];
}

export function migrationChecksum(sql: string): string {
  return createHash('sha256').update(sql.trim(), 'utf8').digest('hex');
}

function validateMigrations(migrations: readonly LatticeMigration[]): void {
  let prev = 0;
  for (const m of migrations) {
    if (!Number.isInteger(m.version) || m.version <= prev) {
      throw new Error(`Lattice migrations must be strictly ascending integers; invalid version ${m.version}`);
    }
    if (RESERVED_MIGRATION_VERSIONS.has(m.version)) {
      throw new Error(
        `Lattice migration version ${m.version} is reserved for schema reader fences (5-6); any migration after 004 must use version >= ${NEXT_AVAILABLE_MIGRATION_VERSION}`,
      );
    }
    if (!m.name.trim() || !m.sql.trim()) {
      throw new Error(`Invalid Lattice migration definition at version ${m.version}`);
    }
    prev = m.version;
  }
}

validateMigrations(LATTICE_MIGRATIONS);
validateMigrations(LATTICE_OPTIONAL_MIGRATIONS);

/**
 * Forward-only transactional SQLite migration runner.
 * Applies each pending migration atomically inside `BEGIN IMMEDIATE`, recording its checksum in `schema_migrations`
 * and advancing `PRAGMA user_version` in the same commit. Verifies checksums of BOTH `LATTICE_MIGRATIONS` and any
 * already-applied optional migrations (`version <= previousVersion`) without auto-applying unapplied optional
 * migrations on startup.
 */
export function runLatticeMigrations(db: DatabaseSync, options: RunMigrationsOptions = {}): MigrationRunResult {
  const migrations = options.migrations ?? LATTICE_MIGRATIONS;
  const optionalMigrations = options.optionalMigrations ?? (options.migrations ? [] : LATTICE_OPTIONAL_MIGRATIONS);
  validateMigrations(migrations);
  validateMigrations(optionalMigrations);

  const previousVersion = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  const latestVersion = migrations.at(-1)?.version ?? 0;
  const latestOptionalVersion = optionalMigrations.at(-1)?.version ?? 0;
  const maxVersion = Math.max(latestVersion, latestOptionalVersion, options.maxSupportedVersion ?? latestVersion);
  if (previousVersion > maxVersion) {
    throw new Error(`Database user_version ${previousVersion} exceeds supported migration version ${maxVersion}`);
  }

  if (previousVersion > 0) {
    const applied = db.prepare('SELECT version, name, checksum FROM schema_migrations ORDER BY version ASC').all() as Array<{ version: number; name: string; checksum: string }>;
    const byVersion = new Map(applied.map((row) => [row.version, row]));
    for (const m of migrations) {
      if (m.version > previousVersion) break;
      const recorded = byVersion.get(m.version);
      const expectedChecksum = migrationChecksum(m.sql);
      if (!recorded || recorded.checksum !== expectedChecksum) {
        throw new Error(`Applied migration ${m.version} (${m.name}) failed checksum verification`);
      }
    }
    for (const m of optionalMigrations) {
      const recorded = byVersion.get(m.version);
      if (!recorded) continue;
      if (m.version > previousVersion) {
        throw new Error(`Applied optional migration ${m.version} (${m.name}) exceeds database user_version ${previousVersion}`);
      }
      const expectedChecksum = migrationChecksum(m.sql);
      if (recorded.checksum !== expectedChecksum) {
        throw new Error(`Applied optional migration ${m.version} (${m.name}) failed checksum verification`);
      }
    }
  }

  const pending = migrations.filter((m) => m.version > previousVersion);
  const appliedVersions: number[] = [];
  const nowFn = options.now ?? (() => new Date());

  for (const migration of pending) {
    options.onBeforeMigrationStart?.(migration.version);
    const checksum = migrationChecksum(migration.sql);
    db.exec('BEGIN IMMEDIATE');
    try {
      db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
        version INTEGER PRIMARY KEY,
        name TEXT NOT NULL,
        checksum TEXT NOT NULL,
        applied_at TEXT NOT NULL
      );`);
      db.exec(migration.sql);
      db.prepare('INSERT INTO schema_migrations(version, name, checksum, applied_at) VALUES (?, ?, ?, ?)').run(
        migration.version,
        migration.name,
        checksum,
        nowFn().toISOString(),
      );
      db.exec(`PRAGMA user_version = ${migration.version};`);
      options.onBeforeMigrationCommit?.(migration.version);
      db.exec('COMMIT');
      appliedVersions.push(migration.version);
    } catch (error) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Best-effort rollback when connection already aborted.
      }
      throw error;
    }
  }

  const currentVersion = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
  return { previousVersion, currentVersion, appliedVersions };
}

/**
 * Atomically applies a registered optional migration (such as lazy migration `007`) inside `BEGIN IMMEDIATE`,
 * validating `RESERVED_MIGRATION_VERSIONS`, recording its checksum in `schema_migrations`, and raising
 * `PRAGMA user_version` monotonically to at least `migration.version`. Idempotent when already applied.
 */
export function applyOptionalLatticeMigration(
  db: DatabaseSync,
  version: number,
  options: ApplyOptionalMigrationOptions = {},
): ApplyOptionalMigrationResult {
  if (!Number.isInteger(version) || version < 1) {
    throw new Error(`Invalid optional migration version: ${version}`);
  }
  if (RESERVED_MIGRATION_VERSIONS.has(version)) {
    throw new Error(
      `Lattice migration version ${version} is reserved for schema reader fences (5-6); optional migrations must use version >= ${NEXT_AVAILABLE_MIGRATION_VERSION}`,
    );
  }
  const optionalMigrations = options.optionalMigrations ?? LATTICE_OPTIONAL_MIGRATIONS;
  validateMigrations(optionalMigrations);
  const migration = optionalMigrations.find((m) => m.version === version);
  if (!migration) {
    throw new Error(`Unknown optional Lattice migration version ${version}`);
  }

  const checksum = migrationChecksum(migration.sql);
  const nowFn = options.now ?? (() => new Date());
  const applyBody = (): ApplyOptionalMigrationResult => {
    db.exec(`CREATE TABLE IF NOT EXISTS schema_migrations (
      version INTEGER PRIMARY KEY,
      name TEXT NOT NULL,
      checksum TEXT NOT NULL,
      applied_at TEXT NOT NULL
    );`);
    const existing = db.prepare('SELECT version, name, checksum FROM schema_migrations WHERE version = ?').get(version) as
      | { version: number; name: string; checksum: string }
      | undefined;
    const currentUserVersion = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    if (existing) {
      if (existing.checksum !== checksum) {
        throw new Error(`Applied optional migration ${migration.version} (${migration.name}) failed checksum verification`);
      }
      if (currentUserVersion < migration.version) {
        db.exec(`PRAGMA user_version = ${migration.version};`);
      }
      const nextVersion = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
      return { applied: false, version: migration.version, currentVersion: nextVersion };
    }
    db.exec(migration.sql);
    db.prepare('INSERT INTO schema_migrations(version, name, checksum, applied_at) VALUES (?, ?, ?, ?)').run(
      migration.version,
      migration.name,
      checksum,
      nowFn().toISOString(),
    );
    if (currentUserVersion < migration.version) {
      db.exec(`PRAGMA user_version = ${migration.version};`);
    }
    options.onBeforeMigrationCommit?.(migration.version);
    const nextVersion = Number((db.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    return { applied: true, version: migration.version, currentVersion: nextVersion };
  };

  if (options.inTransaction) {
    return applyBody();
  }

  db.exec('BEGIN IMMEDIATE');
  try {
    const result = applyBody();
    db.exec('COMMIT');
    return result;
  } catch (error) {
    try {
      db.exec('ROLLBACK');
    } catch {
      // Best-effort rollback when connection already aborted.
    }
    throw error;
  }
}
