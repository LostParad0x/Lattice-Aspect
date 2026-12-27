import { useEffect, useState } from 'react';
import type { ProjectPage } from '@shared/types';
import { api } from '../api';

/**
 * One project's page (`/api/projects/:id/page`): its agents of the last two weeks, its live counts and its git state,
 * polled once every 30 s however many readers there are (Command's project panel, and the agent and conversation panels
 * on a quiet day, which show the last agent seen there rather than an empty panel).
 */
const cache = new Map<string, ProjectPage>();
const readers = new Map<string, Set<(p: ProjectPage) => void>>();
const timers = new Map<string, number>();
const inflight = new Set<string>();

function read(id: string): void {
  if (inflight.has(id)) return;
  inflight.add(id);
  void api
    .projectPage(id)
    .then((p) => {
      cache.set(id, p);
      for (const r of readers.get(id) ?? []) r(p);
    })
    .catch(() => undefined)
    .finally(() => inflight.delete(id));
}

export function useProjectPage(id: string | undefined): ProjectPage | undefined {
  const [page, setPage] = useState<ProjectPage | undefined>(id ? cache.get(id) : undefined);
  useEffect(() => {
    if (!id) {
      setPage(undefined);
      return;
    }
    setPage(cache.get(id));
    const set = readers.get(id) ?? readers.set(id, new Set()).get(id)!;
    set.add(setPage);
    if (set.size === 1) {
      read(id);
      timers.set(id, window.setInterval(() => read(id), 30000));
    }
    return () => {
      set.delete(setPage);
      if (!set.size) {
        window.clearInterval(timers.get(id));
        timers.delete(id);
      }
    };
  }, [id]);
  return page;
}
