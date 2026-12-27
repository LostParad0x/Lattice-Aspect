import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { sha256Buffer } from '../lib/hash.js';
import { isInside, realpathLenient, resolveUnderRoot, toRelative } from '../lib/paths.js';
import { NOTE_EXTS, type VaultWho } from './types.js';
import type { VaultHistory, VaultVersion, VersionOp } from './history.js';

/**
 * The one door for writing a vault note (upgrade plan 2.0, 2026-11-10). Every write keeps the note's previous content
 * in the history store first, then replaces the note atomically: a temporary file in the note's own folder, flushed,
 * then renamed over it, so a crash leaves the old note or the new one and never part of either. A note that changed on
 * disk since the writer read it (by its content hash) is refused with a conflict, never overwritten. Restores are
 * writes of the same kind, so each keeps what it replaced and can itself be undone.
 */

export interface VaultWriteRequest {
  /** Vault-relative, "/"-separated. */
  path: string;
  content: string | Buffer;
  /** The sha256 of the note's bytes as the writer read them; null when the writer expects no note there. */
  baseHash: string | null;
  /** Why, in a few words: kept with the version. */
  why: string;
  /** A new note may name folders that do not exist yet (inside the vault). */
  makeParents?: boolean;
}

export interface VaultWriteOk {
  ok: true;
  path: string;
  hash: string;
  size: number;
  mtimeMs: number;
  created: boolean;
  /** The version that holds what this write replaced; null when the content was already the same and nothing was written. */
  versionId: string | null;
  /** The note was written, but a step of the history's bookkeeping after it failed (its journal's end, its limits). */
  problem?: string;
}
export interface VaultWriteConflict {
  ok: false;
  kind: 'conflict';
  /** exists: a note is there and none was expected; changed: it is not the version read; missing: it is gone; busy: another process is writing it. */
  conflict: 'exists' | 'changed' | 'missing' | 'busy';
  message: string;
  path: string;
  current: { exists: boolean; hash?: string; size?: number };
}
export interface VaultWriteRefused {
  ok: false;
  kind: 'refused' | 'failed';
  code: 'BAD_REQUEST' | 'PATH_OUT_OF_SCOPE' | 'NOT_FOUND' | 'NOT_A_FILE' | 'TOO_LARGE' | 'CORRUPT' | 'UNAVAILABLE';
  message: string;
  path: string;
  /** The system's error code when a failure came from the file system (EPERM, EBUSY, ...). */
  errno?: string;
}
export type VaultWriteResult = VaultWriteOk | VaultWriteConflict | VaultWriteRefused;

export interface RestoreItem {
  path: string;
  versionId: string;
  /** restore: write the kept content back; remove: the note did not exist then; unchanged: it already matches. */
  action: 'restore' | 'remove' | 'unchanged';
  from: string | null;
  to: string | null;
  /** After an applied restore: what happened. */
  result?: VaultWriteResult;
}

export interface RecoveryReport {
  /** Temporary files of interrupted writes, removed (vault-relative). */
  removedTemps: string[];
  /** Interrupted writes whose rename had happened: the new note is whole. */
  completed: string[];
  /** Interrupted writes that never reached the rename: the old note is whole. */
  notApplied: string[];
  /** Notes that are neither the old nor the new content of an interrupted write (half-written by something, or edited since). */
  suspect: Array<{ path: string; versionId: string; before: string | null; after: string | null; current: string | null; repaired?: VaultWriteResult }>;
  /** Writes another live process is doing now: left alone. */
  inFlight: string[];
  /** Copies in the store that its records no longer name, removed. */
  orphans: number;
  dryRun: boolean;
}

/** Tests only: stop a write the way a crash would, leaving everything as it is at that point. */
export class SimulatedCrash extends Error {}
export interface WriterFaults {
  /** temp-half: half the bytes in the temporary file; before-rename: the whole temporary file, never renamed. */
  crashAt?: 'temp-half' | 'before-rename';
}

/** The temporary file a write leaves beside a note, by name: `.<note>.aos-<8 hex>.tmp` (as the editor's saves have always made). */
export const TEMP_RE = /^\.(.+)\.aos-[0-9a-f]{8}\.tmp$/;
const BAD_CHARS_RE = /[<>:"|?*\p{Cc}]/u;
const DEVICE_RE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³])(\..*)?$/i;
/** An unclaimed temporary file younger than this may belong to a write in progress elsewhere. */
const STRAY_TEMP_AGE_MS = 60_000;

type Current = { exists: false } | { exists: true; bytes: Buffer; hash: string } | { notFile: true };

function readCurrent(abs: string): Current {
  let st: fs.Stats;
  try {
    st = fs.statSync(abs);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException).code;
    if (code === 'ENOENT' || code === 'ENOTDIR') return { exists: false };
    throw err;
  }
  if (!st.isFile()) return { notFile: true };
  const bytes = fs.readFileSync(abs);
  return { exists: true, bytes, hash: sha256Buffer(bytes) };
}

const hashOf = (c: Current): string | null => ('hash' in c ? c.hash : null);

export class VaultWriter {
  /** While a restore of many notes runs, the limits wait until it ends, so no version it is about to use is dropped first. */
  private holdPrune = false;

  private prune(): void {
    if (!this.holdPrune) this.history.prune();
  }

  constructor(
    readonly root: string,
    readonly history: VaultHistory,
    private readonly opts: { maxBytes?: number; faults?: WriterFaults } = {},
  ) {}

  private get realRoot(): string {
    return realpathLenient(this.root);
  }

  /**
   * The note a vault-relative path names, or why it cannot be written. The name rules hold for the path as asked and again
   * for the real path it resolves to (review of another branch, 2026-11-10): Windows answers a short name too, so
   * "OBSIDI~1/x.md" passed the first look and resolved to ".obsidian/x.md" (the same with GIT~1 or TRASH~1); the write
   * goes only to a real path whose every part is allowed.
   */
  target(rel: unknown): { rel: string; abs: string } | VaultWriteRefused {
    const bad = (code: VaultWriteRefused['code'], message: string): VaultWriteRefused => ({ ok: false, kind: 'refused', code, message, path: typeof rel === 'string' ? rel : '' });
    if (typeof rel !== 'string' || !rel.trim() || rel.length > 1024) return bad('BAD_REQUEST', 'Name a note to write.');
    const norm = rel.replace(/\\/g, '/').replace(/^\/+/, '');
    const refused = (spelled: string): VaultWriteRefused | undefined => {
      const segs = spelled.split('/');
      for (const s of segs) {
        if (!s || s === '.' || s === '..' || BAD_CHARS_RE.test(s) || /[. ]$/.test(s) || DEVICE_RE.test(s)) return bad('PATH_OUT_OF_SCOPE', 'That is not a path inside the vault.');
        if (s.startsWith('.')) return bad('PATH_OUT_OF_SCOPE', 'Obsidian\'s own folders and dot-files are not notes; they are never written.');
      }
      if (!NOTE_EXTS.includes(path.extname(segs[segs.length - 1]!).toLowerCase())) return bad('BAD_REQUEST', 'Only notes (.md, .markdown) and plain text (.txt) are written to the vault.');
      return undefined;
    };
    const asked = refused(norm);
    if (asked) return asked;
    let abs: string;
    try {
      abs = resolveUnderRoot(this.root, norm);
    } catch {
      return bad('PATH_OUT_OF_SCOPE', 'That path leaves the vault.');
    }
    const real = toRelative(this.realRoot, abs);
    return refused(real) ?? { rel: real, abs };
  }

  /** The one write function. See the module comment. */
  write(who: VaultWho, req: VaultWriteRequest, op: VersionOp = 'write'): VaultWriteResult {
    const t = this.target(req.path);
    if ('ok' in t) return t;
    const bytes = Buffer.isBuffer(req.content) ? req.content : Buffer.from(String(req.content), 'utf8');
    if (bytes.length > (this.opts.maxBytes ?? 4 * 1024 * 1024)) return { ok: false, kind: 'refused', code: 'TOO_LARGE', message: 'That is too large to write as a note.', path: t.rel };
    const release = this.history.lock(t.rel);
    if (!release) return { ok: false, kind: 'conflict', conflict: 'busy', message: 'Another writer is changing this note now. Nothing was written.', path: t.rel, current: { exists: fs.existsSync(t.abs) } };
    let crashed = false;
    try {
      const cur = readCurrent(t.abs);
      if ('notFile' in cur) return { ok: false, kind: 'refused', code: 'NOT_A_FILE', message: 'That is not a file.', path: t.rel };
      const conflict = this.conflictOf(t.rel, cur, req.baseHash);
      if (conflict) return conflict;
      const newHash = sha256Buffer(bytes);
      if (cur.exists && cur.hash === newHash) {
        const st = fs.statSync(t.abs);
        return { ok: true, path: t.rel, hash: newHash, size: st.size, mtimeMs: Math.round(st.mtimeMs), created: false, versionId: null };
      }
      const parent = path.dirname(t.abs);
      const missing: string[] = [];
      if (!cur.exists) {
        for (let d = parent; !fs.existsSync(d) && isInside(this.realRoot, d) && d !== path.dirname(d); d = path.dirname(d)) missing.unshift(d);
        if (missing.length && !req.makeParents) return { ok: false, kind: 'refused', code: 'NOT_FOUND', message: 'Its folder does not exist.', path: t.rel };
        if (!missing.length && !fs.statSync(parent).isDirectory()) return { ok: false, kind: 'refused', code: 'BAD_REQUEST', message: 'Its folder is not a folder.', path: t.rel };
      }
      // keep what is about to be replaced (or that there was nothing), then say a write is under way
      const version = this.history.capture(t.rel, { content: cur.exists ? cur.bytes : null, who, why: req.why, op, replacedBy: newHash });
      const id = version.id;
      const tmp = path.join(parent, `.${path.basename(t.abs)}.aos-${randomBytes(4).toString('hex')}.tmp`);
      this.history.begin({ id, path: t.rel, tmp, beforeHash: hashOf(cur), afterHash: newHash, versionId: version.id, at: version.at, pid: process.pid });
      const made: string[] = [];
      try {
        for (const d of missing) {
          fs.mkdirSync(d);
          made.push(toRelative(this.realRoot, d));
        }
        if (made.length) this.history.setCreatedDirs(t.rel, version.id, made);
        const fd = fs.openSync(tmp, 'wx');
        try {
          const faults = this.opts.faults?.crashAt;
          fs.writeSync(fd, faults === 'temp-half' ? bytes.subarray(0, Math.floor(bytes.length / 2)) : bytes);
          fs.fsyncSync(fd);
          if (faults) {
            crashed = true;
            throw new SimulatedCrash(`simulated crash (${faults})`);
          }
        } finally {
          fs.closeSync(fd);
        }
        // the last look before the rename: a change on disk since the check above is refused, not overwritten
        const again = readCurrent(t.abs);
        if (hashOf(again) !== hashOf(cur)) {
          this.undo(t.rel, id, tmp, made);
          return this.conflictOf(t.rel, again, hashOf(cur)) ?? { ok: false, kind: 'conflict', conflict: 'changed', message: 'The note changed on disk while it was being written. Nothing was written.', path: t.rel, current: { exists: 'exists' in again && again.exists, ...('hash' in again ? { hash: again.hash, size: again.bytes.length } : {}) } };
        }
        fs.renameSync(tmp, t.abs);
      } catch (err) {
        if (err instanceof SimulatedCrash) throw err;
        this.undo(t.rel, id, tmp, made);
        const errno = (err as NodeJS.ErrnoException).code;
        return { ok: false, kind: 'failed', code: 'UNAVAILABLE', message: errno === 'EPERM' || errno === 'EBUSY' || errno === 'EACCES' ? 'Windows would not replace the file (another program may have it open). Nothing was changed.' : `The note could not be written (${errno ?? (err as Error).message}).`, path: t.rel, ...(errno ? { errno } : {}) };
      }
      // the note is written: a failure in the bookkeeping after it never reads as a write that did not happen (recover()
      // finishes a journal entry left behind, and the limits are applied at the next write)
      let problem: string | undefined;
      try {
        this.history.end(id);
        this.prune();
      } catch (err) {
        problem = `The vault's history store could not finish its records of this write (${(err as NodeJS.ErrnoException).code ?? (err as Error).message}); the version it replaced is kept.`;
      }
      const st = fs.statSync(t.abs);
      return { ok: true, path: t.rel, hash: newHash, size: st.size, mtimeMs: Math.round(st.mtimeMs), created: !cur.exists, versionId: version.id, ...(problem ? { problem } : {}) };
    } finally {
      if (!crashed) release();
    }
  }

  /** Puts everything back after a write that did not happen: the temporary file, the version, the journal, new folders. */
  private undo(rel: string, id: string, tmp: string, made: string[]): void {
    fs.rmSync(tmp, { force: true });
    this.history.drop(rel, id);
    this.history.end(id);
    this.removeEmptyDirs(made);
  }

  private removeEmptyDirs(rels: string[]): void {
    for (const rel of [...rels].sort((a, b) => b.length - a.length)) {
      try {
        const abs = resolveUnderRoot(this.root, rel);
        if (abs === this.realRoot || !isInside(this.realRoot, abs)) continue;
        if (fs.readdirSync(abs).length === 0) fs.rmdirSync(abs);
      } catch {
        // not there, not empty or not ours: left as it is
      }
    }
  }

  private conflictOf(rel: string, cur: Current, baseHash: string | null): VaultWriteConflict | undefined {
    if ('notFile' in cur) return undefined;
    if (cur.exists) {
      if (baseHash === null) return { ok: false, kind: 'conflict', conflict: 'exists', message: 'A note with that name already exists. Nothing was written.', path: rel, current: { exists: true, hash: cur.hash, size: cur.bytes.length } };
      if (cur.hash !== baseHash) return { ok: false, kind: 'conflict', conflict: 'changed', message: 'The note changed on disk since it was read. Nothing was written.', path: rel, current: { exists: true, hash: cur.hash, size: cur.bytes.length } };
      return undefined;
    }
    if (baseHash !== null) return { ok: false, kind: 'conflict', conflict: 'missing', message: 'The note was deleted or moved since it was read. Nothing was written.', path: rel, current: { exists: false } };
    return undefined;
  }

  /** Removes a note, keeping it as a version first (restoring a version from before the note existed). */
  private remove(who: VaultWho, rel: string, baseHash: string | null, why: string, dirs: string[]): VaultWriteResult {
    const t = this.target(rel);
    if ('ok' in t) return t;
    const release = this.history.lock(t.rel);
    if (!release) return { ok: false, kind: 'conflict', conflict: 'busy', message: 'Another writer is changing this note now. Nothing was changed.', path: t.rel, current: { exists: fs.existsSync(t.abs) } };
    try {
      const cur = readCurrent(t.abs);
      if ('notFile' in cur) return { ok: false, kind: 'refused', code: 'NOT_A_FILE', message: 'That is not a file.', path: t.rel };
      if (!cur.exists) return { ok: true, path: t.rel, hash: '', size: 0, mtimeMs: 0, created: false, versionId: null };
      if (cur.hash !== baseHash) return { ok: false, kind: 'conflict', conflict: 'changed', message: 'The note changed on disk since it was read. Nothing was changed.', path: t.rel, current: { exists: true, hash: cur.hash, size: cur.bytes.length } };
      const version = this.history.capture(t.rel, { content: cur.bytes, who, why, op: 'restore', replacedBy: null });
      this.history.begin({ id: version.id, path: t.rel, tmp: '', beforeHash: cur.hash, afterHash: null, versionId: version.id, at: version.at, pid: process.pid });
      try {
        fs.unlinkSync(t.abs);
      } catch (err) {
        this.history.drop(t.rel, version.id);
        this.history.end(version.id);
        const errno = (err as NodeJS.ErrnoException).code;
        return { ok: false, kind: 'failed', code: 'UNAVAILABLE', message: `The note could not be removed (${errno ?? (err as Error).message}). Nothing was changed.`, path: t.rel, ...(errno ? { errno } : {}) };
      }
      this.history.end(version.id);
      this.removeEmptyDirs(dirs);
      this.prune();
      return { ok: true, path: t.rel, hash: '', size: 0, mtimeMs: 0, created: false, versionId: version.id };
    } finally {
      release();
    }
  }

  /** What restoring a version would do, from the note as it is now. */
  plan(v: VaultVersion): RestoreItem {
    const t = this.target(v.path);
    const cur = 'ok' in t ? ({ exists: false } as Current) : readCurrent(t.abs);
    const now = hashOf(cur);
    if (!v.existed) return { path: v.path, versionId: v.id, action: now === null ? 'unchanged' : 'remove', from: now, to: null };
    return { path: v.path, versionId: v.id, action: now === v.hash ? 'unchanged' : 'restore', from: now, to: v.hash };
  }

  /** Restores one version: an atomic write (or a removal) that keeps what it replaces, so it can be undone. */
  restore(who: VaultWho, rel: string, versionId: string, why: string, opts: { dryRun?: boolean } = {}): RestoreItem | VaultWriteRefused {
    const v = this.history.version(rel, versionId);
    if (!v) return { ok: false, kind: 'refused', code: 'NOT_FOUND', message: `No kept version ${versionId} of ${rel}.`, path: rel };
    return this.restoreVersion(who, v, why, opts);
  }

  private restoreVersion(who: VaultWho, v: VaultVersion, why: string, opts: { dryRun?: boolean }): RestoreItem | VaultWriteRefused {
    const item = this.plan(v);
    if (opts.dryRun || item.action === 'unchanged') return item;
    const reason = `Restored version ${v.id}${why ? `: ${why}` : ''}`;
    if (item.action === 'remove') return { ...item, result: this.remove(who, v.path, item.from, reason, v.createdDirs ?? []) };
    let content: Buffer | undefined;
    try {
      content = this.history.content(v);
    } catch (err) {
      return { ok: false, kind: 'refused', code: (err as { code?: string }).code === 'CORRUPT' ? 'CORRUPT' : 'UNAVAILABLE', message: (err as Error).message, path: v.path };
    }
    return { ...item, result: this.write(who, { path: v.path, content: content!, baseHash: item.from, why: reason, makeParents: true }, 'restore') };
  }

  /**
   * Restores every note the app changed at or after `since` to how it was then: for each, the earliest version kept from
   * that time on holds the content the first change replaced. A note whose versions from then were all dropped by the
   * limits is said, not guessed at.
   */
  restoreSince(who: VaultWho, since: string, why: string, opts: { dryRun?: boolean } = {}): { since: string; items: Array<RestoreItem | VaultWriteRefused>; dryRun: boolean } | VaultWriteRefused {
    const at = new Date(since);
    if (Number.isNaN(at.getTime())) return { ok: false, kind: 'refused', code: 'BAD_REQUEST', message: 'Name the time to restore to (an ISO date and time).', path: '' };
    const iso = at.toISOString();
    const items: Array<RestoreItem | VaultWriteRefused> = [];
    this.holdPrune = true;
    try {
      for (const n of this.history.notes()) {
        const first = n.versions.filter((v) => v.at >= iso).sort((a, b) => a.id.localeCompare(b.id))[0];
        if (first) items.push(this.restoreVersion(who, first, why || `the state at ${iso}`, opts));
      }
    } finally {
      this.holdPrune = false;
    }
    if (!opts.dryRun) this.prune();
    return { since: iso, items, dryRun: !!opts.dryRun };
  }

  /**
   * After a crash: finishes the journal of every interrupted write. A temporary file is removed (the note is whole: the
   * rename either happened or did not); a note that is neither the old nor the new content is reported as suspect and,
   * with `repair`, put back to the content kept before the write (what it was is kept as a version too). Temporary files
   * of ours (by name) older than a minute in the folders of notes the app wrote, and copies the store no longer names,
   * are removed. Nothing else in the vault is touched.
   */
  recover(who: VaultWho, opts: { dryRun?: boolean; repair?: boolean } = {}): RecoveryReport {
    const dryRun = !!opts.dryRun;
    const report: RecoveryReport = { removedTemps: [], completed: [], notApplied: [], suspect: [], inFlight: [], orphans: 0, dryRun };
    const claimed = new Set<string>();
    for (const j of this.history.journal()) {
      if (this.history.busy(j.path)) {
        report.inFlight.push(j.path);
        if (j.tmp) claimed.add(path.resolve(j.tmp).toLowerCase());
        continue;
      }
      const t = this.target(j.path);
      if (j.tmp && fs.existsSync(j.tmp) && 'abs' in t && path.dirname(path.resolve(j.tmp)).toLowerCase() === path.dirname(t.abs).toLowerCase() && TEMP_RE.test(path.basename(j.tmp))) {
        report.removedTemps.push(toRelative(this.realRoot, path.resolve(j.tmp)));
        if (!dryRun) fs.rmSync(j.tmp, { force: true });
      }
      const now = 'abs' in t ? hashOf(readCurrent(t.abs)) : null;
      if (now === j.afterHash) report.completed.push(j.path);
      else if (now === j.beforeHash) {
        report.notApplied.push(j.path);
        // the version kept for it holds what is still there: nothing was replaced
        if (!dryRun) this.history.drop(j.path, j.versionId);
      } else {
        const entry: RecoveryReport['suspect'][number] = { path: j.path, versionId: j.versionId, before: j.beforeHash, after: j.afterHash, current: now };
        if (opts.repair && !dryRun) {
          const v = this.history.version(j.path, j.versionId);
          const r = v ? this.restoreVersion(who, v, 'recovery after an interrupted write', {}) : undefined;
          if (r && 'result' in r && r.result) entry.repaired = r.result;
          else if (r && 'ok' in r) entry.repaired = r;
        }
        report.suspect.push(entry);
      }
      if (!dryRun) this.history.end(j.id);
    }
    // unclaimed temporary files of ours beside notes the app wrote
    const dirs = new Set<string>();
    for (const n of this.history.notes()) {
      const t = this.target(n.path);
      if ('abs' in t) dirs.add(path.dirname(t.abs));
    }
    for (const dir of dirs) {
      let names: string[] = [];
      try {
        names = fs.readdirSync(dir);
      } catch {
        continue;
      }
      for (const name of names) {
        if (!TEMP_RE.test(name)) continue;
        const abs = path.join(dir, name);
        if (claimed.has(path.resolve(abs).toLowerCase())) continue;
        try {
          if (!fs.statSync(abs).isFile() || Date.now() - fs.statSync(abs).mtimeMs < STRAY_TEMP_AGE_MS) continue;
        } catch {
          continue;
        }
        report.removedTemps.push(toRelative(this.realRoot, abs));
        if (!dryRun) fs.rmSync(abs, { force: true });
      }
    }
    report.orphans = this.history.orphans(!dryRun);
    return report;
  }
}
