import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { LOCAL_CALLER } from '../blobs.js';
import { SimulatedCrash, type StoreFaults } from '../database.js';
import { ProjectStore, type ProjectStoreOptions } from '../project-store.js';
import { blobFile, projectPaths } from '../paths.js';

/**
 * The blob store (package 1C; BRIEF 6.4 and 8.3, acceptance A16 integrity half): the staged → verified → committed
 * journal and its startup reconciliation after a crash at each step, missing versus corrupt, reference counting and
 * cleanup, sibling versions, and chunked receipt with resume, wrong chunks, wrong lengths, oversize, no disk space and a
 * full disk. Crashes are simulated in-process (a fault throws SimulatedCrash, past which no clean-up runs), then the store
 * is opened again as the next start would. The "fix pass" block holds one test per defect a review found.
 */

const PID = `sp_${'12'.repeat(16)}`;
const sha = (b: Uint8Array) => createHash('sha256').update(b).digest('hex');
const bytes = (n: number, seed = 1) => { const b = new Uint8Array(n); for (let i = 0; i < n; i++) b[i] = (i * 31 + seed * 7) & 0xff; return b; };
const CHUNK = 64 * 1024;
// this device's own calls (fix pass 3 requires every blob call to say whom it serves)
const L = { local: LOCAL_CALLER } as const;

let root: string;
let open: ProjectStore[] = [];
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-blobs-')); open = []; });
afterEach(() => { for (const s of open) s.close(); fs.rmSync(root, { recursive: true, force: true }); });

async function store(o: ProjectStoreOptions = {}): Promise<ProjectStore> {
  const s = await ProjectStore.open(root, PID, { blobs: { minFreeBytes: 0, ...o.blobs }, ...o });
  open.push(s);
  return s;
}
function reopenAfter(s: ProjectStore, o: ProjectStoreOptions = {}): Promise<ProjectStore> {
  s.close();
  open = open.filter((x) => x !== s);
  return store(o);
}
const paths = () => projectPaths(root, PID);
const staging = () => fs.readdirSync(paths().staging);
const crashAt = (point: 'staged' | 'verified' | 'renamed'): StoreFaults => ({ blob: (p) => { if (p === point) throw new SimulatedCrash(p); } });

async function* stream(data: Uint8Array, piece: number): AsyncIterable<Uint8Array> {
  for (let at = 0; at < data.length; at += piece) yield data.subarray(at, Math.min(data.length, at + piece));
}

describe('writing content through the journal', () => {
  it('stages, verifies and commits content streamed in pieces; the same content again is not written twice', async () => {
    const s = await store();
    const data = bytes(3 * 1024 * 1024 + 17);
    const hash = sha(data);
    expect(await s.blobs.put(stream(data, CHUNK), { length: data.length, hash }, { ref: 'artifact:a:v1', local: LOCAL_CALLER })).toEqual({ hash, written: true });
    expect(await s.blobs.status(hash, L)).toBe('available');
    expect(fs.readFileSync(blobFile(paths(), hash)).equals(Buffer.from(data))).toBe(true);
    expect(s.blobs.refs(hash)).toEqual(['artifact:a:v1']);
    expect(staging()).toEqual([]);
    expect(await s.blobs.put(data, { length: data.length, hash }, L)).toEqual({ hash, written: false });
    expect(s.blobs.counts()).toEqual({ blobs: 1, bytes: data.length });
  });

  it('refuses content whose length or hash is not what was declared, keeping nothing and referencing nothing', async () => {
    const s = await store();
    const data = bytes(5000);
    const hash = sha(data);
    await expect(s.blobs.put(data, { length: 4999, hash }, { ref: 'r', local: LOCAL_CALLER })).rejects.toMatchObject({ code: 'length-mismatch' });
    await expect(s.blobs.put(data, { length: 5001, hash }, { ref: 'r', local: LOCAL_CALLER })).rejects.toMatchObject({ code: 'length-mismatch' });
    await expect(s.blobs.put(data, { length: 5000, hash: sha(bytes(5000, 2)) }, { ref: 'r', local: LOCAL_CALLER })).rejects.toMatchObject({ code: 'hash-mismatch' });
    expect(await s.blobs.status(hash, L)).toBe('unknown');
    expect(() => s.blobs.addRef(hash, 'r')).toThrow(expect.objectContaining({ code: 'not-committed' }));
    expect(staging()).toEqual([]);
    expect(s.blobs.counts()).toEqual({ blobs: 0, bytes: 0 });
  });

  it.each(['staged', 'verified', 'renamed'] as const)('a crash after %s is reconciled at the next start; the reference is restored only for verified content', async (point) => {
    const s = await store({ faults: crashAt(point) });
    const data = bytes(200_000, 3);
    const hash = sha(data);
    await expect(s.blobs.put(stream(data, CHUNK), { length: data.length, hash }, { ref: 'artifact:x:v1', local: LOCAL_CALLER })).rejects.toBeInstanceOf(SimulatedCrash);
    expect(s.blobs.refs(hash)).toEqual([]);
    const again = await reopenAfter(s);
    expect(staging()).toEqual([]);
    if (point === 'staged') {
      // a staged file cannot be trusted: discarded, the content is simply not here, and nothing references it
      expect(again.reconciled).toMatchObject({ discarded: 1, finished: 0 });
      expect(await again.blobs.status(hash, L)).toBe('unknown');
      expect(again.blobs.refs(hash)).toEqual([]);
      expect(fs.existsSync(blobFile(paths(), hash))).toBe(false);
    } else {
      // verified content is finished into place whichever side of the rename the crash fell on, with its reference
      expect(again.reconciled).toMatchObject({ discarded: 0, finished: 1, dropped: 0 });
      expect(await again.blobs.status(hash, { deep: true, local: LOCAL_CALLER })).toBe('available');
      expect(again.blobs.refs(hash)).toEqual(['artifact:x:v1']);
    }
  });

  it('a verified row whose temporary file was damaged before the rename is dropped at the next start, not committed', async () => {
    const s = await store({ faults: crashAt('verified') });
    const data = bytes(100_000, 4);
    const hash = sha(data);
    await expect(s.blobs.put(data, { length: data.length, hash }, { ref: 'r', local: LOCAL_CALLER })).rejects.toBeInstanceOf(SimulatedCrash);
    const [temp] = staging();
    fs.writeFileSync(path.join(paths().staging, temp!), bytes(100_000, 5));
    const again = await reopenAfter(s);
    expect(again.reconciled).toMatchObject({ dropped: 1, finished: 0 });
    expect(await again.blobs.status(hash, L)).toBe('unknown');
    expect(again.blobs.hashesFor('r')).toEqual([]);
    expect(staging()).toEqual([]);
  });

  it('removes staged files no row or transfer names', async () => {
    const s = await store();
    fs.writeFileSync(path.join(paths().staging, 'left-behind.part'), 'x');
    const again = await reopenAfter(s);
    expect(again.reconciled?.orphans).toBe(1);
    expect(staging()).toEqual([]);
  });

  it('a full disk while writing keeps nothing (A16)', async () => {
    let writes = 0;
    const s = await store({ faults: { write: () => { if (++writes === 3) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); } } });
    const data = bytes(300_000, 6);
    await expect(s.blobs.put(stream(data, CHUNK), { length: data.length, hash: sha(data) }, L)).rejects.toMatchObject({ code: 'disk-full' });
    expect(await s.blobs.status(sha(data), L)).toBe('unknown');
    expect(staging()).toEqual([]);
  });
});

describe('reading, references and cleanup', () => {
  it('reports referenced content that has gone as missing and changed content as corrupt, never as available', async () => {
    const s = await store();
    const a = bytes(10_000, 7), b = bytes(10_000, 8), c = bytes(10_000, 9);
    for (const [d, ref] of [[a, 'ra'], [b, 'rb'], [c, 'rc']] as const) await s.blobs.put(d, { length: d.length, hash: sha(d) }, { ref, local: LOCAL_CALLER });
    expect(await s.blobs.status(sha(a), L)).toBe('available');
    fs.rmSync(blobFile(paths(), sha(a)));
    // same length, other bytes: only the hash can tell
    fs.writeFileSync(blobFile(paths(), sha(b)), bytes(10_000, 99));
    fs.appendFileSync(blobFile(paths(), sha(c)), 'x');
    expect(await s.blobs.status(sha(a), L)).toBe('missing');
    expect(await s.blobs.status(sha(b), { deep: true, local: LOCAL_CALLER })).toBe('corrupt');
    expect(await s.blobs.status(sha(c), L)).toBe('corrupt');
    await expect(s.blobs.availablePath(sha(a), L)).rejects.toMatchObject({ code: 'not-committed' });
    expect(await s.blobs.audit()).toEqual({ checked: 3, missing: [sha(a)], corrupt: [sha(b), sha(c)].sort() });
    // a missing piece is written again over its own row, and its references are still there
    await s.blobs.put(a, { length: a.length, hash: sha(a) }, L);
    expect(await s.blobs.status(sha(a), L)).toBe('available');
    expect(s.blobs.refs(sha(a))).toEqual(['ra']);
  });

  it('keeps two sibling replacements of one artifact, and cleanup deletes only content nothing references (A16)', async () => {
    let now = 1_000_000;
    const s = await store({ now: () => now });
    const v1 = bytes(4000, 10), v2a = bytes(4100, 11), v2b = bytes(4200, 12), loose = bytes(100, 13);
    await s.blobs.put(v1, { length: v1.length, hash: sha(v1) }, { ref: 'artifact:logo:v1', local: LOCAL_CALLER });
    // two people replace v1 at once: both versions are kept as siblings, neither overwrites the other
    await s.blobs.put(v2a, { length: v2a.length, hash: sha(v2a) }, { ref: 'artifact:logo:v2:alice', local: LOCAL_CALLER });
    await s.blobs.put(v2b, { length: v2b.length, hash: sha(v2b) }, { ref: 'artifact:logo:v2:bob', local: LOCAL_CALLER });
    await s.blobs.put(loose, { length: loose.length, hash: sha(loose) }, L);
    fs.mkdirSync(path.join(paths().blobs, 'ff'), { recursive: true });
    fs.writeFileSync(path.join(paths().blobs, 'ff', 'f'.repeat(64)), 'not tracked');
    // inside the grace period nothing unreferenced goes (its record may be about to reference it)
    expect(s.blobs.collectGarbage({ graceMs: 60_000 })).toEqual({ deleted: 0, untracked: 1 });
    now += 120_000;
    expect(s.blobs.collectGarbage({ graceMs: 60_000 })).toEqual({ deleted: 1, untracked: 0 });
    expect(await s.blobs.status(sha(loose), L)).toBe('unknown');
    for (const v of [v1, v2a, v2b]) expect(await s.blobs.status(sha(v), L)).toBe('available');
    s.blobs.removeRef(sha(v1), 'artifact:logo:v1');
    expect(s.blobs.collectGarbage({ graceMs: 60_000 }).deleted).toBe(1);
    expect(await s.blobs.status(sha(v1), L)).toBe('unknown');
    expect(s.blobs.hashesFor('artifact:logo:v2:alice')).toEqual([sha(v2a)]);
    expect(s.blobs.hashesFor('artifact:logo:v2:bob')).toEqual([sha(v2b)]);
  });
});

const file = bytes(3 * CHUNK + 1234, 20);
const hash = sha(file);
const chunk = (i: number, f = file) => f.subarray(i * CHUNK, Math.min(f.length, (i + 1) * CHUNK));
const chunkHashes = [0, 1, 2, 3].map((i) => sha(chunk(i)));
async function receiveAll(s: ProjectStore, id: string, f = file): Promise<void> {
  for (let i = 0; i * CHUNK < f.length; i++) await s.blobs.receiveChunk(id, i, chunk(i, f), L);
}

describe('chunked receipt', () => {
  it('resumes after a restart with only the missing chunks, then verifies and commits (A16)', async () => {
    const s = await store();
    expect(await s.blobs.beginTransfer({ id: 't1', hash, length: file.length, chunkSize: CHUNK, chunkHashes }, L)).toMatchObject({ state: 'receiving', chunkCount: 4, missing: [0, 1, 2, 3] });
    await s.blobs.receiveChunk('t1', 0, chunk(0), L);
    await s.blobs.receiveChunk('t1', 2, chunk(2), L);
    const again = await reopenAfter(s);
    expect((await again.blobs.transferStatus('t1', L))).toMatchObject({ state: 'receiving', verifiedChunks: 2, missing: [1, 3] });
    // the same manifest again resumes rather than starting over
    expect(await again.blobs.beginTransfer({ id: 't1', hash, length: file.length, chunkSize: CHUNK, chunkHashes }, L)).toMatchObject({ missing: [1, 3] });
    await expect(again.blobs.finishTransfer('t1', L)).rejects.toMatchObject({ code: 'transfer-state' });
    await again.blobs.receiveChunk('t1', 3, chunk(3), L);
    await again.blobs.receiveChunk('t1', 1, chunk(1), L);
    expect(await again.blobs.finishTransfer('t1', { ref: 'artifact:big:v1', local: LOCAL_CALLER })).toMatchObject({ state: 'committed', verifiedChunks: 4, missing: [] });
    expect(await again.blobs.status(hash, { deep: true, local: LOCAL_CALLER })).toBe('available');
    expect(again.blobs.refs(hash)).toEqual(['artifact:big:v1']);
    expect(staging()).toEqual([]);
    await expect(again.blobs.beginTransfer({ id: 't1', hash, length: file.length + 1, chunkSize: CHUNK }, L)).rejects.toMatchObject({ code: 'bad-manifest' });
  });

  it('refuses a chunk of the wrong length and a chunk that does not match its hash, keeping neither', async () => {
    const s = await store();
    await s.blobs.beginTransfer({ id: 't2', hash, length: file.length, chunkSize: CHUNK, chunkHashes }, L);
    await expect(s.blobs.receiveChunk('t2', 0, chunk(0).subarray(1), L)).rejects.toMatchObject({ code: 'chunk-length' });
    await expect(s.blobs.receiveChunk('t2', 3, chunk(2), L)).rejects.toMatchObject({ code: 'chunk-length' });
    const bad = Uint8Array.from(chunk(1)); bad[100] ^= 0xff;
    await expect(s.blobs.receiveChunk('t2', 1, bad, L)).rejects.toMatchObject({ code: 'chunk-corrupt' });
    await expect(s.blobs.receiveChunk('t2', 4, chunk(0), L)).rejects.toMatchObject({ code: 'bad-index' });
    expect((await s.blobs.transferStatus('t2', L))).toMatchObject({ state: 'receiving', verifiedChunks: 0 });
    // the right chunk is then taken
    await s.blobs.receiveChunk('t2', 1, chunk(1), L);
    expect((await s.blobs.transferStatus('t2', L)).verifiedChunks).toBe(1);
  });

  it('a corrupt chunk with no chunk hashes is caught by the final hash: the transfer fails, its file is removed and nothing is referenced', async () => {
    const s = await store();
    await s.blobs.beginTransfer({ id: 't3', hash, length: file.length, chunkSize: CHUNK }, L);
    for (let i = 0; i < 4; i++) { const c = Uint8Array.from(chunk(i)); if (i === 2) c[5] ^= 1; await s.blobs.receiveChunk('t3', i, c, L); }
    await expect(s.blobs.finishTransfer('t3', { ref: 'artifact:x', local: LOCAL_CALLER })).rejects.toMatchObject({ code: 'hash-mismatch' });
    expect((await s.blobs.transferStatus('t3', L))).toMatchObject({ state: 'failed', error: 'hash-mismatch' });
    expect(await s.blobs.status(hash, L)).toBe('unknown');
    expect(s.blobs.hashesFor('artifact:x')).toEqual([]);
    expect(staging()).toEqual([]);
    await expect(s.blobs.receiveChunk('t3', 0, chunk(0), L)).rejects.toMatchObject({ code: 'transfer-state' });
    // receiving it again under the same manifest starts over cleanly
    expect(await s.blobs.beginTransfer({ id: 't3', hash, length: file.length, chunkSize: CHUNK }, L)).toMatchObject({ state: 'receiving', verifiedChunks: 0 });
  });

  it('refuses an oversize transfer, one past the quota and one with too little disk space before creating anything (A16)', async () => {
    const s = await store({ blobs: { maxBlobBytes: 100_000, quotaBytes: 150_000 } });
    await expect(s.blobs.beginTransfer({ id: 'big', hash, length: file.length, chunkSize: CHUNK }, L)).rejects.toMatchObject({ code: 'oversize' });
    const small = bytes(90_000, 21);
    await s.blobs.put(small, { length: small.length, hash: sha(small) }, { ref: 'r', local: LOCAL_CALLER });
    const other = bytes(80_000, 22);
    await expect(s.blobs.beginTransfer({ id: 'quota', hash: sha(other), length: other.length, chunkSize: CHUNK }, L)).rejects.toMatchObject({ code: 'quota' });
    await expect(s.blobs.transferStatus('big', L)).rejects.toMatchObject({ code: 'unknown-transfer' });
    await expect(s.blobs.transferStatus('quota', L)).rejects.toMatchObject({ code: 'unknown-transfer' });
    const tight = await reopenAfter(s, { blobs: { minFreeBytes: 1_000_000 }, faults: { freeBytes: () => 1_050_000 } });
    await expect(tight.blobs.beginTransfer({ id: 'space', hash: sha(other), length: other.length, chunkSize: CHUNK }, L)).rejects.toMatchObject({ code: 'disk-space' });
    await expect(tight.blobs.put(other, { length: other.length, hash: sha(other) }, L)).rejects.toMatchObject({ code: 'disk-space' });
    expect(staging()).toEqual([]);
  });

  it('a full disk fails the transfer with a clear state and removes what had arrived (A16)', async () => {
    let writes = 0;
    const s = await store({ faults: { write: () => { if (++writes === 2) throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' }); } } });
    await s.blobs.beginTransfer({ id: 't4', hash, length: file.length, chunkSize: CHUNK, chunkHashes }, L);
    await s.blobs.receiveChunk('t4', 0, chunk(0), L);
    await expect(s.blobs.receiveChunk('t4', 1, chunk(1), L)).rejects.toMatchObject({ code: 'disk-full' });
    expect((await s.blobs.transferStatus('t4', L))).toMatchObject({ state: 'failed', error: 'disk-full', verifiedChunks: 0 });
    expect((await s.blobs.transferStatus('t4', L)).detail).toMatch(/disk filled up/);
    await expect(s.blobs.finishTransfer('t4', L)).rejects.toMatchObject({ code: 'transfer-state' });
    expect(await s.blobs.status(hash, L)).toBe('unknown');
    expect(staging()).toEqual([]);
  });

  it('takes at most the configured number of transfers at once', async () => {
    const s = await store({ blobs: { maxTransfers: 1 } });
    await s.blobs.beginTransfer({ id: 'one', hash, length: file.length, chunkSize: CHUNK }, L);
    await expect(s.blobs.beginTransfer({ id: 'two', hash: sha(bytes(10, 1)), length: 10, chunkSize: CHUNK }, L)).rejects.toMatchObject({ code: 'too-many-transfers' });
    s.blobs.cancelTransfer('one', L);
    expect((await s.blobs.beginTransfer({ id: 'two', hash: sha(bytes(10, 1)), length: 10, chunkSize: CHUNK }, L)).state).toBe('receiving');
    expect(staging()).toHaveLength(1);
  });

  it.each(['verified', 'renamed'] as const)('a crash after %s while finishing a transfer is finished at the next start, with its reference', async (point) => {
    const s = await store({ faults: crashAt(point) });
    await s.blobs.beginTransfer({ id: 't5', hash, length: file.length, chunkSize: CHUNK, chunkHashes }, L);
    await receiveAll(s, 't5');
    await expect(s.blobs.finishTransfer('t5', { ref: 'artifact:y', local: LOCAL_CALLER })).rejects.toBeInstanceOf(SimulatedCrash);
    expect(s.blobs.hashesFor('artifact:y')).toEqual([]);
    const again = await reopenAfter(s);
    expect(again.reconciled).toMatchObject({ finished: 1, transfersFinished: 1 });
    expect((await again.blobs.transferStatus('t5', L)).state).toBe('committed');
    expect(await again.blobs.status(hash, { deep: true, local: LOCAL_CALLER })).toBe('available');
    expect(again.blobs.hashesFor('artifact:y')).toEqual([hash]);
    expect(staging()).toEqual([]);
  });

  it('a transfer whose temporary file vanished starts again from the first chunk', async () => {
    const s = await store();
    await s.blobs.beginTransfer({ id: 't6', hash, length: file.length, chunkSize: CHUNK }, L);
    await s.blobs.receiveChunk('t6', 0, chunk(0), L);
    s.close();
    open = open.filter((x) => x !== s);
    for (const name of staging()) fs.rmSync(path.join(paths().staging, name));
    const again = await store();
    expect(again.reconciled?.transfersReset).toBe(1);
    expect((await again.blobs.transferStatus('t6', L))).toMatchObject({ state: 'receiving', verifiedChunks: 0, missing: [0, 1, 2, 3] });
    await receiveAll(again, 't6');
    expect((await again.blobs.finishTransfer('t6', L)).state).toBe('committed');
  });
});

describe('fix pass (review of 2026-11-22)', () => {
  it('1. a chunk sent while the transfer is being finished is refused, and the bytes installed are the bytes checked', async () => {
    let release!: () => void;
    let paused!: () => void;
    const inHash = new Promise<void>((r) => { paused = r; });
    const gate = new Promise<void>((r) => { release = r; });
    let armed = false;
    const s = await store({ faults: { hashing: async () => { if (armed) { armed = false; paused(); await gate; } } } });
    await s.blobs.beginTransfer({ id: 'race', hash, length: file.length, chunkSize: CHUNK }, L);
    await receiveAll(s, 'race');
    armed = true;
    const finishing = s.blobs.finishTransfer('race', { ref: 'artifact:race', local: LOCAL_CALLER });
    await inHash;
    // the hash has read past chunk 0; before the fix this was accepted and written into the file about to be installed
    expect((await s.blobs.transferStatus('race', L)).state).toBe('finishing');
    await expect(s.blobs.receiveChunk('race', 0, bytes(CHUNK, 77), L)).rejects.toMatchObject({ code: 'transfer-state' });
    expect(() => s.blobs.cancelTransfer('race', L)).toThrow(expect.objectContaining({ code: 'transfer-state' }));
    release();
    expect((await finishing).state).toBe('committed');
    expect(await s.blobs.status(hash, { deep: true, local: LOCAL_CALLER })).toBe('available');
    expect(fs.readFileSync(blobFile(paths(), hash)).equals(Buffer.from(file))).toBe(true);
  });

  it('1. finishing waits for a chunk write already under way, so the bytes it checks include that write', async () => {
    let release!: () => void;
    const gate = new Promise<void>((r) => { release = r; });
    let hold = false;
    const s = await store({ faults: { write: async () => { if (hold) { hold = false; await gate; } } } });
    await s.blobs.beginTransfer({ id: 'w', hash, length: file.length, chunkSize: CHUNK }, L);
    await receiveAll(s, 'w');
    // a rewrite of chunk 2 with other bytes is accepted while receiving and held before it reaches the disk
    hold = true;
    const rewrite = s.blobs.receiveChunk('w', 2, bytes(CHUNK, 5), L);
    const finishing = s.blobs.finishTransfer('w', { ref: 'artifact:w', local: LOCAL_CALLER });
    await new Promise((r) => setTimeout(r, 20));
    expect((await s.blobs.transferStatus('w', L)).state).toBe('finishing');
    release();
    await rewrite;
    // the finish waited for the write and hashed what it wrote: the wrong bytes are caught, nothing is installed
    await expect(finishing).rejects.toMatchObject({ code: 'hash-mismatch' });
    expect((await s.blobs.transferStatus('w', L))).toMatchObject({ state: 'failed', error: 'hash-mismatch' });
    expect(await s.blobs.status(hash, L)).toBe('unknown');
    expect(s.blobs.hashesFor('artifact:w')).toEqual([]);
    expect(staging()).toEqual([]);
  });

  it('2. content whose file is gone can be received again: a new transfer is not marked committed with nothing to receive', async () => {
    const s = await store();
    await s.blobs.put(file, { length: file.length, hash }, { ref: 'artifact:gone', local: LOCAL_CALLER });
    fs.rmSync(blobFile(paths(), hash));
    expect(await s.blobs.status(hash, L)).toBe('missing');
    expect(await s.blobs.beginTransfer({ id: 'refetch', hash, length: file.length, chunkSize: CHUNK }, L)).toMatchObject({ state: 'receiving', missing: [0, 1, 2, 3] });
    await receiveAll(s, 'refetch');
    expect((await s.blobs.finishTransfer('refetch', L)).state).toBe('committed');
    expect(await s.blobs.status(hash, { deep: true, local: LOCAL_CALLER })).toBe('available');
    expect(s.blobs.refs(hash)).toEqual(['artifact:gone']);
  });

  it('2. a wrong file of the right size is replaced by put and by a finished transfer, never kept as "already here"', async () => {
    const s = await store();
    await s.blobs.put(file, { length: file.length, hash }, { ref: 'artifact:w', local: LOCAL_CALLER });
    fs.writeFileSync(blobFile(paths(), hash), bytes(file.length, 66));
    expect(await s.blobs.status(hash, { deep: true, local: LOCAL_CALLER })).toBe('corrupt');
    expect(await s.blobs.put(file, { length: file.length, hash }, L)).toEqual({ hash, written: true });
    expect(await s.blobs.status(hash, { deep: true, local: LOCAL_CALLER })).toBe('available');
    // and the same through a transfer: received bytes are installed over the wrong file, not thrown away
    fs.writeFileSync(blobFile(paths(), hash), bytes(file.length, 67));
    expect(await s.blobs.status(hash, { deep: true, local: LOCAL_CALLER })).toBe('corrupt');
    await s.blobs.beginTransfer({ id: 'fix', hash, length: file.length, chunkSize: CHUNK }, L);
    await receiveAll(s, 'fix');
    // the wrong file is detected at finish time even though the row says committed
    fs.writeFileSync(blobFile(paths(), hash), bytes(file.length, 68));
    expect((await s.blobs.finishTransfer('fix', L)).state).toBe('committed');
    expect(await s.blobs.status(hash, { deep: true, local: LOCAL_CALLER })).toBe('available');
    expect(s.blobs.refs(hash)).toEqual(['artifact:w']);
  });

  it('3. transfer ids that differ only in case keep separate files (one file on Windows before the fix)', async () => {
    const s = await store();
    const other = bytes(file.length, 30);
    await s.blobs.beginTransfer({ id: 'Twin', hash, length: file.length, chunkSize: CHUNK }, L);
    await receiveAll(s, 'Twin');
    await s.blobs.beginTransfer({ id: 'twin', hash: sha(other), length: other.length, chunkSize: CHUNK }, L);
    await receiveAll(s, 'twin', other);
    expect(staging()).toHaveLength(2);
    for (const name of staging()) expect(name).toMatch(/^tx-[0-9a-f]{32}\.part$/);
    expect((await s.blobs.finishTransfer('Twin', L)).state).toBe('committed');
    expect((await s.blobs.finishTransfer('twin', L)).state).toBe('committed');
    expect(await s.blobs.status(hash, { deep: true, local: LOCAL_CALLER })).toBe('available');
    expect(await s.blobs.status(sha(other), { deep: true, local: LOCAL_CALLER })).toBe('available');
    for (const bad of ['tw:in', 'twin.', 'twin ', 'a/b', '..', 'x'.repeat(65)]) await expect(s.blobs.beginTransfer({ id: bad, hash, length: file.length, chunkSize: CHUNK }, L)).rejects.toMatchObject({ code: 'bad-id' });
  });

  it('4. finished transfers are forgotten past their bound, per-chunk hashes go with them, and the already-here path counts toward the limit', async () => {
    const s = await store({ blobs: { finishedTransfersKept: 2, maxTransfers: 1 } });
    const db = s.database.db;
    for (let i = 0; i < 4; i++) {
      const f = bytes(70_000, 40 + i);
      const hs = [0, 1].map((k) => sha(f.subarray(k * CHUNK, Math.min(f.length, (k + 1) * CHUNK))));
      await s.blobs.beginTransfer({ id: `p${i}`, hash: sha(f), length: f.length, chunkSize: CHUNK, chunkHashes: hs }, L);
      expect(Number((db.prepare('SELECT COUNT(*) AS n FROM transfer_expected').get() as { n: number }).n)).toBe(2);
      if (i === 3) { s.blobs.cancelTransfer('p3', L); break; }
      await receiveAll(s, `p${i}`, f);
      await s.blobs.finishTransfer(`p${i}`, L);
    }
    expect(s.blobs.transferCounts()).toMatchObject({ receiving: 0, committed: 1, cancelled: 1 });
    expect(Number((db.prepare('SELECT COUNT(*) AS n FROM transfers').get() as { n: number }).n)).toBe(2);
    expect(Number((db.prepare('SELECT COUNT(*) AS n FROM transfer_expected').get() as { n: number }).n)).toBe(0);
    // content already here: no receipt, but the number of transfers at once still applies
    const known = bytes(70_000, 42);
    await s.blobs.beginTransfer({ id: 'busy', hash, length: file.length, chunkSize: CHUNK }, L);
    await expect(s.blobs.beginTransfer({ id: 'known', hash: sha(known), length: known.length, chunkSize: CHUNK }, L)).rejects.toMatchObject({ code: 'too-many-transfers' });
    s.blobs.cancelTransfer('busy', L);
    expect((await s.blobs.beginTransfer({ id: 'known', hash: sha(known), length: known.length, chunkSize: CHUNK }, L)).state).toBe('committed');
  });

  it('5. a failed write never changes a committed row\'s length', async () => {
    const s = await store();
    await s.blobs.put(file, { length: file.length, hash }, { ref: 'artifact:len', local: LOCAL_CALLER });
    fs.rmSync(blobFile(paths(), hash));
    await expect(s.blobs.put(file, { length: file.length + 1, hash }, L)).rejects.toMatchObject({ code: 'length-mismatch' });
    await expect(s.blobs.put(file.subarray(1), { length: file.length, hash }, L)).rejects.toMatchObject({ code: 'length-mismatch' });
    expect(s.blobs.counts()).toEqual({ blobs: 1, bytes: file.length });
    expect(await s.blobs.status(hash, L)).toBe('missing');
    await expect(s.blobs.beginTransfer({ id: 'len', hash, length: file.length + 1, chunkSize: CHUNK }, L)).rejects.toMatchObject({ code: 'bad-manifest' });
    expect(await s.blobs.put(file, { length: file.length, hash }, L)).toEqual({ hash, written: true });
    expect(await s.blobs.status(hash, L)).toBe('available');
  });

  it('8. a resume re-checks recorded chunks and receives again only those that no longer match', async () => {
    const s = await store();
    await s.blobs.beginTransfer({ id: 'rv', hash, length: file.length, chunkSize: CHUNK, chunkHashes }, L);
    for (const i of [0, 1, 2]) await s.blobs.receiveChunk('rv', i, chunk(i), L);
    s.close();
    open = open.filter((x) => x !== s);
    const [temp] = staging();
    const fd = fs.openSync(path.join(paths().staging, temp!), 'r+');
    fs.writeSync(fd, Buffer.from([1, 2, 3]), 0, 3, CHUNK + 10);
    fs.closeSync(fd);
    const again = await store();
    expect(again.reconciled?.chunksDropped).toBe(1);
    expect((await again.blobs.transferStatus('rv', L))).toMatchObject({ verifiedChunks: 2, missing: [1, 3] });
    await again.blobs.receiveChunk('rv', 1, chunk(1), L);
    await again.blobs.receiveChunk('rv', 3, chunk(3), L);
    expect((await again.blobs.finishTransfer('rv', L)).state).toBe('committed');
    expect(await again.blobs.status(hash, { deep: true, local: LOCAL_CALLER })).toBe('available');
  });

  it('9. a crash between the rename and the commit keeps the reference the writer asked for', async () => {
    const s = await store({ faults: crashAt('renamed') });
    await expect(s.blobs.put(file, { length: file.length, hash }, { ref: 'artifact:keep', local: LOCAL_CALLER })).rejects.toBeInstanceOf(SimulatedCrash);
    const again = await reopenAfter(s);
    expect(again.blobs.refs(hash)).toEqual(['artifact:keep']);
    // so cleanup, long after, never takes it
    expect(again.blobs.collectGarbage({ graceMs: 0 }).deleted).toBe(0);
    expect(await again.blobs.status(hash, L)).toBe('available');
  });
});
