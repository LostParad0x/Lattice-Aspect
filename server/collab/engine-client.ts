import {
  COLLAB_IPC_MAX_BYTES, COLLAB_IPC_MAX_DEADLINE_MS, COLLAB_OPS, CollabIpcError, collabEventSchema, collabIpcSize, collabReplySchema, collabRequestSchema,
  type CollabBody, type CollabEngineMessage, type CollabEvent, type CollabIpcErrorCode, type CollabOp, type CollabResult,
} from '../../shared/collab/ipc.js';

/**
 * The service's side of the engine's IPC channel (package 1B; shared/collab/ipc.ts has the messages). It sends requests,
 * matches each reply to its request by id, checks the result against the op's schema, hands events on, and keeps three
 * limits so nothing waits or grows without end:
 * - each request has a deadline, after which it is rejected (DEADLINE) and a late reply is dropped;
 * - at most maxPending requests are open at once; one more is refused at once (BUSY), never queued;
 * - when Node says the channel's own backlog is too long (send returns false) or maxUnsent sends are still waiting for the
 *   OS, new requests are refused (BUSY) until those have gone out.
 * A stop passes both limits (request, below).
 * When the engine exits, every open request is rejected (ENGINE_GONE) and so is every later one.
 */

/** The child process as the client uses it (a ChildProcess with an IPC channel; tests pass a stand-in). */
export interface EngineChannelLike {
  send(message: unknown, callback?: (error: Error | null) => void): boolean;
}

export interface EngineClientOptions {
  maxPending?: number;
  maxUnsent?: number;
  maxBytes?: number;
  onEvent?: (event: CollabEvent) => void;
  /** A message from the engine that could not be read, or answered nothing open: counted and said, never acted on. */
  onDrop?: (why: string) => void;
  now?: () => number;
}

interface Pending { op: CollabOp; resolve: (value: unknown) => void; reject: (error: CollabIpcError) => void; timer: ReturnType<typeof setTimeout> }

/** Parses what the engine sends: a reply or an event, or undefined for anything else. */
export function parseEngineMessage(raw: unknown): CollabEngineMessage | undefined {
  const kind = raw && typeof raw === 'object' ? (raw as { kind?: unknown }).kind : undefined;
  const r = kind === 'reply' ? collabReplySchema.safeParse(raw) : kind === 'event' ? collabEventSchema.safeParse(raw) : undefined;
  return r?.success ? r.data : undefined;
}

export class EngineClient {
  private readonly channel: EngineChannelLike;
  private readonly o: EngineClientOptions;
  private readonly pending = new Map<string, Pending>();
  private seq = 0;
  private unsent = 0;
  private congested = false;
  private gone?: CollabIpcError;
  /** Messages from the engine that were dropped (unreadable, too large, or a reply to nothing open). */
  dropped = 0;

  constructor(channel: EngineChannelLike, o: EngineClientOptions = {}) {
    this.channel = channel;
    this.o = o;
  }

  get open(): number { return this.pending.size; }
  get closed(): boolean { return !!this.gone; }

  /**
   * Asks the engine; resolves with the op's checked result, rejects with a CollabIpcError. A stop is never refused as
   * BUSY: it is one message, and refusing it would turn a graceful stop into a kill of an engine that may be writing its
   * store.
   */
  request<O extends CollabOp>(op: O, body: CollabBody<O>, ms: number): Promise<CollabResult<O>> {
    if (this.gone) return Promise.reject(this.gone);
    const urgent = op === 'stop';
    if (!urgent && this.pending.size >= (this.o.maxPending ?? 32)) return Promise.reject(new CollabIpcError('BUSY', 'Too many requests to the engine are open at once; ask again shortly.'));
    if (!urgent && (this.congested || this.unsent >= (this.o.maxUnsent ?? 16))) return Promise.reject(new CollabIpcError('BUSY', 'The channel to the engine is backed up; ask again shortly.'));
    const now = (this.o.now ?? Date.now)();
    const wait = Math.max(1, Math.min(ms, COLLAB_IPC_MAX_DEADLINE_MS));
    const id = `r${(this.seq += 1)}`;
    const message = { kind: 'request' as const, id, deadline: now + wait, op, body };
    // a request this service should not make is a bug on this side: it is refused here, never sent
    if (!collabRequestSchema.safeParse(message).success) return Promise.reject(new CollabIpcError('BAD_REQUEST', `The ${op} request is not well formed, so it was not sent.`));
    if (collabIpcSize(message) > (this.o.maxBytes ?? COLLAB_IPC_MAX_BYTES)) return Promise.reject(new CollabIpcError('TOO_LARGE', `The ${op} request is too large to send to the engine.`));
    return new Promise<CollabResult<O>>((resolve, reject) => {
      // the deadline is decided after Node has read what is waiting in the channel: a timer that came due while this
      // process was held up runs before that read, and an answer the engine already sent must win over it (2026-11-26)
      const timer = setTimeout(() => setImmediate(() => {
        if (!this.pending.delete(id)) return;
        reject(new CollabIpcError('DEADLINE', `The engine did not answer ${op} within ${Math.round(wait / 100) / 10} s.`));
      }), wait);
      timer.unref?.();
      this.pending.set(id, { op, resolve: resolve as (v: unknown) => void, reject, timer });
      this.unsent += 1;
      let sent: boolean;
      try {
        sent = this.channel.send(message, (error) => {
          this.unsent = Math.max(0, this.unsent - 1);
          if (this.unsent === 0) this.congested = false;
          if (error) this.settle(id, new CollabIpcError('ENGINE_GONE', `The ${op} request could not be sent: the engine's channel is closed.`));
        });
      } catch {
        this.unsent = Math.max(0, this.unsent - 1);
        this.settle(id, new CollabIpcError('ENGINE_GONE', `The ${op} request could not be sent: the engine's channel is closed.`));
        return;
      }
      // Node queued it but says its backlog is long: this one goes out, and nothing more is taken until the queue drains
      if (!sent) this.congested = true;
    });
  }

  /** What the engine sent: a reply settles its request, an event goes to onEvent; anything else is dropped. */
  receive(raw: unknown): void {
    if (collabIpcSize(raw) > (this.o.maxBytes ?? COLLAB_IPC_MAX_BYTES)) { this.drop('a message larger than the limit'); return; }
    const m = parseEngineMessage(raw);
    if (!m) { this.drop('a message that is not a reply or an event'); return; }
    if (m.kind === 'event') { try { this.o.onEvent?.(m); } catch { /* the listener's own */ } return; }
    const p = this.pending.get(m.id);
    if (!p) { this.drop('a reply to no open request (it came after its deadline)'); return; }
    if (!m.ok) { this.settle(m.id, new CollabIpcError(m.error.code, m.error.message, m.error.engine)); return; }
    const checked = COLLAB_OPS[p.op].result.safeParse(m.result);
    if (!checked.success) { this.settle(m.id, new CollabIpcError('FAILED', `The engine's answer to ${p.op} is not what that op answers, so it was not used.`)); return; }
    this.pending.delete(m.id);
    clearTimeout(p.timer);
    p.resolve(checked.data);
  }

  /** The engine is gone: every open request is rejected now, and every later one at once. */
  close(code: CollabIpcErrorCode = 'ENGINE_GONE', message = 'The engine has exited.'): void {
    this.gone ??= new CollabIpcError(code, message);
    for (const id of [...this.pending.keys()]) this.settle(id, this.gone);
  }

  private settle(id: string, error: CollabIpcError): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    clearTimeout(p.timer);
    p.reject(error);
  }

  private drop(why: string): void {
    this.dropped += 1;
    try { this.o.onDrop?.(why); } catch { /* the listener's own */ }
  }
}
