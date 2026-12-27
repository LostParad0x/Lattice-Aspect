import net from 'node:net';
import v8 from 'node:v8';
import vm from 'node:vm';
import { describe, it, expect, afterEach } from 'vitest';
import { NodePool, listenLoopback, waitFor, withTimeout } from './collab-net-fixture.js';
import { PendingHandshakes } from '../collab/net/handshakes.js';
import { INBOUND_UPGRADE_TIMEOUT_MS } from '../collab/net/constants.js';

/**
 * The 2A third fix pass, item 5 (Shared projects package 2A, third review of 2026-11-22): strangers before the gate. One
 * raw TCP connection trickling a Noise handshake message a byte at a time held 8.67 MB for 40,000 bytes (217 bytes per
 * byte) with `allow` never called, until libp2p's 10 s inbound upgrade deadline; libp2p's 10 shared places for pending
 * inbound upgrades let a stranger shut out honest inbound connections. Now a partial Noise message waits in one buffer,
 * the deadline is 5 s, and each address gets a few places of its own, with places kept for expected addresses.
 *
 * Memory is measured with process.memoryUsage() (heap plus array buffers) after forced collection, gc being exposed at
 * run time through v8.setFlagsFromString('--expose_gc'); if that fails the test says so and checks the node's own count
 * of what pending handshakes hold (a test seam).
 *
 * Hard limits for this file: at most 6 libp2p nodes in total (NodePool refuses a seventh; this file makes 3), at most 8
 * raw sockets (counted, all destroyed in afterEach), every test has a 60-second timeout and every loop a fixed count,
 * every node is stopped in afterEach whatever happened, nothing listens or connects anywhere but 127.0.0.1, and no
 * multicast is sent (nearby discovery is a stand-in).
 */

const pool = new NodePool();
const MAX_SOCKETS = 8;
const sockets: net.Socket[] = [];
afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  await pool.stopAll();
});

function rawSocket(port: number): Promise<net.Socket> {
  if (sockets.length >= MAX_SOCKETS) throw new Error(`This file opens at most ${MAX_SOCKETS} raw sockets.`);
  return new Promise((resolve, reject) => {
    const socket = net.connect({ host: '127.0.0.1', port }, () => resolve(socket));
    socket.setNoDelay(true);
    socket.on('error', () => {});
    socket.once('error', reject);
    sockets.push(socket);
  });
}
const closed = (socket: net.Socket) => socket.destroyed || socket.readyState === 'closed';
/** What a dialer says first: multistream-select's header and its choice of Noise, each a length-prefixed line. */
const line = (text: string) => { const bytes = new TextEncoder().encode(`${text}\n`); return new Uint8Array([bytes.length, ...bytes]); };
const MSS_NOISE = new Uint8Array([...line('/multistream/1.0.0'), ...line('/noise')]);
const portOf = (address: string) => Number(/\/tcp\/(\d+)/.exec(address)![1]);
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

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

describe('fix pass 3: strangers before the gate', () => {
  it('a stranger trickling a handshake holds memory in proportion to its bytes, never reaches the gate, and is cut off within the deadline (item 5, the review\'s third measurement)', async () => {
    const gc = exposeGc();
    const asked: string[] = [];
    const node = await pool.peer({ allow: (peer) => { asked.push(peer); return true; } });
    const address = await listenLoopback(node);
    const before = gc ? measure(gc) : 0;
    const socket = await rawSocket(portOf(address));
    const started = Date.now();
    // Noise agreed, then its first message announced as 65,535 bytes long and sent one byte per write.
    socket.write(MSS_NOISE);
    await sleep(100);
    socket.write(new Uint8Array([0xff, 0xff]));
    const BYTES = 40_000;
    for (let n = 0; n < BYTES && !closed(socket); n++) {
      socket.write(new Uint8Array([n & 0xff]));
      if (n % 8 === 0) await tick();
    }
    await sleep(200);
    const pendingHeld = node.diagnostics().guard.heldBytes;
    const growth = gc ? measure(gc) - before : 0;
    if (gc) {
      // Stated bound: 2 MiB for 40,000 bytes. Measured 2026-11-22: tens of kilobytes after this pass; 8.67 MB before
      // (the review's figure, 217 bytes per byte).
      expect(growth, `the process grew ${growth} bytes for ${BYTES} handshake bytes`).toBeLessThan(2 * 1024 * 1024);
    } else {
      console.warn('collab-net-handshake: gc could not be exposed; checked through the node\'s own count only.');
    }
    // The seam: one buffer of at most a full Noise message, plus the fixed cost the ledger gives a connection.
    expect(pendingHeld).toBeLessThan(65_537 + 256 * 1024 + 64 * 1024);
    // Cut off by the inbound upgrade deadline (5 s; libp2p's own was 10 s), never having reached the gate.
    await waitFor(() => closed(socket), INBOUND_UPGRADE_TIMEOUT_MS + 3_000, 'the node to end the trickling connection');
    expect(Date.now() - started).toBeLessThan(INBOUND_UPGRADE_TIMEOUT_MS + 2_500);
    expect(asked).toEqual([]);
    console.info(`collab-net-handshake: trickle growth ${gc ? growth : 'not measured'} bytes, pending held ${pendingHeld} bytes, ended after ${Date.now() - started} ms`);
  }, 60_000);

  it('a stranger trickling bytes before encryption is agreed is cut off after a few pieces (item 5)', async () => {
    const gc = exposeGc();
    const node = await pool.peer();
    const address = await listenLoopback(node);
    const before = gc ? measure(gc) : 0;
    const socket = await rawSocket(portOf(address));
    // multistream-select's header, then a protocol line announced as 1,000 bytes and sent a byte at a time: its reader
    // would keep every piece (and anything after), up to 4 MiB.
    socket.write(new Uint8Array([...line('/multistream/1.0.0'), 0xe8, 0x07]));
    const BYTES = 40_000;
    let sent = 0;
    for (; sent < BYTES && !closed(socket); sent++) {
      socket.write(new Uint8Array([0x61]));
      if (sent % 8 === 0) await tick();
    }
    await waitFor(() => closed(socket), 3_000, 'the node to end the connection');
    const growth = gc ? measure(gc) - before : 0;
    if (gc) expect(growth, `the process grew ${growth} bytes`).toBeLessThan(2 * 1024 * 1024);
    expect(node.diagnostics().guardTrips['before-negotiation']).toBeGreaterThanOrEqual(1);
    console.info(`collab-net-handshake: pre-encryption trickle ended after ${sent} writes; growth ${gc ? growth : 'not measured'} bytes`);
  }, 60_000);

  it('gives one unexpected address at most four pending handshakes, frees them when they end, and still admits an honest peer (item 5)', async () => {
    const node = await pool.peer();
    const address = await listenLoopback(node);
    const port = portOf(address);
    // Five strangers from 127.0.0.1 within libp2p's own rate (five a second from one host), each with a partial message.
    const strangers: net.Socket[] = [];
    for (let n = 0; n < 5; n++) {
      const socket = await rawSocket(port);
      socket.write(new Uint8Array([...MSS_NOISE, 0x00, 0x40, 0x01]));
      strangers.push(socket);
    }
    await waitFor(() => node.diagnostics().handshakes.refused >= 1, 3_000, 'the fifth stranger to be refused');
    expect(node.diagnostics().handshakes).toMatchObject({ strangers: 4, expected: 0, refused: 1 });
    await waitFor(() => strangers.filter(closed).length === 1, 3_000, 'exactly the refused stranger to be closed');
    // Their places come back when they go.
    for (const socket of strangers) socket.destroy();
    await waitFor(() => node.diagnostics().handshakes.strangers === 0, 3_000, 'the places to be released');

    // An honest peer: its handshake and hello on loopback, measured.
    await sleep(1_100);
    const honest = await pool.peer();
    await listenLoopback(honest);
    const begun = performance.now();
    await withTimeout(honest.connect(node.peerId, [address]), 10_000, 'the honest connect');
    const took = performance.now() - begun;
    expect(node.peer(honest.peerId)?.state).toBe('connected-direct');
    expect(took).toBeLessThan(INBOUND_UPGRADE_TIMEOUT_MS);
    console.info(`collab-net-handshake: an honest loopback connect (handshake, gate, muxer, hello) took ${took.toFixed(1)} ms`);
  }, 60_000);

  it('keeps places for expected addresses that strangers cannot take (item 5)', () => {
    const pending = new PendingHandshakes({ perHost: 4, strangers: 8, expected: 8, perExpectedHost: 8 });
    const keys = Array.from({ length: 40 }, () => ({}));
    let k = 0;
    // Strangers from three hosts: four from the first, four from the second, then the strangers' total is reached.
    const strangerResults = ['a', 'a', 'a', 'a', 'a', 'b', 'b', 'b', 'b', 'c'].map((host) => pending.admit(keys[k++]!, `ip4/${host}`, false, 60_000));
    expect(strangerResults).toEqual([true, true, true, true, false, true, true, true, true, false]);
    // The relay (expected) still gets its own eight places, even from a host strangers used.
    const relay = Array.from({ length: 9 }, () => pending.admit(keys[k++]!, 'ip4/relay', true, 60_000));
    expect(relay).toEqual([true, true, true, true, true, true, true, true, false]);
    expect(pending.pending).toEqual({ strangers: 8, expected: 8 });
    expect(pending.refused).toBe(3);
    pending.release(keys[0]!);
    expect(pending.admit(keys[k++]!, 'ip4/d', false, 60_000)).toBe(true);
    pending.clear();
    expect(pending.pending).toEqual({ strangers: 0, expected: 0 });
  });
});
