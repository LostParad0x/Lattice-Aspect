import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { createLibp2p } from 'libp2p';
import type { Libp2p } from 'libp2p';
import { tcp } from '@libp2p/tcp';
import { webSockets } from '@libp2p/websockets';
import { noise } from '@libp2p/noise';
import { yamux } from '@libp2p/yamux';
import { identify } from '@libp2p/identify';
import { circuitRelayTransport, RELAY_V2_HOP_CODEC } from '@libp2p/circuit-relay-v2';
import { multiaddr, type Multiaddr } from '@multiformats/multiaddr';
import type { PeerId } from '@libp2p/interface';
import type http from 'node:http';
import { loadConfig, type RelayConfig } from '../src/config.js';
import { GrantStore, newSecret } from '../src/grants.js';
import { createLogger } from '../src/log.js';
import { Metrics } from '../src/metrics.js';
import { startRelay } from '../src/relay.js';
import { ensureStateDir, loadOrCreateIdentity } from '../src/state.js';

/**
 * Test helpers, and the caps every test file keeps (an uncapped test once locked the PC these tests run on):
 *   - at most 5 libp2p nodes started in one test file, counted over the whole file, and enforced here: `startCounted`
 *     throws on the sixth;
 *   - at most 2 HTTP servers alive at once in one test file, enforced the same way (a server is counted from listen to
 *     close; the relay's WebSocket listener counts as one);
 *   - everything listens on 127.0.0.1 only;
 *   - raw sockets (`rawSocket`, `upgradeFrom`) connect to 127.0.0.1 only, are counted (`rawSocketsOpen`), time out after
 *     15 seconds, and are destroyed in afterEach; each file states how many it opens at most;
 *   - everything a test starts is registered with `cleanup` and stopped in afterEach, even when the test failed.
 */
export const MAX_NODES_PER_FILE = 5;
export const MAX_HTTP_SERVERS_AT_ONCE = 2;

let nodesStarted = 0;
let serversAlive = 0;
const stops: (() => Promise<unknown>)[] = [];
const dirs: string[] = [];

/** Counts a libp2p node against the file's cap; throws before a sixth is started. */
export function countNode(): void {
  if (nodesStarted >= MAX_NODES_PER_FILE) throw new Error(`test cap: this file has already started ${MAX_NODES_PER_FILE} libp2p nodes`);
  nodesStarted++;
}
export const nodesUsed = () => nodesStarted;

/** Counts HTTP servers alive at once; `n` is how many the thing being started brings. */
export function countServers(n: number): () => void {
  if (serversAlive + n > MAX_HTTP_SERVERS_AT_ONCE) throw new Error(`test cap: at most ${MAX_HTTP_SERVERS_AT_ONCE} HTTP servers at once`);
  serversAlive += n;
  let released = false;
  return () => { if (!released) { released = true; serversAlive -= n; } };
}

/** Registers something to stop in afterEach. */
export function onCleanup(stop: () => Promise<unknown> | unknown): void { stops.push(async () => stop()); }

/** Stops everything registered, newest first, each with its own limit so one stuck stop cannot hold the rest. */
export async function cleanup(opts: { keepDirs?: boolean } = {}): Promise<void> {
  const list = stops.splice(0).reverse();
  for (const stop of list) await Promise.race([stop().catch(() => {}), new Promise((r) => setTimeout(r, 4000))]);
  if (!opts.keepDirs) for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true });
}

export function tempDir(): string {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'collab-relay-test-'));
  dirs.push(d);
  return d;
}

/** A configuration for tests: loopback only, ports chosen by the system, WebSockets and metrics off unless asked. */
export function testConfig(overrides: Record<string, string> = {}): RelayConfig {
  return loadConfig({
    RELAY_STATE_DIR: tempDir(),
    RELAY_GRANT_SECRET: newSecret(),
    RELAY_LISTEN_HOST: '127.0.0.1',
    RELAY_TCP_PORT: '0',
    RELAY_WS_PORT: '',
    RELAY_HTTP_HOST: '127.0.0.1',
    RELAY_HTTP_PORT: '0',
    RELAY_METRICS_HOST: '127.0.0.1',
    RELAY_METRICS_PORT: '',
    RELAY_GRANT_WAIT_MS: '300',
    RELAY_CONNECTIONS_PER_SECOND_PER_HOST: '100',
    ...overrides,
  } as NodeJS.ProcessEnv);
}

/**
 * A peer for the tests, standing in for an app: TCP (and WebSockets when asked), Noise, yamux, identify and the relay
 * transport, so it can reserve on the relay and be reached through it. It never listens on anything but loopback.
 */
export async function startPeer(opts: { listenVia?: Multiaddr; ws?: boolean } = {}): Promise<Libp2p> {
  countNode();
  const node = await createLibp2p({
    addresses: { listen: opts.listenVia ? [`${opts.listenVia.toString()}/p2p-circuit`] : [] },
    transports: [tcp(), ...(opts.ws ? [webSockets()] : []), circuitRelayTransport({ reservationCompletionTimeout: 8000 })],
    connectionEncrypters: [noise()],
    streamMuxers: [yamux()],
    services: { identify: identify() },
    start: false,
  });
  onCleanup(() => node.stop());
  return node;
}

/**
 * Sends a raw Circuit Relay v2 RESERVE on its own hop stream and returns the status the relay answered with (100 is OK,
 * 202 PERMISSION_DENIED, 200 RESERVATION_REFUSED). It takes a reservation exactly as the relay transport would, but
 * lets a test ask again and again from one node.
 */
export async function rawReserve(node: Libp2p, relay: Multiaddr): Promise<number> {
  const s = await node.dialProtocol(relay, RELAY_V2_HOP_CODEC, { signal: AbortSignal.timeout(8000) });
  // HopMessage { type: RESERVE }, length-prefixed: field 1, varint 0
  s.send(Uint8Array.from([2, 0x08, 0x00]));
  let buf = new Uint8Array(0);
  const timer = setTimeout(() => s.abort(new Error('no reply')), 8000);
  try {
    for await (const chunk of s) {
      const bytes = chunk instanceof Uint8Array ? chunk : chunk.subarray();
      const next = new Uint8Array(buf.length + bytes.length); next.set(buf); next.set(bytes, buf.length); buf = next;
      const [len, at] = varint(buf, 0);
      if (len !== undefined && buf.length >= at + len) return statusOf(buf.subarray(at, at + len));
    }
    throw new Error('the relay closed the hop stream without a reply');
  } finally {
    clearTimeout(timer);
    s.abort(new Error('done'));
  }
}

function varint(b: Uint8Array, at: number): [number | undefined, number] {
  let v = 0, shift = 0;
  for (let i = at; i < b.length; i++) { v += (b[i]! & 0x7f) * 2 ** shift; shift += 7; if (!(b[i]! & 0x80)) return [v, i + 1]; }
  return [undefined, at];
}

/** The status field (5) of a HopMessage. */
function statusOf(msg: Uint8Array): number {
  let at = 0;
  while (at < msg.length) {
    const [tag, a] = varint(msg, at); at = a;
    if (tag === undefined) break;
    const field = tag >> 3, wire = tag & 7;
    if (wire === 0) { const [v, b] = varint(msg, at); at = b; if (field === 5) return v ?? -1; }
    else if (wire === 2) { const [l, b] = varint(msg, at); at = b + (l ?? 0); }
    else break;
  }
  return -1;
}

/**
 * Starts the relay alone (no API) on a test configuration: one counted node, and one counted HTTP server when the
 * configuration turns WebSockets on.
 */
export async function startTestRelay(config: RelayConfig, opts: { now?: () => number; lines?: string[] } = {}) {
  countNode();
  const release = config.wsPort !== undefined ? countServers(1) : () => {};
  ensureStateDir(config.stateDir);
  const { key } = await loadOrCreateIdentity(config.stateDir);
  const grants = new GrantStore({ stateDir: config.stateDir, secret: config.grantSecret, previousSecret: config.grantSecretPrevious, now: opts.now });
  const metrics = new Metrics();
  const log = createLogger({ level: 'debug', write: (l) => { opts.lines?.push(l); } });
  const relay = await startRelay({ config, grants, privateKey: key, log, metrics, now: opts.now });
  onCleanup(async () => { await relay.stop(); release(); });
  // the public TCP front's address (libp2p's own listener is on another loopback port behind it)
  // (the fallback to the first non-WebSocket address lets these tests run against a build without the TCP front, which
  // is how the second fix pass checked that its tests fail before the fixes)
  const port = relay.tcpPort?.();
  const tcpAddr = port !== undefined ? multiaddr(`/ip4/127.0.0.1/tcp/${port}/p2p/${relay.peerId.toString()}`) : relay.node.getMultiaddrs().find((m) => !m.toString().includes('/ws'))!;
  const wsAddr = relay.wsPort() !== undefined ? multiaddr(`/ip4/127.0.0.1/tcp/${relay.wsPort()}/ws/p2p/${relay.peerId.toString()}`) : undefined;
  return { relay, grants, metrics, tcpAddr, wsAddr };
}

/**
 * Sends a raw Circuit Relay v2 CONNECT to `target` on its own hop stream and returns the status the relay answered with
 * and how long the answer took (202 PERMISSION_DENIED, 204 NO_RESERVATION, 100 OK).
 */
export async function rawConnect(node: Libp2p, relay: Multiaddr, target: PeerId): Promise<{ status: number; ms: number }> {
  const s = await node.dialProtocol(relay, RELAY_V2_HOP_CODEC, { signal: AbortSignal.timeout(8000) });
  const id = target.toMultihash().bytes;
  const peerMsg = [0x0a, id.length, ...id];
  // HopMessage { type: CONNECT (1), peer: Peer { id } }
  const body = [0x08, 0x01, 0x12, peerMsg.length, ...peerMsg];
  const started = performance.now();
  s.send(Uint8Array.from([body.length, ...body]));
  let buf = new Uint8Array(0);
  const timer = setTimeout(() => s.abort(new Error('no reply')), 8000);
  try {
    for await (const chunk of s) {
      const bytes = chunk instanceof Uint8Array ? chunk : chunk.subarray();
      const next = new Uint8Array(buf.length + bytes.length); next.set(buf); next.set(bytes, buf.length); buf = next;
      const [len, at] = varint(buf, 0);
      if (len !== undefined && buf.length >= at + len) return { status: statusOf(buf.subarray(at, at + len)), ms: performance.now() - started };
    }
    throw new Error('the relay closed the hop stream without a reply');
  } finally {
    clearTimeout(timer);
    s.abort(new Error('done'));
  }
}

/** Raw sockets a test opens, counted and destroyed in afterEach. */
let rawOpen = 0;
export const rawSocketsOpen = () => rawOpen;
export function rawSocket(port: number, onConnect?: (s: net.Socket) => void): net.Socket {
  const s = net.connect(port, '127.0.0.1', () => onConnect?.(s));
  rawOpen++;
  s.once('close', () => { rawOpen--; });
  s.on('error', () => {});
  // read and drop whatever arrives (the 101 answer to an upgrade): a socket with unread data never sees the far end close
  s.resume();
  s.setTimeout(15_000, () => s.destroy());
  onCleanup(() => s.destroy());
  return s;
}

/** A WebSocket upgrade request as the proxy forwards it, naming the client in X-Forwarded-For (or no header). */
export function upgradeFrom(port: number, client?: string): net.Socket {
  return rawSocket(port, (s) => {
    s.write(`GET / HTTP/1.1\r\nHost: relay.example.org\r\nConnection: Upgrade\r\nUpgrade: websocket\r\nSec-WebSocket-Version: 13\r\nSec-WebSocket-Key: dGhlIHNhbXBsZSBub25jZQ==\r\n${client ? `X-Forwarded-For: ${client}\r\n` : ''}\r\n`);
  });
}

export const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

/** Waits for a condition, polling, up to a limit; throws with `what` when it never holds. */
export async function until(cond: () => boolean | Promise<boolean>, ms: number, what: string): Promise<void> {
  const end = Date.now() + ms;
  while (Date.now() < end) { if (await cond()) return; await sleep(50); }
  throw new Error(`timed out waiting for ${what}`);
}

/** A tiny HTTP client for the API under test. */
export async function call(port: number, method: string, p: string, opts: { token?: string; body?: unknown; raw?: string; headers?: Record<string, string> } = {}) {
  const headers: Record<string, string> = { ...(opts.headers ?? {}) };
  if (opts.token) headers.authorization = `Bearer ${opts.token}`;
  let body: string | undefined = opts.raw;
  if (opts.body !== undefined) { body = JSON.stringify(opts.body); headers['content-type'] ??= 'application/json'; }
  const res = await fetch(`http://127.0.0.1:${port}${p}`, { method, headers, body, signal: AbortSignal.timeout(5000) });
  const text = await res.text();
  let json: any;
  try { json = text ? JSON.parse(text) : undefined; } catch { json = undefined; }
  return { status: res.status, json, text, headers: res.headers };
}

/** Starts an http.Server on loopback, counted, and closed in afterEach. */
export async function listenCounted(server: http.Server): Promise<number> {
  const release = countServers(1);
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()); });
  onCleanup(() => new Promise<void>((r) => { server.closeAllConnections(); server.close(() => { release(); r(); }); }));
  return (server.address() as { port: number }).port;
}
