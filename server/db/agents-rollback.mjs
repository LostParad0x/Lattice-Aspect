// Shared by the source CLI and the compiled service. The writer lock must cover
// the whole operation. The SQLite transaction is the only authority commit point.
// Before that point restore the old fence. Afterwards publish only the marker
// already committed by SQLite. Never follow an output path supplied by a journal.
import fs from 'node:fs';
import process from 'node:process';
import path from 'node:path';
import { createHash } from 'node:crypto';

const AUTH = 'agents_sqlite_authoritative', MARKER = 'agents_sqlite:authority';
const JOURNAL = 'agents-rollback-transition.json';
const digest = bytes => createHash('sha256').update(bytes).digest('hex');
const hash = file => digest(fs.readFileSync(file));
const validDigest = value => typeof value === 'string' && /^[a-f0-9]{64}$/.test(value);
const json = file => JSON.parse(fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
const encode = value => JSON.stringify(value, null, 2) + '\n';
function requireProof(ok, detail) {
  if (!ok) throw Object.assign(new Error('Agent rollback refused. ' + detail), { code: 'CONFLICT' });
}

export function validAuthorityMarker(value) {
  return value?.version === 1 && typeof value.authoritative === 'boolean'
    && Number.isSafeInteger(value.minReaderVersion) && value.minReaderVersion >= 1
    && ['cutoverAt', 'updatedAt', 'cutoverSnapshotPath', 'snapshotManifestPath', 'snapshotManifestSha256',
      'agentsExportPath', 'agentsExportSha256'].every(key => typeof value[key] === 'string')
    && ['cutoverId', 'fencedStateSha256', 'exportedJsonSha256', 'exportedToJsonAt'].every(key =>
      value[key] === undefined || (typeof value[key] === 'string' && value[key].trim()));
}

export function rollbackJournalPath(dataDir) {
  return path.join(dataDir, 'lattice', JOURNAL);
}

function regular(file) {
  const st = fs.lstatSync(file, { throwIfNoEntry: false });
  requireProof(!st || (st.isFile() && st.nlink === 1), 'Expected an ordinary local file at ' + file);
  return Boolean(st);
}

export function checkExportDestination(dataDir, output, live, intent) {
  requireProof(live === (intent === true), 'Only explicit live rollback may replace orchestration/state.json. Use --live-rollback for that operation.');
  const target = path.resolve(output);
  regular(target);
  const root = fs.realpathSync.native(dataDir);
  const canonical = file => process.platform === 'win32' ? file.toLowerCase() : file;
  const parent = path.dirname(target);
  let ancestor = parent;
  while (!fs.existsSync(ancestor) && path.dirname(ancestor) !== ancestor) ancestor = path.dirname(ancestor);
  const actual = path.resolve(fs.realpathSync.native(ancestor), path.relative(ancestor, target));
  const store = path.join(root, 'lattice');
  requireProof(!fs.existsSync(store) || canonical(fs.realpathSync.native(store)) === canonical(store),
    'The selected SQLite directory must belong to the data folder.');
  if (live) {
    requireProof(canonical(actual) === canonical(path.join(root, 'orchestration', 'state.json')), 'The live target is outside the selected folder.');
    return;
  }
  // Diagnostics may go outside this profile. Resolve directory aliases and existing
  // short file names before checking for a different profile's live state.
  const destination = regular(target) ? fs.realpathSync.native(target) : actual;
  const directory = canonical(path.basename(path.dirname(destination)));
  requireProof(directory !== 'orchestration' && !(directory === 'lattice'
    && canonical(path.dirname(destination)) !== canonical(store)), 'Choose a diagnostic path outside all live stores.');
  const rel = canonical(path.relative(root, actual)).split(path.sep).join('/');
  requireProof(!rel.startsWith('orchestration/') && (!rel.startsWith('lattice/') ||
    rel === 'lattice/agents-export.json' || (!fs.existsSync(target) && /^lattice\/cutover-snapshots\/agents-cutover-[^/]+\/agents-export\.json$/.test(rel))),
    'Choose a separate diagnostic path outside the live stores.');
}

function inspect(dataDir, db) {
  const journal = rollbackJournalPath(dataDir);
  const dir = path.dirname(journal);
  const target = path.join(dataDir, 'orchestration', 'state.json');
  const file = path.join(dir, 'agents-sqlite-authority.json');
  const main = db.prepare("SELECT file FROM pragma_database_list WHERE name='main'").get();
  requireProof(main?.file && fs.realpathSync.native(main.file) === fs.realpathSync.native(path.join(dir, 'lattice.sqlite')),
    'The writer does not own the selected data folder.');
  requireProof(!fs.existsSync(path.join(dir, 'agents-cutover-transition.json')), 'Finish the interrupted cutover first.');
  checkExportDestination(dataDir, target, true, true);
  regular(journal);
  requireProof(regular(file), 'Missing authority marker. Restore the matching snapshot.');
  const meta = db.prepare('SELECT value FROM metadata WHERE key=?');
  const flag = meta.get(AUTH)?.value, marker = JSON.parse(meta.get(MARKER)?.value ?? 'null');
  const disk = json(file);
  requireProof(validAuthorityMarker(marker) && validAuthorityMarker(disk) && flag === (marker.authoritative ? '1' : '0'),
    'SQLite and file authority records are incomplete. Restore the matching snapshot.');
  return { journal, file, target, marker, disk };
}

function recoveryFile(journal, sha) {
  return path.join(path.dirname(journal), 'agents-rollback-' + sha + '.json');
}

export function prepareRollback(dataDir, db, backup, targetSha, write) {
  const { journal, marker, file, target } = inspect(dataDir, db);
  requireProof(!regular(journal) && marker.authoritative && validDigest(targetSha), 'Invalid or pending rollback.');
  const oldSha = backup?.backupSha256 ?? null;
  requireProof(backup ? hash(target) === oldSha && (!marker.fencedStateSha256 || marker.fencedStateSha256 === oldSha)
    : !regular(target), 'The original fence changed before rollback.');
  requireProof(!regular(recoveryFile(journal, targetSha)), 'Preserve the existing recovery copy before starting a new rollback.');
  const intent = { version: 1, recoveryCopy: true, oldSha, backup: backup ? path.basename(backup.backupPath) : null, targetSha,
    priorDb: digest(JSON.stringify(marker)), priorFile: hash(file) };
  const serialized = encode(intent);
  write(journal, serialized);
  requireProof(hash(journal) === digest(serialized), 'Failed to verify the rollback intent.');
}

/** Only the fixed, validated target may be restored. Keep both evidence and
 * the journal if a different writer changed any of the three durable records. */
export function recoverRollback(dataDir, db, write) {
  if (!regular(rollbackJournalPath(dataDir))) return undefined;
  const { journal, file, target, marker, disk } = inspect(dataDir, db);
  const intent = json(journal);
  // A Windows writer before this fix used the spelling of --out for the backup.
  const backupName = process.platform === 'win32' && typeof intent?.backup === 'string'
    ? intent.backup.replace(/^state\.json\./i, 'state.json.') : intent?.backup;
  requireProof(intent?.version === 1 && validDigest(intent.targetSha) && validDigest(intent.priorDb)
    && validDigest(intent.priorFile) && ((intent.oldSha === null && intent.backup === null)
      || (validDigest(intent.oldSha) && typeof intent.backup === 'string'
        && /^state\.json\.pre-export-[\dTZ-]+(?:-[a-f0-9]{6})?\.bak$/.test(backupName))), 'Invalid rollback journal. Restore a matching snapshot.');
  const backupPath = intent.backup && path.join(path.dirname(target), intent.backup);
  const copy = intent.recoveryCopy === true ? recoveryFile(journal, intent.targetSha) : undefined;
  const hint = ' Stop all writers, preserve the data folder and restore a complete matching snapshot.';
  const current = regular(target) ? hash(target) : null;
  let receipt;
  if (marker.authoritative) {
    requireProof(disk.authoritative && digest(JSON.stringify(marker)) === intent.priorDb && hash(file) === intent.priorFile,
      'The authority changed.' + hint);
    if (current !== intent.oldSha) {
      requireProof(current === intent.targetSha, 'The target changed outside rollback.' + (backupPath
        ? ' Stop all writers, preserve the changed file and journal, then restore the verified pre-export fence from ' + backupPath + '.'
        : hint));
      if (backupPath) {
        requireProof(regular(backupPath) && hash(backupPath) === intent.oldSha
          && (!marker.fencedStateSha256 || intent.oldSha === marker.fencedStateSha256), 'Unverified fence backup.' + hint);
        const fence = json(backupPath);
        requireProof(fence.schemaVersion > 7 && fence.agentsCutover?.authoritativeStore === 'sqlite'
          && (!marker.cutoverId || fence.agentsCutover?.cutoverId === marker.cutoverId), 'Mismatched cutover fence.' + hint);
        write(target, fs.readFileSync(backupPath));
        requireProof(hash(target) === intent.oldSha, 'Restored fence verification failed.' + hint);
      } else {
        // This cutover had no previous JSON file. Preserve the staged bytes.
        const saved = target + '.interrupted-' + intent.targetSha;
        requireProof(!regular(saved), 'Interrupted export evidence already exists.' + hint);
        fs.renameSync(target, saved);
      }
    }
  } else {
    requireProof(marker.exportedJsonSha256 === intent.targetSha && marker.agentsExportSha256 === intent.targetSha,
      'The journal disagrees with the committed export.' + hint);
    requireProof(hash(file) === intent.priorFile || JSON.stringify(disk) === JSON.stringify(marker),
      'A different authority marker is present.' + hint);
    // After COMMIT the pre-export backup is a SQLite fence. It cannot restore JSON authority.
    if (current !== intent.targetSha) {
      const recovery = copy && regular(copy) && hash(copy) === intent.targetSha ? copy : undefined;
      requireProof(false, 'The committed export changed. Stop all writers and preserve the entire folder including any later edits. '
        + (recovery ? 'To recover the committed version, move the changed state.json aside if present, copy ' + recovery + ' to ' + target + ' and restart. Review later edits separately.'
          : 'Recover the exact committed state.json (SHA-256 ' + intent.targetSha + ') and restart, or restore a complete consistent data folder.')
        + ' Do not restore the pre-export fence.');
    }
    const legacyState = json(target);
    requireProof(legacyState?.schemaVersion === 7 && Array.isArray(legacyState.managed?.sessions)
      && legacyState.latticeAgentsExport?.counts, 'Invalid committed legacy export.' + hint);
    const text = encode(marker);
    if (hash(file) !== digest(text)) write(file, text);
    requireProof(hash(file) === digest(text), 'Could not publish the committed marker.' + hint);
    receipt = { legacyState, document: legacyState.latticeAgentsExport, sha256: hash(target),
      ...(backupPath ? { backupPath, backupSha256: intent.oldSha } : {}) };
  }
  // Cleanup is idempotent. A second interruption here leaves a usable journal.
  // Once the target itself is proven, a damaged copy cannot block a valid
  // restoration. Leave unrelated bytes intact for inspection.
  if (copy && regular(copy) && hash(copy) === intent.targetSha) fs.unlinkSync(copy);
  fs.unlinkSync(journal);
  return receipt;
}

export function commitRollback(dataDir, db, exportedAt, sha256, floor, write, checkpoint) {
  const { journal, file, target, marker, disk } = inspect(dataDir, db);
  const intent = json(journal);
  requireProof(marker.authoritative && disk.authoritative && intent.version === 1 && intent.targetSha === sha256
    && hash(target) === sha256 && digest(JSON.stringify(marker)) === intent.priorDb && hash(file) === intent.priorFile,
    'The verified export or its authority changed before commit.');
  // The legacy writer may change state.json before a later build sees our
  // journal. Keep a verified copy of the exact commit until publication.
  const copy = recoveryFile(journal, sha256);
  requireProof(intent.recoveryCopy === true && !regular(copy), 'Unexpected rollback recovery record.');
  write(copy, fs.readFileSync(target));
  requireProof(regular(copy) && hash(copy) === sha256 && hash(target) === sha256, 'The rollback recovery copy failed verification.');
  checkpoint?.('recovery-copy');
  requireProof(hash(target) === sha256 && hash(copy) === sha256, 'The verified rollback bytes changed before commit.');
  const next = { ...marker, authoritative: false, updatedAt: exportedAt,
    minReaderVersion: Math.max(marker.minReaderVersion, disk.minReaderVersion, floor),
    agentsExportPath: target, agentsExportSha256: sha256, exportedToJsonAt: exportedAt, exportedJsonSha256: sha256 };
  delete next.fencedStateSha256;
  db.exec('BEGIN IMMEDIATE');
  try {
    const set = db.prepare('UPDATE metadata SET value=? WHERE key=?');
    requireProof(set.run('0', AUTH).changes === 1 && set.run(JSON.stringify(next), MARKER).changes === 1, 'Missing SQLite authority.');
    db.exec('COMMIT');
  } catch (error) {
    try { db.exec('ROLLBACK'); } catch { /* retain journal for verification */ }
    throw error;
  }
  checkpoint?.('database');
  write(file, encode(next));
  checkpoint?.('marker');
  recoverRollback(dataDir, db, write);
  checkpoint?.('complete');
}
