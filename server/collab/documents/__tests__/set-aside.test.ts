import { afterEach, describe, expect, it } from 'vitest';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import type { DocumentId } from '../../../../shared/collab/documents.js';
import type { ProjectStore } from '../../store/project-store.js';
import { StoreUpdateLog } from '../log.js';
import { Caps, shared, stopAll } from './harness.js';

/**
 * What an open could not read back is said (package 4C, level with the document core's third fix pass): `open` never
 * throws, and what its replay set aside (`setAside()`) reaches the person as a `collab-error` notice with the code
 * `doc-set-aside` and as `setAside` in `doc.state`; the rest of the document opens.
 *
 * Caps: at most 2 libp2p nodes in this file (the host and the member), no engine process, every engine stopped in
 * afterEach even on failure, the test limited by its timeout, only 127.0.0.1 listened on.
 */

const caps = new Caps(2);
afterEach(async () => { await stopAll(); }, 30_000);

describe('a document whose log holds an entry that cannot be replayed', () => {
  it('opens with the rest, and says what was set aside in an event and in doc.state', { timeout: 60_000 }, async () => {
    const { host, projectId } = await shared(caps);
    const pid = projectId as SharedProjectId;
    const doc = await host.ok('doc.create', { projectId: pid, path: 'notes.md', text: 'kept\n' });
    expect(await host.text(projectId, doc.docId)).toBe('kept\n');
    expect(await host.ok('doc.state', { projectId: pid, docId: doc.docId })).toMatchObject({ setAside: 0 });

    // a damaged accepted entry on disk, then the document is opened again from its log
    const docs = host.hostDocs(projectId) as unknown as { d: { store: ProjectStore }; unload(id: DocumentId): void };
    const docId = doc.docId as DocumentId;
    docs.unload(docId);
    const log = new StoreUpdateLog(docs.d.store.docEntries, docId);
    const rec = host.hostDocs(projectId).record(docId)!;
    const seq = docs.d.store.docEntries.lastSeq(docId) + 1;
    log.append({ docId, epoch: rec.epoch, author: rec.clients[0]!.actor, update: new Uint8Array([1, 1, 200, 1, 0, 4, 1, 9]), seq });

    expect(await host.text(projectId, doc.docId)).toBe('kept\n');
    expect(await host.ok('doc.state', { projectId: pid, docId: doc.docId })).toMatchObject({ setAside: 1 });
    expect(host.events.some((e) => (e as { event?: string; code?: string }).event === 'collab-error' && (e as { code?: string }).code === 'doc-set-aside')).toBe(true);
  });
});
