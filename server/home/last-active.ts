import fs from 'node:fs';
import path from 'node:path';
import { writeJsonAtomic } from '../store.js';

/**
 * When the owner was last here (upgrade plan 2.5, 2026-11-10), for Home's "Since you were last here". The page reports that
 * it was focused or used (POST /api/home/active, at most once a minute); the record keeps two times in the data folder:
 *  - lastActiveAt: the newest report;
 *  - since: where the digest starts. A report that comes AWAY_MS or more after the one before begins a new visit, and the
 *    digest then starts where the last visit ended. "Seen" moves it to now.
 * The record is written at most once a minute however often the page reports. It is presentation only: it marks nothing
 * in any provider and sends nothing.
 */

/** The record is written at most this often. */
export const ACTIVE_WRITE_MS = 60_000;
/** A gap this long between reports means the owner was away: the next report begins a new visit. */
export const AWAY_MS = 15 * 60_000;
/** With no record yet, the digest looks back this far. */
export const FIRST_LOOK_MS = 12 * 3_600_000;

interface ActiveFile {
  version: 1;
  lastActiveAt?: string;
  since?: string;
}

const iso = (s: unknown): string | undefined => (typeof s === 'string' && s.length <= 40 && !Number.isNaN(Date.parse(s)) ? new Date(Date.parse(s)).toISOString() : undefined);

export class LastActive {
  private readonly file: string;
  private rec: ActiveFile;
  private readonly now: () => number;

  constructor(dataDir: string, opts: { now?: () => number } = {}) {
    this.file = path.join(dataDir, 'home', 'last-active.json');
    this.now = opts.now ?? Date.now;
    this.rec = this.load();
  }

  private load(): ActiveFile {
    try {
      const v = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<ActiveFile>;
      if (v?.version !== 1) return { version: 1 };
      return { version: 1, ...(iso(v.lastActiveAt) ? { lastActiveAt: iso(v.lastActiveAt) } : {}), ...(iso(v.since) ? { since: iso(v.since) } : {}) };
    } catch {
      // missing or unreadable: no record, so the digest looks back FIRST_LOOK_MS
      return { version: 1 };
    }
  }

  private save(): void {
    try { writeJsonAtomic(this.file, this.rec); }
    catch (err) { console.error('[agentic-os] the last-active record could not be saved:', (err as Error).message); }
  }

  /** The page was focused or used. Answers whether the record was written (at most once a minute). */
  touch(): { wrote: boolean; lastActiveAt: string; since: string } {
    const now = this.now(), at = new Date(now).toISOString();
    const last = this.rec.lastActiveAt ? Date.parse(this.rec.lastActiveAt) : undefined;
    if (last !== undefined && now - last < ACTIVE_WRITE_MS && now >= last) return { wrote: false, lastActiveAt: this.rec.lastActiveAt!, since: this.since().at };
    if (last === undefined) this.rec.since ??= new Date(now - FIRST_LOOK_MS).toISOString();
    // back after a gap: the digest starts where the last visit ended
    else if (now - last >= AWAY_MS) this.rec.since = this.rec.lastActiveAt;
    this.rec.lastActiveAt = at;
    this.save();
    return { wrote: true, lastActiveAt: at, since: this.since().at };
  }

  /** "Seen": the digest starts from now. */
  seen(): { since: string } {
    const at = new Date(this.now()).toISOString();
    this.rec = { version: 1, lastActiveAt: at, since: at };
    this.save();
    return { since: at };
  }

  /** Where the digest starts, and why there: the record, or no record yet. Never later than now. */
  since(): { at: string; from: 'last-active' | 'first' } {
    const now = this.now();
    if (!this.rec.since) return { at: new Date(now - FIRST_LOOK_MS).toISOString(), from: 'first' };
    return { at: Date.parse(this.rec.since) > now ? new Date(now).toISOString() : this.rec.since, from: 'last-active' };
  }

  /** The record as it stands. */
  state(): { lastActiveAt?: string; since?: string } {
    return { ...(this.rec.lastActiveAt ? { lastActiveAt: this.rec.lastActiveAt } : {}), ...(this.rec.since ? { since: this.rec.since } : {}) };
  }
}
