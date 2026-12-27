import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomUUID } from 'node:crypto';
import type { ManagedAction, ManagedEvent, ManagedState, PendingRequest } from '../../shared/unified.js';
import type { DispatchRecord } from '../../shared/orchestration.js';
import type { DurableWriter } from './store.js';
import { decodeEventFrame, encodedEventBytes, frameEvents, EVENT_COMPACT_BYTES, EVENT_FRAME_BYTES, EVENT_JOURNAL_BYTES, EVENT_RETAIN_BYTES, EVENT_RETAIN_COUNT } from './event-frames.js';
import { HistoryCapacity, referencedPayloads } from './history-capacity.js';
import { coded } from '../lib/http.js';
import { protectedBackupPayloads } from '../db/db-worker.js';

const hash = (text: string) => createHash('sha256').update(text).digest('hex');
type Payload = Pick<ManagedAction, 'text' | 'images' | 'contextManifest' | 'evidence'>;
type Projection = { payloadRef?: string } & ManagedAction;
type Compaction = { tail: ManagedEvent[]; promise: Promise<void>; cancelled: boolean };

/** Physical history storage owned by OrchestrationStore, never another dispatcher or command authority.
 * Immutable payloads commit before the small state projection. Event batches are their own fsynced journal;
 * state.nextSeq is only a cache, rebuilt from complete, checksummed batches. No partial batch is published.
 */
export class ManagedHistory {
  readonly dir: string;
  readonly eventsFile: string;
  events: ManagedEvent[] = [];
  nextSeq = 1;
  cursors: NonNullable<ManagedState['cursors']> = {};
  readonly recovery: string[] = [];
  private readonly cached = new WeakMap<object, { parts: unknown[]; ref: string }>();
  private readonly knownBlobs = new Set<string>();
  private bytes = 0;
  readonly capacity: HistoryCapacity;
  private compacting?: Compaction;
  private readonly compactions = new Set<Compaction>();
  private maintenanceStopped = false;
  private compactionError?: string;
  private readonly eventSizes = new WeakMap<ManagedEvent, number>();
  private retainedBytes = 0;
  private readonly encodedBatches = new WeakMap<ManagedEvent[], { nextSeq: number; baseSeq?: number; text: string; bytes: number }>();
  private collecting?: Set<string>;
  private readonly appendListeners = new Set<(events: readonly ManagedEvent[]) => void>();

  constructor(dir: string, private readonly write: DurableWriter, private readonly writeAsync: (file: string, text: string) => Promise<void> = async (file, text) => write(file, text), private readonly fault: (error: Error) => void = () => undefined) {
    this.dir = path.join(dir, 'managed-history'); this.eventsFile = path.join(this.dir, 'events.jsonl');
    this.capacity = new HistoryCapacity(this.dir);
  }
  /** Observation only: listeners cannot change or roll back a committed history batch. */
  onAppend(listener: (events: readonly ManagedEvent[]) => void): () => void {
    this.appendListeners.add(listener);
    return () => { this.appendListeners.delete(listener); };
  }
  assertCapacity(): void {
    this.capacity.assertAdmission();
  }
  private writeHistory(file: string, text: string): void {
    const bytes = Buffer.byteLength(text);
    this.capacity.assertWrite(file, bytes);
    this.write(file, text); this.capacity.record(file, bytes);
  }

  blob(value: unknown): string {
    const text = JSON.stringify(value), id = hash(text), file = path.join(this.dir, 'payloads', `${id}.json`);
    if (Buffer.byteLength(text) > 8_000_000) throw new Error('History payload exceeds the supported 8 MB serialized bound; it was not written.');
    this.collecting?.add(id);
    if (!this.knownBlobs.has(id)) {
      if (fs.existsSync(file)) { if (fs.statSync(file).size > 8_000_000) throw new Error('Managed history payload exceeds its bounded schema'); if (hash(fs.readFileSync(file, 'utf8')) !== id) throw new Error('Immutable history payload is corrupt; execution remains fenced.'); }
      else this.writeHistory(file, text);
      this.knownBlobs.add(id);
    }
    return id;
  }
  readBlob(id: string): any {
    try {
    if (!/^[a-f0-9]{64}$/.test(id)) throw new Error('Invalid managed history reference');
    const file = path.join(this.dir, 'payloads', `${id}.json`);
    if (!fs.existsSync(file)) throw new Error(`Required history payload ${id} is missing. Execution is fenced; recover the full matching data copy, including managed-history/payloads. Do not retry as a new command.`);
    if (fs.statSync(file).size > 8_000_000) throw new Error('Managed history payload exceeds its bounded schema');
    const text = fs.readFileSync(file, 'utf8');
    if (hash(text) !== id) throw new Error('Managed history payload hash mismatch');
    this.collecting?.add(id); this.knownBlobs.add(id); return JSON.parse(text);
    } catch (error) { this.fault(error as Error); throw error; }
  }
  projectDispatch(dispatch: DispatchRecord): DispatchRecord & { dispatchRef: string } {
    const refs = dispatch.refs, parts = [dispatch.text, refs?.files, refs?.baseline];
    let hit = this.cached.get(dispatch);
    if (!hit || hit.parts.some((p, i) => p !== parts[i])) { hit = { parts, ref: this.blob({ text: dispatch.text, files: refs?.files, baseline: refs?.baseline }) }; this.cached.set(dispatch, hit); }
    this.collecting?.add(hit.ref);
    const { text: _text, ...small } = dispatch;
    if (!refs) return { ...small, text: '', dispatchRef: hit.ref };
    const { files: _files, baseline: _baseline, ...smallRefs } = refs;
    return { ...small, text: '', refs: smallRefs, dispatchRef: hit.ref };
  }
  hydrateDispatch(dispatch: DispatchRecord & { dispatchRef?: string }): DispatchRecord {
    if (!dispatch.dispatchRef) return dispatch;
    const ref = dispatch.dispatchRef, payload = this.readBlob(ref);
    if (typeof payload.text !== 'string' || payload.files !== undefined && !Array.isArray(payload.files) || payload.baseline !== undefined && (!payload.baseline || !Array.isArray(payload.baseline.files))) throw new Error('Invalid dispatch evidence payload');
    dispatch.text = payload.text;
    if (dispatch.refs) { dispatch.refs.files = payload.files; dispatch.refs.baseline = payload.baseline; }
    delete dispatch.dispatchRef;
    this.cached.set(dispatch, { ref, parts: [dispatch.text, dispatch.refs?.files, dispatch.refs?.baseline] });
    return dispatch;
  }
  /** A 24-hour grace period plus all retained reference roots protects rollback and in-flight readers.
   * New blobs written during the asynchronous mark pass are pinned until the next pass. */
  async reclaim(roots: string[], liveProjection: unknown, now = Date.now()): Promise<{ removed: number; bytes: number }> {
    if (this.collecting) return { removed: 0, bytes: 0 };
    const added = this.collecting = new Set<string>();
    try {
      await this.capacity.start();
      const refs = await referencedPayloads(roots, liveProjection);
      let removed = 0, bytes = 0, examined = 0;
      let protectedIds: Set<string> | undefined;
      for (const [file, size] of this.capacity.entries()) {
        const match = /[\\/]payloads[\\/]([a-f0-9]{64})\.json$/.exec(file);
        if (!match || refs.has(match[1]!) || added.has(match[1]!)) continue;
        let stat = await fs.promises.lstat(file);
        if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1) throw new Error('Unexpected payload identity during reclamation');
        if (stat.mtimeMs <= now - 24 * 60 * 60_000 && !added.has(match[1]!)) {
          // Pay for a database scan only on the first eligible orphan. All backup
          // roots must be known before even one file can be removed.
          if (!protectedIds) {
            protectedIds = await protectedBackupPayloads(path.dirname(path.dirname(this.dir)));
            stat = await fs.promises.lstat(file);
            if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.mtimeMs > now - 24 * 60 * 60_000) continue;
          }
          if (protectedIds.has(match[1]!) || added.has(match[1]!)) continue;
          // No yield between the final pin check and unlink. Reads/writes on this store are serialized here.
          fs.unlinkSync(file); this.capacity.forget(file); this.knownBlobs.delete(match[1]!); removed++; bytes += size;
        }
        if (++examined % 32 === 0) await new Promise<void>(resolve => setImmediate(resolve));
      }
      return { removed, bytes };
    } finally { this.collecting = undefined; }
  }
  archiveRequests(requests: PendingRequest[]) {
    if (!requests.length) return;
    const file = path.join(this.dir, 'requests.jsonl');
    this.repairRequestTail(file);
    // A single trim can archive hundreds of requests. Immutable bounded pages avoid a
    // per-request file burst consuming capacity already reserved for a running turn.
    const rows: string[] = [];
    let page: PendingRequest[] = [], pageBytes = 32;
    const flush = () => { if (!page.length) return; const payloadRef = this.blob({ requests: page }); page.forEach((r, requestIndex) => rows.push(JSON.stringify({ id: r.id, sessionId: r.sessionId, actionId: r.actionId, payloadRef, requestIndex }))); page = []; pageBytes = 32; };
    for (const request of requests) { const bytes = Buffer.byteLength(JSON.stringify(request)) + 1; if (bytes > 2_000_000) throw new Error('A request exceeds the bounded archive record size; nothing was removed from active history.'); if (page.length >= 64 || pageBytes + bytes > 7_500_000) flush(); page.push(request); pageBytes += bytes; }
    flush(); const text = rows.join('\n') + '\n';
    const before = fs.existsSync(file) ? fs.statSync(file).size : 0;
    this.capacity.assertWrite(file, before + Buffer.byteLength(text));
    const fd = fs.openSync(file, 'a');
    try { fs.writeFileSync(fd, text); fs.fsyncSync(fd); this.capacity.record(file, before + Buffer.byteLength(text)); }
    catch (error) { try { fs.ftruncateSync(fd, before); fs.fsyncSync(fd); } catch { throw Object.assign(new Error('Request archive append and rollback both failed; preserve the full data folder before further writes.'), { essentialHistory: true }); } throw error; }
    finally { fs.closeSync(fd); }
  }
  private repairRequestTail(file: string) {
    if (!fs.existsSync(file)) return;
    const fd = fs.openSync(file, 'r+');
    try {
      const size = fs.fstatSync(fd).size; if (!size) return;
      const count = Math.min(size, 16_384), bytes = Buffer.alloc(count); fs.readSync(fd, bytes, 0, count, size - count);
      if (bytes.at(-1) === 10) return;
      const end = bytes.lastIndexOf(10) + 1;
      if (!end && size > count) throw new Error('Request archive tail exceeds the recovery bound; preserve the full copy before repair.');
      const partial = bytes.subarray(end), saved = `${file}.partial-${randomUUID()}`;
      // Preserve and fsync the evidence before truncation. These finite remnants count toward capacity.
      this.capacity.assertWrite(saved, partial.length);
      const backup = fs.openSync(saved, 'wx');
      try { fs.writeFileSync(backup, partial); fs.fsyncSync(backup); } finally { fs.closeSync(backup); }
      this.capacity.record(saved, partial.length);
      const validEnd = size - count + end; fs.ftruncateSync(fd, validEnd); fs.fsyncSync(fd); this.capacity.record(file, validEnd);
      this.recovery.push('An incomplete request archive tail was preserved separately; only complete records remain actionable as history.');
    } finally { fs.closeSync(fd); }
  }
  /** Byte-cursor archive paging keeps unknown receipts inspectable without restoring response authority. */
  requestHistory(sessionId: string, before?: number): { requests: PendingRequest[]; before: number; hasEarlier: boolean } {
    const file = path.join(this.dir, 'requests.jsonl');
    if (!fs.existsSync(file)) return { requests: [], before: 0, hasEarlier: false };
    this.repairRequestTail(file);
    const fd = fs.openSync(file, 'r');
    try {
      const size = fs.fstatSync(fd).size, end = before ?? size;
      if (!Number.isSafeInteger(end) || end < 0 || end > size) throw coded('Invalid archived request cursor.', 'BAD_REQUEST');
      if (end > 0) {
        const preceding = Buffer.alloc(1); fs.readSync(fd, preceding, 0, 1, end - 1);
        if (preceding[0] !== 10) {
          if (before === undefined) throw new Error('Archived request history has an incomplete tail. Preserve the full data copy for recovery.');
          throw coded('Request history cursor must identify a complete record boundary.', 'BAD_REQUEST');
        }
      }
      const start = Math.max(0, end - 512_000), bytes = Buffer.alloc(end - start); fs.readSync(fd, bytes, 0, bytes.length, start);
      let offset = start ? bytes.indexOf(10) + 1 : 0;
      if (start && !offset) return { requests: [], before: start, hasEarlier: true };
      const rows: Array<{ offset: number; id: string; payloadRef: string; requestIndex?: number }> = [];
      while (offset < bytes.length) {
        const next = bytes.indexOf(10, offset); if (next < 0) break;
        const entry = JSON.parse(bytes.subarray(offset, next).toString('utf8'));
        if (entry.sessionId === sessionId) rows.push({ offset: start + offset, id: entry.id, payloadRef: entry.payloadRef, requestIndex: entry.requestIndex });
        offset = next + 1;
      }
      let cursor = start ? start + bytes.indexOf(10) + 1 : 0;
      let payloadBytes = 0;
      const blobs = new Map<string, any>();
      const requests: PendingRequest[] = [];
      for (let i = rows.length - 1; i >= 0; i--) {
        const r = rows[i]!;
        if (requests.length >= 50) { cursor = rows[i + 1]!.offset; break; }
        if (!blobs.has(r.payloadRef)) blobs.set(r.payloadRef, this.readBlob(r.payloadRef));
        const payload = blobs.get(r.payloadRef);
        let value = (r.requestIndex === undefined ? payload.request : Number.isInteger(r.requestIndex) && r.requestIndex >= 0 && r.requestIndex < 64 ? payload.requests?.[r.requestIndex] : undefined) as PendingRequest | undefined;
        if (!value || value.id !== r.id || value.sessionId !== sessionId) throw new Error('Archived request identity mismatch');
        let size = Buffer.byteLength(JSON.stringify(value));
        if (size > 1_900_000) {
          const originalBytes = size;
          value = { ...value, title: value.title.slice(0, 2000), detail: value.detail.slice(0, 8000), ...(value.parts ? { parts: { ...(typeof value.parts.about === 'string' ? { about: value.parts.about.slice(0, 2000) } : {}), ...(typeof value.parts.command === 'string' ? { command: value.parts.command.slice(0, 8000) } : {}), ...(Array.isArray(value.parts.notes) ? { notes: value.parts.notes.slice(0, 12).map(n => String(n).slice(0, 400)) } : {}), ...(typeof value.parts.file === 'string' ? { file: value.parts.file.slice(0, 2000) } : {}), ...(Array.isArray(value.parts.changes) ? { changes: value.parts.changes.slice(0, 12).map(c => ({ old: String(c?.old ?? '').slice(0, 4000), new: String(c?.new ?? '').slice(0, 4000), ...(c?.all === true ? { all: true as const } : {}) })) } : {}), ...(typeof value.parts.content === 'string' ? { content: value.parts.content.slice(0, 8000) } : {}), ...(value.parts.cut === true || (value.parts.changes?.length ?? 0) > 12 || (value.parts.changes ?? []).some(c => String(c?.old ?? '').length > 4000 || String(c?.new ?? '').length > 4000) || (value.parts.content?.length ?? 0) > 8000 ? { cut: true as const } : {}) } } : {}), scope: value.scope.slice(0, 2000), receipt: value.receipt?.slice(0, 2000), questions: value.questions.slice(0, 32).map(q => ({ ...q, question: q.question.slice(0, 2000), options: q.options.slice(0, 32).map(o => o.slice(0, 200)) })), response: value.response ? { decision: value.response.decision } : undefined, historyProjection: { originalBytes } };
          size = Buffer.byteLength(JSON.stringify(value));
          if (size > 1_900_000) throw new Error('Archived request identity exceeds the supported schema.');
        }
        if (payloadBytes + size > 1_950_000) { cursor = rows[i + 1]!.offset; break; }
        requests.unshift(value); payloadBytes += size;
      }
      return { requests, before: cursor, hasEarlier: cursor > 0 };
    } catch (error) { if ((error as { code?: string }).code !== 'BAD_REQUEST') this.fault(error as Error); throw error; } finally { fs.closeSync(fd); }
  }
  async cleanAbandoned(now = Date.now()) {
    await this.capacity.start();
    for (const [file] of this.capacity.entries()) {
      const name = path.basename(file);
      if (!/^[a-f0-9]{64}\.json\.tmp-\d+-[a-f0-9]{8}$/.test(name) && !(name.startsWith('events.jsonl.compacting-') && !this.compacting && /^events\.jsonl\.compacting-[a-f0-9-]{36}$/.test(name))) continue;
      let stat: fs.Stats;
      try { stat = await fs.promises.lstat(file); } catch (error) { if ((error as NodeJS.ErrnoException).code === 'ENOENT') { this.capacity.forget(file); continue; } throw error; }
      if (!stat.isFile() || stat.isSymbolicLink() || stat.nlink > 1) throw new Error('Abandoned artifact has an unexpected identity; no cleanup performed.');
      if (stat.mtimeMs < now - 24 * 60 * 60_000) { fs.unlinkSync(file); this.capacity.forget(file); }
    }
  }
  private payload(action: ManagedAction): string {
    const parts = [action.text, action.images, action.contextManifest, action.evidence?.before, action.evidence?.after];
    const hit = this.cached.get(action);
    if (hit && hit.parts.every((p, i) => p === parts[i])) { this.collecting?.add(hit.ref); return hit.ref; }
    const value: Payload = { text: action.text, images: action.images, contextManifest: action.contextManifest, evidence: action.evidence };
    const ref = this.blob(value); this.cached.set(action, { parts, ref }); return ref;
  }
  project(state: ManagedState): ManagedState {
    const sessions = state.sessions.map(session => {
      if (!session.context) return session;
      const { context, ...small } = session;
      let hit = this.cached.get(context);
      if (!hit) { hit = { parts: [], ref: this.blob(context) }; this.cached.set(context, hit); }
      this.collecting?.add(hit.ref);
      return { ...small, contextRef: hit.ref };
    });
    const actions = state.actions.map(action => {
      const { text: _text, images: _images, contextManifest: _manifest, evidence: _evidence, ...small } = action;
      return { ...small, payloadRef: this.payload(action) };
    });
    return { ...state, sessions, actions, events: [], nextSeq: this.nextSeq, cursors: this.cursors };
  }
  hydrate(state: ManagedState): void {
    for (const session of state.sessions as Array<typeof state.sessions[number] & { contextRef?: string }>) if (session.contextRef) { const ref = session.contextRef; session.context = this.readBlob(ref); this.cached.set(session.context!, { parts: [], ref }); delete session.contextRef; }
    for (const action of state.actions as Projection[]) if (action.payloadRef) {
      const ref = action.payloadRef; Object.assign(action, this.readBlob(ref)); delete action.payloadRef;
      this.cached.set(action, { parts: [action.text, action.images, action.contextManifest, action.evidence?.before, action.evidence?.after], ref });
    }
    state.events = this.events; state.nextSeq = this.nextSeq; state.cursors = this.cursors;
  }
  private eventBytes(event: ManagedEvent) { let size = this.eventSizes.get(event); if (size === undefined) { size = encodedEventBytes(event) + 1; this.eventSizes.set(event, size); } return size; }
  private retain(events: ManagedEvent[]): void {
    this.events = [...this.events, ...events];
    for (const event of events) this.retainedBytes += this.eventBytes(event);
    for (const event of events) { const cursor = this.cursors[event.sessionId] ??= { last: 0, trimmedThrough: 0 }; cursor.last = event.seq; }
    let removed = 0;
    while (this.events.length - removed > EVENT_RETAIN_COUNT || this.retainedBytes > EVENT_RETAIN_BYTES) {
      const event = this.events[removed++]!; this.retainedBytes -= this.eventBytes(event); this.cursors[event.sessionId]!.trimmedThrough = event.seq;
    }
    if (removed) this.events = this.events.slice(removed);
  }
  load(): void {
    this.repairRequestTail(path.join(this.dir, 'requests.jsonl'));
    if (!fs.existsSync(this.eventsFile)) return;
    const fd = fs.openSync(this.eventsFile, 'r'), total = fs.fstatSync(fd).size;
    if (total > EVENT_JOURNAL_BYTES) { fs.closeSync(fd); throw new Error('Managed event journal exceeds its supported bound. Use the offline copy-recovery tool on a consistent data copy.'); }
    let pending = Buffer.alloc(0), position = 0, validEnd = 0;
    try {
      const chunk = Buffer.alloc(64 * 1024);
      while (position < total) {
        const size = fs.readSync(fd, chunk, 0, chunk.length, position); if (!size) break;
        position += size; pending = Buffer.concat([pending, chunk.subarray(0, size)]);
        for (let end; (end = pending.indexOf(10)) >= 0;) {
          const data = decodeEventFrame(pending.subarray(0, end));
          if (!Array.isArray(data.events) || data.events.length > 100 || !Number.isSafeInteger(data.nextSeq) || data.nextSeq < this.nextSeq) throw new Error('Invalid managed event journal sequence.');
          if (data.baseSeq !== undefined) {
            if (validEnd !== 0 || !Number.isSafeInteger(data.baseSeq) || data.baseSeq < 1 || data.baseSeq !== (data.events[0]?.seq ?? data.nextSeq)) throw new Error('Invalid compacted journal prefix');
            this.nextSeq = data.baseSeq;
          }
          for (const event of data.events) {
            if (!Number.isSafeInteger(event.seq) || event.seq !== this.nextSeq || event.seq >= data.nextSeq || typeof event.sessionId !== 'string' || typeof event.text !== 'string') throw new Error('Managed event order is invalid.');
            this.nextSeq = event.seq + 1;
          }
          if (data.nextSeq !== this.nextSeq) throw new Error('Managed event cursor is not contiguous.');
          this.retain(data.events); this.nextSeq = data.nextSeq;
          if (data.cursors) {
            for (const [id, value] of Object.entries(data.cursors) as Array<[string, { last: number; trimmedThrough: number }]>) {
              if (!Number.isSafeInteger(value.last) || !Number.isSafeInteger(value.trimmedThrough) || value.last >= this.nextSeq || value.trimmedThrough > value.last || value.trimmedThrough < 0) throw new Error('Invalid managed session cursor');
              this.cursors[id] = value;
            }
          }
          validEnd += end + 1; pending = pending.subarray(end + 1);
        }
        if (pending.length >= EVENT_FRAME_BYTES) throw new Error('Managed event journal frame exceeds its byte limit. Use the offline copy-recovery tool on a consistent data copy.');
      }
    } finally { fs.closeSync(fd); }
    if (pending.length) {
      // Preserve the incomplete tail separately; it never authorizes a command or a replay.
      if (fs.readdirSync(this.dir).filter(name => /^events\.jsonl\.partial-\d+$/.test(name)).length >= 8) throw new Error('Eight incomplete journal tails are already retained. Copy recovery is required before another repair; no forensic tail was deleted.');
      const saved = `${this.eventsFile}.partial-${Date.now()}`;
      fs.writeFileSync(saved, pending, { flag: 'wx' });
      this.capacity.record(saved, pending.length);
      const repair = fs.openSync(this.eventsFile, 'r+');
      try { fs.ftruncateSync(repair, validEnd); fs.fsyncSync(repair); } finally { fs.closeSync(repair); }
      this.recovery.push('An incomplete event batch was preserved separately; replay kept only complete checksummed batches.');
    }
    this.bytes = validEnd;
  }
  startMaintenance() {
    void this.capacity.start();
    if (this.shouldCompact()) void this.compactIncrementally().catch(error => { this.compactionError = (error as Error).message; });
  }
  /** At least 24 MB must be reclaimable. A retained window can never drive an append-by-append rewrite treadmill. */
  private shouldCompact() { return this.bytes >= EVENT_COMPACT_BYTES && this.bytes - this.retainedBytes >= 24_000_000; }
  /** Live writers yield at pressure. Offline callers retain the bounded synchronous barrier. */
  private encodeBatch(events: ManagedEvent[], nextSeq: number) {
    const baseSeq = this.bytes === 0 && events[0]?.seq !== 1 ? events[0]?.seq : undefined;
    const cached = this.encodedBatches.get(events);
    if (cached && cached.nextSeq === nextSeq && cached.baseSeq === baseSeq) return cached;
    const text = [...frameEvents(events, nextSeq, undefined, baseSeq)].join('');
    const value = { nextSeq, baseSeq, text, bytes: Buffer.byteLength(text) };
    this.encodedBatches.set(events, value); return value;
  }
  prepareAppend(events: ManagedEvent[], nextSeq: number): Promise<void> | undefined {
    const { bytes } = this.encodeBatch(events, nextSeq);
    if (this.bytes + bytes <= EVENT_JOURNAL_BYTES) return;
    return (async () => {
      if (this.maintenanceStopped) throw new Error('History maintenance is stopped; no new event batch was appended.');
      await this.compactIncrementally();
      if (this.bytes + bytes > EVENT_JOURNAL_BYTES) await this.compactIncrementally();
      if (this.bytes + bytes > EVENT_JOURNAL_BYTES) throw new Error('The retained history and admitted batch exceed the finite journal capacity. No event batch was acknowledged.');
    })();
  }
  append(events: ManagedEvent[], nextSeq: number): void {
    if (!events.length) return;
    if (events.length > 100) throw new Error('Event append exceeds the batch bound.');
    const initial = this.bytes === 0 && this.nextSeq === 1 ? events[0]!.seq : this.nextSeq;
    if (events.some((e, i) => e.seq !== initial + i) || nextSeq !== initial + events.length) throw new Error('Managed append sequence is not contiguous');
    const { text } = this.encodeBatch(events, nextSeq);
    if (this.bytes + Buffer.byteLength(text) > EVENT_JOURNAL_BYTES) {
      // Rare synchronous pressure barrier: at most the retained 48 MB window is rewritten, never an
      // unbounded journal. The background generation is cancelled before replacement. No event is lost.
      if (this.compacting) { this.compacting.cancelled = true; this.compacting = undefined; }
      this.compact();
      if (this.bytes + Buffer.byteLength(text) > EVENT_JOURNAL_BYTES) throw new Error(`Journal cannot fit an admitted batch after compaction: ${this.compactionError ?? 'copy recovery required'}`);
    }
    fs.mkdirSync(this.dir, { recursive: true });
    let fd: number;
    try { fd = fs.openSync(this.eventsFile, 'r+'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; fd = fs.openSync(this.eventsFile, 'wx+'); }
    const before = fs.fstatSync(fd).size, bytes = Buffer.from(text);
    try {
      for (let offset = 0; offset < bytes.length;) { const written = fs.writeSync(fd, bytes, offset, bytes.length - offset, before + offset); if (!written) throw new Error('Event journal write made no progress'); offset += written; }
      fs.fsyncSync(fd);
    }
    catch (error) {
      // The store fences this boot even if rollback succeeds: failed fsync is not a durable acknowledgement.
      try { fs.ftruncateSync(fd, before); fs.fsyncSync(fd); } catch { /* preserve for next-boot recovery */ }
      throw error;
    } finally { fs.closeSync(fd); }
    this.bytes += Buffer.byteLength(text); this.nextSeq = nextSeq;
    this.retain(events);
    for (const listener of this.appendListeners) { try { listener(events); } catch { /* Observation cannot undo an fsynced journal. */ } }
    this.compacting?.tail.push(...events);
    if (this.shouldCompact() && !this.compacting) void this.compactIncrementally().catch(error => { this.compactionError = (error as Error).message; });
  }
  /** Build a replacement in bounded batches, yielding between frames. Appends remain authoritative in the old file
   * until the final fsynced rename. Any appends during preparation are copied before replacement in sequence order.
   */
  compactIncrementally(): Promise<void> {
    if (this.maintenanceStopped) return Promise.resolve();
    if (this.compacting) return this.compacting.promise;
    const state = { tail: [] as ManagedEvent[], promise: undefined as unknown as Promise<void>, cancelled: false };
    this.compacting = state;
    const captured = this.events.slice(), nextSeq = this.nextSeq, cursors = structuredClone(this.cursors);
    const file = `${this.eventsFile}.compacting-${randomUUID()}`;
    state.promise = (async () => {
      let fd: number | undefined, bytes = 0;
      const write = (text: string) => {
        const buffer = Buffer.from(text);
        this.capacity.assertWrite(file, bytes + buffer.length);
        for (let at = 0; at < buffer.length;) { const n = fs.writeSync(fd!, buffer, at, buffer.length - at, bytes + at); if (!n) throw new Error('Compaction write made no progress'); at += n; }
        bytes += buffer.length;
        this.capacity.record(file, bytes);
      };
      try {
        fd = fs.openSync(file, 'wx');
        for (const frame of frameEvents(captured, nextSeq, cursors, captured[0]?.seq ?? nextSeq, 20)) {
          write(frame);
          await new Promise<void>(resolve => setImmediate(resolve));
          if (state.cancelled || this.compacting !== state) return;
        }
        while (state.tail.length) {
          const batch = state.tail.splice(0, 100); for (const frame of frameEvents(batch, batch.at(-1)!.seq + 1)) write(frame);
          // With no tail, finalization is synchronous with respect to appends: no sequence can be lost.
          if (state.tail.length) { await new Promise<void>(resolve => setImmediate(resolve)); if (state.cancelled || this.compacting !== state) return; }
        }
        if (state.cancelled || this.compacting !== state) return;
        // This commit boundary is synchronous. Appends and pressure maintenance cannot interleave
        // between the final generation check, fsync, rename and authoritative byte publication.
        fs.fsyncSync(fd); fs.closeSync(fd); fd = undefined;
        fs.renameSync(file, this.eventsFile); this.bytes = bytes; this.compactionError = undefined;
      } finally { if (fd !== undefined) fs.closeSync(fd); if (this.compacting === state) this.compacting = undefined; if (fs.existsSync(file)) fs.rmSync(file, { force: true }); this.capacity.forget(file); }
    })();
    this.compactions.add(state);
    void state.promise.then(() => this.compactions.delete(state), () => this.compactions.delete(state));
    return state.promise;
  }
  async stopMaintenance() {
    this.maintenanceStopped = true;
    for (const state of this.compactions) state.cancelled = true;
    this.compacting = undefined;
    await Promise.allSettled([...this.compactions].map(state => state.promise));
  }
  compact(): void {
    if (this.compacting) throw new Error('Incremental journal compaction is already running');
    const text = [...frameEvents(this.events, this.nextSeq, this.cursors, this.events[0]?.seq ?? this.nextSeq)].join(''), bytes = Buffer.byteLength(text);
    const file = `${this.eventsFile}.compacting-${randomUUID()}`;
    this.capacity.assertWrite(file, bytes);
    // As in incremental compaction, the old journal is authoritative until atomic replacement. Writing a new
    // temporary target avoids the generic snapshot writer's full-journal .bak copy on every pressure barrier.
    try { this.write(file, text); this.capacity.record(file, bytes); fs.renameSync(file, this.eventsFile); this.bytes = bytes; }
    finally { if (fs.existsSync(file)) fs.rmSync(file, { force: true }); this.capacity.forget(file); }
  }
  archive(action: ManagedAction): void {
    const file = path.join(this.dir, 'actions', `${hash(action.key)}.json`);
    const { text: _text, images: _images, contextManifest: _manifest, evidence: _evidence, ...small } = action;
    if (!fs.existsSync(file)) this.writeHistory(file, JSON.stringify({ ...small, payloadRef: this.payload(action) }));
    const index = path.join(this.dir, 'action-ids', `${hash(action.id)}.json`);
    if (!fs.existsSync(index)) this.writeHistory(index, JSON.stringify({ key: action.key }));
  }
  async archiveAsync(action: ManagedAction): Promise<void> {
    const file = path.join(this.dir, 'actions', `${hash(action.key)}.json`), index = path.join(this.dir, 'action-ids', `${hash(action.id)}.json`);
    const { text: _text, images: _images, contextManifest: _manifest, evidence: _evidence, ...small } = action;
    const ref = this.payload(action);
    for (const [target, value] of [[file, { ...small, payloadRef: ref }], [index, { key: action.key }]] as const) {
      if (fs.existsSync(target)) continue;
      const text = JSON.stringify(value), bytes = Buffer.byteLength(text); this.capacity.assertWrite(target, bytes);
      await this.writeAsync(target, text); this.capacity.record(target, bytes);
    }
  }
  action(key: string): ManagedAction | undefined {
    const file = path.join(this.dir, 'actions', `${hash(key)}.json`);
    if (!fs.existsSync(file)) return undefined;
    if (fs.statSync(file).size > 32_000) throw new Error('Archived action projection exceeds its bound');
    const value = JSON.parse(fs.readFileSync(file, 'utf8')) as Projection;
    if (value.key !== key || !value.payloadRef) throw new Error('Archived action identity mismatch');
    const payload = this.readBlob(value.payloadRef); delete value.payloadRef;
    return { ...value, ...payload };
  }
  actionById(id: string): ManagedAction | undefined {
    const file = path.join(this.dir, 'action-ids', `${hash(id)}.json`);
    if (!fs.existsSync(file)) return undefined;
    if (fs.statSync(file).size > 32_000) throw new Error('Archived action index exceeds its bound');
    const value = this.action(JSON.parse(fs.readFileSync(file, 'utf8')).key);
    if (value?.id !== id) throw new Error('Archived action id mismatch');
    return value;
  }
}
