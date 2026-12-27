import { PROJECT_SCOPE, agentKey, type PersonId, type ScopeId } from '../../../shared/collab/ids.js';
import type { Command, EventActor, RejectCode } from '../../../shared/collab/protocol.js';
import type { ProjectState } from '../../../shared/collab/records.js';
import type { SourceIdentity, IssueStatus } from '../../../shared/issues.js';
import { sameSource } from '../../../shared/issues.js';
import type { TaskOwner } from '../../../shared/collab/room.js';
import {
  SHARED_ISSUE_LIMITS, closeProblem, evidenceRecordPayload, issueAttemptPayload, issueCreatePayload, issueFixPayload, issueTransitionPayload, issueUpdatePayload,
  issueVerifyPayload, type AttemptFacts, type EvidenceKind, type IssueLinkRef, type VerificationFacts, type VerificationPolicy,
} from '../../../shared/collab/issues.js';
import { TAKEN_DETAIL, activeMember, holdsScope } from './access.js';
import { seenVersion } from './commands-artifacts.js';
import { roomExt } from './commands-room.js';
import { dict, own } from './maps.js';
import { defineCommand, type CommandSpec, type Decision, type DecidedEvent } from './registry.js';

/**
 * Shared projects package 3C: shared issues and evidence (docs/collab/progress/3C.md; shared/collab/issues.ts). An issue
 * is the Issues board's record carried in the log; its chain is the board's: issue → task (the room's, with its one
 * execution owner) → attempt → reported fix → verification → build and running state (evidence).
 *
 * Every change to an issue names the revision it was made against (the core compares it and refuses a stale one with
 * `revision-conflict`; the engine answers with the issue as it is now), so a concurrent edit is never silently lost.
 * Evidence has a target of its own, so recording it never makes an edit of its issue stale.
 *
 * What the host keeps (`ext.issues`), bounded: each issue's scope, status, policy, dependencies, attempts (task, executor,
 * state, source) and verifications (attempt, kind, result, source, sequence); each evidence record's scope, issue,
 * attempt, kind, source and result; and the receipts seen per execution device, so a replayed receipt is the record it
 * already is. Titles, descriptions, summaries and environments live only in the events.
 *
 * Nothing here orders by a clock: verifications and evidence are compared by the log's sequence (`s`).
 */

interface AttemptEntry { id: string; task: string; by: { p: PersonId; g: string | null }; st: AttemptFacts['state']; src: SourceIdentity | null; s: number }
interface VerifEntry { at: string; k: 'check' | 'acceptance'; r: 'passed' | 'failed'; src: SourceIdentity | null; s: number }
export interface IssueEntry { scope: ScopeId; status: IssueStatus; policy: VerificationPolicy; deps: string[]; attempts: AttemptEntry[]; current: string | null; verifs: VerifEntry[]; s: number }
export interface EvidenceEntry { scope: ScopeId; issue: string | null; attempt: string | null; kind: EvidenceKind; src: SourceIdentity | null; doc: boolean; r: 'passed' | 'failed' | null; s: number }
export interface IssuesExt { issues: Record<string, IssueEntry>; evidence: Record<string, EvidenceEntry>; receipts: Record<string, string>; ic: number; ec: number }

const EMPTY: IssuesExt = { issues: {}, evidence: {}, receipts: {}, ic: 0, ec: 0 };

export function issuesExt(state: Readonly<ProjectState>): Readonly<IssuesExt> {
  return (own(state.ext, 'issues') as IssuesExt | undefined) ?? EMPTY;
}

function mutable(state: ProjectState): IssuesExt {
  let ext = own(state.ext, 'issues') as IssuesExt | undefined;
  if (!ext) {
    ext = { issues: dict(), evidence: dict(), receipts: dict(), ic: 0, ec: 0 };
    state.ext.issues = ext;
  } else if (Object.getPrototypeOf(ext.issues) !== null) {
    ext.issues = dict(ext.issues);
    ext.evidence = dict(ext.evidence);
    ext.receipts = dict(ext.receipts);
  }
  return ext;
}

const accept = (payload: unknown, more: Omit<DecidedEvent, 'payload'> = {}): Decision => ({ ok: true, event: { payload, ...more } });
const reject = (code: RejectCode, detail: string): Decision => ({ ok: false, code, detail });
const madeId = (command: Command, actor: Pick<EventActor, 'deviceId'>): string => `${actor.deviceId}:${command.commandId}`;
const needsRevision = (command: Command): boolean => command.target.expectedRevision === undefined;
const held = (state: Readonly<ProjectState>, personId: PersonId, scope: ScopeId | null | undefined): ScopeId | null => (scope && own(state.scopes, scope) && holdsScope(state, personId, scope) ? scope : null);

const NO_ISSUE = 'There is no such issue you can see.';
const NEEDS_REVISION = 'This change names the revision of the issue it was made against; read the issue and send its revision with the change.';

export function seenIssue(state: Readonly<ProjectState>, personId: PersonId, id: string): IssueEntry | null {
  const i = own(issuesExt(state).issues, id);
  return i && held(state, personId, i.scope) ? i : null;
}

function seenEvidence(state: Readonly<ProjectState>, personId: PersonId, id: string): EvidenceEntry | null {
  const e = own(issuesExt(state).evidence, id);
  return e && held(state, personId, e.scope) ? e : null;
}

const facts = (a: AttemptEntry | undefined | null): AttemptFacts | null => (a ? { id: a.id, state: a.st, source: a.src } : null);
const vfacts = (i: IssueEntry): VerificationFacts[] => i.verifs.map((v) => ({ attemptId: v.at, kind: v.k, result: v.r, source: v.src, seq: v.s }));
const currentOf = (i: IssueEntry): AttemptEntry | null => i.attempts.find((a) => a.id === i.current) ?? null;

/**
 * What a link may name: something the sender sees, in the issue's own scope or the whole project, so everyone who sees
 * the issue can see what it names and nobody learns a hidden id from it.
 */
function linkScope(state: Readonly<ProjectState>, personId: PersonId, l: IssueLinkRef): ScopeId | null {
  const room = roomExt(state);
  switch (l.type) {
    case 'task': return held(state, personId, own(room.tasks, l.id)?.scope);
    case 'decision': return held(state, personId, own(room.decisions, l.id)?.scope);
    case 'message': {
      const m = own(room.messages, l.id);
      if (!m) return null;
      return held(state, personId, m.c === 'main' ? PROJECT_SCOPE : own(room.conversations, m.c)?.scope);
    }
    case 'document': return held(state, personId, own(state.resources, l.id)?.scopeId);
    case 'artifact': return seenVersion(state, personId, l.id, l.versionId);
    case 'evidence': return seenEvidence(state, personId, l.id)?.scope ?? null;
    case 'issue': return seenIssue(state, personId, l.id)?.scope ?? null;
  }
}

function linksProblem(state: Readonly<ProjectState>, personId: PersonId, links: readonly IssueLinkRef[], scope: ScopeId, self: string | null): Decision | null {
  for (const l of links) {
    if (l.type === 'issue' && l.id === self) return reject('not-allowed', 'An issue does not link to itself.');
    const s = linkScope(state, personId, l);
    if (!s) return reject('unknown-resource', 'A link names something you cannot see.');
    if (s !== scope && s !== PROJECT_SCOPE) return reject('not-allowed', 'A link can name only things in the issue\'s scope or in the whole project, so everyone who sees the issue can see what it names.');
  }
  return null;
}

/** Owners are members who hold the issue's scope, or offered agents whose owner does. */
function ownersProblem(state: Readonly<ProjectState>, owners: readonly TaskOwner[], scope: ScopeId): Decision | null {
  for (const o of owners) {
    if (o.kind === 'person') {
      if (!activeMember(state, o.personId)) return reject('unknown-member', 'An owner is not a member of this project.');
      if (!holdsScope(state, o.personId, scope)) return reject('not-allowed', 'That person cannot see this issue, so they cannot own it.');
    } else {
      const offer = own(state.agents, agentKey(o.agent));
      if (!offer || offer.withdrawn || offer.ref.personId !== o.agent.personId) return reject('unknown-agent', 'That agent is not offered to this project by its owner.');
      if (!holdsScope(state, o.agent.personId, scope)) return reject('not-allowed', 'That agent\'s owner cannot see this issue, so it cannot own it.');
    }
  }
  return null;
}

function depsProblem(state: Readonly<ProjectState>, personId: PersonId, deps: readonly string[], scope: ScopeId, self: string | null): Decision | null {
  for (const id of deps) {
    if (id === self) return reject('not-allowed', 'An issue cannot depend on itself.');
    const d = seenIssue(state, personId, id);
    if (!d) return reject('unknown-resource', 'A dependency names an issue you cannot see.');
    if (d.scope !== scope && d.scope !== PROJECT_SCOPE) return reject('not-allowed', 'An issue can depend only on issues in its own scope or in the whole project.');
  }
  if (self === null) return null;
  const issues = issuesExt(state).issues, seen = new Set<string>(), stack = [...deps];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === self) return reject('not-allowed', 'These dependencies would make the issues wait on each other in a circle.');
    if (seen.has(id)) continue;
    seen.add(id);
    for (const next of own(issues, id)?.deps ?? []) stack.push(next);
  }
  return null;
}

/** Whether the actor is a task's execution owner: that person acting for themselves, or that agent itself. */
function isExecutor(owner: TaskOwner | null, actor: EventActor): boolean {
  if (!owner) return false;
  if (owner.kind === 'person') return !actor.agent && owner.personId === actor.personId;
  return !!actor.agent && agentKey(actor.agent) === agentKey(owner.agent);
}
const byOf = (actor: EventActor) => ({ p: actor.personId, g: actor.agent ? agentKey(actor.agent) : null });
const sameBy = (a: { p: PersonId; g: string | null }, actor: EventActor) => a.p === actor.personId && a.g === (actor.agent ? agentKey(actor.agent) : null);

const issueAccess = (capability: 'tasks.manage' | 'tasks.status' | 'edit') => <P extends { issueId: string }>(p: P, state: Readonly<ProjectState>, actor: EventActor) => {
  const i = seenIssue(state, actor.personId, p.issueId);
  return i ? { capability, scopeId: i.scope } : null;
};

const issueCreate = defineCommand({
  type: 'issue.create', payload: issueCreatePayload,
  target: (_p, command, actor) => ({ type: 'issue', id: madeId(command, actor) }),
  access: (p, state, actor) => (held(state, actor.personId, p.scopeId) ? { capability: 'tasks.manage', scopeId: p.scopeId } : null),
  decide({ state, payload, actor, command }) {
    if (!held(state, actor.personId, payload.scopeId)) return reject('unknown-scope', 'There is no such scope you hold.');
    const ext = issuesExt(state);
    if (own(ext.issues, madeId(command, actor))) return reject('exists', TAKEN_DETAIL);
    if (ext.ic >= SHARED_ISSUE_LIMITS.issues) return reject('limit', `A project holds at most ${SHARED_ISSUE_LIMITS.issues} shared issues.`);
    const refused = ownersProblem(state, payload.owners, payload.scopeId) ?? depsProblem(state, actor.personId, payload.dependsOn, payload.scopeId, null) ?? linksProblem(state, actor.personId, payload.links, payload.scopeId, null);
    return refused ?? accept(payload, { scopeId: payload.scopeId });
  },
  reduce(state, event) {
    const p = event.payload as { scopeId: ScopeId; status: IssueStatus; policy: VerificationPolicy; dependsOn: string[] };
    const ext = mutable(state);
    ext.issues[event.target.id] = { scope: p.scopeId, status: p.status, policy: p.policy, deps: [...p.dependsOn], attempts: [], current: null, verifs: [], s: event.seq };
    ext.ic += 1;
  },
});

const issueUpdate = defineCommand({
  type: 'issue.update', payload: issueUpdatePayload,
  target: (p) => ({ type: 'issue', id: p.issueId }),
  access: issueAccess('tasks.manage'),
  decide({ state, payload, actor, command }) {
    const i = seenIssue(state, actor.personId, payload.issueId);
    if (!i) return reject('unknown-resource', NO_ISSUE);
    if (needsRevision(command)) return reject('invalid-payload', NEEDS_REVISION);
    const s = payload.set;
    const refused = (s.owners ? ownersProblem(state, s.owners, i.scope) : null) ?? (s.dependsOn ? depsProblem(state, actor.personId, s.dependsOn, i.scope, payload.issueId) : null)
      ?? (s.links ? linksProblem(state, actor.personId, s.links, i.scope, payload.issueId) : null);
    return refused ?? accept(payload, { scopeId: i.scope });
  },
  reduce(state, event) {
    const p = event.payload as { issueId: string; set: { policy?: VerificationPolicy; dependsOn?: string[] } };
    const i = own(mutable(state).issues, p.issueId);
    if (!i) return;
    if (p.set.policy) i.policy = p.set.policy;
    if (p.set.dependsOn) i.deps = [...p.set.dependsOn];
  },
});

/**
 * A status change. Closing as resolved is subject to the issue's verification policy (`closeProblem`): a reported fix on
 * the current attempt, verified as the policy asks. Reopening a closed issue marks its reported fix as failed: the next
 * attempt starts again.
 */
const issueTransition = defineCommand({
  type: 'issue.transition', payload: issueTransitionPayload,
  target: (p) => ({ type: 'issue', id: p.issueId }),
  access: issueAccess('tasks.manage'),
  decide({ state, payload, actor, command }) {
    const i = seenIssue(state, actor.personId, payload.issueId);
    if (!i) return reject('unknown-resource', NO_ISSUE);
    if (needsRevision(command)) return reject('invalid-payload', NEEDS_REVISION);
    if (payload.to === i.status) return reject('no-change', 'The issue already has that status.');
    if (payload.to === 'closed') {
      if (payload.resolution === 'duplicate') {
        const d = payload.duplicateOf ? seenIssue(state, actor.personId, payload.duplicateOf) : null;
        if (!d || payload.duplicateOf === payload.issueId) return reject('unknown-resource', 'A duplicate names another issue you can see.');
        if (d.scope !== i.scope && d.scope !== PROJECT_SCOPE) return reject('not-allowed', 'A duplicate names an issue in the same scope or the whole project.');
      } else if (payload.resolution === 'resolved') {
        const problem = closeProblem(i.policy, facts(currentOf(i)), vfacts(i));
        if (problem) return reject('not-allowed', problem);
      } else return reject('invalid-payload', 'Closing an issue says whether it is resolved or a duplicate.');
    } else if (payload.resolution !== null || payload.duplicateOf !== null) return reject('invalid-payload', 'Only closing an issue names a resolution.');
    return accept({ ...payload, from: i.status }, { scopeId: i.scope });
  },
  reduce(state, event) {
    const p = event.payload as { issueId: string; to: IssueStatus; from: IssueStatus };
    const i = own(mutable(state).issues, p.issueId);
    if (!i) return;
    if ((p.from === 'closed' || p.from === 'cancelled') && p.to !== 'closed' && p.to !== 'cancelled') {
      const cur = currentOf(i);
      if (cur && cur.st === 'reported') cur.st = 'failed';
    }
    i.status = p.to;
  },
});

/** An attempt is started by the execution owner of a room task the sender can see (one known executor per executing task). */
const issueAttempt = defineCommand({
  type: 'issue.attempt', payload: issueAttemptPayload,
  target: (p) => ({ type: 'issue', id: p.issueId }),
  access: issueAccess('edit'),
  decide({ state, payload, actor, command }) {
    const i = seenIssue(state, actor.personId, payload.issueId);
    if (!i) return reject('unknown-resource', NO_ISSUE);
    if (needsRevision(command)) return reject('invalid-payload', NEEDS_REVISION);
    if (i.status === 'closed' || i.status === 'cancelled') return reject('not-allowed', 'Reopen the issue before starting another attempt.');
    if (i.attempts.length >= SHARED_ISSUE_LIMITS.attempts) return reject('limit', `An issue keeps at most ${SHARED_ISSUE_LIMITS.attempts} attempts.`);
    const t = own(roomExt(state).tasks, payload.taskId);
    const tscope = held(state, actor.personId, t?.scope);
    if (!t || !tscope) return reject('unknown-resource', 'There is no such task you can see.');
    if (tscope !== i.scope && tscope !== PROJECT_SCOPE) return reject('not-allowed', 'An attempt is done under a task in the issue\'s scope or the whole project.');
    if (!isExecutor(t.owner, actor)) return reject('not-allowed', t.owner ? 'Only the task\'s execution owner starts an attempt under it.' : 'Claim the task first: an attempt is started by the task\'s one execution owner.');
    const attemptId = madeId(command, actor);
    if (i.attempts.some((a) => a.id === attemptId)) return reject('exists', TAKEN_DETAIL);
    return accept({ ...payload, attemptId, number: i.attempts.length + 1, previous: i.current }, { scopeId: i.scope });
  },
  reduce(state, event) {
    const p = event.payload as { issueId: string; taskId: string; attemptId: string };
    const i = own(mutable(state).issues, p.issueId);
    if (!i) return;
    for (const a of i.attempts) if (a.st === 'open' || a.st === 'reported') a.st = 'superseded';
    i.attempts.push({ id: p.attemptId, task: p.taskId, by: byOf(event.actor), st: 'open', src: null, s: event.seq });
    i.current = p.attemptId;
    if (i.status !== 'in-progress') i.status = 'in-progress';
  },
});

/** The attempt's executor reports a fix: its changes and the source it is on (a verification bound to an earlier source is stale). */
const issueFix = defineCommand({
  type: 'issue.fix', payload: issueFixPayload,
  target: (p) => ({ type: 'issue', id: p.issueId }),
  access: issueAccess('edit'),
  decide({ state, payload, actor, command }) {
    const i = seenIssue(state, actor.personId, payload.issueId);
    if (!i) return reject('unknown-resource', NO_ISSUE);
    if (needsRevision(command)) return reject('invalid-payload', NEEDS_REVISION);
    const a = currentOf(i);
    if (!a || a.id !== payload.attemptId) return reject('not-allowed', 'A fix is reported on the issue\'s current attempt.');
    if (a.st !== 'open' && a.st !== 'reported') return reject('not-allowed', 'This attempt is closed.');
    if (!sameBy(a.by, actor)) return reject('not-allowed', 'Only the attempt\'s executor reports its fix.');
    for (const c of payload.changes) {
      if (c.kind !== 'artifact') continue;
      const s = seenVersion(state, actor.personId, c.artifactId, c.versionId);
      if (!s) return reject('unknown-resource', 'A change names an artifact version you cannot see.');
      if (s !== i.scope && s !== PROJECT_SCOPE) return reject('not-allowed', 'A change names an artifact version in the issue\'s scope or the whole project.');
    }
    return accept(payload, { scopeId: i.scope });
  },
  reduce(state, event) {
    const p = event.payload as { issueId: string; attemptId: string; source: SourceIdentity };
    const i = own(mutable(state).issues, p.issueId);
    const a = i?.attempts.find((x) => x.id === p.attemptId);
    if (!i || !a) return;
    a.st = 'reported';
    a.src = p.source;
    if (i.status !== 'testing') i.status = 'testing';
  },
});

/**
 * A person's verification of the current attempt's reported fix. With evidence it is a check, and every piece must be a
 * tested revision or observed installed behaviour of this issue, recorded against the source the fix is on now, with the
 * same result: a collaborator's passing test applies to the revision it ran against and nothing else. Without evidence
 * it is an acceptance, an owner's or a maintainer's only. An agent never verifies.
 */
const issueVerify = defineCommand({
  type: 'issue.verify', payload: issueVerifyPayload, personOnly: true,
  target: (p) => ({ type: 'issue', id: p.issueId }),
  access: issueAccess('tasks.status'),
  decide({ state, payload, actor, command }) {
    const i = seenIssue(state, actor.personId, payload.issueId);
    if (!i) return reject('unknown-resource', NO_ISSUE);
    if (needsRevision(command)) return reject('invalid-payload', NEEDS_REVISION);
    if (i.verifs.length >= SHARED_ISSUE_LIMITS.verifications) return reject('limit', `An issue keeps at most ${SHARED_ISSUE_LIMITS.verifications} verifications.`);
    const a = currentOf(i);
    if (!a || a.id !== payload.attemptId) return reject('not-allowed', 'A verification is of the issue\'s current attempt.');
    if (a.st !== 'reported') return reject('not-allowed', 'A fix is verified once it is reported.');
    let kind: 'check' | 'acceptance' = 'acceptance';
    if (payload.evidenceIds.length) {
      kind = 'check';
      for (const id of payload.evidenceIds) {
        const e = seenEvidence(state, actor.personId, id);
        if (!e || e.issue !== payload.issueId) return reject('unknown-resource', 'A piece of evidence is not this issue\'s, or you cannot see it.');
        if (e.kind !== 'tested-revision' && e.kind !== 'installed-behaviour') return reject('not-allowed', 'A check is verified by a tested revision or observed installed behaviour; a reported fix or a packaged artifact is not verification.');
        if (!a.src || !e.src || !sameSource(e.src, a.src)) return reject('not-allowed', 'That evidence was recorded against another revision than the one the fix is on now, so it does not verify it.');
        if (e.kind === 'tested-revision' && e.r !== payload.result) return reject('not-allowed', 'The evidence\'s result is not the verification\'s.');
      }
    } else {
      const role = activeMember(state, actor.personId)?.role;
      if (role !== 'owner' && role !== 'maintainer') return reject('not-allowed', 'Without test evidence, only an owner or a maintainer accepts a fix.');
    }
    return accept({ ...payload, kind, source: a.src }, { scopeId: i.scope });
  },
  reduce(state, event) {
    const p = event.payload as { issueId: string; attemptId: string; kind: 'check' | 'acceptance'; result: 'passed' | 'failed'; source: SourceIdentity | null };
    const i = own(mutable(state).issues, p.issueId);
    if (i) i.verifs.push({ at: p.attemptId, k: p.kind, r: p.result, src: p.source, s: event.seq });
  },
});

/**
 * Evidence: a record of what was observed, by whom, on which device, against what. It changes no issue's status and
 * verifies nothing by itself. A receipt the same execution device recorded before under the same key is refused as
 * existing (the engine answers with the record it already is), so a replay never makes a second successful run.
 */
const evidenceRecord = defineCommand({
  type: 'evidence.record', payload: evidenceRecordPayload,
  target: (_p, command, actor) => ({ type: 'evidence', id: madeId(command, actor) }),
  access: (p, state, actor) => {
    const scope = p.issueId ? seenIssue(state, actor.personId, p.issueId)?.scope ?? null : held(state, actor.personId, p.scopeId);
    return scope ? { capability: 'suggest', scopeId: scope } : null;
  },
  decide({ state, payload, actor, command }) {
    const ext = issuesExt(state);
    const issue = payload.issueId ? seenIssue(state, actor.personId, payload.issueId) : null;
    if (payload.issueId && !issue) return reject('unknown-resource', NO_ISSUE);
    const scope = issue ? issue.scope : held(state, actor.personId, payload.scopeId);
    if (!scope) return reject('unknown-scope', 'There is no such scope you hold.');
    if (own(ext.evidence, madeId(command, actor))) return reject('exists', TAKEN_DETAIL);
    if (ext.ec >= SHARED_ISSUE_LIMITS.evidence) return reject('limit', `A project holds at most ${SHARED_ISSUE_LIMITS.evidence} evidence records.`);
    if (payload.attemptId && !issue!.attempts.some((a) => a.id === payload.attemptId)) return reject('unknown-resource', 'There is no such attempt on this issue.');
    const executionDevice = actor.agent?.deviceId ?? actor.deviceId;
    if (payload.receiptKey) {
      const original = own(ext.receipts, `${executionDevice}:${payload.receiptKey}`);
      if (original) return reject('exists', `This receipt is already recorded as ${original}.`);
    }
    for (const o of payload.outputs) {
      const s = seenVersion(state, actor.personId, o.artifactId, o.versionId);
      if (!s) return reject('unknown-resource', 'An output names an artifact version you cannot see.');
      if (s !== scope && s !== PROJECT_SCOPE) return reject('not-allowed', 'An output names an artifact version in the same scope or the whole project.');
    }
    if (payload.document) {
      const s = held(state, actor.personId, own(state.resources, payload.document.docId)?.scopeId);
      if (!s) return reject('unknown-resource', 'The document snapshot names a document you cannot see.');
      if (s !== scope && s !== PROJECT_SCOPE) return reject('not-allowed', 'The document is in the same scope or the whole project.');
    }
    if (payload.causedBy) {
      const ok = seenEvidence(state, actor.personId, payload.causedBy) || issue?.attempts.some((a) => a.id === payload.causedBy);
      if (!ok) return reject('unknown-resource', 'What caused it is not something you can see.');
    }
    return accept({ ...payload, scopeId: scope, executionDevice }, { scopeId: scope });
  },
  reduce(state, event) {
    const p = event.payload as { kind: EvidenceKind; issueId: string | null; attemptId: string | null; scopeId: ScopeId; source: SourceIdentity | null; document: unknown; check: { result: 'passed' | 'failed' } | null; receiptKey: string | null; executionDevice: string };
    const ext = mutable(state);
    ext.evidence[event.target.id] = { scope: p.scopeId, issue: p.issueId, attempt: p.attemptId, kind: p.kind, src: p.source, doc: !!p.document, r: p.check?.result ?? null, s: event.seq };
    if (p.receiptKey) ext.receipts[`${p.executionDevice}:${p.receiptKey}`] = event.target.id;
    ext.ec += 1;
  },
});

export const SHARED_ISSUE_COMMANDS: readonly CommandSpec[] = [issueCreate, issueUpdate, issueTransition, issueAttempt, issueFix, issueVerify, evidenceRecord] as CommandSpec[];
