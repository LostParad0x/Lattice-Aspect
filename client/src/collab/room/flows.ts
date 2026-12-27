import { newRequestKey } from '../api';
import type { RoomApi, Written } from './api';
import { mentionsInBody, roomProblem, type ChangeState, type PendingPost, type RoomProblem, type Who } from './model';

/**
 * The room's step functions (package 3E), so each flow is driven in the tests the way the page drives it: what is sent,
 * with which request key, and what the page shows at each step. Nothing here keeps a message's text once the post is
 * settled; a pending post lives in page memory only (data.ts).
 */

/** The store a post's states go to (data.ts pendingPosts, or a test's own). */
export interface PendingStore { put(post: PendingPost): void; drop(key: string): void }

/** A new post from the composer: its text trimmed at the ends, the mentions it still names, a fresh request key. */
export function newPost(input: { projectId: string; conversationId: string; parentId: string | null; text: string; picked: readonly Who[] }, now = Date.now()): PendingPost | null {
  const body = input.text.replace(/^\s+|\s+$/g, '');
  if (!body) return null;
  return { key: newRequestKey(), projectId: input.projectId, conversationId: input.conversationId, parentId: input.parentId, body, mentions: mentionsInBody(body, input.picked), at: now, state: 'sending' };
}

/**
 * Sends a post, or sends it again with the same request key (a post whose answer was lost is made once). The store says
 * `sending` until the route answers, then the route's durability (never "saved" before it says accepted), or why not.
 */
export async function sendPost(api: Pick<RoomApi, 'post'>, store: PendingStore, post: PendingPost): Promise<PendingPost> {
  const sending: PendingPost = { ...post, state: 'sending' };
  delete sending.problem;
  store.put(sending);
  try {
    const r = await api.post(post.projectId, post.conversationId, { parentId: post.parentId, body: post.body, mentions: post.mentions, refs: [], requestKey: post.key });
    const done: PendingPost = { ...sending, state: 'answered', durability: r.durability, messageId: r.messageId };
    store.put(done);
    return done;
  } catch (error) {
    const failed: PendingPost = { ...sending, state: 'failed', problem: roomProblem(error) };
    store.put(failed);
    return failed;
  }
}

/**
 * Any other change (an edit, a delete, a reaction, a task's or decision's change, a new conversation): `sending`, then
 * the route's answer or why not. `onState` is called with each step; a conflict's answer carries the record as it is now.
 */
export async function runChange<T extends Written>(what: string, work: () => Promise<T>, onState: (s: ChangeState) => void): Promise<{ ok: true; answer: T } | { ok: false; problem: RoomProblem }> {
  onState({ step: 'sending', what });
  try {
    const answer = await work();
    onState({ step: 'answered', what, durability: answer.durability });
    return { ok: true, answer };
  } catch (error) {
    const problem = roomProblem(error);
    onState({ step: 'failed', what, problem });
    return { ok: false, problem };
  }
}

/**
 * Read markers: this person read a conversation up to its newest message from the host (never a pending one). Sent once
 * per newest message, and only while there is something unread; the service shares it only where read receipts are on.
 */
export function readMarkerFor(conversation: { conversationId: string; unread: number } | undefined, newestHeldId: string | null, lastSent: string | undefined): string | null {
  if (!conversation || !newestHeldId || conversation.unread <= 0 || lastSent === newestHeldId) return null;
  return newestHeldId;
}

/** A reaction's change: on when this person has not reacted with it yet, off when they have. */
export const reactionOn = (reactions: ReadonlyArray<{ emoji: string; mine: boolean }>, emoji: string) => !reactions.some((r) => r.emoji === emoji && r.mine);
