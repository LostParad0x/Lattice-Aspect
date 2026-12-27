import type { DeviceId, PersonId, SharedProjectId } from '../../../shared/collab/ids.js';
import type { DocActor, DocumentDraftInfo, DocumentId, DocumentRecord, DocumentSyncState } from '../../../shared/collab/documents.js';
import { toB64url, fromB64url } from '../core/bytes.js';
import type { DocsLane } from '../binding/mux.js';
import type { TextEdit } from '../docs/diff.js';
import { actorKey } from '../docs/record.js';
import { DocumentSession, placeholdersOf, type DocumentAccess, type DocumentDraft, type DocumentStrike, type LocalResult, type ReceiveResult, type SessionOptions } from '../docs/session.js';
import type { ProjectStore } from '../store/project-store.js';
import type { DocServiceLimits } from './limits.js';
import { StoreUpdateLog } from './log.js';
import { recordSchema } from './wire.js';

/**
 * One shared project's documents in this engine (package 4C): what the host's and a replica's sides share. Records are
 * kept beside the project (the store's small named documents), each document's update log in the store's schema 5
 * tables, and a `DocumentSession` (the document layer) is loaded only while something uses the document and unloaded when
 * idle, so memory follows what is open. Drafts (work kept for its author that did not enter the shared document) are kept
 * durably until the person decides. Every write is synchronous and done before a method returns, so the binding may close
 * the project's store as soon as `close()` returns.
 */

export interface LocalIdentity { personId: PersonId; deviceId: DeviceId; label: string }

/** What a project's documents tell the service: a document changed, a draft appeared, something went wrong. */
export interface DocSignals {
  changed(projectId: SharedProjectId, docId: DocumentId, why: 'text' | 'record' | 'gone' | 'sync'): void;
  draft(projectId: SharedProjectId, docId: DocumentId, reason: string): void;
  error(projectId: SharedProjectId, code: string, message: string): void;
}

/** The engine-wide count of loaded documents, shared by every project (DocServiceLimits.openPerEngine). */
export class LoadBudget {
  count = 0;
  readonly max: number;
  constructor(max: number) { this.max = max; }
}

export interface DocsDeps {
  projectId: SharedProjectId;
  store: ProjectStore;
  lane: () => DocsLane | null;
  local: LocalIdentity;
  limits: DocServiceLimits;
  now(): number;
  random(n: number): Uint8Array;
  signals: DocSignals;
  budget: LoadBudget;
  say(line: string): void;
}

/** A change the bridge and editors hear about. */
export type DocChange =
  | { kind: 'text'; docId: DocumentId }
  | { kind: 'record'; docId: DocumentId; before: DocumentRecord | null; after: DocumentRecord }
  | { kind: 'gone'; docId: DocumentId; path: string };

export interface DocListItem {
  docId: DocumentId;
  path: string;
  scopeId: string;
  state: DocumentRecord['state'];
  epoch: number;
  revision: number;
  writable: boolean;
  discuss: boolean;
  suggest: boolean;
  loaded: boolean;
  sync: DocumentSyncState;
  pending: number;
}

export interface StoredDraft extends DocumentDraftInfo { at: number; hasUpdate: boolean; parts?: number }

interface Loaded { session: DocumentSession; lastUsed: number; pins: number }

export class DocsBusy extends Error { constructor() { super('Too many documents are open in this engine; close one first.'); } }

const REC = (docId: string) => `documents.rec.${docId.slice(4)}`;
const INDEX = 'documents.index';
const DRAFTS = 'documents.drafts';
const DRAFT_PART = (id: string, n: number) => `documents.d.${id.slice(6, 38)}.${n}`;
/** The store's small documents hold at most 1 MiB each; a draft's text and bytes are kept in parts below that. */
const PART_CHARS = 256 * 1024;

export abstract class ProjectDocuments {
  readonly projectId: SharedProjectId;
  protected readonly d: DocsDeps;
  protected readonly records = new Map<DocumentId, DocumentRecord>();
  protected readonly loaded = new Map<DocumentId, Loaded>();
  private readonly listeners = new Set<(c: DocChange) => void>();
  protected closed = false;
  private drafts: StoredDraft[] = [];

  constructor(d: DocsDeps) {
    this.d = d;
    this.projectId = d.projectId;
    this.loadRecords();
    this.drafts = this.readDrafts();
  }

  abstract readonly role: 'host' | 'replica';
  /** The access hook the document layer asks before accepting or sending anything. */
  protected abstract access(): DocumentAccess;
  /** On the host, the next document sequence; on a replica, none (the host assigns them). */
  protected abstract sequenceFor(docId: DocumentId): (() => number) | undefined;
  /** A replica that never held a document joins it from the host; the host creates it. Null when it cannot load yet. */
  protected abstract startSession(opts: SessionOptions): DocumentSession | null;
  /** Whether `actor` may edit, comment and suggest in the document as this side knows it. */
  abstract rights(docId: DocumentId, actor: DocActor): { read: boolean; write: boolean; discuss: boolean; suggest: boolean };
  /** Makes sure the record gives this actor a client id for this device's writer of `kind`; false while it cannot. */
  abstract ensureClient(actor: DocActor, docId: DocumentId, kind: 'w' | 'page'): Promise<boolean>;
  /** After local work was applied: the host sends it to members, a replica to its host. */
  protected abstract afterLocal(docId: DocumentId, applied: Array<{ seq: number | null; author: DocActor; update: Uint8Array; id: string }>): void;
  /** One project command (the document command types) from this device. */
  abstract submit(type: string, payload: unknown): { commandKey: string; durability: string; code: string | null };
  /** Called by the service about every `tickMs`. */
  abstract tick(): void;

  get local(): LocalIdentity { return this.d.local; }
  get localActor(): DocActor { return { personId: this.d.local.personId, deviceId: this.d.local.deviceId }; }
  writer(kind: 'w' | 'page'): string { return `${kind}:${this.d.local.deviceId}`; }

  // ---------------------------------------------------------------- records

  private loadRecords(): void {
    let ids: unknown;
    try { ids = JSON.parse(this.d.store.keyValue.get(INDEX) ?? '[]'); } catch { ids = []; }
    for (const id of Array.isArray(ids) ? ids.slice(0, 4096) : []) {
      if (typeof id !== 'string') continue;
      let raw: unknown = null;
      try { raw = JSON.parse(this.d.store.keyValue.get(REC(id)) ?? 'null'); } catch { raw = null; }
      const r = recordSchema.safeParse(raw);
      if (r.success && r.data.docId === id) this.records.set(id, r.data as DocumentRecord);
    }
  }

  protected saveRecord(next: DocumentRecord): void {
    const isNew = !this.records.has(next.docId);
    this.d.store.keyValue.set(REC(next.docId), JSON.stringify(next));
    this.records.set(next.docId, next);
    if (isNew) this.d.store.keyValue.set(INDEX, JSON.stringify([...this.records.keys()]));
  }

  protected dropRecord(docId: DocumentId): void {
    if (!this.records.delete(docId)) return;
    this.d.store.keyValue.delete(REC(docId));
    this.d.store.keyValue.set(INDEX, JSON.stringify([...this.records.keys()]));
  }

  record(docId: DocumentId): DocumentRecord | null { return this.records.get(docId) ?? null; }
  docIds(): DocumentId[] { return [...this.records.keys()]; }

  // ---------------------------------------------------------------- sessions

  /** The loaded session, loading it if it is not; null for a versioned-only document or one a replica has not joined. */
  session(docId: DocumentId): DocumentSession | null {
    if (this.closed) return null;
    const l = this.loaded.get(docId);
    if (l) { l.lastUsed = this.d.now(); return l.session; }
    const record = this.records.get(docId);
    if (!record || record.state === 'versioned-only' || (record.versionedOnly && record.state === 'deleted')) return null;
    this.makeRoom();
    const opts: SessionOptions = {
      record, log: new StoreUpdateLog(this.d.store.docEntries, docId), access: this.access(), writer: this.writer('w'),
      ...(this.sequenceFor(docId) ? { sequence: this.sequenceFor(docId)! } : {}),
      heldLimits: this.d.limits.held, rebuildLimits: this.d.limits.rebuild, clock: this.d.now,
      onStrike: (s) => this.onStrike(docId, s),
    };
    const session = opts.log.snapshot(record.epoch) ? DocumentSession.open(opts) : this.startSession(opts);
    if (!session) return null;
    this.adopted(session, record);
    this.tellSetAside(docId, session);
    return session;
  }

  /** What an open's replay of the log could not apply (`setAside()`), said once per open as a notice. */
  protected tellSetAside(docId: DocumentId, session: DocumentSession): void {
    const set = session.setAside();
    if (!set.length) return;
    const codes = [...new Set(set.map((e) => e.code))].join(', ');
    this.d.say(`Document ${docId}: ${set.length} logged update(s) could not be replayed and were set aside (${codes}).`);
    try { this.d.signals.error(this.projectId, 'doc-set-aside', `${set.length} saved change(s) of a document could not be read back and were set aside (${codes}); the rest of the document opened.`); } catch { /* the service's own */ }
  }

  /** Keeps a session this side started or joined, counted against the budgets. */
  protected adopted(session: DocumentSession, record: DocumentRecord): void {
    if (this.loaded.has(record.docId)) return;
    this.loaded.set(record.docId, { session, lastUsed: this.d.now(), pins: 0 });
    this.d.budget.count++;
  }

  isLoaded(docId: DocumentId): boolean { return this.loaded.has(docId); }
  loadedCount(): number { return this.loaded.size; }

  /** Keeps a document loaded while an editor holds it. */
  pin(docId: DocumentId, delta: 1 | -1): void {
    const l = this.loaded.get(docId);
    if (l) l.pins = Math.max(0, l.pins + delta);
  }

  /** Room for one more loaded document: the least recently used idle one goes; none idle is DocsBusy. */
  protected makeRoom(): void {
    const overProject = this.loaded.size >= this.d.limits.openPerProject;
    const overEngine = this.d.budget.count >= this.d.budget.max;
    if (!overProject && !overEngine) return;
    const idle = [...this.loaded.entries()].filter(([docId, l]) => l.pins === 0 && this.canUnload(docId)).sort((a, b) => a[1].lastUsed - b[1].lastUsed)[0];
    if (!idle) throw new DocsBusy();
    this.unload(idle[0]);
  }

  /** A replica keeps a document loaded while it has work still to send; the host never has any. */
  protected canUnload(docId: DocumentId): boolean {
    const l = this.loaded.get(docId);
    return !!l && l.session.outbox().length === 0 && l.session.heldCount === 0;
  }

  protected unload(docId: DocumentId): void {
    const l = this.loaded.get(docId);
    if (!l) return;
    this.loaded.delete(docId);
    this.d.budget.count = Math.max(0, this.d.budget.count - 1);
    // the session holds a Yjs document and its undo managers; nothing of it is written here (every write already was)
    try { l.session.yDoc.destroy(); } catch { /* already gone */ }
  }

  /** Documents idle longer than `idleUnloadMs`, unpinned and with nothing to send, are let go. */
  protected unloadIdle(): void {
    const now = this.d.now();
    for (const [docId, l] of [...this.loaded]) if (l.pins === 0 && now - l.lastUsed > this.d.limits.idleUnloadMs && this.canUnload(docId)) this.unload(docId);
  }

  /** Replaces a loaded session (an epoch the replica joined afresh). */
  protected replaceSession(docId: DocumentId, session: DocumentSession): void {
    const pins = this.loaded.get(docId)?.pins ?? 0;
    this.unload(docId);
    this.adopted(session, session.record);
    const l = this.loaded.get(docId);
    if (l) l.pins = pins;
  }

  protected onStrike(_docId: DocumentId, _strike: DocumentStrike): void { /* the host acts on strikes */ }

  // ---------------------------------------------------------------- changes

  subscribe(listener: (c: DocChange) => void): () => void {
    this.listeners.add(listener);
    return () => { this.listeners.delete(listener); };
  }

  protected tell(change: DocChange): void {
    for (const l of [...this.listeners]) { try { l(change); } catch { /* a listener's own fault */ } }
    const why = change.kind === 'gone' ? 'gone' : change.kind;
    try { this.d.signals.changed(this.projectId, change.docId, why); } catch { /* the service's own */ }
  }

  /** A record changed: the loaded session adopts it, and listeners hear what moved. */
  protected recordChanged(before: DocumentRecord | null, after: DocumentRecord): void {
    const l = this.loaded.get(after.docId);
    if (l && after.epoch === l.session.epoch && after.revision > l.session.record.revision) l.session.adopt(after);
    this.tell({ kind: 'record', docId: after.docId, before, after });
  }

  // ---------------------------------------------------------------- local work

  /**
   * Text edits from this device's person (the bridge's external saves, an agent's or the service's edits), applied as
   * that actor's transactions with this device's engine writer. Large inserts are applied in several transactions of at
   * most `localEditChars`, one after the other with nothing in between, so every update fits a frame to the host.
   */
  async localEdit(actor: DocActor, docId: DocumentId, edits: readonly TextEdit[], expectHash?: string): Promise<LocalResult> {
    const s = this.session(docId);
    if (!s) return { status: 'refused', code: 'not-live', detail: 'The document is not a live document on this device.' };
    if (s.record.state !== 'live') return { status: 'refused', code: 'not-live', detail: `The document is ${s.record.state}.` };
    if (!this.rights(docId, actor).write) return { status: 'refused', code: 'forbidden', detail: 'This person may not edit the document.' };
    if (!(await this.ensureClient(actor, docId, 'w'))) return { status: 'refused', code: 'no-client-id', detail: 'This device has not been given a writer for the document yet; it is asked for once the host is reachable.' };
    const now = this.session(docId);
    if (!now) return { status: 'refused', code: 'not-live', detail: 'The document was closed meanwhile.' };
    if (expectHash !== undefined && now.hash() !== expectHash) return { status: 'moved', currentHash: now.hash() };
    const groups = chunkEdits(edits, this.d.limits.localEditChars);
    const applied: Array<{ seq: number | null; author: DocActor; update: Uint8Array; id: string }> = [];
    let last: LocalResult = { status: 'unchanged' };
    for (const group of groups) {
      const r = now.applyEdits(actor, group);
      if (r.status === 'applied') { applied.push({ seq: r.entry.seq, author: r.entry.author, update: r.update, id: r.entry.id }); last = r; }
      else if (r.status !== 'unchanged') { last = r; break; }
    }
    if (applied.length) { this.afterLocal(docId, applied); this.tell({ kind: 'text', docId }); }
    return last;
  }

  /** A Yjs update from this device's editor (the page), under the client id the record gave its writer. */
  localUpdate(actor: DocActor, docId: DocumentId, update: Uint8Array): ReceiveResult {
    const s = this.session(docId);
    if (!s) return { status: 'refused', code: 'wrong-document', detail: 'The document is not a live document on this device.' };
    const r = s.receive({ actor, docId, epoch: s.epoch, update });
    const applied = collectApplied([r]);
    if (applied.length) { this.afterLocal(docId, applied); this.tell({ kind: 'text', docId }); }
    if (r.status === 'rejected') this.keepDrafts([r.draft]);
    return r;
  }

  /** A change the document layer applied directly for a local actor (accepting a suggestion): sent on and told like any other. */
  noteLocal(docId: DocumentId, result: LocalResult & { status: 'applied' }): void {
    this.afterLocal(docId, [{ seq: result.entry.seq, author: result.entry.author, update: result.update, id: result.entry.id }]);
    this.tell({ kind: 'text', docId });
  }

  /** Package 4E: a conflict's proposed text kept as its decider's draft (save-draft), text only, like any other draft. */
  keepTextDraft(draft: { id: string; docId: DocumentId; epoch: number; author: DocActor; detail: string; text: string }): void {
    this.keepDrafts([{ ...draft, reason: 'conflict', choice: 'keep-draft', update: new Uint8Array(0) }]);
  }

  /**
   * A kept draft brought back by its author (the document core's `restoreDraft`, third fix pass): the change the draft
   * made to its base text, merged into the current text as the author's new edit with new numbers. The draft's update
   * bytes are never sent again. `conflict` when someone changed the same lines since (nothing applied, the draft stays).
   */
  async restoreDraft(draft: StoredDraft): Promise<'ok' | string> {
    const s = this.session(draft.docId);
    if (!s || s.record.state !== 'live') return 'not-live';
    if (draft.author.deviceId !== this.d.local.deviceId) return 'not-mine';
    if (typeof draft.text !== 'string') return 'no-text';
    if (!this.rights(draft.docId, draft.author).write) return 'forbidden';
    if (!(await this.ensureClient(draft.author, draft.docId, 'w'))) return 'no-client-id';
    const now = this.session(draft.docId);
    if (!now) return 'not-live';
    const r = now.restoreDraft(draft);
    switch (r.status) {
      case 'applied': case 'merged': this.noteLocal(draft.docId, r.result); return 'ok';
      case 'unchanged': return 'ok';
      case 'conflict': return 'conflict';
      default: return r.code;
    }
  }

  // ---------------------------------------------------------------- reading

  list(): DocListItem[] {
    const out: DocListItem[] = [];
    for (const r of this.records.values()) {
      const rights = this.rights(r.docId, this.localActor);
      if (!rights.read) continue;
      const l = this.loaded.get(r.docId);
      const pending = l ? this.countOwn(l.session.outbox()) : this.pendingStored(r);
      const sync: DocumentSyncState = r.state === 'versioned-only' ? 'versioned-only' : this.drafts.some((x) => x.docId === r.docId) ? 'draft' : pending > 0 ? 'pending-sync' : this.role === 'host' ? 'accepted' : this.replicaSync(r.docId);
      out.push({ docId: r.docId, path: r.path, scopeId: r.scopeId, state: r.state, epoch: r.epoch, revision: r.revision, writable: rights.write, discuss: rights.discuss, suggest: rights.suggest, loaded: !!l, sync, pending });
    }
    return out.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
  }

  /** How a replica describes a document with nothing pending (accepted, or still catching up). */
  protected replicaSync(_docId: DocumentId): DocumentSyncState { return 'accepted'; }

  private pendingStored(r: DocumentRecord): number {
    try { return this.d.store.docEntries.pendingCount(r.docId, r.epoch) === 0 ? 0 : this.countOwn(this.d.store.docEntries.pending(r.docId, r.epoch).map((p) => ({ update: p.bytes }))); } catch { return 0; }
  }

  /**
   * `pending` is this device's updates not yet accepted that carry its people's work. A placeholder (what a refused
   * update leaves in the log, third fix pass) holds no text, only the refused update's numbers, and its text is in the
   * draft; so it is not counted, though it stays in the outbox and goes to the host first once the host will take it.
   */
  protected countOwn(entries: ReadonlyArray<{ update: Uint8Array; id?: string }>): number {
    let n = 0;
    for (const e of entries) if (!this.isPlaceholder(e)) n++;
    return n;
  }

  /** Whether an unsent entry is a placeholder; remembered by entry id (the bytes' hash), bounded. */
  private readonly placeholderIds = new Map<string, boolean>();
  protected isPlaceholder(e: { update: Uint8Array; id?: string }): boolean {
    const known = e.id ? this.placeholderIds.get(e.id) : undefined;
    if (known !== undefined) return known;
    const is = isPlaceholderUpdate(e.update);
    if (e.id) { if (this.placeholderIds.size >= 4096) this.placeholderIds.clear(); this.placeholderIds.set(e.id, is); }
    return is;
  }

  // ---------------------------------------------------------------- drafts

  private readDrafts(): StoredDraft[] {
    try {
      const raw = JSON.parse(this.d.store.keyValue.get(DRAFTS) ?? '[]') as unknown;
      return Array.isArray(raw) ? (raw.filter((x) => x && typeof x === 'object' && typeof (x as StoredDraft).id === 'string') as StoredDraft[]).slice(-this.d.limits.draftsPerProject) : [];
    } catch { return []; }
  }

  /**
   * Keeps drafts durably for their authors: the list (bounded; past it the oldest go, never the newest) and each draft's
   * text and update bytes in parts. A draft already kept (same id) is not kept twice.
   */
  protected keepDrafts(drafts: readonly DocumentDraft[]): void {
    if (!drafts.length || this.closed) return;
    for (const draft of drafts) {
      if (this.drafts.some((x) => x.id === draft.id)) continue;
      // the base (the text without the draft's change, what `restoreDraft` merges from) is kept in the parts only
      const body = JSON.stringify({ text: draft.text, base: draft.base ?? null, update: toB64url(draft.update) });
      const parts = Math.max(1, Math.ceil(body.length / PART_CHARS));
      try {
        for (let i = 0; i < parts; i++) this.d.store.keyValue.set(DRAFT_PART(draft.id, i), body.slice(i * PART_CHARS, (i + 1) * PART_CHARS));
      } catch (error) { this.d.say(`A draft could not be kept in full: ${(error as Error).message}`); }
      const { update: _u, base: _b, ...info } = draft;
      this.drafts.push({ ...info, at: this.d.now(), hasUpdate: draft.update.byteLength > 0, parts } as StoredDraft & { parts: number });
      try { this.d.signals.draft(this.projectId, draft.docId, draft.reason); } catch { /* the service's own */ }
    }
    while (this.drafts.length > this.d.limits.draftsPerProject) this.forgetDraft(this.drafts[0]!.id);
    this.d.store.keyValue.set(DRAFTS, JSON.stringify(this.drafts));
  }

  listDrafts(): StoredDraft[] { return this.drafts.map((x) => ({ ...x })); }

  /** A kept draft with its text and update bytes, read back from its parts. */
  readDraft(id: string): (StoredDraft & { update: Uint8Array | null }) | null {
    const info = this.drafts.find((x) => x.id === id) as (StoredDraft & { parts?: number }) | undefined;
    if (!info) return null;
    let body = '';
    for (let i = 0; i < (info.parts ?? 1); i++) body += this.d.store.keyValue.get(DRAFT_PART(id, i)) ?? '';
    let parsed: { text?: string | null; base?: string | null; update?: string } = {};
    try { parsed = JSON.parse(body) as typeof parsed; } catch { parsed = {}; }
    return { ...info, text: typeof parsed.text === 'string' ? parsed.text : info.text, base: typeof parsed.base === 'string' ? parsed.base : null, update: parsed.update ? fromB64url(parsed.update) : null };
  }

  forgetDraft(id: string): boolean {
    const at = this.drafts.findIndex((x) => x.id === id);
    if (at < 0) return false;
    const info = this.drafts[at] as StoredDraft & { parts?: number };
    this.drafts.splice(at, 1);
    for (let i = 0; i < (info.parts ?? 1); i++) { try { this.d.store.keyValue.delete(DRAFT_PART(id, i)); } catch { /* already gone */ } }
    if (!this.closed) this.d.store.keyValue.set(DRAFTS, JSON.stringify(this.drafts));
    return true;
  }

  // ---------------------------------------------------------------- closing

  /** Lets every session go. Synchronous: nothing is written after it returns, so the store may be closed next. */
  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const docId of [...this.loaded.keys()]) this.unload(docId);
    this.listeners.clear();
  }

  get isClosed(): boolean { return this.closed; }
}

/** The applied entries in a receive result and the held updates it released, in order. */
export function collectApplied(results: readonly ReceiveResult[]): Array<{ seq: number | null; author: DocActor; update: Uint8Array; id: string }> {
  const out: Array<{ seq: number | null; author: DocActor; update: Uint8Array; id: string }> = [];
  const walk = (r: ReceiveResult) => {
    if (r.status === 'applied') { if (r.entry) out.push({ seq: r.entry.seq, author: r.entry.author, update: r.entry.update, id: r.entry.id }); for (const x of r.released) walk(x); }
    else if (r.status === 'duplicate') for (const x of r.released) walk(x);
  };
  for (const r of results) walk(r);
  return out;
}

/**
 * Ascending, non-overlapping edits cut into groups whose inserted text is at most `max` characters, positions moved for
 * what the groups before them changed. A single insert longer than `max` becomes several inserts, one after the other,
 * never splitting a surrogate pair. Applied in order, the groups give exactly what the edits give at once.
 */
export function chunkEdits(edits: readonly TextEdit[], max: number): TextEdit[][] {
  const groups: TextEdit[][] = [];
  // within a group positions are in the text as the group finds it; `delta` is what the groups before it changed
  let group: TextEdit[] = [], size = 0, delta = 0, groupDelta = 0;
  const flush = () => { if (group.length) { groups.push(group); group = []; size = 0; delta += groupDelta; groupDelta = 0; } };
  for (const e of edits) {
    let from = e.from, rest = e.insert;
    const to = e.to;
    do {
      let piece = rest;
      if (piece.length > max) {
        let cut = max;
        const code = piece.charCodeAt(cut - 1);
        if (code >= 0xd800 && code <= 0xdbff) cut -= 1;
        piece = rest.slice(0, cut);
      }
      if (size > 0 && size + piece.length > max) flush();
      group.push({ from: from + delta, to: to + delta, insert: piece });
      size += piece.length;
      groupDelta += piece.length - (to - from);
      rest = rest.slice(piece.length);
      if (rest.length) {
        // the rest of a long insert goes right after the piece just placed, deleting nothing more, in a later group
        flush();
        from = to;
      }
    } while (rest.length);
  }
  flush();
  return groups;
}

export const actorKeyOf = (a: DocActor): string => actorKey(a);

/** A placeholder is its own only placeholder (the document core's `refusedByHost` uses the same test). */
export function isPlaceholderUpdate(update: Uint8Array): boolean {
  try {
    const holders = placeholdersOf(update);
    return holders.length === 1 && holders[0]!.byteLength === update.byteLength && holders[0]!.every((v, i) => v === update[i]);
  } catch { return false; }
}
