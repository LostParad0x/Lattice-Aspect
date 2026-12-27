import type { AgentRef, DeviceId, PersonId, ScopeId } from './ids.js';

/**
 * Shared projects: live documents (docs/collab/BRIEF.md 7.1 to 7.3, ARCHITECTURE.md decision 13). The types the page and
 * the engine both read: a document's identity and state, comment and anchor shapes, conflict proposals, drafts and the
 * save and sync states. Nothing here imports a Node module or Yjs; anchors are Yjs relative positions in their JSON form,
 * and document state bytes stay in the engine (server/collab/docs/).
 */

/** A document: `doc_` and 128 random bits in hex. It never changes when the file is renamed or moved. */
export type DocumentId = string;
export const DOCUMENT_ID_RE = /^doc_[0-9a-f]{32}$/;

/** A live document can be edited together; a deleted one is a tombstone; a versioned-only one is never live-edited. */
export const DOCUMENT_STATES = ['live', 'deleted', 'versioned-only'] as const;
export type DocumentState = (typeof DOCUMENT_STATES)[number];

/** The largest file the editor edits live (BRIEF 7.1, "over the size the editor supports"). Larger files are versioned only. */
export const LIVE_EDIT_MAX_BYTES = 4 * 1024 * 1024;

/**
 * Who made a change, as the authenticated envelope and transport said (never a Yjs client id or origin). An agent edits
 * as itself: its undo history is its own, separate from its owner's.
 *
 * Deletion policy: the right to edit a document includes deleting text other people wrote; there is no per-range check.
 * Every deletion is attributed (it travels in an update credited to its authenticated sender, kept in the update log)
 * and recoverable: from the log's history (`DocumentSession.textAt`), from a checkpoint, or by the deleter's own undo.
 */
export interface DocActor {
  personId: PersonId;
  deviceId: DeviceId;
  agent?: AgentRef;
}

/** The branch or editing session a document's text belongs to, so a checkpoint names the source it came from. */
export interface BranchContext {
  branch: string | null;
  sessionId: string | null;
}

export const TEXT_ENCODINGS = ['utf-8', 'utf-8-bom', 'utf-16le-bom', 'utf-16be-bom'] as const;
export type TextEncodingName = (typeof TEXT_ENCODINGS)[number];
/** `mixed` is reported, never rewritten: the text keeps each line's own ending. */
export type NewlineStyle = 'lf' | 'crlf' | 'mixed' | 'none';
export interface IndentationStyle {
  kind: 'spaces' | 'tabs' | 'mixed' | 'none';
  /** The commonest step of space indentation (2, 4, 8), or null for tabs or no indentation. */
  width: number | null;
}
/** How a file is written on disk, kept so the text goes back exactly as it came. */
export interface TextFormat {
  encoding: TextEncodingName;
  newline: NewlineStyle;
  finalNewline: boolean;
  indentation: IndentationStyle;
}

export const VERSIONED_ONLY_REASONS = ['binary', 'unknown-encoding', 'too-large', 'round-trip'] as const;
export type VersionedOnlyReason = (typeof VERSIONED_ONLY_REASONS)[number];
export const VERSIONED_ONLY_LABEL: Record<VersionedOnlyReason, string> = {
  binary: 'This file is binary. It is shared as versions, not edited live.',
  'unknown-encoding': 'This file is not in an encoding the editor reads safely (UTF-8, or UTF-16 with a byte order mark). It is shared as versions, not edited live.',
  'too-large': 'This file is larger than the 4 MiB the live editor supports. It is shared as versions, not edited live.',
  'round-trip': 'This file would not be written back byte for byte after editing. It is shared as versions, not edited live.',
};

/** A Yjs client id given to one writer (one Y.Doc that keeps its own state) acting for one actor, in one epoch. */
export interface ClientAssignment {
  clientId: number;
  actorKey: string;
  actor: DocActor;
  /** The writer that holds this id: only it creates content with it, so two writers never collide on one id. */
  writer: string;
  /**
   * The project sequence at which the id was given. An update the host accepted before it may not use the id. Absent
   * (or null) in an assignment made without a sequence: in force from the start of the epoch. Assignments are
   * append-only within an epoch: a replica refuses a record that changes or drops one.
   */
  seq?: number | null;
}

/** A checkpoint without its state bytes: what a record, a task or a result names. */
export interface CheckpointRef {
  id: string;
  docId: DocumentId;
  epoch: number;
  seq: number;
  author: DocActor;
  branch: BranchContext;
  /**
   * SHA-256 of the canonical held text in UTF-8: the text the collaborative document holds (LF line ends unless the
   * file's endings are mixed). Held text never contains a lone surrogate, so UTF-8 represents it exactly.
   */
  textHash: string;
  /** SHA-256 of the exact file bytes: the held text written in `fileFormat`'s encoding and newline style; null without a format. */
  fileHash: string | null;
  fileFormat: Pick<TextFormat, 'encoding' | 'newline'> | null;
  /** SHA-256 of the document's logical state (state vector and deletions), the same on every replica that holds it. */
  stateHash: string;
}

/** The identity of a shared document, independent of its file name (BRIEF 7.1). Every change raises `revision`. */
export interface DocumentRecord {
  docId: DocumentId;
  epoch: number;
  revision: number;
  /** The project-relative path, with forward slashes. */
  path: string;
  branch: BranchContext;
  scopeId: ScopeId;
  state: DocumentState;
  versionedOnly: { reason: VersionedOnlyReason; detail: string } | null;
  format: TextFormat | null;
  checkpoint: CheckpointRef | null;
  /** SHA-256 of the bytes on disk at the accepted checkpoint, in the file's own encoding. */
  contentHash: string | null;
  /** The epoch's starting state: the checkpoint text written once under a client id no writer holds. */
  genesis: { clientId: number; textHash: string; length: number };
  clients: ClientAssignment[];
  deleted: { by: DocActor; seq: number } | null;
  /** Earlier paths, oldest first, so a rename is traceable. */
  formerPaths: string[];
}

/** A Yjs relative position in its JSON form (`Y.relativePositionToJSON`). */
export interface RelativePositionJson {
  type?: { client: number; clock: number } | null;
  tname?: string | null;
  item?: { client: number; clock: number } | null;
  assoc?: number;
}

/** The most characters of quoted text an anchor carries; a longer range keeps its length and hash instead. */
export const ANCHOR_QUOTE_MAX = 1000;

/** Where a comment or suggestion points: two relative positions and the text quoted when it was made. */
export interface TextAnchor {
  epoch: number;
  start: RelativePositionJson;
  end: RelativePositionJson;
  /** The quoted text, at most ANCHOR_QUOTE_MAX characters (the start of the range when it is longer). */
  quote: string;
  /** The whole range's length and SHA-256, so a change anywhere in it is noticed even past the kept quote. */
  quoteLength: number;
  quoteHash: string;
}

/**
 * Why an anchor could not be read: its positions are not well-formed relative positions of the document's text, or one
 * of them falls between the two halves of a surrogate pair (no honest anchor does; only a forged one can).
 */
export type AnchorProblem = 'malformed-anchor' | 'inside-surrogate-pair';

export type ResolvedAnchor =
  | { status: 'anchored'; from: number; to: number; text: string; quoteChanged: boolean }
  | { status: 'orphaned'; quote: string }
  | { status: 'invalid'; code: AnchorProblem; quote: string };

export interface CommentReply {
  id: string;
  author: DocActor;
  body: string;
  seq: number;
}

export interface CommentThread {
  id: string;
  docId: DocumentId;
  anchor: TextAnchor;
  author: DocActor;
  body: string;
  seq: number;
  replies: CommentReply[];
  resolved: { by: DocActor; seq: number } | null;
}

export type SuggestionStatus = 'open' | 'accepted' | 'declined' | 'withdrawn' | 'conflict';
/** A proposed edit: its author proposes, an authorised person accepts it as one transaction of their own. */
export interface Suggestion {
  id: string;
  docId: DocumentId;
  anchor: TextAnchor;
  author: DocActor;
  replacement: string;
  note: string;
  seq: number;
  status: SuggestionStatus;
  decidedBy: DocActor | null;
}

export type ConflictOriginKind = 'person' | 'agent' | 'tool';
export interface ConflictOrigin {
  kind: ConflictOriginKind;
  actor: DocActor | null;
  /** The tool that wrote the proposed text, for an external save (an editor, a formatter, a terminal command). */
  tool: string | null;
}
/** Line ranges, half-open and zero-based, in each of the three texts. */
export interface ConflictRange {
  base: [number, number];
  current: [number, number];
  proposed: [number, number];
}
export interface ConflictText {
  text: string;
  hash: string;
}
export type ConflictStatus = 'open' | 'resolved' | 'withdrawn' | 'drafted';
/** A conflict kept as data with every original in full (BRIEF 7.3). */
export interface ConflictProposal {
  id: string;
  docId: DocumentId;
  epoch: number;
  base: ConflictText;
  current: ConflictText;
  proposed: ConflictText;
  origin: ConflictOrigin;
  ranges: ConflictRange[];
  taskId: string | null;
  reason: 'overlap' | 'revision-moved';
  status: ConflictStatus;
}

export const CONFLICT_CHOICES = ['take-current', 'take-proposed', 'keep-both', 'save-draft', 'withdraw'] as const;
export type ConflictChoice = (typeof CONFLICT_CHOICES)[number];
export const CONFLICT_CHOICE_LABEL: Record<ConflictChoice, string> = {
  'take-current': 'Keep the shared text',
  'take-proposed': 'Use the proposed text',
  'keep-both': 'Keep both, marked',
  'save-draft': 'Save the proposal as a local draft',
  withdraw: 'Withdraw the proposal',
};

/** Why a draft exists: work kept for its author that did not enter the shared document. */
export type DraftReason = 'forbidden' | 'stale-epoch' | 'deleted' | 'client-id' | 'malformed' | 'versioned-only' | 'conflict' | 'unsupported-content' | 'evicted';
export interface DocumentDraftInfo {
  id: string;
  docId: DocumentId;
  epoch: number;
  author: DocActor;
  reason: DraftReason;
  detail: string;
  /** The author's text as it would have read, when it could be worked out; null when only the update bytes are kept. */
  text: string | null;
  /**
   * The text the change was made against (the same text without the draft's change), when it could be worked out.
   * Restoring a draft merges the change from `base` to `text` into the current text as a new edit; a draft's update
   * bytes are never sent again (they would reuse its writer's numbers).
   */
  base?: string | null;
  /** For a deleted document: the choice offered to the author. */
  choice: 'restore-or-keep-draft' | 'keep-draft';
}

/** The save and sync state shown beside a shared file (BRIEF 6.4: distinct durability). */
export const DOCUMENT_SYNC_STATES = ['saved-local', 'pending-sync', 'accepted', 'conflict', 'draft', 'versioned-only'] as const;
export type DocumentSyncState = (typeof DOCUMENT_SYNC_STATES)[number];
export const DOCUMENT_SYNC_LABEL: Record<DocumentSyncState, string> = {
  'saved-local': 'Saved on this device',
  'pending-sync': 'Waiting to synchronise',
  accepted: 'Accepted by the host',
  conflict: 'Conflict: needs attention',
  draft: 'Kept as a local draft',
  'versioned-only': 'Shared as versions only',
};

/** The disk bridge's outcome for one external save (BRIEF 7.2), as the page shows it. */
export const EXTERNAL_SAVE_STATES = ['unchanged', 'applied', 'merged', 'conflict', 'missing-baseline', 'baseline-mismatch', 'undecodable'] as const;
export type ExternalSaveState = (typeof EXTERNAL_SAVE_STATES)[number];
