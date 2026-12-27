import { useCallback, useEffect, useState, type FormEvent } from 'react';
import { AlertTriangle, Cpu, Play, ShieldAlert, ShieldCheck, Square } from 'lucide-react';
import type { ProfileView } from '@shared/local-profiles';
import type { ComputeLeasePreview, ComputePickerOption, ComputeUsageMeteringSnapshot } from '@shared/native-architecture-contracts';
import { approvalToken, request } from '../../api';
import { ComputeApprovalModal } from './ComputeApprovalModal';
import { formatComputeAllocationState, formatComputeDriverKind, formatComputeTaskKind, formatUsd } from './types';
import './compute.css';

export interface LocalAiComputeDescriptorView {
  readonly capabilityScope: 'standin_fixture' | 'scoped_validation_workload';
  readonly isStandIn: boolean;
  readonly executionMode: 'standin_fixture' | 'docker_local_container' | 'gcp_compute_engine';
  readonly billingBasis: 'standin_fixture' | 'local_host_zero_spend' | 'estimated_rate_with_hard_duration_cap';
  readonly label: string;
  readonly expectedOutputPath?: string;
}

export interface LocalAiComputeRunView {
  readonly id: string;
  readonly profileId?: string;
  readonly modelRef: string;
  readonly taskKind: 'benchmark' | 'batch_inference' | 'eval';
  readonly allocationId: string;
  readonly driverId: string;
  readonly operationId: string;
  readonly allocationState: string;
  readonly displayState: string;
  readonly provisionedNewAllocation: boolean;
  readonly exitCode: number;
  readonly summary: string;
  readonly resultKind?: 'validation_workload' | 'standin_fixture';
  readonly computeDescriptor?: LocalAiComputeDescriptorView;
  readonly verifiedOutputPath?: string;
  readonly verifiedOutputSha256?: string;
  readonly metering: ComputeUsageMeteringSnapshot;
  readonly artifacts: readonly {
    readonly id: string;
    readonly relativePath: string;
    readonly sha256: string;
    readonly sizeBytes: number;
    readonly mediaType: string;
    readonly verified: true;
  }[];
  readonly completedAt: string;
}

export function formatLocalAiComputeRunOutcome(run: Pick<LocalAiComputeRunView, 'resultKind' | 'computeDescriptor' | 'taskKind'>): string {
  if (run.resultKind === 'validation_workload' || run.computeDescriptor?.capabilityScope === 'scoped_validation_workload') {
    return 'Validation workload completed (verified report — not GPU model inference)';
  }
  if (run.resultKind === 'standin_fixture' || run.computeDescriptor?.isStandIn) {
    return 'Practice run finished';
  }
  return `Completed ${formatComputeTaskKind(run.taskKind)}`;
}

export interface LocalAiComputeTargetsResponse {
  readonly enabled: boolean;
  readonly targets: readonly ComputePickerOption[];
  readonly runs: readonly LocalAiComputeRunView[];
}

let localComputeApproval: string | undefined;

async function postLocalCompute<T>(url: string, body: unknown): Promise<T> {
  if (!localComputeApproval) localComputeApproval = await approvalToken();
  try {
    return await request<T>('POST', url, body, { 'x-agentic-os-approval': localComputeApproval });
  } catch (err) {
    localComputeApproval = undefined;
    throw err;
  }
}

export const localAiComputeApi = {
  targets: () => request<LocalAiComputeTargetsResponse>('GET', '/api/local/profiles/compute/targets'),
  preview: (input: {
    readonly profileId?: string;
    readonly modelRef?: string;
    readonly driverId: string;
    readonly ttlSeconds: number;
    readonly budgetCapUsd: number;
    readonly machineType?: string;
    readonly workloadTarget?: string;
    readonly spec?: Readonly<Record<string, unknown>>;
  }) => postLocalCompute<{ readonly preview: ComputeLeasePreview }>('/api/local/profiles/compute/preview', input),
  run: (input: {
    readonly profileId?: string;
    readonly modelRef?: string;
    readonly taskKind: 'benchmark' | 'batch_inference' | 'eval';
    readonly driverId: string;
    readonly ttlSeconds: number;
    readonly budgetCapUsd: number;
    readonly machineType?: string;
    readonly workloadTarget?: string;
    readonly spec?: Readonly<Record<string, unknown>>;
    readonly approvalProposalToken: string;
    readonly autoStopAfterRun?: boolean;
  }) => postLocalCompute<{ readonly run: LocalAiComputeRunView }>('/api/local/profiles/compute/run', input),
  stop: (allocationId: string, reason = 'Stopped from Local AI Cockpit') =>
    postLocalCompute<{ readonly allocation: { readonly id: string; readonly state: string; readonly displayState: string } }>(
      `/api/local/profiles/compute/${encodeURIComponent(allocationId)}/stop`,
      { reason },
    ),
};

export interface LocalAiComputeSectionProps {
  readonly visible: boolean;
  readonly profiles?: readonly ProfileView[];
}

/**
 * Gated WP-7 Ephemeral Compute consumer section for Local AI Cockpit (`LaunchProfiles.tsx`).
 * Renders nothing when `LATTICE_NATIVE_COMPUTE` is OFF so local behavior stays completely unchanged.
 * Opening or viewing performs read-only GET only; execution requires explicit preview + single-use modal approval.
 */
export function LocalAiComputeSection({ visible, profiles = [] }: LocalAiComputeSectionProps) {
  const [data, setData] = useState<LocalAiComputeTargetsResponse>();
  const [selectedTarget, setSelectedTarget] = useState('local');
  const [modelRef, setModelRef] = useState('');
  const [taskKind, setTaskKind] = useState<'benchmark' | 'batch_inference' | 'eval'>('eval');
  const [ttlSeconds, setTtlSeconds] = useState('300');
  const [budgetCapUsd, setBudgetCapUsd] = useState('1.00');
  const [autoStop, setAutoStop] = useState(true);
  const [pendingPreview, setPendingPreview] = useState<ComputeLeasePreview>();
  const [busy, setBusy] = useState<string>();
  const [error, setError] = useState<string>();
  const [notice, setNotice] = useState<string>();

  const load = useCallback(() => {
    void localAiComputeApi.targets().then(
      (res) => setData(res),
      () => setData(undefined),
    );
  }, []);

  useEffect(() => {
    if (visible) load();
  }, [visible, load]);

  if (!data?.enabled) return null;

  const remoteTargets = data.targets.filter((t) => t.kind === 'ephemeral-compute' && t.available);
  if (remoteTargets.length === 0) return null;

  const defaultModel = modelRef.trim() || profiles[0]?.profile.model || profiles[0]?.profile.name || 'local-model-eval';
  const driverId = selectedTarget.startsWith('compute:') ? selectedTarget.slice('compute:'.length) : undefined;
  const uncertainRuns = data.runs.filter((r) => r.allocationState === 'cleanup_uncertain');

  const handlePreview = (e: FormEvent) => {
    e.preventDefault();
    if (!driverId) return;
    setBusy('preview');
    setError(undefined);
    setNotice(undefined);
    void localAiComputeApi
      .preview({
        modelRef: defaultModel,
        driverId,
        ttlSeconds: Math.max(10, Math.floor(Number(ttlSeconds) || 300)),
        budgetCapUsd: Math.max(0.05, Number(budgetCapUsd) || 1),
      })
      .then((res) => setPendingPreview(res.preview))
      .catch((err) => setError((err as Error).message))
      .finally(() => setBusy(undefined));
  };

  const handleConfirm = async (preview: ComputeLeasePreview) => {
    if (!preview.approvalProposalToken) return;
    setBusy('run');
    setError(undefined);
    setNotice(undefined);
    try {
      const res = await localAiComputeApi.run({
        modelRef: defaultModel,
        taskKind,
        driverId: preview.driverId,
        ttlSeconds: preview.ttlSeconds,
        budgetCapUsd: preview.budgetCapUsd,
        ...(preview.spec ? { spec: preview.spec } : {}),
        approvalProposalToken: preview.approvalProposalToken,
        autoStopAfterRun: autoStop,
      });
      setPendingPreview(undefined);
      const outcomeLabel = formatLocalAiComputeRunOutcome(res.run);
      if (res.run.allocationState === 'cleanup_uncertain') {
        setError(
          `${outcomeLabel} on ${res.run.driverId}, but teardown of ${res.run.allocationId} could not be confirmed (Cleanup needs retry).`,
        );
      } else {
        setNotice(
          `${outcomeLabel} on ${res.run.driverId} (${res.run.artifacts.length} verified artifacts, ${formatUsd(res.run.metering.accruedUsd)} spent).`,
        );
      }
      load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  const handleStop = async (allocationId: string) => {
    setBusy(`stop:${allocationId}`);
    setError(undefined);
    setNotice(undefined);
    try {
      const res = await localAiComputeApi.stop(allocationId);
      if (res.allocation.state === 'cleanup_uncertain') {
        setError(`Cleanup needs retry for ${allocationId} — destruction was not confirmed.`);
      } else {
        setNotice(`Stopped ${allocationId} (${formatComputeAllocationState(res.allocation.state, res.allocation.displayState)}).`);
      }
      load();
    } catch (err) {
      setError((err as Error).message);
    } finally {
      setBusy(undefined);
    }
  };

  return (
    <section className="ec-section" aria-label="Local AI Cockpit Ephemeral Compute">
      <div className="ec-section-head">
        <h4 className="ec-section-title">
          <Cpu size={13} aria-hidden /> Ephemeral Compute Tasks
        </h4>
        <span className="ec-pill" data-tone="ok">0 ambient credentials</span>
      </div>

      {uncertainRuns.length > 0 ? (
        <div className="ec-banner" data-tone="danger" role="alert">
          <ShieldAlert size={15} aria-hidden />
          <span>
            <strong>Cleanup needs retry ({uncertainRuns.length}):</strong> Teardown could not be confirmed for{' '}
            {uncertainRuns.map((r) => r.allocationId).join(', ')}. Retry cleanup before assuming charges stopped.
          </span>
        </div>
      ) : null}

      {error ? (
        <div className="ec-banner" data-tone="danger" role="alert">
          <AlertTriangle size={14} aria-hidden />
          <span>{error}</span>
        </div>
      ) : null}

      {notice ? (
        <div className="ec-banner" data-tone="ok" role="status">
          <ShieldCheck size={14} aria-hidden />
          <span>{notice}</span>
        </div>
      ) : null}

      <form className="ec-form-grid" onSubmit={handlePreview}>
        <label className="ec-field">
          <span className="ec-label">Execution target</span>
          <select
            className="ec-select"
            value={selectedTarget}
            onChange={(e) => setSelectedTarget(e.target.value)}
            disabled={!!busy}
          >
            {data.targets.map((t) => {
              const driverKind = formatComputeDriverKind(t);
              const showSuffix = t.kind !== 'local' && !t.displayName.toLowerCase().includes(driverKind.label.toLowerCase());
              return (
                <option key={t.targetId} value={t.targetId} disabled={!t.available}>
                  {t.displayName}{showSuffix ? ` (${driverKind.label})` : ''}
                </option>
              );
            })}
          </select>
        </label>

        <label className="ec-field">
          <span className="ec-label">Task kind</span>
          <select
            className="ec-select"
            value={taskKind}
            onChange={(e) => setTaskKind(e.target.value as 'benchmark' | 'batch_inference' | 'eval')}
            disabled={!!busy || !driverId}
          >
            <option value="eval">Evaluation</option>
            <option value="benchmark">Benchmark</option>
            <option value="batch_inference">Batch inference</option>
          </select>
        </label>

        <label className="ec-field">
          <span className="ec-label">Model reference</span>
          <input
            type="text"
            className="ec-input"
            value={modelRef}
            onChange={(e) => setModelRef(e.target.value)}
            placeholder={defaultModel}
            disabled={!!busy || !driverId}
          />
        </label>

        <label className="ec-field">
          <span className="ec-label">Time limit (seconds)</span>
          <input
            type="number"
            className="ec-input"
            min={10}
            max={7200}
            value={ttlSeconds}
            onChange={(e) => setTtlSeconds(e.target.value)}
            disabled={!!busy || !driverId}
          />
        </label>

        <label className="ec-field">
          <span className="ec-label">Budget cap (USD)</span>
          <input
            type="number"
            className="ec-input"
            min={0.05}
            step={0.05}
            value={budgetCapUsd}
            onChange={(e) => setBudgetCapUsd(e.target.value)}
            disabled={!!busy || !driverId}
          />
        </label>

        <div className="ec-field ec-field-wide">
          <label className="ec-check">
            <input
              type="checkbox"
              checked={autoStop}
              onChange={(e) => setAutoStop(e.target.checked)}
              disabled={!!busy || !driverId}
            />
            <span>Automatically stop &amp; destroy allocation once task completes</span>
          </label>
        </div>

        <div className="ec-field ec-field-wide">
          <div className="ec-actions">
            <button type="submit" className="btn primary sm" disabled={!!busy || !driverId}>
              <Play size={12} aria-hidden /> {busy === 'preview' ? 'Previewing…' : 'Preview & approve compute run'}
            </button>
          </div>
        </div>
      </form>

      {data.runs.length > 0 ? (
        <ul className="ec-list" aria-label="Recent Local AI compute runs">
          {data.runs.slice(0, 5).map((run) => (
            <li key={run.id} className="ec-card" data-uncertain={run.allocationState === 'cleanup_uncertain' ? 'true' : 'false'}>
              <div className="ec-card-head">
                <span className="ec-card-name">{run.modelRef} ({formatComputeTaskKind(run.taskKind)})</span>
                <div className="ec-badges">
                  <span className="ec-pill" data-tone={run.allocationState === 'cleanup_uncertain' ? 'bad' : run.exitCode === 0 ? 'ok' : 'warn'}>
                    {formatComputeAllocationState(run.allocationState, run.displayState)}
                  </span>
                  <span className="ec-pill" data-tone="info">{run.artifacts.length} verified artifacts</span>
                </div>
              </div>
              <span className="ec-meta">{formatLocalAiComputeRunOutcome(run)}</span>
              <span className="ec-meta">
                Allocation <code className="ec-code">{run.allocationId}</code> · Spend {formatUsd(run.metering.accruedUsd)} / {formatUsd(run.metering.budgetCapUsd)}
                {run.verifiedOutputPath ? <> · Output <code className="ec-code">{run.verifiedOutputPath}</code></> : null}
              </span>
              {run.allocationState === 'ready' || run.allocationState === 'running' ? (
                <div className="ec-actions">
                  <button
                    type="button"
                    className="btn sm"
                    disabled={!!busy}
                    onClick={() => void handleStop(run.allocationId)}
                  >
                    <Square size={11} aria-hidden /> Stop &amp; destroy
                  </button>
                </div>
              ) : null}
            </li>
          ))}
        </ul>
      ) : null}

      <ComputeApprovalModal
        preview={pendingPreview}
        busy={busy === 'run'}
        error={error}
        confirmLabel={pendingPreview?.isStandIn ? 'Approve the practice run' : 'Approve and run the test job'}
        onCancel={() => setPendingPreview(undefined)}
        onConfirm={(p) => void handleConfirm(p)}
      />
    </section>
  );
}
