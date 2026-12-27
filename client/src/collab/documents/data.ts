import type { DocBridgeView, DocConflictSummary, DocDraftView, DocListEntry } from '@shared/collab/doc-live';
import { sharedQuery, type SharedQuery } from '../../queries/shared';
import { pushedInterval, pushedQuery, subscribeCollab } from '../../queries/live';
import { docsApi } from './api';

/**
 * What the Documents tab reads (package 4E), through the app's shared queries: fetched once however many views show it,
 * polled slowly while the live stream is up, and read again at once when the stream says the project changed (a record,
 * a draft, the bridge's state). The text itself is never here: it lives in the open editor's own document (live.ts).
 */

export interface ProjectDocsQueries {
  docs: SharedQuery<{ docs: DocListEntry[] }>;
  drafts: SharedQuery<{ drafts: DocDraftView[] }>;
  bridge: SharedQuery<DocBridgeView>;
  conflicts: SharedQuery<{ conflicts: DocConflictSummary[] }>;
}

const KEEP = 16;
const cache = new Map<string, ProjectDocsQueries>();

export function docsQueries(projectId: string): ProjectDocsQueries {
  let q = cache.get(projectId);
  if (!q) {
    if (cache.size >= KEEP) cache.delete(cache.keys().next().value!);
    const on = (changed: () => void) => subscribeCollab((c) => { if (c.p === projectId || c.k === 'engine' || c.k === 'projects') changed(); });
    const every = () => pushedInterval(5_000, 30_000);
    q = {
      docs: pushedQuery(sharedQuery(() => docsApi.list(projectId), every), on),
      drafts: pushedQuery(sharedQuery(() => docsApi.drafts(projectId), every), on),
      bridge: pushedQuery(sharedQuery(() => docsApi.bridge(projectId), every), on),
      conflicts: pushedQuery(sharedQuery(() => docsApi.conflicts(projectId), every), on),
    };
    cache.set(projectId, q);
  }
  return q;
}

/** After a change the person made: read again now rather than at the next poll. */
export function refreshDocs(projectId: string): void {
  const q = cache.get(projectId);
  if (!q) return;
  q.docs.refresh(); q.drafts.refresh(); q.bridge.refresh(); q.conflicts.refresh();
}
