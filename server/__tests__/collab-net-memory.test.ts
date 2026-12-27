import v8 from 'node:v8';
import vm from 'node:vm';
import { describe, it, expect, afterEach } from 'vitest';
import { NodePool, listenLoopback, peerNodeInternals, waitFor, withTimeout } from './collab-net-fixture.js';
import { FrameKind, encodeFrame, protocolFor, type PeerNode, type PeerNodeEvents } from '../collab/net/index.js';

/**
 * The 2A second fix pass, item 1 (Shared projects package 2A, re-review of 2026-11-22): the read limit counts bytes, not
 * chunks. A peer that declares a frame and sends it a byte at a time made the reader keep one object per byte (about
 * 109 bytes of memory each), and pausing parked the same objects in libp2p's buffer with no clock running.
 *
 * The heap test measures with process.memoryUsage() (heap plus array buffers) after forcing collection: gc is exposed
 * at run time through v8.setFlagsFromString('--expose_gc'); if that is not possible the test says so and falls back to
 * the readers' own record of their buffers (a test seam), which it checks in every case.
 *
 * Hard limits for this file: at most 6 libp2p nodes in total (NodePool refuses a seventh; this file makes 4), every test
 * has a 90-second timeout and every loop a fixed count, every node is stopped in afterEach whatever happened, nothing
 * listens anywhere but 127.0.0.1, and no multicast is sent (nearby discovery is a stand-in).
 */

const pool = new NodePool();
afterEach(async () => { await pool.stopAll(); });

type RawStream = { send(data: Uint8Array): boolean; status: string; protocol?: string; direction?: string; readBufferLength?: number };
type RawConnection = { status: string; streams: RawStream[]; newStream(protocol: string, options?: object): Promise<RawStream> };
const rawConnections = (node: PeerNode) => peerNodeInternals(node).node.getConnections() as unknown as RawConnection[];
const liveReaders = (node: PeerNode) => (node as unknown as { liveReaders: Set<{ capacity(): number; held(): number }> }).liveReaders;
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));

function exposeGc(): (() => void) | null {
  const existing = (globalThis as { gc?: () => void }).gc;
  if (typeof existing === 'function') return existing;
  try {
    v8.setFlagsFromString('--expose_gc');
    const gc = vm.runInNewContext('gc') as unknown;
    return typeof gc === 'function' ? gc as () => void : null;
  } catch { return null; }
}

async function connectedPair(receiverLimits: Parameters<NodePool['peer']>[0]) {
  const receiver = await pool.peer(receiverLimits);
  const sender = await pool.peer();
  const address = await listenLoopback(receiver);
  await listenLoopback(sender);
  await withTimeout(sender.connect(receiver.peerId, [address]), 10_000, 'connect');
  const connection = rawConnections(sender).find((entry) => entry.status === 'open')!;
  const stream = await connection.newStream(protocolFor('events'), { negotiateFully: true, runOnLimitedConnection: true });
  return { receiver, sender, stream };
}

describe('fix pass 2: memory follows bytes', () => {
  it('a frame sent a byte at a time behind a stalled handler holds memory in proportion to its bytes (item 1)', async () => {
    const gc = exposeGc();
    const { receiver, stream } = await connectedPair({ limits: { frameIdleMs: 60_000, frameDeadlineMs: 120_000 } });
    let delivered = 0;
    receiver.onMessage('events', () => { delivered++; return new Promise<void>(() => {}); });
    stream.send(encodeFrame({ kind: FrameKind.message, id: '', body: new Uint8Array(1) }, 1024));
    await waitFor(() => delivered === 1, 5_000, 'the handler to take the first frame and stall');

    const measure = () => { for (let n = 0; n < 4; n++) gc!(); const usage = process.memoryUsage(); return usage.heapUsed + usage.arrayBuffers; };
    const before = gc ? measure() : 0;
    // Announce a frame of 1,000,000 payload bytes, then send its body one byte per yamux frame: each send while the
    // window is open is its own data frame, each its own chunk at the receiver.
    const header = new Uint8Array(6);
    new DataView(header.buffer).setUint32(0, 1_000_000);
    header[4] = FrameKind.message;
    stream.send(header);
    const one = new Uint8Array([7]);
    const BYTES = 600_000;
    let sent = 0;
    let windowClosed = false;
    for (let n = 0; n < BYTES && !windowClosed; n++) {
      // A false return means the receiver stopped granting window: the sender holds the byte and stops.
      if (!stream.send(one)) windowClosed = true;
      sent++;
      if (n % 2_000 === 0) await tick();
    }
    // Let the receiver read everything that was sent.
    for (let n = 0; n < 40; n++) { await new Promise((resolve) => setTimeout(resolve, 25)); await tick(); }

    if (gc) {
      const growth = measure() - before;
      // Stated bound: 8 bytes of memory per byte sent plus 8 MiB for everything else. Measured 2026-11-22: 1,611,273
      // bytes for 600,000 sent after this pass; 87,852,491 before it (about 146 bytes per byte, socket reads included).
      expect(growth, `heap and buffers grew ${growth} bytes for ${sent} bytes sent`).toBeLessThan(sent * 8 + 8 * 1024 * 1024);
    } else {
      console.warn('collab-net-memory: gc could not be exposed; the bound was checked through the readers\' own record only.');
    }
    // The stream paused (on pieces, long before 1 MiB of bytes), and libp2p's own buffer took none of what followed.
    expect(receiver.diagnostics().readPauses).toBeGreaterThan(0);
    const inbound = rawConnections(receiver).flatMap((entry) => entry.streams).filter((entry) => entry.protocol === protocolFor('events') && entry.direction === 'inbound');
    expect(inbound.every((entry) => (entry.readBufferLength ?? 0) === 0)).toBe(true);
    // The seam: the readers' buffers are their bytes plus bounded slack, never an object per byte.
    const readers = [...(liveReaders(receiver) ?? [])];
    expect(readers.length).toBeGreaterThan(0);
    const held = readers.reduce((sum, reader) => sum + reader.held(), 0);
    const capacity = readers.reduce((sum, reader) => sum + reader.capacity(), 0);
    expect(held).toBeGreaterThan(0);
    expect(capacity).toBeLessThanOrEqual(held + 512 * 1024);
  }, 90_000);

  it('a paused stream whose handler takes nothing is reset once the idle clock runs out, and that is no strike (item 1; fix pass 3, item 3)', async () => {
    const { receiver, sender, stream } = await connectedPair({ limits: { frameIdleMs: 500 } });
    receiver.onMessage('events', () => new Promise<void>(() => {}));
    const rejected: Array<PeerNodeEvents['frame-rejected']> = [];
    receiver.on('frame-rejected', (event) => rejected.push(event));
    // 1,100 small whole frames: the reader pauses at 1,024 waiting, with the handler stalled on the first.
    const one = encodeFrame({ kind: FrameKind.message, id: '', body: new Uint8Array(4) }, 1024);
    const all = new Uint8Array(one.length * 1_100);
    for (let n = 0; n < 1_100; n++) all.set(one, n * one.length);
    stream.send(all);
    await waitFor(() => receiver.diagnostics().readPauses > 0, 5_000, 'the reader to pause');
    await waitFor(() => rejected.length > 0, 5_000, 'the idle clock to reset the paused stream');
    expect(rejected[0]).toMatchObject({ peer: sender.peerId, channel: 'events', code: 'frame-timeout' });
    // The stall was this node's own handler: the stream is reset and reported, but the peer did nothing wrong, so it
    // carries no strike (the second fix pass struck it here, and five such stalls closed an honest peer for good).
    expect(receiver.diagnostics().strikes).toEqual([]);
    await waitFor(() => stream.status !== 'open', 5_000, 'the stream to be reset');
    expect(receiver.peer(sender.peerId)?.state).toBe('connected-direct');
  }, 90_000);
});
