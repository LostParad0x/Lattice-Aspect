import fs from 'node:fs';
import { recoverRollback, rollbackJournalPath } from '../db/agents-rollback.mjs';
import path from 'node:path';
import { renameWithRetry, writeFileDurable, writeFileDurableAsync } from '../lib/durable-write.js';
import type { DispatchRecord, ProjectRole } from '../../shared/orchestration.js';
import type { CollaborationLink, ProjectAssociation } from '../../shared/canvas.js';
import { nowIso } from '../lib/ids.js';
import { emptyManaged, type CustodyRecord, type ManagedState } from '../../shared/unified.js';
import type { ManagedCustodyReader } from '../agents/managed/projected-custody.js';
import { ManagedHistory } from './managed-history.js';
import {
  LATTICE_AUTHORITY_MIN_READER,
  LATTICE_SCHEMA_VERSION,
  LATTICE_STORE,
  checkAgentsCutoverCompatibility,
  doAgentsCutoverMarkersMatch,
  formatOlderBuildCutoverRefusalMessage,
  inspectAgentsAuthorityMarker,
  readAgentsAuthorityMarker,
  readAgentsCutoverTransition,
  readLatticeSchemaMarker,
  type AgentsCutoverCompatibilityResult,
} from '../db/data-schema.js';
import { LatticeDb } from '../db/lattice-db.js';
import { readLegacyTeamParticipantHints, upsertSingleShadowManagedSession } from '../db/shadow-import.js';
import { getOpenOrStartingPersistenceDb } from '../db/persistence-owner.js';
import type { AgentsAuthoritySummary } from '../native-hosts/manager.js';
import { recoverInterruptedAgentsCutover } from '../agents/registry-cutover.js';
import {
  ensureAgentsSqliteCutover,
  isStateJsonFencedForAgentsSqlite,
  loadOrchestrationStateFromSqlite,
  reconcileManagedIdentities,
  readShadowIdentityHolds,
  probeAgentsSqliteAuthority,
  probeAgentsSqliteAuthoritativeReadOnly,
  saveOrchestrationStateToSqlite,
} from '../agents/managed/sqlite-store.js';

/**
 * The outbox's own durable state, beside the workspace in the same data folder (data/orchestration/). It is kept apart
 * from workspace.json on purpose:
 *  - workspace.json stays at schema 2, so an older Agentic OS build still reads it and simply ignores this folder;
 *  - this file has its own schema version. A file written by a newer build is never overwritten: orchestration stays
 *    off, read-only, until that build runs again;
 *  - every write goes to a temporary file that is flushed to disk, the current file is copied to state.json.bak, and
 *    the temporary file is renamed over it. A crash leaves the old file, the new one, or (if the rename itself is lost)
 *    the backup, never a half-written file. An unreadable file is set aside, never deleted.
 * State and the activity log (events.jsonl) are separate files, so writing both is not one transaction. The rule:
 * state first, then the event, and every record carries the last revision an event was written for (eventRev). On start
 * the service writes any missing event once, with a deterministic id (see service.ts, reconcileEvents).
 * Records that are finished and older than the hot set move to archive.jsonl: reads stay bounded, nothing is deleted.
 */

/** 2 (2026-10-04, the Canvas): adds project associations and collaboration links (relationships the owner makes).
 * 7 (2026-10-10): managed sessions carry a versioned access contract (shared/access.ts). Builds that read schema 6 do
 * not understand Project Restricted's development tools, and the oldest ignore `access` entirely, so they must not run
 * these sessions: they read schema 7 as newer and keep orchestration (all managed execution) off, leaving the file
 * untouched for the build that wrote it. A deliberate per-session downgrade is the rollback script's job. */
export const ORCH_SCHEMA = 7;
/** Dispatch records kept in the state file; finished ones beyond this move to the archive. */
export const HOT_LIMIT = 300;

export interface AttentionMark {
  state: 'acknowledged' | 'snoozed' | 'resolved';
  at: string;
  until?: string;
}

export interface OrchestrationState {
  /** Managed sessions and their command ledger share the existing operational store. */
  managed: ManagedState;
  schemaVersion: number;
  /** How many times the service has started on this state. */
  bootCount: number;
  dispatches: DispatchRecord[];
  roles: ProjectRole[];
  /** Acknowledged, snoozed or resolved attention items, by their stable key. */
  attentionMarks: Record<string, AttentionMark>;
  /** The newest rate-limit reports Agentic OS saw from each provider, as the provider gave them. */
  usage: {
    claude?: { observedAt: string; info: Record<string, unknown> };
    codex?: { observedAt: string; info: Record<string, unknown> };
    /** Claude reports one limit per event (five_hour, seven_day...): the newest report of each, so a weekly reading survives the 5-hour ones. */
    claudeWindows?: Record<string, { observedAt: string; info: Record<string, unknown> }>;
  };
  /** Agents shown as taking part in projects (removals stay as tombstones). Changes nothing about the sessions. */
  associations: ProjectAssociation[];
  /** "Review with" and "collaborate with" links between agents. They send nothing. */
  links: CollaborationLink[];
  /** Increments on every relationship change, so a stale window's change is noticed rather than applied. */
  relationsRev: number;
  updatedAt: string;
}

export function emptyOrchestration(): OrchestrationState {
  return { schemaVersion: ORCH_SCHEMA, managed: emptyManaged(), bootCount: 0, dispatches: [], roles: [], attentionMarks: {}, usage: {}, associations: [], links: [], relationsRev: 0, updatedAt: nowIso() };
}

type Migration = (state: any) => any;

/** Migrations run in order from the stored version to ORCH_SCHEMA. Each writes a copy of the old file first. */
const MIGRATIONS: Record<number, Migration> = {
  // 0 -> 1: a file without a version (none was ever written by a release): fill the collections.
  0: (s) => ({ ...emptyOrchestration(), ...s, schemaVersion: 1 }),
  // 1 -> 2: the Canvas's relationships, empty to begin with. A schema 1 build reads a schema 2 file as newer and leaves
  // it untouched (orchestration off there); state.json.v1.bak is the file as that build last wrote it.
  1: (s) => ({ ...s, associations: Array.isArray(s.associations) ? s.associations : [], links: Array.isArray(s.links) ? s.links : [], relationsRev: typeof s.relationsRev === 'number' ? s.relationsRev : 0, schemaVersion: 2 }),
  2: (s) => ({ ...s, managed: emptyManaged(), schemaVersion: 3 }),
  3: (s) => ({ ...s, schemaVersion: 4 }),
  4: (s) => ({ ...s, schemaVersion: 5 }),
  5: (s) => ({ ...s, schemaVersion: 6 }),
  // 6 -> 7: Project Restricted chosen before contracts existed was project-only (contract 1); record exactly that, so
  // nothing gains a development tool by migrating. state.json.v6.bak is the file as the schema 6 build last wrote it.
  6: (s) => ({ ...s, managed: s.managed && Array.isArray(s.managed.sessions) ? { ...s.managed, sessions: s.managed.sessions.map((session: any) => session?.config?.access === 'restricted' && session.config.accessContract === undefined ? { ...session, config: { ...session.config, accessContract: 1 } } : session) } : s.managed, schemaVersion: 7 }),
};

const TERMINAL = new Set(['acknowledged', 'failed', 'cancelled']);

/** The file write, replaceable in tests (to fail on purpose and check that nothing is sent). */
export type DurableWriter = (file: string, text: string) => void;

/** Write `text` to `file` crash-safely: flushed temp file, backup of the current file, then an atomic rename. The core
 * is lib/durable-write.ts (2026-11-20); this keeps the outbox's behaviour, a `.bak` on every write. */
export function writeDurable(file: string, text: string): void {
  writeFileDurable(file, text, { backup: true });
}

export async function writeDurableAsync(file: string, text: string): Promise<void> {
  await writeFileDurableAsync(file, text, { backup: true });
}

// The rename that retries while Windows refuses it for a moment; it lives with the write now and stays importable here.
export { renameWithRetry };

/** Roll back fields without replacing records retained by other store users and live runtime callbacks. */
function restoreInPlace(target: any, saved: any, originals: WeakMap<object, any>): any {
  target = saved && typeof saved === 'object' ? originals.get(saved) ?? target : target;
  if (target === saved) return target;
  if (!target || !saved || typeof target !== 'object' || typeof saved !== 'object') return saved;
  if (Array.isArray(saved)) {
    if (!Array.isArray(target)) return saved;
    const byId = new Map(target.filter((v: any) => v && typeof v === 'object' && v.id).map((v: any) => [v.id, v]));
    const restored = saved.map((value: any, i: number) => restoreInPlace(value?.id ? byId.get(value.id) : target[i], value, originals));
    target.splice(0, target.length, ...restored); return target;
  }
  for (const key of Object.keys(target)) if (!(key in saved)) delete target[key];
  for (const key of Object.keys(saved)) target[key] = restoreInPlace(target[key], saved[key], originals);
  return target;
}

export class OrchestrationStore {
  readonly dir: string;
  readonly file: string;
  readonly archiveFile: string;
  readonly managedHistory: ManagedHistory;
  state: OrchestrationState;
  /** True when the file was written by a newer build, or could not be read at all: nothing is written then. */
  readOnly = false;
  readOnlyReason?: string;
  /** Custody is independent durable authority; retain its referenced actions in the hot ledger. */
  protectedManagedActions: () => string[] = () => [];
  /** What loading found and did, in plain words (shown in Integrations). */
  readonly recovery: string[] = [];
  private readonly disputedIdentities = new Set<string>();
  private maintenance?: Promise<void>;
  private lastReclaim = 0;
  private lastCleanup = 0;
  maintenanceWarning?: string;

  private readonly dataDir: string;
  private readonly agentsSqliteEnabled: boolean;
  private sharedDbGetter?: () => LatticeDb | undefined;
  private managedCustody?: ManagedCustodyReader;
  private authoritySummary: AgentsAuthoritySummary = { backend: 'json', authoritativeStore: 'legacy-json' };

  constructor(
    dataDir: string,
    private readonly writer: DurableWriter = writeDurable,
    options: { recoveryValidation?: boolean; agentsSqliteEnabled?: boolean; sqliteDb?: LatticeDb | (() => LatticeDb | undefined) } = {},
  ) {
    this.dataDir = dataDir;
    this.agentsSqliteEnabled = Boolean(options.agentsSqliteEnabled);
    this.sharedDbGetter = typeof options.sqliteDb === 'function'
      ? options.sqliteDb
      : options.sqliteDb
        ? () => options.sqliteDb as LatticeDb
        : undefined;
    this.dir = path.join(dataDir, 'orchestration');
    this.file = path.join(this.dir, 'state.json');
    this.archiveFile = path.join(this.dir, 'archive.jsonl');
    this.managedHistory = new ManagedHistory(this.dir, writer, writer === writeDurable ? writeDurableAsync : async (file, text) => writer(file, text), error => { this.readOnly = true; this.readOnlyReason = `Required history cannot be read: ${error.message}. All execution is fenced; restore a complete matching data copy.`; });
    const incomplete = fs.existsSync(path.join(dataDir, '.recovery-incomplete.json'));
    if (!incomplete && fs.existsSync(rollbackJournalPath(dataDir))) {
      try {
        const file = path.join(dataDir, LATTICE_STORE, 'lattice.sqlite');
        if (!fs.statSync(file).size) throw new Error('Missing SQLite database.');
        this.withSqliteDb(db => {
          if (db.readOnly || db.schemaTooNew) throw new Error('A compatible exclusive writer is required.');
          const completed = recoverRollback(dataDir, db.rawDb, writeFileDurable);
          this.recovery.push(completed ? 'Finished publishing the verified JSON rollback.' : 'Restored the SQLite fence before opening the store.');
        });
      } catch (error) {
        this.state = emptyOrchestration();
        this.readOnly = true;
        this.readOnlyReason = 'Agent rollback is pending. If another writer is still active, let it finish and restart the app. ' + (error instanceof Error ? error.message : String(error));
        this.authoritySummary = { backend: 'json', authoritativeStore: 'refused-rollback', rollbackRefusedReason: this.readOnlyReason };
        this.recovery.push(this.readOnlyReason);
        return;
      }
    }
    if (!options.recoveryValidation && incomplete) {
      this.state = emptyOrchestration(); this.readOnly = true; this.readOnlyReason = 'This data folder is an unfinished offline recovery. It cannot authorize execution. Preserve its rollback folder and rerun recovery from the original consistent copy.'; this.recovery.push(this.readOnlyReason);
    } else if (this.agentsSqliteEnabled) {
      let markerInfo = inspectAgentsAuthorityMarker(dataDir);
      let stateFence = isStateJsonFencedForAgentsSqlite(this.file);
      let transitionInfo = readAgentsCutoverTransition(dataDir);
      const dbPath = path.join(dataDir, LATTICE_STORE, 'lattice.sqlite');
      const dbExistsOnDisk = fs.existsSync(dbPath) && (() => {
        try { return fs.statSync(dbPath).size > 0; } catch { return false; }
      })();
      const hasPreOpenedDb = Boolean(this.sharedDbGetter?.() || getOpenOrStartingPersistenceDb(dataDir));
      let anyOnDiskCutoverSignal = Boolean(
        markerInfo.marker?.authoritative
        || markerInfo.unreadable
        || stateFence.fenced
        || stateFence.hasCutoverField
        || transitionInfo.present,
      );
      const snapPathHint = markerInfo.marker?.cutoverSnapshotPath ?? stateFence.cutoverSnapshotPath ?? transitionInfo.record?.snapshotDir;
      const lastExportHint = markerInfo.marker?.exportedToJsonAt;

      const failClosedOnStartup = (reason: string, loadPreview = false): OrchestrationState => {
        const preview = loadPreview ? this.load() : emptyOrchestration();
        this.readOnly = true;
        this.readOnlyReason = reason;
        if (!this.recovery.includes(reason)) this.recovery.push(reason);
        this.authoritySummary = {
          backend: 'json',
          authoritativeStore: 'refused-rollback',
          rollbackRefusedReason: reason,
          ...(snapPathHint ? { cutoverSnapshotPath: snapPathHint } : {}),
          ...(lastExportHint ? { lastExportAt: lastExportHint } : {}),
        };
        return preview;
      };

      let cutoverCompat: AgentsCutoverCompatibilityResult = { refused: false };
      try {
        cutoverCompat = checkAgentsCutoverCompatibility(dataDir, { agentsSqliteEnabled: true });
      } catch (err) {
        cutoverCompat = {
          refused: true,
          reason: 'schema_too_new',
          message: `Lattice SQLite schema marker could not be read while SQLite agent authority is enabled (${(err as Error).message}). Execution is fenced until data/lattice/schema.json is inspected or restored.`,
        };
      }

      if (anyOnDiskCutoverSignal && !dbExistsOnDisk && !hasPreOpenedDb) {
        this.state = failClosedOnStartup(
          'SQLite database data/lattice/lattice.sqlite is missing or empty while on-disk cutover signals (agents-sqlite-authority.json, fenced orchestration/state.json, or agents-cutover-transition.json) indicate a prior or interrupted SQLite cutover. Execution is fenced read-only; restore the authoritative lattice.sqlite or pre-cutover snapshot rather than reseeding from fenced state.json.',
          false,
        );
      } else if (cutoverCompat.refused && cutoverCompat.message) {
        this.state = failClosedOnStartup(cutoverCompat.message, true);
      } else {
        try {
          this.state = this.withSqliteDb((db) => {
            if (db.schemaTooNew || db.readOnly) {
              const reason = formatOlderBuildCutoverRefusalMessage({
                dataDir,
                supportedReaderVersion: LATTICE_SCHEMA_VERSION,
                requiredReaderVersion: Math.max(db.schemaVersion, LATTICE_AUTHORITY_MIN_READER),
                cutoverSnapshotPath: cutoverCompat.marker?.cutoverSnapshotPath ?? snapPathHint,
                cutoverAt: cutoverCompat.marker?.cutoverAt ?? stateFence.cutoverAt,
              });
              return failClosedOnStartup(reason, true);
            }

            // P-2: Safe, idempotent interrupted-transition recovery under exclusive writer custody.
            if (transitionInfo.present) {
              const recoveryRes = recoverInterruptedAgentsCutover(dataDir, db);
              if (recoveryRes.outcome === 'refused') {
                return failClosedOnStartup(
                  `Interrupted agents SQLite cutover transition could not be recovered safely: ${recoveryRes.reason} Restore from pre-cutover snapshot${snapPathHint ? ` ("${snapPathHint}")` : ''} or inspect via read-only export: node scripts/export-agents-json.mjs --data-dir "${dataDir}" --out <path>.`,
                  false,
                );
              }
              if (recoveryRes.outcome === 'completed' || recoveryRes.outcome === 'undone') {
                this.recovery.push(recoveryRes.detail);
              }
              markerInfo = inspectAgentsAuthorityMarker(dataDir);
              stateFence = isStateJsonFencedForAgentsSqlite(this.file);
              transitionInfo = readAgentsCutoverTransition(dataDir);
              anyOnDiskCutoverSignal = Boolean(
                markerInfo.marker?.authoritative
                || markerInfo.unreadable
                || stateFence.fenced
                || stateFence.hasCutoverField
                || transitionInfo.present,
              );
            }

            const probe = probeAgentsSqliteAuthority(db);
            if (probe.status === 'error') {
              return failClosedOnStartup(
                `SQLite persistent-agent authority metadata is unreadable or inconsistent (${probe.error ?? 'unknown error'}). Execution is fenced read-only until data/lattice/lattice.sqlite is inspected or restored.`,
                false,
              );
            }

            if (probe.status === 'authoritative') {
              // BA-R2-1 + Section 42 HOLD: On ON restart, verify all cutover fences and immutable cutover identity agree.
              if (transitionInfo.present) {
                return failClosedOnStartup(
                  'An interrupted agents SQLite cutover transition record (data/lattice/agents-cutover-transition.json) is present. Execution is fenced read-only until inspected or restored.',
                  false,
                );
              }
              if (markerInfo.unreadable || !markerInfo.present || markerInfo.marker?.authoritative !== true) {
                return failClosedOnStartup(
                  'SQLite reports authoritative persistent-agent state, but data/lattice/agents-sqlite-authority.json is missing, unreadable, or disagrees. Execution is fenced read-only to prevent ambiguous authority.',
                  false,
                );
              }
              const identityMatch = doAgentsCutoverMarkersMatch(probe.marker, markerInfo.marker);
              if (!identityMatch.match) {
                return failClosedOnStartup(
                  `SQLite authority marker and data/lattice/agents-sqlite-authority.json do not belong to the same cutover (${identityMatch.reason ?? 'identity mismatch'}). Execution is fenced read-only; restore a matching lattice.sqlite + agents-sqlite-authority.json + orchestration/state.json set${snapPathHint ? ` from snapshot "${snapPathHint}"` : ''} or inspect via read-only export: node scripts/export-agents-json.mjs --data-dir "${dataDir}" --out <path>.`,
                  false,
                );
              }
              let schemaMarker;
              try {
                schemaMarker = readLatticeSchemaMarker(dataDir);
              } catch (schemaErr) {
                return failClosedOnStartup(
                  `SQLite reports authoritative persistent-agent state, but data/lattice/schema.json could not be read (${(schemaErr as Error).message}). Execution is fenced read-only.`,
                  false,
                );
              }
              if (!schemaMarker || schemaMarker.ignoredByOlder || schemaMarker.minReader < LATTICE_AUTHORITY_MIN_READER) {
                return failClosedOnStartup(
                  `SQLite reports authoritative persistent-agent state, but data/lattice/schema.json does not enforce minReader >= ${LATTICE_AUTHORITY_MIN_READER} and ignoredByOlder: false. Execution is fenced read-only.`,
                  false,
                );
              }
              if (!stateFence.fenced) {
                return failClosedOnStartup(
                  'SQLite reports authoritative persistent-agent state, but the legacy orchestration/state.json cutover fence is missing, unreadable, or unfenced. Execution is fenced read-only to prevent two writable authorities.',
                  false,
                );
              }
              const expectedFenceSha = probe.marker?.fencedStateSha256;
              if (!expectedFenceSha || !stateFence.sha256 || stateFence.sha256 !== expectedFenceSha) {
                return failClosedOnStartup(
                  'SQLite reports authoritative persistent-agent state, but orchestration/state.json does not match the SQLite cutover marker\'s recorded fence SHA-256. Execution is fenced read-only until inspected.',
                  false,
                );
              }
              if (stateFence.cutoverId && probe.marker?.cutoverId && stateFence.cutoverId !== probe.marker.cutoverId) {
                return failClosedOnStartup(
                  `SQLite reports authoritative persistent-agent state, but orchestration/state.json agentsCutover.cutoverId (${stateFence.cutoverId}) disagrees with SQLite cutoverId (${probe.marker.cutoverId}). Execution is fenced read-only until inspected.`,
                  false,
                );
              }

              const loaded = loadOrchestrationStateFromSqlite(db);
              this.setIdentityHolds(reconcileManagedIdentities(db, loaded));
              this.authoritySummary = {
                backend: 'sqlite',
                authoritativeStore: 'sqlite',
                ...(markerInfo.marker.cutoverSnapshotPath ? { cutoverSnapshotPath: markerInfo.marker.cutoverSnapshotPath } : {}),
                ...(markerInfo.marker.exportedToJsonAt ? { lastExportAt: markerInfo.marker.exportedToJsonAt } : {}),
              };
              return loaded;
            }

            // probe.status === 'not_authoritative'
            // O-1: If ANY on-disk signal indicates a prior or interrupted cutover while SQLite is empty,
            // restored to a pre-cutover copy, or non-authoritative, refuse read-only; NEVER re-cut over!
            if (anyOnDiskCutoverSignal) {
              return failClosedOnStartup(
                'On-disk cutover signals (agents-sqlite-authority.json, fenced orchestration/state.json, or agents-cutover-transition.json) disagree with non-authoritative or pre-cutover data/lattice/lattice.sqlite. Execution is fenced read-only; never silently re-cutting over from fenced state.json.',
                false,
              );
            }

            const legacyState = this.load();
            if (this.readOnly) {
              this.authoritySummary = {
                backend: 'json',
                authoritativeStore: 'legacy-json',
                ...(this.readOnlyReason ? { rollbackRefusedReason: this.readOnlyReason } : {}),
              };
              return legacyState;
            }
            const cutover = ensureAgentsSqliteCutover(dataDir, db, legacyState);
            if (cutover.pendingIdentities?.length) {
              this.setIdentityHolds(cutover.pendingIdentities);
              this.authoritySummary = { backend: 'json', authoritativeStore: 'legacy-json' };
              this.recovery.push('Agent storage remains in JSON. Restart after resolving the listed identities to retry SQLite cutover.');
              return legacyState;
            }
            const marker = cutover.marker ?? readAgentsAuthorityMarker(dataDir);
            const snapPath = cutover.cutover?.snapshotDir ?? marker?.cutoverSnapshotPath;
            this.authoritySummary = {
              backend: 'sqlite',
              authoritativeStore: 'sqlite',
              ...(snapPath ? { cutoverSnapshotPath: snapPath } : {}),
              ...(marker?.exportedToJsonAt ? { lastExportAt: marker.exportedToJsonAt } : {}),
            };
            return legacyState;
          });
        } catch (err) {
          const reason = `SQLite persistent-agent authority could not be initialized: ${(err as Error).message}. Execution is fenced.`;
          this.state = failClosedOnStartup(reason, false);
        }
      }
    } else {
      // P-2: If an interrupted cutover transition record exists on OFF startup, acquire temporary exclusive
      // writer custody ONLY for guarded recovery (never opening/creating SQLite during ordinary OFF startup!).
      let transitionRecoveryRefusedReason: string | undefined;
      const initialTransitionInfo = readAgentsCutoverTransition(dataDir);
      if (initialTransitionInfo.present) {
        const dbPath = path.join(dataDir, LATTICE_STORE, 'lattice.sqlite');
        const preOpenedDb = this.sharedDbGetter?.() ?? getOpenOrStartingPersistenceDb(dataDir);
        const dbExistsOnDisk = fs.existsSync(dbPath) && (() => {
          try { return fs.statSync(dbPath).size > 0; } catch { return false; }
        })();
        if (!preOpenedDb && !dbExistsOnDisk) {
          transitionRecoveryRefusedReason = 'SQLite database data/lattice/lattice.sqlite is missing or empty while agents-cutover-transition.json is present; refusing automatic recovery and retaining journal.';
        } else {
          let tempDb: LatticeDb | undefined;
          try {
            const db = preOpenedDb ?? (tempDb = LatticeDb.open(dataDir));
            const recoveryRes = recoverInterruptedAgentsCutover(dataDir, db);
            if (recoveryRes.outcome === 'refused') {
              transitionRecoveryRefusedReason = recoveryRes.reason;
            } else if (recoveryRes.outcome === 'completed' || recoveryRes.outcome === 'undone') {
              this.recovery.push(recoveryRes.detail);
            }
          } catch (recoveryErr) {
            transitionRecoveryRefusedReason = `Could not acquire exclusive SQLite writer custody for interrupted cutover recovery (${recoveryErr instanceof Error ? recoveryErr.message : String(recoveryErr)}).`;
          } finally {
            if (tempDb) {
              try { tempDb.close(); } catch { /* ignore */ }
            }
          }
        }
      }

      let cutoverCompat: AgentsCutoverCompatibilityResult = { refused: false };
      try {
        cutoverCompat = checkAgentsCutoverCompatibility(dataDir, { agentsSqliteEnabled: false });
      } catch {
        // When SQLite agent authority is OFF, malformed/locked schema.json must not block JSON-authoritative startup.
      }
      const markerInfo = inspectAgentsAuthorityMarker(dataDir);
      const sqliteProbe = probeAgentsSqliteAuthoritativeReadOnly(dataDir);
      const stateFence = isStateJsonFencedForAgentsSqlite(this.file);
      const transitionInfo = readAgentsCutoverTransition(dataDir);
      const cutoverRefused = Boolean(
        transitionRecoveryRefusedReason
        || cutoverCompat.refused
        || markerInfo.marker?.authoritative
        || markerInfo.unreadable
        || sqliteProbe.authoritative
        || stateFence.fenced
        || stateFence.hasCutoverField
        || transitionInfo.present,
      );
      if (cutoverRefused) {
        const marker = cutoverCompat.marker ?? markerInfo.marker ?? sqliteProbe.marker ?? readAgentsAuthorityMarker(dataDir);
        const snapPath = marker?.cutoverSnapshotPath ?? stateFence.cutoverSnapshotPath ?? transitionInfo.record?.snapshotDir ?? initialTransitionInfo.record?.snapshotDir;
        const cutoverAt = marker?.cutoverAt ?? stateFence.cutoverAt ?? transitionInfo.record?.cutoverAt ?? initialTransitionInfo.record?.cutoverAt;
        let message = cutoverCompat.message ?? formatOlderBuildCutoverRefusalMessage({
          dataDir,
          supportedReaderVersion: LATTICE_SCHEMA_VERSION,
          requiredReaderVersion: Math.max(marker?.minReaderVersion ?? LATTICE_AUTHORITY_MIN_READER, LATTICE_AUTHORITY_MIN_READER),
          ...(snapPath ? { cutoverSnapshotPath: snapPath } : {}),
          ...(cutoverAt ? { cutoverAt } : {}),
        });
        if (transitionRecoveryRefusedReason) {
          message = `Interrupted SQLite agent cutover transition could not be recovered safely (${transitionRecoveryRefusedReason}) ${message}`;
        } else if (transitionInfo.present) {
          message = `Interrupted SQLite agent cutover transition detected (data/lattice/agents-cutover-transition.json). ${message}`;
        } else if (markerInfo.unreadable) {
          message = `Unreadable SQLite agent authority marker (data/lattice/agents-sqlite-authority.json). ${message}`;
        } else if (sqliteProbe.status === 'error' && sqliteProbe.error) {
          message = `SQLite database could not be read cleanly (${sqliteProbe.error}). ${message}`;
        } else if (sqliteProbe.status === 'missing' || sqliteProbe.status === 'not_authoritative') {
          message = `SQLite database is missing or non-authoritative while cutover signals exist on disk. ${message}`;
        }
        this.state = this.load();
        this.readOnly = true;
        this.readOnlyReason = message;
        if (!this.recovery.includes(message)) this.recovery.push(message);
        this.authoritySummary = {
          backend: 'json',
          authoritativeStore: 'refused-rollback',
          rollbackRefusedReason: message,
          ...(snapPath ? { cutoverSnapshotPath: snapPath } : {}),
          ...(marker?.exportedToJsonAt ? { lastExportAt: marker.exportedToJsonAt } : {}),
        };
      } else {
        this.state = this.load();
        if (!this.readOnly && sqliteProbe.status === 'not_authoritative') {
          try { this.setIdentityHolds(readShadowIdentityHolds(dataDir, this.state)); }
          catch { this.recovery.push('The optional identity projection could not be checked. JSON remains authoritative.'); }
        }
        const marker = cutoverCompat.marker ?? markerInfo.marker;
        this.authoritySummary = {
          backend: 'json',
          authoritativeStore: 'legacy-json',
          ...(marker?.exportedToJsonAt ? { lastExportAt: marker.exportedToJsonAt } : {}),
        };
      }
    }
    if (!this.readOnly) {
      try {
        this.managedHistory.load();
        if (!fs.existsSync(this.managedHistory.eventsFile) && this.state.managed.nextSeq > 1 && !this.state.managed.events.length) throw new Error('The authoritative event journal is missing; cached cursors cannot replace history.');
        // Migration copies remain untouched. Import only events not already committed by an interrupted migration.
        const legacy = this.state.managed.events.filter(e => e.seq >= this.managedHistory.nextSeq);
        for (let i = 0; i < legacy.length; i += 100) { const batch = legacy.slice(i, i + 100); this.managedHistory.append(batch, batch.at(-1)!.seq + 1); }
        if (this.state.managed.nextSeq > this.managedHistory.nextSeq) throw new Error('The event journal is behind its saved cursor; preserve both for recovery.');
        this.managedHistory.hydrate(this.state.managed);
        for (const dispatch of this.state.dispatches) this.managedHistory.hydrateDispatch(dispatch);
        this.recovery.push(...this.managedHistory.recovery);
        if (!options.recoveryValidation) this.managedHistory.startMaintenance();
      } catch (error) { this.readOnly = true; this.readOnlyReason = `Managed history recovery requires inspection: ${(error as Error).message}`; this.recovery.push(this.readOnlyReason); }
    }
  }

  private parse(file: string): { value?: any; error?: string } {
    try {
      return { value: JSON.parse(fs.readFileSync(file, 'utf8')) };
    } catch (err) {
      return { error: (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable' };
    }
  }

  private load(): OrchestrationState {
    const backup = `${this.file}.bak`;
    if (!fs.existsSync(this.file) && !fs.existsSync(backup)) {
      if (fs.existsSync(this.managedHistory.dir) || fs.existsSync(this.archiveFile) || fs.existsSync(path.join(this.dir, 'custody.json'))) {
        this.readOnly = true; this.readOnlyReason = 'Operational snapshots are missing while prior history or custody exists. Ownership is uncertain; every execution route is fenced. Recover a complete matching data copy.'; this.recovery.push(this.readOnlyReason);
      }
      return emptyOrchestration();
    }
    let got = this.parse(this.file);
    if (got.value === undefined || typeof got.value !== 'object' || got.value === null) {
      const fromBackup = this.parse(backup);
      if (fromBackup.value && typeof fromBackup.value === 'object') {
        if ((fromBackup.value.schemaVersion ?? 0) < 4 && fs.existsSync(this.managedHistory.dir)) {
          this.readOnly = true; this.readOnlyReason = 'The only readable snapshot is an obsolete pre-journal backup. Pairing it with later history could lose command identity. Recover the complete matching data copy.'; this.recovery.push(this.readOnlyReason);
          return { ...emptyOrchestration(), managed: this.readOnlyManaged(fromBackup.value.managed) };
        }
        if (got.error === 'unreadable') this.setAside(this.file);
        this.recovery.push(`state.json was ${got.error ?? 'not an object'}; loaded the backup written before the last change.`);
        got = fromBackup;
      } else {
        if (got.error === 'unreadable') this.setAside(this.file);
        if (fromBackup.error === 'unreadable') this.setAside(backup);
        this.readOnly = true; this.readOnlyReason = 'Neither operational snapshot is readable. Originals were preserved; execution is fenced until explicit recovery to avoid losing command identity.';
        this.recovery.push(this.readOnlyReason);
        return emptyOrchestration();
      }
    }
    const raw = got.value;
    const v = typeof raw.schemaVersion === 'number' ? raw.schemaVersion : 0;
    if (v > ORCH_SCHEMA) {
      this.readOnly = true;
      this.readOnlyReason = `The outbox was written by a newer Lattice Aspect (schema ${v}; this build reads ${ORCH_SCHEMA}). It is left untouched and orchestration stays off until that build runs again.`;
      this.recovery.push(this.readOnlyReason);
      return { ...emptyOrchestration(), managed: this.readOnlyManaged(raw.managed), dispatches: Array.isArray(raw.dispatches) ? raw.dispatches : [] };
    }
    let state = raw;
    if (v < ORCH_SCHEMA) {
      if (!fs.existsSync(`${this.file}.v${v}.bak`)) fs.copyFileSync(fs.existsSync(this.file) ? this.file : backup, `${this.file}.v${v}.bak`, fs.constants.COPYFILE_EXCL);
      for (let at = v; at < ORCH_SCHEMA; at = state.schemaVersion) {
        const m = MIGRATIONS[at];
        if (!m) throw new Error(`No outbox migration from schema ${at}`);
        state = m(state);
      }
      this.recovery.push(`Migrated the outbox from schema ${v} to ${ORCH_SCHEMA}; the old file is kept as state.json.v${v}.bak.`);
    }
    const base = emptyOrchestration();
    for (const key of Object.keys(base) as Array<keyof OrchestrationState>) if (state[key] === undefined) (state as any)[key] = (base as any)[key];
    if (!Array.isArray(state.dispatches)) state.dispatches = [];
    if (state.managed?.version !== 1 || !['sessions', 'actions', 'events', 'requests'].every((key) => Array.isArray(state.managed?.[key])) || !Number.isSafeInteger(state.managed?.nextSeq) || state.managed.nextSeq < 1) {
      this.readOnly = true; this.readOnlyReason = 'Managed operational state has an unsupported or malformed schema. The file is retained untouched; execution is disabled.';
      this.recovery.push(this.readOnlyReason); return { ...state, managed: this.readOnlyManaged(state.managed) };
    }
    return state as OrchestrationState;
  }
  /** Read-only identity hints do not prove absence of ownership. The global availability gate remains closed. */
  private readOnlyManaged(raw: any): ManagedState {
    const state = emptyManaged();
    if (Array.isArray(raw?.sessions)) state.sessions = raw.sessions.filter((s: any) => s && typeof s.id === 'string' && typeof s.key === 'string' && ['claude', 'codex', 'antigravity', 'grok', 'cursor', 'opencode', 'local'].includes(s.provider) && typeof s.cwd === 'string' && s.binding && s.config).slice(0, 500);
    return state;
  }
  assertExecutionAvailable(): void { if (this.readOnly) throw Object.assign(new Error(this.readOnlyReason ?? 'Operational ownership is unavailable; execution is fenced.'), { code: 'UNAVAILABLE' }); }

  private setAside(file: string): void {
    try {
      fs.renameSync(file, `${file}.unreadable-${Date.now()}`);
    } catch {
      // leave it where it is; it is never overwritten while unreadable because a newer good file replaces it by rename
    }
  }

  attachManagedCustody(read: ManagedCustodyReader): void {
    this.managedCustody = read;
  }

  attachSharedSqlite(getDb: (() => LatticeDb | undefined) | undefined): void {
    this.sharedDbGetter = getDb;
  }

  get identityHolds(): string[] { return [...this.disputedIdentities]; }

  identityHoldReason(id: string): string | undefined {
    if (!this.disputedIdentities.has(id)) return;
    return `Conversation ${id} has unresolved ownership. Check Unfinished programs and resolve the recorded reply, then restart. If the owner or exit cannot be verified, preserve the folder and recover a complete matching copy.`;
  }

  private setIdentityHolds(ids: string[]): void {
    if (!ids.length && !this.disputedIdentities.size) return;
    for (const id of this.disputedIdentities) if (!ids.includes(id)) this.disputedIdentities.delete(id);
    for (const id of ids) {
      if (this.disputedIdentities.has(id)) continue;
      this.disputedIdentities.add(id);
      this.recovery.push(this.identityHoldReason(id)!);
    }
  }

  // Called only after the managed service pairs the custody ledger and exact
  // action. Never start a writer on behalf of a shadow-only JSON boot.
  reconcileIdentityRelease(record: CustodyRecord): void {
    if (this.readOnly || !this.disputedIdentities.has(record.sessionId)) return;
    const session = this.state.managed.sessions.find(s => s.id === record.sessionId);
    if (!session || (!this.agentsSqliteEnabled && !this.sharedDbGetter?.() && !getOpenOrStartingPersistenceDb(this.dataDir))) return;
    try {
      const result = this.withSqliteDb(db => upsertSingleShadowManagedSession(db, session, {
        sqliteAuthoritative: true, verifiedRelease: record, hint: readLegacyTeamParticipantHints(this.dataDir, db).get(session.id),
      }));
      if (result.synced) {
        this.disputedIdentities.delete(session.id);
        this.recovery.push(`Verified the identity and runtime release for conversation ${session.id}.`);
      }
    } catch {
      this.recovery.push(`Identity repair for conversation ${session.id} could not be saved. Keep the data folder and retry after restart.`);
    }
  }

  getAuthoritySummary(): AgentsAuthoritySummary {
    return { ...this.authoritySummary };
  }

  /**
   * Reloads verified JSON state and managed history after a guarded SQLite rollback export.
   * Only runs from `refused-rollback` when `agentsSqliteEnabled === false`.
   */
  reloadAfterSqliteExport(): boolean {
    if (this.agentsSqliteEnabled || this.authoritySummary.authoritativeStore !== 'refused-rollback') {
      return false;
    }
    try {
      const compat = checkAgentsCutoverCompatibility(this.dataDir, { agentsSqliteEnabled: false });
      if (compat.refused) return false;
    } catch {
      // Malformed/locked schema.json while OFF does not block reload once authority is cleared.
    }
    const markerInfo = inspectAgentsAuthorityMarker(this.dataDir);
    if (markerInfo.unreadable || markerInfo.marker?.authoritative) {
      return false;
    }
    if (readAgentsCutoverTransition(this.dataDir).present) {
      return false;
    }
    const sqliteProbe = probeAgentsSqliteAuthoritativeReadOnly(this.dataDir);
    if (sqliteProbe.authoritative || sqliteProbe.status === 'error') {
      return false;
    }
    const stateFence = isStateJsonFencedForAgentsSqlite(this.file);
    if (stateFence.fenced || stateFence.hasCutoverField || stateFence.schemaTooNew) {
      return false;
    }
    const prevState = this.state;
    const prevReason = this.readOnlyReason;
    this.readOnly = false;
    this.readOnlyReason = undefined;
    try {
      const reloaded = this.load();
      if (this.readOnly) {
        return false;
      }
      this.state = reloaded;
      this.managedHistory.load();
      if (!fs.existsSync(this.managedHistory.eventsFile) && this.state.managed.nextSeq > 1 && !this.state.managed.events.length) {
        throw new Error('The authoritative event journal is missing; cached cursors cannot replace history.');
      }
      const legacy = this.state.managed.events.filter(e => e.seq >= this.managedHistory.nextSeq);
      for (let i = 0; i < legacy.length; i += 100) {
        const batch = legacy.slice(i, i + 100);
        this.managedHistory.append(batch, batch.at(-1)!.seq + 1);
      }
      if (this.state.managed.nextSeq > this.managedHistory.nextSeq) {
        throw new Error('The event journal is behind its saved cursor; preserve both for recovery.');
      }
      this.managedHistory.hydrate(this.state.managed);
      for (const dispatch of this.state.dispatches) this.managedHistory.hydrateDispatch(dispatch);
      this.managedHistory.startMaintenance();
      const marker = readAgentsAuthorityMarker(this.dataDir);
      this.authoritySummary = {
        backend: 'json',
        authoritativeStore: 'legacy-json',
        ...(marker?.exportedToJsonAt ? { lastExportAt: marker.exportedToJsonAt } : {}),
      };
      return true;
    } catch (error) {
      this.state = prevState;
      this.readOnly = true;
      this.readOnlyReason = prevReason ?? `Managed history recovery requires inspection: ${(error as Error).message}`;
      return false;
    }
  }

  private withSqliteDb<T>(work: (db: LatticeDb) => T): T {
    const shared = this.sharedDbGetter?.();
    if (shared) {
      return work(shared);
    }
    const openOrStarting = getOpenOrStartingPersistenceDb(this.dataDir);
    if (openOrStarting) {
      return work(openOrStarting);
    }
    const opened = LatticeDb.open(this.dataDir);
    try {
      return work(opened);
    } finally {
      try {
        opened.close();
      } catch {
        // Ignore close errors on teardown.
      }
    }
  }

  /** Persist the state. Throws when it cannot, and the caller must not then do what the change was for. */
  save(): void {
    if (this.readOnly) throw Object.assign(new Error(this.readOnlyReason ?? 'The outbox is read-only.'), { code: 'UNAVAILABLE' });
    this.state.updatedAt = nowIso();
    if (this.state.managed.events !== this.managedHistory.events) {
      const events = this.state.managed.events.filter(e => e.seq >= this.managedHistory.nextSeq);
      for (let i = 0; i < events.length; i += 100) { const batch = events.slice(i, i + 100); this.managedHistory.append(batch, batch.at(-1)!.seq + 1); }
      this.state.managed.events = this.managedHistory.events;
    }
    const projected: OrchestrationState = { ...this.state, dispatches: this.state.dispatches.map(d => this.managedHistory.projectDispatch(d)), managed: this.managedHistory.project(this.state.managed) };
    if (this.agentsSqliteEnabled && this.authoritySummary.authoritativeStore === 'sqlite') {
      this.withSqliteDb((db) => {
        this.setIdentityHolds(saveOrchestrationStateToSqlite(db, projected, { managedCustody: this.managedCustody }));
      });
      return;
    }
    this.writer(this.file, JSON.stringify(projected));
  }

  /** Change the state and persist it. If persisting fails, the in-memory change is undone and the error thrown. */
  mutate<T>(fn: (s: OrchestrationState) => T): T {
    // Immutable event/content/evidence payloads are shared by the rollback image, never cloned on a hot write.
    const { managed, dispatches, ...other } = this.state;
    const before: OrchestrationState = { ...structuredClone(other), dispatches: dispatches.map(d => { const { refs, text, ...small } = d; return { ...structuredClone(small), text, ...(refs ? { refs: { ...refs } } : {}) }; }), managed: { ...managed, events: managed.events,
      sessions: managed.sessions.map(s => ({ ...s, binding: { ...s.binding }, config: { ...s.config } })),
      actions: managed.actions.map(a => ({ ...a, ...(a.config ? { config: { ...a.config } } : {}), ...(a.evidence ? { evidence: { ...a.evidence } } : {}) })), requests: structuredClone(managed.requests),
    } };
    const originals = new WeakMap<object, any>();
    const remember = (saved: any, original: any) => {
      if (!saved || typeof saved !== 'object') return;
      originals.set(saved, original);
      if (saved === original) return; // Shared immutable payloads restore their exact identity after replacement.
      for (const key of Object.keys(saved)) remember(saved[key], original?.[key]);
    };
    remember(before, this.state);
    try {
      const out = fn(this.state);
      this.save();
      return out;
    } catch (err) {
      restoreInPlace(this.state, before, originals);
      throw err;
    }
  }

  /** Event journal is authoritative for sequence and retained streaming history; no state.json rewrite. */
  appendManagedEvents(events: ManagedState['events']): void {
    if (this.readOnly) throw new Error(this.readOnlyReason ?? 'Operational store is read-only');
    try {
      this.managedHistory.append(events, events.at(-1)!.seq + 1);
      this.state.managed.events = this.managedHistory.events; this.state.managed.nextSeq = this.managedHistory.nextSeq; this.state.managed.cursors = this.managedHistory.cursors;
    } catch (error) { this.readOnly = true; this.readOnlyReason = `Event durability failed: ${(error as Error).message} Execution is fenced. Preserve the complete data folder and use offline copy recovery.`; throw error; }
  }

  /** Retain exact idempotency records on disk, and only a small recent hot set. Never archive unresolved custody. */
  archiveManaged(): void {
    const m = this.state.managed;
    if (m.actions.length < 200) return;
    const protectedIds = new Set([...this.protectedManagedActions(), ...m.sessions.map(s => s.activeAction), ...m.sessions.map(s => m.actions.find(a => a.sessionId === s.id && a.kind === 'send' && a.generation === s.binding.generation)?.id), ...m.requests.filter(r => ['pending', 'responding', 'sent'].includes(r.state)).map(r => r.actionId)]);
    // Bound archival work per admission. A migrated full ledger drains over later commands, never one giant pause.
    const moving = m.actions.slice(0, -100).filter(a => ['acknowledged', 'failed', 'cancelled', 'held'].includes(a.delivery) && !protectedIds.has(a.id)).slice(0, 8);
    if (!moving.length) return;
    for (const action of moving) this.managedHistory.archive(action);
    const ids = new Set(moving.map(a => a.id));
    this.mutate(state => { state.managed.actions = state.managed.actions.filter(a => !ids.has(a.id)); });
  }
  private async archiveManagedAsync(): Promise<void> {
    const m = this.state.managed, protectedIds = new Set([...this.protectedManagedActions(), ...m.sessions.map(s => s.activeAction), ...m.sessions.map(s => m.actions.find(a => a.sessionId === s.id && a.kind === 'send' && a.generation === s.binding.generation)?.id), ...m.requests.filter(r => ['pending', 'responding', 'sent'].includes(r.state)).map(r => r.actionId)]);
    const moving = m.actions.slice(0, -100).filter(a => ['acknowledged', 'failed', 'cancelled', 'held'].includes(a.delivery) && !protectedIds.has(a.id)).slice(0, 16);
    // Immutable settled records can be written concurrently within a small finite I/O window.
    for (let at = 0; at < moving.length; at += 8) await Promise.all(moving.slice(at, at + 8).map(action => this.managedHistory.archiveAsync(action)));
    if (!moving.length) return;
    const ids = new Set(moving.map(a => a.id));
    this.mutate(state => { state.managed.actions = state.managed.actions.filter(a => !ids.has(a.id)); });
  }

  /** Admission yields between archive batches; a turn producing many answer records cannot outrun cleanup. */
  async prepareAdmission(): Promise<void> {
    this.assertExecutionAvailable();
    try { await this.managedHistory.capacity.start(); }
    catch { throw Object.assign(new Error('History capacity cannot be established from the preserved inventory. No new work was admitted. Inspect unexpected entries on an offline full copy; execution authority and existing safety controls have not been discarded.'), { code: 'UNAVAILABLE' }); }
    if (!this.maintenance) this.maintenance = (async () => {
      const warnings: string[] = []; let attempted = false;
      if (Date.now() - this.lastCleanup > 5 * 60_000) {
        this.lastCleanup = Date.now(); attempted = true;
        try { await this.managedHistory.cleanAbandoned(); } catch { warnings.push('Optional artifact cleanup was skipped because an entry could not be verified. Artifacts were preserved.'); }
      }
      while (this.state.managed.actions.length >= 200) {
        const before = this.state.managed.actions.length;
        await this.archiveManagedAsync();
        if (this.state.managed.actions.length === before) break;
        await new Promise<void>(resolve => setImmediate(resolve));
        this.assertExecutionAvailable();
      }
      const capacity = this.managedHistory.capacity.snapshot();
      if (Date.now() - this.lastReclaim > (capacity.bytes > 400_000_000 || capacity.files > 50_000 ? 60_000 : 5 * 60_000)) {
        this.lastReclaim = Date.now(); attempted = true;
        try {
        const roots: string[] = [];
        for (const dir of [this.dir, path.join(this.managedHistory.dir, 'actions')]) {
          let entries: fs.Dirent[];
          try { entries = await fs.promises.readdir(dir, { withFileTypes: true }); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') continue; throw error; }
          for (const entry of entries) {
            if (entry.isSymbolicLink()) throw new Error('Unexpected operational reference link; no reclamation performed.');
            if (entry.isFile() && (dir !== this.dir || /^state\.json(?:$|\.(?:bak|v\d+\.bak|pre-import-.+\.bak|unreadable-.+)$)/.test(entry.name) || entry.name === 'archive.jsonl')) roots.push(path.join(dir, entry.name));
          }
        }
        const live = { managed: this.managedHistory.project(this.state.managed), dispatches: this.state.dispatches.map(d => this.managedHistory.projectDispatch(d)) };
        const requests = path.join(this.managedHistory.dir, 'requests.jsonl'); if (fs.existsSync(requests)) roots.push(requests);
        await this.managedHistory.reclaim(roots, live);
        } catch { warnings.push('Optional payload reclamation was skipped because the complete reference set could not be verified. All potentially referenced payloads were retained.'); }
      }
      if (attempted) this.maintenanceWarning = warnings.length ? `${warnings.join(' ')} Admission uses confirmed remaining capacity. Maintenance retries after a bounded backoff; inspect preserved artifacts on an offline copy.` : undefined;
    })().finally(() => { this.maintenance = undefined; });
    await this.maintenance;
    this.assertExecutionAvailable(); this.managedHistory.assertCapacity();
  }

  /**
   * Admission for a send that need not wait for optional maintenance (send speed, 2026-11-12): the history's capacity is
   * established and checked exactly as prepareAdmission checks it, and the archive of settled actions is awaited only when
   * the hot set is at its bound (200), where admission keeps within it. The optional cleanup of abandoned artifacts and the
   * reclamation of unreferenced payloads (each every five minutes at most) run beside the send instead of before it; they
   * were already optional, said in maintenanceWarning when skipped, and admission already used the capacity confirmed
   * before them, so nothing a send relies on comes from them.
   */
  async admit(): Promise<void> {
    this.assertExecutionAvailable();
    if (this.state.managed.actions.length >= 200) return this.prepareAdmission();
    try { await this.managedHistory.capacity.start(); }
    catch { throw Object.assign(new Error('History capacity cannot be established from the preserved inventory. No new work was admitted. Inspect unexpected entries on an offline full copy; execution authority and existing safety controls have not been discarded.'), { code: 'UNAVAILABLE' }); }
    void this.prepareAdmission().catch(() => undefined);
    this.assertExecutionAvailable(); this.managedHistory.assertCapacity();
  }
  /** The maintenance running now, if any (admit started it beside a send): a service that stops joins it, so no maintenance
   * outlives the authority it ran under. */
  pendingMaintenance(): Promise<void> | undefined { return this.maintenance; }

  /** Copy the current file aside before a bulk change (an import). Returns the copy's path. */
  backup(tag: string): string | undefined {
    if (!fs.existsSync(this.file)) return undefined;
    const to = `${this.file}.pre-import-${tag}.bak`;
    fs.copyFileSync(this.file, to);
    return to;
  }

  get(id: string): DispatchRecord | undefined {
    return this.state.dispatches.find((d) => d.id === id);
  }

  /** Move finished records beyond the hot set to the archive (append-only), oldest first. */
  archiveOld(): number {
    const finished = this.state.dispatches.filter((d) => TERMINAL.has(d.state) && d.eventRev >= d.rev).sort((a, b) => a.updatedAt.localeCompare(b.updatedAt));
    const excess = this.state.dispatches.length - HOT_LIMIT;
    if (excess <= 0 || !finished.length) return 0;
    const moving = finished.slice(0, excess);
    fs.mkdirSync(this.dir, { recursive: true });
    const fd = fs.openSync(this.archiveFile, 'a');
    try { fs.writeFileSync(fd, moving.map(d => JSON.stringify(this.managedHistory.projectDispatch(d))).join('\n') + '\n', 'utf8'); fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    const ids = new Set(moving.map((d) => d.id));
    this.mutate((s) => {
      s.dispatches = s.dispatches.filter((d) => !ids.has(d.id));
    });
    return moving.length;
  }

  /** The newest archived records, read from the end of the archive only. */
  readArchive(limit = 50, maxBytes = 2 * 1024 * 1024): DispatchRecord[] {
    let st: fs.Stats;
    try {
      st = fs.statSync(this.archiveFile);
    } catch {
      return [];
    }
    const start = Math.max(0, st.size - maxBytes);
    const fd = fs.openSync(this.archiveFile, 'r');
    let text = '';
    try {
      const buf = Buffer.alloc(st.size - start);
      fs.readSync(fd, buf, 0, buf.length, start);
      text = buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
    const lines = text.split('\n').filter((l) => l.startsWith('{'));
    const out: DispatchRecord[] = [];
    for (const line of lines.slice(-limit)) {
      try {
        const value = JSON.parse(line) as DispatchRecord;
        out.push(this.managedHistory.hydrateDispatch(value));
      } catch (error) {
        if (!(error instanceof SyntaxError)) { this.readOnly = true; this.readOnlyReason = `Archived dispatch recovery required: ${(error as Error).message}`; throw error; }
        // A torn archive line is never interpreted as a fresh dispatch.
      }
    }
    return out.reverse();
  }
}
