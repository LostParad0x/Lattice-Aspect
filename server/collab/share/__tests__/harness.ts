import { COLLAB_IPC_PROTOCOL, type CollabBody, type CollabEvent, type CollabOp, type CollabResult } from '../../../../shared/collab/ipc.js';
import type { DocsLane, ProjectMux } from '../../binding/mux.js';
import { EngineClient } from '../../engine-client.js';
import { bindingService } from '../../engine/binding-service.js';
import { EngineHost, type EngineChannel } from '../../engine/host.js';
import type { PeerNode } from '../../net/index.js';
import type { HostSession, ReplicaSession } from '../../session/index.js';
import { shareService, type ShareServiceOptions } from '../engine.js';
import { quietNearby, withTimeout, type Caps, type Device } from '../../binding/__tests__/harness.js';

/**
 * In-process engines for package 6B's tests: the real engine host with the real binding and the share service, in the
 * order ENGINE_SERVICES has them, over an in-memory IPC channel that copies every message through JSON as the child
 * process channel does, with the service's real client on the other end. Every event an engine sends is kept. Built on
 * package 2D's test harness (its caps, devices and waits), imported unchanged.
 *
 * Caps every file that uses this states and keeps: at most 6 libp2p nodes per file (`Caps`), engines on 127.0.0.1 only,
 * nearby discovery a stand-in that sends nothing, every engine stopped in afterEach through `stopAll` with its own limit.
 */

const live = new Set<ShareTestEngine>();

interface Internals {
  runtimes: Map<string, { host: HostSession | null; replica: ReplicaSession | null }>;
  node: PeerNode | null;
  mux: ProjectMux | null;
}

export class ShareTestEngine {
  readonly name: string;
  readonly events: CollabEvent[];
  readonly host: EngineHost;
  readonly client: EngineClient;
  private readonly caps: Caps;
  private readonly binding: ReturnType<typeof bindingService>;
  readonly share: ReturnType<typeof shareService>;

  private constructor(name: string, caps: Caps, host: EngineHost, client: EngineClient, binding: ReturnType<typeof bindingService>, share: ReturnType<typeof shareService>, events: CollabEvent[]) {
    this.name = name;
    this.caps = caps;
    this.host = host;
    this.client = client;
    this.binding = binding;
    this.share = share;
    this.events = events;
  }

  get internals(): Internals { return this.binding.engine as Internals; }

  static async start(name: string, root: string, caps: Caps, options: { share?: ShareServiceOptions } = {}): Promise<ShareTestEngine> {
    const events: CollabEvent[] = [];
    const toHost = new Set<(raw: unknown) => void>();
    const client = new EngineClient({
      send: (message, callback) => {
        const copy = JSON.parse(JSON.stringify(message)) as unknown;
        setImmediate(() => { for (const fn of toHost) fn(copy); callback?.(null); });
        return true;
      },
    }, { onEvent: (e) => { events.push(e); } });
    const channel: EngineChannel = {
      send: async (message) => {
        const copy = JSON.parse(JSON.stringify(message)) as unknown;
        setImmediate(() => client.receive(copy));
      },
      onMessage: (fn) => { toHost.add(fn); },
      onDisconnect: () => {},
      disconnect: () => {},
    };
    const binding = bindingService({
      root, tickMs: 100, nearby: quietNearby, eventFlushMs: 20,
      sessionLimits: { dialBackoffMs: 200, dialBackoffMaxMs: 1_500, stallMs: 2_000 },
      reconnect: { baseMs: 100, maxMs: 1_000, maxAttempts: 30 },
      muxLimits: { openDeadlineMs: 5_000 },
      log: () => undefined,
    });
    const share = shareService({ tickMs: 50, eventFlushMs: 20, mirrorEveryMs: 1_000, log: () => undefined, ...options.share });
    const host = new EngineHost({ channel, build: 'test', services: [() => binding, () => share], exit: () => {}, shutdownMs: 3_000 });
    host.boot();
    const engine = new ShareTestEngine(name, caps, host, client, binding, share, events);
    live.add(engine);
    await client.request('hello', { protocol: COLLAB_IPC_PROTOCOL, build: 'test', heartbeatMs: 60_000 }, 10_000);
    return engine;
  }

  request<O extends CollabOp>(op: O, body: CollabBody<O>, ms = 20_000): Promise<CollabResult<O>> {
    return this.client.request(op, body, ms);
  }

  async ok<O extends CollabOp>(op: O, body: CollabBody<O>, ms?: number): Promise<Extract<CollabResult<O>, { ok: true }>> {
    const r = await this.request(op, body, ms) as { ok?: boolean; code?: string; message?: string };
    if (r.ok !== true) throw new Error(`${this.name} ${op} refused: ${r.code} ${r.message}`);
    return r as Extract<CollabResult<O>, { ok: true }>;
  }

  /** The op's refusal code, or 'ok'. */
  async code<O extends CollabOp>(op: O, body: CollabBody<O>): Promise<string> {
    const r = await this.request(op, body) as { ok?: boolean; code?: string };
    return r.ok ? 'ok' : r.code ?? '?';
  }

  async provide(device: Device): Promise<CollabResult<'identity.provide'>> {
    if (!this.internals.node) this.caps.node(`${this.name}'s peer node`);
    return this.request('identity.provide', device.provide);
  }

  replica(projectId: string): ReplicaSession {
    const r = this.internals.runtimes.get(projectId)?.replica;
    if (!r) throw new Error(`${this.name} holds no replica of ${projectId}`);
    return r;
  }

  /** This engine's tunnel lane for a project: what a misbehaving member could send on it, frame by frame. */
  lane(projectId: string): DocsLane {
    const lane = this.internals.mux?.tunnelLane(projectId);
    if (!lane) throw new Error(`${this.name} has no tunnel lane for ${projectId}`);
    return lane;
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
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
