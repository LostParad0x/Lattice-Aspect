import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { legacyReplicaCommandId, STORE_SCHEMA_VERSION } from '../database.js';
import { ProjectStore, type ProjectStoreOptions } from '../project-store.js';
import { ProjectQueues } from '../queues.js';
import { ReplicaRows } from '../replica-rows.js';
import { blobFile, CollabStoreError, projectPaths } from '../paths.js';
import { LOCAL_CALLER, type BlobCall } from '../blobs.js';
import { databaseAtVersion } from './schema-fixtures.js';

/**
 * Store fix pass 2 (package 1C, second review of 2026-11-22): one block per item the review listed. Each test failed
 * against the sources before this pass (run once against them; see docs/collab/progress/1C.md, "Fix pass 2").
 * No test here starts a process.
 */

const PID = `sp_${'56'.repeat(16)}`;
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const enc = (s: string) => new TextEncoder().encode(s);
const bytes = (n: number, seed = 1) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (i * 31 + seed * 7) & 0xff; return b; };
const CHUNK = 64 * 1024;
const file = bytes(3 * CHUNK + 1234, 9);
const hash = sha(file);
const chunkOf = (data: Uint8Array, i: number) => data.subarray(i * CHUNK, Math.min(data.length, (i + 1) * CHUNK));
const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms));

let root: string;
let open: ProjectStore[] = [];
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-fix2-')); open = []; });
afterEach(() => { for (const s of open) s.close(); fs.rmSync(root, { recursive: true, force: true }); });

async function store(o: ProjectStoreOptions = {}): Promise<ProjectStore> {
  const s = await ProjectStore.open(root, PID, { ...o, blobs: { minFreeBytes: 0, ...o.blobs } });
  open.push(s);
  return s;
}
function close(s: ProjectStore): void { s.close(); open = open.filter((x) => x !== s); }
const paths = () => projectPaths(root, PID);
const staging = () => fs.readdirSync(paths().staging);
// this device's own calls (fix pass 3 requires every blob call to say whom it serves)
const L = { local: LOCAL_CALLER } as const;
async function receiveAll(s: ProjectStore, id: string, data = file, who: BlobCall = L): Promise<void> {
  for (let i = 0; i * CHUNK < data.length; i++) await s.blobs.receiveChunk(id, i, chunkOf(data, i), who);
}
const count = (s: ProjectStore, sql: string) => Number((s.database.db.prepare(sql).get() as { n: number }).n);

describe('1. the replica\'s rows and the queues\' rows are kept apart', () => {
  it('pruning, a host\'s id, loading and clearing on one side never reach the other side\'s rows', async () => {
    const s = await store();
    s.replica.replaceCopy({ snapshot: '{}', carried: '[]', cursor: 'c0' });
    s.replica.appendItems(['a', 'b'], 'c2');
    s.replica.putCommand({ key: 'dev/k1', kind: 'x', state: 'pending', attempts: 0, detail: null, createdAt: 1, body: '{"k":1}' });
    s.queues.enqueue({ id: 'own1', kind: 'k', body: enc('q') });
    // an id the host chose that the replica's numbering also produced in schema 1
    expect(s.queues.receive({ id: 'c3', seq: 1, source: 'host', body: enc('e') })).toBe(true);
    const [claimed] = s.queues.claimInbox({ leaseMs: 1000, limit: 10 });
    s.queues.settleInbox(claimed!.id, claimed!.lease, 'applied');
    s.queues.pruneInbox(100);
    // before: the prune deleted both replica items, and this append failed with a raw UNIQUE constraint on inbox.id
    s.replica.appendItems(['c'], 'c3');
    expect(s.replica.load().items).toEqual(['a', 'b', 'c']);
    expect(s.replica.load().commands).toEqual(['{"k":1}']);
    // before: the queues' outbox listed the replica's command, and the replica's load listed the queues' command
    expect(s.queues.outbox().map((i) => i.id)).toEqual(['own1']);
    expect(s.status().pendingOutbox).toBe(2);
    // before: clear deleted the whole outbox, the queues' rows included
    s.replica.clear();
    expect(s.queues.outboxItem('own1')).not.toBeNull();
    expect(s.replica.load()).toMatchObject({ items: [], commands: [] });
  });

  it('a database made by schema 1 migrates its replica rows across, and one newer than this build opens read-only', async () => {
    const s = await store();
    close(s);
    // a schema 1 file, holding what a schema 1 replica and the queues wrote into the shared tables (fix pass 3 builds it
    // from the migrations themselves: schema 3 rebuilt the transfers table, so dropping columns no longer gets back to 1)
    const raw = databaseAtVersion(paths().db, PID, 1);
    const inbox = raw.prepare('INSERT INTO inbox (id, seq, source, body, state, attempts, received_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 1, 1)');
    inbox.run('c1', 1, 'replica-copy', Buffer.from('a'), 'applied');
    inbox.run('c2', 2, 'replica-copy', Buffer.from('b'), 'applied');
    inbox.run('h1', 7, 'host', Buffer.from('event'), 'pending');
    raw.prepare("INSERT INTO meta (key, value) VALUES ('replica.items', '2')").run();
    const outbox = raw.prepare('INSERT INTO outbox (id, command_key, kind, body, state, attempts, next_at, detail, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 0, 0, NULL, ?, ?)');
    outbox.run(legacyReplicaCommandId('dev/k1'), 'dev/k1', 'x', Buffer.from('{"k":1}'), 'sent', 5, 5);
    outbox.run('own1', 'ck-own', 'k', Buffer.from('q'), 'pending', 6, 6);
    raw.close();

    const again = await store();
    expect(again.database.schemaVersion).toBe(STORE_SCHEMA_VERSION);
    expect(again.replica.load()).toMatchObject({ items: ['a', 'b'], commands: ['{"k":1}'] });
    expect(again.queues.outbox().map((i) => i.id)).toEqual(['own1']);
    expect(again.queues.inboxItem('h1')).not.toBeNull();
    expect(again.queues.inboxItem('c1')).toBeNull();
    expect(again.database.meta('replica.items')).toBeUndefined();
    expect(again.status().pendingOutbox).toBe(2);
    again.replica.appendItems(['c'], 'c3');
    expect(again.replica.load().items).toEqual(['a', 'b', 'c']);
    close(again);

    const newer = new DatabaseSync(paths().db);
    newer.exec(`PRAGMA user_version = ${STORE_SCHEMA_VERSION + 1}`);
    newer.close();
    const ro = await store();
    expect(ro.readOnly).toBe(true);
    expect(ro.replica.load().items).toEqual(['a', 'b', 'c']);
    expect(() => ro.replica.appendItems(['d'], 'c4')).toThrow(expect.objectContaining({ code: 'read-only' }));
  });
});

describe('2. what a peer can make the store hash', () => {
  async function counted(o: ProjectStoreOptions = {}) {
    const box = { hashes: 0 };
    const opts: ProjectStoreOptions = { ...o, faults: { hashing: async () => { box.hashes += 1; } } };
    const first = await store(opts);
    await first.blobs.put(file, { length: file.length, hash }, L);
    close(first);
    // a fresh open has nothing verified yet, as after a restart
    const s = await store(opts);
    box.hashes = 0;
    return { s, box };
  }

  it('checks the number of transfers at once before hashing anything', async () => {
    const { s, box } = await counted({ blobs: { maxTransfers: 1 } });
    await s.blobs.beginTransfer({ id: 'busy', hash: sha(bytes(10, 3)), length: 10, chunkSize: CHUNK }, L);
    const tries = await Promise.allSettled(Array.from({ length: 10 }, () => s.blobs.beginTransfer({ id: 'same', hash, length: file.length, chunkSize: CHUNK }, L)));
    for (const t of tries) expect(t).toMatchObject({ status: 'rejected', reason: { code: 'too-many-transfers' } });
    // before: ten full hashes, then ten refusals
    expect(box.hashes).toBe(0);
  });

  it('shares one hash among concurrent callers asking about the same content', async () => {
    const { s, box } = await counted();
    const answers = await Promise.all(Array.from({ length: 10 }, (_, i) => s.blobs.beginTransfer({ id: `k${i}`, hash, length: file.length, chunkSize: CHUNK }, L)));
    for (const a of answers) expect(a.state).toBe('committed');
    expect(box.hashes).toBe(1);
  });

  it('records the hash a write computed, so the first check after a put or a finished transfer costs nothing', async () => {
    const box = { hashes: 0 };
    const s = await store({ faults: { hashing: async () => { box.hashes += 1; } } });
    await s.blobs.put(file, { length: file.length, hash }, L);
    expect(await s.blobs.status(hash, L)).toBe('available');
    expect(box.hashes).toBe(0);
    const other = bytes(2 * CHUNK + 5, 4);
    await s.blobs.beginTransfer({ id: 'o', hash: sha(other), length: other.length, chunkSize: CHUNK }, L);
    await receiveAll(s, 'o', other);
    await s.blobs.finishTransfer('o', L);
    const afterFinish = box.hashes;
    expect(await s.blobs.status(sha(other), L)).toBe('available');
    expect(box.hashes).toBe(afterFinish);
  });

  it('bounds the hashing one caller can start per window, with a coded refusal', async () => {
    let t = 1_000_000;
    const now = () => t;
    const a = bytes(file.length, 21), b = bytes(file.length, 22), c = bytes(file.length, 23);
    const first = await store({ now });
    for (const x of [a, b, c]) await first.blobs.put(x, { length: x.length, hash: sha(x) }, L);
    close(first);
    const s = await store({ now, blobs: { hashBytesPerWindow: file.length + 10, hashWindowMs: 60_000 } });
    expect(await s.blobs.status(sha(a), { caller: 'peer-1' })).toBe('available');
    await expect(s.blobs.status(sha(b), { caller: 'peer-1' })).rejects.toMatchObject({ code: 'hash-budget' });
    await expect(s.blobs.beginTransfer({ id: 'x1', hash: sha(c), length: c.length, chunkSize: CHUNK }, { caller: 'peer-1' })).rejects.toMatchObject({ code: 'hash-budget' });
    // another caller has its own window; content already checked costs nobody anything
    expect(await s.blobs.status(sha(b), { caller: 'peer-2' })).toBe('available');
    expect(await s.blobs.status(sha(a), { caller: 'peer-1' })).toBe('available');
    t += 60_000;
    expect((await s.blobs.beginTransfer({ id: 'x1', hash: sha(c), length: c.length, chunkSize: CHUNK }, { caller: 'peer-1' })).state).toBe('committed');
  });
});

describe('3. finished transfer rows cannot be minted to evict others', () => {
  it('content already here makes no row, finished rows are bounded per caller, and a forgotten one is answered from the blob', async () => {
    const s = await store({ blobs: { finishedTransfersKept: 2 } });
    await s.blobs.put(file, { length: file.length, hash }, L);
    const other = bytes(2 * CHUNK + 7, 5);
    const otherManifest = { hash: sha(other), length: other.length, chunkSize: CHUNK };
    await s.blobs.beginTransfer({ id: 'a1', ...otherManifest }, { caller: 'A' });
    await receiveAll(s, 'a1', other, { caller: 'A' });
    expect((await s.blobs.finishTransfer('a1', { caller: 'A' })).state).toBe('committed');
    // B names content that is here, again and again: no rows
    for (let i = 0; i < 20; i++) expect((await s.blobs.beginTransfer({ id: `b${i}`, hash, length: file.length, chunkSize: CHUNK }, { caller: 'B' })).state).toBe('committed');
    expect(s.blobs.transferCounts()).toMatchObject({ committed: 1, cancelled: 0 });
    // B begins and cancels: only B's own rows are pushed out
    for (let i = 0; i < 5; i++) {
      const x = bytes(10, 100 + i);
      await s.blobs.beginTransfer({ id: `c${i}`, hash: sha(x), length: 10, chunkSize: CHUNK }, { caller: 'B' });
      s.blobs.cancelTransfer(`c${i}`, { caller: 'B' });
    }
    expect((await s.blobs.transferStatus('a1', { caller: 'A' })).state).toBe('committed');
    expect(s.blobs.transferCounts()).toMatchObject({ committed: 1, cancelled: 2 });
    // B cannot take over, see or cancel A's id: since fix pass 3 B's 'a1' is B's own transfer, which never meets A's
    await expect(s.blobs.transferStatus('a1', { caller: 'B' })).rejects.toMatchObject({ code: 'unknown-transfer' });
    expect(() => s.blobs.cancelTransfer('a1', { caller: 'B' })).toThrow(expect.objectContaining({ code: 'unknown-transfer' }));
    expect((await s.blobs.beginTransfer({ id: 'a1', ...otherManifest }, { caller: 'B' })).state).toBe('committed');
    expect((await s.blobs.transferStatus('a1', { caller: 'A' })).state).toBe('committed');
    // A's own churn forgets a1; its sender, giving the manifest, is answered from the blob rather than unknown-transfer
    for (let i = 0; i < 2; i++) {
      const x = bytes(10, 200 + i);
      await s.blobs.beginTransfer({ id: `a-c${i}`, hash: sha(x), length: 10, chunkSize: CHUNK }, { caller: 'A' });
      s.blobs.cancelTransfer(`a-c${i}`, { caller: 'A' });
    }
    await expect(s.blobs.transferStatus('a1', { caller: 'A' })).rejects.toMatchObject({ code: 'unknown-transfer' });
    expect(await s.blobs.transferStatus('a1', { caller: 'A', manifest: otherManifest })).toMatchObject({ state: 'committed', missing: [], chunkCount: 3 });
    expect((await s.blobs.transferStatus('b3', { caller: 'B', manifest: { hash, length: file.length, chunkSize: CHUNK } })).state).toBe('committed');
    fs.rmSync(blobFile(paths(), sha(other)));
    await expect(s.blobs.transferStatus('a1', { caller: 'A', manifest: otherManifest })).rejects.toMatchObject({ code: 'unknown-transfer' });
  });
});

describe('4. a re-receipt of content whose file is gone counts against the quota once', () => {
  it('is accepted where put of the same content is', async () => {
    const s = await store({ blobs: { quotaBytes: Math.floor(file.length * 1.5) } });
    await s.blobs.put(file, { length: file.length, hash }, L);
    fs.rmSync(blobFile(paths(), hash));
    // before: refused quota, counting the row's length and the transfer's
    expect((await s.blobs.beginTransfer({ id: 'again', hash, length: file.length, chunkSize: CHUNK }, L)).state).toBe('receiving');
    expect(s.blobs.usedBytes()).toBe(file.length);
    await receiveAll(s, 'again');
    expect((await s.blobs.finishTransfer('again', L)).state).toBe('committed');
  });
});

describe('5. the replica\'s size limits', () => {
  it('caps the items\' total bytes with a coded refusal, and counts a document in bytes, not characters', async () => {
    const s = await store({ replica: { itemBytes: 3000, docBytes: 100 } });
    s.replica.appendItems(['x'.repeat(1500)], 'c1');
    expect(() => s.replica.appendItems(['y'.repeat(1600)], 'c2')).toThrow(expect.objectContaining({ code: 'inbox-full' }));
    expect(s.replica.load().items).toHaveLength(1);
    // 60 characters of a two-byte letter are 120 bytes
    expect(() => s.replica.saveMeta('é'.repeat(60), null)).toThrow(expect.objectContaining({ code: 'too-large' }));
    s.replica.saveMeta('e'.repeat(60), null);
    expect(s.replica.meta()).toBe('e'.repeat(60));
  });
});

describe('6. malformed values never surface a raw SQLite error', () => {
  const BAD: unknown[] = [undefined, null, NaN, -1, 1.5, Infinity, '', 'bogus', 'x'.repeat(5000), {}, [], true, 10n ** 30n, Symbol('s')];
  type Calls = Record<string, () => unknown[]>;

  function sweep(target: object, calls: Calls): string[] {
    const escaped: string[] = [];
    const call = (name: string, args: unknown[], label: string) => {
      try { (target as Record<string, (...a: unknown[]) => unknown>)[name]!(...args); } catch (error) {
        if (!(error instanceof CollabStoreError) || typeof error.code !== 'string') escaped.push(`${name}(${label}): ${(error as Error)?.message ?? String(error)}`);
      }
    };
    for (const [name, valid] of Object.entries(calls)) {
      const base = valid();
      for (let i = 0; i < Math.max(1, base.length); i++) {
        for (const bad of BAD) {
          const args = valid(); args[i] = bad; call(name, args, `arg ${i} = ${typeof bad}`);
          const arg = base[i];
          if (arg && typeof arg === 'object' && !Array.isArray(arg) && !(arg instanceof Uint8Array)) {
            for (const key of Object.keys(arg)) { const a2 = valid(); (a2[i] as Record<string, unknown>)[key] = bad; call(name, a2, `arg ${i}.${key} = ${typeof bad}`); }
          }
        }
      }
    }
    return escaped;
  }

  it('the replica rows: every public method', async () => {
    const s = await store();
    const calls: Calls = {
      load: () => [], meta: () => [], hasSnapshot: () => [], pendingCommandCount: () => [], clear: () => [],
      saveMeta: () => ['{}', 'c'],
      replaceCopy: () => [{ snapshot: '{}', carried: '[]', cursor: 'c' }],
      appendItems: () => [['i'], 'c'],
      putCommand: () => [{ key: 'k', kind: 'x', state: 'pending', attempts: 0, detail: null, createdAt: 1, body: '{}' }],
      deleteCommand: () => ['k'],
    };
    const privateOnes = new Set(['constructor', 'doc', 'put', 'checkRow', 'db', 'legacy']);
    const methods = Object.getOwnPropertyNames(ReplicaRows.prototype).filter((n) => !privateOnes.has(n));
    expect(methods.sort()).toEqual(Object.keys(calls).sort());
    expect(sweep(s.replica, calls)).toEqual([]);
  });

  it('the queues: every public method', async () => {
    const s = await store();
    const calls: Calls = {
      enqueue: () => [{ id: 'i1', commandKey: 'ck1', kind: 'k', body: enc('b') }],
      outboxItem: () => ['i1'], outbox: () => [10, ['pending']], claimOutbox: () => [{ leaseMs: 1000, limit: 5 }],
      markSent: () => ['i1', 'lease'], release: () => ['i1', 'lease', 'd'], requeueSent: () => [], markAccepted: () => ['i1', 1],
      markRejected: () => ['i1', 'd'], dropOutbox: () => ['i1'], pendingOutboxCount: () => [],
      receive: () => [{ id: 'r1', seq: 1, source: 'h', body: enc('b') }], claimInbox: () => [{ leaseMs: 1000, limit: 5 }],
      settleInbox: () => ['r1', 'lease', 'applied', 'd'], discardInbox: () => ['r1'], inboxItem: () => ['r1'], pruneInbox: () => [0],
      acknowledgeStandby: () => ['dev', 1, 2], forgetStandby: () => ['dev'], standbyRanges: () => ['dev'], replicatedThrough: () => ['dev'],
      standbysHolding: () => [1], durability: () => ['i1'],
    };
    const privateOnes = new Set(['constructor', 'db', 'now', 'checkBody', 'requireOutbox', 'leased']);
    const methods = Object.getOwnPropertyNames(ProjectQueues.prototype).filter((n) => !privateOnes.has(n));
    expect(methods.sort()).toEqual(Object.keys(calls).sort());
    expect(sweep(s.queues, calls)).toEqual([]);
  });

  it('putCommand refuses a bad state, attempt count or creation time with bad-value', async () => {
    const s = await store();
    const row = { key: 'k', kind: 'x', state: 'pending' as const, attempts: 0, detail: null, createdAt: 1, body: '{}' };
    for (const bad of [{ state: 'bogus' }, { attempts: -1 }, { attempts: 1.5 }, { createdAt: 'yesterday' }, { createdAt: NaN }]) {
      expect(() => s.replica.putCommand({ ...row, ...bad } as never)).toThrow(expect.objectContaining({ code: 'bad-value' }));
    }
    expect(s.replica.load().commands).toEqual([]);
  });
});

describe('7. a collection during "already have it" cannot undo the answer', () => {
  it('content checked by a finishing transfer is not deleted under it', async () => {
    let armed = 0;
    let release!: () => void;
    let paused!: () => void;
    const inHash = new Promise<void>((r) => { paused = r; });
    const gate = new Promise<void>((r) => { release = r; });
    const s = await store({ faults: { hashing: async () => { if (armed > 0 && --armed === 0) { paused(); await gate; } } } });
    await s.blobs.beginTransfer({ id: 'g', hash, length: file.length, chunkSize: CHUNK }, L);
    await receiveAll(s, 'g');
    // the content arrives by another path meanwhile, referenced by nothing, and its check is made stale
    await s.blobs.put(file, { length: file.length, hash }, L);
    const later = new Date(Date.now() + 5000);
    fs.utimesSync(blobFile(paths(), hash), later, later);
    // the first hash is the received file's, the second the committed file's ("already have it")
    armed = 2;
    const finishing = s.blobs.finishTransfer('g', L);
    await inHash;
    expect(s.blobs.collectGarbage({ graceMs: 0 }).deleted).toBe(0);
    release();
    expect((await finishing).state).toBe('committed');
    expect(await s.blobs.status(hash, { deep: true, local: LOCAL_CALLER })).toBe('available');
  });
});

describe('8. applied inbox rows are bounded by the store itself', () => {
  it('keeps at most inboxAppliedKept applied rows with no call to pruneInbox', async () => {
    const s = await store({ queues: { inboxAppliedKept: 3 } });
    for (let i = 1; i <= 10; i++) {
      s.queues.receive({ id: `e${i}`, seq: i, source: 'host', body: enc(String(i)) });
      const [c] = s.queues.claimInbox({ leaseMs: 1000, limit: 1 });
      s.queues.settleInbox(c!.id, c!.lease, 'applied');
    }
    expect(count(s, "SELECT COUNT(*) AS n FROM inbox WHERE state = 'applied'")).toBe(3);
    expect(s.queues.inboxItem('e10')).not.toBeNull();
    expect(s.queues.inboxItem('e1')).toBeNull();
  });
});

describe('9. a chunk write that never returns does not hold a transfer in finishing', () => {
  it('the finish gives up after its deadline, the transfer is receiving again, and a cancel works', { timeout: 10_000 }, async () => {
    let hold = false;
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    const s = await store({ blobs: { chunkWriteMs: 50 }, faults: { write: async () => { if (hold) { hold = false; await gate; } } } });
    try {
      await s.blobs.beginTransfer({ id: 'h', hash, length: file.length, chunkSize: CHUNK }, L);
      await receiveAll(s, 'h');
      hold = true;
      const rewrite = s.blobs.receiveChunk('h', 1, bytes(CHUNK, 77), L);
      const finishing = s.blobs.finishTransfer('h', L);
      // before: the finish waited for the write for ever (here: still waiting after two seconds)
      const outcome = await Promise.race([finishing.then(() => 'finished', (e: { code?: string }) => e.code), sleep(2000).then(() => 'still waiting')]);
      expect(outcome).toBe('write-timeout');
      expect((await s.blobs.transferStatus('h', L)).state).toBe('receiving');
      expect(s.blobs.cancelTransfer('h', L).state).toBe('cancelled');
      release();
      await expect(rewrite).rejects.toMatchObject({ code: 'transfer-state' });
      expect(staging()).toEqual([]);
    } finally { release(); }
  });
});
