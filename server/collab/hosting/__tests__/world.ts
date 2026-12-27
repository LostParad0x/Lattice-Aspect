import type { Role } from '../../../../shared/collab/access.js';
import type { SyncChannel } from '../../../../shared/collab/sync.js';
import { dedupKeyOf } from '../../core/log.js';
import { MemoryLogStore } from '../../core/store.js';
import { addDevice, makePerson, seededRandom, type Person } from '../../core/__tests__/fixtures.js';
import { HostSession, MemoryHostMetaStore } from '../../session/host.js';
import { MemoryReplicaStore, ReplicaSession } from '../../session/replica.js';
import { localOf, randomId, SimNet, type Faults, CALM, type SimNode } from '../../session/__tests__/sim.js';
import type { HostingLane } from '../lane.js';
import { HostingNode, type HostingSessions } from '../node.js';
import { storeHead } from '../log-copy.js';
import { MemoryHostingStore } from '../store.js';
import type { ProjectContent } from '../content.js';

/**
 * Package 7A's simulation: installations on the session layer's simulated network (fake clock, seeded faults, restarts),
 * each holding one project through a `HostingNode` on in-memory stores that survive its restarts, as a project's SQLite
 * store would. The hosting lane is one more channel of the simulated node. Nothing here starts a process or a timer.
 */

const LANE = 'hosting' as unknown as SyncChannel;

/** The hosting lane over a simulated node. */
export function simLane(node: SimNode, net: SimNet): HostingLane {
  return {
    localPeer: node.localPeer,
    request: (peer, id, body, timeoutMs) => node.request(peer, LANE, id, body, { timeoutMs }),
    onRequest: (handler) => node.onRequest(LANE, handler),
    connect: (peer, addrs) => node.connect(peer, addrs.length ? addrs : [net.addressOf(peer)]),
  };
}

export interface Install {
  name: string;
  person: Person;
  device: number;
  node: SimNode;
  address: string;
  logStore: MemoryLogStore;
  replicaStore: MemoryReplicaStore;
  hostingStore: MemoryHostingStore;
  hostMeta: MemoryHostMetaStore;
  hn: HostingNode;
  join: ConstructorParameters<typeof HostingNode>[0]['join'];
  stopTicks: () => void;
  closeSessions: () => void;
  restarts: number;
  up: boolean;
}

export class HostingWorld {
  readonly net: SimNet;
  readonly random;
  readonly cursorKeys = new Map<string, Uint8Array>();
  readonly installs = new Map<string, Install>();
  projectId = '';
  /** Package 7C: a stand-in for an installation's documents and files (none by default). */
  contentFor: ((name: string) => ProjectContent | null) | null = null;
  /** Every moment at which more than one device both held a host session and was named host by its own log. */
  readonly twoHosts: number[] = [];

  constructor(readonly seed: string, faults: Faults = CALM, readonly tickMs = 250) {
    this.net = new SimNet(seed, faults);
    this.random = seededRandom(`${seed}:world`);
    this.net.every(tickMs, () => this.checkOneHost());
  }

  person(label: string): Person { return makePerson(this.random, label); }
  addDevice(p: Person): number { addDevice(p, this.random); return p.devices.length - 1; }
  id(prefix = 'r'): string { return randomId(this.random, prefix); }

  get(name: string): Install { return this.installs.get(name)!; }

  /**
   * One host per incarnation at every tick. Two incarnations hosted at once is what a returning old host is until it
   * learns it was superseded (a partitioned process cannot be stopped instantly; BRIEF.md 13.4), recorded apart.
   */
  private checkOneHost(): void {
    const byIncarnation = new Map<string, number>();
    for (const i of this.installs.values()) {
      if (!i.up || !i.hn.host) continue;
      const a = i.hn.host.state.authority;
      if (a.hostDeviceId === i.node.localPeer) byIncarnation.set(a.incarnationId, (byIncarnation.get(a.incarnationId) ?? 0) + 1);
    }
    if ([...byIncarnation.values()].some((n) => n > 1)) this.twoHosts.push(this.net.clock.now);
    if (byIncarnation.size > 1) this.twoLineages.push(this.net.clock.now);
  }
  readonly twoLineages: number[] = [];

  private makeInstall(name: string, person: Person, device: number, join: Install['join']): Install {
    const peer = person.devices[device]!.deviceId, address = `/sim/${name}`;
    const node = this.net.node(peer, address);
    const i: Install = {
      name, person, device, node, address, logStore: new MemoryLogStore(), replicaStore: new MemoryReplicaStore(), hostingStore: new MemoryHostingStore(),
      hostMeta: new MemoryHostMetaStore(), hn: null as unknown as HostingNode, join, stopTicks: () => {}, closeSessions: () => {}, restarts: 0, up: true,
    };
    this.cursorKeys.set(name, new Uint8Array(32).fill(this.cursorKeys.size + 3));
    this.installs.set(name, i);
    return i;
  }

  private start(i: Install): void {
    const random = seededRandom(`${this.seed}:${i.name}:${i.restarts}`), clock = () => this.net.clock.now, local = localOf(i.person, i.device);
    const lane = simLane(i.node, this.net);
    let host: HostSession | null = null, replica: ReplicaSession | null = null;
    // as the binding detaches and re-attaches the project's transport: the open session closes and every connection ends
    const switchOver = () => {
      host?.close(); host = null;
      try { replica?.stop(); replica?.close(); } catch { /* switching anyway */ }
      replica = null;
      for (const other of this.installs.values()) if (other !== i) this.net.sever(i.node.localPeer, other.node.localPeer, 'role-changed');
    };
    const sessions: HostingSessions = {
      openHost: () => {
        switchOver();
        host = HostSession.open({ transport: i.node, store: i.logStore, clock, random, local, cursorKey: this.cursorKeys.get(i.name)!, app: 'hosting-test', meta: i.hostMeta });
        return host;
      },
      openReplica: (input) => {
        switchOver();
        const loaded = i.replicaStore.load().meta;
        const join = input.join;
        if (!loaded && !join?.invitation && !join?.project) return null;
        replica = new ReplicaSession({
          transport: i.node, store: i.replicaStore, clock, random, local, app: 'hosting-test',
          ...(join?.invitation && !loaded ? { invitation: join.invitation } : {}), ...(join?.project && !loaded ? { project: join.project } : {}),
          onAuthority: input.onAuthority, redirect: input.redirect,
        });
        replica.start();
        return replica;
      },
      closeAll: () => switchOver(),
      lane: () => lane,
    };
    i.closeSessions = () => { host?.close(); try { replica?.stop(); replica?.close(); } catch { /* closing anyway */ } };
    i.hn = new HostingNode({
      projectId: this.projectId, sessions, logStore: i.logStore, replicaStore: i.replicaStore, hostingStore: i.hostingStore,
      clock, random, local, app: 'hosting-test', join: i.join, addrs: () => [i.address], content: this.contentFor?.(i.name) ?? null,
    });
    lane.onRequest((peer, _id, body) => i.hn.onLane(peer, body));
    // every inbound connection asks the device, as the binding wires its gate: a host its session, anything else lets members try
    i.node.gate = (peer) => (i.hn.host ? i.hn.host.admits(peer) : true);
    i.stopTicks = this.net.every(this.tickMs, () => i.hn.tick());
  }

  /** A new project hosted by `name`. */
  create(name: string, person: Person): Install {
    const i = this.makeInstall(name, person, 0, undefined);
    const made = HostSession.create({ transport: i.node, store: i.logStore, clock: () => this.net.clock.now, random: seededRandom(`${this.seed}:create`), local: localOf(person), cursorKey: this.cursorKeys.get(name)!, app: 'hosting-test', meta: i.hostMeta }, { name: 'Shared project' });
    this.projectId = made.state.projectId;
    made.close();
    this.start(i);
    return i;
  }

  /** Invites a person from the current host and joins them; resolves when connected. */
  async join(name: string, person: Person, role: Role, via: string): Promise<Install> {
    const host = this.get(via);
    const inv = host.hn.host!.invite({ role, addrs: [host.address] });
    if (inv.result.kind !== 'outcome' || inv.result.outcome.status !== 'accepted') throw new Error('the invitation was not recorded');
    const i = this.makeInstall(name, person, 0, { invitation: inv.text });
    this.start(i);
    await this.net.settle(() => i.hn.replica?.state === 'connected', 60_000);
    return i;
  }

  /** Another device of a member, joining from the project and its host. */
  async second(name: string, person: Person, device: number, via: string): Promise<Install> {
    const host = this.get(via);
    const i = this.makeInstall(name, person, device, { project: { projectId: this.projectId, host: { peerId: host.node.localPeer, addrs: [host.address] } } });
    this.start(i);
    await this.net.settle(() => i.hn.replica?.state === 'connected', 60_000);
    return i;
  }

  /** The device's process stops: its node closes and it leaves the network. Stores are kept. */
  kill(name: string): void {
    const i = this.get(name);
    i.stopTicks();
    i.hn.close();
    i.closeSessions();
    this.net.down(i.node.localPeer);
    i.up = false;
  }

  /** It starts again from its stores. */
  boot(name: string): Install {
    const i = this.get(name);
    i.restarts++;
    this.net.up(i.node.localPeer);
    i.up = true;
    this.start(i);
    return i;
  }

  restart(name: string): Install { this.kill(name); return this.boot(name); }

  /** The installation whose node hosts now (exactly one, or throws). */
  host(): Install {
    const hosts = [...this.installs.values()].filter((i) => i.up && i.hn.host && i.hn.host.state.authority.hostDeviceId === i.node.localPeer);
    if (hosts.length !== 1) throw new Error(`expected one host, found ${hosts.map((h) => h.name).join(', ') || 'none'}`);
    return hosts[0]!;
  }

  /** How many events in a device's full log carry each command's deduplication key. */
  keyCounts(name: string): Map<string, number> {
    const counts = new Map<string, number>();
    const store = this.get(name).logStore;
    for (let after = 0; ;) {
      const page = store.readEvents(after, 500);
      if (!page.length) break;
      for (const e of page) if (e.commandKey) counts.set(dedupKeyOf(e.commandKey), (counts.get(dedupKeyOf(e.commandKey)) ?? 0) + 1);
      after = page[page.length - 1]!.seq;
    }
    return counts;
  }

  head(name: string) { return storeHead(this.get(name).logStore); }

  /** Moves simulated time until a promise that waits on the network settles. */
  async drive<T>(p: Promise<T>, maxMs = 30_000): Promise<T> {
    let done = false, value: T | undefined, error: unknown = null;
    p.then((v) => { done = true; value = v; }, (e) => { done = true; error = e ?? new Error('rejected'); });
    await this.net.settle(() => done, maxMs, 25);
    if (error) throw error;
    return value as T;
  }

  /** A member's device offers to keep the project, and the offer is accepted. */
  async ready(name: string): Promise<void> {
    const i = this.get(name);
    const r = i.hn.offerDevice();
    if (!r.ok) throw new Error(`the offer was refused: ${r.code} ${r.detail}`);
    await this.net.settle(() => i.hn.replica!.commands.every((c) => c.durability === 'accepted'), 30_000);
  }

  /** A resource declared by a member's replica (or the host's own person). */
  declare(name: string, label: string) {
    const i = this.get(name);
    const payload = { resourceId: this.id('r'), kind: 'doc', name: label, scopeId: 'project' };
    if (i.hn.host) return i.hn.host.submitLocal('resource.declare', payload);
    return i.hn.replica!.submit('resource.declare', payload);
  }
}
