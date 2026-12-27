import type {
  ConversationWakeBridge,
  NativeWorkspaceOverviewSnapshot,
  ReviewFindingRouteResult,
  ReviewFindingRouteToAgentRequest,
  ReviewFindingRouteToIssueRequest,
  ReviewFindingRoutingAdapter,
  WakeDispatchAdapter,
} from '../../../shared/native-architecture-contracts.js';
import { redactSecrets } from '../../agents/redact.js';
import type { LatticeDb } from '../../db/lattice-db.js';
import {
  TransactionalOutbox,
  type HostOperationQueryFn,
  type ReconcileOptions,
  type ReconciliationReport,
} from '../../db/outbox.js';
import type { TeamEngineExclusionGuard } from '../engine-guard.js';
import type { OrchestrationRunRecord } from '../../../shared/runtime-contract-v2.js';
import { DecisionLedger, ReviewService, type HumanOwnerVerifier } from './decision-ledger.js';
import {
  DispatchCoordinatorError,
  OrchestrationDispatchCoordinator,
  type AssignRunLeadInput,
  type AssignRunLeadResult,
  type AttachExistingAgentInput,
  type DispatchTaskInput,
  type DispatchTaskResult,
  type ProvisionScopedWorkerInput,
  type RemoveAgentResult,
  type RunAgentBinding,
  type RunGrantScope,
  type RunGrantScopeInput,
  type ScopeProjectLike,
  type StopAgentResult,
  type StopRunResult,
  type SwarmRunMeta,
  type SwarmUncertainCard,
  type WakeGrantValidationOptions,
} from './dispatcher.js';
import type { ManagedSessionLike, ManagedWakeTarget, ScopedWorkerProvisioner } from './live-bridges.js';
import { AgentMailboxService, WakeNegotiator, type MailboxMessageKind, type MailboxSenderKind } from './mailbox.js';
import { RunTaskStore } from './run-task-store.js';

export type OrchestrationV2FacadeErrorCode =
  | 'UNAVAILABLE'
  | 'INVALID_INPUT'
  | 'NOT_FOUND'
  | 'INVALID_TRANSITION'
  | 'CONFLICT'
  | 'FORBIDDEN'
  | 'AUTHORITY_DENIED';

export class OrchestrationV2FacadeError extends Error {
  readonly code: OrchestrationV2FacadeErrorCode;

  constructor(code: OrchestrationV2FacadeErrorCode, message: string) {
    super(message);
    this.name = 'OrchestrationV2FacadeError';
    this.code = code;
  }
}

export type BacklogIssueCreatorResult =
  | ReviewFindingRouteResult
  | { readonly targetRef: string; readonly standIn?: boolean }
  | { readonly issueKey: string; readonly standIn?: boolean }
  | { readonly id: string; readonly standIn?: boolean }
  | string;

export type BacklogIssueCreator = (
  request: ReviewFindingRouteToIssueRequest,
) => Promise<BacklogIssueCreatorResult> | BacklogIssueCreatorResult;

export interface OrchestrationV2FacadeOptions {
  readonly db: LatticeDb;
  readonly verifyHumanOwner: HumanOwnerVerifier;
  readonly outbox?: TransactionalOutbox;
  readonly wakeAdapter?: WakeDispatchAdapter;
  readonly conversationWakeBridge?: ConversationWakeBridge;
  readonly createBacklogIssue?: BacklogIssueCreator;
  readonly getManaged?: () => ManagedWakeTarget | undefined;
  readonly provisionScopedWorker?: ScopedWorkerProvisioner;
  readonly getPause?: () => { holding(): string | undefined } | undefined;
  readonly engineGuard?: TeamEngineExclusionGuard;
  readonly getEngineGuard?: () => TeamEngineExclusionGuard | undefined;
  readonly resolveTeamIdForSession?: (sessionId: string) => string | undefined;
  readonly getProjects?: () => readonly ScopeProjectLike[];
  readonly isAgentWorktree?: (worktreePath: string, projectRoot: string) => boolean;
  readonly now?: () => Date;
  readonly defaultLeaseOwner?: string;
  readonly defaultLeaseMs?: number;
}

export interface OrchestrationV2Status {
  readonly enabled: true;
  readonly active: boolean;
  readonly routing: 'sqlite-shadow-orchestration';
  readonly runCount: number;
  readonly activeTaskCount: number;
  readonly pendingMailCount: number;
  readonly uncertainDispatchCount: number;
  readonly decisionCount: number;
}

const RECENT_OVERVIEW_LIMIT = 25;

function sanitizeOverviewText(value: string, maxLen: number): string {
  return redactSecrets(value).slice(0, maxLen);
}

function normalizeIssueCreatorResult(raw: BacklogIssueCreatorResult): ReviewFindingRouteResult {
  if (typeof raw === 'string') {
    const targetRef = raw.trim();
    if (!targetRef) {
      throw new OrchestrationV2FacadeError('UNAVAILABLE', 'Backlog issue creator returned an empty issue reference.');
    }
    return { routed: true, targetKind: 'backlog_issue', targetRef };
  }
  if ('routed' in raw) {
    const targetRef = raw.targetRef.trim();
    if (raw.routed && !targetRef) {
      throw new OrchestrationV2FacadeError('UNAVAILABLE', 'Backlog issue creator returned routed=true with an empty targetRef.');
    }
    return {
      routed: raw.routed,
      targetKind: 'backlog_issue',
      targetRef,
      ...(raw.standIn !== undefined ? { standIn: raw.standIn } : {}),
    };
  }
  const ref = 'targetRef' in raw ? raw.targetRef : 'issueKey' in raw ? raw.issueKey : raw.id;
  const targetRef = typeof ref === 'string' ? ref.trim() : '';
  if (!targetRef) {
    throw new OrchestrationV2FacadeError('UNAVAILABLE', 'Backlog issue creator returned an empty issue reference.');
  }
  return {
    routed: true,
    targetKind: 'backlog_issue',
    targetRef,
    ...(raw.standIn !== undefined ? { standIn: raw.standIn } : {}),
  };
}

/**
 * Cohesive WP-4 orchestration v2 facade built over non-authoritative shadow SQLite storage
 * (`authoritativeStore: 'legacy-json'`, `ignoredByOlder: true`). Owns `RunTaskStore`,
 * `WakeNegotiator`, `AgentMailboxService`, `DecisionLedger`, and `ReviewService`, exposes a live
 * `ReviewFindingRoutingAdapter` backed by durable mailbox delivery + optional backlog issue creator,
 * and produces strictly sanitized overview/status snapshots.
 */
export class OrchestrationV2Facade {
  readonly db: LatticeDb;
  readonly outbox: TransactionalOutbox;
  readonly runs: RunTaskStore;
  readonly wakeNegotiator: WakeNegotiator;
  readonly mailbox: AgentMailboxService;
  readonly decisions: DecisionLedger;
  readonly reviews: ReviewService;
  readonly dispatcher: OrchestrationDispatchCoordinator;

  private readonly createBacklogIssue?: BacklogIssueCreator;
  private readonly now: () => Date;

  constructor(options: OrchestrationV2FacadeOptions) {
    this.db = options.db;
    this.now = options.now ?? (() => new Date());
    this.outbox = options.outbox ?? new TransactionalOutbox(options.db);
    this.runs = new RunTaskStore(options.db, this.outbox, { now: options.now });
    this.wakeNegotiator = new WakeNegotiator(options.db, { now: options.now });
    this.mailbox = new AgentMailboxService(options.db, this.outbox, this.wakeNegotiator, {
      wakeAdapter: options.wakeAdapter,
      canSubmitManagedWake: (runId, agentId) => !this.dispatcher.isRunStoppedOrPaused(runId)
        && !this.dispatcher.isAgentRemovedFromRun(runId, agentId) && !this.dispatcher.isParticipantStopping(runId, agentId),
      conversationWakeBridge: options.conversationWakeBridge,
      now: options.now,
      defaultLeaseOwner: options.defaultLeaseOwner,
      defaultLeaseMs: options.defaultLeaseMs,
    });
    this.decisions = new DecisionLedger(options.db, this.outbox, {
      now: options.now,
      verifyHumanOwner: options.verifyHumanOwner,
    });
    this.reviews = new ReviewService(options.db, this.decisions, { now: options.now });
    this.dispatcher = new OrchestrationDispatchCoordinator({
      db: options.db,
      outbox: this.outbox,
      runs: this.runs,
      mailbox: this.mailbox,
      wakeNegotiator: this.wakeNegotiator,
      getManaged: options.getManaged,
      provisionScopedWorker: options.provisionScopedWorker,
      getPause: options.getPause,
      engineGuard: options.engineGuard,
      getEngineGuard: options.getEngineGuard,
      resolveTeamIdForSession: options.resolveTeamIdForSession,
      getProjects: options.getProjects,
      isAgentWorktree: options.isAgentWorktree,
      now: options.now,
      defaultLeaseOwner: options.defaultLeaseOwner,
      defaultLeaseMs: options.defaultLeaseMs,
    });
    this.createBacklogIssue = options.createBacklogIssue;
  }

  private wrapCoordinator<T>(fn: () => T): T {
    try {
      return fn();
    } catch (err) {
      if (err instanceof DispatchCoordinatorError) {
        throw new OrchestrationV2FacadeError(err.code, err.message);
      }
      throw err;
    }
  }

  private async wrapCoordinatorAsync<T>(fn: () => Promise<T>): Promise<T> {
    try {
      return await fn();
    } catch (err) {
      if (err instanceof DispatchCoordinatorError) {
        throw new OrchestrationV2FacadeError(err.code, err.message);
      }
      throw err;
    }
  }

  authorizeRunGrant(runId: string, input: RunGrantScopeInput, options?: { readonly nowMs?: number }): RunGrantScope {
    return this.wrapCoordinator(() => this.dispatcher.authorizeRunGrant(runId, input, options));
  }

  revokeRunGrant(runId: string, options?: { readonly nowMs?: number }): RunGrantScope {
    return this.wrapCoordinator(() => this.dispatcher.revokeRunGrant(runId, options));
  }

  getRunGrant(runId: string): RunGrantScope | undefined {
    return this.dispatcher.getRunGrant(runId);
  }

  getRunMeta(runId: string): SwarmRunMeta | undefined {
    return this.dispatcher.getRunMeta(runId);
  }

  setRunMeta(runId: string, patch: Partial<SwarmRunMeta>): SwarmRunMeta {
    return this.wrapCoordinator(() => this.dispatcher.setRunMeta(runId, patch));
  }

  getRunUsageCounts(runId: string): { readonly dispatchesUsed: number; readonly wakesUsed: number } {
    return this.dispatcher.getRunUsageCounts(runId);
  }

  hasUncertainCustody(runId: string): boolean {
    return this.dispatcher.hasUncertainCustody(runId);
  }

  assignRunLead(runId: string, input: AssignRunLeadInput): Promise<AssignRunLeadResult> {
    return this.wrapCoordinatorAsync(() => this.dispatcher.assignRunLead(runId, input));
  }

  assertRunGrantAllowsStart(runId: string, nowMs?: number): RunGrantScope {
    return this.wrapCoordinator(() => this.dispatcher.assertRunGrantAllowsStart(runId, nowMs));
  }

  assertRunGrantAllowsAction(
    runId: string,
    options?: {
      readonly toolName?: string;
      readonly repoKey?: string;
      readonly trustedRepoAliases?: readonly string[];
      readonly nowMs?: number;
    },
  ): RunGrantScope {
    return this.wrapCoordinator(() => this.dispatcher.assertRunGrantAllowsAction(runId, options));
  }

  assertRunGrantAllowsWake(runId: string, nowMsOrOptions?: number | WakeGrantValidationOptions): RunGrantScope {
    return this.wrapCoordinator(() => this.dispatcher.assertRunGrantAllowsWake(runId, nowMsOrOptions));
  }

  /**
   * Re-validates the live RunGrant and run custody right before admitting a queued or pending wake (BB-1/BB-3).
   * Delegates directly to `dispatcher.validateWakeGrant(...)` so queued completion wakes use the exact same
   * live grant, cap, tool, repo, and custody validator as dispatch, plus attached-agent scope enforcement.
   * Returns `undefined` when allowed, or a concise refusal reason when revoked, expired, narrowed, or stopped.
   */
  validateWakeGrant(
    runId: string,
    options: WakeGrantValidationOptions & {
      readonly agentId?: string;
      readonly kind?: string;
      readonly messageId?: string;
    } = {},
  ): string | undefined {
    const recipientAgentId = options.recipientAgentId ?? options.agentId;
    if (recipientAgentId && this.dispatcher.isParticipantStopping(runId, recipientAgentId)) {
      return 'Recipient is being stopped or still has unconfirmed work.';
    }
    const messageKind = options.messageKind ?? options.kind;
    const isCompletionWake = messageKind === undefined
      || messageKind === 'worker_done'
      || messageKind === 'worker_failed';
    const includeCurrentMessageInCap = options.includeCurrentMessageInCap ?? (options.messageId !== undefined);
    // Voice-to-Swarm human-confirmed direct dispatches (`senderKind: 'human'`, non-completion `wake_notice`)
    // may target a running Voice-created run that has no autonomous RunGrant; enforce run status, stop state,
    // and removed-agent fences while still delegating every grant-bearing or autonomous/completion wake to
    // `dispatcher.validateWakeGrant(...)`.
    if (options.senderKind === 'human' && !isCompletionWake && !this.dispatcher.getRunGrant(runId)) {
      const run = this.runs.getRun(runId);
      if (!run) return `Run ${runId} not found.`;
      if (this.isRunStopped(runId) || run.status !== 'running') {
        return `Run ${runId} is ${run.status} and cannot dispatch wakes.`;
      }
      if (recipientAgentId) {
        try {
          if (this.isAgentRemovedFromRun(runId, recipientAgentId)) {
            return `Recipient agent ${recipientAgentId} was removed from run ${runId}.`;
          }
        } catch (err) {
          return err instanceof Error ? err.message : String(err);
        }
      }
      return undefined;
    }
    const refusal = this.dispatcher.validateWakeGrant(runId, {
      ...(recipientAgentId !== undefined ? { recipientAgentId } : {}),
      ...(options.taskId !== undefined ? { taskId: options.taskId } : {}),
      ...(messageKind !== undefined ? { messageKind } : {}),
      ...(options.senderKind !== undefined ? { senderKind: options.senderKind } : {}),
      ...(options.toolName !== undefined ? { toolName: options.toolName } : {}),
      ...(options.repoKey !== undefined ? { repoKey: options.repoKey } : {}),
      ...(options.trustedRepoAliases !== undefined ? { trustedRepoAliases: options.trustedRepoAliases } : {}),
      includeCurrentMessageInCap,
      ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
    });
    if (refusal) return refusal;
    if (recipientAgentId) {
      const grant = this.dispatcher.getRunGrant(runId);
      if (grant?.allowedAgentIds !== undefined) {
        if (grant.allowedAgentIds.length === 0) {
          return `Run grant for ${runId} has an empty allowedAgentIds scope; refusing wake.`;
        }
        const binding = this.dispatcher.getRunAgentBinding(runId, recipientAgentId);
        if (binding?.kind === 'attached_existing') {
          const allowed = grant.allowedAgentIds.includes(recipientAgentId)
            || grant.allowedAgentIds.includes(binding.agentId)
            || grant.allowedAgentIds.includes(binding.managedSessionId);
          if (!allowed) {
            return `Agent ${recipientAgentId} is outside the authorized grant scope for run ${runId}.`;
          }
        }
      }
    }
    return undefined;
  }

  /**
   * Returns the active non-stopped v2 run bound to `teamId` (preferring `'running'`, then `'paused'`,
   * newest `updatedAt` first), or `undefined` when the team is not v2-owned.
   * Unstarted `'pending'` drafts are excluded by default (`includePending: false`) so an unstarted v2
   * draft never hijacks an active legacy team when no explicit `run_id` is supplied.
   */
  findActiveRunForTeam(
    teamId: string,
    options: { readonly includePending?: boolean } = {},
  ): OrchestrationRunRecord | undefined {
    const trimmed = teamId.trim();
    if (!trimmed) return undefined;
    const includePending = options.includePending === true;
    const rows = this.db.rawDb
      .prepare("SELECT key, value FROM metadata WHERE key LIKE 'orch_v2:run_team:%'")
      .all() as Array<{ key: string; value: string }>;
    const candidates: OrchestrationRunRecord[] = [];
    for (const row of rows) {
      let bound: unknown;
      try {
        bound = JSON.parse(row.value);
      } catch {
        continue;
      }
      if (bound !== trimmed) continue;
      const runId = row.key.slice('orch_v2:run_team:'.length);
      if (!runId || this.isRunStopped(runId)) continue;
      const run = this.runs.getRun(runId);
      if (!run) continue;
      if (run.status === 'cancelled' || run.status === 'completed' || run.status === 'failed') continue;
      if (!includePending && run.status === 'pending') continue;
      candidates.push(run);
    }
    if (candidates.length === 0) return undefined;
    const rank = (status: OrchestrationRunRecord['status']): number =>
      status === 'running' ? 0 : status === 'paused' ? 1 : 2;
    candidates.sort((a, b) => rank(a.status) - rank(b.status) || b.updatedAt.localeCompare(a.updatedAt));
    return candidates[0];
  }

  /**
   * Durable idempotency cache for scoped v2 MCP `orchestrate` actions keyed by `(from, teamId, runId, requestId)`.
   * Only committed non-refused outcomes (`refused: false`) are stored or replayed.
   */
  getMcpOrchestrateRecord(
    from: string,
    teamId: string,
    runId: string,
    requestId: string,
  ): {
    readonly action: string;
    readonly argsHash: string;
    readonly response: {
      readonly refused: false;
      readonly result: string;
      readonly cursor?: number;
    };
  } | undefined {
    const key = `orch_v2:mcp_req:${from}:${teamId}:${runId}:${requestId}`;
    const row = this.db.rawDb.prepare('SELECT value FROM metadata WHERE key = ?').get(key) as { value: string } | undefined;
    if (!row) return undefined;
    try {
      const parsed = JSON.parse(row.value) as {
        readonly action?: unknown;
        readonly argsHash?: unknown;
        readonly response?: {
          readonly refused?: unknown;
          readonly result?: unknown;
          readonly cursor?: unknown;
        };
      };
      if (
        typeof parsed?.action !== 'string'
        || typeof parsed?.argsHash !== 'string'
        || !parsed.response
        || parsed.response.refused !== false
        || typeof parsed.response.result !== 'string'
      ) {
        return undefined;
      }
      return {
        action: parsed.action,
        argsHash: parsed.argsHash,
        response: {
          refused: false,
          result: parsed.response.result,
          ...(typeof parsed.response.cursor === 'number' ? { cursor: parsed.response.cursor } : {}),
        },
      };
    } catch {
      return undefined;
    }
  }

  recordMcpOrchestrateResult(
    from: string,
    teamId: string,
    runId: string,
    requestId: string,
    entry: {
      readonly action: string;
      readonly argsHash: string;
      readonly response: {
        readonly refused: boolean;
        readonly result: string;
        readonly cursor?: number;
      };
    },
  ): void {
    // Never cache a refused/denied call as a replayable success.
    if (entry.response.refused) {
      return;
    }
    const key = `orch_v2:mcp_req:${from}:${teamId}:${runId}:${requestId}`;
    this.db.transaction((raw) => {
      raw
        .prepare(
          `INSERT INTO metadata(key, value) VALUES (?, ?)
           ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
        )
        .run(
          key,
          JSON.stringify({
            action: entry.action,
            argsHash: entry.argsHash,
            response: {
              refused: false as const,
              result: entry.response.result,
              ...(entry.response.cursor !== undefined ? { cursor: entry.response.cursor } : {}),
            },
          }),
        );
    });
  }

  /**
   * Advances or reads the durable monotonic MCP `check_updates` cursor for `(runId, agentId)`.
   */
  advanceMcpUpdateCursor(runId: string, agentId: string, increment: boolean): number {
    const key = `orch_v2:mcp_cursor:${runId}:${agentId}`;
    return this.db.transaction((raw) => {
      const row = raw.prepare('SELECT value FROM metadata WHERE key = ?').get(key) as { value: string } | undefined;
      const current = row ? Number(row.value) || 0 : 0;
      const next = increment ? current + 1 : current;
      if (increment || !row) {
        raw
          .prepare(
            `INSERT INTO metadata(key, value) VALUES (?, ?)
             ON CONFLICT(key) DO UPDATE SET value = excluded.value`,
          )
          .run(key, String(next));
      }
      return next;
    });
  }

  listRunAgents(runId: string): RunAgentBinding[] {
    return this.dispatcher.listRunAgents(runId);
  }

  getRunAgentBinding(runId: string, agentId: string): RunAgentBinding | undefined {
    return this.dispatcher.getRunAgentBinding(runId, agentId);
  }

  attachExistingAgent(runId: string, input: AttachExistingAgentInput): RunAgentBinding {
    return this.wrapCoordinator(() => this.dispatcher.attachExistingAgent(runId, input));
  }

  provisionScopedWorker(runId: string, input?: ProvisionScopedWorkerInput): Promise<RunAgentBinding> {
    return this.wrapCoordinatorAsync(() => this.dispatcher.provisionScopedWorker(runId, input));
  }

  bindRunToTeam(runId: string, teamId: string): void {
    this.wrapCoordinator(() => this.dispatcher.bindRunToTeam(runId, teamId));
  }

  getRunTeamId(runId: string): string | undefined {
    return this.dispatcher.getRunTeamId(runId);
  }

  startRun(runId: string, options?: { readonly nowMs?: number }): OrchestrationRunRecord {
    return this.wrapCoordinator(() => this.dispatcher.startRun(runId, options));
  }

  pauseRun(runId: string, options?: { readonly nowMs?: number }): OrchestrationRunRecord {
    return this.wrapCoordinator(() => this.dispatcher.pauseRun(runId, options));
  }

  resumeRun(runId: string, options?: { readonly nowMs?: number }): OrchestrationRunRecord {
    return this.wrapCoordinator(() => this.dispatcher.resumeRun(runId, options));
  }

  transitionRun(
    runId: string,
    targetStatus: OrchestrationRunRecord['status'],
    options?: { readonly nowMs?: number },
  ): OrchestrationRunRecord {
    return this.wrapCoordinator(() => this.dispatcher.transitionRun(runId, targetStatus, options));
  }

  dispatchTask(input: DispatchTaskInput): Promise<DispatchTaskResult> {
    return this.wrapCoordinatorAsync(() => this.dispatcher.dispatchTask(input));
  }

  stopRun(runId: string, options?: { readonly reason?: string; readonly nowMs?: number }): Promise<StopRunResult> {
    return this.wrapCoordinatorAsync(() => this.dispatcher.stopRun(runId, options));
  }

  stopAgent(runId: string, agentId: string, options?: { readonly reason?: string; readonly nowMs?: number }): Promise<StopAgentResult> {
    return this.wrapCoordinatorAsync(() => this.dispatcher.stopAgent(runId, agentId, options));
  }

  removeAgent(runId: string, agentId: string, options?: { readonly reason?: string; readonly nowMs?: number }): Promise<RemoveAgentResult> {
    return this.wrapCoordinatorAsync(() => this.dispatcher.removeAgent(runId, agentId, options));
  }

  isRunStopped(runId: string): boolean {
    return this.dispatcher.isRunStopped(runId);
  }

  isRunStoppedOrPaused(runId: string): boolean {
    return this.dispatcher.isRunStoppedOrPaused(runId);
  }

  isAgentRemovedFromRun(runId: string, agentId: string): boolean {
    return this.dispatcher.isAgentRemovedFromRun(runId, agentId);
  }

  listRemovedAgents(runId: string): string[] {
    return this.dispatcher.listRemovedAgents(runId);
  }

  listRunningAgentIds(runId: string): string[] {
    return this.dispatcher.listRunningAgentIds(runId);
  }

  ensureExecutionSession(agentId: string, session: ManagedSessionLike): string {
    return this.dispatcher.ensureExecutionSession(agentId, session);
  }

  recordWakeActionDispatched(info: {
    readonly runId?: string;
    readonly agentId: string;
    readonly managedSessionId: string;
    readonly actionId: string;
    readonly messageId: string;
  }): void {
    this.dispatcher.recordWakeActionDispatched(info);
  }

  reserveKickoffCustody(runId: string): void {
    this.dispatcher.reserveKickoffCustody(runId);
  }

  releaseKickoffCustody(runId: string): void {
    this.dispatcher.releaseKickoffCustody(runId);
  }

  reconcileDispatchesOnStartup(
    queryHostOperation: HostOperationQueryFn,
    options?: ReconcileOptions,
  ): Promise<ReconciliationReport> {
    return this.dispatcher.reconcileDispatchesOnStartup(queryHostOperation, options);
  }

  listUncertainItems(limit?: number): SwarmUncertainCard[] {
    return this.dispatcher.listUncertainItems(limit);
  }

  flushSettlements(): Promise<void> {
    return this.dispatcher.flushSettlements();
  }

  close(): void {
    this.dispatcher.close();
  }

  /**
   * Returns a `ReviewFindingRoutingAdapter` wired to this facade's durable `AgentMailboxService`
   * (with atomic conservative `mailbox_wake` outbox) and optional backlog issue callback.
   */
  createReviewFindingRoutingAdapter(): ReviewFindingRoutingAdapter {
    return {
      routeToAgent: async (request: ReviewFindingRouteToAgentRequest): Promise<ReviewFindingRouteResult> => {
        const kind: MailboxMessageKind = request.severity === 'advisory' ? 'peer_note' : 'question';
        const senderKind: MailboxSenderKind = request.annotation?.authorKind === 'human'
          ? 'human'
          : request.annotation?.authorKind === 'agent'
            ? 'agent'
            : 'system';
        const senderId = request.annotation?.authorId?.trim() || 'review-finding-router';

        const review = this.reviews.getReview(request.finding.reviewId);
        const taskId = review?.taskId;
        const task = taskId ? this.runs.getTask(taskId) : undefined;

        const { message } = this.mailbox.send({
          recipientAgentId: request.recipientAgentId,
          senderKind,
          senderId,
          ...(task?.runId !== undefined ? { runId: task.runId } : {}),
          ...(taskId !== undefined ? { taskId } : {}),
          kind,
          requiresConservativeReconciliation: true,
          payload: {
            projectId: request.projectId,
            revisionRef: request.revisionRef,
            reviewId: request.finding.reviewId,
            findingId: request.finding.id,
            severity: request.severity,
            criterionRef: request.finding.criterionRef,
            summary: redactSecrets(request.finding.summary),
            evidence: redactSecrets(request.finding.evidence),
            ...(request.finding.fileRange !== undefined ? { fileRange: request.finding.fileRange } : {}),
            ...(request.annotation !== undefined
              ? {
                  annotationId: request.annotation.id,
                  filePath: request.annotation.filePath,
                  startLine: request.annotation.startLine,
                  endLine: request.annotation.endLine,
                }
              : {}),
          },
        });

        return {
          routed: true,
          targetKind: 'agent_mailbox',
          targetRef: message.id,
        };
      },

      routeToIssue: async (request: ReviewFindingRouteToIssueRequest): Promise<ReviewFindingRouteResult> => {
        if (!this.createBacklogIssue) {
          throw new OrchestrationV2FacadeError(
            'UNAVAILABLE',
            'Backlog issue routing is unavailable: no createBacklogIssue callback is configured on OrchestrationV2Facade.',
          );
        }
        const created = await this.createBacklogIssue(request);
        return normalizeIssueCreatorResult(created);
      },
    };
  }

  /**
   * Produces a strictly sanitized overview snapshot matching `NativeWorkspaceOverviewSnapshot['orchestration']`.
   * Bounded to `<= 25` recent runs and `<= 25` recent decisions; never exposes secrets, credentials,
   * raw signatures, or raw mailbox payload bodies.
   */
  getOverviewSnapshot(): NativeWorkspaceOverviewSnapshot['orchestration'] {
    const runCounts = this.runs.getOverviewCounts();
    const pendingMail = this.mailbox.countPendingMessages();
    const decisionCount = this.decisions.countDecisions();
    const openBlockingFindings = this.reviews.countOpenBlockingFindings();

    const items = this.runs.listRecentRuns(RECENT_OVERVIEW_LIMIT).map((run) => ({
      id: run.id,
      title: sanitizeOverviewText(run.title, 200),
      status: run.status,
      updatedAt: run.updatedAt,
    }));

    const recentDecisions = this.decisions.listRecentDecisions(RECENT_OVERVIEW_LIMIT).map((decision) => ({
      id: decision.id,
      scope: decision.scope,
      revisionRef: decision.revisionRef,
      authority: decision.authority,
      waivedCount: decision.waivedFindingIds.length,
      decisionText: sanitizeOverviewText(decision.decisionText, 240),
      createdAt: decision.createdAt,
    }));

    return {
      enabled: true,
      runs: runCounts.runs,
      activeTasks: runCounts.activeTasks,
      blockedTasks: runCounts.blockedTasks,
      pendingMail,
      uncertainDispatches: runCounts.uncertainDispatches,
      decisions: decisionCount,
      openBlockingFindings,
      items,
      recentDecisions,
    };
  }

  /**
   * Returns a compact, strictly sanitized status summary for native architecture status surfaces.
   */
  status(): OrchestrationV2Status {
    const runCounts = this.runs.getOverviewCounts();
    const pendingMailCount = this.mailbox.countPendingMessages();
    const decisionCount = this.decisions.countDecisions();

    return {
      enabled: true,
      active: !this.db.readOnly && !this.db.schemaTooNew,
      routing: 'sqlite-shadow-orchestration',
      runCount: runCounts.runs,
      activeTaskCount: runCounts.activeTasks,
      pendingMailCount,
      uncertainDispatchCount: runCounts.uncertainDispatches,
      decisionCount,
    };
  }
}
