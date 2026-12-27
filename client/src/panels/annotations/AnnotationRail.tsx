import { useEffect, useMemo, useRef, useState } from 'react';
import { Plus, X } from 'lucide-react';
import type {
  ComposerTarget,
  CreateDiffAnnotationInput,
  DiffAnnotationRecord,
  DiffAnnotationSide,
  LinkedFindingInfo,
  LinkedWaiverInfo,
  ReanchorDiffAnnotationInput,
} from './types';
import { AnnotationCard } from './AnnotationCard';
import { AnnotationComposer } from './AnnotationComposer';

export type RailFilter = 'all' | 'open' | 'outdated_moved' | 'resolved';

function matchesRailFilter(a: DiffAnnotationRecord, filter: RailFilter): boolean {
  if (filter === 'all') return true;
  if (filter === 'open') return a.status === 'open';
  if (filter === 'outdated_moved') return a.status === 'outdated_moved';
  return a.status === 'resolved' || a.status === 'routed_issue' || a.status === 'routed_agent';
}

export interface AnnotationRailProps {
  title?: string;
  annotations: readonly DiffAnnotationRecord[];
  /** Non-matching / historical / outdated annotations kept accessible without false live gutter anchors. */
  otherAnnotations?: readonly DiffAnnotationRecord[];
  findingsById: ReadonlyMap<string, LinkedFindingInfo>;
  waiversByFindingId: ReadonlyMap<string, LinkedWaiverInfo>;
  suggestedLinesById?: ReadonlyMap<string, { startLine: number; endLine: number }>;
  selectedId?: string | null;
  busy?: boolean;
  loading?: boolean;
  unavailableReason?: string | null;
  /** Shown when exact revision/snapshot identity is unavailable so new annotations are safely disabled. */
  identityUnavailableReason?: string | null;
  /** Shown when first-use provenance activation was cancelled so the owner sees the clear held state. */
  provenanceHeldNotice?: string | null;
  onDismissProvenanceHeld?: () => void;
  error?: string | null;
  /** Context for rail-hosted composer and re-anchoring. */
  projectId?: string;
  repositoryKey?: string;
  revisionRef?: string;
  snapshotSha?: string;
  worktreeId?: string;
  staged?: boolean;
  composerTarget?: ComposerTarget | null;
  resolveAnchorContent?: (side: DiffAnnotationSide, startLine: number, endLine: number) => string | undefined;
  onStartNew?: () => void;
  onCancelComposer?: () => void;
  onCreateAnnotation?: (input: CreateDiffAnnotationInput) => Promise<void> | void;
  onFocusLine?: (annotation: DiffAnnotationRecord) => void;
  onResolve?: (annotation: DiffAnnotationRecord) => void;
  onReopen?: (annotation: DiffAnnotationRecord) => void;
  onReanchor?: (annotation: DiffAnnotationRecord, input: ReanchorDiffAnnotationInput) => Promise<void> | void;
  onOpenFileToIssue?: (annotation: DiffAnnotationRecord) => void;
  onOpenWaiver?: (annotation: DiffAnnotationRecord, finding: LinkedFindingInfo) => void;
  onRevokeWaiver?: (waiver: LinkedWaiverInfo) => void;
  onCollapse?: () => void;
}

const FILTERS: Array<{ id: RailFilter; label: string }> = [
  { id: 'all', label: 'All' },
  { id: 'open', label: 'Open' },
  { id: 'outdated_moved', label: 'Outdated' },
  { id: 'resolved', label: 'Resolved' },
];

/**
 * Synchronized collapsible right rail for Approved Layout C.
 * Filters annotations by lifecycle status, auto-scrolls to the selected thread, and hosts
 * composer/re-anchor actions without leaving the diff or editor.
 */
export function AnnotationRail({
  title = 'Review annotations',
  annotations,
  otherAnnotations = [],
  findingsById,
  waiversByFindingId,
  suggestedLinesById,
  selectedId,
  busy = false,
  loading = false,
  unavailableReason,
  identityUnavailableReason,
  provenanceHeldNotice,
  onDismissProvenanceHeld,
  error,
  projectId,
  repositoryKey,
  revisionRef,
  snapshotSha,
  worktreeId,
  staged = false,
  composerTarget,
  resolveAnchorContent,
  onStartNew,
  onCancelComposer,
  onCreateAnnotation,
  onFocusLine,
  onResolve,
  onReopen,
  onReanchor,
  onOpenFileToIssue,
  onOpenWaiver,
  onRevokeWaiver,
  onCollapse,
}: AnnotationRailProps) {
  const [filter, setFilter] = useState<RailFilter>('all');
  const listRef = useRef<HTMLDivElement>(null);

  const filteredLive = useMemo(() => annotations.filter((a) => matchesRailFilter(a, filter)), [annotations, filter]);
  const filteredOther = useMemo(() => otherAnnotations.filter((a) => matchesRailFilter(a, filter)), [otherAnnotations, filter]);
  const totalShown = filteredLive.length + filteredOther.length;

  useEffect(() => {
    if (!selectedId || !listRef.current) return;
    const el = listRef.current.querySelector(`[data-ann-card="${CSS.escape ? CSS.escape(selectedId) : selectedId}"]`);
    if (el && typeof (el as HTMLElement).scrollIntoView === 'function') {
      (el as HTMLElement).scrollIntoView({ block: 'nearest' });
    }
  }, [selectedId]);

  const showRailComposer = Boolean(
    composerTarget && composerTarget.source === 'rail' && projectId && repositoryKey && revisionRef && onCreateAnnotation && onCancelComposer,
  );

  const renderCard = (ann: DiffAnnotationRecord, isOther: boolean) => {
    const finding = ann.findingId ? findingsById.get(ann.findingId) : undefined;
    const waiver = ann.findingId ? waiversByFindingId.get(ann.findingId) : undefined;
    return (
      <AnnotationCard
        key={ann.id}
        annotation={ann}
        finding={finding}
        waiver={waiver}
        selected={ann.id === selectedId}
        busy={busy}
        isOtherRevision={isOther}
        suggestedRange={suggestedLinesById?.get(ann.id)}
        currentRevisionRef={revisionRef}
        currentSnapshotSha={snapshotSha}
        currentWorktreeId={worktreeId}
        currentStaged={staged}
        resolveReanchorContent={
          resolveAnchorContent ? (s, en) => resolveAnchorContent(ann.side, s, en) : undefined
        }
        onFocusLine={onFocusLine}
        onResolve={onResolve}
        onReopen={onReopen}
        onReanchor={onReanchor}
        onOpenFileToIssue={onOpenFileToIssue}
        onOpenWaiver={onOpenWaiver}
        onRevokeWaiver={onRevokeWaiver}
      />
    );
  };

  return (
    <aside className="ann-rail" aria-label={title}>
      <div className="ann-rail-head">
        <h4>
          {title}
          <span className="ann-pill">{totalShown}</span>
        </h4>
        <div className="ann-rail-head-actions">
          {onStartNew && !unavailableReason ? (
            <button
              type="button"
              className="btn ghost sm"
              disabled={busy || Boolean(identityUnavailableReason)}
              onClick={onStartNew}
              title={identityUnavailableReason ?? 'Add a new annotation'}
            >
              <Plus size={12} aria-hidden /> New
            </button>
          ) : null}
          {onCollapse ? (
            <button type="button" className="btn ghost sm" onClick={onCollapse} aria-label="Collapse annotations rail" title="Collapse rail">
              <X size={12} aria-hidden />
            </button>
          ) : null}
        </div>
      </div>

      <div className="ann-rail-filters" role="group" aria-label="Filter annotations">
        {FILTERS.map((f) => (
          <button
            key={f.id}
            type="button"
            className="ann-filter-btn"
            aria-pressed={filter === f.id}
            onClick={() => setFilter(f.id)}
          >
            {f.label}
          </button>
        ))}
      </div>

      <div className="ann-rail-list" ref={listRef}>
        {error ? (
          <div className="ann-error-banner" role="alert">
            {error}
          </div>
        ) : null}

        {provenanceHeldNotice ? (
          <div className="ann-held-banner" role="status">
            <span>{provenanceHeldNotice}</span>
            {onDismissProvenanceHeld ? (
              <button type="button" className="btn ghost sm" onClick={onDismissProvenanceHeld}>
                Dismiss
              </button>
            ) : null}
          </div>
        ) : null}

        {identityUnavailableReason ? (
          <p className="ann-identity-hint" role="note">
            {identityUnavailableReason}
          </p>
        ) : null}

        {unavailableReason ? <p className="ann-empty">{unavailableReason}</p> : null}

        {showRailComposer && composerTarget && projectId && repositoryKey && revisionRef && onCreateAnnotation && onCancelComposer ? (
          <AnnotationComposer
            projectId={projectId}
            repositoryKey={repositoryKey}
            revisionRef={revisionRef}
            snapshotSha={snapshotSha}
            worktreeId={worktreeId}
            staged={staged}
            target={composerTarget}
            busy={busy}
            error={error}
            resolveAnchorContent={resolveAnchorContent}
            onSubmit={onCreateAnnotation}
            onCancel={onCancelComposer}
          />
        ) : null}

        {loading && !annotations.length && !otherAnnotations.length ? <p className="ann-empty">Loading annotations…</p> : null}

        {!loading && !unavailableReason && !totalShown ? (
          <p className="ann-empty">
            {annotations.length || otherAnnotations.length
              ? 'No annotations match this filter.'
              : 'No annotations on this version yet. Click + on any line to add one.'}
          </p>
        ) : null}

        {filteredLive.map((ann) => renderCard(ann, false))}

        {filteredOther.length > 0 ? (
          <section className="ann-other-section" aria-label="Other revisions and outdated annotations">
            <div className="ann-other-head">
              <span>Other revisions / Outdated</span>
              <span className="ann-pill t-warn">{filteredOther.length}</span>
            </div>
            <p className="ann-other-note">
              Saved against an earlier revision or another snapshot — not shown as live gutter markers on this code.
            </p>
            {filteredOther.map((ann) => renderCard(ann, true))}
          </section>
        ) : null}
      </div>
    </aside>
  );
}
