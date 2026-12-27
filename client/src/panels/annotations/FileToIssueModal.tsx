import { useEffect, useRef, useState } from 'react';
import { X } from 'lucide-react';
import type { DiffAnnotationRecord, LinkedFindingInfo, RouteAnnotationToIssueInput } from './types';
import { formatLineRange, shortRef } from './diff-lines';

export interface FileToIssueModalProps {
  annotation: DiffAnnotationRecord;
  finding?: LinkedFindingInfo;
  busy?: boolean;
  error?: string | null;
  onConfirm: (input: RouteAnnotationToIssueInput) => Promise<void> | void;
  onClose: () => void;
}

/**
 * Preview & confirmation dialog for filing a diff annotation (standalone or finding-linked) to Issues.
 * Uses issue-colors.css semantic classes beside explicit words; Escape closes without mutating.
 */
export function FileToIssueModal({ annotation, finding, busy = false, error, onConfirm, onClose }: FileToIssueModalProps) {
  const defaultTitle = (finding?.summary || annotation.body).trim().slice(0, 120);
  const [title, setTitle] = useState(defaultTitle);
  const [severity, setSeverity] = useState<'advisory' | 'follow_up_task'>(
    finding?.severity === 'follow_up_task' ? 'follow_up_task' : 'advisory',
  );
  const inputRef = useRef<HTMLInputElement>(null);

  useEffect(() => {
    inputRef.current?.focus();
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

  const descriptionPreview = [
    `Routed from Lattice Aspect diff review (${annotation.id}).`,
    `Repository: ${annotation.repositoryKey}`,
    `Revision: ${annotation.revisionRef}`,
    `Location: ${annotation.filePath}:${annotation.side} ${formatLineRange(annotation.startLine, annotation.endLine)}`,
    ...(finding ? [`Finding: ${finding.id} (${finding.severity})`, `Criterion: ${finding.criterionRef}`] : [`Severity: ${severity}`]),
    '',
    annotation.body,
    ...(finding?.evidence ? ['', 'Evidence:', finding.evidence] : []),
  ].join('\n');

  const priorityClass = severity === 'follow_up_task' ? 'ic-p-medium' : 'ic-p-low';
  const priorityWord = severity === 'follow_up_task' ? 'Medium' : 'Low';

  const handleSubmit = (e: React.FormEvent) => {
    e.preventDefault();
    if (busy || !title.trim()) return;
    void onConfirm({
      title: title.trim(),
      revisionRef: annotation.revisionRef,
      ...(!finding ? { severity } : {}),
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
      <div className="ann-modal" role="dialog" aria-modal="true" aria-labelledby="ann-file-issue-title">
        <div className="ann-modal-head">
          <h3 id="ann-file-issue-title">File annotation to Issues</h3>
          <button type="button" className="btn ghost sm" disabled={busy} onClick={onClose} aria-label="Close dialog">
            <X size={13} aria-hidden />
          </button>
        </div>

        <form onSubmit={handleSubmit} className="ann-preview-box">
          <div className="ann-preview-pills">
            <span className="ann-issue-pill ic-s-inbox">
              <span className="ann-issue-dot" aria-hidden />
              Status: Inbox
            </span>
            <span className="ann-issue-pill ic-t-improvement">
              <span className="ann-issue-dot" aria-hidden />
              Type: Improvement
            </span>
            <span className={`ann-issue-pill ${priorityClass}`}>
              <span className="ann-issue-dot" aria-hidden />
              Priority: {priorityWord}
            </span>
            <span className="ann-pill">rev {shortRef(annotation.revisionRef)}</span>
          </div>

          <div className="ann-field">
            <label htmlFor="ann-issue-title-input">Issue title</label>
            <input
              ref={inputRef}
              id="ann-issue-title-input"
              className="ann-input"
              value={title}
              disabled={busy}
              onChange={(e) => setTitle(e.target.value)}
            />
          </div>

          {!finding ? (
            <div className="ann-field">
              <label htmlFor="ann-issue-severity-select">Finding classification</label>
              <select
                id="ann-issue-severity-select"
                className="ann-select"
                value={severity}
                disabled={busy}
                onChange={(e) => setSeverity(e.target.value as 'advisory' | 'follow_up_task')}
              >
                <option value="advisory">Advisory</option>
                <option value="follow_up_task">Follow-up task</option>
              </select>
            </div>
          ) : null}

          <div className="ann-field">
            <label>Generated description &amp; revision evidence</label>
            <pre className="ann-preview-pre">{descriptionPreview}</pre>
          </div>

          {error ? (
            <div className="ann-error-banner" role="alert">
              {error}
            </div>
          ) : null}

          <div className="ann-modal-foot">
            <span className="ann-meta">Duplicate-safe filing: linked directly to this review note.</span>
            <div className="ann-rail-head-actions">
              <button type="button" className="btn ghost sm" disabled={busy} onClick={onClose}>
                Cancel
              </button>
              <button type="submit" className="btn primary sm" disabled={busy || !title.trim()}>
                {busy ? 'Filing…' : 'Confirm & file issue'}
              </button>
            </div>
          </div>
        </form>
      </div>
    </div>
  );
}
