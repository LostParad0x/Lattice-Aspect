import { z } from 'zod/v3';
import { deviceIdSchema, hashSchema, personIdSchema, seqSchema, sharedProjectIdSchema, tokenSchema, agentRefSchema } from './ids.js';
import { DURABILITY_STATES } from './protocol.js';
import { plainText, recordIdSchema } from './room.js';

/**
 * Shared projects package 4D: source proposals, review and integration (BRIEF 8.1 and 8.2; docs/collab/progress/4D.md).
 *
 * A shared project that is a Git project keeps an *accepted source revision* (a commit and its tree) and a queue of
 * *proposals* against it, all as commands in the project log, checked by the host (server/collab/core/commands-source.ts).
 * Each machine keeps its own checkout; what travels between installations is a proposal's patch (Git's binary diff, with
 * full object ids), stored in each project's content-addressed blob store and named in the log by its SHA-256, beside the
 * Git identities that pin it: the base commit and tree it applies to and the tree it produces. Nobody's `.git` folder,
 * hooks, credentials, caches or environment travel.
 *
 * Source proposals are always in the whole-project scope: the accepted source is the project's, every member reads it, so
 * a proposal to it is read by every member too (4D.md, "Departures").
 *
 * This file holds the bounds, the path rule every changed path passes at the boundary, the command payloads, the views,
 * the engine's ops and events (spread into shared/collab/ipc.ts) and the service's route bodies. It imports no Node module.
 */

// ---------------------------------------------------------------- bounds

export const SOURCE_LIMITS = {
  /** A proposal's patch (Git's binary diff): larger proposals are refused with the reason. */
  patchBytes: 64 * 1024 * 1024,
  /** Changed files one proposal names (the core's payload arrays hold at most 256 items). */
  files: 256,
  /** Proposals a project keeps in its state, open and closed together; past it a new one is refused. */
  proposals: 2048,
  /** Revisions one proposal may have. */
  revisions: 64,
  /** Reviews kept per proposal. */
  reviews: 256,
  threads: 256,
  repliesPerThread: 64,
  /** Accepted revisions the host remembers, so a proposal on an older one is known as stale rather than unknown. */
  history: 512,
  titleChars: 300,
  bodyChars: 8000,
  commentChars: 4000,
  reasonChars: 1000,
  evidence: 16,
  /** A page of the diff, in characters (each answer stays well under the IPC's 256 KiB). */
  diffPageChars: 96 * 1024,
  /** Proposals in one list answer. */
  pageItems: 50,
  /** Document checkpoints made into one proposal (`source.propose.text`) and the text of each. */
  textFiles: 16,
  textChars: 4 * 1024 * 1024,
  /** Required approvals the policy may ask for. */
  maxApprovals: 8,
  /** Conflicting files kept, with their three versions, when a rebase does not apply cleanly. */
  conflicts: 64,
  conflictFileBytes: 8 * 1024 * 1024,
} as const;

/** A Git object id: SHA-1 (40 hex) or SHA-256 (64 hex), lower case. */
export const OID_RE = /^(?:[0-9a-f]{40}|[0-9a-f]{64})$/;
export const oidSchema = z.string().regex(OID_RE, 'not a Git object id');
/** The file modes a proposal may carry: regular and executable files. Links and submodules are refused visibly. */
export const FILE_MODES = ['100644', '100755'] as const;
export type FileMode = (typeof FILE_MODES)[number];

// ---------------------------------------------------------------- the path rule (the execution boundary, BRIEF 8.3)

const RESERVED_RE = /^(con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)(\..*)?$/i;
// eslint-disable-next-line no-control-regex -- control characters are exactly what is refused
const BAD_CHAR_RE = /[<>:"|?*\\\u0000-\u001f\u007f]/;
/** A Windows 8.3 short name ("GIT~1"): a second name for another file, never used by a path from another computer. */
const SHORT_NAME_RE = /^(?=[^.]{3,8}(?:\.|$))[^.~]{1,6}~[0-9]{1,6}(?:\.[^.]{1,3})?$/;

export const SOURCE_PATH_PROBLEMS = ['empty', 'too-long', 'absolute', 'drive', 'traversal', 'invalid-name', 'invalid-character', 'trailing-dot-or-space', 'reserved-name', 'short-name', 'git-internals'] as const;
export type SourcePathProblem = (typeof SOURCE_PATH_PROBLEMS)[number];

/**
 * Why a project-relative path is refused, or null for a path every participant's checkout can hold: forward slashes, no
 * absolute or drive path, no `.` or `..` segment, no `.git` segment in any letter case, no character Windows refuses, no
 * trailing dot or space, no reserved device name with or without an extension, no 8.3 short name, at most 1,024 characters
 * and 255 per segment. Remote absolute paths never select a local destination: every path a proposal names passes here.
 */
export function sourcePathProblem(p: unknown): SourcePathProblem | null {
  if (typeof p !== 'string' || p.length === 0) return 'empty';
  if (p.length > 1024) return 'too-long';
  if (/^[A-Za-z]:/.test(p)) return 'drive';
  if (p.startsWith('/') || p.startsWith('\\')) return 'absolute';
  for (const s of p.split('/')) {
    if (s === '..') return 'traversal';
    if (s === '' || s === '.') return 'invalid-name';
    if (s.length > 255) return 'too-long';
    if (BAD_CHAR_RE.test(s)) return 'invalid-character';
    if (/[. ]$/.test(s)) return 'trailing-dot-or-space';
    if (RESERVED_RE.test(s)) return 'reserved-name';
    if (SHORT_NAME_RE.test(s)) return 'short-name';
    if (s.toLowerCase() === '.git') return 'git-internals';
  }
  return null;
}

/**
 * Two paths (or folders on the way to them) that a case-insensitive file system would hold as one: the first pair found,
 * or null. Compared as Unicode NFC in lower case, as Windows and macOS compare names.
 */
export function caseCollision(paths: readonly string[]): [string, string] | null {
  const seen = new Map<string, string>();
  for (const p of paths) {
    const segs = p.split('/');
    for (let i = 1; i <= segs.length; i++) {
      const prefix = segs.slice(0, i).join('/');
      const key = prefix.normalize('NFC').toLowerCase();
      const other = seen.get(key);
      if (other !== undefined && other !== prefix) return [other, prefix];
      if (other === undefined) seen.set(key, prefix);
    }
  }
  return null;
}

export const sourcePathSchema = z.string().superRefine((p, ctx) => {
  const problem = sourcePathProblem(p);
  if (problem) ctx.addIssue({ code: z.ZodIssueCode.custom, message: `path refused: ${problem}` });
});

// ---------------------------------------------------------------- what a proposal names

export const FILE_CHANGES = ['add', 'delete', 'modify', 'rename', 'mode'] as const;
export type FileChange = (typeof FILE_CHANGES)[number];

/** One changed file: its path (and the path it came from for a rename), its change, modes and Git blob ids. */
export const sourceFileSchema = z.object({
  path: sourcePathSchema,
  from: sourcePathSchema.nullable(),
  change: z.enum(FILE_CHANGES),
  mode: z.enum(FILE_MODES).nullable(),
  oldMode: z.enum(FILE_MODES).nullable(),
  blob: oidSchema.nullable(),
  oldBlob: oidSchema.nullable(),
}).strict();
export type SourceFile = z.infer<typeof sourceFileSchema>;

const unique = <T>(key: (v: T) => string) => (list: T[]) => new Set(list.map(key)).size === list.length;
export const sourceFilesSchema = z.array(sourceFileSchema).min(1).max(SOURCE_LIMITS.files)
  .refine(unique((f: SourceFile) => f.path), 'a path is named once')
  .refine((files) => caseCollision(files.map((f) => f.path)) === null, 'two paths differ only in letter case');

export const commitRefSchema = z.object({ commit: oidSchema, tree: oidSchema }).strict();
export const patchRefSchema = z.object({ hash: hashSchema, length: z.number().int().min(1).max(SOURCE_LIMITS.patchBytes) }).strict();
export const proposalLinksSchema = z.object({
  /** A shared task of the room (package 3B) the proposal answers, by its id. */
  task: recordIdSchema.nullable(),
  /** A local issue's key on the author's machine (the Issues board is each person's own), as a label. */
  issue: z.string().regex(/^[A-Za-z0-9_.:-]{1,64}$/).nullable(),
}).strict();
export const evidenceSchema = z.array(tokenSchema).max(SOURCE_LIMITS.evidence).refine(unique((s: string) => s), 'evidence is named once');
/** The shared document checkpoint a proposal was made from (package 4C), when it was. */
export const documentOriginSchema = z.object({ docId: z.string().regex(/^doc_[0-9a-f]{32}$/), checkpointId: tokenSchema }).strict();

const titleSchema = plainText(SOURCE_LIMITS.titleChars, 1);
const bodySchema = plainText(SOURCE_LIMITS.bodyChars);

// ---------------------------------------------------------------- command payloads (the host checks them again)

export const sourceSettingsPayload = z.object({ requiredApprovals: z.number().int().min(0).max(SOURCE_LIMITS.maxApprovals) }).strict();
export const sourceInitPayload = commitRefSchema;
export const sourceProposePayload = z.object({
  title: titleSchema, body: bodySchema,
  base: commitRefSchema, tree: oidSchema, patch: patchRefSchema, files: sourceFilesSchema,
  links: proposalLinksSchema, evidence: evidenceSchema, document: documentOriginSchema.nullable(),
}).strict();
export const sourceRevisePayload = z.object({
  proposalId: recordIdSchema, rev: z.number().int().min(1).max(SOURCE_LIMITS.revisions),
  base: commitRefSchema, tree: oidSchema, patch: patchRefSchema, files: sourceFilesSchema,
  title: titleSchema.optional(), body: bodySchema.optional(), evidence: evidenceSchema.optional(),
}).strict();
export const sourceWithdrawPayload = z.object({ proposalId: recordIdSchema }).strict();
export const REVIEW_VERDICTS = ['approve', 'changes', 'comment'] as const;
export type ReviewVerdict = (typeof REVIEW_VERDICTS)[number];
export const sourceReviewPayload = z.object({ proposalId: recordIdSchema, rev: z.number().int().min(1), verdict: z.enum(REVIEW_VERDICTS), body: plainText(SOURCE_LIMITS.commentChars) }).strict();
const threadIdSchema = z.string().regex(/^th_[0-9a-f]{32}$/);
const replyIdSchema = z.string().regex(/^re_[0-9a-f]{32}$/);
export const lineAnchorSchema = z.object({ path: sourcePathSchema, line: z.number().int().min(1).max(10_000_000), side: z.enum(['old', 'new']) }).strict();
export const sourceCommentPayload = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('thread'), proposalId: recordIdSchema, rev: z.number().int().min(1), threadId: threadIdSchema, anchor: lineAnchorSchema, body: plainText(SOURCE_LIMITS.commentChars, 1) }).strict(),
  z.object({ kind: z.literal('reply'), proposalId: recordIdSchema, threadId: threadIdSchema, replyId: replyIdSchema, body: plainText(SOURCE_LIMITS.commentChars, 1) }).strict(),
]);
export const sourceResolvePayload = z.object({ proposalId: recordIdSchema, threadId: threadIdSchema, resolved: z.boolean() }).strict();
const signatureSchema = z.object({ name: z.string().min(1).max(120).regex(/^[^<>\n\r]+$/).refine((s) => !s.includes('\u0000'), 'no NUL'), email: z.string().min(3).max(200).regex(/^[A-Za-z0-9_.+-]+@[A-Za-z0-9.-]+$/) }).strict();
/** What the accepted commit is made with, so every machine that rebuilds it gets the same commit id. */
export const commitMetaSchema = z.object({ author: signatureSchema, committer: signatureSchema, time: z.number().int().min(0).max(32_503_680_000), message: z.string().min(1).max(10_000).refine((s) => !s.includes('\u0000'), 'no NUL') }).strict();
export type CommitMeta = z.infer<typeof commitMetaSchema>;
export const sourceIntegratePayload = z.object({ proposalId: recordIdSchema, rev: z.number().int().min(1), from: oidSchema, to: oidSchema, tree: oidSchema, meta: commitMetaSchema }).strict();
export const sourceRejectPayload = z.object({ proposalId: recordIdSchema, reason: plainText(SOURCE_LIMITS.reasonChars) }).strict();

export const SOURCE_COMMAND_TYPES = [
  'source.settings.set', 'source.init', 'source.propose', 'source.revise', 'source.withdraw', 'source.review',
  'source.comment', 'source.comment.resolve', 'source.integrate', 'source.reject',
] as const;
export type SourceCommandType = (typeof SOURCE_COMMAND_TYPES)[number];
export const isSourceType = (type: string): type is SourceCommandType => (SOURCE_COMMAND_TYPES as readonly string[]).includes(type);

export interface SourceSettings { requiredApprovals: number }
export const DEFAULT_SOURCE_SETTINGS: SourceSettings = { requiredApprovals: 1 };

// ---------------------------------------------------------------- what the page reads

const time = z.number().int().nonnegative().safe();
const count = z.number().int().nonnegative().safe();
const code = z.string().regex(/^[a-z0-9-]{1,48}$/);
const words = (max: number) => z.string().max(max);

export const sourceActorSchema = z.object({ personId: personIdSchema, deviceId: deviceIdSchema, agent: agentRefSchema.nullable() }).strict();
export type SourceActor = z.infer<typeof sourceActorSchema>;
export const PROPOSAL_STATUSES = ['open', 'withdrawn', 'rejected', 'integrated'] as const;
export type ProposalStatus = (typeof PROPOSAL_STATUSES)[number];

export const sourceRevisionViewSchema = z.object({ rev: count, base: commitRefSchema, tree: oidSchema, patch: patchRefSchema, files: count, by: sourceActorSchema, at: time }).strict();
export const sourceReviewViewSchema = z.object({ rev: count, verdict: z.enum(REVIEW_VERDICTS), body: words(SOURCE_LIMITS.commentChars), by: personIdSchema, at: time, current: z.boolean() }).strict();
export const sourceThreadViewSchema = z.object({
  threadId: threadIdSchema, rev: count, anchor: lineAnchorSchema, body: words(SOURCE_LIMITS.commentChars), by: sourceActorSchema, at: time,
  resolved: z.boolean(), replies: z.array(z.object({ replyId: replyIdSchema, body: words(SOURCE_LIMITS.commentChars), by: sourceActorSchema, at: time }).strict()).max(SOURCE_LIMITS.repliesPerThread),
}).strict();
export const sourceProposalSummarySchema = z.object({
  proposalId: recordIdSchema, title: words(SOURCE_LIMITS.titleChars), status: z.enum(PROPOSAL_STATUSES), author: sourceActorSchema,
  rev: count, base: commitRefSchema, tree: oidSchema, files: count, approvals: count, changesRequested: count, threads: count,
  /** Whether its base is the accepted revision now; a stale proposal needs a rebase (and review again) before integration. */
  stale: z.boolean(),
  /** Whether it meets the project's review policy for its current revision. */
  ready: z.boolean(),
  /** Whether its patch is in this device's store (a member fetches it from the host when it is read). */
  content: z.enum(['here', 'missing']),
  createdAt: time, updatedAt: time,
}).strict();
export type SourceProposalSummary = z.infer<typeof sourceProposalSummarySchema>;
export const sourceProposalViewSchema = sourceProposalSummarySchema.extend({
  body: words(SOURCE_LIMITS.bodyChars), patch: patchRefSchema, fileList: z.array(sourceFileSchema).max(SOURCE_LIMITS.files),
  links: proposalLinksSchema, evidence: z.array(tokenSchema).max(SOURCE_LIMITS.evidence), document: documentOriginSchema.nullable(),
  approvedBy: z.array(personIdSchema).max(256), changesBy: z.array(personIdSchema).max(256),
  revisions: z.array(sourceRevisionViewSchema).max(SOURCE_LIMITS.revisions),
  reviews: z.array(sourceReviewViewSchema).max(SOURCE_LIMITS.reviews),
  threadList: z.array(sourceThreadViewSchema).max(SOURCE_LIMITS.threads),
  /** Reviews or threads left out of this answer to keep it inside the IPC's bound (the newest are kept). */
  trimmed: z.boolean(),
  integrated: z.object({ commit: oidSchema, seq: seqSchema, by: personIdSchema }).strict().nullable(),
  rejected: z.object({ reason: words(SOURCE_LIMITS.reasonChars), by: personIdSchema }).strict().nullable(),
}).strict();
export type SourceProposalView = z.infer<typeof sourceProposalViewSchema>;
export const sourceAcceptedViewSchema = z.object({ commit: oidSchema, tree: oidSchema, seq: seqSchema, proposalId: recordIdSchema.nullable(), revisions: count }).strict();
export const sourceConflictSchema = z.object({
  path: sourcePathSchema,
  /** Each version's Git blob id and, when kept in this device's store, its SHA-256 there (null when that side has no file or it was too large to keep). */
  base: z.object({ blob: oidSchema, kept: hashSchema.nullable() }).strict().nullable(),
  current: z.object({ blob: oidSchema, kept: hashSchema.nullable() }).strict().nullable(),
  proposed: z.object({ blob: oidSchema, kept: hashSchema.nullable() }).strict().nullable(),
}).strict();
export type SourceConflict = z.infer<typeof sourceConflictSchema>;
export const checkoutStateSchema = z.object({
  repo: z.boolean(), objectFormat: z.enum(['sha1', 'sha256']).nullable(), head: oidSchema.nullable(), branch: words(255).nullable(),
  dirty: count, shallow: z.boolean(), hasAccepted: z.boolean(), acceptedRef: oidSchema.nullable(), lfs: z.boolean(), submodules: z.boolean(),
}).strict();

// ---------------------------------------------------------------- the engine's ops (spread into shared/collab/ipc.ts)

export const COLLAB_SOURCE_CODES = [
  'no-identity', 'not-open', 'not-joined', 'access-removed', 'not-found', 'not-allowed', 'invalid', 'limit', 'conflict', 'read-only', 'key-reused', 'in-doubt', 'failed',
  'host-only', 'no-accepted', 'already-initialised', 'not-a-repo', 'bad-root', 'missing-history', 'lfs', 'submodule', 'symlink', 'bad-path', 'case-collision',
  'too-large', 'empty', 'stale', 'not-ready', 'content-missing', 'mismatch', 'exists', 'busy', 'git-failed', 'not-open-proposal',
] as const;
export type CollabSourceCode = (typeof COLLAB_SOURCE_CODES)[number];
const sourceRefusal = z.object({ ok: z.literal(false), code: z.enum(COLLAB_SOURCE_CODES), message: words(500), conflicts: z.array(sourceConflictSchema).max(SOURCE_LIMITS.conflicts).optional() }).strict();
const sourceAnswer = <T extends z.ZodRawShape>(shape: T) => z.discriminatedUnion('ok', [z.object({ ok: z.literal(true), ...shape }).strict(), sourceRefusal]);
const requestKey = z.string().regex(/^[A-Za-z0-9_-]{8,64}$/);
const pid = sharedProjectIdSchema;
/** The project's attached local folder, as the service resolved it (an absolute path, checked again by the engine). */
const root = z.string().min(1).max(1024);
const branchName = z.string().min(1).max(200).regex(/^(?!-)(?!.*\.\.)(?!.*\/\/)(?!.*@\{)[A-Za-z0-9._/-]+(?<![./])$/, 'not a branch name');
export const branchNameSchema = branchName;
export const proposalSourceSchema = z.discriminatedUnion('kind', [
  /** A local branch's tip (its uncommitted changes are not part of it, and are reported). */
  z.object({ kind: z.literal('branch'), branch: branchName }).strict(),
  /** The working tree as it is, tracked and untracked files alike (ignored files are not). The person's own index is not touched. */
  z.object({ kind: z.literal('working') }).strict(),
]);
const written = { commandKey: words(240), durability: z.enum(DURABILITY_STATES), code: code.nullable() };
const notes = z.array(words(300)).max(8);
const fetchTarget = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('proposal'), proposalId: recordIdSchema, rev: z.number().int().min(1).optional(), branch: branchName, worktree: root.optional() }).strict(),
  /** The accepted revision, rebuilt here from the integrations since the newest accepted commit this checkout has. */
  z.object({ kind: z.literal('accepted'), branch: branchName.optional() }).strict(),
]);

export const SOURCE_OPS = {
  /** The accepted revision, the review policy and, with a folder, that checkout's state. */
  'source.status': {
    body: z.object({ projectId: pid, root: root.optional() }).strict(),
    result: sourceAnswer({ accepted: sourceAcceptedViewSchema.nullable(), settings: sourceSettingsPayload, checkout: checkoutStateSchema.nullable(), journal: z.boolean() }),
  },
  /** The host names its checkout's commit as the project's first accepted revision. */
  'source.init': {
    body: z.object({ projectId: pid, root, rev: branchName.optional(), requestKey: requestKey.optional() }).strict(),
    result: sourceAnswer({ commit: oidSchema, tree: oidSchema, notes, ...written }),
  },
  'source.proposals': {
    body: z.object({ projectId: pid, status: z.enum(PROPOSAL_STATUSES).optional(), after: z.string().regex(/^p[0-9]{1,15}$/).optional(), limit: z.number().int().min(1).max(SOURCE_LIMITS.pageItems).optional() }).strict(),
    result: sourceAnswer({ proposals: z.array(sourceProposalSummarySchema).max(SOURCE_LIMITS.pageItems), next: z.string().regex(/^p[0-9]{1,15}$/).nullable() }),
  },
  'source.proposal': { body: z.object({ projectId: pid, proposalId: recordIdSchema }).strict(), result: sourceAnswer({ proposal: sourceProposalViewSchema }) },
  /** A page of one revision's unified diff (binary changes named, not shown); a member fetches the patch from the host first. */
  'source.diff': {
    body: z.object({ projectId: pid, proposalId: recordIdSchema, rev: z.number().int().min(1).optional(), offset: z.number().int().min(0).max(SOURCE_LIMITS.patchBytes * 2).optional() }).strict(),
    result: sourceAnswer({ rev: count, text: words(SOURCE_LIMITS.diffPageChars), next: z.number().int().nonnegative().nullable(), binary: count }),
  },
  /** A proposal from a local branch or from the working tree, against the accepted revision. */
  'source.propose': {
    body: z.object({ projectId: pid, root, from: proposalSourceSchema, title: titleSchema, body: bodySchema, links: proposalLinksSchema.optional(), evidence: evidenceSchema.optional(), requestKey: requestKey.optional() }).strict(),
    result: sourceAnswer({ proposalId: recordIdSchema, stale: z.boolean(), notes, ...written }),
  },
  /** A proposal from given texts at given paths (a shared document's checkpoint), against the accepted tree. */
  'source.propose.text': {
    body: z.object({
      projectId: pid, root, title: titleSchema, body: bodySchema,
      files: z.array(z.object({ path: sourcePathSchema, text: z.string().max(SOURCE_LIMITS.textChars) }).strict()).min(1).max(SOURCE_LIMITS.textFiles),
      document: documentOriginSchema.nullable(), requestKey: requestKey.optional(),
    }).strict(),
    result: sourceAnswer({ proposalId: recordIdSchema, notes, ...written }),
  },
  'source.revise': {
    body: z.object({ projectId: pid, proposalId: recordIdSchema, root, from: proposalSourceSchema, title: titleSchema.optional(), body: bodySchema.optional(), requestKey: requestKey.optional() }).strict(),
    result: sourceAnswer({ rev: count, stale: z.boolean(), notes, ...written }),
  },
  /** A stale proposal's patch applied to the accepted revision with a three-way merge: a new revision when clean, the conflicts kept otherwise. */
  'source.rebase': {
    body: z.object({ projectId: pid, proposalId: recordIdSchema, root, requestKey: requestKey.optional() }).strict(),
    result: sourceAnswer({ rev: count, ...written }),
  },
  'source.withdraw': { body: z.object({ projectId: pid, proposalId: recordIdSchema, requestKey: requestKey.optional() }).strict(), result: sourceAnswer(written) },
  'source.review': {
    body: z.object({ projectId: pid, proposalId: recordIdSchema, rev: z.number().int().min(1), verdict: z.enum(REVIEW_VERDICTS), body: plainText(SOURCE_LIMITS.commentChars), requestKey: requestKey.optional() }).strict(),
    result: sourceAnswer(written),
  },
  'source.comment': {
    body: z.object({
      projectId: pid, proposalId: recordIdSchema, body: plainText(SOURCE_LIMITS.commentChars, 1),
      at: z.object({ rev: z.number().int().min(1), anchor: lineAnchorSchema }).strict().optional(), replyTo: threadIdSchema.optional(), requestKey: requestKey.optional(),
    }).strict().refine((b) => (b.at === undefined) !== (b.replyTo === undefined), 'a comment starts a thread at a line or answers a thread'),
    result: sourceAnswer({ threadId: threadIdSchema, ...written }),
  },
  'source.comment.resolve': { body: z.object({ projectId: pid, proposalId: recordIdSchema, threadId: threadIdSchema, resolved: z.boolean(), requestKey: requestKey.optional() }).strict(), result: sourceAnswer(written) },
  /** On the host only: one integration at a time, the base rechecked, a journal across the commit, the ref and the log. */
  'source.integrate': {
    body: z.object({ projectId: pid, proposalId: recordIdSchema, rev: z.number().int().min(1), root, requestKey: requestKey.optional() }).strict(),
    result: sourceAnswer({ commit: oidSchema, ...written }),
  },
  'source.reject': { body: z.object({ projectId: pid, proposalId: recordIdSchema, reason: plainText(SOURCE_LIMITS.reasonChars), requestKey: requestKey.optional() }).strict(), result: sourceAnswer(written) },
  'source.settings.set': { body: z.object({ projectId: pid, requiredApprovals: z.number().int().min(0).max(SOURCE_LIMITS.maxApprovals), requestKey: requestKey.optional() }).strict(), result: sourceAnswer(written) },
  /** A proposal's content into a new local branch (and optionally a new worktree), or the accepted revision rebuilt here. */
  'source.fetch': {
    body: z.object({ projectId: pid, root, target: fetchTarget }).strict(),
    result: sourceAnswer({ commit: oidSchema, branch: words(255).nullable(), worktree: words(1024).nullable(), notes }),
  },
} as const;
export type SourceOp = keyof typeof SOURCE_OPS;
export const SOURCE_OP_NAMES = Object.keys(SOURCE_OPS) as SourceOp[];
const SOURCE_READS: ReadonlySet<SourceOp> = new Set<SourceOp>(['source.proposals', 'source.proposal']);
/** Git work and transfers take time: 60 s for those, 10 s for the log's changes, 5 s for reads from this device. */
const SOURCE_GIT: ReadonlySet<SourceOp> = new Set<SourceOp>(['source.status', 'source.init', 'source.diff', 'source.propose', 'source.propose.text', 'source.revise', 'source.rebase', 'source.integrate', 'source.fetch']);
export const SOURCE_OP_DEADLINE_MS: Readonly<Record<SourceOp, number>> = Object.fromEntries(SOURCE_OP_NAMES.map((op) => [op, SOURCE_GIT.has(op) ? 60_000 : SOURCE_READS.has(op) ? 5_000 : 10_000])) as Record<SourceOp, number>;

// ---------------------------------------------------------------- the engine's events (spread into shared/collab/ipc.ts)

export const SOURCE_CHANGE_KINDS = ['proposal', 'accepted', 'settings'] as const;
export const SOURCE_EVENTS = [
  /** Something about the project's source changed on this device: ids only, coalesced; the service reads the ops again. */
  z.object({ kind: z.literal('event'), event: z.literal('source-change'), projectId: pid, change: z.enum(SOURCE_CHANGE_KINDS), id: recordIdSchema.nullable() }).strict(),
] as const;

// ---------------------------------------------------------------- the service's route bodies (the projectId is in the path)

export const SOURCE_BODY_MAX = 64 * 1024;
/** From a document checkpoint: the route asks the documents for the checkpoint and its text, then proposes it. */
export const SOURCE_DOC_BODY_MAX = 16 * 1024;
export const sourceRouteBodies = {
  init: z.object({ rev: branchName.optional(), requestKey: requestKey.optional() }).strict(),
  propose: z.object({ from: proposalSourceSchema, title: titleSchema, body: bodySchema, links: proposalLinksSchema.optional(), evidence: evidenceSchema.optional(), requestKey: requestKey.optional() }).strict(),
  fromDocument: z.object({ docId: z.string().regex(/^doc_[0-9a-f]{32}$/), title: titleSchema, body: bodySchema, requestKey: requestKey.optional() }).strict(),
  revise: z.object({ from: proposalSourceSchema, title: titleSchema.optional(), body: bodySchema.optional(), requestKey: requestKey.optional() }).strict(),
  plain: z.object({ requestKey: requestKey.optional() }).strict(),
  review: z.object({ rev: z.number().int().min(1), verdict: z.enum(REVIEW_VERDICTS), body: plainText(SOURCE_LIMITS.commentChars), requestKey: requestKey.optional() }).strict(),
  comment: z.object({ body: plainText(SOURCE_LIMITS.commentChars, 1), at: z.object({ rev: z.number().int().min(1), anchor: lineAnchorSchema }).strict().optional(), replyTo: threadIdSchema.optional(), requestKey: requestKey.optional() }).strict()
    .refine((b) => (b.at === undefined) !== (b.replyTo === undefined), 'a comment starts a thread at a line or answers a thread'),
  resolve: z.object({ resolved: z.boolean(), requestKey: requestKey.optional() }).strict(),
  integrate: z.object({ rev: z.number().int().min(1), requestKey: requestKey.optional() }).strict(),
  reject: z.object({ reason: plainText(SOURCE_LIMITS.reasonChars), requestKey: requestKey.optional() }).strict(),
  settings: z.object({ requiredApprovals: z.number().int().min(0).max(SOURCE_LIMITS.maxApprovals), requestKey: requestKey.optional() }).strict(),
  fetchProposal: z.object({ rev: z.number().int().min(1).optional(), branch: branchName, worktree: root.optional() }).strict(),
  fetchAccepted: z.object({ branch: branchName.optional() }).strict(),
};
