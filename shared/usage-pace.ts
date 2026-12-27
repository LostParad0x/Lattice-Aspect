import type { ISODate } from './types.js';
import type { UsageWindowKind } from './platform.js';
import type { UsageCredits } from './usage-credits.js';

/**
 * Usage history and pace (upgrade plan 3.5, 2026-11-10): every usage reading the service already receives (Claude's
 * rate_limit_event and status line, Codex's rollouts, daemon and account read; server/orchestration/usage.ts) is kept per
 * provider and window for 60 days (server/platform/usage-history.ts), and the readings inside the current window give an
 * estimate of the pace. The estimate is the change in the figure between the oldest and the newest reading of the window,
 * divided by the time between them, carried forward from the newest reading: to 100% before the reset, or to the figure
 * at the reset. It is said as what is left, the unit every usage row is in (2026-11-12: a row read "99% left" over "finish
 * the week at about 5%", which was the percent used). It is always called an estimate, says how many readings and how old
 * the newest is, and gives no estimate
 * from fewer than three readings, readings that span under an hour, or a newest reading over six hours old. Subscription
 * limits are dynamic and partly unknown, so nothing here says a run will fit. Pure functions, read alike by the service,
 * the navigation, Home and the Team Run dialog.
 */

export const USAGE_HISTORY_VERSION = 1;
export const USAGE_KEEP_DAYS = 60;
export const PACE_MIN_READINGS = 3;
export const PACE_MAX_AGE_MS = 6 * 60 * 60 * 1000;
export const PACE_MIN_SPAN_MS = 60 * 60 * 1000;
/** The figures that raise a notice, once per window each. */
export const USAGE_ALERT_AT = [80, 95] as const;

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
/** A fall of more than this many points between two readings means the window started over between them. */
const DROP = 2;
const WEEKDAYS = ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'];
const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

/** One reading as kept: when it was read, the percent used as the provider reported it, its window's reset and its source. */
export interface UsageReading {
  at: ISODate;
  usedPercent: number;
  resetsAt?: ISODate;
  source: string;
}

export type PaceState = 'estimate' | 'not-enough' | 'reset';

export interface UsagePace {
  /** estimate: a projection from the readings; not-enough: no estimate, and why; reset: the window started over after the newest reading. */
  state: PaceState;
  /** Readings inside the current window. */
  readings: number;
  newestAt?: ISODate;
  /** The newest reading's figure. */
  usedPercent?: number;
  resetsAt?: ISODate;
  /** Why there is no estimate. */
  reason?: string;
  /** Points per hour between the oldest and newest reading of the window. */
  ratePerHour?: number;
  /** When the figure reaches 100% at this pace, when that comes before the reset (or the reset is not known). */
  fullAt?: ISODate;
  /** The figure at the reset at this pace, when 100% does not come first. */
  endPercent?: number;
}

/** How to switch on a reading that is off, for a provider with no current reading (exact text to paste, or the config key). */
export interface UsageSwitchOn {
  /** The reading it switches on: "Claude Code status line", "Codex account read". */
  source: string;
  /** One sentence: what to do. */
  text: string;
  /** The exact text to paste (Claude's statusLine entry, from scripts/claude-statusline.mjs). */
  paste?: string;
  /** The exact config key (Codex: providers.codexAccountUsage). */
  configKey?: string;
  /** The file it goes in. */
  file?: string;
}

export interface UsageWindowHistory {
  /** windowKey(label). */
  key: string;
  kind: UsageWindowKind;
  /** As the provider's reader names it: "weekly window", "5-hour window", "weekly window (Opus)". */
  label: string;
  latest?: UsageReading;
  pace: UsagePace;
  /** paceSentence(pace) as of the report. */
  paceText: string;
  /** Every kept reading of this window, oldest first, within the days asked for (absent when none were asked for). */
  readings?: UsageReading[];
}

export interface UsageProviderHistory {
  provider: string;
  name: string;
  /** The provider's reading now, as the usage row has it. */
  state: 'observed' | 'stale' | 'unavailable';
  windows: UsageWindowHistory[];
  /** Credits or extra usage pay for its work now, since a limit is used up: what they are, with the amount when given. */
  paying?: UsageCredits;
  /** Present when the provider has no current reading and a reading that is switched off would give one. */
  switchOn?: UsageSwitchOn;
}

/** GET /api/platform/usage/history: the kept readings and the pace of each window, read-only. */
export interface UsageHistoryReport {
  schemaVersion: number;
  checkedAt: ISODate;
  keepDays: number;
  staleAfterMs: number;
  providers: UsageProviderHistory[];
}

/** The store's key for a window: its name without Codex's slot words, so "weekly window (secondary)" is "weekly window". */
export function windowKey(label: string): string {
  return label.trim().replace(/ \((primary|secondary)\)$/i, '').toLowerCase() || 'window';
}

const ms = (iso: string | undefined): number | undefined => {
  if (!iso) return undefined;
  const t = Date.parse(iso);
  return Number.isFinite(t) ? t : undefined;
};

/** Whether two readings (a before b) belong to the same window: its reset had not passed, it did not move, the figure did not fall. */
export function sameWindow(a: UsageReading, b: UsageReading): boolean {
  const ar = ms(a.resetsAt), br = ms(b.resetsAt), bt = ms(b.at) ?? 0;
  if (ar !== undefined && ar <= bt) return false;
  if (ar !== undefined && br !== undefined && Math.abs(ar - br) > HOUR) return false;
  return b.usedPercent >= a.usedPercent - DROP;
}

/** The readings of the window the newest reading belongs to, oldest first (readings sorted by time). */
export function currentWindow(readings: readonly UsageReading[]): UsageReading[] {
  if (!readings.length) return [];
  let i = readings.length - 1;
  while (i > 0 && sameWindow(readings[i - 1]!, readings[i]!)) i--;
  return readings.slice(i);
}

/** "just now", "12 min ago", "5 h ago", "3 days ago". */
export function ageText(diff: number): string {
  const m = Math.max(0, Math.round(diff / MIN));
  if (m < 1) return 'just now';
  if (m < 60) return `${m} min ago`;
  const h = Math.round(m / 60);
  return h < 48 ? `${h} h ago` : `${Math.round(h / 24)} days ago`;
}

/** "Thu 14:00" within the coming six days, else "Thu 19 Nov, 14:00", in this machine's time zone. */
export function stampText(at: number, now: number): string {
  const d = new Date(at), hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  return at > now && at - now < 6 * DAY ? `${WEEKDAYS[d.getDay()]} ${hm}` : `${WEEKDAYS[d.getDay()]} ${d.getDate()} ${MONTHS[d.getMonth()]}, ${hm}`;
}

/** The pace of the current window from its readings (sorted by time), or why there is none. */
export function paceOf(all: readonly UsageReading[], now: number): UsagePace {
  const w = currentWindow(all);
  const newest = w[w.length - 1];
  if (!newest) return { state: 'not-enough', readings: 0, reason: 'no readings yet' };
  const base = { readings: w.length, newestAt: newest.at, usedPercent: newest.usedPercent, ...(newest.resetsAt ? { resetsAt: newest.resetsAt } : {}) };
  const reset = ms(newest.resetsAt), at = ms(newest.at) ?? now;
  if (reset !== undefined && reset <= now) return { ...base, state: 'reset', reason: 'the window reset after the newest reading' };
  if (w.length < PACE_MIN_READINGS) return { ...base, state: 'not-enough', reason: `${w.length} reading${w.length === 1 ? '' : 's'} in this window, ${PACE_MIN_READINGS} needed` };
  if (now - at > PACE_MAX_AGE_MS) return { ...base, state: 'not-enough', reason: `the newest reading is ${ageText(now - at).replace(/ ago$/, '')} old, over six hours` };
  const first = w[0]!, span = at - (ms(first.at) ?? at);
  if (span < PACE_MIN_SPAN_MS) return { ...base, state: 'not-enough', reason: 'the readings span under an hour' };
  const rate = (newest.usedPercent - first.usedPercent) / (span / HOUR);
  const ratePerHour = Math.round(Math.max(0, rate) * 1000) / 1000;
  if (newest.usedPercent >= 100) return { ...base, state: 'estimate', ratePerHour, fullAt: newest.at };
  if (rate <= 0) return { ...base, state: 'estimate', ratePerHour: 0, endPercent: newest.usedPercent };
  const full = at + ((100 - newest.usedPercent) / rate) * HOUR;
  if (reset !== undefined && full >= reset) return { ...base, state: 'estimate', ratePerHour, endPercent: Math.round((newest.usedPercent + rate * ((reset - at) / HOUR)) * 10) / 10 };
  return { ...base, state: 'estimate', ratePerHour, fullAt: new Date(full).toISOString() };
}

/**
 * "about 30% left", from the percent used: what is left, to the nearest five (to the point within ten of either end),
 * and never rounded down to nothing while something is left.
 */
export function aboutLeft(used: number): string {
  const left = Math.min(100, Math.max(0, 100 - used));
  const r = left < 10 || left > 90 ? Math.round(left) : Math.round(left / 5) * 5;
  return `about ${left > 0 ? Math.max(1, r) : 0}% left`;
}

function windowWord(kind: UsageWindowKind | undefined): string {
  return kind === 'weekly' ? 'the week' : kind === 'five-hour' ? 'the 5-hour window' : 'the window';
}

/** What the estimate says, without the readings, as what is left: "at this pace, none left by Thu 14:00", "on track to
 * finish the week with about 30% left". */
export function paceClaim(p: UsagePace, now: number, kind?: UsageWindowKind): string | undefined {
  if (p.state !== 'estimate') return undefined;
  if ((p.usedPercent ?? 0) >= 100) return 'at the limit at the newest reading';
  const full = ms(p.fullAt);
  if (full !== undefined) return `at this pace, none left by ${stampText(full, now)}${p.resetsAt ? '' : ' (reset time not reported)'}`;
  if (p.ratePerHour === 0) return `no use across the readings, ${aboutLeft(p.endPercent ?? p.usedPercent ?? 0)}${p.resetsAt ? ' at the reset' : ''}`;
  return `on track to finish ${windowWord(kind)} with ${aboutLeft(p.endPercent ?? 0)}`;
}

/**
 * The pace as one sentence: "Estimate from 5 readings, newest 12 min ago: at this pace, none left by Thu 14:00", "No
 * estimate yet: it needs a few more readings", or that the window reset after the newest reading.
 */
export function paceSentence(p: UsagePace, now: number, kind?: UsageWindowKind): string {
  if (p.state === 'reset') return 'Reset since the newest reading: no estimate until new readings arrive';
  const at = ms(p.newestAt);
  if (p.state === 'not-enough') return at !== undefined && now - at > PACE_MAX_AGE_MS ? `No estimate: the newest reading is ${ageText(now - at).replace(/ ago$/, '')} old` : 'No estimate yet: it needs a few more readings';
  return `Estimate from ${p.readings} readings, newest ${at !== undefined ? ageText(now - at) : 'of unknown age'}: ${paceClaim(p, now, kind)}`;
}
