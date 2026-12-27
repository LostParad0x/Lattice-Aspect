import type { SendTiming } from '../../../shared/timing.js';

/**
 * The stage times of the sends this service runs (send speed, package B, 2026-11-12), held in memory while a turn starts
 * and copied onto its action (ManagedAction.timing) inside writes the service makes anyway, so a time costs no write of its
 * own. Times are milliseconds after the action was recorded (its createdAt). A moment is kept once (its first time); a span
 * is [start, end]. Bounded: at most 64 entries a send, at most 500 sends held, the oldest let go first.
 */
export class TurnTiming {
  private readonly held = new Map<string, { origin: number; stages: SendTiming }>();

  constructor(private readonly clock: () => number = Date.now) {}

  private entry(actionId: string, createdAt?: string) {
    let hit = this.held.get(actionId);
    if (!hit) {
      const origin = createdAt ? Date.parse(createdAt) : NaN;
      hit = { origin: Number.isFinite(origin) ? origin : this.clock(), stages: {} };
      this.held.set(actionId, hit);
      if (this.held.size > 500) this.held.delete(this.held.keys().next().value!);
    }
    return hit;
  }
  private since(origin: number) { return Math.max(0, Math.round(this.clock() - origin)); }

  /** Starts (or resumes) a send's record from its own createdAt, keeping what its action already carries. */
  begin(actionId: string, createdAt: string, kept?: SendTiming) {
    const hit = this.entry(actionId, createdAt);
    if (kept && typeof kept === 'object') for (const [k, v] of Object.entries(kept)) if (hit.stages[k] === undefined) hit.stages[k] = v;
  }
  /** A value measured elsewhere (before the action existed: when its request came in, its admission), as it is. */
  put(actionId: string, stage: string, value: number | [number, number]) {
    const hit = this.held.get(actionId); if (!hit || Object.keys(hit.stages).length >= 64) return;
    hit.stages[stage] = Array.isArray(value) ? [Math.round(value[0]), Math.round(value[1])] : Math.round(value);
  }
  /** Milliseconds since the send was recorded, now; undefined for a send not held. */
  at(actionId: string): number | undefined { const hit = this.held.get(actionId); return hit ? this.since(hit.origin) : undefined; }
  /** A moment, kept the first time it happens. */
  mark(actionId: string, stage: string) {
    const hit = this.held.get(actionId); if (!hit || hit.stages[stage] !== undefined || Object.keys(hit.stages).length >= 64) return;
    hit.stages[stage] = this.since(hit.origin);
  }
  /** A check or a wait: its start now, its end when the promise settles (either way); the promise is returned as it is. */
  span<T>(actionId: string, stage: string, work: Promise<T>): Promise<T> {
    const hit = this.held.get(actionId); if (!hit || Object.keys(hit.stages).length >= 64) return work;
    const start = this.since(hit.origin);
    const end = () => { hit.stages[stage] = [start, this.since(hit.origin)]; };
    void work.then(end, end);
    return work;
  }
  get(actionId: string): SendTiming | undefined { const hit = this.held.get(actionId); return hit && Object.keys(hit.stages).length ? { ...hit.stages } : undefined; }
  drop(actionId: string) { this.held.delete(actionId); }
}
