import { describe, it, expect, afterEach } from 'vitest';
import { multiaddr } from '@multiformats/multiaddr';
import { NodePool, bytes, listenLoopback, peerNodeInternals, waitFor, withTimeout } from './collab-net-fixture.js';
import { protocolFor, type PeerNodeEvents } from '../collab/net/index.js';

/**
 * The 2A fix pass, what one allowed peer can hold (Shared projects package 2A, review of 2026-11-22): connections per
 * peer, streams per channel, a deadline for finishing a frame, the length and characters of a peer's own text, and no
 * wildcard listening unless asked for.
 *
 * Hard limits for this file: at most 6 libp2p nodes in total (NodePool refuses a seventh; this file makes 5), every test
 * has a 60-second timeout, every node is stopped in afterEach whatever happened, nothing listens anywhere but
 * 127.0.0.1 (the wildcard test is refused before anything listens), and no multicast is sent.
 */

const pool = new NodePool();
afterEach(async () => { await pool.stopAll(); });

describe('fix pass: per peer', () => {
  it('caps connections per peer and streams per channel, and resets a frame left unfinished (defect 4)', async () => {
    const a = await pool.peer({ limits: { frameIdleMs: 300 } });
    const b = await pool.peer();
    const addressA = await listenLoopback(a);
    await listenLoopback(b);
    await withTimeout(b.connect(a.peerId, [addressA]), 10_000, 'connect');
    const rawB = peerNodeInternals(b).node;
    const rawA = peerNodeInternals(a).node;

    // A second connection is allowed (a relayed route being upgraded needs two); a third is refused.
    await rawB.dial(multiaddr(addressA), { force: true });
    expect(await rawB.dial(multiaddr(addressA), { force: true }).then(() => 'opened', () => 'refused')).toBe('refused');
    await new Promise((resolve) => setTimeout(resolve, 200));
    const toB = rawA.getConnections().filter((connection) => connection.status === 'open');
    expect(toB.length).toBeLessThanOrEqual(2);
    expect(b.diagnostics().refused.some((record) => record.reason === 'too-many-connections')).toBe(true);

    // Two streams per channel and connection; a third is refused.
    const connection = rawB.getConnections().find((entry) => entry.status === 'open')!;
    const docs = protocolFor('docs');
    const first = await connection.newStream(docs, { negotiateFully: true, runOnLimitedConnection: true });
    await connection.newStream(docs, { negotiateFully: true, runOnLimitedConnection: true });
    // The receiver refuses it after negotiation, so the opener may see it open for a moment before the reset.
    const third = await connection.newStream(docs, { negotiateFully: true, runOnLimitedConnection: true }).catch(() => null);
    if (third) await waitFor(() => third.status !== 'open', 5_000, 'the third stream to be refused');
    const inboundDocs = rawA.getConnections().flatMap((entry) => entry.streams).filter((stream) => stream.protocol === docs && stream.direction === 'inbound');
    expect(inboundDocs.length).toBeLessThanOrEqual(2);

    // Half a frame, then silence: the receiver resets the stream after its idle deadline.
    const rejected: Array<PeerNodeEvents['frame-rejected']> = [];
    a.on('frame-rejected', (event) => rejected.push(event));
    const prefix = new Uint8Array(4);
    new DataView(prefix.buffer).setUint32(0, 100);
    first.send(prefix);
    first.send(new Uint8Array(10));
    await waitFor(() => rejected.length > 0, 5_000, 'the idle deadline');
    expect(rejected[0]).toMatchObject({ peer: b.peerId, channel: 'docs', code: 'frame-timeout' });
    await waitFor(() => first.status !== 'open', 5_000, 'the stream to be reset');
  }, 60_000);

  it('cuts a peer\'s error text short and takes out control characters (defect 7)', async () => {
    const a = await pool.peer();
    const b = await pool.peer();
    const addressB = await listenLoopback(b);
    await listenLoopback(a);
    await withTimeout(a.connect(b.peerId, [addressB]), 10_000, 'connect');
    b.onRequest('control', () => { throw new Error(`boom\u0007\u001b[31m‮${'y'.repeat(900)}`); });
    const error = await a.request(b.peerId, 'control', 'req-1', bytes('?')).catch((caught: Error) => caught);
    expect(error).toMatchObject({ code: 'remote-error' });
    const peerText = (error as Error).message.split('could not answer: ')[1]!;
    expect(peerText.length).toBeLessThanOrEqual(200);
    // eslint-disable-next-line no-control-regex
    expect(/[\u0000-\u001f\u007f-\u009f‮]/.test(peerText)).toBe(false);
    expect(peerText.startsWith('boom')).toBe(true);
  }, 60_000);

  it('refuses wildcard listen addresses unless asked for explicitly (defect 9)', async () => {
    const node = await pool.peer();
    await expect(node.setMode({ mode: 'lan', listen: ['/ip4/0.0.0.0/tcp/0'] })).rejects.toMatchObject({ code: 'invalid-address' });
    await expect(node.setMode({ mode: 'lan', listen: ['/ip6/::/tcp/0'] })).rejects.toMatchObject({ code: 'invalid-address' });
    await expect(node.setMode({ mode: 'lan', listen: ['/ip4/127.0.0.1/tcp/0', '/ip4/0.0.0.0/tcp/0'] })).rejects.toMatchObject({ code: 'invalid-address' });
    expect(node.mode).toBe('off');
    expect(node.listenAddresses()).toEqual([]);
  }, 60_000);
});
