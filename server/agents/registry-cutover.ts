import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  AGENTS_CUTOVER_TRANSITION_FILE,
  AGENTS_SQLITE_AUTHORITY_FILE,
  LATTICE_AUTHORITY_MIN_READER,
  LATTICE_STORE,
  agentsAuthorityMarkerPath,
  agentsCutoverTransitionPath,
  checkAgentsCutoverCompatibility,
  doAgentsCutoverMarkersMatch,
  formatOlderBuildCutoverRefusalMessage,
  inspectAgentsAuthorityMarker,
  readAgentsAuthorityMarker,
  readAgentsCutoverTransition,
  readLatticeSchemaMarker,
  removeAgentsCutoverTransition,
  writeAgentsCutoverTransition,
  type AgentsCutoverCompatibilityResult,
  type AgentsCutoverTransitionRecord,
  type AgentsSqliteAuthorityMarker,
  type LatticeSchemaMarker,
} from '../db/data-schema.js';
import { LatticeDb } from '../db/lattice-db.js';
import { getOpenPersistenceOwner } from '../db/persistence-owner.js';
import { writeFileDurable } from '../lib/durable-write.js';
import { exportSqliteAgentsToJson, parseAuthoritativeOrchestrationStateStrict } from './registry-export.js';

export const AGENTS_SQLITE_FEATURE = 'agents_sqlite' as const;
export const AGENTS_SQLITE_AUTHORITATIVE_META_KEY = 'agents_sqlite_authoritative' as const;
export const AGENTS_SQLITE_AUTHORITY_JSON_META_KEY = 'agents_sqlite:authority' as const;
export {
  AGENTS_CUTOVER_TRANSITION_FILE,
  AGENTS_SQLITE_AUTHORITY_FILE,
  agentsAuthorityMarkerPath,
  agentsCutoverTransitionPath,
  checkAgentsCutoverCompatibility,
  formatOlderBuildCutoverRefusalMessage,
  inspectAgentsAuthorityMarker,
  readAgentsAuthorityMarker,
  readAgentsCutoverTransition,
  removeAgentsCutoverTransition,
  writeAgentsCutoverTransition,
  type AgentsCutoverCompatibilityResult,
  type AgentsCutoverTransitionRecord,
  type AgentsSqliteAuthorityMarker,
};

const LEGACY_ORCH_SCHEMA_VERSION = 7;

export interface AgentsCutoverSnapshotFileEntry {
  readonly relativePath: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

export interface AgentsCutoverSnapshotManifest {
  readonly version: 1;
  readonly kind: 'agents-sqlite-cutover-snapshot';
  readonly createdAt: string;
  readonly dataDir: string;
  readonly minReaderVersion: number;
  readonly files: readonly AgentsCutoverSnapshotFileEntry[];
  readonly agentsExportSha256: string;
  readonly recoveryInstructions: readonly string[];
}

export interface ExecuteAgentsCutoverOptions {
  readonly db?: LatticeDb;
  readonly now?: () => Date;
  /**
   * When true (default), writes and verifies a non-destructive schema-version fence into `orchestration/state.json`
   * ONLY AFTER the original pre-cutover `state.json` has been snapshotted and SHA-256 verified, and BEFORE
   * committing SQLite authority, so older builds refuse to overwrite the folder with zero two-writable-authorities window.
   */
  readonly fenceLegacyStateJson?: boolean;
  /** Optional test fault-injection hook invoked immediately before writing the legacy `state.json` fence. */
  readonly onBeforeFenceWrite?: (statePath: string) => void;
  /** Optional test fault-injection hook invoked after writing & verifying the `state.json` fence, BEFORE advancing the transition journal from `state: 'fencing'` to `state: 'fenced'`. */
  readonly onAfterFenceWriteBeforeFencedJournal?: (statePath: string) => void;
  /** Optional test fault-injection hook invoked after fencing `state.json` and recording `state: 'fenced'`, BEFORE committing SQLite authority. */
  readonly onAfterFenceBeforeDbCommit?: (statePath: string) => void;
  /** Optional test fault-injection hook invoked after committing SQLite authority and recording `state: 'committed'`, BEFORE writing `agents-sqlite-authority.json` and removing the transition journal. */
  readonly onAfterDbCommitBeforeJournalRemove?: (marker: AgentsSqliteAuthorityMarker) => void;
}

export type RecoverInterruptedAgentsCutoverResult =
  | { readonly outcome: 'none' }
  | { readonly outcome: 'completed'; readonly marker: AgentsSqliteAuthorityMarker; readonly detail: string }
  | {
      readonly outcome: 'undone';
      readonly compatibilityRestored: boolean;
      readonly retainedMinReader: number;
      readonly detail: string;
    }
  | { readonly outcome: 'refused'; readonly reason: string; readonly retainedMinReader?: number };

export interface ExecuteAgentsCutoverResult {
  readonly cutoverAt: string;
  readonly snapshotDir: string;
  readonly manifestPath: string;
  readonly manifestSha256: string;
  readonly agentsExportPath: string;
  readonly agentsExportSha256: string;
  readonly authorityMarkerPath: string;
  readonly marker: AgentsSqliteAuthorityMarker;
  readonly manifest: AgentsCutoverSnapshotManifest;
}

function sha256Bytes(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function copyFileAtomicVerified(srcPath: string, dstPath: string): { readonly sha256: string; readonly sizeBytes: number } {
  const bytes = fs.readFileSync(srcPath);
  const expectedSha256 = sha256Bytes(bytes);
  fs.mkdirSync(path.dirname(dstPath), { recursive: true });
  writeFileDurable(dstPath, bytes);
  const writtenBytes = fs.readFileSync(dstPath);
  const actualSha256 = sha256Bytes(writtenBytes);
  if (actualSha256 !== expectedSha256) {
    throw new Error(`Cutover snapshot copy failed SHA-256 verification for ${dstPath}`);
  }
  return { sha256: actualSha256, sizeBytes: writtenBytes.length };
}

function formatSnapshotStamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-');
}

/**
 * Executes Stage 3B cutover preparation on a data folder (strictly opt-in; NEVER called by default):
 * 1. Takes an atomic, SHA-256-verified pre-cutover snapshot of legacy JSON stores + lossless SQLite JSON export.
 * 2. Durably marks `agents_sqlite` in `data/lattice/schema.json` (`ignoredByOlder: false`, `minReader: LATTICE_SCHEMA_VERSION`).
 * 3. Records durable SQLite authority metadata and `data/lattice/agents-sqlite-authority.json`.
 * 4. Optionally fences `orchestration/state.json` (after verified snapshot) so even builds predating this marker refuse to write.
 */
export function executeAgentsSqliteCutover(
  dataDir: string,
  options: ExecuteAgentsCutoverOptions = {},
): ExecuteAgentsCutoverResult {
  const now = options.now ?? (() => new Date());
  const nowDate = now();
  const cutoverId = randomUUID();
  const cutoverAt = nowDate.toISOString();
  const fenceLegacyStateJson = options.fenceLegacyStateJson ?? true;

  const openOwner = options.db ? undefined : getOpenPersistenceOwner(dataDir);
  const ownedDb = options.db || openOwner?.isOpen ? undefined : LatticeDb.open(dataDir);
  const db = options.db ?? (openOwner?.isOpen ? openOwner.db : ownedDb!);

  try {
    // Capture pre-transition compatibility boundary BEFORE marking `agents_sqlite` so an aborted or
    // demonstrably uncommitted cutover can restore the prior compatibility floor safely (Orion/Aura P-2).
    let priorSchemaMarker: LatticeSchemaMarker | null = null;
    try {
      priorSchemaMarker = readLatticeSchemaMarker(dataDir) ?? null;
    } catch {
      priorSchemaMarker = null;
    }
    const priorUserVersion = Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);

    const snapshotDir = path.join(
      dataDir,
      LATTICE_STORE,
      'cutover-snapshots',
      `agents-cutover-${formatSnapshotStamp(nowDate)}`,
    );
    fs.mkdirSync(snapshotDir, { recursive: true });

    const candidateRelPaths = [
      path.join('orchestration', 'state.json'),
      path.join('orchestration', 'custody.json'),
      path.join('rooms', 'rooms.json'),
    ];
    const files: AgentsCutoverSnapshotFileEntry[] = [];
    let preCutoverStateSnapshotPath: string | undefined;
    let preCutoverStateSha256: string | undefined;
    for (const rel of candidateRelPaths) {
      const src = path.join(dataDir, rel);
      if (!fs.existsSync(src)) continue;
      const dst = path.join(snapshotDir, rel);
      const copied = copyFileAtomicVerified(src, dst);
      const normalizedRel = rel.split(path.sep).join('/');
      if (normalizedRel === 'orchestration/state.json') {
        preCutoverStateSnapshotPath = dst;
        preCutoverStateSha256 = copied.sha256;
      }
      files.push({
        relativePath: normalizedRel,
        sha256: copied.sha256,
        sizeBytes: copied.sizeBytes,
      });
    }
    const hadPreCutoverFile = Boolean(preCutoverStateSnapshotPath);

    const agentsExportPath = path.join(snapshotDir, 'agents-export.json');
    const exportRes = exportSqliteAgentsToJson(dataDir, {
      db,
      outputPath: agentsExportPath,
      now: () => nowDate,
    });
    files.push({
      relativePath: 'agents-export.json',
      sha256: exportRes.sha256,
      sizeBytes: fs.statSync(agentsExportPath).size,
    });

    const manifest: AgentsCutoverSnapshotManifest = {
      version: 1,
      kind: 'agents-sqlite-cutover-snapshot',
      createdAt: cutoverAt,
      dataDir,
      minReaderVersion: LATTICE_AUTHORITY_MIN_READER,
      files,
      agentsExportSha256: exportRes.sha256,
      recoveryInstructions: [
        'Re-open this data folder with a Lattice Aspect build that supports SQLite persistent-agent authority.',
        `To export SQLite agents and sessions to readable JSON: node scripts/export-agents-json.mjs --data-dir "${dataDir}"`,
        `To roll back before SQLite authority, restore the verified files from "${snapshotDir}".`,
      ],
    };

    const manifestPath = path.join(snapshotDir, 'snapshot-manifest.json');
    const manifestText = `${JSON.stringify(manifest, null, 2)}\n`;
    writeFileDurable(manifestPath, manifestText);
    const manifestSha256 = sha256Bytes(fs.readFileSync(manifestPath));

    // Pre-compute the exact intended legacy `orchestration/state.json` fence bytes and SHA-256 (100% read-only)
    // BEFORE writing the initial `state: 'fencing'` journal or raising reader floors (BA-R4-1).
    const statePath = path.join(dataDir, 'orchestration', 'state.json');
    let serializedFence: string | undefined;
    let expectedFencedStateSha256: string | undefined;
    if (fenceLegacyStateJson) {
      const agentsCutover = {
        authoritativeStore: 'sqlite',
        cutoverId,
        cutoverAt,
        cutoverSnapshotPath: snapshotDir,
        exportCommand: `node scripts/export-agents-json.mjs --data-dir "${dataDir}"`,
      };
      let fencedPayload: Record<string, unknown>;
      if (fs.existsSync(statePath)) {
        const rawText = fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, '');
        const parsed: unknown = JSON.parse(rawText);
        if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
          throw new Error('Existing orchestration/state.json is not a JSON object; refusing to commit SQLite authority without a verified legacy fence.');
        }
        const obj = parsed as Record<string, unknown>;
        const currentVersion = typeof obj.schemaVersion === 'number' ? obj.schemaVersion : LEGACY_ORCH_SCHEMA_VERSION;
        fencedPayload = {
          ...obj,
          schemaVersion: Math.max(currentVersion, LEGACY_ORCH_SCHEMA_VERSION + 1),
          agentsCutover,
        };
      } else {
        fencedPayload = {
          schemaVersion: LEGACY_ORCH_SCHEMA_VERSION + 1,
          bootCount: 0,
          managed: {
            version: 1,
            sessions: [],
            actions: [],
            events: [],
            requests: [],
            nextSeq: 1,
          },
          dispatches: [],
          roles: [],
          attentionMarks: {},
          usage: {},
          associations: [],
          links: [],
          relationsRev: 0,
          updatedAt: cutoverAt,
          agentsCutover,
        };
      }
      serializedFence = `${JSON.stringify(fencedPayload, null, 2)}\n`;
      expectedFencedStateSha256 = sha256Bytes(serializedFence);
    }

    // Step 2: Record durable transition (including expected fence SHA-256) before raising reader fences or
    // modifying state.json so any crash mid-transition can be safely recovered or refused fail-closed on next startup.
    writeAgentsCutoverTransition(dataDir, {
      version: 1,
      cutoverId,
      state: 'fencing',
      cutoverAt,
      snapshotDir,
      hadPreCutoverFile,
      ...(preCutoverStateSha256 ? { preCutoverStateSha256 } : {}),
      ...(expectedFencedStateSha256 ? { fencedStateSha256: expectedFencedStateSha256 } : {}),
      priorSchemaMarker,
      priorUserVersion,
    });

    // Step 3: Durably flip schema.json (`ignoredByOlder: false`, `minReader: LATTICE_SCHEMA_VERSION`) AND
    // raise SQLite `PRAGMA user_version = LATTICE_SCHEMA_VERSION` BEFORE fencing state.json or committing authority.
    db.markSqliteOnlyFeature(AGENTS_SQLITE_FEATURE);

    // Step 4: Write AND durably verify the legacy `orchestration/state.json` schema-8 fence BEFORE committing
    // SQLite authority. Never swallow parse/write failures; restore from verified pre-cutover snapshot +
    // restore pre-transition compatibility boundary on inline error.
    let fencedStateSha256: string | undefined;
    if (fenceLegacyStateJson) {
      try {
        if (!hadPreCutoverFile || !fs.existsSync(path.dirname(statePath))) {
          fs.mkdirSync(path.dirname(statePath), { recursive: true });
        }

        options.onBeforeFenceWrite?.(statePath);
        writeFileDurable(statePath, serializedFence!);

        const diskBytes = fs.readFileSync(statePath);
        const verified = JSON.parse(diskBytes.toString('utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
        const verifiedVersion = typeof verified.schemaVersion === 'number' ? verified.schemaVersion : 0;
        const verifiedCutover = verified.agentsCutover as Record<string, unknown> | undefined;
        if (
          verifiedVersion < LEGACY_ORCH_SCHEMA_VERSION + 1
          || verifiedCutover?.authoritativeStore !== 'sqlite'
          || verifiedCutover?.cutoverId !== cutoverId
          || sha256Bytes(diskBytes) !== expectedFencedStateSha256
        ) {
          throw new Error('orchestration/state.json failed post-write cutover fence verification; SQLite authority not committed.');
        }
        fencedStateSha256 = expectedFencedStateSha256;
      } catch (fenceErr) {
        let restoredCleanly = false;
        try {
          if (hadPreCutoverFile && preCutoverStateSnapshotPath && preCutoverStateSha256) {
            const currentMatchesPre = fs.existsSync(statePath)
              && sha256Bytes(fs.readFileSync(statePath)) === preCutoverStateSha256;
            if (!currentMatchesPre) {
              const snapBytes = fs.readFileSync(preCutoverStateSnapshotPath);
              writeFileDurable(statePath, snapBytes);
              if (sha256Bytes(fs.readFileSync(statePath)) !== preCutoverStateSha256) {
                throw new Error('Restored orchestration/state.json failed pre-cutover SHA-256 verification.');
              }
            }
            restoredCleanly = true;
          } else if (!hadPreCutoverFile) {
            if (fs.existsSync(statePath)) {
              fs.rmSync(statePath, { force: true });
            }
            restoredCleanly = !fs.existsSync(statePath);
          }
          if (restoredCleanly) {
            db.restoreSchemaCompatibilityBoundary({
              removedFeature: AGENTS_SQLITE_FEATURE,
              priorMarker: priorSchemaMarker,
              priorUserVersion,
            });
          }
        } catch {
          restoredCleanly = false;
        }
        if (restoredCleanly) {
          removeAgentsCutoverTransition(dataDir);
        } else {
          writeAgentsCutoverTransition(dataDir, {
            version: 1,
            cutoverId,
            state: 'failed',
            cutoverAt,
            snapshotDir,
            hadPreCutoverFile,
            ...(preCutoverStateSha256 ? { preCutoverStateSha256 } : {}),
            ...(expectedFencedStateSha256 ? { fencedStateSha256: expectedFencedStateSha256 } : {}),
            priorSchemaMarker,
            priorUserVersion,
            error: fenceErr instanceof Error ? fenceErr.message : String(fenceErr),
          });
        }
        throw fenceErr;
      }
      options.onAfterFenceWriteBeforeFencedJournal?.(statePath);
    }

    // Step 5: Record `state: 'fenced'` with verified `fencedStateSha256` BEFORE committing SQLite authority.
    writeAgentsCutoverTransition(dataDir, {
      version: 1,
      cutoverId,
      state: 'fenced',
      cutoverAt,
      snapshotDir,
      hadPreCutoverFile,
      ...(preCutoverStateSha256 ? { preCutoverStateSha256 } : {}),
      ...(fencedStateSha256 ? { fencedStateSha256 } : {}),
      priorSchemaMarker,
      priorUserVersion,
    });
    options.onAfterFenceBeforeDbCommit?.(statePath);

    const marker: AgentsSqliteAuthorityMarker = {
      version: 1,
      authoritative: true,
      cutoverId,
      cutoverAt,
      updatedAt: cutoverAt,
      minReaderVersion: LATTICE_AUTHORITY_MIN_READER,
      cutoverSnapshotPath: snapshotDir,
      snapshotManifestPath: manifestPath,
      snapshotManifestSha256: manifestSha256,
      agentsExportPath,
      agentsExportSha256: exportRes.sha256,
      ...(fencedStateSha256 ? { fencedStateSha256 } : {}),
    };

    db.transaction((raw) => {
      raw
        .prepare('INSERT INTO metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(AGENTS_SQLITE_AUTHORITATIVE_META_KEY, '1');
      raw
        .prepare('INSERT INTO metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
        .run(AGENTS_SQLITE_AUTHORITY_JSON_META_KEY, JSON.stringify(marker));
    });

    writeAgentsCutoverTransition(dataDir, {
      version: 1,
      cutoverId,
      state: 'committed',
      cutoverAt,
      snapshotDir,
      hadPreCutoverFile,
      ...(preCutoverStateSha256 ? { preCutoverStateSha256 } : {}),
      ...(fencedStateSha256 ? { fencedStateSha256 } : {}),
      priorSchemaMarker,
      priorUserVersion,
    });
    options.onAfterDbCommitBeforeJournalRemove?.(marker);

    const authorityMarkerPath = agentsAuthorityMarkerPath(dataDir);
    writeFileDurable(authorityMarkerPath, `${JSON.stringify(marker, null, 2)}\n`);
    removeAgentsCutoverTransition(dataDir);

    return {
      cutoverAt,
      snapshotDir,
      manifestPath,
      manifestSha256,
      agentsExportPath,
      agentsExportSha256: exportRes.sha256,
      authorityMarkerPath,
      marker,
      manifest,
    };
  } finally {
    if (ownedDb) {
      try {
        ownedDb.close();
      } catch {
        // ignore close errors
      }
    }
  }
}

function inspectStateJsonForRecovery(statePath: string): {
  readonly exists: boolean;
  readonly fenced: boolean;
  readonly cutoverId?: string;
  readonly sha256?: string;
} {
  if (!fs.existsSync(statePath)) return { exists: false, fenced: false };
  try {
    const bytes = fs.readFileSync(statePath);
    const sha256 = sha256Bytes(bytes);
    const parsed = JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    const v = typeof parsed?.schemaVersion === 'number' ? parsed.schemaVersion : 0;
    const cutover = parsed?.agentsCutover as Record<string, unknown> | undefined;
    const cutoverId = typeof cutover?.cutoverId === 'string' && cutover.cutoverId.trim() ? cutover.cutoverId.trim() : undefined;
    return {
      exists: true,
      fenced: v > LEGACY_ORCH_SCHEMA_VERSION && cutover?.authoritativeStore === 'sqlite',
      ...(cutoverId ? { cutoverId } : {}),
      sha256,
    };
  } catch {
    try {
      return { exists: true, fenced: false, sha256: sha256Bytes(fs.readFileSync(statePath)) };
    } catch {
      return { exists: true, fenced: false };
    }
  }
}

function probeDbAuthorityForRecovery(db: LatticeDb): {
  readonly status: 'authoritative' | 'not_authoritative' | 'error';
  readonly marker?: AgentsSqliteAuthorityMarker;
  readonly error?: string;
} {
  try {
    const authRow = db.rawDb
      .prepare('SELECT value FROM metadata WHERE key = ?')
      .get(AGENTS_SQLITE_AUTHORITATIVE_META_KEY) as { value?: unknown } | undefined;
    const jsonRow = db.rawDb
      .prepare('SELECT value FROM metadata WHERE key = ?')
      .get(AGENTS_SQLITE_AUTHORITY_JSON_META_KEY) as { value?: unknown } | undefined;

    let marker: AgentsSqliteAuthorityMarker | undefined;
    if (jsonRow?.value !== undefined) {
      if (typeof jsonRow.value !== 'string') {
        return { status: 'error', error: 'SQLite agents_sqlite:authority metadata is not a string' };
      }
      const parsed: unknown = JSON.parse(jsonRow.value);
      if (
        !parsed
        || typeof parsed !== 'object'
        || (parsed as { version?: unknown }).version !== 1
        || typeof (parsed as { authoritative?: unknown }).authoritative !== 'boolean'
      ) {
        return { status: 'error', error: 'Malformed SQLite agents_sqlite:authority metadata record' };
      }
      marker = parsed as AgentsSqliteAuthorityMarker;
    }

    const flagVal = authRow?.value;
    if (flagVal !== undefined && flagVal !== '0' && flagVal !== '1') {
      return { status: 'error', error: `Unexpected SQLite agents_sqlite_authoritative flag value: ${String(flagVal)}` };
    }
    if (flagVal === '1' && marker && marker.authoritative === false) {
      return { status: 'error', error: 'Contradictory SQLite authority metadata (flag=1 while marker.authoritative=false)' };
    }
    if (flagVal === '0' && marker && marker.authoritative === true) {
      return { status: 'error', error: 'Contradictory SQLite authority metadata (flag=0 while marker.authoritative=true)' };
    }
    if (flagVal === '1' || marker?.authoritative === true) {
      return { status: 'authoritative', ...(marker ? { marker } : {}) };
    }
    return { status: 'not_authoritative', ...(marker ? { marker } : {}) };
  } catch (err) {
    return {
      status: 'error',
      error: err instanceof Error ? err.message : String(err),
    };
  }
}

/**
 * Safe, idempotent guarded recovery for an interrupted Stage 3B agents SQLite cutover (Orion/Aura P-2).
 * MUST run under exclusive writer custody (`db` open read-write).
 * - Case A (Completed commit + lingering journal): verifies DB authority, cutoverId, strict full state,
 *   fenced `state.json` hash, and v6 schema marker; syncs `agents-sqlite-authority.json` and removes journal.
 * - Case B (Demonstrably uncommitted — crash before or after fence, before DB commit): verifies DB is NOT
 *   authoritative, verifies `state.json` and snapshot SHA-256, restores `state.json` (or removes fresh fence),
 *   clears staged uncommitted `agents_store:*` metadata, restores pre-transition compatibility boundary
 *   (preserving v6 if `rooms_sqlite` or another v6 feature remains active), and removes journal.
 * - Case C (Ambiguous / corrupt / unprovable): refuses fail-closed leaving journal intact.
 */
export function recoverInterruptedAgentsCutover(
  dataDir: string,
  db: LatticeDb,
): RecoverInterruptedAgentsCutoverResult {
  const transitionInfo = readAgentsCutoverTransition(dataDir);
  if (!transitionInfo.present) {
    return { outcome: 'none' };
  }
  if (transitionInfo.unreadable || !transitionInfo.record) {
    return {
      outcome: 'refused',
      reason: 'Interrupted agents cutover transition journal (data/lattice/agents-cutover-transition.json) is unreadable or malformed; leaving journal intact.',
    };
  }
  if (db.readOnly || db.schemaTooNew) {
    return {
      outcome: 'refused',
      reason: 'Cannot run interrupted agents cutover recovery while SQLite database is read-only or schemaTooNew.',
    };
  }

  const transition = transitionInfo.record;
  if (!transition.cutoverId) {
    return {
      outcome: 'refused',
      reason: 'Interrupted agents cutover transition journal is missing cutoverId identity; refusing automatic recovery and retaining journal.',
    };
  }

  const probe = probeDbAuthorityForRecovery(db);
  if (probe.status === 'error') {
    return {
      outcome: 'refused',
      reason: `Unable to verify SQLite authority metadata during interrupted cutover recovery (${probe.error ?? 'unknown error'}).`,
    };
  }

  const statePath = path.join(dataDir, 'orchestration', 'state.json');
  const stateFence = inspectStateJsonForRecovery(statePath);
  const fileMarkerInfo = inspectAgentsAuthorityMarker(dataDir);
  let schemaMarker: LatticeSchemaMarker | undefined;
  try {
    schemaMarker = readLatticeSchemaMarker(dataDir);
  } catch {
    schemaMarker = undefined;
  }
  const retainedMinReader = schemaMarker?.minReader;

  // Case A: Completed DB commit + lingering transition journal.
  if (probe.status === 'authoritative') {
    const dbMarker = probe.marker;
    if (!dbMarker || dbMarker.authoritative !== true) {
      return {
        outcome: 'refused',
        reason: 'SQLite agents_sqlite_authoritative is 1, but agents_sqlite:authority metadata is missing or non-authoritative.',
        ...(retainedMinReader ? { retainedMinReader } : {}),
      };
    }
    if (dbMarker.cutoverId !== transition.cutoverId || dbMarker.cutoverAt !== transition.cutoverAt) {
      return {
        outcome: 'refused',
        reason: `Transition journal cutover identity (${transition.cutoverId} / ${transition.cutoverAt}) does not match committed SQLite authority (${dbMarker.cutoverId ?? 'none'} / ${dbMarker.cutoverAt}).`,
        ...(retainedMinReader ? { retainedMinReader } : {}),
      };
    }
    if (!dbMarker.fencedStateSha256) {
      return {
        outcome: 'refused',
        reason: 'Committed SQLite authority marker is missing fencedStateSha256; cannot verify fence agreement.',
        ...(retainedMinReader ? { retainedMinReader } : {}),
      };
    }
    if (transition.fencedStateSha256 && transition.fencedStateSha256 !== dbMarker.fencedStateSha256) {
      return {
        outcome: 'refused',
        reason: 'Transition journal fencedStateSha256 disagrees with committed SQLite authority marker.',
        ...(retainedMinReader ? { retainedMinReader } : {}),
      };
    }
    if (!stateFence.fenced || stateFence.sha256 !== dbMarker.fencedStateSha256) {
      return {
        outcome: 'refused',
        reason: 'orchestration/state.json does not match the committed SQLite cutover fence SHA-256.',
        ...(retainedMinReader ? { retainedMinReader } : {}),
      };
    }
    if (stateFence.cutoverId && stateFence.cutoverId !== dbMarker.cutoverId) {
      return {
        outcome: 'refused',
        reason: 'orchestration/state.json agentsCutover.cutoverId disagrees with committed SQLite authority marker.',
        ...(retainedMinReader ? { retainedMinReader } : {}),
      };
    }
    if (!schemaMarker || schemaMarker.ignoredByOlder || schemaMarker.minReader < LATTICE_AUTHORITY_MIN_READER) {
      return {
        outcome: 'refused',
        reason: `data/lattice/schema.json does not enforce minReader >= ${LATTICE_AUTHORITY_MIN_READER} and ignoredByOlder: false for committed SQLite authority.`,
        ...(retainedMinReader ? { retainedMinReader } : {}),
      };
    }
    const userVersion = Number((db.rawDb.prepare('PRAGMA user_version').get() as { user_version: number }).user_version);
    if (userVersion < LATTICE_AUTHORITY_MIN_READER) {
      return {
        outcome: 'refused',
        reason: `SQLite PRAGMA user_version (${userVersion}) is below required ${LATTICE_AUTHORITY_MIN_READER} for committed authority.`,
        ...(retainedMinReader ? { retainedMinReader } : {}),
      };
    }
    if (fileMarkerInfo.unreadable) {
      return {
        outcome: 'refused',
        reason: 'On-disk data/lattice/agents-sqlite-authority.json is unreadable; refusing to overwrite during cutover recovery.',
        ...(retainedMinReader ? { retainedMinReader } : {}),
      };
    }
    if (fileMarkerInfo.marker?.authoritative === true && !doAgentsCutoverMarkersMatch(dbMarker, fileMarkerInfo.marker).match) {
      return {
        outcome: 'refused',
        reason: 'On-disk agents-sqlite-authority.json is authoritative for a different cutover than committed SQLite metadata.',
        ...(retainedMinReader ? { retainedMinReader } : {}),
      };
    }
    try {
      const stateRow = db.rawDb
        .prepare("SELECT value FROM metadata WHERE key = 'agents_store:orchestration_state'")
        .get() as { value?: unknown } | undefined;
      parseAuthoritativeOrchestrationStateStrict(
        typeof stateRow?.value === 'string' ? stateRow.value : undefined,
        `interrupted cutover completion for "${dataDir}"`,
      );
    } catch (err) {
      return {
        outcome: 'refused',
        reason: `Committed SQLite authority failed strict authoritative orchestration state validation: ${err instanceof Error ? err.message : String(err)}`,
        ...(retainedMinReader ? { retainedMinReader } : {}),
      };
    }

    try {
      writeFileDurable(agentsAuthorityMarkerPath(dataDir), `${JSON.stringify(dbMarker, null, 2)}\n`);
      fs.rmSync(agentsCutoverTransitionPath(dataDir), { force: true });
      if (fs.existsSync(agentsCutoverTransitionPath(dataDir))) {
        return {
          outcome: 'refused',
          reason: 'Synced agents-sqlite-authority.json but failed to remove agents-cutover-transition.json.',
          ...(retainedMinReader ? { retainedMinReader } : {}),
        };
      }
    } catch (err) {
      return {
        outcome: 'refused',
        reason: `Failed to finish committed cutover recovery: ${err instanceof Error ? err.message : String(err)}`,
        ...(retainedMinReader ? { retainedMinReader } : {}),
      };
    }

    return {
      outcome: 'completed',
      marker: dbMarker,
      detail: `Completed interrupted agents SQLite cutover (${dbMarker.cutoverId}): synced agents-sqlite-authority.json and cleared transition journal.`,
    };
  }

  // Case B: Demonstrably uncommitted cutover (crash before OR after fence write, BEFORE DB commit).
  if (transition.state === 'committed') {
    return {
      outcome: 'refused',
      reason: 'Transition journal reports state "committed" while SQLite is not authoritative; refusing automatic recovery and retaining journal.',
      ...(retainedMinReader ? { retainedMinReader } : {}),
    };
  }
  if (fileMarkerInfo.unreadable || fileMarkerInfo.marker?.authoritative === true) {
    return {
      outcome: 'refused',
      reason: 'On-disk agents-sqlite-authority.json is unreadable or claims authoritative: true while SQLite is not authoritative.',
      ...(retainedMinReader ? { retainedMinReader } : {}),
    };
  }
  if (typeof transition.hadPreCutoverFile !== 'boolean') {
    return {
      outcome: 'refused',
      reason: 'Transition journal does not record hadPreCutoverFile; cannot safely prove pre-cutover state.json origin.',
      ...(retainedMinReader ? { retainedMinReader } : {}),
    };
  }

  const matchesExpectedFence = Boolean(
    stateFence.exists
    && stateFence.fenced
    && stateFence.cutoverId === transition.cutoverId
    && typeof transition.fencedStateSha256 === 'string'
    && transition.fencedStateSha256.length > 0
    && stateFence.sha256 === transition.fencedStateSha256,
  );

  let verifiedSnapshotBytes: Buffer | undefined;
  if (transition.hadPreCutoverFile) {
    if (!transition.preCutoverStateSha256) {
      return {
        outcome: 'refused',
        reason: 'Transition journal indicates a pre-cutover state.json existed but is missing preCutoverStateSha256.',
        ...(retainedMinReader ? { retainedMinReader } : {}),
      };
    }
    const snapStatePath = path.join(transition.snapshotDir, 'orchestration', 'state.json');
    if (!fs.existsSync(snapStatePath)) {
      return {
        outcome: 'refused',
        reason: `Pre-cutover state.json snapshot is missing at "${snapStatePath}"; refusing destructive undo and retaining journal.`,
        ...(retainedMinReader ? { retainedMinReader } : {}),
      };
    }
    const snapBytes = fs.readFileSync(snapStatePath);
    if (sha256Bytes(snapBytes) !== transition.preCutoverStateSha256) {
      return {
        outcome: 'refused',
        reason: `Pre-cutover state.json snapshot at "${snapStatePath}" failed SHA-256 verification; refusing undo and retaining journal.`,
        ...(retainedMinReader ? { retainedMinReader } : {}),
      };
    }
    const matchesPreCutover = stateFence.exists && stateFence.sha256 === transition.preCutoverStateSha256;
    if (!matchesPreCutover && !matchesExpectedFence) {
      return {
        outcome: 'refused',
        reason: 'Current orchestration/state.json matches neither preCutoverStateSha256 nor this cutover attempt\'s verified fence; refusing undo and retaining journal.',
        ...(retainedMinReader ? { retainedMinReader } : {}),
      };
    }
    verifiedSnapshotBytes = snapBytes;
  } else if (stateFence.exists && !matchesExpectedFence) {
    return {
      outcome: 'refused',
      reason: 'Current orchestration/state.json exists with unexpected content although no pre-cutover file existed; refusing undo and retaining journal.',
      ...(retainedMinReader ? { retainedMinReader } : {}),
    };
  }

  try {
    if (transition.hadPreCutoverFile && verifiedSnapshotBytes && transition.preCutoverStateSha256) {
      if (stateFence.sha256 !== transition.preCutoverStateSha256) {
        writeFileDurable(statePath, verifiedSnapshotBytes);
        const restoredSha = sha256Bytes(fs.readFileSync(statePath));
        if (restoredSha !== transition.preCutoverStateSha256) {
          return {
            outcome: 'refused',
            reason: 'Restored orchestration/state.json failed post-write SHA-256 verification against preCutoverStateSha256.',
            ...(retainedMinReader ? { retainedMinReader } : {}),
          };
        }
      }
    } else if (!transition.hadPreCutoverFile && fs.existsSync(statePath)) {
      fs.rmSync(statePath, { force: true });
      if (fs.existsSync(statePath)) {
        return {
          outcome: 'refused',
          reason: 'Failed to remove freshly fenced orchestration/state.json during uncommitted cutover undo.',
          ...(retainedMinReader ? { retainedMinReader } : {}),
        };
      }
    }

    // Clear staged uncommitted agents_store:* metadata (safe because SQLite never committed authority).
    db.transaction((raw) => {
      raw.prepare("DELETE FROM metadata WHERE key IN ('agents_store:initialized', 'agents_store:orchestration_state')").run();
    });

    const compat = db.restoreSchemaCompatibilityBoundary({
      removedFeature: AGENTS_SQLITE_FEATURE,
      priorMarker: transition.priorSchemaMarker,
      priorUserVersion: transition.priorUserVersion,
    });

    fs.rmSync(agentsCutoverTransitionPath(dataDir), { force: true });
    if (fs.existsSync(agentsCutoverTransitionPath(dataDir))) {
      return {
        outcome: 'refused',
        reason: 'Undid uncommitted cutover state but failed to remove agents-cutover-transition.json.',
        retainedMinReader: compat.retainedMinReader,
      };
    }

    return {
      outcome: 'undone',
      compatibilityRestored: compat.restored,
      retainedMinReader: compat.retainedMinReader,
      detail: `Undid uncommitted interrupted agents SQLite cutover (${transition.cutoverId}): restored orchestration/state.json, removed transition journal, and ${compat.restored ? `restored compatibility boundary to minReader ${compat.retainedMinReader}` : `retained compatibility boundary minReader ${compat.retainedMinReader} (${compat.reason ?? 'active store'})`}.`,
    };
  } catch (err) {
    return {
      outcome: 'refused',
      reason: `Failed to undo uncommitted agents cutover: ${err instanceof Error ? err.message : String(err)}`,
      ...(retainedMinReader ? { retainedMinReader } : {}),
    };
  }
}
