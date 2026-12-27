import { createHash } from 'node:crypto';
import type { CollabBody, CollabResult } from '../../../shared/collab/ipc.js';
import type { ScopeId } from '../../../shared/collab/ids.js';
import type { DurabilityState } from '../../../shared/collab/protocol.js';
import {
  ROOM_COMMAND_TYPES, ROOM_LIMITS, isRoomType, recordIdOf,
  type CollabRoomCode, type RoomActor, type RoomMessageView, type RoomOp, type RoomPresenceView,
} from '../../../shared/collab/room.js';
import { EventQueue } from '../binding/events.js';
import { coreRegistry } from '../core/commands.js';
import { newOpaqueId } from '../core/envelope.js';
import { cryptoRandom } from '../core/identity.js';
import { own } from '../core/maps.js';
import { projectEvents, recipientView } from '../core/projection.js';
import type { EngineRegistrar, EngineService, OpCall } from '../engine/host.js';
import type { CopyItem } from '../session/replica.js';
import { readEventsOfTypes } from '../store/event-reads.js';
import type { ProjectStore } from '../store/project-store.js';
import { RoomRows } from '../store/room-rows.js';
import { RoomModel, type ModelOutput, type PendingPost } from './model.js';
import { roomPortOf, type RoomBindingPort, type RoomProject } from './port.js';

/**
 * The room's engine service (Shared projects package 3B; docs/collab/progress/3B.md). For every open project it keeps
 * this device's copy of the room (model.ts, on the project's own store), follows it as events arrive, and answers the
 * room ops over IPC: posting, editing, deleting, reacting, read markers, tasks, decisions and presence, and reading it all
 * back a page at a time. It holds nothing of its own beyond that copy, which it rebuilds and follows from what the
 * binding already holds: the host's log (projected for this device's person by the core) or a replica's copy (already
 * projected by its host). It never decides who may see what, and it never starts an agent.
 *
 * Changes go through the binding's own keyed submit (port.ts), so a room op's request key is one command, and a record's
 * id is the command that made it (its device and command id): a retry after a lost answer is the same message.
 *
 * Events to the service are ids only (`room-change`), a notice when this device's person is mentioned or given a task
 * (`room-notice`, only as their preferences on this device allow), and the seam for the next package
 * (`room-agent-mention`: a message that mentions agents of this device's person, its scope, and nothing more).
 */

export interface RoomServiceOptions {
  /** How often open projects are followed (200 ms). */
  tickMs?: number;
  eventFlushMs?: number;
  /** How long a task or decision change waits for its outcome on a replica, to answer with the record as it is (3 s). */
  waitMs?: number;
  now?: () => number;
  /** Tests: the binding's port, when the room service is not booted on the binding's engine host. */
  port?: () => RoomBindingPort | null;
  log?: (line: string) => void;
}

/** A refusal a room op answers with its code. */
class RoomRefusal extends Error {
  readonly code: CollabRoomCode;
  constructor(code: CollabRoomCode, message: string) { super(message); this.code = code; }
}

interface Held {
  projectId: string;
  store: ProjectStore;
  model: RoomModel;
  /**
   * The replica's copy items being read (the session makes a new array after a fold or a fresh snapshot and never changes
   * a replaced one), how many of them are read, and the cursor of the last read (persisted, for a restart).
   */
  items: readonly CopyItem[] | null;
  read: number;
  cursor: string | null;
  /** Shared read markers waiting for their turn (at most one per conversation every ROOM_LIMITS.readMarkerMs). */
  pendingReads: Map<string, string>;
  lastReadSent: Map<string, number>;
  /** Notices said in the current second, bounded so a long catch-up does not flood the person. */
  notices: { at: number; n: number };
}

const NOTICES_PER_SECOND = 8;
/** Room events applied per project per tick, so a long catch-up shares the event loop. */
const PER_TICK = 2000;
const PAGE = 500;
const FINAL: ReadonlySet<string> = new Set(['accepted', 'rejected', 'reconcile']);

const BINDING_TO_ROOM: Record<string, CollabRoomCode> = {
  'no-identity': 'no-identity', 'not-open': 'not-open', 'not-found': 'not-open', 'wrong-role': 'not-open', 'not-joined': 'not-joined', 'access-removed': 'access-removed',
  'invalid-command': 'invalid', limit: 'limit', 'read-only': 'read-only', 'key-reused': 'key-reused', 'in-doubt': 'in-doubt',
};

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const sleep = (ms: number) => new Promise<void>((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });
const pageCursor = (pos: number | null): string | null => (pos === null ? null : `p${pos}`);
const fromCursor = (c: string | undefined): number | null => (c ? Number(c.slice(1)) : null);

class RoomEngine {
  private readonly o: RoomServiceOptions;
  private readonly now: () => number;
  private readonly registry = coreRegistry();
  private registrar: EngineRegistrar | null = null;
  private events: EventQueue | null = null;
  private readonly held = new Map<string, Held>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopping = false;

  constructor(o: RoomServiceOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
  }

  // ---------------------------------------------------------------- engine service hooks

  register(engine: EngineRegistrar): void {
    this.registrar = engine;
    this.events = new EventQueue(engine, this.o.eventFlushMs ?? 50);
    const on = <O extends RoomOp>(op: O, fn: (body: CollabBody<O>, call: OpCall) => Promise<CollabResult<O>> | CollabResult<O>) => {
      engine.handle(op, async (body, call) => {
        try { return await fn(body, call); } catch (error) { return this.refusalOf(error) as CollabResult<O>; }
      });
    };
    on('room.post', (b, call) => this.post(b, call));
    on('room.edit', (b, call) => this.write(b.projectId, 'room.message.edit', { messageId: b.messageId, body: b.body, people: b.people, refs: b.refs }, call, b.requestKey));
    on('room.delete', (b, call) => this.write(b.projectId, 'room.message.delete', { messageId: b.messageId }, call, b.requestKey));
    on('room.react', (b, call) => this.write(b.projectId, 'room.message.react', { messageId: b.messageId, emoji: b.emoji, on: b.on }, call, b.requestKey));
    on('room.read', (b, call) => this.read(b, call));
    on('room.conversation.create', (b, call) => this.createConversation(b, call));
    on('room.settings.set', (b, call) => {
      const { projectId, requestKey, ...settings } = b;
      return this.write(projectId, 'room.settings.set', Object.fromEntries(Object.entries(settings).filter(([, v]) => v !== undefined)), call, requestKey);
    });
    on('room.task.create', (b, call) => this.createRecord(b.projectId, 'room.task.create', { scopeId: b.scopeId, title: b.title, body: b.body, status: b.status, priority: b.priority, owner: b.owner, dependsOn: b.dependsOn, criteria: b.criteria, links: b.links }, call, b.requestKey, 'taskId'));
    on('room.task.update', (b, call) => this.taskChange(b.projectId, b.taskId, 'room.task.update', { taskId: b.taskId, set: b.set }, b.expectedRevision, call, b.requestKey));
    on('room.task.review', (b, call) => this.taskChange(b.projectId, b.taskId, 'room.task.review', { taskId: b.taskId, review: b.review }, b.expectedRevision, call, b.requestKey));
    on('room.task.assign', (b, call) => this.taskChange(b.projectId, b.taskId, 'room.task.assign', { taskId: b.taskId, owner: b.owner }, b.expectedRevision, call, b.requestKey));
    on('room.task.claim', (b, call) => this.taskChange(b.projectId, b.taskId, 'room.task.claim', { taskId: b.taskId, agent: b.agent }, b.expectedRevision, call, b.requestKey));
    on('room.task.release', (b, call) => this.taskChange(b.projectId, b.taskId, 'room.task.release', { taskId: b.taskId }, b.expectedRevision, call, b.requestKey));
    on('room.decision.propose', (b, call) => this.createRecord(b.projectId, 'room.decision.propose', { scopeId: b.scopeId, statement: b.statement, links: b.links }, call, b.requestKey, 'decisionId'));
    on('room.decision.accept', (b, call) => this.decisionChange(b.projectId, b.decisionId, 'room.decision.accept', { decisionId: b.decisionId }, call, b.requestKey));
    on('room.decision.supersede', (b, call) => this.decisionChange(b.projectId, b.decisionId, 'room.decision.supersede', { decisionId: b.decisionId, by: b.by }, call, b.requestKey));
    on('room.presence.set', (b) => this.setPresence(b));
    on('room.prefs.set', (b) => { const { model } = this.open(b.projectId); model.setPrefs(b.prefs); return { ok: true as const, prefs: model.prefs() }; });

    on('room.conversations', (b) => this.conversations(b.projectId));
    on('room.messages', (b) => this.messages(b));
    on('room.thread', (b) => this.thread(b));
    on('room.message', (b) => {
      const { model } = this.open(b.projectId);
      const row = model.message(b.messageId);
      if (!row) throw new RoomRefusal('not-found', 'There is no such message on this device.');
      const size = model.rows.threadSizes([row.id]).get(row.id);
      return { ok: true as const, message: model.messageView(row, size), versions: model.versions(row) };
    });
    on('room.unread', (b) => ({ ok: true as const, unread: this.open(b.projectId).model.unread() }));
    on('room.mentions', (b) => {
      const page = this.open(b.projectId).model.mentionsPage(fromCursor(b.before), b.limit ?? 50);
      return { ok: true as const, messages: page.messages, next: pageCursor(page.next) };
    });
    on('room.tasks', (b) => {
      const page = this.open(b.projectId).model.tasksPage(fromCursor(b.after) ?? 0, b.limit ?? 50, b.status);
      return { ok: true as const, tasks: page.items, next: pageCursor(page.next) };
    });
    on('room.task', (b) => {
      const task = this.open(b.projectId).model.task(b.taskId);
      if (!task) throw new RoomRefusal('not-found', 'There is no such task on this device.');
      return { ok: true as const, task };
    });
    on('room.decisions', (b) => {
      const page = this.open(b.projectId).model.decisionsPage(fromCursor(b.after) ?? 0, b.limit ?? 50);
      return { ok: true as const, decisions: page.items, next: pageCursor(page.next) };
    });
    on('room.presence', (b) => this.presence(b.projectId));
    on('room.prefs', (b) => ({ ok: true as const, prefs: this.open(b.projectId).model.prefs() }));
  }

  start(): void {
    this.timer = setInterval(() => this.tick(), Math.max(20, this.o.tickMs ?? 200));
    this.timer.unref?.();
  }

  stop(): void {
    this.stopping = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    this.held.clear();
    this.events?.close();
  }

  // ---------------------------------------------------------------- helpers

  private port(): RoomBindingPort | null {
    return this.o.port?.() ?? (this.registrar ? roomPortOf(this.registrar) : null);
  }

  private refusalOf(error: unknown): { ok: false; code: CollabRoomCode; message: string } {
    if (error instanceof RoomRefusal) return { ok: false, code: error.code, message: cut(error.message, 500) };
    const code = (error as { code?: string })?.code;
    if (code === 'read-only') return { ok: false, code: 'read-only', message: 'This project is only read on this device.' };
    // never the error's own text: it may hold anything
    this.say(`A room op failed (${(error as Error)?.name ?? 'Error'}${code ? `, ${String(code).slice(0, 40)}` : ''}).`);
    return { ok: false, code: 'failed', message: 'The engine could not do that.' };
  }

  private say(line: string): void {
    try { (this.o.log ?? ((l: string) => process.stderr.write(`${l}\n`)))(`[collab-room] ${cut(line, 300)}`); } catch { /* nowhere to say it */ }
  }

  /** The project as the binding holds it now, with this device's copy of its room followed up to now. */
  private open(projectId: string): { project: RoomProject; model: RoomModel; h: Held } {
    if (this.stopping) throw new RoomRefusal('failed', 'The engine is stopping.');
    const port = this.port();
    if (!port) throw new RoomRefusal('failed', 'The engine binding is not running, so no shared project is open.');
    const project = port.projects().find((p) => p.projectId === projectId);
    if (!project) throw new RoomRefusal('not-open', 'That shared project is not open in this engine.');
    if (project.replica && !project.replica.copy) throw new RoomRefusal('not-joined', 'This device has not received the project yet.');
    const h = this.heldFor(project);
    this.catchUp(project, h);
    return { project, model: h.model, h };
  }

  private heldFor(project: RoomProject): Held {
    let h = this.held.get(project.projectId);
    // a project closed and opened again has a new store: its copy of the room is read afresh from there
    if (!h || h.store !== project.store || h.model.personId !== project.personId) {
      const rows = new RoomRows(project.store.database);
      h = { projectId: project.projectId, store: project.store, model: new RoomModel(rows, project.personId), items: null, read: 0, cursor: rows.state('cursor'), pendingReads: new Map(), lastReadSent: new Map(), notices: { at: 0, n: 0 } };
      h.model.detectGaps = !project.host;
      this.held.set(project.projectId, h);
    }
    return h;
  }

  private tick(): void {
    if (this.stopping) return;
    const port = this.port();
    if (!port) return;
    const open = new Set<string>();
    for (const project of port.projects()) {
      open.add(project.projectId);
      if (project.replica && !project.replica.copy) continue;
      try {
        const h = this.heldFor(project);
        this.catchUp(project, h);
        // a marker waiting for its turn goes now; what that throws is said, never left as a rejection nobody handles
        if (h.pendingReads.size) this.flushReads(project, h).catch((error: unknown) => this.say(`A read marker could not be sent (${(error as Error)?.name ?? 'Error'}).`));
      } catch (error) { this.say(`Following a project's room failed (${(error as Error)?.name ?? 'Error'}).`); }
    }
    for (const id of [...this.held.keys()]) if (!open.has(id)) this.held.delete(id);
  }

  /** The scopes this device's person holds now: from the host's state, or the replica's copy (which lists only those). */
  private heldScopes(project: RoomProject): Set<ScopeId> | null {
    if (project.host) return new Set(recipientView(project.host.state, project.personId).held);
    const copy = project.replica?.copy;
    return copy ? new Set(copy.scopes.map((s) => s.id)) : null;
  }

  /**
   * Follows the project's room up to now, at most PER_TICK events: on the host from its log (only the room's types,
   * projected for this person by the core); on a replica from its copy's items. Rows, the place read to and the access
   * check commit together, so a crash leaves this device's copy at one consistent place.
   */
  private catchUp(project: RoomProject, h: Held): void {
    const held = this.heldScopes(project);
    // a project the binding closed while an op waited on its submit: its store is closed, and there is nothing to follow
    if (!held || project.store.readOnly || project.store.database.isClosed) return;
    const outputs: ModelOutput[] = [];
    h.model.rows.transaction(() => {
      if (h.model.reconcileScopes(held) > 0) outputs.push({ kind: 'change', change: 'history', id: null, conversationId: null });
      if (project.host) this.followLog(project, h, outputs);
      else this.followCopy(project, h, outputs);
    });
    this.emit(project.projectId, h, outputs);
  }

  private followLog(project: RoomProject, h: Held, outputs: ModelOutput[]): void {
    const rows = h.model.rows, state = project.host!.state;
    // the first pass over an existing log is history: it fills the rows and tells nobody about old mentions
    const quiet = rows.state('built') === null;
    let after = Number(rows.state('seq') ?? '0'), applied = 0, done = false;
    while (applied < PER_TICK) {
      const events = readEventsOfTypes(project.store.database, ROOM_COMMAND_TYPES, after, PAGE);
      for (const item of projectEvents(state, project.personId, events, this.registry)) {
        if (item.kind !== 'event') continue;
        for (const out of h.model.apply(item.event)) if (!quiet || out.kind === 'change') outputs.push(out);
      }
      applied += events.length;
      if (events.length) after = events.at(-1)!.seq;
      if (events.length < PAGE) { done = true; break; }
    }
    rows.setState('seq', String(after));
    if (quiet && done) rows.setState('built', String(this.now()));
  }

  /**
   * A replica's copy is its snapshot and the items applied since. When a fresh snapshot or a fold replaces the copy, the
   * session starts a new items array and never touches the old one again, so the items this device had not read yet are
   * read from the old array first, then the new one from its start: an access change that sends a fresh snapshot right
   * after an event loses nothing of it here. Across a restart, the place read to is the persisted cursor; when it is not
   * in the copy any more (the copy was replaced while this process was not running), the room says its history on this
   * device is partial (snapshots carry no room records: 3B.md, "Not done"). The first read of a copy (a member who just
   * joined) says so only once an event names a record this device never received (model.ts `detectGaps`; package T2: a
   * member who joined before anything was said was told earlier messages were missing).
   */
  private followCopy(project: RoomProject, h: Held, outputs: ModelOutput[]): void {
    const current = project.replica!.copyItems;
    if (h.items === null) {
      h.items = current;
      h.read = 0;
      let found = -1;
      if (h.cursor) for (let i = current.length - 1; i >= 0; i--) if (current[i]!.cursor === h.cursor) { found = i; break; }
      if (found >= 0) h.read = found + 1;
      else if (h.cursor) h.model.noteGap(this.now());
    }
    let budget = PER_TICK;
    for (;;) {
      const items: readonly CopyItem[] = h.items!;
      const end = Math.min(items.length, h.read + budget);
      for (let i = h.read; i < end; i++) {
        const item = items[i]!;
        if (item.k === 'event' && isRoomType(item.event.type)) outputs.push(...h.model.apply(item.event));
      }
      if (end > h.read) {
        budget -= end - h.read;
        h.read = end;
        h.cursor = items[end - 1]!.cursor;
        h.model.rows.setState('cursor', h.cursor);
      }
      // the old array is finished: move to the copy's current one (it never changes again once replaced)
      if (h.read >= items.length && items !== current && budget > 0) { h.items = current; h.read = 0; continue; }
      break;
    }
  }

  /** Says what applying asked for: ids-only changes (coalesced), notices as the person's preferences allow, the agent seam. */
  private emit(projectId: string, h: Held, outputs: ModelOutput[]): void {
    const events = this.events;
    if (!events || outputs.length === 0) return;
    const prefs = h.model.prefs(), now = this.now();
    for (const out of outputs) {
      if (out.kind === 'change') {
        events.push(`room:${projectId}:${out.change}:${out.conversationId ?? ''}:${out.id ?? ''}`, { event: 'room-change', projectId, change: out.change, id: out.id, conversationId: out.conversationId });
      } else if (out.kind === 'notice') {
        if (out.notice === 'mention' ? !prefs.mentions : !prefs.assigned) continue;
        if (now - h.notices.at >= 1000) h.notices = { at: now, n: 0 };
        if (h.notices.n >= NOTICES_PER_SECOND) continue;
        h.notices.n += 1;
        events.push(`notice:${projectId}:${out.notice}:${out.id}:${out.revision}`, { event: 'room-notice', projectId, notice: out.notice, id: out.id, conversationId: out.conversationId, revision: out.revision }, true);
      } else {
        events.now({ event: 'room-agent-mention', projectId, messageId: out.messageId, conversationId: out.conversationId, scopeId: out.scopeId, agents: out.agents.slice(0, ROOM_LIMITS.mentionedAgents) });
      }
    }
  }

  // ---------------------------------------------------------------- changes

  /** Submits one room command through the binding's keyed submit; a binding refusal is this op's refusal. */
  private async submit(projectId: string, type: string, payload: unknown, call: OpCall, requestKey?: string, expectedRevision?: number): Promise<{ commandKey: string; durability: DurabilityState; code: string | null }> {
    const port = this.port();
    if (!port) throw new RoomRefusal('failed', 'The engine binding is not running.');
    const r = await port.submit({ projectId: projectId as never, type, payload: payload as never, ...(expectedRevision !== undefined ? { expectedRevision } : {}), ...(requestKey ? { requestKey } : {}) }, call);
    if (!r.ok) throw new RoomRefusal(BINDING_TO_ROOM[r.code] ?? 'failed', r.message);
    return { commandKey: r.commandKey, durability: r.durability, code: r.code };
  }

  private async write(projectId: string, type: string, payload: unknown, call: OpCall, requestKey?: string, expectedRevision?: number) {
    const { project, h } = this.open(projectId);
    const r = await this.submit(projectId, type, payload, call, requestKey, expectedRevision);
    this.catchUp(project, h);
    return { ok: true as const, ...r };
  }

  private async post(b: CollabBody<'room.post'>, call: OpCall): Promise<CollabResult<'room.post'>> {
    const r = await this.write(b.projectId, 'room.message.post', { conversationId: b.conversationId, parentId: b.parentId, body: b.body, mentions: b.mentions, refs: b.refs }, call, b.requestKey);
    // the message's id is the command that made it: the same on every device, and the same again for a retry with the key
    return { ...r, messageId: recordIdOf(r.commandKey) };
  }

  private async createRecord<K extends 'taskId' | 'decisionId'>(projectId: string, type: string, payload: unknown, call: OpCall, requestKey: string | undefined, idKey: K) {
    const r = await this.write(projectId, type, payload, call, requestKey);
    return { ...r, [idKey]: recordIdOf(r.commandKey) } as { ok: true; commandKey: string; durability: DurabilityState; code: string | null } & Record<K, string>;
  }

  /**
   * A change to a task, with the revision it was made against. On a replica the outcome is waited for a moment, so a
   * stale revision answers with the task as it is now (`current`) for the page to reconcile; on the host it is known at once.
   */
  private async taskChange(projectId: string, taskId: string, type: string, payload: unknown, expectedRevision: number, call: OpCall, requestKey?: string) {
    const r = await this.settled(projectId, type, payload, call, requestKey, expectedRevision);
    return { ...r, current: this.open(projectId).model.task(taskId) };
  }

  private async decisionChange(projectId: string, decisionId: string, type: string, payload: unknown, call: OpCall, requestKey?: string) {
    const r = await this.settled(projectId, type, payload, call, requestKey);
    return { ...r, current: this.open(projectId).model.decision(decisionId) };
  }

  private async settled(projectId: string, type: string, payload: unknown, call: OpCall, requestKey?: string, expectedRevision?: number) {
    let r = await this.write(projectId, type, payload, call, requestKey, expectedRevision);
    const until = Math.min(this.now() + (this.o.waitMs ?? 3000), call.deadline - 500);
    while (!FINAL.has(r.durability) && this.now() < until && !call.signal.aborted) {
      await sleep(25);
      const project = this.port()?.projects().find((p) => p.projectId === projectId);
      const entry = project?.replica?.commands.find((e) => e.key === r.commandKey);
      if (!entry) break;
      r = { ...r, durability: entry.durability, code: entry.reason?.code ? entry.reason.code.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 48) : null };
    }
    return r;
  }

  private async createConversation(b: CollabBody<'room.conversation.create'>, call: OpCall): Promise<CollabResult<'room.conversation.create'>> {
    const { project } = this.open(b.projectId);
    // the conversation's id is opaque and random (the host requires it); with a request key it is derived from the key, so
    // a retry is the same command body (the binding compares bodies under one key) and names the same conversation
    const conversationId = b.requestKey
      ? `cv_${createHash('sha256').update(`lattice-room-conversation\0${b.projectId}\0${project.deviceId}\0${b.requestKey}`).digest('hex').slice(0, 32)}`
      : newOpaqueId(cryptoRandom, 'cv');
    const r = await this.write(b.projectId, 'room.conversation.create', { conversationId, scopeId: b.scopeId, title: b.title }, call, b.requestKey);
    return { ...r, conversationId };
  }

  /**
   * A read marker: this device's place moves at once (unread counts). With the room's read receipts on it also goes to the
   * log, at most once per conversation every ROOM_LIMITS.readMarkerMs; a later move waits and the newest goes.
   */
  private async read(b: CollabBody<'room.read'>, call: OpCall): Promise<CollabResult<'room.read'>> {
    const { project, model, h } = this.open(b.projectId);
    const row = model.message(b.messageId);
    if (!row || row.conv !== b.conversationId) throw new RoomRefusal('not-found', 'There is no such message in that conversation on this device.');
    model.rows.transaction(() => { model.markRead(b.conversationId, row.pos); });
    this.emit(b.projectId, h, [{ kind: 'change', change: 'unread', id: null, conversationId: b.conversationId }]);
    let shared = false;
    if (model.settings().readReceipts) {
      shared = true;
      h.pendingReads.set(b.conversationId, b.messageId);
      await this.flushReads(project, h, call);
    }
    const unread = model.unread().conversations.find((c) => c.conversationId === b.conversationId)?.unread ?? 0;
    return { ok: true, shared, unread };
  }

  private async flushReads(project: RoomProject, h: Held, call?: OpCall): Promise<void> {
    if (!h.pendingReads.size || !h.model.settings().readReceipts) { h.pendingReads.clear(); return; }
    const now = this.now();
    for (const [conv, messageId] of [...h.pendingReads]) {
      if (now - (h.lastReadSent.get(conv) ?? 0) < ROOM_LIMITS.readMarkerMs) continue;
      h.pendingReads.delete(conv);
      h.lastReadSent.set(conv, now);
      const op: OpCall = call ?? { signal: new AbortController().signal, deadline: Date.now() + 10_000 };
      try { await this.submit(project.projectId, 'room.read.mark', { conversationId: conv, messageId }, op); }
      catch { /* a marker is a courtesy: the next one carries the newest place */ }
    }
  }

  // ---------------------------------------------------------------- presence

  /**
   * This device's presence through the session layer's presence channel (never the log): connected or away, and, only
   * while the room shares it, the document it looks at (the host drops it for anyone who does not hold its scope). The
   * host's own person sends no presence in the session layer yet (2C), so on the host nothing is sent.
   */
  private setPresence(b: CollabBody<'room.presence.set'>): CollabResult<'room.presence.set'> {
    const { project, model } = this.open(b.projectId);
    if (!project.replica) return { ok: true, sent: false, focusSent: false, note: 'The host\'s own presence is not shared yet.' };
    let focus: { scopeId: ScopeId; resourceId: string | null } | null = null;
    if (b.focus && model.settings().presenceFocus) {
      const r = project.replica.copy?.resources.find((x) => x.id === b.focus!.id);
      if (!r) throw new RoomRefusal('not-found', 'There is no such document on this device.');
      focus = { scopeId: r.scopeId, resourceId: r.id };
    }
    const done = project.replica.setPresence(b.state, focus);
    if (!done.ok) throw new RoomRefusal('not-open', 'This project is not syncing now.');
    return { ok: true, sent: true, focusSent: !!focus, note: b.focus && !model.settings().presenceFocus ? 'This room does not share what people look at.' : null };
  }

  private presence(projectId: string): CollabResult<'room.presence'> {
    const { project, model } = this.open(projectId);
    const members = project.host ? project.host.status().members : project.replica!.status().members;
    const agents = project.host ? Object.values(project.host.state.agents) : project.replica!.copy?.agents ?? [];
    const focusShared = model.settings().presenceFocus;
    const presence: RoomPresenceView = {
      focusShared,
      people: members.filter((m) => m.status === 'active').slice(0, 256).map((m) => ({
        personId: m.personId, label: cut(m.label, 120),
        devices: m.devices.slice(0, 32).map((d) => ({ deviceId: d.deviceId, connection: d.connection, focus: focusShared && d.focus?.resourceId ? { kind: 'document' as const, id: d.focus.resourceId } : null })),
      })),
      agents: agents.filter((a) => !a.withdrawn).slice(0, 1024).map((a) => ({ ref: { ...a.ref }, label: cut(a.label, 120), state: 'available' as const })),
    };
    return { ok: true, presence };
  }

  // ---------------------------------------------------------------- reads

  private titleOf(project: RoomProject): string {
    const name = project.host ? project.host.state.name : project.replica!.copy?.name ?? '';
    return cut(name || 'Project', 120);
  }

  private scopesOf(project: RoomProject): Array<{ id: ScopeId; restricted: boolean }> {
    if (project.host) {
      const view = recipientView(project.host.state, project.personId);
      return [...view.held].map((id) => ({ id, restricted: !!own(project.host!.state.scopes, id)?.restricted }));
    }
    return (project.replica!.copy?.scopes ?? []).map((s) => ({ id: s.id, restricted: s.restricted }));
  }

  private conversations(projectId: string): CollabResult<'room.conversations'> {
    const { project, model } = this.open(projectId);
    return { ok: true, conversations: model.conversations(this.scopesOf(project), this.titleOf(project)), history: model.history(), settings: { ...model.settings() } };
  }

  private localActor(project: RoomProject): RoomActor {
    return { personId: project.personId, deviceId: project.deviceId, agent: null };
  }

  /** This device's posts not yet in its copy (a replica's outbox), newest first: queued, accepted, or drafts with the host's reason. */
  private pending(project: RoomProject, model: RoomModel, accept: (m: RoomMessageView) => boolean): RoomMessageView[] {
    const outbox = project.replica?.commands ?? [];
    const out: RoomMessageView[] = [];
    for (const e of [...outbox].reverse()) {
      if (e.type !== 'room.message.post' || model.message(recordIdOf(e.key))) continue;
      const v = model.pendingView({ key: e.key, durability: e.durability, createdAt: e.createdAt, payload: e.payload, reason: e.reason } satisfies PendingPost, this.localActor(project));
      if (v && accept(v)) out.push(v);
      if (out.length >= ROOM_LIMITS.pageItems) break;
    }
    return out;
  }

  private messages(b: CollabBody<'room.messages'>): CollabResult<'room.messages'> {
    const { project, model } = this.open(b.projectId);
    if (!model.conversationScope(b.conversationId)) throw new RoomRefusal('not-found', 'There is no such conversation on this device.');
    const page = model.rootsPage(b.conversationId, fromCursor(b.before), b.limit ?? 50);
    const pending = b.before ? [] : this.pending(project, model, (m) => m.conversationId === b.conversationId && m.parentId === null);
    return { ok: true, messages: [...pending, ...page.messages], next: pageCursor(page.next) };
  }

  private thread(b: CollabBody<'room.thread'>): CollabResult<'room.thread'> {
    const { project, model } = this.open(b.projectId);
    const row = model.message(b.messageId);
    if (!row) throw new RoomRefusal('not-found', 'There is no such message on this device.');
    const rootRow = row.parent ? model.message(row.parent) ?? row : row;
    const root = model.messageView(rootRow, model.rows.threadSizes([rootRow.id]).get(rootRow.id));
    const page = model.repliesPage(rootRow.id, fromCursor(b.after) ?? 0, b.limit ?? 50);
    const pending = b.after ? [] : this.pending(project, model, (m) => m.parentId === rootRow.id).reverse();
    return { ok: true, root, replies: [...page.messages, ...pending], next: pageCursor(page.next) };
  }
}

/** The room as an engine service (package 1B's pattern): one per engine process, after the binding. */
export const roomService = (o: RoomServiceOptions = {}): EngineService & { readonly engine: unknown } => {
  const engine = new RoomEngine(o);
  return {
    name: 'room',
    engine,
    register: (registrar) => engine.register(registrar),
    start: () => engine.start(),
    stop: () => engine.stop(),
  };
};
