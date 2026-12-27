import type { DocActor, DocumentId } from '../../../shared/collab/documents.js';
import { docActorSchema } from '../../../shared/collab/doc-commands.js';
import type { DocumentSnapshot, DocumentUpdateLog, LoggedUpdate } from '../docs/log.js';
import type { DocEntryLog, DocEntryRow } from '../store/doc-entries.js';

/**
 * The document layer's update log (server/collab/docs/log.ts, `DocumentUpdateLog`) for one document, on the project
 * store's schema 5 tables (server/collab/store/doc-entries.ts). Every call is the store's own transaction, so what a
 * session wrote is on disk when the call returns and survives a crash; the document layer writes nothing anywhere else.
 */

function authorOf(row: DocEntryRow): DocActor {
  let parsed: unknown;
  try { parsed = JSON.parse(row.author); } catch { parsed = null; }
  const a = docActorSchema.safeParse(parsed);
  // the store holds only authors this engine wrote; one that does not read is a damaged row, never a guess
  if (!a.success) throw new Error('A stored document update names no readable author.');
  return a.data as DocActor;
}

const toLogged = (row: DocEntryRow): LoggedUpdate => ({ localId: row.localId, docId: row.docId as DocumentId, epoch: row.epoch, author: authorOf(row), update: row.bytes, id: row.hash, seq: row.seq });

export class StoreUpdateLog implements DocumentUpdateLog {
  // explicit fields, not parameter properties: the engine runs from source under Node's type stripping
  private readonly entries: DocEntryLog;
  readonly docId: DocumentId;
  constructor(entries: DocEntryLog, docId: DocumentId) { this.entries = entries; this.docId = docId; }

  append(entry: { docId: DocumentId; epoch: number; author: DocActor; update: Uint8Array; seq: number | null }): LoggedUpdate {
    const author: DocActor = { personId: entry.author.personId, deviceId: entry.author.deviceId, ...(entry.author.agent ? { agent: entry.author.agent } : {}) };
    return toLogged(this.entries.append({ docId: entry.docId, epoch: entry.epoch, author: JSON.stringify(author), bytes: entry.update, seq: entry.seq }));
  }

  accept(localId: number, seq: number): void { this.entries.accept(localId, seq); }
  discard(localId: number): void { this.entries.discard(localId); }
  read(epoch: number, afterSeq: number, limit?: number): LoggedUpdate[] { return this.entries.read(this.docId, epoch, afterSeq, limit).map(toLogged); }
  pending(epoch: number): LoggedUpdate[] { return this.entries.pending(this.docId, epoch).map(toLogged); }
  find(epoch: number, id: string): LoggedUpdate[] { return this.entries.find(this.docId, epoch, id).map(toLogged); }

  snapshot(epoch: number): DocumentSnapshot | null {
    const s = this.entries.snapshot(this.docId, epoch);
    return s ? { epoch, seq: s.seq, update: s.bytes } : null;
  }

  saveSnapshot(snapshot: DocumentSnapshot): void { this.entries.saveSnapshot(this.docId, snapshot.epoch, snapshot.seq, snapshot.update); }
  compact(snapshot: DocumentSnapshot): void { this.entries.compact(this.docId, snapshot.epoch, snapshot.seq, snapshot.update); }
  cursor(epoch: number): number { return this.entries.cursor(this.docId, epoch); }
  setCursor(epoch: number, seq: number): void { this.entries.setCursor(this.docId, epoch, seq); }
}
