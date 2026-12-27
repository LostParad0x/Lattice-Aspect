import { z } from 'zod/v3';
import { COLLAB_LIMITS } from './limits.js';
import { agentRefSchema, deviceIdSchema, opaqueIdSchema, personIdSchema, seqSchema, sharedProjectIdSchema, tokenSchema, type AgentRef } from './ids.js';
import { DURABILITY_STATES } from './protocol.js';

/**
 * Shared projects package 3B: the shared room's records (docs/collab/progress/3B.md). What people do in a shared project
 * besides editing documents: the conversation (messages, threads, mentions, reactions, read markers), and the project's
 * tasks and decisions. Everything durable here is a command in the project log, checked by the host
 * (server/collab/core/commands-room.ts) and projected to each member by the scope it belongs to, exactly as the core's own
 * records are; presence is not in the log at all.
 *
 * A record is known by the command that made it: the sending device's id and the command's own id
 * (`<deviceId>:<commandId>`, the deduplication key written as a token). So a message that reaches a device twice, late or
 * after a reconnect is one message everywhere, and nobody can make a record under another device's id.
 *
 * This file holds the payloads the host checks, what the engine answers the service over IPC (the ops are spread into
 * shared/collab/ipc.ts), the bodies the service's routes take, and the views the page reads. It imports no Node module.
 */

// ---------------------------------------------------------------- bounds

export const ROOM_LIMITS = {
  /** A message's text, in UTF-16 code units, as the page counts characters. */
  bodyChars: 8000,
  mentionedPeople: 32,
  mentionedAgents: 16,
  /** Entity references on a message, a task or a decision. */
  refs: 16,
  emojiChars: 32,
  /** Different reactions one message keeps; more are not shown on any device. */
  reactionsPerMessage: 32,
  conversations: 256,
  /**
   * The newest messages the host keeps an index of (their author, conversation and whether deleted), in the project's
   * state, so it can check an edit, a delete, a reply, a reaction or a read marker. An older message can still be read;
   * it can no longer be changed, answered or reacted to.
   */
  messagesIndexed: 4096,
  tasks: 4096,
  decisions: 4096,
  titleChars: 300,
  taskBodyChars: 8000,
  criteria: 32,
  criterionChars: 500,
  dependsOn: 32,
  statementChars: 4000,
  /** Earlier versions of an edited message each device keeps for the page. */
  versionsKept: 16,
  /** A page of messages, tasks or decisions: at most this many, and at most `pageBytes` once written out. */
  pageItems: 100,
  pageBytes: 160 * 1024,
  /** A shared read marker per conversation goes at most this often; later moves wait and the newest goes. */
  readMarkerMs: 3000,
} as const;

// ---------------------------------------------------------------- ids and small shapes

/** `<deviceId>:<commandId>`: a message, a task or a decision, made by that command of that device. */
export const RECORD_ID_RE = /^12D3KooW[1-9A-HJ-NP-Za-km-z]{44}:[A-Za-z0-9_-]{8,80}$/;
export const recordIdSchema = z.string().regex(RECORD_ID_RE, 'not a room record id');
/**
 * A record's id from the command key that made it: an outcome key `<deviceId>/<commandId>` or an event key
 * `<deviceId>/<commandId>#<hash>` (the core's event keys carry the command's hash since its second fix pass).
 */
export function recordIdOf(commandKey: string): string {
  const hash = commandKey.indexOf('#');
  return (hash < 0 ? commandKey : commandKey.slice(0, hash)).replace('/', ':');
}

/** The project's own conversation, in the whole-project scope; every member who may discuss can post there. */
export const MAIN_CONVERSATION = 'main';
export const conversationIdSchema = z.union([z.literal(MAIN_CONVERSATION), opaqueIdSchema]);

/** Control characters other than tab, line feed and carriage return; a body is plain text, never markup to run. */
// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
const CONTROL_RE = /[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/;
// eslint-disable-next-line no-control-regex -- control characters and spaces are exactly what is refused
const NOT_A_SYMBOL_RE = /[\s\u0000-\u001F\u007F]/;
export const plainText = (max: number, min = 0) => z.string().min(min).max(max).refine((s) => !CONTROL_RE.test(s), 'control characters are not allowed');
export const emojiSchema = z.string().min(1).max(ROOM_LIMITS.emojiChars).refine((s) => !NOT_A_SYMBOL_RE.test(s), 'a reaction is one short symbol with no spaces');

/** What a message, task or decision may point at: by type and opaque id, never by another machine's path. */
export const ENTITY_TYPES = ['message', 'task', 'decision', 'document'] as const;
export type EntityType = (typeof ENTITY_TYPES)[number];
export const entityRefSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('message'), id: recordIdSchema }).strict(),
  z.object({ type: z.literal('task'), id: recordIdSchema }).strict(),
  z.object({ type: z.literal('decision'), id: recordIdSchema }).strict(),
  /** A shared document: a resource of the project (the core's `resource.declare`), by its id. */
  z.object({ type: z.literal('document'), id: tokenSchema }).strict(),
]);
export type EntityRef = z.infer<typeof entityRefSchema>;

const unique = <T>(key: (v: T) => string) => (list: T[]) => new Set(list.map(key)).size === list.length;
const refsSchema = z.array(entityRefSchema).max(ROOM_LIMITS.refs).refine(unique((r: EntityRef) => `${r.type}:${r.id}`), 'a reference is named once');
const peopleSchema = z.array(personIdSchema).max(ROOM_LIMITS.mentionedPeople).refine(unique((p: string) => p), 'a person is mentioned once');
const agentsSchema = z.array(agentRefSchema).max(ROOM_LIMITS.mentionedAgents).refine(unique((a: AgentRef) => `${a.deviceId}:${a.localAgentId}`), 'an agent is mentioned once');
/** People and agents by their ids. Two agents with one name are told apart by their owner (`AgentRef.personId`). */
export const mentionsSchema = z.object({ people: peopleSchema, agents: agentsSchema }).strict();
export type Mentions = z.infer<typeof mentionsSchema>;

/** A task's one execution owner: a person, or an agent (its owner, device and local id). */
export const ownerSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('person'), personId: personIdSchema }).strict(),
  z.object({ kind: z.literal('agent'), agent: agentRefSchema }).strict(),
]);
export type TaskOwner = z.infer<typeof ownerSchema>;

export const TASK_STATUSES = ['open', 'in-progress', 'blocked', 'done', 'cancelled'] as const;
export type TaskStatus = (typeof TASK_STATUSES)[number];
export const TASK_PRIORITIES = ['low', 'normal', 'high', 'urgent'] as const;
export type TaskPriority = (typeof TASK_PRIORITIES)[number];
/** The review status: the one part of a task a reviewer may set (the brief's 4.1 table). */
export const TASK_REVIEWS = ['none', 'requested', 'approved', 'changes-requested'] as const;
export type TaskReview = (typeof TASK_REVIEWS)[number];
export const DECISION_STATUSES = ['proposed', 'accepted', 'superseded'] as const;
export type DecisionStatus = (typeof DECISION_STATUSES)[number];

const titleSchema = plainText(ROOM_LIMITS.titleChars, 1);
const criteriaSchema = z.array(plainText(ROOM_LIMITS.criterionChars, 1)).max(ROOM_LIMITS.criteria);
const dependsSchema = z.array(recordIdSchema).max(ROOM_LIMITS.dependsOn).refine(unique((t: string) => t), 'a task is named once');

// ---------------------------------------------------------------- the room's settings

/**
 * The room's settings, kept in the project log and set by an owner. Read receipts off: no read marker is recorded in the
 * log at all (each device keeps its own place). Presence focus off: nobody's presence names what they are looking at.
 * `decisionsBy`: who accepts and supersedes decisions (owners, or owners and maintainers).
 */
export interface RoomSettings { readReceipts: boolean; presenceFocus: boolean; decisionsBy: 'owners' | 'maintainers' }
export const DEFAULT_ROOM_SETTINGS: RoomSettings = { readReceipts: false, presenceFocus: false, decisionsBy: 'maintainers' };
export const roomSettingsSchema = z.object({ readReceipts: z.boolean(), presenceFocus: z.boolean(), decisionsBy: z.enum(['owners', 'maintainers']) }).strict();

// ---------------------------------------------------------------- command payloads (the host checks them again)

export const roomSettingsPayload = roomSettingsSchema.partial().strict().refine((p) => Object.keys(p).length > 0, 'name at least one setting');
export const conversationCreatePayload = z.object({ conversationId: opaqueIdSchema, scopeId: tokenSchema, title: plainText(COLLAB_LIMITS.label, 1) }).strict();
export const messagePostPayload = z.object({
  conversationId: conversationIdSchema,
  /** The thread's first message when this is a reply; a reply never answers another reply. */
  parentId: recordIdSchema.nullable(),
  body: plainText(ROOM_LIMITS.bodyChars, 1),
  mentions: mentionsSchema,
  refs: refsSchema,
}).strict();
/** An edit changes the text, the people mentioned and the references; never the agents a message asked (3B.md, the seam). */
export const messageEditPayload = z.object({ messageId: recordIdSchema, body: plainText(ROOM_LIMITS.bodyChars, 1), people: peopleSchema, refs: refsSchema }).strict();
export const messageDeletePayload = z.object({ messageId: recordIdSchema }).strict();
export const messageReactPayload = z.object({ messageId: recordIdSchema, emoji: emojiSchema, on: z.boolean() }).strict();
export const readMarkPayload = z.object({ conversationId: conversationIdSchema, messageId: recordIdSchema }).strict();
export const taskCreatePayload = z.object({
  scopeId: tokenSchema,
  title: titleSchema,
  body: plainText(ROOM_LIMITS.taskBodyChars),
  status: z.enum(TASK_STATUSES),
  priority: z.enum(TASK_PRIORITIES),
  owner: ownerSchema.nullable(),
  dependsOn: dependsSchema,
  criteria: criteriaSchema,
  links: refsSchema,
}).strict();
export const taskFieldsSchema = z.object({
  title: titleSchema, body: plainText(ROOM_LIMITS.taskBodyChars), status: z.enum(TASK_STATUSES), priority: z.enum(TASK_PRIORITIES),
  dependsOn: dependsSchema, criteria: criteriaSchema, links: refsSchema,
}).partial().strict();
export const taskUpdatePayload = z.object({ taskId: recordIdSchema, set: taskFieldsSchema.refine((s) => Object.keys(s).length > 0, 'name at least one field') }).strict();
export const taskReviewPayload = z.object({ taskId: recordIdSchema, review: z.enum(TASK_REVIEWS) }).strict();
export const taskAssignPayload = z.object({ taskId: recordIdSchema, owner: ownerSchema.nullable() }).strict();
/** Claiming takes the task for its sender, or for one of the sender's own agents. */
export const taskClaimPayload = z.object({ taskId: recordIdSchema, agent: agentRefSchema.nullable() }).strict();
export const taskReleasePayload = z.object({ taskId: recordIdSchema }).strict();
export const decisionProposePayload = z.object({ scopeId: tokenSchema, statement: plainText(ROOM_LIMITS.statementChars, 1), links: refsSchema }).strict();
export const decisionAcceptPayload = z.object({ decisionId: recordIdSchema }).strict();
export const decisionSupersedePayload = z.object({ decisionId: recordIdSchema, by: recordIdSchema }).strict();

export const ROOM_COMMAND_TYPES = [
  'room.settings.set', 'room.conversation.create', 'room.message.post', 'room.message.edit', 'room.message.delete', 'room.message.react', 'room.read.mark',
  'room.task.create', 'room.task.update', 'room.task.review', 'room.task.assign', 'room.task.claim', 'room.task.release',
  'room.decision.propose', 'room.decision.accept', 'room.decision.supersede',
] as const;
export type RoomCommandType = (typeof ROOM_COMMAND_TYPES)[number];
export const isRoomType = (type: string): type is RoomCommandType => (ROOM_COMMAND_TYPES as readonly string[]).includes(type);

// ---------------------------------------------------------------- what the page reads

const time = z.number().int().nonnegative().safe();
const count = z.number().int().nonnegative().safe();
const code = z.string().regex(/^[a-z0-9-]{1,48}$/);
const words = (max: number) => z.string().max(max);

export const roomActorSchema = z.object({ personId: personIdSchema, deviceId: deviceIdSchema, agent: agentRefSchema.nullable() }).strict();
export type RoomActor = z.infer<typeof roomActorSchema>;

/**
 * Where one of this device's own messages stands (the brief's 3.2): a draft the host did not accept (with its reason),
 * queued on this device or sent and not yet answered, accepted by the host but not yet back on this device, delivered to
 * this device, or read by someone else (only where the room's read receipts are on).
 */
export const DELIVERY_STATES = ['draft', 'queued', 'accepted', 'delivered', 'read'] as const;
export type DeliveryState = (typeof DELIVERY_STATES)[number];

export const roomMessageViewSchema = z.object({
  messageId: recordIdSchema,
  conversationId: conversationIdSchema,
  parentId: recordIdSchema.nullable(),
  author: roomActorSchema,
  /** Empty for a deleted message: the content is gone, the fact that it was there is kept. */
  body: words(ROOM_LIMITS.bodyChars),
  mentions: mentionsSchema,
  refs: z.array(entityRefSchema).max(ROOM_LIMITS.refs),
  reactions: z.array(z.object({ emoji: words(ROOM_LIMITS.emojiChars), people: z.array(personIdSchema).max(COLLAB_LIMITS.members), mine: z.boolean() }).strict()).max(ROOM_LIMITS.reactionsPerMessage),
  /** The author's clock when it was written: shown, never used to order anything (order is the log's). */
  at: time,
  edited: count,
  deleted: z.boolean(),
  /** Replies in its thread that this device holds (a reply's own is 0). */
  replies: count,
  lastReplyAt: time.nullable(),
  mentionsMe: z.boolean(),
  /** For this device's own messages; null for everyone else's. */
  delivery: z.enum(DELIVERY_STATES).nullable(),
  reason: z.object({ code, detail: words(300) }).strict().nullable(),
}).strict();
export type RoomMessageView = z.infer<typeof roomMessageViewSchema>;
export const roomMessageVersionSchema = z.object({ body: words(ROOM_LIMITS.bodyChars), at: time }).strict();

export const roomConversationViewSchema = z.object({
  conversationId: conversationIdSchema,
  scopeId: tokenSchema,
  title: words(COLLAB_LIMITS.label),
  restricted: z.boolean(),
  unread: count,
  mentions: count,
  messages: count,
  lastAt: time.nullable(),
}).strict();
export type RoomConversationView = z.infer<typeof roomConversationViewSchema>;

export const roomTaskViewSchema = z.object({
  taskId: recordIdSchema,
  scopeId: tokenSchema,
  title: words(ROOM_LIMITS.titleChars),
  body: words(ROOM_LIMITS.taskBodyChars),
  status: z.enum(TASK_STATUSES),
  priority: z.enum(TASK_PRIORITIES),
  review: z.enum(TASK_REVIEWS),
  owner: ownerSchema.nullable(),
  dependsOn: z.array(recordIdSchema).max(ROOM_LIMITS.dependsOn),
  criteria: z.array(words(ROOM_LIMITS.criterionChars)).max(ROOM_LIMITS.criteria),
  links: z.array(entityRefSchema).max(ROOM_LIMITS.refs),
  createdBy: roomActorSchema,
  at: time,
  updatedAt: time,
  /** The revision an edit, review, assignment, claim or release names; a stale one is refused. */
  revision: seqSchema,
}).strict();
export type RoomTaskView = z.infer<typeof roomTaskViewSchema>;

export const roomDecisionViewSchema = z.object({
  decisionId: recordIdSchema,
  scopeId: tokenSchema,
  statement: words(ROOM_LIMITS.statementChars),
  links: z.array(entityRefSchema).max(ROOM_LIMITS.refs),
  status: z.enum(DECISION_STATUSES),
  proposedBy: roomActorSchema,
  acceptedBy: personIdSchema.nullable(),
  acceptedAt: time.nullable(),
  supersededBy: recordIdSchema.nullable(),
  /** The decisions this one superseded (each keeps its own statement and acceptance: history is never rewritten). */
  supersedes: z.array(recordIdSchema).max(ROOM_LIMITS.decisions),
  at: time,
  revision: seqSchema,
}).strict();
export type RoomDecisionView = z.infer<typeof roomDecisionViewSchema>;

export const presenceFocusInputSchema = z.object({ kind: z.literal('document'), id: tokenSchema }).strict();
export const roomPresenceViewSchema = z.object({
  /** Whether the room shares what people look at (the room's setting). */
  focusShared: z.boolean(),
  people: z.array(z.object({
    personId: personIdSchema,
    label: words(COLLAB_LIMITS.label),
    devices: z.array(z.object({ deviceId: deviceIdSchema, connection: z.enum(['connected', 'away', 'disconnected']), focus: presenceFocusInputSchema.nullable() }).strict()).max(COLLAB_LIMITS.devicesPerPerson),
  }).strict()).max(COLLAB_LIMITS.members),
  /** Offered agents: available while offered. Running and paused are not carried yet (3B.md, "Not done"). */
  agents: z.array(z.object({ ref: agentRefSchema, label: words(COLLAB_LIMITS.label), state: z.literal('available') }).strict()).max(COLLAB_LIMITS.members * 4),
}).strict();
export type RoomPresenceView = z.infer<typeof roomPresenceViewSchema>;

export const roomUnreadViewSchema = z.object({
  total: count,
  mentions: count,
  conversations: z.array(z.object({ conversationId: conversationIdSchema, unread: count, mentions: count }).strict()).max(ROOM_LIMITS.conversations + 1),
}).strict();
export type RoomUnreadView = z.infer<typeof roomUnreadViewSchema>;

/** How a person is told about this project's room on this device (kept on this device only, never in the log). */
export const roomNotifyPrefsSchema = z.object({ mentions: z.boolean(), assigned: z.boolean() }).strict();
export type RoomNotifyPrefs = z.infer<typeof roomNotifyPrefsSchema>;
export const DEFAULT_NOTIFY_PREFS: RoomNotifyPrefs = { mentions: true, assigned: true };

// ---------------------------------------------------------------- the engine's ops (spread into shared/collab/ipc.ts)

/** Why a room op did not do what it was asked; the message says it in words a person can read. */
export const COLLAB_ROOM_CODES = [
  'no-identity', 'not-open', 'not-joined', 'access-removed', 'not-found', 'not-allowed', 'invalid', 'limit', 'conflict', 'read-only', 'key-reused', 'in-doubt', 'failed',
] as const;
export type CollabRoomCode = (typeof COLLAB_ROOM_CODES)[number];
const roomRefusal = z.object({ ok: z.literal(false), code: z.enum(COLLAB_ROOM_CODES), message: words(500) }).strict();
const roomAnswer = <T extends z.ZodRawShape>(shape: T) => z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), ...shape }).strict(), roomRefusal]);
const requestKey = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
const pid = sharedProjectIdSchema;
const pageLimit = z.number().int().min(1).max(ROOM_LIMITS.pageItems).optional();
/** A page cursor: an opaque position on this device only (never a log sequence). */
const cursor = z.string().regex(/^p[0-9]{1,15}$/);
/** What a change answers: the command's key and where it stands now (and for a task or decision, the record as it is). */
const written = {
  commandKey: words(240),
  durability: z.enum(DURABILITY_STATES),
  code: code.nullable(),
};

export const ROOM_OPS = {
  /** Posts in a conversation or, with parentId, in a message's thread. */
  'room.post': {
    body: z.object({ projectId: pid, conversationId: conversationIdSchema, parentId: recordIdSchema.nullable(), body: plainText(ROOM_LIMITS.bodyChars, 1), mentions: mentionsSchema, refs: refsSchema, requestKey: requestKey.optional() }).strict(),
    result: roomAnswer({ messageId: recordIdSchema, ...written }),
  },
  'room.edit': {
    body: z.object({ projectId: pid, messageId: recordIdSchema, body: plainText(ROOM_LIMITS.bodyChars, 1), people: peopleSchema, refs: refsSchema, requestKey: requestKey.optional() }).strict(),
    result: roomAnswer(written),
  },
  'room.delete': { body: z.object({ projectId: pid, messageId: recordIdSchema, requestKey: requestKey.optional() }).strict(), result: roomAnswer(written) },
  'room.react': { body: z.object({ projectId: pid, messageId: recordIdSchema, emoji: emojiSchema, on: z.boolean(), requestKey: requestKey.optional() }).strict(), result: roomAnswer(written) },
  /**
   * This device's person read the conversation up to a message: always kept on this device (unread counts); recorded in
   * the log as well only while the room's read receipts are on (`shared`).
   */
  'room.read': {
    body: z.object({ projectId: pid, conversationId: conversationIdSchema, messageId: recordIdSchema }).strict(),
    result: roomAnswer({ shared: z.boolean(), unread: count }),
  },
  'room.conversation.create': {
    body: z.object({ projectId: pid, scopeId: tokenSchema, title: plainText(COLLAB_LIMITS.label, 1), requestKey: requestKey.optional() }).strict(),
    result: roomAnswer({ conversationId: opaqueIdSchema, ...written }),
  },
  'room.settings.set': {
    body: z.object({ projectId: pid, readReceipts: z.boolean().optional(), presenceFocus: z.boolean().optional(), decisionsBy: z.enum(['owners', 'maintainers']).optional(), requestKey: requestKey.optional() }).strict(),
    result: roomAnswer(written),
  },
  'room.task.create': {
    body: taskCreatePayload.extend({ projectId: pid, requestKey: requestKey.optional() }).strict(),
    result: roomAnswer({ taskId: recordIdSchema, ...written }),
  },
  'room.task.update': {
    body: z.object({ projectId: pid, taskId: recordIdSchema, expectedRevision: seqSchema, set: taskUpdatePayload.shape.set, requestKey: requestKey.optional() }).strict(),
    result: roomAnswer({ ...written, current: roomTaskViewSchema.nullable() }),
  },
  'room.task.review': {
    body: z.object({ projectId: pid, taskId: recordIdSchema, expectedRevision: seqSchema, review: z.enum(TASK_REVIEWS), requestKey: requestKey.optional() }).strict(),
    result: roomAnswer({ ...written, current: roomTaskViewSchema.nullable() }),
  },
  'room.task.assign': {
    body: z.object({ projectId: pid, taskId: recordIdSchema, expectedRevision: seqSchema, owner: ownerSchema.nullable(), requestKey: requestKey.optional() }).strict(),
    result: roomAnswer({ ...written, current: roomTaskViewSchema.nullable() }),
  },
  'room.task.claim': {
    body: z.object({ projectId: pid, taskId: recordIdSchema, expectedRevision: seqSchema, agent: agentRefSchema.nullable(), requestKey: requestKey.optional() }).strict(),
    result: roomAnswer({ ...written, current: roomTaskViewSchema.nullable() }),
  },
  'room.task.release': {
    body: z.object({ projectId: pid, taskId: recordIdSchema, expectedRevision: seqSchema, requestKey: requestKey.optional() }).strict(),
    result: roomAnswer({ ...written, current: roomTaskViewSchema.nullable() }),
  },
  'room.decision.propose': {
    body: decisionProposePayload.extend({ projectId: pid, requestKey: requestKey.optional() }).strict(),
    result: roomAnswer({ decisionId: recordIdSchema, ...written }),
  },
  'room.decision.accept': {
    body: z.object({ projectId: pid, decisionId: recordIdSchema, requestKey: requestKey.optional() }).strict(),
    result: roomAnswer({ ...written, current: roomDecisionViewSchema.nullable() }),
  },
  'room.decision.supersede': {
    body: z.object({ projectId: pid, decisionId: recordIdSchema, by: recordIdSchema, requestKey: requestKey.optional() }).strict(),
    result: roomAnswer({ ...written, current: roomDecisionViewSchema.nullable() }),
  },
  /** This device's presence: connected or away (the page sets away after idle), and what it looks at if the room shares that. */
  'room.presence.set': {
    body: z.object({ projectId: pid, state: z.enum(['active', 'away']), focus: presenceFocusInputSchema.nullable() }).strict(),
    result: roomAnswer({ sent: z.boolean(), focusSent: z.boolean(), note: words(300).nullable() }),
  },
  'room.prefs.set': { body: z.object({ projectId: pid, prefs: roomNotifyPrefsSchema }).strict(), result: roomAnswer({ prefs: roomNotifyPrefsSchema }) },

  // reads, from this device's own copy of what it may see
  'room.conversations': {
    body: z.object({ projectId: pid }).strict(),
    result: roomAnswer({ conversations: z.array(roomConversationViewSchema).max(ROOM_LIMITS.conversations + 1), history: z.enum(['complete', 'partial']), settings: roomSettingsSchema }),
  },
  /** A conversation's messages that are not replies, newest first, a page before `before`; this device's waiting posts first. */
  'room.messages': {
    body: z.object({ projectId: pid, conversationId: conversationIdSchema, before: cursor.optional(), limit: pageLimit }).strict(),
    result: roomAnswer({ messages: z.array(roomMessageViewSchema).max(ROOM_LIMITS.pageItems * 2), next: cursor.nullable() }),
  },
  /** A thread: its first message and its replies, oldest first, a page after `after`. */
  'room.thread': {
    body: z.object({ projectId: pid, messageId: recordIdSchema, after: cursor.optional(), limit: pageLimit }).strict(),
    result: roomAnswer({ root: roomMessageViewSchema, replies: z.array(roomMessageViewSchema).max(ROOM_LIMITS.pageItems * 2), next: cursor.nullable() }),
  },
  'room.message': {
    body: z.object({ projectId: pid, messageId: recordIdSchema }).strict(),
    result: roomAnswer({ message: roomMessageViewSchema, versions: z.array(roomMessageVersionSchema).max(ROOM_LIMITS.versionsKept) }),
  },
  'room.unread': { body: z.object({ projectId: pid }).strict(), result: roomAnswer({ unread: roomUnreadViewSchema }) },
  /** Messages that mention this device's person, newest first. */
  'room.mentions': {
    body: z.object({ projectId: pid, before: cursor.optional(), limit: pageLimit }).strict(),
    result: roomAnswer({ messages: z.array(roomMessageViewSchema).max(ROOM_LIMITS.pageItems), next: cursor.nullable() }),
  },
  'room.tasks': {
    body: z.object({ projectId: pid, status: z.enum(TASK_STATUSES).optional(), after: cursor.optional(), limit: pageLimit }).strict(),
    result: roomAnswer({ tasks: z.array(roomTaskViewSchema).max(ROOM_LIMITS.pageItems), next: cursor.nullable() }),
  },
  'room.task': { body: z.object({ projectId: pid, taskId: recordIdSchema }).strict(), result: roomAnswer({ task: roomTaskViewSchema }) },
  'room.decisions': {
    body: z.object({ projectId: pid, after: cursor.optional(), limit: pageLimit }).strict(),
    result: roomAnswer({ decisions: z.array(roomDecisionViewSchema).max(ROOM_LIMITS.pageItems), next: cursor.nullable() }),
  },
  'room.presence': { body: z.object({ projectId: pid }).strict(), result: roomAnswer({ presence: roomPresenceViewSchema }) },
  'room.prefs': { body: z.object({ projectId: pid }).strict(), result: roomAnswer({ prefs: roomNotifyPrefsSchema }) },
} as const;
export type RoomOp = keyof typeof ROOM_OPS;
export const ROOM_OP_NAMES = Object.keys(ROOM_OPS) as RoomOp[];

/** The reads: they answer from this device's own copy. */
export const ROOM_READ_OPS: ReadonlySet<RoomOp> = new Set<RoomOp>(['room.conversations', 'room.messages', 'room.thread', 'room.message', 'room.unread', 'room.mentions', 'room.tasks', 'room.task', 'room.decisions', 'room.presence', 'room.prefs']);
/** Deadlines: a change may wait a moment for its outcome, to answer a task or decision with its current value; a read answers at once. */
export const ROOM_OP_DEADLINE_MS: Readonly<Record<RoomOp, number>> = Object.fromEntries(ROOM_OP_NAMES.map((op) => [op, ROOM_READ_OPS.has(op) ? 5_000 : 10_000])) as Record<RoomOp, number>;

// ---------------------------------------------------------------- the engine's events (spread into shared/collab/ipc.ts)

export const ROOM_CHANGE_KINDS = ['conversation', 'message', 'task', 'decision', 'settings', 'unread', 'history'] as const;
export type RoomChangeKind = (typeof ROOM_CHANGE_KINDS)[number];
const recordOrConversation = z.union([recordIdSchema, conversationIdSchema]);

export const ROOM_EVENTS = [
  /**
   * Something the local person may see changed: ids only, coalesced. The service reads the matching op again. Nothing
   * about a record this device does not hold is ever said, so no count or size of a hidden conversation leaves it.
   */
  z.object({ kind: z.literal('event'), event: z.literal('room-change'), projectId: pid, change: z.enum(ROOM_CHANGE_KINDS), id: recordOrConversation.nullable(), conversationId: conversationIdSchema.nullable() }).strict(),
  /** This device's person was mentioned, or given a task, in something they may see; the service may notify (their prefs allow it). */
  z.object({ kind: z.literal('event'), event: z.literal('room-notice'), projectId: pid, notice: z.enum(['mention', 'assigned']), id: recordIdSchema, conversationId: conversationIdSchema.nullable(), revision: seqSchema }).strict(),
  /**
   * The seam for the next package (agent runs from mentions): a message this device received that mentions agents of this
   * device's person. Nothing here starts an agent; the next package reads the message by its id.
   */
  z.object({ kind: z.literal('event'), event: z.literal('room-agent-mention'), projectId: pid, messageId: recordIdSchema, conversationId: conversationIdSchema, scopeId: tokenSchema, agents: z.array(agentRefSchema).min(1).max(ROOM_LIMITS.mentionedAgents) }).strict(),
] as const;

// ---------------------------------------------------------------- the service's route bodies (the projectId is in the path)

export const ROOM_BODY_MAX = 64 * 1024;
export const roomRouteBodies = {
  post: z.object({ parentId: recordIdSchema.nullable(), body: plainText(ROOM_LIMITS.bodyChars, 1), mentions: mentionsSchema, refs: refsSchema, requestKey: requestKey.optional() }).strict(),
  edit: z.object({ body: plainText(ROOM_LIMITS.bodyChars, 1), people: peopleSchema, refs: refsSchema, requestKey: requestKey.optional() }).strict(),
  remove: z.object({ requestKey: requestKey.optional() }).strict(),
  react: z.object({ emoji: emojiSchema, on: z.boolean(), requestKey: requestKey.optional() }).strict(),
  read: z.object({ messageId: recordIdSchema }).strict(),
  conversation: z.object({ scopeId: tokenSchema, title: plainText(COLLAB_LIMITS.label, 1), requestKey: requestKey.optional() }).strict(),
  settings: z.object({ readReceipts: z.boolean().optional(), presenceFocus: z.boolean().optional(), decisionsBy: z.enum(['owners', 'maintainers']).optional(), requestKey: requestKey.optional() }).strict(),
  prefs: z.object({ prefs: roomNotifyPrefsSchema }).strict(),
  presence: z.object({ state: z.enum(['active', 'away']), focus: presenceFocusInputSchema.nullable() }).strict(),
  taskCreate: taskCreatePayload.extend({ requestKey: requestKey.optional() }).strict(),
  taskUpdate: z.object({ expectedRevision: seqSchema, set: taskUpdatePayload.shape.set, requestKey: requestKey.optional() }).strict(),
  taskReview: z.object({ expectedRevision: seqSchema, review: z.enum(TASK_REVIEWS), requestKey: requestKey.optional() }).strict(),
  taskAssign: z.object({ expectedRevision: seqSchema, owner: ownerSchema.nullable(), requestKey: requestKey.optional() }).strict(),
  taskClaim: z.object({ expectedRevision: seqSchema, agent: agentRefSchema.nullable(), requestKey: requestKey.optional() }).strict(),
  taskRelease: z.object({ expectedRevision: seqSchema, requestKey: requestKey.optional() }).strict(),
  decisionPropose: decisionProposePayload.extend({ requestKey: requestKey.optional() }).strict(),
  decisionAccept: z.object({ requestKey: requestKey.optional() }).strict(),
  decisionSupersede: z.object({ by: recordIdSchema, requestKey: requestKey.optional() }).strict(),
};
