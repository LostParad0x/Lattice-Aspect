// Caps (test/helpers.ts): at most 5 libp2p nodes in this file (it starts 5: a relay and two peers, then a relay and one
// peer), at most 2 HTTP servers at once (the second relay's WebSocket listener is the only one), everything on
// 127.0.0.1, every test with its own time limit, everything stopped in afterEach.
import { afterEach, describe, expect, it } from 'vitest';
import type { Libp2p } from 'libp2p';
import { multiaddr, type Multiaddr } from '@multiformats/multiaddr';
import type { Stream } from '@libp2p/interface';
import { GRANT_PROTOCOL, presentGrant } from '../src/wire.js';
import { cleanup, rawReserve, sleep, startPeer, startTestRelay, testConfig, until } from './helpers.js';

afterEach(cleanup, 15000);

const ECHO = '/lattice-test/echo/1';

/** Opens the echo protocol through the relay and collects what comes back. */
async function openEcho(from: Libp2p, to: Multiaddr) {
  const stream: Stream = await from.dialProtocol(to, ECHO, { runOnLimitedConnection: true, signal: AbortSignal.timeout(8000) });
  const got: Uint8Array[] = [];
  let ended = false;
  void (async () => { try { for await (const c of stream) got.push(c instanceof Uint8Array ? c : c.subarray()); } catch { /* reset by the relay */ } ended = true; })();
  return { stream, received: () => got.reduce((n, c) => n + c.length, 0), text: () => Buffer.concat(got).toString(), ended: () => ended };
}

describe('relayed traffic for grant holders', () => {
  it('a reservation made at start waits for its grant; two peers exchange bytes; the byte and duration limits close the relayed connection', { timeout: 40000 }, async () => {
    const config = testConfig({ RELAY_CONNECTION_MAX_BYTES: '65536', RELAY_GRANT_WAIT_MS: '8000' });
    const { relay, grants, tcpAddr } = await startTestRelay(config);
    const a = await startPeer({ listenVia: tcpAddr });
    await a.handle(ECHO, async (stream) => { try { for await (const c of stream) stream.send(c); await stream.close(); } catch { /* reset */ } }, { runOnLimitedConnection: true });
    // the relay transport reserves while the node starts; the grant goes over the same connection a moment later
    const starting = a.start();
    await sleep(50);
    const grant = grants.issue({ ttlSeconds: 600, peers: [a.peerId.toString()] });
    expect(await presentGrant(() => a.dialProtocol(tcpAddr, GRANT_PROTOCOL), grant.token)).toMatchObject({ ok: true, limits: { relayBytes: 65536 } });
    await starting;
    await until(() => a.getMultiaddrs().some((m) => m.toString().includes('/p2p-circuit')), 10000, 'the relayed address');
    const circuit = a.getMultiaddrs().find((m) => m.toString().includes('/p2p-circuit'))!;
    expect(circuit.toString()).toContain(`/p2p/${relay.peerId.toString()}/p2p-circuit/p2p/${a.peerId.toString()}`);

    const b = await startPeer();
    await b.start();
    // dialers need a grant of their own by default (fix pass, item 2)
    expect(await presentGrant(() => b.dialProtocol(tcpAddr, GRANT_PROTOCOL), grants.issue({ ttlSeconds: 600 }).token)).toMatchObject({ ok: true });
    const echo = await openEcho(b, circuit);
    echo.stream.send(new TextEncoder().encode('hello through the relay'));
    await until(() => echo.text() === 'hello through the relay', 5000, 'the echo');
    const relayed = b.getConnections(a.peerId)[0]!;
    expect(relayed.remoteAddr.toString()).toContain('/p2p-circuit');
    expect(relayed.limits).toBeDefined();

    // 100 KiB through a 64 KiB connection: the relay resets it before it all comes back
    const chunk = new Uint8Array(16384);
    for (let i = 0; i < 7; i++) { try { echo.stream.send(chunk); } catch { break; } await sleep(20); }
    await until(() => b.getConnections(a.peerId).length === 0, 8000, 'the byte limit to close the relayed connection');
    expect(echo.received()).toBeLessThan(23 + 7 * 16384);

    // a second grant with a one-second limit replaces the binding; the next relayed connection is cut after a second
    const short = grants.issue({ ttlSeconds: 600, peers: [a.peerId.toString()], limits: { relaySeconds: 1 } });
    expect(await presentGrant(() => a.dialProtocol(tcpAddr, GRANT_PROTOCOL), short.token)).toMatchObject({ ok: true, limits: { relaySeconds: 1 } });
    const again = await openEcho(b, circuit);
    again.stream.send(new TextEncoder().encode('ping'));
    await until(() => again.text() === 'ping', 5000, 'the second echo');
    const opened = Date.now();
    await until(() => b.getConnections(a.peerId).length === 0, 6000, 'the duration limit to close the relayed connection');
    expect(Date.now() - opened).toBeGreaterThanOrEqual(500);
  });

  it('accepts grant presentation and reservation over WebSockets', { timeout: 20000 }, async () => {
    const config = testConfig({ RELAY_TCP_PORT: '', RELAY_WS_PORT: '0' });
    const { relay, grants } = await startTestRelay(config);
    // peers reach the front's port, which hands each connection to libp2p's own listener on loopback
    const wsAddr = multiaddr(`/ip4/127.0.0.1/tcp/${relay.wsPort()}/ws/p2p/${relay.peerId.toString()}`);
    const c = await startPeer({ ws: true });
    await c.start();
    const g = grants.issue({ ttlSeconds: 600 });
    expect(await presentGrant(() => c.dialProtocol(wsAddr, GRANT_PROTOCOL), g.token)).toMatchObject({ ok: true });
    expect(await rawReserve(c, wsAddr)).toBe(100);
  });
});
