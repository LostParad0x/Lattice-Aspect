import { describe, expect, it } from 'vitest';
import { hostingExt } from '../../core/commands-hosting.js';
import { HostingWorld } from './world.js';

/**
 * Package 7A: the standby replica and "Move hosting" between three installations on the simulated network (fake clock,
 * in-memory stores that survive restarts). The owner's desktop A hosts; B is the owner's laptop (the standby, then the
 * destination); C is a collaborator's device that keeps working throughout.
 */

async function threeDevices(seed: string) {
  const w = new HostingWorld(seed);
  const owner = w.person('Owner'), guest = w.person('Guest');
  w.addDevice(owner);
  w.create('A', owner);
  await w.second('B', owner, 1, 'A');
  await w.join('C', guest, 'contributor', 'A');
  await w.ready('B');
  return { w, owner, guest };
}

describe('the standby replica', () => {
  it('keeps the whole log, shows its health, and the host keeps accepting while it is away, saying durability is reduced', { timeout: 60_000 }, async () => {
    const { w } = await threeDevices('standby');
    const A = w.get('A'), B = w.get('B');
    expect(A.hn.status()).toMatchObject({ role: 'host', durability: 'reduced', standby: { state: 'none' } });
    expect(A.hn.chooseStandby(B.node.localPeer)).toMatchObject({ ok: true });
    for (let n = 0; n < 5; n++) w.declare('C', `doc ${n}`);
    await w.net.settle(() => A.hn.status().standby.state === 'current' && A.hn.status().standby.missing === 0, 30_000);
    expect(A.hn.status()).toMatchObject({ durability: 'full', standby: { state: 'current', missing: 0, deviceId: B.node.localPeer } });
    expect(B.hn.status().role).toBe('standby');
    // the standby's copy is the host's log, event for event
    expect(B.logStore.readEvents(0, 1000)).toEqual(A.logStore.readEvents(0, 1000));

    // the fourth fact: B is the host person's own other device, so its accepted commands are told standby-replicated
    const mine = B.hn.replica!.submit('resource.declare', { resourceId: w.id('r'), kind: 'doc', name: 'from the laptop', scopeId: 'project' });
    await w.net.settle(() => B.hn.replica!.status().commands.find((c) => c.commandKey === mine.commandKey)?.standby === true, 30_000);
    // the collaborator is never told (whether the standby holds something depends on activity they may not see)
    const theirs = w.declare('C', 'from the guest') as { commandKey: string };
    await w.net.settle(() => w.get('C').hn.replica!.status().commands.find((c) => c.commandKey === theirs.commandKey)?.standby === null, 30_000);
    expect(w.get('C').hn.replica!.status().commands.find((c) => c.commandKey === theirs.commandKey)).toMatchObject({ durability: 'accepted', standby: null });

    w.kill('B');
    await w.net.run(12_000);
    expect(A.hn.status()).toMatchObject({ durability: 'reduced', standby: { state: 'absent' } });
    const r = w.declare('C', 'while the standby is away');
    await w.net.settle(() => w.get('C').hn.replica!.commands.every((c) => c.durability === 'accepted'), 30_000);
    expect(r).toBeTruthy();
    expect(A.hn.status().standby.missing).toBeGreaterThan(0);
  });

  it('a device whose person does not hold every scope cannot be chosen', async () => {
    const { w, guest } = await threeDevices('standby-refused');
    const r = w.get('A').hn.chooseStandby(guest.devices[0]!.deviceId);
    expect(r.ok).toBe(false);
    expect(r.code).toBe('not-allowed');
  });
});

describe('moving hosting', () => {
  it('moves from A to B with C connected: one host at every moment, nothing accepted lost or twice, C follows, A stays retired after a restart', { timeout: 120_000 }, async () => {
    const { w } = await threeDevices('move-plain');
    const A = w.get('A'), B = w.get('B'), C = w.get('C');
    for (let n = 0; n < 4; n++) w.declare('C', `before ${n}`);
    await w.net.settle(() => C.hn.replica!.commands.every((c) => c.durability === 'accepted'), 30_000);
    const moved = await w.drive(A.hn.moveTo(B.node.localPeer));
    expect(moved).toMatchObject({ ok: true });
    // editors keep composing during the move; their changes wait and go to the new host
    const during = [0, 1, 2].map((n) => (w.declare('C', `during ${n}`) as { commandKey: string }).commandKey);
    await w.net.settle(() => B.hn.role === 'host' && A.hn.role === 'retired' && C.hn.replica?.state === 'connected' && C.hn.replica.hostPeer === B.node.localPeer, 60_000);
    await w.net.settle(() => C.hn.replica!.commands.every((c) => c.durability === 'accepted'), 30_000);
    // they were held by the barrier and accepted by the new host, in its epoch
    for (const key of during) {
      const e = B.logStore.readEvents(0, 1000).find((x) => x.commandKey?.startsWith(`${key}#`));
      expect(e?.epoch).toBe(2);
    }
    for (let n = 0; n < 2; n++) w.declare('C', `after ${n}`);
    await w.net.settle(() => C.hn.replica!.commands.every((c) => c.durability === 'accepted'), 30_000);

    expect(w.twoHosts).toEqual([]);
    expect(w.host().name).toBe('B');
    const state = B.hn.host!.state;
    expect(state.authority).toMatchObject({ epoch: 2, hostDeviceId: B.node.localPeer });
    expect(hostingExt(state).retired).toEqual([expect.objectContaining({ deviceId: A.node.localPeer, epoch: 1 })]);
    // every command of C accepted exactly once, in the new host's log
    const counts = w.keyCounts('B');
    for (const c of C.hn.replica!.commands) expect(counts.get(c.key)).toBe(1);
    expect(C.hn.replica!.commands.filter((c) => c.type === 'resource.declare').length).toBe(9);
    // the old host, restarted, is retired: its own log names B, refuses anything, and it follows B
    w.restart('A');
    await w.net.settle(() => w.get('A').hn.replica?.state === 'connected', 30_000);
    expect(w.get('A').hn.role).toBe('retired');
    expect(w.get('A').hn.host).toBeNull();
    expect(w.host().name).toBe('B');
  });
});
