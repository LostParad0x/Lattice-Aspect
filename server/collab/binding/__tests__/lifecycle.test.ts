import net from 'node:net';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { afterEach, describe, expect, it } from 'vitest';
import { createPeerNode, type NearbyDiscovery, type PeerNode } from '../../net/index.js';
import { Caps, LOOPBACK_LAN, TestEngine, declare, everything, makeDevice, makePerson, stopAll, testRoot, waitFor } from './harness.js';

/**
 * The engine binding's lifecycle (package 2D; architecture decision 12, A44 network half at system level): nothing listens
 * and nothing is contacted until a project is shared or joined; leaving the last one closes every listener and drops the
 * key; forgetting the identity closes everything and reopens it with the next one; an identity handed over for nothing
 * is dropped after a while; nearby discovery is an op, tested with a stand-in only; a stop ends within its deadline; and
 * the device key appears in no reply, event or log line.
 *
 * Caps: at most 6 libp2p nodes in this file (Caps; it makes 5), no engine process, everything stopped in afterEach even
 * on failure, each test limited by its timeout, only 127.0.0.1 listened on, no multicast (nearby is a counting stand-in).
 */

const caps = new Caps(6);
const raw: PeerNode[] = [];
afterEach(async () => {
  await stopAll();
  await Promise.allSettled(raw.splice(0).map((n) => n.stop()));
}, 30_000);

/** Whether a plain TCP connection to the address's port on 127.0.0.1 is taken (something listens there). */
function listens(address: string): Promise<boolean> {
  const port = Number(/\/tcp\/(\d+)/.exec(address)![1]);
  return new Promise((resolve) => {
    const socket = net.connect({ host: '127.0.0.1', port });
    const done = (ok: boolean) => { socket.destroy(); resolve(ok); };
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
    socket.setTimeout(2_000, () => done(false));
  });
}

class CountingNearby extends EventTarget { static started = 0; static stopped = 0; start(): void { CountingNearby.started++; } stop(): void { CountingNearby.stopped++; } }

describe('the binding\'s lifecycle', () => {
  it('listens only while something is shared, closes every listener with the last project, and the key is in no output', { timeout: 90_000 }, async () => {
    const owner = makePerson('Owner'), guest = makePerson('Guest');
    const ownerDev = await makeDevice(owner), guestDev = await makeDevice(guest);
    const rootA = testRoot('a');
    const a = await TestEngine.start('host', rootA, caps, { nearby: () => new CountingNearby() as unknown as NearbyDiscovery });
    const b = await TestEngine.start('guest', testRoot('b'), caps);
    for (const e of [a, b]) await e.ok('net.configure', LOOPBACK_LAN);
    await a.provide(ownerDev);
    await b.provide(guestDev);
    // an identity alone: the node runs in off mode, nothing listens, nearby discovery cannot start
    expect(await a.ok('net.status', {})).toMatchObject({ mode: 'off', listen: [], nearby: false });
    expect(await a.request('net.nearby', { enabled: true })).toMatchObject({ ok: false, code: 'wrong-mode' });
    expect(CountingNearby.started).toBe(0);

    const { projectId } = await a.ok('project.create', { name: 'Short-lived' });
    const address = (await a.ok('net.status', {})).listen.find((l) => l.startsWith('/ip4/127.0.0.1/tcp/'))!;
    expect(await listens(address)).toBe(true);
    // nearby discovery, switched by its op, runs the stand-in only (nothing is multicast in a test)
    expect(await a.ok('net.nearby', { enabled: true })).toMatchObject({ enabled: true });
    expect(CountingNearby.started).toBe(1);
    expect(await a.ok('net.nearby', { enabled: false })).toMatchObject({ enabled: false });
    expect(CountingNearby.stopped).toBe(1);

    const inv = await a.ok('project.invite', { projectId, role: 'contributor', internet: false });
    await b.ok('project.join', { text: inv.text });
    await waitFor(() => b.replica(projectId).state === 'connected', 20_000, 'joined');
    const cmd = await b.ok('project.submit', declare(projectId, 'One.md'));
    await waitFor(() => b.replica(projectId).commands.find((x) => x.key === cmd.commandKey)?.durability === 'accepted', 15_000, 'accepted');

    // a stranger's node can reach the listener while a project is shared
    const stranger = await (async () => { caps.node('a stranger'); const n = await createPeerNode({ privateKey: await generateKeyPair('Ed25519'), allow: () => true, nearby: () => new EventTarget() as unknown as NearbyDiscovery }); raw.push(n); return n; })();
    await stranger.setMode({ mode: 'lan', listen: ['/ip4/127.0.0.1/tcp/0'] });

    // the host leaves its only project: the mode goes off, the node stops, the key is dropped, and nothing listens
    expect(await a.ok('project.leave', { projectId })).toMatchObject({ left: true });
    expect(await a.ok('net.status', {})).toMatchObject({ mode: 'off', identity: false, peerId: null, listen: [] });
    expect(await listens(address)).toBe(false);
    await expect(stranger.connect(ownerDev.device.deviceId, [address])).rejects.toBeTruthy();
    await waitFor(() => a.events.some((e) => e.event === 'net-state' && e.mode === 'off' && e.reason === 'idle'), 5_000, 'net-state off');
    // the project is still held, left: listed, not open, not reopened at the next start
    expect((await a.ok('project.list', {})).projects).toEqual([expect.objectContaining({ projectId, role: 'host', active: false, open: false })]);
    // the guest notices its host went and keeps its copy and its accepted command
    await waitFor(() => b.replica(projectId).state !== 'connected', 15_000, 'the guest sees the host gone');
    expect(b.replica(projectId).commands.find((x) => x.key === cmd.commandKey)?.durability).toBe('accepted');

    // opening it again needs the identity again (it was dropped with the network), then listens once more
    expect(await a.request('project.open', { projectId })).toMatchObject({ ok: false, code: 'no-identity' });
    await a.provide(ownerDev);
    expect(await a.ok('project.open', { projectId })).toMatchObject({ state: 'hosting' });
    expect((await a.ok('net.status', {})).mode).toBe('lan');

    // forgetting the identity closes everything at once but keeps the project to reopen
    expect(await a.ok('identity.forget', { reason: 'test' })).toMatchObject({ dropped: true });
    expect(await a.ok('net.status', {})).toMatchObject({ mode: 'off', identity: false, listen: [] });
    expect((await a.ok('project.list', {})).projects).toEqual([expect.objectContaining({ projectId, active: true, open: false })]);

    // a stop ends the guest's engine within the supervisor's deadline, with its sessions and stores closed
    const started = Date.now();
    await b.stop();
    expect(Date.now() - started).toBeLessThan(3_500);
    expect(b.exitCode).toBe(0);

    // the device keys appear in no reply, event or log line of either engine
    for (const e of [a, b]) {
      const all = everything(e);
      for (const dev of [ownerDev, guestDev]) {
        expect(all.includes(dev.deviceKey)).toBe(false);
        expect(all.includes(Buffer.from(dev.device.seed).toString('base64url'))).toBe(false);
        expect(all.includes(Buffer.from(dev.device.seed).toString('hex'))).toBe(false);
      }
      expect(all.includes(inv.text.slice(5, 60))).toBe(e === a);
    }
  });

  it('drops an identity handed over for nothing after a while', { timeout: 30_000 }, async () => {
    const owner = makePerson('Owner');
    const dev = await makeDevice(owner);
    const c = await TestEngine.start('idle', testRoot('c'), caps, { identityIdleMs: 300 });
    await c.ok('net.configure', LOOPBACK_LAN);
    await c.provide(dev);
    expect((await c.ok('net.status', {})).identity).toBe(true);
    await waitFor(() => c.internals.held === null, 5_000, 'identity dropped when nothing was shared');
    expect(await c.ok('net.status', {})).toMatchObject({ identity: false, mode: 'off', peerId: null });
    expect(await c.request('project.create', { name: 'Too late' })).toMatchObject({ ok: false, code: 'no-identity' });
  });
});
