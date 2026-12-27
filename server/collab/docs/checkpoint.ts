import { createHash } from 'node:crypto';
import * as Y from 'yjs';
import type { BranchContext, CheckpointRef, DocActor, DocumentId, TextFormat } from '../../../shared/collab/documents.js';
import { canonicalJson } from '../core/bytes.js';
import { PARKED_CLIENT_ID, actorKey } from './record.js';
import { bytesHash, encodeText, isWellFormed, textHash } from './text.js';
import { TEXT_NAME } from './updates.js';

/**
 * Checkpoints of a collaborative buffer (BRIEF 7.1): reproducible, holding the document state, the text hash, the author,
 * the project sequence and the branch context. A build, test or agent is pinned to a checkpoint and reads its exact text
 * from it; its result names the checkpoint it ran against, never the newest text.
 *
 * Reproducible means: replicas that hold the same updates, received in any order, make a checkpoint with the same id,
 * state hash and text. The state bytes themselves can differ between replicas (Yjs may split items differently), so the
 * id is built from the logical state (the state vector and the deleted ranges, sorted), not from the bytes.
 */

export interface Checkpoint {
  ref: CheckpointRef;
  /** `Y.encodeStateAsUpdate` of the document at the checkpoint. */
  state: Uint8Array;
}

/** SHA-256 of a document's logical state: its state vector and deleted ranges, in a canonical order. */
export function stateHashOf(doc: Y.Doc): string {
  const snap = Y.snapshot(doc);
  const sv = [...snap.sv.entries()].sort((a, b) => a[0] - b[0]);
  const ds = [...snap.ds.clients.entries()].sort((a, b) => a[0] - b[0]).map(([client, items]) => [client, items.map((i) => [i.clock, i.len])]);
  return createHash('sha256').update(canonicalJson({ sv, ds })).digest('hex');
}

type IdFields = Omit<CheckpointRef, 'id'>;

export function checkpointId(fields: IdFields): string {
  const body = canonicalJson({ ...fields, author: actorKey(fields.author) });
  return `cp_${createHash('sha256').update(`lattice-doc-checkpoint\0${body}`).digest('hex').slice(0, 32)}`;
}

/**
 * A checkpoint of a document. Two text hashes are recorded: `textHash` over the canonical held text (UTF-8), and
 * `fileHash` over the exact bytes the file would have on disk in its recorded encoding and newline style, so a build
 * that reads the file can check it read exactly the checkpointed bytes.
 */
export function makeCheckpoint(doc: Y.Doc, fields: { docId: DocumentId; epoch: number; seq: number; author: DocActor; branch: BranchContext }, format: TextFormat | null): Checkpoint {
  const text = doc.getText(TEXT_NAME).toString();
  const fileFormat = format ? { encoding: format.encoding, newline: format.newline } : null;
  const body: IdFields = { ...fields, textHash: textHash(text), fileHash: fileFormat ? bytesHash(encodeText(text, fileFormat)) : null, fileFormat, stateHash: stateHashOf(doc) };
  return { ref: { ...body, id: checkpointId(body) }, state: Y.encodeStateAsUpdate(doc) };
}

export type CheckpointText = { ok: true; text: string } | { ok: false; detail: string };

/**
 * The exact text of a checkpoint, rebuilt from its state and checked against both hashes and the id. A checkpoint whose
 * bytes do not reproduce what it claims is refused, so nothing is ever pinned to text other than what was checkpointed.
 */
export function checkpointText(checkpoint: Checkpoint): CheckpointText {
  const doc = new Y.Doc();
  doc.clientID = PARKED_CLIENT_ID;
  try { Y.applyUpdate(doc, checkpoint.state); } catch { return { ok: false, detail: 'The checkpoint state could not be decoded.' }; }
  const text = doc.getText(TEXT_NAME).toString();
  const { id, ...fields } = checkpoint.ref;
  if (!isWellFormed(text) || textHash(text) !== fields.textHash) return { ok: false, detail: 'The checkpoint text does not match its hash.' };
  if (fields.fileFormat && bytesHash(encodeText(text, fields.fileFormat)) !== fields.fileHash) return { ok: false, detail: 'The checkpoint file bytes do not match their hash.' };
  if (stateHashOf(doc) !== fields.stateHash) return { ok: false, detail: 'The checkpoint state does not match its hash.' };
  if (checkpointId(fields) !== id) return { ok: false, detail: 'The checkpoint id does not match its contents.' };
  return { ok: true, text };
}

/** A result (a build, a test run, an agent's answer) pinned to the checkpoint it ran against. */
export interface PinnedResult<T> {
  checkpointId: string;
  docId: DocumentId;
  textHash: string;
  result: T;
}

export function pinResult<T>(ref: CheckpointRef, result: T): PinnedResult<T> {
  return { checkpointId: ref.id, docId: ref.docId, textHash: ref.textHash, result };
}

/** Whether a pinned result still describes the given text: false as soon as the text moved, whoever finished last. */
export function resultDescribes(pinned: PinnedResult<unknown>, currentTextHash: string): boolean {
  return pinned.textHash === currentTextHash;
}
