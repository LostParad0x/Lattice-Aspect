import { describe, expect, it } from 'vitest';
import { own } from '../../core/maps.js';
import { HostingWorld } from './world.js';

/**
 * Package 7A, offline work and reconnect (BRIEF.md 13.1) across a move: a collaborator's device is cut off before hosting
 * moves, keeps working, and comes back to the old host's address after the move. The old host tells it where hosting
 * went; on reconnect its device and the new authority are checked, its queued commands are signed for the new epoch and
 * judged against current membership and access: the allowed ones are accepted once, the others are refused and kept as
 * drafts with their content, and an offline edit of something restricted meanwhile changes nothing.
 */

describe('offline work across a move', () => {
  it('admits or refuses an offline device\'s queued work at the new host, keeping drafts and never reviving restricted material', { timeout: 60_000 }, async () => {
    const w = new HostingWorld('offline-move');
    const owner = w.person('Owner'), guest = w.person('Guest');
    w.addDevice(owner);
    const A = w.create('A', owner);
    const B = await w.second('B', owner, 1, 'A');
    const C = await w.join('C', guest, 'contributor', 'A');
    await w.ready('B');
    // something the guest can see now
    const secretDoc = w.id('r');
    C.hn.replica!.submit('resource.declare', { resourceId: secretDoc, kind: 'doc', name: 'Plans.md', scopeId: 'project' });
    await w.net.settle(() => C.hn.replica!.commands.every((c) => c.durability === 'accepted'), 30_000);
    await w.net.settle(() => C.hn.replica!.copy!.resources.some((r) => r.id === secretDoc), 30_000);

    // the guest's device goes offline (cut off from the host), and keeps working
    w.net.partition(C.node.localPeer, A.node.localPeer);
    await w.net.run(1000);
    const ok1 = C.hn.replica!.submit('resource.declare', { resourceId: w.id('r'), kind: 'doc', name: 'Offline one.md', scopeId: 'project' });
    const ok2 = C.hn.replica!.submit('resource.declare', { resourceId: w.id('r'), kind: 'doc', name: 'Offline two.md', scopeId: 'project' });
    const notAllowed = C.hn.replica!.submit('hosting.standby.set', { deviceId: B.node.localPeer });
    const revive = C.hn.replica!.submit('resource.update', { resourceId: secretDoc, name: 'Plans (edited offline).md' });
    expect([ok1, ok2, notAllowed, revive].map((s) => s.durability)).toEqual(['local', 'local', 'local', 'local']);
    expect(C.hn.replica!.status().pending).toEqual({ saved: 4, sent: 0 });

    // meanwhile the owner restricts that document to a scope the guest does not hold
    const scope = w.id('scope');
    expect(A.hn.host!.submitLocal('scope.set', { scopeId: scope, label: 'Owners only', restricted: true, overrides: [] })).toMatchObject({ kind: 'outcome', outcome: { status: 'accepted' } });
    expect(A.hn.host!.submitLocal('resource.update', { resourceId: secretDoc, scopeId: scope })).toMatchObject({ kind: 'outcome', outcome: { status: 'accepted' } });

    // and moves hosting to the laptop
    expect((await w.drive(A.hn.moveTo(B.node.localPeer))).ok).toBe(true);
    await w.net.settle(() => B.hn.role === 'host' && A.hn.role === 'retired', 60_000);

    // the guest's device restarts while still offline: the pending work is still pending, honestly
    w.restart('C');
    await w.net.run(1000);
    expect(w.get('C').hn.replica!.status().pending).toEqual({ saved: 4, sent: 0 });

    // it comes back to the old host's address; the old host says where hosting went
    w.net.heal(C.node.localPeer, A.node.localPeer);
    const c = () => w.get('C').hn.replica!;
    await w.net.settle(() => c().state === 'connected' && c().hostPeer === B.node.localPeer && c().commands.every((x) => ['accepted', 'rejected', 'reconcile'].includes(x.durability)), 60_000);
    expect(c().authority).toMatchObject({ epoch: 2, hostDeviceId: B.node.localPeer });

    const byKey = (k: string) => c().commands.find((x) => x.key === k)!;
    expect(byKey(ok1.commandKey).durability).toBe('accepted');
    expect(byKey(ok2.commandKey).durability).toBe('accepted');
    // refused at the new host after the membership and grant checks, and kept as a draft with what was asked
    expect(byKey(notAllowed.commandKey)).toMatchObject({ durability: 'rejected', reason: { code: 'not-allowed' }, payload: { deviceId: B.node.localPeer } });
    // the restricted document is not revived by the offline edit
    expect(byKey(revive.commandKey)).toMatchObject({ durability: 'rejected', reason: { code: 'unknown-resource' } });
    expect(own(B.hn.host!.state.resources, secretDoc)).toMatchObject({ name: 'Plans.md', scopeId: scope });
    expect(c().copy!.resources.some((r) => r.id === secretDoc)).toBe(false);
    // each accepted once
    const counts = w.keyCounts('B');
    expect(counts.get(ok1.commandKey)).toBe(1);
    expect(counts.get(ok2.commandKey)).toBe(1);
    expect(counts.get(notAllowed.commandKey)).toBeUndefined();
    expect(w.twoHosts).toEqual([]);
  });
});
