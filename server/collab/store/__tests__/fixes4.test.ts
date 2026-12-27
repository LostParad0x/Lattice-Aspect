import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOCAL_CALLER, type BlobCall } from '../blobs.js';
import { STORE_SCHEMA_VERSION } from '../database.js';
import { projectPaths } from '../paths.js';
import { ProjectStore, type ProjectStoreOptions } from '../project-store.js';
import { databaseAtVersion } from './schema-fixtures.js';

/**
 * Store fix pass 4 (package 1C, fourth review of 2026-11-22): one block per item the review listed. Each test was run
 * once against the sources before this pass (see docs/collab/progress/1C.md, "Fix pass 4").
 *
 * Processes: none.
 */

const PID = `sp_${'4c'.repeat(16)}`;
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const bytes = (n: number, seed = 1) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (i * 29 + seed * 11) & 0xff; return b; };
const CHUNK = 64 * 1024;
const file = bytes(3 * CHUNK + 501, 41);
const hash = sha(file);
const chunkOf = (data: Uint8Array, i: number) => data.subarray(i * CHUNK, Math.min(data.length, (i + 1) * CHUNK));
const L = { local: LOCAL_CALLER } as const;
const A = { caller: 'peer-A' } as const;
const B = { caller: 'peer-B' } as const;
const C = { caller: 'peer-C' } as const;
/** A distinct piece of content per id, so transfers never meet on one blob. */
const manifestFor = (id: string, seed: number) => { const d = bytes(2 * CHUNK + seed, seed); return { id, hash: sha(d), length: d.length, chunkSize: CHUNK, data: d }; };
const begin = (s: ProjectStore, id: string, seed: number, who: BlobCall) => { const { data: _data, ...m } = manifestFor(id, seed); return s.blobs.beginTransfer(m, who); };

let root: string;
let open: ProjectStore[] = [];
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-fix4-')); open = []; });
afterEach(() => { for (const s of open) s.close(); fs.rmSync(root, { recursive: true, force: true }); });

async function store(o: ProjectStoreOptions = {}): Promise<ProjectStore> {
  const s = await ProjectStore.open(root, PID, { ...o, blobs: { minFreeBytes: 0, ...o.blobs } });
  open.push(s);
  return s;
}
function close(s: ProjectStore): void { s.close(); open = open.filter((x) => x !== s); }
const paths = () => projectPaths(root, PID);
const staging = () => { try { return fs.readdirSync(paths().staging); } catch { return []; } };

describe('1. abandoned transfers cannot block receiving for good', () => {
  it('the cap is per caller: one caller\'s four stalled transfers do not refuse another caller', async () => {
    const s = await store();
    for (let i = 0; i < 4; i++) await begin(s, `a${i}`, i, A);
    // before: peer B was refused too-many-transfers because the four counted every caller together
    expect((await begin(s, 'b0', 10, B)).state).toBe('receiving');
    await expect(begin(s, 'a4', 4, A)).rejects.toMatchObject({ code: 'too-many-transfers' });
  });

  it('an overall cap still bounds all callers together', async () => {
    const s = await store({ blobs: { maxTransfers: 2, maxTransfersTotal: 3 } });
    await begin(s, 'a0', 0, A);
    await begin(s, 'a1', 1, A);
    await begin(s, 'b0', 2, B);
    await expect(begin(s, 'c0', 3, C)).rejects.toMatchObject({ code: 'too-many-transfers' });
  });

  it('the engine can end any caller\'s transfer, and a peer cannot', async () => {
    const s = await store();
    await begin(s, 'a0', 0, A);
    expect(staging()).toHaveLength(1);
    // a peer naming an owner is refused, and so is the old boolean
    expect(() => s.blobs.cancelTransfer('a0', { ...B, owner: 'peer-A' } as never)).toThrow(expect.objectContaining({ code: 'bad-id' }));
    expect(() => s.blobs.cancelTransfer('a0', { local: true, owner: 'peer-A' } as never)).toThrow(expect.objectContaining({ code: 'bad-id' }));
    // before: the engine's local cancel found only its own rows and answered unknown-transfer
    expect(s.blobs.cancelTransfer('a0', { ...L, owner: 'peer-A' })).toMatchObject({ state: 'cancelled' });
    expect(staging()).toHaveLength(0);
    expect(await s.blobs.transferStatus('a0', A)).toMatchObject({ state: 'cancelled' });
  });

  it('a stalled transfer expires on the engine\'s call: its bytes go, the row says expired for a bounded time, and the sender can begin again', async () => {
    let t = 10_000_000;
    const s = await store({ now: () => t });
    const m = manifestFor('a0', 0);
    await begin(s, 'a0', 0, A);
    await s.blobs.receiveChunk('a0', 0, chunkOf(m.data, 0), A);
    for (let i = 1; i < 4; i++) await begin(s, `a${i}`, i, A);
    t += 10 * 60_000;
    // a chunk now keeps a1 alive past the next call
    await s.blobs.receiveChunk('a1', 0, chunkOf(manifestFor('a1', 1).data, 0), A);
    t += 25 * 60_000;
    expect(s.blobs.expireTransfers(30 * 60_000)).toEqual({ expired: 3, forgotten: 0 });
    expect(staging()).toHaveLength(1);
    expect(await s.blobs.transferStatus('a0', A)).toMatchObject({ state: 'expired', error: 'expired', missing: [] });
    expect(await s.blobs.transferStatus('a1', A)).toMatchObject({ state: 'receiving', verifiedChunks: 1 });
    await expect(s.blobs.receiveChunk('a0', 1, chunkOf(m.data, 1), A)).rejects.toMatchObject({ code: 'transfer-state' });
    // the sender begins the same id again, from the first chunk
    expect(await begin(s, 'a0', 0, A)).toMatchObject({ state: 'receiving', verifiedChunks: 0 });
    // past the time an expired row is kept, it is forgotten
    t += 25 * 60 * 60_000;
    expect(s.blobs.expireTransfers()).toMatchObject({ forgotten: 2 });
    await expect(s.blobs.transferStatus('a2', A)).rejects.toMatchObject({ code: 'unknown-transfer' });
    expect(s.blobs.transferCounts()).toMatchObject({ receiving: 0, expired: 2 });
  });

  it('stalled transfers expire when the store opens, so a restart clears them; the exact sequence the review proved', async () => {
    let t = 20_000_000;
    const first = await store({ now: () => t });
    for (let i = 0; i < 4; i++) await begin(first, `a${i}`, i, A);
    close(first);
    t += 31 * 60_000;
    const s = await store({ now: () => t });
    // before: after close and reopen B was still refused and four rows were still receiving
    expect(s.reconciled).toMatchObject({ transfersExpired: 4 });
    expect(s.blobs.transferCounts()).toMatchObject({ receiving: 0, expired: 4 });
    expect(staging()).toHaveLength(0);
    expect((await begin(s, 'b0', 10, B)).state).toBe('receiving');
    expect((await begin(s, 'a0', 0, A)).state).toBe('receiving');
  });

  it('schema 1 transfers (caller \'\') are this device\'s to end: cancelled locally, expired at open, and they never block a peer', async () => {
    close(await store());
    const raw = databaseAtVersion(paths().db, PID, 1);
    const now = Date.now();
    const put = raw.prepare(`INSERT INTO transfers (id, hash, length, chunk_size, chunk_count, chunk_digest, temp_name, state, created_at, updated_at) VALUES (?, ?, ?, ?, 3, NULL, ?, 'receiving', ?, ?)`);
    for (let i = 0; i < 4; i++) { const m = manifestFor(`old${i}`, i); put.run(m.id, m.hash, m.length, CHUNK, `tx-${String(i).repeat(32)}.part`, now, i < 2 ? now : 1); }
    raw.close();
    const s = await store();
    expect(s.database.schemaVersion).toBe(STORE_SCHEMA_VERSION);
    // the two with an ancient last chunk expired at open; the two recent ones remain, owned by caller ''
    expect(s.reconciled).toMatchObject({ transfersExpired: 2 });
    expect((await begin(s, 'b0', 10, B)).state).toBe('receiving');
    expect(s.blobs.cancelTransfer('old0', L)).toMatchObject({ state: 'cancelled' });
    expect(s.blobs.transferCounts()).toMatchObject({ receiving: 2, cancelled: 1, expired: 2 });
  });
});

describe('2. a closed handle refuses every call, whatever handles remain', () => {
  it('after a.close() with b open, a\'s calls are refused unknown-store and b\'s work', async () => {
    const a = await store();
    const b = await store();
    close(a);
    // before: a.blobs.put still wrote through the shared store
    await expect(a.blobs.put(file, { length: file.length, hash }, L)).rejects.toMatchObject({ code: 'unknown-store' });
    await expect(a.blobs.status(hash, L)).rejects.toMatchObject({ code: 'unknown-store' });
    expect(() => a.blobs.counts()).toThrow(expect.objectContaining({ code: 'unknown-store' }));
    expect(() => a.queues.enqueue({ id: 'i1', kind: 'k', body: new Uint8Array([1]) })).toThrow(expect.objectContaining({ code: 'unknown-store' }));
    expect(() => a.keyValue.get('binding.x')).toThrow(expect.objectContaining({ code: 'unknown-store' }));
    expect(() => a.log.eventCount).toThrow(expect.objectContaining({ code: 'unknown-store' }));
    expect(() => a.status()).toThrow(expect.objectContaining({ code: 'unknown-store' }));
    expect(a.closed).toBe(true);
    expect(await b.blobs.put(file, { length: file.length, hash }, L)).toEqual({ hash, written: true });
    expect(b.blobs.counts().blobs).toBe(1);
  });
});

describe('3. removing a project goes through the store', () => {
  it('destroy refuses while a handle is open, then removes the folder', async () => {
    const s = await store();
    await s.blobs.put(file, { length: file.length, hash }, L);
    const other = await store();
    close(s);
    // before: there was no destroy; a caller deleting the folder here would delete files under the live database
    await expect(ProjectStore.destroy(root, PID)).rejects.toMatchObject({ code: 'store-open' });
    expect(fs.existsSync(paths().db)).toBe(true);
    close(other);
    expect(await ProjectStore.destroy(root, PID)).toEqual({ existed: true, left: [] });
    expect(fs.existsSync(paths().dir)).toBe(false);
    expect(await ProjectStore.destroy(root, PID)).toEqual({ existed: false, left: [] });
    // a fresh open after a destroy starts an empty project
    const again = await store();
    expect(again.blobs.counts().blobs).toBe(0);
  });

  it('destroy never empties another folder through a junction in the project\'s place (fifth review, item 1)', async () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-outside-'));
    try {
      fs.writeFileSync(path.join(outside, 'keep.txt'), 'kept');
      fs.mkdirSync(path.dirname(paths().dir), { recursive: true });
      fs.symlinkSync(outside, paths().dir, 'junction');
      // before: destroy answered { existed: true, left: [] } and keep.txt was gone from the outside folder
      await expect(ProjectStore.destroy(root, PID)).rejects.toMatchObject({ code: 'store-busy' });
      expect(fs.readFileSync(path.join(outside, 'keep.txt'), 'utf8')).toBe('kept');
      fs.rmdirSync(paths().dir);
    } finally { fs.rmSync(outside, { recursive: true, force: true }); }
  });

  it('destroy refuses store-busy while another process holds the folder, and removes nothing', async () => {
    close(await store());
    const foreign = new DatabaseSync(path.join(paths().dir, 'store.lock'));
    try {
      foreign.exec("PRAGMA locking_mode = EXCLUSIVE; BEGIN EXCLUSIVE; CREATE TABLE IF NOT EXISTS holder (id INTEGER PRIMARY KEY, body TEXT NOT NULL); INSERT OR REPLACE INTO holder (id, body) VALUES (1, 'foreign'); COMMIT;");
      await expect(ProjectStore.destroy(root, PID)).rejects.toMatchObject({ code: 'store-busy' });
      expect(fs.existsSync(paths().db)).toBe(true);
    } finally { foreign.close(); }
  });

  it('an open while a destroy runs is refused', async () => {
    close(await store());
    const destroying = ProjectStore.destroy(root, PID);
    await expect(ProjectStore.open(root, PID)).rejects.toMatchObject({ code: 'store-busy' });
    expect((await destroying).left).toEqual([]);
  });
});

describe('4. local is a value only code holds, and references are capped per caller', () => {
  it('a plain local: true, as a parsed message could carry, is refused', async () => {
    const s = await store();
    const parsed = JSON.parse('{"local":true}') as BlobCall;
    // before: the boolean was this device's own call, with no budget and no owner
    await expect(s.blobs.status(hash, parsed)).rejects.toMatchObject({ code: 'bad-id' });
    await expect(s.blobs.put(file, { length: file.length, hash }, parsed)).rejects.toMatchObject({ code: 'bad-id' });
    await expect(s.blobs.beginTransfer({ id: 'x', hash, length: file.length, chunkSize: CHUNK }, parsed)).rejects.toMatchObject({ code: 'bad-id' });
    expect(() => s.blobs.cancelTransfer('x', parsed)).toThrow(expect.objectContaining({ code: 'bad-id' }));
    expect(await s.blobs.put(file, { length: file.length, hash }, L)).toEqual({ hash, written: true });
  });

  it('one caller may add only so many references, and all callers together only so many; this device\'s own are not capped', async () => {
    const s = await store({ blobs: { maxRefsPerCaller: 2, maxRefsTotal: 3 } });
    const piece = (n: number) => bytes(100 + n, 300 + n);
    const putFor = (n: number, who: BlobCall) => { const d = piece(n); return s.blobs.put(d, { length: d.length, hash: sha(d) }, { ...who, ref: `artifact:${n}` }); };
    await putFor(1, A);
    await putFor(2, A);
    // the same reference again adds no row, so it is not counted
    await putFor(2, A);
    // before: a peer could add references without bound, protecting any amount of content from collection
    await expect(putFor(3, A)).rejects.toMatchObject({ code: 'too-many-refs' });
    expect(await s.blobs.status(sha(piece(3)), L)).toBe('unknown');
    await putFor(4, B);
    await expect(putFor(5, C)).rejects.toMatchObject({ code: 'too-many-refs' });
    // content already here: the reference is refused on that path too, and nothing is recorded
    await s.blobs.put(file, { length: file.length, hash }, L);
    await expect(s.blobs.beginTransfer({ id: 'h', hash, length: file.length, chunkSize: CHUNK }, { ...C, ref: 'artifact:h' })).rejects.toMatchObject({ code: 'too-many-refs' });
    expect(s.blobs.refs(hash)).toEqual([]);
    await putFor(6, L);
    s.blobs.addRef(hash, 'artifact:own');
    expect(s.blobs.refs(hash)).toEqual(['artifact:own']);
    // removing one of A's references makes room for A again
    expect(s.blobs.removeRef(sha(piece(1)), 'artifact:1')).toBe(true);
    await putFor(3, A);
  });

  it('a received transfer past the caller\'s reference cap is refused before anything is put in place', async () => {
    const s = await store({ blobs: { maxRefsPerCaller: 1 } });
    const d = bytes(50, 9);
    await s.blobs.put(d, { length: d.length, hash: sha(d) }, { ...A, ref: 'artifact:first' });
    await s.blobs.beginTransfer({ id: 't', hash, length: file.length, chunkSize: CHUNK }, A);
    for (let i = 0; i < 4; i++) await s.blobs.receiveChunk('t', i, chunkOf(file, i), A);
    await expect(s.blobs.finishTransfer('t', { ...A, ref: 'artifact:second' })).rejects.toMatchObject({ code: 'too-many-refs' });
    expect(await s.blobs.status(hash, L)).toBe('unknown');
    // without a reference the same transfer finishes
    expect((await s.blobs.finishTransfer('t', A)).state).toBe('committed');
  });
});

describe('5. a caller is a bounded token', () => {
  it('a caller that is not a plain token of at most 160 characters is refused; a device id is accepted', async () => {
    const s = await store();
    for (const caller of ['', 'has space', 'a/b', 'x'.repeat(161), 'line\nbreak']) {
      // before: anything from 1 to 160 characters was taken, a space or a slash included
      await expect(s.blobs.status(hash, { caller })).rejects.toMatchObject({ code: 'bad-id' });
    }
    expect(await s.blobs.status(hash, { caller: `12D3KooW${'A'.repeat(44)}` })).toBe('unknown');
  });
});

describe('6. limits are set at the one open', () => {
  it('a later open with different limits fails naming the difference; the same limits, or none, are fine', async () => {
    await store({ blobs: { maxTransfers: 3 } });
    // before: the later limits were ignored silently
    const refused = await ProjectStore.open(root, PID, { blobs: { maxTransfers: 5 } }).catch((e: unknown) => e);
    expect(refused).toMatchObject({ code: 'options-mismatch' });
    expect((refused as Error).message).toContain('blobs.maxTransfers');
    await expect(ProjectStore.open(root, PID, { queues: { outboxRows: 7 } })).rejects.toMatchObject({ code: 'options-mismatch' });
    await store({ blobs: { maxTransfers: 3 } });
    open.push(await ProjectStore.open(root, PID));
    expect(ProjectStore.handles(root, PID)).toBe(3);
  });
});
