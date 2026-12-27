import { createHash } from 'node:crypto';
import type { DocActor, DocumentId, DocumentRecord, DocumentSyncState } from '../../../shared/collab/documents.js';
import type { DocsLane } from '../binding/mux.js';
import { checkSuccession } from '../docs/record.js';
import { DocumentSession, type DocumentAccess, type DocumentDraft, type SessionOptions, type SyncReply } from '../docs/session.js';
import type { ReplicaSession } from '../session/replica.js';
import { StoreUpdateLog } from './log.js';
import { ProjectDocuments, isPlaceholderUpdate, type DocsDeps } from './project-docs.js';
import { Kind, encodeFrame, readFrame, readReply, recordSchema, type Reply, type RequestKind } from './wire.js';

/**
 * A member's side of a project's documents (package 4C). The project's host is the authority: this replica learns which
 * documents it may see (and their records) from the host's list, applies accepted updates in the host's order (live as
 * they arrive when they follow on from its cursor, otherwise by catching up with the document layer's
 * `syncRequest`/`applySync`, snapshots included after compaction), keeps its own unsent updates in the update log across
 * restarts and sends them one at a time in order (each has a stable id, the SHA-256 of its bytes, so a resend is
 * recognised), and asks the host for a client id for each of this device's writers before it writes.
 *
 * What the host refuses becomes a draft for its author, never merged: an update to a deleted document offers "restore or
 * keep as draft", an update after access was taken away is kept as a draft and the document leaves this device's lists,
 * and a document whose epoch moved on keeps the old epoch's unsent work as drafts and joins the new epoch afresh.
 */

interface DocWork { pushing: boolean; pushAt: number; syncing: boolean; needSync: boolean; syncAt: number; assigning: boolean; assignAt: number }
interface Rights { writable: boolean; discuss: boolean; suggest: boolean }

const RIGHTS = 'documents.rights';
const draftIdOf = (reason: string, update: Uint8Array) => `draft_${createHash('sha256').update(`${reason}\0`).update(update).digest('hex').slice(0, 32)}`;

export class ReplicaDocuments extends ProjectDocuments {
  readonly role = 'replica' as const;
  private readonly replica: () => ReplicaSession | null;
  private lane: DocsLane | null = null;
  private unbind: Array<() => void> = [];
  private readonly rightsOf = new Map<DocumentId, Rights>();
  private readonly work = new Map<DocumentId, DocWork>();
  private readonly awareness = new Map<DocumentId, Map<string, { bytes: Uint8Array; at: number }>>();
  private listAt = 0;
  private listing = false;
  private listDirty = true;
  private requests = 0;
  private wasConnected = false;
  readonly counters = { pushed: 0, acknowledged: 0, drafts: 0, syncs: 0, liveApplied: 0 };

  constructor(d: DocsDeps, replica: () => ReplicaSession | null) {
    super(d);
    this.replica = replica;
    try {
      const raw = JSON.parse(d.store.keyValue.get(RIGHTS) ?? '{}') as Record<string, Rights>;
      for (const [id, r] of Object.entries(raw)) if (this.records.has(id) && r && typeof r === 'object') this.rightsOf.set(id, { writable: !!r.writable, discuss: !!r.discuss, suggest: !!r.suggest });
    } catch { /* read again from the host's list */ }
  }

  bindLane(lane: DocsLane | null): void {
    for (const u of this.unbind.splice(0)) u();
    this.lane = lane;
    if (lane) this.unbind.push(lane.onMessage((peer, body) => this.onMessage(peer, body)));
  }

  private hostPeer(): string | null { return this.replica()?.hostPeer ?? null; }
  connected(): boolean { const h = this.hostPeer(); return !!h && !!this.lane && this.lane.peers().includes(h); }

  protected access(): DocumentAccess {
    // only this device's own actors write here, as far as the host's list said this person may; a replica serves no one
    return {
      canWrite: (a, doc) => a.personId === this.d.local.personId && a.deviceId === this.d.local.deviceId && (this.rightsOf.get(doc.docId)?.writable ?? false),
      canRead: () => false,
    };
  }

  protected sequenceFor(): undefined { return undefined; }

  /** A document this replica has never held is joined from the host's snapshot (`syncDoc`), not made here. */
  protected startSession(): DocumentSession | null { return null; }

  rights(docId: DocumentId, actor: DocActor): { read: boolean; write: boolean; discuss: boolean; suggest: boolean } {
    const r = this.rightsOf.get(docId), rec = this.records.get(docId);
    const mine = actor.personId === this.d.local.personId;
    return { read: !!rec && !!r && mine, write: !!r?.writable && mine && rec?.state === 'live', discuss: !!r?.discuss && mine, suggest: !!r?.suggest && mine };
  }

  private workOf(docId: DocumentId): DocWork {
    let w = this.work.get(docId);
    if (!w) this.work.set(docId, (w = { pushing: false, pushAt: 0, syncing: false, needSync: true, syncAt: 0, assigning: false, assignAt: 0 }));
    return w;
  }

  protected override replicaSync(docId: DocumentId): DocumentSyncState {
    // behind only when known to be (a gap, a hint from the host, never synchronised): a routine check is not "pending"
    const w = this.work.get(docId);
    return !w || w.needSync ? 'pending-sync' : 'accepted';
  }

  async ensureClient(actor: DocActor, docId: DocumentId, kind: 'w' | 'page'): Promise<boolean> {
    const writer = this.writer(kind);
    const has = () => !!this.records.get(docId)?.clients.some((c) => c.writer === writer && c.actor.personId === actor.personId && c.actor.deviceId === actor.deviceId && (c.actor.agent?.localAgentId ?? null) === (actor.agent?.localAgentId ?? null));
    if (has()) return true;
    if (!this.connected() || actor.deviceId !== this.d.local.deviceId) return false;
    await this.assign(docId, writer, actor.agent);
    return has();
  }

  submit(type: string, payload: unknown): { commandKey: string; durability: string; code: string | null } {
    const r = this.replica();
    if (!r) throw new Error('The project is not open.');
    const status = r.submit(type, payload);
    this.listDirty = true;
    return { commandKey: status.commandKey, durability: status.durability, code: status.reason?.code ?? null };
  }

  protected afterLocal(docId: DocumentId): void {
    const w = this.workOf(docId);
    w.pushAt = 0;
    // sent at once rather than at the next tick: typing should reach the host without a pause
    if (!w.pushing && this.connected()) this.run(this.pushNext(docId), 'push');
  }

  // ---------------------------------------------------------------- the loop

  tick(): void {
    if (this.closed) return;
    const connected = this.connected();
    if (connected && !this.wasConnected) { this.listDirty = true; for (const w of this.work.values()) w.needSync = true; }
    this.wasConnected = connected;
    this.unloadIdle();
    if (!connected) return;
    const now = this.d.now();
    if (!this.listing && (this.listDirty || now - this.listAt > this.d.limits.listRefreshMs)) this.run(this.fetchList(), 'list');
    for (const rec of this.records.values()) {
      if (rec.state !== 'live') continue;
      const w = this.workOf(rec.docId);
      // a writer of this device's own is asked for while the host is reachable, so edits made offline later can be made
      if (!w.assigning && now >= w.assignAt && (this.rightsOf.get(rec.docId)?.writable ?? false) && !rec.clients.some((c) => c.writer === this.writer('w') && c.actor.personId === this.d.local.personId && !c.actor.agent)) {
        this.run(this.assign(rec.docId, this.writer('w')), 'assign');
      }
      const loaded = this.loaded.get(rec.docId);
      if (loaded && !w.pushing && now >= w.pushAt && loaded.session.outbox().length > 0) this.run(this.pushNext(rec.docId), 'push');
      if (!w.syncing && (w.needSync ? (loaded || this.wantsJoin(rec.docId)) : (loaded && now - w.syncAt > this.d.limits.periodicSyncMs))) this.run(this.syncDoc(rec.docId), 'sync');
    }
  }

  /** A document is joined (its state fetched) once something here asks for it: an editor, the bridge, a local edit. */
  private readonly wanted = new Set<DocumentId>();
  want(docId: DocumentId): void { this.wanted.add(docId); this.workOf(docId).needSync = true; }
  private wantsJoin(docId: DocumentId): boolean { return this.wanted.has(docId) || this.d.store.docEntries.snapshot(docId, this.records.get(docId)?.epoch ?? 0) !== null; }

  /** Work started from the loop: its failure is said, never left as a rejection nobody handles (the engine would exit). */
  private run(work: Promise<unknown>, what: string): void {
    work.catch((error: unknown) => { if (!this.closed) this.d.say(`Documents ${what} failed: ${(error as Error)?.name ?? 'error'}`); });
  }

  // ---------------------------------------------------------------- talking to the host

  private async request<K extends RequestKind>(kind: K, header: unknown, payload?: Uint8Array): Promise<{ reply: Reply<K>; payload: Uint8Array } | null> {
    const lane = this.lane, host = this.hostPeer();
    if (!lane || !host || this.closed) return null;
    const id = `d${++this.requests}`;
    let bytes: Uint8Array;
    try { bytes = await lane.request(host, id, encodeFrame(kind as Kind, header, payload), this.d.limits.requestTimeoutMs); } catch { return null; }
    if (this.closed) return null;
    const got = readReply(bytes, kind, this.d.limits.headerBytes);
    if (!got) return null;
    const r = got.reply as { ok: boolean; parted?: { token: string; parts: number; total: number } };
    if (!(r.ok && r.parted)) return got;
    // a large answer, fetched part by part and read as the frame it is (bounded by what the host declared)
    const { token, parts, total } = r.parted;
    if (total > this.d.limits.replyMaxBytes) return null;
    const whole = new Uint8Array(total);
    let at = 0;
    for (let i = 0; i < parts; i++) {
      let part: Uint8Array;
      try { part = await lane.request(host, `${id}.${i}`, encodeFrame(Kind.part, { token, index: i }), this.d.limits.requestTimeoutMs); } catch { return null; }
      if (this.closed) return null;
      const p = readReply(part, Kind.part, this.d.limits.headerBytes);
      if (!p || !p.reply.ok || at + p.payload.byteLength > total) return null;
      whole.set(p.payload, at);
      at += p.payload.byteLength;
    }
    return at === total ? readReply(whole, kind, this.d.limits.headerBytes) : null;
  }

  private async fetchList(): Promise<void> {
    this.listing = true;
    try {
      const got = await this.request(Kind.list, {});
      if (!got || !got.reply.ok || !('docs' in got.reply)) return;
      const seen = new Set<DocumentId>();
      for (const s of got.reply.docs) {
        const rec = s.record as DocumentRecord;
        seen.add(rec.docId);
        this.rightsOf.set(rec.docId, { writable: s.writable, discuss: s.discuss, suggest: s.suggest });
        this.takeRecord(rec);
      }
      // a document the host no longer lists for this member: access was taken away (or it is gone for everyone)
      for (const docId of [...this.records.keys()]) if (!seen.has(docId)) this.revokeLocal(docId, 'The host no longer shares this document with this member.');
      this.d.store.keyValue.set(RIGHTS, JSON.stringify(Object.fromEntries(this.rightsOf)));
      this.listAt = this.d.now();
      this.listDirty = false;
    } finally { this.listing = false; }
  }

  /** A record from the host: kept, adopted by the loaded session, or the start of a new epoch here. */
  private takeRecord(rec: DocumentRecord): void {
    const have = this.records.get(rec.docId);
    if (!have) { this.saveRecord(rec); this.recordChanged(null, rec); return; }
    if (rec.epoch > have.epoch) { this.newEpoch(have, rec); return; }
    if (rec.epoch < have.epoch || rec.revision <= have.revision) return;
    const l = this.loaded.get(rec.docId);
    if (l) {
      const adopted = l.session.adopt(rec);
      if (adopted.status === 'refused') { this.d.signals.error(this.projectId, 'bad-record', adopted.detail.slice(0, 200)); return; }
    } else if (checkSuccession(have, rec)) return;
    this.saveRecord(rec);
    // live again (restored): a placeholder waiting in the outbox goes now
    if (rec.state === 'live' && have.state !== 'live') this.workOf(rec.docId).pushAt = 0;
    this.recordChanged(have, rec);
  }

  /**
   * The host rotated the document: this device's unsent work of the old epoch becomes drafts (with the text as its author
   * had it), the old epoch's rows go, and the new epoch is joined from the host's snapshot. Nothing old enters the new one.
   */
  private newEpoch(have: DocumentRecord, rec: DocumentRecord): void {
    const l = this.loaded.get(have.docId);
    const text = l?.session.text() ?? null;
    const drafts: DocumentDraft[] = this.d.store.docEntries.pending(have.docId, have.epoch).filter((p) => !isPlaceholderUpdate(p.bytes)).map((p) => {
      let author: DocActor = this.localActor;
      try { author = JSON.parse(p.author) as DocActor; } catch { /* this device's own */ }
      return { id: draftIdOf('stale-epoch', p.bytes), docId: have.docId, epoch: have.epoch, author, reason: 'stale-epoch' as const, detail: 'The document started a new epoch before this change was accepted.', text, choice: 'keep-draft' as const, update: p.bytes };
    });
    this.keepDrafts(drafts);
    this.counters.drafts += drafts.length;
    this.unload(have.docId);
    this.d.store.docEntries.dropEpochsBefore(have.docId, rec.epoch);
    this.saveRecord(rec);
    this.wanted.add(rec.docId);
    this.workOf(rec.docId).needSync = true;
    this.recordChanged(have, rec);
  }

  /**
   * Access to a document was taken away (or the host no longer has it): this device's unsent work becomes drafts for its
   * author, the document's rows and record go, and it leaves every list here. What was received cannot be unreceived; it
   * is simply no longer kept or shown.
   */
  revokeLocal(docId: DocumentId, detail: string): void {
    const rec = this.records.get(docId);
    if (!rec) return;
    const l = this.loaded.get(docId);
    const text = l?.session.text() ?? null;
    let pending: Array<{ author: string; bytes: Uint8Array }> = [];
    try { pending = this.d.store.docEntries.pending(docId, rec.epoch).filter((p) => !isPlaceholderUpdate(p.bytes)); } catch { pending = []; }
    const drafts: DocumentDraft[] = pending.map((p) => {
      let author: DocActor = this.localActor;
      try { author = JSON.parse(p.author) as DocActor; } catch { /* this device's own */ }
      return { id: draftIdOf('forbidden', p.bytes), docId, epoch: rec.epoch, author, reason: 'forbidden' as const, detail, text, choice: 'keep-draft' as const, update: p.bytes };
    });
    this.keepDrafts(drafts);
    this.counters.drafts += drafts.length;
    this.unload(docId);
    this.d.store.docEntries.dropDocument(docId);
    this.dropRecord(docId);
    this.rightsOf.delete(docId);
    this.work.delete(docId);
    this.wanted.delete(docId);
    this.awareness.delete(docId);
    this.tell({ kind: 'gone', docId, path: rec.path });
  }

  /** The whole project's access was removed (the binding ends the project): every unsent change is kept as a draft. */
  keepAllPendingAsDrafts(detail: string): void {
    for (const rec of this.records.values()) {
      let pending: Array<{ author: string; bytes: Uint8Array }> = [];
      try { pending = this.d.store.docEntries.pending(rec.docId, rec.epoch).filter((p) => !isPlaceholderUpdate(p.bytes)); } catch { pending = []; }
      if (!pending.length) continue;
      const text = this.loaded.get(rec.docId)?.session.text() ?? null;
      this.keepDrafts(pending.map((p) => {
        let author: DocActor = this.localActor;
        try { author = JSON.parse(p.author) as DocActor; } catch { /* this device's own */ }
        return { id: draftIdOf('forbidden', p.bytes), docId: rec.docId, epoch: rec.epoch, author, reason: 'forbidden' as const, detail, text, choice: 'keep-draft' as const, update: p.bytes };
      }));
    }
  }

  /** The assignment in flight per document: a second asker waits for it rather than finding no writer yet. */
  private readonly assigning = new Map<DocumentId, { key: string; run: Promise<void> }>();

  private async assign(docId: DocumentId, writer: string, agent?: DocActor['agent']): Promise<void> {
    const key = `${writer}\0${agent ? JSON.stringify(agent) : ''}`;
    const inFlight = this.assigning.get(docId);
    if (inFlight) { await inFlight.run; if (inFlight.key === key) return; }
    const again = this.assigning.get(docId);
    if (again) { await again.run; return; }
    const run = this.assignOnce(docId, writer, agent).finally(() => { if (this.assigning.get(docId)?.run === run) this.assigning.delete(docId); });
    this.assigning.set(docId, { key, run });
    await run;
  }

  private async assignOnce(docId: DocumentId, writer: string, agent?: DocActor['agent']): Promise<void> {
    const rec = this.records.get(docId), w = this.workOf(docId);
    if (!rec || w.assigning) return;
    w.assigning = true;
    try {
      const got = await this.request(Kind.assign, { docId, epoch: rec.epoch, writer, ...(agent ? { agent } : {}) });
      if (got && got.reply.ok && 'record' in got.reply) this.takeRecord(got.reply.record as DocumentRecord);
      else {
        // not given (refused, no answer): asked again later, never on every tick
        w.assignAt = this.d.now() + 5_000;
        if (got && !got.reply.ok && (got.reply.code === 'unavailable' || got.reply.code === 'forbidden' || got.reply.code === 'stale-epoch')) this.listDirty = true;
      }
    } finally { w.assigning = false; }
  }

  /**
   * Catches one document up: joins it from the host's snapshot when this device never held it (or its epoch is new),
   * otherwise asks with the document layer's `syncRequest` and applies the reply with `applySync`.
   */
  private async syncDoc(docId: DocumentId): Promise<void> {
    const rec = this.records.get(docId), w = this.workOf(docId);
    if (!rec || rec.state === 'versioned-only' || w.syncing) return;
    w.syncing = true;
    w.needSync = false;
    try {
      this.counters.syncs++;
      let s = this.session(docId);
      const req = s ? s.syncRequest() : { epoch: rec.epoch, stateVector: new Uint8Array([0]), afterSeq: 0, full: true };
      const got = await this.request(Kind.sync, { docId, epoch: req.epoch, afterSeq: req.afterSeq, full: req.full === true }, req.stateVector);
      if (!got || this.closed) { w.needSync = true; return; }
      const r = got.reply;
      if (!r.ok || 'parted' in r) { w.needSync = true; return; }
      if (r.status === 'epoch-changed' || r.status === 'behind' || r.status === 'deleted' || r.status === 'unavailable') { this.listDirty = true; return; }
      if (r.status !== 'ok') return;
      if (r.record) this.takeRecord(r.record as DocumentRecord);
      const current = this.records.get(docId);
      if (!current || current.epoch !== r.epoch) { w.needSync = true; return; }
      // the payload holds the snapshot, then each entry's bytes, in the lengths the header names
      let at = 0;
      const take = (n: number) => { const out = got.payload.subarray(at, at + n); at += n; return out; };
      const snapshot = r.snapshotLen > 0 ? take(r.snapshotLen).slice() : null;
      const entries = r.entries.map((e) => ({ seq: e.seq, author: e.author as DocActor, id: e.id, update: take(e.len).slice() }));
      if (at !== got.payload.byteLength) { w.needSync = true; return; }
      s = this.loaded.get(docId)?.session ?? this.session(docId);
      if (!s) {
        if (!snapshot || r.snapshotSeq === null) { w.needSync = true; return; }
        const opts: SessionOptions = { record: current, log: new StoreUpdateLog(this.d.store.docEntries, docId), access: this.access(), writer: this.writer('w'), heldLimits: this.d.limits.held, rebuildLimits: this.d.limits.rebuild, clock: this.d.now };
        const joined = DocumentSession.tryJoin({ ...opts, snapshot: { epoch: r.epoch, seq: r.snapshotSeq, update: snapshot } });
        if (!joined.ok) { this.d.signals.error(this.projectId, 'bad-snapshot', joined.detail.slice(0, 200)); return; }
        this.adopted(joined.session, current);
        s = joined.session;
        const reply: SyncReply = { status: 'ok', epoch: r.epoch, snapshot: null, snapshotSeq: null, entries, lastSeq: r.lastSeq, more: r.more };
        s.applySync(reply);
      } else {
        const reply: SyncReply = { status: 'ok', epoch: r.epoch, snapshot, snapshotSeq: r.snapshotSeq, entries, lastSeq: r.lastSeq, more: r.more, ...(r.record ? { record: r.record as DocumentRecord } : {}) };
        const before = s.text();
        s.applySync(reply);
        if (s.record.revision > (this.records.get(docId)?.revision ?? 0)) this.saveRecord(s.record);
        if (s.text() === before && entries.length === 0 && !snapshot) { w.syncAt = this.d.now(); return; }
      }
      if (r.more || s.syncHealth().state === 'catching-up') w.needSync = true;
      w.syncAt = this.d.now();
      this.tell({ kind: 'text', docId });
    } finally { w.syncing = false; }
  }

  /** Sends this device's oldest unsent update of a document, and settles it by the host's answer. */
  private async pushNext(docId: DocumentId): Promise<void> {
    const w = this.workOf(docId), s = this.loaded.get(docId)?.session;
    if (!s || w.pushing) return;
    const next = s.outbox()[0];
    if (!next) return;
    w.pushing = true;
    try {
      this.counters.pushed++;
      const got = await this.request(Kind.push, { docId, epoch: next.epoch, ...(next.author.agent ? { agent: next.author.agent } : {}) }, next.update);
      const live = this.loaded.get(docId)?.session;
      if (!live || live !== s || this.closed) return;
      if (!got || !got.reply.ok) { w.pushAt = this.d.now() + 1000; return; }
      const r = got.reply;
      switch (r.status) {
        case 'applied': live.acknowledge(next.id, r.seq); this.counters.acknowledged++; w.pushAt = 0; break;
        case 'duplicate':
          if (r.seq !== null) live.acknowledge(next.id, r.seq);
          else if (r.containedAt !== null) live.acknowledge(next.id, r.containedAt, 'contained');
          this.counters.acknowledged++;
          w.pushAt = 0;
          break;
        case 'held':
          // the host keeps it until what it builds on arrives; it comes back with a sequence by sync, or is sent again
          w.pushAt = this.d.now() + this.d.limits.resendAfterMs;
          w.needSync = true;
          break;
        case 'rejected': {
          const draft = live.refusedByHost(next.id, r.reason as DocumentDraft['reason'], r.detail);
          if (draft) {
            // a deleted document offers its author the choice to restore it, never a silent resurrection
            if (r.reason === 'deleted') draft.choice = 'restore-or-keep-draft';
            this.keepDrafts([draft]);
            this.counters.drafts++;
            this.tell({ kind: 'text', docId });
          }
          if (r.reason === 'forbidden' || r.reason === 'stale-epoch' || r.reason === 'deleted') this.listDirty = true;
          // the refused update is now a placeholder at the head of the outbox: sent straight away once (the host may take
          // it); a placeholder refused again (the document is still deleted) waits, and goes when the document is live
          w.pushAt = draft ? 0 : this.d.now() + 5_000;
          break;
        }
        case 'refused':
          w.pushAt = this.d.now() + (r.code === 'rate-limited' || r.code === 'held-full' ? 2_000 : 5_000);
          if (r.code === 'unavailable' || r.code === 'not-live' || r.code === 'future-epoch') this.listDirty = true;
          break;
      }
    } finally { w.pushing = false; }
    // the next one goes straight after an accepted one
    if (w.pushAt === 0 && (this.loaded.get(docId)?.session.outbox().length ?? 0) > 0 && this.connected()) this.run(this.pushNext(docId), 'push');
  }

  // ---------------------------------------------------------------- what the host sends

  private onMessage(peer: string, body: Uint8Array): void {
    if (this.closed || peer !== this.hostPeer()) return;
    const head = body.byteLength >= 2 ? body[1] : -1;
    try {
      if (head === Kind.entry) this.onEntry(body);
      else if (head === Kind.record) {
        const f = readFrame(body, Kind.record, this.d.limits.headerBytes);
        if (f && recordSchema.safeParse(f.header.record).success && this.records.has(f.header.record.docId)) this.takeRecord(f.header.record as DocumentRecord);
        else if (f) this.listDirty = true;
      } else if (head === Kind.changed) {
        const f = readFrame(body, Kind.changed, this.d.limits.headerBytes);
        if (f) this.workOf(f.header.docId).needSync = true;
      } else if (head === Kind.revoked) {
        const f = readFrame(body, Kind.revoked, this.d.limits.headerBytes);
        if (f) { this.revokeLocal(f.header.docId, 'Access to this document was taken away.'); this.listDirty = true; }
      } else if (head === Kind.aware) {
        const f = readFrame(body, Kind.aware, this.d.limits.headerBytes);
        if (f && f.header.from && this.records.has(f.header.docId) && f.payload.byteLength <= this.d.limits.awareBytes) {
          let m = this.awareness.get(f.header.docId);
          if (!m) this.awareness.set(f.header.docId, (m = new Map()));
          m.set(f.header.from, { bytes: f.payload.slice(), at: this.d.now() });
          while (m.size > 64) m.delete(m.keys().next().value!);
        }
      }
    } catch (error) {
      this.d.say(`A documents message could not be applied: ${(error as Error)?.name ?? 'error'}`);
    }
  }

  /** A live accepted entry: applied at once when it follows on from the cursor, otherwise the document catches up. */
  private onEntry(body: Uint8Array): void {
    const f = readFrame(body, Kind.entry, this.d.limits.headerBytes);
    if (!f) return;
    const { docId, epoch, seq, author, id } = f.header;
    const rec = this.records.get(docId);
    if (!rec) { this.listDirty = true; return; }
    const w = this.workOf(docId), s = this.loaded.get(docId)?.session;
    if (!s || epoch !== s.epoch || w.syncing || seq !== s.cursor + 1) { w.needSync = true; return; }
    const results = s.applySync({ status: 'ok', epoch, snapshot: null, snapshotSeq: null, entries: [{ seq, author: author as DocActor, id, update: f.payload.slice() }], lastSeq: seq, more: false });
    if (s.cursor < seq || results.some((x) => x.status === 'rejected' || x.status === 'refused' || x.status === 'held')) w.needSync = true;
    this.counters.liveApplied++;
    this.tell({ kind: 'text', docId });
  }

  // ---------------------------------------------------------------- cursors and selections, comments

  setAwareness(docId: DocumentId, bytes: Uint8Array): void {
    const lane = this.lane, host = this.hostPeer();
    if (!lane || !host || !this.records.has(docId) || bytes.byteLength > this.d.limits.awareBytes) return;
    lane.send(host, encodeFrame(Kind.aware, { docId }, bytes)).catch(() => undefined);
  }

  awarenessOf(docId: DocumentId): Array<{ deviceId: string; bytes: Uint8Array }> {
    const now = this.d.now(), m = this.awareness.get(docId);
    return m ? [...m.entries()].filter(([, a]) => now - a.at < 30_000).map(([deviceId, a]) => ({ deviceId, bytes: a.bytes })) : [];
  }

  async threads(docId: DocumentId): Promise<{ threads: unknown[]; suggestions: unknown[] } | null> {
    if (!this.records.has(docId)) return null;
    const got = await this.request(Kind.threads, { docId });
    if (!got || !got.reply.ok || !('threads' in got.reply)) return null;
    return { threads: got.reply.threads, suggestions: got.reply.suggestions };
  }

  /** Brings a document up to date before it is read (the bridge's `current`), when the host is reachable. */
  async fresh(docId: DocumentId): Promise<void> {
    this.want(docId);
    if (this.connected()) await this.syncDoc(docId);
  }

  override close(): void {
    for (const u of this.unbind.splice(0)) u();
    this.lane = null;
    super.close();
  }
}
