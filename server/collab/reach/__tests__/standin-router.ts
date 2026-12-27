import dgram from 'node:dgram';
import http from 'node:http';
import net from 'node:net';
import type { AddressInfo } from 'node:net';
import { pcpAddressBytes, pcpAddressText } from '../addresses.js';
import type { MapperDeps } from '../mapper.js';

/**
 * A stand-in home router on this PC's loopback, for the tests of package Z2: it speaks PCP and NAT-PMP on a UDP port of
 * its own and UPnP IGD on an HTTP port of its own, keeps the forwardings it was asked for with their leases, and, when
 * asked to, really forwards: an "external" TCP port on 127.0.0.1 piped to the internal one, so a second engine can join
 * through the "public" address exactly as a guest elsewhere would.
 *
 * Nothing here touches the real network: every socket is on 127.0.0.1, no multicast is sent, and the mapper is given this
 * router's addresses through `deps()` instead of discovering anything.
 *
 * Caps: one UDP socket, one HTTP server, at most 16 forwarding listeners and 64 piped sockets; `close()` ends them all.
 */

export interface RouterConfig {
  pcp: boolean;
  natpmp: boolean;
  upnp: false | 'v1' | 'v2';
  /** Every mapping request is refused (NOT_AUTHORIZED, or UPnP 606). */
  refuse: boolean;
  /** What the router says its external address is. */
  external: string;
  /** Really forward the external port to the internal one on 127.0.0.1. */
  forward: boolean;
  /** UPnP IGD 1 that takes only permanent mappings (error 725 for a lease). */
  permanentOnly: boolean;
  /** The router drops a mapping after at most this many seconds, whatever was asked. */
  lifetimeCap: number;
  ipv6Firewall: boolean;
}

interface Mapping { internalPort: number; internalClient: string; externalPort: number; expiresAt: number; protocol: 'pcp' | 'nat-pmp' | 'upnp'; server: net.Server | null; timer: ReturnType<typeof setTimeout> }

const MAX_FORWARDS = 16, MAX_PIPES = 64;

export class StandInRouter {
  readonly config: RouterConfig;
  readonly requests: Array<{ protocol: string; op: string; lifetime?: number }> = [];
  readonly pinholes = new Map<string, { address: string; port: number; lease: number }>();
  /** Connections that came in through a forwarded "external" port. */
  forwarded = 0;
  private readonly mappings = new Map<number, Mapping>();
  private readonly pipes = new Set<net.Socket>();
  private udp!: dgram.Socket;
  private web!: http.Server;
  private epoch = 1;
  private pinholeId = 100;

  private constructor(config: Partial<RouterConfig>) {
    this.config = { pcp: true, natpmp: true, upnp: false, refuse: false, external: '203.0.113.7', forward: false, permanentOnly: false, lifetimeCap: 86_400, ipv6Firewall: false, ...config };
  }

  static async start(config: Partial<RouterConfig> = {}): Promise<StandInRouter> {
    const r = new StandInRouter(config);
    r.udp = dgram.createSocket('udp4');
    r.udp.on('message', (msg, from) => { void r.onUdp(msg, from); });
    await new Promise<void>((resolve) => r.udp.bind(0, '127.0.0.1', resolve));
    r.web = http.createServer((req, res) => { void r.onHttp(req, res); });
    await new Promise<void>((resolve) => r.web.listen(0, '127.0.0.1', resolve));
    return r;
  }

  get udpPort(): number { return (this.udp.address() as AddressInfo).port; }
  get httpPort(): number { return (this.web.address() as AddressInfo).port; }
  get location(): string { return `http://127.0.0.1:${this.httpPort}/desc.xml`; }

  /** What the mapper is given in tests: this router, never the real gateway or SSDP. */
  deps(extra: Partial<MapperDeps> = {}): MapperDeps {
    return {
      gateway: async () => '127.0.0.1',
      discoverUpnp: async () => (this.config.upnp ? [this.location] : []),
      localAddressToward: async () => '127.0.0.1',
      pcpPort: this.udpPort,
      upnp: { allowLoopback: true },
      timeoutMs: 600,
      ...extra,
    };
  }

  mapping(internalPort: number): { externalPort: number; protocol: string; expiresAt: number } | null {
    const m = this.mappings.get(internalPort);
    return m ? { externalPort: m.externalPort, protocol: m.protocol, expiresAt: m.expiresAt } : null;
  }
  get mappingCount(): number { return this.mappings.size; }

  /** The router "reboots": every forwarding is forgotten and its listener closed, as a real router loses them. */
  forgetAll(): void {
    for (const m of [...this.mappings.values()]) this.drop(m.internalPort);
    this.epoch = 1;
  }

  async close(): Promise<void> {
    this.forgetAll();
    for (const s of this.pipes) s.destroy();
    await new Promise<void>((resolve) => this.udp.close(() => resolve()));
    this.web.closeAllConnections();
    await new Promise<void>((resolve) => this.web.close(() => resolve()));
  }

  private drop(internalPort: number): void {
    const m = this.mappings.get(internalPort);
    if (!m) return;
    this.mappings.delete(internalPort);
    clearTimeout(m.timer);
    m.server?.close();
  }

  private async put(protocol: Mapping['protocol'], internalClient: string, internalPort: number, suggested: number, lifetime: number): Promise<{ externalPort: number; lifetime: number }> {
    const life = lifetime === 0 ? 0 : Math.min(lifetime, this.config.lifetimeCap);
    const existing = this.mappings.get(internalPort);
    if (existing) {
      clearTimeout(existing.timer);
      existing.expiresAt = Date.now() + life * 1000;
      existing.timer = this.expiry(internalPort, life);
      return { externalPort: existing.externalPort, lifetime: life };
    }
    let server: net.Server | null = null, externalPort = suggested || internalPort;
    if (this.config.forward && this.mappings.size < MAX_FORWARDS) {
      server = net.createServer((inbound) => {
        if (this.pipes.size >= MAX_PIPES) { inbound.destroy(); return; }
        this.forwarded++;
        const out = net.connect(internalPort, internalClient === '0.0.0.0' ? '127.0.0.1' : internalClient);
        for (const s of [inbound, out]) { this.pipes.add(s); s.on('close', () => this.pipes.delete(s)); s.on('error', () => { inbound.destroy(); out.destroy(); }); }
        inbound.pipe(out); out.pipe(inbound);
      });
      await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
      externalPort = (server.address() as AddressInfo).port;
    }
    this.mappings.set(internalPort, { internalPort, internalClient, externalPort, expiresAt: Date.now() + life * 1000, protocol, server, timer: this.expiry(internalPort, life) });
    return { externalPort, lifetime: life };
  }

  private expiry(internalPort: number, seconds: number): ReturnType<typeof setTimeout> {
    const t = setTimeout(() => this.drop(internalPort), seconds * 1000);
    t.unref?.();
    return t;
  }

  private async onUdp(msg: Buffer, from: dgram.RemoteInfo): Promise<void> {
    const reply = (b: Buffer) => this.udp.send(b, from.port, from.address);
    if (msg[0] === 2 && msg.length >= 60 && msg[1] === 1) {
      const lifetime = msg.readUInt32BE(4);
      this.requests.push({ protocol: 'pcp', op: 'map', lifetime });
      // a router without PCP that speaks NAT-PMP answers "unsupported version" in NAT-PMP's shape
      if (!this.config.pcp) { if (this.config.natpmp) { const b = Buffer.alloc(8); b[0] = 0; b[1] = 0x80 | msg[1]!; b.writeUInt16BE(1, 2); reply(b); } return; }
      const out = Buffer.alloc(60);
      out[0] = 2; out[1] = 0x81;
      msg.copy(out, 24, 24, 60);
      if (this.config.refuse) { out[3] = 2; reply(out); return; }
      const client = pcpAddressText(msg.subarray(8, 24));
      const internalPort = msg.readUInt16BE(40), suggested = msg.readUInt16BE(42);
      if (lifetime === 0) { this.drop(internalPort); out.writeUInt32BE(0, 4); reply(out); return; }
      const m = await this.put('pcp', client, internalPort, suggested, lifetime);
      out.writeUInt32BE(m.lifetime, 4);
      out.writeUInt32BE(this.epoch++, 8);
      out.writeUInt16BE(m.externalPort, 42);
      Buffer.from(pcpAddressBytes(this.config.external)!).copy(out, 44);
      reply(out);
      return;
    }
    if (msg[0] === 0 && msg.length >= 2) {
      if (!this.config.natpmp) return;
      const op = msg[1]!;
      if (op === 0) {
        this.requests.push({ protocol: 'nat-pmp', op: 'address' });
        const b = Buffer.alloc(12); b[0] = 0; b[1] = 128; b.writeUInt16BE(this.config.refuse ? 2 : 0, 2); b.writeUInt32BE(this.epoch, 4);
        this.config.external.split('.').forEach((n, i) => { b[8 + i] = Number(n); });
        reply(b);
        return;
      }
      if (op === 2 && msg.length >= 12) {
        const internalPort = msg.readUInt16BE(4), suggested = msg.readUInt16BE(6), lifetime = msg.readUInt32BE(8);
        this.requests.push({ protocol: 'nat-pmp', op: 'map', lifetime });
        const b = Buffer.alloc(16); b[0] = 0; b[1] = 130; b.writeUInt32BE(this.epoch++, 4); b.writeUInt16BE(internalPort, 8);
        if (this.config.refuse) { b.writeUInt16BE(2, 2); reply(b); return; }
        if (lifetime === 0) { this.drop(internalPort); reply(b); return; }
        const m = await this.put('nat-pmp', from.address, internalPort, suggested, lifetime);
        b.writeUInt16BE(m.externalPort, 10); b.writeUInt32BE(m.lifetime, 12);
        reply(b);
      }
    }
  }

  private async onHttp(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    const send = (status: number, body: string) => { res.writeHead(status, { 'content-type': 'text/xml' }); res.end(body); };
    if (!this.config.upnp) { send(404, ''); return; }
    const v = this.config.upnp === 'v2' ? 2 : 1;
    if (req.method === 'GET' && req.url === '/desc.xml') {
      const fw = this.config.ipv6Firewall ? '<service><serviceType>urn:schemas-upnp-org:service:WANIPv6FirewallControl:1</serviceType><controlURL>/fw</controlURL></service>' : '';
      send(200, `<?xml version="1.0"?><root><device><deviceType>urn:schemas-upnp-org:device:InternetGatewayDevice:${v}</deviceType><serviceList><service><serviceType>urn:schemas-upnp-org:service:WANIPConnection:${v}</serviceType><controlURL>/ctl</controlURL></service>${fw}</serviceList></device></root>`);
      return;
    }
    let body = '';
    for await (const c of req) { body += c; if (body.length > 16_384) { send(413, ''); return; } }
    const action = /#(\w+)"?$/.exec(String(req.headers.soapaction ?? ''))?.[1] ?? '';
    const val = (name: string) => new RegExp(`<${name}>([^<]*)</${name}>`).exec(body)?.[1] ?? '';
    const ok = (inner = '') => send(200, `<s:Envelope><s:Body><u:${action}Response>${inner}</u:${action}Response></s:Body></s:Envelope>`);
    const fault = (code: number) => send(500, `<s:Envelope><s:Body><s:Fault><detail><UPnPError><errorCode>${code}</errorCode></UPnPError></detail></s:Fault></s:Body></s:Envelope>`);
    const lease = Number(val('NewLeaseDuration') || val('LeaseTime') || val('NewLeaseTime') || 0);
    this.requests.push({ protocol: 'upnp', op: action, lifetime: lease });
    switch (action) {
      case 'GetExternalIPAddress': ok(`<NewExternalIPAddress>${this.config.external}</NewExternalIPAddress>`); return;
      case 'AddPortMapping':
      case 'AddAnyPortMapping': {
        if (this.config.refuse) { fault(606); return; }
        if (action === 'AddAnyPortMapping' && v !== 2) { fault(401); return; }
        if (this.config.permanentOnly && lease !== 0) { fault(725); return; }
        const m = await this.put('upnp', val('NewInternalClient'), Number(val('NewInternalPort')), Number(val('NewExternalPort')), lease === 0 ? 86_400 : lease);
        ok(action === 'AddAnyPortMapping' ? `<NewReservedPort>${m.externalPort}</NewReservedPort>` : '');
        return;
      }
      case 'DeletePortMapping': {
        const ext = Number(val('NewExternalPort'));
        const m = [...this.mappings.values()].find((x) => x.externalPort === ext);
        if (!m) { fault(714); return; }
        this.drop(m.internalPort); ok(); return;
      }
      case 'AddPinhole': { const id = String(this.pinholeId++); this.pinholes.set(id, { address: val('InternalClient'), port: Number(val('InternalPort')), lease }); ok(`<UniqueID>${id}</UniqueID>`); return; }
      case 'UpdatePinhole': { const p = this.pinholes.get(val('UniqueID')); if (!p) { fault(704); return; } p.lease = lease; ok(); return; }
      case 'DeletePinhole': { this.pinholes.delete(val('UniqueID')); ok(); return; }
      default: fault(401);
    }
  }
}
