import type { LogEvent } from '../../../shared/collab/protocol.js';
import type { ProjectState } from '../../../shared/collab/records.js';
import type { ProjectDatabase } from './database.js';
import { CollabStoreError } from './paths.js';

/**
 * A project's store read whole and written back whole (Shared projects package 7B, an addition to package 1C's store;
 * nothing existing changed): what a backup carries and what a restore puts into an empty store. Reading takes the log's
 * events and every stored outcome (the deduplication record), the deduplication floor, the accepted document updates
 * with their epochs and heads, and the committed content with its references. Writing goes into a store that holds no
 * event yet, in one transaction, so a restore that fails part way leaves the store as empty as it found it.
 *
 * Nothing here decides what may be backed up or whether a backup is genuine: lifecycle/backup.ts checks every hash and
 * the log's whole chain before anything is written.
 */

export interface OutcomeRow { commandKey: string; commandHash: string; basisSeq: number; status: string; seq: number | null; body: string }
export interface DocEntryRow { docId: string; epoch: number; seq: number; hash: string; author: string; bytes: Uint8Array; appendedAt: number }
export interface DocEpochRow { docId: string; epoch: number; snapshotSeq: number | null; snapshot: Uint8Array | null; cursor: number | null }
export interface DocHeadRow { docId: string; lastSeq: number }
export interface BlobRow { hash: string; length: number; refs: string[] }

export interface LogRows { events: LogEvent[]; outcomes: OutcomeRow[]; dedupFloor: number }
export interface DocRows { entries: DocEntryRow[]; epochs: DocEpochRow[]; heads: DocHeadRow[] }

const bytesOf = (v: unknown): Uint8Array | null => (v === null || v === undefined ? null : new Uint8Array(v as Uint8Array));

/** The log as stored: every event in order, every outcome, the floor. */
export function readLogRows(database: ProjectDatabase): LogRows {
  const db = database.db;
  const events = (db.prepare('SELECT body FROM events ORDER BY seq').all() as Array<{ body: string }>).map((r) => JSON.parse(r.body) as LogEvent);
  const outcomes = (db.prepare('SELECT command_key, command_hash, basis_seq, status, seq, body FROM outcomes ORDER BY command_key').all() as Array<Record<string, unknown>>)
    .map((r) => ({ commandKey: String(r.command_key), commandHash: String(r.command_hash), basisSeq: Number(r.basis_seq), status: String(r.status), seq: r.seq === null ? null : Number(r.seq), body: String(r.body) }));
  return { events, outcomes, dedupFloor: Number(database.meta('dedupFloor') ?? 0) };
}

/** The documents as the host accepted them: entries with a sequence (never this device's unsent work), epochs, heads. */
export function readDocRows(database: ProjectDatabase): DocRows {
  const db = database.db;
  const has = (name: string) => !!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name);
  if (!has('doc_entries')) return { entries: [], epochs: [], heads: [] };
  const entries = (db.prepare('SELECT doc_id, epoch, seq, hash, author, bytes, appended_at FROM doc_entries WHERE seq IS NOT NULL ORDER BY doc_id, epoch, seq, local_id').all() as Array<Record<string, unknown>>)
    .map((r) => ({ docId: String(r.doc_id), epoch: Number(r.epoch), seq: Number(r.seq), hash: String(r.hash), author: String(r.author), bytes: bytesOf(r.bytes)!, appendedAt: Number(r.appended_at) }));
  const epochs = (db.prepare('SELECT doc_id, epoch, snapshot_seq, snapshot, cursor FROM doc_epochs ORDER BY doc_id, epoch').all() as Array<Record<string, unknown>>)
    .map((r) => ({ docId: String(r.doc_id), epoch: Number(r.epoch), snapshotSeq: r.snapshot_seq === null ? null : Number(r.snapshot_seq), snapshot: bytesOf(r.snapshot), cursor: r.cursor === null ? null : Number(r.cursor) }));
  const heads = (db.prepare('SELECT doc_id, last_seq FROM doc_heads ORDER BY doc_id').all() as Array<Record<string, unknown>>).map((r) => ({ docId: String(r.doc_id), lastSeq: Number(r.last_seq) }));
  return { entries, epochs, heads };
}

/** Committed content and the records that reference it. */
export function committedBlobs(database: ProjectDatabase): BlobRow[] {
  const db = database.db;
  const rows = db.prepare("SELECT hash, length FROM blobs WHERE state = 'committed' ORDER BY hash").all() as Array<{ hash: string; length: number }>;
  const refs = db.prepare('SELECT ref FROM blob_refs WHERE hash = ? ORDER BY ref');
  return rows.map((r) => ({ hash: r.hash, length: Number(r.length), refs: (refs.all(r.hash) as Array<{ ref: string }>).map((x) => x.ref) }));
}

/** Content committed but referenced by no record, and how long ago it was committed (retention reads it). */
export function referencedCount(database: ProjectDatabase): number {
  return Number((database.db.prepare("SELECT COUNT(DISTINCT b.hash) AS n FROM blobs b JOIN blob_refs r ON r.hash = b.hash WHERE b.state = 'committed'").get() as { n: number }).n);
}

/** A document's epochs and how many unsent entries each holds (retention never drops an epoch with unsent work). */
export function docEpochs(database: ProjectDatabase): Map<string, Array<{ epoch: number; pending: number }>> {
  const db = database.db;
  const out = new Map<string, Array<{ epoch: number; pending: number }>>();
  if (!db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = 'doc_entries'").get()) return out;
  const rows = db.prepare(`SELECT doc_id, epoch, SUM(pending) AS pending FROM (
      SELECT doc_id, epoch, CASE WHEN seq IS NULL THEN 1 ELSE 0 END AS pending FROM doc_entries
      UNION ALL SELECT doc_id, epoch, 0 AS pending FROM doc_epochs) GROUP BY doc_id, epoch ORDER BY doc_id, epoch`).all() as Array<{ doc_id: string; epoch: number; pending: number }>;
  for (const r of rows) {
    const list = out.get(r.doc_id) ?? [];
    list.push({ epoch: Number(r.epoch), pending: Number(r.pending) });
    out.set(r.doc_id, list);
  }
  return out;
}

/**
 * Writes a whole log and its documents into a store that holds no event yet: events, outcomes, the floor and the
 * snapshot, then the document rows, in one transaction. Refused (`exists`-like `store-busy`) when the store already holds
 * events, so a restore never mixes two histories.
 */
export function restoreRows(database: ProjectDatabase, input: { log: LogRows; snapshot: ProjectState; docs: DocRows }): void {
  database.transaction(() => {
    const db = database.db;
    if (Number((db.prepare('SELECT COUNT(*) AS n FROM events').get() as { n: number }).n) > 0) throw new CollabStoreError('store-busy', 'This project store already holds a history; a backup is restored only into an empty one.');
    const putEvent = db.prepare('INSERT INTO events (seq, hash, type, command_key, body) VALUES (?, ?, ?, ?, ?)');
    for (const e of input.log.events) putEvent.run(e.seq, e.hash, e.type, e.commandKey, JSON.stringify(e));
    const putOutcome = db.prepare('INSERT INTO outcomes (command_key, command_hash, basis_seq, status, seq, body) VALUES (?, ?, ?, ?, ?, ?)');
    for (const o of input.log.outcomes) putOutcome.run(o.commandKey, o.commandHash, o.basisSeq, o.status, o.seq, o.body);
    db.prepare("UPDATE meta SET value = ? WHERE key = 'dedupFloor'").run(String(input.log.dedupFloor));
    db.prepare('INSERT INTO snapshots (id, head_seq, body) VALUES (1, ?, ?) ON CONFLICT (id) DO UPDATE SET head_seq = excluded.head_seq, body = excluded.body').run(input.snapshot.head.seq, JSON.stringify(input.snapshot));
    if (input.docs.entries.length || input.docs.epochs.length || input.docs.heads.length) {
      const putEntry = db.prepare('INSERT INTO doc_entries (doc_id, epoch, seq, hash, author, bytes, appended_at) VALUES (?, ?, ?, ?, ?, ?, ?)');
      for (const d of input.docs.entries) putEntry.run(d.docId, d.epoch, d.seq, d.hash, d.author, d.bytes, d.appendedAt);
      const putEpoch = db.prepare('INSERT INTO doc_epochs (doc_id, epoch, snapshot_seq, snapshot, cursor) VALUES (?, ?, ?, ?, ?)');
      for (const d of input.docs.epochs) putEpoch.run(d.docId, d.epoch, d.snapshotSeq, d.snapshot, d.cursor);
      const putHead = db.prepare('INSERT INTO doc_heads (doc_id, last_seq) VALUES (?, ?)');
      for (const d of input.docs.heads) putHead.run(d.docId, d.lastSeq);
    }
  });
}
