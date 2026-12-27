import type { DeviceId } from '../../../shared/collab/ids.js';
import type { ProjectState } from '../../../shared/collab/records.js';
import { HOSTING_LIMITS, type BlobWant, type DocCoverage, type LaneReply, type LaneRequest, type MoveStep, type TransferPayload, type WireStoredOutcome } from '../../../shared/collab/hosting.js';
import { fromB64url, toB64url } from '../core/bytes.js';
import type { DocPage, ProjectContent } from './content.js';
import { hostingExt } from '../core/commands-hosting.js';
import { ProjectLog, type SubmitResult } from '../core/log.js';
import type { CollabLogStore } from '../core/store.js';
import { ask, refusedReply, type HostingLane } from './lane.js';
import { appendPairs, eventAt, pairsAfter, storeHead, takeOutcomes, type Head, type Pair } from './log-copy.js';
import type { DestinationMove, HostingRecord, SourceMove } from './store.js';

/**
 * "Move hosting" (package 7A; BRIEF.md 13.3) as a durable state machine on both ends. The log carries the two steps that
 * decide authority: the owner's `hosting.move.begin` (the final-acceptance barrier: from then on the host takes only
 * hosting commands, and editors' changes wait as pending) and the old host's `hosting.transfer` (its relinquishment and
 * fence, written with its outcome in one commit, after which this log refuses every command on this device, also after
 * a restart). The steps between are driven here and recorded in each side's hosting record:
 *
 *   source:       preflight → transferring → verified → fenced → accepted        (or cancelled, before the fence only)
 *   destination:  transferring → verified → accepted
 *
 * - preflight: the destination says whether it can take the project (identity, version, storage) and what it holds.
 * - transferring: every event after what it holds, with its stored outcome, then the outcomes of rejected commands (the
 *   deduplication state the events do not carry), then a verification: the destination opens its copy with the core's
 *   log (every link and every reduce checked), compares the head and takes the same deduplication floor.
 * - fenced: the source writes `hosting.transfer` naming the head the destination verified. If the head moved since (a
 *   hosting command during the barrier) it transfers again first. A move is cancelled only before this point.
 * - accepted: the destination appends the transfer event after the head it verified, which makes its own log name it
 *   the host, and only then opens as the host. The source keeps offering that event (and the destination keeps asking for
 *   it) until the destination says it holds it, across restarts on either side. Nothing ever goes back to the old host:
 *   from the fence on, its own log refuses everything, and the destination is the only device the log names.
 *
 * The work ledger (assignments, claims, runs, receipts) is project state in the log, so it crosses whole with the events;
 * running work stays with the device executing it (moving hosting hands no device another's credentials or tools).
 */

const FINISHED: ReadonlySet<MoveStep> = new Set(['accepted', 'announced', 'retired', 'cancelled', 'failed']);
const UNREACHABLE = new Set(['unreachable', 'not-connected', 'deadline', 'connection-lost', 'stopped', 'dial-failed']);

export interface RecordHolder {
  get(): HostingRecord;
  update(change: (r: HostingRecord) => void): void;
}

export interface SourceDeps {
  projectId: string;
  localDevice: DeviceId;
  store: CollabLogStore;
  lane: HostingLane;
  rec: RecordHolder;
  clock: () => number;
  /** The log's state as this device holds it now (the host's, or the retired device's own log). */
  state: () => Readonly<ProjectState> | null;
  /** Signs and runs a command as this device's person on the host's log; null once this device no longer hosts. */
  submit: ((type: string, payload: unknown) => SubmitResult) | null;
  /** The fence is written: the hosting layer stops serving as the host. */
  onFenced?: () => void;
  /** The destination holds the transfer event: this device is retired for good. */
  onAccepted?: () => void;
  /** Package 7C: the documents and contents a move carries besides the log (null where there are none, as in the simulator). */
  content?: ProjectContent | null;
}

/** One content on its way to the destination: its manifest, and where its transfer stands. */
interface BlobJob { want: BlobWant; chunkHashes: string[] | null; missing: number[] | null; done: boolean }

export class MoveSource {
  private inFlight = false;
  private nextAt = 0;
  private have: Head | null = null;
  private outcomesAfter: string | null = '';
  /** Package 7C: the document pages still to send (null: not worked out yet), and the contents still to send. */
  private docQueue: DocPage[] | null = null;
  private blobJobs: BlobJob[] | null = null;
  private sentDocs: DocCoverage[] = [];
  private sentBlobs: string[] = [];
  private redos = 0;
  private readonly d: SourceDeps;

  constructor(d: SourceDeps) { this.d = d; }

  setSubmit(submit: SourceDeps['submit']): void { this.d.submit = submit; }

  /** What `move-status` answers: where this side stands, and the fence event once it is written. */
  status(moveId: string): LaneReply {
    const rec = this.d.rec.get().source;
    if (!rec || rec.moveId !== moveId) return { t: 'move-state', step: 'unknown', commit: null };
    return { t: 'move-state', step: rec.step, commit: this.fencePair(moveId) };
  }

  /** The transfer event and its outcome, when this log ends in the fence for this move. */
  private fencePair(moveId: string): Pair | null {
    const head = storeHead(this.d.store);
    const e = eventAt(this.d.store, head.seq);
    if (!e || e.type !== 'hosting.transfer' || (e.payload as TransferPayload).moveId !== moveId) return null;
    return pairsAfter(this.d.store, head.seq - 1, 1).pairs[0] ?? null;
  }

  private set(change: Partial<SourceMove>): void {
    this.d.rec.update((r) => { if (r.source) Object.assign(r.source, change, { at: this.d.clock() }); });
  }

  /** One step at a time, from the tick. Never throws; what fails is a reason on the record and is tried again. */
  tick(): void {
    if (this.inFlight || this.d.clock() < this.nextAt) return;
    this.inFlight = true;
    this.nextAt = this.d.clock() + HOSTING_LIMITS.moveStepMs;
    void this.step().catch((error: unknown) => { this.set({ reason: `The move stopped on an error and will try again: ${(error as Error).message}`.slice(0, 300) }); })
      .finally(() => { this.inFlight = false; });
  }

  private async step(): Promise<void> {
    const state = this.d.state();
    if (!state) return;
    const a = state.authority, local = this.d.localDevice;
    let rec = this.d.rec.get().source;

    if (a.hostDeviceId !== local) {
      // the fence is written: offer the transfer event until the destination says it holds it
      if (!rec || FINISHED.has(rec.step)) return;
      const pair = this.fencePair(rec.moveId);
      if (!pair) return;
      if (rec.step !== 'fenced') this.set({ step: 'fenced', reason: null });
      // the destination may have reopened as the host (or either side restarted): reach it where the move named it
      if (this.d.lane.connect) await this.d.lane.connect(rec.to, rec.addrs).catch(() => undefined);
      const reply = await ask(this.d.lane, rec.to, { t: 'move-commit', projectId: this.d.projectId, moveId: rec.moveId, pair: pair as { event: Pair['event']; outcome: WireStoredOutcome | null } });
      if (reply.t === 'accepted') { this.set({ step: 'accepted', reason: null }); this.d.onAccepted?.(); }
      else if (reply.t === 'refused' && !UNREACHABLE.has(reply.code)) this.set({ reason: `The new host has not taken hosting yet: ${reply.detail}` });
      return;
    }

    const move = hostingExt(state).move;
    if (!move || move.from !== local) {
      if (rec && !FINISHED.has(rec.step) && rec.step !== 'fenced') this.set({ step: 'cancelled', reason: rec.reason ?? 'The move was cancelled.' });
      return;
    }
    if (!rec || rec.moveId !== move.moveId) {
      const fresh: SourceMove = { moveId: move.moveId, to: move.to, step: 'preflight', reason: null, at: this.d.clock(), addrs: [...move.addrs], verified: null };
      this.d.rec.update((r) => { r.source = fresh; });
      rec = fresh;
      this.have = null;
      this.outcomesAfter = '';
    }

    if (rec.step === 'preflight' || (rec.step === 'transferring' && !this.have)) {
      this.docQueue = null;
      this.blobJobs = null;
      const content = this.d.content ? (await this.d.content.contents(state)).held : undefined;
      const reply = await ask(this.d.lane, move.to, { t: 'move-preflight', projectId: this.d.projectId, moveId: move.moveId, from: local, epoch: a.epoch, incarnationId: a.incarnationId, ...(content ? { content } : {}) });
      if (reply.t === 'refused') { this.set({ reason: UNREACHABLE.has(reply.code) ? 'Waiting for the destination to connect.' : reply.detail }); return; }
      if (reply.t !== 'preflight') return;
      if (!reply.ok) { this.cancel(move.moveId, `The destination cannot take the project: ${reply.reasons.join(' ')}`); return; }
      const now = this.d.state()!;
      if (reply.have.seq > now.head.seq || (reply.have.seq > 0 && eventAt(this.d.store, reply.have.seq)?.hash !== reply.have.hash)) {
        this.cancel(move.moveId, 'The destination\'s copy of the history differs from this host\'s, so it cannot take the project.');
        return;
      }
      this.have = reply.have;
      this.outcomesAfter = '';
      // where members will reach the new host: what it says now, or what the owner named when the move began
      this.set({ step: 'transferring', reason: null, addrs: reply.addrs.length ? [...reply.addrs] : [...move.addrs] });
      return;
    }

    if (rec.step === 'transferring') {
      const head = state.head;
      if (this.have!.seq < head.seq) {
        const page = pairsAfter(this.d.store, this.have!.seq);
        const reply = await ask(this.d.lane, move.to, { t: 'move-events', projectId: this.d.projectId, moveId: move.moveId, pairs: page.pairs as Array<{ event: Pair['event']; outcome: WireStoredOutcome | null }> });
        if (reply.t === 'taken') { this.have = reply.have; this.nextAt = 0; return; }
        this.have = null;
        if (reply.t === 'refused') this.set({ reason: UNREACHABLE.has(reply.code) ? 'Waiting for the destination to connect.' : reply.detail });
        return;
      }
      if (this.outcomesAfter !== null) {
        const list = this.d.store.listOutcomes?.(this.outcomesAfter, HOSTING_LIMITS.pageOutcomes) ?? [];
        const rejected = list.filter((o) => o.outcome.status === 'rejected');
        if (rejected.length) {
          const reply = await ask(this.d.lane, move.to, { t: 'move-outcomes', projectId: this.d.projectId, moveId: move.moveId, outcomes: rejected as unknown as WireStoredOutcome[] });
          if (reply.t !== 'taken') { this.have = null; if (reply.t === 'refused') this.set({ reason: reply.detail }); return; }
        }
        this.outcomesAfter = list.length < HOSTING_LIMITS.pageOutcomes ? null : list[list.length - 1]!.commandKey;
        this.nextAt = 0;
        return;
      }
      // package 7C: each document's accepted log and snapshot up to the barrier, then the contents the new host must hold
      if (this.d.content && (await this.contentStep(move.moveId, state))) return;
      const reply = await ask(this.d.lane, move.to, {
        t: 'move-verify', projectId: this.d.projectId, moveId: move.moveId, head: { seq: head.seq, hash: head.hash }, floor: this.d.store.floorSeq?.() ?? 0,
        ...(this.d.content ? { docs: this.sentDocs, blobs: this.sentBlobs } : {}),
      });
      if (reply.t === 'verified' && reply.ok) { this.set({ step: 'verified', reason: null, verified: { seq: head.seq, hash: head.hash } }); this.nextAt = 0; return; }
      // a document or file that changed or arrived short is sent again (a few times), anything else ends the move
      if (reply.t === 'verified' && /^A (document|file)/.test(reply.reason ?? '') && this.redos < 3) { this.redos++; this.have = null; this.set({ reason: reply.reason }); return; }
      if (reply.t === 'verified') { this.cancel(move.moveId, `The destination could not verify its copy: ${reply.reason ?? 'unknown reason'}`); return; }
      this.have = null;
      if (reply.t === 'refused') this.set({ reason: UNREACHABLE.has(reply.code) ? 'Waiting for the destination to connect.' : reply.detail });
      return;
    }

    if (rec.step === 'verified') {
      const head = state.head;
      // a hosting command during the barrier moved the head after the destination verified: it takes that first
      if (!rec.verified || rec.verified.seq !== head.seq || rec.verified.hash !== head.hash) { this.have = null; this.set({ step: 'transferring', verified: null }); return; }
      const payload: TransferPayload = { moveId: move.moveId, from: local, to: move.to, incarnationId: a.incarnationId, nextEpoch: a.epoch + 1, checkpoint: { seq: head.seq, hash: head.hash! }, addrs: [...(rec.addrs.length ? rec.addrs : move.addrs)] };
      const r = this.d.submit?.('hosting.transfer', payload);
      if (!r) return;
      if (r.kind === 'outcome' && r.outcome.status === 'accepted') { this.set({ step: 'fenced', reason: null }); this.d.onFenced?.(); this.nextAt = 0; return; }
      if (r.kind === 'outcome' && r.outcome.status === 'rejected' && r.outcome.code === 'revision-conflict') { this.have = null; this.set({ step: 'transferring', verified: null }); return; }
      const why = r.kind === 'outcome' ? (r.outcome.status === 'rejected' ? r.outcome.detail : 'unknown') : r.refusal.detail;
      this.cancel(move.moveId, `Hosting could not be handed over: ${why}`);
    }
  }

  /**
   * Package 7C: one request of the content phase, or false once there is nothing left to send. Documents: the destination
   * says what it holds of each, and gets the pages that bring it to this host's accepted log. Contents: it says which it
   * lacks and its free space (too little cancels the move with the reason), then each lacking one goes through its store's
   * chunked receipt (resumable: a restart asks again what is missing). Every step's work is idempotent on the destination.
   */
  private async contentStep(moveId: string, state: Readonly<ProjectState>): Promise<boolean> {
    const content = this.d.content!, to = this.d.rec.get().source!.to;
    const refused = (reply: LaneReply): true => {
      this.have = null;
      if (reply.t === 'refused') this.set({ reason: UNREACHABLE.has(reply.code) ? 'Waiting for the destination to connect.' : reply.detail });
      return true;
    };
    if (this.docQueue === null) {
      const docs = content.documents(state).filter((d) => d.coverage).map((d) => d.coverage!);
      const reply = await ask(this.d.lane, to, { t: 'move-docs', projectId: this.d.projectId, moveId, docs });
      if (reply.t !== 'docs-have') return refused(reply);
      const have = new Map(reply.docs.map((d) => [d.docId, d]));
      this.docQueue = docs.flatMap((d) => content.pagesFor(d.docId, have.get(d.docId) ?? null));
      this.sentDocs = docs;
      this.nextAt = 0;
      return true;
    }
    if (this.docQueue.length) {
      const page = this.docQueue[0]!;
      const reply = await ask(this.d.lane, to, { t: 'move-doc', projectId: this.d.projectId, moveId, ...page });
      if (reply.t !== 'taken') return refused(reply);
      this.docQueue.shift();
      this.nextAt = 0;
      return true;
    }
    if (this.blobJobs === null) {
      const held = (await content.contents(state)).held;
      const reply = await ask(this.d.lane, to, { t: 'move-blobs', projectId: this.d.projectId, moveId, blobs: held });
      if (reply.t !== 'blobs-have') return refused(reply);
      const lacking = new Set(reply.lacking);
      const jobs = held.filter((w) => lacking.has(w.hash)).map((want) => ({ want, chunkHashes: null, missing: null, done: false }));
      const need = jobs.reduce((n, j) => n + j.want.length, 0);
      if (need > reply.free) { this.cancel(moveId, `The destination needs ${Math.ceil((need - reply.free) / (1024 * 1024))} MB more free space to hold the project's files.`); return true; }
      this.blobJobs = jobs;
      this.sentBlobs = held.map((w) => w.hash);
      this.nextAt = 0;
      return true;
    }
    const job = this.blobJobs.find((j) => !j.done);
    if (!job) return false;
    const chunkSize = HOSTING_LIMITS.blobChunkBytes, base = { t: 'move-blob' as const, projectId: this.d.projectId, moveId, hash: job.want.hash, length: job.want.length, chunkSize, ref: job.want.ref };
    if (job.missing === null) {
      job.chunkHashes ??= await content.chunkHashes(job.want, chunkSize);
      const reply = await ask(this.d.lane, to, { ...base, op: 'begin', chunkHashes: job.chunkHashes });
      if (reply.t !== 'blob-state') return refused(reply);
      if (reply.state === 'committed') { job.done = true; this.nextAt = 0; return true; }
      if (reply.state !== 'receiving') { job.missing = null; this.set({ reason: `A file could not be copied (${reply.state}); trying again.` }); return true; }
      job.missing = reply.missing;
      this.nextAt = 0;
      return true;
    }
    if (job.missing.length === 0) {
      const reply = await ask(this.d.lane, to, { ...base, op: 'finish' });
      if (reply.t !== 'blob-state') return refused(reply);
      if (reply.state === 'committed') job.done = true;
      else job.missing = null;
      this.nextAt = 0;
      return true;
    }
    const index = job.missing[0]!;
    const data = await content.readChunk(job.want, chunkSize, index);
    const reply = await ask(this.d.lane, to, { ...base, op: 'chunk', index, data: toB64url(data) });
    if (reply.t !== 'blob-state') return refused(reply);
    // the store says what is still missing (at most 256 at a time): asked again with begin once that list runs out
    job.missing = reply.state === 'receiving' ? (reply.missing.length ? reply.missing : []) : null;
    if (reply.state === 'committed') job.done = true;
    this.nextAt = 0;
    return true;
  }

  private cancel(moveId: string, reason: string): void {
    this.set({ step: 'cancelled', reason: reason.slice(0, 300) });
    this.d.submit?.('hosting.move.cancel', { moveId, reason: reason.slice(0, 300) });
  }
}

export interface DestinationDeps {
  projectId: string;
  localDevice: DeviceId;
  store: CollabLogStore;
  lane: HostingLane;
  rec: RecordHolder;
  clock: () => number;
  app: string;
  /** The device this one follows as the project's host now (its replica's authority), or null. */
  expectedSource: () => DeviceId | null;
  /** Why this device cannot hold the project now (storage, say), or null. */
  readiness?: () => string | null;
  /** Where this device is reached, for the members to find it once it hosts. */
  addrs: () => string[];
  /** Where the source was last reached (the replica's host addresses), to dial it again after either side restarted. */
  sourceAddrs?: () => string[];
  /** The transfer event is in this device's own log: it opens as the host. */
  onAccepted: () => void;
  /** Package 7C: where this device keeps documents and files (null in the simulator). */
  content?: ProjectContent | null;
}

export class MoveDestination {
  private inFlight = false;
  private nextAt = 0;
  private readonly d: DestinationDeps;

  constructor(d: DestinationDeps) { this.d = d; }

  private set(change: Partial<DestinationMove>): void {
    this.d.rec.update((r) => { if (r.destination) Object.assign(r.destination, change, { at: this.d.clock() }); });
  }

  /** The source's requests for this move. Only from the device this one follows as host, and only for the move it started. */
  async handle(peer: DeviceId, req: LaneRequest): Promise<LaneReply> {
    if (req.projectId !== this.d.projectId) return refusedReply('unknown-project', 'This device holds no such project.');
    if (req.t === 'standby-pull' || req.t === 'superseded' || req.t === 'move-status') return refusedReply('unexpected', 'That request is not part of a move to this device.');
    const rec = this.d.rec.get().destination;
    const content = this.d.content ?? null;
    if (req.t === 'move-preflight') {
      if (this.d.expectedSource() !== peer) return refusedReply('not-host', 'This device takes a move only from the project\'s host.');
      const reasons: string[] = [];
      const ready = this.d.readiness?.();
      if (ready) reasons.push(ready);
      const have = storeHead(this.d.store);
      if (have.seq > 0 && eventAt(this.d.store, 1)?.projectId !== this.d.projectId) reasons.push('This device\'s copy belongs to another project.');
      // package 7C: the files the new host must hold: what this device lacks must fit in its free space
      if (req.content?.length) {
        if (!content) reasons.push('This device cannot hold the project\'s files.');
        else {
          const lacking = new Set(await content.lacking(req.content));
          const need = req.content.filter((w) => lacking.has(w.hash)).reduce((n, w) => n + w.length, 0), free = content.freeBytes();
          if (need > free) reasons.push(`This device needs ${Math.ceil((need - free) / (1024 * 1024))} MB more free space to hold the project's files.`);
        }
      }
      if (!rec || rec.moveId !== req.moveId) this.d.rec.update((r) => { r.destination = { moveId: req.moveId, from: peer, step: 'transferring', at: this.d.clock() }; });
      return { t: 'preflight', ok: reasons.length === 0, reasons, have, app: this.d.app.slice(0, 80), addrs: this.d.addrs().slice(0, 8) };
    }
    if (!rec || rec.moveId !== req.moveId || rec.from !== peer) return refusedReply('no-move', 'This device is not taking that move from that device.');
    if (req.t === 'move-events') {
      if (rec.step === 'accepted') return { t: 'taken', have: storeHead(this.d.store) };
      const result = appendPairs(this.d.store, storeHead(this.d.store), this.d.projectId, req.pairs as Pair[]);
      if (rec.step === 'verified' && result.ok && result.appended) this.set({ step: 'transferring' });
      return result.ok ? { t: 'taken', have: result.head } : refusedReply(result.code, result.detail);
    }
    if (req.t === 'move-outcomes') {
      takeOutcomes(this.d.store, req.outcomes);
      return { t: 'taken', have: storeHead(this.d.store) };
    }
    if (req.t === 'move-verify') {
      const have = storeHead(this.d.store);
      let log: ProjectLog;
      try { log = ProjectLog.open(this.d.store, { localDeviceId: this.d.localDevice }); } catch (error) { return { t: 'verified', ok: false, reason: `The copy could not be opened: ${(error as Error).message}`.slice(0, 300), have }; }
      if (log.readOnlyReason) return { t: 'verified', ok: false, reason: log.readOnlyReason.slice(0, 300), have };
      if (!log.state || log.state.head.seq !== req.head.seq || log.state.head.hash !== req.head.hash) return { t: 'verified', ok: false, reason: 'The copy does not end where the host\'s log does.', have };
      // package 7C: every document the source holds, exactly as it holds it, and every file it named
      if (req.docs?.length || req.blobs?.length) {
        if (!content) return { t: 'verified', ok: false, reason: 'This device cannot hold the project\'s documents and files.', have };
        for (const d of req.docs ?? []) {
          const mine = content.coverage(d.docId, d.epoch);
          if (!mine || mine.digest !== d.digest || mine.lastSeq !== d.lastSeq) return { t: 'verified', ok: false, reason: `A document's copy here does not match the host's (${d.docId.slice(-8)}).`, have };
        }
        if (!(await content.hasAll(req.blobs ?? []))) return { t: 'verified', ok: false, reason: 'A file the new host must hold is not here yet.', have };
      }
      if (req.floor > log.dedupFloorSeq) log.compact(req.floor);
      this.set({ step: 'verified' });
      return { t: 'verified', ok: true, reason: null, have };
    }
    if (req.t === 'move-docs') {
      if (!content) return refusedReply('no-content', 'This device cannot hold the project\'s documents.');
      return { t: 'docs-have', docs: req.docs.map((d) => content.coverage(d.docId, d.epoch)).filter((c): c is DocCoverage => !!c) };
    }
    if (req.t === 'move-doc') {
      if (!content) return refusedReply('no-content', 'This device cannot hold the project\'s documents.');
      const r = content.takePage(req as DocPage);
      if (r.ok && rec.step === 'verified') this.set({ step: 'transferring' });
      return r.ok ? { t: 'taken', have: storeHead(this.d.store) } : refusedReply('document-refused', r.detail);
    }
    if (req.t === 'move-blobs') {
      if (!content) return refusedReply('no-content', 'This device cannot hold the project\'s files.');
      return { t: 'blobs-have', lacking: await content.lacking(req.blobs), free: content.freeBytes() };
    }
    if (req.t === 'move-blob') {
      if (!content) return refusedReply('no-content', 'This device cannot hold the project\'s files.');
      const data = req.data !== undefined ? fromB64url(req.data) : undefined;
      if (req.data !== undefined && !data) return refusedReply('malformed', 'A chunk is not readable.');
      try {
        const s = await content.receive({ op: req.op, hash: req.hash, length: req.length, chunkSize: req.chunkSize, ...(req.chunkHashes ? { chunkHashes: req.chunkHashes } : {}), ...(req.index !== undefined ? { index: req.index } : {}), ...(data ? { data } : {}), ref: req.ref });
        return { t: 'blob-state', state: s.state, missing: s.missing.slice(0, 256), verified: s.verifiedChunks };
      } catch (error) {
        const code = (error as { code?: unknown }).code;
        return refusedReply(typeof code === 'string' ? code.slice(0, 48) : 'failed', `The file could not be taken (${(error as Error).message}).`);
      }
    }
    if (req.t === 'move-commit') return this.commit(req.pair as Pair);
    return refusedReply('unexpected', 'That request is not part of a move.');
  }

  /** Appends the fence after the verified head; once this device's own log names it the host, it says so and opens as the host. */
  private commit(pair: Pair): LaneReply {
    const rec = this.d.rec.get().destination;
    if (!rec) return refusedReply('no-move', 'This device is not taking a move.');
    const head = storeHead(this.d.store);
    const p = pair.event.payload as TransferPayload;
    if (pair.event.type !== 'hosting.transfer' || p.moveId !== rec.moveId || p.to !== this.d.localDevice || p.from !== rec.from) return refusedReply('not-the-fence', 'That is not the transfer of this move to this device.');
    // already taken (this device may have hosted and appended since): the event at that place is the fence itself
    if (head.seq >= pair.event.seq && eventAt(this.d.store, pair.event.seq)?.hash === pair.event.hash) {
      if (rec.step !== 'accepted') { this.set({ step: 'accepted' }); this.d.onAccepted(); }
      return { t: 'accepted', have: head };
    }
    if (rec.step !== 'verified') return refusedReply('not-verified', 'This device has not verified its copy for this move yet.');
    const result = appendPairs(this.d.store, head, this.d.projectId, [pair]);
    if (!result.ok) return refusedReply(result.code, result.detail);
    let log: ProjectLog;
    try { log = ProjectLog.open(this.d.store, { localDeviceId: this.d.localDevice }); } catch (error) { return refusedReply('open-failed', (error as Error).message); }
    if (log.readOnlyReason || log.state?.authority.hostDeviceId !== this.d.localDevice) return refusedReply('not-host', log.readOnlyReason ?? 'The transfer did not make this device the host.');
    this.set({ step: 'accepted' });
    this.d.onAccepted();
    return { t: 'accepted', have: result.head };
  }

  /** After a restart on either side: the destination asks the source for the fence until it holds it. */
  tick(): void {
    const rec = this.d.rec.get().destination;
    if (!rec || rec.step !== 'verified' || this.inFlight || this.d.clock() < this.nextAt) return;
    this.inFlight = true;
    this.nextAt = this.d.clock() + HOSTING_LIMITS.pullIdleMs;
    // the source may have restarted and dropped the connection: reach it (a connection that exists is reused)
    const reach = this.d.lane.connect ? this.d.lane.connect(rec.from, this.d.sourceAddrs?.() ?? []).catch(() => undefined) : Promise.resolve();
    void reach.then(() => ask(this.d.lane, rec.from, { t: 'move-status', projectId: this.d.projectId, moveId: rec.moveId })).then((reply) => {
      this.inFlight = false;
      if (reply.t === 'move-state' && reply.commit) this.commit(reply.commit as Pair);
      else if (reply.t === 'move-state' && reply.step === 'cancelled') this.set({ step: 'cancelled' });
    }, () => { this.inFlight = false; });
  }
}
