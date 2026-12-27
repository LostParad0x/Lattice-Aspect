import { describe, it, expect, afterEach, vi } from 'vitest';
import { NodePool, bytes, peerNodeInternals, relayServer, withTimeout } from './collab-net-fixture.js';
import type { PeerNode } from '../collab/net/index.js';

/**
 * The 2A second fix pass, items 3 and 4 (Shared projects package 2A, re-review of 2026-11-22): an exchange with a relay
 * whose deadline passes while its stream is being opened ends at once (it used to wait for the relay to close), and a
 * relay listener whose cleanup fields libp2p renamed is counted and said once to the log instead of skipped quietly.
 *
 * Hard limits for this file: at most 6 libp2p nodes in total (NodePool refuses a seventh; this file makes 3), every test
 * has a 60-second timeout, every node is stopped in afterEach whatever happened, nothing listens anywhere but 127.0.0.1,
 * and no multicast is sent (nearby discovery is a stand-in).
 */

const pool = new NodePool();
afterEach(async () => { await pool.stopAll(); vi.restoreAllMocks(); });

describe('fix pass 2: cleanup', () => {
  it('an exchange whose deadline passes while its stream opens ends at once (item 3)', async () => {
    const relay = await relayServer(pool);
    // The relay takes the stream and never answers or closes it.
    await relay.node.handle('/lattice-test/silent/1.0.0', () => {});
    const node = await pool.peer();
    const relayAddress = relay.address.includes('/p2p/') ? relay.address : `${relay.address}/p2p/${relay.node.peerId.toString()}`;
    await node.setMode({ mode: 'relay-only', relays: [relayAddress] });
    const raw = peerNodeInternals(node).node as unknown as { dialProtocol(...args: unknown[]): Promise<unknown> };
    const dialProtocol = raw.dialProtocol.bind(raw);
    const controller = new AbortController();
    // The caller gives up in the gap after the stream opened and before the exchange listened for that.
    raw.dialProtocol = async (...args: unknown[]) => { const stream = await dialProtocol(...args); controller.abort(); return stream; };
    const started = Date.now();
    const outcome = await withTimeout(node.exchangeWithRelay(relay.node.peerId.toString(), '/lattice-test/silent/1.0.0', bytes('hi'), { maxReplyBytes: 1024, timeoutMs: 30_000, signal: controller.signal })
      .then(() => 'answered', (error: { code?: string }) => error.code), 5_000, 'the exchange to end');
    expect(outcome).toBe('aborted');
    expect(Date.now() - started).toBeLessThan(3_000);
  }, 60_000);

  it('a relay listener whose cleanup fields are gone is counted and said once (item 4)', async () => {
    const node = await pool.peer();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const internals = node as unknown as { circuitListeners: Set<unknown>; detachCircuit(listener: unknown): void };
    // A listener this node made for a relay, as a later libp2p might shape it: no reservation store fields.
    const renamed = { close: async () => {} };
    internals.circuitListeners.add(renamed);
    internals.detachCircuit(renamed);
    internals.detachCircuit(renamed);
    // Any other listener (TCP) has nothing to take off and is not a miss.
    internals.detachCircuit({ close: async () => {} });
    expect((node as PeerNode).diagnostics().circuitCleanupMisses).toBe(2);
    expect(warn).toHaveBeenCalledTimes(1);
    expect(String(warn.mock.calls[0]![0])).toMatch(/circuit relay/);
  }, 60_000);
});
