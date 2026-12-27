import { describe, it, expect, afterEach } from 'vitest';
import { multiaddr } from '@multiformats/multiaddr';
import { peerIdFromString } from '@libp2p/peer-id';
import { FakeNearby, NodePool, listenLoopback, newKey, peerNodeInternals, tcpTrap, waitFor, withTimeout } from './collab-net-fixture.js';
import { peerIdOfKey, type NearbyDiscovery } from '../collab/net/index.js';

/**
 * The 2A fix pass, direct connections (Shared projects package 2A, review of 2026-11-22): empty frames cannot get round
 * the read limit, refusals of strangers do not pile up, and lan mode dials only addresses it was given.
 *
 * Hard limits for this file: at most 6 libp2p nodes in total (NodePool refuses a seventh; this file makes 6), every test
 * has a 60-second timeout and every loop a fixed count, every node is stopped in afterEach whatever happened, nothing
 * listens anywhere but 127.0.0.1 (the trap host included), and no multicast is sent (nearby discovery is a stand-in).
 */

const pool = new NodePool();
const traps: Array<{ close(): Promise<void> }> = [];
afterEach(async () => { await pool.stopAll(); await Promise.allSettled(traps.splice(0).map((trap) => trap.close())); });

describe('fix pass: direct', () => {
  it('a flood of frames with empty bodies pauses the stream while the handler is held (defect 1)', async () => {
    const FRAMES = 20_000; // 261 bytes each on the wire: about 5 MB, enough to fill the window many times over
    const receiver = await pool.peer();
    const sender = await pool.peer();
    const address = await listenLoopback(receiver);
    await listenLoopback(sender);
    await withTimeout(sender.connect(receiver.peerId, [address]), 10_000, 'connect');
    let release!: () => void;
    const held = new Promise<void>((resolve) => { release = resolve; });
    let delivered = 0;
    receiver.onMessage('events', async () => { delivered++; await held; });

    let sent = 0;
    const id = 'x'.repeat(255);
    const flood = (async () => { for (let n = 0; n < FRAMES; n++) { await sender.send(receiver.peerId, 'events', new Uint8Array(0), { id }); sent++; } })();
    await new Promise((resolve) => setTimeout(resolve, 2_000));
    // Held: one frame is in the handler, the reader paused, the window filled, and the sender's sends now wait.
    expect(delivered).toBe(1);
    expect(sent).toBeLessThan(FRAMES / 2);
    expect(receiver.diagnostics().readPauses).toBeGreaterThan(0);
    release();
    await withTimeout(flood, 30_000, 'the flood to drain');
    await waitFor(() => delivered === FRAMES, 10_000, 'every frame');
  }, 60_000);

  it('refusing strangers does not grow the record of refusals during a dial (defect 2)', async () => {
    const host = await pool.peer({ allow: () => false });
    const stranger = await pool.peer();
    const address = await listenLoopback(host);
    await listenLoopback(stranger);
    for (let n = 0; n < 4; n++) {
      await withTimeout(stranger.connect(host.peerId, [address]), 10_000, 'refused dial').catch(() => 'refused');
      // libp2p allows five inbound connections a second from one address.
      await new Promise((resolve) => setTimeout(resolve, 260));
    }
    await waitFor(() => host.diagnostics().refused.length >= 4, 5_000, 'four refusals');
    expect(peerNodeInternals(host).refusedDuringDial.size).toBe(0);
    expect(host.diagnostics().refused.every((record) => record.direction === 'inbound' && record.reason === 'gate')).toBe(true);
  }, 60_000);

  it('lan mode dials only addresses it was given or nearby discovery reported (defect 6)', async () => {
    const fake = new FakeNearby();
    const a = await pool.peer({ nearby: () => fake as unknown as NearbyDiscovery });
    const b = await pool.peer();
    await listenLoopback(a);
    const addressB = await listenLoopback(b);
    await withTimeout(a.connect(b.peerId, [addressB]), 10_000, 'connect');
    const trap = await tcpTrap();
    traps.push(trap);
    const internals = peerNodeInternals(a);

    // What DCUtR does with addresses the remote supplies: a forced dial to a host the peer picked. Refused, never opened.
    expect(await internals.node.dial(multiaddr(`/ip4/127.0.0.1/tcp/${trap.port}/p2p/${b.peerId}`), { force: true }).then(() => 'opened', () => 'refused')).toBe('refused');
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(trap.connections()).toBe(0);
    expect(internals.denyDial(multiaddr(`/ip4/127.0.0.1/tcp/${trap.port}/p2p/${b.peerId}`))).toBe(true);
    // The address the caller gave is allowed, forced or not.
    expect(internals.denyDial(multiaddr(addressB))).toBe(false);

    // An address nearby discovery reported for a peer becomes dialable for that peer, and only for it, and only once the
    // caller has asked to connect to that peer (fix pass 3, item 6): a sighting alone never steers a dial.
    const c = peerIdOfKey(await newKey());
    await a.setNearby(true);
    fake.announce({ id: peerIdFromString(c), multiaddrs: [multiaddr(`/ip4/127.0.0.1/tcp/${trap.port}`)] });
    expect(internals.denyDial(multiaddr(`/ip4/127.0.0.1/tcp/${trap.port}/p2p/${c}`))).toBe(true);
    const link = (a as unknown as { newLink(id: unknown): { wanted: unknown } }).newLink(peerIdFromString(c));
    link.wanted = [multiaddr(`/ip4/127.0.0.1/tcp/1/p2p/${c}`)];
    expect(internals.denyDial(multiaddr(`/ip4/127.0.0.1/tcp/${trap.port}/p2p/${c}`))).toBe(false);
    expect(internals.denyDial(multiaddr(`/ip4/127.0.0.1/tcp/${trap.port}/p2p/${b.peerId}`))).toBe(true);
    expect(trap.connections()).toBe(0);
  }, 60_000);
});
