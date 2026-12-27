import type { CollabChangeKind } from './collab/api.js';
import type { ManagedEvent } from './unified.js';

/**
 * The page's push channel (package A of the speed work, 2026-11-12; server/live/routes.ts): one Server-Sent Events stream
 * per page, GET /api/live, carrying what the page would otherwise poll for, as it happens, for the managed conversations,
 * rooms and teams the page has on screen. Read-only: it changes nothing, and it sits behind exactly the guards the polled
 * GETs do (the host guard, the page key on the local listener, a paired device through the remote door).
 *
 * One stream for everything on screen, not one per conversation: the browser holds at most six HTTP/1.1 connections to
 * the service, and a stream holds one for as long as it is open, so six open conversations would leave the polls and the
 * sends nothing to go out on. The page asks again with the new set when what it shows changes.
 *
 * Durability is unchanged. The journal stays the record: its seq numbers, a conversation's cursor and recovery after a
 * restart come from it alone. Events reach the page twice: first provisionally, as the adapter reports them (`live`,
 * numbered by the service's live counter for this start, no seq), then from the journal once appended (`events`, with
 * seq), followed by `covered`, which says that every provisional event up to that number is now in the journal (or was a
 * duplicate the journal already held). A provisional event is display only: never stored, never counted in a cursor, and
 * dropped by the page at `covered`, at a new stream or after LIVE_EXPIRE_MS.
 */

/** Asking for at most this many of each: what one window can show at once, with room to spare. */
export const LIVE_LIMITS = { sessions: 48, rooms: 16, teams: 16, issues: 16 } as const;
/** A comment line this often keeps the stream open through anything that closes a quiet connection. */
export const LIVE_HEARTBEAT_MS = 15_000;
/** The page treats a stream it has heard nothing on for this long as dead and opens another. */
export const LIVE_SILENCE_MS = 40_000;
/** A provisional event the journal never confirmed is dropped after this long (a sealed service never covers it). */
export const LIVE_EXPIRE_MS = 15_000;
/** The most journal events one replay sends for a conversation; beyond that the page reads the snapshot instead. */
export const LIVE_REPLAY_MAX = 500;

/** A provisional event: as the adapter reported it, before the journal numbered it. */
export type LiveEvent = Omit<ManagedEvent, 'seq' | 'id'>;

/** What the stream sends, one SSE event each (the SSE event name is `type`, its data the rest as JSON). */
export type LiveMessage =
  /** First, once: this start of the service, so a page that reconnects to another start drops what it held provisionally. */
  | { type: 'hello'; boot: string; heartbeatMs: number }
  /** Journal events of one conversation, in seq order, and its cursor after them. */
  | { type: 'events'; s: string; events: ManagedEvent[]; cursor: number }
  /** A provisional event of one conversation (l: its live number in this start). */
  | { type: 'live'; s: string; l: number; e: LiveEvent }
  /** Every provisional event numbered up to `through` is in the journal now, or was a duplicate of one there. */
  | { type: 'covered'; through: number }
  /** The page's cursor for this conversation is outside what the journal keeps hot: read the snapshot again. */
  | { type: 'reset'; s: string }
  /** Something of this conversation besides its events changed (its turn, a send's state, a request): read the snapshot. */
  | { type: 'changed'; s: string }
  /** A room or a team changed: read its snapshot. */
  | { type: 'room'; r: string }
  | { type: 'team'; t: string }
  /** A conversation, room or team asked for does not exist (or no longer does); nothing more is sent for it. */
  | { type: 'gone'; s?: string; r?: string; t?: string }
  /**
   * Issues and Releases (2026-11-19): something of a project's issues, builds, releases or runtime records changed. Ids and
   * the kind of change only, never content: the page reads what it shows again. Sent only while the issues module runs,
   * for the projects asked for with i=<projectId> (or i=* for every project).
   */
  | { type: 'issues'; projectId: string; kind: string; op: string; issueId?: string; buildId?: string; releaseId?: string; versionId?: string; instanceId?: string }
  /**
   * Theme Studio (2026-11-20): the themes file was saved (a theme, a revision or an assignment changed), with its new
   * revision. Never content: the page reads GET /api/themes again. Sent to a stream opened with th=1.
   */
  | { type: 'themes'; rev: number }
  /**
   * Shared projects (package 2E, 2026-11-22): something the collaboration service shows changed: a project (`p`, its shared
   * id), the list, its invitations, the connection, the identity's use or the engine. Ids and the kind only, never content,
   * an invitation or a secret: the page reads the matching /api/collab route again. Coalesced (each change once per short
   * window) and bounded by the service. Sent to a stream opened with sp=1 while the module runs.
   */
  | { type: 'collab'; k: CollabChangeKind; p: string | null; rev: number };

/** The stream's address for a set of conversations (each with the cursor the page has), rooms, teams, issue projects, themes and Shared projects. */
export function liveQuery(want: { sessions: ReadonlyArray<{ id: string; cursor: number }>; rooms?: readonly string[]; teams?: readonly string[]; issues?: readonly string[]; themes?: boolean; collab?: boolean }): string {
  const parts = [...want.sessions.map(s => `s=${encodeURIComponent(`${s.id}:${Math.max(0, Math.floor(s.cursor))}`)}`), ...(want.rooms ?? []).map(r => `r=${encodeURIComponent(r)}`), ...(want.teams ?? []).map(t => `t=${encodeURIComponent(t)}`), ...(want.issues ?? []).map(p => `i=${encodeURIComponent(p)}`), ...(want.themes ? ['th=1'] : []), ...(want.collab ? ['sp=1'] : [])];
  return `/api/live${parts.length ? `?${parts.join('&')}` : ''}`;
}

/**
 * A room reply as it is being written (package A): the text events of one managed action joined, a new assistant item
 * starting a new paragraph, exactly as the room service joins them when it posts the settled reply (ManagedSessions.actionText),
 * so the live row and the reply that replaces it read the same.
 */
export function actionReplyText(events: ReadonlyArray<Pick<ManagedEvent, 'actionId' | 'kind' | 'itemId' | 'text'>>, actionId: string): string {
  let text = '', item: string | undefined;
  for (const e of events) {
    if (e.actionId !== actionId || e.kind !== 'text') continue;
    if (text && e.itemId && item && e.itemId !== item) text += '\n\n';
    text += e.text; item = e.itemId ?? item;
  }
  return text;
}
