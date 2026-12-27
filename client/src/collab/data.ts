import type { CollabConnectionView, CollabProjectDetail, CollabProjectsAnswer } from '@shared/collab/api';
import type { IdentityStatus } from '@shared/collab/identity-api';
import { ApiError } from '../api';
import { sharedQuery, type SharedQuery } from '../queries/shared';
import { pushedInterval, pushedQuery, subscribeCollab, type CollabChange } from '../queries/live';
import { collabApi } from './api';

/**
 * What the Shared projects panel reads (package 3A). Only reads, through the app's shared queries: however many panels
 * show the list, it is fetched once on one timer while one is on screen, and the one live stream's `collab` messages
 * (kind and project id only) read the matching route again at once. With the stream up the polls slow right down.
 * Nothing here holds an invitation's text or code, a passphrase or a key: the routes read here never return one.
 */

const every = () => pushedInterval(5_000, 30_000);
const on = (match: (c: CollabChange) => boolean) => (changed: () => void) => subscribeCollab((c) => { if (match(c)) changed(); });

export const projectsQuery: SharedQuery<CollabProjectsAnswer> = pushedQuery(sharedQuery(() => collabApi.projects(), every), on((c) => c.k === 'projects' || c.k === 'project' || c.k === 'engine' || c.k === 'identity' || c.k === 'invitations'));

export const identityQuery: SharedQuery<IdentityStatus> = pushedQuery(sharedQuery(() => collabApi.identity(), () => pushedInterval(15_000, 60_000)), on((c) => c.k === 'identity'));

export const connectionQuery: SharedQuery<CollabConnectionView> = pushedQuery(sharedQuery(() => collabApi.connection(), () => pushedInterval(15_000, 60_000)), on((c) => c.k === 'connection' || c.k === 'engine'));

/** At most this many projects' details are kept between reads (the panel shows one at a time). */
const DETAILS_MAX = 32;
const details = new Map<string, SharedQuery<CollabProjectDetail>>();
const gone = (error: unknown) => error instanceof ApiError && error.status === 404;

/** One project's detail, read while it is shown and again when the stream says it changed. */
export function detailQuery(projectId: string): SharedQuery<CollabProjectDetail> {
  let q = details.get(projectId);
  if (!q) {
    if (details.size >= DETAILS_MAX) details.delete(details.keys().next().value!);
    q = pushedQuery(sharedQuery(() => collabApi.project(projectId), every, { gone }), on((c) => c.p === projectId || c.k === 'projects' || c.k === 'engine'));
    details.set(projectId, q);
  }
  return q;
}

/** After a change the person made: the list and the project read again now rather than at the next poll. */
export function refreshAfterChange(projectId?: string): void {
  projectsQuery.refresh();
  if (projectId) details.get(projectId)?.refresh();
}

/** Every value the page's Shared projects queries hold now, for the test that nothing secret stays in them. */
export function heldValues(): unknown[] {
  return [projectsQuery.get(), identityQuery.get(), connectionQuery.get(), ...[...details.values()].map((q) => q.get())];
}
