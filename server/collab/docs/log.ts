import type { DocActor, DocumentId } from '../../../shared/collab/documents.js';
import { bytesHash } from './text.js';

/**
 * The update log a document session keeps through (ARCHITECTURE.md decision 2: document update logs live in the
 * project's store). The engine supplies the durable implementation; `MemoryUpdateLog` is the reference one the tests
 * use. A session writes nothing anywhere else, so what survives a restart is exactly what this interface kept.
 *
 * Invariants an implementation keeps:
 * - `append` is durable when it returns; entries keep their order.
 * - An entry is pending (`seq: null`) until `accept` gives it the project sequence the host assigned. Pending entries are
 *   this device's unsent work: they survive a restart and are sent again.
 * - `read` returns accepted entries of one epoch in sequence order; `pending` returns that epoch's pending entries in
 *   the order they were appended.
 * - `compact` stores the snapshot and drops accepted entries at or below its sequence in one step; pending entries are
 *   never dropped by it. It may be called again at the current snapshot's own sequence with a larger snapshot: a late
 *   acknowledgement of an entry below the compaction point is folded in that way, so a restart still finds it.
 * - On a replica, an accepted entry need not match one the host logged: an unsent update the host answered as already
 *   contained is kept as accepted at the sequence the host named, so two entries may share a sequence.
 */

export interface LoggedUpdate {
  localId: number;
  docId: DocumentId;
  epoch: number;
  author: DocActor;
  update: Uint8Array;
  /** SHA-256 of the update bytes: how a device recognises its own pending update when the host sends it back. */
  id: string;
  seq: number | null;
}

/** A document's whole state at a sequence: the epoch's starting text, or a compaction. */
export interface DocumentSnapshot {
  epoch: number;
  seq: number;
  update: Uint8Array;
}

export interface DocumentUpdateLog {
  append(entry: { docId: DocumentId; epoch: number; author: DocActor; update: Uint8Array; seq: number | null }): LoggedUpdate;
  accept(localId: number, seq: number): void;
  /** Removes a pending entry the host refused; the caller has already kept it as its author's draft. */
  discard(localId: number): void;
  /** Accepted entries after a sequence, in order, at most `limit` of them: an implementation reads only that page. */
  read(epoch: number, afterSeq: number, limit?: number): LoggedUpdate[];
  pending(epoch: number): LoggedUpdate[];
  /**
   * The entries (accepted or pending) whose update has this SHA-256, by index. Usually one; two authors can send the
   * same bytes (a deletion of the same range, which names no client of its own), and each is its own entry.
   */
  find(epoch: number, id: string): LoggedUpdate[];
  snapshot(epoch: number): DocumentSnapshot | null;
  saveSnapshot(snapshot: DocumentSnapshot): void;
  compact(snapshot: DocumentSnapshot): void;
  /**
   * The durable sync cursor of an epoch: every accepted update at or below it has been applied here. It moves only past
   * updates applied in sequence order, so an update still waiting for what it builds on is asked for again after a
   * restart rather than skipped.
   */
  cursor(epoch: number): number;
  setCursor(epoch: number, seq: number): void;
}

/**
 * The in-memory log: the reference implementation of the invariants above, indexed the way a store would be (by local
 * id, by update id, and accepted entries by sequence), so a lookup or a page never scans the whole log.
 */
export class MemoryUpdateLog implements DocumentUpdateLog {
  private byLocal = new Map<number, LoggedUpdate>();
  private byId = new Map<string, LoggedUpdate[]>();
  /** Accepted entries of each epoch, sorted by sequence. */
  private accepted = new Map<number, LoggedUpdate[]>();
  /** Pending entries of each epoch by local id, in the order they were appended (local ids only grow). */
  private pendingOf = new Map<number, Map<number, LoggedUpdate>>();
  private snapshots = new Map<number, DocumentSnapshot>();
  private cursors = new Map<number, number>();
  private nextId = 1;

  private acceptedOf(epoch: number): LoggedUpdate[] {
    let list = this.accepted.get(epoch);
    if (!list) { list = []; this.accepted.set(epoch, list); }
    return list;
  }

  /** The first index in a sorted list whose sequence is above `seq`. */
  private static after(list: LoggedUpdate[], seq: number): number {
    let lo = 0, hi = list.length;
    while (lo < hi) { const mid = (lo + hi) >>> 1; if (list[mid]!.seq! <= seq) lo = mid + 1; else hi = mid; }
    return lo;
  }

  private insertAccepted(e: LoggedUpdate): void {
    const list = this.acceptedOf(e.epoch);
    list.splice(MemoryUpdateLog.after(list, e.seq!), 0, e);
  }

  cursor(epoch: number): number {
    return this.cursors.get(epoch) ?? this.snapshots.get(epoch)?.seq ?? 0;
  }

  setCursor(epoch: number, seq: number): void {
    this.cursors.set(epoch, seq);
  }

  append(entry: { docId: DocumentId; epoch: number; author: DocActor; update: Uint8Array; seq: number | null }): LoggedUpdate {
    const logged: LoggedUpdate = { ...entry, update: entry.update.slice(), id: bytesHash(entry.update), localId: this.nextId++ };
    this.byLocal.set(logged.localId, logged);
    const same = this.byId.get(`${logged.epoch}:${logged.id}`);
    if (same) same.push(logged); else this.byId.set(`${logged.epoch}:${logged.id}`, [logged]);
    if (logged.seq !== null) this.insertAccepted(logged);
    else {
      let pending = this.pendingOf.get(logged.epoch);
      if (!pending) { pending = new Map(); this.pendingOf.set(logged.epoch, pending); }
      pending.set(logged.localId, logged);
    }
    return { ...logged };
  }

  accept(localId: number, seq: number): void {
    const e = this.byLocal.get(localId);
    if (!e) throw new Error('no such log entry');
    if (e.seq !== null && e.seq !== seq) throw new Error('the entry was already accepted at another sequence');
    if (e.seq === null) { e.seq = seq; this.pendingOf.get(e.epoch)?.delete(e.localId); this.insertAccepted(e); }
  }

  discard(localId: number): void {
    const e = this.byLocal.get(localId);
    if (!e || e.seq !== null) throw new Error('only a pending entry can be discarded');
    this.drop(e);
  }

  private drop(e: LoggedUpdate): void {
    this.byLocal.delete(e.localId);
    if (e.seq === null) this.pendingOf.get(e.epoch)?.delete(e.localId);
    const key = `${e.epoch}:${e.id}`, rest = (this.byId.get(key) ?? []).filter((x) => x !== e);
    if (rest.length) this.byId.set(key, rest); else this.byId.delete(key);
  }

  read(epoch: number, afterSeq: number, limit = Number.MAX_SAFE_INTEGER): LoggedUpdate[] {
    const list = this.accepted.get(epoch) ?? [];
    const from = MemoryUpdateLog.after(list, afterSeq);
    return list.slice(from, from + limit).map((e) => ({ ...e }));
  }

  pending(epoch: number): LoggedUpdate[] {
    return [...(this.pendingOf.get(epoch)?.values() ?? [])].map((e) => ({ ...e }));
  }

  find(epoch: number, id: string): LoggedUpdate[] {
    return (this.byId.get(`${epoch}:${id}`) ?? []).map((e) => ({ ...e }));
  }

  snapshot(epoch: number): DocumentSnapshot | null {
    const s = this.snapshots.get(epoch);
    return s ? { ...s } : null;
  }

  saveSnapshot(snapshot: DocumentSnapshot): void {
    this.snapshots.set(snapshot.epoch, { ...snapshot, update: snapshot.update.slice() });
  }

  compact(snapshot: DocumentSnapshot): void {
    this.saveSnapshot(snapshot);
    const list = this.acceptedOf(snapshot.epoch), cut = MemoryUpdateLog.after(list, snapshot.seq);
    for (const e of list.slice(0, cut)) this.drop(e);
    list.splice(0, cut);
  }

  /** How many entries are kept, for tests of compaction. */
  get size(): number {
    return this.byLocal.size;
  }
}
