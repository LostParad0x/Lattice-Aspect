import { describe, it, expect, afterEach } from 'vitest';
import { NodePool, bytes, listenLoopback, newKey, text, waitFor, withTimeout } from './collab-net-fixture.js';
import { peerIdOfKey, type PeerNodeEvents } from '../collab/net/index.js';

/**
 * The peer network layer over a direct loopback connection (Shared projects package 2A, 2026-11-22; BRIEF A03, A04).
 *
 * Hard limits for this file: at most 6 libp2p nodes in total (NodePool refuses a seventh; this file makes 6), every test
 * has a 20-second timeout, every node is stopped in afterEach whatever happened, nothing listens anywhere but
 * 127.0.0.1, and no multicast is sent (each node's nearby discovery is a stand-in that sends nothing).
 */

const pool = new NodePool();
afterEach(async () => { await pool.stopAll(); });

describe('direct connection', () => {
  it('connects directly, says hello, and carries messages and requests with the caller\'s ids', async () => {
    const a = await pool.peer();
    const b = await pool.peer();
    const addressA = await listenLoopback(a);
    await listenLoopback(b);
    const routes: Array<PeerNodeEvents['route']> = [];
    b.on('route', (event) => routes.push(event));
    const seen: Array<[string, string, string]> = [];
    a.onMessage('events', (peer, body, id) => { seen.push([peer, id, text(body)]); });
    a.onRequest('control', (peer, id, body) => bytes(`answer to ${id}: ${text(body)} from ${peer === b.peerId ? 'b' : '?'}`));

    // Manual dialling by multiaddr: what a person uses when discovery is blocked (A04).
    const status = await withTimeout(b.connect(a.peerId, [addressA]), 10_000, 'connect');
    expect(status.state).toBe('connected-direct');
    expect(status.route).toBe('direct');
    expect(status.connections[0]).toMatchObject({ route: 'direct', encryption: '/noise', ready: true, remoteHello: { major: 1, minor: 0, capabilities: [] } });
    expect(status.connections[0]!.multiplexer).toMatch(/yamux/);
    expect(routes).toContainEqual({ peer: a.peerId, from: 'none', to: 'direct' });

    await expect(b.send(a.peerId, 'events', bytes('hello'), { id: 'evt-1' })).resolves.toBe('sent');
    await expect(b.send(a.peerId, 'events', bytes('again'), { id: 'evt-1' })).resolves.toBe('sent');
    await waitFor(() => seen.length === 2, 5_000, 'two events');
    // A duplicate id arrives as sent: deduplication is the caller's.
    expect(seen).toEqual([[b.peerId, 'evt-1', 'hello'], [b.peerId, 'evt-1', 'again']]);

    const answer = await withTimeout(b.request(a.peerId, 'control', 'req-42', bytes('ping')), 5_000, 'request');
    expect(text(answer)).toBe('answer to req-42: ping from b');
    await waitFor(() => a.peer(b.peerId)?.state === 'connected-direct', 5_000, 'a sees b');
    expect(a.peer(b.peerId)!.reason).toBe('inbound');
  }, 20_000);

  it('refuses an answer from another identity than the one expected (identity-mismatch)', async () => {
    const real = await pool.peer();
    const dialer = await pool.peer();
    const address = await listenLoopback(real);
    await listenLoopback(dialer);
    const bare = address.replace(`/p2p/${real.peerId}`, '');
    const someoneElse = peerIdOfKey(await newKey());

    // The address answers as `real`; the dial expected someone else.
    const dial = dialer.connect(someoneElse, [bare]);
    await expect(withTimeout(dial, 10_000, 'mismatched dial')).rejects.toMatchObject({ code: 'identity-mismatch' });
    expect(dialer.peer(someoneElse)?.state).toBe('closed');
    expect(dialer.peer(someoneElse)?.reason).toBe('identity-mismatch');
    expect(dialer.peer(real.peerId)).toBeUndefined();
    expect(dialer.diagnostics().identityMismatches.at(-1)).toMatchObject({ expected: someoneElse });

    // An address that itself names another peer is refused before any dial.
    await expect(dialer.connect(someoneElse, [address])).rejects.toMatchObject({ code: 'identity-mismatch' });
  }, 20_000);

  it('the gate refuses an unknown peer, inbound and outbound, before any application stream', async () => {
    const knownKey = await newKey();
    const known = peerIdOfKey(knownKey);
    let streams = 0;
    const host = await pool.peer({ allow: (peer) => peer === known });
    const stranger = await pool.peer();
    host.onMessage('events', () => { streams++; });
    host.onRequest('control', () => { streams++; return bytes('no'); });
    const hostAddress = await listenLoopback(host);
    const strangerAddress = await listenLoopback(stranger);

    // Inbound: the stranger dials the host, whose gate refuses it after the handshake.
    await expect(withTimeout(stranger.connect(host.peerId, [hostAddress]), 10_000, 'refused dial')).rejects.toMatchObject({ code: expect.stringMatching(/dial-failed|connection-lost|hello-timeout/) });
    await waitFor(() => host.diagnostics().refused.length > 0, 5_000, 'refusal recorded');
    expect(host.diagnostics().refused[0]).toMatchObject({ peer: stranger.peerId, direction: 'inbound' });
    expect(host.peer(stranger.peerId)).toBeUndefined();

    // Outbound: the host dials the stranger, and its own gate refuses the answer.
    await expect(withTimeout(host.connect(stranger.peerId, [strangerAddress]), 10_000, 'outbound refusal')).rejects.toMatchObject({ code: 'denied' });
    expect(host.peer(stranger.peerId)?.reason).toBe('denied');
    expect(host.diagnostics().refused.at(-1)).toMatchObject({ peer: stranger.peerId, direction: 'outbound' });
    expect(streams).toBe(0);
    expect(pool.count).toBeLessThanOrEqual(6);
  }, 20_000);
});
