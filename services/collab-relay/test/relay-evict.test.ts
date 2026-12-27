// Caps (test/helpers.ts): at most 5 libp2p nodes in this file (it starts 4: a relay and three peers without a grant), no
// HTTP server, no raw socket, everything on 127.0.0.1, the test with its own time limit, everything stopped in afterEach.
//
// Third fix pass, item 6: the share for connections without a grant was easy to fill (16 IPv4 addresses holding 8 each,
// reconnecting every 10 s), and a member who was new or whose address had changed was then REFUSED. Now the newcomer
// gets in and the oldest connection without a grant is closed, so an attacker must keep reconnecting faster than honest
// clients arrive; the per-client cap still refuses.
import { afterEach, describe, expect, it } from 'vitest';
import { cleanup, sleep, startPeer, startTestRelay, testConfig, until } from './helpers.js';

afterEach(cleanup, 15000);

describe('a full share of connections without a grant', () => {
  it('closes the oldest grantless connection for a newcomer instead of refusing it; the per-client cap still refuses', { timeout: 30000 }, async () => {
    // 8 slots, a quarter (2) for connections without a grant, at most 3 per client (every peer here is 127.0.0.1)
    const config = testConfig({ RELAY_MAX_CONNECTIONS: '8', RELAY_UNBOUND_SHARE_PERCENT: '25', RELAY_UNBOUND_PER_ADDRESS: '3', RELAY_UNBOUND_IDLE_SECONDS: '15', RELAY_UNBOUND_MAX_AGE_SECONDS: '20' });
    const { relay, metrics, tcpAddr } = await startTestRelay(config);
    const [p1, p2, p3] = [await startPeer(), await startPeer(), await startPeer()];
    for (const p of [p1, p2, p3]) await p.start();
    await p1.dial(tcpAddr, { signal: AbortSignal.timeout(5000) });
    await sleep(50);
    await p2.dial(tcpAddr, { signal: AbortSignal.timeout(5000) });
    await until(() => relay.node.getConnections().length === 2, 3000, 'two grantless connections');

    // the share is full; the newcomer gets in, and the oldest (p1) is closed for it
    await p3.dial(tcpAddr, { signal: AbortSignal.timeout(5000) });
    expect(p3.getConnections(relay.peerId)).toHaveLength(1);
    await until(() => p1.getConnections(relay.peerId).length === 0, 3000, 'the oldest grantless connection to be closed');
    expect(p2.getConnections(relay.peerId)).toHaveLength(1);
    expect(metrics.value('relay_idle_connections_closed_total', { reason: 'evicted' })).toBe(1);
    expect(metrics.value('relay_inbound_refused_total', { reason: 'unbound-full' })).toBe(0);

    // p1 coming back closes the next oldest (p2): an attacker holding the share has to keep reconnecting to keep it
    // (the per-client cap, which still refuses, is covered in relay-slots.test.ts)
    await p1.dial(tcpAddr, { signal: AbortSignal.timeout(5000) });
    await until(() => p2.getConnections(relay.peerId).length === 0, 3000, 'the next oldest to make room');
    expect(metrics.value('relay_idle_connections_closed_total', { reason: 'evicted' })).toBe(2);
    await until(() => relay.node.getConnections().length === 2, 3000, 'the share back at two');
  });
});
