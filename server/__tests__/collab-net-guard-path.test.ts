import { describe, it, expect, afterEach } from 'vitest';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { yamux } from '@libp2p/yamux';
import { NodePool, bytes, listenLoopback, peerNodeInternals, relayServer, waitFor, withTimeout } from './collab-net-fixture.js';
import { circuitAddress, protocolFor, type PeerNode } from '../collab/net/index.js';
import { GuardRegistry, GuardUnavailableError } from '../collab/net/stream-guard.js';
import { IDENTIFY_PROTOCOL, PING_PROTOCOL, STOP_PROTOCOL, HOP_PROTOCOL } from '../collab/net/protocols.js';

/**
 * The 2A third fix pass, item 4 (Shared projects package 2A, third review of 2026-11-22): the guard must not silently
 * stop guarding. It used to log one warning and let the node run unguarded if a libp2p update removed a method it wraps,
 * and would have said nothing if libp2p stopped calling the muxer's onRemoteStream. Now it fails closed: the node is not
 * made when the guard cannot attach (a self-test on the installed yamux), a connection it cannot attach to is refused,
 * and a stream that reaches libp2p without it ends its connection. These tests show the guard is in the path for inbound
 * and outbound streams, relayed connections and each of libp2p's own protocols, and that each failure is closed.
 *
 * Hard limits for this file: at most 6 libp2p nodes in total (NodePool refuses a seventh; this file makes 6, one of them
 * refused while being made), every test has a 60-second timeout, every node is stopped in afterEach whatever happened,
 * nothing listens anywhere but 127.0.0.1, and no multicast is sent (nearby discovery is a stand-in).
 */

const pool = new NodePool();
afterEach(async () => { await pool.stopAll(); });

type RawStream = { status: string; direction: string; protocol?: string };
type RawConnection = { id: string; status: string; remotePeer: { toString(): string }; streams: RawStream[]; muxer: Record<string, unknown>; newStream(protocol: string, options?: object): Promise<RawStream> };
const rawConnections = (node: PeerNode) => peerNodeInternals(node).node.getConnections() as unknown as RawConnection[];
const registryOf = (node: PeerNode) => (node as unknown as { registry: GuardRegistry }).registry;
const services = (node: PeerNode) => (peerNodeInternals(node).node as unknown as { services: { ping: { ping(peer: unknown): Promise<number> } } }).services;

/** Every stream on every open connection of `node` is one the guard holds a record for. */
function allGuarded(node: PeerNode): { streams: number; unguarded: number } {
  let streams = 0;
  let unguarded = 0;
  for (const connection of rawConnections(node)) {
    if (connection.status !== 'open') continue;
    for (const stream of connection.streams) { streams++; if (!registryOf(node).isGuarded(stream)) unguarded++; }
  }
  return { streams, unguarded };
}

describe('fix pass 3: the guard is in the path and fails closed', () => {
  it('guards inbound and outbound streams of the channels, identify and ping; a stream routed around it ends its connection (item 4)', async () => {
    const a = await pool.peer();
    const b = await pool.peer();
    const addressA = await listenLoopback(a);
    await listenLoopback(b);
    await withTimeout(b.connect(a.peerId, [addressA]), 10_000, 'connect');
    const seen: string[] = [];
    a.onMessage('events', (_peer, body) => { seen.push(new TextDecoder().decode(body)); });
    await b.send(a.peerId, 'events', bytes('hello'));
    await withTimeout(services(b).ping.ping(rawConnections(b).find((entry) => entry.status === 'open')!.remotePeer), 5_000, 'a ping');
    await waitFor(() => seen.length === 1 && (a.diagnostics().guard.admitted[IDENTIFY_PROTOCOL] ?? 0) >= 1, 5_000, 'the message and identify');

    for (const node of [a, b]) {
      const { streams, unguarded } = allGuarded(node);
      expect(streams).toBeGreaterThan(0);
      expect(unguarded).toBe(0);
      const guard = node.diagnostics().guard;
      expect(guard.streams.inbound).toBeGreaterThan(0);
      expect(guard.streams.outbound).toBeGreaterThan(0);
      expect(guard.unguarded).toBe(0);
      expect(guard.connections).toBeGreaterThanOrEqual(1);
    }
    // Every protocol each side took or opened went through the one admission point, and each stream passed the guard.
    expect(a.diagnostics().guard.admitted).toMatchObject({ [IDENTIFY_PROTOCOL]: expect.any(Number), [PING_PROTOCOL]: expect.any(Number), [protocolFor('control')]: expect.any(Number), [protocolFor('events')]: expect.any(Number) });
    expect(b.diagnostics().guard.admitted).toMatchObject({ [IDENTIFY_PROTOCOL]: expect.any(Number), [PING_PROTOCOL]: expect.any(Number), [protocolFor('control')]: expect.any(Number) });

    // As if libp2p stopped calling the guard's onRemoteStream: a's muxer hands the next stream on without it.
    const connection = rawConnections(a).find((entry) => entry.status === 'open')!;
    connection.muxer.onRemoteStream = (Object.getPrototypeOf(connection.muxer) as Record<string, unknown>).onRemoteStream;
    const fromB = rawConnections(b).find((entry) => entry.status === 'open')!;
    void fromB.newStream(protocolFor('docs'), { negotiateFully: true, runOnLimitedConnection: true }).catch(() => null);
    await waitFor(() => connection.status !== 'open', 5_000, 'the connection with an unguarded stream to end');
    expect(a.diagnostics().guard.unguarded).toBeGreaterThanOrEqual(1);
  }, 60_000);

  it('guards a relayed connection and the relay streams that carry it (item 4)', async () => {
    const relay = await relayServer(pool);
    const relayAddress = relay.address.includes('/p2p/') ? relay.address : `${relay.address}/p2p/${relay.node.peerId.toString()}`;
    const host = await pool.peer();
    const guest = await pool.peer();
    await host.setMode({ mode: 'relay-only', relays: [relayAddress] });
    await guest.setMode({ mode: 'relay-only', relays: [relayAddress] });
    await waitFor(() => host.diagnostics().relays[0]?.state === 'reserved' && guest.diagnostics().relays[0]?.state === 'reserved', 10_000, 'both reservations');
    const begun = performance.now();
    await withTimeout(guest.connect(host.peerId, [circuitAddress(relayAddress, host.peerId)]), 10_000, 'relayed connect');
    const took = performance.now() - begun;
    await waitFor(() => host.peer(guest.peerId)?.state === 'connected-relay', 5_000, 'the host to see the guest');

    for (const node of [host, guest]) {
      const { streams, unguarded } = allGuarded(node);
      expect(streams).toBeGreaterThan(0);
      expect(unguarded).toBe(0);
      // Two ledgers each: the connection to the relay, and the relayed connection inside it.
      expect(registryOf(node).ledgers.size).toBeGreaterThanOrEqual(2);
    }
    // The relay opened a stop stream to the host (a configured relay may), the guest a hop stream to the relay.
    expect(host.diagnostics().guard.admitted[STOP_PROTOCOL]).toBeGreaterThanOrEqual(1);
    expect(guest.diagnostics().guard.admitted[HOP_PROTOCOL]).toBeGreaterThanOrEqual(1);
    // The relayed connection's own channel streams are guarded too, both ways.
    const relayed = rawConnections(host).find((entry) => entry.status === 'open' && entry.remotePeer.toString() === guest.peerId)!;
    expect(relayed.streams.some((stream) => stream.protocol === protocolFor('control'))).toBe(true);
    expect(relayed.streams.every((stream) => registryOf(host).isGuarded(stream))).toBe(true);
    console.info(`collab-net-guard-path: a relayed connect on loopback (reservation held; handshake, gate, muxer, hello) took ${took.toFixed(1)} ms`);
  }, 60_000);

  it('refuses the node, and any connection, when the guard cannot attach (item 4)', async () => {
    // A yamux whose remote streams no longer pass through the muxer's onRemoteStream property.
    const log = Object.assign(() => {}, { trace: () => {}, error: () => {}, enabled: false }) as unknown as Record<string, unknown>;
    log.newScope = () => log;
    const standIn = Object.assign(new EventTarget(), { direction: 'outbound', log, status: 'open', writeBufferLength: 0, writeBuffer: { bufs: [] }, send: () => true, abort: () => {} });
    const sample = yamux({ enableKeepAlive: false })().createStreamMuxer(standIn as never) as unknown as Record<string, unknown>;
    const proto = Object.getPrototypeOf(sample) as Record<string, (this: Record<string, unknown>, ...args: unknown[]) => unknown>;
    (sample.abort as (error: Error) => void)(new Error('done'));
    const abstractRemote = (Object.getPrototypeOf(proto) as Record<string, unknown>).onRemoteStream;
    const incoming = proto.incomingStream!;
    proto.incomingStream = function bypass(this: Record<string, unknown>, ...args: unknown[]) {
      const own = this.onRemoteStream;
      this.onRemoteStream = abstractRemote;
      try { return incoming.apply(this, args); }
      finally { this.onRemoteStream = own; }
    };
    try {
      const registry = new GuardRegistry({ classify: () => 'small', onTrip: () => {}, onHandshakeEnd: () => {} });
      expect(() => registry.selfTest()).toThrow(GuardUnavailableError);
      // The node is not made at all.
      await expect(pool.peer({ privateKey: await generateKeyPair('Ed25519') })).rejects.toMatchObject({ code: 'guard-unavailable' });
    } finally {
      proto.incomingStream = incoming;
    }
    // With the yamux restored the self-test passes, and a muxer missing a method is refused per connection.
    const registry = new GuardRegistry({ classify: () => 'small', onTrip: () => {}, onHandshakeEnd: () => {} });
    expect(() => registry.selfTest()).not.toThrow();
    const broken = { onData() {}, createStream: async () => ({}), send: () => true, abort() {}, streams: [], maConn: { writeBufferLength: 0, addEventListener() {}, abort() {} } };
    expect(() => (registry as unknown as { attach(muxer: unknown, encrypted: object): void }).attach(broken, {})).toThrow(GuardUnavailableError);
    // A transport without onData cannot be guarded, so the gate refuses it.
    expect(registry.guardTransport({})).toBe(false);
  }, 60_000);
});
