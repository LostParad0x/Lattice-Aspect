import { describe, it, expect, afterEach } from 'vitest';
import { multiaddr } from '@multiformats/multiaddr';
import { peerIdFromString } from '@libp2p/peer-id';
import { FakeNearby, NodePool, listenLoopback, newKey, peerNodeInternals, withTimeout } from './collab-net-fixture.js';
import { peerIdOfKey, type NearbyDiscovery, type PeerNode } from '../collab/net/index.js';

/**
 * The 2A second fix pass, items 2, 6 and 7 (Shared projects package 2A, re-review of 2026-11-22): lan mode listens only
 * on literal addresses and never on a wildcard in any spelling; peer text reaching the dial record is cleaned and cut
 * short; nearby sightings (unauthenticated multicast) make few addresses dialable, for a short time, and are withdrawn
 * on every mode change and when nearby discovery is turned off.
 *
 * Fix pass 3, item 6: a sighting steers a dial only for a peer the caller asked to connect to, and only a few a while.
 *
 * Hard limits for this file: at most 6 libp2p nodes in total (NodePool refuses a seventh; this file makes 5), every test
 * has a 60-second timeout, every node is stopped in afterEach whatever happened, nothing listens anywhere but 127.0.0.1
 * (the wildcard test replaces the node's listen with a refusal first, so even a regression could not listen on a
 * wildcard), and no multicast is sent (nearby discovery is a stand-in).
 */

const pool = new NodePool();
afterEach(async () => { await pool.stopAll(); });

const transportManager = (node: PeerNode) => (peerNodeInternals(node).hooks().transportManager as unknown as { listen(addresses: unknown[]): Promise<void> });

describe('fix pass 2: addresses', () => {
  it('refuses host names and every wildcard spelling before anything listens (item 2)', async () => {
    const node = await pool.peer();
    const manager = transportManager(node);
    const asked: string[] = [];
    // Nothing in this test may listen: the node's listen is replaced by one that records and refuses.
    manager.listen = async (addresses: unknown[]) => { asked.push(...addresses.map(String)); throw new Error('this test never listens'); };
    const refused = [
      '/dns4/0.0.0.0/tcp/0', '/dns6/::/tcp/0', '/dns/0.0.0.0/tcp/0', '/dns4/localhost/tcp/0', '/dnsaddr/localhost',
      '/ip6/::ffff:0.0.0.0/tcp/0', '/ip6/::ffff:0:0/tcp/0', '/ip6/0:0:0:0:0:0:0:0/tcp/0', '/ip6/0::0/tcp/0', '/ip6/::0.0.0.0/tcp/0',
      '/ip4/0.0.0.0/tcp/0/ws', '/ip6/::/tcp/0/ws', '/dns4/0.0.0.0/tcp/0/ws', '/ip6zone/x/ip6/::/tcp/0', '/ip4/0.0.0.0/udp/0',
      '/ip4/0.0.0.0/tcp/0', '/ip6/::/tcp/0',
    ];
    for (const address of refused) {
      await expect(node.setMode({ mode: 'lan', listen: [address] }), address).rejects.toMatchObject({ code: 'invalid-address' });
      await expect(node.setMode({ mode: 'lan', listen: ['/ip4/127.0.0.1/tcp/0', address] }), `${address} beside loopback`).rejects.toMatchObject({ code: 'invalid-address' });
    }
    // allowWildcard lets the unspecified address through, never a host name.
    for (const address of ['/dns4/0.0.0.0/tcp/0', '/dns6/::/tcp/0', '/dns4/localhost/tcp/0']) {
      await expect(node.setMode({ mode: 'lan', listen: [address], allowWildcard: true }), address).rejects.toMatchObject({ code: 'invalid-address' });
    }
    expect(asked).toEqual([]);
    expect(node.mode).toBe('off');
    expect(node.listenAddresses()).toEqual([]);
  }, 60_000);

  it('makes few sighted addresses dialable, briefly, and withdraws them on a mode change or when discovery stops (items 6 and 7)', async () => {
    const fake = new FakeNearby();
    const node = await pool.peer({ nearby: () => fake as unknown as NearbyDiscovery, limits: { sightingTtlMs: 400 } });
    await listenLoopback(node);
    const internals = peerNodeInternals(node);
    const c = peerIdOfKey(await newKey());
    const addresses = Array.from({ length: 20 }, (_, n) => multiaddr(`/ip4/127.0.0.1/tcp/${20_000 + n}`));
    const long = multiaddr(`/dns4/${'a'.repeat(60)}.${'b'.repeat(60)}.${'c'.repeat(60)}.${'d'.repeat(60)}.example/tcp/1`);
    const dialable = (port: number) => !internals.denyDial(multiaddr(`/ip4/127.0.0.1/tcp/${port}/p2p/${c}`));
    const announce = () => fake.announce({ id: peerIdFromString(c), multiaddrs: [long, ...addresses] });
    // Since fix pass 3 a sighting allows a dial only for a peer the caller asked to connect to, and only a few such dials
    // a while: this test is about which addresses and for how long, so the peer is wanted and the rate is lifted here.
    const seams = node as unknown as { newLink(id: unknown): { wanted: unknown }; sightingDials: { take(): boolean } };
    const want = () => { seams.newLink(peerIdFromString(c)).wanted = [multiaddr(`/ip4/127.0.0.1/tcp/1/p2p/${c}`)]; };
    seams.sightingDials = { take: () => true };
    want();

    await node.setNearby(true);
    announce();
    const found = node.diagnostics().discovery.found;
    expect(found).toHaveLength(1);
    // The over-long address is dropped, and only the first eight of the rest are kept and shown.
    expect(found[0]!.addresses).toEqual(addresses.slice(0, 8).map(String));
    expect(dialable(20_000)).toBe(true);
    expect(dialable(20_007)).toBe(true);
    expect(dialable(20_008)).toBe(false);
    // Briefly: once the sighting is older than sightingTtlMs it allows nothing.
    await new Promise((resolve) => setTimeout(resolve, 500));
    expect(dialable(20_000)).toBe(false);
    expect(node.diagnostics().discovery.found).toEqual([]);

    // Turning discovery off withdraws a fresh sighting at once.
    announce();
    expect(dialable(20_000)).toBe(true);
    await node.setNearby(false);
    expect(dialable(20_000)).toBe(false);
    expect(node.diagnostics().discovery.found).toEqual([]);

    // So does a mode change, even back to the same mode.
    await node.setNearby(true);
    announce();
    expect(dialable(20_000)).toBe(true);
    await listenLoopback(node);
    expect(dialable(20_000)).toBe(false);
  }, 60_000);

  it('a sighting steers no dial for a peer the caller did not ask for, and only a few dials for one it did (fix pass 3, item 6)', async () => {
    const fake = new FakeNearby();
    const node = await pool.peer({ nearby: () => fake as unknown as NearbyDiscovery });
    await listenLoopback(node);
    const internals = peerNodeInternals(node);
    const c = peerIdOfKey(await newKey());
    await node.setNearby(true);
    fake.announce({ id: peerIdFromString(c), multiaddrs: [multiaddr('/ip4/127.0.0.1/tcp/20100')] });
    const dial = () => internals.denyDial(multiaddr(`/ip4/127.0.0.1/tcp/20100/p2p/${c}`)) ? 'refused' : 'allowed';
    // Nobody asked to connect to c: the sighting allows nothing, however often it is tried.
    expect(Array.from({ length: 10 }, dial)).toEqual(Array(10).fill('refused'));
    expect(node.diagnostics().sightingDialsRefused).toBe(0);
    // Once the caller wants c, the sighting allows a burst of four dials, then refuses until its rate refills.
    (node as unknown as { newLink(id: unknown): { wanted: unknown } }).newLink(peerIdFromString(c)).wanted = [multiaddr(`/ip4/127.0.0.1/tcp/1/p2p/${c}`)];
    expect(Array.from({ length: 6 }, dial)).toEqual(['allowed', 'allowed', 'allowed', 'allowed', 'refused', 'refused']);
    expect(node.diagnostics().sightingDialsRefused).toBe(2);
    // The address the caller itself gave is never rate limited.
    expect(Array.from({ length: 6 }, () => internals.denyDial(multiaddr(`/ip4/127.0.0.1/tcp/1/p2p/${c}`)))).toEqual(Array(6).fill(false));
  }, 60_000);

  it('cleans and cuts short the words a failed connection leaves in the dial record (item 6)', async () => {
    const a = await pool.peer();
    const b = await pool.peer();
    await listenLoopback(a);
    const addressB = await listenLoopback(b);
    // A connection whose hello fails with words that could have come from the peer: control characters and 3,000 more.
    const internals = a as unknown as { ensureConnLink(connection: unknown): unknown };
    const original = internals.ensureConnLink.bind(a);
    internals.ensureConnLink = () => {
      const failed = Promise.reject(new Error(`peer said \u0007\u001b[31m‮${'z'.repeat(3_000)}`));
      failed.catch(() => {});
      return { whenReady: failed };
    };
    try {
      await expect(withTimeout(a.connect(b.peerId, [addressB]), 10_000, 'connect')).rejects.toThrow();
    } finally {
      internals.ensureConnLink = original;
    }
    const record = a.diagnostics().dialAttempts.at(-1)!;
    expect(record.ok).toBe(false);
    expect(record.error!.length).toBeLessThanOrEqual(400);
    // eslint-disable-next-line no-control-regex
    expect(/[\u0000-\u001f\u007f-\u009f‮]/.test(record.error!)).toBe(false);
    expect(record.error!.startsWith('peer said')).toBe(true);
  }, 60_000);
});
