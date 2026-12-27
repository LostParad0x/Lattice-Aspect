// Caps (test/helpers.ts): at most 5 libp2p nodes in this file (it starts 4: a relay, one grant holder and two dialers),
// no HTTP server, everything on 127.0.0.1, every test with its own time limit, everything stopped in afterEach.
import { afterEach, describe, expect, it } from 'vitest';
import { GRANT_PROTOCOL, presentGrant } from '../src/wire.js';
import { cleanup, startPeer, startTestRelay, testConfig, until } from './helpers.js';

afterEach(cleanup, 15000);

const ECHO = '/lattice-test/echo/1';

describe('relayed connections per peer', () => {
  it('limits concurrent relayed connections to one peer, and hangs up on a dialer whose grant is revoked', { timeout: 40000 }, async () => {
    const config = testConfig({ RELAY_MAX_RELAYED_PER_PEER: '1', RELAY_UNBOUND_IDLE_SECONDS: '2', RELAY_GRANT_WAIT_MS: '8000' });
    const { relay, grants, metrics, tcpAddr } = await startTestRelay(config);
    const a = await startPeer({ listenVia: tcpAddr });
    await a.handle(ECHO, async (stream) => { try { for await (const c of stream) stream.send(c); await stream.close(); } catch { /* reset */ } }, { runOnLimitedConnection: true });
    const starting = a.start();
    await new Promise((r) => setTimeout(r, 50));
    expect(await presentGrant(() => a.dialProtocol(tcpAddr, GRANT_PROTOCOL), grants.issue({ ttlSeconds: 600 }).token)).toMatchObject({ ok: true });
    await starting;
    await until(() => a.getMultiaddrs().some((m) => m.toString().includes('/p2p-circuit')), 10000, 'the relayed address');
    const circuit = a.getMultiaddrs().find((m) => m.toString().includes('/p2p-circuit'))!;

    const [b, c] = [await startPeer(), await startPeer()];
    await b.start(); await c.start();
    // the two dialers hold grants (required by default); the idle check below applies once b's grant is revoked
    const gb = grants.issue({ ttlSeconds: 600 });
    expect(await presentGrant(() => b.dialProtocol(tcpAddr, GRANT_PROTOCOL), gb.token)).toMatchObject({ ok: true });
    expect(await presentGrant(() => c.dialProtocol(tcpAddr, GRANT_PROTOCOL), grants.issue({ ttlSeconds: 600 }).token)).toMatchObject({ ok: true });
    const first = await b.dialProtocol(circuit, ECHO, { runOnLimitedConnection: true, signal: AbortSignal.timeout(8000) });
    expect(first.status).toBe('open');
    await expect(c.dialProtocol(circuit, ECHO, { runOnLimitedConnection: true, signal: AbortSignal.timeout(8000) })).rejects.toThrow();
    expect(metrics.value('relay_connections_refused_total', { reason: 'destination-busy' })).toBe(1);

    // when the first relayed connection ends, the second dialer gets through
    await b.hangUp(a.peerId);
    await until(() => !relay.node.getConnections(a.peerId).some((conn) => conn.streams.some((s) => s.protocol.includes('/stop') && s.status === 'open')), 5000, 'the first relayed connection to end');
    const second = await c.dialProtocol(circuit, ECHO, { runOnLimitedConnection: true, signal: AbortSignal.timeout(8000) });
    expect(second.status).toBe('open');

    // revoking b's grant hangs up on b; a and c, bound, keep their connections
    grants.revoke(gb.grant.id);
    await relay.sweepGrants();
    await until(() => b.getConnections(relay.peerId).length === 0, 10000, 'the revoked dialer to be hung up on');
    expect(a.getConnections(relay.peerId).length).toBe(1);
    expect(c.getConnections(relay.peerId).length).toBe(1);
  });
});
