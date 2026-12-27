import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { LATTICE_SCHEMA_VERSION, LATTICE_STORE } from './data-schema.js';

// A complete file is its own receipt. A crash before the last rename leaves no selectable copy.
// Keep the metadata in the name so publishing or pruning can never separate it from the database.
export interface LatticeBackup { id: string; created: number; migration?: number; sha256: string; bytes: number }
export const BACKUP_INTERVAL = 6 * 60 * 60 * 1000;
const pattern = /^(regular|before-([1-9]\d*))-(\d{13})-([0-9a-f]{16})-([0-9a-f]{64})\.sqlite$/;

export function requireLocal(file: string, directory = false): boolean {
  const stat = fs.lstatSync(file, { throwIfNoEntry: false });
  if (!stat) return false;
  if (stat.isSymbolicLink() || (directory ? !stat.isDirectory() : !stat.isFile() || stat.nlink !== 1)) {
    throw new Error('Unsafe database recovery path. Links and special files are not supported.');
  }
  return true;
}

export function backupPaths(dataDir: string) {
  if (!path.isAbsolute(dataDir) || /^[\\/]{2}/.test(dataDir) || !requireLocal(dataDir, true)) throw new Error('A local data folder is required.');
  const folder = path.join(dataDir, LATTICE_STORE), copies = path.join(folder, 'backups');
  const db = path.join(folder, 'lattice.sqlite');
  requireLocal(folder, true);
  requireLocal(copies, true);
  const real = fs.realpathSync(dataDir);
  if (/^[\\/]{2}/.test(real)) throw new Error('A local data folder is required.');
  const profile = createHash('sha256').update(process.platform === 'win32' ? real.toLowerCase() : real).digest('hex').slice(0, 16);
  return { folder, db, copies, profile };
}

export function fileDigest(file: string): string {
  const hash = createHash('sha256'), buf = Buffer.allocUnsafe(256 * 1024);
  const fd = fs.openSync(file, 'r');
  try {
    for (let n; (n = fs.readSync(fd, buf)) > 0;) hash.update(buf.subarray(0, n));
    return hash.digest('hex');
  } finally { fs.closeSync(fd); }
}

export const sidecars = ['-wal', '-shm', '-journal'];
function standalone(file: string) {
  if (!requireLocal(file) || sidecars.some(suffix => requireLocal(file + suffix))) throw new Error('A complete standalone database backup is required.');
}

/** Only at writable open, after taking the writer lock and before starting this owner's backup worker. */
export function clearAbandonedBackups(dataDir: string): void {
  const { copies } = backupPaths(dataDir);
  if (!requireLocal(copies, true)) return;
  for (const name of fs.readdirSync(copies)) {
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}\.partial(?:-journal|-wal|-shm)?$/.test(name)) continue;
    const file = path.join(copies, name);
    const stat = fs.lstatSync(file, { throwIfNoEntry: false });
    if (stat?.isFile() && stat.nlink === 1 && !stat.isSymbolicLink()) fs.unlinkSync(file);
  }
}

export function listLatticeBackups(dataDir: string, strict = false): LatticeBackup[] {
  const { copies, profile } = backupPaths(dataDir);
  if (!requireLocal(copies, true)) return [];
  const result: LatticeBackup[] = [];
  for (const id of fs.readdirSync(copies)) {
    // A snapshot in flight may still publish an older committed projection.
    if (strict && id.endsWith('.partial')) throw new Error('Database backup in progress.');
    const match = pattern.exec(id);
    if (!match || match[4] !== profile) continue;
    const file = path.join(copies, id);
    try {
      standalone(file);
      result.push({ id, created: Number(match[3]), ...(match[2] ? { migration: Number(match[2]) } : {}), sha256: match[5]!, bytes: fs.statSync(file).size });
    } catch (error) { if (strict) throw error; }
  }
  return result.sort((a, b) => b.created - a.created);
}

export function checkDatabase(db: DatabaseSync): number {
  const version = Number(db.prepare('PRAGMA user_version').get()!.user_version);
  if (version > LATTICE_SCHEMA_VERSION || version < 0) throw new Error('This database requires a different version of Lattice Aspect.');
  const rows = db.prepare('PRAGMA integrity_check').all();
  if (rows.length !== 1 || rows[0]!.integrity_check !== 'ok' || db.prepare('PRAGMA foreign_key_check').get()) {
    throw new Error('Database integrity check failed.');
  }
  return version;
}

export function verifyBackup(file: string, sha256: string): void {
  standalone(file);
  if (fileDigest(file) !== sha256) throw new Error('The backup checksum does not match.');
  const db = new DatabaseSync(file, { readOnly: true });
  try {
    checkDatabase(db);
    if (!db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'metadata'").get()) {
      throw new Error('The backup does not contain a Lattice Aspect database.');
    }
  } finally { db.close(); }
}

function prune(dataDir: string, regular: boolean) {
  const { copies } = backupPaths(dataDir);
  const keep = regular ? 5 : 3;
  let verified = 0;
  for (const entry of listLatticeBackups(dataDir).filter(b => !b.migration === regular)) {
    const file = path.join(copies, entry.id);
    // Do not count damaged files towards retention or erase material the user might recover.
    if (fileDigest(file) !== entry.sha256) continue;
    if (++verified > keep) fs.unlinkSync(file);
  }
}

/** A second read connection sees a single committed snapshot, including WAL pages. This also
 * works before optional DDL inside an existing transaction, without committing the caller's edits. */
export function takeLatticeBackup(dataDir: string, migration?: number, now = Date.now()): LatticeBackup {
  const { copies, db, profile } = backupPaths(dataDir);
  if (!requireLocal(db)) throw new Error('The database is missing.');
  for (const suffix of sidecars) requireLocal(db + suffix);
  fs.mkdirSync(copies, { recursive: true, mode: 0o700 });
  const temp = path.join(copies, randomUUID() + '.partial');
  // Publish the reservation before SQLite takes its read snapshot. VACUUM accepts an empty file.
  fs.writeFileSync(temp, '', { flag: 'wx', mode: 0o600 });
  try {
    const source = new DatabaseSync(db, { readOnly: true });
    try {
      source.exec('PRAGMA busy_timeout = 5000; PRAGMA trusted_schema = OFF;');
      source.prepare('VACUUM INTO ?').run(temp);
    } finally { source.close(); }
    const fd = fs.openSync(temp, 'r+');
    try { fs.fsyncSync(fd); } finally { fs.closeSync(fd); }
    const sha256 = fileDigest(temp);
    verifyBackup(temp, sha256);
    const id = [migration ? 'before-' + migration : 'regular', now, profile, sha256].join('-') + '.sqlite';
    const dest = path.join(copies, id);
    if (requireLocal(dest)) verifyBackup(dest, sha256);
    else fs.renameSync(temp, dest);
    try { prune(dataDir, !migration); } catch { console.warn('[lattice] Unable to prune older verified backups.'); }
    return { id, created: now, migration, sha256, bytes: fs.statSync(dest).size };
  } finally {
    if (requireLocal(temp)) fs.unlinkSync(temp);
  }
}

export function backupIfDue(dataDir: string, now = Date.now()): boolean {
  const last = listLatticeBackups(dataDir).find(b => !b.migration && b.created <= now);
  if (last && now - last.created < BACKUP_INTERVAL && fileDigest(path.join(backupPaths(dataDir).copies, last.id)) === last.sha256) return false;
  takeLatticeBackup(dataDir, undefined, now);
  return true;
}
