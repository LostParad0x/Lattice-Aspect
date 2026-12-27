import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { TOKEN_RE } from '../../../shared/collab/ids.js';
import { COLLAB_TRANSFER_FLOORS } from '../../../shared/collab/limits.js';
import { renameWithRetry } from '../../lib/durable-write.js';
import { blobFile, CollabStoreError, guardStoreMethods, ITEM_ID_RE, SHA256_RE } from './paths.js';
import { SimulatedCrash, type ProjectDatabase } from './database.js';

/**
 * The content-addressed blob store of one shared project (docs/collab/ARCHITECTURE.md, decision 3; BRIEF 6.4 and 8.3;
 * package 1C). A file and a database row cannot be written in one atomic step, so every piece of content goes through a
 * small journal in the database:
 *
 *   staged     a temporary file under blobs/.staging is being written and hashed as it streams in
 *   verified   its length and SHA-256 matched what was declared; the reference the writer asked for is recorded on the
 *              row (`pending_ref`); the rename into place comes next
 *   committed  it is at blobs/<first two hex>/<hash>, and only now may a record reference it
 *
 * At startup `reconcile` finishes or undoes whatever a crash interrupted, in either direction: a staged row is
 * discarded (its file cannot be trusted); a verified row is finished, with its recorded reference, when the temporary or
 * the final file still hashes right, and discarded when neither does; staged files no row or transfer names are
 * removed. Nothing is ever loaded whole into memory: content is hashed while it is written and read back as a stream.
 *
 * A record never points at content that is not here and right: `addRef` takes only committed content that is present,
 * and `status` reports referenced content that has gone as `missing` and content whose bytes no longer match as
 * `corrupt`, never as available. "Already have it" (in `put`, `beginTransfer` and `finishTransfer`) means `status` says
 * available, a full hash, so content that is missing or wrong is always written or fetched again. References are
 * counted, and `collectGarbage` deletes only content no record references.
 *
 * Chunked receipt (`beginTransfer`, `receiveChunk`, `finishTransfer`) keeps the manifest (length, hash, chunk size and
 * optionally each chunk's hash) and which chunks are written and checked, so a transfer resumes after a restart with only
 * the missing chunks (re-checked against their recorded hashes first). Finishing first moves the transfer to
 * `finishing`, which takes no more chunks, waits for chunk writes already under way, and renames the file to a private
 * name before hashing it, so nothing can change the bytes between the check and the rename into place.
 *
 * File names come only from SHA-256 hex digests and random names the store makes; never from a peer's transfer id, so
 * ids that differ only in letter case (one file on Windows) cannot share a file.
 *
 * Who is asking (store fix passes 3 and 4). Every method a peer's request can reach (`put`, `status`, `availablePath`,
 * `beginTransfer`, `receiveChunk`, `finishTransfer`, `cancelTransfer`, `transferStatus`) takes, and requires, either
 * `caller` or `local: LOCAL_CALLER`; a call with neither is refused `bad-id`, so a peer path cannot forget its caller and
 * skip the limits below. `caller` is the stable identity of the device the engine serves (its device id, the libp2p peer
 * id the transport authenticated), never a connection or stream id: the transfer caps, the reference caps, the hashing
 * budgets and the ownership of transfers are all kept by it, so a peer that reconnected under a new key would get fresh
 * limits and lose sight of its own transfers. It must be a plain token (`TOKEN_RE`: 1 to 160 letters, digits, dots,
 * colons, dashes or underscores). `LOCAL_CALLER` is a symbol only code can hold: a message parsed from the network
 * carries strings, numbers and booleans, never a symbol, so a message spread into the options cannot pass as this
 * device's own call (a plain `local: true` is refused). `ref` is chosen by the engine from its own records, never taken
 * from a message; references added for a peer are capped per caller and for all peers together (`too-many-refs`), so a
 * peer cannot protect unlimited content from collection. A transfer is named by its caller and its id
 * together (schema 3): transfer ids are chosen by the sending peer, so another caller naming the same id finds nothing
 * (`unknown-transfer`, the same answer as for an id that never existed) and two callers may use one id without meeting.
 * The reference a receiver wants can be given to `beginTransfer` or `finishTransfer`, and is recorded under the pin on
 * whichever path finds the content here (`refRecorded` says so), including `finishTransfer` of content that was already
 * here and never had a row, when the sender gives its manifest.
 *
 * Transfers that stall (store fix pass 4). Each caller may have `maxTransfers` (4) being received at once, and all
 * callers together `maxTransfersTotal` (16), so one caller's stalled transfers never refuse another. A transfer that
 * receives no chunk for an idle time expires: its staged bytes are removed and its row is kept as `expired` for
 * `expiredKeptMs`, so the sender is told why and can begin the same id again. Expiry runs when the store opens (crash
 * recovery, with `transferIdleMs`) and whenever the engine calls `expireTransfers(idleMs)` on its timer: the store keeps
 * no timers of its own. The engine can end any caller's transfer with `cancelTransfer(id, { local: LOCAL_CALLER, owner })`;
 * a peer reaches only its own. Transfers from schema 1, and this device's own, belong to caller '' (`local` with no owner).
 *
 * What a peer can make the store spend (store fix passes 2 and 3). Hashing a committed file to answer "already have it"
 * is the expensive step, so: every limit (transfers at once, quota, disk) is checked before any hash; concurrent callers
 * asking about one blob share one hash in flight; a write records the hash it just computed, so the next check is free;
 * each caller may start at most `hashBytesPerWindow` bytes of such hashing per `hashWindowMs`, and all callers together
 * at most `hashBytesPerWindowTotal`, past which `hash-budget`. Local calls are not counted. The callers tracked are
 * bounded (`hashCallersKept`): past it the least recently charged caller is forgotten, which can give that caller a
 * fresh window, but never more than the overall ceiling allows. Content already here makes no transfer row at all (the
 * answer comes from the blob), and finished rows are kept per caller, so one caller's churn evicts only its own rows.
 * Content being checked or recorded is pinned, and the garbage collector leaves pinned content alone, so a check cannot be
 * undone before it is recorded. A chunk write that never returns holds a finish for at most `chunkWriteMs`, after which
 * the transfer is back to receiving and can be cancelled. Every in-memory map is bounded: pins, hashes in flight and
 * chunk writes live only while their work runs, the verified cache holds one entry per blob on disk, and the budgets
 * are bounded as above.
 *
 * Every method is wrapped (`guardStoreMethods`), so whatever a file or SQLite throws, a hash shared by many callers
 * included, leaves as a coded CollabStoreError.
 */

export interface BlobLimits {
  /** The largest single piece of content (4 GiB). */
  maxBlobBytes: number;
  /** All committed content plus what is being received, per project (20 GiB). */
  quotaBytes: number;
  /** Free space left on the disk after a transfer, or it is refused (256 MiB). */
  minFreeBytes: number;
  /** Transfers being received or finished at once per caller (the brief's four bulk transfers per participant). */
  maxTransfers: number;
  /** Transfers being received or finished at once from every caller together (16). */
  maxTransfersTotal: number;
  /** A receiving transfer with no chunk for this long expires when the store opens, and by default on `expireTransfers` (30 minutes). */
  transferIdleMs: number;
  /** How long an expired transfer's row is kept, so its sender is told why, before it is forgotten (24 hours). */
  expiredKeptMs: number;
  /** References one peer may have added (10 000); this device's own are not counted. */
  maxRefsPerCaller: number;
  /** References all peers together may have added (100 000); this device's own are not counted. */
  maxRefsTotal: number;
  /** Chunks in one manifest. */
  maxChunks: number;
  /** Finished transfers (committed, failed, cancelled) kept for their status, per caller; its older ones are forgotten (256). */
  finishedTransfersKept: number;
  /** Bytes of availability hashing one caller may start per window (4 GiB: one largest blob). */
  hashBytesPerWindow: number;
  /** Bytes of availability hashing all callers together may start per window (16 GiB: four largest blobs). */
  hashBytesPerWindowTotal: number;
  /** That window (10 minutes). */
  hashWindowMs: number;
  /** Callers whose hashing budget is tracked at once (1 024); past it the least recently charged is forgotten. */
  hashCallersKept: number;
  /** How long a finish waits for chunk writes under way before it gives up and puts the transfer back to receiving (60 s). */
  chunkWriteMs: number;
}

export const BLOB_LIMITS: BlobLimits = {
  maxBlobBytes: 4 * 1024 ** 3, quotaBytes: 20 * 1024 ** 3, minFreeBytes: 256 * 1024 ** 2, maxTransfers: 4, maxTransfersTotal: 16, maxChunks: 65_536, finishedTransfersKept: 256,
  hashBytesPerWindow: 4 * 1024 ** 3, hashBytesPerWindowTotal: 16 * 1024 ** 3, hashWindowMs: 10 * 60_000, hashCallersKept: 1024, chunkWriteMs: 60_000,
  transferIdleMs: 30 * 60_000, expiredKeptMs: 24 * 60 * 60_000, maxRefsPerCaller: 10_000, maxRefsTotal: 100_000,
};
/** A chunk is at least the negotiated floor and at most 16 MiB. */
export const CHUNK_BYTES = { min: COLLAB_TRANSFER_FLOORS.chunkBytes, max: 16 * 1024 * 1024 };

export type BlobState = 'staged' | 'verified' | 'committed';
/** What a reader is told about content: present and right, gone, present and wrong, still being written, or never known here. */
export type BlobStatus = 'available' | 'missing' | 'corrupt' | 'pending' | 'unknown';
export type TransferState = 'receiving' | 'finishing' | 'committed' | 'failed' | 'cancelled' | 'expired';

/**
 * This device's own use of the blob store. A symbol, so only code that imports it can make a local call: nothing parsed
 * from a message can carry one, and a message spread into a call's options cannot become this device's own call.
 */
export const LOCAL_CALLER: unique symbol = Symbol('lattice.collab.store.local-caller');

/**
 * Who a call is for, required on every method a peer's request can reach. `caller` is the stable identity of the device
 * the engine serves (its device id), never a connection id: its transfers, its transfer and reference caps and its
 * hashing budget are kept by it. A plain token of 1 to 160 characters (`TOKEN_RE`). `local: LOCAL_CALLER` is this
 * device's own use: no budget, no caps on references, and the transfers of caller ''.
 */
export type BlobCall = { caller: string; local?: undefined } | { local: typeof LOCAL_CALLER; caller?: undefined };

/** The engine ending another caller's transfer (`cancelTransfer`): local only, so no peer can name an owner. */
export type OwnerCall = { local: typeof LOCAL_CALLER; owner: string; caller?: undefined };

export interface TransferManifest {
  id: string;
  hash: string;
  length: number;
  chunkSize: number;
  /** Each chunk's SHA-256, when the sender gave them: a wrong chunk is then refused on arrival, not at the end. */
  chunkHashes?: string[];
}

/** The parts of a manifest that name content, enough to answer for a transfer that has no row. */
export interface ContentManifest { hash: string; length: number; chunkSize: number }

export interface TransferStatus {
  id: string;
  hash: string;
  length: number;
  chunkSize: number;
  chunkCount: number;
  verifiedChunks: number;
  /** The first missing chunk indexes, at most 256. */
  missing: number[];
  state: TransferState;
  /** Why it failed: a code a page can word, and the words. */
  error: string | null;
  detail: string | null;
  /** True when the reference given with this call was recorded on the content. */
  refRecorded?: boolean;
}

export interface ReconcileReport {
  /** Staged rows whose files were discarded. */
  discarded: number;
  /** Verified rows finished into place. */
  finished: number;
  /** Verified rows whose files no longer hashed right, discarded. */
  dropped: number;
  /** Transfers whose temporary file was gone, started again from the first chunk. */
  transfersReset: number;
  /** Transfers found committed by a finished blob. */
  transfersFinished: number;
  /** Receiving transfers with no chunk for `transferIdleMs`, expired (their staged bytes removed). */
  transfersExpired: number;
  /** Recorded chunks that no longer matched their hash when re-checked, to be received again. */
  chunksDropped: number;
  /** Files in the staging folder nothing named, removed. */
  orphans: number;
}

type BlobRow = { hash: string; length: number; state: BlobState; temp_name: string | null; pending_ref: string | null; pending_ref_caller: string; created_at: number; committed_at: number | null };
type TransferRow = { key: number; caller: string; id: string; hash: string; length: number; chunk_size: number; chunk_count: number; chunk_digest: string | null; temp_name: string; state: TransferState; error: string | null; detail: string | null };
/** A hash in flight, shared by every caller asking while it runs; `stale` once the store replaced the file under it. */
type Flight = { job: Promise<{ hash: string; length: number }>; stale: boolean };

/** A caller as the store keys it: a device's stable identity, a plain token, never empty ('' is this device's own). */
function checkCaller(v: unknown): string {
  if (typeof v !== 'string' || !TOKEN_RE.test(v)) throw new CollabStoreError('bad-id', 'A caller is the stable identity of the device served: 1 to 160 letters, digits, dots, colons, dashes or underscores.');
  return v;
}

/** The caller key of a call: the peer's, or '' for this device's own (never a peer's: a peer's key is never empty). */
function who(o: unknown): string {
  const x = (o && typeof o === 'object' ? o : {}) as { caller?: unknown; local?: unknown };
  if (x.caller === undefined && x.local === LOCAL_CALLER) return '';
  // anything else under `local` (the old `true`, or a value a parsed message carried) is never this device's own call
  if (x.local !== undefined) throw new CollabStoreError('bad-id', 'Only this device\'s own code makes a local call to the blob store (LOCAL_CALLER), and it names no caller.');
  if (x.caller === undefined) throw new CollabStoreError('bad-id', 'A call to the blob store names the device it serves (caller) or is this device\'s own (local).');
  return checkCaller(x.caller);
}

/** The owner of the transfer a cancel names: the caller's own, or, for this device's code alone, any caller's. */
function ownerOf(o: unknown): string {
  const x = (o && typeof o === 'object' ? o : {}) as { caller?: unknown; local?: unknown; owner?: unknown };
  if (x.owner === undefined) return who(o);
  if (x.local !== LOCAL_CALLER || x.caller !== undefined) throw new CollabStoreError('bad-id', 'Only this device\'s own code ends another sender\'s transfer; a sender ends only its own.');
  return checkCaller(x.owner);
}

function checkRef(ref: unknown): string | undefined {
  if (ref === undefined) return undefined;
  if (typeof ref !== 'string' || !ref || ref.length > 240) throw new CollabStoreError('bad-id', 'A reference is 1 to 240 characters.');
  return ref;
}

function checkTransferId(id: unknown): string {
  if (typeof id !== 'string' || !ITEM_ID_RE.test(id)) throw new CollabStoreError('bad-id', 'A transfer id is 1 to 64 letters, digits, dashes or underscores.');
  return id;
}

/** The content a caller says a transfer was for, when it is well formed; null otherwise. */
function contentManifest(m: unknown): ContentManifest | null {
  if (!m || typeof m !== 'object') return null;
  const { hash, length, chunkSize } = m as Record<string, unknown>;
  if (typeof hash !== 'string' || !SHA256_RE.test(hash) || !Number.isSafeInteger(length) || (length as number) < 0) return null;
  if (!Number.isSafeInteger(chunkSize) || (chunkSize as number) < CHUNK_BYTES.min || (chunkSize as number) > CHUNK_BYTES.max) return null;
  return { hash, length: length as number, chunkSize: chunkSize as number };
}

const unknownTransfer = () => new CollabStoreError('unknown-transfer', 'There is no such transfer.');

/** SHA-256 and length of a file, read as a stream. `pause` is awaited once, after the first piece (a test seam). */
export async function hashFile(file: string, pause?: () => Promise<void>): Promise<{ hash: string; length: number }> {
  const h = createHash('sha256');
  let length = 0, first = true;
  for await (const chunk of fs.createReadStream(file)) {
    h.update(chunk as Buffer); length += (chunk as Buffer).length;
    if (first && pause) { first = false; await pause(); }
  }
  return { hash: h.digest('hex'), length };
}

const exists = (file: string) => { try { return fs.statSync(file).isFile(); } catch { return false; } };
const sizeOf = (file: string) => { try { return fs.statSync(file).size; } catch { return -1; } };
const rm = (file: string) => { try { fs.rmSync(file, { force: true }); } catch { /* left for the next reconcile */ } };
const isDiskFull = (error: unknown) => (error as NodeJS.ErrnoException)?.code === 'ENOSPC';
const randomName = (prefix: string) => `${prefix}-${randomBytes(16).toString('hex')}.part`;
const FINISHED = "('committed', 'failed', 'cancelled', 'expired')";
const span = (ms: number) => (ms >= 60_000 ? `${Math.round(ms / 60_000)} minutes` : `${Math.round(ms / 1000)} seconds`);
const ACTIVE = "('receiving', 'finishing')";

export class BlobStore {
  private readonly database: ProjectDatabase;
  readonly limits: BlobLimits;
  /**
   * Content hashed right in this open, by the size and modification time it had then. Any write the store makes to a
   * blob's file removes its entry; a change made outside that keeps both size and time is caught by `status(..., { deep })`.
   */
  private readonly verifiedCache = new Map<string, string>();
  /** Chunk writes under way, per transfer key: finishing waits for them before it renames the file. */
  private readonly writing = new Map<number, Set<Promise<unknown>>>();
  /**
   * One hash in flight per blob, shared by every caller that asks while it runs. An entry lives only while its hash runs,
   * and a replacement of the file marks it stale, so a hash that ran across one is not cached (this replaces a counter
   * per blob that was never forgotten, store fix pass 3).
   */
  private readonly inflight = new Map<string, Flight>();
  /** Content being checked and recorded right now: the garbage collector leaves it alone. */
  private readonly pins = new Map<string, number>();
  /** Availability hashing each caller started in its current window, least recently charged first. */
  private readonly budgets = new Map<string, { since: number; bytes: number }>();
  /** Availability hashing all callers together started in the current window. */
  private total = { since: 0, bytes: 0 };

  constructor(database: ProjectDatabase, limits: Partial<BlobLimits> = {}) {
    this.database = database;
    this.limits = { ...BLOB_LIMITS, ...limits };
  }

  private get db() { return this.database.db; }
  private get paths() { return this.database.paths; }
  private now(): number { return this.database.now(); }
  private fault(point: 'staged' | 'verified' | 'renamed'): void { this.database.faults.blob?.(point); }
  private temp(name: string): string { return path.join(this.paths.staging, name); }
  private hash(file: string) { return hashFile(file, this.database.faults.hashing); }

  private row(hash: string): BlobRow | undefined {
    return this.db.prepare('SELECT * FROM blobs WHERE hash = ?').get(hash) as BlobRow | undefined;
  }

  /**
   * Whether content is committed and its bytes hash right now: the one "already have it" test, counted against `key`'s
   * budget ('' is this device's own). A caller holds a pin on the hash across this and whatever it records from the
   * answer, so the collector cannot delete the content between.
   */
  private async have(hash: string, key: string): Promise<boolean> {
    return this.row(hash)?.state === 'committed' && (await this.check(hash, key, false)) === 'available';
  }

  /** Pins content until the returned function is called (any number of pins per hash; the last release frees it). */
  private pin(hash: string): () => void {
    this.pins.set(hash, (this.pins.get(hash) ?? 0) + 1);
    let released = false;
    return () => {
      if (released) return;
      released = true;
      const left = (this.pins.get(hash) ?? 1) - 1;
      if (left <= 0) this.pins.delete(hash); else this.pins.set(hash, left);
    };
  }

  /** The store replaced or removed a blob's file: what was known about the old file no longer holds. */
  private replaced(hash: string): void {
    const flight = this.inflight.get(hash);
    if (flight) { flight.stale = true; this.inflight.delete(hash); }
    this.verifiedCache.delete(hash);
  }

  /** Content the store has just hashed right and put in place: recorded so the next check costs nothing. */
  private remember(hash: string): void {
    const row = this.row(hash);
    try {
      const st = fs.statSync(blobFile(this.paths, hash));
      if (row && st.isFile() && st.size === Number(row.length)) this.verifiedCache.set(hash, `${st.size}:${st.mtimeMs}`);
    } catch { /* not there: the next check finds it missing */ }
  }

  /** Counts `bytes` of hashing against a caller's window and the overall one, or refuses `hash-budget` with nothing started. */
  private charge(key: string, bytes: number): void {
    if (!key) return;
    const now = this.now(), win = this.limits.hashWindowMs, minutes = Math.round(win / 60_000);
    if (now - this.total.since >= win) this.total = { since: now, bytes: 0 };
    let b = this.budgets.get(key);
    if (!b || now - b.since >= win) b = { since: now, bytes: 0 };
    if (b.bytes + bytes > this.limits.hashBytesPerWindow) {
      throw new CollabStoreError('hash-budget', `This sender has asked this device to check ${fmt(this.limits.hashBytesPerWindow)} of files in the last ${minutes} minutes; it waits before asking again.`);
    }
    if (this.total.bytes + bytes > this.limits.hashBytesPerWindowTotal) {
      throw new CollabStoreError('hash-budget', `This device has been asked to check ${fmt(this.limits.hashBytesPerWindowTotal)} of files in the last ${minutes} minutes; senders wait before asking again.`);
    }
    b.bytes += bytes;
    this.total.bytes += bytes;
    // moved to the end, so the map runs from the least to the most recently charged caller
    this.budgets.delete(key);
    this.budgets.set(key, b);
    if (this.budgets.size > this.limits.hashCallersKept) {
      for (const [k, v] of this.budgets) if (now - v.since >= win) this.budgets.delete(k);
      // still too many callers inside one window: the least recently charged are forgotten. That can hand one of them a
      // fresh window, but the overall ceiling above bounds what all callers together can start
      for (const k of this.budgets.keys()) { if (this.budgets.size <= this.limits.hashCallersKept) break; this.budgets.delete(k); }
    }
  }

  // ---- startup ----

  /** Finishes or undoes what a crash interrupted (see the file's header). Runs once when the store opens for writing. */
  async reconcile(): Promise<ReconcileReport> {
    this.database.writable();
    const report: ReconcileReport = { discarded: 0, finished: 0, dropped: 0, transfersReset: 0, transfersFinished: 0, transfersExpired: 0, chunksDropped: 0, orphans: 0 };
    fs.mkdirSync(this.paths.staging, { recursive: true });
    for (const row of this.db.prepare("SELECT * FROM blobs WHERE state = 'staged'").all() as BlobRow[]) {
      if (row.temp_name && !this.transferOwns(row.temp_name)) rm(this.temp(row.temp_name));
      this.discardRow(row.hash);
      report.discarded += 1;
    }
    for (const row of this.db.prepare("SELECT * FROM blobs WHERE state = 'verified'").all() as BlobRow[]) {
      if (await this.finishVerified(row)) report.finished += 1; else report.dropped += 1;
    }
    // a transfer whose sender went away must not hold its staged bytes and its place in the caps across every restart:
    // one with no chunk for the idle time expires here, before the rest of the recovery would reset or recheck it
    report.transfersExpired = this.expireTransfers(this.limits.transferIdleMs).expired;
    for (const t of this.db.prepare(`SELECT * FROM transfers WHERE state IN ${ACTIVE}`).all() as TransferRow[]) {
      if (await this.have(t.hash, '')) {
        rm(this.temp(t.temp_name));
        this.database.transaction(() => this.endTransfer(t.key, 'committed'));
        report.transfersFinished += 1;
      } else if (!exists(this.temp(t.temp_name))) {
        // the chunk rows are written only after their bytes are flushed, but without the file they hold nothing
        const name = randomName('tx');
        this.createTemp(name);
        this.database.transaction(() => {
          this.db.prepare('DELETE FROM transfer_chunks WHERE transfer_key = ?').run(t.key);
          this.db.prepare("UPDATE transfers SET state = 'receiving', temp_name = ?, updated_at = ? WHERE key = ?").run(name, this.now(), t.key);
        });
        report.transfersReset += 1;
      } else {
        // a crash while finishing: the file is the transfer's own, so it goes back to receiving and can be finished again
        if (t.state === 'finishing') this.database.transaction(() => this.db.prepare("UPDATE transfers SET state = 'receiving', updated_at = ? WHERE key = ?").run(this.now(), t.key));
        report.chunksDropped += await this.recheckChunks(t);
      }
    }
    const keep = new Set((this.db.prepare(`SELECT temp_name FROM transfers WHERE state IN ${ACTIVE}`).all() as Array<{ temp_name: string }>).map((r) => r.temp_name));
    for (const name of fs.readdirSync(this.paths.staging)) {
      if (keep.has(name)) continue;
      rm(this.temp(name));
      report.orphans += 1;
    }
    this.database.transaction(() => {
      for (const { caller } of this.db.prepare('SELECT DISTINCT caller FROM transfers').all() as Array<{ caller: string }>) this.pruneTransfers(caller);
    });
    return report;
  }

  /** Reads each recorded chunk back and forgets those that no longer match the hash recorded when it was received. */
  private async recheckChunks(t: TransferRow): Promise<number> {
    const rows = this.db.prepare('SELECT idx, chunk_hash FROM transfer_chunks WHERE transfer_key = ? ORDER BY idx').all(t.key) as Array<{ idx: number; chunk_hash: string }>;
    if (!rows.length) return 0;
    const size = Number(t.chunk_size), length = Number(t.length), count = Number(t.chunk_count);
    const bad: number[] = [];
    const fh = await fs.promises.open(this.temp(t.temp_name), 'r');
    try {
      const buf = Buffer.alloc(size);
      for (const r of rows) {
        const idx = Number(r.idx);
        const want = idx === count - 1 ? length - idx * size : size;
        const { bytesRead } = await fh.read(buf, 0, want, idx * size);
        if (bytesRead !== want || createHash('sha256').update(buf.subarray(0, want)).digest('hex') !== r.chunk_hash) bad.push(idx);
      }
    } finally { await fh.close(); }
    if (bad.length) this.database.transaction(() => { for (const idx of bad) this.db.prepare('DELETE FROM transfer_chunks WHERE transfer_key = ? AND idx = ?').run(t.key, idx); });
    return bad.length;
  }

  private transferOwns(tempName: string): boolean {
    return !!this.db.prepare(`SELECT 1 FROM transfers WHERE temp_name = ? AND state IN ${ACTIVE}`).get(tempName);
  }

  /** A verified row after a crash: put whichever copy still hashes right into place, with its recorded reference, or discard the row. */
  private async finishVerified(row: BlobRow): Promise<boolean> {
    const final = blobFile(this.paths, row.hash);
    const temp = row.temp_name ? this.temp(row.temp_name) : null;
    const right = async (file: string) => { if (!exists(file)) return false; const got = await this.hash(file); return got.hash === row.hash && got.length === Number(row.length); };
    let ok = false;
    if (await right(final)) ok = true;
    else if (temp && await right(temp)) { this.install(row.hash, temp); ok = true; }
    if (ok) {
      if (temp) rm(temp);
      this.commitRow(row.hash);
      this.remember(row.hash);
      return true;
    }
    if (temp && !this.transferOwns(row.temp_name!)) rm(temp);
    // a final file that does not hash right was never referenced (only committed content is), so it goes too
    if (exists(final)) { rm(final); this.replaced(row.hash); }
    this.discardRow(row.hash);
    return false;
  }

  /**
   * Undoes a row that never reached committed. A row that was committed before (its file had gone missing or wrong and
   * was being written again) still has records referencing it, so it goes back to committed with its own length, where
   * its state reads as `missing` or `corrupt`.
   */
  private discardRow(hash: string): void {
    this.database.transaction(() => {
      if (this.db.prepare('SELECT 1 FROM blob_refs WHERE hash = ? LIMIT 1').get(hash)) this.db.prepare("UPDATE blobs SET state = 'committed', temp_name = NULL, pending_ref = NULL, pending_ref_caller = '' WHERE hash = ?").run(hash);
      else this.db.prepare("DELETE FROM blobs WHERE hash = ? AND state <> 'committed'").run(hash);
    });
  }

  // ---- space ----

  /**
   * Committed bytes plus what is being written or received: what the quota counts. A transfer of content that already has
   * a row (its file went missing or wrong and is being received again) is counted once, by that row: it replaces the
   * file, it adds no content.
   */
  usedBytes(): number {
    const committed = Number((this.db.prepare("SELECT COALESCE(SUM(length), 0) AS n FROM blobs").get() as { n: number }).n);
    const receiving = Number((this.db.prepare(`SELECT COALESCE(SUM(length), 0) AS n FROM transfers t WHERE state IN ${ACTIVE} AND NOT EXISTS (SELECT 1 FROM blobs b WHERE b.hash = t.hash)`).get() as { n: number }).n);
    return committed + receiving;
  }

  freeBytes(): number {
    if (this.database.faults.freeBytes) return this.database.faults.freeBytes();
    try { const s = fs.statfsSync(this.paths.dir); return Number(s.bavail) * Number(s.bsize); } catch { return Number.MAX_SAFE_INTEGER; }
  }

  /** Throws `oversize`, `quota` or `disk-space` before anything is written for `length` more bytes. */
  private checkSpace(length: number, already = 0): void {
    if (length > this.limits.maxBlobBytes) throw new CollabStoreError('oversize', `This file is larger than the ${fmt(this.limits.maxBlobBytes)} a shared project takes in one piece.`);
    if (this.usedBytes() - already + length > this.limits.quotaBytes) throw new CollabStoreError('quota', `This would take the project's files past their ${fmt(this.limits.quotaBytes)} limit on this device.`);
    if (this.freeBytes() - length < this.limits.minFreeBytes) throw new CollabStoreError('disk-space', `There is not enough free space on this disk for ${fmt(length)}; nothing was written.`);
  }

  // ---- writing content ----

  /**
   * Writes content whose length and SHA-256 are declared: staged, hashed while it streams, verified (recording `ref`),
   * renamed into place, then committed with its reference. Content that is already here and hashes right is not written
   * again; content whose row is committed but whose file is missing or wrong is written again over it. A committed row's
   * length is never changed by a declared one: a different declared length is refused. Any failure removes the temporary
   * file and undoes the row, and throws.
   * `o.caller` is the stable identity of the device served (its device id), never a connection id; see `BlobCall`.
   */
  async put(source: Uint8Array | AsyncIterable<Uint8Array>, declared: { length: number; hash: string }, o: BlobCall & { ref?: string }): Promise<{ hash: string; written: boolean }> {
    this.database.writable();
    const { hash, length } = declared ?? ({} as { length: number; hash: string });
    if (typeof hash !== 'string' || !SHA256_RE.test(hash)) throw new CollabStoreError('bad-id', 'Content is named by its SHA-256 in lower-case hex.');
    if (!Number.isSafeInteger(length) || length < 0) throw new CollabStoreError('bad-manifest', 'Content needs its length in bytes.');
    const ref = checkRef(o?.ref);
    const caller = who(o);
    // pinned from the check to the reference, so the collector cannot take the content in between
    const unpin = this.pin(hash);
    try { return await this.putPinned(source, hash, length, ref, caller); } finally { unpin(); }
  }

  private async putPinned(source: Uint8Array | AsyncIterable<Uint8Array>, hash: string, length: number, ref: string | undefined, caller: string): Promise<{ hash: string; written: boolean }> {
    const known = this.row(hash);
    if (known && known.state !== 'committed') throw new CollabStoreError('transfer-state', 'This content is being written already.');
    if (known && Number(known.length) !== length) throw new CollabStoreError('length-mismatch', `This content is ${Number(known.length)} bytes, not the ${length} declared; nothing was written.`);
    if (await this.have(hash, caller)) {
      if (ref) this.recordRef(hash, ref, caller);
      return { hash, written: false };
    }
    // the hash above awaited: look again before writing anything
    const existing = this.row(hash);
    if (existing && existing.state !== 'committed') throw new CollabStoreError('transfer-state', 'This content is being written already.');
    this.checkSpace(length, existing ? length : 0);
    fs.mkdirSync(this.paths.staging, { recursive: true });
    const tempName = randomName('put');
    const temp = this.temp(tempName);
    this.database.transaction(() => {
      // the reference is checked against its caller's cap and reserved on the row before a byte is written, so a refused
      // reference costs nothing, and calls running at once cannot together pass the cap
      if (ref) this.refRoom(hash, ref, caller);
      // a committed row whose file went missing or wrong is written again over itself, keeping its length
      if (existing) this.db.prepare("UPDATE blobs SET state = 'staged', temp_name = ?, pending_ref = ?, pending_ref_caller = ? WHERE hash = ?").run(tempName, ref ?? null, caller, hash);
      else this.db.prepare("INSERT INTO blobs (hash, length, state, temp_name, pending_ref, pending_ref_caller, created_at) VALUES (?, ?, 'staged', ?, ?, ?, ?)").run(hash, length, tempName, ref ?? null, caller, this.now());
    });
    try {
      const h = createHash('sha256');
      let written = 0;
      const fh = await fs.promises.open(temp, 'wx');
      try {
        for await (const chunk of (source instanceof Uint8Array ? [source] : source)) {
          written += chunk.byteLength;
          if (written > length) throw new CollabStoreError('length-mismatch', `The content is longer than the ${length} bytes declared; nothing was kept.`);
          await this.database.faults.write?.(chunk.byteLength);
          h.update(chunk);
          await fh.write(chunk);
        }
        await fh.sync();
      } finally { await fh.close(); }
      this.fault('staged');
      if (written !== length) throw new CollabStoreError('length-mismatch', `The content is ${written} bytes, not the ${length} declared; nothing was kept.`);
      if (h.digest('hex') !== hash) throw new CollabStoreError('hash-mismatch', 'The content does not match its declared SHA-256; nothing was kept.');
      // the reference was recorded on the row when it was staged
      this.database.transaction(() => this.db.prepare("UPDATE blobs SET state = 'verified' WHERE hash = ?").run(hash));
      this.fault('verified');
      this.install(hash, temp);
      this.fault('renamed');
      this.commitRow(hash);
      // the bytes were hashed as they were written: the next "already have it" needs no second hash
      this.remember(hash);
      return { hash, written: true };
    } catch (error) {
      if (error instanceof SimulatedCrash) throw error;
      rm(temp);
      this.discardRow(hash);
      if (isDiskFull(error)) throw new CollabStoreError('disk-full', 'The disk filled up while the content was written; nothing was kept.');
      throw error;
    }
  }

  private install(hash: string, temp: string): void {
    const final = blobFile(this.paths, hash);
    fs.mkdirSync(path.dirname(final), { recursive: true });
    this.replaced(hash);
    renameWithRetry(temp, final);
  }

  /** Commits a row and adds the reference recorded on it (for the caller it was reserved for), in one transaction. */
  private commitRow(hash: string): void {
    this.database.transaction(() => {
      const row = this.row(hash);
      this.db.prepare("UPDATE blobs SET state = 'committed', temp_name = NULL, pending_ref = NULL, pending_ref_caller = '', committed_at = ? WHERE hash = ?").run(this.now(), hash);
      if (row?.pending_ref) this.db.prepare('INSERT OR IGNORE INTO blob_refs (hash, ref, added_at, caller) VALUES (?, ?, ?, ?)').run(hash, row.pending_ref, this.now(), row.pending_ref_caller ?? '');
    });
  }

  // ---- references ----

  /**
   * Throws `too-many-refs` when recording `ref` on `hash` for the caller would take it, or every peer together, past its
   * cap. Run inside the transaction that records or reserves the reference. A reference already recorded adds no row and
   * is not counted; references still waiting on their rename are counted, so calls running at once cannot together pass
   * the cap. This device's own references ('') are not capped: a peer filling the overall cap cannot stop the engine.
   */
  private refRoom(hash: string, ref: string, caller: string): void {
    if (!caller) return;
    if (this.db.prepare('SELECT 1 FROM blob_refs WHERE hash = ? AND ref = ?').get(hash, ref)) return;
    const count = (sql: string, ...args: string[]) => Number((this.db.prepare(sql).get(...args) as { n: number }).n);
    const mine = count('SELECT COUNT(*) AS n FROM blob_refs WHERE caller = ?', caller)
      + count("SELECT COUNT(*) AS n FROM blobs WHERE pending_ref IS NOT NULL AND state <> 'committed' AND pending_ref_caller = ?", caller);
    if (mine >= this.limits.maxRefsPerCaller) {
      throw new CollabStoreError('too-many-refs', `This sender's files already hold the ${this.limits.maxRefsPerCaller} references one sender may keep here; this one was not recorded.`);
    }
    const peers = count("SELECT COUNT(*) AS n FROM blob_refs WHERE caller <> ''")
      + count("SELECT COUNT(*) AS n FROM blobs WHERE pending_ref IS NOT NULL AND state <> 'committed' AND pending_ref_caller <> ''");
    if (peers >= this.limits.maxRefsTotal) {
      throw new CollabStoreError('too-many-refs', `Files from other devices already hold the ${this.limits.maxRefsTotal} references this device keeps for them; this one was not recorded.`);
    }
  }

  /** Records a reference for a caller ('' for this device's own): only on committed content that is present, within the caps. */
  private recordRef(hash: string, ref: string, caller: string): void {
    this.database.transaction(() => {
      const row = this.row(hash);
      if (row?.state !== 'committed' || sizeOf(blobFile(this.paths, hash)) !== Number(row.length)) throw new CollabStoreError('not-committed', 'Only content that is here and verified can be referenced.');
      this.refRoom(hash, ref, caller);
      this.db.prepare('INSERT OR IGNORE INTO blob_refs (hash, ref, added_at, caller) VALUES (?, ?, ?, ?)').run(hash, ref, this.now(), caller);
    });
  }

  /** A record references content: allowed only for committed content that is present. This device's own reference. */
  addRef(hash: string, ref: string): void {
    if (typeof ref !== 'string' || !ref || ref.length > 240) throw new CollabStoreError('bad-id', 'A reference is 1 to 240 characters.');
    this.recordRef(hash, ref, '');
  }

  removeRef(hash: string, ref: string): boolean {
    return this.database.transaction(() => Number(this.db.prepare('DELETE FROM blob_refs WHERE hash = ? AND ref = ?').run(hash, ref).changes) > 0);
  }

  refs(hash: string): string[] {
    return (this.db.prepare('SELECT ref FROM blob_refs WHERE hash = ? ORDER BY ref').all(hash) as Array<{ ref: string }>).map((r) => r.ref);
  }

  /** The content a record references (an artifact's versions, for example), by reference. */
  hashesFor(ref: string): string[] {
    return (this.db.prepare('SELECT hash FROM blob_refs WHERE ref = ? ORDER BY hash').all(ref) as Array<{ hash: string }>).map((r) => r.hash);
  }

  // ---- reading ----

  /**
   * Whether content can be used. Committed content is hashed (as a stream) unless it was hashed right in this open and
   * has not changed on disk since; `deep` hashes it regardless. Callers asking while a hash of the same content runs
   * share it. A hash this call starts is counted against the caller's window and the overall one (none for a local call).
   * `o.caller` is the stable identity of the device served (its device id), never a connection id; see `BlobCall`.
   */
  async status(hash: string, o: BlobCall & { deep?: boolean }): Promise<BlobStatus> {
    const key = who(o);
    return this.check(hash, key, o.deep === true);
  }

  private async check(hash: string, key: string, deep: boolean): Promise<BlobStatus> {
    if (typeof hash !== 'string' || !SHA256_RE.test(hash)) return 'unknown';
    const row = this.row(hash);
    if (!row) return 'unknown';
    if (row.state !== 'committed') return 'pending';
    const file = blobFile(this.paths, hash);
    let st: fs.Stats;
    try { st = fs.statSync(file); } catch { this.verifiedCache.delete(hash); return 'missing'; }
    if (!st.isFile()) return 'missing';
    if (st.size !== Number(row.length)) { this.verifiedCache.delete(hash); return 'corrupt'; }
    const stamp = `${st.size}:${st.mtimeMs}`;
    if (!deep && this.verifiedCache.get(hash) === stamp) return 'available';
    let flight = this.inflight.get(hash);
    if (!flight) {
      // charged before anything is read, so a caller past its window starts nothing
      this.charge(key, st.size);
      const entry: Flight = { job: undefined as unknown as Flight['job'], stale: false };
      entry.job = this.hash(file).finally(() => { if (this.inflight.get(hash) === entry) this.inflight.delete(hash); });
      this.inflight.set(hash, entry);
      flight = entry;
    }
    let got: { hash: string; length: number };
    try { got = await flight.job; } catch (error) { if (!exists(file)) return 'missing'; throw error; }
    // a hash that ran across a replacement of the file by the store says nothing about the new file: not cached
    const same = !flight.stale;
    if (got.hash !== hash || got.length !== st.size) { if (same) this.verifiedCache.delete(hash); return 'corrupt'; }
    if (same) this.verifiedCache.set(hash, stamp);
    return 'available';
  }

  /**
   * The path of content that is available now, for a stream to read; throws `not-committed` with what it is instead.
   * `o.caller` is the stable identity of the device served (its device id), never a connection id; see `BlobCall`.
   */
  async availablePath(hash: string, o: BlobCall): Promise<string> {
    const s = await this.check(hash, who(o), false);
    if (s !== 'available') throw new CollabStoreError('not-committed', `That content is ${s}.`);
    return blobFile(this.paths, hash);
  }

  /** Every referenced piece of content, hashed: which are missing and which are corrupt. This device's own check. */
  async audit(): Promise<{ checked: number; missing: string[]; corrupt: string[] }> {
    const hashes = (this.db.prepare('SELECT DISTINCT hash FROM blob_refs ORDER BY hash').all() as Array<{ hash: string }>).map((r) => r.hash);
    const missing: string[] = [], corrupt: string[] = [];
    for (const hash of hashes) {
      const s = await this.check(hash, '', true);
      if (s === 'missing') missing.push(hash); else if (s === 'corrupt') corrupt.push(hash);
    }
    return { checked: hashes.length, missing, corrupt };
  }

  counts(): { blobs: number; bytes: number } {
    const r = this.db.prepare("SELECT COUNT(*) AS n, COALESCE(SUM(length), 0) AS b FROM blobs WHERE state = 'committed'").get() as { n: number; b: number };
    return { blobs: Number(r.n), bytes: Number(r.b) };
  }

  /** How many entries the in-memory maps hold (for the tests that bound them). */
  memory(): { verified: number; inflight: number; pins: number; budgets: number; writing: number } {
    return { verified: this.verifiedCache.size, inflight: this.inflight.size, pins: this.pins.size, budgets: this.budgets.size, writing: this.writing.size };
  }

  /**
   * Deletes committed content no record references, once it has been unreferenced for `graceMs` since it was committed
   * (so content committed a moment before its record references it is never taken), and files in the blob folders that no
   * row names. The row goes before the file: a crash between leaves an unnamed file, which the next pass removes.
   */
  collectGarbage(o: { graceMs?: number } = {}): { deleted: number; untracked: number } {
    this.database.writable();
    const before = this.now() - (o?.graceMs ?? 10 * 60_000);
    const doomed = (this.db.prepare(`SELECT hash FROM blobs b WHERE state = 'committed' AND committed_at <= ? AND NOT EXISTS (SELECT 1 FROM blob_refs r WHERE r.hash = b.hash)`).all(before) as Array<{ hash: string }>).map((r) => r.hash);
    let deleted = 0;
    for (const hash of doomed) {
      // content a writer or a transfer is checking right now is left for a later pass: its answer is about to be recorded
      if (this.pins.has(hash)) continue;
      const gone = this.database.transaction(() => Number(this.db.prepare(`DELETE FROM blobs WHERE hash = ? AND state = 'committed' AND NOT EXISTS (SELECT 1 FROM blob_refs r WHERE r.hash = ?)`).run(hash, hash).changes) > 0);
      if (gone) { rm(blobFile(this.paths, hash)); this.replaced(hash); deleted += 1; }
    }
    let untracked = 0;
    let dirs: string[] = [];
    try { dirs = fs.readdirSync(this.paths.blobs).filter((d) => /^[0-9a-f]{2}$/.test(d)); } catch { dirs = []; }
    for (const d of dirs) {
      for (const name of fs.readdirSync(path.join(this.paths.blobs, d))) {
        if (SHA256_RE.test(name) && name.startsWith(d) && (this.row(name) || this.pins.has(name))) continue;
        rm(path.join(this.paths.blobs, d, name));
        untracked += 1;
      }
    }
    return { deleted, untracked };
  }

  // ---- chunked receipt ----

  /** A caller's transfer by its id, or undefined: another caller's transfer of the same id is never found. */
  private findTransfer(caller: string, id: string): TransferRow | undefined {
    return this.db.prepare('SELECT * FROM transfers WHERE caller = ? AND id = ?').get(caller, id) as TransferRow | undefined;
  }

  private byKey(key: number): TransferRow | undefined {
    return this.db.prepare('SELECT * FROM transfers WHERE key = ?').get(key) as TransferRow | undefined;
  }

  /** A caller's transfer, or `unknown-transfer`, the same answer for an id that never existed and for another caller's. */
  private transferRow(caller: string, id: string): TransferRow {
    const row = this.findTransfer(caller, checkTransferId(id));
    if (!row) throw unknownTransfer();
    return row;
  }

  private statusByKey(key: number): TransferStatus {
    const row = this.byKey(key);
    if (!row) throw unknownTransfer();
    return this.describe(row);
  }

  private createTemp(name: string): void {
    fs.mkdirSync(this.paths.staging, { recursive: true });
    const fd = fs.openSync(this.temp(name), 'wx');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
  }

  /** A transfer leaves receiving for good: its chunk records and expected hashes go, and old finished rows are forgotten. */
  private endTransfer(key: number, state: 'committed' | 'failed' | 'cancelled' | 'expired', error: string | null = null, detail: string | null = null): void {
    this.db.prepare('UPDATE transfers SET state = ?, error = ?, detail = ?, updated_at = ? WHERE key = ?').run(state, error, detail, this.now(), key);
    this.db.prepare('DELETE FROM transfer_chunks WHERE transfer_key = ?').run(key);
    this.db.prepare('DELETE FROM transfer_expected WHERE transfer_key = ?').run(key);
    const owner = this.db.prepare('SELECT caller FROM transfers WHERE key = ?').get(key) as { caller: string } | undefined;
    this.pruneTransfers(owner?.caller ?? '');
  }

  /** Forgets a caller's oldest finished rows past the bound. Only that caller's: another's churn never evicts them. */
  private pruneTransfers(caller: string): void {
    this.db.prepare(`DELETE FROM transfers WHERE caller = ? AND state IN ${FINISHED} AND key NOT IN (SELECT key FROM transfers WHERE caller = ? AND state IN ${FINISHED} ORDER BY updated_at DESC, key DESC LIMIT ?)`)
      .run(caller, caller, this.limits.finishedTransfersKept);
  }

  /** What a transfer of content that is here reports, with no row behind it. */
  private presentStatus(id: string, m: ContentManifest): TransferStatus {
    const chunkCount = Math.ceil(m.length / m.chunkSize);
    return { id, hash: m.hash, length: m.length, chunkSize: m.chunkSize, chunkCount, verifiedChunks: chunkCount, missing: [], state: 'committed', error: null, detail: null };
  }

  /** Throws `too-many-transfers`, `oversize`, `quota` or `disk-space`: every limit of a new receipt, none of which reads a file. */
  private checkBegin(m: TransferManifest, caller: string): void {
    // counted per caller first, so one sender's stalled transfers never take another sender's turns; the overall count
    // bounds what every sender together can hold open
    const mine = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM transfers WHERE state IN ${ACTIVE} AND caller = ? AND id <> ?`).get(caller, m.id) as { n: number }).n);
    if (mine >= this.limits.maxTransfers) throw new CollabStoreError('too-many-transfers', `At most ${this.limits.maxTransfers} files from one sender are received at once; this one waits its turn.`);
    const all = Number((this.db.prepare(`SELECT COUNT(*) AS n FROM transfers WHERE state IN ${ACTIVE} AND NOT (caller = ? AND id = ?)`).get(caller, m.id) as { n: number }).n);
    if (all >= this.limits.maxTransfersTotal) throw new CollabStoreError('too-many-transfers', `At most ${this.limits.maxTransfersTotal} files are received at once from every sender together; this one waits its turn.`);
    // content with a row is already counted by it (a re-receipt replaces its file), so it is not counted twice
    this.checkSpace(m.length, this.row(m.hash) ? m.length : 0);
  }

  /**
   * Accepts a manifest. The same caller's same id with the same manifest resumes; a failed or cancelled one starts again,
   * and so does a committed one whose content is no longer here and right; the same id with another manifest is refused.
   * Another caller's transfer of the same id is never seen: it is a different transfer. The number of transfers at once,
   * the quota and free space are checked on every path before any content is hashed or anything is created. Content
   * already here and right is answered from the blob as committed with nothing to receive, and no row is made for it (an
   * id that already had a row is brought up to date instead); `ref`, when given, is recorded on it inside the pin, so
   * the collector cannot take the content between the answer and the reference. On the receiving path `ref` is not kept:
   * it is given again to `finishTransfer`.
   * `o.caller` is the stable identity of the device served (its device id), never a connection id; see `BlobCall`.
   */
  async beginTransfer(m: TransferManifest, o: BlobCall & { ref?: string }): Promise<TransferStatus> {
    this.database.writable();
    if (!m || typeof m !== 'object') throw new CollabStoreError('bad-manifest', 'A transfer needs its manifest.');
    checkTransferId(m.id);
    if (typeof m.hash !== 'string' || !SHA256_RE.test(m.hash)) throw new CollabStoreError('bad-manifest', 'A transfer names its content by SHA-256.');
    if (!Number.isSafeInteger(m.length) || m.length < 0) throw new CollabStoreError('bad-manifest', 'A transfer needs its length in bytes.');
    if (!Number.isSafeInteger(m.chunkSize) || m.chunkSize < CHUNK_BYTES.min || m.chunkSize > CHUNK_BYTES.max) throw new CollabStoreError('bad-manifest', `A chunk is between ${fmt(CHUNK_BYTES.min)} and ${fmt(CHUNK_BYTES.max)}.`);
    if (m.length > this.limits.maxBlobBytes) throw new CollabStoreError('oversize', `This file is larger than the ${fmt(this.limits.maxBlobBytes)} a shared project takes in one piece.`);
    const chunkCount = Math.ceil(m.length / m.chunkSize);
    if (chunkCount > this.limits.maxChunks) throw new CollabStoreError('bad-manifest', 'The transfer has more chunks than one manifest may name.');
    if (m.chunkHashes !== undefined && (!Array.isArray(m.chunkHashes) || m.chunkHashes.length !== chunkCount || m.chunkHashes.some((x) => typeof x !== 'string' || !SHA256_RE.test(x)))) throw new CollabStoreError('bad-manifest', 'The manifest\'s chunk hashes do not match its chunks.');
    const digest = m.chunkHashes ? createHash('sha256').update(m.chunkHashes.join(',')).digest('hex') : null;
    const ref = checkRef(o?.ref);
    const caller = who(o);
    // pinned from the check to the record, so the collector cannot take the content between them
    const unpin = this.pin(m.hash);
    try {
      const known = this.row(m.hash);
      if (known && Number(known.length) !== m.length) throw new CollabStoreError('bad-manifest', 'This content is known here with another length.');
      // this caller's transfer under way with this id: resumed (or refused) from its row, with no hash
      const resumed = (): TransferStatus | null => {
        const found = this.findTransfer(caller, m.id);
        if (!found) return null;
        if (found.hash !== m.hash || Number(found.length) !== m.length || Number(found.chunk_size) !== m.chunkSize) throw new CollabStoreError('bad-manifest', 'A transfer with this id has another manifest.');
        if (found.state !== 'receiving' && found.state !== 'finishing') return null;
        if (found.chunk_digest !== digest) throw new CollabStoreError('bad-manifest', 'A transfer with this id has other chunk hashes.');
        return this.describe(found);
      };
      const under = resumed();
      if (under) return under;
      // every limit before any hash: a full set of transfers, the quota or the disk refuse here, at no cost
      this.checkBegin(m, caller);
      if (known?.state === 'committed' && await this.have(m.hash, caller)) {
        // already here: answered from the blob. Only a row this id already had is brought up to date; none is made,
        // so naming content that is here cannot mint finished rows to push anyone's out
        // the reference first: one past its caller's cap refuses the begin before anything is brought up to date
        if (ref) this.recordRef(m.hash, ref, caller);
        const found = this.findTransfer(caller, m.id);
        if (found && found.state !== 'committed') this.database.transaction(() => this.endTransfer(found.key, 'committed'));
        const after = found ? this.byKey(found.key) : undefined;
        const answer = after ? this.describe(after) : this.presentStatus(m.id, m);
        return ref ? { ...answer, refRecorded: true } : answer;
      }
      // the hash awaited: a begin of the same id may have started meanwhile, and the limits may have filled
      const meanwhile = resumed();
      if (meanwhile) return meanwhile;
      this.checkBegin(m, caller);
      return this.startReceipt(m, chunkCount, digest, caller);
    } finally { unpin(); }
  }

  /** Creates the transfer's file and row (or starts a finished row again). Synchronous from the checks to the write. */
  private startReceipt(m: TransferManifest, chunkCount: number, digest: string | null, caller: string): TransferStatus {
    const now = this.now();
    const tempName = randomName('tx');
    this.createTemp(tempName);
    let key = 0;
    try {
      this.database.transaction(() => {
        this.db.prepare(`INSERT INTO transfers (caller, id, hash, length, chunk_size, chunk_count, chunk_digest, temp_name, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'receiving', ?, ?)
          ON CONFLICT (caller, id) DO UPDATE SET chunk_digest = excluded.chunk_digest, temp_name = excluded.temp_name, state = excluded.state, error = NULL, detail = NULL, updated_at = excluded.updated_at`)
          .run(caller, m.id, m.hash, m.length, m.chunkSize, chunkCount, digest, tempName, now, now);
        key = Number((this.db.prepare('SELECT key FROM transfers WHERE caller = ? AND id = ?').get(caller, m.id) as { key: number }).key);
        this.db.prepare('DELETE FROM transfer_chunks WHERE transfer_key = ?').run(key);
        this.db.prepare('DELETE FROM transfer_expected WHERE transfer_key = ?').run(key);
        if (m.chunkHashes) {
          const put = this.db.prepare('INSERT INTO transfer_expected (transfer_key, idx, chunk_hash) VALUES (?, ?, ?)');
          m.chunkHashes.forEach((h, i) => put.run(key, i, h));
        }
      });
    } catch (error) { rm(this.temp(tempName)); throw error; }
    return this.statusByKey(key);
  }

  /**
   * One chunk of the caller's own transfer: its length must be exactly its place's, and its hash the manifest's when the
   * manifest has them; otherwise it is refused and nothing is written (the sender can send it again). Only a receiving
   * transfer takes chunks; one being finished refuses them. The bytes are flushed before the chunk is recorded, so a
   * recorded chunk is on disk. A full disk fails the transfer and removes what it had written.
   * `o.caller` is the stable identity of the device served (its device id), never a connection id; see `BlobCall`.
   */
  async receiveChunk(id: string, index: number, bytes: Uint8Array, o: BlobCall): Promise<TransferStatus> {
    this.database.writable();
    const t = this.transferRow(who(o), id);
    if (t.state !== 'receiving') throw new CollabStoreError('transfer-state', `This transfer is ${t.state}, so it takes no more chunks.`);
    const count = Number(t.chunk_count), size = Number(t.chunk_size), length = Number(t.length);
    if (!Number.isSafeInteger(index) || index < 0 || index >= count) throw new CollabStoreError('bad-index', 'That chunk is not in the manifest.');
    if (!(bytes instanceof Uint8Array)) throw new CollabStoreError('bad-value', 'A chunk is bytes.');
    const expected = index === count - 1 ? length - index * size : size;
    if (bytes.byteLength !== expected) throw new CollabStoreError('chunk-length', `Chunk ${index} should be ${expected} bytes and was ${bytes.byteLength}; it was not kept.`);
    const got = createHash('sha256').update(bytes).digest('hex');
    const want = (this.db.prepare('SELECT chunk_hash FROM transfer_expected WHERE transfer_key = ? AND idx = ?').get(t.key, index) as { chunk_hash: string } | undefined)?.chunk_hash;
    if (want && want !== got) throw new CollabStoreError('chunk-corrupt', `Chunk ${index} does not match its hash; it was not kept.`);
    const had = this.db.prepare('SELECT chunk_hash FROM transfer_chunks WHERE transfer_key = ? AND idx = ?').get(t.key, index) as { chunk_hash: string } | undefined;
    if (had?.chunk_hash === got) return this.describe(t);
    // registered before the first await, so a finish that starts after this point waits for the write to end
    const write = (async () => {
      await this.database.faults.write?.(bytes.byteLength);
      const fh = await fs.promises.open(this.temp(t.temp_name), 'r+');
      try { await fh.write(bytes, 0, bytes.byteLength, index * size); await fh.sync(); } finally { await fh.close(); }
    })();
    const set = this.writing.get(t.key) ?? new Set<Promise<unknown>>();
    this.writing.set(t.key, set);
    set.add(write);
    try {
      await write;
    } catch (error) {
      if (error instanceof SimulatedCrash) throw error;
      // a write that outlived its transfer (cancelled or failed while the write was held up) finds its file gone: that
      // is the transfer having stopped, said with a code, not a file-system error
      const still = this.byKey(t.key);
      if (!still || (still.state !== 'receiving' && still.state !== 'finishing') || still.temp_name !== t.temp_name) {
        throw new CollabStoreError('transfer-state', 'This transfer stopped while the chunk was being written; the chunk was not kept.');
      }
      if (isDiskFull(error)) {
        this.failTransfer(still, 'disk-full', 'The disk filled up while this file was received; what had arrived was removed. Free some space and receive it again.');
        throw new CollabStoreError('disk-full', 'The disk filled up while this file was received; what had arrived was removed.');
      }
      throw error;
    } finally {
      set.delete(write);
      if (!set.size && this.writing.get(t.key) === set) this.writing.delete(t.key);
    }
    this.database.transaction(() => {
      // recorded only while the same file is still this transfer's (not after a cancel or a failure removed it)
      const now = this.byKey(t.key);
      if (now && (now.state === 'receiving' || now.state === 'finishing') && now.temp_name === t.temp_name) {
        this.db.prepare('INSERT OR REPLACE INTO transfer_chunks (transfer_key, idx, chunk_hash) VALUES (?, ?, ?)').run(t.key, index, got);
        // a chunk that arrived is what keeps a transfer from expiring (`expireTransfers` reads this time)
        this.db.prepare('UPDATE transfers SET updated_at = ? WHERE key = ?').run(this.now(), t.key);
      }
    });
    return this.statusByKey(t.key);
  }

  /**
   * Once every chunk is in: the transfer moves to `finishing` (no more chunks), chunk writes already under way are waited
   * for, and the file is renamed to a private name before its length and SHA-256 are checked, so the bytes checked are
   * the bytes installed. Then it goes through the journal into place. A mismatch fails the transfer and removes its file;
   * nothing that does not match is ever committed or referenced. Chunk writes that do not end within `chunkWriteMs` put
   * the transfer back to receiving (`write-timeout`), where it can be cancelled or finished again.
   *
   * Only the caller's own transfer is found. An id with no row (content that was already here never had one, and a
   * finished row may have been forgotten) is answered from the blob when the caller gives the content's `manifest`:
   * committed, with `ref` recorded under the pin, when the content is here and hashes right; `unknown-transfer` otherwise.
   * `o.caller` is the stable identity of the device served (its device id), never a connection id; see `BlobCall`.
   */
  async finishTransfer(id: string, o: BlobCall & { ref?: string; manifest?: ContentManifest }): Promise<TransferStatus> {
    this.database.writable();
    const ref = checkRef(o?.ref);
    const caller = who(o);
    const t = this.findTransfer(caller, checkTransferId(id));
    if (!t) {
      const m = contentManifest(o?.manifest);
      if (!m) throw unknownTransfer();
      const unpin = this.pin(m.hash);
      try {
        const blob = this.row(m.hash);
        if (blob?.state !== 'committed' || Number(blob.length) !== m.length || !(await this.have(m.hash, caller))) throw unknownTransfer();
        if (ref) this.recordRef(m.hash, ref, caller);
        const answer = this.presentStatus(id, m);
        return ref ? { ...answer, refRecorded: true } : answer;
      } finally { unpin(); }
    }
    // pinned from the "already have it" check to the record, so the collector cannot take the content in between
    const unpin = this.pin(t.hash);
    try { return await this.finishPinned(t, ref, caller); } finally { unpin(); }
  }

  /** Resolves true when every write settled, false when `chunkWriteMs` passed first. */
  private async writesSettle(writes: Array<Promise<unknown>>): Promise<boolean> {
    if (!writes.length) return true;
    let timer: NodeJS.Timeout | undefined;
    const late = new Promise<false>((resolve) => { timer = setTimeout(() => resolve(false), this.limits.chunkWriteMs); timer.unref?.(); });
    try { return await Promise.race([Promise.allSettled(writes).then(() => true as const), late]); } finally { clearTimeout(timer); }
  }

  private async finishPinned(t: TransferRow, ref: string | undefined, caller: string): Promise<TransferStatus> {
    const key = t.key;
    const answer = (status: TransferStatus): TransferStatus => (ref ? { ...status, refRecorded: true } : status);
    if (t.state === 'committed') { if (ref) this.recordRef(t.hash, ref, caller); return answer(this.describe(t)); }
    if (t.state !== 'receiving') throw new CollabStoreError('transfer-state', `This transfer is ${t.state}.`);
    const arrived = () => Number((this.db.prepare('SELECT COUNT(*) AS n FROM transfer_chunks WHERE transfer_key = ?').get(key) as { n: number }).n);
    const have0 = arrived();
    if (have0 < Number(t.chunk_count)) throw new CollabStoreError('transfer-state', `${Number(t.chunk_count) - have0} chunks have not arrived yet.`);
    // a reference past its caller's cap is refused before the file is hashed or moved; the transfer stays receiving and
    // can be finished without it. It is checked again where it is reserved, below, for calls running at once
    if (ref) this.refRoom(t.hash, ref, caller);
    this.database.transaction(() => this.db.prepare("UPDATE transfers SET state = 'finishing', updated_at = ? WHERE key = ?").run(this.now(), key));
    let tempName = t.temp_name;
    const back = () => this.database.transaction(() => this.db.prepare("UPDATE transfers SET state = 'receiving', temp_name = ?, updated_at = ? WHERE key = ? AND state = 'finishing'").run(tempName, this.now(), key));
    const failed = (code: string, detail: string) => { const row = this.byKey(key); if (row) this.failTransfer(row, code, detail); };
    try {
      if (!(await this.writesSettle([...(this.writing.get(key) ?? [])]))) {
        // a write that never returns must not hold the transfer in finishing for good: back to receiving, where a cancel
        // works; the write stays registered, so a later finish waits for it again (with the same deadline)
        back();
        throw new CollabStoreError('write-timeout', 'A chunk of this file is still being written after the time allowed; the file was not finished. Finish it again or cancel it.');
      }
      const have = arrived();
      if (have < Number(t.chunk_count)) { back(); throw new CollabStoreError('transfer-state', `${Number(t.chunk_count) - have} chunks have not arrived yet.`); }
      // the file is renamed to a name nothing else writes to, then hashed: what is checked is what is installed
      const own = randomName('fin');
      if (exists(this.temp(tempName))) {
        renameWithRetry(this.temp(tempName), this.temp(own));
        tempName = own;
        this.database.transaction(() => this.db.prepare('UPDATE transfers SET temp_name = ? WHERE key = ?').run(own, key));
      }
      const file = this.temp(tempName);
      const got = exists(file) ? await this.hash(file) : { hash: '', length: -1 };
      if (got.length !== Number(t.length)) { failed('length-mismatch', 'The received file is not the length its manifest declared; it was removed.'); throw new CollabStoreError('length-mismatch', 'The received file is not the length its manifest declared; it was removed.'); }
      if (got.hash !== t.hash) { failed('hash-mismatch', 'The received file does not match its hash; it was removed. Receive it again.'); throw new CollabStoreError('hash-mismatch', 'The received file does not match its hash; it was removed.'); }
      if (await this.have(t.hash, caller)) {
        if (ref) this.recordRef(t.hash, ref, caller);
        rm(file);
      } else {
        const existing = this.row(t.hash);
        if (existing && existing.state !== 'committed') { back(); throw new CollabStoreError('transfer-state', 'This content is being written already.'); }
        this.database.transaction(() => {
          if (ref) this.refRoom(t.hash, ref, caller);
          // a committed row whose file is missing or wrong keeps its length (equal to this verified one) and its references
          if (existing) this.db.prepare("UPDATE blobs SET state = 'verified', temp_name = ?, pending_ref = ?, pending_ref_caller = ? WHERE hash = ?").run(tempName, ref ?? null, caller, t.hash);
          else this.db.prepare("INSERT INTO blobs (hash, length, state, temp_name, pending_ref, pending_ref_caller, created_at) VALUES (?, ?, 'verified', ?, ?, ?, ?)").run(t.hash, Number(t.length), tempName, ref ?? null, caller, this.now());
        });
        try {
          this.fault('verified');
          this.install(t.hash, file);
          this.fault('renamed');
        } catch (error) {
          if (error instanceof SimulatedCrash) throw error;
          this.discardRow(t.hash);
          failed('install-failed', 'The received file could not be put in place; it was removed. Receive it again.');
          throw error;
        }
        this.commitRow(t.hash);
        // the bytes just installed are the bytes just hashed: recorded, so the next check costs nothing
        this.remember(t.hash);
      }
      this.database.transaction(() => this.endTransfer(key, 'committed'));
      const after = this.byKey(key);
      return answer(after ? this.describe(after) : this.presentStatus(t.id, { hash: t.hash, length: Number(t.length), chunkSize: Number(t.chunk_size) }));
    } catch (error) {
      // a transfer that did not fail outright goes back to receiving (back() changes only a row still finishing)
      if (!(error instanceof SimulatedCrash)) back();
      throw error;
    }
  }

  /**
   * Stops the caller's own transfer that is receiving and removes what arrived. One being finished cannot be cancelled.
   * Another caller's transfer is never found: one sender cannot cancel another's. `o.caller` is the served device's stable
   * id (see `BlobCall`). This device's code alone may end any caller's transfer, with `{ local: LOCAL_CALLER, owner }`
   * naming that caller; `local` with no owner ends this device's own transfers and those schema 1 left (caller '').
   */
  cancelTransfer(id: string, o: BlobCall | OwnerCall): TransferStatus {
    this.database.writable();
    const t = this.transferRow(ownerOf(o), id);
    if (t.state === 'finishing') throw new CollabStoreError('transfer-state', 'This transfer is being finished.');
    if (t.state === 'receiving') {
      rm(this.temp(t.temp_name));
      this.database.transaction(() => this.endTransfer(t.key, 'cancelled'));
    }
    const after = this.byKey(t.key);
    return after ? this.describe(after) : { ...this.describe(t), state: 'cancelled', missing: [] };
  }

  private failTransfer(t: TransferRow, code: string, detail: string): void {
    rm(this.temp(t.temp_name));
    this.database.transaction(() => this.endTransfer(t.key, 'failed', code, detail));
  }

  /**
   * Expires every receiving transfer, whoever's, that has had no chunk for `idleMs` (by default `transferIdleMs`): its
   * staged bytes are removed and its row says `expired` (error `expired`), so its sender is told why and can begin the
   * same id again from the first chunk. Expired rows older than `expiredKeptMs` are forgotten. A transfer with a chunk
   * being written right now is left alone, and one being finished is not idle. The store has no timers: crash recovery
   * runs this when the store opens, and the engine calls it on a timer of its own. This device's own call.
   */
  expireTransfers(idleMs: number = this.limits.transferIdleMs): { expired: number; forgotten: number } {
    this.database.writable();
    if (typeof idleMs !== 'number' || !Number.isFinite(idleMs) || idleMs < 0) throw new CollabStoreError('bad-value', 'An idle time is a number of milliseconds, zero or more.');
    const now = this.now();
    let expired = 0;
    for (const t of this.db.prepare("SELECT * FROM transfers WHERE state = 'receiving' AND updated_at <= ?").all(now - idleMs) as TransferRow[]) {
      // a chunk being written is activity, whatever the row's time says; its write records the chunk and the time
      if (this.writing.has(t.key)) continue;
      rm(this.temp(t.temp_name));
      this.database.transaction(() => this.endTransfer(t.key, 'expired', 'expired', `Nothing arrived for this file for ${span(idleMs)}, so what had arrived was removed. Send it again from the start.`));
      expired += 1;
    }
    const forgotten = this.database.transaction(() => Number(this.db.prepare("DELETE FROM transfers WHERE state = 'expired' AND updated_at <= ?").run(now - this.limits.expiredKeptMs).changes));
    return { expired, forgotten };
  }

  /**
   * Where the caller's transfer stands. Only the caller's own transfers are answered (another caller's id is
   * `unknown-transfer`). A finished transfer whose row was forgotten past its caller's bound (or content that was already
   * here, which never had one) is answered from the blob when the caller gives the content's manifest: committed only
   * when the content is committed at that length and its bytes are known to hash right, from the verified cache or a
   * hash counted against the caller's budget; `unknown-transfer` otherwise, so the sender begins again.
   * `o.caller` is the stable identity of the device served (its device id), never a connection id; see `BlobCall`.
   */
  async transferStatus(id: string, o: BlobCall & { manifest?: ContentManifest }): Promise<TransferStatus> {
    const caller = who(o);
    const found = this.findTransfer(caller, checkTransferId(id));
    if (found) return this.describe(found);
    const m = contentManifest(o?.manifest);
    if (m) {
      const blob = this.row(m.hash);
      if (blob?.state === 'committed' && Number(blob.length) === m.length && (await this.check(m.hash, caller, false)) === 'available') return this.presentStatus(id, m);
    }
    throw unknownTransfer();
  }

  private describe(t: TransferRow): TransferStatus {
    const count = Number(t.chunk_count);
    const done = new Set((this.db.prepare('SELECT idx FROM transfer_chunks WHERE transfer_key = ?').all(t.key) as Array<{ idx: number }>).map((r) => Number(r.idx)));
    const missing: number[] = [];
    if (t.state === 'receiving' || t.state === 'finishing') for (let i = 0; i < count && missing.length < 256; i++) if (!done.has(i)) missing.push(i);
    return {
      id: t.id, hash: t.hash, length: Number(t.length), chunkSize: Number(t.chunk_size), chunkCount: count,
      verifiedChunks: t.state === 'committed' ? count : done.size, missing, state: t.state, error: t.error, detail: t.detail,
    };
  }

  /** How many transfer rows are kept, by state (for tests and the status of the store). */
  transferCounts(): Record<TransferState, number> {
    const out: Record<TransferState, number> = { receiving: 0, finishing: 0, committed: 0, failed: 0, cancelled: 0, expired: 0 };
    for (const r of this.db.prepare('SELECT state, COUNT(*) AS n FROM transfers GROUP BY state').all() as Array<{ state: TransferState; n: number }>) out[r.state] = Number(r.n);
    return out;
  }
}

// whatever a file or SQLite throws inside the blob store leaves as a coded CollabStoreError (store fix pass 3, item 7)
guardStoreMethods(BlobStore);

function fmt(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${+(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${+(bytes / 1024 ** 2).toFixed(1)} MB`;
  if (bytes >= 1024) return `${+(bytes / 1024).toFixed(1)} KB`;
  return `${bytes} bytes`;
}
