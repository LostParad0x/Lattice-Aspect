import { useCallback, useEffect, useRef, useState } from 'react';
import type { BuildRecord, IssueDetail, PlannedVersion, RecordsPage, ReleaseRecord, RuntimeView, VersionView } from '@shared/issues';
import { subscribeIssues } from '../queries/live';
import { issueNotesApi, issuesApi, type ReleaseDraftView } from '../issues/api';

/**
 * What the Releases panel reads, and when (2026-11-20, package B2). Only reads: opening, restoring, pinning or moving the
 * panel asks these and nothing else (issues-workspace and releases-panel tests). A project's builds, versions, releases and
 * runtime are read when it is shown; a version's comparison, a release's notes draft and an issue's labels only when they
 * are opened. The live stream's issue events (ids and a kind, never content) re-read only the kind that changed,
 * coalesced, while the panel is shown: no polling and no full rescans.
 */

/** The reads the panel makes on its own; anything else is a person's action. */
export const RELEASE_READS = ['projects', 'versions', 'version', 'builds', 'build', 'releases', 'runtime', 'get', 'list'] as const;
export const NOTES_READS = ['draft', 'revisions', 'preview'] as const;

type Kind = 'builds' | 'versions' | 'releases' | 'runtime';
/** How many builds one read brings (G1: the service pages them; before, every build came at once). */
export const BUILDS_FIRST_PAGE = 50;
const KIND_OF: Partial<Record<string, Kind[]>> = { build: ['builds'], version: ['versions'], release: ['releases'], runtime: ['runtime'], project: ['builds', 'versions', 'releases', 'runtime'] };

/** Coalesces a burst of change events into one call, at most every `ms`. */
export function useCoalesced(fn: () => void, ms = 400): () => void {
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  const ref = useRef(fn); ref.current = fn;
  useEffect(() => () => clearTimeout(timer.current), []);
  return useCallback(() => { if (timer.current) return; timer.current = setTimeout(() => { timer.current = undefined; ref.current(); }, ms); }, [ms]);
}

export interface ProjectRecords {
  builds?: BuildRecord[]; versions?: PlannedVersion[]; releases?: ReleaseRecord[]; runtime?: RuntimeView;
  error?: string; loading: boolean; reload: (kinds?: Kind[]) => void;
  /** G1: the builds come a page at a time from the service (newest first); this says whether more wait, and reads them. */
  buildsMore: boolean; moreBuilds: () => void;
  /** Bumped on every change event for this project (issue changes included), so a version's comparison reads again. */
  tick: number;
  /** Bumped only when a build, version, release or runtime record changed, so a build or a notes draft reads again. */
  recordTick: number;
}
/** One project's release records, read when it is shown and again (only the kind that changed) when the stream says so. */
export function useProjectRecords(projectId: string | undefined, visible: boolean): ProjectRecords {
  const [builds, setBuilds] = useState<BuildRecord[]>();
  const [buildsPage, setBuildsPage] = useState<RecordsPage>();
  const [versions, setVersions] = useState<PlannedVersion[]>();
  const [releases, setReleases] = useState<ReleaseRecord[]>();
  const [runtime, setRuntime] = useState<RuntimeView>();
  const [error, setError] = useState<string>();
  const [loading, setLoading] = useState(false);
  const [tick, setTick] = useState(0);
  const [recordTick, setRecordTick] = useState(0);
  const gen = useRef(0);
  const dirty = useRef(new Set<Kind>());
  const load = useCallback(async (kinds: Kind[] = ['builds', 'versions', 'releases', 'runtime']) => {
    if (!projectId) return;
    const mine = gen.current;
    setLoading(true);
    try {
      await Promise.all(kinds.map(async (k) => {
        if (k === 'builds') { const r = await issuesApi.builds(projectId, { limit: BUILDS_FIRST_PAGE }); if (mine === gen.current) { setBuilds(r.builds); setBuildsPage(r.page); } }
        if (k === 'versions') { const r = await issuesApi.versions(projectId); if (mine === gen.current) setVersions(r.versions); }
        if (k === 'releases') { const r = await issuesApi.releases(projectId); if (mine === gen.current) setReleases(r.releases); }
        if (k === 'runtime') { const r = await issuesApi.runtime(projectId); if (mine === gen.current) setRuntime(r); }
      }));
      if (mine === gen.current) setError(undefined);
    } catch (e) { if (mine === gen.current) setError((e as Error).message); }
    finally { if (mine === gen.current) setLoading(false); }
  }, [projectId]);
  // the next page of builds, after those shown; a change event reads the first page again
  const moreBuilds = useCallback(async () => {
    if (!projectId || !buildsPage?.nextCursor) return;
    const mine = gen.current;
    try { const r = await issuesApi.builds(projectId, { cursor: buildsPage.nextCursor, limit: BUILDS_FIRST_PAGE }); if (mine === gen.current) { setBuilds((b) => [...(b ?? []), ...r.builds.filter((x) => !(b ?? []).some((y) => y.id === x.id))]); setBuildsPage(r.page); } }
    catch (e) { if (mine === gen.current) setError((e as Error).message); }
  }, [projectId, buildsPage]);
  useEffect(() => { gen.current++; setBuildsPage(undefined); setBuilds(undefined); setVersions(undefined); setReleases(undefined); setRuntime(undefined); setError(undefined); }, [projectId]);
  useEffect(() => { if (visible && projectId) void load(); }, [visible, projectId, load]);
  const soon = useCoalesced(() => { const kinds = [...dirty.current]; dirty.current.clear(); if (kinds.length) { void load(kinds); setRecordTick((t) => t + 1); } setTick((t) => t + 1); });
  useEffect(() => (visible && projectId ? subscribeIssues(projectId, (c) => { for (const k of KIND_OF[c.kind] ?? []) dirty.current.add(k); if (c.kind === 'issue' || KIND_OF[c.kind]) soon(); }) : undefined), [visible, projectId, soon]);
  return { ...(builds ? { builds } : {}), ...(versions ? { versions } : {}), ...(releases ? { releases } : {}), ...(runtime ? { runtime } : {}), ...(error ? { error } : {}), loading, reload: (k) => void load(k), buildsMore: !!buildsPage?.nextCursor, moreBuilds: () => void moreBuilds(), tick, recordTick };
}

/** One read, made when its key changes or `tick` moves, with a stale answer dropped. */
export function useRead<T>(key: string | undefined, read: () => Promise<T>, visible: boolean, tick = 0): { value?: T; error?: string; status?: number; reload: () => void; adopt: (v: T) => void } {
  const [value, setValue] = useState<T>();
  const [error, setError] = useState<string>();
  const [status, setStatus] = useState<number>();
  const gen = useRef(0);
  const ref = useRef(read); ref.current = read;
  const load = useCallback(async () => {
    if (!key) return;
    const mine = ++gen.current;
    try { const v = await ref.current(); if (mine === gen.current) { setValue(v); setError(undefined); setStatus(undefined); } }
    catch (e) { if (mine === gen.current) { setError((e as Error).message); setStatus((e as { status?: number }).status); } }
  }, [key]);
  useEffect(() => { setValue(undefined); setError(undefined); setStatus(undefined); }, [key]);
  useEffect(() => { if (visible && key) void load(); }, [visible, key, tick, load]);
  const adopt = useCallback((v: T) => { gen.current++; setValue(v); setError(undefined); }, []);
  return { ...(value !== undefined ? { value } : {}), ...(error ? { error } : {}), ...(status ? { status } : {}), reload: () => void load(), adopt };
}

export const readVersion = (projectId: string, versionId: string) => (): Promise<VersionView> => issuesApi.version(projectId, versionId);
export const readBuild = (projectId: string, ref: string) => async (): Promise<BuildRecord> => (await issuesApi.build(projectId, ref)).build;
export const readDraft = (projectId: string, releaseId: string) => (): Promise<ReleaseDraftView> => issueNotesApi.draft(projectId, releaseId);
/** Every build a list of builds and a runtime view name, so a build outside the page read still has its label (G1). */
export function namedBuilds(builds: readonly BuildRecord[], runtime?: RuntimeView): BuildRecord[] {
  const have = new Set(builds.map((b) => b.buildId));
  const more = Object.entries(runtime?.labels ?? {}).filter(([id]) => !have.has(id)).map(([buildId, label]) => ({ buildId, label, number: Number(/^B(\d+)$/.exec(label)?.[1] ?? NaN) }) as unknown as BuildRecord);
  return more.length ? [...builds, ...more] : [...builds];
}
export const readIssue = (projectId: string, issueId: string) => (): Promise<IssueDetail> => issuesApi.get(projectId, issueId);

/**
 * The all-projects overview: per project with issue data, its newest builds and its instances, read once when the
 * overview is shown, at most three projects at a time and at most 24 projects.
 */
export interface OverviewRow { projectId: string; builds?: BuildRecord[]; runtime?: RuntimeView; error?: string }
export function useOverview(projectIds: readonly string[] | undefined, visible: boolean): Record<string, OverviewRow> {
  const [rows, setRows] = useState<Record<string, OverviewRow>>({});
  const key = (projectIds ?? []).slice(0, 24).join(',');
  useEffect(() => {
    if (!visible || !key) return;
    let live = true;
    const ids = key.split(',');
    let next = 0;
    const worker = async () => {
      while (live && next < ids.length) {
        const id = ids[next++]!;
        try {
          const [b, r] = await Promise.all([issuesApi.builds(id, { limit: 3 }), issuesApi.runtime(id)]);
          if (live) setRows((m) => ({ ...m, [id]: { projectId: id, builds: b.builds.slice(0, 3), runtime: r } }));
        } catch (e) { if (live) setRows((m) => ({ ...m, [id]: { projectId: id, error: (e as Error).message } })); }
      }
    };
    void Promise.all([worker(), worker(), worker()]);
    return () => { live = false; };
  }, [key, visible]);
  return rows;
}
