import { safe } from './actions.js';

/**
 * Background work a call watches (2026-11-02, the Live Voice plan, section 5): after a confirmed message to a managed
 * agent, the call keeps talking and this watches that agent's turn. When the turn ends, one brief attributed update is
 * spoken ("Orion finished: …"), from the agent's recorded state and its own last words (quoted as data). Watching never
 * changes anything; ending the call only stops the watching, and the agent's work and its notifications carry on.
 */
/** The executions that count as an agent being in a turn. */
export const BUSY_EXECUTION: ReadonlySet<string> = new Set(['starting', 'running', 'awaiting-input', 'awaiting-approval', 'interrupt-requested']);
const ACTIVE = BUSY_EXECUTION;

export interface WatchedTurn {
  sessionId: string;
  label: string;
  /**
   * Whether the agent was in a turn before the message was sent (2026-11-17, package G2). Sending to an idle agent starts
   * the message's own turn at once, so by the time the watch begins the agent already looks busy; read at that point, the
   * message's own turn was taken for an earlier one and its end was never said. Given, it replaces that guess.
   */
  busyBefore?: boolean;
}

export interface TurnSource {
  state(sessionId: string): { execution: string; error?: string } | undefined;
  lastSaid(sessionId: string): string | undefined;
}

interface Job { label: string; since: number; busyAtStart: boolean; turns: number; active: boolean }

/**
 * Other background work the call follows until it ends (2026-11-23, the voice operating Local models and Image and video,
 * local-actions.ts): a picture or video, a download, a setup or a server start the call began. Its poll answers null while
 * the work is under way, the line to say once it has ended, or undefined when it can no longer be read (nothing is said
 * then). Following never changes anything; ending the call stops the following, and the work carries on (its panel shows
 * it, and the voice can be asked about it in a later call).
 */
export type FollowPollResult = string | null | undefined | { readonly say: string; readonly done?: boolean };

export interface FollowedWork {
  key: string;
  poll(): FollowPollResult | Promise<FollowPollResult>;
}

interface Followed { work: FollowedWork; since: number; reading?: boolean }

export class TurnWatcher {
  private readonly jobs = new Map<string, Job>();
  private readonly followed = new Map<string, Followed>();
  private timer?: NodeJS.Timeout;

  constructor(private readonly src: TurnSource, private readonly announce: (text: string) => void, private readonly opts: { everyMs?: number; maxMs?: number; startMs?: number; followMaxMs?: number; now?: () => number } = {}) {}

  get size(): number { return this.jobs.size + this.followed.size; }

  watch(w: WatchedTurn): void {
    const s = this.src.state(w.sessionId);
    const busy = !!s && ACTIVE.has(s.execution);
    // a busy agent queues the message: its current turn ends first, then the one for this message
    this.jobs.set(w.sessionId, { label: w.label, since: this.now(), busyAtStart: w.busyBefore ?? busy, turns: 0, active: busy });
    this.arm();
  }

  /** Follow other work until it ends, then say its line once (a later follow of the same key replaces it). */
  follow(w: FollowedWork): void {
    this.followed.set(w.key, { work: w, since: this.now() });
    this.arm();
  }

  private arm(): void {
    if (this.timer) return;
    this.timer = setInterval(() => this.tick(), this.opts.everyMs ?? 2000);
    this.timer.unref?.();
  }

  /** One followed item's answer: still going (null), gone (undefined, said nothing), a one-shot string line, or a progress object `{ say, done }`. */
  private settle(key: string, f: Followed, res: FollowPollResult): void {
    f.reading = false;
    if (this.followed.get(key) !== f || res === null) return;
    if (res === undefined) {
      this.followed.delete(key);
      if (!this.size) this.idle();
      return;
    }
    if (typeof res === 'string') {
      this.followed.delete(key);
      if (res) this.announce(res);
      if (!this.size) this.idle();
      return;
    }
    if (res.done) this.followed.delete(key);
    if (res.say) this.announce(res.say);
    if (!this.size) this.idle();
  }

  tick(): void {
    const now = this.now();
    for (const [id, j] of this.jobs) {
      const s = this.src.state(id);
      if (!s || now - j.since > (this.opts.maxMs ?? 30 * 60_000)) { this.jobs.delete(id); continue; }
      const active = ACTIVE.has(s.execution);
      if (active) { j.active = true; continue; }
      if (!j.active) {
        // never started on it: say nothing rather than guess; its notifications still show what happened
        if (now - j.since > (this.opts.startMs ?? 5 * 60_000)) this.jobs.delete(id);
        continue;
      }
      j.active = false;
      j.turns += 1;
      if (j.busyAtStart && j.turns < 2) continue;
      this.jobs.delete(id);
      const last = this.src.lastSaid(id);
      this.announce(s.error ? `${j.label} stopped with an error: ${safe(s.error, 160)}` : `${j.label} finished${last ? `: "${safe(last, 240)}"` : '.'}`);
    }
    for (const [key, f] of this.followed) {
      if (f.reading) continue;
      // a download can take hours; the call's own limits end it sooner, and stop() with it
      if (now - f.since > (this.opts.followMaxMs ?? 6 * 60 * 60_000)) { this.followed.delete(key); continue; }
      let line: ReturnType<FollowedWork['poll']>;
      try { line = f.work.poll(); } catch { line = undefined; }
      if (line instanceof Promise) { f.reading = true; void line.then((v) => this.settle(key, f, v), () => this.settle(key, f, undefined)); }
      else this.settle(key, f, line);
    }
    if (!this.size) this.idle();
  }

  /** Nothing left to watch or follow: the timer stops until the next watch or follow. */
  private idle(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  stop(): void {
    this.idle();
    this.jobs.clear();
    this.followed.clear();
  }

  private now(): number { return (this.opts.now ?? Date.now)(); }
}
