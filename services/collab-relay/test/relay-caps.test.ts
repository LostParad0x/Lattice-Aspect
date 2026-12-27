// Caps (test/helpers.ts): at most 5 libp2p nodes in this file (it starts 4: a relay, a grant holder, a second peer of the
// same grant and a third party), no HTTP server, no raw socket, everything on 127.0.0.1, every test with its own time
// limit, everything stopped in afterEach.
//
// Second fix pass, item 2: connections from a peer bound to a grant were left out of every count, and libp2p has no
// inbound cap per peer, so one grant holder forcing new dials took all 8 of 8 slots and a third party was refused. Now a
// peer id holds at most RELAY_MAX_CONNECTIONS_PER_PEER connections and a grant's peers together a capped share.
import { afterEach, describe, expect, it } from 'vitest';
import { GRANT_PROTOCOL, presentGrant } from '../src/wire.js';
import { cleanup, startPeer, startTestRelay, testConfig, until } from './helpers.js';

afterEach(cleanup, 15000);

describe('connection caps per peer and per grant', () => {
  it('one grant holder forcing many connections cannot keep a third party out; a grant\'s peers share a capped number', { timeout: 30000 }, async () => {
    // 8 slots: a grant may hold a quarter (2), each peer id 2
    const config = testConfig({ RELAY_MAX_CONNECTIONS: '8', RELAY_UNBOUND_SHARE_PERCENT: '25', RELAY_UNBOUND_IDLE_SECONDS: '10', RELAY_UNBOUND_MAX_AGE_SECONDS: '20' });
    const { relay, grants, metrics, tcpAddr } = await startTestRelay(config);
    const holder = await startPeer();
    await holder.start();
    const g = grants.issue({ ttlSeconds: 600 });
    const reply = await presentGrant(() => holder.dialProtocol(tcpAddr, GRANT_PROTOCOL), g.token);
    expect(reply).toMatchObject({ ok: true });

    // the reviewer's sequence: forced dials, one after another, each asking for a new connection
    for (let i = 0; i < 8; i++) { try { await holder.dial(tcpAddr, { force: true, signal: AbortSignal.timeout(3000) }); } catch { /* refused over the cap */ } }

    // the reviewer's check: a third party still gets in
    const third = await startPeer();
    await third.start();
    await third.dial(tcpAddr, { signal: AbortSignal.timeout(5000) });
    expect(third.getConnections(relay.peerId)).toHaveLength(1);
    await until(() => relay.node.getConnections(holder.peerId).length <= 2, 3000, 'the holder to be held to two connections');
    expect(metrics.value('relay_inbound_refused_total', { reason: 'peer-full' })).toBeGreaterThanOrEqual(6);
    // the grant presentation says what the caps are
    expect(reply).toMatchObject({ limits: { connectionsPerPeer: 2, connectionsPerGrant: 2 } });

    // a second peer of the same grant: its connection is admitted before it binds, then closed as the newest over the
    // grant's two once it presents the grant (the grant already holds two through the first peer)
    const second = await startPeer();
    await second.start();
    await presentGrant(() => second.dialProtocol(tcpAddr, GRANT_PROTOCOL), g.token).catch(() => undefined);
    await until(() => relay.node.getConnections(second.peerId).length === 0, 5000, 'the second peer to be closed over the grant cap');
    expect(metrics.value('relay_inbound_refused_total', { reason: 'grant-full' })).toBeGreaterThanOrEqual(1);
    expect(relay.node.getConnections(holder.peerId).length).toBeLessThanOrEqual(2);
    expect(third.getConnections(relay.peerId)).toHaveLength(1);
  });
});
