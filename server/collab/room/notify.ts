import type { AppContext } from '../../app.js';
import type { CollabEvent } from '../../../shared/collab/ipc.js';
import type { CollabService } from '../service.js';

/**
 * The service side of the room's events (package 3B): the engine's ids-only `room-change` becomes the existing live
 * message (2E's `{ type: 'collab', k: 'project', p }`: the page reads the project's room routes again; no second stream),
 * and a `room-notice` (this device's person mentioned, or given a task, in something they may see; already filtered by
 * their preferences on this device) becomes a notice in the app's notification center under its Shared projects kind,
 * with the `{ kind: 'app' }` target 2E uses, so nothing is said while the notifications module is off or Needs you is off.
 *
 * A notice's words name the project and never the message or task (a toast can show on a lock screen). What it is about
 * travels in its key (`collab:<project>:room:mention:<message>` or `collab:<project>:room:task:<task>:assigned:<revision>`,
 * so each is said once) and in this service's record of the notices it asked for (`roomNotices`): the notice's id, the
 * project, the message or task and its conversation, for the page to open the right place (the center's records carry no
 * project target yet: 2E.md, "What did not fit", 1).
 */

export interface RoomNoticeRecord {
  noticeId: string | null;
  kind: 'mention' | 'assigned';
  projectId: string;
  messageId: string | null;
  taskId: string | null;
  conversationId: string | null;
  key: string;
  at: number;
}

/** Notices kept per project, newest last (memory only: a toast is a moment's hint; the room's mentions and tasks are the record). */
const KEPT = 64;
const attached = new WeakMap<CollabService, Map<string, RoomNoticeRecord[]>>();

const quoted = (name: string) => `“${name}”`;

export function roomNoticeKey(e: Extract<CollabEvent, { event: 'room-notice' }>): string {
  return e.notice === 'mention' ? `collab:${e.projectId}:room:mention:${e.id}` : `collab:${e.projectId}:room:task:${e.id}:assigned:${e.revision}`;
}

/** Follows the engine's room events for this service, once per service (the module's start, or a room route's first call). */
export function attachRoom(ctx: AppContext): void {
  const s = ctx.collab;
  if (!s || attached.has(s)) return;
  const records = new Map<string, RoomNoticeRecord[]>();
  attached.set(s, records);
  s.supervisor.on('room-change', (e) => { s.feed.change('project', e.projectId); });
  s.supervisor.on('room-notice', (e) => {
    const name = s.table.get(e.projectId)?.name ?? 'a shared project';
    const key = roomNoticeKey(e);
    // each is said once by its key: an engine restart or a repeated event asks for nothing more
    if ((records.get(e.projectId) ?? []).some((r) => r.key === key)) return;
    const due = e.notice === 'mention'
      ? { key, title: `You were mentioned in ${quoted(name)}`, body: 'Open the project\'s conversation to read it.', projectId: e.projectId }
      : { key, title: `A task in ${quoted(name)} is yours`, body: 'Open the project\'s tasks to see it.', projectId: e.projectId };
    let said: Array<{ id: string }> = [];
    try { said = ctx.notifications?.collab([due]) ?? []; } catch { /* a notification is a courtesy; the room's own counts say the same */ }
    const list = records.get(e.projectId) ?? [];
    list.push({ noticeId: said[0]?.id ?? null, kind: e.notice, projectId: e.projectId, messageId: e.notice === 'mention' ? e.id : null, taskId: e.notice === 'assigned' ? e.id : null, conversationId: e.conversationId, key, at: Date.now() });
    records.set(e.projectId, list.slice(-KEPT));
    s.feed.change('project', e.projectId);
  });
}

/** The room notices this service asked the center for, for one project, newest first. */
export function roomNotices(s: CollabService, projectId: string): RoomNoticeRecord[] {
  return [...(attached.get(s)?.get(projectId) ?? [])].reverse();
}
