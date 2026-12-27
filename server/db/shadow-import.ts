import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  ALLOWED_BACKENDS,
  AgentHandleSchema,
  AgentRoleDefaultsSchema,
  ExecutionHostCapabilitiesSchema,
  PersistentAgentSchema,
  type AgentRoleDefaults,
  type AgentRoleKind,
  type AgentTrustTier,
  type AllowedBackend,
  type ExecutionCustodyState,
  type ExecutionSessionStateV2,
  type PersistentAgent,
} from '../../shared/runtime-contract-v2.js';
import type { CustodyRecord, ExecutionState, ManagedSession } from '../../shared/unified.js';
import { canonicalManagedAgentId, deterministicEntityId } from '../agents/agent-id.js';
import { captureAgentIdentitySnapshot } from '../agents/context-isolation.js';
import { redactSecrets } from '../agents/redact.js';
import type { LatticeDb } from './lattice-db.js';

const IN_FLIGHT_EXECUTION = new Set<ExecutionState>([
  'starting',
  'running',
  'awaiting-approval',
  'awaiting-input',
  'interrupt-requested',
]);
const SETTLED_CUSTODY = new Set<string>(['released', 'attested']);
const ROLE_SET = new Set<AgentRoleKind>(['review', 'edit', 'test', 'coordinate']);
const SLOT_HUES = [177, 241, 342, 68, 201, 331, 148, 219] as const;
export const SHADOW_SESSION_META_PREFIX = 'shadow_import:session:';
export const SHADOW_IMPORT_CURSOR_META_KEY = 'shadow_import:cursor';
const EXEC_SNAPSHOT_KEY_PREFIX = 'exec_snapshot:';

export interface ShadowImportConflict {
  readonly kind: 'duplicate_handle' | 'provider_conflict' | 'identity_unresolved';
  readonly legacySessionId: string;
  readonly agentId: string;
  readonly candidateHandle: string;
  readonly resolvedHandle?: string;
  readonly detail: string;
}

export type CandidateDuplicateReason =
  | 'same_candidate_handle'
  | 'same_normalized_name'
  | 'same_provider_native_id';

export interface CandidateDuplicateMember {
  readonly agentId: string;
  readonly handle: string;
  readonly displayName: string;
  readonly legacySessionId: string;
  readonly provider: AllowedBackend;
  readonly projectId?: string;
  readonly role: AgentRoleKind;
  readonly teamId?: string;
}

export interface ShadowImportCandidateDuplicate {
  readonly key: string;
  readonly reasons: readonly CandidateDuplicateReason[];
  readonly members: readonly CandidateDuplicateMember[];
  readonly detail: string;
  /** Policy invariant: records that look like the same agent are NEVER merged automatically; the merge rule is the owner's. */
  readonly autoMerged: false;
}

export interface BackupVerificationRecord {
  readonly sourceFile: string;
  readonly sourceSha256: string;
  readonly backupPath: string;
  readonly backupSha256: string;
  readonly status: 'created' | 'verified_existing' | 'rotated_source_changed' | 'recovered_corrupt_primary';
  readonly primaryBackupCorrupt: boolean;
  readonly priorPrimaryBackupSha256?: string;
}

export interface ShadowImportSummary {
  readonly status: 'completed' | 'skipped' | 'deferred';
  readonly receiptId: string;
  readonly sourceSha256: string;
  readonly backupSha256?: string;
  readonly stateBackupPath?: string;
  readonly roomsBackupPath?: string;
  readonly stateBackup?: BackupVerificationRecord;
  readonly roomsBackup?: BackupVerificationRecord;
  readonly custodySha256: string;
  readonly custodyCorrupt: boolean;
  readonly importedAgents: number;
  readonly importedSessions: number;
  readonly quarantinedCursor: number;
  readonly inFlightUncertain: number;
  readonly conflicts: readonly ShadowImportConflict[];
  readonly candidateDuplicates: readonly ShadowImportCandidateDuplicate[];
}

export const SQLITE_AUTHORITATIVE_EXECUTION_META_KEY = 'sqlite_authoritative_execution';
export const MAX_RECOVERY_BACKUPS = 2;

export interface ShadowImportCursor {
  readonly receiptId: string;
  readonly nextIndex: number;
  readonly totalSessions: number;
  readonly importedAgents: number;
  readonly importedSessions: number;
  readonly quarantinedCursor: number;
  readonly inFlightUncertain: number;
  readonly reconcileSessionIds: readonly string[];
  readonly conflicts: readonly ShadowImportConflict[];
  readonly startedAt: string;
  readonly updatedAt: string;
}

export interface ShadowImportChunkOptions extends ShadowImportOptions {
  /** Maximum sessions processed per chunked SQLite transaction (default 25). */
  readonly sliceSessions?: number;
  /** Maximum wall-clock budget per chunked transaction in milliseconds (default 25). */
  readonly sliceBudgetMs?: number;
}

export interface ShadowImportChunkResult {
  readonly done: boolean;
  readonly receiptId: string;
  readonly processedSessions: number;
  readonly totalSessions: number;
  readonly summary: ShadowImportSummary;
}

export interface ShadowImportPreloadedFiles {
  readonly stateBytes?: Buffer | null;
  readonly roomsBytes?: Buffer | null;
  readonly custodyBytes?: Buffer | null;
}

export interface ShadowImportOptions {
  readonly dataDir?: string;
  readonly now?: () => Date;
  /** Re-run even if the latest receipt matches the exact input SHA-256 hashes. */
  readonly force?: boolean;
  /** Optional wall-clock budget in milliseconds; if exceeded before or during import, aborts & rolls back cleanly with `status: 'deferred'`. */
  readonly budgetMs?: number;
  /** Deterministic monotonic clock for `budgetMs` enforcement (defaults to `Date.now`). */
  readonly nowMs?: () => number;
  /** Optional pre-read file buffers (used by async startup import to avoid synchronous disk reads). */
  readonly preloaded?: ShadowImportPreloadedFiles;
  /**
   * Optional live in-memory team participant hints (e.g., from `RoomService.shadowSnapshot().teams`).
   * When supplied, `importLegacyManagedState` uses these hints directly and never reads `rooms.json` from disk.
   */
  readonly teamHints?: ReadonlyMap<string, LegacyTeamParticipantHint>;
  /** When true (or when `metadata['sqlite_authoritative_execution'] === 'true'`), re-import refuses to lower active/uncertain custody_state. */
  readonly sqliteAuthoritative?: boolean;
  /** Test-only fault-injection hook invoked inside `BEGIN IMMEDIATE` right before commit. */
  readonly onBeforeCommit?: () => void;
}

export type DualReadAuthority = 'legacy_json' | 'sqlite_only';

export interface DualReadAgentView {
  readonly id: string;
  readonly handle: string;
  readonly displayName: string;
  readonly hue: number;
  readonly preferredProvider: AllowedBackend;
  readonly trustTier: AgentTrustTier;
  readonly status: string;
  readonly role?: AgentRoleKind;
  readonly teamId?: string;
  readonly authority: DualReadAuthority;
  readonly source: 'sqlite' | 'legacy_json' | 'legacy_json_fallback';
}

export interface DualReadSessionView {
  readonly id: string;
  readonly legacySessionId?: string;
  readonly agentId: string;
  readonly projectId?: string;
  readonly cwd: string;
  readonly provider: AllowedBackend;
  readonly providerSessionId?: string;
  readonly access: 'read' | 'write';
  readonly custodyState: ExecutionCustodyState;
  readonly state: ExecutionSessionStateV2;
  readonly reconcileRequired: boolean;
  readonly archivedAt?: string;
  readonly authority: DualReadAuthority;
  readonly source: 'sqlite' | 'legacy_json' | 'legacy_json_fallback';
}

export interface DualReadCursorRecordView {
  readonly id: string;
  readonly sourceSessionId: string;
  readonly providerLabel: 'Cursor (removed)';
  readonly title?: string;
  readonly cwd?: string;
  readonly quarantinedAt: string;
  readonly authority: DualReadAuthority;
  readonly source: 'sqlite' | 'legacy_json' | 'legacy_json_fallback';
}

export interface DualReadSnapshot {
  readonly source: 'sqlite' | 'legacy_json' | 'mixed' | 'empty';
  readonly legacyAuthoritative: true;
  readonly agents: readonly DualReadAgentView[];
  readonly sessions: readonly DualReadSessionView[];
  readonly legacyCursorRecords: readonly DualReadCursorRecordView[];
}

export interface LegacyTeamParticipantHint {
  readonly participantId: string;
  readonly teamId: string;
  readonly handle?: string;
  readonly role?: string;
  readonly color?: number;
}

export interface ProjectedLegacyAgentIdentity {
  readonly agentId: string;
  readonly execId: string;
  readonly legacySessionId: string;
  readonly candidateHandle: string;
  readonly displayName: string;
  readonly hue: number;
  readonly role: AgentRoleKind;
  readonly roleDefaults: AgentRoleDefaults;
  readonly trustTier: AgentTrustTier;
  readonly status: 'active' | 'archived';
  readonly provider: AllowedBackend;
  readonly teamId?: string;
}

interface LegacyStatePayload {
  readonly sessions: ManagedSession[];
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly filePath: string;
  readonly exists: boolean;
}

interface LegacyRoomsHints {
  readonly bySessionId: Map<string, LegacyTeamParticipantHint>;
  readonly bytes: Buffer;
  readonly sha256: string;
  readonly filePath: string;
  readonly exists: boolean;
}

interface LegacyCustodyInfo {
  readonly bySessionId: Map<string, CustodyRecord>;
  readonly sha256: string;
  readonly corrupt: boolean;
}

function sha256Buffer(buf: Buffer): string {
  return createHash('sha256').update(buf).digest('hex');
}

function sha256Hex(text: string): string {
  return createHash('sha256').update(text, 'utf8').digest('hex');
}

function deterministicId(prefix: string, seed: string): string {
  return deterministicEntityId(prefix, seed);
}

function scrubText(value: string | undefined): string {
  if (!value) return '';
  return redactSecrets(value);
}

function sanitizeHandleBase(raw: string, fallbackSeed: string): string {
  const scrubbed = redactSecrets(raw).replace(/\[redacted[^\]]*\]/gi, '');
  const lower = scrubbed.toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').replace(/-{2,}/g, '-');
  const prefixed = /^[a-z]/.test(lower) ? lower : `a-${lower}`.replace(/-+$/, '');
  const trimmed = prefixed.slice(0, 24).replace(/-+$/, '');
  if (AgentHandleSchema.safeParse(trimmed).success) return trimmed;
  return `a-${sha256Hex(fallbackSeed).slice(0, 10)}`;
}

function disambiguateHandle(base: string, seed: string, used: Set<string>): string {
  const suffixBase = sha256Hex(seed).slice(0, 6);
  const candidate = `${base.slice(0, 17).replace(/-+$/, '')}-${suffixBase}`;
  if (!used.has(candidate) && AgentHandleSchema.safeParse(candidate).success) return candidate;
  for (let i = 0; i < 1000; i += 1) {
    const tag = `${i}`;
    const alt = `${base.slice(0, 23 - tag.length).replace(/-+$/, '')}-${tag}`;
    if (!used.has(alt) && AgentHandleSchema.safeParse(alt).success) return alt;
  }
  return `agent-${sha256Hex(`${seed}:fallback`).slice(0, 12)}`;
}

function hueForSession(session: ManagedSession, hint?: LegacyTeamParticipantHint): number {
  if (hint && typeof hint.color === 'number' && Number.isInteger(hint.color) && hint.color >= 0) {
    return SLOT_HUES[hint.color % SLOT_HUES.length]!;
  }
  const digest = sha256Hex(session.id);
  return parseInt(digest.slice(0, 4), 16) % 360;
}

function normalizeRole(raw?: string, fallbackPolicy?: string): AgentRoleKind {
  if (raw && ROLE_SET.has(raw as AgentRoleKind)) return raw as AgentRoleKind;
  return fallbackPolicy === 'workspace' ? 'edit' : 'review';
}

function resolveShadowRole(session: ManagedSession, hint?: LegacyTeamParticipantHint): AgentRoleKind {
  if (hint?.role && ROLE_SET.has(hint.role as AgentRoleKind)) return hint.role as AgentRoleKind;
  return normalizeRole(session.config?.role, session.config?.policy);
}

function mapTrustTier(session: ManagedSession): AgentTrustTier {
  if (session.config?.approvals === 'trusted') return 'trusted';
  if (session.config?.access === 'restricted') return 'restricted';
  return 'standard';
}

function mapExecutionState(execState: ExecutionState): ExecutionSessionStateV2 {
  switch (execState) {
    case 'starting': return 'starting';
    case 'running': return 'running';
    case 'awaiting-input': return 'awaiting_input';
    case 'awaiting-approval': return 'awaiting_approval';
    case 'interrupt-requested': return 'stopping';
    case 'interrupted':
    case 'finished':
      return 'stopped';
    case 'failed':
    case 'unknown':
      return 'failed';
    case 'idle':
    default:
      return 'idle';
  }
}

function isAllowedProvider(provider: unknown): provider is AllowedBackend {
  return typeof provider === 'string' && (ALLOWED_BACKENDS as readonly string[]).includes(provider);
}

export function deterministicLegacyAgentId(sessionId: string, _hint?: LegacyTeamParticipantHint): string {
  return canonicalManagedAgentId(sessionId);
}

export function managedSessionAgentId(session: ManagedSession): string {
  return session.agentId?.trim() || canonicalManagedAgentId(session.id);
}

function secondary(session: ManagedSession): boolean {
  return managedSessionAgentId(session) !== canonicalManagedAgentId(session.id);
}

export function primarySessionsFirst(sessions: readonly ManagedSession[]): ManagedSession[] {
  return [...sessions].sort((a, b) => Number(secondary(a)) - Number(secondary(b)));
}

// Only the old importer assigned a secondary's own derived id to its managed
// execution. Do not move dispatches, artifacts, team roles or other sessions.
// A null result holds just this mapping. Its existing row and snapshot remain the
// durable evidence on the next attempt, even when the surrounding import completes.
function checkIdentity(db: DatabaseSync, session: ManagedSession, execId: string, release?: CustodyRecord): string | null | undefined {
  const prior = db.prepare('SELECT agent_id, mode, custody_state, state, provider, provider_session_id, cwd, created_at, updated_at FROM execution_sessions WHERE id=?')
    .get(execId) as { agent_id: string; mode: string; custody_state: string; state: string; provider: string;
      provider_session_id: string | null; cwd: string; created_at: string; updated_at: string } | undefined;
  if (!prior || prior.agent_id === managedSessionAgentId(session)) return;
  const proof = db.prepare('SELECT value FROM metadata WHERE key = ?').get(SHADOW_SESSION_META_PREFIX + execId) as { value: string } | undefined;
  let origin;
  try { origin = proof && JSON.parse(proof.value); } catch { return null; }
  if (prior.agent_id !== canonicalManagedAgentId(session.id) || prior.mode !== 'history_import'
    || origin?.legacySessionId !== session.id || (origin.agentId && origin.agentId !== managedSessionAgentId(session))
    || (origin.parentSessionId && origin.parentSessionId !== session.parentSessionId)
    || (origin.sourceCreatedAt ?? prior.created_at) !== session.createdAt
    || prior.provider !== session.provider || prior.cwd !== session.cwd
    || (prior.provider_session_id && prior.provider_session_id !== session.binding?.nativeId)
    || IN_FLIGHT_EXECUTION.has(session.execution) || session.execution === 'unknown' || session.activeAction
    || db.prepare("SELECT 1 FROM dispatches WHERE execution_session_id=? AND (execution_state!='execution_ended' OR resource_state!='resources_released')").get(execId)
    || db.prepare("SELECT 1 FROM compute_allocations WHERE requested_by_session_id=? AND state!='cleaned'").get(execId)) return null;
  if (['idle', 'released'].includes(prior.custody_state) && ['idle', 'stopped', 'failed'].includes(prior.state)) return prior.agent_id;

  // Only a validated, later exit of this exact imported turn can settle a stale
  // shadow. Idle JSON, an unrelated exit, a warm slot or a user verdict cannot.
  if (prior.custody_state !== 'uncertain' || !origin.reconcileRequired || !release || release.state !== 'released'
    || release.sessionId !== session.id || release.warm || release.origin || release.openCodeProbe
    || release.provider !== session.provider || release.cwd !== session.cwd || release.nativeId !== session.binding?.nativeId
    || !release.generation || release.generation !== session.binding?.generation || release.actionId !== session.exitConfirmedFor
    || (origin.sourceGeneration && release.generation !== origin.sourceGeneration)
    || (origin.sourceActionId && release.actionId !== origin.sourceActionId)
    || !(Date.parse(release.createdAt) <= Date.parse(prior.updated_at) && Date.parse(prior.updated_at) <= Date.parse(release.updatedAt))
    || release.descendants !== 'runtime-cleanup' || release.processes.some(p => !['gone', 'reused'].includes(p.observed))
    || !release.turn || release.turn.state === 'unknown' || release.turn.state !== session.execution) return null;
  // This update and the rebinding share the caller's transaction. Neither is
  // visible if the new identity, provenance or history record fails to persist.
  db.prepare("UPDATE execution_sessions SET custody_state='released' WHERE id=?").run(execId);
  return prior.agent_id;
}

export function unresolvedManagedIdentities(db: DatabaseSync, sessions: readonly ManagedSession[]): string[] {
  return sessions.filter(s => s.provider !== 'cursor' && checkIdentity(db, s, deterministicLegacyExecId(s.id)) === null).map(s => s.id);
}

function identityConflict(session: ManagedSession, candidateHandle: string): ShadowImportConflict {
  return { kind: 'identity_unresolved', legacySessionId: session.id, agentId: managedSessionAgentId(session), candidateHandle,
    detail: 'A program from this conversation may still be running. Check it in Unfinished programs before you try again.' };
}

function persistIdentity(db: DatabaseSync, session: ManagedSession, execId: string, record: PersistentAgent, repaired?: string): void {
  const key = EXEC_SNAPSHOT_KEY_PREFIX + execId;
  const old = db.prepare('SELECT value FROM metadata WHERE key=?').get(key) as { value: string } | undefined;
  const withdrawn = db.prepare('SELECT value FROM metadata WHERE key=?').get('withdrawn_session:' + session.id) as { value: string } | undefined;
  const insert = db.prepare('INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO NOTHING');
  // Incremental saves in older builds could have fixed the foreign key alone.
  // A matching frozen identity is still evidence of the old importer.
  if (!repaired && secondary(session) && old && JSON.parse(old.value).agentId === canonicalManagedAgentId(session.id)) {
    repaired = canonicalManagedAgentId(session.id);
  }
  if (repaired) {
    insert.run('shadow_repair:' + execId, JSON.stringify({ formerAgentId: repaired, agentId: record.id, updatedAt: record.updatedAt }));
    // Keep historical identities addressable. A surviving sibling still owns its agent.
    db.prepare(`UPDATE agents SET status='tombstoned', tombstoned_at=? WHERE id=?
      AND NOT EXISTS (SELECT 1 FROM execution_sessions WHERE agent_id=?)`).run(record.updatedAt, repaired, repaired);
  }
  if (secondary(session) && record.status === 'active') {
    db.prepare(`UPDATE agents SET preferred_provider=CASE WHEN status='tombstoned' THEN ? ELSE preferred_provider END,
      status='active', archived_at=NULL, tombstoned_at=NULL, updated_at=?
      WHERE id=? AND status='tombstoned'`).run(session.provider, record.updatedAt, record.id);
  }
  // A stale withdrawal marker alongside a live mapping is not a new incarnation.
  const previous = db.prepare('SELECT value FROM metadata WHERE key=?').get(SHADOW_SESSION_META_PREFIX + execId) as { value: string } | undefined;
  const stamp = previous && JSON.parse(previous.value);
  const recreated = (withdrawn && !previous) || (stamp?.legacySessionId === session.id && stamp.sourceCreatedAt
    && session.createdAt && stamp.sourceCreatedAt !== session.createdAt);
  if (old && !recreated && !repaired && JSON.parse(old.value).agentId === record.id) return;
  if (old) insert.run('exec_snapshot_history:' + execId + ':' + sha256Hex(old.value), old.value);
  db.prepare('INSERT INTO metadata(key,value) VALUES(?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value')
    .run(key, JSON.stringify(captureAgentIdentitySnapshot(record)));
}

export function deterministicLegacyExecId(sessionId: string): string {
  return deterministicId('exec', sessionId);
}

function sortedUniqueStrings(items: readonly string[] | undefined): string[] | undefined {
  if (!items || items.length === 0) return undefined;
  return [...new Set(items)].sort((a, b) => a.localeCompare(b));
}

export function canonicalRoleDefaultsForDigest(d: AgentRoleDefaults): string {
  return JSON.stringify({
    role: d.role,
    policy: d.policy,
    access: d.access ?? null,
    network: d.network ?? 'off',
    approvals: d.approvals ?? null,
    domains: sortedUniqueStrings(d.domains) ?? null,
    tools: sortedUniqueStrings(d.tools) ?? null,
    grants: sortedUniqueStrings(d.grants) ?? null,
    mcp: sortedUniqueStrings(d.mcp) ?? null,
    mcpRead: sortedUniqueStrings(d.mcpRead) ?? null,
    model: d.model ?? null,
    effort: d.effort ?? null,
  });
}

export interface ShadowSessionFreshnessStamp {
  readonly sourceUpdatedAt: string;
  readonly sourceDigest: string;
}

/**
 * Computes a deterministic freshness digest over a live JSON `ManagedSession`'s projected identity
 * and configuration fields (title, hue, role, model, effort, policy, access, network, approvals,
 * domains, tools, grants, mcp, mcpRead, archivedAt) so `projectManagedSessionFromRegistry` can
 * detect stale SQLite rows immediately without DDL changes.
 */
export function computeManagedSessionSourceDigest(
  session: ManagedSession,
  hint?: LegacyTeamParticipantHint,
): string {
  const roleDefaults = projectLegacyRoleDefaults(session, hint);
  return sha256Hex(
    JSON.stringify({
      title: session.title ?? '',
      hue: hueForSession(session, hint),
      roleDefaults: canonicalRoleDefaultsForDigest(roleDefaults),
      archivedAt: session.archivedAt ?? null,
    }),
  );
}

export function projectLegacyRoleDefaults(session: ManagedSession, hint?: LegacyTeamParticipantHint): AgentRoleDefaults {
  const role = resolveShadowRole(session, hint);
  const domains = sortedUniqueStrings(session.config?.domains);
  const tools = sortedUniqueStrings(session.config?.tools) as Array<'node' | 'git'> | undefined;
  const grants = sortedUniqueStrings(session.config?.grants);
  const mcp = sortedUniqueStrings(session.config?.mcp);
  const mcpRead = sortedUniqueStrings(session.config?.mcpRead);
  return AgentRoleDefaultsSchema.parse({
    role,
    policy: session.config?.policy === 'workspace' ? 'workspace' : 'review',
    ...(session.config?.access ? { access: session.config.access } : {}),
    network: session.config?.network ?? 'off',
    ...(session.config?.approvals ? { approvals: session.config.approvals } : {}),
    ...(domains ? { domains } : {}),
    ...(tools ? { tools } : {}),
    ...(grants ? { grants } : {}),
    ...(mcp ? { mcp } : {}),
    ...(mcpRead ? { mcpRead } : {}),
    ...(session.config?.model ? { model: session.config.model } : {}),
    ...(session.config?.effort ? { effort: session.config.effort } : {}),
  });
}

export function projectLegacySessionIdentity(
  session: ManagedSession,
  hint?: LegacyTeamParticipantHint,
  resolvedHandle?: string,
): ProjectedLegacyAgentIdentity | undefined {
  if (!isAllowedProvider(session.provider)) return undefined;
  const agentId = managedSessionAgentId(session);
  const execId = deterministicLegacyExecId(session.id);
  const candidateHandle = sanitizeHandleBase(hint?.handle ?? session.title ?? session.id, session.id);
  const effectiveHandle = resolvedHandle ?? candidateHandle;
  const roleDefaults = projectLegacyRoleDefaults(session, hint);
  const hue = hueForSession(session, hint);
  const scrubbedTitle = scrubText(session.title?.trim()) || effectiveHandle;
  const displayName = scrubbedTitle.slice(0, 80);
  return {
    agentId,
    execId,
    legacySessionId: session.id,
    candidateHandle,
    displayName,
    hue,
    role: roleDefaults.role,
    roleDefaults,
    trustTier: mapTrustTier(session),
    status: session.archivedAt ? 'archived' : 'active',
    provider: session.provider,
    ...(hint?.teamId ? { teamId: hint.teamId } : {}),
  };
}

interface CandidateDuplicateInput {
  readonly agentId: string;
  readonly handle: string;
  readonly candidateHandle: string;
  readonly displayName: string;
  readonly normalizedName: string;
  readonly legacySessionId: string;
  readonly provider: AllowedBackend;
  readonly providerNativeId?: string;
  readonly projectId?: string;
  readonly role: AgentRoleKind;
  readonly teamId?: string;
}

function normalizeDisplayNameForDuplicates(displayName: string): string {
  return redactSecrets(displayName)
    .replace(/\[redacted[^\]]*\]/gi, '')
    .trim()
    .toLowerCase()
    .replace(/\s+/g, ' ');
}

function detectCandidateDuplicates(records: readonly CandidateDuplicateInput[]): ShadowImportCandidateDuplicate[] {
  if (records.length < 2) return [];
  const parent = records.map((_, i) => i);
  const find = (x: number): number => {
    let cur = x;
    while (parent[cur] !== cur) {
      parent[cur] = parent[parent[cur]!]!;
      cur = parent[cur]!;
    }
    return cur;
  };
  const union = (a: number, b: number): void => {
    const ra = find(a);
    const rb = find(b);
    if (ra !== rb) parent[rb] = ra;
  };

  const edgeReasons = new Map<string, Set<CandidateDuplicateReason>>();
  const recordEdge = (a: number, b: number, reason: CandidateDuplicateReason): void => {
    if (records[a]!.agentId === records[b]!.agentId) return;
    union(a, b);
    const lo = Math.min(a, b);
    const hi = Math.max(a, b);
    const k = `${lo}:${hi}`;
    const set = edgeReasons.get(k) ?? new Set<CandidateDuplicateReason>();
    set.add(reason);
    edgeReasons.set(k, set);
  };

  const linkBucket = (buckets: Map<string, number[]>, reason: CandidateDuplicateReason): void => {
    for (const idxs of buckets.values()) {
      if (idxs.length < 2) continue;
      for (let i = 1; i < idxs.length; i += 1) {
        recordEdge(idxs[0]!, idxs[i]!, reason);
      }
    }
  };

  const byCandidateHandle = new Map<string, number[]>();
  const byNormalizedName = new Map<string, number[]>();
  const byProviderNativeId = new Map<string, number[]>();

  records.forEach((rec, idx) => {
    if (rec.candidateHandle) {
      const list = byCandidateHandle.get(rec.candidateHandle) ?? [];
      list.push(idx);
      byCandidateHandle.set(rec.candidateHandle, list);
    }
    if (rec.normalizedName) {
      const list = byNormalizedName.get(rec.normalizedName) ?? [];
      list.push(idx);
      byNormalizedName.set(rec.normalizedName, list);
    }
    if (rec.providerNativeId) {
      const key = `${rec.provider}:${rec.providerNativeId}`;
      const list = byProviderNativeId.get(key) ?? [];
      list.push(idx);
      byProviderNativeId.set(key, list);
    }
  });

  linkBucket(byCandidateHandle, 'same_candidate_handle');
  linkBucket(byNormalizedName, 'same_normalized_name');
  linkBucket(byProviderNativeId, 'same_provider_native_id');

  const components = new Map<number, number[]>();
  records.forEach((_, idx) => {
    const root = find(idx);
    const list = components.get(root) ?? [];
    list.push(idx);
    components.set(root, list);
  });

  const result: ShadowImportCandidateDuplicate[] = [];
  for (const idxs of components.values()) {
    const distinctAgentIds = new Set(idxs.map((i) => records[i]!.agentId));
    if (distinctAgentIds.size < 2) continue;
    const reasons = new Set<CandidateDuplicateReason>();
    for (const [edgeKey, edgeSet] of edgeReasons.entries()) {
      const a = Number(edgeKey.split(':')[0]);
      if (find(a) === find(idxs[0]!)) {
        for (const r of edgeSet) reasons.add(r);
      }
    }
    const members: CandidateDuplicateMember[] = idxs
      .map((i) => {
        const r = records[i]!;
        return {
          agentId: r.agentId,
          handle: r.handle,
          displayName: redactSecrets(r.displayName),
          legacySessionId: r.legacySessionId,
          provider: r.provider,
          ...(r.projectId ? { projectId: r.projectId } : {}),
          role: r.role,
          ...(r.teamId ? { teamId: r.teamId } : {}),
        };
      })
      .sort((a, b) => a.agentId.localeCompare(b.agentId) || a.legacySessionId.localeCompare(b.legacySessionId));

    const sortedReasons = [...reasons].sort((a, b) => a.localeCompare(b));
    const key = deterministicId('dup', members.map((m) => m.agentId).join(','));
    const handlesDesc = members.map((m) => `${m.handle} (${m.provider})`).join(', ');
    result.push({
      key,
      reasons: sortedReasons,
      members,
      detail: redactSecrets(`Candidate duplicate agents [${handlesDesc}] matched by ${sortedReasons.join(', ')}; kept separate (not auto-merged)`),
      autoMerged: false,
    });
  }

  return result.sort((a, b) => a.key.localeCompare(b.key));
}

function parsesAsJson(buf: Buffer): boolean {
  try {
    const parsed = JSON.parse(buf.toString('utf8')) as unknown;
    return parsed !== null && typeof parsed === 'object';
  } catch {
    return false;
  }
}

function writeFileAtomicFsync(targetPath: string, bytes: Buffer, options: { exclusive?: boolean } = {}): void {
  fs.mkdirSync(path.dirname(targetPath), { recursive: true });
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomBytes(4).toString('hex')}`;
  try {
    const fd = fs.openSync(tmpPath, 'wx');
    try {
      fs.writeFileSync(fd, bytes);
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    if (options.exclusive) {
      try {
        fs.linkSync(tmpPath, targetPath);
        fs.rmSync(tmpPath, { force: true });
        return;
      } catch (error) {
        const code = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined;
        if (code === 'EEXIST') {
          fs.rmSync(tmpPath, { force: true });
          return;
        }
      }
    }
    fs.renameSync(tmpPath, targetPath);
  } catch (error) {
    fs.rmSync(tmpPath, { force: true });
    throw error;
  }
}

function pruneRecoveryBackups(sourceFile: string, keepFile?: string, maxKeep = MAX_RECOVERY_BACKUPS): void {
  const dir = path.dirname(sourceFile);
  const base = path.basename(sourceFile);
  const keepName = keepFile ? path.basename(keepFile) : '';
  const escaped = base.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^${escaped}\\.pre-sqlite\\.[a-f0-9]{8}\\.bak$`);
  let entries: string[];
  try {
    entries = fs.readdirSync(dir).filter((f) => pattern.test(f));
  } catch {
    return;
  }
  const keepLimit = Math.max(0, Math.floor(maxKeep));
  if (entries.length <= keepLimit) return;
  if (keepLimit === 0) {
    for (const name of entries) {
      try { fs.rmSync(path.join(dir, name), { force: true }); } catch { /* best-effort prune */ }
    }
    return;
  }
  const withMtime = entries.map((name) => {
    const full = path.join(dir, name);
    let mtimeMs = 0;
    try { mtimeMs = fs.statSync(full).mtimeMs; } catch { /* ignore */ }
    return { name, full, mtimeMs, keep: keepName !== '' && name === keepName };
  });
  // Always keep `keepName`, then newest remaining recovery backups up to keepLimit.
  withMtime.sort((a, b) => (a.keep !== b.keep ? (a.keep ? -1 : 1) : b.mtimeMs - a.mtimeMs || b.name.localeCompare(a.name)));
  for (const stale of withMtime.slice(keepLimit)) {
    try { fs.rmSync(stale.full, { force: true }); } catch { /* best-effort prune */ }
  }
}

function pruneRecoveryBackupsIfPrimaryValid(sourceFile: string): void {
  const primaryBak = `${sourceFile}.pre-sqlite.bak`;
  try {
    if (!fs.existsSync(primaryBak)) return;
    if (parsesAsJson(fs.readFileSync(primaryBak))) {
      pruneRecoveryBackups(sourceFile, undefined, 0);
    }
  } catch {
    // Best-effort cleanup only; never fail import/skip.
  }
}

function verifyOrCreateAtomicBackup(
  sourceFile: string,
  sourceBytes: Buffer,
  sourceSha256: string,
): BackupVerificationRecord {
  const primaryBak = `${sourceFile}.pre-sqlite.bak`;
  if (!fs.existsSync(primaryBak)) {
    writeFileAtomicFsync(primaryBak, sourceBytes, { exclusive: true });
    const writtenBytes = fs.readFileSync(primaryBak);
    if (parsesAsJson(writtenBytes)) {
      pruneRecoveryBackups(sourceFile, undefined, 0);
    }
    return {
      sourceFile: path.basename(sourceFile),
      sourceSha256,
      backupPath: primaryBak,
      backupSha256: sha256Buffer(writtenBytes),
      status: 'created',
      primaryBackupCorrupt: false,
    };
  }

  const existingBytes = fs.readFileSync(primaryBak);
  const existingSha = sha256Buffer(existingBytes);
  const existingValid = parsesAsJson(existingBytes);

  // Single-backup rule: keep one valid pre-SQLite backup per store (before first import only),
  // even when the live JSON file has changed since the first import; prune any leftover rotated backups.
  if (existingValid) {
    pruneRecoveryBackups(sourceFile, undefined, 0);
    return {
      sourceFile: path.basename(sourceFile),
      sourceSha256,
      backupPath: primaryBak,
      backupSha256: existingSha,
      status: 'verified_existing',
      primaryBackupCorrupt: false,
    };
  }

  // Primary .pre-sqlite.bak is corrupt/truncated: write a deduplicated content-addressed recovery backup
  // without destroying the primary file, capped to MAX_RECOVERY_BACKUPS per store.
  const versionedBak = `${sourceFile}.pre-sqlite.${sourceSha256.slice(0, 8)}.bak`;
  let needWrite = true;
  if (fs.existsSync(versionedBak)) {
    const vBytes = fs.readFileSync(versionedBak);
    if (parsesAsJson(vBytes) && sha256Buffer(vBytes) === sourceSha256) {
      needWrite = false;
    }
  }
  if (needWrite) {
    writeFileAtomicFsync(versionedBak, sourceBytes, { exclusive: false });
  }
  pruneRecoveryBackups(sourceFile, versionedBak);
  const verifiedBytes = fs.readFileSync(versionedBak);
  return {
    sourceFile: path.basename(sourceFile),
    sourceSha256,
    backupPath: versionedBak,
    backupSha256: sha256Buffer(verifiedBytes),
    status: 'recovered_corrupt_primary',
    primaryBackupCorrupt: true,
    priorPrimaryBackupSha256: existingSha,
  };
}

function readLegacyStateFile(dataDir: string, preloaded?: Buffer | null): LegacyStatePayload {
  const filePath = path.join(dataDir, 'orchestration', 'state.json');
  if (preloaded === null || (preloaded === undefined && !fs.existsSync(filePath))) {
    return { sessions: [], bytes: Buffer.alloc(0), sha256: sha256Hex(''), filePath, exists: false };
  }
  const bytes = preloaded ?? fs.readFileSync(filePath);
  const parsed = JSON.parse(bytes.toString('utf8')) as { managed?: { sessions?: unknown } };
  const sessions = Array.isArray(parsed?.managed?.sessions)
    ? parsed.managed.sessions.filter((s): s is ManagedSession => Boolean(s) && typeof s === 'object' && typeof (s as ManagedSession).id === 'string')
    : [];
  return { sessions: primarySessionsFirst(sessions), bytes, sha256: sha256Buffer(bytes), filePath, exists: true };
}

function hashTeamHintsMap(hints: ReadonlyMap<string, LegacyTeamParticipantHint>): string {
  const entries = [...hints.entries()]
    .sort(([a], [b]) => a.localeCompare(b))
    .map(([sessionId, h]) => [
      sessionId,
      h.teamId,
      h.participantId,
      h.handle ?? null,
      h.role ?? null,
      h.color ?? null,
    ]);
  return sha256Hex(JSON.stringify(entries));
}

function extractTeamHintsFromTeamsArray(teams: unknown): Map<string, LegacyTeamParticipantHint> {
  const bySessionId = new Map<string, LegacyTeamParticipantHint>();
  if (!Array.isArray(teams)) return bySessionId;
  for (const rawTeam of teams) {
    const team = rawTeam as {
      id?: unknown;
      participants?: Array<{
        id?: unknown;
        handle?: unknown;
        role?: unknown;
        sessionId?: unknown;
        color?: unknown;
      }>;
    };
    if (!team || typeof team.id !== 'string' || !Array.isArray(team.participants)) continue;
    for (const p of team.participants) {
      if (!p || typeof p.sessionId !== 'string' || typeof p.id !== 'string') continue;
      bySessionId.set(p.sessionId, {
        participantId: p.id,
        teamId: team.id,
        ...(typeof p.handle === 'string' ? { handle: p.handle } : {}),
        ...(typeof p.role === 'string' ? { role: p.role } : {}),
        ...(typeof p.color === 'number' ? { color: p.color } : {}),
      });
    }
  }
  return bySessionId;
}

/**
 * Returns true when SQLite room storage is active/authoritative in `metadata` (`rooms_sqlite_authoritative`
 * or `rooms_store:initialized = '1'`), meaning shadow import must read team hints from SQLite rather than
 * parsing `rooms/rooms.json` from disk.
 */
export function isSqliteRoomsAuthoritative(rawDb: DatabaseSync): boolean {
  const authRow = rawDb
    .prepare('SELECT value FROM metadata WHERE key = ?')
    .get('rooms_sqlite_authoritative') as { value?: string } | undefined;
  if (typeof authRow?.value === 'string' && authRow.value.trim().length > 0) {
    const trimmed = authRow.value.trim();
    if (trimmed === '1' || trimmed === 'true') return true;
    if (trimmed === '0' || trimmed === 'false') return false;
    try {
      const parsed = JSON.parse(trimmed) as { authoritative?: unknown; exportedToJsonAt?: unknown; active?: unknown };
      if (typeof parsed.exportedToJsonAt === 'string' && parsed.exportedToJsonAt.length > 0) {
        return false;
      }
      if (parsed.authoritative === false || parsed.active === false) {
        return false;
      }
      return true;
    } catch {
      return true;
    }
  }
  const initRow = rawDb
    .prepare('SELECT value FROM metadata WHERE key = ?')
    .get('rooms_store:initialized') as { value?: string } | undefined;
  return initRow?.value === '1';
}

/**
 * Reads team participant hints directly from SQLite `metadata` (`rooms_store:aux` / `rooms_store_aux`)
 * without touching `rooms/rooms.json` on disk.
 */
export function readSqliteTeamParticipantHints(rawDb: DatabaseSync): {
  readonly bySessionId: Map<string, LegacyTeamParticipantHint>;
  readonly sha256: string;
  readonly hasAux: boolean;
} {
  const row = (rawDb
    .prepare('SELECT value FROM metadata WHERE key = ?')
    .get('rooms_store:aux') as { value?: string } | undefined)
    ?? (rawDb
      .prepare('SELECT value FROM metadata WHERE key = ?')
      .get('rooms_store_aux') as { value?: string } | undefined);

  if (typeof row?.value === 'string' && row.value.length > 0) {
    try {
      const parsed = JSON.parse(row.value) as { teams?: unknown };
      const bySessionId = extractTeamHintsFromTeamsArray(parsed?.teams);
      return { bySessionId, sha256: hashTeamHintsMap(bySessionId), hasAux: true };
    } catch {
      // Fall through to empty map when aux JSON is unreadable; never touch rooms.json in SQLite mode.
    }
  }
  // Check whether room_shadow_meta exists so callers know SQLite room tables are initialized even with zero teams.
  const hasShadowMeta = Boolean(
    rawDb.prepare('SELECT 1 AS ok FROM room_shadow_meta LIMIT 1').get(),
  );
  const empty = new Map<string, LegacyTeamParticipantHint>();
  return { bySessionId: empty, sha256: hashTeamHintsMap(empty), hasAux: hasShadowMeta };
}

function readLegacyRoomsHints(dataDir: string, preloaded?: Buffer | null): LegacyRoomsHints {
  const filePath = path.join(dataDir, 'rooms', 'rooms.json');
  const bySessionId = new Map<string, LegacyTeamParticipantHint>();
  if (preloaded === null || (preloaded === undefined && !fs.existsSync(filePath))) {
    return { bySessionId, bytes: Buffer.alloc(0), sha256: sha256Hex(''), filePath, exists: false };
  }
  const bytes = preloaded ?? fs.readFileSync(filePath);
  const parsed = JSON.parse(bytes.toString('utf8')) as { teams?: unknown };
  const extracted = extractTeamHintsFromTeamsArray(parsed?.teams);
  return { bySessionId: extracted, bytes, sha256: sha256Buffer(bytes), filePath, exists: true };
}

function resolveRoomsHints(
  rawDb: DatabaseSync,
  dataDir: string,
  options?: {
    readonly teamHints?: ReadonlyMap<string, LegacyTeamParticipantHint>;
    readonly preloadedRoomsBytes?: Buffer | null;
  },
): LegacyRoomsHints {
  const filePath = path.join(dataDir, 'rooms', 'rooms.json');
  if (options?.teamHints !== undefined) {
    const bySessionId = new Map<string, LegacyTeamParticipantHint>(options.teamHints);
    return {
      bySessionId,
      bytes: Buffer.alloc(0),
      sha256: hashTeamHintsMap(bySessionId),
      filePath,
      exists: false,
    };
  }
  if (isSqliteRoomsAuthoritative(rawDb)) {
    const sqliteHints = readSqliteTeamParticipantHints(rawDb);
    return {
      bySessionId: sqliteHints.bySessionId,
      bytes: Buffer.alloc(0),
      sha256: sqliteHints.sha256,
      filePath,
      exists: false,
    };
  }
  return readLegacyRoomsHints(dataDir, options?.preloadedRoomsBytes);
}

export function readLegacyTeamParticipantHints(
  dataDir: string,
  latticeDb?: LatticeDb,
): ReadonlyMap<string, LegacyTeamParticipantHint> {
  if (latticeDb && isSqliteRoomsAuthoritative(latticeDb.rawDb)) {
    return readSqliteTeamParticipantHints(latticeDb.rawDb).bySessionId;
  }
  return readLegacyRoomsHints(dataDir).bySessionId;
}

function readLegacyCustodyInfo(dataDir: string, preloaded?: Buffer | null): LegacyCustodyInfo {
  const filePath = path.join(dataDir, 'orchestration', 'custody.json');
  const bySessionId = new Map<string, CustodyRecord>();
  if (preloaded === null || (preloaded === undefined && !fs.existsSync(filePath))) {
    return { bySessionId, sha256: sha256Hex(''), corrupt: false };
  }
  try {
    const bytes = preloaded ?? fs.readFileSync(filePath);
    const sha = sha256Buffer(bytes);
    const parsed = JSON.parse(bytes.toString('utf8')) as { version?: unknown; records?: unknown };
    if (!parsed || typeof parsed !== 'object' || parsed.version !== 1 || !Array.isArray(parsed.records)) {
      return { bySessionId, sha256: sha, corrupt: true };
    }
    for (const rawRec of parsed.records) {
      if (!rawRec || typeof rawRec !== 'object') continue;
      const rec = rawRec as Partial<CustodyRecord>;
      if (typeof rec.sessionId !== 'string' || typeof rec.state !== 'string') continue;
      const existing = bySessionId.get(rec.sessionId);
      const revNew = typeof rec.revision === 'number' ? rec.revision : 0;
      const revOld = typeof existing?.revision === 'number' ? existing.revision : -1;
      if (!existing || revNew >= revOld) {
        bySessionId.set(rec.sessionId, rec as CustodyRecord);
      }
    }
    return { bySessionId, sha256: sha, corrupt: false };
  } catch {
    return { bySessionId, sha256: sha256Hex(''), corrupt: true };
  }
}

function ensureLocalExecutionHost(db: DatabaseSync, nowIso: string): string {
  const hostId = 'host_local';
  const capabilities = ExecutionHostCapabilitiesSchema.parse({
    protocolVersion: 1,
    platform: process.platform === 'win32' || process.platform === 'darwin' ? process.platform : 'linux',
    providers: [...ALLOWED_BACKENDS],
    supportsWorktrees: true,
    supportsJobCustody: process.platform === 'win32',
    allowedRoots: ['local'],
  });
  db.prepare(`
    INSERT INTO execution_hosts (id, name, transport, endpoint, status, capabilities_json, last_seen_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET
      status = excluded.status,
      capabilities_json = excluded.capabilities_json,
      last_seen_at = excluded.last_seen_at,
      updated_at = excluded.updated_at
  `).run(
    hostId,
    'local-host',
    process.platform === 'win32' ? 'local_pipe' : 'local_uds',
    'local://lattice-host',
    'online',
    JSON.stringify(capabilities),
    nowIso,
    nowIso,
    nowIso,
  );
  return hostId;
}

function sanitizeCursorPayload(session: ManagedSession): string {
  return JSON.stringify({
    legacySessionId: session.id,
    key: redactSecrets(session.key),
    title: scrubText(session.title),
    projectId: session.projectId ?? null,
    execution: session.execution,
    createdAt: session.createdAt,
    updatedAt: session.updatedAt,
    archivedAt: session.archivedAt ?? null,
    nativeId: session.binding?.nativeId ?? null,
    error: session.error ? scrubText(session.error) : null,
  });
}

function normalizedProjectId(projectId?: string): string | null {
  if (!projectId) return null;
  if (/^proj_[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(projectId)) return projectId;
  return deterministicId('proj', projectId);
}

function buildPersonaFromSession(session: ManagedSession): string {
  const parts: string[] = [];
  if (session.context?.text) {
    parts.push(scrubText(session.context.text));
  }
  if (session.error) {
    parts.push(`last_error: ${scrubText(session.error)}`);
  }
  const combined = parts.join('\n').trim();
  return combined.slice(0, 32_000);
}

function isSessionInFlight(session: ManagedSession, custody: LegacyCustodyInfo): boolean {
  if (custody.corrupt) return true;
  if (IN_FLIGHT_EXECUTION.has(session.execution)) return true;
  const rec = custody.bySessionId.get(session.id);
  if (rec && !SETTLED_CUSTODY.has(rec.state)) return true;
  return false;
}

class ShadowImportDeferredError extends Error {
  constructor() {
    super('Shadow import deferred: exceeded time budget');
    this.name = 'ShadowImportDeferredError';
  }
}

interface StoredReceiptDetails {
  readonly backupSha256?: string | null;
  readonly sqliteAuthoritative?: boolean;
  readonly stateBackup?: BackupVerificationRecord;
  readonly roomsBackup?: BackupVerificationRecord;
  readonly summary?: {
    readonly importedAgents?: number;
    readonly importedSessions?: number;
    readonly quarantinedCursor?: number;
    readonly inFlightUncertain?: number;
    readonly conflicts?: readonly ShadowImportConflict[];
    readonly candidateDuplicates?: readonly ShadowImportCandidateDuplicate[];
  };
}

/**
 * Idempotently shadow-imports legacy JSON managed state (`state.json`, `custody.json`, and optional `rooms.json`)
 * into `LatticeDb` inside one `BEGIN IMMEDIATE` transaction without modifying legacy JSON files.
 *
 * - Skips unchanged receipts FIRST (zero backup writes, zero DB write tx) unless `options.force === true`.
 * - Creates at most one pre-SQLite backup per store before the first import (keeps valid primary `.pre-sqlite.bak`;
 *   only writes bounded recovery backups capped to `MAX_RECOVERY_BACKUPS = 2` if primary is corrupt).
 * - Honors optional `budgetMs` time bound, rolling back cleanly with `status: 'deferred'` if exceeded.
 */
export function importLegacyManagedState(latticeDb: LatticeDb, options: ShadowImportOptions = {}): ShadowImportSummary {
  const dataDir = options.dataDir ?? latticeDb.dataDir;
  const now = options.now ?? (() => new Date());
  const nowIso = now().toISOString();
  const clockMs = options.nowMs ?? (() => Date.now());
  const startedAtMs = clockMs();
  const overBudget = (): boolean => options.budgetMs !== undefined && (clockMs() - startedAtMs) >= options.budgetMs;

  const legacyState = readLegacyStateFile(dataDir, options.preloaded?.stateBytes);
  const roomsHints = resolveRoomsHints(latticeDb.rawDb, dataDir, {
    teamHints: options.teamHints,
    preloadedRoomsBytes: options.preloaded?.roomsBytes,
  });
  const custodyInfo = readLegacyCustodyInfo(dataDir, options.preloaded?.custodyBytes);

  const receiptId = deterministicId('rcpt', `identity-v2:${legacyState.sha256}:${roomsHints.sha256}:${custodyInfo.sha256}`);

  const deferredSummary = (): ShadowImportSummary => ({
    status: 'deferred',
    receiptId,
    sourceSha256: legacyState.sha256,
    custodySha256: custodyInfo.sha256,
    custodyCorrupt: custodyInfo.corrupt,
    importedAgents: 0,
    importedSessions: 0,
    quarantinedCursor: 0,
    inFlightUncertain: 0,
    conflicts: [],
    candidateDuplicates: [],
  });

  const authMetaRow = latticeDb.rawDb.prepare('SELECT value FROM metadata WHERE key = ?').get(SQLITE_AUTHORITATIVE_EXECUTION_META_KEY) as { value?: string } | undefined;
  const preserveSqliteCustody = Boolean(options.sqliteAuthoritative) || authMetaRow?.value === 'true';

  // Skip unchanged receipts FIRST — before touching any .bak file or opening a write transaction.
  if (!options.force) {
    const latestReceipt = latticeDb.rawDb
      .prepare("SELECT id, status, details_json FROM import_receipts WHERE source_kind = 'legacy_managed_state' ORDER BY imported_at DESC, rowid DESC LIMIT 1")
      .get() as { id: string; status: string; details_json: string } | undefined;
    const unchanged = Boolean(
      latestReceipt
      && latestReceipt.id === receiptId
      && (latestReceipt.status === 'completed' || (!legacyState.exists && latestReceipt.status === 'skipped')),
    );
    if (unchanged && latestReceipt) {
      let parsed: StoredReceiptDetails = {};
      try {
        parsed = JSON.parse(latestReceipt.details_json) as StoredReceiptDetails;
      } catch {
        parsed = {};
      }
      if ((parsed.sqliteAuthoritative ?? false) === preserveSqliteCustody
        && !parsed.summary?.conflicts?.some(c => c.kind === 'identity_unresolved')) {
        if (legacyState.exists) pruneRecoveryBackupsIfPrimaryValid(legacyState.filePath);
        if (roomsHints.exists) pruneRecoveryBackupsIfPrimaryValid(roomsHints.filePath);
        return {
          status: 'skipped',
          receiptId,
          sourceSha256: legacyState.sha256,
          backupSha256: parsed.stateBackup?.backupSha256 ?? parsed.backupSha256 ?? undefined,
          stateBackupPath: parsed.stateBackup?.backupPath,
          roomsBackupPath: parsed.roomsBackup?.backupPath,
          ...(parsed.stateBackup ? { stateBackup: parsed.stateBackup } : {}),
          ...(parsed.roomsBackup ? { roomsBackup: parsed.roomsBackup } : {}),
          custodySha256: custodyInfo.sha256,
          custodyCorrupt: custodyInfo.corrupt,
          importedAgents: parsed.summary?.importedAgents ?? 0,
          importedSessions: parsed.summary?.importedSessions ?? 0,
          quarantinedCursor: parsed.summary?.quarantinedCursor ?? 0,
          inFlightUncertain: parsed.summary?.inFlightUncertain ?? 0,
          conflicts: parsed.summary?.conflicts ?? [],
          candidateDuplicates: parsed.summary?.candidateDuplicates ?? [],
        };
      }
    }
  }

  if (overBudget()) {
    return deferredSummary();
  }

  const stateBackup = legacyState.exists
    ? verifyOrCreateAtomicBackup(legacyState.filePath, legacyState.bytes, legacyState.sha256)
    : undefined;
  const roomsBackup = roomsHints.exists
    ? verifyOrCreateAtomicBackup(roomsHints.filePath, roomsHints.bytes, roomsHints.sha256)
    : undefined;

  if (overBudget()) {
    return deferredSummary();
  }

  if (!legacyState.exists) {
    latticeDb.transaction((db) => {
      const details = {
        sourceSha256: legacyState.sha256,
        backupSha256: stateBackup?.backupSha256 ?? null,
        stateBackup,
        roomsBackup,
        custodySha256: custodyInfo.sha256,
        custodyCorrupt: custodyInfo.corrupt,
        summary: { importedAgents: 0, importedSessions: 0, quarantinedCursor: 0, inFlightUncertain: 0, conflicts: [], candidateDuplicateCount: 0, candidateDuplicates: [] },
      };
      options.onBeforeCommit?.();
      db.prepare(`
        INSERT INTO import_receipts (id, source_kind, source_path, source_sha256, imported_count, status, details_json, imported_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          imported_count = excluded.imported_count,
          status = excluded.status,
          details_json = excluded.details_json,
          imported_at = excluded.imported_at
      `).run(receiptId, 'legacy_managed_state', 'orchestration/state.json', legacyState.sha256, 0, 'skipped', JSON.stringify(details), nowIso);
    });
    return {
      status: 'skipped',
      receiptId,
      sourceSha256: legacyState.sha256,
      backupSha256: stateBackup?.backupSha256,
      stateBackupPath: stateBackup?.backupPath,
      roomsBackupPath: roomsBackup?.backupPath,
      stateBackup,
      roomsBackup,
      custodySha256: custodyInfo.sha256,
      custodyCorrupt: custodyInfo.corrupt,
      importedAgents: 0,
      importedSessions: 0,
      quarantinedCursor: 0,
      inFlightUncertain: 0,
      conflicts: [],
      candidateDuplicates: [],
    };
  }

  try {
    return latticeDb.transaction((db) => {
    const hostId = ensureLocalExecutionHost(db, nowIso);
    const existingHandleRows = db.prepare('SELECT id, handle, preferred_provider FROM agents').all() as Array<{ id: string; handle: string; preferred_provider: string }>;
    const handleByAgentId = new Map<string, string>(existingHandleRows.map((r) => [r.id, r.handle]));
    const providerByAgentId = new Map<string, string>(existingHandleRows.map((r) => [r.id, r.preferred_provider]));
    const usedHandles = new Set<string>(existingHandleRows.map((r) => r.handle));

    const conflicts: ShadowImportConflict[] = [];
    const upsertAgent = db.prepare(`
      INSERT INTO agents (
        id, handle, display_name, hue, persona, role_defaults_json, trust_tier, preferred_provider,
        preferred_account_id, preferred_host_id, status, config_version, created_at, updated_at, archived_at, tombstoned_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        display_name = excluded.display_name,
        hue = excluded.hue,
        persona = excluded.persona,
        role_defaults_json = excluded.role_defaults_json,
        trust_tier = excluded.trust_tier,
        preferred_provider = excluded.preferred_provider,
        tombstoned_at = NULL,
        status = excluded.status,
        config_version = excluded.config_version,
        updated_at = excluded.updated_at,
        archived_at = excluded.archived_at
    `);

    const authMeta = db.prepare('SELECT value FROM metadata WHERE key = ?').get(SQLITE_AUTHORITATIVE_EXECUTION_META_KEY) as { value?: string } | undefined;
    const preserveSqliteCustody = Boolean(options.sqliteAuthoritative) || authMeta?.value === 'true';

    const upsertSession = db.prepare(`
      INSERT INTO execution_sessions (
        id, agent_id, project_id, host_id, worktree_id, cwd, provider, provider_session_id,
        mode, access, fencing_epoch, custody_state, state, budget_cap_usd, agent_config_version,
        conversation_id, thread_id, context_scope_hash, created_at, updated_at, ended_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        agent_id = excluded.agent_id,
        project_id = excluded.project_id,
        cwd = excluded.cwd,
        provider = excluded.provider,
        provider_session_id = excluded.provider_session_id,
        access = excluded.access,
        custody_state = ${preserveSqliteCustody
          ? "CASE WHEN execution_sessions.custody_state IN ('reserved', 'owned', 'cleanup_pending', 'uncertain') THEN execution_sessions.custody_state ELSE excluded.custody_state END"
          : 'excluded.custody_state'},
        state = excluded.state,
        agent_config_version = excluded.agent_config_version,
        context_scope_hash = excluded.context_scope_hash,
        updated_at = excluded.updated_at,
        ended_at = excluded.ended_at
    `);

    const upsertMeta = db.prepare(`
      INSERT INTO metadata (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);

    const upsertCursor = db.prepare(`
      INSERT INTO legacy_cursor_records (id, source_session_id, provider_label, title, cwd, payload_json, quarantined_at)
      VALUES (?, ?, 'Cursor (removed)', ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        cwd = excluded.cwd,
        payload_json = excluded.payload_json,
        quarantined_at = excluded.quarantined_at
    `);

    let importedAgents = 0;
    let importedSessions = 0;
    let quarantinedCursor = 0;
    let inFlightUncertain = 0;
    const reconcileSessionIds: string[] = [];
    const seenAgentIdBySession = new Map<string, string>();
    const candidateInputs: CandidateDuplicateInput[] = [];

    for (const session of legacyState.sessions) {
      if (overBudget()) {
        throw new ShadowImportDeferredError();
      }
      if (session.provider === 'cursor') {
        const cursorId = deterministicId('cursor', session.id);
        const safeTitle = session.title ? scrubText(session.title) : null;
        upsertCursor.run(cursorId, session.id, safeTitle, session.cwd ?? null, sanitizeCursorPayload(session), nowIso);
        quarantinedCursor += 1;
        continue;
      }
      if (!isAllowedProvider(session.provider)) {
        continue;
      }

      const hint = roomsHints.bySessionId.get(session.id);
      const agentId = managedSessionAgentId(session);
      seenAgentIdBySession.set(agentId, session.id);
      const candidateHandle = sanitizeHandleBase(hint?.handle ?? session.title ?? session.id, session.id);

      const execId = deterministicLegacyExecId(session.id);
      const repaired = checkIdentity(db, session, execId);
      if (repaired === null) {
        conflicts.push(identityConflict(session, candidateHandle));
        reconcileSessionIds.push(execId);
        continue;
      }
      const preserveParent = secondary(session) && handleByAgentId.has(agentId);
      let handle = handleByAgentId.get(agentId);
      if (!handle) {
        if (usedHandles.has(candidateHandle)) {
          handle = disambiguateHandle(candidateHandle, session.id, usedHandles);
          conflicts.push({
            kind: 'duplicate_handle',
            legacySessionId: session.id,
            agentId,
            candidateHandle,
            resolvedHandle: handle,
            detail: `Handle "${candidateHandle}" collided; assigned "${handle}"`,
          });
        } else {
          handle = candidateHandle;
        }
        handleByAgentId.set(agentId, handle);
        usedHandles.add(handle);
      } else if (!preserveParent && handle !== candidateHandle && usedHandles.has(candidateHandle)) {
        conflicts.push({
          kind: 'duplicate_handle',
          legacySessionId: session.id,
          agentId,
          candidateHandle,
          resolvedHandle: handle,
          detail: `Handle "${candidateHandle}" collided; retained disambiguated "${handle}"`,
        });
      }

      const priorProvider = providerByAgentId.get(agentId);
      if (!preserveParent && priorProvider && priorProvider !== session.provider) {
        conflicts.push({
          kind: 'provider_conflict',
          legacySessionId: session.id,
          agentId,
          candidateHandle: handle,
          detail: `Agent "${agentId}" already bound to provider "${priorProvider}"; session "${session.id}" uses "${session.provider}"`,
        });
      } else if (!preserveParent) {
        providerByAgentId.set(agentId, session.provider);
      }

      const roleDefaults = projectLegacyRoleDefaults(session, hint);
      const role = roleDefaults.role;
      const hue = hueForSession(session, hint);

      const trustTier = mapTrustTier(session);
      const agentStatus = session.archivedAt ? 'archived' : 'active';
      const configVersion = Math.max(1, Number.isInteger(session.configVersion) ? session.configVersion : 1);
      const scrubbedTitle = scrubText(session.title?.trim()) || handle;
      const displayName = scrubbedTitle.slice(0, 80);
      const persona = buildPersonaFromSession(session);
      const createdAt = session.createdAt || nowIso;
      const updatedAt = session.updatedAt || createdAt;
      const archivedAt = session.archivedAt ?? null;

      if (!preserveParent) {
        upsertAgent.run(
          agentId,
          handle,
          displayName,
          hue,
          persona,
          JSON.stringify(roleDefaults),
          trustTier,
          session.provider,
          null,
          hostId,
          agentStatus,
          configVersion,
          createdAt,
          updatedAt,
          archivedAt,
          null,
        );
        importedAgents += 1;
      }

      candidateInputs.push({
        agentId,
        handle,
        candidateHandle,
        displayName,
        normalizedName: normalizeDisplayNameForDuplicates(displayName),
        legacySessionId: session.id,
        provider: session.provider,
        ...(session.binding?.nativeId?.trim() ? { providerNativeId: session.binding.nativeId.trim() } : {}),
        ...(session.projectId ? { projectId: session.projectId } : {}),
        role,
        ...(hint?.teamId ? { teamId: hint.teamId } : {}),
      });

      const inFlight = isSessionInFlight(session, custodyInfo);
      const custodyState: ExecutionCustodyState = inFlight ? 'uncertain' : session.execution === 'idle' ? 'idle' : 'released';
      const mappedState = mapExecutionState(session.execution);
      if (inFlight) {
        inFlightUncertain += 1;
        reconcileSessionIds.push(execId);
      }

      const rawHash = session.context?.submittedHash;
      const contextScopeHash = rawHash && /^[a-f0-9]{64}$/.test(rawHash) ? rawHash : sha256Hex(`legacy-context:${session.id}`);
      const endedAt = session.archivedAt ?? (mappedState === 'stopped' || mappedState === 'failed' ? updatedAt : null);

      upsertSession.run(
        execId,
        agentId,
        normalizedProjectId(session.projectId),
        hostId,
        null,
        session.cwd || 'unknown',
        session.provider,
        session.binding?.nativeId ?? null,
        'history_import',
        session.config?.policy === 'workspace' ? 'write' : 'read',
        0,
        custodyState,
        mappedState,
        null,
        configVersion,
        null,
        null,
        contextScopeHash,
        createdAt,
        updatedAt,
        endedAt,
      );

      // Persist canonical frozen AgentIdentitySnapshot under `exec_snapshot:<sessionId>` so
      // AgentRegistry.getSession() retains the exact personaHash even if the agent is later edited.
      const agentRecord: PersistentAgent = PersistentAgentSchema.parse({
        id: agentId,
        handle,
        displayName,
        hue,
        persona,
        roleDefaults,
        trustTier,
        preferredProvider: session.provider,
        preferredHostId: hostId,
        status: agentStatus,
        configVersion,
        createdAt,
        updatedAt,
        ...(archivedAt ? { archivedAt } : {}),
      });
      persistIdentity(db, session, execId, agentRecord, repaired);

      const sourceUpdatedAt = session.updatedAt || createdAt;
      const sourceDigest = computeManagedSessionSourceDigest(session, hint);
      upsertMeta.run(
        `${SHADOW_SESSION_META_PREFIX}${execId}`,
        JSON.stringify({
          legacySessionId: session.id,
          ...(session.agentId ? { agentId } : {}),
          ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
          reconcileRequired: inFlight,
          ...(inFlight ? { sourceActionId: session.activeAction, sourceGeneration: session.binding?.generation } : {}),
          role,
          hue,
          ...(hint ? { teamId: hint.teamId, participantId: hint.participantId } : {}),
          ...(archivedAt ? { archivedAt } : {}),
          sourceCreatedAt: session.createdAt,
          sourceUpdatedAt,
          sourceDigest,
        }),
      );
      importedSessions += 1;
    }

    const candidateDuplicates = detectCandidateDuplicates(candidateInputs);

    const details = {
      sourceSha256: legacyState.sha256,
      backupSha256: stateBackup?.backupSha256 ?? null,
      sqliteAuthoritative: preserveSqliteCustody,
      stateBackup,
      roomsBackup,
      custodySha256: custodyInfo.sha256,
      custodyCorrupt: custodyInfo.corrupt,
      summary: {
        importedAgents,
        importedSessions,
        quarantinedCursor,
        inFlightUncertain,
        reconcileSessionIds,
        conflicts: conflicts.map((c) => ({ ...c, detail: redactSecrets(c.detail) })),
        candidateDuplicateCount: candidateDuplicates.length,
        candidateDuplicates,
      },
      roomsSha256: roomsHints.sha256,
    };

    options.onBeforeCommit?.();

    db.prepare(`
      INSERT INTO import_receipts (id, source_kind, source_path, source_sha256, imported_count, status, details_json, imported_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        imported_count = excluded.imported_count,
        status = excluded.status,
        details_json = excluded.details_json,
        imported_at = excluded.imported_at
    `).run(
      receiptId,
      'legacy_managed_state',
      'orchestration/state.json',
      legacyState.sha256,
      importedSessions + quarantinedCursor,
      'completed',
      JSON.stringify(details),
      nowIso,
    );

    return {
      status: 'completed',
      receiptId,
      sourceSha256: legacyState.sha256,
      backupSha256: stateBackup?.backupSha256,
      stateBackupPath: stateBackup?.backupPath,
      roomsBackupPath: roomsBackup?.backupPath,
      stateBackup,
      roomsBackup,
      custodySha256: custodyInfo.sha256,
      custodyCorrupt: custodyInfo.corrupt,
      importedAgents,
      importedSessions,
      quarantinedCursor,
      inFlightUncertain,
      conflicts,
      candidateDuplicates,
    };
  });
  } catch (err) {
    if (err instanceof ShadowImportDeferredError) {
      return deferredSummary();
    }
    throw err;
  }
}

/** Reads any persisted resumable startup shadow-import cursor from SQLite `metadata`. */
export function readShadowImportCursor(latticeDb: LatticeDb): ShadowImportCursor | undefined {
  try {
    const row = latticeDb.rawDb
      .prepare('SELECT value FROM metadata WHERE key = ?')
      .get(SHADOW_IMPORT_CURSOR_META_KEY) as { value?: string } | undefined;
    if (!row?.value) return undefined;
    const parsed = JSON.parse(row.value) as Partial<ShadowImportCursor>;
    if (
      typeof parsed.receiptId !== 'string'
      || !parsed.receiptId
      || typeof parsed.nextIndex !== 'number'
      || !Number.isInteger(parsed.nextIndex)
      || parsed.nextIndex < 0
      || typeof parsed.totalSessions !== 'number'
      || !Number.isInteger(parsed.totalSessions)
      || parsed.totalSessions < 0
    ) {
      return undefined;
    }
    return {
      receiptId: parsed.receiptId,
      nextIndex: parsed.nextIndex,
      totalSessions: parsed.totalSessions,
      importedAgents: typeof parsed.importedAgents === 'number' ? parsed.importedAgents : 0,
      importedSessions: typeof parsed.importedSessions === 'number' ? parsed.importedSessions : 0,
      quarantinedCursor: typeof parsed.quarantinedCursor === 'number' ? parsed.quarantinedCursor : 0,
      inFlightUncertain: typeof parsed.inFlightUncertain === 'number' ? parsed.inFlightUncertain : 0,
      reconcileSessionIds: Array.isArray(parsed.reconcileSessionIds) ? parsed.reconcileSessionIds : [],
      conflicts: Array.isArray(parsed.conflicts) ? parsed.conflicts : [],
      startedAt: typeof parsed.startedAt === 'string' ? parsed.startedAt : new Date(0).toISOString(),
      updatedAt: typeof parsed.updatedAt === 'string' ? parsed.updatedAt : new Date(0).toISOString(),
    };
  } catch {
    return undefined;
  }
}

/**
 * Resumable chunked startup shadow import:
 * - Commits small slices (`sliceSessions = 25`, `sliceBudgetMs = 25`) inside short transactions and persists
 *   progress under `metadata['shadow_import:cursor']` so restarts resume cleanly without losing work.
 * - On the final slice, computes candidate duplicates across all sessions, writes the completed `import_receipts`
 *   row, and clears `shadow_import:cursor`.
 */
export function importLegacyManagedStateChunk(
  latticeDb: LatticeDb,
  options: ShadowImportChunkOptions = {},
): ShadowImportChunkResult {
  const dataDir = options.dataDir ?? latticeDb.dataDir;
  const now = options.now ?? (() => new Date());
  const nowIso = now().toISOString();
  const clockMs = options.nowMs ?? (() => Date.now());
  const sliceSessions = Math.max(1, Math.floor(options.sliceSessions ?? 25));
  const sliceBudgetMs = Math.max(1, Math.floor(options.sliceBudgetMs ?? 25));

  const legacyState = readLegacyStateFile(dataDir, options.preloaded?.stateBytes);
  const roomsHints = resolveRoomsHints(latticeDb.rawDb, dataDir, {
    teamHints: options.teamHints,
    preloadedRoomsBytes: options.preloaded?.roomsBytes,
  });
  const custodyInfo = readLegacyCustodyInfo(dataDir, options.preloaded?.custodyBytes);
  const receiptId = deterministicId('rcpt', `identity-v2:${legacyState.sha256}:${roomsHints.sha256}:${custodyInfo.sha256}`);
  const totalSessions = legacyState.sessions.length;

  const authMetaRow = latticeDb.rawDb
    .prepare('SELECT value FROM metadata WHERE key = ?')
    .get(SQLITE_AUTHORITATIVE_EXECUTION_META_KEY) as { value?: string } | undefined;
  const preserveSqliteCustody = Boolean(options.sqliteAuthoritative) || authMetaRow?.value === 'true';

  if (!options.force) {
    const latestReceipt = latticeDb.rawDb
      .prepare("SELECT id, status, details_json FROM import_receipts WHERE source_kind = 'legacy_managed_state' ORDER BY imported_at DESC, rowid DESC LIMIT 1")
      .get() as { id: string; status: string; details_json: string } | undefined;
    const unchanged = Boolean(
      latestReceipt
      && latestReceipt.id === receiptId
      && (latestReceipt.status === 'completed' || (!legacyState.exists && latestReceipt.status === 'skipped')),
    );
    if (unchanged && latestReceipt) {
      let parsed: StoredReceiptDetails = {};
      try {
        parsed = JSON.parse(latestReceipt.details_json) as StoredReceiptDetails;
      } catch {
        parsed = {};
      }
      if ((parsed.sqliteAuthoritative ?? false) === preserveSqliteCustody
        && !parsed.summary?.conflicts?.some(c => c.kind === 'identity_unresolved')) {
        if (legacyState.exists) pruneRecoveryBackupsIfPrimaryValid(legacyState.filePath);
        if (roomsHints.exists) pruneRecoveryBackupsIfPrimaryValid(roomsHints.filePath);
        if (readShadowImportCursor(latticeDb)) {
          latticeDb.transaction((db) => {
            db.prepare('DELETE FROM metadata WHERE key = ?').run(SHADOW_IMPORT_CURSOR_META_KEY);
          });
        }
        return {
          done: true,
          receiptId,
          processedSessions: totalSessions,
          totalSessions,
          summary: {
            status: 'skipped',
            receiptId,
            sourceSha256: legacyState.sha256,
            backupSha256: parsed.stateBackup?.backupSha256 ?? parsed.backupSha256 ?? undefined,
            stateBackupPath: parsed.stateBackup?.backupPath,
            roomsBackupPath: parsed.roomsBackup?.backupPath,
            ...(parsed.stateBackup ? { stateBackup: parsed.stateBackup } : {}),
            ...(parsed.roomsBackup ? { roomsBackup: parsed.roomsBackup } : {}),
            custodySha256: custodyInfo.sha256,
            custodyCorrupt: custodyInfo.corrupt,
            importedAgents: parsed.summary?.importedAgents ?? 0,
            importedSessions: parsed.summary?.importedSessions ?? 0,
            quarantinedCursor: parsed.summary?.quarantinedCursor ?? 0,
            inFlightUncertain: parsed.summary?.inFlightUncertain ?? 0,
            conflicts: parsed.summary?.conflicts ?? [],
            candidateDuplicates: parsed.summary?.candidateDuplicates ?? [],
          },
        };
      }
    }
  }

  const existingCursor = options.force ? undefined : readShadowImportCursor(latticeDb);
  const resuming = Boolean(
    existingCursor
    && existingCursor.receiptId === receiptId
    && existingCursor.totalSessions === totalSessions
    && existingCursor.nextIndex >= 0
    && existingCursor.nextIndex <= totalSessions,
  );
  const startIndex = resuming && existingCursor ? existingCursor.nextIndex : 0;

  const stateBackup = legacyState.exists
    ? verifyOrCreateAtomicBackup(legacyState.filePath, legacyState.bytes, legacyState.sha256)
    : undefined;
  const roomsBackup = roomsHints.exists
    ? verifyOrCreateAtomicBackup(roomsHints.filePath, roomsHints.bytes, roomsHints.sha256)
    : undefined;

  if (!legacyState.exists) {
    latticeDb.transaction((db) => {
      const details = {
        sourceSha256: legacyState.sha256,
        backupSha256: stateBackup?.backupSha256 ?? null,
        sqliteAuthoritative: preserveSqliteCustody,
        stateBackup,
        roomsBackup,
        custodySha256: custodyInfo.sha256,
        custodyCorrupt: custodyInfo.corrupt,
        summary: { importedAgents: 0, importedSessions: 0, quarantinedCursor: 0, inFlightUncertain: 0, conflicts: [], candidateDuplicateCount: 0, candidateDuplicates: [] },
      };
      options.onBeforeCommit?.();
      db.prepare('DELETE FROM metadata WHERE key = ?').run(SHADOW_IMPORT_CURSOR_META_KEY);
      db.prepare(`
        INSERT INTO import_receipts (id, source_kind, source_path, source_sha256, imported_count, status, details_json, imported_at)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          imported_count = excluded.imported_count,
          status = excluded.status,
          details_json = excluded.details_json,
          imported_at = excluded.imported_at
      `).run(receiptId, 'legacy_managed_state', 'orchestration/state.json', legacyState.sha256, 0, 'skipped', JSON.stringify(details), nowIso);
    });
    return {
      done: true,
      receiptId,
      processedSessions: 0,
      totalSessions: 0,
      summary: {
        status: 'skipped',
        receiptId,
        sourceSha256: legacyState.sha256,
        backupSha256: stateBackup?.backupSha256,
        stateBackupPath: stateBackup?.backupPath,
        roomsBackupPath: roomsBackup?.backupPath,
        stateBackup,
        roomsBackup,
        custodySha256: custodyInfo.sha256,
        custodyCorrupt: custodyInfo.corrupt,
        importedAgents: 0,
        importedSessions: 0,
        quarantinedCursor: 0,
        inFlightUncertain: 0,
        conflicts: [],
        candidateDuplicates: [],
      },
    };
  }

  return latticeDb.transaction((db) => {
    const sliceStartedMs = clockMs();
    const hostId = ensureLocalExecutionHost(db, nowIso);
    const existingHandleRows = db.prepare('SELECT id, handle, preferred_provider FROM agents').all() as Array<{ id: string; handle: string; preferred_provider: string }>;
    const handleByAgentId = new Map<string, string>(existingHandleRows.map((r) => [r.id, r.handle]));
    const providerByAgentId = new Map<string, string>(existingHandleRows.map((r) => [r.id, r.preferred_provider]));
    const usedHandles = new Set<string>(existingHandleRows.map((r) => r.handle));

    const upsertAgent = db.prepare(`
      INSERT INTO agents (
        id, handle, display_name, hue, persona, role_defaults_json, trust_tier, preferred_provider,
        preferred_account_id, preferred_host_id, status, config_version, created_at, updated_at, archived_at, tombstoned_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        display_name = excluded.display_name,
        hue = excluded.hue,
        persona = excluded.persona,
        role_defaults_json = excluded.role_defaults_json,
        trust_tier = excluded.trust_tier,
        preferred_provider = excluded.preferred_provider,
        tombstoned_at = NULL,
        status = excluded.status,
        config_version = excluded.config_version,
        updated_at = excluded.updated_at,
        archived_at = excluded.archived_at
    `);

    const upsertSession = db.prepare(`
      INSERT INTO execution_sessions (
        id, agent_id, project_id, host_id, worktree_id, cwd, provider, provider_session_id,
        mode, access, fencing_epoch, custody_state, state, budget_cap_usd, agent_config_version,
        conversation_id, thread_id, context_scope_hash, created_at, updated_at, ended_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        agent_id = excluded.agent_id,
        project_id = excluded.project_id,
        cwd = excluded.cwd,
        provider = excluded.provider,
        provider_session_id = excluded.provider_session_id,
        access = excluded.access,
        custody_state = ${preserveSqliteCustody
          ? "CASE WHEN execution_sessions.custody_state IN ('reserved', 'owned', 'cleanup_pending', 'uncertain') THEN execution_sessions.custody_state ELSE excluded.custody_state END"
          : 'excluded.custody_state'},
        state = excluded.state,
        agent_config_version = excluded.agent_config_version,
        context_scope_hash = excluded.context_scope_hash,
        updated_at = excluded.updated_at,
        ended_at = excluded.ended_at
    `);

    const upsertMeta = db.prepare(`
      INSERT INTO metadata (key, value) VALUES (?, ?)
      ON CONFLICT(key) DO UPDATE SET value = excluded.value
    `);

    const upsertCursor = db.prepare(`
      INSERT INTO legacy_cursor_records (id, source_session_id, provider_label, title, cwd, payload_json, quarantined_at)
      VALUES (?, ?, 'Cursor (removed)', ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        title = excluded.title,
        cwd = excluded.cwd,
        payload_json = excluded.payload_json,
        quarantined_at = excluded.quarantined_at
    `);

    let importedAgents = resuming && existingCursor ? existingCursor.importedAgents : 0;
    let importedSessions = resuming && existingCursor ? existingCursor.importedSessions : 0;
    let quarantinedCursor = resuming && existingCursor ? existingCursor.quarantinedCursor : 0;
    let inFlightUncertain = resuming && existingCursor ? existingCursor.inFlightUncertain : 0;
    const reconcileSessionIds: string[] = resuming && existingCursor ? [...existingCursor.reconcileSessionIds] : [];
    const conflicts: ShadowImportConflict[] = resuming && existingCursor ? [...existingCursor.conflicts] : [];

    let idx = startIndex;
    let processedInSlice = 0;
    while (idx < totalSessions && processedInSlice < sliceSessions) {
      if (processedInSlice > 0 && (clockMs() - sliceStartedMs) >= sliceBudgetMs) {
        break;
      }
      const session = legacyState.sessions[idx]!;
      idx += 1;
      processedInSlice += 1;

      if (session.provider === 'cursor') {
        const cursorId = deterministicId('cursor', session.id);
        const safeTitle = session.title ? scrubText(session.title) : null;
        upsertCursor.run(cursorId, session.id, safeTitle, session.cwd ?? null, sanitizeCursorPayload(session), nowIso);
        quarantinedCursor += 1;
        continue;
      }
      if (!isAllowedProvider(session.provider)) {
        continue;
      }

      const hint = roomsHints.bySessionId.get(session.id);
      const agentId = managedSessionAgentId(session);
      const candidateHandle = sanitizeHandleBase(hint?.handle ?? session.title ?? session.id, session.id);

      const execId = deterministicLegacyExecId(session.id);
      const repaired = checkIdentity(db, session, execId);
      if (repaired === null) {
        conflicts.push(identityConflict(session, candidateHandle));
        reconcileSessionIds.push(execId);
        continue;
      }
      const preserveParent = secondary(session) && handleByAgentId.has(agentId);
      let handle = handleByAgentId.get(agentId);
      if (!handle) {
        if (usedHandles.has(candidateHandle)) {
          handle = disambiguateHandle(candidateHandle, session.id, usedHandles);
          conflicts.push({
            kind: 'duplicate_handle',
            legacySessionId: session.id,
            agentId,
            candidateHandle,
            resolvedHandle: handle,
            detail: `Handle "${candidateHandle}" collided; assigned "${handle}"`,
          });
        } else {
          handle = candidateHandle;
        }
        handleByAgentId.set(agentId, handle);
        usedHandles.add(handle);
      } else if (!preserveParent && handle !== candidateHandle && usedHandles.has(candidateHandle)) {
        conflicts.push({
          kind: 'duplicate_handle',
          legacySessionId: session.id,
          agentId,
          candidateHandle,
          resolvedHandle: handle,
          detail: `Handle "${candidateHandle}" collided; retained disambiguated "${handle}"`,
        });
      }

      const priorProvider = providerByAgentId.get(agentId);
      if (!preserveParent && priorProvider && priorProvider !== session.provider) {
        conflicts.push({
          kind: 'provider_conflict',
          legacySessionId: session.id,
          agentId,
          candidateHandle: handle,
          detail: `Agent "${agentId}" already bound to provider "${priorProvider}"; session "${session.id}" uses "${session.provider}"`,
        });
      } else if (!preserveParent) {
        providerByAgentId.set(agentId, session.provider);
      }

      const roleDefaults = projectLegacyRoleDefaults(session, hint);
      const role = roleDefaults.role;
      const hue = hueForSession(session, hint);
      const trustTier = mapTrustTier(session);
      const agentStatus = session.archivedAt ? 'archived' : 'active';
      const configVersion = Math.max(1, Number.isInteger(session.configVersion) ? session.configVersion : 1);
      const scrubbedTitle = scrubText(session.title?.trim()) || handle;
      const displayName = scrubbedTitle.slice(0, 80);
      const persona = buildPersonaFromSession(session);
      const createdAt = session.createdAt || nowIso;
      const updatedAt = session.updatedAt || createdAt;
      const archivedAt = session.archivedAt ?? null;

      if (!preserveParent) {
        upsertAgent.run(
          agentId,
          handle,
          displayName,
          hue,
          persona,
          JSON.stringify(roleDefaults),
          trustTier,
          session.provider,
          null,
          hostId,
          agentStatus,
          configVersion,
          createdAt,
          updatedAt,
          archivedAt,
          null,
        );
        importedAgents += 1;
      }

      const inFlight = isSessionInFlight(session, custodyInfo);
      const custodyState: ExecutionCustodyState = inFlight ? 'uncertain' : session.execution === 'idle' ? 'idle' : 'released';
      const mappedState = mapExecutionState(session.execution);
      if (inFlight) {
        inFlightUncertain += 1;
        reconcileSessionIds.push(execId);
      }

      const rawHash = session.context?.submittedHash;
      const contextScopeHash = rawHash && /^[a-f0-9]{64}$/.test(rawHash) ? rawHash : sha256Hex(`legacy-context:${session.id}`);
      const endedAt = session.archivedAt ?? (mappedState === 'stopped' || mappedState === 'failed' ? updatedAt : null);

      upsertSession.run(
        execId,
        agentId,
        normalizedProjectId(session.projectId),
        hostId,
        null,
        session.cwd || 'unknown',
        session.provider,
        session.binding?.nativeId ?? null,
        'history_import',
        session.config?.policy === 'workspace' ? 'write' : 'read',
        0,
        custodyState,
        mappedState,
        null,
        configVersion,
        null,
        null,
        contextScopeHash,
        createdAt,
        updatedAt,
        endedAt,
      );

      const agentRecord: PersistentAgent = PersistentAgentSchema.parse({
        id: agentId,
        handle,
        displayName,
        hue,
        persona,
        roleDefaults,
        trustTier,
        preferredProvider: session.provider,
        preferredHostId: hostId,
        status: agentStatus,
        configVersion,
        createdAt,
        updatedAt,
        ...(archivedAt ? { archivedAt } : {}),
      });
      persistIdentity(db, session, execId, agentRecord, repaired);

      const sourceUpdatedAt = session.updatedAt || createdAt;
      const sourceDigest = computeManagedSessionSourceDigest(session, hint);
      upsertMeta.run(
        `${SHADOW_SESSION_META_PREFIX}${execId}`,
        JSON.stringify({
          legacySessionId: session.id,
          ...(session.agentId ? { agentId } : {}),
          ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
          reconcileRequired: inFlight,
          ...(inFlight ? { sourceActionId: session.activeAction, sourceGeneration: session.binding?.generation } : {}),
          role,
          hue,
          ...(hint ? { teamId: hint.teamId, participantId: hint.participantId } : {}),
          ...(archivedAt ? { archivedAt } : {}),
          sourceCreatedAt: session.createdAt,
          sourceUpdatedAt,
          sourceDigest,
        }),
      );
      importedSessions += 1;
    }

    if (idx < totalSessions) {
      const nextCursor: ShadowImportCursor = {
        receiptId,
        nextIndex: idx,
        totalSessions,
        importedAgents,
        importedSessions,
        quarantinedCursor,
        inFlightUncertain,
        reconcileSessionIds,
        conflicts: conflicts.map((c) => ({ ...c, detail: redactSecrets(c.detail) })),
        startedAt: resuming && existingCursor ? existingCursor.startedAt : nowIso,
        updatedAt: nowIso,
      };
      upsertMeta.run(SHADOW_IMPORT_CURSOR_META_KEY, JSON.stringify(nextCursor));
      return {
        done: false,
        receiptId,
        processedSessions: idx,
        totalSessions,
        summary: {
          status: 'deferred',
          receiptId,
          sourceSha256: legacyState.sha256,
          backupSha256: stateBackup?.backupSha256,
          stateBackupPath: stateBackup?.backupPath,
          roomsBackupPath: roomsBackup?.backupPath,
          stateBackup,
          roomsBackup,
          custodySha256: custodyInfo.sha256,
          custodyCorrupt: custodyInfo.corrupt,
          importedAgents,
          importedSessions,
          quarantinedCursor,
          inFlightUncertain,
          conflicts,
          candidateDuplicates: [],
        },
      };
    }

    // Final slice: compute candidate duplicates across all imported sessions, write completed receipt, clear cursor.
    const candidateInputs: CandidateDuplicateInput[] = [];
    for (const session of legacyState.sessions) {
      if (!isAllowedProvider(session.provider)) continue;
      const hint = roomsHints.bySessionId.get(session.id);
      const agentId = managedSessionAgentId(session);
      const candidateHandle = sanitizeHandleBase(hint?.handle ?? session.title ?? session.id, session.id);
      const handle = handleByAgentId.get(agentId) ?? candidateHandle;
      const roleDefaults = projectLegacyRoleDefaults(session, hint);
      const scrubbedTitle = scrubText(session.title?.trim()) || handle;
      const displayName = scrubbedTitle.slice(0, 80);
      candidateInputs.push({
        agentId,
        handle,
        candidateHandle,
        displayName,
        normalizedName: normalizeDisplayNameForDuplicates(displayName),
        legacySessionId: session.id,
        provider: session.provider,
        ...(session.binding?.nativeId?.trim() ? { providerNativeId: session.binding.nativeId.trim() } : {}),
        ...(session.projectId ? { projectId: session.projectId } : {}),
        role: roleDefaults.role,
        ...(hint?.teamId ? { teamId: hint.teamId } : {}),
      });
    }
    const candidateDuplicates = detectCandidateDuplicates(candidateInputs);
    const details = {
      sourceSha256: legacyState.sha256,
      backupSha256: stateBackup?.backupSha256 ?? null,
      sqliteAuthoritative: preserveSqliteCustody,
      stateBackup,
      roomsBackup,
      custodySha256: custodyInfo.sha256,
      custodyCorrupt: custodyInfo.corrupt,
      summary: {
        importedAgents,
        importedSessions,
        quarantinedCursor,
        inFlightUncertain,
        reconcileSessionIds,
        conflicts: conflicts.map((c) => ({ ...c, detail: redactSecrets(c.detail) })),
        candidateDuplicateCount: candidateDuplicates.length,
        candidateDuplicates,
      },
      roomsSha256: roomsHints.sha256,
    };

    options.onBeforeCommit?.();
    db.prepare('DELETE FROM metadata WHERE key = ?').run(SHADOW_IMPORT_CURSOR_META_KEY);
    db.prepare(`
      INSERT INTO import_receipts (id, source_kind, source_path, source_sha256, imported_count, status, details_json, imported_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        imported_count = excluded.imported_count,
        status = excluded.status,
        details_json = excluded.details_json,
        imported_at = excluded.imported_at
    `).run(
      receiptId,
      'legacy_managed_state',
      'orchestration/state.json',
      legacyState.sha256,
      importedSessions + quarantinedCursor,
      'completed',
      JSON.stringify(details),
      nowIso,
    );

    return {
      done: true,
      receiptId,
      processedSessions: totalSessions,
      totalSessions,
      summary: {
        status: 'completed',
        receiptId,
        sourceSha256: legacyState.sha256,
        backupSha256: stateBackup?.backupSha256,
        stateBackupPath: stateBackup?.backupPath,
        roomsBackupPath: roomsBackup?.backupPath,
        stateBackup,
        roomsBackup,
        custodySha256: custodyInfo.sha256,
        custodyCorrupt: custodyInfo.corrupt,
        importedAgents,
        importedSessions,
        quarantinedCursor,
        inFlightUncertain,
        conflicts,
        candidateDuplicates,
      },
    };
  });
}

/**
 * Incrementally upserts a single mutated `ManagedSession` into SQLite (`agents`, `execution_sessions`,
 * and `metadata` freshness stamp) inside one fast single-row transaction.
 *
 * - Zero `rooms.json`, `state.json`, or `custody.json` disk reads.
 * - Zero full `compareDrift()` scans or backup/receipt rewrites.
 * - Preserves active/uncertain `custody_state` when `sqlite_authoritative_execution` is active.
 */
export function upsertSingleShadowManagedSession(
  latticeDb: LatticeDb,
  session: ManagedSession,
  options: {
    readonly hint?: LegacyTeamParticipantHint;
    readonly now?: () => Date;
    readonly sqliteAuthoritative?: boolean;
    readonly verifiedRelease?: CustodyRecord;
  } = {},
): {
  readonly synced: boolean;
  readonly agentId?: string;
  readonly execId?: string;
  readonly quarantinedCursor?: boolean;
  readonly identityConflict?: ShadowImportConflict;
} {
  if (latticeDb.readOnly || latticeDb.schemaTooNew) {
    return { synced: false };
  }
  const nowIso = (options.now ?? (() => new Date()))().toISOString();

  if (session.provider === 'cursor') {
    const cursorId = deterministicId('cursor', session.id);
    const safeTitle = session.title ? scrubText(session.title) : null;
    latticeDb.transaction((db) => {
      db.prepare(`
        INSERT INTO legacy_cursor_records (id, source_session_id, provider_label, title, cwd, payload_json, quarantined_at)
        VALUES (?, ?, 'Cursor (removed)', ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          title = excluded.title,
          cwd = excluded.cwd,
          payload_json = excluded.payload_json,
          quarantined_at = excluded.quarantined_at
      `).run(cursorId, session.id, safeTitle, session.cwd ?? null, sanitizeCursorPayload(session), nowIso);
    });
    return { synced: true, quarantinedCursor: true };
  }

  if (!isAllowedProvider(session.provider)) {
    return { synced: false };
  }

  const hint = options.hint;
  const canonicalId = canonicalManagedAgentId(session.id);
  const explicitAgentId = session.agentId?.trim();
  const agentId = managedSessionAgentId(session);
  const isSecondarySession = Boolean(explicitAgentId && explicitAgentId !== canonicalId);
  const execId = deterministicLegacyExecId(session.id);
  const candidateHandle = sanitizeHandleBase(hint?.handle ?? session.title ?? session.id, session.id);
  const roleDefaults = projectLegacyRoleDefaults(session, hint);
  const role = roleDefaults.role;
  const hue = hueForSession(session, hint);
  const trustTier = mapTrustTier(session);
  const agentStatus = session.archivedAt ? 'archived' : 'active';
  const configVersion = Math.max(1, Number.isInteger(session.configVersion) ? session.configVersion : 1);
  const persona = buildPersonaFromSession(session);
  const createdAt = session.createdAt || nowIso;
  const updatedAt = session.updatedAt || createdAt;
  const archivedAt = session.archivedAt ?? null;
  const inFlight = IN_FLIGHT_EXECUTION.has(session.execution);
  const custodyState: ExecutionCustodyState = inFlight ? 'uncertain' : session.execution === 'idle' ? 'idle' : 'released';
  const mappedState = mapExecutionState(session.execution);
  const rawHash = session.context?.submittedHash;
  const contextScopeHash = rawHash && /^[a-f0-9]{64}$/.test(rawHash) ? rawHash : sha256Hex(`legacy-context:${session.id}`);
  const endedAt = session.archivedAt ?? (mappedState === 'stopped' || mappedState === 'failed' ? updatedAt : null);
  const sourceUpdatedAt = session.updatedAt || createdAt;
  const sourceDigest = computeManagedSessionSourceDigest(session, hint);

  return latticeDb.transaction((db) => {
    const repaired = checkIdentity(db, session, execId, options.verifiedRelease);
    if (repaired === null) return { synced: false, execId, identityConflict: identityConflict(session, candidateHandle) };
    const existingHost = db.prepare("SELECT id FROM execution_hosts WHERE id = 'host_local'").get() as { id?: string } | undefined;
    const hostId = existingHost?.id ?? ensureLocalExecutionHost(db, nowIso);

    const existingAgent = db
      .prepare('SELECT handle FROM agents WHERE id = ?')
      .get(agentId) as { handle: string } | undefined;

    let handle: string;
    if (existingAgent) {
      handle = existingAgent.handle;
    } else {
      const taken = db
        .prepare('SELECT 1 AS taken FROM agents WHERE handle = ?')
        .get(candidateHandle) as { taken?: number } | undefined;
      if (!taken) {
        handle = candidateHandle;
      } else {
        const allHandles = db.prepare('SELECT handle FROM agents').all() as Array<{ handle: string }>;
        handle = disambiguateHandle(candidateHandle, session.id, new Set(allHandles.map((r) => r.handle)));
      }
    }

    const scrubbedTitle = scrubText(session.title?.trim()) || handle;
    const displayName = scrubbedTitle.slice(0, 80);

    if (!existingAgent || !isSecondarySession) {
      db.prepare(`
        INSERT INTO agents (
          id, handle, display_name, hue, persona, role_defaults_json, trust_tier, preferred_provider,
          preferred_account_id, preferred_host_id, status, config_version, created_at, updated_at, archived_at, tombstoned_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET
          display_name = excluded.display_name,
          hue = excluded.hue,
          persona = excluded.persona,
          role_defaults_json = excluded.role_defaults_json,
          trust_tier = excluded.trust_tier,
          preferred_provider = excluded.preferred_provider,
          status = excluded.status,
          config_version = excluded.config_version,
          updated_at = excluded.updated_at,
          archived_at = excluded.archived_at,
          tombstoned_at = NULL
      `).run(
        agentId,
        handle,
        displayName,
        hue,
        persona,
        JSON.stringify(roleDefaults),
        trustTier,
        session.provider,
        null,
        hostId,
        agentStatus,
        configVersion,
        createdAt,
        updatedAt,
        archivedAt,
        null,
      );
    }

    const authMeta = db
      .prepare('SELECT value FROM metadata WHERE key = ?')
      .get(SQLITE_AUTHORITATIVE_EXECUTION_META_KEY) as { value?: string } | undefined;
    const preserveSqliteCustody = Boolean(options.sqliteAuthoritative) || authMeta?.value === 'true';

    db.prepare(`
      INSERT INTO execution_sessions (
        id, agent_id, project_id, host_id, worktree_id, cwd, provider, provider_session_id,
        mode, access, fencing_epoch, custody_state, state, budget_cap_usd, agent_config_version,
        conversation_id, thread_id, context_scope_hash, created_at, updated_at, ended_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(id) DO UPDATE SET
        agent_id = excluded.agent_id,
        project_id = excluded.project_id,
        cwd = excluded.cwd,
        provider = excluded.provider,
        provider_session_id = excluded.provider_session_id,
        access = excluded.access,
        custody_state = ${preserveSqliteCustody
          ? "CASE WHEN execution_sessions.custody_state IN ('reserved', 'owned', 'cleanup_pending', 'uncertain') THEN execution_sessions.custody_state ELSE excluded.custody_state END"
          : 'excluded.custody_state'},
        state = excluded.state,
        agent_config_version = excluded.agent_config_version,
        context_scope_hash = excluded.context_scope_hash,
        updated_at = excluded.updated_at,
        ended_at = excluded.ended_at
    `).run(
      execId,
      agentId,
      normalizedProjectId(session.projectId),
      hostId,
      null,
      session.cwd || 'unknown',
      session.provider,
      session.binding?.nativeId ?? null,
      'history_import',
      session.config?.policy === 'workspace' ? 'write' : 'read',
      0,
      custodyState,
      mappedState,
      null,
      configVersion,
      null,
      null,
      contextScopeHash,
      createdAt,
      updatedAt,
      endedAt,
    );

    const agentRecord: PersistentAgent = PersistentAgentSchema.parse({
      id: agentId,
      handle,
      displayName,
      hue,
      persona,
      roleDefaults,
      trustTier,
      preferredProvider: session.provider,
      preferredHostId: hostId,
      status: agentStatus,
      configVersion,
      createdAt,
      updatedAt,
      ...(archivedAt ? { archivedAt } : {}),
    });
    persistIdentity(db, session, execId, agentRecord, repaired);

    db.prepare('INSERT INTO metadata (key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(
        `${SHADOW_SESSION_META_PREFIX}${execId}`,
        JSON.stringify({
          legacySessionId: session.id,
          ...(explicitAgentId ? { agentId: explicitAgentId } : {}),
          ...(session.parentSessionId ? { parentSessionId: session.parentSessionId } : {}),
          reconcileRequired: inFlight,
          ...(inFlight ? { sourceActionId: session.activeAction, sourceGeneration: session.binding?.generation } : {}),
          role,
          hue,
          ...(hint ? { teamId: hint.teamId, participantId: hint.participantId } : {}),
          ...(archivedAt ? { archivedAt } : {}),
          sourceCreatedAt: session.createdAt,
          sourceUpdatedAt,
          sourceDigest,
        }),
      );
    return { synced: true, agentId, execId };
  });
}

/**
 * Dual-read adapter during WP-1 (`legacyAuthoritative: true`): live `<dataDir>/orchestration/state.json`
 * (+ `custody.json` + live/SQLite/legacy team hints) is authoritative for every legacy session (updates, archives, and
 * removals win immediately over stale shadow-imported SQLite rows), while native SQLite-only sessions
 * created via `AgentRegistry` are returned alongside them with explicit `authority` provenance.
 */
export class LegacyManagedDualReader {
  private readonly latticeDb: LatticeDb;
  private readonly dataDir: string;
  private readonly getTeamHints?: () => ReadonlyMap<string, LegacyTeamParticipantHint>;

  constructor(
    latticeDb: LatticeDb,
    dataDir: string = latticeDb.dataDir,
    options?: { readonly getTeamHints?: () => ReadonlyMap<string, LegacyTeamParticipantHint> },
  ) {
    this.latticeDb = latticeDb;
    this.dataDir = dataDir;
    this.getTeamHints = options?.getTeamHints;
  }

  read(): DualReadSnapshot {
    const db = this.latticeDb.rawDb;
    const metaRows = db.prepare(`SELECT key, value FROM metadata WHERE key LIKE '${SHADOW_SESSION_META_PREFIX}%'`).all() as Array<{ key: string; value: string }>;
    const legacyExecIds = new Set<string>();
    for (const row of metaRows) {
      legacyExecIds.add(row.key.slice(SHADOW_SESSION_META_PREFIX.length));
    }

    const legacyState = readLegacyStateFile(this.dataDir);
    const roomsHints = resolveRoomsHints(db, this.dataDir, {
      ...(this.getTeamHints ? { teamHints: this.getTeamHints() } : {}),
    });
    const custodyInfo = readLegacyCustodyInfo(this.dataDir);

    const agents: DualReadAgentView[] = [];
    const sessions: DualReadSessionView[] = [];
    const legacyCursorRecords: DualReadCursorRecordView[] = [];
    const emittedAgentIds = new Set<string>();
    const usedHandles = new Set<string>();

    // 1. Live legacy JSON (`state.json` + `custody.json` + live/SQLite/legacy hints) always wins for legacy sessions.
    for (const session of legacyState.sessions) {
      if (session.provider === 'cursor') {
        legacyCursorRecords.push({
          id: deterministicId('cursor', session.id),
          sourceSessionId: session.id,
          providerLabel: 'Cursor (removed)',
          title: session.title ? scrubText(session.title) : undefined,
          cwd: session.cwd,
          quarantinedAt: session.updatedAt || session.createdAt,
          authority: 'legacy_json',
          source: 'legacy_json',
        });
        continue;
      }

      if (!isAllowedProvider(session.provider)) continue;

      const hint = roomsHints.bySessionId.get(session.id);
      const agentId = managedSessionAgentId(session);

      if (!emittedAgentIds.has(agentId)) {
        emittedAgentIds.add(agentId);
        const candidateHandle = sanitizeHandleBase(hint?.handle ?? session.title ?? session.id, session.id);
        const handle = usedHandles.has(candidateHandle) ? disambiguateHandle(candidateHandle, session.id, usedHandles) : candidateHandle;
        usedHandles.add(handle);
        const scrubbedDisplay = (scrubText(session.title?.trim()) || handle).slice(0, 80);
        agents.push({
          id: agentId,
          handle,
          displayName: scrubbedDisplay,
          hue: hueForSession(session, hint),
          preferredProvider: session.provider,
          trustTier: mapTrustTier(session),
          status: session.archivedAt ? 'archived' : 'active',
          role: resolveShadowRole(session, hint),
          teamId: hint?.teamId,
          authority: 'legacy_json',
          source: 'legacy_json',
        });
      }

      const inFlight = isSessionInFlight(session, custodyInfo);
      sessions.push({
        id: deterministicId('exec', session.id),
        legacySessionId: session.id,
        agentId,
        projectId: normalizedProjectId(session.projectId) ?? undefined,
        cwd: session.cwd || 'unknown',
        provider: session.provider,
        providerSessionId: session.binding?.nativeId,
        access: session.config?.policy === 'workspace' ? 'write' : 'read',
        custodyState: inFlight ? 'uncertain' : session.execution === 'idle' ? 'idle' : 'released',
        state: mapExecutionState(session.execution),
        reconcileRequired: inFlight,
        archivedAt: session.archivedAt,
        authority: 'legacy_json',
        source: 'legacy_json',
      });
    }

    // 2. Append native SQLite-only sessions (not mapped from legacy sessions) and their agents.
    const sessionRows = db.prepare(`
      SELECT id, agent_id, project_id, cwd, provider, provider_session_id, access, custody_state, state
      FROM execution_sessions
      ORDER BY created_at ASC, id ASC
    `).all() as Array<{
      id: string;
      agent_id: string;
      project_id: string | null;
      cwd: string;
      provider: AllowedBackend;
      provider_session_id: string | null;
      access: 'read' | 'write';
      custody_state: ExecutionCustodyState;
      state: ExecutionSessionStateV2;
    }>;

    const nativeAgentIdsNeeded = new Set<string>();
    for (const s of sessionRows) {
      if (legacyExecIds.has(s.id)) continue;
      nativeAgentIdsNeeded.add(s.agent_id);
      sessions.push({
        id: s.id,
        agentId: s.agent_id,
        projectId: s.project_id ?? undefined,
        cwd: s.cwd,
        provider: s.provider,
        providerSessionId: s.provider_session_id ?? undefined,
        access: s.access,
        custodyState: s.custody_state,
        state: s.state,
        reconcileRequired: s.custody_state === 'uncertain',
        authority: 'sqlite_only',
        source: 'sqlite',
      });
    }

    const agentRows = db.prepare(`
      SELECT id, handle, display_name, hue, preferred_provider, trust_tier, status, role_defaults_json
      FROM agents
      ORDER BY created_at ASC, id ASC
    `).all() as Array<{
      id: string;
      handle: string;
      display_name: string;
      hue: number;
      preferred_provider: AllowedBackend;
      trust_tier: AgentTrustTier;
      status: string;
      role_defaults_json: string;
    }>;

    for (const a of agentRows) {
      // Skip agents that only existed for removed/shadow-imported legacy sessions unless needed by a native session
      // or explicitly native-only (no shadow sessions and not mapped from a missing legacy session).
      const hasLegacySessionInDb = sessionRows.some((s) => s.agent_id === a.id && legacyExecIds.has(s.id));
      const isNativeAgent = nativeAgentIdsNeeded.has(a.id) || !hasLegacySessionInDb;
      if (!isNativeAgent || emittedAgentIds.has(a.id)) continue;
      let role: AgentRoleKind | undefined;
      try {
        role = (JSON.parse(a.role_defaults_json) as { role?: AgentRoleKind }).role;
      } catch {
        role = undefined;
      }
      emittedAgentIds.add(a.id);
      agents.push({
        id: a.id,
        handle: a.handle,
        displayName: a.display_name,
        hue: a.hue,
        preferredProvider: a.preferred_provider,
        trustTier: a.trust_tier,
        status: a.status,
        role,
        authority: 'sqlite_only',
        source: 'sqlite',
      });
    }

    const legacyCount = agents.filter((a) => a.authority === 'legacy_json').length
      + sessions.filter((s) => s.authority === 'legacy_json').length
      + legacyCursorRecords.length;
    const sqliteOnlyCount = agents.filter((a) => a.authority === 'sqlite_only').length
      + sessions.filter((s) => s.authority === 'sqlite_only').length;

    const source: DualReadSnapshot['source'] = legacyCount > 0 && sqliteOnlyCount > 0
      ? 'mixed'
      : sqliteOnlyCount > 0
        ? 'sqlite'
        : legacyCount > 0
          ? 'legacy_json'
          : 'empty';

    return {
      source,
      legacyAuthoritative: true,
      agents,
      sessions,
      legacyCursorRecords,
    };
  }

  readAll(): DualReadSnapshot {
    return this.read();
  }
}
