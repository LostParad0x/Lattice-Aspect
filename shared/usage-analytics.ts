import { dayOf, TOKEN_FIELDS, type TokenCounts, type TokenDay, type TokenDayRuntime, type TokenUsageReport } from './usage-tokens.js';
import type { Backend } from './unified.js';
import type { LocalRuntime } from './local-runtimes.js';

/** Owner's Usage panel only. No filenames, working directories, message titles, task bodies or provider payloads. */
export interface UsageFact extends TokenDayRuntime {
  day: string;
  /** Local hour on the service PC. A missing timestamp never becomes midnight. */
  hour?: number;
  runtime: Backend;
  localRuntime?: LocalRuntime;
  projectId?: string;
  agentId?: string;
  sessionId?: string;
  model?: string;
  teamId?: string;
  runId?: string;
  taskId?: string;
  actionId?: string;
  swarm?: boolean;
  worker?: boolean;
  legacy?: boolean;
  /** Supplemental readings have no implicit owner and never manufacture managed turns. */
  origin?: 'external' | 'summary';
}

export interface UsageAnalytics {
  revision?: string;
  report: TokenUsageReport;
  today: string;
  zone: string;
  facts: UsageFact[];
  projects: Record<string, string>;
  participants: Record<string, { name: string; slot?: number }>;
  teams: Record<string, string>;
  /** Count of days without full detail, including retention, prior builds and incomplete indexing. */
  gaps: number;
  indexing: boolean;
  incomplete: boolean;
  devices?: Record<string, string>;
  remote?: { id: string; projectId?: string; driver: string; amount: number; elapsedSeconds?: number; hourlyUsd?: number; basis: string; at: string; uncertain: boolean }[];
  meterError?: boolean;
  antigravityHistory?: { status: 'missing' | 'partial' | 'ready' | 'unavailable'; missing: number; skipped: number };
  openCodeHistory?: { status: 'missing' | 'partial' | 'ready' | 'unavailable'; skipped: number };
  /** Monetary readings are separate from session token rows. Never sum both for the same native turn. */
  costs: Array<Pick<UsageFact, 'day' | 'projectId' | 'runtime' | 'agentId' | 'model' | 'sessionId' | 'actionId' | 'teamId' | 'runId' | 'taskId' | 'swarm'> & { reportedCostUsd: number }>;
}

/** Date arithmetic on calendar days, including when a day is 23 or 25 hours long. */
export function localDay(at: number, shift: number): string {
  const d = new Date(at);
  d.setDate(d.getDate() + shift);
  return dayOf(d.getTime());
}

export function calendar(last: string, length: number): string[] {
  const end = Date.parse(last + 'T00:00:00Z');
  return Array.from({ length }, (_, i) => new Date(end - (length - 1 - i) * 86400000).toISOString().slice(0, 10));
}

export function accumulate(into: TokenDayRuntime, part: TokenDayRuntime) {
  into.turns += part.turns;
  into.counted += part.counted;
  for (const key of TOKEN_FIELDS) {
    const value = part[key];
    if (value !== undefined) into[key] = (into[key] ?? 0) + value;
  }
  for (const local of ['strata', 'hermes'] as const) {
    const n = part.local?.[local];
    if (n !== undefined) (into.local ??= {})[local] = (into.local?.[local] ?? 0) + n;
  }
}

export function byDay(rows: readonly UsageFact[]): TokenDay[] {
  const days = new Map<string, TokenDay>();
  for (const f of rows) {
    let d = days.get(f.day);
    if (!d) days.set(f.day, d = { day: f.day, runtimes: {} });
    accumulate(d.runtimes[f.runtime] ??= { turns: 0, counted: 0 }, f);
  }
  return [...days.values()].sort((a, b) => a.day.localeCompare(b.day));
}

/** Include only observations with comparable cache/input fields. Reasoning is an annotation on output. */
export function cacheRatio(rows: readonly TokenCounts[]): number | undefined {
  let read = 0, input = 0;
  for (const r of rows) {
    if (r.input === undefined || r.cacheRead === undefined) continue;
    read += r.cacheRead;
    input += r.input + r.cacheRead + (r.cacheWrite ?? 0);
  }
  return input ? read / input : undefined;
}
