import { describe, it, expect, afterEach } from 'vitest';
import { NodePool, listenLoopback, peerNodeInternals, waitFor, withTimeout } from './collab-net-fixture.js';
import type { PeerNode } from '../collab/net/index.js';

/**
 * The 2A second fix pass, item 1, below the readers (Shared projects package 2A, re-review of 2026-11-22): what a peer
 * can make libp2p itself hold. A yamux data frame larger than any window ends the connection at its header; a stream
 * that sends pieces before its protocol is agreed is reset after 32 (libp2p would hold 4 MiB of them for 10 s); a
 * stream of one of libp2p's small protocols is reset after 256 pieces.
 *
 * Hard limits for this file: at most 6 libp2p nodes in total (NodePool refuses a seventh; this file makes 6), every test
 * has a 60-second timeout and every loop a fixed count, every node is stopped in afterEach whatever happened, nothing
 * listens anywhere but 127.0.0.1, and no multicast is sent (nearby discovery is a stand-in).
 */

const pool = new NodePool();
afterEach(async () => { await pool.stopAll(); });

type RawStream = { send(data: Uint8Array): boolean; status: string };
type RawConnection = {
  status: string;
  newStream(protocol: string, options?: object): Promise<RawStream>;
  muxer: { createStream(): Promise<RawStream>; maConn: { send(data: Uint8Array): boolean } };
};
const rawConnections = (node: PeerNode) => peerNodeInternals(node).node.getConnections() as unknown as RawConnection[];
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

async function connectedPair() {
  const receiver = await pool.peer();
  const sender = await pool.peer();
  const address = await listenLoopback(receiver);
  await listenLoopback(sender);
  await withTimeout(sender.connect(receiver.peerId, [address]), 10_000, 'connect');
  const connection = rawConnections(sender).find((entry) => entry.status === 'open')!;
  return { receiver, sender, connection };
}

describe('fix pass 2: what libp2p may hold', () => {
  it('ends the connection at the header of a yamux data frame larger than any stream window (item 1)', async () => {
    const { receiver, connection } = await connectedPair();
    // A data frame (type 0) with SYN for a new stream, announcing 64 MiB: yamux's decoder would collect all of it.
    const header = new Uint8Array(12);
    const view = new DataView(header.buffer);
    header[0] = 0;
    header[1] = 0;
    view.setUint16(2, 1);
    view.setUint32(4, 1_001);
    view.setUint32(8, 64 * 1024 * 1024);
    connection.muxer.maConn.send(header);
    connection.muxer.maConn.send(new Uint8Array(1024));
    await waitFor(() => receiver.diagnostics().guardTrips?.['mux-frame-too-large'] === 1, 3_000, 'the guard to refuse the frame');
    await waitFor(() => rawConnections(receiver).every((entry) => entry.status !== 'open'), 3_000, 'the connection to end');
    expect(receiver.diagnostics().guardTrips).toMatchObject({ 'mux-frame-too-large': 1, 'before-negotiation': 0, 'small-protocol': 0 });
  }, 60_000);

  it('resets a stream that sends more than 32 pieces before its protocol is agreed (item 1)', async () => {
    const { receiver, connection } = await connectedPair();
    const stream = await connection.muxer.createStream();
    // A protocol name announced as 1,000 bytes long, then sent a byte per yamux frame.
    stream.send(new Uint8Array([0xe8, 0x07]));
    for (let n = 0; n < 100 && stream.status === 'open'; n++) { stream.send(new Uint8Array([0x61])); if (n % 10 === 0) await tick(); }
    await waitFor(() => receiver.diagnostics().guardTrips?.['before-negotiation'] === 1, 2_000, 'the guard to reset the stream');
    await waitFor(() => stream.status !== 'open', 2_000, 'the sender to see the reset');
    // Only the stream ends: the connection carries on.
    expect(rawConnections(receiver).some((entry) => entry.status === 'open')).toBe(true);
  }, 60_000);

  it('resets a stream of one of libp2p\'s small protocols that sends more than 256 pieces (item 1)', async () => {
    const { receiver, connection } = await connectedPair();
    const stream = await connection.newStream('/ipfs/ping/1.0.0', { runOnLimitedConnection: true });
    for (let n = 0; n < 300 && stream.status === 'open'; n++) { stream.send(new Uint8Array([n & 0xff])); if (n % 10 === 0) await tick(); }
    await waitFor(() => receiver.diagnostics().guardTrips?.['small-protocol'] === 1, 3_000, 'the guard to reset the ping stream');
    await waitFor(() => stream.status !== 'open', 3_000, 'the sender to see the reset');
    expect(rawConnections(receiver).some((entry) => entry.status === 'open')).toBe(true);
  }, 60_000);
});
