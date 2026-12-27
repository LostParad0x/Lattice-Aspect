import { afterEach, describe, expect, it } from 'vitest';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import { createRevocation } from '../../core/identity.js';
import { Caps, LOOPBACK_LAN, TestEngine, addressesHeard, copyMatchesHost, declare, eventsPerCommand, freePort, makeDevice, makePerson, refusesConnection, statesHeard, stopAll, testRoot, waitFor } from './harness.js';

/**
 * Remembered membership, a second device and a revoked device at system level (package 2D; A09): engines restart from
 * their data folders and reconnect as members without an invitation, a person's second device joins from the project
 * and its host alone (while an invitation is open, which it does not use), and a device its person revoked is cut off,
 * closed and listening on nothing, and refused at the host's gate when it comes back.
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 6: two engines, both again after a restart, a second device,
 * and the revoked device on a fresh data folder), no engine process, every engine stopped in afterEach even on failure,
 * the test limited by its timeout, only 127.0.0.1 listened on, no multicast.
 */

const caps = new Caps(6);
afterEach(async () => { await stopAll(); }, 30_000);

const addressesOf = async (e: TestEngine) => (await e.ok('net.status', {})).listen.filter((l) => l.startsWith('/ip4/127.0.0.1/tcp/'));

describe('members across restarts, a second device, a revoked device', () => {
  it('reconnects a remembered member after both engines restart, joins a second device, and refuses a revoked one', { timeout: 120_000 }, async () => {
    const owner = makePerson('Owner'), guest = makePerson('Guest');
    const ownerDev = await makeDevice(owner), guestDev = await makeDevice(guest), guestDev2 = await makeDevice(guest);
    const rootA = testRoot('a'), rootB = testRoot('b');

    let a = await TestEngine.start('host', rootA, caps);
    let b = await TestEngine.start('guest', rootB, caps);
    for (const e of [a, b]) await e.ok('net.configure', LOOPBACK_LAN);
    await a.provide(ownerDev);
    await b.provide(guestDev);
    const { projectId } = await a.ok('project.create', { name: 'Kept' });
    const inv = await a.ok('project.invite', { projectId, role: 'contributor', internet: false });
    await b.ok('project.join', { text: inv.text });
    await waitFor(() => b.replica(projectId).state === 'connected', 20_000, 'joined');
    const first = await b.ok('project.submit', declare(projectId, 'Before restart.md'));
    await waitFor(() => b.replica(projectId).commands.find((x) => x.key === first.commandKey)?.durability === 'accepted', 15_000, 'first accepted');

    // both engines stop (gracefully) and start again from their data folders
    await b.stop();
    await a.stop();
    a = await TestEngine.start('host again', rootA, caps);
    b = await TestEngine.start('guest again', rootB, caps);
    // each says it has a project to reopen and asks for its identity
    await waitFor(() => a.events.some((e) => e.event === 'identity-needed' && e.reason === 'reopen' && e.projects === 1), 5_000, 'host asks for identity');
    await waitFor(() => b.events.some((e) => e.event === 'identity-needed' && e.reason === 'reopen' && e.projects === 1), 5_000, 'guest asks for identity');
    for (const e of [a, b]) await e.ok('net.configure', LOOPBACK_LAN);
    await a.provide(ownerDev);
    expect((await a.ok('project.list', {})).projects).toEqual([expect.objectContaining({ projectId, role: 'host', active: true, open: true, state: 'hosting' })]);
    // the host listens on a new port after its restart: the member's engine is told where it is now by retrying with the
    // host's new addresses, as a person would after the host moved; it reconnects with its identity, never an invitation
    await b.provide(guestDev);
    await b.ok('project.retry', { projectId, addrs: await addressesOf(a) });
    await waitFor(() => b.replica(projectId).state === 'connected', 20_000, 'member reconnected after both restarted');
    expect(b.replica(projectId).commands.find((x) => x.key === first.commandKey)?.durability).toBe('accepted');
    const second = await b.ok('project.submit', declare(projectId, 'After restart.md'));
    await waitFor(() => b.replica(projectId).commands.find((x) => x.key === second.commandKey)?.durability === 'accepted', 15_000, 'second accepted');
    await a.ok('project.submit', declare(projectId, 'Host after restart.md'));
    await waitFor(() => copyMatchesHost(a.host_(projectId), b.replica(projectId), guest.key.personId), 15_000, 'copy equal after restarts');
    const counts = eventsPerCommand(a.host_(projectId));
    expect(counts.get(first.commandKey)).toBe(1);
    expect(counts.get(second.commandKey)).toBe(1);

    // a second device of the same person joins from the project and its host, without using an invitation; one is open,
    // since the host's gate lets a device it has never seen through only then (fix pass, misfit D)
    const d = await TestEngine.start('guest second device', testRoot('d'), caps);
    await d.ok('net.configure', LOOPBACK_LAN);
    await d.provide(guestDev2);
    await a.ok('project.invite', { projectId, role: 'viewer', internet: false });
    // review item 5: a first try at an address where nothing answers is not joined (nothing was accepted), so the
    // corrected try replaces it rather than being refused as already joined
    const nowhere = `/ip4/127.0.0.1/tcp/${await freePort()}/p2p/${ownerDev.device.deviceId}`;
    await d.ok('project.join', { projectId, host: { peerId: ownerDev.device.deviceId, addrs: [nowhere] } });
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(d.replica(projectId).state).not.toBe('connected');
    expect(d.events.filter((e) => e.event === 'sync-state' && e.projectId === projectId).every((e) => e.event === 'sync-state' && !e.joined)).toBe(true);
    await d.ok('project.join', { projectId, host: { peerId: ownerDev.device.deviceId, addrs: await addressesOf(a) } });
    await waitFor(() => d.replica(projectId).state === 'connected', 20_000, 'second device connected');
    await waitFor(() => d.events.some((e) => e.event === 'sync-state' && e.projectId === projectId && e.joined), 5_000, 'joined once the host accepted');
    // and once accepted, a join is refused as already joined
    expect(await d.request('project.join', { projectId, host: { peerId: ownerDev.device.deviceId, addrs: [nowhere] } })).toMatchObject({ ok: false, code: 'exists' });
    const fromSecond = await d.ok('project.submit', declare(projectId, 'From the second device.md'));
    await waitFor(() => d.replica(projectId).commands.find((x) => x.key === fromSecond.commandKey)?.durability === 'accepted', 15_000, 'second device command accepted');
    expect(a.host_(projectId).state.devices[guestDev2.device.deviceId]?.personId).toBe(guest.key.personId);
    expect(Object.values(a.host_(projectId).state.members).filter((m) => m.personId === guest.key.personId)).toHaveLength(1);

    // the person revokes the second device from the first; its stream ends at once and it is told access was removed
    const revocation = createRevocation(guest.key, { seq: guest.nextSeq++, devices: [guestDev2.device.deviceId] });
    const revoked = await b.ok('project.submit', { projectId, type: 'device.revoke', payload: { revocation } });
    await waitFor(() => b.replica(projectId).commands.find((x) => x.key === revoked.commandKey)?.durability === 'accepted', 15_000, 'revocation accepted');
    await waitFor(() => statesHeard(d, projectId).includes('access-removed'), 15_000, 'revoked device cut off');
    // review item 2: access removed can only end, so the project is closed and recorded as ended with its reason, the
    // device listens on nothing (tried for real at every address it listened on), and nothing more reaches it
    await waitFor(() => !d.internals.runtimes.has(projectId), 10_000, 'the removed project closed');
    expect((await d.ok('project.list', {})).projects).toEqual([expect.objectContaining({ projectId, open: false, active: false, ended: expect.objectContaining({ state: 'access-removed', code: 'device-revoked' }) })]);
    await waitFor(() => d.internals.node?.mode === 'off', 10_000, 'the removed device going off');
    expect(await d.ok('net.status', {})).toMatchObject({ mode: 'off', listen: [] });
    await waitFor(() => addressesHeard(d).length > 0, 5_000, 'the removed device\'s net-state events');
    for (const address of addressesHeard(d)) expect(await refusesConnection(address)).toBe(true);
    const sentBefore = d.events.length;
    await a.ok('project.submit', declare(projectId, 'After the revocation.md'));
    await new Promise((resolve) => setTimeout(resolve, 600));
    expect(d.events.slice(sentBefore).filter((x) => 'projectId' in x && x.projectId === projectId)).toEqual([]);
    expect(await d.request('project.submit', declare(projectId, 'Not allowed.md'))).toMatchObject({ ok: false, code: 'access-removed' });
    // the host's gate refuses that device from now on
    expect(a.host_(projectId).admits(guestDev2.device.deviceId)).toBe(false);

    // the revoked device comes back on a fresh data folder: the project knows the person revoked it, so the host's gate
    // refuses its connections (misfit D), with an invitation open or not; nothing reaches it and it never gets in
    const e = await TestEngine.start('revoked device again', testRoot('e'), caps);
    await e.ok('net.configure', LOOPBACK_LAN);
    await e.provide(guestDev2);
    await e.ok('project.join', { projectId: projectId as SharedProjectId, host: { peerId: ownerDev.device.deviceId, addrs: await addressesOf(a) } });
    await new Promise((resolve) => setTimeout(resolve, 3_000));
    expect(['connecting', 'reconnecting', 'waiting-for-host']).toContain(e.replica(projectId).state);
    expect(e.replica(projectId).copy).toBeNull();
    expect(a.host_(projectId).status().peers.some((p) => p.peer === guestDev2.device.deviceId)).toBe(false);
    // the member's first device is untouched by all of it
    expect(b.replica(projectId).state).toBe('connected');
  });
});
