import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { COLLAB_IPC_PROTOCOL, type CollabBody, type CollabEvent, type CollabOp, type CollabResult } from '../../../../shared/collab/ipc.js';
import type { SharedProjectId } from '../../../../shared/collab/ids.js';
import { canonicalJson, toB64url } from '../../core/bytes.js';
import { newOpaqueId } from '../../core/envelope.js';
import { createDelegation, createDeviceKey, createPersonKey, cryptoRandom, marshalDeviceKey, type DeviceKey, type PersonKey } from '../../core/identity.js';
import { dedupKeyOf } from '../../core/log.js';
import { projectSnapshot } from '../../core/projection.js';
import { EngineClient } from '../../engine-client.js';
import { bindingService, type BindingServiceOptions } from '../../engine/binding-service.js';
import { EngineHost, type EngineChannel } from '../../engine/host.js';
import type { NearbyDiscovery, PeerNode } from '../../net/index.js';
import { normaliseView, toWireSnapshot, type HostSession, type ReplicaSession } from '../../session/index.js';

/**
 * In-process engines for the engine binding's tests (Shared projects package 2D). Each `TestEngine` is the real engine
 * host (server/collab/engine/host.ts) running the real binding service over an in-memory IPC channel that copies every
 * message through JSON, as the child process channel does, with the service's real client on the other end. Everything
 * the engine sends (every reply and event) and every line it logs is kept, so a test can search them all.
 *
 * The caps every file that uses this states and keeps (an uncapped test once locked the PC these run on):
 * - `Caps` counts every libp2p node a file makes (each identity handed to an engine with no node makes one; a relay
 *   counts too) and throws before the seventh;
 * - every engine is stopped in afterEach through `stopAll`, each stop with its own time limit, even when a test failed;
 * - engines listen on 127.0.0.1 only (LOOPBACK below), and nearby discovery is a stand-in that sends nothing.
 */

export const LOOPBACK_LAN: CollabBody<'net.configure'> = { lan: { listen: ['/ip4/127.0.0.1/tcp/0'], allowWildcard: false }, relays: [], relayOnly: false, rendezvous: null, grant: null };

export class Caps {
  made = 0;
  constructor(readonly maxNodes = 6) {}
  node(what: string): void {
    if (this.made >= this.maxNodes) throw new Error(`test cap: this file has already made ${this.maxNodes} libp2p nodes (${what} would be one more)`);
    this.made++;
  }
}

/** Nearby discovery that never sends anything. */
class QuietNearby extends EventTarget { start(): void {} stop(): void {} }
export const quietNearby = () => new QuietNearby() as unknown as NearbyDiscovery;

export interface Device {
  device: DeviceKey;
  deviceKey: string;
  provide: CollabBody<'identity.provide'>;
}
export interface Person { key: PersonKey; label: string; nextSeq: number }

export function makePerson(label: string): Person {
  return { key: createPersonKey(cryptoRandom), label, nextSeq: 1 };
}

/** A device of `person` with a delegation from it, as the identity service would hand it to the engine. */
export async function makeDevice(person: Person): Promise<Device> {
  const device = createDeviceKey(cryptoRandom);
  const delegation = createDelegation(person.key, { deviceId: device.deviceId, seq: person.nextSeq++, notBefore: Date.now() - 60_000 });
  const deviceKey = toB64url(await marshalDeviceKey(device));
  return { device, deviceKey, provide: { personId: person.key.personId, deviceId: device.deviceId, deviceKey, delegation, label: person.label, revocations: [] } };
}

export const testRoot = (name: string): string => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `collab-2d-${name}-`));
  return path.join(dir, 'collab');
};

/** What a test reads inside a running binding (never production code). */
export interface BindingInternals {
  runtimes: Map<string, { host: HostSession | null; replica: ReplicaSession | null; role: 'host' | 'replica' }>;
  node: PeerNode | null;
  held: unknown;
}

const live = new Set<TestEngine>();

/** What one in-process engine sent and said: every reply and event (as the service received them), and its log lines. */
interface Record_ { sent: unknown[]; events: CollabEvent[]; logs: string[]; exitCode: number | null }

export class TestEngine {
  private constructor(readonly name: string, readonly root: string, private readonly caps: Caps, readonly host: EngineHost, readonly client: EngineClient, private readonly svc: ReturnType<typeof bindingService>, private readonly rec: Record_) {}

  get sent(): unknown[] { return this.rec.sent; }
  get events(): CollabEvent[] { return this.rec.events; }
  get logs(): string[] { return this.rec.logs; }
  get exitCode(): number | null { return this.rec.exitCode; }

  static async start(name: string, root: string, caps: Caps, options: Partial<BindingServiceOptions> = {}): Promise<TestEngine> {
    const rec: Record_ = { sent: [], events: [], logs: [], exitCode: null };
    const toHost = new Set<(raw: unknown) => void>();
    const client = new EngineClient({
      send: (message, callback) => {
        const copy = JSON.parse(JSON.stringify(message)) as unknown;
        setImmediate(() => { for (const fn of toHost) fn(copy); callback?.(null); });
        return true;
      },
    }, { onEvent: (e) => { rec.events.push(e); } });
    const channel: EngineChannel = {
      send: async (message) => {
        const copy = JSON.parse(JSON.stringify(message)) as unknown;
        rec.sent.push(copy);
        setImmediate(() => client.receive(copy));
      },
      onMessage: (fn) => { toHost.add(fn); },
      onDisconnect: () => {},
      disconnect: () => {},
    };
    const svc = bindingService({
      root, tickMs: 100, nearby: quietNearby, eventFlushMs: 20,
      sessionLimits: { dialBackoffMs: 200, dialBackoffMaxMs: 1_500, stallMs: 2_000 },
      reconnect: { baseMs: 100, maxMs: 1_000, maxAttempts: 30 },
      muxLimits: { openDeadlineMs: 5_000 },
      log: (line) => rec.logs.push(line),
      ...options,
    });
    const host = new EngineHost({ channel, build: 'test', services: [() => svc], exit: (code) => { rec.exitCode = code; }, shutdownMs: 3_000 });
    host.boot();
    const engine = new TestEngine(name, root, caps, host, client, svc, rec);
    live.add(engine);
    await client.request('hello', { protocol: COLLAB_IPC_PROTOCOL, build: 'test', heartbeatMs: 60_000 }, 10_000);
    return engine;
  }

  get internals(): BindingInternals { return this.svc.engine as BindingInternals; }

  request<O extends CollabOp>(op: O, body: CollabBody<O>, ms = 20_000): Promise<CollabResult<O>> {
    return this.client.request(op, body, ms);
  }

  /** Hands over an identity, counting the node it makes against the file's cap. */
  async provide(device: Device): Promise<CollabResult<'identity.provide'>> {
    if (!this.internals.node) this.caps.node(`${this.name}'s peer node`);
    return this.request('identity.provide', device.provide);
  }

  /** A successful op's result, or a thrown error naming the refusal. */
  async ok<O extends CollabOp>(op: O, body: CollabBody<O>, ms?: number): Promise<Extract<CollabResult<O>, { ok: true }>> {
    const r = await this.request(op, body, ms) as { ok?: boolean; code?: string; message?: string };
    if (r.ok !== true) throw new Error(`${this.name} ${op} refused: ${r.code} ${r.message}`);
    return r as Extract<CollabResult<O>, { ok: true }>;
  }

  host_(projectId: string): HostSession {
    const h = this.internals.runtimes.get(projectId)?.host;
    if (!h) throw new Error(`${this.name} does not host ${projectId}`);
    return h;
  }

  replica(projectId: string): ReplicaSession {
    const r = this.internals.runtimes.get(projectId)?.replica;
    if (!r) throw new Error(`${this.name} holds no replica of ${projectId}`);
    return r;
  }

  /** A graceful stop, as the service's stop asks: services stop within their limit, and the engine's exit is recorded. */
  async stop(): Promise<void> {
    if (!live.delete(this)) return;
    await withTimeout(this.host.shutdown('test over', 0), 8_000, `stopping ${this.name}`).catch(() => undefined);
  }
}

/** Stops every engine still running, each with its own limit. */
export async function stopAll(): Promise<void> {
  await Promise.allSettled([...live].map((e) => e.stop()));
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
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}

/** Whether a replica's copy is exactly what a fresh permitted snapshot from the host would give that member now. */
export function copyMatchesHost(host: HostSession, replica: ReplicaSession, personId: string): boolean {
  const snap = projectSnapshot(host.state, personId as never);
  if (!snap || !replica.copy) return false;
  return canonicalJson(normaliseView(replica.copy)) === canonicalJson(normaliseView(toWireSnapshot(snap)));
}

/** How many events in the host's log each command (outcome key) has. */
export function eventsPerCommand(host: HostSession): Map<string, number> {
  const counts = new Map<string, number>();
  for (const e of host.log.events(0, 100_000)) if (e.commandKey) counts.set(dedupKeyOf(e.commandKey), (counts.get(dedupKeyOf(e.commandKey)) ?? 0) + 1);
  return counts;
}

/** Every TCP address an engine said it listened on (its `net-state` events), so a test can try them after it stopped. */
export function addressesHeard(e: TestEngine): string[] {
  const out = new Set<string>();
  for (const ev of e.events) if (ev.event === 'net-state') for (const a of ev.listen) if (/^\/ip4\/127\.0\.0\.1\/tcp\/\d+/.test(a)) out.add(a.split('/p2p/')[0]!);
  return [...out];
}

/**
 * Whether a TCP connection to a loopback multiaddr is refused (nothing listens there), tried for real: true when the
 * connection is refused, false when something accepts it. Bounded by `ms`.
 */
export function refusesConnection(address: string, ms = 3_000): Promise<boolean> {
  const m = /^\/ip4\/(127\.0\.0\.1)\/tcp\/(\d+)/.exec(address);
  if (!m) throw new Error(`not a loopback TCP address: ${address}`);
  return new Promise<boolean>((resolve, reject) => {
    const socket = net.connect({ host: m[1]!, port: Number(m[2]) });
    const timer = setTimeout(() => { socket.destroy(); reject(new Error(`no answer from ${address} within ${ms} ms`)); }, ms);
    socket.once('connect', () => { clearTimeout(timer); socket.destroy(); resolve(false); });
    socket.once('error', (error: NodeJS.ErrnoException) => { clearTimeout(timer); socket.destroy(); if (error.code === 'ECONNREFUSED') resolve(true); else reject(error); });
  });
}

/** A loopback TCP port free a moment ago (bound, read and released), for a test that names the port it listens on. */
export function freePort(): Promise<number> {
  const server = net.createServer();
  return new Promise<number>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', () => { const port = (server.address() as net.AddressInfo).port; server.close(() => resolve(port)); });
  });
}

/** The sync states the service heard for a project, in order (a closed project has no session left to read). */
export const statesHeard = (e: TestEngine, projectId: string): string[] => e.events.flatMap((ev) => (ev.event === 'sync-state' && ev.projectId === projectId ? [ev.state] : []));

/** Every text the engine sent or logged, for searching. */
export function everything(e: TestEngine): string {
  return `${e.sent.map((m) => JSON.stringify(m)).join('\n')}\n${e.events.map((m) => JSON.stringify(m)).join('\n')}\n${e.logs.join('\n')}`;
}

/** An opaque resource id, as the core requires for a new resource. */
export const resourceId = (): string => newOpaqueId(cryptoRandom, 'res');

/** A resource a member declares in the whole project, the test's ordinary command. */
export const declare = (projectId: SharedProjectId | string, name: string): CollabBody<'project.submit'> => ({ projectId: projectId as SharedProjectId, type: 'resource.declare', payload: { resourceId: resourceId(), kind: 'doc', name, scopeId: 'project' } });
