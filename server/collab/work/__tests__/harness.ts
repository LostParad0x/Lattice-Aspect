import { COLLAB_IPC_PROTOCOL, type CollabBody, type CollabEvent, type CollabOp, type CollabResult } from '../../../../shared/collab/ipc.js';
import { EngineClient } from '../../engine-client.js';
import { bindingService } from '../../engine/binding-service.js';
import { EngineHost, type EngineChannel } from '../../engine/host.js';
import type { PeerNode } from '../../net/index.js';
import type { HostSession, ReplicaSession } from '../../session/index.js';
import { roomService } from '../../room/engine.js';
import { workService, type WorkServiceOptions } from '../engine.js';
import { quietNearby, withTimeout, type Caps, type Device } from '../../binding/__tests__/harness.js';

/**
 * In-process engines for package 3C's tests: the real engine host with the real binding, room and work services, in the
 * order ENGINE_SERVICES has them, over an in-memory IPC channel that copies every message through JSON as the child
 * process channel does, with the service's real client on the other end (package 3B's harness, with the work service).
 *
 * Caps every file that uses this states and keeps: at most 6 libp2p nodes per file (`Caps`), engines on 127.0.0.1 only,
 * nearby discovery a stand-in that sends nothing, every engine stopped in afterEach through `stopAll` with its own limit.
 */

interface Record_ { sent: unknown[]; events: CollabEvent[]; logs: string[] }
const live = new Set<WorkTestEngine>();

export interface BindingInternals {
  runtimes: Map<string, { host: HostSession | null; replica: ReplicaSession | null; role: 'host' | 'replica' }>;
  node: PeerNode | null;
}

export class WorkTestEngine {
  private constructor(readonly name: string, readonly root: string, private readonly caps: Caps, readonly host: EngineHost, readonly client: EngineClient, private readonly binding: ReturnType<typeof bindingService>, private readonly rec: Record_) {}

  get events(): CollabEvent[] { return this.rec.events; }
  get logs(): string[] { return this.rec.logs; }
  get sent(): unknown[] { return this.rec.sent; }
  get internals(): BindingInternals { return this.binding.engine as BindingInternals; }

  static async start(name: string, root: string, caps: Caps, work: WorkServiceOptions = {}): Promise<WorkTestEngine> {
    const rec: Record_ = { sent: [], events: [], logs: [] };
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
    const binding = bindingService({
      root, tickMs: 100, nearby: quietNearby, eventFlushMs: 20,
      sessionLimits: { dialBackoffMs: 200, dialBackoffMaxMs: 1_500, stallMs: 2_000 },
      reconnect: { baseMs: 100, maxMs: 1_000, maxAttempts: 30 },
      muxLimits: { openDeadlineMs: 5_000 },
      log: (line) => rec.logs.push(line),
    });
    const room = roomService({ tickMs: 50, eventFlushMs: 20, log: (line) => rec.logs.push(line) });
    const workSvc = workService({ tickMs: 50, eventFlushMs: 20, scheduleMs: 150, retryMs: 200, chunkBytes: 64 * 1024, log: (line) => rec.logs.push(line), ...work });
    const host = new EngineHost({ channel, build: 'test', services: [() => binding, () => room, () => workSvc], exit: () => {}, shutdownMs: 3_000 });
    host.boot();
    const engine = new WorkTestEngine(name, root, caps, host, client, binding, rec);
    live.add(engine);
    await client.request('hello', { protocol: COLLAB_IPC_PROTOCOL, build: 'test', heartbeatMs: 60_000 }, 10_000);
    return engine;
  }

  request<O extends CollabOp>(op: O, body: CollabBody<O>, ms = 30_000): Promise<CollabResult<O>> {
    return this.client.request(op, body, ms);
  }

  async ok<O extends CollabOp>(op: O, body: CollabBody<O>, ms?: number): Promise<Extract<CollabResult<O>, { ok: true }>> {
    const r = await this.request(op, body, ms) as { ok?: boolean; code?: string; message?: string };
    if (r.ok !== true) throw new Error(`${this.name} ${op} refused: ${r.code} ${r.message}`);
    return r as Extract<CollabResult<O>, { ok: true }>;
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
