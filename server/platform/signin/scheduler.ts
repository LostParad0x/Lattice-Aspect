import path from 'node:path';
import type { ProviderUsage } from '../../../shared/orchestration.js';
import { STORED_SIGNIN_PROVIDERS, storedSignInExplain, type StoredSignInProvider, type StoredSignInReport, type StoredSignInStatus, type UsageAnswerShape } from '../../../shared/usage-signin.js';
import { writeFileDurable } from '../../lib/durable-write.js';
import { STALE_MS } from '../../orchestration/usage.js';
import { type SignInDeps, type SignInStores } from './core.js';
import { readStoredSignInUsage, signInSource, type ReadOutcome } from './readers.js';
import { USAGE_SOURCES, type UsageSourceSpec } from './specs.js';

/**
 * When the live usage readings are asked (upgrade plan, 2026-11-10). Each provider is asked at most once every five
 * minutes, only while its switch is on and Agentic OS is not paused, and only one ask is in flight at a time across all
 * of them. A failed ask is tried again after one minute, then every five minutes while it keeps failing. A failure is
 * kept with its reason and time for the page; nothing here raises a notification (the readings join the usage row, and
 * only the existing 80% and 95% notices of the history speak, exactly as for every other source).
 *
 * Every provider is read through the sign-in its tool holds (readers.ts; since 2026-11-12 evening the Grok CLI's again,
 * and Cursor's and Antigravity's). A reading with no figure for a reason that is no fault (the tool is not signed in on
 * this PC, a company sign-in, a store this service does not read, an account with no subscription) is a skip: a plain
 * note with a few words for the row's own line, asked again in five minutes, never a warning.
 *
 * The readings join the app's usage row through mergeStoredSignIn, which the orchestration service applies to
 * providerUsage(): from there the history, the pace, the alerts and the Team Run line read them unchanged.
 *
 * The tool asked first (the owner, 2026-11-19; `asks`): for a provider whose tool can report its own usage
 * (Claude: the Claude CLI's own usage request, platform/claude-cli-usage.ts, handed in by the real service alone), each ask
 * goes to the tool first, which uses and renews its own sign-in, and only when it gives no reading is the sign-in read
 * exactly as before. Same switch, same pace, same one-at-a-time and pause. It waits while a managed turn of that runtime is
 * starting (at most two minutes), and a tool that says it does not know the request is not asked again for six hours.
 * The newest reading of a window still wins (mergeStoredSignIn).
 *
 * What an answer held (2026-11-24): a reading that describes its provider's answer as structure only (Antigravity's;
 * shared/usage-signin.ts, UsageAnswerShape) has the last one kept here, in memory for the page's report and in one small
 * file in the data folder (usage/signin-answers.json), written when the structure changes and at most once an hour
 * otherwise. Names and yes-or-no only: nothing of a sign-in, an account or a figure is in it. Gone with the switch.
 */

export const SIGNIN_INTERVAL_MS = 5 * 60_000;
export const SIGNIN_RETRY_MS = 60_000;
export const SIGNIN_TICK_MS = 15_000;
/** How long a tool that said it does not know the usage request is left unasked (its sign-in is still read). */
export const ASK_UNKNOWN_BACKOFF_MS = 6 * 3_600_000;
/** How long an ask waits for a managed turn of its runtime that is starting before it goes ahead regardless. */
export const ASK_HOLD_MAX_MS = 2 * 60_000;

/** How often the kept answers' file is written again when nothing in them changed. */
export const ANSWERS_REWRITE_MS = 60 * 60_000;
/** The file the last answers' structure is kept in, in a data folder. */
export const signInAnswersFile = (dataDir: string) => path.join(dataDir, 'usage', 'signin-answers.json');

/** The stages that are no fault: nothing to read for now, said quietly. */
const SKIP_STAGES: ReadonlySet<string> = new Set(['none', 'company', 'unsupported', 'unreported']);

/**
 * What the tool's own ask answered. missing: the tool could not be started (not installed, a wrapper). no-reading: it ran
 * and gave no reading (its words in the reason). unknown-request: it said it does not know the request. stopped: it is no
 * longer asked, for the reason given (the Claude CLI: a message that means a model turn).
 */
export type ToolAskOutcome = { ok: true; usage: ProviderUsage } | { ok: false; kind: 'missing' | 'no-reading' | 'unknown-request' | 'stopped'; reason: string };

/** A tool asked for its own usage before its sign-in is read (claude-cli-usage.ts implements Claude's). */
export interface ToolUsageAsk {
  /** The tool as the messages name it: "the Claude CLI". */
  readonly name: string;
  /** Whether it should wait just now: a managed turn of its runtime is starting. */
  held(): boolean;
  /** One ask; never throws (a fault is an outcome). */
  ask(): Promise<ToolAskOutcome>;
}

interface ProviderState {
  /** Turning off a reading also cancels any ongoing version lookup for it. */
  lookup?: AbortController;
  lastAttempt?: number;
  nextAt: number;
  failures: number;
  reading?: ProviderUsage;
  failure?: { reason: string; at: number };
  /** Nothing to read for now, and no fault; `brief` is the row's few words for it. */
  skipped?: { reason: string; at: number; brief?: string };
  /** How the newest reading came: the tool's own ask, or the sign-in. */
  readVia?: 'cli' | 'sign-in';
  /** The tool's own ask: not asked until then (it said it does not know the request), and its words for that. */
  askUntil?: number;
  askUnknown?: string;
  /** Since when the due ask has waited for a managed turn of its runtime that is starting. */
  heldSince?: number;
  /** What the provider's last answer held, as structure only, for a reading that describes it. */
  answer?: UsageAnswerShape;
}

export interface StoredSignInUsageOptions {
  /** The switch: usage.storedSignIn.<provider> in data/config.json, read on every ask. */
  allowed(provider: StoredSignInProvider): boolean;
  /** Why new work is held now (the pause), or undefined while it is not. */
  paused(): string | undefined;
  /** Stand-ins for tests: the home folder, environment and fetch the core uses. The real service passes none. */
  home?: string;
  env?: Record<string, string | undefined>;
  fetch?: typeof fetch;
  now?: () => number;
  version?: string;
  /**
   * The readers of a SQLite row and a Windows credential (the real ones: stores.ts, realSignInStores), passed by the real
   * service alone. Without them Cursor's and Antigravity's sign-ins are not read at all, so a test or a stand-in can never
   * reach this PC's real stores by leaving them out.
   */
  stores?: SignInStores;
  /** Read the asks on a timer of its own (the real service only, from start.ts). */
  tickMs?: number;
  /**
   * The tool asked before the sign-in is read, per provider (the owner, 2026-11-19; the header). Only the real service hands one
   * in (app.ts: Claude's, the Claude CLI), so a test or a stand-in never starts a real CLI by leaving it out.
   */
  asks?: Partial<Record<StoredSignInProvider, ToolUsageAsk>>;
  /** The version a provider's installed tool last reported on this PC, for a reading that names the tool's client mark
   * (Antigravity's: core.ts, clientMark). None when it is not known; never a guess. */
  toolVersion?(provider: StoredSignInProvider, stop?: AbortSignal): string | undefined | Promise<string | undefined>;
  /** Where the last answers' structure is kept (signInAnswersFile); nothing is written without it. */
  answersFile?: string;
}

export class StoredSignInUsage {
  private readonly state = new Map<StoredSignInProvider, ProviderState>();
  private inFlight?: Promise<void>;
  private timer?: NodeJS.Timeout;
  private readonly sources: readonly UsageSourceSpec[] = USAGE_SOURCES;
  /** How many asks were made of the readers, for tests. */
  asked = 0;
  /** The kept answers as last written to their file, and when. */
  private written?: { text: string; at: number };

  constructor(private readonly opts: StoredSignInUsageOptions) {
    for (const s of this.sources) this.state.set(s.provider, { nextAt: 0, failures: 0 });
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private deps(stop?: AbortSignal): SignInDeps {
    return {
      allowed: (id) => !stop?.aborted && STORED_SIGNIN_PROVIDERS.includes(id as StoredSignInProvider) && this.opts.allowed(id as StoredSignInProvider),
      ...(this.opts.home !== undefined ? { home: this.opts.home } : {}),
      ...(this.opts.env ? { env: this.opts.env } : {}),
      ...(this.opts.fetch ? { fetch: this.opts.fetch } : {}),
      ...(this.opts.now ? { now: this.opts.now } : {}),
      ...(this.opts.version ? { version: this.opts.version } : {}),
      ...(this.opts.stores ? { stores: this.opts.stores } : {}),
      ...(this.opts.toolVersion ? { toolVersion: (id: string) => (STORED_SIGNIN_PROVIDERS.includes(id as StoredSignInProvider) ? this.opts.toolVersion!(id as StoredSignInProvider, stop) : undefined) } : {}),
    };
  }

  /** The switch changed: a provider turned on is asked at the next tick, one turned off forgets its reading at once. */
  changed(provider: StoredSignInProvider): void {
    const st = this.state.get(provider);
    if (!st) return;
    st.nextAt = 0;
    st.failures = 0;
    st.askUntil = undefined;
    st.askUnknown = undefined;
    st.heldSince = undefined;
    // turned off: the reading goes
    if (!this.opts.allowed(provider)) { st.lookup?.abort(); st.reading = undefined; st.failure = undefined; st.skipped = undefined; st.readVia = undefined; st.answer = undefined; this.keepAnswers(); }
  }

  /** The tool asked first for this provider, while it is to be asked (not after it said it does not know the request). */
  private toolAsk(provider: StoredSignInProvider, now: number): ToolUsageAsk | undefined {
    const ask = this.opts.asks?.[provider], st = this.state.get(provider)!;
    return ask && !(st.askUntil !== undefined && now < st.askUntil) ? ask : undefined;
  }

  /** Whether a due provider waits for a managed turn of its runtime that is starting (at most ASK_HOLD_MAX_MS). */
  private holding(provider: StoredSignInProvider, now: number): boolean {
    const ask = this.toolAsk(provider, now), st = this.state.get(provider)!;
    let held = false;
    try { held = !!ask?.held(); } catch { held = false; }
    if (!held) { st.heldSince = undefined; return false; }
    st.heldSince ??= now;
    return now - st.heldSince < ASK_HOLD_MAX_MS;
  }

  /** The provider that is due now, the longest overdue first; none while paused or while an ask is in flight. */
  private due(now: number): UsageSourceSpec | undefined {
    if (this.inFlight || this.opts.paused()) return undefined;
    return this.sources.filter((s) => this.opts.allowed(s.provider) && now >= this.state.get(s.provider)!.nextAt && !this.holding(s.provider, now)).sort((a, b) => this.state.get(a.provider)!.nextAt - this.state.get(b.provider)!.nextAt)[0];
  }

  /** One step: ask the one provider that is due, if any, and wait for it. Returns whether an ask was made. */
  async tick(): Promise<boolean> {
    const spec = this.due(this.now());
    if (!spec) return false;
    const st = this.state.get(spec.provider)!;
    st.lastAttempt = this.now();
    st.heldSince = undefined;
    this.asked++;
    const run = (async () => {
      // the tool itself first (the Claude CLI), which uses and renews its own sign-in; its words are kept when it gives none.
      // Only while the switch is on: off, nothing runs.
      const tool = this.opts.allowed(spec.provider) ? this.toolAsk(spec.provider, this.now()) : undefined;
      let told: { ok: true; usage: ProviderUsage } | undefined;
      // while a tool that did not know the request is left unasked, its words stay beside the sign-in's reading
      let toolWords: string | undefined = !tool && this.opts.asks?.[spec.provider] ? st.askUnknown : undefined;
      if (tool) {
        let asked: ToolAskOutcome;
        try { asked = await tool.ask(); } catch (error) { asked = { ok: false, kind: 'no-reading', reason: `${tool.name} could not be asked: ${String((error as Error)?.message ?? error).slice(0, 200)}` }; }
        if (asked.ok) told = asked;
        else {
          toolWords = asked.reason.slice(0, 400);
          if (asked.kind === 'unknown-request') {
            st.askUntil = this.now() + ASK_UNKNOWN_BACKOFF_MS;
            toolWords = st.askUnknown = `${toolWords.replace(/\.+$/, '')}; it is not asked again for six hours.`;
          }
        }
      }
      let out: ReadOutcome;
      // turned off while the tool was asked: nothing is kept and nothing more is opened
      if (!this.opts.allowed(spec.provider)) out = { ok: false, stage: 'off', reason: 'off' };
      else if (told) out = told;
      else {
        const lookup = spec.signIn.clientMark ? new AbortController() : undefined;
        st.lookup = lookup;
        try {
          out = await readStoredSignInUsage(spec, this.deps(lookup?.signal));
        } catch {
          // An unexpected error from a store or lookup may contain private details.
          out = { ok: false, stage: 'answer', reason: `${spec.signIn.tool}'s usage could not be read.` };
        } finally {
          st.lookup = undefined;
        }
        if (lookup?.signal.aborted) return;
      }
      const at = this.now();
      // what the answer held, whether or not it gave a reading; a read that asked nothing leaves the last one as it was
      if (out.shape && this.opts.allowed(spec.provider)) { st.answer = out.shape; this.keepAnswers(); }
      // the tool gave no reading and the sign-in was read: its words go beside what the sign-in read gave
      const withTool = (reason: string) => (toolWords ? `${toolWords} ${reason}` : reason);
      if (out.ok) {
        st.reading = toolWords ? { ...out.usage, notes: [...out.usage.notes, `${toolWords} This figure was read through ${spec.signIn.tool}'s own sign-in instead.`] } : out.usage;
        st.readVia = told ? 'cli' : 'sign-in';
        st.failure = undefined;
        st.skipped = undefined;
        st.failures = 0;
        st.nextAt = at + SIGNIN_INTERVAL_MS;
      } else if (out.stage === 'off') {
        // turned off between the check and the ask: nothing was opened
        st.answer = undefined;
        st.reading = undefined;
        st.failure = undefined;
        st.skipped = undefined;
        st.readVia = undefined;
        st.nextAt = 0;
      } else if (SKIP_STAGES.has(out.stage)) {
        // nothing to read for now, which is no fault: a note, no one-minute retry; asked again in five minutes, so a sign-in
        // made in the tool meanwhile is found with no change to the app
        st.reading = undefined;
        st.failure = undefined;
        st.skipped = { reason: withTool(out.reason).slice(0, 600), at, ...(out.brief ? { brief: out.brief.slice(0, 60) } : {}) };
        st.failures = 0;
        st.nextAt = at + SIGNIN_INTERVAL_MS;
      } else {
        st.failure = { reason: withTool(out.reason).slice(0, 600), at };
        st.skipped = undefined;
        st.failures++;
        st.nextAt = at + (st.failures === 1 ? SIGNIN_RETRY_MS : SIGNIN_INTERVAL_MS);
      }
    })();
    this.inFlight = run.finally(() => { this.inFlight = undefined; });
    await this.inFlight;
    return true;
  }

  /**
   * The readings for the usage row: the newest good one of each provider that is on, whatever failed since. A provider
   * that is on with no reading yet gets a row with no figure that says why: its failure, that the first reading comes
   * within a minute, that nothing is asked while Agentic OS is paused, or why there is nothing to read (a skip, with its
   * few words for the row's own line).
   */
  readings(): ProviderUsage[] {
    const out: ProviderUsage[] = [];
    for (const s of this.sources) {
      const st = this.state.get(s.provider)!;
      if (!this.opts.allowed(s.provider)) continue;
      const tool = s.signIn.tool, ask = this.opts.asks?.[s.provider];
      // with a tool asked first: "the Claude CLI and Claude Code's own sign-in"
      const through = ask ? `${ask.name} and ${tool}'s own sign-in` : `${tool}'s own sign-in`;
      const failed = st.failure ? `The live reading through ${through} failed ${ago(this.now() - st.failure.at)}: ${st.failure.reason}` : undefined;
      // an old reading is history, not state (the same six hours as every other source)
      const stale = st.reading?.observedAt && this.now() - Date.parse(st.reading.observedAt) > STALE_MS;
      if (st.reading) { out.push({ ...st.reading, ...(stale ? { state: 'stale' as const } : {}), notes: failed ? [...st.reading.notes, failed] : st.reading.notes }); continue; }
      // a skip's reason names its tool already when it starts with it ("Cursor has no sign-in on this PC. ...")
      const why = st.skipped ? (st.skipped.reason.startsWith(tool) ? st.skipped.reason : `${tool}: ${st.skipped.reason}`) : failed ?? `The live reading through ${through} is on; ${this.opts.paused() ? 'nothing is asked while Lattice Aspect is paused' : 'the first reading comes within a minute'}.`;
      out.push({ provider: s.provider, state: 'unavailable', source: ask ? `${ask.name} on this PC, then ${signInSource(s)}` : signInSource(s), scope: `the account signed in to ${tool} on this PC`, windows: [], notes: [why], ...(st.skipped?.brief ? { brief: st.skipped.brief } : {}) });
    }
    return out;
  }

  /** What the page shows: per provider, on or off, how the last ask went and the paragraph beside its switch. */
  report(): StoredSignInReport {
    const now = this.now(), paused = this.opts.paused();
    const iso = (t?: number) => (t !== undefined && Number.isFinite(t) ? new Date(t).toISOString() : undefined);
    const providers: StoredSignInStatus[] = this.sources.map((s) => {
      const st = this.state.get(s.provider)!, on = this.opts.allowed(s.provider), ask = this.opts.asks?.[s.provider];
      const base = { provider: s.provider, tool: s.signIn.tool, company: s.company, via: ask ? 'cli' as const : 'sign-in' as const, on, explain: storedSignInExplain(s.signIn.tool, s.company, s.kept, ask?.name) };
      if (!on) return { ...base, state: 'off' as const };
      // what the last answer held goes with every state but off: it says the most when a reading failed or shows too little
      const answer = st.answer ? { answer: st.answer } : {};
      const times = { ...answer, ...(iso(st.lastAttempt) ? { lastAttemptAt: iso(st.lastAttempt)! } : {}), ...(st.reading?.observedAt ? { lastReadingAt: st.reading.observedAt } : {}), ...(st.reading && st.readVia && ask ? { lastReadVia: st.readVia } : {}), ...(iso(Math.max(st.nextAt, now)) ? { nextAt: iso(Math.max(st.nextAt, now))! } : {}) };
      if (paused) return { ...base, ...times, state: 'paused' as const, reason: 'Lattice Aspect is paused, so nothing is asked until the pause is released.' };
      if (st.skipped) return { ...base, ...times, state: 'skipped' as const, reason: st.skipped.reason };
      if (st.failure) return { ...base, ...times, state: 'failed' as const, reason: st.failure.reason };
      return { ...base, ...times, state: st.reading ? 'ok' as const : 'waiting' as const };
    });
    return { checkedAt: new Date(now).toISOString(), providers };
  }

  /**
   * Write the kept answers to their file: when their structure changed, and at most once an hour otherwise (the time
   * of the newest is in it). A file with nothing to keep says so. A write that fails is left for the next reading: the
   * file is a record for whoever looks, and no reading waits on it.
   */
  private keepAnswers(): void {
    const file = this.opts.answersFile;
    if (!file) return;
    const answers: Partial<Record<StoredSignInProvider, UsageAnswerShape>> = {};
    for (const s of this.sources) { const a = this.state.get(s.provider)!.answer; if (a) answers[s.provider] = a; }
    // the same structure, whenever it was read: only the times differ
    const text = JSON.stringify(Object.fromEntries(Object.entries(answers).map(([k, a]) => [k, { ...a, at: '' }])));
    const now = this.now();
    if (this.written && this.written.text === text && now - this.written.at < ANSWERS_REWRITE_MS) return;
    if (!this.written && !Object.keys(answers).length) return;
    try {
      writeFileDurable(file, JSON.stringify({ version: 1, about: 'What each usage answer held, as structure only: names and yes-or-no, never a sign-in, an account or a figure (shared/usage-signin.ts, UsageAnswerShape).', writtenAt: new Date(now).toISOString(), answers }, null, 1));
      this.written = { text, at: now };
    } catch { /* tried again at the next reading */ }
  }

  /** The real service's timer (start.ts): a tick every 15 seconds, which asks only what is due. */
  start(): void {
    if (this.timer) return;
    this.timer = setInterval(() => void this.tick().catch(() => undefined), this.opts.tickMs ?? SIGNIN_TICK_MS);
    this.timer.unref?.();
    void this.tick().catch(() => undefined);
  }

  async stop(): Promise<void> {
    if (this.timer) clearInterval(this.timer);
    this.timer = undefined;
    for (const st of this.state.values()) st.lookup?.abort();
    await this.inFlight?.catch(() => undefined);
  }

  /** For tests: the ask in flight, if any. */
  settled(): Promise<void> {
    return this.inFlight ?? Promise.resolve();
  }
}

function ago(ms: number): string {
  const m = Math.round(Math.max(0, ms) / 60_000);
  return m < 1 ? 'just now' : m === 1 ? '1 minute ago' : m < 60 ? `${m} minutes ago` : `${Math.round(m / 60)} hours ago`;
}

/**
 * The live readings joined to the providers' other readings. For a provider the app already reads (Claude, Codex) the
 * newer of the two stands, as between Codex's own sources (orchestration/usage.ts, codexUsage); a live reading with no
 * figure (failed, not asked yet, paused) adds its sentence to the row, and stands for the row when the provider reported
 * nothing else, so the row says why in the live reading's words and not as if no reading were on (2026-11-10). A
 * provider the app reads no other way (Grok, Antigravity) gets its own row.
 */
export function mergeStoredSignIn(providers: readonly ProviderUsage[], live: readonly ProviderUsage[]): ProviderUsage[] {
  const out = [...providers];
  for (const r of live) {
    const i = out.findIndex((p) => p.provider === r.provider);
    if (i < 0) { out.push(r); continue; }
    const had = out[i]!;
    // a live reading older than six hours (stale, as after a long pause) is still the newer one when it is newer
    const newer = r.state !== 'unavailable' && (had.state === 'unavailable' || !had.observedAt || (r.observedAt ?? '') > had.observedAt);
    if (newer || (r.state === 'unavailable' && had.state === 'unavailable')) out[i] = r;
    else if (r.state === 'unavailable') out[i] = { ...had, notes: [...had.notes, ...r.notes] };
    // a turn's own report says extra usage pays, not how much: the live reading's amount stands beside it
    else if (had.credits && r.credits && r.state === 'observed') out[i] = { ...had, credits: { ...r.credits, ...had.credits } };
  }
  return out;
}
