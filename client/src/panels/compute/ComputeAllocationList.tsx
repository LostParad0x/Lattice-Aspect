import { AlertTriangle, Clock, RefreshCw, ShieldAlert, Square } from 'lucide-react';
import type { ComputeAllocationState, ComputeUsageMeteringSnapshot } from '@shared/native-architecture-contracts';
import {
  ACTIVE_COMPUTE_STATES,
  formatComputeAllocationState,
  formatDurationSeconds,
  formatUsd,
  type ComputeAllocationListItem,
} from './types';

type Tone = 'ok' | 'accent' | 'info' | 'warn' | 'bad' | 'off';

const STATE_TONE: Record<ComputeAllocationState, Tone> = {
  requested: 'info',
  awaiting_owner_auth: 'warn',
  provisioning: 'accent',
  ready: 'ok',
  running: 'ok',
  suspended: 'info',
  cleaning: 'info',
  cleaned: 'off',
  cleanup_uncertain: 'bad',
};

export interface ComputeAllocationListProps {
  readonly allocations: readonly ComputeAllocationListItem[];
  readonly meteringById?: Readonly<Record<string, ComputeUsageMeteringSnapshot>>;
  readonly nowMs?: number;
  readonly busy?: string;
  readonly onStop?: (allocationId: string) => void;
  readonly onRetryCleanup?: (allocationId: string) => void;
  readonly onSelectAllocation?: (allocationId: string) => void;
  readonly selectedAllocationId?: string;
}

/**
 * Displays active and recent WP-7 ephemeral compute allocations with live TTL countdowns,
 * hard budget spend meters, explicit Stop/Destroy actions, and a prominent truthful
 * `cleanup_uncertain` / unconfirmed-destruction alert banner whenever teardown is unconfirmed.
 */
export function ComputeAllocationList({
  allocations,
  meteringById = {},
  nowMs = Date.now(),
  busy,
  onStop,
  onRetryCleanup,
  onSelectAllocation,
  selectedAllocationId,
}: ComputeAllocationListProps) {
  const uncertain = allocations.filter((a) => a.state === 'cleanup_uncertain');

  return (
    <div className="ec-section" aria-label="Ephemeral compute allocations">
      <div className="ec-section-head">
        <h4 className="ec-section-title">Allocations ({allocations.length})</h4>
        <span className="ec-meta">
          {allocations.filter((a) => ACTIVE_COMPUTE_STATES.has(a.state)).length} active · {uncertain.length} cleanup needs retry
        </span>
      </div>

      {uncertain.length > 0 ? (
        <div className="ec-banner" data-tone="danger" role="alert">
          <ShieldAlert size={16} aria-hidden />
          <div>
            <strong>
              Cleanup needs retry ({uncertain.length}{' '}
              {uncertain.length === 1 ? 'allocation' : 'allocations'} not confirmed destroyed).
            </strong>{' '}
            Teardown could not be confirmed by the provider. Lattice Aspect never marks unconfirmed allocations as
            destroyed — retry cleanup or inspect the provider console to prevent untracked charges.
          </div>
        </div>
      ) : null}

      {allocations.length === 0 ? (
        <p className="ec-note">
          No ephemeral compute allocations yet. Preview a lease and confirm the single-use approval modal to start one.
        </p>
      ) : (
        <ul className="ec-list" aria-label="Compute allocation cards">
          {allocations.map((alloc) => {
            const meter = meteringById[alloc.id];
            const isActive = ACTIVE_COMPUTE_STATES.has(alloc.state);
            const isUncertain = alloc.state === 'cleanup_uncertain';
            const expiresMs = Date.parse(alloc.expiresAt);
            const remainingTtlSec = meter
              ? meter.remainingTtlSeconds
              : Number.isFinite(expiresMs)
                ? Math.max(0, Math.floor((expiresMs - nowMs) / 1000))
                : 0;
            const accruedUsd = meter?.accruedUsd ?? 0;
            const capUsd = meter?.budgetCapUsd ?? alloc.budgetCapUsd;
            const ratio = meter
              ? meter.utilizationRatio
              : capUsd > 0
                ? Math.min(1, accruedUsd / capUsd)
                : 0;
            const pct = Math.min(100, Math.max(0, Math.round(ratio * 100)));
            const meterTone: 'ok' | 'warn' | 'bad' = meter?.budgetExceeded || pct >= 100
              ? 'bad'
              : pct >= 80
                ? 'warn'
                : 'ok';

            return (
              <li
                key={alloc.id}
                className="ec-card"
                data-selected={selectedAllocationId === alloc.id ? 'true' : 'false'}
                data-uncertain={isUncertain ? 'true' : 'false'}
              >
                <div className="ec-card-head">
                  <div>
                    <span className="ec-card-name">{alloc.driverId}</span>{' '}
                    <code className="ec-code">{alloc.id}</code>
                  </div>
                  <div className="ec-badges">
                    <span className="ec-pill" data-tone={STATE_TONE[alloc.state]} data-allocation-state={alloc.state}>
                      {formatComputeAllocationState(alloc.state, alloc.displayState)}
                    </span>
                    <span className="ec-pill" data-tone="ok">0 ambient credentials</span>
                  </div>
                </div>

                <div className="ec-meter-wrap" aria-label={`Spend meter for ${alloc.id}`}>
                  <div className="ec-meter-row">
                    <span>
                      Spend: <strong>{formatUsd(accruedUsd)}</strong> / {formatUsd(capUsd)} cap ({pct}%)
                    </span>
                    <span>
                      <Clock size={11} aria-hidden /> Time limit:{' '}
                      {isActive ? `${formatDurationSeconds(remainingTtlSec)} left` : `${formatDurationSeconds(alloc.ttlSeconds)} max`}
                    </span>
                  </div>
                  <div
                    className="ec-meter-track"
                    role="progressbar"
                    aria-label={`Budget spend utilization for ${alloc.id}`}
                    aria-valuenow={pct}
                    aria-valuemin={0}
                    aria-valuemax={100}
                  >
                    <div className="ec-meter-fill" data-tone={meterTone} style={{ width: `${pct}%` }} />
                  </div>
                </div>

                {meter?.budgetExceeded || meter?.timeLimitExceeded ? (
                  <div className="ec-banner" data-tone="warn" role="status">
                    <AlertTriangle size={14} aria-hidden />
                    <span>
                      {meter.budgetExceeded ? 'Hard budget cap reached. ' : ''}
                      {meter.timeLimitExceeded ? 'Time limit elapsed. ' : ''}
                      Automatic teardown enforced.
                    </span>
                  </div>
                ) : null}

                {isUncertain ? (
                  <p className="ec-note">
                    <strong>Warning:</strong> Provider destruction has not been confirmed. Do not assume this resource is
                    stopped until Retry cleanup confirms teardown.
                  </p>
                ) : null}

                <div className="ec-actions">
                  {isActive && onSelectAllocation ? (
                    <button
                      type="button"
                      className="btn sm"
                      disabled={!!busy}
                      onClick={() => onSelectAllocation(alloc.id)}
                    >
                      {selectedAllocationId === alloc.id ? 'Selected for run' : 'Use allocation'}
                    </button>
                  ) : null}
                  {isActive && onStop ? (
                    <button
                      type="button"
                      className="btn sm"
                      disabled={!!busy}
                      onClick={() => onStop(alloc.id)}
                    >
                      <Square size={11} aria-hidden />{' '}
                      {busy === `stop:${alloc.id}` ? 'Destroying…' : 'Stop & destroy'}
                    </button>
                  ) : null}
                  {isUncertain && onRetryCleanup ? (
                    <button
                      type="button"
                      className="btn primary sm"
                      disabled={!!busy}
                      onClick={() => onRetryCleanup(alloc.id)}
                    >
                      <RefreshCw size={11} aria-hidden />{' '}
                      {busy === `retry:${alloc.id}` ? 'Retrying cleanup…' : 'Retry cleanup'}
                    </button>
                  ) : null}
                </div>
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
