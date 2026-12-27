import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { sha256Buffer } from '../lib/hash.js';
import { realpathLenient } from '../lib/paths.js';
import { recordWho, type VaultWho } from './types.js';

/**
 * The vault's history store (upgrade plan 2.0, 2026-11-10): before the app changes a vault note, the content it replaces
 * is kept here, in the app's own state folder (lib/user-paths.ts, `vaultHistory`), never inside the vault. Operational
 * state (who wrote what, when and why, and the versions themselves) belongs to the app; the vault holds only the notes.
 *
 *   <history>/<vault key>/vault.json                 which vault this is (its real path)
 *   <history>/<vault key>/notes/<note key>/versions.json   the note's path and its kept versions, oldest first
 *   <history>/<vault key>/notes/<note key>/<id>.bin  a version's bytes, exactly as they were on disk
 *   <history>/<vault key>/notes/<note key>/.lock     held while a write to that note is in progress (any process)
 *   <history>/<vault key>/journal/<id>.json          a write in progress: what recovery needs if it never finished
 *
 * Bounded: the newest `maxVersions` versions of each note and `maxBytes` in all, the oldest dropped first, and never the
 * only version left of a note the app has changed, so every such note can always be put back.
 */

export interface VaultHistoryLimits {
  /** Versions kept per note, newest first (1 to 1000). */
  maxVersions: number;
  /** Bytes kept across every note of the vault (1 MiB up); the last version of each note is kept beyond it. */
  maxBytes: number;
}
export const DEFAULT_HISTORY_LIMITS: VaultHistoryLimits = { maxVersions: 50, maxBytes: 256 * 1024 * 1024 };
export const HISTORY_BOUNDS = { maxVersions: { min: 1, max: 1000 }, maxBytes: { min: 1024 * 1024, max: 64 * 1024 * 1024 * 1024 } } as const;

/** The limits from data/config.json's "vault": { "history": { ... } }, each held to its bounds; a missing one is the default. */
export function historyLimits(raw: { maxVersions?: unknown; maxBytes?: unknown } | undefined): VaultHistoryLimits {
  const num = (v: unknown, fallback: number, b: { min: number; max: number }) => {
    const n = Number(v);
    return v === undefined || v === null || v === '' || !Number.isFinite(n) ? fallback : Math.max(b.min, Math.min(b.max, Math.floor(n)));
  };
  return { maxVersions: num(raw?.maxVersions, DEFAULT_HISTORY_LIMITS.maxVersions, HISTORY_BOUNDS.maxVersions), maxBytes: num(raw?.maxBytes, DEFAULT_HISTORY_LIMITS.maxBytes, HISTORY_BOUNDS.maxBytes) };
}

export type VersionOp = 'write' | 'restore' | 'recover';

/** One kept version: the content a change replaced, with when, who and why. */
export interface VaultVersion {
  /** Sortable by time: yyyymmddhhmmssmmm-seq-random. */
  id: string;
  /** Vault-relative, forward slashes, as the note was spelled when it was changed. */
  path: string;
  /** When the change that replaced this content was made (ISO). */
  at: string;
  who: Record<string, string | number | boolean | null>;
  why: string;
  op: VersionOp;
  /** False when the note did not exist before the change (restoring this version removes the note again). */
  existed: boolean;
  /** sha256 of the kept bytes; null when the note did not exist. */
  hash: string | null;
  size: number;
  /** sha256 of what replaced it; null when the change removed the note. */
  replacedBy: string | null;
  /** Folders inside the vault the change created for a new note (removed again, when empty, if the note is). */
  createdDirs?: string[];
}

interface NoteRecord {
  path: string;
  versions: VaultVersion[];
}

/** A write in progress. Written before the temporary file and removed after the rename. */
export interface JournalEntry {
  id: string;
  path: string;
  /** The temporary file's full path (in the note's own folder). */
  tmp: string;
  beforeHash: string | null;
  afterHash: string | null;
  versionId: string;
  at: string;
  pid: number;
}

const CASELESS = process.platform === 'win32' || process.platform === 'darwin';
const keyOf = (s: string, n: number) => createHash('sha256').update(CASELESS ? s.toLowerCase() : s, 'utf8').digest('hex').slice(0, n);
const LOCK_STALE_MS = 2 * 60_000;

let seq = 0;
export function newVersionId(now = new Date()): string {
  seq = (seq + 1) % 1_000_000;
  return `${now.toISOString().replace(/[-:.TZ]/g, '')}-${String(seq).padStart(6, '0')}-${randomBytes(3).toString('hex')}`;
}

/** Windows refuses a rename onto a file another process has just placed, is renaming or is scanning, for a moment (EPERM,
 * EACCES, EBUSY): the rename is tried again 10, 20, 40 and 80 ms later (0.15 s in all), as graceful-fs does. The writes
 * here are synchronous, so the wait is too; it happens only after such a refusal. */
const RENAME_RETRY_MS = [10, 20, 40, 80];
/** A short synchronous pause. Atomics.wait where the thread allows it (Node's main thread does; the installed app runs
 * this service in Electron's main process, measured 2026-11-11 to allow it too), else a bounded spin: a thread that refuses
 * it never turns the rename's own error into another one (second review of 2026-11-11). */
function pause(ms: number): void {
  try { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms); return; } catch { /* not allowed on this thread */ }
  const until = Date.now() + ms;
  while (Date.now() < until) { /* bounded: at most ms */ }
}
function renameRetrying(from: string, to: string): void {
  for (let i = 0; ; i++) {
    try { fs.renameSync(from, to); return; }
    catch (err) {
      const code = (err as NodeJS.ErrnoException).code ?? '';
      if (process.platform !== 'win32' || !['EPERM', 'EACCES', 'EBUSY'].includes(code) || i >= RENAME_RETRY_MS.length) throw err;
      pause(RENAME_RETRY_MS[i]!);
    }
  }
}

/** Writes a small file of the store's own whole or not at all: a temporary file beside it, flushed, then renamed. */
export function writeFileAtomic(file: string, data: string | Buffer): void {
  const tmp = `${file}.${randomBytes(4).toString('hex')}.tmp`;
  const fd = fs.openSync(tmp, 'wx');
  try {
    fs.writeSync(fd, typeof data === 'string' ? Buffer.from(data, 'utf8') : data);
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    renameRetrying(tmp, file);
  } catch (err) {
    fs.rmSync(tmp, { force: true });
    throw err;
  }
}

function alive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export class VaultHistory {
  /** This vault's own folder in the store. */
  readonly dir: string;
  readonly limits: VaultHistoryLimits;
  private readonly vaultReal: string;

  constructor(historyRoot: string, readonly vaultRoot: string, limits: Partial<VaultHistoryLimits> = {}) {
    this.vaultReal = path.resolve(realpathLenient(vaultRoot));
    this.dir = path.join(path.resolve(historyRoot), keyOf(this.vaultReal, 16));
    this.limits = historyLimits(limits);
  }

  private ensure(): void {
    fs.mkdirSync(path.join(this.dir, 'notes'), { recursive: true });
    fs.mkdirSync(path.join(this.dir, 'journal'), { recursive: true });
    const meta = path.join(this.dir, 'vault.json');
    if (fs.existsSync(meta)) return;
    try { writeFileAtomic(meta, JSON.stringify({ root: this.vaultReal, created: new Date().toISOString() }, null, 2)); }
    catch (err) {
      // another process made this store at the same moment (2026-11-11, the two-writer test): its vault.json, for this same
      // vault, is as good as this one's would have been; one for another vault is not, and the error stands
      if (!this.ownMeta(meta)) throw err;
    }
  }

  /** The store's vault.json names this very vault. */
  private ownMeta(meta: string): boolean {
    try {
      const root = (JSON.parse(fs.readFileSync(meta, 'utf8')) as { root?: unknown }).root;
      return typeof root === 'string' && path.resolve(root).toLowerCase() === this.vaultReal.toLowerCase();
    } catch { return false; }
  }

  private noteDir(rel: string): string {
    return path.join(this.dir, 'notes', keyOf(rel.replace(/\\/g, '/'), 24));
  }

  private record(rel: string): NoteRecord | undefined {
    return this.recordAt(this.noteDir(rel));
  }

  private recordAt(dir: string): NoteRecord | undefined {
    try {
      const r = JSON.parse(fs.readFileSync(path.join(dir, 'versions.json'), 'utf8')) as NoteRecord;
      return r && typeof r.path === 'string' && Array.isArray(r.versions) ? r : undefined;
    } catch {
      return undefined;
    }
  }

  private save(rel: string, r: NoteRecord): void {
    const dir = this.noteDir(rel);
    fs.mkdirSync(dir, { recursive: true });
    writeFileAtomic(path.join(dir, 'versions.json'), JSON.stringify(r, null, 1));
  }

  /** Every note the app has changed in this vault, with its versions (oldest first). */
  notes(): Array<{ path: string; versions: VaultVersion[] }> {
    let dirs: string[] = [];
    try {
      dirs = fs.readdirSync(path.join(this.dir, 'notes'));
    } catch {
      return [];
    }
    const out: NoteRecord[] = [];
    for (const d of dirs) {
      const r = this.recordAt(path.join(this.dir, 'notes', d));
      if (r?.versions.length) out.push(r);
    }
    return out.sort((a, b) => a.path.localeCompare(b.path));
  }

  /** A note's kept versions, newest first. */
  versions(rel: string): VaultVersion[] {
    return [...(this.record(rel)?.versions ?? [])].reverse();
  }

  version(rel: string, id: string): VaultVersion | undefined {
    return this.record(rel)?.versions.find((v) => v.id === id);
  }

  /** A version's bytes, checked against its hash: undefined when it did not exist, an error when the copy is damaged. */
  content(v: VaultVersion): Buffer | undefined {
    if (!v.existed) return undefined;
    if (!/^[0-9a-z-]+$/.test(v.id)) throw Object.assign(new Error('That version id is not one of the store\'s.'), { code: 'BAD_REQUEST' });
    const buf = fs.readFileSync(path.join(this.noteDir(v.path), `${v.id}.bin`));
    if (sha256Buffer(buf) !== v.hash) throw Object.assign(new Error(`The kept copy of ${v.path} (${v.id}) does not match its hash; it was not used.`), { code: 'CORRUPT' });
    return buf;
  }

  /** Keeps the content a change is about to replace (null: the note does not exist yet). The bytes go first, then the record. */
  capture(rel: string, input: { content: Buffer | null; who: VaultWho; why: string; op: VersionOp; replacedBy: string | null; createdDirs?: string[] }): VaultVersion {
    this.ensure();
    const dir = this.noteDir(rel);
    fs.mkdirSync(dir, { recursive: true });
    const now = new Date();
    const v: VaultVersion = {
      id: newVersionId(now), path: rel, at: now.toISOString(), who: recordWho(input.who), why: String(input.why ?? '').slice(0, 500), op: input.op,
      existed: input.content !== null, hash: input.content ? sha256Buffer(input.content) : null, size: input.content?.length ?? 0, replacedBy: input.replacedBy,
      ...(input.createdDirs?.length ? { createdDirs: input.createdDirs } : {}),
    };
    if (input.content) writeFileAtomic(path.join(dir, `${v.id}.bin`), input.content);
    const r = this.record(rel) ?? { path: rel, versions: [] };
    r.path = rel;
    r.versions.push(v);
    this.save(rel, r);
    return v;
  }

  /** Records that a version's change made folders (known only once the change is under way). */
  setCreatedDirs(rel: string, id: string, dirs: string[]): void {
    const r = this.record(rel);
    const v = r?.versions.find((x) => x.id === id);
    if (!r || !v || !dirs.length) return;
    v.createdDirs = dirs;
    this.save(rel, r);
  }

  /** Removes one version (a change that did not happen after all). */
  drop(rel: string, id: string): void {
    const r = this.record(rel);
    if (!r) return;
    r.versions = r.versions.filter((v) => v.id !== id);
    fs.rmSync(path.join(this.noteDir(rel), `${id}.bin`), { force: true });
    if (r.versions.length) this.save(rel, r);
    else fs.rmSync(this.noteDir(rel), { recursive: true, force: true });
  }

  /**
   * Holds a note for one write, across processes (the app and the command line): a lock file made with O_EXCL. A lock
   * left by a process that is gone, or older than two minutes, is taken over. Null when another live writer holds it.
   */
  lock(rel: string): (() => void) | null {
    this.ensure();
    const dir = this.noteDir(rel);
    fs.mkdirSync(dir, { recursive: true });
    const file = path.join(dir, '.lock');
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const fd = fs.openSync(file, 'wx');
        try {
          fs.writeSync(fd, JSON.stringify({ pid: process.pid, at: Date.now() }));
        } finally {
          fs.closeSync(fd);
        }
        return () => fs.rmSync(file, { force: true });
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'EEXIST') throw err;
        if (this.lockHeld(file)) return null;
        fs.rmSync(file, { force: true });
      }
    }
    return null;
  }

  /** Whether a lock file belongs to a live writer in another process (this process's own writes are synchronous). */
  private lockHeld(file: string): boolean {
    try {
      const raw = fs.readFileSync(file, 'utf8');
      const { pid, at } = JSON.parse(raw) as { pid: number; at: number };
      return pid !== process.pid && alive(pid) && Date.now() - Number(at) < LOCK_STALE_MS;
    } catch {
      // unreadable: being written this instant, or damaged; damaged ones age out
      try {
        return Date.now() - fs.statSync(file).mtimeMs < 5_000;
      } catch {
        return false;
      }
    }
  }

  /** Whether another live process is writing the note now. */
  busy(rel: string): boolean {
    return this.lockHeld(path.join(this.noteDir(rel), '.lock'));
  }

  begin(entry: JournalEntry): void {
    this.ensure();
    writeFileAtomic(path.join(this.dir, 'journal', `${entry.id}.json`), JSON.stringify(entry, null, 1));
  }

  end(id: string): void {
    fs.rmSync(path.join(this.dir, 'journal', `${id}.json`), { force: true });
  }

  journal(): JournalEntry[] {
    let names: string[] = [];
    try {
      names = fs.readdirSync(path.join(this.dir, 'journal')).filter((n) => n.endsWith('.json'));
    } catch {
      return [];
    }
    const out: JournalEntry[] = [];
    for (const n of names) {
      try {
        out.push(JSON.parse(fs.readFileSync(path.join(this.dir, 'journal', n), 'utf8')) as JournalEntry);
      } catch {
        // a journal entry that was never finished being written: its write never started
        fs.rmSync(path.join(this.dir, 'journal', n), { force: true });
      }
    }
    return out.sort((a, b) => a.id.localeCompare(b.id));
  }

  /** Bytes and versions kept, in all. */
  usage(): { notes: number; versions: number; bytes: number } {
    const notes = this.notes();
    return { notes: notes.length, versions: notes.reduce((s, n) => s + n.versions.length, 0), bytes: notes.reduce((s, n) => s + n.versions.reduce((t, v) => t + v.size, 0), 0) };
  }

  /**
   * Holds the store to its limits: each note to its newest `maxVersions`, then the whole vault to `maxBytes` by dropping
   * the oldest versions first, skipping any note's last remaining version.
   */
  prune(): { dropped: number; freed: number } {
    let dropped = 0, freed = 0;
    const notes = this.notes();
    for (const n of notes) {
      while (n.versions.length > this.limits.maxVersions) {
        const v = n.versions.shift()!;
        fs.rmSync(path.join(this.noteDir(n.path), `${v.id}.bin`), { force: true });
        dropped++;
        freed += v.size;
      }
    }
    let total = notes.reduce((s, n) => s + n.versions.reduce((t, v) => t + v.size, 0), 0);
    if (total > this.limits.maxBytes) {
      const all = notes.flatMap((n) => n.versions.map((v) => ({ n, v }))).sort((a, b) => a.v.id.localeCompare(b.v.id));
      for (const { n, v } of all) {
        if (total <= this.limits.maxBytes) break;
        if (n.versions.length <= 1 || v.size === 0) continue;
        n.versions = n.versions.filter((x) => x.id !== v.id);
        fs.rmSync(path.join(this.noteDir(n.path), `${v.id}.bin`), { force: true });
        total -= v.size;
        dropped++;
        freed += v.size;
      }
    }
    if (dropped) for (const n of notes) this.save(n.path, n);
    return { dropped, freed };
  }

  /** Copies of versions the record no longer names (a write that stopped between the two), removed. */
  orphans(remove: boolean): number {
    let count = 0;
    let dirs: string[] = [];
    try {
      dirs = fs.readdirSync(path.join(this.dir, 'notes'));
    } catch {
      return 0;
    }
    for (const d of dirs) {
      const dir = path.join(this.dir, 'notes', d);
      const r = this.recordAt(dir);
      const ids = new Set((r?.versions ?? []).map((v) => `${v.id}.bin`));
      let names: string[] = [];
      try {
        names = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (name.endsWith('.bin') && !ids.has(name)) {
          count++;
          if (remove) fs.rmSync(path.join(dir, name), { force: true });
        } else if (name.endsWith('.tmp')) {
          count++;
          if (remove) fs.rmSync(path.join(dir, name), { force: true });
        } else if (name === '.lock' && remove && !this.lockHeld(path.join(dir, name))) {
          fs.rmSync(path.join(dir, name), { force: true });
        }
      }
    }
    return count;
  }
}
