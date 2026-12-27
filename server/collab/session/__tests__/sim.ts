import { createHash } from 'node:crypto';
import type { Role } from '../../../../shared/collab/access.js';
import type { SignedStatement } from '../../../../shared/collab/protocol.js';
import type { InvitationPayload, SyncChannel } from '../../../../shared/collab/sync.js';
import { proveInvitation } from '../invitation.js';
import { canonicalBytes, canonicalJson, type RandomSource } from '../../core/bytes.js';
import { newOpaqueId } from '../../core/envelope.js';
import { projectSnapshot } from '../../core/projection.js';
import { MemoryLogStore } from '../../core/store.js';
import { normaliseView } from '../view.js';
import { toWireSnapshot } from '../wire.js';
import { addDevice, makePerson, seededRandom, T0, type Person } from '../../core/__tests__/fixtures.js';
import { HostSession, MemoryHostMetaStore, type HostSessionOptions } from '../host.js';
import type { LocalIdentity } from '../local.js';
import { MemoryReplicaStore, ReplicaSession, type ReplicaSessionOptions } from '../replica.js';
import { TransportError, type SessionTransport } from '../transport.js';

/**
 * The simulation harness for package 2C: a fake clock, an in-memory network that drops, duplicates, delays, reorders
 * and partitions messages deterministically from a seed, and installations each with real core identities (person and
 * device keys, delegations) running a host or a replica session. No process, file, socket or real timer: time moves
 * only when `run` moves it, and every random choice comes from a seed.
 *
 * Hard limits: `run` processes at most `MAX_STEPS` scheduled events per call and throws past it, and `settle` gives up
 * after the simulated time it is given.
 */

const MAX_STEPS = 2_000_000;

/** Deterministic floats in [0, 1) from a seed. */
export function seededFloat(seed: string): () => number {
  let counter = 0;
  return () => createHash('sha256').update(`${seed}#${counter++}`).digest().readUInt32BE(0) / 2 ** 32;
}

interface Timer { at: number; seq: number; fn: () => void; cancelled: boolean }

export class FakeClock {
  now = T0;
  private timers: Timer[] = [];
  private seq = 0;

  schedule(delayMs: number, fn: () => void): Timer {
    const t: Timer = { at: this.now + Math.max(0, delayMs), seq: this.seq++, fn, cancelled: false };
    // kept sorted by time, then by the order scheduled; inserted from the end, where new timers usually go
    let i = this.timers.length;
    while (i > 0 && (this.timers[i - 1]!.at > t.at || (this.timers[i - 1]!.at === t.at && this.timers[i - 1]!.seq > t.seq))) i--;
    this.timers.splice(i, 0, t);
    return t;
  }

  /** The next timer due at or before `until`, taken off the list. */
  next(until: number): Timer | null {
    while (this.timers.length && this.timers[0]!.cancelled) this.timers.shift();
    if (!this.timers.length || this.timers[0]!.at > until) return null;
    return this.timers.shift()!;
  }

  get pending(): number { return this.timers.filter((t) => !t.cancelled).length; }
}

export interface Faults {
  drop: number;
  duplicate: number;
  minDelayMs: number;
  maxDelayMs: number;
}
export const CALM: Faults = { drop: 0, duplicate: 0, minDelayMs: 1, maxDelayMs: 3 };

interface Link { gen: number; up: boolean }
interface Pending { resolve: (b: Uint8Array) => void; reject: (e: Error) => void; timer: Timer; gen: number; to: string }

export interface Captured { from: string; to: string; channel: SyncChannel; kind: 'msg' | 'req' | 'res'; bytes: Uint8Array; at: number }

const flush = () => new Promise<void>((resolve) => setImmediate(resolve));

export class SimNet {
  readonly clock = new FakeClock();
  readonly nodes = new Map<string, SimNode>();
  /** Which peer answers at an address (a test can put an impostor at the host's address). */
  readonly addresses = new Map<string, string>();
  private links = new Map<string, Link>();
  private cut = new Set<string>();
  private gen = 0;
  private rngs = new Map<string, () => number>();
  faults: Faults;
  /** Every message, request and answer as it left its sender, for the tests that read what reached a peer. */
  readonly captured: Captured[] = [];
  capture = true;
  /** A test's own rule for what to lose on purpose (a replica that stops acknowledging, say): false drops it. */
  filter: ((c: Captured) => boolean) | null = null;
  readonly stats = { messages: 0, bytes: 0, dropped: 0, duplicated: 0 };

  constructor(readonly seed: string, faults: Faults = CALM) {
    this.faults = faults;
  }

  private rng(from: string, to: string): () => number {
    const key = `${from}>${to}`;
    let r = this.rngs.get(key);
    if (!r) this.rngs.set(key, (r = seededFloat(`${this.seed}:${key}`)));
    return r;
  }

  private delay(from: string, to: string): number {
    const { minDelayMs, maxDelayMs } = this.faults;
    return minDelayMs + Math.floor(this.rng(from, to)() * (maxDelayMs - minDelayMs + 1));
  }

  node(peerId: string, address = `/sim/${peerId.slice(-8)}`): SimNode {
    let n = this.nodes.get(peerId);
    if (!n) {
      this.nodes.set(peerId, (n = new SimNode(this, peerId)));
      this.addresses.set(address, peerId);
    }
    return n;
  }

  addressOf(peerId: string): string {
    for (const [a, p] of this.addresses) if (p === peerId) return a;
    throw new Error('no address');
  }

  private key(a: string, b: string): string { return a < b ? `${a}|${b}` : `${b}|${a}`; }

  link(a: string, b: string): Link | undefined {
    const l = this.links.get(this.key(a, b));
    return l?.up ? l : undefined;
  }

  connect(from: string, expected: string, addrs: readonly string[]): Promise<void> {
    return new Promise((resolve, reject) => {
      this.clock.schedule(this.delay(from, expected), () => {
        const answering = addrs.map((a) => this.addresses.get(a)).find((p) => p && this.nodes.get(p)?.online);
        if (!answering || this.cut.has(this.key(from, answering)) || !this.nodes.get(from)?.online) { reject(new TransportError('dial-failed')); return; }
        if (answering !== expected) { reject(new TransportError('identity-mismatch')); return; }
        if (this.link(from, expected)) { resolve(); return; }
        // the answering node's gate, as 2A's `allow` callback: refused, nothing connects and no handler hears of it
        const gate = this.nodes.get(expected)!.gate;
        if (gate && !gate(from)) { reject(new TransportError('denied')); return; }
        const link: Link = { gen: ++this.gen, up: true };
        this.links.set(this.key(from, expected), link);
        this.nodes.get(expected)!.emitConnect(from);
        this.nodes.get(from)!.emitConnect(expected);
        resolve();
      });
    });
  }

  /** Ends the connection between two peers, as a lost connection would (both sides hear of it). */
  sever(a: string, b: string, reason = 'connection-lost'): void {
    const l = this.links.get(this.key(a, b));
    if (!l?.up) return;
    l.up = false;
    this.nodes.get(a)?.lost(b, l.gen, reason);
    this.nodes.get(b)?.lost(a, l.gen, reason);
  }

  partition(a: string, b: string): void {
    this.cut.add(this.key(a, b));
    this.sever(a, b);
  }

  heal(a: string, b: string): void { this.cut.delete(this.key(a, b)); }
  healAll(): void { this.cut.clear(); }

  /** Takes a peer off the network (its process stopped): every connection ends, and dials to it fail until `up`. */
  down(peer: string): void {
    const n = this.nodes.get(peer);
    if (!n) return;
    n.online = false;
    for (const other of this.nodes.keys()) if (other !== peer) this.sever(peer, other, 'stopped');
    n.clearHandlers();
  }

  up(peer: string): void {
    const n = this.nodes.get(peer);
    if (n) n.online = true;
  }

  /** Sends bytes over the link, with the network's faults. `deliver` runs at the far end if the same connection is still up. */
  transmit(from: string, to: string, channel: SyncChannel, kind: Captured['kind'], bytes: Uint8Array, deliver: () => void): void {
    const link = this.link(from, to);
    if (!link) return;
    const record: Captured = { from, to, channel, kind, bytes, at: this.clock.now };
    if (this.filter && !this.filter(record)) { this.stats.dropped++; return; }
    if (this.capture) this.captured.push(record);
    this.stats.messages++;
    this.stats.bytes += bytes.byteLength;
    const rng = this.rng(from, to);
    const copies = rng() < this.faults.duplicate ? 2 : 1;
    if (copies === 2) this.stats.duplicated++;
    for (let i = 0; i < copies; i++) {
      if (rng() < this.faults.drop) { this.stats.dropped++; continue; }
      const gen = link.gen;
      this.clock.schedule(this.delay(from, to), () => {
        const now = this.link(from, to);
        if (now && now.gen === gen) deliver();
      });
    }
  }

  every(ms: number, fn: () => void): () => void {
    let stopped = false;
    const loop = () => { if (stopped) return; fn(); this.clock.schedule(ms, loop); };
    this.clock.schedule(ms, loop);
    return () => { stopped = true; };
  }

  /** Moves time forward by `ms`, running everything due on the way. */
  async run(ms: number): Promise<void> {
    const until = this.clock.now + ms;
    let steps = 0;
    for (let t = this.clock.next(until); t; t = this.clock.next(until)) {
      if (++steps > MAX_STEPS) throw new Error('the simulation ran more steps than its limit');
      this.clock.now = Math.max(this.clock.now, t.at);
      t.fn();
      await flush();
    }
    this.clock.now = until;
    await flush();
  }

  /** Runs in steps until `done` holds, or throws after `maxMs` of simulated time. */
  async settle(done: () => boolean, maxMs = 120_000, stepMs = 250): Promise<number> {
    const start = this.clock.now;
    while (!done()) {
      if (this.clock.now - start > maxMs) throw new Error(`the simulation did not settle within ${maxMs} ms`);
      await this.run(stepMs);
    }
    return this.clock.now - start;
  }

  /** Every byte sent towards one peer, as one string, for leak searches. */
  bytesTo(peer: string, since = 0): string {
    return this.captured.filter((c) => c.to === peer && c.at >= since).map((c) => Buffer.from(c.bytes).toString('utf8')).join('\n');
  }
}

export class SimNode implements SessionTransport {
  online = true;
  /** A test's hook on this node's answers, to stand in for refusals a later host will send. */
  replyFilter: ((channel: SyncChannel, reply: Uint8Array) => Uint8Array) | null = null;
  /** Who may connect to this node, asked before every inbound connection as 2A's node asks its `allow` callback. */
  gate: ((peer: string) => boolean) | null = null;
  private messageHandlers = new Map<SyncChannel, Set<(peer: string, body: Uint8Array) => void>>();
  private requestHandlers = new Map<SyncChannel, (peer: string, id: string, body: Uint8Array) => Uint8Array | Promise<Uint8Array>>();
  private connectHandlers = new Set<(peer: string) => void>();
  private disconnectHandlers = new Set<(peer: string, reason: string) => void>();
  private pending = new Map<string, Pending>();

  constructor(private readonly net: SimNet, readonly localPeer: string) {}

  clearHandlers(): void {
    this.messageHandlers.clear();
    this.requestHandlers.clear();
    this.connectHandlers.clear();
    this.disconnectHandlers.clear();
    for (const [id, p] of this.pending) { this.net.clock.schedule(0, () => p.reject(new TransportError('stopped'))); p.timer.cancelled = true; this.pending.delete(id); }
  }

  emitConnect(peer: string): void { for (const h of [...this.connectHandlers]) h(peer); }

  lost(peer: string, gen: number, reason: string): void {
    for (const [id, p] of this.pending) {
      if (p.to === peer && p.gen === gen) { p.timer.cancelled = true; this.pending.delete(id); p.reject(new TransportError('connection-lost')); }
    }
    for (const h of [...this.disconnectHandlers]) h(peer, reason);
  }

  connect(peer: string, addresses: readonly string[]): Promise<void> {
    return this.net.connect(this.localPeer, peer, addresses);
  }

  disconnect(peer: string): void { this.net.sever(this.localPeer, peer, 'requested'); }

  async send(peer: string, channel: SyncChannel, body: Uint8Array): Promise<unknown> {
    if (!this.net.link(this.localPeer, peer)) throw new TransportError('not-connected');
    const bytes = new Uint8Array(body);
    this.net.transmit(this.localPeer, peer, channel, 'msg', bytes, () => this.net.nodes.get(peer)?.receive(this.localPeer, channel, bytes));
    return 'sent';
  }

  request(peer: string, channel: SyncChannel, id: string, body: Uint8Array, options: { timeoutMs: number }): Promise<Uint8Array> {
    const link = this.net.link(this.localPeer, peer);
    if (!link) return Promise.reject(new TransportError('not-connected'));
    if (this.pending.has(id)) return Promise.reject(new TransportError('duplicate-id'));
    return new Promise((resolve, reject) => {
      const timer = this.net.clock.schedule(options.timeoutMs, () => { if (this.pending.delete(id)) reject(new TransportError('deadline')); });
      this.pending.set(id, { resolve, reject, timer, gen: link.gen, to: peer });
      const bytes = new Uint8Array(body);
      this.net.transmit(this.localPeer, peer, channel, 'req', bytes, () => this.net.nodes.get(peer)?.answer(this.localPeer, channel, id, bytes));
    });
  }

  receive(from: string, channel: SyncChannel, body: Uint8Array): void {
    for (const h of [...(this.messageHandlers.get(channel) ?? [])]) h(from, body);
  }

  answer(from: string, channel: SyncChannel, id: string, body: Uint8Array): void {
    const handler = this.requestHandlers.get(channel);
    if (!handler) return;
    void Promise.resolve().then(() => handler(from, id, body)).then((reply) => {
      const bytes = new Uint8Array(this.replyFilter ? this.replyFilter(channel, reply) : reply);
      this.net.transmit(this.localPeer, from, channel, 'res', bytes, () => this.net.nodes.get(from)?.resolved(id, bytes));
    }, () => {});
  }

  resolved(id: string, body: Uint8Array): void {
    const p = this.pending.get(id);
    if (!p) return;
    this.pending.delete(id);
    p.timer.cancelled = true;
    p.resolve(body);
  }

  onMessage(channel: SyncChannel, handler: (peer: string, body: Uint8Array) => void): () => void {
    let set = this.messageHandlers.get(channel);
    if (!set) this.messageHandlers.set(channel, (set = new Set()));
    set.add(handler);
    return () => { set!.delete(handler); };
  }

  onRequest(channel: SyncChannel, handler: (peer: string, id: string, body: Uint8Array) => Uint8Array | Promise<Uint8Array>): () => void {
    this.requestHandlers.set(channel, handler);
    return () => { if (this.requestHandlers.get(channel) === handler) this.requestHandlers.delete(channel); };
  }

  onConnect(handler: (peer: string) => void): () => void { this.connectHandlers.add(handler); return () => { this.connectHandlers.delete(handler); }; }
  onDisconnect(handler: (peer: string, reason: string) => void): () => void { this.disconnectHandlers.add(handler); return () => { this.disconnectHandlers.delete(handler); }; }
}

let rawIds = 0;
const parseJson = (bytes: Uint8Array) => JSON.parse(Buffer.from(bytes).toString('utf8')) as Record<string, any>;

/** A peer driven by hand, to send what a well-behaved replica never would. */
export class RawPeer {
  constructor(readonly w: World, readonly node: SimNode) {}
  /** Sends a request without moving time. */
  fire(body: unknown): Promise<Uint8Array> {
    return this.node.request(this.w.hostNode.localPeer, 'control', `raw-${++rawIds}`, canonicalBytes(body), { timeoutMs: 5000 });
  }
  async connect(): Promise<boolean> {
    const done = this.node.connect(this.w.hostNode.localPeer, ['/sim/host']).then(() => true, () => false);
    await this.w.net.run(20);
    return done;
  }
  async request(body: unknown): Promise<Record<string, any>> {
    const reply = this.fire(body);
    reply.catch(() => {});
    await this.w.net.run(50);
    return parseJson(await reply);
  }
  /** Asks the host's door (second fix pass): this connection's challenge and the step it must take. */
  door(): Promise<Record<string, any>> { return this.request({ t: 'door' }); }
  /** Proves an invitation at the door from its secret, as a guest's replica does. */
  async prove(payload: InvitationPayload): Promise<Record<string, any>> {
    const door = await this.door();
    return this.request({ t: 'prove', invitationId: payload.invitationId, ...proveInvitation(payload, { host: this.w.hostNode.localPeer, guest: this.node.localPeer, nonce: door.nonce }) });
  }
  /** Presents a delegation at the door, as a member's other device does. */
  async present(delegation: SignedStatement): Promise<Record<string, any>> {
    await this.door();
    return this.request({ t: 'present', delegation });
  }
  get connected(): boolean { return !!this.w.net.link(this.node.localPeer, this.w.hostNode.localPeer); }
}

// ---------------------------------------------------------------- installations

/** Whether a replica's copy is exactly what a fresh permitted snapshot from the host would give it now. */
export function copyMatchesHost(w: World, h: ReplicaHandle): boolean {
  const snap = projectSnapshot(w.host.state, h.person.key.personId);
  if (!snap || !h.session.copy) return false;
  return canonicalJson(normaliseView(h.session.copy)) === canonicalJson(normaliseView(toWireSnapshot(snap)));
}

/** Whether every command of a replica has its final answer. */
export const outboxSettled = (h: ReplicaHandle): boolean => h.session.commands.every((e) => e.durability === 'accepted' || e.durability === 'rejected' || e.durability === 'reconcile');

export function localOf(p: Person, device = 0): LocalIdentity {
  const d = p.devices[device]!;
  return { personId: p.key.personId, label: p.label, device: d, delegation: p.delegations.get(d.deviceId)! };
}

/** An opaque id, as the core requires for new resources, scopes and grants: the core's own helper, drawn from the test's seed. */
export const randomId = (random: RandomSource, prefix: string): string => newOpaqueId(random, prefix);

export interface ReplicaHandle {
  name: string;
  person: Person;
  device: number;
  node: SimNode;
  store: MemoryReplicaStore;
  session: ReplicaSession;
  skewMs: number;
  stopTicks: () => void;
  options: Omit<ReplicaSessionOptions, 'transport' | 'store' | 'clock' | 'random' | 'local' | 'app'>;
  restarts: number;
}

/**
 * A world: one host installation and any number of replica installations on one simulated network. Each installation
 * ticks every `tickMs` of simulated time, as the engine's binding would.
 */
export class World {
  readonly net: SimNet;
  readonly random: RandomSource;
  readonly cursorKey = new Uint8Array(32).fill(9);
  hostPerson!: Person;
  hostNode!: SimNode;
  hostStore = new MemoryLogStore();
  /** Where the host keeps its generation schedule, kept across its restarts as the binding's store would. */
  hostMeta = new MemoryHostMetaStore();
  host!: HostSession;
  private hostTicks: () => void = () => {};
  private hostOptions: Partial<HostSessionOptions> = {};
  private hostRestarts = 0;
  hostSkewMs = 0;
  readonly replicas = new Map<string, ReplicaHandle>();

  constructor(readonly seed: string, faults: Faults = CALM, readonly tickMs = 500) {
    this.net = new SimNet(seed, faults);
    this.random = seededRandom(`${seed}:world`);
  }

  person(label: string): Person {
    return makePerson(this.random, label);
  }

  addDevice(p: Person): number {
    addDevice(p, this.random);
    return p.devices.length - 1;
  }

  createHost(p: Person, options: Partial<HostSessionOptions> = {}, name = 'Shared project'): HostSession {
    this.hostPerson = p;
    this.hostOptions = options;
    this.hostNode = this.net.node(p.devices[0]!.deviceId, '/sim/host');
    // every inbound connection asks the host first, as the engine's binding wires `admits` into 2A's `allow`
    this.hostNode.gate = (peer) => this.host.admits(peer);
    this.host = HostSession.create(this.hostSessionOptions(), { name });
    this.hostTicks = this.net.every(this.tickMs, () => this.host.tick());
    return this.host;
  }

  private hostSessionOptions(): HostSessionOptions {
    return {
      transport: this.hostNode, store: this.hostStore, clock: () => this.net.clock.now + this.hostSkewMs,
      random: seededRandom(`${this.seed}:host:${this.hostRestarts}`), local: localOf(this.hostPerson), cursorKey: this.cursorKey, app: 'host-test',
      meta: this.hostMeta,
      ...this.hostOptions,
    };
  }

  /** Stops the host's process and starts it again from its store, with the same cursor key. */
  restartHost(): HostSession {
    this.hostTicks();
    this.host.close();
    this.net.down(this.hostNode.localPeer);
    this.net.up(this.hostNode.localPeer);
    this.hostRestarts++;
    this.host = HostSession.open(this.hostSessionOptions());
    this.hostTicks = this.net.every(this.tickMs, () => this.host.tick());
    return this.host;
  }

  invite(role: Role, over: { lifetimeMs?: number; invitee?: string | null } = {}) {
    return this.host.invite({ role, addrs: ['/sim/host'], ...over });
  }

  addReplica(name: string, p: Person, options: ReplicaHandle['options'], device = 0, skewMs = 0): ReplicaHandle {
    const node = this.net.node(p.devices[device]!.deviceId, `/sim/${name}`);
    const store = new MemoryReplicaStore();
    const handle: ReplicaHandle = { name, person: p, device, node, store, session: null as unknown as ReplicaSession, skewMs, stopTicks: () => {}, options, restarts: 0 };
    this.startReplica(handle);
    this.replicas.set(name, handle);
    return handle;
  }

  private startReplica(h: ReplicaHandle): void {
    h.session = new ReplicaSession({
      transport: h.node, store: h.store, clock: () => this.net.clock.now + h.skewMs, random: seededRandom(`${this.seed}:${h.name}:${h.restarts}`),
      local: localOf(h.person, h.device), app: 'replica-test', ...h.options,
    });
    h.stopTicks = this.net.every(this.tickMs, () => h.session.tick());
    h.session.start();
  }

  /** Stops a replica's process and starts it again from its store, without its invitation unless the store still needs it. */
  restartReplica(name: string, keepOffline = false): ReplicaHandle {
    const h = this.replicas.get(name)!;
    h.stopTicks();
    h.session.close();
    this.net.down(h.node.localPeer);
    h.restarts++;
    if (keepOffline) return h;
    this.net.up(h.node.localPeer);
    this.startReplica(h);
    return h;
  }

  /** Brings a replica stopped with `restartReplica(name, true)` back. */
  bootReplica(name: string): ReplicaHandle {
    const h = this.replicas.get(name)!;
    this.net.up(h.node.localPeer);
    this.startReplica(h);
    return h;
  }

  /** Invites and joins a person as a replica, and waits until it is connected. */
  async join(name: string, p: Person, role: Role, options: Partial<ReplicaHandle['options']> = {}): Promise<ReplicaHandle> {
    const inv = this.invite(role);
    if (inv.result.kind !== 'outcome' || inv.result.outcome.status !== 'accepted') throw new Error('the invitation was not recorded');
    const h = this.addReplica(name, p, { invitation: inv.text, ...options });
    await this.net.settle(() => h.session.state === 'connected', 60_000);
    return h;
  }
}
