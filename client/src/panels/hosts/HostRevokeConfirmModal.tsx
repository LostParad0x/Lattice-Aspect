import { useState, type FormEvent } from 'react';
import { ShieldAlert, X } from 'lucide-react';
import type { HeadlessHostStateEntry } from './types';

export interface HostRevokeConfirmModalProps {
  readonly host?: HeadlessHostStateEntry;
  readonly busy?: boolean;
  readonly error?: string;
  readonly onClose: () => void;
  readonly onConfirm: (hostId: string, reason: string) => Promise<void> | void;
}

/**
 * Explicit owner-confirmation dialog for revoking a paired WP-6 headless host.
 * Invalidates all session tokens for the host immediately and requires an explicit reason.
 */
export function HostRevokeConfirmModal({ host, busy = false, error, onClose, onConfirm }: HostRevokeConfirmModalProps) {
  const [reason, setReason] = useState('');
  const [confirmed, setConfirmed] = useState(false);
  const [validationError, setValidationError] = useState<string>();

  if (!host) return null;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    const trimmed = reason.trim();
    if (!trimmed) {
      setValidationError('Enter a reason for revoking this execution host.');
      return;
    }
    if (!confirmed) {
      setValidationError('Tick the confirmation box before revoking this host.');
      return;
    }
    setValidationError(undefined);
    void onConfirm(host.hostId, trimmed);
  };

  return (
    <div className="hp-backdrop" role="presentation" onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose(); }}>
      <div className="hp-dialog" role="dialog" aria-modal="true" aria-labelledby="hp-revoke-title">
        <div className="hp-dialog-head">
          <h3 id="hp-revoke-title" className="hp-dialog-title">
            <ShieldAlert size={15} aria-hidden /> Revoke execution host
          </h3>
          <button type="button" className="btn sm" onClick={onClose} disabled={busy} aria-label="Close revoke dialog">
            <X size={14} aria-hidden />
          </button>
        </div>

        <div className="hp-banner" data-tone="warn" role="note">
          <span>
            Revoking <strong>{host.label}</strong> (<code className="hp-code">{host.hostId}</code>, session generation{' '}
            {host.fencingEpoch}) invalidates its active sessions immediately. If the host cannot be reached during revocation,
            in-flight operations are marked <strong>uncertain</strong> rather than falsely reported stopped.
          </span>
        </div>

        {validationError || error ? (
          <div className="hp-banner" data-tone="danger" role="alert">
            <span>{validationError ?? error}</span>
          </div>
        ) : null}

        <form className="hp-form" onSubmit={handleSubmit}>
          <label className="hp-field">
            <span className="hp-label">Revocation reason</span>
            <input
              type="text"
              className="hp-input"
              value={reason}
              onChange={(e) => setReason(e.target.value)}
              placeholder="Key rotation, host decommissioned, or suspected compromise"
              maxLength={400}
              required
              disabled={busy}
            />
          </label>

          <label className="hp-check">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
              disabled={busy}
            />
            <span>I confirm revoking this host immediately and invalidating all of its active sessions.</span>
          </label>

          <div className="hp-dialog-foot">
            <button type="button" className="btn sm" onClick={onClose} disabled={busy}>
              Cancel
            </button>
            <button type="submit" className="btn sm" disabled={busy || !confirmed || !reason.trim()}>
              {busy ? 'Revoking…' : 'Confirm revoke'}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
