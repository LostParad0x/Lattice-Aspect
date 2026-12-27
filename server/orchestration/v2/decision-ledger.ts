import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import {
  ArtifactIdSchema,
  DecisionIdSchema,
  OperationIdSchema,
  PersistentAgentIdSchema,
  ProjectDecisionSchema,
  ProjectIdSchema,
  ReviewFindingIdSchema,
  ReviewFindingSchema,
  ReviewFindingSeveritySchema,
  ReviewIdSchema,
  ReviewRecordSchema,
  Sha256HexSchema,
  TaskIdSchema,
  type ProjectDecisionRecord,
  type ReviewFindingRecord,
  type ReviewFindingSeverity,
  type ReviewRecord,
  type TaskRecord,
  type TransactionalOutboxItem,
} from '../../../shared/runtime-contract-v2.js';
import type { LatticeDb } from '../../db/lattice-db.js';
import type { TransactionalOutbox } from '../../db/outbox.js';
import type { RunTaskStore } from './run-task-store.js';

export type DecisionLedgerErrorCode =
  | 'NOT_FOUND'
  | 'INVALID_INPUT'
  | 'INVALID_TRANSITION'
  | 'CONFLICT'
  | 'AUTHORITY_DENIED'
  | 'REVISION_MISMATCH'
  | 'BLOCKING_DEFECT_OPEN'
  | 'WAIVER_BLOCKS_REOPEN';

export class DecisionLedgerError extends Error {
  readonly code: DecisionLedgerErrorCode;

  constructor(code: DecisionLedgerErrorCode, message: string) {
    super(message);
    this.name = 'DecisionLedgerError';
    this.code = code;
  }
}

export type DecisionScope = ProjectDecisionRecord['scope'];
export type DecisionAuthority = ProjectDecisionRecord['authority'];
export type ReviewVerdict = ReviewRecord['verdict'];
export type ReviewFindingStatus = ReviewFindingRecord['status'];

export type DecisionCaller =
  | { readonly kind: 'human_owner'; readonly actorId: string; readonly ownerCredential?: string }
  | { readonly kind: 'agent'; readonly agentId: string }
  | { readonly kind: 'delegated_authority'; readonly actorId: string };

export type HumanOwnerVerifier = (
  caller: Extract<DecisionCaller, { readonly kind: 'human_owner' }>,
  signature?: string,
) => boolean;

export interface DecisionLedgerOptions {
  readonly now?: () => Date;
  /**
   * Required human-owner verifier. `DecisionLedger` fails closed (`AUTHORITY_DENIED`) whenever a caller
   * claims `human_owner` authority and no verifier is configured or the verifier returns `false`.
   */
  readonly verifyHumanOwner: HumanOwnerVerifier;
}

export interface RecordDecisionInput {
  readonly id?: string;
  readonly projectId: string;
  readonly scope: DecisionScope;
  readonly targetIds: readonly string[];
  readonly revisionRef: string;
  readonly decisionText: string;
  readonly acceptedRisks?: readonly string[];
  readonly waivedFindingIds?: readonly string[];
  readonly reopenConditions?: readonly string[];
  readonly caller: DecisionCaller;
  readonly authority: DecisionAuthority;
  readonly authorId?: string;
  readonly supersedesId?: string;
  readonly signature?: string;
  readonly operationId?: string;
  readonly fencingEpoch?: number;
  readonly nowMs?: number;
}

export interface RecordDecisionResult {
  readonly decision: ProjectDecisionRecord;
  readonly outboxItem: TransactionalOutboxItem;
  readonly updatedFindingIds: string[];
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
  readonly nowMs?: number;
}

export interface FileFindingInput {
  readonly id?: string;
  readonly reviewId: string;
  readonly severity: ReviewFindingSeverity;
  readonly criterionRef: string;
  readonly summary: string;
  readonly evidence: string;
  readonly fileRange?: { readonly path: string; readonly startLine: number; readonly endLine: number };
  readonly spawnedTaskId?: string;
  readonly autoComputeVerdict?: boolean;
  readonly nowMs?: number;
}

export interface WaiveFindingInput {
  readonly projectId?: string;
  readonly scope?: DecisionScope;
  readonly targetIds?: readonly string[];
  readonly revisionRef?: string;
  readonly decisionText: string;
  readonly acceptedRisks?: readonly string[];
  readonly reopenConditions?: readonly string[];
  readonly caller: DecisionCaller;
  readonly authority: DecisionAuthority;
  readonly signature?: string;
  readonly operationId?: string;
  readonly fencingEpoch?: number;
  readonly nowMs?: number;
}

export interface ReviewVerdictEvaluation {
  readonly reviewId: string;
  readonly targetRef: string;
  readonly verdict: ReviewVerdict;
  readonly canApprove: boolean;
  readonly openBlockingDefectIds: string[];
  readonly waivedBlockingDefectIds: string[];
  readonly fixedBlockingDefectIds: string[];
  readonly openAdvisoryIds: string[];
  readonly waivedAdvisoryIds: string[];
  readonly followUpTaskFindingIds: string[];
}

export interface RevokeDecisionInput {
  readonly reason: string;
  readonly caller: DecisionCaller;
  readonly authority: DecisionAuthority;
  readonly signature?: string;
  readonly operationId?: string;
  readonly fencingEpoch?: number;
  readonly nowMs?: number;
}

export interface ReopenEvaluationRequest {
  readonly projectId: string;
  readonly findingId: string;
  readonly revisionRef: string;
  readonly taskId?: string;
  readonly triggeredConditions?: readonly string[];
}

export interface ReopenEvaluationResult {
  readonly allowed: boolean;
  readonly reason:
    | 'waived_at_same_revision'
    | 'reopen_condition_triggered'
    | 'new_revision_ref'
    | 'open_blocking_defect'
    | 'follow_up_task_spawned'
    | 'finding_not_waived';
  readonly finding: ReviewFindingRecord;
  readonly requiresReevaluation: boolean;
  readonly waivedDecisionId?: string;
  readonly waiverRevisionRef?: string;
  readonly matchedConditions?: string[];
  readonly activeReopenConditions?: string[];
}

interface DecisionRow {
  id: string;
  project_id: string;
  scope: DecisionScope;
  target_ids_json: string;
  revision_ref: string;
  decision_text: string;
  accepted_risks_json: string;
  waived_finding_ids_json: string;
  reopen_conditions_json: string;
  author_id: string;
  authority: DecisionAuthority;
  supersedes_id: string | null;
  signature: string | null;
  created_at: string;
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
  verdict: ReviewVerdict;
  created_at: string;
  updated_at: string;
}

interface ReviewFindingRow {
  id: string;
  review_id: string;
  severity: ReviewFindingSeverity;
  criterion_ref: string;
  summary: string;
  evidence: string;
  file_range_json: string | null;
  status: ReviewFindingStatus;
  spawned_task_id: string | null;
  created_at: string;
  updated_at: string;
}

const DECISION_COLS = `id, project_id, scope, target_ids_json, revision_ref, decision_text,
  accepted_risks_json, waived_finding_ids_json, reopen_conditions_json, author_id, authority,
  supersedes_id, signature, created_at`;
const REVIEW_COLS = `id, project_id, task_id, reviewer_agent_id, target_ref, snapshot_sha,
  artifact_ids_json, acceptance_criteria_snapshot_json, verdict, created_at, updated_at`;
const FINDING_COLS = `id, review_id, severity, criterion_ref, summary, evidence, file_range_json,
  status, spawned_task_id, created_at, updated_at`;

function toIso(ms: number): string {
  if (!Number.isFinite(ms)) throw new DecisionLedgerError('INVALID_INPUT', `Invalid timestamp ms: ${ms}`);
  return new Date(ms).toISOString();
}

function parseJsonStringArray(raw: string): string[] {
  const parsed: unknown = JSON.parse(raw);
  if (!Array.isArray(parsed)) return [];
  return parsed.filter((v): v is string => typeof v === 'string');
}

function normalizeCondition(text: string): string {
  return text.trim().toLowerCase().replace(/\s+/g, ' ');
}

function rowToDecision(row: DecisionRow): ProjectDecisionRecord {
  return ProjectDecisionSchema.parse({
    id: row.id,
    projectId: row.project_id,
    scope: row.scope,
    targetIds: parseJsonStringArray(row.target_ids_json),
    revisionRef: row.revision_ref,
    decisionText: row.decision_text,
    acceptedRisks: parseJsonStringArray(row.accepted_risks_json),
    waivedFindingIds: parseJsonStringArray(row.waived_finding_ids_json),
    reopenConditions: parseJsonStringArray(row.reopen_conditions_json),
    authorId: row.author_id,
    authority: row.authority,
    ...(row.supersedes_id !== null ? { supersedesId: row.supersedes_id } : {}),
    ...(row.signature !== null ? { signature: row.signature } : {}),
    createdAt: row.created_at,
  });
}

function rowToReview(row: ReviewRow): ReviewRecord {
  return ReviewRecordSchema.parse({
    id: row.id,
    projectId: row.project_id,
    ...(row.task_id !== null ? { taskId: row.task_id } : {}),
    reviewerAgentId: row.reviewer_agent_id,
    targetRef: row.target_ref,
    ...(row.snapshot_sha !== null ? { snapshotSha: row.snapshot_sha } : {}),
    artifactIds: parseJsonStringArray(row.artifact_ids_json),
    acceptanceCriteriaSnapshot: parseJsonStringArray(row.acceptance_criteria_snapshot_json),
    verdict: row.verdict,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function rowToFinding(row: ReviewFindingRow): ReviewFindingRecord {
  const fileRange = row.file_range_json !== null
    ? (JSON.parse(row.file_range_json) as { path: string; startLine: number; endLine: number })
    : undefined;
  return ReviewFindingSchema.parse({
    id: row.id,
    reviewId: row.review_id,
    severity: row.severity,
    criterionRef: row.criterion_ref,
    summary: row.summary,
    evidence: row.evidence,
    ...(fileRange !== undefined ? { fileRange } : {}),
    status: row.status,
    ...(row.spawned_task_id !== null ? { spawnedTaskId: row.spawned_task_id } : {}),
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  });
}

function selectDecisionRow(rawDb: DatabaseSync, id: string): DecisionRow | undefined {
  return rawDb.prepare(`SELECT ${DECISION_COLS} FROM decisions WHERE id = ?`).get(id) as unknown as DecisionRow | undefined;
}

function selectReviewRow(rawDb: DatabaseSync, id: string): ReviewRow | undefined {
  return rawDb.prepare(`SELECT ${REVIEW_COLS} FROM reviews WHERE id = ?`).get(id) as unknown as ReviewRow | undefined;
}

function selectFindingRow(rawDb: DatabaseSync, id: string): ReviewFindingRow | undefined {
  return rawDb.prepare(`SELECT ${FINDING_COLS} FROM review_findings WHERE id = ?`).get(id) as unknown as ReviewFindingRow | undefined;
}

function computeVerdictFromFindings(review: ReviewRecord, findings: readonly ReviewFindingRecord[]): ReviewVerdictEvaluation {
  const openBlockingDefectIds: string[] = [];
  const waivedBlockingDefectIds: string[] = [];
  const fixedBlockingDefectIds: string[] = [];
  const openAdvisoryIds: string[] = [];
  const waivedAdvisoryIds: string[] = [];
  const followUpTaskFindingIds: string[] = [];

  for (const finding of findings) {
    if (finding.severity === 'blocking_defect') {
      if (finding.status === 'open') openBlockingDefectIds.push(finding.id);
      else if (finding.status === 'waived') waivedBlockingDefectIds.push(finding.id);
      else if (finding.status === 'fixed') fixedBlockingDefectIds.push(finding.id);
    } else if (finding.severity === 'advisory') {
      if (finding.status === 'waived') waivedAdvisoryIds.push(finding.id);
      else if (finding.status === 'open') openAdvisoryIds.push(finding.id);
    } else if (finding.severity === 'follow_up_task') {
      followUpTaskFindingIds.push(finding.id);
    }
  }

  const canApprove = openBlockingDefectIds.length === 0;
  const verdict: ReviewVerdict = canApprove ? 'approved' : 'blocked';

  return {
    reviewId: review.id,
    targetRef: review.targetRef,
    verdict,
    canApprove,
    openBlockingDefectIds,
    waivedBlockingDefectIds,
    fixedBlockingDefectIds,
    openAdvisoryIds,
    waivedAdvisoryIds,
    followUpTaskFindingIds,
  };
}

/**
 * Durable revision- and authority-bound decision ledger (`decisions` table + conservative `decision_publish` outbox).
 * Strictly enforces human governance boundaries: an agent or delegated caller cannot forge `human_owner`
 * authority, cannot waive a `blocking_defect`, and cannot supersede a `human_owner` decision.
 */
export class DecisionLedger {
  private readonly db: LatticeDb;
  private readonly outbox: TransactionalOutbox;
  private readonly now: () => Date;
  private readonly verifyHumanOwner: HumanOwnerVerifier | undefined;
  private markedSqliteOnly = false;

  constructor(db: LatticeDb, outbox: TransactionalOutbox, options: DecisionLedgerOptions) {
    this.db = db;
    this.outbox = outbox;
    this.now = options?.now ?? (() => new Date());
    this.verifyHumanOwner = options?.verifyHumanOwner;
  }

  private nowMs(override?: number): number {
    return override ?? this.now().getTime();
  }

  private resolveCallerAuthorId(
    raw: DatabaseSync,
    caller: DecisionCaller,
    requestedAuthorId?: string,
    signature?: string,
  ): string {
    const actorId = caller.kind === 'agent' ? caller.agentId : caller.actorId;
    if (!actorId.trim()) {
      throw new DecisionLedgerError('INVALID_INPUT', 'Caller actorId/agentId must be non-empty');
    }
    if (requestedAuthorId !== undefined && requestedAuthorId.trim() !== actorId.trim()) {
      throw new DecisionLedgerError(
        'AUTHORITY_DENIED',
        `Caller ${actorId} cannot record a decision under mismatched authorId ${requestedAuthorId}`,
      );
    }
    if (caller.kind === 'human_owner') {
      if (actorId.startsWith('agent_')) {
        throw new DecisionLedgerError('AUTHORITY_DENIED', `Persistent agent identity ${actorId} cannot claim human_owner authority`);
      }
      const agentRow = raw.prepare('SELECT id FROM agents WHERE id = ?').get(actorId) as { id: string } | undefined;
      if (agentRow) {
        throw new DecisionLedgerError('AUTHORITY_DENIED', `Registered agent ${actorId} cannot claim human_owner authority`);
      }
      if (typeof this.verifyHumanOwner !== 'function') {
        throw new DecisionLedgerError(
          'AUTHORITY_DENIED',
          `Human owner verifier is required; refusing unverified human_owner claim for ${actorId}`,
        );
      }
      if (!this.verifyHumanOwner(caller, signature)) {
        throw new DecisionLedgerError('AUTHORITY_DENIED', `Human owner verification failed for ${actorId}`);
      }
    }
    return actorId.trim();
  }

  recordDecision(input: RecordDecisionInput): RecordDecisionResult {
    const id = input.id ?? `dec_${randomUUID()}`;
    if (!DecisionIdSchema.safeParse(id).success) {
      throw new DecisionLedgerError('INVALID_INPUT', `Invalid decisionId: ${id}`);
    }
    if (!ProjectIdSchema.safeParse(input.projectId).success) {
      throw new DecisionLedgerError('INVALID_INPUT', `Invalid projectId: ${input.projectId}`);
    }
    const targetIds = [...new Set(input.targetIds.map((t) => t.trim()).filter(Boolean))];
    if (targetIds.length === 0) {
      throw new DecisionLedgerError('INVALID_INPUT', 'Decision targetIds must contain at least one non-empty identifier');
    }
    const revisionRef = input.revisionRef.trim();
    if (!revisionRef) {
      throw new DecisionLedgerError('INVALID_INPUT', 'Decision revisionRef must be non-empty');
    }
    const decisionText = input.decisionText.trim();
    if (!decisionText) {
      throw new DecisionLedgerError('INVALID_INPUT', 'Decision text must be non-empty');
    }
    const acceptedRisks = (input.acceptedRisks ?? []).map((r) => r.trim()).filter(Boolean);
    const waivedFindingIds = [...new Set(input.waivedFindingIds ?? [])];
    for (const fid of waivedFindingIds) {
      if (!ReviewFindingIdSchema.safeParse(fid).success) {
        throw new DecisionLedgerError('INVALID_INPUT', `Invalid waivedFindingId: ${fid}`);
      }
    }
    const reopenConditions = (input.reopenConditions ?? []).map((c) => c.trim()).filter(Boolean);
    if (input.supersedesId !== undefined && !DecisionIdSchema.safeParse(input.supersedesId).success) {
      throw new DecisionLedgerError('INVALID_INPUT', `Invalid supersedesId: ${input.supersedesId}`);
    }
    if (input.authority === 'human_owner' && input.caller.kind !== 'human_owner') {
      throw new DecisionLedgerError(
        'AUTHORITY_DENIED',
        `Caller kind=${input.caller.kind} cannot claim or forge human_owner authority`,
      );
    }

    const operationId = input.operationId ?? `op_dec_${id}`;
    if (!OperationIdSchema.safeParse(operationId).success) {
      throw new DecisionLedgerError('INVALID_INPUT', `Invalid operationId: ${operationId}`);
    }

    const nowMs = this.nowMs(input.nowMs);
    const nowIso = toIso(nowMs);

    const created = this.db.transaction((raw) => {
      if (selectDecisionRow(raw, id)) {
        throw new DecisionLedgerError('CONFLICT', `Decision already exists: ${id}`);
      }

      const authorId = this.resolveCallerAuthorId(raw, input.caller, input.authorId, input.signature);

      let previousWaivedFindingIds: string[] = [];
      if (input.supersedesId !== undefined) {
        const previous = selectDecisionRow(raw, input.supersedesId);
        if (!previous) {
          throw new DecisionLedgerError('NOT_FOUND', `Superseded decision not found: ${input.supersedesId}`);
        }
        if (previous.project_id !== input.projectId) {
          throw new DecisionLedgerError('INVALID_INPUT', `Superseded decision ${input.supersedesId} belongs to a different project`);
        }
        if (previous.authority === 'human_owner' && input.authority !== 'human_owner') {
          throw new DecisionLedgerError(
            'AUTHORITY_DENIED',
            `Delegated or agent caller cannot supersede human_owner decision ${input.supersedesId}`,
          );
        }
        previousWaivedFindingIds = parseJsonStringArray(previous.waived_finding_ids_json);
      }

      const affectedReviewIds = new Set<string>();
      const updatedFindingIds: string[] = [];
      const newWaivedSet = new Set(waivedFindingIds);

      for (const fid of waivedFindingIds) {
        const findingRow = selectFindingRow(raw, fid);
        if (!findingRow) {
          throw new DecisionLedgerError('NOT_FOUND', `Waived finding not found: ${fid}`);
        }
        const reviewRow = selectReviewRow(raw, findingRow.review_id);
        if (!reviewRow) {
          throw new DecisionLedgerError('NOT_FOUND', `Parent review not found for finding ${fid}`);
        }
        if (reviewRow.project_id !== input.projectId) {
          throw new DecisionLedgerError(
            'REVISION_MISMATCH',
            `Finding ${fid} belongs to project ${reviewRow.project_id}, not ${input.projectId}`,
          );
        }
        if (reviewRow.target_ref !== revisionRef) {
          throw new DecisionLedgerError(
            'REVISION_MISMATCH',
            `Revision-bound waiver mismatch: finding ${fid} belongs to revision ${reviewRow.target_ref}, not ${revisionRef}`,
          );
        }
        if (input.scope === 'task' && reviewRow.task_id !== null && !targetIds.includes(reviewRow.task_id)) {
          throw new DecisionLedgerError(
            'REVISION_MISMATCH',
            `Scope-bound waiver mismatch: finding ${fid} belongs to task ${reviewRow.task_id}, which is not in targetIds`,
          );
        }
        if (input.scope === 'artifact') {
          const reviewArtifactIds = parseJsonStringArray(reviewRow.artifact_ids_json);
          const allowedTargets = new Set<string>([reviewRow.id, fid, ...reviewArtifactIds]);
          if (!targetIds.some((t) => allowedTargets.has(t))) {
            throw new DecisionLedgerError(
              'REVISION_MISMATCH',
              `Scope-bound waiver mismatch: artifact waiver targetIds do not cover review ${reviewRow.id} or finding ${fid}`,
            );
          }
        }
        if (input.scope === 'project' && !targetIds.includes(input.projectId)) {
          throw new DecisionLedgerError(
            'REVISION_MISMATCH',
            `Scope-bound waiver mismatch: project waiver targetIds must include project ${input.projectId}`,
          );
        }
        if (findingRow.severity === 'blocking_defect' && input.authority !== 'human_owner') {
          throw new DecisionLedgerError(
            'AUTHORITY_DENIED',
            `Waiving blocking_defect ${fid} requires explicit human_owner authority`,
          );
        }
        if (findingRow.status === 'open') {
          raw
            .prepare("UPDATE review_findings SET status = 'waived', updated_at = ? WHERE id = ?")
            .run(nowIso, fid);
          updatedFindingIds.push(fid);
          affectedReviewIds.add(findingRow.review_id);
        }
      }

      // C-2: Re-evaluate findings previously waived by the superseded decision when not re-waived here
      // and not still waived by any other active (non-superseded) decision in the project.
      const revokedCandidates = previousWaivedFindingIds.filter((fid) => !newWaivedSet.has(fid));
      if (revokedCandidates.length > 0 && input.supersedesId !== undefined) {
        const remainingActiveRows = raw
          .prepare(
            `SELECT ${DECISION_COLS} FROM decisions d
             WHERE d.project_id = ?
               AND d.id != ?
               AND NOT EXISTS (SELECT 1 FROM decisions s WHERE s.supersedes_id = d.id)`,
          )
          .all(input.projectId, input.supersedesId) as unknown as DecisionRow[];
        const stillWaivedElsewhere = new Set<string>();
        for (const row of remainingActiveRows) {
          const dec = rowToDecision(row);
          for (const fid of dec.waivedFindingIds) {
            stillWaivedElsewhere.add(fid);
          }
        }
        for (const fid of revokedCandidates) {
          if (stillWaivedElsewhere.has(fid)) continue;
          const findingRow = selectFindingRow(raw, fid);
          if (!findingRow || findingRow.status !== 'waived') continue;
          raw
            .prepare("UPDATE review_findings SET status = 'open', updated_at = ? WHERE id = ?")
            .run(nowIso, fid);
          updatedFindingIds.push(fid);
          affectedReviewIds.add(findingRow.review_id);
        }
      }

      // Recompute verdict for any review whose findings changed due to waivers or revocations.
      for (const reviewId of affectedReviewIds) {
        const reviewRow = selectReviewRow(raw, reviewId);
        if (!reviewRow) continue;
        const findingRows = raw
          .prepare(`SELECT ${FINDING_COLS} FROM review_findings WHERE review_id = ? ORDER BY created_at ASC, rowid ASC`)
          .all(reviewId) as unknown as ReviewFindingRow[];
        const evaluation = computeVerdictFromFindings(rowToReview(reviewRow), findingRows.map(rowToFinding));
        raw
          .prepare('UPDATE reviews SET verdict = ?, updated_at = ? WHERE id = ?')
          .run(evaluation.verdict, nowIso, reviewId);
      }

      if (!this.markedSqliteOnly) {
        this.db.markSqliteOnlyFeature('orchestration_v2');
      }

      raw
        .prepare(
          `INSERT INTO decisions(
            id, project_id, scope, target_ids_json, revision_ref, decision_text,
            accepted_risks_json, waived_finding_ids_json, reopen_conditions_json,
            author_id, authority, supersedes_id, signature, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.projectId,
          input.scope,
          JSON.stringify(targetIds),
          revisionRef,
          decisionText,
          JSON.stringify(acceptedRisks),
          JSON.stringify(waivedFindingIds),
          JSON.stringify(reopenConditions),
          authorId,
          input.authority,
          input.supersedesId ?? null,
          input.signature?.trim() || null,
          nowIso,
        );

      const decision = rowToDecision(selectDecisionRow(raw, id)!);

      const { item: outboxItem } = this.outbox.enqueueInTx(raw, {
        operationId,
        orderingScope: `decision:${decision.projectId}:${decision.scope}`,
        fencingEpoch: input.fencingEpoch ?? 0,
        kind: 'decision_publish',
        requiresConservativeReconciliation: true,
        payloadJson: JSON.stringify({
          decisionId: decision.id,
          projectId: decision.projectId,
          scope: decision.scope,
          targetIds: decision.targetIds,
          revisionRef: decision.revisionRef,
          authority: decision.authority,
          waivedFindingIds: decision.waivedFindingIds,
          reopenConditions: decision.reopenConditions,
          ...(decision.supersedesId !== undefined ? { supersedesId: decision.supersedesId } : {}),
        }),
        nowMs,
      });

      return { decision, outboxItem, updatedFindingIds };
    });
    this.markedSqliteOnly = true;
    return created;
  }

  /**
   * Explicitly revokes an existing waiver/decision by recording an authoritative superseding decision
   * with `waivedFindingIds: []`. Enforces `human_owner` authority proof when revoking a `human_owner`
   * decision, atomically reopens every finding waived exclusively by `decisionId`, and recomputes
   * affected review verdicts.
   */
  revokeDecision(decisionId: string, input: RevokeDecisionInput): RecordDecisionResult {
    const existing = this.getDecision(decisionId);
    if (!existing) {
      throw new DecisionLedgerError('NOT_FOUND', `Decision not found: ${decisionId}`);
    }
    const reason = input.reason.trim();
    if (!reason) {
      throw new DecisionLedgerError('INVALID_INPUT', 'Revocation reason must be non-empty');
    }
    return this.recordDecision({
      projectId: existing.projectId,
      scope: existing.scope,
      targetIds: existing.targetIds,
      revisionRef: existing.revisionRef,
      decisionText: `Revoked decision ${decisionId}: ${reason}`,
      waivedFindingIds: [],
      supersedesId: decisionId,
      caller: input.caller,
      authority: input.authority,
      signature: input.signature,
      operationId: input.operationId,
      fencingEpoch: input.fencingEpoch,
      nowMs: input.nowMs,
    });
  }

  getDecision(decisionId: string): ProjectDecisionRecord | undefined {
    const row = selectDecisionRow(this.db.rawDb, decisionId);
    return row ? rowToDecision(row) : undefined;
  }

  listDecisions(
    filter: {
      readonly projectId?: string;
      readonly scope?: DecisionScope;
      readonly revisionRef?: string;
      readonly activeOnly?: boolean;
    } = {},
  ): ProjectDecisionRecord[] {
    const clauses: string[] = [];
    const params: string[] = [];
    if (filter.projectId !== undefined) {
      clauses.push('project_id = ?');
      params.push(filter.projectId);
    }
    if (filter.scope !== undefined) {
      clauses.push('scope = ?');
      params.push(filter.scope);
    }
    if (filter.revisionRef !== undefined) {
      clauses.push('revision_ref = ?');
      params.push(filter.revisionRef);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(' AND ')}` : '';
    const rows = this.db.rawDb
      .prepare(`SELECT ${DECISION_COLS} FROM decisions ${where} ORDER BY created_at ASC, rowid ASC`)
      .all(...params) as unknown as DecisionRow[];
    const all = rows.map(rowToDecision);
    if (!filter.activeOnly) return all;

    const supersededIds = new Set<string>();
    const supRows = (filter.projectId !== undefined
      ? this.db.rawDb.prepare('SELECT supersedes_id FROM decisions WHERE project_id = ? AND supersedes_id IS NOT NULL').all(filter.projectId)
      : this.db.rawDb.prepare('SELECT supersedes_id FROM decisions WHERE supersedes_id IS NOT NULL').all()
    ) as Array<{ supersedes_id: string }>;
    for (const r of supRows) supersededIds.add(r.supersedes_id);

    return all.filter((d) => !supersededIds.has(d.id));
  }

  findActiveWaiverForFinding(projectId: string, findingId: string): ProjectDecisionRecord | undefined {
    const active = this.listDecisions({ projectId, activeOnly: true });
    // Return newest active decision waiving this finding.
    for (let i = active.length - 1; i >= 0; i -= 1) {
      const candidate = active[i];
      if (candidate && candidate.waivedFindingIds.includes(findingId)) {
        return candidate;
      }
    }
    return undefined;
  }

  countDecisions(): number {
    const row = this.db.rawDb.prepare('SELECT COUNT(*) AS count FROM decisions').get() as { count: number };
    return Number(row.count);
  }

  listRecentDecisions(limit = 25): ProjectDecisionRecord[] {
    const bounded = Math.max(1, Math.min(Math.floor(limit), 100));
    const rows = this.db.rawDb
      .prepare(`SELECT ${DECISION_COLS} FROM decisions ORDER BY created_at DESC, rowid DESC LIMIT ?`)
      .all(bounded) as unknown as DecisionRow[];
    return rows.map(rowToDecision);
  }
}

/**
 * Revision-bound review & typed finding service (`reviews`, `review_findings`) paired with `DecisionLedger`.
 * Enforces:
 * - `blocking_defect` blocks approval until fixed or explicitly waived by `human_owner`
 * - `advisory` and `follow_up_task` findings do not block approval once recorded/waived
 * - A waived `advisory` finding CANNOT reopen the task at the same `revisionRef` unless an explicit
 *   `reopen_condition` fires; a new `revisionRef` or triggered `reopen_condition` re-evaluates cleanly.
 */
export class ReviewService {
  private readonly db: LatticeDb;
  private readonly decisionLedger: DecisionLedger;
  private readonly now: () => Date;
  private markedSqliteOnly = false;

  constructor(db: LatticeDb, decisionLedger: DecisionLedger, options: { readonly now?: () => Date } = {}) {
    this.db = db;
    this.decisionLedger = decisionLedger;
    this.now = options.now ?? (() => new Date());
  }

  private nowMs(override?: number): number {
    return override ?? this.now().getTime();
  }

  createReview(input: CreateReviewInput): ReviewRecord {
    const id = input.id ?? `rev_${randomUUID()}`;
    if (!ReviewIdSchema.safeParse(id).success) {
      throw new DecisionLedgerError('INVALID_INPUT', `Invalid reviewId: ${id}`);
    }
    if (!ProjectIdSchema.safeParse(input.projectId).success) {
      throw new DecisionLedgerError('INVALID_INPUT', `Invalid projectId: ${input.projectId}`);
    }
    if (input.taskId !== undefined && !TaskIdSchema.safeParse(input.taskId).success) {
      throw new DecisionLedgerError('INVALID_INPUT', `Invalid taskId: ${input.taskId}`);
    }
    if (!PersistentAgentIdSchema.safeParse(input.reviewerAgentId).success) {
      throw new DecisionLedgerError('INVALID_INPUT', `Invalid reviewerAgentId: ${input.reviewerAgentId}`);
    }
    const targetRef = input.targetRef.trim();
    if (!targetRef) {
      throw new DecisionLedgerError('INVALID_INPUT', 'Review targetRef must be non-empty');
    }
    if (input.snapshotSha !== undefined && !Sha256HexSchema.safeParse(input.snapshotSha).success) {
      throw new DecisionLedgerError('INVALID_INPUT', `Invalid snapshotSha: ${input.snapshotSha}`);
    }
    const artifactIds = [...new Set(input.artifactIds ?? [])];
    for (const artId of artifactIds) {
      if (!ArtifactIdSchema.safeParse(artId).success) {
        throw new DecisionLedgerError('INVALID_INPUT', `Invalid artifactId: ${artId}`);
      }
    }
    const criteria = (input.acceptanceCriteriaSnapshot ?? []).map((c) => c.trim());
    if (criteria.some((c) => c.length === 0)) {
      throw new DecisionLedgerError('INVALID_INPUT', 'acceptanceCriteriaSnapshot entries must be non-empty');
    }

    const nowIso = toIso(this.nowMs(input.nowMs));

    const created = this.db.transaction((raw) => {
      if (selectReviewRow(raw, id)) {
        throw new DecisionLedgerError('CONFLICT', `Review already exists: ${id}`);
      }
      if (!this.markedSqliteOnly) {
        this.db.markSqliteOnlyFeature('orchestration_v2');
      }
      raw
        .prepare(
          `INSERT INTO reviews(
            id, project_id, task_id, reviewer_agent_id, target_ref, snapshot_sha,
            artifact_ids_json, acceptance_criteria_snapshot_json, verdict, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
        )
        .run(
          id,
          input.projectId,
          input.taskId ?? null,
          input.reviewerAgentId,
          targetRef,
          input.snapshotSha ?? null,
          JSON.stringify(artifactIds),
          JSON.stringify(criteria),
          nowIso,
          nowIso,
        );
      return rowToReview(selectReviewRow(raw, id)!);
    });
    this.markedSqliteOnly = true;
    return created;
  }

  fileFinding(input: FileFindingInput): ReviewFindingRecord {
    const id = input.id ?? `find_${randomUUID()}`;
    if (!ReviewFindingIdSchema.safeParse(id).success) {
      throw new DecisionLedgerError('INVALID_INPUT', `Invalid findingId: ${id}`);
    }
    if (!ReviewFindingSeveritySchema.safeParse(input.severity).success) {
      throw new DecisionLedgerError('INVALID_INPUT', `Invalid finding severity: ${String(input.severity)}`);
    }
    if (!input.criterionRef.trim()) {
      throw new DecisionLedgerError('INVALID_INPUT', 'Finding criterionRef must be non-empty');
    }
    const summary = input.summary.trim();
    if (!summary || summary.length > 1000) {
      throw new DecisionLedgerError('INVALID_INPUT', 'Finding summary must be 1..1000 non-empty characters');
    }
    if (!input.evidence.trim()) {
      throw new DecisionLedgerError('INVALID_INPUT', 'Finding evidence must be non-empty');
    }
    if (input.fileRange !== undefined) {
      const { path: filePath, startLine, endLine } = input.fileRange;
      if (!filePath.trim() || !Number.isInteger(startLine) || startLine < 1 || !Number.isInteger(endLine) || endLine < startLine) {
        throw new DecisionLedgerError('INVALID_INPUT', 'Invalid finding fileRange');
      }
    }
    if (input.spawnedTaskId !== undefined && !TaskIdSchema.safeParse(input.spawnedTaskId).success) {
      throw new DecisionLedgerError('INVALID_INPUT', `Invalid spawnedTaskId: ${input.spawnedTaskId}`);
    }

    const initialStatus: ReviewFindingStatus = input.severity === 'follow_up_task' && input.spawnedTaskId !== undefined
      ? 'spawned_issue'
      : 'open';
    const nowIso = toIso(this.nowMs(input.nowMs));

    return this.db.transaction((raw) => {
      const reviewRow = selectReviewRow(raw, input.reviewId);
      if (!reviewRow) {
        throw new DecisionLedgerError('NOT_FOUND', `Review not found: ${input.reviewId}`);
      }
      if (selectFindingRow(raw, id)) {
        throw new DecisionLedgerError('CONFLICT', `Finding already exists: ${id}`);
      }
      raw
        .prepare(
          `INSERT INTO review_findings(
            id, review_id, severity, criterion_ref, summary, evidence,
            file_range_json, status, spawned_task_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          id,
          input.reviewId,
          input.severity,
          input.criterionRef.trim(),
          summary,
          input.evidence,
          input.fileRange ? JSON.stringify(input.fileRange) : null,
          initialStatus,
          input.spawnedTaskId ?? null,
          nowIso,
          nowIso,
        );

      if (input.autoComputeVerdict !== false) {
        const findingRows = raw
          .prepare(`SELECT ${FINDING_COLS} FROM review_findings WHERE review_id = ? ORDER BY created_at ASC, rowid ASC`)
          .all(input.reviewId) as unknown as ReviewFindingRow[];
        const evalRes = computeVerdictFromFindings(rowToReview(reviewRow), findingRows.map(rowToFinding));
        raw.prepare('UPDATE reviews SET verdict = ?, updated_at = ? WHERE id = ?').run(evalRes.verdict, nowIso, input.reviewId);
      }

      return rowToFinding(selectFindingRow(raw, id)!);
    });
  }

  markFindingFixed(findingId: string, options: { readonly nowMs?: number } = {}): ReviewFindingRecord {
    const nowIso = toIso(this.nowMs(options.nowMs));
    return this.db.transaction((raw) => {
      const row = selectFindingRow(raw, findingId);
      if (!row) {
        throw new DecisionLedgerError('NOT_FOUND', `Finding not found: ${findingId}`);
      }
      if (row.status !== 'open') {
        throw new DecisionLedgerError('INVALID_TRANSITION', `Finding ${findingId} cannot transition ${row.status} -> fixed`);
      }
      raw.prepare("UPDATE review_findings SET status = 'fixed', updated_at = ? WHERE id = ?").run(nowIso, findingId);

      const reviewRow = selectReviewRow(raw, row.review_id)!;
      const findingRows = raw
        .prepare(`SELECT ${FINDING_COLS} FROM review_findings WHERE review_id = ? ORDER BY created_at ASC, rowid ASC`)
        .all(row.review_id) as unknown as ReviewFindingRow[];
      const evalRes = computeVerdictFromFindings(rowToReview(reviewRow), findingRows.map(rowToFinding));
      raw.prepare('UPDATE reviews SET verdict = ?, updated_at = ? WHERE id = ?').run(evalRes.verdict, nowIso, row.review_id);

      return rowToFinding(selectFindingRow(raw, findingId)!);
    });
  }

  markFindingSpawnedTask(
    findingId: string,
    spawnedTaskId?: string,
    options: { readonly nowMs?: number } = {},
  ): ReviewFindingRecord {
    if (spawnedTaskId !== undefined && !TaskIdSchema.safeParse(spawnedTaskId).success) {
      throw new DecisionLedgerError('INVALID_INPUT', `Invalid spawnedTaskId: ${spawnedTaskId}`);
    }
    const nowIso = toIso(this.nowMs(options.nowMs));
    return this.db.transaction((raw) => {
      const row = selectFindingRow(raw, findingId);
      if (!row) {
        throw new DecisionLedgerError('NOT_FOUND', `Finding not found: ${findingId}`);
      }
      if (row.severity === 'blocking_defect') {
        throw new DecisionLedgerError('INVALID_TRANSITION', `Blocking defect ${findingId} cannot be downgraded to spawned_issue without fix or human_owner waiver`);
      }
      if (row.status !== 'open') {
        throw new DecisionLedgerError('INVALID_TRANSITION', `Finding ${findingId} cannot transition ${row.status} -> spawned_issue`);
      }
      raw
        .prepare("UPDATE review_findings SET status = 'spawned_issue', spawned_task_id = COALESCE(?, spawned_task_id), updated_at = ? WHERE id = ?")
        .run(spawnedTaskId ?? null, nowIso, findingId);

      const reviewRow = selectReviewRow(raw, row.review_id)!;
      const findingRows = raw
        .prepare(`SELECT ${FINDING_COLS} FROM review_findings WHERE review_id = ? ORDER BY created_at ASC, rowid ASC`)
        .all(row.review_id) as unknown as ReviewFindingRow[];
      const evalRes = computeVerdictFromFindings(rowToReview(reviewRow), findingRows.map(rowToFinding));
      raw.prepare('UPDATE reviews SET verdict = ?, updated_at = ? WHERE id = ?').run(evalRes.verdict, nowIso, row.review_id);

      return rowToFinding(selectFindingRow(raw, findingId)!);
    });
  }

  /**
   * Waives a review finding through `DecisionLedger`, enforcing revision binding, human_owner
   * governance boundaries (especially for `blocking_defect`), and conservative `decision_publish` outbox.
   */
  waiveFinding(findingId: string, input: WaiveFindingInput): RecordDecisionResult {
    const findingRow = selectFindingRow(this.db.rawDb, findingId);
    if (!findingRow) {
      throw new DecisionLedgerError('NOT_FOUND', `Finding not found: ${findingId}`);
    }
    const reviewRow = selectReviewRow(this.db.rawDb, findingRow.review_id);
    if (!reviewRow) {
      throw new DecisionLedgerError('NOT_FOUND', `Review not found: ${findingRow.review_id}`);
    }
    const scope: DecisionScope = input.scope ?? (reviewRow.task_id ? 'task' : 'artifact');
    const targetIds = input.targetIds && input.targetIds.length > 0
      ? input.targetIds
      : [reviewRow.task_id ?? reviewRow.id];

    return this.decisionLedger.recordDecision({
      projectId: input.projectId ?? reviewRow.project_id,
      scope,
      targetIds,
      revisionRef: input.revisionRef ?? reviewRow.target_ref,
      decisionText: input.decisionText,
      acceptedRisks: input.acceptedRisks,
      waivedFindingIds: [findingId],
      reopenConditions: input.reopenConditions,
      caller: input.caller,
      authority: input.authority,
      signature: input.signature,
      operationId: input.operationId,
      fencingEpoch: input.fencingEpoch,
      nowMs: input.nowMs,
    });
  }

  computeVerdict(reviewId: string, options: { readonly persist?: boolean; readonly nowMs?: number } = {}): ReviewVerdictEvaluation {
    const persist = options.persist ?? true;
    const nowIso = toIso(this.nowMs(options.nowMs));

    const evaluate = (raw: DatabaseSync): ReviewVerdictEvaluation => {
      const reviewRow = selectReviewRow(raw, reviewId);
      if (!reviewRow) {
        throw new DecisionLedgerError('NOT_FOUND', `Review not found: ${reviewId}`);
      }
      const findingRows = raw
        .prepare(`SELECT ${FINDING_COLS} FROM review_findings WHERE review_id = ? ORDER BY created_at ASC, rowid ASC`)
        .all(reviewId) as unknown as ReviewFindingRow[];
      const evalRes = computeVerdictFromFindings(rowToReview(reviewRow), findingRows.map(rowToFinding));
      if (persist) {
        raw.prepare('UPDATE reviews SET verdict = ?, updated_at = ? WHERE id = ?').run(evalRes.verdict, nowIso, reviewId);
      }
      return evalRes;
    };

    return persist ? this.db.transaction((raw) => evaluate(raw)) : evaluate(this.db.rawDb);
  }

  finalizeVerdict(
    reviewId: string,
    verdict: Exclude<ReviewVerdict, 'pending'>,
    options: { readonly nowMs?: number } = {},
  ): ReviewRecord {
    const nowIso = toIso(this.nowMs(options.nowMs));
    return this.db.transaction((raw) => {
      const reviewRow = selectReviewRow(raw, reviewId);
      if (!reviewRow) {
        throw new DecisionLedgerError('NOT_FOUND', `Review not found: ${reviewId}`);
      }
      const findingRows = raw
        .prepare(`SELECT ${FINDING_COLS} FROM review_findings WHERE review_id = ? ORDER BY created_at ASC, rowid ASC`)
        .all(reviewId) as unknown as ReviewFindingRow[];
      const evaluation = computeVerdictFromFindings(rowToReview(reviewRow), findingRows.map(rowToFinding));
      if (verdict === 'approved' && !evaluation.canApprove) {
        throw new DecisionLedgerError(
          'BLOCKING_DEFECT_OPEN',
          `Cannot approve review ${reviewId} while blocking_defect findings remain open: ${evaluation.openBlockingDefectIds.join(', ')}`,
        );
      }
      raw.prepare('UPDATE reviews SET verdict = ?, updated_at = ? WHERE id = ?').run(verdict, nowIso, reviewId);
      return rowToReview(selectReviewRow(raw, reviewId)!);
    });
  }

  /**
   * Evaluates whether a finding is permitted to reopen work at `revisionRef`.
   * Enforces revision-bound waiver semantics: a waived finding (especially a waived `advisory`)
   * CANNOT reopen the task at the same `revisionRef` unless an explicit `reopen_condition` fires.
   * A new `revisionRef` or a matched `reopen_condition` re-evaluates cleanly.
   */
  evaluateReopenAttempt(request: ReopenEvaluationRequest): ReopenEvaluationResult {
    const revisionRef = request.revisionRef.trim();
    if (!revisionRef) {
      throw new DecisionLedgerError('INVALID_INPUT', 'revisionRef must be non-empty');
    }
    const findingRow = selectFindingRow(this.db.rawDb, request.findingId);
    if (!findingRow) {
      throw new DecisionLedgerError('NOT_FOUND', `Finding not found: ${request.findingId}`);
    }
    const finding = rowToFinding(findingRow);
    const activeWaiver = this.decisionLedger.findActiveWaiverForFinding(request.projectId, request.findingId);

    if (finding.status === 'waived' && activeWaiver) {
      if (
        request.taskId !== undefined
        && activeWaiver.scope === 'task'
        && !activeWaiver.targetIds.includes(request.taskId)
      ) {
        return {
          allowed: true,
          reason: 'finding_not_waived',
          finding,
          requiresReevaluation: true,
        };
      }
      if (activeWaiver.revisionRef !== revisionRef) {
        return {
          allowed: true,
          reason: 'new_revision_ref',
          finding,
          requiresReevaluation: true,
          waivedDecisionId: activeWaiver.id,
          waiverRevisionRef: activeWaiver.revisionRef,
          activeReopenConditions: activeWaiver.reopenConditions,
        };
      }

      const normalizedTriggers = new Set((request.triggeredConditions ?? []).map(normalizeCondition).filter(Boolean));
      const matchedConditions = activeWaiver.reopenConditions.filter((cond) => normalizedTriggers.has(normalizeCondition(cond)));

      if (matchedConditions.length > 0) {
        return {
          allowed: true,
          reason: 'reopen_condition_triggered',
          finding,
          requiresReevaluation: true,
          waivedDecisionId: activeWaiver.id,
          waiverRevisionRef: activeWaiver.revisionRef,
          matchedConditions,
          activeReopenConditions: activeWaiver.reopenConditions,
        };
      }

      return {
        allowed: false,
        reason: 'waived_at_same_revision',
        finding,
        requiresReevaluation: false,
        waivedDecisionId: activeWaiver.id,
        waiverRevisionRef: activeWaiver.revisionRef,
        activeReopenConditions: activeWaiver.reopenConditions,
      };
    }

    if (finding.severity === 'blocking_defect' && finding.status === 'open') {
      return {
        allowed: true,
        reason: 'open_blocking_defect',
        finding,
        requiresReevaluation: true,
      };
    }

    if (finding.severity === 'follow_up_task' && finding.status === 'spawned_issue') {
      return {
        allowed: false,
        reason: 'follow_up_task_spawned',
        finding,
        requiresReevaluation: false,
      };
    }

    return {
      allowed: true,
      reason: 'finding_not_waived',
      finding,
      requiresReevaluation: true,
    };
  }

  /**
   * Attempts to reopen a task based on a finding, enforcing revision-bound waiver protection.
   * Throws `WAIVER_BLOCKS_REOPEN` if a waived finding attempts to reopen at the same `revisionRef`
   * without a matching `reopen_condition`.
   */
  reopenTaskFromFinding(
    runTaskStore: RunTaskStore,
    params: ReopenEvaluationRequest & { readonly taskId: string; readonly nowMs?: number },
  ): { readonly evaluation: ReopenEvaluationResult; readonly task: TaskRecord } {
    const evaluation = this.evaluateReopenAttempt(params);
    if (!evaluation.allowed) {
      throw new DecisionLedgerError(
        'WAIVER_BLOCKS_REOPEN',
        `Finding ${params.findingId} cannot reopen task ${params.taskId} at revision ${params.revisionRef} (reason=${evaluation.reason})`,
      );
    }
    const reason = evaluation.matchedConditions && evaluation.matchedConditions.length > 0
      ? `Reopen condition triggered (${evaluation.matchedConditions.join('; ')}) for finding ${params.findingId}`
      : `Reopened for finding ${params.findingId} (${evaluation.reason}) at revision ${params.revisionRef}`;
    const task = runTaskStore.reopenTask(params.taskId, reason, { nowMs: params.nowMs });
    return { evaluation, task };
  }

  getReview(reviewId: string): ReviewRecord | undefined {
    const row = selectReviewRow(this.db.rawDb, reviewId);
    return row ? rowToReview(row) : undefined;
  }

  getFinding(findingId: string): ReviewFindingRecord | undefined {
    const row = selectFindingRow(this.db.rawDb, findingId);
    return row ? rowToFinding(row) : undefined;
  }

  listFindings(reviewId: string, filter: { readonly severity?: ReviewFindingSeverity; readonly status?: ReviewFindingStatus } = {}): ReviewFindingRecord[] {
    const clauses = ['review_id = ?'];
    const params: string[] = [reviewId];
    if (filter.severity !== undefined) {
      clauses.push('severity = ?');
      params.push(filter.severity);
    }
    if (filter.status !== undefined) {
      clauses.push('status = ?');
      params.push(filter.status);
    }
    const rows = this.db.rawDb
      .prepare(`SELECT ${FINDING_COLS} FROM review_findings WHERE ${clauses.join(' AND ')} ORDER BY created_at ASC, rowid ASC`)
      .all(...params) as unknown as ReviewFindingRow[];
    return rows.map(rowToFinding);
  }

  countOpenBlockingFindings(): number {
    const row = this.db.rawDb
      .prepare("SELECT COUNT(*) AS count FROM review_findings WHERE severity = 'blocking_defect' AND status = 'open'")
      .get() as { count: number };
    return Number(row.count);
  }
}
