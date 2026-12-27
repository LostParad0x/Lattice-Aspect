import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type {
  AllowedBackend,
  DispatchRecordV2,
  OrchestrationRunRecord,
  TaskRecord,
} from '../../../shared/runtime-contract-v2.js';
import { formatAmbiguousAgentIdError } from '../../agents/agent-id.js';
import { redactSecrets } from '../../agents/redact.js';
import type { LatticeDb } from '../../db/lattice-db.js';
import type {
  HostOperationQueryFn,
  ReconcileOptions,
  ReconciliationReport,
  TransactionalOutbox,
} from '../../db/outbox.js';
import type { TeamEngineExclusionGuard } from '../engine-guard.js';
import {
  ensureExecutionSessionForManagedAgent,
  listAgentIdAliases,
  resolvePersistentAgentId,
  syncManagedAgentsToRegistry,
  toContractProjectId,
  toExecutionSessionId,
  toPersistentAgentId,
  type ManagedActionOutcomeLike,
  type ManagedSessionLike,
  type ManagedWakeTarget,
  type ScopedWorkerProvisioner,
} from './live-bridges.js';
import type { AgentMailboxService, WakeNegotiator } from './mailbox.js';
import { NO_REPLY_RUNNING } from '../../../shared/no-reply.js';
import { roleItTakes } from '../../../shared/swarm-permissions.js';
import type { ManagedConfig, ManagedSession } from '../../../shared/unified.js';
import { approvedParticipant, participantApproval, reviewedReplacement, withinReviewedPermissions, type ReviewedMember, type ReviewedPermissions } from './reviewed-permissions.js';
import type { RunTaskStore } from './run-task-store.js';

export type DispatchCoordinatorErrorCode =
  | 'NOT_FOUND'
  | 'INVALID_INPUT'
  | 'INVALID_TRANSITION'
  | 'CONFLICT'
  | 'FORBIDDEN'
  | 'AUTHORITY_DENIED'
  | 'UNAVAILABLE';

export class DispatchCoordinatorError extends Error {
  readonly code: DispatchCoordinatorErrorCode;

  constructor(code: DispatchCoordinatorErrorCode, message: string) {
    super(message);
    this.name = 'DispatchCoordinatorError';
    this.code = code;
  }
}

export type RunAgentLifecycleKind = 'scoped_worker' | 'attached_existing';

export type SwarmRunOrigin = 'user' | 'agent';
export type SwarmLeadMode = 'existing' | 'scoped';

export interface SwarmRunMeta {
  readonly reviewed?: ReviewedPermissions;
  readonly origin: SwarmRunOrigin;
  readonly createdBy?: string;
  readonly objective?: string;
  readonly baseBranch?: string;
  readonly leadMode?: SwarmLeadMode;
  readonly leadLabel?: string;
  readonly leadProvider?: AllowedBackend;
  readonly leadUpdatedAt?: string;
  /** The filesystem mode the person chose for the run's new agents (Ground rules); absent, the app's starting point. */
  readonly newAgentAccess?: 'standard' | 'restricted';
}

export interface AssignRunLeadInput {
  readonly mode: SwarmLeadMode;
  readonly agentId?: string;
  readonly label?: string;
  readonly provider?: AllowedBackend;
  readonly worktreePath?: string;
  readonly repoKey?: string;
  readonly trustedRepoAliases?: readonly string[];
  readonly nowMs?: number;
}

export interface AssignRunLeadResult {
  readonly run: OrchestrationRunRecord;
  readonly leadAgentId: string;
  readonly leadMode: SwarmLeadMode;
  readonly binding?: RunAgentBinding;
}

export interface RunAgentBinding {
  /** Index into the server's reviewed roster, or the exact approved configuration of a later helper. */
  readonly reviewedSlot?: number;
  readonly reviewedHelper?: ReviewedMember;
  readonly runId: string;
  readonly agentId: string;
  readonly managedSessionId: string;
  readonly kind: RunAgentLifecycleKind;
  readonly worktreePath: string;
  readonly branch?: string;
  readonly contextScopeHash: string;
  readonly attachedBy?: string;
  readonly attachedAt: string;
  readonly preservedIdentity?: {
    readonly title: string;
    readonly provider: string;
    readonly cwd?: string;
    readonly configVersion?: number;
  };
}

export interface AttachExistingAgentInput {
  readonly agentId: string;
  readonly attachedBy: string;
  readonly worktreePath?: string;
  readonly branch?: string;
  readonly nowMs?: number;
}

export interface ProvisionScopedWorkerInput {
  readonly taskId?: string;
  readonly label?: string;
  readonly provider?: AllowedBackend;
  readonly role?: 'review' | 'edit' | 'test' | 'coordinate';
  readonly policy?: 'review' | 'workspace';
  readonly network?: 'off' | 'ask' | 'on';
  readonly worktreePath?: string;
  readonly repoKey?: string;
  readonly trustedRepoAliases?: readonly string[];
  readonly nowMs?: number;
}

export interface WakeGrantValidationOptions {
  readonly recipientAgentId?: string;
  readonly taskId?: string;
  readonly messageKind?: string;
  readonly senderKind?: string;
  readonly toolName?: string;
  readonly repoKey?: string;
  readonly trustedRepoAliases?: readonly string[];
  readonly includeCurrentMessageInCap?: boolean;
  readonly nowMs?: number;
}

export interface RunGrantScopeInput {
  readonly authorizedBy: string;
  readonly allowedAgentIds?: readonly string[];
  readonly attachAgentIds?: readonly string[];
  readonly attachWorktreePaths?: Readonly<Record<string, string>>;
  readonly allowScopedWorkers?: boolean;
  readonly allowedTaskIds?: readonly string[];
  readonly allowedTools?: readonly string[];
  readonly allowedRepos?: readonly string[];
  readonly maxDispatches?: number;
  readonly maxAgents?: number;
  readonly maxParallel?: number;
  readonly maxWakes?: number;
  readonly expiresAt?: string;
  readonly autoWakeCoordinator?: boolean;
}

export interface RunGrantScope extends RunGrantScopeInput {
  readonly runId: string;
  readonly authorizedAt: string;
  readonly revokedAt?: string;
}

export interface DispatchTaskInput {
  readonly runId: string;
  readonly taskId: string;
  readonly agentId?: string;
  readonly workerSpec?: Omit<ProvisionScopedWorkerInput, 'taskId' | 'nowMs'>;
  readonly prompt?: string;
  readonly operationId?: string;
  readonly toolName?: string;
  readonly repoKey?: string;
  readonly trustedRepoAliases?: readonly string[];
  readonly completeTaskOnSuccess?: boolean;
  /** Optional caller-supplied live authority re-verification invoked right before final side-effect admission. */
  readonly assertPreAdmissionAuthority?: () => void;
  readonly nowMs?: number;
}

export interface DispatchTaskResult {
  readonly dispatch: DispatchRecordV2;
  readonly task: TaskRecord;
  readonly agentId: string;
  readonly managedSessionId: string;
  readonly lifecycleKind: RunAgentLifecycleKind;
  readonly worktreePath: string;
  readonly actionId?: string;
}

export interface StopRunResult {
  readonly run: OrchestrationRunRecord;
  readonly alreadyStopped: boolean;
  readonly stopState: 'stopped' | 'stop_unconfirmed';
  readonly stoppedDispatchIds: readonly string[];
  readonly unconfirmedDispatchIds: readonly string[];
  readonly interruptedAgentIds: readonly string[];
  readonly interruptedSessionIds: readonly string[];
  readonly cancelledTaskIds: readonly string[];
  readonly cancelledOutboxOperationIds: readonly string[];
  readonly unconfirmedAgentIds: readonly string[];
}

export interface StopAgentResult {
  readonly runId: string;
  readonly agentId: string;
  readonly managedSessionId?: string;
  readonly stopState: 'stopped' | 'stop_unconfirmed';
  readonly stoppedDispatchIds: readonly string[];
  readonly unconfirmedDispatchIds: readonly string[];
  readonly interruptedTurn: boolean;
  readonly interruptedConfirmation: 'interrupted' | 'not_running' | 'unconfirmed';
  readonly cancelledOutboxOperationIds: readonly string[];
  readonly affectedTaskIds: readonly string[];
}

export interface RemoveAgentResult {
  readonly runId: string;
  readonly agentId: string;
  readonly removed: true;
  readonly stopResult: StopAgentResult;
  readonly unassignedTaskIds: readonly string[];
  readonly clearedCoordinator: boolean;
  readonly expiredMailboxIds: readonly string[];
  readonly removedAgentIds: readonly string[];
}

export interface SwarmUncertainCard {
  readonly kind: 'dispatch' | 'outbox';
  readonly state: 'uncertain';
  readonly operationId: string;
  readonly dispatchId?: string;
  readonly runId?: string;
  readonly taskId?: string;
  readonly agentId?: string;
  readonly orderingScope?: string;
  readonly reason: string;
  readonly updatedAt: string;
}

export interface ScopeProjectLike {
  readonly id: string;
  readonly name?: string;
  readonly rootPath?: string;
}

export interface OrchestrationDispatchCoordinatorOptions {
  readonly db: LatticeDb;
  readonly outbox: TransactionalOutbox;
  readonly runs: RunTaskStore;
  readonly mailbox: AgentMailboxService;
  readonly wakeNegotiator: WakeNegotiator;
  readonly getManaged?: () => ManagedWakeTarget | undefined;
  readonly getProjects?: () => readonly ScopeProjectLike[];
  readonly isAgentWorktree?: (worktreePath: string, projectRoot: string) => boolean;
  readonly provisionScopedWorker?: ScopedWorkerProvisioner;
  readonly getPause?: () => { holding(): string | undefined } | undefined;
  readonly engineGuard?: TeamEngineExclusionGuard;
  readonly getEngineGuard?: () => TeamEngineExclusionGuard | undefined;
  readonly resolveTeamIdForSession?: (sessionId: string) => string | undefined;
  readonly now?: () => Date;
  readonly defaultLeaseOwner?: string;
  readonly defaultLeaseMs?: number;
}

interface ActiveDispatchTurn {
  readonly dispatchId: string;
  readonly runId: string;
  readonly taskId: string;
  readonly agentId: string;
  readonly managedSessionId: string;
  readonly operationId: string;
  readonly fencingEpoch: number;
  readonly leaseOwner: string;
  readonly actionId?: string;
  readonly completeTaskOnSuccess: boolean;
  readonly freshWorker?: boolean;
}

const META_WAKE_PREFIX = 'orch_v2:active_wake:';
interface ActiveWakeTurn {
  readonly unconfirmed?: boolean;
  readonly runId: string;
  readonly agentId: string;
  readonly managedSessionId: string;
  readonly actionId: string;
  readonly messageId: string;
}

const META_GRANT_PREFIX = 'orch_v2:run_grant:';
const META_TEAM_PREFIX = 'orch_v2:run_team:';
const META_AGENTS_PREFIX = 'orch_v2:run_agents:';
const META_REMOVED_PREFIX = 'orch_v2:run_removed_agents:';
const META_RETIRED_PREFIX = 'orch_v2:retired_positions:';
interface RetiredPositions { slots: number[]; helpers: number }
const META_STOPPED_PREFIX = 'orch_v2:run_stopped:';
const META_RUN_META_PREFIX = 'orch_v2:run_meta:';
const META_KICKOFF_PREFIX = 'orch_v2:kickoff:';
const META_DISPATCH_ACTION_PREFIX = 'orch_v2:dispatch_action:';
const META_STOP_AFTER_RELEASE = 'orch_v2:stop_after_release:';
const KICKOFF_OPERATION_PREFIX = 'kickoff:';
const KICKOFF_ATTEMPT_MARKER = ':attempt:';
const MAX_PROMPT_CHARS = 16_000;
const DEFAULT_LEASE_MS = 60_000;

interface PersistedKickoffRecord {
  readonly runId: string;
  readonly operationId: string;
  readonly idempotencyKey: string;
  readonly leadAgentId: string;
  readonly managedSessionId?: string;
  readonly mode: string;
  readonly state: 'submitting' | 'committed' | 'uncertain' | 'failed';
  readonly sendActionId?: string;
  readonly mailboxMessageId?: string;
  readonly stopRequested?: boolean;
  readonly attempt?: number;
  readonly preSubmitRefusal?: boolean;
  readonly executionSettled?: boolean;
  readonly startedAt: string;
  readonly committedAt?: string;
  readonly reconciledAt?: string;
  readonly error?: string;
}

const VERIFIED_TERMINAL_ACTION_STATES = new Set([
  'finished',
  'done',
  'failed',
  'cancelled',
  'stopped',
  'aborted',
  'interrupted',
]);

const VERIFIED_TERMINAL_DELIVERIES = new Set([
  'failed',
  'cancelled',
  'held',
  'done',
  'stopped',
  'aborted',
  'interrupted',
]);

function isUncertainOutcome(outcome: ManagedActionOutcomeLike | undefined): boolean {
  if (!outcome) return false;
  return Boolean(
    outcome.uncertain
    || outcome.action.delivery === 'unknown'
    || outcome.action.terminalResult?.state === 'unknown',
  );
}

function isVerifiedTerminalOutcome(
  outcome: ManagedActionOutcomeLike | undefined,
  expectedSessionId?: string,
): boolean {
  if (!outcome) return false;
  if (expectedSessionId && outcome.action.sessionId !== expectedSessionId) return false;
  if (isUncertainOutcome(outcome)) return false;
  if (!outcome.settled) return false;
  const termState = outcome.action.terminalResult?.state;
  if (typeof termState === 'string' && VERIFIED_TERMINAL_ACTION_STATES.has(termState)) {
    return true;
  }
  return VERIFIED_TERMINAL_DELIVERIES.has(outcome.action.delivery);
}

function isConfirmedActiveOutcome(
  outcome: ManagedActionOutcomeLike | undefined,
  expectedSessionId?: string,
): boolean {
  if (!outcome) return false;
  if (expectedSessionId && outcome.action.sessionId !== expectedSessionId) return false;
  if (isUncertainOutcome(outcome)) return false;
  return !outcome.settled;
}

function safeActionOutcome(
  managed: ManagedWakeTarget | undefined,
  actionId: string | undefined,
): ManagedActionOutcomeLike | undefined {
  if (!managed || typeof managed.actionOutcome !== 'function' || !actionId?.trim()) return undefined;
  try {
    const outcome = managed.actionOutcome(actionId.trim());
    return outcome?.action.id === actionId.trim() ? outcome : undefined;
  } catch {
    return undefined;
  }
}

function extractRunIdFromKickoffOpId(operationId: string): string | undefined {
  if (!operationId.startsWith(KICKOFF_OPERATION_PREFIX)) return undefined;
  const rest = operationId.slice(KICKOFF_OPERATION_PREFIX.length);
  const idx = rest.indexOf(KICKOFF_ATTEMPT_MARKER);
  const runId = (idx >= 0 ? rest.slice(0, idx) : rest).trim();
  return runId || undefined;
}

function normalizeWorktreeKey(raw: string): string {
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? cleaned.toLowerCase() : cleaned;
}

function isPathLikeRepoEntry(raw: string): boolean {
  const trimmed = raw.trim();
  return trimmed.includes('/') || trimmed.includes('\\') || /^[A-Za-z]:/.test(trimmed);
}

/**
 * Resolves a filesystem path through symlinks/junctions via `fs.realpathSync.native`.
 * When the leaf path does not yet exist on disk, resolves the deepest existing ancestor
 * and re-attaches the remaining relative segments so ancestor symlink escapes are still caught.
 */
function canonicalizeFilesystemPath(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  const resolved = path.resolve(trimmed);
  try {
    return fs.realpathSync.native(resolved);
  } catch {
    let current = resolved;
    const tail: string[] = [];
    for (;;) {
      const parent = path.dirname(current);
      if (parent === current) break;
      tail.unshift(path.basename(current));
      current = parent;
      try {
        const realAncestor = fs.realpathSync.native(current);
        return path.join(realAncestor, ...tail);
      } catch {
        // Keep walking up to the deepest existing ancestor.
      }
    }
    return resolved;
  }
}

function canonicalPathKey(rawPath: string): string {
  const trimmed = rawPath.trim();
  if (!trimmed) return '';
  if (!isPathLikeRepoEntry(trimmed)) return normalizeWorktreeKey(trimmed);
  return normalizeWorktreeKey(canonicalizeFilesystemPath(trimmed));
}

function isPathEqualOrInside(candidatePath: string, rootPath: string): boolean {
  const candKey = canonicalPathKey(candidatePath);
  const rootKey = canonicalPathKey(rootPath);
  if (!candKey || !rootKey) return false;
  return candKey === rootKey || candKey.startsWith(`${rootKey}/`);
}

function canonicalRepoSlug(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (!trimmed || isPathLikeRepoEntry(trimmed)) return undefined;
  const stripped = trimmed
    .replace(/^repo:/i, '')
    .replace(/^proj[_-]/i, '')
    .trim()
    .toLowerCase();
  return stripped || undefined;
}

function matchesSingleAllowedRepo(candidate: string, allowedEntry: string): boolean {
  const cand = candidate.trim();
  const allowed = allowedEntry.trim();
  if (!cand || !allowed) return false;
  if (isPathLikeRepoEntry(allowed)) {
    if (!isPathLikeRepoEntry(cand)) return false;
    return isPathEqualOrInside(cand, allowed);
  }
  if (isPathLikeRepoEntry(cand)) return false;
  if (cand === allowed) return true;
  const candSlug = canonicalRepoSlug(cand);
  const allowSlug = canonicalRepoSlug(allowed);
  return candSlug !== undefined && allowSlug !== undefined && candSlug === allowSlug;
}

function matchesAllowedRepos(candidates: readonly string[], allowedRepos: readonly string[]): boolean {
  if (allowedRepos.length === 0 || candidates.length === 0) return false;
  return candidates.some((cand) => allowedRepos.some((entry) => matchesSingleAllowedRepo(cand, entry)));
}

function parseFiniteGrantExpiryMs(expiresAt: unknown): number | undefined {
  if (typeof expiresAt !== 'string' || !expiresAt.trim()) return undefined;
  const parsed = Date.parse(expiresAt);
  return Number.isFinite(parsed) ? parsed : undefined;
}

async function invokeProvisionCleanupBestEffort(provisioned: unknown): Promise<void> {
  if (!provisioned || typeof provisioned !== 'object' || !('cleanup' in provisioned)) return;
  const cleanup = (provisioned as { cleanup?: unknown }).cleanup;
  if (typeof cleanup !== 'function') return;
  try {
    await (cleanup as () => Promise<void> | void)();
  } catch {
    // Best-effort cleanup of rejected provisional worker/worktree.
  }
}

function computeRunContextScopeHash(runId: string, agentId: string, worktreePath: string): string {
  return createHash('sha256')
    .update(`run-context:${runId}:${agentId}:${canonicalPathKey(worktreePath)}`, 'utf8')
    .digest('hex');
}
const KNOWN_REFUSAL_CODES = new Set([
  'CONFLICT',
  'BAD_REQUEST',
  'FORBIDDEN',
  'UNAVAILABLE',
  'NOT_FOUND',
  'UNSUPPORTED',
  'TOO_LARGE',
  'INCOMPATIBLE',
]);

function readMetaJson<T>(raw: DatabaseSync, key: string): T | undefined {
  const row = raw.prepare('SELECT value FROM metadata WHERE key = ?').get(key) as { value?: string } | undefined;
  if (!row || typeof row.value !== 'string') return undefined;
  try {
    return JSON.parse(row.value) as T;
  } catch {
    return undefined;
  }
}

function writeMetaJson(raw: DatabaseSync, key: string, value: unknown): void {
  raw
    .prepare(
      `INSERT INTO metadata(key, value) VALUES (?, ?)
       ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
    )
    .run(key, JSON.stringify(value));
}

function extractErrorCode(err: unknown): string | undefined {
  if (err && typeof err === 'object' && 'code' in err && typeof (err as { code?: unknown }).code === 'string') {
    return (err as { code: string }).code;
  }
  return undefined;
}

function isNoActiveTurnConflict(err: unknown): boolean {
  const code = extractErrorCode(err);
  const msg = err instanceof Error ? err.message : String(err);
  return code === 'CONFLICT' && (msg.includes(NO_REPLY_RUNNING) || /no active turn|already finished|turn has finished/i.test(msg));
}

function isInterruptUnconfirmedResult(result: unknown): boolean {
  if (result === false) return true;
  if (!result || typeof result !== 'object') return result !== true;
  const obj = result as Record<string, unknown>;
  if (obj.ok === false || obj.confirmed === false || obj.interrupted === false) return true;
  if (
    typeof obj.delivery === 'string'
    && (obj.delivery === 'unknown' || obj.delivery === 'failed' || obj.delivery === 'transmitting')
  ) {
    return true;
  }
  return obj.ok !== true && obj.interrupted !== true && obj.confirmed !== true && obj.delivery !== 'acknowledged';
}

// A transport receipt may arrive one notification before the managed session records the end.
// Wait only for that handoff. A timeout never counts as positive evidence.
// Ending a turn and relinquishing the runtime are independent observations.
// ManagedSessions.custodyFor projects a warm holder to its prior turn's record.
// Lightweight adapters without a custody backend must report a quiescent session.
export function resourcesReleased(managed: ManagedWakeTarget | undefined, sessionId: string | undefined): boolean {
  if (!sessionId || !managed) return false;
  try {
    const session = managed.list().find(s => s.id === sessionId);
    if (!session?.execution || !['idle', 'finished', 'interrupted', 'failed'].includes(session.execution)) return false;
    if (!managed.custodyFor) return true;
    const custody = managed.custodyFor(sessionId);
    return custody.recoveryAvailable && (!custody.record || ['released', 'attested'].includes(custody.record.state));
  } catch {
    return false;
  }
}

async function interruptStillPending(managed: ManagedWakeTarget, sessionId: string): Promise<boolean> {
  const current = () => managed.list().find(s => s.id === sessionId);
  const waiting = () => current()?.execution === 'interrupt-requested'
    || Boolean(managed.custodyFor && !resourcesReleased(managed, sessionId));
  if (waiting() && managed.onChange) {
    const cleanup = await new Promise<() => void>(resolve => {
      const finish = () => resolve(() => { clearTimeout(timer); unsubscribe(); });
      const timer = setTimeout(finish, 1500);
      const check = () => { if (!waiting()) finish(); };
      const unsubscribe = managed.onChange!(check);
      check();
    });
    cleanup();
  }
  const session = current();
  return !session || isSessionCustodyUncertain(session) || !resourcesReleased(managed, sessionId);
}

function isSessionCustodyUncertain(session: ManagedSessionLike | undefined): boolean {
  if (!session?.execution) return false;
  return ['starting', 'running', 'awaiting-input', 'awaiting-approval', 'interrupt-requested', 'unknown', 'orphaned'].includes(session.execution);
}

/**
 * Event-driven WP-4 dispatch, completion-wake, stop/remove, grant-scope, and single-engine guard
 * coordinator for `OrchestrationV2Facade`.
 *
 * - Routes every worker dispatch and coordinator `worker_done`/`worker_failed` wake through the
 *   ordinary `ManagedWakeTarget.send` path (respecting policy, approvals, global/run pause, and
 *   run-level authorization grants; zero polling, zero human relay).
 * - Implements immediate `stopRun(runId)`, `stopAgent(runId, agentId)`, and `removeAgent(runId, agentId)`
 *   with durable stop/removal fences so a stopped run never restarts by itself.
 * - Reconciles `task_dispatch` crash boundaries onto explicit `'uncertain'` states with zero blind retry.
 */
export class OrchestrationDispatchCoordinator {
  private readonly db: LatticeDb;
  private readonly outbox: TransactionalOutbox;
  private readonly runs: RunTaskStore;
  private readonly mailbox: AgentMailboxService;
  private readonly wakeNegotiator: WakeNegotiator;
  private readonly getManaged?: () => ManagedWakeTarget | undefined;
  private getProjectsFn?: () => readonly ScopeProjectLike[];
  private isAgentWorktreeFn?: (worktreePath: string, projectRoot: string) => boolean;
  private readonly provisionScopedWorkerFn?: ScopedWorkerProvisioner;
  private readonly getPause?: () => { holding(): string | undefined } | undefined;
  private readonly getEngineGuard?: () => TeamEngineExclusionGuard | undefined;
  private readonly resolveTeamIdForSession?: (sessionId: string) => string | undefined;
  private readonly now: () => Date;
  private readonly defaultLeaseOwner: string;
  private readonly defaultLeaseMs: number;

  private readonly activeDispatches = new Map<string, ActiveDispatchTurn>();
  // A Stop receipt for an idle session cannot rule out a send which has yet to return.
  private readonly submittingDispatches = new Set<string>();
  private readonly participantStops = new Set<{ runId: string; aliases: ReadonlySet<string> }>();

  participantAliases(agentId: string): string[] {
    return listAgentIdAliases(agentId, this.getManaged?.()?.list() ?? [], this.wakeNegotiator);
  }

  // Use durable operation state as the fence. A cancelled result with work or resources
  // outstanding is still in custody, even if the process died inside interrupt().
  uncertainParticipants(runId: string): Array<{ agentId: string; managedSessionId?: string }> {
    this.pruneSettledWakeTurns(runId);
    const ids = this.db.rawDb.prepare(`
      SELECT agent_id AS id FROM dispatches WHERE run_id = ? AND (
        execution_state = 'uncertain' OR resource_state IN ('release_unconfirmed','release_pending','releasing')
        OR ((result_state != 'pending' OR execution_state = 'execution_ended')
            AND (execution_state != 'execution_ended' OR resource_state != 'resources_released')))
      UNION SELECT m.recipient_agent_id FROM mailbox m JOIN outbox o ON o.operation_id = m.operation_id
        WHERE m.run_id = ? AND o.state = 'uncertain'`).all(runId, runId) as Array<{ id: string }>;
    const kickoff = readMetaJson<PersistedKickoffRecord>(this.db.rawDb, META_KICKOFF_PREFIX + runId);
    if (kickoff?.state === 'uncertain' && !kickoff.executionSettled) ids.push({ id: kickoff.leadAgentId });
    for (const wake of this.storedWakes(runId)) if (wake.unconfirmed) ids.push({ id: wake.agentId });
    const participants = new Map<string, { agentId: string; managedSessionId?: string }>();
    const sessions = this.getManaged?.()?.list() ?? [];
    for (const { id } of ids) {
      const resolved = resolvePersistentAgentId(id, sessions, this.wakeNegotiator);
      const agentId = resolved.ok ? resolved.canonicalAgentId : id;
      const managedSessionId = resolved.ok ? resolved.session.id : undefined;
      participants.set(agentId, { agentId, ...(managedSessionId ? { managedSessionId } : {}) });
    }
    return [...participants.values()];
  }

  isParticipantStopping(runId: string, agentId: string): boolean {
    const aliases = new Set(this.participantAliases(agentId));
    for (const stop of this.participantStops) {
      if (stop.runId === runId && [...stop.aliases].some(id => aliases.has(id))) return true;
    }
    if (this.uncertainParticipants(runId).some(p => aliases.has(p.agentId) || Boolean(p.managedSessionId && aliases.has(p.managedSessionId)))) return true;
    const target = resolvePersistentAgentId(agentId, this.getManaged?.()?.list() ?? [], this.wakeNegotiator);
    return target.ok && this.isSessionActivelyOwnedByOtherRun(target.session.id, runId);
  }

  // A completed mailbox operation confirms delivery only. Keep its action identity
  // through restart until the managed host confirms that execution ended.
  private storedWakes(runId?: string): ActiveWakeTurn[] {
    const prefix = META_WAKE_PREFIX + (runId ? runId + ':' : '');
    const rows = this.db.rawDb.prepare('SELECT key FROM metadata WHERE substr(key,1,?) = ?')
      .all(prefix.length, prefix) as Array<{ key: string }>;
    return rows.flatMap(row => readMetaJson<ActiveWakeTurn>(this.db.rawDb, row.key) ?? []);
  }

  private saveWake(w: ActiveWakeTurn, unconfirmed: boolean): void {
    writeMetaJson(this.db.rawDb, META_WAKE_PREFIX + w.runId + ':' + w.messageId, { ...w, unconfirmed });
  }

  private forgetWake(w: ActiveWakeTurn): void {
    this.db.rawDb.prepare('DELETE FROM metadata WHERE key = ? AND json_extract(value, \'$.actionId\') = ?')
      .run(META_WAKE_PREFIX + w.runId + ':' + w.messageId, w.actionId);
  }

  private pendingMail(runId: string) {
    return this.db.rawDb.prepare(`SELECT m.recipient_agent_id AS agentId, m.operation_id AS operationId, o.state
      FROM mailbox m JOIN outbox o ON m.operation_id = o.operation_id
      WHERE m.run_id = ? AND o.state IN ('submitting','uncertain')`).all(runId) as
      Array<{ agentId: string; operationId: string; state: string }>;
  }

  private readonly activeWakeTurns = new Map<string, ActiveWakeTurn[]>();
  private recovering = false;
  private readonly sendingCompletion = new Set<string>();
  private readonly pendingSettlements = new Set<Promise<void>>();
  private readonly pendingAgentReservations = new Map<string, number>();
  private readonly pendingDispatchReservations = new Map<string, number>();
  private readonly pendingParallelReservations = new Map<string, number>();
  private readonly pendingKickoffReservations = new Map<string, number>();
  private scopedProvisionSeq = 0;
  private readonly pendingFreshTasks = new Set<string>();
  private boundEngineGuardRef: TeamEngineExclusionGuard | undefined;
  private boundManagedRef: ManagedWakeTarget | undefined;
  private unlistenManaged: (() => void) | undefined;

  constructor(options: OrchestrationDispatchCoordinatorOptions) {
    this.db = options.db;
    this.outbox = options.outbox;
    this.runs = options.runs;
    this.mailbox = options.mailbox;
    this.wakeNegotiator = options.wakeNegotiator;
    this.getManaged = options.getManaged;
    this.getProjectsFn = options.getProjects;
    this.isAgentWorktreeFn = options.isAgentWorktree;
    this.provisionScopedWorkerFn = options.provisionScopedWorker;
    this.getPause = options.getPause;
    this.getEngineGuard = options.getEngineGuard ?? (options.engineGuard ? () => options.engineGuard : undefined);
    this.resolveTeamIdForSession = options.resolveTeamIdForSession;
    this.now = options.now ?? (() => new Date());
    this.defaultLeaseOwner = options.defaultLeaseOwner ?? 'orch-v2-dispatcher';
    this.defaultLeaseMs = options.defaultLeaseMs ?? DEFAULT_LEASE_MS;
    for (const turn of this.storedWakes()) {
      if (isVerifiedTerminalOutcome(safeActionOutcome(this.getManaged?.(), turn.actionId), turn.managedSessionId)
        && resourcesReleased(this.getManaged?.(), turn.managedSessionId)) {
        this.forgetWake(turn);
        continue;
      }
      this.saveWake(turn, true);
      this.activeWakeTurns.set(turn.runId, [...(this.activeWakeTurns.get(turn.runId) ?? []), { ...turn, unconfirmed: true }]);
    }
    if (this.activeWakeTurns.size) this.ensureManagedListener();
    if (this.engineGuard) {
      this.syncTeamEngineFences();
    }
  }

  setScopeResolvers(resolvers: {
    readonly getProjects?: () => readonly ScopeProjectLike[];
    readonly isAgentWorktree?: (worktreePath: string, projectRoot: string) => boolean;
  }): void {
    if (resolvers.getProjects !== undefined) {
      this.getProjectsFn = resolvers.getProjects;
    }
    if (resolvers.isAgentWorktree !== undefined) {
      this.isAgentWorktreeFn = resolvers.isAgentWorktree;
    }
  }

  bindDefaultScopeResolvers(resolvers: {
    readonly getProjects?: () => readonly ScopeProjectLike[];
    readonly isAgentWorktree?: (worktreePath: string, projectRoot: string) => boolean;
  }): void {
    if (!this.getProjectsFn && resolvers.getProjects) {
      this.getProjectsFn = resolvers.getProjects;
    }
    if (!this.isAgentWorktreeFn && resolvers.isAgentWorktree) {
      this.isAgentWorktreeFn = resolvers.isAgentWorktree;
    }
  }

  private get engineGuard(): TeamEngineExclusionGuard | undefined {
    const guard = this.getEngineGuard?.();
    if (guard && guard !== this.boundEngineGuardRef) {
      this.boundEngineGuardRef = guard;
      guard.bindDb(() => this.db);
    }
    return guard;
  }

  private getPendingCount(map: ReadonlyMap<string, number>, runId: string): number {
    return map.get(runId) ?? 0;
  }

  private adjustPendingCount(map: Map<string, number>, runId: string, delta: number): void {
    const next = (map.get(runId) ?? 0) + delta;
    if (next <= 0) {
      map.delete(runId);
    } else {
      map.set(runId, next);
    }
  }

  private persistKickoffExecutionSettled(runId: string, actionId?: string): void {
    const existing = readMetaJson<PersistedKickoffRecord>(this.db.rawDb, `${META_KICKOFF_PREFIX}${runId}`);
    if (!existing) return;
    if (existing.executionSettled === true && (!actionId || existing.sendActionId === actionId)) return;
    if (actionId && existing.sendActionId && existing.sendActionId !== actionId) return;
    const nowIso = new Date(this.nowMs()).toISOString();
    const updated: PersistedKickoffRecord = {
      ...existing,
      ...(actionId && !existing.sendActionId ? { sendActionId: actionId } : {}),
      executionSettled: true,
      reconciledAt: nowIso,
    };
    this.db.transaction((raw) => {
      writeMetaJson(raw, `${META_KICKOFF_PREFIX}${runId}`, updated);
    });
  }

  private persistKickoffUncertain(runId: string, reason: string, actionId?: string): void {
    const existing = readMetaJson<PersistedKickoffRecord>(this.db.rawDb, `${META_KICKOFF_PREFIX}${runId}`);
    if (!existing) return;
    if (actionId && existing.sendActionId && existing.sendActionId !== actionId) return;
    if (existing.state === 'uncertain' && existing.executionSettled === false) return;
    const nowIso = new Date(this.nowMs()).toISOString();
    const updated: PersistedKickoffRecord = {
      ...existing,
      state: 'uncertain',
      ...(actionId && !existing.sendActionId ? { sendActionId: actionId } : {}),
      executionSettled: false,
      reconciledAt: nowIso,
      error: redactSecrets(reason).slice(0, 400),
    };
    this.db.transaction((raw) => {
      writeMetaJson(raw, `${META_KICKOFF_PREFIX}${runId}`, updated);
    });
  }

  private hasUnsettledKickoffOutbox(
    runId: string,
    states: readonly ('reserved' | 'submitting' | 'uncertain')[],
  ): boolean {
    if (states.length === 0) return false;
    const exactOp = `${KICKOFF_OPERATION_PREFIX}${runId}`;
    const attemptPrefix = `${KICKOFF_OPERATION_PREFIX}${runId}${KICKOFF_ATTEMPT_MARKER}`;
    const statePlaceholders = states.map(() => '?').join(', ');
    const row = this.db.rawDb
      .prepare(
        `SELECT 1 AS busy
         FROM outbox
         WHERE state IN (${statePlaceholders})
           AND (
             operation_id = ?
             OR substr(operation_id, 1, length(?)) = ?
           )
         LIMIT 1`,
      )
      .get(...states, exactOp, attemptPrefix, attemptPrefix) as { busy?: number } | undefined;
    return Boolean(row?.busy);
  }

  private probeAndUpdateKickoffSettlement(runId: string): {
    readonly record?: PersistedKickoffRecord;
    readonly active: boolean;
    readonly uncertain: boolean;
    readonly resolvedActionId?: string;
  } {
    const record = readMetaJson<PersistedKickoffRecord>(this.db.rawDb, `${META_KICKOFF_PREFIX}${runId}`);
    if (!record) {
      return { active: false, uncertain: false };
    }
    const managed = this.getManaged?.();
    const resolvedActionId = record.sendActionId?.trim() || managed?.sendActionId?.(record.idempotencyKey);

    if (record.state === 'submitting' || record.state === 'uncertain') {
      return {
        record,
        active: true,
        uncertain: true,
        ...(resolvedActionId ? { resolvedActionId } : {}),
      };
    }

    if (record.state === 'failed') {
      if (record.preSubmitRefusal === true || record.executionSettled === true || !resolvedActionId) {
        return { record, active: false, uncertain: false };
      }
      const outcome = safeActionOutcome(managed, resolvedActionId);
      if (isVerifiedTerminalOutcome(outcome, record.managedSessionId) && resourcesReleased(managed, record.managedSessionId)) {
        this.persistKickoffExecutionSettled(runId, resolvedActionId);
        return {
          record: { ...record, executionSettled: true },
          active: false,
          uncertain: false,
          resolvedActionId,
        };
      }
      if (isConfirmedActiveOutcome(outcome, record.managedSessionId)) {
        return { record, active: true, uncertain: false, resolvedActionId };
      }
      return { record, active: true, uncertain: true, resolvedActionId };
    }

    // state === 'committed'
    if (
      record.executionSettled === true
      || record.mode === 'notification_only'
      || record.mode === 'polling_only'
    ) {
      return {
        record,
        active: false,
        uncertain: false,
        ...(resolvedActionId ? { resolvedActionId } : {}),
      };
    }

    if (!resolvedActionId) {
      return { record, active: true, uncertain: true };
    }

    const outcome = safeActionOutcome(managed, resolvedActionId);
    if (isVerifiedTerminalOutcome(outcome, record.managedSessionId) && resourcesReleased(managed, record.managedSessionId)) {
      this.persistKickoffExecutionSettled(runId, resolvedActionId);
      const wakes = this.activeWakeTurns.get(runId);
      if (wakes) {
        const remaining = wakes.filter((w) => w.actionId !== resolvedActionId);
        if (remaining.length === 0) this.activeWakeTurns.delete(runId);
        else this.activeWakeTurns.set(runId, remaining);
      }
      return {
        record: { ...record, sendActionId: resolvedActionId, executionSettled: true },
        active: false,
        uncertain: false,
        resolvedActionId,
      };
    }
    if (isConfirmedActiveOutcome(outcome, record.managedSessionId)) {
      return { record, active: true, uncertain: false, resolvedActionId };
    }
    return { record, active: true, uncertain: true, resolvedActionId };
  }

  private pruneWakeTurnList(runId: string, wakes: ActiveWakeTurn[], managed: ManagedWakeTarget): ActiveWakeTurn[] {
    const remaining: ActiveWakeTurn[] = [];
    for (const w of wakes) {
      const outcome = safeActionOutcome(managed, w.actionId);
      const isKickoff = w.messageId.startsWith(KICKOFF_OPERATION_PREFIX);
      if (isVerifiedTerminalOutcome(outcome, w.managedSessionId) && resourcesReleased(managed, w.managedSessionId)) {
        if (isKickoff) {
          this.persistKickoffExecutionSettled(runId, w.actionId);
        } else this.forgetWake(w);
        continue;
      }
      // Result publication precedes process cleanup. Keep listening across that
      // boundary instead of converting a normal closing kickoff to a lost turn.
      if (isVerifiedTerminalOutcome(outcome, w.managedSessionId)) {
        if (!isKickoff) this.saveWake(w, true);
        remaining.push(w);
        continue;
      }
      if (isUncertainOutcome(outcome) || outcome?.settled) {
        if (isKickoff) {
          this.persistKickoffUncertain(
            runId,
            outcome?.action.error ?? 'Kickoff turn ended with uncertain outcome.',
            w.actionId,
          );
          continue;
        }
        // Keep non-kickoff uncertain wake turns visible until resolved.
        this.saveWake(w, true);
        remaining.push(w);
        continue;
      }
      remaining.push(w);
    }
    return remaining;
  }

  private pruneSettledWakeTurns(runId?: string): void {
    const managed = this.getManaged?.();
    if (!managed || typeof managed.actionOutcome !== 'function') return;
    if (runId !== undefined) {
      const wakes = this.activeWakeTurns.get(runId);
      if (!wakes || wakes.length === 0) return;
      const remaining = this.pruneWakeTurnList(runId, wakes, managed);
      if (remaining.length === 0) {
        this.activeWakeTurns.delete(runId);
      } else {
        this.activeWakeTurns.set(runId, remaining);
      }
      return;
    }
    for (const [key, wakes] of [...this.activeWakeTurns.entries()]) {
      const remaining = this.pruneWakeTurnList(key, wakes, managed);
      if (remaining.length === 0) {
        this.activeWakeTurns.delete(key);
      } else {
        this.activeWakeTurns.set(key, remaining);
      }
    }
  }

  private nowMs(override?: number): number {
    return override ?? this.now().getTime();
  }

  private ensureManagedListener(): void {
    const managed = this.getManaged?.();
    if (!managed || managed === this.boundManagedRef) return;
    this.unlistenManaged?.();
    this.unlistenManaged = undefined;
    this.boundManagedRef = managed;
    if (typeof managed.onChange === 'function') {
      this.unlistenManaged = managed.onChange(() => {
        this.onManagedChange(managed);
      });
    }
  }

  close(): void {
    this.unlistenManaged?.();
    this.unlistenManaged = undefined;
    this.boundManagedRef = undefined;
  }

  recordWakeActionDispatched(info: {
    readonly runId?: string;
    readonly agentId: string;
    readonly managedSessionId: string;
    readonly actionId: string;
    readonly messageId: string;
  }): void {
    if (!info.runId) return;
    const run = this.runs.getRun(info.runId);
    if (!run || run.status === 'completed' || run.status === 'failed') return;
    if (this.isRunStopped(info.runId) || this.isAgentRemovedFromRun(info.runId, info.agentId)
      || this.isParticipantStopping(info.runId, info.agentId)) return;
    if (!info.messageId.startsWith(KICKOFF_OPERATION_PREFIX)) this.saveWake({ ...info, runId: info.runId }, false);
    this.ensureManagedListener();
    const list = this.activeWakeTurns.get(info.runId) ?? [];
    if (!list.some((w) => w.actionId === info.actionId)) {
      list.push({
        runId: info.runId,
        agentId: info.agentId,
        managedSessionId: info.managedSessionId,
        actionId: info.actionId,
        messageId: info.messageId,
      });
    }
    this.activeWakeTurns.set(info.runId, list);
  }

  reserveKickoffCustody(runId: string): void {
    this.adjustPendingCount(this.pendingKickoffReservations, runId, 1);
  }

  releaseKickoffCustody(runId: string): void {
    this.adjustPendingCount(this.pendingKickoffReservations, runId, -1);
  }

  isWorkerDispatchAction(actionId: string): boolean {
    const trimmed = actionId.trim();
    if (!trimmed) return false;
    for (const turn of this.activeDispatches.values()) {
      if (turn.actionId === trimmed) {
        return true;
      }
    }
    const exactMeta = readMetaJson<{
      readonly dispatchId?: string;
      readonly sendActionId?: string;
      readonly actionId?: string;
    }>(this.db.rawDb, `${META_DISPATCH_ACTION_PREFIX}${trimmed}`);
    if (
      exactMeta
      && (exactMeta.sendActionId === trimmed || exactMeta.actionId === trimmed || Boolean(exactMeta.dispatchId))
    ) {
      return true;
    }
    const dispatchMetaRows = this.db.rawDb
      .prepare("SELECT value FROM metadata WHERE key LIKE 'orch_v2:dispatch_action:%'")
      .all() as Array<{ value: string }>;
    for (const row of dispatchMetaRows) {
      try {
        const parsed = JSON.parse(row.value) as { readonly sendActionId?: string; readonly actionId?: string };
        if (parsed.sendActionId === trimmed || parsed.actionId === trimmed) {
          return true;
        }
      } catch {
        // Ignore malformed dispatch action metadata rows.
      }
    }
    const managed = this.getManaged?.();
    if (managed && typeof managed.sendActionId === 'function') {
      const dispatchRows = this.db.rawDb
        .prepare('SELECT id FROM dispatches')
        .all() as Array<{ id: string }>;
      for (const row of dispatchRows) {
        try {
          if (managed.sendActionId(`swarm-dispatch:${row.id}`) === trimmed) {
            return true;
          }
        } catch {
          // Ignore managed lookup errors while checking persisted dispatch action IDs.
        }
      }
    }
    return false;
  }

  getRunIdForWakeAction(actionId: string): string | undefined {
    const trimmed = actionId.trim();
    if (!trimmed) return undefined;
    for (const [runId, wakes] of this.activeWakeTurns.entries()) {
      if (wakes.some((w) => w.actionId === trimmed)) {
        return runId;
      }
    }
    const kickoffRows = this.db.rawDb
      .prepare("SELECT key, value FROM metadata WHERE key LIKE 'orch_v2:kickoff:%'")
      .all() as Array<{ key: string; value: string }>;
    for (const row of kickoffRows) {
      try {
        const parsed = JSON.parse(row.value) as PersistedKickoffRecord;
        if (parsed.sendActionId === trimmed) {
          return parsed.runId || row.key.slice(META_KICKOFF_PREFIX.length) || undefined;
        }
      } catch {
        // Ignore malformed kickoff metadata rows.
      }
    }
    return undefined;
  }

  // --- Durable run metadata: grant, team binding, stop fence, removed agents ---

  authorizeRunGrant(runId: string, input: RunGrantScopeInput, options: { readonly nowMs?: number } = {}): RunGrantScope {
    const run = this.runs.getRun(runId);
    if (!run) {
      throw new DispatchCoordinatorError('NOT_FOUND', `Run not found: ${runId}`);
    }
    if (run.status === 'cancelled' || run.status === 'completed' || run.status === 'failed' || this.isRunStopped(runId)) {
      throw new DispatchCoordinatorError('CONFLICT', `Cannot authorize grant for terminal or stopped run ${runId} (${run.status}).`);
    }
    const authorizedBy = input.authorizedBy.trim();
    if (!authorizedBy) {
      throw new DispatchCoordinatorError('INVALID_INPUT', 'authorizedBy must be non-empty.');
    }
    if (input.maxDispatches !== undefined && (!Number.isInteger(input.maxDispatches) || input.maxDispatches < 1)) {
      throw new DispatchCoordinatorError('INVALID_INPUT', 'maxDispatches must be a positive integer.');
    }
    if (input.maxAgents !== undefined && (!Number.isInteger(input.maxAgents) || input.maxAgents < 1)) {
      throw new DispatchCoordinatorError('INVALID_INPUT', 'maxAgents must be a positive integer.');
    }
    if (input.maxParallel !== undefined && (!Number.isInteger(input.maxParallel) || input.maxParallel < 1)) {
      throw new DispatchCoordinatorError('INVALID_INPUT', 'maxParallel must be a positive integer.');
    }
    if (input.maxWakes !== undefined && (!Number.isInteger(input.maxWakes) || input.maxWakes < 1)) {
      throw new DispatchCoordinatorError('INVALID_INPUT', 'maxWakes must be a positive integer.');
    }

    const nowMs = this.nowMs(options.nowMs);
    const nowIso = new Date(nowMs).toISOString();

    // The owner Q2 ruling (2026-12-08): EVERY newly issued or renewed RunGrant MUST specify a valid finite future expiresAt.
    if (typeof input.expiresAt !== 'string' || !input.expiresAt.trim()) {
      throw new DispatchCoordinatorError(
        'INVALID_INPUT',
        'expiresAt is required and must be a valid future ISO timestamp.',
      );
    }
    const parsedExpiresAt = parseFiniteGrantExpiryMs(input.expiresAt);
    if (parsedExpiresAt === undefined) {
      throw new DispatchCoordinatorError('INVALID_INPUT', 'expiresAt must be a valid ISO timestamp.');
    }
    if (parsedExpiresAt <= nowMs) {
      throw new DispatchCoordinatorError(
        'INVALID_INPUT',
        `expiresAt (${input.expiresAt.trim()}) must be strictly in the future.`,
      );
    }

    const normalizedAllowedRepos = input.allowedRepos !== undefined
      ? [...new Set(input.allowedRepos.map((r) => r.trim()).filter(Boolean))]
      : undefined;

    const attachAgentIds = input.attachAgentIds !== undefined
      ? [...new Set(input.attachAgentIds.map((id) => id.trim()).filter(Boolean))]
      : undefined;
    if (attachAgentIds && input.maxAgents !== undefined && attachAgentIds.length > input.maxAgents) {
      throw new DispatchCoordinatorError(
        'AUTHORITY_DENIED',
        `Cannot attach ${attachAgentIds.length} agents under maxAgents=${input.maxAgents} for run ${runId}.`,
      );
    }

    // Validate all explicitly attached existing agents BEFORE committing grant metadata (fail-closed).
    const preparedAttachments = attachAgentIds && attachAgentIds.length > 0
      ? this.prepareExistingAgentAttachments(
          runId,
          attachAgentIds,
          authorizedBy,
          input.attachWorktreePaths,
          nowMs,
          normalizedAllowedRepos,
        )
      : [];

    const grant: RunGrantScope = {
      runId,
      authorizedBy,
      authorizedAt: nowIso,
      ...(input.allowedAgentIds !== undefined
        ? { allowedAgentIds: [...new Set(input.allowedAgentIds.map((id) => toPersistentAgentId(id)))] }
        : {}),
      ...(preparedAttachments.length > 0
        ? { attachAgentIds: preparedAttachments.map((a) => a.binding.agentId) }
        : input.attachAgentIds !== undefined
          ? { attachAgentIds: [] }
          : {}),
      ...(input.attachWorktreePaths !== undefined ? { attachWorktreePaths: { ...input.attachWorktreePaths } } : {}),
      ...(input.allowScopedWorkers !== undefined ? { allowScopedWorkers: input.allowScopedWorkers } : {}),
      ...(input.allowedTaskIds !== undefined ? { allowedTaskIds: [...new Set(input.allowedTaskIds)] } : {}),
      ...(input.allowedTools !== undefined ? { allowedTools: [...new Set(input.allowedTools.map((t) => t.trim()).filter(Boolean))] } : {}),
      ...(normalizedAllowedRepos !== undefined ? { allowedRepos: normalizedAllowedRepos } : {}),
      ...(input.maxDispatches !== undefined ? { maxDispatches: input.maxDispatches } : {}),
      ...(input.maxAgents !== undefined ? { maxAgents: input.maxAgents } : {}),
      ...(input.maxParallel !== undefined ? { maxParallel: input.maxParallel } : {}),
      ...(input.maxWakes !== undefined ? { maxWakes: input.maxWakes } : {}),
      expiresAt: new Date(parsedExpiresAt).toISOString(),
      autoWakeCoordinator: input.autoWakeCoordinator !== false,
    };

    for (const attachment of preparedAttachments) {
      ensureExecutionSessionForManagedAgent(
        this.db,
        attachment.binding.agentId,
        attachment.session,
        () => new Date(nowMs),
        {
          runId,
          worktreePath: attachment.binding.worktreePath,
          contextScopeHash: attachment.binding.contextScopeHash,
        },
      );
    }

    this.db.transaction((raw) => {
      writeMetaJson(raw, `${META_GRANT_PREFIX}${runId}`, grant);
      if (preparedAttachments.length > 0) {
        const existingBindings = readMetaJson<RunAgentBinding[]>(raw, `${META_AGENTS_PREFIX}${runId}`) ?? [];
        const byAgent = new Map(existingBindings.map((b) => [b.agentId, b] as const));
        for (const attachment of preparedAttachments) {
          byAgent.set(attachment.binding.agentId, attachment.binding);
        }
        writeMetaJson(raw, `${META_AGENTS_PREFIX}${runId}`, [...byAgent.values()]);
      }
    });
    return grant;
  }

  revokeRunGrant(runId: string, options: { readonly nowMs?: number } = {}): RunGrantScope {
    const grant = this.getRunGrant(runId);
    if (!grant) {
      throw new DispatchCoordinatorError('NOT_FOUND', `Run grant not found for run: ${runId}`);
    }
    if (grant.revokedAt) return grant;
    const revoked: RunGrantScope = {
      ...grant,
      revokedAt: new Date(this.nowMs(options.nowMs)).toISOString(),
    };
    this.db.transaction((raw) => {
      writeMetaJson(raw, `${META_GRANT_PREFIX}${runId}`, revoked);
    });
    return revoked;
  }

  getRunGrant(runId: string): RunGrantScope | undefined {
    return readMetaJson<RunGrantScope>(this.db.rawDb, `${META_GRANT_PREFIX}${runId}`);
  }

  getRunMeta(runId: string): SwarmRunMeta | undefined {
    return readMetaJson<SwarmRunMeta>(this.db.rawDb, `${META_RUN_META_PREFIX}${runId}`);
  }

  setRunMeta(runId: string, patch: Partial<SwarmRunMeta>): SwarmRunMeta {
    const run = this.runs.getRun(runId);
    if (!run) {
      throw new DispatchCoordinatorError('NOT_FOUND', `Run not found: ${runId}`);
    }
    const existing = this.getRunMeta(runId);
    const merged: SwarmRunMeta = {
      origin: patch.origin ?? existing?.origin ?? 'agent',
      ...(existing?.reviewed || patch.reviewed ? { reviewed: existing?.reviewed ?? patch.reviewed } : {}),
      ...(patch.createdBy !== undefined ? { createdBy: redactSecrets(patch.createdBy).slice(0, 120) } : existing?.createdBy !== undefined ? { createdBy: existing.createdBy } : {}),
      ...(patch.objective !== undefined ? { objective: redactSecrets(patch.objective).slice(0, 1000) } : existing?.objective !== undefined ? { objective: existing.objective } : {}),
      ...(patch.baseBranch !== undefined ? { baseBranch: redactSecrets(patch.baseBranch).slice(0, 200) } : existing?.baseBranch !== undefined ? { baseBranch: existing.baseBranch } : {}),
      ...(patch.leadMode !== undefined ? { leadMode: patch.leadMode } : existing?.leadMode !== undefined ? { leadMode: existing.leadMode } : {}),
      ...(patch.leadLabel !== undefined ? { leadLabel: redactSecrets(patch.leadLabel).slice(0, 120) } : existing?.leadLabel !== undefined ? { leadLabel: existing.leadLabel } : {}),
      ...(patch.leadProvider !== undefined ? { leadProvider: patch.leadProvider } : existing?.leadProvider !== undefined ? { leadProvider: existing.leadProvider } : {}),
      ...(patch.leadUpdatedAt !== undefined ? { leadUpdatedAt: patch.leadUpdatedAt } : existing?.leadUpdatedAt !== undefined ? { leadUpdatedAt: existing.leadUpdatedAt } : {}),
      ...(patch.newAgentAccess === 'standard' || patch.newAgentAccess === 'restricted' ? { newAgentAccess: patch.newAgentAccess } : existing?.newAgentAccess !== undefined ? { newAgentAccess: existing.newAgentAccess } : {}),
    };
    this.db.transaction((raw) => {
      writeMetaJson(raw, `${META_RUN_META_PREFIX}${runId}`, merged);
    });
    return merged;
  }

  getRunUsageCounts(runId: string): { readonly dispatchesUsed: number; readonly wakesUsed: number } {
    const dispRow = this.db.rawDb
      .prepare('SELECT COUNT(*) AS count FROM dispatches WHERE run_id = ?')
      .get(runId) as { count: number };
    const wakeRow = this.db.rawDb
      .prepare("SELECT COUNT(*) AS count FROM mailbox WHERE run_id = ? AND kind IN ('worker_done', 'worker_failed')")
      .get(runId) as { count: number };
    return {
      dispatchesUsed: Number(dispRow.count),
      wakesUsed: Number(wakeRow.count),
    };
  }

  hasUncertainCustody(runId: string): boolean {
    if (this.uncertainParticipants(runId).length) return true;
    const recovery = this.runs.listDispatchesNeedingRecovery({ runId });
    if (recovery.some((item) => item.executionUncertain || item.resourceReleaseUnconfirmed)) {
      return true;
    }
    if (this.listUncertainItems(100).some((item) => item.runId === runId)) {
      return true;
    }
    if (this.hasUnsettledKickoffOutbox(runId, ['submitting', 'uncertain'])) {
      return true;
    }
    if (this.probeAndUpdateKickoffSettlement(runId).uncertain) {
      return true;
    }
    if (
      this.getPendingCount(this.pendingKickoffReservations, runId) > 0
      && (this.isRunStopped(runId) || this.runs.getRun(runId)?.status === 'cancelled')
    ) {
      return true;
    }
    return false;
  }

  /**
   * Assigns or reassigns the Lead Agent / Orchestrator for a run (`pending`, `paused`, or stopped/`cancelled`).
   * Fail-closed: MUST refuse `CONFLICT` while the run is actively `running`, while any agent has a live turn
   * in this run, or while any dispatch/outbox item for this run has unconfirmed/uncertain custody.
   */
  // Only the page-authorized owner route can replace a reviewed attached lead.
  // No work is sent and neither helper capacity nor another roster slot changes.
  previewLeadReplacement(runId: string, requested: string, trustedRepoAliases: readonly string[]) {
    const run = this.runs.getRun(runId), meta = this.getRunMeta(runId);
    const review = meta?.reviewed, previous = review?.roster[0]?.sessionId;
    if (!run || !meta || !review || !previous || !this.isAgentRemovedFromRun(runId, previous)
      || run.coordinatorAgentId || (run.status !== 'paused' && run.status !== 'pending')
      || this.isRunStopped(runId) || this.hasActiveOrUncertainCustody(runId)) {
      throw new DispatchCoordinatorError('CONFLICT', 'Pause the swarm and settle outstanding work before replacing its removed coordinator.');
    }
    const grant = this.assertRunGrantAllowsStart(runId);
    const resolved = resolvePersistentAgentId(requested, this.getManaged?.()?.list() ?? [], this.wakeNegotiator);
    if (!resolved.ok || this.isAgentRemovedFromRun(runId, requested) || this.isParticipantStopping(runId, requested)
      || this.listRunAgents(runId).some(b => b.managedSessionId === resolved.session.id)) {
      throw new DispatchCoordinatorError('CONFLICT', 'Choose an available agent outside the current team.');
    }
    const { session, canonicalAgentId } = resolved;
    if (session.execution !== 'idle' || this.isSessionActivelyOwnedByOtherRun(session.id, runId)
      || (grant.allowedAgentIds && !this.participantAliases(requested).some(id => grant.allowedAgentIds!.includes(id)))) {
      throw new DispatchCoordinatorError('AUTHORITY_DENIED', 'This agent is busy or outside the current grant.');
    }
    const { member, scope } = reviewedReplacement(session);
    const reviewed = { ...review, roster: [member, ...review.roster.slice(1)] };
    this.validateLiveSessionForRun(run, session, { allowedRepos: grant.allowedRepos, trustedRepoAliases, replacement: reviewed });
    const fingerprint = createHash('sha256').update(JSON.stringify([runId, previous, canonicalAgentId, session.cwd,
      session.configVersion, session.projectId, session.title, reviewed, grant])).digest('hex');
    return { scope, fingerprint, canonicalAgentId, session, reviewed, meta };
  }

  replaceReviewedLead(runId: string, agentId: string, fingerprint: string, trustedRepoAliases: readonly string[]): AssignRunLeadResult {
    const next = this.previewLeadReplacement(runId, agentId, trustedRepoAliases);
    if (fingerprint !== next.fingerprint) throw new DispatchCoordinatorError('CONFLICT', 'Coordinator or permissions changed. Review the replacement again.');
    const { session, canonicalAgentId, reviewed, meta } = next;
    syncManagedAgentsToRegistry({ db: this.db, wakeNegotiator: this.wakeNegotiator, sessions: [session] });
    const now = this.now().toISOString();
    this.db.transaction(raw => {
      const result = raw.prepare(`UPDATE runs SET coordinator_agent_id = ?, updated_at = ?
        WHERE id = ? AND coordinator_agent_id IS NULL AND status IN ('pending', 'paused')`).run(canonicalAgentId, now, runId);
      if (!result.changes) throw new DispatchCoordinatorError('CONFLICT', 'Coordinator changed. Review the replacement again.');
      writeMetaJson(raw, META_RUN_META_PREFIX + runId, { ...meta, reviewed, leadMode: 'existing',
        leadLabel: redactSecrets(session.title).slice(0, 120), leadProvider: session.provider, leadUpdatedAt: now });
    });
    return { run: this.runs.getRun(runId)!, leadAgentId: canonicalAgentId, leadMode: 'existing' };
  }

  async assignRunLead(runId: string, input: AssignRunLeadInput): Promise<AssignRunLeadResult> {
    const run = this.runs.getRun(runId);
    if (!run) {
      throw new DispatchCoordinatorError('NOT_FOUND', `Run not found: ${runId}`);
    }
    if (run.status === 'running') {
      throw new DispatchCoordinatorError(
        'CONFLICT',
        `Cannot assign or reassign Lead Agent while run ${runId} is actively running; pause or stop the run first.`,
      );
    }
    if (run.status === 'completed' || run.status === 'failed') {
      throw new DispatchCoordinatorError(
        'CONFLICT',
        `Cannot assign or reassign Lead Agent on terminal run ${runId} (${run.status}).`,
      );
    }
    const uncertainRecovery = this.runs
      .listDispatchesNeedingRecovery({ runId })
      .filter((item) => item.executionUncertain || item.resourceReleaseUnconfirmed || item.executionNotEnded);
    const uncertainCards = this.listUncertainItems(100).filter((item) => item.runId === runId);
    const runningAgents = this.listRunningAgentIds(runId);
    if (
      uncertainRecovery.length > 0
      || uncertainCards.length > 0
      || runningAgents.length > 0
      || this.hasActiveOrUncertainCustody(runId)
    ) {
      throw new DispatchCoordinatorError(
        'CONFLICT',
        `Cannot assign or reassign Lead Agent while run ${runId} has active execution or unconfirmed custody (stop_unconfirmed / executionUncertain / resourceReleaseUnconfirmed).`,
      );
    }

    const entryWallMs = this.now().getTime();
    const liveAuthNowMs = (): number => (
      input.nowMs !== undefined
        ? input.nowMs + Math.max(0, this.now().getTime() - entryWallMs)
        : this.now().getTime()
    );
    const nowMs = liveAuthNowMs();
    const nowIso = new Date(nowMs).toISOString();

    if (input.mode === 'existing') {
      const rawAgentId = input.agentId?.trim();
      if (!rawAgentId) {
        throw new DispatchCoordinatorError('INVALID_INPUT', 'agentId is required when assigning an existing Lead Agent.');
      }
      const sessions = this.getManaged?.()?.list() ?? [];
      const resolved = resolvePersistentAgentId(rawAgentId, sessions, this.wakeNegotiator);
      if (!resolved.ok && resolved.reason === 'ambiguous') {
        throw new DispatchCoordinatorError('CONFLICT', formatAmbiguousAgentIdError(rawAgentId, resolved.candidates));
      }

      const reviewed = this.getRunMeta(runId)?.reviewed;
      if (reviewed && (!resolved.ok || (reviewed.roster[0]?.sessionId !== resolved.session.id
        && this.getRunAgentBinding(runId, resolved.canonicalAgentId)?.reviewedSlot !== 0))) {
        throw new DispatchCoordinatorError('AUTHORITY_DENIED', 'The coordinator differs from the reviewed team.');
      }

      let canonicalId: string;
      let leadLabel: string | undefined;
      let leadProvider: AllowedBackend | undefined;

      if (resolved.ok) {
        const session = resolved.session;
        if (session.provider === 'cursor') {
          throw new DispatchCoordinatorError('FORBIDDEN', 'Retired provider cursor is not permitted.');
        }
        if (session.archivedAt) {
          throw new DispatchCoordinatorError('UNAVAILABLE', `Target existing managed session for ${rawAgentId} is unavailable or archived.`);
        }
        canonicalId = resolved.canonicalAgentId;
        const existingGrant = this.getRunGrant(runId);
        const existingLeadBinding = this.getRunAgentBinding(runId, canonicalId);
        this.validateLiveSessionForRun(run, session, {
          ...(existingGrant ? { allowedRepos: existingGrant.allowedRepos } : {}),
          ...(existingLeadBinding ? { expectedBinding: existingLeadBinding } : {}),
          ...(input.worktreePath !== undefined ? { explicitWorktree: input.worktreePath } : {}),
          ...(input.trustedRepoAliases !== undefined ? { trustedRepoAliases: input.trustedRepoAliases } : {}),
        });
        leadLabel = redactSecrets(session.title).slice(0, 120);
        leadProvider = session.provider as AllowedBackend;
        syncManagedAgentsToRegistry({
          db: this.db,
          wakeNegotiator: this.wakeNegotiator,
          sessions: [session],
          now: () => new Date(nowMs),
        });
      } else {
        const candidateId = toPersistentAgentId(rawAgentId);
        const row = this.db.rawDb
          .prepare('SELECT id, display_name, default_backend FROM agents WHERE id = ?')
          .get(candidateId) as { id: string; display_name: string; default_backend: string } | undefined;
        if (!row) {
          throw new DispatchCoordinatorError('NOT_FOUND', `Target Lead Agent ${rawAgentId} was not found.`);
        }
        if (row.default_backend === 'cursor') {
          throw new DispatchCoordinatorError('FORBIDDEN', 'Retired provider cursor is not permitted.');
        }
        canonicalId = row.id;
        leadLabel = redactSecrets(row.display_name).slice(0, 120);
        leadProvider = row.default_backend as AllowedBackend;
      }

      if (this.isAgentRemovedFromRun(runId, canonicalId)) {
        throw new DispatchCoordinatorError('CONFLICT', `Agent ${canonicalId} was removed from run ${runId} and cannot be assigned as Lead.`);
      }

      const updatedRun = this.runs.setRunCoordinator(runId, canonicalId, { nowMs });
      this.setRunMeta(runId, {
        leadMode: 'existing',
        ...(leadLabel ? { leadLabel } : {}),
        ...(leadProvider ? { leadProvider } : {}),
        leadUpdatedAt: nowIso,
      });
      return {
        run: updatedRun,
        leadAgentId: canonicalId,
        leadMode: 'existing',
      };
    }

    // mode === 'scoped': provision a fresh run-scoped Lead Agent with its own isolated worktree.
    if (input.provider === ('cursor' as unknown)) {
      throw new DispatchCoordinatorError('FORBIDDEN', 'Retired provider cursor is not permitted.');
    }
    const existingGrant = this.getRunGrant(runId);
    if (existingGrant) {
      this.assertRunGrantAllowsAction(runId, {
        allowedToolCandidates: ['assign_lead', 'provision_worker', 'dispatch_task'],
        ...(input.repoKey !== undefined ? { repoKey: input.repoKey } : {}),
        ...(input.worktreePath !== undefined ? { worktreePath: input.worktreePath } : {}),
        ...(input.trustedRepoAliases !== undefined ? { trustedRepoAliases: input.trustedRepoAliases } : {}),
        nowMs,
      });
      if (existingGrant.allowScopedWorkers === false) {
        throw new DispatchCoordinatorError('AUTHORITY_DENIED', `Run grant for ${runId} disables new scoped agent provisioning.`);
      }
      if (existingGrant.allowedAgentIds !== undefined && existingGrant.allowedAgentIds.length === 0) {
        throw new DispatchCoordinatorError(
          'AUTHORITY_DENIED',
          `Run grant for ${runId} has an empty allowedAgentIds scope; refusing scoped Lead provisioning.`,
        );
      }
    }
    const existingBindings = this.listRunAgents(runId);
    const pendingAgents = this.getPendingCount(this.pendingAgentReservations, runId);
    if (existingGrant?.maxAgents !== undefined && existingBindings.length + pendingAgents >= existingGrant.maxAgents) {
      throw new DispatchCoordinatorError(
        'AUTHORITY_DENIED',
        `Run ${runId} reached its authorized distinct agent limit (${existingGrant.maxAgents}); new owner authorization is required.`,
      );
    }
    if (!this.provisionScopedWorkerFn) {
      throw new DispatchCoordinatorError(
        'UNAVAILABLE',
        `Scoped Lead provisioner is unavailable for run ${runId}; assign an existing managed agent or configure provisionScopedWorker.`,
      );
    }

    const selection = this.reviewedSelection(runId, input, true, existingBindings, pendingAgents);
    const preExistingSessionIds = new Set((this.getManaged?.()?.list() ?? []).map((s) => s.id));
    this.scopedProvisionSeq += 1;
    const seq = this.scopedProvisionSeq;
    const label = input.label?.trim() || `lead-${existingBindings.filter((b) => b.kind === 'scoped_worker').length + pendingAgents + 1}`;

    this.adjustPendingCount(this.pendingAgentReservations, runId, 1);
    let provisioned: Awaited<ReturnType<ScopedWorkerProvisioner>> | undefined;
    try {
      provisioned = await this.provisionScopedWorkerFn({
        runId,
        ...(selection ? { reviewedChoices: selection.choices } : {}),
        label,
        ...(run.projectId ? { projectId: run.projectId } : {}),
        ...(input.provider ? { provider: input.provider } : {}),
        role: 'coordinate',
        policy: 'workspace',
        ...(this.getRunMeta(runId)?.newAgentAccess ? { access: this.getRunMeta(runId)!.newAgentAccess } : {}),
        ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
        idempotencyKey: `swarm-lead:${runId}:${label}:${nowMs}:${seq}`,
      });

      const liveNowMs = liveAuthNowMs();
      const liveNowIso = new Date(liveNowMs).toISOString();
      const liveRun = this.runs.getRun(runId);
      if (!liveRun) {
        throw new DispatchCoordinatorError('NOT_FOUND', `Run not found: ${runId}`);
      }
      if (liveRun.status === 'running' || liveRun.status === 'completed' || liveRun.status === 'failed') {
        throw new DispatchCoordinatorError(
          'CONFLICT',
          `Cannot assign or reassign Lead Agent while run ${runId} is ${liveRun.status}.`,
        );
      }
      const liveUncertainRecovery = this.runs
        .listDispatchesNeedingRecovery({ runId })
        .filter((item) => item.executionUncertain || item.resourceReleaseUnconfirmed || item.executionNotEnded);
      const liveUncertainCards = this.listUncertainItems(100).filter((item) => item.runId === runId);
      const liveRunningAgents = this.listRunningAgentIds(runId);
      if (liveUncertainRecovery.length > 0 || liveUncertainCards.length > 0 || liveRunningAgents.length > 0) {
        throw new DispatchCoordinatorError(
          'CONFLICT',
          `Cannot assign or reassign Lead Agent while run ${runId} has active execution or unconfirmed custody.`,
        );
      }

      const session = provisioned.session;
      if (!session || !session.id?.trim()) {
        throw new DispatchCoordinatorError('UNAVAILABLE', 'Scoped Lead provisioner returned an invalid managed session.');
      }
      if (session.provider === 'cursor') {
        throw new DispatchCoordinatorError('FORBIDDEN', 'Retired provider cursor is not permitted.');
      }
      if (session.archivedAt) {
        throw new DispatchCoordinatorError('UNAVAILABLE', `Provisioned scoped Lead ${session.id} is archived.`);
      }
      const canonicalId = toPersistentAgentId(session.id);
      const approved = selection?.choices.find(choice => withinReviewedPermissions(choice, session));
      if (selection && !approved) throw new DispatchCoordinatorError('AUTHORITY_DENIED', 'The provisioned agent differs from the reviewed Ground rules.');
      const liveBindings = this.listRunAgents(runId);
      const alreadyScopedToRun = liveBindings.find((b) => b.agentId === canonicalId && b.kind === 'scoped_worker');
      if (preExistingSessionIds.has(session.id) && !alreadyScopedToRun) {
        throw new DispatchCoordinatorError(
          'CONFLICT',
          `Scoped Lead provisioner returned pre-existing session ${session.id}; implicit reuse of existing agents is forbidden under R11a.`,
        );
      }
      if (this.isAgentRemovedFromRun(runId, canonicalId)) {
        throw new DispatchCoordinatorError('CONFLICT', `Agent ${canonicalId} was removed from run ${runId} and cannot be assigned as Lead.`);
      }
      const rawWorktreePath = provisioned.worktreePath?.trim();
      if (!rawWorktreePath) {
        throw new DispatchCoordinatorError('INVALID_INPUT', 'Provisioned scoped Lead must have an isolated worktreePath.');
      }
      const worktreePath = canonicalizeFilesystemPath(rawWorktreePath);
      if (session.cwd?.trim() && canonicalPathKey(session.cwd) !== canonicalPathKey(worktreePath)) {
        throw new DispatchCoordinatorError(
          'FORBIDDEN',
          `Provisioned scoped Lead session ${session.id} cwd "${session.cwd}" does not match reported worktreePath "${worktreePath}".`,
        );
      }

      const liveGrant = this.getRunGrant(runId);
      this.assertExecutionPathAllowed(liveRun, worktreePath, liveGrant?.allowedRepos);
      if (liveGrant) {
        this.assertRunGrantAllowsAction(runId, {
          allowedToolCandidates: ['assign_lead', 'provision_worker', 'dispatch_task'],
          ...(input.repoKey !== undefined ? { repoKey: input.repoKey } : {}),
          worktreePath,
          ...(input.trustedRepoAliases !== undefined ? { trustedRepoAliases: input.trustedRepoAliases } : {}),
          nowMs: liveNowMs,
        });
        if (liveGrant.allowScopedWorkers === false) {
          throw new DispatchCoordinatorError('AUTHORITY_DENIED', `Run grant for ${runId} disables new scoped agent provisioning.`);
        }
        if (liveGrant.allowedAgentIds !== undefined && liveGrant.allowedAgentIds.length === 0) {
          throw new DispatchCoordinatorError(
            'AUTHORITY_DENIED',
            `Run grant for ${runId} has an empty allowedAgentIds scope; refusing scoped Lead provisioning.`,
          );
        }
        if (liveGrant.maxAgents !== undefined && !alreadyScopedToRun && liveBindings.length >= liveGrant.maxAgents) {
          throw new DispatchCoordinatorError(
            'AUTHORITY_DENIED',
            `Run ${runId} reached its authorized distinct agent limit (${liveGrant.maxAgents}); new owner authorization is required.`,
          );
        }
      }

      this.assertWorktreeNotColliding(runId, canonicalId, worktreePath);

      syncManagedAgentsToRegistry({
        db: this.db,
        wakeNegotiator: this.wakeNegotiator,
        sessions: [session],
        now: () => new Date(liveNowMs),
      });

      const contextScopeHash = computeRunContextScopeHash(runId, canonicalId, worktreePath);
      ensureExecutionSessionForManagedAgent(
        this.db,
        canonicalId,
        session,
        () => new Date(liveNowMs),
        { runId, worktreePath, contextScopeHash },
      );

      const binding: RunAgentBinding = {
        runId,
        agentId: canonicalId,
        managedSessionId: session.id,
        kind: 'scoped_worker',
        ...(selection?.slot !== undefined ? { reviewedSlot: selection.slot } : approved ? { reviewedHelper: approved } : {}),
        worktreePath,
        ...(provisioned.branch ? { branch: provisioned.branch } : {}),
        contextScopeHash,
        attachedAt: liveNowIso,
      };

      this.db.transaction((raw) => {
        const current = readMetaJson<RunAgentBinding[]>(raw, `${META_AGENTS_PREFIX}${runId}`) ?? [];
        const next = current.filter((b) => b.agentId !== canonicalId);
        next.push(binding);
        writeMetaJson(raw, `${META_AGENTS_PREFIX}${runId}`, next);
      });

      const updatedRun = this.runs.setRunCoordinator(runId, canonicalId, { nowMs: liveNowMs });
      this.setRunMeta(runId, {
        leadMode: 'scoped',
        leadLabel: redactSecrets(session.title).slice(0, 120),
        leadProvider: session.provider as AllowedBackend,
        leadUpdatedAt: liveNowIso,
      });
      return {
        run: updatedRun,
        leadAgentId: canonicalId,
        leadMode: 'scoped',
        binding,
      };
    } catch (err) {
      if (provisioned) {
        await invokeProvisionCleanupBestEffort(provisioned);
      }
      throw err;
    } finally {
      this.adjustPendingCount(this.pendingAgentReservations, runId, -1);
    }
  }

  /**
   * Fail-closed run-grant check for run start/resume (the owner Q2 finite-grant ruling, 2026-12-08).
   * Persisted/legacy grants with missing, unparseable, or expired `expiresAt` MUST fail closed.
   */
  assertRunGrantAllowsStart(runId: string, nowMs?: number): RunGrantScope {
    const grant = this.getRunGrant(runId);
    if (!grant) {
      throw new DispatchCoordinatorError(
        'AUTHORITY_DENIED',
        `Run ${runId} has no authorized run grant; owner run-grant authorization is required before starting a run.`,
      );
    }
    if (grant.revokedAt) {
      throw new DispatchCoordinatorError('AUTHORITY_DENIED', `Run grant for ${runId} has been revoked.`);
    }
    const effectiveNowMs = this.nowMs(nowMs);
    const expiresAtMs = parseFiniteGrantExpiryMs(grant.expiresAt);
    if (expiresAtMs === undefined) {
      throw new DispatchCoordinatorError(
        'AUTHORITY_DENIED',
        `Run grant for ${runId} has no valid finite expiresAt (legacy or indefinite grant); explicit owner renewal is required.`,
      );
    }
    if (effectiveNowMs >= expiresAtMs) {
      throw new DispatchCoordinatorError(
        'AUTHORITY_DENIED',
        `Run grant for ${runId} expired at ${grant.expiresAt}; explicit owner renewal is required.`,
      );
    }
    return grant;
  }

  private resolveRegisteredProject(projectId: string | undefined): ScopeProjectLike | undefined {
    const trimmed = projectId?.trim();
    if (!trimmed) return undefined;
    const projects = this.getProjectsFn?.() ?? [];
    if (projects.length === 0) return undefined;
    const contractId = toContractProjectId(trimmed);
    return projects.find(
      (p) => p.id === trimmed || toContractProjectId(p.id) === trimmed || toContractProjectId(p.id) === contractId,
    );
  }

  /**
   * Builds canonical aliases for ONE project/repository (never unions distinct projects).
   * Caller-supplied `fallbackAliases` are accepted ONLY when the project is not in the
   * registered project catalog (e.g. isolated unit tests without `getProjects`).
   */
  private resolveProjectAliases(projectId: string, fallbackAliases?: readonly string[]): string[] {
    const trimmed = projectId.trim();
    if (!trimmed) return [];
    const aliases = new Set<string>([trimmed, toContractProjectId(trimmed), `repo:${trimmed}`]);
    const matched = this.resolveRegisteredProject(trimmed);
    if (matched) {
      const idTrimmed = matched.id.trim();
      if (idTrimmed) {
        aliases.add(idTrimmed);
        aliases.add(toContractProjectId(idTrimmed));
        aliases.add(`repo:${idTrimmed}`);
      }
      if (matched.name?.trim()) {
        aliases.add(matched.name.trim());
      }
      if (matched.rootPath?.trim()) {
        const rawRoot = matched.rootPath.trim();
        aliases.add(rawRoot);
        aliases.add(canonicalizeFilesystemPath(rawRoot));
      }
    } else if (fallbackAliases) {
      for (const alias of fallbackAliases) {
        const cleaned = alias.trim();
        if (cleaned) aliases.add(cleaned);
      }
    }
    return [...aliases];
  }

  private sameProjectIdentity(projectIdA: string, projectIdB: string): boolean {
    const a = projectIdA.trim();
    const b = projectIdB.trim();
    if (!a || !b) return false;
    const regA = this.resolveRegisteredProject(a);
    const regB = this.resolveRegisteredProject(b);
    if (regA || regB) {
      return Boolean(regA && regB && regA.id === regB.id);
    }
    return a === b || toContractProjectId(a) === toContractProjectId(b);
  }

  private isPathAuthorizedForProjectRoot(canonicalExecPath: string, projectRoot: string, allowedProjectId?: string): boolean {
    const canonicalRoot = canonicalizeFilesystemPath(projectRoot);
    if (!canonicalRoot) return false;
    const containedInRoot = isPathEqualOrInside(canonicalExecPath, canonicalRoot);
    const verifiedWorktree = !containedInRoot && Boolean(this.isAgentWorktreeFn?.(canonicalExecPath, canonicalRoot));
    if (!containedInRoot && !verifiedWorktree) {
      return false;
    }
    // Reject paths whose canonical realpath escapes into another distinct registered project root.
    const projects = this.getProjectsFn?.() ?? [];
    for (const other of projects) {
      const otherRoot = other.rootPath?.trim();
      if (!otherRoot) continue;
      if (allowedProjectId && other.id === allowedProjectId) continue;
      const canonicalOtherRoot = canonicalizeFilesystemPath(otherRoot);
      if (!canonicalOtherRoot || canonicalPathKey(canonicalOtherRoot) === canonicalPathKey(canonicalRoot)) continue;
      if (isPathEqualOrInside(canonicalExecPath, canonicalOtherRoot) && !isPathEqualOrInside(canonicalOtherRoot, canonicalRoot)) {
        return false;
      }
    }
    return true;
  }

  private resolveAllowedPathRoots(allowedRepos: readonly string[]): Array<{ readonly rootPath: string; readonly projectId?: string }> {
    const roots: Array<{ readonly rootPath: string; readonly projectId?: string }> = [];
    const seenKeys = new Set<string>();
    const addRoot = (rawRoot: string, projectId?: string): void => {
      const canonical = canonicalizeFilesystemPath(rawRoot);
      const key = canonicalPathKey(canonical);
      if (!key || seenKeys.has(key)) return;
      seenKeys.add(key);
      roots.push({ rootPath: canonical, ...(projectId ? { projectId } : {}) });
    };
    for (const entry of allowedRepos) {
      if (isPathLikeRepoEntry(entry)) {
        addRoot(entry);
      }
    }
    for (const proj of this.getProjectsFn?.() ?? []) {
      if (!proj.rootPath?.trim()) continue;
      const projAliases = this.resolveProjectAliases(proj.id);
      if (matchesAllowedRepos(projAliases, allowedRepos)) {
        addRoot(proj.rootPath, proj.id);
      }
    }
    return roots;
  }

  private assertExecutionPathAllowed(
    run: OrchestrationRunRecord | undefined,
    execPath: string,
    allowedRepos: readonly string[] | undefined,
  ): void {
    const trimmed = execPath.trim();
    if (!trimmed) {
      throw new DispatchCoordinatorError(
        'AUTHORITY_DENIED',
        `Execution path is empty for run ${run?.id ?? '<unknown>'}.`,
      );
    }
    const canonicalExec = canonicalizeFilesystemPath(trimmed);
    const runIdLabel = run?.id ?? '<unknown>';

    // 1) Registered run project containment (enforced even when grant.allowedRepos is omitted, matching "Run project scope").
    const runProject = this.resolveRegisteredProject(run?.projectId);
    if (runProject?.rootPath?.trim()) {
      if (!this.isPathAuthorizedForProjectRoot(canonicalExec, runProject.rootPath, runProject.id)) {
        throw new DispatchCoordinatorError(
          'AUTHORITY_DENIED',
          `Execution path "${trimmed}" (canonical "${canonicalExec}") is outside registered project ${runProject.id} for run ${runIdLabel}.`,
        );
      }
    }

    // 2) Grant allowedRepos filesystem root containment (NEVER OR'd with run/project name aliases!).
    if (allowedRepos !== undefined) {
      if (allowedRepos.length === 0) {
        throw new DispatchCoordinatorError(
          'AUTHORITY_DENIED',
          `Run grant for ${runIdLabel} has an empty allowedRepos scope; refusing execution path.`,
        );
      }
      const allowedRoots = this.resolveAllowedPathRoots(allowedRepos);
      if (allowedRoots.length > 0) {
        const allowedByRoot = allowedRoots.some((entry) =>
          this.isPathAuthorizedForProjectRoot(canonicalExec, entry.rootPath, entry.projectId),
        );
        if (!allowedByRoot) {
          throw new DispatchCoordinatorError(
            'AUTHORITY_DENIED',
            `Execution path "${trimmed}" (canonical "${canonicalExec}") is outside the authorized repository paths for run ${runIdLabel}.`,
          );
        }
      }
      // Also refuse if canonicalExec lies inside any registered project whose own aliases are NOT authorized!
      for (const proj of this.getProjectsFn?.() ?? []) {
        if (!proj.rootPath?.trim()) continue;
        const inProj = isPathEqualOrInside(canonicalExec, proj.rootPath)
          || Boolean(this.isAgentWorktreeFn?.(canonicalExec, canonicalizeFilesystemPath(proj.rootPath)));
        if (inProj && !matchesAllowedRepos(this.resolveProjectAliases(proj.id), allowedRepos)) {
          throw new DispatchCoordinatorError(
            'AUTHORITY_DENIED',
            `Execution path "${trimmed}" resolves inside unauthorized registered project ${proj.id} for run ${runIdLabel}.`,
          );
        }
      }
    }
  }

  private reviewedSelection(
    runId: string, input: ProvisionScopedWorkerInput, lead: boolean, bindings: readonly RunAgentBinding[], pending: number,
  ): { slot?: number; choices: ReviewedMember[] } | undefined {
    const review = this.getRunMeta(runId)?.reviewed;
    if (!review) return undefined;
    const retired = readMetaJson<RetiredPositions>(this.db.rawDb, META_RETIRED_PREFIX + runId);
    const slot = lead ? 0 : review.roster.findIndex((p, i) => i > 0 && !retired?.slots.includes(i) && !p.sessionId && !bindings.some(b => b.reviewedSlot === i));
    // Initial roster requests are ordered by planStart. Never race two requests for one reviewed slot.
    if (slot >= 0 && (pending || bindings.some(b => b.reviewedSlot === slot))) {
      throw new DispatchCoordinatorError('CONFLICT', 'This reviewed team position is already in use.');
    }
    if (slot < 0 && bindings.filter(b => b.reviewedHelper).length + (retired?.helpers ?? 0) + pending >= review.maxExtra) {
      throw new DispatchCoordinatorError('AUTHORITY_DENIED', 'Ground rules do not allow another helper.');
    }
    const asked = lead ? 'coordinate' : input.role ?? (input.policy === 'review' ? 'review' : 'edit');
    const choices = (slot >= 0 ? review.roster.slice(slot, slot + 1) : review.helpers).filter(p =>
      !p.sessionId && (!input.provider || p.provider === input.provider)
      && roleItTakes(p.provider, p.config.access ?? 'restricted', asked) === p.config.role,
    ).map(p => input.network ? { ...p, config: { ...p.config, network: input.network } } : p);
    const allowed = choices.filter(p => {
      const limit = slot >= 0 ? review.roster[slot] : review.helpers.find(h => h.provider === p.provider && h.config.role === p.config.role);
      return limit && withinReviewedPermissions(limit, { id: '', provider: p.provider, config: p.config });
    });
    if (!allowed.length) throw new DispatchCoordinatorError('AUTHORITY_DENIED', 'This runtime, role or network choice is outside the reviewed Ground rules.');
    return { ...(slot >= 0 ? { slot } : {}), choices: allowed };
  }

  private initialMember(review: ReviewedPermissions, sessionId: string, binding?: RunAgentBinding): ReviewedMember | undefined {
    return binding?.reviewedSlot !== undefined ? review.roster[binding.reviewedSlot]
      : binding?.reviewedHelper ?? review.roster.find(p => p.sessionId === sessionId);
  }

  /** Only the owner configuration route calls this. Snapshot actual participants before saving, without
   * changing a run, another agent's permissions, the original roster, or the limits for future helpers. */
  approvalForOwnerEdit(session: ManagedSession, next: ManagedConfig): ManagedSession['swarmApproval'] {
    const participants = new Map<string, ReviewedMember>();
    const active = this.db.rawDb.prepare("SELECT id, coordinator_agent_id FROM runs WHERE status IN ('pending','running','paused')")
      .all() as Array<{ id: string; coordinator_agent_id: string | null }>;
    for (const { id, coordinator_agent_id: lead } of active) {
      const review = this.getRunMeta(id)?.reviewed;
      if (!review || this.isRunStopped(id)) continue;
      const binding = this.listRunAgents(id).find(b => b.managedSessionId === session.id);
      if (!binding && !(lead && review.roster[0]?.sessionId === session.id
        && listAgentIdAliases(session.id, this.getManaged?.()?.list() ?? [], this.wakeNegotiator).includes(lead))) continue;
      const member = this.initialMember(review, session.id, binding);
      if (member && !this.isAgentRemovedFromRun(id, session.id)) participants.set(id, member);
    }
    return participantApproval(session, next, participants);
  }

  private assertReviewedSession(runId: string, review: ReviewedPermissions, session: ManagedSessionLike, binding?: RunAgentBinding): void {
    const initial = this.initialMember(review, session.id, binding);
    const member = initial && approvedParticipant(runId, initial, session);
    if (!member || !withinReviewedPermissions(member, session)) {
      throw new DispatchCoordinatorError('AUTHORITY_DENIED', 'The agent no longer matches the reviewed Ground rules.');
    }
  }

  private assertReviewedTeam(run: OrchestrationRunRecord, review: ReviewedPermissions): void {
    const bindings = this.listRunAgents(run.id);
    const sessions = this.getManaged?.()?.list() ?? [];
    const byId = new Map(sessions.map(s => [s.id, s]));
    for (const binding of bindings) {
      const live = byId.get(binding.managedSessionId);
      if (!live || live.archivedAt) throw new DispatchCoordinatorError('CONFLICT', 'A reviewed teammate is unavailable.');
      this.assertReviewedSession(run.id, review, live, binding);
    }
    const lead = resolvePersistentAgentId(run.coordinatorAgentId!, sessions, this.wakeNegotiator);
    const first = review.roster[0];
    if (!first || !lead.ok || lead.session.archivedAt || (first.sessionId ? lead.session.id !== first.sessionId
      : !bindings.some(b => b.reviewedSlot === 0 && b.managedSessionId === lead.session.id))) {
      throw new DispatchCoordinatorError('CONFLICT', 'The coordinator differs from the reviewed team.');
    }
    this.assertReviewedSession(run.id, review, lead.session, bindings.find(b => b.managedSessionId === lead.session.id));
    const retired = readMetaJson<RetiredPositions>(this.db.rawDb, META_RETIRED_PREFIX + run.id);
    if (review.roster.some((p, i) => i > 0 && !retired?.slots.includes(i)
      && !(p.sessionId && this.isAgentRemovedFromRun(run.id, p.sessionId)) && !bindings.some(b =>
      p.sessionId ? b.managedSessionId === p.sessionId : b.reviewedSlot === i))) {
      throw new DispatchCoordinatorError('CONFLICT', 'The reviewed team is incomplete.');
    }
  }

  /**
   * Validates a live managed session's actual canonical `cwd`, optional caller `explicitWorktree`,
   * optional `expectedBinding` (stale-binding detection), `session.projectId`, and canonical
   * filesystem containment against the run's registered project and grant `allowedRepos`.
   * Returns the canonical `session.cwd`.
   */
  private validateLiveSessionForRun(
    run: OrchestrationRunRecord,
    session: ManagedSessionLike,
    options: {
      readonly allowedRepos?: readonly string[];
      readonly expectedBinding?: RunAgentBinding;
      readonly replacement?: ReviewedPermissions;
      readonly explicitWorktree?: string;
      readonly trustedRepoAliases?: readonly string[];
    } = {},
  ): string {
    if (session.provider === 'cursor') {
      throw new DispatchCoordinatorError('FORBIDDEN', 'Retired provider cursor is not permitted.');
    }
    if (session.archivedAt) {
      throw new DispatchCoordinatorError('UNAVAILABLE', `Managed session ${session.id} is archived or unavailable.`);
    }
    const review = options.replacement ?? this.getRunMeta(run.id)?.reviewed;
    if (review) this.assertReviewedSession(run.id, review, session, options.expectedBinding);
    const rawCwd = session.cwd?.trim();
    if (!rawCwd) {
      throw new DispatchCoordinatorError(
        'CONFLICT',
        `Managed session ${session.id} has no real working directory (cwd); refusing synthetic or unbound execution.`,
      );
    }
    const canonicalCwd = canonicalizeFilesystemPath(rawCwd);

    if (options.explicitWorktree !== undefined) {
      const trimmedExplicit = options.explicitWorktree.trim();
      if (!trimmedExplicit) {
        throw new DispatchCoordinatorError('INVALID_INPUT', 'worktreePath must be non-empty when provided.');
      }
      const canonicalExplicit = canonicalizeFilesystemPath(trimmedExplicit);
      if (canonicalPathKey(canonicalExplicit) !== canonicalPathKey(canonicalCwd)) {
        throw new DispatchCoordinatorError(
          'FORBIDDEN',
          `Requested worktreePath "${trimmedExplicit}" does not match managed session ${session.id}'s actual cwd "${canonicalCwd}".`,
        );
      }
    }

    if (options.expectedBinding) {
      const boundKey = canonicalPathKey(options.expectedBinding.worktreePath);
      const liveKey = canonicalPathKey(canonicalCwd);
      if (!boundKey || boundKey !== liveKey) {
        throw new DispatchCoordinatorError(
          'AUTHORITY_DENIED',
          `Managed session ${session.id} cwd changed from bound worktree "${options.expectedBinding.worktreePath}" to "${canonicalCwd}" (stale binding).`,
        );
      }
    }

    if (session.projectId?.trim()) {
      const matchesRunProject = Boolean(run.projectId?.trim() && this.sameProjectIdentity(session.projectId, run.projectId));
      if (run.projectId?.trim() && !matchesRunProject) {
        throw new DispatchCoordinatorError(
          'AUTHORITY_DENIED',
          `Managed session ${session.id} belongs to project ${session.projectId}, which does not match run ${run.id} project ${run.projectId}.`,
        );
      }
      if (options.allowedRepos !== undefined) {
        const sessionAliases = this.resolveProjectAliases(
          session.projectId,
          matchesRunProject ? options.trustedRepoAliases : undefined,
        );
        if (!matchesAllowedRepos(sessionAliases, options.allowedRepos)) {
          throw new DispatchCoordinatorError(
            'AUTHORITY_DENIED',
            `Managed session ${session.id} project ${session.projectId} is outside the authorized grant scope for run ${run.id}.`,
          );
        }
      }
    }

    this.assertExecutionPathAllowed(run, canonicalCwd, options.allowedRepos);
    return canonicalCwd;
  }

  /**
   * BB-1 / BB-3: Re-reads a live managed session from `managed.list()` (falling back to
   * `fallbackSession` only when no live `getManaged` provider is bound) and validates its actual
   * canonical `cwd`, `projectId`, `expectedBinding` (stale-binding detection), and canonical
   * filesystem containment against the run's project and grant `allowedRepos`.
   */
  validateLiveBoundSessionForRun(
    runId: string,
    agentId: string,
    managedSessionId: string,
    options: {
      readonly trustedRepoAliases?: readonly string[];
      readonly nowMs?: number;
      readonly fallbackSession?: ManagedSessionLike;
    } = {},
  ): string {
    const run = this.runs.getRun(runId);
    if (!run) {
      throw new DispatchCoordinatorError('NOT_FOUND', `Run not found: ${runId}`);
    }
    const grant = this.assertRunGrantAllowsStart(runId, options.nowMs);
    const managed = this.getManaged?.();
    const liveSession = managed
      ? managed.list().find((s) => s.id === managedSessionId)
      : options.fallbackSession;
    if (!liveSession) {
      throw new DispatchCoordinatorError(
        'UNAVAILABLE',
        `Target managed session ${managedSessionId} for ${agentId} is unavailable.`,
      );
    }
    const aliases = this.participantAliases(agentId);
    const expectedBinding = this.listRunAgents(runId).find(b => aliases.includes(b.agentId) || aliases.includes(b.managedSessionId));
    if (grant.allowedAgentIds && (!grant.allowedAgentIds.length
      || ((!expectedBinding || expectedBinding.kind === 'attached_existing') && !grant.allowedAgentIds.some(id => aliases.includes(id))))) {
      throw new DispatchCoordinatorError('AUTHORITY_DENIED', 'Participant is outside the current grant.');
    }
    if ((expectedBinding && expectedBinding.managedSessionId !== managedSessionId)
      || (!aliases.includes(managedSessionId) && !aliases.includes(toPersistentAgentId(managedSessionId)))) {
      throw new DispatchCoordinatorError('AUTHORITY_DENIED', 'The live session does not match the participant.');
    }
    if (this.isParticipantStopping(runId, agentId)) {
      throw new DispatchCoordinatorError('CONFLICT', 'Participant is being stopped or still has unconfirmed work.');
    }
    if (this.isAgentRemovedFromRun(runId, agentId) || this.isAgentRemovedFromRun(runId, managedSessionId)) {
      throw new DispatchCoordinatorError('CONFLICT', 'This participant was removed from the run.');
    }
    return this.validateLiveSessionForRun(run, liveSession, {
      ...(grant.allowedRepos !== undefined ? { allowedRepos: grant.allowedRepos } : {}),
      ...(expectedBinding ? { expectedBinding } : {}),
      ...(options.trustedRepoAliases !== undefined ? { trustedRepoAliases: options.trustedRepoAliases } : {}),
    });
  }

  /**
   * Validates distinct repository/project scopes INDEPENDENTLY (zero union/OR bypass across unrelated scopes):
   * - Run's project (`run.projectId`)
   * - Task's project (`task.projectId`, plus mismatch vs `run.projectId`)
   * - Caller-supplied `repoKey` (in addition to trusted scopes, never instead of them)
   * - Actual execution path (`worktreePath`, independently via canonical filesystem containment)
   */
  private assertRepoScopesAllowed(
    runId: string,
    run: OrchestrationRunRecord | undefined,
    grant: RunGrantScope,
    options: {
      readonly taskId?: string;
      readonly repoKey?: string;
      readonly worktreePath?: string;
      readonly trustedRepoAliases?: readonly string[];
    } = {},
  ): void {
    const task = options.taskId ? this.runs.getTask(options.taskId) : undefined;
    if (task?.projectId?.trim() && run?.projectId?.trim() && !this.sameProjectIdentity(task.projectId, run.projectId)) {
      throw new DispatchCoordinatorError(
        'AUTHORITY_DENIED',
        `Task ${task.id} belongs to project ${task.projectId}, which does not match run ${runId} project ${run.projectId}.`,
      );
    }

    if (grant.allowedRepos !== undefined) {
      if (grant.allowedRepos.length === 0) {
        throw new DispatchCoordinatorError(
          'AUTHORITY_DENIED',
          `Run grant for ${runId} has an empty allowedRepos scope; refusing action.`,
        );
      }

      let verifiedAtLeastOneTrustedProject = false;

      if (run?.projectId?.trim()) {
        const runAliases = this.resolveProjectAliases(run.projectId, options.trustedRepoAliases);
        if (!matchesAllowedRepos(runAliases, grant.allowedRepos)) {
          throw new DispatchCoordinatorError(
            'AUTHORITY_DENIED',
            `Repository ${run.projectId} is outside the authorized grant scope for run ${runId}.`,
          );
        }
        verifiedAtLeastOneTrustedProject = true;
      }

      if (task?.projectId?.trim()) {
        const taskMatchesRun = Boolean(run?.projectId?.trim() && this.sameProjectIdentity(task.projectId, run.projectId));
        const taskAliases = this.resolveProjectAliases(
          task.projectId,
          taskMatchesRun ? options.trustedRepoAliases : undefined,
        );
        if (!matchesAllowedRepos(taskAliases, grant.allowedRepos)) {
          throw new DispatchCoordinatorError(
            'AUTHORITY_DENIED',
            `Task repository ${task.projectId} is outside the authorized grant scope for run ${runId}.`,
          );
        }
        verifiedAtLeastOneTrustedProject = true;
      }

      if (!verifiedAtLeastOneTrustedProject) {
        const fallbackAliases = (options.trustedRepoAliases ?? []).map((a) => a.trim()).filter(Boolean);
        if (fallbackAliases.length === 0 || !matchesAllowedRepos(fallbackAliases, grant.allowedRepos)) {
          throw new DispatchCoordinatorError(
            'AUTHORITY_DENIED',
            `Repository <unresolved> is outside the authorized grant scope for run ${runId}.`,
          );
        }
      }

      if (options.repoKey !== undefined) {
        const normalizedRepo = options.repoKey.trim();
        const repoKeyCandidates = normalizedRepo
          ? (isPathLikeRepoEntry(normalizedRepo) ? [normalizedRepo] : this.resolveProjectAliases(normalizedRepo))
          : [];
        if (repoKeyCandidates.length === 0 || !matchesAllowedRepos(repoKeyCandidates, grant.allowedRepos)) {
          throw new DispatchCoordinatorError(
            'AUTHORITY_DENIED',
            `Repository ${normalizedRepo || '<empty>'} is outside the authorized grant scope for run ${runId}.`,
          );
        }
      }
    }

    if (options.worktreePath?.trim()) {
      this.assertExecutionPathAllowed(run, options.worktreePath, grant.allowedRepos);
    }
  }

  /**
   * Fail-closed run-grant scope check for tool and repository permissions (R11a / R11c / BB-3).
   * Whenever a `RunGrant` defines `allowedTools` or `allowedRepos`, EVERY distinct scope
   * (run project, task project, caller repoKey, and actual execution path) MUST independently
   * resolve and match — omitting caller hints or unioning unrelated aliases NEVER bypasses the grant!
   */
  assertRunGrantAllowsAction(
    runId: string,
    options: {
      readonly toolName?: string;
      readonly allowedToolCandidates?: readonly string[];
      readonly repoKey?: string;
      readonly taskId?: string;
      readonly worktreePath?: string;
      readonly trustedRepoAliases?: readonly string[];
      readonly nowMs?: number;
    } = {},
  ): RunGrantScope {
    const grant = this.assertRunGrantAllowsStart(runId, options.nowMs);
    const run = this.runs.getRun(runId);

    if (grant.allowedTools !== undefined) {
      if (grant.allowedTools.length === 0) {
        throw new DispatchCoordinatorError(
          'AUTHORITY_DENIED',
          `Run grant for ${runId} has an empty allowedTools scope; refusing action.`,
        );
      }
      const toolCandidates = options.toolName !== undefined
        ? [options.toolName.trim()].filter(Boolean)
        : (options.allowedToolCandidates ?? []).map((t) => t.trim()).filter(Boolean);
      if (toolCandidates.length === 0 || !toolCandidates.some((t) => grant.allowedTools!.includes(t))) {
        throw new DispatchCoordinatorError(
          'AUTHORITY_DENIED',
          `Tool ${toolCandidates.join('|') || '<unresolved>'} is outside the authorized grant scope for run ${runId}.`,
        );
      }
    }

    this.assertRepoScopesAllowed(runId, run, grant, options);
    return grant;
  }

  // --- R11a Agent Lifecycle: new scoped workers by default + explicit opt-in existing-agent attachment ---

  listRunAgents(runId: string): RunAgentBinding[] {
    return readMetaJson<RunAgentBinding[]>(this.db.rawDb, `${META_AGENTS_PREFIX}${runId}`) ?? [];
  }

  getRunAgentBinding(runId: string, agentId: string): RunAgentBinding | undefined {
    const bindings = this.listRunAgents(runId);
    if (bindings.length === 0) return undefined;
    const sessions = this.getManaged?.()?.list() ?? [];
    const aliases = new Set(listAgentIdAliases(agentId, sessions, this.wakeNegotiator));
    return bindings.find((b) => aliases.has(b.agentId) || aliases.has(b.managedSessionId));
  }

  private assertWorktreeNotColliding(
    runId: string,
    agentId: string,
    worktreePath: string,
    pendingKeys?: ReadonlyMap<string, string>,
  ): void {
    const candidateKey = canonicalPathKey(worktreePath);
    if (!candidateKey) {
      throw new DispatchCoordinatorError('INVALID_INPUT', 'Worker worktreePath must be non-empty.');
    }
    if (pendingKeys) {
      const pendingOwner = pendingKeys.get(candidateKey);
      if (pendingOwner && pendingOwner !== agentId) {
        throw new DispatchCoordinatorError(
          'CONFLICT',
          `Worktree boundary collision on "${worktreePath}" between ${pendingOwner} and ${agentId}.`,
        );
      }
    }

    const rows = this.db.rawDb
      .prepare("SELECT key, value FROM metadata WHERE key LIKE 'orch_v2:run_agents:%'")
      .all() as Array<{ key: string; value: string }>;

    for (const row of rows) {
      const otherRunId = row.key.slice(META_AGENTS_PREFIX.length);
      if (!otherRunId) continue;
      if (otherRunId !== runId) {
        const otherRun = this.runs.getRun(otherRunId);
        if (!otherRun || otherRun.status === 'cancelled' || otherRun.status === 'completed' || otherRun.status === 'failed' || this.isRunStopped(otherRunId)) {
          continue;
        }
      }
      let bindings: RunAgentBinding[];
      try {
        bindings = JSON.parse(row.value) as RunAgentBinding[];
      } catch {
        continue;
      }
      for (const existing of bindings) {
        if (otherRunId === runId && existing.agentId === agentId) continue;
        if (this.isAgentRemovedFromRun(otherRunId, existing.agentId)) continue;
        if (canonicalPathKey(existing.worktreePath) === candidateKey) {
          throw new DispatchCoordinatorError(
            'CONFLICT',
            `Worktree boundary collision: "${worktreePath}" is already held by ${existing.agentId} in run ${otherRunId}.`,
          );
        }
      }
    }
  }

  private prepareExistingAgentAttachments(
    runId: string,
    rawAgentIds: readonly string[],
    attachedBy: string,
    worktreePathsByAgentId: Readonly<Record<string, string>> | undefined,
    nowMs: number,
    overrideAllowedRepos?: readonly string[],
  ): Array<{ readonly binding: RunAgentBinding; readonly session: ManagedSessionLike }> {
    const managed = this.getManaged?.();
    if (!managed) {
      throw new DispatchCoordinatorError('UNAVAILABLE', 'Managed sessions target is unavailable for agent attachment.');
    }
    const run = this.runs.getRun(runId);
    if (!run) {
      throw new DispatchCoordinatorError('NOT_FOUND', `Run not found: ${runId}`);
    }
    const effectiveAllowedRepos = overrideAllowedRepos !== undefined
      ? overrideAllowedRepos
      : this.getRunGrant(runId)?.allowedRepos;
    const sessions = managed.list();
    const existingBindings = this.listRunAgents(runId);
    const pendingKeys = new Map<string, string>();
    const prepared: Array<{ readonly binding: RunAgentBinding; readonly session: ManagedSessionLike }> = [];
    const seenCanonical = new Set<string>();
    const nowIso = new Date(nowMs).toISOString();

    for (const rawId of rawAgentIds) {
      const resolved = resolvePersistentAgentId(rawId, sessions, this.wakeNegotiator);
      if (!resolved.ok) {
        if (resolved.reason === 'ambiguous') {
          throw new DispatchCoordinatorError('CONFLICT', formatAmbiguousAgentIdError(rawId, resolved.candidates));
        }
        throw new DispatchCoordinatorError('UNAVAILABLE', `Target existing managed session for ${rawId} is unavailable or archived.`);
      }
      const session = resolved.session;
      if (session.archivedAt) {
        throw new DispatchCoordinatorError('UNAVAILABLE', `Target existing managed session for ${rawId} is unavailable or archived.`);
      }
      if (session.provider === 'cursor') {
        throw new DispatchCoordinatorError('FORBIDDEN', 'Retired provider cursor is not permitted.');
      }

      const canonicalId = resolved.canonicalAgentId;
      if (seenCanonical.has(canonicalId)) continue;
      seenCanonical.add(canonicalId);

      if (this.isAgentRemovedFromRun(runId, canonicalId)) {
        throw new DispatchCoordinatorError('CONFLICT', `Agent ${canonicalId} was removed from run ${runId} and cannot be re-attached.`);
      }

      const explicitWorktree = worktreePathsByAgentId?.[rawId]?.trim()
        || worktreePathsByAgentId?.[canonicalId]?.trim()
        || worktreePathsByAgentId?.[session.id]?.trim();

      // BB-3: NEVER synthesize 'session-cwd:<id>' and NEVER trust caller-supplied explicitWorktree over
      // the managed session's actual canonical session.cwd; validate real project & repo containment!
      const canonicalCwd = this.validateLiveSessionForRun(run, session, {
        ...(effectiveAllowedRepos !== undefined ? { allowedRepos: effectiveAllowedRepos } : {}),
        ...(explicitWorktree !== undefined ? { explicitWorktree } : {}),
      });

      const priorBinding = existingBindings.find((b) => b.agentId === canonicalId);
      if (priorBinding) {
        if (canonicalPathKey(priorBinding.worktreePath) !== canonicalPathKey(canonicalCwd)) {
          throw new DispatchCoordinatorError(
            'CONFLICT',
            `Agent ${canonicalId} is already bound to run ${runId} with worktree "${priorBinding.worktreePath}", which differs from live session cwd "${canonicalCwd}".`,
          );
        }
        pendingKeys.set(canonicalPathKey(priorBinding.worktreePath), canonicalId);
        prepared.push({ binding: priorBinding, session });
        continue;
      }

      this.assertWorktreeNotColliding(runId, canonicalId, canonicalCwd, pendingKeys);
      pendingKeys.set(canonicalPathKey(canonicalCwd), canonicalId);

      const binding: RunAgentBinding = {
        runId,
        agentId: canonicalId,
        managedSessionId: session.id,
        kind: 'attached_existing',
        worktreePath: canonicalCwd,
        contextScopeHash: computeRunContextScopeHash(runId, canonicalId, canonicalCwd),
        attachedBy,
        attachedAt: nowIso,
        preservedIdentity: {
          title: session.title,
          provider: session.provider,
          ...(session.cwd !== undefined ? { cwd: session.cwd } : {}),
          ...(session.configVersion !== undefined ? { configVersion: session.configVersion } : {}),
        },
      };
      prepared.push({ binding, session });
    }

    return prepared;
  }

  /**
   * Explicitly attaches an existing managed agent to a run (R11a opt-in choice; never implicit reuse).
   * Enforces unambiguous ID resolution, retired-provider refusal, no-resurrection after removal,
   * independent worktree/context boundary, and zero mutation of the attached agent's prior identity/history.
   */
  attachExistingAgent(runId: string, input: AttachExistingAgentInput): RunAgentBinding {
    const run = this.runs.getRun(runId);
    if (!run) {
      throw new DispatchCoordinatorError('NOT_FOUND', `Run not found: ${runId}`);
    }
    if (run.status === 'cancelled' || run.status === 'completed' || run.status === 'failed' || this.isRunStopped(runId)) {
      throw new DispatchCoordinatorError('INVALID_TRANSITION', `Cannot attach agent to terminal or stopped run ${runId} (${run.status}).`);
    }
    const attachedBy = input.attachedBy.trim();
    if (!attachedBy) {
      throw new DispatchCoordinatorError('INVALID_INPUT', 'attachedBy must be non-empty.');
    }
    const rawAgentId = input.agentId.trim();
    if (!rawAgentId) {
      throw new DispatchCoordinatorError('INVALID_INPUT', 'agentId must be non-empty.');
    }

    const nowMs = this.nowMs(input.nowMs);
    const worktreeMap = input.worktreePath ? { [rawAgentId]: input.worktreePath } : undefined;
    const prepared = this.prepareExistingAgentAttachments(runId, [rawAgentId], attachedBy, worktreeMap, nowMs);
    const entry = prepared[0];
    if (!entry) {
      throw new DispatchCoordinatorError('UNAVAILABLE', `Unable to attach agent ${rawAgentId} to run ${runId}.`);
    }

    const grant = this.getRunGrant(runId);
    if (grant?.maxAgents !== undefined) {
      const existingBindings = this.listRunAgents(runId);
      const pendingAgents = this.getPendingCount(this.pendingAgentReservations, runId);
      const alreadyBound = existingBindings.some((b) => b.agentId === entry.binding.agentId);
      if (!alreadyBound && existingBindings.length + pendingAgents >= grant.maxAgents) {
        throw new DispatchCoordinatorError(
          'AUTHORITY_DENIED',
          `Run ${runId} reached its authorized distinct agent limit (${grant.maxAgents}); new owner authorization is required.`,
        );
      }
    }

    const bindingWithBranch: RunAgentBinding = input.branch
      ? { ...entry.binding, branch: input.branch }
      : entry.binding;

    ensureExecutionSessionForManagedAgent(
      this.db,
      bindingWithBranch.agentId,
      entry.session,
      () => new Date(nowMs),
      {
        runId,
        worktreePath: bindingWithBranch.worktreePath,
        contextScopeHash: bindingWithBranch.contextScopeHash,
      },
    );

    this.db.transaction((raw) => {
      const current = readMetaJson<RunAgentBinding[]>(raw, `${META_AGENTS_PREFIX}${runId}`) ?? [];
      const next = current.filter((b) => b.agentId !== bindingWithBranch.agentId);
      next.push(bindingWithBranch);
      writeMetaJson(raw, `${META_AGENTS_PREFIX}${runId}`, next);
    });

    return bindingWithBranch;
  }

  /**
   * Provisions a fresh run-scoped worker agent with an independent worktree/context boundary
   * (R11a default agent lifecycle). Reserves capacity synchronously before awaiting the provisioner,
   * revalidates live run/grant/scope/caps after await, and cleans up on post-await refusal.
   */
  async provisionScopedWorker(
    runId: string,
    input: ProvisionScopedWorkerInput = {},
  ): Promise<RunAgentBinding> {
    const provisioned = await this.provisionScopedWorkerInternal(runId, input);
    return provisioned.binding;
  }

  private async provisionScopedWorkerInternal(
    runId: string,
    input: ProvisionScopedWorkerInput & {
      readonly actionTool?: string;
      readonly requireRunning?: boolean;
      readonly liveNowMs?: () => number;
    } = {},
  ): Promise<{ readonly binding: RunAgentBinding; readonly cleanup: () => Promise<void> }> {
    const run = this.runs.getRun(runId);
    if (!run) {
      throw new DispatchCoordinatorError('NOT_FOUND', `Run not found: ${runId}`);
    }
    if (run.status === 'cancelled' || run.status === 'completed' || run.status === 'failed' || this.isRunStopped(runId)) {
      throw new DispatchCoordinatorError('INVALID_TRANSITION', `Cannot provision scoped worker for terminal or stopped run ${runId} (${run.status}).`);
    }
    if (input.requireRunning && run.status !== 'running') {
      throw new DispatchCoordinatorError('CONFLICT', `Run ${runId} is ${run.status}; start or resume it before provisioning.`);
    }

    const entryWallMs = this.now().getTime();
    const liveAuthNowMs = (): number => (
      input.liveNowMs
        ? input.liveNowMs()
        : input.nowMs !== undefined
          ? input.nowMs + Math.max(0, this.now().getTime() - entryWallMs)
          : this.now().getTime()
    );
    const nowMs = liveAuthNowMs();
    const derivedTool = input.actionTool?.trim() || 'provision_worker';
    const grant = this.assertRunGrantAllowsAction(runId, {
      toolName: derivedTool,
      ...(input.repoKey !== undefined ? { repoKey: input.repoKey } : {}),
      ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
      ...(input.worktreePath !== undefined ? { worktreePath: input.worktreePath } : {}),
      ...(input.trustedRepoAliases !== undefined ? { trustedRepoAliases: input.trustedRepoAliases } : {}),
      nowMs,
    });
    if (grant.allowScopedWorkers === false) {
      throw new DispatchCoordinatorError(
        'AUTHORITY_DENIED',
        `Run grant for ${runId} disables new scoped worker provisioning.`,
      );
    }
    if (grant.allowedAgentIds !== undefined && grant.allowedAgentIds.length === 0) {
      throw new DispatchCoordinatorError(
        'AUTHORITY_DENIED',
        `Run grant for ${runId} has an empty allowedAgentIds scope; refusing scoped worker provisioning.`,
      );
    }
    if (input.provider === ('cursor' as unknown)) {
      throw new DispatchCoordinatorError('FORBIDDEN', 'Retired provider cursor is not permitted.');
    }

    const existingBindings = this.listRunAgents(runId);
    const pendingAgents = this.getPendingCount(this.pendingAgentReservations, runId);
    if (grant.maxAgents !== undefined && existingBindings.length + pendingAgents >= grant.maxAgents) {
      throw new DispatchCoordinatorError(
        'AUTHORITY_DENIED',
        `Run ${runId} reached its authorized distinct agent limit (${grant.maxAgents}); new owner authorization is required.`,
      );
    }

    if (!this.provisionScopedWorkerFn) {
      throw new DispatchCoordinatorError(
        'UNAVAILABLE',
        `Scoped worker provisioner is unavailable for run ${runId}; attach an existing agent explicitly or configure provisionScopedWorker.`,
      );
    }

    const selection = this.reviewedSelection(runId, input, false, existingBindings, pendingAgents);
    const preExistingSessionIds = new Set((this.getManaged?.()?.list() ?? []).map((s) => s.id));
    this.scopedProvisionSeq += 1;
    const seq = this.scopedProvisionSeq;
    const workerIndex = existingBindings.filter((b) => b.kind === 'scoped_worker').length + pendingAgents + 1;
    const label = input.label?.trim() || (input.taskId ? `worker-${input.taskId}` : `worker-${workerIndex}`);
    // A used worker remains an explicit participant. Only a fully settled failed
    // attempt may advance the fresh-worker key, including after a restart.
    const prior = input.taskId ? this.runs.listDispatches({ taskId: input.taskId })
      .sort((a, b) => b.attempt - a.attempt)[0] : undefined;
    const retry = prior && (prior.resultState === 'failed' || prior.resultState === 'cancelled')
      && prior.executionState === 'execution_ended' && prior.resourceState === 'resources_released';
    const idempotencyKey = `swarm-worker:${runId}:${input.taskId ?? `${label}:${seq}`}${retry ? ':after:' + prior.id : ''}`;

    // Atomic synchronous agent-slot reservation BEFORE awaiting async provisioner!
    this.adjustPendingCount(this.pendingAgentReservations, runId, 1);
    let provisioned: Awaited<ReturnType<ScopedWorkerProvisioner>> | undefined;
    try {
      provisioned = await this.provisionScopedWorkerFn({
        runId,
        ...(selection ? { reviewedChoices: selection.choices } : {}),
        ...(input.taskId ? { taskId: input.taskId } : {}),
        label,
        ...(run.projectId ? { projectId: run.projectId } : {}),
        ...(input.provider ? { provider: input.provider } : {}),
        ...(input.role ? { role: input.role } : {}),
        ...(input.policy ? { policy: input.policy } : {}),
        ...(input.network ? { network: input.network } : {}),
        ...(this.getRunMeta(runId)?.newAgentAccess ? { access: this.getRunMeta(runId)!.newAgentAccess } : {}),
        ...(input.worktreePath ? { worktreePath: input.worktreePath } : {}),
        idempotencyKey,
      });

      const liveNowMs = liveAuthNowMs();
      const liveRun = this.runs.getRun(runId);
      if (!liveRun) {
        throw new DispatchCoordinatorError('NOT_FOUND', `Run not found: ${runId}`);
      }
      if (liveRun.status === 'cancelled' || liveRun.status === 'completed' || liveRun.status === 'failed' || this.isRunStopped(runId)) {
        throw new DispatchCoordinatorError('INVALID_TRANSITION', `Run ${runId} stopped or ended during scoped worker provisioning.`);
      }
      if (input.requireRunning && liveRun.status !== 'running') {
        throw new DispatchCoordinatorError('CONFLICT', `Run ${runId} is ${liveRun.status}; refusing worker admission after provision.`);
      }

      const session = provisioned.session;
      if (!session || !session.id?.trim()) {
        throw new DispatchCoordinatorError('UNAVAILABLE', 'Scoped worker provisioner returned an invalid managed session.');
      }
      if (session.provider === 'cursor') {
        throw new DispatchCoordinatorError('FORBIDDEN', 'Retired provider cursor is not permitted.');
      }
      if (session.archivedAt) {
        throw new DispatchCoordinatorError('UNAVAILABLE', `Provisioned scoped worker ${session.id} is archived.`);
      }

      const canonicalId = toPersistentAgentId(session.id);
      const approved = selection?.choices.find(choice => withinReviewedPermissions(choice, session));
      if (selection && !approved) throw new DispatchCoordinatorError('AUTHORITY_DENIED', 'The provisioned agent differs from the reviewed Ground rules.');
      const liveBindings = this.listRunAgents(runId);
      const alreadyScopedToRun = liveBindings.find((b) => b.agentId === canonicalId && b.kind === 'scoped_worker');
      if (preExistingSessionIds.has(session.id) && !alreadyScopedToRun) {
        throw new DispatchCoordinatorError(
          'CONFLICT',
          `Scoped worker provisioner returned pre-existing session ${session.id}; implicit reuse of existing agents is forbidden under R11a.`,
        );
      }
      if (this.isAgentRemovedFromRun(runId, canonicalId)) {
        throw new DispatchCoordinatorError('CONFLICT', `Agent ${canonicalId} was removed from run ${runId} and cannot be re-added.`);
      }

      const rawWorktreePath = provisioned.worktreePath?.trim();
      if (!rawWorktreePath) {
        throw new DispatchCoordinatorError('INVALID_INPUT', 'Provisioned scoped worker must have an isolated worktreePath.');
      }
      const worktreePath = canonicalizeFilesystemPath(rawWorktreePath);
      if (session.cwd?.trim() && canonicalPathKey(session.cwd) !== canonicalPathKey(worktreePath)) {
        throw new DispatchCoordinatorError(
          'FORBIDDEN',
          `Provisioned scoped worker session ${session.id} cwd "${session.cwd}" does not match reported worktreePath "${worktreePath}".`,
        );
      }

      // Post-await live RunGrant revalidation (revocation, expiry, scope narrowing, canonical path containment, and maxAgents cap)!
      const liveGrant = this.assertRunGrantAllowsAction(runId, {
        toolName: derivedTool,
        ...(input.repoKey !== undefined ? { repoKey: input.repoKey } : {}),
        ...(input.taskId !== undefined ? { taskId: input.taskId } : {}),
        worktreePath,
        ...(input.trustedRepoAliases !== undefined ? { trustedRepoAliases: input.trustedRepoAliases } : {}),
        nowMs: liveNowMs,
      });
      if (liveGrant.allowScopedWorkers === false) {
        throw new DispatchCoordinatorError(
          'AUTHORITY_DENIED',
          `Run grant for ${runId} disabled scoped worker provisioning during pending admission.`,
        );
      }
      if (liveGrant.allowedAgentIds !== undefined && liveGrant.allowedAgentIds.length === 0) {
        throw new DispatchCoordinatorError(
          'AUTHORITY_DENIED',
          `Run grant for ${runId} narrowed allowedAgentIds to empty during pending admission.`,
        );
      }
      if (liveGrant.maxAgents !== undefined && !alreadyScopedToRun && liveBindings.length >= liveGrant.maxAgents) {
        throw new DispatchCoordinatorError(
          'AUTHORITY_DENIED',
          `Run ${runId} reached its authorized distinct agent limit (${liveGrant.maxAgents}); new owner authorization is required.`,
        );
      }

      this.assertWorktreeNotColliding(runId, canonicalId, worktreePath);

      syncManagedAgentsToRegistry({
        db: this.db,
        wakeNegotiator: this.wakeNegotiator,
        sessions: [session],
        now: () => new Date(liveNowMs),
      });

      const contextScopeHash = computeRunContextScopeHash(runId, canonicalId, worktreePath);
      ensureExecutionSessionForManagedAgent(
        this.db,
        canonicalId,
        session,
        () => new Date(liveNowMs),
        { runId, worktreePath, contextScopeHash },
      );

      const binding: RunAgentBinding = {
        runId,
        agentId: canonicalId,
        managedSessionId: session.id,
        kind: 'scoped_worker',
        ...(selection?.slot !== undefined ? { reviewedSlot: selection.slot } : approved ? { reviewedHelper: approved } : {}),
        worktreePath,
        ...(provisioned.branch ? { branch: provisioned.branch } : {}),
        contextScopeHash,
        attachedAt: new Date(liveNowMs).toISOString(),
      };

      this.db.transaction((raw) => {
        const current = readMetaJson<RunAgentBinding[]>(raw, `${META_AGENTS_PREFIX}${runId}`) ?? [];
        const next = current.filter((b) => b.agentId !== canonicalId);
        next.push(binding);
        writeMetaJson(raw, `${META_AGENTS_PREFIX}${runId}`, next);
      });

      const provisionedRef = provisioned;
      return {
        binding,
        cleanup: async () => {
          this.db.transaction((raw) => {
            const current = readMetaJson<RunAgentBinding[]>(raw, `${META_AGENTS_PREFIX}${runId}`) ?? [];
            const filtered = current.filter((b) => b.agentId !== canonicalId);
            if (filtered.length !== current.length) {
              writeMetaJson(raw, `${META_AGENTS_PREFIX}${runId}`, filtered);
            }
          });
          await invokeProvisionCleanupBestEffort(provisionedRef);
        },
      };
    } catch (err) {
      if (provisioned) {
        await invokeProvisionCleanupBestEffort(provisioned);
      }
      throw err;
    } finally {
      this.adjustPendingCount(this.pendingAgentReservations, runId, -1);
    }
  }

  /**
   * Live RunGrant validator for queued, retried, or manual wakes (BB-3).
   * Returns `undefined` when permitted, or a concise refusal reason string suitable for `onlyIf`.
   */
  validateWakeGrant(runId: string, options: WakeGrantValidationOptions = {}): string | undefined {
    return this.validateWakeScope(runId, options, false);
  }

  private validateWakeScope(runId: string, options: WakeGrantValidationOptions, reserveOnly: boolean): string | undefined {
    const run = this.runs.getRun(runId);
    if (!run) {
      return `Run ${runId} not found.`;
    }
    if (this.isRunStopped(runId) || (run.status !== 'running' && !(reserveOnly && run.status === 'paused'))) {
      return `Run ${runId} is ${run.status} and cannot dispatch wakes.`;
    }
    if (options.recipientAgentId) {
      try {
        if (!reserveOnly && this.isParticipantStopping(runId, options.recipientAgentId)) return 'Recipient is being stopped.';
        if (this.isAgentRemovedFromRun(runId, options.recipientAgentId)) {
          return `Recipient agent ${options.recipientAgentId} was removed from run ${runId}.`;
        }
      } catch (err) {
        return err instanceof Error ? err.message : String(err);
      }
    }
    const grant = this.getRunGrant(runId);
    if (!grant) {
      return `Run ${runId} has no authorized run grant; refusing wake without owner grant.`;
    }
    if (grant.revokedAt) {
      return `Run grant for ${runId} has been revoked.`;
    }
    const effectiveNowMs = this.nowMs(options.nowMs);
    const expiresAtMs = parseFiniteGrantExpiryMs(grant.expiresAt);
    if (expiresAtMs === undefined) {
      return `Run grant for ${runId} has no valid finite expiresAt (legacy or indefinite grant); refusing wake until explicit owner renewal.`;
    }
    if (effectiveNowMs >= expiresAtMs) {
      return `Run grant for ${runId} expired at ${grant.expiresAt}; refusing wake.`;
    }

    const isCompletionWake = options.messageKind === undefined
      || options.messageKind === 'worker_done'
      || options.messageKind === 'worker_failed';
    if (isCompletionWake && grant.autoWakeCoordinator === false) {
      return `Run grant for ${runId} disables coordinator auto-wake.`;
    }
    if (isCompletionWake && grant.maxWakes !== undefined) {
      const wakeRow = this.db.rawDb
        .prepare("SELECT COUNT(*) AS count FROM mailbox WHERE run_id = ? AND kind IN ('worker_done', 'worker_failed')")
        .get(runId) as { count: number };
      const count = Number(wakeRow.count);
      const exceeded = options.includeCurrentMessageInCap === true
        ? count > grant.maxWakes
        : count >= grant.maxWakes;
      if (exceeded) {
        return `Run ${runId} reached its authorized wake limit (${grant.maxWakes}); new owner authorization is required.`;
      }
    }

    if (options.taskId && grant.allowedTaskIds !== undefined && !grant.allowedTaskIds.includes(options.taskId)) {
      return `Task ${options.taskId} is outside the authorized grant scope for run ${runId}.`;
    }

    if (grant.allowedTools !== undefined) {
      if (grant.allowedTools.length === 0) {
        return `Run grant for ${runId} has an empty allowedTools scope; refusing wake.`;
      }
      if (options.toolName !== undefined) {
        const trimmedTool = options.toolName.trim();
        if (!trimmedTool || !grant.allowedTools.includes(trimmedTool)) {
          return `Tool ${trimmedTool || '<empty>'} is outside the authorized grant scope for run ${runId}.`;
        }
      } else if (isCompletionWake) {
        const wakeTools = ['wake_coordinator', 'dispatch_task', 'check_updates'];
        if (!wakeTools.some((t) => grant.allowedTools!.includes(t))) {
          return `Wake action is outside the authorized grant tool scope for run ${runId}.`;
        }
      } else if (options.senderKind !== 'human') {
        const nonHumanTools = ['wake_coordinator', 'send_mailbox', 'dispatch_task', 'check_updates'];
        if (!nonHumanTools.some((t) => grant.allowedTools!.includes(t))) {
          return `Wake action is outside the authorized grant tool scope for run ${runId}.`;
        }
      }
    }

    try {
      this.assertRepoScopesAllowed(runId, run, grant, {
        ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
        ...(options.repoKey !== undefined ? { repoKey: options.repoKey } : {}),
        ...(options.trustedRepoAliases !== undefined ? { trustedRepoAliases: options.trustedRepoAliases } : {}),
      });
    } catch (err) {
      return err instanceof Error ? err.message : String(err);
    }

    // BB-3: Re-read live managed recipient session (when managed) and verify real canonical cwd / stale binding / repo scope!
    if (options.recipientAgentId) {
      const sessions = this.getManaged?.()?.list() ?? [];
      if (sessions.length > 0) {
        const resolved = resolvePersistentAgentId(options.recipientAgentId, sessions, this.wakeNegotiator);
        if (!resolved.ok && resolved.reason === 'ambiguous') {
          return formatAmbiguousAgentIdError(options.recipientAgentId, resolved.candidates);
        }
        if (resolved.ok) {
          const binding = this.getRunAgentBinding(runId, resolved.canonicalAgentId);
          try {
            this.validateLiveSessionForRun(run, resolved.session, {
              ...(grant.allowedRepos !== undefined ? { allowedRepos: grant.allowedRepos } : {}),
              ...(binding ? { expectedBinding: binding } : {}),
              ...(options.trustedRepoAliases !== undefined ? { trustedRepoAliases: options.trustedRepoAliases } : {}),
            });
          } catch (err) {
            return err instanceof Error ? err.message : String(err);
          }
        }
      }
    }
    return undefined;
  }

  canDispatchWake(runId: string, options: WakeGrantValidationOptions = {}): boolean {
    return this.validateWakeGrant(runId, options) === undefined;
  }

  /**
   * Fail-closed run-grant check for completion wakes (§8 Amendment 4 / Orion §19 / BB-3).
   * Throws `DispatchCoordinatorError('AUTHORITY_DENIED', ...)` when the run has no grant,
   * the grant is revoked, expired, or narrowed out of scope, coordinator auto-wake is disabled,
   * or `maxWakes` is exhausted.
   */
  assertRunGrantAllowsWake(runId: string, nowMsOrOptions?: number | WakeGrantValidationOptions): RunGrantScope {
    const opts: WakeGrantValidationOptions = typeof nowMsOrOptions === 'number'
      ? { nowMs: nowMsOrOptions, includeCurrentMessageInCap: false }
      : { includeCurrentMessageInCap: false, ...(nowMsOrOptions ?? {}) };
    const refusal = this.validateWakeGrant(runId, opts);
    if (refusal) {
      throw new DispatchCoordinatorError('AUTHORITY_DENIED', refusal);
    }
    return this.getRunGrant(runId)!;
  }

  private isSessionActivelyOwnedByOtherRun(sessionId: string, runId: string): boolean {
    this.pruneSettledWakeTurns();
    for (const turn of this.activeDispatches.values()) {
      if (turn.managedSessionId === sessionId && turn.runId !== runId) {
        return true;
      }
    }
    for (const [otherRunId, wakes] of this.activeWakeTurns.entries()) {
      if (otherRunId === runId) continue;
      if (wakes.some((w) => w.managedSessionId === sessionId)) {
        return true;
      }
    }
    if (this.storedWakes().some(w => w.runId !== runId && w.managedSessionId === sessionId)) return true;
    // A process restart drops the in-memory wake list. A different run can still
    // own this session through a durable kickoff or a mailbox submission.
    const rows = this.db.rawDb.prepare("SELECT key FROM metadata WHERE key GLOB 'orch_v2:kickoff:*'").all() as Array<{ key: string }>;
    for (const row of rows) {
      const other = row.key.slice(META_KICKOFF_PREFIX.length);
      if (other === runId) continue;
      const k = readMetaJson<PersistedKickoffRecord>(this.db.rawDb, row.key);
      if (k && (k.managedSessionId === sessionId || (!k.managedSessionId && this.participantAliases(k.leadAgentId).includes(sessionId)))
        && this.probeAndUpdateKickoffSettlement(other).active) return true;
    }
    const pending = this.db.rawDb.prepare(`SELECT m.recipient_agent_id AS id FROM mailbox m
      JOIN outbox o ON m.operation_id = o.operation_id WHERE m.run_id != ? AND o.state IN ('submitting', 'uncertain')`)
      .all(runId) as Array<{ id: string }>;
    if (pending.some(row => this.participantAliases(row.id).includes(sessionId))) return true;
    const execSessionId = toExecutionSessionId(sessionId);
    const sessions = this.getManaged?.()?.list() ?? [];
    const aliases = listAgentIdAliases(sessionId, sessions, this.wakeNegotiator);
    const agentClause = aliases.length > 0
      ? `OR agent_id IN (${aliases.map(() => '?').join(', ')})`
      : '';
    const otherRow = this.db.rawDb
      .prepare(
        `SELECT 1 AS busy FROM dispatches
         WHERE (execution_session_id = ? ${agentClause})
           AND (run_id IS NULL OR run_id != ?)
           AND (execution_state != 'execution_ended' OR resource_state != 'resources_released')
         LIMIT 1`,
      )
      .get(execSessionId, ...aliases, runId) as { busy?: number } | undefined;
    return Boolean(otherRow?.busy);
  }

  bindRunToTeam(runId: string, teamId: string): void {
    const run = this.runs.getRun(runId);
    if (!run) {
      throw new DispatchCoordinatorError('NOT_FOUND', `Run not found: ${runId}`);
    }
    const trimmedTeamId = teamId.trim();
    if (!trimmedTeamId) {
      throw new DispatchCoordinatorError('INVALID_INPUT', 'teamId must be non-empty.');
    }
    if (run.status === 'running') {
      this.assertAndAcquireTeamEngine(trimmedTeamId, runId);
    }
    this.db.transaction((raw) => {
      writeMetaJson(raw, `${META_TEAM_PREFIX}${runId}`, trimmedTeamId);
    });
  }

  getRunTeamId(runId: string): string | undefined {
    return readMetaJson<string>(this.db.rawDb, `${META_TEAM_PREFIX}${runId}`);
  }

  private assertAndAcquireTeamEngine(teamId: string, runId: string): void {
    if (!this.engineGuard) return;
    try {
      this.engineGuard.acquire(teamId, 'v2', runId, new Date(this.nowMs()).toISOString());
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new DispatchCoordinatorError('CONFLICT', msg);
    }
  }

  private assertTeamNotOwnedByLegacy(teamId: string | undefined, runId?: string): void {
    if (!teamId || !this.engineGuard) return;
    try {
      this.engineGuard.assertAvailable(teamId, 'v2', runId);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      throw new DispatchCoordinatorError('CONFLICT', msg);
    }
  }

  startRun(runId: string, options: { readonly nowMs?: number } = {}): OrchestrationRunRecord {
    const existing = this.runs.getRun(runId);
    if (!existing) {
      throw new DispatchCoordinatorError('NOT_FOUND', `Run not found: ${runId}`);
    }
    if (this.isRunStopped(runId) || existing.status === 'cancelled') {
      throw new DispatchCoordinatorError('INVALID_TRANSITION', `Stopped run ${runId} cannot be restarted.`);
    }
    // Orion Q2: mandatory scoped RunGrant enforced fail-closed on run start and resume.
    this.assertRunGrantAllowsStart(runId, options.nowMs);

    // BB-3: server-side required Lead Agent enforcement before starting (never rely on UI alone).
    if (!existing.coordinatorAgentId || this.isAgentRemovedFromRun(runId, existing.coordinatorAgentId)) {
      throw new DispatchCoordinatorError(
        'CONFLICT',
        `Run ${runId} has no assigned Lead Agent; assign a Lead Agent before starting.`,
      );
    }

    const teamId = this.getRunTeamId(runId);
    if (teamId) {
      this.assertTeamNotOwnedByLegacy(teamId, runId);
    }
    const reviewed = this.getRunMeta(runId)?.reviewed;
    if (reviewed) this.assertReviewedTeam(existing, reviewed);
    const next = existing.status === 'running'
      ? existing
      : this.runs.transitionRun(runId, 'running', { nowMs: options.nowMs });
    if (teamId) {
      this.assertAndAcquireTeamEngine(teamId, runId);
    }
    this.deliverCompletions(runId);
    return next;
  }

  pauseRun(runId: string, options: { readonly nowMs?: number } = {}): OrchestrationRunRecord {
    const existing = this.runs.getRun(runId);
    if (!existing) {
      throw new DispatchCoordinatorError('NOT_FOUND', `Run not found: ${runId}`);
    }
    if (this.isRunStopped(runId) || existing.status === 'cancelled' || existing.status === 'completed' || existing.status === 'failed') {
      throw new DispatchCoordinatorError('INVALID_TRANSITION', `Run ${runId} is ${existing.status} and cannot be paused.`);
    }
    if (existing.status === 'paused') return existing;
    return this.runs.transitionRun(runId, 'paused', { nowMs: options.nowMs });
  }

  resumeRun(runId: string, options: { readonly nowMs?: number } = {}): OrchestrationRunRecord {
    return this.startRun(runId, options);
  }

  /**
   * Returns true whenever `runId` still holds active, pending, or uncertain owned work
   * (in-flight turns, pending admission reservations, unsettled dispatches, live wake turns,
   * or submitting/uncertain outbox operations).
   */
  hasActiveOrUncertainCustody(runId: string): boolean {
    this.pruneSettledWakeTurns(runId);
    for (const turn of this.activeDispatches.values()) {
      if (turn.runId === runId) return true;
    }
    if (
      this.getPendingCount(this.pendingAgentReservations, runId) > 0
      || this.getPendingCount(this.pendingDispatchReservations, runId) > 0
      || this.getPendingCount(this.pendingParallelReservations, runId) > 0
      || this.getPendingCount(this.pendingKickoffReservations, runId) > 0
    ) {
      return true;
    }
    if ((this.activeWakeTurns.get(runId)?.length ?? 0) > 0 || this.storedWakes(runId).length > 0) {
      return true;
    }
    const unsettledDispatch = this.db.rawDb
      .prepare(
        `SELECT 1 AS busy FROM dispatches
         WHERE run_id = ?
           AND (
             result_state = 'pending'
             OR execution_state != 'execution_ended'
             OR resource_state != 'resources_released'
           )
         LIMIT 1`,
      )
      .get(runId) as { busy?: number } | undefined;
    if (unsettledDispatch?.busy) {
      return true;
    }
    if (this.hasUnsettledKickoffOutbox(runId, ['reserved', 'submitting', 'uncertain'])) {
      return true;
    }
    if (this.probeAndUpdateKickoffSettlement(runId).active) {
      return true;
    }
    const unsettledOutbox = this.db.rawDb
      .prepare(
        `SELECT 1 AS busy
         FROM outbox o
         WHERE (
           o.state IN ('submitting', 'uncertain')
           AND (
             o.operation_id IN (SELECT operation_id FROM dispatches WHERE run_id = ?)
             OR o.operation_id IN (SELECT operation_id FROM mailbox WHERE run_id = ? AND operation_id IS NOT NULL)
           )
         ) OR (
           o.state = 'reserved'
           AND o.operation_id IN (
             SELECT operation_id FROM mailbox
             WHERE run_id = ?
               AND status = 'pending'
               AND kind IN ('worker_done', 'worker_failed')
               AND operation_id IS NOT NULL
           )
         )
         LIMIT 1`,
      )
      .get(runId, runId, runId) as { busy?: number } | undefined;
    return Boolean(unsettledOutbox?.busy);
  }

  /**
   * Restores and reconciles persisted v2 team engine fences from SQLite runs/dispatches so a
   * restart NEVER drops a fence while v2 work is active or uncertain (`stop_unconfirmed`).
   */
  syncTeamEngineFences(nowMs?: number): void {
    const guard = this.engineGuard;
    if (!guard) return;
    guard.syncFromStore();
    const nowIso = new Date(this.nowMs(nowMs)).toISOString();

    const teamRows = this.db.rawDb
      .prepare("SELECT key, value FROM metadata WHERE key LIKE 'orch_v2:run_team:%'")
      .all() as Array<{ key: string; value: string }>;

    for (const row of teamRows) {
      const runId = row.key.slice(META_TEAM_PREFIX.length);
      if (!runId) continue;
      let teamId: string | undefined;
      try {
        const parsed: unknown = JSON.parse(row.value);
        if (typeof parsed === 'string' && parsed.trim()) teamId = parsed.trim();
      } catch {
        continue;
      }
      if (!teamId) continue;
      const run = this.runs.getRun(runId);
      const hasCustody = this.hasActiveOrUncertainCustody(runId);
      const isRunOpen = run !== undefined && (run.status === 'running' || run.status === 'paused');

      if (isRunOpen || hasCustody) {
        const isUnconfirmed = this.hasUncertainCustody(runId)
          || ((run?.status === 'cancelled' || this.isRunStopped(runId)) && hasCustody);
        const custodyState = isUnconfirmed ? 'stop_unconfirmed' : 'active';
        const reason = isUnconfirmed
          ? 'Persisted unconfirmed stop or uncertain custody restored on startup.'
          : undefined;
        guard.markCustodyState(teamId, 'v2', runId, custodyState, reason, nowIso);
      } else {
        const currentOwner = guard.ownerOf(teamId);
        if (currentOwner && currentOwner.engine === 'v2' && currentOwner.runId === runId) {
          guard.release(teamId, 'v2', runId);
        }
      }
    }
  }

  transitionRun(
    runId: string,
    targetStatus: OrchestrationRunRecord['status'],
    options: { readonly nowMs?: number } = {},
  ): OrchestrationRunRecord {
    if (targetStatus === 'running') {
      return this.startRun(runId, options);
    }
    if (targetStatus === 'completed' || targetStatus === 'failed' || targetStatus === 'cancelled') {
      if (this.hasActiveOrUncertainCustody(runId)) {
        throw new DispatchCoordinatorError(
          'CONFLICT',
          `ACTIVE_CUSTODY_PRESENT: Cannot transition run ${runId} to ${targetStatus} while active, pending, or uncertain dispatches or wakes remain.`,
        );
      }
    }
    const updated = this.runs.transitionRun(runId, targetStatus, options);
    if (targetStatus === 'completed' || targetStatus === 'failed' || targetStatus === 'cancelled') {
      this.engineGuard?.releaseRun('v2', runId);
    }
    return updated;
  }

  isRunStopped(runId: string): boolean {
    const meta = readMetaJson<{ stoppedAt: string }>(this.db.rawDb, `${META_STOPPED_PREFIX}${runId}`);
    if (meta) return true;
    const run = this.runs.getRun(runId);
    return run?.status === 'cancelled';
  }

  isRunStoppedOrPaused(runId: string): boolean {
    if (this.isRunStopped(runId)) return true;
    const run = this.runs.getRun(runId);
    if (!run) return true;
    return run.status !== 'running';
  }

  listRemovedAgents(runId: string): string[] {
    return readMetaJson<string[]>(this.db.rawDb, `${META_REMOVED_PREFIX}${runId}`) ?? [];
  }

  isAgentRemovedFromRun(runId: string, agentId: string): boolean {
    const removed = new Set(this.listRemovedAgents(runId));
    if (removed.size === 0) return false;
    const sessions = this.getManaged?.()?.list() ?? [];
    const aliases = listAgentIdAliases(agentId, sessions, this.wakeNegotiator);
    return aliases.some((alias) => removed.has(alias));
  }

  listRunningAgentIds(runId: string): string[] {
    const running = new Set<string>();
    for (const turn of this.activeDispatches.values()) {
      if (turn.runId === runId && this.runs.getDispatch(turn.dispatchId)?.executionState === 'running') running.add(turn.agentId);
    }
    for (const wake of this.activeWakeTurns.get(runId) ?? []) {
      if (!wake.unconfirmed) running.add(wake.agentId);
    }
    const dbRunning = this.db.rawDb
      .prepare("SELECT DISTINCT agent_id FROM dispatches WHERE run_id = ? AND execution_state = 'running' AND result_state = 'pending'")
      .all(runId) as Array<{ agent_id: string }>;
    for (const row of dbRunning) {
      running.add(row.agent_id);
    }
    return [...running];
  }

  ensureExecutionSession(agentId: string, session: ManagedSessionLike): string {
    return ensureExecutionSessionForManagedAgent(this.db, agentId, session, this.now);
  }

  // --- Requirement 1: Dispatch -> ordinary send path -> reactive settlement -> worker_done wake ---

  async dispatchTask(input: DispatchTaskInput): Promise<DispatchTaskResult> {
    const pauseReason = this.getPause?.()?.holding();
    if (pauseReason) {
      throw new DispatchCoordinatorError('CONFLICT', `Dispatch paused: ${redactSecrets(pauseReason).slice(0, 240)}`);
    }

    const run = this.runs.getRun(input.runId);
    if (!run) {
      throw new DispatchCoordinatorError('NOT_FOUND', `Run not found: ${input.runId}`);
    }
    if (this.isRunStopped(run.id) || run.status === 'cancelled' || run.status === 'completed' || run.status === 'failed') {
      throw new DispatchCoordinatorError('INVALID_TRANSITION', `Run ${run.id} is ${run.status} and cannot dispatch work.`);
    }
    if (run.status !== 'running') {
      throw new DispatchCoordinatorError('CONFLICT', `Run ${run.id} is ${run.status}; start or resume it before dispatching.`);
    }

    const teamId = this.getRunTeamId(run.id);
    if (teamId) {
      this.assertAndAcquireTeamEngine(teamId, run.id);
    }

    const task = this.runs.getTask(input.taskId);
    if (!task) {
      throw new DispatchCoordinatorError('NOT_FOUND', `Task not found: ${input.taskId}`);
    }
    if (task.runId !== run.id) {
      throw new DispatchCoordinatorError('INVALID_INPUT', `Task ${task.id} belongs to run ${task.runId}, not ${run.id}.`);
    }

    // Refuse blind retry when any prior dispatch for this task is uncertain or has unconfirmed resource release.
    const uncertainPrior = this.runs.listDispatchesNeedingRecovery({ taskId: task.id })
      .find((item) => item.executionUncertain || item.resourceReleaseUnconfirmed);
    if (uncertainPrior) {
      throw new DispatchCoordinatorError(
        'CONFLICT',
        `Task ${task.id} has an uncertain prior dispatch (${uncertainPrior.dispatch.id}); resolve it before dispatching again.`,
      );
    }

    const entryWallMs = this.now().getTime();
    const liveAuthNowMs = (): number => (
      input.nowMs !== undefined
        ? input.nowMs + Math.max(0, this.now().getTime() - entryWallMs)
        : this.now().getTime()
    );
    const nowMs = liveAuthNowMs();
    const derivedTool = input.toolName?.trim() || 'dispatch_task';

    // Enforce Orion Q2 + BB-3 mandatory scoped RunGrant with trusted tool & repo derivation (never bypassable by omitting hints).
    const grant = this.assertRunGrantAllowsAction(run.id, {
      toolName: derivedTool,
      ...(input.repoKey !== undefined ? { repoKey: input.repoKey } : {}),
      taskId: task.id,
      ...(input.trustedRepoAliases !== undefined ? { trustedRepoAliases: input.trustedRepoAliases } : {}),
      nowMs,
    });
    if (grant.allowedTaskIds !== undefined && !grant.allowedTaskIds.includes(task.id)) {
      throw new DispatchCoordinatorError(
        'AUTHORITY_DENIED',
        `Task ${task.id} is outside the authorized grant scope for run ${run.id}; new owner authorization is required.`,
      );
    }
    if (grant.maxDispatches !== undefined) {
      const countRow = this.db.rawDb
        .prepare('SELECT COUNT(*) AS count FROM dispatches WHERE run_id = ?')
        .get(run.id) as { count: number };
      const pendingDispatches = this.getPendingCount(this.pendingDispatchReservations, run.id);
      if (Number(countRow.count) + pendingDispatches >= grant.maxDispatches) {
        throw new DispatchCoordinatorError(
          'AUTHORITY_DENIED',
          `Run ${run.id} reached its authorized dispatch limit (${grant.maxDispatches}); new owner authorization is required.`,
        );
      }
    }
    if (grant.maxParallel !== undefined) {
      this.pruneSettledWakeTurns(run.id);
      const activeCount = this.listRunningAgentIds(run.id).length;
      const pendingParallel = this.getPendingCount(this.pendingParallelReservations, run.id);
      if (activeCount + pendingParallel >= grant.maxParallel) {
        throw new DispatchCoordinatorError(
          'CONFLICT',
          `Run ${run.id} is already at its parallel worker limit (${grant.maxParallel}).`,
        );
      }
    }

    const managed = this.getManaged?.();
    if (!managed) {
      throw new DispatchCoordinatorError('UNAVAILABLE', 'Managed sessions target is unavailable for dispatch.');
    }

    // Reserve dispatch & parallel slots synchronously BEFORE any async boundary (closes TOCTOU race!).
    this.adjustPendingCount(this.pendingDispatchReservations, run.id, 1);
    this.adjustPendingCount(this.pendingParallelReservations, run.id, 1);
    let dispatchReserved = true;
    let parallelReserved = true;
    let freshProvisionCleanup: (() => Promise<void>) | undefined;
    let freshReservation = false;

    try {
      // R11a Agent Lifecycle: runs provision new scoped workers by default; reusing an existing agent
      // requires an explicit opt-in attachment (attachAgentIds / attachExistingAgent), NEVER implicit reuse.
      const rawAgentId = input.agentId ?? task.assignedAgentId;
      let binding: RunAgentBinding;
      let session: ManagedSessionLike;
      let resolvedAgentId: string;

      if (!rawAgentId) {
        if (this.pendingFreshTasks.has(task.id) || this.runs.listDispatches({ taskId: task.id }).some(d =>
          d.resultState === 'pending' || d.executionState !== 'execution_ended' || d.resourceState !== 'resources_released')) {
          throw new DispatchCoordinatorError('CONFLICT', 'A fresh worker attempt for this task has not settled.');
        }
        this.pendingFreshTasks.add(task.id);
        freshReservation = true;
        const provisioned = await this.provisionScopedWorkerInternal(run.id, {
          taskId: task.id,
          ...input.workerSpec,
          actionTool: derivedTool,
          ...(input.repoKey !== undefined ? { repoKey: input.repoKey } : {}),
          ...(input.trustedRepoAliases !== undefined ? { trustedRepoAliases: input.trustedRepoAliases } : {}),
          requireRunning: true,
          ...(input.nowMs !== undefined ? { liveNowMs: liveAuthNowMs } : {}),
        });
        binding = provisioned.binding;
        freshProvisionCleanup = provisioned.cleanup;
        const updatedSessions = managed.list();
        const resolvedScoped = resolvePersistentAgentId(binding.agentId, updatedSessions, this.wakeNegotiator);
        if (!resolvedScoped.ok || resolvedScoped.session.archivedAt) {
          throw new DispatchCoordinatorError('UNAVAILABLE', `Provisioned scoped worker ${binding.agentId} is unavailable.`);
        }
        session = resolvedScoped.session;
        resolvedAgentId = binding.agentId;
      } else {
        const sessions = managed.list();
        const resolvedSession = resolvePersistentAgentId(rawAgentId, sessions, this.wakeNegotiator);
        if (!resolvedSession.ok) {
          if (resolvedSession.reason === 'ambiguous') {
            throw new DispatchCoordinatorError(
              'CONFLICT',
              formatAmbiguousAgentIdError(rawAgentId, resolvedSession.candidates),
            );
          }
          throw new DispatchCoordinatorError('UNAVAILABLE', `Target managed session for ${rawAgentId} is unavailable or archived.`);
        }
        session = resolvedSession.session;
        if (session.archivedAt) {
          throw new DispatchCoordinatorError('UNAVAILABLE', `Target managed session for ${rawAgentId} is unavailable or archived.`);
        }
        if (session.provider === 'cursor') {
          throw new DispatchCoordinatorError('FORBIDDEN', 'Retired provider cursor is not permitted.');
        }

        resolvedAgentId = resolvedSession.canonicalAgentId;
        if (this.isAgentRemovedFromRun(run.id, resolvedAgentId)) {
          throw new DispatchCoordinatorError('CONFLICT', `Agent ${resolvedAgentId} was removed from run ${run.id} and cannot be dispatched.`);
        }

        const existingBinding = this.getRunAgentBinding(run.id, resolvedAgentId);
        if (!existingBinding) {
          throw new DispatchCoordinatorError(
            'AUTHORITY_DENIED',
            `Agent ${resolvedAgentId} is not bound to run ${run.id}; R11a requires new scoped workers by default and explicit opt-in attachment (attachAgentIds / attachExistingAgent) instead of implicit reuse.`,
          );
        }
        binding = existingBinding;
        this.assertWorktreeNotColliding(run.id, binding.agentId, binding.worktreePath);
      }

      // Post-await live revalidation BEFORE committing dispatch or calling managed.send!
      const liveNowMs = liveAuthNowMs();
      const livePause = this.getPause?.()?.holding();
      if (livePause) {
        throw new DispatchCoordinatorError('CONFLICT', `Dispatch paused: ${redactSecrets(livePause).slice(0, 240)}`);
      }
      const liveRun = this.runs.getRun(run.id);
      if (!liveRun || this.isRunStopped(run.id) || liveRun.status === 'cancelled' || liveRun.status === 'completed' || liveRun.status === 'failed') {
        throw new DispatchCoordinatorError('INVALID_TRANSITION', `Run ${run.id} stopped or ended before dispatch admission.`);
      }
      if (liveRun.status !== 'running') {
        throw new DispatchCoordinatorError('CONFLICT', `Run ${run.id} is ${liveRun.status}; start or resume it before dispatching.`);
      }
      const liveTask = this.runs.getTask(task.id);
      if (!liveTask || liveTask.status === 'completed' || liveTask.status === 'failed' || liveTask.status === 'cancelled') {
        throw new DispatchCoordinatorError('INVALID_TRANSITION', `Task ${task.id} is no longer dispatchable.`);
      }
      if (this.isAgentRemovedFromRun(run.id, resolvedAgentId)) {
        throw new DispatchCoordinatorError('CONFLICT', `Agent ${resolvedAgentId} was removed from run ${run.id} and cannot be dispatched.`);
      }

      if (this.isParticipantStopping(run.id, resolvedAgentId)) {
        throw new DispatchCoordinatorError('CONFLICT', 'This participant is being stopped.');
      }
      const liveGrant = this.assertRunGrantAllowsAction(run.id, {
        toolName: derivedTool,
        ...(input.repoKey !== undefined ? { repoKey: input.repoKey } : {}),
        taskId: task.id,
        worktreePath: binding.worktreePath,
        ...(input.trustedRepoAliases !== undefined ? { trustedRepoAliases: input.trustedRepoAliases } : {}),
        nowMs: liveNowMs,
      });

      // BB-3: Re-read the live managed session from managed.list() and verify its current canonical cwd
      // still matches binding.worktreePath and stays inside authorized repo boundaries (catching stale bindings & symlink escapes)!
      const liveResolvedSession = resolvePersistentAgentId(resolvedAgentId, managed.list(), this.wakeNegotiator);
      if (!liveResolvedSession.ok) {
        if (liveResolvedSession.reason === 'ambiguous') {
          throw new DispatchCoordinatorError(
            'CONFLICT',
            formatAmbiguousAgentIdError(resolvedAgentId, liveResolvedSession.candidates),
          );
        }
        throw new DispatchCoordinatorError('UNAVAILABLE', `Target managed session for ${resolvedAgentId} is no longer available.`);
      }
      session = liveResolvedSession.session;
      this.validateLiveSessionForRun(liveRun, session, {
        ...(liveGrant.allowedRepos !== undefined ? { allowedRepos: liveGrant.allowedRepos } : {}),
        expectedBinding: binding,
        ...(input.trustedRepoAliases !== undefined ? { trustedRepoAliases: input.trustedRepoAliases } : {}),
      });
      if (liveGrant.allowedTaskIds !== undefined && !liveGrant.allowedTaskIds.includes(task.id)) {
        throw new DispatchCoordinatorError(
          'AUTHORITY_DENIED',
          `Task ${task.id} is outside the authorized grant scope for run ${run.id}; new owner authorization is required.`,
        );
      }
      if (liveGrant.allowedAgentIds !== undefined) {
        if (liveGrant.allowedAgentIds.length === 0) {
          throw new DispatchCoordinatorError(
            'AUTHORITY_DENIED',
            `Agent ${resolvedAgentId} is outside the authorized grant scope for run ${run.id}; new owner authorization is required.`,
          );
        }
        if (binding.kind === 'attached_existing') {
          const sessionsNow = managed.list();
          const aliases = listAgentIdAliases(resolvedAgentId, sessionsNow, this.wakeNegotiator);
          const allowed = aliases.some((a) => liveGrant.allowedAgentIds!.includes(a));
          if (!allowed) {
            throw new DispatchCoordinatorError(
              'AUTHORITY_DENIED',
              `Agent ${resolvedAgentId} is outside the authorized grant scope for run ${run.id}; new owner authorization is required.`,
            );
          }
        }
      }
      if (liveGrant.maxDispatches !== undefined) {
        const countRow = this.db.rawDb
          .prepare('SELECT COUNT(*) AS count FROM dispatches WHERE run_id = ?')
          .get(run.id) as { count: number };
        if (Number(countRow.count) >= liveGrant.maxDispatches) {
          throw new DispatchCoordinatorError(
            'AUTHORITY_DENIED',
            `Run ${run.id} reached its authorized dispatch limit (${liveGrant.maxDispatches}); new owner authorization is required.`,
          );
        }
      }
      if (liveGrant.maxParallel !== undefined) {
        this.pruneSettledWakeTurns(run.id);
        const activeCount = this.listRunningAgentIds(run.id).length;
        if (activeCount >= liveGrant.maxParallel) {
          throw new DispatchCoordinatorError(
            'CONFLICT',
            `Run ${run.id} is already at its parallel worker limit (${liveGrant.maxParallel}).`,
          );
        }
      }

      const sessionTeamId = this.resolveTeamIdForSession?.(session.id);
      if (sessionTeamId) {
        this.assertTeamNotOwnedByLegacy(sessionTeamId, run.id);
      }

      if (liveGrant.maxAgents !== undefined) {
        const sessionsNow = managed.list();
        const aliases = listAgentIdAliases(resolvedAgentId, sessionsNow, this.wakeNegotiator);
        const existingAgents = this.db.rawDb
          .prepare('SELECT DISTINCT agent_id FROM dispatches WHERE run_id = ?')
          .all(run.id) as Array<{ agent_id: string }>;
        const alreadyDispatched = existingAgents.some((row) => aliases.includes(row.agent_id));
        if (!alreadyDispatched && existingAgents.length >= liveGrant.maxAgents) {
          throw new DispatchCoordinatorError(
            'AUTHORITY_DENIED',
            `Run ${run.id} reached its authorized distinct agent limit (${liveGrant.maxAgents}); new owner authorization is required.`,
          );
        }
      }

      // Section 70: Final live authority verification RIGHT BEFORE dispatch commit and managed.send side-effect admission.
      input.assertPreAdmissionAuthority?.();

      const executionSessionId = ensureExecutionSessionForManagedAgent(
        this.db,
        resolvedAgentId,
        session,
        () => new Date(liveNowMs),
        {
          runId: run.id,
          worktreePath: binding.worktreePath,
          contextScopeHash: binding.contextScopeHash,
        },
      );

      const promptText = this.buildDispatchPrompt(liveRun, liveTask, input.prompt);
      const { dispatch, outboxItem } = this.runs.createDispatch({
        runId: run.id,
        taskId: task.id,
        agentId: resolvedAgentId,
        executionSessionId,
        ...(input.operationId ? { operationId: input.operationId } : {}),
        payload: {
          taskTitle: redactSecrets(task.title).slice(0, 240),
          completeTaskOnSuccess: input.completeTaskOnSuccess !== false,
          freshWorker: freshReservation,
          managedSessionId: session.id,
          lifecycleKind: binding.kind,
          worktreePath: binding.worktreePath,
        },
        nowMs: liveNowMs,
      });
      // DB dispatch row is now persisted — release pending dispatch reservation synchronously.
      this.adjustPendingCount(this.pendingDispatchReservations, run.id, -1);
      dispatchReserved = false;

      const claimed = this.outbox.claimByOperationId(outboxItem.operationId, {
        leaseOwner: this.defaultLeaseOwner,
        leaseMs: this.defaultLeaseMs,
        nowMs: liveNowMs,
        allowBypassReserved: true,
      });
      if (!claimed) {
        throw new DispatchCoordinatorError('CONFLICT', `Unable to claim outbox item for dispatch ${dispatch.id}.`);
      }

      let runningDispatch = this.runs.updateExecutionState(dispatch.id, 'running', { nowMs: liveNowMs });
      // DB dispatch row is now 'running' — release pending parallel reservation synchronously.
      this.adjustPendingCount(this.pendingParallelReservations, run.id, -1);
      parallelReserved = false;

      let onlyIfRefusalCode: DispatchCoordinatorErrorCode | undefined;
      let onlyIfDirectError: unknown;
      const boundTeamId = this.getRunTeamId(run.id);

      this.submittingDispatches.add(dispatch.id);
      try {
        const sent = await managed.send(
          session.id,
          {
            idempotencyKey: `swarm-dispatch:${dispatch.id}`,
            text: promptText,
          },
          {
            onlyIf: () => {
              const held = this.getPause?.()?.holding();
              if (held) {
                onlyIfRefusalCode = 'CONFLICT';
                return held;
              }
              if (this.isRunStoppedOrPaused(run.id)) {
                onlyIfRefusalCode = 'CONFLICT';
                return `Run ${run.id} is stopped or paused.`;
              }
              if (this.isAgentRemovedFromRun(run.id, resolvedAgentId)) {
                onlyIfRefusalCode = 'CONFLICT';
                return `Agent ${resolvedAgentId} was removed from run ${run.id}.`;
              }
              if (this.isParticipantStopping(run.id, resolvedAgentId)
                || this.runs.getDispatch(dispatch.id)?.resultState !== 'pending') {
                onlyIfRefusalCode = 'CONFLICT';
                return 'Dispatch was stopped during admission.';
              }
              const sendCheckNow = liveAuthNowMs();
              let sendGrant: RunGrantScope;
              try {
                sendGrant = this.assertRunGrantAllowsAction(run.id, {
                  toolName: derivedTool,
                  ...(input.repoKey !== undefined ? { repoKey: input.repoKey } : {}),
                  taskId: task.id,
                  worktreePath: binding.worktreePath,
                  ...(input.trustedRepoAliases !== undefined ? { trustedRepoAliases: input.trustedRepoAliases } : {}),
                  nowMs: sendCheckNow,
                });
              } catch (err) {
                onlyIfRefusalCode = err instanceof DispatchCoordinatorError ? err.code : 'AUTHORITY_DENIED';
                return err instanceof Error ? err.message : `Run grant for ${run.id} is absent, revoked, expired, or narrowed.`;
              }
              if (sendGrant.allowedTaskIds !== undefined && !sendGrant.allowedTaskIds.includes(task.id)) {
                onlyIfRefusalCode = 'AUTHORITY_DENIED';
                return `Task ${task.id} is outside the authorized grant scope for run ${run.id}.`;
              }
              if (sendGrant.allowedAgentIds !== undefined) {
                if (sendGrant.allowedAgentIds.length === 0) {
                  onlyIfRefusalCode = 'AUTHORITY_DENIED';
                  return `Agent ${resolvedAgentId} is outside the authorized grant scope for run ${run.id}.`;
                }
                if (binding.kind === 'attached_existing') {
                  const aliases = listAgentIdAliases(resolvedAgentId, managed.list(), this.wakeNegotiator);
                  if (!aliases.some((a) => sendGrant.allowedAgentIds!.includes(a))) {
                    onlyIfRefusalCode = 'AUTHORITY_DENIED';
                    return `Agent ${resolvedAgentId} is outside the authorized grant scope for run ${run.id}.`;
                  }
                }
              }
              if (sendGrant.maxDispatches !== undefined) {
                const countRow = this.db.rawDb
                  .prepare('SELECT COUNT(*) AS count FROM dispatches WHERE run_id = ?')
                  .get(run.id) as { count: number };
                if (Number(countRow.count) > sendGrant.maxDispatches) {
                  onlyIfRefusalCode = 'AUTHORITY_DENIED';
                  return `Run ${run.id} exceeded its narrowed dispatch limit (${sendGrant.maxDispatches}).`;
                }
              }
              if (sendGrant.maxParallel !== undefined) {
                if (this.listRunningAgentIds(run.id).length > sendGrant.maxParallel) {
                  onlyIfRefusalCode = 'CONFLICT';
                  return `Run ${run.id} exceeded its narrowed parallel worker limit (${sendGrant.maxParallel}).`;
                }
              }
              if (sendGrant.maxAgents !== undefined) {
                const distinctAgents = this.db.rawDb
                  .prepare('SELECT COUNT(DISTINCT agent_id) AS count FROM dispatches WHERE run_id = ?')
                  .get(run.id) as { count: number };
                if (Number(distinctAgents.count) > sendGrant.maxAgents) {
                  onlyIfRefusalCode = 'AUTHORITY_DENIED';
                  return `Run ${run.id} exceeded its narrowed distinct agent limit (${sendGrant.maxAgents}).`;
                }
              }
              const currentBinding = this.getRunAgentBinding(run.id, resolvedAgentId);
              if (!currentBinding) {
                onlyIfRefusalCode = 'AUTHORITY_DENIED';
                return `Agent ${resolvedAgentId} is no longer bound to run ${run.id}.`;
              }
              const liveOnlyIfRun = this.runs.getRun(run.id);
              if (!liveOnlyIfRun) {
                onlyIfRefusalCode = 'NOT_FOUND';
                return `Run ${run.id} no longer exists.`;
              }
              const liveOnlyIfSession = resolvePersistentAgentId(resolvedAgentId, managed.list(), this.wakeNegotiator);
              if (!liveOnlyIfSession.ok) {
                onlyIfRefusalCode = liveOnlyIfSession.reason === 'ambiguous' ? 'CONFLICT' : 'UNAVAILABLE';
                return liveOnlyIfSession.reason === 'ambiguous'
                  ? formatAmbiguousAgentIdError(resolvedAgentId, liveOnlyIfSession.candidates)
                  : `Target managed session for ${resolvedAgentId} is no longer available.`;
              }
              try {
                this.validateLiveSessionForRun(liveOnlyIfRun, liveOnlyIfSession.session, {
                  ...(sendGrant.allowedRepos !== undefined ? { allowedRepos: sendGrant.allowedRepos } : {}),
                  expectedBinding: currentBinding,
                  ...(input.trustedRepoAliases !== undefined ? { trustedRepoAliases: input.trustedRepoAliases } : {}),
                });
              } catch (err) {
                onlyIfRefusalCode = err instanceof DispatchCoordinatorError ? err.code : 'AUTHORITY_DENIED';
                return err instanceof Error ? err.message : String(err);
              }
              if (input.assertPreAdmissionAuthority) {
                try {
                  input.assertPreAdmissionAuthority();
                } catch (err) {
                  const errCode = extractErrorCode(err);
                  if (errCode === 'TURNED_OFF') {
                    onlyIfDirectError = err;
                  }
                  onlyIfRefusalCode = err instanceof DispatchCoordinatorError
                    ? err.code
                    : errCode === 'FORBIDDEN'
                      ? 'FORBIDDEN'
                      : errCode === 'NOT_FOUND'
                        ? 'NOT_FOUND'
                        : 'AUTHORITY_DENIED';
                  return err instanceof Error ? err.message : String(err);
                }
              }
              return undefined;
            },
            messageOrigin: 'swarm',
            scope: {
              runId: run.id,
              taskId: task.id,
              ...(boundTeamId ? { teamId: boundTeamId } : {}),
            },
          },
        );

        const postSendNowMs = liveAuthNowMs();
        const actionId = sent && typeof sent === 'object' && 'id' in sent && typeof (sent as { id?: unknown }).id === 'string'
          ? (sent as { id: string }).id
          : undefined;

        if (actionId) {
          if (!onlyIfRefusalCode) freshProvisionCleanup = undefined;
          this.db.transaction((raw) => {
            writeMetaJson(raw, `${META_DISPATCH_ACTION_PREFIX}${actionId}`, {
              dispatchId: dispatch.id,
              runId: run.id,
              taskId: task.id,
              agentId: resolvedAgentId,
              managedSessionId: session.id,
              sendActionId: actionId,
              operationId: claimed.operationId,
              fencingEpoch: claimed.fencingEpoch,
              actionId,
              recordedAt: new Date(postSendNowMs).toISOString(),
            });
          });
        }

        const activeTurn: ActiveDispatchTurn = {
          dispatchId: dispatch.id,
          runId: run.id,
          taskId: task.id,
          agentId: resolvedAgentId,
          managedSessionId: session.id,
          operationId: claimed.operationId,
          fencingEpoch: claimed.fencingEpoch,
          leaseOwner: this.defaultLeaseOwner,
          ...(actionId ? { actionId } : {}),
          completeTaskOnSuccess: input.completeTaskOnSuccess !== false,
          freshWorker: freshReservation,
        };

        if (sent && typeof sent === 'object' && 'delivery' in sent) {
          const delivery = (sent as { delivery?: unknown }).delivery;
          if (delivery === 'failed' || delivery === 'cancelled' || delivery === 'unknown' || (sent as { uncertain?: boolean }).uncertain) {
            const errText = redactSecrets(String((sent as { error?: unknown }).error ?? `Dispatch delivery ${String(delivery)}`)).slice(0, 400);
            const receipt = sent as { settled?: boolean; uncertain?: boolean };
            const current = this.runs.getDispatch(dispatch.id);
            const claim = this.outbox.getByOperationId(claimed.operationId);
            if (claim?.fencingEpoch !== claimed.fencingEpoch || (claim.state !== 'uncertain'
              && (claim.state !== 'submitting' || claim.leaseOwner !== this.defaultLeaseOwner))) {
              freshProvisionCleanup = undefined;
              throw new DispatchCoordinatorError('CONFLICT', 'Dispatch submission was superseded.');
            }
            if (receipt.uncertain || delivery === 'unknown' || receipt.settled === false || (current?.resultState !== 'pending'
              && !(delivery === 'cancelled' && onlyIfRefusalCode && receipt.settled === true && receipt.uncertain === false))) {
              freshProvisionCleanup = undefined;
              if (current?.executionState !== 'execution_ended') this.finalizeStoppedDispatch(dispatch.id, claimed.operationId, 'unconfirmed', errText, postSendNowMs);
              throw new DispatchCoordinatorError('CONFLICT', errText);
            }
            if (delivery === 'failed' && !onlyIfRefusalCode) {
              // Unlike a pre-submit refusal this may have created durable history.
              // Keep the participant and worktree together, subject to the same caps.
              freshProvisionCleanup = undefined;
              if (!resourcesReleased(managed, session.id)) {
                this.activeDispatches.set(dispatch.id, activeTurn);
                this.ensureManagedListener();
                this.finalizeStoppedDispatch(dispatch.id, claimed.operationId, 'unconfirmed', errText, postSendNowMs);
                throw new DispatchCoordinatorError('CONFLICT', errText);
              }
            }
            if (current?.resultState === 'pending') {
              this.runs.recordResult(dispatch.id, delivery === 'cancelled' ? 'cancelled' : 'failed', { error: errText, nowMs: postSendNowMs });
            }
            this.runs.updateExecutionState(dispatch.id, 'execution_ended', { error: errText, nowMs: postSendNowMs });
            this.runs.updateResourceState(dispatch.id, 'resources_released', { nowMs: postSendNowMs });
            this.settleOutboxBestEffort(claimed.operationId, 'failed', errText, postSendNowMs);
            if (freshReservation) this.restoreReadyTask(task.id, postSendNowMs);
            if (onlyIfDirectError) throw onlyIfDirectError;
            throw new DispatchCoordinatorError(onlyIfRefusalCode ?? 'CONFLICT', errText);
          }
        }

        // Send admitted cleanly — fresh scoped worker custody is now committed to the live dispatch turn.
        freshProvisionCleanup = undefined;

        // The final admission check ran before the await. Preserve late action identity for recovery,
        // but never acknowledge or track a turn superseded by Stop or participant retirement.
        const current = this.runs.getDispatch(dispatch.id);
        const receipt = this.outbox.getByOperationId(claimed.operationId);
        const ownsClaim = receipt?.fencingEpoch === claimed.fencingEpoch && receipt.state === 'submitting'
          && receipt.leaseOwner === this.defaultLeaseOwner;
        if (!ownsClaim || current?.resultState !== 'pending' || current.executionState !== 'running'
          || current.resourceState !== 'held' || this.isRunStopped(run.id)
          || ['completed', 'failed'].includes(this.runs.getRun(run.id)?.status ?? '')
          || this.isParticipantStopping(run.id, resolvedAgentId)
          || this.isAgentRemovedFromRun(run.id, resolvedAgentId)) {
          const reason = 'Dispatch was stopped while its send was in progress. Verify work has ended.';
          if (actionId) {
            try { managed.cancel?.(actionId); } catch { /* Retain uncertain custody below. */ }
          }
          if (current?.resultState === 'pending' && this.isRunStopped(run.id)) {
            this.runs.recordResult(dispatch.id, 'cancelled', { error: reason, nowMs: postSendNowMs });
          }
          if (ownsClaim && current?.executionState !== 'execution_ended') {
            this.finalizeStoppedDispatch(dispatch.id, claimed.operationId, 'unconfirmed', reason, postSendNowMs);
          }
          throw new DispatchCoordinatorError('CONFLICT', reason);
        }

        this.outbox.markAcknowledged(claimed.operationId, {
          leaseOwner: this.defaultLeaseOwner,
          expectedFencingEpoch: claimed.fencingEpoch,
          nowMs: postSendNowMs,
        });

        this.activeDispatches.set(dispatch.id, activeTurn);
        this.ensureManagedListener();

        if (safeActionOutcome(managed, actionId)?.settled && this.settleManagedTurn(activeTurn, managed)) this.deliverCompletions(run.id);

        runningDispatch = this.runs.getDispatch(dispatch.id) ?? runningDispatch;
        return {
          dispatch: runningDispatch,
          task: this.runs.getTask(task.id) ?? task,
          agentId: resolvedAgentId,
          managedSessionId: session.id,
          lifecycleKind: binding.kind,
          worktreePath: binding.worktreePath,
          ...(actionId ? { actionId } : {}),
        };
      } catch (error) {
        if (error instanceof DispatchCoordinatorError) {
          throw error;
        }
        const errNowMs = liveAuthNowMs();
        const code = extractErrorCode(error);
        const safeMsg = redactSecrets(error instanceof Error ? error.message : String(error)).slice(0, 400);
        const op = this.outbox.getByOperationId(claimed.operationId);
        if (op?.fencingEpoch !== claimed.fencingEpoch || (op.state !== 'uncertain'
          && (op.state !== 'submitting' || op.leaseOwner !== this.defaultLeaseOwner))) {
          freshProvisionCleanup = undefined;
          throw new DispatchCoordinatorError('CONFLICT', 'Dispatch submission was superseded.');
        }
        if (onlyIfRefusalCode || (code && KNOWN_REFUSAL_CODES.has(code) && op.state === 'submitting')) {
          try {
            if (this.runs.getDispatch(dispatch.id)?.resultState === 'pending') {
              this.runs.recordResult(dispatch.id, onlyIfRefusalCode ? 'cancelled' : 'failed', { error: safeMsg, nowMs: errNowMs });
            }
            if (onlyIfRefusalCode && this.runs.getDispatch(dispatch.id)?.resultState === 'cancelled') {
              this.finalizeStoppedDispatch(dispatch.id, claimed.operationId, 'ended', safeMsg, errNowMs);
            }
            if (this.runs.getDispatch(dispatch.id)?.executionState === 'running') {
              this.runs.updateExecutionState(dispatch.id, 'execution_ended', { error: safeMsg, nowMs: errNowMs });
            }
            if (this.runs.getDispatch(dispatch.id)?.resourceState === 'held') {
              this.runs.updateResourceState(dispatch.id, 'resources_released', { nowMs: errNowMs });
            }
            this.settleOutboxBestEffort(claimed.operationId, 'failed', safeMsg, errNowMs);
            if (freshReservation) this.restoreReadyTask(task.id, errNowMs);
          } catch {
            // Best-effort failure settlement on refused pre-submission send.
          }
          if (onlyIfDirectError) throw onlyIfDirectError;
          const mappedCode: DispatchCoordinatorErrorCode = onlyIfRefusalCode
            ?? (code === 'FORBIDDEN'
              ? 'FORBIDDEN'
              : code === 'NOT_FOUND'
                ? 'NOT_FOUND'
                : code === 'UNAVAILABLE'
                  ? 'UNAVAILABLE'
                  : 'CONFLICT');
          throw new DispatchCoordinatorError(mappedCode, safeMsg);
        }

        // Ambiguous/mid-flight failure: never delete worktree/session whose turn may have started; escalate to explicit 'uncertain'!
        freshProvisionCleanup = undefined;
        try {
          if (this.runs.getDispatch(dispatch.id)?.executionState === 'running') {
            this.runs.updateExecutionState(dispatch.id, 'uncertain', { error: safeMsg, nowMs: errNowMs });
          }
          this.settleOutboxBestEffort(claimed.operationId, 'uncertain', safeMsg, errNowMs);
        } catch {
          // Keep original error surfaced.
        }
        throw new DispatchCoordinatorError('UNAVAILABLE', safeMsg);
      } finally {
        this.submittingDispatches.delete(dispatch.id);
      }
    } catch (err) {
      if (freshProvisionCleanup) {
        await freshProvisionCleanup();
      }
      throw err;
    } finally {
      if (freshReservation) this.pendingFreshTasks.delete(task.id);
      if (dispatchReserved) {
        this.adjustPendingCount(this.pendingDispatchReservations, run.id, -1);
      }
      if (parallelReserved) {
        this.adjustPendingCount(this.pendingParallelReservations, run.id, -1);
      }
    }
  }

  private restoreReadyTask(taskId: string, nowMs: number): void {
    if (this.runs.getTask(taskId)?.status === 'in_progress' && this.runs.listDispatches({ taskId }).every(d =>
      d.resultState !== 'pending' && d.executionState === 'execution_ended' && d.resourceState === 'resources_released')) {
      this.runs.transitionTask(taskId, 'ready', { nowMs });
    }
  }

  private buildDispatchPrompt(run: OrchestrationRunRecord, task: TaskRecord, customPrompt?: string): string {
    if (customPrompt && customPrompt.trim()) {
      return redactSecrets(customPrompt).trim().slice(0, MAX_PROMPT_CHARS);
    }
    const parts = [
      `[Swarm Dispatch · run ${run.id} · task ${task.id}] ${redactSecrets(task.title)}`,
      redactSecrets(task.description).trim(),
    ].filter(Boolean);
    if (task.acceptanceCriteria.length > 0) {
      parts.push(`Acceptance criteria: ${task.acceptanceCriteria.map((c) => redactSecrets(c)).join('; ')}`);
    }
    return parts.join('\n\n').slice(0, MAX_PROMPT_CHARS);
  }

  // Resolve an attempt by durable operation, action key and session, never by "the
  // last turn" of a participant. Old receipts lack the completion option and used
  // the default. An interrupted send can also be found by the managed action key.
  private restoreFailedProvisions(): void {
    const managed = this.getManaged?.();
    if (!managed?.sessionForKey || !managed.sendActionId) return;
    // Older builds finalized the failed delivery but could strand a task in
    // progress. Require both original keys and an exact, settled action.
    const rows = this.db.rawDb.prepare(`SELECT d.id, d.run_id, d.task_id FROM dispatches d
      JOIN tasks t ON t.id=d.task_id AND t.run_id=d.run_id
      WHERE t.status='in_progress' AND d.result_state='failed' AND d.execution_state='execution_ended'
        AND d.resource_state='resources_released' AND NOT EXISTS
          (SELECT 1 FROM dispatches newer WHERE newer.task_id=d.task_id AND newer.attempt>d.attempt)`).all() as
      { id: string; run_id: string; task_id: string }[];
    for (const row of rows) {
      if (this.isRunStopped(row.run_id) || !['running', 'paused'].includes(this.runs.getRun(row.run_id)?.status ?? '')) continue;
      const worker = managed.sessionForKey('swarm-worker:' + row.run_id + ':' + row.task_id);
      const outcome = safeActionOutcome(managed, managed.sendActionId('swarm-dispatch:' + row.id));
      if (worker && outcome?.action.delivery === 'failed' && isVerifiedTerminalOutcome(outcome, worker.id)
        && resourcesReleased(managed, worker.id)) this.restoreReadyTask(row.task_id, this.nowMs());
    }
  }

  private recoverManagedTurns(): Set<string> {
    const operations = new Set<string>();
    const managed = this.getManaged?.();
    const open = this.db.rawDb.prepare(`SELECT d.id FROM dispatches d JOIN outbox o ON o.operation_id = d.operation_id
      WHERE (d.result_state = 'pending' OR d.execution_state != 'execution_ended' OR d.resource_state != 'resources_released')
        AND o.kind = 'task_dispatch' AND o.state != 'reserved'`).all() as { id: string }[];
    if (!open.length) return operations;
    const saved = new Map<string, ActiveDispatchTurn>();
    const rows = this.db.rawDb.prepare('SELECT key FROM metadata WHERE key GLOB ?').all(META_DISPATCH_ACTION_PREFIX + '*') as { key: string }[];
    for (const { key } of rows) {
      const turn = readMetaJson<ActiveDispatchTurn>(this.db.rawDb, key);
      if (turn?.actionId && key === META_DISPATCH_ACTION_PREFIX + turn.actionId) saved.set(turn.dispatchId, turn);
    }
    for (const row of open) {
      const d = this.runs.getDispatch(row.id);
      if (!d?.runId || !d.taskId || this.submittingDispatches.has(d.id)) continue;
      const op = this.outbox.getByOperationId(d.operationId);
      if (!op) continue;
      const body = JSON.parse(op.payloadJson) as { dispatchId?: string; payload?: { managedSessionId?: string; completeTaskOnSuccess?: boolean; freshWorker?: boolean } };
      const sessionId = body.payload?.managedSessionId;
      if (!sessionId || body.dispatchId !== d.id) continue;
      operations.add(op.operationId);
      const receipt = saved.get(d.id);
      const actionId = receipt?.actionId ?? managed?.sendActionId?.('swarm-dispatch:' + d.id);
      if (receipt && (receipt.managedSessionId !== sessionId || receipt.taskId !== d.taskId
        || receipt.runId !== d.runId || receipt.agentId !== d.agentId
        || (receipt.operationId && receipt.operationId !== op.operationId)
        || (receipt.fencingEpoch !== undefined && receipt.fencingEpoch !== op.fencingEpoch))) {
        // Never mutate a superseding outbox lease based on the old receipt.
        if (receipt.fencingEpoch === undefined || receipt.fencingEpoch === op.fencingEpoch) {
          this.finalizeStoppedDispatch(d.id, d.operationId, 'unconfirmed', 'Dispatch receipt no longer matches this attempt.', this.nowMs());
        }
        this.activeDispatches.delete(d.id);
        continue;
      }
      const turn: ActiveDispatchTurn = {
        dispatchId: d.id, runId: d.runId, taskId: d.taskId, agentId: d.agentId, managedSessionId: sessionId,
        operationId: d.operationId, actionId, leaseOwner: this.defaultLeaseOwner, fencingEpoch: op.fencingEpoch,
        completeTaskOnSuccess: body.payload?.completeTaskOnSuccess !== false,
        freshWorker: body.payload?.freshWorker === true,
      };
      this.activeDispatches.set(d.id, turn);
    }
    if (operations.size) this.ensureManagedListener();
    return operations;
  }

  private onManagedChange(managed: ManagedWakeTarget): void {
    if (this.recovering) return;
    const released = new Set<string>();
    for (const [runId, wakes] of this.activeWakeTurns) {
      const remaining = this.pruneWakeTurnList(runId, wakes, managed);
      if (remaining.length !== wakes.length) released.add(runId);
      if (!remaining.length) this.activeWakeTurns.delete(runId);
      else this.activeWakeTurns.set(runId, remaining);
    }
    for (const turn of this.activeDispatches.values()) {
      const outcome = safeActionOutcome(managed, turn.actionId ?? managed.sendActionId?.('swarm-dispatch:' + turn.dispatchId));
      if (outcome?.settled || outcome?.uncertain) {
        if (this.settleManagedTurn(turn, managed)) released.add(turn.runId);
      }
    }
    for (const runId of released) this.deliverCompletions(runId);
    if (released.size && this.engineGuard) this.syncTeamEngineFences();
  }

  async flushSettlements(): Promise<void> {
    while (this.pendingSettlements.size > 0) await Promise.allSettled([...this.pendingSettlements]);
  }

  // One synchronous transaction owns the result, lifecycle, dependency changes and
  // notification reservation. Retain observation across unknown results and cleanup.
  private settleManagedTurn(turn: ActiveDispatchTurn, managed?: ManagedWakeTarget): boolean {
    const { dispatchId, operationId, managedSessionId, runId, taskId } = turn;
    const current = this.runs.getDispatch(dispatchId);
    const op = this.outbox.getByOperationId(operationId);
    if (!current || !op || op.fencingEpoch !== turn.fencingEpoch || current.operationId !== operationId
      || (current.resultState !== 'pending' && current.executionState === 'execution_ended' && current.resourceState === 'resources_released')) {
      this.activeDispatches.delete(dispatchId);
      return false;
    }
    const nowMs = this.nowMs();
    const expected = managed?.sendActionId?.('swarm-dispatch:' + dispatchId);
    const actionId = turn.actionId ?? expected;
    const outcome = safeActionOutcome(managed, actionId);
    if (!outcome || outcome.action.id !== actionId || outcome.action.delivery === 'pending' && outcome.settled || (managed?.sendActionId && expected !== actionId) || outcome.action.sessionId !== managedSessionId
      || isUncertainOutcome(outcome) || (outcome.settled && !isVerifiedTerminalOutcome(outcome, managedSessionId))) {
      this.finalizeStoppedDispatch(dispatchId, operationId, 'unconfirmed', 'No matching settled managed action.', nowMs);
      return false;
    }
    if (!outcome.settled) return false;
    const state = outcome.action.terminalResult?.state;
    const delivery = outcome.action.delivery;
    const stopped = this.isRunStopped(runId) || this.isAgentRemovedFromRun(runId, turn.agentId)
      || op.state === 'cancelled' || current.resultState === 'cancelled';
    const cancelled = stopped || delivery === 'cancelled' || state === 'cancelled' || state === 'interrupted';
    const succeeded = !cancelled && state === 'finished' && delivery === 'acknowledged';
    const released = resourcesReleased(managed, managedSessionId);
    const reply = actionId && managed?.actionText?.(actionId)?.text.trim();
    const summary = reply ? redactSecrets(reply).slice(0, 1000) : undefined;
    const reason = redactSecrets(outcome.action.error ?? outcome.action.terminalResult?.error
      ?? (cancelled ? 'Worker turn cancelled.' : 'Worker turn failed.')).slice(0, 400);
    this.db.transaction(() => {
      if (current.executionState !== 'execution_ended') this.runs.updateExecutionState(dispatchId, 'execution_ended', { nowMs });
      if (current.resultState === 'pending') {
        this.runs.recordResult(dispatchId, succeeded ? 'succeeded' : cancelled ? 'cancelled' : 'failed',
          { nowMs, ...(succeeded ? { summary } : { error: reason }) });
      }
      if (!released) {
        if (current.resourceState !== 'release_unconfirmed' && current.resourceState !== 'resources_released') {
          this.runs.updateResourceState(dispatchId, 'release_unconfirmed', { nowMs });
        }
        return;
      }
      if (current.resourceState !== 'resources_released') this.runs.updateResourceState(dispatchId, 'resources_released', { nowMs });
      const result = this.runs.getDispatch(dispatchId)!.resultState;
      if (!['cancelled', 'completed', 'failed'].includes(op.state)) {
        const opts = { nowMs, expectedFencingEpoch: turn.fencingEpoch, forceRecovery: true };
        if (result === 'succeeded') this.outbox.markCompleted(operationId, opts);
        else this.outbox.markFailed(operationId, reason, opts);
      }
      // Stop Agent may arrive after success but before cleanup. A task left
      // open by explicit opt-out becomes ready only on release of that attempt.
      if (result === 'succeeded' && !turn.completeTaskOnSuccess) {
        const key = META_STOP_AFTER_RELEASE + dispatchId;
        const pending = readMetaJson<{ operationId: string; fencingEpoch: number; taskId: string }>(this.db.rawDb, key);
        if (pending && pending.operationId === operationId && pending.fencingEpoch === turn.fencingEpoch && pending.taskId === taskId) {
          this.restoreReadyTask(taskId, nowMs);
          this.db.rawDb.prepare('DELETE FROM metadata WHERE key=?').run(key);
        }
      }
      if ((stopped && result !== 'succeeded') || result === 'cancelled' || (result === 'failed' && delivery === 'failed' && turn.freshWorker)) {
        this.restoreReadyTask(taskId, nowMs);
        return;
      }
      let unblockedTaskIds: string[] = [];
      const task = this.runs.getTask(taskId);
      if (task && (task.status === 'in_progress' || task.status === 'in_review')) {
        if (result === 'succeeded' && turn.completeTaskOnSuccess) {
          unblockedTaskIds = this.runs.completeTask(taskId, { nowMs }).unblockedTaskIds;
        } else if (result === 'failed') this.runs.transitionTask(taskId, 'failed', { nowMs });
      }
      if (!stopped) this.reserveCompletion(turn, result === 'succeeded' ? 'worker_done' : 'worker_failed',
        result === 'succeeded' ? summary ?? `Task ${taskId} completed.` : reason, unblockedTaskIds, nowMs);
    });
    if (released) this.activeDispatches.delete(dispatchId);
    return released;
  }

  private settleOutboxBestEffort(
    operationId: string,
    target: 'completed' | 'failed' | 'uncertain',
    reason: string | undefined,
    nowMs: number,
  ): void {
    const item = this.outbox.getByOperationId(operationId);
    if (!item || item.state === 'completed' || item.state === 'failed' || item.state === 'cancelled') return;
    try {
      if (target === 'completed') {
        this.outbox.markCompleted(operationId, { forceRecovery: true, nowMs });
      } else if (target === 'uncertain') {
        this.outbox.markUncertain(operationId, reason ?? 'Uncertain dispatch outcome', { forceRecovery: true, nowMs });
      } else {
        this.outbox.markFailed(operationId, reason ?? 'Dispatch failed', { forceRecovery: true, nowMs });
      }
    } catch {
      // Outbox already settled concurrently.
    }
  }

  // A reservation is a durable notification, never permission to send. The
  // recipient can be busy while the worker finishes. Dispatch rechecks the full
  // live grant, including the current message in the cap, and the mailbox epoch.
  private reserveCompletion(turn: ActiveDispatchTurn, kind: 'worker_done' | 'worker_failed',
    summary: string, unblockedTaskIds: string[], nowMs: number): void {
    const { runId, taskId, dispatchId, agentId: workerAgentId } = turn;
    const run = this.runs.getRun(runId);
    if (!run?.coordinatorAgentId || !['running', 'paused'].includes(run.status) || this.isRunStopped(runId)
      || this.isAgentRemovedFromRun(runId, run.coordinatorAgentId)) return;
    const id = 'mail_' + dispatchId;
    if (this.mailbox.getMessage(id)) return;
    if (this.validateWakeScope(runId, { recipientAgentId: run.coordinatorAgentId, taskId, messageKind: kind, senderKind: 'worker' }, true)) return;
    this.mailbox.enqueueMessage({
      id, recipientAgentId: run.coordinatorAgentId, senderKind: 'worker', senderId: workerAgentId,
      runId, taskId, dispatchId, kind, nowMs,
      payload: { text: `${kind} for task ${taskId}: ${summary}`, summary, runId, taskId, dispatchId, workerAgentId, unblockedTaskIds },
    });
  }

  private deliverCompletions(runId: string): void {
    if (this.recovering || this.getPause?.()?.holding()) return;
    const run = this.runs.getRun(runId);
    if (!run?.coordinatorAgentId || run.status !== 'running' || this.isRunStopped(runId)) return;
    const recipientAgentId = run.coordinatorAgentId;
    const aliases = new Set(this.participantAliases(recipientAgentId));
    if (this.listRunningAgentIds(runId).some(id => aliases.has(id)) || this.sendingCompletion.has(runId)) return;
    const pending = this.db.rawDb.prepare(`SELECT m.id FROM mailbox m JOIN outbox o ON o.operation_id=m.operation_id
      JOIN dispatches d ON d.id=m.dispatch_id AND d.run_id=m.run_id
      WHERE m.run_id=? AND m.recipient_agent_id=? AND m.status='pending' AND o.state='reserved'
        AND m.id='mail_' || d.id AND m.sender_kind='worker' AND m.sender_id=d.agent_id
        AND ((m.kind='worker_done' AND d.result_state='succeeded') OR (m.kind='worker_failed' AND d.result_state='failed'))
        AND d.execution_state='execution_ended' AND d.resource_state='resources_released'
      ORDER BY m.rowid`).all(runId, recipientAgentId) as { id: string }[];
    for (const { id } of pending) {
      const msg = this.mailbox.getMessage(id);
      if (!msg || this.validateWakeGrant(runId, { recipientAgentId, taskId: msg.taskId, messageKind: msg.kind,
        senderKind: 'worker', includeCurrentMessageInCap: true })) continue;
      this.sendingCompletion.add(runId);
      const promise = this.mailbox.dispatchMessageWake(recipientAgentId, id,
        { ...(run.conversationId ? { conversationId: run.conversationId } : {}) })
        .then(() => undefined).catch(() => undefined)
        .finally(() => {
          this.sendingCompletion.delete(runId);
          this.pendingSettlements.delete(promise);
          if (this.mailbox.getMessage(id)?.status === 'delivered') this.deliverCompletions(runId);
        });
      this.pendingSettlements.add(promise);
      break;
    }
  }

  // --- Requirement 2 (CRITICAL): stopRun, stopAgent, removeAgent ---

  async stopRun(runId: string, options: { readonly reason?: string; readonly nowMs?: number } = {}): Promise<StopRunResult> {
    const existing = this.runs.getRun(runId);
    if (!existing) {
      throw new DispatchCoordinatorError('NOT_FOUND', `Run not found: ${runId}`);
    }

    const nowMs = this.nowMs(options.nowMs);
    const nowIso = new Date(nowMs).toISOString();
    const stopReason = redactSecrets(options.reason?.trim() || 'Stopped by owner.').slice(0, 300);

    const alreadyStopped = existing.status === 'cancelled' || existing.status === 'completed' || existing.status === 'failed';

    // Phase 1: Atomically fence the run, cancel tasks/outbox, and gather active dispatches BEFORE awaiting interrupts.
    const phase1 = this.db.transaction((raw) => {
      writeMetaJson(raw, `${META_STOPPED_PREFIX}${runId}`, { stoppedAt: nowIso, reason: stopReason });

      const grant = readMetaJson<RunGrantScope>(raw, `${META_GRANT_PREFIX}${runId}`);
      if (grant && !grant.revokedAt) {
        writeMetaJson(raw, `${META_GRANT_PREFIX}${runId}`, { ...grant, revokedAt: nowIso });
      }

      if (existing.status === 'pending' || existing.status === 'running' || existing.status === 'paused') {
        raw
          .prepare("UPDATE runs SET status = 'cancelled', updated_at = ?, ended_at = COALESCE(ended_at, ?) WHERE id = ?")
          .run(nowIso, nowIso, runId);
      }

      // A finished worker may still be waiting for resource release. Preserve
      // its task for settlement, without reviving the run or sending any wake.
      // An explicit opt-out leaves the task open for the owner's cancellation.
      const cancelled = raw.prepare(`UPDATE tasks SET status='cancelled', updated_at=?
        WHERE run_id=? AND status NOT IN ('completed','failed','cancelled')
        AND NOT EXISTS (
          SELECT 1 FROM dispatches d JOIN outbox o ON o.operation_id=d.operation_id
          WHERE d.task_id=tasks.id AND d.run_id=tasks.run_id AND d.result_state='succeeded'
            AND d.execution_state='execution_ended' AND d.resource_state!='resources_released'
            AND o.kind='task_dispatch' AND json_valid(o.payload_json)
            AND json_extract(o.payload_json,'$.dispatchId')=d.id
            AND COALESCE(json_extract(o.payload_json,'$.payload.completeTaskOnSuccess'),1)=1
        ) RETURNING id`).all(nowIso, runId) as Array<{ id: string }>;
      const cancelledTaskIds = cancelled.map(t => t.id);

      const activeDispatchRows = raw
        .prepare(
          `SELECT id, agent_id, operation_id, result_state, execution_state, resource_state
           FROM dispatches
           WHERE run_id = ? AND (
             result_state = 'pending'
             OR execution_state IN ('pending', 'running', 'uncertain')
             OR resource_state != 'resources_released'
           )`,
        )
        .all(runId) as Array<{
        id: string;
        agent_id: string;
        operation_id: string;
        result_state: string;
        execution_state: string;
        resource_state: string;
      }>;

      for (const d of activeDispatchRows) {
        if (d.result_state === 'pending') {
          raw
            .prepare("UPDATE dispatches SET result_state = 'cancelled', error = COALESCE(error, ?), updated_at = ? WHERE id = ?")
            .run(stopReason, nowIso, d.id);
        }
      }

      // Cancel all reserved outbox operations belonging to this run's dispatches, mailbox messages, or kickoff.
      const mailOps = raw
        .prepare("SELECT operation_id FROM mailbox WHERE run_id = ? AND operation_id IS NOT NULL")
        .all(runId) as Array<{ operation_id: string }>;
      const kickoffExactOp = `${KICKOFF_OPERATION_PREFIX}${runId}`;
      const kickoffAttemptPrefix = `${KICKOFF_OPERATION_PREFIX}${runId}${KICKOFF_ATTEMPT_MARKER}`;
      const kickoffOps = raw
        .prepare(
          `SELECT operation_id FROM outbox
           WHERE operation_id = ? OR substr(operation_id, 1, length(?)) = ?`,
        )
        .all(kickoffExactOp, kickoffAttemptPrefix, kickoffAttemptPrefix) as Array<{ operation_id: string }>;
      const allRunOps = new Set<string>([
        ...activeDispatchRows.map((d) => d.operation_id),
        ...mailOps.map((m) => m.operation_id),
        ...kickoffOps.map((k) => k.operation_id),
      ]);
      const cancelledOutboxOperationIds: string[] = [];
      for (const opId of allRunOps) {
        const res = raw
          .prepare(
            `UPDATE outbox
             SET state = 'cancelled', lease_owner = NULL, lease_until = NULL, error = COALESCE(error, ?), updated_at = ?
             WHERE operation_id = ? AND state = 'reserved'`,
          )
          .run(stopReason, nowIso, opId);
        if (res.changes > 0) cancelledOutboxOperationIds.push(opId);
      }

      raw
        .prepare("UPDATE mailbox SET status = 'expired' WHERE run_id = ? AND status = 'pending'")
        .run(runId);

      return { cancelledTaskIds, activeDispatchRows, cancelledOutboxOperationIds };
    });

    // BB-4: NEVER release the team engine exclusion guard before awaiting interrupts!
    // Keep the team fenced throughout Phase 2; release strictly after ALL owned active/pending/uncertain
    // work reaches confirmed terminal states.

    // Phase 2: Interrupt/cancel EVERY active worker dispatch, active coordinator wake, AND native kickoff for this run in parallel!
    this.pruneSettledWakeTurns(runId);
    const hasInFlightKickoffReservation = this.getPendingCount(this.pendingKickoffReservations, runId) > 0;
    const managed = this.getManaged?.();
    const sessions = managed?.list() ?? [];
    const targetsBySession = new Map<
      string,
      {
        agentIds: Set<string>;
        dispatches: Array<{ id: string; agentId: string; opId: string; alreadyUncertain: boolean; submitting: boolean }>;
        wakes: ActiveWakeTurn[];
        actionIds: Set<string>;
        kickoff?: {
          readonly record: PersistedKickoffRecord;
          readonly actionId?: string;
          readonly alreadyUncertain: boolean;
        };
      }
    >();
    const confirmedStoppedDispatchIds: string[] = [];
    const unconfirmedDispatchIds = new Set<string>();
    const unconfirmedAgentIds = new Set<string>();
    const remainingUnconfirmedWakes: ActiveWakeTurn[] = [];

    for (const d of phase1.activeDispatchRows) {
      const tracked = this.activeDispatches.get(d.id);
      if (d.result_state !== 'succeeded') this.activeDispatches.delete(d.id);
      const alreadyUncertain = d.execution_state === 'uncertain' || d.resource_state === 'release_unconfirmed';
      let resolvedSessionId = tracked?.managedSessionId;
      if (!resolvedSessionId && managed) {
        const res = resolvePersistentAgentId(d.agent_id, sessions, this.wakeNegotiator);
        if (res.ok) resolvedSessionId = res.session.id;
      }
      if (resolvedSessionId) {
        const entry = targetsBySession.get(resolvedSessionId) ?? {
          agentIds: new Set<string>(),
          dispatches: [],
          wakes: [],
          actionIds: new Set<string>(),
        };
        entry.agentIds.add(d.agent_id);
        entry.dispatches.push({ id: d.id, agentId: d.agent_id, opId: d.operation_id, alreadyUncertain,
          submitting: this.submittingDispatches.has(d.id) || this.outbox.getByOperationId(d.operation_id)?.state === 'submitting' });
        if (tracked?.actionId) entry.actionIds.add(tracked.actionId);
        targetsBySession.set(resolvedSessionId, entry);
      } else {
        // Orion §19 Stop honesty: never finalize as 'ended' when session cannot be resolved!
        this.finalizeStoppedDispatch(
          d.id,
          d.operation_id,
          'unconfirmed',
          `${stopReason} (session unresolvable; execution stop unconfirmed)`,
          nowMs,
        );
        unconfirmedAgentIds.add(d.agent_id);
        unconfirmedDispatchIds.add(d.id);
      }
    }

    const mail = this.pendingMail(runId);
    for (const m of mail) {
      this.settleOutboxBestEffort(m.operationId, 'uncertain', stopReason, nowMs);
      const target = resolvePersistentAgentId(m.agentId, sessions, this.wakeNegotiator);
      if (!target.ok) { unconfirmedAgentIds.add(m.agentId); continue; }
      const entry = targetsBySession.get(target.session.id) ?? {
        agentIds: new Set<string>(), dispatches: [], wakes: [], actionIds: new Set<string>(),
      };
      entry.agentIds.add(m.agentId);
      targetsBySession.set(target.session.id, entry);
    }
    const wakes = [...new Map([...(this.activeWakeTurns.get(runId) ?? []), ...this.storedWakes(runId)]
      .map(w => [w.actionId, w])).values()];
    this.activeWakeTurns.delete(runId);
    for (const w of wakes) {
      const entry = targetsBySession.get(w.managedSessionId) ?? {
        agentIds: new Set<string>(),
        dispatches: [],
        wakes: [],
        actionIds: new Set<string>(),
      };
      entry.agentIds.add(w.agentId);
      entry.wakes.push(w);
      entry.actionIds.add(w.actionId);
      targetsBySession.set(w.managedSessionId, entry);
    }

    // R3-2: Join native kickoff custody (pending reservation, submitting/uncertain outbox/metadata, and committed-but-unsettled actions).
    const kickoffStatus = this.probeAndUpdateKickoffSettlement(runId);
    if (hasInFlightKickoffReservation) {
      const leadId = kickoffStatus.record?.leadAgentId ?? existing.coordinatorAgentId;
      if (leadId) unconfirmedAgentIds.add(leadId);
    }
    if (kickoffStatus.active && kickoffStatus.record) {
      const kRec = kickoffStatus.record;
      const kActionId = kickoffStatus.resolvedActionId;
      let kSessionId = kRec.managedSessionId;
      if (!kSessionId && managed) {
        const res = resolvePersistentAgentId(kRec.leadAgentId, sessions, this.wakeNegotiator);
        if (res.ok) kSessionId = res.session.id;
      }
      const preOutcome = kActionId ? safeActionOutcome(managed, kActionId) : undefined;
      if (!hasInFlightKickoffReservation && isVerifiedTerminalOutcome(preOutcome, kSessionId) && resourcesReleased(managed, kSessionId)) {
        if (kRec.state === 'committed') {
          this.persistKickoffExecutionSettled(runId, kActionId);
        } else {
          const settledRecord: PersistedKickoffRecord = {
            ...kRec,
            state: preOutcome?.action.terminalResult?.state === 'finished' ? 'committed' : 'failed',
            ...(kActionId ? { sendActionId: kActionId } : {}),
            ...(kSessionId ? { managedSessionId: kSessionId } : {}),
            executionSettled: true,
            reconciledAt: nowIso,
          };
          this.db.transaction((raw) => writeMetaJson(raw, `${META_KICKOFF_PREFIX}${runId}`, settledRecord));
          this.settleOutboxBestEffort(
            kRec.operationId,
            preOutcome?.action.terminalResult?.state === 'finished' ? 'completed' : 'failed',
            stopReason,
            nowMs,
          );
        }
      } else if (!hasInFlightKickoffReservation || kActionId) {
        if (kSessionId) {
          const entry = targetsBySession.get(kSessionId) ?? {
            agentIds: new Set<string>(),
            dispatches: [],
            wakes: [],
            actionIds: new Set<string>(),
          };
          entry.agentIds.add(kRec.leadAgentId);
          if (kActionId) entry.actionIds.add(kActionId);
          entry.kickoff = {
            record: kRec,
            ...(kActionId ? { actionId: kActionId } : {}),
            alreadyUncertain: kRec.state === 'submitting' || kRec.state === 'uncertain' || kickoffStatus.uncertain,
          };
          targetsBySession.set(kSessionId, entry);
        } else {
          unconfirmedAgentIds.add(kRec.leadAgentId);
        }
      }
    }

    const interruptedAgentIds = new Set<string>();
    const interruptedSessionIds: string[] = [];

    await Promise.allSettled(
      [...targetsBySession.entries()].map(async ([sessionId, entry]) => {
        for (const actionId of entry.actionIds) {
          try {
            managed?.cancel?.(actionId);
          } catch {
            // Action may already be running; interrupt below handles live turns.
          }
        }
        const sessionObj = sessions.find((s) => s.id === sessionId);
        const ownedByOtherRun = this.isSessionActivelyOwnedByOtherRun(sessionId, runId);
        const hasAlreadyUncertain = entry.dispatches.some((d) => d.alreadyUncertain) || Boolean(entry.kickoff?.alreadyUncertain);

        // Fail-closed default: stop is unconfirmed until interrupt succeeds or session is confirmed idle.
        let outcome: 'ended' | 'unconfirmed' = 'unconfirmed';
        let confirmedByInterrupt = false;
        let detailReason = stopReason;

        if (ownedByOtherRun) {
          detailReason = `${stopReason} (session owned by another active run; skipped cross-run interrupt)`;
          for (const aid of entry.agentIds) unconfirmedAgentIds.add(aid);
        } else if (!managed || typeof managed.interrupt !== 'function') {
          detailReason = `${stopReason} (managed interrupt unavailable; execution stop unconfirmed)`;
          for (const aid of entry.agentIds) unconfirmedAgentIds.add(aid);
        } else {
          try {
            const interruptRes = await managed.interrupt(sessionId, 'Swarm Stop');
            if (isInterruptUnconfirmedResult(interruptRes) || await interruptStillPending(managed, sessionId)) {
              detailReason = `${stopReason} (interrupt receipt unconfirmed)`;
              for (const aid of entry.agentIds) unconfirmedAgentIds.add(aid);
            } else {
              outcome = 'ended';
              confirmedByInterrupt = true;
              interruptedSessionIds.push(sessionId);
              for (const aid of entry.agentIds) interruptedAgentIds.add(aid);
            }
          } catch (err) {
            const confirmedIdleSession = sessionObj !== undefined && sessionObj.execution === 'idle';
            if (
              isNoActiveTurnConflict(err)
              && !isSessionCustodyUncertain(sessionObj) && resourcesReleased(managed, sessionId)
              && (!hasAlreadyUncertain || confirmedIdleSession)
            ) {
              outcome = 'ended';
              confirmedByInterrupt = confirmedIdleSession;
            } else {
              detailReason = `${stopReason} (interrupt failed or custody uncertain)`;
              for (const aid of entry.agentIds) unconfirmedAgentIds.add(aid);
            }
          }
        }

        for (const m of mail.filter(item => entry.agentIds.has(item.agentId))) {
          if (outcome === 'ended' && !this.mailbox.isSubmitting(m.operationId)) this.settleOutboxBestEffort(m.operationId, 'failed', stopReason, nowMs);
          else unconfirmedAgentIds.add(m.agentId);
        }
        if (outcome === 'ended') for (const w of entry.wakes) this.forgetWake(w);
        if (outcome !== 'ended' && entry.wakes.length > 0) {
          remainingUnconfirmedWakes.push(...entry.wakes);
        }

        if (entry.kickoff) {
          const postOutcome = entry.kickoff.actionId ? safeActionOutcome(managed, entry.kickoff.actionId) : undefined;
          const postVerifiedTerminal = isVerifiedTerminalOutcome(postOutcome, sessionId) && resourcesReleased(managed, sessionId);
          const postUncertain = isUncertainOutcome(postOutcome);
          const kickoffSettled = !hasInFlightKickoffReservation && (
            postVerifiedTerminal
            || (!entry.kickoff.alreadyUncertain && outcome === 'ended' && confirmedByInterrupt && !postUncertain)
          );
          if (kickoffSettled) {
            if (entry.kickoff.record.state === 'committed') {
              this.persistKickoffExecutionSettled(runId, entry.kickoff.actionId);
            } else {
              const settledRecord: PersistedKickoffRecord = {
                ...entry.kickoff.record,
                state: 'failed',
                ...(entry.kickoff.actionId ? { sendActionId: entry.kickoff.actionId } : {}),
                managedSessionId: sessionId,
                executionSettled: true,
                reconciledAt: nowIso,
                error: detailReason,
              };
              this.db.transaction((raw) => writeMetaJson(raw, `${META_KICKOFF_PREFIX}${runId}`, settledRecord));
              this.settleOutboxBestEffort(entry.kickoff.record.operationId, 'failed', detailReason, nowMs);
            }
          } else {
            unconfirmedAgentIds.add(entry.kickoff.record.leadAgentId);
            if (entry.kickoff.record.state === 'submitting' && !hasInFlightKickoffReservation) {
              this.persistKickoffUncertain(runId, detailReason, entry.kickoff.actionId);
              this.settleOutboxBestEffort(entry.kickoff.record.operationId, 'uncertain', detailReason, nowMs);
            }
          }
        }

        for (const d of entry.dispatches) {
          const dispatchOutcome: 'ended' | 'unconfirmed' = d.submitting || (d.alreadyUncertain && !confirmedByInterrupt)
            ? 'unconfirmed'
            : outcome;
          this.finalizeStoppedDispatch(d.id, d.opId, dispatchOutcome, detailReason, nowMs);
          if (dispatchOutcome === 'ended') {
            confirmedStoppedDispatchIds.push(d.id);
          } else {
            unconfirmedDispatchIds.add(d.id);
            unconfirmedAgentIds.add(d.agentId);
          }
        }
      }),
    );

    if (remainingUnconfirmedWakes.length > 0) {
      this.activeWakeTurns.set(runId, remainingUnconfirmedWakes.map(w => ({ ...w, unconfirmed: true })));
    }
    if (unconfirmedDispatchIds.size) this.recoverManagedTurns();

    const updatedRun = this.runs.getRun(runId)!;
    const unconfirmedDispatchList = [...unconfirmedDispatchIds];
    const unconfirmedAgentList = [...unconfirmedAgentIds];
    const hasRemainingCustody = this.hasActiveOrUncertainCustody(runId);
    const stopState: StopRunResult['stopState'] = unconfirmedDispatchList.length > 0
      || unconfirmedAgentList.length > 0
      || hasRemainingCustody
      ? 'stop_unconfirmed'
      : 'stopped';

    // BB-4: Release team engine fence ONLY when stopState === 'stopped' and zero active/pending/uncertain custody remains!
    if (stopState === 'stopped') {
      this.engineGuard?.releaseRun('v2', runId);
    } else {
      const teamId = this.getRunTeamId(runId);
      if (teamId) {
        this.engineGuard?.markCustodyState(teamId, 'v2', runId, 'stop_unconfirmed', stopReason, nowIso);
      }
    }

    return {
      run: updatedRun,
      alreadyStopped,
      stopState,
      stoppedDispatchIds: confirmedStoppedDispatchIds,
      unconfirmedDispatchIds: unconfirmedDispatchList,
      interruptedAgentIds: [...interruptedAgentIds],
      interruptedSessionIds,
      cancelledTaskIds: phase1.cancelledTaskIds,
      cancelledOutboxOperationIds: phase1.cancelledOutboxOperationIds,
      unconfirmedAgentIds: unconfirmedAgentList,
    };
  }

  async stopAgent(
    runId: string,
    agentId: string,
    options: { readonly reason?: string; readonly nowMs?: number } = {},
  ): Promise<StopAgentResult> {
    // Stop Agent suspends only this participant. Independent tokens keep overlapping stops fenced
    // until the last interrupt settles. Removal uses a durable fence instead.
    const aliases = listAgentIdAliases(agentId, this.getManaged?.()?.list() ?? [], this.wakeNegotiator);
    const stop = { runId, aliases: new Set(aliases) };
    this.participantStops.add(stop);
    try {
      return await this.stopParticipant(runId, agentId, options);
    } finally {
      this.participantStops.delete(stop);
    }
  }

  private async stopParticipant(
    runId: string,
    agentId: string,
    options: { readonly reason?: string; readonly nowMs?: number },
    retire?: (raw: DatabaseSync, aliases: readonly string[], nowIso: string) => void,
  ): Promise<StopAgentResult> {
    const run = this.runs.getRun(runId);
    if (!run) {
      throw new DispatchCoordinatorError('NOT_FOUND', `Run not found: ${runId}`);
    }
    const managed = this.getManaged?.();
    const sessions = managed?.list() ?? [];
    const resolvedSession = resolvePersistentAgentId(agentId, sessions, this.wakeNegotiator);
    if (!resolvedSession.ok && resolvedSession.reason === 'ambiguous') {
      throw new DispatchCoordinatorError(
        'CONFLICT',
        formatAmbiguousAgentIdError(agentId, resolvedSession.candidates),
      );
    }
    const aliases = listAgentIdAliases(agentId, sessions, this.wakeNegotiator);
    if (aliases.length === 0) {
      throw new DispatchCoordinatorError('INVALID_INPUT', 'agentId must be non-empty.');
    }
    const aliasSet = new Set(aliases);
    const liveSession = resolvedSession.ok ? resolvedSession.session : undefined;
    const canonicalId = liveSession ? toPersistentAgentId(liveSession.id) : toPersistentAgentId(agentId);

    const nowMs = this.nowMs(options.nowMs);
    const nowIso = new Date(nowMs).toISOString();
    const stopReason = redactSecrets(options.reason?.trim() || 'Agent stopped by owner.').slice(0, 300);

    const placeholders = aliases.map(() => '?').join(', ');
    const cancelledOutboxOperationIds: string[] = [];
    const affectedTaskIds: string[] = [];

    const mail = this.pendingMail(runId).filter(m => aliasSet.has(m.agentId));
    const kickoff = this.probeAndUpdateKickoffSettlement(runId);
    const lead = kickoff.active && kickoff.record && aliasSet.has(kickoff.record.leadAgentId) ? kickoff.record : undefined;
    const kickoffSending = Boolean(lead && this.getPendingCount(this.pendingKickoffReservations, runId));
    const { activeDispatchRows, matchingWakes, submitting } = this.db.transaction((raw) => {
      const activeDispatchRows = raw
        .prepare(
          `SELECT id, task_id, agent_id, operation_id, result_state, execution_state, resource_state
           FROM dispatches
           WHERE run_id = ? AND agent_id IN (${placeholders})
             AND (
               result_state = 'pending'
               OR execution_state IN ('pending', 'running', 'uncertain')
               OR resource_state != 'resources_released'
             )`,
        )
        .all(runId, ...aliases) as Array<{
        id: string;
        task_id: string | null;
        agent_id: string;
        operation_id: string;
        result_state: string;
        execution_state: string;
        resource_state: string;
      }>;

      const assignedTasks = raw
        .prepare(`SELECT id, status FROM tasks WHERE run_id = ? AND
          (assigned_agent_id IN (${placeholders}) OR id IN
            (SELECT task_id FROM dispatches WHERE run_id = ? AND agent_id IN (${placeholders})
              AND (result_state = 'pending' OR execution_state != 'execution_ended' OR resource_state != 'resources_released')))
          AND NOT EXISTS (SELECT 1 FROM dispatches done WHERE done.task_id=tasks.id
            AND done.result_state='succeeded' AND done.resource_state!='resources_released')
          AND NOT EXISTS (SELECT 1 FROM dispatches d WHERE d.task_id = tasks.id AND d.agent_id NOT IN (${placeholders})
            AND (d.result_state = 'pending' OR d.execution_state != 'execution_ended' OR d.resource_state != 'resources_released'))`)
        .all(runId, ...aliases, runId, ...aliases, ...aliases) as Array<{ id: string; status: string }>;

      const isCoordinator = run.coordinatorAgentId !== undefined && aliasSet.has(run.coordinatorAgentId);
      const isBoundToRun = this.listRunAgents(runId).some((b) => aliasSet.has(b.agentId) || aliasSet.has(b.managedSessionId));
      const knownWakes = [...(this.activeWakeTurns.get(runId) ?? []), ...this.storedWakes(runId)];
      const matchingWakes = [...new Map(knownWakes.filter(w => aliasSet.has(w.agentId) || aliasSet.has(w.managedSessionId))
        .map(w => [w.actionId, w])).values()];
      const alreadyRemoved = this.isAgentRemovedFromRun(runId, agentId);

      if (
        activeDispatchRows.length === 0
        && assignedTasks.length === 0
        && !isCoordinator
        && !isBoundToRun
        && matchingWakes.length === 0
        && !mail.length && !lead
        && !alreadyRemoved
      ) {
        throw new DispatchCoordinatorError('NOT_FOUND', `Agent ${agentId} is not part of run ${runId}.`);
      }

      // Keep the original successful result and the worker fence until its
      // actual release. Only an explicit opt-out needs a delayed task reset.
      raw.prepare(`INSERT INTO metadata(key, value)
        SELECT ? || d.id, json_object('operationId', d.operation_id, 'fencingEpoch', o.fencing_epoch, 'taskId', d.task_id)
        FROM dispatches d JOIN outbox o ON o.operation_id=d.operation_id
        WHERE d.run_id=? AND d.agent_id IN (${placeholders}) AND d.task_id IS NOT NULL
          AND d.result_state='succeeded' AND d.execution_state='execution_ended' AND d.resource_state!='resources_released'
          AND o.kind='task_dispatch' AND json_valid(o.payload_json) AND json_extract(o.payload_json,'$.dispatchId')=d.id
          AND json_type(o.payload_json,'$.payload.completeTaskOnSuccess')='false'
        ON CONFLICT(key) DO NOTHING`).run(META_STOP_AFTER_RELEASE, runId, ...aliases);

      const submitting = new Set(activeDispatchRows.filter(d =>
        this.submittingDispatches.has(d.id) || this.outbox.getByOperationId(d.operation_id)?.state === 'submitting',
      ).map(d => d.id));
      for (const d of activeDispatchRows) {
        if (d.result_state === 'pending') {
          raw
            .prepare("UPDATE dispatches SET result_state = 'cancelled', error = COALESCE(error, ?), updated_at = ? WHERE id = ?")
            .run(stopReason, nowIso, d.id);
        }
        const res = raw
          .prepare(
            `UPDATE outbox
             SET state = 'cancelled', lease_owner = NULL, lease_until = NULL, error = COALESCE(error, ?), updated_at = ?
             WHERE operation_id = ? AND state = 'reserved'`,
          )
          .run(stopReason, nowIso, d.operation_id);
        if (res.changes > 0) cancelledOutboxOperationIds.push(d.operation_id);
      }

      for (const t of assignedTasks) {
        if (t.status === 'in_progress') {
          raw
            .prepare("UPDATE tasks SET status = 'ready', updated_at = ? WHERE id = ? AND status = 'in_progress'")
            .run(nowIso, t.id);
          affectedTaskIds.push(t.id);
        }
      }
      // Retire membership and reserved work atomically before any external cancellation or interrupt.
      // Persist before the first await. A restart must see the same refusal as
      // an interleaving call, even when no task dispatch belongs to this turn.
      for (const w of matchingWakes) if (!w.messageId.startsWith(KICKOFF_OPERATION_PREFIX)) this.saveWake(w, true);
      for (const m of mail) {
        raw.prepare("UPDATE outbox SET state = 'uncertain', error = ?, updated_at = ? WHERE operation_id = ? AND state = 'submitting'")
          .run(stopReason, nowIso, m.operationId);
      }
      if (lead) {
        writeMetaJson(raw, META_KICKOFF_PREFIX + runId, { ...lead, state: 'uncertain', executionSettled: false, stopRequested: true, error: stopReason });
        raw.prepare("UPDATE outbox SET state = 'uncertain', error = ?, updated_at = ? WHERE operation_id = ? AND state = 'submitting'")
          .run(stopReason, nowIso, lead.operationId);
      }
      retire?.(raw, aliases, nowIso);
      return { activeDispatchRows, matchingWakes, submitting };
    });

    const actionIds = new Set<string>();
    if (lead && kickoff.resolvedActionId) actionIds.add(kickoff.resolvedActionId);
    let targetSessionId = liveSession?.id ?? lead?.managedSessionId;
    for (const d of activeDispatchRows) {
      const tracked = this.activeDispatches.get(d.id);
      if (d.result_state !== 'succeeded') this.activeDispatches.delete(d.id);
      if (tracked?.actionId) actionIds.add(tracked.actionId);
      if (!targetSessionId && tracked?.managedSessionId) targetSessionId = tracked.managedSessionId;
    }
    if (matchingWakes.length > 0) {
      for (const w of matchingWakes) {
        actionIds.add(w.actionId);
        if (!targetSessionId) targetSessionId = w.managedSessionId;
      }
      const remainingWakes = (this.activeWakeTurns.get(runId) ?? []).filter((w) => !aliasSet.has(w.agentId));
      if (remainingWakes.length === 0) this.activeWakeTurns.delete(runId);
      else this.activeWakeTurns.set(runId, remainingWakes);
    }

    for (const actionId of actionIds) {
      try {
        managed?.cancel?.(actionId);
      } catch {
        // Already running; interrupt below handles live turn.
      }
    }

    const hasOwnedActiveWork = activeDispatchRows.length > 0 || matchingWakes.length > 0 || mail.length > 0 || Boolean(lead);
    const hasAlreadyUncertain = Boolean(lead || mail.length || matchingWakes.some(w => w.unconfirmed)) || activeDispatchRows.some(
      (d) => d.execution_state === 'uncertain' || d.resource_state === 'release_unconfirmed',
    );

    let interruptedTurn = false;
    let interruptedConfirmation: StopAgentResult['interruptedConfirmation'] = hasOwnedActiveWork ? 'unconfirmed' : 'not_running';
    let dispatchOutcome: 'ended' | 'unconfirmed' = hasOwnedActiveWork ? 'unconfirmed' : 'ended';
    let detailReason = stopReason;

    // Owned-work boundary: ONLY interrupt the live session when THIS run owns active work on it
    // AND no other active run currently owns that live session.
    if (hasOwnedActiveWork) {
      if (!targetSessionId) {
        detailReason = `${stopReason} (session unresolvable; execution stop unconfirmed)`;
      } else if (this.isSessionActivelyOwnedByOtherRun(targetSessionId, runId)) {
        detailReason = `${stopReason} (session owned by another active run; skipped cross-run interrupt)`;
      } else if (!managed || typeof managed.interrupt !== 'function') {
        detailReason = `${stopReason} (managed interrupt unavailable; execution stop unconfirmed)`;
      } else {
        try {
          const interruptRes = await managed.interrupt(targetSessionId, 'Swarm Stop Agent');
          if (isInterruptUnconfirmedResult(interruptRes) || await interruptStillPending(managed, targetSessionId)) {
            interruptedTurn = false;
            interruptedConfirmation = 'unconfirmed';
            dispatchOutcome = 'unconfirmed';
            detailReason = `${stopReason} (interrupt receipt unconfirmed)`;
          } else {
            interruptedTurn = true;
            interruptedConfirmation = 'interrupted';
            dispatchOutcome = 'ended';
          }
        } catch (err) {
          if (isNoActiveTurnConflict(err) && !isSessionCustodyUncertain(liveSession) && resourcesReleased(managed, targetSessionId) && (!hasAlreadyUncertain || liveSession?.execution === 'idle')) {
            interruptedConfirmation = 'not_running';
            dispatchOutcome = 'ended';
          } else {
            interruptedConfirmation = 'unconfirmed';
            dispatchOutcome = 'unconfirmed';
            detailReason = `${stopReason} (interrupt failed or custody uncertain)`;
          }
        }
      }
    }

    const confirmedStoppedDispatchIds: string[] = [];
    const unconfirmedDispatchIds: string[] = [];

    for (const d of activeDispatchRows) {
      const current = this.runs.getDispatch(d.id);
      const settled = current?.executionState === 'execution_ended' && current.resourceState === 'resources_released';
      const outcomeForRow = settled ? 'ended' : submitting.has(d.id) ? 'unconfirmed' : dispatchOutcome;
      this.finalizeStoppedDispatch(d.id, d.operation_id, outcomeForRow, detailReason, nowMs);
      if (outcomeForRow === 'ended') {
        confirmedStoppedDispatchIds.push(d.id);
      } else {
        unconfirmedDispatchIds.push(d.id);
      }
    }

    const wakeSending = mail.some(m => this.mailbox.isSubmitting(m.operationId));
    if (dispatchOutcome === 'ended') {
      for (const w of matchingWakes) this.forgetWake(w);
      for (const m of mail) if (!this.mailbox.isSubmitting(m.operationId)) this.settleOutboxBestEffort(m.operationId, 'failed', stopReason, nowMs);
      if (lead && !kickoffSending && readMetaJson<PersistedKickoffRecord>(this.db.rawDb, META_KICKOFF_PREFIX + runId)?.operationId === lead.operationId) {
        writeMetaJson(this.db.rawDb, META_KICKOFF_PREFIX + runId, { ...lead, state: 'failed', executionSettled: true, error: stopReason });
        this.settleOutboxBestEffort(lead.operationId, 'failed', stopReason, nowMs);
      }
    }
    if (dispatchOutcome !== 'ended' && matchingWakes.length) {
      const unresolved = matchingWakes.map(w => ({ ...w, unconfirmed: true }));
      this.activeWakeTurns.set(runId, [...(this.activeWakeTurns.get(runId) ?? []), ...unresolved]);
      this.ensureManagedListener();
    }
    if (unconfirmedDispatchIds.length) this.recoverManagedTurns();
    const stopState: StopAgentResult['stopState'] = unconfirmedDispatchIds.length > 0 || interruptedConfirmation === 'unconfirmed'
      || wakeSending || kickoffSending
      ? 'stop_unconfirmed'
      : 'stopped';
    return {
      runId,
      agentId: canonicalId,
      ...(targetSessionId ? { managedSessionId: targetSessionId } : {}),
      stopState,
      stoppedDispatchIds: confirmedStoppedDispatchIds,
      unconfirmedDispatchIds,
      interruptedTurn,
      interruptedConfirmation,
      cancelledOutboxOperationIds,
      affectedTaskIds,
    };
  }

  async removeAgent(
    runId: string,
    agentId: string,
    options: { readonly reason?: string; readonly nowMs?: number } = {},
  ): Promise<RemoveAgentResult> {
    let cleanup!: { mergedRemoved: string[]; unassignedTaskIds: string[]; clearedCoordinator: boolean; expiredMailboxIds: string[] };
    const stopResult = await this.stopParticipant(runId, agentId, {
      reason: options.reason ?? 'Agent removed from run by owner.',
      nowMs: options.nowMs,
    }, (raw, aliases, nowIso) => {
      const aliasSet = new Set(aliases);
      const placeholders = aliases.map(() => '?').join(', ');
      const existingRemoved = readMetaJson<string[]>(raw, `${META_REMOVED_PREFIX}${runId}`) ?? [];
      const mergedRemoved = [...new Set([...existingRemoved, ...aliases])];
      writeMetaJson(raw, `${META_REMOVED_PREFIX}${runId}`, mergedRemoved);

      const existingBindings = readMetaJson<RunAgentBinding[]>(raw, `${META_AGENTS_PREFIX}${runId}`) ?? [];
      if (existingBindings.length > 0) {
        const remainingBindings = existingBindings.filter(
          (b) => !aliasSet.has(b.agentId) && !aliasSet.has(b.managedSessionId),
        );
        if (remainingBindings.length !== existingBindings.length) {
          // A removed worker is no longer required, and its slot cannot silently become a fresh worker or helper.
          // The coordinator stays mandatory. Only an explicit lead assignment can fill that position again.
          const review = readMetaJson<SwarmRunMeta>(raw, META_RUN_META_PREFIX + runId)?.reviewed;
          if (review) {
            const retired = readMetaJson<RetiredPositions>(raw, META_RETIRED_PREFIX + runId) ?? { slots: [], helpers: 0 };
            for (const b of existingBindings) {
              if (remainingBindings.includes(b)) continue;
              const slot = b.reviewedSlot ?? review.roster.findIndex(p => p.sessionId === b.managedSessionId);
              if (slot > 0 && !retired.slots.includes(slot)) retired.slots.push(slot);
              if (b.reviewedHelper) retired.helpers++;
            }
            writeMetaJson(raw, META_RETIRED_PREFIX + runId, retired);
          }
          writeMetaJson(raw, `${META_AGENTS_PREFIX}${runId}`, remainingBindings);
        }
      }

      const tasksToUnassign = raw
        .prepare(
          `SELECT id FROM tasks
           WHERE run_id = ? AND assigned_agent_id IN (${placeholders})
             AND status NOT IN ('completed', 'failed', 'cancelled')`,
        )
        .all(runId, ...aliases) as Array<{ id: string }>;
      const unassignedTaskIds = tasksToUnassign.map((t) => t.id);
      if (unassignedTaskIds.length > 0) {
        raw
          .prepare(
            `UPDATE tasks
             SET assigned_agent_id = NULL,
                 status = CASE WHEN status = 'in_progress' THEN 'ready' ELSE status END,
                 updated_at = ?
             WHERE run_id = ? AND assigned_agent_id IN (${placeholders})
               AND status NOT IN ('completed', 'failed', 'cancelled')`,
          )
          .run(nowIso, runId, ...aliases);
      }

      const runRow = raw.prepare('SELECT coordinator_agent_id FROM runs WHERE id = ?').get(runId) as
        | { coordinator_agent_id: string | null }
        | undefined;
      let clearedCoordinator = false;
      if (runRow?.coordinator_agent_id && aliasSet.has(runRow.coordinator_agent_id)) {
        raw.prepare('UPDATE runs SET coordinator_agent_id = NULL, updated_at = ? WHERE id = ?').run(nowIso, runId);
        clearedCoordinator = true;
      }

      const pendingMail = raw
        .prepare(
          `SELECT id, operation_id FROM mailbox
           WHERE run_id = ? AND recipient_agent_id IN (${placeholders}) AND status = 'pending'`,
        )
        .all(runId, ...aliases) as Array<{ id: string; operation_id: string | null }>;
      const expiredMailboxIds = pendingMail.map((m) => m.id);
      if (expiredMailboxIds.length > 0) {
        raw
          .prepare(
            `UPDATE mailbox SET status = 'expired'
             WHERE run_id = ? AND recipient_agent_id IN (${placeholders}) AND status = 'pending'`,
          )
          .run(runId, ...aliases);
        for (const m of pendingMail) {
          if (!m.operation_id) continue;
          raw
            .prepare(
              `UPDATE outbox
               SET state = 'cancelled', lease_owner = NULL, lease_until = NULL,
                   error = COALESCE(error, 'Recipient agent removed from run'), updated_at = ?
               WHERE operation_id = ? AND state = 'reserved'`,
            )
            .run(nowIso, m.operation_id);
        }
      }

      cleanup = { mergedRemoved, unassignedTaskIds, clearedCoordinator, expiredMailboxIds };
    });

    return {
      runId,
      agentId: stopResult.agentId,
      removed: true,
      stopResult,
      unassignedTaskIds: cleanup.unassignedTaskIds,
      clearedCoordinator: cleanup.clearedCoordinator,
      expiredMailboxIds: cleanup.expiredMailboxIds,
      removedAgentIds: cleanup.mergedRemoved,
    };
  }

  private finalizeStoppedDispatch(
    dispatchId: string,
    operationId: string,
    outcome: 'ended' | 'unconfirmed',
    reason: string,
    nowMs: number,
  ): void {
    const current = this.runs.getDispatch(dispatchId);
    if (current?.resultState === 'succeeded' && current.executionState === 'execution_ended') {
      // Stop can race the independent release receipt. Preserve proven work and
      // let the normal release path finish the task and the same outbox item.
      const turn = this.activeDispatches.get(dispatchId);
      if (outcome === 'ended' && turn) this.settleManagedTurn(turn, this.getManaged?.());
      return;
    }
    if (current) {
      try {
        if (outcome === 'ended') {
          if (current.executionState !== 'execution_ended') {
            this.runs.updateExecutionState(dispatchId, 'execution_ended', { error: reason, nowMs });
          }
          if (current.resourceState !== 'resources_released') {
            this.runs.updateResourceState(dispatchId, 'resources_released', { nowMs });
          }
        } else {
          if (current.executionState === 'pending' || current.executionState === 'running') {
            this.runs.updateExecutionState(dispatchId, 'uncertain', { error: reason, nowMs });
          }
          if (current.resourceState === 'held') {
            this.runs.updateResourceState(dispatchId, 'release_unconfirmed', { error: reason, nowMs });
          }
        }
      } catch {
        // Dispatch may have already reached terminal execution/resource state.
      }
    }
    this.settleOutboxBestEffort(operationId, outcome === 'ended' ? 'failed' : 'uncertain', reason, nowMs);
  }

  // --- Requirement 5 (Must-Hold 4): Startup 5-point outbox + dispatch crash reconciliation ---

  async reconcileDispatchesOnStartup(
    queryHostOperation: HostOperationQueryFn,
    options: ReconcileOptions = {},
  ): Promise<ReconciliationReport> {
    const nowMs = this.nowMs(options.nowMs);
    this.recovering = true;
    try {
      return await this.reconcileOperations(queryHostOperation, options, nowMs);
    } finally {
      this.recovering = false;
    }
  }

  private async reconcileOperations(queryHostOperation: HostOperationQueryFn, options: ReconcileOptions, nowMs: number): Promise<ReconciliationReport> {
    this.restoreFailedProvisions();
    const owned = this.recoverManagedTurns();
    const previous = [...owned].map(id => this.outbox.getByOperationId(id)!);
    const report = await this.outbox.reconcileOnStartup(queryHostOperation, {
      ...options,
      reconciledByOwner: item => owned.has(item.operationId) || Boolean(options.reconciledByOwner?.(item)),
      nowMs,
      isScopeStopped: (scope, item) => {
        if (options.isScopeStopped?.(scope, item)) return true;
        try {
          const parsed = JSON.parse(item.payloadJson) as { runId?: unknown };
          if (typeof parsed.runId === 'string' && this.isRunStopped(parsed.runId)) {
            return true;
          }
        } catch {
          // Non-JSON payload
        }
        return false;
      },
    });

    // New and legacy managed sends use exact managed action evidence, even if
    // the old lease has time left. Startup only reserves notifications.
    for (const turn of this.activeDispatches.values()) {
      if (owned.has(turn.operationId)) this.settleManagedTurn(turn, this.getManaged?.());
    }
    this.pruneSettledWakeTurns();

    // Reflect reconciled outbox states onto corresponding dispatches so UI & dispatch guards see explicit 'uncertain'.
    for (const action of report.reconciled) {
      const dispatch = this.runs.getDispatchByOperationId(action.operationId);
      if (!dispatch) continue;
      try {
        if (action.nextState === 'uncertain') {
          if (dispatch.executionState === 'pending' || dispatch.executionState === 'running') {
            this.runs.updateExecutionState(dispatch.id, 'uncertain', {
              error: `Outbox operation ${action.operationId} reconciled as uncertain (hostStatus=${action.hostStatus})`,
              nowMs,
            });
          }
        } else if (action.nextState === 'cancelled') {
          if (dispatch.resultState === 'pending') {
            this.runs.recordResult(dispatch.id, 'cancelled', { error: 'Cancelled on startup reconciliation', nowMs });
          }
          if (dispatch.executionState !== 'execution_ended') {
            this.runs.updateExecutionState(dispatch.id, 'execution_ended', { nowMs });
          }
          if (dispatch.resourceState !== 'resources_released') {
            this.runs.updateResourceState(dispatch.id, 'resources_released', { nowMs });
          }
        } else if (action.nextState === 'failed') {
          if (dispatch.resultState === 'pending') {
            this.runs.recordResult(dispatch.id, 'failed', { error: 'Host reported operation failed', nowMs });
          }
          if (dispatch.executionState !== 'execution_ended') {
            this.runs.updateExecutionState(dispatch.id, 'execution_ended', { nowMs });
          }
          if (dispatch.resourceState !== 'resources_released') {
            this.runs.updateResourceState(dispatch.id, 'resources_released', { nowMs });
          }
        }
      } catch {
        // Dispatch already transitioned by caller commit hook.
      }
    }

    // BB-4: Restore/reconcile persisted team engine fences from SQLite runs/dispatches so active
    // and uncertain (`stop_unconfirmed`) fences survive restarts cleanly.
    this.syncTeamEngineFences(nowMs);
    // Report specialized managed reconciliation alongside the generic host pass.
    // Any unresolved cleanup still requires attention, even with a known result.
    const combined = { ...report };
    for (const before of previous) {
      const item = this.outbox.getByOperationId(before.operationId)!;
      const dispatch = this.runs.getDispatchByOperationId(item.operationId)!;
      const manual = item.state === 'uncertain' || dispatch.executionState === 'uncertain'
        || dispatch.resourceState === 'release_unconfirmed';
      if (manual) {
        combined.manualResolutionRequired.push(item);
        combined.remainedUncertain++;
      } else if (item.state === 'completed') combined.adoptedCompleted++;
      else if (item.state === 'acknowledged') combined.adoptedAcknowledged++;
      else if (item.state === 'failed') combined.markedFailed++;
      combined.reconciled.push({ operationId: item.operationId, previousState: before.state, nextState: item.state,
        hostStatus: manual ? 'unknown' : item.state === 'completed' ? 'completed' : item.state === 'acknowledged' ? 'running'
          : dispatch.resultState === 'cancelled' ? 'cancelled' : 'failed', requiresManualResolution: manual });
    }
    return combined;
  }

  /**
   * Surfaces every explicit `'uncertain'` dispatch and `'uncertain'` outbox operation as a sanitized
   * card payload so UI surfaces can render an explicit "uncertain" card without leaking secrets.
   */
  listUncertainItems(limit = 50): SwarmUncertainCard[] {
    const cards: SwarmUncertainCard[] = [];
    const seenOps = new Set<string>();

    const recoveryItems = this.runs.listDispatchesNeedingRecovery().slice(0, limit);
    for (const item of recoveryItems) {
      if (!item.executionUncertain && !item.resourceReleaseUnconfirmed) continue;
      seenOps.add(item.dispatch.operationId);
      cards.push({
        kind: 'dispatch',
        state: 'uncertain',
        operationId: item.dispatch.operationId,
        dispatchId: item.dispatch.id,
        ...(item.dispatch.runId ? { runId: item.dispatch.runId } : {}),
        ...(item.dispatch.taskId ? { taskId: item.dispatch.taskId } : {}),
        agentId: item.dispatch.agentId,
        reason: redactSecrets(
          item.dispatch.error
            ?? (item.executionUncertain ? 'Execution outcome is uncertain; manual reconciliation required.' : 'Resource release unconfirmed.'),
        ).slice(0, 300),
        updatedAt: item.dispatch.updatedAt,
      });
    }

    const uncertainOutbox = this.outbox.listUncertain();
    for (const ob of uncertainOutbox) {
      if (cards.length >= limit) break;
      if (seenOps.has(ob.operationId)) continue;
      seenOps.add(ob.operationId);
      let obRunId = extractRunIdFromKickoffOpId(ob.operationId);
      let obAgentId: string | undefined;
      if (!obRunId) {
        try {
          const parsed = JSON.parse(ob.payloadJson) as { runId?: unknown; leadAgentId?: unknown; agentId?: unknown };
          if (typeof parsed.runId === 'string' && parsed.runId.trim()) obRunId = parsed.runId.trim();
          if (typeof parsed.leadAgentId === 'string' && parsed.leadAgentId.trim()) obAgentId = parsed.leadAgentId.trim();
          else if (typeof parsed.agentId === 'string' && parsed.agentId.trim()) obAgentId = parsed.agentId.trim();
        } catch {
          // Non-JSON payload
        }
      }
      cards.push({
        kind: 'outbox',
        state: 'uncertain',
        operationId: ob.operationId,
        ...(obRunId ? { runId: obRunId } : {}),
        ...(obAgentId ? { agentId: obAgentId } : {}),
        orderingScope: ob.orderingScope,
        reason: redactSecrets(ob.error ?? 'Outbox operation outcome is uncertain; manual reconciliation required.').slice(0, 300),
        updatedAt: ob.updatedAt,
      });
    }

    if (cards.length < limit) {
      const kickoffRows = this.db.rawDb
        .prepare("SELECT key, value FROM metadata WHERE key LIKE 'orch_v2:kickoff:%'")
        .all() as Array<{ key: string; value: string }>;
      for (const row of kickoffRows) {
        if (cards.length >= limit) break;
        let parsed: PersistedKickoffRecord;
        try {
          parsed = JSON.parse(row.value) as PersistedKickoffRecord;
        } catch {
          continue;
        }
        if (parsed.state !== 'uncertain') continue;
        const opId = parsed.operationId || `${KICKOFF_OPERATION_PREFIX}${parsed.runId}`;
        if (seenOps.has(opId)) continue;
        seenOps.add(opId);
        cards.push({
          kind: 'outbox',
          state: 'uncertain',
          operationId: opId,
          runId: parsed.runId,
          agentId: parsed.leadAgentId,
          orderingScope: `${KICKOFF_OPERATION_PREFIX}${parsed.runId}`,
          reason: redactSecrets(parsed.error ?? 'Lead kickoff outcome is uncertain; manual reconciliation required.').slice(0, 300),
          updatedAt: parsed.reconciledAt ?? parsed.startedAt,
        });
      }
    }

    return cards;
  }
}
