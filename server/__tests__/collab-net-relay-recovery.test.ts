import { describe, it, expect, afterEach } from 'vitest';
import { NodePool, bytes, relayServer, text, waitFor, withTimeout } from './collab-net-fixture.js';
import { circuitAddress, isNetError, type PeerNodeEvents } from '../collab/net/index.js';

/**
 * A relay drops mid-exchange and another route returns (Shared projects package 2A, 2026-11-22; BRIEF A07 and the
 * duplicate half of A28). Two relay-only peers hold reservations on two relays; the one carrying their connection is
 * stopped while requests are in flight. The guest reconnects with bounded backoff through the other relay, and the
 * caller re-sends what was not answered under the same ids. Every id is answered, no id is renumbered, and the host
 * sees only the caller's own ids (some twice, which is the caller's to deduplicate).
 *
 * Hard limits for this file: at most 6 libp2p nodes in total (NodePool refuses a seventh; this file makes 4), every test
 * has a 40-second timeout and every retry loop a fixed cap, every node is stopped in afterEach whatever happened,
 * nothing listens anywhere but 127.0.0.1, and no multicast is sent (nearby discovery is a stand-in).
 */

const pool = new NodePool();
afterEach(async () => { await pool.stopAll(); });

const withPeer = (relay: { address: string; node: { peerId: { toString(): string } } }) => relay.address.includes('/p2p/') ? relay.address : `${relay.address}/p2p/${relay.node.peerId.toString()}`;

describe('relay recovery', () => {
  it('keeps the caller\'s ids through a relay loss and a route through another relay', async () => {
    const first = await relayServer(pool);
    const second = await relayServer(pool);
    const relays = [withPeer(first), withPeer(second)];
    const reconnect = { baseMs: 100, factor: 2, maxMs: 1_000, maxAttempts: 20 };
    const host = await pool.peer({ reconnect });
    const guest = await pool.peer({ reconnect });
    await host.setMode({ mode: 'relay-only', relays });
    await guest.setMode({ mode: 'relay-only', relays });
    await waitFor(() => host.diagnostics().relays.every((relay) => relay.state === 'reserved'), 10_000, 'host reservations');

    const hostSaw: string[] = [];
    // The second half is held 400 ms the first time the host sees it, so those requests are in flight when the relay goes.
    const held = new Set<string>();
    host.onRequest('events', async (_peer, id, body) => {
      hostSaw.push(id);
      if (Number(id.slice(4)) >= 10 && !held.has(id)) { held.add(id); await new Promise((resolve) => setTimeout(resolve, 400)); }
      return bytes(`done ${id} ${text(body)}`);
    });
    const states: Array<PeerNodeEvents['state']> = [];
    guest.on('state', (event) => { if (event.peer === host.peerId) states.push(event); });

    await withTimeout(guest.connect(host.peerId, relays.map((relay) => circuitAddress(relay, host.peerId))), 10_000, 'connect');
    const carrying = guest.peer(host.peerId)!.connections[0]!.remoteAddr;
    const carrier = carrying.includes(first.node.peerId.toString()) ? first : second;
    const other = carrier === first ? second : first;

    // Twenty commands with the caller's own ids. Each is retried under the same id until answered (at most 15 tries).
    const ids = Array.from({ length: 20 }, (_, n) => `cmd-${String(n).padStart(2, '0')}`);
    const answers = new Map<string, string>();
    const answeredAt = new Map<string, number>();
    let retries = 0;
    const run = async (id: string) => {
      for (let attempt = 0; attempt < 15; attempt++) {
        try {
          answers.set(id, text(await guest.request(host.peerId, 'events', id, bytes(`payload-${id}`), { timeoutMs: 1_500 })));
          answeredAt.set(id, performance.now());
          return;
        } catch (error) {
          if (!isNetError(error)) throw error;
          retries++;
          await new Promise((resolve) => setTimeout(resolve, 200));
        }
      }
      throw new Error(`${id} was never answered`);
    };
    const firstHalf = ids.slice(0, 10);
    await Promise.all(firstHalf.map(run));
    // Stop the relay carrying the connection while the second half is in flight.
    const secondHalf = Promise.all(ids.slice(10).map(run));
    await waitFor(() => held.size === 10, 5_000, 'the second half reaching the host');
    await carrier.node.stop();
    const stoppedAt = performance.now();
    await withTimeout(secondHalf, 30_000, 'second half');

    expect([...answers.keys()].sort()).toEqual(ids);
    for (const id of ids) expect(answers.get(id)).toBe(`done ${id} payload-${id}`);
    // Only the caller's ids ever reached the host: none renumbered, none invented.
    expect(new Set(hostSaw)).toEqual(new Set(ids));
    // The route returned through the other relay, after a visible reconnect.
    const now = guest.peer(host.peerId)!;
    expect(now.state).toBe('connected-relay');
    expect(now.connections.find((connection) => connection.ready)!.remoteAddr).toContain(other.node.peerId.toString());
    expect(states.map((event) => event.state)).toEqual(expect.arrayContaining(['connected-relay', 'reconnecting']));
    expect(states.findIndex((event) => event.state === 'reconnecting')).toBeLessThan(states.findLastIndex((event) => event.state === 'connected-relay'));
    // The lost relay is reported as such, and the other still holds the host's reservation.
    await waitFor(() => host.diagnostics().relays.some((relay) => relay.peer === carrier.node.peerId.toString() && relay.state !== 'reserved'), 5_000, 'lost relay reported');
    expect(host.diagnostics().relays.find((relay) => relay.peer === other.node.peerId.toString())!.state).toBe('reserved');
    // The held requests were asked on the lost route and answered after it was gone: the answer found its request by
    // the caller's id on the new route (or, if it was lost, the caller's retry under the same id did; `retries` counts those).
    for (const id of ids.slice(10)) expect(answeredAt.get(id)!).toBeGreaterThan(stoppedAt);
    expect(retries).toBeLessThan(15 * 10);
  }, 40_000);
});
