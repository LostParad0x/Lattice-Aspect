import { useSyncExternalStore } from 'react';
import { sharedQuery, type SharedQuery } from '../../queries/shared';
import { pushedInterval, pushedQuery, subscribeCollab } from '../../queries/live';
import { roomApi, type DecisionsPage, type MessagesPage, type RoomConversationsAnswer, type TasksPage, type ThreadPage } from './api';
import { roomProblem, type PendingPost, type ReadState } from './model';
import type { RoomPresenceView } from '@shared/collab/room';

/**
 * What the Room tab reads (package 3E), through the app's shared queries: polled while on screen (fast while the live
 * stream is down, slowly while it is up) and read again at once when the stream says this project changed (3B's room
 * changes arrive as the routes package's `{ k: 'project', p }`). A read that fails keeps what was read last beside the
 * problem, so a view can say both: "showing what was read last" and why the newest read did not work.
 */

const every = () => pushedInterval(5_000, 30_000);
const onProject = (projectId: string) => (changed: () => void) => subscribeCollab((c) => { if (c.p === projectId || c.k === 'engine' || c.k === 'projects') changed(); });

/** A read that never rejects: the last good value, and the newest problem when the newest read failed. */
function read<T>(projectId: string, fetcher: () => Promise<T>): SharedQuery<ReadState<T>> {
  let last: T | undefined;
  return pushedQuery(sharedQuery<ReadState<T>>(async () => {
    try { last = await fetcher(); return { value: last }; } catch (error) { return { ...(last !== undefined ? { value: last } : {}), problem: roomProblem(error) }; }
  }, every), onProject(projectId));
}

/** A bounded cache of queries by key (a panel shows one project's room at a time; a few are kept for going back). */
function keyed<T>(max: number, make: (key: string) => SharedQuery<T>): (key: string) => SharedQuery<T> {
  const map = new Map<string, SharedQuery<T>>();
  return (key) => {
    let q = map.get(key);
    if (!q) {
      if (map.size >= max) map.delete(map.keys().next().value!);
      q = make(key);
      map.set(key, q);
    }
    return q;
  };
}
const split = (key: string) => { const i = key.indexOf('|'); return [key.slice(0, i), key.slice(i + 1)] as const; };

export const conversationsQuery = keyed<ReadState<RoomConversationsAnswer>>(8, (p) => read(p, () => roomApi.conversations(p)));
export const presenceQuery = keyed<ReadState<RoomPresenceView>>(8, (p) => read(p, () => roomApi.presence(p)));
export const tasksQuery = keyed<ReadState<TasksPage>>(8, (p) => read(p, () => roomApi.tasks(p)));
export const decisionsQuery = keyed<ReadState<DecisionsPage>>(8, (p) => read(p, () => roomApi.decisions(p)));
const messagesBy = keyed<ReadState<MessagesPage>>(24, (k) => { const [p, c] = split(k); return read(p, () => roomApi.messages(p, c)); });
const threadBy = keyed<ReadState<ThreadPage>>(16, (k) => { const [p, m] = split(k); return read(p, () => roomApi.thread(p, m)); });
export const messagesQuery = (projectId: string, conversationId: string) => messagesBy(`${projectId}|${conversationId}`);
export const threadQuery = (projectId: string, messageId: string) => threadBy(`${projectId}|${messageId}`);

/** After a change the person made: the room's reads that it touches, again now rather than at the next poll. */
export function refreshRoom(projectId: string, what: { conversationId?: string; threadId?: string; tasks?: boolean; decisions?: boolean } = {}): void {
  conversationsQuery(projectId).refresh();
  if (what.conversationId) messagesQuery(projectId, what.conversationId).refresh();
  if (what.threadId) threadQuery(projectId, what.threadId).refresh();
  if (what.tasks) tasksQuery(projectId).refresh();
  if (what.decisions) decisionsQuery(projectId).refresh();
}

// ---------------------------------------------------------------- posts waiting on this page (page memory only)

/**
 * The posts this page sent and has not yet seen in a page of the room, kept in page memory so switching tabs does not lose
 * one that failed. At most 64; a post the room's page holds is dropped by the view (`visiblePending`) and forgotten here
 * once its conversation has been read with it.
 */
let pending: PendingPost[] = [];
const pendingListeners = new Set<() => void>();
const emit = () => { for (const l of pendingListeners) l(); };
export const pendingPosts = {
  get: () => pending,
  subscribe(listener: () => void) { pendingListeners.add(listener); return () => { pendingListeners.delete(listener); }; },
  put(post: PendingPost) { pending = [...pending.filter((p) => p.key !== post.key), post].slice(-64); emit(); },
  drop(key: string) { const next = pending.filter((p) => p.key !== key); if (next.length !== pending.length) { pending = next; emit(); } },
  /** Forget the posts a page now holds. */
  settle(messageIds: ReadonlySet<string>) { const next = pending.filter((p) => !(p.messageId && messageIds.has(p.messageId))); if (next.length !== pending.length) { pending = next; emit(); } },
  clear() { pending = []; emit(); },
};
export function usePendingPosts(): PendingPost[] {
  return useSyncExternalStore(pendingPosts.subscribe, pendingPosts.get, pendingPosts.get);
}
