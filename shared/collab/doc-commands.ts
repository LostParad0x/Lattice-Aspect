import { z } from 'zod/v3';
import { agentRefSchema, deviceIdSchema, hashSchema, opaqueIdSchema, personIdSchema, seqSchema, tokenSchema } from './ids.js';
import {
  DOCUMENT_ID_RE, TEXT_ENCODINGS, VERSIONED_ONLY_REASONS,
  type BranchContext, type CheckpointRef, type CommentThread, type DocActor, type DocumentId, type DocumentState, type Suggestion, type TextFormat, type VersionedOnlyReason,
} from './documents.js';

/**
 * Shared projects: the payloads of the document command types (package 4C; BRIEF 7.1). A shared document's identity
 * lives in the project's ordered log (ARCHITECTURE.md decision 2): creating it, renaming it (the id is kept), deleting it
 * (a tombstone, an authorised recorded operation), restoring it, moving it to another access scope, recording a
 * reproducible checkpoint, and its comments and suggestions. The text itself is not here: it lives in the document's own
 * update log and travels on the `docs` channel (server/collab/documents/).
 *
 * The host checks every payload again (server/collab/core/commands-documents.ts) and keeps what the commands decided
 * under `ProjectState.ext.documents` (`DocumentsExt`). The page reads these shapes; nothing here imports a Node module.
 */

export const DOCUMENTS_EXT = 'documents';

/** Bounds the document commands keep, one object so the host, the tests and the page agree. */
export const DOC_COMMAND_LIMITS = {
  /** Documents one project keeps, tombstones included. */
  documents: 2048,
  pathChars: 1024,
  formerPaths: 32,
  /** Comment threads and suggestions per document. */
  threads: 256,
  suggestions: 256,
  repliesPerThread: 64,
  bodyChars: 4000,
  replacementChars: 64 * 1024,
} as const;

export const documentIdSchema = z.string().regex(DOCUMENT_ID_RE, 'not a document id');

/**
 * A project-relative path as text: forward slashes, no leading slash, no empty, `.` or `..` segment, no drive letter, no
 * backslash and no control character. The disk bridge applies the file system's own stricter rules where it writes.
 */
export const docPathSchema = z.string().min(1).max(DOC_COMMAND_LIMITS.pathChars)
  // eslint-disable-next-line no-control-regex
  .refine((p) => !/[\\\u0000-\u001f\u007f]/.test(p) && !/^[A-Za-z]:/.test(p) && !p.startsWith('/') && p.split('/').every((s) => s.length > 0 && s !== '.' && s !== '..'), 'not a project-relative path with forward slashes');

/** The case-folded key two paths collide under on a file system that ignores case. */
export const pathKey = (p: string): string => p.normalize('NFC').toLowerCase();

const textFormatSchema = z.object({
  encoding: z.enum(TEXT_ENCODINGS),
  newline: z.enum(['lf', 'crlf', 'mixed', 'none']),
  finalNewline: z.boolean(),
  indentation: z.object({ kind: z.enum(['spaces', 'tabs', 'mixed', 'none']), width: z.number().int().min(1).max(16).nullable() }).strict(),
}).strict();
const branchSchema = z.object({ branch: z.string().max(200).nullable(), sessionId: z.string().max(200).nullable() }).strict();
export const docActorSchema = z.object({ personId: personIdSchema, deviceId: deviceIdSchema, agent: agentRefSchema.optional() }).strict();

export const docCreatePayload = z.object({
  docId: documentIdSchema,
  path: docPathSchema,
  scopeId: tokenSchema,
  /** A live text document (its starting text is empty; the creator's first update writes its content), or versioned-only. */
  content: z.discriminatedUnion('kind', [
    z.object({ kind: z.literal('live'), format: textFormatSchema }).strict(),
    z.object({ kind: z.literal('versioned-only'), reason: z.enum(VERSIONED_ONLY_REASONS), detail: z.string().max(300), contentHash: hashSchema.nullable() }).strict(),
  ]),
  branch: branchSchema.optional(),
}).strict();
export const docRenamePayload = z.object({ docId: documentIdSchema, path: docPathSchema }).strict();
export const docIdPayload = z.object({ docId: documentIdSchema }).strict();
export const docScopePayload = z.object({ docId: documentIdSchema, scopeId: tokenSchema }).strict();
export const docFormatPayload = z.object({ docId: documentIdSchema, format: textFormatSchema }).strict();

const checkpointRefSchema = z.object({
  id: z.string().regex(/^cp_[0-9a-f]{32}$/),
  docId: documentIdSchema,
  epoch: seqSchema,
  seq: seqSchema,
  author: docActorSchema,
  branch: branchSchema,
  textHash: hashSchema,
  fileHash: hashSchema.nullable(),
  fileFormat: z.object({ encoding: z.enum(TEXT_ENCODINGS), newline: z.enum(['lf', 'crlf', 'mixed', 'none']) }).strict().nullable(),
  stateHash: hashSchema,
}).strict();
/** A reproducible checkpoint (server/collab/docs/checkpoint.ts): the state hash, text hash, file hash, author, document sequence and branch. */
export const docCheckpointPayload = z.object({ docId: documentIdSchema, ref: checkpointRefSchema }).strict();

const relPosSchema = z.object({
  type: z.object({ client: z.number().int().min(0).max(2 ** 32), clock: z.number().int().min(0).max(2 ** 32) }).strict().nullable().optional(),
  tname: z.string().max(64).nullable().optional(),
  item: z.object({ client: z.number().int().min(0).max(2 ** 32), clock: z.number().int().min(0).max(2 ** 32) }).strict().nullable().optional(),
  assoc: z.number().int().min(-1).max(1).optional(),
}).strict();
const anchorSchema = z.object({
  epoch: seqSchema, start: relPosSchema, end: relPosSchema, quote: z.string().max(1000), quoteLength: z.number().int().min(0).max(8 * 1024 * 1024), quoteHash: hashSchema,
}).strict();
const commentIdSchema = opaqueIdSchema;

/** A new thread (anchor and body) or a reply to one (`replyTo` the thread's id). Anchors are made on the sender's replica. */
export const docCommentPayload = z.union([
  z.object({ docId: documentIdSchema, threadId: commentIdSchema, anchor: anchorSchema, body: z.string().min(1).max(DOC_COMMAND_LIMITS.bodyChars) }).strict(),
  z.object({ docId: documentIdSchema, replyTo: z.string().max(160), replyId: commentIdSchema, body: z.string().min(1).max(DOC_COMMAND_LIMITS.bodyChars) }).strict(),
]);
export const docCommentResolvePayload = z.object({ docId: documentIdSchema, threadId: z.string().max(160), resolved: z.boolean() }).strict();
export const docSuggestPayload = z.object({
  docId: documentIdSchema, suggestionId: commentIdSchema, anchor: anchorSchema, replacement: z.string().max(DOC_COMMAND_LIMITS.replacementChars), note: z.string().max(DOC_COMMAND_LIMITS.bodyChars).default(''),
}).strict();
/** Accepting records the decision; the accepting person's own edit (one transaction of theirs) carries the text. */
export const docSuggestionDecidePayload = z.object({ docId: documentIdSchema, suggestionId: z.string().max(160), decision: z.enum(['accepted', 'declined', 'withdrawn', 'conflict']) }).strict();

export const DOCUMENT_COMMAND_TYPES = [
  'doc.create', 'doc.rename', 'doc.delete', 'doc.restore', 'doc.scope', 'doc.format', 'doc.checkpoint',
  'doc.comment', 'doc.comment.resolve', 'doc.suggest', 'doc.suggestion.decide',
] as const;
export type DocumentCommandType = (typeof DOCUMENT_COMMAND_TYPES)[number];

/** One shared document as the project log decided it. The engine derives the document layer's full record from it. */
export interface SharedDocEntry {
  docId: DocumentId;
  path: string;
  scopeId: string;
  state: DocumentState;
  versionedOnly: { reason: VersionedOnlyReason; detail: string; contentHash: string | null } | null;
  format: TextFormat | null;
  branch: BranchContext;
  formerPaths: string[];
  deleted: { by: DocActor; seq: number } | null;
  checkpoint: CheckpointRef | null;
  /** The project sequence of the event that recorded the checkpoint. */
  checkpointSeq: number | null;
  createdBy: DocActor;
  createdSeq: number;
  /** Raised by every accepted change to this entry. */
  revision: number;
}

/** What the document commands keep under `ProjectState.ext.documents`. */
export interface DocumentsExt {
  docs: Record<DocumentId, SharedDocEntry>;
  threads: Record<DocumentId, Record<string, CommentThread>>;
  suggestions: Record<DocumentId, Record<string, Suggestion>>;
}
