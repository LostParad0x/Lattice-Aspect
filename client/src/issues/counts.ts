import { useEffect, useSyncExternalStore } from 'react';
import { emptyTally, type IssueCounts, type IssueProjectCounts, type IssueTally } from '@shared/issues';
import { useModuleOn } from '../modules';
import { subscribeIssues } from '../queries/live';
import { useQueryVisibility } from '../queries/shared';
import { issuesApi } from './api';

/**
 * The issue counts the page shows (2026-11-20, the count cards; docs/ISSUES-RELEASES.md "The count cards"): one read of
 * GET /api/issues/counts (every registered project's figures, which the service works out from its index and caches),
 * shared by every reader on screen: the Issues panel's cards, the navigation's Inbox chip and Home's region. It is read
 * when the first reader appears and again, coalesced, when the live stream says an issue changed, while at least one
 * reader is shown. Nothing is read on a timer, and nothing at all while the module is off or no reader is shown.
 */

export interface CountsState { data?: IssueCounts; error?: string; at?: number }

let state: CountsState = {};
const listeners = new Set<() => void>();
let readers = 0;
let inflight = false;
let again = false;
let stale = true;
let stopLive: (() => void) | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
const COALESCE_MS = 400;

const emit = () => { for (const l of listeners) l(); };
function read(): void {
  if (inflight) { again = true; return; }
  inflight = true;
  stale = false;
  void issuesApi.counts()
    .then((data) => { state = { data, at: Date.now() }; })
    .catch((e: Error) => { state = { ...state, error: e.message }; })
    .finally(() => { inflight = false; emit(); if (again) { again = false; read(); } });
}
/** A burst of change events is one read, a moment after the first. */
function soon(): void {
  if (timer) return;
  timer = setTimeout(() => { timer = undefined; if (readers > 0) read(); else stale = true; }, COALESCE_MS);
}
/** One reader on screen: the first reads (when what is on hand may be old) and follows the live stream; the last stops it. */
export function followCounts(): () => void {
  readers++;
  if (readers === 1) {
    stopLive = subscribeIssues('*', (c) => { if (c.kind === 'issue' || c.kind === 'project' || c.kind === 'evidence') soon(); });
    // with no reader shown, changes were not followed: the figures on hand may be old, so they are read again
    if (stale || !state.data) read();
  }
  return () => {
    readers--;
    if (readers === 0) { stopLive?.(); stopLive = undefined; stale = true; }
  };
}

const subscribe = (l: () => void) => { listeners.add(l); return () => { listeners.delete(l); }; };
const snap = () => state;

/** The counts, for a reader that is shown (`enabled`); a hidden reader neither reads nor follows changes. */
export function useIssueCounts(enabled: boolean): CountsState {
  // a panel's own visibility, else the window's (queries/shared.ts): a hidden window follows nothing either
  // Navigation can mount before health returns. Wait for the module list before the first read.
  const issuesOn = useModuleOn('issues');
  const on = useQueryVisibility(enabled) && issuesOn;
  useEffect(() => (on ? followCounts() : undefined), [on]);
  const snapshot = useSyncExternalStore(subscribe, snap, snap);
  return on ? snapshot : {};
}

/** One project's figures from the counts on hand (undefined while not read; an empty tally for a project with none). */
export function projectTally(data: IssueCounts | undefined, projectId: string | undefined): IssueTally | undefined {
  if (!data) return undefined;
  if (!projectId) return data.totals;
  return data.projects.find((p) => p.projectId === projectId) ?? emptyTally();
}

/**
 * The projects with open issues (archived ones left out): most in the Inbox first, then most open (Home's order), or by
 * name (the All projects view, as mock C lists them).
 */
export function projectsWithOpen(data: IssueCounts | undefined, order: 'inbox' | 'name' = 'inbox'): IssueProjectCounts[] {
  const list = (data?.projects ?? []).filter((p) => p.open > 0 && !p.archived);
  return list.sort((a, b) => (order === 'name' ? 0 : b.byStatus.inbox - a.byStatus.inbox || b.open - a.open) || a.name.localeCompare(b.name));
}

/** Tests only: forget what was read and who reads, or start from given counts. */
export function resetIssueCounts(data?: IssueCounts): void {
  state = data ? { data, at: Date.now() } : {}; readers = 0; inflight = false; again = false; stale = !data; stopLive?.(); stopLive = undefined;
  if (timer) clearTimeout(timer);
  timer = undefined;
  emit();
}
