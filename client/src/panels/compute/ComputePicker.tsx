import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { AlertTriangle, Ban, Cpu, Info, Play, RefreshCw, ShieldCheck } from 'lucide-react';
import type {
  ComputeConsumerKind,
  ComputeLeasePreview,
  ComputePickerOption,
  ComputeUsageMeteringSnapshot,
} from '@shared/native-architecture-contracts';
import { ComputeAllocationList } from './ComputeAllocationList';
import { ComputeApprovalModal } from './ComputeApprovalModal';
import { computeApi } from './compute-api';
import {
  ACTIVE_COMPUTE_STATES,
  DEFAULT_COLAB_FEASIBILITY,
  formatComputeAllocationState,
  formatComputeConsumer,
  formatComputeDriverKind,
  formatDurationSeconds,
  formatUsd,
  type ComputeAllocationListItem,
  type ComputeColabFeasibility,
  type ComputePreviewInput,
} from './types';
import './compute.css';

export interface ComputePickerViewProps {
  readonly enabled: boolean;
  readonly consumer: ComputeConsumerKind;
  readonly disabledReason?: string;
  readonly options: readonly ComputePickerOption[];
  readonly allocations: readonly ComputeAllocationListItem[];
  readonly meteringById?: Readonly<Record<string, ComputeUsageMeteringSnapshot>>;
  readonly colabFeasibility?: ComputeColabFeasibility;
  readonly selectedTargetId: string;
  readonly onSelectTarget?: (targetId: string) => void;
  readonly selectedAllocationId?: string;
  readonly onSelectAllocation?: (allocationId: string) => void;
  readonly loading?: boolean;
  readonly busy?: string;
  readonly error?: string;
  readonly notice?: string;
  readonly nowMs?: number;
  readonly pendingPreview?: ComputeLeasePreview;
  readonly approvalError?: string;
  readonly showEnvHint?: boolean;
  readonly onRefresh?: () => void;
  readonly onRequestPreview?: (input: ComputePreviewInput) => void;
  readonly onCancelApproval?: () => void;
  readonly onConfirmApproval?: (preview: ComputeLeasePreview) => void;
  readonly onStopAllocation?: (allocationId: string) => void;
  readonly onRetryCleanup?: (allocationId: string) => void;
}

export function ColabLimitationBadge({ colab }: { readonly colab: ComputeColabFeasibility }) {
  const title = /unimplemented/i.test(colab.displayName) ? 'Google Colab — Blocked' : colab.displayName;
  return (
    <div className="ec-colab" aria-label="Why Google Colab is blocked">
      <div className="ec-colab-head">
        <span className="ec-colab-title">
          <Ban size={13} aria-hidden /> {title}
        </span>
        <span className="ec-pill" data-tone="warn">No approved way yet</span>
      </div>
      <p className="ec-note">{colab.rationale}</p>
      <span className="ec-meta">
        Assessed {colab.assessedAt}
      </span>
    </div>
  );
}

/**
 * Pure WP-7 Ephemeral Compute Target Picker + Colab Limitation Badge + Lease Preview + Active Allocations View.
 * Opening or viewing this component NEVER provisions, starts, runs, or destroys any compute allocation.
 */
export function ComputePickerView({
  enabled,
  consumer,
  disabledReason,
  options,
  allocations,
  meteringById = {},
  colabFeasibility = DEFAULT_COLAB_FEASIBILITY,
  selectedTargetId,
  onSelectTarget,
  selectedAllocationId,
  onSelectAllocation,
  loading = false,
  busy,
  error,
  notice,
  nowMs = Date.now(),
  pendingPreview,
  approvalError,
  showEnvHint = false,
  onRefresh,
  onRequestPreview,
  onCancelApproval,
  onConfirmApproval,
  onStopAllocation,
  onRetryCleanup,
}: ComputePickerViewProps) {
  const [ttlSeconds, setTtlSeconds] = useState('300');
  const [budgetCapUsd, setBudgetCapUsd] = useState('1.00');
  const [mountsRaw, setMountsRaw] = useState('');
  const [formError, setFormError] = useState<string>();

  const selectedOption = options.find((o) => o.targetId === selectedTargetId) ?? options[0];
  const selectedDriverId = selectedOption?.kind === 'ephemeral-compute' ? selectedOption.driverId : undefined;

  const handlePreviewSubmit = (e: FormEvent) => {
    e.preventDefault();
    if (!selectedDriverId || !onRequestPreview) return;
    const ttl = Math.floor(Number(ttlSeconds));
    const cap = Number(budgetCapUsd);
    if (!Number.isInteger(ttl) || ttl < 10) {
      setFormError('The time limit must be at least 10 seconds.');
      return;
    }
    if (!Number.isFinite(cap) || cap <= 0) {
      setFormError('The budget cap must be more than $0.00.');
      return;
    }
    const mountAllowlist = mountsRaw
      .split(/[\r\n,]+/)
      .map((s) => s.trim())
      .filter(Boolean);
    setFormError(undefined);
    onRequestPreview({
      driverId: selectedDriverId,
      ttlSeconds: ttl,
      maxDurationMs: ttl * 1000,
      budgetCapUsd: cap,
      ...(mountAllowlist.length > 0 ? { mountAllowlist } : {}),
      spec: { consumer },
    });
  };

  return (
    <section className="ec-root" aria-label="Rented computers">
      <div className="ec-head">
        <h3 className="ec-title">
          <Cpu size={15} aria-hidden /> Rented computers
        </h3>
        <div className="ec-actions">
          <span className="ec-pill" data-tone={enabled ? 'ok' : 'off'}>
            {enabled ? 'Enabled' : 'Off (default)'}
          </span>
          <span className="ec-pill" data-tone="ok">0 ambient credentials</span>
          {onRefresh ? (
            <button type="button" className="btn sm" onClick={onRefresh} disabled={loading || !!busy}>
              <RefreshCw size={12} aria-hidden /> Refresh
            </button>
          ) : null}
        </div>
      </div>

      {error ? (
        <div className="ec-banner" data-tone="danger" role="alert">
          <AlertTriangle size={15} aria-hidden />
          <span>{error}</span>
        </div>
      ) : null}

      {notice ? (
        <div className="ec-banner" data-tone="ok" role="status">
          <ShieldCheck size={15} aria-hidden />
          <span>{notice}</span>
        </div>
      ) : null}

      {!enabled ? (
        <div className="ec-section" aria-label="Rented computers turned off">
          <div className="ec-banner" data-tone="info" role="status">
            <Info size={15} aria-hidden />
            <div>
              <strong>Rented computers are off by default.</strong>{' '}
              {disabledReason ?? 'Creative Studio and local AI run on this PC.'}{' '}
              {showEnvHint ? (
                <>
                  Enable <code className="ec-code">LATTICE_NATIVE_COMPUTE=on</code> to see prices and approve a rented computer.
                </>
              ) : (
                'Turn on rented computers in Lattice Aspect’s settings to see prices and approve one.'
              )}
            </div>
          </div>

          <ul className="ec-list" role="radiogroup" aria-label="Compute targets">
            <li className="ec-card" data-selected="true">
              <div className="ec-card-head">
                <label className="ec-card-pick">
                  <input type="radio" name={`compute-target-${consumer}`} checked readOnly />
                  <span className="ec-card-name">
                    {consumer === 'creative-studio' ? 'Local ComfyUI' : 'Local AI Server'}
                  </span>
                </label>
                <div className="ec-badges">
                  <span className="ec-pill" data-tone="ok">Local active</span>
                  <span className="ec-pill" data-tone="info">Read-only</span>
                  <span className="ec-pill" data-tone="off">Rented computers off</span>
                </div>
              </div>
              <p className="ec-note">
                Everything runs on this PC. Nothing is rented in the cloud or started in a container while this is off.
              </p>
            </li>
          </ul>

          <ColabLimitationBadge colab={colabFeasibility} />
        </div>
      ) : (
        <>
          <div className="ec-section" aria-label="Compute target picker">
            <div className="ec-section-head">
              <h4 className="ec-section-title">Compute Target Picker ({formatComputeConsumer(consumer)})</h4>
              <span className="ec-meta">{options.length} targets available</span>
            </div>

            <ul className="ec-list" role="radiogroup" aria-label="Compute targets">
              {options.map((opt) => {
                const selected = opt.targetId === selectedTargetId;
                const driverKind = formatComputeDriverKind(opt);
                return (
                  <li key={opt.targetId} className="ec-card" data-selected={selected ? 'true' : 'false'}>
                    <div className="ec-card-head">
                      <label className="ec-card-pick">
                        <input
                          type="radio"
                          name={`compute-target-${consumer}`}
                          checked={selected}
                          disabled={!opt.available}
                          onChange={() => onSelectTarget?.(opt.targetId)}
                        />
                        <span className="ec-card-name">{opt.displayName}</span>
                      </label>
                      <div className="ec-badges">
                        <span className="ec-pill" data-tone={driverKind.tone}>
                          {driverKind.label}
                        </span>
                        {!opt.available ? <span className="ec-pill" data-tone="bad">Unavailable</span> : null}
                      </div>
                    </div>
                    <span className="ec-meta">
                      {opt.kind === 'local'
                        ? 'Runs on this PC at no cost.'
                        : `${opt.estimatedUsdPerHour !== undefined ? `${formatUsd(opt.estimatedUsdPerHour)}/hr` : 'Rate previewed on request'}${opt.maxTtlSeconds ? ` · Max time limit ${formatDurationSeconds(opt.maxTtlSeconds)}` : ''}`}
                      {opt.reason ? ` · ${opt.reason}` : ''}
                    </span>
                  </li>
                );
              })}
            </ul>

            {selectedDriverId ? (
              <form className="ec-form-grid" onSubmit={handlePreviewSubmit} aria-label="Preview a rented computer">
                <label className="ec-field">
                  <span className="ec-label">Time limit (seconds)</span>
                  <input
                    type="number"
                    className="ec-input"
                    min={10}
                    max={selectedOption?.maxTtlSeconds ?? 7200}
                    step={30}
                    value={ttlSeconds}
                    onChange={(e) => setTtlSeconds(e.target.value)}
                    disabled={!!busy}
                  />
                </label>

                <label className="ec-field">
                  <span className="ec-label">Hard budget cap (USD)</span>
                  <input
                    type="number"
                    className="ec-input"
                    min={0.05}
                    max={500}
                    step={0.05}
                    value={budgetCapUsd}
                    onChange={(e) => setBudgetCapUsd(e.target.value)}
                    disabled={!!busy}
                  />
                </label>

                <label className="ec-field ec-field-wide">
                  <span className="ec-label">Optional allowed folders (your notes folder, SSH keys and Secret Store are always blocked)</span>
                  <input
                    type="text"
                    className="ec-input"
                    value={mountsRaw}
                    onChange={(e) => setMountsRaw(e.target.value)}
                    placeholder="Leave empty for a separate workspace, or enter folders it may use"
                    disabled={!!busy}
                  />
                </label>

                {formError ? (
                  <div className="ec-field ec-field-wide">
                    <div className="ec-banner" data-tone="danger" role="alert">
                      <span>{formError}</span>
                    </div>
                  </div>
                ) : null}

                <div className="ec-field ec-field-wide">
                  <div className="ec-actions">
                    <button type="submit" className="btn primary sm" disabled={!!busy || !onRequestPreview}>
                      <Play size={12} aria-hidden />{' '}
                      {busy === 'preview' ? 'Preparing the preview…' : 'Preview and ask for approval'}
                    </button>
                    <span className="ec-meta">
                      Nothing is rented until you approve it in the next window.
                    </span>
                  </div>
                </div>
              </form>
            ) : null}

            <ColabLimitationBadge colab={colabFeasibility} />
          </div>

          <ComputeAllocationList
            allocations={allocations}
            meteringById={meteringById}
            nowMs={nowMs}
            busy={busy}
            onStop={onStopAllocation}
            onRetryCleanup={onRetryCleanup}
            onSelectAllocation={onSelectAllocation}
            selectedAllocationId={selectedAllocationId}
          />
        </>
      )}

      <ComputeApprovalModal
        preview={pendingPreview}
        busy={busy === 'provision'}
        error={approvalError}
        nowMs={nowMs}
        onCancel={() => onCancelApproval?.()}
        onConfirm={(preview) => onConfirmApproval?.(preview)}
      />
    </section>
  );
}

export interface EphemeralComputeManagerProps {
  readonly visible?: boolean;
  readonly consumer?: ComputeConsumerKind;
  readonly selectedTargetId?: string;
  readonly onSelectTarget?: (targetId: string) => void;
  readonly selectedAllocationId?: string;
  readonly onSelectAllocation?: (allocationId: string) => void;
  readonly initialEnabled?: boolean;
  readonly initialDisabledReason?: string;
  readonly initialOptions?: readonly ComputePickerOption[];
  readonly initialAllocations?: readonly ComputeAllocationListItem[];
  readonly showEnvHint?: boolean;
  readonly fetchOnMount?: boolean;
}

/**
 * Stateful WP-7 Ephemeral Compute Manager wired to `server/compute/routes.ts`.
 * Viewing performs read-only GETs only; provisioning requires explicit preview + single-use modal confirmation.
 */
export function EphemeralComputeManager({
  visible = true,
  consumer = 'creative-studio',
  selectedTargetId: controlledTarget,
  onSelectTarget,
  selectedAllocationId,
  onSelectAllocation,
  initialEnabled = false,
  initialDisabledReason,
  initialOptions = [],
  initialAllocations = [],
  showEnvHint = false,
  fetchOnMount = initialEnabled,
}: EphemeralComputeManagerProps) {
  const [internalTarget, setInternalTarget] = useState('local');
  const [enabled, setEnabled] = useState(initialEnabled);
  const [disabledReason, setDisabledReason] = useState<string | undefined>(initialDisabledReason);
  const [options, setOptions] = useState<readonly ComputePickerOption[]>(initialOptions);
  const [allocations, setAllocations] = useState<readonly ComputeAllocationListItem[]>(initialAllocations);
  const [meteringById, setMeteringById] = useState<Record<string, ComputeUsageMeteringSnapshot>>({});
  const [colabFeasibility, setColabFeasibility] = useState<ComputeColabFeasibility>(DEFAULT_COLAB_FEASIBILITY);
  const [loading, setLoading] = useState(false);
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();
  const [pendingPreview, setPendingPreview] = useState<ComputeLeasePreview>();
  const [approvalError, setApprovalError] = useState<string>();
  const [nowMs, setNowMs] = useState(() => Date.now());

  const selectedTargetId = controlledTarget ?? internalTarget;
  const selectTarget = (id: string) => {
    setInternalTarget(id);
    onSelectTarget?.(id);
  };

  const load = useCallback(async () => {
    setLoading(true);
    try {
      const statusRes = await computeApi.getStatus();
      setEnabled(statusRes.enabled);
      setDisabledReason(statusRes.disabledReason);
      if (!statusRes.enabled) {
        setOptions([
          {
            targetId: 'local',
            kind: 'local',
            displayName: consumer === 'creative-studio' ? 'Local ComfyUI' : 'Local AI Server',
            isStandIn: false,
            available: true,
          },
        ]);
        setAllocations([]);
        setError(undefined);
        return;
      }
      if (statusRes.payload?.colabFeasibility) {
        setColabFeasibility(statusRes.payload.colabFeasibility);
      }
      const [pickerRes, allocsRes] = await Promise.all([
        computeApi.getPicker(consumer),
        computeApi.listAllocations(25),
      ]);
      setOptions(pickerRes.options);
      setAllocations(allocsRes.allocations);

      const active = allocsRes.allocations.filter((a) => ACTIVE_COMPUTE_STATES.has(a.state));
      if (active.length > 0) {
        const metered = await Promise.allSettled(
          active.map(async (a) => ({ id: a.id, res: await computeApi.getMetering(a.id) })),
        );
        const nextMeter: Record<string, ComputeUsageMeteringSnapshot> = {};
        for (const item of metered) {
          if (item.status === 'fulfilled') nextMeter[item.value.id] = item.value.res.metering;
        }
        setMeteringById(nextMeter);
      }
      setError(undefined);
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setLoading(false);
    }
  }, [consumer]);

  useEffect(() => {
    if (visible && fetchOnMount) {
      void load();
      return;
    }
    if (!fetchOnMount) {
      setEnabled(initialEnabled);
      setDisabledReason(initialDisabledReason);
      setOptions(initialOptions);
      setAllocations(initialAllocations);
      setError(undefined);
    }
  }, [visible, fetchOnMount, initialEnabled, initialDisabledReason, initialOptions, initialAllocations, load]);

  const hasActive = allocations.some((a) => ACTIVE_COMPUTE_STATES.has(a.state));
  useEffect(() => {
    if (!visible || !enabled || !hasActive) return;
    const tick = setInterval(() => setNowMs(Date.now()), 1000);
    const poll = setInterval(() => void load(), 5000);
    return () => {
      clearInterval(tick);
      clearInterval(poll);
    };
  }, [visible, enabled, hasActive, load]);

  const handleRequestPreview = async (input: ComputePreviewInput) => {
    setBusy('preview');
    setError(undefined);
    setApprovalError(undefined);
    try {
      const preview = await computeApi.previewLease(input);
      setPendingPreview(preview);
      setNowMs(Date.now());
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  const handleConfirmApproval = async (preview: ComputeLeasePreview) => {
    if (!preview.approvalProposalToken) {
      setApprovalError('The approval code is missing. Ask for a new preview.');
      return;
    }
    setBusy('provision');
    setApprovalError(undefined);
    setNotice(undefined);
    try {
      const res = await computeApi.provisionAllocation({
        driverId: preview.driverId,
        ttlSeconds: preview.ttlSeconds,
        maxDurationMs: preview.maxDurationMs,
        budgetCapUsd: preview.budgetCapUsd,
        ...(preview.projectId ? { projectId: preview.projectId } : {}),
        ...(preview.mountAllowlist.length > 0 ? { mountAllowlist: preview.mountAllowlist } : {}),
        ...(preview.spec ? { spec: preview.spec } : {}),
        approvalProposalToken: preview.approvalProposalToken,
      });
      setPendingPreview(undefined);
      onSelectAllocation?.(res.allocation.id);
      setNotice(`Provisioned ${res.allocation.driverId} allocation ${res.allocation.id} (${formatComputeAllocationState(res.allocation.state, res.allocation.displayState)}).`);
      await load();
    } catch (err) {
      setApprovalError((err as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  const handleStop = async (allocationId: string) => {
    setBusy(`stop:${allocationId}`);
    setError(undefined);
    setNotice(undefined);
    try {
      const res = await computeApi.stopAllocation(allocationId, 'Stopped by owner from Compute Picker');
      if (res.allocation.state === 'cleanup_uncertain') {
        setError(
          `Cleanup needs retry for allocation ${allocationId} — teardown could not be confirmed. Select Retry cleanup.`,
        );
      } else {
        setNotice(`Allocation ${allocationId} stopped and confirmed (${formatComputeAllocationState(res.allocation.state, res.allocation.displayState)}).`);
      }
      await load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  const handleRetryCleanup = async (allocationId: string) => {
    setBusy(`retry:${allocationId}`);
    setError(undefined);
    setNotice(undefined);
    try {
      const res = await computeApi.retryCleanup(allocationId);
      if (res.allocation.state === 'cleanup_uncertain') {
        setError(`Cleanup needs retry for ${allocationId} — teardown is still unconfirmed.`);
      } else {
        setNotice(`Confirmed teardown for ${allocationId} (${formatComputeAllocationState(res.allocation.state, res.allocation.displayState)}).`);
      }
      await load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <ComputePickerView
      enabled={enabled}
      consumer={consumer}
      disabledReason={disabledReason}
      options={options}
      allocations={allocations}
      meteringById={meteringById}
      colabFeasibility={colabFeasibility}
      selectedTargetId={selectedTargetId}
      onSelectTarget={selectTarget}
      selectedAllocationId={selectedAllocationId}
      onSelectAllocation={onSelectAllocation}
      loading={loading}
      busy={busy}
      error={error}
      notice={notice}
      nowMs={nowMs}
      pendingPreview={pendingPreview}
      approvalError={approvalError}
      showEnvHint={showEnvHint}
      onRefresh={() => void load()}
      onRequestPreview={(input) => void handleRequestPreview(input)}
      onCancelApproval={() => { setPendingPreview(undefined); setApprovalError(undefined); }}
      onConfirmApproval={(preview) => void handleConfirmApproval(preview)}
      onStopAllocation={(id) => void handleStop(id)}
      onRetryCleanup={(id) => void handleRetryCleanup(id)}
    />
  );
}
