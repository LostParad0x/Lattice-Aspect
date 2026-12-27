import net from 'node:net';
import { generateKeyPair } from '@libp2p/crypto/keys';
import { createLibp2p } from 'libp2p';
import { tcp } from '@libp2p/tcp';
import { noise } from '@libp2p/noise';
import { yamux } from '@libp2p/yamux';
import { identify } from '@libp2p/identify';
import { circuitRelayServer, RELAY_V2_HOP_CODEC, RELAY_V2_STOP_CODEC } from '@libp2p/circuit-relay-v2';
import { createPeerNode, type NearbyDiscovery, type PeerNode, type PeerNodeOptions } from '../collab/net/index.js';

/**
 * Shared pieces for the peer network layer's tests (Shared projects package 2A, 2026-11-22). The pool enforces the hard
 * limits every collab-net test file states: at most six libp2p nodes made in the whole file, everything stopped after
 * each test whatever happened, and only 127.0.0.1 ever listened on. An uncapped test once locked the PC this runs on.
 */

export const LOOPBACK = '/ip4/127.0.0.1/tcp/0';
export const MAX_NODES_PER_FILE = 6;

export const newKey = () => generateKeyPair('Ed25519');

/** A guard for every address a test asks a node to listen on: loopback only. */
export function assertLoopback(addresses: string[]): void {
  for (const address of addresses) if (!address.startsWith('/ip4/127.0.0.1/')) throw new Error(`A collab-net test may listen only on 127.0.0.1, not ${address}`);
}

/** Counts every node the file makes, refuses a seventh, and stops them all. */
export class NodePool {
  private made = 0;
  private readonly live: Array<{ stop(): void | Promise<void> }> = [];

  get count(): number {
    return this.made;
  }

  /** Counts a node the test makes by other means (the relay server). */
  track<T extends { stop(): void | Promise<void> }>(node: T): T {
    this.take();
    this.live.push(node);
    return node;
  }

  async peer(options: Partial<PeerNodeOptions> = {}): Promise<PeerNode> {
    this.take();
    const node = await createPeerNode({ privateKey: options.privateKey ?? await newKey(), allow: () => true, nearby: () => new FakeNearby() as unknown as NearbyDiscovery, ...options });
    this.live.push(node);
    return node;
  }

  /** Stops every node still running; a node that fails to stop does not keep the others running. */
  async stopAll(): Promise<void> {
    const nodes = this.live.splice(0);
    await Promise.allSettled(nodes.map((node) => withTimeout(Promise.resolve(node.stop()), 10_000, 'stopping a node')));
  }

  private take(): void {
    if (this.made >= MAX_NODES_PER_FILE) throw new Error(`A collab-net test file may make at most ${MAX_NODES_PER_FILE} libp2p nodes.`);
    this.made++;
  }
}

/** Nearby discovery that sends nothing: the test announces peers by hand. */
export class FakeNearby extends EventTarget {
  started = 0;
  stopped = 0;
  start(): void { this.started++; }
  stop(): void { this.stopped++; }
  announce(detail: unknown): void { this.dispatchEvent(new CustomEvent('peer', { detail })); }
}

export function withTimeout<T>(promise: Promise<T>, ms: number, what: string): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const limit = new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new Error(`Timed out after ${ms} ms: ${what}`)), ms); });
  return Promise.race([promise, limit]).finally(() => clearTimeout(timer));
}

/** Polls until `check` holds, at most `ms`. */
export async function waitFor(check: () => boolean, ms: number, what: string): Promise<void> {
  const until = Date.now() + ms;
  while (!check()) {
    if (Date.now() > until) throw new Error(`Timed out after ${ms} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

export const bytes = (text: string) => new TextEncoder().encode(text);
export const text = (data: Uint8Array) => new TextDecoder().decode(data);

/** Puts a node in lan mode on an OS-chosen loopback port and returns its address with its peer id. */
export async function listenLoopback(node: PeerNode): Promise<string> {
  assertLoopback([LOOPBACK]);
  await node.setMode({ mode: 'lan', listen: [LOOPBACK] });
  const address = node.listenAddresses().find((entry) => entry.startsWith('/ip4/127.0.0.1/tcp/'));
  if (!address) throw new Error('The node listens on no loopback address.');
  return address.includes('/p2p/') ? address : `${address}/p2p/${node.peerId}`;
}

/**
 * A Circuit Relay v2 server on loopback, as the relay service will be: it forwards, it is not a member. It records every
 * byte it reads on relayed streams (both directions, after its own hop-by-hop decryption), so a test can show that what
 * it forwards is not the frames' plaintext. Relayed connections carry no relay limits, as a test relay need not.
 */
export async function relayServer(pool: NodePool, options: { privateKey?: Awaited<ReturnType<typeof newKey>>; port?: number } = {}) {
  const observed: Uint8Array[] = [];
  const record = (stream: { addEventListener(type: 'message', listener: (event: { data: Uint8Array | { subarray(): Uint8Array } }) => void): void }) => {
    stream.addEventListener('message', (event) => { observed.push(event.data instanceof Uint8Array ? event.data.slice() : event.data.subarray().slice()); });
  };
  const listen = `/ip4/127.0.0.1/tcp/${options.port ?? 0}`;
  assertLoopback([listen]);
  const node = pool.track(await createLibp2p({
    privateKey: options.privateKey ?? await newKey(),
    addresses: { listen: [listen] },
    transports: [tcp()],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    services: { identify: identify(), relay: circuitRelayServer({ reservations: { applyDefaultLimit: false } }) },
  }));
  node.use(RELAY_V2_HOP_CODEC, (stream, connection, next) => { record(stream); next(stream, connection); });
  node.use(RELAY_V2_STOP_CODEC, (stream, connection, next) => { record(stream); next(stream, connection); });
  const address = node.getMultiaddrs().map(String).find((entry) => entry.startsWith('/ip4/127.0.0.1/tcp/'))!;
  return { node, address, observed };
}

/** Whether `needle` appears anywhere in the recorded chunks, even across a chunk boundary. */
export function containsBytes(chunks: Uint8Array[], needle: Uint8Array): boolean {
  const all = new Uint8Array(chunks.reduce((sum, chunk) => sum + chunk.length, 0));
  let at = 0;
  for (const chunk of chunks) { all.set(chunk, at); at += chunk.length; }
  return Buffer.from(all.buffer, all.byteOffset, all.length).includes(Buffer.from(needle));
}

/**
 * The PeerNode's private parts, for the fix-pass tests that prove an internal bound (the underlying libp2p node, the
 * dial check, the refusal record). Production code never reaches into these.
 */
export function peerNodeInternals(node: PeerNode): {
  node: { dial(address: unknown, options?: { force?: boolean }): Promise<{ close(): Promise<void> }>; dialProtocol(peer: unknown, protocol: string, options?: object): Promise<{ close(): Promise<void> }>; getConnections(peer?: unknown): Array<{ status: string; streams: Array<{ protocol: string; direction: string }>; newStream(protocol: string, options?: object): Promise<{ send(data: Uint8Array): boolean; status: string; addEventListener(type: string, listener: () => void): void }> }> };
  denyDial(address: unknown): boolean;
  refusedDuringDial: Set<string>;
  hooks(): { transportManager: { getListeners(): unknown[]; getTransports(): Array<{ reservationStore?: { listenerCount(type: string): number; reservationCount(): number } }> } };
} {
  return node as never;
}

/**
 * A plain TCP listener on 127.0.0.1 that counts who connects to it: the host an attacker would name, to prove this
 * machine never dials it. `closedPort` gives a port nothing listens on (bound and released at once).
 */
export async function tcpTrap(): Promise<{ port: number; connections(): number; close(): Promise<void> }> {
  let count = 0;
  const sockets = new Set<net.Socket>();
  const server = net.createServer((socket) => { count++; sockets.add(socket); socket.on('close', () => sockets.delete(socket)); socket.destroy(); });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as net.AddressInfo).port;
  return {
    port,
    connections: () => count,
    close: () => new Promise<void>((resolve) => { for (const socket of sockets) socket.destroy(); server.close(() => resolve()); }),
  };
}

export async function closedPort(): Promise<number> {
  const trap = await tcpTrap();
  await trap.close();
  return trap.port;
}

/** Open TCP servers and sockets in this process, from Node's own list of active resources. */
export function tcpHandles(): { servers: number; sockets: number; timers: number } {
  const info = process.getActiveResourcesInfo();
  return { servers: info.filter((name) => name === 'TCPServerWrap').length, sockets: info.filter((name) => name === 'TCPSocketWrap').length, timers: info.filter((name) => name === 'Timeout').length };
}
