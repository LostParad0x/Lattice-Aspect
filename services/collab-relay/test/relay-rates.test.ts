// Caps (test/helpers.ts): at most 5 libp2p nodes in this file (it starts 4: a relay, a grant holder and two dialers), no
// HTTP server, no raw socket, everything on 127.0.0.1, every test with its own time limit, everything stopped in
// afterEach.
//
// Second fix pass, item 5: the destination is protected by caps rather than by paying. New relayed connections a minute
// are limited per destination for dialers it has not exchanged bytes with before, and per dialer grant whoever the
// destination is, so a stranger cannot use up a destination's allowance and lock out the peers it already works with.
import { afterEach, describe, expect, it } from 'vitest';
import type { Libp2p } from 'libp2p';
import type { Multiaddr } from '@multiformats/multiaddr';
import { GRANT_PROTOCOL, presentGrant } from '../src/wire.js';
import { cleanup, sleep, startPeer, startTestRelay, testConfig, until } from './helpers.js';

afterEach(cleanup, 15000);

const ECHO = '/lattice-test/echo/1';

describe('new relayed connections per minute', () => {
  it('per destination for strangers, per dialer grant for everyone', { timeout: 40000 }, async () => {
    const config = testConfig({ RELAY_CONNECTS_PER_DESTINATION_PER_MINUTE: '1', RELAY_GRANT_WAIT_MS: '8000' });
    const { relay, grants, metrics, tcpAddr } = await startTestRelay(config);
    const a = await startPeer({ listenVia: tcpAddr });
    await a.handle(ECHO, async (stream) => { try { for await (const c of stream) stream.send(c); await stream.close(); } catch { /* reset */ } }, { runOnLimitedConnection: true });
    const starting = a.start();
    await sleep(50);
    expect(await presentGrant(() => a.dialProtocol(tcpAddr, GRANT_PROTOCOL), grants.issue({ ttlSeconds: 600 }).token)).toMatchObject({ ok: true });
    await starting;
    await until(() => a.getMultiaddrs().some((m) => m.toString().includes('/p2p-circuit')), 10000, 'the relayed address');
    const circuit: Multiaddr = a.getMultiaddrs().find((m) => m.toString().includes('/p2p-circuit'))!;
    const [b, c] = [await startPeer(), await startPeer()];
    await b.start(); await c.start();
    for (const n of [b, c] as Libp2p[]) expect(await presentGrant(() => n.dialProtocol(tcpAddr, GRANT_PROTOCOL), grants.issue({ ttlSeconds: 600 }).token)).toMatchObject({ ok: true });

    // b's first relayed connection takes the destination's one new connection this minute, and exchanges bytes
    const s = await b.dialProtocol(circuit, ECHO, { runOnLimitedConnection: true, signal: AbortSignal.timeout(8000) });
    s.send(new TextEncoder().encode('hello'));
    await sleep(300);
    await b.hangUp(a.peerId);
    await until(() => !relay.node.getConnections(a.peerId).some((x) => x.streams.some((st) => st.protocol.includes('/stop') && st.status === 'open')), 5000, 'the relayed connection to end');

    // c is a stranger to a: refused for the destination's minute
    await expect(c.dialProtocol(circuit, ECHO, { runOnLimitedConnection: true, signal: AbortSignal.timeout(8000) })).rejects.toThrow();
    expect(metrics.value('relay_connections_refused_total', { reason: 'destination-rate' })).toBe(1);
    // b has exchanged bytes with a, so the destination's minute does not hold it back; b's own grant's minute does
    await expect(b.dialProtocol(circuit, ECHO, { runOnLimitedConnection: true, signal: AbortSignal.timeout(8000) })).rejects.toThrow();
    expect(metrics.value('relay_connections_refused_total', { reason: 'dialer-rate' })).toBe(1);
    expect(metrics.value('relay_connections_refused_total', { reason: 'destination-rate' })).toBe(1);
  });
});
