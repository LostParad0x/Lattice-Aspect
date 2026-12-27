import { describe, expect, it } from 'vitest';
import { World } from './sim.js';

// Package T1 (the first live run, 2026-11-22): on a member's copy the host's own device was always "not connected",
// since the host sends presence for its members' devices and never for itself. The room's "Here now", the members list
// and the administration tab on the member's PC all said the host was away while its messages arrived.

describe("a member's copy shows the host's device as connected while it is connected to the host", () => {
  it('connected while the replica is, disconnected once it is not', async () => {
    const w = new World('t1-host-presence');
    const owner = w.person('Owner'), guest = w.person('Guest');
    w.createHost(owner);
    const g = w.addReplica('guest', guest, { invitation: w.invite('contributor').text });
    await w.net.settle(() => g.session.state === 'connected');
    const hostDevice = owner.devices[0]!.deviceId;
    const hostRow = () => g.session.status().members.find((m) => m.personId === owner.key.personId)!.devices.find((d) => d.deviceId === hostDevice)!;
    expect(hostRow().connection).toBe('connected');

    w.net.down(w.hostNode.localPeer);
    await w.net.settle(() => g.session.state !== 'connected', 120_000);
    expect(hostRow().connection).toBe('disconnected');
  });
});
