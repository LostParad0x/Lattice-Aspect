import { z } from 'zod/v3';
import type { PathRefusal } from './bridge.js';
import { hashSchema, personIdSchema, deviceIdSchema, seqSchema, sharedProjectIdSchema, tokenSchema } from './ids.js';
import { DURABILITY_STATES } from './protocol.js';
import { plainText, recordIdSchema, roomActorSchema } from './room.js';

/**
 * Shared projects package 3C: shared artifacts (docs/collab/progress/3C.md; BRIEF 8.3). A binary or unsupported file is
 * an artifact: a record in the project log with immutable versions (content hash, length, media type, author and device),
 * comments, and an optional editing reservation that expires. Every new version is a proposal on a base version; one
 * proposed on the current head by someone who may edit, while nobody else holds a live reservation, becomes the head at
 * once, and any other stays a sibling proposal until someone accepts it. So two concurrent replacements both survive,
 * and work done while a reservation lapsed is never discarded.
 *
 * The bytes are not in the log: each version names its content by SHA-256, and the content moves engine to engine on the
 * `blobs` channel in chunks (server/collab/work/transfer.ts), into the content-addressed store (package 1C). Generated
 * build outputs are fetched on demand; other files are fetched by every member who may see them.
 *
 * A path is a canonical project-relative path, checked as text here and again on disk at the boundary where a file is
 * read or installed (server/collab/bridge/paths.ts). A path from another device never chooses a local folder: the folder
 * is always this device's own (the shared project's local project), chosen by its service.
 *
 * This file imports no Node module (the page imports it).
 */

export const ARTIFACT_LIMITS = {
  artifacts: 2048,
  versionsPerArtifact: 64,
  nameChars: 200,
  pathChars: 1024,
  noteChars: 2000,
  commentChars: 4000,
  comments: 16_384,
  /** The largest file (the blob store's own ceiling). */
  maxBytes: 4 * 1024 ** 3,
  reservationMs: { min: 60_000, max: 24 * 60 * 60_000, default: 30 * 60_000 },
  pageItems: 100,
} as const;

/** What an artifact is: an ordinary file every member fetches, or a generated output (a build) fetched on demand. */
export const ARTIFACT_KINDS = ['file', 'generated'] as const;
export type ArtifactKind = (typeof ARTIFACT_KINDS)[number];

// ---------------------------------------------------------------- paths, as text

const MAX_SEGMENT = 255;
// Windows' device names, with the console and clock names, and any extension after them
const RESERVED_RE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)(\..*)?$/i;
const WINDOWS_BAD_RE = /[<>:"|?*\p{Cc}]/u;
const SHORT_NAME_RE = /^(?=[^.]{3,8}(?:\.|$))[^.~]{1,6}~[0-9]{1,6}(?:\.[^.]{1,3})?$/;

/**
 * Why a project-relative path is refused as text, or null: the same text rules as the disk bridge's `checkProjectPath`
 * (no absolute, drive, share or device path, no backslash, no `..`, no empty or dot segment, no character Windows refuses,
 * no trailing dot or space, no reserved device name, no 8.3 short name, no Git internals). The engine checks the path
 * again with the full rules and on disk before reading or installing a file; the host checks this much.
 */
export function artifactPathProblem(rel: string): PathRefusal | null {
  if (rel.length === 0) return 'empty';
  if (rel.length > ARTIFACT_LIMITS.pathChars) return 'too-long';
  if (/^[\\/]{2}/.test(rel)) return 'unc-or-device';
  if (/^[A-Za-z]:/.test(rel)) return 'drive';
  if (rel.startsWith('/') || rel.startsWith('\\')) return 'absolute';
  if (rel.includes('\\')) return 'backslash';
  for (const s of rel.split('/')) {
    if (s === '..') return 'traversal';
    if (s === '' || s === '.') return 'invalid-name';
    if (s.length > MAX_SEGMENT) return 'too-long';
    if (WINDOWS_BAD_RE.test(s)) return 'invalid-character';
    if (/[. ]$/.test(s)) return 'trailing-dot-or-space';
    if (RESERVED_RE.test(s)) return 'reserved-name';
    if (SHORT_NAME_RE.test(s)) return 'short-name';
    if (s.toLowerCase() === '.git') return 'git-internals';
  }
  return null;
}

/** The name two artifact paths are compared by: Unicode NFC and lower case (one folder on Windows and macOS). */
export const artifactPathKey = (p: string): string => p.normalize('NFC').toLowerCase();

export const artifactPathSchema = z.string().min(1).max(ARTIFACT_LIMITS.pathChars).superRefine((s, ctx) => {
  const problem = artifactPathProblem(s);
  if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `not a project-relative path (${problem})` });
});

/** A media type, `type/subtype`, with no parameters. */
export const mediaTypeSchema = z.string().max(120).regex(/^[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,62}\/[A-Za-z0-9][A-Za-z0-9!#$&^_.+-]{0,62}$/, 'not a media type');

/** One version's content: its SHA-256, its length in bytes and its media type. */
export const artifactContentSchema = z.object({
  hash: hashSchema,
  length: z.number().int().min(0).max(ARTIFACT_LIMITS.maxBytes),
  mediaType: mediaTypeSchema,
}).strict();
export type ArtifactContent = z.infer<typeof artifactContentSchema>;

// ---------------------------------------------------------------- command payloads (the host checks them again)

export const artifactCreatePayload = z.object({
  scopeId: tokenSchema,
  path: artifactPathSchema,
  name: plainText(ARTIFACT_LIMITS.nameChars, 1),
  kind: z.enum(ARTIFACT_KINDS),
  content: artifactContentSchema,
  note: plainText(ARTIFACT_LIMITS.noteChars),
}).strict();
/**
 * A new version on `base`. With `accept`, it becomes the head at once when `base` is still the head, its sender may edit
 * the artifact, and nobody else holds a live reservation; otherwise (or without `accept`) it is a sibling proposal.
 */
export const artifactProposePayload = z.object({
  artifactId: recordIdSchema,
  base: recordIdSchema,
  content: artifactContentSchema,
  note: plainText(ARTIFACT_LIMITS.noteChars),
  accept: z.boolean(),
}).strict();
export const artifactAcceptPayload = z.object({ artifactId: recordIdSchema, versionId: recordIdSchema }).strict();
export const artifactReservePayload = z.object({ artifactId: recordIdSchema, ttlMs: z.number().int().min(ARTIFACT_LIMITS.reservationMs.min).max(ARTIFACT_LIMITS.reservationMs.max) }).strict();
export const artifactReleasePayload = z.object({ artifactId: recordIdSchema }).strict();
export const artifactCommentPayload = z.object({ artifactId: recordIdSchema, versionId: recordIdSchema.nullable(), body: plainText(ARTIFACT_LIMITS.commentChars, 1) }).strict();

export const ARTIFACT_COMMAND_TYPES = ['artifact.create', 'artifact.propose', 'artifact.accept', 'artifact.reserve', 'artifact.release', 'artifact.comment'] as const;
export type ArtifactCommandType = (typeof ARTIFACT_COMMAND_TYPES)[number];

// ---------------------------------------------------------------- what the page reads

const time = z.number().int().nonnegative().safe();
const count = z.number().int().nonnegative().safe();
const code = z.string().regex(/^[a-z0-9-]{1,48}$/);
const words = (max: number) => z.string().max(max);

/**
 * Where a version's bytes stand on this device: here and verified; being received; not fetched because the artifact is
 * fetched on demand; queued to be fetched; not on the host yet (its author's device has not sent it), or gone from this
 * device; here but wrong (a different hash or length: never shown as available); being sent to the host by this device.
 */
export const AVAILABILITY = ['available', 'fetching', 'on-demand', 'queued', 'missing', 'corrupt', 'uploading'] as const;
export type Availability = (typeof AVAILABILITY)[number];

export const VERSION_STATES = ['head', 'accepted', 'proposal'] as const;
export type VersionState = (typeof VERSION_STATES)[number];

export const artifactVersionViewSchema = z.object({
  versionId: recordIdSchema,
  /** The version it was made on; null for the first. */
  base: recordIdSchema.nullable(),
  hash: hashSchema,
  length: count,
  mediaType: words(120),
  note: words(ARTIFACT_LIMITS.noteChars),
  author: roomActorSchema,
  /** The head now; accepted once (an earlier head); or a proposal never accepted. */
  state: z.enum(VERSION_STATES),
  acceptedBy: personIdSchema.nullable(),
  availability: z.enum(AVAILABILITY),
  /** The author's clock, shown only: order is the log's. */
  at: time,
}).strict();
export type ArtifactVersionView = z.infer<typeof artifactVersionViewSchema>;

export const reservationViewSchema = z.object({
  personId: personIdSchema,
  deviceId: deviceIdSchema,
  /** The host's clock when it lapses; after that anyone who may edit can reserve, and the holder's work is kept. */
  until: time,
  mine: z.boolean(),
}).strict();

export const artifactViewSchema = z.object({
  artifactId: recordIdSchema,
  scopeId: tokenSchema,
  path: words(ARTIFACT_LIMITS.pathChars),
  name: words(ARTIFACT_LIMITS.nameChars),
  kind: z.enum(ARTIFACT_KINDS),
  onDemand: z.boolean(),
  headId: recordIdSchema,
  versions: z.array(artifactVersionViewSchema).max(ARTIFACT_LIMITS.versionsPerArtifact),
  proposals: count,
  reservation: reservationViewSchema.nullable(),
  comments: count,
  createdBy: roomActorSchema,
  at: time,
  /** The revision an accept or a reservation names; a stale one is refused with the artifact as it is now. */
  revision: seqSchema,
}).strict();
export type ArtifactView = z.infer<typeof artifactViewSchema>;

/** A list entry: the artifact with its head version only. */
export const artifactSummarySchema = artifactViewSchema.omit({ versions: true }).extend({ head: artifactVersionViewSchema }).strict();
export type ArtifactSummary = z.infer<typeof artifactSummarySchema>;

export const artifactCommentViewSchema = z.object({
  commentId: recordIdSchema,
  artifactId: recordIdSchema,
  versionId: recordIdSchema.nullable(),
  body: words(ARTIFACT_LIMITS.commentChars),
  author: roomActorSchema,
  at: time,
}).strict();
export type ArtifactCommentView = z.infer<typeof artifactCommentViewSchema>;

export const transferViewSchema = z.object({
  direction: z.enum(['download', 'upload']),
  received: count,
  total: count,
  state: z.enum(['running', 'waiting', 'done', 'failed', 'cancelled']),
  /** Why it failed or waits, as a code a page can word. */
  code: code.nullable(),
}).strict();
export type TransferView = z.infer<typeof transferViewSchema>;

// ---------------------------------------------------------------- the engine's ops (spread into shared/collab/ipc.ts)

/** Why a work op (artifacts, shared issues, evidence) did not do what it was asked. */
export const COLLAB_WORK_CODES = [
  'no-identity', 'not-open', 'not-joined', 'access-removed', 'not-found', 'not-allowed', 'invalid', 'limit', 'conflict', 'read-only', 'key-reused', 'in-doubt',
  'path', 'changed', 'local-changes', 'unavailable', 'corrupt', 'disk-space', 'quota', 'failed',
] as const;
export type CollabWorkCode = (typeof COLLAB_WORK_CODES)[number];
export const workRefusal = z.object({ ok: z.literal(false), code: z.enum(COLLAB_WORK_CODES), message: words(500) }).strict();
export const workAnswer = <T extends z.ZodRawShape>(shape: T) => z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), ...shape }).strict(), workRefusal]);
export const workRequestKey = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
export const workCursor = z.string().regex(/^p[0-9]{1,15}$/);
export const workPageLimit = z.number().int().min(1).max(ARTIFACT_LIMITS.pageItems).optional();
/** What a change answers: the command's key and where it stands. */
export const workWritten = { commandKey: words(240), durability: z.enum(DURABILITY_STATES), code: code.nullable() };
/**
 * A file on this device that its service has already checked at the boundary (inside the shared project's own local
 * folder, by the disk bridge's path rules): the engine reads it and nothing else. Never from a peer.
 */
export const localFileSchema = z.string().min(3).max(4096).refine((s) => /^([A-Za-z]:[\\/]|\/|\\\\)/.test(s) && !s.includes('\0'), 'an absolute file on this device');
const pid = sharedProjectIdSchema;
const rk = workRequestKey.optional();

export const ARTIFACT_OPS = {
  'artifact.list': { body: z.object({ projectId: pid, after: workCursor.optional(), limit: workPageLimit }).strict(), result: workAnswer({ artifacts: z.array(artifactSummarySchema).max(ARTIFACT_LIMITS.pageItems), total: count, next: workCursor.nullable() }) },
  'artifact.get': { body: z.object({ projectId: pid, artifactId: recordIdSchema }).strict(), result: workAnswer({ artifact: artifactViewSchema }) },
  'artifact.comments': { body: z.object({ projectId: pid, artifactId: recordIdSchema, after: workCursor.optional(), limit: workPageLimit }).strict(), result: workAnswer({ comments: z.array(artifactCommentViewSchema).max(ARTIFACT_LIMITS.pageItems), next: workCursor.nullable() }) },
  /** A new artifact at `path` from the file the service checked in this device's folder for the project (`file`). */
  'artifact.create': {
    body: z.object({ projectId: pid, file: localFileSchema, scopeId: tokenSchema, path: artifactPathSchema, name: plainText(ARTIFACT_LIMITS.nameChars, 1).optional(), kind: z.enum(ARTIFACT_KINDS), mediaType: mediaTypeSchema.optional(), note: plainText(ARTIFACT_LIMITS.noteChars), requestKey: rk }).strict(),
    result: workAnswer({ artifactId: recordIdSchema, versionId: recordIdSchema, ...workWritten }),
  },
  /** A new version from the artifact's file the service checked in this device's folder, on `base`; `accept` asks for it to become the head. */
  'artifact.propose': {
    body: z.object({ projectId: pid, file: localFileSchema, artifactId: recordIdSchema, base: recordIdSchema, mediaType: mediaTypeSchema.optional(), note: plainText(ARTIFACT_LIMITS.noteChars), accept: z.boolean(), requestKey: rk }).strict(),
    result: workAnswer({ versionId: recordIdSchema, accepted: z.boolean().nullable(), ...workWritten, current: artifactViewSchema.nullable() }),
  },
  'artifact.accept': { body: z.object({ projectId: pid, artifactId: recordIdSchema, versionId: recordIdSchema, expectedRevision: seqSchema, requestKey: rk }).strict(), result: workAnswer({ ...workWritten, current: artifactViewSchema.nullable() }) },
  'artifact.reserve': { body: z.object({ projectId: pid, artifactId: recordIdSchema, expectedRevision: seqSchema, ttlMs: artifactReservePayload.shape.ttlMs.optional(), requestKey: rk }).strict(), result: workAnswer({ ...workWritten, current: artifactViewSchema.nullable() }) },
  'artifact.release': { body: z.object({ projectId: pid, artifactId: recordIdSchema, requestKey: rk }).strict(), result: workAnswer({ ...workWritten, current: artifactViewSchema.nullable() }) },
  'artifact.comment': { body: z.object({ projectId: pid, artifactId: recordIdSchema, versionId: recordIdSchema.nullable(), body: plainText(ARTIFACT_LIMITS.commentChars, 1), requestKey: rk }).strict(), result: workAnswer({ commentId: recordIdSchema, ...workWritten }) },
  /** Fetches a version's bytes to this device (an on-demand artifact, or one waiting its turn); answers where it stands. */
  'artifact.fetch': { body: z.object({ projectId: pid, artifactId: recordIdSchema, versionId: recordIdSchema }).strict(), result: workAnswer({ availability: z.enum(AVAILABILITY), transfer: transferViewSchema.nullable() }) },
  'artifact.cancel': { body: z.object({ projectId: pid, artifactId: recordIdSchema, versionId: recordIdSchema }).strict(), result: workAnswer({ cancelled: z.boolean() }) },
  /**
   * The verified local file of a version (for the service's preview and install): its store file, name, canonical path,
   * hash, length, media type, and every version's hash (a file at the path with one of them is not local work). With
   * `deep` the bytes are hashed again first (the final verification before an install).
   */
  'artifact.local': {
    body: z.object({ projectId: pid, artifactId: recordIdSchema, versionId: recordIdSchema, deep: z.boolean() }).strict(),
    result: workAnswer({ file: words(4096), name: words(ARTIFACT_LIMITS.nameChars), path: words(ARTIFACT_LIMITS.pathChars), hash: hashSchema, length: count, mediaType: words(120), known: z.array(hashSchema).max(ARTIFACT_LIMITS.versionsPerArtifact) }),
  },
} as const;
export type ArtifactOp = keyof typeof ARTIFACT_OPS;
export const ARTIFACT_OP_NAMES = Object.keys(ARTIFACT_OPS) as ArtifactOp[];
const ARTIFACT_READS: ReadonlySet<ArtifactOp> = new Set<ArtifactOp>(['artifact.list', 'artifact.get', 'artifact.comments', 'artifact.local']);
/** Reads answer at once; a create or a proposal stores a file first, and a deep local read hashes one (up to the blob store's 4 GiB). */
export const ARTIFACT_OP_DEADLINE_MS: Readonly<Record<ArtifactOp, number>> = Object.fromEntries(ARTIFACT_OP_NAMES.map((op) => [op,
  op === 'artifact.local' ? 300_000 : ARTIFACT_READS.has(op) ? 10_000 : op === 'artifact.create' || op === 'artifact.propose' ? 300_000 : 15_000])) as Record<ArtifactOp, number>;

// ---------------------------------------------------------------- the service's route bodies (ids are in the path; the folder is the service's)

export const ARTIFACT_BODY_MAX = 64 * 1024;
export const artifactRouteBodies = {
  create: z.object({ scopeId: tokenSchema, path: artifactPathSchema, name: plainText(ARTIFACT_LIMITS.nameChars, 1).optional(), kind: z.enum(ARTIFACT_KINDS), mediaType: mediaTypeSchema.optional(), note: plainText(ARTIFACT_LIMITS.noteChars).default(''), requestKey: rk }).strict(),
  propose: z.object({ base: recordIdSchema, mediaType: mediaTypeSchema.optional(), note: plainText(ARTIFACT_LIMITS.noteChars).default(''), accept: z.boolean().default(true), requestKey: rk }).strict(),
  accept: z.object({ expectedRevision: seqSchema, requestKey: rk }).strict(),
  reserve: z.object({ expectedRevision: seqSchema, ttlMs: artifactReservePayload.shape.ttlMs.optional(), requestKey: rk }).strict(),
  release: z.object({ requestKey: rk }).strict(),
  comment: z.object({ versionId: recordIdSchema.nullable(), body: plainText(ARTIFACT_LIMITS.commentChars, 1), requestKey: rk }).strict(),
  fetch: z.object({}).strict(),
  install: z.object({ replace: z.boolean().default(false) }).strict(),
};
