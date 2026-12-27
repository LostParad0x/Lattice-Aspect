import { describe, it, expect, afterEach } from 'vitest';
import { NodePool, bytes, containsBytes, relayServer, text, waitFor, withTimeout } from './collab-net-fixture.js';
import { peerIdFromString } from '@libp2p/peer-id';
import { circuitAddress, type PeerNodeEvents } from '../collab/net/index.js';

/**
 * Forced relay (Shared projects package 2A, 2026-11-22; BRIEF A06): two relay-only peers, with no inbound listener at
 * all, exchange frames through an in-test Circuit Relay v2 server on loopback, and the relay never reads the frames'
 * plaintext. The relay server records every byte it reads on the relayed streams in both directions (its hop and stop
 * streams, after its own hop-by-hop decryption) through libp2p's stream middleware; the test sends a known marker and
 * checks it is absent from those bytes while present at the far peer. That is end-to-end Noise inside the relay's
 * stream, which the connection also reports (encryption /noise on a /p2p-circuit address).
 *
 * Hard limits for this file: at most 6 libp2p nodes in total (NodePool refuses a seventh; this file makes 3), every test
 * has a 30-second timeout, every node is stopped in afterEach whatever happened, nothing listens anywhere but
 * 127.0.0.1 (the relay; the two peers listen nowhere), and no multicast is sent (nearby discovery is a stand-in).
 */

const pool = new NodePool();
afterEach(async () => { await pool.stopAll(); });

describe('relay-only', () => {
  it('two relay-only peers exchange frames through a relay that sees no plaintext', async () => {
    const relay = await relayServer(pool);
    const relayAddress = `${relay.address.includes('/p2p/') ? relay.address : `${relay.address}/p2p/${relay.node.peerId.toString()}`}`;
    const host = await pool.peer();
    const guest = await pool.peer();
    const relayEvents: Array<PeerNodeEvents['relay']> = [];
    host.on('relay', (event) => relayEvents.push(event));
    await host.setMode({ mode: 'relay-only', relays: [relayAddress] });
    await guest.setMode({ mode: 'relay-only', relays: [relayAddress] });
    await waitFor(() => host.diagnostics().relays[0]?.state === 'reserved' && guest.diagnostics().relays[0]?.state === 'reserved', 10_000, 'both reservations');
    expect(relayEvents.map((event) => event.state)).toEqual(['reserving', 'reserved']);

    // No inbound listener: every address a relay-only node has goes through the relay.
    expect(host.listenAddresses().length).toBeGreaterThan(0);
    expect(host.listenAddresses().every((address) => address.includes('/p2p-circuit'))).toBe(true);
    // A direct address is not even dialled in relay-only mode.
    await expect(guest.connect(host.peerId, ['/ip4/127.0.0.1/tcp/9'])).rejects.toMatchObject({ code: 'invalid-address' });

    const marker = 'PLAINTEXT-MARKER-7f3a9c-only-the-peers-may-read-this';
    const seen: string[] = [];
    host.onMessage('docs', (_peer, body, id) => { seen.push(`${id}:${text(body)}`); });
    host.onRequest('control', (_peer, id, body) => bytes(`${text(body)} back for ${id}`));

    const status = await withTimeout(guest.connect(host.peerId, [circuitAddress(relayAddress, host.peerId)]), 10_000, 'relayed connect');
    expect(status.state).toBe('connected-relay');
    expect(status.route).toBe('relay');
    expect(status.connections[0]).toMatchObject({ route: 'relay', encryption: '/noise', limits: null });
    expect(status.connections[0]!.remoteAddr).toContain('/p2p-circuit');

    const before = relay.observed.length;
    for (let n = 0; n < 5; n++) await guest.send(host.peerId, 'docs', bytes(`${marker}-${n}`), { id: `doc-${n}` });
    const answer = await withTimeout(guest.request(host.peerId, 'control', 'req-1', bytes(marker)), 5_000, 'relayed request');
    await waitFor(() => seen.length === 5, 5_000, 'five relayed frames');

    expect(seen).toEqual([0, 1, 2, 3, 4].map((n) => `doc-${n}:${marker}-${n}`));
    expect(text(answer)).toBe(`${marker} back for req-1`);
    // The relay did carry the traffic, in both directions, and none of it was the marker in the clear.
    const carried = relay.observed.slice(before).reduce((sum, chunk) => sum + chunk.length, 0);
    expect(carried).toBeGreaterThan(5 * marker.length);
    expect(containsBytes(relay.observed, bytes(marker))).toBe(false);
    expect(containsBytes(relay.observed, bytes('PLAINTEXT-MARKER'))).toBe(false);
    // The recorder does see what the relay itself reads in the clear: the circuit request naming the host.
    expect(containsBytes(relay.observed, peerIdFromString(host.peerId).toMultihash().bytes)).toBe(true);
    await waitFor(() => host.peer(guest.peerId)?.state === 'connected-relay', 5_000, 'host sees the guest through the relay');
  }, 30_000);
});
