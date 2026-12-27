import type { ProjectSummary } from '@shared/types';

/**
 * What the Needs-you list takes from project summaries (2026-11-03, daily-use audit): each summary's "waiting on you"
 * items and its out-of-date flag, now with the summary's age. A summary older than a week is not trusted to say what is
 * waiting: its project collapses into one row ("Harbor Echo's summary is 29 days old") with Refresh, instead of a month
 * of inferred items that read as current.
 */
export const SUMMARY_TRUST_DAYS = 7;
const DAY = 86_400_000;

export interface SummaryNeedSource {
  project: { id: string; name: string };
  summary?: Pick<ProjectSummary, 'createdAt' | 'waiting'>;
  summaryStale: boolean;
  summaryStaleReason?: string;
}

export type SummaryNeed =
  | { kind: 'waiting'; key: string; projectId: string; projectName: string; text: string; ageDays: number }
  | { kind: 'aged'; key: string; projectId: string; projectName: string; ageDays: number; waiting: number }
  | { kind: 'stale'; key: string; projectId: string; projectName: string; ageDays: number; reason?: string };

export const ageDaysOf = (iso: string, now: number): number => Math.max(0, Math.floor((now - Date.parse(iso)) / DAY));

/** "today", "1 day old", "29 days old". */
export function ageText(days: number): string {
  return days < 1 ? 'today' : `${days} day${days === 1 ? '' : 's'} old`;
}

export function summaryNeeds(projects: readonly SummaryNeedSource[], now: number): SummaryNeed[] {
  const out: SummaryNeed[] = [];
  for (const o of projects) {
    const s = o.summary;
    if (!s) continue;
    const ageDays = ageDaysOf(s.createdAt, now), id = o.project.id, name = o.project.name;
    if (ageDays > SUMMARY_TRUST_DAYS) {
      // the key carries the summary's date, so a row the owner set aside comes back when a new summary is written
      out.push({ kind: 'aged', key: `s-${id}-${s.createdAt.slice(0, 10)}`, projectId: id, projectName: name, ageDays, waiting: s.waiting.length });
      continue;
    }
    s.waiting.slice(0, 2).forEach((w, i) => out.push({ kind: 'waiting', key: `w-${id}-${i}`, projectId: id, projectName: name, text: w.text, ageDays }));
    if (o.summaryStale) out.push({ kind: 'stale', key: `s-${id}`, projectId: id, projectName: name, ageDays, ...(o.summaryStaleReason ? { reason: o.summaryStaleReason } : {}) });
  }
  return out;
}
