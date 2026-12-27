import { useEffect, useRef } from 'react';
import { AlertTriangle, Database, X } from 'lucide-react';
import type { DiffAnnotationRecord, ReanchorDiffAnnotationInput } from './types';
import { formatLineRange, shortRef } from './diff-lines';

export interface ProvenanceActivationModalProps {
  annotation: DiffAnnotationRecord;
  pendingInput: ReanchorDiffAnnotationInput;
  busy?: boolean;
  error?: string | null;
  onConfirm: () => Promise<void> | void;
  onCancel: () => void;
}

/**
 * Narrow, explicit owner-consent dialog shown before first-time annotation re-anchoring activates
 * SQLite v7 provenance storage (BB-5). Cancelling leaves SQLite schema untouched; confirming calls
 * `POST /api/native-hosts/swarm/annotations/activate-provenance` once and immediately completes
 * the held re-anchor.
 */
export function ProvenanceActivationModal({
  annotation,
  pendingInput,
  busy = false,
  error,
  onConfirm,
  onCancel,
}: ProvenanceActivationModalProps) {
  const cancelBtnRef = useRef<HTMLButtonElement>(null);

  useEffect(() => {
    cancelBtnRef.current?.focus();
  }, []);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.key === 'Escape' && !busy) {
        e.preventDefault();
        onCancel();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [busy, onCancel]);

  return (
    <div
      className="ann-modal-scrim"
      role="presentation"
      onClick={(e) => {
        if (e.target === e.currentTarget && !busy) onCancel();
      }}
    >
      <div className="ann-modal" role="dialog" aria-modal="true" aria-labelledby="ann-prov-title">
        <div className="ann-modal-head">
          <h3 id="ann-prov-title">Turn on comment history</h3>
          <button
            type="button"
            className="btn ghost sm"
            disabled={busy}
            onClick={onCancel}
            aria-label="Close"
          >
            <X size={13} aria-hidden />
          </button>
        </div>

        <div className="ann-preview-box">
          <div className="ann-preview-pills">
            <span className="ann-pill t-warn">
              <AlertTriangle size={11} aria-hidden />
              Can’t be undone
            </span>
            <span className="ann-pill t-accent">
              <Database size={11} aria-hidden />
              Needs your OK
            </span>
            <span className="ann-pill">
              {annotation.filePath}:{annotation.side} {formatLineRange(pendingInput.startLine, pendingInput.endLine)} · rev {shortRef(pendingInput.revisionRef)}
            </span>
          </div>

          <p className="ann-body">
            The first time you move a comment to new lines, Lattice Aspect upgrades its data so it can remember where the comment
            used to be. <strong>You can&apos;t undo this upgrade.</strong>
          </p>

          <ul className="ann-prov-list">
            <li>
              It keeps the comment&apos;s original place and every move after that: which version, which lines, and when.
            </li>
            <li>
              <strong>Backup first:</strong> before upgrading, the app makes a backup and checks it. If that check fails, nothing is
              upgraded.
            </li>
            <li>
              <strong>Older versions:</strong> an older Lattice Aspect can still open this data, but can&apos;t change it.
            </li>
            <li>
              You&apos;re only asked once. After that, comments move right away.
            </li>
          </ul>

          {error ? (
            <div className="ann-error-banner" role="alert">
              {error}
            </div>
          ) : null}

          <div className="ann-modal-foot">
            <span className="ann-meta">If you cancel, nothing is upgraded and this comment stays where it is.</span>
            <div className="ann-rail-head-actions">
              <button
                ref={cancelBtnRef}
                type="button"
                className="btn ghost sm"
                disabled={busy}
                onClick={onCancel}
              >
                Cancel
              </button>
              <button
                type="button"
                className="btn primary sm"
                disabled={busy}
                onClick={() => void onConfirm()}
              >
                {busy ? 'Upgrading…' : 'Upgrade and move comment'}
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
