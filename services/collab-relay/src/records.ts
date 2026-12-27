import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { sameText } from './grants.js';
import { writeFileAtomicAsync } from './state.js';

/**
 * Rendezvous records: short-lived opaque blobs under a handle the client chose. The handle is the capability (whoever
 * knows it may read the record), so the store never keeps it: each record is a file named by the SHA-256 of its handle,
 * and the index in memory is keyed the same way. A copy of the state folder therefore does not say which handles exist.
 * The blob is never parsed or interpreted; it may be encrypted by the client and usually is.
 *
 * Records survive a restart within their lifetime (each is written crash-safely) and are removed once expired, both by
 * the periodic purge and on any read that finds one past its time.
 */
export interface StoredRecord { v: 1; writer: string; createdAt: number; expiresAt: number; blob: string }
export type PutResult = 'stored' | 'replaced' | 'taken' | 'grant-full' | 'store-full';

export const handleHash = (handle: string) => createHash('sha256').update(handle).digest('hex');

export class RecordStore {
  private readonly index = new Map<string, { writer: string; expiresAt: number }>();
  private readonly perWriter = new Map<string, number>();

  constructor(private readonly dir: string, private readonly now: () => number = Date.now) {}

  /** Loads the index from disk, removing records that expired while the service was down and files it cannot read. */
  open(): { loaded: number; removed: number } {
    fs.mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    let loaded = 0, removed = 0;
    const now = this.now();
    for (const name of fs.readdirSync(this.dir)) {
      const file = path.join(this.dir, name);
      // a temporary file left by a crash mid-write: the record it was replacing is still whole beside it
      if (name.includes('.tmp-')) { fs.rmSync(file, { force: true }); continue; }
      const m = /^([0-9a-f]{64})\.json$/.exec(name);
      if (!m) continue;
      try {
        const r = JSON.parse(fs.readFileSync(file, 'utf8')) as StoredRecord;
        if (r.v !== 1 || typeof r.writer !== 'string' || typeof r.expiresAt !== 'number' || typeof r.blob !== 'string') throw new Error('shape');
        if (r.expiresAt <= now) { fs.rmSync(file, { force: true }); removed++; continue; }
        this.track(m[1]!, r.writer, r.expiresAt);
        loaded++;
      } catch { fs.rmSync(file, { force: true }); removed++; }
    }
    return { loaded, removed };
  }

  get size(): number { return this.index.size; }
  countFor(writer: string): number { return this.perWriter.get(writer) ?? 0; }

  private fileFor(hash: string) { return path.join(this.dir, `${hash}.json`); }
  private track(hash: string, writer: string, expiresAt: number) {
    this.index.set(hash, { writer, expiresAt });
    this.perWriter.set(writer, (this.perWriter.get(writer) ?? 0) + 1);
  }
  private untrack(hash: string) {
    const e = this.index.get(hash);
    if (!e) return;
    this.index.delete(hash);
    const n = (this.perWriter.get(e.writer) ?? 1) - 1;
    if (n > 0) this.perWriter.set(e.writer, n); else this.perWriter.delete(e.writer);
  }

  /**
   * Stores a blob. The writer that holds a handle may replace its record; another writer gets `taken`. Quotas are
   * checked before anything is written. The index is updated first and rolled back if the write fails, so two writes
   * racing for one handle cannot both win.
   */
  async put(handle: string, writer: string, blob: Buffer, ttlSeconds: number, quota: { perWriter: number; total: number }): Promise<PutResult> {
    const hash = handleHash(handle);
    const now = this.now();
    const existing = this.index.get(hash);
    if (existing && existing.expiresAt <= now) await this.remove(hash);
    const current = this.index.get(hash);
    if (current && !sameText(current.writer, writer)) return 'taken';
    if (!current) {
      if (this.countFor(writer) >= quota.perWriter) return 'grant-full';
      if (this.index.size >= quota.total) return 'store-full';
    }
    const record: StoredRecord = { v: 1, writer, createdAt: now, expiresAt: now + ttlSeconds * 1000, blob: blob.toString('base64') };
    const previous = current ? { ...current } : undefined;
    if (current) this.untrack(hash);
    this.track(hash, writer, record.expiresAt);
    try { await writeFileAtomicAsync(this.fileFor(hash), JSON.stringify(record)); }
    catch (error) { this.untrack(hash); if (previous) this.track(hash, previous.writer, previous.expiresAt); throw error; }
    return current ? 'replaced' : 'stored';
  }

  /**
   * The record under a handle, or undefined when there is none or it has expired. An expired record is answered as
   * missing at once and its file removed afterwards, so an expired handle and an unknown one take the same time.
   */
  async get(handle: string, refused?: (writer: string) => boolean): Promise<{ blob: Buffer; expiresAt: number; writer: string } | undefined> {
    const hash = handleHash(handle);
    const e = this.index.get(hash);
    if (!e) return undefined;
    // an expired record, or one whose writer the caller refuses (a revoked grant), is answered as missing before any
    // file is read, so it takes the time a missing one takes
    if (e.expiresAt <= this.now() || refused?.(e.writer)) { this.removeLater(hash); return undefined; }
    try {
      const r = JSON.parse(await fs.promises.readFile(this.fileFor(hash), 'utf8')) as StoredRecord;
      return { blob: Buffer.from(r.blob, 'base64'), expiresAt: r.expiresAt, writer: e.writer };
    } catch { this.untrack(hash); return undefined; }
  }

  /** Forgets a record now and deletes its file in the background. */
  removeLater(hash: string): void {
    this.untrack(hash);
    fs.promises.rm(this.fileFor(hash), { force: true }).catch(() => { /* the purge or the next start removes it */ });
  }

  /** Removes every record a writer (a grant) holds: what revoking a grant does to its records. */
  async deleteByWriter(writer: string): Promise<number> {
    if (!this.countFor(writer)) return 0;
    const mine = [...this.index].filter(([, e]) => e.writer === writer).map(([h]) => h);
    for (const h of mine) await this.remove(h);
    return mine.length;
  }

  /**
   * The same on disk alone, for the command line while the service runs: it deletes the writer's record files and
   * touches nothing else (not the temporary files the service may be writing). The service's index then finds the
   * files gone and answers those handles as missing.
   */
  static async deleteWriterFiles(dir: string, writer: string): Promise<number> {
    let n = 0;
    let names: string[] = [];
    try { names = await fs.promises.readdir(dir); } catch { return 0; }
    for (const name of names) {
      if (!/^[0-9a-f]{64}\.json$/.test(name)) continue;
      const file = path.join(dir, name);
      try {
        const r = JSON.parse(await fs.promises.readFile(file, 'utf8')) as StoredRecord;
        if (r.writer === writer) { await fs.promises.rm(file, { force: true }); n++; }
      } catch { /* a file being replaced right now: the service owns it */ }
    }
    return n;
  }

  /** Deletes a record when `writer` wrote it. A record of another writer answers false, as a missing one does. */
  async delete(handle: string, writer: string): Promise<boolean> {
    const hash = handleHash(handle);
    const e = this.index.get(hash);
    if (!e || !sameText(e.writer, writer)) return false;
    await this.remove(hash);
    return e.expiresAt > this.now();
  }

  private async remove(hash: string) {
    this.untrack(hash);
    await fs.promises.rm(this.fileFor(hash), { force: true });
  }

  /** Removes every expired record; returns how many. */
  async purge(): Promise<number> {
    const now = this.now();
    const expired = [...this.index].filter(([, e]) => e.expiresAt <= now).map(([h]) => h);
    for (const h of expired) await this.remove(h);
    return expired.length;
  }
}
