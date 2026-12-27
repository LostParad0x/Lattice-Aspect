import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { CollabStoreError } from './paths.js';

/**
 * One process at a time writes a project's folder (store fix pass 3, item 5). Crash recovery (`BlobStore.reconcile`)
 * discards staged rows, deletes the temporary files of uploads in progress and puts finishing transfers back to receiving:
 * run by a second process against a folder the first still writes, it would undo the first's work under it.
 *
 * The lock is two files beside the database:
 *
 *   store.lock       a small SQLite file this process holds in SQLite's exclusive locking mode. The operating system
 *                    keeps that lock for as long as the process lives and releases it when the process ends, however it
 *                    ends (a crash, a kill, a power cut), so a lock left by a dead process is never mistaken for a live
 *                    one, and a reused process id can never keep a project locked.
 *   store.lock.json  who holds it: process id, when that process started, host name, a random token. Written after the
 *                    lock is taken, read only to word a refusal ("process 1234, started at ..."), and removed on release.
 *
 * Stale-lock detection is therefore by the process itself: if the operating system grants the lock, any holder named in
 * store.lock.json has ended, and its identity is replaced (`replaced` says whose it was). The refusal is coded
 * `store-busy`. Within one process the store's registry (project-store.ts) shares one store per project, so this lock is
 * taken once per process per project.
 */

export interface LockHolder {
  pid: number;
  /** When the holding process started, in milliseconds since the epoch (process start time, as that process saw it). */
  startedAt: number;
  host: string;
  token: string;
}

const thisProcess = (): LockHolder => ({
  pid: process.pid, startedAt: Math.round(Date.now() - process.uptime() * 1000), host: os.hostname(), token: randomBytes(12).toString('hex'),
});

function readHolder(file: string): LockHolder | null {
  try {
    const found = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<LockHolder>;
    if (typeof found.pid === 'number' && typeof found.startedAt === 'number' && typeof found.host === 'string' && typeof found.token === 'string') return found as LockHolder;
  } catch { /* absent or half written: nobody is named */ }
  return null;
}

const busy = (error: unknown) => {
  const errcode = Number((error as { errcode?: unknown } | null)?.errcode) & 0xff;
  // SQLITE_BUSY (5) and SQLITE_LOCKED (6): another connection holds the file
  return (error as { code?: unknown } | null)?.code === 'ERR_SQLITE_ERROR' && (errcode === 5 || errcode === 6);
};

export class ProjectLock {
  readonly holder: LockHolder;
  /** The identity a dead process left in store.lock.json, replaced when this lock was taken; null when there was none. */
  readonly replaced: LockHolder | null;
  private db: DatabaseSync | null;
  private readonly identityFile: string;

  private constructor(db: DatabaseSync, identityFile: string, holder: LockHolder, replaced: LockHolder | null) {
    this.db = db; this.identityFile = identityFile; this.holder = holder; this.replaced = replaced;
  }

  /** Takes the lock of the project folder `dir` (which must exist), or refuses `store-busy` naming the holder. */
  static take(dir: string): ProjectLock {
    const lockFile = path.join(dir, 'store.lock');
    const identityFile = path.join(dir, 'store.lock.json');
    const db = new DatabaseSync(lockFile);
    try {
      // no waiting: a held lock is refused at once, and exclusive mode keeps the lock until this connection closes
      db.exec('PRAGMA busy_timeout = 0; PRAGMA locking_mode = EXCLUSIVE;');
      db.exec('BEGIN EXCLUSIVE');
      db.exec('CREATE TABLE IF NOT EXISTS holder (id INTEGER PRIMARY KEY CHECK (id = 1), body TEXT NOT NULL)');
      const holder = thisProcess();
      db.prepare('INSERT OR REPLACE INTO holder (id, body) VALUES (1, ?)').run(JSON.stringify(holder));
      db.exec('COMMIT');
      // the lock is ours, so whoever the identity file names has ended
      const before = readHolder(identityFile);
      fs.writeFileSync(identityFile, `${JSON.stringify(holder)}\n`);
      return new ProjectLock(db, identityFile, holder, before && before.token !== holder.token ? before : null);
    } catch (error) {
      try { db.close(); } catch { /* closing anyway */ }
      if (busy(error)) {
        const who = readHolder(identityFile);
        const named = who ? `process ${who.pid} on ${who.host}, started ${new Date(who.startedAt).toISOString()}` : 'another process';
        throw new CollabStoreError('store-busy', `This shared project is open in another Lattice Aspect engine (${named}), so it is not opened here as well.`, { cause: error });
      }
      throw new CollabStoreError('store-failed', 'The project\'s lock file could not be taken, so the project was not opened.', { cause: error });
    }
  }

  get held(): boolean { return this.db !== null; }

  /** Releases the lock: the identity file goes first (only while it is still ours), then the operating system's lock. */
  release(): void {
    if (!this.db) return;
    if (readHolder(this.identityFile)?.token === this.holder.token) { try { fs.rmSync(this.identityFile, { force: true }); } catch { /* the next taker replaces it */ } }
    try { this.db.close(); } catch { /* already closed */ }
    this.db = null;
  }
}
