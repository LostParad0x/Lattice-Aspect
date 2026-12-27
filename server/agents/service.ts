import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { RUNTIME_NAME, runtimeLabel } from '../../shared/identity.js';
import { managedAttention } from '../../shared/types.js';
import type { AgentAppConversation, AgentModelOption, AgentOptions, AgentOrigin, AgentPermission, AgentProvider, AgentSendMode, AgentSendOption, AgentState, AgentSummary, AgentTranscriptPage, AgentTurn, SessionRecord } from '../../shared/types.js';
import type { AppConfig } from '../config.js';
import type { Store } from '../store.js';
import type { ProviderRegistry } from '../providers/index.js';
import { childEnv, isWithinRoot, resolveBinary, resolveBinaryAsync, whereArgs } from '../providers/common.js';
import { runCliOffThread } from '../providers/cli-thread.js';
import { newId, nowIso } from '../lib/ids.js';
import { claudeModeLabel as modeLabel, codexPermissionsLabel, modelLabel } from '../../shared/models.js';
import { claudeAppLink, codexAppLink } from '../../shared/app-links.js';
import { planFromEvents, type AgentPlan } from '../../shared/plan.js';
import { relayPermissionMode, type TurnHooks } from './runner.js';
import { deliveredText, type Provenance } from './relay-note.js';
import { sha256Text } from '../lib/hash.js';
import { LoopSlice } from '../lib/loop-yield.js';
import { writerRootEvidence } from '../lib/evidence.js';
import type { Release } from '../orchestration/fair-slots.js';
import { resolveMemberships, type ProjectAssociation } from '../../shared/canvas.js';
import { managedOnly } from '../../shared/crew-runtimes.js';
import { claudeNeverSetUp, codexThreadNames, defaultAgentDirs, factsFor, factsForAsync, findTranscript, inClaudeAppStorage, listClaudeFiles, listClaudeFilesAsync, listCodexFiles, listCodexFilesAsync, parseLines, planInTranscript, readLines, readWindowAround, readWindowBefore, SESSION_ID_RE, type AgentDirs, type FileFacts, type TranscriptFile } from './transcripts.js';
import { appSessionMap, readAppIndex, readAppIndexAsync, type AppConversation, type AppMatch } from './app-index.js';
import { readCodexIndex, type CodexAppThread } from './codex-index.js';
import { readClaudeRegistry, type ClaudePeer } from './claude-registry.js';
import { antigravityState, readAntigravityThreads, type AntigravityThread } from './antigravity-index.js';
import { grokState, readGrokThreads, type GrokThread } from './grok-index.js';
import { NATIVE_BUSY, NATIVE_QUIET_MS } from './native-cli-send.js';
import type { ManagedSession } from '../../shared/unified.js';
import type { ManagedSessions } from './managed/service.js';
import { codexConfigDefaults } from './managed/cli-defaults.js';

/**
 * The Agents view: every Claude Code and Codex session on this machine that is running or recent, its transcript,
 * and what the user can do with it. Rules that keep this honest and safe:
 *  - Listing and reading are read-only (the providers' own transcript stores, plus `claude agents --json`).
 *  - A message is sent only when the user sends it. Nothing is sent automatically.
 *  - A session that is live in another app is never continued in place; it can be forked (Claude) or, for Codex,
 *    handed a message through `codex queue`, which is Codex's own mechanism for live threads.
 *  - A conversation the Claude app owns (its own index lists it) is continued in the app, through the app's link. It is
 *    never continued in place here, open or not, and forking it stays an explicit second choice.
 *  - A Codex thread the Codex app lists (Codex's own thread index) is likewise continued in that app. It is never resumed
 *    headless here; queueing a message through Codex's own daemon stays an explicit second choice.
 *  - Only turns Agentic OS started can be stopped. Sessions it merely observes are never terminated.
 *  - Anything beyond read-only, and every fork or queue, needs the user's explicit confirmation.
 */

export interface ClaudeLiveSession {
  sessionId: string;
  name?: string;
  cwd?: string;
  status?: string;
  kind?: string;
  pid?: number;
  startedAt?: string;
}

/** What a message into an existing session asks for. */
export interface SendInput {
  text: string;
  mode: AgentSendMode;
  permission: AgentPermission;
  model?: string;
  effort?: string;
  confirmed?: boolean;
  /** The user saw that other agents look like they are changing files in this repository, and goes ahead anyway. */
  allowExternalWriters?: boolean;
}

const DAY = 24 * 60 * 60 * 1000;
const RECENT_DAYS = 14;
/** Codex thread sources the Agents view lists (sub-agent and other internal threads are left out). */
export const USER_THREADS = new Set(['user', 'chatgpt_handoff', 'voice_chat']);
const PERMISSIONS: Record<AgentProvider, AgentPermission[]> = { claude: ['read-only', 'edits', 'auto'], codex: ['read-only', 'edits'], antigravity: [], grok: [], cursor: [], opencode: [], local: [] };
/** Claude: the levels `claude --help` lists for --effort. Codex: the reasoning levels its CLI build defines. */
const EFFORTS: Record<AgentProvider, string[]> = { claude: ['low', 'medium', 'high', 'xhigh', 'max'], codex: ['none', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max', 'ultra'], antigravity: [], grok: [], cursor: [], opencode: [], local: [] };
/** The "latest model" aliases `claude --help` documents for --model. */
const CLAUDE_ALIASES = ['fable', 'opus', 'sonnet'];
const claudePeerEpoch = (p: ClaudePeer) => sha256Text(`${p.pid ?? ''}|${p.address}`).slice(0, 16);

export class AgentService {
  private readonly nativeResumeFiles = new WeakMap<AgentSummary, string>();
  /** The owned-runtime facet shares this service's identities, writer admission and operational store. */
  managed?: ManagedSessions;
  /** Optional WP-1 read projection for managed sessions when `LATTICE_NATIVE_AGENT_REGISTRY_READ` is ON (default OFF). */
  projectManagedRead?: (session: ManagedSession) => ManagedSession;
  // The Claude CLI's own list of live sessions (upgrade plan 0.2, 2026-11-10). Starting the 243 MB binary holds the loop
  // about 0.7 s inside spawn (docs/LIVE-ACTIVITY.md), and a list used to wait for the whole read on top of that. Now,
  // once there is an answer, a list never waits: it takes the last answer, which says when it is from (asOf), and a
  // read behind it brings the next. A fresh read (a writer check) always waits for a read that began after it asked.
  private liveRead?: Promise<ClaudeLiveAnswer>;
  private liveLast?: { at: number; answer: ClaudeLiveAnswer };
  // One scan of the session stores for the callers that ask at the same moment (upgrade plan 0.4b, 2026-11-10). The agents
  // poll, attention, the overview, a project's page and notifications each ask for this list on a timer, and each ask
  // used to walk the stores for itself. The rule needs no knowledge of what changes the list, because the list reads too
  // many things to count (the stores on disk, the runner's turns, session records, projects, managed sessions, manual
  // associations): a caller only ever gets a scan that began reading after it asked. A scan reads nothing until the
  // loop's next turn, so everyone who asks before then shares it. Whoever asks while it reads takes the one scan that
  // begins when it ends, together with everyone else who asked meanwhile. At most one scan reads at a time.
  // A scan has a time limit (0.4c, SCAN_LIMIT_MS below). One that never ended used to hold every later list, because the
  // next scan waits for it. At the limit it is given up: the callers that shared it get an error that says so, the ones
  // waiting behind it get the scan that begins then, and the next to ask starts one as usual. A scan that was given up
  // reads no further file, and if it comes back it tells no one and replaces nothing a newer scan read.
  private scanNow?: SharedScan;
  private scanNext?: Promise<AgentScan>;
  /** How long a scan may take before it is given up. A test shortens it. */
  scanLimitMs = SCAN_LIMIT_MS;
  private readonly turnLog: string;
  private logCache?: { mtimeMs: number; size: number; turns: AgentTurn[] };
  private wt?: { at: number; path?: string };
  /** The newest list's facts and summaries per agent key, for attention and external-writer checks (no extra reads). */
  private factsByKey = new Map<string, FileFacts>();
  private summaryByKey = new Map<string, AgentSummary>();
  private factsAt = 0;
  /** Manual project associations for a session (set by the orchestration service, which keeps them). */
  membership?: (sessionKey: string) => ProjectAssociation[];
  /** Told about every list as it is read (Live Activity turns state changes into transitions; nothing extra is read). */
  onList?: (agents: AgentSummary[], claudeLive: { ok: boolean; error?: string }) => void;

  constructor(
    private readonly ctx: { config: AppConfig; store: Store; providers: ProviderRegistry },
    private readonly dirs: AgentDirs = defaultAgentDirs(),
    private readonly claudeLiveFn?: () => Promise<ClaudeLiveSession[]>,
  ) {
    this.turnLog = path.join(ctx.config.dataDir, 'agents', 'turns.jsonl');
  }

  // ------------------------------------------------------------------ listing

  async list(): Promise<AgentScan> {
    const scan = await this.sharedScan();
    // each caller has an array of its own, so one that sorts or cuts its list never reorders another's
    return { agents: [...scan.agents], checkedAt: scan.checkedAt, claudeLive: { ...scan.claudeLive } };
  }

  /** The scan this caller may have: one that has read nothing yet, or the one that begins when the reading one ends. */
  private sharedScan(): Promise<AgentScan> {
    const now = this.scanNow;
    if (!now) return this.startScan();
    if (!now.reading) return now.done;
    // The scan in flight began before this caller asked, so it may not hold what the caller just changed. Its end, good
    // or bad, starts the next one; a scan someone started in between began after this caller asked as well.
    this.scanNext ??= now.done.then(() => undefined, () => undefined).then(() => {
      this.scanNext = undefined;
      return this.scanNow?.done ?? this.startScan();
    });
    return this.scanNext;
  }

  private startScan(): Promise<AgentScan> {
    const entry: SharedScan = { reading: false, givenUp: false, done: undefined as unknown as Promise<AgentScan> };
    this.scanNow = entry;
    const limitMs = this.scanLimitMs, scan = this.scan(entry, limitMs);
    entry.done = new Promise<AgentScan>((resolve, reject) => {
      const limit = startLimit(() => { entry.givenUp = true; reject(scanOverLimit(limitMs)); }, limitMs);
      // the limit alone never keeps the process running
      limit.unref();
      // whatever a scan that was given up does later lands on a promise that has already settled
      scan.then(resolve, reject).finally(() => stopLimit(limit));
    }).finally(() => { if (this.scanNow === entry) this.scanNow = undefined; });
    return entry.done;
  }

  private async scan(entry: SharedScan, limitMs: number): Promise<AgentScan> {
    const stopIfGivenUp = () => { if (entry.givenUp) throw scanOverLimit(limitMs); };
    // nothing is read before the loop's next turn: a caller that joins until then gets the scan it would have started
    await new Promise<void>((resolve) => nextTurn(resolve));
    entry.reading = true;
    const live = await this.claudeLive();
    // The scan reads the provider stores through fs.promises and gives the loop back between files, so a large store
    // never holds up requests and timers (measured 2026-11-06: it blocked the loop for 1.5 s; docs/LIVE-ACTIVITY.md).
    const ctx = await this.listContextAsync(live.sessions);
    const out = new Map<string, AgentSummary>();
    const factsSeen = new Map<string, FileFacts>();
    const horizon = Date.now() - RECENT_DAYS * DAY;
    // One slice of loop time for the whole walk, shared with the transcript reader: it gives the loop back once about
    // 8 ms of work has run since the last time, from inside a file's parsing as well as between files, so a long run of
    // cached files, which awaits no reads, lets requests and timers in too (lib/loop-yield.ts, upgrade plan 1.4).
    const slice = new LoopSlice();
    const consider = async (f: TranscriptFile) => {
      stopIfGivenUp();
      const key = `${f.provider}:${f.sessionId}`;
      const keep = f.mtimeMs >= horizon || ctx.linked.has(key) || (f.provider === 'claude' && ctx.liveById.has(f.sessionId)) || ctx.runningKeys.has(key);
      if (!keep) return;
      const facts = await factsForAsync(f, slice);
      if (f.provider === 'codex' && facts.meta.threadSource && !USER_THREADS.has(facts.meta.threadSource)) return;
      factsSeen.set(key, facts);
      out.set(key, this.summarize(f, facts, ctx));
      await slice.pauseIfDue();
    };
    for (const f of await listClaudeFilesAsync(this.dirs)) await consider(f);
    for (const f of await listCodexFilesAsync(this.dirs, 150)) await consider(f);
    // Native Antigravity (desktop app + CLI), Grok CLI and Cursor desktop threads: read-only, deduplicated against managed sessions below.
    await slice.pauseIfDue();
    for (const t of readAntigravityThreads(this.dirs.antigravity)) {
      stopIfGivenUp();
      const key = `antigravity:${t.id}`;
      const lastMs = Math.max(t.lastModifiedAt ? Date.parse(t.lastModifiedAt) : 0, t.transcriptMtimeMs ?? 0);
      if (lastMs < horizon && !ctx.linked.has(key) && !ctx.runningKeys.has(key)) continue;
      const facts = t.transcriptFile && t.transcriptMtimeMs !== undefined && t.transcriptSize !== undefined
        ? await factsForAsync({ provider: 'antigravity', sessionId: t.id, file: t.transcriptFile, mtimeMs: t.transcriptMtimeMs, size: t.transcriptSize }, slice)
        : undefined;
      if (facts) factsSeen.set(key, facts);
      out.set(key, this.summarizeAntigravity(t, facts, ctx));
      await slice.pauseIfDue();
    }
    await slice.pauseIfDue();
    for (const t of readGrokThreads(this.dirs.grokSessions)) {
      stopIfGivenUp();
      const key = `grok:${t.id}`;
      const lastMs = Math.max(t.lastActivityAt ? Date.parse(t.lastActivityAt) : 0, t.transcriptMtimeMs ?? 0);
      if (lastMs < horizon && !ctx.linked.has(key) && !ctx.runningKeys.has(key)) continue;
      const facts = t.transcriptFile && t.transcriptMtimeMs !== undefined && t.transcriptSize !== undefined
        ? await factsForAsync({ provider: 'grok', sessionId: t.id, file: t.transcriptFile, mtimeMs: t.transcriptMtimeMs, size: t.transcriptSize }, slice)
        : undefined;
      if (facts) factsSeen.set(key, facts);
      out.set(key, this.summarizeGrok(t, facts, ctx));
      await slice.pauseIfDue();
    }
    await slice.pauseIfDue();
    // live Claude sessions whose transcript has not been written yet
    for (const s of live.sessions) {
      const key = `claude:${s.sessionId}`;
      if (out.has(key) || !['busy', 'idle', 'running', 'waiting'].includes((s.status ?? '').toLowerCase())) continue;
      out.set(key, this.summarizeLiveOnly(s, ctx));
    }
    // Agentic OS turns whose session is not known or written yet
    for (const t of this.ctx.providers.runner.running()) {
      const key = `${t.provider}:${t.sessionId ?? t.id}`;
      if (!out.has(key)) out.set(key, this.summarizePending(t, ctx));
      else out.get(key)!.turn = t;
    }
    for (const session of this.managed?.all() ?? []) {
      if (session.binding.nativeId) out.delete(`${session.provider}:${session.binding.nativeId}`);
    }
    // Managed visibility includes archived records whose execution or custody still needs recovery.
    // needs and outcome (Herdr H2, 2026-11-06): what external agents are told of a turn waiting on the owner or ending unknown
    for (const raw of this.managed?.list() ?? []) {
      const session = this.projectManagedRead ? this.projectManagedRead(raw) : raw;
      out.set(session.key, { ...this.managed!.summary(session), ...managedAttention(session.execution) });
    }
    const rank: Record<AgentState, number> = { working: 0, idle: 1, active: 2, ended: 3 };
    const agents = [...out.values()].sort((a, b) => rank[a.state] - rank[b.state] || (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? ''));
    // a scan that comes back after its limit must not put its older facts over a newer scan's, or tell Live Activity
    stopIfGivenUp();
    this.factsByKey = factsSeen;
    this.summaryByKey = out;
    this.factsAt = Date.now();
    try {
      this.onList?.(agents, { ok: live.ok, error: live.error });
    } catch {
      // an observer's failure never breaks the list
    }
    return { agents, checkedAt: nowIso(), claudeLive: { ok: live.ok, error: live.error, asOf: live.asOf, ...(live.absent ? { absent: true } : {}) } };
  }

  /** The provider stores this service reads (Live Activity reads the same ones). */
  get agentDirs(): AgentDirs {
    return this.dirs;
  }

  /** One session as the list shows it. `fresh` re-reads which Claude sessions are live instead of using the 8-second cache. */
  async get(provider: AgentProvider, sessionId: string, opts: { fresh?: boolean; nativeOnly?: boolean } = {}): Promise<AgentSummary> {
    const rawManaged = !opts.nativeOnly && this.managed?.find(provider, sessionId);
    if (rawManaged) {
      const managed = this.projectManagedRead ? this.projectManagedRead(rawManaged) : rawManaged;
      return { ...this.managed!.summary(managed), ...managedAttention(managed.execution) };
    }
    if (!SESSION_ID_RE.test(sessionId) && !/^turn_[a-z0-9]+$/i.test(sessionId)) throw notFound();
    const pending = this.ctx.providers.runner.get(sessionId);
    // a page still asking for a starting turn by its turn id gets the session it reported, once it has one
    if (pending && pending.provider === provider && pending.sessionId && /^turn_/i.test(sessionId) && SESSION_ID_RE.test(pending.sessionId)) return this.get(provider, pending.sessionId, opts);
    if (provider === 'antigravity') {
      const t = readAntigravityThreads(this.dirs.antigravity).find((x) => x.id === sessionId.toLowerCase());
      if (!t) throw notFound();
      const facts = t.transcriptFile && t.transcriptMtimeMs !== undefined && t.transcriptSize !== undefined
        ? factsFor({ provider: 'antigravity', sessionId: t.id, file: t.transcriptFile, mtimeMs: t.transcriptMtimeMs, size: t.transcriptSize })
        : undefined;
      return this.summarizeAntigravity(t, facts, this.listContext([]));
    }
    if (provider === 'grok') {
      const t = readGrokThreads(this.dirs.grokSessions).find((x) => x.id === sessionId.toLowerCase());
      if (!t) throw notFound();
      const facts = t.transcriptFile && t.transcriptMtimeMs !== undefined && t.transcriptSize !== undefined
        ? factsFor({ provider: 'grok', sessionId: t.id, file: t.transcriptFile, mtimeMs: t.transcriptMtimeMs, size: t.transcriptSize })
        : undefined;
      return this.summarizeGrok(t, facts, this.listContext([]));
    }
    if (provider === 'cursor') throw notFound();
    const live = await this.claudeLive(opts.fresh);
    const ctx = this.listContext(live.sessions);
    if (pending && pending.provider === provider && !pending.sessionId) return this.summarizePending(pending, ctx);
    const file = findTranscript(this.dirs, provider, sessionId);
    if (file) {
      const st = fs.statSync(file);
      return this.summarize({ provider, sessionId: sessionId.toLowerCase(), file, mtimeMs: st.mtimeMs, size: st.size }, factsFor({ provider, sessionId, file, mtimeMs: st.mtimeMs, size: st.size }), ctx);
    }
    const ls = provider === 'claude' ? ctx.liveById.get(sessionId.toLowerCase()) : undefined;
    if (ls) return this.summarizeLiveOnly(ls, ctx);
    const running = this.ctx.providers.runner.runningFor(provider, sessionId);
    if (running) return this.summarizePending(running, ctx);
    throw notFound();
  }

  /**
   * A session's own plan, as it recorded it (shared/plan.ts), or undefined. A managed session's events hold it while they
   * are retained, and its native transcript after that. Read only: it starts, sends and changes nothing.
   */
  plan(provider: AgentProvider, sessionId: string): AgentPlan | undefined {
    const managed = this.managed?.find(provider, sessionId);
    if (managed) {
      const recorded = planFromEvents(this.managed!.toolEvents(managed));
      if (recorded || !managed.binding.nativeId) return recorded;
      sessionId = managed.binding.nativeId;
    }
    const file = findTranscript(this.dirs, provider, sessionId);
    return file ? planInTranscript(provider, file) : undefined;
  }

  transcript(provider: AgentProvider, sessionId: string, q: { before?: number; after?: number; around?: number }): AgentTranscriptPage {
    const managed = this.managed?.find(provider, sessionId);
    if (managed) {
      if (provider === 'cursor' || !managed.binding.nativeId || !findTranscript(this.dirs, provider, managed.binding.nativeId)) return this.managed!.transcript(managed);
      sessionId = managed.binding.nativeId;
    }
    const key = managed?.key ?? `${provider}:${sessionId}`;
    if (provider === 'cursor') throw notFound();
    const file = SESSION_ID_RE.test(sessionId) ? findTranscript(this.dirs, provider, sessionId) : undefined;
    const agThread = provider === 'antigravity' && SESSION_ID_RE.test(sessionId) ? readAntigravityThreads(this.dirs.antigravity).find((x) => x.id === sessionId.toLowerCase()) : undefined;
    const grokThread = provider === 'grok' && SESSION_ID_RE.test(sessionId) ? readGrokThreads(this.dirs.grokSessions).find((x) => x.id === sessionId.toLowerCase()) : undefined;
    if (!file) {
      // a session that has not written anything yet (for example a turn that is just starting)
      if (this.ctx.providers.runner.get(sessionId) || this.ctx.providers.runner.runningFor(provider, sessionId)) return { key, events: [], start: 0, end: 0, size: 0, hasEarlier: false, meta: {} };
      if (agThread) return { key, events: [], start: 0, end: 0, size: 0, hasEarlier: false, meta: { title: agThread.title, cwd: agThread.cwd } };
      if (grokThread) return { key, events: [], start: 0, end: 0, size: 0, hasEarlier: false, meta: { title: grokThread.title, model: grokThread.model, effort: grokThread.effort, cwd: grokThread.cwd } };
      throw notFound();
    }
    const st = fs.statSync(file);
    const size = st.size;
    let win: { lines: { offset: number; text: string }[]; start: number; end: number };
    if (q.after !== undefined) {
      const a = Math.max(0, Math.min(q.after, size));
      win = readLines(file, a, Math.min(size, a + 2_000_000));
    } else if (q.around !== undefined) {
      // opening at one event (Live Activity): the record and what surrounds it; the live tail catches up from its end
      win = readWindowAround(file, q.around, size);
    } else {
      win = readWindowBefore(file, Math.min(q.before ?? size, size), 700_000);
    }
    const meta = {};
    let events = parseLines(provider, win.lines, meta);
    if (q.after === undefined && q.before === undefined && q.around === undefined && events.length < 40 && win.start > 0) {
      win = readWindowBefore(file, size, 3_000_000);
      events = parseLines(provider, win.lines, {});
    }
    let start = win.start;
    if (q.after === undefined && q.around === undefined && events.length > 400) {
      events = events.slice(-400);
      start = Number(events[0]!.id.split(':')[0]);
    }
    const facts = factsFor({ provider, sessionId, file, mtimeMs: st.mtimeMs, size });
    const names = provider === 'codex' ? codexThreadNames(this.dirs) : undefined;
    const app = provider === 'claude' ? this.appSessions().get(sessionId.toLowerCase()) : undefined;
    const codexApp = provider === 'codex' ? this.codexThreads().get(sessionId.toLowerCase()) : undefined;
    return {
      key,
      events,
      start,
      end: win.end,
      size,
      hasEarlier: start > 0,
      meta: { title: names?.get(sessionId.toLowerCase()) ?? appTitle(app) ?? codexApp?.title ?? agThread?.title ?? grokThread?.title ?? facts.meta.title, model: facts.meta.model ?? grokThread?.model, effort: facts.meta.effort ?? grokThread?.effort, costUsd: facts.meta.costUsd, cwd: facts.meta.cwd ?? agThread?.cwd ?? grokThread?.cwd, turnOpen: facts.meta.turnOpen },
    };
  }

  turnsFor(provider: AgentProvider, sessionId: string): AgentTurn[] {
    const id = sessionId.toLowerCase();
    const all = [...this.ctx.providers.runner.running(), ...this.loggedTurns()];
    const seen = new Set<string>();
    return all
      .filter((t) => t.provider === provider && (t.sessionId?.toLowerCase() === id || t.targetSessionId?.toLowerCase() === id || t.id === sessionId))
      .filter((t) => {
        if (seen.has(t.id)) return false;
        seen.add(t.id);
        return true;
      })
      .sort((a, b) => b.startedAt.localeCompare(a.startedAt))
      .slice(0, 30);
  }

  getTurn(turnId: string): AgentTurn | undefined {
    return this.ctx.providers.runner.get(turnId) ?? this.loggedTurns().find((t) => t.id === turnId);
  }

  /** Model and reasoning choices for the pickers: documented aliases, models your sessions used, and config defaults. */
  options(): AgentOptions {
    const seen: Record<AgentProvider, Map<string, number>> = { claude: new Map(), codex: new Map(), antigravity: new Map(), grok: new Map(), cursor: new Map(), opencode: new Map(), local: new Map() };
    for (const f of [...listClaudeFiles(this.dirs).slice(0, 80), ...listCodexFiles(this.dirs, 80)]) {
      const m = factsFor(f).meta.model;
      if (m && !m.startsWith('<')) seen[f.provider].set(m, (seen[f.provider].get(m) ?? 0) + 1);
    }
    const bySeen = (p: AgentProvider): AgentModelOption[] =>
      [...seen[p].entries()].sort((a, b) => b[1] - a[1]).map(([id]) => ({ id, label: modelLabel(id), source: 'seen' as const }));
    const dedupe = (xs: AgentModelOption[]) => xs.filter((x, i) => xs.findIndex((y) => y.id === x.id) === i);
    const codexCfg = this.codexDefaults();
    return {
      claude: {
        models: dedupe([...CLAUDE_ALIASES.map((id) => ({ id, label: `${id[0]!.toUpperCase()}${id.slice(1)} (latest)`, source: 'alias' as const })), ...bySeen('claude')]),
        efforts: EFFORTS.claude,
        how: 'claude --model <name> --effort <level>',
      },
      codex: {
        models: dedupe([...(codexCfg.model ? [{ id: codexCfg.model, label: modelLabel(codexCfg.model), source: 'config' as const }] : []), ...bySeen('codex')]),
        efforts: EFFORTS.codex,
        defaultModel: codexCfg.model,
        defaultEffort: codexCfg.effort,
        how: 'codex -m <name> -c model_reasoning_effort=<level>',
      },
    };
  }

  /** Only two top-level keys are read from Codex's config.toml; nothing else in it is parsed or returned (the one reader of
   * the owner's CLI defaults, managed/cli-defaults.ts, since 2026-11-13). */
  private codexDefaults(): { model?: string; effort?: string } {
    return codexConfigDefaults(path.join(path.dirname(this.dirs.codexSessions), 'config.toml'));
  }

  // ------------------------------------------------------------------ acting

  async send(provider: AgentProvider, sessionId: string, input: SendInput): Promise<AgentTurn> {
    return this.deliver(provider, sessionId, input, { provenance: { kind: 'user' } });
  }

  /**
   * Every message Agentic OS sends into an existing session goes through here: a direct message from the composer (the
   * user's own words), or a confirmed handoff or follow-up from the outbox (orchestration/service.ts), which passes the
   * slot it waited for and says whose words they are. The checks are the same either way, and they run again at the
   * moment of sending: the session's current send options, its permissions, and Claude's live messaging address.
   */
  async deliver(provider: AgentProvider, sessionId: string, input: SendInput, opts: { provenance: Provenance; reviewTarget?: (agent: AgentSummary, peerEpoch?: string) => void; dispatchId?: string; admitted?: Release; hooks?: TurnHooks; fresh?: boolean }): Promise<AgentTurn> {
    try { this.managed?.assertExecution(); } catch (error) { opts.admitted?.(); throw error; }
    const managed = this.managed?.find(provider, sessionId);
    if (managed) {
      if (opts.reviewTarget) throw badRequest('The conversation is now managed. Review a new card.');
      if (!opts.dispatchId) { opts.admitted?.(); throw badRequest('Use the managed message endpoint with a stable idempotency key.'); }
      return this.managed!.delivery(managed.id, deliveredText('continue', opts.provenance, input.text), opts.dispatchId, opts);
    }
    let admitted = opts.admitted;
    try {
      const agent = await this.get(provider, sessionId, { fresh: opts.fresh });
      const usesPeer = provider === 'claude' && input.mode === 'queue';
      opts.reviewTarget?.(agent, usesPeer ? this.peerEpoch(sessionId) : undefined);
      this.managed?.assertExecution(agent.cwd);
      const externalCli = provider === 'grok' || provider === 'antigravity';
      const reviewedCli = externalCli && opts.provenance.kind === 'reviewed-agent' && !!opts.reviewTarget && input.confirmed && input.mode === 'continue';
      const opt = externalCli ? (reviewedCli ? agent.nativeResume : undefined) : agent.send.find((o) => o.mode === input.mode);
      if (!opt) throw badRequest(agent.sendBlockedReason ?? `This conversation can't take a "${input.mode}" message right now.`);
      const permission: AgentPermission = opt.permissions.length ? input.permission : 'read-only';
      if (opt.permissions.length && !opt.permissions.includes(permission)) throw badRequest(`"${permission}" isn't available for this conversation.`);
      if ((permission !== 'read-only' || input.mode !== 'continue') && !input.confirmed) throw Object.assign(new Error('This message needs your explicit confirmation.'), { code: 'CONFIRM_REQUIRED' });
      checkEffort(provider, input.effort);
      if (permission !== 'read-only' && input.mode !== 'queue' && agent.cwd) await this.checkExternalWriters(agent.cwd, agent.key, input.allowExternalWriters);
      if (reviewedCli) {
        if (!this.ctx.config.providers.allowManagedSessions) throw Object.assign(new Error('Agent turns are disabled in config (providers.allowManagedSessions).'), { code: 'UNSUPPORTED' });
        if (input.permission !== 'read-only' || input.model || input.effort) throw badRequest('The native CLI uses its own headless permissions and model.');
      } else await this.ensureProvider(provider);
      const current = opts.reviewTarget ? await this.get(provider, sessionId, { fresh: true }) : agent;
      // a relayed Claude message goes to the address Claude Code's registry gives for the live session right now
      const peer = usesPeer ? this.claudePeers().get(agent.sessionId.toLowerCase()) : undefined, relayTo = peer?.address;
      if (opts.reviewTarget) opts.reviewTarget(current, peer ? claudePeerEpoch(peer) : undefined);
      let nativeCli;
      if (reviewedCli) {
        if (current.managedId || !current.nativeResume || !current.cwd) throw badRequest('The native conversation changed. Review a new card.');
        this.managed?.assertExecution(current.cwd);
        const activity = Date.parse(current.lastActivityAt ?? '');
        if (current.state === 'working' || current.turn || this.ctx.providers.runner.runningFor(provider, current.sessionId) ||
            !Number.isFinite(activity) || Date.now() - activity < NATIVE_QUIET_MS) {
          throw Object.assign(new Error(NATIVE_BUSY), { code: 'CONFLICT' });
        }
        const file = this.nativeResumeFiles.get(current);
        if (!file) throw badRequest('The original native transcript is unavailable. Review a new card when it returns.');
        nativeCli = { route: current.nativeResume.route, file };
      }
      if (provider === 'claude' && input.mode === 'queue' && !relayTo) throw badRequest('This conversation isn\'t open anywhere right now, so there\'s nothing to send to. Open it in the Claude app first.');
      // the relay runs in the conversation's own permission mode, so Claude Code passes the message straight in
      const relayMode = relayTo ? relayPermissionMode(current.permissionMode) : undefined;
      // A handoff always opens with its fixed header, which the owner cannot edit away. The relay adds it for a live Claude
      // conversation (runner.ts); on every other route the text carries it here. The user's own words go as typed.
      const message = relayTo ? input.text : deliveredText(input.mode === 'queue' ? 'queue' : 'continue', opts.provenance, input.text);
      const handoff = opts.provenance.kind === 'handoff';
      const runner = this.ctx.providers.runner;
      let finishNative: ((turn: AgentTurn) => void) | undefined;
      const receipt = nativeCli ? new Promise<AgentTurn>(resolve => { finishNative = resolve; }) : undefined;
      const turn = runner.start(
        { provider, kind: input.mode, targetSessionId: agent.sessionId, cwd: (nativeCli ? current : agent).cwd ?? '', message, permission, model: input.model, effort: input.effort, projectId: agent.projectId, relayTo, relayMode, provenance: opts.provenance, dispatchId: opts.dispatchId, nativeCli },
        {
          onSession: (t) => {
            this.recordSession(t, agent);
            opts.hooks?.onSession?.(t);
          },
          onExit: (t) => {
            try {
              this.finishTurn(t);
              opts.hooks?.onExit?.(t);
            } finally { finishNative?.(t); }
          },
        },
        admitted,
      );
      admitted = undefined; // the runner holds it now, and gives it back when the turn ends
      this.logTurn(turn);
      const how = [input.mode === 'queue' && provider === 'claude' ? `relayed in ${relayMode ?? 'manual'} mode` : input.mode, input.mode === 'queue' ? "the session's own permissions" : permission, input.mode === 'queue' ? undefined : input.model, input.mode === 'queue' ? undefined : input.effort].filter(Boolean).join(', ');
      this.ctx.store.appendEvent({
        type: handoff ? 'agent.handoff' : 'agent.message',
        entityType: 'session',
        entityId: agent.key,
        projectId: agent.projectId,
        // a handoff is assembled by Agentic OS from another agent's work: it is never recorded as the user's own message
        actor: opts.provenance.kind === 'reviewed-agent' ? { kind: 'system', name: opts.provenance.label } : handoff ? { kind: 'system', name: 'Lattice Aspect (handoff the user confirmed)' } : { kind: 'user', name: 'user' },
        summary: `${handoff ? 'Handoff' : 'Message'} ${nativeCli ? 'submitted for' : 'sent to'} ${label(provider)} session ${agent.sessionId.slice(0, 8)} (${how})`,
        payload: { turnId: turn.id, ...(opts.dispatchId ? { dispatchId: opts.dispatchId } : {}) },
      });
      return receipt ?? turn;
    } finally {
      admitted?.();
    }
  }

  /** A Claude session's live-process epoch: changes when its process or messaging address does. The address itself stays here. */
  peerEpoch(sessionId: string): string | undefined {
    const p = this.claudePeers().get(sessionId.toLowerCase());
    return p ? claudePeerEpoch(p) : undefined;
  }

  /** The transcript file of a session, for read-only observation (orchestration/observe.ts). Never sent to the browser. */
  transcriptFile(provider: AgentProvider, sessionId: string): string | undefined {
    const managed = this.managed?.find(provider, sessionId);
    return findTranscript(this.dirs, provider, managed?.binding.nativeId ?? sessionId);
  }

  /**
   * The transcript file of every session the list can show, by the key the list gives it (a managed session's native
   * transcript under its managed key), from the same walk the list makes through fs.promises, so it never holds the loop
   * (upgrade plan 2.5: the digest and the search inside conversations). Read only; never sent to the browser.
   */
  async transcriptIndex(): Promise<Map<string, TranscriptFile>> {
    const out = new Map<string, TranscriptFile>();
    for (const f of await listClaudeFilesAsync(this.dirs)) out.set(`${f.provider}:${f.sessionId}`, f);
    for (const f of await listCodexFilesAsync(this.dirs, 150)) out.set(`${f.provider}:${f.sessionId}`, f);
    for (const t of readAntigravityThreads(this.dirs.antigravity)) {
      if (t.transcriptFile && t.transcriptMtimeMs !== undefined && t.transcriptSize !== undefined) {
        out.set(`antigravity:${t.id}`, { provider: 'antigravity', sessionId: t.id, file: t.transcriptFile, mtimeMs: t.transcriptMtimeMs, size: t.transcriptSize });
      }
    }
    for (const t of readGrokThreads(this.dirs.grokSessions)) {
      if (t.transcriptFile && t.transcriptMtimeMs !== undefined && t.transcriptSize !== undefined) {
        out.set(`grok:${t.id}`, { provider: 'grok', sessionId: t.id, file: t.transcriptFile, mtimeMs: t.transcriptMtimeMs, size: t.transcriptSize });
      }
    }
    for (const s of this.managed?.all() ?? []) {
      const native = s.binding.nativeId;
      const nativeKey = native ? [`${s.provider}:${native}`, `${s.provider}:${native.toLowerCase()}`].find((k) => out.has(k)) : undefined;
      if (!nativeKey) continue;
      out.set(s.key, out.get(nativeKey)!);
      out.delete(nativeKey);
    }
    return out;
  }

  async checkManagedWriter(cwd: string, nativeId: string | undefined, provider: AgentProvider, writes: boolean, signal?: AbortSignal, own?: () => readonly number[]): Promise<void> {
    if (nativeId) {
      // Claude's live list (`claude agents --json --all`, a Claude start) is read only for a Claude session, the one whose
      // check reads it: another runtime's resumed send no longer waits for a Claude start it does not use (package G)
      if (provider === 'claude') {
        const live = await this.claudeLive(true);
        if (!live.ok) throw Object.assign(new Error('Claude writer ownership cannot be checked. No continuation was sent.'), { code: 'UNAVAILABLE' });
        // own: the processes of Agentic OS's own runtime of this session, read after the list came back (2026-11-13). Since
        // the checks run beside the runtime's start, and for a runtime started ahead of a send, Claude's list can name that
        // runtime itself: it is no other runtime holding the session. An entry with no process id is never left out.
        const mine = own?.() ?? [];
        if (live.sessions.some((s) => s.sessionId === nativeId && !(s.pid !== undefined && mine.includes(s.pid)))) throw Object.assign(new Error('The native session is open in another runtime. Managed continuation refused.'), { code: 'CONFLICT' });
      }
      const file = findTranscript(this.dirs, provider, nativeId);
      if (file) {
        const st = fs.statSync(file), facts = factsFor({ provider, sessionId: nativeId, file, mtimeMs: st.mtimeMs, size: st.size });
        const recovery = this.managed?.find(provider, nativeId)?.recovery;
        const reconciled = recovery?.historyVersion && recovery.historyVersion === this.managedHistoryVersion(provider, nativeId) && (recovery.source === 'provider' || recovery.source === 'user' && ['released', 'attested'].includes(this.managed?.custody.get(this.managed.find(provider, nativeId)!.id)?.state ?? ''));
        if (facts.meta.turnOpen && !reconciled) throw Object.assign(new Error('Native history reports an open turn. Reconcile ownership before continuing.'), { code: 'CONFLICT' });
      }
    }
    if (writes) await this.checkExternalWriters(cwd, `${provider}:${nativeId ?? ''}`, false, signal);
  }

  /** Binds an observed terminal native outcome to the exact unchanged rollout tail, without rewriting that file. */
  managedHistoryVersion(provider: AgentProvider, nativeId: string): string | undefined {
    const file = findTranscript(this.dirs, provider, nativeId); if (!file) return undefined;
    const fd = fs.openSync(file, 'r');
    try {
      const st = fs.fstatSync(fd), bytes = Buffer.alloc(Math.min(st.size, 64 * 1024));
      fs.readSync(fd, bytes, 0, bytes.length, Math.max(0, st.size - bytes.length));
      return sha256Text(`${file}\0${st.size}\0${st.mtimeMs}\0${bytes.toString('base64')}`);
    } finally { fs.closeSync(fd); }
  }

  /**
   * The agent list with what each transcript's end shows (open tool calls, errors, stops, the last words), for the
   * attention list. Read from the same cached facts as the list; nothing is launched.
   */
  async attentionFacts(): Promise<{ agents: AgentSummary[]; facts: Map<string, FileFacts>; claudeLive: { ok: boolean; error?: string; absent?: boolean }; turns: AgentTurn[] }> {
    const list = await this.list();
    return { agents: list.agents, facts: new Map(this.factsByKey), claudeLive: list.claudeLive, turns: this.loggedTurns() };
  }

  /** The transcript facts the last list read, without reading the list again (no CLI is run, no folder is walked). */
  knownFacts(): Map<string, FileFacts> {
    return new Map(this.factsByKey);
  }

  /** The sessions the last list held and when it was read, without reading the list again (the pause control's list of
   * observed sessions, upgrade plan 1.2). `at` is 0 until a list has been read. */
  knownAgents(): { at: number; agents: AgentSummary[] } {
    return { at: this.factsAt, agents: [...this.summaryByKey.values()] };
  }

  /**
   * Agents started elsewhere that look like they are changing files in the same repository: working now, or edited a
   * file there in the last quarter hour. Agentic OS cannot lock them, so it says so and asks before adding a writer.
   */
  async externalWriters(cwd: string, exclude?: string, signal?: AbortSignal): Promise<string[]> {
    const root = await writerRootEvidence(cwd, { signal }) ?? cwd;
    const out: string[] = [];
    for (const [key, entry] of this.factsByKey) {
      if (key === exclude) continue;
      const a = this.summaryByKey.get(key);
      if (!a || a.origin === 'agentic-os' || a.turn) continue;
      const inRepo = (!!a.cwd && isWithinRoot(a.cwd, root)) || (entry.paths ?? []).filter((p) => isWithinRoot(p, root)).length >= 2;
      if (!inRepo) continue;
      const write = entry.tail?.write?.at ? Date.now() - Date.parse(entry.tail.write.at) < 15 * 60_000 : false;
      if (a.state === 'working' || write) out.push(`${a.title} (${label(a.provider)}${a.state === 'working' ? ', working now' : ''}${write ? `, edited files ${Math.max(1, Math.round((Date.now() - Date.parse(entry.tail!.write!.at!)) / 60_000))} min ago` : ''})`);
    }
    return out.slice(0, 6);
  }

  private async checkExternalWriters(cwd: string, self: string, allowed: boolean | undefined, signal?: AbortSignal): Promise<void> {
    if (allowed) return;
    // the check reads the newest list's facts; look again when they are more than a few seconds old
    if (Date.now() - this.factsAt > 5000) await this.list();
    const writers = await this.externalWriters(cwd, self, signal);
    if (writers.length) throw Object.assign(new Error('Other agents seem to be changing files in this repository. The app can\'t stop agents started elsewhere. Confirm to add another agent that edits anyway.'), { code: 'EXTERNAL_WRITERS', issues: writers });
  }

  async startNew(input: { provider: AgentProvider; projectId: string; text: string; permission: AgentPermission; model?: string; effort?: string; confirmed?: boolean; allowExternalWriters?: boolean }): Promise<AgentTurn> {
    const project = this.ctx.store.state.projects.find((p) => p.id === input.projectId);
    if (!project) throw notFound('Project');
    if (!project.rootPath || !fs.existsSync(project.rootPath)) throw badRequest(`${project.name} has no folder on this PC to run an agent in.`);
    if (!PERMISSIONS[input.provider].includes(input.permission)) throw badRequest(`"${input.permission}" is not available for ${label(input.provider)}.`);
    if (input.permission !== 'read-only' && !input.confirmed) throw Object.assign(new Error('Starting an agent that may change files needs your explicit confirmation.'), { code: 'CONFIRM_REQUIRED' });
    checkEffort(input.provider, input.effort);
    if (input.permission !== 'read-only') await this.checkExternalWriters(project.rootPath, '', input.allowExternalWriters);
    await this.ensureProvider(input.provider);
    const origin = { title: firstLine(input.text) ?? 'New agent', projectId: project.id };
    const turn = this.ctx.providers.runner.start(
      { provider: input.provider, kind: 'new', cwd: project.rootPath, message: input.text, permission: input.permission, model: input.model, effort: input.effort, projectId: project.id },
      { onSession: (t) => this.recordSession(t, origin), onExit: (t) => this.finishTurn(t) },
    );
    this.logTurn(turn);
    this.ctx.store.appendEvent({ type: 'agent.started', entityType: 'session', entityId: turn.id, projectId: project.id, actor: { kind: 'user', name: 'user' }, summary: `New ${label(input.provider)} agent started in ${project.name} (${[input.permission, input.model, input.effort].filter(Boolean).join(', ')})`, payload: { turnId: turn.id } });
    return turn;
  }

  stop(turnId: string): AgentTurn {
    const t = this.ctx.providers.runner.stop(turnId);
    if (!t) throw notFound('Running turn');
    this.ctx.store.appendEvent({ type: 'agent.stopped', entityType: 'session', entityId: turnId, projectId: t.projectId, actor: { kind: 'user', name: 'user' }, summary: `Stopped a Lattice Aspect turn in ${label(t.provider)} session ${(t.sessionId ?? t.id).slice(0, 8)}` });
    return t;
  }

  /** Open the session interactively in Windows Terminal (resume, or fork when it is live elsewhere). */
  async openTerminal(provider: AgentProvider, sessionId: string): Promise<{ command: string }> {
    this.managed?.assertExecution();
    const agent = await this.get(provider, sessionId);
    this.managed?.assertExecution(agent.cwd);
    if (this.managed?.find(provider, sessionId)) throw Object.assign(new Error('Managed runtime identities cannot be opened through legacy terminal execution.'), { code: 'CONFLICT' });
    const wt = this.windowsTerminal();
    if (!agent.canOpenTerminal || !wt || !agent.cwd) throw Object.assign(new Error('You can\'t open this conversation in a terminal on this PC.'), { code: 'UNSUPPORTED' });
    const bin = this.ctx.providers.resolve(provider);
    if (!bin) throw Object.assign(new Error(`${label(provider)} CLI not found`), { code: 'UNAVAILABLE' });
    const forkLive = provider === 'claude' && (agent.state === 'working' || agent.state === 'idle') && agent.stateSource === 'claude-cli';
    const args = provider === 'claude' ? ['--resume', agent.sessionId, ...(forkLive ? ['--fork-session'] : [])] : ['resume', agent.sessionId];
    const child = spawn(wt, ['-d', agent.cwd, bin.path, ...(bin.prefixArgs ?? []), ...args], { detached: true, stdio: 'ignore', windowsHide: false, env: childEnv() });
    child.on('error', () => undefined);
    child.unref();
    this.ctx.store.appendEvent({ type: 'agent.terminal', entityType: 'session', entityId: agent.key, projectId: agent.projectId, actor: { kind: 'user', name: 'user' }, summary: `Opened ${label(provider)} session ${agent.sessionId.slice(0, 8)} in a terminal${forkLive ? ' as a fork' : ''}` });
    return { command: agent.terminalCommand ?? '' };
  }

  // ------------------------------------------------------------------ internals

  private listContext(liveSessions: ClaudeLiveSession[]) {
    return this.contextFrom(liveSessions, { app: this.appSessions(), wt: !!this.windowsTerminal() });
  }

  /** listContext for the list's scan: the Claude app's index and the Windows Terminal lookup are read without blocking. */
  private async listContextAsync(liveSessions: ClaudeLiveSession[]) {
    const roots = this.dirs.claudeApp === undefined ? [] : ([] as string[]).concat(this.dirs.claudeApp);
    const indexes: AppConversation[][] = [];
    for (const root of roots) indexes.push(await readAppIndexAsync(root));
    return this.contextFrom(liveSessions, { app: appSessionMap(indexes.flat()), wt: !!(await this.windowsTerminalAsync()) });
  }

  private contextFrom(liveSessions: ClaudeLiveSession[], read: { app: Map<string, AppMatch>; wt: boolean }) {
    const liveById = new Map(liveSessions.map((s) => [s.sessionId.toLowerCase(), s]));
    const records = this.ctx.store.state.sessions;
    const linked = new Set(records.filter((r) => r.providerSessionId).map((r) => `${r.provider}:${r.providerSessionId!.toLowerCase()}`));
    const running = this.ctx.providers.runner.running();
    const runningKeys = new Set(running.flatMap((t) => [t.sessionId, t.targetSessionId].filter((x): x is string => !!x).map((id) => `${t.provider}:${id.toLowerCase()}`)));
    const logged = this.loggedTurns();
    const touched = new Set(logged.flatMap((t) => [t.sessionId, t.targetSessionId].filter((x): x is string => !!x).map((id) => `${t.provider}:${id.toLowerCase()}`)));
    const started = new Set(logged.filter((t) => t.kind === 'new' || t.kind === 'fork').map((t) => (t.sessionId ? `${t.provider}:${t.sessionId.toLowerCase()}` : '')));
    const verifiedKinds = new Set(logged.filter((t) => t.state === 'done').map((t) => `${t.provider}:${t.kind}`));
    if (this.ctx.providers.isVerified('claude', 'start-session')) verifiedKinds.add('claude:new');
    if (this.ctx.providers.isVerified('codex', 'start-session')) verifiedKinds.add('codex:new');
    if (this.ctx.providers.isVerified('claude', 'send-message')) verifiedKinds.add('claude:continue');
    if (this.ctx.providers.isVerified('codex', 'send-message')) verifiedKinds.add('codex:continue');
    return { liveById, records, linked, running, runningKeys, touched, started, verifiedKinds, names: codexThreadNames(this.dirs), app: read.app, codexApp: this.codexThreads(), peers: this.claudePeers(), wt: read.wt };
  }

  /** Session id → the live Claude session's messaging address, from Claude Code's own registry (read-only). */
  private claudePeers(): Map<string, ClaudePeer> {
    return readClaudeRegistry(this.dirs.claudeSessions);
  }

  /** Claude Code session id → its Claude app conversation, from the app's own index (read-only; six fields only). */
  private appSessions(): Map<string, AppMatch> {
    const roots = this.dirs.claudeApp === undefined ? [] : ([] as string[]).concat(this.dirs.claudeApp);
    return appSessionMap(roots.flatMap((root) => readAppIndex(root)));
  }

  /** Codex thread id → the thread as the Codex app lists it, from Codex's own index beside its sessions (read-only). */
  private codexThreads(): Map<string, CodexAppThread> {
    return readCodexIndex(path.dirname(this.dirs.codexSessions));
  }

  private summarize(f: TranscriptFile, facts: FileFacts, c: ReturnType<AgentService['listContext']>): AgentSummary {
    const key = `${f.provider}:${f.sessionId}`;
    const ls = f.provider === 'claude' ? c.liveById.get(f.sessionId) : undefined;
    const recs = c.records.filter((r) => r.provider === f.provider && r.providerSessionId?.toLowerCase() === f.sessionId);
    const turn = c.running.find((t) => t.provider === f.provider && (t.sessionId?.toLowerCase() === f.sessionId || t.targetSessionId?.toLowerCase() === f.sessionId));
    const cwd = facts.meta.cwd ?? ls?.cwd ?? recs.find((r) => r.cwd)?.cwd;
    const age = Date.now() - f.mtimeMs;
    let state: AgentState;
    let stateSource: AgentSummary['stateSource'];
    if (turn) [state, stateSource] = ['working', 'agentic-os'];
    else if (ls) [state, stateSource] = [liveState(ls.status), 'claude-cli'];
    else if (f.provider === 'codex' && facts.meta.turnOpen && age < 20 * 60 * 1000) [state, stateSource] = ['working', 'transcript'];
    else [state, stateSource] = [age < (f.provider === 'codex' ? 10 : 2) * 60 * 1000 ? 'active' : 'ended', 'file-activity'];
    const managed = recs.some((r) => r.source === 'managed') || c.started.has(key);
    const app = f.provider === 'claude' ? c.app.get(f.sessionId.toLowerCase()) : undefined;
    const codexApp = f.provider === 'codex' ? c.codexApp.get(f.sessionId.toLowerCase()) : undefined;
    const title = (f.provider === 'codex' ? c.names.get(f.sessionId) : undefined) ?? appTitle(app) ?? codexApp?.title ?? facts.meta.title ?? ls?.name ?? recs.find((r) => r.title)?.title ?? firstLine(facts.meta.firstUserText) ?? `${label(f.provider)} session ${f.sessionId.slice(0, 8)}`;
    const summary: AgentSummary = {
      key,
      provider: f.provider,
      sessionId: f.sessionId,
      title,
      cwd,
      projectId: recs.find((r) => r.projectId)?.projectId ?? this.projectFor(cwd) ?? this.projectForPaths(facts.paths),
      origin: managed ? 'agentic-os' : originOf(f.provider, facts, ls),
      state,
      stateSource,
      pid: ls?.pid ?? turn?.pid,
      startedAt: facts.meta.startedAt ?? (ls?.startedAt ? ls.startedAt : undefined),
      lastActivityAt: new Date(f.mtimeMs).toISOString(),
      model: facts.meta.model,
      effort: facts.meta.effort,
      sandbox: facts.meta.sandbox,
      approval: facts.meta.approval,
      ...(f.provider === 'claude' && facts.meta.permissionMode ? { permissionMode: facts.meta.permissionMode } : {}),
      costUsd: facts.meta.costUsd,
      preview: facts.preview,
      turn,
      send: [],
      canOpenTerminal: false,
      app: appSummary(app) ?? codexAppSummary(codexApp),
    };
    return this.withActions(summary, c, !!ls && (state === 'working' || state === 'idle'));
  }

  private summarizeAntigravity(t: AntigravityThread, facts: FileFacts | undefined, c: ReturnType<AgentService['listContext']>): AgentSummary {
    const key = `antigravity:${t.id}`;
    const { state, stateSource } = antigravityState(t);
    const lastMs = Math.max(t.lastModifiedAt ? Date.parse(t.lastModifiedAt) : 0, t.lastUserInputAt ? Date.parse(t.lastUserInputAt) : 0, t.transcriptMtimeMs ?? 0);
    const title = t.title ?? firstLine(facts?.meta.firstUserText) ?? `Gemini session ${t.id.slice(0, 8)}`;
    const summary: AgentSummary = {
      key,
      provider: 'antigravity',
      sessionId: t.id,
      title,
      cwd: t.cwd,
      projectId: this.projectFor(t.cwd) ?? this.projectFor(t.repoRoot) ?? this.projectForMany(t.workspacePaths) ?? this.projectForPaths(facts?.paths),
      origin: t.origin,
      state,
      stateSource,
      startedAt: facts?.meta.startedAt ?? t.lastUserInputAt,
      lastActivityAt: lastMs > 0 ? new Date(lastMs).toISOString() : t.lastModifiedAt,
      model: facts?.meta.model,
      preview: facts?.preview,
      send: [],
      canOpenTerminal: false,
    };
    return this.withActions(summary, c, false, t.transcriptFile);
  }

  private summarizeGrok(t: GrokThread, facts: FileFacts | undefined, c: ReturnType<AgentService['listContext']>): AgentSummary {
    const key = `grok:${t.id}`;
    const { state, stateSource } = grokState(t);
    const lastMs = Math.max(t.lastActivityAt ? Date.parse(t.lastActivityAt) : 0, t.transcriptMtimeMs ?? 0);
    const title = t.title ?? firstLine(facts?.meta.firstUserText) ?? `Grok session ${t.id.slice(0, 8)}`;
    const summary: AgentSummary = {
      key,
      provider: 'grok',
      sessionId: t.id,
      title,
      cwd: t.cwd,
      projectId: this.projectFor(t.cwd) ?? this.projectFor(t.repoRoot) ?? this.projectForPaths(facts?.paths),
      origin: t.cliOrigin ? 'grok-cli' : 'unknown',
      state,
      stateSource,
      startedAt: t.startedAt ?? facts?.meta.startedAt,
      lastActivityAt: lastMs > 0 ? new Date(lastMs).toISOString() : t.lastActivityAt,
      model: t.model ?? facts?.meta.model,
      effort: t.effort ?? facts?.meta.effort,
      sandbox: t.sandbox,
      preview: facts?.preview,
      send: [],
      canOpenTerminal: false,
    };
    return this.withActions(summary, c, false, t.transcriptFile);
  }

  private summarizeLiveOnly(s: ClaudeLiveSession, c: ReturnType<AgentService['listContext']>): AgentSummary {
    const id = s.sessionId.toLowerCase();
    const recs = c.records.filter((r) => r.provider === 'claude' && r.providerSessionId?.toLowerCase() === id);
    const app = c.app.get(id);
    const summary: AgentSummary = {
      key: `claude:${id}`,
      provider: 'claude',
      sessionId: id,
      title: appTitle(app) ?? s.name ?? recs.find((r) => r.title)?.title ?? `Claude session ${id.slice(0, 8)}`,
      cwd: s.cwd,
      projectId: recs.find((r) => r.projectId)?.projectId ?? this.projectFor(s.cwd),
      origin: s.kind === 'background' ? 'claude-background' : 'unknown',
      state: liveState(s.status),
      stateSource: 'claude-cli',
      pid: s.pid,
      startedAt: s.startedAt,
      lastActivityAt: s.startedAt,
      send: [],
      canOpenTerminal: false,
      app: appSummary(app),
    };
    return this.withActions(summary, c, true);
  }

  private summarizePending(t: AgentTurn, c: ReturnType<AgentService['listContext']>): AgentSummary {
    const summary: AgentSummary = {
      key: `${t.provider}:${t.sessionId ?? t.id}`,
      provider: t.provider,
      sessionId: t.sessionId ?? t.id,
      title: t.kind === 'new' ? (firstLine(t.message) ?? 'New agent') : `${t.kind === 'fork' ? 'Fork' : 'Turn'} starting`,
      cwd: t.cwd,
      projectId: t.projectId ?? this.projectFor(t.cwd),
      origin: 'agentic-os',
      state: 'working',
      stateSource: 'agentic-os',
      pid: t.pid,
      startedAt: t.startedAt,
      lastActivityAt: t.startedAt,
      preview: { role: 'user', kind: 'text', text: firstLine(t.message) ?? '', at: t.startedAt },
      turn: t,
      send: [],
      sendBlockedReason: 'The agent is starting. Its conversation appears as soon as it\'s ready.',
      canOpenTerminal: false,
    };
    void c;
    return this.withMemberships(summary);
  }

  /** Observed membership first, then manual associations: the one resolver Projects, Agents and Canvas share. */
  private withMemberships(a: AgentSummary): AgentSummary {
    const manual = this.membership?.(a.key) ?? [];
    const memberships = resolveMemberships(a.projectId, manual);
    if (memberships.length) a.memberships = memberships;
    return a;
  }

  /** What the user may do with a session, decided by where it lives and what is running in it. */
  private withActions(a: AgentSummary, c: ReturnType<AgentService['listContext']>, liveElsewhere: boolean, nativeTranscript?: string): AgentSummary {
    this.withMemberships(a);
    const cwdOk = !!a.cwd && fs.existsSync(a.cwd);
    const status = (kind: string): AgentSendOption['status'] => (c.verifiedKinds.has(`${a.provider}:${kind}`) ? 'verified' : 'implemented-unverified');
    // A live Claude session (the Claude app's open conversations included) can take a message in place through Claude
    // Code's own cross-session messaging. A one-off relay sends it (run from Agentic OS on 2026-10-02 with the owner’s OK).
    // The relay runs in a folder of its own, so it is offered even when the session's folder cannot be reached from here.
    const peer = a.provider === 'claude' && liveElsewhere && (!a.app || a.app.current) ? c.peers.get(a.sessionId.toLowerCase()) : undefined;
    const where = a.app ? 'the conversation the Claude app shows' : 'the conversation where it runs';
    const relay: AgentSendOption | undefined = peer
      ? { mode: 'queue', label: 'Send into the conversation', detail: `Passes your message to the open conversation through Claude Code. It runs straight away if the conversation is idle, or after its current reply, in ${where}, with that conversation's permissions, not Lattice Aspect's. ${a.permissionMode ? `It runs in that conversation's permission mode (${modeLabel(a.permissionMode)}), so Claude Code passes it straight in rather than holding it for your approval.` : "Claude Code may hold it for your approval first, for example when that conversation uses a different permission mode."} It's marked as from you, sent by the app, and starts with a note asking Claude to quote it at the start of its reply, because the Claude app only shows passed-on messages inside Claude's thinking. Passing it on uses one small model reply.`, status: status('queue'), permissions: [] }
      : undefined;
    if (a.turn) a.sendBlockedReason = 'A reply started here is running in this conversation. Wait for it to finish or stop it.';
    else if (a.provider === 'antigravity' || a.provider === 'grok' || a.provider === 'cursor') {
      a.send = [];
      let binding: string | undefined;
      const route = a.origin === 'grok-cli' ? 'grok-cli-resume' : a.origin === 'antigravity-cli' ? 'antigravity-cli-resume' : undefined;
      if (route && cwdOk && nativeTranscript) try {
        const file = fs.lstatSync(nativeTranscript, { bigint: true });
        if (file.isFile()) binding = sha256Text(JSON.stringify([nativeTranscript, String(file.dev), String(file.ino), String(file.birthtimeNs), fs.realpathSync.native(a.cwd!)]));
      } catch { /* no writable route without the original transcript and folder */ }
      if (route && binding && nativeTranscript) {
        const terminal = route === 'grok-cli-resume'
          ? 'Keep any open Grok terminal idle during approval. After delivery, reopen the conversation before continuing in that terminal. It may still have the earlier history.'
          : 'An open terminal may need reopening or reloading to show the message.';
        a.nativeResume = {
          route, binding, mode: 'continue', label: route === 'grok-cli-resume' ? 'Continue the original Grok CLI conversation in Plan mode' : 'Continue the original CLI conversation',
          detail: terminal + ' The app checks recent activity and may miss a reply that has gone quiet. The AI tool applies its own approval settings.',
          status: 'implemented-unverified', permissions: ['read-only'],
        };
        this.nativeResumeFiles.set(a, nativeTranscript);
      }
      a.sendBlockedReason =
        a.origin === 'antigravity-desktop'
          ? 'This thread is read-only here. Importing it into the CLI copies its history. Reply in the original thread in the Antigravity app.'
          : a.nativeResume ? 'Use an agent’s message review card to send to this CLI conversation.'
            : route ? 'The original folder or conversation file isn\'t available. Reply where the conversation started.'
              : a.provider === 'grok' || a.provider === 'antigravity'
                ? a.provider === 'grok' ? 'This conversation’s CLI origin could not be verified. For a Grok terminal conversation, open the original session in the Grok CLI, let it become idle, and try again.'
                  : 'This conversation’s CLI origin could not be verified. Reply in the app or terminal where it started.'
                : 'This conversation is read-only here.';
    } else if (!cwdOk && a.provider === 'claude') {
      a.send = relay ? [relay] : [];
      const folder = inClaudeAppStorage(a.cwd) ? "This conversation's folder is in the Claude app's private storage, which only the Claude app can open" : "This conversation's folder isn't available on this PC";
      a.sendBlockedReason = `${folder}, so it can't be continued or copied here.${relay ? ' You can still send a message into it.' : ''}${a.app ? ' Continue it in the Claude app.' : ''}`;
    } else if (!cwdOk) a.sendBlockedReason = "This conversation's folder isn't available on this PC.";
    else if (a.provider === 'claude') {
      const fork: AgentSendOption = { mode: 'fork', label: 'Copy into a new conversation', detail: "Starts a new Claude conversation with this conversation's history. Its replies appear here in Lattice Aspect. The original conversation doesn't change, wherever it's open.", status: status('fork'), permissions: PERMISSIONS.claude };
      const cont: AgentSendOption = { mode: 'continue', label: 'Continue this conversation', detail: 'Sends your message as the next message in this conversation, in the background, in its own folder.', status: status('continue'), permissions: PERMISSIONS.claude };
      if (a.app) {
        // The app keeps its own record of where the conversation is up to, so a headless turn added here could be skipped
        // or split off when the app next resumes it. It continues in the app, or takes a relayed message while it is open;
        // forking stays a deliberate choice.
        a.send = relay ? [relay, fork] : [fork];
        a.sendBlockedReason = `${a.app.current ? 'This conversation lives in the Claude app' : 'This is an earlier part of a conversation that lives in the Claude app'}, so it is not continued headless here. Continue it in the app${relay ? ', send a message into it' : ''}, or fork it on purpose.`;
      } else if (liveElsewhere) {
        a.send = relay ? [relay, fork] : [fork];
        a.sendBlockedReason = `This conversation is open in another app, so it isn't continued in the background here. ${relay ? 'Send a message into it, copy it into a new conversation' : 'Copy it into a new conversation'}, or reply in the app where it runs.`;
      } else a.send = [cont, fork];
    } else {
      // Run for real on 2026-10-02 with the owner’s OK: Codex's daemon started the turn at once in the idle thread, it showed
      // in the Codex app, and it ran with the thread's own permissions (there, full access), not Agentic OS's read-only.
      const perms = codexPermissionsLabel(a.sandbox, a.approval);
      const queue: AgentSendOption = { mode: 'queue', label: 'Queue into the thread', detail: `Passes your message to Codex for this conversation. It runs straight away if the conversation is idle, or after its current reply, in the same conversation the Codex app shows. It runs with that conversation's permissions${perms ? `, last seen as ${perms}` : ''}, not Lattice Aspect's.`, status: status('queue'), permissions: [] };
      const cont: AgentSendOption = { mode: 'continue', label: 'Continue this thread', detail: 'Picks the conversation up in the background and sends your message as its next message.', status: status('continue'), permissions: PERMISSIONS.codex };
      if (a.app) {
        // The Codex app's daemon may hold this thread, so a headless exec would be a second writer to it. It continues
        // in the app; queueing goes through Codex's own daemon, which the app shares, and stays a deliberate choice.
        a.send = [queue];
        a.sendBlockedReason = 'This thread lives in the Codex app, so it is not resumed headless here. Continue it in the app, or queue a message on purpose.';
      } else {
        a.send = a.state === 'working' ? [queue] : [cont, queue];
        if (a.state === 'working') a.sendBlockedReason = 'This conversation is replying in another app, so your message can only wait in line.';
      }
    }
    // A conversation an app owns is resumed elsewhere only as a fork, and only on purpose: its command says so, and there
    // is no Terminal button for it. The app is where it continues.
    const forkOnly = a.provider === 'claude' && (liveElsewhere || !!a.app);
    if (managedOnly(a.provider)) { a.canOpenTerminal = false; return a; }
    a.terminalCommand = a.provider === 'claude' ? `claude --resume ${a.sessionId}${forkOnly ? ' --fork-session' : ''}` : `codex ${a.app ? 'fork' : 'resume'} ${a.sessionId}`;
    a.canOpenTerminal = c.wt && cwdOk && !a.cwd!.includes(';') && !a.turn && !a.app;
    try { this.managed?.assertExecution(a.cwd); } catch (error) { a.send = []; a.canOpenTerminal = false; a.sendBlockedReason = (error as Error).message; }
    return a;
  }

  private projectFor(cwd: string | undefined): string | undefined {
    if (!cwd) return undefined;
    let best: { id: string; len: number } | undefined;
    for (const p of this.ctx.store.state.projects) {
      if (!p.rootPath || p.archived) continue;
      if (isWithinRoot(cwd, p.rootPath) && (!best || p.rootPath.length > best.len)) best = { id: p.id, len: p.rootPath.length };
    }
    return best?.id;
  }

  private projectForMany(dirs: readonly string[]): string | undefined {
    for (const d of dirs) {
      const id = this.projectFor(d);
      if (id) return id;
    }
    return undefined;
  }

  /**
   * The project whose folder holds most of the files a session recently read, edited or ran commands in, for sessions
   * that run somewhere else (a Claude app conversation started in a general folder, say). Two mentions at least.
   */
  private projectForPaths(paths: string[] | undefined): string | undefined {
    if (!paths?.length) return undefined;
    const counts = new Map<string, number>();
    for (const p of paths) {
      const id = this.projectFor(p);
      if (id) counts.set(id, (counts.get(id) ?? 0) + 1);
    }
    let best: { id: string; n: number } | undefined;
    for (const [id, n] of counts) if (n >= 2 && (!best || n > best.n)) best = { id, n };
    return best?.id;
  }

  private claudeLive(fresh = false): Promise<ClaudeLiveAnswer> {
    const last = this.liveLast;
    if (!fresh && last && Date.now() - last.at < 8000) return Promise.resolve(last.answer);
    if (fresh) {
      // a writer check must not settle for a read that began before it asked
      const running = this.liveRead;
      return running ? running.then(() => this.startLiveRead()) : this.startLiveRead();
    }
    const read = this.liveRead ?? this.startLiveRead();
    return last ? Promise.resolve(last.answer) : read;
  }

  private startLiveRead(): Promise<ClaudeLiveAnswer> {
    const read: Promise<ClaudeLiveAnswer> = this.readClaudeLive().then((answer) => {
      const stamped = { ...answer, asOf: nowIso() };
      this.liveLast = { at: Date.now(), answer: stamped };
      if (this.liveRead === read) this.liveRead = undefined;
      return stamped;
    });
    this.liveRead = read;
    return read;
  }

  private readClaudeLive(): Promise<ClaudeLiveAnswer> {
    // set when the command had to run on this thread after all (its worker thread could not start): the list is kept,
    // and the answer's error text says so whether the read then worked or not
    let onThisThread = '';
    return (async (): Promise<ClaudeLiveAnswer> => {
      if (this.claudeLiveFn) return { ok: true, sessions: await this.claudeLiveFn() };
      // resolved without spawnSync (where.exe through spawn, cached a minute), since every list can come here
      const bin = await resolveBinaryAsync(this.ctx.config.providers.claudeBinary);
      // Claude Code never set up on this PC (the default binary name and no session on disk) is said as absent, not as a
      // fault; a named binary that is gone, or one that left sessions, still raises the alarm it always did
      if (!bin) return { ok: false, ...(claudeNeverSetUp(this.ctx.config.providers.claudeBinary, this.dirs) ? { absent: true } : {}), sessions: [], error: 'Claude CLI not found' };
      // started on a thread of its own (upgrade plan 0.2b): this thread no longer waits about 0.7 s inside spawn
      const r = await runCliOffThread(bin, ['agents', '--json', '--all'], { timeoutMs: 15000 });
      if (r.fallback) onThisThread = ` (${r.fallback})`;
      if (!r.ok) return { ok: false, sessions: [], error: ((r.stderr || r.stdout).trim().slice(0, 300) || 'claude agents failed') + onThisThread };
      const arr = JSON.parse(r.stdout) as any[];
      const sessions: ClaudeLiveSession[] = arr
        .filter((x) => typeof x?.sessionId === 'string' && SESSION_ID_RE.test(x.sessionId))
        .map((x) => ({ sessionId: x.sessionId.toLowerCase(), name: x.name, cwd: x.cwd, status: x.status, kind: x.kind, pid: x.pid, startedAt: typeof x.startedAt === 'number' ? new Date(x.startedAt).toISOString() : undefined }));
      return { ok: true, sessions, ...(r.fallback ? { error: r.fallback } : {}) };
    })().catch((e: Error) => ({ ok: false, sessions: [], error: e.message + onThisThread }));
  }

  private async ensureProvider(provider: AgentProvider): Promise<void> {
    if (!this.ctx.config.providers.allowManagedSessions) throw Object.assign(new Error('Agent turns are disabled in config (providers.allowManagedSessions).'), { code: 'UNSUPPORTED' });
    if (managedOnly(provider)) throw Object.assign(new Error(`${runtimeLabel(provider)} runs only as a managed agent.`), { code: 'UNSUPPORTED' });
    const st = await this.ctx.providers.status(provider);
    if (!st.available) throw Object.assign(new Error(`${st.displayName} is not available`), { code: 'UNAVAILABLE' });
  }

  private recordSession(t: AgentTurn, origin: { title: string; projectId?: string }): void {
    const provider = t.provider;
    if (!t.sessionId || (t.kind !== 'new' && t.kind !== 'fork') || managedOnly(provider)) return;
    const now = nowIso();
    this.ctx.store.mutate((s) => {
      if (s.sessions.some((r) => r.provider === t.provider && r.providerSessionId?.toLowerCase() === t.sessionId!.toLowerCase())) return;
      const rec: SessionRecord = {
        id: newId('ses'),
        provider,
        providerSessionId: t.sessionId,
        projectId: origin.projectId ?? t.projectId,
        title: t.kind === 'fork' ? `Fork of ${origin.title}` : origin.title,
        cwd: t.cwd,
        startedAt: t.startedAt,
        source: 'managed',
        observation: { kind: 'live-observed', observedAt: now, liveStatus: 'running' },
        notes: `Started by Lattice Aspect from the Agents view (${t.kind}, ${t.permission}) after an explicit user message`,
        createdAt: now,
        updatedAt: now,
      };
      s.sessions.push(rec);
    });
  }

  private finishTurn(t: AgentTurn): void {
    this.logTurn(t);
    if (t.state === 'done' && !managedOnly(t.provider)) {
      if (t.kind === 'new') this.ctx.providers.markVerified(t.provider, 'start-session', `agent turn ${t.id} started session ${t.sessionId ?? 'n/a'} at ${t.endedAt}`);
      if (t.kind === 'continue') this.ctx.providers.markVerified(t.provider, 'send-message', `agent turn ${t.id} continued session ${t.sessionId ?? 'n/a'} at ${t.endedAt}`);
    }
    this.ctx.store.mutate((s) => {
      const rec = s.sessions.find((r) => r.provider === t.provider && t.sessionId && r.providerSessionId?.toLowerCase() === t.sessionId.toLowerCase());
      if (rec) {
        rec.observation = { kind: 'recorded', observedAt: nowIso(), liveStatus: t.state };
        rec.updatedAt = nowIso();
      }
    });
    this.ctx.store.appendEvent({
      type: `agent.turn.${t.state}`,
      entityType: 'session',
      entityId: `${t.provider}:${t.sessionId ?? t.id}`,
      projectId: t.projectId,
      actor: { kind: 'agent', name: t.provider },
      summary: `${label(t.provider)} ${t.kind === 'queue' ? 'queue' : 'turn'} ${t.state}${t.costUsd !== undefined ? ` ($${t.costUsd.toFixed(2)})` : ''}${t.error ? `: ${t.error.slice(0, 160)}` : ''}`,
      payload: { turnId: t.id },
    });
  }

  private logTurn(t: AgentTurn): void {
    fs.mkdirSync(path.dirname(this.turnLog), { recursive: true });
    const rec = { ...t, message: t.message.length > 4000 ? `${t.message.slice(0, 4000)}…` : t.message, resultText: t.resultText && t.resultText.length > 4000 ? `${t.resultText.slice(0, 4000)}…` : t.resultText };
    fs.appendFileSync(this.turnLog, JSON.stringify(rec) + '\n', 'utf8');
  }

  /** Latest record of every turn in the log (a turn is logged when it starts and again when it ends). */
  private loggedTurns(): AgentTurn[] {
    let st: fs.Stats | undefined;
    try {
      st = fs.statSync(this.turnLog);
    } catch {
      return [];
    }
    if (this.logCache && this.logCache.mtimeMs === st.mtimeMs && this.logCache.size === st.size) return this.logCache.turns;
    const byId = new Map<string, AgentTurn>();
    for (const line of fs.readFileSync(this.turnLog, 'utf8').split('\n')) {
      if (!line.startsWith('{')) continue;
      try {
        const t = JSON.parse(line) as AgentTurn;
        if (t?.id) byId.set(t.id, t);
      } catch {
        // skip a bad line
      }
    }
    const turns = [...byId.values()].map((t) => (t.state === 'running' && !this.ctx.providers.runner.get(t.id) ? { ...t, state: 'failed' as const, error: t.error ?? 'Result unknown: Lattice Aspect stopped while this reply was running.' } : t));
    this.logCache = { mtimeMs: st.mtimeMs, size: st.size, turns };
    return turns;
  }

  private windowsTerminal(): string | undefined {
    if (process.platform !== 'win32') return undefined;
    if (this.wt && Date.now() - this.wt.at < 5 * 60_000) return this.wt.path;
    this.wt = { at: Date.now(), path: resolveBinary('wt')?.path };
    return this.wt.path;
  }

  /** windowsTerminal for the list's scan: the same five-minute answer, looked up without blocking (windowsTerminalOffThread). */
  private async windowsTerminalAsync(): Promise<string | undefined> {
    if (process.platform !== 'win32') return undefined;
    if (this.wt && Date.now() - this.wt.at < 5 * 60_000) return this.wt.path;
    const found = await windowsTerminalOffThread();
    this.wt = { at: Date.now(), path: found };
    return found;
  }
}

let wtLookup: { at: number; promise: Promise<string | undefined> } | undefined;

/**
 * Where Windows Terminal is, for the list's scan, with `where.exe` started on a thread of its own (runCliOffThread, as
 * `claude agents` is). Starting a process holds whichever thread calls spawn, 15 to 25 ms for where.exe on the owner’s PC, and
 * through resolveBinaryAsync (runCli) that was the service's own thread: once the parsing was sliced it was the longest
 * stretch left in a list that found no answer cached (upgrade plan 1.4, 2026-11-10). The answer is chosen as
 * resolveBinary chooses it (the first .exe, or else the first .cmd or .bat), and kept for a minute for every caller at
 * once, as resolveBinaryAsync keeps its own, so services that start together look it up once.
 */
function windowsTerminalOffThread(): Promise<string | undefined> {
  if (wtLookup && Date.now() - wtLookup.at < 60_000) return wtLookup.promise;
  const promise = (async () => {
    // where.exe by its absolute path and over the PATH folders only (providers/common.ts whereArgs; security review 6.3, L2)
    const where = whereArgs('wt');
    const r = await runCliOffThread({ path: where.file, needsShell: false }, where.args, { timeoutMs: 8000 });
    const candidates = r.ok ? r.stdout.split(/\r?\n/).map((s) => s.trim()).filter(Boolean) : [];
    const exe = candidates.find((c) => /\.exe$/i.test(c)), script = candidates.find((c) => /\.(cmd|bat)$/i.test(c));
    // for an absolute path resolveBinary only checks the file (and unwraps an npm shim): it starts nothing
    return exe ?? (script ? resolveBinary(script)?.path : undefined);
  })().catch(() => undefined);
  wtLookup = { at: Date.now(), promise };
  return promise;
}

function liveState(status: string | undefined): AgentState {
  const s = (status ?? '').toLowerCase();
  if (s === 'busy' || s === 'running' || s === 'working') return 'working';
  if (s === 'idle' || s === 'waiting' || s === 'ready') return 'idle';
  return 'ended';
}

function originOf(provider: AgentProvider, facts: FileFacts, ls?: ClaudeLiveSession): AgentOrigin {
  if (provider === 'claude') {
    if (ls?.kind === 'background') return 'claude-background';
    const e = facts.meta.entrypoint ?? '';
    if (e === 'claude-desktop') return 'claude-desktop';
    if (e === 'cli') return 'claude-cli';
    if (e.startsWith('sdk')) return 'claude-headless';
    return 'unknown';
  }
  const o = (facts.meta.originator ?? '').toLowerCase();
  if (o.includes('desktop')) return 'codex-desktop';
  if (o.includes('tui') || o.includes('cli') || o.includes('exec')) return 'codex-cli';
  return o ? 'codex-other' : 'unknown';
}

/** The app's title names the conversation's current session; an earlier session keeps its own title. */
function appTitle(m: AppMatch | undefined): string | undefined {
  return m?.current ? m.conversation.title : undefined;
}

/** What the browser learns about an app conversation: its id, title, archived flag and link, nothing else. */
function appSummary(m: AppMatch | undefined): AgentAppConversation | undefined {
  const link = m ? claudeAppLink(m.conversation.sessionId) : undefined;
  if (!m || !link) return undefined;
  return { sessionId: m.conversation.sessionId, ...(m.conversation.title ? { title: m.conversation.title } : {}), archived: m.conversation.archived, link, current: m.current };
}

/** The same for a Codex thread the Codex app lists; a thread is its own conversation, so it is always current. */
function codexAppSummary(t: CodexAppThread | undefined): AgentAppConversation | undefined {
  const link = t ? codexAppLink(t.id) : undefined;
  if (!t || !link) return undefined;
  return { sessionId: t.id, ...(t.title ? { title: t.title } : {}), archived: t.archived, link, current: true };
}

function firstLine(text: string | undefined): string | undefined {
  if (!text) return undefined;
  const line = text
    .split('\n')
    .map((l) => l.replace(/^#+\s*/, '').trim())
    .find((l) => l.length > 0);
  return line ? (line.length > 90 ? `${line.slice(0, 89)}…` : line) : undefined;
}

function checkEffort(provider: AgentProvider, effort: string | undefined): void {
  if (effort && !EFFORTS[provider].includes(effort)) throw badRequest(`"${effort}" is not a reasoning level ${label(provider)} accepts (${EFFORTS[provider].join(', ')}).`);
}

function label(p: AgentProvider): string {
  return RUNTIME_NAME[p];
}

function notFound(what = 'Agent session'): Error {
  return Object.assign(new Error(`${what} not found`), { code: 'NOT_FOUND' });
}

function badRequest(message: string): Error {
  return Object.assign(new Error(message), { code: 'BAD_REQUEST' });
}

type ClaudeLiveAnswer = { ok: boolean; sessions: ClaudeLiveSession[]; error?: string; asOf?: string; /** Claude Code is not installed (2026-11-26). */ absent?: boolean };

/** One reading of the list: what `list()` answers. */
type AgentScan = { agents: AgentSummary[]; checkedAt: string; claudeLive: { ok: boolean; error?: string; asOf?: string; absent?: boolean } };

/** A scan the callers of one moment share. `givenUp` is set at its time limit, after which it publishes nothing. */
type SharedScan = { reading: boolean; givenUp: boolean; done: Promise<AgentScan> };

/** The loop's own next turn, taken when this file loads: a test that fakes the timers must not hold a scan for ever. */
const nextTurn = setImmediate;

/**
 * How long a scan may take before it is given up (upgrade plan 0.4c, 2026-11-10). Chosen from what a scan waits for.
 * Three of its waits have limits of their own, and only a run's first scan can meet them all: `where.exe` for the
 * Claude CLI (8 s), `claude agents` (15 s; 20 s when its thread stops answering; 35 s at the very most, when the thread
 * dies late and the command then runs here), and `where.exe` for Windows Terminal (8 s, asked every five minutes). Later
 * scans take the last `claude agents` answer and do not wait for it. Those come to 31 s when the command merely times
 * out and 51 s at the very most, and a limit under that would give up a scan whose parts were still inside their own
 * limits. The wait with no limit is the walk of the stores through fs.promises: a read that never comes back (a folder
 * on a drive that stopped answering) held the scan, and behind it every later list. The walk gives the loop back between
 * files and was 1.5 s of work for a large store when it still ran in one piece (2026-11-06). A minute is the first round
 * figure over 51 s: it leaves the walk 29 s behind a command that timed out, about twenty times that measurement, and
 * nearly the whole minute on any later scan, so a busy PC does not trip it. A scan still out after a minute is not slow.
 */
const SCAN_LIMIT_MS = 60_000;

/** The limit's timer, taken when this file loads, as nextTurn is: a test's clock that jumps a minute ahead must not give up a scan that is reading. */
const startLimit = setTimeout, stopLimit = clearTimeout;

function scanOverLimit(limitMs: number): Error {
  const seconds = limitMs / 1000;
  return Object.assign(new Error(`Lattice Aspect couldn't list your agent conversations, because looking for them took longer than ${seconds} second${seconds === 1 ? '' : 's'}. Try again to start a new search.`), { code: 'UNAVAILABLE' });
}
