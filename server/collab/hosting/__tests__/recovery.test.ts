import { describe, expect, it } from 'vitest';
import { hostingExt } from '../../core/commands-hosting.js';
import { HostingWorld } from './world.js';

/**
 * Package 7A, recovery after a lost host (BRIEF.md 13.4). The owner's desktop A hosts and is lost; the owner's laptop B
 * holds the standby replica. Nothing promotes itself however long A is silent. The owner recovers the project from B's
 * replica: a new incarnation of the lineage, said to be a recovered continuation. The collaborator's device C must
 * recognise it; its work that may have reached A is shown to check, never sent into the new lineage by itself; its work
 * never sent goes to the new host. When A returns, it checks the owner's signed recovery, stops hosting, and what it kept
 * accepting after B's last event becomes reconciliation input that a person accepts or dismisses item by item: the two
 * histories are never merged silently.
 */

describe('recovering a project from its standby after the host is lost', () => {
  it('makes a recovered continuation, members recognise it, and the returning host\'s extra work is reconciliation input', { timeout: 60_000 }, async () => {
    const w = new HostingWorld('recovery');
    const owner = w.person('Owner'), guest = w.person('Guest');
    w.addDevice(owner);
    const A = w.create('A', owner);
    const B = await w.second('B', owner, 1, 'A');
    const C = await w.join('C', guest, 'contributor', 'A');
    await w.ready('B');
    expect(A.hn.chooseStandby(B.node.localPeer)).toMatchObject({ ok: true });
    for (let n = 0; n < 5; n++) w.declare('C', `shared ${n}`);
    await w.net.settle(() => C.hn.replica!.commands.every((c) => c.durability === 'accepted') && A.hn.status().standby.missing === 0, 30_000);
    const replicated = w.head('B');

    // the standby is cut off; A keeps accepting the guest's work, which B never receives
    w.net.partition(A.node.localPeer, B.node.localPeer);
    const divergent = [0, 1, 2].map((n) => (w.declare('C', `only on A ${n}`) as { commandKey: string }).commandKey);
    await w.net.settle(() => C.hn.replica!.commands.every((c) => c.durability === 'accepted'), 30_000);
    expect(w.head('A').seq).toBe(replicated.seq + 3);
    expect(A.hn.status()).toMatchObject({ durability: 'full' });

    // one more of the guest's changes reaches A, which is lost before it answers: "sent", no answer
    w.net.filter = (m) => !(m.from === A.node.localPeer && m.to === C.node.localPeer);
    const unanswered = (w.declare('C', 'sent as A was lost') as { commandKey: string }).commandKey;
    await w.net.run(300);
    w.net.filter = null;
    w.kill('A');
    // and one composed while there is no host: saved on the device, never sent
    await w.net.run(1000);
    const neverSent = (w.declare('C', 'composed with no host') as { commandKey: string }).commandKey;

    // silence for ten minutes: nothing promotes itself
    await w.net.run(10 * 60_000);
    expect(B.hn.role).toBe('replica');
    expect(B.hn.host).toBeNull();

    // "Recover this project from this replica": checked and reported before anything is done
    const report = await B.hn.inspectRecovery();
    expect(report).toMatchObject({ canRecover: true, integrity: 'verified', coverage: 'complete', oldHostFenced: false, lastConfirmed: { seq: replicated.seq, hash: replicated.hash, epoch: 1 } });
    const oldIncarnation = report.lastConfirmed!.incarnationId;
    const recovered = B.hn.recover();
    expect(recovered.ok).toBe(true);
    if (!recovered.ok) return;
    expect(B.hn.role).toBe('host');
    const state = B.hn.host!.state;
    expect(state.authority).toMatchObject({ incarnationId: recovered.incarnationId, epoch: 2, hostDeviceId: B.node.localPeer });
    expect(state.authority.incarnationId).not.toBe(oldIncarnation);
    expect(hostingExt(state).lineage).toEqual([expect.objectContaining({ incarnationId: oldIncarnation, seq: replicated.seq, fenced: false, recoveredOn: B.node.localPeer })]);
    expect(B.hn.status()).toMatchObject({ role: 'recovered', recovered: { from: A.node.localPeer, fenced: false } });

    // the guest's device is pointed at the laptop; the new lineage waits for its person
    const c = () => C.hn.replica!;
    expect(C.hn.repoint({ peerId: B.node.localPeer, addrs: [B.address] })).toMatchObject({ ok: true });
    await w.net.settle(() => c().state === 'recovered', 30_000);
    expect(c().offeredAuthority).toMatchObject({ incarnationId: recovered.incarnationId });
    expect(C.hn.recognise(recovered.incarnationId)).toMatchObject({ ok: true });
    await w.net.settle(() => c().state === 'connected' && c().commands.every((x) => ['accepted', 'rejected', 'reconcile'].includes(x.durability)), 30_000);
    // what may have reached the lost host is shown to check; what was never sent went to the new host
    expect(c().commands.find((x) => x.key === unanswered)).toMatchObject({ durability: 'reconcile', reason: { code: 'stale-incarnation' } });
    expect(c().commands.find((x) => x.key === neverSent)?.durability).toBe('accepted');
    expect(w.keyCounts('B').get(neverSent)).toBe(1);
    expect(w.keyCounts('B').get(unanswered)).toBeUndefined();
    // the work only A accepted is not in the recovered history
    for (const k of divergent) expect(w.keyCounts('B').get(k)).toBeUndefined();

    // the old host returns, still believing it hosts the old lineage; the recovered host reaches it with the owner's proof
    w.net.healAll();
    w.boot('A');
    const a = () => w.get('A').hn;
    const back = w.net.clock.now;
    await w.net.settle(() => a().role === 'superseded' && B.hn.status().reconcile.pending > 0, 30_000);
    expect(a().host).toBeNull();
    expect(a().status().superseded).toMatchObject({ by: recovered.incarnationId });
    // never two hosts of one incarnation; the old lineage's host stopped within one notice interval of returning
    expect(w.twoHosts).toEqual([]);
    expect(w.twoLineages.every((t) => t >= back && t <= back + 6000)).toBe(true);
    // what A accepted after B's last event: the three, and the unanswered one it did take
    const items = B.hn.reconcileItems();
    expect(items.map((i) => i.seq)).toEqual([replicated.seq + 1, replicated.seq + 2, replicated.seq + 3, replicated.seq + 4]);
    expect(items.every((i) => i.status === 'pending' && i.incarnationId === oldIncarnation && i.type === 'resource.declare')).toBe(true);
    expect(items[0]!.actor.personId).toBe(guest.key.personId);
    // nothing of it is in the recovered log until a person accepts it
    const headBefore = B.hn.host!.state.head.seq;
    expect(B.hn.decideReconcile(items[0]!.id, true)).toMatchObject({ ok: true, item: { status: 'accepted', outcome: { status: 'accepted' } } });
    expect(B.hn.decideReconcile(items[1]!.id, false)).toMatchObject({ ok: true, item: { status: 'dismissed', outcome: null } });
    expect(B.hn.decideReconcile(items[1]!.id, true)).toMatchObject({ ok: false });
    expect(B.hn.host!.state.head.seq).toBe(headBefore + 1);
    expect(B.hn.status().reconcile).toEqual({ pending: 2, decided: 2 });

    // a restarted superseded host stays superseded; its person may join the recovered continuation
    w.restart('A');
    expect(a().role).toBe('superseded');
    expect(a().joinRecovered()).toMatchObject({ ok: true });
    await w.net.settle(() => a().replica?.state === 'connected', 30_000);
    expect(a().replica!.authority).toMatchObject({ incarnationId: recovered.incarnationId });
    expect(w.host().name).toBe('B');
  });

  it('refuses a recovery from a device that holds no replica, and from a person who may not manage hosting', { timeout: 60_000 }, async () => {
    const w = new HostingWorld('recovery-refused');
    const owner = w.person('Owner'), guest = w.person('Guest');
    const A = w.create('A', owner);
    const C = await w.join('C', guest, 'maintainer', 'A');
    expect(await C.hn.inspectRecovery()).toMatchObject({ canRecover: false, integrity: 'empty' });
    expect(C.hn.recover()).toMatchObject({ ok: false });
    // a maintainer who manages members may hold the standby (they see everything) but not recover without the owner's
    // hosting permission
    expect(A.hn.host!.submitLocal('member.grant.set', { personId: guest.key.personId, capability: 'members.manage', granted: true })).toMatchObject({ kind: 'outcome', outcome: { status: 'accepted' } });
    await w.ready('C');
    expect(A.hn.chooseStandby(C.node.localPeer)).toMatchObject({ ok: true });
    await w.net.settle(() => A.hn.status().standby.state === 'current' && A.hn.status().standby.missing === 0, 30_000);
    w.kill('A');
    const report = await C.hn.inspectRecovery();
    expect(report).toMatchObject({ canRecover: false, integrity: 'verified' });
    expect(report.reasons.join(' ')).toMatch(/owner/);
    expect(C.hn.recover()).toMatchObject({ ok: false });
    expect(C.hn.role).toBe('replica');
  });
});
