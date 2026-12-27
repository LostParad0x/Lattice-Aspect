import type { CollabEventInput } from '../engine/host.js';

/**
 * The binding's events to the service, coalesced (Shared projects package 2D). Some facts change many times a second
 * (a command's durability, a peer's route, a project's sync state while it catches up); the service needs the latest of
 * each, not every step. So each event has a key (its kind and what it is about), a newer event with the same key replaces
 * a waiting one, and the waiting ones go out together every `flushMs`. Events that must not be merged away (identity
 * needed, floor too low, an invitation's end) go straight out.
 *
 * At most `max` wait at once (fix pass): past it the oldest that is not final goes first; a final one (a command accepted
 * or rejected, an ended project) is dropped only when nothing else can be, and then the next flush says so with a
 * `collab-error` `events-dropped` and the count, so the service reads the states again (project.commands, project.list)
 * instead of trusting events it never got. Events are hints; the ops are the record.
 */

export interface EventSink { emit(event: CollabEventInput): void }

export class EventQueue {
  private readonly waiting = new Map<string, { event: CollabEventInput; final: boolean }>();
  private readonly sink: EventSink;
  private readonly flushMs: number;
  private readonly max: number;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private closed = false;
  /** Waiting events dropped past the bound, and of those, final ones (each said in the flush after it). */
  dropped = 0;
  droppedFinal = 0;
  private unsaid = 0;

  constructor(sink: EventSink, flushMs = 50, max = 512) {
    this.sink = sink;
    this.flushMs = flushMs;
    this.max = max;
  }

  /** Queues an event under its key; a newer one with the same key replaces it. `final`: a state that will not change again. */
  push(key: string, event: CollabEventInput, final = false): void {
    if (this.closed) return;
    this.waiting.delete(key);
    this.waiting.set(key, { event, final });
    while (this.waiting.size > this.max) this.evictOne();
    if (!this.timer) { this.timer = setTimeout(() => this.flush(), this.flushMs); this.timer.unref?.(); }
  }

  private evictOne(): void {
    let victim: string | null = null;
    for (const [key, w] of this.waiting) { if (!w.final) { victim = key; break; } }
    const final = victim === null;
    if (victim === null) victim = this.waiting.keys().next().value!;
    this.waiting.delete(victim);
    this.dropped++;
    if (final) { this.droppedFinal++; this.unsaid++; }
  }

  /** Sends an event at once, ahead of the waiting ones. */
  now(event: CollabEventInput): void {
    if (this.closed) return;
    try { this.sink.emit(event); } catch { /* the channel's own */ }
  }

  flush(): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const out = [...this.waiting.values()].map((w) => w.event);
    this.waiting.clear();
    if (this.unsaid > 0) {
      out.unshift({ event: 'collab-error', code: 'events-dropped', message: `${this.unsaid} final state events could not be kept; read the states again (project.commands, project.list).`, projectId: null });
      this.unsaid = 0;
    }
    for (const event of out) { try { this.sink.emit(event); } catch { /* the channel's own */ } }
  }

  close(): void {
    this.flush();
    this.closed = true;
  }
}
