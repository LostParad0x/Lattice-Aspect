import path from 'node:path';
import type { BridgeFileState, PreservedVersion } from '../../../shared/collab/bridge.js';
import type { DocumentId, TextFormat } from '../../../shared/collab/documents.js';
import { bytesHash } from './docs-adapter.js';
import type { FsPort } from './ports.js';

/**
 * The bridge's durable record (BRIEF 7.2: "the exact last projected disk hash, document revision, and origin"), one JSON
 * file in a folder the caller names, written with the repository's durable write, plus a side store of content-addressed
 * blobs beside it.
 *
 * The side store holds two kinds of bytes, both named by their SHA-256:
 * - baselines: the text last projected to (or found identical on) disk, as UTF-8. The three-way merge of an external save
 *   needs it, and the document may have moved on by the time the save arrives. Keeping it here costs one extra copy of
 *   each bridged file's last shared text (at most 4 MiB each, the live-edit limit) and one extra write per projection;
 *   asking the engine for the text at a past revision would instead need it to keep history the compaction drops.
 * - preserved local versions (in `preserved/`, apart): bytes the bridge set aside instead of overwriting or dropping
 *   them. A peer can cause these (by mapping a path onto local work), so they are bounded by bytes and count, a version
 *   is dropped when a newer one replaces it, and a file too large to read into memory is never copied at all.
 *
 * A projection is written ahead as an intent (`pending`) before the file itself, so a kill between installing the file
 * and recording it is recognised at the next start by hash: the file on disk equals the intent, and it is adopted, with
 * no edit duplicated or lost.
 */

const LOCK_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

/** The bound on preserved versions: bytes and count. Baselines are bounded by the mapping (one per file, at most 4 MiB). */
export interface SideStoreLimits { maxBytes: number; maxCount: number }
export const DEFAULT_SIDE_STORE: SideStoreLimits = { maxBytes: 256 * 1024 * 1024, maxCount: 2_000 };

export class SideStoreFull extends Error { constructor() { super('the side store for preserved versions is full'); } }

export type RecordOrigin = 'attach' | 'project' | 'external-tool';

export interface PendingProjection {
  diskHash: string;
  textHash: string;
  revision: number;
  epoch: number;
  format: TextFormat;
  at: number;
}

export interface HeldState {
  state: BridgeFileState;
  detail: string | null;
  preserved: PreservedVersion | null;
  proposalId: string | null;
  /** Set when the person chose to decide later, so the page does not ask again on every save. */
  later: boolean;
}

export interface BridgeRecord {
  path: string;
  docId: DocumentId;
  /** SHA-256 of the bytes last projected to disk, or found identical when attaching. Modification times are never used. */
  diskHash: string | null;
  /** SHA-256 of the baseline text (the side store's name for it). */
  textHash: string | null;
  revision: number | null;
  epoch: number | null;
  format: TextFormat | null;
  origin: RecordOrigin | null;
  pending: PendingProjection | null;
  /** A state that holds the file until the person or the project settles it; null when the file is bridged normally. */
  held: HeldState | null;
  /** False once the project renamed or deleted the path while local changes were kept: listed, never written. */
  mapped: boolean;
  updatedAt: number;
  /**
   * The witness behind `diskHash` (4B.md, "Fix pass 3", the one rule): set only when the bridge itself saw this path hold
   * exactly the document's bytes (a projection it completed, an attach that found the project's own bytes, a save the
   * project accepted). A record copied to another path by a rename keeps the old path here, a record for another
   * document keeps that document, and a `diskHash` set any other way (a choice, a carried rename) leaves it stale, so in
   * each case the witness no longer matches and nothing leaves the disk from that path until a projection there sets it
   * again. Absent in records written before this pass.
   */
  projected?: { path: string; docId: DocumentId; diskHash: string } | null;
}

/** One rename the bridge makes in the folder, as recorded before it is made (absolute paths inside the root). */
export interface MoveStep {
  from: string;
  to: string;
  /** SHA-256 of the bytes moved (or written, for 'w'), so recovery acts only on the file it expects; null when unknown. */
  hash: string | null;
  /** The file moved is a symbolic link (moved as the link itself). */
  link?: boolean;
}

/**
 * A file operation in progress, recorded durably before its first step so a kill or a `stop` that gives up on it leaves
 * nothing the next start cannot put right (4B.md, "Fix pass 2", item 5):
 * - 'del': the delete's move aside (one step, name to `.<name>.aos-bridge-del-<hex>.tmp`); `hash` is the projected content;
 * - 'swap': the steps of a rename cycle or a case-only rename through `.<name>.aos-bridge-swap-<hex>.tmp`;
 * - 'w': a projection's temporary file (`.<name>.aos-bridge-w-<hex>.tmp`) before it is renamed onto the file;
 * - 'move' (third fix pass): one rename from the project, `forward` naming the document and both project paths. It is
 *   completed at the next start (rolled forward) and the record follows the file, because the project already moved the
 *   document; a ring ('swap') is rolled back instead.
 */
export interface OpIntent {
  id: string;
  kind: 'del' | 'swap' | 'w' | 'move';
  at: number;
  steps: MoveStep[];
  forward?: { docId: DocumentId; from: string; to: string };
}

/**
 * A preserved version no record of this folder names: left by a record written for another folder, by a record that
 * could not be read, or by a crash between keeping a copy and recording it. It is never deleted on the strength of that
 * absence; it is listed for the person, with the folder and path it came from when known, until they discard it.
 */
export interface UnclaimedMeta { hash: string; size: number; root: string | null; path: string | null; at: number | null }

/** What `load` found besides the records: a record that could not be read, or one written for another folder. */
export interface LoadReport {
  unreadable: { setAside: string | null; detail: string } | null;
  foreign: { root: string; setAside: string | null } | null;
}

interface StoreFile {
  version: 1;
  root: string;
  rootIdentity: { dev: number; ino: number } | null;
  records: BridgeRecord[];
  /** Operations in progress; absent in records written before the second fix pass. */
  ops?: OpIntent[];
  /** Preserved versions no record names, with where they came from; absent before the third fix pass. */
  unclaimed?: UnclaimedMeta[];
}

const OP_KINDS = new Set(['del', 'swap', 'w', 'move']);
const isStr = (v: unknown): v is string => typeof v === 'string';
const strOrNull = (v: unknown): boolean => v === null || typeof v === 'string';
const numOrNull = (v: unknown): boolean => v === null || typeof v === 'number';
const isObj = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);

/** The shape a record must have to be trusted at all; anything else sets the whole file aside (item 8). */
function validRecord(r: unknown): boolean {
  if (!isObj(r)) return false;
  if (!isStr(r.path) || !isStr(r.docId) || !strOrNull(r.diskHash) || !strOrNull(r.textHash) || !numOrNull(r.revision) || !numOrNull(r.epoch)) return false;
  if (typeof r.mapped !== 'boolean') return false;
  if (r.held !== null && !(isObj(r.held) && isStr(r.held.state))) return false;
  if (r.pending !== null && !(isObj(r.pending) && isStr(r.pending.diskHash) && isStr(r.pending.textHash))) return false;
  if (r.projected !== undefined && r.projected !== null && !(isObj(r.projected) && isStr(r.projected.path) && isStr(r.projected.docId) && isStr(r.projected.diskHash))) return false;
  return true;
}

function validOp(o: unknown): boolean {
  if (!isObj(o) || !isStr(o.id) || !isStr(o.kind) || !OP_KINDS.has(o.kind) || typeof o.at !== 'number' || !Array.isArray(o.steps) || o.steps.length === 0) return false;
  return o.steps.every((s) => isObj(s) && isStr(s.from) && isStr(s.to) && strOrNull(s.hash));
}

const proofKey = (r: BridgeRecord): string | null => (r.projected ? `${r.projected.path}\0${r.projected.docId}\0${r.projected.diskHash}` : null);

export class BridgeStore {
  readonly records = new Map<string, BridgeRecord>();
  /** File operations in progress, by id, saved with the records. */
  readonly ops = new Map<string, OpIntent>();
  /** Preserved versions no record names, by hash (see `UnclaimedMeta`). */
  readonly unclaimed = new Map<string, UnclaimedMeta>();
  rootIdentity: { dev: number; ino: number } | null = null;
  private chain: Promise<void> = Promise.resolve();
  /**
   * Each record's witness as it was last written to disk. The one rule asks for a durable record: a witness set in memory
   * whose save failed (a full disk, a kill) is not one, so `isDurable` compares against what the file holds.
   */
  private durable = new Map<string, string | null>();

  /** `sleep` is the bridge's own, so a retry in flight ends when the bridge stops. */
  private readonly fsp: FsPort;
  readonly dir: string;
  private readonly root: string;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly limits: SideStoreLimits;
  constructor(
    fsp: FsPort, dir: string, root: string,
    sleep: (ms: number) => Promise<void> = (ms) => new Promise((r) => setTimeout(r, ms)),
    limits: SideStoreLimits = DEFAULT_SIDE_STORE,
  ) {
    this.fsp = fsp; this.dir = dir; this.root = root; this.sleep = sleep; this.limits = limits;
  }

  /**
   * The durable write, tried again a few times more when Windows refuses it with a lock error: an antivirus scanning a
   * file just written into the side store can hold it longer than the durable write's own rename retries last.
   */
  private async write(file: string, bytes: Uint8Array): Promise<void> {
    for (let attempt = 0; ; attempt++) {
      try { await this.fsp.writeDurable(file, bytes, {}); return; } catch (error) {
        if (attempt >= 4 || !LOCK_CODES.has((error as NodeJS.ErrnoException).code ?? '')) throw error;
        await this.sleep(50 * 2 ** attempt);
      }
    }
  }

  private get file(): string { return path.join(this.dir, 'bridge.json'); }
  private blob(hash: string): string { return path.join(this.dir, 'blobs', hash); }

  /**
   * Reads the record. A file that does not parse, has the wrong shape (a record or an intent missing a field it needs),
   * or comes from a newer build is copied aside unchanged under a new name (never deleted) and the bridge starts with no
   * records: every file is then the person's own until attached again, and nothing was changed on disk. A record written
   * for another folder is copied aside the same way; the preserved versions it named are kept and listed with that
   * folder (`unclaimed`), never deleted because this folder's record does not name them.
   */
  async load(): Promise<LoadReport> {
    const report: LoadReport = { unreadable: null, foreign: null };
    let raw: Uint8Array;
    try { raw = await this.fsp.readFile(this.file); } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return report;
      // Unreadable for another reason (no permission, say): nothing is trusted, and nothing is overwritten unseen.
      report.unreadable = { setAside: null, detail: `The bridge's records could not be read (${(error as NodeJS.ErrnoException).code ?? 'error'}).` };
      return report;
    }
    let parsed: StoreFile | null = null;
    let why = '';
    try {
      const value = JSON.parse(Buffer.from(raw).toString('utf8')) as unknown;
      if (!isObj(value)) why = 'it is not a record';
      else if (value.version !== 1) why = `it is version ${String(value.version)}, which this build does not read`;
      else if (!isStr(value.root) || !Array.isArray(value.records)) why = 'it has no folder or no records';
      else if (!value.records.every(validRecord)) why = 'a file\'s record is incomplete';
      else if (value.ops !== undefined && !(Array.isArray(value.ops) && value.ops.every(validOp))) why = 'an operation in progress is incomplete';
      else parsed = value as unknown as StoreFile;
    } catch { why = 'it is not valid JSON'; }
    if (!parsed) {
      const setAside = await this.setAside(raw, 'unreadable');
      report.unreadable = { setAside, detail: `The bridge's records could not be read (${why}); nothing was changed on disk.` };
      return report;
    }
    for (const u of parsed.unclaimed ?? []) if (isObj(u) && isStr(u.hash)) this.unclaimed.set(u.hash, { hash: u.hash, size: Number(u.size) || 0, root: isStr(u.root) ? u.root : null, path: isStr(u.path) ? u.path : null, at: typeof u.at === 'number' ? u.at : null });
    if (parsed.root !== this.root) {
      // Another folder's history: not trusted here, but its kept versions are the person's, so they are listed with it.
      for (const r of parsed.records) {
        const p = r.held?.preserved;
        if (p?.stored && !this.unclaimed.has(p.hash)) this.unclaimed.set(p.hash, { hash: p.hash, size: p.size, root: parsed.root, path: r.path, at: p.at });
      }
      report.foreign = { root: parsed.root, setAside: await this.setAside(raw, 'other-folder') };
      return report;
    }
    this.rootIdentity = parsed.rootIdentity;
    for (const r of parsed.records) this.records.set(r.path, r);
    for (const o of parsed.ops ?? []) this.ops.set(o.id, o);
    this.durable = new Map([...this.records.values()].map((r) => [r.path, proofKey(r)]));
    return report;
  }

  /** Keeps a record the bridge will not use under a new name beside it. Returns that name, or null if it could not be written. */
  private async setAside(raw: Uint8Array, why: string): Promise<string | null> {
    const name = `bridge.${why}-${Date.now()}-${bytesHash(raw).slice(0, 8)}.json`;
    try { await this.write(path.join(this.dir, name), raw); return name; } catch { return null; }
  }

  /** Whether the witness this record has in memory is the one last written to disk. */
  isDurable(r: BridgeRecord): boolean {
    const key = proofKey(r);
    return key !== null && this.durable.get(r.path) === key;
  }

  /**
   * Writes the record. Calls are serialised so an older state never lands after a newer one, and calls made while a write
   * is waiting its turn share that write: it serialises the records when it starts, so it carries every change made
   * before it, and a burst of changes costs one flush to disk rather than one each.
   */
  save(): Promise<void> {
    if (this.waiting) return this.waiting;
    const run = this.chain.then(async () => {
      this.waiting = null;
      const records = [...this.records.values()];
      const body: StoreFile = { version: 1, root: this.root, rootIdentity: this.rootIdentity, records, ops: [...this.ops.values()], unclaimed: [...this.unclaimed.values()] };
      // The witnesses as serialised now, made durable only once the write has succeeded.
      const proofs = new Map(records.map((r) => [r.path, proofKey(r)]));
      await this.write(this.file, new Uint8Array(Buffer.from(`${JSON.stringify(body, null, 1)}\n`, 'utf8')));
      this.durable = proofs;
    });
    this.waiting = run;
    this.chain = run.catch(() => undefined);
    return run;
  }

  private waiting: Promise<void> | null = null;

  async putBlob(bytes: Uint8Array): Promise<string> {
    const hash = bytesHash(bytes);
    try { await this.fsp.stat(this.blob(hash)); return hash; } catch { /* not kept yet */ }
    try { await this.write(this.blob(hash), bytes); } catch (error) {
      // Another write of the same blob may have won the rename: what is there is what was wanted if it hashes right.
      if (!(await this.getBlob(hash))) throw error;
    }
    return hash;
  }

  async getBlob(hash: string): Promise<Uint8Array | null> {
    try {
      const bytes = await this.fsp.readFile(this.blob(hash));
      // A blob that does not hash to its name is not trusted as a baseline or a preserved version.
      return bytesHash(bytes) === hash ? bytes : null;
    } catch { return null; }
  }

  putText(text: string): Promise<string> { return this.putBlob(new Uint8Array(Buffer.from(text, 'utf8'))); }

  async getText(hash: string): Promise<string | null> {
    const bytes = await this.getBlob(hash);
    return bytes ? Buffer.from(bytes).toString('utf8') : null;
  }

  // --- Preserved versions: a separate folder with a bound on bytes and count, since a peer can cause them. -------------

  private preservedFile(hash: string): string { return path.join(this.dir, 'preserved', hash); }
  private usage: Promise<{ bytes: number; count: number }> | null = null;

  /** What the preserved folder holds now, measured once (one measurement shared by every caller) and then kept up to date. */
  private preservedUsage(): Promise<{ bytes: number; count: number }> {
    this.usage ??= (async () => {
      const usage = { bytes: 0, count: 0 };
      let entries: { name: string; isFile(): boolean }[] = [];
      try { entries = await this.fsp.readdir(path.join(this.dir, 'preserved')); } catch { /* none yet */ }
      for (const e of entries) {
        if (!e.isFile()) continue;
        try { usage.bytes += (await this.fsp.stat(this.preservedFile(e.name))).size; usage.count++; } catch { /* gone meanwhile */ }
      }
      return usage;
    })();
    return this.usage;
  }

  /**
   * Keeps a local version the bridge set aside. Throws `SideStoreFull` when it would pass the bound; the caller then
   * leaves the file exactly where it is and says so, so nothing is lost by refusing to copy it.
   */
  async putPreserved(bytes: Uint8Array): Promise<string> {
    const hash = bytesHash(bytes);
    try { await this.fsp.stat(this.preservedFile(hash)); return hash; } catch { /* not kept yet */ }
    const usage = await this.preservedUsage();
    if (usage.bytes + bytes.byteLength > this.limits.maxBytes || usage.count + 1 > this.limits.maxCount) throw new SideStoreFull();
    // The space is taken before the write, in the same step as the check, so writes in flight together cannot pass the
    // bound between them; it is given back if the write fails.
    usage.bytes += bytes.byteLength;
    usage.count++;
    try { await this.write(this.preservedFile(hash), bytes); } catch (error) {
      usage.bytes -= bytes.byteLength;
      usage.count--;
      if (!(await this.getPreserved(hash))) throw error;
    }
    return hash;
  }

  async getPreserved(hash: string): Promise<Uint8Array | null> {
    try {
      const bytes = await this.fsp.readFile(this.preservedFile(hash));
      return bytesHash(bytes) === hash ? bytes : null;
    } catch { return null; }
  }

  /**
   * Drops a preserved version once a hold that named it ended with the content safe (replaced by a newer copy, or
   * settled). A version still named by another record, or listed as unclaimed (it may be the only copy of work from
   * another folder), is kept.
   */
  async dropPreserved(hash: string | null | undefined): Promise<void> {
    if (!hash || this.unclaimed.has(hash)) return;
    for (const r of this.records.values()) if (r.held?.preserved?.stored && r.held.preserved.hash === hash) return;
    await this.removePreserved(hash);
  }

  private async removePreserved(hash: string): Promise<void> {
    let size = 0;
    try { size = (await this.fsp.stat(this.preservedFile(hash))).size; } catch { return; }
    await this.fsp.remove(this.preservedFile(hash)).catch(() => undefined);
    const usage = await this.preservedUsage();
    usage.bytes = Math.max(0, usage.bytes - size);
    usage.count = Math.max(0, usage.count - 1);
  }

  /**
   * At start: every preserved version no record's hold names is listed as unclaimed, with the folder and path it came
   * from when the record for another folder or an earlier list said so. None is deleted (third fix pass, item 4): an
   * absent record, or one written for another folder, is no proof that the person has those bytes anywhere else. They
   * count against the bound until the person discards them, and the usage is measured afresh.
   */
  async reconcilePreserved(): Promise<void> {
    const live = new Set<string>();
    for (const r of this.records.values()) if (r.held?.preserved?.stored) live.add(r.held.preserved.hash);
    let entries: { name: string; isFile(): boolean }[] = [];
    try { entries = await this.fsp.readdir(path.join(this.dir, 'preserved')); } catch { /* none yet */ }
    const present = new Set<string>();
    for (const e of entries) {
      if (!e.isFile()) continue;
      present.add(e.name);
      if (live.has(e.name) || this.unclaimed.has(e.name)) continue;
      let size = 0;
      try { size = (await this.fsp.stat(this.preservedFile(e.name))).size; } catch { continue; }
      this.unclaimed.set(e.name, { hash: e.name, size, root: null, path: null, at: null });
    }
    // An entry whose bytes are gone, or which a record of this folder names again, is no longer unclaimed.
    for (const h of [...this.unclaimed.keys()]) if (!present.has(h) || live.has(h)) this.unclaimed.delete(h);
    this.usage = null;
  }

  /** The unclaimed versions no record of this folder names now, for the page. */
  unclaimedList(): UnclaimedMeta[] {
    const named = new Set<string>();
    for (const r of this.records.values()) if (r.held?.preserved?.stored) named.add(r.held.preserved.hash);
    return [...this.unclaimed.values()].filter((u) => !named.has(u.hash)).map((u) => ({ ...u }));
  }

  /** The person discards an unclaimed version: only one that is listed and that no record names. True when it went. */
  async discardUnclaimed(hash: string): Promise<boolean> {
    if (!this.unclaimed.has(hash)) return false;
    for (const r of this.records.values()) if (r.held?.preserved?.stored && r.held.preserved.hash === hash) return false;
    this.unclaimed.delete(hash);
    await this.save();
    await this.removePreserved(hash);
    return true;
  }

  /** Removes baselines no record names any more. */
  async pruneBaselines(previous: string | null): Promise<void> {
    if (!previous) return;
    for (const r of this.records.values()) if (r.textHash === previous || r.pending?.textHash === previous) return;
    await this.fsp.remove(this.blob(previous)).catch(() => undefined);
  }
}
