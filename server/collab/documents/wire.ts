import { randomBytes } from 'node:crypto';
import { z } from 'zod/v3';
import { DOCUMENT_ID_RE, TEXT_ENCODINGS, type DocumentRecord } from '../../../shared/collab/documents.js';
import { docActorSchema } from '../../../shared/collab/doc-commands.js';
import { canonicalJson, parseBoundedJson } from '../core/bytes.js';

/**
 * The `docs` channel's frames (package 4C), inside the multiplexer's project header (binding/frames.ts). Every frame:
 *
 *   byte 0      version (1)
 *   byte 1      kind (below)
 *   bytes 2-5   the header's length, big-endian
 *   header      canonical JSON, at most `headerBytes`, checked against the kind's strict schema
 *   payload     opaque bytes (an update, a state vector, a snapshot and entries, a part of a large answer)
 *
 * Requests go from a replica to the project's host, which is the authority for every document: `list`, `sync`, `assign`,
 * `push`, `threads`, `part`. Messages go from the host to members: `entry` (an accepted update, with the author the host
 * authenticated), `record` (a document's record changed), `changed` (catch up), `revoked` (this member lost the
 * document), `aware` (cursors and selections, ephemeral). A member sends `aware` too. A reply is `{ ok: true, ... }` or
 * `{ ok: false, code }`; one too large for a frame is kept by the host and fetched in parts (`parted`).
 *
 * Reading is reading hostile input: a known version and kind, bounded lengths, bounded JSON nesting, a strict schema;
 * anything else is refused, never guessed at, and decoding never throws.
 */

export const DOCS_WIRE_VERSION = 1;
export const Kind = {
  list: 1, sync: 2, assign: 3, push: 4, threads: 5, part: 6,
  reply: 16,
  entry: 32, record: 33, changed: 34, revoked: 35, aware: 36,
} as const;
export type Kind = typeof Kind[keyof typeof Kind];
const KINDS = new Set<number>(Object.values(Kind));
const PREFIX = 6;
const EMPTY = new Uint8Array(0);

const seq = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const docId = z.string().regex(DOCUMENT_ID_RE);
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const shortCode = z.string().regex(/^[a-z0-9-]{1,48}$/);
const words = (n: number) => z.string().max(n);
/** A writer name: one Y.Doc that writes for an actor on one device (`w:` the engine's own, `page:` the editor's). */
export const writerSchema = z.string().regex(/^(w|page):12D3KooW[1-9A-HJ-NP-Za-km-z]{44}$/);
const agentRef = docActorSchema.shape.agent.unwrap();

const formatSchema = z.object({
  encoding: z.enum(TEXT_ENCODINGS), newline: z.enum(['lf', 'crlf', 'mixed', 'none']), finalNewline: z.boolean(),
  indentation: z.object({ kind: z.enum(['spaces', 'tabs', 'mixed', 'none']), width: z.number().int().min(1).max(16).nullable() }).strict(),
}).strict();
const branchSchema = z.object({ branch: words(200).nullable(), sessionId: words(200).nullable() }).strict();
const checkpointSchema = z.object({
  id: z.string().regex(/^cp_[0-9a-f]{32}$/), docId, epoch: seq, seq, author: docActorSchema, branch: branchSchema, textHash: hash, fileHash: hash.nullable(),
  fileFormat: z.object({ encoding: z.enum(TEXT_ENCODINGS), newline: z.enum(['lf', 'crlf', 'mixed', 'none']) }).strict().nullable(), stateHash: hash,
}).strict();

/** The document layer's record as it travels: bounded, strict; the layer checks it again (`adopt`, `tryJoin`). */
export const recordSchema = z.object({
  docId, epoch: seq, revision: seq, path: words(1024), branch: branchSchema, scopeId: words(160),
  state: z.enum(['live', 'deleted', 'versioned-only']),
  versionedOnly: z.object({ reason: z.enum(['binary', 'unknown-encoding', 'too-large', 'round-trip']), detail: words(300) }).strict().nullable(),
  format: formatSchema.nullable(), checkpoint: checkpointSchema.nullable(), contentHash: hash.nullable(),
  genesis: z.object({ clientId: z.number().int().min(0).max(2 ** 32 - 1), textHash: hash, length: seq }).strict(),
  clients: z.array(z.object({ clientId: z.number().int().min(0).max(2 ** 32 - 1), actorKey: words(400), actor: docActorSchema, writer: words(200), seq: seq.nullable().optional() }).strict()).max(4096),
  deleted: z.object({ by: docActorSchema, seq }).strict().nullable(),
  formerPaths: z.array(words(1024)).max(64),
}).strict();

const summary = z.object({ record: recordSchema, writable: z.boolean(), discuss: z.boolean(), suggest: z.boolean() }).strict();
export type DocSummary = z.infer<typeof summary> & { record: DocumentRecord };

const entryMeta = z.object({ seq, author: docActorSchema, id: hash, len: seq }).strict();
const parted = z.object({ token: z.string().regex(/^[0-9a-f]{32}$/), parts: z.number().int().min(1).max(4096), total: seq }).strict();
const refusal = z.object({ ok: z.literal(false), code: shortCode, detail: words(300).optional() }).strict();
const partedReply = z.object({ ok: z.literal(true), parted }).strict();

export const HEADERS = {
  [Kind.list]: z.object({}).strict(),
  [Kind.sync]: z.object({ docId, epoch: seq, afterSeq: seq, full: z.boolean() }).strict(),
  [Kind.assign]: z.object({ docId, epoch: seq, writer: writerSchema, agent: agentRef.optional() }).strict(),
  [Kind.push]: z.object({ docId, epoch: seq, agent: agentRef.optional() }).strict(),
  [Kind.threads]: z.object({ docId }).strict(),
  [Kind.part]: z.object({ token: z.string().regex(/^[0-9a-f]{32}$/), index: z.number().int().min(0).max(4095) }).strict(),
  [Kind.entry]: z.object({ docId, epoch: seq, seq, author: docActorSchema, id: hash }).strict(),
  [Kind.record]: z.object({ record: recordSchema }).strict(),
  [Kind.changed]: z.object({ docId }).strict(),
  [Kind.revoked]: z.object({ docId }).strict(),
  [Kind.aware]: z.object({ docId, from: z.string().regex(/^12D3KooW[1-9A-HJ-NP-Za-km-z]{44}$/).optional() }).strict(),
} as const;

/** The replies, by the request kind they answer. */
export const REPLIES = {
  [Kind.list]: z.union([z.object({ ok: z.literal(true), docs: z.array(summary).max(4096) }).strict(), refusal, partedReply]),
  [Kind.sync]: z.union([
    z.object({
      ok: z.literal(true), status: z.literal('ok'), epoch: seq, snapshotSeq: seq.nullable(), snapshotLen: seq, lastSeq: seq, more: z.boolean(),
      record: recordSchema.optional(), entries: z.array(entryMeta).max(10_000),
    }).strict(),
    z.object({ ok: z.literal(true), status: z.enum(['epoch-changed', 'behind']), epoch: seq }).strict(),
    z.object({ ok: z.literal(true), status: z.enum(['deleted', 'unavailable']) }).strict(),
    refusal, partedReply,
  ]),
  [Kind.assign]: z.union([z.object({ ok: z.literal(true), record: recordSchema }).strict(), refusal]),
  [Kind.push]: z.union([
    z.object({ ok: z.literal(true), status: z.literal('applied'), seq }).strict(),
    z.object({ ok: z.literal(true), status: z.literal('duplicate'), seq: seq.nullable(), containedAt: seq.nullable() }).strict(),
    z.object({ ok: z.literal(true), status: z.literal('held') }).strict(),
    z.object({ ok: z.literal(true), status: z.literal('rejected'), reason: shortCode, detail: words(300) }).strict(),
    z.object({ ok: z.literal(true), status: z.literal('refused'), code: shortCode, detail: words(300) }).strict(),
    refusal,
  ]),
  [Kind.threads]: z.union([z.object({ ok: z.literal(true), threads: z.array(z.unknown()).max(256), suggestions: z.array(z.unknown()).max(256) }).strict(), refusal, partedReply]),
  [Kind.part]: z.union([z.object({ ok: z.literal(true), index: z.number().int().min(0) }).strict(), refusal]),
} as const;

export type RequestKind = keyof typeof REPLIES;
export type Header<K extends keyof typeof HEADERS> = z.infer<(typeof HEADERS)[K]>;
export type Reply<K extends RequestKind> = z.infer<(typeof REPLIES)[K]>;

export interface Frame { kind: Kind; header: unknown; payload: Uint8Array }

/** One frame: the version, the kind, the header's length, the header, the payload. */
export function encodeFrame(kind: Kind, header: unknown, payload: Uint8Array = EMPTY): Uint8Array {
  const head = Buffer.from(canonicalJson(header), 'utf8');
  const out = new Uint8Array(PREFIX + head.byteLength + payload.byteLength);
  out[0] = DOCS_WIRE_VERSION;
  out[1] = kind;
  new DataView(out.buffer).setUint32(2, head.byteLength);
  out.set(head, PREFIX);
  out.set(payload, PREFIX + head.byteLength);
  return out;
}

/** Reads a frame's prefix and header; the header is checked by the caller against the kind's schema. Never throws. */
export function decodeFrame(bytes: Uint8Array, headerBytes: number): { ok: true; frame: Frame } | { ok: false; reason: string } {
  if (!(bytes instanceof Uint8Array) || bytes.byteLength < PREFIX) return { ok: false, reason: 'short' };
  if (bytes[0] !== DOCS_WIRE_VERSION) return { ok: false, reason: 'version' };
  const kind = bytes[1]!;
  if (!KINDS.has(kind)) return { ok: false, reason: 'kind' };
  const len = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength).getUint32(2);
  if (len > headerBytes || PREFIX + len > bytes.byteLength) return { ok: false, reason: 'header-length' };
  const parsed = parseBoundedJson(bytes.subarray(PREFIX, PREFIX + len), headerBytes, 16);
  if (!parsed.ok) return { ok: false, reason: 'header' };
  return { ok: true, frame: { kind: kind as Kind, header: parsed.value, payload: bytes.subarray(PREFIX + len) } };
}

/** A frame whose header passed its kind's schema, or null. */
export function readFrame<K extends keyof typeof HEADERS>(bytes: Uint8Array, kind: K, headerBytes: number): { header: Header<K>; payload: Uint8Array } | null {
  const d = decodeFrame(bytes, headerBytes);
  if (!d.ok || d.frame.kind !== kind) return null;
  const h = HEADERS[kind].safeParse(d.frame.header);
  return h.success ? { header: h.data as Header<K>, payload: d.frame.payload } : null;
}

/** A reply to a request of `kind`, checked against its schema, or null. */
export function readReply<K extends RequestKind>(bytes: Uint8Array, kind: K, headerBytes: number): { reply: Reply<K>; payload: Uint8Array } | null {
  const d = decodeFrame(bytes, headerBytes);
  if (!d.ok || d.frame.kind !== Kind.reply) return null;
  const r = REPLIES[kind].safeParse(d.frame.header);
  return r.success ? { reply: r.data as Reply<K>, payload: d.frame.payload } : null;
}

export const replyFrame = (header: unknown, payload?: Uint8Array): Uint8Array => encodeFrame(Kind.reply, header, payload);
export const refuseFrame = (code: string, detail?: string): Uint8Array => replyFrame({ ok: false, code, ...(detail ? { detail: detail.slice(0, 300) } : {}) });

interface Kept { peer: string; bytes: Uint8Array; until: number }

/**
 * Answers too large for one frame (a snapshot of a large document, a long list), kept by the host until the member fetches
 * them in parts. Bounded per peer and in all, and each expires; past a bound the oldest of that peer's goes first.
 */
export class PartCache {
  private readonly kept = new Map<string, Kept>();
  private total = 0;
  // an explicit field, not a parameter property: the engine runs from source under Node's type stripping
  private readonly o: { perPeer: number; all: number; ttlMs: number; now: () => number };
  constructor(o: { perPeer: number; all: number; ttlMs: number; now: () => number }) { this.o = o; }

  /** Keeps an encoded answer and returns its token and part count, or null when it cannot be kept within the bounds. */
  keep(peer: string, bytes: Uint8Array, partBytes: number): { token: string; parts: number; total: number } | null {
    this.sweep();
    if (bytes.byteLength > this.o.perPeer || bytes.byteLength > this.o.all) return null;
    const mine = () => [...this.kept.entries()].filter(([, k]) => k.peer === peer);
    const used = () => mine().reduce((n, [, k]) => n + k.bytes.byteLength, 0);
    while (used() + bytes.byteLength > this.o.perPeer) { const first = mine()[0]; if (!first) break; this.drop(first[0]); }
    while (this.total + bytes.byteLength > this.o.all) { const first = this.kept.keys().next(); if (first.done) break; this.drop(first.value); }
    const token = randomBytes(16).toString('hex');
    this.kept.set(token, { peer, bytes, until: this.o.now() + this.o.ttlMs });
    this.total += bytes.byteLength;
    return { token, parts: Math.max(1, Math.ceil(bytes.byteLength / partBytes)), total: bytes.byteLength };
  }

  /** One part of a kept answer, for the peer it was kept for only. */
  part(peer: string, token: string, index: number, partBytes: number): Uint8Array | null {
    this.sweep();
    const k = this.kept.get(token);
    if (!k || k.peer !== peer) return null;
    const from = index * partBytes;
    if (from >= k.bytes.byteLength && !(index === 0 && k.bytes.byteLength === 0)) return null;
    const out = k.bytes.subarray(from, Math.min(k.bytes.byteLength, from + partBytes));
    if (from + partBytes >= k.bytes.byteLength) this.drop(token);
    return out;
  }

  forget(peer: string): void {
    for (const [token, k] of [...this.kept]) if (k.peer === peer) this.drop(token);
  }

  get bytes(): number { return this.total; }

  private drop(token: string): void {
    const k = this.kept.get(token);
    if (!k) return;
    this.kept.delete(token);
    this.total -= k.bytes.byteLength;
  }

  private sweep(): void {
    const now = this.o.now();
    for (const [token, k] of [...this.kept]) if (k.until <= now) this.drop(token);
  }
}

/** The bytes of a part's answer frame: the reply header names the index, the payload is the slice. */
export const partReply = (index: number, slice: Uint8Array): Uint8Array => replyFrame({ ok: true, index }, slice);

/**
 * The room a part's payload has inside a frame of `maxBody`: the prefix and a small header. Large answers are cut to it.
 */
export const partRoom = (maxBody: number): number => Math.max(1024, maxBody - 256);
