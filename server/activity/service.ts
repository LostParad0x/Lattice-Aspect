import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type { AgentProvider, AgentSummary } from '../../shared/types.js';
import {
  ACTIVITY_ID_RE,
  ACTIVITY_PROVIDERS,
  activityReach,
  countEvent,
  emptyCounts,
  lineStat,
  matchesKinds,
  opLabel,
  targetLabel,
  type ActivityEvent,
  type ActivityEvidence,
  type ActivityFeed,
  type ActivityProvider,
  type ActivitySessionView,
  type CardActivity,
  type ObservationGap,
  type ProjectActivitySummary,
  type SessionCoverage,
  type UnattributedChange,
} from '../../shared/activity.js';
import { inProject } from '../../shared/canvas.js';
import { MAX_RETENTION_HOURS, type AppConfig } from '../config.js';
import type { Store } from '../store.js';
import type { AgentService } from '../agents/service.js';
import { USER_THREADS } from '../agents/service.js';
import type { GraphStore } from '../graph/graph-store.js';
import type { ProviderRegistry } from '../providers/index.js';
import type { DurableWriter } from '../orchestration/store.js';
import type { TurnRecord } from '../agents/runner.js';
import { factsFor, findTranscript, lineEndAfter, listClaudeFiles, listCodexFiles, readLines, readWindowBefore, SESSION_ID_RE, summarizeToolInput, type AgentDirs } from '../agents/transcripts.js';
import { redactSecrets } from '../agents/redact.js';
import { ActivityLog, type SourceCursor } from './log.js';
import { mergeEvent, parseClaude, parseCodex, parseCodexDaemon, parseManaged, patchFiles, SessionState, type Observation, type ParseContext } from './normalize.js';
import { managedOnly } from '../../shared/crew-runtimes.js';
import { runtimeLabel } from '../../shared/identity.js';
import { canonicalPath, pathKey, projectRoots, type ProjectRoots } from './paths.js';
import { MapProjector } from './map.js';
import { WorkingTreeObserver } from './git.js';

/**
 * Live Activity (docs/LIVE-ACTIVITY.md): one collector for every surface. It reads the providers' own transcripts as they
 * grow (a cursor per file, never a whole file), folds what their records say into events with stable ids, adds the
 * structured events of turns Agentic OS itself runs, and answers Command, Projects, the Canvas and the conversation from
 * the same events. It never starts, resumes, forks or messages a session, never writes a provider's files, and never
 * reads a credential: observation is all it does. Activity collection runs inside the existing service, on a light timer
 * that stops with it; there is no separate process or Windows service.
 */

export interface ActivityOptions {
  dirs?: AgentDirs;
  enabled?: boolean;
  /** Start the background timer (the running service). Tests drive collect() themselves. */
  background?: boolean;
  retentionHours?: number;
  writer?: DurableWriter;
  /** The clock (tests move it). */
  clock?: () => number;
  firstWindowBytes?: number;
  budgetBytes?: number;
}

export interface FeedQuery {
  projectId?: string;
  /** provider:sessionId: one agent's activity. */
  session?: string;
  /** A map namespace: adds the map projection, and (for the vault map) the vault's own activity. */
  ns?: string;
  windowMin?: number;
  kinds?: string[];
  limit?: number;
}

/** A live record from a turn Agentic OS runs: a Claude stream-json line, a Codex daemon notification, or (upgrade plan 3.3)
 * a tool event of a runtime with no transcript Agentic OS reads, as its adapter sends it. */
export type LiveRecord = TurnRecord;

interface Source {
  key: string;
  file: string;
  provider: AgentProvider;
  sessionId: string;
  sessionKey: string;
  subagent?: string;
  cwd?: string;
  cursor: SourceCursor & { align?: boolean };
  st: SessionState;
  /** Where a read found no complete line to the file's end, and the file's size then (memory only): the same bytes are
   * not read again until the size changes (2026-11-20). */
  noLine?: { offset: number; size: number };
}

const TICK_MS = 4000;
const MIN_COLLECT_MS = 1500;
const FILES_EVERY_MS = 15_000;
const FIRST_WINDOW = 2 * 1024 * 1024;
const PER_FILE = 4 * 1024 * 1024;
const BUDGET = 8 * 1024 * 1024;
const MAX_LINE = 32 * 1024 * 1024;
const MAX_EVENTS = 20_000;
const MAX_SOURCES = 240;
const STATE_SAVE_MS = 10_000;
const GAP_MIN_MS = 90_000;
const SNAPSHOT_MS = 6000;
const CARD_WINDOW_MIN = 60;
const PROJECT_WINDOW_MIN = 24 * 60;

function fault(message: string, code: string): Error {
  return Object.assign(new Error(message), { code });
}

function safeReaddir(dir: string): string[] {
  try {
    return fs.readdirSync(dir);
  } catch {
    return [];
  }
}

/** The record that starts exactly at `offset` in a transcript (bounded), or undefined. */
function recordAt(file: string, offset: number | undefined): any {
  if (offset === undefined) return undefined;
  try {
    const size = fs.statSync(file).size;
    if (offset < 0 || offset >= size) return undefined;
    const r = readLines(file, offset, Math.min(size, offset + 8 * 1024 * 1024));
    const line = r.lines[0];
    if (!line || line.offset !== offset || !line.text.startsWith('{')) return undefined;
    return JSON.parse(line.text);
  } catch {
    return undefined;
  }
}

const HEAD_BYTES = 256;

/** A hash of a file's first `len` bytes (its identity as far as appending is concerned). */
function headHash(file: string, len: number): string | undefined {
  try {
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.alloc(len);
      const n = fs.readSync(fd, buf, 0, len, 0);
      return crypto.createHash('sha1').update(buf.subarray(0, n)).digest('hex').slice(0, 16);
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return undefined;
  }
}

const cap = (s: string, max: number) => {
  const t = redactSecrets(s);
  return t.length > max ? { text: `${t.slice(0, max)}…`, truncated: true } : { text: t, truncated: false };
};

const capLines = (lines: string[], maxLines = 300, maxChars = 40_000) => {
  const shown = lines.slice(0, maxLines);
  const c = cap(shown.join('\n'), maxChars);
  return { text: c.text, truncated: c.truncated || lines.length > maxLines };
};

/** Claude's structuredPatch hunks as unified diff text. */
function hunksText(hunks: unknown): string[] {
  if (!Array.isArray(hunks)) return [];
  const out: string[] = [];
  for (const h of hunks.slice(0, 60)) {
    if (!h || typeof h !== 'object') continue;
    out.push(`@@ -${h.oldStart ?? '?'},${h.oldLines ?? '?'} +${h.newStart ?? '?'},${h.newLines ?? '?'} @@`);
    if (Array.isArray(h.lines)) for (const l of h.lines.slice(0, 400)) if (typeof l === 'string') out.push(l);
  }
  return out;
}

/** The section of a Codex patch that touches one file. */
function patchSection(patch: string, target: string | undefined): string[] {
  const lines = patch.split('\n');
  if (!target) return lines;
  const want = target.replace(/\\/g, '/').toLowerCase();
  const out: string[] = [];
  let on = false;
  for (const l of lines) {
    const m = /^\*\*\* (Add|Update|Delete) File: (.+?)\s*$/.exec(l);
    if (m) on = want.endsWith(m[2]!.replace(/\\/g, '/').toLowerCase().replace(/^\.\//, ''));
    else if (/^\*\*\* End Patch/.test(l)) on = false;
    if (on) out.push(l);
  }
  return out.length ? out : lines;
}

export class ActivityService {
  readonly log: ActivityLog;
  readonly git = new WorkingTreeObserver();
  readonly maps: MapProjector;
  readonly enabled: boolean;
  readonly disabledReason?: string;
  readonly retentionHours: number;
  private readonly dirs: AgentDirs;
  private readonly clock: () => number;
  private readonly firstWindow: number;
  private readonly budget: number;
  private readonly events: Map<string, ActivityEvent>;
  /** session|callId → event ids, for results whose call was read in an earlier run. */
  private readonly byCall = new Map<string, string[]>();
  private readonly sources = new Map<string, Source>();
  private readonly liveStates = new Map<string, SessionState>();
  /** Which runtime a managed session's events came from (local-strata, local-hermes, grok...), for what its coverage says. */
  private readonly runtimes = new Map<string, string>();
  private readonly lastState = new Map<string, { state: string; source: string }>();
  private claudeLive: { ok: boolean; error?: string } = { ok: true };
  private pending: ActivityEvent[] = [];
  private fileList?: { at: number; items: Array<{ provider: AgentProvider; sessionId: string; file: string; subagent?: string; mtimeMs: number; cwd?: string }> };
  private rootsCache?: { sig: string; roots: ProjectRoots };
  private timer?: NodeJS.Timeout;
  private busy = false;
  private lastCollectAt = 0;
  private lastStateSave = 0;
  private lastPrune = 0;
  private stopped = false;
  private readonly runStart: number;
  private readonly run: { startedAt: string; lastTickAt: string };
  private snapshot?: { at: number; promise: Promise<{ agents: AgentSummary[]; claudeLive: { ok: boolean; error?: string } }> };

  constructor(
    private readonly ctx: { config: AppConfig; store: Store; agents: AgentService; graphs: GraphStore; providers: ProviderRegistry },
    opts: ActivityOptions = {},
  ) {
    this.dirs = opts.dirs ?? ctx.agents.agentDirs;
    this.clock = opts.clock ?? (() => Date.now());
    this.firstWindow = opts.firstWindowBytes ?? FIRST_WINDOW;
    this.budget = opts.budgetBytes ?? BUDGET;
    this.retentionHours = Math.max(1, Math.min(MAX_RETENTION_HOURS, opts.retentionHours ?? ctx.config.activity?.retentionHours ?? 24));
    this.enabled = opts.enabled ?? ctx.config.activity?.enabled ?? true;
    if (!this.enabled) this.disabledReason = 'Live Activity is turned off ("activity": { "enabled": false } in data/config.json, or AGENTIC_OS_ACTIVITY=off).';
    this.log = new ActivityLog(ctx.config.dataDir, opts.writer);
    this.maps = new MapProjector(ctx.graphs, () => ctx.config.vaultPath);
    this.runStart = this.clock();
    this.run = { startedAt: new Date(this.runStart).toISOString(), lastTickAt: new Date(this.runStart).toISOString() };
    this.events = this.enabled ? this.log.loadEvents(this.horizon()) : new Map();
    for (const e of this.events.values()) this.index(e);
    if (this.enabled) {
      this.log.state.runs = [...this.log.state.runs, this.run].slice(-20);
      // structured events from turns Agentic OS runs, and live states the agents list already reads
      ctx.providers.onActivity = (r) => this.observeLive(r);
      ctx.agents.onList = (agents, live) => this.observeStates(agents, live);
      if (opts.background) this.start();
    }
  }

  private now(): string {
    return new Date(this.clock()).toISOString();
  }

  private horizon(): number {
    const h = this.clock() - this.retentionHours * 3600_000;
    const pruned = this.log.state.prunedBefore ? Date.parse(this.log.state.prunedBefore) : 0;
    return Math.max(h, Number.isFinite(pruned) ? pruned : 0);
  }

  private index(e: ActivityEvent): void {
    if (!e.callId) return;
    const k = `${e.sessionKey}|${e.callId}`;
    const ids = this.byCall.get(k) ?? [];
    if (!ids.includes(e.id)) this.byCall.set(k, [...ids, e.id]);
  }

  // ------------------------------------------------------------------ lifecycle

  start(): void {
    if (!this.enabled || this.timer || this.stopped) return;
    this.timer = setInterval(() => void this.collect().catch(() => undefined), TICK_MS);
    this.timer.unref?.();
    const first = setTimeout(() => void this.collect().catch(() => undefined), 300);
    first.unref?.();
  }

  /** Stop the timer and save where every transcript was read up to (reads are synchronous, so none is in progress). */
  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    if (this.enabled) this.flush(true);
  }

  // ------------------------------------------------------------------ collection

  /**
   * Read what the transcripts gained since the last look. Throttled; safe to call from any request. A read is bounded
   * (a few megabytes per cycle across all transcripts) and synchronous, so two can never interleave.
   */
  collect(opts: { force?: boolean } = {}): Promise<void> {
    if (!this.enabled || this.stopped || this.busy) return Promise.resolve();
    if (!opts.force && this.clock() - this.lastCollectAt < MIN_COLLECT_MS) return Promise.resolve();
    this.busy = true;
    try {
      this.collectOnce(!!opts.force);
    } finally {
      this.busy = false;
      this.lastCollectAt = this.clock();
    }
    return Promise.resolve();
  }

  private roots(): ProjectRoots {
    const projects = this.ctx.store.state.projects;
    const sig = `${projects.map((p) => `${p.id}|${p.rootPath ?? ''}|${p.archived ? 1 : 0}`).join(';')}#${this.ctx.config.vaultPath ?? ''}`;
    if (this.rootsCache?.sig !== sig) this.rootsCache = { sig, roots: projectRoots(projects, this.ctx.config.vaultPath) };
    return this.rootsCache.roots;
  }

  /** Transcripts written within retention, newest first: Claude sessions with their sub-agents, and Codex threads the Agents view lists. */
  private sourceFiles(fresh = false): NonNullable<ActivityService['fileList']>['items'] {
    const now = this.clock();
    if (!fresh && this.fileList && now - this.fileList.at < FILES_EVERY_MS) return this.fileList.items;
    const horizon = this.horizon();
    const items: NonNullable<ActivityService['fileList']>['items'] = [];
    for (const f of listClaudeFiles(this.dirs)) {
      if (f.mtimeMs < horizon) continue;
      items.push({ provider: 'claude', sessionId: f.sessionId, file: f.file, mtimeMs: f.mtimeMs });
      const subDir = path.join(path.dirname(f.file), f.sessionId, 'subagents');
      for (const name of safeReaddir(subDir)) {
        const m = /^agent-([A-Za-z0-9_-]{4,80})\.jsonl$/.exec(name);
        if (!m) continue;
        let st: fs.Stats;
        try {
          st = fs.statSync(path.join(subDir, name));
        } catch {
          continue;
        }
        if (st.isFile() && st.mtimeMs >= horizon) items.push({ provider: 'claude', sessionId: f.sessionId, file: path.join(subDir, name), subagent: m[1]!, mtimeMs: st.mtimeMs });
      }
    }
    for (const f of listCodexFiles(this.dirs, 400)) {
      if (f.mtimeMs < horizon) continue;
      const facts = factsFor(f);
      if (facts.meta.threadSource && !USER_THREADS.has(facts.meta.threadSource)) continue;
      items.push({ provider: 'codex', sessionId: f.sessionId, file: f.file, mtimeMs: f.mtimeMs, ...(facts.meta.cwd ? { cwd: facts.meta.cwd } : {}) });
    }
    items.sort((a, b) => b.mtimeMs - a.mtimeMs);
    this.fileList = { at: now, items: items.slice(0, MAX_SOURCES) };
    return this.fileList.items;
  }

  private openSource(f: NonNullable<ActivityService['fileList']>['items'][number]): Source {
    const key = pathKey(f.file);
    const sessionId = f.sessionId.toLowerCase();
    const sessionKey = this.ctx.agents.managed?.find(f.provider, sessionId)?.key ?? `${f.provider}:${sessionId}`;
    const saved = this.log.state.cursors[key];
    let cursor: Source['cursor'];
    if (saved && saved.file && saved.sessionId === sessionId && saved.provider === f.provider) cursor = { ...saved };
    else {
      let size = 0;
      try {
        size = fs.statSync(f.file).size;
      } catch {
        size = 0;
      }
      const offset = size > this.firstWindow ? size - this.firstWindow : 0;
      cursor = { file: f.file, provider: f.provider, sessionId, ...(f.subagent ? { subagent: f.subagent } : {}), offset, size: 0, firstObservedAt: this.now(), state: offset ? 'partial' : 'reading', ...(offset ? { partialFrom: offset, align: true } : {}) };
    }
    const st = new SessionState();
    // calls read in an earlier run that are still open: their results can arrive now
    for (const e of this.events.values()) {
      if (e.sessionKey !== sessionKey || !e.callId || (e.status !== 'requested' && e.status !== 'running')) continue;
      const ids = this.byCall.get(`${sessionKey}|${e.callId}`) ?? [e.id];
      st.remember(e.callId, { ids, category: e.category, operation: e.operation, at: e.at, ...(e.source.offset !== undefined ? { offset: e.source.offset } : {}), ...(e.source.eventId ? { eventId: e.source.eventId } : {}), target: e.target, ...(e.turnId ? { turnId: e.turnId } : {}) });
    }
    const src: Source = { key, file: f.file, provider: f.provider, sessionId, sessionKey, ...(f.subagent ? { subagent: f.subagent } : {}), ...(f.cwd ? { cwd: f.cwd } : {}), cursor, st };
    this.sources.set(key, src);
    if (this.sources.size > MAX_SOURCES * 2) {
      const live = new Set(this.sourceFiles().map((x) => pathKey(x.file)));
      for (const k of this.sources.keys()) if (!live.has(k)) this.sources.delete(k);
    }
    return src;
  }

  private collectOnce(fresh: boolean): void {
    const nowMs = this.clock();
    const now = this.now();
    this.run.lastTickAt = now;
    const roots = this.roots();
    let budget = this.budget;
    const files = this.sourceFiles(fresh);
    for (const f of files) {
      if (budget <= 0) break;
      const src = this.sources.get(pathKey(f.file)) ?? this.openSource(f);
      try {
        budget -= this.readSource(src, Math.min(PER_FILE, budget), roots, now);
      } catch {
        src.cursor.state = 'unavailable';
        src.cursor.detail = 'The transcript could not be read just now.';
      }
    }
    // a transcript that left the listing because it is gone is unavailable, not quiet
    const listed = new Set(files.map((f) => pathKey(f.file)));
    for (const s of this.sources.values()) {
      if (listed.has(s.key) || s.cursor.state === 'unavailable' || fs.existsSync(s.file)) continue;
      s.cursor.state = 'unavailable';
      s.cursor.detail = 'The transcript is no longer there (moved or deleted).';
    }
    if (nowMs - this.lastPrune > 60_000) this.prune();
    this.flush(false);
  }

  /** Read one transcript from its cursor: complete lines only; a replaced or shortened file is read again from its end. */
  private readSource(src: Source, want: number, roots: ProjectRoots, now: string): number {
    const c = src.cursor;
    let st: fs.Stats;
    try {
      st = fs.statSync(src.file);
    } catch {
      c.state = 'unavailable';
      c.detail = 'The transcript cannot be read now (moved, deleted or locked).';
      return 0;
    }
    let replaced = (!!c.ino && !!st.ino && st.ino !== c.ino) || (!!c.birth && !!st.birthtimeMs && Math.abs(st.birthtimeMs - c.birth) > 2000) || st.size < c.offset;
    // a rewrite that kept the same file and grew it is caught by its first bytes
    if (!replaced && st.size !== c.size && c.head && c.headLen && st.size >= c.headLen && headHash(src.file, c.headLen) !== c.head) replaced = true;
    if (replaced) {
      c.offset = st.size > this.firstWindow ? st.size - this.firstWindow : 0;
      c.align = c.offset > 0;
      if (c.offset) c.partialFrom = c.offset;
      else delete c.partialFrom;
      delete c.partialAt;
      c.state = c.offset ? 'partial' : 'reading';
      c.detail = 'The conversation was replaced or shortened, so its last part was read again. Steps already shown weren’t repeated.';
      src.st = new SessionState();
      delete src.noLine;
    } else if (c.state === 'unavailable') {
      c.state = c.partialFrom !== undefined ? 'partial' : 'reading';
      delete c.detail;
    }
    if (st.ino) c.ino = st.ino;
    if (st.birthtimeMs) c.birth = st.birthtimeMs;
    if (replaced || !c.head || ((c.headLen ?? 0) < HEAD_BYTES && st.size > (c.headLen ?? 0))) {
      c.headLen = Math.min(HEAD_BYTES, st.size);
      c.head = c.headLen ? headHash(src.file, c.headLen) : undefined;
    }
    c.lastReadAt = now;
    if (st.size <= c.offset) {
      c.size = st.size;
      return 0;
    }
    // An incomplete last record already read to the file's end: those bytes are not read again until the file changes. A
    // record of 4 to 32 MiB used to be read whole on every tick, and its read spent the tick's budget, so the transcripts
    // after it were not read at all while it stayed incomplete (2026-11-20).
    if (src.noLine && src.noLine.offset === c.offset && src.noLine.size === st.size) return 0;
    delete src.noLine;
    const start = c.offset;
    const read = (end: number) => (c.align ? readWindowBefore(src.file, end, end - start) : readLines(src.file, start, end));
    const noLine = () => { src.noLine = { offset: start, size: st.size }; };
    let win = read(Math.min(st.size, start + Math.max(64 * 1024, want)));
    if (!win.lines.length) {
      // nothing complete yet: a record still being written, or one longer than this read
      const bigEnd = Math.min(st.size, start + MAX_LINE);
      if (bigEnd <= start + want && bigEnd === st.size) { noLine(); return 0; }
      win = read(bigEnd);
      if (!win.lines.length) {
        if (bigEnd === st.size) { noLine(); return bigEnd - start; }
        const nl = lineEndAfter(src.file, bigEnd, st.size);
        if (nl < 0) { noLine(); return bigEnd - start; }
        c.offset = nl + 1;
        c.align = false;
        c.skipped = (c.skipped ?? 0) + 1;
        return MAX_LINE;
      }
    }
    c.align = false;
    const ctx: ParseContext = { provider: src.provider, sessionId: src.sessionId, sessionKey: src.sessionKey, roots, source: 'transcript', ...(src.subagent ? { subagent: src.subagent } : {}), ...(src.cwd ? { cwd: src.cwd } : {}), now };
    for (const line of win.lines) {
      if (!line.text.startsWith('{')) continue;
      let rec: any;
      try {
        rec = JSON.parse(line.text);
      } catch {
        continue;
      }
      if (c.partialFrom !== undefined && !c.partialAt && typeof rec.timestamp === 'string') c.partialAt = rec.timestamp;
      this.ingest(src.provider === 'claude' ? parseClaude(rec, line.offset, ctx, src.st) : parseCodex(rec, line.offset, ctx, src.st), now);
    }
    c.offset = win.end;
    c.size = st.size;
    c.lastGrowthAt = now;
    return win.end - start;
  }

  /** Fold observations into events. Nothing older than retention is taken in, so pruned history stays pruned. */
  private ingest(obs: Observation[], now: string): void {
    const horizon = this.horizon();
    for (const o of obs) {
      const t = o.at ?? o.endedAt;
      if (t && Date.parse(t) < horizon) continue;
      const prev = this.events.get(o.id);
      const late = !prev && !!o.at && Date.parse(o.at) < this.runStart - 60_000;
      const next = mergeEvent(prev, o, now, { late });
      if (!next) continue;
      this.events.set(next.id, next);
      this.index(next);
      this.pending.push(next);
    }
    if (this.events.size > MAX_EVENTS) {
      const oldest = [...this.events.values()].sort((a, b) => a.at.localeCompare(b.at)).slice(0, this.events.size - Math.floor(MAX_EVENTS * 0.9));
      for (const e of oldest) this.events.delete(e.id);
    }
  }

  private prune(): void {
    this.lastPrune = this.clock();
    const horizon = this.clock() - this.retentionHours * 3600_000;
    let dropped = 0;
    for (const e of this.events.values()) {
      const t = Date.parse(e.endedAt && e.endedAt > e.at ? e.endedAt : e.at);
      if (t < horizon) {
        this.events.delete(e.id);
        dropped++;
      }
    }
    this.log.state.prunedBefore = new Date(horizon).toISOString();
    if (dropped) for (const [k, ids] of this.byCall) if (!ids.some((id) => this.events.has(id))) this.byCall.delete(k);
  }

  private flush(force: boolean): void {
    if (this.log.readOnly) {
      this.pending = [];
      return;
    }
    try {
      if (this.pending.length) {
        this.log.append(this.pending);
        this.pending = [];
      }
      if (this.log.needsCompaction(this.events.size)) this.log.compact(this.events.values());
      if (force || this.clock() - this.lastStateSave > STATE_SAVE_MS) {
        const cursors: Record<string, SourceCursor> = {};
        for (const s of this.sources.values()) {
          const { align: _align, ...c } = s.cursor;
          cursors[s.key] = c;
        }
        // keep cursors of files not read this run (a quiet session keeps its place)
        for (const [k, c] of Object.entries(this.log.state.cursors)) if (!cursors[k] && Date.parse(c.lastReadAt ?? c.firstObservedAt) > this.horizon()) cursors[k] = c;
        this.log.state.cursors = cursors;
        this.log.saveState(force);
        this.lastStateSave = this.clock();
      }
    } catch {
      // a failed save leaves the cursors where they were: the next run re-reads, and stable ids keep it from repeating
    }
  }

  // ------------------------------------------------------------------ live inputs

  /** A record from a turn Agentic OS runs (Claude stream-json, Codex daemon): merged by the same ids as the transcript. */
  observeLive(r: LiveRecord): void {
    if (!this.enabled || this.stopped || !r.sessionId || !SESSION_ID_RE.test(r.sessionId)) return;
    if (r.kind === 'managed') { this.observeManaged(r); return; }
    const sessionId = r.sessionId.toLowerCase();
    const sessionKey = this.ctx.agents.managed?.find(r.provider, sessionId)?.key ?? `${r.provider}:${sessionId}`;
    const st = this.liveStates.get(sessionKey) ?? new SessionState();
    if (!this.liveStates.has(sessionKey)) {
      if (this.liveStates.size > 64) this.liveStates.delete(this.liveStates.keys().next().value!);
      this.liveStates.set(sessionKey, st);
    }
    const now = this.now();
    const ctx: ParseContext = { provider: r.provider, sessionId, sessionKey, roots: this.roots(), source: r.kind, ...(r.cwd ? { cwd: r.cwd } : {}), now };
    try {
      const obs = r.provider === 'claude' ? parseClaude(r.record, undefined, ctx, st) : parseCodexDaemon(r.method ?? '', r.params, ctx, st);
      this.ingest(obs, now);
    } catch {
      // a malformed live record is skipped; the transcript still has it
    }
  }

  /**
   * A tool event of a runtime that writes no transcript Agentic OS reads (Gemini, Grok, Local; upgrade plan 3.3), as
   * its adapter sent it to the conversation: keyed by the managed session's own key, so the conversation, the Canvas card and
   * the Live Activity panel name the same agent. Only a runtime this build knows is read, and only what its event carries.
   */
  private observeManaged(r: LiveRecord): void {
    if (!managedOnly(r.provider) || !ACTIVITY_PROVIDERS.includes(r.provider as ActivityProvider)) return;
    const sessionId = r.sessionId!.toLowerCase(), sessionKey = r.sessionKey && r.sessionKey.toLowerCase() === `${r.provider}:${sessionId}` ? r.sessionKey.toLowerCase() : `${r.provider}:${sessionId}`;
    const runtime = r.runtime ?? r.provider;
    this.runtimes.set(sessionKey, runtime);
    if (this.runtimes.size > 2000) this.runtimes.delete(this.runtimes.keys().next().value!);
    const st = this.liveStates.get(sessionKey) ?? new SessionState();
    if (!this.liveStates.has(sessionKey)) {
      if (this.liveStates.size > 64) this.liveStates.delete(this.liveStates.keys().next().value!);
      this.liveStates.set(sessionKey, st);
    }
    const now = this.now();
    const ctx: ParseContext = { provider: r.provider, sessionId, sessionKey, roots: this.roots(), source: 'stream', ...(r.cwd ? { cwd: r.cwd } : {}), now };
    try {
      this.ingest(parseManaged(runtime, r.record, ctx, st, r.turnId), now);
    } catch {
      // a malformed event is skipped; its conversation still has it
    }
  }

  /** The agents list's states, read anyway by every list: a change becomes a session transition. A failed live source is never read as idle. */
  observeStates(agents: AgentSummary[], live: { ok: boolean; error?: string }): void {
    if (!this.enabled || this.stopped) return;
    this.claudeLive = live;
    const now = this.now();
    const horizon = this.horizon();
    const obs: Observation[] = [];
    for (const a of agents) {
      if (!SESSION_ID_RE.test(a.sessionId)) continue;
      if (a.state === 'ended' && (!a.lastActivityAt || Date.parse(a.lastActivityAt) < horizon)) continue;
      // when the live list could not be read, a Claude session's state is only inferred from file times: not a transition
      const reliable = a.stateSource !== 'file-activity' && !(a.provider === 'claude' && !live.ok && a.stateSource !== 'agentic-os');
      const cur = { state: reliable ? a.state : 'unknown', source: a.stateSource };
      const prev = this.lastState.get(a.key);
      this.lastState.set(a.key, cur);
      if (!prev || prev.state === cur.state || cur.state === 'unknown' || prev.state === 'unknown') continue;
      obs.push({ id: `${a.key}:state@${this.clock()}`, provider: a.provider, sessionId: a.sessionId.toLowerCase(), sessionKey: a.key, phase: 'transition', category: 'session', operation: 'state', status: 'completed', at: now, transition: { from: prev.state, to: cur.state }, basis: a.stateSource === 'transcript' ? 'inferred' : 'observed', source: { kind: 'live-status' } });
    }
    if (this.lastState.size > 2000) this.lastState.clear();
    this.ingest(obs, now);
  }

  private agentSnapshot(): Promise<{ agents: AgentSummary[]; claudeLive: { ok: boolean; error?: string } }> {
    const now = this.clock();
    if (this.snapshot && now - this.snapshot.at < SNAPSHOT_MS) return this.snapshot.promise;
    const promise = this.ctx.agents
      .list()
      .then((r) => ({ agents: r.agents, claudeLive: r.claudeLive }))
      .catch((e: Error) => ({ agents: [] as AgentSummary[], claudeLive: { ok: false, error: e.message } }));
    this.snapshot = { at: now, promise };
    return promise;
  }

  // ------------------------------------------------------------------ queries

  private sessionSources(key: string): Source[] {
    return [...this.sources.values()].filter((s) => s.sessionKey === key);
  }

  /** Which Local sub-runtime a managed session is, from its events or its record; undefined for any other runtime. */
  private localRuntime(key: string): 'strata' | 'hermes' | undefined {
    if (!key.startsWith('local:')) return undefined;
    const seen = this.runtimes.get(key);
    if (seen) return seen === 'local-hermes' ? 'hermes' : 'strata';
    try { return this.ctx.agents.managed?.get(key.slice('local:'.length))?.config.localRuntime === 'hermes' ? 'hermes' : 'strata'; } catch { return 'strata'; }
  }

  private coverageOf(key: string, provider: AgentProvider): SessionCoverage {
    // a runtime with no transcript Agentic OS reads (upgrade plan 3.3): what it reports and what is not known, in its terms
    if (managedOnly(provider)) {
      const reach = activityReach(provider, this.localRuntime(key));
      return { transcript: 'runtime-events', live: 'reported', detail: `${runtimeLabel(provider)} writes no transcript Lattice Aspect reads, so this is ${reach.reports}. Not known: ${reach.unknown}.` };
    }
    const srcs = this.sessionSources(key);
    const main = srcs.find((s) => !s.subagent);
    const c = main?.cursor;
    return {
      transcript: !c ? 'not-tracked' : c.state,
      ...(c?.partialAt ? { partialFrom: c.partialAt } : {}),
      live: provider === 'codex' ? 'transcript-only' : this.claudeLive.ok ? 'reported' : 'unavailable',
      ...(c?.lastReadAt ? { lastReadAt: c.lastReadAt } : {}),
      ...(c?.detail ? { detail: c.detail } : !c ? { detail: 'Its transcript has not been written in the retention window, so it is not being read.' } : {}),
    };
  }

  private sessionView(key: string, agent: AgentSummary | undefined, events: ActivityEvent[]): ActivitySessionView {
    const [provider, sessionId = ''] = key.split(':') as [AgentProvider, string];
    const counts = emptyCounts();
    for (const e of events) countEvent(counts, e);
    const latest = events.find((e) => e.category !== 'turn' && e.category !== 'session') ?? events[0];
    const open = events.find((e) => !e.sidechain && (e.status === 'requested' || e.status === 'running') && (e.category === 'command' || e.category === 'tool' || e.category === 'edit'));
    let state: ActivitySessionView['state'] = agent?.state ?? 'unknown';
    let stateSource = agent?.stateSource as string | undefined;
    if (!agent) stateSource = 'not in the current agents list';
    else if (agent.provider === 'claude' && !this.claudeLive.ok && agent.stateSource !== 'agentic-os') {
      state = 'unknown';
      stateSource = 'live status unavailable';
    } else if (open && (state === 'ended' || state === 'active')) {
      // a long command can be quiet without being stuck, and an open call is not an ended session
      state = 'unknown';
      stateSource = 'a call is still open in its transcript';
    }
    return {
      key,
      provider,
      sessionId,
      title: agent?.title ?? `${runtimeLabel(provider)} session ${sessionId.slice(0, 8)}`,
      state,
      ...(stateSource ? { stateSource } : {}),
      ...(agent?.projectId ? { projectId: agent.projectId } : {}),
      ...(agent?.model ? { model: agent.model } : {}),
      ...(agent?.cwd ? { cwd: agent.cwd } : {}),
      ...(agent?.lastActivityAt ? { lastActivityAt: agent.lastActivityAt } : {}),
      ...(latest ? { latest: { eventId: latest.id, line: latest.summary, at: latest.endedAt && latest.status !== 'requested' ? latest.endedAt : latest.at, category: latest.category, status: latest.status } } : {}),
      counts,
      coverage: this.coverageOf(key, provider),
    };
  }

  private gaps(sinceMs: number): ObservationGap[] {
    const runs = this.log.state.runs;
    const out: ObservationGap[] = [];
    for (let i = 1; i < runs.length; i++) {
      const from = Date.parse(runs[i - 1]!.lastTickAt);
      const to = Date.parse(runs[i]!.startedAt);
      if (to - from < GAP_MIN_MS || to < sinceMs) continue;
      out.push({ from: runs[i - 1]!.lastTickAt, to: runs[i]!.startedAt, why: 'Lattice Aspect wasn’t running then. What happened was read from the conversations afterwards and is marked that way. Whether agents were working, and the Git state, aren’t known for that time.' });
    }
    return out;
  }

  /** The working trees a project's activity touched (its own folder first), for git corroboration. */
  private treesOf(projectId: string, events: ActivityEvent[]): string[] {
    const roots = new Map<string, string>();
    const own = this.roots().roots.find((r) => r.projectId === projectId);
    if (own) roots.set(own.key, own.root);
    for (const e of events) if (e.category === 'edit' && e.target.worktree && e.target.projectId === projectId) roots.set(pathKey(e.target.worktree.root), e.target.worktree.root);
    return [...roots.values()].slice(0, 4);
  }

  private withCorroboration(e: ActivityEvent): ActivityEvent {
    if (e.category !== 'edit' || !e.target.path || !e.target.worktree || e.target.worktree.kind === 'none') return e;
    const t = this.git.status(e.target.worktree.root);
    if (!t) return e;
    const rel = path.relative(e.target.worktree.root, e.target.path).split(path.sep).join('/');
    return { ...e, corroboration: { workingTree: this.git.stateOf(e.target.worktree.root, rel), checkedAt: t.checkedAt } };
  }

  /** One read model for Command's overlay and trail, a project's activity, or one agent's. */
  async feed(q: FeedQuery = {}): Promise<ActivityFeed> {
    const checkedAt = this.now();
    const minutes = Math.max(5, Math.min(this.retentionHours * 60, Math.round(q.windowMin ?? 60)));
    const sinceMs = this.clock() - minutes * 60_000;
    const since = new Date(sinceMs).toISOString();
    const scope = { ...(q.projectId ? { projectId: q.projectId } : {}), ...(q.session ? { session: q.session } : {}), ...(q.ns ? { ns: q.ns } : {}) };
    const coverageBase = { retentionHours: this.retentionHours, sources: 0, partialSources: 0, unavailableSources: 0, liveFeed: { claude: this.claudeLive.ok ? ('reported' as const) : ('unavailable' as const), codex: 'transcript-only' as const } };
    if (!this.enabled) return { enabled: false, ...(this.disabledReason ? { disabledReason: this.disabledReason } : {}), checkedAt, window: { minutes, since }, scope, events: [], total: 0, sessions: [], coverage: { collector: 'disabled', ...coverageBase }, gaps: [], unattributed: [], notes: [] };
    await this.collect();
    const snap = await this.agentSnapshot();
    const byKey = new Map(snap.agents.map((a) => [a.key, a]));
    const kinds = new Set(q.kinds ?? []);
    const vaultMap = q.ns ? this.ctx.graphs.listManifests().find((m) => m.namespace === q.ns)?.kind === 'markdown-links' : false;
    const inWindow = (e: ActivityEvent) => e.at >= since || (!!e.endedAt && e.endedAt >= since);
    const all = [...this.events.values()].filter(inWindow);
    const members = q.projectId ? new Set(snap.agents.filter((a) => inProject(a, q.projectId!)).map((a) => a.key)) : new Set<string>();
    const fileScoped = (e: ActivityEvent) => (q.projectId ? e.target.projectId === q.projectId || (vaultMap && this.maps.inVault(e.target.path)) : true);
    // turns, state changes and tools that name no file or folder belong to their session, not to a place
    const bySession = (e: ActivityEvent) => e.category === 'turn' || e.category === 'session' || (e.category === 'tool' && !e.target.path && !e.target.cwd);
    const scoped = all.filter((e) => (q.session ? e.sessionKey === q.session : true) && (bySession(e) ? true : fileScoped(e)));
    // sessions in scope: those with in-scope work, plus the project's live members
    const inScopeSessions = new Set<string>(scoped.filter((e) => !bySession(e)).map((e) => e.sessionKey));
    for (const k of members) if (['working', 'idle'].includes(byKey.get(k)?.state ?? '')) inScopeSessions.add(k);
    if (q.session) inScopeSessions.add(q.session);
    const events = scoped
      .filter((e) => (bySession(e) ? inScopeSessions.has(e.sessionKey) : true))
      .filter((e) => matchesKinds(e, kinds))
      .sort((a, b) => b.at.localeCompare(a.at) || b.id.localeCompare(a.id));
    const limit = Math.max(1, Math.min(500, q.limit ?? 150));
    // git: corroboration and changes no agent's record accounts for, for this project's working trees
    let unattributed: UnattributedChange[] = [];
    let olderChanges = 0;
    let gitCheckedAt: string | undefined;
    if (q.projectId) {
      const trees = this.treesOf(q.projectId, events);
      await Promise.race([Promise.all(trees.map((r) => this.git.refresh(r))), new Promise((r) => setTimeout(r, 1500))]);
      const edited = new Set([...this.events.values()].filter((e) => e.category === 'edit' && e.target.path && inWindow(e)).map((e) => pathKey(e.target.path!)));
      for (const root of trees) {
        const t = this.git.status(root);
        if (!t?.ok) continue;
        gitCheckedAt = t.checkedAt;
        for (const f of this.git.changedFiles(root)) {
          if (edited.has(pathKey(canonicalPath(f.path)))) continue;
          if (f.mtimeMs === undefined || f.mtimeMs < sinceMs) {
            olderChanges++;
            continue;
          }
          if (unattributed.length < 100) unattributed.push({ path: f.path, rel: f.rel, worktree: root, projectId: q.projectId, status: f.code, mtime: new Date(f.mtimeMs).toISOString(), checkedAt: t.checkedAt });
        }
      }
      unattributed = unattributed.sort((a, b) => (b.mtime ?? '').localeCompare(a.mtime ?? ''));
    }
    const sessions = [...inScopeSessions].map((k) => this.sessionView(k, byKey.get(k), events.filter((e) => e.sessionKey === k)));
    sessions.sort((a, b) => (b.latest?.at ?? '').localeCompare(a.latest?.at ?? '') || a.key.localeCompare(b.key));
    const mappable = events.filter((e) => e.category === 'read' || e.category === 'search' || e.category === 'edit');
    const map = q.ns ? this.maps.project(q.ns, mappable) : undefined;
    const outside = q.projectId ? all.filter((e) => members.has(e.sessionKey) && (e.category === 'read' || e.category === 'edit' || e.category === 'search' || e.category === 'command') && !fileScoped(e) && (!!e.target.path || !!e.target.cwd)).length : 0;
    const srcs = [...this.sources.values()];
    const notes: string[] = [...this.log.recovery];
    if (this.log.readOnly && this.log.readOnlyReason) notes.push(this.log.readOnlyReason);
    if (!snap.claudeLive.ok) notes.push(`Which Claude sessions are live could not be read (${snap.claudeLive.error ?? 'no answer'}): their states are shown as unknown, not idle.`);
    if (this.lastCollectAt && this.clock() - this.lastCollectAt > 30_000) notes.push(`Transcripts were last read ${Math.round((this.clock() - this.lastCollectAt) / 1000)} s ago; what is shown may be behind.`);
    const first = this.log.state.runs[0];
    // this machine's own clock and zone: the service and the page run on the same computer
    if (first && Date.parse(first.startedAt) > sinceMs) notes.push(`Watched live since ${new Date(first.startedAt).toLocaleString(undefined, { hour: '2-digit', minute: '2-digit', day: 'numeric', month: 'short' })}. Earlier activity was read from the conversations afterwards.`);
    if (q.ns && !map) notes.push('This map cannot be matched to files (no map folder is known), so activity is listed but not drawn.');
    return {
      enabled: true,
      checkedAt,
      window: { minutes, since },
      scope,
      events: events.slice(0, limit).map((e) => this.withCorroboration(e)),
      total: events.length,
      sessions,
      coverage: {
        collector: this.stopped ? 'stopped' : this.timer || this.lastCollectAt ? 'running' : 'stopped',
        ...(this.lastCollectAt ? { lastCollectedAt: new Date(this.lastCollectAt).toISOString() } : {}),
        observingSince: this.run.startedAt,
        ...coverageBase,
        liveFeed: { claude: snap.claudeLive.ok ? 'reported' : 'unavailable', codex: 'transcript-only' },
        sources: srcs.length,
        partialSources: srcs.filter((s) => s.cursor.state === 'partial').length,
        unavailableSources: srcs.filter((s) => s.cursor.state === 'unavailable').length,
        ...(gitCheckedAt ? { gitCheckedAt } : {}),
      },
      gaps: this.gaps(sinceMs),
      unattributed,
      ...(olderChanges ? { olderChanges } : {}),
      ...(map ? { map } : {}),
      ...(outside ? { outside } : {}),
      notes,
    };
  }

  /**
   * The newest operation of each session, as a Canvas card's line (one pass over the events for every card). A source
   * that cannot be read says so; nothing observed is "no activity observed", never "idle".
   */
  cardActivities(keys: string[]): Map<string, CardActivity> {
    const out = new Map<string, CardActivity>();
    if (!this.enabled) {
      for (const k of keys) out.set(k, { line: 'Live Activity is off', state: 'unavailable' });
      return out;
    }
    const want = new Set(keys);
    const sinceIso = new Date(this.clock() - CARD_WINDOW_MIN * 60_000).toISOString();
    const latest = new Map<string, ActivityEvent>();
    for (const e of this.events.values()) {
      if (!want.has(e.sessionKey) || e.category === 'turn' || e.category === 'session' || e.sidechain) continue;
      if (e.at < sinceIso && (!e.endedAt || e.endedAt < sinceIso)) continue;
      const cur = latest.get(e.sessionKey);
      if (!cur || e.at > cur.at) latest.set(e.sessionKey, e);
    }
    for (const key of keys) {
      const e = latest.get(key);
      if (e) {
        const open = e.status === 'requested' || e.status === 'running';
        out.set(key, { line: e.summary, at: open ? e.at : (e.endedAt ?? e.at), observedAt: e.observedAt, ...(open ? { open: true } : {}), category: e.category, status: e.status, state: 'active', eventId: e.id, ...(e.target.projectId ? { projectId: e.target.projectId } : {}) });
        continue;
      }
      const named = key.slice(0, key.indexOf(':')) as AgentProvider;
      const cov = this.coverageOf(key, ACTIVITY_PROVIDERS.includes(named) ? named : 'claude');
      // a runtime observed through its own events during the turns Agentic OS runs (upgrade plan 3.3): quiet, never idle
      if (cov.transcript === 'runtime-events') out.set(key, { line: `No file or command activity seen in the last ${CARD_WINDOW_MIN} min (from replies the app runs)`, state: 'quiet' });
      else if (cov.transcript === 'unavailable') out.set(key, { line: 'Activity unavailable: its transcript cannot be read now', state: 'unavailable' });
      else if (cov.transcript === 'not-tracked') out.set(key, { line: 'No activity to show: its history isn’t being read', state: 'quiet' });
      else out.set(key, { line: `No file or command activity seen in the last ${CARD_WINDOW_MIN} min`, state: cov.transcript === 'partial' ? 'partial' : 'quiet' });
    }
    return out;
  }

  cardActivity(key: string): CardActivity {
    return this.cardActivities([key]).get(key)!;
  }

  /** A project page's compact view of the same events (the last day). */
  async projectSummary(projectId: string): Promise<ProjectActivitySummary> {
    const f = await this.feed({ projectId, windowMin: PROJECT_WINDOW_MIN, limit: 500 });
    const counts = emptyCounts();
    const work = f.events.filter((e) => e.category !== 'turn' && e.category !== 'session');
    for (const e of work) countEvent(counts, e);
    return {
      windowMinutes: f.window.minutes,
      counts,
      sessions: new Set(work.map((e) => e.sessionKey)).size,
      working: f.sessions.filter((s) => s.state === 'working').length,
      applied: work.filter((e) => e.category === 'edit' && e.change?.applied === 'confirmed').length,
      // a runtime observed through its own events (upgrade plan 3.3) has nothing unreadable: it counts as read
      reading: { sessions: f.sessions.length, readable: f.sessions.filter((s) => s.coverage.transcript === 'reading' || s.coverage.transcript === 'partial' || s.coverage.transcript === 'runtime-events').length },
      latest: work.slice(0, 6).map((e) => {
        const lines = lineStat(e);
        return { eventId: e.id, sessionKey: e.sessionKey, line: e.summary, at: e.status === 'requested' || e.status === 'running' ? e.at : (e.endedAt ?? e.at), status: e.status, category: e.category, op: opLabel(e), target: targetLabel(e), ...(lines ? { lines } : {}) };
      }),
      unattributed: f.unattributed.length,
      ...(f.enabled ? (f.notes.length ? { coverageNote: f.notes[0] } : {}) : { coverageNote: f.disabledReason }),
      checkedAt: f.checkedAt,
    };
  }

  // ------------------------------------------------------------------ evidence

  /** The transcript a source of this event lives in: the session's own, or its sub-agent's, never a path from outside. */
  private evidenceFile(e: ActivityEvent): string | undefined {
    const main = findTranscript(this.dirs, e.provider, e.sessionId);
    if (!e.source.subagent) return main;
    if (!main || !/^[A-Za-z0-9_-]{4,80}$/.test(e.source.subagent)) return undefined;
    const file = path.join(path.dirname(main), e.sessionId, 'subagents', `agent-${e.source.subagent}.jsonl`);
    return fs.existsSync(file) ? file : undefined;
  }

  /** What the records say about one event: the call, the result, the change proposed and applied, and git now. Bounded and redacted. */
  async evidence(id: string): Promise<ActivityEvidence> {
    if (!ACTIVITY_ID_RE.test(id)) throw fault('Activity not found', 'NOT_FOUND');
    const e = this.events.get(id);
    if (!e) throw fault('Activity not found (it may be older than the retention window)', 'NOT_FOUND');
    const snap = await this.agentSnapshot();
    const agent = snap.agents.find((a) => a.key === e.sessionKey);
    const ev = this.withCorroboration(e);
    const out: ActivityEvidence = {
      event: ev,
      ...(agent ? { session: { key: agent.key, title: agent.title, provider: agent.provider, state: agent.state } } : {}),
      // a sub-agent's call id is in its own transcript, not the conversation: only the parent's launch of it is
      open: { key: e.sessionKey, ...(e.callId && !e.source.subagent ? { callId: e.callId } : {}) },
    };
    if (e.source.subagent) {
      const parent = [...this.sources.values()].find((s) => s.sessionKey === e.sessionKey && !s.subagent);
      const link = parent?.st.agentLinks.get(e.source.subagent);
      if (link?.offset !== undefined) Object.assign(out.open, { offset: link.offset, ...(link.eventId ? { eventId: link.eventId } : {}), note: 'Done by a sub-agent: the conversation opens where it was launched.' });
      else out.open.note = 'Done by a helper agent. Its record isn’t shown in this conversation.';
    } else if (e.source.offset !== undefined) Object.assign(out.open, { offset: e.source.offset, ...(e.source.eventId ? { eventId: e.source.eventId } : {}) });
    if (e.target.sensitive) {
      out.withheld = 'The path looks like a credentials file, so nothing from it, its change or its diff is shown.';
      return out;
    }
    if (managedOnly(e.provider)) {
      // no transcript to read back (upgrade plan 3.3): the call is what its runtime reported, as this event holds it
      out.call = { tool: e.operation, input: cap(e.target.command ?? e.target.path ?? e.target.unresolved ?? '', 600).text, at: e.at };
      out.open.note = `${runtimeLabel(e.provider)} writes no transcript Lattice Aspect reads: its conversation in Lattice Aspect shows this call, as its runtime reported it.`;
    } else {
      const file = this.evidenceFile(e);
      const call = file ? recordAt(file, e.source.offset) : undefined;
      const res = file ? recordAt(file, e.source.resultOffset) : undefined;
      if (e.provider === 'claude') this.claudeEvidence(e, call, res, out);
      else this.codexEvidence(e, call, res, out);
    }
    if (e.category === 'edit' && e.target.path && e.target.worktree && e.target.worktree.kind !== 'none') {
      const rel = path.relative(e.target.worktree.root, e.target.path).split(path.sep).join('/');
      const d = await this.git.diff(e.target.worktree.root, rel);
      out.workingTree = { ...d, checkedAt: this.now(), note: 'Read from git just now. It shows every uncommitted change to this file, by anyone: it is not this agent’s change unless the provider’s own record above says so.' };
    } else if (e.category === 'edit' && e.target.path) out.workingTree = { state: 'not-a-repo', checkedAt: this.now(), note: 'This file is not in a git repository, so there is no working-tree diff.' };
    return out;
  }

  private claudeEvidence(e: ActivityEvent, call: any, res: any, out: ActivityEvidence): void {
    const block = Array.isArray(call?.message?.content) ? call.message.content.find((b: any) => b?.type === 'tool_use' && b.id === e.callId) : undefined;
    const input = block?.input;
    if (block) out.call = { tool: String(block.name ?? e.operation), input: cap(summarizeToolInput(input), 600).text, ...(typeof call.timestamp === 'string' ? { at: call.timestamp } : {}) };
    if (e.category === 'edit' && input && typeof input === 'object') {
      if (typeof input.old_string === 'string' || typeof input.new_string === 'string') {
        out.proposed = { format: 'replace', ...capLines([...String(input.old_string ?? '').split('\n').map((l) => `-${l}`), ...String(input.new_string ?? '').split('\n').map((l) => `+${l}`)]) };
      } else if (Array.isArray(input.edits)) {
        out.proposed = { format: 'multi', ...capLines(input.edits.slice(0, 40).flatMap((x: any, i: number) => [`@@ edit ${i + 1} @@`, ...String(x?.old_string ?? '').split('\n').map((l: string) => `-${l}`), ...String(x?.new_string ?? '').split('\n').map((l: string) => `+${l}`)])) };
      } else if (typeof input.content === 'string') out.proposed = { format: 'write', ...capLines(input.content.split('\n').map((l: string) => `+${l}`), 200) };
      else if (typeof input.new_source === 'string') out.proposed = { format: 'write', ...capLines(input.new_source.split('\n').map((l: string) => `+${l}`), 200) };
    }
    const rb = Array.isArray(res?.message?.content) ? res.message.content.find((b: any) => b?.type === 'tool_result' && b.tool_use_id === e.callId) : undefined;
    const tur = res?.toolUseResult ?? res?.tool_use_result;
    if (rb) {
      const raw = typeof rb.content === 'string' ? rb.content : Array.isArray(rb.content) ? rb.content.map((c: any) => (typeof c?.text === 'string' ? c.text : '')).join('\n') : '';
      let text: string;
      // a read's result is the file's content: the evidence says what came back, not the content itself
      if (e.category === 'read' && tur?.file && !rb.is_error) text = `Returned ${tur.file.numLines ?? '?'} line(s)${tur.file.startLine ? ` from line ${tur.file.startLine}` : ''}${tur.file.totalLines ? ` of ${tur.file.totalLines}` : ''}. The content is in the conversation.`;
      else if (e.category === 'search' && Array.isArray(tur?.filenames)) text = `${tur.numFiles ?? tur.filenames.length} match(es) reported (search results, not files the agent opened):\n${tur.filenames.slice(0, 20).join('\n')}`;
      else if (e.category === 'command' && tur && typeof tur === 'object' && ('stdout' in tur || 'stderr' in tur)) text = [`${tur.stdout ?? ''}`.slice(-1500), tur.stderr ? `stderr: ${`${tur.stderr}`.slice(-800)}` : ''].filter(Boolean).join('\n');
      else text = raw;
      out.result = { text: cap(text.replace(/<\/?tool_use_error>/g, ''), 2000).text, isError: rb.is_error === true, ...(typeof res.timestamp === 'string' ? { at: res.timestamp } : {}) };
    }
    if (e.category === 'edit' && e.change?.applied === 'confirmed' && tur && typeof tur === 'object') {
      const lines = hunksText(tur.structuredPatch);
      if (lines.length) out.applied = { ...capLines(lines), source: 'Claude Code’s record of the applied change (structuredPatch)' };
      else if (tur.type === 'create' && typeof tur.content === 'string') out.applied = { ...capLines(tur.content.split('\n').map((l: string) => `+${l}`), 120), source: 'Claude Code’s record of the created file' };
    }
  }

  private codexEvidence(e: ActivityEvent, call: any, res: any, out: ActivityEvidence): void {
    const p = call?.payload ?? {};
    // a typed item (CommandExecution, FileChange) can be the event's own record or the outcome of its call
    const itemOf = (r: any) => (r?.type === 'event_msg' && r.payload?.type === 'item_completed' ? r.payload.item : undefined);
    for (const r of [call, res]) {
      const item = itemOf(r);
      if (!item) continue;
      const type = String(item.type).toLowerCase();
      if (type === 'commandexecution') {
        out.call = { tool: 'CommandExecution', input: cap(Array.isArray(item.command) ? item.command.join(' ') : String(item.command ?? ''), 600).text, ...(typeof r.timestamp === 'string' ? { at: r.timestamp } : {}) };
        const output = String(item.aggregated_output ?? item.formatted_output ?? `${item.stdout ?? ''}${item.stderr ?? ''}`);
        out.result = { text: cap(output.slice(-2500), 2500).text, isError: e.status === 'failed', ...(typeof r.timestamp === 'string' ? { at: r.timestamp } : {}) };
      } else if (type === 'filechange') {
        const changes: Array<[string, any]> = item.changes && typeof item.changes === 'object' && !Array.isArray(item.changes) ? Object.entries(item.changes) : [];
        const mine = changes.find(([k]) => e.target.path && pathKey(canonicalPath(k)) === pathKey(e.target.path)) ?? changes[0];
        const v = mine?.[1];
        const text = typeof v?.unified_diff === 'string' ? v.unified_diff : typeof v?.content === 'string' ? v.content.split('\n').map((l: string) => `+${l}`).join('\n') : '';
        if (text && e.change?.applied === 'confirmed') out.applied = { ...capLines(text.split('\n')), source: 'Codex’s change record (FileChange, completed)' };
        else if (text) out.proposed ??= { format: 'patch', ...capLines(text.split('\n')) };
      }
    }
    if (p.type === 'function_call' || p.type === 'custom_tool_call' || p.type === 'local_shell_call') {
      let args: any = p.arguments ?? p.input;
      if (typeof args === 'string' && args.trimStart().startsWith('{')) {
        try {
          args = JSON.parse(args);
        } catch {
          // text
        }
      }
      const patch = p.name === 'apply_patch' ? (typeof args === 'string' ? args : args?.input ?? args?.patch) : undefined;
      if (typeof patch === 'string') {
        const files = patchFiles(patch);
        out.call = { tool: 'apply_patch', input: `${files.length} file(s): ${files.map((f) => f.path).slice(0, 8).join(', ')}`, ...(typeof call.timestamp === 'string' ? { at: call.timestamp } : {}) };
        out.proposed = { format: 'patch', ...capLines(patchSection(patch, e.target.path)) };
      } else out.call = { tool: String(p.name ?? e.operation), input: cap(summarizeToolInput(args), 600).text, ...(typeof call.timestamp === 'string' ? { at: call.timestamp } : {}) };
    }
    const r = res?.payload;
    if (r && /_output$/.test(String(r.type)) && !out.result) {
      const text = typeof r.output === 'string' ? r.output : JSON.stringify(r.output ?? '');
      out.result = { text: cap(text.slice(-2500), 2500).text, isError: e.status === 'failed', ...(typeof res.timestamp === 'string' ? { at: res.timestamp } : {}) };
    }
  }

  /** For tests and measurements: how much is held. */
  stats(): { events: number; sources: number; pending: number } {
    return { events: this.events.size, sources: this.sources.size, pending: this.pending.length };
  }
}
