import { createHash } from 'node:crypto';
import { managedFenceUpdates, type ManagedCustodyReader } from './projected-custody.js';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { emptyManaged, type ManagedState } from '../../../shared/unified.js';
import {
  LATTICE_STORE,
  inspectAgentsAuthorityMarker,
  readAgentsAuthorityMarker,
  readAgentsCutoverTransition,
  type AgentsSqliteAuthorityMarker,
} from '../../db/data-schema.js';
import type { LatticeDb } from '../../db/lattice-db.js';
import {
  SHADOW_SESSION_META_PREFIX,
  deterministicLegacyExecId,
  managedSessionAgentId,
  primarySessionsFirst,
  readLegacyTeamParticipantHints,
  unresolvedManagedIdentities,
  upsertSingleShadowManagedSession,
  type LegacyTeamParticipantHint,
} from '../../db/shadow-import.js';
import type { AgentsAuthoritySummary } from '../../native-hosts/manager.js';
import type { OrchestrationState } from '../../orchestration/store.js';
import {
  AGENTS_SQLITE_AUTHORITATIVE_META_KEY,
  AGENTS_SQLITE_AUTHORITY_JSON_META_KEY,
  executeAgentsSqliteCutover,
  type ExecuteAgentsCutoverResult,
} from '../registry-cutover.js';
import {
  WITHDRAWN_SESSION_META_PREFIX,
  buildLegacyStateFromExportDocument,
  parseAuthoritativeOrchestrationStateStrict,
  readAgentsExportDocumentFromDb,
  type WithdrawnSessionTombstone,
} from '../registry-export.js';
import { canonicalManagedAgentId, deterministicEntityId } from '../agent-id.js';

export { WITHDRAWN_SESSION_META_PREFIX, parseAuthoritativeOrchestrationStateStrict, type WithdrawnSessionTombstone };

export const META_AGENTS_STORE_INIT = 'agents_store:initialized' as const;
export const META_AGENTS_ORCH_STATE_JSON = 'agents_store:orchestration_state' as const;
export const AGENTS_SQLITE_EXPORT_ENDPOINT = '/api/managed/export-sqlite' as const;
export const AGENTS_SQLITE_EXPORT_CLI_COMMAND = 'node scripts/export-agents-json.mjs' as const;

const LEGACY_ORCH_SCHEMA_VERSION = 7;

export interface AgentsStorageStatusPayload extends AgentsAuthoritySummary {
  readonly readOnly: boolean;
  readonly canExport: boolean;
  readonly identityHolds?: readonly string[];
  readonly exportEndpoint: typeof AGENTS_SQLITE_EXPORT_ENDPOINT;
  readonly exportCommand: typeof AGENTS_SQLITE_EXPORT_CLI_COMMAND;
}

export interface SaveOrchestrationSqliteOptions {
  readonly now?: () => Date;
  readonly teamHints?: ReadonlyMap<string, LegacyTeamParticipantHint>;
  readonly stagingCutover?: boolean;
  readonly managedCustody?: ManagedCustodyReader;
}

export interface EnsureAgentsSqliteCutoverOptions extends SaveOrchestrationSqliteOptions {
  readonly fenceLegacyStateJson?: boolean;
  readonly onBeforeFenceWrite?: (statePath: string) => void;
  readonly onAfterFenceBeforeDbCommit?: (statePath: string) => void;
  readonly onAfterDbCommitBeforeJournalRemove?: (marker: AgentsSqliteAuthorityMarker) => void;
}

export interface EnsureAgentsSqliteCutoverResult {
  readonly cutoverExecuted: boolean;
  readonly pendingIdentities?: string[];
  readonly cutover?: ExecuteAgentsCutoverResult;
  readonly marker?: AgentsSqliteAuthorityMarker;
}

function emptyOrchestrationFallback(nowIso: string): OrchestrationState {
  return {
    schemaVersion: LEGACY_ORCH_SCHEMA_VERSION,
    managed: emptyManaged(),
    bootCount: 0,
    dispatches: [],
    roles: [],
    attentionMarks: {},
    usage: {},
    associations: [],
    links: [],
    relationsRev: 0,
    updatedAt: nowIso,
  };
}

function normalizeManagedState(raw: unknown): ManagedState {
  const base = emptyManaged();
  if (!raw || typeof raw !== 'object') return base;
  const obj = raw as Partial<ManagedState>;
  const nextSeq = typeof obj.nextSeq === 'number' && Number.isSafeInteger(obj.nextSeq) && obj.nextSeq >= 1
    ? obj.nextSeq
    : 1;
  return {
    version: 1,
    sessions: Array.isArray(obj.sessions) ? obj.sessions : [],
    actions: Array.isArray(obj.actions) ? obj.actions : [],
    requests: Array.isArray(obj.requests) ? obj.requests : [],
    events: Array.isArray(obj.events) ? obj.events : [],
    nextSeq,
    ...(obj.cursors && typeof obj.cursors === 'object' ? { cursors: obj.cursors } : {}),
    ...(obj.retainedRanges?.length ? { retainedRanges: obj.retainedRanges } : {}),
  };
}

function normalizeOrchestrationState(raw: unknown, nowIso: string): OrchestrationState {
  const base = emptyOrchestrationFallback(nowIso);
  if (!raw || typeof raw !== 'object') return base;
  const obj = raw as Partial<OrchestrationState>;
  return {
    schemaVersion: LEGACY_ORCH_SCHEMA_VERSION,
    bootCount: typeof obj.bootCount === 'number' && Number.isFinite(obj.bootCount) ? obj.bootCount : 0,
    managed: normalizeManagedState(obj.managed),
    dispatches: Array.isArray(obj.dispatches) ? obj.dispatches : [],
    roles: Array.isArray(obj.roles) ? obj.roles : [],
    attentionMarks: obj.attentionMarks && typeof obj.attentionMarks === 'object' ? obj.attentionMarks : {},
    usage: obj.usage && typeof obj.usage === 'object' ? obj.usage : {},
    associations: Array.isArray(obj.associations) ? obj.associations : [],
    links: Array.isArray(obj.links) ? obj.links : [],
    relationsRev: typeof obj.relationsRev === 'number' && Number.isFinite(obj.relationsRev) ? obj.relationsRev : 0,
    updatedAt: typeof obj.updatedAt === 'string' && obj.updatedAt ? obj.updatedAt : nowIso,
  };
}

export interface AgentsSqliteAuthorityProbe {
  readonly status: 'authoritative' | 'not_authoritative' | 'error';
  readonly marker?: AgentsSqliteAuthorityMarker;
  readonly error?: string;
}

export interface AgentsSqliteReadOnlyProbe {
  readonly status: 'missing' | 'authoritative' | 'not_authoritative' | 'error';
  readonly authoritative: boolean;
  readonly marker?: AgentsSqliteAuthorityMarker;
  readonly error?: string;
}

export interface StateJsonFenceInspection {
  readonly fenced: boolean;
  readonly hasCutoverField?: boolean;
  readonly schemaTooNew?: boolean;
  readonly unreadable?: boolean;
  readonly cutoverId?: string;
  readonly cutoverAt?: string;
  readonly cutoverSnapshotPath?: string;
  readonly sha256?: string;
}

function probeRawDbAgentsAuthority(rawDb: DatabaseSync): AgentsSqliteAuthorityProbe {
  try {
    const authRow = rawDb
      .prepare('SELECT value FROM metadata WHERE key = ?')
      .get(AGENTS_SQLITE_AUTHORITATIVE_META_KEY) as { value?: unknown } | undefined;
    const jsonRow = rawDb
      .prepare('SELECT value FROM metadata WHERE key = ?')
      .get(AGENTS_SQLITE_AUTHORITY_JSON_META_KEY) as { value?: unknown } | undefined;

    let marker: AgentsSqliteAuthorityMarker | undefined;
    if (jsonRow?.value !== undefined) {
      if (typeof jsonRow.value !== 'string') {
        return { status: 'error', error: 'SQLite agents_sqlite:authority metadata is not a string' };
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(jsonRow.value);
      } catch (parseErr) {
        return {
          status: 'error',
          error: `Corrupt SQLite agents_sqlite:authority JSON metadata: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}`,
        };
      }
      if (!parsed || typeof parsed !== 'object' || (parsed as { version?: unknown }).version !== 1 || typeof (parsed as { authoritative?: unknown }).authoritative !== 'boolean') {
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
      error: `Failed to probe SQLite persistent-agent authority metadata: ${err instanceof Error ? err.message : String(err)}`,
    };
  }
}

/**
 * Non-swallowing probe of SQLite `metadata` for persistent-agent authority.
 * Startup and cutover paths MUST call this instead of swallowing probe failures.
 */
export function probeAgentsSqliteAuthority(db: LatticeDb): AgentsSqliteAuthorityProbe {
  return probeRawDbAgentsAuthority(db.rawDb);
}

/**
 * Convenience predicate for non-critical callers (e.g. shadow suppression).
 * Startup/cutover paths MUST use `probeAgentsSqliteAuthority` so errors fail closed.
 */
export function isAgentsSqliteAuthoritativeDb(db: LatticeDb): boolean {
  return probeAgentsSqliteAuthority(db).status === 'authoritative';
}

/**
 * Strictly read-only probe of SQLite `metadata` for `agents_sqlite_authoritative` when `agentsSqlite` is OFF.
 * Never opens or creates a database if `data/lattice/lattice.sqlite` does not exist.
 */
export function probeAgentsSqliteAuthoritativeReadOnly(dataDir: string): AgentsSqliteReadOnlyProbe {
  const dbPath = path.join(dataDir, LATTICE_STORE, 'lattice.sqlite');
  if (!fs.existsSync(dbPath)) {
    return { status: 'missing', authoritative: false };
  }
  let raw: DatabaseSync | undefined;
  try {
    raw = new DatabaseSync(dbPath, { readOnly: true });
    raw.exec('PRAGMA busy_timeout = 2000;');
    const probed = probeRawDbAgentsAuthority(raw);
    return {
      status: probed.status,
      authoritative: probed.status === 'authoritative',
      ...(probed.marker ? { marker: probed.marker } : {}),
      ...(probed.error ? { error: probed.error } : {}),
    };
  } catch (err) {
    return {
      status: 'error',
      authoritative: false,
      error: `Failed to open lattice.sqlite read-only: ${err instanceof Error ? err.message : String(err)}`,
    };
  } finally {
    try {
      raw?.close();
    } catch {
      // ignore close errors
    }
  }
}

/**
 * Inspects `orchestration/state.json` without mutating it to see if it holds a Stage 3B cutover fence.
 */
export function isStateJsonFencedForAgentsSqlite(statePath: string): StateJsonFenceInspection {
  if (!fs.existsSync(statePath)) return { fenced: false };
  let rawBytes: Buffer;
  try {
    rawBytes = fs.readFileSync(statePath);
  } catch {
    return { fenced: false, unreadable: true };
  }
  const sha256 = createHash('sha256').update(rawBytes).digest('hex');
  try {
    const parsed = JSON.parse(rawBytes.toString('utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      return { fenced: false, unreadable: true, sha256 };
    }
    const v = typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : 0;
    const cutover = parsed.agentsCutover as Record<string, unknown> | undefined;
    const hasCutoverField = Boolean(cutover && cutover.authoritativeStore === 'sqlite');
    const schemaTooNew = v > LEGACY_ORCH_SCHEMA_VERSION;
    const cutoverId = typeof cutover?.cutoverId === 'string' && cutover.cutoverId.trim() ? cutover.cutoverId.trim() : undefined;
    if (schemaTooNew && hasCutoverField) {
      return {
        fenced: true,
        hasCutoverField: true,
        schemaTooNew: true,
        sha256,
        ...(cutoverId ? { cutoverId } : {}),
        ...(typeof cutover?.cutoverAt === 'string' ? { cutoverAt: cutover.cutoverAt } : {}),
        ...(typeof cutover?.cutoverSnapshotPath === 'string' ? { cutoverSnapshotPath: cutover.cutoverSnapshotPath } : {}),
      };
    }
    return {
      fenced: false,
      ...(hasCutoverField ? { hasCutoverField: true } : {}),
      ...(schemaTooNew ? { schemaTooNew: true } : {}),
      sha256,
      ...(cutoverId ? { cutoverId } : {}),
      ...(typeof cutover?.cutoverAt === 'string' ? { cutoverAt: cutover.cutoverAt } : {}),
      ...(typeof cutover?.cutoverSnapshotPath === 'string' ? { cutoverSnapshotPath: cutover.cutoverSnapshotPath } : {}),
    };
  } catch {
    return { fenced: false, unreadable: true, sha256 };
  }
}

/**
 * Loads the full authoritative `OrchestrationState` from SQLite (Aura Section 42 HOLD):
 * - Requires a valid, structurally complete `metadata['agents_store:orchestration_state']` payload by default
 *   (`requireFullState = true`), throwing `CORRUPT_AUTHORITATIVE_STATE` on missing, unparseable, or malformed
 *   payloads rather than silently normalizing broken fields or falling back to lossy `agents`/`execution_sessions` projections.
 * - Keeps explicit `allowRegistryOnlyConversion: true` opt-in ONLY for synthetic registry-only fixtures outside
 *   production authority (never allowed when `agents_store:initialized === '1'` or when payload is present & corrupt).
 */
export function loadOrchestrationStateFromSqlite(
  db: LatticeDb,
  options: { readonly now?: () => Date; readonly allowRegistryOnlyConversion?: boolean } = {},
): OrchestrationState {
  const nowIso = (options.now ?? (() => new Date()))().toISOString();
  const row = db.rawDb
    .prepare('SELECT value FROM metadata WHERE key = ?')
    .get(META_AGENTS_ORCH_STATE_JSON) as { value?: unknown } | undefined;
  const initRow = db.rawDb
    .prepare('SELECT value FROM metadata WHERE key = ?')
    .get(META_AGENTS_STORE_INIT) as { value?: unknown } | undefined;

  if (row !== undefined) {
    return parseAuthoritativeOrchestrationStateStrict(
      typeof row.value === 'string' ? row.value : undefined,
      'SQLite persistent-agent startup load',
    );
  }

  const requireFullState = !options.allowRegistryOnlyConversion || initRow?.value === '1';
  if (requireFullState) {
    return parseAuthoritativeOrchestrationStateStrict(undefined, 'SQLite persistent-agent startup load');
  }

  // Explicit synthetic registry-only fixture conversion outside production authority.
  const exportDoc = readAgentsExportDocumentFromDb(db, { now: options.now });
  if (exportDoc.agents.length === 0 && exportDoc.sessions.length === 0) {
    return emptyOrchestrationFallback(nowIso);
  }
  const projected = buildLegacyStateFromExportDocument(exportDoc);
  const { latticeAgentsExport: _ignored, ...orchState } = projected;
  return normalizeOrchestrationState(orchState, nowIso);
}

// Shadow-only boots keep their original JSON authority. Inspect an existing
// database read-only, without creating a store or making a legacy boot a writer.
export function readShadowIdentityHolds(dataDir: string, state: OrchestrationState): string[] {
  const file = path.join(dataDir, LATTICE_STORE, 'lattice.sqlite');
  if (!state.managed.sessions.length || !fs.existsSync(file)) return [];
  const raw = new DatabaseSync(file, { readOnly: true });
  try { return unresolvedManagedIdentities(raw, state.managed.sessions); }
  finally { raw.close(); }
}

export function reconcileManagedIdentities(db: LatticeDb, state: OrchestrationState): string[] {
  const pending: string[] = [];
  let hints: ReadonlyMap<string, LegacyTeamParticipantHint> | undefined;
  db.transaction(raw => {
    const current = raw.prepare(`SELECT e.agent_id, json_extract(m.value, '$.agentId') AS snapshot
      FROM execution_sessions e LEFT JOIN metadata m ON m.key='exec_snapshot:' || e.id WHERE e.id=?`);
    for (const s of state.managed.sessions) {
      if (s.provider === 'cursor') continue;
      const row = current.get(deterministicLegacyExecId(s.id)) as { agent_id: string; snapshot: string | null } | undefined;
      if (row && (row.agent_id !== managedSessionAgentId(s) || (s.agentId && row.snapshot !== managedSessionAgentId(s)))) {
        hints ??= readLegacyTeamParticipantHints(db.dataDir, db);
        const result = upsertSingleShadowManagedSession(db, s, { sqliteAuthoritative: true, hint: hints.get(s.id) });
        if (result.identityConflict) pending.push(s.id);
      }
    }
  });
  return pending;
}

// Save the full authoritative roster and its normalized projections atomically.
// A dispute never deletes the source session or rewrites its previous projection.
export function saveOrchestrationStateToSqlite(
  db: LatticeDb,
  state: OrchestrationState,
  options: SaveOrchestrationSqliteOptions = {},
): string[] {
  const pending: string[] = [];
  const now = options.now ?? (() => new Date());
  const nowIso = now().toISOString();
  const normalized = normalizeOrchestrationState(state, nowIso);

  db.transaction((raw) => {
    const updateFence = !options.stagingCutover && options.managedCustody
      ? managedFenceUpdates(raw, normalized.managed, options.managedCustody) : undefined;
    const orderedSessions = primarySessionsFirst(normalized.managed.sessions);
    for (const session of orderedSessions) {
      const hint = options.teamHints?.get(session.id);
      if (session.provider !== 'cursor') updateFence?.(session, deterministicLegacyExecId(session.id), managedSessionAgentId(session));
      const result = upsertSingleShadowManagedSession(db, session, {
        ...(hint ? { hint } : {}),
        now,
        sqliteAuthoritative: true,
      });
      if (result.identityConflict) pending.push(session.id);
    }
    // Import the other sessions, but leave the existing writer in charge.
    // No staged roster, retirement, backup or reader-floor change on a hold.
    if (pending.length && options.stagingCutover) return;

    const upsertMeta = raw.prepare(
      'INSERT INTO metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );
    const deleteMeta = raw.prepare('DELETE FROM metadata WHERE key = ?');

    const survivingNonCursor = normalized.managed.sessions.filter(
      (s) => s && typeof s.id === 'string' && s.id && s.provider !== 'cursor',
    );
    const survivingSessionIds = new Set<string>(survivingNonCursor.map((s) => s.id));
    const survivingAgentIds = new Set<string>();
    const clearAgentTombstone = raw.prepare(
      "UPDATE agents SET tombstoned_at = NULL WHERE id = ? AND status != 'tombstoned' AND tombstoned_at IS NOT NULL",
    );
    for (const session of survivingNonCursor) {
      const canonicalId = canonicalManagedAgentId(session.id);
      const resolvedAgentId = managedSessionAgentId(session);
      survivingAgentIds.add(resolvedAgentId);
      if (resolvedAgentId === canonicalId) {
        survivingAgentIds.add(canonicalId);
      }
      deleteMeta.run(`${WITHDRAWN_SESSION_META_PREFIX}${session.id}`);
      clearAgentTombstone.run(resolvedAgentId);
    }

    const existingShadowRows = raw
      .prepare('SELECT key, value FROM metadata WHERE key LIKE ?')
      .all(`${SHADOW_SESSION_META_PREFIX}%`) as Array<{ key: string; value: string }>;

    // Missing from this projection alone is not a withdrawal. In particular, a startup save
    // must leave older orphan mappings and their custody evidence intact. Read the previous
    // authoritative membership lazily, inside this same transaction, only for a missing ID.
    let firstImport = false;
    let previousIds: Set<string> | undefined;
    const selectExecRow = raw.prepare('SELECT id, agent_id, custody_state, state FROM execution_sessions WHERE id = ?');
    const unsettledDispatch = raw.prepare(`
      SELECT 1 FROM dispatches WHERE execution_session_id = ?
        AND (execution_state != 'execution_ended' OR resource_state != 'resources_released') LIMIT 1
    `);
    const pendingAllocation = raw.prepare("SELECT 1 FROM compute_allocations WHERE requested_by_session_id = ? AND state != 'cleaned' LIMIT 1");
    const hasDispatchRef = raw.prepare('SELECT 1 FROM dispatches WHERE execution_session_id = ? LIMIT 1');
    const hasAllocationRef = raw.prepare('SELECT 1 FROM compute_allocations WHERE requested_by_session_id = ? LIMIT 1');
    const hasArtifactRef = raw.prepare('SELECT 1 FROM artifacts WHERE producer_session_id = ? LIMIT 1');
    const deleteExecRow = raw.prepare('DELETE FROM execution_sessions WHERE id = ?');
    const stopExecRow = raw.prepare(`
      UPDATE execution_sessions
      SET state = 'stopped',
          custody_state = 'released',
          ended_at = COALESCE(ended_at, ?),
          updated_at = ?
      WHERE id = ?
    `);

    const withdrawnAgentsToCheck = new Set<string>();
    const withdrawnCanonicalAgentIdsThisTx = new Set<string>();

    for (const row of existingShadowRows) {
      const execId = row.key.slice(SHADOW_SESSION_META_PREFIX.length);
      if (!execId) continue;
      let parsed: { legacySessionId?: unknown; agentId?: unknown } | undefined;
      try {
        parsed = JSON.parse(row.value) as { legacySessionId?: unknown; agentId?: unknown };
      } catch {
        parsed = undefined;
      }
      const oldId = typeof parsed?.legacySessionId === 'string' && parsed.legacySessionId.trim()
        ? parsed.legacySessionId.trim()
        : undefined;
      if (!oldId || survivingSessionIds.has(oldId)) continue;

      if (!previousIds) {
        const previous = raw.prepare('SELECT value FROM metadata WHERE key = ?').get(META_AGENTS_ORCH_STATE_JSON) as { value: string } | undefined;
        firstImport = !previous && !raw.prepare('SELECT 1 FROM metadata WHERE key IN (?, ?)').get(META_AGENTS_STORE_INIT, AGENTS_SQLITE_AUTHORITATIVE_META_KEY);
        previousIds = new Set(previous
          ? parseAuthoritativeOrchestrationStateStrict(previous.value, 'managed withdrawal').managed.sessions.map((s) => s.id)
          : []);
      }
      if (!previousIds.has(oldId)) {
        // No prior authoritative roster exists on first import. Only an unused,
        // positively identified local shadow can be retired from that snapshot.
        // Never infer withdrawal from an empty previous roster or trim trial history.
        if (!firstImport || execId !== deterministicLegacyExecId(oldId)
          || !raw.prepare(`SELECT 1 FROM execution_sessions WHERE id=? AND agent_id=? AND mode='history_import'
            AND custody_state='idle' AND state='idle' AND ended_at IS NULL AND provider_session_id IS NULL`)
            .get(execId, typeof parsed?.agentId === 'string' ? parsed.agentId : canonicalManagedAgentId(oldId))
          || hasDispatchRef.get(execId) || hasAllocationRef.get(execId) || hasArtifactRef.get(execId)) continue;
      }
      const execRow = selectExecRow.get(execId) as { id: string; agent_id: string; custody_state: string; state: string } | undefined;
      if (execRow && (!['idle', 'released'].includes(execRow.custody_state)
        || !['idle', 'stopped', 'failed'].includes(execRow.state) || unsettledDispatch.get(execId) || pendingAllocation.get(execId))) {
        throw Object.assign(new Error('Cannot withdraw a conversation with unresolved execution or dispatch custody.'), { code: 'CONFLICT' });
      }
      const metaAgentId = typeof parsed?.agentId === 'string' && parsed.agentId.trim() ? parsed.agentId.trim() : undefined;
      const agentId = execRow?.agent_id ?? metaAgentId ?? canonicalManagedAgentId(oldId);

      const tombstone: WithdrawnSessionTombstone = {
        legacySessionId: oldId,
        executionSessionId: execId,
        agentId,
        withdrawnAt: nowIso,
      };
      upsertMeta.run(`${WITHDRAWN_SESSION_META_PREFIX}${oldId}`, JSON.stringify(tombstone));
      deleteMeta.run(row.key);

      if (execRow) {
        const referenced = Boolean(
          hasDispatchRef.get(execId)
          || hasAllocationRef.get(execId)
          || hasArtifactRef.get(execId),
        );
        if (!referenced) {
          deleteExecRow.run(execId);
        } else {
          stopExecRow.run(nowIso, nowIso, execId);
        }
      }

      if (agentId === canonicalManagedAgentId(oldId)) {
        withdrawnCanonicalAgentIdsThisTx.add(agentId);
      }
      withdrawnAgentsToCheck.add(agentId);
    }

    if (withdrawnAgentsToCheck.size > 0) {
      const tombstoneRows = raw
        .prepare('SELECT key, value FROM metadata WHERE key LIKE ?')
        .all(`${WITHDRAWN_SESSION_META_PREFIX}%`) as Array<{ key: string; value: string }>;
      const allWithdrawnExecIds = new Set<string>();
      const allWithdrawnCanonicalAgents = new Set<string>(withdrawnCanonicalAgentIdsThisTx);
      const canonicalSessions = new Map<string, string>();
      for (const tRow of tombstoneRows) {
        try {
          const t = JSON.parse(tRow.value) as Partial<WithdrawnSessionTombstone>;
          if (typeof t.executionSessionId === 'string' && t.executionSessionId.trim()) {
            allWithdrawnExecIds.add(t.executionSessionId.trim());
          }
          if (
            typeof t.legacySessionId === 'string'
            && t.legacySessionId.trim()
            && typeof t.agentId === 'string'
            && t.agentId.trim() === canonicalManagedAgentId(t.legacySessionId.trim())
          ) {
            allWithdrawnCanonicalAgents.add(t.agentId.trim());
            canonicalSessions.set(t.agentId.trim(), t.legacySessionId.trim());
          }
        } catch {
          // ignore malformed tombstone entries
        }
      }

      const selectAgentExecs = raw.prepare('SELECT id, custody_state, state FROM execution_sessions WHERE agent_id = ?');
      let runs: Array<{ id: string }> | undefined;
      const hasShadowSessionMeta = raw.prepare('SELECT 1 FROM metadata WHERE key = ? LIMIT 1');
      const tombstoneAgent = raw.prepare(`
        UPDATE agents
        SET status = 'tombstoned',
            tombstoned_at = COALESCE(tombstoned_at, ?),
            updated_at = ?
        WHERE id = ? AND status != 'tombstoned'
      `);
      for (const agentId of withdrawnAgentsToCheck) {
        if (survivingAgentIds.has(agentId)) continue;
        if (!allWithdrawnCanonicalAgents.has(agentId)) continue;
        const execRows = selectAgentExecs.all(agentId) as Array<{ id: string; custody_state: string; state: string }>;
        const retiredAuxiliaryIds = new Set<string>();
        for (const exec of execRows) {
          if (allWithdrawnExecIds.has(exec.id)) continue;
          // A run-scoped execution row has no legacy shadow-session membership. Once
          // its only canonical managed session is withdrawn, it cannot become an
          // exported managed session or keep the parent identity alive.
          if (hasShadowSessionMeta.get(`${SHADOW_SESSION_META_PREFIX}${exec.id}`)) continue;
          const sid = canonicalSessions.get(agentId);
          if (!sid) continue;
          runs ??= raw.prepare('SELECT id FROM runs').all() as Array<{ id: string }>;
          if (!runs.some(run => deterministicEntityId('exec', `session:${sid}:run:${run.id}`) === exec.id)) continue;
          if (!['idle', 'released'].includes(exec.custody_state) || !['idle', 'stopped', 'failed'].includes(exec.state)
            || unsettledDispatch.get(exec.id) || pendingAllocation.get(exec.id)) {
            throw Object.assign(new Error('Cannot withdraw a conversation with unresolved run custody.'), { code: 'CONFLICT' });
          }
          const referenced = Boolean(
            hasDispatchRef.get(exec.id)
            || hasAllocationRef.get(exec.id)
            || hasArtifactRef.get(exec.id),
          );
          if (referenced) stopExecRow.run(nowIso, nowIso, exec.id);
          else deleteExecRow.run(exec.id);
          retiredAuxiliaryIds.add(exec.id);
        }
        const remainingNonWithdrawn = execRows.filter((r) => !allWithdrawnExecIds.has(r.id) && !retiredAuxiliaryIds.has(r.id));
        if (remainingNonWithdrawn.length === 0) {
          tombstoneAgent.run(nowIso, nowIso, agentId);
        }
      }
    }

    upsertMeta.run(META_AGENTS_STORE_INIT, '1');
    upsertMeta.run(META_AGENTS_ORCH_STATE_JSON, JSON.stringify(normalized));
  });
  return pending;
}

/**
 * Executes one-time guarded Stage 3B cutover when `LATTICE_NATIVE_AGENTS_SQLITE=on` and SQLite is not yet
 * authoritative:
 * 1. Seeds SQLite completely from `legacyState` (normalized `agents`/`execution_sessions`/`shadow_session:*` +
 *    authoritative `agents_store:orchestration_state`).
 * 2. Calls `executeAgentsSqliteCutover` to take a SHA-256-verified pre-cutover snapshot of legacy JSON +
 *    lossless export, flip `schema.json` (`ignoredByOlder: false`), set `agents_sqlite_authoritative = '1'`,
 *    write `data/lattice/agents-sqlite-authority.json`, and fence `orchestration/state.json` at `ORCH_SCHEMA + 1`.
 */
export function ensureAgentsSqliteCutover(
  dataDir: string,
  db: LatticeDb,
  legacyState: OrchestrationState,
  options: EnsureAgentsSqliteCutoverOptions = {},
): EnsureAgentsSqliteCutoverResult {
  const probe = probeAgentsSqliteAuthority(db);
  if (probe.status === 'error') {
    throw new Error(probe.error ?? 'SQLite persistent-agent authority metadata could not be verified; refusing cutover.');
  }
  if (probe.status === 'authoritative') {
    return {
      cutoverExecuted: false,
      marker: readAgentsAuthorityMarker(dataDir),
    };
  }

  // O-1 fail-closed guard: NEVER execute a second cutover or reseed from a fenced state.json when any on-disk
  // signal indicates a prior or interrupted SQLite cutover.
  const markerInfo = inspectAgentsAuthorityMarker(dataDir);
  const stateFence = isStateJsonFencedForAgentsSqlite(path.join(dataDir, 'orchestration', 'state.json'));
  const transitionInfo = readAgentsCutoverTransition(dataDir);
  if (
    markerInfo.marker?.authoritative
    || markerInfo.unreadable
    || stateFence.fenced
    || stateFence.hasCutoverField
    || stateFence.schemaTooNew
    || transitionInfo.present
  ) {
    throw new Error(
      'On-disk cutover signals indicate a prior or interrupted SQLite agent cutover while lattice.sqlite is not authoritative; refusing to cut over again or reseed from fenced orchestration/state.json.',
    );
  }

  const pendingIdentities = saveOrchestrationStateToSqlite(db, legacyState, {
    now: options.now,
    teamHints: options.teamHints ?? readLegacyTeamParticipantHints(dataDir, db),
    stagingCutover: true,
  });
  if (pendingIdentities.length) return { cutoverExecuted: false, pendingIdentities };

  let cutover: ExecuteAgentsCutoverResult;
  try {
    cutover = executeAgentsSqliteCutover(dataDir, {
      db,
      now: options.now,
      fenceLegacyStateJson: options.fenceLegacyStateJson ?? true,
      ...(options.onBeforeFenceWrite ? { onBeforeFenceWrite: options.onBeforeFenceWrite } : {}),
      ...(options.onAfterFenceBeforeDbCommit ? { onAfterFenceBeforeDbCommit: options.onAfterFenceBeforeDbCommit } : {}),
      ...(options.onAfterDbCommitBeforeJournalRemove ? { onAfterDbCommitBeforeJournalRemove: options.onAfterDbCommitBeforeJournalRemove } : {}),
    });
  } catch (err) {
    // If the cutover aborted cleanly inline before committing SQLite authority (transition journal removed),
    // also remove the newly staged uncommitted agents_store metadata.
    if (probeAgentsSqliteAuthority(db).status === 'not_authoritative' && !readAgentsCutoverTransition(dataDir).present) {
      try {
        db.transaction((raw) => {
          raw.prepare('DELETE FROM metadata WHERE key IN (?, ?)').run(META_AGENTS_STORE_INIT, META_AGENTS_ORCH_STATE_JSON);
        });
      } catch {
        // Best-effort cleanup of uncommitted staged metadata.
      }
    }
    throw err;
  }

  return {
    cutoverExecuted: true,
    cutover,
    marker: cutover.marker,
  };
}

/**
 * Builds the sanitized storage-status payload surfaced by `GET /api/managed/storage-status` and
 * `POST /api/managed/export-sqlite`. `canExport` is `true` ONLY in `refused-rollback` (zero competing SQLite writer).
 */
export function buildAgentsStorageStatus(
  summary: AgentsAuthoritySummary,
  readOnlyReason?: string,
  identityHolds?: readonly string[],
): AgentsStorageStatusPayload {
  return {
    ...summary,
    ...(identityHolds?.length ? { identityHolds } : {}),
    readOnly: Boolean(readOnlyReason),
    canExport: summary.authoritativeStore === 'refused-rollback',
    exportEndpoint: AGENTS_SQLITE_EXPORT_ENDPOINT,
    exportCommand: AGENTS_SQLITE_EXPORT_CLI_COMMAND,
  };
}
