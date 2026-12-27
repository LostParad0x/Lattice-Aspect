import { Cpu } from 'lucide-react';
import type { ComputeLeasePreview, ComputePickerOption } from '@shared/native-architecture-contracts';
import { ComputeApprovalModal } from './ComputeApprovalModal';
import { formatComputeDriverKind } from './types';
import './compute.css';

export interface CreativeStudioComputeBarProps {
  readonly enabled: boolean;
  readonly targets: readonly ComputePickerOption[];
  readonly selectedTargetId: string;
  readonly onSelectTarget: (targetId: string) => void;
  readonly ttlSeconds: number;
  readonly onTtlSeconds: (ttl: number) => void;
  readonly budgetCapUsd: number;
  readonly onBudgetCapUsd: (cap: number) => void;
  readonly pendingPreview?: ComputeLeasePreview;
  readonly busy?: boolean;
  readonly approvalError?: string;
  readonly onCancelApproval: () => void;
  readonly onConfirmApproval: (preview: ComputeLeasePreview) => void;
}

/**
 * Compact gated compute target selector for Creative Studio.
 * Renders nothing when `LATTICE_NATIVE_COMPUTE` is OFF so local Creative Studio UI is completely unchanged.
 */
export function CreativeStudioComputeBar({
  enabled,
  targets,
  selectedTargetId,
  onSelectTarget,
  ttlSeconds,
  onTtlSeconds,
  budgetCapUsd,
  onBudgetCapUsd,
  pendingPreview,
  busy = false,
  approvalError,
  onCancelApproval,
  onConfirmApproval,
}: CreativeStudioComputeBarProps) {
  if (!enabled || targets.length <= 1) return null;
  const isRemote = selectedTargetId !== 'local';
  const selectedOption = targets.find((t) => t.targetId === selectedTargetId);
  const scopeNote = selectedOption?.isStandIn
    ? 'Practice run (made-up output)'
    : 'Small test job only. It doesn’t make images or video.';
  const confirmLabel = pendingPreview?.isStandIn
    ? 'Approve the practice run'
    : 'Approve and run the test job';

  return (
    <>
      <div className="ec-inline-bar" role="group" aria-label="Creative Studio compute target">
        <span className="ec-meta">
          <Cpu size={12} aria-hidden /> Target:
        </span>
        <select
          className="ec-select"
          aria-label="Compute target"
          value={selectedTargetId}
          onChange={(e) => onSelectTarget(e.target.value)}
          disabled={busy}
        >
          {targets.map((t) => {
            const driverKind = formatComputeDriverKind(t);
            const showSuffix = t.kind !== 'local' && !t.displayName.toLowerCase().includes(driverKind.label.toLowerCase());
            return (
              <option key={t.targetId} value={t.targetId} disabled={!t.available}>
                {t.displayName}{showSuffix ? ` (${driverKind.label})` : ''}
              </option>
            );
          })}
        </select>
        {isRemote ? (
          <>
            <label className="ec-meta">
              Time limit (s):{' '}
              <input
                type="number"
                className="ec-input"
                min={10}
                max={7200}
                value={ttlSeconds}
                onChange={(e) => onTtlSeconds(Math.max(10, Math.floor(Number(e.target.value) || 300)))}
                disabled={busy}
              />
            </label>
            <label className="ec-meta">
              Cap ($):{' '}
              <input
                type="number"
                className="ec-input"
                min={0.05}
                step={0.05}
                value={budgetCapUsd}
                onChange={(e) => onBudgetCapUsd(Math.max(0.05, Number(e.target.value) || 1))}
                disabled={busy}
              />
            </label>
            <span className="ec-pill" data-tone="ok">Single-use approval · 0 ambient credentials</span>
            <span className="ec-pill" data-tone="info">{scopeNote}</span>
          </>
        ) : null}
      </div>

      <ComputeApprovalModal
        preview={pendingPreview}
        busy={busy}
        error={approvalError}
        confirmLabel={confirmLabel}
        onCancel={onCancelApproval}
        onConfirm={onConfirmApproval}
      />
    </>
  );
}
