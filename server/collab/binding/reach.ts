import type { CollabReachView } from '../../../shared/collab/ipc.js';
import type { PeerNode } from '../net/index.js';
import { canonicalAddress, type CodeEndpoint } from '../projects/compact.js';
import { addressKind, type AddressKind } from '../reach/addresses.js';
import { checkFirewall, type FirewallState, type ScriptRunner } from '../reach/firewall.js';
import { PortMapper, type MapperDeps, type ReachState } from '../reach/mapper.js';
import type { ProjectStore } from '../store/project-store.js';

/**
 * How this device is reached from other networks, as the engine binding keeps it (Shared projects package Z2): the router's
 * forwarding (reach/mapper.ts) made while the node listens for a shared or joined project and removed when it stops; the
 * addresses an invitation or a reconnect link names, in the order a guest should try them; what Windows Firewall will do;
 * and each project's book of where its other devices were last reached, so that after one side's address changes the
 * other can be dialled and told.
 */

export interface ReachOptions {
  /** The router access: injected in tests (a stand-in router); null when there is none (the mapper says `no-router`). */
  mapper: MapperDeps | null;
  /** Windows Firewall's read-only check: injected in tests, PowerShell otherwise. */
  firewall?: ScriptRunner;
  /** The program that listens (the engine's own executable). */
  program?: string;
  platform?: NodeJS.Platform;
  classify?(address: string): AddressKind;
  now(): number;
  onChange(view: CollabReachView, previous: CollabReachView | null): void;
}

const FIREWALL_EVERY_MS = 10 * 60_000;
const BOOK = 'binding.whereabouts';
const BOOK_DEVICES = 64;
const ORDER: Record<AddressKind, number> = { public: 0, private: 1, shared: 2, loopback: 3, 'link-local': 9, unspecified: 9, other: 9 };

const ipOf = (canonical: string) => canonical.split('/')[2] ?? '';

export class ReachKeeper {
  private readonly o: ReachOptions;
  private readonly mapper: PortMapper;
  private firewall: FirewallState = 'unknown';
  private firewallAt = 0;
  private firewallRunning: Promise<void> | null = null;
  private node: PeerNode | null = null;
  private last: CollabReachView | null = null;

  constructor(o: ReachOptions) {
    this.o = o;
    this.mapper = new PortMapper(o.mapper ? { ...o.mapper, ...(o.classify ? { classify: o.classify } : {}) } : null, () => this.changed());
  }

  private kind(address: string): AddressKind { return (this.o.classify ?? addressKind)(address); }

  /**
   * Where this device is reached now, each in the canonical form an invitation carries: the router's public address
   * first, then global and private addresses it listens on, then a provider's shared range (a private network such as
   * Tailscale), loopback only when there is nothing else. Link-local, wildcard and relay circuit addresses are left out.
   */
  addresses(node: PeerNode | null = this.node): string[] {
    if (!node || node.mode !== 'lan') return [];
    const out: Array<{ a: string; rank: number }> = [];
    const s = this.mapper.state();
    if (s.state === 'mapped') {
      const c = canonicalAddress(`/ip4/${s.external.address}/tcp/${s.external.port}`, node.peerId);
      if (c) out.push({ a: c, rank: -1 });
    }
    for (const raw of node.listenAddresses()) {
      if (raw.includes('p2p-circuit')) continue;
      const c = canonicalAddress(raw.replace(/\/p2p\/[^/]+$/, ''), node.peerId);
      if (!c) continue;
      const rank = ORDER[this.kind(ipOf(c))];
      if (rank < 9) out.push({ a: c, rank });
    }
    const sorted = out.sort((x, y) => x.rank - y.rank).map((x) => x.a);
    const unique = [...new Set(sorted)];
    const real = unique.filter((a) => this.kind(ipOf(a)) !== 'loopback');
    return (real.length ? real : unique).slice(0, 8);
  }

  /**
   * Package Z3: where an invite code says to reach this device, from an invitation's addresses (in `addresses()`'s order):
   * the first IPv4 address, which is the router's public one when it forwards a port, else this PC's same-network one;
   * an IPv6 address only when there is no IPv4. `local`: when the first is public and this PC also has a same-network (or
   * private-network) IPv4 address, a second code holding both, for someone on this network whose router does not loop back.
   */
  codeEndpoints(addrs: readonly string[]): { primary: CodeEndpoint[]; local: CodeEndpoint[] | null } {
    const ends = addrs.map((a) => /^\/(ip4|ip6)\/([^/]+)\/tcp\/(\d+)(?:\/p2p\/[^/]+)?$/.exec(a)).filter((m): m is RegExpExecArray => !!m).map((m) => ({ family: m[1]!, ip: m[2]!, port: Number(m[3]) }));
    const v4 = ends.filter((e) => e.family === 'ip4'), v6 = ends.filter((e) => e.family === 'ip6');
    const first = v4[0] ?? v6[0];
    if (!first) return { primary: [], local: null };
    const primary = [{ ip: first.ip, port: first.port }];
    const near = first.family === 'ip4' && this.kind(first.ip) === 'public' ? v4.find((e) => e !== first && (this.kind(e.ip) === 'private' || this.kind(e.ip) === 'shared')) : undefined;
    return { primary, local: near ? [...primary, { ip: near.ip, port: near.port }] : null };
  }

  /** The node's mode changed, or the settings did: the router's forwarding follows (start, keep or remove). */
  async follow(node: PeerNode | null, want: { map: boolean; listening: boolean }): Promise<void> {
    this.node = node;
    if (!node || node.mode !== 'lan' || !want.listening || !want.map) { await this.mapper.stop(); this.changed(); return; }
    const port = this.listenPort(node);
    if (!port) { await this.mapper.stop(); this.changed(); return; }
    this.checkFirewall();
    const v6 = node.listenAddresses().map((a) => /^\/ip6\/([^/]+)\/tcp\//.exec(a)?.[1]).filter((a): a is string => !!a && this.kind(a) === 'public');
    void this.mapper.start(port, v6);
    this.changed();
  }

  /** Waits while the router is being asked, at most `ms`: an invitation made then names the public address. */
  async settled(ms: number): Promise<void> {
    const end = this.o.now() + ms;
    while (this.mapper.state().state === 'trying' && this.o.now() < end) await new Promise((r) => setTimeout(r, 50));
  }

  stop(): Promise<void> { this.node = null; return this.mapper.stop(); }

  /** The one TCP port the node listens on for other networks (an IPv4 address that is not loopback; loopback when that is all). */
  private listenPort(node: PeerNode): number | null {
    const ports = node.listenAddresses().map((a) => /^\/ip4\/([^/]+)\/tcp\/(\d+)/.exec(a)).filter((m): m is RegExpExecArray => !!m).map((m) => ({ ip: m[1]!, port: Number(m[2]) }));
    const pick = ports.find((p) => this.kind(p.ip) !== 'loopback') ?? ports[0];
    return pick && pick.port > 0 ? pick.port : null;
  }

  private checkFirewall(): void {
    if (this.firewallRunning || this.o.now() - this.firewallAt < FIREWALL_EVERY_MS) return;
    this.firewallAt = this.o.now();
    this.firewallRunning = checkFirewall(this.o.program ?? process.execPath, this.o.firewall, this.o.platform).then((r) => { this.firewall = r.state; }, () => { this.firewall = 'unknown'; }).finally(() => { this.firewallRunning = null; this.changed(); });
  }

  view(): CollabReachView {
    const s: ReachState = this.mapper.state();
    return {
      state: s.state,
      protocol: s.state === 'mapped' ? s.protocol : null,
      external: s.state === 'mapped' ? `/ip4/${s.external.address}/tcp/${s.external.port}` : null,
      reason: s.state === 'unavailable' ? s.reason : null,
      routerAddress: s.state === 'unavailable' ? s.external : null,
      ipv6: s.state === 'mapped' || s.state === 'unavailable' ? s.ipv6.slice(0, 8) : [],
      firewall: this.firewall,
      addresses: this.addresses(),
    };
  }

  private changed(): void {
    const next = this.view();
    if (JSON.stringify(next) === JSON.stringify(this.last)) return;
    const previous = this.last;
    this.last = next;
    try { this.o.onChange(next, previous); } catch { /* the binding's own */ }
  }

  /** Called after any mode change: the addresses may have moved even with the forwarding unchanged. */
  recheck(): void { this.changed(); }
}

// ---------------------------------------------------------------- the book of where devices were last reached

type Book = Record<string, { addrs: string[]; at: number }>;

/** Where each of a project's other devices was last reached, kept with the project (newest 64). */
export function readBook(store: ProjectStore): Book {
  try {
    const raw = JSON.parse(store.keyValue.get(BOOK) ?? '{}') as unknown;
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
    const out: Book = {};
    for (const [device, v] of Object.entries(raw as Record<string, unknown>)) {
      const e = v as { addrs?: unknown; at?: unknown };
      if (/^12D3KooW[1-9A-HJ-NP-Za-km-z]{44}$/.test(device) && Array.isArray(e.addrs) && typeof e.at === 'number') out[device] = { addrs: e.addrs.filter((a): a is string => typeof a === 'string').slice(0, 8), at: e.at };
    }
    return out;
  } catch { return {}; }
}

export function writeBook(store: ProjectStore, device: string, addrs: readonly string[], at: number): void {
  const book = readBook(store);
  book[device] = { addrs: addrs.filter((a) => canonicalAddress(a, device) === a).slice(0, 8), at };
  const kept = Object.entries(book).sort((x, y) => y[1].at - x[1].at).slice(0, BOOK_DEVICES);
  try { store.keyValue.set(BOOK, JSON.stringify(Object.fromEntries(kept))); } catch { /* a read-only store keeps what it had */ }
}
