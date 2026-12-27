import { createHash } from 'node:crypto';
import path from 'node:path';
import { z } from 'zod';
import type { OrchestrationRunRecord } from '../../../shared/runtime-contract-v2.js';
import type { ManagedAction, ManagedSession } from '../../../shared/unified.js';
import type { HostTool } from '../../agents/managed/host-tools.js';
import { redactSecrets } from '../../agents/redact.js';
import type { RevisionReviewStore } from '../revision-reviews.js';
import {
  createReviewFindingIssueOnlyRoutingAdapter,
  ensureOwnerReviewAgent,
  matchesSessionToAgentId,
  syncManagedAgentsToRegistry,
  toContractProjectId,
  type IssueCreatorTarget,
  type ManagedWakeTarget,
  type ProjectSummaryLike,
} from './live-bridges.js';
import type { OrchestrationV2Facade } from './service-facade.js';

/**
 * A swarm agent's review reach (the Swarm redesign, phase 2, 2026-12-09): the Coordinator and the swarm's reviewers
 * record a verdict on a task and add, route and resolve findings themselves, as the person can on the Swarm screen.
 * Each tool is the app's own route in the agent's hands: the same stores (orch.reviews, revisionReviews), checked on
 * every call against PauseControl, the run being live and not stopped, the agent still bound to the run and not
 * removed, and the run's grant (the tool's name must be in its allowedTools). Offered to every bound agent of a running
 * run, on every runtime that takes the app's tools (they arrive with the turn's tools, as the Lead tools do).
 */
export const SWARM_REVIEW_TOOL_NAMES = ['swarm_record_review', 'swarm_add_finding', 'swarm_route_finding', 'swarm_report_fix', 'swarm_resolve_finding'] as const;

export interface SwarmReviewHostToolsDeps {
  readonly orch: OrchestrationV2Facade;
  readonly session: ManagedSession;
  readonly action?: ManagedAction;
  readonly revisionReviews?: () => RevisionReviewStore | undefined;
  readonly getManaged?: () => ManagedWakeTarget | undefined;
  readonly getPause?: () => { holding(): string | undefined } | undefined;
  readonly getIssues?: () => IssueCreatorTarget | undefined;
  readonly getProjects?: () => readonly ProjectSummaryLike[];
  readonly getTrustedRepoAliases: (runId: string) => readonly string[];
  readonly now?: () => Date;
}

const json = (payload: Record<string, unknown>) => JSON.stringify(payload);
const fail = (code: string, error: string) => json({ ok: false, code, error: redactSecrets(error).slice(0, 400) });
const codeOf = (err: unknown) => (err && typeof err === 'object' && typeof (err as { code?: unknown }).code === 'string' ? (err as { code: string }).code : undefined);
const sha = (s: string) => createHash('sha256').update(s).digest('hex');

/** The running run this session is a bound, non-removed agent of: the action's run when it names one, else the only one. */
export function resolveReviewRunForSession(orch: OrchestrationV2Facade, session: ManagedSession, action?: ManagedAction): { run: OrchestrationRunRecord; agentId: string } | undefined {
  if (session.provider === 'cursor' || session.archivedAt) return undefined;
  const found: Array<{ run: OrchestrationRunRecord; agentId: string }> = [];
  for (const run of orch.runs.listRuns({ status: 'running' })) {
    if (orch.isRunStopped(run.id)) continue;
    const bound = orch.listRunAgents(run.id).find((b) => b.managedSessionId === session.id && !orch.isAgentRemovedFromRun(run.id, b.agentId));
    const agentId = bound?.agentId ?? (run.coordinatorAgentId && matchesSessionToAgentId(session.id, run.coordinatorAgentId, orch.wakeNegotiator) && !orch.isAgentRemovedFromRun(run.id, run.coordinatorAgentId) ? run.coordinatorAgentId : undefined);
    if (agentId) found.push({ run, agentId });
  }
  const hinted = action?.scope?.runId?.trim();
  if (hinted) return found.find((f) => f.run.id === hinted);
  return found.length === 1 ? found[0] : undefined;
}

const verdictSchema = z.enum(['approved', 'changes_requested', 'blocked']);
const severitySchema = z.enum(['blocking_defect', 'advisory', 'follow_up_task']);
const fileSchema = z.object({ path: z.string().trim().min(1).max(400), startLine: z.number().int().min(1), endLine: z.number().int().min(1) }).strict();
const findingSchema = z.object({
  severity: severitySchema,
  summary: z.string().trim().min(1).max(500),
  evidence: z.string().trim().min(1).max(4000),
  criterion: z.string().trim().min(1).max(200).optional(),
  file: fileSchema.optional(),
}).strict();
const recordReviewSchema = z.object({
  taskId: z.string().trim().min(1).max(160),
  verdict: verdictSchema,
  findings: z.array(findingSchema).max(20).optional(),
}).strict();
const addFindingSchema = findingSchema.extend({ reviewId: z.string().trim().min(1).max(160) }).strict();
const routeFindingSchema = z.object({
  findingId: z.string().trim().min(1).max(160),
  to: z.enum(['agent', 'issue']),
  agentId: z.string().trim().min(1).max(160).optional(),
  wake: z.boolean().optional(),
}).strict();
const reportFixSchema = z.object({
  findingId: z.string().trim().min(1).max(160),
  note: z.string().trim().min(1).max(1000).optional(),
}).strict();
const resolveFindingSchema = z.object({
  findingId: z.string().trim().min(1).max(160),
  status: z.enum(['fixed', 'spawned_task']),
  spawnedTaskId: z.string().trim().min(1).max(160).optional(),
}).strict();

function safeFile(file: z.infer<typeof fileSchema> | undefined): string | undefined {
  if (!file) return undefined;
  if (file.endLine < file.startLine) return 'file.endLine must be at least file.startLine.';
  const p = file.path.replace(/\\/g, '/');
  if (path.isAbsolute(file.path) || /^[A-Za-z]:/.test(p) || p.split('/').includes('..')) return 'file.path must be a path inside the project, relative to its root.';
  return undefined;
}

/**
 * The agent that worked a task: its assignment, or else the agent its latest dispatch went to (2026-12-10). A dispatch
 * does not assign the task (a later dispatch with no agent named still provisions a fresh worker, R11a), so a review's
 * target branch, the self-review guard and the default recipient of a finding read it here.
 */
export function taskWorker(orch: OrchestrationV2Facade, task: { readonly id: string; readonly assignedAgentId?: string }): string | undefined {
  return task.assignedAgentId ?? orch.runs.listDispatches({ taskId: task.id }).at(-1)?.agentId;
}

/** Whether this agent worked the task at any point: its assignment or any dispatch of it (the self-review guard). */
export function workedTask(orch: OrchestrationV2Facade, task: { readonly id: string; readonly assignedAgentId?: string }, agentId: string): boolean {
  const aliases = new Set(orch.dispatcher.participantAliases(agentId));
  const worked = (id: string) => orch.dispatcher.participantAliases(id).some(alias => aliases.has(alias));
  return Boolean(task.assignedAgentId && worked(task.assignedAgentId))
    || orch.runs.listDispatches({ taskId: task.id }).some(d => worked(d.agentId));
}

export function createSwarmReviewHostTools(deps: SwarmReviewHostToolsDeps): HostTool[] {
  const bound = resolveReviewRunForSession(deps.orch, deps.session, deps.action);
  if (!bound) return [];
  const runId = bound.run.id, agentId = bound.agentId, orch = deps.orch;
  const isSelf = (id?: string) => Boolean(id && orch.dispatcher.participantAliases(id).includes(deps.session.id));

  /** The live checks every call makes, as the Lead tools make them; the grant must name one of the tool's names. */
  const check = (names: readonly string[]): { ok: true; run: OrchestrationRunRecord; nowMs: number } | { ok: false; response: string } => {
    const paused = deps.getPause?.()?.holding();
    if (paused) return { ok: false, response: fail('PAUSED', `Refused while Lattice Aspect is paused: ${paused}`) };
    const run = orch.runs.getRun(runId);
    if (!run) return { ok: false, response: fail('NOT_FOUND', `Run ${runId} no longer exists.`) };
    if (orch.isRunStopped(runId) || run.status !== 'running') return { ok: false, response: fail('CONFLICT', `Run ${runId} is ${run.status}; review actions are blocked.`) };
    if (orch.isAgentRemovedFromRun(runId, agentId)) return { ok: false, response: fail('AUTHORITY_DENIED', `You have been removed from run ${runId}.`) };
    if (resolveReviewRunForSession(orch, deps.session, deps.action)?.run.id !== runId) {
      return { ok: false, response: fail('AUTHORITY_DENIED', 'Your review assignment is no longer current.') };
    }
    const nowMs = (deps.now ? deps.now() : new Date()).getTime();
    const grant = orch.getRunGrant(runId);
    const toolName = names.find((n) => grant?.allowedTools?.includes(n)) ?? names[0]!;
    try {
      const trustedRepoAliases = deps.getTrustedRepoAliases(runId);
      orch.assertRunGrantAllowsAction(runId, { toolName, trustedRepoAliases, nowMs });
      orch.dispatcher.validateLiveBoundSessionForRun(runId, agentId, deps.session.id, { trustedRepoAliases, nowMs });
      return { ok: true, run, nowMs };
    } catch (err) {
      return { ok: false, response: fail(codeOf(err) ?? 'AUTHORITY_DENIED', err instanceof Error ? err.message : String(err)) };
    }
  };
  const syncRegistry = () => {
    ensureOwnerReviewAgent(orch.db, orch.wakeNegotiator);
    const sessions = deps.getManaged?.()?.list() ?? [];
    if (sessions.length) syncManagedAgentsToRegistry({ db: orch.db, wakeNegotiator: orch.wakeNegotiator, sessions });
  };
  /** The task a review or finding belongs to, only when that task is in this run. */
  const taskOfReview = (reviewId: string) => {
    const review = orch.reviews.getReview(reviewId);
    const task = review?.taskId ? orch.runs.getTask(review.taskId) : undefined;
    return review && task && task.runId === runId ? { review, task } : undefined;
  };
  const fileOne = (reviewId: string, f: z.infer<typeof findingSchema>, id?: string) => orch.reviews.fileFinding({
    ...(id ? { id } : {}),
    reviewId,
    severity: f.severity,
    criterionRef: redactSecrets(f.criterion ?? 'general'),
    summary: redactSecrets(f.summary),
    evidence: redactSecrets(f.evidence),
    ...(f.file ? { fileRange: { path: f.file.path.replace(/\\/g, '/'), startLine: f.file.startLine, endLine: f.file.endLine } } : {}),
  });

  const recordReview: HostTool<typeof recordReviewSchema> = {
    name: 'swarm_record_review',
    description: 'Record your review of a task in this swarm: your verdict (approved, changes_requested or blocked) and any findings. You keep one review per task, so a later verdict (after a fix) goes on it; approved is refused while a blocking finding on it is still open. You cannot review a task you did yourself.',
    input: recordReviewSchema,
    run: (args, ctx) => {
      const c = check(['swarm_record_review', 'record_review']);
      if (!c.ok) return c.response;
      const task = orch.runs.getTask(args.taskId);
      if (!task || task.runId !== runId) return fail('NOT_FOUND', `Task ${args.taskId} is not in this swarm.`);
      const worker = taskWorker(orch, task);
      // any part of the work, not only the latest hand-out (Nebula's review, 2026-12-10)
      if (workedTask(orch, task, agentId)) return fail('CONFLICT', 'You did this task yourself; another agent of the swarm reviews it.');
      for (const f of args.findings ?? []) { const bad = safeFile(f.file); if (bad) return fail('INVALID_INPUT', bad); }
      const projectId = c.run.projectId ?? task.projectId;
      if (!projectId) return fail('CONFLICT', 'This swarm has no project, so a review can’t be recorded.');
      try {
        syncRegistry();
        const id = ctx.callId.trim() ? `rev_${sha(`swarm-review:${runId}:${agentId}:${ctx.callId.trim()}`).slice(0, 24)}` : undefined;
        const replay = id ? orch.reviews.getReview(id) : undefined;
        if (replay) return json({ ok: true, replayed: true, review: { id: replay.id, taskId: replay.taskId, verdict: replay.verdict } });
        // a reviewer has one review per task: a later verdict (after a fix) is recorded on it, so its open blocking
        // findings still count, as on the person's screen
        const mine = deps.revisionReviews?.()?.listReviews({ taskId: task.id }).filter((r) => isSelf(r.reviewerAgentId)).at(-1);
        const assignee = worker ? orch.getRunAgentBinding(runId, worker) : undefined;
        const review = mine ?? orch.reviews.createReview({
          ...(id ? { id } : {}),
          projectId: toContractProjectId(projectId),
          reviewerAgentId: agentId,
          targetRef: assignee?.branch ?? `task:${task.id}`,
          taskId: task.id,
          ...(task.acceptanceCriteria.length ? { acceptanceCriteriaSnapshot: task.acceptanceCriteria.map((x) => redactSecrets(x)) } : {}),
        });
        const findings = (args.findings ?? []).map((f, i) => {
          const fid = id ? `find_${sha(`${id}:${i}`).slice(0, 24)}` : undefined;
          return (fid ? orch.reviews.getFinding(fid) : undefined) ?? fileOne(review.id, f, fid);
        });
        const final = orch.reviews.finalizeVerdict(review.id, args.verdict);
        return json({ ok: true, review: { id: final.id, taskId: task.id, verdict: final.verdict }, findings: findings.map((f) => ({ id: f.id, severity: f.severity, status: f.status })) });
      } catch (err) {
        return fail(codeOf(err) ?? 'CONFLICT', err instanceof Error ? err.message : String(err));
      }
    },
  };

  const addFinding: HostTool<typeof addFindingSchema> = {
    name: 'swarm_add_finding',
    description: 'Add a finding to a review of yours in this swarm: severity (blocking_defect, advisory or follow_up_task), a one-line summary, the evidence, and optionally the file and lines. Only the reviewer who recorded the review adds findings to it.',
    input: addFindingSchema,
    run: (args) => {
      const c = check(['swarm_add_finding', 'manage_findings']);
      if (!c.ok) return c.response;
      const owner = taskOfReview(args.reviewId);
      if (!owner) return fail('NOT_FOUND', `Review ${args.reviewId} is not on a task of this swarm.`);
      // a review's findings are its reviewer's (Nebula's review, 2026-12-10)
      if (!isSelf(owner.review.reviewerAgentId)) return fail('AUTHORITY_DENIED', 'This review is another reviewer’s; only the agent that recorded it adds findings to it. Record your own review with swarm_record_review.');
      const bad = safeFile(args.file);
      if (bad) return fail('INVALID_INPUT', bad);
      try {
        const { reviewId, ...f } = args;
        const finding = fileOne(reviewId, f);
        return json({ ok: true, finding: { id: finding.id, reviewId, severity: finding.severity, status: finding.status } });
      } catch (err) {
        return fail(codeOf(err) ?? 'CONFLICT', err instanceof Error ? err.message : String(err));
      }
    },
  };

  const routeFinding: HostTool<typeof routeFindingSchema> = {
    name: 'swarm_route_finding',
    description: 'Send a finding on: to an agent of this swarm to fix (by default the agent that did the task; it is woken unless wake is false), or to the Issues board as an issue.',
    input: routeFindingSchema,
    run: async (args) => {
      const c = check(['swarm_route_finding', 'route_finding', 'manage_findings']);
      if (!c.ok) return c.response;
      const finding = orch.reviews.getFinding(args.findingId);
      const owner = finding ? taskOfReview(finding.reviewId) : undefined;
      if (!finding || !owner) return fail('NOT_FOUND', `Finding ${args.findingId} is not on a task of this swarm.`);
      const store = deps.revisionReviews?.();
      if (!store) return fail('UNAVAILABLE', 'Review routing is not available in this Lattice Aspect.');
      try {
        if (args.to === 'issue') {
          if (!deps.getIssues?.()) return fail('UNAVAILABLE', 'The Issues board is turned off, so the finding can’t become an issue.');
          const issueOnly = createReviewFindingIssueOnlyRoutingAdapter({ getIssues: () => deps.getIssues?.(), getProjects: () => deps.getProjects?.() ?? [] });
          const routed = await store.routeFindingToIssue({ findingId: finding.id, revisionRef: owner.review.targetRef, routingAdapter: { routeToAgent: orch.createReviewFindingRoutingAdapter().routeToAgent, routeToIssue: issueOnly.routeToIssue } });
          return json({ ok: routed.routeResult.routed, routeResult: routed.routeResult, finding: { id: routed.finding.id, status: routed.finding.status } });
        }
        const recipient = args.agentId?.trim() || taskWorker(orch, owner.task);
        if (!recipient) return fail('INVALID_INPUT', 'The task was not handed to an agent; name the agent to send it to (agentId).');
        if (!orch.getRunAgentBinding(runId, recipient) || orch.isAgentRemovedFromRun(runId, recipient)) return fail('NOT_FOUND', `Agent ${recipient} is not an agent of this swarm.`);
        syncRegistry();
        const routed = await store.routeFindingToAgent({ findingId: finding.id, recipientAgentId: recipient, revisionRef: owner.review.targetRef, routingAdapter: orch.createReviewFindingRoutingAdapter() });
        const woke = args.wake !== false && routed.routeResult.routed && routed.routeResult.targetRef ? await orch.mailbox.dispatchMessageWake(recipient, routed.routeResult.targetRef) : undefined;
        return json({ ok: routed.routeResult.routed, routeResult: routed.routeResult, finding: { id: routed.finding.id, status: routed.finding.status }, ...(woke ? { woke: { status: (woke as { status?: string }).status ?? 'sent' } } : {}) });
      } catch (err) {
        return fail(codeOf(err) ?? 'CONFLICT', err instanceof Error ? err.message : String(err));
      }
    },
  };

  /** Whom a fix is reported to: the review's reviewer while it is an agent of this swarm, else the Coordinator. */
  const checkerOf = (reviewerAgentId: string, coordinatorAgentId: string | undefined): string | undefined => {
    if (!isSelf(reviewerAgentId) && orch.getRunAgentBinding(runId, reviewerAgentId) && !orch.isAgentRemovedFromRun(runId, reviewerAgentId)) return reviewerAgentId;
    return coordinatorAgentId && !isSelf(coordinatorAgentId) && !orch.isAgentRemovedFromRun(runId, coordinatorAgentId) ? coordinatorAgentId : undefined;
  };

  const reportFix: HostTool<typeof reportFixSchema> = {
    name: 'swarm_report_fix',
    description: 'Report that you fixed a finding sent back to you: its reviewer (or the Coordinator) is told and woken, checks your fix and resolves the finding. You do not resolve it yourself.',
    input: reportFixSchema,
    run: async (args, ctx) => {
      const c = check(['swarm_report_fix', 'manage_findings']);
      if (!c.ok) return c.response;
      const finding = orch.reviews.getFinding(args.findingId);
      const owner = finding ? taskOfReview(finding.reviewId) : undefined;
      if (!finding || !owner) return fail('NOT_FOUND', `Finding ${args.findingId} is not on a task of this swarm.`);
      if (finding.status !== 'open') return fail('CONFLICT', `Finding ${finding.id} is already ${finding.status}.`);
      if (isSelf(owner.review.reviewerAgentId)) return fail('CONFLICT', 'This finding is on your own review: check the fix and resolve it with swarm_resolve_finding.');
      const checker = checkerOf(owner.review.reviewerAgentId, c.run.coordinatorAgentId);
      if (!checker) return fail('CONFLICT', 'Neither the reviewer nor the Coordinator is in this swarm any more, so nobody can check the fix. It stays open for the person.');
      try {
        const note = args.note ? redactSecrets(args.note).replace(/\s+/g, ' ').slice(0, 600) : '';
        const id = ctx.callId.trim() ? `mail_${sha(`swarm-fix:${runId}:${agentId}:${finding.id}:${ctx.callId.trim()}`).slice(0, 24)}` : undefined;
        if (id && orch.mailbox.getMessage(id)) return json({ ok: true, replayed: true, finding: { id: finding.id, status: finding.status }, reportedTo: checker });
        const woke = await orch.mailbox.enqueueAndDispatch({
          ...(id ? { id } : {}),
          recipientAgentId: checker,
          senderKind: 'agent',
          senderId: agentId,
          runId,
          taskId: owner.task.id,
          kind: 'peer_note',
          payload: { summary: `Reports the finding “${redactSecrets(finding.summary).slice(0, 200)}” fixed${note ? `: ${note}` : '.'}`, findingId: finding.id, reviewId: owner.review.id, fixReport: true, fixedBy: agentId },
        });
        return json({ ok: true, finding: { id: finding.id, status: finding.status }, reportedTo: checker, woke: { status: woke.outcome } });
      } catch (err) {
        return fail(codeOf(err) ?? 'CONFLICT', err instanceof Error ? err.message : String(err));
      }
    },
  };

  const resolveFinding: HostTool<typeof resolveFindingSchema> = {
    name: 'swarm_resolve_finding',
    description: 'Resolve a finding in this swarm once you have checked it: fixed, or spawned_task with the id of the task in this swarm that takes it on. Only the review\'s reviewer or the Coordinator resolves a finding; the agent that fixed it reports with swarm_report_fix.',
    input: resolveFindingSchema,
    run: (args) => {
      const c = check(['swarm_resolve_finding', 'manage_findings']);
      if (!c.ok) return c.response;
      const finding = orch.reviews.getFinding(args.findingId);
      const owner = finding ? taskOfReview(finding.reviewId) : undefined;
      if (!finding || !owner) return fail('NOT_FOUND', `Finding ${args.findingId} is not on a task of this swarm.`);
      // the fixer reports; the reviewer or the Coordinator checks and resolves (Nebula's review, 2026-12-10)
      if (!isSelf(owner.review.reviewerAgentId) && !isSelf(c.run.coordinatorAgentId)) return fail('AUTHORITY_DENIED', 'Only the reviewer of this finding or the Coordinator resolves it. If you fixed it, report it with swarm_report_fix; they check it and resolve it.');
      try {
        if (args.status === 'fixed') {
          const done = orch.reviews.markFindingFixed(finding.id);
          return json({ ok: true, finding: { id: done.id, status: done.status } });
        }
        const spawned = args.spawnedTaskId ? orch.runs.getTask(args.spawnedTaskId) : undefined;
        if (!spawned || spawned.runId !== runId) return fail('INVALID_INPUT', 'spawned_task needs spawnedTaskId: a task of this swarm.');
        const done = orch.reviews.markFindingSpawnedTask(finding.id, spawned.id);
        return json({ ok: true, finding: { id: done.id, status: done.status, spawnedTaskId: spawned.id } });
      } catch (err) {
        return fail(codeOf(err) ?? 'CONFLICT', err instanceof Error ? err.message : String(err));
      }
    },
  };

  return [recordReview, addFinding, routeFinding, reportFix, resolveFinding] as HostTool[];
}
