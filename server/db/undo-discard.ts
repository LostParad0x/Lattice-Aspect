import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { latticeSchemaMarkerPath, optionalMigrationTransitionPath } from './data-schema.js';
import { backupPaths, fileDigest, requireLocal } from './lattice-backups.js';
import { priorName, readMarker, suffixes, validJournal, type Journal } from './recovery-copies.js';
import { isValidActiveOsWriterLock, type OsWriterLockHandle } from './writer-lock.js';

// Bind the rename to this profile and this directory, including the empty
// directory left if the process exits between the final unlink and rmdir.
function discardName(dir: string, profile: string, work: string) {
  const st = fs.lstatSync(dir, { bigint: true });
  const identity = createHash('sha256').update([profile, work, st.dev, st.ino, st.birthtimeNs].join(':')).digest('hex').slice(0, 32);
  return 'discard-' + work.slice('recovery-'.length) + '-' + identity;
}

// Inspect every entry before touching any of them. Keep a profile-bound,
// sealed restore receipt until all the other files and subfolders are gone.
function plan(dir: string, profile: string, work: string) {
  const { folder, db, copies } = backupPaths(dir);
  const ledger = path.join(dir, 'orchestration');
  const dirs = new Set([folder, copies, ledger]);
  const known = new Set([
    'restore.json', 'intent.copy', 'previous.pending', 'previous.custody.json',
    ...suffixes.map(s => 'previous.sqlite' + s),
  ].map(name => path.join(dir, name)));
  for (const file of [path.join(ledger, 'custody.json'), path.join(folder, 'lattice.writer.lock'),
    latticeSchemaMarkerPath(dir), optionalMigrationTransitionPath(dir), ...suffixes.map(s => db + s)]) known.add(file);
  const oldPath = path.join(fs.realpathSync(path.dirname(dir)), work);
  const oldProfile = createHash('sha256').update(process.platform === 'win32' ? oldPath.toLowerCase() : oldPath).digest('hex').slice(0, 16);
  const files: string[] = [], folders: string[] = [];
  function inspect(base: string) {
    for (const name of fs.readdirSync(base)) {
      const file = path.join(base, name);
      if (dirs.has(file) && requireLocal(file, true)) { inspect(file); continue; }
      if (!requireLocal(file)) throw new Error('The undo copy changed.');
      if (!known.has(file)) {
        const m = /^before-[1-9]\d*-\d{13}-([0-9a-f]{16})-([0-9a-f]{64})\.sqlite$/.exec(name);
        if (base !== copies || !m || m[1] !== oldProfile || fileDigest(file) !== m[2]) throw new Error('The undo copy contains unexpected files. Nothing was removed.');
      }
      files.push(file);
    }
    folders.push(base);
  }
  inspect(dir);
  const receipt = ['restore.json', 'intent.copy'].map(name => path.join(dir, name)).find(file => {
    try {
      const j = readMarker<Journal>(file);
      return validJournal(j) && j.seal && j.canUndo && j.profile === profile && j.work === work;
    } catch { return false; }
  });
  if (!receipt && (files.length || folders.length > 1)) throw new Error('The undo copy could not be verified.');
  return { files, folders, receipt };
}

function finish(dir: string, profile: string, work: string) {
  if (!requireLocal(dir, true) || path.basename(dir) !== discardName(dir, profile, work)) throw new Error('The undo copy changed.');
  const { files, folders, receipt } = plan(dir, profile, work);
  for (const file of files) if (file !== receipt && requireLocal(file)) fs.unlinkSync(file);
  for (const folder of folders) if (folder !== dir) fs.rmdirSync(folder);
  if (receipt && requireLocal(receipt)) fs.unlinkSync(receipt);
  fs.rmdirSync(dir);
}

export function discardUndo(dataDir: string, work: string, lock: OsWriterLockHandle) {
  const { folder, db, profile } = backupPaths(dataDir);
  const dir = path.join(folder, work);
  if (!priorName.test(work) || !isValidActiveOsWriterLock(lock, db) || !requireLocal(dir, true)) throw new Error('The undo copy changed. Review it again.');
  const discard = path.join(folder, discardName(dir, profile, work));
  if (!plan(dir, profile, work).receipt || requireLocal(discard, true)) throw new Error('The undo copy could not be verified.');
  fs.renameSync(dir, discard);
  finish(discard, profile, work);
}

export function finishUndoDiscards(dataDir: string, lock: OsWriterLockHandle) {
  const { folder, db, profile } = backupPaths(dataDir);
  if (!isValidActiveOsWriterLock(lock, db)) return;
  for (const name of fs.readdirSync(folder)) {
    const match = /^discard-([0-9a-f-]{36})-[0-9a-f]{32}$/.exec(name);
    if (!match || !priorName.test('recovery-' + match[1])) continue;
    try { finish(path.join(folder, name), profile, 'recovery-' + match[1]); }
    catch { console.warn('[lattice] Left an unfinished undo deletion for review.'); }
  }
}
