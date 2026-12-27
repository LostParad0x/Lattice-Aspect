import { CREW, NO_USAGE_SOURCE, allowanceWindow, type ConnectedAgentUsage, type ConnectedUsageReport, type CrewUsage, type CrewUsageReport, type CrewUsageWindow, type LocalUsageState, type UsageWindowKind } from '@shared/platform';
import { contextShortText, tokensLabel, type LocalServerState } from '@shared/local-runtimes';
import { covered, creditsText, paidPast } from '@shared/usage-credits';

/**
 * Usage and limits by crew member, put into words (2026-10-24; shared/platform.ts): what is left of each window a
 * provider reported, when it starts over, and how old the reading is. Pure functions of the report and the time now, so
 * the System panel, the status bar and the tests read alike. Every figure is the provider's own: no reported use is
 * "unknown", and a window whose reset has passed since the reading is "current use unknown", never full and never zero.
 */

export type Tone = '' | 'warm' | 'hot';
export type ReadingState = CrewUsage['state'];

/** The brief's words for a window that started over after it was read. */
export const RESET_UNKNOWN = 'reset since the last reading — current use unknown';

export interface WindowView {
  kind: UsageWindowKind;
  /** The reader's own name for it, capitalized: "Weekly window", "5-hour window". */
  label: string;
  /** What is left now, 0 to 100; undefined when no use was reported or the window started over since the reading. */
  left?: number;
  /** "92% left", "<1% left", "0% left"; the provider's word when it gave no figure; otherwise "unknown". */
  leftText: string;
  /** "8% used", as reported. */
  usedText?: string;
  tone: Tone;
  resetsAt?: string;
  /** "resets Sat 31 Oct, 06:04 · in 6 days", or "reset at …" once that time has passed. */
  resetText?: string;
  /** Why there is no figure: RESET_UNKNOWN, or "use not reported". */
  note?: string;
  /** The provider's word (allowed, allowed_warning, rejected) as words. */
  status?: string;
  /** The reading is older than the report's stale limit. */
  stale: boolean;
  observedAt?: string;
  /** "4m ago". */
  seenText?: string;
}

export interface MemberView {
  id: string;
  name: string;
  platform: string;
  /** The server's state, or 'stale' once an 'observed' reading has aged past the limit while it is shown. */
  state: ReadingState;
  /** "observed 4m ago", "stale · read 6h ago", "unknown". */
  stateText: string;
  weekly?: WindowView;
  /** With no weekly window, the window standing in for it (a known length over a week, or the Grok CLI's billing period),
   * under its own name (label); never shown as weekly. */
  period?: WindowView;
  fiveHour?: WindowView;
  /** Every other window the provider reported (a second weekly window, a monthly one). */
  others: WindowView[];
  /** Credits pay for its work now, since a limit is used up. */
  paying?: PayingView;
  /** Why the weekly use cannot be shown, when there is no weekly window at all. */
  unknownReason?: string;
  source: string;
  scope?: string;
  observedAt?: string;
  notes: string[];
  /** A Local row (wave 5 P2): its server's state as data, "no quota · not running", the model and window, and the amber
   * line when a running server serves less than the window it is set up for. No weekly heading applies to it. */
  local?: LocalUsageState;
  localText?: string;
  localDetail?: string;
  warn?: string;
}

/** What pays for a runtime's work while a limit of its plan is used up (shared/usage-credits.ts, paidPast). */
export interface PayingView {
  /** "Using credits", "Using extra usage". */
  text: string;
  /** "48,210 credits left", "$12.40 of $50.00 extra usage spent"; none when the provider gave no amount. */
  amount?: string;
  /** The limit that is used up: "weekly limit", "5-hour limit". */
  limit: string;
  window: CrewUsageWindow;
}

/** What pays now that a limit is used up, or undefined while the plan itself still does (and again once it resets). */
export function payingNow(u: Pick<CrewUsage, 'credits' | 'windows'>, now: number): PayingView | undefined {
  const window = paidPast(u, now);
  if (!window) return undefined;
  const amount = creditsText(u.credits!);
  return { text: `Using ${u.credits!.name}`, ...(amount ? { amount } : {}), limit: `${window.kind === 'weekly' ? 'weekly' : window.kind === 'five-hour' ? '5-hour' : 'plan'} limit`, window };
}

/** "48,210 credits left, used once a limit runs out": the account's credits while its plan still pays, for a tooltip. */
export function creditsWaiting(u: Pick<CrewUsage, 'credits' | 'windows'>, now: number): string | undefined {
  const amount = u.credits && !paidPast(u, now) ? creditsText(u.credits) : undefined;
  return amount && `${amount}, used once a limit runs out`;
}

export interface UsageSummary {
  /** Members whose weekly figure is known now, in display order, by provider: "Codex 92% left", "resets Sat 31 Oct". */
  known: Array<{ id: string; name: string; text: string; reset?: string; tone: Tone; stale: boolean }>;
  /** Names of the members whose weekly use is not known now. */
  unknown: string[];
  /** One line per member, in display order, for the status bar's tooltip. */
  lines: string[];
}

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];
const STATUS_WORDS: Record<string, string> = { allowed: 'allowed', allowed_warning: 'allowed, near the limit', rejected: 'limit reached' };
const RANK = new Map<string, number>(CREW.map((c, i) => [c.callsign, i]));

const finite = (n: unknown): n is number => typeof n === 'number' && Number.isFinite(n);
const clamp = (n: number) => Math.min(100, Math.max(0, n));
const pad = (n: number) => String(n).padStart(2, '0');

function msOf(iso: string | undefined): number | undefined {
  if (!iso) return undefined;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : undefined;
}

/** "Sat 31 Oct, 06:04" in this device's time zone; the year only when it is not this year. */
export function localStamp(at: number, now: number): string {
  const d = new Date(at);
  const year = d.getFullYear() !== new Date(now).getFullYear() ? ` ${d.getFullYear()}` : '';
  return `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}${year}, ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** How long until a time ahead, rounded down: "in 6 days", "in 1 day 4 h", "in 5 h 12 min", "in 42 min". */
export function untilText(diff: number): string {
  if (diff < MIN) return 'in under a minute';
  if (diff < HOUR) return `in ${Math.floor(diff / MIN)} min`;
  if (diff < DAY) {
    const h = Math.floor(diff / HOUR), m = Math.floor((diff % HOUR) / MIN);
    return m ? `in ${h} h ${m} min` : `in ${h} h`;
  }
  if (diff < 2 * DAY) {
    const h = Math.floor((diff - DAY) / HOUR);
    return h ? `in 1 day ${h} h` : 'in 1 day';
  }
  return `in ${Math.floor(diff / DAY)} days`;
}

/** "resets Sat 31 Oct, 06:04 · in 6 days"; "reset at Sat 31 Oct, 06:04" once that time is behind us. */
export function resetText(iso: string | undefined, now: number): string | undefined {
  const at = msOf(iso);
  if (at === undefined) return undefined;
  return at > now ? `resets ${localStamp(at, now)} · ${untilText(at - now)}` : `reset at ${localStamp(at, now)}`;
}

/** The status bar's short form: "resets today 06:04", "resets tomorrow 06:04", else "resets Sat 31 Oct" (a weekday alone
 * would read as today on the day a weekly window began). */
export function shortReset(iso: string | undefined, now: number): string | undefined {
  const at = msOf(iso);
  if (at === undefined || at <= now) return undefined;
  const d = new Date(at), n = new Date(now);
  const days = Math.round((new Date(d.getFullYear(), d.getMonth(), d.getDate()).getTime() - new Date(n.getFullYear(), n.getMonth(), n.getDate()).getTime()) / DAY);
  const time = `${pad(d.getHours())}:${pad(d.getMinutes())}`;
  if (days === 0) return `resets today ${time}`;
  if (days === 1) return `resets tomorrow ${time}`;
  return `resets ${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}`;
}

/** Like the panels' relTime ("4m ago"), against a given now. */
export function agoText(iso: string | undefined, now: number): string | undefined {
  const at = msOf(iso);
  if (at === undefined) return undefined;
  const m = Math.round((now - at) / MIN);
  if (m < 1) return 'just now';
  if (m < 60) return `${m}m ago`;
  const h = Math.round(m / 60);
  if (h < 48) return `${h}h ago`;
  return `${Math.round(h / 24)}d ago`;
}

/** The window started over after it was read: the server said so, or its reset time has passed while it is shown. */
export function resetPassed(w: CrewUsageWindow, now: number): boolean {
  if (w.resetSinceReading) return true;
  const at = msOf(w.resetsAt);
  return at !== undefined && at <= now;
}

/** The reported use, 0 to 100 (or 100 minus the reported remainder). */
export function usedOf(w: CrewUsageWindow): number | undefined {
  if (finite(w.usedPercent)) return clamp(w.usedPercent);
  if (finite(w.remainingPercent)) return clamp(100 - w.remainingPercent);
  return undefined;
}

/** What is left, 0 to 100, as reported; undefined when no use was reported or the window started over since. */
export function remainingOf(w: CrewUsageWindow | undefined, now: number): number | undefined {
  if (!w || resetPassed(w, now)) return undefined;
  if (finite(w.remainingPercent)) return clamp(w.remainingPercent);
  if (finite(w.usedPercent)) return clamp(100 - w.usedPercent);
  return undefined;
}

/** "92% left", rounded down so what is left is never overstated; "<1% left" for a sliver; "unknown" without a figure. */
export function leftText(left: number | undefined): string {
  if (left === undefined) return 'unknown';
  if (left > 0 && left < 1) return '<1% left';
  return `${Math.floor(left)}% left`;
}

/** The meter's tone from the use: warm from 75% used, hot from 90%; without a figure, from the provider's own word. */
export function meterTone(used: number | undefined, status?: string): Tone {
  if (used !== undefined) return used >= 90 ? 'hot' : used >= 75 ? 'warm' : '';
  return status === 'rejected' ? 'hot' : status === 'allowed_warning' ? 'warm' : '';
}

export const statusWord = (s: string) => STATUS_WORDS[s] ?? s.replace(/_/g, ' ');

function pctText(n: number): string {
  return `${Number.isInteger(n) ? n : Math.round(n * 10) / 10}%`;
}

/** The reader's name for a window, capitalized. Codex's slot names ("(primary)", "(secondary)") say nothing to a reader
 * and are dropped, as the service does when it picks the weekly window; a model's name ("(Opus)") stays. */
export function windowLabel(w: Pick<CrewUsageWindow, 'kind' | 'label'>): string {
  const l = w.label?.trim().replace(/ \((primary|secondary)\)$/i, '') || (w.kind === 'weekly' ? 'weekly window' : w.kind === 'five-hour' ? '5-hour window' : 'window');
  return l.charAt(0).toUpperCase() + l.slice(1);
}

export function windowView(w: CrewUsageWindow, now: number, opts: { staleAfterMs: number; memberStale?: boolean; observedAt?: string }): WindowView {
  const passed = resetPassed(w, now);
  const left = remainingOf(w, now);
  const used = passed ? undefined : usedOf(w);
  const observedAt = w.observedAt ?? opts.observedAt;
  const seen = msOf(observedAt);
  const status = w.status ? statusWord(w.status) : undefined;
  return {
    kind: w.kind,
    label: windowLabel(w),
    left,
    leftText: left !== undefined ? leftText(left) : !passed && status ? status : 'unknown',
    usedText: used !== undefined ? `${pctText(used)} used` : undefined,
    tone: passed ? '' : meterTone(used, w.status),
    resetsAt: w.resetsAt,
    resetText: resetText(w.resetsAt, now),
    note: passed ? RESET_UNKNOWN : left === undefined ? 'use not reported' : undefined,
    status,
    stale: !!opts.memberStale || (seen !== undefined && now - seen > opts.staleAfterMs),
    observedAt,
    seenText: agoText(observedAt, now),
  };
}

/** One window as a sentence, for a meter's spoken value and the status bar's tooltip. */
export function windowSentence(w: WindowView): string {
  if (w.note === RESET_UNKNOWN) return RESET_UNKNOWN;
  const parts = [w.left !== undefined ? w.leftText : w.status ? `${w.status}, use not reported` : 'use not reported'];
  if (w.resetText) parts.push(w.resetText);
  if (w.stale) parts.push(w.seenText ? `stale, read ${w.seenText}` : 'stale');
  return parts.join(' · ');
}

/** Why a member's weekly use cannot be shown: its crew entry's reason; else the service's first note (it leads with the
 * missing weekly window, or says why the provider could not be read); else that no weekly window was reported. */
export function unknownReason(u: Pick<CrewUsage, 'callsign' | 'platform' | 'notes'>): string {
  const reason = CREW.find((c) => c.callsign === u.callsign)?.usageUnknownReason;
  return reason ?? u.notes[0] ?? `${u.platform} has reported no weekly window that Lattice Aspect can read.`;
}

export function stateText(state: ReadingState, observedAt: string | undefined, now: number): string {
  const ago = agoText(observedAt, now);
  if (state === 'observed') return ago ? `observed ${ago}` : 'observed';
  if (state === 'stale') return ago ? `stale · read ${ago}` : 'stale';
  return 'unknown';
}

const weeklyOf = (u: Pick<CrewUsage, 'weekly' | 'windows'>) => u.weekly ?? u.windows.find((w) => w.kind === 'weekly');

/** Members with a reported weekly window first, then the rest; each group in crew order (CREW), unknown callsigns last. */
export function orderCrew<T extends Pick<CrewUsage, 'callsign' | 'weekly' | 'windows'>>(crew: readonly T[]): T[] {
  const rank = (u: T) => (u.callsign ? RANK.get(u.callsign) : undefined) ?? CREW.length;
  return crew
    .map((u, i) => ({ u, i, weekly: weeklyOf(u) ? 0 : 1 }))
    .sort((a, b) => a.weekly - b.weekly || rank(a.u) - rank(b.u) || a.i - b.i)
    .map((x) => x.u);
}

/** The reading's state now, and what windowView needs for it (the Usage panel's cards read it too). */
export function readingNow(u: Pick<CrewUsage, 'state' | 'observedAt'>, staleAfterMs: number, now: number) {
  const seen = msOf(u.observedAt);
  // without a usable limit the server's own state stands (a zero would turn every reading stale)
  const limit = finite(staleAfterMs) && staleAfterMs > 0 ? staleAfterMs : Infinity;
  const state: ReadingState = u.state === 'observed' && seen !== undefined && now - seen > limit ? 'stale' : u.state;
  return { state, opts: { staleAfterMs: limit, memberStale: state === 'stale', observedAt: u.observedAt } };
}

// ---------------------------------------------------------------- Local rows (wave 5 P2, 2026-11-05)

/** A local model has no quota: its figure is that, and its server's state. */
export const NO_QUOTA = 'no quota';
const SERVER_WORDS: Record<LocalServerState['state'], string> = { 'not-running': 'not running', starting: 'starting', running: 'running', stopping: 'stopping', failed: 'start failed' };
export const serverWord = (state: LocalServerState['state']) => SERVER_WORDS[state] ?? state;

/** The row's Local state, when it is a Local row (server/platform/local-usage.ts sets it). */
export const localOf = (u: object): LocalUsageState | undefined => (u as Pick<CrewUsage, 'local'>).local;

/** "no quota · not running", "no quota · running" ("not read yet" before its first reading); "no quota" for Hermes, which
 * has no server of its own here. */
export function localFigure(l: LocalUsageState): string {
  return l.kind === 'server' ? `${NO_QUOTA} · ${l.state ? serverWord(l.state) : 'not read yet'}` : NO_QUOTA;
}

/** A running server's model and window; otherwise the window its launcher is set up for; for Hermes, its model. */
export function localDetail(l: LocalUsageState): string | undefined {
  if (l.kind === 'hermes') return l.model ? `local runtime · ${l.model}` : 'local runtime';
  if (l.state === 'running') return [l.model, l.context ? tokensLabel(l.context) : undefined].filter(Boolean).join(' · ') || undefined;
  return l.contextTokens ? `set up for ${tokensLabel(l.contextTokens)}` : undefined;
}

/** The one amber line: a running server serving less than the window it is set up for (262,144 for both of the owner’s). */
export function localWarning(l: LocalUsageState, label: string): string | undefined {
  return l.kind === 'server' && l.state === 'running' && l.contextShort ? contextShortText({ label, context: l.context, contextTokens: l.contextTokens }) : undefined;
}

export interface ServerLine {
  /** "not running", "starting", "running", "stopping", "start failed". */
  word: string;
  tone: 'quiet' | 'progress' | 'ok' | 'warn' | 'error';
  /** The model and window, the progress, or the reason. */
  detail?: string;
  /** The amber line. */
  warn?: string;
  /** "Start" or "Try again" where a launcher is configured and the server is down. */
  start?: string;
  stop: boolean;
  /** Everything above as one sentence, for the line's name and tooltip. */
  sentence: string;
}

/** One Local endpoint as a line in the rail's Local servers block: its state, model and window, and what it offers. */
export function serverLine(s: LocalServerState): ServerLine {
  const word = serverWord(s.state);
  let line: Omit<ServerLine, 'sentence' | 'word'>;
  switch (s.state) {
    case 'running': {
      const warn = s.contextShort ? contextShortText(s) : undefined;
      line = { tone: warn ? 'warn' : 'ok', detail: [s.model, s.context ? tokensLabel(s.context) : undefined].filter(Boolean).join(' · ') || undefined, ...(warn ? { warn } : {}), stop: s.canStop };
      break;
    }
    case 'starting': line = { tone: 'progress', detail: `${s.elapsedSec ?? 0} s of up to ${s.timeoutSec} s`, stop: false }; break;
    case 'stopping': line = { tone: 'progress', stop: false }; break;
    case 'failed': line = { tone: 'error', detail: s.detail ?? 'it did not answer', ...(s.canStart ? { start: 'Try again' } : {}), stop: false }; break;
    default: line = { tone: 'quiet', detail: [s.contextTokens ? `set up for ${tokensLabel(s.contextTokens)}` : undefined, s.canStart ? undefined : 'no launcher configured'].filter(Boolean).join(' · ') || undefined, ...(s.canStart ? { start: 'Start' } : {}), stop: false };
  }
  return { word, ...line, sentence: [`${s.label}: ${word}`, line.detail, line.warn].filter(Boolean).join(' · ') };
}

export function memberView(u: CrewUsage, report: Pick<CrewUsageReport, 'staleAfterMs'>, now: number): MemberView {
  const local = localOf(u);
  if (local) {
    const { state } = readingNow(u, report.staleAfterMs, now);
    const warn = localWarning(local, u.platform);
    // its reading is the server's state when it was asked, so the corner says when, not "unknown"
    const ago = agoText(u.observedAt, now);
    return { id: u.id, name: u.name, platform: u.platform, state, stateText: ago ? `read ${ago}` : 'not read yet', others: [], source: u.source, scope: u.scope, observedAt: u.observedAt,
      notes: u.notes.filter((n) => n !== 'local · no quota' && n !== warn), local, localText: localFigure(local), localDetail: localDetail(local), ...(warn ? { warn } : {}) };
  }
  const { state, opts } = readingNow(u, report.staleAfterMs, now);
  const weekly = weeklyOf(u);
  // the window standing in for a weekly one the provider does not report, as the navigation shows it (allowanceWindow)
  const period = weekly ? undefined : allowanceWindow(u.windows);
  const fiveHour = u.windows.find((w) => w.kind === 'five-hour');
  const same = (a: CrewUsageWindow, b: CrewUsageWindow | undefined) => !!b && a.kind === b.kind && a.label === b.label;
  const paying = payingNow(u, now);
  const reason = weekly ? undefined : unknownReason(u);
  return {
    id: u.id,
    name: u.name,
    platform: u.platform,
    state,
    stateText: stateText(state, u.observedAt, now),
    weekly: weekly ? windowView(weekly, now, opts) : undefined,
    ...(period ? { period: windowView(period, now, opts) } : {}),
    fiveHour: fiveHour ? windowView(fiveHour, now, opts) : undefined,
    others: u.windows.filter((w) => !same(w, weekly) && !same(w, fiveHour)).map((w) => windowView(w, now, opts)),
    ...(paying ? { paying } : {}),
    unknownReason: reason,
    source: u.source,
    scope: u.scope,
    observedAt: u.observedAt,
    notes: u.notes.filter((n) => n !== reason),
  };
}

export const NOT_REPORTED = 'not reported';

/** The general weekly limit's name once a per-model one stands beside it, as Claude's own usage card has it. */
export const ALL_MODELS = 'all models';

/** One per-model weekly limit beside the general one (Claude's Fable limit), with its own figure and meter. */
export interface ModelFigure {
  /** "Fable", "Opus". */
  name: string;
  /** "65% left"; "unknown" once it started over since the reading. */
  figure: string;
  /** What is left, 0 to 100, for its meter; undefined means no meter. */
  left?: number;
  tone: Tone;
  /** "resets Tue 17 Nov", only when it starts over at another time than the row's own window. */
  reset?: string;
}

/** The model a per-model weekly window is for ("Fable" of "weekly window (Fable)"); none for the general window or a
 * Codex slot name. */
export function modelOf(w: Pick<CrewUsageWindow, 'kind' | 'label'>): string | undefined {
  return w.kind === 'weekly' ? /\((.+)\)$/.exec(windowLabel(w))?.[1] : undefined;
}

/** The models a limit of any length covers, from the brackets in its name ("Gemini"); none for a general limit. */
const familyOf = (w: Pick<CrewUsageWindow, 'kind' | 'label'>) => /\((.+)\)$/.exec(windowLabel(w))?.[1];

/** A pool's name in a row: its window's name without the word "window" ("5-hour", "Weekly (Claude)", "Auto usage"). */
export function poolName(w: Pick<CrewUsageWindow, 'kind' | 'label'>): string {
  return windowLabel(w).replace(/ window\b/i, '');
}

/**
 * Why a row has no figure, in a few words (2026-11-12: one "5 not reported" line stood for a tool that gives nothing to
 * read, a reading that failed and one that had not arrived): the reader's own words when it has them, else which of
 * those it is. The whole reason is in the row's tooltip.
 */
export function whyNoFigure(a: Pick<ConnectedAgentUsage, 'source' | 'notes' | 'observedAt' | 'brief'>): string {
  if (a.brief) return a.brief;
  if (a.source === NO_USAGE_SOURCE) return 'reports no usage';
  if (/^The live reading\b.*\bfailed\b/.test(a.notes[0] ?? '')) return 'reading failed';
  return a.observedAt ? 'no weekly figure' : 'no reading yet';
}

export interface UsageRow {
  id: string;
  name: string;
  /** "76% left"; "not reported" with no weekly window; "unknown" once it started over since the reading. */
  figure: string;
  /** What is left, 0 to 100, for the meter; undefined means no meter, never an empty one. */
  left?: number;
  tone: Tone;
  stale: boolean;
  /** "resets Wed 4 Nov · read 4m ago", "no weekly figure · last report 3d ago". */
  detail?: string;
  /** The row as one sentence, for the button's name. */
  sentence: string;
  /** Why, from where and for which account, for the tooltip. */
  title: string;
  /** A Local row (wave 5 P2): its state as data; the figure reads "no quota · not running", never "not reported". */
  local?: LocalUsageState;
  /** The amber line: a running server serving less than its window. */
  warn?: string;
  /** The name of the window standing in for a weekly one the provider does not report ("billing period", "30-day
   * window"): shown beside the figure, and the figure is never called weekly. */
  period?: string;
  /** "all models", when the row's figure is the general weekly limit and per-model ones stand under it: shown beside
   * the figure, so no meter is left without a name. */
  scope?: string;
  /** Each per-model weekly limit with a figure, under the row's own (Claude: Fable). */
  models?: ModelFigure[];
  /** With no figure: why, in a few words ("reports no usage", "reading failed"), for its own line under the rows. */
  why?: string;
  /** Credits pay for its work now: the figure says so, and the used-up limit is the first pool under it. */
  paying?: PayingView;
}

/**
 * The window that stands in for a weekly one the provider does not report (shared/platform.ts, allowanceWindow: a known
 * length over a week, or the Grok CLI's billing period), so a working reading shows its figure instead of joining "not
 * reported" (2026-11-10, two reviews). Never a window of unknown length, and never a 5-hour one.
 */
export function periodOf(u: Pick<CrewUsage, 'windows'>): CrewUsageWindow | undefined {
  return allowanceWindow(u.windows);
}

/** One connected agent for the navigation's Pinned section: what is left of its weekly window and when it resets. */
export function usageRow(a: ConnectedAgentUsage, report: Pick<ConnectedUsageReport, 'staleAfterMs'>, now: number): UsageRow {
  const local = localOf(a);
  if (local) {
    const figure = localFigure(local), detail = localDetail(local), warn = localWarning(local, a.name);
    const sentence = `${a.name}: ${figure}${detail ? ` · ${detail}` : ''}`;
    return { id: a.id, name: a.name, figure, tone: '', stale: false, ...(detail ? { detail } : {}), sentence, local, ...(warn ? { warn } : {}),
      title: [sentence, warn, ...a.notes.filter((n) => n !== warn), `Source: ${a.source}`, a.scope ? `Scope: ${a.scope}` : undefined].filter(Boolean).join('\n') };
  }
  const { opts } = readingNow(a, report.staleAfterMs, now);
  const paying = payingNow(a, now);
  const lead = weeklyOf(a);
  // Limits that each cover one family of models (Antigravity's Gemini, and Claude with GPT), and no general one: none of
  // them heads the row, where it would read as the whole allowance. Each is listed under its own name, with its own reset
  // (the owner, 2026-12-17).
  const limits = a.windows.filter(x => x.kind !== 'other' && usedOf(x) !== undefined);
  const families = [...new Set(limits.flatMap(x => familyOf(x) ?? []))];
  const split = a.id === 'antigravity' && !!lead && !!modelOf(lead) && families.length > 1 && limits.every(x => familyOf(x));
  const reported = split ? undefined : lead;
  // no weekly window: the provider's own allowance period stands in, always named, so it never reads as a weekly figure
  const period = lead ? undefined : periodOf(a);
  const w = reported ? windowView(reported, now, opts) : period ? windowView(period, now, opts) : undefined;
  const seen = w?.seenText ?? agoText(a.observedAt, now);
  let detail: string | undefined;
  if (!w) detail = a.observedAt ? `no weekly figure · last report ${seen}` : undefined;
  else if (w.note === RESET_UNKNOWN) detail = `reset since the last reading${seen ? `, ${seen}` : ''}`;
  else {
    // a per-model window standing in for the general one must not read as the whole allowance (a stand-in's own name is in
    // the headline, beside its figure)
    const model = period ? undefined : /\((.+)\)$/.exec(w.label)?.[1];
    detail = [model ? `${model} only` : undefined, w.left === undefined ? w.note : undefined, shortReset(w.resetsAt, now) ?? 'reset time not reported', seen ? `${w.stale ? 'stale, read' : 'read'} ${seen}` : w.stale ? 'stale' : undefined].filter(Boolean).join(' · ');
  }
  // Every other pool the provider reported with a figure, each under its own name with its own meter (2026-11-12, the owner:
  // "Cursor has its own usage pools, and Anti-Grav has different pools depending on the model"): Claude's Fable limit
  // beside "all models", a 5-hour window, Cursor's auto and API usage under its total, Antigravity's Gemini and Claude
  // pools. A window of another meaning (Claude's extra usage, a spend limit) is never a pool, and an allowance pool
  // (kind other) is one only beside a head that is one too. A row whose own window is a per-model one says "<model>
  // only" in its detail.
  const head = reported ?? period;
  const general = !!reported && !modelOf(reported);
  const main = head?.resetsAt ? Date.parse(head.resetsAt) : NaN;
  // a family's limits stand together, in the order the provider first named each family
  const place = (x: CrewUsageWindow) => families.indexOf(familyOf(x) ?? '');
  const pools = (split ? [...a.windows].sort((x, y) => place(x) - place(y)) : a.windows).flatMap((x) => {
    if (head && x.kind === head.kind && x.label === head.label) return [];
    if (x.kind === 'other' && !(period && typeof x.windowMinutes === 'number')) return [];
    // only a window whose use the provider reported: one known by its status alone has no figure to show
    if (usedOf(x) === undefined) return [];
    const v = windowView(x, now, opts);
    if (v.left === undefined && v.note !== RESET_UNKNOWN) return [];
    const model = modelOf(x), perModel = general && !!model;
    const at = x.resetsAt ? Date.parse(x.resetsAt) : NaN;
    // its own reset only when it is another time than the row's (a minute apart is the same reset)
    const reset = Number.isFinite(at) && !(Math.abs(at - main) <= MIN) ? shortReset(x.resetsAt, now) : undefined;
    // one model's limit is out and credits serve that model alone: said on its own line, not as the row's state
    const served = !paying && a.credits && covered(x, now) ? ` · ${a.credits.name}` : '';
    const fig: ModelFigure = { name: perModel ? model! : poolName(x), figure: v.note === RESET_UNKNOWN ? 'unknown' : `${v.leftText}${served}`, ...(v.left !== undefined ? { left: v.left } : {}), tone: v.tone, ...(reset ? { reset } : {}) };
    return [{ fig, perModel }];
  });
  const models = pools.map((p) => p.fig);
  // with no weekly window and nothing standing in for one, the pools are still shown, under the runtime's name alone: a
  // 5-hour figure is never put in the row's own place, where it would read as the allowance (shared/platform.ts)
  const old = split && windowView(lead, now, opts).stale;
  if (!w && models.length) detail = seen ? `${old ? 'stale, read' : 'read'} ${seen}` : old ? 'stale' : undefined;
  const none = w || models.length ? undefined : whyNoFigure(a);
  const allModels = pools.some((p) => p.perModel);
  const said = models.map((m) => `${m.name} ${m.figure}`);
  const sentence = `${a.name}: ${w ? [`${period ? `${w.label}, ` : allModels ? `${ALL_MODELS}, ` : ''}${windowSentence(w)}`, ...said].join(' · ') : said.length ? said.join(' · ') : `weekly usage ${NOT_REPORTED}`}`;
  const why = w || split ? undefined : (a.notes[0] ?? `${a.name} has reported no weekly window that Lattice Aspect can read.`);
  const about = [...a.notes.filter((n) => n !== why), `Source: ${a.source}`, a.scope ? `Scope: ${a.scope}` : undefined];
  // a limit is used up and credits pay: the row says so in place of "0% left", and that limit keeps its meter and reset
  // under it (the owner, 2026-12-23). The row goes back to the limit's own figure by itself once it resets.
  if (paying) {
    const own: ModelFigure[] = w && head ? [{ name: poolName(head), figure: w.note === RESET_UNKNOWN ? 'unknown' : w.leftText, ...(w.left !== undefined ? { left: w.left } : {}), tone: w.tone, ...(shortReset(w.resetsAt, now) ? { reset: shortReset(w.resetsAt, now)! } : {}) }] : [];
    const list = [...own, ...models], stale = !!(w?.stale || old);
    const line = `${a.name}: ${[paying.text.toLowerCase(), paying.amount, ...list.map((m) => `${m.name} ${m.figure}${m.reset ? `, ${m.reset}` : ''}`)].filter(Boolean).join(' · ')}`;
    return { id: a.id, name: a.name, figure: paying.text, tone: 'warm', stale, detail: [paying.amount, seen ? `${stale ? 'stale, read' : 'read'} ${seen}` : stale ? 'stale' : undefined].filter(Boolean).join(' · ') || undefined, sentence: line, paying, models: list,
      title: [line, `The ${paying.limit} is used up, so ${a.credits!.name === 'credits' ? 'credits are' : 'extra usage is'} paying.`, ...about].filter(Boolean).join('\n') };
  }
  return {
    id: a.id,
    name: a.name,
    // no figure of its own but pools under it: the name alone heads them, and the row is not one of those with nothing
    figure: !w ? (models.length ? '' : NOT_REPORTED) : w.note === RESET_UNKNOWN ? 'unknown' : w.leftText,
    left: w?.left,
    tone: w?.tone ?? '',
    stale: w ? w.stale : old,
    detail,
    sentence,
    // its name as the reader gives it, without Codex's slot words: "billing period", "30-day window"
    ...(period ? { period: period.label.trim().replace(/ \((primary|secondary)\)$/i, '') } : {}),
    ...(allModels ? { scope: ALL_MODELS } : {}),
    ...(models.length ? { models } : {}),
    ...(none ? { why: none } : {}),
    title: [sentence, why, creditsWaiting(a, now), ...about].filter(Boolean).join('\n'),
  };
}

/** The status bar's readout: who has a weekly figure now and how many do not, with a line per member for its tooltip. */
export function usageSummary(report: CrewUsageReport, now: number): UsageSummary {
  const members = orderCrew(report.crew).map((u) => memberView(u, report, now));
  const known: UsageSummary['known'] = [];
  const unknown: string[] = [];
  for (const m of members) {
    // a Local row has no quota to know: it is neither a figure nor an unknown (wave 5 P2)
    if (m.local) continue;
    // a weekly window, or the one standing in for it under its own name, as the navigation shows it (2026-11-10)
    const w = m.weekly ?? m.period;
    // the provider's name, as the navigation's usage rows and the strip write it; a callsign only in the tooltip (2026-11-03)
    if (m.paying) {
      const reset = shortReset(m.paying.window.resetsAt, now);
      known.push({ id: m.id, name: m.platform, text: `${m.platform} ${m.paying.text.toLowerCase()}`, ...(reset ? { reset: `${m.paying.limit} ${reset}` } : {}), tone: 'warm', stale: !!w?.stale });
    } else if (w && w.left !== undefined) known.push({ id: m.id, name: m.platform, text: `${m.platform} ${w.leftText}${m.weekly ? '' : ` · ${w.label.toLowerCase()}`}`, reset: shortReset(w.resetsAt, now), tone: w.tone, stale: w.stale });
    else unknown.push(m.platform);
  }
  const lines = members.map((m) => `${m.platform}${m.platform === m.name ? '' : ` (${m.name})`}: ${m.paying ? `${[m.paying.text.toLowerCase(), m.paying.amount].filter(Boolean).join(', ')} · ` : ''}${m.localText ? `${m.localText}${m.warn ? ` · ${m.warn}` : ''}` : m.weekly ? windowSentence(m.weekly) : m.period ? `${m.period.label}, ${windowSentence(m.period)}` : 'weekly usage unknown'}`);
  return { known, unknown, lines };
}

export interface ServerCommand {
  id: string;
  server: LocalServerState;
  action: 'start' | 'stop';
  /** "Start Strata · Flash Next", "Stop Qwen 27B · DFlash…" (Stop asks first, so it ends in an ellipsis). */
  label: string;
  /** The server's state now, for the palette's hint. */
  hint: string;
  disabled: boolean;
}

/** The palette's "Start <server>" and "Stop <server>" (wave 5 P2): Start where a launcher is configured, offered while the
 * server is down; Stop where a clean stop is configured, offered while it runs. Both stay listed (greyed) otherwise, so
 * typing a server's name always finds them. */
export function serverCommands(list: readonly LocalServerState[]): ServerCommand[] {
  const out: ServerCommand[] = [];
  for (const s of list) {
    const hint = serverWord(s.state);
    if (s.canStart) out.push({ id: `local-start-${s.id}`, server: s, action: 'start', label: `Start ${s.label}`, hint, disabled: s.state !== 'not-running' && s.state !== 'failed' });
    if (s.canStop) out.push({ id: `local-stop-${s.id}`, server: s, action: 'stop', label: `Stop ${s.label}…`, hint, disabled: s.state !== 'running' });
  }
  return out;
}
