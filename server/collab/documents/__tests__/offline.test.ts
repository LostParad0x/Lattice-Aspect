import { afterEach, describe, expect, it } from 'vitest';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import { freePort } from '../../binding/__tests__/harness.js';
import { Caps, DocEngine, LOOPBACK_LAN, converge, docsOffline, memberSees, shared, stopAll, waitFor } from './harness.js';

/**
 * Edits made while engines are apart (package 4C): A14 (both edit while disconnected, both restart, then reconnect:
 * authorised edits converge, pending state is honest throughout) and A15 (rename and delete while the other engine
 * edits offline: the identity holds, a deleted document offers restore or keep as draft, nothing is resurrected).
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 6: the host, the member, the member again and the host again
 * in the first test, the host and the member in the second), no engine process, every engine stopped in afterEach even
 * on failure, each test limited by its timeout, only 127.0.0.1 listened on, nearby discovery a stand-in that sends
 * nothing.
 */

const caps = new Caps(6);
afterEach(async () => { await stopAll(); }, 30_000);

describe('edits made apart', () => {
  it('both edit while disconnected, both restart, then reconnect: the edits converge and the pending state is honest throughout (A14)', { timeout: 150_000 }, async () => {
    const port = await freePort();
    const listen = `/ip4/127.0.0.1/tcp/${port}`;
    const { host, member, projectId, ownerDev, guestDev, hostRoot, memberRoot } = await shared(caps, { hostListen: listen });
    const pid = projectId as SharedProjectId;
    const doc = await host.ok('doc.create', { projectId: pid, path: 'shared.md', text: 'start\n' });
    await memberSees(member, projectId, doc.docId);
    await member.ok('doc.edit', { projectId: pid, docId: doc.docId, edits: [{ from: 0, to: 0, insert: 'online ' }] });
    await converge(host, member, projectId, doc.docId, (t) => t === 'online start\n');

    // the host goes away; the member edits on its own and says honestly that its work waits
    await host.stop();
    await member.ok('doc.edit', { projectId: pid, docId: doc.docId, edits: [{ from: 0, to: 0, insert: 'm1 ' }] });
    await member.ok('doc.edit', { projectId: pid, docId: doc.docId, edits: [{ from: 'm1 online start'.length, to: 'm1 online start'.length, insert: ' m2' }] });
    expect(await member.ok('doc.state', { projectId: pid, docId: doc.docId })).toMatchObject({ sync: 'pending-sync', pending: 2 });

    // the member restarts with its work unsent: it is still there, and still said to be waiting
    await member.stop();
    const member2 = await DocEngine.start('member-2', memberRoot, caps);
    await member2.ok('net.configure', LOOPBACK_LAN);
    await member2.provide(guestDev);
    await waitFor(() => { try { return member2.replicaDocs(projectId).record(doc.docId as never) !== null; } catch { return false; } }, 10_000, 'the member reopened its documents');
    expect(await member2.text(projectId, doc.docId)).toBe('m1 online start m2\n');
    expect(await member2.ok('doc.state', { projectId: pid, docId: doc.docId })).toMatchObject({ sync: 'pending-sync', pending: 2 });
    await member2.ok('doc.edit', { projectId: pid, docId: doc.docId, edits: [{ from: 0, to: 0, insert: 'm3 ' }] });
    expect(await member2.ok('doc.state', { projectId: pid, docId: doc.docId })).toMatchObject({ pending: 3 });

    // the host restarts at the same address and edits before the member is back
    const host2 = await DocEngine.start('host-2', hostRoot, caps);
    await host2.ok('net.configure', { ...LOOPBACK_LAN, lan: { listen: [listen], allowWildcard: false } });
    await host2.provide(ownerDev);
    await waitFor(() => { try { return host2.hostDocs(projectId).record(doc.docId as never) !== null; } catch { return false; } }, 10_000, 'the host reopened its documents');
    const before = await host2.text(projectId, doc.docId);
    expect(before).toBe('online start\n');
    await host2.ok('doc.edit', { projectId: pid, docId: doc.docId, edits: [{ from: before.length, to: before.length, insert: 'host-offline\n' }] });

    // the member reconnects on its own: every change of both is in, once, and nothing waits
    const text = await converge(host2, member2, projectId, doc.docId, (t) => t.includes('host-offline') && t.includes('m3 ') && t.includes(' m2'), 40_000);
    for (const piece of ['m3 ', 'm1 ', 'online ', ' m2', 'host-offline']) expect(text.split(piece).length - 1).toBe(1);
    await waitFor(() => { const d = member2.replicaDocs(projectId).list().find((x) => x.docId === doc.docId); return d?.pending === 0 && d.sync === 'accepted'; }, 10_000, 'nothing pending');
    expect(await member2.ok('doc.state', { projectId: pid, docId: doc.docId })).toMatchObject({ sync: 'accepted', pending: 0 });
  });

  it('rename and delete while the other edits offline: the identity holds, the delete offers restore or keep as draft, and nothing comes back by itself (A15)', { timeout: 120_000 }, async () => {
    const { host, member, projectId } = await shared(caps);
    const pid = projectId as SharedProjectId;
    const renamed = await host.ok('doc.create', { projectId: pid, path: 'draft.md', text: 'to be renamed\n' });
    const deleted = await host.ok('doc.create', { projectId: pid, path: 'old.md', text: 'to be deleted\n' });
    await memberSees(member, projectId, renamed.docId);
    await memberSees(member, projectId, deleted.docId);
    for (const d of [renamed.docId, deleted.docId]) await member.ok('doc.edit', { projectId: pid, docId: d, edits: [{ from: 0, to: 0, insert: '' }, { from: 0, to: 0, insert: '> ' }] });
    await converge(host, member, projectId, deleted.docId, (t) => t.startsWith('> '));
    await converge(host, member, projectId, renamed.docId, (t) => t.startsWith('> '));

    // the member's documents go offline; it keeps editing both
    const online = docsOffline(member, projectId);
    await member.ok('doc.edit', { projectId: pid, docId: renamed.docId, edits: [{ from: 0, to: 0, insert: 'offline-a ' }] });
    await member.ok('doc.edit', { projectId: pid, docId: deleted.docId, edits: [{ from: 0, to: 0, insert: 'offline-b ' }] });
    // meanwhile the host renames one and deletes the other
    await host.ok('doc.rename', { projectId: pid, docId: renamed.docId, path: 'final.md' });
    await host.ok('doc.delete', { projectId: pid, docId: deleted.docId });

    online();
    // the renamed document keeps its id; the offline edit lands in it under its new path
    await converge(host, member, projectId, renamed.docId, (t) => t.startsWith('offline-a '));
    await waitFor(() => member.replicaDocs(projectId).record(renamed.docId as never)?.path === 'final.md', 10_000, 'the rename reached the member');
    // the deleted one stays deleted: the offline edit becomes a draft offering restore or keep, and is not applied
    await waitFor(() => member.replicaDocs(projectId).listDrafts().some((d) => d.docId === deleted.docId), 10_000, 'the draft');
    const draft = member.replicaDocs(projectId).listDrafts().find((d) => d.docId === deleted.docId)!;
    expect(draft).toMatchObject({ reason: 'deleted', choice: 'restore-or-keep-draft' });
    expect(host.hostDocs(projectId).record(deleted.docId as never)!.state).toBe('deleted');
    expect(host.hostDocs(projectId).session(deleted.docId as never)!.text()).toBe('> to be deleted\n');
    // the refused change left a placeholder (no text) at the head of the outbox: it waits, it is not sent over and over
    const pushed = member.replicaDocs(projectId).counters.pushed;
    await new Promise((r) => setTimeout(r, 800));
    expect(member.replicaDocs(projectId).counters.pushed - pushed).toBeLessThanOrEqual(2);
    expect(host.hostDocs(projectId).record(deleted.docId as never)!.state).toBe('deleted');
    expect(await member.ok('doc.state', { projectId: pid, docId: deleted.docId })).toMatchObject({ state: 'deleted', pending: 0 });

    // only the person's choice restores it, with their offline edit
    const r = await member.ok('doc.draft.resolve', { projectId: pid, draftId: draft.id, choice: 'restore' });
    if (!r.done) {
      // a member's restore is accepted at the host first; the draft is applied once the document is live here again
      expect(r.code).toBe('waiting-for-restore');
      await waitFor(() => member.replicaDocs(projectId).record(deleted.docId as never)?.state === 'live', 10_000, 'the restore reached the member');
      expect((await member.ok('doc.draft.resolve', { projectId: pid, draftId: draft.id, choice: 'restore' })).done).toBe(true);
    }
    const restored = await converge(host, member, projectId, deleted.docId, (t) => t.startsWith('offline-b '));
    expect(restored).toBe('offline-b > to be deleted\n');
    expect(host.hostDocs(projectId).record(deleted.docId as never)!.state).toBe('live');
  });
});
