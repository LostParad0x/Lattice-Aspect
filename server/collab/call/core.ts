import {
  CALL_LIMITS, DEFAULT_CALL_CHOICES, IDLE_CAPTURE, callAnswerSchema, callDownSchema, callUpSchema, signalWellFormed,
  type CallAnswer, type CallCapture, type CallChoices, type CallChoicesBy, type CallCode, type CallDown, type CallLeftReason, type CallParticipant, type CallUp, type IceCandidate,
  type SignalKind, type TurnOffer,
} from '../../../shared/collab/call.js';
import type { AgentRef, DeviceId, PersonId } from '../../../shared/collab/ids.js';

/**
 * The shared call's signalling, on each side of the project's `call` channel (Shared projects package 6A;
 * docs/collab/progress/6A.md). No media passes here: the pages exchange it peer to peer over WebRTC. What passes is who is
 * in the call, what each captures, and the offers, answers and candidates each page addresses to another participant.
 *
 * The host is the hub, as for everything else in a shared project: members reach only the host, so every signal goes
 * member → host → member, and the host vouches for its sender (the channel authenticated the sending device; the host
 * never takes `from` from a message). Every message is checked against the project's state as it is at that moment:
 * the sender and the addressee must be active members whose device is authorised and who hold the call scope (`discuss`
 * in the whole project), and both must be in the call. A member who loses any of that is taken out of the call at once
 * (on the host's next tick at the latest), told so, and every other participant is told it left, so their pages close
 * the peer connection. Nothing of the call is written to the log; the room's choices are (core/commands-call.ts).
 *
 * The roster (who is in the call, their capture state, the room's choices) goes to every connected member who holds the
 * call scope, in the call or not, so a member sees a call in progress before joining; a member without the scope is told
 * nothing about it. Pure logic over an injected channel, clock and sink, so it is tested without a network.
 */

/** The `call` channel as this code uses it (the multiplexer's lane, server/collab/binding/mux.ts). */
export interface CallLane {
  peers(): DeviceId[];
  send(peer: DeviceId, body: Uint8Array): Promise<unknown>;
  request(peer: DeviceId, id: string, body: Uint8Array, timeoutMs: number): Promise<Uint8Array>;
  strike(peer: DeviceId): void;
}

/** What this device's own page is told (the engine turns each into an event for the service). */
export interface CallSink {
  change(): void;
  signal(e: { from: DeviceId; sid: string; type: SignalKind; sdp: string | null; candidate: IceCandidate | null }): void;
  left(deviceId: DeviceId, reason: CallLeftReason): void;
  utterance(e: { from: DeviceId; utteranceId: string; agent: AgentRef; state: 'start' | 'end' }): void;
}

/** What the host reads of the project's state, at the moment it is asked. */
export interface HostAccess {
  /** The device's person and labels when it may take part in the call now; null otherwise. */
  member(deviceId: DeviceId): { personId: PersonId; label: string; deviceLabel: string | null } | null;
  choices(): { choices: CallChoices; by: CallChoicesBy };
  /** Whether the agent is offered to the project now by its owner, from that device. */
  agentOffered(agent: AgentRef): boolean;
}

/** Issues short-lived TURN credentials for a device, or null when this host does not offer TURN. */
export type TurnIssuer = (deviceId: DeviceId) => TurnOffer | null;

const enc = new TextEncoder(), dec = new TextDecoder();
export const encodeCall = (value: unknown): Uint8Array => enc.encode(JSON.stringify(value));
export function decodeCall<T>(body: Uint8Array, schema: { safeParse(v: unknown): { success: true; data: T } | { success: false } }): T | null {
  let raw: unknown;
  try { raw = JSON.parse(dec.decode(body)); } catch { return null; }
  const r = schema.safeParse(raw);
  return r.success ? r.data : null;
}

const refuse = (code: CallCode, message: string): CallAnswer => ({ ok: false, code, message });
const OK: CallAnswer = { ok: true };

/** A token bucket per device for signalling (CALL_LIMITS.signalsPerSecond, signalBurst). */
class Buckets {
  private readonly b = new Map<string, { tokens: number; at: number }>();
  private readonly now: () => number;
  // no parameter properties in the engine's files: the engine runs them with Node's type stripping
  constructor(now: () => number) { this.now = now; }
  take(key: string): boolean {
    const now = this.now();
    const s = this.b.get(key) ?? { tokens: CALL_LIMITS.signalBurst, at: now };
    s.tokens = Math.min(CALL_LIMITS.signalBurst, s.tokens + ((now - s.at) / 1000) * CALL_LIMITS.signalsPerSecond);
    s.at = now;
    if (s.tokens < 1) { this.b.set(key, s); return false; }
    s.tokens -= 1;
    this.b.set(key, s);
    if (this.b.size > 4096) this.b.delete(this.b.keys().next().value!);
    return true;
  }
}

/** A bounded set that forgets its oldest entries. */
class Recent {
  private readonly s = new Set<string>();
  private readonly max: number;
  constructor(max: number) { this.max = max; }
  has(k: string): boolean { return this.s.has(k); }
  add(k: string): void { this.s.add(k); while (this.s.size > this.max) this.s.delete(this.s.values().next().value!); }
}

function captureProblem(capture: CallCapture, self: DeviceId, participants: ReadonlyMap<DeviceId, CallParticipant>, choices: CallChoices): CallAnswer | null {
  if (capture.screen) {
    for (const p of participants.values()) if (p.deviceId !== self && p.capture.screen) return refuse('screen-busy', 'Someone else is sharing a screen. One screen is shared at a time; ask them to stop first.');
  }
  if (capture.recording && !choices.recording) return refuse('recording-off', 'Recording is not allowed in this call. An owner or maintainer can allow it in the call\'s choices.');
  return null;
}

// ---------------------------------------------------------------- the host

export interface HostCallOptions {
  self: DeviceId;
  access: HostAccess;
  lane: () => CallLane | null;
  sink: CallSink;
  turn: () => TurnIssuer | null;
  now: () => number;
}

export class HostCall {
  readonly participants = new Map<DeviceId, CallParticipant>();
  private readonly o: HostCallOptions;
  private readonly buckets: Buckets;
  private readonly utterances = new Recent(CALL_LIMITS.utterancesKept);
  /** The peers the current roster went to, and the roster's key, so a newly connected member gets it once. */
  private rosterTo = new Set<DeviceId>();
  private rosterKey = '';
  private choicesKey = '';

  constructor(o: HostCallOptions) {
    this.o = o;
    this.buckets = new Buckets(o.now);
  }

  /** A request from a device: a member's engine over the channel, or this device's own page (`from` is then `self`). */
  handle(from: DeviceId, msg: CallUp): CallAnswer {
    if (msg.t === 'signal' || msg.t === 'capture' || msg.t === 'utterance') {
      if (!this.o.access.member(from)) return this.notAllowed(from);
      if (!this.buckets.take(from)) return refuse('limit', 'Too many call messages in a short time. Wait a moment.');
    }
    const who = this.o.access.member(from);
    if (!who) return this.notAllowed(from);
    switch (msg.t) {
      case 'join': {
        const had = this.participants.get(from);
        if (!had && this.participants.size >= CALL_LIMITS.participants) return refuse('full', `The call is full: it takes ${CALL_LIMITS.participants} people at most.`);
        const problem = captureProblem(msg.capture, from, this.participants, this.o.access.choices().choices);
        if (problem) return problem;
        this.participants.set(from, { deviceId: from, personId: who.personId, label: who.label, deviceLabel: who.deviceLabel, joinedAt: had?.joinedAt ?? this.o.now(), capture: msg.capture });
        this.broadcast();
        return OK;
      }
      case 'leave': {
        if (this.participants.has(from)) this.remove(from, 'left');
        return OK;
      }
      case 'capture': {
        const p = this.participants.get(from);
        if (!p) return refuse('not-in-call', 'This device is not in the call.');
        const problem = captureProblem(msg.capture, from, this.participants, this.o.access.choices().choices);
        if (problem) return problem;
        p.capture = msg.capture;
        this.broadcast();
        return OK;
      }
      case 'signal': {
        if (!this.participants.has(from)) return refuse('not-in-call', 'This device is not in the call.');
        if (msg.to === from || !signalWellFormed(msg)) return refuse('invalid', 'That signal is not in the expected form.');
        // the addressee must be in the call and still allowed in it; a device that is not looks exactly the same
        if (!this.participants.has(msg.to) || !this.o.access.member(msg.to)) return refuse('not-in-call', 'That device is not in the call.');
        this.deliver(msg.to, { t: 'signal', from, sid: msg.sid, type: msg.type, sdp: msg.sdp, candidate: msg.candidate });
        return OK;
      }
      case 'turn': {
        const offer = this.o.turn()?.(from) ?? null;
        return offer ? { ok: true, turn: offer } : refuse('turn-not-offered', 'The project\'s host does not offer a TURN server for calls.');
      }
      case 'utterance': {
        if (!this.participants.has(from)) return refuse('not-in-call', 'This device is not in the call.');
        if (msg.agent.deviceId !== from || msg.agent.personId !== who.personId || !this.o.access.agentOffered(msg.agent)) {
          return refuse('not-allowed', 'Only the device that offers an agent publishes its voice, and only for an agent its own person offered.');
        }
        const key = `${msg.utteranceId}:${msg.state}`;
        // a stream announced again (after a reconnect) is the same utterance: nobody is told twice
        if (this.utterances.has(key)) return OK;
        this.utterances.add(key);
        for (const to of this.participants.keys()) if (to !== from) this.deliver(to, { t: 'utterance', from, utteranceId: msg.utteranceId, agent: msg.agent, state: msg.state });
        return OK;
      }
      case 'roster': {
        this.sendRoster(from);
        return OK;
      }
    }
  }

  /** A device that may not take part: out of the call if it was in, and the same refusal whatever the reason. */
  private notAllowed(from: DeviceId): CallAnswer {
    if (this.participants.has(from)) this.remove(from, 'access-removed');
    return refuse('not-allowed', 'This device may not take part in this project\'s call.');
  }

  /** A request that arrived on the channel, already decoded or not: the answer, encoded. Malformed requests strike the peer. */
  onRequest(peer: DeviceId, body: Uint8Array): Uint8Array {
    const msg = decodeCall(body, callUpSchema);
    if (!msg) { this.o.lane()?.strike(peer); return encodeCall(refuse('invalid', 'That call message is not in the expected form.')); }
    if (peer === this.o.self) return encodeCall(refuse('invalid', 'The host does not send itself call messages.'));
    return encodeCall(this.handle(peer, msg));
  }

  /** A host is never sent call messages it did not ask for: anything that arrives is struck. */
  onMessage(peer: DeviceId): void {
    this.o.lane()?.strike(peer);
  }

  /**
   * Checks the call against the project and the connections as they are now: participants who disconnected or may no
   * longer take part leave (and are told, when still connected), a change of the room's choices is applied (recording
   * off stops every recording) and sent, and members who just connected receive the roster.
   */
  tick(): void {
    const lane = this.o.lane();
    const peers = new Set(lane?.peers() ?? []);
    for (const p of [...this.participants.values()]) {
      if (p.deviceId !== this.o.self && !peers.has(p.deviceId)) this.remove(p.deviceId, 'disconnected');
      else if (!this.o.access.member(p.deviceId)) this.remove(p.deviceId, 'access-removed');
    }
    const { choices, by } = this.o.access.choices();
    const ck = JSON.stringify([choices, by]);
    if (ck !== this.choicesKey) {
      this.choicesKey = ck;
      if (!choices.recording) for (const p of this.participants.values()) if (p.capture.recording) p.capture = { ...p.capture, recording: false };
      this.broadcast();
      return;
    }
    // a member who connected since (or who regained the call scope) gets the roster once
    for (const peer of peers) if (!this.rosterTo.has(peer) && this.o.access.member(peer)) this.sendRoster(peer);
    for (const peer of [...this.rosterTo]) if (!peers.has(peer)) this.rosterTo.delete(peer);
  }

  /** Everyone at once when the host's project closes: the members' engines find the channel gone. */
  close(): void {
    this.participants.clear();
  }

  private remove(deviceId: DeviceId, reason: CallLeftReason): void {
    if (!this.participants.delete(deviceId)) return;
    const told = new Set<DeviceId>([deviceId, ...this.participants.keys()]);
    for (const to of told) this.deliver(to, { t: 'left', deviceId, reason });
    // the host's own page hears of every departure while it is in the call (deliver covers it then)
    this.broadcast();
  }

  private roster(): CallDown {
    const { choices, by } = this.o.access.choices();
    return { t: 'roster', participants: [...this.participants.values()].sort((a, b) => a.joinedAt - b.joinedAt || (a.deviceId < b.deviceId ? -1 : 1)), choices, choicesBy: by };
  }

  private sendRoster(peer: DeviceId): void {
    if (peer === this.o.self) { this.o.sink.change(); return; }
    this.rosterTo.add(peer);
    this.o.lane()?.send(peer, encodeCall(this.roster())).catch(() => undefined);
  }

  /** The roster to every connected member who holds the call scope, and a change for this device's own page. */
  private broadcast(): void {
    const msg = this.roster();
    this.rosterKey = JSON.stringify(msg);
    this.rosterTo = new Set();
    const lane = this.o.lane();
    if (lane) {
      const body = encodeCall(msg);
      for (const peer of lane.peers()) {
        if (!this.o.access.member(peer)) continue;
        this.rosterTo.add(peer);
        lane.send(peer, body).catch(() => undefined);
      }
    }
    this.o.sink.change();
  }

  private deliver(to: DeviceId, msg: CallDown): void {
    if (to === this.o.self) { applyLocal(this.o.sink, this.o.self, msg, this.participants.has(this.o.self)); return; }
    this.o.lane()?.send(to, encodeCall(msg)).catch(() => undefined);
  }

  /** For the view: the roster's key changes whenever anything the members see changes (tests). */
  get key(): string { return this.rosterKey; }
}

/** A message for this device's own page, as the host would send it to a member. */
function applyLocal(sink: CallSink, self: DeviceId, msg: CallDown, inCall: boolean): void {
  if (msg.t === 'signal') { if (inCall) sink.signal({ from: msg.from, sid: msg.sid, type: msg.type, sdp: msg.sdp, candidate: msg.candidate }); return; }
  if (msg.t === 'left') { if (inCall || msg.deviceId === self) sink.left(msg.deviceId, msg.reason); return; }
  if (msg.t === 'utterance') { if (inCall) sink.utterance({ from: msg.from, utteranceId: msg.utteranceId, agent: msg.agent, state: msg.state }); return; }
  sink.change();
}

// ---------------------------------------------------------------- a member

export interface ReplicaCallOptions {
  self: DeviceId;
  hostPeer: () => DeviceId;
  lane: () => CallLane | null;
  sink: CallSink;
  now: () => number;
  /** How long a request to the host waits (5 s). */
  requestMs?: number;
  /** How long after a failed rejoin the next is tried (2 s). */
  retryMs?: number;
}

/** Refusals after which this device stops asking to join by itself: the person decides what to do next. */
const FINAL: ReadonlySet<CallCode> = new Set<CallCode>(['not-allowed', 'full', 'screen-busy', 'recording-off', 'invalid']);

export class ReplicaCall {
  wanted = false;
  joined = false;
  /** What this device's page captures now, as last set: a rejoin after a reconnect sends exactly this, never more. */
  capture: CallCapture = IDLE_CAPTURE;
  roster: CallParticipant[] = [];
  choices: CallChoices = DEFAULT_CALL_CHOICES;
  choicesBy: CallChoicesBy = { captions: null, transcript: null, recording: null, mediaToAgents: null };
  refusal: { code: CallCode; message: string } | null = null;
  link: 'connected' | 'reconnecting' | 'offline' = 'offline';
  /** Whether the host offered TURN the last time this device asked. */
  hostTurn = false;
  private readonly o: ReplicaCallOptions;
  private n = 0;
  private rejoining = false;
  private retryAt = 0;
  private readonly utterances = new Recent(CALL_LIMITS.utterancesKept);
  private closed = false;

  constructor(o: ReplicaCallOptions) {
    this.o = o;
  }

  private connected(): CallLane | null {
    const lane = this.o.lane();
    return lane && lane.peers().includes(this.o.hostPeer()) ? lane : null;
  }

  /** One request to the host; a channel that is not up, or a lost answer, is `not-connected`. */
  async ask(msg: CallUp): Promise<CallAnswer> {
    const lane = this.connected();
    if (!lane) return refuse('not-connected', 'This device is not connected to the project\'s host, so the call cannot reach it. Text and project work go on, and the call reconnects when it can.');
    try {
      const reply = await lane.request(this.o.hostPeer(), `call.${++this.n}`, encodeCall(msg), this.o.requestMs ?? 5_000);
      return decodeCall(reply, callAnswerSchema) ?? refuse('failed', 'The host answered the call message with something else.');
    } catch {
      return refuse('not-connected', 'The project\'s host did not answer the call message in time. Text and project work go on, and the call reconnects when it can.');
    }
  }

  async join(capture: CallCapture): Promise<CallAnswer> {
    this.wanted = true;
    this.capture = capture;
    this.refusal = null;
    const r = await this.ask({ t: 'join', capture });
    if (r.ok) { this.joined = true; this.ensureSelf(); }
    else if (FINAL.has(r.code)) { this.wanted = false; this.refusal = { code: r.code, message: r.message }; }
    // not connected: wanted stays, and the tick joins once the host is back
    this.o.sink.change();
    return r;
  }

  async leave(): Promise<CallAnswer> {
    this.wanted = false;
    const was = this.joined;
    this.joined = false;
    this.capture = { ...this.capture, camera: false, screen: false, recording: false };
    this.roster = this.roster.filter((p) => p.deviceId !== this.o.self);
    this.o.sink.change();
    return was ? this.ask({ t: 'leave' }) : OK;
  }

  async setCapture(capture: CallCapture): Promise<CallAnswer> {
    const before = this.capture;
    this.capture = capture;
    if (!this.joined) { this.o.sink.change(); return OK; }
    const r = await this.ask({ t: 'capture', capture });
    // refused (a second screen, recording not allowed): the page keeps what the host has
    if (!r.ok && r.code !== 'not-connected') this.capture = before;
    this.o.sink.change();
    return r;
  }

  signal(to: DeviceId, s: { sid: string; type: SignalKind; sdp: string | null; candidate: IceCandidate | null }): Promise<CallAnswer> {
    if (!this.joined) return Promise.resolve(refuse('not-in-call', 'This device is not in the call.'));
    return this.ask({ t: 'signal', to, ...s });
  }

  async turn(): Promise<TurnOffer | null> {
    const r = await this.ask({ t: 'turn' });
    this.hostTurn = r.ok && !!r.turn;
    return r.ok && r.turn ? r.turn : null;
  }

  utterance(utteranceId: string, agent: AgentRef, state: 'start' | 'end'): Promise<CallAnswer> {
    if (!this.joined) return Promise.resolve(refuse('not-in-call', 'This device is not in the call.'));
    return this.ask({ t: 'utterance', utteranceId, agent, state });
  }

  /** A message on the channel: only the host's are taken; anything else, or anything malformed, strikes its sender. */
  onMessage(peer: DeviceId, body: Uint8Array): void {
    if (this.closed) return;
    if (peer !== this.o.hostPeer()) { this.o.lane()?.strike(peer); return; }
    const msg = decodeCall(body, callDownSchema);
    if (!msg) { this.o.lane()?.strike(peer); return; }
    this.apply(msg);
  }

  /** A member is never asked anything on the call channel. */
  onRequest(peer: DeviceId): Uint8Array {
    this.o.lane()?.strike(peer);
    return encodeCall(refuse('invalid', 'A member answers no call requests.'));
  }

  private apply(msg: CallDown): void {
    switch (msg.t) {
      case 'roster': {
        this.roster = msg.participants;
        this.choices = msg.choices;
        this.choicesBy = msg.choicesBy;
        const mine = msg.participants.find((p) => p.deviceId === this.o.self);
        if (this.joined && !mine) this.joined = false; // the host no longer has this device: the tick joins again if still wanted
        else if (mine && !this.wanted && !this.joined) void this.ask({ t: 'leave' }); // the host still has a device that left
        else if (mine && this.joined && this.capture.recording && !mine.capture.recording) this.capture = { ...this.capture, recording: false }; // the policy stopped it
        this.o.sink.change();
        return;
      }
      case 'signal':
        if (this.joined) this.o.sink.signal({ from: msg.from, sid: msg.sid, type: msg.type, sdp: msg.sdp, candidate: msg.candidate });
        return;
      case 'left':
        if (msg.deviceId === this.o.self) {
          this.joined = false;
          if (msg.reason === 'access-removed') { this.wanted = false; this.refusal = { code: 'not-allowed', message: 'You were taken out of the call: this device may no longer take part in this project\'s call.' }; }
        }
        this.roster = this.roster.filter((p) => p.deviceId !== msg.deviceId);
        this.o.sink.left(msg.deviceId, msg.reason);
        this.o.sink.change();
        return;
      case 'utterance': {
        const key = `${msg.utteranceId}:${msg.state}`;
        if (this.utterances.has(key)) return;
        this.utterances.add(key);
        if (this.joined) this.o.sink.utterance({ from: msg.from, utteranceId: msg.utteranceId, agent: msg.agent, state: msg.state });
        return;
      }
    }
  }

  /** A joined device is in its own roster at once, before the host's broadcast arrives. */
  private ensureSelf(): void {
    const mine = this.roster.find((p) => p.deviceId === this.o.self);
    if (mine) mine.capture = this.capture;
  }

  /**
   * Follows the link to the host: when it goes, the call is left on this side (the host lets this device go too) and the
   * page is told it is reconnecting; when it comes back, the roster is asked for and, if the person had not left, this
   * device joins again with exactly the capture its page last set (a camera or screen the person stopped stays stopped).
   */
  tick(): void {
    if (this.closed) return;
    const up = !!this.connected();
    if (!up) {
      const next = this.wanted ? 'reconnecting' : 'offline';
      if (this.link !== next || this.joined || this.roster.length) {
        this.link = next;
        if (this.joined) { this.joined = false; this.o.sink.left(this.o.self, 'host-lost'); }
        this.roster = [];
        this.o.sink.change();
      }
      return;
    }
    if (this.link !== 'connected') {
      this.link = 'connected';
      void this.ask({ t: 'roster' });
      this.o.sink.change();
    }
    if (this.wanted && !this.joined && !this.rejoining && this.o.now() >= this.retryAt) {
      this.rejoining = true;
      void this.ask({ t: 'join', capture: this.capture }).then((r) => {
        this.rejoining = false;
        if (this.closed) return;
        if (r.ok) { if (this.wanted) this.joined = true; else void this.ask({ t: 'leave' }); }
        else if (FINAL.has(r.code)) { this.wanted = false; this.refusal = { code: r.code, message: r.message }; }
        else this.retryAt = this.o.now() + (this.o.retryMs ?? 2_000);
        this.o.sink.change();
      });
    }
  }

  close(): void {
    this.closed = true;
  }
}
