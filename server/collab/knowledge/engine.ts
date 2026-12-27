import type { CollabBody, CollabResult } from '../../../shared/collab/ipc.js';
import type { ScopeId } from '../../../shared/collab/ids.js';
import type { DurabilityState } from '../../../shared/collab/protocol.js';
import { KNOWLEDGE_LIMITS, type CollabKnowledgeCode, type KnowledgeOp } from '../../../shared/collab/knowledge.js';
import { recordIdOf } from '../../../shared/collab/room.js';
import { EventQueue } from '../binding/events.js';
import { coreRegistry } from '../core/commands.js';
import { projectEvents, recipientView } from '../core/projection.js';
import type { EngineRegistrar, EngineService, OpCall } from '../engine/host.js';
import { roomPortOf, type RoomBindingPort, type RoomProject } from '../room/port.js';
import type { CopyItem } from '../session/replica.js';
import { readEventsOfTypes } from '../store/event-reads.js';
import { KnowledgeRows, type KnowledgeRow } from '../store/knowledge-rows.js';
import type { ProjectStore } from '../store/project-store.js';
import { FOLLOWED_TYPES, KnowledgeModel, isFollowed, type KnowledgeOutput } from './model.js';

/**
 * The shared knowledge set's engine service (Shared projects package 3D; docs/collab/progress/3D.md). For every open
 * project it keeps this device's index of what its person may read (model.ts, on the project's own store), follows it as
 * events arrive, and answers the knowledge and decision-log ops over IPC. Like the room's service (package 3B, whose
 * binding port it reads), it holds nothing beyond that copy, which it rebuilds and follows from what the binding holds:
 * the host's log (projected for this device's person by the core) or a replica's copy (already projected by its host).
 * It never decides who may see what, makes no network call and has no embedding service: search is SQLite FTS5 here.
 *
 * Changes go through the binding's own keyed submit, so a request key is one command and a record's id is the command
 * that made it. Events to the service are ids only (`knowledge-change`).
 */

export interface KnowledgeServiceOptions {
  tickMs?: number;
  eventFlushMs?: number;
  /** How long a change waits for its outcome on a replica, to answer with the record as it is (3 s). */
  waitMs?: number;
  now?: () => number;
  port?: () => RoomBindingPort | null;
  log?: (line: string) => void;
}

class KnowledgeRefusal extends Error {
  readonly code: CollabKnowledgeCode;
  constructor(code: CollabKnowledgeCode, message: string) { super(message); this.code = code; }
}

interface Held {
  projectId: string;
  store: ProjectStore;
  model: KnowledgeModel;
  items: readonly CopyItem[] | null;
  read: number;
  cursor: string | null;
}

const PER_TICK = 2000;
const PAGE = 500;
const FINAL: ReadonlySet<string> = new Set(['accepted', 'rejected', 'reconcile']);

const BINDING_TO_KNOWLEDGE: Record<string, CollabKnowledgeCode> = {
  'no-identity': 'no-identity', 'not-open': 'not-open', 'not-found': 'not-open', 'wrong-role': 'not-open', 'not-joined': 'not-joined', 'access-removed': 'access-removed',
  'invalid-command': 'invalid', limit: 'limit', 'read-only': 'read-only', 'key-reused': 'key-reused', 'in-doubt': 'in-doubt',
};

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const sleep = (ms: number) => new Promise<void>((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });
const pageCursor = (pos: number | null): string | null => (pos === null ? null : `p${pos}`);
const fromCursor = (c: string | undefined): number => (c ? Number(c.slice(1)) : 0);

/**
 * A page of rows (`want` were asked of the store): at most `limit` shown and KNOWLEDGE_LIMITS.pageBytes once written out.
 * `next` is the position the next page reads after, when there may be more.
 */
function page<T>(rows: readonly KnowledgeRow[], want: number, limit: number, keep: (r: KnowledgeRow) => boolean, view: (r: KnowledgeRow) => T): { items: T[]; next: number | null } {
  const items: T[] = [];
  let bytes = 0, lastPos: number | null = null;
  for (const r of rows) {
    if (keep(r)) {
      const v = view(r), size = JSON.stringify(v).length;
      if (items.length >= limit || (items.length > 0 && bytes + size > KNOWLEDGE_LIMITS.pageBytes)) return { items, next: lastPos };
      items.push(v);
      bytes += size;
    }
    lastPos = r.pos;
  }
  return { items, next: rows.length >= want ? lastPos : null };
}

class KnowledgeEngine {
  private readonly o: KnowledgeServiceOptions;
  private readonly now: () => number;
  private readonly registry = coreRegistry();
  private registrar: EngineRegistrar | null = null;
  private events: EventQueue | null = null;
  private readonly held = new Map<string, Held>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopping = false;

  constructor(o: KnowledgeServiceOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
  }

  register(engine: EngineRegistrar): void {
    this.registrar = engine;
    this.events = new EventQueue(engine, this.o.eventFlushMs ?? 50);
    const on = <O extends KnowledgeOp>(op: O, fn: (body: CollabBody<O>, call: OpCall) => Promise<CollabResult<O>> | CollabResult<O>) => {
      engine.handle(op, async (body, call) => {
        try { return await fn(body, call); } catch (error) { return this.refusalOf(error) as CollabResult<O>; }
      });
    };
    on('knowledge.contribute', async (b, call) => {
      const { projectId, requestKey, ...payload } = b;
      const r = await this.write(projectId, 'knowledge.item.add', payload, call, requestKey);
      return { ...r, itemId: recordIdOf(r.commandKey) };
    });
    on('knowledge.revise', async (b, call) => {
      const r = await this.settled(b.projectId, 'knowledge.item.revise', { itemId: b.itemId, set: b.set }, call, b.requestKey, b.expectedRevision);
      return { ...r, current: this.open(b.projectId).model.item(b.itemId)?.item ?? null };
    });
    on('knowledge.withdraw', async (b, call) => {
      const r = await this.settled(b.projectId, 'knowledge.item.withdraw', { itemId: b.itemId }, call, b.requestKey);
      return { ...r, current: this.open(b.projectId).model.item(b.itemId)?.item ?? null };
    });
    on('knowledge.draft.create', async (b, call) => {
      const { projectId, requestKey, ...payload } = b;
      const r = await this.write(projectId, 'knowledge.draft.create', payload, call, requestKey);
      return { ...r, draftId: recordIdOf(r.commandKey) };
    });
    on('knowledge.draft.accept', async (b, call) => {
      const r = await this.settled(b.projectId, 'knowledge.draft.accept', { draftId: b.draftId }, call, b.requestKey);
      return { ...r, current: this.open(b.projectId).model.draft(b.draftId) };
    });
    on('knowledge.draft.decline', async (b, call) => {
      const r = await this.settled(b.projectId, 'knowledge.draft.decline', { draftId: b.draftId }, call, b.requestKey);
      return { ...r, current: this.open(b.projectId).model.draft(b.draftId) };
    });
    on('knowledge.instructions.set', async (b, call) => {
      const r = await this.settled(b.projectId, 'knowledge.instructions.set', { scopeId: b.scopeId, text: b.text, note: b.note }, call, b.requestKey, b.expectedVersion);
      const view = this.open(b.projectId).model.instructionsOf(b.scopeId);
      return { ...r, current: view.versions.length ? view : null };
    });
    on('knowledge.decision.link', async (b, call) => {
      const r = await this.settled(b.projectId, 'knowledge.decision.link', { decisionId: b.decisionId, refs: b.refs, on: b.on }, call, b.requestKey);
      return { ...r, current: this.open(b.projectId).model.decision(b.decisionId) };
    });

    on('knowledge.search', (b) => {
      const { model } = this.open(b.projectId);
      return { ok: true as const, results: model.search(b.query, { kinds: b.kinds, drafts: b.drafts, superseded: b.superseded, limit: b.limit }), history: model.history() };
    });
    on('knowledge.items', (b) => {
      const { model } = this.open(b.projectId);
      const limit = b.limit ?? 50;
      const want = limit * 4 + 1, rows = model.rows.after('item', fromCursor(b.after), want, b.kind);
      const p = page(rows, want, limit, (r) => model.itemVisible(r), (r) => model.itemView(r));
      return { ok: true as const, items: p.items, next: pageCursor(p.next) };
    });
    on('knowledge.item', (b) => {
      const found = this.open(b.projectId).model.item(b.itemId);
      if (!found) throw new KnowledgeRefusal('not-found', 'There is no such knowledge item on this device.');
      return { ok: true as const, item: found.item, versions: found.versions };
    });
    on('knowledge.drafts', (b) => {
      const { model } = this.open(b.projectId);
      const limit = b.limit ?? 50;
      const want = limit * 4 + 1, rows = model.rows.after('draft', fromCursor(b.after), want, b.status);
      const p = page(rows, want, limit, (r) => model.draftVisible(r), (r) => model.draftView(r));
      return { ok: true as const, drafts: p.items, next: pageCursor(p.next) };
    });
    on('knowledge.draft', (b) => {
      const draft = this.open(b.projectId).model.draft(b.draftId);
      if (!draft) throw new KnowledgeRefusal('not-found', 'There is no such draft on this device.');
      return { ok: true as const, draft };
    });
    on('knowledge.instructions', (b) => {
      const { project, model } = this.open(b.projectId);
      const held = this.heldScopes(project) ?? new Set<ScopeId>();
      return { ok: true as const, scopes: model.instructionScopes().filter((s) => held.has(s.scopeId)) };
    });
    on('knowledge.context', (b) => {
      const { project, model } = this.open(b.projectId);
      const context = model.context(this.heldScopes(project) ?? new Set(), b.scopeIds, b.query, b.limit ?? 10);
      if (!context) throw new KnowledgeRefusal('limit', 'The instructions of those scopes are more than one context takes at once; ask for fewer scopes.');
      return { ok: true as const, context };
    });
    on('decisions.log', (b) => {
      const { model } = this.open(b.projectId);
      const limit = b.limit ?? 50;
      const want = limit + 1, rows = model.rows.after('decision', fromCursor(b.after), want, b.status);
      const p = page(rows, want, limit, () => true, (r) => model.decisionView(r));
      return { ok: true as const, decisions: p.items, next: pageCursor(p.next) };
    });
    on('decisions.get', (b) => {
      const decision = this.open(b.projectId).model.decision(b.decisionId);
      if (!decision) throw new KnowledgeRefusal('not-found', 'There is no such decision on this device.');
      return { ok: true as const, decision };
    });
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

  private refusalOf(error: unknown): { ok: false; code: CollabKnowledgeCode; message: string } {
    if (error instanceof KnowledgeRefusal) return { ok: false, code: error.code, message: cut(error.message, 500) };
    const code = (error as { code?: string })?.code;
    if (code === 'read-only') return { ok: false, code: 'read-only', message: 'This project is only read on this device.' };
    this.say(`A knowledge op failed (${(error as Error)?.name ?? 'Error'}${code ? `, ${String(code).slice(0, 40)}` : ''}).`);
    return { ok: false, code: 'failed', message: 'The engine could not do that.' };
  }

  private say(line: string): void {
    try { (this.o.log ?? ((l: string) => process.stderr.write(`${l}\n`)))(`[collab-knowledge] ${cut(line, 300)}`); } catch { /* nowhere to say it */ }
  }

  private open(projectId: string): { project: RoomProject; model: KnowledgeModel } {
    if (this.stopping) throw new KnowledgeRefusal('failed', 'The engine is stopping.');
    const port = this.port();
    if (!port) throw new KnowledgeRefusal('failed', 'The engine binding is not running, so no shared project is open.');
    const project = port.projects().find((p) => p.projectId === projectId);
    if (!project) throw new KnowledgeRefusal('not-open', 'That shared project is not open in this engine.');
    if (project.replica && !project.replica.copy) throw new KnowledgeRefusal('not-joined', 'This device has not received the project yet.');
    const h = this.heldFor(project);
    this.catchUp(project, h);
    return { project, model: h.model };
  }

  private heldFor(project: RoomProject): Held {
    let h = this.held.get(project.projectId);
    if (!h || h.store !== project.store) {
      const rows = new KnowledgeRows(project.store.database);
      h = { projectId: project.projectId, store: project.store, model: new KnowledgeModel(rows), items: null, read: 0, cursor: rows.state('cursor') };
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
      try { this.catchUp(project, this.heldFor(project)); }
      catch (error) { this.say(`Following a project's knowledge failed (${(error as Error)?.name ?? 'Error'}).`); }
    }
    for (const id of [...this.held.keys()]) if (!open.has(id)) this.held.delete(id);
  }

  private heldScopes(project: RoomProject): Set<ScopeId> | null {
    if (project.host) return new Set(recipientView(project.host.state, project.personId).held);
    const copy = project.replica?.copy;
    return copy ? new Set(copy.scopes.map((s) => s.id)) : null;
  }

  /** Follows the project up to now, at most PER_TICK events; rows, index, place and access check commit together. */
  private catchUp(project: RoomProject, h: Held): void {
    const held = this.heldScopes(project);
    if (!held || project.store.readOnly || project.store.database.isClosed) return;
    const outputs: KnowledgeOutput[] = [];
    h.model.rows.transaction(() => {
      if (h.model.reconcileScopes(held) > 0) outputs.push({ change: 'history', id: null });
      if (project.host) this.followLog(project, h, outputs);
      else this.followCopy(project, h, outputs);
    });
    this.emit(project.projectId, outputs);
  }

  private followLog(project: RoomProject, h: Held, outputs: KnowledgeOutput[]): void {
    const rows = h.model.rows, state = project.host!.state;
    let after = Number(rows.state('seq') ?? '0'), applied = 0;
    while (applied < PER_TICK) {
      const events = readEventsOfTypes(project.store.database, FOLLOWED_TYPES, after, PAGE);
      for (const item of projectEvents(state, project.personId, events, this.registry)) {
        if (item.kind === 'event') outputs.push(...h.model.apply(item.event));
        else outputs.push(...h.model.applyWithdrawn(item.target));
      }
      applied += events.length;
      if (events.length) after = events.at(-1)!.seq;
      if (events.length < PAGE) break;
    }
    rows.setState('seq', String(after));
  }

  /** A replica's copy, read as the room's service reads it (3B.md): the old items array first after a fold or fresh snapshot. */
  private followCopy(project: RoomProject, h: Held, outputs: KnowledgeOutput[]): void {
    const current = project.replica!.copyItems;
    if (h.items === null) {
      h.items = current;
      h.read = 0;
      let found = -1;
      if (h.cursor) for (let i = current.length - 1; i >= 0; i--) if (current[i]!.cursor === h.cursor) { found = i; break; }
      if (found >= 0) h.read = found + 1;
      else h.model.noteGap(this.now());
    }
    let budget = PER_TICK;
    for (;;) {
      const items: readonly CopyItem[] = h.items!;
      const end = Math.min(items.length, h.read + budget);
      for (let i = h.read; i < end; i++) {
        const item = items[i]!;
        if (item.k === 'event' && isFollowed(item.event.type)) outputs.push(...h.model.apply(item.event));
        else if (item.k === 'withdrawn') outputs.push(...h.model.applyWithdrawn(item.target));
      }
      if (end > h.read) {
        budget -= end - h.read;
        h.read = end;
        h.cursor = items[end - 1]!.cursor;
        h.model.rows.setState('cursor', h.cursor);
      }
      if (h.read >= items.length && items !== current && budget > 0) { h.items = current; h.read = 0; continue; }
      break;
    }
  }

  private emit(projectId: string, outputs: KnowledgeOutput[]): void {
    const events = this.events;
    if (!events) return;
    for (const out of outputs) events.push(`knowledge:${projectId}:${out.change}:${out.id ?? ''}`, { event: 'knowledge-change', projectId, change: out.change, id: out.id });
  }

  // ---------------------------------------------------------------- changes

  private async submit(projectId: string, type: string, payload: unknown, call: OpCall, requestKey?: string, expectedRevision?: number): Promise<{ commandKey: string; durability: DurabilityState; code: string | null }> {
    const port = this.port();
    if (!port) throw new KnowledgeRefusal('failed', 'The engine binding is not running.');
    const r = await port.submit({ projectId: projectId as never, type, payload: payload as never, ...(expectedRevision !== undefined ? { expectedRevision } : {}), ...(requestKey ? { requestKey } : {}) }, call);
    if (!r.ok) throw new KnowledgeRefusal(BINDING_TO_KNOWLEDGE[r.code] ?? 'failed', r.message);
    return { commandKey: r.commandKey, durability: r.durability, code: r.code };
  }

  private async write(projectId: string, type: string, payload: unknown, call: OpCall, requestKey?: string, expectedRevision?: number) {
    const { project } = this.open(projectId);
    const r = await this.submit(projectId, type, payload, call, requestKey, expectedRevision);
    this.catchUp(project, this.heldFor(project));
    return { ok: true as const, ...r };
  }

  /** On a replica the outcome is waited for a moment, so a refusal answers with the record as it is now. */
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
    const project = this.port()?.projects().find((p) => p.projectId === projectId);
    if (project) this.catchUp(project, this.heldFor(project));
    return r;
  }
}

/** The knowledge set as an engine service (package 1B's pattern): one per engine process, after the room's. */
export const knowledgeService = (o: KnowledgeServiceOptions = {}): EngineService & { readonly engine: unknown } => {
  const engine = new KnowledgeEngine(o);
  return {
    name: 'knowledge',
    engine,
    register: (registrar) => engine.register(registrar),
    start: () => engine.start(),
    stop: () => engine.stop(),
  };
};
