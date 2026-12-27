// Caps (test/helpers.ts): at most 5 libp2p nodes in this file (it starts 4: a WebSocket relay and a member, then a TCP
// relay and a member), at most 2 HTTP servers at once (the WebSocket front; the TCP front is not HTTP), at most 89 raw
// sockets at once, all on 127.0.0.1 and destroyed in afterEach, every test with its own time limit, everything stopped
// in afterEach.
//
// Second fix pass, item 1: stalled handshakes cannot fill libp2p's pending count. The reviewer's sequence: 8 client
// addresses each open 8 WebSocket upgrades and never start Noise (64 sockets, libp2p's whole pending limit) while a member
// who presented a grant a moment ago reconnects. Before this pass every new connection, the member's included, was
// refused until the stalls timed out.
import { afterEach, describe, expect, it } from 'vitest';
import { GRANT_PROTOCOL, presentGrant } from '../src/wire.js';
import { cleanup, rawSocket, rawSocketsOpen, sleep, startPeer, startTestRelay, testConfig, until, upgradeFrom } from './helpers.js';

afterEach(cleanup, 15000);

describe('stalled handshakes in front of libp2p', () => {
  it('a member reconnects while eight addresses hold stalled WebSocket upgrades; the stalls end at the deadline', { timeout: 30000 }, async () => {
    const config = testConfig({
      RELAY_TCP_PORT: '', RELAY_WS_PORT: '0', RELAY_TRUST_PROXY: 'true', RELAY_TRUSTED_PROXIES: '127.0.0.1',
      RELAY_CONNECTIONS_PER_SECOND_PER_HOST: '100', RELAY_HANDSHAKE_DEADLINE_MS: '3000',
    });
    const { relay, grants, metrics, wsAddr } = await startTestRelay(config);
    const member = await startPeer({ ws: true });
    await member.start();
    const token = grants.issue({ ttlSeconds: 600 }).token;

    // the honest handshake on loopback, through the front: what the deadline has to leave room for
    const t0 = performance.now();
    await member.dial(wsAddr!, { signal: AbortSignal.timeout(5000) });
    const honestMs = performance.now() - t0;
    console.log(`honest WebSocket dial through the front, Noise and yamux included: ${honestMs.toFixed(1)} ms`);
    expect(await presentGrant(() => member.dialProtocol(wsAddr!, GRANT_PROTOCOL), token)).toMatchObject({ ok: true });
    await member.hangUp(relay.peerId);
    await until(() => relay.node.getConnections().length === 0, 5000, 'the member to leave');

    // 8 addresses × 8 stalled upgrades; addresses 7 and 8 are two hosts of one IPv6 /64, which counts as one client
    const clients = ['203.0.113.1', '203.0.113.2', '203.0.113.3', '203.0.113.4', '203.0.113.5', '203.0.113.6', '2001:db8:1:2::7', '2001:db8:1:2::8'];
    for (const c of clients) for (let i = 0; i < 8; i++) upgradeFrom(relay.wsPort()!, c);
    // (a fixed pause rather than a counter, so this first part runs unchanged against a build without the gate)
    await sleep(700);
    // the reviewer's check: the member reconnects while the stalls are in place, and gets in at once
    const back = performance.now();
    await member.dial(wsAddr!, { signal: AbortSignal.timeout(2500) });
    expect(await presentGrant(() => member.dialProtocol(wsAddr!, GRANT_PROTOCOL), token)).toMatchObject({ ok: true });
    expect(performance.now() - back).toBeLessThan(2000);
    // each client held at most its two places (the shared /64 two between its hosts): 14 of 64, the rest refused
    expect(metrics.value('relay_inbound_refused_total', { reason: 'pending-client' })).toBe(64 - 7 * 2);
    expect(relay.sizes().gatePendingTotal).toBe(7 * 2);

    // a wider attack: twelve more addresses fill the general places (48 less the 16 reserved); a new stranger is
    // refused, and the member, leaving and coming back, gets one of the reserved places
    await member.hangUp(relay.peerId);
    for (let n = 10; n < 22; n++) for (let i = 0; i < 2; i++) upgradeFrom(relay.wsPort()!, `198.51.100.${n}`);
    await until(() => relay.sizes().gatePendingTotal === config.pendingMax - config.pendingReserved, 5000, 'the stalls to fill the general places');
    upgradeFrom(relay.wsPort()!, '198.51.100.99');
    await until(() => metrics.value('relay_inbound_refused_total', { reason: 'pending-full' }) >= 7, 3000, 'the stranger to be refused');
    await member.dial(wsAddr!, { signal: AbortSignal.timeout(2500) });
    expect(await presentGrant(() => member.dialProtocol(wsAddr!, GRANT_PROTOCOL), token)).toMatchObject({ ok: true });

    // the stalls are closed at the deadline and nothing is left counted
    await until(() => relay.sizes().gatePendingTotal === 0 && relay.sizes().wsLive === 1, 6000, 'the deadline to close the stalls');
    expect(metrics.value('relay_inbound_refused_total', { reason: 'handshake-timeout' })).toBeGreaterThanOrEqual(config.pendingMax - config.pendingReserved);
    expect(relay.node.getConnections()).toHaveLength(1);
    await until(() => rawSocketsOpen() === 0, 3000, 'every raw socket to be closed by the relay');
  });

  it('the TCP port has the same front: stalls from one address cannot take more than its places', { timeout: 20000 }, async () => {
    const config = testConfig({ RELAY_HANDSHAKE_DEADLINE_MS: '1500' });
    const { relay, metrics, tcpAddr } = await startTestRelay(config);
    for (let i = 0; i < 6; i++) rawSocket(relay.tcpPort()!);
    await until(() => metrics.value('relay_inbound_refused_total', { reason: 'pending-client' }) === 4, 3000, 'four refusals for the busy address');
    expect(relay.sizes().gatePendingTotal).toBe(2);
    await until(() => metrics.value('relay_inbound_refused_total', { reason: 'handshake-timeout' }) === 2, 4000, 'the two stalls to time out');

    const peer = await startPeer();
    await peer.start();
    const t0 = performance.now();
    await peer.dial(tcpAddr, { signal: AbortSignal.timeout(5000) });
    console.log(`honest TCP dial through the front, Noise and yamux included: ${(performance.now() - t0).toFixed(1)} ms`);
    expect(peer.getConnections(relay.peerId)).toHaveLength(1);
    // the dialer finishes its side of the handshake a moment before the relay does
    await until(() => relay.sizes().gatePendingTotal === 0, 2000, 'the relay to see the connection open');
    expect(relay.sizes()).toMatchObject({ gatePendingTotal: 0, tcpClients: 1, tcpLive: 1 });
  });
});
