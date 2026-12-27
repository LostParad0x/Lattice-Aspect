/**
 * Health in one place (upgrade plan 1.7, 2026-11-10): one list of what Agentic OS depends on and whether each part is
 * as it should be. The service keeps a small registry of checks (server/health): each is read-only and bounded in time,
 * runs on a slow timer and never on a poll, and answers with a state, one plain sentence and, when something needs
 * doing, one line saying what to do. The list is served by GET /api/system/health, shown at the top of the System panel
 * and summed up by one dot in the status bar; the MCP gateway's get_system_status carries the same list.
 *
 * A check that cannot be made safely says "unknown" with the reason. It never guesses, and it never reads a credential:
 * a gateway key's expiry comes from what the gateway publishes about its own clients (ids and dates only).
 */
export type HealthState = 'ok' | 'warning' | 'failing' | 'unknown';
export const HEALTH_STATES: readonly HealthState[] = ['failing', 'warning', 'unknown', 'ok'];
export const HEALTH_STATE_WORD: Record<HealthState, string> = { ok: 'Fine', warning: 'Warning', failing: 'Failing', unknown: 'Not known' };

export interface HealthRow {
  /** Unique in the list: the check's id, or `<check>:<part>` when one check reports several things (a news source, a runtime, a key). */
  id: string;
  /** The check that produced it: what "run again" takes. */
  check: string;
  title: string;
  /** An optional reading left off by choice is healthy and has no corrective action. */
  off?: true;
  state: HealthState;
  /** One plain sentence: what is wrong, or what was found when nothing is. */
  sentence: string;
  /** What to do about it: a command, a setting or where to click. Absent when nothing needs doing. */
  fix?: string;
  /** When its check last ran. */
  ranAt: string;
}

/** A check as the registry holds it: how often the timer runs it, and when it last ran and for how long. */
export interface HealthCheckInfo { id: string; title: string; everyMs: number; ranAt?: string; ms?: number; running?: boolean }

export interface HealthReport {
  /** When this answer was put together. Reading it runs nothing: the rows are what the checks last found. */
  checkedAt: string;
  /** The worst state in the list: failing, else warning, else ok. Unknown only while no check has run yet. */
  state: HealthState;
  counts: Record<HealthState, number>;
  /** Failing first, then warnings, then what is not known, then what is fine. */
  rows: HealthRow[];
  checks: HealthCheckInfo[];
  /** A check is running now. */
  running: boolean;
}

export const emptyHealthCounts = (): Record<HealthState, number> => ({ ok: 0, warning: 0, failing: 0, unknown: 0 });

/** The worst state among rows: failing, else warning, else ok; unknown when there is nothing to go by. */
export function worstHealth(rows: ReadonlyArray<Pick<HealthRow, 'state'>>): HealthState {
  if (rows.some((r) => r.state === 'failing')) return 'failing';
  if (rows.some((r) => r.state === 'warning')) return 'warning';
  return rows.some((r) => r.state === 'ok') ? 'ok' : 'unknown';
}

/** The list in a few words, for the status bar's dot and a tooltip: "1 failing · 2 warnings", or "All clear". */
export function healthSummary(r: Pick<HealthReport, 'counts' | 'state'>): string {
  const { failing, warning, unknown } = r.counts;
  if (!failing && !warning) return r.state === 'unknown' ? 'Not checked yet' : `All clear${unknown ? ` · ${unknown} not known` : ''}`;
  return [failing ? `${failing} failing` : '', warning ? `${warning} warning${warning === 1 ? '' : 's'}` : ''].filter(Boolean).join(' · ');
}

/** The limits a row's words are cut to. 200 is what the gateway's labels carry, so its list reads the same as the page's. */
export const HEALTH_LIMITS = { title: 80, sentence: 420, fix: 700, rows: 80 } as const;
