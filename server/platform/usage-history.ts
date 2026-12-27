import fs from 'node:fs';
import path from 'node:path';
import type { ProviderUsage } from '../../shared/orchestration.js';
import type { UsageWindowKind } from '../../shared/platform.js';
import { paidPast } from '../../shared/usage-credits.js';
import { USAGE_ALERT_AT, USAGE_HISTORY_VERSION, USAGE_KEEP_DAYS, ageText, currentWindow, paceOf, paceSentence, sameWindow, stampText, windowKey, type UsageHistoryReport, type UsageProviderHistory, type UsageReading, type UsageSwitchOn, type UsageWindowHistory } from '../../shared/usage-pace.js';
import { writeJsonAtomic } from '../store.js';
import { STALE_MS } from '../orchestration/usage.js';
import { claudeStatusLineSetup } from './usage.js';
import { configFilePath } from '../config/file.js';

/**
 * The usage reading history (upgrade plan 3.5, 2026-11-10; shared/usage-pace.ts): each reading the service already
 * receives, appended per provider and window to data/usage/history.json (its own schema version). No new source: the
 * readings are the ones the usage row is built from (orchestration.providerUsage()), offered when the row is read and
 * every five minutes by the notification center's timer. Kept small: a reading with the time of one already kept is
 * dropped, a run of an unchanged figure keeps its first and newest reading, at most one reading per ten minutes is kept
 * inside a window (a newer one replaces the one before it, never the first of a window), 60 days, and at most 3,000
 * readings per window. From it, the pace of each window and the notices at 80% and 95%, once per window each.
 */

const MIN = 60_000;
const HOUR = 60 * MIN;
const DAY = 24 * HOUR;
export const HISTORY_GAP_MS = 10 * MIN;
export const HISTORY_MAX_PER_WINDOW = 3000;
const MAX_WINDOWS = 40;
const KEEP_MS = USAGE_KEEP_DAYS * DAY;
const KIND_ORDER: Record<UsageWindowKind, number> = { weekly: 0, 'five-hour': 1, other: 2 };
const NAMES: Record<string, string> = { claude: 'Claude', codex: 'Codex', grok: 'Grok' };

export const usageHistoryFile = (dataDir: string) => path.join(dataDir, 'usage', 'history.json');

interface WindowStore {
  provider: string;
  key: string;
  kind: UsageWindowKind;
  label: string;
  readings: UsageReading[];
}

interface HistoryFile {
  version: typeof USAGE_HISTORY_VERSION;
  windows: WindowStore[];
}

/** One notice due: the highest figure crossed in a window, with the lower ones it stands for (marked seen with it). */
export interface UsageAlert {
  key: string;
  covers: string[];
  provider: string;
  threshold: number;
  usedPercent: number;
  title: string;
  body: string;
}

const iso = (t: number) => new Date(t).toISOString();
const msOf = (s: unknown): number | undefined => (typeof s === 'string' ? (Number.isFinite(Date.parse(s)) ? Date.parse(s) : undefined) : undefined);
const nameOf = (provider: string) => NAMES[provider] ?? provider;
const KINDS: readonly UsageWindowKind[] = ['weekly', 'five-hour', 'other'];

function readingOf(v: unknown): UsageReading | undefined {
  const o = v && typeof v === 'object' ? (v as Record<string, unknown>) : {};
  const at = msOf(o.at), used = o.usedPercent, reset = msOf(o.resetsAt);
  if (at === undefined || typeof used !== 'number' || !Number.isFinite(used) || used < 0 || typeof o.source !== 'string') return undefined;
  return { at: iso(at), usedPercent: Math.min(used, 1000), ...(reset !== undefined ? { resetsAt: iso(reset) } : {}), source: o.source.slice(0, 160) };
}

export class UsageHistory {
  private readonly file: string;
  private windows: WindowStore[];
  private readonly now: () => number;
  private readonly readOnly: () => boolean;

  constructor(dataDir: string, opts: { now?: () => number; readOnly?: () => boolean } = {}) {
    this.file = usageHistoryFile(dataDir);
    this.now = opts.now ?? Date.now;
    this.readOnly = opts.readOnly ?? (() => false);
    this.windows = this.load();
  }

  private load(): WindowStore[] {
    try {
      const v = JSON.parse(fs.readFileSync(this.file, 'utf8')) as Partial<HistoryFile>;
      // another version is not guessed at: the history starts again (it is a convenience, the providers' own readings stay)
      if (v?.version !== USAGE_HISTORY_VERSION || !Array.isArray(v.windows)) return [];
      const out: WindowStore[] = [];
      for (const w of v.windows.slice(0, MAX_WINDOWS)) {
        if (!w || typeof w.provider !== 'string' || !/^[a-z0-9-]{1,30}$/.test(w.provider) || typeof w.label !== 'string' || !KINDS.includes(w.kind)) continue;
        const readings = (Array.isArray(w.readings) ? w.readings : []).map(readingOf).filter((r): r is UsageReading => !!r).sort((a, b) => a.at.localeCompare(b.at));
        out.push({ provider: w.provider, key: windowKey(w.label), kind: w.kind, label: w.label.slice(0, 80), readings });
      }
      return out;
    } catch {
      return [];
    }
  }

  private save(): void {
    if (this.readOnly()) return;
    try { writeJsonAtomic(this.file, { version: USAGE_HISTORY_VERSION, windows: this.windows } satisfies HistoryFile); }
    catch (err) { console.error('[agentic-os] usage history could not be saved:', (err as Error).message); }
  }

  /** Drops what is older than 60 days and beyond each window's cap, and windows left empty; true when anything went. */
  private prune(now: number): boolean {
    const cutoff = iso(now - KEEP_MS);
    let gone = false;
    for (const w of this.windows) {
      const kept = w.readings.filter((r) => r.at >= cutoff).slice(-HISTORY_MAX_PER_WINDOW);
      if (kept.length !== w.readings.length) { w.readings = kept; gone = true; }
    }
    const left = this.windows.filter((w) => w.readings.length);
    if (left.length !== this.windows.length) gone = true;
    // the windows read least recently go first beyond the limit
    this.windows = left.sort((a, b) => b.readings[b.readings.length - 1]!.at.localeCompare(a.readings[a.readings.length - 1]!.at)).slice(0, MAX_WINDOWS);
    return gone;
  }

  /** Adds one reading to its window; true when the store changed. */
  private add(provider: string, label: string, kind: UsageWindowKind, r: UsageReading): boolean {
    const key = windowKey(label);
    let w = this.windows.find((x) => x.provider === provider && x.key === key);
    if (!w) this.windows.push((w = { provider, key, kind, label: label.trim().replace(/ \((primary|secondary)\)$/i, '').slice(0, 80), readings: [] }));
    const rs = w.readings, last = rs[rs.length - 1], prev = rs[rs.length - 2];
    if (!last || r.at > last.at) {
      if (last && prev && sameWindow(prev, last) && sameWindow(last, r)) {
        // a run of an unchanged figure keeps its first and newest reading; inside ten minutes the newer reading stands
        const flat = prev.usedPercent === last.usedPercent && last.usedPercent === r.usedPercent;
        if (flat || Date.parse(r.at) - Date.parse(prev.at) < HISTORY_GAP_MS) { rs[rs.length - 1] = r; return true; }
      }
      rs.push(r);
      return true;
    }
    // an older reading (a source that reported late) goes in its place, unless one with its time is kept
    const i = rs.findIndex((x) => x.at >= r.at);
    if (rs[i]!.at === r.at) return false;
    rs.splice(i, 0, r);
    return true;
  }

  /** Every window figure the providers reported, as readings; returns how many changed the store. */
  record(providers: readonly ProviderUsage[], now = this.now()): number {
    let changed = 0;
    for (const p of providers) {
      if (p.state === 'unavailable' || !/^[a-z0-9-]{1,30}$/.test(p.provider)) continue;
      for (const w of p.windows) {
        const used = w.usedPercent, at = msOf(w.observedAt ?? p.observedAt), reset = msOf(w.resetsAt);
        if (typeof used !== 'number' || !Number.isFinite(used) || used < 0 || at === undefined) continue;
        // a time ahead of this PC's clock is taken as now
        const r: UsageReading = { at: iso(Math.min(at, now)), usedPercent: Math.round(Math.min(used, 1000) * 10) / 10, ...(reset !== undefined ? { resetsAt: iso(reset) } : {}), source: (w.source ?? p.source).slice(0, 160) };
        if (this.add(p.provider, w.name, w.kind ?? 'other', r)) changed++;
      }
    }
    if (this.prune(now) || changed) this.save();
    return changed;
  }

  /** The kept readings of one window, oldest first (tests and the route). */
  readings(provider: string, label: string): UsageReading[] {
    return [...(this.windows.find((w) => w.provider === provider && w.key === windowKey(label))?.readings ?? [])];
  }

  /** The notices due now: per window, the highest of 80% and 95% its newest reading is at or over, unless that window has reset. */
  alerts(now = this.now()): UsageAlert[] {
    const out: UsageAlert[] = [];
    for (const w of this.windows) {
      if (w.kind === 'other') continue;
      const cur = currentWindow(w.readings), newest = cur[cur.length - 1];
      if (!newest) continue;
      const reset = msOf(newest.resetsAt);
      if (reset !== undefined && reset <= now) continue;
      const crossed = USAGE_ALERT_AT.filter((t) => newest.usedPercent >= t);
      if (!crossed.length) continue;
      // the window it belongs to: its reset to the hour, or else the time of its first reading
      const instance = reset !== undefined ? iso(Math.round(reset / HOUR) * HOUR).slice(0, 13) : `from ${cur[0]!.at}`;
      const keyOf = (t: number) => `usage:${w.provider}:${w.key}:${instance}:${t}`;
      const top = crossed[crossed.length - 1]!, name = nameOf(w.provider), pct = `${Math.round(newest.usedPercent * 10) / 10}%`;
      const resetWords = reset !== undefined ? `resets ${stampText(reset, now)}` : 'reset time not reported';
      const pace = paceOf(w.readings, now);
      out.push({
        key: keyOf(top), covers: crossed.slice(0, -1).map(keyOf), provider: w.provider, threshold: top, usedPercent: newest.usedPercent,
        title: `${name}: ${w.label} past ${top}% (${pct} used)`,
        // what is left first, as every usage row and the pace sentence say it; the use beside it, as the title names it
        body: `${Math.round(Math.max(0, 100 - newest.usedPercent) * 10) / 10}% left (${pct} used), read ${ageText(now - Date.parse(newest.at))} · ${resetWords} · ${paceSentence(pace, now, w.kind)}`,
      });
    }
    return out;
  }

  /** The route's report: per provider its windows, the newest reading, the pace, and with days > 0 the readings of those days. */
  report(providers: readonly ProviderUsage[], opts: { days?: number; switchOn?: Partial<Record<string, UsageSwitchOn>>; now?: number } = {}): UsageHistoryReport {
    const now = opts.now ?? this.now(), days = Math.max(0, Math.min(USAGE_KEEP_DAYS, opts.days ?? USAGE_KEEP_DAYS)), since = iso(now - days * DAY);
    const names = [...new Set(['claude', 'codex', ...providers.map((p) => p.provider), ...this.windows.map((w) => w.provider)])];
    const list: UsageProviderHistory[] = names.map((provider) => {
      const current = providers.find((p) => p.provider === provider);
      const windows: UsageWindowHistory[] = this.windows.filter((w) => w.provider === provider)
        .sort((a, b) => KIND_ORDER[a.kind] - KIND_ORDER[b.kind] || a.label.length - b.label.length || a.label.localeCompare(b.label))
        .map((w) => {
          const pace = paceOf(w.readings, now), latest = w.readings[w.readings.length - 1];
          return { key: w.key, kind: w.kind, label: w.label, ...(latest ? { latest } : {}), pace, paceText: paceSentence(pace, now, w.kind), ...(days > 0 ? { readings: w.readings.filter((r) => r.at >= since) } : {}) };
        });
      const paying = current && paidPast(current, now) ? current.credits : undefined;
      const switchOn = opts.switchOn?.[provider];
      return { provider, name: nameOf(provider), state: current?.state ?? 'unavailable', windows, ...(paying ? { paying } : {}), ...(switchOn ? { switchOn } : {}) };
    });
    return { schemaVersion: USAGE_HISTORY_VERSION, checkedAt: iso(now), keepDays: USAGE_KEEP_DAYS, staleAfterMs: STALE_MS, providers: list };
  }
}

/**
 * How to switch on the two readings built on 2026-11-05 and left off, for a provider with no current reading (none, or
 * stale): Claude's status line (the exact statusLine entry for this install, as System › Usage and limits offers it) and
 * Codex's account read (its config key). Agentic OS switches neither on: both need the owner's own action.
 *
 * A provider whose live reading through its own sign-in is switched on (signIn, usage.storedSignIn) gets neither: a
 * reading is on, and while it waits for its first ask or fails, the sign-in report says so in its own words (2026-11-10:
 * with all three switched on, the navigation still offered the status line and the account read as if nothing were on).
 */
export function usageSwitchOn(opts: { appRoot: string; releaseInstall?: boolean; dataDir: string; statusLineSeen: boolean; codexAccountUsage?: boolean; codexRouteApproved: boolean; signIn?: Partial<Record<string, boolean>> }, providers: readonly ProviderUsage[]): Partial<Record<string, UsageSwitchOn>> {
  const out: Partial<Record<string, UsageSwitchOn>> = {};
  // a current reading, or the live reading through the provider's own sign-in switched on
  const covered = (id: string) => opts.signIn?.[id] === true || providers.find((p) => p.provider === id)?.state === 'observed';
  if (!opts.statusLineSeen && !covered('claude')) {
    if (opts.releaseInstall) {
      out.claude = { source: 'Claude usage', text: 'Open Settings › Usage › Claude and turn on live usage. No separate Node.js installation is needed.' };
    } else {
      const { command } = claudeStatusLineSetup(opts.appRoot, opts.dataDir);
      out.claude = {
        source: 'Claude Code status line',
        text: 'Switch on Claude Code’s status-line reading: add this to your Claude Code settings (~/.claude/settings.json); Claude Code then writes a reading after each update.',
        paste: JSON.stringify({ statusLine: { type: 'command', command } }),
        file: '~/.claude/settings.json',
      };
    }
  }
  if ((opts.codexAccountUsage !== true || !opts.codexRouteApproved) && !covered('codex')) {
    const file = configFilePath(opts.dataDir);
    out.codex = opts.codexAccountUsage !== true
      ? { source: 'Codex usage', text: 'In Settings › Usage › Codex, switch on usage reading. It checks your limits without sending a message.' }
      : { source: 'Codex account read', text: 'Codex’s account read is on (providers.codexAccountUsage) but runs only while a Codex account route is approved for managed Codex, and none is.', configKey: 'providers.codexManagedRoute', file };
  }
  return out;
}

/** Records the providers' readings and hands the notices due to the notification center (which keeps each to once). */
export function observeUsage(history: UsageHistory, providers: readonly ProviderUsage[], center?: { usageAlerts(alerts: UsageAlert[]): unknown }, now?: number): void {
  try {
    history.record(providers, now);
    const due = history.alerts(now);
    if (due.length) center?.usageAlerts(due);
  } catch (err) {
    // the history is a convenience: a failure here never affects the usage row
    console.error('[agentic-os] usage history:', (err as Error).message);
  }
}
