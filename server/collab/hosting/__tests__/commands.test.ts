import { describe, expect, it } from 'vitest';
import { hostingExt } from '../../core/commands-hosting.js';
import { ProjectLog } from '../../core/log.js';
import { addDevice, as, brief, opaque, team } from '../../core/__tests__/fixtures.js';

/**
 * Package 7A: the hosting command types in the core's log (core/commands-hosting.ts), on the core's own harness: who may
 * pick the standby and start a move, that only the host fences itself and only at its head, that the fence is the log's
 * own state (a reopened old host refuses everything), and that a recovery is taken only on the device holding the copy.
 */

function withLaptop(seed: string) {
  const t = team(seed);
  const laptop = addDevice(t.people.owner, t.random, t.h.now);
  const L = { ...as(t.people.owner), device: laptop };
  // the laptop acts once, so the log knows the device
  expect(brief(t.h.send(L, 'hosting.device.ready', { addrs: ['/ip4/192.0.2.7/tcp/4000'] }))).toBe('accepted');
  return { ...t, L };
}

const moveId = (n: string) => `mv_${opaque(n).slice(-32)}`;

describe('hosting commands in the log', () => {
  it('lets only a person with hosting.manage pick an eligible standby and start a move', () => {
    const { h, who, L } = withLaptop('cmd-who');
    expect(brief(h.send(who.contributor, 'hosting.standby.set', { deviceId: L.device.deviceId }))).toBe('rejected:not-allowed');
    expect(brief(h.send(who.maintainer, 'hosting.move.begin', { moveId: moveId('m0'), to: L.device.deviceId, addrs: [] }))).toBe('rejected:not-allowed');
    // a device whose person cannot receive every event cannot hold the project
    expect(brief(h.send(who.owner, 'hosting.standby.set', { deviceId: who.viewer.device.deviceId }))).toBe('rejected:not-allowed');
    expect(brief(h.send(who.owner, 'hosting.standby.set', { deviceId: who.owner.device.deviceId }))).toBe('rejected:not-allowed');
    expect(brief(h.send(who.owner, 'hosting.standby.set', { deviceId: L.device.deviceId }))).toBe('accepted');
    expect(brief(h.send(who.owner, 'hosting.move.begin', { moveId: moveId('m1'), to: L.device.deviceId, addrs: [] }))).toBe('accepted');
    expect(brief(h.send(who.owner, 'hosting.move.begin', { moveId: moveId('m2'), to: L.device.deviceId, addrs: [] }))).toBe('rejected:exists');
    expect(hostingExt(h.log.state!).move).toMatchObject({ moveId: moveId('m1'), to: L.device.deviceId, from: who.owner.device.deviceId });
  });

  it('takes the fence only from the host itself, for the move in progress, at its head and the next epoch; then refuses everything, also reopened', () => {
    const { h, who, L, state } = withLaptop('cmd-fence');
    expect(brief(h.send(who.owner, 'hosting.move.begin', { moveId: moveId('m1'), to: L.device.deviceId, addrs: ['/ip4/192.0.2.7/tcp/4000'] }))).toBe('accepted');
    const head = () => ({ seq: state().head.seq, hash: state().head.hash! });
    const transfer = (over: Record<string, unknown> = {}) => ({ moveId: moveId('m1'), from: who.owner.device.deviceId, to: L.device.deviceId, incarnationId: h.incarnationId, nextEpoch: 2, checkpoint: head(), addrs: [], ...over });
    // another device of the owner is not the host
    expect(brief(h.send(L, 'hosting.transfer', transfer()))).toBe('rejected:not-allowed');
    expect(brief(h.send(who.owner, 'hosting.transfer', transfer({ nextEpoch: 3 })))).toBe('rejected:invalid-payload');
    expect(brief(h.send(who.owner, 'hosting.transfer', transfer({ moveId: moveId('other') })))).toBe('rejected:not-allowed');
    expect(brief(h.send(who.owner, 'hosting.transfer', transfer({ checkpoint: { seq: 1, hash: 'a'.repeat(64) } })))).toBe('rejected:revision-conflict');
    expect(brief(h.send(who.owner, 'hosting.transfer', transfer()))).toBe('accepted');
    expect(state().authority).toMatchObject({ epoch: 2, hostDeviceId: L.device.deviceId, incarnationId: h.incarnationId });
    expect(hostingExt(state()).move).toBeNull();
    expect(hostingExt(state()).retired).toEqual([expect.objectContaining({ deviceId: who.owner.device.deviceId, epoch: 1 })]);
    // the old host's log refuses every command now, in the old epoch and the new one, and after a restart
    expect(brief(h.send(who.contributor, 'resource.declare', { resourceId: opaque('r1'), kind: 'doc', name: 'x', scopeId: 'project' }))).toBe('refused:stale-epoch');
    expect(brief(h.send(who.contributor, 'resource.declare', { resourceId: opaque('r2'), kind: 'doc', name: 'x', scopeId: 'project' }, { authorityEpoch: 2 }))).toBe('refused:not-host');
    h.reopen();
    expect(h.log.readOnlyReason).toBeNull();
    expect(brief(h.send(who.owner, 'resource.declare', { resourceId: opaque('r3'), kind: 'doc', name: 'x', scopeId: 'project' }, { authorityEpoch: 2 }))).toBe('refused:not-host');
    // the new host, opening the same log as itself, takes the next epoch's commands and refuses the old epoch's
    const onLaptop = ProjectLog.open(h.store, { localDeviceId: L.device.deviceId });
    h.log = onLaptop;
    expect(brief(h.send(who.contributor, 'resource.declare', { resourceId: opaque('r4'), kind: 'doc', name: 'x', scopeId: 'project' }, { authorityEpoch: 2 }))).toBe('accepted');
    expect(brief(h.send(who.contributor, 'resource.declare', { resourceId: opaque('r5'), kind: 'doc', name: 'x', scopeId: 'project' }))).toBe('refused:stale-epoch');
  });

  it('cancels a move before its fence, by the owner or the host', () => {
    const { h, who, L } = withLaptop('cmd-cancel');
    expect(brief(h.send(who.owner, 'hosting.move.begin', { moveId: moveId('m1'), to: L.device.deviceId, addrs: [] }))).toBe('accepted');
    expect(brief(h.send(who.contributor, 'hosting.move.cancel', { moveId: moveId('m1'), reason: 'no' }))).toBe('rejected:not-allowed');
    expect(brief(h.send(who.owner, 'hosting.move.cancel', { moveId: moveId('m1'), reason: 'changed my mind' }))).toBe('accepted');
    expect(hostingExt(h.log.state!).move).toBeNull();
  });

  it('takes a recovery only on the device holding the copy, from its own person, naming the authority it holds; old-lineage commands are refused after', () => {
    const { h, who, L, state } = withLaptop('cmd-recover');
    const payload = (over: Record<string, unknown> = {}) => ({
      newIncarnationId: `inc_${opaque('new').slice(-32)}`, from: { incarnationId: h.incarnationId, epoch: 1, hostDeviceId: who.owner.device.deviceId },
      checkpoint: { seq: state().head.seq, hash: state().head.hash! }, fenced: false, knownMissing: 0, addrs: [], ...over,
    });
    // on the host's own log (this harness runs as the host): the host does not recover itself
    expect(brief(h.send(who.owner, 'hosting.recover', payload()))).toBe('rejected:not-allowed');
    // the laptop's copy, opened on the laptop
    h.log = ProjectLog.open(h.store, { localDeviceId: L.device.deviceId });
    // a recovery signed on another device than the one holding the copy is refused
    expect(brief(h.send(who.maintainer, 'hosting.recover', payload()))).toBe('refused:not-host');
    expect(brief(h.send(L, 'hosting.recover', payload({ checkpoint: { seq: 1, hash: 'b'.repeat(64) } })))).toBe('rejected:revision-conflict');
    expect(brief(h.send(L, 'hosting.recover', payload({ newIncarnationId: h.incarnationId })))).toBe('rejected:invalid-payload');
    expect(brief(h.send(L, 'hosting.recover', payload()))).toBe('accepted');
    expect(state().authority).toMatchObject({ incarnationId: `inc_${opaque('new').slice(-32)}`, epoch: 2, hostDeviceId: L.device.deviceId });
    expect(hostingExt(state()).lineage).toEqual([expect.objectContaining({ incarnationId: h.incarnationId, fenced: false, recoveredOn: L.device.deviceId })]);
    // a command of the old lineage is refused, as one that may need reconciling
    const r = h.send(who.contributor, 'resource.declare', { resourceId: opaque('r1'), kind: 'doc', name: 'x', scopeId: 'project' }, { authorityEpoch: 2 });
    expect(r).toMatchObject({ kind: 'refused', refusal: { code: 'stale-incarnation', reconcile: true } });
  });
});
