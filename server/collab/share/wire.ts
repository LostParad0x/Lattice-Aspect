import { z } from 'zod/v3';
import { deviceIdSchema, personIdSchema } from '../../../shared/collab/ids.js';
import { SHARE_LIMITS, computeShareIdSchema, previewShareIdSchema, terminalShareIdSchema } from '../../../shared/collab/share.js';

/**
 * The frames offered terminals and previews send on a project's `tunnel` lane (package 6B). One frame is a version byte,
 * a two-byte header length, the header as JSON and, for preview data, the bytes after it. Every header is checked against
 * its strict schema before anything reads it: a frame with a field its kind does not have (a host, a port, an address) is
 * refused whole, so no frame can name a destination; the device that runs a preview connects only to the port its owner
 * registered.
 *
 * `to` names the device a frame is for when it goes through the project's host (members reach each other only through
 * it); the host forwards it with `from` and `fp`, the sender's device and person as the host authenticated them, and
 * refuses either field from anyone else.
 */

export const WIRE_VERSION = 1;
const MAX_HEADER = 0xffff;

const route = { to: deviceIdSchema.optional(), from: deviceIdSchema.optional(), fp: personIdSchema.optional() };
const t = { s: terminalShareIdSchema, ...route };
/** A job for a shared computer travels as a preview's request does, under the share's own id. */
const p = { s: z.union([previewShareIdSchema, computeShareIdSchema]), id: z.string().regex(/^[0-9a-f]{16}$/), ...route };
const offset = z.number().int().nonnegative().safe();
const reason = z.string().regex(/^[a-z0-9-]{1,48}$/);
const headerName = z.string().regex(/^[!#$%&'*+.^_`|~0-9A-Za-z-]{1,128}$/);
const headerValue = z.string().max(8192).refine((v) => !/[\r\n\0]/.test(v), 'a header value is one line');
const headers = z.array(z.tuple([headerName, headerValue])).max(SHARE_LIMITS.headerCount);

export const PREVIEW_METHODS = ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'] as const;
/** An origin-form path only: a slash, then no second slash, no spaces and no control characters (never an absolute URL). */
export const PATH_RE = /^\/(?!\/)[\x21-\x7e]*$/;

export const frameHeaderSchema = z.discriminatedUnion('k', [
  z.object({ k: z.literal('t.watch'), ...t }).strict(),
  z.object({ k: z.literal('t.unwatch'), ...t }).strict(),
  z.object({ k: z.literal('t.repaint'), ...t }).strict(),
  z.object({ k: z.literal('t.input'), d: z.string().min(1).max(SHARE_LIMITS.inputChars), ...t }).strict(),
  z.object({ k: z.literal('t.out'), o: offset, d: z.string().min(1).max(SHARE_LIMITS.frameChars), ...t }).strict(),
  z.object({ k: z.literal('t.paint'), o: offset, d: z.string().max(SHARE_LIMITS.paintChars), ...t }).strict(),
  z.object({ k: z.literal('t.closed'), r: reason, ...t }).strict(),
  z.object({ k: z.literal('p.open'), m: z.enum(PREVIEW_METHODS), p: z.string().max(SHARE_LIMITS.pathChars).regex(PATH_RE), h: headers, u: z.boolean(), ...p }).strict(),
  z.object({ k: z.literal('p.head'), st: z.number().int().min(100).max(599), h: headers, ...p }).strict(),
  z.object({ k: z.literal('p.data'), ...p }).strict(),
  z.object({ k: z.literal('p.end'), ...p }).strict(),
  z.object({ k: z.literal('p.reset'), r: reason, ...p }).strict(),
  z.object({ k: z.literal('p.credit'), n: z.number().int().min(1).max(SHARE_LIMITS.windowBytes), ...p }).strict(),
]);
export type FrameHeader = z.infer<typeof frameHeaderSchema>;
export type FrameKind = FrameHeader['k'];
export type PreviewHeader = Extract<FrameHeader, { k: `p.${string}` }>;
export type TerminalHeader = Extract<FrameHeader, { k: `t.${string}` }>;

/** Which way a frame goes: from a viewer to the device that runs the share, or back. */
export const TO_RUNNER: ReadonlySet<FrameKind> = new Set<FrameKind>(['t.watch', 't.unwatch', 't.repaint', 't.input', 'p.open']);
export const TO_VIEWER: ReadonlySet<FrameKind> = new Set<FrameKind>(['t.out', 't.paint', 't.closed', 'p.head']);
/** Preview frames that go either way within an open stream. */
export const EITHER_WAY: ReadonlySet<FrameKind> = new Set<FrameKind>(['p.data', 'p.end', 'p.reset', 'p.credit']);

const encoder = new TextEncoder();
const decoder = new TextDecoder('utf-8', { fatal: true });

export function encodeFrame(header: FrameHeader, body?: Uint8Array): Uint8Array {
  const json = encoder.encode(JSON.stringify(header));
  if (json.byteLength > MAX_HEADER) throw new Error('a tunnel frame header is too large');
  const out = new Uint8Array(3 + json.byteLength + (body?.byteLength ?? 0));
  out[0] = WIRE_VERSION;
  out[1] = json.byteLength >> 8;
  out[2] = json.byteLength & 0xff;
  out.set(json, 3);
  if (body) out.set(body, 3 + json.byteLength);
  return out;
}

/** A frame, or null when it is not one this build reads (the caller strikes the peer that sent it). */
export function decodeFrame(bytes: Uint8Array): { header: FrameHeader; body: Uint8Array } | null {
  if (bytes.byteLength < 3 || bytes[0] !== WIRE_VERSION) return null;
  const n = (bytes[1]! << 8) | bytes[2]!;
  if (3 + n > bytes.byteLength) return null;
  let raw: unknown;
  try { raw = JSON.parse(decoder.decode(bytes.subarray(3, 3 + n))); } catch { return null; }
  const parsed = frameHeaderSchema.safeParse(raw);
  if (!parsed.success) return null;
  const body = bytes.subarray(3 + n);
  if (parsed.data.k === 'p.data' ? body.byteLength === 0 || body.byteLength > SHARE_LIMITS.dataFrameBytes : body.byteLength !== 0) return null;
  return { header: parsed.data, body };
}

/** The state request a replica sends its host (a lane request), and nothing else is asked that way. */
export const STATE_REQUEST = encoder.encode(JSON.stringify({ k: 'state' }));
export const isStateRequest = (bytes: Uint8Array): boolean => bytes.byteLength === STATE_REQUEST.byteLength && Buffer.from(bytes).equals(Buffer.from(STATE_REQUEST));
