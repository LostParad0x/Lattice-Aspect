import { createHash } from 'node:crypto';
import net from 'node:net';
import os from 'node:os';
import type { CollabConnectionInput, CollabConnectionSettings, CollabInterfaceAddress } from '../../../shared/collab/api.js';
import type { CollabBody } from '../../../shared/collab/ipc.js';
import { CollabRouteError } from './errors.js';

/**
 * Where this device may be reached for Shared projects (package 2E): the PC's own addresses as the page offers them, the
 * settings checked against them, and the engine's `net.configure` body built from the settings.
 *
 * This file writes peer addresses (multiaddrs) for the engine, so the network scan lists it (docs/NETWORK.md, the
 * callers list). It opens nothing itself: the engine listens only while a project needs the network, and the service
 * sends the listen addresses only then (service.ts, needsNetwork). The service's own port, the remote door and the MCP
 * gateway are never among them: only the addresses the person chose for Shared projects, with the port they chose.
 */

const MAX_INTERFACES = 64;
type InterfaceReader = () => NodeJS.Dict<os.NetworkInterfaceInfo[]>;

/** IPv4 169.254.0.0/16 and IPv6 fe80::/10: usable only with a zone, and never what a guest elsewhere can reach. */
function linkLocal(address: string, family: 'IPv4' | 'IPv6'): boolean {
  if (family === 'IPv4') return address.startsWith('169.254.');
  return /^fe[89ab][0-9a-f]:/i.test(address);
}

/** This PC's addresses, each marked loopback and link-local; the page chooses from the selectable ones. */
export function interfaceAddresses(read: InterfaceReader = os.networkInterfaces): CollabInterfaceAddress[] {
  const out: CollabInterfaceAddress[] = [];
  let all: NodeJS.Dict<os.NetworkInterfaceInfo[]>;
  try { all = read(); } catch { return []; }
  for (const [name, list] of Object.entries(all)) {
    for (const info of list ?? []) {
      const family = info.family === 'IPv6' || (info.family as unknown) === 6 ? 'IPv6' : 'IPv4';
      const address = String(info.address).split('%')[0]!;
      if (net.isIP(address) === 0) continue;
      const loopback = info.internal || address === '127.0.0.1' || address === '::1' || address.startsWith('127.');
      const local = linkLocal(address, family);
      out.push({
        name: name.slice(0, 120), address, family, loopback, linkLocal: local, selectable: !local,
        note: local ? 'Link-local: it cannot be used for Shared projects.' : loopback ? 'Loopback: only this PC can reach it.' : null,
      });
      if (out.length >= MAX_INTERFACES) return out;
    }
  }
  return out;
}

/** The listen address the engine takes for one of this PC's addresses and a TCP port (0: the system chooses). */
export function listenAddress(address: string, port: number): string {
  return net.isIPv6(address) ? `/ip6/${address}/tcp/${port}` : `/ip4/${address}/tcp/${port}`;
}

/** Checks each chosen address is one of this PC's selectable addresses now; returns them without repeats. */
export function checkChosenAddresses(addresses: readonly string[], offered: readonly CollabInterfaceAddress[]): string[] {
  const unique = [...new Set(addresses.map((a) => a.trim()))];
  for (const a of unique) {
    const found = offered.find((o) => o.address.toLowerCase() === a.toLowerCase());
    if (!found) throw new CollabRouteError(`${a} is not an address of this PC now. Choose one from the list of this PC's addresses.`, 'ADDRESS_NOT_AVAILABLE', 409);
    if (!found.selectable) throw new CollabRouteError(`${a} is a link-local address, which cannot be used for Shared projects.`, 'ADDRESS_NOT_AVAILABLE', 409);
  }
  return unique;
}

const PEER_ID = /^(?:12D3KooW[1-9A-HJ-NP-Za-km-z]{44}|Qm[1-9A-HJ-NP-Za-km-z]{44})$/;

/** A relay as the engine takes it: a multiaddr that names a host and ends in the relay's peer id (the engine checks it again). */
function checkRelay(raw: string): string {
  const relay = raw.trim();
  const parts = relay.split('/');
  const kind = parts[1] ?? '';
  const peer = parts.at(-1) ?? '';
  if (!['ip4', 'ip6', 'dns', 'dns4', 'dns6', 'dnsaddr'].includes(kind) || parts.at(-2) !== 'p2p' || !PEER_ID.test(peer) || parts.some((p, i) => i > 0 && p === '')) {
    throw new CollabRouteError('A relay is written as its address ending in /p2p/ and the relay\'s id, as its operator gives it.', 'BAD_REQUEST', 400);
  }
  return relay;
}

/**
 * What the service address may not be, beyond its shape: this PC itself (loopback, by literal or by name) outside
 * development, and in development never one of Lattice Aspect's own ports (the service, the remote door, the MCP gateway,
 * the dev page), which would receive the grant. `ownPorts` comes from the running configuration (projects/ports.ts).
 */
export interface RendezvousRules { ownPorts: readonly number[]; allowLoopback: boolean }

const isLoopbackHost = (host: string): boolean => host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '0.0.0.0' || host === '::' || /^127\./.test(host);

/** Why a service address may not be used, or null; read at saving and again before it is sent to the engine. */
export function rendezvousProblem(raw: string, rules: RendezvousRules): string | null {
  let url: URL;
  try { url = new URL(raw); } catch { return 'The relay service\'s address is not a web address.'; }
  const host = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const loopback = isLoopbackHost(host);
  if (url.username || url.password || url.search || url.hash) return 'The relay service\'s address carries no name, password, query or fragment.';
  if (loopback && !rules.allowLoopback) return 'The relay service cannot be on this PC.';
  if (loopback) {
    const port = Number(url.port || (url.protocol === 'https:' ? 443 : 80));
    if (rules.ownPorts.includes(port)) return 'The relay service\'s address is one of Lattice Aspect\'s own ports on this PC.';
  }
  const literal = host === '127.0.0.1' || host === '::1';
  if (url.protocol !== 'https:' && !(url.protocol === 'http:' && literal)) return 'The relay service\'s address must start with https:// (plain http only to this PC, in development).';
  return null;
}

function checkRendezvous(raw: string, rules: RendezvousRules): string {
  const problem = rendezvousProblem(raw, rules);
  if (problem) throw new CollabRouteError(problem, 'BAD_REQUEST', 400);
  return new URL(raw).toString();
}

/** The address part of an engine listen address (`/ip4/<address>/tcp/<port>`), lower-cased. */
export const ipOf = (listen: string): string => (listen.split('/')[2] ?? '').toLowerCase();

/** A host address an invitation names, marked for the join preview. */
export function classifyAddress(multiaddr: string): { address: string; kind: 'loopback' | 'private' | 'link-local' | 'public' | 'name'; ip: string | null; port: number | null } {
  const parts = multiaddr.split('/');
  const proto = parts[1] ?? '', host = (parts[2] ?? '').toLowerCase();
  const port = parts[3] === 'tcp' || parts[3] === 'udp' ? Number(parts[4]) : null;
  const address = multiaddr.replace(/\/p2p\/[^/]+$/, '').slice(0, 256);
  if (proto !== 'ip4' && proto !== 'ip6') return { address, kind: isLoopbackHost(host) ? 'loopback' : 'name', ip: null, port };
  let kind: 'loopback' | 'private' | 'link-local' | 'public';
  if (isLoopbackHost(host)) kind = 'loopback';
  else if (linkLocal(host, proto === 'ip6' ? 'IPv6' : 'IPv4')) kind = 'link-local';
  else if (proto === 'ip4' ? /^(10\.|192\.168\.|172\.(1[6-9]|2\d|3[01])\.|100\.(6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.)/.test(host) : /^f[cd][0-9a-f]{2}:/.test(host)) kind = 'private';
  else kind = 'public';
  return { address, kind, ip: host, port: Number.isInteger(port) ? port : null };
}

/** The settings as they will be kept: addresses chosen from this PC's own, relays and the service address checked. */
export function checkConnection(input: CollabConnectionInput, offered: readonly CollabInterfaceAddress[], rules: RendezvousRules = { ownPorts: [], allowLoopback: false }): CollabConnectionSettings {
  const addresses = checkChosenAddresses(input.lan.addresses, offered);
  if (input.lan.enabled && addresses.length === 0) throw new CollabRouteError('Choose at least one of this PC\'s addresses to share on the local network, or turn it off.', 'BAD_REQUEST', 400);
  const relays = [...new Set(input.relays.map(checkRelay))];
  if (input.relayOnly && relays.length === 0) throw new CollabRouteError('Relay-only needs at least one relay.', 'BAD_REQUEST', 400);
  if (input.relayOnly && input.lan.enabled) throw new CollabRouteError('Relay-only opens no listener on this PC: turn the local network off to use it.', 'BAD_REQUEST', 400);
  if (input.nearby && !input.lan.enabled) throw new CollabRouteError('Nearby discovery works only while sharing on the local network.', 'BAD_REQUEST', 400);
  return {
    lan: { enabled: input.lan.enabled, addresses, port: input.lan.port },
    nearby: input.nearby, relayOnly: input.relayOnly, relays, rendezvous: input.rendezvous ? checkRendezvous(input.rendezvous, rules) : null,
    routerMapping: input.routerMapping,
  };
}

/**
 * Package Z2: whether the app chooses how it is reached by itself: no Advanced settings saved (no local-network addresses
 * chosen, no relay, not relay-only). Then it listens on this PC's own addresses and asks the router to forward its port.
 */
export const isAutomatic = (s: CollabConnectionSettings | null): boolean => !s || (!s.lan.enabled && s.relays.length === 0 && !s.relayOnly);

/**
 * Package Z2: the port the app listens on when it chooses by itself: the same on every start for this device (from its id),
 * so the addresses members keep stay right across restarts, in 20000 to 59999; `bump` moves it when that port is taken.
 */
export function automaticPort(deviceId: string | null, bump = 0): number {
  if (!deviceId) return 0;
  const n = createHash('sha256').update(`lattice-collab/listen-port\0${deviceId}`).digest().readUInt32BE(0);
  return 20_000 + ((n + bump * 7_919) % 40_000);
}

/**
 * Package Z2: the addresses the app listens on when it chooses by itself: every address of this PC another device could
 * reach (private and public IPv4, IPv6 that is not link-local, a private network such as Tailscale), never link-local;
 * this PC's loopback alone when it has nothing else.
 */
export function automaticListen(offered: readonly CollabInterfaceAddress[], port: number): string[] {
  const usable = offered.filter((i) => i.selectable && !i.loopback && !i.linkLocal).map((i) => listenAddress(i.address, port));
  return usable.length ? [...new Set(usable)].slice(0, 7) : [listenAddress('127.0.0.1', port)];
}

/** The settings with nothing to reach: what the engine is told while no project needs the network. */
export const QUIET_CONFIGURATION: CollabBody<'net.configure'> = { lan: null, relays: [], relayOnly: false, rendezvous: null, grant: null };

/**
 * What a device needs of the network now: nothing, to be reached (a hosted project with an invitation open or a member),
 * and/or to reach a host (a joined project). `listen`: the listen addresses open invitations and returning members need
 * (each invitation's own, port included), used only while `reached`.
 */
export interface NetworkNeed { reached: boolean; dial: boolean; listen?: string[] }

/**
 * The engine's `net.configure` body. While no project needs the network it is the quiet configuration, so saved settings
 * alone open nothing; once one does, the addresses invitations and members need with the saved addresses beside them
 * (an address an invitation already names keeps the invitation's port), the relays, service address and grant.
 *
 * A device that only has to reach a host, with no local-network addresses and no relay saved, listens on this PC's
 * loopback address alone: the peer node runs in local-network mode only with a listen address, and 127.0.0.1 is
 * reachable from this PC only, so a guest can join with nothing set up and nobody else can reach it.
 */
export function configureBody(settings: CollabConnectionSettings | null, need: NetworkNeed, grant: string | null, z2: { automatic?: string[] | null; map?: boolean } = {}): CollabBody<'net.configure'> {
  if (!need.reached && !need.dial) return QUIET_CONFIGURATION;
  // package Z2: chosen by the app itself: this PC's own addresses (and an invitation's chosen ones beside them), members
  // listening for their host, and the router asked to forward the port unless that is turned off
  if (z2.automatic?.length) {
    const chosen = need.listen ?? [];
    const listen = [...new Set([...chosen, ...z2.automatic.filter((a) => !chosen.some((c) => ipOf(c) === ipOf(a)))])].slice(0, 8);
    return { lan: { listen, allowWildcard: false }, relays: [], relayOnly: false, rendezvous: null, grant: null, members: true, ...(z2.map ? { map: true } : {}) };
  }
  const s = settings ?? { lan: { enabled: false, addresses: [], port: 0 }, nearby: false, relayOnly: false, relays: [], rendezvous: null };
  const chosen = need.reached && !s.relayOnly ? need.listen ?? [] : [];
  const saved = s.lan.enabled ? s.lan.addresses.map((a) => listenAddress(a, s.lan.port)) : [];
  const listen = [...new Set([...chosen, ...saved.filter((a) => !chosen.some((c) => ipOf(c) === ipOf(a)))])].slice(0, 8);
  let lan = listen.length ? { listen, allowWildcard: false } : null;
  if (!lan && !s.relays.length && need.dial) lan = { listen: [listenAddress('127.0.0.1', 0)], allowWildcard: false };
  const listensOut = !!lan && lan.listen.some((a) => classifyAddress(a).kind !== 'loopback');
  return { lan, relays: [...s.relays], relayOnly: s.relayOnly && s.relays.length > 0, rendezvous: s.rendezvous, grant: s.relays.length || s.rendezvous ? grant : null, ...(z2.map && listensOut ? { map: true } : {}) };
}
