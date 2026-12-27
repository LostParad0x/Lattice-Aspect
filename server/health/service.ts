import { redactSecrets } from '../agents/redact.js';
import { clipLine } from '../../shared/notifications.js';
import { HEALTH_LIMITS, HEALTH_STATES, emptyHealthCounts, worstHealth, type HealthCheckInfo, type HealthReport, type HealthRow, type HealthState } from '../../shared/health.js';

/**
 * Health in one place (upgrade plan 1.7, 2026-11-10; shared/health.ts): a small registry of checks and the one list they
 * make. Each check is read-only and bounded in time. It runs when the slow timer finds it due (every five minutes at the
 * most, some far less often), when the owner asks for it again, or when the service that holds its fact says the fact
 * changed (the pause, app.ts), never because a page asked for the list: reading the list returns what the checks last
 * found. One check runs at a time, whoever asked: the timer's and the owner's runs queue behind each other, the timer
 * skips a tick while its last one is still at work, and a check that is already waiting or running is not queued twice.
 *
 * A check that throws, or runs past its limit, is reported "unknown" with the reason, and one past its limit is not
 * started again until that run has ended. A row's words are redacted and cut to length here, whatever a check wrote.
 */

/** What a check reports: one row, or several when it looks at several things of a kind (`part` tells them apart). */
export interface HealthFinding { part?: string; title?: string; state: HealthState; off?: true; sentence: string; fix?: string }

export interface HealthCheck {
  id: string;
  title: string;
  /** How often the timer runs it; never more often than the timer ticks. */
  everyMs: number;
  /** A run past this is reported unknown. The check's own work has limits of its own; this is the last one. */
  timeoutMs?: number;
  run(): Promise<HealthFinding[]> | HealthFinding[];
}

export const HEALTH_TICK_MS = 5 * 60_000;
/** The first look after a start: late enough that the service is up and the news reader's own first read is done. */
const FIRST_AFTER_MS = 45_000;
const DEFAULT_TIMEOUT_MS = 20_000;

class PastLimit extends Error {}

function ranked(rows: HealthRow[]): HealthRow[] {
  return [...rows].sort((a, b) => HEALTH_STATES.indexOf(a.state) - HEALTH_STATES.indexOf(b.state));
}

export class HealthService {
  private readonly results = new Map<string, { rows: HealthRow[]; ranAt: string; ms: number }>();
  /** Every run goes through this chain, so one check runs at a time. */
  private chain: Promise<void> = Promise.resolve();
  private readonly waiting = new Map<string, Promise<void>>();
  /** Checks whose last run went past its limit and has not ended yet. */
  private readonly unfinished = new Set<string>();
  private running?: string;
  private ticking = false;
  private timer?: NodeJS.Timeout;
  private first?: NodeJS.Timeout;
  private stopped = false;
  private readonly now: () => number;
  /** How many checks have been started, and the most that ever ran at once, for tests. */
  started = 0;
  mostAtOnce = 0;
  private atOnce = 0;

  constructor(readonly checks: HealthCheck[], opts: { now?: () => number } = {}) {
    this.now = opts.now ?? Date.now;
    if (new Set(checks.map((c) => c.id)).size !== checks.length) throw new Error('Two health checks share an id.');
  }

  /** The list as the checks last left it. Runs nothing. */
  report(): HealthReport {
    const rows = ranked(this.checks.flatMap((c) => this.results.get(c.id)?.rows ?? []));
    const counts = emptyHealthCounts();
    for (const r of rows) counts[r.state]++;
    const checks: HealthCheckInfo[] = this.checks.map((c) => {
      const last = this.results.get(c.id);
      return { id: c.id, title: c.title, everyMs: c.everyMs, ...(last ? { ranAt: last.ranAt, ms: last.ms } : {}), ...(this.running === c.id || this.waiting.has(c.id) ? { running: true } : {}) };
    });
    return { checkedAt: new Date(this.now()).toISOString(), state: worstHealth(rows), counts, rows, checks, running: this.running !== undefined || this.waiting.size > 0 };
  }

  /** Runs one check again, or all of them, behind whatever is running, and answers with the list afterwards. */
  async run(id?: string): Promise<HealthReport> {
    const chosen = id === undefined ? this.checks : this.checks.filter((c) => c.id === id);
    if (!chosen.length) throw Object.assign(new Error('No health check has that id.'), { code: 'NOT_FOUND' });
    await Promise.all(chosen.map((c) => this.enqueue(c)));
    return this.report();
  }

  /** The timer's look: the checks that are due, one after another. A tick that finds the last one still at work does nothing. */
  async tick(): Promise<void> {
    if (this.ticking || this.stopped) return;
    this.ticking = true;
    try {
      const now = this.now();
      // half a tick of slack, so a check due every tick is not skipped by a timer that fired a moment early
      const due = this.checks.filter((c) => { const last = this.results.get(c.id); return !last || now - Date.parse(last.ranAt) >= c.everyMs - HEALTH_TICK_MS / 2; });
      for (const c of due) { if (this.stopped) break; await this.enqueue(c); }
    } finally { this.ticking = false; }
  }

  start(everyMs = HEALTH_TICK_MS, firstAfterMs = FIRST_AFTER_MS): void {
    if (this.timer) return;
    this.stopped = false;
    this.timer = setInterval(() => void this.tick(), everyMs);
    this.timer.unref?.();
    // the first look a little after start, so the service is up first
    this.first = setTimeout(() => void this.tick(), firstAfterMs);
    this.first.unref?.();
  }

  /** Stops the timer; a check still at work is left to end by itself and its result is dropped. */
  stop(): void {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    if (this.first) clearTimeout(this.first);
    this.timer = undefined;
    this.first = undefined;
  }

  private enqueue(check: HealthCheck): Promise<void> {
    const already = this.waiting.get(check.id);
    if (already) return already;
    const work = this.chain.then(() => this.exec(check)).finally(() => { if (this.waiting.get(check.id) === work) this.waiting.delete(check.id); });
    this.waiting.set(check.id, work);
    this.chain = work.catch(() => undefined);
    return work;
  }

  private async exec(check: HealthCheck): Promise<void> {
    if (this.stopped) return;
    const began = this.now(), limit = check.timeoutMs ?? DEFAULT_TIMEOUT_MS;
    let findings: HealthFinding[];
    if (this.unfinished.has(check.id)) findings = [{ state: 'unknown', sentence: `Its last run went past its ${Math.round(limit / 1000)} s limit and hasn’t ended yet, so it wasn’t started again.` }];
    else {
      this.running = check.id;
      this.started++;
      this.mostAtOnce = Math.max(this.mostAtOnce, ++this.atOnce);
      let timer: NodeJS.Timeout | undefined;
      const work = Promise.resolve().then(() => check.run());
      try {
        findings = await Promise.race([work, new Promise<never>((_, reject) => { timer = setTimeout(() => reject(new PastLimit()), limit); timer.unref?.(); })]);
        if (!Array.isArray(findings) || !findings.length) findings = [{ state: 'unknown', sentence: 'The check reported nothing.' }];
      } catch (error) {
        if (error instanceof PastLimit) {
          this.unfinished.add(check.id);
          void work.catch(() => undefined).finally(() => this.unfinished.delete(check.id));
          findings = [{ state: 'unknown', sentence: `This check didn’t finish within ${Math.round(limit / 1000)} s, so nothing is known.` }];
        } else findings = [{ state: 'unknown', sentence: `This check couldn’t run: ${String((error as Error)?.message ?? error).replace(/\.+$/, '')}.` }];
      } finally {
        clearTimeout(timer);
        this.atOnce--;
        this.running = undefined;
      }
    }
    if (this.stopped) return;
    const ranAt = new Date(this.now()).toISOString(), seen = new Set<string>();
    const rows: HealthRow[] = [];
    for (const f of findings.slice(0, HEALTH_LIMITS.rows)) {
      const id = f.part ? `${check.id}:${f.part}`.slice(0, 120) : check.id;
      if (seen.has(id)) continue;
      seen.add(id);
      const fix = f.fix ? clipLine(redactSecrets(f.fix), HEALTH_LIMITS.fix) : '';
      rows.push({ id, check: check.id, title: clipLine(redactSecrets(f.title ?? check.title), HEALTH_LIMITS.title), state: f.state, ...(f.off && f.state === 'ok' ? { off: true as const } : {}), sentence: clipLine(redactSecrets(f.sentence), HEALTH_LIMITS.sentence), ...(fix && f.state !== 'ok' ? { fix } : {}), ranAt });
    }
    this.results.set(check.id, { rows, ranAt, ms: Math.max(0, this.now() - began) });
  }
}
