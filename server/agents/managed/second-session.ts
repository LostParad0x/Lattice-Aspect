import type { Context, Hono } from 'hono';
import { z } from 'zod/v3';
import { MAX_MCP, MCP_EVERY, mcpNameValid } from '../../../shared/access.js';
import { ProjectIdSchema, type AllowedBackend } from '../../../shared/runtime-contract-v2.js';
import { AGENT_TOOL_GRANTS, MAX_GRANTS, type AgentToolGrant } from '../../../shared/tools.js';
import type { Backend, ExecutionState, ManagedConfig, ManagedSession } from '../../../shared/unified.js';
import type { AppContext } from '../../app.js';
import type { LatticeDb } from '../../db/lattice-db.js';
import { deterministicLegacyExecId, upsertSingleShadowManagedSession } from '../../db/shadow-import.js';
import { body, coded } from '../../lib/http.js';
import { isInside, realpathLenient } from '../../lib/paths.js';
import { sha256 } from '../../orchestration/dispatch.js';
import { canonicalManagedAgentId, deterministicEntityId } from '../agent-id.js';
import { AgentRegistry } from '../registry.js';

export type ManagedRouteWrap = (fn: (c: Context) => unknown, mutate?: boolean) => (c: Context) => Promise<Response>;

export interface ActiveAgentSessionView {
  id: string;
  key: string;
  title: string;
  cwd: string;
  provider: Backend;
  execution: ExecutionState;
  createdAt: string;
  updatedAt: string;
  parentSessionId?: string;
}

const SESSION_ID_RE = /^[a-f0-9]{32}$/;
const AGENT_ID_PARAM_RE = /^[a-zA-Z0-9._:-]{1,160}$/;
const keySchema = z.string().min(8).max(180);

const partialConfigSchema = z.object({
  model: z.string().trim().min(1).max(200).optional(),
  effort: z.string().min(1).max(30).optional(),
  policy: z.enum(['review', 'workspace']).optional(),
  access: z.enum(['standard', 'restricted']).optional(),
  tools: z.array(z.enum(['node', 'git'])).max(2).optional(),
  accessContract: z.number().int().min(0).max(1000).optional(),
  trustRuntime: z.boolean().optional(),
  role: z.enum(['review', 'edit', 'test', 'coordinate']).optional(),
  network: z.enum(['off', 'ask', 'on']).optional(),
  domains: z.array(z.string().trim().min(3).max(253)).max(20).optional(),
  locations: z.array(z.object({ path: z.string().trim().min(3).max(400), write: z.boolean() }).strict()).max(6).optional(),
  approvals: z.enum(['ask', 'scoped', 'trusted']).optional(),
  mcp: z.array(z.string().max(64).refine((n) => mcpNameValid(n) || n === MCP_EVERY, 'Not a usable MCP server name.')).max(MAX_MCP).optional(),
  mcpRead: z.array(z.string().max(64).refine(mcpNameValid, 'Not a usable MCP server name.')).max(MAX_MCP).optional(),
  grants: z.array(z.enum(AGENT_TOOL_GRANTS as [AgentToolGrant, ...AgentToolGrant[]])).max(MAX_GRANTS).optional(),
  localRuntime: z.enum(['strata', 'hermes']).optional(),
  localEndpoint: z.string().regex(/^[a-z0-9][a-z0-9-]{0,39}$/).optional(),
  commandMinutes: z.number().int().min(0).max(1440).optional(),
}).strict();

const secondSessionBodySchema = z.object({
  idempotencyKey: keySchema,
  /**
   * Explicit owner confirmation required to start a second session.
   * Setting `trustRuntime: true` authorizes creating an independent managed session
   * in a newly allocated git worktree under the exact inherited (or narrowed) project
   * scope of this persistent agent — it never widens permissions or merges agents.
   */
  trustRuntime: z.boolean(),
  title: z.string().trim().min(1).max(160).optional(),
  config: partialConfigSchema.optional(),
}).strict();

const POLICY_RANK: Record<string, number> = { review: 0, workspace: 1 };
const ROLE_WRITE_RANK: Record<string, number> = { review: 0, coordinate: 0, edit: 1, test: 1 };
const ACCESS_RANK: Record<string, number> = { restricted: 0, standard: 1, workspace: 2, full: 2, all: 2 };
const NETWORK_RANK: Record<string, number> = { off: 0, ask: 1, allowlist: 1, on: 2 };
const APPROVALS_RANK: Record<string, number> = { ask: 0, 'on-request': 0, scoped: 1, trusted: 2, never: 2, auto: 2 };

function rankOf(table: Record<string, number>, value: string | undefined, fallback: number): number {
  if (!value) return fallback;
  const hit = table[value.trim().toLowerCase()];
  return hit === undefined ? Number.POSITIVE_INFINITY : hit;
}

function assertSubset(label: string, overrideItems: readonly string[] | undefined, sourceItems: readonly string[] | undefined, normalize?: (v: string) => string): void {
  if (!overrideItems) return;
  const norm = normalize ?? ((v: string) => v);
  const allowed = new Set((sourceItems ?? []).map(norm));
  const added = overrideItems.filter((item) => !allowed.has(norm(item)));
  if (added.length > 0) {
    throw coded(
      `Second session config cannot widen ${label} beyond the source agent (added: ${added.join(', ')}).`,
      'FORBIDDEN',
    );
  }
}

/**
 * Ensures any optional `input.config` override on a second session stays equal-or-narrower
 * than `sourceConfig` (Orion O-7). Allows `model` and `effort` selection; rejects (`403 FORBIDDEN`)
 * any widening of `policy`, `role`, `access`, `network`, `approvals`, `domains`, `tools`,
 * `grants`, `mcp`, `mcpRead`, `locations`, `commandMinutes`, `localRuntime`, or `localEndpoint`.
 */
export function assertNoConfigWidening(
  sourceConfig: ManagedConfig,
  overrideConfig: Partial<ManagedConfig> | undefined,
): void {
  if (!overrideConfig) return;

  if (overrideConfig.policy !== undefined) {
    const srcRank = rankOf(POLICY_RANK, sourceConfig.policy, 0);
    const ovrRank = rankOf(POLICY_RANK, overrideConfig.policy, 0);
    if (ovrRank > srcRank) {
      throw coded(
        `Second session config cannot widen policy from "${sourceConfig.policy}" to "${overrideConfig.policy}".`,
        'FORBIDDEN',
      );
    }
  }

  if (overrideConfig.role !== undefined) {
    const srcRole = sourceConfig.role ?? (sourceConfig.policy === 'workspace' ? 'edit' : 'review');
    const srcWriteRank = rankOf(ROLE_WRITE_RANK, srcRole, 0);
    const ovrWriteRank = rankOf(ROLE_WRITE_RANK, overrideConfig.role, 0);
    if (ovrWriteRank > srcWriteRank) {
      throw coded(
        `Second session config cannot widen role from "${srcRole}" to "${overrideConfig.role}".`,
        'FORBIDDEN',
      );
    }
  }

  if (overrideConfig.access !== undefined) {
    const srcAccess = sourceConfig.access ?? 'restricted';
    const srcRank = rankOf(ACCESS_RANK, srcAccess, 0);
    const ovrRank = rankOf(ACCESS_RANK, overrideConfig.access, Number.POSITIVE_INFINITY);
    if (ovrRank > srcRank) {
      throw coded(
        `Second session config cannot widen access mode from "${srcAccess}" to "${overrideConfig.access}".`,
        'FORBIDDEN',
      );
    }
  }

  if (overrideConfig.network !== undefined) {
    const srcNet = sourceConfig.network ?? 'off';
    const srcRank = rankOf(NETWORK_RANK, srcNet, 0);
    const ovrRank = rankOf(NETWORK_RANK, overrideConfig.network, Number.POSITIVE_INFINITY);
    if (ovrRank > srcRank) {
      throw coded(
        `Second session config cannot widen network access from "${srcNet}" to "${overrideConfig.network}".`,
        'FORBIDDEN',
      );
    }
  }

  if (overrideConfig.approvals !== undefined) {
    const srcApprovals = sourceConfig.approvals ?? 'ask';
    const srcRank = rankOf(APPROVALS_RANK, srcApprovals, 0);
    const ovrRank = rankOf(APPROVALS_RANK, overrideConfig.approvals, Number.POSITIVE_INFINITY);
    if (ovrRank > srcRank) {
      throw coded(
        `Second session config cannot weaken approvals from "${srcApprovals}" to "${overrideConfig.approvals}".`,
        'FORBIDDEN',
      );
    }
  }

  assertSubset('domains', overrideConfig.domains, sourceConfig.domains, (d) => d.trim().toLowerCase());
  assertSubset('tools', overrideConfig.tools, sourceConfig.tools);
  assertSubset('grants', overrideConfig.grants, sourceConfig.grants);
  assertSubset('mcp', overrideConfig.mcp, sourceConfig.mcp);
  assertSubset('mcpRead', overrideConfig.mcpRead, sourceConfig.mcpRead);

  if (overrideConfig.locations !== undefined) {
    const srcLocations = sourceConfig.locations ?? [];
    for (const loc of overrideConfig.locations) {
      const normLoc = normalizeWorkPath(loc.path);
      const match = srcLocations.find((s) => normalizeWorkPath(s.path) === normLoc);
      if (!match || (loc.write && !match.write)) {
        throw coded(
          `Second session config cannot add or widen extra work location "${loc.path}" beyond the source agent.`,
          'FORBIDDEN',
        );
      }
    }
  }

  if (overrideConfig.commandMinutes !== undefined) {
    const srcMinutes = sourceConfig.commandMinutes;
    if (srcMinutes !== 0) {
      const ceiling = srcMinutes ?? 30;
      if (overrideConfig.commandMinutes === 0 || overrideConfig.commandMinutes > ceiling) {
        throw coded(
          `Second session config cannot widen commandMinutes beyond the source agent (${ceiling}).`,
          'FORBIDDEN',
        );
      }
    }
  }

  if (overrideConfig.localRuntime !== undefined && overrideConfig.localRuntime !== sourceConfig.localRuntime) {
    throw coded('Second session config cannot change localRuntime from the source agent.', 'FORBIDDEN');
  }
  if (overrideConfig.localEndpoint !== undefined && overrideConfig.localEndpoint !== sourceConfig.localEndpoint) {
    throw coded('Second session config cannot change localEndpoint from the source agent.', 'FORBIDDEN');
  }
}

async function cleanupAllocatedWorktree(
  worktrees: NonNullable<AppContext['worktrees']>,
  wt: { path: string; branch: string },
): Promise<{ cleaned: boolean; detail?: string }> {
  try {
    const result = await worktrees.discard({ path: wt.path, branch: wt.branch });
    if (result.outcome === 'removed' || result.outcome === 'missing') {
      return { cleaned: true };
    }
    return { cleaned: false, detail: result.detail };
  } catch (err) {
    return { cleaned: false, detail: err instanceof Error ? err.message : String(err) };
  }
}

/**
 * Resolves the persistent agent identifier for a managed session (R5(a) & R5(b)):
 * uses the explicit `session.agentId` when present, otherwise derives the canonical
 * per-session identifier without ever auto-merging separate agents.
 */
export function resolvePersistentAgentId(session: Pick<ManagedSession, 'id' | 'agentId'>): string {
  const explicit = session.agentId?.trim();
  return explicit ? explicit : canonicalManagedAgentId(session.id);
}

/**
 * Lists all active (non-archived) managed sessions belonging to the given persistent `agentId`.
 */
export function listActiveSessionsForAgent(
  sessions: readonly ManagedSession[],
  agentId: string,
): ManagedSession[] {
  const target = agentId.trim();
  if (!target) return [];
  return sessions.filter((s) => !s.archivedAt && resolvePersistentAgentId(s) === target);
}

export function toActiveSessionView(s: ManagedSession): ActiveAgentSessionView {
  return {
    id: s.id,
    key: s.key,
    title: s.title,
    cwd: s.cwd,
    provider: s.provider,
    execution: s.execution,
    createdAt: s.createdAt,
    updatedAt: s.updatedAt,
    ...(s.parentSessionId ? { parentSessionId: s.parentSessionId } : {}),
  };
}

function normalizeWorkPath(p: string): string {
  return realpathLenient(p).toLowerCase();
}

function pathsCollide(a: string, b: string): boolean {
  const normA = normalizeWorkPath(a);
  const normB = normalizeWorkPath(b);
  if (normA === normB) return true;
  return isInside(normA, normB) || isInside(normB, normA);
}

function sanitizeWorktreeHandle(title: string, targetSessionId: string): string {
  const base = title
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .replace(/^[^a-z]+/, '')
    .slice(0, 12);
  const suffix = targetSessionId.slice(0, 8);
  const candidate = base ? `${base}-${suffix}` : `s-${suffix}`;
  return /^[a-z][a-z0-9-]{0,23}$/.test(candidate) ? candidate : `s-${suffix}`;
}

function sqliteProjectId(projectId: string | undefined): string | undefined {
  if (!projectId) return undefined;
  return ProjectIdSchema.safeParse(projectId).success ? projectId : deterministicEntityId('proj', projectId);
}

function registerSecondSessionInSqlite(
  db: LatticeDb,
  input: {
    source: ManagedSession;
    session: ManagedSession;
    agentId: string;
    worktreeBranch: string;
    worktreeCwd: string;
    allSessions: readonly ManagedSession[];
  },
): void {
  const { source, session, agentId, worktreeBranch, worktreeCwd, allSessions } = input;
  if (session.provider === 'cursor') return;
  const registry = new AgentRegistry(db);

  // Ensure the persistent agent row exists for `agentId` without ever merging distinct agents.
  if (!registry.getAgent(agentId)) {
    const rootSession = allSessions.find((s) => canonicalManagedAgentId(s.id) === agentId) ?? source;
    if (canonicalManagedAgentId(rootSession.id) === agentId && rootSession.provider !== 'cursor') {
      upsertSingleShadowManagedSession(db, rootSession);
    } else if (!registry.getAgent(agentId)) {
      const handleBase = sanitizeWorktreeHandle(source.title, source.id);
      registry.createAgent({
        id: agentId,
        handle: handleBase,
        displayName: (source.title.trim() || handleBase).slice(0, 80),
        hue: 210,
        persona: '',
        roleDefaults: {
          role: source.config.role ?? (source.config.policy === 'workspace' ? 'edit' : 'review'),
          policy: source.config.policy,
          network: source.config.network ?? 'off',
          ...(source.config.model ? { model: source.config.model } : {}),
        },
        trustTier: source.config.access === 'restricted' ? 'restricted' : 'standard',
        preferredProvider: session.provider as AllowedBackend,
      });
    }
  }

  const execId = deterministicLegacyExecId(session.id);
  const worktreeId = deterministicEntityId('wt', `${worktreeBranch}:${worktreeCwd}`);
  const conversationId = deterministicEntityId('conv', session.key);
  const projectId = sqliteProjectId(session.projectId);

  if (registry.getSession(execId)) {
    db.rawDb
      .prepare(
        `UPDATE execution_sessions
         SET agent_id = ?,
             worktree_id = COALESCE(worktree_id, ?),
             conversation_id = COALESCE(conversation_id, ?),
             mode = CASE WHEN mode = 'history_import' THEN 'structured_turn' ELSE mode END
         WHERE id = ?`,
      )
      .run(agentId, worktreeId, conversationId, execId);
    return;
  }

  registry.createSession({
    id: execId,
    agentId,
    ...(projectId ? { projectId } : {}),
    worktreeId,
    cwd: worktreeCwd,
    provider: session.provider as AllowedBackend,
    mode: 'structured_turn',
    access: session.config.policy === 'workspace' ? 'write' : 'read',
    state: 'idle',
    custodyState: 'idle',
    conversation: { conversationId },
  });
}

/**
 * Registers the R5(b) persistent-agent active-sessions read route and explicit second-session creation route.
 */
export function registerSecondSessionRoutes(api: Hono, ctx: AppContext, wrap: ManagedRouteWrap): void {
  const managed = ctx.agents.managed!;

  const listProjected = (): ManagedSession[] => {
    const base = managed.list();
    return ctx.agentRegistryShadow ? ctx.agentRegistryShadow.projectSessions(base) : base;
  };

  api.get('/managed/agents/:agentId/sessions', wrap((c) => {
    const rawParam = (c.req.param('agentId') ?? '').trim();
    if (!AGENT_ID_PARAM_RE.test(rawParam)) {
      throw coded('Invalid agent identifier.', 'BAD_REQUEST');
    }
    const visible = listProjected();
    const matchedSession = SESSION_ID_RE.test(rawParam)
      ? managed.all().find((s) => s.id === rawParam)
      : undefined;
    const agentId = matchedSession ? resolvePersistentAgentId(matchedSession) : rawParam;
    const activeSessions = listActiveSessionsForAgent(visible, agentId).map(toActiveSessionView);
    return {
      agentId,
      sessions: activeSessions,
      activeCount: activeSessions.length,
    };
  }));

  api.post('/managed/sessions/:id/second-session', wrap(async (c) => {
    const sourceId = c.req.param('id') ?? '';
    if (!SESSION_ID_RE.test(sourceId)) {
      throw coded('Invalid managed session.', 'BAD_REQUEST');
    }
    const input = await body(c, secondSessionBodySchema);
    if (input.trustRuntime !== true || input.config?.trustRuntime === false) {
      return c.json(
        {
          error:
            'Explicit confirmation (trustRuntime: true) is required: this authorizes creating an independent managed session in a newly allocated git worktree under the exact inherited (or narrowed) project scope of this persistent agent, without widening permissions or merging agents.',
          code: 'NOT_APPROVED',
        },
        403,
      );
    }

    const source = managed.all().find((s) => s.id === sourceId);
    if (!source) {
      throw coded('Managed session not found.', 'NOT_FOUND');
    }
    const identity = ctx.orchestration.store.identityHoldReason(source.id);
    if (identity) throw coded(identity, 'CONFLICT');
    if (source.archivedAt) {
      throw coded('Cannot start a second session from an archived agent.', 'BAD_REQUEST');
    }
    if (source.provider === 'cursor') {
      throw coded('Cursor integration has been removed; cannot start a second session.', 'BAD_REQUEST');
    }

    const agentId = resolvePersistentAgentId(source);

    if (!source.projectId) {
      throw coded('Starting a second session requires a bound project with a git repository folder.', 'BAD_REQUEST');
    }
    const project = ctx.store.state.projects.find((p) => p.id === source.projectId && !p.archived);
    if (!project?.rootPath) {
      throw coded('Starting a second session requires a non-archived project with a valid work folder.', 'BAD_REQUEST');
    }
    const locationProblem = managed.workLocationProblem(project.rootPath);
    if (locationProblem) {
      throw coded(locationProblem, 'FORBIDDEN');
    }
    if (!ctx.worktrees) {
      throw coded('Worktree service is unavailable; cannot isolate a second session.', 'BAD_REQUEST');
    }

    assertNoConfigWidening(source.config, input.config);

    const { accessContract: _ignoredContract, ...sourceCfgRest } = source.config;
    const { accessContract: _ignoredOverrideContract, ...overrideCfgRest } = input.config ?? {};
    const validatedConfig: ManagedConfig = {
      ...sourceCfgRest,
      ...overrideCfgRest,
      trustRuntime: true,
    };

    const targetId = sha256(`managed-create:${input.idempotencyKey}`).slice(0, 32);
    const existing = managed.all().find((s) => s.id === targetId);
    if (existing) {
      // Delegate to managed.create for exact idempotency/conflict verification without allocating a duplicate worktree.
      const replayed = managed.create({
        idempotencyKey: input.idempotencyKey,
        provider: source.provider,
        title: input.title ?? existing.title,
        projectId: source.projectId,
        workRoot: existing.cwd,
        agentId,
        parentSessionId: source.id,
        config: validatedConfig,
      });
      const activeSessions = listActiveSessionsForAgent(listProjected(), agentId).map(toActiveSessionView);
      return {
        session: replayed,
        agentId,
        worktreePath: replayed.cwd,
        activeSessions,
        activeCount: activeSessions.length,
      };
    }

    // Preflight store writability and admission BEFORE checking/allocating a worktree so a readOnly
    // store or invalid configuration never allocates an unused worktree or branch (Orion O-7).
    ctx.orchestration.store.assertExecutionAvailable();
    managed.checkCreate(project.rootPath, [{ provider: source.provider, config: validatedConfig }]);

    const avail = await ctx.worktrees.available(project.rootPath);
    if (!avail.ok) {
      throw coded(avail.reason, 'BAD_REQUEST');
    }

    const activeBefore = listActiveSessionsForAgent(managed.list(), agentId);
    const teamKey = `second-session:${agentId}:${targetId}`;
    const handle = sanitizeWorktreeHandle(source.title, targetId);
    const wt = await ctx.worktrees.ensure({
      projectRoot: project.rootPath,
      teamKey,
      handle,
    });

    const occupiedCwds = [source.cwd, project.rootPath, ...activeBefore.map((s) => s.cwd)];
    for (const existingCwd of occupiedCwds) {
      if (pathsCollide(wt.cwd, existingCwd)) {
        const wtNorm = normalizeWorkPath(wt.path);
        const touchesOccupiedRoot = occupiedCwds.some((c) => {
          const cNorm = normalizeWorkPath(c);
          return wtNorm === cNorm || isInside(wtNorm, cNorm);
        });
        const cleanup = touchesOccupiedRoot
          ? { cleaned: false, detail: 'colliding path overlaps an existing work location and was left untouched' }
          : await cleanupAllocatedWorktree(ctx.worktrees, wt);
        const suffix = cleanup.cleaned
          ? 'The newly allocated worktree was removed. Nothing was created.'
          : `Worktree cleanup could not be confirmed${cleanup.detail ? ` (${cleanup.detail})` : ''}.`;
        throw coded(
          `Allocated worktree path collides with an existing active session work location. ${suffix}`,
          'CONFLICT',
        );
      }
    }

    const title = input.title?.trim() || `${source.title} (session ${activeBefore.length + 1})`.slice(0, 160);
    let session: ManagedSession;
    try {
      session = managed.create({
        idempotencyKey: input.idempotencyKey,
        provider: source.provider,
        title,
        projectId: source.projectId,
        workRoot: wt.cwd,
        agentId,
        parentSessionId: source.id,
        config: validatedConfig,
      });
    } catch (err) {
      const cleanup = await cleanupAllocatedWorktree(ctx.worktrees, wt);
      const baseMsg = err instanceof Error ? err.message : String(err);
      const errCode = (err as { code?: string })?.code ?? 'UNAVAILABLE';
      const suffix = cleanup.cleaned
        ? 'The newly allocated worktree was removed. Nothing was created.'
        : `Worktree cleanup could not be confirmed${cleanup.detail ? ` (${cleanup.detail})` : ''}.`;
      throw coded(`${baseMsg} ${suffix}`, errCode);
    }

    const persistenceOwner = ctx.nativeHosts?.persistence ?? ctx.nativeHosts?.shadowDb;
    if (persistenceOwner?.isOpen && !persistenceOwner.readOnly) {
      registerSecondSessionInSqlite(persistenceOwner.db, {
        source,
        session,
        agentId,
        worktreeBranch: wt.branch,
        worktreeCwd: wt.cwd,
        allSessions: managed.all(),
      });
    }

    const activeSessions = listActiveSessionsForAgent(listProjected(), agentId).map(toActiveSessionView);
    return {
      session,
      agentId,
      worktreePath: wt.cwd,
      activeSessions,
      activeCount: activeSessions.length,
    };
  }, true));
}
