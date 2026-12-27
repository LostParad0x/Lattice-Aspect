import dgram from 'node:dgram';
import net from 'node:net';
import { addressKind } from './addresses.js';

/**
 * Asking the router to forward a port with UPnP IGD (Shared projects package Z2): find the router (SSDP), read its
 * description, then SOAP calls to its WAN connection service (GetExternalIPAddress, AddAnyPortMapping for IGD 2 or
 * AddPortMapping for IGD 1, DeletePortMapping) and, for IPv6, to its WANIPv6FirewallControl service (AddPinhole,
 * UpdatePinhole, DeletePinhole). Our own small implementation; no dependency.
 *
 * Reading what a router sends is reading hostile input: a device on the local network can answer discovery too. So the
 * description's address must be a private or link-local literal on this network (never this PC's loopback, never a name,
 * never a public address), every answer is bounded (64 KiB) and timed (3 s), redirects are refused, values are pulled out
 * by pattern and checked, and nothing a router says is ever run or followed elsewhere.
 */

const ANSWER_MAX = 64 * 1024;
const TIMEOUT_MS = 3_000;
const SSDP = { host: '239.255.255.250', port: 1900 };
const IGD_TYPES = ['urn:schemas-upnp-org:device:InternetGatewayDevice:2', 'urn:schemas-upnp-org:device:InternetGatewayDevice:1'];
const WAN_SERVICES = ['urn:schemas-upnp-org:service:WANIPConnection:2', 'urn:schemas-upnp-org:service:WANIPConnection:1', 'urn:schemas-upnp-org:service:WANPPPConnection:1'];
const V6_FIREWALL = 'urn:schemas-upnp-org:service:WANIPv6FirewallControl:1';
export const MAPPING_DESCRIPTION = 'Lattice Aspect';

export interface UpnpOptions {
  fetch?: typeof fetch;
  /** Tests only: a stand-in router on this PC's loopback. A real router is never on loopback. */
  allowLoopback?: boolean;
}

/** Whether a router's address may be talked to: a private or link-local literal (loopback only for a stand-in). */
export function routerUrlAllowed(text: string, o: UpnpOptions = {}): URL | null {
  let url: URL;
  try { url = new URL(text); } catch { return null; }
  if (url.protocol !== 'http:' || url.username || url.password) return null;
  const host = url.hostname.replace(/^\[|\]$/g, '');
  if (net.isIP(host) === 0) return null;
  const kind = addressKind(host);
  if (kind === 'private' || kind === 'link-local' || kind === 'shared') return url;
  return kind === 'loopback' && o.allowLoopback ? url : null;
}

/**
 * SSDP discovery: one M-SEARCH to the multicast group per device type, answers read for `waitMs`, each LOCATION kept
 * once. Only the real network path calls this; tests hand the mapper a stand-in's address instead.
 */
export function ssdpDiscover(waitMs = 2_000): Promise<string[]> {
  return new Promise((resolve) => {
    const found = new Set<string>();
    const socket = dgram.createSocket({ type: 'udp4' });
    const finish = () => { try { socket.close(); } catch { /* closed */ } resolve([...found].slice(0, 8)); };
    const timer = setTimeout(finish, Math.min(waitMs, 5_000));
    socket.on('error', () => { clearTimeout(timer); finish(); });
    socket.on('message', (msg) => {
      if (msg.length > 4096) return;
      const location = /^location:\s*(\S+)\s*$/im.exec(msg.toString('latin1'))?.[1];
      if (location && location.length <= 512) found.add(location);
    });
    socket.bind(0, () => {
      for (const st of IGD_TYPES) {
        const m = Buffer.from(`M-SEARCH * HTTP/1.1\r\nHOST: ${SSDP.host}:${SSDP.port}\r\nMAN: "ssdp:discover"\r\nMX: 2\r\nST: ${st}\r\n\r\n`, 'latin1');
        socket.send(m, SSDP.port, SSDP.host, () => undefined);
      }
    });
  });
}

async function bounded(o: UpnpOptions, url: URL, init: RequestInit): Promise<{ status: number; text: string } | null> {
  let res: Response;
  try { res = await (o.fetch ?? fetch)(url, { ...init, redirect: 'error', signal: AbortSignal.timeout(TIMEOUT_MS) }); } catch { return null; }
  if (!res.body) return { status: res.status, text: '' };
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > ANSWER_MAX) { await reader.cancel().catch(() => undefined); return null; }
      chunks.push(value);
    }
  } catch { return null; }
  return { status: res.status, text: Buffer.concat(chunks).toString('utf8') };
}

const tag = (xml: string, name: string): string | null => {
  const m = new RegExp(`<(?:[A-Za-z0-9_]+:)?${name}>([^<]{0,512})</(?:[A-Za-z0-9_]+:)?${name}>`).exec(xml);
  return m ? m[1]!.trim() : null;
};
const escapeXml = (s: string) => s.replace(/[<>&'"]/g, (c) => ({ '<': '&lt;', '>': '&gt;', '&': '&amp;', "'": '&apos;', '"': '&quot;' })[c]!);

export interface UpnpRouter { wan: { type: string; control: URL } | null; firewall6: URL | null }

/** Reads a router's description: its WAN connection service and its IPv6 firewall service, each with its control address. */
export async function readRouter(location: string, o: UpnpOptions = {}): Promise<UpnpRouter | null> {
  const url = routerUrlAllowed(location, o);
  if (!url) return null;
  const got = await bounded(o, url, { method: 'GET' });
  if (!got || got.status !== 200) return null;
  const base = tag(got.text, 'URLBase');
  const resolve = (control: string): URL | null => {
    try { const u = new URL(control, base ?? url); return u.host === url.host ? routerUrlAllowed(u.href, o) : null; } catch { return null; }
  };
  const services = [...got.text.matchAll(/<service>([\s\S]{0,4096}?)<\/service>/g)].map((m) => ({ type: tag(m[1]!, 'serviceType'), control: tag(m[1]!, 'controlURL') }));
  let wan: UpnpRouter['wan'] = null;
  for (const want of WAN_SERVICES) {
    const s = services.find((x) => x.type === want && x.control);
    const control = s ? resolve(s.control!) : null;
    if (control) { wan = { type: want, control }; break; }
  }
  const fw = services.find((x) => x.type === V6_FIREWALL && x.control);
  return { wan, firewall6: fw ? resolve(fw.control!) : null };
}

/** One SOAP action; the fault's UPnP error code when the router refuses. */
async function soap(o: UpnpOptions, control: URL, service: string, action: string, args: Record<string, string | number>): Promise<{ ok: true; xml: string } | { ok: false; error: number | 'no-answer' }> {
  const body = `<?xml version="1.0"?>\r\n<s:Envelope xmlns:s="http://schemas.xmlsoap.org/soap/envelope/" s:encodingStyle="http://schemas.xmlsoap.org/soap/encoding/"><s:Body><u:${action} xmlns:u="${service}">${Object.entries(args).map(([k, v]) => `<${k}>${escapeXml(String(v))}</${k}>`).join('')}</u:${action}></s:Body></s:Envelope>`;
  const got = await bounded(o, control, { method: 'POST', headers: { 'content-type': 'text/xml; charset="utf-8"', soapaction: `"${service}#${action}"` }, body });
  if (!got) return { ok: false, error: 'no-answer' };
  if (got.status === 200) return { ok: true, xml: got.text };
  const code = Number(tag(got.text, 'errorCode'));
  return { ok: false, error: Number.isInteger(code) ? code : 501 };
}

export async function upnpExternalAddress(router: UpnpRouter, o: UpnpOptions = {}): Promise<string | null> {
  if (!router.wan) return null;
  const r = await soap(o, router.wan.control, router.wan.type, 'GetExternalIPAddress', {});
  const ip = r.ok ? tag(r.xml, 'NewExternalIPAddress') : null;
  return ip && net.isIP(ip) ? ip : null;
}

export type UpnpMapResult = { ok: true; externalPort: number; permanent: boolean } | { ok: false; error: number | 'no-answer' | 'no-service' };

/**
 * A TCP mapping with a lease. IGD 2's AddAnyPortMapping lets the router pick another external port when ours is taken; IGD
 * 1's AddPortMapping is tried on a few ports. A router that takes only permanent mappings (error 725) gets one, marked
 * `permanent`, which the mapper deletes when sharing stops and again at the next start.
 */
export async function upnpMap(router: UpnpRouter, o: UpnpOptions & { internalClient: string; internalPort: number; externalPort: number; leaseSeconds: number }): Promise<UpnpMapResult> {
  if (!router.wan) return { ok: false, error: 'no-service' };
  const args = (port: number, lease: number) => ({ NewRemoteHost: '', NewExternalPort: port, NewProtocol: 'TCP', NewInternalPort: o.internalPort, NewInternalClient: o.internalClient, NewEnabled: 1, NewPortMappingDescription: MAPPING_DESCRIPTION, NewLeaseDuration: lease });
  if (router.wan.type.endsWith(':2')) {
    const r = await soap(o, router.wan.control, router.wan.type, 'AddAnyPortMapping', args(o.externalPort, o.leaseSeconds));
    if (r.ok) { const p = Number(tag(r.xml, 'NewReservedPort')); return { ok: true, externalPort: Number.isInteger(p) && p > 0 && p < 65536 ? p : o.externalPort, permanent: false }; }
    if (r.error === 'no-answer') return r;
  }
  let lease = o.leaseSeconds, last: number | 'no-answer' = 501;
  for (const port of [o.externalPort, o.externalPort + 1, o.externalPort + 2]) {
    if (port > 65535) break;
    let r = await soap(o, router.wan.control, router.wan.type, 'AddPortMapping', args(port, lease));
    if (!r.ok && r.error === 725 && lease !== 0) { lease = 0; r = await soap(o, router.wan.control, router.wan.type, 'AddPortMapping', args(port, 0)); }
    if (r.ok) return { ok: true, externalPort: port, permanent: lease === 0 };
    last = r.error;
    if (r.error !== 718) break; // 718: that external port is taken; any other refusal is final
  }
  return { ok: false, error: last };
}

export async function upnpUnmap(router: UpnpRouter, externalPort: number, o: UpnpOptions = {}): Promise<boolean> {
  if (!router.wan) return false;
  const r = await soap(o, router.wan.control, router.wan.type, 'DeletePortMapping', { NewRemoteHost: '', NewExternalPort: externalPort, NewProtocol: 'TCP' });
  return r.ok || r.error === 714; // 714: no such mapping, which is the same end
}

/** An IPv6 pinhole for a global address of this PC (IGD 2's firewall service); its id renews and removes it. */
export async function upnpPinhole(router: UpnpRouter, o: UpnpOptions & { address: string; port: number; leaseSeconds: number }): Promise<string | null> {
  if (!router.firewall6) return null;
  const r = await soap(o, router.firewall6, V6_FIREWALL, 'AddPinhole', { RemoteHost: '', RemotePort: 0, InternalClient: o.address, InternalPort: o.port, Protocol: 6, LeaseTime: Math.max(1, Math.min(86_400, o.leaseSeconds)) });
  const id = r.ok ? tag(r.xml, 'UniqueID') : null;
  return id && /^\d{1,10}$/.test(id) ? id : null;
}

export async function upnpRenewPinhole(router: UpnpRouter, id: string, leaseSeconds: number, o: UpnpOptions = {}): Promise<boolean> {
  if (!router.firewall6) return false;
  return (await soap(o, router.firewall6, V6_FIREWALL, 'UpdatePinhole', { UniqueID: id, NewLeaseTime: Math.max(1, Math.min(86_400, leaseSeconds)) })).ok;
}

export async function upnpDeletePinhole(router: UpnpRouter, id: string, o: UpnpOptions = {}): Promise<boolean> {
  if (!router.firewall6) return false;
  return (await soap(o, router.firewall6, V6_FIREWALL, 'DeletePinhole', { UniqueID: id })).ok;
}
