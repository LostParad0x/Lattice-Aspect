import fs from 'node:fs';
import path from 'node:path';
import { writeDurable } from '../orchestration/store.js';
import { coded } from '../lib/http.js';
import { emptyCounts, type PauseChange, type PauseForceResult, type PauseGate, type PauseLevel, type PauseObserved, type PauseSetLevel, type PauseStatus, type PauseWork, type PauseWorkKind } from '../../shared/pause.js';

/**
 * Pause everything (upgrade plan 1.2, 2026-11-10; shared/pause.ts says what the four levels are).
 *
 * Until now nothing stopped the app's work as a whole: each agent had to be stopped by hand. This is the one state
 * every dispatch point reads before it starts or hands out anything (`holding()`), and the one answer to "is this
 * running" (`status()`), which the control in the top bar, the status bar and the tray all read. It adds no second
 * scheduler: turns keep their slots (orchestration/fair-slots.ts), managed turns their custody
 * (agents/managed/custody.ts) and their owned processes (owned-process.ts). The services stay the owners of their
 * work; each one tells this control what it runs and what it keeps waiting, and is asked through its own existing way
 * to stop a piece (`PauseSource`). Nothing here starts, sends or ends anything by itself.
 *
 * What it keeps (data/pause/state.json, written whole with fsync): the level, when the pause began and who set it, and
 * the record of every change of level with what was running at that moment. The level survives a restart: a service
 * that was paused when it closed opens paused and says so. A state file that cannot be read opens holding new work,
 * the safe direction, and says that too.
 */

/** A piece of work as its own service reports it. */
export interface SourceWork {
  id: string;
  kind: PauseWorkKind;
  title: string;
  startedBy: string;
  since?: string;
  /** running: in flight. held: kept waiting, by its own queue or by the pause. */
  phase: 'running' | 'held';
  detail?: string;
  /** Running only: it hands work out and does none itself (a Team Run), so a drain does not wait for it. */
  dispatcher?: boolean;
  /** Running only: it can be asked to stop the cooperative way its service already has. */
  cooperative?: boolean;
  /** Running only: a stop was already asked of it, by anyone. */
  stopping?: boolean;
  /** Running only: its work has ended and it is only being closed, so there is nothing to ask of it. */
  ending?: boolean;
  /** Running only: what a forced end would end, or why it would end nothing. */
  force?: { ok: boolean; ends?: string; why?: string };
}

/** A service's side of the pause: what it runs and holds, and its own ways to stop one piece. */
export interface PauseSource {
  /** Short and stable: it prefixes its work's ids. */
  name: string;
  work(): SourceWork[];
  /** Ask one running piece to stop the cooperative way. Resolves with what was done, in a few words. */
  cancel?(id: string, by: string): Promise<string | void> | string | void;
  /** End one running piece by force: called only for a piece whose own `force.ok` named what ends, after the owner confirmed it. */
  force?(id: string, by: string): Promise<{ ended: boolean; why?: string }>;
  /** How a piece that is no longer listed ended, while the service still knows. */
  outcome?(id: string): string | undefined;
  /** Dispatch is open again: hand out what waited. */
  resume?(): void;
}

export interface PauseOptions {
  now?: () => number;
  /** Off unless set: the 1 s look while paused (the real service). Tests call tick() themselves. */
  timers?: boolean;
  /** How long a piece that was asked to stop is given before a forced end is offered for it (10 s: the managed runtimes' own grace). */
  forceGraceMs?: number;
  /** Heavy jobs on this PC (the lease folder's hold marker, lease-hold.ts). Absent: they are not held from here. */
  leases?: { set(info: { level: PauseLevel; by: string; since: string }): Promise<{ running: number; waiting: number } | void>; clear(): Promise<void> };
  /** The sessions Agentic OS only observes, as its last list read them. */
  observed?: () => { at: number; sessions: PauseObserved[] };
  /** Told of every change of level after it is saved (the app's activity log). It can never affect the change. */
  onChange?: (change: PauseChange) => void;
}

const FILE_VERSION = 1;
const LOG_MAX = 100;
const SNAPSHOT_MAX = 40;
const GONE_MAX = 100;
const OBSERVED_MAX = 40;
const LEVELS: readonly PauseLevel[] = ['off', 'hold', 'drain', 'cancel', 'force'];
const WORDS: Record<Exclude<PauseLevel, 'off'>, string> = { hold: 'holding new work', drain: 'draining', cancel: 'cancelling', force: 'forced' };
/** A cancel that could not be asked is tried again this often while the piece still runs. */
const RETRY_ASK_MS = 5000;
/** The lease folder's hold marker is refreshed this often while the pause holds (its heartbeat). */
const LEASE_BEAT_MS = 5000;

interface StateFile { version: typeof FILE_VERSION; level: PauseLevel; since?: string; by?: string; log: PauseChange[] }
interface Seen { view: PauseWork; counts: boolean }
interface Asked { at: number; note?: string; failed?: string }

const clip = (text: string, max: number) => (text.length > max ? `${text.slice(0, max - 1)}…` : text);

export class PauseControl implements PauseGate {
  private readonly file: string;
  private level: PauseLevel = 'off';
  /** When this pause began, and who set the level it has now. */
  private since?: string;
  private by?: string;
  private restored = false;
  private log: PauseChange[] = [];
  private notSaved?: string;
  /** Work a route runs itself and reports here while it runs (track()): listed, with no stop of its own. */
  private readonly jobs = new Map<string, SourceWork>();
  private jobSeq = 0;
  private readonly ownJobs: PauseSource = { name: 'job', work: () => [...this.jobs.values()], outcome: () => 'finished' };
  private sources: PauseSource[] = [this.ownJobs];
  /** This pause's memory: work seen in flight, what has ended since, and what was asked to stop. Cleared on release. */
  private readonly seen = new Map<string, Seen>();
  private readonly gone = new Map<string, PauseWork>();
  private readonly asked = new Map<string, Asked>();
  private lastEnded?: { at: string; title: string };
  private unread: string[] = [];
  private leaseState?: PauseStatus['leases'];
  private leaseBeatAt = 0;
  private leaseQueue: Promise<void> = Promise.resolve();
  private timer?: NodeJS.Timeout;
  private asking?: Promise<string>;
  private waiters: Array<() => void> = [];
  private holdText?: { text: string; at: number };
  private readonly now: () => number;

  constructor(dataDir: string, private readonly opts: PauseOptions = {}) {
    this.file = path.join(dataDir, 'pause', 'state.json');
    this.now = opts.now ?? Date.now;
    this.load();
    if (this.level !== 'off') { this.restored = true; void this.holdLeases(); }
  }

  private iso(ms = this.now()): string { return new Date(ms).toISOString(); }

  // ---------------------------------------------------------------- the saved state

  private load(): void {
    const read = (file: string): StateFile | undefined => {
      const v = JSON.parse(fs.readFileSync(file, 'utf8')) as Partial<StateFile>;
      if (v?.version !== FILE_VERSION || !LEVELS.includes(v.level as PauseLevel)) throw new Error('not a pause state this build knows');
      return { version: FILE_VERSION, level: v.level as PauseLevel, ...(typeof v.since === 'string' ? { since: v.since } : {}), ...(typeof v.by === 'string' ? { by: v.by.slice(0, 200) } : {}), log: Array.isArray(v.log) ? v.log.filter((c) => c && typeof c.at === 'string' && typeof c.by === 'string' && LEVELS.includes(c.from) && LEVELS.includes(c.to) && Array.isArray(c.running) && !!c.counts && typeof c.counts === 'object').slice(-LOG_MAX) : [] };
    };
    if (!fs.existsSync(this.file)) return;
    let state: StateFile | undefined;
    try { state = read(this.file); } catch { state = undefined; }
    if (!state) {
      // A pause must never be lost silently, so a state that cannot be read opens holding new work. The copy the last
      // good write left beside it is one change older: its record of changes is kept, and its level is not trusted.
      try { this.log = read(`${this.file}.bak`)?.log ?? []; } catch { this.log = []; }
      this.level = 'hold'; this.since = this.iso(); this.by = 'Lattice Aspect (the saved pause state could not be read, so it opened holding new work)';
      return;
    }
    this.level = state.level; this.log = state.log;
    if (state.level !== 'off') { this.since = state.since ?? this.iso(); this.by = state.by ?? 'an earlier start of Lattice Aspect'; }
  }

  private save(): void {
    const state: StateFile = { version: FILE_VERSION, level: this.level, ...(this.since ? { since: this.since } : {}), ...(this.by ? { by: this.by } : {}), log: this.log };
    try { writeDurable(this.file, JSON.stringify(state)); this.notSaved = undefined; }
    catch (error) { this.notSaved = `The pause level could not be saved (${(error as Error).message}). It applies now; a restart would not remember it.`; }
  }

  // ---------------------------------------------------------------- the gate every dispatch point reads

  /** Why new work is held now, in one sentence, or undefined while dispatch is open. */
  holding(): string | undefined {
    if (this.level === 'off') return undefined;
    const now = this.now();
    if (!this.holdText || now - this.holdText.at > 60_000) {
      const at = new Date(this.since ?? now), today = new Date(now).toDateString() === at.toDateString();
      const when = today ? at.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' }) : at.toLocaleString([], { month: 'short', day: 'numeric', hour: '2-digit', minute: '2-digit' });
      this.holdText = { at: now, text: `Lattice Aspect is paused (${WORDS[this.level]}) since ${when}, by ${this.by ?? 'its owner'}: nothing new starts until the pause is released.` };
    }
    return this.holdText.text;
  }

  /** Resolves once dispatch is open; at once when it already is. */
  whenOpen(): Promise<void> {
    return this.level === 'off' ? Promise.resolve() : new Promise((resolve) => { this.waiters.push(resolve); });
  }

  get current(): PauseLevel { return this.level; }

  /**
   * The level with when it was set and by whom, and nothing else. Unlike status() it looks at no service: status()
   * keeps this pause's account of what was in flight and has ended, so a reader that is not the pause's own (the health
   * list, upgrade plan 1.7) must not take that look for it.
   */
  get standing(): Pick<PauseStatus, 'level' | 'since' | 'by'> {
    return { level: this.level, ...(this.level !== 'off' && this.since ? { since: this.since } : {}), ...(this.level !== 'off' && this.by ? { by: this.by } : {}) };
  }

  /** The services' sides, once they all exist (createContext). */
  attach(sources: PauseSource[]): void { this.sources = [...sources, this.ownJobs]; }

  /**
   * Work a route runs itself, with no service of its own to report it (a code map build): listed as running until the
   * returned function is called. The caller asks holding() first, as every dispatch point does; this only makes the work
   * visible. It has no cooperative stop and no forced end here: it ends by itself, within its own time limit.
   */
  track(info: { title: string; startedBy: string; detail?: string }): () => void {
    const id = `j${(this.jobSeq += 1)}`;
    this.jobs.set(id, { id, kind: 'job', title: info.title, startedBy: info.startedBy, since: this.iso(), phase: 'running', ...(info.detail ? { detail: info.detail } : {}), force: { ok: false, why: 'Lattice Aspect can’t stop it. It ends when its time limit runs out' } });
    return () => { this.jobs.delete(id); };
  }

  // ---------------------------------------------------------------- the one answer to "is this running"

  private collect(): Array<{ source: PauseSource; item: SourceWork; id: string }> {
    const out: Array<{ source: PauseSource; item: SourceWork; id: string }> = [], unread: string[] = [];
    for (const source of this.sources) {
      try { for (const item of source.work()) out.push({ source, item, id: `${source.name}:${item.id}` }); }
      catch (error) { unread.push(`${source.name}: ${clip((error as Error).message ?? 'unreadable', 200)}`); }
    }
    this.unread = unread;
    return out;
  }

  /** What a forced end may be offered for now: its service says it owns what would end, and the piece has had its time
   * to stop by itself (or has no cooperative stop at all). */
  private forceView(item: SourceWork, id: string, now: number): PauseWork['force'] {
    if (!item.force) return undefined;
    if (!item.force.ok) return { ok: false, ...(item.force.why ? { why: item.force.why } : {}) };
    if (item.cooperative) {
      const asked = this.asked.get(id);
      if (!asked || asked.failed) return { ok: false, why: 'it has not been asked to stop yet' };
      const grace = this.opts.forceGraceMs ?? 10_000, left = asked.at + grace - now;
      if (left > 0) return { ok: false, why: `it was asked to stop ${Math.max(1, Math.round((now - asked.at) / 1000))} s ago and is given ${Math.round(grace / 1000)} s to stop by itself` };
    }
    return { ok: true, ...(item.force.ends ? { ends: item.force.ends } : {}) };
  }

  private view(item: SourceWork, id: string, now: number): PauseWork {
    const paused = this.level !== 'off', acting = this.level === 'cancel' || this.level === 'force';
    const base = { id, kind: item.kind, title: clip(item.title, 160), startedBy: clip(item.startedBy, 200), ...(item.since ? { since: item.since } : {}) };
    if (item.phase === 'held') return { ...base, state: 'held', detail: item.detail ?? (paused ? 'Held by the pause; it goes out when the pause is released.' : 'Waiting its turn.') };
    if (item.dispatcher) return paused ? { ...base, state: 'held', detail: 'It hands out nothing while the pause holds, and carries on when the pause is released.' } : { ...base, state: 'running', ...(item.detail ? { detail: item.detail } : {}) };
    // a stop someone else asked of it (the Stop button, an Orchestrator) counts from when it was first seen here
    if (paused && item.stopping && !this.asked.has(id)) this.asked.set(id, { at: now, note: 'a stop was already asked of it' });
    const asked = this.asked.get(id), force = acting ? this.forceView(item, id, now) : undefined;
    const extra = force ? { force } : {};
    if (item.stopping || (asked && !asked.failed)) return { ...base, state: 'cancelling', detail: `Asked to stop at ${new Date(asked?.at ?? now).toLocaleTimeString()}${asked?.note ? ` (${asked.note})` : ''}; not stopped yet.`, ...extra };
    if (acting) return { ...base, state: 'running', detail: asked?.failed ? `It could not be asked to stop: ${asked.failed}` : item.ending ? item.detail ?? 'It has ended and is being closed.' : item.cooperative ? 'It will be asked to stop.' : `It has no cooperative stop.${item.detail ? ` ${item.detail}` : ''}`, ...extra };
    return { ...base, state: this.level === 'drain' ? 'draining' : 'running', ...(item.detail ? { detail: item.detail } : {}) };
  }

  /** Looks at every service once: the list as it is now, and (while paused) what has ended since the pause began. */
  private look(): PauseWork[] {
    const now = this.now(), found = this.collect();
    const work = found.map(({ item, id }) => this.view(item, id, now));
    if (this.level === 'off') return work;
    const live = new Set<string>();
    found.forEach(({ item, id }, i) => {
      if (item.phase !== 'running') return;
      live.add(id);
      this.seen.set(id, { view: work[i]!, counts: !item.dispatcher });
    });
    for (const [id, was] of this.seen) {
      if (live.has(id)) continue;
      this.seen.delete(id);
      const source = this.sources.find((s) => id.startsWith(`${s.name}:`));
      let outcome: string | undefined;
      try { outcome = source?.outcome?.(id.slice((source?.name.length ?? 0) + 1)); } catch { outcome = undefined; }
      const { force: _force, ...rest } = was.view;
      const at = this.iso(now);
      this.gone.set(id, { ...rest, state: 'stopped', endedAt: at, ...(outcome ? { outcome } : {}), detail: outcome ? `It ${outcome}.` : 'It is no longer running.' });
      if (was.counts) this.lastEnded = { at, title: was.view.title };
      this.asked.delete(id);
    }
    for (const id of [...this.gone.keys()].slice(0, Math.max(0, this.gone.size - GONE_MAX))) this.gone.delete(id);
    // a piece that came back under the same id (a turn that was only between two states) is not also listed as stopped
    for (const id of live) this.gone.delete(id);
    return [...work, ...this.gone.values()];
  }

  status(): PauseStatus {
    const work = this.look(), counts = emptyCounts();
    for (const w of work) counts[w.state]++;
    const inFlight = [...this.seen.values()].some((s) => s.counts);
    const seenObserved = this.observed();
    return {
      level: this.level,
      ...(this.level !== 'off' ? { since: this.since, by: this.by, holding: this.holding() } : {}),
      ...(this.level !== 'off' && this.restored ? { restored: true } : {}),
      work, counts,
      ...(this.level !== 'off' && !inFlight ? { drained: { at: this.lastEnded?.at ?? this.since ?? this.iso(), ...(this.lastEnded ? { last: this.lastEnded.title } : {}) } } : {}),
      observed: seenObserved,
      ...(this.leaseState ? { leases: this.leaseState } : {}),
      ...(this.notSaved ? { notSaved: this.notSaved } : {}),
      ...(this.unread.length ? { unread: [...this.unread] } : {}),
      log: this.log.slice(-20),
      checkedAt: this.iso(),
    };
  }

  private observed(): PauseStatus['observed'] {
    let read: { at: number; sessions: PauseObserved[] } | undefined;
    try { read = this.opts.observed?.(); } catch { read = undefined; }
    if (!read) return { sessions: [], more: 0 };
    return { ...(read.at ? { asOf: this.iso(read.at) } : {}), sessions: read.sessions.slice(0, OBSERVED_MAX), more: Math.max(0, read.sessions.length - OBSERVED_MAX) };
  }

  // ---------------------------------------------------------------- changing the level

  private record(from: PauseLevel, by: string, before: PauseStatus, note?: string): PauseChange {
    const listed = before.work.filter((w) => w.state !== 'stopped');
    const change: PauseChange = {
      at: this.iso(), by, from, to: this.level, counts: before.counts,
      running: listed.slice(0, SNAPSHOT_MAX).map(({ kind, title, state, startedBy }) => ({ kind, title, state, startedBy })),
      ...(listed.length > SNAPSHOT_MAX ? { more: listed.length - SNAPSHOT_MAX } : {}),
      ...(note ? { note: clip(note, 1200) } : {}),
    };
    this.log = [...this.log, change].slice(-LOG_MAX);
    this.save();
    try { this.opts.onChange?.(change); } catch { /* a listener never affects the change */ }
    return change;
  }

  /**
   * Set the level: off (release), hold, drain or cancel. Force has its own request (force()). The same level again
   * changes nothing, except cancel, which asks again whatever has not been asked.
   */
  async setLevel(level: PauseSetLevel, by: string): Promise<PauseStatus> {
    if (!(['off', 'hold', 'drain', 'cancel'] as string[]).includes(level)) throw coded('The pause level is off, hold, drain or cancel. Force is asked for separately, with what it ends.', 'BAD_REQUEST');
    const from = this.level;
    if (level === from && level !== 'cancel') return this.status();
    const before = this.status();
    const who = clip(by.trim() || 'the owner', 200);
    this.holdText = undefined;
    if (level === 'off') {
      const held = before.counts.held;
      this.level = 'off'; this.since = undefined; this.by = undefined; this.restored = false;
      this.seen.clear(); this.gone.clear(); this.asked.clear(); this.lastEnded = undefined;
      this.record(from, who, before, `Released. ${held ? `${held} held piece${held === 1 ? '' : 's'} of work may go out now.` : 'Nothing was held.'} Nothing cancelled starts again unless you start it.`);
      this.stopTimer();
      void this.releaseLeases();
      // dispatch is open before anyone is told, so what they hand out now is admitted
      for (const source of this.sources) { try { source.resume?.(); } catch { /* that service hands out at its own next look */ } }
      for (const waiter of this.waiters.splice(0)) waiter();
      return this.status();
    }
    if (from === 'off') { this.since = this.iso(); this.seen.clear(); this.gone.clear(); this.asked.clear(); this.lastEnded = undefined; }
    this.level = level; this.by = who; this.restored = false;
    // saved before anything is asked to stop: a crash from here on opens paused
    this.save();
    // what is in flight at this moment is this pause's to account for, however soon it ends once it is asked to stop
    this.look();
    // the change is on record before anything is asked; what the asking did is added to it when it is known
    const change = this.record(from, who, before);
    if (level === 'cancel') { change.note = clip(await this.askAll(who), 1200); this.save(); }
    // another change of level came while this one was asking (a release from another window, say): that change stands
    if (this.current !== level) return this.status();
    this.startTimer();
    void this.holdLeases();
    return this.status();
  }

  /** The cancel pass: every running piece that has a cooperative stop and has not been asked is asked, once. One pass
   * at a time: a second request while one runs joins it. */
  private askAll(by: string): Promise<string> {
    return this.asking ??= this.askPass(by).finally(() => { this.asking = undefined; });
  }

  private async askPass(by: string): Promise<string> {
    const now = this.now(), askedNow: string[] = [], none: string[] = [], failed: string[] = [];
    for (const { source, item, id } of this.collect()) {
      if (item.phase !== 'running') continue;
      const prior = this.asked.get(id);
      if (item.stopping || item.ending || (prior && (!prior.failed || now - prior.at < RETRY_ASK_MS))) continue;
      if (!item.cooperative || !source.cancel) { if (!prior) none.push(item.title); continue; }
      try {
        const done = await source.cancel(item.id, by);
        this.asked.set(id, { at: this.now(), ...(typeof done === 'string' && done ? { note: clip(done, 160) } : {}) });
        askedNow.push(item.title);
      } catch (error) {
        this.asked.set(id, { at: this.now(), failed: clip((error as Error).message ?? 'refused', 300) });
        failed.push(`${item.title} (${clip((error as Error).message ?? 'refused', 120)})`);
      }
    }
    const list = (names: string[]) => `${names.slice(0, 8).join('; ')}${names.length > 8 ? ` and ${names.length - 8} more` : ''}`;
    return [askedNow.length ? `Asked to stop: ${list(askedNow)}.` : 'Nothing in flight could be asked to stop.', none.length ? `No cooperative stop: ${list(none)}.` : '', failed.length ? `Could not be asked: ${list(failed)}.` : ''].filter(Boolean).join(' ');
  }

  /**
   * The force level. `confirm` names exactly the pieces the owner saw listed and agreed to end; nothing else is ended,
   * whatever is running. Each is checked again now: it must still be in flight, its service must say it owns what would
   * end, and it must have had its time to stop (or have no cooperative stop). A session Agentic OS only observes is not
   * work of its own and is always refused.
   */
  async force(confirm: string[], by: string): Promise<PauseForceResult> {
    if (this.level !== 'cancel' && this.level !== 'force') throw coded('Force ends only what was asked to stop and did not. Set the pause to Cancel first.', 'CONFLICT');
    const ids = [...new Set(confirm)];
    if (!ids.length) throw coded('Name what to end: the confirmation lists it.', 'BAD_REQUEST');
    const before = this.status(), from = this.level, who = clip(by.trim() || 'the owner', 200);
    const ended: PauseForceResult['ended'] = [], refused: PauseForceResult['refused'] = [];
    for (const id of ids) {
      const piece = before.work.find((w) => w.id === id);
      const source = this.sources.find((s) => id.startsWith(`${s.name}:`));
      if (!piece) {
        const watched = before.observed.sessions.find((s) => s.key === id);
        refused.push({ id, title: watched?.title ?? id, why: watched ? 'Lattice Aspect did not start it, so it is not ours to stop' : 'it is not running any more, or is not work Lattice Aspect runs' });
        continue;
      }
      if (piece.state === 'stopped') { refused.push({ id, title: piece.title, why: 'it has already stopped' }); continue; }
      if (!piece.force?.ok || !source?.force) { refused.push({ id, title: piece.title, why: piece.force?.why ?? 'a forced end does not apply to it' }); continue; }
      // released while an earlier piece was being ended: the rest of the confirmation no longer applies
      if (this.current === 'off') { refused.push({ id, title: piece.title, why: 'the pause was released before it was ended' }); continue; }
      try {
        const done = await source.force(id.slice(source.name.length + 1), who);
        if (done.ended) ended.push({ id, title: piece.title, ends: piece.force.ends ?? 'its own process' });
        else refused.push({ id, title: piece.title, why: done.why ?? 'it was not ended' });
      } catch (error) { refused.push({ id, title: piece.title, why: clip((error as Error).message ?? 'it was not ended', 300) }); }
    }
    // the level says "forced" only once something was ended, and never over a release that came meanwhile; an attempt
    // that ended nothing is recorded all the same
    const paused = this.current !== 'off';
    if (ended.length && paused) { this.level = 'force'; this.by = who; this.restored = false; this.holdText = undefined; }
    this.record(from, who, before, [ended.length ? `Ended by force: ${ended.map((e) => `${e.title} (${e.ends})`).join('; ')}.` : 'A forced end was asked for and nothing was ended.', refused.length ? `Refused: ${refused.map((r) => `${r.title} (${r.why})`).join('; ')}.` : ''].filter(Boolean).join(' '));
    if (paused) { this.startTimer(); if (ended.length) void this.holdLeases(); }
    return { ended, refused, status: this.status() };
  }

  // ---------------------------------------------------------------- while paused

  /** One look while paused: what ended since the last one (the drain), anything new in flight at the cancel level, and
   * the heavy-job hold's heartbeat. */
  tick(): void {
    if (this.level === 'off') return;
    this.look();
    if (this.level === 'cancel' || this.level === 'force') void this.askAll(this.by ?? 'the owner').catch(() => undefined);
    if (this.opts.leases && this.now() - this.leaseBeatAt >= LEASE_BEAT_MS) void this.holdLeases();
  }

  private startTimer(): void {
    if (!this.opts.timers || this.timer) return;
    this.timer = setInterval(() => this.tick(), 1000);
    this.timer.unref?.();
  }

  private stopTimer(): void {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
  }

  /** The real service calls this once everything is attached: a pause that was restored keeps its look going. */
  start(): void {
    if (this.level !== 'off') this.startTimer();
  }

  /** The service is stopping. The level stays as it is on disk; the heavy-job hold goes with the process that held it. */
  async stop(): Promise<void> {
    this.stopTimer();
    if (this.level !== 'off') await this.releaseLeases(true);
  }

  /** The hold on heavy jobs is written and removed one step at a time, in the order asked: a release that comes while
   * the hold is still being written removes it afterwards, and never the other way round. */
  private holdLeases(): Promise<void> {
    const leases = this.opts.leases;
    if (!leases || this.level === 'off') return Promise.resolve();
    this.leaseBeatAt = this.now();
    return (this.leaseQueue = this.leaseQueue.then(async () => {
      // released while this waited its turn: nothing is written
      if (this.current === 'off') return;
      try { const jobs = await leases.set({ level: this.current, by: this.by ?? 'the owner', since: this.since ?? this.iso() }); this.leaseState = { held: true, ...(jobs ? { running: jobs.running, waiting: jobs.waiting } : {}) }; }
      catch (error) { this.leaseState = { held: false, reason: clip((error as Error).message ?? 'the lease folder could not be written', 300) }; }
    }));
  }

  private releaseLeases(stopping = false): Promise<void> {
    const leases = this.opts.leases;
    if (!leases) return Promise.resolve();
    return (this.leaseQueue = this.leaseQueue.then(async () => {
      try { await leases.clear(); if (!stopping) this.leaseState = undefined; }
      catch (error) { if (!stopping) this.leaseState = { held: false, reason: clip((error as Error).message ?? 'the hold could not be removed', 300) }; }
    }));
  }
}
