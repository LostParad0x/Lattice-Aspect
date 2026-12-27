import type { DeviceId, PersonId } from '../../../shared/collab/ids.js';
import type { DocActor, DocumentId, DocumentRecord } from '../../../shared/collab/documents.js';
import type { ProjectState } from '../../../shared/collab/records.js';
import type { SharedDocEntry } from '../../../shared/collab/doc-commands.js';
import type { DocsLane } from '../binding/mux.js';
import { documentsOf } from '../core/commands-documents.js';
import { hostingExt } from '../core/commands-hosting.js';
import { own } from '../core/maps.js';
import { assignClientId, createDocumentRecord, deleteDocument, nextEpochRecord, renameDocument, restoreDocument, setCheckpoint, setFormat } from '../docs/record.js';
import { DocumentSession, type DocumentAccess, type DocumentStrike, type SessionOptions } from '../docs/session.js';
import type { HostSession } from '../session/host.js';
import { mayDo, mayRead, mayWrite } from './access.js';
import { ProjectDocuments, collectApplied, type DocsDeps } from './project-docs.js';
import { Kind, PartCache, decodeFrame, encodeFrame, partReply, partRoom, readFrame, refuseFrame, replyFrame, HEADERS, type DocSummary } from './wire.js';

/**
 * The host's side of a project's documents (package 4C). The host is the authority for every document of the project
 * it hosts: a member's update arrives on the `docs` channel wrapped with the device the transport authenticated; the
 * host finds that device's person from its own session (a peer that has not presented a member's delegation is nobody),
 * checks membership, scope and edit right for that document now, runs the document layer's own checks (the author's
 * client ids, nothing parked, bounds), accepts it into the document's update log with the next document sequence, and
 * sends it to every connected member who may read that document's scope, and to no one else. A member who may not read
 * a document's scope never receives an update, a record, a name, a size or a timing signal for it: every answer about a
 * document they cannot see is the same as about one that does not exist, and nothing is sent to them when it changes.
 *
 * Records come from the project log (the document command types keep `ProjectState.ext.documents`); the host derives
 * the document layer's full record from them with the layer's own pure functions and adds the client ids it gives out.
 * When a member who holds client ids in a document's epoch loses the right to edit it, the epoch rotates: a fresh
 * document from the current text, no client id carried over, so nothing they send later enters the new epoch.
 */

interface Rate { since: number; count: number; bytes: number }

export class HostDocuments extends ProjectDocuments {
  readonly role = 'host' as const;
  private readonly hostSession: () => HostSession | null;
  private lastHead = -1;
  private readonly persons = new Map<string, { personId: PersonId | null; at: number }>();
  private readonly parts: PartCache;
  private readonly rates = new Map<PersonId, Rate>();
  private readonly refusals = new Map<string, number[]>();
  /** Per document, the peers that were told about it: told again when it changes, and told it is gone when they lose it. */
  private readonly readers = new Map<DocumentId, Set<string>>();
  private readonly aware = new Map<string, number[]>();
  private readonly awareness = new Map<DocumentId, Map<string, { bytes: Uint8Array; at: number }>>();
  private unbind: Array<() => void> = [];
  private lane: DocsLane | null = null;
  private compactedAt = 0;
  readonly counters = { accepted: 0, refused: 0, rateLimited: 0, disconnected: 0, rotations: 0, sentEntries: 0 };

  constructor(d: DocsDeps, host: () => HostSession | null) {
    super(d);
    this.hostSession = host;
    this.parts = new PartCache({ perPeer: d.limits.partCachePerPeer, all: d.limits.partCacheTotal, ttlMs: d.limits.partTtlMs, now: d.now });
    this.reconcile();
  }

  private state(): Readonly<ProjectState> | null { return this.hostSession()?.state ?? null; }

  /**
   * Package 7C: a planned move's final-acceptance barrier holds (the owner's `hosting.move.begin` is in the log), or this
   * device's log already names another host: no document change is accepted here and no client id handed out. Members'
   * changes are refused for now (`moving`) and stay pending on their devices, which send them to the new host.
   */
  frozen(): boolean {
    const s = this.state();
    return !!s && (!!hostingExt(s).move || s.authority.hostDeviceId !== this.d.local.deviceId);
  }

  /** Takes up the project's `docs` channel (again after the host session restarted with a new transport). */
  bindLane(lane: DocsLane | null): void {
    for (const u of this.unbind.splice(0)) u();
    this.lane = lane;
    if (!lane) return;
    this.unbind.push(lane.onRequest((peer, _id, body) => this.onRequest(peer, body)));
    this.unbind.push(lane.onMessage((peer, body) => this.onMessage(peer, body)));
  }

  protected access(): DocumentAccess {
    return {
      canRead: (r, doc) => { const s = this.state(); return !!s && mayRead(s, r.personId, r.deviceId, doc.scopeId, this.d.now()); },
      canWrite: (a, doc) => { const s = this.state(); return !!s && mayWrite(s, a, doc.scopeId, this.d.now()); },
    };
  }

  protected sequenceFor(docId: DocumentId): () => number {
    return () => this.d.store.docEntries.lastSeq(docId) + 1;
  }

  /** The first epoch starts from empty text: its starting state is written as the epoch's first snapshot. */
  protected startSession(opts: SessionOptions): DocumentSession | null {
    if (opts.record.genesis.length !== 0) return null;
    return DocumentSession.create({ ...opts, text: '', seq: this.d.store.docEntries.lastSeq(opts.record.docId) });
  }

  rights(docId: DocumentId, actor: DocActor): { read: boolean; write: boolean; discuss: boolean; suggest: boolean } {
    const s = this.state(), r = this.records.get(docId), now = this.d.now();
    if (!s || !r) return { read: false, write: false, discuss: false, suggest: false };
    const read = mayRead(s, actor.personId, actor.deviceId, r.scopeId, now);
    return { read, write: read && r.state === 'live' && mayWrite(s, actor, r.scopeId, now), discuss: read && mayDo(s, actor, r.scopeId, 'discuss', now), suggest: read && mayDo(s, actor, r.scopeId, 'suggest', now) };
  }

  /** On the host the client id is given here: this device's own actors (its person, its agents) for its own writers. */
  async ensureClient(actor: DocActor, docId: DocumentId, kind: 'w' | 'page'): Promise<boolean> {
    if (actor.deviceId !== this.d.local.deviceId) return false;
    return this.assign(docId, actor, this.writer(kind)) === 'ok';
  }

  private assign(docId: DocumentId, actor: DocActor, writer: string): 'ok' | 'forbidden' | 'limit' | 'unknown' {
    const rec = this.records.get(docId), s = this.state();
    if (!rec || !s) return 'unknown';
    if (rec.state !== 'live' || !mayWrite(s, actor, rec.scopeId, this.d.now())) return 'forbidden';
    if (rec.clients.length >= this.d.limits.assignmentsPerEpoch && !rec.clients.some((c) => c.writer === writer && c.actor.personId === actor.personId && c.actor.deviceId === actor.deviceId && (c.actor.agent?.localAgentId ?? null) === (actor.agent?.localAgentId ?? null))) return 'limit';
    const { record: next } = assignClientId(rec, actor, writer, (n) => this.d.random(n), this.d.store.docEntries.lastSeq(docId));
    if (next !== rec) {
      this.saveRecord(next);
      this.recordChanged(rec, next);
      this.sendRecord(next);
    }
    return 'ok';
  }

  submit(type: string, payload: unknown): { commandKey: string; durability: string; code: string | null } {
    const host = this.hostSession();
    if (!host) throw new Error('The project is not open.');
    const r = host.submitLocal(type, payload);
    if (r.kind === 'refused') return { commandKey: '', durability: 'rejected', code: r.refusal.code };
    // what the command decided is the document's record now, before anything else is asked of it
    this.reconcile(true);
    return { commandKey: r.outcome.commandKey, durability: r.outcome.status === 'accepted' ? 'accepted' : 'rejected', code: r.outcome.status === 'rejected' ? r.outcome.code : null };
  }

  /** What the project log says of each document, as the document layer's records; then whose access changed. */
  reconcile(force = false): void {
    const st = this.state();
    if (!st || this.closed) return;
    if (!force && st.head.seq === this.lastHead) return;
    this.lastHead = st.head.seq;
    for (const entry of Object.values(documentsOf(st)?.docs ?? {})) {
      try { this.follow(entry); } catch (error) { this.d.say(`A document's record could not follow the log: ${(error as Error).message}`); }
    }
    this.checkAccess(st);
  }

  private follow(entry: SharedDocEntry): void {
    const rec = this.records.get(entry.docId);
    if (!rec) {
      let made = createDocumentRecord({
        docId: entry.docId, path: entry.path, scopeId: entry.scopeId, branch: entry.branch,
        content: entry.versionedOnly ? { versionedOnly: entry.versionedOnly.reason, detail: entry.versionedOnly.detail } : { text: '', format: entry.format ?? { encoding: 'utf-8', newline: 'lf', finalNewline: true, indentation: { kind: 'none', width: null } } },
        contentHash: entry.versionedOnly?.contentHash ?? null,
      });
      if (entry.state === 'deleted' && entry.deleted) made = deleteDocument(made, entry.deleted.by, entry.deleted.seq);
      this.saveRecord(made);
      this.recordChanged(null, made);
      return;
    }
    let next = rec;
    if (entry.path !== next.path) next = renameDocument(next, entry.path);
    if (entry.scopeId !== next.scopeId) next = { ...next, scopeId: entry.scopeId, revision: next.revision + 1 };
    if (entry.state === 'deleted' && next.state !== 'deleted' && entry.deleted) next = deleteDocument(next, entry.deleted.by, entry.deleted.seq);
    if (entry.state !== 'deleted' && next.state === 'deleted') next = restoreDocument(next);
    if (entry.format && JSON.stringify(entry.format) !== JSON.stringify(next.format)) next = setFormat(next, entry.format);
    if (entry.checkpoint && entry.checkpoint.id !== next.checkpoint?.id) next = setCheckpoint(next, entry.checkpoint, next.contentHash);
    if (next === rec) return;
    const moved = next.scopeId !== rec.scopeId;
    this.saveRecord(next);
    this.recordChanged(rec, next);
    // a document that moved scope is told as gone to those who can no longer read it (checkAccess), and to the rest
    this.sendRecord(next);
    if (moved) this.lastHead = -1;
  }

  /**
   * After a change in the log: members who can no longer read a document are told it is gone and hear nothing more of
   * it; a document whose epoch holds client ids of an actor who may no longer edit it rotates to a fresh epoch.
   */
  private checkAccess(st: Readonly<ProjectState>): void {
    const now = this.d.now();
    for (const [docId, peers] of this.readers) {
      const rec = this.records.get(docId);
      for (const peer of [...peers]) {
        const person = this.personOf(peer);
        if (rec && person && mayRead(st, person, peer, rec.scopeId, now)) continue;
        peers.delete(peer);
        if (person || !rec) this.sendTo(peer, encodeFrame(Kind.revoked, { docId }));
      }
    }
    for (const rec of this.records.values()) {
      if (rec.state !== 'live' || rec.clients.length === 0) continue;
      if (rec.clients.some((c) => !mayWrite(st, c.actor, rec.scopeId, now))) this.rotate(rec.docId);
    }
  }

  /**
   * A fresh epoch from the current text (the document layer's rotation): the old epoch's final state is checkpointed and
   * recorded in the project log, the new record carries no client id, and members follow by joining the new epoch.
   */
  private rotate(docId: DocumentId): void {
    const s = this.session(docId);
    if (!s) return;
    const old = s.record, text = s.text(), seq = this.d.store.docEntries.lastSeq(docId) + 1;
    const cp = s.checkpoint({ author: this.localActor, seq: seq - 1 });
    const next = nextEpochRecord(old, cp.ref, text);
    s.rotate(next, text, seq);
    this.saveRecord(next);
    this.counters.rotations++;
    this.recordChanged(old, next);
    this.sendRecord(next);
    const host = this.hostSession();
    try { host?.submitLocal('doc.checkpoint', { docId, ref: cp.ref }); } catch { /* the checkpoint is in the record either way */ }
  }

  protected override onStrike(_docId: DocumentId, strike: DocumentStrike): void {
    // a peer whose updates made the document rebuild: struck in the multiplexer, and let go from the project past the bound
    const lane = this.lane;
    if (!lane || strike.actor.deviceId === this.d.local.deviceId) return;
    lane.strike(strike.actor.deviceId);
    if (strike.count >= this.d.limits.rebuild.perPerson) { this.counters.disconnected++; lane.disconnect(strike.actor.deviceId, 'docs-abuse'); }
  }

  tick(): void {
    if (this.closed) return;
    this.reconcile();
    this.unloadIdle();
    const open = new Set(this.lane?.peers() ?? []);
    for (const peers of this.readers.values()) for (const p of [...peers]) if (!open.has(p)) peers.delete(p);
    for (const p of [...this.persons.keys()]) if (!open.has(p)) this.persons.delete(p);
    // the cursor rate's records and the kept cursors go when they are stale, so neither grows with peers and documents
    const t = this.d.now();
    for (const [k, times] of [...this.aware]) if (!times.length || t - times[times.length - 1]! > 1000) this.aware.delete(k);
    for (const [docId, m] of [...this.awareness]) { for (const [dev, a] of [...m]) if (t - a.at > 30_000) m.delete(dev); if (!m.size) this.awareness.delete(docId); }
    // compaction keeps a document's log short; a host has no unsent work, so it is always allowed. Looked at every ten
    // seconds, not every tick: it costs a count per loaded document
    const now = this.d.now();
    if (now - this.compactedAt < 10_000) return;
    this.compactedAt = now;
    for (const [docId, l] of this.loaded) {
      try { if (this.d.store.docEntries.stats(docId, l.session.epoch).entries > 2000) l.session.compact(); } catch { /* tried again next time */ }
    }
  }

  // ---------------------------------------------------------------- members

  /** The person a connected device acts for, as the host's own session verified it; null for anyone else. */
  private personOf(peer: string): PersonId | null {
    const now = this.d.now(), cached = this.persons.get(peer);
    if (cached && now - cached.at < 1000) return cached.personId;
    let personId: PersonId | null = null;
    try {
      const p = this.hostSession()?.status().peers.find((x) => x.peer === peer);
      personId = p && p.personId && (p.phase === 'live' || p.phase === 'synchronising') ? p.personId : null;
    } catch { personId = null; }
    this.persons.set(peer, { personId, at: now });
    return personId;
  }

  /** Counts a refusal against a peer; one that keeps sending refused work is disconnected from the project. */
  private refused(peer: string): void {
    this.counters.refused++;
    const now = this.d.now(), list = (this.refusals.get(peer) ?? []).filter((at) => now - at < this.d.limits.refusalWindowMs);
    list.push(now);
    this.refusals.set(peer, list);
    if (list.length >= this.d.limits.refusalsToDisconnect && this.lane) {
      this.refusals.delete(peer);
      this.counters.disconnected++;
      this.lane.strike(peer);
      this.lane.disconnect(peer, 'docs-refused');
    }
  }

  /** Per author, within the window: updates and bytes. */
  private overRate(personId: PersonId, bytes: number): boolean {
    const now = this.d.now();
    let r = this.rates.get(personId);
    if (!r || now - r.since >= this.d.limits.rateWindowMs) { r = { since: now, count: 0, bytes: 0 }; this.rates.set(personId, r); }
    if (r.count + 1 > this.d.limits.updatesPerWindow || r.bytes + bytes > this.d.limits.updateBytesPerWindow) return true;
    r.count++;
    r.bytes += bytes;
    return false;
  }

  private canRead(peer: string, person: PersonId, rec: DocumentRecord): boolean {
    const st = this.state();
    return !!st && mayRead(st, person, peer, rec.scopeId, this.d.now());
  }

  private note(docId: DocumentId, peer: string): void {
    let set = this.readers.get(docId);
    if (!set) this.readers.set(docId, (set = new Set()));
    set.add(peer);
  }

  // ---------------------------------------------------------------- requests from members

  private reply(peer: string, header: unknown, payload?: Uint8Array): Uint8Array {
    const bytes = replyFrame(header, payload);
    const max = this.lane?.maxBody ?? 0;
    if (bytes.byteLength <= max) return bytes;
    // too large for one frame: kept here and fetched in parts by the member it is for
    const kept = bytes.byteLength <= this.d.limits.replyMaxBytes ? this.parts.keep(peer, bytes, partRoom(max)) : null;
    return kept ? replyFrame({ ok: true, parted: kept }) : refuseFrame('too-large', 'The answer is larger than this host sends.');
  }

  private onRequest(peer: string, body: Uint8Array): Uint8Array {
    if (this.closed) return refuseFrame('not-open');
    const d = decodeFrame(body, this.d.limits.headerBytes);
    if (!d.ok) { this.refused(peer); return refuseFrame('malformed'); }
    const person = this.personOf(peer);
    // a device that has not presented a member's delegation (a stranger at the door) learns nothing here
    if (!person) { this.refused(peer); return refuseFrame('not-member'); }
    const kind = d.frame.kind;
    if (!(kind in HEADERS) || kind === Kind.reply) { this.refused(peer); return refuseFrame('unexpected'); }
    try {
      switch (kind) {
        case Kind.list: return this.listFor(peer, person);
        case Kind.sync: return this.syncFor(peer, person, body);
        case Kind.assign: return this.assignFor(peer, person, body);
        case Kind.push: return this.pushFrom(peer, person, body);
        case Kind.threads: return this.threadsFor(peer, person, body);
        case Kind.part: return this.partFor(peer, body);
        default: this.refused(peer); return refuseFrame('unexpected');
      }
    } catch (error) {
      this.d.say(`A documents request failed: ${(error as Error)?.name ?? 'error'}`);
      return refuseFrame('failed');
    }
  }

  private listFor(peer: string, person: PersonId): Uint8Array {
    const st = this.state();
    if (!st) return refuseFrame('not-open');
    const docs: DocSummary[] = [];
    for (const rec of this.records.values()) {
      if (docs.length >= this.d.limits.listMax) break;
      if (!this.canRead(peer, person, rec)) continue;
      const actor = { personId: person, deviceId: peer };
      const rights = this.rights(rec.docId, actor);
      // the right to edit as such: the member combines it with the record's state as it changes (a restore arrives as a
      // record, before the next list)
      docs.push({ record: rec, writable: mayWrite(st, actor, rec.scopeId, this.d.now()), discuss: rights.discuss, suggest: rights.suggest });
      this.note(rec.docId, peer);
    }
    return this.reply(peer, { ok: true, docs });
  }

  private syncFor(peer: string, person: PersonId, body: Uint8Array): Uint8Array {
    const f = readFrame(body, Kind.sync, this.d.limits.headerBytes);
    if (!f) { this.refused(peer); return refuseFrame('malformed'); }
    const rec = this.records.get(f.header.docId);
    // a document they cannot read and one that does not exist get the same answer
    if (!rec || !this.canRead(peer, person, rec) || rec.state === 'versioned-only') return this.reply(peer, { ok: true, status: 'unavailable' });
    const s = this.session(rec.docId);
    if (!s) return this.reply(peer, { ok: true, status: 'unavailable' });
    this.note(rec.docId, peer);
    const r = s.missingFor({ personId: person, deviceId: peer }, { epoch: f.header.epoch, stateVector: f.payload, afterSeq: f.header.afterSeq, full: f.header.full }, this.d.limits.syncEntries);
    if (r.status !== 'ok') return this.reply(peer, r.status === 'epoch-changed' || r.status === 'behind' ? { ok: true, status: r.status, epoch: r.epoch } : { ok: true, status: r.status });
    const snapshot = r.snapshot ?? new Uint8Array(0);
    const parts = [snapshot, ...r.entries.map((e) => e.update)];
    const payload = new Uint8Array(parts.reduce((n, p) => n + p.byteLength, 0));
    let at = 0;
    for (const p of parts) { payload.set(p, at); at += p.byteLength; }
    return this.reply(peer, {
      ok: true, status: 'ok', epoch: r.epoch, snapshotSeq: r.snapshotSeq, snapshotLen: snapshot.byteLength, lastSeq: r.lastSeq, more: r.more,
      ...(r.record ? { record: r.record } : {}),
      entries: r.entries.map((e) => ({ seq: e.seq!, author: e.author, id: e.id, len: e.update.byteLength })),
    }, payload);
  }

  private assignFor(peer: string, person: PersonId, body: Uint8Array): Uint8Array {
    const f = readFrame(body, Kind.assign, this.d.limits.headerBytes);
    if (!f) { this.refused(peer); return refuseFrame('malformed'); }
    const rec = this.records.get(f.header.docId);
    if (!rec || !this.canRead(peer, person, rec)) { this.refused(peer); return refuseFrame('unavailable'); }
    // a device takes writers in its own name only, and an agent only of its own person on itself
    if (!f.header.writer.endsWith(`:${peer}`) || (f.header.agent && (f.header.agent.personId !== person || f.header.agent.deviceId !== peer))) { this.refused(peer); return refuseFrame('forbidden'); }
    if (f.header.epoch !== rec.epoch) return refuseFrame('stale-epoch');
    if (this.frozen()) return refuseFrame('moving', 'Hosting is moving to another device; ask the new host.');
    const actor: DocActor = { personId: person, deviceId: peer as DeviceId, ...(f.header.agent ? { agent: f.header.agent } : {}) };
    const done = this.assign(rec.docId, actor, f.header.writer);
    if (done !== 'ok') { this.refused(peer); return refuseFrame(done === 'unknown' ? 'unavailable' : done); }
    this.note(rec.docId, peer);
    return this.reply(peer, { ok: true, record: this.records.get(rec.docId)! });
  }

  private pushFrom(peer: string, person: PersonId, body: Uint8Array): Uint8Array {
    const f = readFrame(body, Kind.push, this.d.limits.headerBytes);
    if (!f) { this.refused(peer); return refuseFrame('malformed'); }
    const rec = this.records.get(f.header.docId);
    if (!rec || !this.canRead(peer, person, rec)) { this.refused(peer); return this.reply(peer, { ok: true, status: 'refused', code: 'unavailable', detail: 'There is no such document you can see.' }); }
    if (f.header.agent && (f.header.agent.personId !== person || f.header.agent.deviceId !== peer)) { this.refused(peer); return this.reply(peer, { ok: true, status: 'refused', code: 'forbidden', detail: 'An agent writes only for its own person on its own device.' }); }
    // package 7C: held back while hosting moves; not counted against the member (the change goes to the new host)
    if (this.frozen()) return this.reply(peer, { ok: true, status: 'refused', code: 'moving', detail: 'Hosting is moving to another device; this change waits and is sent to the new host.' });
    if (this.overRate(person, f.payload.byteLength)) {
      this.counters.rateLimited++;
      this.refused(peer);
      return this.reply(peer, { ok: true, status: 'refused', code: 'rate-limited', detail: 'Too many changes from this person just now; send again shortly.' });
    }
    const s = this.session(rec.docId);
    if (!s) return this.reply(peer, { ok: true, status: 'refused', code: 'not-live', detail: 'The document is not edited live.' });
    const actor: DocActor = { personId: person, deviceId: peer as DeviceId, ...(f.header.agent ? { agent: f.header.agent } : {}) };
    const r = s.receive({ actor, docId: rec.docId, epoch: f.header.epoch, update: f.payload });
    const applied = collectApplied([r]);
    if (applied.length) { this.counters.accepted += applied.length; this.fanout(rec.docId, s.epoch, applied); this.tell({ kind: 'text', docId: rec.docId }); }
    switch (r.status) {
      case 'applied': return this.reply(peer, { ok: true, status: 'applied', seq: r.entry?.seq ?? s.lastSeq });
      case 'duplicate': return this.reply(peer, { ok: true, status: 'duplicate', seq: r.acceptedSeq, containedAt: r.containedAt });
      case 'held': return this.reply(peer, { ok: true, status: 'held' });
      case 'rejected': this.refused(peer); return this.reply(peer, { ok: true, status: 'rejected', reason: r.reason, detail: r.detail.slice(0, 300) });
      case 'refused': if (r.code !== 'held-full') this.refused(peer); return this.reply(peer, { ok: true, status: 'refused', code: r.code, detail: r.detail.slice(0, 300) });
    }
  }

  private threadsFor(peer: string, person: PersonId, body: Uint8Array): Uint8Array {
    const f = readFrame(body, Kind.threads, this.d.limits.headerBytes);
    if (!f) { this.refused(peer); return refuseFrame('malformed'); }
    const rec = this.records.get(f.header.docId), st = this.state();
    if (!rec || !st || !this.canRead(peer, person, rec)) return refuseFrame('unavailable');
    const ext = documentsOf(st);
    return this.reply(peer, { ok: true, threads: Object.values(own(ext?.threads, rec.docId) ?? {}), suggestions: Object.values(own(ext?.suggestions, rec.docId) ?? {}) });
  }

  private partFor(peer: string, body: Uint8Array): Uint8Array {
    const f = readFrame(body, Kind.part, this.d.limits.headerBytes);
    if (!f) { this.refused(peer); return refuseFrame('malformed'); }
    const slice = this.parts.part(peer, f.header.token, f.header.index, partRoom(this.lane?.maxBody ?? 0));
    return slice ? partReply(f.header.index, slice) : refuseFrame('unknown-part');
  }

  // ---------------------------------------------------------------- what members are sent

  private sendTo(peer: string, frame: Uint8Array): void {
    const lane = this.lane;
    if (!lane) return;
    // a full queue or a closed connection: the member catches up by its own sync, so nothing waits here
    lane.send(peer, frame).catch(() => undefined);
  }

  /** Accepted entries go to every connected member who may read the document now, the author included (its acknowledgement). */
  private fanout(docId: DocumentId, epoch: number, applied: ReturnType<typeof collectApplied>): void {
    const lane = this.lane, rec = this.records.get(docId);
    if (!lane || !rec) return;
    const peers = lane.peers().flatMap((peer) => { const person = this.personOf(peer); return person && this.canRead(peer, person, rec) ? [peer] : []; });
    for (const e of applied) {
      if (e.seq === null) continue;
      const frame = encodeFrame(Kind.entry, { docId, epoch, seq: e.seq, author: e.author, id: e.id }, e.update);
      const send = frame.byteLength <= lane.maxBody ? frame : encodeFrame(Kind.changed, { docId });
      for (const peer of peers) { this.note(docId, peer); this.sendTo(peer, send); this.counters.sentEntries++; }
    }
  }

  /** A record that changed goes to members who may read the document now. */
  private sendRecord(rec: DocumentRecord): void {
    const lane = this.lane;
    if (!lane) return;
    const frame = encodeFrame(Kind.record, { record: rec });
    for (const peer of lane.peers()) {
      const person = this.personOf(peer);
      if (!person || !this.canRead(peer, person, rec)) continue;
      this.note(rec.docId, peer);
      this.sendTo(peer, frame.byteLength <= lane.maxBody ? frame : encodeFrame(Kind.changed, { docId: rec.docId }));
    }
  }

  protected afterLocal(docId: DocumentId, applied: ReturnType<typeof collectApplied>): void {
    const s = this.loaded.get(docId)?.session;
    if (s) this.fanout(docId, s.epoch, applied);
  }

  // ---------------------------------------------------------------- cursors and selections (ephemeral)

  private onMessage(peer: string, body: Uint8Array): void {
    if (this.closed) return;
    const f = readFrame(body, Kind.aware, this.d.limits.headerBytes);
    if (!f) { this.refused(peer); return; }
    const person = this.personOf(peer), rec = this.records.get(f.header.docId);
    if (!person || !rec || !this.canRead(peer, person, rec) || f.payload.byteLength > this.d.limits.awareBytes) return;
    const key = `${peer}|${rec.docId}`, now = this.d.now();
    const times = (this.aware.get(key) ?? []).filter((t) => now - t < 1000);
    // coalesced: past the rate the update is dropped; the next one carries the latest position anyway
    if (times.length >= this.d.limits.awarePerSecond) return;
    times.push(now);
    this.aware.set(key, times);
    this.keepAwareness(rec.docId, peer, f.payload);
    this.forwardAwareness(rec, peer, f.payload);
  }

  private keepAwareness(docId: DocumentId, device: string, bytes: Uint8Array): void {
    let m = this.awareness.get(docId);
    if (!m) this.awareness.set(docId, (m = new Map()));
    m.set(device, { bytes: bytes.slice(), at: this.d.now() });
    while (m.size > 64) m.delete(m.keys().next().value!);
  }

  private forwardAwareness(rec: DocumentRecord, from: string, bytes: Uint8Array): void {
    const lane = this.lane;
    if (!lane) return;
    const frame = encodeFrame(Kind.aware, { docId: rec.docId, from }, bytes);
    for (const peer of lane.peers()) {
      if (peer === from) continue;
      const person = this.personOf(peer);
      if (person && this.canRead(peer, person, rec)) this.sendTo(peer, frame);
    }
  }

  /** This device's own editor's cursor, kept for the page and sent to members who may read the document. */
  setAwareness(docId: DocumentId, bytes: Uint8Array): void {
    const rec = this.records.get(docId);
    if (!rec || bytes.byteLength > this.d.limits.awareBytes) return;
    this.keepAwareness(docId, this.d.local.deviceId, bytes);
    this.forwardAwareness(rec, this.d.local.deviceId, bytes);
  }

  /** Other devices' cursors in a document, at most 30 s old. */
  awarenessOf(docId: DocumentId): Array<{ deviceId: string; bytes: Uint8Array }> {
    const now = this.d.now(), m = this.awareness.get(docId);
    return m ? [...m.entries()].filter(([dev, a]) => dev !== this.d.local.deviceId && now - a.at < 30_000).map(([deviceId, a]) => ({ deviceId, bytes: a.bytes })) : [];
  }

  /** Comment threads and suggestions of a document, from the project log. */
  async threads(docId: DocumentId): Promise<{ threads: unknown[]; suggestions: unknown[] } | null> {
    const st = this.state(), rec = this.records.get(docId);
    if (!st || !rec || !this.rights(docId, this.localActor).read) return null;
    const ext = documentsOf(st);
    return { threads: Object.values(own(ext?.threads, docId) ?? {}), suggestions: Object.values(own(ext?.suggestions, docId) ?? {}) };
  }

  /** On the host a document is always as fresh as it gets. */
  async fresh(_docId: DocumentId): Promise<void> { /* nothing to fetch */ }

  override close(): void {
    for (const u of this.unbind.splice(0)) u();
    this.lane = null;
    super.close();
  }
}
