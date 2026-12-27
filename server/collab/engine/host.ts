import {
  COLLAB_ENGINE_EXIT, COLLAB_IPC_MAX_BYTES, COLLAB_IPC_MAX_DEADLINE_MS, COLLAB_IPC_PROTOCOL, COLLAB_OPS, CollabIpcError,
  collabEventSchema, collabIpcSize, collabRequestSchema, isCollabOp,
  type CollabBody, type CollabEngineMessage, type CollabEvent, type CollabIpcErrorCode, type CollabOp, type CollabRequest, type CollabResult, type CollabServiceState,
} from '../../../shared/collab/ipc.js';

/**
 * The Shared projects engine's host (docs/collab/ARCHITECTURE.md, decision 1; package 1B): what runs inside the engine
 * process and answers the service over the IPC channel. It holds no network node and opens no listener, socket or file
 * itself; the services later packages add (the store, the network node, the documents) do that, each behind the ops it
 * registers.
 *
 * How a later package plugs in, without touching main.ts: it writes an EngineService (a name, `register` to claim its ops,
 * `start` to open what it holds once the service's hello is accepted, `stop` to close it) and adds its factory to
 * ENGINE_SERVICES in services.ts. Its ops are declared in shared/collab/ipc.ts. Two services never answer the same op.
 *
 * Rules this file keeps:
 * - Every message that arrives is size-checked, then schema-checked, before anything reads it; a request that fails either
 *   is answered with a code, never acted on.
 * - Only hello (and stop) is answered before hello is accepted, so nothing runs in an engine whose build the service has
 *   not agreed.
 * - A request whose deadline has passed is not started; one that runs past it is answered DEADLINE at the deadline and its
 *   late result dropped. At most maxInFlight run at once; more are answered BUSY instead of queued. A stop is taken past
 *   that limit too: refused, it would become a kill.
 * - An answer larger than the limit is answered TOO_LARGE instead of sent, and a message whose reading throws is answered
 *   or dropped, so a malformed request never ends the process.
 * - When the channel closes (the service that started it is gone) the engine stops its services within shutdownMs and
 *   exits, so it is never left running without an owner.
 * - Nothing here imports the service's context or anything that would pull in the whole server.
 */

/** The IPC channel as the host uses it; the real one wraps `process` (processChannel), tests pass one in memory. */
export interface EngineChannel {
  /** Resolves once the message is handed to the OS; rejects when the channel is closed. */
  send(message: CollabEngineMessage): Promise<void>;
  onMessage(fn: (raw: unknown) => void): void;
  onDisconnect(fn: () => void): void;
  disconnect(): void;
}

export interface OpCall {
  /** Aborted at the request's deadline and when the engine stops. */
  signal: AbortSignal;
  /** The request's deadline, in milliseconds since the epoch. */
  deadline: number;
}
export type OpHandler<O extends CollabOp> = (body: CollabBody<O>, call: OpCall) => CollabResult<O> | Promise<CollabResult<O>>;

/** What a service is handed at boot to claim its ops. */
export interface EngineRegistrar {
  handle<O extends CollabOp>(op: O, fn: OpHandler<O>): void;
  /** Sends an event to the service (one in collabEventSchema). */
  emit(event: CollabEventInput): void;
  /**
   * Package 5B: another service's op, called inside this engine with its body checked against the op's schema first (the
   * agents service runs a shared run's project actions through the room's, knowledge's and documents' own ops).
   */
  invoke?<O extends CollabOp>(op: O, body: CollabBody<O>, call: OpCall): Promise<CollabResult<O>>;
}

/** One part of the engine: the store, the network node, the documents (later packages). */
export interface EngineService {
  /** Lower-case, as the engine's status names it. */
  name: string;
  /** At boot, before the engine says it is ready: claim the ops it answers. Opens nothing. */
  register?(engine: EngineRegistrar): void;
  /** Once the service's hello is accepted: open what it holds. The signal aborts at the hello's deadline. */
  start?(signal: AbortSignal): void | Promise<void>;
  /** When the engine stops, in the reverse order of start: close what it holds. The signal aborts when its time is up. */
  stop?(reason: string, signal: AbortSignal): void | Promise<void>;
}
export type EngineServiceFactory = () => EngineService;

/** An event as a caller writes it: the host adds `kind`. */
type WithoutKind<T> = T extends unknown ? Omit<T, 'kind'> : never;
export type CollabEventInput = WithoutKind<CollabEvent>;

export interface EngineHostOptions {
  channel: EngineChannel;
  build: string;
  /** The protocol this engine speaks (tests pass another to see a refusal). */
  protocol?: number;
  services?: readonly EngineServiceFactory[];
  /** Requests running at once before more are answered BUSY (16). */
  maxInFlight?: number;
  maxBytes?: number;
  /** How long services get to stop when the engine stops (3 s). */
  shutdownMs?: number;
  /** Ends the process; tests record the code instead. */
  exit: (code: number) => void;
  now?: () => number;
  pid?: number;
  node?: string;
}

interface ServiceSlot { service: EngineService; state: CollabServiceState['state']; detail?: string }

const ERR_WORDS = 300;
const cut = (s: string, n = ERR_WORDS) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export class EngineHost implements EngineRegistrar {
  private readonly o: EngineHostOptions;
  private readonly protocol: number;
  private readonly now: () => number;
  private readonly startedAt: number;
  private readonly handlers = new Map<CollabOp, OpHandler<CollabOp>>();
  private readonly services: ServiceSlot[] = [];
  private readonly inFlightCalls = new Set<AbortController>();
  private helloResult?: CollabResult<'hello'>;
  private heartbeat?: ReturnType<typeof setInterval>;
  private unsent = 0;
  private stopping?: Promise<void>;
  private booted = false;
  /** Messages that arrived and were not requests at all, or could not be read: counted, never acted on. */
  dropped = 0;

  constructor(o: EngineHostOptions) {
    this.o = o;
    this.protocol = o.protocol ?? COLLAB_IPC_PROTOCOL;
    this.now = o.now ?? Date.now;
    this.startedAt = this.now();
  }

  /** Registers the core ops and each service's, wires the channel and says ready. Called once. */
  boot(): void {
    if (this.booted) return;
    this.booted = true;
    this.handle('hello', (body, call) => this.hello(body, call));
    this.handle('status', () => this.status());
    this.handle('ping', (body) => ({ sentAt: body.sentAt, engineAt: this.now() }));
    this.handle('stop', () => ({ stopping: true as const }));
    for (const make of this.o.services ?? []) {
      const service = make();
      if (!/^[a-z][a-z0-9-]{0,39}$/.test(service.name) || this.services.some((s) => s.service.name === service.name)) throw new Error(`Engine service name "${service.name}" is not a unique lower-case name.`);
      this.services.push({ service, state: 'registered' });
      service.register?.(this);
    }
    // whatever a malformed message makes reading it throw, the engine answers it or drops it and goes on: it never exits
    this.o.channel.onMessage((raw) => { void this.receive(raw).catch(() => this.unreadable(raw)); });
    this.o.channel.onDisconnect(() => { void this.shutdown('The service that started the engine is gone.', COLLAB_ENGINE_EXIT.parentGone, false); });
    this.emit({ event: 'ready', protocol: this.protocol, build: this.o.build, pid: this.pid(), at: this.now() });
  }

  handle<O extends CollabOp>(op: O, fn: OpHandler<O>): void {
    if (this.handlers.has(op)) throw new Error(`Two engine services answer "${op}".`);
    this.handlers.set(op, fn as unknown as OpHandler<CollabOp>);
  }

  async invoke<O extends CollabOp>(op: O, body: CollabBody<O>, call: OpCall): Promise<CollabResult<O>> {
    const handler = this.handlers.get(op);
    if (!handler || this.stopping) throw Object.assign(new Error(`No part of this engine answers ${op} now.`), { code: 'failed' });
    const parsed = (COLLAB_OPS[op].body as { safeParse(v: unknown): { success: boolean; data?: unknown } }).safeParse(body);
    if (!parsed.success) throw Object.assign(new Error(`The ${op} request is not well formed.`), { code: 'invalid' });
    return await handler(parsed.data as CollabBody<CollabOp>, call) as CollabResult<O>;
  }

  emit(event: CollabEventInput): void {
    const message = { kind: 'event', ...event } as CollabEvent;
    // an event this engine should not make is a bug here, not something to send
    if (!collabEventSchema.safeParse(message).success) return;
    // a heartbeat is the one message that can wait: skipped while earlier sends are still queued for the OS
    if (message.event === 'heartbeat' && this.unsent > 8) return;
    void this.send(message).catch(() => undefined);
  }

  /** Stops the services and ends the process. `tell`: say stopping first (not when the channel is already gone). */
  shutdown(reason: string, code: number, tell = true): Promise<void> {
    this.stopping ??= (async () => {
      if (this.heartbeat) clearInterval(this.heartbeat);
      for (const ac of this.inFlightCalls) ac.abort();
      if (tell) await this.send({ kind: 'event', event: 'stopping', at: this.now(), reason: cut(reason, 200) }).catch(() => undefined);
      const limit = this.o.shutdownMs ?? 3000, until = this.now() + limit;
      for (const slot of [...this.services].reverse()) {
        if (slot.state !== 'started' || !slot.service.stop) continue;
        const ac = new AbortController();
        const left = Math.max(0, until - this.now());
        const timer = setTimeout(() => ac.abort(), left);
        try { await Promise.race([Promise.resolve(slot.service.stop(reason, ac.signal)), aborted(ac.signal)]); slot.state = 'stopped'; }
        catch (error) { slot.state = 'failed'; slot.detail = cut(`It did not stop cleanly: ${(error as Error)?.message ?? error}`); }
        finally { clearTimeout(timer); }
      }
      this.o.channel.disconnect();
      this.o.exit(code);
    })();
    return this.stopping;
  }

  /** The services as the status reports them. */
  serviceStates(): CollabServiceState[] {
    return this.services.map((s) => ({ name: s.service.name, state: s.state, ...(s.detail ? { detail: s.detail } : {}) }));
  }

  get inFlight(): number { return this.inFlightCalls.size; }

  private pid(): number { return this.o.pid ?? process.pid; }

  private send(message: CollabEngineMessage): Promise<void> {
    this.unsent += 1;
    return this.o.channel.send(message).finally(() => { this.unsent -= 1; });
  }

  /** An answer larger than the limit would be dropped by the service unread, leaving its request to wait out the
   * deadline: it is answered TOO_LARGE at once instead. */
  private reply(id: string, op: CollabOp, result: unknown): Promise<void> {
    const message: CollabEngineMessage = { kind: 'reply', id, ok: true, result };
    const limit = this.o.maxBytes ?? COLLAB_IPC_MAX_BYTES;
    if (collabIpcSize(message) > limit) return this.refuse(id, 'TOO_LARGE', `The engine's answer to ${op} is larger than ${Math.round(limit / 1024)} KB, so it was not sent.`);
    return this.send(message).catch(() => undefined);
  }

  /** A message whose reading threw: answered BAD_REQUEST when it carries an id, otherwise counted and dropped. */
  private unreadable(raw: unknown): void {
    let rid: string | undefined;
    try { rid = idOf(raw); } catch { rid = undefined; }
    if (rid) void this.refuse(rid, 'BAD_REQUEST', 'The request could not be read.'); else this.dropped += 1;
  }

  private refuse(id: string, code: CollabIpcErrorCode, message: string, engine?: { protocol: number; build: string }): Promise<void> {
    return this.send({ kind: 'reply', id, ok: false, error: { code, message: cut(message, 500), ...(engine ? { engine } : {}) } }).catch(() => undefined);
  }

  private async receive(raw: unknown): Promise<void> {
    const rid = idOf(raw);
    if (collabIpcSize(raw) > (this.o.maxBytes ?? COLLAB_IPC_MAX_BYTES)) {
      if (rid) await this.refuse(rid, 'TOO_LARGE', `The request is larger than ${Math.round((this.o.maxBytes ?? COLLAB_IPC_MAX_BYTES) / 1024)} KB, so it was not read.`); else this.dropped += 1;
      return;
    }
    if (!raw || typeof raw !== 'object' || (raw as { kind?: unknown }).kind !== 'request' || !rid) { this.dropped += 1; return; }
    if (this.stopping) { await this.refuse(rid, 'STOPPING', 'The engine is stopping.'); return; }
    const op = (raw as { op?: unknown }).op;
    // an op that is not a string is named by its type: String() of an object can itself throw
    if (!isCollabOp(op)) { await this.refuse(rid, 'UNKNOWN_OP', `The engine does not know the op ${JSON.stringify(typeof op === 'string' ? op.slice(0, 40) : typeof op)}.`); return; }
    const parsed = collabRequestSchema.safeParse(raw);
    if (!parsed.success) { const issue = parsed.error.issues[0]; await this.refuse(rid, 'BAD_REQUEST', `The ${op} request is not well formed${issue ? ` (${issue.path.join('.') || 'message'}: ${issue.message})` : ''}.`); return; }
    const req: CollabRequest = parsed.data;
    // a stop is taken at any time: before hello is accepted (a hello still starting the store) and past the in-flight
    // limit, since a refused stop becomes a kill
    const urgent = req.op === 'stop';
    if (!this.helloResult && req.op !== 'hello' && !urgent) { await this.refuse(rid, 'NOT_READY', 'The engine answers nothing before the service\'s hello is accepted.'); return; }
    const now = this.now();
    if (req.deadline <= now) { await this.refuse(rid, 'DEADLINE', `The ${req.op} request arrived after its deadline, so it was not started.`); return; }
    const handler = this.handlers.get(req.op);
    if (!handler) { await this.refuse(rid, 'UNKNOWN_OP', `No part of this engine answers ${req.op}.`); return; }
    if (!urgent && this.inFlightCalls.size >= (this.o.maxInFlight ?? 16)) { await this.refuse(rid, 'BUSY', 'The engine is answering as many requests as it takes at once; ask again shortly.'); return; }
    await this.run(req, handler, Math.min(req.deadline, now + COLLAB_IPC_MAX_DEADLINE_MS));
  }

  private async run(req: CollabRequest, handler: OpHandler<CollabOp>, deadline: number): Promise<void> {
    const ac = new AbortController();
    this.inFlightCalls.add(ac);
    let late = false;
    const timer = setTimeout(() => { late = true; ac.abort(); void this.refuse(req.id, 'DEADLINE', `The ${req.op} request did not finish by its deadline.`); }, Math.max(0, deadline - this.now()));
    try {
      const result = await handler(req.body as never, { signal: ac.signal, deadline });
      // settled: the deadline's answer can no longer be sent beside this one
      clearTimeout(timer);
      if (late) return;
      // an answer this engine should not make is refused here rather than sent
      const checked = COLLAB_OPS[req.op].result.safeParse(result);
      if (!checked.success) { await this.refuse(req.id, 'FAILED', `The engine made a ${req.op} answer it should not have, so none was sent.`); return; }
      await this.reply(req.id, req.op, checked.data);
      if (req.op === 'stop') void this.shutdown((req.body as CollabBody<'stop'>).reason || 'The service asked the engine to stop.', COLLAB_ENGINE_EXIT.stopped);
    } catch (error) {
      clearTimeout(timer);
      if (late) return;
      const e = error as CollabIpcError;
      if (e instanceof CollabIpcError) {
        await this.refuse(req.id, e.code, e.message, e.engine);
        if (e.code === 'VERSION_MISMATCH') void this.shutdown('The service and the engine are different builds.', COLLAB_ENGINE_EXIT.refused);
      } else {
        await this.refuse(req.id, 'FAILED', cut(`The ${req.op} request failed: ${(error as Error)?.message ?? String(error)}`));
      }
    } finally {
      clearTimeout(timer);
      this.inFlightCalls.delete(ac);
    }
  }

  private async hello(body: CollabBody<'hello'>, call: OpCall): Promise<CollabResult<'hello'>> {
    const mine = { protocol: this.protocol, build: this.o.build };
    if (body.protocol !== mine.protocol || body.build !== mine.build) {
      throw new CollabIpcError('VERSION_MISMATCH', `The engine is build ${mine.build} with protocol ${mine.protocol}, and the service is build ${body.build} with protocol ${body.protocol}. They must be the same build, so the engine stops.`, mine);
    }
    // a second hello (the service asking again after a lost reply) gets the same answer and starts nothing twice
    if (this.helloResult) return this.helloResult;
    for (const slot of this.services) {
      if (!slot.service.start) { slot.state = 'started'; continue; }
      try { await Promise.race([Promise.resolve(slot.service.start(call.signal)), aborted(call.signal)]); slot.state = 'started'; }
      catch (error) { slot.state = 'failed'; slot.detail = cut(`It did not start: ${(error as Error)?.message ?? error}`); }
    }
    // asked to stop while its services were starting: no heartbeat is begun for an engine on its way out
    if (this.stopping) throw new CollabIpcError('STOPPING', 'The engine was asked to stop while it was starting.');
    const beat = body.heartbeatMs;
    this.heartbeat = setInterval(() => this.emit({ event: 'heartbeat', at: this.now(), uptimeMs: Math.max(0, this.now() - this.startedAt), inFlight: this.inFlightCalls.size }), beat);
    this.heartbeat.unref?.();
    this.helloResult = { protocol: mine.protocol, build: mine.build, pid: this.pid(), node: (this.o.node ?? process.version).slice(0, 40), startedAt: this.startedAt, services: this.serviceStates() };
    return this.helloResult;
  }

  private status(): CollabResult<'status'> {
    const memory = process.memoryUsage();
    return { protocol: this.protocol, build: this.o.build, pid: this.pid(), startedAt: this.startedAt, uptimeMs: Math.max(0, this.now() - this.startedAt), inFlight: this.inFlightCalls.size, services: this.serviceStates(), memory: { rss: memory.rss, heapUsed: memory.heapUsed } };
  }
}

function idOf(raw: unknown): string | undefined {
  const v = raw && typeof raw === 'object' ? (raw as { id?: unknown }).id : undefined;
  return typeof v === 'string' && /^[A-Za-z0-9._:-]{1,64}$/.test(v) ? v : undefined;
}

function aborted(signal: AbortSignal): Promise<never> {
  return new Promise((_resolve, reject) => {
    const fail = () => reject(new Error('its time ran out'));
    if (signal.aborted) fail(); else signal.addEventListener('abort', fail, { once: true });
  });
}

/** The real channel: this process's IPC channel to the service, or undefined when it was started without one. */
export function processChannel(proc: NodeJS.Process = process): EngineChannel | undefined {
  if (typeof proc.send !== 'function') return undefined;
  return {
    send: (message) => new Promise<void>((resolve, reject) => {
      if (!proc.connected || !proc.send) { reject(new Error('The channel is closed.')); return; }
      try { proc.send(message, undefined, undefined, (error: Error | null) => (error ? reject(error) : resolve())); } catch (error) { reject(error as Error); }
    }),
    onMessage: (fn) => { proc.on('message', fn); },
    onDisconnect: (fn) => { proc.on('disconnect', fn); },
    disconnect: () => { try { if (proc.connected) proc.disconnect?.(); } catch { /* already closed */ } },
  };
}
