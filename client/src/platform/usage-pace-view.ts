import { PACE_MAX_AGE_MS, ageText, paceClaim, paceSentence, windowKey, type UsageHistoryReport, type UsageProviderHistory, type UsageSwitchOn, type UsageWindowHistory } from '@shared/usage-pace';
import type { ConnectedUsageReport } from '@shared/platform';
import type { Backend } from '@shared/unified';
import { runtimeWithCallsign } from '@shared/identity';
import { creditsAmount, creditsText } from '@shared/usage-credits';
import { agoText, shortReset, usageRow } from './usage-view';

/**
 * Usage pace in words for the navigation, Home and the Team Run dialog (upgrade plan 3.5; shared/usage-pace.ts): the pace
 * line under a provider's figure, the line saying how to switch on a reading that is off, and one line per provider a
 * Team Run would use. Pure functions of the history report and the time now. An estimate is always called one, and no
 * line says a run will fit: a warning is plain words and never blocks anything.
 */

/** The provider whose readings a usage row stands for: the runtime rows ("claude", "codex") and the crew's (Orion, Kepler). */
export function rowProvider(id: string): 'claude' | 'codex' | undefined {
  if (id === 'claude' || id === 'orion') return 'claude';
  if (id === 'codex' || id === 'kepler') return 'codex';
  return undefined;
}

export function providerHistory(h: UsageHistoryReport | undefined, provider: string | undefined): UsageProviderHistory | undefined {
  return provider ? h?.providers.find((p) => p.provider === provider) : undefined;
}

/** The window a row's figure comes from (its label), else the general weekly window, else any weekly one, else the first. */
export function windowFor(p: UsageProviderHistory | undefined, label?: string): UsageWindowHistory | undefined {
  if (!p) return undefined;
  const key = label ? windowKey(label) : undefined;
  return (key ? p.windows.find((w) => w.key === key) : undefined) ?? p.windows.find((w) => w.key === 'weekly window') ?? p.windows.find((w) => w.kind === 'weekly') ?? p.windows[0];
}

/** That window and no other: a window standing in for a weekly one has a pace only from its own readings. */
export function windowExact(p: UsageProviderHistory | undefined, label: string | undefined): UsageWindowHistory | undefined {
  return p && label ? p.windows.find((w) => w.key === windowKey(label)) : undefined;
}

/** The pace line under a provider's figure in the navigation, or none until there is an estimate (2026-12-23: "1 reading in
 * this window, 3 needed" sat under every provider there; the Usage panel and the Team Run dialog still say why there is none).
 * exact: only the window named (a stand-in for a weekly one), never the fallbacks of windowFor. */
export function paceLine(h: UsageHistoryReport | undefined, rowId: string, label: string | undefined, now: number, exact = false): string | undefined {
  const p = providerHistory(h, rowProvider(rowId)), w = exact ? windowExact(p, label) : windowFor(p, label);
  if (!w || !w.latest || w.pace.state !== 'estimate') return undefined;
  return paceSentence(w.pace, now, w.kind);
}

/** How to switch on a reading that is off, for a row whose provider has no current reading. */
export function switchOnFor(h: UsageHistoryReport | undefined, rowId: string): UsageSwitchOn | undefined {
  return providerHistory(h, rowProvider(rowId))?.switchOn;
}

/** The switch-on line as one string: the sentence, then the exact paste or config key. */
export function switchOnText(s: UsageSwitchOn): string {
  return [s.text, s.paste ? `Paste: ${s.paste}` : s.configKey ? `Key: ${s.configKey}` : undefined].filter(Boolean).join(' ');
}

export interface UsageFigure {
  id: string;
  /** "37%" left, or "–" with no current figure. */
  value: string;
  /** "Claude weekly left"; for a window standing in for a weekly one, its own name: "Codex 30-day window left". */
  label: string;
  /** One short line: the estimate's claim, the row's own detail, "stale · read 39h ago", or that the reading is off. */
  note?: string;
  /** Everything, for the tooltip: the row's sentence, the pace sentence, how to switch the reading on. */
  title: string;
  stale: boolean;
  /** At or over 80% used, or credits paying. */
  high: boolean;
}

/** Home's usage figures: one per connected provider whose readings Agentic OS keeps (Claude, Codex), what is left this week. */
export function homeUsageFigures(report: ConnectedUsageReport | undefined, h: UsageHistoryReport | undefined, now: number): UsageFigure[] {
  return (report?.agents ?? []).filter((a) => rowProvider(a.id) && !a.local).map((a): UsageFigure => {
    const row = usageRow(a, report!, now), p = providerHistory(h, rowProvider(a.id)), s = switchOnFor(h, a.id);
    // a limit is used up and credits pay: the figure is what they have left, "0%" of a week only when no amount was given
    if (row.paying) {
      const c = a.credits!, amount = creditsAmount(c), reset = shortReset(row.paying.window.resetsAt, now);
      return {
        id: a.id, value: c.balance !== undefined ? new Intl.NumberFormat('en-US', { notation: 'compact', maximumFractionDigits: 1, roundingMode: 'floor' } as Intl.NumberFormatOptions).format(c.balance) : amount?.figure ?? '0%',
        label: `${a.name} ${amount?.unit ?? `${row.paying.limit.replace(/ limit$/, '')} left`}`,
        note: [row.stale ? 'stale' : undefined, row.paying.text.toLowerCase(), reset ? `${row.paying.limit} ${reset}` : undefined].filter(Boolean).join(' · '),
        title: row.title, stale: row.stale, high: true,
      };
    }
    // a window standing in for a weekly one is named, never called weekly, and paced only from its own readings (2026-11-10)
    const w = row.period ? windowExact(p, row.period) : windowFor(p, a.weekly?.label);
    const pace = w?.latest && w.pace.state !== 'reset' ? w.pace : undefined;
    const age = agoText(a.observedAt, now);
    const note = s && row.left === undefined ? 'reading off · how to switch on in Weekly usage'
      : row.stale ? `stale${age ? ` · read ${age}` : ''}`
      : pace?.state === 'estimate' ? `estimate · ${paceClaim(pace, now, w!.kind)}`
      : row.detail;
    return {
      id: a.id, value: row.left !== undefined ? `${Math.floor(row.left)}%` : '–', label: `${a.name} ${row.period ?? 'weekly'} left`, ...(note ? { note } : {}),
      title: [row.sentence, pace ? paceSentence(pace, now, w!.kind) : undefined, s ? switchOnText(s) : undefined].filter(Boolean).join('\n'),
      stale: row.stale, high: row.left !== undefined && row.left <= 20,
    };
  });
}

const pct = (n: number) => `${Math.round(n * 10) / 10}%`;
/** What is left at a percent used, never under nothing. */
const left = (used: number) => pct(Math.max(0, 100 - used));
const resetPassed = (iso: string | undefined, now: number) => !!iso && Date.parse(iso) <= now;

export interface RunUsageLine {
  provider: Backend;
  name: string;
  /** "Claude: 37% left of the weekly window (63% used), read 12 min ago · 5-hour window 60% left": what is left, as the
   * usage rows and the pace sentence under it say it (2026-11-12). */
  text: string;
  /** The pace sentence, when the provider's readings are kept. */
  pace?: string;
  /** Plain words: the newest reading at or over 80%, or older than six hours. Never blocks the start. */
  warn?: string;
  switchOn?: UsageSwitchOn;
}

/** One line per provider the team would use, in the order the teammates list them. */
export function runUsageLines(backends: readonly Backend[], h: UsageHistoryReport | undefined, now: number): RunUsageLine[] {
  return [...new Set(backends)].map((b): RunUsageLine => {
    const name = runtimeWithCallsign(b);
    if (b === 'local') return { provider: b, name, text: `${name}: local · no quota` };
    if (b !== 'claude' && b !== 'codex') return { provider: b, name, text: `${name}: reports no usage to this PC` };
    if (!h) return { provider: b, name, text: `${name}: usage not read yet` };
    const p = providerHistory(h, b), w = windowFor(p), latest = w?.latest;
    const switchOn = p?.switchOn ? { switchOn: p.switchOn } : {};
    if (!w || !latest) return { provider: b, name, text: `${name}: no usage reading yet`, ...switchOn };
    const age = now - Date.parse(latest.at), warns: string[] = [];
    // credits pay for this run from its first turn: said before it starts, with what they have left
    if (p!.paying) return { provider: b, name, text: `${name}: using ${p!.paying.name}${creditsText(p!.paying) ? `, ${creditsText(p!.paying)}` : ''}, since a limit of its plan is used up · read ${ageText(age)}`, warn: `Note: this run spends ${p!.paying.name}. Starting is still up to you.` };
    if (resetPassed(latest.resetsAt, now)) return { provider: b, name, text: `${name}: the ${w.label} reset since the newest reading (${ageText(age)}), current use unknown`, ...switchOn };
    // the 5-hour window beside the weekly one, while it is still the window it was read in
    const short = p!.windows.find((x) => x.kind === 'five-hour' && x !== w && x.latest && !resetPassed(x.latest.resetsAt, now));
    for (const x of [w, short]) if (x?.latest && x.latest.usedPercent >= 80) warns.push(`the ${x.label} has ${left(x.latest.usedPercent)} left, 20% or under`);
    if (age > PACE_MAX_AGE_MS) warns.push(`the newest reading is ${ageText(age).replace(/ ago$/, '')} old, so the figure may be out of date`);
    return {
      provider: b, name,
      text: `${name}: ${left(latest.usedPercent)} left of the ${w.label} (${pct(latest.usedPercent)} used), read ${ageText(age)}${short?.latest ? ` · ${short.label} ${left(short.latest.usedPercent)} left` : ''}`,
      pace: paceSentence(w.pace, now, w.kind),
      ...(warns.length ? { warn: `Note: ${warns.join('; ')}. Starting is still up to you.` } : {}),
      ...switchOn,
    };
  });
}
