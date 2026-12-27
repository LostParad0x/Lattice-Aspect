import { randomUUID } from 'node:crypto';
import { forgetManagedFence } from './managed/projected-custody.js';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import {
  AgentRoleDefaultsSchema,
  AgentStatusSchema,
  AgentTrustTierSchema,
  AllowedBackendSchema,
  ExecutionCustodyStateSchema,
  ExecutionHostRecordSchema,
  ExecutionModeSchema,
  ExecutionSessionIdSchema,
  ExecutionSessionSchema,
  ExecutionSessionStateSchema,
  IsoTimestampSchema,
  PersistentAgentSchema,
  type AgentRoleDefaults,
  type AgentStatus,
  type AgentTrustTier,
  type AllowedBackend,
  type ExecutionCustodyState,
  type ExecutionHostRecord,
  type ExecutionMode,
  type ExecutionSessionRecord,
  type ExecutionSessionStateV2,
  type PersistentAgent,
} from '../../shared/runtime-contract-v2.js';
import type { LatticeDb } from '../db/lattice-db.js';
import {
  ACTIVE_CUSTODY_STATES,
  AgentContextIsolator,
  ContextIsolationError,
  captureAgentIdentitySnapshot,
  readSessionIdentitySnapshot,
  saveSessionIdentitySnapshot,
  type ConversationSliceInput,
  type PreparedSessionIsolation,
  type VaultTrustScopeInput,
} from './context-isolation.js';

export type AgentRegistryErrorCode =
  | 'CURSOR_REMOVED'
  | 'CONFLICT'
  | 'PROVIDER_SESSION_BUSY'
  | 'VAULT_WRITE_CONFLICT'
  | 'CUSTODY_UNCONFIRMED'
  | 'CUSTODY_NOT_RELEASED'
  | 'AGENT_NOT_FOUND'
  | 'AGENT_NOT_ACTIVE'
  | 'SESSION_NOT_FOUND'
  | 'INVALID_INPUT'
  | 'INVALID_STATE_TRANSITION';

export class AgentRegistryError extends Error {
  readonly code: AgentRegistryErrorCode;

  constructor(code: AgentRegistryErrorCode, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'AgentRegistryError';
    this.code = code;
  }
}

export interface CreateAgentInput {
  readonly id?: string;
  readonly handle: string;
  readonly displayName: string;
  readonly hue: number;
  readonly persona: string;
  readonly roleDefaults: AgentRoleDefaults;
  readonly trustTier: AgentTrustTier;
  readonly preferredProvider: AllowedBackend;
  readonly preferredAccountId?: string;
  readonly preferredHostId?: string;
}

export interface UpdateAgentPatch {
  readonly displayName?: string;
  readonly hue?: number;
  readonly persona?: string;
  readonly roleDefaults?: AgentRoleDefaults;
  readonly trustTier?: AgentTrustTier;
  readonly preferredProvider?: AllowedBackend;
  readonly preferredAccountId?: string | null;
  readonly preferredHostId?: string | null;
  readonly status?: never;
}

export type DeleteAgentResult =
  | { readonly mode: 'deleted'; readonly agentId: string }
  | { readonly mode: 'tombstoned'; readonly agent: PersistentAgent };

export interface CreateSessionInput {
  readonly id?: string;
  readonly agentId: string;
  readonly projectId?: string;
  readonly hostId?: string;
  readonly worktreeId?: string;
  readonly cwd: string;
  readonly provider?: AllowedBackend;
  readonly providerSessionId?: string;
  readonly mode?: ExecutionMode;
  readonly access: 'read' | 'write';
  readonly fencingEpoch?: number;
  readonly custodyState?: ExecutionCustodyState;
  readonly state?: ExecutionSessionStateV2;
  readonly budgetCapUsd?: number;
  readonly allowConcurrentProviderTurn?: boolean;
  readonly vaultTrust?: VaultTrustScopeInput;
  readonly conversation?: ConversationSliceInput;
}

export const CustodyReleaseConfirmationSchema = z.object({
  sessionId: ExecutionSessionIdSchema,
  fencingEpoch: z.number().int().min(0),
  source: z.enum(['verified_exit', 'user_attested', 'not_started']),
  verifiedBy: z.string().trim().min(1),
  confirmedAt: IsoTimestampSchema,
  evidence: z.string().trim().min(1).optional(),
}).strict();
export type CustodyReleaseConfirmation = z.infer<typeof CustodyReleaseConfirmationSchema>;

export interface TransitionSessionPatch {
  readonly state?: ExecutionSessionStateV2;
  readonly custodyState?: ExecutionCustodyState;
  readonly access?: 'read' | 'write';
  readonly fencingEpoch?: number;
  readonly providerSessionId?: string | null;
  readonly endedAt?: string | null;
  readonly custodyReleaseConfirmation?: CustodyReleaseConfirmation;
}

export interface RotateProviderSessionOptions {
  readonly newProviderSessionId?: string;
  readonly newProvider?: AllowedBackend;
  readonly cwd?: string;
  readonly worktreeId?: string;
  readonly vaultTrust?: VaultTrustScopeInput;
  readonly conversation?: ConversationSliceInput;
  readonly previousCustodyConfirmation?: CustodyReleaseConfirmation;
}

export interface ManagedExecutionSession extends ExecutionSessionRecord {
  readonly isolation: PreparedSessionIsolation;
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

const SESSION_ISOLATION_KEY_PREFIX = 'session_isolation:';
const CUSTODY_RELEASE_KEY_PREFIX = 'custody_release:';

export const VALID_STATE_CUSTODY_PAIRS: Record<ExecutionSessionStateV2, readonly ExecutionCustodyState[]> = {
  idle: ['idle', 'reserved', 'released'],
  starting: ['reserved', 'owned', 'uncertain'],
  running: ['owned', 'uncertain'],
  awaiting_input: ['owned', 'uncertain'],
  awaiting_approval: ['owned', 'uncertain'],
  stopping: ['owned', 'cleanup_pending', 'uncertain'],
  stopped: ['idle', 'cleanup_pending', 'uncertain', 'released'],
  failed: ['idle', 'cleanup_pending', 'uncertain', 'released'],
};

export const ALLOWED_CUSTODY_TRANSITIONS: Record<ExecutionCustodyState, readonly ExecutionCustodyState[]> = {
  idle: ['idle', 'reserved', 'owned', 'released'],
  reserved: ['reserved', 'owned', 'cleanup_pending', 'uncertain', 'released', 'idle'],
  owned: ['owned', 'cleanup_pending', 'uncertain', 'released'],
  cleanup_pending: ['cleanup_pending', 'uncertain', 'released'],
  uncertain: ['uncertain', 'cleanup_pending', 'owned', 'released'],
  released: ['released', 'reserved', 'owned', 'idle'],
};

function assertValidSessionCustodyPair(state: ExecutionSessionStateV2, custodyState: ExecutionCustodyState): void {
  if (!VALID_STATE_CUSTODY_PAIRS[state].includes(custodyState)) {
    throw new AgentRegistryError(
      'INVALID_STATE_TRANSITION',
      `Invalid (state="${state}", custodyState="${custodyState}") combination`,
    );
  }
}

function validateCustodyConfirmation(
  confirmation: unknown,
  expected: { readonly sessionId: string; readonly fencingEpoch: number },
): CustodyReleaseConfirmation {
  const parsed = CustodyReleaseConfirmationSchema.safeParse(confirmation);
  if (!parsed.success) {
    throw new AgentRegistryError('CUSTODY_UNCONFIRMED', `Valid custody release confirmation is required: ${parsed.error.message}`);
  }
  if (parsed.data.sessionId !== expected.sessionId) {
    throw new AgentRegistryError(
      'CUSTODY_UNCONFIRMED',
      `Custody confirmation sessionId mismatch: expected ${expected.sessionId}, got ${parsed.data.sessionId}`,
    );
  }
  if (parsed.data.fencingEpoch !== expected.fencingEpoch) {
    throw new AgentRegistryError(
      'CUSTODY_UNCONFIRMED',
      `Custody confirmation fencingEpoch mismatch: expected ${expected.fencingEpoch}, got ${parsed.data.fencingEpoch}`,
    );
  }
  return parsed.data;
}

function recordCustodyRelease(
  raw: DatabaseSync,
  sessionId: string,
  previousCustodyState: ExecutionCustodyState,
  confirmation: CustodyReleaseConfirmation,
  releasedAt: string,
): void {
  raw
    .prepare('INSERT INTO metadata(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(
      `${CUSTODY_RELEASE_KEY_PREFIX}${sessionId}`,
      JSON.stringify({
        ...confirmation,
        previousCustodyState,
        releasedAt,
      }),
    );
}

function assertNotCursor(provider: unknown, context: string): void {
  if (typeof provider === 'string' && provider.trim().toLowerCase() === 'cursor') {
    throw new AgentRegistryError('CURSOR_REMOVED', `Cursor integration is removed and cannot be used for ${context}`);
  }
}

function parseWith<T>(schema: { safeParse: (v: unknown) => { success: true; data: T } | { success: false; error: { message: string } } }, value: unknown, label: string): T {
  const result = schema.safeParse(value);
  if (!result.success) {
    throw new AgentRegistryError('INVALID_INPUT', `Invalid ${label}: ${result.error.message}`);
  }
  return result.data;
}

function mapIsolationError(error: unknown): never {
  if (error instanceof ContextIsolationError) {
    throw new AgentRegistryError(error.code, error.message, error);
  }
  throw error;
}

function rowToAgent(row: AgentRow): PersistentAgent {
  return PersistentAgentSchema.parse({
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
  });
}

function rowToSessionRecord(row: SessionRow): ExecutionSessionRecord {
  return ExecutionSessionSchema.parse({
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
}

function deepFreezeValue<T>(val: T): T {
  if (val && typeof val === 'object' && !Object.isFrozen(val)) {
    Object.freeze(val);
    for (const v of Object.values(val as Record<string, unknown>)) {
      deepFreezeValue(v);
    }
  }
  return val;
}

/**
 * Durable SQLite registry for `PersistentAgent` definitions and isolated `ExecutionSession` instances.
 */
export class AgentRegistry {
  private readonly db: LatticeDb;
  private readonly isolator: AgentContextIsolator;
  private readonly now: () => Date;

  constructor(db: LatticeDb, options: { isolator?: AgentContextIsolator; now?: () => Date } = {}) {
    this.db = db;
    this.isolator = options.isolator ?? new AgentContextIsolator();
    this.now = options.now ?? (() => new Date());
  }

  registerHost(host: ExecutionHostRecord): ExecutionHostRecord {
    const validated = parseWith(ExecutionHostRecordSchema, host, 'execution host');
    this.db.transaction((raw) => {
      raw
        .prepare(
          'INSERT INTO execution_hosts(id, name, transport, endpoint, status, capabilities_json, last_seen_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?) ON CONFLICT(id) DO UPDATE SET name = excluded.name, transport = excluded.transport, endpoint = excluded.endpoint, status = excluded.status, capabilities_json = excluded.capabilities_json, last_seen_at = excluded.last_seen_at, updated_at = excluded.updated_at',
        )
        .run(
          validated.id,
          validated.name,
          validated.transport,
          validated.endpoint,
          validated.status,
          JSON.stringify(validated.capabilities),
          validated.lastSeenAt ?? null,
          validated.createdAt,
          validated.updatedAt,
        );
    });
    return validated;
  }

  private ensureHostExists(raw: DatabaseSync, hostId: string, nowIso: string): void {
    const existing = raw.prepare('SELECT id FROM execution_hosts WHERE id = ?').get(hostId) as { id: string } | undefined;
    if (existing) return;
    const platform = process.platform === 'darwin' || process.platform === 'linux' ? process.platform : 'win32';
    const host = ExecutionHostRecordSchema.parse({
      id: hostId,
      name: `Local host (${hostId})`,
      transport: platform === 'win32' ? 'local_pipe' : 'local_uds',
      endpoint: platform === 'win32' ? `\\\\.\\pipe\\lattice-${hostId}` : `/tmp/lattice-${hostId}.sock`,
      status: 'online',
      capabilities: {
        protocolVersion: 1,
        platform,
        providers: ['claude', 'codex', 'antigravity', 'grok', 'opencode', 'local'],
        supportsWorktrees: true,
        supportsJobCustody: platform === 'win32',
        allowedRoots: [platform === 'win32' ? 'C:\\' : '/'],
      },
      createdAt: nowIso,
      updatedAt: nowIso,
    });
    raw
      .prepare(
        'INSERT INTO execution_hosts(id, name, transport, endpoint, status, capabilities_json, last_seen_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(host.id, host.name, host.transport, host.endpoint, host.status, JSON.stringify(host.capabilities), null, host.createdAt, host.updatedAt);
  }

  createAgent(input: CreateAgentInput): PersistentAgent {
    assertNotCursor(input.preferredProvider, 'preferredProvider');
    const nowIso = this.now().toISOString();
    const id = input.id ?? `agent_${randomUUID()}`;
    const candidate = parseWith(
      PersistentAgentSchema,
      {
        id,
        handle: input.handle,
        displayName: input.displayName,
        hue: input.hue,
        persona: input.persona,
        roleDefaults: input.roleDefaults,
        trustTier: input.trustTier,
        preferredProvider: input.preferredProvider,
        ...(input.preferredAccountId ? { preferredAccountId: input.preferredAccountId } : {}),
        ...(input.preferredHostId ? { preferredHostId: input.preferredHostId } : {}),
        status: 'active',
        configVersion: 1,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      'PersistentAgent',
    );

    return this.db.transaction((raw) => {
      const dupHandle = raw.prepare('SELECT id FROM agents WHERE handle = ?').get(candidate.handle) as { id: string } | undefined;
      if (dupHandle) {
        throw new AgentRegistryError('CONFLICT', `Agent handle "${candidate.handle}" is already registered (${dupHandle.id})`);
      }
      const dupId = raw.prepare('SELECT id FROM agents WHERE id = ?').get(candidate.id) as { id: string } | undefined;
      if (dupId) {
        throw new AgentRegistryError('CONFLICT', `Agent id "${candidate.id}" already exists`);
      }

      raw
        .prepare(
          'INSERT INTO agents(id, handle, display_name, hue, persona, role_defaults_json, trust_tier, preferred_provider, preferred_account_id, preferred_host_id, status, config_version, created_at, updated_at, archived_at, tombstoned_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
        )
        .run(
          candidate.id,
          candidate.handle,
          candidate.displayName,
          candidate.hue,
          candidate.persona,
          JSON.stringify(candidate.roleDefaults),
          candidate.trustTier,
          candidate.preferredProvider,
          candidate.preferredAccountId ?? null,
          candidate.preferredHostId ?? null,
          candidate.status,
          candidate.configVersion,
          candidate.createdAt,
          candidate.updatedAt,
          null,
          null,
        );
      return candidate;
    });
  }

  getAgent(agentId: string): PersistentAgent | undefined {
    const row = this.db.rawDb.prepare('SELECT * FROM agents WHERE id = ?').get(agentId) as AgentRow | undefined;
    return row ? rowToAgent(row) : undefined;
  }

  /** Batched read-only lookup for a set of agent IDs in a single SQLite query. */
  getAgentsByIds(agentIds: readonly string[]): Map<string, PersistentAgent> {
    const unique = [...new Set(agentIds.filter((id) => id.length > 0))];
    const map = new Map<string, PersistentAgent>();
    if (unique.length === 0) return map;
    const placeholders = unique.map(() => '?').join(', ');
    const rows = this.db.rawDb
      .prepare(`SELECT * FROM agents WHERE id IN (${placeholders})`)
      .all(...unique) as unknown as AgentRow[];
    for (const row of rows) {
      const agent = rowToAgent(row);
      map.set(agent.id, agent);
    }
    return map;
  }

  /** Strictly read-only inspection of tables that reference a given agent ID (used for legacy orphan diagnostics). */
  inspectAgentReferences(agentId: string): readonly string[] {
    const checks: ReadonlyArray<readonly [table: string, sql: string]> = [
      ['execution_sessions', 'SELECT 1 FROM execution_sessions WHERE agent_id = ? LIMIT 1'],
      ['turn_reservations', 'SELECT 1 FROM turn_reservations WHERE agent_id = ? LIMIT 1'],
      ['runs', 'SELECT 1 FROM runs WHERE coordinator_agent_id = ? LIMIT 1'],
      ['tasks', 'SELECT 1 FROM tasks WHERE assigned_agent_id = ? LIMIT 1'],
      ['dispatches', 'SELECT 1 FROM dispatches WHERE agent_id = ? LIMIT 1'],
      ['mailbox', 'SELECT 1 FROM mailbox WHERE recipient_agent_id = ? LIMIT 1'],
      ['reviews', 'SELECT 1 FROM reviews WHERE reviewer_agent_id = ? LIMIT 1'],
    ];
    const referenced: string[] = [];
    for (const [table, sql] of checks) {
      if (this.db.rawDb.prepare(sql).get(agentId)) {
        referenced.push(table);
      }
    }
    return referenced;
  }

  getAgentByHandle(handle: string): PersistentAgent | undefined {
    const row = this.db.rawDb.prepare('SELECT * FROM agents WHERE handle = ?').get(handle) as AgentRow | undefined;
    return row ? rowToAgent(row) : undefined;
  }

  listAgents(filter: { readonly status?: AgentStatus; readonly includeTombstoned?: boolean } = {}): PersistentAgent[] {
    if (filter.status) {
      const status = parseWith(AgentStatusSchema, filter.status, 'agent status');
      const rows = this.db.rawDb.prepare('SELECT * FROM agents WHERE status = ? ORDER BY created_at ASC, id ASC').all(status) as unknown as AgentRow[];
      return rows.map(rowToAgent);
    }
    const sql = filter.includeTombstoned
      ? 'SELECT * FROM agents ORDER BY created_at ASC, id ASC'
      : "SELECT * FROM agents WHERE status != 'tombstoned' ORDER BY created_at ASC, id ASC";
    const rows = this.db.rawDb.prepare(sql).all() as unknown as AgentRow[];
    return rows.map(rowToAgent);
  }

  updateAgent(agentId: string, patch: UpdateAgentPatch): PersistentAgent {
    if ('status' in patch && patch.status !== undefined) {
      throw new AgentRegistryError('INVALID_STATE_TRANSITION', 'Agent status cannot be changed via updateAgent(); use pauseAgent/resumeAgent/archiveAgent/deleteAgent');
    }
    if (patch.preferredProvider !== undefined) {
      assertNotCursor(patch.preferredProvider, 'preferredProvider');
      parseWith(AllowedBackendSchema, patch.preferredProvider, 'preferredProvider');
    }
    if (patch.roleDefaults !== undefined) {
      parseWith(AgentRoleDefaultsSchema, patch.roleDefaults, 'roleDefaults');
    }
    if (patch.trustTier !== undefined) {
      parseWith(AgentTrustTierSchema, patch.trustTier, 'trustTier');
    }

    return this.db.transaction((raw) => {
      const row = raw.prepare('SELECT * FROM agents WHERE id = ?').get(agentId) as AgentRow | undefined;
      if (!row) {
        throw new AgentRegistryError('AGENT_NOT_FOUND', `Agent not found: ${agentId}`);
      }
      const existing = rowToAgent(row);
      if (existing.status === 'tombstoned') {
        throw new AgentRegistryError('INVALID_STATE_TRANSITION', `Cannot update tombstoned agent ${agentId}`);
      }
      const nowIso = this.now().toISOString();
      const nextAccountId = patch.preferredAccountId === null ? undefined : (patch.preferredAccountId ?? existing.preferredAccountId);
      const nextHostId = patch.preferredHostId === null ? undefined : (patch.preferredHostId ?? existing.preferredHostId);

      const updated = parseWith(
        PersistentAgentSchema,
        {
          ...existing,
          displayName: patch.displayName ?? existing.displayName,
          hue: patch.hue ?? existing.hue,
          persona: patch.persona ?? existing.persona,
          roleDefaults: patch.roleDefaults ?? existing.roleDefaults,
          trustTier: patch.trustTier ?? existing.trustTier,
          preferredProvider: patch.preferredProvider ?? existing.preferredProvider,
          ...(nextAccountId ? { preferredAccountId: nextAccountId } : {}),
          ...(nextHostId ? { preferredHostId: nextHostId } : {}),
          configVersion: existing.configVersion + 1,
          updatedAt: nowIso,
        },
        'PersistentAgent update',
      );
      if (patch.preferredAccountId === null) delete (updated as { preferredAccountId?: string }).preferredAccountId;
      if (patch.preferredHostId === null) delete (updated as { preferredHostId?: string }).preferredHostId;

      raw
        .prepare(
          'UPDATE agents SET display_name = ?, hue = ?, persona = ?, role_defaults_json = ?, trust_tier = ?, preferred_provider = ?, preferred_account_id = ?, preferred_host_id = ?, config_version = ?, updated_at = ? WHERE id = ?',
        )
        .run(
          updated.displayName,
          updated.hue,
          updated.persona,
          JSON.stringify(updated.roleDefaults),
          updated.trustTier,
          updated.preferredProvider,
          updated.preferredAccountId ?? null,
          updated.preferredHostId ?? null,
          updated.configVersion,
          updated.updatedAt,
          updated.id,
        );
      return updated;
    });
  }

  pauseAgent(agentId: string): PersistentAgent {
    return this.transitionAgentStatus(agentId, ['active'], 'paused');
  }

  resumeAgent(agentId: string): PersistentAgent {
    return this.transitionAgentStatus(agentId, ['paused'], 'active');
  }

  archiveAgent(agentId: string): PersistentAgent {
    return this.transitionAgentStatus(agentId, ['active', 'paused'], 'archived');
  }

  private transitionAgentStatus(agentId: string, allowedFrom: readonly AgentStatus[], targetStatus: AgentStatus): PersistentAgent {
    return this.db.transaction((raw) => {
      const row = raw.prepare('SELECT * FROM agents WHERE id = ?').get(agentId) as AgentRow | undefined;
      if (!row) {
        throw new AgentRegistryError('AGENT_NOT_FOUND', `Agent not found: ${agentId}`);
      }
      const existing = rowToAgent(row);
      if (existing.status === targetStatus) return existing;
      if (!allowedFrom.includes(existing.status)) {
        throw new AgentRegistryError('INVALID_STATE_TRANSITION', `Cannot transition agent ${agentId} from "${existing.status}" to "${targetStatus}"`);
      }
      const nowIso = this.now().toISOString();
      const archivedAt = targetStatus === 'archived' ? nowIso : existing.archivedAt;
      raw
        .prepare('UPDATE agents SET status = ?, config_version = ?, updated_at = ?, archived_at = ? WHERE id = ?')
        .run(targetStatus, existing.configVersion + 1, nowIso, archivedAt ?? null, agentId);
      const refreshed = raw.prepare('SELECT * FROM agents WHERE id = ?').get(agentId) as unknown as AgentRow;
      return rowToAgent(refreshed);
    });
  }

  deleteAgent(agentId: string): DeleteAgentResult {
    return this.db.transaction((raw) => {
      const row = raw.prepare('SELECT * FROM agents WHERE id = ?').get(agentId) as AgentRow | undefined;
      if (!row) {
        throw new AgentRegistryError('AGENT_NOT_FOUND', `Agent not found: ${agentId}`);
      }
      const existing = rowToAgent(row);
      const refQueries = [
        'SELECT 1 FROM execution_sessions WHERE agent_id = ? LIMIT 1',
        'SELECT 1 FROM turn_reservations WHERE agent_id = ? LIMIT 1',
        'SELECT 1 FROM runs WHERE coordinator_agent_id = ? LIMIT 1',
        'SELECT 1 FROM tasks WHERE assigned_agent_id = ? LIMIT 1',
        'SELECT 1 FROM dispatches WHERE agent_id = ? LIMIT 1',
        'SELECT 1 FROM mailbox WHERE recipient_agent_id = ? LIMIT 1',
        'SELECT 1 FROM reviews WHERE reviewer_agent_id = ? LIMIT 1',
      ];
      const referenced = refQueries.some((q) => Boolean(raw.prepare(q).get(agentId)));

      if (!referenced) {
        raw.prepare('DELETE FROM agents WHERE id = ?').run(agentId);
        return { mode: 'deleted', agentId };
      }

      if (existing.status === 'tombstoned') {
        return { mode: 'tombstoned', agent: existing };
      }

      const nowIso = this.now().toISOString();
      raw
        .prepare('UPDATE agents SET status = ?, config_version = ?, updated_at = ?, tombstoned_at = ? WHERE id = ?')
        .run('tombstoned', existing.configVersion + 1, nowIso, nowIso, agentId);
      const updated = rowToAgent(raw.prepare('SELECT * FROM agents WHERE id = ?').get(agentId) as unknown as AgentRow);
      return { mode: 'tombstoned', agent: updated };
    });
  }

  createSession(input: CreateSessionInput): ManagedExecutionSession {
    if (input.provider !== undefined) {
      assertNotCursor(input.provider, 'session provider');
    }
    return this.db.transaction((raw) => this.createSessionInTx(raw, input));
  }

  private createSessionInTx(raw: DatabaseSync, input: CreateSessionInput): ManagedExecutionSession {
    const agentRow = raw.prepare('SELECT * FROM agents WHERE id = ?').get(input.agentId) as AgentRow | undefined;
    if (!agentRow) {
      throw new AgentRegistryError('AGENT_NOT_FOUND', `Agent not found: ${input.agentId}`);
    }
    const agent = rowToAgent(agentRow);
    if (agent.status !== 'active') {
      throw new AgentRegistryError('AGENT_NOT_ACTIVE', `Cannot start ExecutionSession for non-active agent ${agent.id} (status=${agent.status})`);
    }

    const provider = input.provider ?? agent.preferredProvider;
    assertNotCursor(provider, 'session provider');
    parseWith(AllowedBackendSchema, provider, 'provider');

    const sessionId = input.id ?? `exec_${randomUUID()}`;
    const hostId = input.hostId ?? agent.preferredHostId ?? 'host_local';
    const mode = parseWith(ExecutionModeSchema, input.mode ?? 'structured_turn', 'execution mode');
    const custodyState = parseWith(ExecutionCustodyStateSchema, input.custodyState ?? 'reserved', 'custodyState');
    const state = parseWith(ExecutionSessionStateSchema, input.state ?? 'idle', 'session state');
    assertValidSessionCustodyPair(state, custodyState);
    const fencingEpoch = input.fencingEpoch ?? 1;
    const nowIso = this.now().toISOString();

    this.ensureHostExists(raw, hostId, nowIso);

    let isolation: PreparedSessionIsolation;
    try {
      isolation = this.isolator.prepareAndEnforce(raw, {
        agent,
        sessionId,
        hostId,
        worktreeId: input.worktreeId,
        cwd: input.cwd,
        access: input.access,
        fencingEpoch,
        provider,
        providerSessionId: input.providerSessionId,
        allowConcurrentProviderTurn: input.allowConcurrentProviderTurn,
        acquireLocks: ACTIVE_CUSTODY_STATES.includes(custodyState),
        vaultTrust: input.vaultTrust ?? (input.projectId ? { projectId: input.projectId } : undefined),
        conversation: input.conversation,
      });
    } catch (error) {
      mapIsolationError(error);
    }

    const record = parseWith(
      ExecutionSessionSchema,
      {
        id: sessionId,
        agentId: agent.id,
        ...(input.projectId ? { projectId: input.projectId } : {}),
        hostId,
        ...(input.worktreeId ? { worktreeId: input.worktreeId } : {}),
        cwd: input.cwd,
        provider,
        ...(input.providerSessionId ? { providerSessionId: input.providerSessionId } : {}),
        mode,
        access: input.access,
        fencingEpoch,
        custodyState,
        state,
        ...(input.budgetCapUsd !== undefined ? { budgetCapUsd: input.budgetCapUsd } : {}),
        agentConfigVersion: agent.configVersion,
        ...(input.conversation?.conversationId ? { conversationId: input.conversation.conversationId } : {}),
        ...(input.conversation?.threadId ? { threadId: input.conversation.threadId } : {}),
        contextScopeHash: isolation.contextScopeHash,
        createdAt: nowIso,
        updatedAt: nowIso,
      },
      'ExecutionSession',
    );

    raw
      .prepare(
        'INSERT INTO execution_sessions(id, agent_id, project_id, host_id, worktree_id, cwd, provider, provider_session_id, mode, access, fencing_epoch, custody_state, state, budget_cap_usd, agent_config_version, conversation_id, thread_id, context_scope_hash, created_at, updated_at, ended_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
      )
      .run(
        record.id,
        record.agentId,
        record.projectId ?? null,
        record.hostId,
        record.worktreeId ?? null,
        record.cwd,
        record.provider,
        record.providerSessionId ?? null,
        record.mode,
        record.access,
        record.fencingEpoch,
        record.custodyState,
        record.state,
        record.budgetCapUsd ?? null,
        record.agentConfigVersion,
        record.conversationId ?? null,
        record.threadId ?? null,
        record.contextScopeHash,
        record.createdAt,
        record.updatedAt,
        null,
      );

    raw
      .prepare('INSERT INTO metadata(key, value) VALUES (?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
      .run(`${SESSION_ISOLATION_KEY_PREFIX}${record.id}`, JSON.stringify(isolation));
    saveSessionIdentitySnapshot(raw, record.id, isolation.identitySnapshot);

    return { ...record, isolation };
  }

  getSession(sessionId: string): ManagedExecutionSession | undefined {
    const row = this.db.rawDb.prepare('SELECT * FROM execution_sessions WHERE id = ?').get(sessionId) as SessionRow | undefined;
    if (!row) return undefined;
    return this.hydrateSession(this.db.rawDb, row);
  }

  listSessionsForAgent(agentId: string, filter: { readonly activeOnly?: boolean } = {}): ManagedExecutionSession[] {
    const sql = filter.activeOnly
      ? "SELECT * FROM execution_sessions WHERE agent_id = ? AND custody_state IN ('reserved', 'owned', 'cleanup_pending', 'uncertain') ORDER BY created_at ASC, id ASC"
      : 'SELECT * FROM execution_sessions WHERE agent_id = ? ORDER BY created_at ASC, id ASC';
    const rows = this.db.rawDb.prepare(sql).all(agentId) as unknown as SessionRow[];
    return rows.map((r) => this.hydrateSession(this.db.rawDb, r));
  }

  private hydrateSession(raw: DatabaseSync, row: SessionRow): ManagedExecutionSession {
    const record = rowToSessionRecord(row);
    const persistedSnapshot = readSessionIdentitySnapshot(raw, record.id);
    const metaRow = raw
      .prepare('SELECT value FROM metadata WHERE key = ?')
      .get(`${SESSION_ISOLATION_KEY_PREFIX}${record.id}`) as { value: string } | undefined;
    if (metaRow) {
      const isolation = JSON.parse(metaRow.value) as PreparedSessionIsolation;
      if (persistedSnapshot && isolation.identitySnapshot.personaHash !== persistedSnapshot.personaHash) {
        return { ...record, isolation: deepFreezeValue({ ...isolation, identitySnapshot: persistedSnapshot }) };
      }
      return { ...record, isolation: deepFreezeValue(isolation) };
    }
    const agentRow = raw.prepare('SELECT * FROM agents WHERE id = ?').get(record.agentId) as unknown as AgentRow;
    const agent = rowToAgent(agentRow);
    const identitySnapshot = persistedSnapshot ?? captureAgentIdentitySnapshot({
      ...agent,
      configVersion: record.agentConfigVersion,
    });
    const fallback = this.isolator.buildConversationSlice(
      {
        agent,
        sessionId: record.id,
        hostId: record.hostId,
        cwd: record.cwd,
        access: record.access,
        fencingEpoch: record.fencingEpoch,
        provider: record.provider,
        conversation: record.conversationId
          ? { conversationId: record.conversationId, threadId: record.threadId }
          : undefined,
      },
      record.cwd,
    );
    return {
      ...record,
      isolation: deepFreezeValue({
        identitySnapshot,
        vaultTrustScope: {
          ...(record.projectId ? { projectId: record.projectId } : {}),
          trustTier: identitySnapshot.trustTier,
          mode: 'read_only',
          readAllowed: true,
          directWriteAllowed: false,
          allowedNotesOrPaths: [],
          auditSessionId: record.id,
        },
        conversationSlice: fallback,
        contextScopeHash: record.contextScopeHash,
        custodyFenceKey: `fence:${record.hostId}`,
      }),
    };
  }

  transitionSession(sessionId: string, patch: TransitionSessionPatch): ManagedExecutionSession {
    return this.db.transaction((raw) => {
      const row = raw.prepare('SELECT * FROM execution_sessions WHERE id = ?').get(sessionId) as SessionRow | undefined;
      if (!row) {
        throw new AgentRegistryError('SESSION_NOT_FOUND', `ExecutionSession not found: ${sessionId}`);
      }
      const existing = rowToSessionRecord(row);
      const hydrated = this.hydrateSession(raw, row);
      const nextState = patch.state !== undefined ? parseWith(ExecutionSessionStateSchema, patch.state, 'state') : existing.state;
      const nextCustody = patch.custodyState !== undefined ? parseWith(ExecutionCustodyStateSchema, patch.custodyState, 'custodyState') : existing.custodyState;
      const nextAccess = patch.access ?? existing.access;
      if (nextAccess !== 'read' && nextAccess !== 'write') {
        throw new AgentRegistryError('INVALID_INPUT', `Invalid session access: ${String(nextAccess)}`);
      }
      const nextEpoch = patch.fencingEpoch ?? existing.fencingEpoch;
      if (nextEpoch < existing.fencingEpoch) {
        throw new AgentRegistryError('INVALID_STATE_TRANSITION', `Cannot decrease fencingEpoch from ${existing.fencingEpoch} to ${nextEpoch}`);
      }

      const wasCustodyActive = ACTIVE_CUSTODY_STATES.includes(existing.custodyState);
      const isCustodyActive = ACTIVE_CUSTODY_STATES.includes(nextCustody);
      const nowIso = this.now().toISOString();

      let confirmedRelease: CustodyReleaseConfirmation | undefined;
      if (wasCustodyActive && !isCustodyActive) {
        confirmedRelease = validateCustodyConfirmation(patch.custodyReleaseConfirmation, {
          sessionId: existing.id,
          fencingEpoch: existing.fencingEpoch,
        });
      }

      if (!ALLOWED_CUSTODY_TRANSITIONS[existing.custodyState].includes(nextCustody)) {
        throw new AgentRegistryError(
          'INVALID_STATE_TRANSITION',
          `Cannot transition custodyState from "${existing.custodyState}" to "${nextCustody}"`,
        );
      }
      assertValidSessionCustodyPair(nextState, nextCustody);

      const nextProviderSessionId = patch.providerSessionId === null ? undefined : (patch.providerSessionId ?? existing.providerSessionId);
      if (isCustodyActive) {
        try {
          if (nextAccess === 'write') {
            this.isolator.assertWorktreeExecutionFence(raw, {
              sessionId,
              worktreeId: existing.worktreeId,
              cwd: existing.cwd,
              access: nextAccess,
              hostId: existing.hostId,
              fencingEpoch: nextEpoch,
            });
          }
          if (hydrated.isolation.vaultTrustScope.mode === 'direct_write_shadow') {
            const agentRow = raw.prepare('SELECT * FROM agents WHERE id = ?').get(existing.agentId) as unknown as AgentRow;
            const agent = rowToAgent(agentRow);
            this.isolator.resolveAndLockVaultTrust(raw, {
              agent,
              sessionId,
              hostId: existing.hostId,
              cwd: existing.cwd,
              access: nextAccess,
              fencingEpoch: nextEpoch,
              provider: existing.provider,
              vaultTrust: {
                ...(hydrated.isolation.vaultTrustScope.vaultRoot ? { vaultRoot: hydrated.isolation.vaultTrustScope.vaultRoot } : {}),
                ...(hydrated.isolation.vaultTrustScope.projectId ? { projectId: hydrated.isolation.vaultTrustScope.projectId } : {}),
                mode: hydrated.isolation.vaultTrustScope.mode,
                allowedNotesOrPaths: hydrated.isolation.vaultTrustScope.allowedNotesOrPaths,
              },
            });
          }
          if (nextProviderSessionId) {
            this.isolator.assertProviderSessionExclusive(raw, {
              provider: existing.provider,
              providerSessionId: nextProviderSessionId,
              executionSessionId: sessionId,
            });
          }
        } catch (error) {
          mapIsolationError(error);
        }
      }

      const nextEndedAt = patch.endedAt === null ? undefined : (patch.endedAt ?? existing.endedAt);

      raw
        .prepare(
          'UPDATE execution_sessions SET state = ?, custody_state = ?, access = ?, fencing_epoch = ?, provider_session_id = ?, updated_at = ?, ended_at = ? WHERE id = ?',
        )
        .run(nextState, nextCustody, nextAccess, nextEpoch, nextProviderSessionId ?? null, nowIso, nextEndedAt ?? null, sessionId);

      // Even a second 'uncertain' is now the registry's own decision, outside the managed writer.
      forgetManagedFence(raw, sessionId);
      if (confirmedRelease) {
        recordCustodyRelease(raw, sessionId, existing.custodyState, confirmedRelease, nowIso);
      }
      if (!isCustodyActive) {
        this.isolator.releaseVaultTrustLocksForSession(raw, sessionId);
      }

      const refreshed = raw.prepare('SELECT * FROM execution_sessions WHERE id = ?').get(sessionId) as unknown as SessionRow;
      return this.hydrateSession(raw, refreshed);
    });
  }

  rotateProviderSession(
    sessionId: string,
    opts: RotateProviderSessionOptions = {},
  ): { readonly previousSession: ManagedExecutionSession; readonly session: ManagedExecutionSession } {
    if (opts.newProvider !== undefined) {
      assertNotCursor(opts.newProvider, 'newProvider');
    }
    return this.db.transaction((raw) => {
      const row = raw.prepare('SELECT * FROM execution_sessions WHERE id = ?').get(sessionId) as SessionRow | undefined;
      if (!row) {
        throw new AgentRegistryError('SESSION_NOT_FOUND', `ExecutionSession not found: ${sessionId}`);
      }
      const prev = this.hydrateSession(raw, row);
      const nowIso = this.now().toISOString();

      const alreadyReleasedOrIdle = prev.custodyState === 'released' || prev.custodyState === 'idle';
      if (!alreadyReleasedOrIdle) {
        if (!opts.previousCustodyConfirmation) {
          throw new AgentRegistryError(
            'CUSTODY_NOT_RELEASED',
            `Cannot rotate ExecutionSession ${sessionId} while custodyState="${prev.custodyState}" without previousCustodyConfirmation`,
          );
        }
        const confirmed = validateCustodyConfirmation(opts.previousCustodyConfirmation, {
          sessionId: prev.id,
          fencingEpoch: prev.fencingEpoch,
        });
        recordCustodyRelease(raw, sessionId, prev.custodyState, confirmed, nowIso);
      }

      const nextPrevCustody: ExecutionCustodyState = prev.custodyState === 'idle' ? 'idle' : 'released';
      raw
        .prepare('UPDATE execution_sessions SET state = ?, custody_state = ?, updated_at = ?, ended_at = COALESCE(ended_at, ?) WHERE id = ?')
        .run('stopped', nextPrevCustody, nowIso, nowIso, sessionId);
      this.isolator.releaseVaultTrustLocksForSession(raw, sessionId);
      const previousSession = this.hydrateSession(raw, raw.prepare('SELECT * FROM execution_sessions WHERE id = ?').get(sessionId) as unknown as SessionRow);

      const newProvider = opts.newProvider ?? prev.provider;
      const rotatedProviderSessionId = opts.newProviderSessionId ?? `psess_${randomUUID()}`;
      const session = this.createSessionInTx(raw, {
        agentId: prev.agentId,
        projectId: prev.projectId,
        hostId: prev.hostId,
        worktreeId: opts.worktreeId ?? prev.worktreeId,
        cwd: opts.cwd ?? prev.cwd,
        provider: newProvider,
        providerSessionId: rotatedProviderSessionId,
        mode: 'new_provider_session',
        access: prev.access,
        fencingEpoch: prev.fencingEpoch + 1,
        custodyState: 'reserved',
        state: 'idle',
        budgetCapUsd: prev.budgetCapUsd,
        vaultTrust: opts.vaultTrust ?? {
          ...(prev.isolation.vaultTrustScope.vaultRoot ? { vaultRoot: prev.isolation.vaultTrustScope.vaultRoot } : {}),
          ...(prev.isolation.vaultTrustScope.projectId ? { projectId: prev.isolation.vaultTrustScope.projectId } : {}),
          mode: prev.isolation.vaultTrustScope.mode,
          allowedNotesOrPaths: prev.isolation.vaultTrustScope.allowedNotesOrPaths,
        },
        conversation: opts.conversation ?? (prev.conversationId
          ? {
              conversationId: prev.conversationId,
              threadId: prev.threadId,
              cursorSeq: prev.isolation.conversationSlice.cursorSeq,
              stoppedThroughSeq: prev.isolation.conversationSlice.stoppedThroughSeq,
              unseenFromSeq: prev.isolation.conversationSlice.unseenFromSeq,
              projectedMessageCount: prev.isolation.conversationSlice.projectedMessageCount,
            }
          : undefined),
      });

      return { previousSession, session };
    });
  }

  endSession(
    sessionId: string,
    finalState: 'stopped' | 'failed' = 'stopped',
    confirmation?: CustodyReleaseConfirmation,
  ): ManagedExecutionSession {
    return this.db.transaction((raw) => {
      const row = raw.prepare('SELECT * FROM execution_sessions WHERE id = ?').get(sessionId) as SessionRow | undefined;
      if (!row) {
        throw new AgentRegistryError('SESSION_NOT_FOUND', `ExecutionSession not found: ${sessionId}`);
      }
      const existing = rowToSessionRecord(row);
      const nowIso = this.now().toISOString();

      let nextCustody: ExecutionCustodyState = existing.custodyState;
      if (ACTIVE_CUSTODY_STATES.includes(existing.custodyState)) {
        if (confirmation !== undefined) {
          const validated = validateCustodyConfirmation(confirmation, {
            sessionId: existing.id,
            fencingEpoch: existing.fencingEpoch,
          });
          nextCustody = 'released';
          recordCustodyRelease(raw, sessionId, existing.custodyState, validated, nowIso);
          this.isolator.releaseVaultTrustLocksForSession(raw, sessionId);
        } else {
          nextCustody = 'cleanup_pending';
        }
      }

      raw
        .prepare('UPDATE execution_sessions SET state = ?, custody_state = ?, updated_at = ?, ended_at = COALESCE(ended_at, ?) WHERE id = ?')
        .run(finalState, nextCustody, nowIso, nowIso, sessionId);
      return this.hydrateSession(raw, raw.prepare('SELECT * FROM execution_sessions WHERE id = ?').get(sessionId) as unknown as SessionRow);
    });
  }

  releaseCustody(sessionId: string, confirmation: CustodyReleaseConfirmation): ManagedExecutionSession {
    return this.db.transaction((raw) => {
      const row = raw.prepare('SELECT * FROM execution_sessions WHERE id = ?').get(sessionId) as SessionRow | undefined;
      if (!row) {
        throw new AgentRegistryError('SESSION_NOT_FOUND', `ExecutionSession not found: ${sessionId}`);
      }
      const existing = rowToSessionRecord(row);
      const validated = validateCustodyConfirmation(confirmation, {
        sessionId: existing.id,
        fencingEpoch: existing.fencingEpoch,
      });
      const nowIso = this.now().toISOString();
      const nextState: ExecutionSessionStateV2 =
        existing.state === 'idle' || existing.state === 'stopped' || existing.state === 'failed'
          ? existing.state
          : 'stopped';
      raw
        .prepare('UPDATE execution_sessions SET state = ?, custody_state = ?, updated_at = ?, ended_at = COALESCE(ended_at, ?) WHERE id = ?')
        .run(nextState, 'released', nowIso, nowIso, sessionId);
      recordCustodyRelease(raw, sessionId, existing.custodyState, validated, nowIso);
      this.isolator.releaseVaultTrustLocksForSession(raw, sessionId);
      return this.hydrateSession(raw, raw.prepare('SELECT * FROM execution_sessions WHERE id = ?').get(sessionId) as unknown as SessionRow);
    });
  }
}
