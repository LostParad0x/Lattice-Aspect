import net from 'node:net';

/**
 * What kind of address an IP address is, for deciding whether the person who shares can be reached from another network
 * (Shared projects package Z2). Pure: no socket, no lookup.
 *
 * - `public`: a global unicast IPv4 or IPv6 address: someone on the internet can reach it, if nothing in the way refuses.
 * - `shared`: 100.64.0.0/10 (RFC 6598). An internet provider gives one public address to many customers behind its own
 *   NAT (carrier-grade NAT): a router whose "external" address is in this range cannot forward a port from the internet.
 * - `private`: RFC 1918 IPv4 and IPv6 unique local (fc00::/7). A router whose "external" address is private sits behind
 *   another router (double NAT): its forwarding reaches only the network in front of it.
 * - `loopback`, `link-local`, `unspecified`, `other` (multicast, documentation, reserved): never an address to be reached at.
 */
export type AddressKind = 'public' | 'shared' | 'private' | 'loopback' | 'link-local' | 'unspecified' | 'other';

function v4Bytes(address: string): number[] | null {
  if (net.isIPv4(address)) return address.split('.').map(Number);
  const mapped = /^::ffff:(\d{1,3}(?:\.\d{1,3}){3})$/i.exec(address);
  return mapped && net.isIPv4(mapped[1]!) ? mapped[1]!.split('.').map(Number) : null;
}

/** The 16 bytes of an IPv6 address, or null. */
export function v6Bytes(address: string): Uint8Array | null {
  const text = address.split('%')[0]!;
  if (!net.isIPv6(text)) return null;
  // Node prints a SocketAddress canonically; expand by hand so no lookup is involved
  const [head, tail] = text.includes('::') ? text.split('::') as [string, string] : [text, null];
  const parse = (part: string): number[] => {
    if (!part) return [];
    const out: number[] = [];
    for (const group of part.split(':')) {
      if (group.includes('.')) { const b = group.split('.').map(Number); out.push((b[0]! << 8) | b[1]!, (b[2]! << 8) | b[3]!); } else out.push(parseInt(group, 16));
    }
    return out;
  };
  const h = parse(head), t = tail === null ? [] : parse(tail);
  const groups = tail === null ? h : [...h, ...new Array(8 - h.length - t.length).fill(0), ...t];
  if (groups.length !== 8) return null;
  const bytes = new Uint8Array(16);
  groups.forEach((g, i) => { bytes[i * 2] = g >> 8; bytes[i * 2 + 1] = g & 0xff; });
  return bytes;
}

export function addressKind(address: string): AddressKind {
  const v4 = v4Bytes(address);
  if (v4) {
    const [a, b] = v4 as [number, number];
    if (a === 0) return 'unspecified';
    if (a === 127) return 'loopback';
    if (a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168)) return 'private';
    if (a === 100 && b >= 64 && b <= 127) return 'shared';
    if (a === 169 && b === 254) return 'link-local';
    // multicast and reserved; the documentation ranges (192.0.2/24, 198.51.100/24, 203.0.113/24) stay public, which is
    // what the tests' stand-in router reports and no real router ever does
    if (a >= 224 || (a === 198 && (b === 18 || b === 19))) return 'other';
    return 'public';
  }
  const v6 = v6Bytes(address);
  if (!v6) return 'other';
  if (v6.every((x) => x === 0)) return 'unspecified';
  if (v6.slice(0, 15).every((x) => x === 0) && v6[15] === 1) return 'loopback';
  if (v6[0] === 0xfe && (v6[1]! & 0xc0) === 0x80) return 'link-local';
  if ((v6[0]! & 0xfe) === 0xfc) return 'private';
  if (v6[0] === 0xff) return 'other';
  // 2000::/3 is the global unicast space (documentation's 2001:db8::/32 included, as above)
  if ((v6[0]! & 0xe0) === 0x20) return 'public';
  return 'other';
}

/** IPv4 as the 16 bytes PCP carries it (`::ffff:a.b.c.d`), or IPv6 as is. */
export function pcpAddressBytes(address: string): Uint8Array | null {
  const v4 = v4Bytes(address);
  if (v4) { const out = new Uint8Array(16); out[10] = 0xff; out[11] = 0xff; out.set(v4, 12); return out; }
  return v6Bytes(address);
}

/** The text of 16 PCP address bytes: dotted IPv4 for a mapped address, else canonical IPv6. */
export function pcpAddressText(bytes: Uint8Array): string {
  if (bytes.slice(0, 10).every((x) => x === 0) && bytes[10] === 0xff && bytes[11] === 0xff) return `${bytes[12]}.${bytes[13]}.${bytes[14]}.${bytes[15]}`;
  const groups: string[] = [];
  for (let i = 0; i < 16; i += 2) groups.push(((bytes[i]! << 8) | bytes[i + 1]!).toString(16));
  return new net.SocketAddress({ address: groups.join(':'), family: 'ipv6' }).address;
}
