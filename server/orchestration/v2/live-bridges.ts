import { createHash } from 'node:crypto';
import { withinReviewedPermissions, type ReviewedMember } from './reviewed-permissions.js';
import type { AccessMode, AgentDefaults, WorkRole } from '../../../shared/access.js';
import { runtimeLabel } from '../../../shared/identity.js';
import { resolveSwarmAgentConfig, roleItTakes } from '../../../shared/swarm-permissions.js';
import type { IssueActor, IssueCreateInput, IssuePriority, IssueType } from '../../../shared/issues.js';
import type {
  ReviewFindingRouteResult,
  ReviewFindingRouteToIssueRequest,
  ReviewFindingRoutingAdapter,
  WakeDispatchAdapter,
  WakeDispatchRequest,
  WakeDispatchResult,
} from '../../../shared/native-architecture-contracts.js';
import {
  AgentHandleSchema,
  ALLOWED_BACKENDS,
  ExecutionHostCapabilitiesSchema,
  isAllowedBackend,
  PersistentAgentIdSchema,
  ProjectIdSchema,
  type AllowedBackend,
  type ReviewFindingSeverity,
  type WakeCapability,
  type WakeCapabilityMode,
} from '../../../shared/runtime-contract-v2.js';
import type { ManagedConfig, ManagedSession, SwarmPermissionScope } from '../../../shared/unified.js';
import {
  allCandidateAgentIdsForSession,
  canonicalManagedAgentId,
  deterministicEntityId,
  formatAmbiguousAgentIdError,
  legacyLiveBridgeAgentId,
  matchesAgentIdForSession,
  resolveAgentIdTarget,
  type AgentIdResolutionCandidate,
  type AgentIdResolutionScheme,
} from '../../agents/agent-id.js';
import { redactSecrets } from '../../agents/redact.js';
import type { LatticeDb } from '../../db/lattice-db.js';
import { coded } from '../../lib/http.js';
import type { WakeNegotiator } from './mailbox.js';
import { OrchestrationV2FacadeError, type BacklogIssueCreator } from './service-facade.js';

/** Canonical persistent agent identity for the human workspace owner acting as a reviewer. */
export const OWNER_REVIEW_AGENT_ID = 'agent_owner' as const;

const OWNER_DEFAULT_HANDLE = 'owner-review';
const OWNER_DEFAULT_HUE = 265;
const MAX_WAKE_PROMPT_CHARS = 16_000;
const MAX_DETAIL_CHARS = 300;
const MAX_ISSUE_DESCRIPTION_CHARS = 20_000;

export interface ProjectSummaryLike {
  readonly id: string;
  readonly name: string;
  readonly rootPath?: string;
  readonly archived?: boolean;
}

export interface ManagedSessionLike {
  readonly teamId?: string;
  readonly participantId?: string;
  readonly aliases?: readonly string[];
  readonly id: string;
  readonly title: string;
  readonly provider: string;
  readonly projectId?: string;
  readonly cwd?: string;
  readonly execution?: string;
  readonly archivedAt?: string;
  readonly configVersion?: number;
  readonly swarmApproval?: ManagedSession['swarmApproval'];
  readonly config?: Partial<SwarmPermissionScope> & { readonly hue?: number; readonly persona?: string };
  readonly createdAt?: string;
  readonly updatedAt?: string;
}

export interface ScopedWorkerProvisionRequest {
  readonly reviewedChoices?: readonly ReviewedMember[];
  readonly runId: string;
  readonly taskId?: string;
  readonly label?: string;
  readonly projectId?: string;
  readonly provider?: AllowedBackend;
  readonly role?: 'review' | 'edit' | 'test' | 'coordinate';
  readonly policy?: 'review' | 'workspace';
  readonly network?: 'off' | 'ask' | 'on';
  /**
   * The filesystem mode the person chose for the swarm's new agents on Ground rules (the Swarm redesign, 2026-12-09):
   * absent, the app's own starting point for a new managed agent (Settings, "Your agents"), as any other new agent gets.
   */
  readonly access?: AccessMode;
  readonly idempotencyKey: string;
  readonly worktreePath?: string;
}

export interface ScopedWorkerProvisionResult {
  readonly session: ManagedSessionLike;
  readonly worktreePath: string;
  readonly branch?: string;
  /** Safe idempotent rollback callback invoked if post-provision revalidation refuses the worker. */
  readonly cleanup?: () => Promise<void> | void;
}

export type ScopedWorkerProvisioner = (
  request: ScopedWorkerProvisionRequest,
) => Promise<ScopedWorkerProvisionResult> | ScopedWorkerProvisionResult;

export interface ExecutionSessionContextOptions {
  readonly runId?: string;
  readonly worktreePath?: string;
  readonly contextScopeHash?: string;
}

export interface SyncedManagedAgent {
  readonly agentId: string;
  readonly managedSessionId: string;
  readonly title: string;
  readonly provider: AllowedBackend;
  readonly projectId?: string;
  readonly execution: string;
  readonly wakeMode: WakeCapabilityMode;
}

export interface ManagedActionOutcomeLike {
  readonly action: {
    readonly id: string;
    readonly sessionId: string;
    readonly delivery: string;
    readonly error?: string;
    readonly terminalResult?: { readonly state: string; readonly error?: string };
  };
  readonly settled: boolean;
  readonly uncertain: boolean;
}

export interface ManagedRuntimeCatalogLike {
  readonly unavailable?: string;
  readonly models: ReadonlyArray<{ readonly id: string; readonly aliases?: readonly string[] }>;
  readonly defaults?: { readonly model?: string };
}

export interface ManagedWakeTarget {
  list(): readonly ManagedSessionLike[];
  send(
    id: string,
    input: { idempotencyKey: string; text: string },
    opts?: {
      onlyIf?: () => string | undefined;
      messageOrigin?: 'aura' | 'room' | 'agent-review' | 'swarm';
      scope?: { teamId?: string; taskId?: string; runId?: string };
    },
  ): Promise<unknown>;
  interrupt?(id: string, by?: string, opts?: { cooperative?: boolean }): Promise<unknown>;
  cancel?(actionId: string): unknown;
  actionOutcome?(actionId: string): ManagedActionOutcomeLike | undefined;
  custodyFor?(id: string): { recoveryAvailable: boolean; record?: { state: string } };
  actionText?(actionId: string): { readonly text: string };
  sendActionId?(key: string): string | undefined;
  onChange?(listener: () => void): () => void;
  create?(input: {
    idempotencyKey: string;
    provider: AllowedBackend;
    title?: string;
    projectId?: string;
    workRoot?: string;
    config: ManagedConfig;
  }): ManagedSessionLike;
  withdraw?(id: string, teamMembers: ReadonlySet<string>): boolean;
  sessionForKey?(key: string): ManagedSessionLike | undefined;
  checkCreate?(cwd: string | undefined, agents: ReadonlyArray<{ provider: AllowedBackend; config: ManagedConfig }>): void;
  catalog?(provider: AllowedBackend, refresh?: boolean): Promise<ManagedRuntimeCatalogLike>;
  cliDefaults?(provider: AllowedBackend): { readonly model?: string } | undefined;
}

export interface ExternalWakeNotification {
  readonly agentId: string;
  readonly mailboxMessageId: string;
  readonly kind: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly dispatchId?: string;
  readonly mode: 'notification_only';
  readonly createdAt: string;
}

export type ExternalWakeNotificationResult =
  | { readonly delivered: boolean; readonly detail?: string }
  | void;

export type ExternalWakeNotificationHandler = (
  notice: ExternalWakeNotification,
  capability: WakeCapability,
) => Promise<ExternalWakeNotificationResult> | ExternalWakeNotificationResult;

export interface ScopedWorktreeTarget {
  ensure(input: { projectRoot: string; teamKey: string; handle: string }): Promise<{
    readonly path: string;
    readonly cwd: string;
    readonly branch: string;
  }>;
  discard(rec: { path: string; branch: string }): Promise<{ readonly outcome: 'removed' | 'kept' | 'missing'; readonly detail?: string }>;
  describe?(dir: string): { readonly path: string; readonly cwd: string; readonly branch: string } | undefined;
  isAgentWorktree?(workRoot: string, projectRoot: string): boolean;
}

export interface ProductionScopedWorkerProvisionerDeps {
  readonly getManaged: () => ManagedWakeTarget | undefined;
  readonly getWorktrees: () => ScopedWorktreeTarget | undefined;
  readonly getProjects: () => readonly ProjectSummaryLike[];
  readonly resolveRepositoryRoot?: (projectId: string) => string | undefined;
  readonly getDb?: () => LatticeDb | undefined;
  readonly getWakeNegotiator?: () => WakeNegotiator | undefined;
  readonly getTeamMemberSessionIds?: () => ReadonlySet<string>;
  /** The owner's starting point for a new agent's permissions (shared/access.ts AgentDefaults); absent, each runtime's. */
  readonly getAgentDefaults?: () => AgentDefaults | undefined;
  readonly now?: () => Date;
}

export interface ManagedWakeDispatchAdapterDeps {
  readonly getManaged: () => ManagedWakeTarget | undefined;
  readonly getWakeNegotiator: () => WakeNegotiator | undefined;
  readonly getPause?: () => { holding(): string | undefined } | undefined;
  readonly isRunBlocked?: (runId: string) => boolean;
  readonly isAgentRemoved?: (runId: string, agentId: string) => boolean;
  readonly validateRunGrant?: (input: {
    readonly runId: string;
    readonly agentId: string;
    readonly kind: string;
    readonly senderKind: string;
    readonly messageId: string;
    readonly taskId?: string;
    readonly nowMs?: number;
  }) => string | undefined;
  readonly now?: () => Date;
  readonly deliverNotification?: ExternalWakeNotificationHandler;
  readonly onWakeActionDispatched?: (info: {
    readonly runId?: string;
    readonly agentId: string;
    readonly managedSessionId: string;
    readonly actionId: string;
    readonly messageId: string;
  }) => void;
}

export interface IssueCreatorTarget {
  create(
    input: IssueCreateInput,
    actor: IssueActor,
  ): { readonly issue: { readonly id: string; readonly createdKey: string } };
}

export interface IssueServiceBacklogAdapterDeps {
  readonly getIssues: () => IssueCreatorTarget | undefined;
  readonly getProjects: () => readonly ProjectSummaryLike[];
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function deterministicHue(seed: string): number {
  const digest = sha256Hex(seed);
  return parseInt(digest.slice(0, 8), 16) % 360;
}

/**
 * Deterministically maps any raw managed session identifier onto the single canonical Lattice
 * persistent agent ID (`agent_<sha256('agent:session:' + id)[0..16]>`).
 * Returns `raw` trimmed unchanged when it already satisfies `PersistentAgentIdSchema`.
 */
export function toPersistentAgentId(raw: string): string {
  const trimmed = raw.trim();
  if (PersistentAgentIdSchema.safeParse(trimmed).success) {
    return trimmed;
  }
  return canonicalManagedAgentId(trimmed);
}

/**
 * Read-only derivation of the legacy pre-unification orchestration agent ID (`agent_<cleaned>` or
 * `agent_<sha256[0..24]>`) for looking up historical rows without mutating SQLite.
 */
export function legacyOrchestrationAgentId(raw: string): string {
  return legacyLiveBridgeAgentId(raw);
}

/**
 * Computes the legacy 2026-12-05 trial persistent agent ID scheme (`agent_<cleaned>` or
 * `agent_<sha256(raw)[0..24]>`) so historical rows written in v2 databases before commit
 * `450df079` resolve safely to their live managed sessions without crashing or losing rows.
 * Alias of `legacyOrchestrationAgentId` / `legacyLiveBridgeAgentId`.
 */
export function toLegacyPersistentAgentId(raw: string): string {
  return legacyLiveBridgeAgentId(raw);
}

/**
 * Read-only list of canonical + historical agent IDs for a managed session across all ID schemes,
 * used to read old orchestration rows without writing or auto-merging distinct agents.
 */
export function resolveSessionAgentIds(
  sessionId: string,
  hint?: { readonly teamId?: string; readonly participantId?: string },
): readonly string[] {
  return allCandidateAgentIdsForSession(sessionId, hint).map((c) => c.id);
}

/**
 * Returns true when `candidateAgentId` refers to `sessionId` directly, via its canonical
 * `agent_<16hex>` ID, or via any of the three legacy ID schemes (read-only).
 */
export function matchesManagedSessionAgentId(
  sessionId: string,
  candidateAgentId: string,
  hint?: { readonly teamId?: string; readonly participantId?: string },
): boolean {
  return matchesAgentIdForSession(sessionId, candidateAgentId, hint);
}

/**
 * Returns all known persistent agent IDs (original input + canonical + legacy aliases) that
 * unambiguously refer to the same underlying managed session. Fails closed on ambiguity
 * (never merges aliases from multiple distinct colliding sessions).
 */
export function listAgentIdAliases(
  agentId: string,
  sessions: readonly ManagedSessionLike[],
  wakeNegotiator?: WakeNegotiator,
  hintsBySessionId?: ReadonlyMap<string, { readonly teamId?: string; readonly participantId?: string }>,
): string[] {
  const trimmed = agentId.trim();
  if (!trimmed) return [];
  const aliases = new Set<string>([trimmed]);
  if (!PersistentAgentIdSchema.safeParse(trimmed).success) {
    aliases.add(toPersistentAgentId(trimmed));
    aliases.add(toLegacyPersistentAgentId(trimmed));
  }
  const resolved = resolvePersistentAgentId(trimmed, sessions, wakeNegotiator, hintsBySessionId);
  if (resolved.ok) {
    const session = resolved.session;
    aliases.add(session.id);
    const hint = hintsBySessionId?.get(session.id) ?? session;
    const candidates = [
      ...resolveSessionAgentIds(session.id, hint), ...(session.aliases ?? []),
      ...(wakeNegotiator?.aliasesForSession?.(session.id) ?? []),
    ];
    // Only invert an alias that resolves uniquely back to this session.
    for (const candidate of candidates) {
      const owner = resolvePersistentAgentId(candidate, sessions, wakeNegotiator, hintsBySessionId);
      if (owner.ok && owner.session.id === session.id) aliases.add(candidate);
    }
  } else if (resolved.reason === 'not_found') {
    const id = wakeNegotiator?.getCapability(trimmed)?.metadata?.managedSessionId;
    if (typeof id === 'string' && id) {
      aliases.add(id);
      for (const alias of [...resolveSessionAgentIds(id), ...(wakeNegotiator?.aliasesForSession?.(id) ?? [])]) aliases.add(alias);
    }
  }
  return [...aliases];
}

/**
 * Deterministic `exec_<16hex>` identifier for a managed session in SQLite `execution_sessions`.
 */
export function toExecutionSessionId(sessionId: string): string {
  return deterministicEntityId('exec', `session:${sessionId.trim()}`);
}

/**
 * Idempotently ensures the local `execution_hosts` row (`host_local`) and an `execution_sessions`
 * row exist for `agentId` + `session` so `RunTaskStore.createDispatch` foreign keys always hold.
 */
export function ensureExecutionSessionForManagedAgent(
  db: LatticeDb,
  agentId: string,
  session: ManagedSessionLike,
  now?: () => Date,
  options?: ExecutionSessionContextOptions,
): string {
  const nowIso = (now ? now() : new Date()).toISOString();
  const hostId = 'host_local';
  const execSessionId = options?.runId
    ? toExecutionSessionId(`${session.id}:run:${options.runId}`)
    : toExecutionSessionId(session.id);
  const provider: AllowedBackend = isAllowedBackend(session.provider) ? session.provider : 'local';
  const worktreeCwd = options?.worktreePath?.trim() || session.cwd?.trim() || 'local';
  const scopeHash = options?.contextScopeHash
    ?? sha256Hex(`scope:${options?.runId ?? 'global'}:${session.id}:${agentId}:${worktreeCwd}`);
  const access = session.config?.policy === 'review' ? 'read' : 'write';
  const capabilitiesJson = JSON.stringify(
    ExecutionHostCapabilitiesSchema.parse({
      protocolVersion: 1,
      platform: process.platform === 'win32' || process.platform === 'darwin' ? process.platform : 'linux',
      providers: [...ALLOWED_BACKENDS],
      supportsWorktrees: true,
      supportsJobCustody: process.platform === 'win32',
      allowedRoots: ['local'],
    }),
  );

  db.transaction((raw) => {
    raw
      .prepare(
        `INSERT OR IGNORE INTO execution_hosts(
          id, name, transport, endpoint, status, capabilities_json, last_seen_at, created_at, updated_at
        ) VALUES (?, 'Local Host', 'local_pipe', 'local:managed', 'online', ?, ?, ?, ?)`,
      )
      .run(hostId, capabilitiesJson, nowIso, nowIso, nowIso);

    const agentRow = raw.prepare('SELECT id FROM agents WHERE id = ?').get(agentId) as { id: string } | undefined;
    if (!agentRow) {
      const takenHandles = loadExistingHandles(raw);
      const handle = allocateUniqueHandle(session.title || session.id, takenHandles, agentId);
      const displayName = redactSecrets(session.title).trim().slice(0, 80) || 'Managed Agent';
      raw
        .prepare(
          `INSERT OR IGNORE INTO agents(
            id, handle, display_name, hue, persona, role_defaults_json, trust_tier,
            preferred_provider, status, config_version, created_at, updated_at
          ) VALUES (?, ?, ?, ?, '', '{"role":"edit","policy":"workspace","network":"off"}', 'standard', ?, 'active', 1, ?, ?)`,
        )
        .run(agentId, handle, displayName, deterministicHue(agentId), provider, nowIso, nowIso);
    }

    raw
      .prepare(
        `INSERT OR IGNORE INTO execution_sessions(
          id, agent_id, project_id, host_id, cwd, provider, mode, access,
          fencing_epoch, custody_state, state, agent_config_version, context_scope_hash,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, 'structured_turn', ?, 1, 'idle', 'idle', 1, ?, ?, ?)`,
      )
      .run(
        execSessionId,
        agentId,
        session.projectId ? toContractProjectId(session.projectId) : null,
        hostId,
        worktreeCwd,
        provider,
        access,
        scopeHash,
        nowIso,
        nowIso,
      );
  });

  return execSessionId;
}

/**
 * Deterministically maps any raw project identifier onto a valid `ProjectIdSchema` (`^proj_...`).
 * Returns `raw` unchanged when it already satisfies `ProjectIdSchema`.
 */
export function toContractProjectId(raw: string): string {
  const trimmed = raw.trim();
  if (ProjectIdSchema.safeParse(trimmed).success) {
    return trimmed;
  }
  const cleaned = trimmed
    .replace(/^proj_/i, '')
    .replace(/[^A-Za-z0-9._-]+/g, '-')
    .replace(/^[^A-Za-z0-9]+/, '')
    .slice(0, 128);
  const candidate = `proj_${cleaned}`;
  if (ProjectIdSchema.safeParse(candidate).success) {
    return candidate;
  }
  return `proj_${sha256Hex(raw).slice(0, 24)}`;
}

/**
 * Resolves either a real registered project ID or its `toContractProjectId(...)` contract ID back to the
 * canonical registered project ID in `projects`.
 */
export function resolveRealProjectId(
  contractOrRawProjectId: string,
  projects: readonly ProjectSummaryLike[],
): string | undefined {
  const target = contractOrRawProjectId.trim();
  if (!target) return undefined;
  const exact = projects.find((p) => p.id === target);
  if (exact) return exact.id;
  const byContract = projects.find((p) => toContractProjectId(p.id) === target);
  return byContract?.id;
}

/**
 * Derives trusted repository scope aliases (contract projectId, raw registered projectId, `repo:<id>`,
 * project name, and resolved local repository root) for a run's `projectId`.
 */
export function deriveTrustedRepoAliases(
  projectId: string | undefined,
  projects: readonly ProjectSummaryLike[],
  resolveRepositoryRoot?: (projectId: string) => string | undefined,
): string[] {
  const trimmed = projectId?.trim();
  if (!trimmed) return [];
  const aliases = new Set<string>([trimmed]);
  const realId = resolveRealProjectId(trimmed, projects);
  const matched = realId
    ? projects.find((p) => p.id === realId)
    : projects.find((p) => p.id === trimmed || toContractProjectId(p.id) === trimmed);
  if (matched) {
    if (matched.id.trim()) {
      aliases.add(matched.id.trim());
      aliases.add(`repo:${matched.id.trim()}`);
      aliases.add(toContractProjectId(matched.id.trim()));
    }
    if (matched.name.trim()) {
      aliases.add(matched.name.trim());
    }
    const rootPath = typeof matched.rootPath === 'string' && matched.rootPath.trim()
      ? matched.rootPath.trim()
      : resolveRepositoryRoot?.(matched.id)?.trim();
    if (rootPath) {
      aliases.add(rootPath);
    }
  } else if (resolveRepositoryRoot) {
    const rootPath = resolveRepositoryRoot(trimmed)?.trim();
    if (rootPath) {
      aliases.add(rootPath);
    }
  }
  return [...aliases];
}

/**
 * Returns true when `sessionId` matches `candidateAgentId` either directly, via canonical/legacy
 * persistent agent ID schemes, or via `WakeNegotiator` `managedSessionId` capability metadata.
 */
export function matchesSessionToAgentId(
  sessionId: string,
  candidateAgentId: string,
  wakeNegotiator?: WakeNegotiator,
  hint?: { readonly teamId?: string; readonly participantId?: string },
): boolean {
  const trimmedSession = sessionId.trim();
  const trimmedCandidate = candidateAgentId.trim();
  if (!trimmedSession || !trimmedCandidate) return false;
  if (matchesManagedSessionAgentId(trimmedSession, trimmedCandidate, hint)) {
    return true;
  }
  const cap = wakeNegotiator?.getCapability(trimmedCandidate);
  const metaSessionId = cap?.metadata?.managedSessionId;
  return typeof metaSessionId === 'string' && metaSessionId.trim() === trimmedSession;
}

function normalizeHandleBase(raw: string): string {
  const cleaned = redactSecrets(raw)
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  if (!cleaned) return 'agent';
  const prefixed = /^[a-z]/.test(cleaned) ? cleaned : `a-${cleaned}`;
  return prefixed.slice(0, 24).replace(/-+$/g, '') || 'agent';
}

function allocateUniqueHandle(baseSource: string, takenHandles: Set<string>, saltSource: string): string {
  const base = normalizeHandleBase(baseSource);
  if (!takenHandles.has(base) && AgentHandleSchema.safeParse(base).success) {
    takenHandles.add(base);
    return base;
  }

  for (let n = 2; n <= 99; n += 1) {
    const suffix = `-${n}`;
    const stem = base.slice(0, Math.max(1, 24 - suffix.length)).replace(/-+$/g, '') || 'a';
    const candidate = `${stem}${suffix}`;
    if (!takenHandles.has(candidate) && AgentHandleSchema.safeParse(candidate).success) {
      takenHandles.add(candidate);
      return candidate;
    }
  }

  const hash = sha256Hex(`${saltSource}:${base}`).slice(0, 16);
  const hashed = `a-${hash}`.slice(0, 24);
  if (!takenHandles.has(hashed) && AgentHandleSchema.safeParse(hashed).success) {
    takenHandles.add(hashed);
    return hashed;
  }

  for (let n = 1; n <= 10_000; n += 1) {
    const fallback = `a-${sha256Hex(`${saltSource}:${n}`).slice(0, 18)}`.slice(0, 24);
    if (!takenHandles.has(fallback) && AgentHandleSchema.safeParse(fallback).success) {
      takenHandles.add(fallback);
      return fallback;
    }
  }
  throw new Error('Unable to allocate unique agent handle');
}

function loadExistingHandles(raw: LatticeDb['rawDb']): Set<string> {
  const rows = raw.prepare('SELECT handle FROM agents').all() as Array<{ handle: string }>;
  return new Set(rows.map((r) => r.handle));
}

/**
 * Idempotently ensures the canonical owner reviewer identity (`agent_owner`) exists in `agents`
 * without colliding on `UNIQUE(handle)`, and registers its `notification_only` wake capability.
 */
export function ensureOwnerReviewAgent(
  db: LatticeDb,
  wakeNegotiator?: WakeNegotiator,
  now?: () => Date,
): string {
  const nowDate = now ? now() : new Date();
  const nowIso = nowDate.toISOString();
  const nowMs = nowDate.getTime();

  db.transaction((raw) => {
    const existing = raw
      .prepare('SELECT id FROM agents WHERE id = ?')
      .get(OWNER_REVIEW_AGENT_ID) as { id: string } | undefined;
    if (existing) return;

    const takenHandles = loadExistingHandles(raw);
    const handle = allocateUniqueHandle(OWNER_DEFAULT_HANDLE, takenHandles, OWNER_REVIEW_AGENT_ID);
    const roleDefaultsJson = JSON.stringify({ role: 'review', policy: 'review', network: 'off' });

    raw
      .prepare(
        `INSERT OR IGNORE INTO agents(
          id, handle, display_name, hue, persona, role_defaults_json, trust_tier,
          preferred_provider, status, config_version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        OWNER_REVIEW_AGENT_ID,
        handle,
        'Owner',
        OWNER_DEFAULT_HUE,
        'Human workspace owner reviewer.',
        roleDefaultsJson,
        'trusted',
        'local',
        'active',
        1,
        nowIso,
        nowIso,
      );
  });

  wakeNegotiator?.registerCapability(OWNER_REVIEW_AGENT_ID, {
    mode: 'notification_only',
    metadata: { owner: true, title: 'Owner' },
    nowMs,
  });

  return OWNER_REVIEW_AGENT_ID;
}

/**
 * Synchronizes non-cursor managed sessions into the non-authoritative SQLite `agents` registry
 * and registers their live `WakeCapability` (`native_managed` or `disconnected` if archived) when
 * `wakeNegotiator` is supplied. Never collides on `UNIQUE(handle)` with pre-existing shadow rows.
 */
export function syncManagedAgentsToRegistry(input: {
  readonly db: LatticeDb;
  readonly wakeNegotiator?: WakeNegotiator;
  readonly sessions: readonly ManagedSessionLike[];
  readonly now?: () => Date;
}): SyncedManagedAgent[] {
  const { db, wakeNegotiator, sessions, now } = input;
  const nowDate = now ? now() : new Date();
  const nowIso = nowDate.toISOString();
  const nowMs = nowDate.getTime();

  const allowedSessions: Array<{
    readonly session: ManagedSessionLike;
    readonly provider: AllowedBackend;
    readonly agentId: string;
    readonly safeTitle: string;
    readonly displayName: string;
    readonly status: 'active' | 'archived';
    readonly wakeMode: WakeCapabilityMode;
  }> = [];

  for (const session of sessions) {
    if (session.provider === 'cursor' || !isAllowedBackend(session.provider)) {
      continue;
    }
    const agentId = toPersistentAgentId(session.id);
    const safeTitle = redactSecrets(session.title).trim().slice(0, 120) || 'Managed Agent';
    const displayName = safeTitle.slice(0, 80) || 'Managed Agent';
    const status = session.archivedAt ? 'archived' : 'active';
    const wakeMode: WakeCapabilityMode = session.archivedAt ? 'disconnected' : 'native_managed';
    allowedSessions.push({
      session,
      provider: session.provider,
      agentId,
      safeTitle,
      displayName,
      status,
      wakeMode,
    });
  }

  db.transaction((raw) => {
    const existingRows = raw.prepare('SELECT id, handle FROM agents').all() as Array<{ id: string; handle: string }>;
    const existingIds = new Set(existingRows.map((r) => r.id));
    const takenHandles = new Set(existingRows.map((r) => r.handle));

    const insertStmt = raw.prepare(
      `INSERT OR IGNORE INTO agents(
        id, handle, display_name, hue, persona, role_defaults_json, trust_tier,
        preferred_provider, status, config_version, created_at, updated_at, archived_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const updateStmt = raw.prepare(
      'UPDATE agents SET display_name = ?, status = ?, updated_at = ?, archived_at = ? WHERE id = ?',
    );

    for (const entry of allowedSessions) {
      const { session, provider, agentId, displayName, status } = entry;
      const archivedAt = session.archivedAt ?? null;
      if (!existingIds.has(agentId)) {
        const handle = allocateUniqueHandle(session.title || session.id, takenHandles, session.id);
        const rawHue = session.config?.hue;
        const hue = typeof rawHue === 'number' && Number.isInteger(rawHue) && rawHue >= 0 && rawHue <= 359
          ? rawHue
          : deterministicHue(agentId);
        const persona = redactSecrets(session.config?.persona ?? '').slice(0, 4000);
        const roleDefaultsJson = JSON.stringify({
          role: session.config?.role ?? 'edit',
          policy: session.config?.policy ?? 'workspace',
          network: session.config?.network ?? 'off',
        });
        insertStmt.run(
          agentId,
          handle,
          displayName,
          hue,
          persona,
          roleDefaultsJson,
          'standard',
          provider,
          status,
          1,
          session.createdAt ?? nowIso,
          nowIso,
          archivedAt,
        );
        existingIds.add(agentId);
      } else {
        updateStmt.run(displayName, status, nowIso, archivedAt, agentId);
      }
    }
  });

  const synced: SyncedManagedAgent[] = [];
  for (const entry of allowedSessions) {
    const { session, provider, agentId, safeTitle, wakeMode } = entry;
    wakeNegotiator?.registerCapability(agentId, {
      mode: wakeMode,
      metadata: {
        managedSessionId: session.id,
        provider,
        title: safeTitle,
      },
      nowMs,
    });
    synced.push({
      agentId,
      managedSessionId: session.id,
      title: safeTitle,
      provider,
      ...(session.projectId ? { projectId: session.projectId } : {}),
      execution: session.execution ?? 'idle',
      wakeMode,
    });
  }

  return synced;
}

export type PersistentAgentSessionResolution =
  | {
      readonly ok: true;
      readonly id: string;
      readonly canonicalAgentId: string;
      readonly scheme: AgentIdResolutionScheme;
      readonly session: ManagedSessionLike;
    }
  | {
      readonly ok: false;
      readonly reason: 'not_found';
    }
  | {
      readonly ok: false;
      readonly reason: 'ambiguous';
      readonly candidates: readonly AgentIdResolutionCandidate[];
    };

export type PersistentAgentIdResolution = PersistentAgentSessionResolution;

/**
 * Structured shared Stage 3 + Stage 7 resolver from a persistent/legacy `agent_*` identifier
 * to its live `ManagedSessionLike`:
 * - Unique match -> `{ ok: true, id, canonicalAgentId, scheme, session }`
 * - Absent -> `{ ok: false, reason: 'not_found' }`
 * - Multiple distinct agents -> `{ ok: false, reason: 'ambiguous', candidates }` (NEVER picks first match)
 */
export function resolvePersistentAgentId(
  agentId: string,
  sessions: readonly ManagedSessionLike[],
  wakeNegotiator?: WakeNegotiator,
  hintsBySessionId?: ReadonlyMap<string, { readonly teamId?: string; readonly participantId?: string }>,
): PersistentAgentSessionResolution {
  const trimmed = agentId.trim();
  if (!trimmed) {
    return { ok: false, reason: 'not_found' };
  }
  const cap = wakeNegotiator?.getCapability(trimmed);
  const rawMetaSessionId = cap?.metadata?.managedSessionId;
  const wakeMetadataTargetId = typeof rawMetaSessionId === 'string' && rawMetaSessionId.trim().length > 0
    ? rawMetaSessionId.trim()
    : undefined;

  const result = resolveAgentIdTarget(trimmed, sessions, {
    ...(wakeMetadataTargetId ? { wakeMetadataTargetId } : {}),
    ...(hintsBySessionId ? { hintsByTargetId: hintsBySessionId } : {}),
  });
  if (!result.ok) {
    return result;
  }
  const session = sessions.find((s) => s.id === result.id);
  if (!session) {
    return { ok: false, reason: 'not_found' };
  }
  return {
    ...result,
    session,
  };
}

/**
 * Resolves a persistent `agent_*` identifier back to its live `ManagedSessionLike`, checking
 * `WakeNegotiator` capability metadata first before falling back to direct/canonical/legacy ID matching.
 * Returns `undefined` when absent OR ambiguous (never silently picks the first match); callers needing
 * diagnostic errors should use `resolvePersistentAgentId`.
 */
export function fromPersistentAgentId(
  agentId: string,
  sessions: readonly ManagedSessionLike[],
  wakeNegotiator?: WakeNegotiator,
  hintsBySessionId?: ReadonlyMap<string, { readonly teamId?: string; readonly participantId?: string }>,
): ManagedSessionLike | undefined {
  const resolved = resolvePersistentAgentId(agentId, sessions, wakeNegotiator, hintsBySessionId);
  return resolved.ok ? resolved.session : undefined;
}

/** Extracts a concise redacted human-readable summary from a mailbox `payloadJson` string. */
export function extractMailboxPayloadSummary(payloadJson: string, maxChars = 300): string {
  let extracted = payloadJson;
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (typeof parsed === 'string') {
      extracted = parsed;
    } else if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const obj = parsed as Record<string, unknown>;
      const preferred = [obj.text, obj.summary, obj.message, obj.body, obj.reason]
        .find((v): v is string => typeof v === 'string' && v.trim().length > 0);
      if (preferred) {
        extracted = preferred;
      } else {
        extracted = JSON.stringify(obj);
      }
    }
  } catch {
    // Non-JSON payload string: redact raw text directly.
  }
  const safe = redactSecrets(extracted).replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
  return safe.slice(0, maxChars);
}

/**
 * What a routed review finding adds to its wake (2026-12-10): its evidence, file and id, so the agent woken to fix it
 * can find it and report the fix with swarm_report_fix; for that report (fixReport), what the reviewer or the
 * Coordinator does next: check the fix and resolve the finding, or send it back. Empty for any other message.
 */
export function reviewFindingWakeDetail(payloadJson: string): string {
  let obj: Record<string, unknown>;
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return '';
    obj = parsed as Record<string, unknown>;
  } catch {
    return '';
  }
  const findingId = typeof obj.findingId === 'string' ? obj.findingId.trim() : '';
  if (!findingId) return '';
  const clean = (v: unknown, max: number) => (typeof v === 'string' ? redactSecrets(v).replace(/\s+/g, ' ').trim().slice(0, max) : '');
  const evidence = clean(obj.evidence, 400);
  const range = obj.fileRange as { path?: unknown; startLine?: unknown; endLine?: unknown } | undefined;
  const file = range && typeof range.path === 'string' ? `${clean(range.path, 200)}${typeof range.startLine === 'number' ? `:${range.startLine}${typeof range.endLine === 'number' && range.endLine !== range.startLine ? `-${range.endLine}` : ''}` : ''}` : '';
  const id = clean(findingId, 120);
  // the fixer reports; the reviewer (or the Coordinator) checks and resolves (Nebula's review, 2026-12-10)
  if (obj.fixReport === true) {
    return ` Finding ${id}: check the fix in that agent's copy. If it holds, resolve it with swarm_resolve_finding (findingId ${id}, status fixed); if not, send it back with swarm_route_finding.`;
  }
  return [
    evidence ? ` Evidence: ${evidence}` : '',
    file ? ` File: ${file}.` : '',
    ` Finding ${id}: fix it in your copy, then report it with swarm_report_fix (findingId ${id}). The reviewer checks your fix and resolves the finding; do not resolve it yourself.`,
  ].join('');
}

/**
 * Deterministic persistent agent ID for an external MCP principal (e.g. `'aura'` -> `'agent_ext_aura'`).
 */
export function toExternalMcpAgentId(principalId: string): string {
  const cleaned = principalId
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48);
  const candidate = `agent_ext_${cleaned || 'mcp'}`;
  if (PersistentAgentIdSchema.safeParse(candidate).success) {
    return candidate;
  }
  return `agent_ext_${sha256Hex(principalId).slice(0, 16)}`;
}

/**
 * Idempotently ensures an external MCP principal (such as Aura) exists in SQLite `agents` and
 * registers its `WakeCapability` (`notification_only` by default) with `externalPrincipal` metadata.
 */
export function ensureExternalMcpPrincipalAgent(input: {
  readonly db: LatticeDb;
  readonly wakeNegotiator?: WakeNegotiator;
  readonly principalId: string;
  readonly displayName?: string;
  readonly mode?: WakeCapabilityMode;
  readonly maxBatchBytes?: number;
  readonly now?: () => Date;
}): string {
  const principalId = input.principalId.trim().toLowerCase();
  if (!principalId) {
    throw new OrchestrationV2FacadeError('INVALID_INPUT', 'External MCP principalId must be non-empty.');
  }
  const agentId = toExternalMcpAgentId(principalId);
  const nowDate = input.now ? input.now() : new Date();
  const nowIso = nowDate.toISOString();
  const nowMs = nowDate.getTime();
  const displayName = redactSecrets(input.displayName?.trim() || principalId).slice(0, 80) || 'External MCP Client';
  const mode: WakeCapabilityMode = input.mode ?? 'notification_only';

  input.db.transaction((raw) => {
    const existing = raw.prepare('SELECT id FROM agents WHERE id = ?').get(agentId) as { id: string } | undefined;
    if (existing) return;
    const takenHandles = loadExistingHandles(raw);
    const handle = allocateUniqueHandle(`${principalId}-ext`, takenHandles, agentId);
    const roleDefaultsJson = JSON.stringify({ role: 'coordinate', policy: 'review', network: 'off' });
    raw
      .prepare(
        `INSERT OR IGNORE INTO agents(
          id, handle, display_name, hue, persona, role_defaults_json, trust_tier,
          preferred_provider, status, config_version, created_at, updated_at
        ) VALUES (?, ?, ?, ?, '', ?, 'standard', 'local', 'active', 1, ?, ?)`,
      )
      .run(agentId, handle, displayName, deterministicHue(agentId), roleDefaultsJson, nowIso, nowIso);
  });

  input.wakeNegotiator?.registerCapability(agentId, {
    mode,
    ...(input.maxBatchBytes !== undefined ? { maxBatchBytes: input.maxBatchBytes } : {}),
    metadata: {
      externalPrincipal: principalId,
      title: displayName,
    },
    nowMs,
  });

  return agentId;
}

const DEFAULT_SCOPED_PROVIDER_ORDER: readonly AllowedBackend[] = ['codex', 'claude', 'antigravity', 'local'];

function buildScopedWorktreeHandle(label: string | undefined, idempotencyKey: string): string {
  const suffix = sha256Hex(idempotencyKey).slice(0, 8);
  const cleaned = redactSecrets(label ?? 'worker')
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '');
  const prefixed = /^[a-z]/.test(cleaned) ? cleaned : `w-${cleaned || 'scoped'}`;
  const stem = prefixed.slice(0, 14).replace(/-+$/g, '') || 'w';
  return `${stem}-${suffix}`;
}

async function resolveScopedProviderAndModel(
  managed: ManagedWakeTarget,
  requestedProvider: AllowedBackend | undefined,
  reviewedChoices?: readonly ReviewedMember[],
): Promise<{ readonly provider: AllowedBackend; readonly model: string }> {
  if (requestedProvider === ('cursor' as unknown)) {
    throw new OrchestrationV2FacadeError('FORBIDDEN', 'Retired provider cursor is not permitted.');
  }
  const candidates: readonly AllowedBackend[] = requestedProvider ? [requestedProvider] : DEFAULT_SCOPED_PROVIDER_ORDER;
  let lastReason: string | undefined;

  for (const candidate of candidates) {
    if (reviewedChoices && !reviewedChoices.some(choice => choice.provider === candidate)) continue;
    if (!requestedProvider && (candidate === 'grok' || candidate === 'opencode')) {
      continue;
    }
    const catalog = managed.catalog ? await managed.catalog(candidate).catch(() => undefined) : undefined;
    const selected = reviewedChoices?.find(choice => choice.provider === candidate)?.model;
    if (selected) {
      if (!catalog || catalog.unavailable || !catalog.models.some(m => m.id === selected)) {
        throw new OrchestrationV2FacadeError('CONFLICT', 'The reviewed model is unavailable. Refresh models and review the team again.');
      }
      return { provider: candidate, model: selected };
    }
    if (catalog && !catalog.unavailable) {
      const fromCatalog = catalog.defaults?.model
        ?? catalog.models.find((m) => m.aliases?.includes('default'))?.id
        ?? catalog.models[0]?.id;
      if (fromCatalog) {
        return { provider: candidate, model: fromCatalog };
      }
    } else if (catalog?.unavailable) {
      lastReason = catalog.unavailable;
    }
    const fromCli = managed.cliDefaults?.(candidate)?.model;
    if (fromCli) {
      return { provider: candidate, model: fromCli };
    }
  }

  const providerLabel = requestedProvider ? runtimeLabel(requestedProvider) : 'any runtime';
  const detail = lastReason ? ` (${redactSecrets(lastReason).slice(0, 200)})` : '';
  throw new OrchestrationV2FacadeError(
    'UNAVAILABLE',
    `No configured model is available for ${providerLabel} on this PC${detail}, so a new agent on it can’t join. Pick another runtime, or set it up in Agents first.`,
  );
}

export { roleItTakes };

const liveAgentDefaultsByDb = new WeakMap<object, () => AgentDefaults | undefined>();
const liveAgentDefaultsByManaged = new WeakMap<object, () => AgentDefaults | undefined>();

/** Reads the authoritative live `agentDefaults` registered for a Swarm orchestration DB or ManagedSessions instance. */
export function getLiveAgentDefaultsForSwarm(sources: {
  readonly db?: object | undefined;
  readonly managed?: object | undefined;
}): AgentDefaults | undefined {
  if (sources.db) {
    const getter = liveAgentDefaultsByDb.get(sources.db);
    if (getter) return getter();
  }
  if (sources.managed) {
    const getter = liveAgentDefaultsByManaged.get(sources.managed);
    if (getter) return getter();
  }
  return undefined;
}

/**
 * A swarm's new agent configured as the app configures any new managed agent (the Swarm redesign, 2026-12-09, the owner’s
 * standing rule that a Trusted agent has every tool its runtime has, in every role, on every runtime): delegates
 * directly to `shared/swarm-permissions.ts` (`resolveSwarmAgentConfig`) so preview and provisioning cannot drift.
 */
export function scopedAgentConfig(
  provider: AllowedBackend,
  model: string,
  asked: WorkRole,
  req: Pick<ScopedWorkerProvisionRequest, 'access' | 'network'>,
  defaults: AgentDefaults | undefined,
): ManagedConfig {
  const resolved = resolveSwarmAgentConfig(provider, model, asked, req, defaults);
  if (!resolved.ok) {
    throw new OrchestrationV2FacadeError('CONFLICT', resolved.reason);
  }
  return resolved.config;
}

/**
 * Creates the production R11a/R11b scoped worker and scoped Lead provisioner backed by the app's
 * real `ManagedSessions` (configured as any new managed agent: scopedAgentConfig; zero auto-turn on Draft) and real
 * `WorktreeService` / `WorktreePrepPool` isolation, with full rollback on mid-step failure.
 */
export function createProductionScopedWorkerProvisioner(
  deps: ProductionScopedWorkerProvisionerDeps,
): ScopedWorkerProvisioner {
  if (deps.getAgentDefaults) {
    const db = deps.getDb?.();
    if (db) liveAgentDefaultsByDb.set(db, deps.getAgentDefaults);
    const managed0 = deps.getManaged?.();
    if (managed0) liveAgentDefaultsByManaged.set(managed0, deps.getAgentDefaults);
  }
  return async (req: ScopedWorkerProvisionRequest): Promise<ScopedWorkerProvisionResult> => {
    const managed = deps.getManaged();
    if (!managed || typeof managed.create !== 'function') {
      throw new OrchestrationV2FacadeError(
        'UNAVAILABLE',
        'Managed sessions service is unavailable for scoped worker provisioning.',
      );
    }

    const worktrees = deps.getWorktrees();
    const existing = managed.sessionForKey?.(req.idempotencyKey);
    if (existing) {
      if (req.reviewedChoices && !req.reviewedChoices.some(choice => withinReviewedPermissions(choice, existing))) {
        throw new OrchestrationV2FacadeError('CONFLICT', 'The existing worker no longer matches the reviewed Ground rules.');
      }
      if (existing.provider === 'cursor') {
        throw new OrchestrationV2FacadeError('FORBIDDEN', 'Retired provider cursor is not permitted.');
      }
      if (existing.archivedAt) {
        throw new OrchestrationV2FacadeError('UNAVAILABLE', `Provisioned scoped worker ${existing.id} is archived.`);
      }
      const db = deps.getDb?.();
      if (db) {
        syncManagedAgentsToRegistry({
          db,
          wakeNegotiator: deps.getWakeNegotiator?.(),
          sessions: [existing],
          now: deps.now,
        });
      }
      const existingWorktree = (existing.cwd ?? req.worktreePath ?? '').trim();
      const existingBranch = existingWorktree ? worktrees?.describe?.(existingWorktree)?.branch : undefined;
      return {
        session: existing,
        worktreePath: existingWorktree,
        ...(existingBranch ? { branch: existingBranch } : {}),
      };
    }

    const asked: WorkRole = req.role ?? (req.policy === 'review' ? 'review' : 'edit');
    const { provider, model } = await resolveScopedProviderAndModel(managed, req.provider, req.reviewedChoices);
    const reviewed = req.reviewedChoices?.find(choice => choice.provider === provider);
    if (req.reviewedChoices && !reviewed) throw new OrchestrationV2FacadeError('CONFLICT', 'This runtime was not reviewed for this role.');
    const config: ManagedConfig = reviewed
      ? { ...reviewed.config, model, trustRuntime: true }
      : scopedAgentConfig(provider, model, asked, req, deps.getAgentDefaults?.());

    const activeProjects = deps.getProjects().filter((p) => !p.archived);
    const realProjectId = req.projectId ? resolveRealProjectId(req.projectId, activeProjects) : undefined;
    if (req.projectId && !realProjectId) {
      throw new OrchestrationV2FacadeError(
        'INVALID_INPUT',
        `Project "${req.projectId}" is not registered in Lattice Aspect.`,
      );
    }
    const project = realProjectId ? activeProjects.find((p) => p.id === realProjectId) : undefined;
    const projectRoot = project?.rootPath ?? (realProjectId ? deps.resolveRepositoryRoot?.(realProjectId) : undefined);
    if (realProjectId && !projectRoot) {
      throw new OrchestrationV2FacadeError(
        'INVALID_INPUT',
        `Project "${realProjectId}" has no local repository root path.`,
      );
    }

    // Pre-flight admission check BEFORE creating a git worktree so invalid configs leave nothing on disk.
    managed.checkCreate?.(projectRoot, [{ provider, config }]);

    let workRoot = req.worktreePath?.trim() || undefined;
    let branch: string | undefined;
    let createdWorktree: { readonly path: string; readonly branch: string } | undefined;

    if (projectRoot) {
      if (!worktrees) {
        throw new OrchestrationV2FacadeError(
          'UNAVAILABLE',
          'WorktreeService is unavailable; cannot isolate scoped worker worktree.',
        );
      }
      if (!workRoot) {
        const teamKey = `swarm:${req.runId}`;
        const handle = buildScopedWorktreeHandle(req.label, req.idempotencyKey);
        const ensured = await worktrees.ensure({ projectRoot, teamKey, handle });
        workRoot = ensured.cwd;
        branch = ensured.branch;
        createdWorktree = { path: ensured.path, branch: ensured.branch };
      } else {
        if (worktrees.isAgentWorktree && !worktrees.isAgentWorktree(workRoot, projectRoot)) {
          throw new OrchestrationV2FacadeError(
            'FORBIDDEN',
            'Provided worktreePath is not an isolated agent worktree of this project.',
          );
        }
        branch = worktrees.describe?.(workRoot)?.branch;
      }
    }

    let createdSessionId: string | undefined;
    let cleanedUp = false;
    const cleanup = async (): Promise<void> => {
      if (cleanedUp) return;
      cleanedUp = true;
      if (createdSessionId) {
        // A retained session (including a failed send with history) still owns its folder.
        try {
          if (!managed.withdraw?.(createdSessionId, deps.getTeamMemberSessionIds?.() ?? new Set<string>())) return;
        } catch {
          return;
        }
      }
      if (createdWorktree && worktrees) {
        try {
          await worktrees.discard(createdWorktree);
        } catch {
          // Best-effort cleanup of newly created untouched worktree.
        }
      }
    };

    try {
      const safeLabel = redactSecrets(req.label?.trim() || 'Scoped Worker').slice(0, 60) || 'Scoped Worker';
      const session = managed.create({
        idempotencyKey: req.idempotencyKey,
        provider,
        title: `Swarm · ${safeLabel}`,
        ...(realProjectId ? { projectId: realProjectId } : {}),
        ...(workRoot ? { workRoot } : {}),
        config,
      });
      createdSessionId = session.id;

      const db = deps.getDb?.();
      if (db) {
        syncManagedAgentsToRegistry({
          db,
          wakeNegotiator: deps.getWakeNegotiator?.(),
          sessions: [session],
          now: deps.now,
        });
      }

      const resolvedWorktreePath = (workRoot ?? session.cwd ?? '').trim();
      if (!resolvedWorktreePath) {
        throw new OrchestrationV2FacadeError(
          'UNAVAILABLE',
          'Provisioned scoped worker has no isolated working directory.',
        );
      }

      return {
        session,
        worktreePath: resolvedWorktreePath,
        ...(branch ? { branch } : {}),
        cleanup,
      };
    } catch (err) {
      await cleanup();
      throw err;
    }
  };
}

/**
 * Creates a live `WakeDispatchAdapter` that delivers swarm mailbox wakes into `ManagedSessions.send(...)`
 * for `native_managed` / `external_auto` agents AND metadata-only notifications for `notification_only`
 * external MCP principals, while respecting global Pause Everything holds, live RunGrant validity,
 * rejecting retired `'cursor'` sessions, and never leaking unhandled rejections.
 */
export function createManagedWakeDispatchAdapter(deps: ManagedWakeDispatchAdapterDeps): WakeDispatchAdapter {
  return {
    dispatch: async ({ message, capability, isSubmissionCurrent }: WakeDispatchRequest): Promise<WakeDispatchResult> => {
      const isNotifyOnly = capability.mode === 'notification_only';
      const holdReason = deps.getPause?.()?.holding();
      if (holdReason) {
        return {
          outcome: isNotifyOnly ? 'failed' : 'queued_for_pull',
          mode: capability.mode,
          detail: redactSecrets(holdReason).slice(0, MAX_DETAIL_CHARS),
        };
      }
      if (message.runId && deps.isRunBlocked?.(message.runId)) {
        return {
          outcome: isNotifyOnly ? 'failed' : 'queued_for_pull',
          mode: capability.mode,
          detail: 'Run is stopped or paused; wake held.',
        };
      }
      if (message.runId) {
        try {
          if (deps.isAgentRemoved?.(message.runId, message.recipientAgentId)) {
            return {
              outcome: 'failed',
              mode: capability.mode,
              detail: 'Recipient agent has been removed from this run.',
            };
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          return {
            outcome: 'failed',
            mode: capability.mode,
            detail: redactSecrets(msg).slice(0, MAX_DETAIL_CHARS),
          };
        }
        if (deps.validateRunGrant) {
          try {
            const grantRefusal = deps.validateRunGrant({
              runId: message.runId,
              agentId: message.recipientAgentId,
              kind: message.kind,
              senderKind: message.senderKind,
              messageId: message.id,
              ...(message.taskId ? { taskId: message.taskId } : {}),
              ...(deps.now ? { nowMs: deps.now().getTime() } : {}),
            });
            if (grantRefusal) {
              return {
                outcome: 'failed',
                mode: capability.mode,
                detail: redactSecrets(grantRefusal).slice(0, MAX_DETAIL_CHARS),
              };
            }
          } catch (err) {
            const msg = err instanceof Error ? err.message : String(err);
            return {
              outcome: 'failed',
              mode: capability.mode,
              detail: redactSecrets(msg).slice(0, MAX_DETAIL_CHARS),
            };
          }
        }
      }

      // Production notification-only wake route for external MCP principals: metadata only, never starts a turn!
      if (isNotifyOnly) {
        const notice: ExternalWakeNotification = {
          agentId: message.recipientAgentId,
          mailboxMessageId: message.id,
          kind: message.kind,
          ...(message.runId ? { runId: message.runId } : {}),
          ...(message.taskId ? { taskId: message.taskId } : {}),
          ...(message.dispatchId ? { dispatchId: message.dispatchId } : {}),
          mode: 'notification_only',
          createdAt: message.createdAt,
        };
        if (deps.deliverNotification) {
          try {
            const res = await deps.deliverNotification(notice, capability);
            if (res && res.delivered === false) {
              return {
                outcome: 'failed',
                mode: 'notification_only',
                detail: redactSecrets(res.detail ?? 'External notification delivery failed.').slice(0, MAX_DETAIL_CHARS),
              };
            }
            return {
              outcome: 'notified',
              mode: 'notification_only',
              detail: redactSecrets(res?.detail ?? 'Notification emitted without claiming turn execution.').slice(0, MAX_DETAIL_CHARS),
            };
          } catch (error) {
            const msg = error instanceof Error ? error.message : String(error);
            return {
              outcome: 'failed',
              mode: 'notification_only',
              detail: redactSecrets(msg).slice(0, MAX_DETAIL_CHARS),
            };
          }
        }
        return {
          outcome: 'notified',
          mode: 'notification_only',
          detail: 'Notification recorded; message retained pending for pull.',
        };
      }

      const managed = deps.getManaged();
      const resolved = managed
        ? resolvePersistentAgentId(
            message.recipientAgentId,
            managed.list(),
            deps.getWakeNegotiator(),
          )
        : undefined;
      if (resolved && !resolved.ok && resolved.reason === 'ambiguous') {
        return {
          outcome: 'failed',
          mode: capability.mode,
          detail: redactSecrets(formatAmbiguousAgentIdError(message.recipientAgentId, resolved.candidates)).slice(0, MAX_DETAIL_CHARS),
        };
      }

      if (!managed || !resolved || !resolved.ok || resolved.session.archivedAt) {
        return {
          outcome: 'queued_for_pull',
          mode: 'disconnected',
          detail: 'Target managed session is unavailable or archived.',
        };
      }
      const session = resolved.session;

      if (session.provider === 'cursor') {
        return {
          outcome: 'failed',
          mode: capability.mode,
          detail: 'Retired provider cursor is not permitted.',
        };
      }

      const summary = extractMailboxPayloadSummary(message.payloadJson, MAX_WAKE_PROMPT_CHARS - 256);
      const sender = redactSecrets(message.senderId).slice(0, 120);
      const text = `[Swarm Mailbox · ${message.kind} · from ${sender}] ${summary}${reviewFindingWakeDetail(message.payloadJson)}`.slice(0, MAX_WAKE_PROMPT_CHARS);

      const isInitialAttempt = !message.operationId || message.operationId === `op_mail_${message.id}`;
      const idempotencyKey = isInitialAttempt
        ? `swarm-mail:${message.id}`
        : `swarm-mail:${message.id}:op:${message.operationId}`;

      let refused = false;
      try {
        const sent = await managed.send(
          session.id,
          { idempotencyKey, text },
          {
            onlyIf: () => {
              refused = true;
              if (isSubmissionCurrent?.() === false) return 'Wake stopped or superseded during submission.';
              const paused = deps.getPause?.()?.holding();
              if (paused) return paused;
              if (message.runId && deps.isRunBlocked?.(message.runId)) {
                return 'Run is stopped or paused.';
              }
              if (message.runId && deps.isAgentRemoved?.(message.runId, message.recipientAgentId)) {
                return 'Recipient agent was removed from this run.';
              }
              if (message.runId && deps.validateRunGrant) {
                const grantRefusal = deps.validateRunGrant({
                  runId: message.runId,
                  agentId: message.recipientAgentId,
                  kind: message.kind,
                  senderKind: message.senderKind,
                  messageId: message.id,
                  ...(message.taskId ? { taskId: message.taskId } : {}),
                  ...(deps.now ? { nowMs: deps.now().getTime() } : {}),
                });
                if (grantRefusal) return grantRefusal;
              }
              refused = false;
              return undefined;
            },
            messageOrigin: 'swarm',
          },
        );
        if (sent && typeof sent === 'object' && 'delivery' in sent) {
          const { delivery, settled, uncertain } = sent as { delivery?: unknown; settled?: boolean; uncertain?: boolean };
          if (uncertain || delivery === 'unknown' || (delivery === 'cancelled' && settled === false)) {
            return { outcome: 'failed', mode: capability.mode, uncertain: true, detail: 'Managed wake outcome unconfirmed.' };
          }
          if (delivery === 'failed' || delivery === 'cancelled') {
            const errText = (sent as { error?: unknown }).error;
            return {
              outcome: 'failed',
              mode: capability.mode,
              ...(refused && delivery === 'cancelled' && settled === true && uncertain === false ? { preSubmitRefusal: true } : {}),
              detail: redactSecrets(String(errText ?? `Managed delivery ${String(delivery)}`)).slice(0, MAX_DETAIL_CHARS),
            };
          }
        }
        if (sent && typeof sent === 'object' && 'id' in sent && typeof (sent as { id?: unknown }).id === 'string') {
          if (isSubmissionCurrent?.() === false) return { outcome: 'failed', mode: capability.mode, uncertain: true, detail: 'Wake stopped or superseded.' };
          deps.onWakeActionDispatched?.({
            ...(message.runId ? { runId: message.runId } : {}),
            agentId: message.recipientAgentId,
            managedSessionId: session.id,
            actionId: (sent as { id: string }).id,
            messageId: message.id,
          });
        }
        return {
          outcome: 'delivered',
          mode: capability.mode,
          detail: 'Dispatched to managed session.',
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return {
          outcome: 'failed',
          mode: capability.mode,
          ...(refused ? { preSubmitRefusal: true } : {}),
          detail: redactSecrets(msg).slice(0, MAX_DETAIL_CHARS),
        };
      }
    },
  };
}

function mapSeverityToIssueFields(severity: ReviewFindingSeverity): { readonly type: IssueType; readonly priority: IssuePriority } {
  switch (severity) {
    case 'blocking_defect':
      return { type: 'bug', priority: 'high' };
    case 'follow_up_task':
      return { type: 'improvement', priority: 'medium' };
    case 'advisory':
      return { type: 'improvement', priority: 'low' };
  }
}

/**
 * Creates a live `BacklogIssueCreator` adapter that routes swarm review findings into
 * Lattice Aspect's `IssueService` with deterministic idempotency keys (`swarm-finding:<findingId>`).
 */
export function createIssueServiceBacklogAdapter(deps: IssueServiceBacklogAdapterDeps): BacklogIssueCreator {
  return (request: ReviewFindingRouteToIssueRequest): ReviewFindingRouteResult => {
    const issues = deps.getIssues();
    if (!issues) {
      throw new OrchestrationV2FacadeError('UNAVAILABLE', 'Issues module is disabled.');
    }

    const realProjectId = resolveRealProjectId(request.projectId, deps.getProjects());
    if (!realProjectId) {
      throw new OrchestrationV2FacadeError('INVALID_INPUT', 'Project is not registered in Lattice Aspect.');
    }

    const { type, priority } = mapSeverityToIssueFields(request.severity);
    const safeTitle = redactSecrets(request.title || request.finding.summary).trim().slice(0, 200) || 'Swarm review finding';
    const descriptionParts: string[] = [
      `Routed from Lattice Aspect swarm review \`${request.finding.reviewId}\` (finding \`${request.finding.id}\`).`,
      `Revision: ${redactSecrets(request.revisionRef)}`,
      `Severity: ${request.severity}`,
      `Criterion: ${redactSecrets(request.finding.criterionRef)}`,
      '',
      'Summary:',
      redactSecrets(request.finding.summary),
      '',
      'Evidence:',
      redactSecrets(request.finding.evidence),
    ];
    if (request.finding.fileRange) {
      descriptionParts.push(
        '',
        `File: ${redactSecrets(request.finding.fileRange.path)}:${request.finding.fileRange.startLine}-${request.finding.fileRange.endLine}`,
      );
    }
    if (request.annotation) {
      descriptionParts.push(
        '',
        `Annotation ${request.annotation.id} (${redactSecrets(request.annotation.filePath)}:${request.annotation.startLine}-${request.annotation.endLine}):`,
        redactSecrets(request.annotation.body),
      );
    }

    const description = descriptionParts.join('\n').slice(0, MAX_ISSUE_DESCRIPTION_CHARS);
    const acceptanceCriterion = redactSecrets(request.finding.criterionRef).trim().slice(0, 500);
    const idempotencyKey = `swarm-finding:${request.finding.id}`.slice(0, 120);

    const created = issues.create(
      {
        idempotencyKey,
        projectId: realProjectId,
        title: safeTitle,
        description,
        type,
        priority,
        labels: ['swarm-review', request.severity],
        status: 'inbox',
        acceptance: acceptanceCriterion ? [acceptanceCriterion] : [],
      },
      { kind: 'owner', id: 'owner', label: 'Owner (Swarm Review)', via: 'page' },
    );

    return {
      routed: true,
      targetKind: 'backlog_issue',
      targetRef: created.issue.createdKey,
      standIn: false,
    };
  };
}

/**
 * Creates a `ReviewFindingRoutingAdapter` that files review findings onto the real Issues board while keeping
 * agent routing parked with orchestration v2 (`CONFLICT` when called without orchestration v2).
 */
export function createReviewFindingIssueOnlyRoutingAdapter(deps: IssueServiceBacklogAdapterDeps): ReviewFindingRoutingAdapter {
  const issueCreator = createIssueServiceBacklogAdapter(deps);
  return {
    routeToAgent: async () => {
      throw coded('Routing a finding to an agent is parked while orchestration v2 is disabled in Lattice Aspect.', 'CONFLICT');
    },
    routeToIssue: async (req) => {
      const result = await issueCreator(req);
      if (typeof result === 'string') {
        return { routed: true, targetKind: 'backlog_issue', targetRef: result, standIn: false };
      }
      if ('routed' in result) {
        return result;
      }
      const ref = 'targetRef' in result ? result.targetRef : 'issueKey' in result ? result.issueKey : result.id;
      return { routed: true, targetKind: 'backlog_issue', targetRef: ref, standIn: result.standIn ?? false };
    },
  };
}
