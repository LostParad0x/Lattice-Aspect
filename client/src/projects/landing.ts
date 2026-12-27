import type { ActivityItem, Overview, OverviewProject, SummaryRefreshRun } from '@shared/types';
import type { ProjectActivitySummary } from '@shared/activity';
import type { AttentionReport } from '@shared/orchestration';
import { request } from '../api';

/**
 * The Projects panel's landing (2026-11-03, agent experiment): one row per project, scanned rather than read. The
 * counts come from the readings the rest of the app uses: working from the overview (the same agents list the crew
 * reads), waiting on the owner from the attention report's open items. Building the rows reads and changes nothing.
 */
export interface LandingRow {
  entry: OverviewProject;
  working: number;
  waiting: number;
  lastActivityAt?: string;
}

/** Open attention items (not acknowledged, snoozed or resolved) per project. */
export function waitingByProject(report: AttentionReport | undefined): Map<string, number> {
  const out = new Map<string, number>();
  for (const i of report?.items ?? []) if (!i.mark && i.projectId) out.set(i.projectId, (out.get(i.projectId) ?? 0) + 1);
  return out;
}

/** Live sessions first, then items waiting on the owner, then the most recent activity, then the name. */
export function landingRows(overview: Pick<Overview, 'projects'> | undefined, waiting: ReadonlyMap<string, number>): LandingRow[] {
  return (overview?.projects ?? [])
    .filter((e) => !e.project.archived)
    .map((entry) => ({ entry, working: entry.agents.working, waiting: waiting.get(entry.project.id) ?? 0, lastActivityAt: entry.lastActivityAt }))
    .sort((a, b) => b.working - a.working || b.waiting - a.waiting || (b.lastActivityAt ?? '').localeCompare(a.lastActivityAt ?? '') || a.entry.project.name.localeCompare(b.entry.project.name));
}

/** "2 working · 1 needs you", or "Quiet" when neither. */
export function rowWords(r: Pick<LandingRow, 'working' | 'waiting'>): string {
  const parts = [r.working ? `${r.working} working` : '', r.waiting ? `${r.waiting} need${r.waiting === 1 ? 's' : ''} you` : ''].filter(Boolean);
  return parts.length ? parts.join(' · ') : 'Quiet';
}

/** The projects "Refresh all stale" would refresh: a summary that is out of date. */
export function staleIds(overview: Pick<Overview, 'projects'> | undefined): string[] {
  return (overview?.projects ?? []).filter((e) => !e.project.archived && e.summary && e.summaryStale).map((e) => e.project.id);
}

/** "Refreshing 2 of 5", "Refreshed 5", "Refreshed 4, 1 failed". */
export function runWords(run: SummaryRefreshRun): string {
  const total = run.projectIds.length, settled = run.done.length + run.failed.length;
  if (!run.finishedAt) return `Refreshing ${Math.min(settled + 1, total)} of ${total}`;
  if (!total) return 'Nothing was out of date';
  return `Refreshed ${run.done.length}${run.failed.length ? `, ${run.failed.length} failed` : ''}`;
}

/** One line of a project page's activity list: the week's sessions, events, commits and note changes, and Live Activity's operations. */
export interface PageActivityLine {
  id: string;
  at: string;
  kind: ActivityItem['kind'] | 'live';
  text: string;
  agentKey?: string;
  /** A Live Activity operation: it opens there with its evidence. */
  live?: { sessionKey: string; eventId: string; status: string };
}

/**
 * The project page's one activity list (2026-11-03): "What happened" (seven days) and "Live activity" (the last day's
 * operations) merged, newest first, inside one window of seven days.
 */
export function pageActivity(activity: readonly ActivityItem[], live: ProjectActivitySummary | undefined, nowMs = Date.now(), days = 7): PageActivityLine[] {
  const since = new Date(nowMs - days * 86_400_000).toISOString();
  const lines: PageActivityLine[] = [
    ...activity.map((a) => ({ id: a.id, at: a.at, kind: a.kind, text: a.text, ...(a.agentKey ? { agentKey: a.agentKey } : {}) })),
    ...(live?.latest ?? []).map((l) => ({ id: `live:${l.eventId}`, at: l.at, kind: 'live' as const, text: l.line, live: { sessionKey: l.sessionKey, eventId: l.eventId, status: l.status } })),
  ];
  return lines.filter((l) => l.at >= since).sort((a, b) => b.at.localeCompare(a.at) || a.id.localeCompare(b.id));
}

/** The landing's two routes (POST goes through the page key, as every change does). */
export const landingApi = {
  refreshStale: () => request<SummaryRefreshRun>('POST', '/api/projects/summaries/refresh-stale', {}),
  refreshRun: () => request<{ run: SummaryRefreshRun | null }>('GET', '/api/projects/summaries/refresh').then((r) => r.run ?? undefined),
};
