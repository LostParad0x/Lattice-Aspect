import { createHash, randomBytes, randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import {
  DiffAnnotationRecordSchema,
  DiffAnnotationStatusSchema,
  type DiffAnnotationRecord,
  type DiffAnnotationSide,
  type DiffAnnotationStatus,
  type NativeWorkspaceOverviewSnapshot,
  type ReviewFindingRouteResult,
  type ReviewFindingRoutingAdapter,
} from '../../shared/native-architecture-contracts.js';
import {
  ReviewFindingSchema,
  ReviewRecordSchema,
  Sha256HexSchema,
  type ProjectDecisionRecord,
  type ReviewFindingRecord,
  type ReviewFindingSeverity,
  type ReviewRecord,
} from '../../shared/runtime-contract-v2.js';
import { redactSecrets } from '../agents/redact.js';
import type { LatticeDb } from '../db/lattice-db.js';
import { TransactionalOutbox } from '../db/outbox.js';
import { coded } from '../lib/http.js';
import { parseHunks, type Hunk } from './hunks.js';
import {
  DecisionLedger,
  DecisionLedgerError,
  ReviewService,
  type HumanOwnerVerifier,
  type RecordDecisionInput,
  type RecordDecisionResult,
  type RevokeDecisionInput,
  type WaiveFindingInput,
} from './v2/decision-ledger.js';
import { normalizeRepositoryKey, unsafePath } from './worktrees.js';

export interface RevisionReviewStoreOptions {
  readonly routingAdapter?: ReviewFindingRoutingAdapter;
  readonly reviewService?: ReviewService;
  readonly decisionLedger?: DecisionLedger;
  readonly verifyHumanOwner?: HumanOwnerVerifier;
  readonly now?: () => Date;
}

export type DiffAnnotationOverviewItem = NativeWorkspaceOverviewSnapshot['worktrees']['annotations'][number];

export type PreV7BackupReceipt =
  | {
      readonly path: string;
      readonly sha256: string;
      readonly verified: true;
      readonly preMigrationSchemaVersion: number;
    }
  | {
      readonly verified: false;
      readonly reason: 'in_memory_database';
      readonly preMigrationSchemaVersion: number;
    };

export interface ActivateProvenanceStorageResult {
  readonly activated: boolean;
  readonly alreadyActive: boolean;
  readonly schemaVersion: number;
  readonly backup: PreV7BackupReceipt | null;
}

export interface RevisionReviewOverviewSummary {
  readonly openAnnotations: number;
  readonly outdatedAnnotations: number;
  readonly provenanceEnabled: boolean;
  readonly annotations: DiffAnnotationOverviewItem[];
}

export interface CreateReviewInput {
  readonly id?: string;
  readonly projectId: string;
  readonly taskId?: string;
  readonly reviewerAgentId: string;
  readonly targetRef: string;
  readonly snapshotSha?: string;
  readonly artifactIds?: readonly string[];
  readonly acceptanceCriteriaSnapshot?: readonly string[];
  readonly verdict?: ReviewRecord['verdict'];
}

export interface ListReviewsFilter {
  readonly projectId?: string;
  readonly taskId?: string;
  readonly verdict?: ReviewRecord['verdict'];
}

export interface CreateReviewFindingInput {
  readonly id?: string;
  readonly reviewId: string;
  readonly severity: ReviewFindingSeverity;
  readonly criterionRef: string;
  readonly summary: string;
  readonly evidence: string;
  readonly fileRange?: { readonly path: string; readonly startLine: number; readonly endLine: number };
  readonly projectRel?: string;
  readonly status?: ReviewFindingRecord['status'];
  readonly spawnedTaskId?: string;
}

export interface ListFindingsFilter {
  readonly reviewId?: string;
  readonly severity?: ReviewFindingSeverity;
  readonly status?: ReviewFindingRecord['status'];
}

export interface CreateDiffAnnotationInput {
  readonly id?: string;
  readonly reviewId?: string;
  readonly findingId?: string;
  readonly projectId: string;
  readonly repositoryKey: string;
  readonly revisionRef: string;
  readonly snapshotSha?: string;
  readonly worktreeId?: string;
  readonly filePath: string;
  readonly projectRel?: string;
  readonly side: DiffAnnotationSide;
  readonly startLine: number;
  readonly endLine: number;
  readonly lineAnchorSha?: string;
  /** Optional anchored line text; when provided and `lineAnchorSha` is omitted, its SHA-256 digest is computed. */
  readonly lineAnchorContent?: string | readonly string[];
  readonly body: string;
  readonly authorKind: DiffAnnotationRecord['authorKind'];
  readonly authorId: string;
}

export interface ReanchorDiffAnnotationInput {
  readonly revisionRef: string;
  readonly startLine: number;
  readonly endLine: number;
  readonly snapshotSha?: string;
  readonly worktreeId?: string;
  readonly lineAnchorSha?: string;
  readonly lineAnchorContent?: string | readonly string[];
  /** Explicit owner confirmation to apply optional one-way migration 007 if not yet activated. */
  readonly allowV7Migration?: boolean;
}

export interface ListDiffAnnotationsFilter {
  readonly projectId?: string;
  readonly repositoryKey?: string;
  readonly revisionRef?: string;
  readonly filePath?: string;
  readonly reviewId?: string;
  readonly findingId?: string;
  readonly side?: DiffAnnotationSide;
  readonly status?: DiffAnnotationStatus | readonly DiffAnnotationStatus[];
}

export type RevisionShiftOutcome =
  | 'unchanged'
  | 'lines_shifted'
  | 'range_modified'
  | 'anchor_changed'
  | 'out_of_bounds'
  | 'file_deleted';

export interface ReconcileRevisionShiftInput {
  readonly projectId: string;
  readonly repositoryKey: string;
  readonly previousRevisionRef: string;
  readonly nextRevisionRef: string;
  readonly filePath: string;
  readonly projectRel?: string;
  /** Which annotation side to reconcile (defaults to `'after'`; pass `'all'` to check both `'base'` and `'after'`). */
  readonly side?: DiffAnnotationSide | 'all';
  readonly hunks?: readonly Hunk[];
  readonly unifiedDiff?: string;
  readonly previousContent?: string;
  readonly previousLines?: readonly string[];
  readonly newContent?: string;
  readonly newLines?: readonly string[];
  readonly fileDeleted?: boolean;
  /** Optional worktree identifier scoping after-side reconciliation. */
  readonly worktreeId?: string;
  /** Optional pre-move SHA-256 of the file in the moving worktree so after-side reconciliation never touches another worktree's snapshot. */
  readonly previousSnapshotSha?: string | null;
  /** Optional post-move SHA-256 of the file in the moving worktree, persisted on verified after-side re-anchor. */
  readonly nextSnapshotSha?: string;
  /**
   * When true, re-anchors content-verified `unchanged` and anchor-verified `lines_shifted` annotations in place to
   * `nextRevisionRef` ONLY when v7 provenance storage is already activated (or `allowV7Migration: true` is explicitly
   * passed on owner consent). Defaults to `false` (drift-mark mode).
   */
  readonly reanchor?: boolean;
  /** Explicit owner confirmation to apply optional one-way migration 007 on first-time provenance activation. */
  readonly allowV7Migration?: boolean;
}

export interface RevisionShiftItem {
  readonly annotationId: string;
  readonly previousStatus: DiffAnnotationStatus;
  readonly nextStatus: DiffAnnotationStatus;
  readonly outcome: RevisionShiftOutcome;
  readonly originalStartLine: number;
  readonly originalEndLine: number;
  readonly suggestedStartLine?: number;
  readonly suggestedEndLine?: number;
  readonly reanchored?: boolean;
}

export interface RevisionShiftReconcileResult {
  readonly projectId: string;
  readonly repositoryKey: string;
  readonly previousRevisionRef: string;
  readonly nextRevisionRef: string;
  readonly filePath: string;
  readonly evaluatedCount: number;
  readonly unchangedCount: number;
  readonly outdatedMovedCount: number;
  readonly reanchoredCount?: number;
  readonly provenanceActivationRequired?: boolean;
  readonly items: RevisionShiftItem[];
}

export interface RouteFindingToAgentInput {
  readonly findingId: string;
  readonly recipientAgentId: string;
  readonly annotationId?: string;
  readonly revisionRef?: string;
  readonly routingAdapter?: ReviewFindingRoutingAdapter;
}

export interface RouteFindingToIssueInput {
  readonly findingId: string;
  readonly title?: string;
  readonly annotationId?: string;
  readonly revisionRef?: string;
  readonly routingAdapter?: ReviewFindingRoutingAdapter;
}

export interface RouteFindingOutcome {
  readonly routeResult: ReviewFindingRouteResult;
  readonly finding: ReviewFindingRecord;
  readonly annotation?: DiffAnnotationRecord;
}

interface ReviewRow {
  id: string;
  project_id: string;
  task_id: string | null;
  reviewer_agent_id: string;
  target_ref: string;
  snapshot_sha: string | null;
  artifact_ids_json: string;
  acceptance_criteria_snapshot_json: string;
  verdict: string;
  created_at: string;
  updated_at: string;
}

interface FindingRow {
  id: string;
  review_id: string;
  severity: string;
  criterion_ref: string;
  summary: string;
  evidence: string;
  file_range_json: string | null;
  status: string;
  spawned_task_id: string | null;
  created_at: string;
  updated_at: string;
}

interface AnnotationRow {
  id: string;
  review_id: string | null;
  finding_id: string | null;
  project_id: string;
  repository_key: string;
  revision_ref: string;
  snapshot_sha: string | null;
  file_path: string;
  side: string;
  start_line: number;
  end_line: number;
  line_anchor_sha: string | null;
  origin_revision_ref?: string | null;
  origin_start_line?: number | null;
  origin_end_line?: number | null;
  reanchored_from_ref?: string | null;
  reanchored_at?: string | null;
  body: string;
  author_kind: string;
  author_id: string;
  status: string;
  routed_target: string | null;
  created_at: string;
  updated_at: string;
}

export function splitContentLines(content: string): string[] {
  if (!content) return [];
  const normalized = content.replace(/\r\n/g, '\n');
  const lines = normalized.split('\n');
  if (lines.length && lines[lines.length - 1] === '') lines.pop();
  return lines;
}

/**
 * Deterministic lowercase 64-char SHA-256 digest of a line range (`1`-indexed inclusive when `startLine`/`endLine` are
 * provided, or of the entire line slice/string when omitted). Used for revision-bound inline diff anchor checks.
 */
export function computeLineAnchorSha(
  contentOrLines: string | readonly string[],
  startLine?: number,
  endLine?: number,
): string {
  const lines = typeof contentOrLines === 'string'
    ? splitContentLines(contentOrLines)
    : contentOrLines.map((line) => line.replace(/\r$/, ''));
  let slice: readonly string[];
  if (startLine !== undefined && endLine !== undefined) {
    if (!Number.isInteger(startLine) || !Number.isInteger(endLine) || startLine < 1 || endLine < startLine || endLine > lines.length) {
      throw coded(`Line range ${startLine}..${endLine} is outside content with ${lines.length} line(s).`, 'BAD_REQUEST');
    }
    slice = lines.slice(startLine - 1, endLine);
  } else {
    slice = lines;
  }
  return createHash('sha256').update(slice.join('\n'), 'utf8').digest('hex');
}

const EXTRA_SECRET_KEY_JSON_RE = /(?:^|\/)[^/]+-key\.json$/i;
const SYMBOLIC_GIT_REF_RE = /^(?:HEAD(?:[~^].*)?|FETCH_HEAD|ORIG_HEAD|MERGE_HEAD|CHERRY_PICK_HEAD)$/i;
const IMMUTABLE_HEX_SHA_RE = /^[0-9a-f]{40}(?:[0-9a-f]{24})?$/i;
const ANN_WORKTREE_SCOPE_PREFIX = 'ann_worktree_scope:';

interface PersistedAnnotationWorktreeScope {
  readonly worktreeId: string;
  readonly baseRef: string;
  readonly snapshotSha?: string;
}

function annotationWorktreeScopeKey(annotationId: string): string {
  return `${ANN_WORKTREE_SCOPE_PREFIX}${annotationId}`;
}

function writeAnnotationWorktreeScope(
  raw: LatticeDb['rawDb'],
  annotationId: string,
  scope: PersistedAnnotationWorktreeScope,
): void {
  raw.prepare('INSERT OR REPLACE INTO metadata (key, value) VALUES (?, ?)').run(
    annotationWorktreeScopeKey(annotationId),
    JSON.stringify({
      worktreeId: scope.worktreeId,
      baseRef: scope.baseRef,
      ...(scope.snapshotSha ? { snapshotSha: scope.snapshotSha } : {}),
    }),
  );
}

function parseAnnotationWorktreeScope(rawValue: string | undefined): PersistedAnnotationWorktreeScope | undefined {
  if (!rawValue) return undefined;
  try {
    const parsed = JSON.parse(rawValue) as Partial<PersistedAnnotationWorktreeScope>;
    if (typeof parsed.worktreeId !== 'string' || !parsed.worktreeId.trim()) return undefined;
    return {
      worktreeId: parsed.worktreeId.trim(),
      baseRef: typeof parsed.baseRef === 'string' ? parsed.baseRef.trim() : '',
      ...(typeof parsed.snapshotSha === 'string' && parsed.snapshotSha.trim() ? { snapshotSha: parsed.snapshotSha.trim() } : {}),
    };
  } catch {
    return undefined;
  }
}

function readAnnotationWorktreeScope(
  raw: LatticeDb['rawDb'],
  annotationId: string,
): PersistedAnnotationWorktreeScope | undefined {
  const row = raw.prepare('SELECT value FROM metadata WHERE key = ?').get(annotationWorktreeScopeKey(annotationId)) as
    | { value?: string }
    | undefined;
  return parseAnnotationWorktreeScope(row?.value);
}

function readAnnotationWorktreeScopesForIds(
  raw: LatticeDb['rawDb'],
  ids: readonly string[],
): Map<string, PersistedAnnotationWorktreeScope> {
  const out = new Map<string, PersistedAnnotationWorktreeScope>();
  if (ids.length === 0) return out;
  for (let i = 0; i < ids.length; i += 500) {
    const slice = ids.slice(i, i + 500);
    const keys = slice.map(annotationWorktreeScopeKey);
    const placeholders = keys.map(() => '?').join(', ');
    const rows = raw
      .prepare(`SELECT key, value FROM metadata WHERE key IN (${placeholders})`)
      .all(...keys) as unknown as Array<{ key: string; value: string }>;
    for (const row of rows) {
      if (!row.key.startsWith(ANN_WORKTREE_SCOPE_PREFIX)) continue;
      const annId = row.key.slice(ANN_WORKTREE_SCOPE_PREFIX.length);
      const parsed = parseAnnotationWorktreeScope(row.value);
      if (parsed) out.set(annId, parsed);
    }
  }
  return out;
}

export function assertExactRevisionRef(revisionRef: string, fieldName = 'revisionRef'): string {
  const trimmed = revisionRef.trim();
  if (!trimmed || trimmed.length > 200) {
    throw coded(`${fieldName} must be a non-empty full immutable git commit OID (40-char SHA-1 or 64-char SHA-256 hex).`, 'INVALID_INPUT');
  }
  if (SYMBOLIC_GIT_REF_RE.test(trimmed)) {
    throw coded(`Symbolic git ref "${trimmed}" cannot be used as an exact annotation revision identity.`, 'INVALID_INPUT');
  }
  if (!IMMUTABLE_HEX_SHA_RE.test(trimmed)) {
    throw coded(
      `${fieldName} "${trimmed}" is not a full canonical immutable commit OID (expected 40-char SHA-1 or 64-char SHA-256 hex; abbreviated SHAs, mutable branch names, and symbolic refs are rejected).`,
      'INVALID_INPUT',
    );
  }
  return trimmed.toLowerCase();
}

function assertSafeReviewPath(filePath: string, projectRel?: string): void {
  const issue = unsafePath(filePath, projectRel ?? '');
  if (issue) {
    throw coded(`Unsafe file path "${filePath}": ${issue}`, 'FORBIDDEN');
  }
  if (EXTRA_SECRET_KEY_JSON_RE.test(filePath)) {
    throw coded(`Unsafe file path "${filePath}": This looks like a credentials file; Lattice Aspect never integrates or shows it.`, 'FORBIDDEN');
  }
}

function rowToReview(row: ReviewRow): ReviewRecord {
  return ReviewRecordSchema.parse({
    id: row.id,
    projectId: row.project_id,
    ...(row.task_id ? { taskId: row.task_id } : {}),
    reviewerAgentId: row.reviewer_agent_id,
    targetRef: row.target_ref,
    ...(row.snapshot_sha ? { snapshotSha: row.snapshot_sha } : {}),
    artifactIds: JSON.parse(row.artifact_ids_json) as string[],
    acceptanceCriteriaSnapshot: JSON.parse(row.acceptance_criteria_snapshot_json) as string[],
    verdict: row.verdict,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function rowToFinding(row: FindingRow): ReviewFindingRecord {
  return ReviewFindingSchema.parse({
    id: row.id,
    reviewId: row.review_id,
    severity: row.severity,
    criterionRef: row.criterion_ref,
    summary: row.summary,
    evidence: row.evidence,
    ...(row.file_range_json ? { fileRange: JSON.parse(row.file_range_json) as ReviewFindingRecord['fileRange'] } : {}),
    status: row.status,
    ...(row.spawned_task_id ? { spawnedTaskId: row.spawned_task_id } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function rowToAnnotation(row: AnnotationRow, worktreeId?: string): DiffAnnotationRecord {
  const hasProvenance = Boolean(
    row.origin_revision_ref
    && row.origin_start_line != null
    && row.origin_end_line != null
    && row.reanchored_from_ref
    && row.reanchored_at,
  );
  const trimmedWtId = worktreeId?.trim() || undefined;
  return DiffAnnotationRecordSchema.parse({
    id: row.id,
    ...(row.review_id ? { reviewId: row.review_id } : {}),
    ...(row.finding_id ? { findingId: row.finding_id } : {}),
    projectId: row.project_id,
    repositoryKey: row.repository_key,
    revisionRef: row.revision_ref,
    ...(row.snapshot_sha ? { snapshotSha: row.snapshot_sha } : {}),
    ...(trimmedWtId ? { worktreeId: trimmedWtId } : {}),
    filePath: row.file_path,
    side: row.side,
    startLine: Number(row.start_line),
    endLine: Number(row.end_line),
    ...(row.line_anchor_sha ? { lineAnchorSha: row.line_anchor_sha } : {}),
    ...(hasProvenance
      ? {
          provenance: {
            originRevisionRef: row.origin_revision_ref!,
            originStartLine: Number(row.origin_start_line),
            originEndLine: Number(row.origin_end_line),
            reanchoredFromRef: row.reanchored_from_ref!,
            reanchoredAt: row.reanchored_at!,
          },
        }
      : {}),
    body: row.body,
    authorKind: row.author_kind,
    authorId: row.author_id,
    status: row.status,
    ...(row.routed_target ? { routedTarget: row.routed_target } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

/** Secret-redacted copy of a `DiffAnnotationRecord` safe for HTTP responses. */
export function sanitizeDiffAnnotation(annotation: DiffAnnotationRecord): DiffAnnotationRecord {
  return {
    ...annotation,
    filePath: redactSecrets(annotation.filePath),
    revisionRef: redactSecrets(annotation.revisionRef),
    body: redactSecrets(annotation.body),
    ...(annotation.worktreeId ? { worktreeId: redactSecrets(annotation.worktreeId) } : {}),
    ...(annotation.routedTarget ? { routedTarget: redactSecrets(annotation.routedTarget) } : {}),
    ...(annotation.provenance
      ? {
          provenance: {
            ...annotation.provenance,
            originRevisionRef: redactSecrets(annotation.provenance.originRevisionRef),
            reanchoredFromRef: redactSecrets(annotation.provenance.reanchoredFromRef),
          },
        }
      : {}),
  };
}

function findAnchorWindow(lines: readonly string[], span: number, targetSha: string): { startLine: number; endLine: number } | undefined {
  if (span <= 0 || span > lines.length) return undefined;
  let match: { startLine: number; endLine: number } | undefined;
  for (let i = 0; i <= lines.length - span; i++) {
    const candidateSha = computeLineAnchorSha(lines.slice(i, i + span));
    if (candidateSha === targetSha) {
      if (match) {
        // Ambiguous duplicate match: refuse silent auto-reanchor and let caller mark outdated_moved.
        return undefined;
      }
      match = { startLine: i + 1, endLine: i + span };
    }
  }
  return match;
}

function evaluateHunkDrift(
  startLine: number,
  endLine: number,
  hunks: readonly Hunk[],
): { outcome: 'unchanged' | 'lines_shifted' | 'range_modified'; suggestedStartLine?: number; suggestedEndLine?: number } {
  let lineDelta = 0;
  for (const h of hunks) {
    if (h.oldLines === 0) {
      // Pure insertion right after 1-indexed line `h.oldStart` (0 means before line 1).
      if (h.oldStart < startLine) {
        lineDelta += h.newLines;
      } else if (h.oldStart >= startLine && h.oldStart < endLine) {
        return { outcome: 'range_modified' };
      }
      continue;
    }
    const oldEnd = h.oldStart + h.oldLines - 1;
    if (oldEnd < startLine) {
      lineDelta += h.newLines - h.oldLines;
    } else if (h.oldStart <= endLine && oldEnd >= startLine) {
      return { outcome: 'range_modified' };
    }
  }
  if (lineDelta !== 0) {
    return {
      outcome: 'lines_shifted',
      suggestedStartLine: Math.max(1, startLine + lineDelta),
      suggestedEndLine: Math.max(1, endLine + lineDelta),
    };
  }
  return { outcome: 'unchanged' };
}

/**
 * Revision-bound review & inline diff annotation store backed by `LatticeDb` (`reviews`, `review_findings`,
 * `diff_annotations`). Enforces `unsafePath()` validation before persisting paths, tracks line-shift / revision drift
 * without deleting historical annotations, and routes findings/annotations via an injected `ReviewFindingRoutingAdapter`.
 */
export class RevisionReviewStore {
  private readonly routingAdapter?: ReviewFindingRoutingAdapter;
  private readonly reviewService: ReviewService;
  private readonly decisionLedger: DecisionLedger;
  private readonly now: () => Date;
  private markedSqliteOnly = false;
  private markedProvenanceSqliteOnly = false;
  private provenanceColumnsPresent = false;

  constructor(private readonly db: LatticeDb, options: RevisionReviewStoreOptions = {}) {
    this.routingAdapter = options.routingAdapter;
    this.now = options.now ?? (() => new Date());
    const ledger = options.decisionLedger ?? new DecisionLedger(db, new TransactionalOutbox(db), {
      now: this.now,
      verifyHumanOwner: options.verifyHumanOwner ?? (() => false),
    });
    this.decisionLedger = ledger;
    if (options.reviewService) {
      this.reviewService = options.reviewService;
    } else {
      // Fail-closed default ReviewService when verifyHumanOwner is omitted: owns all reviews/review_findings
      // governance rules and refuses human_owner waivers unless a verified HumanOwnerVerifier or ReviewService is supplied.
      this.reviewService = new ReviewService(db, ledger, { now: this.now });
    }
  }

  private nowIso(): string {
    return this.now().toISOString();
  }

  /** Read-only column probe via `PRAGMA table_info(diff_annotations)` (zero SQLite writes). */
  hasProvenanceColumns(): boolean {
    if (this.provenanceColumnsPresent) return true;
    const cols = this.db.rawDb.prepare('PRAGMA table_info(diff_annotations)').all() as Array<{ name?: string }>;
    const present = cols.some((c) => c.name === 'origin_revision_ref');
    if (present) this.provenanceColumnsPresent = true;
    return present;
  }

  /**
   * Atomically creates and independently verifies a pre-v7 SQLite backup under `<dbDir>/backups/`
   * before applying one-way optional migration 007. Fails closed (`IO_ERROR` / `CONFLICT`) if
   * backup creation or read-only verification fails, leaving SQLite schema untouched.
   */
  private createVerifiedPreV7Backup(): PreV7BackupReceipt {
    const versionRow = this.db.rawDb.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    const preMigrationSchemaVersion = Number(versionRow?.user_version ?? 0);
    const dbPath = this.db.dbPath;
    if (!dbPath || dbPath === ':memory:' || dbPath.startsWith('file::memory:')) {
      return {
        verified: false,
        reason: 'in_memory_database',
        preMigrationSchemaVersion,
      };
    }

    const dbDir = path.dirname(dbPath);
    const backupDir = path.join(dbDir, 'backups');
    const stamp = this.now().toISOString().replace(/[:.]/g, '-');
    const rand = randomBytes(4).toString('hex');
    const fileName = `pre-v7-${stamp}-${rand}.sqlite`;
    const tmpPath = path.join(backupDir, `.${fileName}.tmp`);
    const backupPath = path.join(backupDir, fileName);
    const receiptTmpPath = path.join(backupDir, `.${fileName}.sha256.tmp`);
    const receiptPath = `${backupPath}.sha256`;

    const cleanupBestEffort = () => {
      for (const candidate of [tmpPath, backupPath, receiptTmpPath, receiptPath]) {
        try { fs.rmSync(candidate, { force: true }); } catch { /* best-effort */ }
      }
    };

    try {
      let existingDirStat: fs.Stats | undefined;
      try {
        existingDirStat = fs.lstatSync(backupDir);
      } catch (err) {
        const errCode = (err as { code?: string })?.code;
        if (errCode !== 'ENOENT') {
          throw coded(
            `Unable to inspect pre-v7 backup directory: ${err instanceof Error ? err.message : String(err)}`,
            'IO_ERROR',
          );
        }
      }
      if (existingDirStat) {
        if (existingDirStat.isSymbolicLink() || !existingDirStat.isDirectory()) {
          throw coded('Pre-v7 backup path exists and is not a regular directory; refusing v7 migration.', 'IO_ERROR');
        }
      } else {
        fs.mkdirSync(backupDir, { recursive: true });
      }

      this.db.rawDb.prepare('VACUUM INTO ?').run(tmpPath);
      fs.renameSync(tmpPath, backupPath);

      let quickCheckOk = false;
      let backupUserVersion = Number.NaN;
      const verifyDb = new DatabaseSync(backupPath, { readOnly: true });
      try {
        verifyDb.exec('PRAGMA busy_timeout = 5000;');
        const qcRows = verifyDb.prepare('PRAGMA quick_check').all() as Array<{ quick_check?: string }>;
        quickCheckOk = qcRows.length > 0 && qcRows.every((r) => r.quick_check === 'ok');
        const uvRow = verifyDb.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
        backupUserVersion = Number(uvRow?.user_version ?? Number.NaN);
      } finally {
        verifyDb.close();
      }

      if (!quickCheckOk) {
        throw coded('Pre-v7 SQLite backup failed PRAGMA quick_check; refusing v7 migration.', 'CONFLICT');
      }
      if (!Number.isInteger(backupUserVersion) || backupUserVersion >= 7) {
        throw coded(
          `Pre-v7 SQLite backup reported unexpected PRAGMA user_version=${backupUserVersion} (expected < 7); refusing v7 migration.`,
          'CONFLICT',
        );
      }

      const backupBytes = fs.readFileSync(backupPath);
      const sha256 = createHash('sha256').update(backupBytes).digest('hex');
      fs.writeFileSync(receiptTmpPath, `${sha256}  ${fileName}\n`, 'utf8');
      fs.renameSync(receiptTmpPath, receiptPath);

      return {
        path: backupPath,
        sha256,
        verified: true,
        preMigrationSchemaVersion: backupUserVersion,
      };
    } catch (err) {
      cleanupBestEffort();
      if (err && typeof err === 'object' && 'code' in err && ((err as { code?: unknown }).code === 'IO_ERROR' || (err as { code?: unknown }).code === 'CONFLICT')) {
        throw err;
      }
      throw coded(
        `Failed to create and verify pre-v7 SQLite backup before migration: ${err instanceof Error ? err.message : String(err)}`,
        'IO_ERROR',
      );
    }
  }

  /**
   * Explicitly activates optional migration `007` (`wp5-annotation-provenance`) on deliberate owner consent,
   * creating and verifying a pre-v7 SQLite backup first before raising the folder's SQLite reader floor to v7.
   * Never called automatically from background worktree events.
   */
  activateProvenanceStorage(): ActivateProvenanceStorageResult {
    const alreadyActive = this.hasProvenanceColumns();
    let backup: PreV7BackupReceipt | null = null;
    if (!alreadyActive || !this.markedProvenanceSqliteOnly) {
      backup = this.ensureProvenanceMigrationApplied();
    }
    const row = this.db.rawDb.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    return {
      activated: true,
      alreadyActive,
      schemaVersion: Number(row?.user_version ?? 7),
      backup,
    };
  }

  /**
   * Applies optional migration `007` (`wp5-annotation-provenance`) and marks
   * `'revision_annotation_provenance'` in `schema.json` / `metadata` in one atomic,
   * crash-safe call ONLY when explicitly owner-activated (`activateProvenanceStorage` or
   * explicit `allowV7Migration: true`). Creates and verifies a pre-v7 backup first when
   * the database is not yet at v7.
   */
  private ensureProvenanceMigrationApplied(): PreV7BackupReceipt | null {
    if (this.markedProvenanceSqliteOnly && this.hasProvenanceColumns()) {
      return null;
    }
    const versionRow = this.db.rawDb.prepare('PRAGMA user_version').get() as { user_version?: number } | undefined;
    const currentVersion = Number(versionRow?.user_version ?? 0);
    const needsPreV7Backup = !this.hasProvenanceColumns() && currentVersion < 7;
    const backup = needsPreV7Backup ? this.createVerifiedPreV7Backup() : null;
    this.db.applyOptionalMigration(7, { feature: 'revision_annotation_provenance' });
    this.provenanceColumnsPresent = true;
    this.markedProvenanceSqliteOnly = true;
    return backup;
  }

  /** Exposes the shared SQLite handle backing this review store (read-only getter). */
  get database(): LatticeDb {
    return this.db;
  }

  // --- Reviews (delegated to Track C ReviewService as single governance owner) ---

  createReview(input: CreateReviewInput): ReviewRecord {
    const requestedVerdict = input.verdict ?? 'pending';
    ReviewRecordSchema.shape.verdict.parse(requestedVerdict);
    if (requestedVerdict === 'approved') {
      throw new DecisionLedgerError(
        'INVALID_TRANSITION',
        'Cannot create a review directly in approved verdict; create pending and finalize through ReviewService.',
      );
    }
    const nowMs = this.now().getTime();
    const created = this.reviewService.createReview({
      id: input.id ?? `rev_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      projectId: input.projectId,
      ...(input.taskId ? { taskId: input.taskId } : {}),
      reviewerAgentId: input.reviewerAgentId,
      targetRef: input.targetRef,
      ...(input.snapshotSha ? { snapshotSha: input.snapshotSha } : {}),
      ...(input.artifactIds ? { artifactIds: input.artifactIds } : {}),
      ...(input.acceptanceCriteriaSnapshot ? { acceptanceCriteriaSnapshot: input.acceptanceCriteriaSnapshot } : {}),
      nowMs,
    });
    if (requestedVerdict !== 'pending') {
      return this.reviewService.finalizeVerdict(created.id, requestedVerdict, { nowMs });
    }
    return created;
  }

  getReview(reviewId: string): ReviewRecord | undefined {
    return this.reviewService.getReview(reviewId);
  }

  listReviews(filter: ListReviewsFilter = {}): ReviewRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.projectId) { clauses.push('project_id = ?'); params.push(filter.projectId); }
    if (filter.taskId) { clauses.push('task_id = ?'); params.push(filter.taskId); }
    if (filter.verdict) { clauses.push('verdict = ?'); params.push(filter.verdict); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.rawDb.prepare(`SELECT * FROM reviews ${where} ORDER BY created_at ASC`).all(...params) as unknown as ReviewRow[];
    return rows.map(rowToReview);
  }

  updateReviewVerdict(reviewId: string, verdict: ReviewRecord['verdict']): ReviewRecord {
    const parsedVerdict = ReviewRecordSchema.shape.verdict.parse(verdict);
    if (parsedVerdict === 'pending') {
      const existing = this.reviewService.getReview(reviewId);
      if (!existing) throw coded(`Review "${reviewId}" not found.`, 'NOT_FOUND');
      if (existing.verdict !== 'pending') {
        throw new DecisionLedgerError('INVALID_TRANSITION', `Cannot revert review ${reviewId} from ${existing.verdict} to pending`);
      }
      return existing;
    }
    return this.reviewService.finalizeVerdict(reviewId, parsedVerdict, { nowMs: this.now().getTime() });
  }

  // --- Review Findings (delegated to Track C ReviewService as single governance owner) ---

  createFinding(input: CreateReviewFindingInput): ReviewFindingRecord {
    if (input.fileRange) {
      assertSafeReviewPath(input.fileRange.path, input.projectRel);
      if (input.fileRange.endLine < input.fileRange.startLine) {
        throw coded('fileRange.endLine must be >= fileRange.startLine.', 'BAD_REQUEST');
      }
    }
    const requestedStatus = input.status ?? 'open';
    ReviewFindingSchema.shape.status.parse(requestedStatus);
    if (requestedStatus === 'waived') {
      throw new DecisionLedgerError(
        'AUTHORITY_DENIED',
        'Findings cannot be created directly as waived; file open and record a governed waiver via DecisionLedger.',
      );
    }
    if (requestedStatus === 'fixed') {
      throw new DecisionLedgerError('INVALID_TRANSITION', 'Findings must be filed open before marking fixed.');
    }
    if (requestedStatus === 'spawned_issue' && input.severity === 'blocking_defect') {
      throw new DecisionLedgerError(
        'INVALID_TRANSITION',
        'Blocking defect cannot be created as spawned_issue without fix or human_owner waiver.',
      );
    }
    return this.reviewService.fileFinding({
      id: input.id ?? `find_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      reviewId: input.reviewId,
      severity: input.severity,
      criterionRef: input.criterionRef,
      summary: input.summary,
      evidence: input.evidence,
      ...(input.fileRange ? { fileRange: { path: input.fileRange.path, startLine: input.fileRange.startLine, endLine: input.fileRange.endLine } } : {}),
      ...(input.spawnedTaskId ? { spawnedTaskId: input.spawnedTaskId } : {}),
      nowMs: this.now().getTime(),
    });
  }

  getFinding(findingId: string): ReviewFindingRecord | undefined {
    return this.reviewService.getFinding(findingId);
  }

  listFindings(filter: ListFindingsFilter = {}): ReviewFindingRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.reviewId) { clauses.push('review_id = ?'); params.push(filter.reviewId); }
    if (filter.severity) { clauses.push('severity = ?'); params.push(filter.severity); }
    if (filter.status) { clauses.push('status = ?'); params.push(filter.status); }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.rawDb.prepare(`SELECT * FROM review_findings ${where} ORDER BY created_at ASC`).all(...params) as unknown as FindingRow[];
    return rows.map(rowToFinding);
  }

  updateFindingStatus(
    findingId: string,
    status: ReviewFindingRecord['status'],
    options: { readonly spawnedTaskId?: string } = {},
  ): ReviewFindingRecord {
    const parsedStatus = ReviewFindingSchema.shape.status.parse(status);
    const nowMs = this.now().getTime();
    if (parsedStatus === 'fixed') {
      return this.reviewService.markFindingFixed(findingId, { nowMs });
    }
    if (parsedStatus === 'spawned_issue') {
      return this.reviewService.markFindingSpawnedTask(findingId, options.spawnedTaskId, { nowMs });
    }
    if (parsedStatus === 'waived') {
      throw new DecisionLedgerError(
        'AUTHORITY_DENIED',
        `Finding ${findingId} cannot be waived directly via updateFindingStatus; use DecisionLedger / waiveFinding.`,
      );
    }
    throw new DecisionLedgerError(
      'INVALID_TRANSITION',
      `Finding ${findingId} cannot be transitioned directly to 'open' via updateFindingStatus.`,
    );
  }

  /** Governed finding waiver delegated directly to Track C's `ReviewService` + `DecisionLedger`. */
  waiveFinding(findingId: string, input: WaiveFindingInput): RecordDecisionResult {
    return this.reviewService.waiveFinding(findingId, input);
  }

  /** Governed decision recording delegated directly to Track C's `DecisionLedger` (available with orchestrationV2 OFF). */
  recordDecision(input: RecordDecisionInput): RecordDecisionResult {
    return this.decisionLedger.recordDecision(input);
  }

  /** Governed decision revocation delegated directly to Track C's `DecisionLedger` (available with orchestrationV2 OFF). */
  revokeDecision(decisionId: string, input: RevokeDecisionInput): RecordDecisionResult {
    return this.decisionLedger.revokeDecision(decisionId, input);
  }

  /** Read-only recent decisions listing delegated to Track C's `DecisionLedger` (zero SQLite writes). */
  listRecentDecisions(limit = 25): ProjectDecisionRecord[] {
    return this.decisionLedger.listRecentDecisions(limit);
  }

  // --- Revision-Bound Inline Diff Annotations ---

  createAnnotation(input: CreateDiffAnnotationInput): DiffAnnotationRecord {
    assertSafeReviewPath(input.filePath, input.projectRel);
    const exactRevisionRef = assertExactRevisionRef(input.revisionRef);
    const canonicalRepoKey = normalizeRepositoryKey(input.repositoryKey);
    if (!Number.isInteger(input.startLine) || !Number.isInteger(input.endLine) || input.startLine < 1 || input.endLine < input.startLine) {
      throw coded(`Invalid line range ${input.startLine}..${input.endLine}: expected positive integers with endLine >= startLine.`, 'BAD_REQUEST');
    }

    // G7: pre-validate reviewId / findingId foreign keys and linkage BEFORE SQLite insert.
    if (input.reviewId !== undefined) {
      const review = this.getReview(input.reviewId);
      if (!review) {
        throw coded(`Review "${input.reviewId}" not found.`, 'NOT_FOUND');
      }
      if (review.projectId !== input.projectId) {
        throw coded(`Review "${input.reviewId}" belongs to project "${review.projectId}", not "${input.projectId}".`, 'CONFLICT');
      }
    }
    if (input.findingId !== undefined) {
      const finding = this.getFinding(input.findingId);
      if (!finding) {
        throw coded(`Review finding "${input.findingId}" not found.`, 'NOT_FOUND');
      }
      const findingReview = this.getReview(finding.reviewId);
      if (findingReview && findingReview.projectId !== input.projectId) {
        throw coded(`Review finding "${input.findingId}" belongs to project "${findingReview.projectId}", not "${input.projectId}".`, 'CONFLICT');
      }
      if (input.reviewId !== undefined && finding.reviewId !== input.reviewId) {
        throw coded(`Review finding "${input.findingId}" belongs to review "${finding.reviewId}", not "${input.reviewId}".`, 'CONFLICT');
      }
    }

    const computedAnchorSha = input.lineAnchorSha
      ?? (input.lineAnchorContent !== undefined ? computeLineAnchorSha(input.lineAnchorContent) : undefined);

    const ts = this.nowIso();
    const parsed = DiffAnnotationRecordSchema.safeParse({
      id: input.id ?? `ann_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
      ...(input.reviewId ? { reviewId: input.reviewId } : {}),
      ...(input.findingId ? { findingId: input.findingId } : {}),
      projectId: input.projectId,
      repositoryKey: canonicalRepoKey,
      revisionRef: exactRevisionRef,
      ...(input.snapshotSha ? { snapshotSha: input.snapshotSha } : {}),
      ...(input.worktreeId ? { worktreeId: input.worktreeId } : {}),
      filePath: input.filePath,
      side: input.side,
      startLine: input.startLine,
      endLine: input.endLine,
      ...(computedAnchorSha ? { lineAnchorSha: computedAnchorSha } : {}),
      body: input.body,
      authorKind: input.authorKind,
      authorId: input.authorId,
      status: 'open',
      createdAt: ts,
      updatedAt: ts,
    });
    if (!parsed.success) {
      throw coded(
        `Invalid diff annotation: ${parsed.error.issues.map((i) => `${i.path.join('.') || '<root>'}: ${i.message}`).join('; ')}`,
        'BAD_REQUEST',
      );
    }
    const record = parsed.data;

    this.db.transaction((raw) => {
      // A2 downgrade marker: mark SQLite-only feature durably BEFORE inserting into diff_annotations.
      if (!this.markedSqliteOnly) {
        this.db.markSqliteOnlyFeature('revision_annotations');
      }
      raw.prepare(
        `INSERT INTO diff_annotations (
          id, review_id, finding_id, project_id, repository_key, revision_ref, snapshot_sha,
          file_path, side, start_line, end_line, line_anchor_sha, body, author_kind, author_id,
          status, routed_target, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      ).run(
        record.id,
        record.reviewId ?? null,
        record.findingId ?? null,
        record.projectId,
        record.repositoryKey,
        record.revisionRef,
        record.snapshotSha ?? null,
        record.filePath,
        record.side,
        record.startLine,
        record.endLine,
        record.lineAnchorSha ?? null,
        record.body,
        record.authorKind,
        record.authorId,
        record.status,
        record.routedTarget ?? null,
        record.createdAt,
        record.updatedAt,
      );
      if (record.worktreeId) {
        writeAnnotationWorktreeScope(raw, record.id, {
          worktreeId: record.worktreeId,
          baseRef: record.revisionRef,
          ...(record.snapshotSha ? { snapshotSha: record.snapshotSha } : {}),
        });
      }
    });
    this.markedSqliteOnly = true;
    return record;
  }

  getAnnotation(annotationId: string): DiffAnnotationRecord | undefined {
    const row = this.db.rawDb.prepare('SELECT * FROM diff_annotations WHERE id = ?').get(annotationId) as AnnotationRow | undefined;
    if (!row) return undefined;
    const scope = readAnnotationWorktreeScope(this.db.rawDb, row.id);
    return rowToAnnotation(row, scope?.worktreeId);
  }

  listAnnotations(filter: ListDiffAnnotationsFilter = {}): DiffAnnotationRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.projectId) { clauses.push('project_id = ?'); params.push(filter.projectId); }
    if (filter.repositoryKey) { clauses.push('repository_key = ?'); params.push(normalizeRepositoryKey(filter.repositoryKey)); }
    if (filter.revisionRef) { clauses.push('revision_ref = ?'); params.push(filter.revisionRef); }
    if (filter.filePath) { clauses.push('file_path = ?'); params.push(filter.filePath); }
    if (filter.reviewId) { clauses.push('review_id = ?'); params.push(filter.reviewId); }
    if (filter.findingId) { clauses.push('finding_id = ?'); params.push(filter.findingId); }
    if (filter.side) { clauses.push('side = ?'); params.push(filter.side); }
    if (filter.status) {
      const statuses = Array.isArray(filter.status) ? filter.status : [filter.status];
      if (statuses.length === 0) return [];
      clauses.push(`status IN (${statuses.map(() => '?').join(', ')})`);
      params.push(...statuses);
    }
    const where = clauses.length ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.rawDb
      .prepare(`SELECT * FROM diff_annotations ${where} ORDER BY file_path ASC, start_line ASC, created_at ASC`)
      .all(...params) as unknown as AnnotationRow[];
    const scopes = readAnnotationWorktreeScopesForIds(this.db.rawDb, rows.map((r) => r.id));
    return rows.map((row) => rowToAnnotation(row, scopes.get(row.id)?.worktreeId));
  }

  resolveAnnotation(annotationId: string, options: { readonly allowFromRouted?: boolean } = {}): DiffAnnotationRecord {
    return this.db.transaction((raw) => {
      const existing = raw.prepare('SELECT * FROM diff_annotations WHERE id = ?').get(annotationId) as AnnotationRow | undefined;
      if (!existing) throw coded(`Diff annotation "${annotationId}" not found.`, 'NOT_FOUND');
      if (
        (existing.status === 'routed_agent' || existing.status === 'routed_issue')
        && !options.allowFromRouted
      ) {
        throw coded(
          `Cannot resolve diff annotation "${annotationId}" from terminal routed status '${existing.status}'.`,
          'INVALID_TRANSITION',
        );
      }
      const ts = this.nowIso();
      raw.prepare("UPDATE diff_annotations SET status = 'resolved', updated_at = ? WHERE id = ?").run(ts, annotationId);
      const updated = raw.prepare('SELECT * FROM diff_annotations WHERE id = ?').get(annotationId) as unknown as AnnotationRow;
      return rowToAnnotation(updated, readAnnotationWorktreeScope(raw, annotationId)?.worktreeId);
    });
  }

  reopenAnnotation(annotationId: string): DiffAnnotationRecord {
    return this.db.transaction((raw) => {
      const existing = raw.prepare('SELECT * FROM diff_annotations WHERE id = ?').get(annotationId) as AnnotationRow | undefined;
      if (!existing) throw coded(`Diff annotation "${annotationId}" not found.`, 'NOT_FOUND');
      if (existing.status !== 'resolved') {
        throw coded(
          `Cannot reopen diff annotation "${annotationId}" from status '${existing.status}'; only resolved annotations can be reopened.`,
          'INVALID_TRANSITION',
        );
      }
      const ts = this.nowIso();
      raw.prepare("UPDATE diff_annotations SET status = 'open', updated_at = ? WHERE id = ? AND status = 'resolved'").run(ts, annotationId);
      const updated = raw.prepare('SELECT * FROM diff_annotations WHERE id = ?').get(annotationId) as unknown as AnnotationRow;
      return rowToAnnotation(updated, readAnnotationWorktreeScope(raw, annotationId)?.worktreeId);
    });
  }

  reanchorAnnotation(annotationId: string, input: ReanchorDiffAnnotationInput): DiffAnnotationRecord {
    const nextRevisionRef = assertExactRevisionRef(input.revisionRef);
    if (!Number.isInteger(input.startLine) || !Number.isInteger(input.endLine) || input.startLine < 1 || input.endLine < input.startLine) {
      throw coded(`Invalid line range ${input.startLine}..${input.endLine}: expected positive integers with endLine >= startLine.`, 'BAD_REQUEST');
    }
    if (input.snapshotSha !== undefined && !Sha256HexSchema.safeParse(input.snapshotSha).success) {
      throw coded('snapshotSha must be a 64-character lowercase SHA-256 hex digest.', 'INVALID_INPUT');
    }
    const nextWorktreeId = input.worktreeId !== undefined ? input.worktreeId.trim() : undefined;
    if (input.worktreeId !== undefined && (!nextWorktreeId || nextWorktreeId.length > 200)) {
      throw coded('worktreeId must be a non-empty string of at most 200 characters.', 'INVALID_INPUT');
    }
    const nextAnchorSha = input.lineAnchorSha
      ?? (input.lineAnchorContent !== undefined ? computeLineAnchorSha(input.lineAnchorContent) : undefined);
    if (nextAnchorSha !== undefined && !Sha256HexSchema.safeParse(nextAnchorSha).success) {
      throw coded('lineAnchorSha must be a 64-character lowercase SHA-256 hex digest.', 'INVALID_INPUT');
    }

    // Validate existence and allowed state BEFORE checking provenance storage activation.
    const existing = this.getAnnotation(annotationId);
    if (!existing) throw coded(`Diff annotation "${annotationId}" not found.`, 'NOT_FOUND');
    if (existing.status !== 'open' && existing.status !== 'outdated_moved') {
      throw coded(
        `Cannot re-anchor diff annotation "${annotationId}" from status '${existing.status}'; only 'open' or 'outdated_moved' annotations can be re-anchored.`,
        'INVALID_TRANSITION',
      );
    }

    if (!this.hasProvenanceColumns()) {
      if (input.allowV7Migration !== true) {
        throw coded(
          'Re-anchoring annotations requires activating provenance storage first (one-way schema upgrade to v7). Activate provenance storage or confirm allowV7Migration=true.',
          'CONFLICT',
        );
      }
      this.ensureProvenanceMigrationApplied();
    }
    const ts = this.nowIso();
    return this.db.transaction((raw) => {
      const current = raw.prepare('SELECT * FROM diff_annotations WHERE id = ?').get(annotationId) as AnnotationRow | undefined;
      if (!current) throw coded(`Diff annotation "${annotationId}" not found.`, 'NOT_FOUND');
      if (current.status !== 'open' && current.status !== 'outdated_moved') {
        throw coded(
          `Cannot re-anchor diff annotation "${annotationId}" from status '${current.status}'; only 'open' or 'outdated_moved' annotations can be re-anchored.`,
          'INVALID_TRANSITION',
        );
      }
      raw.prepare(
        `UPDATE diff_annotations
         SET origin_revision_ref = COALESCE(origin_revision_ref, revision_ref),
             origin_start_line   = COALESCE(origin_start_line, start_line),
             origin_end_line     = COALESCE(origin_end_line, end_line),
             reanchored_from_ref = revision_ref,
             reanchored_at       = ?,
             revision_ref        = ?,
             start_line          = ?,
             end_line            = ?,
             snapshot_sha        = COALESCE(?, snapshot_sha),
             line_anchor_sha     = COALESCE(?, line_anchor_sha),
             status              = 'open',
             updated_at          = ?
         WHERE id = ? AND status IN ('open', 'outdated_moved')`,
      ).run(
        ts,
        nextRevisionRef,
        input.startLine,
        input.endLine,
        input.snapshotSha ?? null,
        nextAnchorSha ?? null,
        ts,
        annotationId,
      );
      const updated = raw.prepare('SELECT * FROM diff_annotations WHERE id = ?').get(annotationId) as unknown as AnnotationRow;
      const existingScope = readAnnotationWorktreeScope(raw, annotationId);
      const effectiveWorktreeId = nextWorktreeId ?? existingScope?.worktreeId;
      if (effectiveWorktreeId) {
        writeAnnotationWorktreeScope(raw, annotationId, {
          worktreeId: effectiveWorktreeId,
          baseRef: nextRevisionRef,
          ...(updated.snapshot_sha ? { snapshotSha: updated.snapshot_sha } : {}),
        });
      }
      return rowToAnnotation(updated, effectiveWorktreeId);
    });
  }

  /**
   * Detects line-shift / revision drift across open annotations for `(projectId, repositoryKey, previousRevisionRef, filePath)`
   * against updated hunks or file content for `nextRevisionRef`. Marks moved/modified/stale annotations `outdated_moved`
   * without ever deleting review history, while leaving unchanged anchors `open`.
   */
  reconcileRevisionShift(input: ReconcileRevisionShiftInput): RevisionShiftReconcileResult {
    assertSafeReviewPath(input.filePath, input.projectRel);
    const previousRevisionRef = assertExactRevisionRef(input.previousRevisionRef, 'previousRevisionRef');
    const nextRevisionRef = assertExactRevisionRef(input.nextRevisionRef, 'nextRevisionRef');
    const canonicalRepoKey = normalizeRepositoryKey(input.repositoryKey);
    const sideFilter = input.side ?? 'after';
    const hunks: readonly Hunk[] | undefined = input.hunks
      ?? (input.unifiedDiff !== undefined ? parseHunks(input.unifiedDiff) : undefined);
    const newLines: readonly string[] | undefined = input.newLines
      ?? (input.newContent !== undefined ? splitContentLines(input.newContent) : undefined);
    const previousLines: readonly string[] | undefined = input.previousLines
      ?? (input.previousContent !== undefined ? splitContentLines(input.previousContent) : undefined);

    const listedOpen = this.listAnnotations({
      projectId: input.projectId,
      repositoryKey: canonicalRepoKey,
      revisionRef: previousRevisionRef,
      filePath: input.filePath,
      ...(sideFilter === 'all' ? {} : { side: sideFilter }),
      status: 'open',
    });

    // BB-7: strict canonical after-side identity enforcement.
    // - Missing pre-move snapshot evidence (previousSnapshotSha === undefined/null) -> never match or mutate after-side notes.
    // - Legacy snapshotless annotation (!ann.snapshotSha) -> never match or mutate on reconcile (preserved untouched).
    // - Persisted worktreeId enforced strictly: when input.worktreeId is supplied, match ONLY annotations persisted with that
    //   exact worktreeId (even if two worktrees have identical baseRef AND identical file bytes/snapshotSha).
    // - When input.worktreeId is omitted, refuse to mutate annotations bound to a specific persisted worktreeId.
    const targetWorktreeId = input.worktreeId?.trim() || undefined;
    const normalizedPrevSnap = typeof input.previousSnapshotSha === 'string'
      ? input.previousSnapshotSha.trim().toLowerCase()
      : input.previousSnapshotSha;

    const openAnnotations = listedOpen.filter((ann) => {
      if (ann.side !== 'after') return true;
      if (normalizedPrevSnap === undefined || normalizedPrevSnap === null || !normalizedPrevSnap) {
        return false;
      }
      if (!ann.snapshotSha) {
        return false;
      }
      if (ann.snapshotSha.toLowerCase() !== normalizedPrevSnap) {
        return false;
      }
      if (targetWorktreeId !== undefined) {
        return ann.worktreeId === targetWorktreeId;
      }
      return ann.worktreeId === undefined;
    });

    const items: RevisionShiftItem[] = [];
    const toMarkOutdated: string[] = [];
    const toReanchor: Array<{ id: string; startLine: number; endLine: number; snapshotSha?: string; worktreeId?: string }> = [];
    const reanchorEnabled = Boolean(input.reanchor);
    const canPersistProvenance = this.hasProvenanceColumns() || input.allowV7Migration === true;
    const hasVerificationInput = hunks !== undefined || newLines !== undefined;
    let provenanceActivationRequired = false;

    for (const ann of openAnnotations) {
      let outcome: RevisionShiftOutcome = 'unchanged';
      let suggestedStartLine: number | undefined;
      let suggestedEndLine: number | undefined;
      let anchorVerifiedShift = false;
      let anchorVerifiedUnchanged = false;

      if (input.fileDeleted) {
        outcome = 'file_deleted';
      } else if (!hasVerificationInput && reanchorEnabled) {
        outcome = 'anchor_changed';
      } else {
        if (hunks) {
          const drift = evaluateHunkDrift(ann.startLine, ann.endLine, hunks);
          outcome = drift.outcome;
          suggestedStartLine = drift.suggestedStartLine;
          suggestedEndLine = drift.suggestedEndLine;
        }

        if (newLines) {
          const span = ann.endLine - ann.startLine + 1;
          const expectedSha = ann.lineAnchorSha
            ?? (previousLines && ann.endLine <= previousLines.length
              ? computeLineAnchorSha(previousLines, ann.startLine, ann.endLine)
              : undefined);

          if (outcome === 'unchanged') {
            if (ann.endLine > newLines.length) {
              const moved = expectedSha ? findAnchorWindow(newLines, span, expectedSha) : undefined;
              if (moved) {
                outcome = 'lines_shifted';
                suggestedStartLine = moved.startLine;
                suggestedEndLine = moved.endLine;
                anchorVerifiedShift = true;
              } else {
                outcome = 'out_of_bounds';
              }
            } else if (expectedSha) {
              const actualSha = computeLineAnchorSha(newLines, ann.startLine, ann.endLine);
              if (actualSha === expectedSha) {
                anchorVerifiedUnchanged = true;
              } else {
                const moved = findAnchorWindow(newLines, span, expectedSha);
                if (moved) {
                  outcome = 'lines_shifted';
                  suggestedStartLine = moved.startLine;
                  suggestedEndLine = moved.endLine;
                  anchorVerifiedShift = true;
                } else {
                  outcome = 'anchor_changed';
                }
              }
            }
          } else if (outcome === 'lines_shifted' && suggestedStartLine !== undefined && suggestedEndLine !== undefined) {
            if (expectedSha) {
              if (suggestedEndLine <= newLines.length && computeLineAnchorSha(newLines, suggestedStartLine, suggestedEndLine) === expectedSha) {
                anchorVerifiedShift = true;
              } else {
                const moved = findAnchorWindow(newLines, span, expectedSha);
                if (moved) {
                  suggestedStartLine = moved.startLine;
                  suggestedEndLine = moved.endLine;
                  anchorVerifiedShift = true;
                } else {
                  outcome = 'anchor_changed';
                  suggestedStartLine = undefined;
                  suggestedEndLine = undefined;
                }
              }
            } else if (suggestedEndLine > newLines.length) {
              outcome = 'out_of_bounds';
              suggestedStartLine = undefined;
              suggestedEndLine = undefined;
            }
          }
        }
      }

      // BB-7: automatic moves (including 'unchanged' spans) require actual content/SHA verification against newLines;
      // hunk-only, empty, or unhashed same-line inputs must never silently advance revision_ref.
      if (reanchorEnabled && outcome === 'unchanged' && !anchorVerifiedUnchanged) {
        outcome = 'anchor_changed';
      }

      const verifiedShift = reanchorEnabled
        && hasVerificationInput
        && outcome === 'lines_shifted'
        && anchorVerifiedShift
        && suggestedStartLine !== undefined
        && suggestedEndLine !== undefined;
      const verifiedUnchanged = reanchorEnabled
        && hasVerificationInput
        && outcome === 'unchanged'
        && anchorVerifiedUnchanged;

      // BB-5: never automatically trigger irreversible v7 provenance migration without explicit activation.
      const wouldReanchor = verifiedUnchanged || verifiedShift;
      if (wouldReanchor && !canPersistProvenance) {
        provenanceActivationRequired = true;
      }
      const canReanchorShift = verifiedShift && canPersistProvenance;
      const canReanchorUnchanged = verifiedUnchanged && canPersistProvenance;
      const reanchored = canReanchorUnchanged || canReanchorShift;

      const nextStatus: DiffAnnotationStatus = outcome === 'unchanged' || canReanchorShift ? 'open' : 'outdated_moved';
      if (reanchored) {
        toReanchor.push({
          id: ann.id,
          startLine: canReanchorShift ? suggestedStartLine! : ann.startLine,
          endLine: canReanchorShift ? suggestedEndLine! : ann.endLine,
          ...(ann.side === 'after' && input.nextSnapshotSha ? { snapshotSha: input.nextSnapshotSha } : {}),
          ...(ann.worktreeId ? { worktreeId: ann.worktreeId } : {}),
        });
      } else if (nextStatus === 'outdated_moved') {
        toMarkOutdated.push(ann.id);
      }
      items.push({
        annotationId: ann.id,
        previousStatus: ann.status,
        nextStatus,
        outcome,
        originalStartLine: ann.startLine,
        originalEndLine: ann.endLine,
        ...(suggestedStartLine !== undefined ? { suggestedStartLine } : {}),
        ...(suggestedEndLine !== undefined ? { suggestedEndLine } : {}),
        ...(reanchorEnabled ? { reanchored } : {}),
      });
    }

    if (toMarkOutdated.length > 0 || toReanchor.length > 0) {
      if (toReanchor.length > 0) {
        this.ensureProvenanceMigrationApplied();
      }
      const ts = this.nowIso();
      this.db.transaction((raw) => {
        if (toMarkOutdated.length > 0) {
          const stmt = raw.prepare("UPDATE diff_annotations SET status = 'outdated_moved', updated_at = ? WHERE id = ? AND status = 'open'");
          for (const id of toMarkOutdated) {
            stmt.run(ts, id);
          }
        }
        if (toReanchor.length > 0) {
          const stmt = raw.prepare(
            `UPDATE diff_annotations
             SET origin_revision_ref = COALESCE(origin_revision_ref, revision_ref),
                 origin_start_line   = COALESCE(origin_start_line, start_line),
                 origin_end_line     = COALESCE(origin_end_line, end_line),
                 reanchored_from_ref = revision_ref,
                 reanchored_at       = ?,
                 revision_ref        = ?,
                 start_line          = ?,
                 end_line            = ?,
                 snapshot_sha        = COALESCE(?, snapshot_sha),
                 status              = 'open',
                 updated_at          = ?
             WHERE id = ? AND status = 'open'`,
          );
          for (const item of toReanchor) {
            stmt.run(ts, nextRevisionRef, item.startLine, item.endLine, item.snapshotSha ?? null, ts, item.id);
            if (item.worktreeId) {
              const updatedRow = raw.prepare('SELECT snapshot_sha FROM diff_annotations WHERE id = ?').get(item.id) as
                | { snapshot_sha?: string | null }
                | undefined;
              writeAnnotationWorktreeScope(raw, item.id, {
                worktreeId: item.worktreeId,
                baseRef: nextRevisionRef,
                ...(updatedRow?.snapshot_sha ? { snapshotSha: updatedRow.snapshot_sha } : {}),
              });
            }
          }
        }
      });
    }

    return {
      projectId: input.projectId,
      repositoryKey: canonicalRepoKey,
      previousRevisionRef,
      nextRevisionRef,
      filePath: input.filePath,
      evaluatedCount: openAnnotations.length,
      unchangedCount: items.filter((item) => item.outcome === 'unchanged').length,
      outdatedMovedCount: toMarkOutdated.length,
      ...(reanchorEnabled ? { reanchoredCount: toReanchor.length } : {}),
      ...(provenanceActivationRequired ? { provenanceActivationRequired: true } : {}),
      items,
    };
  }

  // --- Routing Contracts (deferred behind injected ReviewFindingRoutingAdapter) ---

  private requireAdapter(override?: ReviewFindingRoutingAdapter): ReviewFindingRoutingAdapter {
    const adapter = override ?? this.routingAdapter;
    if (!adapter) {
      throw coded('No ReviewFindingRoutingAdapter is configured on RevisionReviewStore.', 'UNAVAILABLE');
    }
    return adapter;
  }

  async routeFindingToAgent(input: RouteFindingToAgentInput): Promise<RouteFindingOutcome> {
    const adapter = this.requireAdapter(input.routingAdapter);
    const recipientAgentId = input.recipientAgentId.trim();
    if (!recipientAgentId) {
      throw coded('recipientAgentId must be non-empty.', 'BAD_REQUEST');
    }

    const finding = this.getFinding(input.findingId);
    if (!finding) throw coded(`Review finding "${input.findingId}" not found.`, 'NOT_FOUND');
    const review = this.getReview(finding.reviewId);
    if (!review) throw coded(`Review "${finding.reviewId}" not found.`, 'NOT_FOUND');

    let annotation: DiffAnnotationRecord | undefined;
    if (input.annotationId) {
      annotation = this.getAnnotation(input.annotationId);
      if (!annotation) throw coded(`Diff annotation "${input.annotationId}" not found.`, 'NOT_FOUND');
      if (annotation.findingId && annotation.findingId !== finding.id) {
        throw coded(`Diff annotation "${annotation.id}" is already linked to another finding "${annotation.findingId}".`, 'CONFLICT');
      }
    }

    const revisionRef = input.revisionRef?.trim() || annotation?.revisionRef || review.targetRef;
    const routeResult = await adapter.routeToAgent({
      projectId: review.projectId,
      revisionRef,
      recipientAgentId,
      severity: finding.severity,
      finding,
      ...(annotation ? { annotation } : {}),
    });

    if (!routeResult.routed) {
      return { routeResult, finding, ...(annotation ? { annotation } : {}) };
    }
    const targetRef = routeResult.targetRef.trim();
    if (!targetRef) {
      throw coded('ReviewFindingRoutingAdapter returned routed=true with an empty targetRef.', 'UNAVAILABLE');
    }

    let updatedAnnotation = annotation;
    if (annotation) {
      const ts = this.nowIso();
      updatedAnnotation = this.db.transaction((raw) => {
        raw.prepare(
          `UPDATE diff_annotations
           SET status = 'routed_agent',
               routed_target = ?,
               review_id = COALESCE(review_id, ?),
               finding_id = COALESCE(finding_id, ?),
               updated_at = ?
           WHERE id = ?`,
        ).run(targetRef, review.id, finding.id, ts, annotation.id);
        return rowToAnnotation(
          raw.prepare('SELECT * FROM diff_annotations WHERE id = ?').get(annotation.id) as unknown as AnnotationRow,
          readAnnotationWorktreeScope(raw, annotation.id)?.worktreeId,
        );
      });
    }

    return {
      routeResult,
      finding,
      ...(updatedAnnotation ? { annotation: updatedAnnotation } : {}),
    };
  }

  async routeFindingToIssue(input: RouteFindingToIssueInput): Promise<RouteFindingOutcome> {
    const adapter = this.requireAdapter(input.routingAdapter);
    const finding = this.getFinding(input.findingId);
    if (!finding) throw coded(`Review finding "${input.findingId}" not found.`, 'NOT_FOUND');
    const review = this.getReview(finding.reviewId);
    if (!review) throw coded(`Review "${finding.reviewId}" not found.`, 'NOT_FOUND');

    let annotation: DiffAnnotationRecord | undefined;
    if (input.annotationId) {
      annotation = this.getAnnotation(input.annotationId);
      if (!annotation) throw coded(`Diff annotation "${input.annotationId}" not found.`, 'NOT_FOUND');
      if (annotation.findingId && annotation.findingId !== finding.id) {
        throw coded(`Diff annotation "${annotation.id}" is already linked to another finding "${annotation.findingId}".`, 'CONFLICT');
      }
    }

    const isWaivedBlocker = finding.severity === 'blocking_defect' && finding.status === 'waived';
    if (finding.severity === 'blocking_defect' && !isWaivedBlocker) {
      throw new DecisionLedgerError(
        'INVALID_TRANSITION',
        `Blocking defect ${finding.id} cannot be downgraded to spawned_issue via routeFindingToIssue without fix or human_owner waiver.`,
      );
    }
    if (!isWaivedBlocker && finding.status !== 'open') {
      throw new DecisionLedgerError(
        'INVALID_TRANSITION',
        `Finding ${finding.id} cannot be routed to a backlog issue from status '${finding.status}'.`,
      );
    }

    const revisionRef = input.revisionRef?.trim() || annotation?.revisionRef || review.targetRef;
    const title = input.title?.trim() || finding.summary;
    const routeResult = await adapter.routeToIssue({
      projectId: review.projectId,
      revisionRef,
      title,
      severity: finding.severity,
      finding,
      ...(annotation ? { annotation } : {}),
    });

    if (!routeResult.routed) {
      return { routeResult, finding, ...(annotation ? { annotation } : {}) };
    }
    const targetRef = routeResult.targetRef.trim();
    if (!targetRef) {
      throw coded('ReviewFindingRoutingAdapter returned routed=true with an empty targetRef.', 'UNAVAILABLE');
    }

    const nowMs = this.now().getTime();
    const ts = new Date(nowMs).toISOString();
    // Delegate review_findings status transition & verdict recomputation to Track C's ReviewService (single owner).
    // For an already-waived blocking_defect, preserve its 'waived' status while recording the follow-up issue.
    const updatedFinding = isWaivedBlocker
      ? finding
      : this.reviewService.markFindingSpawnedTask(finding.id, undefined, { nowMs });

    let updatedAnnotation: DiffAnnotationRecord | undefined;
    if (annotation) {
      updatedAnnotation = this.db.transaction((raw) => {
        raw.prepare(
          `UPDATE diff_annotations
           SET status = 'routed_issue',
               routed_target = ?,
               review_id = COALESCE(review_id, ?),
               finding_id = COALESCE(finding_id, ?),
               updated_at = ?
           WHERE id = ?`,
        ).run(targetRef, review.id, finding.id, ts, annotation.id);
        return rowToAnnotation(
          raw.prepare('SELECT * FROM diff_annotations WHERE id = ?').get(annotation.id) as unknown as AnnotationRow,
          readAnnotationWorktreeScope(raw, annotation.id)?.worktreeId,
        );
      });
    }

    return {
      routeResult,
      finding: updatedFinding,
      ...(updatedAnnotation ? { annotation: updatedAnnotation } : {}),
    };
  }

  /** Convenience wrapper that routes an annotation already linked to a finding to `@Agent`. */
  async routeAnnotationToAgent(
    annotationId: string,
    recipientAgentId: string,
    options: { readonly revisionRef?: string; readonly routingAdapter?: ReviewFindingRoutingAdapter } = {},
  ): Promise<RouteFindingOutcome> {
    const annotation = this.getAnnotation(annotationId);
    if (!annotation) throw coded(`Diff annotation "${annotationId}" not found.`, 'NOT_FOUND');
    if (!annotation.findingId) {
      throw coded(`Diff annotation "${annotationId}" is not linked to a review finding.`, 'CONFLICT');
    }
    return this.routeFindingToAgent({
      findingId: annotation.findingId,
      recipientAgentId,
      annotationId: annotation.id,
      ...(options.revisionRef ? { revisionRef: options.revisionRef } : {}),
      ...(options.routingAdapter ? { routingAdapter: options.routingAdapter } : {}),
    });
  }

  /**
   * Routes a linked or standalone diff annotation to a backlog issue. When standalone (`!annotation.findingId`),
   * atomically promotes it to a review + `advisory`/`follow_up_task` finding before delegating to `routeFindingToIssue`.
   */
  async routeAnnotationToIssue(
    annotationId: string,
    options: {
      readonly title?: string;
      readonly revisionRef?: string;
      readonly severity?: 'advisory' | 'follow_up_task';
      readonly reviewerAgentId?: string;
      readonly promoteStandalone?: boolean;
      readonly routingAdapter?: ReviewFindingRoutingAdapter;
    } = {},
  ): Promise<RouteFindingOutcome> {
    const adapter = this.requireAdapter(options.routingAdapter);
    const annotation = this.getAnnotation(annotationId);
    if (!annotation) throw coded(`Diff annotation "${annotationId}" not found.`, 'NOT_FOUND');

    let findingId = annotation.findingId;
    if (!findingId) {
      if (options.promoteStandalone === false) {
        throw coded(`Diff annotation "${annotationId}" is not linked to a review finding.`, 'CONFLICT');
      }
      if (annotation.status === 'routed_issue') {
        throw coded(`Diff annotation "${annotationId}" was already routed to an issue.`, 'INVALID_TRANSITION');
      }
      const severity = options.severity ?? 'follow_up_task';
      if (severity !== 'advisory' && severity !== 'follow_up_task') {
        throw coded(`Standalone annotation promotion only permits 'advisory' or 'follow_up_task' severity.`, 'INVALID_INPUT');
      }
      const reviewerAgentId = options.reviewerAgentId?.trim()
        || (annotation.authorKind === 'agent' ? annotation.authorId : 'agent_owner');
      const nowMs = this.now().getTime();
      const ts = new Date(nowMs).toISOString();

      findingId = this.db.transaction((raw) => {
        // Ensure owner agent row exists when promoting a human-authored standalone annotation.
        if (reviewerAgentId === 'agent_owner') {
          const exists = raw.prepare('SELECT id FROM agents WHERE id = ?').get('agent_owner') as { id: string } | undefined;
          if (!exists) {
            raw.prepare(
              `INSERT OR IGNORE INTO agents(
                id, handle, display_name, hue, persona, role_defaults_json, trust_tier,
                preferred_provider, status, config_version, created_at, updated_at
              ) VALUES (?, ?, ?, 265, ?, ?, 'standard', 'local', 'active', 1, ?, ?)`,
            ).run('agent_owner', 'owner', 'Owner', 'Workspace owner reviewer.', JSON.stringify({ role: 'review', policy: 'review', network: 'off' }), ts, ts);
          }
        }
        const reviewId = annotation.reviewId ?? this.reviewService.createReview({
          id: `rev_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
          projectId: annotation.projectId,
          reviewerAgentId,
          targetRef: options.revisionRef?.trim() || annotation.revisionRef,
          ...(annotation.snapshotSha ? { snapshotSha: annotation.snapshotSha } : {}),
          acceptanceCriteriaSnapshot: [],
          nowMs,
        }).id;
        const summary = (options.title?.trim() || annotation.body).trim().slice(0, 1000) || 'Inline diff annotation';
        const finding = this.reviewService.fileFinding({
          id: `find_${randomUUID().replace(/-/g, '').slice(0, 16)}`,
          reviewId,
          severity,
          criterionRef: 'Inline diff annotation',
          summary,
          evidence: annotation.body.slice(0, 8000),
          fileRange: {
            path: annotation.filePath,
            startLine: annotation.startLine,
            endLine: annotation.endLine,
          },
          nowMs,
        });
        raw.prepare(
          'UPDATE diff_annotations SET review_id = ?, finding_id = ?, updated_at = ? WHERE id = ?',
        ).run(reviewId, finding.id, ts, annotation.id);
        return finding.id;
      });
    }

    return this.routeFindingToIssue({
      findingId,
      annotationId: annotation.id,
      ...(options.title ? { title: options.title } : {}),
      ...(options.revisionRef ? { revisionRef: options.revisionRef } : {}),
      routingAdapter: adapter,
    });
  }

  /**
   * Returns a strictly sanitized workspace overview summary matching `NativeWorkspaceOverviewSnapshot['worktrees']`
   * annotation counts and items (`bodyPreview` redacted via `redactSecrets` and truncated to `<= 200` chars).
   */
  getOverviewSummary(limit = 25): RevisionReviewOverviewSummary {
    const cappedLimit = Number.isFinite(limit) ? Math.max(0, Math.min(Math.floor(limit), 200)) : 25;
    const countRow = this.db.rawDb
      .prepare(
        `SELECT
           SUM(CASE WHEN status = 'open' THEN 1 ELSE 0 END) AS open_cnt,
           SUM(CASE WHEN status = 'outdated_moved' THEN 1 ELSE 0 END) AS outdated_cnt
         FROM diff_annotations`,
      )
      .get() as { open_cnt: number | null; outdated_cnt: number | null } | undefined;

    const rows = cappedLimit > 0
      ? (this.db.rawDb
        .prepare(
          `SELECT id, file_path, start_line, end_line, revision_ref, status, body, routed_target
           FROM diff_annotations
           ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'outdated_moved' THEN 1 ELSE 2 END ASC,
                    updated_at DESC, created_at DESC
           LIMIT ?`,
        )
        .all(cappedLimit) as unknown as Array<
        Pick<AnnotationRow, 'id' | 'file_path' | 'start_line' | 'end_line' | 'revision_ref' | 'status' | 'body' | 'routed_target'>
      >)
      : [];

    const annotations: DiffAnnotationOverviewItem[] = rows.map((row) => ({
      id: row.id,
      filePath: redactSecrets(row.file_path).slice(0, 260),
      startLine: Number(row.start_line),
      endLine: Number(row.end_line),
      revisionRef: redactSecrets(row.revision_ref).slice(0, 128),
      status: DiffAnnotationStatusSchema.parse(row.status),
      bodyPreview: redactSecrets(row.body).slice(0, 200),
      ...(row.routed_target ? { routedTarget: redactSecrets(row.routed_target).slice(0, 160) } : {}),
    }));

    return {
      openAnnotations: Number(countRow?.open_cnt ?? 0),
      outdatedAnnotations: Number(countRow?.outdated_cnt ?? 0),
      provenanceEnabled: this.hasProvenanceColumns(),
      annotations,
    };
  }
}
