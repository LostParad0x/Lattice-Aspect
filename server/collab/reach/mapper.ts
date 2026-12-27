import { addressKind, type AddressKind } from './addresses.js';
import { defaultGateway } from './gateway.js';
import { PCP_PORT, natPmpExternalAddress, natPmpMap, newPcpNonce, pcpMap } from './pcp.js';
import { localAddressToward } from './udp.js';
import { readRouter, ssdpDiscover, upnpDeletePinhole, upnpExternalAddress, upnpMap, upnpPinhole, upnpRenewPinhole, upnpUnmap, type UpnpOptions, type UpnpRouter } from './upnp.js';

/**
 * The person who shares becomes reachable by themselves (Shared projects package Z2; AGENTS.md rule 6, third exception):
 * while a project is shared or joined, the engine asks the home router to forward its peer listener's port, renews the
 * forwarding while it lasts and removes it when sharing stops. PCP first, then NAT-PMP, then UPnP IGD; each forwarding
 * has a lease (20 minutes, renewed at half), so a PC that crashes leaves nothing open for long. A router that takes only
 * permanent UPnP mappings gets one, deleted when sharing stops.
 *
 * It also says when hosting cannot work from this network: no router answers any of the three; the router answers but
 * refuses; the router's own "external" address is in 100.64.0.0/10 (the provider shares one public address among many
 * customers, carrier-grade NAT) or private (this router sits behind another one). In those cases any forwarding made is
 * removed again at once: it would reach nobody.
 *
 * Everything that touches the network is injected (`MapperDeps`), and the real one is built only by `realMapperDeps`,
 * which refuses inside a test run: no test sends a request to this PC's real router or network.
 */

export type ReachReason = 'no-router' | 'refused' | 'shared-address' | 'double-nat' | 'no-public-address';
export type ReachProtocol = 'pcp' | 'nat-pmp' | 'upnp';
export interface ReachIpv6 { address: string; pinhole: boolean }
export type ReachState =
  | { state: 'off' }
  | { state: 'trying'; port: number }
  | { state: 'mapped'; port: number; protocol: ReachProtocol; external: { address: string; port: number }; lease: number | 'permanent'; ipv6: ReachIpv6[] }
  | { state: 'unavailable'; port: number; reason: ReachReason; external: string | null; ipv6: ReachIpv6[] };

export interface MapperDeps {
  gateway(): Promise<string | null>;
  discoverUpnp(): Promise<string[]>;
  localAddressToward(host: string): Promise<string | null>;
  /** PCP and NAT-PMP's port on the router (5351; a stand-in's own in tests). */
  pcpPort?: number;
  upnp?: UpnpOptions;
  classify?(address: string): AddressKind;
  /** Seconds a forwarding is asked for; renewed at half. */
  leaseSeconds?: number;
  /** Seconds before a router that answered nothing is asked again (300). */
  retrySeconds?: number;
  timeoutMs?: number;
}

/** The real network: this PC's gateway and SSDP. Refused inside a test run, where nothing may reach a real router. */
export function realMapperDeps(): MapperDeps | null {
  if (process.env.VITEST || process.env.AGENTIC_OS_COLLAB_ROUTER === 'off') return null;
  return { gateway: defaultGateway, discoverUpnp: () => ssdpDiscover(2_000), localAddressToward };
}

interface Held {
  protocol: ReachProtocol;
  externalPort: number;
  gateway: string | null;
  nonce: Uint8Array | null;
  router: UpnpRouter | null;
  permanent: boolean;
  pinholes: Array<{ address: string; id: string }>;
}

export class PortMapper {
  private current: ReachState = { state: 'off' };
  private held: Held | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  private chain: Promise<unknown> = Promise.resolve();
  private generation = 0;

  // explicit fields, not parameter properties: the engine runs from source with Node's type stripping alone
  private readonly deps: MapperDeps | null;
  private readonly onChange: (state: ReachState) => void;
  constructor(deps: MapperDeps | null, onChange: (state: ReachState) => void = () => undefined) { this.deps = deps; this.onChange = onChange; }

  state(): ReachState { return this.current; }

  /** Forwards `port` (and opens pinholes for the global IPv6 addresses given); the same port again changes nothing. */
  start(port: number, ipv6: readonly string[] = []): Promise<ReachState> {
    return this.run(async () => {
      const cur = this.current;
      if (cur.state !== 'off' && cur.port === port && cur.state !== 'trying') return cur;
      if (this.held) await this.release();
      const gen = ++this.generation;
      this.set({ state: 'trying', port });
      const next = await this.establish(port, ipv6);
      if (gen !== this.generation) return this.current;
      this.set(next);
      this.schedule(gen, port, ipv6);
      return next;
    });
  }

  /** Removes the forwarding and every pinhole; nothing is renewed after. */
  stop(): Promise<void> {
    return this.run(async () => {
      this.generation++;
      if (this.timer) { clearTimeout(this.timer); this.timer = null; }
      await this.release();
      this.set({ state: 'off' });
    });
  }

  private run<T>(fn: () => Promise<T>): Promise<T> {
    const p = this.chain.then(fn, fn);
    this.chain = p.catch(() => undefined);
    return p;
  }

  private set(s: ReachState): void {
    const changed = JSON.stringify(s) !== JSON.stringify(this.current);
    this.current = s;
    if (changed) { try { this.onChange(s); } catch { /* the listener's own */ } }
  }

  private lease(): number { return Math.max(2, Math.min(86_400, this.deps?.leaseSeconds ?? 1_200)); }
  private kind(address: string): AddressKind { return (this.deps?.classify ?? addressKind)(address); }

  private schedule(gen: number, port: number, ipv6: readonly string[]): void {
    if (this.timer) { clearTimeout(this.timer); this.timer = null; }
    const s = this.current;
    // a router that answered nothing is asked again later (a router can come back); a lease is renewed at half its time
    const seconds = s.state === 'mapped' ? (s.lease === 'permanent' ? 600 : Math.max(1, Math.floor(s.lease / 2))) : (this.deps?.retrySeconds ?? 300);
    this.timer = setTimeout(() => {
      void this.run(async () => {
        if (gen !== this.generation) return;
        const next = await this.renew(port, ipv6);
        if (gen !== this.generation) return;
        this.set(next);
        this.schedule(gen, port, ipv6);
      });
    }, seconds * 1000);
    this.timer.unref?.();
  }

  private async renew(port: number, ipv6: readonly string[]): Promise<ReachState> {
    const h = this.held, s = this.current;
    if (h && s.state === 'mapped') {
      const lease = this.lease();
      if (h.protocol === 'pcp' && h.gateway && h.nonce) {
        const client = await this.deps!.localAddressToward(h.gateway);
        const r = client ? await pcpMap({ host: h.gateway, port: this.deps!.pcpPort ?? PCP_PORT }, { clientAddress: client, internalPort: port, externalPort: h.externalPort, lifetime: lease, nonce: h.nonce, timeoutMs: this.deps!.timeoutMs }) : null;
        if (r?.ok) { h.externalPort = r.externalPort; return this.judge(port, 'pcp', r.externalAddress, r.externalPort, r.lifetime, s.ipv6); }
      } else if (h.protocol === 'nat-pmp' && h.gateway) {
        const r = await natPmpMap({ host: h.gateway, port: this.deps!.pcpPort ?? PCP_PORT }, { internalPort: port, externalPort: h.externalPort, lifetime: lease, timeoutMs: this.deps!.timeoutMs });
        const ext = r.ok ? await natPmpExternalAddress({ host: h.gateway, port: this.deps!.pcpPort ?? PCP_PORT }, this.deps!.timeoutMs) : null;
        if (r.ok && ext?.ok) { h.externalPort = r.externalPort; return this.judge(port, 'nat-pmp', ext.address, r.externalPort, r.lifetime, s.ipv6); }
      } else if (h.protocol === 'upnp' && h.router && h.gateway !== null) {
        const r = h.permanent ? { ok: true as const, externalPort: h.externalPort, permanent: true } : await upnpMap(h.router, { ...this.deps!.upnp, internalClient: h.gateway, internalPort: port, externalPort: h.externalPort, leaseSeconds: lease });
        const ext = r.ok ? await upnpExternalAddress(h.router, this.deps!.upnp) : null;
        for (const p of h.pinholes) await upnpRenewPinhole(h.router, p.id, lease, this.deps!.upnp);
        if (r.ok && ext) { h.externalPort = r.externalPort; return this.judge(port, 'upnp', ext, r.externalPort, r.permanent ? 'permanent' : lease, s.ipv6); }
      }
      // the renewal failed: the router forgot us or changed; start again from nothing
      await this.release();
    }
    return this.establish(port, ipv6);
  }

  private judge(port: number, protocol: ReachProtocol, address: string, externalPort: number, lease: number | 'permanent', ipv6: ReachIpv6[]): ReachState {
    const kind = this.kind(address);
    if (kind === 'public') return { state: 'mapped', port, protocol, external: { address, port: externalPort }, lease, ipv6 };
    const reason: ReachReason = kind === 'shared' ? 'shared-address' : kind === 'private' ? 'double-nat' : 'no-public-address';
    return { state: 'unavailable', port, reason, external: address, ipv6 };
  }

  private async establish(port: number, ipv6: readonly string[]): Promise<ReachState> {
    const d = this.deps;
    const v6 = ipv6.filter((a) => this.kind(a) === 'public').map((address) => ({ address, pinhole: false }));
    if (!d) return { state: 'unavailable', port, reason: 'no-router', external: null, ipv6: v6 };
    const lease = this.lease();
    let refused = false;
    const gateway = await d.gateway().catch(() => null);
    const target = gateway ? { host: gateway, port: d.pcpPort ?? PCP_PORT } : null;
    const client = gateway ? await d.localAddressToward(gateway).catch(() => null) : null;
    let result: ReachState | null = null;
    if (target && client) {
      const nonce = newPcpNonce();
      const pcp = await pcpMap(target, { clientAddress: client, internalPort: port, lifetime: lease, nonce, timeoutMs: d.timeoutMs });
      if (pcp.ok) {
        this.held = { protocol: 'pcp', externalPort: pcp.externalPort, gateway, nonce, router: null, permanent: false, pinholes: [] };
        result = this.judge(port, 'pcp', pcp.externalAddress, pcp.externalPort, pcp.lifetime, v6);
      } else {
        refused ||= pcp.reason !== 'no-answer' && pcp.reason !== 'old-version';
        // NAT-PMP shares the port: a router that said "old version" speaks it; one that said nothing gets one short try
        const nat = await natPmpMap(target, { internalPort: port, lifetime: lease, timeoutMs: pcp.reason === 'old-version' ? d.timeoutMs : Math.min(d.timeoutMs ?? 3_000, 1_500) });
        if (nat.ok) {
          const ext = await natPmpExternalAddress(target, d.timeoutMs);
          this.held = { protocol: 'nat-pmp', externalPort: nat.externalPort, gateway, nonce: null, router: null, permanent: false, pinholes: [] };
          result = ext.ok ? this.judge(port, 'nat-pmp', ext.address, nat.externalPort, nat.lifetime, v6) : { state: 'unavailable', port, reason: 'no-public-address', external: null, ipv6: v6 };
        } else refused ||= nat.reason !== 'no-answer';
      }
    }
    if (!result) {
      const locations = await d.discoverUpnp().catch(() => [] as string[]);
      for (const location of locations.slice(0, 4)) {
        const router = await readRouter(location, d.upnp);
        if (!router?.wan) continue;
        const host = new URL(router.wan.control).hostname.replace(/^\[|\]$/g, '');
        const internalClient = client ?? await d.localAddressToward(host).catch(() => null);
        if (!internalClient) continue;
        const r = await upnpMap(router, { ...d.upnp, internalClient, internalPort: port, externalPort: port, leaseSeconds: lease });
        if (!r.ok) { refused = true; continue; }
        const ext = await upnpExternalAddress(router, d.upnp);
        const pinholes: Held['pinholes'] = [];
        for (const v of v6) {
          const id = await upnpPinhole(router, { ...d.upnp, address: v.address, port, leaseSeconds: lease });
          if (id) { pinholes.push({ address: v.address, id }); v.pinhole = true; }
        }
        this.held = { protocol: 'upnp', externalPort: r.externalPort, gateway: internalClient, nonce: null, router, permanent: r.permanent, pinholes };
        result = ext ? this.judge(port, 'upnp', ext, r.externalPort, r.permanent ? 'permanent' : lease, v6) : { state: 'unavailable', port, reason: 'no-public-address', external: null, ipv6: v6 };
        break;
      }
    }
    if (!result) return { state: 'unavailable', port, reason: refused ? 'refused' : 'no-router', external: null, ipv6: v6 };
    // a forwarding that reaches nobody is not kept
    if (result.state === 'unavailable') await this.release();
    return result;
  }

  /** Deletes what is held: PCP and NAT-PMP with lifetime 0, UPnP with DeletePortMapping and DeletePinhole. */
  private async release(): Promise<void> {
    const h = this.held, d = this.deps;
    this.held = null;
    if (!h || !d) return;
    const port = this.current.state === 'off' ? 0 : this.current.port;
    try {
      if (h.protocol === 'pcp' && h.gateway && h.nonce) {
        const client = await d.localAddressToward(h.gateway);
        if (client) await pcpMap({ host: h.gateway, port: d.pcpPort ?? PCP_PORT }, { clientAddress: client, internalPort: port, externalPort: h.externalPort, lifetime: 0, nonce: h.nonce, timeoutMs: d.timeoutMs });
      } else if (h.protocol === 'nat-pmp' && h.gateway) {
        await natPmpMap({ host: h.gateway, port: d.pcpPort ?? PCP_PORT }, { internalPort: port, lifetime: 0, timeoutMs: d.timeoutMs });
      } else if (h.protocol === 'upnp' && h.router) {
        await upnpUnmap(h.router, h.externalPort, d.upnp);
        for (const p of h.pinholes) await upnpDeletePinhole(h.router, p.id, d.upnp);
      }
    } catch { /* the lease ends it anyway */ }
  }
}
