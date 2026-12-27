import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { agentsAuthorityMarkerPath, agentsCutoverTransitionPath, doAgentsCutoverMarkersMatch, inspectAgentsAuthorityMarker, LATTICE_AUTHORITY_MIN_READER, latticeSchemaMarkerPath, latticeSchemaTooNew, LATTICE_SCHEMA_VERSION, LATTICE_STORE, optionalMigrationTransitionPath, readLatticeSchemaMarker, type AgentsSqliteAuthorityMarker } from './data-schema.js';
import { LatticeDb } from './lattice-db.js';
import { backupPaths, checkDatabase, fileDigest, listLatticeBackups as listCopies, requireLocal, sidecars, verifyBackup } from './lattice-backups.js';
import { discardUndo } from './undo-discard.js';
import { acquireOsWriterLock, isValidActiveOsWriterLock, type OsWriterLockHandle } from './writer-lock.js';
import { isStateJsonFencedForAgentsSqlite } from '../agents/managed/sqlite-store.js';
import { doRoomsCutoverMarkersMatch, readRoomsAuthorityMarkerFile, readRoomsSqliteSentinel, ROOMS_CUTOVER_TRANSITION_FILE, type RoomsSqliteAuthorityMarker } from '../orchestration/rooms-storage.js';

import { readCustodyRecords } from '../agents/managed/custody.js';
import { custodyPath, stageCustody, type RestoreReview } from './restore-custody.js';

import { priorName, readMarker, recoveryCopies, seal, stagePreviousDatabase, suffixes, validJournal, type Journal, type RecoveryCopy } from './recovery-copies.js';
import { copyPayloads, databasePayloads, requirePayloads } from './backup-payloads.js';

// The native picker runs only on request. Never use the filtered list for cleanup.
// Only published, profile-bound receipts qualify. The duplicate intent can identify
// a damaged receipt, never an unfinished swap or a directory chosen by a caller.
function undoEntries(dataDir: string) {
  const { folder, profile } = backupPaths(dataDir);
  const rows: Array<{ id: string; created: number; bytes: number; previous: true; sha256: string; damaged: boolean; revision: string }> = [];
  if (!requireLocal(folder, true)) return rows;
  for (const id of fs.readdirSync(folder)) {
    if (!priorName.test(id)) continue;
    const dir = path.join(folder, id), marker = path.join(dir, 'restore.json');
    try {
      if (!requireLocal(dir, true) || !requireLocal(marker)) continue;
      let receipt: Journal | undefined;
      try { receipt = readMarker<Journal>(marker); } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
      const damaged = !validJournal(receipt);
      if (damaged) receipt = readMarker<Journal>(path.join(dir, 'intent.copy'));
      if (!validJournal(receipt) || !receipt.seal || receipt.work !== id || receipt.profile !== profile || !receipt.canUndo || !receipt.created) continue;
      const file = path.join(dir, 'previous.sqlite'), bytes = requireLocal(file) ? fs.statSync(file).size : 0;
      rows.push({ id, created: receipt.created, bytes, previous: true, damaged, sha256: receipt.original[''] ?? '', revision: fileDigest(marker) });
    } catch { /* Unsafe entries are never deletion targets. */ }
  }
  return rows;
}

export function listLatticeBackups(dataDir: string, unavailable?: (reason: string) => void, includeDamaged = false): Array<RecoveryCopy & { damaged?: boolean; revision?: string }> {
  const verified = new Set<string>();
  const usable = recoveryCopies(dataDir).filter(copy => {
    try {
      requirePayloads(dataDir, copyPayloads(dataDir, copy), verified);
      return true;
    } catch {
      unavailable?.('A copy was excluded because its database or required message files are missing or damaged.');
      return false;
    }
  });
  if (!includeDamaged) return usable;
  const known = new Set(usable.map(c => c.id));
  return [...usable.filter(c => !c.previous), ...undoEntries(dataDir).map(c => ({ ...c, damaged: c.damaged || !known.has(c.id) }))]
    .sort((a, b) => b.created - a.created);
}

// Publish removal with one rename. An interruption can leave a private discard
// directory, never a partial selectable copy. Never touch shared payloads.
function removeUndo(dataDir: string, id: string, revision: string, lock: OsWriterLockHandle) {
  const { pending } = assertOfflineLayout(dataDir);
  if (requireLocal(pending) || !undoEntries(dataDir).some(c => c.id === id && c.revision === revision)) throw new Error('The undo copy changed. Review it again.');
  discardUndo(dataDir, id, lock);
}

export async function deleteUndoCopy(dataDir: string, id: string, revision: string) {
  const { db } = assertOfflineLayout(dataDir);
  const lock = await acquireOsWriterLock(db);
  try {
    if (!isValidActiveOsWriterLock(lock, db)) throw new Error('The database lock was lost.');
    removeUndo(dataDir, id, revision, lock);
  } finally { await lock.release(); }
}

function archivedFiles(dataDir: string, id: string, next: string) {
  const prior = stagePreviousDatabase(dataDir, id, next);
  if (!prior.receipt.custody?.original) return [];
  const ledger = path.join(prior.dir, 'previous.custody.json');
  if (!requireLocal(ledger) || fileDigest(ledger) !== prior.receipt.custody.original) throw new Error('The previous custody record changed.');
  return readCustodyRecords(ledger);
}

// A database can match both authority markers while startup would still block work. Check the
// two older-reader fences before staging anything. Neither is part of a SQLite-only restore.
function recoveryOwnership(dataDir: string) {
  requireLocal(path.join(dataDir, 'orchestration'), true);
  requireLocal(path.join(dataDir, 'rooms'), true);
  requireLocal(agentsAuthorityMarkerPath(dataDir));
  requireLocal(path.join(dataDir, 'rooms', 'sqlite-authority.json'));
  const agentFile = inspectAgentsAuthorityMarker(dataDir), roomFile = readRoomsAuthorityMarkerFile(dataDir);
  if (agentFile.unreadable) throw new Error('The agent store ownership file is unreadable.');
  if (roomFile.status === 'corrupt') throw new Error('The room store ownership file is unreadable.');
  const agents = agentFile.marker, rooms = roomFile.status === 'ok' ? roomFile.marker : undefined;
  const state = path.join(dataDir, 'orchestration', 'state.json'), legacyRooms = path.join(dataDir, 'rooms', 'rooms.json');
  requireLocal(state);
  requireLocal(legacyRooms);
  const fence = isStateJsonFencedForAgentsSqlite(state);
  const sentinel = readRoomsSqliteSentinel(legacyRooms);
  if (agents?.authoritative
    ? !fence.fenced || !agents.fencedStateSha256 || fence.sha256 !== agents.fencedStateSha256 ||
      (fence.cutoverId && agents.cutoverId && fence.cutoverId !== agents.cutoverId)
    : fence.fenced || fence.schemaTooNew || fence.hasCutoverField) {
    throw new Error('The agent store needs its matching orchestration/state.json. The database was left in place.');
  }
  if (rooms?.authoritative
    ? !sentinel || (rooms.sentinelSha256 && rooms.sentinelSha256 !== sentinel.sha256) ||
      (sentinel.cutoverId && rooms.cutoverId && sentinel.cutoverId !== rooms.cutoverId)
    : !!sentinel) {
    throw new Error('The room store needs its matching rooms/rooms.json. The database was left in place.');
  }
  if (agents?.authoritative || rooms?.authoritative) {
    const schema = readLatticeSchemaMarker(dataDir);
    if (!schema || schema.ignoredByOlder || schema.minReader < LATTICE_AUTHORITY_MIN_READER) {
      throw new Error('Database recovery needs the matching lattice/schema.json for this profile.');
    }
  }
  return { agents, rooms };
}

// A snapshot from before a JSON-to-SQLite cutover cannot replace that cutover's sole
// authority. Compare immutable identities only. Do not roll back markers or JSON files.
function checkAuthority({ agents, rooms }: ReturnType<typeof recoveryOwnership>, db: DatabaseSync): void {
  const text = (key: string) => db.prepare('SELECT value FROM metadata WHERE key = ?').get(key)?.value;
  const marker = <T>(kind: string): T | undefined => {
    const value = text(kind + '_sqlite:authority');
    return typeof value === 'string' ? JSON.parse(value) as T : undefined;
  };
  const a = marker<AgentsSqliteAuthorityMarker>('agents'), r = marker<RoomsSqliteAuthorityMarker>('rooms');
  const agentFlag = text('agents_sqlite_authoritative') === '1', roomFlag = text('rooms_sqlite_authoritative') === '1';
  if ((!!agents?.authoritative !== agentFlag) || (!!a?.authoritative !== agentFlag) ||
      (agentFlag && (!agents?.cutoverAt || !doAgentsCutoverMarkersMatch(a, agents).match))) {
    throw new Error('This backup does not belong to the current agent store.');
  }
  if ((!!rooms?.authoritative !== roomFlag) || (!!r?.authoritative !== roomFlag) ||
      (roomFlag && (!rooms?.tookAuthorityAt || !doRoomsCutoverMarkersMatch(r, rooms)))) {
    throw new Error('This backup does not belong to the current room store.');
  }
}

function assertOfflineLayout(dataDir: string) {
  const paths = backupPaths(dataDir);
  const { folder, db } = paths;
  if (!requireLocal(folder, true)) throw new Error('No database folder was found.');
  for (const suffix of suffixes) requireLocal(db + suffix);
  requireLocal(path.join(folder, 'lattice.writer.lock'));
  requireLocal(latticeSchemaMarkerPath(dataDir));
  if (latticeSchemaTooNew(readLatticeSchemaMarker(dataDir))) throw new Error('Use a newer version of Lattice Aspect to restore this database.');
  if ([agentsCutoverTransitionPath(dataDir), optionalMigrationTransitionPath(dataDir), path.join(folder, ROOMS_CUTOVER_TRANSITION_FILE)].some(f => requireLocal(f))) {
    throw new Error('Finish the interrupted database migration before restoring a backup.');
  }
  return { ...paths, pending: path.join(folder, 'restore.pending') };
}

function swapFiles(dataDir: string, j: Journal) {
  const { db, folder } = backupPaths(dataDir);
  const work = path.join(folder, j.work);
  if (!requireLocal(work, true)) throw new Error('The original database recovery folder is missing.');
  const files = suffixes.map(suffix => ({
    live: db + suffix, saved: path.join(work, 'previous.sqlite' + suffix),
    original: j.original[suffix], incoming: suffix ? undefined : j.incoming,
  }));
  if (j.custody) {
    if (!requireLocal(path.dirname(custodyPath(dataDir)), true)) throw new Error('The custody folder is missing.');
    files.push({ live: custodyPath(dataDir), saved: path.join(work, 'previous.custody.json'), original: j.custody.original, incoming: j.custody.incoming });
  }
  return files;
}

// A second, checksummed intent survives a torn marker. It is usable only for a single
// unfinished operation in this profile. A valid journal with conflicting files still fails closed.
function pendingJournal(dataDir: string): Journal | undefined {
  const { folder, pending, profile } = assertOfflineLayout(dataDir);
  const read = (file: string) => {
    if (!requireLocal(file) || fs.statSync(file).size > 65536) return;
    try {
      const j = readMarker<Journal>(file);
      if (validJournal(j) && (!j.profile || j.profile === profile)) return j;
    } catch (error) { if (!(error instanceof SyntaxError)) throw error; }
  };
  const primary = read(pending);
  if (primary) return primary;
  let found: Journal | undefined;
  for (const name of fs.readdirSync(folder)) {
    if (!priorName.test(name)) continue;
    const dir = path.join(folder, name);
    if (!requireLocal(dir, true) || requireLocal(path.join(dir, 'restore.json')) || requireLocal(path.join(dir, 'intent'))) continue;
    const copy = read(path.join(dir, 'intent.copy'));
    if (!copy?.seal || copy.profile !== profile || copy.work !== name) continue;
    if (copy.damaged && !requireLocal(path.join(dir, 'previous.pending'))) continue;
    if (found) throw new Error('More than one interrupted restore was found. The database files were left in place.');
    found = copy;
  }
  return found;
}

function rollback(dataDir: string): void {
  const { folder, pending } = assertOfflineLayout(dataDir);
  const j = pendingJournal(dataDir);
  if (!j) throw Object.assign(new Error('The restore record is damaged. The database files were left in place.'), {
    code: 'DAMAGED_RESTORE', marker: fileDigest(pending),
  });
  const work = path.join(folder, j.work);
  const damaged = path.join(work, 'previous.pending');
  const files = swapFiles(dataDir, j);
  if (j.damaged && (!requireLocal(damaged) || fileDigest(damaged) !== j.damaged)) throw new Error('The damaged restore record changed during recovery.');
  // Check the complete set before moving anything, including after a second interruption.
  for (const f of files) {
    const prior = requireLocal(f.saved) ? fileDigest(f.saved) : undefined;
    const current = requireLocal(f.live) ? fileDigest(f.live) : undefined;
    if (prior ? prior !== f.original || (current && current !== f.incoming)
      : current !== f.original && !(!f.original && current === f.incoming)) {
      throw new Error('A database or custody file changed during recovery. No conflicting file was replaced.');
    }
  }
  for (const f of files) {
    if ((requireLocal(f.saved) || !f.original) && requireLocal(f.live)) {
      fs.renameSync(f.live, path.join(folder, j.work, randomUUID() + '.rejected'));
    }
    if (requireLocal(f.saved)) fs.renameSync(f.saved, f.live);
  }
  if (j.damaged) fs.renameSync(damaged, pending);
  else fs.unlinkSync(pending);
  const copy = path.join(work, 'intent.copy');
  if (requireLocal(copy)) fs.unlinkSync(copy);
}

export async function recoverInterruptedRestore(dataDir: string): Promise<boolean> {
  const { db, pending } = assertOfflineLayout(dataDir);
  if (!requireLocal(pending)) return false;
  const lock = await acquireOsWriterLock(db);
  try {
    if (!requireLocal(pending)) return false;
    rollback(dataDir);
    if (requireLocal(pending)) throw Object.assign(new Error('The interrupted repair was rolled back. Choose a backup again.'), {
      code: 'DAMAGED_RESTORE', marker: fileDigest(pending),
    });
    return true;
  } finally { await lock.release(); }
}

function prepareReplacement(dataDir: string, work: string, id: string, ownership: ReturnType<typeof recoveryOwnership>) {
  const { copies } = backupPaths(dataDir);
  const selected = recoveryCopies(dataDir).find(item => item.id === id);
  if (!selected) throw new Error('This backup is unavailable or belongs to another data folder.');
  const stage = path.join(work, LATTICE_STORE), next = path.join(stage, 'lattice.sqlite');
  fs.mkdirSync(stage, { mode: 0o700 });
  const previous = selected.previous ? archivedFiles(dataDir, id, next) : [];
  if (!selected.previous) {
    fs.copyFileSync(path.join(copies, selected.id), next, fs.constants.COPYFILE_EXCL);
    verifyBackup(next, selected.sha256);
  }
  let custody: ReturnType<typeof stageCustody> | undefined;
  let payloads: Set<string>;
  // Exercise the actual migration/checksum checks in a private staging folder. Never lower
  // the active schema fence, even when returning to the copy taken just before migration 7.
  const wanted = readLatticeSchemaMarker(dataDir);
  const staged = LatticeDb.open(work);
  try {
    if (staged.readOnly) throw new Error('This backup requires a newer reader.');
    checkAuthority(ownership, staged.rawDb);
    payloads = databasePayloads(staged.rawDb);
    requirePayloads(dataDir, payloads);
    if (wanted?.sqliteOnlyFeatures?.includes('revision_annotation_provenance') || wanted?.minReader === 7) {
      staged.applyOptionalMigration(7, { feature: 'revision_annotation_provenance' });
    }
    checkDatabase(staged.rawDb);
    if (ownership.agents?.authoritative) custody = stageCustody(dataDir, work, staged, previous, source => checkAuthority(ownership, source));
  } finally { staged.close(); }
  if (sidecars.some(suffix => requireLocal(next + suffix))) throw new Error('The staged database did not close cleanly.');
  return { next, custody, payloads };
}

// Only the private directory created by this call, before the journal is published.
// Never sweep recovery directories or remove unknown entries, originals or receipts.
function discardStage(folder: string, work: string) {
  if (path.dirname(work) !== folder || !priorName.test(path.basename(work)) || !requireLocal(work, true)) return;
  const remove = (file: string) => { if (requireLocal(file)) fs.unlinkSync(file); };
  const { folder: stage, db, copies } = backupPaths(work);
  if (requireLocal(stage, true)) {
    for (const suffix of suffixes) remove(db + suffix);
    remove(latticeSchemaMarkerPath(work));
    remove(optionalMigrationTransitionPath(work));
    remove(path.join(stage, 'lattice.writer.lock'));
    if (requireLocal(copies, true)) {
      for (const entry of listCopies(work)) remove(path.join(copies, entry.id));
      fs.rmdirSync(copies);
    }
    fs.rmdirSync(stage);
  }
  const ledger = custodyPath(work);
  if (requireLocal(path.dirname(ledger), true)) {
    remove(ledger);
    fs.rmdirSync(path.dirname(ledger));
  }
  remove(path.join(work, 'intent'));
  remove(path.join(work, 'intent.copy'));
  remove(path.join(work, 'previous.pending'));
  fs.rmdirSync(work);
}

/** Desktop only, before service startup. The native confirmation sees the checked stage under the same writer lock. */
export async function restoreLatticeBackup(dataDir: string, id: string, onStep?: (step: 'saved' | 'replaced') => void, confirm?: (review: RestoreReview) => Promise<boolean>, damaged?: string): Promise<boolean> {
  const { db, folder, pending } = assertOfflineLayout(dataDir);
  const lock = await acquireOsWriterLock(db);
  let unpublished: string | undefined;
  try {
    assertOfflineLayout(dataDir);
    const hasPending = requireLocal(pending);
    if (damaged !== undefined) {
      if (!confirm || !hasPending || fileDigest(pending) !== damaged || pendingJournal(dataDir)) throw new Error('The restore record changed. Restart to review it again.');
    } else if (hasPending) throw new Error('Finish the previous restore first.');
    let canUndo = false;
    if (requireLocal(db)) {
      let version = 0;
      try {
        const probe = new DatabaseSync(db, { readOnly: true });
        try { version = Number(probe.prepare('PRAGMA user_version').get()!.user_version); canUndo = true; } finally { probe.close(); }
      } catch (error) {
        // A damaged original is the reason to offer restore. Do not treat a busy or inaccessible file as corruption.
        if (![11, 26].includes(Number((error as { errcode?: number }).errcode))) throw error;
      }
      if (version > LATTICE_SCHEMA_VERSION) throw new Error('The current database requires a newer reader.');
    }
    const ownership = recoveryOwnership(dataDir);
    if (damaged) {
      canUndo = false; // The partial swap may have separated an original database and its WAL.
      // An older restore never moved custody. If both new records were damaged during a
      // custody swap, never discard the only copy of a live writer's evidence.
      for (const name of fs.readdirSync(folder)) {
        if (!priorName.test(name)) continue;
        const dir = path.join(folder, name);
        if (requireLocal(dir, true) && !requireLocal(path.join(dir, 'restore.json')) && requireLocal(path.join(dir, 'previous.custody.json'))) {
          throw new Error('An unfinished restore has separate writer records. Keep the recovery folder intact for manual recovery.');
        }
      }
    }
    const name = 'recovery-' + randomUUID(), work = path.join(folder, name);
    fs.mkdirSync(work, { mode: 0o700 });
    unpublished = work;
    const { next, custody, payloads } = prepareReplacement(dataDir, work, id, ownership);
    const record: Journal = { work: name, incoming: fileDigest(next), original: {}, custody: custody?.swap,
      profile: backupPaths(dataDir).profile, created: Date.now(), canUndo, damaged };
    for (const suffix of suffixes) if (requireLocal(db + suffix)) record.original[suffix] = fileDigest(db + suffix);
    if (confirm && !await confirm({ held: custody?.held ?? [], uncertain: custody?.uncertain ?? 0, canUndo })) return false;
    // The review dialog may have stayed open while files changed.
    if (confirm) requirePayloads(dataDir, payloads);
    const files = swapFiles(dataDir, record);
    for (const f of files) {
      if ((requireLocal(f.live) ? fileDigest(f.live) : undefined) !== f.original || requireLocal(f.saved)) throw new Error('Database or custody changed during the review. Review the copy again.');
    }
    if (!isValidActiveOsWriterLock(lock, db)) throw new Error('The database lock was lost.');
    const intent = path.join(work, 'intent');
    if (damaged) {
      const saved = path.join(work, 'previous.pending');
      if (!requireLocal(pending)) throw new Error('The damaged restore record is missing.');
      fs.copyFileSync(pending, saved, fs.constants.COPYFILE_EXCL);
      if (fileDigest(saved) !== damaged) throw new Error('The restore record changed during review.');
    } else if (requireLocal(pending)) throw new Error('A different restore is now pending.');
    record.seal = seal(record);
    const payload = JSON.stringify(record);
    fs.writeFileSync(intent, payload, { flag: 'wx', flush: true, mode: 0o600 });
    fs.writeFileSync(path.join(work, 'intent.copy'), payload, { flag: 'wx', flush: true, mode: 0o600 });
    fs.renameSync(intent, pending);
    unpublished = undefined;
    try {
      for (const f of files) if (f.original) fs.renameSync(f.live, f.saved);
      onStep?.('saved');
      fs.renameSync(next, db);
      if (custody) fs.renameSync(custodyPath(work), custodyPath(dataDir));
      onStep?.('replaced');
      if (fileDigest(db) !== record.incoming || (custody && fileDigest(custodyPath(dataDir)) !== custody.swap.incoming)) throw new Error('Replacement verification failed.');
      fs.renameSync(pending, path.join(work, 'restore.json'));
      // Already committed. A retention error must never roll back a successful restore.
      try {
        const verified = new Set<string>();
        const undo = undoEntries(dataDir).sort((a, b) => b.created - a.created || Number(b.id === name) - Number(a.id === name));
        let healthy = 0;
        for (const copy of undo) {
          if (copy.damaged) continue;
          try {
            requirePayloads(dataDir, copyPayloads(dataDir, copy), verified);
            if (++healthy > 10 && isValidActiveOsWriterLock(lock, db)) removeUndo(dataDir, copy.id, copy.revision, lock);
          } catch { /* Preserve damaged copies for explicit review. */ }
        }
      } catch { console.warn('[lattice] Could not finish pruning previous databases.'); }
      return true;
    } catch (error) {
      rollback(dataDir);
      throw error;
    }
  } finally {
    try { if (unpublished) discardStage(folder, unpublished); }
    catch { console.warn('[lattice] Could not remove all files from the unpublished restore stage.'); }
    await lock.release();
  }
}
