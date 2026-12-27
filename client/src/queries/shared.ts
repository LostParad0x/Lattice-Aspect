import { moduleOn } from '../modules';
import { createContext, useCallback, useContext, useEffect, useState, useSyncExternalStore } from 'react';
import type { ActivityFeed } from '@shared/activity';
import type { AgentPlan } from '@shared/plan';
import { KEEP_MAX, isKeepKey } from '@shared/agents-list';
import { api, type AgentList } from '../api';
import { watchDocumentVisibility } from '../workspaces/desktop';
import { keepEqual } from './structural';

/**
 * Shared, subscriber-counted queries for panels. However many panels read the same thing (the agents list, a
 * project's page, the activity feed for one scope), it is fetched once on one timer; the timer stops when the last
 * reader goes. A failed poll keeps the last good value and says so.
 */
export interface SharedQuery<T> {
  get(): { data?: T; error?: string; at?: number };
  subscribe(listener: () => void): () => void;
  refresh(): void;
  set(data: T): void;
  /** Data that arrived by push (package A, 2026-11-12): shown at once, without discarding a poll already on its way, whose
   * fetcher merges it with what it then finds. */
  update(data: T): void;
}

export const QueryVisibility = createContext<boolean | undefined>(undefined);

/** PanelFrame supplies its owning document's visibility, including detached windows. */
export function useQueryVisibility(visible = true) {
  const panel = useContext(QueryVisibility);
  const [primary, setPrimary] = useState(() => typeof document === 'undefined' || !document.hidden);
  useEffect(() => {
    if (panel !== undefined || typeof document === 'undefined') return;
    return watchDocumentVisibility(() => document, setPrimary);
  }, [panel]);
  return visible && (panel ?? primary);
}

/** options.gone: an error that means the thing no longer exists (a deleted team's 404): its last data is dropped, so every
 * reader shows it as gone, and it is checked only once a minute after that; any other error keeps the last data on
 * screen (2026-10-11). */
/** Whether the last answer was one of those (options.gone), not a read that failed: only then is there an answer's time and no data. */
export const answeredGone = (q: { data?: unknown; error?: string; at?: number }) => !!q.error && q.data === undefined && q.at !== undefined;

export function sharedQuery<T>(fetcher: () => Promise<T>, interval: (last: T | undefined) => number, options: { gone?: (error: unknown) => boolean } = {}): SharedQuery<T> {
  let state: { data?: T; error?: string; at?: number } = {};
  const listeners = new Set<() => void>();
  let timer = 0;
  let inflight = false;
  let stopped = true;
  let revision = 0;
  let lost = false;
  let again = false;
  const emit = () => {
    for (const l of listeners) l();
  };
  const tick = () => {
    if (inflight) return;
    inflight = true;
    const startedAt = revision;
    void fetcher()
      .then((data) => {
        // unchanged parts keep the objects the readers already hold, so only what moved is worked out again
        if (startedAt === revision) { state = { data: keepEqual(state.data, data), at: Date.now() }; lost = false; }
      })
      .catch((err) => {
        if (startedAt !== revision) return;
        lost = !!options.gone?.(err);
        state = lost ? { error: (err as Error).message, at: Date.now() } : { ...state, error: (err as Error).message };
      })
      .finally(() => {
        inflight = false;
        emit();
        if (again) {
          again = false;
          tick();
        } else if (!stopped) {
          window.clearTimeout(timer);
          timer = window.setTimeout(tick, lost ? 60_000 : interval(state.data));
        }
      });
  };
  return {
    get: () => state,
    subscribe(listener) {
      listeners.add(listener);
      if (listeners.size === 1) {
        stopped = false;
        // a reader that comes back while the data is fresh (a panel moved or remounted) waits for the next poll
        const age = state.at ? Date.now() - state.at : Infinity;
        const every = interval(state.data);
        window.clearTimeout(timer);
        if (age < every) timer = window.setTimeout(tick, every - age);
        else tick();
      }
      return () => {
        listeners.delete(listener);
        if (!listeners.size) {
          stopped = true;
          window.clearTimeout(timer);
        }
      };
    },
    refresh() {
      window.clearTimeout(timer);
      // a fetch already on its way began before whatever the caller just changed, so one more follows it
      if (inflight) again = true;
      else tick();
    },
    set(data) { revision++; state = { data, at: Date.now() }; emit(); },
    update(data) { state = { ...state, data }; emit(); },
  };
}

export function useShared<T>(q: SharedQuery<T>, visible = true): { data?: T; error?: string; at?: number } {
  const effective = useQueryVisibility(visible);
  const subscribe = useCallback((listener: () => void) => effective ? q.subscribe(listener) : () => undefined, [q, effective]);
  // A static render reads the same stable snapshot without subscribing or starting a poll.
  return useSyncExternalStore(subscribe, q.get, q.get);
}

// What the readers on screen need of the sessions that have ended (upgrade plan 0.4b, 2026-11-10). The poll asks for the
// short list (shared/agents-list.ts): every session that has not ended, every agent the app runs, and the observed
// sessions that ended in the last day. A reader that shows more says so: `all` while a place that lists finished sessions
// of any age is on screen (the Agents panel's All and By project, the conversation chooser), `key` for one conversation
// that is open in a panel, whatever its age. The next poll asks for exactly that.
let wantAll = 0;
const wantKeys = new Map<string, number>();

/** What the poll asks the service for now. undefined: every session. */
export function agentsAsk(): { ended: 'recent'; keep: string[] } | undefined {
  if (wantAll > 0 || wantKeys.size > KEEP_MAX) return undefined;
  return { ended: 'recent', keep: [...wantKeys.keys()].sort() };
}

/** Every session on this machine that a reader on screen can show: quick while one is working, slower otherwise. */
export const agentsQuery = sharedQuery<AgentList>(() => api.agents(agentsAsk()), (last) => (last?.agents.some((a) => a.state === 'working') ? 3000 : 7000));

/** Whether the list on hand holds every session, so a place that lists the finished ones can count and show them. */
export const agentsComplete = (list: AgentList | undefined): boolean => !!list && !list.endedOmitted;

/**
 * A reader says what it shows beyond the short list, and gets the function that takes the need back. A need the list on
 * hand does not meet is fetched at once: every session when it has none or a short one, a named conversation when a
 * short list lacks it.
 */
export function needAgents(need: { all?: boolean; key?: string }): () => void {
  // a key the request cannot carry is not named; its panel looks the one session up, as it does for any session not listed
  const key = need.key && isKeepKey(need.key) ? need.key.toLowerCase() : undefined;
  if (need.all) wantAll++;
  if (key) wantKeys.set(key, (wantKeys.get(key) ?? 0) + 1);
  const have = agentsQuery.get().data;
  if (need.all ? !agentsComplete(have) : !!key && !!have?.endedOmitted && !have.agents.some((a) => a.key.toLowerCase() === key)) agentsQuery.refresh();
  return () => {
    if (need.all) wantAll--;
    if (!key) return;
    const left = (wantKeys.get(key) ?? 1) - 1;
    if (left > 0) wantKeys.set(key, left);
    else wantKeys.delete(key);
  };
}

/** `all` holds while the reader is on screen; `key` for as long as it is mounted, so a tab behind another keeps its row. */
export function useAgentsNeed(need: { all?: boolean; key?: string }): void {
  const all = useQueryVisibility(!!need.all);
  useEffect(() => (all ? needAgents({ all: true }) : undefined), [all]);
  useEffect(() => (need.key ? needAgents({ key: need.key }) : undefined), [need.key]);
}

export function useAgentsList() {
  return useShared(agentsQuery);
}

/** Keyed shared queries (one per scope), created on first use and dropped with their last reader. */
export function keyedQuery<T>(make: (key: string) => SharedQuery<T>) {
  const cache = new Map<string, { q: SharedQuery<T>; readers: number }>();
  return function useKeyed(key: string | undefined): { data?: T; error?: string; at?: number } {
    const visible = useQueryVisibility();
    const [entry, setEntry] = useState<SharedQuery<T> | undefined>(() => (key ? cache.get(key)?.q : undefined));
    useEffect(() => {
      if (!key) {
        setEntry(undefined);
        return;
      }
      let e = cache.get(key);
      if (!e) {
        e = { q: make(key), readers: 0 };
        cache.set(key, e);
      }
      e.readers++;
      setEntry(e.q);
      return () => {
        const cur = cache.get(key);
        if (cur && --cur.readers <= 0) cache.delete(key);
      };
    }, [key]);
    // stable per entry: useSyncExternalStore subscribes again whenever this function changes
    const subscribe = useCallback((l: () => void) => (entry && visible ? entry.subscribe(l) : () => undefined), [entry, visible]);
    const snapshot = useCallback(() => (entry ? entry.get() : EMPTY), [entry]);
    return useSyncExternalStore(subscribe, snapshot);
  };
}
const EMPTY = {};

export interface FeedQuery {
  projectId?: string;
  session?: string;
  ns?: string;
  window?: number;
  kinds?: string[];
  limit?: number;
}

/** Live Activity for one scope (project, map, window, kinds), polled once however many panels show it. */
const activityKeyed = keyedQuery<ActivityFeed>((key) => {
  const q = JSON.parse(key) as FeedQuery;
  return sharedQuery(
    () => api.activityFeed(q),
    (last) => (last && (last.sessions.some((s) => s.state === 'working') || last.events.some((e) => e.status === 'requested' || e.status === 'running')) ? 3000 : 8000),
  );
});

export function useSharedActivityFeed(q: FeedQuery | undefined): { data?: ActivityFeed; error?: string; at?: number } {
  // nothing is asked while the Live Activity module is off (upgrade plan 5.2): its routes would only say so
  const key = q && moduleOn('activity') ? JSON.stringify({ projectId: q.projectId, session: q.session, ns: q.ns, window: q.window, kinds: q.kinds, limit: q.limit }) : undefined;
  return activityKeyed(key);
}

/** Sessions' own plans (the conversation's Tasks tab), polled once for the set however many panels show it. */
const plansKeyed = keyedQuery<{ plans: Record<string, AgentPlan | null> }>((key) => sharedQuery(() => api.agentPlans(key.split(',')), () => 5000));
export function useAgentPlans(keys: string[] | undefined): { data?: { plans: Record<string, AgentPlan | null> }; error?: string; at?: number } {
  return plansKeyed(keys?.length ? [...keys].sort().join(',') : undefined);
}
