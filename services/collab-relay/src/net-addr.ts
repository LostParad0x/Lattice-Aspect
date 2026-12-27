import { isIP } from 'node:net';

/**
 * Address arithmetic the relay needs and Node does not offer: parsing IPv4 and IPv6 text into numbers, CIDR blocks,
 * the key a client is limited by, and the first and last address of a block (coturn's `denied-peer-ip` range syntax).
 * Everything here is pure: no sockets, no lookups.
 */

/** An IPv4-mapped IPv6 address (`::ffff:192.0.2.1`) is the IPv4 client it carries; anything else is left as it is. */
export function unmapped(addr: string): string {
  const m = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(addr);
  return m ? m[1]! : addr;
}

function v4ToBig(addr: string): bigint {
  return addr.split('.').reduce((a, o) => (a << 8n) | BigInt(Number(o)), 0n);
}

function v6ToBig(addr: string): bigint {
  let text = addr.replace(/%.*$/, '');
  // a trailing dotted quad (::ffff:192.0.2.1, 64:ff9b::192.0.2.1) is the last 32 bits
  const quad = /(\d{1,3}(?:\.\d{1,3}){3})$/.exec(text);
  if (quad) {
    const n = v4ToBig(quad[1]!);
    text = `${text.slice(0, -quad[1]!.length)}${(n >> 16n).toString(16)}:${(n & 0xffffn).toString(16)}`;
  }
  const [head, tail] = text.includes('::') ? text.split('::') as [string, string] : [text, undefined];
  const left = head ? head.split(':') : [];
  const right = tail ? tail.split(':') : [];
  const groups = tail === undefined ? left : [...left, ...Array(8 - left.length - right.length).fill('0'), ...right];
  return groups.reduce((a, g) => (a << 16n) | BigInt(parseInt(g || '0', 16)), 0n);
}

/** The address as a number and its family; undefined when it is not an IP address. */
export function parseIp(addr: string): { family: 4 | 6; value: bigint } | undefined {
  const a = unmapped(addr.trim());
  const family = isIP(a.replace(/%.*$/, ''));
  if (family === 4) return { family: 4, value: v4ToBig(a) };
  if (family === 6) return { family: 6, value: v6ToBig(a) };
  return undefined;
}

export interface Cidr { family: 4 | 6; base: bigint; bits: number }

/** Parses `a.b.c.d/n`, `x::y/n` or a single address (a block of one); undefined when it is neither. */
export function parseCidr(text: string): Cidr | undefined {
  const [addr, bitsText, extra] = text.trim().split('/');
  if (extra !== undefined || !addr) return undefined;
  const ip = parseIp(addr);
  if (!ip) return undefined;
  const width = ip.family === 4 ? 32 : 128;
  const bits = bitsText === undefined ? width : /^\d{1,3}$/.test(bitsText) ? Number(bitsText) : NaN;
  if (!Number.isInteger(bits) || bits < 0 || bits > width) return undefined;
  const host = (1n << BigInt(width - bits)) - 1n;
  return { family: ip.family, base: ip.value & ~host & ((1n << BigInt(width)) - 1n), bits };
}

export function cidrContains(c: Cidr, addr: string): boolean {
  const ip = parseIp(addr);
  if (!ip || ip.family !== c.family) return false;
  const width = c.family === 4 ? 32 : 128;
  const host = (1n << BigInt(width - c.bits)) - 1n;
  return (ip.value & ~host & ((1n << BigInt(width)) - 1n)) === c.base;
}

/**
 * Addresses no client on the internet has: loopback, the private IPv4 ranges, link-local, and IPv6 unique-local. When
 * the trusted proxy names one of these as the client, the proxy is not seeing real clients (src/ws-front.ts, ProxyWatch).
 */
const PRIVATE = ['127.0.0.0/8', '10.0.0.0/8', '172.16.0.0/12', '192.168.0.0/16', '169.254.0.0/16', '::1', 'fc00::/7', 'fe80::/10'].map((b) => parseCidr(b)!);
export function isPrivateAddress(addr: string): boolean {
  return inAny(PRIVATE, addr);
}

/** True when `addr` falls in any of the blocks. */
export function inAny(blocks: readonly Cidr[], addr: string | undefined): boolean {
  return addr !== undefined && blocks.some((b) => cidrContains(b, addr));
}

function v6Text(v: bigint): string {
  const groups: string[] = [];
  for (let i = 7; i >= 0; i--) groups.push(((v >> BigInt(i * 16)) & 0xffffn).toString(16));
  // the longest run of zero groups (two or more) becomes ::, as RFC 5952 writes it
  let best = -1, bestLen = 0;
  for (let i = 0; i < 8;) {
    if (groups[i] !== '0') { i++; continue; }
    let j = i;
    while (j < 8 && groups[j] === '0') j++;
    if (j - i > bestLen && j - i >= 2) { best = i; bestLen = j - i; }
    i = j;
  }
  if (best < 0) return groups.join(':');
  return `${groups.slice(0, best).join(':')}::${groups.slice(best + bestLen).join(':')}`;
}

const v4Text = (v: bigint) => [24n, 16n, 8n, 0n].map((s) => ((v >> s) & 0xffn).toString()).join('.');

/** `first-last` of a block, IPv4 or IPv6, as coturn's `denied-peer-ip` takes a range; a single address stays single. */
export function cidrRange(text: string): string {
  const c = parseCidr(text);
  if (!c) throw new Error(`not an address or CIDR block: ${text}`);
  const width = c.family === 4 ? 32 : 128;
  if (c.bits === width) return c.family === 4 ? v4Text(c.base) : v6Text(c.base);
  const last = c.base | ((1n << BigInt(width - c.bits)) - 1n);
  const t = c.family === 4 ? v4Text : v6Text;
  return `${t(c.base)}-${t(last)}`;
}

/**
 * The key a client is limited by. IPv4 is one address. IPv6 is its /64: a single subscriber is normally given a whole
 * /64 (often much more), so keying by the full address would let one host take as many client slots as it has
 * addresses, which is 2^64. Anything that is not an IP address (a test's stand-in, a Unix socket) is its own key.
 */
export function clientKey(addr: string | undefined): string {
  if (!addr) return 'unknown';
  const ip = parseIp(addr);
  if (!ip) return addr;
  if (ip.family === 4) return v4Text(ip.value);
  return `${v6Text((ip.value >> 64n) << 64n)}/64`;
}
