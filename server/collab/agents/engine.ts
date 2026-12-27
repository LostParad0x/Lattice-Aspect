import { createHash } from 'node:crypto';
import {
  ACTIVE_STATUSES, AGENT_COMMAND_TYPES, AGENT_LIMITS, CATEGORY_ACTIONS, PROJECT_LOCAL_TOOLS, TERMINAL_STATUSES, isAgentType, redactForProject,
  type AgentOp, type CollabAgentCode, type OfferView, type PlanEntry, type ReceiptView, type RunLink, type RunState, type RunView, type UsageView,
} from '../../../shared/collab/agents.js';
import type { CollabBody, CollabResult } from '../../../shared/collab/ipc.js';
import { agentKey, type AgentRef, type DeviceId, type ScopeId } from '../../../shared/collab/ids.js';
import type { DurabilityState } from '../../../shared/collab/protocol.js';
import { EventQueue } from '../binding/events.js';
import { coreRegistry } from '../core/commands.js';
import { runAccess } from '../core/commands-agents.js';
import { newOpaqueId } from '../core/envelope.js';
import { cryptoRandom } from '../core/identity.js';
import { projectEvents, recipientView } from '../core/projection.js';
import type { EngineRegistrar, EngineService, OpCall } from '../engine/host.js';
import { roomPortOf, type RoomBindingPort, type RoomProject } from '../room/port.js';
import type { CopyItem } from '../session/replica.js';
import { AgentRows } from '../store/agent-rows.js';
import { readEventsOfTypes } from '../store/event-reads.js';
import type { ProjectStore } from '../store/project-store.js';
import { RoomRows } from '../store/room-rows.js';
import { buildRunContext } from './context.js';
import { ActRefusal, checkAction, runProjectAction } from './act.js';
import { AgentModel, type ModelChange, type RunRecord } from './model.js';
import { wakeOne, wakeRules } from './wake.js';

/**
 * The agents' engine service (Shared projects package 5A; docs/collab/progress/5A.md). For every open project it keeps
 * this device's copy of the offered agents' terms and runs (model.ts, on the project's own store), follows it as events
 * arrive, and answers the agents' ops: offers and their terms, who would answer, assignments, runs and receipts,
 * cancellation, retries and usage.
 *
 * As an executor (runs of this device's own agents) it does three things and never starts anything itself: it says when
 * an accepted run may start (`agent-run-ready`, again every few seconds while it still may) and when a stop was asked
 * for one running here (`agent-run-cancel`); it claims a run durably when the service's coordination adapter asks
 * (`agents.claim`: a receipt kept here first, then the claim, answered with the run's context only once the host holds
 * it); and it keeps every stage the adapter reports here before it sends it (`agents.report`), sending again under the
 * same key until the host answers. So a result reached before a crash or a cut is sent after it, once, and nothing is
 * started again. The adapter (server/collab/agents/coordinator.ts) is the one entry into the app's scheduler.
 *
 * Changes go through the binding's own keyed submit (room/port.ts), so a request key is one command.
 */

export interface AgentsServiceOptions {
  tickMs?: number;
  eventFlushMs?: number;
  /** How long a change waits for its outcome on a replica (3 s). */
  waitMs?: number;
  /** How often unanswered receipts are sent again (1 s). */
  resendMs?: number;
  readyRepeatMs?: number;
  unknownAfterMs?: number;
  now?: () => number;
  port?: () => RoomBindingPort | null;
  log?: (line: string) => void;
}

class AgentRefusal extends Error {
  readonly code: CollabAgentCode;
  constructor(code: CollabAgentCode, message: string) { super(message); this.code = code; }
}

interface Held {
  projectId: string;
  store: ProjectStore;
  model: AgentModel;
  items: readonly CopyItem[] | null;
  read: number;
  cursor: string | null;
  /** When each run's executing device was first seen unreachable while the run was active (this engine's clock). */
  unreachableSince: Map<string, number>;
  /** When each run (and attempt) was last said ready or asked to stop. */
  said: Map<string, number>;
  declined: Set<string>;
  lastResend: number;
}

type LocalRun = Extract<CollabResult<'agents.local'>, { ok: true }>['runs'][number];

const PER_TICK = 2000;
const PAGE = 500;
const FINAL: ReadonlySet<string> = new Set(['accepted', 'rejected', 'reconcile']);
const BINDING_TO_AGENT: Record<string, CollabAgentCode> = {
  'no-identity': 'no-identity', 'not-open': 'not-open', 'not-found': 'not-open', 'wrong-role': 'not-open', 'not-joined': 'not-joined', 'access-removed': 'access-removed',
  'invalid-command': 'invalid', limit: 'limit', 'read-only': 'read-only', 'key-reused': 'key-reused', 'in-doubt': 'in-doubt',
};

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);
const sleep = (ms: number) => new Promise<void>((resolve) => { const t = setTimeout(resolve, ms); t.unref?.(); });
const pageCursor = (pos: number | null): string | null => (pos === null ? null : `p${pos}`);
const codeOf = (c: string | undefined | null): string | null => (c ? c.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, 48) : null);

/** A request key made from what it is for: the same claim or stage always makes the same command. */
const derivedKey = (projectId: string, deviceId: string, what: string): string => `k_${createHash('sha256').update(`lattice-agents\0${projectId}\0${deviceId}\0${what}`).digest('hex').slice(0, 40)}`;
const derivedId = (prefix: 'run' | 'op', projectId: string, deviceId: string, key: string): string => `${prefix}_${createHash('sha256').update(`lattice-agents-${prefix}\0${projectId}\0${deviceId}\0${key}`).digest('hex').slice(0, 32)}`;

class AgentsEngine {
  private readonly o: AgentsServiceOptions;
  private readonly now: () => number;
  private readonly registry = coreRegistry();
  private registrar: EngineRegistrar | null = null;
  private events: EventQueue | null = null;
  private readonly held = new Map<string, Held>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private stopping = false;

  constructor(o: AgentsServiceOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
  }

  register(engine: EngineRegistrar): void {
    this.registrar = engine;
    this.events = new EventQueue(engine, this.o.eventFlushMs ?? 50);
    const on = <O extends AgentOp>(op: O, fn: (body: CollabBody<O>, call: OpCall) => Promise<CollabResult<O>> | CollabResult<O>) => {
      engine.handle(op, async (body, call) => {
        try { return await fn(body, call); } catch (error) { return this.refusalOf(error) as CollabResult<O>; }
      });
    };
    on('agents.offers', (b) => ({ ok: true as const, offers: this.offers(b.projectId) }));
    on('agents.offer.set', (b, call) => this.setOffer(b, call));
    on('agents.plan', (b) => ({ ok: true as const, entries: this.plan(b) }));
    on('agents.assign', (b, call) => this.assign(b, call));
    on('agents.runs', (b) => this.runs(b));
    on('agents.run', (b) => {
      const { project, model, h } = this.open(b.projectId);
      const run = model.run(b.runId);
      if (!run) throw new AgentRefusal('not-found', 'There is no such run on this device.');
      const ctx = this.viewContext(project, model, h);
      return { ok: true as const, run: this.view(run, ctx), receipts: run.receipts.slice(-AGENT_LIMITS.receiptsPerRun) as ReceiptView[] };
    });
    on('agents.cancel', (b, call) => this.change(b.projectId, b.runId, 'agent.run.cancel', { runId: b.runId }, call, b.requestKey));
    on('agents.retry', (b, call) => this.change(b.projectId, b.runId, 'agent.run.retry', { runId: b.runId }, call, b.requestKey));
    on('agents.usage', (b) => ({ ok: true as const, people: this.usage(b.projectId) }));
    on('agents.claim', (b, call) => this.claim(b, call));
    on('agents.report', (b, call) => this.report(b, call));
    on('agents.local', (b) => this.local(b.projectId));
    on('agents.act', (b, call) => this.act(b, call)); // package 5B: a shared run's project actions (act.ts)
    // package W1: offering one of this device's agents, and withdrawing it (the core's own commands; nothing starts)
    on('agents.offer.add', (b, call) => this.offerChange(b.projectId, 'agent.offer', { localAgentId: b.localAgentId, label: b.label, runtime: b.runtime }, call, b.requestKey));
    on('agents.offer.withdraw', (b, call) => this.offerChange(b.projectId, 'agent.withdraw', { localAgentId: b.localAgentId }, call, b.requestKey));
    // room wake-ups (list 2, wake.ts): whether a message wakes one of this device's agents, and the assignment through assign()
    on('agents.wake', (b, call) => { const { project, model } = this.open(b.projectId); return wakeOne({ project, model, offers: this.offerRecords(project), now: this.now(), assign: (body) => this.assign(body, call) }, b); });
    on('agents.wake.rules', (b) => { const { project, model } = this.open(b.projectId); return { ok: true as const, agents: wakeRules({ project, model, offers: this.offerRecords(project), now: this.now() }) }; });
  }

  /** Package W1: an offer or a withdrawal by this device's person, for an agent of this device (the core names the device from the actor). */
  private async offerChange(projectId: string, type: 'agent.offer' | 'agent.withdraw', payload: unknown, call: OpCall, requestKey?: string): Promise<{ ok: true; commandKey: string; durability: DurabilityState; code: string | null }> {
    const { project, h } = this.open(projectId);
    const r = await this.settled(projectId, type, payload, call, requestKey);
    this.catchUp(project, h);
    return { ok: true, ...r };
  }

  /** Package 5B: a project action of a run of this device's agent, decided now (act.ts); a repeated change answers as before. */
  private readonly acted = new Map<string, { text: string; wrote: boolean }>();
  private async act(b: CollabBody<'agents.act'>, call: OpCall): Promise<CollabResult<'agents.act'>> {
    const { project, model } = this.open(b.projectId);
    const invoke = this.registrar?.invoke?.bind(this.registrar);
    if (!invoke) throw new AgentRefusal('failed', 'This engine cannot run project actions.');
    try {
      const run = checkAction(project, model.run(b.runId), b.attempt, b.tool);
      // package W1: a folder or file on this device is named only for the actions that use one
      if (b.local && !PROJECT_LOCAL_TOOLS.has(b.tool)) throw new AgentRefusal('invalid', 'This action takes no folder or file on this device.');
      const key = `${b.projectId}:${b.runId}:${b.attempt}:${b.callId}`, prior = this.acted.get(key);
      if (prior) return { ok: true, ...prior };
      const done = await runProjectAction({ project, run, terms: model.termsOf(run.agent), invoke, now: this.now(), held: this.heldScopes(project), ...(b.local ? { local: b.local } : {}) }, b.tool, b.input, b.callId, call);
      if (done.wrote) { this.acted.set(key, done); if (this.acted.size > 512) this.acted.delete(this.acted.keys().next().value!); }
      return { ok: true, ...done };
    } catch (error) {
      if (error instanceof ActRefusal) throw new AgentRefusal(error.code, error.message);
      throw error;
    }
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

  private refusalOf(error: unknown): { ok: false; code: CollabAgentCode; message: string } {
    if (error instanceof AgentRefusal) return { ok: false, code: error.code, message: cut(error.message, 500) };
    const code = (error as { code?: string })?.code;
    if (code === 'read-only') return { ok: false, code: 'read-only', message: 'This project is only read on this device.' };
    this.say(`An agents op failed (${(error as Error)?.name ?? 'Error'}${code ? `, ${String(code).slice(0, 40)}` : ''}).`);
    return { ok: false, code: 'failed', message: 'The engine could not do that.' };
  }

  private say(line: string): void {
    try { (this.o.log ?? ((l: string) => process.stderr.write(`${l}\n`)))(`[collab-agents] ${cut(line, 300)}`); } catch { /* nowhere to say it */ }
  }

  private open(projectId: string): { project: RoomProject; model: AgentModel; h: Held } {
    if (this.stopping) throw new AgentRefusal('failed', 'The engine is stopping.');
    const port = this.port();
    if (!port) throw new AgentRefusal('failed', 'The engine binding is not running, so no shared project is open.');
    const project = port.projects().find((p) => p.projectId === projectId);
    if (!project) throw new AgentRefusal('not-open', 'That shared project is not open in this engine.');
    if (project.replica && !project.replica.copy) throw new AgentRefusal('not-joined', 'This device has not received the project yet.');
    const h = this.heldFor(project);
    this.catchUp(project, h);
    return { project, model: h.model, h };
  }

  private heldFor(project: RoomProject): Held {
    let h = this.held.get(project.projectId);
    if (!h || h.store !== project.store) {
      const rows = new AgentRows(project.store.database);
      h = { projectId: project.projectId, store: project.store, model: new AgentModel(rows), items: null, read: 0, cursor: rows.state('cursor'), unreachableSince: new Map(), said: new Map(), declined: new Set(), lastResend: 0 };
      this.held.set(project.projectId, h);
    }
    return h;
  }

  private heldScopes(project: RoomProject): Set<ScopeId> | null {
    if (project.host) return new Set(recipientView(project.host.state, project.personId).held);
    const copy = project.replica?.copy;
    return copy ? new Set(copy.scopes.map((s) => s.id)) : null;
  }

  private catchUp(project: RoomProject, h: Held): void {
    const held = this.heldScopes(project);
    if (!held || project.store.readOnly || project.store.database.isClosed) return;
    const changes: ModelChange[] = [];
    h.model.rows.transaction(() => {
      if (h.model.reconcileScopes(held)) changes.push({ change: 'run', runId: null });
      if (project.host) this.followLog(project, h, changes);
      else this.followCopy(project, h, changes);
    });
    for (const c of changes) this.events?.push(`agents:${project.projectId}:${c.change}:${c.runId ?? ''}`, { event: 'agent-change', projectId: project.projectId as never, change: c.change, runId: c.runId as never });
  }

  private followLog(project: RoomProject, h: Held, changes: ModelChange[]): void {
    const rows = h.model.rows, state = project.host!.state;
    let after = Number(rows.state('seq') ?? '0'), applied = 0;
    while (applied < PER_TICK) {
      const events = readEventsOfTypes(project.store.database, AGENT_COMMAND_TYPES, after, PAGE);
      for (const item of projectEvents(state, project.personId, events, this.registry)) {
        if (item.kind === 'event') changes.push(...h.model.apply(item.event));
      }
      applied += events.length;
      if (events.length) after = events.at(-1)!.seq;
      if (events.length < PAGE) break;
    }
    rows.setState('seq', String(after));
  }

  /** A replica's copy items, read as the room reads them (room/engine.ts `followCopy`): an old array first, then the new one. */
  private followCopy(project: RoomProject, h: Held, changes: ModelChange[]): void {
    const current = project.replica!.copyItems;
    if (h.items === null) {
      h.items = current;
      h.read = 0;
      if (h.cursor) for (let i = current.length - 1; i >= 0; i--) if (current[i]!.cursor === h.cursor) { h.read = i + 1; break; }
    }
    let budget = PER_TICK;
    for (;;) {
      const items: readonly CopyItem[] = h.items!;
      const end = Math.min(items.length, h.read + budget);
      for (let i = h.read; i < end; i++) {
        const item = items[i]!;
        if (item.k === 'event' && isAgentType(item.event.type)) changes.push(...h.model.apply(item.event));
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

  // ---------------------------------------------------------------- the executor's duties, each tick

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
        this.executorDuties(project, h);
      } catch (error) { this.say(`Following a project's agents failed (${(error as Error)?.name ?? 'Error'}).`); }
    }
    for (const id of [...this.held.keys()]) if (!open.has(id)) this.held.delete(id);
  }

  private isMine(project: RoomProject, run: RunRecord): boolean {
    return run.agent.deviceId === project.deviceId && run.agent.personId === project.personId;
  }

  private executorDuties(project: RoomProject, h: Held): void {
    if (project.store.readOnly || project.store.database.isClosed) return;
    const now = this.now(), repeat = this.o.readyRepeatMs ?? AGENT_LIMITS.readyRepeatMs;
    const say = (key: string) => { const last = h.said.get(key); if (last !== undefined && now - last < repeat) return false; h.said.set(key, now); return true; };
    for (const run of h.model.allRuns()) {
      if (!this.isMine(project, run)) continue;
      const key = `${run.runId}:${run.attempt}`;
      if (run.status === 'accepted' && !run.cancelRequested) {
        const deps = run.dependsOn.map((d) => h.model.run(d));
        if (deps.some((d) => d && TERMINAL_STATUSES.has(d.status) && d.status !== 'completed')) {
          // it can never start: this device says so, once, rather than leaving it waiting
          if (!h.declined.has(key)) {
            h.declined.add(key);
            this.decline(project, h, run, 'dependency', 'A run it depends on did not complete.').catch(() => undefined);
          }
          continue;
        }
        if (!this.waitingWhy(h.model, run) && say(`ready:${key}`)) this.events?.now({ event: 'agent-run-ready', projectId: project.projectId as never, runId: run.runId as never, attempt: run.attempt });
      } else if (run.status === 'starting' && h.model.rows.receipt(`claim:${key}`)?.acked === 0) {
        // claimed through this device and the answer never reached whoever asked: say it again, so the adapter asks
        // once more and is answered (the claim's own key makes it the same command)
        if (say(`ready:${key}`)) this.events?.now({ event: 'agent-run-ready', projectId: project.projectId as never, runId: run.runId as never, attempt: run.attempt });
      } else if (ACTIVE_STATUSES.has(run.status) && run.cancelRequested && say(`cancel:${key}`)) {
        this.events?.now({ event: 'agent-run-cancel', projectId: project.projectId as never, runId: run.runId as never, attempt: run.attempt });
      }
    }
    if (now - h.lastResend >= (this.o.resendMs ?? 1000)) {
      h.lastResend = now;
      this.resend(project, h).catch((error: unknown) => this.say(`Sending kept receipts again failed (${(error as Error)?.name ?? 'Error'}).`));
    }
  }

  /** Receipts this device kept and the host has not answered yet: sent again under their own keys (the same commands). */
  private async resend(project: RoomProject, h: Held): Promise<void> {
    const port = this.port();
    if (!port) return;
    // only reports: a claim is answered to the adapter that asked for it (agents.claim), never settled behind its back
    for (const r of h.model.rows.unanswered(40).filter((x) => x.key.startsWith('report:')).slice(0, 20)) {
      let kept: { type: string; payload: unknown };
      try { kept = JSON.parse(r.body) as { type: string; payload: unknown }; } catch { h.model.rows.markAcked(r.key, 2); continue; }
      const call: OpCall = { signal: new AbortController().signal, deadline: Date.now() + 5_000 };
      const res = await port.submit({ projectId: project.projectId as never, type: kept.type, payload: kept.payload as never, requestKey: derivedKey(project.projectId, project.deviceId, r.key) }, call);
      if (project.store.database.isClosed) return;
      if (!res.ok) { if (res.code === 'key-reused' || res.code === 'invalid-command') h.model.rows.markAcked(r.key, 2); continue; }
      if (res.durability === 'accepted') h.model.rows.markAcked(r.key, 1);
      else if (res.durability === 'rejected') h.model.rows.markAcked(r.key, 2);
    }
  }

  private async decline(project: RoomProject, h: Held, run: RunRecord, reason: string, words: string): Promise<void> {
    const call: OpCall = { signal: new AbortController().signal, deadline: Date.now() + 10_000 };
    await this.keepAndSend(project, h, run.runId, run.attempt, `declined-${reason}`, {
      runId: run.runId, attempt: run.attempt, status: 'failed', reason,
      receipt: { stage: 'declined', inputHash: createHash('sha256').update(run.brief).digest('hex'), outputHash: null, externalId: null, at: this.now(), observation: words, cancellation: null, usage: null, output: null },
    }, call);
  }

  // ---------------------------------------------------------------- views

  private viewContext(project: RoomProject, model: AgentModel, h: Held) {
    const links = new Map<DeviceId, RunLink>();
    try {
      if (project.host) {
        for (const m of project.host.status().members) for (const d of m.devices) links.set(d.deviceId, d.connection === 'disconnected' ? 'disconnected' : 'connected');
      } else if (project.replica!.state === 'connected') {
        // a replica sees other devices through the host's presence; the host's own device sends none, and this device
        // being connected to it is what says it is reachable. Not connected, this device cannot tell: links stay unknown
        for (const m of project.replica!.status().members) for (const d of m.devices) links.set(d.deviceId, d.connection === 'disconnected' ? 'disconnected' : 'connected');
        links.set(project.replica!.hostPeer, 'connected');
      }
    } catch { /* a closed session: links stay unknown */ }
    links.set(project.deviceId, 'connected');
    const labels = new Map<string, string>();
    for (const o of this.offerRecords(project)) labels.set(agentKey(o.ref), o.label);
    return { project, model, h, links, labels, now: this.now() };
  }

  private offerRecords(project: RoomProject): Array<{ ref: AgentRef; label: string; runtime: string; withdrawn: boolean }> {
    return project.host ? Object.values(project.host.state.agents) : (project.replica!.copy?.agents ?? []);
  }

  private activeOf(model: AgentModel, agent: Pick<AgentRef, 'deviceId' | 'localAgentId'>): number {
    const key = agentKey(agent);
    return model.allRuns().filter((r) => agentKey(r.agent) === key && ACTIVE_STATUSES.has(r.status)).length;
  }

  /** Why an accepted run waits, or null when it may start (its device claims it). */
  private waitingWhy(model: AgentModel, run: RunRecord): string | null {
    const terms = model.termsOf(run.agent);
    if (!terms) return 'The agent\'s owner has not said what it may do here.';
    if (terms.paused) return 'Its owner has paused this agent.';
    for (const d of run.dependsOn) if (model.run(d)?.status !== 'completed') return 'Waits for the work it depends on.';
    const active = this.activeOf(model, run.agent);
    if (active >= terms.capacity) return `Waits for a free slot: ${active} of ${terms.capacity} are running.`;
    return null;
  }

  private view(run: RunRecord, c: ReturnType<AgentsEngine['viewContext']>): RunView {
    const link: RunLink = c.links.get(run.agent.deviceId) ?? 'unknown';
    let state: RunState = run.status as RunState;
    const active = ACTIVE_STATUSES.has(run.status) && run.status !== 'outcome-unknown';
    if (active && link === 'disconnected') {
      const since = c.h.unreachableSince.get(run.runId) ?? c.now;
      c.h.unreachableSince.set(run.runId, since);
      state = c.now - since >= (this.o.unknownAfterMs ?? AGENT_LIMITS.unknownAfterMs) ? 'outcome-unknown' : 'disconnected';
    } else c.h.unreachableSince.delete(run.runId);
    const waiting = run.status === 'accepted' && !run.cancelRequested ? this.waitingWhy(c.model, run) : null;
    if (run.status === 'accepted') state = waiting ? 'queued' : 'accepted';
    if (run.cancelRequested && !TERMINAL_STATUSES.has(run.status)) state = 'cancel-requested';
    const outcome = run.status === 'completed' || run.status === 'failed' || run.status === 'stopped' ? run.status : (run.status === 'outcome-unknown' || state === 'outcome-unknown') ? 'unknown' : 'pending';
    return {
      runId: run.runId as never, operationId: run.operationId as never, attempt: run.attempt, agent: run.agent, agentLabel: cut(c.labels.get(agentKey(run.agent)) ?? run.agent.localAgentId, 120),
      requester: run.requester, requestedBy: run.requestedBy, category: run.category, scopeId: run.scopeId, taskId: run.taskId, expectedTaskRevision: run.expectedTaskRevision,
      dependsOn: run.dependsOn as never, source: run.source, brief: run.brief, budget: run.budget, output: run.output, initiating: run.initiating,
      discussionOnly: run.discussionOnly, parentRunId: run.parentRunId as never, hop: run.hop, grantId: run.grantId, authority: run.authority, idempotent: run.idempotent,
      status: run.status, state, outcome, link, cancelRequested: run.cancelRequested, cancellation: run.cancellation, waiting, reason: run.reason,
      result: run.result, outputHash: run.outputHash, externalId: run.externalId, usage: run.usage, receipts: run.receiptCount, revision: run.revision,
      createdAt: run.createdAt, updatedAt: run.updatedAt,
    };
  }

  private offers(projectId: string): OfferView[] {
    const { project, model } = this.open(projectId);
    return this.offerRecords(project).filter((o) => !o.withdrawn).slice(0, 1024).map((o) => {
      const t = model.termsOf(o.ref);
      const queued = model.allRuns().filter((r) => agentKey(r.agent) === agentKey(o.ref) && r.status === 'accepted' && !r.cancelRequested).length;
      return {
        ref: { ...o.ref }, label: cut(o.label, 120), runtime: cut(o.runtime, 160), termsSet: !!t, provider: t ? cut(t.provider, 160) : null,
        capacity: t?.capacity ?? 0, scopes: t?.scopes ?? [], categories: t?.categories ?? [], paused: t?.paused ?? false, usageShare: t?.usageShare ?? 'none',
        maxTurns: t?.maxTurns ?? 0, maxHops: t?.maxHops ?? 0, available: !!t && !t.paused, active: this.activeOf(model, o.ref), queued,
        mine: o.ref.personId === project.personId, here: o.ref.deviceId === project.deviceId,
      };
    });
  }

  private runs(b: CollabBody<'agents.runs'>): CollabResult<'agents.runs'> {
    const { project, model, h } = this.open(b.projectId);
    const c = this.viewContext(project, model, h);
    const limit = b.limit ?? 50, after = b.after ? Number(b.after.slice(1)) : Infinity;
    // newest first by this device's own order; `after` is a position this device gave
    const all = model.allRuns().filter((r) => !b.mine || r.requester === project.personId || r.agent.personId === project.personId);
    const page = all.filter((r) => model.position(r.runId) < after).slice(0, limit);
    const next = page.length === limit && all.some((r) => model.position(r.runId) < model.position(page.at(-1)!.runId)) ? pageCursor(model.position(page.at(-1)!.runId)) : null;
    return { ok: true, runs: page.map((r) => this.view(r, c)), next: next as never };
  }

  private usage(projectId: string): UsageView[] {
    const { project, model } = this.open(projectId);
    const people = new Map<string, UsageView>();
    const entry = (personId: string): UsageView => {
      let u = people.get(personId);
      if (!u) {
        const own = personId === project.personId;
        const shares = model.allTerms().filter((t) => t.agent.personId === personId).map((t) => t.usageShare);
        const shared = own ? 'detail' : shares.includes('detail') ? 'detail' : shares.includes('summary') ? 'summary' : 'none';
        u = { personId, agents: 0, capacity: 0, runs: { active: 0, completed: 0, failed: 0, stopped: 0, unknown: 0 }, shared, measured: null, estimated: null, unavailable: 0 };
        people.set(personId, u);
      }
      return u;
    };
    for (const o of this.offerRecords(project)) {
      if (o.withdrawn) continue;
      const u = entry(o.ref.personId), t = model.termsOf(o.ref);
      u.agents += 1;
      if (t && !t.paused) u.capacity += t.capacity;
    }
    for (const r of model.allRuns()) {
      const u = entry(r.agent.personId);
      if (ACTIVE_STATUSES.has(r.status) && r.status !== 'outcome-unknown') u.runs.active += 1;
      else if (r.status === 'completed') u.runs.completed += 1;
      else if (r.status === 'failed') u.runs.failed += 1;
      else if (r.status === 'stopped') u.runs.stopped += 1;
      else if (r.status === 'outcome-unknown') u.runs.unknown += 1;
      if (u.shared === 'none' || !r.usage) continue;
      // measured, estimated and unavailable are kept apart; nothing adds them into one allowance
      if (r.usage.kind === 'unavailable') { u.unavailable += 1; continue; }
      const slot = r.usage.kind === 'measured' ? 'measured' : 'estimated';
      const s = u[slot] ?? { runs: 0, tokensIn: 0, tokensOut: 0, durationMs: 0 };
      s.runs += 1;
      s.tokensIn += r.usage.tokensIn ?? 0;
      s.tokensOut += r.usage.tokensOut ?? 0;
      s.durationMs += r.usage.durationMs ?? 0;
      u[slot] = s;
    }
    return [...people.values()].slice(0, 256);
  }

  /** Who would answer: worked out with the one access function on the host; on a replica from its copy, and the host checks again. */
  private plan(b: CollabBody<'agents.plan'>): PlanEntry[] {
    const { project, model } = this.open(b.projectId);
    const offers = new Map(this.offerRecords(project).map((o) => [agentKey(o.ref), o]));
    return b.agents.map((ref) => {
      const o = offers.get(agentKey(ref)), label = cut(o?.label ?? ref.localAgentId, 120);
      const out = (answer: PlanEntry['answer'], detail: string): PlanEntry => ({ ref, label, answer, detail });
      if (!o || o.withdrawn || o.ref.personId !== ref.personId) return out('not-offered', 'Not offered to this project by its owner.');
      const t = model.termsOf(ref);
      if (!t) return out('no-terms', 'Its owner has not said what it may do here.');
      if (t.paused) return out('paused', 'Its owner has paused it.');
      if (!t.categories.includes(b.category) || !t.scopes.includes(b.scopeId)) return out('not-for-this', 'Its owner did not offer it for this work.');
      if (ref.personId !== project.personId) {
        if (project.host) {
          const a = runAccess(project.host.state, project.personId, ref, b.category, b.scopeId, null, this.now());
          if (!a.ok) return out('no-grant', a.detail);
        } else {
          const now = this.now(), actions = CATEGORY_ACTIONS[b.category];
          const grants = project.replica!.copy?.grants ?? [];
          const fits = grants.some((g) => !g.revoked && g.deviceId === ref.deviceId && g.grantedBy === ref.personId && g.duration.kind !== 'once'
            && (g.expiresAt === null || g.expiresAt > now) && actions.every((a) => g.actions.includes(a)) && g.scopes.includes(b.scopeId)
            && (g.grantee.kind === 'members' || g.grantee.personId === project.personId) && (g.agents === 'all' || g.agents.includes(ref.localAgentId)));
          if (!fits) return out('no-grant', 'Starting another person\'s agent needs a grant from that device\'s owner.');
        }
      }
      const active = this.activeOf(model, ref);
      if (active >= t.capacity) return out('queued', `It is busy (${active} of ${t.capacity}); the work would wait its turn.`);
      return out('available', 'It would take the work now, on its owner\'s device.');
    });
  }

  // ---------------------------------------------------------------- changes

  private async submit(projectId: string, type: string, payload: unknown, call: OpCall, requestKey?: string): Promise<{ commandKey: string; durability: DurabilityState; code: string | null }> {
    const port = this.port();
    if (!port) throw new AgentRefusal('failed', 'The engine binding is not running.');
    const r = await port.submit({ projectId: projectId as never, type, payload: payload as never, ...(requestKey ? { requestKey } : {}) }, call);
    if (!r.ok) throw new AgentRefusal(BINDING_TO_AGENT[r.code] ?? 'failed', r.message);
    return { commandKey: r.commandKey, durability: r.durability, code: r.code };
  }

  /** Submits and, on a replica, waits a moment for the host's outcome (within the op's deadline). */
  private async settled(projectId: string, type: string, payload: unknown, call: OpCall, requestKey?: string) {
    let r = await this.submit(projectId, type, payload, call, requestKey);
    const until = Math.min(Date.now() + (this.o.waitMs ?? 3000), call.deadline - 500);
    while (!FINAL.has(r.durability) && Date.now() < until && !call.signal.aborted) {
      await sleep(25);
      const project = this.port()?.projects().find((p) => p.projectId === projectId);
      const entry = project?.replica?.commands.find((e) => e.key === r.commandKey);
      if (!entry) break;
      r = { ...r, durability: entry.durability, code: codeOf(entry.reason?.code) };
    }
    return r;
  }

  private async setOffer(b: CollabBody<'agents.offer.set'>, call: OpCall): Promise<CollabResult<'agents.offer.set'>> {
    const { project, h } = this.open(b.projectId);
    const { projectId, requestKey, localAgentId, ...terms } = b;
    const r = await this.settled(projectId, 'agent.terms.set', { agent: { personId: project.personId, deviceId: project.deviceId, localAgentId }, ...terms }, call, requestKey);
    this.catchUp(project, h);
    return { ok: true, ...r };
  }

  private async assign(b: CollabBody<'agents.assign'>, call: OpCall): Promise<CollabResult<'agents.assign'>> {
    const { project, h } = this.open(b.projectId);
    const { projectId, requestKey, ...rest } = b;
    // with a request key, the run and its operation are named from it, so a retry is the same command body
    const runId = requestKey ? derivedId('run', projectId, project.deviceId, requestKey) : newOpaqueId(cryptoRandom, 'run');
    const operationId = requestKey ? derivedId('op', projectId, project.deviceId, requestKey) : newOpaqueId(cryptoRandom, 'op');
    const r = await this.settled(projectId, 'agent.assign', { runId, operationId, ...rest }, call, requestKey);
    this.catchUp(project, h);
    const run = h.model.run(runId);
    return { ok: true, runId: runId as never, operationId: operationId as never, ...r, current: run ? this.view(run, this.viewContext(project, h.model, h)) : null };
  }

  private async change(projectId: string, runId: string, type: string, payload: unknown, call: OpCall, requestKey?: string) {
    const { project, h } = this.open(projectId);
    if (!h.model.run(runId)) throw new AgentRefusal('not-found', 'There is no such run on this device.');
    const r = await this.settled(projectId, type, payload, call, requestKey);
    this.catchUp(project, h);
    const run = h.model.run(runId);
    return { ok: true as const, ...r, current: run ? this.view(run, this.viewContext(project, h.model, h)) : null };
  }

  /** Keeps a stage here, then sends it under a key made from it; the same stage again is the same command. */
  private async keepAndSend(project: RoomProject, h: Held, runId: string, attempt: number, stageKey: string, payload: { runId: string; attempt: number; status: string; reason: string | null; receipt: Record<string, unknown> }, call: OpCall) {
    const key = `report:${runId}:${attempt}:${stageKey}`;
    const prior = h.model.rows.receipt(key);
    if (!prior) h.model.rows.transaction(() => { h.model.rows.keep({ key, run: runId, attempt, body: JSON.stringify({ type: 'agent.run.report', payload }) }); });
    const kept = h.model.rows.receipt(key)!;
    const sent = JSON.parse(kept.body) as { type: string; payload: unknown };
    let r: { commandKey: string; durability: DurabilityState; code: string | null };
    try {
      r = await this.settled(project.projectId, sent.type, sent.payload, call, derivedKey(project.projectId, project.deviceId, key));
    } catch (error) {
      // kept here: the tick sends it again until the host answers
      if (error instanceof AgentRefusal && (error.code === 'not-open' || error.code === 'failed' || error.code === 'in-doubt')) return { commandKey: '', durability: 'local' as DurabilityState, code: error.code };
      throw error;
    }
    if (!project.store.database.isClosed) {
      if (r.durability === 'accepted') h.model.rows.markAcked(key, 1);
      else if (r.durability === 'rejected') h.model.rows.markAcked(key, 2);
    }
    return r;
  }

  private async claim(b: CollabBody<'agents.claim'>, call: OpCall): Promise<CollabResult<'agents.claim'>> {
    const { project, model, h } = this.open(b.projectId);
    const run = model.run(b.runId);
    if (!run || !this.isMine(project, run)) throw new AgentRefusal('not-found', 'There is no such run of this device\'s agents.');
    const key = `claim:${b.runId}:${b.attempt}`, prior = h.model.rows.receipt(key);
    // a claim this device already holds is never answered as new: whoever asked before has it, or it is in doubt
    if (prior && prior.acked !== 0) return { ok: true, claimed: false, commandKey: '', durability: prior.acked === 1 ? 'accepted' : 'rejected', code: prior.acked === 1 ? 'already-claimed' : 'refused', context: null };
    if (!prior && (run.status !== 'accepted' || run.attempt !== b.attempt)) return { ok: true, claimed: false, commandKey: '', durability: 'rejected', code: 'not-waiting', context: null };
    const payload = { runId: b.runId, attempt: b.attempt };
    if (!prior) h.model.rows.transaction(() => { h.model.rows.keep({ key, run: b.runId, attempt: b.attempt, body: JSON.stringify({ type: 'agent.run.claim', payload }) }); });
    const r = await this.settled(b.projectId, 'agent.run.claim', payload, call, derivedKey(b.projectId, project.deviceId, key));
    if (project.store.database.isClosed) return { ok: true, claimed: false, ...r, context: null };
    if (r.durability === 'rejected') { h.model.rows.markAcked(key, 2); return { ok: true, claimed: false, ...r, context: null }; }
    if (r.durability !== 'accepted') return { ok: true, claimed: false, ...r, context: null };
    h.model.rows.markAcked(key, 1);
    this.catchUp(project, h);
    const held = h.model.run(b.runId) ?? run;
    const context = buildRunContext({ projectId: project.projectId, run: { ...held, attempt: b.attempt }, terms: h.model.termsOf(run.agent), room: new RoomRows(project.store.database) });
    return { ok: true, claimed: true, ...r, context };
  }

  private async report(b: CollabBody<'agents.report'>, call: OpCall): Promise<CollabResult<'agents.report'>> {
    const { project, model, h } = this.open(b.projectId);
    const run = model.run(b.runId);
    if (!run || !this.isMine(project, run)) throw new AgentRefusal('not-found', 'There is no such run of this device\'s agents.');
    // secrets never leave this device in a receipt, nor (room wake-ups, list 2) a path on this PC
    const receipt = { ...b.receipt, observation: redactForProject(b.receipt.observation).slice(0, AGENT_LIMITS.observationChars), output: b.receipt.output === null ? null : redactForProject(b.receipt.output).slice(0, AGENT_LIMITS.outputChars) };
    const r = await this.keepAndSend(project, h, b.runId, b.attempt, b.stageKey, { runId: b.runId, attempt: b.attempt, status: b.status, reason: b.reason, receipt }, call);
    this.catchUp(project, h);
    return { ok: true, ...r };
  }

  private local(projectId: string): CollabResult<'agents.local'> {
    const { project, model } = this.open(projectId);
    const runs: LocalRun[] = [];
    for (const run of model.allRuns()) {
      if (!this.isMine(project, run)) continue;
      const kept = model.rows.ofRun(run.runId).filter((x) => x.attempt === run.attempt);
      if (!ACTIVE_STATUSES.has(run.status)) continue;
      let lastStage: LocalRun['lastStage'] = null;
      for (const x of kept) {
        if (!x.key.startsWith('report:')) continue;
        try { lastStage = (JSON.parse(x.body) as { payload: { receipt: { stage: LocalRun['lastStage'] } } }).payload.receipt.stage; } catch { /* kept as it was */ }
      }
      runs.push({ runId: run.runId as never, attempt: run.attempt, status: run.status, cancelRequested: run.cancelRequested, lastStage, unsent: kept.filter((x) => x.acked === 0).length });
      if (runs.length >= 256) break;
    }
    return { ok: true, runs };
  }
}

export const agentsService = (o: AgentsServiceOptions = {}): EngineService & { readonly engine: unknown } => {
  const engine = new AgentsEngine(o);
  return {
    name: 'agents',
    engine,
    register: (registrar) => engine.register(registrar),
    start: () => engine.start(),
    stop: () => engine.stop(),
  };
};
