import { createHash } from 'node:crypto';
import net from 'node:net';
import { publicKeyFromRaw } from '@libp2p/crypto/keys';
import { peerIdFromPublicKey, peerIdFromString } from '@libp2p/peer-id';
import { ROLES } from '../../../shared/collab/access.js';
import { INVITATION_FORMAT, invitationPayloadSchema, type InvitationPayload } from '../../../shared/collab/sync.js';
import { v6Bytes } from '../reach/addresses.js';

/**
 * The invitation as a link and as a code a person can type (Shared projects package Z2). There is no lookup service, so
 * both carry everything joining needs: the project, the invitation and its secret, who invites, the host's key, the role,
 * the protocol, the expiry, the host's reachable addresses, and the project's name. The comparison code is not carried:
 * the reader works it out from the rest, exactly as it does for the long text, so a link or code changed on the way gives
 * a different comparison code and the two people see it when they compare.
 *
 * Packing (version 1, all integers big-endian):
 *   kind 0x11 · flags (bit 0: the inviting device is the host; bit 1: a name follows) · project id 16 · invitation id 16 ·
 *   secret 32 · inviter's person key id 32 · host key 32 · [inviter's device key 32, when not the host] · role 1 ·
 *   protocol major 1 · minor 1 · expiry in ms 6 · address count 1 · each address (4 + IPv4 4 + port 2, or 6 + IPv6 16 +
 *   port 2) · [name length 1 · name UTF-8] · check 2 (the first two bytes of the SHA-256 of all before it, so a typo is
 *   caught and said as a typo rather than as a changed invitation).
 *   A reconnect link (kind 0x21): project id 16 · host key 32 · addresses as above · check 2. It carries no secret: it
 *   only tells a member's device where its host is now, and the device still checks the host's key when it connects.
 *
 * An invitation is packable only when it has the shape this app makes: an `inv_` id, the default protocol requirements, no
 * relay-service handle, and every address an IPv4 or IPv6 TCP address ending in the host's id (a relay or a name in the
 * addresses leaves only the long text, which still works).
 *
 * The link is `lattice-aspect://join/lsi4.<base64url>` (the shell's join links already take any `lsi<n>.` form); the code
 * is the same bytes in Crockford's base32 (0-9 and A-Z without I, L, O and U; read back case-blind, with I and L read as 1
 * and O as 0) in groups of four.
 */

export const COMPACT_PREFIX = 'lsi4.';
const KIND_INVITE = 0x11, KIND_RECONNECT = 0x21;
const DEFAULT_REQUIRES = ['envelope.v1'];
const ALPHABET = '0123456789ABCDEFGHJKMNPQRSTVWXYZ';
const NAME_MAX = 255;

export type CompactRefusal = { ok: false; code: 'not-compact' | 'typo' | 'malformed'; detail: string };
export type CompactRead =
  | { ok: true; kind: 'invitation'; text: string; payload: Omit<InvitationPayload, 'code'> }
  | { ok: true; kind: 'reconnect'; projectId: string; host: { peerId: string; addrs: string[] } }
  | { ok: true; kind: 'long'; text: string }
  | { ok: true; kind: 'code'; endpoints: CodeEndpoint[]; secret: Uint8Array }
  | CompactRefusal;

const TYPO: CompactRefusal = { ok: false, code: 'typo', detail: 'This invite code has a typo: check it against the one you were sent, character by character.' };
const MALFORMED: CompactRefusal = { ok: false, code: 'malformed', detail: 'This is not a Lattice Aspect invitation.' };

// ---------------------------------------------------------------- addresses

/** An address in the one form both ends write: `/ip4|ip6/<canonical>/tcp/<port>/p2p/<peer>`; null for any other shape. */
export function canonicalAddress(address: string, peerId: string): string | null {
  const m = /^\/(ip4|ip6)\/([^/]+)\/tcp\/(\d{1,5})(?:\/p2p\/([^/]+))?$/.exec(address);
  if (!m) return null;
  const port = Number(m[3]);
  if (port < 1 || port > 65535 || (m[4] && m[4] !== peerId)) return null;
  if (m[1] === 'ip4') return net.isIPv4(m[2]!) ? `/ip4/${m[2]}/tcp/${port}/p2p/${peerId}` : null;
  if (!net.isIPv6(m[2]!)) return null;
  return `/ip6/${new net.SocketAddress({ address: m[2]!, family: 'ipv6' }).address}/tcp/${port}/p2p/${peerId}`;
}

function packAddress(address: string, peerId: string): Uint8Array | null {
  const c = canonicalAddress(address, peerId);
  if (!c || c !== address) return null;
  const [, proto, ip, , port] = c.split('/');
  if (proto === 'ip4') { const out = new Uint8Array(7); out[0] = 4; ip!.split('.').forEach((n, i) => { out[1 + i] = Number(n); }); out[5] = Number(port) >> 8; out[6] = Number(port) & 0xff; return out; }
  const bytes = v6Bytes(ip!);
  if (!bytes) return null;
  const out = new Uint8Array(19); out[0] = 6; out.set(bytes, 1); out[17] = Number(port) >> 8; out[18] = Number(port) & 0xff;
  return out;
}

// ---------------------------------------------------------------- keys and ids

const peerKey = (peerId: string): Uint8Array | null => {
  try { const k = peerIdFromString(peerId).publicKey; return k && k.type === 'Ed25519' ? k.raw : null; } catch { return null; }
};
const peerOf = (raw: Uint8Array): string | null => { try { return peerIdFromPublicKey(publicKeyFromRaw(raw)).toString(); } catch { return null; } };
const b64 = (bytes: Uint8Array) => Buffer.from(bytes).toString('base64url');
const unb64 = (text: string, n: number): Uint8Array | null => { const b = Buffer.from(text, 'base64url'); return b.length === n && b64(b) === text ? new Uint8Array(b) : null; };

// ---------------------------------------------------------------- writer

class Writer {
  private readonly parts: Uint8Array[] = [];
  bytes(b: Uint8Array) { this.parts.push(b); }
  byte(n: number) { this.parts.push(Uint8Array.of(n)); }
  done(): Uint8Array {
    const body = Buffer.concat(this.parts);
    return new Uint8Array(Buffer.concat([body, createHash('sha256').update(body).digest().subarray(0, 2)]));
  }
}

/** Packs an invitation, or null when it is not of the packable shape (the long text is then the only form). */
export function packInvitation(p: InvitationPayload | Omit<InvitationPayload, 'code'>): Uint8Array | null {
  if (p.v !== INVITATION_FORMAT || p.host.rendezvous || !/^inv_[0-9a-f]{32}$/.test(p.invitationId)) return null;
  if (p.protocol.requires.length !== 1 || p.protocol.requires[0] !== DEFAULT_REQUIRES[0] || p.protocol.major > 255 || p.protocol.minor > 255) return null;
  const host = peerKey(p.host.peerId), inviterDevice = peerKey(p.inviter.deviceId);
  const secret = unb64(p.secret, 32), person = unb64(p.inviter.personId.slice(5), 32);
  const role = ROLES.indexOf(p.role);
  if (!host || !inviterDevice || !secret || !person || role < 0 || p.host.addrs.length > 255) return null;
  const addrs = p.host.addrs.map((a) => packAddress(a, p.host.peerId));
  if (addrs.some((a) => !a)) return null;
  const name = p.projectLabel ? Buffer.from(p.projectLabel, 'utf8') : null;
  if (name && name.length > NAME_MAX) return null;
  const sameDevice = p.inviter.deviceId === p.host.peerId;
  const w = new Writer();
  w.byte(KIND_INVITE);
  w.byte((sameDevice ? 1 : 0) | (name ? 2 : 0));
  w.bytes(Buffer.from(p.projectId.slice(3), 'hex'));
  w.bytes(Buffer.from(p.invitationId.slice(4), 'hex'));
  w.bytes(secret); w.bytes(person); w.bytes(host);
  if (!sameDevice) w.bytes(inviterDevice);
  w.byte(role); w.byte(p.protocol.major); w.byte(p.protocol.minor);
  const exp = Buffer.alloc(6); exp.writeUIntBE(p.expiresAt, 0, 6); w.bytes(exp);
  w.byte(addrs.length); for (const a of addrs) w.bytes(a!);
  if (name) { w.byte(name.length); w.bytes(name); }
  return w.done();
}

/** Packs a reconnect link: the project, its host's key and where the host is now. */
export function packReconnect(projectId: string, hostPeerId: string, addrs: readonly string[]): Uint8Array | null {
  const host = peerKey(hostPeerId);
  if (!host || !/^sp_[0-9a-f]{32}$/.test(projectId)) return null;
  const packed = addrs.map((a) => packAddress(canonicalAddress(a, hostPeerId) ?? '', hostPeerId)).filter((a): a is Uint8Array => !!a).slice(0, 8);
  if (!packed.length) return null;
  const w = new Writer();
  w.byte(KIND_RECONNECT);
  w.bytes(Buffer.from(projectId.slice(3), 'hex'));
  w.bytes(host);
  w.byte(packed.length); for (const a of packed) w.bytes(a);
  return w.done();
}

// ---------------------------------------------------------------- text forms

export const compactLink = (bytes: Uint8Array) => `lattice-aspect://join/${COMPACT_PREFIX}${b64(bytes)}`;

export function compactCode(bytes: Uint8Array): string {
  let bits = 0, value = 0, out = '';
  for (const b of bytes) {
    value = (value << 8) | b; bits += 8;
    while (bits >= 5) { out += ALPHABET[(value >>> (bits - 5)) & 31]; bits -= 5; }
    value &= (1 << bits) - 1;
  }
  if (bits > 0) out += ALPHABET[(value << (5 - bits)) & 31];
  return out.match(/.{1,4}/g)!.join('-');
}

function fromCode(text: string): Uint8Array | null {
  const clean = text.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
  if (!/^[0-9A-HJKMNP-TV-Z]+$/.test(clean)) return null;
  const out: number[] = [];
  let bits = 0, value = 0;
  for (const ch of clean) {
    value = (value << 5) | ALPHABET.indexOf(ch); bits += 5;
    if (bits >= 8) { out.push((value >>> (bits - 8)) & 0xff); bits -= 8; value &= (1 << bits) - 1; }
  }
  return new Uint8Array(out);
}

// ---------------------------------------------------------------- reader

class Reader {
  private at = 0;
  private readonly b: Uint8Array;
  constructor(b: Uint8Array) { this.b = b; }
  take(n: number): Uint8Array { if (this.at + n > this.b.length) throw new Error('short'); const out = this.b.subarray(this.at, this.at + n); this.at += n; return out; }
  byte(): number { return this.take(1)[0]!; }
  get left() { return this.b.length - this.at; }
}

function readAddress(r: Reader, peerId: string): string {
  const tag = r.byte();
  if (tag === 4) { const ip = r.take(4); const port = r.take(2); return `/ip4/${ip.join('.')}/tcp/${(port[0]! << 8) | port[1]!}/p2p/${peerId}`; }
  if (tag === 6) {
    const ip = r.take(16), port = r.take(2);
    const groups: string[] = [];
    for (let i = 0; i < 16; i += 2) groups.push(((ip[i]! << 8) | ip[i + 1]!).toString(16));
    return `/ip6/${new net.SocketAddress({ address: groups.join(':'), family: 'ipv6' }).address}/tcp/${(port[0]! << 8) | port[1]!}/p2p/${peerId}`;
  }
  throw new Error('address');
}

function unpack(bytes: Uint8Array): CompactRead {
  if (bytes.length < 3) return MALFORMED;
  const body = bytes.subarray(0, bytes.length - 2);
  if (!Buffer.from(createHash('sha256').update(body).digest().subarray(0, 2)).equals(Buffer.from(bytes.subarray(bytes.length - 2)))) return TYPO;
  try {
    const r = new Reader(body);
    const kind = r.byte();
    if (kind === KIND_RECONNECT) {
      const projectId = `sp_${Buffer.from(r.take(16)).toString('hex')}`;
      const peerId = peerOf(r.take(32));
      if (!peerId) return MALFORMED;
      const n = r.byte();
      if (n < 1 || n > 8) return MALFORMED;
      const addrs = Array.from({ length: n }, () => readAddress(r, peerId));
      if (r.left !== 0) return MALFORMED;
      return { ok: true, kind: 'reconnect', projectId, host: { peerId, addrs } };
    }
    if (kind !== KIND_INVITE) return MALFORMED;
    const flags = r.byte();
    if (flags & ~3) return MALFORMED;
    const projectId = `sp_${Buffer.from(r.take(16)).toString('hex')}`;
    const invitationId = `inv_${Buffer.from(r.take(16)).toString('hex')}`;
    const secret = b64(r.take(32));
    const personId = `pid1_${b64(r.take(32))}`;
    const host = peerOf(r.take(32));
    const inviterDevice = flags & 1 ? host : peerOf(r.take(32));
    if (!host || !inviterDevice) return MALFORMED;
    const role = ROLES[r.byte()];
    const major = r.byte(), minor = r.byte();
    const expiresAt = Buffer.from(r.take(6)).readUIntBE(0, 6);
    const n = r.byte();
    if (n > 8) return MALFORMED;
    const addrs = Array.from({ length: n }, () => readAddress(r, host));
    const projectLabel = flags & 2 ? new TextDecoder('utf-8', { fatal: true }).decode(r.take(r.byte())) : undefined;
    if (r.left !== 0 || !role) return MALFORMED;
    const payload = {
      v: INVITATION_FORMAT, projectId, ...(projectLabel ? { projectLabel } : {}), invitationId, secret,
      inviter: { personId, deviceId: inviterDevice }, host: { peerId: host, addrs, rendezvous: null },
      role, protocol: { major, minor, requires: [...DEFAULT_REQUIRES] }, expiresAt,
    };
    // the schema without the code, which the reader works out (the long text's reader checks the rest again)
    const shaped = invitationPayloadSchema.omit({ code: true }).safeParse(payload);
    if (!shaped.success) return MALFORMED;
    return { ok: true, kind: 'invitation', text: '', payload: shaped.data };
  } catch {
    return MALFORMED;
  }
}

/**
 * Reads what a person pasted or typed into Join: a join link, the long `lsi3.` text, the compact `lsi4.` text or the
 * typed code. A compact invitation comes back with `text` empty: the caller makes the long text from the payload with
 * the comparison code it works out (`encodeInvitationText`), so everything after this reads one form. Never repeats input.
 */
export function readJoinInput(input: string): CompactRead {
  if (typeof input !== 'string' || input.length > 4400) return MALFORMED;
  let text = input.trim();
  const link = /^lattice-aspect:\/\/join\//i.exec(text);
  if (link) text = text.slice(link[0].length);
  if (/^lsi3\./.test(text) || (/^lsi\d{1,3}\./.test(text) && !text.startsWith(COMPACT_PREFIX))) return { ok: true, kind: 'long', text };
  if (text.startsWith(COMPACT_PREFIX)) {
    const raw = text.slice(COMPACT_PREFIX.length);
    if (!/^[A-Za-z0-9_-]+$/.test(raw)) return MALFORMED;
    return unpack(new Uint8Array(Buffer.from(raw, 'base64url')));
  }
  // package Z3: the short invite code (where to reach the host and a secret), told apart from Z2's long code by its length
  const short = readInviteCode(text);
  if (short) return short;
  const bytes = fromCode(text);
  if (!bytes || bytes.length < 40) return { ok: false, code: 'not-compact', detail: 'Paste the invitation link, or type the invite code you were sent.' };
  return unpack(bytes);
}

// ---------------------------------------------------------------- package Z3: the short invite code

/**
 * The invite code holds only what cannot be learned by connecting: where to reach the host, and the invitation's code
 * secret. Everything else (the host's key, the project, who invites, the role, the expiry) the joiner's app learns from
 * the host over the connection, after both sides have proved they know the secret (binding/invite-code.ts).
 *
 * Bits, most significant first: layout (4: 1 one IPv4 endpoint, 2 two IPv4, 3 one IPv6, 4 IPv4 then IPv6) · each endpoint
 * (IPv4 32 or IPv6 128, then port 16) · secret 80 · check 8 (the first byte of the SHA-256 of the bytes of all before it) ·
 * zero bits to a whole group of four characters (20 bits). Crockford's base32 in groups of four, as Z2's code.
 *
 * Lengths: one IPv4 endpoint 140 bits, 28 characters (7 groups); two IPv4 188 bits, 40 characters (10 groups); one IPv6
 * 236 bits, 48 characters (12 groups); IPv4 and IPv6 284 bits, 60 characters (15 groups). 24 characters would be 120 bits:
 * an IPv4 endpoint and a 72-bit secret fill them exactly, with no room for a version or a check.
 */
export const CODE_SECRET_BYTES = 10;
export interface CodeEndpoint { ip: string; port: number }
const LAYOUTS: Record<number, Array<4 | 6>> = { 1: [4], 2: [4, 4], 3: [6], 4: [4, 6] };
export const INVITE_CODE_LENGTHS = { 1: 28, 2: 40, 3: 48, 4: 60 } as const;

class Bits {
  private readonly bits: number[] = [];
  put(value: number | bigint, n: number) { const v = BigInt(value); for (let i = n - 1; i >= 0; i--) this.bits.push(Number((v >> BigInt(i)) & 1n)); }
  bytes(b: Uint8Array) { for (const x of b) this.put(x, 8); }
  get length() { return this.bits.length; }
  /** The bits so far as bytes (the last one padded with zeros). */
  toBytes(): Uint8Array { const out = new Uint8Array(Math.ceil(this.bits.length / 8)); this.bits.forEach((b, i) => { if (b) out[i >> 3]! |= 0x80 >> (i & 7); }); return out; }
  toCode(): string { let s = ''; for (let i = 0; i < this.bits.length; i += 5) { let v = 0; for (let j = 0; j < 5; j++) v = (v << 1) | (this.bits[i + j] ?? 0); s += ALPHABET[v]; } return s; }
}

function endpointBytes(e: CodeEndpoint, family: 4 | 6): Uint8Array | null {
  if (!Number.isInteger(e.port) || e.port < 1 || e.port > 65535) return null;
  if (family === 4) { if (!net.isIPv4(e.ip)) return null; return Uint8Array.from([...e.ip.split('.').map(Number), e.port >> 8, e.port & 0xff]); }
  const b = v6Bytes(e.ip);
  if (!b || !net.isIPv6(e.ip)) return null;
  const out = new Uint8Array(18); out.set(b); out[16] = e.port >> 8; out[17] = e.port & 0xff;
  return out;
}

/** Packs an invite code; null when the endpoints are not one of the four layouts or the secret is not 80 bits. */
export function packInviteCode(endpoints: readonly CodeEndpoint[], secret: Uint8Array): string | null {
  if (secret.length !== CODE_SECRET_BYTES) return null;
  const families = endpoints.map((e) => (net.isIPv4(e.ip) ? 4 : 6) as 4 | 6);
  const layout = Number(Object.entries(LAYOUTS).find(([, f]) => f.length === families.length && f.every((x, i) => x === families[i]))?.[0] ?? 0);
  if (!layout) return null;
  const body = new Bits();
  body.put(layout, 4);
  for (let i = 0; i < endpoints.length; i++) { const b = endpointBytes(endpoints[i]!, families[i]!); if (!b) return null; body.bytes(b); }
  body.bytes(secret);
  const check = createHash('sha256').update(body.toBytes()).digest()[0]!;
  body.put(check, 8);
  while (body.length % 20) body.put(0, 1);
  return body.toCode().match(/.{4}/g)!.join('-');
}

/** Reads a short invite code: the endpoints and the secret; a typo refusal when its check fails; null when it is not one. */
export function readInviteCode(text: string): Extract<CompactRead, { kind: 'code' }> | CompactRefusal | null {
  const clean = text.toUpperCase().replace(/[\s-]/g, '').replace(/[IL]/g, '1').replace(/O/g, '0');
  if (!/^[0-9A-HJKMNP-TV-Z]+$/.test(clean)) return null;
  const layout = (Object.entries(INVITE_CODE_LENGTHS).find(([, n]) => n === clean.length)?.[0]);
  if (!layout) return null;
  const bits: number[] = [];
  for (const ch of clean) { const v = ALPHABET.indexOf(ch); for (let j = 4; j >= 0; j--) bits.push((v >> j) & 1); }
  let at = 0;
  const take = (n: number): bigint => { let v = 0n; for (let i = 0; i < n; i++) v = (v << 1n) | BigInt(bits[at++] ?? 0); return v; };
  const head = Number(take(4));
  const families = LAYOUTS[head];
  if (!families || String(head) !== layout) return null;
  const body = new Bits();
  body.put(head, 4);
  const endpoints: CodeEndpoint[] = [];
  for (const f of families) {
    const ipBits = f === 4 ? 32 : 128;
    const ip = take(ipBits), port = Number(take(16));
    body.put(ip, ipBits); body.put(port, 16);
    if (f === 4) endpoints.push({ ip: [24, 16, 8, 0].map((s) => Number((ip >> BigInt(s)) & 255n)).join('.'), port });
    else {
      const groups: string[] = [];
      for (let i = 7; i >= 0; i--) groups.push(Number((ip >> BigInt(i * 16)) & 0xffffn).toString(16));
      endpoints.push({ ip: new net.SocketAddress({ address: groups.join(':'), family: 'ipv6' }).address, port });
    }
  }
  const secretBig = take(80);
  const secret = new Uint8Array(CODE_SECRET_BYTES);
  for (let i = 0; i < CODE_SECRET_BYTES; i++) secret[i] = Number((secretBig >> BigInt((CODE_SECRET_BYTES - 1 - i) * 8)) & 255n);
  body.bytes(secret);
  const check = Number(take(8));
  const rest = bits.slice(at);
  if (rest.some((b) => b !== 0) || check !== createHash('sha256').update(body.toBytes()).digest()[0]) return TYPO;
  if (endpoints.some((e) => e.port < 1)) return TYPO;
  return { ok: true, kind: 'code', endpoints, secret };
}
