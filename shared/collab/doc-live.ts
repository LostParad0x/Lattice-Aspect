import { z } from 'zod/v3';
import { deviceIdSchema, personIdSchema, sharedProjectIdSchema, tokenSchema } from './ids.js';
import { docPathSchema } from './doc-commands.js';

/**
 * Shared projects package 4E: shared documents in the service and the page (docs/collab/progress/4E.md). This file holds
 * what the service's document routes take, the four engine ops this package adds beside package 4C's (spread into
 * shared/collab/ipc.ts), and the live editing socket's protocol: the frames the page and the service exchange over one
 * WebSocket per open document. It imports no Node module, so the page uses the same encoders the service does.
 */

// ---------------------------------------------------------------- shapes

const code = z.string().regex(/^[a-z0-9-]{1,48}$/);
const words = (max: number) => z.string().max(max);
const count = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const docIdSchema = z.string().regex(/^doc_[0-9a-f]{32}$/);
const requestKey = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
export const CONFLICT_ID_RE = /^cf_[0-9a-f]{32}$/;
export const DRAFT_ID_RE = /^draft_[0-9a-f]{32}$/;
export const DOC_ID_RE = /^doc_[0-9a-f]{32}$/;
/** A comment's thread or a suggestion: the engine's opaque ids (`th_…`, `sg_…`), plain tokens. */
export const DOC_ITEM_ID_RE = /^[A-Za-z0-9_.:-]{1,160}$/;

/** Words a person typed: no control characters other than tab and line breaks. */
// eslint-disable-next-line no-control-regex -- the control characters are what it finds
const CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
const typed = (max: number, min = 0) => z.string().min(min).max(max).refine((s) => !CONTROL_RE.test(s), 'control characters are not allowed');

/** The same refusal codes as package 4C's document ops (COLLAB_DOC_CODES; repeated here so ipc.ts can import this file). */
export const DOC_LIVE_CODES = [
  'no-identity', 'not-found', 'not-open', 'forbidden', 'not-live', 'no-client-id', 'moved', 'too-large', 'busy', 'limit', 'pending',
  'bad-root', 'root-taken', 'invalid', 'failed', 'read-only', 'deleted', 'unknown-editor', 'not-attached', 'refused',
] as const;
const refusal = z.object({ ok: z.literal(false), code: z.enum(DOC_LIVE_CODES), message: words(500) }).strict();
const answer = <T extends z.ZodRawShape>(shape: T) => z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), ...shape }).strict(), refusal]);

// ---------------------------------------------------------------- the engine ops this package adds (4C left these out)

/** Bounds of what the conflict and draft reads carry, so every answer stays well under the IPC channel's 256 KiB. */
export const DOC_LIVE_READ_LIMITS = {
  /** Conflicts listed for one project (newest first). */
  conflicts: 50,
  /** Line ranges shown of one conflict, and characters of each side of each range. */
  hunks: 12,
  hunkChars: 1500,
  /** A draft's text read back for its author. */
  draftChars: 40_000,
} as const;

export const CONFLICT_CHOICE_VALUES = ['take-current', 'take-proposed', 'keep-both', 'save-draft', 'withdraw'] as const;
const conflictOrigin = z.object({ kind: z.enum(['person', 'agent', 'tool']), tool: words(100).nullable(), personId: personIdSchema.nullable(), deviceId: deviceIdSchema.nullable(), agent: words(100).nullable() }).strict();
const conflictSummary = z.object({
  id: z.string().regex(CONFLICT_ID_RE), docId: docIdSchema, path: words(1024), status: z.enum(['open', 'resolved', 'withdrawn', 'drafted']),
  reason: z.enum(['overlap', 'revision-moved']), origin: conflictOrigin, taskId: words(160).nullable(), at: count, ranges: count,
  lengths: z.object({ base: count, current: count, proposed: count }).strict(),
}).strict();
export type DocConflictSummary = z.infer<typeof conflictSummary>;
const hunkSide = z.object({ from: count, to: count, text: words(DOC_LIVE_READ_LIMITS.hunkChars), cut: z.boolean() }).strict();
const conflictHunk = z.object({ base: hunkSide, current: hunkSide, proposed: hunkSide }).strict();
export type DocConflictHunk = z.infer<typeof conflictHunk>;

export const DOC_LIVE_OPS = {
  /** The conflict proposals the project's bridged folder made (base, current, proposed kept in full in the engine). */
  'doc.conflicts': { body: z.object({ projectId: sharedProjectIdSchema }).strict(), result: answer({ conflicts: z.array(conflictSummary).max(DOC_LIVE_READ_LIMITS.conflicts) }) },
  /** One proposal with its conflicting line ranges in each of the three texts (each side cut to a bound). */
  'doc.conflict': {
    body: z.object({ projectId: sharedProjectIdSchema, conflictId: z.string().regex(CONFLICT_ID_RE) }).strict(),
    result: answer({ conflict: conflictSummary, hunks: z.array(conflictHunk).max(DOC_LIVE_READ_LIMITS.hunks), moreHunks: count }),
  },
  /**
   * Resolves a proposal as this device's person: keep the shared text, use the proposed one, keep both marked, keep the
   * proposal as a local draft, or withdraw it. A text change is the person's own attributed transaction; nothing is lost
   * (the three texts stay with the resolved proposal).
   */
  'doc.conflict.resolve': {
    body: z.object({ projectId: sharedProjectIdSchema, conflictId: z.string().regex(CONFLICT_ID_RE), choice: z.enum(CONFLICT_CHOICE_VALUES) }).strict(),
    result: answer({ status: z.enum(['applied', 'unchanged', 'kept', 'withdrawn', 'conflict', 'refused']), code: code.nullable(), draftId: z.string().regex(DRAFT_ID_RE).nullable() }),
  },
  /** A kept draft's text, for its author to read or copy (the draft list says only whether there is one). */
  'doc.draft.text': {
    body: z.object({ projectId: sharedProjectIdSchema, draftId: z.string().regex(DRAFT_ID_RE) }).strict(),
    result: answer({ text: words(DOC_LIVE_READ_LIMITS.draftChars).nullable(), length: count, cut: z.boolean() }),
  },
} as const;
export type DocLiveOp = keyof typeof DOC_LIVE_OPS;
export const DOC_LIVE_OP_NAMES = Object.keys(DOC_LIVE_OPS) as DocLiveOp[];
export const DOC_LIVE_OP_DEADLINE_MS: Readonly<Record<DocLiveOp, number>> = { 'doc.conflicts': 5_000, 'doc.conflict': 5_000, 'doc.conflict.resolve': 15_000, 'doc.draft.text': 5_000 };

// ---------------------------------------------------------------- the routes' bodies

/** No document route reads a body larger than this (a new document's starting text is at most 160 KiB). */
export const DOC_ROUTE_BODY_MAX = 200 * 1024;

export const docRouteBodies = {
  create: z.object({ path: docPathSchema, scopeId: tokenSchema.optional(), text: z.string().max(160 * 1024).optional(), requestKey: requestKey.optional() }).strict(),
  rename: z.object({ path: docPathSchema }).strict(),
  empty: z.object({}).strict(),
  scope: z.object({ scopeId: tokenSchema }).strict(),
  comment: z.object({ from: count, to: count, body: typed(4000, 1), replyTo: tokenSchema.optional() }).strict(),
  commentResolve: z.object({ resolved: z.boolean() }).strict(),
  suggest: z.object({ from: count, to: count, replacement: typed(64 * 1024), note: typed(4000).optional() }).strict(),
  decide: z.object({ decision: z.enum(['accepted', 'declined', 'withdrawn']) }).strict(),
  draftResolve: z.object({ choice: z.enum(['restore', 'reapply', 'discard']) }).strict(),
  /** Without a root, the folder of the local project this shared project is attached to. */
  bridgeAttach: z.object({ root: z.string().min(1).max(1024).optional() }).strict(),
  bridgeResume: z.object({ acceptRoot: z.boolean().default(false) }).strict(),
  bridgeResolve: z.object({ path: docPathSchema, choice: z.enum(['keep-mine-as-proposal', 'take-project-keep-side-file', 'decide-later']) }).strict(),
  conflictResolve: z.object({ choice: z.enum(CONFLICT_CHOICE_VALUES) }).strict(),
};

// ---------------------------------------------------------------- what the page reads

export interface DocListEntry {
  docId: string; path: string; scopeId: string; state: 'live' | 'deleted' | 'versioned-only'; epoch: number; revision: number;
  writable: boolean; discuss: boolean; suggest: boolean; loaded: boolean; sync: DocSyncWord; pending: number;
}
export type DocSyncWord = 'saved-local' | 'pending-sync' | 'accepted' | 'conflict' | 'draft' | 'versioned-only';
export interface DocActorView { personId: string; deviceId: string; agent: string | null }
export interface DocAnchorView { status: 'anchored' | 'orphaned' | 'invalid'; from: number | null; to: number | null; quote: string; quoteChanged: boolean }
export interface DocThreadView { id: string; author: DocActorView; body: string; anchor: DocAnchorView; resolved: boolean; replies: Array<{ id: string; author: DocActorView; body: string }> }
export interface DocSuggestionView { id: string; author: DocActorView; replacement: string; note: string; status: 'open' | 'accepted' | 'declined' | 'withdrawn' | 'conflict'; anchor: DocAnchorView }
export interface DocDraftView { id: string; docId: string; epoch: number; reason: string; detail: string; choice: 'restore-or-keep-draft' | 'keep-draft'; author: DocActorView; at: number; hasText: boolean; hasUpdate: boolean }
export interface DocBridgeView {
  attached: boolean; root: string | null; status: string | null; reason: string | null;
  files: Array<{ path: string; docId: string | null; state: string; detail: string | null }>; extraLocal: number; collisions: number;
}
export interface DocCommandAnswer { commandKey: string; durability: string; code: string | null }

// ---------------------------------------------------------------- the live editing socket

/**
 * One WebSocket per open document, at /api/collab/projects/<projectId>/docs/<docId>/live on the page's own origin. The
 * page offers two subprotocols: DOC_SOCKET_PROTOCOL, and the page's approval token after DOC_SOCKET_APPROVAL (a browser
 * socket can carry no header, so the token the HTTP routes take in x-agentic-os-approval rides there). The service selects
 * DOC_SOCKET_PROTOCOL.
 *
 * Every message is binary: one byte of kind, then the kind's body. The page sends its own Yjs updates (`push`), its cursor
 * (`aware`) and, when it is ready for more, its state vector (`pull`). The service answers each push (`ack`) and each pull
 * (`pulled`: what the page lacks, the others' cursors and the save state), says once what was opened (`opened`, then the
 * document's state in `state` parts), hints that something changed (`changed`, which the page answers with a pull), and
 * says why it closes (`closing`). Nothing the page does waits on any of it: the page applies its own edit first.
 */
export const DOC_SOCKET_PROTOCOL = 'lattice-doc.1';
export const DOC_SOCKET_APPROVAL = 'lattice-doc-approval.';
export const DOC_SOCKET_PATH = /^\/api\/collab\/projects\/(sp_[0-9a-f]{32})\/docs\/(doc_[0-9a-f]{32})\/live$/;

export const DOC_FRAME = {
  // page to service
  push: 1, aware: 2, pull: 3,
  // service to page
  opened: 16, state: 17, pulled: 18, ack: 19, changed: 20, closing: 21,
} as const;
export type DocFrameKind = (typeof DOC_FRAME)[keyof typeof DOC_FRAME];

export const DOC_LIVE_LIMITS = {
  /** The largest message the page may send (an update and its kind byte). */
  maxInbound: 161 * 1024,
  /** One Yjs update from the page, the engine op's own bound. */
  updateBytes: 160 * 1024,
  awareBytes: 4096,
  stateVectorBytes: 64 * 1024,
  /** Messages and bytes a second the page may send, sustained, and how many may come at once. */
  messagesPerSecond: 80,
  messageBurst: 240,
  bytesPerSecond: 1024 * 1024,
  byteBurst: 4 * 1024 * 1024,
  /** Pushes waiting behind the one the engine is taking; past either bound the page is sending faster than it is taken. */
  queuedPushes: 32,
  queuedBytes: 2 * 1024 * 1024,
  /** What the service holds unsent for a page; past it the page is not reading and the socket is closed. */
  maxBuffered: 8 * 1024 * 1024,
  /** A document's whole state sent at open; larger ones are not opened in the live editor. */
  maxStateBytes: 48 * 1024 * 1024,
  /** Changed hints a second at most (they only ask the page to pull). */
  hintsPerSecond: 20,
  /** Cursor updates passed on a second at most (the newest wins). */
  awarePerSecond: 10,
  /** How often the page pulls by itself while open, for cursors and anything a hint missed. */
  pullEveryMs: 800,
  /** Characters one change of the page may insert, so its update always fits one push. */
  insertChars: 32_000,
  heartbeatMs: 30_000,
} as const;

/** Close codes the service uses beyond the standard ones, each with its own words in `closing`. */
export const DOC_CLOSE = { takenOver: 4001, gone: 4004, refused: 4003, engine: 4010, tooLarge: 4013 } as const;

export interface DocOpenedInfo { epoch: number; clientId: number | null; parts: number; stateBytes: number; sync: DocSyncWord; writable: boolean; door: boolean; deviceId: string | null }
export interface DocPulledInfo { epoch: number; clientId: number | null; sync: DocSyncWord; tooLarge: boolean; peers: Array<{ deviceId: string; data: string }> }
export interface DocAckInfo { status: 'applied' | 'duplicate' | 'held' | 'rejected' | 'refused' | 'none'; code: string | null }
export interface DocClosingInfo { code: string; message: string }

const enc = new TextEncoder();
const dec = new TextDecoder();

/** A frame of raw bytes: the kind, then the bytes. */
export function frameBytes(kind: DocFrameKind, bytes: Uint8Array): Uint8Array {
  const out = new Uint8Array(1 + bytes.byteLength);
  out[0] = kind;
  out.set(bytes, 1);
  return out;
}

/** A frame of JSON and, optionally, bytes after it: the kind, the JSON's length (4 bytes, big-endian), the JSON, the bytes. */
export function frameJson(kind: DocFrameKind, value: unknown, bytes?: Uint8Array): Uint8Array {
  const json = enc.encode(JSON.stringify(value));
  const tail = bytes ?? new Uint8Array(0);
  const out = new Uint8Array(5 + json.byteLength + tail.byteLength);
  out[0] = kind;
  new DataView(out.buffer).setUint32(1, json.byteLength);
  out.set(json, 5);
  out.set(tail, 5 + json.byteLength);
  return out;
}

export type DecodedFrame = { kind: number; bytes: Uint8Array; json?: unknown };

/** Reads a frame; JSON frames (the service's) are read when `withJson`. Null for a malformed one. */
export function readFrame(data: Uint8Array, withJson: boolean): DecodedFrame | null {
  if (data.byteLength < 1) return null;
  const kind = data[0]!;
  if (!withJson) return { kind, bytes: data.subarray(1) };
  if (data.byteLength < 5) return null;
  const len = new DataView(data.buffer, data.byteOffset, data.byteLength).getUint32(1);
  if (5 + len > data.byteLength) return null;
  try { return { kind, json: JSON.parse(dec.decode(data.subarray(5, 5 + len))), bytes: data.subarray(5 + len) }; } catch { return null; }
}

/** Which service frames carry JSON (all of them). */
export const JSON_FRAMES: ReadonlySet<number> = new Set([DOC_FRAME.opened, DOC_FRAME.state, DOC_FRAME.pulled, DOC_FRAME.ack, DOC_FRAME.changed, DOC_FRAME.closing]);

/** base64url, for the cursors the service passes on inside JSON (no Buffer in the page). */
export function toB64url(bytes: Uint8Array): string {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += String.fromCharCode(bytes[i]!);
  return btoa(s).replace(/\+/g, '-').replace(/\//g, '_').replace(/=+$/, '');
}
export function fromB64url(text: string): Uint8Array | null {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) return null;
  try {
    const s = atob(text.replace(/-/g, '+').replace(/_/g, '/') + '==='.slice((text.length + 3) % 4));
    const out = new Uint8Array(s.length);
    for (let i = 0; i < s.length; i++) out[i] = s.charCodeAt(i);
    return out;
  } catch { return null; }
}
