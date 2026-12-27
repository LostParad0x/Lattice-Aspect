import { PROJECT_SCOPE, agentKey, targetKey, type AgentRef, type PersonId, type ScopeId } from '../../../shared/collab/ids.js';
import type { Command, EventActor, LogEvent, RejectCode } from '../../../shared/collab/protocol.js';
import type { ProjectState } from '../../../shared/collab/records.js';
import {
  DEFAULT_ROOM_SETTINGS, MAIN_CONVERSATION, ROOM_LIMITS,
  conversationCreatePayload, decisionAcceptPayload, decisionProposePayload, decisionSupersedePayload, messageDeletePayload, messageEditPayload,
  messagePostPayload, messageReactPayload, readMarkPayload, roomSettingsPayload, taskAssignPayload, taskClaimPayload, taskCreatePayload, taskReleasePayload,
  taskReviewPayload, taskUpdatePayload,
  type DecisionStatus, type EntityRef, type RoomSettings, type TaskOwner, type TaskStatus,
} from '../../../shared/collab/room.js';
import { TAKEN_DETAIL, activeMember, holdsScope, memberCapabilities } from './access.js';
import { dict, own } from './maps.js';
import { defineCommand, type AccessNeed, type CommandSpec, type Decision, type DecidedEvent } from './registry.js';

/**
 * Shared projects package 3B: the shared room's command types (docs/collab/progress/3B.md). The conversation, the read
 * markers, the room's settings, and the project's tasks and decisions are commands in the project log, so they have the
 * log's order, its deduplication and its per-recipient projection: every event belongs to the scope of what it is about
 * (a conversation's scope, a task's or a decision's), and a member who does not hold that scope receives nothing of it.
 *
 * A record is known by the command that made it, `<deviceId>:<commandId>` (the target the command names, worked out from
 * its own id): duplicates and retries are one record, and nobody makes a record under another device's id.
 *
 * What the host keeps in the project's state (`ext.room`) is only what it needs to check later commands, bounded: the
 * conversations, an index of the newest messages (author, conversation, whether a reply, whether deleted), and each
 * task's scope, status, owner and dependencies and each decision's scope and status. Bodies and titles live only in the
 * events; each device reads them back from its own copy (server/collab/room/model.ts).
 *
 * Capabilities are decided by the core's one effective-access function, through each type's `access`: discussing
 * (posting, editing and deleting one's own messages, reacting, starting a conversation, proposing a decision), reading
 * (read markers), managing tasks (creating, editing, assigning, claiming, releasing), setting a task's review status.
 * Accepting and superseding decisions is a person's decision, by role under the room's settings; changing the settings is
 * an owner's. A target the sender cannot see is answered as one that does not exist (`access` returns null and `decide`
 * answers), so a refusal never confirms that a hidden record exists.
 */

export interface RoomIndexEntry {
  /** The author's person and, for an agent's message, its key (`<deviceId>:<localAgentId>`). */
  a: PersonId;
  g: string | null;
  /** The conversation. */
  c: string;
  /** 1 for a reply (it answers the thread whose first message is named in its event). */
  r: 0 | 1;
  /** 1 once deleted. */
  d: 0 | 1;
  s: number;
}
export interface RoomTaskEntry { scope: ScopeId; status: TaskStatus; owner: TaskOwner | null; deps: string[]; s: number }
export interface RoomDecisionEntry { scope: ScopeId; status: DecisionStatus; by: string | null; s: number }
export interface RoomExt {
  settings: RoomSettings;
  conversations: Record<string, { scope: ScopeId; s: number }>;
  messages: Record<string, RoomIndexEntry>;
  /** How many entries `messages` holds, so the index is bounded without counting it on every post. */
  indexed: number;
  tasks: Record<string, RoomTaskEntry>;
  decisions: Record<string, RoomDecisionEntry>;
}

const EMPTY: RoomExt = { settings: DEFAULT_ROOM_SETTINGS, conversations: {}, messages: {}, indexed: 0, tasks: {}, decisions: {} };

/** The room's part of a state, to read (the defaults when the project has had no room command yet). */
export function roomExt(state: Readonly<ProjectState>): Readonly<RoomExt> {
  return (own(state.ext, 'room') as RoomExt | undefined) ?? EMPTY;
}

/**
 * The room's part of a state, to change in `reduce`: made on first use, and its maps given no prototype again after a
 * snapshot went through JSON (the core's rule for every peer-keyed map, core/maps.ts). Key order is kept, so pruning the
 * oldest index entries is the same on every replay.
 */
function mutable(state: ProjectState): RoomExt {
  let ext = own(state.ext, 'room') as RoomExt | undefined;
  if (!ext) {
    ext = { settings: { ...DEFAULT_ROOM_SETTINGS }, conversations: dict(), messages: dict(), indexed: 0, tasks: dict(), decisions: dict() };
    state.ext.room = ext;
  } else if (Object.getPrototypeOf(ext.messages) !== null) {
    ext.conversations = dict(ext.conversations);
    ext.messages = dict(ext.messages);
    ext.tasks = dict(ext.tasks);
    ext.decisions = dict(ext.decisions);
  }
  return ext;
}

const accept = (payload: unknown, more: Omit<DecidedEvent, 'payload'> = {}): Decision => ({ ok: true, event: { payload, ...more } });
const reject = (code: RejectCode, detail: string): Decision => ({ ok: false, code, detail });

/** The id of the record a command makes: its device and its own command id, the deduplication key as a token. */
export const madeId = (command: Command, actor: Pick<EventActor, 'deviceId'>): string => `${actor.deviceId}:${command.commandId}`;

const NO_CONVERSATION = 'There is no such conversation you can see.';
const NO_MESSAGE = 'There is no such message you can see, or it is too old to change.';
const NO_TASK = 'There is no such task you can see.';
const NO_DECISION = 'There is no such decision you can see.';
const NEEDS_REVISION = 'This change names the revision of the task it was made against; read the task and send its revision with the change.';

/** The scope of a conversation, or null when it does not exist. */
function conversationScope(state: Readonly<ProjectState>, id: string): ScopeId | null {
  if (id === MAIN_CONVERSATION) return PROJECT_SCOPE;
  return own(roomExt(state).conversations, id)?.scope ?? null;
}

/** A scope the person holds now, or null (one that does not exist and one they do not hold look alike). */
function heldScope(state: Readonly<ProjectState>, personId: PersonId, scopeId: ScopeId | null): ScopeId | null {
  return scopeId !== null && own(state.scopes, scopeId) && holdsScope(state, personId, scopeId) ? scopeId : null;
}

/** A message in the host's index, with its scope, when the person may see it. */
function seenMessage(state: Readonly<ProjectState>, personId: PersonId, id: string): { entry: RoomIndexEntry; scope: ScopeId } | null {
  const entry = own(roomExt(state).messages, id);
  if (!entry) return null;
  const scope = heldScope(state, personId, conversationScope(state, entry.c));
  return scope ? { entry, scope } : null;
}

function seenTask(state: Readonly<ProjectState>, personId: PersonId, id: string): RoomTaskEntry | null {
  const t = own(roomExt(state).tasks, id);
  return t && heldScope(state, personId, t.scope) ? t : null;
}

function seenDecision(state: Readonly<ProjectState>, personId: PersonId, id: string): RoomDecisionEntry | null {
  const d = own(roomExt(state).decisions, id);
  return d && heldScope(state, personId, d.scope) ? d : null;
}

/** Whether the sender is the message's author: the same person, and for an agent the same agent (its owner may change it too). */
function isAuthor(entry: RoomIndexEntry, actor: EventActor): boolean {
  if (entry.a !== actor.personId) return false;
  return !actor.agent || entry.g === agentKey(actor.agent);
}

/**
 * What a reference may name from a record in `scopeId`: something the sender sees, in the same scope or in the whole
 * project, so everyone who receives the record can see what it points at and nobody learns a hidden id from it.
 */
function refsProblem(state: Readonly<ProjectState>, personId: PersonId, refs: readonly EntityRef[], scopeId: ScopeId): Decision | null {
  for (const ref of refs) {
    let scope: ScopeId | null = null;
    if (ref.type === 'message') scope = seenMessage(state, personId, ref.id)?.scope ?? null;
    else if (ref.type === 'task') scope = seenTask(state, personId, ref.id)?.scope ?? null;
    else if (ref.type === 'decision') scope = seenDecision(state, personId, ref.id)?.scope ?? null;
    else scope = heldScope(state, personId, own(state.resources, ref.id)?.scopeId ?? null);
    if (!scope) return reject('unknown-resource', 'A reference names something you cannot see.');
    if (scope !== scopeId && scope !== PROJECT_SCOPE) return reject('not-allowed', 'A reference can name only things in the same scope or in the whole project, so everyone who sees this can see what it names.');
  }
  return null;
}

/** People mentioned must be members; agents mentioned must be offered by their owner's device now. */
function mentionsProblem(state: Readonly<ProjectState>, people: readonly PersonId[], agents: readonly AgentRef[]): Decision | null {
  for (const p of people) if (!activeMember(state, p)) return reject('unknown-member', 'A person mentioned is not a member of this project.');
  for (const a of agents) {
    const offer = own(state.agents, agentKey(a));
    if (!offer || offer.withdrawn || offer.ref.personId !== a.personId) return reject('unknown-agent', 'An agent mentioned is not offered to this project by its owner.');
  }
  return null;
}

/** A task's owner must be able to see the task: a member holding its scope, or an offered agent whose owner holds it. */
function ownerProblem(state: Readonly<ProjectState>, owner: TaskOwner | null, scopeId: ScopeId): Decision | null {
  if (!owner) return null;
  if (owner.kind === 'person') {
    if (!activeMember(state, owner.personId)) return reject('unknown-member', 'The task\'s owner is not a member of this project.');
    if (!holdsScope(state, owner.personId, scopeId)) return reject('not-allowed', 'That person cannot see this task, so they cannot own it.');
    return null;
  }
  const offer = own(state.agents, agentKey(owner.agent));
  if (!offer || offer.withdrawn || offer.ref.personId !== owner.agent.personId) return reject('unknown-agent', 'That agent is not offered to this project by its owner.');
  if (!holdsScope(state, owner.agent.personId, scopeId)) return reject('not-allowed', 'That agent\'s owner cannot see this task, so it cannot own it.');
  return null;
}

/** Dependencies must be tasks the sender sees, in the same scope or the whole project, and must not lead back to `self`. */
function depsProblem(state: Readonly<ProjectState>, personId: PersonId, deps: readonly string[], scopeId: ScopeId, self: string | null): Decision | null {
  const tasks = roomExt(state).tasks;
  for (const id of deps) {
    if (id === self) return reject('not-allowed', 'A task cannot depend on itself.');
    const t = seenTask(state, personId, id);
    if (!t) return reject('unknown-resource', 'A dependency names a task you cannot see.');
    if (t.scope !== scopeId && t.scope !== PROJECT_SCOPE) return reject('not-allowed', 'A task can depend only on tasks in its own scope or in the whole project.');
  }
  if (self === null) return null;
  // a cycle would leave every task in it waiting on the others; the walk is bounded by the number of tasks
  const seen = new Set<string>(), stack = [...deps];
  while (stack.length) {
    const id = stack.pop()!;
    if (id === self) return reject('not-allowed', 'These dependencies would make the tasks wait on each other in a circle.');
    if (seen.has(id)) continue;
    seen.add(id);
    for (const next of own(tasks, id)?.deps ?? []) stack.push(next);
  }
  return null;
}

/** Whether the person may accept and supersede decisions under the room's settings (and holds the decision's scope). */
function mayDecide(state: Readonly<ProjectState>, personId: PersonId): boolean {
  const role = activeMember(state, personId)?.role;
  return role === 'owner' || (role === 'maintainer' && roomExt(state).settings.decisionsBy === 'maintainers');
}

const needsRevision = (command: Command): boolean => command.target.expectedRevision === undefined;

/** Bounds the message index: the oldest entries go, with their revisions, so the state and the revision map stay bounded. */
function pruneIndex(state: ProjectState, ext: RoomExt): void {
  if (ext.indexed <= ROOM_LIMITS.messagesIndexed + 64) return;
  let drop = ext.indexed - ROOM_LIMITS.messagesIndexed;
  for (const id of Object.keys(ext.messages)) {
    if (drop-- <= 0) break;
    delete ext.messages[id];
    delete state.revisions[targetKey({ type: 'message', id })];
    ext.indexed -= 1;
  }
}

/** A deleted message's post and edits reach nobody with their content again: only that the message was there. */
function redactDeleted(event: LogEvent, state: Readonly<ProjectState>, id: string): LogEvent {
  if (own(roomExt(state).messages, id)?.d !== 1) return event;
  const p = event.payload as Record<string, unknown>;
  const payload: Record<string, unknown> = { ...p, body: '', refs: [], deleted: true };
  if ('mentions' in p) payload.mentions = { people: [], agents: [] };
  if ('people' in p) payload.people = [];
  return { ...event, payload };
}

// ---------------------------------------------------------------- the room's settings

const roomSettingsSet = defineCommand({
  type: 'room.settings.set', payload: roomSettingsPayload, personOnly: true,
  target: () => ({ type: 'room-settings', id: 'project' }),
  decide({ state, payload, actor }) {
    if (!memberCapabilities(state, actor.personId).has('ownership.manage')) return reject('not-allowed', 'Only an owner changes the room\'s settings.');
    const current = roomExt(state).settings;
    const changes = Object.fromEntries(Object.entries(payload).filter(([k, v]) => v !== undefined && current[k as keyof RoomSettings] !== v));
    if (Object.keys(changes).length === 0) return reject('no-change', 'The room is already set that way.');
    return accept(changes);
  },
  reduce(state, event) {
    Object.assign(mutable(state).settings, event.payload as Partial<RoomSettings>);
  },
});

// ---------------------------------------------------------------- conversations and messages

const conversationCreate = defineCommand({
  type: 'room.conversation.create', payload: conversationCreatePayload,
  target: (p) => ({ type: 'conversation', id: p.conversationId }),
  access: (p, state, actor) => (heldScope(state, actor.personId, p.scopeId) ? { capability: 'discuss', scopeId: p.scopeId } : null),
  decide({ state, payload, actor }) {
    if (!heldScope(state, actor.personId, payload.scopeId)) return reject('unknown-scope', 'There is no such scope you hold.');
    const ext = roomExt(state);
    // the id is opaque and random (its schema says so), so a taken one was never a guess
    if (own(ext.conversations, payload.conversationId)) return reject('exists', TAKEN_DETAIL);
    if (Object.keys(ext.conversations).length >= ROOM_LIMITS.conversations) return reject('limit', `A project has at most ${ROOM_LIMITS.conversations} conversations.`);
    // in its own scope: only those who hold it learn the conversation exists and what it is called
    return accept(payload, { scopeId: payload.scopeId });
  },
  reduce(state, event) {
    const p = event.payload as { conversationId: string; scopeId: ScopeId };
    mutable(state).conversations[p.conversationId] = { scope: p.scopeId, s: event.seq };
  },
});

const messagePost = defineCommand({
  type: 'room.message.post', payload: messagePostPayload,
  target: (_p, command, actor) => ({ type: 'message', id: madeId(command, actor) }),
  access: (p, state, actor): AccessNeed | null => {
    const scope = heldScope(state, actor.personId, conversationScope(state, p.conversationId));
    return scope ? { capability: 'discuss', scopeId: scope } : null;
  },
  decide({ state, payload, actor, command }) {
    const scope = heldScope(state, actor.personId, conversationScope(state, payload.conversationId));
    if (!scope) return reject('unknown-resource', NO_CONVERSATION);
    const ext = roomExt(state);
    // beyond the replay horizon a re-signed command is a new command: its record id is taken, so it is refused
    if (own(ext.messages, madeId(command, actor))) return reject('exists', TAKEN_DETAIL);
    if (payload.parentId !== null) {
      const parent = own(ext.messages, payload.parentId);
      if (!parent || parent.c !== payload.conversationId) return reject('unknown-resource', NO_MESSAGE);
      if (parent.r === 1) return reject('not-allowed', 'A reply answers the first message of its thread, not another reply.');
    }
    const refused = mentionsProblem(state, payload.mentions.people, payload.mentions.agents) ?? refsProblem(state, actor.personId, payload.refs, scope);
    if (refused) return refused;
    return accept(payload, { scopeId: scope });
  },
  reduce(state, event) {
    const p = event.payload as { conversationId: string; parentId: string | null };
    const ext = mutable(state);
    ext.messages[event.target.id] = { a: event.actor.personId, g: event.actor.agent ? agentKey(event.actor.agent) : null, c: p.conversationId, r: p.parentId ? 1 : 0, d: 0, s: event.seq };
    ext.indexed += 1;
    pruneIndex(state, ext);
  },
  project: (event, _view, state) => redactDeleted(event, state, event.target.id),
});

const messageEdit = defineCommand({
  type: 'room.message.edit', payload: messageEditPayload,
  target: (p) => ({ type: 'message', id: p.messageId }),
  access: (p, state, actor) => { const m = seenMessage(state, actor.personId, p.messageId); return m ? { capability: 'discuss', scopeId: m.scope } : null; },
  decide({ state, payload, actor }) {
    const m = seenMessage(state, actor.personId, payload.messageId);
    if (!m || m.entry.d === 1) return reject('unknown-resource', NO_MESSAGE);
    if (!isAuthor(m.entry, actor)) return reject('not-allowed', 'You can edit only your own messages.');
    const refused = mentionsProblem(state, payload.people, []) ?? refsProblem(state, actor.personId, payload.refs, m.scope);
    if (refused) return refused;
    // the edit is a new event in the same scope; the post and every earlier edit stay as they were in the log
    return accept({ ...payload, conversationId: m.entry.c }, { scopeId: m.scope });
  },
  reduce() { /* the index does not change: the author, conversation and thread stay */ },
  project: (event, _view, state) => redactDeleted(event, state, (event.payload as { messageId: string }).messageId),
});

const messageDelete = defineCommand({
  type: 'room.message.delete', payload: messageDeletePayload,
  target: (p) => ({ type: 'message', id: p.messageId }),
  access: (p, state, actor) => { const m = seenMessage(state, actor.personId, p.messageId); return m ? { capability: 'discuss', scopeId: m.scope } : null; },
  decide({ state, payload, actor }) {
    const m = seenMessage(state, actor.personId, payload.messageId);
    if (!m) return reject('unknown-resource', NO_MESSAGE);
    if (!isAuthor(m.entry, actor)) return reject('not-allowed', 'You can delete only your own messages.');
    if (m.entry.d === 1) return reject('no-change', 'This message is already deleted.');
    return accept({ messageId: payload.messageId, conversationId: m.entry.c }, { scopeId: m.scope });
  },
  reduce(state, event) {
    const e = own(mutable(state).messages, (event.payload as { messageId: string }).messageId);
    if (e) e.d = 1;
  },
});

const messageReact = defineCommand({
  type: 'room.message.react', payload: messageReactPayload,
  target: (p) => ({ type: 'message', id: p.messageId }),
  access: (p, state, actor) => { const m = seenMessage(state, actor.personId, p.messageId); return m ? { capability: 'discuss', scopeId: m.scope } : null; },
  decide({ state, payload, actor }) {
    const m = seenMessage(state, actor.personId, payload.messageId);
    if (!m || m.entry.d === 1) return reject('unknown-resource', NO_MESSAGE);
    return accept({ ...payload, conversationId: m.entry.c }, { scopeId: m.scope });
  },
  reduce() { /* reactions are each device's to count from the events */ },
});

const readMark = defineCommand({
  type: 'room.read.mark', payload: readMarkPayload,
  // one target per conversation: an event's revision counts the markers before it on its target, so a target shared by
  // several conversations (one per person, say) would tell holders of one how many markers were set in another they
  // cannot see. The revision map grows with the conversations, which are bounded
  target: (p) => ({ type: 'read', id: p.conversationId }),
  access: (p, state, actor) => { const scope = heldScope(state, actor.personId, conversationScope(state, p.conversationId)); return scope ? { capability: 'read', scopeId: scope } : null; },
  decide({ state, payload, actor }) {
    const scope = heldScope(state, actor.personId, conversationScope(state, payload.conversationId));
    if (!scope) return reject('unknown-resource', NO_CONVERSATION);
    // with read receipts off, nothing of what anyone read is recorded in the log at all
    if (!roomExt(state).settings.readReceipts) return reject('not-allowed', 'Read receipts are off in this project, so nothing about reading is recorded.');
    const m = own(roomExt(state).messages, payload.messageId);
    if (!m || m.c !== payload.conversationId) return reject('unknown-resource', NO_MESSAGE);
    return accept(payload, { scopeId: scope });
  },
  reduce() { /* each device keeps who read how far */ },
});

// ---------------------------------------------------------------- tasks

const taskAccess = (capability: 'tasks.manage' | 'tasks.status') => <P extends { taskId: string }>(p: P, state: Readonly<ProjectState>, actor: EventActor): AccessNeed | null => {
  const t = seenTask(state, actor.personId, p.taskId);
  return t ? { capability, scopeId: t.scope } : null;
};

const taskCreate = defineCommand({
  type: 'room.task.create', payload: taskCreatePayload,
  target: (_p, command, actor) => ({ type: 'task', id: madeId(command, actor) }),
  access: (p, state, actor) => (heldScope(state, actor.personId, p.scopeId) ? { capability: 'tasks.manage', scopeId: p.scopeId } : null),
  decide({ state, payload, actor, command }) {
    if (!heldScope(state, actor.personId, payload.scopeId)) return reject('unknown-scope', 'There is no such scope you hold.');
    const ext = roomExt(state);
    if (own(ext.tasks, madeId(command, actor))) return reject('exists', TAKEN_DETAIL);
    if (Object.keys(ext.tasks).length >= ROOM_LIMITS.tasks) return reject('limit', `A project holds at most ${ROOM_LIMITS.tasks} shared tasks.`);
    const refused = ownerProblem(state, payload.owner, payload.scopeId) ?? depsProblem(state, actor.personId, payload.dependsOn, payload.scopeId, null) ?? refsProblem(state, actor.personId, payload.links, payload.scopeId);
    if (refused) return refused;
    return accept(payload, { scopeId: payload.scopeId });
  },
  reduce(state, event) {
    const p = event.payload as { scopeId: ScopeId; status: TaskStatus; owner: TaskOwner | null; dependsOn: string[] };
    mutable(state).tasks[event.target.id] = { scope: p.scopeId, status: p.status, owner: p.owner, deps: [...p.dependsOn], s: event.seq };
  },
});

const taskUpdate = defineCommand({
  type: 'room.task.update', payload: taskUpdatePayload,
  target: (p) => ({ type: 'task', id: p.taskId }),
  access: taskAccess('tasks.manage'),
  decide({ state, payload, actor, command }) {
    const t = seenTask(state, actor.personId, payload.taskId);
    if (!t) return reject('unknown-resource', NO_TASK);
    if (needsRevision(command)) return reject('invalid-payload', NEEDS_REVISION);
    const s = payload.set;
    const refused = (s.dependsOn ? depsProblem(state, actor.personId, s.dependsOn, t.scope, payload.taskId) : null) ?? (s.links ? refsProblem(state, actor.personId, s.links, t.scope) : null);
    if (refused) return refused;
    return accept(payload, { scopeId: t.scope });
  },
  reduce(state, event) {
    const p = event.payload as { taskId: string; set: { status?: TaskStatus; dependsOn?: string[] } };
    const t = own(mutable(state).tasks, p.taskId);
    if (!t) return;
    if (p.set.status) t.status = p.set.status;
    if (p.set.dependsOn) t.deps = [...p.set.dependsOn];
  },
});

const taskReview = defineCommand({
  type: 'room.task.review', payload: taskReviewPayload,
  target: (p) => ({ type: 'task', id: p.taskId }),
  access: taskAccess('tasks.status'),
  decide({ state, payload, actor, command }) {
    const t = seenTask(state, actor.personId, payload.taskId);
    if (!t) return reject('unknown-resource', NO_TASK);
    if (needsRevision(command)) return reject('invalid-payload', NEEDS_REVISION);
    return accept(payload, { scopeId: t.scope });
  },
  reduce() { /* the review status is each device's to show; nothing later is checked against it */ },
});

const taskAssign = defineCommand({
  type: 'room.task.assign', payload: taskAssignPayload,
  target: (p) => ({ type: 'task', id: p.taskId }),
  access: taskAccess('tasks.manage'),
  decide({ state, payload, actor, command }) {
    const t = seenTask(state, actor.personId, payload.taskId);
    if (!t) return reject('unknown-resource', NO_TASK);
    if (needsRevision(command)) return reject('invalid-payload', NEEDS_REVISION);
    return ownerProblem(state, payload.owner, t.scope) ?? accept(payload, { scopeId: t.scope });
  },
  reduce(state, event) {
    const p = event.payload as { taskId: string; owner: TaskOwner | null };
    const t = own(mutable(state).tasks, p.taskId);
    if (t) t.owner = p.owner;
  },
});

/**
 * Claiming: one command, checked against the task's record. A task has one execution owner at most, so of several
 * claims only the first the host takes holds it; every later one finds an owner (or, sent against the same revision,
 * a stale revision) and is refused.
 */
const taskClaim = defineCommand({
  type: 'room.task.claim', payload: taskClaimPayload,
  target: (p) => ({ type: 'task', id: p.taskId }),
  access: taskAccess('tasks.manage'),
  decide({ state, payload, actor, command }) {
    const t = seenTask(state, actor.personId, payload.taskId);
    if (!t) return reject('unknown-resource', NO_TASK);
    if (needsRevision(command)) return reject('invalid-payload', NEEDS_REVISION);
    if (t.owner) return reject('not-allowed', 'This task already has an owner; it can be claimed once it is released.');
    if (t.status === 'done' || t.status === 'cancelled') return reject('not-allowed', 'A finished or cancelled task is not claimed.');
    let owner: TaskOwner;
    if (payload.agent) {
      // for one's own agent only; an agent claims only for itself
      if (payload.agent.personId !== actor.personId || (actor.agent && agentKey(actor.agent) !== agentKey(payload.agent))) return reject('not-allowed', 'A claim is for yourself or one of your own agents.');
      owner = { kind: 'agent', agent: payload.agent };
    } else {
      owner = actor.agent ? { kind: 'agent', agent: actor.agent } : { kind: 'person', personId: actor.personId };
    }
    return ownerProblem(state, owner, t.scope) ?? accept({ taskId: payload.taskId, owner }, { scopeId: t.scope });
  },
  reduce(state, event) {
    const p = event.payload as { taskId: string; owner: TaskOwner };
    const t = own(mutable(state).tasks, p.taskId);
    if (t) t.owner = p.owner;
  },
});

const taskRelease = defineCommand({
  type: 'room.task.release', payload: taskReleasePayload,
  target: (p) => ({ type: 'task', id: p.taskId }),
  access: taskAccess('tasks.manage'),
  decide({ state, payload, actor, command }) {
    const t = seenTask(state, actor.personId, payload.taskId);
    if (!t) return reject('unknown-resource', NO_TASK);
    if (needsRevision(command)) return reject('invalid-payload', NEEDS_REVISION);
    const o = t.owner;
    const mine = !!o && (o.kind === 'person' ? o.personId === actor.personId && !actor.agent : o.agent.personId === actor.personId && (!actor.agent || agentKey(actor.agent) === agentKey(o.agent)));
    if (!mine) return reject('not-allowed', 'Only the task\'s owner releases it; someone who manages tasks can assign it instead.');
    return accept({ taskId: payload.taskId, previous: o }, { scopeId: t.scope });
  },
  reduce(state, event) {
    const t = own(mutable(state).tasks, (event.payload as { taskId: string }).taskId);
    if (t) t.owner = null;
  },
});

// ---------------------------------------------------------------- decisions

const decisionPropose = defineCommand({
  type: 'room.decision.propose', payload: decisionProposePayload,
  target: (_p, command, actor) => ({ type: 'decision', id: madeId(command, actor) }),
  access: (p, state, actor) => (heldScope(state, actor.personId, p.scopeId) ? { capability: 'discuss', scopeId: p.scopeId } : null),
  decide({ state, payload, actor, command }) {
    if (!heldScope(state, actor.personId, payload.scopeId)) return reject('unknown-scope', 'There is no such scope you hold.');
    const ext = roomExt(state);
    if (own(ext.decisions, madeId(command, actor))) return reject('exists', TAKEN_DETAIL);
    if (Object.keys(ext.decisions).length >= ROOM_LIMITS.decisions) return reject('limit', `A project holds at most ${ROOM_LIMITS.decisions} decisions.`);
    return refsProblem(state, actor.personId, payload.links, payload.scopeId) ?? accept(payload, { scopeId: payload.scopeId });
  },
  reduce(state, event) {
    mutable(state).decisions[event.target.id] = { scope: (event.payload as { scopeId: ScopeId }).scopeId, status: 'proposed', by: null, s: event.seq };
  },
});

const decisionAccept = defineCommand({
  type: 'room.decision.accept', payload: decisionAcceptPayload, personOnly: true,
  target: (p) => ({ type: 'decision', id: p.decisionId }),
  access: (p, state, actor) => { const d = seenDecision(state, actor.personId, p.decisionId); return d ? { capability: 'read', scopeId: d.scope } : null; },
  decide({ state, payload, actor }) {
    const d = seenDecision(state, actor.personId, payload.decisionId);
    if (!d) return reject('unknown-resource', NO_DECISION);
    if (!mayDecide(state, actor.personId)) return reject('not-allowed', roomExt(state).settings.decisionsBy === 'owners' ? 'In this project only an owner accepts decisions.' : 'Only an owner or a maintainer accepts decisions.');
    if (d.status !== 'proposed') return reject('no-change', d.status === 'accepted' ? 'This decision is already accepted.' : 'This decision was superseded.');
    // who accepted it is the event's actor, kept with the record
    return accept(payload, { scopeId: d.scope });
  },
  reduce(state, event) {
    const d = own(mutable(state).decisions, (event.payload as { decisionId: string }).decisionId);
    if (d) d.status = 'accepted';
  },
});

const decisionSupersede = defineCommand({
  type: 'room.decision.supersede', payload: decisionSupersedePayload, personOnly: true,
  target: (p) => ({ type: 'decision', id: p.decisionId }),
  access: (p, state, actor) => { const d = seenDecision(state, actor.personId, p.decisionId); return d ? { capability: 'read', scopeId: d.scope } : null; },
  decide({ state, payload, actor }) {
    const old = seenDecision(state, actor.personId, payload.decisionId);
    if (!old) return reject('unknown-resource', NO_DECISION);
    if (!mayDecide(state, actor.personId)) return reject('not-allowed', roomExt(state).settings.decisionsBy === 'owners' ? 'In this project only an owner supersedes decisions.' : 'Only an owner or a maintainer supersedes decisions.');
    if (old.status !== 'accepted') return reject('not-allowed', 'Only an accepted decision is superseded.');
    const by = seenDecision(state, actor.personId, payload.by);
    if (!by || payload.by === payload.decisionId) return reject('unknown-resource', NO_DECISION);
    if (by.status !== 'accepted') return reject('not-allowed', 'Accept the decision that replaces it first.');
    // the event lives in the old decision's scope and names the new one: everyone who sees it must be able to see that too
    if (by.scope !== old.scope && by.scope !== PROJECT_SCOPE) return reject('not-allowed', 'A decision is superseded by one in its own scope or in the whole project.');
    return accept(payload, { scopeId: old.scope });
  },
  reduce(state, event) {
    const p = event.payload as { decisionId: string; by: string };
    const d = own(mutable(state).decisions, p.decisionId);
    if (d) { d.status = 'superseded'; d.by = p.by; }
  },
});

export const ROOM_COMMANDS: readonly CommandSpec[] = [
  roomSettingsSet, conversationCreate, messagePost, messageEdit, messageDelete, messageReact, readMark,
  taskCreate, taskUpdate, taskReview, taskAssign, taskClaim, taskRelease,
  decisionPropose, decisionAccept, decisionSupersede,
] as CommandSpec[];
