import fs from 'node:fs';
import { validAuthorityMarker } from './agents-rollback.mjs';
import path from 'node:path';
import { writeFileDurable } from '../lib/durable-write.js';

/**
 * The Lattice native SQLite store's schema declaration (`WP-1`).
 * Mirrors `server/collab/engine/data-schema.ts` and integrates with `scripts/build-identity.mjs`:
 * - `LATTICE_SCHEMA_VERSION` MUST equal `shared/data-schemas.json` -> `stores.lattice`.
 * - While only shadow/additive SQLite tables are written, `ignoredByOlder` remains `true` so older builds can roll
 *   back cleanly without touching `data/lattice/`.
 * - As soon as a SQLite-only feature is written (`markSqliteOnlyFeatureWritten`), `ignoredByOlder` becomes `false` and
 *   `minReader` is raised to `LATTICE_SCHEMA_VERSION` so rollback compatibility checks block reverting to BOTH v1 builds
 *   that do not declare `lattice` AND older v2 builds whose `lattice.reads` precedes `LATTICE_SCHEMA_VERSION`.
 */
export const LATTICE_STORE = 'lattice' as const;
export const LATTICE_SCHEMA_VERSION = 7 as const;
export const LATTICE_MIN_READER = 1 as const;
export const LATTICE_LEGACY_FEATURE_MIN_READER = 5 as const;
export const LATTICE_AUTHORITY_MIN_READER = 6 as const;

/**
 * Minimum reader version required by each SQLite-only feature (Orion/Aura P-1 + Aura Section 53).
 * - Legacy features (`orchestration_v2`, `worktree_pool`, `revision_annotations`, `headless_host`,
 *   `compute_allocations`) retain their v5 floor (`PRAGMA user_version = 4`) so ordinary startup and
 *   further writes stay compatible with `7918636f` (`reads: 5`) and `39df46ee` (`reads: 6`).
 * - Authoritative SQLite cutovers (`agents_sqlite`, `rooms_sqlite`) retain their v6 floor
 *   (`LATTICE_AUTHORITY_MIN_READER = 6`, `PRAGMA user_version = 6`), never unnecessarily escalated to 7.
 * - Lazy migration `007` (`revision_annotation_provenance`) and unrecognized future features require
 *   `LATTICE_SCHEMA_VERSION` (7).
 */
export const SQLITE_ONLY_FEATURE_MIN_READER: Readonly<Record<string, number>> = {
  orchestration_v2: LATTICE_LEGACY_FEATURE_MIN_READER,
  worktree_pool: LATTICE_LEGACY_FEATURE_MIN_READER,
  revision_annotations: LATTICE_LEGACY_FEATURE_MIN_READER,
  headless_host: LATTICE_LEGACY_FEATURE_MIN_READER,
  compute_allocations: LATTICE_LEGACY_FEATURE_MIN_READER,
  agents_sqlite: LATTICE_AUTHORITY_MIN_READER,
  rooms_sqlite: LATTICE_AUTHORITY_MIN_READER,
  revision_annotation_provenance: LATTICE_SCHEMA_VERSION,
};

export function requiredMinReaderForFeatures(features: readonly string[]): number {
  let required: number = LATTICE_MIN_READER;
  for (const raw of features) {
    const trimmed = raw.trim();
    if (!trimmed) continue;
    const floor = SQLITE_ONLY_FEATURE_MIN_READER[trimmed] ?? LATTICE_SCHEMA_VERSION;
    if (floor > required) {
      required = floor;
    }
  }
  return required;
}

const SCHEMA_FILE = 'schema.json';
const MAX_SCHEMA_VERSION = 1_000_000;

export interface LatticeSchemaMarker {
  store: typeof LATTICE_STORE;
  version: number;
  minReader: number;
  ignoredByOlder: boolean;
  writtenAt: string;
  sqliteOnlyFeatures?: string[];
}

function isWholeVersion(value: unknown): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= MAX_SCHEMA_VERSION;
}

function normalizeMarker(raw: unknown): LatticeSchemaMarker {
  if (!raw || typeof raw !== 'object') {
    throw new Error('Invalid lattice schema marker: expected object');
  }
  const candidate = raw as Record<string, unknown>;
  if (candidate.store !== LATTICE_STORE) {
    throw new Error(`Invalid lattice schema marker store: ${String(candidate.store)}`);
  }
  if (!isWholeVersion(candidate.version) || !isWholeVersion(candidate.minReader) || candidate.minReader > candidate.version) {
    throw new Error('Invalid lattice schema marker version/minReader range');
  }
  if (typeof candidate.ignoredByOlder !== 'boolean') {
    throw new Error('Invalid lattice schema marker ignoredByOlder flag');
  }
  if (typeof candidate.writtenAt !== 'string' || !candidate.writtenAt.trim()) {
    throw new Error('Invalid lattice schema marker writtenAt timestamp');
  }
  let sqliteOnlyFeatures: string[] | undefined;
  if (candidate.sqliteOnlyFeatures !== undefined) {
    if (!Array.isArray(candidate.sqliteOnlyFeatures) || candidate.sqliteOnlyFeatures.some((item) => typeof item !== 'string' || !item.trim())) {
      throw new Error('Invalid lattice schema marker sqliteOnlyFeatures list');
    }
    sqliteOnlyFeatures = [...new Set(candidate.sqliteOnlyFeatures.map((item) => item.trim()))];
  }
  return {
    store: LATTICE_STORE,
    version: candidate.version,
    minReader: candidate.minReader,
    ignoredByOlder: candidate.ignoredByOlder,
    writtenAt: candidate.writtenAt,
    ...(sqliteOnlyFeatures && sqliteOnlyFeatures.length > 0 ? { sqliteOnlyFeatures } : {}),
  };
}

export function latticeSchemaMarkerPath(dataDir: string): string {
  return path.join(dataDir, LATTICE_STORE, SCHEMA_FILE);
}

export function latticeSchemaMarker(now: Date = new Date()): LatticeSchemaMarker {
  return {
    store: LATTICE_STORE,
    version: LATTICE_SCHEMA_VERSION,
    minReader: LATTICE_MIN_READER,
    ignoredByOlder: true,
    writtenAt: now.toISOString(),
  };
}

export function latticeSchemaTooNew(found: unknown): boolean {
  const minReader = found && typeof found === 'object' ? (found as { minReader?: unknown }).minReader : undefined;
  return typeof minReader === 'number' && minReader > LATTICE_SCHEMA_VERSION;
}

export function readLatticeSchemaMarker(dataDir: string): LatticeSchemaMarker | undefined {
  const filePath = latticeSchemaMarkerPath(dataDir);
  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, 'utf8');
  } catch (error) {
    if (error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'ENOENT') {
      return undefined;
    }
    throw error;
  }
  const parsed: unknown = JSON.parse(rawText.replace(/^\uFEFF/, ''));
  return normalizeMarker(parsed);
}

export function writeLatticeSchemaMarker(dataDir: string, marker: LatticeSchemaMarker = latticeSchemaMarker()): LatticeSchemaMarker {
  const normalized = normalizeMarker(marker);
  const filePath = latticeSchemaMarkerPath(dataDir);
  writeFileDurable(filePath, `${JSON.stringify(normalized, null, 2)}\n`);
  return normalized;
}

/**
 * Records a SQLite-only feature, flips `ignoredByOlder` to `false`, and raises `minReader` monotonically
 * to at least `requiredMinReaderForFeatures([...features])` durably (`fsync` + atomic rename).
 * Legacy features (`orchestration_v2`, `worktree_pool`) keep floor 5; authority cutovers (`agents_sqlite`,
 * `rooms_sqlite`) raise `minReader` to 6. Never lowers an already-required reader version.
 */
export function markSqliteOnlyFeatureWritten(dataDir: string, feature: string, now: Date = new Date()): LatticeSchemaMarker {
  const trimmed = feature.trim();
  if (!trimmed) {
    throw new Error('SQLite-only feature name must be non-empty');
  }
  const existing = readLatticeSchemaMarker(dataDir) ?? latticeSchemaMarker(now);
  const features = new Set(existing.sqliteOnlyFeatures ?? []);
  features.add(trimmed);
  const featureList = [...features];
  const required = requiredMinReaderForFeatures(featureList);
  const nextMinReader = Math.max(existing.minReader, required);
  const nextVersion = Math.max(existing.version, nextMinReader);
  return writeLatticeSchemaMarker(dataDir, {
    store: LATTICE_STORE,
    version: nextVersion,
    minReader: nextMinReader,
    ignoredByOlder: false,
    writtenAt: now.toISOString(),
    sqliteOnlyFeatures: featureList,
  });
}

export interface RestoreLatticeSchemaCompatibilityOptions {
  readonly priorMarker?: LatticeSchemaMarker | null;
  readonly removedFeature: string;
  readonly remainingFeatures: readonly string[];
  readonly minAppliedMigration?: number;
  readonly now?: Date;
}

export interface RestoreLatticeSchemaCompatibilityResult {
  readonly restored: boolean;
  readonly retainedMinReader: number;
  readonly marker?: LatticeSchemaMarker;
  readonly reason?: string;
}

/**
 * Safely restores the pre-transition `schema.json` compatibility boundary when a demonstrably
 * uncommitted authority cutover or optional migration is undone. NEVER lowers an already-required
 * peer feature fence (such as `rooms_sqlite`, `agents_sqlite`, or `revision_annotation_provenance`),
 * a committed SQL migration floor (`minAppliedMigration`), or `priorMarker.minReader`.
 */
export function restoreLatticeSchemaCompatibilityMarker(
  dataDir: string,
  options: RestoreLatticeSchemaCompatibilityOptions,
): RestoreLatticeSchemaCompatibilityResult {
  const removed = options.removedFeature.trim();
  const prior = options.priorMarker ?? undefined;
  const priorFeatures = (prior?.sqliteOnlyFeatures ?? [])
    .map((f) => f.trim())
    .filter((f) => f.length > 0 && f !== removed);
  const remaining = options.remainingFeatures
    .map((f) => f.trim())
    .filter((f) => f.length > 0 && f !== removed);
  const mergedFeatures = [...new Set([...priorFeatures, ...remaining])];
  const mergedRequired = requiredMinReaderForFeatures(mergedFeatures);
  const removedRequired = requiredMinReaderForFeatures([removed]);
  const migrationFloor = (
    typeof options.minAppliedMigration === 'number'
    && Number.isInteger(options.minAppliedMigration)
    && options.minAppliedMigration >= LATTICE_AUTHORITY_MIN_READER
  )
    ? options.minAppliedMigration
    : LATTICE_MIN_READER;
  const priorMinReader = prior?.minReader ?? LATTICE_MIN_READER;
  const targetMinReader = Math.max(priorMinReader, mergedRequired, migrationFloor);
  const nowDate = options.now ?? new Date();
  let existing: LatticeSchemaMarker | undefined;
  try {
    existing = readLatticeSchemaMarker(dataDir);
  } catch {
    existing = undefined;
  }

  if (targetMinReader >= removedRequired) {
    const preservedPrior = prior !== undefined
      && targetMinReader === prior.minReader
      && mergedRequired <= prior.minReader
      && migrationFloor <= prior.minReader;
    const nextVersion = preservedPrior
      ? Math.max(prior.version, targetMinReader)
      : Math.max(existing?.version ?? targetMinReader, prior?.version ?? targetMinReader, targetMinReader);
    const nextIgnoredByOlder = preservedPrior && mergedFeatures.length === 0 && migrationFloor < LATTICE_AUTHORITY_MIN_READER
      ? prior.ignoredByOlder
      : false;
    const marker = writeLatticeSchemaMarker(dataDir, {
      store: LATTICE_STORE,
      version: nextVersion,
      minReader: targetMinReader,
      ignoredByOlder: nextIgnoredByOlder,
      writtenAt: preservedPrior ? prior.writtenAt : nowDate.toISOString(),
      ...(mergedFeatures.length > 0 ? { sqliteOnlyFeatures: mergedFeatures } : {}),
    });
    const reason = migrationFloor >= removedRequired
      ? `Committed SQL migration ${migrationFloor} still requires minReader ${marker.minReader}.`
      : mergedRequired >= removedRequired
        ? `Remaining SQLite-only features (${mergedFeatures.join(', ')}) still require minReader ${marker.minReader}.`
        : `Pre-transition schema marker already required minReader ${prior?.minReader ?? targetMinReader}; preserved monotonically.`;
    return {
      restored: false,
      retainedMinReader: marker.minReader,
      marker,
      reason,
    };
  }

  if (prior) {
    const nextVersion = Math.max(prior.version, targetMinReader);
    const nextIgnoredByOlder = mergedFeatures.length === 0 && migrationFloor < LATTICE_AUTHORITY_MIN_READER
      ? prior.ignoredByOlder
      : false;
    const marker = writeLatticeSchemaMarker(dataDir, {
      store: LATTICE_STORE,
      version: nextVersion,
      minReader: targetMinReader,
      ignoredByOlder: nextIgnoredByOlder,
      writtenAt: prior.writtenAt,
      ...(mergedFeatures.length > 0 ? { sqliteOnlyFeatures: mergedFeatures } : {}),
    });
    return {
      restored: true,
      retainedMinReader: marker.minReader,
      marker,
    };
  }

  const nextMinReader = mergedFeatures.length > 0 || migrationFloor >= LATTICE_AUTHORITY_MIN_READER
    ? targetMinReader
    : LATTICE_MIN_READER;
  const marker = writeLatticeSchemaMarker(dataDir, {
    store: LATTICE_STORE,
    version: Math.max(LATTICE_SCHEMA_VERSION, nextMinReader),
    minReader: nextMinReader,
    ignoredByOlder: mergedFeatures.length === 0 && migrationFloor < LATTICE_AUTHORITY_MIN_READER,
    writtenAt: nowDate.toISOString(),
    ...(mergedFeatures.length > 0 ? { sqliteOnlyFeatures: mergedFeatures } : {}),
  });
  return {
    restored: true,
    retainedMinReader: marker.minReader,
    marker,
  };
}

export const OPTIONAL_MIGRATION_TRANSITION_FILE = 'optional-migration-transition.json' as const;

export interface OptionalMigrationTransitionRecord {
  readonly version: 1;
  readonly migrationVersion: number;
  readonly feature: string;
  readonly state: 'migrating';
  readonly priorMarker: LatticeSchemaMarker | null;
  readonly priorUserVersion: number;
  readonly startedAt: string;
}

export function optionalMigrationTransitionPath(dataDir: string): string {
  return path.join(dataDir, LATTICE_STORE, OPTIONAL_MIGRATION_TRANSITION_FILE);
}

export function readOptionalMigrationTransition(dataDir: string): {
  readonly present: boolean;
  readonly record?: OptionalMigrationTransitionRecord;
  readonly unreadable?: boolean;
} {
  const filePath = optionalMigrationTransitionPath(dataDir);
  if (!fs.existsSync(filePath)) return { present: false };
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { present: true, unreadable: true };
    }
    const obj = parsed as Record<string, unknown>;
    if (
      obj.version !== 1
      || !isWholeVersion(obj.migrationVersion)
      || typeof obj.feature !== 'string'
      || !obj.feature.trim()
      || obj.state !== 'migrating'
      || typeof obj.priorUserVersion !== 'number'
      || !Number.isInteger(obj.priorUserVersion)
      || obj.priorUserVersion < 0
      || obj.priorUserVersion > MAX_SCHEMA_VERSION
      || typeof obj.startedAt !== 'string'
      || !obj.startedAt.trim()
    ) {
      return { present: true, unreadable: true };
    }
    let priorMarker: LatticeSchemaMarker | null;
    if (obj.priorMarker === null) {
      priorMarker = null;
    } else if (obj.priorMarker !== undefined) {
      priorMarker = normalizeMarker(obj.priorMarker);
    } else {
      return { present: true, unreadable: true };
    }
    return {
      present: true,
      record: {
        version: 1,
        migrationVersion: obj.migrationVersion,
        feature: obj.feature.trim(),
        state: 'migrating',
        priorMarker,
        priorUserVersion: obj.priorUserVersion,
        startedAt: obj.startedAt,
      },
    };
  } catch {
    return { present: true, unreadable: true };
  }
}

export function writeOptionalMigrationTransition(
  dataDir: string,
  record: OptionalMigrationTransitionRecord,
): OptionalMigrationTransitionRecord {
  const trimmedFeature = record.feature.trim();
  if (!trimmedFeature) {
    throw new Error('Optional migration transition feature must be non-empty');
  }
  if (!isWholeVersion(record.migrationVersion)) {
    throw new Error(`Invalid optional migration transition version: ${String(record.migrationVersion)}`);
  }
  if (!Number.isInteger(record.priorUserVersion) || record.priorUserVersion < 0 || record.priorUserVersion > MAX_SCHEMA_VERSION) {
    throw new Error(`Invalid optional migration transition priorUserVersion: ${String(record.priorUserVersion)}`);
  }
  if (typeof record.startedAt !== 'string' || !record.startedAt.trim()) {
    throw new Error('Optional migration transition startedAt must be non-empty');
  }
  const normalized: OptionalMigrationTransitionRecord = {
    version: 1,
    migrationVersion: record.migrationVersion,
    feature: trimmedFeature,
    state: 'migrating',
    priorMarker: record.priorMarker ? normalizeMarker(record.priorMarker) : null,
    priorUserVersion: record.priorUserVersion,
    startedAt: record.startedAt,
  };
  writeFileDurable(optionalMigrationTransitionPath(dataDir), `${JSON.stringify(normalized, null, 2)}\n`);
  return normalized;
}

export function removeOptionalMigrationTransition(dataDir: string): void {
  const filePath = optionalMigrationTransitionPath(dataDir);
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Best-effort removal after durable migration commit or rollback.
  }
}

export const AGENTS_SQLITE_AUTHORITY_FILE = 'agents-sqlite-authority.json' as const;
export const AGENTS_CUTOVER_TRANSITION_FILE = 'agents-cutover-transition.json' as const;

export interface AgentsSqliteAuthorityMarker {
  readonly version: 1;
  readonly authoritative: boolean;
  readonly cutoverId?: string;
  readonly cutoverAt: string;
  readonly updatedAt: string;
  readonly minReaderVersion: number;
  readonly cutoverSnapshotPath: string;
  readonly snapshotManifestPath: string;
  readonly snapshotManifestSha256: string;
  readonly agentsExportPath: string;
  readonly agentsExportSha256: string;
  readonly fencedStateSha256?: string;
  readonly exportedToJsonAt?: string;
  readonly exportedJsonSha256?: string;
}

export interface AgentsCutoverTransitionRecord {
  readonly version: 1;
  readonly cutoverId?: string;
  readonly state: 'fencing' | 'fenced' | 'committed' | 'committing' | 'failed';
  readonly cutoverAt: string;
  readonly snapshotDir: string;
  readonly hadPreCutoverFile?: boolean;
  readonly preCutoverStateSha256?: string;
  readonly fencedStateSha256?: string;
  readonly priorSchemaMarker?: LatticeSchemaMarker | null;
  readonly priorUserVersion?: number;
  readonly error?: string;
}

/**
 * Verifies that the authoritative SQLite metadata marker and on-disk `agents-sqlite-authority.json`
 * refer to the exact same cutover identity (Aura Section 42 HOLD).
 */
export function doAgentsCutoverMarkersMatch(
  dbMarker: AgentsSqliteAuthorityMarker | undefined,
  fileMarker: AgentsSqliteAuthorityMarker | undefined,
): { readonly match: boolean; readonly reason?: string } {
  if (!dbMarker || dbMarker.authoritative !== true) {
    return { match: false, reason: 'SQLite authority marker is missing or not authoritative.' };
  }
  if (!fileMarker || fileMarker.authoritative !== true) {
    return { match: false, reason: 'On-disk agents-sqlite-authority.json marker is missing or not authoritative.' };
  }
  if (dbMarker.cutoverAt !== fileMarker.cutoverAt) {
    return {
      match: false,
      reason: `SQLite cutoverAt (${dbMarker.cutoverAt}) does not match agents-sqlite-authority.json cutoverAt (${fileMarker.cutoverAt}).`,
    };
  }
  if ((dbMarker.cutoverId || fileMarker.cutoverId) && dbMarker.cutoverId !== fileMarker.cutoverId) {
    return {
      match: false,
      reason: `SQLite cutoverId (${dbMarker.cutoverId ?? 'none'}) does not match agents-sqlite-authority.json cutoverId (${fileMarker.cutoverId ?? 'none'}).`,
    };
  }
  if (!dbMarker.fencedStateSha256 || !fileMarker.fencedStateSha256) {
    return {
      match: false,
      reason: 'Authoritative cutover markers are missing required fencedStateSha256 identity.',
    };
  }
  if (dbMarker.fencedStateSha256 !== fileMarker.fencedStateSha256) {
    return {
      match: false,
      reason: `SQLite fencedStateSha256 (${dbMarker.fencedStateSha256}) does not match agents-sqlite-authority.json fencedStateSha256 (${fileMarker.fencedStateSha256}).`,
    };
  }
  if (dbMarker.snapshotManifestSha256 !== fileMarker.snapshotManifestSha256) {
    return {
      match: false,
      reason: `SQLite snapshotManifestSha256 (${dbMarker.snapshotManifestSha256}) does not match agents-sqlite-authority.json snapshotManifestSha256 (${fileMarker.snapshotManifestSha256}).`,
    };
  }
  return { match: true };
}

export interface AgentsCutoverCompatibilityResult {
  readonly refused: boolean;
  readonly reason?: 'agents_sqlite_authoritative' | 'schema_too_new';
  readonly message?: string;
  readonly marker?: AgentsSqliteAuthorityMarker;
}

export function agentsAuthorityMarkerPath(dataDir: string): string {
  return path.join(dataDir, LATTICE_STORE, AGENTS_SQLITE_AUTHORITY_FILE);
}

function parseAgentsAuthorityMarker(raw: unknown): AgentsSqliteAuthorityMarker | undefined {
  if (!validAuthorityMarker(raw)) return undefined;
  if (!raw || typeof raw !== 'object') return undefined;
  const obj = raw as Record<string, unknown>;
  if (obj.version !== 1 || typeof obj.authoritative !== 'boolean') return undefined;
  if (
    typeof obj.cutoverAt !== 'string'
    || typeof obj.updatedAt !== 'string'
    || typeof obj.minReaderVersion !== 'number'
    || typeof obj.cutoverSnapshotPath !== 'string'
    || typeof obj.snapshotManifestPath !== 'string'
    || typeof obj.snapshotManifestSha256 !== 'string'
    || typeof obj.agentsExportPath !== 'string'
    || typeof obj.agentsExportSha256 !== 'string'
  ) {
    return undefined;
  }
  return {
    version: 1,
    authoritative: obj.authoritative,
    ...(typeof obj.cutoverId === 'string' && obj.cutoverId.trim() ? { cutoverId: obj.cutoverId.trim() } : {}),
    cutoverAt: obj.cutoverAt,
    updatedAt: obj.updatedAt,
    minReaderVersion: obj.minReaderVersion,
    cutoverSnapshotPath: obj.cutoverSnapshotPath,
    snapshotManifestPath: obj.snapshotManifestPath,
    snapshotManifestSha256: obj.snapshotManifestSha256,
    agentsExportPath: obj.agentsExportPath,
    agentsExportSha256: obj.agentsExportSha256,
    ...(typeof obj.fencedStateSha256 === 'string' && obj.fencedStateSha256 ? { fencedStateSha256: obj.fencedStateSha256 } : {}),
    ...(typeof obj.exportedToJsonAt === 'string' && obj.exportedToJsonAt ? { exportedToJsonAt: obj.exportedToJsonAt } : {}),
    ...(typeof obj.exportedJsonSha256 === 'string' && obj.exportedJsonSha256 ? { exportedJsonSha256: obj.exportedJsonSha256 } : {}),
  };
}

export function inspectAgentsAuthorityMarker(dataDir: string): {
  readonly present: boolean;
  readonly marker?: AgentsSqliteAuthorityMarker;
  readonly unreadable?: boolean;
} {
  const filePath = agentsAuthorityMarkerPath(dataDir);
  if (!fs.existsSync(filePath)) return { present: false };
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    const marker = parseAgentsAuthorityMarker(parsed);
    if (!marker) {
      return { present: true, unreadable: true };
    }
    return { present: true, marker };
  } catch {
    return { present: true, unreadable: true };
  }
}

export function readAgentsAuthorityMarker(dataDir: string): AgentsSqliteAuthorityMarker | undefined {
  return inspectAgentsAuthorityMarker(dataDir).marker;
}

export function agentsCutoverTransitionPath(dataDir: string): string {
  return path.join(dataDir, LATTICE_STORE, AGENTS_CUTOVER_TRANSITION_FILE);
}

export function readAgentsCutoverTransition(dataDir: string): {
  readonly present: boolean;
  readonly record?: AgentsCutoverTransitionRecord;
  readonly unreadable?: boolean;
} {
  const filePath = agentsCutoverTransitionPath(dataDir);
  if (!fs.existsSync(filePath)) return { present: false };
  try {
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8').replace(/^\uFEFF/, ''));
    if (!parsed || typeof parsed !== 'object') {
      return { present: true, unreadable: true };
    }
    const obj = parsed as Record<string, unknown>;
    if (
      obj.version !== 1
      || (obj.state !== 'fencing' && obj.state !== 'fenced' && obj.state !== 'committed' && obj.state !== 'committing' && obj.state !== 'failed')
      || typeof obj.cutoverAt !== 'string'
      || !obj.cutoverAt
      || typeof obj.snapshotDir !== 'string'
    ) {
      return { present: true, unreadable: true };
    }
    if (obj.cutoverId !== undefined && (typeof obj.cutoverId !== 'string' || !obj.cutoverId.trim())) {
      return { present: true, unreadable: true };
    }
    if (obj.hadPreCutoverFile !== undefined && typeof obj.hadPreCutoverFile !== 'boolean') {
      return { present: true, unreadable: true };
    }
    if (obj.priorUserVersion !== undefined && (typeof obj.priorUserVersion !== 'number' || !Number.isInteger(obj.priorUserVersion) || obj.priorUserVersion < 0)) {
      return { present: true, unreadable: true };
    }
    let priorSchemaMarker: LatticeSchemaMarker | null | undefined;
    if (obj.priorSchemaMarker === null) {
      priorSchemaMarker = null;
    } else if (obj.priorSchemaMarker !== undefined) {
      priorSchemaMarker = normalizeMarker(obj.priorSchemaMarker);
    }
    return {
      present: true,
      record: {
        version: 1,
        ...(typeof obj.cutoverId === 'string' && obj.cutoverId.trim() ? { cutoverId: obj.cutoverId.trim() } : {}),
        state: obj.state,
        cutoverAt: obj.cutoverAt,
        snapshotDir: obj.snapshotDir,
        ...(typeof obj.hadPreCutoverFile === 'boolean' ? { hadPreCutoverFile: obj.hadPreCutoverFile } : {}),
        ...(typeof obj.preCutoverStateSha256 === 'string' && obj.preCutoverStateSha256 ? { preCutoverStateSha256: obj.preCutoverStateSha256 } : {}),
        ...(typeof obj.fencedStateSha256 === 'string' && obj.fencedStateSha256 ? { fencedStateSha256: obj.fencedStateSha256 } : {}),
        ...(priorSchemaMarker !== undefined ? { priorSchemaMarker } : {}),
        ...(typeof obj.priorUserVersion === 'number' ? { priorUserVersion: obj.priorUserVersion } : {}),
        ...(typeof obj.error === 'string' && obj.error ? { error: obj.error } : {}),
      },
    };
  } catch {
    return { present: true, unreadable: true };
  }
}

export function writeAgentsCutoverTransition(
  dataDir: string,
  record: AgentsCutoverTransitionRecord,
): AgentsCutoverTransitionRecord {
  const filePath = agentsCutoverTransitionPath(dataDir);
  writeFileDurable(filePath, `${JSON.stringify(record, null, 2)}\n`);
  return record;
}

export function removeAgentsCutoverTransition(dataDir: string): void {
  const filePath = agentsCutoverTransitionPath(dataDir);
  try {
    fs.rmSync(filePath, { force: true });
  } catch {
    // Best-effort removal after durable cutover commit or rollback.
  }
}

/**
 * Formats a clear, actionable refusal message shown when an older build (or a build without
 * authoritative SQLite persistent-agent support) opens a cutover data folder.
 */
export function formatOlderBuildCutoverRefusalMessage(params: {
  readonly dataDir: string;
  readonly supportedReaderVersion: number;
  readonly requiredReaderVersion: number;
  readonly cutoverSnapshotPath?: string;
  readonly cutoverAt?: string;
}): string {
  const cutoverDetail = params.cutoverAt ? ` on ${params.cutoverAt}` : '';
  const snapshotStep = params.cutoverSnapshotPath
    ? `3) Restore the pre-cutover snapshot saved at "${params.cutoverSnapshotPath}" before using an older build.`
    : '3) Restore your pre-cutover snapshot backup before using an older build.';
  return [
    `This Lattice Aspect data folder was cut over so SQLite is the authoritative store for persistent agents and sessions${cutoverDetail} (requires reader version ${params.requiredReaderVersion}; this build reads ${params.supportedReaderVersion}).`,
    'This build leaves the folder untouched and read-only to prevent stale JSON from overwriting SQLite state.',
    'What to do:',
    '1) Re-open this folder with a newer Lattice Aspect build that supports SQLite persistent-agent authority.',
    `2) Or export every agent and session back to readable JSON using: node scripts/export-agents-json.mjs --data-dir "${params.dataDir}"`,
    snapshotStep,
  ].join(' ');
}

/**
 * Checks whether a data folder has been cut over to authoritative SQLite persistent agents and
 * must be refused by an older build or a build running without SQLite agent authority.
 */
export function checkAgentsCutoverCompatibility(
  dataDir: string,
  options: {
    readonly supportedReaderVersion?: number;
    readonly agentsSqliteEnabled?: boolean;
  } = {},
): AgentsCutoverCompatibilityResult {
  const supportedReaderVersion = options.supportedReaderVersion ?? LATTICE_SCHEMA_VERSION;
  const agentsSqliteEnabled = options.agentsSqliteEnabled ?? false;
  const marker = readAgentsAuthorityMarker(dataDir);
  let schemaMarker: LatticeSchemaMarker | undefined;
  try {
    schemaMarker = readLatticeSchemaMarker(dataDir);
  } catch (err) {
    if (agentsSqliteEnabled) {
      throw err;
    }
    // When SQLite agent authority is OFF, a malformed or locked schema.json
    // must not stop or fence the JSON-authoritative service.
    schemaMarker = undefined;
  }

  if (marker?.authoritative) {
    const required = Math.max(marker.minReaderVersion, schemaMarker?.minReader ?? LATTICE_AUTHORITY_MIN_READER);
    if (supportedReaderVersion < required || !agentsSqliteEnabled) {
      return {
        refused: true,
        reason: supportedReaderVersion < required ? 'schema_too_new' : 'agents_sqlite_authoritative',
        message: formatOlderBuildCutoverRefusalMessage({
          dataDir,
          supportedReaderVersion,
          requiredReaderVersion: required,
          cutoverSnapshotPath: marker.cutoverSnapshotPath,
          cutoverAt: marker.cutoverAt,
        }),
        marker,
      };
    }
  }

  if (
    schemaMarker
    && schemaMarker.minReader > supportedReaderVersion
    && (agentsSqliteEnabled || Boolean(marker?.authoritative) || Boolean(schemaMarker.sqliteOnlyFeatures?.includes('agents_sqlite')))
  ) {
    return {
      refused: true,
      reason: 'schema_too_new',
      message: formatOlderBuildCutoverRefusalMessage({
        dataDir,
        supportedReaderVersion,
        requiredReaderVersion: schemaMarker.minReader,
        cutoverSnapshotPath: marker?.cutoverSnapshotPath,
        cutoverAt: marker?.cutoverAt,
      }),
      ...(marker ? { marker } : {}),
    };
  }

  return { refused: false, ...(marker ? { marker } : {}) };
}
