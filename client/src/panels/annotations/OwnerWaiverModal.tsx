import { useEffect, useRef, useState } from 'react';
import { ShieldAlert, X } from 'lucide-react';
import type { DiffAnnotationRecord, LinkedFindingInfo, RecordSwarmDecisionInput } from './types';
import { formatLineRange, shortRef } from './diff-lines';

export interface OwnerWaiverModalProps {
  annotation: DiffAnnotationRecord;
  finding: LinkedFindingInfo;
  busy?: boolean;
  error?: string | null;
  onConfirm: (input: RecordSwarmDecisionInput) => Promise<void> | void;
  onClose: () => void;
}

/**
 * Explicit owner waiver dialog for a blocking defect. Records a governed decision via
 * `POST /api/native-hosts/swarm/decisions` with verified owner approval token; never auto-waives.
 */
export function OwnerWaiverModal({ annotation, finding, busy = false, error, onConfirm, onClose }: OwnerWaiverModalProps) {
  const [rationale, setRationale] = useState('');
  const [acceptedRisk, setAcceptedRisk] = useState('');
  const [reopenCondition, setReopenCondition] = useState(
    `Reopen if ${annotation.filePath} ${formatLineRange(annotation.startLine, annotation.endLine)} changes.`,
  );
  const textareaRef = useRef<HTMLTextAreaElement>(null);

  useEffect(() => {
    textareaRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onClose]);

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    const text = rationale.trim();
    if (!text || busy) return;
    const risks = acceptedRisk.trim() ? [acceptedRisk.trim()] : undefined;
    const reopens = reopenCondition.trim() ? [reopenCondition.trim()] : undefined;
    void onConfirm({
      projectId: annotation.projectId,
      scope: 'artifact',
      targetIds: [finding.id],
      revisionRef: annotation.revisionRef,
      decisionText: text,
      waivedFindingIds: [finding.id],
      ...(risks ? { acceptedRisks: risks } : {}),
      ...(reopens ? { reopenConditions: reopens } : {}),
    });
  };

  return (
    <div
      className="ann-modal-scrim"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onClose();
      }}
    >
      <div className="ann-modal" role="dialog" aria-modal="true" aria-labelledby="ann-waiver-title">
        <div className="ann-modal-head">
          <h3 id="ann-waiver-title">Record governed owner waiver</h3>
          <button type="button" className="btn ghost sm" disabled={busy} onClick={onClose} aria-label="Close waiver dialog">
            <X size={13} aria-hidden />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="ann-preview-box">
          <div className="ann-preview-pills">
            <span className="ann-pill t-danger">
              <ShieldAlert size={11} aria-hidden />
              Blocking defect · {finding.id}
            </span>
            <span className="ann-pill t-accent">Owner confirmation required</span>
            <span className="ann-pill">Scope: artifact · rev {shortRef(annotation.revisionRef)}</span>
          </div>

          <p className="ann-evidence">
            <strong>{finding.summary}</strong> — {annotation.filePath}:{annotation.side} {formatLineRange(annotation.startLine, annotation.endLine)}
          </p>

          <div className="ann-field">
            <label htmlFor="ann-waiver-rationale">Decision rationale (required)</label>
            <textarea
              ref={textareaRef}
              id="ann-waiver-rationale"
              className="ann-textarea"
              value={rationale}
              disabled={busy}
              onChange={(e) => setRationale(e.target.value)}
              placeholder="Explain why this blocking defect is explicitly waived for this revision…"
            />
          </div>

          <div className="ann-field">
            <label htmlFor="ann-waiver-risk">Accepted risk (optional)</label>
            <input
              id="ann-waiver-risk"
              className="ann-input"
              value={acceptedRisk}
              disabled={busy}
              onChange={(e) => setAcceptedRisk(e.target.value)}
              placeholder="Risk accepted for this revision"
            />
          </div>

          <div className="ann-field">
            <label htmlFor="ann-waiver-reopen">Reopen condition</label>
            <input
              id="ann-waiver-reopen"
              className="ann-input"
              value={reopenCondition}
              disabled={busy}
              onChange={(e) => setReopenCondition(e.target.value)}
            />
          </div>

          {error ? (
            <div className="ann-error-banner" role="alert">
              {error}
            </div>
          ) : null}

          <div className="ann-modal-foot">
            <span className="ann-meta">Waivers require explicit owner confirmation; never auto-waived.</span>
            <div className="ann-rail-head-actions">
              <button type="button" className="btn ghost sm" disabled={busy} onClick={onClose}>
                Cancel
              </button>
              <button type="submit" className="btn primary sm" disabled={busy || !rationale.trim()}>
                {busy ? 'Recording…' : 'Record owner waiver'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
