/**
 * Fair admission to a bounded number of slots: first come, first served within a project, and fair across projects.
 *
 * Adapted from Orgtree's engine/backend/orgtree/turnslots.py (Maurdekye/orgtree at c7b4fc628f0566870942c02103e96c493ccc48ad,
 * MIT License, Copyright (c) 2026 Maurdekye; see THIRD_PARTY_NOTICES.md). Its rules carried over unchanged:
 *  - At most `limit` holders at once. The limit can change live; lowering it never preempts anyone already admitted,
 *    and nothing new is admitted until the count falls below it. Raising it admits waiters at once.
 *  - FIFO within a key (here a project id), and round robin across keys: a freed slot goes to the next key, in order
 *    of first arrival, after the key served last that has a waiter. A project with fifty waiters and a project with one
 *    alternate instead of the one waiting behind the fifty.
 *  - A waiter cancelled before it is admitted leaves the queue without taking a slot. One granted and cancelled at the
 *    same moment hands its slot on.
 * Local changes: Node has one thread, so the condition variable became promises and the cancel flag an AbortSignal;
 * `tryAcquire` was added for interactive sends, which are admitted at once or refused (never queued, and never ahead of
 * a waiter); release is a closure that works once; snapshots also report each waiter's position; `closed` and `kick`
 * were added for the pause (upgrade plan 1.2): while closed nobody new is admitted, holders are never preempted, waiters
 * keep their places, and `kick` admits them in the same order once it opens.
 */

export const DEFAULT_LIMIT = 4;
export const MAX_LIMIT = 64;

export class Cancelled extends Error {
  readonly code = 'CANCELLED';
  constructor(message = 'Cancelled before a slot was free.') {
    super(message);
  }
}

export type Release = () => void;

export interface QueuedInfo {
  since: number;
  limit: number;
  held: number;
  waiting: number;
  /** 1 for the next waiter of this key. */
  positionInKey: number;
}

export interface SlotSnapshot {
  name: string;
  limit: number;
  held: number;
  waiting: number;
  waitingByKey: Record<string, number>;
}

export interface Ticket {
  key: string;
  seq: number;
  since: number;
  granted: boolean;
  gone: boolean;
  resolve: (release: Release) => void;
  reject: (err: Error) => void;
}

export class FairSlots {
  protected limitN: number;
  protected heldN = 0;
  /** key → FIFO of waiting tickets. `ring` is the round-robin order: keys in order of first arrival, once each. */
  protected readonly queues = new Map<string, Ticket[]>();
  protected readonly ring: string[] = [];
  protected lastKey?: string;
  private seq = 0;
  /** While this answers true nobody new is admitted (the pause holds new work). Whoever opens it calls `kick`. */
  closed?: () => boolean;

  constructor(
    limit: number = DEFAULT_LIMIT,
    readonly name = 'slots',
  ) {
    this.limitN = clamp(limit);
  }

  get limit(): number {
    return this.limitN;
  }

  /** Change the limit live. Lowering it never preempts; raising it admits waiters at once. */
  setLimit(limit: number): void {
    this.limitN = clamp(limit);
    this.dispatch();
  }

  /** Admit now, or refuse. Never queues, and never overtakes someone already waiting. */
  tryAcquire(key: string): Release | undefined {
    if (this.closed?.() || this.heldN >= this.limitN || this.waiting() > 0) return undefined;
    this.heldN++;
    this.lastKey = key;
    return this.releaser();
  }

  /**
   * Wait for a slot. Resolves with a release function; rejects with Cancelled when `signal` aborts first. `onQueued`
   * is called once, when the caller actually has to wait.
   */
  async acquire(key: string, opts: { signal?: AbortSignal; onQueued?: (info: QueuedInfo) => void } = {}): Promise<Release> {
    const { signal } = opts;
    if (signal?.aborted) throw new Cancelled();
    let ticket!: Ticket;
    const granted = new Promise<Release>((resolve, reject) => {
      ticket = { key, seq: this.seq++, since: Date.now(), granted: false, gone: false, resolve, reject };
    });
    let q = this.queues.get(key);
    if (!q) {
      q = [];
      this.queues.set(key, q);
      this.ring.push(key);
    }
    q.push(ticket);
    this.dispatch();
    if (!ticket.granted) opts.onQueued?.({ since: ticket.since, limit: this.limitN, held: this.heldN, waiting: this.waiting(), positionInKey: q.indexOf(ticket) + 1 });
    const onAbort = () => {
      if (ticket.granted || ticket.gone) return;
      this.abandon(ticket);
      ticket.reject(new Cancelled());
    };
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      const release = await granted;
      // granted and cancelled in the same moment: hand the slot on
      if (signal?.aborted) {
        release();
        throw new Cancelled();
      }
      return release;
    } finally {
      signal?.removeEventListener('abort', onAbort);
    }
  }

  snapshot(): SlotSnapshot {
    const waitingByKey: Record<string, number> = {};
    for (const [k, q] of this.queues) if (q.length) waitingByKey[k] = q.length;
    return { name: this.name, limit: this.limitN, held: this.heldN, waiting: this.waiting(), waitingByKey };
  }

  /** Where a key's next waiter stands: how many are ahead of it in its own queue and in total. */
  waitingFor(key: string): number {
    return this.queues.get(key)?.length ?? 0;
  }

  /** Admit whoever may be admitted now: called when a gate that was closed has opened. */
  kick(): void {
    this.dispatch();
  }

  private waiting(): number {
    let n = 0;
    for (const q of this.queues.values()) n += q.length;
    return n;
  }

  protected releaser(): Release {
    let done = false;
    return () => {
      if (done) return;
      done = true;
      this.heldN = Math.max(0, this.heldN - 1);
      this.dispatch();
    };
  }

  private abandon(t: Ticket): void {
    t.gone = true;
    const q = this.queues.get(t.key);
    if (!q) return;
    const i = q.indexOf(t);
    if (i >= 0) q.splice(i, 1);
  }

  /** Round robin over the ring of keys (in order of first arrival), starting after the key served last. */
  protected nextKey(): string | undefined {
    if (!this.ring.length) return undefined;
    const at = this.lastKey !== undefined ? this.ring.indexOf(this.lastKey) : -1;
    const start = at >= 0 ? at + 1 : 0;
    for (let k = 0; k < this.ring.length; k++) {
      const key = this.ring[(start + k) % this.ring.length]!;
      if (this.queues.get(key)?.length) return key;
    }
    return undefined;
  }

  protected dispatch(): void {
    while (this.heldN < this.limitN && !this.closed?.()) {
      const key = this.nextKey();
      if (key === undefined) return;
      const t = this.queues.get(key)!.shift()!;
      t.granted = true;
      this.heldN++;
      this.lastKey = key;
      t.resolve(this.releaser());
    }
  }
}

function clamp(limit: unknown): number {
  const n = typeof limit === 'number' && Number.isFinite(limit) ? Math.trunc(limit) : DEFAULT_LIMIT;
  // 0 is legal here (a closed gate, which tests use); settings never go below 1
  return Math.max(0, Math.min(MAX_LIMIT, n));
}
