import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync, StatementSync } from 'node:sqlite';
import {
  type AgentRoleDefaults,
  type AgentRoleKind,
  type PersistentAgent,
} from '../../../shared/runtime-contract-v2.js';
import type { ManagedConfig, ManagedSession } from '../../../shared/unified.js';
import type { LatticeDb } from '../../db/lattice-db.js';
import type { LatticePersistenceOwner } from '../../db/persistence-owner.js';
import {
  SHADOW_SESSION_META_PREFIX,
  canonicalRoleDefaultsForDigest,
  computeManagedSessionSourceDigest,
  deterministicLegacyExecId,
  managedSessionAgentId,
  importLegacyManagedState,
  importLegacyManagedStateChunk,
  isSqliteRoomsAuthoritative,
  projectLegacySessionIdentity,
  readLegacyTeamParticipantHints,
  readShadowImportCursor,
  readSqliteTeamParticipantHints,
  upsertSingleShadowManagedSession,
  type LegacyTeamParticipantHint,
  type ShadowImportCandidateDuplicate,
  type ShadowImportSummary,
} from '../../db/shadow-import.js';
import {
  allCandidateAgentIdsForSession,
  type AgentIdScheme,
} from '../agent-id.js';
import { AgentRegistry } from '../registry.js';
import { redactSecrets } from '../redact.js';
import { isAgentsSqliteAuthoritativeDb } from './sqlite-store.js';

import {
  NATIVE_AGENT_REGISTRY_READ_SWITCH,
  isAgentRegistryReadEnabled,
} from '../../native-hosts/flags.js';

/** Environment switch gating reads through the WP-1 SQLite AgentRegistry (defaults ON in v2 when shadowDb is on; OFF by default in v1/main). */
export { NATIVE_AGENT_REGISTRY_READ_SWITCH, isAgentRegistryReadEnabled };

export type AgentIdentityDriftField = 'name' | 'hue' | 'role' | 'defaults';

export interface AgentIdentitySideSnapshot {
  readonly name: string;
  readonly hue: number;
  readonly role: AgentRoleKind;
  readonly defaults: AgentRoleDefaults;
}

export interface AgentIdentityDriftItem {
  readonly agentId: string;
  readonly legacySessionId: string;
  readonly handle: string;
  readonly driftedFields: readonly AgentIdentityDriftField[];
  readonly json: AgentIdentitySideSnapshot;
  readonly sqlite: AgentIdentitySideSnapshot;
}

export interface AgentIdentityDriftReport {
  readonly checkedAt: string;
  readonly equivalent: boolean;
  readonly jsonCount: number;
  readonly sqliteCount: number;
  readonly missingInSqlite: number;
  readonly extraInSqlite: number;
  readonly driftedCount: number;
  readonly driftedByField: {
    readonly name: number;
    readonly hue: number;
    readonly role: number;
    readonly defaults: number;
  };
  readonly missingAgentIds: readonly string[];
  readonly extraAgentIds: readonly string[];
  readonly items: readonly AgentIdentityDriftItem[];
  readonly authoritativeStore: 'legacy-json';
}

/**
 * Strictly sanitized drift summary safe for `GET /api/native-hosts/status` and System panel:
 * contains counts, booleans, timestamps, and redacted short status strings only (zero secrets, paths, or personas).
 */
export type ShadowImportLifecycleStatus = 'idle' | 'running' | 'deferred' | 'completed' | 'skipped' | 'error';

export interface AgentRegistryDriftSummary {
  readonly checked: boolean;
  readonly equivalent: boolean;
  readonly checkedAt?: string;
  readonly ageMs?: number;
  readonly shadowImported: boolean;
  readonly importCompleted: boolean;
  readonly importInProgress: boolean;
  readonly importProcessedSessions?: number;
  readonly importTotalSessions?: number;
  readonly lastImportStatus?: ShadowImportLifecycleStatus;
  readonly lastImportAt?: string;
  readonly importedAgents: number;
  readonly importedSessions: number;
  readonly candidateDuplicateCount: number;
  readonly jsonCount: number;
  readonly sqliteCount: number;
  readonly missingInSqlite: number;
  readonly extraInSqlite: number;
  readonly driftedCount: number;
  readonly driftedByField: {
    readonly name: number;
    readonly hue: number;
    readonly role: number;
    readonly defaults: number;
  };
  readonly registryReadEnabled: boolean;
  readonly authoritativeStore: 'legacy-json';
  readonly lastError?: string;
}

/**
 * Optional minimal hook contract matching `ManagedDependencies.agentRegistryShadow` in `service.ts`.
 */
export interface ManagedAgentRegistryHook {
  onSessionMutation?(event: {
    readonly kind: 'create' | 'configure' | 'rename' | 'archive' | 'unarchive';
    readonly session: ManagedSession;
  }): void;
  projectReadSession?(session: ManagedSession): ManagedSession;
  projectReadSessions?(sessions: readonly ManagedSession[]): ManagedSession[];
}

export interface AgentRegistryShadowOptions {
  readonly dataDir: string;
  readonly getPersistence: () => LatticePersistenceOwner | undefined;
  readonly getSessions: () => readonly ManagedSession[];
  readonly getTeamHints?: () => ReadonlyMap<string, LegacyTeamParticipantHint>;
  readonly registryReadEnabled?: boolean;
  readonly now?: () => Date;
}

function sanitizeError(err: unknown): string {
  const raw = err instanceof Error ? err.message : String(err);
  return redactSecrets(raw).slice(0, 400);
}

function sortedStrings(values: readonly string[] | undefined): string[] | undefined {
  if (!values || values.length === 0) return undefined;
  return [...new Set(values)].sort((a, b) => a.localeCompare(b));
}

/** Canonicalizes `AgentRoleDefaults` excluding `role` so `role` drift and `defaults` drift are reported distinctly. */
function canonicalDefaultsWithoutRole(d: AgentRoleDefaults): string {
  return JSON.stringify({
    policy: d.policy,
    access: d.access ?? null,
    network: d.network ?? 'off',
    approvals: d.approvals ?? null,
    domains: sortedStrings(d.domains) ?? null,
    tools: sortedStrings(d.tools) ?? null,
    grants: sortedStrings(d.grants) ?? null,
    mcp: sortedStrings(d.mcp) ?? null,
    mcpRead: sortedStrings(d.mcpRead) ?? null,
    model: d.model ?? null,
    effort: d.effort ?? null,
  });
}

function readShadowExecMapping(db: LatticeDb): {
  readonly agentIdByLegacySessionId: Map<string, string>;
  readonly shadowAgentToLegacySessionId: Map<string, string>;
} {
  const raw = db.rawDb;
  const metaRows = raw
    .prepare(`SELECT key, value FROM metadata WHERE key LIKE '${SHADOW_SESSION_META_PREFIX}%'`)
    .all() as Array<{ key: string; value: string }>;
  const execRows = raw
    .prepare('SELECT id, agent_id FROM execution_sessions')
    .all() as Array<{ id: string; agent_id: string }>;
  const agentByExecId = new Map(execRows.map((r) => [r.id, r.agent_id] as const));
  const agentIdByLegacySessionId = new Map<string, string>();
  const shadowAgentToLegacySessionId = new Map<string, string>();

  for (const row of metaRows) {
    const execId = row.key.slice(SHADOW_SESSION_META_PREFIX.length);
    const agentId = agentByExecId.get(execId);
    if (!agentId) continue;
    try {
      const parsed = JSON.parse(row.value) as { legacySessionId?: unknown };
      if (typeof parsed.legacySessionId === 'string' && parsed.legacySessionId) {
        agentIdByLegacySessionId.set(parsed.legacySessionId, agentId);
        shadowAgentToLegacySessionId.set(agentId, parsed.legacySessionId);
      }
    } catch {
      // Ignore malformed metadata entry and fall back to deterministic agent ID.
    }
  }
  return { agentIdByLegacySessionId, shadowAgentToLegacySessionId };
}

/**
 * Compares live ManagedSessions JSON state against the SQLite `AgentRegistry` on the four identity fields
 * (`name`, `hue`, `role`, `defaults`), returning a structured drift report while keeping JSON as truth.
 */
export function compareAgentIdentityDrift(
  db: LatticeDb,
  sessions: readonly ManagedSession[],
  options: {
    readonly teamHints?: ReadonlyMap<string, LegacyTeamParticipantHint>;
    readonly now?: () => Date;
  } = {},
): AgentIdentityDriftReport {
  const checkedAt = (options.now ?? (() => new Date()))().toISOString();
  const registry = new AgentRegistry(db);
  const sqliteAgents = registry.listAgents({ includeTombstoned: true });
  const sqliteById = new Map<string, PersistentAgent>(sqliteAgents.map((a) => [a.id, a] as const));
  const { agentIdByLegacySessionId, shadowAgentToLegacySessionId } = readShadowExecMapping(db);

  const missingAgentIds: string[] = [];
  const items: AgentIdentityDriftItem[] = [];
  const driftedByField = { name: 0, hue: 0, role: 0, defaults: 0 };
  const matchedAgentIds = new Set<string>();
  const activeLegacySessionIds = new Set<string>();
  let jsonCount = 0;

  for (const session of sessions) {
    const hint = options.teamHints?.get(session.id);
    const baseProjected = projectLegacySessionIdentity(session, hint);
    if (!baseProjected) continue; // Retired 'cursor' or unknown provider is never in active `agents` table.
    jsonCount += 1;
    activeLegacySessionIds.add(session.id);

    const mappedAgentId = agentIdByLegacySessionId.get(session.id) ?? baseProjected.agentId;
    const sqliteAgent = sqliteById.get(mappedAgentId) ?? sqliteById.get(baseProjected.agentId);
    if (!sqliteAgent) {
      missingAgentIds.push(mappedAgentId);
      continue;
    }

    matchedAgentIds.add(sqliteAgent.id);
    const projected = projectLegacySessionIdentity(session, hint, sqliteAgent.handle) ?? baseProjected;
    const driftedFields: AgentIdentityDriftField[] = [];

    if (projected.displayName !== sqliteAgent.displayName) {
      driftedFields.push('name');
      driftedByField.name += 1;
    }
    if (projected.hue !== sqliteAgent.hue) {
      driftedFields.push('hue');
      driftedByField.hue += 1;
    }
    if (projected.role !== sqliteAgent.roleDefaults.role) {
      driftedFields.push('role');
      driftedByField.role += 1;
    }
    if (canonicalDefaultsWithoutRole(projected.roleDefaults) !== canonicalDefaultsWithoutRole(sqliteAgent.roleDefaults)) {
      driftedFields.push('defaults');
      driftedByField.defaults += 1;
    }

    if (driftedFields.length > 0) {
      items.push({
        agentId: sqliteAgent.id,
        legacySessionId: session.id,
        handle: sqliteAgent.handle,
        driftedFields,
        json: {
          name: redactSecrets(projected.displayName),
          hue: projected.hue,
          role: projected.role,
          defaults: projected.roleDefaults,
        },
        sqlite: {
          name: redactSecrets(sqliteAgent.displayName),
          hue: sqliteAgent.hue,
          role: sqliteAgent.roleDefaults.role,
          defaults: sqliteAgent.roleDefaults,
        },
      });
    }
  }

  // Flag shadow-imported agents in SQLite whose legacy session was removed from JSON (never flagging native sqlite_only agents).
  const extraAgentIds: string[] = [];
  for (const [agentId, legacySessionId] of shadowAgentToLegacySessionId.entries()) {
    if (!matchedAgentIds.has(agentId) && !activeLegacySessionIds.has(legacySessionId) && sqliteById.has(agentId)) {
      extraAgentIds.push(agentId);
    }
  }
  missingAgentIds.sort((a, b) => a.localeCompare(b));
  extraAgentIds.sort((a, b) => a.localeCompare(b));
  items.sort((a, b) => a.agentId.localeCompare(b.agentId));

  const equivalent = missingAgentIds.length === 0 && extraAgentIds.length === 0 && items.length === 0;
  return {
    checkedAt,
    equivalent,
    jsonCount,
    sqliteCount: sqliteAgents.length,
    missingInSqlite: missingAgentIds.length,
    extraInSqlite: extraAgentIds.length,
    driftedCount: items.length,
    driftedByField,
    missingAgentIds,
    extraAgentIds,
    items,
    authoritativeStore: 'legacy-json',
  };
}

export type RegistryReadStaleReason = 'missing' | 'missing_stamp' | 'digest_mismatch' | 'row_mismatch';

export interface LegacyOrphanAgentEntry {
  readonly orphanAgentId: string;
  readonly canonicalAgentId: string;
  readonly legacySessionId: string;
  readonly scheme: Exclude<AgentIdScheme, 'canonical_session'>;
  readonly handle: string;
  readonly displayName: string;
  readonly hasCanonicalRow: boolean;
  readonly referencedTables: readonly string[];
}

export interface LegacyOrphanAgentReport {
  readonly checkedAt: string;
  readonly orphans: readonly LegacyOrphanAgentEntry[];
  readonly totalOrphans: number;
  readonly readOnly: true;
  readonly autoMerged: false;
}

/**
 * Strictly read-only inspection of orphan `agents` rows produced by the three pre-unification ID schemes
 * (`legacy_team_participant`, `legacy_participant`, `legacy_live_bridge`) plus any tables still referencing
 * them. Never writes to SQLite and never auto-merges two agent rows.
 */
export function inspectLegacyOrphanAgents(
  db: LatticeDb,
  sessions: readonly ManagedSession[],
  teamHints?: ReadonlyMap<string, LegacyTeamParticipantHint>,
  options: { readonly now?: () => Date } = {},
): LegacyOrphanAgentReport {
  const checkedAt = (options.now ?? (() => new Date()))().toISOString();
  const registry = new AgentRegistry(db);
  const allAgents = registry.listAgents({ includeTombstoned: true });
  const byId = new Map<string, PersistentAgent>(allAgents.map((a) => [a.id, a] as const));
  const seenOrphanIds = new Set<string>();
  const orphans: LegacyOrphanAgentEntry[] = [];

  for (const session of sessions) {
    const hint = teamHints?.get(session.id);
    const canonicalId = managedSessionAgentId(session);
    const hasCanonicalRow = byId.has(canonicalId);
    const candidates = allCandidateAgentIdsForSession(session.id, hint);
    for (const candidate of candidates) {
      if (candidate.scheme === 'canonical_session') continue;
      if (seenOrphanIds.has(candidate.id)) continue;
      const orphanAgent = byId.get(candidate.id);
      if (!orphanAgent) continue;
      seenOrphanIds.add(candidate.id);
      orphans.push({
        orphanAgentId: candidate.id,
        canonicalAgentId: canonicalId,
        legacySessionId: session.id,
        scheme: candidate.scheme,
        handle: orphanAgent.handle,
        displayName: redactSecrets(orphanAgent.displayName),
        hasCanonicalRow,
        referencedTables: registry.inspectAgentReferences(candidate.id),
      });
    }
  }

  orphans.sort((a, b) => a.orphanAgentId.localeCompare(b.orphanAgentId));
  return {
    checkedAt,
    orphans,
    totalOrphans: orphans.length,
    readOnly: true,
    autoMerged: false,
  };
}

interface SqliteWatermark {
  readonly db: LatticeDb;
  readonly dataVersion: number;
  readonly totalChanges: number;
}

interface WatermarkStatements {
  readonly dataVersion: StatementSync;
  readonly totalChanges: StatementSync;
}

const watermarkStmtCache = new WeakMap<DatabaseSync, WatermarkStatements>();

function readSqliteWatermark(db: LatticeDb): SqliteWatermark {
  let stmts = watermarkStmtCache.get(db.rawDb);
  if (!stmts) {
    stmts = {
      dataVersion: db.rawDb.prepare('PRAGMA data_version'),
      totalChanges: db.rawDb.prepare('SELECT total_changes() AS c'),
    };
    watermarkStmtCache.set(db.rawDb, stmts);
  }
  const dvRow = stmts.dataVersion.get() as { data_version?: number } | undefined;
  const tcRow = stmts.totalChanges.get() as { c?: number } | undefined;
  return {
    db,
    dataVersion: Number(dvRow?.data_version ?? 0),
    totalChanges: Number(tcRow?.c ?? 0),
  };
}

function watermarksEqual(a: SqliteWatermark | undefined, b: SqliteWatermark): boolean {
  return Boolean(a && a.db === b.db && a.dataVersion === b.dataVersion && a.totalChanges === b.totalChanges);
}

function sessionProjectionInputKey(session: ManagedSession, hint?: LegacyTeamParticipantHint): string {
  const cfg = session.config;
  return JSON.stringify([
    session.id,
    managedSessionAgentId(session),
    session.provider,
    session.title ?? '',
    session.updatedAt ?? '',
    session.createdAt ?? '',
    session.archivedAt ?? null,
    cfg?.role ?? null,
    cfg?.policy ?? null,
    cfg?.access ?? null,
    cfg?.network ?? null,
    cfg?.approvals ?? null,
    cfg?.model ?? null,
    cfg?.effort ?? null,
    cfg?.domains ?? null,
    cfg?.tools ?? null,
    cfg?.grants ?? null,
    cfg?.mcp ?? null,
    cfg?.mcpRead ?? null,
    hint ? [hint.teamId, hint.participantId, hint.handle ?? null, hint.role ?? null, hint.color ?? null] : null,
  ]);
}

function applyProjectedAgentToSession(
  session: ManagedSession,
  agent: PersistentAgent,
  hint?: LegacyTeamParticipantHint,
): ManagedSession {
  const nextConfig: ManagedConfig = {
    ...session.config,
    policy: agent.roleDefaults.policy,
    ...(agent.roleDefaults.model ? { model: agent.roleDefaults.model } : {}),
  };

  // Preserve omitted `config.role` (e.g. UI configFrom for Edit/Review agents where roleOf() derives role from policy)
  // and keep explicit `session.config.role` when a team hint supplies a different role label, so switch-ON matches switch-OFF identically.
  if (session.config?.role === undefined) {
    delete nextConfig.role;
  } else {
    nextConfig.role = hint?.role && hint.role !== session.config.role
      ? session.config.role
      : agent.roleDefaults.role;
  }
  if (session.config?.network === undefined) {
    delete nextConfig.network;
  } else {
    nextConfig.network = agent.roleDefaults.network;
  }

  if (agent.roleDefaults.effort !== undefined) nextConfig.effort = agent.roleDefaults.effort;
  else delete nextConfig.effort;
  if (agent.roleDefaults.access !== undefined) nextConfig.access = agent.roleDefaults.access;
  else delete nextConfig.access;
  if (agent.roleDefaults.approvals !== undefined) nextConfig.approvals = agent.roleDefaults.approvals;
  else delete nextConfig.approvals;
  if (agent.roleDefaults.domains?.length) nextConfig.domains = [...agent.roleDefaults.domains];
  else delete nextConfig.domains;
  if (agent.roleDefaults.tools?.length) nextConfig.tools = [...agent.roleDefaults.tools];
  else delete nextConfig.tools;
  if (agent.roleDefaults.grants?.length) nextConfig.grants = [...agent.roleDefaults.grants] as ManagedConfig['grants'];
  else delete nextConfig.grants;
  if (agent.roleDefaults.mcp?.length) nextConfig.mcp = [...agent.roleDefaults.mcp];
  else delete nextConfig.mcp;
  if (agent.roleDefaults.mcpRead?.length) nextConfig.mcpRead = [...agent.roleDefaults.mcpRead];
  else delete nextConfig.mcpRead;

  // Never replace an agent's title with a scrubbed/trimmed/80-char or handle-fallback displayName when SQLite is fresh.
  const title = agent.displayName === session.title ? agent.displayName : session.title;
  return {
    ...session,
    title,
    config: nextConfig,
  };
}

interface FreshnessCheckResult {
  readonly fromRegistry: boolean;
  readonly stale: boolean;
  readonly staleReason?: RegistryReadStaleReason;
  readonly agent?: PersistentAgent;
}

function verifyProjectedAgentFreshness(
  session: ManagedSession,
  hint: LegacyTeamParticipantHint | undefined,
  agent: PersistentAgent | undefined,
  metaValue: string | undefined,
  expectedDigest: string,
): FreshnessCheckResult {
  if (!agent) {
    return { fromRegistry: false, stale: true, staleReason: 'missing' };
  }

  let storedUpdatedAt: string | undefined;
  let storedDigest: string | undefined;
  if (typeof metaValue === 'string') {
    try {
      const parsed = JSON.parse(metaValue) as { sourceUpdatedAt?: unknown; sourceDigest?: unknown };
      if (typeof parsed.sourceUpdatedAt === 'string') storedUpdatedAt = parsed.sourceUpdatedAt;
      if (typeof parsed.sourceDigest === 'string') storedDigest = parsed.sourceDigest;
    } catch {
      // Malformed metadata entry is treated as missing stamp -> fall back to live JSON.
    }
  }

  const expectedUpdatedAt = session.updatedAt || session.createdAt;
  if (!storedUpdatedAt || !storedDigest) {
    return { fromRegistry: false, stale: true, staleReason: 'missing_stamp' };
  }
  if (storedDigest !== expectedDigest) {
    return { fromRegistry: false, stale: true, staleReason: 'digest_mismatch' };
  }
  const storedMs = Date.parse(storedUpdatedAt);
  const expectedMs = Date.parse(expectedUpdatedAt);
  if (!Number.isFinite(storedMs) || !Number.isFinite(expectedMs) || expectedMs < storedMs) {
    return { fromRegistry: false, stale: true, staleReason: 'digest_mismatch' };
  }

  const projected = projectLegacySessionIdentity(session, hint, agent.handle);
  if (
    !projected
    || (session.agentId && agent.id !== projected.agentId)
    || agent.displayName !== projected.displayName
    || agent.hue !== projected.hue
    || agent.status !== projected.status
    || (agent.archivedAt ?? null) !== (session.archivedAt ?? null)
    || canonicalRoleDefaultsForDigest(agent.roleDefaults) !== canonicalRoleDefaultsForDigest(projected.roleDefaults)
  ) {
    return { fromRegistry: false, stale: true, staleReason: 'row_mismatch' };
  }

  return {
    fromRegistry: true,
    stale: false,
    agent,
  };
}

/**
 * Projects a read-only `ManagedSession` view from the SQLite `AgentRegistry` when `LATTICE_NATIVE_AGENT_REGISTRY_READ`
 * is explicitly ON. Never mutates the input `ManagedSession` and preserves runtime-only fields not modeled in `agents`.
 *
 * Verifies freshness against the live JSON `ManagedSession` (`sourceUpdatedAt`, `sourceDigest`, and row identity/defaults):
 * if the SQLite row is missing or stale (e.g., failed sync or external SQLite divergence), falls back immediately to live JSON.
 * Strictly read-only: performs zero writes and never replaces `session.title` with a scrubbed/truncated 80-char displayName.
 */
export function projectManagedSessionFromRegistry(
  db: LatticeDb,
  session: ManagedSession,
  hint?: LegacyTeamParticipantHint,
): {
  readonly session: ManagedSession;
  readonly fromRegistry: boolean;
  readonly stale: boolean;
  readonly staleReason?: RegistryReadStaleReason;
  readonly agent?: PersistentAgent;
} {
  const execId = deterministicLegacyExecId(session.id);
  const canonicalId = managedSessionAgentId(session);
  const registry = new AgentRegistry(db);
  let agent = registry.getAgent(canonicalId);
  if (!agent) {
    const execRow = db.rawDb
      .prepare('SELECT agent_id FROM execution_sessions WHERE id = ?')
      .get(execId) as { agent_id: string } | undefined;
    if (execRow?.agent_id && execRow.agent_id !== canonicalId) {
      agent = registry.getAgent(execRow.agent_id);
    }
  }
  if (!agent) {
    return { session, fromRegistry: false, stale: true, staleReason: 'missing' };
  }

  const metaRow = db.rawDb
    .prepare('SELECT value FROM metadata WHERE key = ?')
    .get(`${SHADOW_SESSION_META_PREFIX}${execId}`) as { value?: string } | undefined;

  const expectedDigest = computeManagedSessionSourceDigest(session, hint);
  const checked = verifyProjectedAgentFreshness(session, hint, agent, metaRow?.value, expectedDigest);
  if (!checked.fromRegistry || !checked.agent) {
    return {
      session,
      fromRegistry: false,
      stale: checked.stale,
      ...(checked.staleReason ? { staleReason: checked.staleReason } : {}),
    };
  }

  return {
    session: applyProjectedAgentToSession(session, checked.agent, hint),
    fromRegistry: true,
    stale: false,
    agent: checked.agent,
  };
}

/**
 * Coordinates WP-1 startup shadow import, identity drift reporting for System, and
 * `LATTICE_NATIVE_AGENT_REGISTRY_READ` reads (defaults ON in v2 when shadowDb is on; OFF in v1/main)
 * without touching legacy JSON authority.
 */
export class AgentRegistryShadowCoordinator {
  readonly dataDir: string;
  readonly registryReadEnabled: boolean;
  private readonly getPersistence: () => LatticePersistenceOwner | undefined;
  private readonly getSessions: () => readonly ManagedSession[];
  private readonly liveTeamHintsProvider?: () => ReadonlyMap<string, LegacyTeamParticipantHint>;
  private readonly now: () => Date;

  private lastImportSummary: ShadowImportSummary | undefined;
  private lastImportStatus: ShadowImportLifecycleStatus = 'idle';
  private lastImportAt: string | undefined;
  private importCompleted = false;
  private importInProgress = false;
  private importProcessedSessions: number | undefined;
  private importTotalSessions: number | undefined;
  private startupImportCancelled = false;
  private startupImportPromise: Promise<ShadowImportSummary | undefined> | undefined;
  private startupImportTimer: NodeJS.Timeout | undefined;
  private startupImportWake: (() => void) | undefined;
  private lastDriftReport: AgentIdentityDriftReport | undefined;
  private lastError: string | undefined;
  private cachedTeamHints: ReadonlyMap<string, LegacyTeamParticipantHint> | undefined;
  private driftDirty = false;
  private driftTimer: NodeJS.Timeout | undefined;
  private registryReadHits = 0;
  private registryReadFallbacks = 0;
  private registryReadStaleFallbacks = 0;
  private readCacheWatermark: SqliteWatermark | undefined;
  private readonly readProjectionCache = new Map<string, { readonly inputKey: string; readonly result: FreshnessCheckResult }>();
  private readonly digestCacheByInputKey = new Map<string, string>();
  private cachedHotSqliteHints: ReadonlyMap<string, LegacyTeamParticipantHint> | undefined;

  invalidateReadCache(): void {
    this.readCacheWatermark = undefined;
    this.readProjectionCache.clear();
    this.cachedHotSqliteHints = undefined;
  }

  private getOrComputeDigest(inputKey: string, session: ManagedSession, hint?: LegacyTeamParticipantHint): string {
    const cached = this.digestCacheByInputKey.get(inputKey);
    if (cached !== undefined) return cached;
    const digest = computeManagedSessionSourceDigest(session, hint);
    if (this.digestCacheByInputKey.size >= 2000) {
      this.digestCacheByInputKey.clear();
    }
    this.digestCacheByInputKey.set(inputKey, digest);
    return digest;
  }

  private syncWatermark(db: LatticeDb): SqliteWatermark {
    const current = readSqliteWatermark(db);
    if (!watermarksEqual(this.readCacheWatermark, current)) {
      this.readProjectionCache.clear();
      this.cachedHotSqliteHints = undefined;
      this.readCacheWatermark = current;
    }
    return current;
  }

  private resolveHotTeamHintsMap(db: LatticeDb): ReadonlyMap<string, LegacyTeamParticipantHint> | undefined {
    if (this.liveTeamHintsProvider) {
      return this.liveTeamHintsProvider();
    }
    if (this.cachedHotSqliteHints !== undefined) {
      return this.cachedHotSqliteHints;
    }
    if (isSqliteRoomsAuthoritative(db.rawDb)) {
      this.cachedHotSqliteHints = readSqliteTeamParticipantHints(db.rawDb).bySessionId;
      return this.cachedHotSqliteHints;
    }
    this.cachedHotSqliteHints = new Map();
    return this.cachedHotSqliteHints;
  }

  constructor(options: AgentRegistryShadowOptions) {
    this.dataDir = options.dataDir;
    this.registryReadEnabled = Boolean(options.registryReadEnabled);
    this.getPersistence = options.getPersistence;
    this.getSessions = options.getSessions;
    this.liveTeamHintsProvider = options.getTeamHints;
    this.now = options.now ?? (() => new Date());
  }

  private openDb(): LatticeDb | undefined {
    const owner = this.getPersistence();
    if (!owner || !owner.isOpen || owner.schemaTooNew) return undefined;
    return owner.db;
  }

  private resolveTeamHintsForCompare(db: LatticeDb): ReadonlyMap<string, LegacyTeamParticipantHint> {
    if (this.liveTeamHintsProvider) {
      const live = this.liveTeamHintsProvider();
      this.cachedTeamHints = live;
      return live;
    }
    if (isSqliteRoomsAuthoritative(db.rawDb)) {
      const hints = readSqliteTeamParticipantHints(db.rawDb).bySessionId;
      this.cachedTeamHints = hints;
      return hints;
    }
    const hints = readLegacyTeamParticipantHints(this.dataDir, db);
    this.cachedTeamHints = hints;
    return hints;
  }

  /**
   * Resolves a single session's team hint for `onSessionMutation` without calling `getTeamHints()`
   * or parsing `rooms.json` from disk: uses cached hints from startup import / drift refresh or
   * existing SQLite `metadata` when available.
   */
  private resolveTeamHintForMutation(db: LatticeDb, sessionId: string): LegacyTeamParticipantHint | undefined {
    const cached = this.cachedTeamHints?.get(sessionId);
    if (cached) return cached;
    if (this.cachedTeamHints === undefined && isSqliteRoomsAuthoritative(db.rawDb)) {
      return readSqliteTeamParticipantHints(db.rawDb).bySessionId.get(sessionId);
    }
    return undefined;
  }

  /**
   * Runs the idempotent WP-1 legacy managed-state shadow import synchronously when `shadowDb` is open & writable.
   * Retained for direct callers/tests; server startup uses `runStartupShadowImportAsync` with a bounded budget.
   */
  runStartupShadowImport(options?: { readonly force?: boolean; readonly budgetMs?: number; readonly nowMs?: () => number }): ShadowImportSummary | undefined {
    const owner = this.getPersistence();
    if (!owner || !owner.isOpen || owner.readOnly || owner.schemaTooNew) {
      return undefined;
    }
    if (isAgentsSqliteAuthoritativeDb(owner.db)) {
      this.importInProgress = false;
      this.importCompleted = true;
      this.lastImportStatus = 'skipped';
      this.lastImportAt = this.now().toISOString();
      this.lastError = undefined;
      return undefined;
    }
    try {
      const liveHints = this.liveTeamHintsProvider?.();
      if (liveHints !== undefined) {
        this.cachedTeamHints = liveHints;
      }
      const summary = importLegacyManagedState(owner.db, {
        dataDir: this.dataDir,
        now: this.now,
        ...(liveHints !== undefined ? { teamHints: liveHints } : {}),
        ...(options?.force !== undefined ? { force: options.force } : {}),
        ...(options?.budgetMs !== undefined ? { budgetMs: options.budgetMs } : {}),
        ...(options?.nowMs ? { nowMs: options.nowMs } : {}),
      });
      this.lastImportSummary = summary;
      this.lastImportStatus = summary.status;
      this.lastImportAt = this.now().toISOString();
      this.importInProgress = false;
      this.importCompleted = summary.status === 'completed' || summary.status === 'skipped';
      this.lastError = undefined;
      if (summary.status !== 'deferred') {
        this.compareDrift();
      }
      return summary;
    } catch (err) {
      this.lastImportStatus = 'error';
      this.lastImportAt = this.now().toISOString();
      this.importInProgress = false;
      this.importCompleted = false;
      this.lastError = sanitizeError(err);
      return undefined;
    }
  }

  /**
   * Starts a non-blocking, chunked, resumable startup shadow import off the boot path:
   * - Reads legacy JSON files asynchronously via `fs.promises.readFile`.
   * - Commits small slices (`sliceSessions = 25`, `sliceBudgetMs = 25`) separated by yielded ticks,
   *   persisting `metadata['shadow_import:cursor']` so a restart mid-import resumes automatically.
   * - Cancels cleanly on `stopStartupShadowImport()` and exposes `whenStartupImportIdle()` for tests.
   */
  startStartupShadowImport(options?: {
    readonly sliceSessions?: number;
    readonly sliceBudgetMs?: number;
    readonly tickDelayMs?: number;
    readonly force?: boolean;
    readonly nowMs?: () => number;
  }): void {
    if (this.startupImportPromise) return;
    const owner = this.getPersistence();
    if (!owner || !owner.isOpen || owner.readOnly || owner.schemaTooNew) {
      return;
    }
    if (isAgentsSqliteAuthoritativeDb(owner.db)) {
      this.importInProgress = false;
      this.importCompleted = true;
      this.lastImportStatus = 'skipped';
      this.lastImportAt = this.now().toISOString();
      this.lastError = undefined;
      return;
    }
    this.startupImportCancelled = false;
    this.importInProgress = true;
    this.importCompleted = false;
    this.lastImportStatus = 'running';

    const yieldTick = (delayMs: number): Promise<void> =>
      new Promise<void>((resolve) => {
        if (this.startupImportCancelled) {
          resolve();
          return;
        }
        const finish = () => {
          this.startupImportTimer = undefined;
          this.startupImportWake = undefined;
          resolve();
        };
        this.startupImportWake = finish;
        if (delayMs > 0) {
          this.startupImportTimer = setTimeout(finish, delayMs);
          this.startupImportTimer.unref?.();
        } else {
          const imm = setImmediate(finish);
          imm.unref?.();
        }
      });

    const readOptionalAsync = async (filePath: string): Promise<Buffer | null> => {
      try {
        return await fs.promises.readFile(filePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
        throw err;
      }
    };

    const sliceSessions = options?.sliceSessions ?? 25;
    const sliceBudgetMs = options?.sliceBudgetMs ?? 25;
    const tickDelayMs = Math.max(0, options?.tickDelayMs ?? 0);

    const run = (async (): Promise<ShadowImportSummary | undefined> => {
      try {
        await yieldTick(0);
        if (this.startupImportCancelled) {
          this.importInProgress = false;
          if (!this.importCompleted) this.lastImportStatus = 'deferred';
          return this.lastImportSummary;
        }
        const liveOwner = this.getPersistence();
        if (!liveOwner || !liveOwner.isOpen || liveOwner.readOnly || liveOwner.schemaTooNew) {
          this.importInProgress = false;
          if (!this.importCompleted) this.lastImportStatus = 'deferred';
          return undefined;
        }
        if (isAgentsSqliteAuthoritativeDb(liveOwner.db)) {
          this.importInProgress = false;
          this.importCompleted = true;
          this.lastImportStatus = 'skipped';
          this.lastImportAt = this.now().toISOString();
          this.lastError = undefined;
          return undefined;
        }
        const existingCursor = readShadowImportCursor(liveOwner.db);
        if (existingCursor) {
          this.importProcessedSessions = existingCursor.nextIndex;
          this.importTotalSessions = existingCursor.totalSessions;
        }
        const liveHints = this.liveTeamHintsProvider?.();
        if (liveHints !== undefined) {
          this.cachedTeamHints = liveHints;
        }
        const shouldReadRoomsFile = liveHints === undefined && !isSqliteRoomsAuthoritative(liveOwner.db.rawDb);
        const [stateBytes, roomsBytes, custodyBytes] = await Promise.all([
          readOptionalAsync(path.join(this.dataDir, 'orchestration', 'state.json')),
          shouldReadRoomsFile ? readOptionalAsync(path.join(this.dataDir, 'rooms', 'rooms.json')) : Promise.resolve(undefined),
          readOptionalAsync(path.join(this.dataDir, 'orchestration', 'custody.json')),
        ]);

        let forceFirstSlice = Boolean(options?.force);
        while (!this.startupImportCancelled) {
          await yieldTick(tickDelayMs);
          if (this.startupImportCancelled) break;
          const activeOwner = this.getPersistence();
          if (!activeOwner || !activeOwner.isOpen || activeOwner.readOnly || activeOwner.schemaTooNew) {
            break;
          }
          if (isAgentsSqliteAuthoritativeDb(activeOwner.db)) {
            this.importInProgress = false;
            this.importCompleted = true;
            this.lastImportStatus = 'skipped';
            this.lastImportAt = this.now().toISOString();
            this.lastError = undefined;
            return undefined;
          }
          const chunk = importLegacyManagedStateChunk(activeOwner.db, {
            dataDir: this.dataDir,
            now: this.now,
            sliceSessions,
            sliceBudgetMs,
            ...(options?.nowMs ? { nowMs: options.nowMs } : {}),
            ...(liveHints !== undefined ? { teamHints: liveHints } : {}),
            ...(forceFirstSlice ? { force: true } : {}),
            preloaded: {
              stateBytes,
              ...(roomsBytes !== undefined ? { roomsBytes } : {}),
              custodyBytes,
            },
          });
          forceFirstSlice = false;
          this.lastImportSummary = chunk.summary;
          this.importProcessedSessions = chunk.processedSessions;
          this.importTotalSessions = chunk.totalSessions;
          this.lastImportAt = this.now().toISOString();
          this.lastError = undefined;
          if (chunk.done) {
            this.importCompleted = true;
            this.importInProgress = false;
            this.lastImportStatus = chunk.summary.status;
            this.compareDrift();
            return chunk.summary;
          }
          this.importCompleted = false;
          this.importInProgress = true;
          this.lastImportStatus = 'running';
        }

        this.importInProgress = false;
        if (!this.importCompleted) {
          this.lastImportStatus = 'deferred';
        }
        return this.lastImportSummary;
      } catch (err) {
        this.importInProgress = false;
        this.importCompleted = false;
        this.lastImportStatus = 'error';
        this.lastImportAt = this.now().toISOString();
        this.lastError = sanitizeError(err);
        return undefined;
      }
    })();

    this.startupImportPromise = run;
    void run.finally(() => {
      if (this.startupImportPromise === run) {
        this.startupImportPromise = undefined;
      }
    });
  }

  /** Cancels any active background startup shadow import cleanly (persisted cursor resumes on next boot). */
  stopStartupShadowImport(): void {
    this.startupImportCancelled = true;
    if (this.startupImportTimer) {
      clearTimeout(this.startupImportTimer);
      this.startupImportTimer = undefined;
    }
    const wake = this.startupImportWake;
    this.startupImportWake = undefined;
    wake?.();
  }

  /** Resolves once any in-flight background startup shadow import settles (for deterministic tests). */
  async whenStartupImportIdle(): Promise<ShadowImportSummary | undefined> {
    if (this.startupImportPromise) {
      return this.startupImportPromise;
    }
    return this.lastImportSummary;
  }

  /**
   * Bounded asynchronous startup shadow import: yields with `setImmediate`, reads legacy JSON files via
   * `fs.promises.readFile`, enforces `budgetMs` (default 2000ms), and records `lastImportStatus = 'deferred'`
   * if over budget without blocking server startup. Never reads `rooms.json` from disk when live
   * `RoomService` team hints or authoritative SQLite room state are available.
   */
  async runStartupShadowImportAsync(
    options?: { readonly budgetMs?: number; readonly nowMs?: () => number; readonly force?: boolean },
  ): Promise<ShadowImportSummary | undefined> {
    const owner = this.getPersistence();
    if (!owner || !owner.isOpen || owner.readOnly || owner.schemaTooNew) {
      return undefined;
    }
    if (isAgentsSqliteAuthoritativeDb(owner.db)) {
      this.importInProgress = false;
      this.importCompleted = true;
      this.lastImportStatus = 'skipped';
      this.lastImportAt = this.now().toISOString();
      this.lastError = undefined;
      return undefined;
    }
    const budgetMs = options?.budgetMs ?? 2_000;
    const nowMs = options?.nowMs ?? (() => Date.now());
    const startedMs = nowMs();
    const readOptionalAsync = async (filePath: string): Promise<Buffer | null> => {
      try {
        return await fs.promises.readFile(filePath);
      } catch (err) {
        if ((err as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
        throw err;
      }
    };
    try {
      await new Promise<void>((r) => setImmediate(r));
      const liveHints = this.liveTeamHintsProvider?.();
      if (liveHints !== undefined) {
        this.cachedTeamHints = liveHints;
      }
      const shouldReadRoomsFile = liveHints === undefined && !isSqliteRoomsAuthoritative(owner.db.rawDb);
      const [stateBytes, roomsBytes, custodyBytes] = await Promise.all([
        readOptionalAsync(path.join(this.dataDir, 'orchestration', 'state.json')),
        shouldReadRoomsFile ? readOptionalAsync(path.join(this.dataDir, 'rooms', 'rooms.json')) : Promise.resolve(undefined),
        readOptionalAsync(path.join(this.dataDir, 'orchestration', 'custody.json')),
      ]);
      await new Promise<void>((r) => setImmediate(r));
      const remainingBudget = Math.max(0, budgetMs - (nowMs() - startedMs));
      const summary = importLegacyManagedState(owner.db, {
        dataDir: this.dataDir,
        now: this.now,
        budgetMs: remainingBudget,
        nowMs,
        ...(liveHints !== undefined ? { teamHints: liveHints } : {}),
        ...(options?.force !== undefined ? { force: options.force } : {}),
        preloaded: {
          stateBytes,
          ...(roomsBytes !== undefined ? { roomsBytes } : {}),
          custodyBytes,
        },
      });
      this.lastImportSummary = summary;
      this.lastImportStatus = summary.status;
      this.lastImportAt = this.now().toISOString();
      this.importInProgress = false;
      this.importCompleted = summary.status === 'completed' || summary.status === 'skipped';
      this.lastError = undefined;
      if (summary.status !== 'deferred') {
        this.compareDrift();
      }
      return summary;
    } catch (err) {
      this.lastImportStatus = 'error';
      this.lastImportAt = this.now().toISOString();
      this.importInProgress = false;
      this.importCompleted = false;
      this.lastError = sanitizeError(err);
      return undefined;
    }
  }

  /** Starts a low-priority `.unref()`'d periodic drift refresh timer (default 60s) off hot request/mutation paths. */
  startDriftSchedule(options?: { readonly intervalMs?: number }): void {
    this.stopDriftSchedule();
    const intervalMs = Math.max(10, options?.intervalMs ?? 60_000);
    this.driftTimer = setInterval(() => {
      if (this.driftDirty || !this.lastDriftReport) {
        this.compareDrift();
      }
    }, intervalMs);
    this.driftTimer.unref?.();
  }

  /** Stops the periodic drift refresh timer cleanly (idempotent). */
  stopDriftSchedule(): void {
    if (this.driftTimer) {
      clearInterval(this.driftTimer);
      this.driftTimer = undefined;
    }
  }

  /** Computes and caches a fresh identity drift report between live JSON `ManagedSessions` and SQLite `AgentRegistry`. */
  compareDrift(): AgentIdentityDriftReport | undefined {
    const db = this.openDb();
    if (!db) return undefined;
    try {
      const report = compareAgentIdentityDrift(db, this.getSessions(), {
        teamHints: this.resolveTeamHintsForCompare(db),
        now: this.now,
      });
      this.lastDriftReport = report;
      this.driftDirty = false;
      this.lastError = undefined;
      return report;
    } catch (err) {
      this.lastError = sanitizeError(err);
      return undefined;
    }
  }

  getLastImportSummary(): ShadowImportSummary | undefined {
    return this.lastImportSummary;
  }

  getCandidateDuplicates(): readonly ShadowImportCandidateDuplicate[] {
    return this.lastImportSummary?.candidateDuplicates ?? [];
  }

  /** Returns the cached drift report ONLY (never runs synchronous `compareDrift()` on hot paths). */
  getDriftReport(): AgentIdentityDriftReport | undefined {
    return this.lastDriftReport;
  }

  /** Sanitized drift summary callback for `NativeHostsManager.bindAgentRegistryDriftSummary` / System status (cached ONLY). */
  getDriftSummary(): AgentRegistryDriftSummary {
    const report = this.lastDriftReport;
    const imp = this.lastImportSummary;
    const shadowImported = this.lastImportStatus === 'completed'
      || (this.lastImportStatus === 'skipped' && Boolean((imp?.importedAgents ?? 0) > 0 || (imp?.importedSessions ?? 0) > 0));
    const parsedCheckedAt = report?.checkedAt ? Date.parse(report.checkedAt) : Number.NaN;
    const ageMs = Number.isFinite(parsedCheckedAt) ? Math.max(0, this.now().getTime() - parsedCheckedAt) : undefined;
    return {
      checked: Boolean(report),
      equivalent: report ? report.equivalent : true,
      ...(report?.checkedAt ? { checkedAt: report.checkedAt } : {}),
      ...(ageMs !== undefined ? { ageMs } : {}),
      shadowImported,
      importCompleted: this.importCompleted,
      importInProgress: this.importInProgress,
      ...(this.importProcessedSessions !== undefined ? { importProcessedSessions: this.importProcessedSessions } : {}),
      ...(this.importTotalSessions !== undefined ? { importTotalSessions: this.importTotalSessions } : {}),
      lastImportStatus: this.lastImportStatus,
      ...(this.lastImportAt ? { lastImportAt: this.lastImportAt } : {}),
      importedAgents: imp?.importedAgents ?? 0,
      importedSessions: imp?.importedSessions ?? 0,
      candidateDuplicateCount: imp?.candidateDuplicates.length ?? 0,
      jsonCount: report?.jsonCount ?? 0,
      sqliteCount: report?.sqliteCount ?? 0,
      missingInSqlite: report?.missingInSqlite ?? 0,
      extraInSqlite: report?.extraInSqlite ?? 0,
      driftedCount: report?.driftedCount ?? 0,
      driftedByField: report?.driftedByField ?? { name: 0, hue: 0, role: 0, defaults: 0 },
      registryReadEnabled: this.registryReadEnabled,
      authoritativeStore: 'legacy-json',
      ...(this.lastError ? { lastError: this.lastError } : {}),
    };
  }

  /** Lists persistent agents directly from the SQLite `AgentRegistry` when open. */
  listRegistryAgents(): PersistentAgent[] {
    const db = this.openDb();
    if (!db) return [];
    return new AgentRegistry(db).listAgents();
  }

  /**
   * Projects a single read-only `ManagedSession`:
   * - When `LATTICE_NATIVE_AGENT_REGISTRY_READ` is OFF (default in v1/main): returns `session` unchanged (zero SQLite reads).
   * - When ON: validates SQLite watermark + input fingerprint first (zero per-call table queries or SHA-256 hashes on
   *   steady-state ticks) and falls back immediately to live JSON if missing, stale, or unavailable.
   */
  projectSession(session: ManagedSession): ManagedSession {
    if (!this.registryReadEnabled) return session;
    const db = this.openDb();
    if (!db) {
      this.invalidateReadCache();
      this.registryReadFallbacks += 1;
      return session;
    }
    try {
      this.syncWatermark(db);
      const hint = this.resolveHotTeamHintsMap(db)?.get(session.id);
      const inputKey = sessionProjectionInputKey(session, hint);
      const cached = this.readProjectionCache.get(session.id);
      let checked: FreshnessCheckResult;
      if (cached && cached.inputKey === inputKey) {
        checked = cached.result;
      } else {
        const expectedDigest = this.getOrComputeDigest(inputKey, session, hint);
        const execId = deterministicLegacyExecId(session.id);
        const canonicalId = managedSessionAgentId(session);
        const registry = new AgentRegistry(db);
        let agent = registry.getAgent(canonicalId);
        if (!agent) {
          const execRow = db.rawDb
            .prepare('SELECT agent_id FROM execution_sessions WHERE id = ?')
            .get(execId) as { agent_id: string } | undefined;
          if (execRow?.agent_id && execRow.agent_id !== canonicalId) {
            agent = registry.getAgent(execRow.agent_id);
          }
        }
        const metaRow = agent
          ? (db.rawDb
            .prepare('SELECT value FROM metadata WHERE key = ?')
            .get(`${SHADOW_SESSION_META_PREFIX}${execId}`) as { value?: string } | undefined)
          : undefined;
        checked = verifyProjectedAgentFreshness(session, hint, agent, metaRow?.value, expectedDigest);
        this.readProjectionCache.set(session.id, { inputKey, result: checked });
      }

      if (checked.fromRegistry && checked.agent) {
        this.registryReadHits += 1;
        return applyProjectedAgentToSession(session, checked.agent, hint);
      }
      this.registryReadFallbacks += 1;
      if (checked.stale) {
        this.registryReadStaleFallbacks += 1;
      }
      return session;
    } catch {
      this.invalidateReadCache();
      this.registryReadFallbacks += 1;
      return session;
    }
  }

  /**
   * Projects a list of read-only `ManagedSession` views according to `LATTICE_NATIVE_AGENT_REGISTRY_READ`.
   * Checks the SQLite mutation watermark ONCE per call and batches cache-miss lookups so repeated 700ms room
   * ticks execute zero per-session SQLite table queries or SHA-256 hashes while never serving stale data.
   */
  projectSessions(sessions: readonly ManagedSession[]): ManagedSession[] {
    if (!this.registryReadEnabled) return [...sessions];
    if (sessions.length === 0) return [];
    const db = this.openDb();
    if (!db) {
      this.invalidateReadCache();
      this.registryReadFallbacks += sessions.length;
      return [...sessions];
    }
    try {
      this.syncWatermark(db);
      const hintsMap = this.resolveHotTeamHintsMap(db);
      const prepared: Array<{
        readonly session: ManagedSession;
        readonly hint: LegacyTeamParticipantHint | undefined;
        readonly inputKey: string;
        readonly cached: FreshnessCheckResult | undefined;
      }> = [];
      const misses: number[] = [];

      for (let i = 0; i < sessions.length; i += 1) {
        const session = sessions[i]!;
        const hint = hintsMap?.get(session.id);
        const inputKey = sessionProjectionInputKey(session, hint);
        const entry = this.readProjectionCache.get(session.id);
        const hit = entry && entry.inputKey === inputKey ? entry.result : undefined;
        prepared.push({ session, hint, inputKey, cached: hit });
        if (!hit) {
          misses.push(i);
        }
      }

      if (misses.length > 0) {
        const registry = new AgentRegistry(db);
        const execIds = misses.map((idx) => deterministicLegacyExecId(prepared[idx]!.session.id));
        const canonicalIds = misses.map((idx) => managedSessionAgentId(prepared[idx]!.session));
        const agentsById = registry.getAgentsByIds(canonicalIds);

        // Only query execution_sessions for any miss whose canonical agent row was absent.
        const missingExecIds: string[] = [];
        for (let m = 0; m < misses.length; m += 1) {
          if (!agentsById.has(canonicalIds[m]!)) {
            missingExecIds.push(execIds[m]!);
          }
        }
        const fallbackAgentIdByExecId = new Map<string, string>();
        if (missingExecIds.length > 0) {
          const placeholders = missingExecIds.map(() => '?').join(', ');
          const execRows = db.rawDb
            .prepare(`SELECT id, agent_id FROM execution_sessions WHERE id IN (${placeholders})`)
            .all(...missingExecIds) as Array<{ id: string; agent_id: string }>;
          const extraAgentIds: string[] = [];
          for (const row of execRows) {
            fallbackAgentIdByExecId.set(row.id, row.agent_id);
            if (!agentsById.has(row.agent_id)) extraAgentIds.push(row.agent_id);
          }
          if (extraAgentIds.length > 0) {
            for (const [id, agent] of registry.getAgentsByIds(extraAgentIds).entries()) {
              agentsById.set(id, agent);
            }
          }
        }

        // Batch-load shadow freshness metadata keys in one query.
        const metaKeys = execIds.map((eid) => `${SHADOW_SESSION_META_PREFIX}${eid}`);
        const metaPlaceholders = metaKeys.map(() => '?').join(', ');
        const metaRows = db.rawDb
          .prepare(`SELECT key, value FROM metadata WHERE key IN (${metaPlaceholders})`)
          .all(...metaKeys) as Array<{ key: string; value: string }>;
        const metaByKey = new Map<string, string>(metaRows.map((r) => [r.key, r.value] as const));

        for (let m = 0; m < misses.length; m += 1) {
          const idx = misses[m]!;
          const item = prepared[idx]!;
          const canonicalId = canonicalIds[m]!;
          const execId = execIds[m]!;
          const fallbackId = fallbackAgentIdByExecId.get(execId);
          const agent = agentsById.get(canonicalId) ?? (fallbackId ? agentsById.get(fallbackId) : undefined);
          const metaValue = metaByKey.get(`${SHADOW_SESSION_META_PREFIX}${execId}`);
          const expectedDigest = this.getOrComputeDigest(item.inputKey, item.session, item.hint);
          const checked = verifyProjectedAgentFreshness(item.session, item.hint, agent, metaValue, expectedDigest);
          this.readProjectionCache.set(item.session.id, { inputKey: item.inputKey, result: checked });
          prepared[idx] = { ...item, cached: checked };
        }
      }

      const out: ManagedSession[] = new Array(prepared.length);
      for (let i = 0; i < prepared.length; i += 1) {
        const item = prepared[i]!;
        const checked = item.cached!;
        if (checked.fromRegistry && checked.agent) {
          this.registryReadHits += 1;
          out[i] = applyProjectedAgentToSession(item.session, checked.agent, item.hint);
        } else {
          this.registryReadFallbacks += 1;
          if (checked.stale) {
            this.registryReadStaleFallbacks += 1;
          }
          out[i] = item.session;
        }
      }
      return out;
    } catch {
      this.invalidateReadCache();
      this.registryReadFallbacks += sessions.length;
      return [...sessions];
    }
  }

  /** Optional hue lookup for read-only overview surfaces when `LATTICE_NATIVE_AGENT_REGISTRY_READ` is ON. */
  resolveHue(session: ManagedSession): number | undefined {
    if (!this.registryReadEnabled) return undefined;
    const db = this.openDb();
    if (!db) {
      this.invalidateReadCache();
      return undefined;
    }
    try {
      this.syncWatermark(db);
      const hint = this.resolveHotTeamHintsMap(db)?.get(session.id);
      const inputKey = sessionProjectionInputKey(session, hint);
      const cached = this.readProjectionCache.get(session.id);
      if (cached && cached.inputKey === inputKey) {
        return cached.result.fromRegistry ? cached.result.agent?.hue : undefined;
      }
      const projected = projectManagedSessionFromRegistry(db, session, hint);
      this.readProjectionCache.set(session.id, {
        inputKey,
        result: {
          fromRegistry: projected.fromRegistry,
          stale: projected.stale,
          ...(projected.staleReason ? { staleReason: projected.staleReason } : {}),
          ...(projected.agent ? { agent: projected.agent } : {}),
        },
      });
      return projected.fromRegistry ? projected.agent?.hue : undefined;
    } catch {
      this.invalidateReadCache();
      return undefined;
    }
  }

  getReadStats(): {
    readonly registryReadEnabled: boolean;
    readonly hits: number;
    readonly fallbacks: number;
    readonly staleFallbacks: number;
  } {
    return {
      registryReadEnabled: this.registryReadEnabled,
      hits: this.registryReadHits,
      fallbacks: this.registryReadFallbacks,
      staleFallbacks: this.registryReadStaleFallbacks,
    };
  }

  /** Incrementally syncs a single mutated session into SQLite (zero `rooms.json` read, zero `compareDrift()`). */
  private syncMutatedSession(session: ManagedSession): void {
    const owner = this.getPersistence();
    if (!owner || !owner.isOpen || owner.readOnly || owner.schemaTooNew) {
      return;
    }
    if (isAgentsSqliteAuthoritativeDb(owner.db)) {
      return;
    }
    try {
      const hint = this.resolveTeamHintForMutation(owner.db, session.id);
      const result = upsertSingleShadowManagedSession(owner.db, session, {
        hint,
        now: this.now,
      });
      if (result.identityConflict) this.lastError = sanitizeError(new Error(`Conversation ${session.id}. ${result.identityConflict.detail}`));
    } catch (err) {
      this.lastError = sanitizeError(err);
    }
  }

  /** Returns the minimal decoupled hook object matching `@track1-c1`'s `ManagedDependencies.agentRegistryShadow` contract. */
  managedHook(): ManagedAgentRegistryHook {
    return {
      onSessionMutation: (event) => {
        this.driftDirty = true;
        this.invalidateReadCache();
        this.syncMutatedSession(event.session);
      },
      projectReadSession: (session) => this.projectSession(session),
      projectReadSessions: (sessions) => this.projectSessions(sessions),
    };
  }
}
