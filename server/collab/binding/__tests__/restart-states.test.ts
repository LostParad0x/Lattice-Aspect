import { afterEach, describe, expect, it } from 'vitest';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import { createDeviceKey, cryptoRandom } from '../../core/identity.js';
import { draftInvitation } from '../../session/index.js';
import { Caps, LOOPBACK_LAN, TestEngine, addressesHeard, freePort, makeDevice, makePerson, refusesConnection, statesHeard, stopAll, testRoot, waitFor } from './harness.js';

/**
 * Package 2D's second fix pass, item 1 (and items 7 and 10): what may make the node listen, tried with real connections
 * after a restart in every waiting and ended state.
 *
 * The defect: a replica that reached a waiting state (wrong-peer) stayed `active` in the registry, so after a restart it
 * was reopened as idle, dialled a host that was gone, and sat in waiting-for-host with the node in LAN mode and its port
 * taking a TCP connection. Now (NET_ROLE in binding-service.ts): an attempt never accepted ends in any final state,
 * recorded as ended before anything else and never reopened; a joined replica waiting for its host only dials, and on a
 * LAN holds a listener only for the length of a dial, on loopback with a port the system picks, never the configured one.
 *
 * Each guest is configured with a fixed LAN port, so "never listens on the configured port" is tried at that very port,
 * and every address an engine ever said it listened on is tried too.
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 5: host, member, stranger, and the member and the stranger
 * again after their restarts), no engine process, every engine stopped in afterEach even on failure, the test limited by
 * its timeout, only 127.0.0.1 listened on, nearby discovery a stand-in that sends nothing.
 */

const caps = new Caps(6);
afterEach(async () => { await stopAll(); }, 30_000);

const lanOn = (port: number) => ({ ...LOOPBACK_LAN, lan: { listen: [`/ip4/127.0.0.1/tcp/${port}`], allowWildcard: false } });
const hostAddr = async (e: TestEngine, peer: string) => {
  const a = (await e.ok('net.status', {})).listen.find((l) => l.startsWith('/ip4/127.0.0.1/tcp/'))!;
  return a.includes('/p2p/') ? a : `${a}/p2p/${peer}`;
};

/** Nothing listens: the configured port refuses, and so does every address the engine ever said it listened on. */
async function refusesEverywhere(e: TestEngine, fixedPort: number, what: string): Promise<void> {
  expect([what, 'configured port', await refusesConnection(`/ip4/127.0.0.1/tcp/${fixedPort}`)]).toEqual([what, 'configured port', true]);
  for (const address of addressesHeard(e)) {
    if (address.endsWith(`/tcp/${fixedPort}`)) continue;
    expect([what, address, await refusesConnection(address)]).toEqual([what, address, true]);
  }
}

describe('what listens after a restart, in every waiting and ended state (second fix pass, item 1)', () => {
  it('ends attempts never accepted, keeps a waiting member to dialling only, and nothing listens after either restarts', { timeout: 150_000 }, async () => {
    const owner = makePerson('Owner'), guest = makePerson('Member'), stranger = makePerson('Stranger');
    const ownerDev = await makeDevice(owner), guestDev = await makeDevice(guest), strangerDev = await makeDevice(stranger);
    const bPort = await freePort(), cPort = await freePort();
    const rootB = testRoot('member'), rootC = testRoot('stranger');
    const hostShift = { ms: 0 };
    const a = await TestEngine.start('host', testRoot('host'), caps, { now: () => Date.now() + hostShift.ms });
    let b = await TestEngine.start('member', rootB, caps);
    let c = await TestEngine.start('stranger', rootC, caps);
    await a.ok('net.configure', LOOPBACK_LAN);
    await b.ok('net.configure', lanOn(bPort));
    await c.ok('net.configure', lanOn(cPort));
    await a.provide(ownerDev);
    await b.provide(guestDev);
    await c.provide(strangerDev);
    const made: SharedProjectId[] = [];
    for (const name of ['P1', 'P2', 'P3', 'P4', 'P5', 'P6']) made.push((await a.ok('project.create', { name })).projectId);
    const [p1, p2, p3, p4, p5, p6] = made as [SharedProjectId, SharedProjectId, SharedProjectId, SharedProjectId, SharedProjectId, SharedProjectId];
    const aAddr = await hostAddr(a, ownerDev.device.deviceId);

    // the member joins P2 and P6; connected, it dials only: its configured port takes no connection
    const redeemed = new Map<SharedProjectId, string>();
    for (const p of [p2, p6]) {
      const inv = await a.ok('project.invite', { projectId: p, role: 'contributor', internet: false });
      redeemed.set(p, inv.text);
      await b.ok('project.join', { text: inv.text });
      await waitFor(() => b.internals.runtimes.get(p)?.replica?.state === 'connected', 20_000, `member connected to ${p}`);
    }
    expect((await b.ok('net.status', {})).mode).toBe('lan');
    expect(await refusesConnection(`/ip4/127.0.0.1/tcp/${bPort}`)).toBe(true);

    /** The stranger's attempt ends: heard, closed, recorded as ended with its state, and nothing of it listens. */
    const ended = async (p: SharedProjectId, state: string) => {
      await waitFor(() => statesHeard(c, p).includes(state), 15_000, `${state} on ${p}`);
      await waitFor(() => !c.internals.runtimes.has(p), 10_000, `the ${state} attempt closed`);
      expect((await c.ok('project.list', {})).projects.find((x) => x.projectId === p)).toMatchObject({ open: false, active: false, ended: { state } });
      await waitFor(() => !c.internals.node || c.internals.node.mode === 'off', 10_000, 'the stranger going off');
      await refusesEverywhere(c, cPort, state);
    };

    // wrong peer: an invitation naming a host the address does not hold (it never completed a join)
    const fake = createDeviceKey(cryptoRandom);
    const forged = draftInvitation({ random: cryptoRandom, projectId: p1, inviter: { personId: owner.key.personId, deviceId: ownerDev.device.deviceId }, host: { peerId: fake.deviceId, addrs: [aAddr.replace(ownerDev.device.deviceId, fake.deviceId)] }, role: 'viewer', now: Date.now() });
    await c.ok('project.join', { text: forged.text });
    await ended(p1, 'wrong-peer');
    // used: the invitation the member redeemed for P2, tried again from the stranger's device
    await c.ok('project.join', { text: redeemed.get(p2)! });
    await ended(p2, 'invitation-used');
    // cancelled
    const cancelled = await a.ok('project.invite', { projectId: p3, role: 'viewer', internet: false });
    await a.ok('project.invite.cancel', { projectId: p3, invitationId: cancelled.invitationId });
    await c.ok('project.join', { text: cancelled.text });
    await ended(p3, 'invitation-cancelled');
    // refused: well formed, to this host and project, never made (an invitation is open, so the gate lets it ask)
    await a.ok('project.invite', { projectId: p4, role: 'viewer', internet: false });
    const guessed = draftInvitation({ random: cryptoRandom, projectId: p4, inviter: { personId: owner.key.personId, deviceId: ownerDev.device.deviceId }, host: { peerId: ownerDev.device.deviceId, addrs: [aAddr] }, role: 'viewer', now: Date.now() });
    await c.ok('project.join', { text: guessed.text });
    await ended(p4, 'invitation-refused');
    // expired by the host's clock
    const lapsing = await a.ok('project.invite', { projectId: p5, role: 'viewer', lifetimeMs: 60_000, internet: false });
    hostShift.ms = 2 * 60_000;
    await c.ok('project.join', { text: lapsing.text });
    await ended(p5, 'invitation-expired');
    hostShift.ms = 0;

    // access removed: the host removes the member from P6; it ends, recorded, while P2 stays connected
    await a.ok('project.submit', { projectId: p6, type: 'member.remove', payload: { personId: guest.key.personId } });
    await waitFor(() => statesHeard(b, p6).includes('access-removed'), 15_000, 'access removed on P6');
    await waitFor(() => !b.internals.runtimes.has(p6), 10_000, 'P6 closed on the member');
    expect((await b.ok('project.list', {})).projects.find((x) => x.projectId === p6)).toMatchObject({ open: false, active: false, ended: { state: 'access-removed' } });
    expect(b.internals.runtimes.get(p2)?.replica?.state).toBe('connected');

    // a joined member in wrong-peer: the host goes, and the address it is told to try holds another device (the stranger,
    // hosting a project of its own on its configured port). It waits for the person, open, and holds nothing
    await b.ok('project.retry', { projectId: p2, addrs: [`/ip4/127.0.0.1/tcp/${cPort}`] });
    const { projectId: own } = await c.ok('project.create', { name: 'Stranger hosts' });
    expect(await refusesConnection(`/ip4/127.0.0.1/tcp/${cPort}`)).toBe(false);
    await a.stop();
    await waitFor(() => statesHeard(b, p2).includes('wrong-peer'), 20_000, 'the member at wrong-peer');
    await waitFor(() => b.internals.node?.mode === 'off', 10_000, 'the member going off');
    expect((await b.ok('project.list', {})).projects.find((x) => x.projectId === p2)).toMatchObject({ open: true, active: true, state: 'wrong-peer', ended: null });
    await refusesEverywhere(b, bPort, 'joined wrong-peer');
    // the wrong host goes offline
    await c.ok('project.leave', { projectId: own });
    await waitFor(() => !c.internals.node || c.internals.node.mode === 'off', 10_000, 'the stranger off');
    expect(await refusesConnection(`/ip4/127.0.0.1/tcp/${cPort}`)).toBe(true);

    // the member restarts (long dial backoff, so the time between dials is plain to see): P2 is reopened, dials its host
    // where it was last told, finds nothing and waits; between dials nothing listens, and never on its configured port
    await b.stop();
    b = await TestEngine.start('member again', rootB, caps, { sessionLimits: { dialBackoffMs: 3_000, dialBackoffMaxMs: 6_000, stallMs: 2_000 } });
    await waitFor(() => b.events.some((e) => e.event === 'identity-needed' && e.projects === 1), 5_000, 'the member asks for its identity for P2 alone');
    await b.ok('net.configure', lanOn(bPort));
    await b.provide(guestDev);
    await waitFor(() => b.internals.runtimes.get(p2)?.replica?.state === 'waiting-for-host', 15_000, 'the member waiting for its host');
    await waitFor(() => b.internals.node?.mode === 'off', 5_000, 'nothing held between dials');
    // the dial's short spell on loopback was said (events are flushed a moment later)
    await waitFor(() => addressesHeard(b).length > 0, 5_000, 'the dial mode\'s address heard');
    await refusesEverywhere(b, bPort, 'joined waiting-for-host after a restart');
    expect((await b.ok('project.list', {})).projects.find((x) => x.projectId === p6)).toMatchObject({ open: false, ended: { state: 'access-removed' } });
    // item 7: an ended project is not opened again, and stays recorded as ended
    expect(await b.request('project.open', { projectId: p6 })).toMatchObject({ ok: false, code: 'access-removed' });
    expect((await b.ok('project.list', {})).projects.find((x) => x.projectId === p6)).toMatchObject({ active: false, ended: { state: 'access-removed' } });

    // the stranger restarts: nothing it held is reopened (every attempt ended; its own project was left), it asks for no
    // identity, and with one handed over nothing listens; none of the ended attempts can be opened again
    await c.stop();
    c = await TestEngine.start('stranger again', rootC, caps);
    await c.ok('net.configure', lanOn(cPort));
    await new Promise((resolve) => setTimeout(resolve, 400));
    expect(c.events.some((e) => e.event === 'identity-needed')).toBe(false);
    const list = (await c.ok('project.list', {})).projects;
    for (const [p, state] of [[p1, 'wrong-peer'], [p2, 'invitation-used'], [p3, 'invitation-cancelled'], [p4, 'invitation-refused'], [p5, 'invitation-expired']] as const) {
      expect(list.find((x) => x.projectId === p)).toMatchObject({ open: false, active: false, ended: { state } });
    }
    await c.provide(strangerDev);
    for (const p of [p1, p2, p3, p4, p5]) expect(await c.request('project.open', { projectId: p })).toMatchObject({ ok: false, code: 'not-open' });
    expect(await c.ok('net.status', {})).toMatchObject({ mode: 'off', listen: [] });
    expect(c.internals.runtimes.size).toBe(0);
    await refusesEverywhere(c, cPort, 'the stranger after its restart');
  });
});
