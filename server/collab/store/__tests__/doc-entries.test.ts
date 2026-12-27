import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { STORE_SCHEMA_VERSION } from '../database.js';
import { entryHash } from '../doc-entries.js';
import { CollabStoreError, projectPaths } from '../paths.js';
import { ProjectStore } from '../project-store.js';

/**
 * Schema 3 (package 4C): the shared documents' update log as the document layer keeps it (server/collab/docs/log.ts):
 * unsent entries, acceptance by sequence, lookup by the bytes' SHA-256, snapshots and compaction by sequence, the durable
 * cursor and the document's head. No process, network or clock.
 */

const PID = `sp_${'4c'.repeat(16)}`;
const DOC = `doc_${'ab'.repeat(16)}`;
const AUTHOR = JSON.stringify({ personId: `pid1_${'A'.repeat(43)}`, deviceId: `12D3KooW${'B'.repeat(44)}` });
const bytes = (s: string) => new TextEncoder().encode(s);

let root: string;
let open: ProjectStore[] = [];
beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-4c-store-')); open = []; });
afterEach(() => { for (const s of open) s.close(); fs.rmSync(root, { recursive: true, force: true }); });
async function store(): Promise<ProjectStore> { const s = await ProjectStore.open(root, PID, { blobs: { minFreeBytes: 0 } }); open.push(s); return s; }
function close(s: ProjectStore): void { s.close(); open = open.filter((x) => x !== s); }

describe('the document entry log (schema 5)', () => {
  it('keeps unsent and accepted entries apart, accepts by sequence, finds by hash, and survives a reopen', async () => {
    const s = await store();
    const log = s.docEntries;
    const a = log.append({ docId: DOC, epoch: 1, author: AUTHOR, bytes: bytes('a'), seq: null });
    const b = log.append({ docId: DOC, epoch: 1, author: AUTHOR, bytes: bytes('b'), seq: 3 });
    log.append({ docId: DOC, epoch: 1, author: AUTHOR, bytes: bytes('c'), seq: 2 });
    expect(a.hash).toBe(entryHash(bytes('a')));
    expect(log.pending(DOC, 1).map((e) => e.localId)).toEqual([a.localId]);
    // accepted entries come back in sequence order, not append order (a late acceptance on a replica)
    expect(log.read(DOC, 1, 0).map((e) => e.seq)).toEqual([2, 3]);
    log.accept(a.localId, 4);
    log.accept(a.localId, 4); // again at the same sequence changes nothing
    expect(() => log.accept(a.localId, 5)).toThrow(CollabStoreError);
    expect(log.pending(DOC, 1)).toEqual([]);
    expect(log.read(DOC, 1, 2).map((e) => e.seq)).toEqual([3, 4]);
    expect(log.find(DOC, 1, b.hash).map((e) => e.localId)).toEqual([b.localId]);
    expect(log.find(DOC, 1, 'not-a-hash')).toEqual([]);
    expect(log.lastSeq(DOC)).toBe(4);
    log.setCursor(DOC, 1, 3);
    close(s);
    const again = await store();
    expect(again.database.schemaVersion).toBe(STORE_SCHEMA_VERSION);
    expect(again.docEntries.read(DOC, 1, 0).map((e) => [e.seq, new TextDecoder().decode(e.bytes)])).toEqual([[2, 'c'], [3, 'b'], [4, 'a']]);
    expect(again.docEntries.cursor(DOC, 1)).toBe(3);
    expect(again.docEntries.lastSeq(DOC)).toBe(4);
  });

  it('discards only unsent entries; compacts by sequence in one step, never backwards, never dropping unsent work', async () => {
    const s = await store();
    const log = s.docEntries;
    const p = log.append({ docId: DOC, epoch: 1, author: AUTHOR, bytes: bytes('mine'), seq: null });
    for (let i = 1; i <= 5; i++) log.append({ docId: DOC, epoch: 1, author: AUTHOR, bytes: bytes(`u${i}`), seq: i });
    const acc = log.read(DOC, 1, 0)[0]!;
    expect(() => log.discard(acc.localId)).toThrow(CollabStoreError);
    expect(log.cursor(DOC, 1)).toBe(0);
    expect(log.compact(DOC, 1, 3, bytes('snapshot@3'))).toEqual({ dropped: 3 });
    expect(log.snapshot(DOC, 1)).toEqual({ seq: 3, bytes: bytes('snapshot@3') });
    // the cursor defaults to the snapshot's sequence until one is set
    expect(log.cursor(DOC, 1)).toBe(3);
    expect(log.read(DOC, 1, 0).map((e) => e.seq)).toEqual([4, 5]);
    expect(log.pending(DOC, 1).map((e) => e.localId)).toEqual([p.localId]);
    expect(() => log.compact(DOC, 1, 2, bytes('older'))).toThrow(/never goes back/);
    // the same sequence again with a larger snapshot (a late acknowledgement folded in)
    log.compact(DOC, 1, 3, bytes('snapshot@3+mine'));
    expect(new TextDecoder().decode(log.snapshot(DOC, 1)!.bytes)).toBe('snapshot@3+mine');
    log.discard(p.localId);
    expect(log.pending(DOC, 1)).toEqual([]);
    expect(log.stats(DOC, 1)).toMatchObject({ entries: 2, pending: 0 });
  });

  it('keeps epochs apart, drops older ones and a whole document, and bounds what it keeps', async () => {
    const s = await store();
    const log = s.docEntries;
    log.saveSnapshot(DOC, 1, 0, bytes('genesis1'));
    log.append({ docId: DOC, epoch: 1, author: AUTHOR, bytes: bytes('x'), seq: 1 });
    log.saveSnapshot(DOC, 2, 7, bytes('genesis2'));
    log.reserveSeq(DOC, 9);
    expect(log.lastSeq(DOC)).toBe(9);
    expect(log.read(DOC, 2, 0)).toEqual([]);
    expect(log.dropEpochsBefore(DOC, 2)).toBeGreaterThan(0);
    expect(log.snapshot(DOC, 1)).toBeNull();
    expect(log.snapshot(DOC, 2)!.seq).toBe(7);
    log.dropDocument(DOC);
    expect(log.snapshot(DOC, 2)).toBeNull();
    expect(log.lastSeq(DOC)).toBe(0);
    expect(() => log.append({ docId: '', epoch: 1, author: AUTHOR, bytes: bytes('x'), seq: null })).toThrow(CollabStoreError);
    expect(() => log.append({ docId: DOC, epoch: -1, author: AUTHOR, bytes: bytes('x'), seq: null })).toThrow(CollabStoreError);
    expect(() => log.append({ docId: DOC, epoch: 1, author: '', bytes: bytes('x'), seq: null })).toThrow(CollabStoreError);
    expect(() => log.append({ docId: DOC, epoch: 1, author: AUTHOR, bytes: new Uint8Array(log.limits.entryBytes + 1), seq: null })).toThrow(/at most/);
  });

  it('a version 4 database migrates to 5 with its document tables, and a newer one is only read', async () => {
    const s = await store();
    close(s);
    const raw = new DatabaseSync(projectPaths(root, PID).db);
    raw.exec('DROP TABLE doc_entries; DROP TABLE doc_epochs; DROP TABLE doc_heads; PRAGMA user_version = 4;');
    raw.close();
    const again = await store();
    expect(again.database.schemaVersion).toBe(5);
    again.docEntries.append({ docId: DOC, epoch: 1, author: AUTHOR, bytes: bytes('after'), seq: null });
    close(again);
    const newer = new DatabaseSync(projectPaths(root, PID).db);
    newer.exec(`PRAGMA user_version = ${STORE_SCHEMA_VERSION + 1}`);
    newer.close();
    const ro = await store();
    expect(ro.readOnly).toBe(true);
    expect(ro.docEntries.pending(DOC, 1)).toHaveLength(1);
    expect(() => ro.docEntries.append({ docId: DOC, epoch: 1, author: AUTHOR, bytes: bytes('no'), seq: null })).toThrow(/only reads|read/i);
  });
});
