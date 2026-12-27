import { useState } from 'react';
import { Check, CircleAlert, FilePlus2, GitCommitHorizontal, RotateCcw, ShieldAlert, SlidersHorizontal } from 'lucide-react';
import { AgentMark, identStyle } from '../../teams/identity';
import type {
  DiffAnnotationRecord,
  LinkedFindingInfo,
  LinkedWaiverInfo,
  ReanchorDiffAnnotationInput,
} from './types';
import { formatLineRange, isExactImmutableRevisionRef, isSymbolicOrMissingRef, isUnwaivedBlocking, shortRef } from './diff-lines';

export interface AnnotationCardProps {
  annotation: DiffAnnotationRecord;
  finding?: LinkedFindingInfo;
  waiver?: LinkedWaiverInfo;
  selected?: boolean;
  busy?: boolean;
  /** True when rendered in the "Other revisions / Outdated" section (not matching the live revision/snapshot). */
  isOtherRevision?: boolean;
  /** Suggested target line range from revision-shift reconciliation (used for one-click re-anchor). */
  suggestedRange?: { startLine: number; endLine: number };
  /** Current exact revisionRef of the open diff/editor, used for one-click and manual re-anchoring. */
  currentRevisionRef?: string;
  /** Current after-side file snapshot SHA when re-anchoring an after-side annotation. */
  currentSnapshotSha?: string;
  /** Current canonical worktree identifier when re-anchoring an after-side worktree annotation. */
  currentWorktreeId?: string;
  /** True when re-anchoring an after-side annotation against the staged git index (`staged=1`). */
  currentStaged?: boolean;
  /** Optional helper to capture lineAnchorContent when re-anchoring to target lines. */
  resolveReanchorContent?: (startLine: number, endLine: number) => string | undefined;
  onFocusLine?: (annotation: DiffAnnotationRecord) => void;
  onResolve?: (annotation: DiffAnnotationRecord) => void;
  onReopen?: (annotation: DiffAnnotationRecord) => void;
  onReanchor?: (annotation: DiffAnnotationRecord, input: ReanchorDiffAnnotationInput) => Promise<void> | void;
  onOpenFileToIssue?: (annotation: DiffAnnotationRecord) => void;
  onOpenWaiver?: (annotation: DiffAnnotationRecord, finding: LinkedFindingInfo) => void;
  onRevokeWaiver?: (waiver: LinkedWaiverInfo) => void;
}

const KNOWN_AGENT_SLOTS: Record<string, number> = {
  orion: 0,
  kepler: 1,
  nebula: 2,
};

function authorIdentitySlot(authorId: string): number {
  const clean = authorId.replace(/^@/, '').replace(/^agent_/, '').toLowerCase();
  if (clean in KNOWN_AGENT_SLOTS) return KNOWN_AGENT_SLOTS[clean]!;
  let hash = 0;
  for (let i = 0; i < clean.length; i++) {
    hash = (hash * 31 + clean.charCodeAt(i)) >>> 0;
  }
  return hash % 12;
}

function formatAuthorHandle(kind: DiffAnnotationRecord['authorKind'], authorId: string): string {
  const trimmed = authorId.trim();
  if (kind === 'human' || trimmed === 'owner' || trimmed === 'agent_owner' || trimmed === 'human_owner') {
    return trimmed && !['owner', 'agent_owner', 'human_owner'].includes(trimmed) ? trimmed : 'Owner';
  }
  if (kind === 'system') return trimmed || 'System';
  const clean = trimmed.replace(/^@/, '').replace(/^agent_/, '');
  return clean ? `@${clean}` : '@agent';
}

const STATUS_LABEL: Record<DiffAnnotationRecord['status'], string> = {
  open: 'Open',
  resolved: 'Resolved',
  outdated_moved: 'Outdated (moved)',
  routed_agent: 'Routed to agent',
  routed_issue: 'Filed to Issues',
};

const SEVERITY_LABEL: Record<LinkedFindingInfo['severity'], string> = {
  blocking_defect: 'Blocking defect',
  advisory: 'Advisory',
  follow_up_task: 'Follow-up task',
};

/**
 * Shared Stage 5 annotation card used in both the collapsible right rail and responsive inline slots.
 * Preserves exact revision/line anchoring, provenance inspection, blocking-defect governance, and
 * explicit human-owner waiver invocation (never auto-waiving).
 */
export function AnnotationCard({
  annotation,
  finding,
  waiver,
  selected = false,
  busy = false,
  isOtherRevision = false,
  suggestedRange,
  currentRevisionRef,
  currentSnapshotSha,
  currentWorktreeId,
  currentStaged = false,
  resolveReanchorContent,
  onFocusLine,
  onResolve,
  onReopen,
  onReanchor,
  onOpenFileToIssue,
  onOpenWaiver,
  onRevokeWaiver,
}: AnnotationCardProps) {
  const [showProvenance, setShowProvenance] = useState(false);
  const [showManualReanchor, setShowManualReanchor] = useState(false);
  const defaultStart = suggestedRange?.startLine ?? annotation.startLine;
  const defaultEnd = suggestedRange?.endLine ?? annotation.endLine;
  const exactTargetRev = !isSymbolicOrMissingRef(currentRevisionRef) ? currentRevisionRef!.trim() : '';
  const [targetRev, setTargetRev] = useState(exactTargetRev || annotation.revisionRef);
  const [targetStart, setTargetStart] = useState(defaultStart);
  const [targetEnd, setTargetEnd] = useState(defaultEnd);

  const blocking = isUnwaivedBlocking(annotation, finding ? new Map([[finding.id, finding]]) : undefined, waiver ? new Map([[annotation.findingId ?? '', waiver]]) : undefined);
  const toneClass = blocking
    ? 't-blocking'
    : annotation.status === 'outdated_moved' || isOtherRevision
      ? 't-outdated'
      : annotation.status === 'resolved' || waiver
        ? 't-resolved'
        : annotation.status === 'routed_issue'
          ? 't-routed'
          : '';

  const statusTone =
    waiver
      ? 't-ok'
      : annotation.status === 'outdated_moved'
        ? 't-warn'
        : annotation.status === 'resolved'
          ? 't-ok'
          : annotation.status === 'routed_issue' || annotation.status === 'routed_agent'
            ? 't-accent'
            : 't-info';

  const openManualReanchor = () => {
    setTargetRev(exactTargetRev || annotation.revisionRef);
    setTargetStart(defaultStart);
    setTargetEnd(defaultEnd);
    setShowManualReanchor((v) => !v);
  };

  const runQuickReanchor = async () => {
    if (!onReanchor || !exactTargetRev || busy) return;
    const s = Math.max(1, Math.floor(defaultStart) || 1);
    const en = Math.max(s, Math.floor(defaultEnd) || s);
    const content = resolveReanchorContent ? resolveReanchorContent(s, en) : undefined;
    await onReanchor(annotation, {
      revisionRef: exactTargetRev,
      startLine: s,
      endLine: en,
      ...(annotation.side === 'after' && currentSnapshotSha ? { snapshotSha: currentSnapshotSha } : {}),
      ...(annotation.side === 'after' && currentWorktreeId ? { worktreeId: currentWorktreeId } : {}),
      ...(annotation.side === 'after' && !currentWorktreeId && currentStaged ? { staged: true } : {}),
      ...(content ? { lineAnchorContent: content } : {}),
    });
  };

  const manualRevInvalid = Boolean(targetRev.trim()) && !isExactImmutableRevisionRef(targetRev);

  const submitManualReanchor = async (e: React.FormEvent) => {
    e.preventDefault();
    if (!onReanchor || isSymbolicOrMissingRef(targetRev) || busy) return;
    const s = Math.max(1, Math.floor(targetStart) || 1);
    const en = Math.max(s, Math.floor(targetEnd) || s);
    const content = resolveReanchorContent ? resolveReanchorContent(s, en) : undefined;
    await onReanchor(annotation, {
      revisionRef: targetRev.trim(),
      startLine: s,
      endLine: en,
      ...(annotation.side === 'after' && currentSnapshotSha ? { snapshotSha: currentSnapshotSha } : {}),
      ...(annotation.side === 'after' && currentWorktreeId ? { worktreeId: currentWorktreeId } : {}),
      ...(annotation.side === 'after' && !currentWorktreeId && currentStaged ? { staged: true } : {}),
      ...(content ? { lineAnchorContent: content } : {}),
    });
    setShowManualReanchor(false);
  };

  const lineLabel = `${formatLineRange(annotation.startLine, annotation.endLine)} · ${annotation.side}`;
  const authorHandle = formatAuthorHandle(annotation.authorKind, annotation.authorId);
  const isAgentAuthor = annotation.authorKind === 'agent' && annotation.authorId !== 'agent_owner';
  const agentSlot = isAgentAuthor ? authorIdentitySlot(annotation.authorId) : undefined;
  const canReanchorHere = Boolean(
    (annotation.status === 'outdated_moved' || (isOtherRevision && annotation.status === 'open'))
    && onReanchor,
  );

  return (
    <article
      className={`ann-card ${toneClass}${selected ? ' is-selected' : ''}`}
      data-ann-card={annotation.id}
      aria-label={`Annotation on ${lineLabel}, status ${waiver ? 'Waived' : STATUS_LABEL[annotation.status]}`}
    >
      <div className="ann-card-head">
        <button
          type="button"
          className="ann-line-tag"
          onClick={() => onFocusLine?.(annotation)}
          title={`Scroll to ${annotation.filePath} ${lineLabel}`}
        >
          {lineLabel}
        </button>

        <span
          className={`ann-author-chip${isAgentAuthor ? ' is-agent' : ' is-owner'}`}
          style={isAgentAuthor ? identStyle(agentSlot) : undefined}
        >
          <span className="ann-author-orb" aria-hidden />
          {isAgentAuthor ? <AgentMark slot={agentSlot} size={9} /> : null}
          <strong className="ann-author-handle">{authorHandle}</strong>
        </span>

        <span className={`ann-pill ${statusTone}`}>{waiver ? 'Waived (owner)' : STATUS_LABEL[annotation.status]}</span>

        {finding ? (
          <span className={`ann-pill ${finding.severity === 'blocking_defect' && !waiver && finding.status === 'open' ? 't-danger' : 't-info'}`}>
            {finding.severity === 'blocking_defect' ? <CircleAlert size={11} aria-hidden /> : null}
            {SEVERITY_LABEL[finding.severity]}
          </span>
        ) : null}

        {annotation.status === 'routed_issue' && annotation.routedTarget ? (
          <span className="ann-issue-pill ic-s-inbox">
            <span className="ann-issue-dot" aria-hidden />
            {annotation.routedTarget}
          </span>
        ) : null}
      </div>

      <p className="ann-body">{annotation.body}</p>

      {finding?.evidence ? <p className="ann-evidence">Evidence: {finding.evidence}</p> : null}

      {waiver ? (
        <div className="ann-waiver-box" role="note" aria-label="Recorded owner waiver">
          <div className="ann-waiver-head">
            <strong>Owner waiver recorded</strong>
            <span className="ann-meta">rev <code>{shortRef(waiver.revisionRef)}</code></span>
          </div>
          <p className="ann-waiver-reason">Reason: {waiver.decisionText}</p>
        </div>
      ) : null}

      <div className="ann-meta">
        <span title={`Revision ${annotation.revisionRef}`}>
          rev <code>{shortRef(annotation.revisionRef)}</code>
        </span>
        {annotation.snapshotSha ? (
          <span title={`Snapshot ${annotation.snapshotSha}`}>
            · snap <code>{annotation.snapshotSha.slice(0, 7)}</code>
          </span>
        ) : null}
        {annotation.provenance ? (
          <button
            type="button"
            className="ann-provenance-btn"
            aria-expanded={showProvenance}
            onClick={() => setShowProvenance((v) => !v)}
            title="Show re-anchor provenance"
          >
            <GitCommitHorizontal size={11} aria-hidden />
            Re-anchored from {shortRef(annotation.provenance.originRevisionRef)} ({formatLineRange(annotation.provenance.originStartLine, annotation.provenance.originEndLine)})
          </button>
        ) : null}
      </div>

      {annotation.provenance && showProvenance ? (
        <dl className="ann-provenance-dl" aria-label="Re-anchor provenance">
          <dt>Origin revision</dt>
          <dd>{annotation.provenance.originRevisionRef}</dd>
          <dt>Origin lines</dt>
          <dd>{formatLineRange(annotation.provenance.originStartLine, annotation.provenance.originEndLine)}</dd>
          <dt>Previous ref</dt>
          <dd>{annotation.provenance.reanchoredFromRef}</dd>
          <dt>Re-anchored at</dt>
          <dd>{annotation.provenance.reanchoredAt}</dd>
        </dl>
      ) : null}

      {showManualReanchor ? (
        <form
          className="ann-composer"
          onSubmit={(e) => void submitManualReanchor(e)}
          onKeyDown={(e) => {
            if (e.key === 'Escape') {
              e.preventDefault();
              e.stopPropagation();
              setShowManualReanchor(false);
            }
          }}
          aria-label="Manual re-anchor override"
        >
          <div className="ann-composer-head">
            <span>Custom re-anchor lines</span>
          </div>
          <div className="ann-field">
            <label htmlFor={`reanchor-rev-${annotation.id}`}>Target revision (immutable commit SHA)</label>
            <input
              id={`reanchor-rev-${annotation.id}`}
              className="ann-input"
              value={targetRev}
              disabled={busy}
              onChange={(e) => setTargetRev(e.target.value)}
            />
            {manualRevInvalid ? (
              <span className="ann-identity-hint" role="note">
                Enter a full immutable commit SHA (40- or 64-character hex); abbreviated SHAs, branch names, and HEAD are not allowed.
              </span>
            ) : null}
          </div>
          <div className="ann-field-row">
            <div className="ann-field">
              <label htmlFor={`reanchor-start-${annotation.id}`}>Start line</label>
              <input
                id={`reanchor-start-${annotation.id}`}
                className="ann-input"
                type="number"
                min={1}
                value={targetStart}
                disabled={busy}
                onChange={(e) => {
                  const v = Math.max(1, Number(e.target.value) || 1);
                  setTargetStart(v);
                  setTargetEnd((cur) => Math.max(v, cur));
                }}
              />
            </div>
            <div className="ann-field">
              <label htmlFor={`reanchor-end-${annotation.id}`}>End line</label>
              <input
                id={`reanchor-end-${annotation.id}`}
                className="ann-input"
                type="number"
                min={targetStart}
                value={targetEnd}
                disabled={busy}
                onChange={(e) => setTargetEnd(Math.max(targetStart, Number(e.target.value) || targetStart))}
              />
            </div>
          </div>
          <div className="ann-composer-foot">
            <span className="ann-meta">Preserves original anchor history</span>
            <div className="ann-rail-head-actions">
              <button type="button" className="btn ghost sm" disabled={busy} onClick={() => setShowManualReanchor(false)}>
                Cancel
              </button>
              <button type="submit" className="btn primary sm" disabled={busy || isSymbolicOrMissingRef(targetRev)}>
                {busy ? 'Re-anchoring…' : 'Apply re-anchor'}
              </button>
            </div>
          </div>
        </form>
      ) : null}

      <div className="ann-actions">
        {annotation.status === 'open' && !waiver && onResolve ? (
          <button type="button" className="btn sm" disabled={busy} onClick={() => onResolve(annotation)}>
            <Check size={11} aria-hidden /> Resolve
          </button>
        ) : null}

        {annotation.status === 'resolved' && onReopen ? (
          <button type="button" className="btn sm" disabled={busy} onClick={() => onReopen(annotation)}>
            <RotateCcw size={11} aria-hidden /> Reopen
          </button>
        ) : null}

        {waiver && onRevokeWaiver ? (
          <button
            type="button"
            className="btn sm"
            disabled={busy}
            title="Revoke this owner waiver and reopen the blocking defect"
            onClick={() => onRevokeWaiver(waiver)}
          >
            <RotateCcw size={11} aria-hidden /> Revoke waiver
          </button>
        ) : null}

        {canReanchorHere ? (
          <>
            <button
              type="button"
              className="btn sm primary"
              disabled={busy || !exactTargetRev}
              title={
                exactTargetRev
                  ? `Re-anchor to ${formatLineRange(defaultStart, defaultEnd)} on revision ${shortRef(exactTargetRev)}`
                  : 'Exact current revision is unavailable for re-anchoring'
              }
              onClick={() => void runQuickReanchor()}
            >
              <GitCommitHorizontal size={11} aria-hidden /> Re-anchor to {formatLineRange(defaultStart, defaultEnd)}
              {exactTargetRev ? ` · ${shortRef(exactTargetRev)}` : ''}
            </button>
            <button
              type="button"
              className="btn ghost sm"
              disabled={busy}
              aria-expanded={showManualReanchor}
              title="Edit target lines or revision manually"
              onClick={openManualReanchor}
            >
              <SlidersHorizontal size={11} aria-hidden /> Edit lines…
            </button>
          </>
        ) : null}

        {annotation.status === 'outdated_moved' && onResolve ? (
          <button type="button" className="btn ghost sm" disabled={busy} onClick={() => onResolve(annotation)}>
            <Check size={11} aria-hidden /> Resolve
          </button>
        ) : null}

        {(annotation.status === 'open' || annotation.status === 'outdated_moved') && onOpenFileToIssue ? (
          <button
            type="button"
            className="btn ghost sm"
            disabled={busy || blocking}
            title={
              blocking
                ? 'An open blocking defect cannot be moved to Issues directly; fix it or record an owner waiver first.'
                : 'Preview and file this annotation to the Issues board'
            }
            onClick={() => onOpenFileToIssue(annotation)}
          >
            <FilePlus2 size={11} aria-hidden /> File to Issues…
          </button>
        ) : null}

        {blocking && finding && onOpenWaiver ? (
          <button
            type="button"
            className="btn sm"
            disabled={busy}
            title="Record an explicit owner waiver decision"
            onClick={() => onOpenWaiver(annotation, finding)}
          >
            <ShieldAlert size={11} aria-hidden /> Record owner waiver…
          </button>
        ) : null}
      </div>
    </article>
  );
}
