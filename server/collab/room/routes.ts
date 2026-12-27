import type { Context, Hono } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import type { AppContext } from '../../app.js';
import { trustedOrigin } from '../../app.js';
import { body, coded, fail } from '../../lib/http.js';
import { sameKey } from '../../lib/page-key.js';
import { SHARED_PROJECT_ID_RE, OPAQUE_ID_RE } from '../../../shared/collab/ids.js';
import { CollabIpcError, type CollabBody, type CollabOp, type CollabResult } from '../../../shared/collab/ipc.js';
import { MAIN_CONVERSATION, RECORD_ID_RE, ROOM_BODY_MAX, ROOM_LIMITS, TASK_STATUSES, roomRouteBodies, type CollabRoomCode, type RoomOp, type TaskStatus } from '../../../shared/collab/room.js';
import type { CollabService } from '../service.js';
import { attachRoom, roomNotices } from './notify.js';

/**
 * The shared room's routes (package 3B), registered by the collaboration module beside 2E's, only while the module is on
 * (off, each answers 404 MODULE_OFF from the module registry). All are under /api/collab/projects/:id/room:
 *
 *   GET  room                                         the conversations with unread and mention counts, the room's settings, whether history here is partial
 *   POST room/conversations                           a new conversation in a scope (one the person holds)
 *   GET  room/conversations/:conv/messages            a page of a conversation (?before=&limit=), this device's waiting posts first
 *   POST room/conversations/:conv/messages            post (a reply when parentId names a thread's first message)
 *   POST room/conversations/:conv/read                this person read up to a message
 *   GET  room/messages/:msg                           one message with its earlier versions
 *   GET  room/messages/:msg/thread                    its thread (?after=&limit=)
 *   POST room/messages/:msg/edit | delete | reactions one's own message: a new version, a tombstone; a reaction on or off
 *   GET  room/unread, room/mentions                   this person's unread counts and the messages that mention them
 *   POST room/settings                                the room's settings (an owner's)
 *   GET  room/notifications, POST room/notifications  this device's notification preferences for the project
 *   GET  room/notices                                 the room notices this service asked the notification center for, with what each opens
 *   GET  room/presence, POST room/presence            who is here; this device's presence (connected or away, and focus where shared)
 *   GET  room/tasks, POST room/tasks                  the project's tasks (?status=&after=&limit=); a new one
 *   GET  room/tasks/:task                             one task with its revision
 *   POST room/tasks/:task/update|review|assign|claim|release   changes, each with the revision it was made against
 *   GET  room/decisions, POST room/decisions          the decision log; a proposal
 *   POST room/decisions/:dec/accept | supersede       acceptance and superseding (by role, under the room's settings)
 *
 * Reads need the page key, as every read. Every change needs the page key (checked before any route runs), this start's
 * approval token and the app's own Origin, checked here before the body is read; no body above ROOM_BODY_MAX is read
 * (413). Bodies are the strict bounded schemas in shared/collab/room.ts.
 *
 * The remote door (`ROOM_DOOR_ALLOWED`): reading everything, and taking part in a room this device's person already
 * belongs to: posting, editing and deleting their own messages, reacting, read markers and presence. The door is the
 * owner's own paired device, and none of these widens anyone's access or changes what the project is: they are what the
 * person does in the room on the PC, under the same host checks. Starting a conversation (it settles who may read in a
 * scope), the room's settings, notification preferences, tasks and decisions answer 403 through the door.
 *
 * A change the host refused answers its own status: a stale revision 409 CONFLICT with the record as it is now
 * (`current`), not allowed 403, a target this person cannot see 404, invalid 400, a bound 429, anything else 409 REJECTED.
 */

const APPROVAL_TEXT = 'This action requires the current Lattice Aspect page. Reload after a service restart.';
const DOOR_TEXT = 'Starting conversations, the room\'s settings, notification preferences, tasks and decisions change only in Lattice Aspect on the PC.';
const BASE = '/collab/projects/:id/room';

/** The changes a paired device may make through the remote door, as `METHOD path`; every other room change is the PC's only. */
export const ROOM_DOOR_ALLOWED: ReadonlySet<string> = new Set([
  `POST ${BASE}/conversations/:conv/messages`, `POST ${BASE}/conversations/:conv/read`, `POST ${BASE}/messages/:msg/edit`,
  `POST ${BASE}/messages/:msg/delete`, `POST ${BASE}/messages/:msg/reactions`, `POST ${BASE}/presence`,
]);

/** A room route's refusal, with its own status (lib/http.ts statusFor maps codes it does not know to 500). */
export class RoomRouteError extends Error {
  readonly code: string;
  readonly status: 400 | 403 | 404 | 409 | 413 | 429 | 502 | 503 | 504;
  readonly current?: unknown;
  constructor(message: string, code: string, status: RoomRouteError['status'], current?: unknown) {
    super(message);
    this.name = 'RoomRouteError';
    this.code = code;
    this.status = status;
    if (current !== undefined) this.current = current;
  }
}

const REFUSAL: Record<CollabRoomCode, [string, RoomRouteError['status']]> = {
  'no-identity': ['IDENTITY_NEEDED', 409], 'not-open': ['NOT_OPEN', 409], 'not-joined': ['NOT_JOINED', 409], 'access-removed': ['ACCESS_REMOVED', 409],
  'not-found': ['NOT_FOUND', 404], 'not-allowed': ['NOT_ALLOWED', 403], invalid: ['BAD_REQUEST', 400], limit: ['LIMIT', 429], conflict: ['CONFLICT', 409],
  'read-only': ['READ_ONLY', 403], 'key-reused': ['KEY_REUSED', 409], 'in-doubt': ['IN_DOUBT', 409], failed: ['ENGINE_FAILED', 502],
};
/** What the host's refusal of a change becomes (the core's reject codes). */
const REJECTED: Record<string, [string, RoomRouteError['status'], string]> = {
  'revision-conflict': ['CONFLICT', 409, 'It changed since you read it; here it is as it is now.'],
  'not-allowed': ['NOT_ALLOWED', 403, 'The host did not allow this.'],
  'unknown-resource': ['NOT_FOUND', 404, 'There is no such thing you can see.'],
  'unknown-scope': ['NOT_FOUND', 404, 'There is no such scope you hold.'],
  'unknown-member': ['NOT_FOUND', 404, 'That person is not a member of this project.'],
  'unknown-agent': ['NOT_FOUND', 404, 'That agent is not offered to this project.'],
  'invalid-payload': ['BAD_REQUEST', 400, 'The host found the details not valid.'],
  limit: ['LIMIT', 429, 'The project holds as many of these as it may.'],
};

function answer(c: Context, error: unknown) {
  if (error instanceof RoomRouteError) return c.json({ error: error.message, code: error.code, ...(error.current !== undefined ? { current: error.current } : {}) }, error.status);
  if (error instanceof CollabIpcError) {
    if (error.code === 'DEADLINE') return c.json({ error: 'The Shared projects engine did not answer in time. Try again with the same request key.', code: 'ENGINE_TIMEOUT' }, 504);
    if (error.code === 'BAD_REQUEST') return c.json({ error: 'The engine found the request not valid.', code: 'BAD_REQUEST' }, 400);
    return c.json({ error: 'The Shared projects engine is not running. Lattice Aspect starts it with the module; if it stopped, its status says why.', code: 'ENGINE_NOT_RUNNING' }, 503);
  }
  return fail(c, error);
}

const param = (c: Context, name: string, re: RegExp, what: string): string => {
  const v = c.req.param(name) ?? '';
  if (!re.test(v) || v.length > 160) throw new RoomRouteError(`That is not ${what}.`, 'BAD_REQUEST', 400);
  return v;
};
const projectOf = (c: Context) => param(c, 'id', SHARED_PROJECT_ID_RE, 'a shared project\'s id') as CollabBody<'room.unread'>['projectId'];
const conversationOf = (c: Context) => { const v = c.req.param('conv') ?? ''; if (v === MAIN_CONVERSATION) return v; return param(c, 'conv', OPAQUE_ID_RE, 'a conversation\'s id'); };
const messageOf = (c: Context) => param(c, 'msg', RECORD_ID_RE, 'a message\'s id');
const taskOf = (c: Context) => param(c, 'task', RECORD_ID_RE, 'a task\'s id');
const decisionOf = (c: Context) => param(c, 'dec', RECORD_ID_RE, 'a decision\'s id');
const cursorQuery = (c: Context, name: string): string | undefined => {
  const raw = c.req.query(name);
  if (raw === undefined || raw === '') return undefined;
  if (!/^p[0-9]{1,15}$/.test(raw)) throw new RoomRouteError(`${name} is a page position this route gave.`, 'BAD_REQUEST', 400);
  return raw;
};
const limitQuery = (c: Context): number | undefined => {
  const raw = c.req.query('limit');
  if (raw === undefined || raw === '') return undefined;
  if (!/^\d{1,3}$/.test(raw) || Number(raw) < 1 || Number(raw) > ROOM_LIMITS.pageItems) throw new RoomRouteError(`limit is a whole number from 1 to ${ROOM_LIMITS.pageItems}.`, 'BAD_REQUEST', 400);
  return Number(raw);
};

export function registerRoomRoutes(api: Hono, ctx: AppContext): void {
  const service = (): CollabService => {
    if (!ctx.collab) throw ctx.modules.offError('collaboration');
    attachRoom(ctx);
    return ctx.collab;
  };
  /** One room op; a coded refusal becomes the route's answer. */
  const ask = async <O extends RoomOp>(s: CollabService, op: O, b: CollabBody<O>): Promise<Extract<CollabResult<O>, { ok: true }>> => {
    const r = await s.supervisor.request(op as CollabOp & O, b) as { ok?: boolean; code?: CollabRoomCode; message?: string };
    if (r.ok === false) {
      const [code, status] = REFUSAL[r.code ?? 'failed'] ?? REFUSAL.failed;
      throw new RoomRouteError(r.message || 'The engine could not do that.', code, status);
    }
    return r as Extract<CollabResult<O>, { ok: true }>;
  };
  /** A change: the host's refusal, once known, is the route's answer with its own status (and the record as it is now). */
  const changed = <T extends { durability: string; code: string | null; current?: unknown }>(r: T): T => {
    if (r.durability !== 'rejected') return r;
    const [code, status, text] = REJECTED[r.code ?? ''] ?? ['REJECTED', 409, 'The host did not accept this.'];
    throw new RoomRouteError(text, code, status, r.current ?? undefined);
  };

  const limit = bodyLimit({ maxSize: ROOM_BODY_MAX, onError: (c) => c.json({ error: `A room request is at most ${ROOM_BODY_MAX / 1024} KiB. Nothing was read.`, code: 'TOO_LARGE' }, 413) });
  const read = (route: string, fn: (s: CollabService, c: Context) => unknown) => api.get(`${BASE}${route}`, async (c) => {
    try { return c.json(await fn(service(), c)); } catch (error) { return answer(c, error); }
  });
  const post = (route: string, fn: (s: CollabService, c: Context) => unknown) => {
    const path = `${BASE}${route}`;
    api.post(path, limit, async (c) => {
      try {
        const s = service();
        if (!trustedOrigin(c, c.req.header('origin')) || !sameKey(c.req.header('x-agentic-os-approval'), ctx.orchestration.approvalToken)) throw coded(APPROVAL_TEXT, 'FORBIDDEN');
        if (c.get('listener')?.door && !ROOM_DOOR_ALLOWED.has(`POST ${path}`)) throw coded(DOOR_TEXT, 'FORBIDDEN');
        return c.json(await fn(s, c));
      } catch (error) {
        return answer(c, error);
      }
    });
  };

  read('', async (s, c) => { const r = await ask(s, 'room.conversations', { projectId: projectOf(c) }); return { conversations: r.conversations, history: r.history, settings: r.settings }; });
  post('/conversations', async (s, c) => { const projectId = projectOf(c); const b = await body(c, roomRouteBodies.conversation); return changed(await ask(s, 'room.conversation.create', { projectId, ...b })); });
  read('/conversations/:conv/messages', async (s, c) => {
    const r = await ask(s, 'room.messages', { projectId: projectOf(c), conversationId: conversationOf(c), before: cursorQuery(c, 'before'), limit: limitQuery(c) });
    return { messages: r.messages, next: r.next };
  });
  post('/conversations/:conv/messages', async (s, c) => { const projectId = projectOf(c), conversationId = conversationOf(c); const b = await body(c, roomRouteBodies.post); return changed(await ask(s, 'room.post', { projectId, conversationId, ...b })); });
  post('/conversations/:conv/read', async (s, c) => { const projectId = projectOf(c), conversationId = conversationOf(c); const b = await body(c, roomRouteBodies.read); const r = await ask(s, 'room.read', { projectId, conversationId, ...b }); return { shared: r.shared, unread: r.unread }; });
  read('/messages/:msg', async (s, c) => { const r = await ask(s, 'room.message', { projectId: projectOf(c), messageId: messageOf(c) }); return { message: r.message, versions: r.versions }; });
  read('/messages/:msg/thread', async (s, c) => { const r = await ask(s, 'room.thread', { projectId: projectOf(c), messageId: messageOf(c), after: cursorQuery(c, 'after'), limit: limitQuery(c) }); return { root: r.root, replies: r.replies, next: r.next }; });
  post('/messages/:msg/edit', async (s, c) => { const projectId = projectOf(c), messageId = messageOf(c); const b = await body(c, roomRouteBodies.edit); return changed(await ask(s, 'room.edit', { projectId, messageId, ...b })); });
  post('/messages/:msg/delete', async (s, c) => { const projectId = projectOf(c), messageId = messageOf(c); const b = await body(c, roomRouteBodies.remove); return changed(await ask(s, 'room.delete', { projectId, messageId, ...b })); });
  post('/messages/:msg/reactions', async (s, c) => { const projectId = projectOf(c), messageId = messageOf(c); const b = await body(c, roomRouteBodies.react); return changed(await ask(s, 'room.react', { projectId, messageId, ...b })); });
  read('/unread', async (s, c) => (await ask(s, 'room.unread', { projectId: projectOf(c) })).unread);
  read('/mentions', async (s, c) => { const r = await ask(s, 'room.mentions', { projectId: projectOf(c), before: cursorQuery(c, 'before'), limit: limitQuery(c) }); return { messages: r.messages, next: r.next }; });
  post('/settings', async (s, c) => { const projectId = projectOf(c); const b = await body(c, roomRouteBodies.settings); return changed(await ask(s, 'room.settings.set', { projectId, ...b })); });
  read('/notifications', async (s, c) => (await ask(s, 'room.prefs', { projectId: projectOf(c) })).prefs);
  post('/notifications', async (s, c) => { const projectId = projectOf(c); const b = await body(c, roomRouteBodies.prefs); return (await ask(s, 'room.prefs.set', { projectId, prefs: b.prefs })).prefs; });
  read('/notices', async (s, c) => ({ notices: roomNotices(s, projectOf(c)) }));
  read('/presence', async (s, c) => (await ask(s, 'room.presence', { projectId: projectOf(c) })).presence);
  post('/presence', async (s, c) => { const projectId = projectOf(c); const b = await body(c, roomRouteBodies.presence); const r = await ask(s, 'room.presence.set', { projectId, ...b }); return { sent: r.sent, focusSent: r.focusSent, note: r.note }; });
  read('/tasks', async (s, c) => {
    const raw = c.req.query('status');
    if (raw !== undefined && raw !== '' && !(TASK_STATUSES as readonly string[]).includes(raw)) throw new RoomRouteError(`status is one of ${TASK_STATUSES.join(', ')}.`, 'BAD_REQUEST', 400);
    const r = await ask(s, 'room.tasks', { projectId: projectOf(c), status: raw ? raw as TaskStatus : undefined, after: cursorQuery(c, 'after'), limit: limitQuery(c) });
    return { tasks: r.tasks, next: r.next };
  });
  post('/tasks', async (s, c) => { const projectId = projectOf(c); const b = await body(c, roomRouteBodies.taskCreate); return changed(await ask(s, 'room.task.create', { projectId, ...b })); });
  read('/tasks/:task', async (s, c) => (await ask(s, 'room.task', { projectId: projectOf(c), taskId: taskOf(c) })).task);
  post('/tasks/:task/update', async (s, c) => { const projectId = projectOf(c), taskId = taskOf(c); const b = await body(c, roomRouteBodies.taskUpdate); return changed(await ask(s, 'room.task.update', { projectId, taskId, ...b })); });
  post('/tasks/:task/review', async (s, c) => { const projectId = projectOf(c), taskId = taskOf(c); const b = await body(c, roomRouteBodies.taskReview); return changed(await ask(s, 'room.task.review', { projectId, taskId, ...b })); });
  post('/tasks/:task/assign', async (s, c) => { const projectId = projectOf(c), taskId = taskOf(c); const b = await body(c, roomRouteBodies.taskAssign); return changed(await ask(s, 'room.task.assign', { projectId, taskId, ...b })); });
  post('/tasks/:task/claim', async (s, c) => { const projectId = projectOf(c), taskId = taskOf(c); const b = await body(c, roomRouteBodies.taskClaim); return changed(await ask(s, 'room.task.claim', { projectId, taskId, ...b })); });
  post('/tasks/:task/release', async (s, c) => { const projectId = projectOf(c), taskId = taskOf(c); const b = await body(c, roomRouteBodies.taskRelease); return changed(await ask(s, 'room.task.release', { projectId, taskId, ...b })); });
  read('/decisions', async (s, c) => { const r = await ask(s, 'room.decisions', { projectId: projectOf(c), after: cursorQuery(c, 'after'), limit: limitQuery(c) }); return { decisions: r.decisions, next: r.next }; });
  post('/decisions', async (s, c) => { const projectId = projectOf(c); const b = await body(c, roomRouteBodies.decisionPropose); return changed(await ask(s, 'room.decision.propose', { projectId, ...b })); });
  post('/decisions/:dec/accept', async (s, c) => { const projectId = projectOf(c), decisionId = decisionOf(c); const b = await body(c, roomRouteBodies.decisionAccept); return changed(await ask(s, 'room.decision.accept', { projectId, decisionId, ...b })); });
  post('/decisions/:dec/supersede', async (s, c) => { const projectId = projectOf(c), decisionId = decisionOf(c); const b = await body(c, roomRouteBodies.decisionSupersede); return changed(await ask(s, 'room.decision.supersede', { projectId, decisionId, ...b })); });
}
