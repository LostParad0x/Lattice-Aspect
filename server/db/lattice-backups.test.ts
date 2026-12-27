import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { backupIfDue, backupPaths, BACKUP_INTERVAL, fileDigest, listLatticeBackups, takeLatticeBackup, verifyBackup } from './lattice-backups.js';
import { LatticeDb } from './lattice-db.js';
import { LatticePersistenceOwner } from './persistence-owner.js';
import { restoreLatticeBackup, recoverInterruptedRestore } from './lattice-recovery.js';
import { ensureAgentsSqliteCutover } from '../agents/managed/sqlite-store.js';
import { emptyRoomState, SqliteRoomStorage } from '../orchestration/rooms-storage.js';
import { emptyOrchestration } from '../orchestration/store.js';
import { LATTICE_MIGRATIONS, runLatticeMigrations } from './migrations/index.js';

const roots: string[] = [];
function scratch() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'la-copy-'));
  roots.push(dir);
  return dir;
}
afterEach(() => {
  for (const dir of roots.splice(0)) fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

function seed(dir: string) {
  const db = LatticeDb.open(dir);
  try {
    db.rawDb.exec(`
      INSERT INTO agents(id,handle,display_name,hue,persona,role_defaults_json,trust_tier,preferred_provider,status,config_version,created_at,updated_at)
        VALUES('a','reader','Reader',25,'','{}','restricted','local','paused',1,'today','today');
      INSERT INTO conversations(id,kind,title,participant_agent_ids_json,open_floor,revision,stopped_through_seq,last_seq,created_at,updated_at)
        VALUES('r','room','Harbor','["a"]',0,1,0,0,'today','today');
    `);
    const before = takeLatticeBackup(dir);
    db.rawDb.exec("UPDATE agents SET display_name='Later'; UPDATE conversations SET title='Later'");
    return before;
  } finally { db.close(); }
}

function contents(dir: string) {
  const db = LatticeDb.open(dir);
  try { return db.rawDb.prepare('SELECT display_name, title FROM agents CROSS JOIN conversations').get(); }
  finally { db.close(); }
}

describe('verified SQLite recovery', () => {
  it('captures committed WAL contents, restores both tables and retains the previous files', async () => {
    const dir = scratch(), copy = seed(dir);
    expect(contents(dir)).toMatchObject({ display_name: 'Later', title: 'Later' });
    const { db, folder } = backupPaths(dir), sha = fileDigest(db);
    await restoreLatticeBackup(dir, copy.id);
    expect(contents(dir)).toMatchObject({ display_name: 'Reader', title: 'Harbor' });
    const undo = fs.readdirSync(folder).find(name => name.startsWith('recovery-'))!;
    expect(fileDigest(path.join(folder, undo, 'previous.sqlite'))).toBe(sha);
  });

  it('only the next writer removes abandoned backup files and their sidecars, skipping unrelated and linked files', () => {
    const dir = scratch(), copy = seed(dir), { copies } = backupPaths(dir);
    const part = path.join(copies, randomUUID() + '.partial');
    const linked = path.join(copies, randomUUID() + '.partial'), keep = path.join(copies, 'other.partial');
    const db = LatticeDb.open(dir);
    try {
      for (const file of [part, part + '-journal', keep]) fs.writeFileSync(file, 'unfinished');
      fs.linkSync(keep, linked);
      LatticeDb.open(dir, { readOnly: true }).close();
      expect(() => LatticeDb.open(dir)).toThrow(/lock/i);
      expect(fs.existsSync(part)).toBe(true);
    } finally { db.close(); }
    LatticeDb.open(dir).close();
    expect(fs.existsSync(part)).toBe(false);
    expect(fs.existsSync(part + '-journal')).toBe(false);
    for (const file of [keep, linked]) expect(fs.readFileSync(file, 'utf8')).toBe('unfinished');
    expect(listLatticeBackups(dir)).toContainEqual(copy);
  });

  it('removes private stages on cancellation and refusal, keeping published undo copies', async () => {
    const dir = scratch(), copy = seed(dir), { folder, copies } = backupPaths(dir);
    const recovery = () => fs.readdirSync(folder).filter(name => name.startsWith('recovery-'));
    await restoreLatticeBackup(dir, copy.id);
    const saved = recovery();
    expect(saved).toHaveLength(1);
    expect(await restoreLatticeBackup(dir, copy.id, undefined, async () => false)).toBe(false);
    expect(recovery()).toEqual(saved);
    fs.appendFileSync(path.join(copies, copy.id), 'corrupt');
    await expect(restoreLatticeBackup(dir, copy.id)).rejects.toThrow(/checksum/);
    expect(recovery()).toEqual(saved);
    expect(fs.existsSync(path.join(folder, saved[0]!, 'previous.sqlite'))).toBe(true);
  });

  it('keeps separate rotation windows, skips an early copy and replaces a damaged newest backup', () => {
    const dir = scratch();
    LatticeDb.open(dir).close();
    expect(listLatticeBackups(dir)).toEqual([]);
    const now = Date.now();
    expect(backupIfDue(dir, now)).toBe(true);
    expect(backupIfDue(dir, now + BACKUP_INTERVAL - 1)).toBe(false);
    const { copies } = backupPaths(dir);
    const bad = path.join(copies, listLatticeBackups(dir)[0]!.id);
    fs.appendFileSync(bad, 'damage');
    expect(backupIfDue(dir, now + 1)).toBe(true);
    for (let n = 1; n <= 6; n++) {
      expect(backupIfDue(dir, now + 1 + n * BACKUP_INTERVAL)).toBe(true);
      takeLatticeBackup(dir, 7, now + n);
    }
    const kept = listLatticeBackups(dir).filter(b => path.join(copies, b.id) !== bad);
    expect(kept.filter(b => b.migration)).toHaveLength(3);
    expect(kept.filter(b => !b.migration)).toHaveLength(5);
    for (const entry of kept) verifyBackup(path.join(copies, entry.id), entry.sha256);
  });

  it('takes a copy at each upgrade boundary and refuses DDL if verification cannot run', () => {
    const dir = scratch(), { folder, db, copies } = backupPaths(dir);
    fs.mkdirSync(folder);
    const start = new DatabaseSync(db);
    runLatticeMigrations(start, { migrations: LATTICE_MIGRATIONS.slice(0, 1) });
    start.close();
    fs.writeFileSync(copies, 'blocked');
    expect(() => LatticeDb.open(dir)).toThrow(/unsafe/i);
    const read = new DatabaseSync(db, { readOnly: true });
    expect(read.prepare('PRAGMA user_version').get()!.user_version).toBe(1);
    read.close();
    fs.unlinkSync(copies);
    const current = LatticeDb.open(dir);
    try {
      const backups = listLatticeBackups(dir);
      expect(backups.map(b => b.migration).sort()).toEqual([2, 3, 4]);
      for (const b of backups) {
        const prior = new DatabaseSync(path.join(copies, b.id), { readOnly: true });
        expect(prior.prepare('PRAGMA user_version').get()!.user_version).toBe(b.migration! - 1);
        prior.close();
      }
    } finally { current.close(); }
  });

  it('backs up optional DDL once and can restore across the resulting reader fence', async () => {
    const dir = scratch(), db = LatticeDb.open(dir);
    try {
      for (let i = 0; i < 2; i++) db.applyOptionalMigration(7, { feature: 'revision_annotation_provenance' });
      expect(listLatticeBackups(dir).map(b => b.migration)).toEqual([7]);
    } finally { db.close(); }
    await restoreLatticeBackup(dir, listLatticeBackups(dir)[0]!.id);
    const reopened = LatticeDb.open(dir);
    try { expect(reopened.rawDb.prepare('PRAGMA user_version').get()!.user_version).toBe(7); }
    finally { reopened.close(); }
  });

  it('refuses a live owner, foreign profiles, unlisted paths, changed authority and corrupt copies', async () => {
    const dir = scratch(), copy = seed(dir), { copies, db, folder } = backupPaths(dir);
    const owner = await LatticePersistenceOwner.open(dir);
    try { await expect(restoreLatticeBackup(dir, copy.id)).rejects.toThrow(/lock|writer/i); }
    finally { await owner.close(); }
    const original = fileDigest(db);
    await expect(restoreLatticeBackup(dir, '../lattice.sqlite')).rejects.toThrow(/unavailable/);
    const foreign = scratch();
    LatticeDb.open(foreign).close();
    fs.mkdirSync(backupPaths(foreign).copies);
    fs.copyFileSync(path.join(copies, copy.id), path.join(backupPaths(foreign).copies, copy.id));
    await expect(restoreLatticeBackup(foreign, copy.id)).rejects.toThrow(/unavailable/);
    fs.writeFileSync(path.join(folder, 'agents-sqlite-authority.json'), JSON.stringify({ authoritative: true, cutoverAt: 'later' }));
    await expect(restoreLatticeBackup(dir, copy.id)).rejects.toThrow(/agent store/);
    // Exercise the damaged copy independently of the invalid ownership marker above.
    fs.unlinkSync(path.join(folder, 'agents-sqlite-authority.json'));
    fs.appendFileSync(path.join(copies, copy.id), 'changed');
    await expect(restoreLatticeBackup(dir, copy.id)).rejects.toThrow(/checksum/);
    expect(fileDigest(db)).toBe(original);
  });

  it('requires the same agent and room files as normal startup before accepting a restore', async () => {
    const dir = scratch(), state = emptyOrchestration();
    const agents = path.join(dir, 'orchestration', 'state.json'), rooms = path.join(dir, 'rooms', 'rooms.json');
    fs.mkdirSync(path.dirname(agents));
    fs.writeFileSync(agents, JSON.stringify(state));
    const owner = LatticeDb.open(dir);
    try { expect(ensureAgentsSqliteCutover(dir, owner, state).marker?.authoritative).toBe(true); }
    finally { owner.close(); }
    fs.mkdirSync(path.dirname(rooms), { recursive: true });
    fs.writeFileSync(rooms, JSON.stringify(emptyRoomState()));
    expect(new SqliteRoomStorage({ dataDir: dir }).load().unavailable).toBeUndefined();
    const copy = takeLatticeBackup(dir);
    const { db, folder } = backupPaths(dir);
    const later = new DatabaseSync(db);
    later.exec("INSERT INTO metadata(key, value) VALUES ('after_backup', 'changed')");
    later.close();
    const original = fileDigest(db);
    for (const file of [agents, rooms]) {
      const bytes = fs.readFileSync(file);
      fs.unlinkSync(file);
      await expect(restoreLatticeBackup(dir, copy.id)).rejects.toThrow(/state.json|rooms.json/);
      fs.writeFileSync(file, Buffer.concat([bytes, Buffer.from(' ')]));
      await expect(restoreLatticeBackup(dir, copy.id)).rejects.toThrow(/state.json|rooms.json/);
      expect(fileDigest(db)).toBe(original);
      expect(fs.existsSync(path.join(folder, 'restore.pending'))).toBe(false);
      fs.writeFileSync(file, bytes);
    }
    await restoreLatticeBackup(dir, copy.id);
    const reopened = LatticeDb.open(dir);
    try { expect(reopened.rawDb.prepare("SELECT 1 FROM metadata WHERE key='after_backup'").get()).toBeUndefined(); }
    finally { reopened.close(); }
    expect(new SqliteRoomStorage({ dataDir: dir }).load().unavailable).toBeUndefined();
  });

  it('restores a damaged database and rolls interrupted swaps back without mixing sidecars', async () => {
    const dir = scratch(), copy = seed(dir), { db } = backupPaths(dir);
    fs.writeFileSync(db, 'unreadable original');
    for (const stop of ['saved', 'replaced']) {
      await expect(restoreLatticeBackup(dir, copy.id, step => { if (step === stop) throw Error('interrupted'); })).rejects.toThrow('interrupted');
      expect(fs.readFileSync(db, 'utf8')).toBe('unreadable original');
      expect(await recoverInterruptedRestore(dir)).toBe(false);
    }
    await restoreLatticeBackup(dir, copy.id);
    expect(contents(dir)).toMatchObject({ display_name: 'Reader', title: 'Harbor' });
  });

  it.each([false, true])('recovers a process exit between swap and acknowledgement (damaged primary %s)', async damage => {
    const dir = scratch(), copy = seed(dir);
    const script = `
      import { restoreLatticeBackup } from ${JSON.stringify(pathToFileURL(path.resolve(__dirname, 'lattice-recovery.ts')).href)};
      await restoreLatticeBackup(${JSON.stringify(dir)}, ${JSON.stringify(copy.id)}, step => { if (step === 'replaced') process.exit(72); });
    `;
    const child = spawnSync(process.execPath, ['--import', 'tsx', '--input-type=module', '-e', script], { encoding: 'utf8', windowsHide: true, timeout: 15_000 });
    expect(child.status, child.stderr).toBe(72);
    if (damage) {
      const pending = path.join(backupPaths(dir).folder, 'restore.pending');
      const intent = JSON.parse(fs.readFileSync(pending, 'utf8'));
      fs.writeFileSync(pending, JSON.stringify({ ...intent, original: {} }));
    }
    expect(() => LatticeDb.open(dir)).toThrow(/interrupted restore/i);
    expect(await recoverInterruptedRestore(dir)).toBe(true);
    expect(await recoverInterruptedRestore(dir)).toBe(false);
    expect(contents(dir)).toMatchObject({ display_name: 'Later', title: 'Later' });
  }, 25_000);

  it.each(['{', '{"work":"../../elsewhere"}'])('keeps a damaged record until a verified replacement is confirmed (%s)', async raw => {
    const dir = scratch(), entry = seed(dir), { folder, db } = backupPaths(dir);
    const pending = path.join(folder, 'restore.pending'), original = fileDigest(db);
    fs.writeFileSync(pending, raw);
    const marker = fileDigest(pending);
    await expect(recoverInterruptedRestore(dir)).rejects.toMatchObject({ code: 'DAMAGED_RESTORE', marker });
    await expect(restoreLatticeBackup(dir, entry.id)).rejects.toThrow(/previous restore/);
    await expect(restoreLatticeBackup(dir, entry.id, undefined, undefined, marker)).rejects.toThrow(/review/);
    expect(await restoreLatticeBackup(dir, entry.id, undefined, async review => {
      expect(review.canUndo).toBe(false);
      return false;
    }, marker)).toBe(false);
    expect(fileDigest(pending)).toBe(marker);
    expect(fileDigest(db)).toBe(original);
    expect(() => LatticeDb.open(dir)).toThrow(/interrupted restore/i);
    await expect(restoreLatticeBackup(dir, entry.id, step => { if (step === 'replaced') throw Error('interrupted'); }, async () => true, marker)).rejects.toThrow('interrupted');
    expect(fileDigest(pending)).toBe(marker);
    expect(fileDigest(db)).toBe(original);
    expect(await restoreLatticeBackup(dir, entry.id, undefined, async () => true, marker)).toBe(true);
    expect(fs.existsSync(pending)).toBe(false);
    expect(fs.readdirSync(folder).some(name => name.startsWith('recovery-') && fs.existsSync(path.join(folder, name, 'previous.pending'))
      && fileDigest(path.join(folder, name, 'previous.pending')) === marker)).toBe(true);
    expect(contents(dir)).toMatchObject({ display_name: 'Reader', title: 'Harbor' });
  });

  it('rejects a changed record during damaged-record review and never bypasses a valid conflicting journal', async () => {
    const dir = scratch(), entry = seed(dir), { folder, db } = backupPaths(dir);
    const pending = path.join(folder, 'restore.pending'), original = fileDigest(db);
    fs.writeFileSync(pending, '{');
    const work = 'recovery-' + randomUUID();
    fs.mkdirSync(path.join(folder, work));
    await expect(restoreLatticeBackup(dir, entry.id, undefined, async () => {
      fs.writeFileSync(pending, JSON.stringify({ work, original: { '': 'b'.repeat(64) }, incoming: entry.sha256 }));
      return true;
    }, fileDigest(pending))).rejects.toThrow(/changed/);
    await expect(recoverInterruptedRestore(dir)).rejects.toThrow(/conflicting/);
    await expect(restoreLatticeBackup(dir, entry.id, undefined, async () => true, fileDigest(pending))).rejects.toThrow(/review/);
    expect(fileDigest(db)).toBe(original);
  });

  it('refuses linked copies and a newer live schema without changing their contents', async () => {
    const dir = scratch(), entry = seed(dir), { copies, db } = backupPaths(dir);
    const second = path.join(dir, 'other-file');
    fs.linkSync(path.join(copies, entry.id), second);
    expect(listLatticeBackups(dir)).toEqual([]);
    await expect(restoreLatticeBackup(dir, entry.id)).rejects.toThrow(/unavailable/);
    fs.unlinkSync(second);
    const newer = new DatabaseSync(db);
    newer.exec('PRAGMA user_version = 999');
    newer.close();
    const sha = fileDigest(db);
    await expect(restoreLatticeBackup(dir, entry.id)).rejects.toThrow(/newer/);
    expect(fileDigest(db)).toBe(sha);
  });

  it('runs the scheduled check in a worker on a writable owner and stops on close', async () => {
    const dir = scratch(), owner = await LatticePersistenceOwner.open(dir);
    try {
      await vi.waitFor(() => expect(listLatticeBackups(dir)).toHaveLength(1), { timeout: 15_000, interval: 150 });
    } finally { await owner.close(); }
  }, 25_000);
});
