import { COLLAB_IPC_PROTOCOL, type CollabBody, type CollabEvent, type CollabOp, type CollabResult } from '../../../../shared/collab/ipc.js';
import { EngineClient } from '../../engine-client.js';
import { bindingService } from '../../engine/binding-service.js';
import { EngineHost, type EngineChannel } from '../../engine/host.js';
import type { PeerNode } from '../../net/index.js';
import { documentsService } from '../../documents/entry.js';
import { roomService } from '../../room/engine.js';
import { knowledgeService } from '../engine.js';
import { quietNearby, withTimeout, type Caps, type Device } from '../../binding/__tests__/harness.js';

/**
 * In-process engines for package 3D's tests: the real engine host with the real binding, documents, room and knowledge
 * services, in the order ENGINE_SERVICES has them, over an in-memory IPC channel that copies every message through JSON
 * as the child process channel does, with the service's real client on the other end. Everything an engine sends and
 * logs is kept. Built on package 2D's test harness (caps, devices, waits), imported unchanged.
 *
 * Caps every file that uses this keeps: at most 6 libp2p nodes per file (`Caps`), engines on 127.0.0.1 only, nearby
 * discovery a stand-in that sends nothing, every engine stopped in afterEach through `stopAll` with its own time limit.
 */

interface Rec { sent: unknown[]; events: CollabEvent[]; logs: string[] }
const live = new Set<KnowledgeTestEngine>();

export class KnowledgeTestEngine {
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

  get sent(): unknown[] { return this.rec.sent; }
  get events(): CollabEvent[] { return this.rec.events; }
  get logs(): string[] { return this.rec.logs; }
  get node(): PeerNode | null { return (this.binding.engine as { node: PeerNode | null }).node; }

  static async start(name: string, root: string, caps: Caps): Promise<KnowledgeTestEngine> {
    const rec: Rec = { sent: [], events: [], logs: [] };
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
    const log = (line: string) => rec.logs.push(line);
    const binding = bindingService({
      root, tickMs: 100, nearby: quietNearby, eventFlushMs: 20,
      sessionLimits: { dialBackoffMs: 200, dialBackoffMaxMs: 1_500, stallMs: 2_000 },
      reconnect: { baseMs: 100, maxMs: 1_000, maxAttempts: 30 },
      muxLimits: { openDeadlineMs: 5_000 },
      log,
    });
    // the documents service is loaded by a literal here (test files are not in the engine's source graph)
    const docs = documentsService({ limits: { tickMs: 40, listRefreshMs: 400, periodicSyncMs: 600, resendAfterMs: 400, idleUnloadMs: 60_000, requestTimeoutMs: 5_000 }, log }, () => import('../../documents/service.js'));
    const room = roomService({ tickMs: 50, eventFlushMs: 20, log });
    const knowledge = knowledgeService({ tickMs: 50, eventFlushMs: 20, log });
    const host = new EngineHost({ channel, build: 'test', services: [() => binding, () => docs, () => room, () => knowledge], exit: () => {}, shutdownMs: 4_000 });
    host.boot();
    const engine = new KnowledgeTestEngine(name, root, caps, host, client, binding, rec);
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
    if (!this.node) this.caps.node(`${this.name}'s peer node`);
    return this.request('identity.provide', device.provide);
  }

  replicaState(projectId: string): string | null {
    return (this.binding.engine as { runtimes: Map<string, { replica: { state: string } | null }> }).runtimes.get(projectId)?.replica?.state ?? null;
  }

  async stop(): Promise<void> {
    if (!live.delete(this)) return;
    await withTimeout(this.host.shutdown('test over', 0), 8_000, `stopping ${this.name}`).catch(() => undefined);
  }
}

export async function stopAll(): Promise<void> {
  await Promise.allSettled([...live].map((e) => e.stop()));
}

export async function until(check: () => Promise<boolean>, ms: number, what: string): Promise<void> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (await check()) return;
    if (Date.now() > deadline) throw new Error(`Timed out after ${ms} ms waiting for ${what}`);
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
}
