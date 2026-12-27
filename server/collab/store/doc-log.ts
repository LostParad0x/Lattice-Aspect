import { CollabStoreError } from './paths.js';
import type { ProjectDatabase } from './database.js';

/**
 * The live documents' update log of one shared project (docs/collab/ARCHITECTURE.md, decision 13; package 1C). The bytes
 * are opaque here: the document package owns Yjs and decides what an update, a state vector or a snapshot means. This
 * file only keeps them durably, in the order they were accepted, with the author the host accepted them from (person,
 * device, agent) and the project sequence they were accepted at, never a Yjs client id.
 *
 * Per document id and epoch (an epoch starts again from a fresh snapshot, for example after an access change forces one):
 * updates are appended; `compact` stores a snapshot that already holds every update up to an id and drops those updates
 * in the same transaction, so a reader always gets either the updates or a snapshot that includes them, never neither.
 */

export interface DocAuthor { personId: string; deviceId: string; agentId?: string | null }

export interface DocUpdate {
  id: number;
  docId: string;
  epoch: number;
  projectSeq: number;
  author: DocAuthor;
  bytes: Uint8Array;
  receivedAt: number;
}

export interface DocCheckpoint {
  /** The newest update id the snapshot includes. */
  throughId: number;
  projectSeq: number;
  stateVector: Uint8Array | null;
  snapshot: Uint8Array;
  savedAt: number;
}

export interface LoadedDoc { checkpoint: DocCheckpoint | null; updates: DocUpdate[] }

export interface DocLimits { updateBytes: number; snapshotBytes: number }
/** One update is at most a control frame (1 MiB); a snapshot is larger and streams as content, kept here up to 64 MiB. */
export const DOC_LIMITS: DocLimits = { updateBytes: 1024 * 1024, snapshotBytes: 64 * 1024 * 1024 };

type UpdateRow = { id: number; doc_id: string; epoch: number; project_seq: number; author_person: string; author_device: string; author_agent: string | null; bytes: Uint8Array; received_at: number };
type CheckpointRow = { through_id: number; project_seq: number; state_vector: Uint8Array | null; snapshot: Uint8Array; saved_at: number };

const toUpdate = (r: UpdateRow): DocUpdate => ({
  id: Number(r.id), docId: r.doc_id, epoch: Number(r.epoch), projectSeq: Number(r.project_seq),
  author: { personId: r.author_person, deviceId: r.author_device, ...(r.author_agent ? { agentId: r.author_agent } : {}) },
  bytes: new Uint8Array(r.bytes), receivedAt: Number(r.received_at),
});

function checkDoc(docId: string, epoch: number): void {
  if (typeof docId !== 'string' || !docId.length || docId.length > 160) throw new CollabStoreError('bad-id', 'A document id is 1 to 160 characters.');
  if (!Number.isSafeInteger(epoch) || epoch < 0) throw new CollabStoreError('bad-id', 'A document epoch is a whole number from 0.');
}

export class DocLog {
  private readonly database: ProjectDatabase;
  readonly limits: DocLimits;

  constructor(database: ProjectDatabase, limits: Partial<DocLimits> = {}) {
    this.database = database;
    this.limits = { ...DOC_LIMITS, ...limits };
  }

  private get db() { return this.database.db; }

  /** Appends one accepted update and returns its id (ids only grow, across every document of the project). */
  append(input: { docId: string; epoch: number; projectSeq: number; author: DocAuthor; bytes: Uint8Array }): number {
    checkDoc(input.docId, input.epoch);
    if (!Number.isSafeInteger(input.projectSeq) || input.projectSeq < 0) throw new CollabStoreError('bad-index', 'A document update needs the project sequence it was accepted at.');
    if (!input.author?.personId || !input.author.deviceId) throw new CollabStoreError('bad-id', 'A document update needs the person and device the host accepted it from.');
    if (input.bytes.byteLength > this.limits.updateBytes) throw new CollabStoreError('too-large', `A document update is at most ${Math.round(this.limits.updateBytes / 1024)} KB.`);
    return this.database.transaction(() => Number(this.db.prepare('INSERT INTO doc_updates (doc_id, epoch, project_seq, author_person, author_device, author_agent, bytes, received_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(input.docId, input.epoch, input.projectSeq, input.author.personId, input.author.deviceId, input.author.agentId ?? null, input.bytes, this.database.now()).lastInsertRowid));
  }

  /** Updates after `afterId`, oldest first, at most `limit`. */
  updates(docId: string, epoch: number, afterId = 0, limit = 10_000): DocUpdate[] {
    checkDoc(docId, epoch);
    return (this.db.prepare('SELECT * FROM doc_updates WHERE doc_id = ? AND epoch = ? AND id > ? ORDER BY id LIMIT ?').all(docId, epoch, afterId, Math.max(0, Math.floor(limit))) as UpdateRow[]).map(toUpdate);
  }

  checkpoint(docId: string, epoch: number): DocCheckpoint | null {
    checkDoc(docId, epoch);
    const r = this.db.prepare('SELECT through_id, project_seq, state_vector, snapshot, saved_at FROM doc_snapshots WHERE doc_id = ? AND epoch = ?').get(docId, epoch) as CheckpointRow | undefined;
    return r ? { throughId: Number(r.through_id), projectSeq: Number(r.project_seq), stateVector: r.state_vector ? new Uint8Array(r.state_vector) : null, snapshot: new Uint8Array(r.snapshot), savedAt: Number(r.saved_at) } : null;
  }

  /** The checkpoint, if any, and every update after it: everything the document package needs to rebuild the document. */
  load(docId: string, epoch: number, limit = 10_000): LoadedDoc {
    const checkpoint = this.checkpoint(docId, epoch);
    return { checkpoint, updates: this.updates(docId, epoch, checkpoint?.throughId ?? 0, limit) };
  }

  /**
   * Stores a snapshot that includes every update of this document up to `throughId`, and drops those updates, in one
   * transaction. A snapshot older than the stored one is refused, so compaction never goes backwards.
   */
  compact(docId: string, epoch: number, c: { throughId: number; snapshot: Uint8Array; stateVector?: Uint8Array | null }): { dropped: number } {
    checkDoc(docId, epoch);
    if (c.snapshot.byteLength > this.limits.snapshotBytes) throw new CollabStoreError('too-large', 'The document snapshot is larger than the store keeps.');
    return this.database.transaction(() => {
      const current = this.db.prepare('SELECT through_id, project_seq FROM doc_snapshots WHERE doc_id = ? AND epoch = ?').get(docId, epoch) as { through_id: number; project_seq: number } | undefined;
      const floor = current ? Number(current.through_id) : 0;
      const newest = Math.max(floor, Number((this.db.prepare('SELECT COALESCE(MAX(id), 0) AS n FROM doc_updates WHERE doc_id = ? AND epoch = ?').get(docId, epoch) as { n: number }).n));
      if (!Number.isSafeInteger(c.throughId) || c.throughId < floor || c.throughId > newest) {
        throw new CollabStoreError('bad-index', 'A document snapshot must include at least what the stored one does and no update that is not stored.');
      }
      // the project sequence of the newest update the snapshot includes (ids are shared by every document, so look in this one)
      const last = this.db.prepare('SELECT project_seq FROM doc_updates WHERE doc_id = ? AND epoch = ? AND id <= ? ORDER BY id DESC LIMIT 1').get(docId, epoch, c.throughId) as { project_seq: number } | undefined;
      const projectSeq = last ? Number(last.project_seq) : current ? Number(current.project_seq) : 0;
      this.db.prepare(`INSERT INTO doc_snapshots (doc_id, epoch, through_id, project_seq, state_vector, snapshot, saved_at) VALUES (?, ?, ?, ?, ?, ?, ?)
        ON CONFLICT (doc_id, epoch) DO UPDATE SET through_id = excluded.through_id, project_seq = excluded.project_seq, state_vector = excluded.state_vector, snapshot = excluded.snapshot, saved_at = excluded.saved_at`)
        .run(docId, epoch, c.throughId, projectSeq, c.stateVector ?? null, c.snapshot, this.database.now());
      const dropped = Number(this.db.prepare('DELETE FROM doc_updates WHERE doc_id = ? AND epoch = ? AND id <= ?').run(docId, epoch, c.throughId).changes);
      return { dropped };
    });
  }

  /** Drops every epoch of a document older than `epoch` (after a fresh snapshot started a new one). */
  dropEpochsBefore(docId: string, epoch: number): number {
    checkDoc(docId, epoch);
    return this.database.transaction(() => {
      const a = Number(this.db.prepare('DELETE FROM doc_updates WHERE doc_id = ? AND epoch < ?').run(docId, epoch).changes);
      const b = Number(this.db.prepare('DELETE FROM doc_snapshots WHERE doc_id = ? AND epoch < ?').run(docId, epoch).changes);
      return a + b;
    });
  }
}
