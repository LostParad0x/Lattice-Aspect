import { PROJECT_SCOPE, agentKey, targetKey, type PersonId, type ScopeId } from '../../../shared/collab/ids.js';
import type { EventActor, LogEvent, RejectCode } from '../../../shared/collab/protocol.js';
import type { ProjectState } from '../../../shared/collab/records.js';
import { MAIN_CONVERSATION } from '../../../shared/collab/room.js';
import {
  KNOWLEDGE_LIMITS, decisionLinkPayload, draftCreatePayload, draftDecidePayload, instructionsSetPayload, itemAddPayload, itemRevisePayload, itemWithdrawPayload,
  refKey, sourceIdentity, sourceRefs,
  type Basis, type DraftStatus, type ItemKind, type ItemSource, type KnowledgeRef,
} from '../../../shared/collab/knowledge.js';
import { TAKEN_DETAIL, activeMember, holdsScope } from './access.js';
import { docEntry } from './commands-documents.js';
import { madeId, roomExt } from './commands-room.js';
import { dict, own } from './maps.js';
import { defineCommand, type AccessNeed, type CommandSpec, type Decision, type DecidedEvent } from './registry.js';

/**
 * Shared projects package 3D: the knowledge set, drafted summaries, shared agent instructions and decision links as
 * commands in the project log (docs/collab/progress/3D.md; payloads in shared/collab/knowledge.ts). Like the room's, every
 * event belongs to the scope of what it is about, so a member who does not hold that scope receives nothing of it, and a
 * target the sender cannot see is answered exactly as one that does not exist.
 *
 * The host stamps each item and draft with its sources' revisions in the log at that moment (`basis`), never trusting
 * the sender for it: a later change to one of those entities carries a higher revision, which is how every device marks
 * a passage stale without asking anyone. An item or draft may draw only on sources in its own scope or in the whole
 * project, so everyone who can read it could read where it came from when it was made.
 *
 * Who may do what, through the core's one effective-access function: contributing, revising and withdrawing items needs
 * `edit` in the item's scope (owners, maintainers, contributors), and only the contributor (or an owner or maintainer)
 * changes or withdraws one; drafting a summary or an action list needs `discuss` (a person, or an agent acting for its
 * owner under the core's agent rules); accepting a draft is a person's decision under the room's `decisionsBy` setting,
 * as accepting a decision is; shared agent instructions are set by an owner or maintainer, a person only (an agent never
 * changes the instructions it is given), against the version they read; linking a decision needs `discuss` in its scope.
 */

/** `src`: the one entity its source names (`sourceIdentity`), which a revision must keep. */
export interface KnowledgeItemEntry { scope: ScopeId; kind: ItemKind; src: string; a: PersonId; g: string | null; w: 0 | 1; s: number }
export interface KnowledgeDraftEntry { scope: ScopeId; a: PersonId; g: string | null; status: DraftStatus; s: number }
export interface KnowledgeExt {
  items: Record<string, KnowledgeItemEntry>;
  drafts: Record<string, KnowledgeDraftEntry>;
  /** Each scope's current instructions version. */
  instructions: Record<ScopeId, number>;
  /** Each decision's added links, by `refKey`. */
  links: Record<string, string[]>;
}

const EMPTY: KnowledgeExt = { items: {}, drafts: {}, instructions: {}, links: {} };

export function knowledgeExt(state: Readonly<ProjectState>): Readonly<KnowledgeExt> {
  return (own(state.ext, 'knowledge') as KnowledgeExt | undefined) ?? EMPTY;
}

function mutable(state: ProjectState): KnowledgeExt {
  let ext = own(state.ext, 'knowledge') as KnowledgeExt | undefined;
  if (!ext) {
    ext = { items: dict(), drafts: dict(), instructions: dict(), links: dict() };
    state.ext.knowledge = ext;
  } else if (Object.getPrototypeOf(ext.items) !== null) {
    ext.items = dict(ext.items);
    ext.drafts = dict(ext.drafts);
    ext.instructions = dict(ext.instructions);
    ext.links = dict(ext.links);
  }
  return ext;
}

const accept = (payload: unknown, more: Omit<DecidedEvent, 'payload'> = {}): Decision => ({ ok: true, event: { payload, ...more } });
const reject = (code: RejectCode, detail: string): Decision => ({ ok: false, code, detail });

const NO_ITEM = 'There is no such knowledge item you can see.';
const NO_DRAFT = 'There is no such draft you can see.';
const NO_DECISION = 'There is no such decision you can see.';
const NO_SOURCE = 'A source names something you cannot see.';
const NARROWER = 'Knowledge can draw only on things in its own scope or in the whole project, so everyone who reads it could read where it came from.';
const NEEDS_REVISION = 'This change names the revision it was made against; read it and send that revision with the change.';

/** The log target each kind of entity has (its revision is a source's revision). */
const TARGET_TYPE: Record<KnowledgeRef['type'], string> = {
  message: 'message', conversation: 'conversation', task: 'task', decision: 'decision', document: 'document', item: 'knowledge', draft: 'knowledge-draft',
};
export const itemTarget = (id: string) => ({ type: 'knowledge', id });
export const draftTarget = (id: string) => ({ type: 'knowledge-draft', id });

function heldScope(state: Readonly<ProjectState>, personId: PersonId, scopeId: ScopeId | null | undefined): ScopeId | null {
  return scopeId && own(state.scopes, scopeId) && holdsScope(state, personId, scopeId) ? scopeId : null;
}

function conversationScope(state: Readonly<ProjectState>, id: string): ScopeId | null {
  if (id === MAIN_CONVERSATION) return PROJECT_SCOPE;
  return own(roomExt(state).conversations, id)?.scope ?? null;
}

/** The scope of what a ref names, when the person may see it now (a deleted or withdrawn one counts as absent). */
export function refScope(state: Readonly<ProjectState>, personId: PersonId, ref: { type: string; id: string }): ScopeId | null {
  const room = roomExt(state);
  switch (ref.type) {
    case 'message': { const m = own(room.messages, ref.id); return m && m.d === 0 ? heldScope(state, personId, conversationScope(state, m.c)) : null; }
    case 'conversation': return heldScope(state, personId, conversationScope(state, ref.id));
    case 'task': return heldScope(state, personId, own(room.tasks, ref.id)?.scope);
    case 'decision': return heldScope(state, personId, own(room.decisions, ref.id)?.scope);
    case 'document': { const d = docEntry(state, ref.id); return d && d.state !== 'deleted' ? heldScope(state, personId, d.scopeId) : null; }
    case 'item': { const i = own(knowledgeExt(state).items, ref.id); return i && i.w === 0 ? heldScope(state, personId, i.scope) : null; }
    case 'draft': { const d = own(knowledgeExt(state).drafts, ref.id); return d && d.status !== 'declined' ? heldScope(state, personId, d.scope) : null; }
    default: return null;
  }
}

const within = (scope: ScopeId, of: ScopeId): boolean => scope === of || scope === PROJECT_SCOPE;

/** Every ref must be something the sender sees, in the record's scope or the whole project. */
function refsProblem(state: Readonly<ProjectState>, personId: PersonId, refs: readonly KnowledgeRef[], scopeId: ScopeId): Decision | null {
  for (const ref of refs) {
    const scope = refScope(state, personId, ref);
    if (!scope) return reject('unknown-resource', NO_SOURCE);
    if (!within(scope, scopeId)) return reject('not-allowed', NARROWER);
  }
  return null;
}

/** Each named entity's revision in the log now: the source revision an item or draft was taken at. */
function basisOf(state: Readonly<ProjectState>, refs: readonly KnowledgeRef[]): Basis {
  const basis: Basis = {};
  for (const ref of refs) basis[refKey(ref)] = own(state.revisions, targetKey({ type: TARGET_TYPE[ref.type], id: ref.id })) ?? 0;
  return basis;
}

/** Whether an item's source is one the sender may take from, into this scope. */
function sourceProblem(state: Readonly<ProjectState>, personId: PersonId, source: ItemSource, scopeId: ScopeId): Decision | null {
  switch (source.kind) {
    case 'document': {
      const d = docEntry(state, source.docId);
      const scope = d && d.state !== 'deleted' ? heldScope(state, personId, d.scopeId) : null;
      if (!d || !scope) return reject('unknown-resource', 'There is no such document you can see.');
      if (d.state === 'versioned-only') return reject('not-allowed', 'A document shared as versions only has no text to take from.');
      return within(scope, scopeId) ? null : reject('not-allowed', NARROWER);
    }
    case 'conversation': {
      const scope = heldScope(state, personId, conversationScope(state, source.conversationId));
      if (!scope) return reject('unknown-resource', 'There is no such conversation you can see.');
      if (!within(scope, scopeId)) return reject('not-allowed', NARROWER);
      const messages = roomExt(state).messages;
      for (const id of source.messageIds) {
        const m = own(messages, id);
        if (!m || m.c !== source.conversationId || m.d === 1) return reject('unknown-resource', 'A message named is not in that conversation, was deleted, or is too old to cite.');
      }
      return null;
    }
    case 'decision':
    case 'evidence':
      return refsProblem(state, personId, sourceRefs(source), scopeId);
    default:
      return null;
  }
}

function isAuthor(entry: { a: PersonId; g: string | null }, actor: EventActor): boolean {
  if (entry.a !== actor.personId) return false;
  return !actor.agent || entry.g === agentKey(actor.agent);
}

/** Owners and maintainers manage everyone's knowledge items. */
function manages(state: Readonly<ProjectState>, personId: PersonId): boolean {
  const role = activeMember(state, personId)?.role;
  return role === 'owner' || role === 'maintainer';
}

/** Whether the person accepts drafts under the room's settings (the rule decisions follow). */
function mayDecide(state: Readonly<ProjectState>, personId: PersonId): boolean {
  const role = activeMember(state, personId)?.role;
  return role === 'owner' || (role === 'maintainer' && roomExt(state).settings.decisionsBy === 'maintainers');
}

function seenItem(state: Readonly<ProjectState>, personId: PersonId, id: string): KnowledgeItemEntry | null {
  const i = own(knowledgeExt(state).items, id);
  return i && heldScope(state, personId, i.scope) ? i : null;
}

function seenDraft(state: Readonly<ProjectState>, personId: PersonId, id: string): KnowledgeDraftEntry | null {
  const d = own(knowledgeExt(state).drafts, id);
  return d && heldScope(state, personId, d.scope) ? d : null;
}

/**
 * A withdrawn item's text reaches nobody again: its contribution and revisions are sent as tombstones from then on
 * (the log keeps them as they were, so history is never rewritten and the chain still opens).
 */
function redactWithdrawn(event: LogEvent, state: Readonly<ProjectState>, id: string): LogEvent {
  if (own(knowledgeExt(state).items, id)?.w !== 1) return event;
  const p = event.payload as { scopeId?: string; source?: { kind?: string }; itemId?: string };
  const payload = event.type === 'knowledge.item.add' ? { scopeId: p.scopeId, kind: p.source?.kind ?? 'note', withdrawn: true } : { itemId: p.itemId, withdrawn: true };
  return { ...event, payload };
}

const needsRevision = (command: { target: { expectedRevision?: number } }): boolean => command.target.expectedRevision === undefined;

// ---------------------------------------------------------------- items

const itemAdd = defineCommand({
  type: 'knowledge.item.add', payload: itemAddPayload,
  target: (_p, command, actor) => itemTarget(madeId(command, actor)),
  access: (p, state, actor) => (heldScope(state, actor.personId, p.scopeId) ? { capability: 'edit', scopeId: p.scopeId } : null),
  decide({ state, payload, actor, command }) {
    if (!heldScope(state, actor.personId, payload.scopeId)) return reject('unknown-scope', 'There is no such scope you hold.');
    const ext = knowledgeExt(state);
    if (own(ext.items, madeId(command, actor))) return reject('exists', TAKEN_DETAIL);
    if (Object.keys(ext.items).length >= KNOWLEDGE_LIMITS.items) return reject('limit', `A project's knowledge set holds at most ${KNOWLEDGE_LIMITS.items} items.`);
    const refused = sourceProblem(state, actor.personId, payload.source, payload.scopeId);
    if (refused) return refused;
    return accept({ ...payload, basis: basisOf(state, sourceRefs(payload.source)) }, { scopeId: payload.scopeId });
  },
  reduce(state, event) {
    const p = event.payload as { scopeId: ScopeId; source: ItemSource };
    mutable(state).items[event.target.id] = { scope: p.scopeId, kind: p.source.kind, src: sourceIdentity(p.source), a: event.actor.personId, g: event.actor.agent ? agentKey(event.actor.agent) : null, w: 0, s: event.seq };
  },
  project: (event, _view, state) => redactWithdrawn(event, state, event.target.id),
});

const itemRevise = defineCommand({
  type: 'knowledge.item.revise', payload: itemRevisePayload,
  target: (p) => itemTarget(p.itemId),
  access: (p, state, actor): AccessNeed | null => { const i = seenItem(state, actor.personId, p.itemId); return i ? { capability: 'edit', scopeId: i.scope } : null; },
  decide({ state, payload, actor, command }) {
    const i = seenItem(state, actor.personId, payload.itemId);
    if (!i || i.w === 1) return reject('unknown-resource', NO_ITEM);
    if (needsRevision(command)) return reject('invalid-payload', NEEDS_REVISION);
    if (!isAuthor(i, actor) && !manages(state, actor.personId)) return reject('not-allowed', 'Only its contributor, an owner or a maintainer changes a knowledge item.');
    const source = payload.set.source;
    if (!source) return accept(payload, { scopeId: i.scope });
    if (source.kind !== i.kind || sourceIdentity(source) !== i.src) return reject('not-allowed', 'A revision keeps the source the item was taken from (the same document, conversation, decision or task); contribute a new item for another.');
    const refused = sourceProblem(state, actor.personId, source, i.scope);
    if (refused) return refused;
    return accept({ ...payload, basis: basisOf(state, sourceRefs(source)) }, { scopeId: i.scope });
  },
  reduce() { /* the index does not change: scope, kind and contributor stay */ },
  project: (event, _view, state) => redactWithdrawn(event, state, (event.payload as { itemId: string }).itemId),
});

const itemWithdraw = defineCommand({
  type: 'knowledge.item.withdraw', payload: itemWithdrawPayload,
  target: (p) => itemTarget(p.itemId),
  access: (p, state, actor): AccessNeed | null => { const i = seenItem(state, actor.personId, p.itemId); return i ? { capability: 'edit', scopeId: i.scope } : null; },
  decide({ state, payload, actor }) {
    const i = seenItem(state, actor.personId, payload.itemId);
    if (!i) return reject('unknown-resource', NO_ITEM);
    if (!isAuthor(i, actor) && !manages(state, actor.personId)) return reject('not-allowed', 'Only its contributor, an owner or a maintainer withdraws a knowledge item.');
    if (i.w === 1) return reject('no-change', 'This item is already withdrawn.');
    return accept(payload, { scopeId: i.scope });
  },
  reduce(state, event) {
    const i = own(mutable(state).items, (event.payload as { itemId: string }).itemId);
    if (i) i.w = 1;
  },
});

// ---------------------------------------------------------------- drafted summaries and action lists

const draftCreate = defineCommand({
  type: 'knowledge.draft.create', payload: draftCreatePayload,
  target: (_p, command, actor) => draftTarget(madeId(command, actor)),
  access: (p, state, actor) => (heldScope(state, actor.personId, p.scopeId) ? { capability: 'discuss', scopeId: p.scopeId } : null),
  decide({ state, payload, actor, command }) {
    if (!heldScope(state, actor.personId, payload.scopeId)) return reject('unknown-scope', 'There is no such scope you hold.');
    const ext = knowledgeExt(state);
    if (own(ext.drafts, madeId(command, actor))) return reject('exists', TAKEN_DETAIL);
    if (Object.keys(ext.drafts).length >= KNOWLEDGE_LIMITS.drafts) return reject('limit', `A project holds at most ${KNOWLEDGE_LIMITS.drafts} drafts.`);
    const refused = refsProblem(state, actor.personId, payload.sources, payload.scopeId);
    if (refused) return refused;
    return accept({ ...payload, basis: basisOf(state, payload.sources) }, { scopeId: payload.scopeId });
  },
  reduce(state, event) {
    mutable(state).drafts[event.target.id] = { scope: (event.payload as { scopeId: ScopeId }).scopeId, a: event.actor.personId, g: event.actor.agent ? agentKey(event.actor.agent) : null, status: 'draft', s: event.seq };
  },
});

const draftAccept = defineCommand({
  type: 'knowledge.draft.accept', payload: draftDecidePayload, personOnly: true,
  target: (p) => draftTarget(p.draftId),
  access: (p, state, actor) => { const d = seenDraft(state, actor.personId, p.draftId); return d ? { capability: 'read', scopeId: d.scope } : null; },
  decide({ state, payload, actor }) {
    const d = seenDraft(state, actor.personId, payload.draftId);
    if (!d) return reject('unknown-resource', NO_DRAFT);
    if (!mayDecide(state, actor.personId)) return reject('not-allowed', roomExt(state).settings.decisionsBy === 'owners' ? 'In this project only an owner accepts drafts.' : 'Only an owner or a maintainer accepts drafts.');
    if (d.status !== 'draft') return reject('no-change', d.status === 'accepted' ? 'This draft is already accepted.' : 'This draft was declined.');
    return accept(payload, { scopeId: d.scope });
  },
  reduce(state, event) {
    const d = own(mutable(state).drafts, (event.payload as { draftId: string }).draftId);
    if (d) d.status = 'accepted';
  },
});

const draftDecline = defineCommand({
  type: 'knowledge.draft.decline', payload: draftDecidePayload, personOnly: true,
  target: (p) => draftTarget(p.draftId),
  access: (p, state, actor) => { const d = seenDraft(state, actor.personId, p.draftId); return d ? { capability: 'read', scopeId: d.scope } : null; },
  decide({ state, payload, actor }) {
    const d = seenDraft(state, actor.personId, payload.draftId);
    if (!d) return reject('unknown-resource', NO_DRAFT);
    // the person who drafted it (or whose agent did) may withdraw it; otherwise whoever accepts drafts declines it
    if (d.a !== actor.personId && !mayDecide(state, actor.personId)) return reject('not-allowed', 'Only its drafter or someone who accepts drafts declines a draft.');
    if (d.status !== 'draft') return reject('no-change', d.status === 'accepted' ? 'This draft is already accepted.' : 'This draft was declined.');
    return accept(payload, { scopeId: d.scope });
  },
  reduce(state, event) {
    const d = own(mutable(state).drafts, (event.payload as { draftId: string }).draftId);
    if (d) d.status = 'declined';
  },
});

// ---------------------------------------------------------------- shared agent instructions

/**
 * A new version of one scope's shared agent instructions. A person only (never an agent), an owner or a maintainer
 * holding the scope with `edit` in it, against the version they read (the target's revision is the version, since this
 * command alone touches it). The event is in that scope and names its version and its setter (the event's actor).
 */
const instructionsSet = defineCommand({
  type: 'knowledge.instructions.set', payload: instructionsSetPayload, personOnly: true,
  target: (p) => ({ type: 'instructions', id: p.scopeId }),
  access: (p, state, actor) => (heldScope(state, actor.personId, p.scopeId) ? { capability: 'edit', scopeId: p.scopeId } : null),
  decide({ state, payload, actor, command }) {
    if (!heldScope(state, actor.personId, payload.scopeId)) return reject('unknown-scope', 'There is no such scope you hold.');
    if (!manages(state, actor.personId)) return reject('not-allowed', 'Only an owner or a maintainer changes the shared agent instructions.');
    if (needsRevision(command)) return reject('invalid-payload', 'A change to the instructions names the version it was made against.');
    const version = (own(knowledgeExt(state).instructions, payload.scopeId) ?? 0) + 1;
    return accept({ ...payload, version }, { scopeId: payload.scopeId });
  },
  reduce(state, event) {
    const p = event.payload as { scopeId: ScopeId; version: number };
    mutable(state).instructions[p.scopeId] = p.version;
  },
});

// ---------------------------------------------------------------- decision links

/**
 * Links a decision to the discussions (conversations, messages), proposals (decisions), issues (shared tasks), documents
 * and knowledge it rests on, or removes such a link. The proposal's own links (3B) stay as they were.
 */
const decisionLink = defineCommand({
  type: 'knowledge.decision.link', payload: decisionLinkPayload,
  target: (p) => ({ type: 'decision-links', id: p.decisionId }),
  access: (p, state, actor) => { const scope = refScope(state, actor.personId, { type: 'decision', id: p.decisionId }); return scope ? { capability: 'discuss', scopeId: scope } : null; },
  decide({ state, payload, actor }) {
    const scope = refScope(state, actor.personId, { type: 'decision', id: payload.decisionId });
    if (!scope) return reject('unknown-resource', NO_DECISION);
    const have = new Set(own(knowledgeExt(state).links, payload.decisionId) ?? []);
    if (payload.on) {
      if (payload.refs.some((r) => r.type === 'decision' && r.id === payload.decisionId)) return reject('not-allowed', 'A decision is not linked to itself.');
      const refused = refsProblem(state, actor.personId, payload.refs, scope);
      if (refused) return refused;
      const added = payload.refs.filter((r) => !have.has(refKey(r)));
      if (!added.length) return reject('no-change', 'Those links are already there.');
      if (have.size + added.length > KNOWLEDGE_LIMITS.decisionLinks) return reject('limit', `A decision keeps at most ${KNOWLEDGE_LIMITS.decisionLinks} added links.`);
      return accept({ decisionId: payload.decisionId, refs: added, on: true }, { scopeId: scope });
    }
    const removed = payload.refs.filter((r) => have.has(refKey(r)));
    if (!removed.length) return reject('no-change', 'Those links are not there.');
    return accept({ decisionId: payload.decisionId, refs: removed, on: false }, { scopeId: scope });
  },
  reduce(state, event) {
    const p = event.payload as { decisionId: string; refs: KnowledgeRef[]; on: boolean };
    const ext = mutable(state);
    const keys = new Set(own(ext.links, p.decisionId) ?? []);
    for (const r of p.refs) { if (p.on) keys.add(refKey(r)); else keys.delete(refKey(r)); }
    ext.links[p.decisionId] = [...keys];
  },
});

export const KNOWLEDGE_COMMANDS: readonly CommandSpec[] = [
  itemAdd, itemRevise, itemWithdraw, draftCreate, draftAccept, draftDecline, instructionsSet, decisionLink,
] as CommandSpec[];
