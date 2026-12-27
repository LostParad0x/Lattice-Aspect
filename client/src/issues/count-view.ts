import { ISSUE_STATUSES, OPEN_STATUSES, type IssuePriority, type IssueStatus, type IssueTally, type IssueType } from '@shared/issues';
import { PRIORITY_LABEL, statusLabel, TYPE_LABEL } from './view';

/**
 * What the count cards say (2026-11-20; mock B, C and D of docs/design/issue-counts-reference-2026-11-20), worked out from
 * a tally the service made from its index (shared/issues.ts IssueTally). Wording only: every figure is a count the tally
 * holds, and no line claims more than it does (BUILD-RECORD rule 1). A row's bar is its share of the largest row in its
 * card, as the Usage cards draw theirs; the percentage beside it is its share of the card's whole.
 */

export type CountKind = 'status' | 'type' | 'priority';
export interface CountRow { kind: CountKind; value: string; label: string; count: number; share: number; bar: number; cls: string }

/** "Open" in the interface's own words: said once where the figure is. */
export const OPEN_MEANS = 'Open means every status but Closed and Cancelled.';
/** The order the cards list types and priorities in (the mock's). */
export const TYPE_ORDER: readonly IssueType[] = ['bug', 'improvement', 'idea', 'general'];
export const PRIORITY_ORDER: readonly IssuePriority[] = ['urgent', 'high', 'medium', 'low'];
/** The six open statuses Home's tiles and the project cards' legends show. */
export const OPEN_ORDER: readonly IssueStatus[] = OPEN_STATUSES;

/**
 * A click on a row: that one filter set on the list or board below, or cleared when it was the one set. The panel's own
 * parameters change and nothing else (a view change; no record, no request).
 */
export function togglePatch(current: { status?: string; type?: string; priority?: string }, kind: CountKind, value: string): { status?: string } | { type?: string } | { priority?: string } {
  if (kind === 'status') return { status: current.status === value ? undefined : value };
  if (kind === 'type') return { type: current.type === value ? undefined : value };
  return { priority: current.priority === value ? undefined : value };
}

const pct = (n: number, of: number) => (of > 0 ? Math.round((n / of) * 100) : 0);
function rows<V extends string>(kind: CountKind, values: readonly V[], counts: Record<V, number>, of: number, label: (v: V) => string, cls: (v: V) => string): CountRow[] {
  const max = Math.max(0, ...values.map((v) => counts[v] ?? 0));
  return values.map((v) => ({ kind, value: v, label: label(v), count: counts[v] ?? 0, share: pct(counts[v] ?? 0, of), bar: max > 0 ? Math.round(((counts[v] ?? 0) / max) * 100) : 0, cls: cls(v) }));
}

/** Every status, closed and cancelled included; each share is of every issue. */
export const statusRows = (t: IssueTally) => rows('status', ISSUE_STATUSES, t.byStatus, t.total, statusLabel, (s) => `ic-s-${s}`);
/** Open issues by type; each share is of the open issues. */
export const typeRows = (t: IssueTally) => rows('type', TYPE_ORDER, t.byType, t.open, (v) => TYPE_LABEL[v], (v) => `ic-t-${v}`);
/** Open issues by priority; "No priority" only when some open issue has none (the mock's four otherwise). */
export function priorityRows(t: IssueTally): CountRow[] {
  const order: IssuePriority[] = t.byPriority.none ? [...PRIORITY_ORDER, 'none'] : [...PRIORITY_ORDER];
  return rows('priority', order, t.byPriority, t.open, (v) => PRIORITY_LABEL[v], (v) => `ic-p-${v}`);
}

const plural = (n: number, one: string, many = `${one}s`) => `${n} ${n === 1 ? one : many}`;
/** Whole days between two instants, as a reader says them. */
export function daysAgo(iso: string | undefined, now: number): string | undefined {
  if (!iso) return undefined;
  const ms = now - Date.parse(iso);
  if (!Number.isFinite(ms)) return undefined;
  const d = Math.floor(ms / 86_400_000);
  return d <= 0 ? 'today' : d === 1 ? 'yesterday' : `${d} days ago`;
}

/** The three cards' big figures, units and second lines. */
export function statusCard(t: IssueTally): { figure: number; unit: string; aside: string; sub: string } {
  const parts = [`${t.byStatus.inbox} in the Inbox`, `${t.byStatus.blocked} blocked`, `${t.byStatus.testing} in Testing`];
  return { figure: t.open, unit: 'open', aside: `${t.total} in all`, sub: parts.join(' · ') };
}
export function typeCard(t: IssueTally, now: number): { figure: number; unit: string; aside: string; sub: string } {
  const bugs = t.byType.bug;
  const when = daysAgo(t.facts.oldestOpenBugAt, now);
  const sub = bugs ? [`${t.facts.urgentBugs} of them urgent`, when ? (bugs === 1 ? `filed ${when}` : `the oldest was filed ${when}`) : ''].filter(Boolean).join(' · ') : 'No open bugs';
  return { figure: bugs, unit: bugs === 1 ? 'bug' : 'bugs', aside: 'open issues', sub };
}
export function priorityCard(t: IssueTally): { figure: number; unit: string; aside: string; sub: string } {
  const u = t.byPriority.urgent, h = t.byPriority.high;
  const urgent = `${u} urgent${u && t.facts.urgentInProgress ? (t.facts.urgentInProgress === u ? ', in progress' : `, ${t.facts.urgentInProgress} in progress`) : ''}`;
  const high = `${h} high${h && t.facts.highNotStarted ? `, ${t.facts.highNotStarted} not started` : ''}`;
  return { figure: u + h, unit: 'urgent or high', aside: 'open issues', sub: `${urgent} · ${high}` };
}

/** The collapsed cards: one compact line of the figures that matter most. */
export function compactLine(t: IssueTally): Array<{ cls?: string; text: string; filter?: { kind: CountKind; value: string } }> {
  return [
    { text: `${t.open} open` },
    { cls: 'ic-s-inbox', text: `${t.byStatus.inbox} Inbox`, filter: { kind: 'status', value: 'inbox' } },
    { cls: 'ic-s-blocked', text: `${t.byStatus.blocked} Blocked`, filter: { kind: 'status', value: 'blocked' } },
    { cls: 'ic-s-testing', text: `${t.byStatus.testing} Testing`, filter: { kind: 'status', value: 'testing' } },
    { cls: 'ic-t-bug', text: plural(t.byType.bug, 'bug'), filter: { kind: 'type', value: 'bug' } },
    { cls: 'ic-p-high', text: `${t.byPriority.urgent + t.byPriority.high} urgent or high` },
  ];
}

/** A project card's segmented bar: one segment per open status that has issues, sized by its count. */
export function segments(t: IssueTally): Array<{ status: IssueStatus; count: number; cls: string }> {
  return OPEN_ORDER.filter((s) => t.byStatus[s] > 0).map((s) => ({ status: s, count: t.byStatus[s], cls: `ic-s-${s}` }));
}
/** A project card's chips: its open issues by type, how many are high priority, and how many urgent when there are any. */
export function projectChips(t: IssueTally): Array<{ cls: string; count: number; word: string }> {
  return [
    { cls: 'ic-t-bug', count: t.byType.bug, word: t.byType.bug === 1 ? 'bug' : 'bugs' },
    { cls: 'ic-t-improvement', count: t.byType.improvement, word: t.byType.improvement === 1 ? 'improvement' : 'improvements' },
    { cls: 'ic-t-idea', count: t.byType.idea, word: t.byType.idea === 1 ? 'idea' : 'ideas' },
    { cls: 'ic-t-general', count: t.byType.general, word: 'general' },
    ...(t.byPriority.urgent ? [{ cls: 'ic-p-urgent', count: t.byPriority.urgent, word: 'urgent' }] : []),
    { cls: 'ic-p-high', count: t.byPriority.high, word: 'high priority' },
  ];
}
/** Home's second line on a project card: bugs and high priority (and urgent, when there is any). */
export const homeLine = (t: IssueTally) => [plural(t.byType.bug, 'bug'), ...(t.byPriority.urgent ? [`${t.byPriority.urgent} urgent`] : []), `${t.byPriority.high} high priority`].join(' · ');

/** What a Home tile says under its figure (mock A's words where it had them), "none" when its count is zero. */
export const TILE_NOTE: Record<IssueStatus, string> = { inbox: 'decisions and triage', backlog: 'not scheduled', ready: 'can start now', 'in-progress': 'started', blocked: 'waiting on something', testing: 'waits on a check', closed: 'resolved', cancelled: 'not wanted' };
