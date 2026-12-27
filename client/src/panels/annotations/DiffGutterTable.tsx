import { Fragment } from 'react';
import type {
  ComposerTarget,
  CreateDiffAnnotationInput,
  DiffAnnotationRecord,
  DiffAnnotationSide,
  LinkedFindingInfo,
  LinkedWaiverInfo,
  ReanchorDiffAnnotationInput,
} from './types';
import {
  annotationsAnchoredAtLine,
  annotationsCoveringLine,
  badgeLabelForAnnotations,
  badgeToneForAnnotations,
  extractAnchorContent,
  matchesLiveAnchorTarget,
  type DualDiffLine,
  type LiveAnchorTarget,
} from './diff-lines';
import { AnnotationCard } from './AnnotationCard';
import { AnnotationComposer } from './AnnotationComposer';

export interface DiffGutterTableProps {
  filePath: string;
  lines: readonly DualDiffLine[];
  allFileLines?: readonly DualDiffLine[];
  annotations: readonly DiffAnnotationRecord[];
  /** Optional strict revision/snapshot identity filter; when set, only matching annotations render as live gutter markers. */
  anchorTarget?: LiveAnchorTarget;
  findingsById: ReadonlyMap<string, LinkedFindingInfo>;
  waiversByFindingId: ReadonlyMap<string, LinkedWaiverInfo>;
  suggestedLinesById?: ReadonlyMap<string, { startLine: number; endLine: number }>;
  selectedId?: string | null;
  /** IDs of annotations expanded inline (used in narrow fallback or when rail is collapsed). */
  expandedInlineIds: ReadonlySet<string>;
  /** When true, clicking a gutter badge toggles inline cards right below the line. */
  inlineFallbackActive: boolean;
  canAnnotate: boolean;
  projectId?: string;
  repositoryKey?: string;
  revisionRef?: string;
  snapshotSha?: string;
  worktreeId?: string;
  staged?: boolean;
  composerTarget?: ComposerTarget | null;
  busy?: boolean;
  error?: string | null;
  onAddLine: (side: DiffAnnotationSide, lineNumber: number, lineAnchorContent?: string) => void;
  onClickBadge: (annotationsAtLine: readonly DiffAnnotationRecord[]) => void;
  onCancelComposer: () => void;
  onCreateAnnotation: (input: CreateDiffAnnotationInput) => Promise<void> | void;
  onFocusLine?: (annotation: DiffAnnotationRecord) => void;
  onResolve?: (annotation: DiffAnnotationRecord) => void;
  onReopen?: (annotation: DiffAnnotationRecord) => void;
  onReanchor?: (annotation: DiffAnnotationRecord, input: ReanchorDiffAnnotationInput) => Promise<void> | void;
  onOpenFileToIssue?: (annotation: DiffAnnotationRecord) => void;
  onOpenWaiver?: (annotation: DiffAnnotationRecord, finding: LinkedFindingInfo) => void;
  onRevokeWaiver?: (waiver: LinkedWaiverInfo) => void;
}

/**
 * Dual-column (base, after) diff table with clickable '+' line composer triggers,
 * exact clickable gutter annotation badges, and Layout C responsive inline thread fallback.
 */
export function DiffGutterTable({
  filePath,
  lines,
  allFileLines,
  annotations,
  anchorTarget,
  findingsById,
  waiversByFindingId,
  suggestedLinesById,
  selectedId,
  expandedInlineIds,
  inlineFallbackActive,
  canAnnotate,
  projectId,
  repositoryKey,
  revisionRef,
  snapshotSha,
  worktreeId,
  staged = false,
  composerTarget,
  busy = false,
  error,
  onAddLine,
  onClickBadge,
  onCancelComposer,
  onCreateAnnotation,
  onFocusLine,
  onResolve,
  onReopen,
  onReanchor,
  onOpenFileToIssue,
  onOpenWaiver,
  onRevokeWaiver,
}: DiffGutterTableProps) {
  const contentPool = allFileLines ?? lines;
  const liveAnnotations = anchorTarget
    ? annotations.filter((ann) => matchesLiveAnchorTarget(ann, { ...anchorTarget, filePath }))
    : annotations;

  return (
    <div className="ann-diff-table" role="region" aria-label={`Diff lines for ${filePath}`}>
      {lines.map((row, idx) => {
        if (row.kind === 'more') {
          return (
            <div key={`m-${idx}`} className="ann-diff-row k-more">
              <span>⋯ {row.text}</span>
            </div>
          );
        }

        const side = row.side;
        const anchorLine = row.anchorLine;
        const covering = side && anchorLine !== null ? annotationsCoveringLine(liveAnnotations, side, anchorLine) : [];
        const anchored = side && anchorLine !== null ? annotationsAnchoredAtLine(liveAnnotations, side, anchorLine, 'end') : [];

        // Also check base-side annotations on context lines (where baseLine !== null and side defaults to 'after').
        const baseCovering = row.kind === 'ctx' && row.baseLine !== null ? annotationsCoveringLine(liveAnnotations, 'base', row.baseLine) : [];
        const baseAnchored = row.kind === 'ctx' && row.baseLine !== null ? annotationsAnchoredAtLine(liveAnnotations, 'base', row.baseLine, 'end') : [];

        const allCovering = baseCovering.length ? [...covering, ...baseCovering] : covering;
        const allAnchored = baseAnchored.length ? [...anchored, ...baseAnchored] : anchored;

        const rowTone = allCovering.length ? badgeToneForAnnotations(allCovering, findingsById, waiversByFindingId) : null;
        const badgeTone = allAnchored.length ? badgeToneForAnnotations(allAnchored, findingsById, waiversByFindingId) : null;
        const isSelected = allCovering.some((a) => a.id === selectedId);

        const rowClasses = [
          'ann-diff-row',
          `k-${row.kind}`,
          rowTone === 'blocking'
            ? 'has-blocking'
            : rowTone === 'outdated'
              ? 'has-outdated'
              : rowTone === 'resolved'
                ? 'has-resolved'
                : rowTone
                  ? 'has-ann'
                  : '',
          isSelected ? 'is-selected' : '',
        ]
          .filter(Boolean)
          .join(' ');

        const inlineCards = inlineFallbackActive
          ? allAnchored.filter((a) => expandedInlineIds.has(a.id))
          : [];

        const showComposerHere = Boolean(
          composerTarget &&
            composerTarget.source === 'diff' &&
            composerTarget.filePath === filePath &&
            side &&
            anchorLine !== null &&
            composerTarget.side === side &&
            composerTarget.startLine === anchorLine &&
            projectId &&
            repositoryKey &&
            revisionRef,
        );

        const sign = row.kind === 'add' ? '+' : row.kind === 'del' ? '−' : ' ';

        return (
          <Fragment key={`${row.kind}-${row.baseLine ?? 'n'}-${row.afterLine ?? 'n'}-${idx}`}>
            <div
              className={rowClasses}
              data-diff-line={anchorLine ?? undefined}
              data-diff-side={side ?? undefined}
              data-base-line={row.baseLine ?? undefined}
              data-after-line={row.afterLine ?? undefined}
            >
              {canAnnotate && side && anchorLine !== null ? (
                <button
                  type="button"
                  className="ann-plus-btn"
                  aria-label={`Add annotation at ${side} line ${anchorLine}`}
                  title={`Add annotation at ${side} L${anchorLine}`}
                  onClick={() =>
                    onAddLine(
                      side,
                      anchorLine,
                      extractAnchorContent(contentPool, side, anchorLine, anchorLine) ?? row.text,
                    )
                  }
                >
                  +
                </button>
              ) : (
                <span aria-hidden />
              )}

              <span className="ann-ln base" aria-label={row.baseLine !== null ? `Base line ${row.baseLine}` : undefined}>
                {row.baseLine ?? ''}
              </span>
              <span className="ann-ln after" aria-label={row.afterLine !== null ? `After line ${row.afterLine}` : undefined}>
                {row.afterLine ?? ''}
              </span>
              <span className="ann-sign" aria-hidden>
                {sign}
              </span>
              <span className="ann-code">{row.text}</span>

              {allAnchored.length && badgeTone ? (
                <button
                  type="button"
                  className={`ann-gutter-badge t-${badgeTone}`}
                  onClick={() => onClickBadge(allAnchored)}
                  aria-label={`${badgeLabelForAnnotations(allAnchored, badgeTone)} on ${side ?? 'line'} ${anchorLine ?? ''}`}
                  title="Inspect annotation thread"
                >
                  {badgeLabelForAnnotations(allAnchored, badgeTone)}
                </button>
              ) : (
                <span aria-hidden />
              )}
            </div>

            {inlineCards.length || showComposerHere ? (
              <div className="ann-inline-slot">
                {inlineCards.map((ann) => {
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
                      suggestedRange={suggestedLinesById?.get(ann.id)}
                      currentRevisionRef={revisionRef}
                      currentSnapshotSha={snapshotSha}
                      currentWorktreeId={worktreeId}
                      currentStaged={staged}
                      resolveReanchorContent={(s, en) => extractAnchorContent(contentPool, ann.side, s, en)}
                      onFocusLine={onFocusLine}
                      onResolve={onResolve}
                      onReopen={onReopen}
                      onReanchor={onReanchor}
                      onOpenFileToIssue={onOpenFileToIssue}
                      onOpenWaiver={onOpenWaiver}
                      onRevokeWaiver={onRevokeWaiver}
                    />
                  );
                })}
                {showComposerHere && composerTarget && projectId && repositoryKey && revisionRef ? (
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
                    resolveAnchorContent={(s, st, en) => extractAnchorContent(contentPool, s, st, en)}
                    onSubmit={onCreateAnnotation}
                    onCancel={onCancelComposer}
                  />
                ) : null}
              </div>
            ) : null}
          </Fragment>
        );
      })}
    </div>
  );
}
