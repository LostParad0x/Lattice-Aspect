import { useState, type FormEvent } from 'react';
import { Clock, DollarSign, FolderLock, ShieldCheck, X } from 'lucide-react';
import type { ComputeLeasePreview } from '@shared/native-architecture-contracts';
import { formatComputeDriverKind, formatComputeSpecEntry, formatDurationSeconds, formatUsd } from './types';

export interface ComputeApprovalModalProps {
  readonly preview?: ComputeLeasePreview;
  readonly busy?: boolean;
  readonly error?: string;
  readonly nowMs?: number;
  readonly confirmLabel?: string;
  readonly onCancel: () => void;
  readonly onConfirm: (preview: ComputeLeasePreview) => Promise<void> | void;
}

function approvalCodeHint(token: string | undefined): string {
  if (!token) return 'Missing approval code';
  return token.length > 18 ? `${token.slice(0, 18)}…` : token;
}

/**
 * Single-use human-confirmation approval modal for WP-7 ephemeral compute leases.
 * Displays the exact bound spec, mount allowlist (showing vault/SSH/Secret Store excluded with
 * `ambientCredentialsMounted: 0`), TTL duration, estimated spend, and hard budget cap before
 * submitting the single-use `approvalProposalToken` + per-boot owner approval header.
 */
export function ComputeApprovalModal({
  preview,
  busy = false,
  error,
  nowMs = Date.now(),
  confirmLabel = 'Approve & provision compute',
  onCancel,
  onConfirm,
}: ComputeApprovalModalProps) {
  const [confirmed, setConfirmed] = useState(false);

  if (!preview) return null;

  const expiresMs = preview.approvalProposalExpiresAt ? Date.parse(preview.approvalProposalExpiresAt) : NaN;
  const proposalRemainingSec = Number.isFinite(expiresMs) ? Math.max(0, Math.floor((expiresMs - nowMs) / 1000)) : undefined;
  const proposalExpired = proposalRemainingSec !== undefined && proposalRemainingSec <= 0;
  const specEntries = preview.spec ? Object.entries(preview.spec) : [];
  const driverKind = formatComputeDriverKind(preview);
  const canConfirm = !busy && confirmed && preview.available && !!preview.approvalProposalToken && !proposalExpired;

  const handleSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!canConfirm) return;
    void onConfirm(preview);
  };

  return (
    <div className="ec-backdrop" role="presentation" onClick={(e) => { if (e.target === e.currentTarget && !busy) onCancel(); }}>
      <div className="ec-dialog" role="dialog" aria-modal="true" aria-labelledby="ec-approval-title">
        <div className="ec-dialog-head">
          <h3 id="ec-approval-title" className="ec-dialog-title">
            <ShieldCheck size={16} aria-hidden /> Single-use compute approval
          </h3>
          <button type="button" className="btn sm" onClick={onCancel} disabled={busy} aria-label="Close approval modal">
            <X size={14} aria-hidden />
          </button>
        </div>

        <div className="ec-banner" data-tone="info" role="note">
          <span>
            <strong>Owner single-use approval required.</strong> Confirming binds this single-use approval code to the
            exact compute target, workload settings, allowed folders, time limit, and hard budget cap below. Any change
            or reuse is automatically rejected.
          </span>
        </div>

        <div className="ec-banner" data-tone="ok" role="status">
          <FolderLock size={15} aria-hidden />
          <span>
            <strong>0 ambient credentials mounted.</strong> Your notes folder, <code className="ec-code">~/.ssh</code>,{' '}
            <code className="ec-code">~/.claude</code>, <code className="ec-code">~/.codex</code>,{' '}
            <code className="ec-code">page.key</code>, and Secret Store are strictly excluded.
          </span>
        </div>

        <dl className="ec-spec-grid" aria-label="Bound compute lease specification">
          <dt>Compute target</dt>
          <dd>
            {preview.displayName} (<code className="ec-code">{preview.driverId}</code>){' '}
            <span className="ec-pill" data-tone={driverKind.tone}>
              {driverKind.label}
            </span>
          </dd>

          <dt>Workload</dt>
          <dd>
            {specEntries.length > 0
              ? specEntries.map(([k, v]) => formatComputeSpecEntry(k, v)).join(' · ')
              : 'Standard isolated compute allocation'}
          </dd>

          <dt>Allowed folders</dt>
          <dd>
            {preview.mountAllowlist.length > 0
              ? preview.mountAllowlist.map((m) => (
                  <code key={m} className="ec-code">{m}</code>
                ))
              : 'None (isolated ephemeral workspace only; your notes, SSH keys and secrets are left out)'}
          </dd>

          <dt>Time limit</dt>
          <dd>
            <Clock size={12} aria-hidden /> {formatDurationSeconds(preview.ttlSeconds)}
          </dd>

          <dt>Rate &amp; estimate</dt>
          <dd>
            {formatUsd(preview.estimatedUsdPerHour)}/hr · Est. total {formatUsd(preview.estimatedTotalUsd)}
          </dd>

          <dt>Hard budget cap</dt>
          <dd>
            <DollarSign size={12} aria-hidden /> <strong>{formatUsd(preview.budgetCapUsd)}</strong> (auto-destroyed on breach)
          </dd>

          <dt>Approval code</dt>
          <dd>
            <code className="ec-code">{approvalCodeHint(preview.approvalProposalToken)}</code>
            {proposalRemainingSec !== undefined
              ? proposalExpired
                ? ' (expired — preview again)'
                : ` (valid ${formatDurationSeconds(proposalRemainingSec)})`
              : ''}
          </dd>
        </dl>

        {!preview.available ? (
          <div className="ec-banner" data-tone="danger" role="alert">
            <span>Target unavailable: {preview.reason ?? 'Provider refused lease preview.'}</span>
          </div>
        ) : null}

        {error ? (
          <div className="ec-banner" data-tone="danger" role="alert">
            <span>{error}</span>
          </div>
        ) : null}

        <form onSubmit={handleSubmit}>
          <label className="ec-check">
            <input
              type="checkbox"
              checked={confirmed}
              onChange={(e) => setConfirmed(e.target.checked)}
              disabled={busy || !preview.available || proposalExpired}
            />
            <span>
              I approve this single-use compute allocation with the exact workload, time limit ({formatDurationSeconds(preview.ttlSeconds)}),
              hard budget cap ({formatUsd(preview.budgetCapUsd)}), and 0 ambient credentials shown above.
            </span>
          </label>

          <div className="ec-dialog-foot">
            <button type="button" className="btn sm" onClick={onCancel} disabled={busy}>
              Cancel
            </button>
            <button type="submit" className="btn primary sm" disabled={!canConfirm}>
              {busy ? 'Provisioning…' : confirmLabel}
            </button>
          </div>
        </form>
      </div>
    </div>
  );
}
