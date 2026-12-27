import { ApiError } from '../../api';
import { sharedQuery, useShared, type SharedQuery } from '../../queries/shared';
import { pushedInterval, pushedQuery, subscribeCollab } from '../../queries/live';

/**
 * The tabs' reads (package P3), each a shared query per project: however many places show one project's runs, terminals
 * or administration view, it is read once on one timer while one is on screen, and read again at once when the live
 * stream says that project changed (the service sends `{ type: 'collab', p: <project> }` for agent, share and lifecycle
 * changes: ids and the kind only). With the stream up the polls slow right down. A read that answers 404 means the thing
 * is gone (its last value is dropped); any other failure keeps the last value on screen with the error beside it.
 */

const gone = (error: unknown) => error instanceof ApiError && error.status === 404;
/** Queries kept between reads, per kind of read (a tab shows one project at a time). */
const KEPT = 24;

export interface ProjectRead<T> {
  /** The query for one project (and an optional extra part: a cursor, a filter). */
  of(projectId: string, extra?: string): SharedQuery<T>;
  /** Read again now, after a change the person made. */
  refresh(projectId: string): void;
  /** Every value held now (for the test that nothing secret stays in them). */
  held(): unknown[];
}

export function projectRead<T>(fetcher: (projectId: string, extra: string) => Promise<T>, fast = 5_000, slow = 30_000): ProjectRead<T> {
  const kept = new Map<string, SharedQuery<T>>();
  return {
    of(projectId, extra = '') {
      const key = `${projectId}|${extra}`;
      let q = kept.get(key);
      if (!q) {
        if (kept.size >= KEPT) kept.delete(kept.keys().next().value!);
        const base = sharedQuery(() => fetcher(projectId, extra), () => pushedInterval(fast, slow), { gone });
        q = pushedQuery(base, (changed) => subscribeCollab((c) => { if (c.p === projectId || c.k === 'projects' || c.k === 'engine') changed(); }));
        kept.set(key, q);
      }
      return q;
    },
    refresh(projectId) {
      for (const [key, q] of kept) if (key.startsWith(`${projectId}|`)) q.refresh();
    },
    held: () => [...kept.values()].map((q) => q.get()),
  };
}

/** A tab's hook over one read. */
export function useProjectRead<T>(read: ProjectRead<T>, projectId: string, extra = '', visible = true): { data?: T; error?: string; at?: number } {
  return useShared(read.of(projectId, extra), visible);
}
