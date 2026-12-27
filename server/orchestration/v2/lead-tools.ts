import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { z } from 'zod';
import { appToolsChannel } from '../../../shared/runtime-contract.js';
import type {
  OrchestrationRunRecord,
  TransactionalOutboxItem,
  WakeCapabilityMode,
} from '../../../shared/runtime-contract-v2.js';
import type { Backend, ManagedAction, ManagedConfig, ManagedSession } from '../../../shared/unified.js';
import type { HostTool } from '../../agents/managed/host-tools.js';
import { TOOL_BRIDGE_NAME } from '../../agents/managed/turn-tools.js';
import { redactSecrets } from '../../agents/redact.js';
import type { HostOperationProbeResult } from '../../db/outbox.js';
import { DispatchCoordinatorError, resourcesReleased, type RunGrantScope } from './dispatcher.js';
import {
  matchesSessionToAgentId,
  resolvePersistentAgentId,
  type ManagedActionOutcomeLike,
  type ManagedWakeTarget,
} from './live-bridges.js';
import { MailboxError } from './mailbox.js';
import { RunTaskStoreError } from './run-task-store.js';
import { OrchestrationV2FacadeError, type OrchestrationV2Facade } from './service-facade.js';

export const SWARM_LEAD_TOOL_NAMES = [
  'swarm_run_status',
  'swarm_create_task',
  'swarm_dispatch_task',
  'swarm_check_updates',
  'swarm_ack_updates',
] as const;

export const KICKOFF_META_PREFIX = 'orch_v2:kickoff:';
export const KICKOFF_OPERATION_PREFIX = 'kickoff:';
export const KICKOFF_IDEMPOTENCY_PREFIX = 'swarm-v2:kickoff:';
const WORKER_DISPATCH_IDEMPOTENCY_PREFIX = 'swarm-dispatch:';

const MAX_KICKOFF_PROMPT_CHARS = 16_000;
const MAX_ERROR_CHARS = 400;
const KICKOFF_LEASE_OWNER = 'swarm-lead-kickoff';
const KICKOFF_LEASE_MS = 60_000;
const KICKOFF_ATTEMPT_MARKER = ':attempt:';

const KNOWN_PRE_SUBMIT_REFUSAL_CODES = new Set([
  'CONFLICT',
  'BAD_REQUEST',
  'FORBIDDEN',
  'UNAVAILABLE',
  'NOT_FOUND',
  'UNSUPPORTED',
  'TOO_LARGE',
  'INCOMPATIBLE',
  'PAUSED',
  'AUTHORITY_DENIED',
]);

export type KickoffRecordState = 'submitting' | 'committed' | 'uncertain' | 'failed';

export interface SwarmLeadKickoffRecord {
  readonly stopRequested?: boolean;
  readonly runId: string;
  readonly operationId: string;
  readonly idempotencyKey: string;
  readonly leadAgentId: string;
  readonly managedSessionId?: string;
  readonly mode: WakeCapabilityMode;
  readonly state: KickoffRecordState;
  readonly sendActionId?: string;
  readonly mailboxMessageId?: string;
  readonly attempt?: number;
  readonly preSubmitRefusal?: boolean;
  readonly executionSettled?: boolean;
  readonly startedAt: string;
  readonly committedAt?: string;
  readonly reconciledAt?: string;
  readonly error?: string;
}

export type KickoffRunLeadState =
  | 'committed'
  | 'already_kicked_off'
  | 'notified_for_pull'
  | 'refused'
  | 'uncertain';

export interface KickoffRunLeadOptions {
  readonly nowMs?: number;
}

export interface KickoffRunLeadResult {
  readonly ok: boolean;
  readonly state: KickoffRunLeadState;
  readonly runId: string;
  readonly operationId: string;
  readonly leadAgentId?: string;
  readonly managedSessionId?: string;
  readonly mode?: WakeCapabilityMode;
  readonly sendActionId?: string;
  readonly mailboxMessageId?: string;
  readonly turnExecutionClaimed: boolean;
  readonly retainedPending?: boolean;
  readonly reconciledFrom?: 'submitting' | 'uncertain';
  readonly code?: string;
  readonly error?: string;
}

export interface KickoffStartupReconciliationReport {
  readonly checked: number;
  readonly committed: number;
  readonly markedUncertain: number;
  readonly markedFailed: number;
  readonly skipped: number;
  readonly runIds: readonly string[];
}

export interface SwarmLeadHostToolsDeps {
  readonly orch: OrchestrationV2Facade;
  readonly session: ManagedSession;
  readonly action?: ManagedAction;
  readonly getManaged?: () => ManagedWakeTarget | undefined;
  readonly getPause?: () => { holding(): string | undefined } | undefined;
  readonly getTrustedRepoAliases: (runId: string) => readonly string[];
  readonly now?: () => Date;
}

export interface KickoffRunLeadDeps {
  readonly orch: OrchestrationV2Facade;
  readonly getManaged?: () => ManagedWakeTarget | undefined;
  readonly getPause?: () => { holding(): string | undefined } | undefined;
  readonly getTrustedRepoAliases: (runId: string) => readonly string[];
  readonly now?: () => Date;
}

function sha256Hex(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}

function sanitizeErrorText(value: string): string {
  return redactSecrets(value).replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim().slice(0, MAX_ERROR_CHARS) || 'Operation refused.';
}

function extractErrorCode(err: unknown): string | undefined {
  if (
    err instanceof OrchestrationV2FacadeError
    || err instanceof DispatchCoordinatorError
    || err instanceof RunTaskStoreError
    || err instanceof MailboxError
  ) {
    return err.code;
  }
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code;
  }
  return undefined;
}

function readKickoffRecord(rawDb: DatabaseSync, runId: string): SwarmLeadKickoffRecord | undefined {
  const row = rawDb
    .prepare('SELECT value FROM metadata WHERE key = ?')
    .get(`${KICKOFF_META_PREFIX}${runId}`) as { value?: string } | undefined;
  if (!row || typeof row.value !== 'string') return undefined;
  try {
    return JSON.parse(row.value) as SwarmLeadKickoffRecord;
  } catch {
    return undefined;
  }
}

function writeKickoffRecord(rawDb: DatabaseSync, record: SwarmLeadKickoffRecord): void {
  rawDb
    .prepare(
      `INSERT INTO metadata(key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(`${KICKOFF_META_PREFIX}${record.runId}`, JSON.stringify(record));
}

function kickoffOperationIdForAttempt(runId: string, attempt: number): string {
  return attempt <= 1
    ? `${KICKOFF_OPERATION_PREFIX}${runId}`
    : `${KICKOFF_OPERATION_PREFIX}${runId}${KICKOFF_ATTEMPT_MARKER}${attempt}`;
}

function extractRunIdFromKickoffOpId(operationId: string): string {
  if (!operationId.startsWith(KICKOFF_OPERATION_PREFIX)) return '';
  const rest = operationId.slice(KICKOFF_OPERATION_PREFIX.length);
  const idx = rest.indexOf(KICKOFF_ATTEMPT_MARKER);
  return (idx >= 0 ? rest.slice(0, idx) : rest).trim();
}

function pickAllowedToolName(
  grant: RunGrantScope | undefined,
  candidates: readonly string[],
  fallbackToolName: string,
): string {
  const allowed = grant?.allowedTools;
  if (!allowed) return fallbackToolName;
  for (const candidate of candidates) {
    if (allowed.includes(candidate)) return candidate;
  }
  return fallbackToolName;
}

function formatToolJson(payload: Record<string, unknown>): string {
  return JSON.stringify(payload);
}

function formatToolError(code: string, error: string): string {
  return formatToolJson({
    ok: false,
    code,
    error: sanitizeErrorText(error),
  });
}

function parseActionHint(
  orch: OrchestrationV2Facade,
  action?: ManagedAction,
): { readonly hasExplicitHint: boolean; readonly hintedRunId?: string; readonly isNonLeadAction?: boolean } {
  const key = action?.key?.trim();
  if (key) {
    if (key.startsWith(WORKER_DISPATCH_IDEMPOTENCY_PREFIX)) {
      return { hasExplicitHint: true, isNonLeadAction: true };
    }
    if (key.startsWith(KICKOFF_IDEMPOTENCY_PREFIX)) {
      const runId = key.slice(KICKOFF_IDEMPOTENCY_PREFIX.length).split(':lead:')[0]!.trim();
      return { hasExplicitHint: true, ...(runId ? { hintedRunId: runId } : {}) };
    }
    if (key.startsWith('swarm-mail:')) {
      const rest = key.slice('swarm-mail:'.length);
      const mailId = rest.split(':op:')[0]?.trim();
      const runId = mailId ? orch.mailbox.getMessage(mailId)?.runId?.trim() : undefined;
      return { hasExplicitHint: true, ...(runId ? { hintedRunId: runId } : {}) };
    }
  }

  const actionId = action?.id?.trim();
  if (actionId) {
    if (orch.dispatcher.isWorkerDispatchAction?.(actionId)) {
      return { hasExplicitHint: true, isNonLeadAction: true };
    }
    const byActionId = orch.dispatcher.getRunIdForWakeAction?.(actionId);
    if (byActionId) {
      return { hasExplicitHint: true, hintedRunId: byActionId };
    }
  }

  const scopedRunId = action?.scope?.runId?.trim();
  if (scopedRunId) {
    return { hasExplicitHint: true, hintedRunId: scopedRunId };
  }

  return { hasExplicitHint: false };
}

/**
 * Resolves the active (`status === 'running'`, non-stopped) orchestration v2 run for which
 * `session` is currently the assigned, non-removed Lead Agent (`coordinatorAgentId`).
 * Returns `undefined` for workers, non-Lead sessions, Draft (`pending`), `paused`, `stopped`,
 * `completed`, `failed`, or retired `'cursor'` sessions.
 *
 * R3-2 / R4-1 strict action-hint binding:
 * - Action attribution is checked FIRST, before checking `matching.length === 1`.
 * - Every worker dispatch action (`swarm-dispatch:*` key or tracked/persisted worker dispatch action ID)
 *   is classified as non-Lead (`isNonLeadAction: true`) BEFORE checking `action.scope.runId` or
 *   `matching.length === 1` and immediately refuses (`undefined`, `[]` tools).
 * - Any explicit Swarm hint (`swarm-v2:kickoff:<runId>`, `swarm-mail:<mailId>`, tracked/persisted
 *   action ID, or `action.scope.runId`) MUST match an active run in `matching`; stale or mismatched
 *   hints refuse (`undefined`) and NEVER fall back to another active run.
 * - Unhinted turns bind ONLY when unambiguous (`matching.length === 1`), refusing (`undefined`)
 *   when multiple active runs share the same Lead session.
 */
export function resolveActiveLeadRunForSession(
  orch: OrchestrationV2Facade,
  session: ManagedSession,
  action?: ManagedAction,
): OrchestrationRunRecord | undefined {
  if (session.provider === 'cursor' || session.archivedAt) {
    return undefined;
  }
  const runningRuns = orch.runs.listRuns({ status: 'running' });
  if (runningRuns.length === 0) return undefined;

  const matching: OrchestrationRunRecord[] = [];
  for (const run of runningRuns) {
    if (!run.coordinatorAgentId) continue;
    if (orch.isRunStopped(run.id)) continue;
    if (!matchesSessionToAgentId(session.id, run.coordinatorAgentId, orch.wakeNegotiator)) continue;
    if (orch.isAgentRemovedFromRun(run.id, run.coordinatorAgentId)) continue;
    matching.push(run);
  }
  if (matching.length === 0) return undefined;

  const hint = parseActionHint(orch, action);
  if (hint.isNonLeadAction === true) {
    return undefined;
  }
  if (hint.hasExplicitHint) {
    if (!hint.hintedRunId) return undefined;
    return matching.find((r) => r.id === hint.hintedRunId);
  }

  if (matching.length === 1) return matching[0];
  return undefined;
}

const SWARM_LEAD_PROTOCOL_BASE = [
  'Swarm Lead protocol (from Lattice Aspect): you are the assigned Lead Agent coordinating this active Swarm Run through Lattice Aspect\'s Swarm Lead tools (in Claude: mcp__agentic_os__<name>; in Codex: agentic_os_<name>). Every tool call is checked live against your authorized RunGrant, PauseControl, and Stop fences; a refused call changes nothing and explains why.',
  '- Call swarm_run_status to inspect the current run objective, tasks, bound workers, grant bounds, and pending updates.',
  '- Plan work with swarm_create_task (title, optional description, priority, dependsOnTaskIds, acceptanceCriteria). Tasks are automatically bound to this run\'s authorized project scope.',
  '- Delegate ready tasks with swarm_dispatch_task (taskId, optional agentId/prompt/label/role). Omit agentId to provision new workers, each isolated on its own git worktree; dispatch independent tasks in parallel.',
  '- Have finished work reviewed: a reviewer (or you) records the verdict with swarm_record_review (taskId, verdict, findings), and findings are added (by that reviewer), sent to the agent that did the task or to the Issues board (swarm_add_finding, swarm_route_finding). The agent that fixes a finding reports it with swarm_report_fix; the reviewer, or you, checks the fix and resolves it with swarm_resolve_finding.',
  '- You are automatically woken when workers finish or fail. Call swarm_check_updates to inspect pending run-scoped mailbox updates and swarm_ack_updates to acknowledge handled message IDs.',
  '- Never attempt to target another run or project, and stop immediately if the run is paused, stopped, or its grant is revoked or expired.',
].join('\n');

/**
 * Builds the runtime-aware Swarm Lead protocol matching every supported Lattice Aspect runtime's
 * ordinary HostTool delivery channel (Claude in-process MCP, Codex dynamic tools, tool bridge for
 * Gemini/Grok/OpenCode/Local · Hermes, plain functions for Local · Strata).
 */
export function swarmLeadProtocol(
  provider: Backend,
  config?: Partial<Pick<ManagedConfig, 'localRuntime' | 'access'>>,
): string {
  if (provider === 'claude' || provider === 'codex') {
    return SWARM_LEAD_PROTOCOL_BASE;
  }
  const named = appToolsChannel(provider, config) === 'bridge'
    ? `the tools of the ${TOOL_BRIDGE_NAME} MCP server Lattice Aspect gives you (swarm_run_status, swarm_create_task, swarm_dispatch_task, swarm_check_updates, swarm_ack_updates, and the review tools)`
    : 'Lattice Aspect\'s Swarm Lead tools beside your file tools (swarm_run_status, swarm_create_task, swarm_dispatch_task, swarm_check_updates, swarm_ack_updates, and the review tools)';
  const [first, ...rest] = SWARM_LEAD_PROTOCOL_BASE.split('\n');
  return [
    first!.replace(
      /through Lattice Aspect's Swarm Lead tools \(in Claude: mcp__agentic_os__<name>; in Codex: agentic_os_<name>\)/,
      `through ${named}`,
    ),
    ...rest,
  ].join('\n');
}

export function buildSwarmLeadKickoffPrompt(input: {
  readonly run: OrchestrationRunRecord;
  readonly orch: OrchestrationV2Facade;
  readonly provider: Backend;
  readonly config?: Partial<Pick<ManagedConfig, 'localRuntime' | 'access'>>;
}): string {
  const { run, orch, provider, config } = input;
  const meta = orch.getRunMeta(run.id);
  const grant = orch.getRunGrant(run.id);
  const tasks = orch.runs.listTasks(run.id);
  const workers = orch.listRunAgents(run.id);

  const lines: string[] = [
    `[Swarm Run Kickoff · ${run.id}] ${redactSecrets(run.title).trim().slice(0, 200)}`,
    '',
    `Run ID: ${run.id}`,
    ...(run.projectId ? [`Authorized Project Scope: ${redactSecrets(run.projectId)}`] : []),
    ...(meta?.baseBranch ? [`Base Branch: ${redactSecrets(meta.baseBranch)}`] : []),
    ...(meta?.objective ? ['', `Objective:\n${redactSecrets(meta.objective).trim()}`] : []),
  ];

  if (grant) {
    const grantFacts: string[] = [];
    if (grant.expiresAt) grantFacts.push(`expiresAt=${grant.expiresAt}`);
    if (grant.maxAgents !== undefined) grantFacts.push(`maxAgents=${grant.maxAgents}`);
    if (grant.maxParallel !== undefined) grantFacts.push(`maxParallel=${grant.maxParallel}`);
    if (grant.maxDispatches !== undefined) grantFacts.push(`maxDispatches=${grant.maxDispatches}`);
    if (grant.maxWakes !== undefined) grantFacts.push(`maxWakes=${grant.maxWakes}`);
    if (grant.allowScopedWorkers !== undefined) grantFacts.push(`allowScopedWorkers=${String(grant.allowScopedWorkers)}`);
    if (grant.allowedRepos?.length) grantFacts.push(`allowedRepos=${grant.allowedRepos.map((r) => redactSecrets(r)).join(', ')}`);
    if (grantFacts.length > 0) {
      lines.push('', `Authorized RunGrant Bounds: ${grantFacts.join(' · ')}`);
    }
  }

  if (tasks.length > 0) {
    lines.push(
      '',
      `Existing Tasks (${tasks.length}):`,
      ...tasks.slice(0, 20).map((t) => `- ${t.id} [${t.status}]: ${redactSecrets(t.title).slice(0, 140)}`),
    );
  }
  if (workers.length > 0) {
    lines.push(
      '',
      `Bound Run Agents (${workers.length}):`,
      ...workers.slice(0, 20).map((w) => `- ${w.agentId} (${w.kind})`),
    );
  }

  lines.push(
    '',
    swarmLeadProtocol(provider, config),
    '',
    'Begin coordinating this run now: inspect state if needed, create tasks for the objective, and dispatch independent tasks to workers in parallel.',
  );

  return lines.join('\n').slice(0, MAX_KICKOFF_PROMPT_CHARS);
}

const runStatusInputSchema = z.object({}).strict();

const createTaskInputSchema = z.object({
  title: z.string().trim().min(1).max(240).describe('Short imperative task title (1..240 chars)'),
  description: z.string().max(16_000).optional().describe('Detailed task instructions for the worker'),
  priority: z.enum(['low', 'medium', 'high', 'urgent']).optional().describe('Optional task priority'),
  dependsOnTaskIds: z.array(z.string().trim().min(1).max(160)).max(50).optional().describe('Prerequisite task IDs in this run'),
  acceptanceCriteria: z.array(z.string().trim().min(1).max(500)).max(50).optional().describe('Verification criteria for task completion'),
}).strict();

const dispatchTaskInputSchema = z.object({
  taskId: z.string().trim().min(1).max(160).describe('ID of a task belonging to this run'),
  agentId: z.string().trim().min(1).max(160).optional().describe('Optional explicitly bound worker agentId; omit to provision an isolated scoped worker'),
  prompt: z.string().trim().min(1).max(16_000).optional().describe('Optional override prompt sent to the worker'),
  label: z.string().trim().min(1).max(120).optional().describe('Optional label when provisioning a fresh scoped worker'),
  role: z.enum(['review', 'edit', 'test', 'coordinate']).optional().describe('Optional role when provisioning a fresh scoped worker'),
}).strict();

const checkUpdatesInputSchema = z.object({
  includeDelivered: z.boolean().optional().describe('Include already-delivered unacknowledged updates alongside pending ones'),
  maxItems: z.number().int().min(1).max(100).optional().describe('Maximum number of run-scoped updates to return (default 50)'),
}).strict();

const ackUpdatesInputSchema = z.object({
  messageIds: z.array(z.string().trim().min(1).max(160)).min(1).max(100).describe('Mailbox message IDs belonging to this Lead and this run'),
}).strict();

interface ValidatedLeadContext {
  readonly run: OrchestrationRunRecord;
  readonly leadAgentId: string;
  readonly grant: RunGrantScope;
  readonly trustedRepoAliases: readonly string[];
  readonly nowMs: number;
}

function validateLiveLeadToolCall(
  deps: SwarmLeadHostToolsDeps,
  runId: string,
  toolCandidates: readonly string[],
  fallbackToolName: string,
): { readonly ok: true; readonly ctx: ValidatedLeadContext } | { readonly ok: false; readonly response: string } {
  const paused = deps.getPause?.()?.holding();
  if (paused) {
    return { ok: false, response: formatToolError('PAUSED', `Swarm Lead tool refused while paused: ${paused}`) };
  }

  const run = deps.orch.runs.getRun(runId);
  if (!run) {
    return { ok: false, response: formatToolError('NOT_FOUND', `Run ${runId} no longer exists.`) };
  }
  if (deps.orch.isRunStopped(runId) || run.status !== 'running') {
    return {
      ok: false,
      response: formatToolError('CONFLICT', `Run ${runId} is ${run.status} (stopped or inactive); Lead actions are blocked.`),
    };
  }
  if (!run.coordinatorAgentId) {
    return {
      ok: false,
      response: formatToolError('AUTHORITY_DENIED', `Run ${runId} has no assigned Lead Agent.`),
    };
  }
  if (!matchesSessionToAgentId(deps.session.id, run.coordinatorAgentId, deps.orch.wakeNegotiator)) {
    return {
      ok: false,
      response: formatToolError('AUTHORITY_DENIED', `Session ${deps.session.id} is no longer the assigned Lead Agent for run ${runId}.`),
    };
  }
  if (deps.orch.isAgentRemovedFromRun(runId, run.coordinatorAgentId)) {
    return {
      ok: false,
      response: formatToolError('AUTHORITY_DENIED', `Lead Agent ${run.coordinatorAgentId} has been removed from run ${runId}.`),
    };
  }

  const nowMs = (deps.now ? deps.now() : new Date()).getTime();
  const trustedRepoAliases = deps.getTrustedRepoAliases(runId);
  const currentGrant = deps.orch.getRunGrant(runId);
  const resolvedToolName = pickAllowedToolName(currentGrant, toolCandidates, fallbackToolName);

  try {
    const grant = deps.orch.assertRunGrantAllowsAction(runId, {
      toolName: resolvedToolName,
      trustedRepoAliases,
      nowMs,
    });
    // BB-1 / BB-3: Re-read live native Lead session and verify canonical cwd / stale binding / symlink containment!
    deps.orch.dispatcher.validateLiveBoundSessionForRun(runId, run.coordinatorAgentId, deps.session.id, {
      trustedRepoAliases,
      nowMs,
      fallbackSession: deps.getManaged?.()?.list().find((s) => s.id === deps.session.id) ?? deps.session,
    });
    return {
      ok: true,
      ctx: {
        run,
        leadAgentId: run.coordinatorAgentId,
        grant,
        trustedRepoAliases,
        nowMs,
      },
    };
  } catch (err) {
    const code = extractErrorCode(err) ?? 'AUTHORITY_DENIED';
    const message = err instanceof Error ? err.message : String(err);
    return { ok: false, response: formatToolError(code, message) };
  }
}

function parseSanitizedMailboxPayload(payloadJson: string): unknown {
  try {
    const parsed: unknown = JSON.parse(payloadJson);
    if (typeof parsed === 'string') return redactSecrets(parsed);
    if (parsed && typeof parsed === 'object') {
      return JSON.parse(redactSecrets(JSON.stringify(parsed))) as unknown;
    }
    return parsed;
  } catch {
    return redactSecrets(payloadJson);
  }
}

/**
 * Production Swarm Lead `HostTool` boundary for orchestration v2 (BB-1).
 *
 * Exposes the 5 bounded, fail-closed Swarm Lead tools ONLY when `session` resolves to the
 * assigned, non-removed Lead (`coordinatorAgentId`) of an active (`status === 'running'`, non-stopped)
 * v2 run. Returns `[]` for workers, non-Lead sessions, Draft (`pending`), `paused`, `stopped`,
 * `completed`, `failed`, or retired `'cursor'` sessions.
 */
export function createSwarmLeadHostTools(deps: SwarmLeadHostToolsDeps): HostTool[] {
  const activeRun = resolveActiveLeadRunForSession(deps.orch, deps.session, deps.action);
  if (!activeRun || !activeRun.coordinatorAgentId) {
    return [];
  }
  const boundRunId = activeRun.id;

  const runStatusTool: HostTool<typeof runStatusInputSchema> = {
    name: 'swarm_run_status',
    description: 'Inspect your active Swarm Run metadata, tasks, bound workers, RunGrant bounds, and run-scoped pending mailbox update count.',
    input: runStatusInputSchema,
    run: () => {
      const check = validateLiveLeadToolCall(
        deps,
        boundRunId,
        ['swarm_run_status', 'check_updates', 'swarm_check_updates', 'dispatch_task', 'create_task'],
        'swarm_run_status',
      );
      if (!check.ok) return check.response;
      const { run, leadAgentId, grant } = check.ctx;
      const meta = deps.orch.getRunMeta(boundRunId);
      const tasks = deps.orch.runs.listTasks(boundRunId);
      const workers = deps.orch.listRunAgents(boundRunId);
      const runningAgentIds = deps.orch.listRunningAgentIds(boundRunId);
      const usage = deps.orch.getRunUsageCounts(boundRunId);
      const pendingUpdates = deps.orch.mailbox.listMessages({
        recipientAgentId: leadAgentId,
        runId: boundRunId,
        status: 'pending',
      });
      return formatToolJson({
        ok: true,
        run: {
          id: run.id,
          title: redactSecrets(run.title),
          status: run.status,
          ...(run.projectId ? { projectId: run.projectId } : {}),
          coordinatorAgentId: leadAgentId,
          ...(meta?.objective ? { objective: meta.objective } : {}),
          ...(meta?.baseBranch ? { baseBranch: meta.baseBranch } : {}),
          createdAt: run.createdAt,
          updatedAt: run.updatedAt,
        },
        tasks: tasks.map((t) => ({
          id: t.id,
          title: redactSecrets(t.title),
          status: t.status,
          ...(t.assignedAgentId ? { assignedAgentId: t.assignedAgentId } : {}),
          dependsOnTaskIds: t.dependsOnTaskIds,
          acceptanceCriteria: t.acceptanceCriteria.map((c) => redactSecrets(c)),
          createdAt: t.createdAt,
          updatedAt: t.updatedAt,
        })),
        workers: workers.map((w) => ({
          agentId: w.agentId,
          managedSessionId: w.managedSessionId,
          kind: w.kind,
          ...(w.branch ? { branch: w.branch } : {}),
          attachedAt: w.attachedAt,
        })),
        runningAgentIds,
        grant: {
          authorizedAt: grant.authorizedAt,
          ...(grant.expiresAt ? { expiresAt: grant.expiresAt } : {}),
          ...(grant.allowedTools !== undefined ? { allowedTools: grant.allowedTools } : {}),
          ...(grant.allowedRepos !== undefined ? { allowedRepos: grant.allowedRepos } : {}),
          ...(grant.maxAgents !== undefined ? { maxAgents: grant.maxAgents } : {}),
          ...(grant.maxParallel !== undefined ? { maxParallel: grant.maxParallel } : {}),
          ...(grant.maxDispatches !== undefined ? { maxDispatches: grant.maxDispatches } : {}),
          ...(grant.maxWakes !== undefined ? { maxWakes: grant.maxWakes } : {}),
          ...(grant.allowScopedWorkers !== undefined ? { allowScopedWorkers: grant.allowScopedWorkers } : {}),
          autoWakeCoordinator: grant.autoWakeCoordinator !== false,
          dispatchesUsed: usage.dispatchesUsed,
          wakesUsed: usage.wakesUsed,
        },
        pendingUpdatesCount: pendingUpdates.length,
      });
    },
  };

  const createTaskTool: HostTool<typeof createTaskInputSchema> = {
    name: 'swarm_create_task',
    description: 'Create a task inside your active Swarm Run. Always bound to this run and its authorized project scope.',
    input: createTaskInputSchema,
    run: (args, ctx) => {
      const check = validateLiveLeadToolCall(
        deps,
        boundRunId,
        ['create_task', 'swarm_create_task', 'dispatch_task'],
        'create_task',
      );
      if (!check.ok) return check.response;
      const { run, nowMs } = check.ctx;

      try {
        const cleanTitle = redactSecrets(args.title).trim().slice(0, 240);
        const rawDesc = redactSecrets(args.description ?? '').trim();
        const cleanDesc = args.priority
          ? (rawDesc ? `[priority: ${args.priority}] ${rawDesc}` : `[priority: ${args.priority}]`)
          : rawDesc;
        const cleanCriteria = args.acceptanceCriteria?.map((c) => redactSecrets(c).trim()).filter(Boolean);

        const deterministicId = ctx.callId.trim()
          ? `task_${sha256Hex(`swarm-lead-task:${boundRunId}:${ctx.callId.trim()}`).slice(0, 24)}`
          : undefined;
        if (deterministicId) {
          const existing = deps.orch.runs.getTask(deterministicId);
          if (existing && existing.runId === boundRunId) {
            return formatToolJson({
              ok: true,
              replayed: true,
              task: {
                id: existing.id,
                runId: existing.runId,
                ...(existing.projectId ? { projectId: existing.projectId } : {}),
                title: redactSecrets(existing.title),
                description: redactSecrets(existing.description),
                status: existing.status,
                dependsOnTaskIds: existing.dependsOnTaskIds,
                acceptanceCriteria: existing.acceptanceCriteria.map((c) => redactSecrets(c)),
                ...(args.priority ? { priority: args.priority } : {}),
                createdAt: existing.createdAt,
              },
            });
          }
        }

        const task = deps.orch.runs.createTask({
          ...(deterministicId ? { id: deterministicId } : {}),
          runId: boundRunId,
          ...(run.projectId ? { projectId: run.projectId } : {}),
          title: cleanTitle,
          description: cleanDesc,
          ...(args.dependsOnTaskIds ? { dependsOnTaskIds: args.dependsOnTaskIds } : {}),
          ...(cleanCriteria && cleanCriteria.length > 0 ? { acceptanceCriteria: cleanCriteria } : {}),
          nowMs,
        });

        return formatToolJson({
          ok: true,
          task: {
            id: task.id,
            runId: task.runId,
            ...(task.projectId ? { projectId: task.projectId } : {}),
            title: redactSecrets(task.title),
            description: redactSecrets(task.description),
            status: task.status,
            dependsOnTaskIds: task.dependsOnTaskIds,
            acceptanceCriteria: task.acceptanceCriteria.map((c) => redactSecrets(c)),
            ...(args.priority ? { priority: args.priority } : {}),
            createdAt: task.createdAt,
          },
        });
      } catch (err) {
        const code = extractErrorCode(err) ?? 'CONFLICT';
        const message = err instanceof Error ? err.message : String(err);
        return formatToolError(code, message);
      }
    },
  };

  const dispatchTaskTool: HostTool<typeof dispatchTaskInputSchema> = {
    name: 'swarm_dispatch_task',
    description: 'Delegate a task in your active Swarm Run to a worker. Omit agentId to provision a new scoped worker isolated on its own git worktree.',
    input: dispatchTaskInputSchema,
    run: async (args, ctx) => {
      const check = validateLiveLeadToolCall(
        deps,
        boundRunId,
        ['dispatch_task', 'swarm_dispatch_task'],
        'dispatch_task',
      );
      if (!check.ok) return check.response;
      const { grant, trustedRepoAliases, nowMs } = check.ctx;

      const task = deps.orch.runs.getTask(args.taskId);
      if (!task) {
        return formatToolError('NOT_FOUND', `Task not found: ${args.taskId}`);
      }
      if (task.runId !== boundRunId) {
        return formatToolError('FORBIDDEN', `Task ${args.taskId} does not belong to run ${boundRunId}.`);
      }

      const callKey = ctx.callId.trim() || `${nowMs}:${args.taskId}`;
      const operationId = `op_lead_${sha256Hex(`${callKey}:${boundRunId}:${args.taskId}`).slice(0, 24)}`;

      const existingDispatch = deps.orch.runs.getDispatchByOperationId(operationId);
      if (existingDispatch && existingDispatch.runId === boundRunId && existingDispatch.taskId === args.taskId) {
        return formatToolJson({
          ok: true,
          replayed: true,
          runId: boundRunId,
          taskId: args.taskId,
          dispatchId: existingDispatch.id,
          agentId: existingDispatch.agentId,
          operationId: existingDispatch.operationId,
          executionState: existingDispatch.executionState,
          resultState: existingDispatch.resultState,
        });
      }

      const dispatchToolName = pickAllowedToolName(
        grant,
        ['dispatch_task', 'swarm_dispatch_task'],
        'dispatch_task',
      );

      try {
        const dispatched = await deps.orch.dispatchTask({
          runId: boundRunId,
          taskId: args.taskId,
          ...(args.agentId ? { agentId: args.agentId } : {}),
          ...(args.prompt ? { prompt: args.prompt } : {}),
          ...(args.label || args.role
            ? {
                workerSpec: {
                  ...(args.label ? { label: redactSecrets(args.label).slice(0, 120) } : {}),
                  ...(args.role ? { role: args.role } : {}),
                },
              }
            : {}),
          operationId,
          toolName: dispatchToolName,
          trustedRepoAliases,
        });
        return formatToolJson({
          ok: true,
          runId: boundRunId,
          taskId: dispatched.task.id,
          taskStatus: dispatched.task.status,
          dispatchId: dispatched.dispatch.id,
          operationId: dispatched.dispatch.operationId,
          agentId: dispatched.agentId,
          managedSessionId: dispatched.managedSessionId,
          lifecycleKind: dispatched.lifecycleKind,
          worktreePath: dispatched.worktreePath,
          ...(dispatched.actionId ? { actionId: dispatched.actionId } : {}),
        });
      } catch (err) {
        const code = extractErrorCode(err) ?? 'CONFLICT';
        const message = err instanceof Error ? err.message : String(err);
        return formatToolError(code, message);
      }
    },
  };

  const checkUpdatesTool: HostTool<typeof checkUpdatesInputSchema> = {
    name: 'swarm_check_updates',
    description: 'Pull mailbox updates addressed to you strictly within this active Swarm Run (never exposes messages from any other run).',
    input: checkUpdatesInputSchema,
    run: (args) => {
      const check = validateLiveLeadToolCall(
        deps,
        boundRunId,
        ['check_updates', 'swarm_check_updates', 'swarm_run_status', 'dispatch_task', 'create_task'],
        'check_updates',
      );
      if (!check.ok) return check.response;
      const { leadAgentId } = check.ctx;

      try {
        const allRunMessages = deps.orch.mailbox.listMessages({
          recipientAgentId: leadAgentId,
          runId: boundRunId,
        });
        const matching = allRunMessages.filter((m) =>
          args.includeDelivered
            ? (m.status === 'pending' || m.status === 'delivered')
            : m.status === 'pending',
        );
        const limit = args.maxItems ?? 50;
        const selected = matching.slice(0, limit);
        return formatToolJson({
          ok: true,
          runId: boundRunId,
          leadAgentId,
          messages: selected.map((msg) => ({
            id: msg.id,
            kind: msg.kind,
            runId: msg.runId,
            ...(msg.taskId ? { taskId: msg.taskId } : {}),
            ...(msg.dispatchId ? { dispatchId: msg.dispatchId } : {}),
            senderKind: msg.senderKind,
            senderId: redactSecrets(msg.senderId).slice(0, 120),
            status: msg.status,
            createdAt: msg.createdAt,
            ...(msg.deliveredAt ? { deliveredAt: msg.deliveredAt } : {}),
            payload: parseSanitizedMailboxPayload(msg.payloadJson),
          })),
          totalMatching: matching.length,
          hasMore: selected.length < matching.length,
        });
      } catch (err) {
        const code = extractErrorCode(err) ?? 'CONFLICT';
        const message = err instanceof Error ? err.message : String(err);
        return formatToolError(code, message);
      }
    },
  };

  const ackUpdatesTool: HostTool<typeof ackUpdatesInputSchema> = {
    name: 'swarm_ack_updates',
    description: 'Acknowledge mailbox message IDs belonging strictly to you and this active Swarm Run.',
    input: ackUpdatesInputSchema,
    run: (args) => {
      const check = validateLiveLeadToolCall(
        deps,
        boundRunId,
        ['ack_updates', 'swarm_ack_updates', 'check_updates', 'dispatch_task'],
        'ack_updates',
      );
      if (!check.ok) return check.response;
      const { leadAgentId, nowMs } = check.ctx;

      const uniqueIds = [...new Set(args.messageIds)];
      // Strict pre-validation before any mutation: every message MUST belong to this Lead AND this run.
      for (const id of uniqueIds) {
        const msg = deps.orch.mailbox.getMessage(id);
        if (!msg) {
          return formatToolError('NOT_FOUND', `Mailbox message not found: ${id}`);
        }
        if (msg.recipientAgentId !== leadAgentId) {
          return formatToolError('FORBIDDEN', `Mailbox message ${id} does not belong to Lead ${leadAgentId}.`);
        }
        if (msg.runId !== boundRunId) {
          return formatToolError('FORBIDDEN', `Mailbox message ${id} does not belong to run ${boundRunId}.`);
        }
      }

      try {
        const acked = deps.orch.mailbox.acknowledge(leadAgentId, uniqueIds, { nowMs });
        return formatToolJson({
          ok: true,
          runId: boundRunId,
          leadAgentId,
          acknowledgedIds: acked.acknowledgedIds,
          alreadyAcknowledgedIds: acked.alreadyAcknowledgedIds,
        });
      } catch (err) {
        const code = extractErrorCode(err) ?? 'CONFLICT';
        const message = err instanceof Error ? err.message : String(err);
        return formatToolError(code, message);
      }
    },
  };

  return [
    runStatusTool as unknown as HostTool,
    createTaskTool as unknown as HostTool,
    dispatchTaskTool as unknown as HostTool,
    checkUpdatesTool as unknown as HostTool,
    ackUpdatesTool as unknown as HostTool,
  ];
}

// --- Durable Idempotent Initial Lead Kickoff + Startup Crash Reconciliation ---

type KickoffOutcomeClassification =
  | { readonly kind: 'confirmed_finished'; readonly actionId: string; readonly sessionId: string }
  | { readonly kind: 'confirmed_running'; readonly actionId: string; readonly sessionId: string }
  | { readonly kind: 'confirmed_failed'; readonly actionId: string; readonly sessionId: string; readonly error: string }
  | { readonly kind: 'unconfirmed'; readonly actionId?: string; readonly reason: string };

function classifyManagedKickoffOutcome(
  managed: ManagedWakeTarget | undefined,
  idempotencyKey: string,
  recordedActionId?: string,
  expectedSessionId?: string,
): KickoffOutcomeClassification {
  let actionId = recordedActionId?.trim();
  if (!actionId && managed?.sendActionId) {
    try {
      actionId = managed.sendActionId(idempotencyKey);
    } catch {
      actionId = undefined;
    }
  }
  if (!actionId || !managed?.actionOutcome) {
    return {
      kind: 'unconfirmed',
      ...(actionId ? { actionId } : {}),
      reason: 'No verified live host outcome for interrupted kickoff; refusing blind resend.',
    };
  }
  let outcome: ManagedActionOutcomeLike | undefined;
  try {
    outcome = managed.actionOutcome(actionId);
  } catch (err) {
    return {
      kind: 'unconfirmed',
      actionId,
      reason: sanitizeErrorText(
        `Managed action ${actionId} outcome probe failed: ${err instanceof Error ? err.message : String(err)}`,
      ),
    };
  }
  if (!outcome) {
    return {
      kind: 'unconfirmed',
      actionId,
      reason: `Managed action ${actionId} outcome unavailable; refusing blind resend.`,
    };
  }
  if (outcome.action.id !== actionId || (expectedSessionId && outcome.action.sessionId !== expectedSessionId)) {
    return {
      kind: 'unconfirmed',
      actionId,
      reason: `Managed action ${actionId} belongs to a different session; refusing blind resend.`,
    };
  }
  if (outcome.uncertain || outcome.action.delivery === 'unknown' || outcome.action.terminalResult?.state === 'unknown') {
    return {
      kind: 'unconfirmed',
      actionId,
      reason: sanitizeErrorText(outcome.action.error ?? 'Kickoff turn outcome is uncertain; manual reconciliation required.'),
    };
  }
  const termState = outcome.action.terminalResult?.state;
  if (outcome.settled && managed.custodyFor && !resourcesReleased(managed, outcome.action.sessionId)) {
    // A known terminal result may precede exit. Observe custody through the same
    // tracked-turn path as an acknowledged send and never submit it again.
    return { kind: 'confirmed_running', actionId, sessionId: outcome.action.sessionId };
  }
  if (outcome.settled && outcome.action.delivery === 'acknowledged' && (termState === 'finished' || termState === 'done')) {
    return { kind: 'confirmed_finished', actionId, sessionId: outcome.action.sessionId };
  }
  if (
    outcome.settled
    && (
      outcome.action.delivery === 'failed'
      || outcome.action.delivery === 'cancelled'
      || outcome.action.delivery === 'stopped'
      || outcome.action.delivery === 'aborted'
      || outcome.action.delivery === 'interrupted'
      || termState === 'failed'
      || termState === 'cancelled'
      || termState === 'stopped'
      || termState === 'aborted'
      || termState === 'interrupted'
    )
  ) {
    const errText = sanitizeErrorText(
      outcome.action.error ?? outcome.action.terminalResult?.error ?? `Kickoff delivery ${termState ?? outcome.action.delivery}`,
    );
    return { kind: 'confirmed_failed', actionId, sessionId: outcome.action.sessionId, error: errText };
  }
  if (!outcome.settled) {
    return { kind: 'confirmed_running', actionId, sessionId: outcome.action.sessionId };
  }
  return {
    kind: 'unconfirmed',
    actionId,
    reason: 'Kickoff action settled with unrecognized state; refusing blind resend.',
  };
}

function settleKickoffOutboxRecovery(
  orch: OrchestrationV2Facade,
  operationId: string,
  target: 'completed' | 'acknowledged' | 'uncertain' | 'failed',
  reason: string | undefined,
  nowMs: number,
): void {
  const existing = orch.outbox.getByOperationId(operationId);
  if (!existing) return;
  if (existing.state === 'completed' || existing.state === 'failed' || existing.state === 'cancelled') {
    return;
  }
  try {
    if (target === 'completed') {
      if (existing.state === 'reserved') {
        orch.outbox.claimByOperationId(operationId, {
          leaseOwner: KICKOFF_LEASE_OWNER,
          leaseMs: KICKOFF_LEASE_MS,
          nowMs,
          allowBypassReserved: true,
        });
      }
      orch.outbox.markCompleted(operationId, { forceRecovery: true, nowMs });
    } else if (target === 'acknowledged') {
      if (existing.state === 'reserved') {
        orch.outbox.claimByOperationId(operationId, {
          leaseOwner: KICKOFF_LEASE_OWNER,
          leaseMs: KICKOFF_LEASE_MS,
          nowMs,
          allowBypassReserved: true,
        });
      }
      if (existing.state !== 'acknowledged') {
        orch.outbox.markAcknowledged(operationId, { forceRecovery: true, nowMs });
      }
    } else if (target === 'failed') {
      if (existing.state === 'reserved') {
        orch.outbox.claimByOperationId(operationId, {
          leaseOwner: KICKOFF_LEASE_OWNER,
          leaseMs: KICKOFF_LEASE_MS,
          nowMs,
          allowBypassReserved: true,
        });
      }
      orch.outbox.markFailed(operationId, reason ?? 'Kickoff failed', { forceRecovery: true, nowMs });
    } else {
      if (existing.state === 'reserved') {
        orch.outbox.claimByOperationId(operationId, {
          leaseOwner: KICKOFF_LEASE_OWNER,
          leaseMs: KICKOFF_LEASE_MS,
          nowMs,
          allowBypassReserved: true,
        });
      }
      if (existing.state !== 'uncertain') {
        orch.outbox.markUncertain(operationId, reason ?? 'Kickoff interrupted while submitting', { forceRecovery: true, nowMs });
      }
    }
  } catch {
    // Outbox already settled concurrently.
  }
}

function validateKickoffGrantAndScope(
  deps: KickoffRunLeadDeps,
  runId: string,
  nowMs: number,
): { readonly ok: true; readonly grant: RunGrantScope } | { readonly ok: false; readonly code: string; readonly error: string } {
  const trustedRepoAliases = deps.getTrustedRepoAliases(runId);
  const currentGrant = deps.orch.getRunGrant(runId);
  const kickoffTool = pickAllowedToolName(
    currentGrant,
    ['kickoff_lead', 'dispatch_task', 'create_task', 'check_updates', 'wake_coordinator'],
    'dispatch_task',
  );
  try {
    const grant = deps.orch.assertRunGrantAllowsAction(runId, {
      toolName: kickoffTool,
      trustedRepoAliases,
      nowMs,
    });
    return { ok: true, grant };
  } catch (err) {
    return {
      ok: false,
      code: extractErrorCode(err) ?? 'AUTHORITY_DENIED',
      error: sanitizeErrorText(err instanceof Error ? err.message : String(err)),
    };
  }
}

/**
 * Durable, crash-safe, idempotent initial Lead kickoff for a running orchestration v2 run (BB-1).
 *
 * - ZERO auto-turn on Draft (`pending`), `paused`, `stopped`, `completed`, or `failed` runs.
 * - Checks live `PauseControl`, run status `running`, stop fence, assigned & non-removed Lead,
 *   and live `RunGrant` before reserving durable state and again inside `managed.send`'s `onlyIf`.
 * - Native managed Lead: reserves outbox (`kickoff:<runId>`), marks `submitting`, sends initial
 *   kickoff prompt through `managed.send` with `idempotencyKey = 'swarm-v2:kickoff:' + runId`,
 *   registers `actionId` via `orch.recordWakeActionDispatched(...)` so `Stop Run` interrupts the
 *   live kickoff turn and `Complete` refuses while live, and marks `committed`.
 * - External MCP / pull Lead (`notification_only` / `polling_only`): enqueues a run-scoped
 *   `wake_notice` in mailbox and delivers the metadata-only external wake notification (zero
 *   managed turn started) so the external Lead pulls via `check_updates` and dispatches via `dispatch_task`.
 * - Idempotent & crash-safe: second call returns `{ state: 'already_kicked_off' }` with zero
 *   duplicate sends; interrupted `submitting` / `uncertain` kickoffs probe `managed.actionOutcome`
 *   and escalate to `uncertain` without blind resend if unconfirmed.
 */
export async function kickoffRunLead(
  deps: KickoffRunLeadDeps,
  runId: string,
  options: KickoffRunLeadOptions = {},
): Promise<KickoffRunLeadResult> {
  deps.orch.reserveKickoffCustody(runId);
  try {
    return await kickoffRunLeadInternal(deps, runId, options);
  } finally {
    deps.orch.releaseKickoffCustody(runId);
  }
}

async function kickoffRunLeadInternal(
  deps: KickoffRunLeadDeps,
  runId: string,
  options: KickoffRunLeadOptions = {},
): Promise<KickoffRunLeadResult> {
  const { orch } = deps;
  const nowMs = options.nowMs ?? (deps.now ? deps.now() : new Date()).getTime();
  const nowIso = new Date(nowMs).toISOString();
  const operationId = `${KICKOFF_OPERATION_PREFIX}${runId}`;
  const initialKey = `${KICKOFF_IDEMPOTENCY_PREFIX}${runId}`;

  const refuse = (
    code: string,
    error: string,
    extra: Partial<KickoffRunLeadResult> = {},
  ): KickoffRunLeadResult => ({
    ok: false,
    state: 'refused',
    runId,
    operationId,
    turnExecutionClaimed: false,
    code,
    error: sanitizeErrorText(error),
    ...extra,
  });

  // 1. Validate run exists, is strictly 'running', not stopped, and not globally paused.
  const run = orch.runs.getRun(runId);
  if (!run) {
    return refuse('NOT_FOUND', `Run not found: ${runId}`);
  }
  if (orch.isRunStopped(runId) || run.status === 'cancelled' || run.status === 'completed' || run.status === 'failed') {
    return refuse('CONFLICT', `Run ${runId} is ${run.status} (stopped or terminal) and cannot kick off Lead.`);
  }
  if (run.status !== 'running') {
    return refuse('CONFLICT', `Run ${runId} is ${run.status}; kickoff is only permitted once the run is running.`);
  }
  const pauseReason = deps.getPause?.()?.holding();
  if (pauseReason) {
    return refuse('PAUSED', `Kickoff refused while paused: ${pauseReason}`);
  }

  // 2. Validate Lead is assigned and not removed.
  const leadAgentId = run.coordinatorAgentId;
  if (!leadAgentId) {
    return refuse('CONFLICT', `Run ${runId} has no assigned Lead Agent.`);
  }
  if (orch.dispatcher.isParticipantStopping(runId, leadAgentId)) {
    const prior = readKickoffRecord(orch.db.rawDb, runId);
    return refuse('CONFLICT', 'Stop or reconcile the coordinator’s outstanding work before kickoff.', {
      leadAgentId, ...(prior?.state === 'uncertain' ? { state: 'uncertain', operationId: prior.operationId } : {}),
    });
  }
  if (orch.isAgentRemovedFromRun(runId, leadAgentId)) {
    return refuse('CONFLICT', `Lead Agent ${leadAgentId} was removed from run ${runId}.`, { leadAgentId });
  }

  // 3. Validate live RunGrant (exists, not revoked, not expired, repo/tool scope valid).
  const grantCheck = validateKickoffGrantAndScope(deps, runId, nowMs);
  if (!grantCheck.ok) {
    return refuse(grantCheck.code, grantCheck.error, { leadAgentId });
  }

  const managed = deps.getManaged?.();
  const priorLead = readKickoffRecord(orch.db.rawDb, runId);
  const replaced = priorLead && priorLead.leadAgentId !== leadAgentId;
  if (replaced && !(priorLead.executionSettled || priorLead.preSubmitRefusal)) {
    return refuse('CONFLICT', 'Confirm the previous coordinator stopped before kickoff.');
  }
  const existingRecord = replaced ? undefined : priorLead;
  const idempotencyKey = replaced ? `${initialKey}:lead:${leadAgentId}` : existingRecord?.idempotencyKey ?? initialKey;
  const priorOperationId = existingRecord?.operationId ?? operationId;
  const existingOutbox = orch.outbox.getByOperationId(priorOperationId);

  // 4. Idempotent fast path: already committed!
  if (existingRecord?.state === 'committed') {
    return {
      ok: true,
      state: 'already_kicked_off',
      runId,
      operationId: existingRecord.operationId,
      leadAgentId: existingRecord.leadAgentId,
      ...(existingRecord.managedSessionId ? { managedSessionId: existingRecord.managedSessionId } : {}),
      mode: existingRecord.mode,
      ...(existingRecord.sendActionId ? { sendActionId: existingRecord.sendActionId } : {}),
      ...(existingRecord.mailboxMessageId ? { mailboxMessageId: existingRecord.mailboxMessageId } : {}),
      turnExecutionClaimed: false,
    };
  }

  // 5. Interrupted submitting/uncertain crash-recovery path: probe managed.actionOutcome WITHOUT blind resend!
  const isInterrupted = existingRecord?.state === 'submitting'
    || existingRecord?.state === 'uncertain'
    || existingOutbox?.state === 'submitting'
    || existingOutbox?.state === 'uncertain';
  if (isInterrupted) {
    const recoveryOpId = priorOperationId;
    const priorState: 'submitting' | 'uncertain' = existingRecord?.state === 'uncertain' || existingOutbox?.state === 'uncertain'
      ? 'uncertain'
      : 'submitting';
    const classified = classifyManagedKickoffOutcome(
      managed,
      idempotencyKey,
      existingRecord?.sendActionId,
      existingRecord?.managedSessionId,
    );
    if (classified.kind === 'confirmed_finished' || classified.kind === 'confirmed_running') {
      settleKickoffOutboxRecovery(
        orch,
        recoveryOpId,
        classified.kind === 'confirmed_finished' ? 'completed' : 'acknowledged',
        undefined,
        nowMs,
      );
      if (classified.kind === 'confirmed_running') {
        orch.recordWakeActionDispatched({
          runId,
          agentId: leadAgentId,
          managedSessionId: classified.sessionId,
          actionId: classified.actionId,
          messageId: recoveryOpId,
        });
      }
      const committed: SwarmLeadKickoffRecord = {
        runId,
        operationId: recoveryOpId,
        idempotencyKey,
        leadAgentId,
        managedSessionId: classified.sessionId,
        mode: existingRecord?.mode ?? 'native_managed',
        state: 'committed',
        sendActionId: classified.actionId,
        executionSettled: classified.kind === 'confirmed_finished',
        ...(existingRecord?.attempt ? { attempt: existingRecord.attempt } : {}),
        startedAt: existingRecord?.startedAt ?? nowIso,
        committedAt: nowIso,
        reconciledAt: nowIso,
      };
      orch.db.transaction((raw) => writeKickoffRecord(raw, committed));
      return {
        ok: true,
        state: 'already_kicked_off',
        runId,
        operationId: recoveryOpId,
        leadAgentId,
        managedSessionId: classified.sessionId,
        mode: committed.mode,
        sendActionId: classified.actionId,
        turnExecutionClaimed: false,
        reconciledFrom: priorState,
      };
    }

    const uncertainReason = classified.kind === 'confirmed_failed'
      ? classified.error
      : classified.reason;
    settleKickoffOutboxRecovery(orch, recoveryOpId, 'uncertain', uncertainReason, nowMs);
    const uncertainRecord: SwarmLeadKickoffRecord = {
      runId,
      operationId: recoveryOpId,
      idempotencyKey,
      leadAgentId,
      ...(existingRecord?.managedSessionId ? { managedSessionId: existingRecord.managedSessionId } : {}),
      mode: existingRecord?.mode ?? 'native_managed',
      state: 'uncertain',
      ...(classified.actionId ? { sendActionId: classified.actionId } : existingRecord?.sendActionId ? { sendActionId: existingRecord.sendActionId } : {}),
      executionSettled: false,
      ...(existingRecord?.attempt ? { attempt: existingRecord.attempt } : {}),
      startedAt: existingRecord?.startedAt ?? nowIso,
      reconciledAt: nowIso,
      error: uncertainReason,
    };
    orch.db.transaction((raw) => writeKickoffRecord(raw, uncertainRecord));
    return {
      ok: false,
      state: 'uncertain',
      runId,
      operationId: recoveryOpId,
      leadAgentId,
      ...(uncertainRecord.managedSessionId ? { managedSessionId: uncertainRecord.managedSessionId } : {}),
      mode: uncertainRecord.mode,
      ...(uncertainRecord.sendActionId ? { sendActionId: uncertainRecord.sendActionId } : {}),
      turnExecutionClaimed: false,
      reconciledFrom: priorState,
      code: 'CONFLICT',
      error: uncertainReason,
    };
  }

  // 6. Check whether ManagedSessions already has a confirmed sent action under the exact idempotencyKey!
  const priorSendActionId = managed?.sendActionId?.(idempotencyKey);
  if (priorSendActionId) {
    const classified = classifyManagedKickoffOutcome(managed, idempotencyKey, priorSendActionId);
    if (classified.kind === 'confirmed_finished' || classified.kind === 'confirmed_running') {
      if (classified.kind === 'confirmed_running') {
        orch.recordWakeActionDispatched({
          runId,
          agentId: leadAgentId,
          managedSessionId: classified.sessionId,
          actionId: classified.actionId,
          messageId: priorOperationId,
        });
      }
      const committed: SwarmLeadKickoffRecord = {
        runId,
        operationId: priorOperationId,
        idempotencyKey,
        leadAgentId,
        managedSessionId: classified.sessionId,
        mode: 'native_managed',
        state: 'committed',
        sendActionId: classified.actionId,
        executionSettled: classified.kind === 'confirmed_finished',
        ...(existingRecord?.attempt ? { attempt: existingRecord.attempt } : {}),
        startedAt: nowIso,
        committedAt: nowIso,
      };
      orch.db.transaction((raw) => writeKickoffRecord(raw, committed));
      return {
        ok: true,
        state: 'already_kicked_off',
        runId,
        operationId: priorOperationId,
        leadAgentId,
        managedSessionId: classified.sessionId,
        mode: 'native_managed',
        sendActionId: classified.actionId,
        turnExecutionClaimed: false,
      };
    }
  }

  // P2-1: If a prior kickoff attempt failed strictly pre-submit (zero sendActionId ever admitted),
  // advance to a fresh attempt-scoped outbox operationId so recovery after Pause/re-auth succeeds cleanly.
  const canRetryAfterPreSubmitRefusal = existingRecord?.state === 'failed'
    && existingRecord.preSubmitRefusal === true
    && !existingRecord.sendActionId
    && !priorSendActionId;
  const attempt = replaced ? (priorLead.attempt ?? 1) + 1
    : canRetryAfterPreSubmitRefusal ? (existingRecord.attempt ?? 1) + 1 : (existingRecord?.attempt ?? 1);
  const activeOperationId = kickoffOperationIdForAttempt(runId, attempt);

  // 7. Determine delivery mode: external pull/notification_only Lead vs native managed Lead.
  const capability = orch.wakeNegotiator.resolveCapability(leadAgentId, nowMs);
  const registeredCap = orch.wakeNegotiator.getCapability(leadAgentId);
  const sessions = managed?.list() ?? [];
  const resolvedSession = resolvePersistentAgentId(leadAgentId, sessions, orch.wakeNegotiator);
  if (!resolvedSession.ok && resolvedSession.reason === 'ambiguous') {
    return refuse('CONFLICT', `Lead Agent ${leadAgentId} resolved ambiguously across multiple managed sessions.`, { leadAgentId });
  }

  const isExternalPullLead = capability.mode === 'notification_only'
    || capability.mode === 'polling_only'
    || (!resolvedSession.ok && Boolean(registeredCap?.metadata?.externalPrincipal));

  if (isExternalPullLead) {
    // External MCP / pull Lead kickoff: enqueue run-scoped wake_notice in mailbox and emit metadata-only
    // notification_only wake (ZERO managed turn started!).
    const payloadJson = JSON.stringify({
      kind: 'lead_kickoff',
      mode: capability.mode,
      runId,
      leadAgentId,
      attempt,
    });
    const enqueued = orch.outbox.enqueue({
      operationId: activeOperationId,
      orderingScope: operationId,
      kind: 'mailbox_wake',
      requiresConservativeReconciliation: true,
      payloadJson,
      nowMs,
    });
    const claimed = enqueued.item.state === 'reserved'
      ? orch.outbox.claimByOperationId(activeOperationId, {
          leaseOwner: KICKOFF_LEASE_OWNER,
          leaseMs: KICKOFF_LEASE_MS,
          nowMs,
          allowBypassReserved: true,
        })
      : undefined;
    if (!claimed) {
      return refuse('CONFLICT', `Unable to claim kickoff outbox item ${activeOperationId} (state=${enqueued.item.state}).`, {
        operationId: activeOperationId,
        leadAgentId,
        mode: capability.mode,
      });
    }

    const submittingRecord: SwarmLeadKickoffRecord = {
      runId,
      operationId: activeOperationId,
      idempotencyKey,
      leadAgentId,
      mode: capability.mode,
      state: 'submitting',
      executionSettled: false,
      attempt,
      startedAt: nowIso,
    };
    orch.db.transaction((raw) => writeKickoffRecord(raw, submittingRecord));

    const meta = orch.getRunMeta(runId);
    const mailOperationId = `op_kickoff_mail_${sha256Hex(runId).slice(0, 24)}`;
    try {
      const wakeOutcome = await orch.mailbox.enqueueAndDispatch(
        {
          recipientAgentId: leadAgentId,
          senderKind: 'system',
          senderId: 'swarm-lead-kickoff',
          runId,
          kind: 'wake_notice',
          operationId: mailOperationId,
          payload: {
            event: 'run_kickoff',
            runId,
            title: redactSecrets(run.title).slice(0, 200),
            ...(run.projectId ? { projectId: run.projectId } : {}),
            ...(meta?.objective ? { objective: meta.objective } : {}),
            ...(meta?.baseBranch ? { baseBranch: meta.baseBranch } : {}),
            text: `Swarm run ${run.id} ("${redactSecrets(run.title).slice(0, 120)}") has started. Pull updates via check_updates and dispatch authorized tasks via dispatch_task.`,
          },
          nowMs,
        },
        { nowMs },
      );

      if (orch.isRunStopped(runId) || orch.isAgentRemovedFromRun(runId, leadAgentId)
        || orch.dispatcher.isParticipantStopping(runId, leadAgentId)
        || orch.runs.getRun(runId)?.coordinatorAgentId !== leadAgentId
        || readKickoffRecord(orch.db.rawDb, runId)?.operationId !== activeOperationId) {
        const reason = 'Coordinator notification superseded during delivery.';
        if (readKickoffRecord(orch.db.rawDb, runId)?.operationId === activeOperationId) {
          settleKickoffOutboxRecovery(orch, activeOperationId, 'failed', reason, nowMs);
          orch.db.transaction(raw => writeKickoffRecord(raw, { ...submittingRecord, state: 'failed', executionSettled: true, error: reason }));
        }
        return refuse('CONFLICT', reason, { operationId: activeOperationId, leadAgentId });
      }
      if (wakeOutcome.outcome === 'notified' || wakeOutcome.outcome === 'queued_for_pull') {
        orch.outbox.markCompleted(claimed.operationId, {
          leaseOwner: KICKOFF_LEASE_OWNER,
          expectedFencingEpoch: claimed.fencingEpoch,
          nowMs,
        });
        const committedRecord: SwarmLeadKickoffRecord = {
          ...submittingRecord,
          state: 'committed',
          mailboxMessageId: wakeOutcome.message.id,
          executionSettled: true,
          committedAt: nowIso,
        };
        orch.db.transaction((raw) => writeKickoffRecord(raw, committedRecord));
        return {
          ok: true,
          state: 'notified_for_pull',
          runId,
          operationId: activeOperationId,
          leadAgentId,
          mode: capability.mode,
          mailboxMessageId: wakeOutcome.message.id,
          turnExecutionClaimed: false,
          retainedPending: wakeOutcome.retainedPending,
        };
      }

      const failDetail = sanitizeErrorText(wakeOutcome.detail ?? `External kickoff notification returned ${wakeOutcome.outcome}.`);
      orch.outbox.markFailed(claimed.operationId, failDetail, {
        leaseOwner: KICKOFF_LEASE_OWNER,
        expectedFencingEpoch: claimed.fencingEpoch,
        nowMs,
      });
      orch.db.transaction((raw) =>
        writeKickoffRecord(raw, {
          ...submittingRecord,
          state: 'failed',
          preSubmitRefusal: true,
          executionSettled: true,
          error: failDetail,
        }),
      );
      return refuse('CONFLICT', failDetail, { operationId: activeOperationId, leadAgentId, mode: capability.mode });
    } catch (err) {
      const msg = sanitizeErrorText(err instanceof Error ? err.message : String(err));
      orch.outbox.markUncertain(claimed.operationId, msg, {
        leaseOwner: KICKOFF_LEASE_OWNER,
        expectedFencingEpoch: claimed.fencingEpoch,
        nowMs,
      });
      orch.db.transaction((raw) =>
        writeKickoffRecord(raw, { ...submittingRecord, state: 'uncertain', executionSettled: false, error: msg }),
      );
      return {
        ok: false,
        state: 'uncertain',
        runId,
        operationId: activeOperationId,
        leadAgentId,
        mode: capability.mode,
        turnExecutionClaimed: false,
        code: 'UNAVAILABLE',
        error: msg,
      };
    }
  }

  // 8. Native managed Lead kickoff path.
  if (!managed || !resolvedSession.ok || resolvedSession.session.archivedAt) {
    return refuse('UNAVAILABLE', `Target Lead managed session for ${leadAgentId} is unavailable or archived.`, {
      leadAgentId,
      mode: capability.mode,
    });
  }
  const leadSession = resolvedSession.session;
  if (leadSession.provider === 'cursor') {
    return refuse('FORBIDDEN', 'Retired provider cursor is not permitted.', {
      leadAgentId,
      managedSessionId: leadSession.id,
      mode: capability.mode,
    });
  }

  // BB-1 / BB-3: Revalidate live native Lead session canonical cwd / projectId / stale binding / symlink containment BEFORE reserving outbox!
  try {
    orch.dispatcher.validateLiveBoundSessionForRun(runId, leadAgentId, leadSession.id, {
      trustedRepoAliases: deps.getTrustedRepoAliases(runId),
      nowMs,
      fallbackSession: leadSession,
    });
  } catch (err) {
    return refuse(extractErrorCode(err) ?? 'AUTHORITY_DENIED', err instanceof Error ? err.message : String(err), {
      leadAgentId,
      managedSessionId: leadSession.id,
      mode: capability.mode,
    });
  }

  // Reserve & claim durable outbox row BEFORE invoking managed.send!
  const payloadJson = JSON.stringify({
    kind: 'lead_kickoff',
    mode: 'native_managed',
    runId,
    leadAgentId,
    managedSessionId: leadSession.id,
    idempotencyKey,
    attempt,
  });
  const enqueued = orch.outbox.enqueue({
    operationId: activeOperationId,
    orderingScope: operationId,
    kind: 'mailbox_wake',
    requiresConservativeReconciliation: true,
    payloadJson,
    nowMs,
  });
  const claimed = enqueued.item.state === 'reserved'
    ? orch.outbox.claimByOperationId(activeOperationId, {
        leaseOwner: KICKOFF_LEASE_OWNER,
        leaseMs: KICKOFF_LEASE_MS,
        nowMs,
        allowBypassReserved: true,
      })
    : undefined;
  if (!claimed) {
    return refuse('CONFLICT', `Unable to claim kickoff outbox item ${activeOperationId} (state=${enqueued.item.state}).`, {
      operationId: activeOperationId,
      leadAgentId,
      managedSessionId: leadSession.id,
      mode: 'native_managed',
    });
  }

  const submittingRecord: SwarmLeadKickoffRecord = {
    runId,
    operationId: activeOperationId,
    idempotencyKey,
    leadAgentId,
    managedSessionId: leadSession.id,
    mode: 'native_managed',
    state: 'submitting',
    executionSettled: false,
    attempt,
    startedAt: nowIso,
  };
  orch.db.transaction((raw) => writeKickoffRecord(raw, submittingRecord));

  const kickoffPrompt = buildSwarmLeadKickoffPrompt({
    run,
    orch,
    provider: leadSession.provider as Backend,
    ...(leadSession.config ? { config: leadSession.config } : {}),
  });

  let onlyIfRefusalCode: string | undefined;

  // Both a returned receipt and a recovery probe in catch must own this exact
  // submission. Never promote a superseded attempt with a force-recovery write.
  const stillOwnsAttempt = () => {
    const current = readKickoffRecord(orch.db.rawDb, runId);
    const outbox = orch.outbox.getByOperationId(activeOperationId);
    return current?.operationId === activeOperationId && current.state === 'submitting'
      && outbox?.state === 'submitting' && outbox.fencingEpoch === claimed.fencingEpoch && outbox.leaseOwner === claimed.leaseOwner;
  };
  const canSettleRefusal = () => {
    const active = readKickoffRecord(orch.db.rawDb, runId);
    const op = orch.outbox.getByOperationId(activeOperationId);
    return active?.operationId === activeOperationId && !active.executionSettled
      && op?.fencingEpoch === claimed.fencingEpoch && (stillOwnsAttempt()
        || (active.state === 'uncertain' && op.state === 'uncertain' && Boolean(onlyIfRefusalCode)));
  };
  const interrupted = (actionId?: string, uncertain = false): KickoffRunLeadResult | undefined => {
    const live = orch.runs.getRun(runId);
    const owns = stillOwnsAttempt();
    if (owns && !uncertain && !orch.isRunStopped(runId) && (live?.status === 'running' || live?.status === 'paused')
      && live.coordinatorAgentId === leadAgentId && !orch.isAgentRemovedFromRun(runId, leadAgentId)
      && !orch.dispatcher.isParticipantStopping(runId, leadAgentId)) return;
    const error = 'Kickoff stopped or superseded during submission. Check the coordinator’s conversation.';
    if (owns) {
      orch.db.transaction(raw => writeKickoffRecord(raw, { ...submittingRecord, state: 'uncertain',
        ...(actionId ? { sendActionId: actionId } : {}), executionSettled: false, error }));
      settleKickoffOutboxRecovery(orch, activeOperationId, 'uncertain', error, nowMs);
    }
    if (actionId) {
      try { managed.cancel?.(actionId); } catch { /* Keep custody until confirmed. */ }
    }
    return { ok: false, runId, leadAgentId, operationId: activeOperationId, state: 'uncertain', code: 'CONFLICT', error, turnExecutionClaimed: false };
  };

  try {
    const sent = await managed.send(
      leadSession.id,
      { idempotencyKey, text: kickoffPrompt },
      {
        onlyIf: () => {
          const paused = deps.getPause?.()?.holding();
          if (paused) {
            onlyIfRefusalCode = 'PAUSED';
            return paused;
          }
          if (!stillOwnsAttempt() || orch.dispatcher.isParticipantStopping(runId, leadAgentId) || orch.isRunStopped(runId)) {
            onlyIfRefusalCode = 'CONFLICT';
            return `Run ${runId} is stopped.`;
          }
          const liveRun = orch.runs.getRun(runId);
          if (!liveRun || liveRun.status !== 'running') {
            onlyIfRefusalCode = 'CONFLICT';
            return `Run ${runId} is ${liveRun?.status ?? 'missing'}; kickoff aborted.`;
          }
          if (!liveRun.coordinatorAgentId || !matchesSessionToAgentId(leadSession.id, liveRun.coordinatorAgentId, orch.wakeNegotiator)) {
            onlyIfRefusalCode = 'AUTHORITY_DENIED';
            return `Lead Agent ${leadAgentId} is no longer assigned to run ${runId}.`;
          }
          if (orch.isAgentRemovedFromRun(runId, liveRun.coordinatorAgentId)) {
            onlyIfRefusalCode = 'AUTHORITY_DENIED';
            return `Lead Agent ${liveRun.coordinatorAgentId} was removed from run ${runId}.`;
          }
          // R3-1: ALWAYS evaluate live clock freshly inside managed.send onlyIf (never capture pre-await nowMs).
          const admissionCheckNow = (deps.now ? deps.now() : new Date()).getTime();
          const liveGrantCheck = validateKickoffGrantAndScope(deps, runId, admissionCheckNow);
          if (!liveGrantCheck.ok) {
            onlyIfRefusalCode = liveGrantCheck.code;
            return liveGrantCheck.error;
          }
          // BB-1 / BB-3: Re-validate live native Lead session canonical cwd / stale binding / symlink escape at admission time!
          try {
            const liveLead = managed.list().find((s) => s.id === leadSession.id);
            if (!liveLead) {
              onlyIfRefusalCode = 'UNAVAILABLE';
              return `Lead managed session ${leadSession.id} is no longer available.`;
            }
            orch.dispatcher.validateLiveBoundSessionForRun(runId, liveRun.coordinatorAgentId, leadSession.id, {
              trustedRepoAliases: deps.getTrustedRepoAliases(runId),
              nowMs: admissionCheckNow,
              fallbackSession: liveLead,
            });
          } catch (err) {
            onlyIfRefusalCode = extractErrorCode(err) ?? 'AUTHORITY_DENIED';
            return sanitizeErrorText(err instanceof Error ? err.message : String(err));
          }
          return undefined;
        },
        messageOrigin: 'swarm',
      },
    );

    const postSendNowMs = (deps.now ? deps.now() : new Date()).getTime();
    const postSendIso = new Date(postSendNowMs).toISOString();

    if (sent && typeof sent === 'object' && 'delivery' in sent) {
      const { delivery, settled, uncertain } = sent as { delivery?: unknown; settled?: boolean; uncertain?: boolean };
      if (uncertain || delivery === 'unknown' || (delivery === 'cancelled' && settled === false)) {
        return interrupted(managed.sendActionId?.(idempotencyKey), true)!;
      }
      if (delivery === 'failed' || delivery === 'cancelled') {
        const errText = sanitizeErrorText(
          String((sent as { error?: unknown }).error ?? `Lead kickoff delivery ${String(delivery)}`),
        );
        const admittedActionId = 'id' in sent && typeof (sent as { id?: unknown }).id === 'string'
          ? (sent as { id: string }).id
          : managed.sendActionId?.(idempotencyKey);
        const confirmed = delivery === 'cancelled' && Boolean(onlyIfRefusalCode) && settled === true && uncertain === false;
        if (!canSettleRefusal() || (!stillOwnsAttempt() && !confirmed)) return interrupted(admittedActionId, true)!;
        const preSubmitRefusal = confirmed || !admittedActionId || (delivery === 'cancelled' && Boolean(onlyIfRefusalCode));
        settleKickoffOutboxRecovery(orch, claimed.operationId, 'failed', errText, postSendNowMs);
        orch.db.transaction((raw) =>
          writeKickoffRecord(raw, {
            ...submittingRecord,
            state: 'failed',
            ...(admittedActionId && !preSubmitRefusal ? { sendActionId: admittedActionId } : {}),
            preSubmitRefusal,
            executionSettled: preSubmitRefusal,
            error: errText,
          }),
        );
        return refuse(onlyIfRefusalCode ?? 'CONFLICT', errText, {
          operationId: activeOperationId,
          leadAgentId,
          managedSessionId: leadSession.id,
          mode: 'native_managed',
        });
      }
    }

    const sendActionId = sent && typeof sent === 'object' && 'id' in sent && typeof (sent as { id?: unknown }).id === 'string'
      ? (sent as { id: string }).id
      : managed.sendActionId?.(idempotencyKey);

    const stopped = interrupted(sendActionId);
    if (stopped) return stopped;

    // Register kickoff turn in activeWakeTurns so Stop Run interrupts it honestly & Complete refuses while live!
    if (sendActionId) {
      orch.recordWakeActionDispatched({
        runId,
        agentId: leadAgentId,
        managedSessionId: leadSession.id,
        actionId: sendActionId,
        messageId: activeOperationId,
      });
    }

    settleKickoffOutboxRecovery(orch, claimed.operationId, 'acknowledged', undefined, postSendNowMs);
    settleKickoffOutboxRecovery(orch, claimed.operationId, 'completed', undefined, postSendNowMs);

    const committedRecord: SwarmLeadKickoffRecord = {
      ...submittingRecord,
      state: 'committed',
      ...(sendActionId ? { sendActionId } : {}),
      executionSettled: false,
      committedAt: postSendIso,
    };
    orch.db.transaction((raw) => writeKickoffRecord(raw, committedRecord));

    return {
      ok: true,
      state: 'committed',
      runId,
      operationId: activeOperationId,
      leadAgentId,
      managedSessionId: leadSession.id,
      mode: 'native_managed',
      ...(sendActionId ? { sendActionId } : {}),
      turnExecutionClaimed: true,
    };
  } catch (err) {
    const errNowMs = (deps.now ? deps.now() : new Date()).getTime();
    const errNowIso = new Date(errNowMs).toISOString();
    const code = extractErrorCode(err);
    const safeMsg = sanitizeErrorText(err instanceof Error ? err.message : String(err));

    if (onlyIfRefusalCode && canSettleRefusal()) {
      settleKickoffOutboxRecovery(orch, activeOperationId, 'failed', safeMsg, errNowMs);
      orch.db.transaction(raw => writeKickoffRecord(raw, {
        ...submittingRecord, state: 'failed', executionSettled: true, preSubmitRefusal: true, error: safeMsg,
      }));
      return refuse(onlyIfRefusalCode, safeMsg, { operationId: activeOperationId, leadAgentId });
    }
    const stopped = interrupted(managed.sendActionId?.(idempotencyKey));
    if (stopped) return stopped;

    // Before deciding failed vs uncertain, probe managed.actionOutcome in case admission committed before error.
    const classified = classifyManagedKickoffOutcome(managed, idempotencyKey, undefined, leadSession.id);
    if (classified.kind === 'confirmed_finished' || classified.kind === 'confirmed_running') {
      if (classified.kind === 'confirmed_running') {
        orch.recordWakeActionDispatched({
          runId,
          agentId: leadAgentId,
          managedSessionId: classified.sessionId,
          actionId: classified.actionId,
          messageId: activeOperationId,
        });
      }
      settleKickoffOutboxRecovery(
        orch,
        activeOperationId,
        classified.kind === 'confirmed_finished' ? 'completed' : 'acknowledged',
        undefined,
        errNowMs,
      );
      const committedRecord: SwarmLeadKickoffRecord = {
        ...submittingRecord,
        state: 'committed',
        sendActionId: classified.actionId,
        executionSettled: classified.kind === 'confirmed_finished',
        committedAt: errNowIso,
      };
      orch.db.transaction((raw) => writeKickoffRecord(raw, committedRecord));
      return {
        ok: true,
        state: 'committed',
        runId,
        operationId: activeOperationId,
        leadAgentId,
        managedSessionId: leadSession.id,
        mode: 'native_managed',
        sendActionId: classified.actionId,
        turnExecutionClaimed: true,
      };
    }

    if (code && KNOWN_PRE_SUBMIT_REFUSAL_CODES.has(code)) {
      const admittedActionId = managed.sendActionId?.(idempotencyKey);
      const preSubmitRefusal = !admittedActionId;
      settleKickoffOutboxRecovery(orch, activeOperationId, 'failed', safeMsg, errNowMs);
      orch.db.transaction((raw) =>
        writeKickoffRecord(raw, {
          ...submittingRecord,
          state: 'failed',
          ...(admittedActionId ? { sendActionId: admittedActionId } : {}),
          preSubmitRefusal,
          executionSettled: preSubmitRefusal,
          error: safeMsg,
        }),
      );
      return refuse(onlyIfRefusalCode ?? code, safeMsg, {
        operationId: activeOperationId,
        leadAgentId,
        managedSessionId: leadSession.id,
        mode: 'native_managed',
      });
    }

    settleKickoffOutboxRecovery(orch, activeOperationId, 'uncertain', safeMsg, errNowMs);
    orch.db.transaction((raw) =>
      writeKickoffRecord(raw, { ...submittingRecord, state: 'uncertain', executionSettled: false, error: safeMsg }),
    );
    return {
      ok: false,
      state: 'uncertain',
      runId,
      operationId: activeOperationId,
      leadAgentId,
      managedSessionId: leadSession.id,
      mode: 'native_managed',
      turnExecutionClaimed: false,
      code: 'UNAVAILABLE',
      error: safeMsg,
    };
  }
}

/**
 * Probes a `kickoff:<runId>` outbox operation during startup reconciliation (`probeStartupDispatchOperation`).
 */
export function probeKickoffStartupOperation(
  orch: OrchestrationV2Facade,
  managed: ManagedWakeTarget | undefined,
  operationId: string,
  _item: TransactionalOutboxItem,
): HostOperationProbeResult {
  const runId = extractRunIdFromKickoffOpId(operationId);
  const meta = runId ? readKickoffRecord(orch.db.rawDb, runId) : undefined;
  if (meta && (meta.stopRequested || meta.operationId !== operationId || orch.isRunStopped(meta.runId)
    || orch.isAgentRemovedFromRun(meta.runId, meta.leadAgentId))) {
    return { status: 'unknown', error: 'Coordinator stopped or superseded. Reconcile before resuming.' };
  }
  const idempotencyKey = meta?.idempotencyKey ?? `${KICKOFF_IDEMPOTENCY_PREFIX}${runId}`;
  const classified = classifyManagedKickoffOutcome(managed, idempotencyKey, meta?.sendActionId, meta?.managedSessionId);
  if (classified.kind === 'confirmed_running') {
    return { status: 'running' };
  }
  if (classified.kind === 'confirmed_failed') {
    return { status: 'failed', error: classified.error };
  }
  if (classified.kind === 'confirmed_finished') {
    return { status: 'completed', resultPayload: { committed: true, sendActionId: classified.actionId } };
  }
  return {
    status: 'unknown',
    error: classified.reason,
  };
}

/**
 * Reconciles interrupted `submitting` / `uncertain` Lead kickoff operations on startup without blind resend.
 * - If `managed.actionOutcome(...)` confirms the kickoff turn was admitted (running or finished),
 *   marks metadata `committed` and settles the outbox item cleanly (and re-registers active kickoff
 *   turns in `activeWakeTurns` so `Stop Run` retains honest custody).
 * - Otherwise marks both outbox and metadata `uncertain` WITHOUT re-sending!
 */
export function reconcileInterruptedKickoffsOnStartup(
  deps: Pick<KickoffRunLeadDeps, 'orch' | 'getManaged' | 'now'>,
  nowMsOverride?: number,
): KickoffStartupReconciliationReport {
  const { orch } = deps;
  const managed = deps.getManaged?.();
  const nowMs = nowMsOverride ?? (deps.now ? deps.now() : new Date()).getTime();
  const nowIso = new Date(nowMs).toISOString();

  const candidateRunIds = new Set<string>();
  const metaRows = orch.db.rawDb
    .prepare("SELECT key, value FROM metadata WHERE key LIKE 'orch_v2:kickoff:%'")
    .all() as Array<{ key: string; value: string }>;
  for (const row of metaRows) {
    const runId = row.key.slice(KICKOFF_META_PREFIX.length);
    if (!runId) continue;
    try {
      const parsed = JSON.parse(row.value) as SwarmLeadKickoffRecord;
      if (
        parsed.state === 'submitting'
        || parsed.state === 'uncertain'
        || (
          parsed.state === 'committed'
          && parsed.executionSettled !== true
          && parsed.mode !== 'notification_only'
          && parsed.mode !== 'polling_only'
        )
      ) {
        candidateRunIds.add(runId);
      }
    } catch {
      candidateRunIds.add(runId);
    }
  }

  const outboxRows = orch.db.rawDb
    .prepare("SELECT operation_id FROM outbox WHERE operation_id LIKE 'kickoff:%' AND state IN ('submitting', 'uncertain')")
    .all() as Array<{ operation_id: string }>;
  for (const row of outboxRows) {
    const runId = extractRunIdFromKickoffOpId(row.operation_id);
    if (runId) candidateRunIds.add(runId);
  }

  let committed = 0;
  let markedUncertain = 0;
  let markedFailed = 0;
  let skipped = 0;
  const runIds: string[] = [];

  for (const runId of candidateRunIds) {
    runIds.push(runId);
    const existingMeta = readKickoffRecord(orch.db.rawDb, runId);
    const operationId = existingMeta?.operationId ?? `${KICKOFF_OPERATION_PREFIX}${runId}`;
    const idempotencyKey = existingMeta?.idempotencyKey ?? `${KICKOFF_IDEMPOTENCY_PREFIX}${runId}`;
    const run = orch.runs.getRun(runId);
    const leadAgentId = existingMeta?.leadAgentId ?? run?.coordinatorAgentId ?? 'agent_unknown';
    if (existingMeta?.stopRequested || !run || orch.isRunStopped(runId) || run.status === 'completed' || run.status === 'failed'
      || run.coordinatorAgentId !== leadAgentId || orch.isAgentRemovedFromRun(runId, leadAgentId)) {
      skipped++;
      continue;
    }

    if (
      existingMeta?.state === 'committed'
      && (
        existingMeta.executionSettled === true
        || existingMeta.mode === 'notification_only'
        || existingMeta.mode === 'polling_only'
      )
    ) {
      skipped += 1;
      continue;
    }

    const classified = classifyManagedKickoffOutcome(
      managed,
      idempotencyKey,
      existingMeta?.sendActionId,
      existingMeta?.managedSessionId,
    );

    if (existingMeta?.state === 'committed') {
      if (classified.kind === 'confirmed_finished' || classified.kind === 'confirmed_failed') {
        settleKickoffOutboxRecovery(orch, operationId, 'completed', undefined, nowMs);
        const settledMeta: SwarmLeadKickoffRecord = {
          ...existingMeta,
          managedSessionId: classified.sessionId,
          sendActionId: classified.actionId,
          state: 'committed',
          executionSettled: true,
          reconciledAt: nowIso,
        };
        orch.db.transaction((raw) => writeKickoffRecord(raw, settledMeta));
        committed += 1;
        continue;
      }
      if (classified.kind === 'confirmed_running') {
        if (leadAgentId !== 'agent_unknown') {
          orch.recordWakeActionDispatched({
            runId,
            agentId: leadAgentId,
            managedSessionId: classified.sessionId,
            actionId: classified.actionId,
            messageId: operationId,
          });
        }
        const activeMeta: SwarmLeadKickoffRecord = {
          ...existingMeta,
          managedSessionId: classified.sessionId,
          sendActionId: classified.actionId,
          state: 'committed',
          executionSettled: false,
          reconciledAt: nowIso,
        };
        orch.db.transaction((raw) => writeKickoffRecord(raw, activeMeta));
        committed += 1;
        continue;
      }
      // Committed native kickoff whose outcome is unknown/unavailable/throwing on restart -> mark uncertain (ZERO blind replay!).
      settleKickoffOutboxRecovery(orch, operationId, 'uncertain', classified.reason, nowMs);
      const uncertainMeta: SwarmLeadKickoffRecord = {
        ...existingMeta,
        state: 'uncertain',
        executionSettled: false,
        reconciledAt: nowIso,
        error: classified.reason,
      };
      orch.db.transaction((raw) => writeKickoffRecord(raw, uncertainMeta));
      markedUncertain += 1;
      continue;
    }

    if (classified.kind === 'confirmed_finished' || classified.kind === 'confirmed_running') {
      settleKickoffOutboxRecovery(
        orch,
        operationId,
        classified.kind === 'confirmed_finished' ? 'completed' : 'acknowledged',
        undefined,
        nowMs,
      );
      if (classified.kind === 'confirmed_running' && leadAgentId !== 'agent_unknown') {
        orch.recordWakeActionDispatched({
          runId,
          agentId: leadAgentId,
          managedSessionId: classified.sessionId,
          actionId: classified.actionId,
          messageId: operationId,
        });
      }
      const nextMeta: SwarmLeadKickoffRecord = {
        runId,
        operationId,
        idempotencyKey,
        leadAgentId,
        managedSessionId: classified.sessionId,
        mode: existingMeta?.mode ?? 'native_managed',
        state: 'committed',
        sendActionId: classified.actionId,
        executionSettled: classified.kind === 'confirmed_finished',
        startedAt: existingMeta?.startedAt ?? nowIso,
        committedAt: nowIso,
        reconciledAt: nowIso,
      };
      orch.db.transaction((raw) => writeKickoffRecord(raw, nextMeta));
      committed += 1;
      continue;
    }

    if (classified.kind === 'confirmed_failed') {
      settleKickoffOutboxRecovery(orch, operationId, 'failed', classified.error, nowMs);
      const nextMeta: SwarmLeadKickoffRecord = {
        runId,
        operationId,
        idempotencyKey,
        leadAgentId,
        managedSessionId: classified.sessionId,
        mode: existingMeta?.mode ?? 'native_managed',
        state: 'failed',
        sendActionId: classified.actionId,
        executionSettled: true,
        startedAt: existingMeta?.startedAt ?? nowIso,
        reconciledAt: nowIso,
        error: classified.error,
      };
      orch.db.transaction((raw) => writeKickoffRecord(raw, nextMeta));
      markedFailed += 1;
      continue;
    }

    // Conservative startup reconciliation: mark uncertain WITHOUT blind resend.
    if (!orch.outbox.getByOperationId(operationId)) {
      orch.outbox.enqueue({
        operationId,
        orderingScope: operationId,
        kind: 'mailbox_wake',
        requiresConservativeReconciliation: true,
        payloadJson: JSON.stringify({ kind: 'lead_kickoff', runId, leadAgentId }),
        nowMs,
      });
    }
    settleKickoffOutboxRecovery(orch, operationId, 'uncertain', classified.reason, nowMs);
    const nextMeta: SwarmLeadKickoffRecord = {
      runId,
      operationId,
      idempotencyKey,
      leadAgentId,
      ...(existingMeta?.managedSessionId ? { managedSessionId: existingMeta.managedSessionId } : {}),
      mode: existingMeta?.mode ?? 'native_managed',
      state: 'uncertain',
      ...(classified.actionId ? { sendActionId: classified.actionId } : existingMeta?.sendActionId ? { sendActionId: existingMeta.sendActionId } : {}),
      executionSettled: false,
      startedAt: existingMeta?.startedAt ?? nowIso,
      reconciledAt: nowIso,
      error: classified.reason,
    };
    orch.db.transaction((raw) => writeKickoffRecord(raw, nextMeta));
    markedUncertain += 1;
  }

  return {
    checked: runIds.length,
    committed,
    markedUncertain,
    markedFailed,
    skipped,
    runIds,
  };
}

/** Read-only diagnostic reader for a run's durable kickoff metadata record. */
export function getSwarmLeadKickoffRecord(
  orch: OrchestrationV2Facade,
  runId: string,
): SwarmLeadKickoffRecord | undefined {
  return readKickoffRecord(orch.db.rawDb, runId);
}
