import { PROJECT_SCOPE, agentKey, targetKey, type AgentRef, type PersonId, type ScopeId } from '../../../shared/collab/ids.js';
import type { EventActor, LogEvent, RejectCode } from '../../../shared/collab/protocol.js';
import type { ExecutionGrant, ProjectState } from '../../../shared/collab/records.js';
import {
  ACTIVE_STATUSES, AGENT_LIMITS, CATEGORY_ACTIONS, CATEGORY_CAPABILITY, TERMINAL_STATUSES,
  agentAssignPayload, agentCancelPayload, agentClaimPayload, agentReportPayload, agentRetryPayload, agentTermsPayload,
  type AgentAssignPayload, type AgentReportPayload, type AgentTerms, type ReportStatus, type RunStatus, type WorkCategory,
} from '../../../shared/collab/agents.js';
import { activeMember, effectiveAccess, holdsScope, isOwner } from './access.js';
import { roomExt } from './commands-room.js';
import { dict, own } from './maps.js';
import type { RecipientView } from './projection.js';
import { defineCommand, type AccessNeed, type CommandSpec, type Decision, type DecidedEvent } from './registry.js';

/**
 * Shared projects package 5A: offered agents' terms, assignments, claims, reports, cancellation and retries as commands in
 * the project log (docs/collab/progress/5A.md; BRIEF.md section 9).
 *
 * - An agent's terms (`agent.terms.set`) are its owner's alone: a person's command (never an agent's), from the person
 *   the agent belongs to. Nobody else, whatever their role, and no agent's message can widen them.
 * - An assignment (`agent.assign`) is one logical invocation per initiating event: the event (a message keeps its stable
 *   id on every device) and the agent make its plan key, and a second plan for the same pair is refused. An owner's run of
 *   their own agent in answer to a message (a room wake-up) has that message's author as its requester. The host checks
 *   the terms (paused, kind of work, scope, budget, hops), the project's and the owner's concurrency, the task's revision,
 *   and the one effective-access function with the execution part (requester, the agent's owner, the device's grant).
 *   It records the requester, the authority lineage and epoch, the effective grant and the operation id.
 * - Only the agent's own device claims (`agent.run.claim`), once per attempt, within the agent's capacity, with every
 *   dependency completed, under the same lineage, and with the requester's access checked again: a member removed or a
 *   grant revoked since the assignment leaves nothing to claim.
 * - Only that device reports (`agent.run.report`); a stop is recorded only when the device confirms it, so "stop
 *   requested" stays until then. A report from an earlier attempt after a retry is kept and attributed (`late`), never the
 *   run's status.
 * - A retry keeps the operation id and makes a new attempt; after an unknown outcome only when the destination takes the
 *   operation id as its idempotency key. Nothing here ever starts a second attempt by itself.
 *
 * What the host keeps (`ext.agents`) is what it needs to check later commands, bounded: each agent's terms, each run's
 * core fields, and the plan keys. Briefs, receipts and results live only in the events (each device reads them back in
 * server/collab/agents/model.ts).
 */

export interface RunCore {
  op: string;
  agent: AgentRef;
  requester: PersonId;
  /** The agent that asked, for a delegation. */
  by: AgentRef | null;
  category: WorkCategory;
  scope: ScopeId;
  task: string | null;
  deps: string[];
  attempt: number;
  status: RunStatus;
  cancel: boolean;
  hop: number;
  parent: string | null;
  grant: string | null;
  inc: string;
  epoch: number;
  idem: boolean;
  plan: string;
  s: number;
}
export type TermsEntry = AgentTerms & { s: number };
export interface AgentsExt {
  terms: Record<string, TermsEntry>;
  runs: Record<string, RunCore>;
  plans: Record<string, string>;
  /** How many entries `runs` holds, so pruning needs no count on every assignment. */
  count: number;
}

const EMPTY: AgentsExt = { terms: {}, runs: {}, plans: {}, count: 0 };

export function agentsExt(state: Readonly<ProjectState>): Readonly<AgentsExt> {
  return (own(state.ext, 'agents') as AgentsExt | undefined) ?? EMPTY;
}

function mutable(state: ProjectState): AgentsExt {
  let ext = own(state.ext, 'agents') as AgentsExt | undefined;
  if (!ext) {
    ext = { terms: dict(), runs: dict(), plans: dict(), count: 0 };
    state.ext.agents = ext;
  } else if (Object.getPrototypeOf(ext.runs) !== null) {
    ext.terms = dict(ext.terms);
    ext.runs = dict(ext.runs);
    ext.plans = dict(ext.plans);
  }
  return ext;
}

const accept = (payload: unknown, more: Omit<DecidedEvent, 'payload'> = {}): Decision => ({ ok: true, event: { payload, ...more } });
const reject = (code: RejectCode, detail: string): Decision => ({ ok: false, code, detail });

const NO_RUN = 'There is no such run you can see.';
const NO_AGENT = 'That agent is not offered to this project by its owner.';

/** One invocation per initiating event and agent: a mirrored message keeps its id, so it plans once on every device. */
export const planKey = (p: Pick<AgentAssignPayload, 'initiating' | 'agent'>): string => `${p.initiating.kind}:${p.initiating.id}:${agentKey(p.agent)}`;

/** A run the person may see (they hold its scope), or null; one that does not exist and one hidden look alike. */
export function seenRun(state: Readonly<ProjectState>, personId: PersonId, runId: string): RunCore | null {
  const r = own(agentsExt(state).runs, runId);
  return r && own(state.scopes, r.scope) && holdsScope(state, personId, r.scope) ? r : null;
}

/** The offer for an agent, if its owner offers it now. */
function offerOf(state: Readonly<ProjectState>, agent: AgentRef) {
  const o = own(state.agents, agentKey(agent));
  return o && !o.withdrawn && o.ref.personId === agent.personId ? o : null;
}

const notFinished = (r: RunCore) => !TERMINAL_STATUSES.has(r.status);

/**
 * The effective-access check for running an agent: every action the kind of work needs (running the agent, and
 * publishing or deploying for those), for the requester, through the agent's owner and the device's grant. Null when
 * allowed (with the grant that allowed it), or the first refusing layer's words.
 */
export function runAccess(state: Readonly<ProjectState>, requester: PersonId, agent: AgentRef, category: WorkCategory, scopeId: ScopeId, grantId: string | null, now: number): { ok: true; grantId: string | null } | { ok: false; detail: string } {
  const grant: ExecutionGrant | undefined = grantId ? own(state.grants, grantId) : undefined;
  if (grantId && !grant) return { ok: false, detail: 'There is no such grant.' };
  const sessionId = grant?.duration.kind === 'session' ? grant.duration.sessionId : undefined;
  let used: string | null = null;
  for (const action of CATEGORY_ACTIONS[category]) {
    const d = effectiveAccess(state as ProjectState, {
      requester, capability: CATEGORY_CAPABILITY[category], scopeId,
      execution: { executor: agent, action, ...(grantId ? { grantId } : {}), ...(sessionId ? { sessionId } : {}) },
    }, now);
    if (!d.allow) return { ok: false, detail: d.layers.find((l) => !l.allow)?.detail ?? 'Not allowed.' };
    used = d.grantId ?? used;
  }
  return { ok: true, grantId: used };
}

/** Drops the oldest finished runs past the bound, with their plan keys and revisions, the same on every replay. */
function prune(state: ProjectState, ext: AgentsExt): void {
  if (ext.count <= AGENT_LIMITS.runsKept + 64) return;
  let drop = ext.count - AGENT_LIMITS.runsKept;
  for (const [id, r] of Object.entries(ext.runs)) {
    if (drop <= 0) break;
    if (!TERMINAL_STATUSES.has(r.status)) continue;
    delete ext.runs[id];
    if (own(ext.plans, r.plan) === id) delete ext.plans[r.plan];
    delete state.revisions[targetKey({ type: 'run', id })];
    ext.count -= 1;
    drop -= 1;
  }
}

// ---------------------------------------------------------------- terms

const termsSet = defineCommand({
  type: 'agent.terms.set', payload: agentTermsPayload, personOnly: true,
  target: (p) => ({ type: 'agent-terms', id: agentKey(p.agent) }),
  decide({ state, payload, actor }) {
    if (payload.agent.personId !== actor.personId) return reject('not-allowed', 'Only the agent\'s owner says what it may do in this project.');
    if (!offerOf(state, payload.agent)) return reject('unknown-agent', NO_AGENT);
    for (const s of payload.scopes) if (!own(state.scopes, s) || !holdsScope(state, actor.personId, s)) return reject('unknown-scope', 'An agent can be offered only for scopes its owner holds.');
    if (new Set(payload.scopes).size !== payload.scopes.length || new Set(payload.categories).size !== payload.categories.length) return reject('invalid-payload', 'Each scope and each kind of work is named once.');
    return accept(payload);
  },
  reduce(state, event) {
    const p = event.payload as AgentTerms;
    mutable(state).terms[agentKey(p.agent)] = { ...p, scopes: [...p.scopes], categories: [...p.categories], s: event.seq };
  },
  // the scopes an agent is offered for are named only to those who hold them
  project(event, view) {
    const p = event.payload as AgentTerms;
    const scopes = p.scopes.filter((s) => view.held.has(s));
    return scopes.length === p.scopes.length ? event : { ...event, payload: { ...p, scopes } };
  },
});

// ---------------------------------------------------------------- assignments

const assign = defineCommand({
  type: 'agent.assign', payload: agentAssignPayload,
  target: (p) => ({ type: 'run', id: p.runId }),
  access: (p, state, actor): AccessNeed | null => (own(state.scopes, p.scopeId) && holdsScope(state, actor.personId, p.scopeId) ? { capability: 'read', scopeId: p.scopeId } : null),
  decide({ state, payload, actor, now }) {
    if (!own(state.scopes, payload.scopeId) || !holdsScope(state, actor.personId, payload.scopeId)) return reject('unknown-scope', 'There is no such scope you hold.');
    const ext = agentsExt(state);
    // who asks: a person for themselves, or an agent inside a run it is executing (a delegation keeps its requester)
    let requester = actor.personId, hop = 0, by: AgentRef | null = null;
    if (actor.agent) {
      const parent = payload.parentRunId ? seenRun(state, actor.personId, payload.parentRunId) : null;
      if (!parent || agentKey(parent.agent) !== agentKey(actor.agent) || !['running', 'waiting'].includes(parent.status)) return reject('not-allowed', 'An agent asks another for work only inside a run it is executing.');
      requester = parent.requester;
      hop = parent.hop + 1;
      by = actor.agent;
    } else if (payload.parentRunId) {
      return reject('invalid-payload', 'Only an agent names the run it delegates from.');
    } else if (payload.initiating.kind === 'message' && payload.agent.personId === actor.personId) {
      // room wake-ups (list 2, 2026-11-23; docs/collab/WAKE.md): an owner's run of their own agent in answer to a message
      // is that message's author's request. Someone else's message makes them the requester, so their access, the owner's
      // grant and the terms decide it here, at the claim and at every project action, exactly as their own request would;
      // a message the host no longer indexes, a deleted one and an agent's are not answered this way
      const m = own(roomExt(state).messages, payload.initiating.id);
      if (!m || m.d) return reject('unknown-resource', 'There is no such message to answer.');
      if (m.g) return reject('not-allowed', 'A message an agent wrote wakes no agent.');
      requester = m.a;
    }
    if (own(ext.runs, payload.runId)) return reject('exists', 'That run id is already in use.');
    if (own(ext.plans, planKey(payload))) return reject('exists', 'This event already has a run for that agent; one event plans once.');
    if (!offerOf(state, payload.agent)) return reject('unknown-agent', NO_AGENT);
    const terms = own(ext.terms, agentKey(payload.agent));
    if (!terms) return reject('not-allowed', 'The agent\'s owner has not said what it may do in this project yet.');
    if (terms.paused) return reject('not-allowed', 'The agent\'s owner has paused it in this project.');
    if (!terms.categories.includes(payload.category)) return reject('not-allowed', 'The agent\'s owner did not offer it for this kind of work.');
    if (!terms.scopes.includes(payload.scopeId)) return reject('not-allowed', 'The agent\'s owner did not offer it for this part of the project.');
    if (payload.budget.turns > terms.maxTurns) return reject('limit', `The agent's owner allows at most ${terms.maxTurns} replies a run.`);
    if (hop > Math.min(terms.maxHops, AGENT_LIMITS.hopsMax)) return reject('limit', 'This would hand the work on more times than the agent\'s owner allows.');
    if (payload.category === 'discussion' && !payload.discussionOnly) return reject('invalid-payload', 'A discussion is discussion only.');
    // the task the run is for, against the revision it was asked for
    if (payload.taskId !== null) {
      const t = own(roomExt(state).tasks, payload.taskId);
      if (!t || !own(state.scopes, t.scope) || !holdsScope(state, requester, t.scope)) return reject('unknown-resource', 'There is no such task you can see.');
      if (t.scope !== payload.scopeId && t.scope !== PROJECT_SCOPE) return reject('not-allowed', 'A run for a task is in the task\'s scope or the whole project.');
      if (payload.expectedTaskRevision === null) return reject('invalid-payload', 'A run for a task names the task revision it was asked against.');
      if ((own(state.revisions, targetKey({ type: 'task', id: payload.taskId })) ?? 0) !== payload.expectedTaskRevision) return reject('revision-conflict', 'The task changed since the work was asked for; read it again.');
    }
    for (const dep of payload.dependsOn) if (!seenRun(state, requester, dep)) return reject('unknown-resource', 'A run this depends on is not one you can see.');
    const live = Object.values(ext.runs).filter(notFinished);
    if (live.length >= AGENT_LIMITS.activePerProject) return reject('limit', `A project runs at most ${AGENT_LIMITS.activePerProject} agent tasks at once; this can be asked again when one finishes.`);
    if (live.filter((r) => r.agent.personId === payload.agent.personId).length >= AGENT_LIMITS.activePerOwner) return reject('limit', `One person's agents take at most ${AGENT_LIMITS.activePerOwner} tasks at once in a project.`);
    const access = runAccess(state, requester, payload.agent, payload.category, payload.scopeId, payload.grantId, now);
    if (!access.ok) return reject('not-allowed', access.detail);
    return accept({
      ...payload, requester, hop, by, grantId: access.grantId,
      authority: { incarnationId: state.authority.incarnationId, epoch: state.authority.epoch },
    }, { scopeId: payload.scopeId });
  },
  reduce(state, event) {
    const p = event.payload as AgentAssignPayload & { requester: PersonId; hop: number; by: AgentRef | null; authority: { incarnationId: string; epoch: number } };
    const ext = mutable(state), plan = planKey(p);
    ext.runs[p.runId] = {
      op: p.operationId, agent: { ...p.agent }, requester: p.requester, by: p.by ? { ...p.by } : null, category: p.category, scope: p.scopeId,
      task: p.taskId, deps: [...p.dependsOn], attempt: 1, status: 'accepted', cancel: false, hop: p.hop, parent: p.parentRunId,
      grant: p.grantId, inc: p.authority.incarnationId, epoch: p.authority.epoch, idem: p.idempotent, plan, s: event.seq,
    };
    ext.plans[plan] = p.runId;
    ext.count += 1;
    prune(state, ext);
  },
});

/** The requester's access again, at a claim or a retry: a removed member or a revoked grant leaves nothing to run. */
function stillAllowed(state: Readonly<ProjectState>, r: RunCore, now: number): string | null {
  if (!activeMember(state, r.requester)) return 'The member who asked for this work is no longer in the project.';
  const terms = own(agentsExt(state).terms, agentKey(r.agent));
  if (!offerOf(state, r.agent) || !terms) return NO_AGENT;
  if (!terms.categories.includes(r.category) || !terms.scopes.includes(r.scope)) return 'The agent\'s owner no longer offers it for this work.';
  const access = runAccess(state, r.requester, r.agent, r.category, r.scope, r.grant, now);
  return access.ok ? null : access.detail;
}

// ---------------------------------------------------------------- the executor's claim and reports

/** Only the agent's own device, for its own person, acts for the executor. */
const isExecutor = (r: RunCore, actor: EventActor) => actor.personId === r.agent.personId && actor.deviceId === r.agent.deviceId && !actor.agent;

const claim = defineCommand({
  type: 'agent.run.claim', payload: agentClaimPayload, personOnly: true,
  target: (p) => ({ type: 'run', id: p.runId }),
  access: (p, state, actor) => { const r = seenRun(state, actor.personId, p.runId); return r ? { capability: 'read', scopeId: r.scope } : null; },
  decide({ state, payload, actor, now }) {
    const r = seenRun(state, actor.personId, payload.runId);
    if (!r) return reject('unknown-resource', NO_RUN);
    if (!isExecutor(r, actor)) return reject('not-allowed', 'Only the agent\'s own device claims its work.');
    if (payload.attempt !== r.attempt || r.status !== 'accepted') return reject('no-change', 'This attempt is already claimed or no longer waiting.');
    if (r.cancel) return reject('no-change', 'A stop was asked for before it started.');
    if (r.inc !== state.authority.incarnationId) return reject('not-allowed', 'The project was recovered into a new lineage since this work was accepted; ask for it again.');
    const ext = agentsExt(state), terms = own(ext.terms, agentKey(r.agent));
    if (terms?.paused) return reject('not-allowed', 'The agent\'s owner has paused it in this project.');
    const running = Object.values(ext.runs).filter((x) => agentKey(x.agent) === agentKey(r.agent) && ACTIVE_STATUSES.has(x.status)).length;
    if (running >= (terms?.capacity ?? 1)) return reject('limit', 'The agent is at the capacity its owner offered; this waits its turn.');
    for (const dep of r.deps) {
      const d = own(ext.runs, dep);
      if (!d || d.status !== 'completed') return reject('not-allowed', d && TERMINAL_STATUSES.has(d.status) ? 'A run this depends on did not complete.' : 'A run this depends on has not completed yet.');
    }
    const refused = stillAllowed(state, r, now);
    if (refused) return reject('not-allowed', refused);
    return accept(payload, { scopeId: r.scope });
  },
  reduce(state, event) {
    const r = own(mutable(state).runs, (event.payload as { runId: string }).runId);
    if (r) r.status = 'starting';
  },
});

/** Which statuses a report may move a run to, from each status. */
const MOVES: Record<RunStatus, readonly ReportStatus[]> = {
  accepted: ['failed'],
  starting: ['running', 'waiting', 'completed', 'failed', 'stopped', 'outcome-unknown'],
  running: ['running', 'waiting', 'completed', 'failed', 'stopped', 'outcome-unknown'],
  waiting: ['running', 'waiting', 'completed', 'failed', 'stopped', 'outcome-unknown'],
  'outcome-unknown': ['running', 'waiting', 'completed', 'failed', 'stopped', 'outcome-unknown'],
  stopped: [], completed: [], failed: [],
};

const report = defineCommand({
  type: 'agent.run.report', payload: agentReportPayload, personOnly: true,
  target: (p) => ({ type: 'run', id: p.runId }),
  access: (p, state, actor) => { const r = seenRun(state, actor.personId, p.runId); return r ? { capability: 'read', scopeId: r.scope } : null; },
  decide({ state, payload, actor }) {
    const r = seenRun(state, actor.personId, payload.runId);
    if (!r) return reject('unknown-resource', NO_RUN);
    if (!isExecutor(r, actor)) return reject('not-allowed', 'Only the agent\'s own device reports its work.');
    if (payload.attempt > r.attempt) return reject('invalid-payload', 'There is no such attempt.');
    // an earlier attempt's result after a retry is kept, attributed to that attempt, and changes nothing
    if (payload.attempt < r.attempt) return accept({ ...payload, late: true }, { scopeId: r.scope });
    if (!MOVES[r.status].includes(payload.status)) return reject('no-change', TERMINAL_STATUSES.has(r.status) ? 'This run has finished; its result is recorded.' : 'A run can only be declined before it is claimed.');
    // a stop the device reports is a stop it saw end (asked for, or its owner stopped it there): never one assumed
    return accept({ ...payload, late: false }, { scopeId: r.scope });
  },
  reduce(state, event) {
    const p = event.payload as AgentReportPayload & { late: boolean };
    if (p.late) return;
    const r = own(mutable(state).runs, p.runId);
    if (r) r.status = p.status;
  },
  project(event, view, state) {
    return projectUsage(event, view, state);
  },
});

/** Usage detail goes to others only as far as the agent's owner shares it ('detail', 'summary' or 'none'). */
function projectUsage(event: LogEvent, view: RecipientView, state: Readonly<ProjectState>): LogEvent {
  const p = event.payload as AgentReportPayload;
  if (!p.receipt?.usage) return event;
  const r = own(agentsExt(state).runs, p.runId);
  if (r && r.agent.personId === view.personId) return event;
  const share = r ? own(agentsExt(state).terms, agentKey(r.agent))?.usageShare ?? 'none' : 'none';
  if (share === 'detail') return event;
  const usage = share === 'summary' ? { ...p.receipt.usage, tokensIn: null, tokensOut: null } : null;
  return { ...event, payload: { ...p, receipt: { ...p.receipt, usage } } };
}

// ---------------------------------------------------------------- cancel and retry

/** The requester, the agent's owner, or an owner of the project. */
function mayControl(state: Readonly<ProjectState>, r: RunCore, actor: EventActor): boolean {
  return actor.personId === r.requester || actor.personId === r.agent.personId || isOwner(state, actor.personId);
}

const cancel = defineCommand({
  type: 'agent.run.cancel', payload: agentCancelPayload, personOnly: true,
  target: (p) => ({ type: 'run', id: p.runId }),
  access: (p, state, actor) => { const r = seenRun(state, actor.personId, p.runId); return r ? { capability: 'read', scopeId: r.scope } : null; },
  decide({ state, payload, actor }) {
    const r = seenRun(state, actor.personId, payload.runId);
    if (!r) return reject('unknown-resource', NO_RUN);
    if (!mayControl(state, r, actor)) return reject('not-allowed', 'Only the member who asked, the agent\'s owner or a project owner stops this run.');
    if (TERMINAL_STATUSES.has(r.status)) return reject('no-change', 'This run has finished.');
    if (r.cancel) return reject('no-change', 'A stop is already asked for.');
    // not claimed yet: nothing runs, so it stops now; claimed: the device is asked, and only its confirmation stops it
    return accept({ runId: payload.runId, effect: r.status === 'accepted' ? 'stopped' : 'requested' }, { scopeId: r.scope });
  },
  reduce(state, event) {
    const p = event.payload as { runId: string; effect: 'stopped' | 'requested' };
    const r = own(mutable(state).runs, p.runId);
    if (!r) return;
    if (p.effect === 'stopped') r.status = 'stopped';
    else r.cancel = true;
  },
});

const retry = defineCommand({
  type: 'agent.run.retry', payload: agentRetryPayload, personOnly: true,
  target: (p) => ({ type: 'run', id: p.runId }),
  access: (p, state, actor) => { const r = seenRun(state, actor.personId, p.runId); return r ? { capability: 'read', scopeId: r.scope } : null; },
  decide({ state, payload, actor, now }) {
    const r = seenRun(state, actor.personId, payload.runId);
    if (!r) return reject('unknown-resource', NO_RUN);
    if (actor.personId !== r.requester && actor.personId !== r.agent.personId) return reject('not-allowed', 'Only the member who asked or the agent\'s owner retries this run.');
    // a lease or a lost link never proves a worker stopped: only a confirmed end, or a destination that dedupes by the
    // operation id, makes a second attempt safe
    if (r.status === 'outcome-unknown' ? !r.idem : r.status !== 'failed' && r.status !== 'stopped') {
      return reject('not-allowed', r.status === 'outcome-unknown' ? 'Its outcome is unknown and its destination does not deduplicate; check the result before asking again.' : 'Only a failed or stopped run is retried.');
    }
    const terms = own(agentsExt(state).terms, agentKey(r.agent));
    if (terms?.paused) return reject('not-allowed', 'The agent\'s owner has paused it in this project.');
    const refused = stillAllowed(state, r, now);
    if (refused) return reject('not-allowed', refused);
    return accept({ runId: payload.runId, attempt: r.attempt + 1 }, { scopeId: r.scope });
  },
  reduce(state, event) {
    const p = event.payload as { runId: string; attempt: number };
    const r = own(mutable(state).runs, p.runId);
    if (!r) return;
    Object.assign(r, { attempt: p.attempt, status: 'accepted' as RunStatus, cancel: false });
  },
});

export const AGENT_COMMANDS: readonly CommandSpec[] = [termsSet, assign, claim, report, cancel, retry];
