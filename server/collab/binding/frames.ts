import { SHARED_PROJECT_ID_RE } from '../../../shared/collab/ids.js';

/**
 * The project header in front of every frame the engine binding sends over the one peer node (Shared projects package 2D;
 * docs/collab/progress/2D.md, "The frame header"). Every shared project an engine holds travels over the same libp2p
 * connection to a peer, on 2A's `control`, `events` and `presence` channels, so each frame names the project it belongs to
 * and the binding hands it to that project's session only.
 *
 * Fixed 18 bytes, then the body:
 *   byte 0      version (1)
 *   byte 1      type: 1 data (a session's own bytes follow), 2 open, 3 opened, 4 close (a short reason code follows)
 *   bytes 2-17  the project id's 16 bytes (`sp_` and 32 hex characters on the wire of the page)
 *
 * `open` asks the peer to let this device speak for one project on the connection they share; `opened` says yes; `close`
 * says the project is closed between the two (a refusal of an open, a session that let the peer go, a project left).
 * Reading is reading hostile input: a fixed length, a known version and type, and a close reason of at most 48 bytes of
 * lower-case words and dashes; anything else is refused, never guessed at.
 */

export const FRAME_VERSION = 1;
export const FrameType = { data: 1, open: 2, opened: 3, close: 4, where: 5, code: 6 } as const;
/**
 * Package Z3: `code` (type 6) carries an invite code's two-way proof (binding/invite-code.ts), at most 4 KiB. It names no
 * project (the joiner does not know which yet): its project id is all zeros.
 */
export const CODE_BODY_MAX = 4096;
export const NO_PROJECT = `sp_${'0'.repeat(32)}`;
export type FrameType = typeof FrameType[keyof typeof FrameType];
export const HEADER_BYTES = 18;
export const CLOSE_REASON_MAX = 48;
/**
 * Package Z2: `where` (type 5) says where the sender is reached now: a JSON list of at most 8 addresses, each at most 300
 * printable characters, the whole body at most 2 KiB. A member tells its host when it connects; a host tells its members,
 * dialling one whose address it kept when its own changed. Only a peer the project admits is heard (binding/mux.ts).
 */
export const WHERE_BODY_MAX = 2048;
export const WHERE_ADDRESSES_MAX = 8;

export function encodeWhere(projectId: string, addrs: readonly string[]): Uint8Array {
  const body = encoder.encode(JSON.stringify({ addrs: addrs.filter((a) => /^\/[!-~]{1,299}$/.test(a)).slice(0, WHERE_ADDRESSES_MAX) }));
  if (body.byteLength > WHERE_BODY_MAX) throw new Error('too many addresses');
  return encodeProjectFrame(FrameType.where, projectId, body);
}

/** The addresses of a `where` body, or null when it is not one. */
export function decodeWhere(body: Uint8Array): string[] | null {
  if (body.byteLength < 2 || body.byteLength > WHERE_BODY_MAX) return null;
  try {
    const v = JSON.parse(decoder.decode(body)) as { addrs?: unknown };
    if (!v || typeof v !== 'object' || !Array.isArray(v.addrs) || v.addrs.length > WHERE_ADDRESSES_MAX) return null;
    return v.addrs.every((a) => typeof a === 'string' && /^\/[!-~]{1,299}$/.test(a)) ? v.addrs as string[] : null;
  } catch { return null; }
}

const TYPES = new Set<number>(Object.values(FrameType));
const REASON_RE = /^[a-z0-9-]{0,48}$/;
const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });
const EMPTY = new Uint8Array(0);

/** The 16 bytes of a project id, or null when it is not one. */
export function projectIdBytes(projectId: string): Uint8Array | null {
  if (!SHARED_PROJECT_ID_RE.test(projectId)) return null;
  return new Uint8Array(Buffer.from(projectId.slice(3), 'hex'));
}

export function encodeProjectFrame(type: FrameType, projectId: string, body: Uint8Array = EMPTY): Uint8Array {
  const id = projectIdBytes(projectId);
  if (!id) throw new Error('not a shared project id');
  if ((type === FrameType.open || type === FrameType.opened) && body.byteLength > 0) throw new Error('an open carries no body');
  const out = new Uint8Array(HEADER_BYTES + body.byteLength);
  out[0] = FRAME_VERSION;
  out[1] = type;
  out.set(id, 2);
  out.set(body, HEADER_BYTES);
  return out;
}

/** A close frame with its reason code (cut to the bound and to the characters a reason may hold). */
export function encodeClose(projectId: string, reason: string): Uint8Array {
  const clean = reason.toLowerCase().replace(/[^a-z0-9-]/g, '-').slice(0, CLOSE_REASON_MAX);
  return encodeProjectFrame(FrameType.close, projectId, encoder.encode(clean));
}

export type DecodedFrame =
  | { ok: true; type: typeof FrameType.data; projectId: string; body: Uint8Array }
  | { ok: true; type: typeof FrameType.open | typeof FrameType.opened; projectId: string; body: Uint8Array }
  | { ok: true; type: typeof FrameType.close; projectId: string; body: Uint8Array; reason: string }
  | { ok: true; type: typeof FrameType.where; projectId: string; body: Uint8Array; addrs: string[] }
  | { ok: true; type: typeof FrameType.code; projectId: string; body: Uint8Array }
  | { ok: false; reason: string };

/** Reads a frame's header. Never throws; the body is a view into `bytes`, not a copy. */
export function decodeProjectFrame(bytes: Uint8Array): DecodedFrame {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < HEADER_BYTES) return { ok: false, reason: 'short' };
  if (bytes[0] !== FRAME_VERSION) return { ok: false, reason: 'version' };
  const type = bytes[1]!;
  if (!TYPES.has(type)) return { ok: false, reason: 'type' };
  const projectId = `sp_${Buffer.from(bytes.subarray(2, HEADER_BYTES)).toString('hex')}`;
  const body = bytes.subarray(HEADER_BYTES);
  if (type === FrameType.open || type === FrameType.opened) {
    if (body.byteLength > 0) return { ok: false, reason: 'body' };
    return { ok: true, type, projectId, body };
  }
  if (type === FrameType.close) {
    if (body.byteLength > CLOSE_REASON_MAX) return { ok: false, reason: 'reason' };
    let reason: string;
    try { reason = decoder.decode(body); } catch { return { ok: false, reason: 'reason' }; }
    if (!REASON_RE.test(reason)) return { ok: false, reason: 'reason' };
    return { ok: true, type, projectId, body, reason: reason || 'closed' };
  }
  if (type === FrameType.code) return body.byteLength >= 1 && body.byteLength <= CODE_BODY_MAX && projectId === NO_PROJECT ? { ok: true, type, projectId, body } : { ok: false, reason: 'code' };
  if (type === FrameType.where) {
    const addrs = decodeWhere(body);
    return addrs ? { ok: true, type, projectId, body, addrs } : { ok: false, reason: 'where' };
  }
  return { ok: true, type: FrameType.data, projectId, body };
}
