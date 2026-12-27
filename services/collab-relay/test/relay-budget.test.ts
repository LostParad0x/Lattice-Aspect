// Caps (test/helpers.ts): at most 5 libp2p nodes in this file (it starts 4: a relay, a grant holder and a dialer, then
// a second relay on the same state folder), no HTTP server, no raw socket, everything on 127.0.0.1, every test with its
// own time limit, everything stopped in afterEach.
//
// Fix pass, item 2, the second fix pass, items 4 and 5, and the third fix pass, item 1: relay bandwidth is bounded over
// time per grant, each end's grant pays for the bytes that end sends (here the dialer sends and the destination only
// reads, so the dialer pays and the destination's budget stays untouched; relay-direction.test.ts is the other way round),
// and what a grant used survives a restart of the relay.
import { afterEach, describe, expect, it } from 'vitest';
import type { Libp2p } from 'libp2p';
import type { Multiaddr } from '@multiformats/multiaddr';
import { GRANT_PROTOCOL, presentGrant } from '../src/wire.js';
import { cleanup, sleep, startPeer, startTestRelay, testConfig, until } from './helpers.js';

afterEach(cleanup, 15000);

const SINK = '/lattice-test/sink/1';

/** Sends `n` bytes to the destination's sink, which reads them and answers nothing. */
async function sendBytes(from: Libp2p, to: Multiaddr, n: number) {
  const stream = await from.dialProtocol(to, SINK, { runOnLimitedConnection: true, signal: AbortSignal.timeout(8000) });
  for (let sent = 0; sent < n; sent += 8192) { try { stream.send(new Uint8Array(Math.min(8192, n - sent))); } catch { break; } await sleep(5); }
  return stream;
}

describe('grant byte budgets', () => {
  it('charges the end that sends, resets the connection that spends its budget, refuses new ones, and keeps the figure across a restart', { timeout: 50000 }, async () => {
    const config = testConfig({ RELAY_GRANT_BUDGET_BYTES: '100000', RELAY_GRANT_WAIT_MS: '8000' });
    const first = await startTestRelay(config);
    const { tcpAddr } = first;
    const a = await startPeer({ listenVia: tcpAddr });
    let sunk = 0;
    await a.handle(SINK, async (stream) => { try { for await (const c of stream) sunk += c.byteLength; } catch { /* reset */ } }, { runOnLimitedConnection: true });
    const starting = a.start();
    await sleep(50);
    const ga = first.grants.issue({ ttlSeconds: 600 }), gb = first.grants.issue({ ttlSeconds: 600 });
    expect(await presentGrant(() => a.dialProtocol(tcpAddr, GRANT_PROTOCOL), ga.token)).toMatchObject({ ok: true, limits: { budgetBytes: 100000, budgetWindowSeconds: 3600 }, budgetUsed: 0 });
    await starting;
    await until(() => a.getMultiaddrs().some((m) => m.toString().includes('/p2p-circuit')), 10000, 'the relayed address');
    const circuit = a.getMultiaddrs().find((m) => m.toString().includes('/p2p-circuit'))!;
    const b = await startPeer();
    await b.start();
    expect(await presentGrant(() => b.dialProtocol(tcpAddr, GRANT_PROTOCOL), gb.token)).toMatchObject({ ok: true });

    // 80 KiB fits in 100 000 bytes; 40 KiB more does not: that connection is reset, and the rest never arrives
    const stream = await sendBytes(b, circuit, 81920);
    await until(() => sunk === 81920, 8000, 'the bytes to arrive');
    for (let i = 0; i < 5; i++) { try { stream.send(new Uint8Array(8192)); } catch { break; } await sleep(20); }
    await until(() => b.getConnections(a.peerId).length === 0, 8000, 'the budget to reset the relayed connection');
    expect(first.metrics.value('relay_budget_resets_total', { side: 'dialer' })).toBe(1);
    expect(sunk).toBeLessThan(100000);

    // the destination sent only its half of the relayed connection's own handshake: its budget is all but untouched
    const aUsed = await presentGrant(() => a.dialProtocol(tcpAddr, GRANT_PROTOCOL), ga.token);
    expect(aUsed.ok && aUsed.budgetUsed).toBeLessThan(16384);
    const spent = await presentGrant(() => b.dialProtocol(tcpAddr, GRANT_PROTOCOL), gb.token);
    expect(spent).toMatchObject({ ok: true });
    expect(spent.ok && spent.budgetUsed).toBeGreaterThan(100000);

    // spent: a new relayed connection is refused, explicitly
    await expect(b.dialProtocol(circuit, SINK, { runOnLimitedConnection: true, signal: AbortSignal.timeout(8000) })).rejects.toThrow();
    expect(first.metrics.value('relay_connections_refused_total', { reason: 'budget-spent' })).toBe(1);

    // a restart does not hand the grant a fresh budget: the figure is read back from the state folder, rounded up
    await first.relay.stop();
    const second = await startTestRelay(config);
    const after = await presentGrant(() => b.dialProtocol(second.tcpAddr, GRANT_PROTOCOL), gb.token);
    expect(after).toMatchObject({ ok: true });
    expect(after.ok && after.budgetUsed).toBeGreaterThanOrEqual(1024 * 1024);
    const fresh = await presentGrant(() => b.dialProtocol(second.tcpAddr, GRANT_PROTOCOL), second.grants.issue({ ttlSeconds: 600 }).token);
    expect(fresh).toMatchObject({ ok: true, budgetUsed: 0 });
  });
});
