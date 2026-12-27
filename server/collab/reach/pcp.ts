import { randomBytes } from 'node:crypto';
import { pcpAddressBytes, pcpAddressText } from './addresses.js';
import { udpExchange, type UdpTarget } from './udp.js';

/**
 * Asking the router to forward a port: PCP (RFC 6887) and its predecessor NAT-PMP (RFC 6886), both on the router's UDP
 * port 5351 (Shared projects package Z2). Our own small implementation of the two messages each needs (a mapping and,
 * for NAT-PMP, the external address); no dependency.
 *
 * PCP's MAP also opens an IPv6 firewall pinhole when the internal address is a global IPv6 address (RFC 6887 section 11.1:
 * the router keeps the address, and the mapping is the permission to reach it).
 *
 * A mapping always has a lifetime: the router drops it by itself when it is not renewed, so a PC that crashes or loses
 * power leaves nothing open for long. Deleting is the same request with lifetime 0.
 */

export const PCP_PORT = 5351;
const PCP_VERSION = 2;
const OP_MAP = 1;
const PROTO_TCP = 6;

/** Why a router said no, in our words. */
export type MapRefusal = 'unsupported' | 'not-authorized' | 'no-resources' | 'refused' | 'malformed';

export type MapAnswer =
  | { ok: true; externalAddress: string; externalPort: number; lifetime: number; epoch: number }
  | { ok: false; reason: MapRefusal | 'no-answer' | 'old-version' };

function pcpRefusal(code: number): MapRefusal {
  if (code === 1) return 'unsupported';
  if (code === 2) return 'not-authorized';
  if (code === 8) return 'no-resources';
  return 'refused';
}

/**
 * One PCP MAP request. `nonce` must be the same for a renewal and a delete of the same mapping (the router checks it).
 * A NAT-PMP-only router answers a PCP request with a NAT-PMP "unsupported version" (version 0): `old-version`.
 */
export async function pcpMap(target: UdpTarget, o: { clientAddress: string; internalPort: number; externalPort?: number; externalAddress?: string; lifetime: number; nonce: Uint8Array; timeoutMs?: number }): Promise<MapAnswer> {
  const client = pcpAddressBytes(o.clientAddress);
  if (!client) return { ok: false, reason: 'malformed' };
  const suggested = (o.externalAddress && pcpAddressBytes(o.externalAddress)) || (client[10] === 0xff ? pcpAddressBytes('0.0.0.0')! : new Uint8Array(16));
  const req = Buffer.alloc(60);
  req[0] = PCP_VERSION; req[1] = OP_MAP;
  req.writeUInt32BE(o.lifetime >>> 0, 4);
  Buffer.from(client).copy(req, 8);
  Buffer.from(o.nonce).copy(req, 24);
  req[36] = PROTO_TCP;
  req.writeUInt16BE(o.internalPort, 40);
  req.writeUInt16BE(o.externalPort ?? o.internalPort, 42);
  Buffer.from(suggested).copy(req, 44);
  const answer = await udpExchange(target, req, (m) => (m.length >= 2 && m[0] === 0) || (m.length >= 60 && m[0] === PCP_VERSION && m[1] === (0x80 | OP_MAP) && Buffer.from(o.nonce).equals(m.subarray(24, 36))), { timeoutMs: o.timeoutMs ?? 3_000 });
  if (!answer) return { ok: false, reason: 'no-answer' };
  if (answer[0] === 0) return { ok: false, reason: 'old-version' };
  const result = answer[3]!;
  if (result !== 0) return { ok: false, reason: pcpRefusal(result) };
  const lifetime = answer.readUInt32BE(4), epoch = answer.readUInt32BE(8);
  return { ok: true, lifetime, epoch, externalPort: answer.readUInt16BE(42), externalAddress: pcpAddressText(answer.subarray(44, 60)) };
}

export const newPcpNonce = (): Uint8Array => new Uint8Array(randomBytes(12));

// ---------------------------------------------------------------- NAT-PMP

function natPmpRefusal(code: number): MapRefusal {
  if (code === 1 || code === 5) return 'unsupported';
  if (code === 2) return 'not-authorized';
  if (code === 4) return 'no-resources';
  return 'refused';
}

/** NAT-PMP's external address (opcode 0). */
export async function natPmpExternalAddress(target: UdpTarget, timeoutMs = 3_000): Promise<{ ok: true; address: string } | { ok: false; reason: MapRefusal | 'no-answer' }> {
  const answer = await udpExchange(target, Uint8Array.from([0, 0]), (m) => m.length >= 12 && m[0] === 0 && m[1] === 128, { timeoutMs });
  if (!answer) return { ok: false, reason: 'no-answer' };
  const result = answer.readUInt16BE(2);
  if (result !== 0) return { ok: false, reason: natPmpRefusal(result) };
  return { ok: true, address: `${answer[8]}.${answer[9]}.${answer[10]}.${answer[11]}` };
}

/** A NAT-PMP TCP mapping (opcode 2); lifetime 0 deletes it. */
export async function natPmpMap(target: UdpTarget, o: { internalPort: number; externalPort?: number; lifetime: number; timeoutMs?: number }): Promise<{ ok: true; externalPort: number; lifetime: number } | { ok: false; reason: MapRefusal | 'no-answer' }> {
  const req = Buffer.alloc(12);
  req[0] = 0; req[1] = 2;
  req.writeUInt16BE(o.internalPort, 4);
  req.writeUInt16BE(o.lifetime === 0 ? 0 : o.externalPort ?? o.internalPort, 6);
  req.writeUInt32BE(o.lifetime >>> 0, 8);
  const answer = await udpExchange(target, req, (m) => m.length >= 16 && m[0] === 0 && m[1] === 130 && m.readUInt16BE(8) === o.internalPort, { timeoutMs: o.timeoutMs ?? 3_000 });
  if (!answer) return { ok: false, reason: 'no-answer' };
  const result = answer.readUInt16BE(2);
  if (result !== 0) return { ok: false, reason: natPmpRefusal(result) };
  return { ok: true, externalPort: answer.readUInt16BE(10), lifetime: answer.readUInt32BE(12) };
}
