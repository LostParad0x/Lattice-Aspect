import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  ExecutionHostRecordSchema,
  ExecutionSessionSchema,
  PersistentAgentSchema,
  type ExecutionHostRecord,
  type ExecutionSessionRecord,
  type ExecutionSessionStateV2,
  type PersistentAgent,
} from '../../shared/runtime-contract-v2.js';
import type { ExecutionState, ManagedConfig, ManagedSession, ManagedState } from '../../shared/unified.js';
import {
  LATTICE_AUTHORITY_MIN_READER,
  LATTICE_STORE,
  doAgentsCutoverMarkersMatch,
  inspectAgentsAuthorityMarker,
  readAgentsCutoverTransition,
  type AgentsSqliteAuthorityMarker,
} from '../db/data-schema.js';
import { checkExportDestination, commitRollback, prepareRollback, recoverRollback, validAuthorityMarker } from '../db/agents-rollback.mjs';
import { LatticeDb } from '../db/lattice-db.js';
import { getOpenPersistenceOwner } from '../db/persistence-owner.js';
import { SHADOW_SESSION_META_PREFIX } from '../db/shadow-import.js';
import { writeFileDurable } from '../lib/durable-write.js';
import { coded } from '../lib/http.js';
import { ORCH_SCHEMA, emptyOrchestration, type OrchestrationState } from '../orchestration/store.js';
import {
  allCandidateAgentIdsForSession,
  canonicalManagedAgentId,
  type LegacyAgentIdCandidate,
} from './agent-id.js';
import {
  SESSION_IDENTITY_SNAPSHOT_KEY_PREFIX,
  type FrozenAgentIdentitySnapshot,
  type PreparedSessionIsolation,
} from './context-isolation.js';
import type { CustodyReleaseConfirmation } from './registry.js';

export const AGENTS_EXPORT_FORMAT = 'lattice-agents-export' as const;
export const AGENTS_EXPORT_VERSION = 2 as const;
/** Build capability for release.mjs. No store format or reader floor change. */
export const PRESERVES_MANAGED_MEMBERSHIP = true;
export const WITHDRAWN_SESSION_META_PREFIX = 'withdrawn_session:' as const;

export interface WithdrawnSessionTombstone {
  readonly legacySessionId: string;
  readonly executionSessionId: string;
  readonly agentId: string;
  readonly withdrawnAt: string;
}

export interface WithdrawnSessionIndex {
  readonly legacySessionIds: ReadonlySet<string>;
  readonly executionSessionIds: ReadonlySet<string>;
  readonly canonicalAgentIds: ReadonlySet<string>;
  readonly tombstonesByLegacyId: ReadonlyMap<string, WithdrawnSessionTombstone>;
}

const SESSION_ISOLATION_KEY_PREFIX = 'session_isolation:';
const CUSTODY_RELEASE_KEY_PREFIX = 'custody_release:';
const META_AGENTS_SQLITE_AUTHORITATIVE = 'agents_sqlite_authoritative';
const META_AGENTS_SQLITE_AUTHORITY_JSON = 'agents_sqlite:authority';
const META_AGENTS_STORE_INIT = 'agents_store:initialized';
const META_AGENTS_ORCH_STATE_JSON = 'agents_store:orchestration_state';

export interface ExportedCustodyRelease extends CustodyReleaseConfirmation {
  readonly previousCustodyState?: string;
  readonly releasedAt?: string;
}

export interface ExportedExecutionSession extends ExecutionSessionRecord {
  readonly identitySnapshot?: FrozenAgentIdentitySnapshot;
  readonly isolation?: PreparedSessionIsolation;
  readonly custodyRelease?: ExportedCustodyRelease;
  readonly shadowMeta?: Record<string, unknown>;
}

export interface ExportedAgentAlias {
  readonly id: string;
  readonly agentId: string;
  readonly handle: string;
  readonly legacySessionIds: readonly string[];
  readonly candidateIds: readonly LegacyAgentIdCandidate[];
}

export interface ExportedMetadataEntry {
  readonly id: string;
  readonly key: string;
  readonly value: string;
}

export interface ExportedLegacyCursorRecord {
  readonly id: string;
  readonly sourceSessionId: string;
  readonly providerLabel: 'Cursor (removed)';
  readonly title?: string;
  readonly cwd?: string;
  readonly payload: unknown;
  readonly quarantinedAt: string;
}

export interface AgentsJsonExportDocument {
  readonly format: typeof AGENTS_EXPORT_FORMAT;
  readonly version: 1 | typeof AGENTS_EXPORT_VERSION;
  readonly exportedAt: string;
  readonly schemaVersion: number;
  readonly counts: {
    readonly agents: number;
    readonly sessions: number;
    readonly hosts: number;
    readonly aliases: number;
    readonly metadata: number;
    readonly legacyCursorRecords: number;
  };
  readonly hosts: readonly ExecutionHostRecord[];
  readonly agents: readonly PersistentAgent[];
  readonly sessions: readonly ExportedExecutionSession[];
  readonly aliases: readonly ExportedAgentAlias[];
  readonly metadata: readonly ExportedMetadataEntry[];
  readonly legacyCursorRecords: readonly ExportedLegacyCursorRecord[];
}

/**
 * Actual legacy `orchestration/state.json` (`ORCH_SCHEMA = 7`) document readable directly by
 * older Lattice Aspect builds, carrying the lossless `latticeAgentsExport` block for full
 * SQLite round-trip verification (agents, sessions, hosts, aliases, metadata, and quarantined Cursor records).
 */
export interface LegacyStateExportDocument extends OrchestrationState {
  readonly latticeAgentsExport: AgentsJsonExportDocument;
}

export interface ExportSqliteAgentsOptions {
  /** Required even for an explicitly named live output file. */
  readonly liveRollback?: boolean;
  readonly onRollbackBoundary?: (phase: string) => void;
  readonly db?: LatticeDb;
  readonly outputPath?: string;
  /** Optional path to an existing legacy `state.json` whose non-agent fields (dispatches, roles, actions, etc.) should be preserved. */
  readonly existingStatePath?: string;
  readonly now?: () => Date;
  /**
   * Explicit opt-in ONLY for synthetic registry-only fixtures outside production authority.
   * Production live rollbacks require valid `metadata['agents_store:orchestration_state']`.
   */
  readonly allowRegistryOnlyConversion?: boolean;
  /** Optional test fault-injection hook invoked after replacing the target file and before post-write verification. */
  readonly onAfterTargetWrite?: (outputPath: string) => void;
  /** Optional test fault-injection hook invoked immediately before restoring the pre-export backup on verification failure. */
  readonly onBeforeRestoreBackup?: (outputPath: string, backupPath?: string) => void;
}

export interface ExportSqliteAgentsResult {
  readonly exportedAt: string;
  readonly outputPath: string;
  readonly sha256: string;
  readonly backupPath?: string;
  readonly backupSha256?: string;
  readonly legacySessionsCount: number;
  readonly agentsCount: number;
  readonly sessionsCount: number;
  readonly hostsCount: number;
  readonly aliasesCount: number;
  readonly metadataCount: number;
  readonly legacyCursorRecordsCount: number;
  readonly verifiedOnDisk: true;
  readonly liveRollback?: boolean;
  readonly authorityCleared?: boolean;
  readonly legacyState: LegacyStateExportDocument;
  readonly document: AgentsJsonExportDocument;
}

export interface ImportAgentsExportResult {
  readonly importedHosts: number;
  readonly importedAgents: number;
  readonly importedSessions: number;
  readonly importedAliases: number;
  readonly importedMetadata: number;
  readonly importedLegacyCursorRecords: number;
}

export interface AgentsExportVerificationResult {
  readonly lossless: boolean;
  readonly legacySchemaValid: boolean;
  readonly differences: readonly string[];
  readonly counts: AgentsJsonExportDocument['counts'];
}

interface HostRow {
  id: string;
  name: string;
  transport: string;
  endpoint: string;
  status: string;
  capabilities_json: string;
  last_seen_at: string | null;
  created_at: string;
  updated_at: string;
}

interface AgentRow {
  id: string;
  handle: string;
  display_name: string;
  hue: number;
  persona: string;
  role_defaults_json: string;
  trust_tier: string;
  preferred_provider: string;
  preferred_account_id: string | null;
  preferred_host_id: string | null;
  status: string;
  config_version: number;
  created_at: string;
  updated_at: string;
  archived_at: string | null;
  tombstoned_at: string | null;
}

interface SessionRow {
  id: string;
  agent_id: string;
  project_id: string | null;
  host_id: string;
  worktree_id: string | null;
  cwd: string;
  provider: string;
  provider_session_id: string | null;
  mode: string;
  access: string;
  fencing_epoch: number;
  custody_state: string;
  state: string;
  budget_cap_usd: number | null;
  agent_config_version: number;
  conversation_id: string | null;
  thread_id: string | null;
  context_scope_hash: string;
  created_at: string;
  updated_at: string;
  ended_at: string | null;
}

interface CursorRow {
  id: string;
  source_session_id: string;
  provider_label: string;
  title: string | null;
  cwd: string | null;
  payload_json: string;
  quarantined_at: string;
}

function sha256Buffer(bytes: Buffer | string): string {
  return createHash('sha256').update(bytes).digest('hex');
}

function canonicalJson(value: unknown): string {
  if (value === null || typeof value !== 'object') {
    return JSON.stringify(value);
  }
  if (Array.isArray(value)) {
    return `[${value.map((v) => (v === undefined ? 'null' : canonicalJson(v))).join(',')}]`;
  }
  const obj = value as Record<string, unknown>;
  const keys = Object.keys(obj)
    .filter((k) => obj[k] !== undefined)
    .sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalJson(obj[k])}`).join(',')}}`;
}

function parseJsonSafe<T>(raw: string | undefined): T | undefined {
  if (typeof raw !== 'string') return undefined;
  try {
    return JSON.parse(raw) as T;
  } catch {
    return undefined;
  }
}

function formatBackupStamp(date: Date): string {
  return date.toISOString().replace(/[:.]/g, '-');
}

function mapV2StateToLegacyExecution(state: ExecutionSessionStateV2): ExecutionState {
  switch (state) {
    case 'starting': return 'starting';
    case 'running': return 'running';
    case 'awaiting_input': return 'awaiting-input';
    case 'awaiting_approval': return 'awaiting-approval';
    case 'stopping': return 'interrupt-requested';
    case 'stopped': return 'finished';
    case 'failed': return 'failed';
    case 'idle':
    default:
      return 'idle';
  }
}

function mapV2StateToConnection(state: ExecutionSessionStateV2): ManagedSession['connection'] {
  if (state === 'starting') return 'connecting';
  if (state === 'running' || state === 'awaiting_input' || state === 'awaiting_approval' || state === 'stopping') {
    return 'connected';
  }
  if (state === 'failed') return 'failed';
  return 'disconnected';
}

function readAllMetadata(rawDb: DatabaseSync): ExportedMetadataEntry[] {
  const rows = rawDb
    .prepare('SELECT key, value FROM metadata ORDER BY key ASC')
    .all() as Array<{ key: string; value: string }>;
  return rows.map((row) => ({
    id: row.key,
    key: row.key,
    value: row.value,
  }));
}

function readMetaMapByPrefix(entries: readonly ExportedMetadataEntry[], prefix: string): Map<string, string> {
  const out = new Map<string, string>();
  for (const entry of entries) {
    if (entry.key.startsWith(prefix)) {
      out.set(entry.key.slice(prefix.length), entry.value);
    }
  }
  return out;
}

function buildAgentAliases(
  agents: readonly PersistentAgent[],
  sessions: readonly ExportedExecutionSession[],
): ExportedAgentAlias[] {
  const sessionsByAgent = new Map<string, ExportedExecutionSession[]>();
  for (const s of sessions) {
    const list = sessionsByAgent.get(s.agentId) ?? [];
    list.push(s);
    sessionsByAgent.set(s.agentId, list);
  }

  const aliases: ExportedAgentAlias[] = [];
  for (const agent of agents) {
    const agentSessions = sessionsByAgent.get(agent.id) ?? [];
    const legacySessionIdSet = new Set<string>();
    const candidateMap = new Map<string, LegacyAgentIdCandidate>();

    for (const s of agentSessions) {
      const meta = s.shadowMeta;
      const legacySessionId = typeof meta?.legacySessionId === 'string' && meta.legacySessionId.trim()
        ? meta.legacySessionId.trim()
        : undefined;
      const teamId = typeof meta?.teamId === 'string' && meta.teamId.trim() ? meta.teamId.trim() : undefined;
      const participantId = typeof meta?.participantId === 'string' && meta.participantId.trim()
        ? meta.participantId.trim()
        : undefined;
      if (legacySessionId) {
        legacySessionIdSet.add(legacySessionId);
        for (const cand of allCandidateAgentIdsForSession(legacySessionId, { teamId, participantId })) {
          if (!candidateMap.has(cand.id)) {
            candidateMap.set(cand.id, cand);
          }
        }
      }
      for (const cand of allCandidateAgentIdsForSession(s.id, { teamId, participantId })) {
        if (!candidateMap.has(cand.id)) {
          candidateMap.set(cand.id, cand);
        }
      }
    }

    aliases.push({
      id: agent.id,
      agentId: agent.id,
      handle: agent.handle,
      legacySessionIds: [...legacySessionIdSet].sort((a, b) => a.localeCompare(b)),
      candidateIds: [...candidateMap.values()].sort((a, b) => a.id.localeCompare(b.id)),
    });
  }

  return aliases.sort((a, b) => a.agentId.localeCompare(b.agentId));
}

function buildLegacyManagedConfig(agent: PersistentAgent, existing?: ManagedConfig): ManagedConfig {
  const rd = agent.roleDefaults;
  const next: ManagedConfig = {
    ...(existing ?? {}),
    model: rd.model ?? existing?.model ?? '',
    policy: rd.policy,
    role: rd.role,
    network: rd.network,
    trustRuntime: existing?.trustRuntime ?? true,
  };
  if (rd.effort !== undefined) next.effort = rd.effort;
  else delete next.effort;
  if (rd.access !== undefined) next.access = rd.access;
  else delete next.access;
  if (rd.approvals !== undefined) next.approvals = rd.approvals;
  else delete next.approvals;
  if (rd.domains?.length) next.domains = [...rd.domains];
  else delete next.domains;
  if (rd.tools?.length) next.tools = [...rd.tools];
  else delete next.tools;
  if (rd.grants?.length) next.grants = [...rd.grants] as ManagedConfig['grants'];
  else delete next.grants;
  if (rd.mcp?.length) next.mcp = [...rd.mcp];
  else delete next.mcp;
  if (rd.mcpRead?.length) next.mcpRead = [...rd.mcpRead];
  else delete next.mcpRead;
  return next;
}

export function readWithdrawnSessionIndex(
  metadata: readonly ExportedMetadataEntry[],
): WithdrawnSessionIndex {
  const legacySessionIds = new Set<string>();
  const executionSessionIds = new Set<string>();
  const canonicalAgentIds = new Set<string>();
  const tombstonesByLegacyId = new Map<string, WithdrawnSessionTombstone>();
  for (const entry of metadata) {
    if (!entry || typeof entry.key !== 'string' || !entry.key.startsWith(WITHDRAWN_SESSION_META_PREFIX)) continue;
    const keyLegacyId = entry.key.slice(WITHDRAWN_SESSION_META_PREFIX.length).trim();
    const parsed = parseJsonSafe<Partial<WithdrawnSessionTombstone>>(entry.value);
    const legacyId = typeof parsed?.legacySessionId === 'string' && parsed.legacySessionId.trim()
      ? parsed.legacySessionId.trim()
      : keyLegacyId;
    const execId = typeof parsed?.executionSessionId === 'string' && parsed.executionSessionId.trim()
      ? parsed.executionSessionId.trim()
      : '';
    const agentId = typeof parsed?.agentId === 'string' && parsed.agentId.trim()
      ? parsed.agentId.trim()
      : (legacyId ? canonicalManagedAgentId(legacyId) : '');
    const withdrawnAt = typeof parsed?.withdrawnAt === 'string' ? parsed.withdrawnAt : '';
    if (legacyId) {
      legacySessionIds.add(legacyId);
      if (agentId && agentId === canonicalManagedAgentId(legacyId)) {
        canonicalAgentIds.add(agentId);
      }
      tombstonesByLegacyId.set(legacyId, {
        legacySessionId: legacyId,
        executionSessionId: execId,
        agentId,
        withdrawnAt,
      });
    }
    if (execId) {
      executionSessionIds.add(execId);
    }
  }
  return { legacySessionIds, executionSessionIds, canonicalAgentIds, tombstonesByLegacyId };
}

function isExecutionSessionWithdrawn(
  session: ExportedExecutionSession,
  withdrawn: WithdrawnSessionIndex,
): boolean {
  if (withdrawn.executionSessionIds.has(session.id)) return true;
  if (withdrawn.legacySessionIds.has(session.id)) return true;
  const rawLegacyId = typeof session.shadowMeta?.legacySessionId === 'string' && session.shadowMeta.legacySessionId.trim()
    ? session.shadowMeta.legacySessionId.trim()
    : undefined;
  if (rawLegacyId && withdrawn.legacySessionIds.has(rawLegacyId)) return true;
  return false;
}

function readExistingLegacyStateBase(statePath: string): Partial<OrchestrationState> | undefined {
  if (!fs.existsSync(statePath)) return undefined;
  try {
    const parsed = JSON.parse(fs.readFileSync(statePath, 'utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return undefined;
    return parsed as Partial<OrchestrationState>;
  } catch {
    return undefined;
  }
}

function normalizeBaseManagedState(existing: Partial<OrchestrationState> | undefined): ManagedState {
  const raw = existing?.managed;
  if (!raw || typeof raw !== 'object') {
    return { version: 1, sessions: [], actions: [], requests: [], events: [], nextSeq: 1 };
  }
  const nextSeq = typeof raw.nextSeq === 'number' && Number.isSafeInteger(raw.nextSeq) && raw.nextSeq >= 1
    ? raw.nextSeq
    : 1;
  return {
    version: 1,
    sessions: Array.isArray(raw.sessions) ? raw.sessions : [],
    actions: Array.isArray(raw.actions) ? raw.actions : [],
    requests: Array.isArray(raw.requests) ? raw.requests : [],
    events: Array.isArray(raw.events) ? raw.events : [],
    nextSeq,
    ...(raw.cursors && typeof raw.cursors === 'object' ? { cursors: raw.cursors } : {}),
  };
}

/**
 * Projects SQLite persistent agents and execution sessions onto the actual legacy
 * `orchestration/state.json` (`ORCH_SCHEMA = 7`) schema readable directly by older Lattice Aspect builds,
 * preserving existing non-agent operational records (`dispatches`, `roles`, `actions`, `events`, etc.).
 * When `options.authoritativeOrchState` is true (sourced from SQLite `metadata['agents_store:orchestration_state']`),
 * every authoritative `managed.sessions` record and operational collection is preserved verbatim without loss.
 */
export function buildLegacyStateFromExportDocument(
  exportDoc: AgentsJsonExportDocument,
  existingBase?: Partial<OrchestrationState>,
  options: { readonly authoritativeOrchState?: boolean } = {},
): LegacyStateExportDocument {
  const base = emptyOrchestration();
  const baseManaged = normalizeBaseManagedState(existingBase);
  const existingById = new Map<string, ManagedSession>();
  for (const s of baseManaged.sessions) {
    if (s && typeof s.id === 'string' && s.id) {
      existingById.set(s.id, s);
    }
  }

  const agentsById = new Map<string, PersistentAgent>(exportDoc.agents.map((a) => [a.id, a] as const));
  const withdrawn = readWithdrawnSessionIndex(exportDoc.metadata);
  const authoritativeSessionIds = new Set<string>();
  const activeSessionsByAgentId = new Map<string, ExportedExecutionSession[]>();
  const excludedOrphanAgentIds = new Set<string>();

  const projectedSessions: ManagedSession[] = [];
  const usedSessionIds = new Set<string>();
  const representedAgentIds = new Set<string>();

  const allocateSessionId = (preferred: string, fallback: string): string => {
    if (preferred && !usedSessionIds.has(preferred)) {
      usedSessionIds.add(preferred);
      return preferred;
    }
    if (fallback && !usedSessionIds.has(fallback)) {
      usedSessionIds.add(fallback);
      return fallback;
    }
    let idx = 2;
    while (usedSessionIds.has(`${fallback}-${idx}`)) idx += 1;
    const unique = `${fallback}-${idx}`;
    usedSessionIds.add(unique);
    return unique;
  };

  // BA-R2-2 + O-3: When SQLite carries authoritative `agents_store:orchestration_state`, preserve every
  // non-cursor managed session verbatim (independent `archivedAt`, exact `execution` including
  // 'unknown' and 'interrupted', `config`, `configVersion`, `binding`, `connection`, `activeAction`, `context`,
  // `recovery`, `outcome`, `compactedAt`, `error`, `agentId`, `parentSessionId`, etc.).
  if (options.authoritativeOrchState && existingBase) {
    for (const rawSess of baseManaged.sessions) {
      if (!rawSess || typeof rawSess.id !== 'string' || !rawSess.id || rawSess.provider === 'cursor') continue;
      // A supported older writer may recreate the same ID without clearing r1's withdrawal marker.
      // The authoritative managed row wins. Tombstones still exclude synthetic and historical rows.
      if (usedSessionIds.has(rawSess.id)) continue;
      const cloned = structuredClone(rawSess);
      projectedSessions.push(cloned);
      usedSessionIds.add(cloned.id);
      authoritativeSessionIds.add(cloned.id);
      representedAgentIds.add(canonicalManagedAgentId(cloned.id));
      if (typeof cloned.agentId === 'string' && cloned.agentId.trim()) {
        representedAgentIds.add(cloned.agentId.trim());
      }
    }
  }

  for (const session of exportDoc.sessions) {
    if (isExecutionSessionWithdrawn(session, withdrawn)) continue;
    const rawLegacyId = typeof session.shadowMeta?.legacySessionId === 'string' && session.shadowMeta.legacySessionId.trim()
      ? session.shadowMeta.legacySessionId.trim()
      : undefined;
    // SQLite's authoritative managed membership is the sole source of legacy sessions.
    // A backing execution row is never permission to synthesize membership: rows without
    // a legacy ID are run-scoped/native implementation rows, while rows with an absent
    // legacy ID are stale history. Both must remain out of rollback output and must not
    // turn their backing agent into a faux registry-only identity.
    if (options.authoritativeOrchState && (!rawLegacyId || !authoritativeSessionIds.has(rawLegacyId))) {
      excludedOrphanAgentIds.add(session.agentId);
      continue;
    }
    const list = activeSessionsByAgentId.get(session.agentId) ?? [];
    list.push(session);
    activeSessionsByAgentId.set(session.agentId, list);
    representedAgentIds.add(session.agentId);
    const agent = agentsById.get(session.agentId);
    if (!agent) continue;
    // Skip sessions already emitted verbatim from authoritative `agents_store:orchestration_state`.
    if (options.authoritativeOrchState && (usedSessionIds.has(rawLegacyId ?? '') || usedSessionIds.has(session.id))) {
      continue;
    }
    const sessionId = allocateSessionId(rawLegacyId ?? session.id, session.id);
    const existing = existingById.get(sessionId);
    // Derive per-session archive state strictly from this session's own lifecycle (`existing?.archivedAt` or
    // `session.endedAt`), NEVER inheriting a primary agent's `archivedAt` onto an active sibling session.
    const archivedAt = existing?.archivedAt ?? session.endedAt;
    const binding: ManagedSession['binding'] = {
      ...(existing?.binding ?? {}),
      ...(session.providerSessionId ? { nativeId: session.providerSessionId } : {}),
      executor: 'owned-process',
      writer: 'os',
    };

    const isSecondarySession = session.agentId !== canonicalManagedAgentId(sessionId)
      || Boolean(existing?.agentId || typeof session.shadowMeta?.agentId === 'string');
    const resolvedAgentId = existing?.agentId
      ?? (typeof session.shadowMeta?.agentId === 'string' && session.shadowMeta.agentId.trim()
        ? session.shadowMeta.agentId.trim()
        : (isSecondarySession ? session.agentId : undefined));
    const resolvedParentSessionId = existing?.parentSessionId
      ?? (typeof session.shadowMeta?.parentSessionId === 'string' && session.shadowMeta.parentSessionId.trim()
        ? session.shadowMeta.parentSessionId.trim()
        : undefined);
    const resolvedTitle = isSecondarySession && existing?.title
      ? existing.title
      : (existing?.title && existing.title.trim().slice(0, 80) === agent.displayName
        ? existing.title
        : agent.displayName);
    const resolvedExecution: ExecutionState = existing?.execution === 'unknown' || existing?.execution === 'interrupted'
      ? existing.execution
      : mapV2StateToLegacyExecution(session.state);

    const projected: ManagedSession = {
      ...(existing ?? {}),
      id: sessionId,
      key: existing?.key ?? `managed:${session.provider}:${sessionId}`,
      version: 1,
      provider: session.provider,
      title: resolvedTitle,
      ...(session.projectId ? { projectId: session.projectId } : (existing?.projectId ? { projectId: existing.projectId } : {})),
      cwd: session.cwd,
      ...(resolvedAgentId ? { agentId: resolvedAgentId } : {}),
      ...(resolvedParentSessionId ? { parentSessionId: resolvedParentSessionId } : {}),
      createdBy: 'user',
      kind: 'managed',
      binding,
      config: isSecondarySession && existing?.config ? existing.config : buildLegacyManagedConfig(agent, existing?.config),
      configVersion: isSecondarySession && typeof existing?.configVersion === 'number' ? existing.configVersion : agent.configVersion,
      connection: existing?.connection ?? mapV2StateToConnection(session.state),
      execution: resolvedExecution,
      outcome: existing?.outcome ?? 'unreviewed',
      createdAt: session.createdAt,
      updatedAt: session.updatedAt,
      ...(archivedAt ? { archivedAt } : {}),
    };
    if (!archivedAt) {
      delete projected.archivedAt;
    }
    projectedSessions.push(projected);
  }

  // Ensure every non-tombstoned, non-withdrawn SQLite agent with zero active execution_sessions (and not already
  // represented by authoritative managed sessions) is still visible to an older build.
  const defaultCwd = exportDoc.hosts[0]?.capabilities?.allowedRoots?.[0] ?? '';
  for (const agent of exportDoc.agents) {
    // With an authoritative roster, registry-only identities belong solely
    // in the lossless registry document, never in executable conversations.
    if (options.authoritativeOrchState || agent.id === 'agent_owner') continue;
    if (agent.status === 'tombstoned') continue;
    if ((activeSessionsByAgentId.get(agent.id)?.length ?? 0) > 0) continue;
    if (representedAgentIds.has(agent.id)) continue;
    if (withdrawn.canonicalAgentIds.has(agent.id) || excludedOrphanAgentIds.has(agent.id)) continue;
    const sessionId = allocateSessionId(agent.id, agent.id);
    const existing = existingById.get(sessionId);
    const archivedAt = agent.archivedAt ?? existing?.archivedAt;
    const projected: ManagedSession = {
      ...(existing ?? {}),
      id: sessionId,
      key: existing?.key ?? `managed:${agent.preferredProvider}:${sessionId}`,
      version: 1,
      provider: agent.preferredProvider,
      title: agent.displayName,
      ...(existing?.projectId ? { projectId: existing.projectId } : {}),
      cwd: existing?.cwd ?? defaultCwd,
      createdBy: 'user',
      kind: 'managed',
      binding: {
        ...(existing?.binding ?? {}),
        executor: 'owned-process',
        writer: 'os',
      },
      config: buildLegacyManagedConfig(agent, existing?.config),
      configVersion: agent.configVersion,
      connection: 'disconnected',
      execution: 'idle',
      outcome: existing?.outcome ?? 'unreviewed',
      createdAt: agent.createdAt,
      updatedAt: agent.updatedAt,
      ...(archivedAt ? { archivedAt } : {}),
    };
    if (!archivedAt) {
      delete projected.archivedAt;
    }
    projectedSessions.push(projected);
  }

  return {
    schemaVersion: ORCH_SCHEMA,
    bootCount: typeof existingBase?.bootCount === 'number' && Number.isFinite(existingBase.bootCount)
      ? existingBase.bootCount
      : base.bootCount,
    managed: {
      version: 1,
      sessions: projectedSessions,
      actions: structuredClone(baseManaged.actions),
      requests: structuredClone(baseManaged.requests),
      events: structuredClone(baseManaged.events),
      nextSeq: baseManaged.nextSeq,
      ...(baseManaged.cursors ? { cursors: structuredClone(baseManaged.cursors) } : {}),
    },
    dispatches: Array.isArray(existingBase?.dispatches) ? structuredClone(existingBase.dispatches) : base.dispatches,
    roles: Array.isArray(existingBase?.roles) ? structuredClone(existingBase.roles) : base.roles,
    attentionMarks: existingBase?.attentionMarks && typeof existingBase.attentionMarks === 'object'
      ? structuredClone(existingBase.attentionMarks)
      : base.attentionMarks,
    usage: existingBase?.usage && typeof existingBase.usage === 'object' ? structuredClone(existingBase.usage) : base.usage,
    associations: Array.isArray(existingBase?.associations) ? structuredClone(existingBase.associations) : base.associations,
    links: Array.isArray(existingBase?.links) ? structuredClone(existingBase.links) : base.links,
    relationsRev: typeof existingBase?.relationsRev === 'number' && Number.isFinite(existingBase.relationsRev)
      ? existingBase.relationsRev
      : base.relationsRev,
    updatedAt: exportDoc.exportedAt,
    latticeAgentsExport: exportDoc,
  };
}

/**
 * Reads every persistent agent, execution session (with frozen snapshots, isolation envelopes,
 * custody release confirmations, and shadow metadata), execution host, alias map, metadata entry,
 * and quarantined Cursor record from `LatticeDb` into a canonical JSON document without mutating SQLite.
 */
export function readAgentsExportDocumentFromDb(
  db: LatticeDb,
  options: { readonly now?: () => Date } = {},
): AgentsJsonExportDocument {
  const raw = db.rawDb;
  const exportedAt = (options.now ?? (() => new Date()))().toISOString();

  const hostRows = raw
    .prepare('SELECT * FROM execution_hosts ORDER BY created_at ASC, id ASC')
    .all() as unknown as HostRow[];
  const hosts: ExecutionHostRecord[] = hostRows.map((row) =>
    ExecutionHostRecordSchema.parse({
      id: row.id,
      name: row.name,
      transport: row.transport,
      endpoint: row.endpoint,
      status: row.status,
      capabilities: JSON.parse(row.capabilities_json),
      ...(row.last_seen_at ? { lastSeenAt: row.last_seen_at } : {}),
      createdAt: row.created_at,
      updatedAt: row.updated_at,
    }),
  );

  const agentRows = raw
    .prepare('SELECT * FROM agents ORDER BY created_at ASC, id ASC')
    .all() as unknown as AgentRow[];
  const agents: PersistentAgent[] = agentRows.map((row) =>
    PersistentAgentSchema.parse({
      id: row.id,
      handle: row.handle,
      displayName: row.display_name,
      hue: row.hue,
      persona: row.persona,
      roleDefaults: JSON.parse(row.role_defaults_json),
      trustTier: row.trust_tier,
      preferredProvider: row.preferred_provider,
      ...(row.preferred_account_id ? { preferredAccountId: row.preferred_account_id } : {}),
      ...(row.preferred_host_id ? { preferredHostId: row.preferred_host_id } : {}),
      status: row.status,
      configVersion: row.config_version,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.archived_at ? { archivedAt: row.archived_at } : {}),
      ...(row.tombstoned_at ? { tombstonedAt: row.tombstoned_at } : {}),
    }),
  );

  const metadata = readAllMetadata(raw);
  const snapshotsBySessionId = readMetaMapByPrefix(metadata, SESSION_IDENTITY_SNAPSHOT_KEY_PREFIX);
  const isolationsBySessionId = readMetaMapByPrefix(metadata, SESSION_ISOLATION_KEY_PREFIX);
  const releasesBySessionId = readMetaMapByPrefix(metadata, CUSTODY_RELEASE_KEY_PREFIX);
  const shadowMetaBySessionId = readMetaMapByPrefix(metadata, SHADOW_SESSION_META_PREFIX);

  const sessionRows = raw
    .prepare('SELECT * FROM execution_sessions ORDER BY created_at ASC, id ASC')
    .all() as unknown as SessionRow[];
  const sessions: ExportedExecutionSession[] = sessionRows.map((row) => {
    const base = ExecutionSessionSchema.parse({
      id: row.id,
      agentId: row.agent_id,
      ...(row.project_id ? { projectId: row.project_id } : {}),
      hostId: row.host_id,
      ...(row.worktree_id ? { worktreeId: row.worktree_id } : {}),
      cwd: row.cwd,
      provider: row.provider,
      ...(row.provider_session_id ? { providerSessionId: row.provider_session_id } : {}),
      mode: row.mode,
      access: row.access,
      fencingEpoch: row.fencing_epoch,
      custodyState: row.custody_state,
      state: row.state,
      ...(row.budget_cap_usd !== null ? { budgetCapUsd: row.budget_cap_usd } : {}),
      agentConfigVersion: row.agent_config_version,
      ...(row.conversation_id ? { conversationId: row.conversation_id } : {}),
      ...(row.thread_id ? { threadId: row.thread_id } : {}),
      contextScopeHash: row.context_scope_hash,
      createdAt: row.created_at,
      updatedAt: row.updated_at,
      ...(row.ended_at ? { endedAt: row.ended_at } : {}),
    });
    const identitySnapshot = parseJsonSafe<FrozenAgentIdentitySnapshot>(snapshotsBySessionId.get(row.id));
    const isolation = parseJsonSafe<PreparedSessionIsolation>(isolationsBySessionId.get(row.id));
    const custodyRelease = parseJsonSafe<ExportedCustodyRelease>(releasesBySessionId.get(row.id));
    const shadowMeta = parseJsonSafe<Record<string, unknown>>(shadowMetaBySessionId.get(row.id));
    return {
      ...base,
      ...(identitySnapshot ? { identitySnapshot } : {}),
      ...(isolation ? { isolation } : {}),
      ...(custodyRelease ? { custodyRelease } : {}),
      ...(shadowMeta ? { shadowMeta } : {}),
    };
  });

  const aliases = buildAgentAliases(agents, sessions);

  const cursorRows = raw
    .prepare('SELECT * FROM legacy_cursor_records ORDER BY quarantined_at ASC, id ASC')
    .all() as unknown as CursorRow[];
  const legacyCursorRecords: ExportedLegacyCursorRecord[] = cursorRows.map((row) => ({
    id: row.id,
    sourceSessionId: row.source_session_id,
    providerLabel: 'Cursor (removed)',
    ...(row.title !== null ? { title: row.title } : {}),
    ...(row.cwd !== null ? { cwd: row.cwd } : {}),
    payload: parseJsonSafe<unknown>(row.payload_json) ?? row.payload_json,
    quarantinedAt: row.quarantined_at,
  }));

  const userVersionRow = raw.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
  const schemaVersion = Math.max(db.schemaVersion, Number(userVersionRow?.user_version ?? 0));

  return {
    format: AGENTS_EXPORT_FORMAT,
    version: AGENTS_EXPORT_VERSION,
    exportedAt,
    schemaVersion,
    counts: {
      agents: agents.length,
      sessions: sessions.length,
      hosts: hosts.length,
      aliases: aliases.length,
      metadata: metadata.length,
      legacyCursorRecords: legacyCursorRecords.length,
    },
    hosts,
    agents,
    sessions,
    aliases,
    metadata,
    legacyCursorRecords,
  };
}

const MAX_PRE_EXPORT_BACKUPS = 3;

function prunePreExportBackups(targetPath: string, keepPath: string, maxFiles = MAX_PRE_EXPORT_BACKUPS): void {
  const dir = path.dirname(targetPath);
  const prefix = `${path.basename(targetPath)}.pre-export-`;
  try {
    const matching = fs.readdirSync(dir)
      .filter((name) => name.startsWith(prefix) && name.endsWith('.bak'))
      .map((name) => {
        const full = path.join(dir, name);
        let mtimeMs = 0;
        try { mtimeMs = fs.statSync(full).mtimeMs; } catch { /* ignore */ }
        return { full, name, mtimeMs };
      })
      .sort((a, b) => (a.full === keepPath ? -1 : b.full === keepPath ? 1 : (b.mtimeMs - a.mtimeMs) || b.name.localeCompare(a.name)));
    for (const stale of matching.slice(Math.max(1, maxFiles))) {
      try { fs.rmSync(stale.full, { force: true }); } catch { /* ignore */ }
    }
  } catch {
    // Best-effort retention pruning.
  }
}

function writeVerifiedPreOverwriteBackup(
  targetPath: string,
  nowDate: Date,
): { readonly backupPath: string; readonly backupSha256: string } | undefined {
  if (!fs.existsSync(targetPath)) return undefined;
  const priorBytes = fs.readFileSync(targetPath);
  const expectedSha256 = sha256Buffer(priorBytes);
  const stamp = formatBackupStamp(nowDate);
  let backupPath = `${targetPath}.pre-export-${stamp}.bak`;
  if (fs.existsSync(backupPath)) {
    backupPath = `${targetPath}.pre-export-${stamp}-${randomBytes(3).toString('hex')}.bak`;
  }
  writeFileDurable(backupPath, priorBytes);
  const verifiedSha256 = sha256Buffer(fs.readFileSync(backupPath));
  if (verifiedSha256 !== expectedSha256) {
    throw new Error(`Pre-overwrite backup failed SHA-256 verification: ${backupPath}`);
  }
  prunePreExportBackups(targetPath, backupPath);
  return { backupPath, backupSha256: verifiedSha256 };
}

function normalizeFsPath(p: string): string {
  const abs = path.resolve(p);
  let resolved = abs;
  try {
    resolved = fs.realpathSync.native(abs);
  } catch {
    try {
      const parent = fs.realpathSync.native(path.dirname(abs));
      resolved = path.join(parent, path.basename(abs));
    } catch {
      resolved = abs;
    }
  }
  const clean = resolved.replace(/^\\\\\?\\/, '');
  return process.platform === 'win32' ? clean.toLowerCase() : clean;
}

function isLiveStateJsonTarget(dataDir: string, outputPath: string): boolean {
  const liveStatePath = path.join(dataDir, 'orchestration', 'state.json');
  return normalizeFsPath(outputPath) === normalizeFsPath(liveStatePath);
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * Strictly validates the authoritative `metadata['agents_store:orchestration_state']` JSON payload
 * (Aura Section 42 HOLD). Throws `CORRUPT_AUTHORITATIVE_STATE` on missing, unparseable, or
 * structurally malformed state — NEVER silently normalizing broken fields into empty collections
 * or falling back to lossy `agents`/`execution_sessions` projections.
 */
export function parseAuthoritativeOrchestrationStateStrict(
  rawJson: string | undefined | null,
  context = 'authoritative SQLite agent store',
): OrchestrationState {
  const fail = (detail: string) =>
    coded(
      `Corrupt or missing authoritative SQLite orchestration state (${context}): ${detail}. Refusing to fall back to lossy normalized projections; restore a verified pre-cutover snapshot or inspect the database via read-only diagnostic export (node scripts/export-agents-json.mjs --data-dir <dataDir> --out <file>).`,
      'CORRUPT_AUTHORITATIVE_STATE',
    );
  if (typeof rawJson !== 'string' || !rawJson.trim()) {
    throw fail('metadata["agents_store:orchestration_state"] is missing or empty');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch (err) {
    throw fail(`invalid JSON (${err instanceof Error ? err.message : String(err)})`);
  }
  if (!isPlainObject(parsed)) {
    throw fail('root payload must be a JSON object');
  }
  const managed = parsed.managed;
  if (!isPlainObject(managed)) {
    throw fail('managed must be an object');
  }
  if (managed.version !== 1) {
    throw fail(`managed.version must be 1 (got ${String(managed.version)})`);
  }
  for (const key of ['sessions', 'actions', 'events', 'requests'] as const) {
    if (!Array.isArray(managed[key])) {
      throw fail(`managed.${key} must be an array`);
    }
  }
  if (typeof managed.nextSeq !== 'number' || !Number.isSafeInteger(managed.nextSeq) || managed.nextSeq < 1) {
    throw fail(`managed.nextSeq must be a safe integer >= 1 (got ${String(managed.nextSeq)})`);
  }
  if (managed.retainedRanges !== undefined) {
    if (!Array.isArray(managed.retainedRanges)) throw fail('managed.retainedRanges must be an array');
    let previous = 1;
    for (const span of managed.retainedRanges) {
      if (!Array.isArray(span) || span.length !== 2 || !span.every(Number.isSafeInteger) || span[0] < previous || span[1] <= span[0]) throw fail('Invalid retained history range');
      previous = span[1];
    }
  }
  if (managed.cursors !== undefined && !isPlainObject(managed.cursors)) {
    throw fail('managed.cursors must be a plain object when present');
  }
  for (let i = 0; i < (managed.sessions as unknown[]).length; i += 1) {
    const sess = (managed.sessions as unknown[])[i];
    if (
      !isPlainObject(sess)
      || typeof sess.id !== 'string'
      || !sess.id.trim()
      || typeof sess.key !== 'string'
      || !sess.key.trim()
      || typeof sess.provider !== 'string'
      || !sess.provider.trim()
    ) {
      throw fail(`managed.sessions[${i}] is malformed (requires non-empty string id, key, and provider)`);
    }
  }
  for (const key of ['dispatches', 'roles', 'associations', 'links'] as const) {
    if (!Array.isArray(parsed[key])) {
      throw fail(`${key} must be an array`);
    }
  }
  if (!isPlainObject(parsed.attentionMarks)) {
    throw fail('attentionMarks must be a plain object');
  }
  if (!isPlainObject(parsed.usage)) {
    throw fail('usage must be a plain object');
  }
  if (typeof parsed.relationsRev !== 'number' || !Number.isFinite(parsed.relationsRev)) {
    throw fail(`relationsRev must be a finite number (got ${String(parsed.relationsRev)})`);
  }
  if (typeof parsed.bootCount !== 'number' || !Number.isFinite(parsed.bootCount)) {
    throw fail(`bootCount must be a finite number (got ${String(parsed.bootCount)})`);
  }
  if (typeof parsed.updatedAt !== 'string' || !parsed.updatedAt.trim()) {
    throw fail('updatedAt must be a non-empty timestamp string');
  }
  return {
    ...(parsed as unknown as OrchestrationState),
    schemaVersion: ORCH_SCHEMA,
  };
}

function readDbAgentsAuthorityState(rawDb: DatabaseSync): {
  readonly authoritative: boolean;
  readonly marker?: AgentsSqliteAuthorityMarker;
} {
  const authRow = rawDb
    .prepare('SELECT value FROM metadata WHERE key = ?')
    .get(META_AGENTS_SQLITE_AUTHORITATIVE) as { value?: string } | undefined;
  const jsonRow = rawDb
    .prepare('SELECT value FROM metadata WHERE key = ?')
    .get(META_AGENTS_SQLITE_AUTHORITY_JSON) as { value?: string } | undefined;
  const marker = parseJsonSafe<AgentsSqliteAuthorityMarker>(jsonRow?.value);
  const authoritative = authRow?.value === '1' && validAuthorityMarker(marker) && marker?.authoritative === true;
  return { authoritative, ...(marker ? { marker } : {}) };
}

function inspectLiveStateFence(statePath: string): {
  readonly exists: boolean;
  readonly fenced: boolean;
  readonly cutoverId?: string;
  readonly sha256?: string;
} {
  if (!fs.existsSync(statePath)) return { exists: false, fenced: false };
  const rawBytes = fs.readFileSync(statePath);
  const sha256 = sha256Buffer(rawBytes);
  try {
    const parsed = JSON.parse(rawBytes.toString('utf8').replace(/^\uFEFF/, '')) as Record<string, unknown>;
    const v = typeof parsed.schemaVersion === 'number' ? parsed.schemaVersion : 0;
    const cutover = parsed.agentsCutover as Record<string, unknown> | undefined;
    const cutoverId = typeof cutover?.cutoverId === 'string' && cutover.cutoverId.trim() ? cutover.cutoverId.trim() : undefined;
    return {
      exists: true,
      fenced: v > ORCH_SCHEMA && cutover?.authoritativeStore === 'sqlite',
      ...(cutoverId ? { cutoverId } : {}),
      sha256,
    };
  } catch {
    return { exists: true, fenced: false, sha256 };
  }
}

function compareAuthoritativeSessionFields(
  expected: ManagedSession,
  actual: ManagedSession,
  differences: string[],
): void {
  const scalarFields: ReadonlyArray<keyof ManagedSession> = [
    'id',
    'key',
    'provider',
    'title',
    'cwd',
    'projectId',
    'agentId',
    'parentSessionId',
    'execution',
    'archivedAt',
    'configVersion',
    'connection',
    'activeAction',
    'outcome',
    'compactedAt',
    'error',
  ];
  for (const field of scalarFields) {
    if (expected[field] !== actual[field]) {
      differences.push(`legacy.managed.sessions[${expected.id}].${String(field)}: expected ${JSON.stringify(expected[field])}, got ${JSON.stringify(actual[field])}`);
    }
  }
  const objectFields: ReadonlyArray<keyof ManagedSession> = ['config', 'binding', 'context', 'recovery'];
  for (const field of objectFields) {
    if (canonicalJson(expected[field] ?? null) !== canonicalJson(actual[field] ?? null)) {
      differences.push(`legacy.managed.sessions[${expected.id}].${String(field)}: canonical mismatch against authoritative SQLite session`);
    }
  }
}

function computePermittedExportSessionIds(
  sourceDoc: AgentsJsonExportDocument,
  effectiveBase: Partial<OrchestrationState> | undefined,
  authoritativeOrchState: boolean,
): {
  readonly permittedIds: ReadonlySet<string>;
  readonly withdrawn: WithdrawnSessionIndex;
  readonly authoritativeSessionIds?: ReadonlySet<string>;
} {
  const withdrawn = readWithdrawnSessionIndex(sourceDoc.metadata);
  const agentsById = new Map<string, PersistentAgent>(sourceDoc.agents.map((a) => [a.id, a] as const));
  const permittedIds = new Set<string>();
  const representedAgentIds = new Set<string>();
  const activeSessionAgentIds = new Set<string>();
  const excludedOrphanAgentIds = new Set<string>();
  const authoritativeSessionIds = authoritativeOrchState && effectiveBase ? new Set<string>() : undefined;

  const allocate = (preferred: string, fallback: string): string => {
    if (preferred && !permittedIds.has(preferred)) {
      permittedIds.add(preferred);
      return preferred;
    }
    if (fallback && !permittedIds.has(fallback)) {
      permittedIds.add(fallback);
      return fallback;
    }
    let idx = 2;
    while (permittedIds.has(`${fallback}-${idx}`)) idx += 1;
    const unique = `${fallback}-${idx}`;
    permittedIds.add(unique);
    return unique;
  };

  if (effectiveBase) {
    const baseManaged = normalizeBaseManagedState(effectiveBase);
    for (const s of baseManaged.sessions) {
      if (!s || typeof s.id !== 'string' || !s.id || s.provider === 'cursor') continue;
      if (authoritativeOrchState) {
        if (!permittedIds.has(s.id)) {
          permittedIds.add(s.id);
          authoritativeSessionIds?.add(s.id);
          representedAgentIds.add(canonicalManagedAgentId(s.id));
          if (typeof s.agentId === 'string' && s.agentId.trim()) {
            representedAgentIds.add(s.agentId.trim());
          }
        }
      }
    }
  }

  for (const session of sourceDoc.sessions) {
    if (isExecutionSessionWithdrawn(session, withdrawn)) continue;
    const rawLegacyId = typeof session.shadowMeta?.legacySessionId === 'string' && session.shadowMeta.legacySessionId.trim()
      ? session.shadowMeta.legacySessionId.trim()
      : undefined;
    if (authoritativeSessionIds && (!rawLegacyId || !authoritativeSessionIds.has(rawLegacyId))) {
      excludedOrphanAgentIds.add(session.agentId);
      continue;
    }
    activeSessionAgentIds.add(session.agentId);
    representedAgentIds.add(session.agentId);
    if (!agentsById.has(session.agentId)) continue;
    if (authoritativeOrchState && (permittedIds.has(rawLegacyId ?? '') || permittedIds.has(session.id))) {
      continue;
    }
    allocate(rawLegacyId ?? session.id, session.id);
  }

  for (const agent of sourceDoc.agents) {
    if (authoritativeSessionIds || agent.id === 'agent_owner') continue;
    if (agent.status === 'tombstoned') continue;
    if (activeSessionAgentIds.has(agent.id)) continue;
    if (representedAgentIds.has(agent.id)) continue;
    if (withdrawn.canonicalAgentIds.has(agent.id) || excludedOrphanAgentIds.has(agent.id)) continue;
    allocate(agent.id, agent.id);
  }

  return { permittedIds, withdrawn, ...(authoritativeSessionIds ? { authoritativeSessionIds } : {}) };
}

export function verifyLegacyExportParity(
  sourceDoc: AgentsJsonExportDocument,
  effectiveBase: Partial<OrchestrationState> | undefined,
  candidateDisk: unknown,
  authoritativeOrchState = false,
): string[] {
  const differences: string[] = [];
  const { permittedIds, withdrawn, authoritativeSessionIds } = computePermittedExportSessionIds(
    sourceDoc,
    effectiveBase,
    authoritativeOrchState,
  );
  validateLegacyStateSchema(candidateDisk, sourceDoc, differences, authoritativeSessionIds);
  if (!candidateDisk || typeof candidateDisk !== 'object') return differences;
  const obj = candidateDisk as Record<string, unknown>;
  if ('agentsCutover' in obj && obj.agentsCutover !== undefined) {
    differences.push('legacy.state.agentsCutover: fence field must not remain after rollback export');
  }

  const diskDoc = extractExportEnvelope(candidateDisk as LegacyStateExportDocument | AgentsJsonExportDocument);
  if (!diskDoc || diskDoc.format !== AGENTS_EXPORT_FORMAT) {
    differences.push('legacy.state.latticeAgentsExport: missing or invalid export block');
  } else {
    compareCollection('export.hosts', sourceDoc.hosts, diskDoc.hosts ?? [], differences);
    compareCollection('export.agents', sourceDoc.agents, diskDoc.agents ?? [], differences);
    compareCollection('export.sessions', sourceDoc.sessions, diskDoc.sessions ?? [], differences);
    compareCollection('export.aliases', sourceDoc.aliases, diskDoc.aliases ?? [], differences);
    compareCollection('export.metadata', sourceDoc.metadata, diskDoc.metadata ?? [], differences);
    compareCollection('export.legacyCursorRecords', sourceDoc.legacyCursorRecords, diskDoc.legacyCursorRecords ?? [], differences);
  }

  const actualManaged = obj.managed as ManagedState | undefined;
  if (actualManaged && Array.isArray(actualManaged.sessions)) {
    const actualById = new Map<string, ManagedSession>();
    for (const s of actualManaged.sessions) {
      if (!s || typeof s.id !== 'string' || !s.id.trim()) {
        differences.push('legacy.managed.sessions: exported session has missing or invalid id');
        continue;
      }
      if (actualById.has(s.id)) {
        differences.push(`legacy.managed.sessions[${s.id}]: duplicate session id in exported legacy state`);
        continue;
      }
      actualById.set(s.id, s);
      if (!authoritativeSessionIds?.has(s.id) && (withdrawn.legacySessionIds.has(s.id) || withdrawn.executionSessionIds.has(s.id))) {
        differences.push(`legacy.managed.sessions[${s.id}]: withdrawn session must not appear in exported legacy state`);
        continue;
      }
      if (!permittedIds.has(s.id)) {
        differences.push(`legacy.managed.sessions[${s.id}]: unexpected extra session not in permitted SQLite set`);
      }
    }
    for (const expectedId of permittedIds) {
      if (!actualById.has(expectedId)) {
        differences.push(`legacy.managed.sessions[${expectedId}]: missing permitted session in exported legacy state`);
      }
    }
  }

  if (effectiveBase) {
    const baseManaged = normalizeBaseManagedState(effectiveBase);
    if (actualManaged) {
      if (canonicalJson(actualManaged.actions) !== canonicalJson(baseManaged.actions)) {
        differences.push('legacy.managed.actions: mismatch against authoritative SQLite actions');
      }
      if (canonicalJson(actualManaged.requests) !== canonicalJson(baseManaged.requests)) {
        differences.push('legacy.managed.requests: mismatch against authoritative SQLite requests');
      }
      if (actualManaged.nextSeq !== baseManaged.nextSeq) {
        differences.push(`legacy.managed.nextSeq: expected ${baseManaged.nextSeq}, got ${actualManaged.nextSeq}`);
      }
      if (baseManaged.cursors !== undefined || actualManaged.cursors !== undefined) {
        if (canonicalJson(actualManaged.cursors ?? null) !== canonicalJson(baseManaged.cursors ?? null)) {
          differences.push('legacy.managed.cursors: mismatch against authoritative SQLite cursors');
        }
      }
      const actualById = new Map<string, ManagedSession>((actualManaged.sessions ?? []).map((s) => [s.id, s] as const));
      for (const s of baseManaged.sessions) {
        if (!s || typeof s.id !== 'string' || s.provider === 'cursor') continue;
        if (!authoritativeOrchState && withdrawn.legacySessionIds.has(s.id)) continue;
        const exportedSess = actualById.get(s.id);
        if (!exportedSess) {
          differences.push(`legacy.managed.sessions[${s.id}]: missing authoritative managed session`);
          continue;
        }
        if (authoritativeOrchState) {
          compareAuthoritativeSessionFields(s, exportedSess, differences);
        }
      }
    }
    const baseBootCount = typeof effectiveBase.bootCount === 'number' && Number.isFinite(effectiveBase.bootCount) ? effectiveBase.bootCount : 0;
    if (obj.bootCount !== baseBootCount) {
      differences.push(`legacy.state.bootCount: expected ${baseBootCount}, got ${String(obj.bootCount)}`);
    }
    if (Array.isArray(effectiveBase.dispatches) && canonicalJson(obj.dispatches) !== canonicalJson(effectiveBase.dispatches)) {
      differences.push('legacy.state.dispatches: mismatch against authoritative dispatches');
    }
    if (Array.isArray(effectiveBase.roles) && canonicalJson(obj.roles) !== canonicalJson(effectiveBase.roles)) {
      differences.push('legacy.state.roles: mismatch against authoritative roles');
    }
    if (effectiveBase.attentionMarks && typeof effectiveBase.attentionMarks === 'object'
      && canonicalJson(obj.attentionMarks ?? {}) !== canonicalJson(effectiveBase.attentionMarks)) {
      differences.push('legacy.state.attentionMarks: mismatch against authoritative attentionMarks');
    }
    if (effectiveBase.usage && typeof effectiveBase.usage === 'object'
      && canonicalJson(obj.usage ?? {}) !== canonicalJson(effectiveBase.usage)) {
      differences.push('legacy.state.usage: mismatch against authoritative usage');
    }
    if (Array.isArray(effectiveBase.associations)
      && canonicalJson(obj.associations ?? []) !== canonicalJson(effectiveBase.associations)) {
      differences.push('legacy.state.associations: mismatch against authoritative associations');
    }
    if (Array.isArray(effectiveBase.links)
      && canonicalJson(obj.links ?? []) !== canonicalJson(effectiveBase.links)) {
      differences.push('legacy.state.links: mismatch against authoritative links');
    }
    const baseRelationsRev = typeof effectiveBase.relationsRev === 'number' && Number.isFinite(effectiveBase.relationsRev)
      ? effectiveBase.relationsRev
      : 0;
    if (obj.relationsRev !== baseRelationsRev) {
      differences.push(`legacy.state.relationsRev: expected ${baseRelationsRev}, got ${String(obj.relationsRev)}`);
    }
  }

  return differences;
}

/**
 * Lossless SQLite -> actual legacy `orchestration/state.json` (`ORCH_SCHEMA = 7`) export.
 * Enforces all 4 live rollback guards when targeting `orchestration/state.json`:
 * 1. Authority guard (refuses `CONFLICT` when legacy JSON is authoritative / shadow / uncertain).
 * 2. Exclusive writer custody guard (offline calls acquire the writer lock and refuse `WRITER_LOCKED`).
 * 3. Pre-write + post-write full parity verification (agents, sessions, managed actions, aliases, hosts, metadata, cursor).
 * 4. Atomic / fail-closed authority & fence transition (clears SQLite authority ONLY AFTER verified disk write).
 */
export function exportSqliteAgentsToLegacyStateJson(
  dataDir: string,
  options: ExportSqliteAgentsOptions = {},
): ExportSqliteAgentsResult {
  const defaultOutputPath = options.liveRollback === true ? path.join(dataDir, 'orchestration', 'state.json') : undefined;
  return exportSqliteAgentsToJson(dataDir, {
    ...options,
    outputPath: options.outputPath ?? defaultOutputPath,
  });
}

/**
 * Lossless SQLite -> readable JSON export in actual legacy `state.json` (`ORCH_SCHEMA = 7`) format
 * with embedded lossless `latticeAgentsExport` block.
 * - Diagnostic exports (`outputPath` NOT resolving to live `orchestration/state.json`): strictly read-only,
 *   never mutating `orchestration/state.json` or SQLite/file authority markers.
 * - Live rollback exports (`outputPath` resolving to live `orchestration/state.json`): enforces all 4
 *   authority, exclusive writer custody, pre/post-write parity, and fail-closed authority-clear guards.
 */
export function exportSqliteAgentsToJson(
  dataDir: string,
  options: ExportSqliteAgentsOptions = {},
): ExportSqliteAgentsResult {
  const nowDate = (options.now ?? (() => new Date()))();
  const requested = options.outputPath ?? path.join(dataDir, LATTICE_STORE, 'agents-export.json');
  const liveRollback = isLiveStateJsonTarget(dataDir, requested);
  checkExportDestination(dataDir, requested, liveRollback, options.liveRollback);
  const outputPath = liveRollback ? path.join(dataDir, 'orchestration', 'state.json') : requested;
  const dbPath = path.join(dataDir, LATTICE_STORE, 'lattice.sqlite');

  let ownedDb: LatticeDb | undefined;
  let db: LatticeDb;
  if (liveRollback) {
    if (!options.db) {
      if (!fs.existsSync(dbPath)) {
        throw coded(
          'No SQLite database exists in this data folder; orchestration/state.json is already authoritative.',
          'CONFLICT',
        );
      }
      // Offline live rollback export MUST acquire exclusive writer custody and open SQLite read-write.
      // Fails immediately with WRITER_LOCKED if any live/competing writer holds the DB.
      ownedDb = LatticeDb.open(dataDir);
      db = ownedDb;
    } else {
      db = options.db;
    }
  } else {
    const openOwner = options.db ? undefined : getOpenPersistenceOwner(dataDir);
    ownedDb = options.db || openOwner?.isOpen ? undefined : LatticeDb.open(dataDir, { readOnly: true });
    db = options.db ?? (openOwner?.isOpen ? openOwner.db : ownedDb!);
  }

  try {
    if (liveRollback) {
      if (db.schemaTooNew) {
        throw coded(
          'SQLite database schema is newer than this build supports; refusing rollback export and leaving state.json untouched.',
          'SCHEMA_TOO_NEW',
        );
      }
      if (db.readOnly) {
        throw coded(
          'Cannot execute live rollback export while SQLite database is read-only; leaving state.json untouched.',
          'UNAVAILABLE',
        );
      }

      // Guard 1: Authority & cutover-identity guard (Section 42 HOLD) — refuse CONFLICT BEFORE touching
      // state.json or writing any backup whenever SQLite is shadow/uncertain, a transition journal lingers,
      // or DB and file cutover markers do not match the exact same cutover identity.
      const transitionInfo = readAgentsCutoverTransition(dataDir);
      if (transitionInfo.present) {
        throw coded(
          `An interrupted agents cutover transition record (data/lattice/agents-cutover-transition.json) is present; refusing live rollback export and leaving orchestration/state.json untouched. Start Lattice Aspect once to run guarded cutover recovery, or inspect the database via read-only export: node scripts/export-agents-json.mjs --data-dir "${dataDir}" --out <path>.`,
          'CONFLICT',
        );
      }
      const recovered = recoverRollback<LegacyStateExportDocument>(dataDir, db.rawDb, writeFileDurable);
      if (recovered) {
        const { document, legacyState } = recovered;
        return { ...recovered, outputPath, exportedAt: document.exportedAt, liveRollback, authorityCleared: true, verifiedOnDisk: true,
          legacySessionsCount: legacyState.managed.sessions.length, agentsCount: document.agents.length, sessionsCount: document.sessions.length,
          hostsCount: document.hosts.length, aliasesCount: document.aliases.length, metadataCount: document.metadata.length,
          legacyCursorRecordsCount: document.legacyCursorRecords.length };
      }
      const dbAuthority = readDbAgentsAuthorityState(db.rawDb);
      const fileMarkerInfo = inspectAgentsAuthorityMarker(dataDir);
      const fileMarker = fileMarkerInfo.marker;
      const liveStatePath = path.join(dataDir, 'orchestration', 'state.json');
      const liveFence = inspectLiveStateFence(liveStatePath);
      if (!dbAuthority.authoritative) {
        const detail = fileMarker?.authoritative || liveFence.fenced
          ? 'SQLite metadata does not confirm authoritative persistent-agent state (uncertain or uninitialized SQLite store); refusing live rollback export so orchestration/state.json is not overwritten.'
          : 'SQLite is not the authoritative persistent-agent store for this data folder (orchestration/state.json is authoritative); refusing live rollback export so legacy sessions and operational state are not overwritten. Pass a separate outputPath for a read-only diagnostic export.';
        throw coded(detail, 'CONFLICT');
      }
      if (fileMarkerInfo.unreadable) {
        throw coded(
          `On-disk data/lattice/agents-sqlite-authority.json is unreadable; refusing live rollback export and leaving orchestration/state.json untouched. Restore a matching snapshot or inspect via read-only export: node scripts/export-agents-json.mjs --data-dir "${dataDir}" --out <path>.`,
          'CONFLICT',
        );
      }
      const identityMatch = doAgentsCutoverMarkersMatch(dbAuthority.marker, fileMarker);
      if (!identityMatch.match) {
        const snapHint = fileMarker?.cutoverSnapshotPath ?? dbAuthority.marker?.cutoverSnapshotPath;
        throw coded(
          `SQLite authority marker does not match data/lattice/agents-sqlite-authority.json (${identityMatch.reason ?? 'cutover identity mismatch'}); refusing live rollback export and leaving orchestration/state.json untouched. Restore a matching lattice.sqlite + agents-sqlite-authority.json set${snapHint ? ` from snapshot "${snapHint}"` : ''} or inspect via read-only export: node scripts/export-agents-json.mjs --data-dir "${dataDir}" --out <path>.`,
          'CONFLICT',
        );
      }

      // Guard 1b (Orion O-5 + Section 42 HOLD): Before overwriting orchestration/state.json, verify it is still
      // the cutover fence matching DB's recorded fencedStateSha256 (and cutoverId when present).
      const snapHint = dbAuthority.marker?.cutoverSnapshotPath ?? fileMarker?.cutoverSnapshotPath;
      const o5Remediation = `Compare orchestration/state.json against${snapHint ? ` snapshot "${snapHint}" and` : ''} a read-only SQLite export (node scripts/export-agents-json.mjs --data-dir "${dataDir}" --out <path>) before reconciling.`;
      if (liveFence.exists) {
        if (!liveFence.fenced) {
          throw coded(
            `orchestration/state.json is no longer the expected SQLite cutover fence (schemaVersion > 7 with agentsCutover.authoritativeStore === "sqlite"); refusing live rollback export so potentially modified legacy state is left untouched. ${o5Remediation}`,
            'CONFLICT',
          );
        }
        const expectedFenceSha = dbAuthority.marker?.fencedStateSha256;
        if (!expectedFenceSha || liveFence.sha256 !== expectedFenceSha) {
          throw coded(
            `orchestration/state.json SHA-256 no longer matches the SQLite cutover marker's recorded fencedStateSha256; refusing live rollback export and leaving orchestration/state.json untouched. ${o5Remediation}`,
            'CONFLICT',
          );
        }
        if (liveFence.cutoverId && dbAuthority.marker?.cutoverId && liveFence.cutoverId !== dbAuthority.marker.cutoverId) {
          throw coded(
            `orchestration/state.json agentsCutover.cutoverId (${liveFence.cutoverId}) does not match SQLite cutoverId (${dbAuthority.marker.cutoverId}); refusing live rollback export and leaving orchestration/state.json untouched. ${o5Remediation}`,
            'CONFLICT',
          );
        }
      }
    }

    const document = readAgentsExportDocumentFromDb(db, { now: () => nowDate });
    const baseStatePath = options.existingStatePath ?? path.join(dataDir, 'orchestration', 'state.json');
    const storedOrchMeta = document.metadata.find((m) => m.key === META_AGENTS_ORCH_STATE_JSON);
    const isStoreInitialized = document.metadata.find((m) => m.key === META_AGENTS_STORE_INIT)?.value === '1';
    let storedOrchState: OrchestrationState | undefined;
    if (liveRollback) {
      const requireFullState = !options.allowRegistryOnlyConversion || isStoreInitialized;
      if (storedOrchMeta !== undefined) {
        storedOrchState = parseAuthoritativeOrchestrationStateStrict(storedOrchMeta.value, `live rollback export for "${dataDir}"`);
      } else if (requireFullState) {
        storedOrchState = parseAuthoritativeOrchestrationStateStrict(undefined, `live rollback export for "${dataDir}"`);
      }
    } else if (storedOrchMeta !== undefined) {
      storedOrchState = parseAuthoritativeOrchestrationStateStrict(storedOrchMeta.value, `diagnostic export for "${dataDir}"`);
    }
    const hasAuthoritativeOrchState = Boolean(storedOrchState);
    const existingBase = storedOrchState ?? readExistingLegacyStateBase(baseStatePath);
    const legacyState = buildLegacyStateFromExportDocument(document, existingBase, {
      authoritativeOrchState: hasAuthoritativeOrchState,
    });

    const serialized = `${JSON.stringify(legacyState, null, 2)}\n`;
    const expectedSha256 = sha256Buffer(serialized);

    // Guard 3 (O-6 staged pre-write verification): write serialized JSON to a sibling temp file,
    // verify SHA-256 and full field-level parity on disk BEFORE taking backup or touching state.json!
    fs.mkdirSync(path.dirname(outputPath), { recursive: true });
    const stagedPath = `${outputPath}.export-verify-${process.pid}-${randomBytes(4).toString('hex')}.tmp`;
    let preBackup: { readonly backupPath: string; readonly backupSha256: string } | undefined;
    let actualSha256 = '';
    try {
      writeFileDurable(stagedPath, serialized);
      const stagedBytes = fs.readFileSync(stagedPath);
      const stagedSha256 = sha256Buffer(stagedBytes);
      if (stagedSha256 !== expectedSha256) {
        throw coded(
          `Staged agents export failed SHA-256 verification before target replacement: ${stagedPath}; orchestration/state.json untouched and SQLite authority retained.`,
          'EXPORT_VERIFICATION_FAILED',
        );
      }
      if (liveRollback) {
        const preWriteDiffs = verifyLegacyExportParity(
          document,
          existingBase,
          JSON.parse(stagedBytes.toString('utf8')),
          hasAuthoritativeOrchState,
        );
        if (preWriteDiffs.length > 0) {
          throw coded(
            `SQLite agents failed pre-write parity verification (${preWriteDiffs.slice(0, 5).join('; ')}); orchestration/state.json untouched and SQLite authority retained.`,
            'EXPORT_VERIFICATION_FAILED',
          );
        }
      }

      preBackup = writeVerifiedPreOverwriteBackup(outputPath, nowDate);
      if (liveRollback) {
        options.onRollbackBoundary?.('backup');
        prepareRollback(dataDir, db.rawDb, preBackup, expectedSha256, writeFileDurable);
        options.onRollbackBoundary?.('prepared');
      }
      writeFileDurable(outputPath, serialized, { backup: true });
      if (liveRollback) options.onRollbackBoundary?.('target');
    } finally {
      try {
        fs.rmSync(stagedPath, { force: true });
      } catch {
        // Best-effort cleanup of staged verification temp file.
      }
    }

    const restorePreExportTarget = (): { readonly restored: boolean; readonly restoreError?: string } => {
      if (!liveRollback) return { restored: true };
      try {
        if (preBackup) {
          if (!fs.existsSync(preBackup.backupPath)) {
            return { restored: false, restoreError: `Pre-export backup file is missing at "${preBackup.backupPath}"` };
          }
          const backupBytes = fs.readFileSync(preBackup.backupPath);
          if (sha256Buffer(backupBytes) !== preBackup.backupSha256) {
            return { restored: false, restoreError: `Pre-export backup failed SHA-256 verification at "${preBackup.backupPath}"` };
          }
          options.onBeforeRestoreBackup?.(outputPath, preBackup.backupPath);
          writeFileDurable(outputPath, backupBytes);
          const restoredBytes = fs.readFileSync(outputPath);
          if (sha256Buffer(restoredBytes) !== preBackup.backupSha256) {
            return { restored: false, restoreError: `Restored "${outputPath}" failed SHA-256 verification against "${preBackup.backupPath}"` };
          }
          return { restored: true };
        }
        options.onBeforeRestoreBackup?.(outputPath, undefined);
        if (fs.existsSync(outputPath)) {
          fs.rmSync(outputPath, { force: true });
        }
        return fs.existsSync(outputPath)
          ? { restored: false, restoreError: `Failed to remove unverified "${outputPath}"` }
          : { restored: true };
      } catch (err) {
        return {
          restored: false,
          restoreError: err instanceof Error ? err.message : String(err),
        };
      }
    };

    // Guard 3 (post-write) + O-6 (restore pre-export fenced backup if post-write verify fails) +
    // Section 42 honest restore-failure reporting + Guard 4 (atomic authority clear ONLY AFTER disk verification).
    let authorityCleared = false;
    try {
      options.onAfterTargetWrite?.(outputPath);

      const diskBytes = fs.readFileSync(outputPath);
      actualSha256 = sha256Buffer(diskBytes);
      if (actualSha256 !== expectedSha256) {
        throw coded(
          `Exported agents JSON failed SHA-256 verification on disk: ${outputPath}`,
          'EXPORT_VERIFICATION_FAILED',
        );
      }

      if (liveRollback) {
        let parsedDisk: unknown;
        try {
          parsedDisk = JSON.parse(diskBytes.toString('utf8'));
        } catch (parseErr) {
          throw coded(
            `Exported orchestration/state.json could not be parsed after write (${parseErr instanceof Error ? parseErr.message : String(parseErr)})`,
            'EXPORT_VERIFICATION_FAILED',
          );
        }
        const postWriteDiffs = verifyLegacyExportParity(
          document,
          existingBase,
          parsedDisk,
          hasAuthoritativeOrchState,
        );
        if (postWriteDiffs.length > 0) {
          throw coded(
            `Exported orchestration/state.json failed post-write parity verification (${postWriteDiffs.slice(0, 5).join('; ')})`,
            'EXPORT_VERIFICATION_FAILED',
          );
        }
      }
    } catch (verifyErr) {
      if (!liveRollback) {
        throw verifyErr;
      }
      const verifyMsg = verifyErr instanceof Error ? verifyErr.message : String(verifyErr);
      const verifyCode = (
        verifyErr
        && typeof verifyErr === 'object'
        && 'code' in verifyErr
        && typeof (verifyErr as { code?: unknown }).code === 'string'
      )
        ? (verifyErr as { code: string }).code
        : 'EXPORT_VERIFICATION_FAILED';
      const restoreOutcome = restorePreExportTarget();
      if (restoreOutcome.restored) {
        recoverRollback(dataDir, db.rawDb, writeFileDurable);
        throw coded(
          `${verifyMsg}; restored fenced orchestration/state.json from backup${preBackup ? ` ("${preBackup.backupPath}")` : ''} and retained SQLite authority.`,
          verifyCode,
        );
      }
      const backupDetail = preBackup ? `pre-export backup "${preBackup.backupPath}"` : 'no pre-export backup was available';
      throw coded(
        `UNRESOLVED RECOVERY REQUIRED: ${verifyMsg}; automatic restore of fenced orchestration/state.json FAILED (${restoreOutcome.restoreError ?? 'unknown error'}). SQLite authority remains intact; manually restore ${backupDetail} to "${outputPath}" before restarting.`,
        'EXPORT_VERIFICATION_FAILED',
      );
    }

    if (liveRollback) {
      options.onRollbackBoundary?.('verified');
      commitRollback(dataDir, db.rawDb, document.exportedAt, actualSha256, LATTICE_AUTHORITY_MIN_READER,
        writeFileDurable, options.onRollbackBoundary);
      authorityCleared = true;
    }

    return {
      exportedAt: document.exportedAt,
      outputPath,
      sha256: actualSha256,
      ...(preBackup ? { backupPath: preBackup.backupPath, backupSha256: preBackup.backupSha256 } : {}),
      legacySessionsCount: legacyState.managed.sessions.length,
      agentsCount: document.agents.length,
      sessionsCount: document.sessions.length,
      hostsCount: document.hosts.length,
      aliasesCount: document.aliases.length,
      metadataCount: document.metadata.length,
      legacyCursorRecordsCount: document.legacyCursorRecords.length,
      verifiedOnDisk: true,
      liveRollback,
      authorityCleared,
      legacyState,
      document,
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

function extractExportEnvelope(
  input: AgentsJsonExportDocument | LegacyStateExportDocument,
): AgentsJsonExportDocument {
  if (input && typeof input === 'object' && 'latticeAgentsExport' in input && input.latticeAgentsExport) {
    return input.latticeAgentsExport;
  }
  return input as AgentsJsonExportDocument;
}

/**
 * Re-imports either a legacy `state.json` export (`LegacyStateExportDocument`) or a standalone
 * `lattice-agents-export` v1/v2 document into `LatticeDb` atomically inside one `BEGIN IMMEDIATE`
 * transaction (hosts, agents, sessions, session metadata, general metadata, and quarantined Cursor records).
 */
export function importAgentsExportIntoSqlite(
  db: LatticeDb,
  input: AgentsJsonExportDocument | LegacyStateExportDocument,
): ImportAgentsExportResult {
  const doc = extractExportEnvelope(input);
  if (
    !doc
    || doc.format !== AGENTS_EXPORT_FORMAT
    || (doc.version !== 1 && doc.version !== AGENTS_EXPORT_VERSION)
  ) {
    throw new Error(
      `Unsupported agents export format/version: ${String((doc as { format?: unknown })?.format)} v${String((doc as { version?: unknown })?.version)}`,
    );
  }

  return db.transaction((raw) => {
    const upsertHost = raw.prepare(`
      INSERT INTO execution_hosts (
        id, name, transport, endpoint, status, capabilities_json, last_seen_at, created_at, updated_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        name = excluded.name,
        transport = excluded.transport,
        endpoint = excluded.endpoint,
        status = excluded.status,
        capabilities_json = excluded.capabilities_json,
        last_seen_at = excluded.last_seen_at,
        updated_at = excluded.updated_at
    `);
    for (const host of doc.hosts) {
      const valid = ExecutionHostRecordSchema.parse(host);
      upsertHost.run(
        valid.id,
        valid.name,
        valid.transport,
        valid.endpoint,
        valid.status,
        JSON.stringify(valid.capabilities),
        valid.lastSeenAt ?? null,
        valid.createdAt,
        valid.updatedAt,
      );
    }

    const upsertAgent = raw.prepare(`
      INSERT INTO agents (
        id, handle, display_name, hue, persona, role_defaults_json, trust_tier, preferred_provider,
        preferred_account_id, preferred_host_id, status, config_version, created_at, updated_at, archived_at, tombstoned_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        handle = excluded.handle,
        display_name = excluded.display_name,
        hue = excluded.hue,
        persona = excluded.persona,
        role_defaults_json = excluded.role_defaults_json,
        trust_tier = excluded.trust_tier,
        preferred_provider = excluded.preferred_provider,
        preferred_account_id = excluded.preferred_account_id,
        preferred_host_id = excluded.preferred_host_id,
        status = excluded.status,
        config_version = excluded.config_version,
        updated_at = excluded.updated_at,
        archived_at = excluded.archived_at,
        tombstoned_at = excluded.tombstoned_at
    `);
    for (const agent of doc.agents) {
      const valid = PersistentAgentSchema.parse(agent);
      upsertAgent.run(
        valid.id,
        valid.handle,
        valid.displayName,
        valid.hue,
        valid.persona,
        JSON.stringify(valid.roleDefaults),
        valid.trustTier,
        valid.preferredProvider,
        valid.preferredAccountId ?? null,
        valid.preferredHostId ?? null,
        valid.status,
        valid.configVersion,
        valid.createdAt,
        valid.updatedAt,
        valid.archivedAt ?? null,
        valid.tombstonedAt ?? null,
      );
    }

    const upsertSession = raw.prepare(`
      INSERT INTO execution_sessions (
        id, agent_id, project_id, host_id, worktree_id, cwd, provider, provider_session_id,
        mode, access, fencing_epoch, custody_state, state, budget_cap_usd, agent_config_version,
        conversation_id, thread_id, context_scope_hash, created_at, updated_at, ended_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        agent_id = excluded.agent_id,
        project_id = excluded.project_id,
        host_id = excluded.host_id,
        worktree_id = excluded.worktree_id,
        cwd = excluded.cwd,
        provider = excluded.provider,
        provider_session_id = excluded.provider_session_id,
        mode = excluded.mode,
        access = excluded.access,
        fencing_epoch = excluded.fencing_epoch,
        custody_state = excluded.custody_state,
        state = excluded.state,
        budget_cap_usd = excluded.budget_cap_usd,
        agent_config_version = excluded.agent_config_version,
        conversation_id = excluded.conversation_id,
        thread_id = excluded.thread_id,
        context_scope_hash = excluded.context_scope_hash,
        updated_at = excluded.updated_at,
        ended_at = excluded.ended_at
    `);
    const upsertMeta = raw.prepare(
      'INSERT INTO metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value',
    );

    for (const session of doc.sessions) {
      const { identitySnapshot, isolation, custodyRelease, shadowMeta, ...baseFields } = session;
      const valid = ExecutionSessionSchema.parse(baseFields);
      upsertSession.run(
        valid.id,
        valid.agentId,
        valid.projectId ?? null,
        valid.hostId,
        valid.worktreeId ?? null,
        valid.cwd,
        valid.provider,
        valid.providerSessionId ?? null,
        valid.mode,
        valid.access,
        valid.fencingEpoch,
        valid.custodyState,
        valid.state,
        valid.budgetCapUsd ?? null,
        valid.agentConfigVersion,
        valid.conversationId ?? null,
        valid.threadId ?? null,
        valid.contextScopeHash,
        valid.createdAt,
        valid.updatedAt,
        valid.endedAt ?? null,
      );
      if (identitySnapshot) {
        upsertMeta.run(`${SESSION_IDENTITY_SNAPSHOT_KEY_PREFIX}${valid.id}`, JSON.stringify(identitySnapshot));
      }
      if (isolation) {
        upsertMeta.run(`${SESSION_ISOLATION_KEY_PREFIX}${valid.id}`, JSON.stringify(isolation));
      }
      if (custodyRelease) {
        upsertMeta.run(`${CUSTODY_RELEASE_KEY_PREFIX}${valid.id}`, JSON.stringify(custodyRelease));
      }
      if (shadowMeta) {
        upsertMeta.run(`${SHADOW_SESSION_META_PREFIX}${valid.id}`, JSON.stringify(shadowMeta));
      }
    }

    const metadataEntries = Array.isArray(doc.metadata) ? doc.metadata : [];
    for (const entry of metadataEntries) {
      if (entry && typeof entry.key === 'string' && typeof entry.value === 'string') {
        upsertMeta.run(entry.key, entry.value);
      }
    }

    const upsertCursor = raw.prepare(`
      INSERT INTO legacy_cursor_records (
        id, source_session_id, provider_label, title, cwd, payload_json, quarantined_at
      ) VALUES (?, ?, 'Cursor (removed)', ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        source_session_id = excluded.source_session_id,
        title = excluded.title,
        cwd = excluded.cwd,
        payload_json = excluded.payload_json,
        quarantined_at = excluded.quarantined_at
    `);
    for (const rec of doc.legacyCursorRecords) {
      const payloadJson = typeof rec.payload === 'string' ? rec.payload : JSON.stringify(rec.payload);
      upsertCursor.run(
        rec.id,
        rec.sourceSessionId,
        rec.title ?? null,
        rec.cwd ?? null,
        payloadJson,
        rec.quarantinedAt,
      );
    }

    return {
      importedHosts: doc.hosts.length,
      importedAgents: doc.agents.length,
      importedSessions: doc.sessions.length,
      importedAliases: Array.isArray(doc.aliases) ? doc.aliases.length : 0,
      importedMetadata: metadataEntries.length,
      importedLegacyCursorRecords: doc.legacyCursorRecords.length,
    };
  });
}

function compareCollection<T extends { readonly id: string }>(
  label: string,
  expected: readonly T[],
  actual: readonly T[],
  differences: string[],
): void {
  const expById = new Map(expected.map((item) => [item.id, item] as const));
  const actById = new Map(actual.map((item) => [item.id, item] as const));
  for (const [id, exp] of expById.entries()) {
    const act = actById.get(id);
    if (!act) {
      differences.push(`${label}[${id}]: missing after round-trip`);
      continue;
    }
    if (canonicalJson(exp) !== canonicalJson(act)) {
      differences.push(`${label}[${id}]: field mismatch after round-trip`);
    }
  }
  for (const id of actById.keys()) {
    if (!expById.has(id)) {
      differences.push(`${label}[${id}]: unexpected extra record after round-trip`);
    }
  }
}

function validateLegacyStateSchema(
  parsedDisk: unknown,
  sourceDoc: AgentsJsonExportDocument,
  differences: string[],
  authoritativeSessionIds?: ReadonlySet<string>,
): boolean {
  if (!parsedDisk || typeof parsedDisk !== 'object') {
    differences.push('legacy.state: root must be a JSON object');
    return false;
  }
  const obj = parsedDisk as Record<string, unknown>;
  const before = differences.length;
  if (obj.schemaVersion !== ORCH_SCHEMA) {
    differences.push(`legacy.state.schemaVersion: expected ${ORCH_SCHEMA}, got ${String(obj.schemaVersion)}`);
  }
  const managed = obj.managed as Record<string, unknown> | undefined;
  if (
    !managed
    || managed.version !== 1
    || !['sessions', 'actions', 'events', 'requests'].every((k) => Array.isArray(managed[k]))
    || typeof managed.nextSeq !== 'number'
    || !Number.isSafeInteger(managed.nextSeq)
    || managed.nextSeq < 1
  ) {
    differences.push('legacy.state.managed: invalid legacy ManagedState schema');
    return false;
  }
  if (!Array.isArray(obj.dispatches)) {
    differences.push('legacy.state.dispatches: expected array');
  }
  const sessions = managed.sessions as ManagedSession[];
  const byId = new Map<string, ManagedSession>(sessions.map((s) => [s.id, s] as const));
  const withdrawn = readWithdrawnSessionIndex(sourceDoc.metadata);

  let effectiveAuthIds = authoritativeSessionIds;
  if (!effectiveAuthIds) {
    const orchMeta = sourceDoc.metadata.find((m) => m.key === META_AGENTS_ORCH_STATE_JSON)?.value;
    if (typeof orchMeta === 'string' && orchMeta.trim()) {
      try {
        const parsedOrch = parseAuthoritativeOrchestrationStateStrict(orchMeta, 'legacy schema validation');
        effectiveAuthIds = new Set(
          parsedOrch.managed.sessions
            .filter((s) => s && typeof s.id === 'string' && s.id && s.provider !== 'cursor')
            .map((s) => s.id),
        );
      } catch {
        effectiveAuthIds = undefined;
      }
    }
  }

  for (const s of sessions) {
    if (s && typeof s.id === 'string' && !effectiveAuthIds?.has(s.id) && (withdrawn.legacySessionIds.has(s.id) || withdrawn.executionSessionIds.has(s.id))) {
      differences.push(`legacy.managed.sessions[${s.id}]: withdrawn session must not appear in legacy state`);
    }
  }

  const activeSessionAgentIds = new Set<string>();
  const excludedOrphanAgentIds = new Set<string>();
  for (const s of sessions) {
    if (!s || typeof s.id !== 'string' || !s.id) continue;
    activeSessionAgentIds.add(canonicalManagedAgentId(s.id));
    if (typeof s.agentId === 'string' && s.agentId.trim()) {
      activeSessionAgentIds.add(s.agentId.trim());
    }
  }

  for (const execSess of sourceDoc.sessions) {
    if (isExecutionSessionWithdrawn(execSess, withdrawn)) continue;
    const rawLegacyId = typeof execSess.shadowMeta?.legacySessionId === 'string' && execSess.shadowMeta.legacySessionId.trim()
      ? execSess.shadowMeta.legacySessionId.trim()
      : undefined;
    if (effectiveAuthIds && (!rawLegacyId || !effectiveAuthIds.has(rawLegacyId))) {
      excludedOrphanAgentIds.add(execSess.agentId);
      continue;
    }
    activeSessionAgentIds.add(execSess.agentId);
    const legacyId = rawLegacyId ?? execSess.id;
    const found = byId.get(legacyId) ?? byId.get(execSess.id);
    if (!found) {
      differences.push(`legacy.managed.sessions[${legacyId}]: missing projected legacy session`);
      continue;
    }
    if (rawLegacyId && (found.agentId?.trim() || canonicalManagedAgentId(legacyId)) !== execSess.agentId) {
      differences.push(`legacy.managed.sessions[${legacyId}]: agent identity mismatch`);
    }
    const cwdMatches = found.cwd === execSess.cwd || (found.cwd === '' && execSess.cwd === 'unknown');
    if (found.provider !== execSess.provider || !cwdMatches) {
      differences.push(`legacy.managed.sessions[${legacyId}]: provider/cwd mismatch`);
    }
  }

  for (const agent of sourceDoc.agents) {
    if (
      effectiveAuthIds || agent.id === 'agent_owner'
      || agent.status === 'tombstoned'
      || activeSessionAgentIds.has(agent.id)
      || withdrawn.canonicalAgentIds.has(agent.id)
      || excludedOrphanAgentIds.has(agent.id)
    ) continue;
    const found = byId.get(agent.id);
    if (!found) {
      differences.push(`legacy.managed.sessions[${agent.id}]: missing projected session-less agent`);
    }
  }

  return differences.length === before;
}

/**
 * Verifies that `sourceDb -> exportedJsonPath (actual legacy state.json) -> verifyDb` is strictly
 * lossless across hosts, agents, execution sessions (and their snapshots), aliases, metadata,
 * quarantined Cursor records, AND valid against the legacy `ORCH_SCHEMA = 7` `state.json` schema.
 */
export function verifyAgentsExportRoundTrip(
  sourceDb: LatticeDb,
  exportedJsonPath: string,
  verifyDb: LatticeDb,
): AgentsExportVerificationResult {
  const sourceDoc = readAgentsExportDocumentFromDb(sourceDb);
  const parsedDisk = JSON.parse(fs.readFileSync(exportedJsonPath, 'utf8')) as LegacyStateExportDocument | AgentsJsonExportDocument;
  const diskDoc = extractExportEnvelope(parsedDisk);
  const verifyDoc = readAgentsExportDocumentFromDb(verifyDb);
  const differences: string[] = [];

  const legacySchemaValid = validateLegacyStateSchema(parsedDisk, sourceDoc, differences);

  const filterAuthorityTransitionMeta = (entries: readonly ExportedMetadataEntry[]): readonly ExportedMetadataEntry[] => {
    const srcAuth = sourceDoc.metadata.find((m) => m.key === META_AGENTS_SQLITE_AUTHORITATIVE)?.value;
    const diskAuth = (diskDoc.metadata ?? []).find((m) => m.key === META_AGENTS_SQLITE_AUTHORITATIVE)?.value;
    if (srcAuth === '0' && diskAuth === '1') {
      return entries.filter((m) => m.key !== META_AGENTS_SQLITE_AUTHORITATIVE && m.key !== META_AGENTS_SQLITE_AUTHORITY_JSON);
    }
    return entries;
  };

  compareCollection('disk.hosts', sourceDoc.hosts, diskDoc.hosts, differences);
  compareCollection('disk.agents', sourceDoc.agents, diskDoc.agents, differences);
  compareCollection('disk.sessions', sourceDoc.sessions, diskDoc.sessions, differences);
  compareCollection('disk.aliases', sourceDoc.aliases, diskDoc.aliases ?? [], differences);
  compareCollection('disk.metadata', filterAuthorityTransitionMeta(sourceDoc.metadata), filterAuthorityTransitionMeta(diskDoc.metadata ?? []), differences);
  compareCollection('disk.legacyCursorRecords', sourceDoc.legacyCursorRecords, diskDoc.legacyCursorRecords, differences);

  compareCollection('roundtrip.hosts', sourceDoc.hosts, verifyDoc.hosts, differences);
  compareCollection('roundtrip.agents', sourceDoc.agents, verifyDoc.agents, differences);
  compareCollection('roundtrip.sessions', sourceDoc.sessions, verifyDoc.sessions, differences);
  compareCollection('roundtrip.aliases', sourceDoc.aliases, verifyDoc.aliases, differences);
  compareCollection('roundtrip.metadata', filterAuthorityTransitionMeta(sourceDoc.metadata), filterAuthorityTransitionMeta(verifyDoc.metadata), differences);
  compareCollection('roundtrip.legacyCursorRecords', sourceDoc.legacyCursorRecords, verifyDoc.legacyCursorRecords, differences);

  return {
    lossless: differences.length === 0,
    legacySchemaValid,
    differences,
    counts: sourceDoc.counts,
  };
}
