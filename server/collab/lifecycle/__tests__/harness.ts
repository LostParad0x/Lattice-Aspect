import { COLLAB_IPC_PROTOCOL, type CollabBody, type CollabEvent, type CollabOp, type CollabResult } from '../../../../shared/collab/ipc.js';
import { EngineClient } from '../../engine-client.js';
import { bindingService } from '../../engine/binding-service.js';
import { EngineHost, type EngineChannel } from '../../engine/host.js';
import type { PeerNode } from '../../net/index.js';
import type { HostSession, ReplicaSession } from '../../session/index.js';
import { quietNearby, withTimeout, type Caps, type Device } from '../../binding/__tests__/harness.js';
import { lifecycleService, type LifecycleServiceOptions } from '../engine.js';

/**
 * In-process engines for package 7B's tests: the real engine host with the real binding and the lifecycle's engine
 * service, in ENGINE_SERVICES' order, over an in-memory IPC channel that copies every message through JSON as the child
 * process channel does, with the service's real client on the other end. Built on package 2D's harness (caps, devices,
 * waits), imported unchanged.
 *
 * Caps every file that uses this states and keeps: at most 6 libp2p nodes per file (`Caps`), 127.0.0.1 only, nearby a
 * stand-in that sends nothing, every engine stopped in afterEach through `stopAll` with its own limit.
 */

interface Rec { events: CollabEvent[]; logs: string[] }
const live = new Set<LifecycleTestEngine>();

export class LifecycleTestEngine {
  readonly name: string;
  readonly root: string;
  readonly host: EngineHost;
  readonly client: EngineClient;
  private readonly caps: Caps;
  private readonly binding: ReturnType<typeof bindingService>;
  private readonly rec: Rec;

  private constructor(name: string, root: string, caps: Caps, host: EngineHost, client: EngineClient, binding: ReturnType<typeof bindingService>, rec: Rec) {
    this.name = name; this.root = root; this.caps = caps; this.host = host; this.client = client; this.binding = binding; this.rec = rec;
  }

  get events(): CollabEvent[] { return this.rec.events; }
  get logs(): string[] { return this.rec.logs; }
  get internals(): { runtimes: Map<string, { host: HostSession | null; replica: ReplicaSession | null }>; node: PeerNode | null } { return this.binding.engine as never; }

  static async start(name: string, root: string, caps: Caps, lifecycle: LifecycleServiceOptions = {}): Promise<LifecycleTestEngine> {
    const rec: Rec = { events: [], logs: [] };
    const toHost = new Set<(raw: unknown) => void>();
    const client = new EngineClient({
      send: (message, callback) => { const copy = JSON.parse(JSON.stringify(message)) as unknown; setImmediate(() => { for (const fn of toHost) fn(copy); callback?.(null); }); return true; },
    }, { onEvent: (e) => { rec.events.push(e); } });
    const channel: EngineChannel = {
      send: async (message) => { const copy = JSON.parse(JSON.stringify(message)) as unknown; setImmediate(() => client.receive(copy)); },
      onMessage: (fn) => { toHost.add(fn); },
      onDisconnect: () => {},
      disconnect: () => {},
    };
    const binding = bindingService({
      root, tickMs: 100, nearby: quietNearby, eventFlushMs: 20,
      sessionLimits: { dialBackoffMs: 200, dialBackoffMaxMs: 1_500, stallMs: 2_000 },
      reconnect: { baseMs: 100, maxMs: 1_000, maxAttempts: 30 },
      muxLimits: { openDeadlineMs: 5_000 },
      log: (line) => rec.logs.push(line),
    });
    const service = lifecycleService({ backupCost: { logN: 14, r: 8, p: 1 }, log: (line) => rec.logs.push(line), ...lifecycle });
    const host = new EngineHost({ channel, build: 'test', services: [() => binding, () => service], exit: () => {}, shutdownMs: 3_000 });
    host.boot();
    const engine = new LifecycleTestEngine(name, root, caps, host, client, binding, rec);
    live.add(engine);
    await client.request('hello', { protocol: COLLAB_IPC_PROTOCOL, build: 'test', heartbeatMs: 60_000 }, 10_000);
    return engine;
  }

  request<O extends CollabOp>(op: O, body: CollabBody<O>, ms = 30_000): Promise<CollabResult<O>> {
    return this.client.request(op, body, ms);
  }

  async ok<O extends CollabOp>(op: O, body: CollabBody<O>, ms?: number): Promise<Extract<CollabResult<O>, { ok: true }>> {
    const r = await this.request(op, body, ms) as { ok?: boolean; code?: string; message?: string };
    if (r.ok !== true) throw new Error(`${this.name} ${op} refused: ${r.code} ${r.message} (last log lines: ${this.rec.logs.slice(-3).join(' | ')})`);
    return r as Extract<CollabResult<O>, { ok: true }>;
  }

  async provide(device: Device): Promise<void> {
    if (!this.internals.node) this.caps.node(`${this.name}'s peer node`);
    await this.ok('identity.provide', device.provide);
  }

  replica(projectId: string): ReplicaSession {
    const r = this.internals.runtimes.get(projectId)?.replica;
    if (!r) throw new Error(`${this.name} holds no replica of ${projectId}`);
    return r;
  }

  hostSession(projectId: string): HostSession {
    const h = this.internals.runtimes.get(projectId)?.host;
    if (!h) throw new Error(`${this.name} does not host ${projectId}`);
    return h;
  }

  async stop(): Promise<void> {
    if (!live.delete(this)) return;
    await withTimeout(this.host.shutdown('test over', 0), 8_000, `stopping ${this.name}`).catch(() => undefined);
  }
}

export async function stopAll(): Promise<void> {
  await Promise.allSettled([...live].map((e) => e.stop()));
}

export async function until(check: () => Promise<boolean> | boolean, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`Timed out after ${ms} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
