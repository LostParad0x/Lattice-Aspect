import v8 from 'node:v8';
import vm from 'node:vm';
import { describe, it, expect, afterEach } from 'vitest';
import { createLibp2p } from 'libp2p';
import { tcp } from '@libp2p/tcp';
import { noise } from '@libp2p/noise';
import { yamux } from '@libp2p/yamux';
import { multiaddr } from '@multiformats/multiaddr';
import { LOOPBACK, NodePool, assertLoopback, listenLoopback, newKey, peerNodeInternals, waitFor, withTimeout } from './collab-net-fixture.js';
import { PROTOCOL_TABLE, STOP_PROTOCOL, HOP_PROTOCOL, DCUTR_PROTOCOL, admitProtocol, ruleFor } from '../collab/net/protocols.js';
import { protocolFor, type PeerNode } from '../collab/net/index.js';

/**
 * The 2A third fix pass, item 2 (Shared projects package 2A, third review of 2026-11-22): who may open which protocol.
 * Any admitted peer could open the circuit relay stop protocol, which the guard exempted from its limits; the relay
 * transport then held every piece of a message for 10 s (400,000 bytes sent as 1-byte frames held 50.5 MB, measured)
 * and started a reservation through that peer. Now every protocol is in one table (protocols.ts), applied in one place
 * for every stream in both directions, and the node refuses to start with a protocol the table does not list.
 *
 * Memory is measured with process.memoryUsage() (heap plus array buffers) after forced collection, gc being exposed at
 * run time through v8.setFlagsFromString('--expose_gc'); if that fails the test says so and relies on the refusal and
 * the guard's counts.
 *
 * Hard limits for this file: at most 6 libp2p nodes in total (NodePool counts the plain libp2p node too and refuses a
 * seventh; this file makes 6), every test has a 90-second timeout and every loop a fixed count, every node is stopped in
 * afterEach whatever happened, nothing listens anywhere but 127.0.0.1, and no multicast is sent.
 */

const pool = new NodePool();
afterEach(async () => { await pool.stopAll(); });

type RawStream = { send(data: Uint8Array): boolean; status: string; streamId: number };
type RawConnection = {
  status: string;
  remotePeer: { toString(): string };
  newStream(protocol: string, options?: object): Promise<RawStream>;
  muxer: { createStream(): Promise<RawStream>; maConn: { send(data: Uint8Array): boolean } };
};
type ReservationStore = { listenerCount(type: string): number };
const rawConnections = (node: { getConnections(): unknown[] }) => node.getConnections() as RawConnection[];
const tick = () => new Promise<void>((resolve) => setImmediate(resolve));
const line = (text: string) => { const bytes = new TextEncoder().encode(`${text}\n`); return new Uint8Array([bytes.length, ...bytes]); };
const reservationStore = (node: PeerNode) => peerNodeInternals(node).hooks().transportManager.getTransports().find((entry) => entry.reservationStore)!.reservationStore! as unknown as ReservationStore;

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

/**
 * Opens a raw stream of `protocol` on `connection` and then sends `bytes` one byte per yamux data frame straight into the
 * encrypted connection, in batches, as the review's probe did. Stops early once the stream or the connection ended.
 */
async function trickle(connection: RawConnection, protocol: string, head: Uint8Array, bytes: number): Promise<number> {
  const stream = await connection.muxer.createStream();
  stream.send(new Uint8Array([...line('/multistream/1.0.0'), ...line(protocol), ...head]));
  await new Promise((resolve) => setTimeout(resolve, 100));
  const PER_SEND = 1_000;
  const batch = new Uint8Array(13 * PER_SEND);
  for (let n = 0; n < PER_SEND; n++) {
    const view = new DataView(batch.buffer, n * 13, 13);
    view.setUint32(4, stream.streamId);
    view.setUint32(8, 1);
    batch[n * 13 + 12] = 0x61;
  }
  let sent = 0;
  for (let round = 0; round < Math.ceil(bytes / PER_SEND) && connection.status === 'open'; round++) {
    try { connection.muxer.maConn.send(batch); } catch { break; }
    sent += PER_SEND;
    if (round % 4 === 0) await tick();
  }
  return sent;
}

async function plainNode(listen: string[] = []) {
  assertLoopback(listen);
  return pool.track(await createLibp2p({ privateKey: await newKey(), addresses: { listen }, transports: [tcp()], connectionEncrypters: [noise()], streamMuxers: [yamux()] }));
}

describe('fix pass 3: the protocol table', () => {
  it('a peer that is not a configured relay cannot open the stop protocol: refused, struck, no reservation through it, memory bounded (item 2, the review\'s second measurement)', async () => {
    const gc = exposeGc();
    const victim = await pool.peer();
    const member = await pool.peer();
    const address = await listenLoopback(victim);
    await listenLoopback(member);
    await withTimeout(member.connect(victim.peerId, [address]), 10_000, 'connect');
    const listenersBefore = peerNodeInternals(victim).hooks().transportManager.getListeners().length;
    const handlersBefore = reservationStore(victim).listenerCount('relay:created-reservation');
    const connection = rawConnections(peerNodeInternals(member).node).find((entry) => entry.status === 'open')!;
    const before = gc ? measure(gc) : 0;
    // A stop message announced as 400,000 bytes long (a varint), then 400,000 bytes one per yamux frame.
    const sent = await trickle(connection, STOP_PROTOCOL, new Uint8Array([0x80, 0xb5, 0x18]), 400_000);
    await new Promise((resolve) => setTimeout(resolve, 300));
    const growth = gc ? measure(gc) - before : 0;
    if (gc) {
      // Stated bound: 8 MiB. Measured 2026-11-22: a few hundred kilobytes after this pass (the stream is refused at
      // negotiation and later frames are dropped); 50.5 MB before it (the review's figure).
      expect(growth, `the process grew ${growth} bytes for ${sent} bytes sent`).toBeLessThan(8 * 1024 * 1024);
    } else {
      console.warn('collab-net-protocols: gc could not be exposed; checked through the refusal and the guard\'s counts only.');
    }
    const diagnostics = victim.diagnostics();
    expect(diagnostics.guard.refused[STOP_PROTOCOL]).toBeGreaterThanOrEqual(1);
    expect(diagnostics.guard.admitted[STOP_PROTOCOL]).toBeUndefined();
    expect(diagnostics.strikes).toEqual([expect.objectContaining({ peer: member.peerId, code: 'protocol-refused' })]);
    // No reservation was started through the member: no new listener, no new handler on the reservation store.
    expect(peerNodeInternals(victim).hooks().transportManager.getListeners().length).toBe(listenersBefore);
    expect(reservationStore(victim).listenerCount('relay:created-reservation')).toBe(handlersBefore);
    console.info(`collab-net-protocols: stop from a member refused; ${sent} bytes sent; process growth ${gc ? growth : 'not measured'} bytes`);
  }, 90_000);

  it('a configured relay may open the stop protocol, but its message is bounded before it carries a connection (item 2)', async () => {
    const victim = await pool.peer();
    const relay = await plainNode([LOOPBACK]);
    const relayAddress = `${relay.getMultiaddrs().map(String).find((entry) => entry.startsWith('/ip4/127.0.0.1/'))!}`;
    assertLoopback([LOOPBACK]);
    await victim.setMode({ mode: 'lan', listen: [LOOPBACK], relays: [relayAddress] });
    // The victim reaches its relay to reserve (this stand-in relay has no hop service, so the reservation fails and is
    // retried); the connection is what the relay then opens its stop stream on.
    await waitFor(() => rawConnections(relay).some((entry) => entry.status === 'open'), 10_000, 'the victim to reach its relay');
    const connection = rawConnections(relay).find((entry) => entry.status === 'open')!;
    const sent = await trickle(connection, STOP_PROTOCOL, new Uint8Array([0xe8, 0x07]), 40_000);
    await waitFor(() => victim.diagnostics().guardTrips['carrier-message'] >= 1, 5_000, 'the guard to reset the stop stream');
    const diagnostics = victim.diagnostics();
    expect(diagnostics.guard.admitted[STOP_PROTOCOL]).toBeGreaterThanOrEqual(1);
    // Struck (it provably sent it), but a configured relay is not closed as a member would be.
    expect(diagnostics.strikes).toEqual([expect.objectContaining({ peer: relay.peerId.toString(), code: 'stream-overrun' })]);
    console.info(`collab-net-protocols: a relay's oversized stop message reset after at most 64 pieces (${sent} bytes offered)`);
  }, 90_000);

  it('an unlisted protocol cannot be opened either way, and the node refuses to start with one registered (item 2)', async () => {
    const a = await pool.peer();
    const b = await pool.peer();
    const addressA = await listenLoopback(a);
    const addressB = await listenLoopback(b);
    await withTimeout(b.connect(a.peerId, [addressA]), 10_000, 'connect');
    const rawA = peerNodeInternals(a).node as unknown as { handle(protocol: string, handler: () => void): Promise<void>; unhandle(protocol: string): Promise<void>; getProtocols(): string[]; dialProtocol(address: unknown, protocol: string): Promise<unknown> };
    const rawB = peerNodeInternals(b).node as unknown as { handle(protocol: string, handler: () => void): Promise<void> };

    // Everything libp2p registers is in the table.
    for (const protocol of rawA.getProtocols()) expect(ruleFor(protocol, () => false), protocol).toBeDefined();

    // As if a library update registered a protocol nobody reviewed: it is agreed, then refused before its handler runs.
    let called = 0;
    await rawA.handle('/unreviewed/1.0.0', () => { called++; });
    const connection = rawConnections(peerNodeInternals(b).node).find((entry) => entry.status === 'open')!;
    const opened = await connection.newStream('/unreviewed/1.0.0', { runOnLimitedConnection: true }).catch(() => null);
    if (opened) await waitFor(() => opened.status !== 'open', 5_000, 'the stream to be reset');
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(called).toBe(0);
    expect(a.diagnostics().guard.refused['(unlisted)']).toBeGreaterThanOrEqual(1);
    expect(a.diagnostics().strikes).toEqual([expect.objectContaining({ peer: b.peerId, code: 'protocol-refused' })]);
    // Nor does this node open one: an outbound stream of an unlisted protocol is refused here.
    await rawB.handle('/elsewhere/1.0.0', () => {});
    await expect(rawA.dialProtocol(multiaddr(addressB), '/elsewhere/1.0.0')).rejects.toMatchObject({ code: 'protocol-refused' });
    // A protocol nobody here registered is refused at negotiation, as always (hop from a member, among them).
    expect(await connection.newStream(HOP_PROTOCOL, { runOnLimitedConnection: true }).then(() => 'opened', () => 'refused')).toBe('refused');

    // And the node will not start again while the unreviewed protocol is registered.
    await a.stop();
    await expect(a.start()).rejects.toMatchObject({ code: 'guard-unavailable' });
    await rawA.unhandle('/unreviewed/1.0.0');
    await a.start();
    expect(a.diagnostics().started).toBe(true);
  }, 90_000);

  it('the table\'s rules, applied alone', () => {
    const context = { remoteIsRelay: false, lanMode: true, exchangeOpen: () => false };
    expect(admitProtocol(STOP_PROTOCOL, { ...context, direction: 'inbound' })).toMatchObject({ ok: false, strike: true });
    expect(admitProtocol(STOP_PROTOCOL, { ...context, direction: 'inbound', remoteIsRelay: true })).toMatchObject({ ok: true });
    expect(admitProtocol(STOP_PROTOCOL, { ...context, direction: 'outbound', remoteIsRelay: true })).toMatchObject({ ok: false, strike: false });
    expect(admitProtocol(HOP_PROTOCOL, { ...context, direction: 'inbound', remoteIsRelay: true })).toMatchObject({ ok: false, strike: true });
    expect(admitProtocol(HOP_PROTOCOL, { ...context, direction: 'outbound', remoteIsRelay: true })).toMatchObject({ ok: true });
    expect(admitProtocol(HOP_PROTOCOL, { ...context, direction: 'outbound' })).toMatchObject({ ok: false });
    // The direct-connection upgrade: lan mode only, refused without a strike (an honest lan peer tries it).
    expect(admitProtocol(DCUTR_PROTOCOL, { ...context, direction: 'inbound' })).toMatchObject({ ok: true });
    expect(admitProtocol(DCUTR_PROTOCOL, { ...context, direction: 'inbound', lanMode: false })).toMatchObject({ ok: false, strike: false });
    // The relay exchange: only to a configured relay, only while a call has it open, never inbound, never a channel.
    expect(admitProtocol('/lattice/relay/grant/1', { ...context, direction: 'outbound', remoteIsRelay: true })).toMatchObject({ ok: false });
    expect(admitProtocol('/lattice/relay/grant/1', { ...context, direction: 'outbound', remoteIsRelay: true, exchangeOpen: () => true })).toMatchObject({ ok: true });
    expect(admitProtocol('/lattice/relay/grant/1', { ...context, direction: 'outbound', exchangeOpen: () => true })).toMatchObject({ ok: false });
    expect(admitProtocol('/lattice/relay/grant/1', { ...context, direction: 'inbound', remoteIsRelay: true, exchangeOpen: () => true })).toMatchObject({ ok: false });
    expect(ruleFor(protocolFor('control'), () => true)?.guard).toBe('own');
    expect(admitProtocol('/anything/else', { ...context, direction: 'inbound' })).toMatchObject({ ok: false, strike: true });
    // Every channel, identify, ping, the upgrade, both relay protocols, identify push and the exchange: and nothing else.
    // (15 since the shared call's channel, package 6A, joined the channels)
    expect(PROTOCOL_TABLE.map((rule) => rule.name)).toHaveLength(15);
  });
});
