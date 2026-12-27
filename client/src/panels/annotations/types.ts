/**
 * Stage 5 (WP-5) revision-bound diff annotation & review governance client contracts.
 * Mirrors docs/native-architecture/wp5/STAGE5-BACKEND-AUDIT-AND-CONTRACTS.md Sections 3.2 & 3.3.
 */

export type DiffAnnotationSide = 'base' | 'after';

export type DiffAnnotationStatus = 'open' | 'resolved' | 'outdated_moved' | 'routed_agent' | 'routed_issue';

export type DiffAnnotationAuthorKind = 'human' | 'agent' | 'system';

export type ReviewFindingSeverity = 'blocking_defect' | 'advisory' | 'follow_up_task';

export type ReviewFindingStatus = 'open' | 'fixed' | 'waived' | 'spawned_issue';

export type ReviewVerdict = 'approved' | 'changes_requested' | 'blocked';

export interface DiffAnnotationProvenance {
  originRevisionRef: string;
  originStartLine: number;
  originEndLine: number;
  reanchoredFromRef: string;
  reanchoredAt: string;
}

export interface DiffAnnotationRecord {
  id: string;
  reviewId?: string;
  findingId?: string;
  projectId: string;
  repositoryKey: string;
  revisionRef: string;
  snapshotSha?: string;
  worktreeId?: string;
  filePath: string;
  side: DiffAnnotationSide;
  startLine: number;
  endLine: number;
  lineAnchorSha?: string;
  provenance?: DiffAnnotationProvenance;
  body: string;
  authorKind: DiffAnnotationAuthorKind;
  authorId: string;
  status: DiffAnnotationStatus;
  routedTarget?: string;
  createdAt: string;
  updatedAt: string;
}

export interface ListDiffAnnotationsFilters {
  projectId?: string;
  repositoryKey?: string;
  revisionRef?: string;
  filePath?: string;
  reviewId?: string;
  findingId?: string;
  side?: DiffAnnotationSide;
  status?: DiffAnnotationStatus | readonly DiffAnnotationStatus[];
  limit?: number;
}

export interface ListDiffAnnotationsResponse {
  annotations: DiffAnnotationRecord[];
  total: number;
  provenanceActive?: boolean;
}

export interface CreateDiffAnnotationInput {
  projectId: string;
  repositoryKey: string;
  revisionRef: string;
  filePath: string;
  side: DiffAnnotationSide;
  startLine: number;
  endLine: number;
  body: string;
  snapshotSha?: string;
  worktreeId?: string;
  staged?: boolean;
  lineAnchorSha?: string;
  lineAnchorContent?: string | readonly string[];
  reviewId?: string;
  findingId?: string;
}

export interface DiffAnnotationMutationResponse {
  annotation: DiffAnnotationRecord;
}

export interface ReanchorDiffAnnotationInput {
  revisionRef: string;
  startLine: number;
  endLine: number;
  snapshotSha?: string;
  worktreeId?: string;
  staged?: boolean;
  lineAnchorSha?: string;
  lineAnchorContent?: string | readonly string[];
}

export interface ReconcileDiffAnnotationsInput {
  projectId: string;
  repositoryKey: string;
  previousRevisionRef: string;
  nextRevisionRef: string;
  filePath: string;
  side?: DiffAnnotationSide | 'all';
  unifiedDiff?: string;
  previousContent?: string;
  newContent?: string;
  fileDeleted?: boolean;
  worktreeId?: string;
  previousSnapshotSha?: string | null;
  nextSnapshotSha?: string;
  reanchor?: boolean;
}

export type RevisionShiftOutcome =
  | 'unchanged'
  | 'lines_shifted'
  | 'range_modified'
  | 'anchor_changed'
  | 'out_of_bounds'
  | 'file_deleted';

export interface RevisionShiftItem {
  annotationId: string;
  previousStatus: DiffAnnotationStatus;
  nextStatus: DiffAnnotationStatus;
  outcome: RevisionShiftOutcome;
  originalStartLine: number;
  originalEndLine: number;
  suggestedStartLine?: number;
  suggestedEndLine?: number;
  reanchored?: boolean;
}

export interface RevisionShiftReconcileResult {
  projectId: string;
  repositoryKey: string;
  previousRevisionRef: string;
  nextRevisionRef: string;
  filePath: string;
  evaluatedCount: number;
  unchangedCount: number;
  outdatedMovedCount: number;
  reanchoredCount?: number;
  provenanceActivationRequired?: boolean;
  items: RevisionShiftItem[];
}

export interface ReconcileDiffAnnotationsResponse {
  result: RevisionShiftReconcileResult;
}

export interface RouteAnnotationToIssueInput {
  title?: string;
  revisionRef?: string;
  severity?: 'advisory' | 'follow_up_task';
}

export interface RouteAnnotationToIssueResponse {
  routeResult: {
    routed: boolean;
    targetKind: 'agent_mailbox' | 'backlog_issue';
    targetRef: string;
    standIn?: boolean;
  };
  finding: Record<string, unknown>;
  annotation: DiffAnnotationRecord;
}

export interface FinalizeReviewVerdictResponse {
  review: Record<string, unknown>;
}

export interface UpdateFindingStatusInput {
  status: 'fixed' | 'spawned_issue';
  spawnedTaskId?: string;
}

export interface UpdateFindingStatusResponse {
  finding: Record<string, unknown>;
}

export interface RecordSwarmDecisionInput {
  projectId: string;
  scope: 'project' | 'workstream' | 'task' | 'artifact';
  targetIds: string[];
  revisionRef: string;
  decisionText: string;
  acceptedRisks?: string[];
  waivedFindingIds?: string[];
  reopenConditions?: string[];
}

export interface RecordSwarmDecisionResponse {
  decision: Record<string, unknown>;
  updatedFindingIds?: string[];
}

/** Optional review finding context hydrated read-only from swarm state. */
export interface LinkedFindingInfo {
  id: string;
  reviewId: string;
  severity: ReviewFindingSeverity;
  criterionRef: string;
  summary: string;
  evidence: string;
  status: ReviewFindingStatus;
  spawnedTaskId?: string;
}

/** Optional recorded human-owner waiver hydrated read-only from swarm decisions. */
export interface LinkedWaiverInfo {
  decisionId: string;
  decisionText: string;
  revisionRef: string;
  authority: string;
  createdAt: string;
}

/** Revision & snapshot metadata exposed on diff payloads (BB-7 canonical identity). */
export interface DiffRevisionMetadata {
  baseRef?: string;
  headRef?: string;
  repositoryKey?: string;
  afterBlobSha?: string | null;
  afterSnapshotSha?: string;
  worktreeId?: string;
}

/** Anchor target when opening the inline or rail composer. */
export interface ComposerTarget {
  filePath: string;
  side: DiffAnnotationSide;
  startLine: number;
  endLine: number;
  source: 'diff' | 'rail' | 'editor';
  lineAnchorContent?: string;
}
