import { z } from 'zod/v3';
import { documentIdSchema } from '../../../shared/collab/doc-commands.js';
import { hashSchema, seqSchema, tokenSchema, type ScopeId } from '../../../shared/collab/ids.js';
import type { LogEvent } from '../../../shared/collab/protocol.js';
import {
  CONTEXT_RULE, KNOWLEDGE_COMMAND_TYPES, KNOWLEDGE_LIMITS, basisSchema, decisionLinkPayload, draftCreatePayload, instructionsSetPayload, itemAddPayload, itemSetSchema,
  ITEM_KINDS, refKey, sourceRefs,
  type Basis, type Citation, type ContextView, type DecisionLogView, type DraftStatus, type DraftView, type InstructionVersion, type InstructionsView, type ItemKind,
  type ItemSource, type ItemVersion, type ItemView, type KnowledgeRef, type PassageKind, type SearchResult, type StaleReason,
} from '../../../shared/collab/knowledge.js';
import { MAIN_CONVERSATION, RECORD_ID_RE, conversationIdSchema, decisionProposePayload, recordIdSchema, type RoomActor } from '../../../shared/collab/room.js';
import type { KnowledgeRow, KnowledgeRows } from '../store/knowledge-rows.js';

/**
 * One project's shared knowledge as this device holds it (package 3D): the read side of the knowledge command types,
 * plus what it needs of the room's and the documents' events to cite sources and to tell when one changed. It applies
 * events already projected for this device's person (on the host by the core's `projectEvents`, on a replica by its host
 * before they were sent) to the device's own rows and index (store/knowledge-rows.ts), and answers search and reads from
 * them. It never decides who may see what: it holds only what it was given, drops a scope the moment its person no
 * longer holds it, and hides anything that drew on a source that has since left this person's sight (a document moved
 * to a scope they do not hold). Applying is idempotent: a record is made once, whatever arrives again.
 */

export type KnowledgeEvent = Pick<LogEvent, 'type' | 'target' | 'actor' | 'scopeId' | 'issuedAt' | 'revision'> & { payload?: unknown };
export interface KnowledgeOutput { change: 'item' | 'draft' | 'instructions' | 'decision' | 'index' | 'history'; id: string | null }

/** The room's and the documents' events the knowledge set follows, beside its own. */
const SOURCE_TYPES = [
  'room.conversation.create', 'room.message.edit', 'room.message.delete', 'room.task.update', 'room.decision.propose', 'room.decision.accept', 'room.decision.supersede',
  'doc.create', 'doc.rename', 'doc.delete', 'doc.restore', 'doc.scope', 'doc.checkpoint',
] as const;
export const FOLLOWED_TYPES: readonly string[] = [...KNOWLEDGE_COMMAND_TYPES, ...SOURCE_TYPES];
const FOLLOWED = new Set(FOLLOWED_TYPES);
export const isFollowed = (type: string): boolean => FOLLOWED.has(type);

const tombstone = z.object({ withdrawn: z.literal(true) }).passthrough();
const PAYLOADS: Record<string, z.ZodTypeAny> = {
  'knowledge.item.add': z.union([tombstone, itemAddPayload.extend({ basis: basisSchema }).passthrough()]),
  'knowledge.item.revise': z.union([tombstone, z.object({ itemId: recordIdSchema, set: itemSetSchema, basis: basisSchema.optional() }).passthrough()]),
  'knowledge.item.withdraw': z.object({ itemId: recordIdSchema }).passthrough(),
  'knowledge.draft.create': draftCreatePayload.extend({ basis: basisSchema }).passthrough(),
  'knowledge.draft.accept': z.object({ draftId: recordIdSchema }).passthrough(),
  'knowledge.draft.decline': z.object({ draftId: recordIdSchema }).passthrough(),
  'knowledge.instructions.set': instructionsSetPayload.extend({ version: seqSchema }).passthrough(),
  'knowledge.decision.link': decisionLinkPayload.passthrough(),
  'room.conversation.create': z.object({ conversationId: conversationIdSchema, title: z.string().max(400) }).passthrough(),
  'room.message.edit': z.object({ messageId: recordIdSchema }).passthrough(),
  'room.message.delete': z.object({ messageId: recordIdSchema }).passthrough(),
  'room.task.update': z.object({ taskId: recordIdSchema }).passthrough(),
  'room.decision.propose': decisionProposePayload.passthrough(),
  'room.decision.accept': z.object({ decisionId: recordIdSchema }).passthrough(),
  'room.decision.supersede': z.object({ decisionId: recordIdSchema, by: recordIdSchema }).passthrough(),
  'doc.create': z.object({ docId: documentIdSchema, path: z.string().max(1024) }).passthrough(),
  'doc.rename': z.object({ docId: documentIdSchema, path: z.string().max(1024) }).passthrough(),
  'doc.delete': z.object({ docId: documentIdSchema }).passthrough(),
  'doc.restore': z.object({ docId: documentIdSchema }).passthrough(),
  'doc.scope': z.object({ docId: documentIdSchema, scopeId: tokenSchema }).passthrough(),
  'doc.checkpoint': z.object({ docId: documentIdSchema, ref: z.object({ textHash: hashSchema }).passthrough() }).passthrough(),
};
const MAKES = new Set(['knowledge.item.add', 'knowledge.draft.create', 'room.decision.propose']);

interface ItemBody {
  title: string; text: string; tags: string[]; source: ItemSource; basis: Basis; contributor: RoomActor; at: number; revision: number;
  status: 'active' | 'withdrawn'; versions: ItemVersion[];
}
interface DraftBody extends Omit<DraftView, 'draftId' | 'scopeId' | 'sources' | 'stale'> { sources: KnowledgeRef[]; basis: Basis }
type DecisionBody = Omit<DecisionLogView, 'decisionId' | 'scopeId' | 'citedBy'>;
interface EntityBody { rev?: number; ckRev?: number; ckHash?: string | null; path?: string; title?: string }

const json = <T>(text: string): T => JSON.parse(text) as T;
const actorOf = (e: KnowledgeEvent): RoomActor => ({ personId: e.actor.personId, deviceId: e.actor.deviceId, agent: e.actor.agent ?? null });
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
/** A withdrawn item keeps only the kind of source it had (its row's tag). */
const kindOf = (tag: string | null): ItemKind => ((ITEM_KINDS as readonly string[]).includes(tag ?? '') ? tag as ItemKind : 'note');

/** Splits a text into passages of at most KNOWLEDGE_LIMITS.passageChars, at paragraph breaks, then at spaces. */
export function passagesOf(text: string, max: number = KNOWLEDGE_LIMITS.passageChars): string[] {
  const out: string[] = [];
  let current = '';
  const push = () => { if (current.trim()) out.push(current.trim()); current = ''; };
  for (const para of text.split(/\n\s*\n/)) {
    let rest = para;
    while (rest.length > max) {
      let at = rest.lastIndexOf(' ', max);
      if (at < max / 2) at = max;
      if (current) push();
      out.push(rest.slice(0, at).trim());
      rest = rest.slice(at);
    }
    if (current.length + rest.length + 2 > max) push();
    current = current ? `${current}\n\n${rest}` : rest;
  }
  push();
  return out.slice(0, 64);
}

export class KnowledgeModel {
  readonly rows: KnowledgeRows;
  /** Events that did not fit their shape and were not applied; for diagnostics and tests. */
  skipped = 0;

  constructor(rows: KnowledgeRows) {
    this.rows = rows;
  }

  history(): 'complete' | 'partial' { return this.rows.state('gap') ? 'partial' : 'complete'; }
  noteGap(at: number): void { if (!this.rows.state('gap')) this.rows.setState('gap', String(at)); }

  /** Keeps only what this person holds now; returns how many rows went or were hidden. */
  reconcileScopes(held: ReadonlySet<ScopeId>): number {
    const key = [...held].sort().join(' ');
    if (this.rows.state('held') === key) return 0;
    const dropped = this.rows.deleteOutside([...held]);
    this.rows.setState('held', key);
    return dropped;
  }

  // ---------------------------------------------------------------- applying

  /** A resource left this person's sight (the core's withdrawn note): what drew on it is hidden from now on. */
  applyWithdrawn(target: { type: string; id: string }): KnowledgeOutput[] {
    const type = target.type === 'knowledge' ? 'item' : target.type;
    const id = `${type}:${target.id}`;
    const had = this.rows.get('entity', id);
    this.rows.put({ kind: 'entity', id, scope: had?.scope ?? '', tag: 'withdrawn', body: '{}' });
    return [{ change: 'index', id: null }];
  }

  apply(e: KnowledgeEvent): KnowledgeOutput[] {
    const schema = PAYLOADS[e.type];
    if (!schema) return [];
    const parsed = schema.safeParse(e.payload);
    if (!parsed.success || (MAKES.has(e.type) && !RECORD_ID_RE.test(e.target.id))) { this.skipped++; return []; }
    const p = parsed.data as Record<string, any>;
    switch (e.type) {
      case 'knowledge.item.add': return this.itemAdd(e, p);
      case 'knowledge.item.revise': return this.itemRevise(e, p);
      case 'knowledge.item.withdraw': return this.itemWithdraw(e, String(p.itemId));
      case 'knowledge.draft.create': return this.draftCreate(e, p);
      case 'knowledge.draft.accept': case 'knowledge.draft.decline': return this.draftDecide(e, String(p.draftId), e.type === 'knowledge.draft.accept' ? 'accepted' : 'declined');
      case 'knowledge.instructions.set': return this.instructions(e, p);
      case 'knowledge.decision.link': return this.decisionLink(e, p);
      case 'room.decision.propose': return this.decisionPropose(e, p);
      case 'room.decision.accept': return this.decisionAccept(e, String(p.decisionId));
      case 'room.decision.supersede': return this.decisionSupersede(e, String(p.decisionId), String(p.by));
      case 'room.conversation.create': this.entity('conversation', String(p.conversationId), e.scopeId, 'live', { title: cut(String(p.title), 300) }); return [];
      case 'room.message.edit': this.entity('message', String(p.messageId), e.scopeId, null, { rev: e.revision }); return [{ change: 'index', id: null }];
      case 'room.message.delete': this.entity('message', String(p.messageId), e.scopeId, 'deleted', { rev: e.revision }); return [{ change: 'index', id: null }];
      case 'room.task.update': this.entity('task', String(p.taskId), e.scopeId, null, { rev: e.revision }); return [{ change: 'index', id: null }];
      case 'doc.create': this.entity('document', String(p.docId), e.scopeId, 'live', { path: cut(String(p.path), 400), rev: e.revision, ckRev: 0, ckHash: null }); return [];
      case 'doc.rename': this.entity('document', String(p.docId), e.scopeId, null, { path: cut(String(p.path), 400) }); return [];
      case 'doc.delete': this.entity('document', String(p.docId), e.scopeId, 'deleted', { rev: e.revision }); return [{ change: 'index', id: null }];
      case 'doc.restore': this.entity('document', String(p.docId), e.scopeId, 'live', { rev: e.revision }); return [{ change: 'index', id: null }];
      // the event is in the document's new scope: receiving it means this person sees the document there
      case 'doc.scope': this.entity('document', String(p.docId), e.scopeId, 'live', {}, true); return [{ change: 'index', id: null }];
      case 'doc.checkpoint': this.entity('document', String(p.docId), e.scopeId, null, { ckRev: e.revision, ckHash: String(p.ref.textHash) }); return [{ change: 'index', id: null }];
      default: return [];
    }
  }

  /** Records what is known of an entity a source may name; `tag` null keeps its state, `rescope` moves it. */
  private entity(type: string, id: string, scope: string, tag: string | null, patch: EntityBody, rescope = false): void {
    const key = `${type}:${id}`, had = this.rows.get('entity', key);
    const body = { ...(had ? json<EntityBody>(had.body) : {}), ...patch };
    // receiving an event about it means this person sees it: a tombstone left by a lost scope is lifted
    const nextTag = tag ?? (had?.tag && had.tag !== 'withdrawn' ? had.tag : 'live');
    this.rows.put({ kind: 'entity', id: key, scope: rescope || !had ? scope : had.scope, tag: nextTag, body: JSON.stringify(body) });
  }

  private index(kind: PassageKind, id: string, scope: string, title: string, text: string): void {
    this.rows.setPassages(kind, id, scope, cut(title, KNOWLEDGE_LIMITS.titleChars), passagesOf(text));
  }

  private itemAdd(e: KnowledgeEvent, p: Record<string, any>): KnowledgeOutput[] {
    const id = e.target.id;
    if (this.rows.get('item', id)) return [];
    if (p.withdrawn === true) {
      // arrived after it was withdrawn: only that it was there, never what it said
      const body: ItemBody = { title: '', text: '', tags: [], source: { kind: 'note' }, basis: {}, contributor: actorOf(e), at: e.issuedAt, revision: e.revision, status: 'withdrawn', versions: [] };
      this.rows.insertNew({ kind: 'item', id, scope: e.scopeId, tag: String(p.kind ?? 'note'), body: JSON.stringify(body) });
      return [{ change: 'item', id }];
    }
    const body: ItemBody = { title: p.title, text: p.text, tags: [...p.tags], source: p.source, basis: { ...p.basis }, contributor: actorOf(e), at: e.issuedAt, revision: e.revision, status: 'active', versions: [] };
    this.rows.insertNew({ kind: 'item', id, scope: e.scopeId, tag: body.source.kind, body: JSON.stringify(body) });
    this.index('item', id, e.scopeId, body.title, `${body.text}\n\n${body.tags.join(' ')}`);
    this.rows.setCites('item', id, sourceRefs(body.source).map(refKey).concat(body.source.kind === 'conversation' ? [`conversation:${body.source.conversationId}`] : []));
    return [{ change: 'item', id }];
  }

  private itemRevise(e: KnowledgeEvent, p: Record<string, any>): KnowledgeOutput[] {
    if (p.withdrawn === true) return [];
    const id = String(p.itemId), row = this.rows.get('item', id);
    if (!row) return [];
    const body = json<ItemBody>(row.body);
    if (body.status !== 'active' || e.revision <= body.revision) return [];
    body.versions = [...body.versions, { title: body.title, text: body.text, at: body.at, revision: body.revision, by: body.contributor }].slice(-KNOWLEDGE_LIMITS.versionsKept);
    const set = p.set as { title?: string; text?: string; tags?: string[]; source?: ItemSource };
    if (set.title !== undefined) body.title = set.title;
    if (set.text !== undefined) body.text = set.text;
    if (set.tags !== undefined) body.tags = [...set.tags];
    if (set.source && p.basis) { body.source = set.source; body.basis = { ...p.basis }; }
    body.at = e.issuedAt;
    body.revision = e.revision;
    this.rows.update('item', id, { body: JSON.stringify(body) });
    this.index('item', id, row.scope, body.title, `${body.text}\n\n${body.tags.join(' ')}`);
    this.rows.setCites('item', id, sourceRefs(body.source).map(refKey).concat(body.source.kind === 'conversation' ? [`conversation:${body.source.conversationId}`] : []));
    return [{ change: 'item', id }];
  }

  private itemWithdraw(e: KnowledgeEvent, id: string): KnowledgeOutput[] {
    const row = this.rows.get('item', id);
    if (!row) return [];
    const body = json<ItemBody>(row.body);
    if (body.status === 'withdrawn') return [];
    // nothing of what it said stays on this device: only that it was there and who withdrew it when
    const next: ItemBody = { ...body, title: '', text: '', tags: [], versions: [], source: { kind: 'note' }, basis: {}, status: 'withdrawn', revision: Math.max(body.revision, e.revision), at: e.issuedAt };
    this.rows.update('item', id, { body: JSON.stringify(next) });
    this.rows.dropPassages('item', id);
    this.rows.setCites('item', id, []);
    return [{ change: 'item', id }];
  }

  private draftCreate(e: KnowledgeEvent, p: Record<string, any>): KnowledgeOutput[] {
    const id = e.target.id;
    if (this.rows.get('draft', id)) return [];
    const body: DraftBody = {
      kind: p.kind, title: p.title, text: p.text, uncertainty: p.uncertainty, confidence: p.confidence, actions: p.actions, sources: p.sources, basis: { ...p.basis },
      status: 'draft', draftedBy: actorOf(e), decidedBy: null, decidedAt: null, at: e.issuedAt, revision: e.revision,
    };
    this.rows.insertNew({ kind: 'draft', id, scope: e.scopeId, tag: 'draft', body: JSON.stringify(body) });
    this.index('draft', id, e.scopeId, body.title, `${body.text}\n\n${body.actions.map((a) => a.text).join('\n')}`);
    this.rows.setCites('draft', id, body.sources.map(refKey));
    return [{ change: 'draft', id }];
  }

  private draftDecide(e: KnowledgeEvent, id: string, status: DraftStatus): KnowledgeOutput[] {
    const row = this.rows.get('draft', id);
    if (!row) return [];
    const body = json<DraftBody>(row.body);
    if (body.status !== 'draft') return [];
    Object.assign(body, { status, decidedBy: e.actor.personId, decidedAt: e.issuedAt, revision: e.revision });
    this.rows.update('draft', id, { body: JSON.stringify(body), tag: status });
    if (status === 'declined') this.rows.dropPassages('draft', id);
    return [{ change: 'draft', id }];
  }

  private instructions(e: KnowledgeEvent, p: Record<string, any>): KnowledgeOutput[] {
    const scopeId = String(p.scopeId), version = Number(p.version);
    const id = `${scopeId}#${version}`;
    if (this.rows.get('instruction', id)) return [];
    const v: InstructionVersion = { scopeId, version, text: p.text, note: p.note, setBy: actorOf(e), at: e.issuedAt };
    this.rows.insertNew({ kind: 'instruction', id, scope: e.scopeId, tag: null, body: JSON.stringify(v) });
    const current = this.currentInstructions(scopeId);
    if (current && current.version === version) {
      if (v.text.trim()) this.index('instruction', scopeId, e.scopeId, 'Shared agent instructions', v.text);
      else this.rows.dropPassages('instruction', scopeId);
    }
    for (const old of this.rows.withPrefix('instruction', `${scopeId}#`, 10_000).slice(KNOWLEDGE_LIMITS.instructionVersionsKept)) this.rows.remove('instruction', old.id);
    return [{ change: 'instructions', id: scopeId }];
  }

  private decisionPropose(e: KnowledgeEvent, p: Record<string, any>): KnowledgeOutput[] {
    const id = e.target.id;
    if (this.rows.get('decision', id)) return [];
    const by = actorOf(e);
    const body: DecisionBody = {
      statement: p.statement, status: 'proposed', proposedBy: by, acceptedBy: null, acceptedAt: null, supersededBy: null, supersedes: [],
      links: (p.links as Array<{ type: KnowledgeRef['type']; id: string }>).map((l) => ({ type: l.type, id: l.id, from: 'proposal' as const })),
      history: [{ change: 'proposed', by, at: e.issuedAt, revision: e.revision, detail: null }], at: e.issuedAt, revision: e.revision,
    };
    this.rows.insertNew({ kind: 'decision', id, scope: e.scopeId, tag: 'proposed', body: JSON.stringify(body) });
    this.index('decision', id, e.scopeId, 'Decision', body.statement);
    return [{ change: 'decision', id }];
  }

  private changeDecision(id: string, fn: (b: DecisionBody) => boolean): boolean {
    const row = this.rows.get('decision', id);
    if (!row) return false;
    const body = json<DecisionBody>(row.body);
    if (!fn(body)) return false;
    if (body.history.length > 64) body.history = [body.history[0]!, ...body.history.slice(-63)];
    this.rows.update('decision', id, { body: JSON.stringify(body), tag: body.status });
    return true;
  }

  private decisionAccept(e: KnowledgeEvent, id: string): KnowledgeOutput[] {
    const done = this.changeDecision(id, (b) => {
      if (b.status !== 'proposed') return false;
      Object.assign(b, { status: 'accepted', acceptedBy: e.actor.personId, acceptedAt: e.issuedAt, revision: e.revision });
      b.history.push({ change: 'accepted', by: actorOf(e), at: e.issuedAt, revision: e.revision, detail: null });
      return true;
    });
    return done ? [{ change: 'decision', id }] : [];
  }

  /** The old decision keeps its statement, acceptance and history; it is marked superseded and gains one history entry. */
  private decisionSupersede(e: KnowledgeEvent, id: string, by: string): KnowledgeOutput[] {
    const done = this.changeDecision(id, (b) => {
      if (b.status === 'superseded') return false;
      Object.assign(b, { status: 'superseded', supersededBy: by, revision: e.revision });
      b.history.push({ change: 'superseded', by: actorOf(e), at: e.issuedAt, revision: e.revision, detail: by });
      return true;
    });
    if (!done) return [];
    this.changeDecision(by, (b) => { if (b.supersedes.includes(id)) return false; b.supersedes = [...b.supersedes, id].slice(-64); return true; });
    return [{ change: 'decision', id }, { change: 'decision', id: by }, { change: 'index', id: null }];
  }

  private decisionLink(e: KnowledgeEvent, p: Record<string, any>): KnowledgeOutput[] {
    const id = String(p.decisionId), refs = p.refs as KnowledgeRef[], on = p.on === true;
    const done = this.changeDecision(id, (b) => {
      const keys = new Set(b.links.filter((l) => l.from === 'link').map(refKey));
      if (on) { for (const r of refs) if (!keys.has(refKey(r))) b.links.push({ type: r.type, id: r.id, from: 'link' }); }
      else { const drop = new Set(refs.map(refKey)); b.links = b.links.filter((l) => l.from !== 'link' || !drop.has(refKey(l))); }
      b.links = b.links.slice(0, KNOWLEDGE_LIMITS.decisionLinks + 16);
      b.history.push({ change: on ? 'linked' : 'unlinked', by: actorOf(e), at: e.issuedAt, revision: e.revision, detail: cut(refs.map(refKey).join(' '), 240) });
      return true;
    });
    return done ? [{ change: 'decision', id }] : [];
  }

  // ---------------------------------------------------------------- what is visible, stale, superseded

  private entityRow(ref: { type: string; id: string }): { tag: string | null; body: EntityBody } | null {
    const row = this.rows.get('entity', refKey(ref));
    return row ? { tag: row.tag, body: json<EntityBody>(row.body) } : null;
  }

  /** Something drew on a source that has since left this person's sight: it is not shown to them. */
  private hiddenBy(refs: readonly KnowledgeRef[]): boolean {
    return refs.some((r) => this.entityRow(r)?.tag === 'withdrawn');
  }

  /** How one source stands against the revision it was taken at (and, for a document, the text hash read then). */
  private staleOf(ref: KnowledgeRef, basis: number, textHash: string | null): StaleReason | null {
    if (ref.type === 'item') {
      const row = this.rows.get('item', ref.id);
      if (!row) return null;
      const b = json<ItemBody>(row.body);
      return b.status === 'withdrawn' ? 'source-deleted' : b.revision > basis ? 'source-changed' : null;
    }
    if (ref.type === 'draft') return this.rows.get('draft', ref.id)?.tag === 'declined' ? 'source-deleted' : null;
    if (ref.type === 'decision' || ref.type === 'conversation') return null;
    const e = this.entityRow(ref);
    if (!e) return null;
    if (e.tag === 'deleted') return (e.body.rev ?? 0) > basis || ref.type === 'document' ? 'source-deleted' : null;
    if (ref.type === 'document') {
      const ck = e.body.ckRev ?? 0;
      if (ck > basis && (textHash === null || (e.body.ckHash ?? null) !== textHash)) return 'source-changed';
      return null;
    }
    return (e.body.rev ?? 0) > basis ? 'source-changed' : null;
  }

  private staleAll(refs: readonly KnowledgeRef[], basis: Basis, textHash: string | null): StaleReason | null {
    let out: StaleReason | null = null;
    for (const r of refs) {
      const s = this.staleOf(r, basis[refKey(r)] ?? 0, r.type === 'document' ? textHash : null);
      if (s === 'source-deleted') return s;
      if (s) out = s;
    }
    return out;
  }

  private supersededOf(refs: readonly KnowledgeRef[]): string | null {
    for (const r of refs) {
      if (r.type !== 'decision') continue;
      const row = this.rows.get('decision', r.id);
      if (row?.tag === 'superseded') return json<DecisionBody>(row.body).supersededBy;
    }
    return null;
  }

  private citationOf(body: ItemBody): Citation {
    const s = body.source;
    const rev = (key: string) => (body.basis[key] !== undefined ? `r${body.basis[key]}` : null);
    switch (s.kind) {
      case 'document': {
        const path = this.entityRow({ type: 'document', id: s.docId })?.body.path;
        return { label: `${path ? `“${cut(path, 300)}”` : 'A shared document'}${s.range ? `, characters ${s.range.from} to ${s.range.to}` : ''}`, sourceId: s.docId, sourceRevision: s.textHash };
      }
      case 'conversation': {
        const title = s.conversationId === MAIN_CONVERSATION ? 'the project conversation' : this.entityRow({ type: 'conversation', id: s.conversationId })?.body.title;
        const max = Math.max(0, ...s.messageIds.map((m) => body.basis[`message:${m}`] ?? 0));
        return { label: `${s.messageIds.length} message${s.messageIds.length === 1 ? '' : 's'} in ${title ? (title === 'the project conversation' ? title : `“${cut(title, 200)}”`) : 'a conversation'}`, sourceId: s.conversationId, sourceRevision: `r${max}` };
      }
      case 'reference': return { label: cut(s.note ? `${s.url} (${s.note})` : s.url, 400), sourceId: cut(s.url, 240), sourceRevision: null };
      case 'decision': {
        const row = this.rows.get('decision', s.decisionId);
        return { label: row ? `Decision “${cut(json<DecisionBody>(row.body).statement, 200)}”` : 'A decision', sourceId: s.decisionId, sourceRevision: rev(`decision:${s.decisionId}`) };
      }
      case 'evidence': return { label: `Evidence: ${cut(s.label, 380)}`, sourceId: s.taskId, sourceRevision: s.contentHash };
      case 'note': return { label: 'A note its contributor shared', sourceId: null, sourceRevision: null };
    }
  }

  private itemBody(row: KnowledgeRow): ItemBody { return json<ItemBody>(row.body); }

  itemVisible(row: KnowledgeRow): boolean {
    const b = this.itemBody(row);
    return b.status === 'active' && !this.hiddenBy(sourceRefs(b.source));
  }

  itemView(row: KnowledgeRow): ItemView {
    const b = this.itemBody(row), refs = sourceRefs(b.source);
    return {
      itemId: row.id, scopeId: row.scope, kind: b.status === 'withdrawn' ? kindOf(row.tag) : b.source.kind, title: b.title, text: b.text, tags: b.tags, source: b.source, basis: b.basis,
      contributor: b.contributor, at: b.at, revision: b.revision, status: b.status,
      stale: b.status === 'active' ? this.staleAll(refs, b.basis, b.source.kind === 'document' ? b.source.textHash : null) : null,
      superseded: this.supersededOf(refs), citation: this.citationOf(b),
    };
  }

  /** An item this person may see now (withdrawn ones by id only, as tombstones), with its earlier versions. */
  item(id: string): { item: ItemView; versions: ItemVersion[] } | null {
    const row = this.rows.get('item', id);
    if (!row) return null;
    const b = this.itemBody(row);
    if (b.status === 'active' && !this.itemVisible(row)) return null;
    return { item: this.itemView(row), versions: b.versions };
  }

  draftVisible(row: KnowledgeRow): boolean {
    return !this.hiddenBy(json<DraftBody>(row.body).sources);
  }

  draftView(row: KnowledgeRow): DraftView {
    const { basis, sources, ...b } = json<DraftBody>(row.body);
    return {
      draftId: row.id, scopeId: row.scope, ...b,
      sources: sources.map((ref) => ({ ref, stale: this.staleOf(ref, basis[refKey(ref)] ?? 0, null), superseded: this.supersededOf([ref]) })),
      stale: this.staleAll(sources, basis, null),
    };
  }

  draft(id: string): DraftView | null {
    const row = this.rows.get('draft', id);
    return row && this.draftVisible(row) ? this.draftView(row) : null;
  }

  decisionView(row: KnowledgeRow): DecisionLogView {
    const b = json<DecisionBody>(row.body);
    const citedBy: DecisionLogView['citedBy'] = [];
    for (const c of this.rows.citedBy(`decision:${row.id}`, 200)) {
      if (citedBy.length >= 64) break;
      const r = c.kind === 'item' ? this.rows.get('item', c.id) : c.kind === 'draft' ? this.rows.get('draft', c.id) : null;
      if (!r) continue;
      if (c.kind === 'item' ? !this.itemVisible(r) : !this.draftVisible(r)) continue;
      citedBy.push({ kind: c.kind as 'item' | 'draft', id: c.id, title: json<{ title: string }>(r.body).title });
    }
    return { decisionId: row.id, scopeId: row.scope, ...b, citedBy };
  }

  decision(id: string): DecisionLogView | null {
    const row = this.rows.get('decision', id);
    return row ? this.decisionView(row) : null;
  }

  // ---------------------------------------------------------------- instructions

  currentInstructions(scopeId: string): InstructionVersion | null {
    const top = this.rows.withPrefix('instruction', `${scopeId}#`, KNOWLEDGE_LIMITS.instructionVersionsKept);
    let best: InstructionVersion | null = null;
    for (const r of top) { const v = json<InstructionVersion>(r.body); if (!best || v.version > best.version) best = v; }
    return best;
  }

  instructionsOf(scopeId: string): InstructionsView {
    const versions = this.rows.withPrefix('instruction', `${scopeId}#`, KNOWLEDGE_LIMITS.instructionVersionsKept).map((r) => json<InstructionVersion>(r.body)).sort((a, b) => b.version - a.version);
    return { scopeId, current: versions[0] ?? null, versions };
  }

  /** Every scope this device holds instructions for, each with its current version and those kept before it. */
  instructionScopes(): InstructionsView[] {
    const scopes = new Set<string>();
    for (const r of this.rows.after('instruction', 0, 50_000)) scopes.add(json<InstructionVersion>(r.body).scopeId);
    return [...scopes].sort().slice(0, 256).map((s) => this.instructionsOf(s));
  }

  // ---------------------------------------------------------------- search

  /**
   * Passages for a query, from this device's index of what its person may read: each with its citation, source and
   * revision, contributor, status, and whether its source changed since (stale) or its decision was superseded. Drafts
   * only when asked for (declined ones never); superseded decisions are shown, marked, unless asked to leave them out.
   */
  search(query: string, o: { kinds?: readonly PassageKind[]; drafts?: boolean; superseded?: boolean; limit?: number } = {}): SearchResult[] {
    const limit = Math.min(o.limit ?? 20, KNOWLEDGE_LIMITS.results), kinds = new Set(o.kinds ?? ['item', 'draft', 'instruction', 'decision']);
    const out: SearchResult[] = [];
    for (const hit of this.rows.search(query)) {
      if (out.length >= limit) break;
      if (!kinds.has(hit.kind as PassageKind)) continue;
      const r = this.resultOf(hit, o);
      if (r) out.push(r);
    }
    return out;
  }

  private resultOf(hit: { kind: string; id: string; n: number; scope: string; title: string; body: string; score: number; snippet: string }, o: { drafts?: boolean; superseded?: boolean }): SearchResult | null {
    const base = { passageId: `${hit.kind}:${hit.id}#${hit.n}`, id: hit.id, scopeId: hit.scope, title: cut(hit.title, KNOWLEDGE_LIMITS.titleChars), snippet: cut(hit.snippet, KNOWLEDGE_LIMITS.snippetChars), text: hit.body, score: hit.score };
    if (hit.kind === 'item') {
      const row = this.rows.get('item', hit.id);
      if (!row || !this.itemVisible(row)) return null;
      const v = this.itemView(row);
      if (v.superseded && o.superseded === false) return null;
      return { ...base, kind: 'item', itemKind: v.kind, citation: v.citation, contributor: v.contributor, status: v.status, stale: v.stale, superseded: v.superseded, draft: false, uncertainty: null, confidence: null };
    }
    if (hit.kind === 'draft') {
      const row = this.rows.get('draft', hit.id);
      if (!row || row.tag === 'declined' || !this.draftVisible(row)) return null;
      const v = this.draftView(row);
      if (v.status === 'draft' && !o.drafts) return null;
      const label = `${v.kind === 'summary' ? 'Summary' : 'Action list'}${v.status === 'draft' ? ' (draft, not accepted)' : ''}`;
      return { ...base, kind: 'draft', itemKind: null, citation: { label, sourceId: v.draftId, sourceRevision: `r${v.revision}` }, contributor: v.draftedBy, status: v.status, stale: v.stale, superseded: null, draft: v.status === 'draft', uncertainty: v.uncertainty, confidence: v.confidence };
    }
    if (hit.kind === 'instruction') {
      const v = this.currentInstructions(hit.id);
      if (!v) return null;
      return { ...base, kind: 'instruction', itemKind: null, citation: { label: `Shared agent instructions, version ${v.version}`, sourceId: `instructions:${v.scopeId}`, sourceRevision: `v${v.version}` }, contributor: v.setBy, status: 'current', stale: null, superseded: null, draft: false, uncertainty: null, confidence: null };
    }
    if (hit.kind === 'decision') {
      const row = this.rows.get('decision', hit.id);
      if (!row) return null;
      const b = json<DecisionBody>(row.body);
      if (b.status === 'superseded' && o.superseded === false) return null;
      return { ...base, kind: 'decision', itemKind: null, citation: { label: `Decision (${b.status})`, sourceId: row.id, sourceRevision: `r${b.revision}` }, contributor: b.proposedBy, status: b.status, stale: null, superseded: b.supersededBy, draft: false, uncertainty: null, confidence: null };
    }
    return null;
  }

  /**
   * What an agent's context builder receives: the current instructions of the scopes asked for (held ones only), and,
   * apart from them, the passages for a query as material. Instructions come only from instruction versions set by a
   * person's signed command; no item, draft, message or document can add to them, and nothing here carries a grant.
   */
  context(held: ReadonlySet<ScopeId>, scopeIds: readonly string[] | undefined, query: string | undefined, limit: number): ContextView | null {
    const scopes = (scopeIds ?? [...held]).filter((s) => held.has(s));
    const instructions: InstructionVersion[] = [];
    let bytes = 0;
    for (const s of [...new Set(scopes)].sort()) {
      const v = this.currentInstructions(s);
      if (!v || !v.text.trim()) continue;
      bytes += Buffer.byteLength(v.text, 'utf8');
      if (bytes > KNOWLEDGE_LIMITS.contextInstructionBytes || instructions.length >= 64) return null;
      instructions.push(v);
    }
    const material = query ? this.search(query, { kinds: ['item', 'draft', 'decision'], drafts: false, limit }) : [];
    return { instructions, material, rule: CONTEXT_RULE };
  }
}

