import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { backupPaths, checkDatabase, fileDigest, listLatticeBackups as listCopies, type LatticeBackup, requireLocal, sidecars } from './lattice-backups.js';
import type { CustodySwap } from './restore-custody.js';

export const priorName = /^recovery-[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/;
export const suffixes = [...sidecars, ''];
const digest = /^[0-9a-f]{64}$/;
export type Journal = {
  work: string; incoming: string; original: Record<string, string>;
  custody?: CustodySwap; created?: number; profile?: string; canUndo?: boolean;
  damaged?: string; seal?: string;
};

export function seal({ seal: _seal, ...fields }: Journal) {
  return createHash('sha256').update(JSON.stringify(fields)).digest('hex');
}

export function validJournal(j: Journal | undefined): j is Journal {
  return !!j && typeof j.work === 'string' && priorName.test(j.work) && typeof j.incoming === 'string' && digest.test(j.incoming)
    && !!j.original && typeof j.original === 'object' && !Array.isArray(j.original)
    && Object.entries(j.original).every(([key, value]) => suffixes.includes(key) && typeof value === 'string' && digest.test(value))
    && (j.custody === undefined || !!j.custody && typeof j.custody.incoming === 'string' && digest.test(j.custody.incoming)
      && (j.custody.original === undefined || typeof j.custody.original === 'string' && digest.test(j.custody.original)))
    && (j.damaged === undefined || typeof j.damaged === 'string' && digest.test(j.damaged))
    && (j.seal === undefined ? j.damaged === undefined : j.seal === seal(j));
}

export function readMarker<T>(file: string): T | undefined {
  if (!requireLocal(file)) return undefined;
  return JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '')) as T;
}

function previousCopy(dataDir: string, name: string, strict = false) {
  if (!priorName.test(name)) return;
  const { folder, profile } = backupPaths(dataDir);
  const dir = path.join(folder, name);
  if (!requireLocal(dir, true)) return;
  const file = path.join(dir, 'restore.json');
  if (!requireLocal(file)) return; // Unpublished private stage.
  const receipt = readMarker<Journal>(file);
  const damaged = () => { if (strict) throw new Error('Cannot verify a previous database.'); };
  if (!validJournal(receipt) || receipt.work !== name) return damaged();
  if (receipt.profile !== profile || receipt.canUndo !== true) return;
  if (!receipt.original[''] || !receipt.created || !Number.isSafeInteger(receipt.created)) return damaged();
  const db = path.join(dir, 'previous.sqlite');
  for (const suffix of suffixes) if (requireLocal(db + suffix) !== !!receipt.original[suffix]) return damaged();
  return { dir, db, receipt, created: receipt.created };
}

// Undo copies have a separate lifetime from the rotating regular and migration backups.
// Only the successful final rename publishes the receipt. Never open the archived original in SQLite.
export type RecoveryCopy = LatticeBackup & { previous?: boolean };
export function recoveryCopies(dataDir: string, strict = false): RecoveryCopy[] {
  const result: RecoveryCopy[] = listCopies(dataDir, strict);
  const { folder } = backupPaths(dataDir);
  if (requireLocal(folder, true)) for (const id of fs.readdirSync(folder)) {
    if (!priorName.test(id)) continue;
    try {
      const copy = previousCopy(dataDir, id, strict);
      if (copy) result.push({ id, previous: true, created: copy.created, bytes: fs.statSync(copy.db).size, sha256: copy.receipt.original['']! });
    } catch (error) { if (strict) throw error; }
  }
  return result.sort((a, b) => b.created - a.created);
}

export function stagePreviousDatabase(dataDir: string, id: string, next: string) {
  const prior = previousCopy(dataDir, id);
  if (!prior) throw new Error('The previous database is unavailable.');
  for (const suffix of suffixes) {
    const expected = prior.receipt.original[suffix];
    if (!expected) continue;
    // Rebuild the volatile shared memory index from the WAL on the private copy.
    if (suffix === '-shm') continue;
    fs.copyFileSync(prior.db + suffix, next + suffix, fs.constants.COPYFILE_EXCL);
    if (fileDigest(next + suffix) !== expected) throw new Error('The previous database checksum does not match.');
  }
  const staged = new DatabaseSync(next);
  try {
    staged.exec('PRAGMA trusted_schema=OFF; PRAGMA wal_checkpoint(TRUNCATE)');
    checkDatabase(staged);
  } finally { staged.close(); }
  return prior;
}
