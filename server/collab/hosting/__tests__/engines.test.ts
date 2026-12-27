import { afterEach, describe, expect, it } from 'vitest';
import type { CollabBody } from '../../../../shared/collab/ipc.js';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import { Caps, TestEngine, declare, eventsPerCommand, freePort, makeDevice, makePerson, stopAll, testRoot, waitFor } from '../../binding/__tests__/harness.js';

/**
 * Package 7A on real engines: three in-process engines (the real engine host and binding, real libp2p nodes listening on
 * 127.0.0.1 only, quiet nearby discovery) move a project's hosting from A to B with C connected, through the engine ops
 * the service's routes call. Caps: at most four libp2p nodes in this file (three engines and A's restart), every engine
 * stopped in afterEach with its own time limit, and every wait bounded.
 */

const caps = new Caps(4);
afterEach(async () => { await stopAll(); }, 30_000);

const lan = (port: number): CollabBody<'net.configure'> => ({ lan: { listen: [`/ip4/127.0.0.1/tcp/${port}`], allowWildcard: false }, relays: [], relayOnly: false, rendezvous: null, grant: null });
type Status = { role: string; durability: string; standby: { state: string; missing: number | null }; authority: { epoch: number; hostDeviceId: string } | null };

describe('moving hosting between real engines', () => {
  it('moves from A to B with C connected, C follows, every command lands once, and A restarted stays retired', { timeout: 120_000 }, async () => {
    const owner = makePerson('Owner'), guest = makePerson('Guest');
    const devA = await makeDevice(owner), devB = await makeDevice(owner), devC = await makeDevice(guest);
    const [pa, pb, pc] = [await freePort(), await freePort(), await freePort()];
    const rootA = testRoot('7a-a');
    let a = await TestEngine.start('A', rootA, caps);
    const b = await TestEngine.start('B', testRoot('7a-b'), caps);
    const c = await TestEngine.start('C', testRoot('7a-c'), caps);
    await a.ok('net.configure', lan(pa));
    await b.ok('net.configure', lan(pb));
    await c.ok('net.configure', lan(pc));
    await a.provide(devA); await b.provide(devB); await c.provide(devC);
    const { projectId } = await a.ok('project.create', { name: 'Moving' });
    const pid = projectId as SharedProjectId;
    const addrsA = [`/ip4/127.0.0.1/tcp/${pa}/p2p/${devA.device.deviceId}`];

    // the owner's laptop joins from the project and its host; a collaborator joins by invitation
    await b.ok('project.join', { projectId: pid, host: { peerId: devA.device.deviceId, addrs: addrsA } });
    await waitFor(() => b.replica(pid).state === 'connected', 20_000, 'laptop connected');
    const inv = await a.ok('project.invite', { projectId: pid, role: 'contributor', internet: false });
    await c.ok('project.join', { text: inv.text });
    await waitFor(() => c.replica(pid).state === 'connected', 20_000, 'collaborator connected');
    const keys: string[] = [];
    for (let n = 0; n < 3; n++) keys.push((await c.ok('project.submit', declare(pid, `before ${n}.md`))).commandKey);
    const allAccepted = () => keys.every((k) => c.replica(pid).commands.find((x) => x.key === k)?.durability === 'accepted');
    await waitFor(allAccepted, 15_000, 'collaborator commands accepted');

    // the laptop offers to keep the project; the owner makes it the standby, and it catches up
    expect(await b.ok('hosting.ready', { projectId: pid })).toMatchObject({ done: true });
    await waitFor(() => b.replica(pid).commands.every((x) => x.durability === 'accepted'), 15_000, 'offer accepted');
    expect(await a.ok('hosting.standby', { projectId: pid, deviceId: devB.device.deviceId })).toMatchObject({ done: true });
    const statusOf = async (e: TestEngine) => (await e.ok('hosting.status', { projectId: pid })).status as unknown as Status;
    for (const until = Date.now() + 20_000; ;) {
      const s = await statusOf(a);
      if (s.standby.state === 'current' && s.standby.missing === 0) { expect(s.durability).toBe('full'); break; }
      if (Date.now() > until) throw new Error(`the standby did not catch up: ${JSON.stringify(s)}`);
      await new Promise((resolve) => setTimeout(resolve, 100));
    }

    // the move, with the collaborator still working
    expect(await a.ok('hosting.move', { projectId: pid, to: devB.device.deviceId }, 30_000)).toMatchObject({ done: true });
    for (let n = 0; n < 2; n++) keys.push((await c.ok('project.submit', declare(pid, `during ${n}.md`))).commandKey);
    await waitFor(() => !!b.internals.runtimes.get(pid)?.host && a.internals.runtimes.get(pid)?.host === null, 40_000, 'B hosts and A no longer does');
    await waitFor(() => c.replica(pid).hostPeer === devB.device.deviceId && c.replica(pid).state === 'connected', 30_000, 'collaborator follows B');
    await waitFor(allAccepted, 20_000, 'every collaborator command accepted');
    expect(await statusOf(b)).toMatchObject({ role: 'host', authority: { epoch: 2, hostDeviceId: devB.device.deviceId } });
    expect((await statusOf(a)).role).toBe('retired');
    const counts = eventsPerCommand(b.host_(pid));
    for (const k of keys) expect(counts.get(k)).toBe(1);
    for (const n of counts.values()) expect(n).toBe(1);

    // the old host restarted is retired: it follows B and hosts nothing
    await a.stop();
    a = await TestEngine.start('A again', rootA, caps);
    await a.ok('net.configure', lan(pa));
    await a.provide(devA);
    await waitFor(() => !!a.internals.runtimes.get(pid)?.replica, 20_000, 'A reopened');
    expect(a.internals.runtimes.get(pid)?.host).toBeNull();
    await waitFor(() => a.replica(pid).state === 'connected', 30_000, 'A follows B');
    expect((await statusOf(a)).role).toBe('retired');
    expect((await a.ok('project.list', {})).projects).toEqual([expect.objectContaining({ projectId: pid, role: 'replica' })]);
    const last = (await c.ok('project.submit', declare(pid, 'after.md'))).commandKey;
    await waitFor(() => c.replica(pid).commands.find((x) => x.key === last)?.durability === 'accepted', 15_000, 'a change after the move lands');
    expect(eventsPerCommand(b.host_(pid)).get(last)).toBe(1);
  });
});
