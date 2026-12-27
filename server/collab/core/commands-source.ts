import { PROJECT_SCOPE, agentKey, type DeviceId, type PersonId } from '../../../shared/collab/ids.js';
import type { EventActor, RejectCode } from '../../../shared/collab/protocol.js';
import type { ProjectState } from '../../../shared/collab/records.js';
import {
  DEFAULT_SOURCE_SETTINGS, SOURCE_LIMITS,
  sourceCommentPayload, sourceInitPayload, sourceIntegratePayload, sourceProposePayload, sourceRejectPayload, sourceResolvePayload, sourceReviewPayload,
  sourceRevisePayload, sourceSettingsPayload, sourceWithdrawPayload,
  type ProposalStatus, type SourceSettings,
} from '../../../shared/collab/source.js';
import { activeMember, holdsScope, memberCapabilities } from './access.js';
import { madeId, roomExt } from './commands-room.js';
import { dict, own } from './maps.js';
import { defineCommand, type CommandSpec, type Decision, type DecidedEvent } from './registry.js';

/**
 * Shared projects package 4D: source proposals, review and integration (docs/collab/progress/4D.md). The accepted source
 * revision, the proposal queue, reviews, line comments, integration and rejection are commands in the project log, so they
 * have its order, its deduplication and its signed authorship. Every event is in the whole-project scope: the accepted
 * source is the project's, and so is every proposal to it.
 *
 * Who may do what, through the core's effective-access function: proposing and revising one's own proposal needs `edit`
 * (owners, maintainers, contributors); reviewing and commenting need `discuss` (reviewers too); integrating, rejecting,
 * revising someone else's proposal (a rebase done for them) and the review policy need `integrate` (owners, maintainers,
 * and contributors given it). Naming the first accepted revision and integrating are done by the host's own device, since
 * the host is the one machine that serialises integration and holds the accepted ref: a person with `integrate` on
 * another device is refused (`not-allowed`), whatever the command carries.
 *
 * What the host keeps in the state (`ext.source`), bounded: the policy, the accepted revision and the last
 * SOURCE_LIMITS.history accepted (commit, tree) pairs, and per proposal its author, status, current revision, base, tree,
 * patch hash, the people who approved or asked for changes on the current revision, and its comment threads' reply counts.
 * Titles, bodies, file lists and comments live only in the events; each device reads them back from its own copy.
 *
 * A review attaches to one revision: a revise is a material update and clears the approvals and change requests of the
 * revision before it (they stay in the log as history, marked as for an earlier revision by every device).
 */

export interface SourceProposalEntry {
  /** Author: person, agent key or null, device. */
  a: PersonId;
  g: string | null;
  d: DeviceId;
  st: ProposalStatus;
  rev: number;
  base: string;
  tree: string;
  patch: string;
  /** Approvals and change requests on the current revision (people). */
  ok: PersonId[];
  ch: PersonId[];
  /** Threads and how many replies each has. */
  th: Record<string, number>;
  s: number;
}
export interface SourceExt {
  settings: SourceSettings;
  accepted: { commit: string; tree: string; seq: number; proposalId: string | null } | null;
  /** Accepted (commit, tree) pairs, oldest first, the newest SOURCE_LIMITS.history. */
  history: Array<[string, string]>;
  proposals: Record<string, SourceProposalEntry>;
  count: number;
}

const EMPTY: SourceExt = { settings: DEFAULT_SOURCE_SETTINGS, accepted: null, history: [], proposals: {}, count: 0 };

/** The source part of a state, to read. */
export function sourceExt(state: Readonly<ProjectState>): Readonly<SourceExt> {
  return (own(state.ext, 'source') as SourceExt | undefined) ?? EMPTY;
}

function mutable(state: ProjectState): SourceExt {
  let ext = own(state.ext, 'source') as SourceExt | undefined;
  if (!ext) {
    ext = { settings: { ...DEFAULT_SOURCE_SETTINGS }, accepted: null, history: [], proposals: dict(), count: 0 };
    state.ext.source = ext;
  } else if (Object.getPrototypeOf(ext.proposals) !== null) {
    ext.proposals = dict(ext.proposals);
    for (const p of Object.values(ext.proposals)) if (Object.getPrototypeOf(p.th) !== null) p.th = dict(p.th);
  }
  return ext;
}

const accept = (payload: unknown, more: Omit<DecidedEvent, 'payload'> = {}): Decision => ({ ok: true, event: { payload, scopeId: PROJECT_SCOPE, ...more } });
const reject = (code: RejectCode, detail: string): Decision => ({ ok: false, code, detail });

const NO_PROPOSAL = 'There is no such proposal.';
const NOT_OPEN = 'This proposal is not open any more.';
const HOST_ONLY = 'Integration is done on the project\'s host, the one machine that keeps the accepted revision.';

/** The accepted (commit, tree) pair the base names, when it is one of the remembered accepted revisions. */
const knownBase = (ext: Readonly<SourceExt>, commit: string, tree: string): boolean => ext.history.some(([c, t]) => c === commit && t === tree);

function isAuthor(entry: SourceProposalEntry, actor: EventActor): boolean {
  if (entry.a !== actor.personId) return false;
  return !actor.agent || entry.g === agentKey(actor.agent);
}

const mayIntegrate = (state: Readonly<ProjectState>, personId: PersonId): boolean => memberCapabilities(state, personId).has('integrate');

/** Whether the current revision meets the policy: enough approvals from people other than its author, and no change asked. */
export function proposalReady(state: Readonly<ProjectState>, entry: Readonly<SourceProposalEntry>): boolean {
  const ext = sourceExt(state);
  const approvals = entry.ok.filter((p) => p !== entry.a && !!activeMember(state, p)).length;
  return approvals >= ext.settings.requiredApprovals && entry.ch.length === 0;
}

/** A linked shared task must be one of the room's tasks in the whole project (a proposal is read by every member). */
function linkProblem(state: Readonly<ProjectState>, personId: PersonId, task: string | null): Decision | null {
  if (!task) return null;
  const t = own(roomExt(state).tasks, task);
  if (!t || !holdsScope(state, personId, t.scope)) return reject('unknown-resource', 'The linked task is not one you can see.');
  if (t.scope !== PROJECT_SCOPE) return reject('not-allowed', 'A proposal is read by every member, so it links only tasks in the whole project.');
  return null;
}

// ---------------------------------------------------------------- the policy and the first accepted revision

const settingsSet = defineCommand({
  type: 'source.settings.set', payload: sourceSettingsPayload, personOnly: true,
  target: () => ({ type: 'source-settings', id: 'project' }),
  access: () => ({ capability: 'integrate' }),
  decide({ state, payload }) {
    if (sourceExt(state).settings.requiredApprovals === payload.requiredApprovals) return reject('no-change', 'The review policy is already set that way.');
    return accept(payload);
  },
  reduce(state, event) {
    mutable(state).settings = { ...(event.payload as SourceSettings) };
  },
});

const sourceInit = defineCommand({
  type: 'source.init', payload: sourceInitPayload, personOnly: true,
  target: () => ({ type: 'source', id: 'accepted' }),
  access: () => ({ capability: 'integrate' }),
  decide({ state, payload, actor }) {
    if (actor.deviceId !== state.authority.hostDeviceId) return reject('not-allowed', HOST_ONLY);
    if (sourceExt(state).accepted) return reject('exists', 'This project already has an accepted source revision.');
    return accept(payload);
  },
  reduce(state, event) {
    const p = event.payload as { commit: string; tree: string };
    const ext = mutable(state);
    ext.accepted = { commit: p.commit, tree: p.tree, seq: event.seq, proposalId: null };
    ext.history = [[p.commit, p.tree]];
  },
});

// ---------------------------------------------------------------- proposals

const propose = defineCommand({
  type: 'source.propose', payload: sourceProposePayload,
  target: (_p, command, actor) => ({ type: 'proposal', id: madeId(command, actor) }),
  access: () => ({ capability: 'edit' }),
  decide({ state, payload, actor, command }) {
    const ext = sourceExt(state);
    if (!ext.accepted) return reject('not-allowed', 'This project has no accepted source revision yet; its host names one first.');
    if (own(ext.proposals, madeId(command, actor))) return reject('exists', 'This proposal already exists.');
    if (ext.count >= SOURCE_LIMITS.proposals) return reject('limit', `A project keeps at most ${SOURCE_LIMITS.proposals} proposals.`);
    if (!knownBase(ext, payload.base.commit, payload.base.tree)) return reject('invalid-payload', 'The base is not an accepted revision of this project.');
    if (payload.tree === payload.base.tree) return reject('no-change', 'The proposal changes nothing.');
    return linkProblem(state, actor.personId, payload.links.task) ?? accept(payload);
  },
  reduce(state, event) {
    const p = event.payload as { base: { commit: string; tree: string }; tree: string; patch: { hash: string } };
    const ext = mutable(state);
    ext.proposals[event.target.id] = {
      a: event.actor.personId, g: event.actor.agent ? agentKey(event.actor.agent) : null, d: event.actor.deviceId, st: 'open', rev: 1,
      base: p.base.commit, tree: p.tree, patch: p.patch.hash, ok: [], ch: [], th: dict(), s: event.seq,
    };
    ext.count += 1;
  },
});

const revise = defineCommand({
  type: 'source.revise', payload: sourceRevisePayload,
  target: (p) => ({ type: 'proposal', id: p.proposalId }),
  access: (p, state, actor) => {
    const e = own(sourceExt(state).proposals, p.proposalId);
    if (!e) return null;
    // the author revises with `edit`; anyone else (a rebase done for the author) needs `integrate`
    return { capability: isAuthor(e, actor) ? 'edit' : 'integrate' };
  },
  decide({ state, payload, actor }) {
    const ext = sourceExt(state), e = own(ext.proposals, payload.proposalId);
    if (!e) return reject('unknown-resource', NO_PROPOSAL);
    if (e.st !== 'open') return reject('not-allowed', NOT_OPEN);
    if (!isAuthor(e, actor) && !mayIntegrate(state, actor.personId)) return reject('not-allowed', 'Only its author, or someone who integrates, revises a proposal.');
    if (payload.rev !== e.rev) return reject('revision-conflict', `This proposal is at revision ${e.rev}; read it again.`);
    if (e.rev >= SOURCE_LIMITS.revisions) return reject('limit', `A proposal has at most ${SOURCE_LIMITS.revisions} revisions.`);
    if (!knownBase(ext, payload.base.commit, payload.base.tree)) return reject('invalid-payload', 'The base is not an accepted revision of this project.');
    if (payload.tree === payload.base.tree) return reject('no-change', 'The revision changes nothing.');
    // a material update: the approvals and change requests of the revision before are no longer counted
    return accept({ ...payload, invalidated: { approvals: e.ok.length, changes: e.ch.length } });
  },
  reduce(state, event) {
    const p = event.payload as { proposalId: string; base: { commit: string }; tree: string; patch: { hash: string } };
    const e = own(mutable(state).proposals, p.proposalId);
    if (!e) return;
    Object.assign(e, { rev: e.rev + 1, base: p.base.commit, tree: p.tree, patch: p.patch.hash, ok: [], ch: [] });
  },
});

const withdraw = defineCommand({
  type: 'source.withdraw', payload: sourceWithdrawPayload,
  target: (p) => ({ type: 'proposal', id: p.proposalId }),
  access: (p, state) => (own(sourceExt(state).proposals, p.proposalId) ? { capability: 'edit' } : null),
  decide({ state, payload, actor }) {
    const e = own(sourceExt(state).proposals, payload.proposalId);
    if (!e) return reject('unknown-resource', NO_PROPOSAL);
    if (!isAuthor(e, actor)) return reject('not-allowed', 'Only its author withdraws a proposal.');
    if (e.st !== 'open') return reject('not-allowed', NOT_OPEN);
    return accept(payload);
  },
  reduce(state, event) {
    const e = own(mutable(state).proposals, (event.payload as { proposalId: string }).proposalId);
    if (e) e.st = 'withdrawn';
  },
});

const review = defineCommand({
  type: 'source.review', payload: sourceReviewPayload, personOnly: true,
  target: (p) => ({ type: 'proposal', id: p.proposalId }),
  access: (p, state) => (own(sourceExt(state).proposals, p.proposalId) ? { capability: 'discuss' } : null),
  decide({ state, payload, actor }) {
    const e = own(sourceExt(state).proposals, payload.proposalId);
    if (!e) return reject('unknown-resource', NO_PROPOSAL);
    if (e.st !== 'open') return reject('not-allowed', NOT_OPEN);
    // a review attaches to one revision: one made against an earlier revision is stale
    if (payload.rev !== e.rev) return reject('revision-conflict', `This proposal is at revision ${e.rev}; review that revision.`);
    if (payload.verdict === 'approve' && e.a === actor.personId) return reject('not-allowed', 'An author does not approve their own proposal.');
    return accept(payload);
  },
  reduce(state, event) {
    const p = event.payload as { proposalId: string; verdict: string };
    const e = own(mutable(state).proposals, p.proposalId);
    if (!e) return;
    const who = event.actor.personId;
    e.ok = e.ok.filter((x) => x !== who);
    e.ch = e.ch.filter((x) => x !== who);
    if (p.verdict === 'approve') e.ok.push(who);
    else if (p.verdict === 'changes') e.ch.push(who);
  },
});

const comment = defineCommand({
  type: 'source.comment', payload: sourceCommentPayload,
  target: (p) => ({ type: 'proposal', id: p.proposalId }),
  access: (p, state) => (own(sourceExt(state).proposals, p.proposalId) ? { capability: 'discuss' } : null),
  decide({ state, payload }) {
    const e = own(sourceExt(state).proposals, payload.proposalId);
    if (!e) return reject('unknown-resource', NO_PROPOSAL);
    if (payload.kind === 'thread') {
      if (payload.rev > e.rev) return reject('invalid-payload', 'That revision does not exist.');
      if (own(e.th, payload.threadId) !== undefined) return reject('exists', 'That thread already exists.');
      if (Object.keys(e.th).length >= SOURCE_LIMITS.threads) return reject('limit', `A proposal has at most ${SOURCE_LIMITS.threads} threads.`);
    } else {
      const n = own(e.th, payload.threadId);
      if (n === undefined) return reject('unknown-resource', 'There is no such thread.');
      if (n >= SOURCE_LIMITS.repliesPerThread) return reject('limit', `A thread has at most ${SOURCE_LIMITS.repliesPerThread} replies.`);
    }
    return accept(payload);
  },
  reduce(state, event) {
    const p = event.payload as { kind: 'thread' | 'reply'; proposalId: string; threadId: string };
    const e = own(mutable(state).proposals, p.proposalId);
    if (!e) return;
    e.th[p.threadId] = p.kind === 'thread' ? 0 : (own(e.th, p.threadId) ?? 0) + 1;
  },
});

const resolve = defineCommand({
  type: 'source.comment.resolve', payload: sourceResolvePayload,
  target: (p) => ({ type: 'proposal', id: p.proposalId }),
  access: (p, state) => (own(sourceExt(state).proposals, p.proposalId) ? { capability: 'discuss' } : null),
  decide({ state, payload }) {
    const e = own(sourceExt(state).proposals, payload.proposalId);
    if (!e) return reject('unknown-resource', NO_PROPOSAL);
    if (own(e.th, payload.threadId) === undefined) return reject('unknown-resource', 'There is no such thread.');
    return accept(payload);
  },
  reduce() { /* each device keeps a thread's resolution from the events */ },
});

// ---------------------------------------------------------------- integration and rejection

/**
 * Integration: one command per accepted revision, made by the host's engine after it built the commit and moved its ref
 * (server/collab/source/engine.ts, its journal). The command names the revision integrated, the accepted commit it
 * started from and the commit it made, with what that commit is made of, so every member rebuilds the same commit id. The
 * base is checked again here, in the log's order: a proposal whose base is not the accepted revision now is stale
 * (`revision-conflict`) and needs a rebase and review first.
 */
const integrate = defineCommand({
  type: 'source.integrate', payload: sourceIntegratePayload, personOnly: true,
  target: (p) => ({ type: 'proposal', id: p.proposalId }),
  access: () => ({ capability: 'integrate' }),
  decide({ state, payload, actor }) {
    if (actor.deviceId !== state.authority.hostDeviceId) return reject('not-allowed', HOST_ONLY);
    const ext = sourceExt(state), e = own(ext.proposals, payload.proposalId);
    if (!e) return reject('unknown-resource', NO_PROPOSAL);
    if (e.st !== 'open') return reject('not-allowed', NOT_OPEN);
    if (payload.rev !== e.rev) return reject('revision-conflict', `This proposal is at revision ${e.rev}.`);
    if (!ext.accepted || payload.from !== ext.accepted.commit || e.base !== ext.accepted.commit) return reject('revision-conflict', 'The accepted revision moved since this proposal was made: it needs a rebase and review first.');
    if (payload.tree !== e.tree) return reject('invalid-payload', 'The commit does not hold the tree the proposal names.');
    if (!proposalReady(state, e)) return reject('not-allowed', 'This revision does not meet the project\'s review policy yet.');
    return accept(payload);
  },
  reduce(state, event) {
    const p = event.payload as { proposalId: string; to: string; tree: string };
    const ext = mutable(state);
    const e = own(ext.proposals, p.proposalId);
    if (e) e.st = 'integrated';
    ext.accepted = { commit: p.to, tree: p.tree, seq: event.seq, proposalId: p.proposalId };
    ext.history.push([p.to, p.tree]);
    if (ext.history.length > SOURCE_LIMITS.history) ext.history.splice(0, ext.history.length - SOURCE_LIMITS.history);
  },
});

const rejectProposal = defineCommand({
  type: 'source.reject', payload: sourceRejectPayload, personOnly: true,
  target: (p) => ({ type: 'proposal', id: p.proposalId }),
  access: () => ({ capability: 'integrate' }),
  decide({ state, payload }) {
    const e = own(sourceExt(state).proposals, payload.proposalId);
    if (!e) return reject('unknown-resource', NO_PROPOSAL);
    if (e.st !== 'open') return reject('not-allowed', NOT_OPEN);
    // kept: the proposal, its revisions and their evidence stay in the log and on every device
    return accept(payload);
  },
  reduce(state, event) {
    const e = own(mutable(state).proposals, (event.payload as { proposalId: string }).proposalId);
    if (e) e.st = 'rejected';
  },
});

export const SOURCE_COMMANDS: readonly CommandSpec[] = [
  settingsSet, sourceInit, propose, revise, withdraw, review, comment, resolve, integrate, rejectProposal,
] as CommandSpec[];
