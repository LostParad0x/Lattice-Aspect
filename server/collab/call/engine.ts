import type { CollabBody, CollabResult } from '../../../shared/collab/ipc.js';
import { CALL_LIMITS, type CallAnswer, type CallCode, type CallOp, type CallView, type IceServerView, type TurnOffer } from '../../../shared/collab/call.js';
import { PROJECT_SCOPE, agentKey, type DeviceId, type PersonId } from '../../../shared/collab/ids.js';
import { EventQueue } from '../binding/events.js';
import { activeMember, deviceAuthorised, scopeCapabilities } from '../core/access.js';
import { callExt } from '../core/commands-call.js';
import { own } from '../core/maps.js';
import { bindingLinkOf, type BindingLink, type BindingRuntimeView } from '../engine/binding-service.js';
import type { EngineRegistrar, EngineService, OpCall } from '../engine/host.js';
import { HostCall, ReplicaCall, type CallLane, type CallSink, type HostAccess } from './core.js';
import { issueTurn, turnUserTag } from './turn.js';

/**
 * The shared call's engine service (Shared projects package 6A; docs/collab/progress/6A.md). For every open project it
 * keeps the call's signalling on the project's `call` channel: the hub on the host (`HostCall`), a member's side on a
 * replica (`ReplicaCall`), both in core.ts. It answers the call ops over IPC for this device's page and turns what the
 * page must hear into events: `call-change` (coalesced), `call-signal` and `call-left` (at once), `call-utterance`.
 *
 * It holds this device's STUN and TURN settings in memory, as the service last sent them (`call.configure`): the TURN
 * shared secret is the service's, read from the app's secret store on this device, and it is never written, logged or
 * sent anywhere; only the short-lived credentials made from it leave, to members who hold the call scope (turn.ts).
 *
 * Nothing here touches media, and nothing here is written to a store: call membership and capture state live in memory
 * and end with the project's runtime.
 */

export interface CallServiceOptions {
  /** How often open projects are followed (250 ms). */
  tickMs?: number;
  eventFlushMs?: number;
  now?: () => number;
  /** Tests: the binding's link when the call service is not booted on the binding's engine host. */
  link?: () => BindingLink | null;
  requestMs?: number;
  retryMs?: number;
  log?: (line: string) => void;
}

interface Config { stun: string[]; turn: { urls: string[]; secret: string; ttlSeconds: number } | null; offer: boolean }

interface Held {
  rt: BindingRuntimeView;
  host: HostCall | null;
  replica: ReplicaCall | null;
  offs: Array<() => void>;
  laneAttached: boolean;
}

class CallRefusal extends Error {
  readonly code: CallCode;
  // no parameter properties in the engine's files: the engine runs them with Node's type stripping
  constructor(code: CallCode, message: string) { super(message); this.code = code; }
}

const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

class CallEngine {
  private readonly o: CallServiceOptions;
  private readonly now: () => number;
  private registrar: EngineRegistrar | null = null;
  private events: EventQueue | null = null;
  private readonly held = new Map<string, Held>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private config: Config = { stun: [], turn: null, offer: false };
  private stopping = false;

  constructor(o: CallServiceOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
  }

  register(engine: EngineRegistrar): void {
    this.registrar = engine;
    this.events = new EventQueue(engine, this.o.eventFlushMs ?? 50);
    const on = <O extends CallOp>(op: O, fn: (body: CollabBody<O>, call: OpCall) => Promise<CollabResult<O>> | CollabResult<O>) => {
      engine.handle(op, async (body, call) => {
        try { return await fn(body, call); } catch (error) { return this.refusalOf(error) as CollabResult<O>; }
      });
    };
    on('call.configure', (b) => {
      this.config = { stun: [...b.stun], turn: b.turn ? { urls: [...b.turn.urls], secret: b.turn.secret, ttlSeconds: b.turn.ttlSeconds } : null, offer: b.offer };
      for (const id of this.held.keys()) this.change(id);
      return { ok: true as const, turn: !!this.config.turn };
    });
    on('call.view', (b) => ({ ok: true as const, view: this.view(this.open(b.projectId)) }));
    on('call.join', async (b) => {
      const h = this.open(b.projectId);
      const r = h.host ? h.host.handle(this.self(), { t: 'join', capture: b.capture }) : await h.replica!.join(b.capture);
      return this.answered(r, h);
    });
    on('call.leave', async (b) => {
      const h = this.open(b.projectId);
      const r = h.host ? h.host.handle(this.self(), { t: 'leave' }) : await h.replica!.leave();
      return this.answered(r, h);
    });
    on('call.capture', async (b) => {
      const h = this.open(b.projectId);
      const r = h.host ? h.host.handle(this.self(), { t: 'capture', capture: b.capture }) : await h.replica!.setCapture(b.capture);
      return this.answered(r, h);
    });
    on('call.signal', async (b) => {
      const h = this.open(b.projectId);
      const s = { sid: b.sid, type: b.type, sdp: b.sdp, candidate: b.candidate };
      const r = h.host ? h.host.handle(this.self(), { t: 'signal', to: b.to, ...s }) : await h.replica!.signal(b.to, s);
      if (!r.ok) return r;
      return { ok: true as const };
    });
    on('call.utterance', async (b) => {
      const h = this.open(b.projectId);
      const r = h.host ? h.host.handle(this.self(), { t: 'utterance', utteranceId: b.utteranceId, agent: b.agent, state: b.state }) : await h.replica!.utterance(b.utteranceId, b.agent, b.state);
      if (!r.ok) return r;
      return { ok: true as const };
    });
    on('call.ice', async (b) => this.ice(this.open(b.projectId)));
  }

  start(): void {
    this.timer = setInterval(() => this.tick(), Math.max(20, this.o.tickMs ?? 250));
    this.timer.unref?.();
  }

  stop(): void {
    this.stopping = true;
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
    for (const h of this.held.values()) this.drop(h);
    this.held.clear();
    this.config = { stun: [], turn: null, offer: false };
    this.events?.close();
  }

  // ---------------------------------------------------------------- helpers

  private link(): BindingLink | null {
    return this.o.link?.() ?? (this.registrar ? bindingLinkOf(this.registrar) : null);
  }

  private say(line: string): void {
    try { (this.o.log ?? ((l: string) => process.stderr.write(`${l}\n`)))(`[collab-call] ${cut(line, 300)}`); } catch { /* nowhere to say it */ }
  }

  private refusalOf(error: unknown): { ok: false; code: CallCode; message: string } {
    if (error instanceof CallRefusal) return { ok: false, code: error.code, message: cut(error.message, 300) };
    // never the error's own text: it may hold anything
    this.say(`A call op failed (${(error as Error)?.name ?? 'Error'}).`);
    return { ok: false, code: 'failed', message: 'The engine could not do that.' };
  }

  private self(): DeviceId {
    const local = this.link()?.local();
    if (!local) throw new CallRefusal('no-identity', 'This device has no Shared projects identity in the engine yet.');
    return local.deviceId;
  }

  private answered(r: CallAnswer, h: Held): CollabResult<'call.join'> {
    if (!r.ok) return r;
    return { ok: true, view: this.view(h) };
  }

  private change(projectId: string): void {
    this.events?.push(`call-change:${projectId}`, { event: 'call-change', projectId });
  }

  private sinkFor(projectId: string): CallSink {
    return {
      change: () => this.change(projectId),
      signal: (e) => this.events?.now({ event: 'call-signal', projectId, ...e }),
      left: (deviceId, reason) => this.events?.now({ event: 'call-left', projectId, deviceId, reason }),
      utterance: (e) => this.events?.now({ event: 'call-utterance', projectId, ...e }),
    };
  }

  /** The project as the binding holds it now, with this service's call state for it made or brought up to date. */
  private open(projectId: string): Held {
    if (this.stopping) throw new CallRefusal('failed', 'The engine is stopping.');
    const link = this.link();
    if (!link) throw new CallRefusal('failed', 'The engine binding is not running, so no shared project is open.');
    if (!link.local()) throw new CallRefusal('no-identity', 'This device has no Shared projects identity in the engine yet.');
    const rt = link.runtime(projectId);
    if (!rt) throw new CallRefusal('not-open', 'That shared project is not open in this engine.');
    if (rt.replica && !rt.replica.copy) throw new CallRefusal('not-joined', 'This device has not received the project yet.');
    return this.heldFor(link, rt);
  }

  private heldFor(link: BindingLink, rt: BindingRuntimeView): Held {
    let h = this.held.get(rt.projectId);
    // a project closed and opened again is a new runtime: its call starts afresh
    if (h && h.rt !== rt) { this.drop(h); h = undefined; }
    if (!h) {
      const projectId = rt.projectId;
      const lane = (): CallLane | null => link.callLane(projectId);
      const sink = this.sinkFor(projectId);
      const self = link.local()!.deviceId;
      h = rt.host
        ? { rt, host: new HostCall({ self, access: this.accessFor(link, rt), lane, sink, turn: () => this.issuerFor(projectId, false), now: this.now }), replica: null, offs: [], laneAttached: false }
        : { rt, host: null, replica: new ReplicaCall({ self, hostPeer: () => rt.replica!.hostPeer, lane, sink, now: this.now, requestMs: this.o.requestMs, retryMs: this.o.retryMs }), offs: [], laneAttached: false };
      this.held.set(projectId, h);
    }
    this.attach(link, h);
    return h;
  }

  /** The channel's handlers, once the project has a transport (and again for a new runtime). */
  private attach(link: BindingLink, h: Held): void {
    if (h.laneAttached) return;
    const lane = link.callLane(h.rt.projectId);
    if (!lane) return;
    const host = h.host, replica = h.replica;
    h.offs.push(lane.onRequest((peer, _id, body) => (host ? host.onRequest(peer, body) : replica!.onRequest(peer))));
    h.offs.push(lane.onMessage((peer, body) => { if (host) host.onMessage(peer); else replica!.onMessage(peer, body); }));
    h.laneAttached = true;
  }

  private drop(h: Held): void {
    for (const off of h.offs.splice(0)) { try { off(); } catch { /* the lane is gone already */ } }
    h.host?.close();
    h.replica?.close();
  }

  /** What the host reads of its project's state for the call, at the moment it asks (core.ts HostAccess). */
  private accessFor(link: BindingLink, rt: BindingRuntimeView): HostAccess {
    return {
      member: (deviceId) => {
        const state = rt.host?.state;
        const local = link.local();
        if (!state || !local) return null;
        const rec = own(state.devices, deviceId);
        const personId: PersonId | undefined = rec?.personId ?? (deviceId === local.deviceId ? local.personId : undefined);
        if (!personId) return null;
        const m = activeMember(state, personId);
        if (!m) return null;
        // this device's own delegation is the binding's to check; every other device must be authorised in the project now
        if (deviceId !== local.deviceId && !deviceAuthorised(state, personId, deviceId, this.now())) return null;
        if (!scopeCapabilities(state, personId, PROJECT_SCOPE).has('discuss')) return null;
        return { personId, label: m.label, deviceLabel: rec?.label ?? (deviceId === local.deviceId ? local.label : null) };
      },
      choices: () => {
        const ext = rt.host ? callExt(rt.host.state) : null;
        return ext ? { choices: { ...ext.choices }, by: { ...ext.by } } : { choices: { captions: false, transcript: false, recording: false, mediaToAgents: false }, by: { captions: null, transcript: null, recording: null, mediaToAgents: null } };
      },
      agentOffered: (agent) => {
        const offer = rt.host ? own(rt.host.state.agents, agentKey(agent)) : undefined;
        return !!offer && !offer.withdrawn && offer.ref.personId === agent.personId;
      },
    };
  }

  /** TURN credentials from this device's own server: for members when this host offers it, and for this device always. */
  private issuerFor(projectId: string, forSelf: boolean): ((deviceId: DeviceId) => TurnOffer | null) | null {
    const turn = this.config.turn;
    if (!turn || (!forSelf && !this.config.offer)) return null;
    return (deviceId) => issueTurn({ secret: turn.secret, urls: turn.urls, ttlSeconds: turn.ttlSeconds, user: turnUserTag(projectId, deviceId), nowMs: this.now() });
  }

  private async ice(h: Held): Promise<CollabResult<'call.ice'>> {
    const self = this.self();
    const servers: IceServerView[] = [];
    if (this.config.stun.length) servers.push({ urls: [...this.config.stun] });
    let turn: TurnOffer | null = null, source: 'project' | 'own' | 'none' = 'none';
    const own_ = this.issuerFor(h.rt.projectId, true);
    if (own_) { turn = own_(self); source = 'own'; }
    else if (h.replica) { turn = await h.replica.turn(); if (turn) source = 'project'; }
    if (turn) servers.push({ urls: turn.urls, username: turn.username, credential: turn.credential });
    return { ok: true, iceServers: servers.slice(0, CALL_LIMITS.servers + 1), expiresAt: turn?.expiresAt ?? null, turn: source };
  }

  private view(h: Held): CallView {
    const link = this.link();
    const local = link?.local();
    if (!local) throw new CallRefusal('no-identity', 'This device has no Shared projects identity in the engine yet.');
    const ownTurn = !!this.config.turn;
    if (h.host) {
      const access = this.accessFor(link!, h.rt);
      const { choices, by } = access.choices();
      const participants = [...h.host.participants.values()].sort((a, b) => a.joinedAt - b.joinedAt);
      const joined = h.host.participants.has(local.deviceId);
      return {
        projectId: h.rt.projectId, role: 'host', self: local.deviceId, selfPerson: local.personId, wanted: joined, joined, link: 'host', refusal: null,
        participants, choices, choicesBy: by, turn: ownTurn ? 'own' : 'none', stun: this.config.stun.length,
        limits: { participants: CALL_LIMITS.participants, screens: CALL_LIMITS.screens },
      };
    }
    const r = h.replica!;
    return {
      projectId: h.rt.projectId, role: 'replica', self: local.deviceId, selfPerson: local.personId, wanted: r.wanted, joined: r.joined, link: r.link, refusal: r.refusal,
      participants: r.roster, choices: r.choices, choicesBy: r.choicesBy, turn: ownTurn ? 'own' : r.hostTurn ? 'project' : 'none', stun: this.config.stun.length,
      limits: { participants: CALL_LIMITS.participants, screens: CALL_LIMITS.screens },
    };
  }

  /** Follows every open project: the host's checks (core.ts HostCall.tick), a member's link (ReplicaCall.tick). */
  private tick(): void {
    if (this.stopping) return;
    const link = this.link();
    if (!link || !link.local()) {
      for (const h of this.held.values()) this.drop(h);
      this.held.clear();
      return;
    }
    const open = new Set<string>();
    for (const rt of link.runtimes()) {
      if (rt.replica && !rt.replica.copy) continue;
      open.add(rt.projectId);
      try {
        const h = this.heldFor(link, rt);
        if (h.host) h.host.tick(); else h.replica!.tick();
      } catch (error) { this.say(`Following a project's call failed (${(error as Error)?.name ?? 'Error'}).`); }
    }
    for (const [id, h] of [...this.held]) if (!open.has(id)) { this.drop(h); this.held.delete(id); this.change(id); }
  }
}

/** The shared call as an engine service (package 1B's pattern): one per engine process. */
export const callService = (o: CallServiceOptions = {}): EngineService & { readonly engine: unknown } => {
  const engine = new CallEngine(o);
  return {
    name: 'call',
    engine,
    register: (registrar) => engine.register(registrar),
    start: () => engine.start(),
    stop: () => engine.stop(),
  };
};
