import v8 from 'node:v8';
import vm from 'node:vm';
import { describe, it, expect, afterEach } from 'vitest';
import { NodePool, listenLoopback, peerNodeInternals, waitFor, withTimeout } from './collab-net-fixture.js';
import { FrameKind, encodeFrame, protocolFor, type PeerNode } from '../collab/net/index.js';

/**
 * The 2A third fix pass, item 1 (Shared projects package 2A, third review of 2026-11-22): what this node queues for a
 * peer that stops reading. yamux answers every ping and every data frame (with a window update) and libp2p sets no
 * write-buffer limit, so a peer that stopped reading its socket and kept pinging made this node hold 22.2 MB after
 * 100,000 pings and 118.8 MB after 500,000 (about 238 bytes per ping), with the connection still open. Now pings,
 * stream opens and window updates are rate limited, and the connection is ended once what is queued for the peer passes
 * 4 MiB or 8,192 pieces.
 *
 * Memory is measured with process.memoryUsage() (heap plus array buffers) after forced collection: gc is exposed at run
 * time through v8.setFlagsFromString('--expose_gc'). If that fails the test says so and checks the guard's own ledger
 * (a test seam) instead; it checks the ledger in every case.
 *
 * Hard limits for this file: at most 6 libp2p nodes in total (NodePool refuses a seventh; this file makes 4), every test
 * has a 120-second timeout and every loop a fixed count, every node is stopped in afterEach whatever happened, nothing
 * listens anywhere but 127.0.0.1, and no multicast is sent (nearby discovery is a stand-in).
 */

const pool = new NodePool();
afterEach(async () => { await pool.stopAll(); });

type RawStream = { send(data: Uint8Array): boolean; status: string; streamId?: number };
type RawConnection = {
  status: string;
  remotePeer: { toString(): string };
  maConn: { socket: { pause(): void } };
  newStream(protocol: string, options?: object): Promise<RawStream>;
  muxer: { sendFrame(header: { type: number; flag: number; streamID: number; length: number }): boolean; maConn: { send(data: Uint8Array): boolean } };
};
const rawConnections = (node: PeerNode) => peerNodeInternals(node).node.getConnections() as unknown as RawConnection[];
const registryOf = (node: PeerNode) => (node as unknown as { registry: { ledgers: Set<{ peer?: string; last: number }> } }).registry;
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
const measure = (gc: () => void) => { for (let n = 0; n < 4; n++) gc(); const usage = process.memoryUsage(); return usage.heapUsed + usage.arrayBuffers; };

async function attackerPair() {
  const victim = await pool.peer();
  const attacker = await pool.peer();
  const address = await listenLoopback(victim);
  await listenLoopback(attacker);
  await withTimeout(attacker.connect(victim.peerId, [address]), 10_000, 'connect');
  const connection = rawConnections(attacker).find((entry) => entry.status === 'open')!;
  const victimOpen = () => rawConnections(victim).some((entry) => entry.status === 'open' && entry.remotePeer.toString() === attacker.peerId);
  return { victim, attacker, connection, victimOpen };
}

describe('fix pass 3: what this node queues for a peer', () => {
  it('a peer that stops reading and sends pings is closed and struck, with memory bounded (item 1, the review\'s first measurement)', async () => {
    const gc = exposeGc();
    const { victim, attacker, connection, victimOpen } = await attackerPair();
    const before = gc ? measure(gc) : 0;
    // The attacker stops reading its socket, then sends yamux pings: each one the victim answers at once.
    connection.maConn.socket.pause();
    const PINGS = 100_000;
    let sent = 0;
    for (let n = 0; n < PINGS && connection.status === 'open'; n++) {
      try { connection.muxer.sendFrame({ type: 2, flag: 1, streamID: 0, length: n }); } catch { break; }
      sent++;
      if (n % 1_000 === 0) { await tick(); if (!victimOpen()) break; }
    }
    await waitFor(() => !victimOpen(), 5_000, 'the victim to end the connection');
    const growth = gc ? measure(gc) - before : 0;
    if (gc) {
      // Stated bound: 8 MiB. Measured 2026-11-22: the connection ended after 33 pings and the process grew well under
      // 1 MB; before this pass it stayed open and grew 22.2 MB for 100,000 pings (the review's figure).
      expect(growth, `the process grew ${growth} bytes for ${sent} pings`).toBeLessThan(8 * 1024 * 1024);
    } else {
      console.warn('collab-net-outbound: gc could not be exposed; checked through the guard\'s ledger only.');
    }
    const diagnostics = victim.diagnostics();
    expect(diagnostics.guardTrips['control-rate']).toBeGreaterThanOrEqual(1);
    // It provably sent them: a strike that names its rate.
    expect(diagnostics.strikes).toEqual([expect.objectContaining({ peer: attacker.peerId, code: 'rate-exceeded' })]);
    // Nothing of the connection is still counted anywhere in the node's budget.
    expect([...registryOf(victim).ledgers].filter((ledger) => ledger.peer === attacker.peerId)).toEqual([]);
    console.info(`collab-net-outbound: pings ended after ${sent} sent; process growth ${gc ? growth : 'not measured'} bytes`);
  }, 120_000);

  it('a peer that stops reading while making this node answer data frames is ended at the outbound ceiling (item 1)', async () => {
    const gc = exposeGc();
    const { victim, connection, victimOpen } = await attackerPair();
    let delivered = 0;
    victim.onMessage('events', () => { delivered++; });
    const stream = await connection.newStream(protocolFor('events'), { negotiateFully: true, runOnLimitedConnection: true });
    const id = stream.streamId!;
    // Valid frames (empty messages), sent one byte per yamux data frame straight into the attacker's encrypted stream:
    // each data frame makes the victim send a 12-byte window update, and the attacker reads none of them.
    const frame = encodeFrame({ kind: FrameKind.message, id: '', body: new Uint8Array(0) }, 1024);
    const PER_SEND = 1_000;
    const batch = new Uint8Array(13 * PER_SEND);
    for (let n = 0; n < PER_SEND; n++) {
      const view = new DataView(batch.buffer, n * 13, 13);
      view.setUint32(4, id);
      view.setUint32(8, 1);
      batch[n * 13 + 12] = frame[n % frame.length]!;
    }
    // Whole frames per batch: 1,000 bytes is not a multiple of 6, so the next batch continues where this one stopped.
    const before = gc ? measure(gc) : 0;
    connection.maConn.socket.pause();
    const BATCHES = 400;
    let batches = 0;
    let offset = 0;
    for (; batches < BATCHES && victimOpen(); batches++) {
      for (let n = 0; n < PER_SEND; n++) batch[n * 13 + 12] = frame[(offset + n) % frame.length]!;
      offset += PER_SEND;
      try { connection.muxer.maConn.send(batch); } catch { break; }
      await tick();
      await tick();
    }
    await waitFor(() => !victimOpen(), 10_000, 'the victim to end the connection');
    const growth = gc ? measure(gc) - before : 0;
    if (gc) {
      // Stated bound: 16 MiB. Measured 2026-11-22: well under it, ended with 'outbound-overflow'; the old code kept the
      // connection open and held about 238 bytes per answer the socket could not take.
      expect(growth, `the process grew ${growth} bytes for ${batches * PER_SEND} data frames`).toBeLessThan(16 * 1024 * 1024);
    }
    const diagnostics = victim.diagnostics();
    expect(diagnostics.guardTrips['outbound-overflow']).toBeGreaterThanOrEqual(1);
    // A slow link looks the same as a peer that stopped reading: the connection ends, but it is no strike.
    expect(diagnostics.strikes).toEqual([]);
    expect(delivered).toBeGreaterThan(0);
    console.info(`collab-net-outbound: data frames ended after ${batches * PER_SEND} sent; process growth ${gc ? growth : 'not measured'} bytes`);
  }, 120_000);
});
