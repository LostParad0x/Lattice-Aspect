import { RUNTIME_NAME } from '@shared/identity';
import { localDay } from '@shared/usage-analytics';
import { LOCAL_RUNTIME_NAMES, TOKEN_RANGES, TOKEN_RUNTIMES, fromSessions, type TokenDayRuntime, type TokenRange, type TokenSourceKind, type TokenUsageReport } from '@shared/usage-tokens';
import type { Backend } from '@shared/unified';
import type { LocalRuntime } from '@shared/local-runtimes';

/**
 * The Usage page's Activity section (2026-11-19), put into words: one stacked bar a day of the tokens each runtime's
 * finished turns counted, and one row per runtime (every runtime, always listed) with its turns and what it read fresh, read
 * from the cache, wrote and its total. Pure functions of the report (GET /api/platform/usage/tokens) and the time now.
 * Counts only: nothing is priced and nothing is set against an allowance. A figure no turn reported stays "not
 * reported", never 0; a runtime with nothing counted says so; one whose usage field names no real turn has shown yet says
 * "not yet seen", where the row is, not in a footnote.
 *
 * Since 2026-11-20 Claude and Codex are read from their own session files (every session on the PC; a turn there is a
 * prompt the person sent) and the others count the turns run through Agentic OS: each row says which, visibly, so an
 * empty row is explained, and the notes above the chart say since when each source has counts.
 */

export const NOT_REPORTED = 'not reported';
export const NOT_YET_SEEN = 'not confirmed yet';

const MONTHS = ['Jan', 'Feb', 'Mar', 'Apr', 'May', 'Jun', 'Jul', 'Aug', 'Sep', 'Oct', 'Nov', 'Dec'];

export interface ActivitySegment { runtime: Backend; tokens: number }
export interface ActivityDay {
  day: string;
  /** "19 Nov". */
  label: string;
  segments: ActivitySegment[];
  total: number;
  turns: number;
  /** One sentence per bar, for its tooltip and spoken value. */
  sentence: string;
}

export interface ActivityRow {
  runtime: Backend;
  name: string;
  /** turns counted; 0 when nothing was counted in the range. */
  turns: number;
  /** Each column's figure as words: a count, or "not reported"; absent when nothing was counted at all. */
  fresh?: string;
  cached?: string;
  written?: string;
  total?: string;
  /** The exact counts behind the words, for the tooltip. */
  exact: string;
  /** "Nothing counted in this range", or that its turns reported no token figure. */
  empty?: string;
  /** Its usage field names have not shown on a real turn yet (and rest on nothing established). */
  notYetSeen: boolean;
  /** What its row says about that: "field names not yet seen"; for Local, which is two runtimes, by name ("Hermes field
   * names not yet seen") for each local runtime with turns in the range whose names have not shown. */
  unseenNote?: string;
  /** The runtime's own reported cost over the range, as its own report ("$1.24 as Claude Code reported it"). */
  cost?: string;
  /** Where its counts come from, and that in words on its row. */
  source: TokenSourceKind;
  sourceNote: string;
}

export const SESSIONS_NOTE = 'every conversation saved on this PC';
export const MANAGED_NOTE = 'counts only what ran in Lattice Aspect';
export const TURNS_NOTE = 'Turns: for Claude and Codex, the prompts you sent. Their tool calls and sub-agents add tokens, not turns. For the others, each reply that ran in Lattice Aspect.';

export interface ActivityView {
  range: TokenRange;
  days: ActivityDay[];
  /** The largest day's total, for the bars' scale; 0 when nothing was counted. */
  max: number;
  rows: ActivityRow[];
  /** Runtimes with tokens in the range, in the app's order, for the legend. */
  legend: Backend[];
  /** Nothing at all counted in the range. */
  empty: boolean;
  /** Since when each source has counts, and what is still being read: one sentence each. */
  notes: string[];
}

/** "640 MB": bytes, short. */
export function bytesText(n: number): string {
  if (n < 1024 * 1024) return `${Math.max(1, Math.round(n / 1024))} kB`;
  if (n < 1024 * 1024 * 1024) return `${Math.round(n / (1024 * 1024))} MB`;
  return `${Math.round(n / (1024 * 1024 * 102.4)) / 10} GB`;
}

/** "1,234", "12.4k", "3.21M": a count, short. */
export function tokenText(n: number): string {
  if (n < 10_000) return Math.round(n).toLocaleString('en-US');
  if (n < 1_000_000) return `${Math.round(n / 100) / 10}k`;
  if (n < 1_000_000_000) return `${Math.round(n / 10_000) / 100}M`;
  return `${Math.round(n / 10_000_000) / 100}B`;
}

const nameOf = (r: Backend) => RUNTIME_NAME[r];
const dayLabel = (day: string) => { const [, m, d] = day.split('-'); return `${Number(d)} ${MONTHS[Number(m) - 1]}`; };
const longDay = (day: string) => { const [y, m, d] = day.split('-'); return `${Number(d)} ${MONTHS[Number(m) - 1]} ${y}`; };
export const rangeOf = (v: unknown): TokenRange => ((TOKEN_RANGES as readonly unknown[]).includes(v) ? (v as TokenRange) : 30);

/** A day's tokens for a runtime: the reported total, else what its parts add up to; 0 when it reported none. */
export function dayTokens(b: TokenDayRuntime | undefined): number {
  if (!b) return 0;
  if (b.total !== undefined) return b.total;
  return (b.input ?? 0) + (b.cacheRead ?? 0) + (b.cacheWrite ?? 0) + (b.output ?? 0);
}

type Sum = { turns: number; counted: number; local?: Partial<Record<LocalRuntime, number>>; input?: number; cacheRead?: number; cacheWrite?: number; output?: number; total?: number; cost?: number };
const plus = (a: number | undefined, b: number | undefined) => (b === undefined ? a : (a ?? 0) + b);

export function activityView(report: TokenUsageReport | undefined, range: TokenRange, now: number): ActivityView {
  const byDay = new Map((report?.rows ?? []).map((r) => [r.day, r.runtimes]));
  const days: ActivityDay[] = [];
  const sums = new Map<Backend, Sum>(TOKEN_RUNTIMES.map((r) => [r, { turns: 0, counted: 0 }]));
  for (let i = range - 1; i >= 0; i--) {
    const day = localDay(now, -i), runtimes = byDay.get(day) ?? {};
    const segments: ActivitySegment[] = [];
    let turns = 0;
    for (const r of TOKEN_RUNTIMES) {
      const b = runtimes[r];
      if (!b) continue;
      turns += b.turns;
      const s = sums.get(r)!;
      s.turns += b.turns; s.counted += b.counted;
      for (const [l, n] of Object.entries(b.local ?? {}) as Array<[LocalRuntime, number]>) (s.local ??= {})[l] = (s.local[l] ?? 0) + n;
      s.input = plus(s.input, b.input); s.cacheRead = plus(s.cacheRead, b.cacheRead); s.cacheWrite = plus(s.cacheWrite, b.cacheWrite); s.output = plus(s.output, b.output); s.cost = plus(s.cost, b.reportedCostUsd);
      const t = dayTokens(b);
      if (b.counted || b.total !== undefined) s.total = plus(s.total, t);
      if (t > 0) segments.push({ runtime: r, tokens: t });
    }
    const total = segments.reduce((n, x) => n + x.tokens, 0);
    const said = segments.map((x) => `${nameOf(x.runtime)} ${tokenText(x.tokens)}`).join(', ');
    days.push({ day, label: dayLabel(day), segments, total, turns, sentence: `${longDay(day)}: ${total ? `${tokenText(total)} tokens (${said})` : turns ? `${turns} turn${turns === 1 ? '' : 's'}, no token figure reported` : 'nothing counted'}` });
  }
  const rows: ActivityRow[] = TOKEN_RUNTIMES.filter(r => r !== 'cursor' || !!sums.get(r)?.turns).map((r) => {
    const s = sums.get(r)!, names = report?.names[r];
    // Local is two runtimes: each local runtime with turns in the range is judged by its own names
    const unseenLocal = r === 'local' ? (Object.keys(s.local ?? {}) as LocalRuntime[]).filter((l) => (s.local![l] ?? 0) > 0 && names?.parts?.[l] && !names.parts[l]!.established && !names.parts[l]!.seenAt) : [];
    const notYetSeen = r === 'local' ? unseenLocal.length > 0 : !!names && !names.established && !names.seenAt;
    const unseenNote = !notYetSeen ? undefined : r === 'local' ? `${unseenLocal.map((l) => LOCAL_RUNTIME_NAMES[l]).join(' and ')} figures ${NOT_YET_SEEN}` : `figures ${NOT_YET_SEEN}`;
    const fig = (n: number | undefined) => (n === undefined ? NOT_REPORTED : tokenText(n));
    const fresh = s.input === undefined && s.cacheWrite === undefined ? undefined : (s.input ?? 0) + (s.cacheWrite ?? 0);
    const exact = [`${s.turns} turn${s.turns === 1 ? '' : 's'}`, ...([['read fresh', fresh], ['read from the cache', s.cacheRead], ['written', s.output], ['total', s.total]] as const).map(([k, v]) => `${k}: ${v === undefined ? NOT_REPORTED : Math.round(v).toLocaleString('en-US')}`)].join(' · ');
    const source: TokenSourceKind = report?.sources?.[r]?.kind ?? (fromSessions(r) ? 'sessions' : 'managed');
    const base = { runtime: r, name: nameOf(r), turns: s.turns, exact, notYetSeen, ...(unseenNote ? { unseenNote } : {}), ...(s.cost !== undefined && s.cost > 0 ? { cost: `$${s.cost.toFixed(2)} as the tool itself reported it` } : {}), source, sourceNote: source === 'sessions' ? SESSIONS_NOTE : MANAGED_NOTE };
    // a session file's day may hold a sub-agent's or a long turn's tokens with no new prompt: counted, with no turn
    if (!s.turns && s.total === undefined) return { ...base, empty: 'Nothing counted in this range' };
    if (s.total === undefined) return { ...base, empty: `${s.turns} turn${s.turns === 1 ? '' : 's'}, no token figure reported` };
    return { ...base, fresh: fig(fresh), cached: fig(s.cacheRead), written: fig(s.output), total: fig(s.total) };
  });
  const max = Math.max(0, ...days.map((d) => d.total));
  const legend = TOKEN_RUNTIMES.filter((r) => days.some((d) => d.segments.some((x) => x.runtime === r)));
  return { range, days, max, rows, legend, empty: rows.every((r) => r.empty === 'Nothing counted in this range'), notes: report ? activityNotes(report) : [] };
}

const list = (names: string[]) => (names.length < 2 ? names.join('') : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`);

/** One sentence for the runtimes read from their session files and one for the others: since when each has counts. */
export function activityNotes(report: TokenUsageReport, supplemental = false): string[] {
  const kinds = TOKEN_RUNTIMES.filter(r => r !== 'cursor').map((r) => ({ r, s: report.sources?.[r] ?? { kind: fromSessions(r) ? ('sessions' as const) : ('managed' as const) } }));
  const files = kinds.filter((k) => k.s.kind === 'sessions'), managed = kinds.filter((k) => k.s.kind === 'managed' && !(supplemental && (k.r === 'antigravity' || k.r === 'opencode')));
  const notes: string[] = [];
  if (files.length) {
    const who = list(files.map((k) => nameOf(k.r)));
    const reading = files.some((k) => k.s.reading);
    const left = files.reduce((n, k) => ({ files: n.files + (k.s.reading?.files ?? 0), bytes: n.bytes + (k.s.reading?.bytes ?? 0) }), { files: 0, bytes: 0 });
    const since = files.map((k) => k.s.since).filter((d): d is string => !!d).sort()[0];
    if (reading) notes.push(left.bytes ? `Reading ${who}’s saved conversations from the last 90 days: ${left.files.toLocaleString('en-US')} file${left.files === 1 ? '' : 's'} (${bytesText(left.bytes)}) left. The figures fill in as it goes.` : `${who}’s saved conversations from the last 90 days are about to be read. The figures fill in as it goes.`);
    else notes.push(`${who}: every conversation saved on this PC${since ? `, with counts from ${longDay(since)}` : '; none has a count yet'}.`);
  }
  if (managed.length) {
    const who = list(managed.map((k) => nameOf(k.r)));
    const since = managed.map((k) => k.s.since).filter((d): d is string => !!d).sort()[0] ?? report.firstDay;
    notes.push(`${who} count only what ran in Lattice Aspect${since ? `, since ${longDay(since)}` : '; none has been counted yet'}.`);
  }
  return notes;
}
