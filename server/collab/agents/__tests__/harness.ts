import type { RunContext } from '../../../../shared/collab/agents.js';
import { COLLAB_IPC_PROTOCOL, type CollabBody, type CollabEvent, type CollabOp, type CollabResult } from '../../../../shared/collab/ipc.js';
import { EngineClient } from '../../engine-client.js';
import { bindingService } from '../../engine/binding-service.js';
import { EngineHost, type EngineChannel, type EngineServiceFactory } from '../../engine/host.js';
import type { PeerNode } from '../../net/index.js';
import type { HostSession, ReplicaSession } from '../../session/index.js';
import { roomService } from '../../room/engine.js';
import { agentsService, type AgentsServiceOptions } from '../engine.js';
import type { CoordinatorEngine, RunResult, RunSink, SchedulerStatus, SharedRunRef, SharedRunScheduler } from '../coordinator.js';
import { quietNearby, withTimeout, type Caps, type Device } from '../../binding/__tests__/harness.js';

/**
 * In-process engines for package 5A's tests: the real engine host with the real binding, room and agents services, in
 * ENGINE_SERVICES order, over an in-memory IPC channel that copies every message through JSON as the child process
 * channel does, with the service's real client on the other end (the room's harness, with the agents service added and
 * a way to subscribe to events). And the stand-in runtime the coordination adapter drives: nothing in these tests starts
 * an agent, a CLI or a process.
 *
 * Caps every file that uses this states and keeps: at most 6 libp2p nodes per file (`Caps`), engines on 127.0.0.1 only,
 * nearby discovery a stand-in that sends nothing, every engine stopped in afterEach through `stopAll` with its own limit.
 */

const live = new Set<AgentsTestEngine>();

interface BindingInternals {
  runtimes: Map<string, { host: HostSession | null; replica: ReplicaSession | null; role: 'host' | 'replica' }>;
  node: PeerNode | null;
}

export class AgentsTestEngine implements CoordinatorEngine {
  readonly events: CollabEvent[] = [];
  private readonly listeners = new Set<(e: CollabEvent) => void>();
  private constructor(readonly name: string, readonly root: string, private readonly caps: Caps, readonly host: EngineHost, readonly client: EngineClient, private readonly binding: ReturnType<typeof bindingService>) {}

  get internals(): BindingInternals { return this.binding.engine as BindingInternals; }

  /** `more`: further engine services after the agents' (package 5B's tests add the knowledge set). */
  static async start(name: string, root: string, caps: Caps, agents: AgentsServiceOptions = {}, more: EngineServiceFactory[] = []): Promise<AgentsTestEngine> {
    const toHost = new Set<(raw: unknown) => void>();
    let engine: AgentsTestEngine | null = null;
    const pending: CollabEvent[] = [];
    const client = new EngineClient({
      send: (message, callback) => {
        const copy = JSON.parse(JSON.stringify(message)) as unknown;
        setImmediate(() => { for (const fn of toHost) fn(copy); callback?.(null); });
        return true;
      },
    }, { onEvent: (e) => { if (engine) engine.deliver(e); else pending.push(e); } });
    const channel: EngineChannel = {
      send: async (message) => { const copy = JSON.parse(JSON.stringify(message)) as unknown; setImmediate(() => client.receive(copy)); },
      onMessage: (fn) => { toHost.add(fn); },
      onDisconnect: () => {},
      disconnect: () => {},
    };
    const logs: string[] = [];
    const binding = bindingService({
      root, tickMs: 100, nearby: quietNearby, eventFlushMs: 20,
      sessionLimits: { dialBackoffMs: 200, dialBackoffMaxMs: 1_500, stallMs: 2_000 },
      reconnect: { baseMs: 100, maxMs: 1_000, maxAttempts: 30 },
      muxLimits: { openDeadlineMs: 5_000 },
      log: (line) => logs.push(line),
    });
    const room = roomService({ tickMs: 50, eventFlushMs: 20, log: (line) => logs.push(line) });
    const agentsSvc = agentsService({ tickMs: 50, eventFlushMs: 20, readyRepeatMs: 300, resendMs: 200, log: (line) => logs.push(line), ...agents });
    const host = new EngineHost({ channel, build: 'test', services: [() => binding, () => room, () => agentsSvc, ...more], exit: () => {}, shutdownMs: 3_000 });
    host.boot();
    engine = new AgentsTestEngine(name, root, caps, host, client, binding);
    for (const e of pending) engine.deliver(e);
    live.add(engine);
    await client.request('hello', { protocol: COLLAB_IPC_PROTOCOL, build: 'test', heartbeatMs: 60_000 }, 10_000);
    return engine;
  }

  private deliver(e: CollabEvent): void {
    this.events.push(e);
    for (const fn of this.listeners) { try { fn(e); } catch { /* a listener's own */ } }
  }

  onEvent(fn: (event: CollabEvent) => void): () => void {
    this.listeners.add(fn);
    return () => { this.listeners.delete(fn); };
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
    this.listeners.clear();
    await withTimeout(this.host.shutdown('test over', 0), 8_000, `stopping ${this.name}`).catch(() => undefined);
  }
}

export async function stopAll(): Promise<void> {
  await Promise.allSettled([...live].map((e) => e.stop()));
}

/**
 * A stand-in for the app's scheduler and a runtime behind it: it starts nothing. `auto` answers at once; `hold` keeps the
 * run going until the test finishes it. Its record of each run (what it was given, whether it finished and with what)
 * outlives a coordinator, as a runtime's own durable output does, so a restarted coordinator can ask it. A stop is
 * confirmed only when the test says so.
 */
export class StandInRuntime implements SharedRunScheduler {
  mode: 'auto' | 'hold' = 'auto';
  readonly contexts = new Map<string, RunContext>();
  readonly starts = new Map<string, number>();
  readonly records = new Map<string, { state: 'running' | 'finished'; result?: RunResult }>();
  private readonly sinks = new Map<string, RunSink>();
  readonly stopAsked = new Set<string>();
  private readonly stopGate = new Map<string, (outcome: 'stopped' | 'not-confirmed') => void>();
  holdStops = false;

  constructor(readonly label: string) {}

  admit(): { ok: true } { return { ok: true }; }

  async start(context: RunContext, sink: RunSink): Promise<void> {
    this.contexts.set(context.runId, context);
    this.starts.set(context.runId, (this.starts.get(context.runId) ?? 0) + 1);
    this.records.set(context.runId, { state: 'running' });
    this.sinks.set(context.runId, sink);
    await sink.running(`${this.label} started.`);
    if (this.mode === 'auto') await this.finish(context.runId);
  }

  /** The runtime finished: its record says so, and (unless `quiet`, a crash right after it) the adapter is told. */
  async finish(runId: string, quiet = false): Promise<void> {
    const result: RunResult = { status: 'completed', output: `${this.label} found the 1931 almanac.`, usage: { kind: 'measured', tokensIn: 120, tokensOut: 30, durationMs: 1500 } };
    this.records.set(runId, { state: 'finished', result });
    if (!quiet) await this.sinks.get(runId)?.finished(result);
  }

  stop(run: SharedRunRef): Promise<'stopped' | 'not-confirmed'> {
    this.stopAsked.add(run.runId);
    if (!this.holdStops) return Promise.resolve('stopped');
    return new Promise((resolve) => { this.stopGate.set(run.runId, resolve); });
  }

  confirmStop(runId: string): void {
    this.records.set(runId, { state: 'finished', result: { status: 'failed', output: null } });
    this.stopGate.get(runId)?.('stopped');
    this.stopGate.delete(runId);
  }

  status(run: SharedRunRef): SchedulerStatus {
    const r = this.records.get(run.runId);
    if (!r) return { state: 'unknown' };
    return r.state === 'finished' ? { state: 'finished', result: r.result! } : { state: 'running' };
  }
}
