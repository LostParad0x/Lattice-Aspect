import { ApiError } from '../../api';
import { sharedQuery, type SharedQuery } from '../../queries/shared';
import { pushedInterval, pushedQuery, subscribeCollab } from '../../queries/live';
import { sourceApi, type ProposalsPage, type SourceStatus } from './api';

/**
 * What the source tab reads all the time (package P2): the accepted revision with this PC's checkout, and the proposal
 * queue, each one shared query per project however many tabs show it. The engine's `source-change` event reaches the page's
 * live stream as the project's hint (package W1: server/collab/source/routes.ts `attachSource`), so these read again at once
 * when the stream says the project changed, or after the person changed something here. The poll stays as a slow fallback:
 * 6 s with the stream down, 30 s with it up.
 */

const EVERY_MS = 6_000;
const SLOW_MS = 30_000;
const KEPT = 16;
const gone = (error: unknown) => error instanceof ApiError && error.status === 404 && error.code !== 'NOT_FOUND';
const on = (projectId: string) => (changed: () => void) => subscribeCollab((c) => { if (c.p === projectId || c.k === 'engine') changed(); });

function keyed<T>(make: (id: string) => SharedQuery<T>) {
  const kept = new Map<string, SharedQuery<T>>();
  return (id: string): SharedQuery<T> => {
    let q = kept.get(id);
    if (!q) {
      if (kept.size >= KEPT) kept.delete(kept.keys().next().value!);
      q = make(id);
      kept.set(id, q);
    }
    return q;
  };
}

/** The last refusal each read got, whole (a shared query keeps only its sentence), so the tab can say what to do next. */
const failures = new Map<string, unknown>();
const remembering = <T>(key: string, read: () => Promise<T>) => async (): Promise<T> => {
  try { const r = await read(); failures.delete(key); return r; } catch (error) { failures.set(key, error); throw error; }
};
export const lastFailure = (kind: 'status' | 'proposals', projectId: string): unknown => failures.get(`${kind}:${projectId}`);

export const statusQuery = keyed<SourceStatus>((id) => pushedQuery(sharedQuery(remembering(`status:${id}`, () => sourceApi.status(id)), () => pushedInterval(EVERY_MS, SLOW_MS), { gone }), on(id)));

/** The queue: every proposal this PC holds, newest pages first until the end (at most 8 pages of 50 here). */
async function allProposals(id: string): Promise<ProposalsPage> {
  const out: ProposalsPage['proposals'] = [];
  let after: string | undefined, next: string | null = null;
  for (let i = 0; i < 8; i++) {
    const page = await sourceApi.proposals(id, { limit: 50, ...(after ? { after } : {}) });
    out.push(...page.proposals);
    next = page.next;
    if (!next) break;
    after = next;
  }
  return { proposals: out, next };
}
export const proposalsQuery = keyed<ProposalsPage>((id) => pushedQuery(sharedQuery(remembering(`proposals:${id}`, () => allProposals(id)), () => pushedInterval(EVERY_MS, SLOW_MS), { gone }), on(id)));

export function refreshSource(projectId: string): void {
  statusQuery(projectId).refresh();
  proposalsQuery(projectId).refresh();
}
