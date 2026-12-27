import type { ScopeId } from '../../../shared/collab/ids.js';
import type { EventActor, LogEvent, RejectCode } from '../../../shared/collab/protocol.js';
import type { ProjectState } from '../../../shared/collab/records.js';
import type { CheckpointRef, CommentThread, DocActor, Suggestion, TextAnchor, TextFormat } from '../../../shared/collab/documents.js';
import {
  DOCUMENTS_EXT, DOC_COMMAND_LIMITS, docCheckpointPayload, docCommentPayload, docCommentResolvePayload, docCreatePayload, docFormatPayload, docIdPayload, docRenamePayload,
  docScopePayload, docSuggestPayload, docSuggestionDecidePayload, pathKey,
  type DocumentsExt, type SharedDocEntry,
} from '../../../shared/collab/doc-commands.js';
import { TAKEN_DETAIL, holdsScope, scopeCapabilities } from './access.js';
import { own } from './maps.js';
import { defineCommand, type AccessNeed, type CommandSpec, type Decision, type DecidedEvent } from './registry.js';

/**
 * The document command types (package 4C; BRIEF 7.1; shared/collab/doc-commands.ts has the payloads). They keep a shared
 * document's identity in the project's ordered log: creating it, renaming it (its id stays), deleting it (a tombstone, an
 * authorised recorded operation), restoring it, moving it to another access scope, its file format, a reproducible
 * checkpoint, and its comments and suggestions. The text is not here: the engine's documents service holds it.
 *
 * Who may do what follows the brief's role table through the core's own access function (the `access` of each type,
 * which the host runs on every command): owners, maintainers and contributors edit shared documents (`edit` in the
 * document's scope); reviewers comment (`discuss`) and suggest (`suggest`); viewers only read. Every event is in the
 * document's scope, so a member who does not hold that scope never receives it, its id, its path or its size; a document
 * that moves scope leaves only a "withdrawn" note for the old scope's holders. A document the sender cannot see is
 * answered exactly as one that does not exist (`unknown-resource`), so nothing confirms a hidden document.
 */

const accept = (payload: unknown, more: Omit<DecidedEvent, 'payload'> = {}): Decision => ({ ok: true, event: { payload, ...more } });
const reject = (code: RejectCode, detail: string): Decision => ({ ok: false, code, detail });
const UNKNOWN = 'There is no such document you can see.';

const actorOf = (a: EventActor): DocActor => ({ personId: a.personId, deviceId: a.deviceId, ...(a.agent ? { agent: { ...a.agent } } : {}) });

/** The documents' part of the state, made on first use; its maps are read only through own properties. */
export function documentsOf(state: Readonly<ProjectState>): DocumentsExt | null {
  return (own(state.ext, DOCUMENTS_EXT) as DocumentsExt | undefined) ?? null;
}
function documentsFor(state: ProjectState): DocumentsExt {
  let d = own(state.ext, DOCUMENTS_EXT) as DocumentsExt | undefined;
  if (!d) { d = { docs: Object.create(null), threads: Object.create(null), suggestions: Object.create(null) }; state.ext[DOCUMENTS_EXT] = d; }
  return d;
}
export function docEntry(state: Readonly<ProjectState>, docId: string): SharedDocEntry | undefined {
  return own(documentsOf(state)?.docs, docId);
}

/** The document, when the actor holds its scope; otherwise nothing, the same as a document that does not exist. */
function visible(state: Readonly<ProjectState>, docId: string, actor: EventActor): SharedDocEntry | null {
  const d = docEntry(state, docId);
  return d && holdsScope(state, actor.personId, d.scopeId) ? d : null;
}

/** What a command on an existing document needs in its scope; null (decide answers) for one the sender cannot see. */
const needIn = (capability: AccessNeed['capability']) => <P extends { docId: string }>(p: P, state: Readonly<ProjectState>, actor: EventActor): AccessNeed | null => {
  const d = visible(state, p.docId, actor);
  return d ? { capability, scopeId: d.scopeId } : null;
};

/** A live document whose path collides with this one among those the actor can see (a hidden one never answers). */
function pathTaken(state: Readonly<ProjectState>, path: string, actor: EventActor, except: string | null): boolean {
  const key = pathKey(path);
  for (const d of Object.values(documentsOf(state)?.docs ?? {})) {
    if (d.docId === except || d.state === 'deleted') continue;
    if (pathKey(d.path) === key && holdsScope(state, actor.personId, d.scopeId)) return true;
  }
  return false;
}

const target = <P extends { docId: string }>(p: P) => ({ type: 'document', id: p.docId });

/** Applies a change to one entry and raises its revision; nothing for a document the state does not hold. */
function change(state: ProjectState, docId: string, fn: (d: SharedDocEntry) => void): void {
  const d = own(documentsFor(state).docs, docId);
  if (!d) return;
  fn(d);
  d.revision += 1;
}

// ---------------------------------------------------------------- identity

const docCreate = defineCommand({
  type: 'doc.create', payload: docCreatePayload,
  target,
  access: (p) => ({ capability: 'edit', scopeId: p.scopeId }),
  decide({ state, payload, actor }) {
    // a scope that does not exist and one the actor does not hold get the same answer
    if (!own(state.scopes, payload.scopeId) || !holdsScope(state, actor.personId, payload.scopeId)) return reject('unknown-scope', 'There is no such scope you hold.');
    if (!scopeCapabilities(state, actor.personId, payload.scopeId).has('edit')) return reject('not-allowed', 'Creating a shared document needs the right to edit in its scope.');
    // the id is random (doc_ and 128 bits), so a taken one was never a guess
    if (docEntry(state, payload.docId)) return reject('exists', TAKEN_DETAIL);
    if (Object.keys(documentsOf(state)?.docs ?? {}).length >= DOC_COMMAND_LIMITS.documents) return reject('limit', `A project keeps at most ${DOC_COMMAND_LIMITS.documents} shared documents.`);
    if (pathTaken(state, payload.path, actor, null)) return reject('exists', 'Another shared document already has that path.');
    return accept({ ...payload, by: actorOf(actor) }, { scopeId: payload.scopeId });
  },
  reduce(state, event) {
    const p = event.payload as ReturnType<typeof docCreatePayload.parse> & { by: DocActor };
    const live = p.content.kind === 'live';
    documentsFor(state).docs[p.docId] = {
      docId: p.docId, path: p.path, scopeId: p.scopeId,
      state: live ? 'live' : 'versioned-only',
      versionedOnly: p.content.kind === 'versioned-only' ? { reason: p.content.reason, detail: p.content.detail, contentHash: p.content.contentHash } : null,
      format: p.content.kind === 'live' ? p.content.format as TextFormat : null,
      branch: p.branch ?? { branch: null, sessionId: null },
      formerPaths: [], deleted: null, checkpoint: null, checkpointSeq: null,
      createdBy: p.by, createdSeq: event.seq, revision: 1,
    };
  },
});

const docRename = defineCommand({
  type: 'doc.rename', payload: docRenamePayload,
  target,
  access: needIn('edit'),
  decide({ state, payload, actor }) {
    const d = visible(state, payload.docId, actor);
    if (!d) return reject('unknown-resource', UNKNOWN);
    if (!scopeCapabilities(state, actor.personId, d.scopeId).has('edit')) return reject('not-allowed', 'Renaming a shared document needs the right to edit in its scope.');
    if (d.state === 'deleted') return reject('not-allowed', 'The document is deleted; restore it first.');
    if (d.path === payload.path) return reject('no-change', 'The document already has that path.');
    if (pathTaken(state, payload.path, actor, d.docId)) return reject('exists', 'Another shared document already has that path.');
    return accept({ docId: d.docId, from: d.path, path: payload.path }, { scopeId: d.scopeId });
  },
  reduce(state, event) {
    const p = event.payload as { docId: string; path: string };
    change(state, p.docId, (d) => {
      d.formerPaths = [...d.formerPaths, d.path].slice(-DOC_COMMAND_LIMITS.formerPaths);
      d.path = p.path;
    });
  },
});

const docDelete = defineCommand({
  type: 'doc.delete', payload: docIdPayload,
  target,
  access: needIn('edit'),
  decide({ state, payload, actor }) {
    const d = visible(state, payload.docId, actor);
    if (!d) return reject('unknown-resource', UNKNOWN);
    if (!scopeCapabilities(state, actor.personId, d.scopeId).has('edit')) return reject('not-allowed', 'Deleting a shared document needs the right to edit in its scope.');
    if (d.state === 'deleted') return reject('no-change', 'The document is already deleted.');
    return accept({ docId: d.docId, by: actorOf(actor) }, { scopeId: d.scopeId });
  },
  reduce(state, event) {
    const p = event.payload as { docId: string; by: DocActor };
    change(state, p.docId, (d) => { d.state = 'deleted'; d.deleted = { by: p.by, seq: event.seq }; });
  },
});

const docRestore = defineCommand({
  type: 'doc.restore', payload: docIdPayload,
  target,
  access: needIn('edit'),
  decide({ state, payload, actor }) {
    const d = visible(state, payload.docId, actor);
    if (!d) return reject('unknown-resource', UNKNOWN);
    if (!scopeCapabilities(state, actor.personId, d.scopeId).has('edit')) return reject('not-allowed', 'Restoring a shared document needs the right to edit in its scope.');
    if (d.state !== 'deleted') return reject('no-change', 'The document is not deleted.');
    if (pathTaken(state, d.path, actor, d.docId)) return reject('exists', 'Another shared document now has this document\'s path; rename one of them first.');
    return accept({ docId: d.docId }, { scopeId: d.scopeId });
  },
  reduce(state, event) {
    change(state, (event.payload as { docId: string }).docId, (d) => { d.state = d.versionedOnly ? 'versioned-only' : 'live'; d.deleted = null; });
  },
});

const docScope = defineCommand({
  type: 'doc.scope', payload: docScopePayload,
  target,
  // the edit right in the scope it leaves and in the one it joins
  access: (p, state, actor) => {
    const d = visible(state, p.docId, actor);
    if (!d) return null;
    return [{ capability: 'edit', scopeId: d.scopeId }, ...(p.scopeId !== d.scopeId ? [{ capability: 'edit' as const, scopeId: p.scopeId }] : [])];
  },
  decide({ state, payload, actor }) {
    const d = visible(state, payload.docId, actor);
    if (!d) return reject('unknown-resource', UNKNOWN);
    if (!scopeCapabilities(state, actor.personId, d.scopeId).has('edit')) return reject('not-allowed', 'Moving a shared document needs the right to edit in its scope.');
    if (!own(state.scopes, payload.scopeId) || !holdsScope(state, actor.personId, payload.scopeId)) return reject('unknown-scope', 'There is no such scope you hold.');
    if (!scopeCapabilities(state, actor.personId, payload.scopeId).has('edit')) return reject('not-allowed', 'Moving into that scope needs the right to edit in it.');
    if (payload.scopeId === d.scopeId) return reject('no-change', 'The document is already in that scope.');
    // the event lives in the new scope; the old scope's holders learn only that the document left
    return accept({ docId: d.docId, scopeId: payload.scopeId }, { scopeId: payload.scopeId, withdrawFrom: d.scopeId });
  },
  reduce(state, event) {
    const p = event.payload as { docId: string; scopeId: ScopeId };
    change(state, p.docId, (d) => { d.scopeId = p.scopeId; });
  },
});

const docFormat = defineCommand({
  type: 'doc.format', payload: docFormatPayload,
  target,
  access: needIn('edit'),
  decide({ state, payload, actor }) {
    const d = visible(state, payload.docId, actor);
    if (!d) return reject('unknown-resource', UNKNOWN);
    if (!scopeCapabilities(state, actor.personId, d.scopeId).has('edit')) return reject('not-allowed', 'Changing a document\'s file format needs the right to edit in its scope.');
    if (d.state !== 'live') return reject('not-allowed', 'Only a live document has a text format.');
    if (JSON.stringify(d.format) === JSON.stringify(payload.format)) return reject('no-change', 'The document already has that format.');
    return accept({ docId: d.docId, format: payload.format }, { scopeId: d.scopeId });
  },
  reduce(state, event) {
    const p = event.payload as { docId: string; format: TextFormat };
    change(state, p.docId, (d) => { d.format = p.format; });
  },
});

const docCheckpoint = defineCommand({
  type: 'doc.checkpoint', payload: docCheckpointPayload,
  target,
  access: needIn('edit'),
  decide({ state, payload, actor }) {
    const d = visible(state, payload.docId, actor);
    if (!d) return reject('unknown-resource', UNKNOWN);
    if (!scopeCapabilities(state, actor.personId, d.scopeId).has('edit')) return reject('not-allowed', 'Recording a checkpoint needs the right to edit in the document\'s scope.');
    if (payload.ref.docId !== d.docId) return reject('invalid-payload', 'The checkpoint is of another document.');
    if (d.checkpoint && payload.ref.epoch === d.checkpoint.epoch && payload.ref.seq < d.checkpoint.seq) return reject('revision-conflict', 'A later checkpoint of this document is already recorded.');
    // the checkpoint's author is the one who recorded it, whatever the payload says
    const ref: CheckpointRef = { ...payload.ref, author: payload.ref.author };
    if (ref.author.personId !== actor.personId) return reject('not-allowed', 'A checkpoint names its own author.');
    return accept({ docId: d.docId, ref }, { scopeId: d.scopeId });
  },
  reduce(state, event) {
    const p = event.payload as { docId: string; ref: CheckpointRef };
    change(state, p.docId, (d) => { d.checkpoint = p.ref; d.checkpointSeq = event.seq; });
  },
});

// ---------------------------------------------------------------- comments and suggestions

function threadsOf(state: Readonly<ProjectState>, docId: string): Record<string, CommentThread> {
  return own(documentsOf(state)?.threads, docId) ?? {};
}
function suggestionsOf(state: Readonly<ProjectState>, docId: string): Record<string, Suggestion> {
  return own(documentsOf(state)?.suggestions, docId) ?? {};
}

const docComment = defineCommand({
  type: 'doc.comment', payload: docCommentPayload,
  target,
  access: needIn('discuss'),
  decide({ state, payload, actor }) {
    const d = visible(state, payload.docId, actor);
    if (!d) return reject('unknown-resource', UNKNOWN);
    if (!scopeCapabilities(state, actor.personId, d.scopeId).has('discuss')) return reject('not-allowed', 'Commenting needs the right to discuss in the document\'s scope.');
    if (d.state === 'deleted') return reject('not-allowed', 'The document is deleted.');
    const threads = threadsOf(state, d.docId);
    if ('threadId' in payload) {
      if (own(threads, payload.threadId)) return reject('exists', TAKEN_DETAIL);
      if (Object.keys(threads).length >= DOC_COMMAND_LIMITS.threads) return reject('limit', `A document keeps at most ${DOC_COMMAND_LIMITS.threads} comment threads.`);
      return accept({ docId: d.docId, threadId: payload.threadId, anchor: payload.anchor, body: payload.body, by: actorOf(actor) }, { scopeId: d.scopeId });
    }
    const t = own(threads, payload.replyTo);
    if (!t) return reject('unknown-resource', 'There is no such comment thread.');
    if (t.replies.length >= DOC_COMMAND_LIMITS.repliesPerThread) return reject('limit', `A thread keeps at most ${DOC_COMMAND_LIMITS.repliesPerThread} replies.`);
    if (t.replies.some((r) => r.id === payload.replyId)) return reject('exists', TAKEN_DETAIL);
    return accept({ docId: d.docId, replyTo: t.id, replyId: payload.replyId, body: payload.body, by: actorOf(actor) }, { scopeId: d.scopeId });
  },
  reduce(state, event) {
    const p = event.payload as { docId: string; threadId?: string; anchor?: TextAnchor; replyTo?: string; replyId?: string; body: string; by: DocActor };
    const all = documentsFor(state).threads;
    const threads = own(all, p.docId) ?? (all[p.docId] = Object.create(null) as Record<string, CommentThread>);
    if (p.threadId && p.anchor) threads[p.threadId] = { id: p.threadId, docId: p.docId, anchor: p.anchor, author: p.by, body: p.body, seq: event.seq, replies: [], resolved: null };
    else if (p.replyTo && p.replyId) {
      const t = own(threads, p.replyTo);
      if (t) t.replies = [...t.replies, { id: p.replyId, author: p.by, body: p.body, seq: event.seq }];
    }
  },
});

const docCommentResolve = defineCommand({
  type: 'doc.comment.resolve', payload: docCommentResolvePayload,
  target,
  access: needIn('discuss'),
  decide({ state, payload, actor }) {
    const d = visible(state, payload.docId, actor);
    if (!d) return reject('unknown-resource', UNKNOWN);
    if (!scopeCapabilities(state, actor.personId, d.scopeId).has('discuss')) return reject('not-allowed', 'Resolving a thread needs the right to discuss in the document\'s scope.');
    const t = own(threadsOf(state, d.docId), payload.threadId);
    if (!t) return reject('unknown-resource', 'There is no such comment thread.');
    if (!!t.resolved === payload.resolved) return reject('no-change', payload.resolved ? 'The thread is already resolved.' : 'The thread is already open.');
    return accept({ docId: d.docId, threadId: t.id, resolved: payload.resolved, by: actorOf(actor) }, { scopeId: d.scopeId });
  },
  reduce(state, event) {
    const p = event.payload as { docId: string; threadId: string; resolved: boolean; by: DocActor };
    const t = own(threadsOf(state, p.docId), p.threadId);
    if (t) t.resolved = p.resolved ? { by: p.by, seq: event.seq } : null;
  },
});

const docSuggest = defineCommand({
  type: 'doc.suggest', payload: docSuggestPayload,
  target,
  access: needIn('suggest'),
  decide({ state, payload, actor }) {
    const d = visible(state, payload.docId, actor);
    if (!d) return reject('unknown-resource', UNKNOWN);
    if (!scopeCapabilities(state, actor.personId, d.scopeId).has('suggest')) return reject('not-allowed', 'Suggesting needs the right to suggest in the document\'s scope.');
    if (d.state !== 'live') return reject('not-allowed', 'Only a live document takes suggestions.');
    const all = suggestionsOf(state, d.docId);
    if (own(all, payload.suggestionId)) return reject('exists', TAKEN_DETAIL);
    if (Object.keys(all).length >= DOC_COMMAND_LIMITS.suggestions) return reject('limit', `A document keeps at most ${DOC_COMMAND_LIMITS.suggestions} suggestions.`);
    return accept({ ...payload, by: actorOf(actor) }, { scopeId: d.scopeId });
  },
  reduce(state, event) {
    const p = event.payload as { docId: string; suggestionId: string; anchor: TextAnchor; replacement: string; note: string; by: DocActor };
    const all = documentsFor(state).suggestions;
    const list = own(all, p.docId) ?? (all[p.docId] = Object.create(null) as Record<string, Suggestion>);
    list[p.suggestionId] = { id: p.suggestionId, docId: p.docId, anchor: p.anchor, author: p.by, replacement: p.replacement, note: p.note, seq: event.seq, status: 'open', decidedBy: null };
  },
});

const docSuggestionDecide = defineCommand({
  type: 'doc.suggestion.decide', payload: docSuggestionDecidePayload,
  target,
  // accepting or declining is an editor's decision; withdrawing is the author's own
  access: (p, state, actor) => {
    const d = visible(state, p.docId, actor);
    if (!d) return null;
    return { capability: p.decision === 'withdrawn' ? 'suggest' : 'edit', scopeId: d.scopeId };
  },
  decide({ state, payload, actor }) {
    const d = visible(state, payload.docId, actor);
    if (!d) return reject('unknown-resource', UNKNOWN);
    const s = own(suggestionsOf(state, d.docId), payload.suggestionId);
    if (!s) return reject('unknown-resource', 'There is no such suggestion.');
    if (s.status !== 'open') return reject('no-change', 'The suggestion was already decided.');
    if (payload.decision === 'withdrawn') {
      if (s.author.personId !== actor.personId) return reject('not-allowed', 'Only its author withdraws a suggestion.');
    } else if (!scopeCapabilities(state, actor.personId, d.scopeId).has('edit')) return reject('not-allowed', 'Deciding a suggestion needs the right to edit in the document\'s scope.');
    return accept({ docId: d.docId, suggestionId: s.id, decision: payload.decision, by: actorOf(actor) }, { scopeId: d.scopeId });
  },
  reduce(state, event) {
    const p = event.payload as { docId: string; suggestionId: string; decision: Suggestion['status']; by: DocActor };
    const s = own(suggestionsOf(state, p.docId), p.suggestionId);
    if (s) { s.status = p.decision; s.decidedBy = p.by; }
  },
});

export const DOCUMENT_COMMANDS: readonly CommandSpec[] = [
  docCreate, docRename, docDelete, docRestore, docScope, docFormat, docCheckpoint, docComment, docCommentResolve, docSuggest, docSuggestionDecide,
] as CommandSpec[];

/** For tests and the engine: the type of an accepted document event, and the document it names. */
export const documentOfEvent = (e: LogEvent): string | null => (e.target.type === 'document' ? e.target.id : null);
