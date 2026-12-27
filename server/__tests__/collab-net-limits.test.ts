import { describe, it, expect, afterEach } from 'vitest';
import { NodePool, bytes, listenLoopback, text, waitFor, withTimeout } from './collab-net-fixture.js';
import type { PeerNodeEvents } from '../collab/net/index.js';

/**
 * The peer network layer's limits over a real loopback connection (Shared projects package 2A, 2026-11-22; BRIEF 6.3
 * and A28): the frame ceiling, priority of control over bulk, and presence coalescing.
 *
 * Hard limits for this file: at most 6 libp2p nodes in total (NodePool refuses a seventh; this file makes 6), every test
 * has a 30-second timeout and every loop in it a fixed cap, every node is stopped in afterEach whatever happened,
 * nothing listens anywhere but 127.0.0.1, and no multicast is sent (nearby discovery is a stand-in).
 */

const pool = new NodePool();
afterEach(async () => { await pool.stopAll(); });

async function pair(receiverLimits?: Parameters<typeof pool.peer>[0]) {
  const receiver = await pool.peer(receiverLimits);
  const sender = await pool.peer();
  const address = await listenLoopback(receiver);
  await listenLoopback(sender);
  await withTimeout(sender.connect(receiver.peerId, [address]), 10_000, 'connect');
  await waitFor(() => receiver.peer(sender.peerId)?.state === 'connected-direct', 5_000, 'receiver ready');
  return { receiver, sender };
}

describe('limits', () => {
  it('refuses a frame above the receiver\'s ceiling without delivering it, and the channel recovers', async () => {
    const { receiver, sender } = await pair({ limits: { frameCeiling: { events: 1024 } } });
    const rejected: Array<PeerNodeEvents['frame-rejected']> = [];
    const delivered: string[] = [];
    receiver.on('frame-rejected', (event) => rejected.push(event));
    receiver.onMessage('events', (_peer, body, id) => { delivered.push(`${id}:${body.length}`); });

    // The sender's own ceiling is the default 1 MiB, so it writes the frame; the receiver refuses it on the prefix.
    await sender.send(receiver.peerId, 'events', new Uint8Array(4096), { id: 'too-big' });
    await waitFor(() => rejected.length === 1, 5_000, 'the refusal');
    expect(rejected[0]).toMatchObject({ peer: sender.peerId, channel: 'events', code: 'frame-too-large' });
    expect(receiver.diagnostics().rejectedFrames[0]).toMatchObject({ code: 'frame-too-large' });
    expect(delivered).toEqual([]);

    // Recoverable: the refused stream is replaced and later frames arrive. A frame written into the stream before its
    // reset reached the sender is lost, which is what the caller's ids and retries are for (capped at 20 tries).
    for (let attempt = 0; attempt < 20 && !delivered.some((entry) => entry.startsWith('small-')); attempt++) {
      await sender.send(receiver.peerId, 'events', bytes('ok'), { id: `small-${attempt}` }).catch(() => 'lost');
      await new Promise((resolve) => setTimeout(resolve, 100));
    }
    expect(delivered.some((entry) => entry.startsWith('small-'))).toBe(true);
    expect(delivered.some((entry) => entry.startsWith('too-big'))).toBe(false);
    expect(receiver.peer(sender.peerId)?.state).toBe('connected-direct');
  }, 30_000);

  it('a saturated blobs channel does not hold a control request beyond 500 ms', async () => {
    const BOUND_MS = 500;
    const MAX_CHUNKS = 400; // 400 MiB at most, so the bulk loop ends even if the stop flag is never set
    const { receiver, sender } = await pair();
    let received = 0;
    receiver.onMessage('blobs', () => { received++; });
    receiver.onRequest('control', (_peer, id) => bytes(`pong ${id}`));
    const chunk = new Uint8Array(1024 * 1024).fill(1);
    let stop = false;
    let sent = 0;
    let maxQueued = 0;
    const bulk = (async () => {
      const release = await sender.acquireBulkTransfer(receiver.peerId);
      try {
        const inFlight: Array<Promise<unknown>> = [];
        while (!stop && sent < MAX_CHUNKS) {
          inFlight.push(sender.send(receiver.peerId, 'blobs', chunk, { id: `chunk-${sent++}` }));
          maxQueued = Math.max(maxQueued, sender.peer(receiver.peerId)!.queues.blobs.queued);
          if (inFlight.length >= 16) await inFlight.shift();
        }
        await Promise.allSettled(inFlight);
      } finally { release(); }
    })();
    await waitFor(() => received >= 4, 10_000, 'bulk under way');

    const rtts: number[] = [];
    let bulkRunningAtEnd = false;
    let maxLag = 0;
    for (let n = 0; n < 10; n++) {
      const started = performance.now();
      const answer = await withTimeout(sender.request(receiver.peerId, 'control', `probe-${n}`, bytes('ping')), 5_000, 'control request');
      rtts.push(performance.now() - started);
      expect(text(answer)).toBe(`pong probe-${n}`);
      maxLag = Math.max(maxLag, sent - received);
      bulkRunningAtEnd = sent < MAX_CHUNKS && received < sent;
    }
    stop = true;
    await withTimeout(bulk, 20_000, 'bulk to end');

    expect(bulkRunningAtEnd).toBe(true);
    expect(Math.max(...rtts)).toBeLessThan(BOUND_MS);
    // The brief's eight blob chunks in flight per peer: the queue never held more.
    expect(maxQueued).toBeLessThanOrEqual(8);
    // Real backpressure: chunks handed to send() run ahead of the receiver by at most the test's own 16 outstanding
    // calls, the queue's 8 and the stream window's 2 MiB (the measured lag without it was 300 chunks).
    expect(maxLag).toBeLessThanOrEqual(16 + 8 + 2 + 2);
    expect(received).toBeGreaterThan(4);
  }, 30_000);

  it('presence is latest-wins: stale ticks are replaced, never queued, and the last one arrives', async () => {
    const { receiver, sender } = await pair();
    const ticks: number[] = [];
    receiver.onMessage('presence', (_peer, body) => { ticks.push(Number(text(body))); });
    const outcomes = await Promise.all(Array.from({ length: 50 }, (_, n) => sender.send(receiver.peerId, 'presence', bytes(String(n + 1)))));
    await waitFor(() => ticks.at(-1) === 50, 5_000, 'the latest tick');
    expect(outcomes.filter((outcome) => outcome === 'superseded').length).toBeGreaterThanOrEqual(45);
    expect(outcomes.at(-1)).toBe('sent');
    expect(ticks.length).toBeLessThanOrEqual(5);
    // Never out of order: each delivered tick is newer than the last.
    expect([...ticks].sort((x, y) => x - y)).toEqual(ticks);
    expect(sender.peer(receiver.peerId)!.queues.presence).toMatchObject({ queued: 0, capacity: 1 });
  }, 30_000);
});
