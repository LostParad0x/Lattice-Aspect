import { COLLAB_IPC_PROTOCOL, type CollabBody, type CollabEvent, type CollabOp, type CollabResult } from '../../../../shared/collab/ipc.js';
import { EngineClient } from '../../engine-client.js';
import { bindingService, type BindingServiceOptions } from '../../engine/binding-service.js';
import { EngineHost, type EngineChannel } from '../../engine/host.js';
import type { PeerNode } from '../../net/index.js';
import type { HostSession, ReplicaSession } from '../../session/index.js';
import { roomService, type RoomServiceOptions } from '../engine.js';
import { quietNearby, withTimeout, type Caps, type Device } from '../../binding/__tests__/harness.js';

/**
 * In-process engines for package 3B's tests: the real engine host with the real binding service and the room's engine
 * service, in the order ENGINE_SERVICES has them, over an in-memory IPC channel that copies every message through JSON as
 * the child process channel does, with the service's real client on the other end. Everything an engine sends (replies
 * and events) and every line it logs is kept. Built on package 2D's test harness (its caps, devices and waits), which it
 * imports unchanged.
 *
 * Caps every file that uses this states and keeps: at most 6 libp2p nodes per file (`Caps`), engines on 127.0.0.1 only,
 * nearby discovery a stand-in that sends nothing, every engine stopped in afterEach through `stopAll` with its own limit.
 */

interface Record_ { sent: unknown[]; events: CollabEvent[]; logs: string[] }
const live = new Set<RoomTestEngine>();

export interface BindingInternals {
  runtimes: Map<string, { host: HostSession | null; replica: ReplicaSession | null; role: 'host' | 'replica' }>;
  node: PeerNode | null;
}

export class RoomTestEngine {
  private constructor(readonly name: string, readonly root: string, private readonly caps: Caps, readonly host: EngineHost, readonly client: EngineClient, private readonly binding: ReturnType<typeof bindingService>, private readonly rec: Record_) {}

  get sent(): unknown[] { return this.rec.sent; }
  get events(): CollabEvent[] { return this.rec.events; }
  get logs(): string[] { return this.rec.logs; }
  get internals(): BindingInternals { return this.binding.engine as BindingInternals; }

  static async start(name: string, root: string, caps: Caps, options: { binding?: Partial<BindingServiceOptions>; room?: RoomServiceOptions } = {}): Promise<RoomTestEngine> {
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
      ...options.binding,
    });
    const room = roomService({ tickMs: 50, eventFlushMs: 20, log: (line) => rec.logs.push(line), ...options.room });
    const host = new EngineHost({ channel, build: 'test', services: [() => binding, () => room], exit: () => {}, shutdownMs: 3_000 });
    host.boot();
    const engine = new RoomTestEngine(name, root, caps, host, client, binding, rec);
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

  async provide(device: Device): Promise<CollabResult<'identity.provide'>> {
    if (!this.internals.node) this.caps.node(`${this.name}'s peer node`);
    return this.request('identity.provide', device.provide);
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

  async stop(): Promise<void> {
    if (!live.delete(this)) return;
    await withTimeout(this.host.shutdown('test over', 0), 8_000, `stopping ${this.name}`).catch(() => undefined);
  }
}

export async function stopAll(): Promise<void> {
  await Promise.allSettled([...live].map((e) => e.stop()));
}

/**
 * Every frame an engine's peer node receives from now on, as text: messages on the session's three channels and the
 * answers to its requests. Sealed cursors and signatures are opaque bytes; everything a host projects is readable JSON,
 * so a marker that reached this device in any form is found here.
 */
export function tapFrames(node: PeerNode): string[] {
  const seen: string[] = [];
  const text = (b: Uint8Array) => Buffer.from(b).toString('utf8');
  for (const channel of ['control', 'events', 'presence'] as const) node.onMessage(channel, (_peer, body) => { seen.push(text(body)); });
  const request = node.request.bind(node);
  node.request = async (...args: Parameters<PeerNode['request']>) => { const answer = await request(...args); seen.push(text(answer)); return answer; };
  return seen;
}
