import { createHash } from 'node:crypto';
import { CollabStoreError, guardStoreMethods } from './paths.js';
import type { ProjectDatabase } from './database.js';

/**
 * The shared documents' update log as the document layer keeps it (package 4C; server/collab/docs/log.ts names the
 * interface, `DocumentUpdateLog`, and its invariants). Schema 3's tables, written only from here:
 *
 * - `doc_entries`: one row per update of one document epoch, in the order this device appended them. `seq` is the
 *   document sequence the host accepted it at; null while it is this device's unsent work. The author is the actor the
 *   host (or this device, for its own work) authenticated, kept as a small JSON object; the bytes are opaque here.
 * - `doc_epochs`: per document epoch, the snapshot (the epoch's starting state or a compaction) with its sequence, and the
 *   durable sync cursor.
 * - `doc_heads`: per document, the highest sequence any row or snapshot of it ever carried, so the host never hands out
 *   one sequence twice across a restart.
 *
 * Every write is one `ProjectDatabase.transaction`, so it is durable when it returns (WAL, synchronous = FULL) and a
 * read-only store refuses it. Nothing here knows Yjs: the documents package (server/collab/documents/) adapts it to the
 * document layer's interface.
 */

export interface DocEntryRow {
  localId: number;
  docId: string;
  epoch: number;
  /** The document sequence the host accepted the update at; null for this device's unsent work. */
  seq: number | null;
  /** SHA-256 of `bytes`, hex. */
  hash: string;
  /** The author as JSON (the document layer's actor: person, device, optional agent). */
  author: string;
  bytes: Uint8Array;
}

export interface DocSnapshotRow { seq: number; bytes: Uint8Array }

export interface DocEntryLimits {
  /** One update. Live updates travel in frames of at most 1 MiB; the local editor and the bridge send smaller ones. */
  entryBytes: number;
  /** A snapshot: a 4 MiB text and its Yjs bookkeeping, with room. */
  snapshotBytes: number;
  /** Unsent updates kept for one document epoch before more are refused. */
  pendingPerEpoch: number;
  /** An author's JSON. */
  authorChars: number;
  /** Rows one `read` returns at most. */
  readLimit: number;
}
export const DOC_ENTRY_LIMITS: DocEntryLimits = { entryBytes: 8 * 1024 * 1024, snapshotBytes: 64 * 1024 * 1024, pendingPerEpoch: 20_000, authorChars: 1024, readLimit: 10_000 };

type Row = { local_id: number; doc_id: string; epoch: number; seq: number | null; hash: string; author: string; bytes: Uint8Array };
const toRow = (r: Row): DocEntryRow => ({ localId: Number(r.local_id), docId: r.doc_id, epoch: Number(r.epoch), seq: r.seq === null ? null : Number(r.seq), hash: r.hash, author: r.author, bytes: new Uint8Array(r.bytes) });
const isSeq = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
export const entryHash = (bytes: Uint8Array): string => createHash('sha256').update(bytes).digest('hex');

export class DocEntryLog {
  private readonly database: ProjectDatabase;
  readonly limits: DocEntryLimits;

  constructor(database: ProjectDatabase, limits: Partial<DocEntryLimits> = {}) {
    this.database = database;
    this.limits = { ...DOC_ENTRY_LIMITS, ...limits };
  }

  private get db() { return this.database.db; }

  private check(docId: string, epoch: number): void {
    if (typeof docId !== 'string' || !docId.length || docId.length > 160) throw new CollabStoreError('bad-id', 'A document id is 1 to 160 characters.');
    if (!isSeq(epoch)) throw new CollabStoreError('bad-id', 'A document epoch is a whole number from 0.');
  }

  /** Raises the document's head to `seq` (never lowers it). Called inside a write transaction. */
  private bumpHead(docId: string, seq: number): void {
    this.db.prepare('INSERT INTO doc_heads (doc_id, last_seq) VALUES (?, ?) ON CONFLICT(doc_id) DO UPDATE SET last_seq = MAX(last_seq, excluded.last_seq)').run(docId, seq);
  }

  /** Appends one update; `seq` null keeps it as this device's unsent work. Durable when it returns. */
  append(input: { docId: string; epoch: number; author: string; bytes: Uint8Array; seq: number | null }): DocEntryRow {
    this.check(input.docId, input.epoch);
    if (input.seq !== null && !isSeq(input.seq)) throw new CollabStoreError('bad-index', 'A document sequence is a whole number from 0.');
    if (!(input.bytes instanceof Uint8Array)) throw new CollabStoreError('bad-value', 'An update is bytes.');
    if (input.bytes.byteLength > this.limits.entryBytes) throw new CollabStoreError('too-large', `A document update is at most ${Math.round(this.limits.entryBytes / 1024)} KB.`);
    if (typeof input.author !== 'string' || !input.author.length || input.author.length > this.limits.authorChars) throw new CollabStoreError('bad-value', 'A document update needs its author.');
    const hash = entryHash(input.bytes);
    return this.database.transaction(() => {
      if (input.seq === null) {
        const n = Number((this.db.prepare('SELECT COUNT(*) AS n FROM doc_entries WHERE doc_id = ? AND epoch = ? AND seq IS NULL').get(input.docId, input.epoch) as { n: number }).n);
        if (n >= this.limits.pendingPerEpoch) throw new CollabStoreError('outbox-full', 'This device holds as many unsent changes to the document as it keeps; they go out once it reaches the host.');
      }
      const id = Number(this.db.prepare('INSERT INTO doc_entries (doc_id, epoch, seq, hash, author, bytes, appended_at) VALUES (?, ?, ?, ?, ?, ?, ?)')
        .run(input.docId, input.epoch, input.seq, hash, input.author, input.bytes, this.database.now()).lastInsertRowid);
      if (input.seq !== null) this.bumpHead(input.docId, input.seq);
      return { localId: id, docId: input.docId, epoch: input.epoch, seq: input.seq, hash, author: input.author, bytes: input.bytes.slice() };
    });
  }

  /** Gives an unsent entry the sequence the host accepted it at. Accepting again at the same sequence changes nothing. */
  accept(localId: number, seq: number): void {
    if (!isSeq(localId) || !isSeq(seq)) throw new CollabStoreError('bad-index', 'An entry and a sequence are whole numbers.');
    this.database.transaction(() => {
      const r = this.db.prepare('SELECT doc_id, seq FROM doc_entries WHERE local_id = ?').get(localId) as { doc_id: string; seq: number | null } | undefined;
      if (!r) throw new CollabStoreError('unknown-item', 'There is no such document entry.');
      if (r.seq !== null) {
        if (Number(r.seq) !== seq) throw new CollabStoreError('bad-index', 'The entry was already accepted at another sequence.');
        return;
      }
      this.db.prepare('UPDATE doc_entries SET seq = ? WHERE local_id = ?').run(seq, localId);
      this.bumpHead(r.doc_id, seq);
    });
  }

  /** Removes an unsent entry the host refused (the caller kept it as its author's draft first). */
  discard(localId: number): void {
    if (!isSeq(localId)) throw new CollabStoreError('bad-index', 'An entry is a whole number.');
    this.database.transaction(() => {
      const r = this.db.prepare('SELECT seq FROM doc_entries WHERE local_id = ?').get(localId) as { seq: number | null } | undefined;
      if (!r || r.seq !== null) throw new CollabStoreError('unknown-item', 'Only an unsent entry can be discarded.');
      this.db.prepare('DELETE FROM doc_entries WHERE local_id = ?').run(localId);
    });
  }

  /** Accepted entries of an epoch after a sequence, in sequence order (append order within one sequence), one page. */
  read(docId: string, epoch: number, afterSeq: number, limit = this.limits.readLimit): DocEntryRow[] {
    this.check(docId, epoch);
    const after = isSeq(afterSeq) ? afterSeq : 0, n = Math.max(0, Math.min(Math.floor(limit), this.limits.readLimit));
    return (this.db.prepare('SELECT * FROM doc_entries WHERE doc_id = ? AND epoch = ? AND seq IS NOT NULL AND seq > ? ORDER BY seq, local_id LIMIT ?').all(docId, epoch, after, n) as Row[]).map(toRow);
  }

  /** Unsent entries of an epoch, in the order they were appended. */
  pending(docId: string, epoch: number): DocEntryRow[] {
    this.check(docId, epoch);
    return (this.db.prepare('SELECT * FROM doc_entries WHERE doc_id = ? AND epoch = ? AND seq IS NULL ORDER BY local_id').all(docId, epoch) as Row[]).map(toRow);
  }

  pendingCount(docId: string, epoch: number): number {
    this.check(docId, epoch);
    return Number((this.db.prepare('SELECT COUNT(*) AS n FROM doc_entries WHERE doc_id = ? AND epoch = ? AND seq IS NULL').get(docId, epoch) as { n: number }).n);
  }

  /** Entries (accepted or unsent) of an epoch whose bytes have this SHA-256. */
  find(docId: string, epoch: number, hash: string): DocEntryRow[] {
    this.check(docId, epoch);
    if (typeof hash !== 'string' || !/^[0-9a-f]{64}$/.test(hash)) return [];
    return (this.db.prepare('SELECT * FROM doc_entries WHERE doc_id = ? AND epoch = ? AND hash = ? ORDER BY local_id').all(docId, epoch, hash) as Row[]).map(toRow);
  }

  snapshot(docId: string, epoch: number): DocSnapshotRow | null {
    this.check(docId, epoch);
    const r = this.db.prepare('SELECT snapshot_seq, snapshot FROM doc_epochs WHERE doc_id = ? AND epoch = ?').get(docId, epoch) as { snapshot_seq: number | null; snapshot: Uint8Array | null } | undefined;
    return r && r.snapshot && r.snapshot_seq !== null ? { seq: Number(r.snapshot_seq), bytes: new Uint8Array(r.snapshot) } : null;
  }

  private writeSnapshot(docId: string, epoch: number, seq: number, bytes: Uint8Array): void {
    this.db.prepare(`INSERT INTO doc_epochs (doc_id, epoch, snapshot_seq, snapshot, cursor) VALUES (?, ?, ?, ?, NULL)
      ON CONFLICT(doc_id, epoch) DO UPDATE SET snapshot_seq = excluded.snapshot_seq, snapshot = excluded.snapshot`).run(docId, epoch, seq, bytes);
    this.bumpHead(docId, seq);
  }

  private checkSnapshot(docId: string, epoch: number, seq: number, bytes: Uint8Array): void {
    this.check(docId, epoch);
    if (!isSeq(seq)) throw new CollabStoreError('bad-index', 'A snapshot needs its sequence.');
    if (!(bytes instanceof Uint8Array)) throw new CollabStoreError('bad-value', 'A snapshot is bytes.');
    if (bytes.byteLength > this.limits.snapshotBytes) throw new CollabStoreError('too-large', 'The document snapshot is larger than the store keeps.');
  }

  /** Stores an epoch's snapshot (its starting state, or one a host sent) without touching its entries. */
  saveSnapshot(docId: string, epoch: number, seq: number, bytes: Uint8Array): void {
    this.checkSnapshot(docId, epoch, seq, bytes);
    this.database.transaction(() => this.writeSnapshot(docId, epoch, seq, bytes));
  }

  /**
   * Stores a snapshot and drops the accepted entries at or below its sequence, in one transaction; unsent entries are
   * never dropped. A snapshot below the stored one is refused; one at the stored sequence replaces it (a late
   * acknowledgement folded in, as the document layer's log allows).
   */
  compact(docId: string, epoch: number, seq: number, bytes: Uint8Array): { dropped: number } {
    this.checkSnapshot(docId, epoch, seq, bytes);
    return this.database.transaction(() => {
      const cur = this.db.prepare('SELECT snapshot_seq FROM doc_epochs WHERE doc_id = ? AND epoch = ?').get(docId, epoch) as { snapshot_seq: number | null } | undefined;
      if (cur && cur.snapshot_seq !== null && seq < Number(cur.snapshot_seq)) throw new CollabStoreError('bad-index', 'A document snapshot never goes back before the stored one.');
      this.writeSnapshot(docId, epoch, seq, bytes);
      return { dropped: Number(this.db.prepare('DELETE FROM doc_entries WHERE doc_id = ? AND epoch = ? AND seq IS NOT NULL AND seq <= ?').run(docId, epoch, seq).changes) };
    });
  }

  /** The durable sync cursor of an epoch: as set, else the snapshot's sequence, else 0. */
  cursor(docId: string, epoch: number): number {
    this.check(docId, epoch);
    const r = this.db.prepare('SELECT cursor, snapshot_seq FROM doc_epochs WHERE doc_id = ? AND epoch = ?').get(docId, epoch) as { cursor: number | null; snapshot_seq: number | null } | undefined;
    if (!r) return 0;
    return r.cursor !== null ? Number(r.cursor) : r.snapshot_seq !== null ? Number(r.snapshot_seq) : 0;
  }

  setCursor(docId: string, epoch: number, seq: number): void {
    this.check(docId, epoch);
    if (!isSeq(seq)) throw new CollabStoreError('bad-index', 'A cursor is a whole number from 0.');
    this.database.transaction(() => {
      this.db.prepare(`INSERT INTO doc_epochs (doc_id, epoch, snapshot_seq, snapshot, cursor) VALUES (?, ?, NULL, NULL, ?)
        ON CONFLICT(doc_id, epoch) DO UPDATE SET cursor = excluded.cursor`).run(docId, epoch, seq);
    });
  }

  /** The highest sequence any entry or snapshot of the document carried, in any epoch; 0 for none. */
  lastSeq(docId: string): number {
    this.check(docId, 0);
    const r = this.db.prepare('SELECT last_seq FROM doc_heads WHERE doc_id = ?').get(docId) as { last_seq: number } | undefined;
    return r ? Number(r.last_seq) : 0;
  }

  /** Raises the document's head without an entry (a rotation's sequence, a client id given at it). */
  reserveSeq(docId: string, seq: number): void {
    this.check(docId, 0);
    if (!isSeq(seq)) throw new CollabStoreError('bad-index', 'A sequence is a whole number from 0.');
    this.database.transaction(() => this.bumpHead(docId, seq));
  }

  /** Entries and snapshot bytes kept for a document epoch, for the bounds on memory and the health view. */
  stats(docId: string, epoch: number): { entries: number; pending: number; bytes: number } {
    this.check(docId, epoch);
    const r = this.db.prepare('SELECT COUNT(*) AS n, COALESCE(SUM(seq IS NULL), 0) AS p, COALESCE(SUM(length(bytes)), 0) AS b FROM doc_entries WHERE doc_id = ? AND epoch = ?').get(docId, epoch) as { n: number; p: number; b: number };
    return { entries: Number(r.n), pending: Number(r.p), bytes: Number(r.b) };
  }

  /** Every epoch of a document older than `epoch`, its entries and snapshots, is dropped (after a rotation settled). */
  dropEpochsBefore(docId: string, epoch: number): number {
    this.check(docId, epoch);
    return this.database.transaction(() => Number(this.db.prepare('DELETE FROM doc_entries WHERE doc_id = ? AND epoch < ?').run(docId, epoch).changes)
      + Number(this.db.prepare('DELETE FROM doc_epochs WHERE doc_id = ? AND epoch < ?').run(docId, epoch).changes));
  }

  /** Everything this device keeps of a document (its access was taken away; its unsent work was kept as drafts first). */
  dropDocument(docId: string): number {
    this.check(docId, 0);
    return this.database.transaction(() => Number(this.db.prepare('DELETE FROM doc_entries WHERE doc_id = ?').run(docId).changes)
      + Number(this.db.prepare('DELETE FROM doc_epochs WHERE doc_id = ?').run(docId).changes)
      + Number(this.db.prepare('DELETE FROM doc_heads WHERE doc_id = ?').run(docId).changes));
  }
}

// whatever a statement throws leaves as a CollabStoreError, never a raw SQLite message (the store's own rule)
guardStoreMethods(DocEntryLog);
