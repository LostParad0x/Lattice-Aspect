import { describe, it, expect, afterEach } from 'vitest';
import { peerIdFromString } from '@libp2p/peer-id';
import { multiaddr } from '@multiformats/multiaddr';
import { FakeNearby, LOOPBACK, NodePool, bytes, listenLoopback, newKey, tcpHandles, text, waitFor, withTimeout } from './collab-net-fixture.js';
import { peerIdOfKey, type NearbyDiscovery, type PeerNodeEvents } from '../collab/net/index.js';

/**
 * The peer network layer's lifecycle (Shared projects package 2A, 2026-11-22; ARCHITECTURE decision 12, BRIEF A44):
 * `off` listens on nothing, nearby discovery runs only while asked, an incompatible protocol major is refused on both
 * sides, and twenty rounds of start, listen, connect, mode change and stop leave no listener, socket or timer behind.
 *
 * Hard limits for this file: at most 6 libp2p nodes in total (NodePool refuses a seventh; this file makes 6, and the
 * twenty rounds restart one node rather than make twenty), every test has a 60-second timeout and every loop a fixed
 * count, every node is stopped in afterEach whatever happened, nothing listens anywhere but 127.0.0.1, and no multicast
 * is sent (nearby discovery is a stand-in the test drives by hand).
 */

const pool = new NodePool();
afterEach(async () => { await pool.stopAll(); });

const settle = () => new Promise((resolve) => setTimeout(resolve, 300));

describe('lifecycle', () => {
  it('off mode has no listener, dials nothing and runs no discovery', async () => {
    const before = tcpHandles();
    const node = await pool.peer();
    expect(node.mode).toBe('off');
    expect(node.listenAddresses()).toEqual([]);
    expect(tcpHandles().servers).toBe(before.servers);
    await expect(node.connect(peerIdOfKey(await newKey()), [`${LOOPBACK.replace('/0', '/9')}`])).rejects.toMatchObject({ code: 'mode-off' });
    await expect(node.setNearby(true)).rejects.toMatchObject({ code: 'wrong-mode' });
    expect(node.diagnostics()).toMatchObject({ mode: 'off', listenAddresses: [], discovery: { enabled: false }, relays: [] });
  }, 60_000);

  it('nearby discovery runs only while asked, reports what it finds, and a mode change stops it', async () => {
    const fakes: FakeNearby[] = [];
    const node = await pool.peer({ nearby: () => { const fake = new FakeNearby(); fakes.push(fake); return fake as unknown as NearbyDiscovery; } });
    await listenLoopback(node);
    expect(fakes).toHaveLength(0);
    const found: Array<PeerNodeEvents['discovered']> = [];
    node.on('discovered', (event) => found.push(event));
    await node.setNearby(true);
    expect(fakes[0]!.started).toBe(1);
    const other = peerIdOfKey(await newKey());
    fakes[0]!.announce({ id: peerIdFromString(other), multiaddrs: [multiaddr('/ip4/127.0.0.1/tcp/4999')] });
    fakes[0]!.announce({ id: peerIdFromString(node.peerId), multiaddrs: [] });
    expect(found).toEqual([{ peer: other, addresses: ['/ip4/127.0.0.1/tcp/4999'] }]);
    expect(node.diagnostics().discovery).toMatchObject({ enabled: true, found: [{ peer: other }] });
    // Discovery finds; it never connects by itself.
    expect(node.peer(other)).toBeUndefined();
    await node.setMode({ mode: 'lan', listen: [LOOPBACK] });
    expect(fakes[0]!.stopped).toBe(1);
    expect(node.diagnostics().discovery.enabled).toBe(false);
    await node.setNearby(true);
    await node.setNearby(false);
    expect(fakes[1]!.started).toBe(1);
    expect(fakes[1]!.stopped).toBe(1);
  }, 60_000);

  it('refuses an incompatible protocol major on both sides, with the versions named, and does not reconnect', async () => {
    const future = await pool.peer({ hello: { major: 2, minor: 3 } });
    const current = await pool.peer();
    const address = await listenLoopback(future);
    await listenLoopback(current);
    const seen: Array<[string, PeerNodeEvents['incompatible']]> = [];
    future.on('incompatible', (event) => seen.push(['future', event]));
    current.on('incompatible', (event) => seen.push(['current', event]));

    await expect(withTimeout(current.connect(future.peerId, [address]), 10_000, 'incompatible connect')).rejects.toMatchObject({ code: 'version-incompatible' });
    await waitFor(() => seen.length === 2, 5_000, 'both sides to refuse');
    expect(seen).toContainEqual(['current', { peer: future.peerId, local: { major: 1, minor: 0 }, remote: { major: 2, minor: 3 } }]);
    expect(seen).toContainEqual(['future', { peer: current.peerId, local: { major: 2, minor: 3 }, remote: { major: 1, minor: 0 } }]);
    expect(current.peer(future.peerId)).toMatchObject({ state: 'closed', reason: 'version-incompatible' });
    await settle();
    expect(current.peer(future.peerId)!.state).toBe('closed');
    expect(current.diagnostics().dialAttempts.length).toBe(1);
    await expect(current.send(future.peerId, 'events', bytes('x'))).rejects.toMatchObject({ code: 'not-connected' });
  }, 60_000);

  it('twenty rounds of start, connect, mode change and stop leave no listener, socket or timer behind (A44)', async () => {
    const ROUNDS = 20;
    const peer = await pool.peer();
    const peerAddress = await listenLoopback(peer);
    peer.onRequest('control', (_from, id) => bytes(`ok ${id}`));
    const node = await pool.peer();
    await node.stop();
    await settle();
    const baseline = tcpHandles();

    for (let round = 0; round < ROUNDS; round++) {
      // libp2p refuses more than five inbound connections a second from one address (its inboundConnectionThreshold),
      // which a loop this tight passes on loopback; real joins are seconds apart. Rounds are paced to stay under it.
      const roundStarted = performance.now();
      await node.start();
      await node.setMode({ mode: 'lan', listen: [LOOPBACK] });
      expect(node.listenAddresses().length).toBeGreaterThan(0);
      await withTimeout(node.connect(peer.peerId, [peerAddress]), 10_000, `connect in round ${round}`).catch((error) => { throw new Error(`round ${round}: ${error.message}`); });
      expect(text(await withTimeout(node.request(peer.peerId, 'control', `round-${round}`, bytes('?')), 5_000, 'request'))).toBe(`ok round-${round}`);
      // A mode change closes every connection and listener; the caller connects again afterwards.
      await node.setMode({ mode: 'lan', listen: [LOOPBACK] });
      expect(node.peer(peer.peerId)).toBeUndefined();
      await node.setMode({ mode: 'off' });
      expect(node.listenAddresses()).toEqual([]);
      await node.stop();
      await new Promise((resolve) => setTimeout(resolve, Math.max(0, 250 - (performance.now() - roundStarted))));
    }
    await settle();
    await waitFor(() => tcpHandles().sockets <= baseline.sockets, 5_000, 'sockets to close');
    const after = tcpHandles();
    expect(after.servers).toBe(baseline.servers);
    expect(after.sockets).toBeLessThanOrEqual(baseline.sockets);
    // Timers do not grow with the rounds (a little slack for the test runner's own).
    expect(after.timers).toBeLessThanOrEqual(baseline.timers + 2);
    await waitFor(() => peer.peers().every((status) => status.state === 'closed'), 5_000, 'the peer to see every round end');
    expect(node.diagnostics()).toMatchObject({ started: false, mode: 'off', listenAddresses: [], peers: [] });
  }, 60_000);
});
