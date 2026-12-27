import { z } from 'zod/v3';
import { COLLAB_LIMITS } from '../../../shared/collab/limits.js';
import { personIdSchema, tokenSchema, type AgentRef, type PersonId, type ScopeId } from '../../../shared/collab/ids.js';
import type { LogEvent } from '../../../shared/collab/protocol.js';
import {
  DEFAULT_NOTIFY_PREFS, DEFAULT_ROOM_SETTINGS, MAIN_CONVERSATION, RECORD_ID_RE, ROOM_LIMITS, TASK_REVIEWS,
  conversationIdSchema, decisionProposePayload, emojiSchema, entityRefSchema, mentionsSchema, ownerSchema, recordIdSchema, roomSettingsSchema, taskCreatePayload, taskFieldsSchema,
  type DecisionStatus, type DeliveryState, type EntityRef, type Mentions, type RoomActor, type RoomChangeKind, type RoomConversationView, type RoomDecisionView,
  type RoomMessageView, type RoomNotifyPrefs, type RoomSettings, type RoomTaskView, type RoomUnreadView, type TaskOwner, type TaskPriority, type TaskReview, type TaskStatus,
} from '../../../shared/collab/room.js';
import { ROOM_ROW_KINDS, type RoomRow, type RoomRows } from '../store/room-rows.js';

/**
 * One project's shared room as this device holds it (package 3B): the read side of the room's command types. It applies
 * events that were already projected for this device's person (on the host by the core's `projectEvents`, on a replica
 * by its host before they were sent) to the device's own rows (store/room-rows.ts), and answers the page's reads from
 * them, a page at a time. Nothing here decides who may see what: it holds only what it was given, and drops a scope's
 * rows the moment its person no longer holds that scope.
 *
 * Applying is idempotent: a record is keyed by the command that made it, so the same event applied twice (a duplicate
 * delivery, a replay after a reconnect, a rebuild) changes nothing the second time, and an edit, a reaction or a
 * deletion for a record this device does not hold is ignored.
 */

/** What applying one event asks of the engine service: a change to say, a notice for this person, or the agent seam. */
export type ModelOutput =
  | { kind: 'change'; change: RoomChangeKind; id: string | null; conversationId: string | null }
  | { kind: 'notice'; notice: 'mention' | 'assigned'; id: string; conversationId: string | null; revision: number }
  | { kind: 'agents'; messageId: string; conversationId: string; scopeId: ScopeId; agents: AgentRef[] };

interface MessageBody {
  author: RoomActor;
  body: string;
  mentions: Mentions;
  refs: EntityRef[];
  /** emoji to the people who reacted with it */
  reactions: Record<string, PersonId[]>;
  edited: number;
  versions: Array<{ body: string; at: number }>;
}
type TaskBody = Omit<RoomTaskView, 'taskId' | 'scopeId'>;
type DecisionBody = Omit<RoomDecisionView, 'decisionId' | 'scopeId'>;
interface ConversationBody { title: string; createdBy: RoomActor; at: number }

/** A pending command of this device, as the binding's outbox shows it (a replica's `OutboxEntry`, read only). */
export interface PendingPost {
  key: string;
  durability: string;
  createdAt: number;
  payload: unknown;
  reason: { code: string; detail: string } | null;
}

/**
 * What applying reads of an event: the host's own log event, or the same event as a replica received it (without the
 * log's sequence and chain, which never cross the wire).
 */
export type RoomEvent = Pick<LogEvent, 'type' | 'target' | 'actor' | 'scopeId' | 'issuedAt' | 'revision'> & { payload?: unknown };

const actorOf = (e: RoomEvent): RoomActor => ({ personId: e.actor.personId, deviceId: e.actor.deviceId, agent: e.actor.agent ?? null });
const json = <T>(text: string): T => JSON.parse(text) as T;
const ownerIs = (o: TaskOwner | null, personId: PersonId): boolean => !!o && o.kind === 'person' && o.personId === personId;

/**
 * The shape of each room event's payload as this device accepts it. A replica trusts its host for what the log says,
 * never for its own resources (2C.md, "What a replica trusts its host for"): an event that does not fit is not applied,
 * so a malformed or oversized payload can neither throw in the middle of a batch nor grow a row past its bounds. Fields a
 * newer host adds are ignored. A deleted message's post and edits arrive redacted (`deleted`, empty content).
 */
const text = (max: number) => z.string().max(max);
const refs = z.array(entityRefSchema).max(ROOM_LIMITS.refs);
const PAYLOADS: Record<string, z.ZodTypeAny> = {
  'room.settings.set': roomSettingsSchema.partial(),
  'room.conversation.create': z.object({ conversationId: conversationIdSchema, scopeId: tokenSchema, title: text(COLLAB_LIMITS.label) }).passthrough(),
  'room.message.post': z.object({ conversationId: conversationIdSchema, parentId: recordIdSchema.nullable(), body: text(ROOM_LIMITS.bodyChars), mentions: mentionsSchema, refs, deleted: z.literal(true).optional() }).passthrough(),
  'room.message.edit': z.object({ messageId: recordIdSchema, body: text(ROOM_LIMITS.bodyChars), people: z.array(personIdSchema).max(ROOM_LIMITS.mentionedPeople), refs, deleted: z.literal(true).optional() }).passthrough(),
  'room.message.delete': z.object({ messageId: recordIdSchema }).passthrough(),
  'room.message.react': z.object({ messageId: recordIdSchema, emoji: emojiSchema, on: z.boolean() }).passthrough(),
  'room.read.mark': z.object({ conversationId: conversationIdSchema, messageId: recordIdSchema }).passthrough(),
  'room.task.create': taskCreatePayload.passthrough(),
  'room.task.update': z.object({ taskId: recordIdSchema, set: taskFieldsSchema }).passthrough(),
  'room.task.review': z.object({ taskId: recordIdSchema, review: z.enum(TASK_REVIEWS) }).passthrough(),
  'room.task.assign': z.object({ taskId: recordIdSchema, owner: ownerSchema.nullable() }).passthrough(),
  'room.task.claim': z.object({ taskId: recordIdSchema, owner: ownerSchema }).passthrough(),
  'room.task.release': z.object({ taskId: recordIdSchema }).passthrough(),
  'room.decision.propose': decisionProposePayload.passthrough(),
  'room.decision.accept': z.object({ decisionId: recordIdSchema }).passthrough(),
  'room.decision.supersede': z.object({ decisionId: recordIdSchema, by: recordIdSchema }).passthrough(),
};
/** Events that make a record name it by their target, which must then be a record id. */
const MAKES = new Set(['room.message.post', 'room.task.create', 'room.decision.propose']);

export class RoomModel {
  readonly rows: RoomRows;
  readonly personId: PersonId;
  private settingsCache: RoomSettings | null = null;

  constructor(rows: RoomRows, personId: PersonId) {
    this.rows = rows;
    this.personId = personId;
  }

  // ---------------------------------------------------------------- small state

  private nextPos(): number {
    const pos = Number(this.rows.state('pos') ?? '0') + 1;
    this.rows.setState('pos', String(pos));
    return pos;
  }

  settings(): RoomSettings {
    if (!this.settingsCache) {
      const raw = this.rows.state('settings');
      this.settingsCache = raw ? { ...DEFAULT_ROOM_SETTINGS, ...json<Partial<RoomSettings>>(raw) } : { ...DEFAULT_ROOM_SETTINGS };
    }
    return this.settingsCache;
  }

  prefs(): RoomNotifyPrefs {
    const raw = this.rows.state('prefs');
    return raw ? { ...DEFAULT_NOTIFY_PREFS, ...json<Partial<RoomNotifyPrefs>>(raw) } : { ...DEFAULT_NOTIFY_PREFS };
  }

  setPrefs(prefs: RoomNotifyPrefs): void {
    this.rows.setState('prefs', JSON.stringify(prefs));
  }

  /** This person's place in a conversation on this device (the position of the last message they read). */
  readPos(conv: string): number {
    return Number(this.rows.state(`read.${conv}`) ?? '0');
  }

  /** Moves this person's place forward (never back); true when it moved. */
  markRead(conv: string, pos: number): boolean {
    if (pos <= this.readPos(conv)) return false;
    this.rows.setState(`read.${conv}`, String(pos));
    return true;
  }

  /** Where each other member has read to in a conversation (read receipts on), by this device's positions. */
  private receipts(conv: string): Record<PersonId, number> {
    const raw = this.rows.state(`receipts.${conv}`);
    return raw ? json<Record<PersonId, number>>(raw) : {};
  }

  /** Whether some of this device's room history is missing (it joined later, or a fresh snapshot replaced its copy). */
  history(): 'complete' | 'partial' {
    return this.rows.state('gap') ? 'partial' : 'complete';
  }

  noteGap(at: number): void {
    if (!this.rows.state('gap')) this.rows.setState('gap', String(at));
  }

  /**
   * On a member's copy (package T2, the live trial): an event about a record this device never received (a reply to a
   * message, a change to a task or decision, a post into a conversation it does not know) proves that earlier room history
   * is missing here. A member who joined before anything was said is not told otherwise. The host reads its whole log and
   * never needs this.
   */
  detectGaps = false;

  private missing(out: ModelOutput[], at: number): void {
    if (!this.detectGaps || this.rows.state('gap')) return;
    this.noteGap(at);
    out.push({ kind: 'change', change: 'history', id: null, conversationId: null });
  }

  // ---------------------------------------------------------------- access

  /**
   * Keeps only rows in scopes this person holds now: a scope taken away takes its conversation, messages, tasks and
   * decisions off this device's pages, counts and mentions at once. Returns how many rows went.
   */
  reconcileScopes(held: ReadonlySet<ScopeId>): number {
    const key = [...held].sort().join(' ');
    if (this.rows.state('held') === key) return 0;
    const dropped = this.rows.deleteOutside([...held]);
    this.rows.setState('held', key);
    return dropped;
  }

  // ---------------------------------------------------------------- applying events

  /** Events that did not fit their shape and were not applied (a hostile or newer host); for diagnostics and tests. */
  skipped = 0;

  /** Applies one projected event of a room type; anything else, and anything that does not fit its shape, is ignored. */
  apply(e: RoomEvent): ModelOutput[] {
    const schema = PAYLOADS[e.type];
    if (!schema) return [];
    const parsed = schema.safeParse(e.payload);
    if (!parsed.success || (MAKES.has(e.type) && !RECORD_ID_RE.test(e.target.id))) { this.skipped++; return []; }
    const out: ModelOutput[] = [];
    const p = parsed.data as Record<string, any>;
    switch (e.type) {
      case 'room.settings.set': {
        const next = { ...this.settings(), ...(p as Partial<RoomSettings>) };
        this.rows.setState('settings', JSON.stringify(next));
        this.settingsCache = next;
        out.push({ kind: 'change', change: 'settings', id: null, conversationId: null });
        break;
      }
      case 'room.conversation.create': {
        const body: ConversationBody = { title: String(p.title ?? ''), createdBy: actorOf(e), at: e.issuedAt };
        if (this.rows.insertNew({ kind: 'conversation', id: String(p.conversationId), scope: e.scopeId, conv: null, parent: null, author: e.actor.personId, pos: this.nextPos(), at: e.issuedAt, deleted: false, mine: false, tag: null, body: JSON.stringify(body) })) {
          out.push({ kind: 'change', change: 'conversation', id: String(p.conversationId), conversationId: String(p.conversationId) });
        }
        break;
      }
      case 'room.message.post': {
        const id = e.target.id, conv = String(p.conversationId), deleted = p.deleted === true;
        if (this.rows.get('message', id)) break; // a record is made once, whatever arrives again
        if ((p.parentId && !this.rows.get('message', String(p.parentId))) || (conv !== MAIN_CONVERSATION && !this.rows.get('conversation', conv))) this.missing(out, e.issuedAt);
        const mentions: Mentions = { people: deleted ? [] : [...(p.mentions?.people ?? [])], agents: deleted ? [] : [...(p.mentions?.agents ?? [])] };
        const mine = !deleted && e.actor.personId !== this.personId && mentions.people.includes(this.personId);
        const body: MessageBody = { author: actorOf(e), body: deleted ? '' : String(p.body ?? ''), mentions, refs: deleted ? [] : [...(p.refs ?? [])], reactions: {}, edited: 0, versions: [] };
        const pos = this.nextPos();
        this.rows.insertNew({ kind: 'message', id, scope: e.scopeId, conv, parent: p.parentId ?? null, author: e.actor.personId, pos, at: e.issuedAt, deleted, mine, tag: null, body: JSON.stringify(body) });
        out.push({ kind: 'change', change: 'message', id, conversationId: conv });
        if (p.parentId) out.push({ kind: 'change', change: 'message', id: String(p.parentId), conversationId: conv });
        if (mine) out.push({ kind: 'notice', notice: 'mention', id, conversationId: conv, revision: e.revision });
        // the seam: agents of this device's person this message asks; only on the post (an edit never changes what was asked)
        const agents = mentions.agents.filter((a) => a.personId === this.personId);
        if (agents.length && !deleted) out.push({ kind: 'agents', messageId: id, conversationId: conv, scopeId: e.scopeId, agents });
        if (e.actor.personId !== this.personId) out.push({ kind: 'change', change: 'unread', id: null, conversationId: conv });
        break;
      }
      case 'room.message.edit': {
        const id = String(p.messageId), row = this.rows.get('message', id);
        if (!row) this.missing(out, e.issuedAt);
        if (!row || row.deleted) break;
        const body = json<MessageBody>(row.body);
        if (p.deleted === true) { this.deleteMessage(row); out.push({ kind: 'change', change: 'message', id, conversationId: row.conv }); break; }
        body.versions = [...body.versions, { body: body.body, at: row.at }].slice(-ROOM_LIMITS.versionsKept);
        body.body = String(p.body ?? '');
        body.mentions = { people: [...(p.people ?? [])], agents: body.mentions.agents };
        body.refs = [...(p.refs ?? [])];
        body.edited += 1;
        const mine = row.author !== this.personId && body.mentions.people.includes(this.personId);
        this.rows.update('message', id, { body: JSON.stringify(body), mine });
        out.push({ kind: 'change', change: 'message', id, conversationId: row.conv });
        break;
      }
      case 'room.message.delete': {
        const row = this.rows.get('message', String(p.messageId));
        if (!row) this.missing(out, e.issuedAt);
        if (!row || row.deleted) break;
        this.deleteMessage(row);
        out.push({ kind: 'change', change: 'message', id: row.id, conversationId: row.conv });
        if (row.parent) out.push({ kind: 'change', change: 'message', id: row.parent, conversationId: row.conv });
        out.push({ kind: 'change', change: 'unread', id: null, conversationId: row.conv });
        break;
      }
      case 'room.message.react': {
        const row = this.rows.get('message', String(p.messageId));
        if (!row) this.missing(out, e.issuedAt);
        if (!row || row.deleted) break;
        const body = json<MessageBody>(row.body), emoji = String(p.emoji ?? '');
        const people = new Set(body.reactions[emoji] ?? []);
        if (p.on) {
          if (!body.reactions[emoji] && Object.keys(body.reactions).length >= ROOM_LIMITS.reactionsPerMessage) break;
          people.add(e.actor.personId);
        } else people.delete(e.actor.personId);
        if (people.size) body.reactions[emoji] = [...people].sort(); else delete body.reactions[emoji];
        this.rows.update('message', row.id, { body: JSON.stringify(body) });
        out.push({ kind: 'change', change: 'message', id: row.id, conversationId: row.conv });
        break;
      }
      case 'room.read.mark': {
        const conv = String(p.conversationId), row = this.rows.get('message', String(p.messageId));
        if (!row) { this.missing(out, e.issuedAt); break; }
        if (e.actor.personId === this.personId) {
          // this person's own marker from any of their devices moves their place here too
          if (this.markRead(conv, row.pos)) out.push({ kind: 'change', change: 'unread', id: null, conversationId: conv });
        } else {
          const r = this.receipts(conv);
          if ((r[e.actor.personId] ?? 0) < row.pos) {
            r[e.actor.personId] = row.pos;
            this.rows.setState(`receipts.${conv}`, JSON.stringify(r));
            out.push({ kind: 'change', change: 'message', id: null, conversationId: conv });
          }
        }
        break;
      }
      case 'room.task.create': {
        const id = e.target.id;
        if (this.rows.get('task', id)) break;
        const body: TaskBody = {
          title: String(p.title ?? ''), body: String(p.body ?? ''), status: p.status as TaskStatus, priority: p.priority as TaskPriority, review: 'none',
          owner: (p.owner ?? null) as TaskOwner | null, dependsOn: [...(p.dependsOn ?? [])], criteria: [...(p.criteria ?? [])], links: [...(p.links ?? [])],
          createdBy: actorOf(e), at: e.issuedAt, updatedAt: e.issuedAt, revision: e.revision,
        };
        this.rows.insertNew({ kind: 'task', id, scope: e.scopeId, conv: null, parent: null, author: e.actor.personId, pos: this.nextPos(), at: e.issuedAt, deleted: false, mine: false, tag: body.status, body: JSON.stringify(body) });
        out.push({ kind: 'change', change: 'task', id, conversationId: null });
        if (ownerIs(body.owner, this.personId) && e.actor.personId !== this.personId) out.push({ kind: 'notice', notice: 'assigned', id, conversationId: null, revision: e.revision });
        break;
      }
      case 'room.task.update': case 'room.task.review': case 'room.task.assign': case 'room.task.claim': case 'room.task.release': {
        const id = String(p.taskId), row = this.rows.get('task', id);
        if (!row) { this.missing(out, e.issuedAt); break; }
        const body = json<TaskBody>(row.body);
        const before = body.owner;
        if (e.type === 'room.task.update') Object.assign(body, p.set ?? {});
        else if (e.type === 'room.task.review') body.review = p.review as TaskReview;
        else if (e.type === 'room.task.release') body.owner = null;
        else body.owner = (p.owner ?? null) as TaskOwner | null;
        body.revision = e.revision;
        body.updatedAt = e.issuedAt;
        this.rows.update('task', id, { body: JSON.stringify(body), tag: body.status });
        out.push({ kind: 'change', change: 'task', id, conversationId: null });
        if (e.type === 'room.task.assign' && ownerIs(body.owner, this.personId) && !ownerIs(before, this.personId) && e.actor.personId !== this.personId) {
          out.push({ kind: 'notice', notice: 'assigned', id, conversationId: null, revision: e.revision });
        }
        break;
      }
      case 'room.decision.propose': {
        const id = e.target.id;
        if (this.rows.get('decision', id)) break;
        const body: DecisionBody = { statement: String(p.statement ?? ''), links: [...(p.links ?? [])], status: 'proposed', proposedBy: actorOf(e), acceptedBy: null, acceptedAt: null, supersededBy: null, supersedes: [], at: e.issuedAt, revision: e.revision };
        this.rows.insertNew({ kind: 'decision', id, scope: e.scopeId, conv: null, parent: null, author: e.actor.personId, pos: this.nextPos(), at: e.issuedAt, deleted: false, mine: false, tag: 'proposed', body: JSON.stringify(body) });
        out.push({ kind: 'change', change: 'decision', id, conversationId: null });
        break;
      }
      case 'room.decision.accept': case 'room.decision.supersede': {
        const id = String(p.decisionId), row = this.rows.get('decision', id);
        if (!row) { this.missing(out, e.issuedAt); break; }
        const body = json<DecisionBody>(row.body);
        if (e.type === 'room.decision.accept') Object.assign(body, { status: 'accepted' as DecisionStatus, acceptedBy: e.actor.personId, acceptedAt: e.issuedAt });
        else Object.assign(body, { status: 'superseded' as DecisionStatus, supersededBy: String(p.by) });
        body.revision = e.revision;
        this.rows.update('decision', id, { body: JSON.stringify(body), tag: body.status });
        out.push({ kind: 'change', change: 'decision', id, conversationId: null });
        if (e.type === 'room.decision.supersede') {
          // the decision that replaces it lists what it superseded; the old one keeps its statement and acceptance
          const by = this.rows.get('decision', String(p.by));
          if (by) {
            const b = json<DecisionBody>(by.body);
            if (!b.supersedes.includes(id)) b.supersedes = [...b.supersedes, id].slice(-ROOM_LIMITS.decisions);
            this.rows.update('decision', by.id, { body: JSON.stringify(b) });
            out.push({ kind: 'change', change: 'decision', id: by.id, conversationId: null });
          }
        }
        break;
      }
      default:
        break;
    }
    return out;
  }

  /** The content goes; that the message was there, who wrote it and when, stays. */
  private deleteMessage(row: RoomRow): void {
    const body = json<MessageBody>(row.body);
    const gone: MessageBody = { author: body.author, body: '', mentions: { people: [], agents: [] }, refs: [], reactions: {}, edited: body.edited, versions: [] };
    this.rows.update('message', row.id, { body: JSON.stringify(gone), deleted: true, mine: false });
  }

  // ---------------------------------------------------------------- reading

  private delivery(row: RoomRow): DeliveryState | null {
    if (row.author !== this.personId || row.deleted) return null;
    if (this.settings().readReceipts) {
      const r = this.receipts(row.conv ?? '');
      if (Object.entries(r).some(([who, pos]) => who !== this.personId && pos >= row.pos)) return 'read';
    }
    return 'delivered';
  }

  messageView(row: RoomRow, thread?: { replies: number; lastAt: number | null }): RoomMessageView {
    const b = json<MessageBody>(row.body);
    return {
      messageId: row.id, conversationId: row.conv ?? MAIN_CONVERSATION, parentId: row.parent, author: b.author,
      body: row.deleted ? '' : b.body, mentions: row.deleted ? { people: [], agents: [] } : b.mentions, refs: row.deleted ? [] : b.refs,
      reactions: Object.entries(b.reactions).map(([emoji, people]) => ({ emoji, people, mine: people.includes(this.personId) })),
      at: row.at, edited: b.edited, deleted: row.deleted, replies: thread?.replies ?? 0, lastReplyAt: thread?.lastAt ?? null, mentionsMe: row.mine,
      delivery: this.delivery(row), reason: null,
    };
  }

  /** A pending post of this device, shown before it reaches the copy: queued, accepted, or a draft with its reason. */
  pendingView(p: PendingPost, local: RoomActor): RoomMessageView | null {
    const payload = p.payload as { conversationId?: string; parentId?: string | null; body?: string; mentions?: Mentions; refs?: EntityRef[] } | null;
    if (!payload || typeof payload.body !== 'string') return null;
    const delivery: DeliveryState = p.durability === 'rejected' ? 'draft' : p.durability === 'accepted' ? 'accepted' : 'queued';
    const reason = p.reason ? { code: (p.reason.code.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 48) || 'rejected'), detail: p.reason.detail.slice(0, 300) } : null;
    return {
      messageId: p.key.replace('/', ':'), conversationId: payload.conversationId ?? MAIN_CONVERSATION, parentId: payload.parentId ?? null, author: local,
      body: payload.body, mentions: payload.mentions ?? { people: [], agents: [] }, refs: payload.refs ?? [], reactions: [], at: p.createdAt,
      edited: 0, deleted: false, replies: 0, lastReplyAt: null, mentionsMe: false, delivery, reason: delivery === 'draft' ? reason : null,
    };
  }

  message(id: string): RoomRow | null {
    return this.rows.get('message', id);
  }

  versions(row: RoomRow): Array<{ body: string; at: number }> {
    return row.deleted ? [] : json<MessageBody>(row.body).versions;
  }

  /** A page of a conversation's messages that are not replies, newest first, with each thread's size, bounded in bytes. */
  rootsPage(conv: string, beforePos: number | null, limit: number): { messages: RoomMessageView[]; next: number | null } {
    const rows = this.rows.roots(conv, beforePos ?? Number.MAX_SAFE_INTEGER, limit + 1);
    const sizes = this.rows.threadSizes(rows.map((r) => r.id));
    return this.bounded(rows, limit, (r) => this.messageView(r, sizes.get(r.id)));
  }

  repliesPage(parent: string, afterPos: number, limit: number): { messages: RoomMessageView[]; next: number | null } {
    return this.bounded(this.rows.replies(parent, afterPos, limit + 1), limit, (r) => this.messageView(r));
  }

  mentionsPage(beforePos: number | null, limit: number): { messages: RoomMessageView[]; next: number | null } {
    return this.bounded(this.rows.mentions(beforePos ?? Number.MAX_SAFE_INTEGER, limit + 1), limit, (r) => this.messageView(r));
  }

  /**
   * At most `limit` items and at most `ROOM_LIMITS.pageBytes` once written out, so an answer always fits the IPC channel;
   * `next` is the position to continue from (newest-first pages continue below it, oldest-first above it).
   */
  private bounded<T>(rows: RoomRow[], limit: number, view: (r: RoomRow) => T): { messages: T[]; next: number | null } {
    const out: T[] = [];
    let bytes = 0, last: RoomRow | null = null;
    for (const r of rows.slice(0, limit)) {
      const v = view(r), size = JSON.stringify(v).length;
      if (out.length > 0 && bytes + size > ROOM_LIMITS.pageBytes) break;
      out.push(v);
      bytes += size;
      last = r;
    }
    const more = out.length < rows.length;
    return { messages: out, next: more && last ? last.pos : null };
  }

  conversations(scopes: ReadonlyArray<{ id: ScopeId; restricted: boolean }>, mainTitle: string): RoomConversationView[] {
    const restricted = new Map(scopes.map((s) => [s.id, s.restricted]));
    const sizes = this.rows.conversationSizes();
    const list: Array<{ id: string; scope: ScopeId; title: string }> = [{ id: MAIN_CONVERSATION, scope: 'project', title: mainTitle }];
    for (const r of this.rows.all('conversation', ROOM_LIMITS.conversations)) list.push({ id: r.id, scope: r.scope, title: json<ConversationBody>(r.body).title });
    return list.map((c) => {
      const u = this.rows.unread(c.id, this.readPos(c.id), this.personId), s = sizes.get(c.id);
      return { conversationId: c.id, scopeId: c.scope, title: c.title.slice(0, 120), restricted: restricted.get(c.scope) ?? false, unread: u.unread, mentions: u.mentions, messages: s?.messages ?? 0, lastAt: s?.lastAt ?? null };
    });
  }

  conversationScope(conv: string): ScopeId | null {
    if (conv === MAIN_CONVERSATION) return 'project';
    return this.rows.get('conversation', conv)?.scope ?? null;
  }

  unread(): RoomUnreadView {
    const convs = [MAIN_CONVERSATION, ...this.rows.all('conversation', ROOM_LIMITS.conversations).map((r) => r.id)];
    const conversations = convs.map((c) => ({ conversationId: c, ...this.rows.unread(c, this.readPos(c), this.personId) }));
    return { total: conversations.reduce((n, c) => n + c.unread, 0), mentions: conversations.reduce((n, c) => n + c.mentions, 0), conversations };
  }

  taskView(row: RoomRow): RoomTaskView {
    return { taskId: row.id, scopeId: row.scope, ...json<TaskBody>(row.body) };
  }

  task(id: string): RoomTaskView | null {
    const row = this.rows.get('task', id);
    return row ? this.taskView(row) : null;
  }

  tasksPage(afterPos: number, limit: number, status?: TaskStatus): { items: RoomTaskView[]; next: number | null } {
    const rows = this.rows.after('task', afterPos, limit + 1, status);
    const page = this.bounded(rows, limit, (r) => this.taskView(r));
    return { items: page.messages, next: page.next };
  }

  decisionView(row: RoomRow): RoomDecisionView {
    return { decisionId: row.id, scopeId: row.scope, ...json<DecisionBody>(row.body) };
  }

  decision(id: string): RoomDecisionView | null {
    const row = this.rows.get('decision', id);
    return row ? this.decisionView(row) : null;
  }

  decisionsPage(afterPos: number, limit: number): { items: RoomDecisionView[]; next: number | null } {
    const page = this.bounded(this.rows.after('decision', afterPos, limit + 1), limit, (r) => this.decisionView(r));
    return { items: page.messages, next: page.next };
  }

  /** For tests and diagnostics: how many rows of each kind this device holds. */
  counts(): Record<string, number> {
    return Object.fromEntries(ROOM_ROW_KINDS.map((k) => [k, this.rows.count(k)]));
  }
}
