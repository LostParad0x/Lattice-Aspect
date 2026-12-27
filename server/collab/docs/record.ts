import { createHash } from 'node:crypto';
import { agentKey } from '../../../shared/collab/ids.js';
import { DOCUMENT_ID_RE, type BranchContext, type CheckpointRef, type ClientAssignment, type DocActor, type DocumentId, type DocumentRecord, type TextFormat, type VersionedOnlyReason } from '../../../shared/collab/documents.js';
import type { RandomSource } from '../core/bytes.js';
import { textHash } from './text.js';

/**
 * A shared document's identity (BRIEF 7.1): an id that survives renames, an epoch, the path and branch it maps to, its
 * access scope, the accepted checkpoint and content hash, and the Yjs client ids each writer may create content with.
 * Pure functions over the record: each change returns a new record with a higher revision, and the engine records it in
 * the project log so every replica holds the same one.
 */

/** A writer that holds no content: the client id a document sits at between attributed transactions. Never assigned. */
export const PARKED_CLIENT_ID = 0;

/** The actor an undo history and a client id belong to: a person on one device, or one agent. */
export function actorKey(actor: DocActor): string {
  return actor.agent ? `agent:${actor.personId}:${agentKey(actor.agent)}` : `person:${actor.personId}:${actor.deviceId}`;
}

export const sameActor = (a: DocActor, b: DocActor): boolean => actorKey(a) === actorKey(b);

export function newDocumentId(random: RandomSource): DocumentId {
  return `doc_${Buffer.from(random(16)).toString('hex')}`;
}

/** The client id the epoch's starting text is written under: derived, so every replica builds the same starting state. */
export function genesisClientId(docId: DocumentId, epoch: number): number {
  const h = createHash('sha256').update(`lattice-doc-genesis\0${docId}\0${epoch}`).digest();
  return (h.readUInt32BE(0) >>> 0) || 1;
}

export interface NewDocument {
  docId: DocumentId;
  path: string;
  branch?: BranchContext;
  scopeId: string;
  /** The starting text and its format; or the reason the file is versioned only. */
  content: { text: string; format: TextFormat } | { versionedOnly: VersionedOnlyReason; detail: string };
  contentHash?: string | null;
  epoch?: number;
}

export function createDocumentRecord(input: NewDocument): DocumentRecord {
  if (!DOCUMENT_ID_RE.test(input.docId)) throw new Error('not a document id');
  const epoch = input.epoch ?? 1;
  const text = 'text' in input.content ? input.content.text : '';
  return {
    docId: input.docId,
    epoch,
    revision: 1,
    path: normalisePath(input.path),
    branch: input.branch ?? { branch: null, sessionId: null },
    scopeId: input.scopeId,
    state: 'text' in input.content ? 'live' : 'versioned-only',
    versionedOnly: 'versionedOnly' in input.content ? { reason: input.content.versionedOnly, detail: input.content.detail } : null,
    format: 'format' in input.content ? input.content.format : null,
    checkpoint: null,
    contentHash: input.contentHash ?? null,
    genesis: { clientId: genesisClientId(input.docId, epoch), textHash: textHash(text), length: text.length },
    clients: [],
    deleted: null,
    formerPaths: [],
  };
}

/** A project-relative path with forward slashes and no leading slash, dot segment or parent segment. */
export function normalisePath(path: string): string {
  const parts = path.replace(/\\/g, '/').split('/').filter((p) => p && p !== '.');
  if (!parts.length || parts.some((p) => p === '..')) throw new Error('not a project-relative path');
  return parts.join('/');
}

const next = (record: DocumentRecord, change: Partial<DocumentRecord>): DocumentRecord => ({ ...record, ...change, revision: record.revision + 1 });

/** A rename keeps the id, the epoch and the text: only the path changes, and the old one is remembered. */
export function renameDocument(record: DocumentRecord, path: string): DocumentRecord {
  const to = normalisePath(path);
  if (to === record.path) return record;
  return next(record, { path: to, formerPaths: [...record.formerPaths, record.path] });
}

/** Delete is a recorded state, not a removal: later offline edits become a restore-or-draft choice. */
export function deleteDocument(record: DocumentRecord, by: DocActor, seq: number): DocumentRecord {
  if (record.state === 'deleted') return record;
  return next(record, { state: 'deleted', deleted: { by, seq } });
}

export function restoreDocument(record: DocumentRecord): DocumentRecord {
  if (record.state !== 'deleted') return record;
  return next(record, { state: record.versionedOnly ? 'versioned-only' : 'live', deleted: null });
}

export function setFormat(record: DocumentRecord, format: TextFormat): DocumentRecord {
  return next(record, { format });
}

export function setCheckpoint(record: DocumentRecord, checkpoint: CheckpointRef, contentHash: string | null): DocumentRecord {
  return next(record, { checkpoint, contentHash });
}

/**
 * Gives one writer acting for one actor a client id of its own in this epoch. Ids are random (from the caller's source),
 * never the parked id, never the epoch's genesis id and never one already given, so no two writers share an id and an
 * update can be checked against the ids its authenticated sender holds. `seq` is the project sequence the assignment
 * takes effect at (the engine records it in the project log); a replica refuses an accepted update that used the id
 * before it.
 */
export function assignClientId(record: DocumentRecord, actor: DocActor, writer: string, random: RandomSource, seq?: number | null): { record: DocumentRecord; clientId: number } {
  const key = actorKey(actor);
  const held = record.clients.find((c) => c.actorKey === key && c.writer === writer);
  if (held) return { record, clientId: held.clientId };
  const taken = new Set([PARKED_CLIENT_ID, record.genesis.clientId, ...record.clients.map((c) => c.clientId)]);
  for (let tries = 0; tries < 64; tries++) {
    const clientId = Buffer.from(random(4)).readUInt32BE(0) >>> 0;
    if (taken.has(clientId)) continue;
    const assignment = seq === undefined || seq === null ? { clientId, actorKey: key, actor, writer } : { clientId, actorKey: key, actor, writer, seq };
    return { record: next(record, { clients: [...record.clients, assignment] }), clientId };
  }
  throw new Error('could not find a free client id');
}

/** The client ids an actor holds in the record's epoch. */
export function clientIdsOf(record: DocumentRecord, key: string): Set<number> {
  return new Set(record.clients.filter((c) => c.actorKey === key).map((c) => c.clientId));
}

/**
 * The client ids an actor held at a project sequence: those assigned at or before it (an assignment without a sequence
 * counts from the start of the epoch). An update the host accepted at `seq` may create text only under these.
 */
export function clientIdsInForce(record: DocumentRecord, key: string, seq: number): Set<number> {
  return new Set(record.clients.filter((c) => c.actorKey === key && (c.seq === undefined || c.seq === null || c.seq <= seq)).map((c) => c.clientId));
}

export type SuccessionProblem = { code: 'malformed' | 'genesis-changed' | 'assignment-changed' | 'assignment-dropped'; detail: string };

const isId = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0 && n < 2 ** 32;
const sameAssignment = (a: ClientAssignment, b: ClientAssignment): boolean =>
  a.clientId === b.clientId && a.actorKey === b.actorKey && a.writer === b.writer && (a.seq ?? null) === (b.seq ?? null) && actorKey(a.actor) === actorKey(b.actor);

/**
 * Whether `next` may follow `prev` within one epoch. A record arrives from the host, a peer, so it is checked rather than
 * trusted: the epoch's starting text stays as it was, and client assignments are append-only. An assignment that changed
 * or vanished would let a host credit one author's text to another, or make updates already accepted unverifiable. A new
 * assignment must be well-formed, name the actor its key says, and not reuse an id (nor the parked or genesis id).
 */
export function checkSuccession(prev: DocumentRecord, next: DocumentRecord): SuccessionProblem | null {
  const g = next.genesis;
  if (!g || g.clientId !== prev.genesis.clientId || g.textHash !== prev.genesis.textHash || g.length !== prev.genesis.length) return { code: 'genesis-changed', detail: 'The record changes the epoch\'s starting text.' };
  if (!Array.isArray(next.clients)) return { code: 'malformed', detail: 'The record has no list of client assignments.' };
  const byId = new Map<number, ClientAssignment>();
  for (const c of next.clients) {
    if (!c || typeof c !== 'object' || !isId(c.clientId) || typeof c.actorKey !== 'string' || typeof c.writer !== 'string' || !c.actor || typeof c.actor.personId !== 'string' || typeof c.actor.deviceId !== 'string') return { code: 'malformed', detail: 'A client assignment in the record is not well-formed.' };
    if (c.seq !== undefined && c.seq !== null && !(Number.isSafeInteger(c.seq) && c.seq >= 0)) return { code: 'malformed', detail: 'A client assignment names a sequence that is not one.' };
    let key: string;
    try { key = actorKey(c.actor); } catch { return { code: 'malformed', detail: 'A client assignment names an actor that is not well-formed.' }; }
    if (key !== c.actorKey) return { code: 'malformed', detail: `Client id ${c.clientId} is assigned to one actor by key and another by name.` };
    if (c.clientId === PARKED_CLIENT_ID || c.clientId === prev.genesis.clientId) return { code: 'malformed', detail: `Client id ${c.clientId} is reserved and cannot be assigned.` };
    if (byId.has(c.clientId)) return { code: 'malformed', detail: `Client id ${c.clientId} is assigned twice.` };
    byId.set(c.clientId, c);
  }
  for (const old of prev.clients) {
    const now = byId.get(old.clientId);
    if (!now) return { code: 'assignment-dropped', detail: `The record drops client id ${old.clientId}, which this epoch already gave out.` };
    if (!sameAssignment(old, now)) return { code: 'assignment-changed', detail: `The record gives client id ${old.clientId} to another actor or writer than before.` };
  }
  return null;
}

/** The actor a client id was given to, for showing who wrote which text. */
export function authorOfClient(record: DocumentRecord, clientId: number): DocActor | null {
  return record.clients.find((c) => c.clientId === clientId)?.actor ?? null;
}

/**
 * The record of the next epoch (BRIEF 7.1: "rotate/reset document epochs" on access revocation): a fresh Yjs document
 * that starts from the accepted checkpoint's text, with no client ids carried over, so nothing written under an old id
 * can enter it.
 */
export function nextEpochRecord(record: DocumentRecord, checkpoint: CheckpointRef, checkpointText: string): DocumentRecord {
  if (checkpoint.docId !== record.docId) throw new Error('the checkpoint is of another document');
  if (checkpoint.textHash !== textHash(checkpointText)) throw new Error('the checkpoint text does not match its hash');
  const epoch = record.epoch + 1;
  return next(record, {
    epoch,
    checkpoint,
    genesis: { clientId: genesisClientId(record.docId, epoch), textHash: checkpoint.textHash, length: checkpointText.length },
    clients: [],
  });
}
