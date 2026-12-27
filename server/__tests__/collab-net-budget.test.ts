import v8 from 'node:v8';
import vm from 'node:vm';
import { describe, it, expect, afterEach } from 'vitest';
import { NodePool, listenLoopback, peerNodeInternals, waitFor, withTimeout } from './collab-net-fixture.js';
import { CHANNELS, DEFAULT_LIMITS, FrameKind, encodeFrame, protocolFor, type Channel, type PeerNode } from '../collab/net/index.js';
import { CONNECTION_BUDGET_BYTES, STREAM_WINDOW_MAX_BYTES } from '../collab/net/constants.js';

/**
 * The 2A third fix pass, the whole-connection and whole-node budget (Shared projects package 2A, third review of
 * 2026-11-22). Three reviews each found memory held somewhere the previous pass had not bounded, so everything one
 * connection makes this node hold is now added up in one ledger and the connection is ended past CONNECTION_BUDGET_BYTES;
 * across all connections the node is held under NODE_BUDGET_BYTES by ending the largest.
 *
 * The attack here is the worst the channels allow: every handler stalled, every channel's two streams filled to the
 * reader's high water plus the one window the peer had already been granted. Before this pass the connection stayed
 * open holding all of it (about 3.3 MiB a stream, 13 streams: over 40 MiB, and 94 MB by the second fix pass's
 * arithmetic with both connections); now it is ended at 32 MiB.
 *
 * The ledger is sampled every 5 ms (a test seam) for the most it held; process memory is measured with forced
 * collection (gc exposed at run time) when possible, to show it all comes back once the connection ends.
 *
 * Hard limits for this file: at most 6 libp2p nodes in total (NodePool refuses a seventh; this file makes 5), every test
 * has a 90-second timeout and every loop a fixed count, every node is stopped in afterEach whatever happened, nothing
 * listens anywhere but 127.0.0.1, and no multicast is sent (nearby discovery is a stand-in).
 */

const pool = new NodePool();
afterEach(async () => { await pool.stopAll(); });

type RawStream = { send(data: Uint8Array): boolean; status: string };
type RawConnection = { status: string; remotePeer: { toString(): string }; newStream(protocol: string, options?: object): Promise<RawStream> };
type Registry = { ledgers: Set<{ peer?: string; last: number }>; budgets: { connection: number; node: number }; nodeHeld(): number };
const rawConnections = (node: PeerNode) => peerNodeInternals(node).node.getConnections() as unknown as RawConnection[];
const registryOf = (node: PeerNode) => (node as unknown as { registry: Registry }).registry;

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

/** Stalls every channel's handler on `node`, so its readers hold what arrives. */
function stallAll(node: PeerNode): void {
  for (const channel of CHANNELS) node.onMessage(channel, () => new Promise<void>(() => {}));
}

/**
 * Opens `count` raw streams per channel from `sender` to the peer at `connection` and writes three ceiling-sized frames on
 * each: more than the receiver's high water plus a window, so each stream holds as much as the reader allows.
 */
async function fill(connection: RawConnection, plan: Array<[Channel, number]>, opened = { count: 0 }): Promise<number> {
  for (const [channel, count] of plan) {
    const ceiling = DEFAULT_LIMITS.frameCeiling[channel];
    const frame = encodeFrame({ kind: FrameKind.message, id: '', body: new Uint8Array(ceiling - 64) }, ceiling);
    for (let n = 0; n < count; n++) {
      const stream = await connection.newStream(protocolFor(channel), { negotiateFully: true, runOnLimitedConnection: true });
      for (let k = 0; k < 3; k++) stream.send(frame);
      opened.count++;
    }
  }
  return opened.count;
}

async function sample(node: PeerNode, peer: string, until: () => boolean, ms: number): Promise<number> {
  let most = 0;
  const end = Date.now() + ms;
  while (!until() && Date.now() < end) {
    for (const ledger of registryOf(node).ledgers) if (ledger.peer === peer) most = Math.max(most, ledger.last);
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
  return most;
}

describe('fix pass 3: the whole-connection and whole-node budget', () => {
  it('ends a connection whose streams together hold more than the connection budget, measured under attack', async () => {
    const gc = exposeGc();
    const victim = await pool.peer({ limits: { frameIdleMs: 60_000, frameDeadlineMs: 120_000 } });
    const attacker = await pool.peer();
    const address = await listenLoopback(victim);
    await listenLoopback(attacker);
    await withTimeout(attacker.connect(victim.peerId, [address]), 10_000, 'connect');
    stallAll(victim);
    // On loopback yamux grows a stream's window only rarely (it doubles when a window is used within four round trips),
    // so this attack peaks near 24 MB, under the default 32 MiB (measured 2026-11-22: 23,730,105 bytes over 13 streams).
    // A peer that first let its windows grow to 2 MiB could reach about 43 MiB, so the budget is lowered here through the
    // seam to 16 MiB to show it enforced on the same attack.
    const budget = 16 * 1024 * 1024;
    registryOf(victim).budgets.connection = budget;
    const before = gc ? measure(gc) : 0;
    const connection = rawConnections(attacker).find((entry) => entry.status === 'open')!;
    const open = () => rawConnections(victim).some((entry) => entry.status === 'open' && entry.remotePeer.toString() === attacker.peerId);
    // The attacker's own control stream already counts as one of control's two; every other channel gets two.
    const plan: Array<[Channel, number]> = CHANNELS.map((channel) => [channel, channel === 'control' ? 1 : 2]);
    const opened = { count: 0 };
    const filling = fill(connection, plan, opened).catch(() => 0);
    const most = await sample(victim, attacker.peerId, () => !open(), 30_000);
    await filling;
    const streams = opened.count;
    expect(open(), `the connection's ledger reached ${most} bytes over ${streams} streams`).toBe(false);
    expect(victim.diagnostics().guardTrips['connection-budget']).toBe(1);
    // The ledger is evaluated on every read and write, so it never runs more than one window past the budget.
    expect(most, `the connection's ledger reached ${most} bytes`).toBeLessThanOrEqual(budget + STREAM_WINDOW_MAX_BYTES);
    expect(most).toBeGreaterThan(budget / 2);
    expect(budget).toBeLessThan(CONNECTION_BUDGET_BYTES);
    // Reaching the budget is no strike: this node's own stalled handlers are half the cause.
    expect(victim.diagnostics().strikes).toEqual([]);
    // Nothing of it is still counted.
    expect([...registryOf(victim).ledgers].filter((ledger) => ledger.peer === attacker.peerId)).toEqual([]);
    const after = gc ? measure(gc) - before : null;
    console.info(`collab-net-budget: ${streams} streams filled; the connection's ledger peaked at ${most} bytes (budget ${budget}); process growth after it ended ${after ?? 'not measured'} bytes`);
  }, 90_000);

  it('keeps the node under its budget by ending its largest connection, and only that one', async () => {
    const victim = await pool.peer({ limits: { frameIdleMs: 60_000, frameDeadlineMs: 120_000 } });
    const small = await pool.peer();
    const large = await pool.peer();
    const address = await listenLoopback(victim);
    await listenLoopback(small);
    await listenLoopback(large);
    await withTimeout(small.connect(victim.peerId, [address]), 10_000, 'connect small');
    await withTimeout(large.connect(victim.peerId, [address]), 10_000, 'connect large');
    stallAll(victim);
    const openTo = (peer: PeerNode) => rawConnections(victim).some((entry) => entry.status === 'open' && entry.remotePeer.toString() === peer.peerId);
    const heldBy = (peer: PeerNode) => [...registryOf(victim).ledgers].find((ledger) => ledger.peer === peer.peerId)?.last ?? 0;
    await fill(rawConnections(small).find((entry) => entry.status === 'open')!, [['events', 1]]);
    await waitFor(() => heldBy(small) > 1024 * 1024, 10_000, 'the small peer to hold its stream');
    // Let the small peer's stream settle at what the reader allows (how much depends on how far yamux grew its window).
    let settled = 0;
    for (let n = 0; n < 50 && heldBy(small) !== settled; n++) { settled = heldBy(small); await new Promise((resolve) => setTimeout(resolve, 50)); }
    // The node budget is lowered through the seam (the default is 256 MiB) to what the node holds now plus a little more
    // than the small peer holds: it is passed only once the large peer holds more than the small one, so the largest
    // connection, the one to end, is the large peer's whatever the windows did.
    registryOf(victim).budgets.node = registryOf(victim).nodeHeld() + settled + 1024 * 1024;
    await fill(rawConnections(large).find((entry) => entry.status === 'open')!, [['events', 2], ['docs', 2], ['agent', 2]]).catch(() => 0);
    await waitFor(() => !openTo(large), 20_000, 'the largest connection to be ended');
    expect(victim.diagnostics().guardTrips['node-budget']).toBeGreaterThanOrEqual(1);
    expect(openTo(small)).toBe(true);
    expect(victim.peer(small.peerId)?.state).toBe('connected-direct');
  }, 90_000);
});
