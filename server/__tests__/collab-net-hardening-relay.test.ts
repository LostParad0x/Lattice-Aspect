import { describe, it, expect, afterEach } from 'vitest';
import { multiaddr } from '@multiformats/multiaddr';
import { peerIdFromString } from '@libp2p/peer-id';
import { NodePool, closedPort, newKey, peerNodeInternals, relayServer, tcpTrap, waitFor, withTimeout } from './collab-net-fixture.js';
import { circuitAddress, peerIdOfKey } from '../collab/net/index.js';

/**
 * The 2A fix pass, relays (Shared projects package 2A, review of 2026-11-22): relay-only never dials a host that only
 * borrows a relay's id, circuits go only through configured relays, DCUtR does not run in relay-only mode, and relay
 * reservation attempts leave no handler and no reservation behind.
 *
 * Hard limits for this file: at most 6 libp2p nodes in total (NodePool refuses a seventh; this file makes 5), every test
 * has a 60-second timeout and every retry a fixed cap, every node is stopped in afterEach whatever happened, nothing
 * listens anywhere but 127.0.0.1 (the relay and the trap host), and no multicast is sent.
 */

const pool = new NodePool();
const traps: Array<{ close(): Promise<void> }> = [];
afterEach(async () => { await pool.stopAll(); await Promise.allSettled(traps.splice(0).map((trap) => trap.close())); });

const relayAddressOf = (relay: { address: string; node: { peerId: { toString(): string } } }) => relay.address.includes('/p2p/') ? relay.address : `${relay.address}/p2p/${relay.node.peerId.toString()}`;

describe('fix pass: relays', () => {
  it('relay-only dials no host that borrows a relay id, takes circuits only through configured relays, and runs no DCUtR (defects 3 and 8)', async () => {
    const relay = await relayServer(pool);
    const relayAddress = relayAddressOf(relay);
    const host = await pool.peer();
    const guest = await pool.peer();
    await host.setMode({ mode: 'relay-only', relays: [relayAddress] });
    await guest.setMode({ mode: 'relay-only', relays: [relayAddress] });
    await waitFor(() => host.diagnostics().relays[0]?.state === 'reserved', 10_000, 'host reservation');
    const trap = await tcpTrap();
    traps.push(trap);
    const relayId = relay.node.peerId.toString();
    const internals = peerNodeInternals(guest);

    // A direct dial to another host that names the relay's id: refused, and the host never sees a connection.
    const borrowed = `/ip4/127.0.0.1/tcp/${trap.port}/p2p/${relayId}`;
    expect(internals.denyDial(multiaddr(borrowed))).toBe(true);
    expect(await internals.node.dial(multiaddr(borrowed), { force: true }).then(() => 'opened', () => 'refused')).toBe('refused');
    // A circuit through a relay that is not configured: refused before any dial.
    await expect(guest.connect(host.peerId, [`${borrowed}/p2p-circuit`])).rejects.toMatchObject({ code: 'invalid-address' });
    await new Promise((resolve) => setTimeout(resolve, 200));
    expect(trap.connections()).toBe(0);
    // The configured relay itself is still allowed.
    expect(internals.denyDial(multiaddr(relayAddress))).toBe(false);

    // DCUtR's protocol is refused both ways on a relayed connection in relay-only mode.
    await withTimeout(guest.connect(host.peerId, [circuitAddress(relayAddress, host.peerId)]), 10_000, 'relayed connect');
    expect(await internals.node.dialProtocol(peerIdFromString(host.peerId), '/libp2p/dcutr', { runOnLimitedConnection: true }).then(() => 'opened', () => 'refused')).toBe('refused');
    expect(trap.connections()).toBe(0);
  }, 60_000);

  it('twenty failed reservation attempts leave no handler behind on libp2p\'s reservation store (defect 5)', async () => {
    const node = await pool.peer({ reconnect: { baseMs: 5, factor: 1, maxMs: 5, maxAttempts: 25 } });
    const deadRelay = `/ip4/127.0.0.1/tcp/${await closedPort()}/p2p/${peerIdOfKey(await newKey())}`;
    await node.setMode({ mode: 'relay-only', relays: [deadRelay] });
    await waitFor(() => (node.diagnostics().relays[0]?.attempt ?? 0) >= 20, 20_000, 'twenty attempts');
    const store = peerNodeInternals(node).hooks().transportManager.getTransports().find((transport) => transport.reservationStore)!.reservationStore!;
    expect(store.listenerCount('relay:created-reservation')).toBeLessThanOrEqual(1);
    expect(store.listenerCount('relay:removed')).toBeLessThanOrEqual(1);
  }, 60_000);

  it('a reservation still being made when the mode changes leaves no reservation or circuit address behind (defect 5)', async () => {
    const relay = await relayServer(pool);
    const node = await pool.peer();
    await node.setMode({ mode: 'relay-only', relays: [relayAddressOf(relay)] });
    // At once, while the reservation is under way.
    await node.setMode({ mode: 'off' });
    await new Promise((resolve) => setTimeout(resolve, 1_500));
    const store = peerNodeInternals(node).hooks().transportManager.getTransports().find((transport) => transport.reservationStore)!.reservationStore!;
    expect(store.reservationCount()).toBe(0);
    expect(node.listenAddresses()).toEqual([]);
    expect(store.listenerCount('relay:created-reservation')).toBe(0);
  }, 60_000);
});
