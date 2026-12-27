// Caps (test/helpers.ts): at most 5 libp2p nodes in this file (it starts 5: a relay and a peer, two relays alone, then a
// relay alone), at most 2 HTTP servers at once (the WebSocket test's front and libp2p's inner WebSocket listener), raw
// sockets to the relay only on 127.0.0.1, every test with its own time limit, everything stopped in afterEach.
//
// Raw TCP sockets in this file: at most 6 at once, all destroyed in afterEach. These sockets never finish the libp2p
// handshake, so the tests that count grantless connections per client raise RELAY_PENDING_PER_CLIENT (second fix pass)
// to reach the relay's own admission check behind the front's gate.
//
// Fix pass, items 1 and 3: connections without a grant cannot keep a slot, cannot take more than their share or more
// than a few per client, and behind the proxy each real client is limited by itself.
import net from 'node:net';
import { afterEach, describe, expect, it } from 'vitest';
import { RELAY_V2_HOP_CODEC } from '@libp2p/circuit-relay-v2';
import { cleanup, onCleanup, sleep, startPeer, startTestRelay, testConfig, until } from './helpers.js';

afterEach(cleanup, 15000);

/** Opens raw TCP connections to a port; the relay's admission check sees each as a new grantless connection. */
function rawSockets(port: number, n: number): net.Socket[] {
  const out: net.Socket[] = [];
  for (let i = 0; i < n; i++) {
    const s = net.connect(port, '127.0.0.1');
    s.on('error', () => {});
    s.setTimeout(10_000, () => s.destroy());
    out.push(s);
    onCleanup(() => s.destroy());
  }
  return out;
}

/** A WebSocket upgrade request as the proxy forwards it, naming the client in X-Forwarded-For. */
function upgradeFrom(port: number, client: string): net.Socket {
  const s = net.connect(port, '127.0.0.1', () => {
    s.write(`GET / HTTP/1.1\r\nHost: relay.example.org\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\nX-Forwarded-For: ${client}\r\n\r\n`);
  });
  s.on('error', () => {});
  s.setTimeout(10_000, () => s.destroy());
  onCleanup(() => s.destroy());
  return s;
}

const tcpPort = (addr: { toString(): string }) => Number(/\/tcp\/(\d+)/.exec(addr.toString())![1]);

describe('connection slots without a grant', () => {
  it('closes a grantless peer that keeps opening empty hop streams (the reviewer\'s probe)', { timeout: 20000 }, async () => {
    const config = testConfig({ RELAY_UNBOUND_IDLE_SECONDS: '1', RELAY_UNBOUND_MAX_AGE_SECONDS: '3' });
    const { relay, metrics, tcpAddr } = await startTestRelay(config);
    const x = await startPeer();
    await x.start();
    await x.dialProtocol(tcpAddr, RELAY_V2_HOP_CODEC, { signal: AbortSignal.timeout(2000) });
    expect(x.getConnections(relay.peerId).length).toBe(1);
    const opened = Date.now();
    let holding = true;
    // the probe: hold an empty HOP stream open and open another every half second
    const probe = (async () => {
      while (holding) {
        try { await x.dialProtocol(tcpAddr, RELAY_V2_HOP_CODEC, { signal: AbortSignal.timeout(2000) }); } catch { /* closed */ }
        await sleep(500);
        if (!x.getConnections(relay.peerId).length) break;
      }
    })();
    onCleanup(() => { holding = false; return probe; });
    await until(() => x.getConnections(relay.peerId).length === 0, 8000, 'the grantless connection to be closed');
    holding = false;
    // closed for having no grant, well before the 3-second hard age, although it always held an open hop stream
    expect(Date.now() - opened).toBeLessThan(3500);
    expect(metrics.value('relay_idle_connections_closed_total', { reason: 'idle' }) + metrics.value('relay_idle_connections_closed_total', { reason: 'max-age' })).toBeGreaterThanOrEqual(1);
  });

  it('holds grantless connections to a few per client and a share of the total', { timeout: 20000 }, async () => {
    const perAddress = await startTestRelay(testConfig({ RELAY_UNBOUND_PER_ADDRESS: '2', RELAY_PENDING_PER_CLIENT: '100' }));
    rawSockets(tcpPort(perAddress.tcpAddr), 4);
    await until(() => perAddress.metrics.value('relay_inbound_refused_total', { reason: 'address-full' }) === 2, 5000, 'two refusals for the address');

    // RELAY_MAX_CONNECTIONS 8 at 25 % leaves room for two connections without a grant, from any number of clients
    const share = await startTestRelay(testConfig({ RELAY_MAX_CONNECTIONS: '8', RELAY_UNBOUND_SHARE_PERCENT: '25', RELAY_UNBOUND_PER_ADDRESS: '100', RELAY_PENDING_PER_CLIENT: '100' }));
    rawSockets(tcpPort(share.tcpAddr), 3);
    await until(() => share.metrics.value('relay_inbound_refused_total', { reason: 'unbound-full' }) === 1, 5000, 'a refusal for the share');
  });

  it('behind the proxy, limits each real client by itself and not all of them together (item 3)', { timeout: 20000 }, async () => {
    const config = testConfig({ RELAY_TCP_PORT: '', RELAY_WS_PORT: '0', RELAY_TRUST_PROXY: 'true', RELAY_TRUSTED_PROXIES: '127.0.0.1', RELAY_CONNECTIONS_PER_SECOND_PER_HOST: '2', RELAY_UNBOUND_PER_ADDRESS: '100' });
    const { relay, metrics } = await startTestRelay(config);
    const port = relay.wsPort()!;
    for (let i = 0; i < 4; i++) upgradeFrom(port, '203.0.113.10');
    await until(() => metrics.value('relay_inbound_refused_total', { reason: 'rate' }) === 2, 5000, 'two refusals for the busy client');
    for (let i = 0; i < 2; i++) upgradeFrom(port, '198.51.100.20');
    await sleep(800);
    // the other client was not refused: one shared bucket would have refused both of its connections
    expect(metrics.value('relay_inbound_refused_total', { reason: 'rate' })).toBe(2);
  });
});
