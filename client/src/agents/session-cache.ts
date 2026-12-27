import type { ManagedEvent, ManagedSnapshot } from '@shared/unified';
import { LIVE_EXPIRE_MS, type LiveEvent } from '@shared/live';

/**
 * A managed conversation's cache on the page (package A, 2026-11-12): what the polled snapshot and the push stream each
 * bring, merged. Pure, so the rules are tested without a page: events are kept once each, in seq order, at most CAP; the
 * cursor only moves forward (a snapshot that says reset starts again from its own); provisional events (the stream's
 * `live`) are kept apart, never in the events or the cursor, until the journal covers them or they expire.
 */
export const CAP = 1500;

/** The conversation as readers see it: the snapshot, and the provisional events after its events (no seq, display only). */
export type LiveSnapshot = ManagedSnapshot & { live?: ManagedEvent[] };

/** prev with next's events added once each, in seq order. The common case (all newer) appends without a map. */
export function mergeEvents(prev: readonly ManagedEvent[], next: readonly ManagedEvent[]): ManagedEvent[] {
  if (!next.length) return prev as ManagedEvent[];
  const last = prev.at(-1)?.seq ?? 0;
  let ordered = true;
  for (let i = 0; i < next.length; i++) if (next[i]!.seq <= (i ? next[i - 1]!.seq : last)) { ordered = false; break; }
  const out = ordered ? prev.concat(next) : [...new Map([...prev, ...next].map((e) => [e.seq, e])).values()].sort((a, b) => a.seq - b.seq);
  return out.length > CAP ? out.slice(-CAP) : out;
}

/** A polled snapshot merged into what the page holds (the stream may have brought newer events meanwhile). */
export function mergeSnapshot(prev: ManagedSnapshot | undefined, next: ManagedSnapshot): ManagedSnapshot {
  if (!prev || next.reset) return { ...next, events: next.events.length > CAP ? next.events.slice(-CAP) : next.events };
  return { ...next, events: mergeEvents(prev.events, next.events), cursor: Math.max(prev.cursor, next.cursor) };
}

/** The stream's journal events merged in: the snapshot's other parts stay as they were. */
export function withStreamEvents(prev: ManagedSnapshot, events: readonly ManagedEvent[], cursor: number): ManagedSnapshot {
  const merged = mergeEvents(prev.events, events);
  return merged === prev.events && cursor <= prev.cursor ? prev : { ...prev, events: merged, cursor: Math.max(prev.cursor, cursor) };
}

/** The provisional events of one conversation, by their live number. */
export class Provisional {
  private items = new Map<number, { at: number; event: ManagedEvent }>();
  private list: ManagedEvent[] = [];
  private dirty = false;
  constructor(private readonly boot: () => string, private readonly clock: () => number = () => Date.now()) {}
  add(number: number, event: LiveEvent) { this.items.set(number, { at: this.clock(), event: { ...event, seq: 0, id: `live:${this.boot()}:${number}` } }); this.dirty = true; }
  /** Covered by the journal (or a duplicate of what it holds): no longer shown provisionally. */
  cover(through: number) { for (const n of this.items.keys()) if (n <= through) { this.items.delete(n); this.dirty = true; } }
  clear() { if (this.items.size) { this.items.clear(); this.dirty = true; } }
  get size() { return this.items.size; }
  /** In live-number order, after dropping any older than LIVE_EXPIRE_MS (a sealed service never covers them). */
  events(): ManagedEvent[] {
    const now = this.clock();
    for (const [n, item] of this.items) if (now - item.at > LIVE_EXPIRE_MS) { this.items.delete(n); this.dirty = true; }
    if (this.dirty) { this.list = [...this.items.entries()].sort((a, b) => a[0] - b[0]).map(([, item]) => item.event); this.dirty = false; }
    return this.list;
  }
}
