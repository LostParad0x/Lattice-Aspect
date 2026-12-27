import type {
  ComputeAllocationState,
  ComputeAllocationSummaryItem,
  ComputeConsumerKind,
  ComputeLeasePreview,
  ComputePickerOption,
  ComputeProviderCapabilities,
  ComputeStatusSummary,
  ComputeUsageMeteringSnapshot,
} from '@shared/native-architecture-contracts';

export interface ComputeColabFeasibility {
  readonly providerKey: 'google-colab';
  readonly displayName: string;
  readonly assessedAt: string;
  readonly status: 'blocked_pending_provider_api_and_tos_authorization';
  readonly evaluationDocPath: 'docs/native-architecture/COLAB-COMPUTE-EVALUATION.md';
  readonly supportsHeadlessColabAuth: false;
  readonly liveAutomationImplemented: false;
  readonly remoteInfraDeployed: false;
  readonly requiresExplicitProviderApiAndTosAuth: true;
  readonly blocksGenericComputeProviderInterface: false;
  readonly rationale: string;
  readonly unblockedPath: string;
  readonly requiredPreconditionsForFutureSupport: readonly string[];
}

export const DEFAULT_COLAB_FEASIBILITY: ComputeColabFeasibility = {
  providerKey: 'google-colab',
  displayName: 'Google Colab — Blocked',
  assessedAt: '2026-12-06',
  status: 'blocked_pending_provider_api_and_tos_authorization',
  evaluationDocPath: 'docs/native-architecture/COLAB-COMPUTE-EVALUATION.md',
  supportsHeadlessColabAuth: false,
  liveAutomationImplemented: false,
  remoteInfraDeployed: false,
  requiresExplicitProviderApiAndTosAuth: true,
  blocksGenericComputeProviderInterface: false,
  rationale:
    'Google doesn’t offer an approved way for an app like this to run Colab by itself. '
    + 'Lattice Aspect won’t get around that by automating your sign-in, your browser or CAPTCHAs.',
  unblockedPath:
    'The generic ComputeAllocationProvider interface remains unblocked via sanctioned independent providers and the local stand-in fixture.',
  requiredPreconditionsForFutureSupport: [
    'Official non-interactive provider API with documented programmatic lease and teardown lifecycle',
    'Explicit provider Terms-of-Service authorization permitting headless automation from a local tool',
    'Owner-scoped ephemeral credentials with no access to your notes folder, SSH keys or secret store',
    'Deterministic remote teardown confirmation to avoid untracked billable runtimes',
  ],
};

export interface ComputeStatusPayload {
  readonly status: ComputeStatusSummary;
  readonly providers: readonly ComputeProviderCapabilities[];
  readonly colabFeasibility: ComputeColabFeasibility;
  readonly activeTimerCount: number;
}

export interface ComputeStatusResult {
  readonly enabled: boolean;
  readonly disabledReason?: string;
  readonly payload?: ComputeStatusPayload;
}

export interface ComputePickerResponse {
  readonly consumer: ComputeConsumerKind;
  readonly options: readonly ComputePickerOption[];
}

export interface ComputeAllocationListItem extends ComputeAllocationSummaryItem {
  readonly displayState: string;
}

export interface ComputePreviewInput {
  readonly driverId: string;
  readonly ttlSeconds: number;
  readonly maxDurationMs?: number;
  readonly budgetCapUsd: number;
  readonly projectId?: string;
  readonly mountAllowlist?: readonly string[];
  readonly spec?: Readonly<Record<string, unknown>>;
}

export interface ComputeProvisionInput extends ComputePreviewInput {
  readonly approvalProposalToken: string;
}

export interface ComputeProvisionResponse {
  readonly allocation: ComputeAllocationListItem & {
    readonly createdAt: string;
  };
  readonly metering: ComputeUsageMeteringSnapshot;
}

export interface ComputeStopResponse {
  readonly allocation: {
    readonly id: string;
    readonly driverId: string;
    readonly state: ComputeAllocationState;
    readonly displayState: string;
    readonly updatedAt: string;
  };
}

export interface ComputeConsumerArtifactSummary {
  readonly id: string;
  readonly relativePath: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly mediaType: string;
  readonly verified: boolean;
}

export interface ComputeConsumerRunResponse {
  readonly job: {
    readonly allocationId: string;
    readonly operationId: string;
    readonly exitCode: number;
    readonly summary: string;
  };
  readonly artifacts: readonly ComputeConsumerArtifactSummary[];
  readonly metering: ComputeUsageMeteringSnapshot;
}

export const ACTIVE_COMPUTE_STATES: ReadonlySet<ComputeAllocationState> = new Set([
  'requested',
  'awaiting_owner_auth',
  'provisioning',
  'ready',
  'running',
  'suspended',
]);

export function formatDurationSeconds(totalSeconds: number): string {
  const s = Math.max(0, Math.floor(totalSeconds));
  const hrs = Math.floor(s / 3600);
  const mins = Math.floor((s % 3600) / 60);
  const secs = s % 60;
  if (hrs > 0) return `${hrs}h ${mins}m ${secs}s`;
  if (mins > 0) return `${mins}m ${secs}s`;
  return `${secs}s`;
}

export function formatUsd(amount: number): string {
  if (!Number.isFinite(amount)) return '$0.00';
  return `$${amount.toFixed(amount < 0.01 && amount > 0 ? 4 : 2)}`;
}

export function formatComputeAllocationState(
  state: ComputeAllocationState | string,
  fallbackDisplayState?: string,
): string {
  switch (state) {
    case 'requested': return 'Requested';
    case 'awaiting_owner_auth': return 'Awaiting owner approval';
    case 'provisioning': return 'Provisioning';
    case 'ready': return 'Ready';
    case 'running': return 'Running';
    case 'suspended': return 'Suspended';
    case 'cleaning': return 'Cleaning up';
    case 'cleaned': return 'Cleaned up';
    case 'cleanup_uncertain': return 'Cleanup needs retry';
    default: {
      const text = (fallbackDisplayState ?? state).trim();
      if (/cleanup[_\s-]?uncertain/i.test(text)) return 'Cleanup needs retry';
      return text.replace(/_/g, ' ');
    }
  }
}

export function formatComputeConsumer(consumer: ComputeConsumerKind): string {
  return consumer === 'creative-studio' ? 'Creative Studio' : 'Local AI Cockpit';
}

export function formatComputeTaskKind(taskKind: 'benchmark' | 'batch_inference' | 'eval'): string {
  switch (taskKind) {
    case 'eval': return 'Evaluation';
    case 'benchmark': return 'Benchmark';
    case 'batch_inference': return 'Batch inference';
  }
}

export interface ComputeDriverKindDisplay {
  readonly label: string;
  readonly tone: 'ok' | 'info' | 'accent' | 'warn';
}

/**
 * Surfaces compute driver kinds truthfully across picker cards, modals, and overview tables:
 * Stand-In Fixture, Local Docker (Configured, Inert), GCP Compute Engine (Configured, Inert),
 * Google Colab — Blocked, or Local.
 */
export function formatComputeDriverKind(driver: {
  readonly driverId?: string;
  readonly kind?: 'local' | 'ephemeral-compute';
  readonly isStandIn?: boolean;
  readonly displayName?: string;
}): ComputeDriverKindDisplay {
  if (driver.kind === 'local') {
    return { label: 'Local', tone: 'ok' };
  }
  const haystack = `${driver.driverId ?? ''} ${driver.displayName ?? ''}`.toLowerCase();
  if (haystack.includes('colab')) {
    return { label: 'Google Colab — Blocked', tone: 'warn' };
  }
  if (haystack.includes('docker')) {
    return { label: 'Local Docker (Configured, Inert)', tone: 'info' };
  }
  if (haystack.includes('gcp') || haystack.includes('google-cloud') || haystack.includes('compute-engine') || haystack.includes('gce')) {
    return { label: 'GCP Compute Engine (Configured, Inert)', tone: 'info' };
  }
  if (driver.isStandIn || haystack.includes('fixture') || haystack.includes('stand-in')) {
    return { label: 'Stand-In Fixture', tone: 'info' };
  }
  return { label: 'Compute Driver', tone: 'accent' };
}

export function formatComputeSpecEntry(key: string, value: unknown): string {
  const rawVal = String(value);
  if (key === 'consumer') {
    const label = rawVal === 'creative-studio' ? 'Creative Studio' : rawVal === 'local-ai-cockpit' ? 'Local AI Cockpit' : rawVal;
    return `Consumer: ${label}`;
  }
  if (key === 'recipeId' || key === 'recipe') return `Recipe: ${rawVal}`;
  if (key === 'modelRef') return `Model: ${rawVal}`;
  if (key === 'taskKind') {
    const label = rawVal === 'batch_inference' ? 'Batch inference' : rawVal === 'eval' ? 'Evaluation' : rawVal === 'benchmark' ? 'Benchmark' : rawVal;
    return `Task: ${label}`;
  }
  return `${key.replace(/([a-z])([A-Z])/g, '$1 $2').replace(/_/g, ' ')}: ${rawVal}`;
}

export type { ComputeLeasePreview, ComputePickerOption, ComputeUsageMeteringSnapshot };
