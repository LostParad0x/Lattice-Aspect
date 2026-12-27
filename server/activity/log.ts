import { createHash, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { ActivityEvent, ActivityProvider } from '../../shared/activity.js';
import { writeDurable, type DurableWriter } from '../orchestration/store.js';
import { nowIso } from '../lib/ids.js';

/**
 * Live Activity's own files in the data folder (data/activity/), beside the workspace and never inside it:
 *  - state.json (schema 1): where each transcript was read up to, when Agentic OS was observing (so a closed app shows
 *    as a gap, not as quiet), and the retention watermark. Written crash-safely, at most every few seconds.
 *  - events.jsonl: normalized events, one per line, the newest revision appended when one changes. Loading keeps the
 *    newest revision of each and drops anything past retention; compaction rewrites it when it grows.
 * Order on every save: the event log is flushed to disk first, then the cursors. A crash can therefore only lose cursor
 * progress, which re-reads records whose stable ids are already known (nothing is duplicated), never the other way
 * round. Transcripts and file contents are never copied here: events hold paths, short summaries and offsets.
 */

export const ACTIVITY_SCHEMA = 1;
/**
 * The event log is compacted once it is past this size and twice what its last compaction left (or many lines were
 * appended since). The second condition matters: a full window of live events can itself be larger than this, and the
 * log must not then be rewritten on every tick (Stage D measured that: 14,000 events, a ~9 MB rewrite every 4 s).
 */
const LOG_COMPACT_BYTES = 8 * 1024 * 1024;
/** On start, only the end of a larger log is read (it is compacted right after). */
const LOG_READ_BYTES = 32 * 1024 * 1024;

export interface SourceCursor {
  file: string;
  provider: ActivityProvider;
  sessionId: string;
  subagent?: string;
  /** The next byte to read: always a line boundary. */
  offset: number;
  size: number;
  /** The file's identity when last read (NTFS file index, creation time): a different one means it was replaced. */
  ino?: number;
  birth?: number;
  /** A hash of the file's first `headLen` bytes: appending never changes it, rewriting usually does. */
  head?: string;
  headLen?: number;
  firstObservedAt: string;
  /** Observation began part way through the file, at this byte (earlier records were not read). */
  partialFrom?: number;
  /** The time of the first record read after starting part way. */
  partialAt?: string;
  lastReadAt?: string;
  lastGrowthAt?: string;
  state: 'reading' | 'partial' | 'unavailable';
  detail?: string;
  /** Records too large to read that were stepped over. */
  skipped?: number;
}

export interface ActivityRun {
  startedAt: string;
  lastTickAt: string;
}

export interface ActivityState {
  schemaVersion: number;
  cursors: Record<string, SourceCursor>;
  /** The last runs of the collector: the time between one's last tick and the next one's start was not observed. */
  runs: ActivityRun[];
  /** Nothing recorded before this is ingested again. */
  prunedBefore?: string;
  updatedAt: string;
}

const digest = (text: string) => createHash('sha256').update(text).digest('hex');
const empty = (): ActivityState => ({ schemaVersion: ACTIVITY_SCHEMA, cursors: {}, runs: [], updatedAt: nowIso() });

export class ActivityLog {
  readonly dir: string;
  readonly stateFile: string;
  readonly eventsFile: string;
  state: ActivityState;
  /** Written by a newer build, or unreadable twice over: nothing is written (collection still runs, in memory). */
  readOnly = false;
  readOnlyReason?: string;
  readonly recovery: string[] = [];
  /** Lines appended since the last compaction, and the log's size. */
  appendedLines = 0;
  /** The log's size right after its last compaction (or when it was loaded). */
  compactedBytes = 0;
  private readonly compactBytes: number;
  /** Only the last successful write in this process. New event bytes require another flush even if no cursor moved. */
  private savedState?: string;

  constructor(
    dataDir: string,
    private readonly writer: DurableWriter = writeDurable,
    opts: { compactBytes?: number } = {},
  ) {
    this.compactBytes = opts.compactBytes ?? LOG_COMPACT_BYTES;
    this.dir = path.join(dataDir, 'activity');
    this.stateFile = path.join(this.dir, 'state.json');
    this.eventsFile = path.join(this.dir, 'events.jsonl');
    this.state = this.loadState();
  }

  private parse(file: string): { value?: any; error?: 'missing' | 'unreadable' } {
    try {
      return { value: JSON.parse(fs.readFileSync(file, 'utf8')) };
    } catch (err) {
      return { error: (err as NodeJS.ErrnoException).code === 'ENOENT' ? 'missing' : 'unreadable' };
    }
  }

  private setAside(file: string): void {
    try {
      fs.renameSync(file, `${file}.unreadable-${Date.now()}`);
    } catch {
      // left in place; it is replaced only by a rename of a good file
    }
  }

  /** The last quiet tick changes timestamps only. Tie this optional note to the
   * exact durable JSON, including cursor order. It can never move an offset or
   * replace the durable state or its backup. A missing note leaves the last
   * checkpoint's observation time, just like an interrupted shutdown. */
  private saveObservation(saved: string): boolean {
    const baseline = JSON.parse(saved) as ActivityState;
    const run = baseline.runs.at(-1), at = this.state.runs.at(-1)?.lastTickAt;
    if (!run || !at || at <= run.lastTickAt) return false;
    run.lastTickAt = at;
    const cursors: number[] = [];
    Object.keys(baseline.cursors).forEach((key, i) => {
      if (this.state.cursors[key]?.lastReadAt === at) {
        baseline.cursors[key]!.lastReadAt = at;
        cursors.push(i);
      }
    });
    if (JSON.stringify(baseline) !== JSON.stringify(this.state)) return false;
    const file = path.join(this.dir, 'last-observation.json');
    const tmp = file + '.' + randomUUID();
    try {
      fs.writeFileSync(tmp, JSON.stringify({ base: digest(saved), at, cursors }), { flag: 'wx' });
      fs.renameSync(tmp, file);
      return true;
    } catch {
      try { fs.unlinkSync(tmp); } catch { /* no temporary file */ }
      return false; // fall back to the normal durable write
    }
  }

  private applyObservation(raw: ActivityState): void {
    try {
      const file = path.join(this.dir, 'last-observation.json');
      const info = fs.lstatSync(file);
      if (!info.isFile() || info.size > 16_384) return;
      const { base, at, cursors } = JSON.parse(fs.readFileSync(file, 'utf8'));
      const run = raw.runs.at(-1);
      if (!run || base !== digest(JSON.stringify(raw)) || typeof at !== 'string' || new Date(at).toISOString() !== at
          || at <= run.lastTickAt || Date.parse(at) > Date.now() || !Array.isArray(cursors)) return;
      const entries = Object.values(raw.cursors);
      if (!cursors.every(i => Number.isInteger(i) && i >= 0 && i < entries.length && entries[i])) return;
      run.lastTickAt = at;
      for (const i of cursors) entries[i]!.lastReadAt = at;
    } catch { /* no matching complete note */ }
  }

  private loadState(): ActivityState {
    if (!fs.existsSync(this.stateFile) && !fs.existsSync(`${this.stateFile}.bak`)) return empty();
    let got = this.parse(this.stateFile);
    if (!got.value || typeof got.value !== 'object') {
      const bak = this.parse(`${this.stateFile}.bak`);
      if (got.error === 'unreadable') this.setAside(this.stateFile);
      if (bak.value && typeof bak.value === 'object') {
        this.recovery.push('activity/state.json couldn’t be read, so the copy from before its last save was used.');
        got = bak;
      } else {
        this.recovery.push('activity/state.json could not be read and was set aside (renamed, not deleted). Transcripts are read again from their last part.');
        return empty();
      }
    }
    const raw = got.value;
    const v = typeof raw.schemaVersion === 'number' ? raw.schemaVersion : 0;
    if (v > ACTIVITY_SCHEMA) {
      this.readOnly = true;
      this.readOnlyReason = `Live Activity's files were written by a newer Lattice Aspect (schema ${v}; this build reads ${ACTIVITY_SCHEMA}). They are left untouched; activity is observed but not saved until that build runs again.`;
      this.recovery.push(this.readOnlyReason);
      return empty();
    }
    this.applyObservation(raw);
    return {
      schemaVersion: ACTIVITY_SCHEMA,
      cursors: raw.cursors && typeof raw.cursors === 'object' ? raw.cursors : {},
      runs: Array.isArray(raw.runs) ? raw.runs.filter((r: any) => typeof r?.startedAt === 'string' && typeof r?.lastTickAt === 'string').slice(-20) : [],
      ...(typeof raw.prunedBefore === 'string' ? { prunedBefore: raw.prunedBefore } : {}),
      updatedAt: typeof raw.updatedAt === 'string' ? raw.updatedAt : nowIso(),
    };
  }

  /** The saved events, newest revision of each, none recorded before `horizonMs` (retention: pruned history stays pruned). */
  loadEvents(horizonMs: number): Map<string, ActivityEvent> {
    const out = new Map<string, ActivityEvent>();
    let st: fs.Stats;
    try {
      st = fs.statSync(this.eventsFile);
    } catch {
      return out;
    }
    // the size it was loaded at, as its comment says: otherwise the first check after every start compared a log over
    // the compaction size with 0 and rewrote and flushed all of it (2026-11-20)
    this.compactedBytes = st.size;
    const start = Math.max(0, st.size - LOG_READ_BYTES);
    let text = '';
    try {
      const fd = fs.openSync(this.eventsFile, 'r');
      try {
        const buf = Buffer.alloc(st.size - start);
        fs.readSync(fd, buf, 0, buf.length, start);
        text = buf.toString('utf8');
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      this.recovery.push('activity/events.jsonl couldn’t be read, so activity is read from the conversations again.');
      return out;
    }
    if (start > 0) text = text.slice(text.indexOf('\n') + 1);
    let bad = 0;
    for (const line of text.split('\n')) {
      if (!line.startsWith('{')) continue;
      let e: ActivityEvent;
      try {
        e = JSON.parse(line);
      } catch {
        bad++; // a torn last line after a crash
        continue;
      }
      if (typeof e?.id !== 'string' || typeof e.at !== 'string') continue;
      const t = Date.parse(e.endedAt && e.endedAt > e.at ? e.endedAt : e.at);
      if (!Number.isFinite(t) || t < horizonMs) continue;
      const prev = out.get(e.id);
      if (!prev || (e.rev ?? 0) >= (prev.rev ?? 0)) out.set(e.id, e);
    }
    if (bad) this.recovery.push(`${bad} unreadable line${bad === 1 ? '' : 's'} in activity/events.jsonl were skipped.`);
    this.appendedLines = text.length ? text.split('\n').length : 0;
    return out;
  }

  append(events: ActivityEvent[]): void {
    if (this.readOnly || !events.length) return;
    fs.mkdirSync(this.dir, { recursive: true });
    this.savedState = undefined;
    fs.appendFileSync(this.eventsFile, events.map((e) => JSON.stringify(e)).join('\n') + '\n', 'utf8');
    this.appendedLines += events.length;
  }

  logBytes(): number {
    try {
      return fs.statSync(this.eventsFile).size;
    } catch {
      return 0;
    }
  }

  needsCompaction(live: number): boolean {
    if (this.readOnly) return false;
    if (this.appendedLines > live * 2 + 2000) return true;
    const bytes = this.logBytes();
    return bytes > this.compactBytes && bytes > this.compactedBytes * 2;
  }

  /** Rewrite the log with only the live events (temp file, then rename): crash-safe like every other write. */
  compact(events: Iterable<ActivityEvent>): void {
    if (this.readOnly) return;
    const lines: string[] = [];
    for (const e of events) lines.push(JSON.stringify(e));
    const tmp = `${this.eventsFile}.tmp-${process.pid}`;
    fs.mkdirSync(this.dir, { recursive: true });
    const text = lines.length ? `${lines.join('\n')}\n` : '';
    const fd = fs.openSync(tmp, 'w');
    try {
      fs.writeFileSync(fd, text, 'utf8');
      fs.fsyncSync(fd);
    } finally {
      fs.closeSync(fd);
    }
    this.savedState = undefined;
    fs.renameSync(tmp, this.eventsFile);
    this.appendedLines = lines.length;
    this.compactedBytes = Buffer.byteLength(text, 'utf8');
  }

  /** Flush the event log to disk, then save the cursors and runs (see the order above). */
  saveState(final = false): void {
    if (this.readOnly) return;
    // Quit often follows a tick that already flushed this exact state. Rewriting
    // it would also replace the previous good backup with a duplicate.
    if (this.savedState && fs.existsSync(this.stateFile)) {
      if (JSON.stringify(this.state) === this.savedState) return;
      if (final && this.saveObservation(this.savedState)) return;
    }
    this.savedState = undefined;
    try {
      const fd = fs.openSync(this.eventsFile, 'r+');
      try {
        fs.fsyncSync(fd);
      } finally {
        fs.closeSync(fd);
      }
    } catch {
      // no log yet
    }
    this.state.updatedAt = nowIso();
    const text = JSON.stringify(this.state);
    this.writer(this.stateFile, text);
    this.savedState = text;
  }
}
