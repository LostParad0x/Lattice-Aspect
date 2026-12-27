import { NetError } from './errors.js';

/**
 * Bounded queues for the peer network layer (Shared projects package 2A, 2026-11-22). Nothing here grows without a
 * limit: a queue holds at most `capacity` frames, at most `maxWaiters` callers wait for room, and the next caller is
 * refused with `queue-full`, which it can see and retry. A coalescing queue (presence) holds one frame, the latest.
 */

export type SendOutcome = 'sent' | 'superseded';

export interface QueuedFrame {
  bytes: Uint8Array;
  resolve(outcome: SendOutcome): void;
  reject(error: Error): void;
}

interface Waiter {
  resolve(): void;
  reject(error: Error): void;
}

export class ChannelQueue {
  readonly capacity: number;
  private readonly maxWaiters: number;
  private readonly coalesce: boolean;
  private readonly onReady: () => void;
  private readonly onFullChange: (full: boolean) => void;
  private items: QueuedFrame[] = [];
  private waiters: Waiter[] = [];
  private wasFull = false;

  constructor(options: { capacity: number; maxWaiters: number; coalesce?: boolean; onReady(): void; onFullChange?(full: boolean): void }) {
    this.capacity = options.coalesce ? 1 : Math.max(1, options.capacity);
    this.maxWaiters = Math.max(0, options.maxWaiters);
    this.coalesce = options.coalesce === true;
    this.onReady = options.onReady;
    this.onFullChange = options.onFullChange ?? (() => {});
  }

  get length(): number {
    return this.items.length;
  }

  get waiting(): number {
    return this.waiters.length;
  }

  get full(): boolean {
    return !this.coalesce && this.items.length >= this.capacity;
  }

  /** Resolves once the frame is written (`sent`) or replaced by a newer one (`superseded`); rejects if it cannot be. */
  async enqueue(bytes: Uint8Array, signal?: AbortSignal): Promise<SendOutcome> {
    if (signal?.aborted) throw new NetError('aborted', 'The send was cancelled before it was queued.');
    if (this.coalesce) {
      // Latest wins: a tick still waiting is out of date the moment a newer one exists.
      const stale = this.items.shift();
      const outcome = this.add(bytes);
      stale?.resolve('superseded');
      return outcome;
    }
    while (this.items.length >= this.capacity) {
      if (this.waiters.length >= this.maxWaiters) throw new NetError('queue-full', `The queue is full (${this.capacity} frames) and ${this.waiters.length} sends already wait for room.`);
      await this.waitForRoom(signal);
    }
    return this.add(bytes);
  }

  /** The next frame to write, if any; taking it makes room for one waiting caller. */
  shift(): QueuedFrame | undefined {
    const item = this.items.shift();
    if (item) {
      this.waiters.shift()?.resolve();
      this.noteFull();
    }
    return item;
  }

  /** Refuses every queued frame and every waiting caller, as when the peer is closed. */
  failAll(error: Error): void {
    const items = this.items;
    const waiters = this.waiters;
    this.items = [];
    this.waiters = [];
    for (const item of items) item.reject(error);
    for (const waiter of waiters) waiter.reject(error);
    this.noteFull();
  }

  private add(bytes: Uint8Array): Promise<SendOutcome> {
    const outcome = new Promise<SendOutcome>((resolve, reject) => { this.items.push({ bytes, resolve, reject }); });
    this.noteFull();
    this.onReady();
    return outcome;
  }

  private waitForRoom(signal?: AbortSignal): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      const waiter: Waiter = {
        resolve: () => { signal?.removeEventListener('abort', onAbort); resolve(); },
        reject: (error) => { signal?.removeEventListener('abort', onAbort); reject(error); },
      };
      const onAbort = () => {
        const index = this.waiters.indexOf(waiter);
        if (index >= 0) this.waiters.splice(index, 1);
        reject(new NetError('aborted', 'The send was cancelled while it waited for room in the queue.'));
      };
      signal?.addEventListener('abort', onAbort, { once: true });
      this.waiters.push(waiter);
    });
  }

  private noteFull(): void {
    const full = this.full;
    if (full !== this.wasFull) { this.wasFull = full; this.onFullChange(full); }
  }
}

/** A counting limit with a bounded line of waiters: the four bulk transfers per participant. */
export class Slots {
  readonly max: number;
  private readonly maxWaiters: number;
  private used = 0;
  private waiters: Waiter[] = [];

  constructor(max: number, maxWaiters: number) {
    this.max = Math.max(1, max);
    this.maxWaiters = Math.max(0, maxWaiters);
  }

  get inUse(): number {
    return this.used;
  }

  get waiting(): number {
    return this.waiters.length;
  }

  /** Resolves with a release function once a slot is free. Release is safe to call more than once. */
  async acquire(signal?: AbortSignal): Promise<() => void> {
    if (signal?.aborted) throw new NetError('aborted', 'The transfer slot was cancelled before it was asked for.');
    if (this.used >= this.max) {
      if (this.waiters.length >= this.maxWaiters) throw new NetError('queue-full', `All ${this.max} transfer slots are in use and ${this.waiters.length} transfers already wait.`);
      await new Promise<void>((resolve, reject) => {
        const waiter: Waiter = {
          resolve: () => { signal?.removeEventListener('abort', onAbort); resolve(); },
          reject: (error) => { signal?.removeEventListener('abort', onAbort); reject(error); },
        };
        const onAbort = () => {
          const index = this.waiters.indexOf(waiter);
          if (index >= 0) this.waiters.splice(index, 1);
          reject(new NetError('aborted', 'The transfer was cancelled while it waited for a slot.'));
        };
        signal?.addEventListener('abort', onAbort, { once: true });
        this.waiters.push(waiter);
      });
    } else {
      this.used++;
    }
    let released = false;
    return () => {
      if (released) return;
      released = true;
      // A waiter takes the slot over directly, so the count never dips and lets a newcomer jump the line.
      const next = this.waiters.shift();
      if (next) next.resolve();
      else this.used--;
    };
  }

  failAll(error: Error): void {
    const waiters = this.waiters;
    this.waiters = [];
    for (const waiter of waiters) waiter.reject(error);
  }
}
