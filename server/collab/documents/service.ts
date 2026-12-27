import { createHash } from 'node:crypto';
import path from 'node:path';
import * as Y from 'yjs';
import type { CollabBody, CollabDocCode, CollabOp, CollabResult } from '../../../shared/collab/ipc.js';
import type { SharedProjectId } from '../../../shared/collab/ids.js';
import type { CommentThread, ConflictProposal, DocActor, DocumentId, ResolvedAnchor, Suggestion, TextFormat, TextAnchor } from '../../../shared/collab/documents.js';
import { DOC_LIVE_READ_LIMITS } from '../../../shared/collab/doc-live.js';
import { resolveConflict } from '../docs/conflicts.js';
import type { BridgeSnapshot } from '../../../shared/collab/bridge.js';
import {
  docCheckpointPayload, docCommentPayload, docCommentResolvePayload, docCreatePayload, docIdPayload, docRenamePayload, docScopePayload, docSuggestPayload, docSuggestionDecidePayload,
} from '../../../shared/collab/doc-commands.js';
import { fromB64url, toB64url } from '../core/bytes.js';
import { newOpaqueId } from '../core/envelope.js';
import { EventQueue } from '../binding/events.js';
import { acceptSuggestion, resolveAnchor, tryCreateAnchor } from '../docs/comments.js';
import { newDocumentId, actorKey } from '../docs/record.js';
import { isEmptyUpdate } from '../docs/updates.js';
import { textHash } from '../docs/text.js';
import type { BindingLink } from '../engine/binding-service.js';
import type { EngineRegistrar, OpCall, OpHandler } from '../engine/host.js';
import type { ReplicaSession } from '../session/replica.js';
import { projectPaths } from '../store/paths.js';
import { BridgeAttachment, checkRoot } from './bridge-port.js';
import { DiscussionFollower } from './discussion.js';
import type { DocumentsServiceOptions } from './entry.js';
import { HostDocuments } from './host-docs.js';
import { DOC_SERVICE_LIMITS, type DocServiceLimits } from './limits.js';
import { DocsBusy, LoadBudget, type DocSignals, type ProjectDocuments } from './project-docs.js';
import { ReplicaDocuments } from './replica-docs.js';

/**
 * The shared documents service in the engine (package 4C; docs/collab/progress/4C.md has every op and event). It follows
 * the binding's open projects (one `HostDocuments` or `ReplicaDocuments` per project, opened and closed with it), runs
 * their loop, holds the page's editor sessions and the bridged folders, and answers the `doc.*` ops. Loaded late by
 * entry.ts (why is said there).
 */

type Docs = HostDocuments | ReplicaDocuments;

class DocRefusal extends Error {
  readonly code: CollabDocCode;
  constructor(code: CollabDocCode, message: string) { super(message); this.code = code; }
}

interface Editor { id: string; projectId: SharedProjectId; docId: DocumentId; actor: DocActor; state: Uint8Array | null; openedAt: number }

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const asCode = (s: string | null | undefined): string | null => {
  if (!s) return null;
  const c = s.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 48);
  return c || null;
};
const hex = (random: (n: number) => Uint8Array, n: number) => Buffer.from(random(n)).toString('hex');
const LF_FORMAT = (text: string): TextFormat => ({ encoding: 'utf-8', newline: text.includes('\r\n') ? 'crlf' : 'lf', finalNewline: text.length === 0 || text.endsWith('\n'), indentation: { kind: 'none', width: null } });

class DocumentsEngine {
  readonly handlers = new Map<CollabOp, OpHandler<CollabOp>>();
  private readonly link: BindingLink;
  private readonly limits: DocServiceLimits;
  private readonly o: DocumentsServiceOptions;
  private readonly events: EventQueue;
  private readonly budget: LoadBudget;
  readonly projects = new Map<string, Docs>();
  private readonly replicaRefs = new Map<string, ReplicaSession>();
  readonly editors = new Map<string, Editor>();
  readonly bridges = new Map<string, BridgeAttachment>();
  private readonly bridgeSnaps = new Map<string, BridgeSnapshot>();
  private readonly inits = new Map<DocumentId, { projectId: string; text: string; tries: number }>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private unsub: (() => void) | null = null;
  private stopping = false;
  /** Package T1: comments and suggestions others made reach the page (discussion.ts); looked at twice a second at most. */
  private readonly discussion = new DiscussionFollower();
  private discussionAt = 0;

  constructor(registrar: EngineRegistrar, link: BindingLink, o: DocumentsServiceOptions) {
    this.link = link;
    this.o = o;
    this.limits = { ...DOC_SERVICE_LIMITS, ...o.limits };
    this.events = new EventQueue(registrar, 50, 512);
    this.budget = new LoadBudget(this.limits.openPerEngine);
    this.registerOps();
  }

  private say(line: string): void {
    try { (this.o.log ?? ((l: string) => process.stderr.write(`${l}\n`)))(`[collab-documents] ${cut(line, 400)}`); } catch { /* nowhere to say it */ }
  }

  private readonly signals: DocSignals = {
    changed: (projectId, docId, why) => this.events.push(`doc:${projectId}:${docId}`, { event: 'doc-changed', projectId, docId, why }),
    draft: (projectId, docId, reason) => this.events.now({ event: 'doc-draft', projectId, docId, reason: asCode(reason) ?? 'draft' }),
    error: (projectId, code, message) => this.events.now({ event: 'collab-error', code: asCode(code) ?? 'documents', message: cut(message, 300), projectId }),
  };

  // ---------------------------------------------------------------- following the binding

  start(): void {
    this.unsub = this.link.onRuntime((projectId, change) => {
      if (change === 'opened') this.openProject(projectId);
      else this.closeProject(projectId);
    });
    for (const rt of this.link.runtimes()) this.openProject(rt.projectId);
    this.timer = setInterval(() => this.tick(), Math.max(20, this.limits.tickMs));
    this.timer.unref?.();
  }

  async stop(signal: AbortSignal): Promise<void> {
    this.stopping = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.unsub?.();
    const bridges = [...this.bridges.values()].map((b) => b.stop().catch(() => undefined));
    this.bridges.clear();
    await Promise.race([Promise.allSettled(bridges), new Promise<void>((resolve) => signal.addEventListener('abort', () => resolve(), { once: true }))]);
    for (const id of [...this.projects.keys()]) this.closeProject(id);
    this.events.close();
  }

  private openProject(projectId: string): void {
    if (this.stopping) return;
    const rt = this.link.runtime(projectId), local = this.link.local();
    if (!rt || !local) return;
    const lane = this.link.docsLane(projectId);
    const existing = this.projects.get(projectId);
    if (existing && existing.role === rt.role && !existing.isClosed) { existing.bindLane(lane); return; }
    if (existing) this.closeProject(projectId);
    const deps = {
      projectId: rt.projectId, store: rt.store, lane: () => this.link.docsLane(projectId), local, limits: this.limits,
      now: () => this.link.now(), random: (n: number) => this.link.random(n), signals: this.signals, budget: this.budget, say: (l: string) => this.say(l),
    };
    try {
      if (rt.role === 'host') {
        const docs = new HostDocuments(deps, () => this.link.runtime(projectId)?.host ?? null);
        docs.bindLane(lane);
        this.projects.set(projectId, docs);
      } else {
        const replica = rt.replica;
        if (!replica) return;
        const docs = new ReplicaDocuments(deps, () => (this.link.runtime(projectId) ? replica : null));
        docs.bindLane(lane);
        this.projects.set(projectId, docs);
        this.replicaRefs.set(projectId, replica);
      }
    } catch (error) {
      this.signals.error(rt.projectId, 'documents-open-failed', `The project's documents could not be opened (${(error as Error)?.name ?? 'error'}).`);
    }
  }

  /** Synchronous: the binding closes the project's store right after this returns. */
  private closeProject(projectId: string): void {
    const docs = this.projects.get(projectId);
    if (!docs) return;
    this.projects.delete(projectId);
    const replica = this.replicaRefs.get(projectId);
    this.replicaRefs.delete(projectId);
    // the whole project's access was removed: every unsent change is kept for its author before the store closes
    if (docs instanceof ReplicaDocuments && replica?.state === 'access-removed') {
      try { docs.keepAllPendingAsDrafts('Access to the project was taken away before these changes were accepted.'); } catch { /* the store refused; the rows stay as unsent work */ }
    }
    for (const [id, e] of [...this.editors]) if (e.projectId === projectId) this.editors.delete(id);
    this.discussion.forget(projectId);
    const bridge = this.bridges.get(projectId);
    if (bridge) { this.bridges.delete(projectId); bridge.stop().catch(() => undefined); }
    docs.close();
  }

  private tick(): void {
    if (this.stopping) return;
    for (const docs of this.projects.values()) {
      try { docs.tick(); } catch (error) { this.say(`A project's documents loop failed: ${(error as Error)?.name ?? 'error'}`); }
    }
    this.followDiscussion();
    // a member's new document: its creator's starting text goes in once the host accepted it and gave this device a writer
    for (const [docId, init] of [...this.inits]) {
      const docs = this.projects.get(init.projectId);
      if (!docs || ++init.tries > 3000) { this.inits.delete(docId); continue; }
      if (!docs.record(docId)) continue;
      this.inits.delete(docId);
      this.background((async () => {
        await docs.fresh(docId);
        const r = await docs.localEdit(docs.localActor, docId, [{ from: 0, to: 0, insert: init.text }]);
        if (r.status === 'refused' && r.code === 'no-client-id') this.inits.set(docId, { ...init, tries: init.tries });
      })(), 'init');
    }
  }

  /** Each open project's new comments and suggestions, from its log (host) or copy (replica), told as `record` changes. */
  private followDiscussion(): void {
    const now = this.link.now();
    if (now - this.discussionAt < 500) return;
    this.discussionAt = now;
    for (const projectId of this.projects.keys()) {
      const rt = this.link.runtime(projectId);
      if (!rt || rt.closing) continue;
      try {
        const docIds = rt.host ? (rt.store.database.isClosed ? [] : this.discussion.fromLog(projectId, rt.store.database)) : rt.replica ? this.discussion.fromCopy(projectId, rt.replica.copyItems) : [];
        for (const docId of docIds) this.signals.changed(rt.projectId, docId as DocumentId, 'record');
      } catch (error) { this.say(`Following a project's comments failed: ${(error as Error)?.name ?? 'error'}`); }
    }
  }

  private background(work: Promise<unknown>, what: string): void {
    work.catch((error: unknown) => { if (!this.stopping) this.say(`Documents ${what} failed: ${(error as Error)?.name ?? 'error'}`); });
  }

  // ---------------------------------------------------------------- ops

  private on<O extends CollabOp>(op: O, fn: (body: CollabBody<O>, call: OpCall) => Promise<CollabResult<O>> | CollabResult<O>): void {
    this.handlers.set(op, (async (body: CollabBody<O>, call: OpCall) => {
      try { return await fn(body, call); }
      catch (error) {
        if (error instanceof DocRefusal) return { ok: false, code: error.code, message: cut(error.message, 500) };
        if (error instanceof DocsBusy) return { ok: false, code: 'busy', message: error.message };
        const code = (error as { code?: string }).code;
        if (code === 'read-only') return { ok: false, code: 'read-only', message: 'This project was saved by a newer Lattice Aspect, so this version only reads it.' };
        this.say(`A documents op failed: ${(error as Error)?.name ?? 'error'}${code ? `, ${code}` : ''}`);
        return { ok: false, code: 'failed', message: 'The engine could not do that.' };
      }
    }) as unknown as OpHandler<CollabOp>);
  }

  private docsOf(projectId: string): Docs {
    const d = this.projects.get(projectId);
    if (!d || d.isClosed) throw new DocRefusal(this.link.local() ? 'not-open' : 'no-identity', 'That shared project is not open in this engine.');
    return d;
  }

  private recordOf(docs: Docs, docId: DocumentId) {
    const r = docs.record(docId);
    if (!r || !docs.rights(docId, docs.localActor).read) throw new DocRefusal('not-found', 'There is no such document you can see.');
    return r;
  }

  /**
   * Package 7C: on a host whose planned move holds its barrier, this device's own edits are refused for now (members'
   * edits stay pending on their devices and go to the new host; the host's own editor tries again once the move ends).
   */
  private notMoving(docs: Docs): void {
    if (docs instanceof HostDocuments && docs.frozen()) throw new DocRefusal('busy', 'Hosting is moving to another device; edits are held until it finishes. Try again in a moment.');
  }

  private actor(docs: Docs, agent?: string): DocActor {
    const a = docs.localActor;
    return agent ? { ...a, agent: { personId: a.personId, deviceId: a.deviceId, localAgentId: agent } } : a;
  }

  private submit(docs: Docs, type: string, payload: unknown, schema: { safeParse(v: unknown): { success: boolean } }): { commandKey: string; durability: CollabResult<'doc.rename'> extends infer R ? R extends { ok: true; durability: infer D } ? D : never : never; code: string | null } {
    // plain JSON first: an anchor's positions come from Yjs as class instances (its ID objects), which a command's payload
    // may not hold (the core accepts plain objects only)
    const plain = JSON.parse(JSON.stringify(payload)) as unknown;
    if (!schema.safeParse(plain).success) throw new DocRefusal('invalid', 'The details of that change are not valid.');
    let r: { commandKey: string; durability: string; code: string | null };
    try { r = docs.submit(type, plain); }
    catch (error) {
      const c = (error as { code?: string }).code;
      if (c === 'access-removed') throw new DocRefusal('forbidden', 'This device no longer has access to the project.');
      if (c === 'limit') throw new DocRefusal('limit', cut((error as Error).message, 300));
      if (c === 'not-joined' || c === 'stopped') throw new DocRefusal('not-open', 'The project is not joined on this device yet.');
      throw error;
    }
    return { commandKey: cut(r.commandKey, 240), durability: r.durability as never, code: asCode(r.code) };
  }

  private registerOps(): void {
    this.on('doc.list', (b) => {
      const docs = this.docsOf(b.projectId);
      return { ok: true, docs: docs.list().slice(0, 2048).map((d) => ({ ...d, path: cut(d.path, 1024), scopeId: cut(d.scopeId, 160) })) };
    });

    this.on('doc.create', async (b) => {
      const docs = this.docsOf(b.projectId);
      const local = docs.local;
      // a key names one document: a retry after a lost answer finds the same id instead of making a second document
      const docId = b.requestKey ? `doc_${createHash('sha256').update(`lattice-doc-create\0${b.projectId}\0${local.deviceId}\0${b.requestKey}`).digest('hex').slice(0, 32)}` : newDocumentId((n) => this.link.random(n));
      if (docs.record(docId)) return { ok: true, docId, commandKey: '', durability: 'accepted', code: null };
      const live = !b.versionedOnly;
      const content = b.versionedOnly ? { kind: 'versioned-only' as const, ...b.versionedOnly } : { kind: 'live' as const, format: b.format ?? LF_FORMAT(b.text ?? '') };
      const r = this.submit(docs, 'doc.create', { docId, path: b.path, scopeId: b.scopeId, content }, docCreatePayload);
      if (live && b.text) {
        if (r.durability === 'accepted' && docs.record(docId)) {
          const edit = await docs.localEdit(docs.localActor, docId, [{ from: 0, to: 0, insert: b.text }]);
          if (edit.status === 'refused') this.inits.set(docId, { projectId: b.projectId, text: b.text, tries: 0 });
        } else if (r.durability !== 'rejected') this.inits.set(docId, { projectId: b.projectId, text: b.text, tries: 0 });
      }
      return { ok: true, docId, ...r };
    });

    this.on('doc.rename', (b) => { const docs = this.docsOf(b.projectId); this.recordOf(docs, b.docId); return { ok: true, ...this.submit(docs, 'doc.rename', { docId: b.docId, path: b.path }, docRenamePayload) }; });
    this.on('doc.delete', (b) => { const docs = this.docsOf(b.projectId); this.recordOf(docs, b.docId); return { ok: true, ...this.submit(docs, 'doc.delete', { docId: b.docId }, docIdPayload) }; });
    this.on('doc.restore', (b) => { const docs = this.docsOf(b.projectId); this.recordOf(docs, b.docId); return { ok: true, ...this.submit(docs, 'doc.restore', { docId: b.docId }, docIdPayload) }; });
    this.on('doc.scope', (b) => { const docs = this.docsOf(b.projectId); this.recordOf(docs, b.docId); return { ok: true, ...this.submit(docs, 'doc.scope', { docId: b.docId, scopeId: b.scopeId }, docScopePayload) }; });

    this.on('doc.edit', async (b) => {
      const docs = this.docsOf(b.projectId);
      this.recordOf(docs, b.docId);
      this.notMoving(docs);
      await docs.fresh(b.docId);
      const s = docs.session(b.docId);
      if (!s) throw new DocRefusal('not-live', 'The document is not a live document on this device yet.');
      const length = s.text().length;
      let at = 0;
      for (const e of b.edits) { if (e.from < at || e.to < e.from || e.to > length) throw new DocRefusal('invalid', 'Edits go in order, do not overlap and stay inside the text.'); at = e.to; }
      const r = await docs.localEdit(this.actor(docs, b.agent), b.docId, b.edits, b.expectHash);
      if (r.status === 'moved') throw new DocRefusal('moved', 'The text moved since the hash given; read it again.');
      if (r.status === 'refused') {
        const map: Record<string, CollabDocCode> = { forbidden: 'forbidden', 'not-live': 'not-live', 'no-client-id': 'no-client-id', 'unsupported-content': 'invalid' };
        throw new DocRefusal(map[r.code] ?? 'refused', r.detail);
      }
      return { ok: true, status: r.status === 'applied' ? 'applied' : 'unchanged', hash: docs.session(b.docId)?.hash() ?? s.hash() };
    });

    this.on('doc.text', async (b) => {
      const docs = this.docsOf(b.projectId);
      this.recordOf(docs, b.docId);
      await docs.fresh(b.docId);
      const s = docs.session(b.docId);
      const rec = docs.record(b.docId)!;
      if (!s) throw new DocRefusal('not-live', rec.state === 'versioned-only' ? 'The document is shared as versions only.' : 'The document has not reached this device yet.');
      const text = s.text(), item = docs.list().find((x) => x.docId === b.docId);
      return { ok: true, text: text.length <= this.limits.ipcTextChars ? text : null, hash: s.hash(), length: text.length, epoch: s.epoch, revision: rec.revision, sync: item?.sync ?? 'accepted' };
    });

    this.on('doc.open', async (b) => {
      const docs = this.docsOf(b.projectId);
      this.recordOf(docs, b.docId);
      await docs.fresh(b.docId);
      const s = docs.session(b.docId);
      if (!s) throw new DocRefusal('not-live', 'The document is not a live document on this device yet.');
      // one editor per document and person on this device: a newer one takes over (the older id stops answering)
      for (const [id, e] of [...this.editors]) if (e.projectId === b.projectId && e.docId === b.docId) { this.editors.delete(id); docs.pin(b.docId, -1); }
      if (this.editors.size >= this.limits.editorsPerEngine) throw new DocRefusal('busy', `At most ${this.limits.editorsPerEngine} documents are open in editors at once.`);
      const actor = docs.localActor;
      if (docs.rights(b.docId, actor).write) await docs.ensureClient(actor, b.docId, 'page').catch(() => false);
      const now = docs.session(b.docId) ?? s;
      const state = now.encodeState();
      const editor: Editor = { id: `ed_${hex((n) => this.link.random(n), 16)}`, projectId: b.projectId, docId: b.docId, actor, state, openedAt: this.link.now() };
      this.editors.set(editor.id, editor);
      docs.pin(b.docId, 1);
      if (docs instanceof ReplicaDocuments) docs.want(b.docId);
      return { ok: true, editorId: editor.id, epoch: now.epoch, clientId: this.pageClient(docs, b.docId), parts: Math.max(1, Math.ceil(state.byteLength / this.limits.ipcPartBytes)), stateBytes: state.byteLength, sync: docs.list().find((x) => x.docId === b.docId)?.sync ?? 'accepted' };
    });

    this.on('doc.read', (b) => {
      const { docs, editor } = this.editorOf(b.projectId, b.docId, b.editorId);
      const s = docs.session(b.docId);
      if (!s) throw new DocRefusal('not-live', 'The document is not open on this device.');
      if (b.part === 0 || !editor.state) editor.state = s.encodeState();
      const parts = Math.max(1, Math.ceil(editor.state.byteLength / this.limits.ipcPartBytes));
      if (b.part >= parts) throw new DocRefusal('invalid', 'There is no such part.');
      const slice = editor.state.subarray(b.part * this.limits.ipcPartBytes, (b.part + 1) * this.limits.ipcPartBytes);
      if (b.part === parts - 1) editor.state = null;
      return { ok: true, part: b.part, parts, data: toB64url(slice) };
    });

    this.on('doc.push', (b) => {
      const { docs, editor } = this.editorOf(b.projectId, b.docId, b.editorId);
      if (b.awareness) { const a = fromB64url(b.awareness); if (a && a.byteLength <= this.limits.awareBytes) docs.setAwareness(b.docId, a); }
      if (!b.update) return { ok: true, status: 'none', code: null };
      this.notMoving(docs);
      const update = fromB64url(b.update);
      if (!update || update.byteLength > this.limits.ipcUpdateBytes) throw new DocRefusal('too-large', 'The update is larger than one message carries; send it in smaller pieces.');
      const r = docs.localUpdate(editor.actor, b.docId, update);
      if (r.status === 'applied') return { ok: true, status: 'applied', code: null };
      if (r.status === 'duplicate') return { ok: true, status: 'duplicate', code: null };
      if (r.status === 'held') return { ok: true, status: 'held', code: null };
      if (r.status === 'rejected') return { ok: true, status: 'rejected', code: asCode(r.reason) };
      return { ok: true, status: 'refused', code: asCode(r.code) };
    });

    this.on('doc.pull', (b) => {
      const { docs } = this.editorOf(b.projectId, b.docId, b.editorId);
      const s = docs.session(b.docId);
      if (!s) throw new DocRefusal('not-live', 'The document is not open on this device.');
      const sv = fromB64url(b.stateVector);
      try { if (!sv) throw new Error('not base64url'); Y.decodeStateVector(sv); } catch { throw new DocRefusal('invalid', 'That is not a state vector.'); }
      const diff = Y.diffUpdate(s.encodeState(), sv!);
      const max = b.maxBytes ?? this.limits.ipcUpdateBytes;
      const tooLarge = diff.byteLength > max;
      const awareness = docs.awarenessOf(b.docId).slice(0, 64).map((a) => ({ deviceId: a.deviceId, data: toB64url(a.bytes) }));
      // package 4E: an editor opened while the host could not give its writer a client id asks again, in the background
      // and at most every two seconds, so the page becomes editable once the host answers instead of only after a reopen
      const clientId = this.pageClient(docs, b.docId);
      if (clientId === null) this.askWriter(docs, b.docId);
      return {
        ok: true, update: tooLarge || isEmptyUpdate(diff) ? null : toB64url(diff), tooLarge, epoch: s.epoch, clientId,
        sync: docs.list().find((x) => x.docId === b.docId)?.sync ?? 'accepted', awareness,
      };
    });

    this.on('doc.close', (b) => {
      const e = this.editors.get(b.editorId);
      if (!e || e.projectId !== b.projectId || e.docId !== b.docId) return { ok: true, closed: false };
      this.editors.delete(b.editorId);
      this.projects.get(b.projectId)?.pin(b.docId, -1);
      return { ok: true, closed: true };
    });

    this.on('doc.state', (b) => {
      const docs = this.docsOf(b.projectId);
      const rec = this.recordOf(docs, b.docId);
      const item = docs.list().find((x) => x.docId === b.docId);
      const s = docs.isLoaded(b.docId) ? docs.session(b.docId) : null;
      return {
        ok: true, sync: item?.sync ?? 'accepted', pending: item?.pending ?? 0, drafts: docs.listDrafts().filter((d) => d.docId === b.docId).length,
        epoch: rec.epoch, revision: rec.revision, state: rec.state, health: s?.syncHealth().state ?? 'ok',
        setAside: s?.setAside().length ?? 0,
      };
    });

    this.on('doc.checkpoint', async (b) => {
      const docs = this.docsOf(b.projectId);
      this.recordOf(docs, b.docId);
      await docs.fresh(b.docId);
      const s = docs.session(b.docId);
      if (!s) throw new DocRefusal('not-live', 'The document is not live on this device.');
      // a checkpoint is of accepted text only, so every replica that holds the same updates makes the same one
      if (s.outbox().length > 0) throw new DocRefusal('pending', 'This device has changes the host has not accepted yet; checkpoint once they are.');
      const seq = docs.role === 'host' ? Math.max(s.lastSeq, s.cursor) : s.cursor;
      const cp = s.checkpoint({ author: docs.localActor, seq });
      const r = this.submit(docs, 'doc.checkpoint', { docId: b.docId, ref: cp.ref }, docCheckpointPayload);
      return { ok: true, checkpointId: cp.ref.id, textHash: cp.ref.textHash, fileHash: cp.ref.fileHash, stateHash: cp.ref.stateHash, seq, ...r };
    });

    this.on('doc.comments', async (b) => {
      const docs = this.docsOf(b.projectId);
      this.recordOf(docs, b.docId);
      const got = await docs.threads(b.docId);
      if (!got) throw new DocRefusal('not-found', 'The comments could not be read now.');
      const s = docs.session(b.docId);
      const anchor = (a: TextAnchor) => {
        const r: ResolvedAnchor = s ? resolveAnchor(s, a) : { status: 'orphaned', quote: a.quote };
        return r.status === 'anchored' ? { status: 'anchored' as const, from: r.from, to: r.to, quote: cut(a.quote, 1000), quoteChanged: r.quoteChanged } : { status: r.status, from: null, to: null, quote: cut(a.quote, 1000), quoteChanged: false };
      };
      const who = (a: DocActor) => ({ personId: a.personId, deviceId: a.deviceId, agent: a.agent?.localAgentId ?? null });
      const threads = (got.threads as CommentThread[]).filter((t) => t && typeof t.id === 'string' && t.anchor).slice(0, 256).map((t) => ({
        id: t.id, author: who(t.author), body: cut(t.body, 4000), anchor: anchor(t.anchor), resolved: !!t.resolved,
        replies: (t.replies ?? []).slice(0, 64).map((r) => ({ id: r.id, author: who(r.author), body: cut(r.body, 4000) })),
      }));
      const suggestions = (got.suggestions as Suggestion[]).filter((x) => x && typeof x.id === 'string' && x.anchor).slice(0, 256).map((x) => ({
        id: x.id, author: who(x.author), replacement: cut(x.replacement, 64 * 1024), note: cut(x.note, 4000), status: x.status, anchor: anchor(x.anchor),
      }));
      return { ok: true, threads, suggestions };
    });

    this.on('doc.comment', async (b) => {
      const docs = this.docsOf(b.projectId);
      this.recordOf(docs, b.docId);
      if (b.replyTo) return { ok: true, ...this.submit(docs, 'doc.comment', { docId: b.docId, replyTo: b.replyTo, replyId: newOpaqueId((n) => this.link.random(n), 'rp'), body: b.body }, docCommentPayload) };
      await docs.fresh(b.docId);
      const s = docs.session(b.docId);
      if (!s) throw new DocRefusal('not-live', 'The document is not live on this device.');
      const a = tryCreateAnchor(s, b.from, b.to);
      if (!a.ok) throw new DocRefusal('invalid', a.detail);
      return { ok: true, ...this.submit(docs, 'doc.comment', { docId: b.docId, threadId: newOpaqueId((n) => this.link.random(n), 'th'), anchor: a.anchor, body: b.body }, docCommentPayload) };
    });

    this.on('doc.comment.resolve', (b) => { const docs = this.docsOf(b.projectId); this.recordOf(docs, b.docId); return { ok: true, ...this.submit(docs, 'doc.comment.resolve', { docId: b.docId, threadId: b.threadId, resolved: b.resolved }, docCommentResolvePayload) }; });

    this.on('doc.suggest', async (b) => {
      const docs = this.docsOf(b.projectId);
      this.recordOf(docs, b.docId);
      await docs.fresh(b.docId);
      const s = docs.session(b.docId);
      if (!s) throw new DocRefusal('not-live', 'The document is not live on this device.');
      const a = tryCreateAnchor(s, b.from, b.to);
      if (!a.ok) throw new DocRefusal('invalid', a.detail);
      return { ok: true, ...this.submit(docs, 'doc.suggest', { docId: b.docId, suggestionId: newOpaqueId((n) => this.link.random(n), 'sg'), anchor: a.anchor, replacement: b.replacement, note: b.note ?? '' }, docSuggestPayload) };
    });

    this.on('doc.suggestion.decide', async (b) => {
      const docs = this.docsOf(b.projectId);
      this.recordOf(docs, b.docId);
      let decision: 'accepted' | 'declined' | 'withdrawn' | 'conflict' = b.decision, applied = false;
      if (b.decision === 'accepted') {
        const got = await docs.threads(b.docId);
        const sugg = (got?.suggestions as Suggestion[] | undefined)?.find((x) => x.id === b.suggestionId);
        if (!sugg) throw new DocRefusal('not-found', 'There is no such suggestion.');
        await docs.fresh(b.docId);
        const s = docs.session(b.docId);
        if (!s) throw new DocRefusal('not-live', 'The document is not live on this device.');
        if (!(await docs.ensureClient(docs.localActor, b.docId, 'w'))) throw new DocRefusal('no-client-id', 'This device has no writer for the document yet.');
        // the accepting person's own transaction, through the document layer's function
        const d = acceptSuggestion(s, sugg, docs.localActor);
        if (d.suggestion.status === 'conflict') decision = 'conflict';
        else if (d.result?.status === 'applied') { applied = true; docs.noteLocal(b.docId, d.result); }
        else throw new DocRefusal('refused', 'The suggestion could not be applied.');
      }
      return { ok: true, applied, ...this.submit(docs, 'doc.suggestion.decide', { docId: b.docId, suggestionId: b.suggestionId, decision }, docSuggestionDecidePayload) };
    });

    this.on('doc.drafts', (b) => {
      const docs = this.docsOf(b.projectId);
      return {
        ok: true, drafts: docs.listDrafts().slice(-500).map((d) => ({
          id: d.id, docId: d.docId, epoch: d.epoch, reason: asCode(d.reason) ?? 'draft', detail: cut(d.detail, 300), choice: d.choice,
          author: { personId: d.author.personId, deviceId: d.author.deviceId, agent: d.author.agent?.localAgentId ?? null }, at: d.at, hasText: d.text !== null, hasUpdate: d.hasUpdate,
        })),
      };
    });

    this.on('doc.draft.resolve', async (b) => {
      const docs = this.docsOf(b.projectId);
      const draft = docs.readDraft(b.draftId);
      if (!draft) throw new DocRefusal('not-found', 'There is no such draft.');
      if (b.choice === 'discard') return { ok: true, done: docs.forgetDraft(b.draftId), code: null };
      if (b.choice === 'restore') {
        if (draft.choice !== 'restore-or-keep-draft') throw new DocRefusal('invalid', 'This draft is not of a deleted document.');
        const rec = docs.record(draft.docId);
        if (rec?.state === 'deleted') {
          const r = this.submit(docs, 'doc.restore', { docId: draft.docId }, docIdPayload);
          if (r.durability === 'rejected') return { ok: true, done: false, code: r.code };
          // a member's restore is accepted at the host; the draft goes in once this device sees the document live again
          if (docs.record(draft.docId)?.state !== 'live') return { ok: true, done: false, code: 'waiting-for-restore' };
        }
      }
      // reapply (or restore, once live): the draft's change merged into the current text as its author's new edit
      // (the document core's restoreDraft); the draft's update bytes are never sent again
      await docs.fresh(draft.docId);
      const r = await docs.restoreDraft(draft);
      if (r !== 'ok') return { ok: true, done: false, code: asCode(r) };
      docs.forgetDraft(b.draftId);
      return { ok: true, done: true, code: null };
    });

    this.on('doc.bridge.attach', async (b) => {
      const docs = this.docsOf(b.projectId);
      if (this.bridges.has(b.projectId)) throw new DocRefusal('root-taken', 'A folder is already bridged to this project; detach it first.');
      if (this.bridges.size >= this.limits.bridgesPerEngine) throw new DocRefusal('limit', `At most ${this.limits.bridgesPerEngine} folders are bridged at once.`);
      const checked = checkRoot(b.root, this.link.root, [...this.bridges.values()].map((x) => x.root));
      if (!checked.ok) throw new DocRefusal(checked.code, checked.message);
      if (!this.link.root) throw new DocRefusal('failed', 'The engine was not given its data folder.');
      const stateDir = path.join(projectPaths(this.link.root, b.projectId).dir, 'bridge');
      const attachment = new BridgeAttachment({
        docs, root: checked.real, stateDir, actor: docs.localActor, ...(this.o.bridgeTiming ? { timing: this.o.bridgeTiming } : {}),
        onSnapshot: (s) => {
          this.bridgeSnaps.set(b.projectId, s);
          const held = s.files.filter((f) => f.state !== 'in-sync').length;
          this.events.push(`bridge:${b.projectId}`, { event: 'bridge-state', projectId: b.projectId, status: asCode(s.status) ?? 'idle', reason: asCode(s.pause?.reason ?? null), held });
        },
        say: (l) => this.say(l),
      });
      this.bridges.set(b.projectId, attachment);
      try {
        const snap = await attachment.start();
        return { ok: true, status: asCode(snap.status) ?? 'running', reason: asCode(snap.pause?.reason ?? null) };
      } catch (error) {
        this.bridges.delete(b.projectId);
        await attachment.stop().catch(() => undefined);
        throw error;
      }
    });

    this.on('doc.bridge.detach', async (b) => {
      const bridge = this.bridges.get(b.projectId);
      if (!bridge) return { ok: true, detached: false };
      this.bridges.delete(b.projectId);
      this.bridgeSnaps.delete(b.projectId);
      await bridge.stop();
      return { ok: true, detached: true };
    });

    this.on('doc.bridge.status', (b) => {
      const bridge = this.bridges.get(b.projectId);
      if (!bridge) throw new DocRefusal('not-attached', 'No folder is bridged to this project.');
      const s = bridge.snapshot() ?? this.bridgeSnaps.get(b.projectId);
      if (!s) return { ok: true, status: 'attaching', reason: null, files: [], extraLocal: 0, collisions: 0 };
      return {
        ok: true, status: asCode(s.status) ?? 'idle', reason: asCode(s.pause?.reason ?? null),
        files: s.files.slice(0, 2048).map((f) => ({ path: cut(f.path, 1024), docId: f.docId ?? null, state: asCode(f.state) ?? 'unknown', detail: f.detail ? cut(f.detail, 300) : null })),
        extraLocal: s.extraLocal.length, collisions: s.collisions.length,
      };
    });

    this.on('doc.bridge.resume', async (b) => {
      const bridge = this.bridges.get(b.projectId);
      if (!bridge) throw new DocRefusal('not-attached', 'No folder is bridged to this project.');
      const s = await bridge.resume(b.acceptRoot);
      return { ok: true, status: asCode(s?.status ?? 'stopped') ?? 'stopped' };
    });

    this.on('doc.bridge.resolve', async (b) => {
      const bridge = this.bridges.get(b.projectId);
      if (!bridge) throw new DocRefusal('not-attached', 'No folder is bridged to this project.');
      return { ok: true, state: asCode(await bridge.resolve(b.path, b.choice)) };
    });

    this.registerConflictOps();
  }

  // ---------------------------------------------------------------- package 4E: the bridge's conflict proposals, a draft's text

  /** The proposals of this project's bridged folder this person may still see, newest first, each id once. */
  private proposalsOf(projectId: string): Array<{ path: string; proposal: ConflictProposal; at: number }> {
    const docs = this.docsOf(projectId);
    const bridge = this.bridges.get(projectId);
    const seen = new Set<string>(), out: Array<{ path: string; proposal: ConflictProposal; at: number }> = [];
    for (const p of [...(bridge?.proposals ?? [])].reverse()) {
      if (seen.has(p.proposal.id) || !docs.record(p.proposal.docId) || !docs.rights(p.proposal.docId, docs.localActor).read) continue;
      seen.add(p.proposal.id);
      out.push(p);
    }
    return out;
  }

  private registerConflictOps(): void {
    const L = DOC_LIVE_READ_LIMITS;
    const summary = (p: { path: string; proposal: ConflictProposal; at: number }) => ({
      id: p.proposal.id, docId: p.proposal.docId, path: cut(p.path, 1024), status: p.proposal.status, reason: p.proposal.reason,
      origin: {
        kind: p.proposal.origin.kind, tool: p.proposal.origin.tool ? cut(p.proposal.origin.tool, 100) : null, personId: p.proposal.origin.actor?.personId ?? null,
        deviceId: p.proposal.origin.actor?.deviceId ?? null, agent: p.proposal.origin.actor?.agent?.localAgentId ?? null,
      },
      taskId: p.proposal.taskId ? cut(p.proposal.taskId, 160) : null, at: p.at, ranges: p.proposal.ranges.length,
      lengths: { base: p.proposal.base.text.length, current: p.proposal.current.text.length, proposed: p.proposal.proposed.text.length },
    });
    const side = (text: string, [from, to]: [number, number]) => {
      const lines = text.split('\n').slice(from, to).join('\n');
      return { from, to, text: lines.length > L.hunkChars ? lines.slice(0, L.hunkChars) : lines, cut: lines.length > L.hunkChars };
    };
    const find = (projectId: string, conflictId: string) => {
      const p = this.proposalsOf(projectId).find((x) => x.proposal.id === conflictId);
      if (!p) throw new DocRefusal('not-found', 'There is no such conflict you can see.');
      return p;
    };

    this.on('doc.conflicts', (b) => ({ ok: true, conflicts: this.proposalsOf(b.projectId).slice(0, L.conflicts).map(summary) }));

    this.on('doc.conflict', (b) => {
      const p = find(b.projectId, b.conflictId), r = p.proposal;
      const hunks = r.ranges.slice(0, L.hunks).map((x) => ({ base: side(r.base.text, x.base), current: side(r.current.text, x.current), proposed: side(r.proposed.text, x.proposed) }));
      return { ok: true, conflict: summary(p), hunks, moreHunks: Math.max(0, r.ranges.length - L.hunks) };
    });

    this.on('doc.conflict.resolve', async (b) => {
      const p = find(b.projectId, b.conflictId);
      if (p.proposal.status !== 'open') throw new DocRefusal('invalid', `This conflict was already ${p.proposal.status}.`);
      const docs = this.docsOf(b.projectId), docId = p.proposal.docId, by = docs.localActor;
      this.recordOf(docs, docId);
      const resolution = resolveConflict(p.proposal, b.choice, by);
      let status: 'applied' | 'unchanged' | 'kept' | 'withdrawn' | 'conflict' | 'refused' = 'unchanged', code: string | null = null, draftId: string | null = null;
      if (resolution.resultText !== null) {
        await docs.fresh(docId);
        const s = docs.session(docId);
        if (!s) throw new DocRefusal('not-live', 'The document is not live on this device.');
        if (!docs.rights(docId, by).write) throw new DocRefusal('forbidden', 'You may not edit this document.');
        if (!(await docs.ensureClient(by, docId, 'w'))) throw new DocRefusal('no-client-id', 'This device has no writer for the document yet.');
        // the deciding person's own transaction against the proposal's current text, merged again if it moved since
        const r = docs.session(docId)!.applyResolution(resolution);
        if (r.status === 'applied' || r.status === 'merged') { docs.noteLocal(docId, r.result); status = 'applied'; }
        else if (r.status === 'conflict') {
          // the text moved in the same lines again: a new proposal holding all three, and this one stays open
          this.bridges.get(b.projectId)?.proposals.push({ path: p.path, proposal: r.proposal, at: this.link.now() });
          status = 'conflict';
        } else if (r.status === 'refused') { status = 'refused'; code = asCode(r.code); }
      } else if (resolution.draftText !== null) {
        draftId = `draft_${hex((n) => this.link.random(n), 16)}`;
        docs.keepTextDraft({ id: draftId, docId, epoch: docs.record(docId)?.epoch ?? p.proposal.epoch, author: by, detail: `The proposed text for ${cut(p.path, 200)}, kept when its conflict was resolved.`, text: resolution.draftText });
        status = 'kept';
      } else if (b.choice === 'withdraw') status = 'withdrawn';
      if (status !== 'conflict' && status !== 'refused') {
        for (const x of this.bridges.get(b.projectId)?.proposals ?? []) if (x.proposal.id === p.proposal.id) x.proposal = resolution.proposal;
        this.events.push(`bridge:${b.projectId}`, { event: 'bridge-state', projectId: b.projectId, status: asCode(this.bridges.get(b.projectId)?.snapshot()?.status ?? 'idle') ?? 'idle', reason: null, held: this.bridges.get(b.projectId)?.snapshot()?.files.filter((f) => f.state !== 'in-sync').length ?? 0 });
      }
      return { ok: true, status, code, draftId };
    });

    this.on('doc.draft.text', (b) => {
      const docs = this.docsOf(b.projectId);
      const d = docs.readDraft(b.draftId);
      if (!d) throw new DocRefusal('not-found', 'There is no such draft.');
      const text = d.text;
      return { ok: true, text: text === null ? null : text.slice(0, L.draftChars), length: text?.length ?? 0, cut: (text?.length ?? 0) > L.draftChars };
    });
  }

  private editorOf(projectId: string, docId: DocumentId, editorId: string): { docs: Docs; editor: Editor } {
    const docs = this.docsOf(projectId);
    const editor = this.editors.get(editorId);
    if (!editor || editor.projectId !== projectId || editor.docId !== docId) throw new DocRefusal('unknown-editor', 'That editor session is not open (another took over, or it was closed).');
    if (!docs.rights(docId, docs.localActor).read) throw new DocRefusal('not-found', 'There is no such document you can see.');
    return { docs, editor };
  }

  private readonly writerAsked = new Map<string, number>();
  /** Package 4E: asks the host for the page writer's client id again (background, at most every 2 s per document). */
  private askWriter(docs: Docs, docId: DocumentId): void {
    const key = `${docs.projectId}:${docId}`, now = this.link.now();
    if (now - (this.writerAsked.get(key) ?? 0) < 2000 || !docs.rights(docId, docs.localActor).write) return;
    this.writerAsked.set(key, now);
    if (this.writerAsked.size > 512) this.writerAsked.delete(this.writerAsked.keys().next().value!);
    this.background(docs.ensureClient(docs.localActor, docId, 'page').catch(() => false), 'writer');
  }

  /** The client id the record gives this device's editor writer for its person, or null until it has one. */
  private pageClient(docs: Docs, docId: DocumentId): number | null {
    const rec = docs.record(docId), key = actorKey(docs.localActor), writer = docs.writer('page');
    return rec?.clients.find((c) => c.writer === writer && c.actorKey === key)?.clientId ?? null;
  }
}

/** What entry.ts loads (see its comment for why this module is loaded late). */
export function createDocumentsEngine(o: { registrar: EngineRegistrar; link: BindingLink; options: DocumentsServiceOptions }) {
  const engine = new DocumentsEngine(o.registrar, o.link, o.options);
  return { handlers: engine.handlers, start: () => engine.start(), stop: (signal: AbortSignal) => engine.stop(signal), engine };
}

export type { DocumentsEngine };
export const _textHash = textHash;
export type { ProjectDocuments };
