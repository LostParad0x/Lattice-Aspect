import { useCallback, useEffect, useRef, useState } from 'react';
import { ISSUE_LIMITS, type IssueDetail, type IssueListPage, type IssueProjectSummary, type IssueQuery, type PlannedVersion } from '@shared/issues';
import type { TeamSummary } from '@shared/teams';
import { subscribeIssues, type IssueChange } from '../queries/live';
import { useTeams as useTeamList } from '../teams/teams-api';
import { issuesApi } from './api';

/**
 * What the Issues panel reads, and when (2026-11-19, package B1). Only reads: opening, restoring, pinning or moving the
 * panel asks these and nothing else (the "Workspace interactions" row; issues-workspace.test.ts). Lists come a page at a
 * time (never a whole project), the detail and its evidence only when an issue is open, and the live stream's issue
 * events (ids only) ask again for what is on screen, coalesced, while the panel is shown.
 */

/** The reads a panel makes on its own; anything else is a person's action. */
export const READS = ['projects', 'list', 'get', 'byKey', 'evidence', 'excerpt', 'activity', 'versions', 'brief'] as const;
export type Reader = Pick<typeof issuesApi, (typeof READS)[number]>;

export async function fetchList(api: Pick<Reader, 'list'>, q: IssueQuery): Promise<IssueListPage> {
  return api.list({ ...q, limit: Math.min(ISSUE_LIMITS.page.max, q.limit ?? ISSUE_LIMITS.page.default) });
}
export async function fetchDetail(api: Pick<Reader, 'get'>, projectId: string, issueId: string): Promise<IssueDetail> {
  return api.get(projectId, issueId);
}

/** Every project with issue data or registered, read once per mount and again when a project's settings change. */
export function useIssueProjects(visible: boolean): { projects: IssueProjectSummary[] | undefined; error?: string } {
  const [projects, setProjects] = useState<IssueProjectSummary[]>();
  const [error, setError] = useState<string>();
  const load = useCallback(() => { issuesApi.projects().then((r) => { setProjects(r.projects); setError(undefined); }).catch((e) => setError((e as Error).message)); }, []);
  useEffect(() => { if (visible && !projects) load(); }, [visible, projects, load]);
  useEffect(() => (visible ? subscribeIssues('*', (c) => { if (c.kind === 'project') load(); }) : undefined), [visible, load]);
  return { projects, ...(error ? { error } : {}) };
}

/** Coalesces a burst of change events into one read, at most every `ms`. */
function useCoalesced(fn: () => void, ms = 350): () => void {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const ref = useRef(fn); ref.current = fn;
  useEffect(() => () => clearTimeout(timer.current), []);
  return useCallback(() => { if (timer.current) return; timer.current = setTimeout(() => { timer.current = undefined; ref.current(); }, ms); }, [ms]);
}

export interface ListState { page?: IssueListPage; loading: boolean; error?: string; more: boolean; loadMore: () => void; reload: () => void }
/** One query's list: the first page, then more on request; the stream's events read the loaded pages again. */
export function useIssueList(q: IssueQuery | undefined, visible: boolean, scope: string | undefined): ListState {
  const [page, setPage] = useState<IssueListPage>();
  const [loading, setLoading] = useState(false);
  const [error, setError] = useState<string>();
  const key = JSON.stringify(q ?? null);
  const loaded = useRef(0), gen = useRef(0);
  const run = useCallback(async (append?: string) => {
    if (!q) return;
    const mine = ++gen.current;
    setLoading(true);
    try {
      const limit = append ? ISSUE_LIMITS.page.default : Math.max(ISSUE_LIMITS.page.default, Math.min(ISSUE_LIMITS.page.max, loaded.current));
      const r = await fetchList(issuesApi, { ...q, limit, ...(append ? { cursor: append } : {}) });
      if (mine !== gen.current) return;
      setPage((cur) => (append && cur ? { ...r, items: [...cur.items, ...r.items.filter((i) => !cur.items.some((x) => x.id === i.id))] } : r));
      loaded.current = append ? loaded.current + r.items.length : r.items.length;
      setError(undefined);
    } catch (e) { if (mine === gen.current) setError((e as Error).message); }
    finally { if (mine === gen.current) setLoading(false); }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [key]);
  useEffect(() => { loaded.current = 0; if (visible) void run(); }, [key, visible, run]);
  const soon = useCoalesced(() => void run());
  useEffect(() => (visible && scope ? subscribeIssues(scope, (c: IssueChange) => { if (c.kind === 'issue' || c.kind === 'evidence' || c.kind === 'project') soon(); }) : undefined), [visible, scope, soon]);
  return { ...(page ? { page } : {}), loading, ...(error ? { error } : {}), more: !!page?.nextCursor, loadMore: () => { if (page?.nextCursor) void run(page.nextCursor); }, reload: () => void run() };
}

export interface DetailState { detail?: IssueDetail; error?: string; missing: boolean; reload: () => void; adopt: (d: IssueDetail) => void }
/** One issue's detail, read when it opens and again when the stream says that issue changed. */
export function useIssueDetail(projectId: string | undefined, issueId: string | undefined, visible: boolean): DetailState {
  const [detail, setDetail] = useState<IssueDetail>();
  const [error, setError] = useState<string>();
  const [missing, setMissing] = useState(false);
  const gen = useRef(0);
  const load = useCallback(async () => {
    if (!projectId || !issueId) return;
    const mine = ++gen.current;
    try {
      const d = await fetchDetail(issuesApi, projectId, issueId);
      if (mine !== gen.current) return;
      setDetail(d); setError(undefined); setMissing(false);
    } catch (e) {
      if (mine !== gen.current) return;
      if ((e as { status?: number }).status === 404) setMissing(true);
      setError((e as Error).message);
    }
  }, [projectId, issueId]);
  useEffect(() => { setDetail(undefined); setMissing(false); setError(undefined); }, [projectId, issueId]);
  useEffect(() => { if (visible) void load(); }, [visible, load]);
  const soon = useCoalesced(() => void load(), 250);
  useEffect(() => (visible && projectId && issueId ? subscribeIssues(projectId, (c) => { if (c.issueId === issueId || c.kind === 'build' || c.kind === 'runtime') soon(); }) : undefined), [visible, projectId, issueId, soon]);
  // a change's answer is the issue as it is now: shown at once (a newer read wins over an older answer)
  const adopt = useCallback((d: IssueDetail) => { gen.current++; setDetail(d); setError(undefined); }, []);
  return { ...(detail ? { detail } : {}), ...(error ? { error } : {}), missing, reload: () => void load(), adopt };
}

/** A project's planned versions (for the filter and the target), read when one project is shown. */
export function useVersions(projectId: string | undefined, visible: boolean): PlannedVersion[] {
  const [versions, setVersions] = useState<PlannedVersion[]>([]);
  useEffect(() => {
    if (!projectId || !visible) return;
    let live = true;
    issuesApi.versions(projectId).then((r) => live && setVersions(r.versions)).catch(() => live && setVersions([]));
    return () => { live = false; };
  }, [projectId, visible]);
  return versions;
}

/** Share the Team panel's live list. A team added after Issues opened must
 * become selectable without a restart, including in a restored task draft. */
export function useTeams(enabled: boolean): TeamSummary[] {
  return useTeamList(enabled).data?.teams ?? [];
}
