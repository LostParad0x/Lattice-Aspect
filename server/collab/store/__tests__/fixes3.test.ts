import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { engineLaunch } from '../../supervisor.js';
import { LOCAL_CALLER, type BlobCall } from '../blobs.js';
import { legacyReplicaCommandId, STORE_SCHEMA_VERSION } from '../database.js';
import { blobFile, CollabStoreError, projectPaths } from '../paths.js';
import { ProjectStore, type ProjectStoreOptions } from '../project-store.js';
import { databaseAtVersion } from './schema-fixtures.js';

/**
 * Store fix pass 3 (package 1C, third review of 2026-11-22): one block per item the review listed. Each test failed
 * against the sources before this pass (run once against them; see docs/collab/progress/1C.md, "Fix pass 3").
 *
 * Processes: one test starts one child (the second-process lock test). Cap for this file: 1 process; that test has a
 * 15 s limit, the child ends itself after 15 s whatever happens, and afterEach kills it by pid if it is still there.
 */

const PID = `sp_${'78'.repeat(16)}`;
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const bytes = (n: number, seed = 1) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (i * 31 + seed * 7) & 0xff; return b; };
const CHUNK = 64 * 1024;
const file = bytes(3 * CHUNK + 999, 31);
const hash = sha(file);
const manifest = { hash, length: file.length, chunkSize: CHUNK };
const chunkOf = (data: Uint8Array, i: number) => data.subarray(i * CHUNK, Math.min(data.length, (i + 1) * CHUNK));
const L = { local: LOCAL_CALLER } as const;
const A = { caller: 'peer-A' } as const;
const B = { caller: 'peer-B' } as const;

let root: string;
let open: ProjectStore[] = [];
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-fix3-')); open = []; });
afterEach(() => { for (const s of open) s.close(); fs.rmSync(root, { recursive: true, force: true }); });

async function store(o: ProjectStoreOptions = {}): Promise<ProjectStore> {
  const s = await ProjectStore.open(root, PID, { ...o, blobs: { minFreeBytes: 0, ...o.blobs } });
  open.push(s);
  return s;
}
function close(s: ProjectStore): void { s.close(); open = open.filter((x) => x !== s); }
const paths = () => projectPaths(root, PID);
const staging = () => fs.readdirSync(paths().staging);
async function receiveAll(s: ProjectStore, id: string, who: BlobCall, data = file): Promise<void> {
  for (let i = 0; i * CHUNK < data.length; i++) await s.blobs.receiveChunk(id, i, chunkOf(data, i), who);
}
/** A store whose content `file` is committed, opened again so nothing is verified yet (as after a restart). */
async function freshWithFile(o: ProjectStoreOptions = {}): Promise<ProjectStore> {
  const first = await store(o);
  await first.blobs.put(file, { length: file.length, hash }, L);
  close(first);
  return store(o);
}

describe('1. content already here can be given a reference', () => {
  it('beginTransfer with a ref records it on the already-here path', async () => {
    const s = await store();
    await s.blobs.put(file, { length: file.length, hash }, L);
    // before: committed with no row and no reference; finishing then threw unknown-transfer and refs stayed empty
    const begun = await s.blobs.beginTransfer({ id: 'x1', ...manifest }, { ...A, ref: 'artifact:1' });
    expect(begun).toMatchObject({ state: 'committed', missing: [], refRecorded: true });
    expect(s.blobs.refs(hash)).toEqual(['artifact:1']);
  });

  it('finishTransfer of an id with no row takes the manifest and records the ref', async () => {
    const s = await store();
    await s.blobs.put(file, { length: file.length, hash }, L);
    expect((await s.blobs.beginTransfer({ id: 'x2', ...manifest }, A)).state).toBe('committed');
    await expect(s.blobs.finishTransfer('x2', { ...A, ref: 'artifact:2' })).rejects.toMatchObject({ code: 'unknown-transfer' });
    expect(await s.blobs.finishTransfer('x2', { ...A, ref: 'artifact:2', manifest })).toMatchObject({ state: 'committed', refRecorded: true });
    expect(s.blobs.refs(hash)).toEqual(['artifact:2']);
    // a manifest naming content that is not here is still unknown-transfer, and records nothing
    const absent = sha(bytes(10, 5));
    await expect(s.blobs.finishTransfer('x3', { ...A, ref: 'artifact:3', manifest: { hash: absent, length: 10, chunkSize: CHUNK } })).rejects.toMatchObject({ code: 'unknown-transfer' });
    expect(s.blobs.hashesFor('artifact:3')).toEqual([]);
  });

  it('the pin covers the check and the reference: a collection during the check deletes nothing', async () => {
    let t = 1_000_000;
    let armed = false;
    let release!: () => void;
    let paused!: () => void;
    const inHash = new Promise<void>((r) => { paused = r; });
    const gate = new Promise<void>((r) => { release = r; });
    const s = await freshWithFile({ now: () => t, faults: { hashing: async () => { if (armed) { armed = false; paused(); await gate; } } } });
    // older than any grace, referenced by nothing
    t += 60 * 60_000;
    armed = true;
    const begun = s.blobs.beginTransfer({ id: 'p1', ...manifest }, { ...A, ref: 'artifact:p' });
    await inHash;
    expect(s.blobs.collectGarbage({ graceMs: 0 }).deleted).toBe(0);
    release();
    expect((await begun).refRecorded).toBe(true);
    // referenced now, so a collection after the answer cannot take it either
    expect(s.blobs.collectGarbage({ graceMs: 0 }).deleted).toBe(0);
    expect(await s.blobs.status(hash, { ...L, deep: true })).toBe('available');
  });
});

describe('2. one sender cannot reach another sender\'s transfer', () => {
  it('a chunk or a finish from another caller is unknown-transfer, and the owner\'s transfer is untouched', async () => {
    const s = await store();
    await s.blobs.beginTransfer({ id: 'a1', ...manifest }, A);
    await s.blobs.receiveChunk('a1', 0, chunkOf(file, 0), A);
    // before: B wrote a wrong chunk into A's transfer, and B's finish failed A's transfer and deleted what A had sent
    await expect(s.blobs.receiveChunk('a1', 1, bytes(CHUNK, 99), B)).rejects.toMatchObject({ code: 'unknown-transfer' });
    await expect(s.blobs.finishTransfer('a1', { ...B, ref: 'artifact:b' })).rejects.toMatchObject({ code: 'unknown-transfer' });
    expect(() => s.blobs.cancelTransfer('a1', B)).toThrow(expect.objectContaining({ code: 'unknown-transfer' }));
    expect(await s.blobs.transferStatus('a1', A)).toMatchObject({ state: 'receiving', verifiedChunks: 1, missing: [1, 2, 3] });
    await receiveAll(s, 'a1', A);
    expect(await s.blobs.finishTransfer('a1', { ...A, ref: 'artifact:a' })).toMatchObject({ state: 'committed', refRecorded: true });
    expect(s.blobs.refs(hash)).toEqual(['artifact:a']);
  });

  it('two callers may use the same id without meeting', async () => {
    const s = await store();
    const other = bytes(2 * CHUNK + 3, 32);
    await s.blobs.beginTransfer({ id: 'same', ...manifest }, A);
    await s.blobs.beginTransfer({ id: 'same', hash: sha(other), length: other.length, chunkSize: CHUNK }, B);
    await receiveAll(s, 'same', A);
    await receiveAll(s, 'same', B, other);
    expect((await s.blobs.finishTransfer('same', A)).hash).toBe(hash);
    expect((await s.blobs.finishTransfer('same', B)).hash).toBe(sha(other));
    expect(await s.blobs.status(hash, { ...L, deep: true })).toBe('available');
    expect(await s.blobs.status(sha(other), { ...L, deep: true })).toBe('available');
  });
});

describe('3. transferStatus answers only the caller, and from the blob only once its bytes are known good', () => {
  it('a never-existing id with a manifest whose content is wrong on disk is unknown-transfer', async () => {
    const s = await freshWithFile();
    // same length, other bytes: before, the answer was committed on length alone
    fs.writeFileSync(blobFile(paths(), hash), bytes(file.length, 77));
    await expect(s.blobs.transferStatus('never', { ...B, manifest })).rejects.toMatchObject({ code: 'unknown-transfer' });
    fs.writeFileSync(blobFile(paths(), hash), file);
    expect(await s.blobs.transferStatus('never', { ...B, manifest })).toMatchObject({ state: 'committed' });
  });

  it('another caller\'s row is not shown, and the check is counted against the asker\'s budget', async () => {
    const s = await freshWithFile({ blobs: { hashBytesPerWindow: file.length - 1 } });
    const other = bytes(CHUNK, 33);
    await s.blobs.beginTransfer({ id: 'mine', hash: sha(other), length: other.length, chunkSize: CHUNK }, A);
    // before: any caller, or none, was shown A's row
    await expect(s.blobs.transferStatus('mine', B)).rejects.toMatchObject({ code: 'unknown-transfer' });
    await expect(s.blobs.transferStatus('x', { ...B, manifest })).rejects.toMatchObject({ code: 'hash-budget' });
  });
});

describe('4. a migration never locks a project out', () => {
  it('schema 1 databases of every legal shape migrate: duplicate and missing sequences, every state, loose types', async () => {
    close(await store());
    const raw = databaseAtVersion(paths().db, PID, 1);
    const inbox = raw.prepare('INSERT INTO inbox (id, seq, source, body, state, attempts, received_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 1, 1)');
    // two items share sequence 3 (legal in schema 1: inbox.seq was never unique), 4 to 6 are missing, one body is text
    inbox.run('c1', 1, 'replica-copy', Buffer.from('one'), 'applied');
    inbox.run('c3a', 3, 'replica-copy', Buffer.from('three-a'), 'pending');
    inbox.run('c3b', 3, 'replica-copy', 'three-b', 'failed');
    inbox.run('c7', 7, 'replica-copy', Buffer.from('seven'), 'applied');
    inbox.run('c2', 2, 'replica-copy', Buffer.from('two'), 'applied');
    inbox.run('h1', 3, 'host', Buffer.from('event'), 'pending');
    const outbox = raw.prepare('INSERT INTO outbox (id, command_key, kind, body, state, attempts, next_at, detail, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, 0, ?, ?, ?)');
    const states = ['pending', 'sent', 'accepted', 'rejected'];
    states.forEach((st, i) => outbox.run(legacyReplicaCommandId(`dev/k${i}`), `dev/k${i}`, 'x', Buffer.from(`{"k":${i}}`), st, [0, -3, 'many', 2.5][i]!, i === 3 ? 'refused' : null, [10, 'later', 30, 40][i]!, 50));
    outbox.run('own1', 'ck-own', 'k', Buffer.from('q'), 'pending', 0, null, 60, 60);
    raw.close();
    // before: the copied sequence collided (UNIQUE on replica_items.n) and every open failed with a raw ERR_SQLITE_ERROR
    const s = await store();
    expect(s.database.schemaVersion).toBe(STORE_SCHEMA_VERSION);
    expect(s.readOnly).toBe(false);
    expect(s.replica.load().items).toEqual(['one', 'two', 'three-a', 'three-b', 'seven']);
    expect(s.replica.load().commands.sort()).toEqual(['{"k":0}', '{"k":1}', '{"k":2}', '{"k":3}']);
    expect(s.queues.outbox().map((i) => i.id)).toEqual(['own1']);
    expect(s.queues.inboxItem('h1')).not.toBeNull();
    s.replica.appendItems(['eight'], 'c8');
    expect(s.replica.load().items.at(-1)).toBe('eight');
  });

  it('an empty schema 1 database and a schema 2 database with a transfer under way both migrate; the transfer resumes', async () => {
    close(await store());
    databaseAtVersion(paths().db, PID, 1).close();
    const empty = await store();
    expect(empty.database.schemaVersion).toBe(STORE_SCHEMA_VERSION);
    expect(empty.replica.load().items).toEqual([]);
    close(empty);

    const raw = databaseAtVersion(paths().db, PID, 2);
    const temp = 'tx-' + 'ab'.repeat(16) + '.part';
    fs.mkdirSync(paths().staging, { recursive: true });
    const f = fs.openSync(path.join(paths().staging, temp), 'w');
    fs.writeSync(f, chunkOf(file, 0), 0, CHUNK, 0);
    fs.closeSync(f);
    // its last chunk is recent: since fix pass 4 a transfer idle past transferIdleMs expires when the store opens
    raw.prepare(`INSERT INTO transfers (id, hash, length, chunk_size, chunk_count, chunk_digest, temp_name, state, created_at, updated_at, caller) VALUES ('t1', ?, ?, ?, 4, NULL, ?, 'receiving', ?, ?, 'peer-A')`).run(hash, file.length, CHUNK, temp, Date.now(), Date.now());
    raw.prepare(`INSERT INTO transfer_chunks (transfer_id, idx, chunk_hash) VALUES ('t1', 0, ?)`).run(sha(chunkOf(file, 0)));
    raw.close();
    const s = await store();
    expect(s.database.schemaVersion).toBe(STORE_SCHEMA_VERSION);
    expect(await s.blobs.transferStatus('t1', A)).toMatchObject({ state: 'receiving', verifiedChunks: 1, missing: [1, 2, 3] });
    for (const i of [1, 2, 3]) await s.blobs.receiveChunk('t1', i, chunkOf(file, i), A);
    expect((await s.blobs.finishTransfer('t1', A)).state).toBe('committed');
  });

  it('a migration that cannot proceed opens read-only with a coded reason, on this open and every later one', async () => {
    close(await store());
    const raw = databaseAtVersion(paths().db, PID, 1);
    // not a shape schema 1 could hold: migration 2 cannot move the replica's rows without the inbox
    raw.exec('DROP TABLE inbox');
    raw.close();
    for (let i = 0; i < 2; i++) {
      // before: a raw ERR_SQLITE_ERROR from every open, for good
      const s = await store();
      expect(s.readOnly).toBe(true);
      expect(s.database.readOnlyReason).toBe('migration-failed');
      expect(s.database.schemaVersion).toBe(1);
      expect(s.status()).toMatchObject({ readOnly: true, schemaVersion: 1 });
      expect(() => s.queues.enqueue({ id: 'i1', kind: 'k', body: new Uint8Array([1]) })).toThrow(expect.objectContaining({ code: 'read-only' }));
      await expect(s.blobs.put(file, { length: file.length, hash }, L)).rejects.toMatchObject({ code: 'read-only' });
      close(s);
    }
  });

  it('a file SQLite cannot read is refused with a code, not a raw error', async () => {
    close(await store());
    for (const suffix of ['', '-wal', '-shm']) fs.rmSync(`${paths().db}${suffix}`, { force: true });
    fs.writeFileSync(paths().db, 'this is not a database, it only sits where one would be '.repeat(100));
    const refused = await ProjectStore.open(root, PID).catch((e: unknown) => e);
    expect(refused).toBeInstanceOf(CollabStoreError);
    expect((refused as CollabStoreError).code).toBe('store-failed');
  });
});

describe('5. one store per project per process, and one process per project folder', () => {
  it('a second open shares the store and runs no crash recovery against an upload in progress', async () => {
    let hold = false;
    let release!: () => void;
    let held!: () => void;
    const holding = new Promise<void>((r) => { held = r; });
    const gate = new Promise<void>((r) => { release = r; });
    const s1 = await store({ faults: { write: async () => { if (hold) { hold = false; held(); await gate; } } } });
    hold = true;
    const putting = s1.blobs.put(file, { length: file.length, hash }, { ...L, ref: 'artifact:up' });
    await holding;
    expect(staging().filter((n) => n.startsWith('put-'))).toHaveLength(1);
    // before: this open ran reconcile, which discarded the staged row and deleted the upload's file under it
    const s2 = await store();
    expect(s2.reconciled).toBe(s1.reconciled);
    // each handle has its own view (fix pass 4) of the one blob store: the pin s1's upload holds shows through s2
    expect(s2.blobs.memory().pins).toBe(1);
    expect(ProjectStore.handles(root, PID)).toBe(2);
    expect(staging().filter((n) => n.startsWith('put-'))).toHaveLength(1);
    release();
    expect(await putting).toEqual({ hash, written: true });
    expect(s2.blobs.refs(hash)).toEqual(['artifact:up']);
    // each handle releases once; the store stays open for the other
    close(s1);
    s1.close();
    expect(ProjectStore.handles(root, PID)).toBe(1);
    expect(await s2.blobs.status(hash, L)).toBe('available');
    close(s2);
    expect(ProjectStore.handles(root, PID)).toBe(0);
    // the last release closed the database and let the lock go; the closed handle itself refuses (fix pass 4)
    expect(fs.existsSync(path.join(paths().dir, 'store.lock.json'))).toBe(false);
    expect(() => s2.database.isClosed).toThrow(expect.objectContaining({ code: 'unknown-store' }));
  });

  it('opens at the same time share one store, opened and recovered once', async () => {
    const all = await Promise.all([store(), store(), store()]);
    expect(new Set(all.map((s) => s.database.paths)).size).toBe(1);
    expect(new Set(all.map((s) => s.reconciled)).size).toBe(1);
    expect(ProjectStore.handles(root, PID)).toBe(3);
  });

  it('a stale identity left by a dead process does not stop an open, and a connection holding the lock does', async () => {
    close(await store());
    fs.writeFileSync(path.join(paths().dir, 'store.lock.json'), JSON.stringify({ pid: 999_999, startedAt: 1, host: 'gone', token: 'old' }));
    const s = await store();
    expect(JSON.parse(fs.readFileSync(path.join(paths().dir, 'store.lock.json'), 'utf8'))).toMatchObject({ pid: process.pid });
    close(s);
    expect(fs.existsSync(path.join(paths().dir, 'store.lock.json'))).toBe(false);
    // a holder this process does not know of (as another process would be): the operating system's lock refuses the open
    const foreign = new DatabaseSync(path.join(paths().dir, 'store.lock'));
    try {
      foreign.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS holder (id INTEGER PRIMARY KEY, body TEXT NOT NULL); INSERT OR REPLACE INTO holder (id, body) VALUES (1, 'foreign'); COMMIT;");
      await expect(ProjectStore.open(root, PID)).rejects.toMatchObject({ code: 'store-busy' });
    } finally { foreign.close(); }
    close(await store());
  });

  describe('a second process', () => {
    let child: ChildProcess | undefined;
    // ended by pid and waited for (at most 3 s), so the folder is free before the outer clean-up removes it
    afterEach(async () => {
      const c = child;
      child = undefined;
      if (!c?.pid || c.exitCode !== null || c.signalCode !== null) return;
      const gone = new Promise<void>((resolve) => c.once('exit', () => resolve()));
      try { process.kill(c.pid); } catch { return; }
      await Promise.race([gone, new Promise<void>((resolve) => setTimeout(resolve, 3000))]);
    });

    it('is refused store-busy while it holds the folder, and its lock goes with it when it is killed', async () => {
      close(await store());
      const entry = fileURLToPath(new URL('./lock-child.ts', import.meta.url));
      const launch = engineLaunch({ entry, entryArgs: [root, PID] });
      const proc = spawn(launch.command, launch.args, { cwd: launch.cwd, env: launch.env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
      child = proc;
      let err = '';
      proc.stderr!.on('data', (d: Buffer) => { err += d.toString(); });
      const exited = new Promise<void>((resolve) => proc.once('exit', () => resolve()));
      const childPid = await new Promise<number>((resolve, reject) => {
        const timer = setTimeout(() => reject(new Error(`the child did not open the store in time: ${err.slice(-500)}`)), 10_000);
        let out = '';
        proc.stdout!.on('data', (d: Buffer) => { out += d.toString(); const m = /held (\d+)/.exec(out); if (m) { clearTimeout(timer); resolve(Number(m[1])); } });
        proc.once('exit', () => { clearTimeout(timer); reject(new Error(`the child exited early: ${err.slice(-500)}`)); });
      });
      // before: a second process opened the folder and ran crash recovery against the first one's work
      const refused = await ProjectStore.open(root, PID).catch((e: unknown) => e);
      expect(refused).toMatchObject({ code: 'store-busy' });
      expect((refused as Error).message).toContain(`process ${childPid}`);
      proc.kill('SIGKILL');
      await Promise.race([exited, new Promise((_, reject) => setTimeout(() => reject(new Error('the child did not exit after the kill')), 5000))]);
      // the identity file still names the dead child; the operating system released its lock, so the open goes ahead
      const s = await store();
      expect(s.readOnly).toBe(false);
      expect(JSON.parse(fs.readFileSync(path.join(paths().dir, 'store.lock.json'), 'utf8'))).toMatchObject({ pid: process.pid });
    }, 15_000);
  });
});

describe('6. the blob store\'s in-memory maps are bounded', () => {
  it('replacing and collecting content leaves nothing behind', async () => {
    const s = await store();
    for (let i = 0; i < 40; i++) { const b = bytes(100, 200 + i); await s.blobs.put(b, { length: b.length, hash: sha(b) }, L); }
    expect(s.blobs.collectGarbage({ graceMs: -1 }).deleted).toBe(40);
    // before: a generation entry stayed for every blob ever replaced or collected (and this count did not exist)
    expect(s.blobs.memory()).toEqual({ verified: 0, inflight: 0, pins: 0, budgets: 0, writing: 0 });
  });

  it('the callers tracked within one window are bounded, and all callers together have a ceiling', async () => {
    let t = 5_000_000;
    const s = await freshWithFile({ now: () => t, blobs: { hashCallersKept: 8, hashBytesPerWindowTotal: 20 * file.length } });
    for (let i = 0; i < 20; i++) expect(await s.blobs.status(hash, { caller: `peer-${i}`, deep: true })).toBe('available');
    // before: one entry for every caller within the window
    expect(s.blobs.memory().budgets).toBe(8);
    // before: each caller had its own 4 GiB and no overall ceiling
    await expect(s.blobs.status(hash, { caller: 'peer-new', deep: true })).rejects.toMatchObject({ code: 'hash-budget' });
    t += 10 * 60_000;
    expect(await s.blobs.status(hash, { caller: 'peer-new', deep: true })).toBe('available');
  });
});

describe('7. the blob store never surfaces a raw error, and a peer path cannot skip its budget', () => {
  it('a Windows file error inside a shared hash reaches every waiting caller as a coded error', async () => {
    let fail = true;
    const s = await freshWithFile({ faults: { hashing: async () => { if (fail) { fail = false; await new Promise((r) => setTimeout(r, 20)); throw Object.assign(new Error('EBUSY: resource busy or locked'), { code: 'EBUSY' }); } } } });
    const answers = await Promise.allSettled([s.blobs.status(hash, A), s.blobs.status(hash, B), s.blobs.availablePath(hash, A)]);
    for (const a of answers) {
      expect(a.status).toBe('rejected');
      const reason = (a as PromiseRejectedResult).reason;
      expect(reason).toBeInstanceOf(CollabStoreError);
      expect(reason.code).toBe('store-failed');
    }
  });

  it('a closed store answers with codes', async () => {
    const s = await store();
    await s.blobs.put(file, { length: file.length, hash }, L);
    close(s);
    await expect(s.blobs.status(hash, L)).rejects.toMatchObject({ code: 'unknown-store' });
    await expect(s.blobs.transferStatus('x', L)).rejects.toMatchObject({ code: 'unknown-store' });
    expect(() => s.blobs.counts()).toThrow(expect.objectContaining({ code: 'unknown-store' }));
  });

  it('every method a peer can reach requires a caller or local, and availablePath counts against the caller\'s budget', async () => {
    const s = await freshWithFile({ blobs: { hashBytesPerWindow: file.length - 1 } });
    const none = {} as BlobCall;
    await expect(s.blobs.status(hash, none)).rejects.toMatchObject({ code: 'bad-id' });
    await expect(s.blobs.availablePath(hash, none)).rejects.toMatchObject({ code: 'bad-id' });
    await expect(s.blobs.put(file, { length: file.length, hash }, none)).rejects.toMatchObject({ code: 'bad-id' });
    await expect(s.blobs.beginTransfer({ id: 'n', ...manifest }, none)).rejects.toMatchObject({ code: 'bad-id' });
    await expect(s.blobs.receiveChunk('n', 0, chunkOf(file, 0), none)).rejects.toMatchObject({ code: 'bad-id' });
    await expect(s.blobs.finishTransfer('n', none)).rejects.toMatchObject({ code: 'bad-id' });
    expect(() => s.blobs.cancelTransfer('n', none)).toThrow(expect.objectContaining({ code: 'bad-id' }));
    await expect(s.blobs.transferStatus('n', none)).rejects.toMatchObject({ code: 'bad-id' });
    // before: availablePath with no caller hashed for free; with one, the budget applies
    await expect(s.blobs.availablePath(hash, A)).rejects.toMatchObject({ code: 'hash-budget' });
    expect(await s.blobs.availablePath(hash, L)).toBe(blobFile(paths(), hash));
  });
});
