import { createHash } from 'node:crypto';
import * as encoding from 'lib0/encoding';
import * as Y from 'yjs';
import type { DeviceId, PersonId } from '../../../shared/collab/ids.js';
import type { ConflictOrigin, ConflictProposal, DocActor, DocumentDraftInfo, DocumentRecord, DocumentSyncState, DraftReason } from '../../../shared/collab/documents.js';
import { DELETION_CLAIMS_CAP, DeletionClaims, type Ranges } from './attribution.js';
import { makeCheckpoint, type Checkpoint } from './checkpoint.js';
import { conflictProposal, type ConflictResolution } from './conflicts.js';
import { diffText, merge3, type TextEdit } from './diff.js';
import { HELD_LIMITS, HeldQueue, type Held, type HeldLimits } from './held.js';
import type { DocumentSnapshot, DocumentUpdateLog, LoggedUpdate } from './log.js';
import { PARKED_CLIENT_ID, actorKey, authorOfClient, checkSuccession, clientIdsInForce, clientIdsOf, type SuccessionProblem } from './record.js';
import { SeqIndex, checkCopies, checkGaps, checkReferences, newRuns, orderHolds, ownTextInGaps, type NewRun } from './references.js';
import { applyTrimmed, loadSnapshot, replay, type SetAside } from './replay.js';
import { bytesHash, heldAsLf, isWellFormed, textHash, toLf } from './text.js';
import { TEXT_NAME, analyseDependencies, checkContent, inspectUpdate, type DependencyAnalysis, type UpdateShape } from './updates.js';

export { DELETION_CLAIMS_CAP } from './attribution.js';
export { HELD_LIMITS, type HeldLimits } from './held.js';
export type { SetAside, SetAsideCode } from './replay.js';

/**
 * One shared document on one replica (BRIEF 7.1; ARCHITECTURE.md decision 13). It holds the Yjs document and nothing
 * else: no files, sockets or timers, and no clock unless the caller gives one. Storage is the `DocumentUpdateLog` the
 * caller supplies, access is the `DocumentAccess` hook the caller supplies, and the transport hands it updates already
 * wrapped with the authenticated actor.
 *
 * Authorship. Every accepted update is applied in its own transaction whose origin this replica builds from the
 * authenticated actor, one origin object per actor. Each actor has an UndoManager tracking only that origin, so undo
 * reverses only that actor's changes. Yjs client ids and anything a peer says about origins are never read as identity:
 * an update is credited to the actor the wrapper names, and refused if it creates text under a client id that actor was
 * not given (updates.ts).
 *
 * Writing. A replica writes for an actor only with the client id the record gave that actor for this replica's writer
 * name. Between transactions the document sits at a client id nobody holds, so Yjs never mistakes another writer's text
 * for its own.
 *
 * Following the host. A replica applies what the host accepted as the host applied it: an accepted entry is judged only
 * on identity (its structs are under ids its author held at the entry's sequence) and integrity, never under rules the
 * record changed later. A replica asks for what it lacks by what it has durably accepted, never by its live state,
 * which includes its own unsent work. If it truly cannot apply an accepted entry it asks once for the host's whole
 * state, and after a bounded number of such requests says it is stalled (`syncHealth`).
 *
 * The invariant everything here serves (third fix pass): for every document and epoch, the host's log is the truth.
 * (i) What the host holds live equals what a fresh open of its log gives, after every operation; (ii) every replica that
 * has caught up equals the host; (iii) both hold again after any restart, compaction, snapshot (full or incremental),
 * epoch rotation, format change, delete and restore; (iv) no update the host accepted is ever lost or applied twice;
 * (v) an update the host refused never changes anyone's accepted text. So: the log keeps exactly the bytes that were
 * applied, and a replay applies them exactly as the live document did (replay.ts); an update is refused before it is
 * applied if it could land differently on another replica (references.ts); and a writer's numbers (Yjs clocks), once
 * used for an update that left this device, are never used again (`refusedByHost` keeps a placeholder). The model check
 * in `__tests__/model.test.ts` tests exactly this.
 */

export interface DocumentAccess {
  /** Called before an update or local change is accepted. */
  canWrite(actor: DocActor, doc: DocumentRecord): boolean;
  /** Called before any state is sent to a recipient. */
  canRead(recipient: { personId: PersonId; deviceId: DeviceId }, doc: DocumentRecord): boolean;
}

/** A Yjs update and the actor the verified envelope and transport named. */
export interface AuthenticatedUpdate {
  actor: DocActor;
  docId: string;
  epoch: number;
  update: Uint8Array;
  /** The project sequence, when the host has already accepted the update (it came back in a sync reply). */
  seq?: number | null;
  /** Whatever else the peer claimed about the update (an origin label, an author). Never read. */
  claimed?: unknown;
}

/** Work kept for its author that did not enter the shared document: the update bytes and, where possible, the text. */
export interface DocumentDraft extends DocumentDraftInfo {
  update: Uint8Array;
}

export type RefusalCode = 'wrong-document' | 'future-epoch' | 'held-full' | 'rate-limited' | 'bad-reply' | 'bad-record' | 'bad-snapshot';

export type ReceiveResult =
  | { status: 'applied'; entry: LoggedUpdate | null; released: ReceiveResult[] }
  /**
   * Nothing new: the same bytes were already logged for this author (`acceptedSeq`), or the update changed nothing (a
   * resend in other bytes, or a deletion of text already deleted) and was not logged. On the host `containedAt` is the
   * sequence whose state already holds the update's effect, so its sender can stop sending it.
   */
  | { status: 'duplicate'; acceptedSeq: number | null; containedAt: number | null; released: ReceiveResult[] }
  | { status: 'held'; missing: string }
  | { status: 'rejected'; reason: DraftReason; detail: string; draft: DocumentDraft }
  | { status: 'refused'; code: RefusalCode; detail: string };

/** The document-wide count of held updates, kept under its earlier name. */
export const MAX_HELD = HELD_LIMITS.count;

export type LocalResult =
  | { status: 'applied'; entry: LoggedUpdate; update: Uint8Array }
  | { status: 'unchanged' }
  | { status: 'moved'; currentHash: string }
  | { status: 'refused'; code: 'forbidden' | 'not-live' | 'no-client-id' | 'nothing-to-undo' | 'undo-blocked' | 'unsupported-content'; detail: string };

export type SyncReply =
  | {
    status: 'ok'; epoch: number; snapshot: Uint8Array | null; snapshotSeq: number | null; entries: Array<Pick<LoggedUpdate, 'seq' | 'author' | 'update' | 'id'>>; lastSeq: number; more: boolean;
    /** The host's record, so a replica adopts client ids it has not seen before applying updates that use them. */
    record?: DocumentRecord;
  }
  | { status: 'epoch-changed'; epoch: number }
  | { status: 'behind'; epoch: number }
  | { status: 'deleted' }
  /** No read access, or nothing to read: the same answer, so a recipient cannot tell which. */
  | { status: 'unavailable' };

export interface SyncRequest {
  epoch: number;
  /**
   * The state the requester has durably accepted from the host (its snapshot and accepted entries), never its live
   * state: that includes its unsent work, and a snapshot trimmed by it would leave that work out of the requester's own
   * copy of the accepted state. Build it with `DocumentSession.syncRequest()`.
   */
  stateVector: Uint8Array;
  /** The newest project sequence the requester has applied. */
  afterSeq: number;
  /** Asks for the host's whole current state: how a replica that cannot apply an accepted entry moves on. */
  full?: boolean;
}

/** Whether this replica is keeping up with the host. */
export type SyncHealth =
  | { state: 'ok' }
  | { state: 'catching-up'; blockedAt: number; syncs: number; snapshots: number; detail: string }
  /** It asked for the host's whole state as many times as it may and still cannot move on. It no longer asks. */
  | { state: 'stalled'; blockedAt: number; detail: string };

/** A rebuild a peer's update caused: the caller can act on it (warn, disconnect, revoke). */
export interface DocumentStrike { personId: string; actor: DocActor; count: number; detail: string }

/**
 * Rebuilds one person may cause: at most `perPerson` within `window` accepted changes and, when the session has a clock,
 * within `windowMs` milliseconds. A strike lapses when either has passed, so in a quiet document strikes still decay with
 * time (third fix pass). Past the limit their updates are refused (`rate-limited`) until then or `forgiveStrikes`.
 */
export interface RebuildLimits { perPerson: number; window: number; windowMs?: number | null }
export const REBUILD_LIMITS: RebuildLimits = { perPerson: 3, window: 10_000, windowMs: 10 * 60_000 };

/**
 * How far one record may move the revision beyond the changes it visibly records (new assignments, renames, and each
 * changed field). Honest records advance by one per change, and a few changes leave no trace (a delete and a restore);
 * a record that jumps further is refused, so no record can push the revision so high that honest ones look older.
 */
export const MAX_REVISION_STEP = 64;

export type AdoptResult =
  | { status: 'adopted' }
  | { status: 'unchanged' }
  | { status: 'refused'; code: 'malformed' | 'other-document' | 'other-epoch' | 'older-revision' | 'revision-jump' | SuccessionProblem['code']; detail: string };

export type ChangeKind = 'edit' | 'format' | 'replace-all' | 'refactor' | 'agent-patch' | 'external-save' | 'resolution' | 'suggestion';

export interface ProposedChange {
  actor: DocActor;
  kind: ChangeKind;
  /** The revision the change was made against: its text and that text's hash. */
  base: { text: string; hash: string };
  proposed: string;
  origin?: ConflictOrigin;
  taskId?: string | null;
}

export type ChangeResult =
  | { status: 'applied' | 'merged'; result: LocalResult & { status: 'applied' } }
  | { status: 'unchanged' }
  | { status: 'conflict'; proposal: ConflictProposal }
  | { status: 'refused'; code: 'baseline-mismatch' | 'format-cycle' | 'forbidden' | 'not-live' | 'no-client-id' | 'unsupported-content'; detail: string };

/** The origin an accepted update is applied with: built here from the authenticated actor, one object per actor. */
export class AuthorOrigin {
  readonly actorKey: string;
  constructor(actorKey: string) { this.actorKey = actorKey; }
}
const LOAD_ORIGIN = Object.freeze({ kind: 'load' });
const SNAPSHOT_ORIGIN = Object.freeze({ kind: 'snapshot' });

export interface SessionOptions {
  record: DocumentRecord;
  log: DocumentUpdateLog;
  access: DocumentAccess;
  /** This replica's writer name: client ids are given per actor per writer. */
  writer: string;
  /** On the replica that hosts the project: hands out the next project sequence for each accepted change. */
  sequence?: () => number;
  /** Format guard history to resume with (FormatGuard.entries). */
  formatHistory?: FormatEntry[];
  /** Overrides of HELD_LIMITS. */
  heldLimits?: Partial<HeldLimits>;
  /** Overrides of REBUILD_LIMITS. */
  rebuildLimits?: Partial<RebuildLimits>;
  /** Told of each rebuild a peer's update caused. A throw from it is ignored. */
  onStrike?: (strike: DocumentStrike) => void;
  /** A clock in milliseconds, read only to age held updates by time (HeldLimits.maxAgeMs). */
  clock?: () => number;
  /** Overrides DELETION_CLAIMS_CAP. */
  claimsCap?: number;
}

/** The epoch's starting state: the text written once under the genesis client id, the same bytes on every replica. */
export function genesisUpdate(record: DocumentRecord, text: string): Uint8Array {
  if (textHash(text) !== record.genesis.textHash || text.length !== record.genesis.length) throw new Error('the starting text does not match the record');
  const doc = new Y.Doc();
  doc.clientID = record.genesis.clientId;
  if (text) doc.getText(TEXT_NAME).insert(0, text);
  return Y.encodeStateAsUpdate(doc);
}

function emptyDoc(): Y.Doc {
  const doc = new Y.Doc();
  doc.clientID = PARKED_CLIENT_ID;
  return doc;
}

type DeleteSet = ReturnType<typeof Y.createDeleteSet>;
type DeleteItems = DeleteSet['clients'] extends Map<number, infer V> ? V : never;
type StackItem = Y.UndoManager['undoStack'][number];
type Offender = { key: string; undo: { ref: StackItem[]; len: number } | null; redo: { ref: StackItem[]; len: number } | null };
type Blocked = { seq: number; cannot: boolean; detail: string };
type Strike = { at: number; ms: number | null };
interface Stall { seq: number; syncs: number; snapshots: number; needSnapshot: boolean; stalled: boolean; detail: string }

/** How many syncs may end blocked at one entry before the replica asks for the host's whole state. */
const STALL_SYNCS = 3;
/** How many times in a row it may ask for the whole state without moving on before it says it is stalled. */
const MAX_FULL_SNAPSHOTS = 2;
const freshStall = (): Stall => ({ seq: -1, syncs: 0, snapshots: 0, needSnapshot: false, stalled: false, detail: '' });

const isSeq = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n >= 0;
const draftId = (reason: string, update: Uint8Array): string => `draft_${createHash('sha256').update(`${reason}\0`).update(update).digest('hex').slice(0, 32)}`;
const stateVectorOf = (update: Uint8Array): Map<number, number> => Y.decodeStateVector(Y.encodeStateVectorFromUpdate(update));

/** Per client, the clock range an update's structs cover. */
function rangesOf(update: Uint8Array): Map<number, [number, number]> {
  const { from, to } = Y.parseUpdateMeta(update);
  const out = new Map<number, [number, number]>();
  for (const [client, start] of from) out.set(client, [start, to.get(client) ?? start]);
  return out;
}

function toDeleteSet(ranges: Ranges): DeleteSet {
  const ds = Y.createDeleteSet();
  // Plain { clock, len } objects are what Yjs reads from a delete set's items.
  for (const [client, items] of ranges) ds.clients.set(client, items as unknown as DeleteItems);
  return ds;
}

/** Sorted, merged [from, to) ranges per client. */
function mergedRanges(ranges: Iterable<[number, Array<{ clock: number; len: number }>]>): Map<number, Array<[number, number]>> {
  const out = new Map<number, Array<[number, number]>>();
  for (const [client, items] of ranges) {
    const list = out.get(client) ?? [];
    for (const { clock, len } of items) if (len > 0) list.push([clock, clock + len]);
    out.set(client, list);
  }
  for (const [client, list] of out) {
    list.sort((a, b) => a[0] - b[0]);
    const merged: Array<[number, number]> = [];
    for (const r of list) { const last = merged[merged.length - 1]; if (last && r[0] <= last[1]) last[1] = Math.max(last[1], r[1]); else merged.push([r[0], r[1]]); }
    out.set(client, merged);
  }
  return out;
}

/** Whether [from, to) lies inside one of the merged ranges, or (`overlap`) touches any. */
function inRanges(list: Array<[number, number]> | undefined, from: number, to: number, overlap = false): boolean {
  if (!list) return false;
  let lo = 0, hi = list.length - 1;
  while (lo <= hi) {
    const mid = (lo + hi) >>> 1, [f, t] = list[mid]!;
    if (t <= from) lo = mid + 1;
    else if (f >= to) hi = mid - 1;
    else return overlap || (f <= from && t >= to);
  }
  return false;
}

/**
 * The placeholders of an update the host refused: the same structs (ids, origins, right origins) with their content
 * deleted, and a deletion of exactly those structs. Applied, they keep the writer's numbers taken and leave the place
 * every later edit refers to where it was, while showing nothing and deleting nothing else. One per writer and run of
 * clocks (an update holds one in practice); none for an update that wrote nothing.
 */
export function placeholdersOf(update: Uint8Array): Uint8Array[] {
  const runs: Y.Item[][] = [];
  for (const s of Y.decodeUpdate(update).structs) {
    if (!(s instanceof Y.Item)) continue;
    const last = runs[runs.length - 1]?.at(-1);
    if (last && last.id.client === s.id.client && last.id.clock + last.length === s.id.clock) runs[runs.length - 1]!.push(s);
    else runs.push([s]);
  }
  return runs.map((run) => {
    const enc = new Y.UpdateEncoderV1(), first = run[0]!, last = run[run.length - 1]!;
    encoding.writeVarUint(enc.restEncoder, 1);
    encoding.writeVarUint(enc.restEncoder, run.length);
    enc.writeClient(first.id.client);
    encoding.writeVarUint(enc.restEncoder, first.id.clock);
    for (const s of run) { s.content = new Y.ContentDeleted(s.length); s.write(enc, 0); }
    encoding.writeVarUint(enc.restEncoder, 1);
    encoding.writeVarUint(enc.restEncoder, first.id.client);
    encoding.writeVarUint(enc.restEncoder, 1);
    enc.writeDsClock(first.id.clock);
    enc.writeDsLen(last.id.clock + last.length - first.id.clock);
    return enc.toUint8Array();
  });
}

/** Widens a state vector by ranges that start within it (a range past its end would claim text not held). */
function widen(sv: Map<number, number>, ranges: Map<number, [number, number]>): void {
  for (const [client, [from, to]] of ranges) {
    const have = sv.get(client) ?? 0;
    if (from <= have && to > have) sv.set(client, to);
  }
}

const sameBytes = (a: Uint8Array, b: Uint8Array): boolean => a.byteLength === b.byteLength && a.every((v, i) => v === b[i]);

/** The text a whole state holds, read on a scratch document; null if it cannot be read. */
function stateText(state: Uint8Array): string | null {
  return projectText(state, new Uint8Array([0, 0]));
}

/**
 * Whether a local transaction split a character: Yjs writes U+FFFD in both halves when an index falls inside a surrogate
 * pair, and every other replica would refuse the update for it (references.ts). Seen from the split it made: the right
 * half starts with U+FFFD where the left half ends with one.
 */
function splitAPair(store: Y.Doc['store'], splits: Y.Item[]): boolean {
  for (const r of splits) {
    if (!(r.content instanceof Y.ContentString) || r.content.str.charCodeAt(0) !== 0xfffd || r.id.clock === 0) continue;
    const structs = store.clients.get(r.id.client);
    const left = structs?.[Y.findIndexSS(structs, r.id.clock - 1)];
    if (left instanceof Y.Item && left.content instanceof Y.ContentString && left.content.str.charCodeAt(r.id.clock - 1 - left.id.clock) === 0xfffd) return true;
  }
  return false;
}

/** How many changes a record visibly makes over another: new assignments and renames, and each other changed field. */
function changesBetween(cur: DocumentRecord, next: DocumentRecord): number {
  const differs = (a: unknown, b: unknown): number => (JSON.stringify(a ?? null) === JSON.stringify(b ?? null) ? 0 : 1);
  return Math.max(0, next.clients.length - cur.clients.length) + Math.max(0, (next.formerPaths?.length ?? 0) - (cur.formerPaths?.length ?? 0))
    + differs(cur.state, next.state) + differs(cur.path, next.path) + differs(cur.scopeId, next.scopeId) + differs(cur.format, next.format)
    + differs(cur.checkpoint?.id, next.checkpoint?.id) + differs(cur.contentHash, next.contentHash) + differs(cur.branch, next.branch)
    + differs(cur.deleted, next.deleted) + differs(cur.versionedOnly, next.versionedOnly);
}

export class DocumentSession {
  record: DocumentRecord;
  readonly log: DocumentUpdateLog;
  readonly access: DocumentAccess;
  readonly writer: string;
  readonly formatGuard: FormatGuard;
  private readonly sequence: (() => number) | undefined;
  private readonly clock: (() => number) | undefined;
  private readonly onStrike: ((strike: DocumentStrike) => void) | undefined;
  private readonly rebuildLimits: RebuildLimits;
  private readonly heldLimits: HeldLimits;
  private doc!: Y.Doc;
  private ytext!: Y.Text;
  private origins = new Map<string, AuthorOrigin>();
  private undoers = new Map<string, Y.UndoManager>();
  private held: HeldQueue<AuthenticatedUpdate>;
  private evicted: DocumentDraft[] = [];
  /** Accepted changes applied by this session: the measure of the rebuild window. */
  private appliedCount = 0;
  /** Who deleted what, in the host's order: what undo reads (attribution.ts). Kept through a rebuild. */
  private claims: DeletionClaims;
  /**
   * The state vector of what this replica has durably accepted up to its cursor (snapshot and accepted entries at or
   * below it), cached and extended forwards: what it asks by (`acceptedSvNow`).
   */
  private accCache: { epoch: number; snapSeq: number; through: number; sv: Map<number, number> } | null = null;
  /** Set when a snapshot was applied but could not yet be compacted into the log: the cursor must not pass it. */
  private compactionWaits: number | null = null;
  /** Per person, the applied-change count (and the clock, when there is one) at each rebuild their updates caused. */
  private strikes = new Map<string, Strike[]>();
  /** What the last replay of the log could not apply (`setAside()`). */
  private setAsideList: SetAside[] = [];
  /** On the host: the sequence each writer's clocks were accepted at, for the gap check (references.ts, `checkGaps`). */
  private seqIndex = new SeqIndex();
  /** Per writer, the clocks of high surrogates in text Yjs has garbage-collected: what the cut check reads there. */
  private pairStarts = new Map<number, Set<number>>();
  /** While a rebuild replays: deleted text to keep from garbage collection. */
  private keep: ((item: Y.Item) => boolean) | null = null;
  private rebuilds = 0;
  private stall: Stall = freshStall();
  /** The final state of each earlier epoch this session saw, so a late update for it can still be shown to its author. */
  private retired = new Map<number, Uint8Array>();
  private seenSeq = 0;
  private cachedHash: string | null = null;
  private captured: Uint8Array[] | null = null;
  private changed = false;
  private releasing = false;
  /** Clients advanced while held updates were being released: what the release loop looks at next. */
  private advancedWhileReleasing: Set<number> | 'all' = new Set();

  private constructor(opts: SessionOptions) {
    this.record = opts.record;
    this.log = opts.log;
    this.access = opts.access;
    this.writer = opts.writer;
    this.sequence = opts.sequence;
    this.clock = opts.clock;
    this.onStrike = opts.onStrike;
    this.rebuildLimits = { ...REBUILD_LIMITS, ...opts.rebuildLimits };
    this.formatGuard = new FormatGuard(opts.formatHistory);
    this.heldLimits = { ...HELD_LIMITS, ...opts.heldLimits };
    this.held = new HeldQueue(this.heldLimits);
    this.claims = new DeletionClaims(opts.claimsCap ?? DELETION_CLAIMS_CAP);
    this.resetDoc();
  }

  /** A new document (or the first replica of a new epoch): writes the starting state to the log as its first snapshot. */
  static create(opts: SessionOptions & { text: string; seq: number }): DocumentSession {
    const s = new DocumentSession(opts);
    const update = genesisUpdate(opts.record, opts.text);
    opts.log.saveSnapshot({ epoch: opts.record.epoch, seq: opts.seq, update });
    s.integrate(update, LOAD_ORIGIN);
    s.seqIndex.record(opts.record.genesis.clientId, 0, opts.seq);
    s.seenSeq = opts.seq;
    opts.log.setCursor(opts.record.epoch, opts.seq);
    return s;
  }

  /**
   * Reopens from the log after a restart: snapshot, accepted updates in sequence order, then this device's unsent ones,
   * each checked and applied as the live document applied it (replay.ts). It never throws: an entry that cannot be
   * applied is set aside with a coded report (`setAside()`), the document opens with everything else, and a replica then
   * asks the host for its whole state (`syncHealth()` says why).
   */
  static open(opts: SessionOptions): DocumentSession {
    const s = new DocumentSession(opts);
    s.replayLog();
    return s;
  }

  /**
   * A replica that has never held the document: starts from a snapshot a host sent, checked against the record first.
   * The snapshot comes from a peer, so this never throws for it: a bad one is a coded refusal.
   */
  static tryJoin(opts: SessionOptions & { snapshot: DocumentSnapshot }): { ok: true; session: DocumentSession } | { ok: false; code: 'other-epoch' | 'bad-snapshot'; detail: string } {
    if (!opts.snapshot || opts.snapshot.epoch !== opts.record.epoch) return { ok: false, code: 'other-epoch', detail: 'The snapshot is of another epoch.' };
    if (!isSeq(opts.snapshot.seq) || !(opts.snapshot.update instanceof Uint8Array)) return { ok: false, code: 'bad-snapshot', detail: 'The snapshot is not well-formed.' };
    const s = new DocumentSession(opts);
    // Into the session's empty document: checked, applied whole, and every item's order verified afterwards (a snapshot
    // holds many writers' transactions, so its order is checked on the result rather than reference by reference).
    const failed = loadSnapshot(s.doc, opts.record, opts.snapshot.update, LOAD_ORIGIN);
    if (failed) return { ok: false, code: 'bad-snapshot', detail: failed };
    opts.log.saveSnapshot(opts.snapshot);
    s.seenSeq = opts.snapshot.seq;
    opts.log.setCursor(opts.record.epoch, opts.snapshot.seq);
    return { ok: true, session: s };
  }

  /** As `tryJoin`, throwing the refusal's detail. */
  static join(opts: SessionOptions & { snapshot: DocumentSnapshot }): DocumentSession {
    const joined = DocumentSession.tryJoin(opts);
    if (!joined.ok) throw new Error(joined.detail);
    return joined.session;
  }

  /**
   * The live document rebuilt from the log alone: snapshot, accepted entries, then this device's unsent ones, through the
   * checked replay. `keep` says which deleted text to keep from garbage collection while it runs (a rebuild keeps what
   * its undo stacks need).
   */
  private replayLog(keep: ((item: Y.Item) => boolean) | null = null): void {
    const epoch = this.record.epoch, snap = this.log.snapshot(epoch);
    const accepted = this.log.read(epoch, snap?.seq ?? 0), pending = this.log.pending(epoch);
    const index = this.sequence ? this.seqIndex : null;
    this.keep = keep;
    const { setAside } = replay(() => { this.resetDoc(); index?.clear(); return this.doc; }, this.record, snap, [...accepted, ...pending], LOAD_ORIGIN,
      index ? (seq, ranges, before) => { for (const [client, [from, to]] of ranges) { const at = Math.max(from, before.get(client) ?? 0); if (to > at) index.record(client, at, seq ?? Infinity); } } : undefined);
    this.keep = null;
    if (!snap) setAside.unshift({ seq: 0, id: 'snapshot', author: null, code: 'bad-snapshot', detail: 'The log holds no starting state for this epoch.' });
    if (snap) this.seenSeq = Math.max(this.seenSeq, snap.seq);
    for (const e of accepted) this.seenSeq = Math.max(this.seenSeq, e.seq!);
    this.noteSetAside(setAside);
  }

  /**
   * What a replay set aside. On a replica, anything of the accepted state that could not be applied makes the next sync
   * ask the host for its whole state, which replaces it; the host has no one to ask, and its report says what is missing.
   */
  private noteSetAside(list: SetAside[]): void {
    this.setAsideList = list;
    this.accCache = null;
    if (this.sequence) return;
    const accepted = list.find((e) => e.seq !== null);
    if (accepted && !this.stall.stalled) this.stall = { ...this.stall, seq: accepted.seq!, needSnapshot: true, detail: `The log holds an entry that could not be applied (${accepted.code}): ${accepted.detail}` };
  }

  /** What the last replay of the log could not apply, with a code and the reason: empty when the log replayed whole. */
  setAside(): SetAside[] { return this.setAsideList.map((e) => ({ ...e })); }

  /**
   * The state vector of the accepted state up to the cursor: the log's snapshot, widened by each accepted entry at or
   * below the cursor in sequence order. Never what is above the cursor: an update of this device's acknowledged at a
   * higher sequence (before the entries between) is not in the host's snapshot at a lower sequence, and naming it would
   * make the host leave it out of that snapshot, so this replica could not rebuild the state at the snapshot's sequence.
   * Only a range that starts within what is already counted widens it, so it may claim less than is held, never more.
   */
  private acceptedSvNow(): Map<number, number> {
    const epoch = this.record.epoch, snap = this.log.snapshot(epoch), cursor = this.cursor, snapSeq = snap?.seq ?? -1;
    const skipped = new Set(this.setAsideList.map((e) => `${e.seq}\0${e.id}`));
    let c = this.accCache;
    if (!c || c.epoch !== epoch || c.snapSeq !== snapSeq) {
      c = { epoch, snapSeq, through: snapSeq, sv: snap && !skipped.has(`${snap.seq}\0snapshot`) ? stateVectorOf(snap.update) : new Map() };
      this.accCache = c;
    }
    if (cursor > c.through) {
      for (const e of this.log.read(epoch, c.through)) {
        if (e.seq! > cursor) break;
        if (!skipped.has(`${e.seq}\0${e.id}`)) widen(c.sv, rangesOf(e.update));
      }
      c.through = cursor;
    }
    return new Map(c.sv);
  }

  private resetDoc(): void {
    for (const um of this.undoers.values()) um.destroy();
    this.undoers.clear();
    this.origins.clear();
    this.doc?.destroy();
    this.doc = emptyDoc();
    this.ytext = this.doc.getText(TEXT_NAME);
    this.cachedHash = null;
    this.pairStarts.clear();
    // Before Yjs collects deleted text it is read once for where its surrogate pairs were, so the cut check still knows.
    this.doc.gcFilter = (item) => {
      if (this.keep?.(item)) return false;
      if (item.content instanceof Y.ContentString) {
        const str = item.content.str;
        for (let i = 0; i < str.length; i++) {
          const c = str.charCodeAt(i);
          if (c >= 0xd800 && c <= 0xdbff) { let set = this.pairStarts.get(item.id.client); if (!set) { set = new Set(); this.pairStarts.set(item.id.client, set); } set.add(item.id.clock + i); }
        }
      }
      return true;
    };
    this.doc.on('update', (update: Uint8Array) => {
      this.changed = true;
      this.cachedHash = null;
      this.captured?.push(update);
    });
  }

  private integrate(update: Uint8Array, origin: unknown): void {
    Y.applyUpdate(this.doc, update, origin);
  }

  /** The live document's state vector as a map, read from the store without encoding it. */
  private svMap(): Map<number, number> {
    const sv = new Map<number, number>();
    for (const [client, structs] of this.doc.store.clients) { const last = structs[structs.length - 1]; if (last) sv.set(client, last.id.clock + last.length); }
    return sv;
  }

  get epoch(): number { return this.record.epoch; }
  /** The durable sync cursor: what to ask the host for next (`SyncRequest.afterSeq`). */
  get cursor(): number { return this.log.cursor(this.record.epoch); }
  /** The newest project sequence this replica has seen or assigned; a host compacts up to it. */
  get lastSeq(): number { return this.seenSeq; }
  get heldCount(): number { return this.held.size; }
  /** How many times the live document was rebuilt from the log since this session opened. */
  get rebuildCount(): number { return this.rebuilds; }
  text(): string { return this.ytext.toString(); }
  hash(): string { return (this.cachedHash ??= textHash(this.text())); }
  /** The live state vector (this replica's unsent work included). A sync request uses `syncRequest()` instead. */
  stateVector(): Uint8Array { return Y.encodeStateVector(this.doc); }
  /** The whole state, for a host's compaction or a joiner's snapshot. */
  encodeState(): Uint8Array { return Y.encodeStateAsUpdate(this.doc); }
  /** The Yjs text, for a relative position or a read. Never write to it directly: writes go through `edit`. */
  get yText(): Y.Text { return this.ytext; }
  get yDoc(): Y.Doc { return this.doc; }

  syncState(): DocumentSyncState {
    if (this.record.state === 'versioned-only') return 'versioned-only';
    return this.log.pending(this.record.epoch).length ? 'pending-sync' : 'accepted';
  }

  /** What the held queue keeps: updates, their kept cost (bytes and summaries), and how many summaries were looked at. */
  heldStats(): { count: number; cost: number; checks: number } {
    return { count: this.held.size, cost: this.held.cost, checks: this.held.checks };
  }

  /** The record of deletions undo reads: claims kept, ranges whose deleter is unknown here, rebuilds so far. */
  historyStats(): { claims: number; uncertainRanges: number; rebuilds: number } {
    return { claims: this.claims.size, uncertainRanges: this.claims.uncertainRanges, rebuilds: this.rebuilds };
  }

  private undoerFor(key: string): Y.UndoManager {
    let um = this.undoers.get(key);
    if (!um) {
      const origin = new AuthorOrigin(key);
      this.origins.set(key, origin);
      // captureTimeout 0: every transaction is its own undo step, so undo never depends on how fast someone typed.
      um = new Y.UndoManager(this.ytext, { trackedOrigins: new Set([origin]), captureTimeout: 0 });
      this.undoers.set(key, um);
    }
    return um;
  }

  /** The origin this replica uses for an actor, made on first use with the actor's own UndoManager. */
  originOf(actor: DocActor): AuthorOrigin {
    const key = actorKey(actor);
    this.undoerFor(key);
    return this.origins.get(key)!;
  }

  /**
   * Adopts a newer record of the same epoch (a rename, a delete or restore, a new client id). A record can come from the
   * host, a peer, so it is checked and never throws: one that goes backwards, or changes or drops a client assignment
   * the epoch already gave out, or changes the starting text, is refused and the current record kept (record.ts,
   * `checkSuccession`). A record at the same revision is taken to be the one already held.
   *
   * No record can make later honest records unacceptable (third fix pass): a record may advance the revision only by the
   * changes it visibly records plus `MAX_REVISION_STEP` (a jump past that is refused as `revision-jump`), and a record at
   * or below the current revision that is a valid successor still contributes the client assignments it adds (they are
   * append-only, so they can only be news), while its other fields wait until a record passes the current revision. So a
   * replica is never kept from the client ids it needs to apply accepted updates.
   */
  adopt(next: DocumentRecord): AdoptResult {
    const cur = this.record;
    if (!next || typeof next !== 'object') return { status: 'refused', code: 'malformed', detail: 'The record is not a record.' };
    if (next.docId !== cur.docId) return { status: 'refused', code: 'other-document', detail: 'The record is of another document.' };
    if (next.epoch !== cur.epoch) return { status: 'refused', code: 'other-epoch', detail: 'An epoch change goes through rotate().' };
    if (!Number.isSafeInteger(next.revision)) return { status: 'refused', code: 'malformed', detail: 'The record has no revision.' };
    if (next.revision <= cur.revision) {
      const longer = Array.isArray(next.clients) && next.clients.length > cur.clients.length && !checkSuccession(cur, next);
      if (longer) { this.record = { ...cur, clients: next.clients }; this.stall = freshStall(); return { status: 'adopted' }; }
      if (next.revision === cur.revision) return { status: 'unchanged' };
      return { status: 'refused', code: 'older-revision', detail: `The record is revision ${next.revision}; this replica already holds revision ${cur.revision}.` };
    }
    const problem = checkSuccession(cur, next);
    if (problem) return { status: 'refused', code: problem.code, detail: problem.detail };
    const allowed = changesBetween(cur, next) + MAX_REVISION_STEP;
    if (next.revision - cur.revision > allowed) return { status: 'refused', code: 'revision-jump', detail: `The record moves the revision from ${cur.revision} to ${next.revision}, more than the ${allowed} its changes allow.` };
    this.record = next;
    // A client id this replica lacked may be what kept an accepted entry from applying: try again from scratch.
    this.stall = freshStall();
    return { status: 'adopted' };
  }

  // ---------------------------------------------------------------- receiving

  /**
   * Accepts, holds or rejects an authenticated update. A rejected update becomes a draft for its author, never merged.
   * Never throws for anything a peer can put in the update.
   *
   * A project sequence on the input means the host already accepted the update (it came back in a sync reply): it is
   * judged only on identity and integrity, as the host applied it. On the host itself only its own log assigns
   * sequences, so a sequence a peer supplies is ignored there: the write check and the tombstone apply as to any update.
   */
  receive(input: AuthenticatedUpdate): ReceiveResult {
    this.expireHeld();
    const r = this.record;
    if (input.docId !== r.docId) return { status: 'refused', code: 'wrong-document', detail: 'The update is for another document.' };
    if (input.epoch > r.epoch) return { status: 'refused', code: 'future-epoch', detail: 'The update is for an epoch this replica has not reached; adopt the newer record first.' };
    if (input.epoch < r.epoch) return this.reject(input, 'stale-epoch', 'The document started a new epoch; this change was made against the earlier one.', this.retired.get(input.epoch) ?? null);
    const accepted = !this.sequence && isSeq(input.seq);
    if (!accepted) {
      if (r.state === 'deleted') return this.reject(input, 'deleted', 'The document was deleted while this change was being made.', this.encodeState(), 'restore-or-keep-draft');
      if (r.state === 'versioned-only') return this.reject(input, 'versioned-only', 'The document is shared as versions only and is not edited live.', null);
      if (!this.access.canWrite(input.actor, r)) return this.reject(input, 'forbidden', 'The author may not edit this document.', this.encodeState());
      if (this.overStrikes(input.actor.personId)) return { status: 'refused', code: 'rate-limited', detail: 'This person\'s updates caused too many rebuilds recently; they are refused for now.' };
    }
    const inspected = inspectUpdate(input.update);
    if (!inspected.ok) return this.reject(input, 'malformed', inspected.detail, null);
    const key = actorKey(input.actor);
    // An accepted entry is checked against the ids its author held at its own sequence, and not under the record's
    // current format: the host applied it under the rules of its time.
    const owned = accepted ? clientIdsInForce(r, key, input.seq!) : clientIdsOf(r, key);
    const content = checkContent(inspected.shape, r, owned, { lineEnds: !accepted });
    if (!content.ok) return this.reject(input, content.code, content.detail, content.code === 'malformed' ? null : this.encodeState());
    // Bytes already logged for this author need nothing more, and record nothing more: no work for a resend.
    const id = bytesHash(input.update);
    const same = this.log.find(r.epoch, id).filter((e) => actorKey(e.author) === key);
    if (accepted) {
      const mine = same.find((e) => e.seq === null);
      if (mine) { this.acceptOwn(mine, input.seq!, 'logged', true); return { status: 'duplicate', acceptedSeq: input.seq!, containedAt: null, released: [] }; }
      if (same.length) { this.seenSeq = Math.max(this.seenSeq, input.seq!); return { status: 'duplicate', acceptedSeq: same[0]!.seq ?? input.seq!, containedAt: null, released: [] }; }
    } else if (same.length) {
      return { status: 'duplicate', acceptedSeq: same.find((e) => e.seq !== null)?.seq ?? null, containedAt: this.containedAt(), released: [] };
    }
    const deps = analyseDependencies(inspected.shape, this.svMap());
    if (deps.status === 'malformed') return this.reject(input, 'malformed', deps.detail, null);
    if (deps.status === 'missing') return this.hold(input, deps, `${key}\0${id}`);
    return this.applyChecked(input, inspected.shape, accepted, key);
  }

  /** On the host, the sequence whose state holds whatever it already has. */
  private containedAt(): number | null { return this.sequence ? this.seenSeq : null; }

  private hold(input: AuthenticatedUpdate, deps: Extract<DependencyAnalysis, { status: 'missing' }>, dedupe: string): ReceiveResult {
    // A resend of an update already waiting is the same update: held once, so one stuck update cannot fill a budget.
    const over = this.held.hold({ ...input, update: input.update.slice() }, input.update.byteLength, input.actor.personId, deps.required, this.svMap(), this.clock?.() ?? null, dedupe);
    if (over) return { status: 'refused', code: 'held-full', detail: `Not held: ${over}. Send what it builds on first, then send it again.` };
    return { status: 'held', missing: deps.detail };
  }

  private applyChecked(input: AuthenticatedUpdate, shape: UpdateShape, accepted: boolean, key: string): ReceiveResult {
    const sv = this.svMap();
    // Before anything is applied: text this replica holds may only be repeated exactly, and every new item must land in
    // the same place on every replica (references.ts). An update not yet accepted may not cut a character either.
    const copy = checkCopies(this.doc.store, shape, sv);
    if (copy) return this.reject(input, 'malformed', copy.detail, null);
    const runs = newRuns(shape, sv);
    const refs = checkReferences(this.doc, this.ytext, shape, sv, runs, { cuts: !accepted, pairStarts: this.pairStarts }) ?? (this.sequence && !accepted ? checkGaps(this.doc, this.ytext, runs, sv, this.seqIndex) : null);
    if (refs) return this.reject(input, 'malformed', refs.detail, null);
    const origin = this.originOf(input.actor);
    this.changed = false;
    // Structs already held are cut off before applying (Yjs would still split text at their origins), and the log keeps
    // exactly the bytes that were applied, so a replay does what the live document did.
    const { bytes, problem } = this.integrateChecked(input.update, shape, origin, runs, this.offenderMark(key), !!this.sequence && !accepted);
    if (problem) {
      if (!accepted) this.strike(input.actor, problem);
      return this.reject(input, 'malformed', problem, null);
    }
    const changed = this.changed;
    // Nothing new on the host: a resend in other bytes, or a deletion of text already deleted. It is not logged, so it
    // is nobody's deletion and cannot block or redirect anyone's undo.
    if (!changed && !accepted) return { status: 'duplicate', acceptedSeq: null, containedAt: this.containedAt(), released: [] };
    // A replica mirrors every entry the host accepted, changed here or not, so its deletions are claimed in the host's order.
    const seq = accepted ? input.seq! : this.nextSeq();
    const entry = this.log.append({ docId: this.record.docId, epoch: this.record.epoch, author: input.actor, update: bytes, seq });
    this.claims.record(shape.ds, key, seq, entry.id);
    if (this.sequence && seq !== null) for (const r of runs) this.seqIndex.record(r.client, r.from, seq);
    if (accepted) this.seenSeq = Math.max(this.seenSeq, seq!);
    if (changed) this.noteChange(input.actor.personId);
    const released = this.releaseHeld(shape.ranges.keys());
    return { status: 'applied', entry, released };
  }

  /** What to put back for an actor if the change about to run fails: their stacks as they are now. */
  private offenderMark(key: string): Offender {
    const um = this.undoers.get(key);
    return { key, undo: um ? { ref: um.undoStack, len: um.undoStack.length } : null, redo: um ? { ref: um.redoStack, len: um.redoStack.length } : null };
  }

  /**
   * Applies a checked update, trimmed of what is held, and returns the bytes applied. If Yjs throws, leaves any of the
   * update's structs unintegrated, or places a new item after its right origin (which the checks are meant to make
   * impossible), the document is rebuilt from the log, so the live document never differs from what the log holds.
   */
  private integrateChecked(update: Uint8Array, shape: UpdateShape, origin: unknown, runs: NewRun[] | null, offender: Offender | null, ownGaps = false): { bytes: Uint8Array; problem: string | null } {
    const applied = applyTrimmed(this.doc, update, shape, origin, (bytes, o) => this.integrate(bytes, o));
    const problem = applied.problem ?? (runs ? orderHolds(this.doc, this.ytext, runs) ?? (ownGaps ? ownTextInGaps(this.doc, runs) : null) : null);
    if (problem) this.rebuild(offender);
    return { bytes: applied.bytes, problem };
  }

  /**
   * Rebuilds the live document from the log alone: the accepted state, then this device's unsent updates. It is the last
   * resort, after a check missed something, and how a refused update leaves this replica. Undo histories are kept: stack
   * items name text by id, so they move to the new document, and the deleted text they would restore is kept from garbage
   * collection while it is rebuilt. Only the offender's history loses the failed change (it is put back as it was before
   * it), a stack item that wrote any of `dropped` (a refused update's text) goes, and any stack item that no longer
   * describes the rebuilt text (it names text the log does not hold, or deletions the log does not make) is dropped.
   * Held updates and the record of deletions are kept.
   */
  private rebuild(offender: Offender | null = null, dropped: Map<number, [number, number]> | null = null): void {
    this.rebuilds++;
    const kept = new Map<string, { undo: StackItem[]; redo: StackItem[] }>();
    const wrote = (item: StackItem): boolean => !!dropped && [...item.insertions.clients].some(([client, ranges]) => { const d = dropped.get(client); return !!d && ranges.some((r) => r.clock < d[1] && r.clock + r.len > d[0]); });
    for (const [key, um] of this.undoers) {
      if (offender && key === offender.key) kept.set(key, { undo: offender.undo ? offender.undo.ref.slice(0, offender.undo.len) : [], redo: offender.redo ? offender.redo.ref.slice(0, offender.redo.len) : [] });
      else kept.set(key, { undo: [...um.undoStack], redo: [...um.redoStack] });
    }
    for (const stacks of kept.values()) { stacks.undo = stacks.undo.filter((i) => !wrote(i)); stacks.redo = stacks.redo.filter((i) => !wrote(i)); }
    const protect = mergedRanges([...kept.values()].flatMap((s) => [...s.undo, ...s.redo]).flatMap((item) => [...item.deletions.clients]));
    this.doc.clientID = PARKED_CLIENT_ID;
    this.captured = null;
    this.replayLog((item) => inRanges(protect.get(item.id.client), item.id.clock, item.id.clock + item.length, true));
    for (const [key, stacks] of kept) {
      const um = this.undoerFor(key);
      um.undoStack = stacks.undo.filter((item) => this.describes(item));
      um.redoStack = stacks.redo.filter((item) => this.describes(item));
    }
  }

  /** Whether a stack item still describes the document: every id it names is here, and everything it deleted is deleted. */
  private describes(item: StackItem): boolean {
    const store = this.doc.store;
    for (const [client, ranges] of item.insertions.clients) for (const r of ranges) if (Y.getState(store, client) < r.clock + r.len) return false;
    for (const [client, ranges] of item.deletions.clients) {
      for (const r of ranges) {
        if (!(r.len > 0)) continue;
        if (Y.getState(store, client) < r.clock + r.len) return false;
        const structs = store.clients.get(client)!;
        for (let i = Y.findIndexSS(structs, r.clock); i < structs.length && structs[i]!.id.clock < r.clock + r.len; i++) if (!structs[i]!.deleted) return false;
      }
    }
    return true;
  }

  /** A strike lapses after `window` accepted changes, or after `windowMs` of the session's clock, whichever comes first. */
  private live(s: Strike): boolean {
    if (this.appliedCount - s.at >= this.rebuildLimits.window) return false;
    const windowMs = this.rebuildLimits.windowMs, now = this.clock?.() ?? null;
    return !(windowMs !== null && windowMs !== undefined && s.ms !== null && now !== null && now - s.ms >= windowMs);
  }

  private strike(actor: DocActor, detail: string): void {
    const person = actor.personId;
    const list = (this.strikes.get(person) ?? []).filter((s) => this.live(s));
    list.push({ at: this.appliedCount, ms: this.clock?.() ?? null });
    this.strikes.set(person, list);
    try { this.onStrike?.({ personId: person, actor, count: list.length, detail }); } catch { /* the caller's handler must not break the session */ }
  }

  private recentStrikes(personId: string): number {
    return (this.strikes.get(personId) ?? []).filter((s) => this.live(s)).length;
  }

  private overStrikes(personId: string): boolean { return this.recentStrikes(personId) >= this.rebuildLimits.perPerson; }

  /** Rebuilds this person's updates caused within the window. */
  strikeCount(personId: string): number { return this.recentStrikes(personId); }

  /** Clears a person's strikes, so their updates are taken again. */
  forgiveStrikes(personId: string): void { this.strikes.delete(personId); }

  /**
   * One accepted change of a person's: counts toward the rebuild window, and ages that person's own held updates. A
   * change released from the hold does not age them: releasing a long chain of one person's updates is old work arriving,
   * not that person moving on, and counting it would evict the end of the chain while the start is being applied.
   */
  private noteChange(personId: string): void {
    this.appliedCount++;
    if (this.releasing) return;
    const out = this.held.noteOwnChange(personId);
    if (out.length) this.evict(out, `Its author made ${this.heldLimits.maxOwnChanges} accepted changes while what it builds on never arrived.`);
  }

  private expireHeld(): void {
    if (!this.clock || !this.held.size) return;
    const out = this.held.expire(this.clock());
    if (out.length) this.evict(out, 'What it builds on did not arrive in time.');
  }

  private evict(out: Array<Held<AuthenticatedUpdate>>, detail: string): void {
    const base = this.encodeState();
    for (const h of out) {
      const r = this.reject(h.item, 'evicted', detail, base);
      if (r.status === 'rejected') this.evicted.push(r.draft);
    }
  }

  /** Drafts of held updates evicted since the last call, for the engine to return to their authors. */
  takeEvicted(): DocumentDraft[] {
    const out = this.evicted;
    this.evicted = [];
    return out;
  }

  private nextSeq(): number | null {
    if (!this.sequence) return null;
    const seq = this.sequence();
    this.seenSeq = Math.max(this.seenSeq, seq);
    return seq;
  }

  /**
   * Applies held updates whose requirements the document now meets, each in its own transaction, until none can move.
   * Only the updates waiting on the clients that advanced are looked at (held.ts).
   */
  private releaseHeld(advanced: Iterable<number> | 'all'): ReceiveResult[] {
    if (!this.held.size) return [];
    if (this.releasing) {
      // One loop releases everything; an update released inside it only reports what it advanced.
      if (advanced === 'all') this.advancedWhileReleasing = 'all';
      else if (this.advancedWhileReleasing !== 'all') for (const c of advanced) this.advancedWhileReleasing.add(c);
      return [];
    }
    this.releasing = true;
    const out: ReceiveResult[] = [];
    try {
      for (let ready = this.held.ready(this.svMap(), advanced); ready.length;) {
        this.advancedWhileReleasing = new Set();
        for (const h of ready) out.push(this.receive(h.item));
        ready = this.held.ready(this.svMap(), this.advancedWhileReleasing);
      }
    } finally {
      this.releasing = false;
      this.advancedWhileReleasing = new Set();
    }
    return out;
  }

  private reject(input: AuthenticatedUpdate, reason: DraftReason, detail: string, base: Uint8Array | null, choice: DocumentDraftInfo['choice'] = 'keep-draft'): ReceiveResult {
    // The draft keeps the text before and after the change, so restoring it is a merge of that change into whatever the
    // text is by then (`restoreDraft`), never a resend of these bytes.
    const draft: DocumentDraft = {
      id: draftId(reason, input.update),
      docId: this.record.docId,
      epoch: input.epoch,
      author: input.actor,
      reason,
      detail,
      text: base ? projectText(base, input.update) : null,
      base: base ? stateText(base) : null,
      choice,
      update: input.update.slice(),
    };
    return { status: 'rejected', reason, detail, draft };
  }

  // ---------------------------------------------------------------- local changes

  /** The client id this replica writes with for an actor, or null until the record gives it one. */
  writerClient(actor: DocActor): number | null {
    const key = actorKey(actor);
    return this.record.clients.find((c) => c.actorKey === key && c.writer === this.writer)?.clientId ?? null;
  }

  private guardLocal(actor: DocActor): (LocalResult & { status: 'refused' }) | number {
    if (this.record.state !== 'live') return { status: 'refused', code: 'not-live', detail: `The document is ${this.record.state}.` };
    if (!this.access.canWrite(actor, this.record)) return { status: 'refused', code: 'forbidden', detail: 'This actor may not edit the document.' };
    const client = this.writerClient(actor);
    if (client === null) return { status: 'refused', code: 'no-client-id', detail: 'The record gives this actor no client id on this replica yet.' };
    return client;
  }

  /**
   * Runs one attributed transaction for an actor and logs what it changed (pending until the host accepts it).
   *
   * What the transaction wrote is checked in the document itself, since Yjs's update encoding would hide it. A lone
   * surrogate (which the encoding turns into U+FFFD, so peers would hold other text) refuses the change, and the document
   * is rebuilt from the log. A CR in a document held as LF text is never written: the change is taken back the same way
   * and made again with its line ends normalised to LF (every replica would refuse an update holding a CR, even a
   * deleted one). If the change throws, the document is rebuilt from the log and the error goes on to the caller: a
   * half-applied change never stays. A rebuild keeps everyone's undo history but the failed change itself.
   */
  private local(actor: DocActor, client: number, run: () => void, offender?: Offender): LocalResult {
    const key = actorKey(actor), mark = offender ?? this.offenderMark(key);
    const updates: Uint8Array[] = [];
    const before = Y.getState(this.doc.store, client);
    this.captured = updates;
    this.doc.clientID = client;
    let written: string[], cut = false;
    // Where the change split existing text, read before Yjs merges the pieces again.
    const watch = (tr: Y.Transaction): void => { if (!cut) cut = splitAPair(this.doc.store, tr._mergeStructs.filter((s): s is Y.Item => s instanceof Y.Item)); };
    this.doc.on('afterTransaction', watch);
    try {
      run();
      written = this.writtenSince(client, before);
    } catch (err) {
      this.doc.off('afterTransaction', watch);
      this.rebuild(mark);
      throw err;
    } finally {
      this.doc.off('afterTransaction', watch);
      this.doc.clientID = PARKED_CLIENT_ID;
      this.captured = null;
    }
    if (!written.every(isWellFormed)) {
      this.rebuild(mark);
      return { status: 'refused', code: 'unsupported-content', detail: 'The change holds a lone surrogate, which no file can store faithfully.' };
    }
    if (cut) {
      this.rebuild(mark);
      return { status: 'refused', code: 'unsupported-content', detail: 'The change falls inside a character (between the two halves of a surrogate pair) and would cut it in two.' };
    }
    if (heldAsLf(this.record.format) && written.some((s) => s.includes('\r'))) {
      const wanted = toLf(this.text());
      this.rebuild(mark);
      return this.applyEdits(actor, diffText(this.text(), wanted));
    }
    if (!updates.length) return { status: 'unchanged' };
    const update = updates.length === 1 ? updates[0]! : Y.mergeUpdates(updates);
    const seq = this.nextSeq();
    const entry = this.log.append({ docId: this.record.docId, epoch: this.record.epoch, author: actor, update, seq });
    this.claims.record(Y.decodeUpdate(update).ds.clients, key, seq, entry.id);
    if (seq !== null) for (const [c, [from]] of rangesOf(update)) this.seqIndex.record(c, from, seq);
    this.noteChange(actor.personId);
    this.releaseHeld([client]);
    return { status: 'applied', entry, update };
  }

  /** The strings a writer created since a clock, read from the document's own structs (newest first). */
  private writtenSince(client: number, clock: number): string[] {
    const structs = this.doc.store.clients.get(client) ?? [];
    const out: string[] = [];
    for (let i = structs.length - 1; i >= 0; i--) {
      const s = structs[i]!;
      if (s.id.clock + s.length <= clock) break;
      if (s instanceof Y.Item && s.content instanceof Y.ContentString) out.push(s.content.str.slice(Math.max(0, clock - s.id.clock)));
    }
    return out;
  }

  /** A local change by an actor, as one transaction under that actor's origin and client id. */
  edit(actor: DocActor, change: (text: Y.Text) => void): LocalResult {
    const client = this.guardLocal(actor);
    if (typeof client !== 'number') return client;
    const origin = this.originOf(actor);
    return this.local(actor, client, () => this.doc.transact(() => change(this.ytext), origin));
  }

  /**
   * Applies ascending, non-overlapping edits as one transaction, refused as `moved` if the text is not the expected one.
   * In a document held as LF text the inserted text's line ends are normalised to LF first.
   */
  applyEdits(actor: DocActor, edits: readonly TextEdit[], expectHash?: string): LocalResult {
    if (expectHash !== undefined && expectHash !== this.hash()) return { status: 'moved', currentHash: this.hash() };
    const length = this.ytext.length;
    let at = 0;
    for (const e of edits) {
      if (e.from < at || e.to < e.from || e.to > length) throw new Error('edits overlap or fall outside the text');
      at = e.to;
    }
    if (!edits.every((e) => isWellFormed(e.insert))) return { status: 'refused', code: 'unsupported-content', detail: 'The change holds a lone surrogate, which no file can store faithfully.' };
    const lf = heldAsLf(this.record.format);
    return this.edit(actor, (t) => {
      for (let i = edits.length - 1; i >= 0; i--) {
        const e = edits[i]!;
        if (e.to > e.from) t.delete(e.from, e.to - e.from);
        if (e.insert) t.insert(e.from, lf ? toLf(e.insert) : e.insert);
      }
    });
  }

  /**
   * Undoes the actor's own most recent change on this replica, never anyone else's. A deletion is restored only where
   * this actor was the first to delete the text in the host's order (attribution.ts): a deletion another author made
   * first stays deleted. If nothing of the most recent change can be undone (its text was changed by others since, or
   * the deletion was someone else's first), the undo is refused as `undo-blocked` and that change leaves the history;
   * it never falls through to an older change in the same call.
   */
  undo(actor: DocActor): LocalResult { return this.history(actor, 'undo'); }
  redo(actor: DocActor): LocalResult { return this.history(actor, 'redo'); }

  private history(actor: DocActor, kind: 'undo' | 'redo'): LocalResult {
    const client = this.guardLocal(actor);
    if (typeof client !== 'number') return client;
    const key = actorKey(actor), um = this.undoers.get(key);
    const stack = um ? (kind === 'undo' ? um.undoStack : um.redoStack) : [];
    if (!um || !stack.length) return { status: 'refused', code: 'nothing-to-undo', detail: `Nothing of this actor's to ${kind}.` };
    // If the change fails, the rebuild puts both stacks back exactly as they are now.
    const mark: Offender = { key, undo: { ref: um.undoStack, len: um.undoStack.length }, redo: { ref: um.redoStack, len: um.redoStack.length } };
    const top = stack[stack.length - 1]!, rest = stack.slice(0, -1);
    top.deletions = toDeleteSet(this.claims.ownedBy(top.deletions.clients, key));
    // Yjs pops stack items until one changes something. Given only this one, it cannot fall through to an older change.
    if (kind === 'undo') um.undoStack = [top]; else um.redoStack = [top];
    let result: LocalResult;
    try {
      result = this.local(actor, client, () => { if (kind === 'undo') um.undo(); else um.redo(); }, mark);
    } finally {
      if (this.undoers.get(key) === um) {
        if (kind === 'undo') um.undoStack = [...rest, ...um.undoStack]; else um.redoStack = [...rest, ...um.redoStack];
      }
    }
    if (result.status === 'unchanged') return { status: 'refused', code: 'undo-blocked', detail: `Nothing of this actor's most recent ${kind === 'undo' ? 'change' : 'undone change'} can be ${kind}ne without changing other authors' work; it was left out of the history.` };
    return result;
  }

  /**
   * A deliberate change against a stated revision (BRIEF 7.1): formatting, replace-all, a refactor, an accepted agent
   * patch, an external save, a conflict resolution. It is one attributed transaction. If the text moved since the
   * revision, changes that do not overlap merge; overlapping ones become a conflict proposal and nothing is applied.
   *
   * The format guard: a change whose result is already the current text does nothing (two devices formatting the same
   * text cannot apply it twice), and a format that would turn the text back into what an earlier format started from is
   * refused (two devices with different formatter settings cannot rewrite each other's output forever).
   *
   * Text with a lone surrogate is refused; in a document held as LF text the proposed text's line ends become LF.
   */
  proposeChange(change: ProposedChange): ChangeResult {
    if (!isWellFormed(change.base.text) || !isWellFormed(change.proposed)) return { status: 'refused', code: 'unsupported-content', detail: 'The text holds a lone surrogate, which no file can store faithfully.' };
    if (textHash(change.base.text) !== change.base.hash) return { status: 'refused', code: 'baseline-mismatch', detail: 'The stated revision\'s text does not match its hash.' };
    const proposed = heldAsLf(this.record.format) ? toLf(change.proposed) : change.proposed;
    const current = this.text(), currentHash = this.hash(), proposedHash = textHash(proposed);
    if (proposedHash === currentHash) return { status: 'unchanged' };
    if (change.kind === 'format' && !this.formatGuard.allows(change.base.hash, proposedHash)) return { status: 'refused', code: 'format-cycle', detail: 'This format would undo an earlier format of the same text; the formatter settings on two devices disagree.' };
    let target = proposed, status: 'applied' | 'merged' = 'applied';
    if (change.base.hash !== currentHash) {
      const merged = merge3(change.base.text, current, proposed);
      if (!merged.clean) {
        const origin = change.origin ?? { kind: change.actor.agent ? 'agent' : 'person', actor: change.actor, tool: null };
        return { status: 'conflict', proposal: conflictProposal({ docId: this.record.docId, epoch: this.record.epoch, base: change.base.text, current, proposed, origin, taskId: change.taskId ?? null, merge: merged, reason: 'revision-moved' }) };
      }
      target = merged.text;
      status = 'merged';
      if (target === current) return { status: 'unchanged' };
    }
    const result = this.applyEdits(change.actor, diffText(current, target), currentHash);
    if (result.status !== 'applied') {
      if (result.status === 'unchanged') return { status: 'unchanged' };
      if (result.status === 'refused' && result.code !== 'nothing-to-undo' && result.code !== 'undo-blocked') return { status: 'refused', code: result.code, detail: result.detail };
      throw new Error('the text moved during one synchronous change');
    }
    if (change.kind === 'format') this.formatGuard.record(change.base.hash, proposedHash);
    return { status, result };
  }

  /** Applies a conflict resolution as the deciding person's change, merged again if the text moved since the proposal. */
  applyResolution(resolution: ConflictResolution): ChangeResult {
    if (resolution.resultText === null) return { status: 'unchanged' };
    return this.proposeChange({ actor: resolution.by, kind: 'resolution', base: { text: resolution.proposal.current.text, hash: resolution.proposal.current.hash }, proposed: resolution.resultText, origin: { kind: 'person', actor: resolution.by, tool: null } });
  }

  // ---------------------------------------------------------------- sync

  /**
   * What to send the host: this replica's epoch, the state vector of what it has durably accepted (never its unsent
   * work), its cursor, and `full` when it cannot apply an accepted entry and needs the host's whole state.
   */
  syncRequest(): SyncRequest {
    const req: SyncRequest = { epoch: this.record.epoch, stateVector: Y.encodeStateVector(this.acceptedSvNow()), afterSeq: this.cursor };
    if (this.stall.needSnapshot && !this.stall.stalled) req.full = true;
    return req;
  }

  /** Whether this replica keeps up with the host, is working through a block, or is stalled and has stopped asking. */
  syncHealth(): SyncHealth {
    const s = this.stall;
    if (s.stalled) return { state: 'stalled', blockedAt: s.seq, detail: s.detail };
    if (s.seq >= 0) return { state: 'catching-up', blockedAt: s.seq, syncs: s.syncs, snapshots: s.snapshots, detail: s.detail };
    return { state: 'ok' };
  }

  /** Lets a stalled replica try again (after the host or the record changed). */
  resetSync(): void { this.stall = freshStall(); }

  /**
   * What a recipient is missing, after the read check: a snapshot when it is behind the log's compaction point (trimmed
   * to what its accepted state vector lacks), then the accepted updates after its sequence, each with its author. With
   * `full`, the host's whole current state as the snapshot. The request comes from a peer and is read defensively.
   */
  missingFor(recipient: { personId: PersonId; deviceId: DeviceId }, req: SyncRequest, limit = 10_000): SyncReply {
    const r = this.record;
    if (!this.access.canRead(recipient, r)) return { status: 'unavailable' };
    if (r.state === 'deleted') return { status: 'deleted' };
    const epoch = req && typeof req.epoch === 'number' ? req.epoch : -1, after = req && isSeq(req.afterSeq) ? req.afterSeq : 0;
    if (epoch < r.epoch) return { status: 'epoch-changed', epoch: r.epoch };
    if (epoch > r.epoch) return { status: 'behind', epoch: r.epoch };
    let snapshot: Uint8Array | null = null, from = after;
    if (req.full === true) {
      snapshot = this.encodeState();
      from = Math.max(after, this.seenSeq);
    } else {
      const snap = this.log.snapshot(r.epoch);
      if (snap && snap.seq > after) {
        let sv: Uint8Array;
        try { Y.decodeStateVector(req.stateVector); sv = req.stateVector; } catch { sv = Y.encodeStateVector(new Y.Doc()); }
        snapshot = Y.diffUpdate(snap.update, sv);
        from = snap.seq;
      }
    }
    // One page from the log's index: the entries after the cursor, and one more to tell whether there are others.
    const page = this.log.read(r.epoch, from, limit + 1);
    const entries = page.slice(0, limit).map((e) => ({ seq: e.seq, author: e.author, update: e.update, id: e.id }));
    const lastSeq = entries.length ? entries[entries.length - 1]!.seq! : Math.max(from, after);
    return { status: 'ok', epoch: r.epoch, snapshot, snapshotSeq: snapshot ? from : null, entries, lastSeq, more: page.length > limit, record: r };
  }

  /**
   * Applies a sync reply from the host: the host's record first (checked, so client ids assigned since this replica's
   * record are known and none is reassigned), its snapshot (checked against the record), then each accepted update.
   * The reply comes from a peer: nothing in it makes this throw, and a malformed one is a coded refusal.
   */
  applySync(reply: SyncReply): ReceiveResult[] {
    if (!reply || typeof reply !== 'object' || reply.status !== 'ok') return [];
    const bad = replyProblem(reply);
    if (bad) { this.noteSync(false, { seq: this.cursor + 1, cannot: true, detail: bad }); return [{ status: 'refused', code: 'bad-reply', detail: bad }]; }
    if (reply.epoch !== this.record.epoch) return [];
    const out: ReceiveResult[] = [];
    if (reply.record && reply.record.docId === this.record.docId && reply.record.epoch === this.record.epoch) {
      const adopted = this.adopt(reply.record);
      if (adopted.status === 'refused') out.push({ status: 'refused', code: 'bad-record', detail: adopted.detail });
    }
    const before = this.cursor;
    if (reply.snapshot) {
      if (this.stall.needSnapshot) { this.stall.needSnapshot = false; this.stall.snapshots++; }
      const failed = this.applySnapshot(reply.snapshot, reply.snapshotSeq);
      if (failed) {
        out.push(failed);
        this.noteSync(false, { seq: reply.snapshotSeq ?? before + 1, cannot: true, detail: failed.detail });
        return out;
      }
    }
    // The cursor moves past each update applied (or already here) in order, and stops before the first one that was not:
    // held, refused or rejected. It never passes an accepted update that was not applied; the next sync asks for it again.
    let cursor = this.cursor, blocked: Blocked | null = null;
    if (reply.snapshot && this.compactionWaits !== null) blocked = { seq: this.compactionWaits, cannot: false, detail: 'The host\'s snapshot is applied but not yet kept in the log: it needs an update of this device\'s that is not acknowledged yet.' };
    for (const e of reply.entries) {
      const result = this.receive({ actor: e.author, docId: this.record.docId, epoch: reply.epoch, update: e.update, seq: e.seq });
      out.push(result);
      if (!blocked && (result.status === 'held' || result.status === 'refused' || result.status === 'rejected')) {
        blocked = { seq: e.seq!, cannot: result.status === 'rejected', detail: result.status === 'held' ? `waiting for ${result.missing}` : result.detail };
      }
      if (!blocked) cursor = Math.max(cursor, e.seq!);
    }
    if (!blocked && !reply.more) cursor = Math.max(cursor, reply.lastSeq);
    if (cursor > this.cursor) this.log.setCursor(this.record.epoch, cursor);
    this.seenSeq = Math.max(this.seenSeq, cursor);
    this.noteSync(this.cursor > before, blocked);
    return out;
  }

  /**
   * Counts a sync that ended blocked. An entry that cannot be applied as sent (rejected), or one that blocks the cursor
   * through STALL_SYNCS syncs, makes the next request ask for the host's whole state. After MAX_FULL_SNAPSHOTS such
   * requests without moving on, the replica is stalled and stops asking; progress or a new record starts it again.
   */
  private noteSync(progressed: boolean, blocked: Blocked | null): void {
    if (!blocked) { this.stall = freshStall(); return; }
    const s = this.stall;
    if (progressed || s.seq !== blocked.seq) { s.seq = blocked.seq; s.syncs = 0; }
    if (progressed) { s.snapshots = 0; s.stalled = false; }
    s.syncs++;
    s.detail = blocked.detail;
    if (blocked.cannot || s.syncs >= STALL_SYNCS) {
      if (s.snapshots >= MAX_FULL_SNAPSHOTS) { s.stalled = true; s.needSnapshot = false; } else if (!s.stalled) s.needSnapshot = true;
    }
  }

  /**
   * A snapshot from the host. It is applied to the live document and kept in the log, merged with the accepted state, so
   * a restart rebuilds from it. This device's unsent updates are never dropped by it: one the snapshot already holds is
   * kept in the log as accepted at the snapshot's sequence (it may have been accepted while its acknowledgement was
   * lost); one it does not hold stays pending and is sent again.
   */
  private applySnapshot(snapshot: Uint8Array, snapshotSeq: number | null): (ReceiveResult & { status: 'refused' }) | null {
    const refuse = (detail: string): ReceiveResult & { status: 'refused' } => ({ status: 'refused', code: 'bad-snapshot', detail: `The host's snapshot is not acceptable: ${detail}` });
    const inspected = inspectUpdate(snapshot);
    if (!inspected.ok) return refuse(inspected.detail);
    const content = checkContent(inspected.shape, this.record, 'any-assigned', { lineEnds: false });
    if (!content.ok) return refuse(content.detail);
    const sv = this.svMap();
    const deps = analyseDependencies(inspected.shape, sv);
    if (deps.status !== 'ready') return refuse(deps.detail);
    const copy = checkCopies(this.doc.store, inspected.shape, sv);
    if (copy) return refuse(copy.detail);
    // A snapshot holds many writers' transactions, so its new items are checked where they landed: each before its right
    // origin, or the document is rebuilt and the snapshot refused.
    const { problem } = this.integrateChecked(snapshot, inspected.shape, SNAPSHOT_ORIGIN, newRuns(inspected.shape, sv), null);
    if (problem) return refuse(problem);
    const epoch = this.record.epoch;
    // The compacted snapshot holds exactly the accepted state at its own sequence. It must stand alone when a restart
    // loads it; if it would not (an accepted entry still needs one of this device's unacknowledged updates the host's
    // snapshot left out), the compaction waits: the cursor stays, and the next sync brings the snapshot again.
    const merged = snapshotSeq !== null ? Y.mergeUpdates([this.acceptedState(epoch, snapshotSeq), snapshot]) : null;
    const standsAlone = merged !== null && (() => { const doc = emptyDoc(); try { return loadSnapshot(doc, this.record, merged, LOAD_ORIGIN) === null; } finally { doc.destroy(); } })();
    this.compactionWaits = snapshotSeq !== null && !standsAlone ? snapshotSeq : null;
    if (snapshotSeq !== null && merged && standsAlone) {
      const knownUpTo = this.cursor;
      this.log.compact({ epoch, seq: snapshotSeq, update: merged });
      // Entries the compaction dropped are no longer missing from this replica: the snapshot holds them.
      this.setAsideList = this.setAsideList.filter((e) => e.seq === null || e.seq > snapshotSeq);
      if (snapshotSeq > this.cursor) this.log.setCursor(epoch, snapshotSeq);
      this.accCache = null;
      const deleted = mergedRanges(inspected.shape.ds), accepted = this.acceptedSvNow();
      for (const p of this.log.pending(epoch)) if (this.holds(p.update, deleted, accepted)) this.acceptOwn(p, snapshotSeq, 'contained', false);
      // Who made the deletions inside the snapshot is not known here: none of them is restored by anyone's undo.
      this.claims.markLearned(inspected.shape.ds, knownUpTo);
      this.seenSeq = Math.max(this.seenSeq, snapshotSeq);
    }
    this.releaseHeld('all');
    return null;
  }

  /** Whether the accepted state (its vector, and the deletions given) already holds everything an update does. */
  private holds(update: Uint8Array, deleted: Map<number, Array<[number, number]>>, accepted: Map<number, number>): boolean {
    for (const [client, [, to]] of rangesOf(update)) if ((accepted.get(client) ?? 0) < to) return false;
    for (const [client, items] of Y.decodeUpdate(update).ds.clients) for (const { clock, len } of items) if (len > 0 && !inRanges(deleted.get(client), clock, clock + len)) return false;
    return true;
  }

  /**
   * One of this device's unsent updates is now accepted, at a sequence: `logged` when the host logged it there,
   * `contained` when the host's state at that sequence already held its effect and nothing was logged for it (its
   * deletions are then nobody's). An acknowledgement at or below the log's compaction point folds the update into the
   * snapshot, since entries there are taken to be inside it: a restart must still find it.
   */
  private acceptOwn(mine: LoggedUpdate, seq: number, how: 'logged' | 'contained', fold: boolean): void {
    const epoch = this.record.epoch, snap = this.log.snapshot(epoch);
    if (fold && snap && seq <= snap.seq) this.log.compact({ ...snap, update: Y.mergeUpdates([snap.update, mine.update]) });
    this.log.accept(mine.localId, seq);
    const key = actorKey(mine.author);
    if (how === 'logged') this.claims.accept(mine.id, key, seq); else this.claims.drop(mine.id, key);
    this.seenSeq = Math.max(this.seenSeq, seq);
  }

  /** This device's unsent updates, oldest first: what goes to the host on reconnect. */
  outbox(): LoggedUpdate[] {
    return this.log.pending(this.record.epoch);
  }

  /**
   * The epoch's accepted state from the log alone (snapshot and accepted updates), without this device's unsent ones, as
   * one update. It is merged as bytes, not replayed: an accepted entry may build on this device's own unsent text (the
   * host took a copy of it before the acknowledgement came back), so it cannot apply without it, and a compaction must
   * still keep it. Entries a replay set aside as unusable are left out.
   */
  private acceptedState(epoch: number, upTo = Infinity): Uint8Array {
    const snap = this.log.snapshot(epoch);
    const skipped = new Set(this.setAsideList.map((e) => `${e.seq}\0${e.id}`));
    const parts = this.log.read(epoch, snap?.seq ?? 0).filter((e) => e.seq! <= upTo && !skipped.has(`${e.seq}\0${e.id}`)).map((e) => e.update);
    if (snap && !skipped.has(`${snap.seq}\0snapshot`)) parts.unshift(snap.update);
    return parts.length ? Y.mergeUpdates(parts) : new Uint8Array([0, 0]);
  }

  /** The log's snapshot and accepted entries (up to `upTo`) replayed on a scratch document, checked as `open` does. */
  private replayScratch(epoch: number, upTo?: number): { doc: Y.Doc; setAside: SetAside[] } {
    const snap = this.log.snapshot(epoch);
    let entries = this.log.read(epoch, snap?.seq ?? 0);
    if (upTo !== undefined) entries = entries.filter((e) => e.seq! <= upTo);
    let doc: Y.Doc | null = null;
    return replay(() => { doc?.destroy(); return (doc = emptyDoc()); }, this.record, snap, entries, LOAD_ORIGIN);
  }

  /**
   * The host refused one of this device's unsent updates (its author lost write access, the document was deleted, its
   * content broke a rule adopted since). The author's draft keeps the update's text, and restoring it applies that text
   * as a new edit (`restoreDraft`), never these bytes again.
   *
   * The writer's numbers stay taken. Yjs numbers each writer's characters in order (clocks); if the refused numbers were
   * given back, the writer's next edit would reuse them, and any copy of the refused update anywhere (a duplicate in
   * flight, a draft resent) would then stand for other text than the next edit: the host and this replica would disagree
   * for good. So the update is replaced in the log by its placeholder (the same ids and references, content deleted, see
   * `placeholdersOf`), which goes to the host in its place; this device's later unsent updates, which may refer to the
   * refused text, are kept after it in the same order and so stay valid: rebased onto the placeholder, they are sent as
   * they are, and land where they were typed. The document is rebuilt from what the host accepted plus the unsent updates,
   * so this replica shows nothing of the refused update. Undo histories are kept, less the refused change.
   *
   * A placeholder the host refuses (the document is still deleted, say) stays pending as it is, and no draft is made: it
   * holds no text. Returns null for an update this device does not hold unsent.
   */
  refusedByHost(updateId: string, reason: DraftReason, detail: string): DocumentDraft | null {
    const epoch = this.record.epoch;
    const mine = this.log.find(epoch, updateId).find((e) => e.seq === null);
    if (!mine) return null;
    const holders = placeholdersOf(mine.update);
    if (holders.length === 1 && sameBytes(holders[0]!, mine.update)) return null;
    const withIt = this.text();
    const later = this.log.pending(epoch).filter((e) => e.localId > mine.localId);
    // The placeholder is written before the refused update leaves the log, so at no point are the numbers free.
    for (const update of holders) this.log.append({ docId: mine.docId, epoch, author: mine.author, update, seq: null });
    this.claims.drop(mine.id, actorKey(mine.author));
    this.log.discard(mine.localId);
    for (const e of later) { this.log.append({ docId: e.docId, epoch, author: e.author, update: e.update, seq: null }); this.log.discard(e.localId); }
    this.rebuild(null, rangesOf(mine.update));
    return { id: draftId(reason, mine.update), docId: this.record.docId, epoch: mine.epoch, author: mine.author, reason, detail, text: withIt, base: this.text(), choice: reason === 'deleted' ? 'restore-or-keep-draft' : 'keep-draft', update: mine.update.slice() };
  }

  /**
   * Restores a draft as its author's new edit: the change the draft made to its base text, merged into the current text
   * through `proposeChange` (`applied`, `merged`, or a `conflict` proposal with nothing applied when someone has changed
   * the same lines since). New numbers, new bytes: nothing of the draft's update is sent. A draft without its base text
   * (made before the third fix pass) is proposed against an empty base, which applies only to an empty document and is a
   * conflict proposal otherwise. `actor` defaults to the draft's author.
   */
  restoreDraft(draft: DocumentDraftInfo, actor: DocActor = draft.author): ChangeResult {
    if (!draft || draft.docId !== this.record.docId) return { status: 'refused', code: 'baseline-mismatch', detail: 'The draft is of another document.' };
    if (typeof draft.text !== 'string') return { status: 'refused', code: 'baseline-mismatch', detail: 'The draft holds no text to restore; only its update bytes were kept.' };
    const base = typeof draft.base === 'string' ? draft.base : '';
    if (!isWellFormed(base) || !isWellFormed(draft.text)) return { status: 'refused', code: 'unsupported-content', detail: 'The draft holds a lone surrogate, which no file can store faithfully.' };
    return this.proposeChange({ actor, kind: 'edit', base: { text: base, hash: textHash(base) }, proposed: draft.text, origin: { kind: actor.agent ? 'agent' : 'person', actor, tool: null } });
  }

  /**
   * The host answered one of this device's unsent updates: `logged` (the default) when it logged it at `seq`,
   * `contained` when its state at `seq` already held the update's effect (a duplicate with `containedAt`).
   */
  acknowledge(updateId: string, seq: number, how: 'logged' | 'contained' = 'logged'): boolean {
    if (!isSeq(seq)) return false;
    const mine = this.log.find(this.record.epoch, updateId).find((e) => e.seq === null);
    if (!mine) return false;
    this.acceptOwn(mine, seq, how, true);
    return true;
  }

  /** On the host: replaces the accepted updates up to the newest sequence with one snapshot. */
  compact(): DocumentSnapshot {
    if (this.log.pending(this.record.epoch).length) throw new Error('compaction waits until no update is unsent');
    const snapshot = { epoch: this.record.epoch, seq: this.seenSeq, update: this.encodeState() };
    this.log.compact(snapshot);
    return snapshot;
  }

  // ---------------------------------------------------------------- checkpoints and epochs

  checkpoint(fields: { author: DocActor; seq: number; branch?: DocumentRecord['branch'] }): Checkpoint {
    return makeCheckpoint(this.doc, { docId: this.record.docId, epoch: this.record.epoch, seq: fields.seq, author: fields.author, branch: fields.branch ?? this.record.branch }, this.record.format);
  }

  /**
   * The text as it stood after an accepted sequence, rebuilt from the log's history: how text someone deleted is
   * recovered. History before the log's last compaction is gone from the log; a checkpoint covers it.
   */
  textAt(seq: number): { ok: true; text: string } | { ok: false; detail: string } {
    const snap = this.log.snapshot(this.record.epoch);
    if (!snap || seq < snap.seq) return { ok: false, detail: 'That point is before the log\'s history for this epoch; use a checkpoint.' };
    // Checked as `open` replays (it never throws); history that cannot be replayed whole is not offered as the text.
    const { doc, setAside } = this.replayScratch(this.record.epoch, seq);
    try {
      if (setAside.length) return { ok: false, detail: `The log's history up to that point holds an entry that cannot be applied (${setAside[0]!.code}): ${setAside[0]!.detail}` };
      return { ok: true, text: doc.getText(TEXT_NAME).toString() };
    } finally {
      doc.destroy();
    }
  }

  /**
   * Moves to the next epoch (record.nextEpochRecord): a fresh Yjs document from the checkpoint text. This device's unsent
   * updates of the old epoch, and any held ones, become drafts for their authors, each with the text as that author
   * would have had it; none of them enters the new epoch.
   */
  rotate(next: DocumentRecord, checkpointText: string, seq: number): DocumentDraft[] {
    if (next.docId !== this.record.docId || next.epoch !== this.record.epoch + 1) throw new Error('rotate() takes the record of the next epoch');
    const old = this.record.epoch;
    const acceptedState = this.acceptedState(old);
    const drafts: DocumentDraft[] = [];
    const byAuthor = new Map<string, { author: DocActor; updates: Uint8Array[] }>();
    for (const e of [...this.log.pending(old).map((p) => ({ author: p.author, update: p.update })), ...[...this.held.values()].map((h) => ({ author: h.item.actor, update: h.item.update }))]) {
      const k = actorKey(e.author);
      if (!byAuthor.has(k)) byAuthor.set(k, { author: e.author, updates: [] });
      byAuthor.get(k)!.updates.push(e.update);
    }
    const baseText = stateText(acceptedState);
    for (const { author, updates } of byAuthor.values()) {
      const update = Y.mergeUpdates(updates);
      drafts.push({ id: draftId('stale-epoch', update), docId: next.docId, epoch: old, author, reason: 'stale-epoch', detail: 'The document started a new epoch before this work was accepted.', text: projectText(acceptedState, update), base: baseText, choice: 'keep-draft', update });
    }
    this.retired.set(old, this.encodeState());
    this.held.takeAll();
    this.claims.clear();
    this.setAsideList = [];
    this.stall = freshStall();
    this.record = next;
    this.resetDoc();
    const update = genesisUpdate(next, checkpointText);
    this.log.saveSnapshot({ epoch: next.epoch, seq, update });
    this.log.setCursor(next.epoch, seq);
    this.integrate(update, LOAD_ORIGIN);
    this.seqIndex.clear();
    this.seqIndex.record(next.genesis.clientId, 0, seq);
    this.seenSeq = seq;
    this.accCache = null;
    return drafts;
  }

  /** Who wrote which text: runs of the current text with the actor each client id was given to. */
  authorship(): Array<{ from: number; to: number; actor: DocActor | null }> {
    const runs: Array<{ from: number; to: number; actor: DocActor | null; key: string }> = [];
    let at = 0;
    for (let item = this.ytext._start; item; item = item.right) {
      if (item.deleted || !item.countable) continue;
      const actor = item.id.client === this.record.genesis.clientId ? null : authorOfClient(this.record, item.id.client);
      const key = actor ? actorKey(actor) : '';
      const last = runs[runs.length - 1];
      if (last && last.key === key && last.to === at) last.to += item.length;
      else runs.push({ from: at, to: at + item.length, actor, key });
      at += item.length;
    }
    return runs.map(({ from, to, actor }) => ({ from, to, actor }));
  }
}

/** Why a sync reply cannot be read, or null. It comes from the host, a peer, so every field is checked before use. */
function replyProblem(reply: Extract<SyncReply, { status: 'ok' }>): string | null {
  if (!isSeq(reply.epoch)) return 'The reply names no epoch.';
  if (!Array.isArray(reply.entries)) return 'The reply has no list of entries.';
  if (reply.snapshot !== null && reply.snapshot !== undefined && !(reply.snapshot instanceof Uint8Array)) return 'The reply\'s snapshot is not bytes.';
  if (reply.snapshot && reply.snapshotSeq !== null && reply.snapshotSeq !== undefined && !isSeq(reply.snapshotSeq)) return 'The reply\'s snapshot has no sequence.';
  if (!isSeq(reply.lastSeq)) return 'The reply has no last sequence.';
  let prev = -1;
  for (const e of reply.entries) {
    if (!e || typeof e !== 'object' || !isSeq(e.seq) || !(e.update instanceof Uint8Array)) return 'An entry in the reply is not well-formed.';
    try { actorKey(e.author); } catch { return 'An entry in the reply names no author.'; }
    if (typeof e.author.personId !== 'string' || typeof e.author.deviceId !== 'string') return 'An entry in the reply names no author.';
    if (e.seq <= prev) return 'The reply\'s entries are not in sequence order.';
    prev = e.seq;
  }
  return null;
}

/** The text an update would give on top of a state: on a scratch document, so nothing reaches the shared one. */
export function projectText(base: Uint8Array, update: Uint8Array): string | null {
  const doc = emptyDoc();
  try {
    // A forged update may write under the parked id; the scratch document sits at an id neither input uses, so Yjs
    // never decides its own id was taken.
    const used = new Set([...Y.parseUpdateMeta(base).to.keys(), ...Y.parseUpdateMeta(update).to.keys()]);
    while (used.has(doc.clientID)) doc.clientID++;
    Y.applyUpdate(doc, base);
    Y.applyUpdate(doc, update);
    return doc.getText(TEXT_NAME).toString();
  } catch {
    return null;
  } finally {
    doc.destroy();
  }
}

export interface FormatEntry { input: string; output: string }

/**
 * Remembers recent formats by text hash (input to output). A format whose output is the input of a recent format is the
 * second half of a ping-pong between two formatters and is refused. The caller may persist `entries`.
 */
export class FormatGuard {
  readonly entries: FormatEntry[];
  private readonly keep: number;
  constructor(entries: FormatEntry[] = [], keep = 32) { this.keep = keep; this.entries = entries.slice(-keep); }
  allows(input: string, output: string): boolean {
    return input === output || !this.entries.some((e) => e.input === output && e.output !== output);
  }
  record(input: string, output: string): void {
    this.entries.push({ input, output });
    if (this.entries.length > this.keep) this.entries.splice(0, this.entries.length - this.keep);
  }
}
