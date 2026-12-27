import { describe, it, expect, afterEach } from 'vitest';
import { createLibp2p } from 'libp2p';
import { tcp } from '@libp2p/tcp';
import { noise } from '@libp2p/noise';
import { yamux } from '@libp2p/yamux';
import { multiaddr } from '@multiformats/multiaddr';
import { LOOPBACK, NodePool, assertLoopback, listenLoopback, newKey, peerNodeInternals, waitFor, withTimeout } from './collab-net-fixture.js';
import { DEFAULT_LIMITS, FrameKind, PROTOCOL_MAJOR, PROTOCOL_MINOR, encodeFrame, encodeHello, protocolFor } from '../collab/net/index.js';

/**
 * The 2A second fix pass, items 5 and 8 (Shared projects package 2A, re-review of 2026-11-22): a peer that sends bytes
 * back on a stream this node writes loses that stream at the first byte, the frame on it is reported as not sent
 * (libp2p's abort used to report it written), and repeating it closes the peer; connections arriving together cannot
 * all pass the per-peer cap, because each is counted before the gate's first await.
 *
 * Hard limits for this file: at most 6 libp2p nodes in total (NodePool counts the plain libp2p nodes too and refuses a
 * seventh; this file makes 6), every test has a 60-second timeout, every node is stopped in afterEach whatever happened,
 * nothing listens anywhere but 127.0.0.1, and no multicast is sent (nearby discovery is a stand-in).
 */

const pool = new NodePool();
afterEach(async () => { await pool.stopAll(); });

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

async function plainNode(privateKey: Awaited<ReturnType<typeof newKey>>, listen: string[] = []) {
  assertLoopback(listen);
  return pool.track(await createLibp2p({ privateKey, addresses: { listen }, transports: [tcp()], connectionEncrypters: [noise()], streamMuxers: [yamux()] }));
}

describe('fix pass 2: per-peer limits', () => {
  it('a peer that writes back on this node\'s stream loses it at once, the frame is reported unsent, and repeating it closes the peer (item 5)', async () => {
    const a = await pool.peer({ limits: { strikesBeforeClose: 2 } });
    await listenLoopback(a);
    const rogue = await plainNode(await newKey(), [LOOPBACK]);
    const rogueAddress = `${rogue.getMultiaddrs().map(String).find((entry) => entry.startsWith('/ip4/127.0.0.1/'))!}`;
    const hello = encodeFrame({ kind: FrameKind.hello, id: '', body: encodeHello({ major: PROTOCOL_MAJOR, minor: PROTOCOL_MINOR, capabilities: [] }) }, DEFAULT_LIMITS.frameCeiling.control);
    // The rogue says its hello, reads a's, and on a's events stream stops reading (so a's write cannot finish), waits,
    // then sends 5 MiB back: past libp2p's 4 MiB buffer, which used to abort the stream and report the frame written.
    await rogue.handle(protocolFor('control'), (stream) => { stream.addEventListener('message', () => {}); });
    await rogue.handle(protocolFor('events'), (stream) => {
      stream.pause();
      setTimeout(() => { if (stream.status === 'open') stream.send(new Uint8Array(5 * 1024 * 1024)); }, 300);
    });
    rogue.addEventListener('connection:open', (event) => {
      void event.detail.newStream(protocolFor('control')).then((stream) => stream.send(hello)).catch(() => {});
    });
    await withTimeout(a.connect(rogue.peerId.toString(), [rogueAddress]), 10_000, 'connect');

    // Larger than the initial window, so it is still being written when the bytes come back.
    const big = new Uint8Array(600 * 1024);
    const first = await withTimeout(a.send(rogue.peerId.toString(), 'events', big).then(() => 'sent', (error: { code?: string }) => error.code), 10_000, 'the first send');
    expect(first).toBe('connection-lost');
    expect(a.diagnostics().strikes).toEqual([expect.objectContaining({ peer: rogue.peerId.toString(), count: 1, code: 'stream-overrun' })]);
    expect(a.peer(rogue.peerId.toString())?.state).toBe('connected-direct');

    // The next frame goes on a new stream; the rogue does it again, and the second strike closes it.
    const second = await withTimeout(a.send(rogue.peerId.toString(), 'events', big).then(() => 'sent', (error: { code?: string }) => error.code), 10_000, 'the second send');
    expect(['connection-lost', 'peer-closed']).toContain(second);
    await waitFor(() => a.peer(rogue.peerId.toString())?.state === 'closed', 5_000, 'the peer to be closed');
    expect(a.peer(rogue.peerId.toString())).toMatchObject({ state: 'closed', reason: 'misbehaving' });
  }, 60_000);

  it('connections from one peer arriving together cannot all pass the per-peer cap (item 8)', async () => {
    // The gate's own check takes 300 ms, so all three connections are inside it at the same time.
    const a = await pool.peer({ allow: async () => { await sleep(300); return true; }, limits: { helloTimeoutMs: 20_000 } });
    const addressA = await listenLoopback(a);
    const key = await newKey();
    const copies = [await plainNode(key), await plainNode(key), await plainNode(key)];
    await Promise.allSettled(copies.map((copy) => copy.dial(multiaddr(addressA))));
    await sleep(500);
    const open = peerNodeInternals(a).node.getConnections().filter((connection) => connection.status === 'open');
    expect(open.length).toBeLessThanOrEqual(DEFAULT_LIMITS.connectionsPerPeer);
    expect(a.diagnostics().refused.some((record) => record.reason === 'too-many-connections')).toBe(true);
  }, 60_000);
});
