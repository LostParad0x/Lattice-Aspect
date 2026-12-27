import fs from 'node:fs';
import { writeFileAtomic } from './state.js';

/**
 * Relayed bytes per grant over a sliding window, kept across restarts.
 *
 * Why sliding. A fixed window that resets at its boundary lets a grant spend its whole budget just before the turn and
 * its whole budget again just after it: twice the budget inside one window's length. Here each grant's bytes are kept
 * in slots of one twentieth of the window (three minutes of the default hour), and what it has used is the sum of the
 * slots that overlap the last window's length, the oldest of them counted in full although only part of it still
 * overlaps. Counting that slot in full is on purpose: the figure is never below the true use over the last window, so
 * no span of one window's length, wherever it falls, can carry more than the budget. The price is that a grant that
 * spent its budget waits up to one slot longer than strictly needed before bytes free up.
 *
 * Why on disk. Kept only in memory, a restart (a deploy, a crash) handed every grant a fresh budget. The book is
 * written to the state folder atomically every few seconds and on shutdown. A crash can lose at most the bytes moved
 * since the last write; to keep that in the service's favour, every slot read back is rounded up to the next whole
 * mebibyte. The book is bounded: grants whose slots have all run out are dropped, and past `maxEntries` the least
 * recently charged grants are dropped too.
 */
export const BUDGET_SLOTS = 20;

export interface BudgetBookOptions {
  file: string;
  windowMs: number;
  now?: () => number;
  maxEntries?: number;
}

/** `slots[i]` holds slot number `last - (SLOTS - i)`… `last`, oldest first: SLOTS + 1 slots cover the window. */
interface Entry { last: number; slots: number[] }
interface BudgetFile { v: 2; windowSeconds: number; slotsPerWindow: number; savedAt: number; grants: Record<string, { last: number; slots: number[] }> }

const ROUND = 1024 * 1024;
const roundUp = (n: number) => (n > 0 ? Math.ceil(n / ROUND) * ROUND : 0);
const WIDTH = BUDGET_SLOTS + 1;

export class BudgetBook {
  private readonly entries = new Map<string, Entry>();
  private readonly now: () => number;
  private readonly maxEntries: number;
  private readonly slotMs: number;
  private dirty = false;

  constructor(private readonly opts: BudgetBookOptions) {
    this.now = opts.now ?? Date.now;
    this.maxEntries = opts.maxEntries ?? 100_000;
    this.slotMs = opts.windowMs / BUDGET_SLOTS;
  }

  private slotNow() { return Math.floor(this.now() / this.slotMs); }

  /**
   * Moves an entry forward to the current slot, emptying the slots that fell out of the window. An entry dated after now
   * (the clock stepped backwards, third fix pass) is clamped to the current slot with its bytes kept: they still count,
   * and they age out over one window from now. Left in the future, no slot would move until real time caught up, and the
   * grant would stay charged for as long as the clock had jumped.
   */
  private advanced(e: Entry): Entry {
    const c = this.slotNow();
    const by = c - e.last;
    if (by < 0) { e.last = c; return e; }
    if (by === 0) return e;
    if (by >= WIDTH) e.slots.fill(0);
    else { e.slots.splice(0, by); for (let i = 0; i < by; i++) e.slots.push(0); }
    e.last = c;
    return e;
  }

  /** Bytes the grant used in the last window, never less than the truth (see above). */
  used(id: string): number {
    const e = this.entries.get(id);
    if (!e) return 0;
    return this.advanced(e).slots.reduce((a, b) => a + b, 0);
  }

  add(id: string, bytes: number): void {
    let e = this.entries.get(id);
    if (e) { this.advanced(e); this.entries.delete(id); } else e = { last: this.slotNow(), slots: new Array<number>(WIDTH).fill(0) };
    e.slots[WIDTH - 1]! += bytes;
    // a Map keeps insertion order: re-inserting on every charge keeps eviction least-recently-charged first
    this.entries.set(id, e);
    this.dirty = true;
    while (this.entries.size > this.maxEntries) this.entries.delete(this.entries.keys().next().value!);
  }

  /** Forgets grants that have nothing left in the window. */
  prune(): void {
    for (const [id, e] of this.entries) if (!this.advanced(e).slots.some((n) => n > 0)) { this.entries.delete(id); this.dirty = true; }
  }

  get size(): number { return this.entries.size; }

  /** Reads the book back. A missing file is an empty book; a file that cannot be read is reported and started afresh. */
  load(): { loaded: number; error?: string } {
    let raw: BudgetFile;
    try { raw = JSON.parse(fs.readFileSync(this.opts.file, 'utf8')) as BudgetFile; }
    catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { loaded: 0 };
      return { loaded: 0, error: (error as Error).message };
    }
    if (!raw || raw.v !== 2 || typeof raw.grants !== 'object' || !raw.grants) return { loaded: 0, error: 'not a budget file of this version' };
    const sameShape = raw.windowSeconds * 1000 === this.opts.windowMs && raw.slotsPerWindow === BUDGET_SLOTS;
    let loaded = 0;
    for (const [id, v] of Object.entries(raw.grants)) {
      if (loaded >= this.maxEntries) break;
      if (!v || !Number.isSafeInteger(v.last) || !Array.isArray(v.slots) || v.slots.length !== WIDTH || !v.slots.every((n) => typeof n === 'number' && Number.isFinite(n) && n >= 0)) continue;
      let e: Entry;
      // a slot number after now (the file was written by a clock ahead of this one) is read as now
      if (sameShape) e = this.advanced({ last: Math.min(v.last, this.slotNow()), slots: v.slots.map(roundUp) });
      else {
        // the window changed between runs: what was used cannot be split into the new slots, so all of it counts as
        // used now (the service's side of the doubt), and it ages out over one new window
        const oldSlotMs = (raw.windowSeconds * 1000) / raw.slotsPerWindow;
        const gone = Number.isFinite(oldSlotMs) && oldSlotMs > 0 ? Math.max(0, Math.floor(this.now() / oldSlotMs) - v.last) : 0;
        const total = v.slots.slice(Math.min(gone, WIDTH)).reduce((a, b) => a + b, 0);
        e = { last: this.slotNow(), slots: new Array<number>(WIDTH).fill(0) };
        e.slots[WIDTH - 1] = roundUp(total);
      }
      if (!e.slots.some((n) => n > 0)) continue;
      this.entries.set(id, e);
      loaded++;
    }
    return { loaded };
  }

  /** Writes the book when something changed since the last write (or always, with `force`). */
  save(force = false): void {
    if (!this.dirty && !force) return;
    this.prune();
    const grants: BudgetFile['grants'] = {};
    for (const [id, e] of this.entries) grants[id] = { last: e.last, slots: e.slots.map((n) => Math.ceil(n)) };
    const body: BudgetFile = { v: 2, windowSeconds: this.opts.windowMs / 1000, slotsPerWindow: BUDGET_SLOTS, savedAt: this.now(), grants };
    writeFileAtomic(this.opts.file, JSON.stringify(body));
    this.dirty = false;
  }
}
