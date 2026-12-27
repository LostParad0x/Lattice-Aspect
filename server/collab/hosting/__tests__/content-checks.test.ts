import { describe, expect, it } from 'vitest';
import type { BlobWant, DocCoverage } from '../../../../shared/collab/hosting.js';
import type { ProjectContent } from '../content.js';
import { HostingWorld } from './world.js';

/**
 * Package 7C on the simulator: the preflight refuses a destination that cannot hold the project's files, with the reason,
 * before any change pauses; and recovery's inspection reports each document's coverage on this device and the files
 * known missing. The installations' documents and files are stand-ins here (the real store's are exercised by
 * content.test.ts on real engines).
 */

const BIG: BlobWant = { hash: 'a'.repeat(64), length: 50 * 1024 * 1024, ref: 'artifact:x:y' };

function stand(o: { held?: BlobWant[]; notHeld?: Array<{ hash: string; ref: string }>; free?: number; docs?: Array<{ docId: string; path: string; coverage: DocCoverage | null; checkpointSeq: number | null }> }): ProjectContent {
  return {
    documents: () => o.docs ?? [],
    coverage: () => null,
    pagesFor: () => [],
    takePage: () => ({ ok: true }),
    applyStaged: () => undefined,
    contents: async () => ({ held: o.held ?? [], notHeld: o.notHeld ?? [] }),
    lacking: async (wants) => wants.map((w) => w.hash),
    freeBytes: () => o.free ?? 0,
    chunkHashes: async () => [],
    readChunk: async () => new Uint8Array(0),
    receive: async () => { throw new Error('not in this test'); },
    hasAll: async () => false,
  };
}

async function world(seed: string, contentFor: (name: string) => ProjectContent | null) {
  const w = new HostingWorld(seed);
  w.contentFor = contentFor;
  const owner = w.person('Owner');
  w.addDevice(owner);
  w.create('A', owner);
  await w.second('B', owner, 1, 'A');
  await w.ready('B');
  return w;
}

describe('documents and files in the preflight and in recovery', () => {
  it('refuses a destination that lacks the space for the files it would have to fetch, with the reason, and pauses nothing', { timeout: 60_000 }, async () => {
    const w = await world('content-preflight', (name) => (name === 'A' ? stand({ held: [BIG] }) : stand({ free: 10 * 1024 * 1024 })));
    const A = w.get('A'), B = w.get('B');
    const r = await w.drive(A.hn.moveTo(B.node.localPeer));
    expect(r).toMatchObject({ ok: false, code: 'not-ready' });
    expect(r.detail).toMatch(/needs 40 MB more free space/);
    // nothing paused: the host takes changes as before
    expect(w.declare('A', 'still open')).toMatchObject({ kind: 'outcome', outcome: { status: 'accepted' } });
  });

  it('reports per-document coverage and the files known missing before a recovery', { timeout: 60_000 }, async () => {
    const docs = [
      { docId: `doc_${'1'.repeat(32)}`, path: 'held.md', coverage: { docId: `doc_${'1'.repeat(32)}`, epoch: 1, snapshotSeq: 0, lastSeq: 9, entries: 9, digest: 'b'.repeat(64) }, checkpointSeq: 7 },
      { docId: `doc_${'2'.repeat(32)}`, path: 'short.md', coverage: { docId: `doc_${'2'.repeat(32)}`, epoch: 1, snapshotSeq: 0, lastSeq: 3, entries: 3, digest: 'c'.repeat(64) }, checkpointSeq: 5 },
      { docId: `doc_${'3'.repeat(32)}`, path: 'never.md', coverage: null, checkpointSeq: null },
    ];
    const w = await world('content-recovery', (name) => (name === 'B' ? stand({ docs, notHeld: [{ hash: 'd'.repeat(64), ref: 'artifact:a:b' }] }) : null));
    const A = w.get('A'), B = w.get('B');
    expect(A.hn.chooseStandby(B.node.localPeer)).toMatchObject({ ok: true });
    await w.net.settle(() => A.hn.status().standby.missing === 0 && A.hn.status().standby.state === 'current', 30_000);
    w.kill('A');
    const report = await B.hn.inspectRecovery();
    expect(report.canRecover).toBe(true);
    expect(report.documents).toEqual([
      { docId: docs[0]!.docId, path: 'held.md', held: { epoch: 1, lastSeq: 9, entries: 9 }, checkpointSeq: 7, knownMissing: false },
      { docId: docs[1]!.docId, path: 'short.md', held: { epoch: 1, lastSeq: 3, entries: 3 }, checkpointSeq: 5, knownMissing: true },
      { docId: docs[2]!.docId, path: 'never.md', held: null, checkpointSeq: null, knownMissing: true },
    ]);
    expect(report.content).toMatchObject({ referenced: 1, missing: 1 });
  });
});
