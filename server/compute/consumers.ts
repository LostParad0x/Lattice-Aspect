import { createHash } from 'node:crypto';
import type {
  ComputeAllocationSummaryItem,
  ComputeBillingBasis,
  ComputeConsumerKind,
  ComputeLeasePreview,
  ComputePickerOption,
  ComputeProviderCapabilities,
  ComputeProviderKind,
  ComputeUsageMeteringSnapshot,
} from '../../shared/native-architecture-contracts.js';
import type { ComputeAllocationRecord } from '../../shared/runtime-contract-v2.js';
import {
  ComputeAllocationError,
  formatComputeAllocationStateLabel,
  type ComputeAllocationManager,
  type ComputeJobExecutionResult,
  type PulledComputeArtifact,
} from './manager.js';
import {
  validatePinnedImage,
  type ComputeStagedBundleFile,
} from './providers/docker-provider.js';

export type ComputeConsumerCapabilityScope = 'standin_fixture' | 'scoped_validation_workload';

export type ComputeConsumerResultKind = 'validation_workload' | 'standin_fixture';

export interface ComputeConsumerVerifiedOutput {
  readonly relativePath: string;
  readonly sha256: string;
  readonly sizeBytes: number;
}

/**
 * Thrown fail-closed when a consumer workload exits cleanly but its expected output artifact
 * (`creative-manifest.json`, `local-ai-report.json`, or stand-in fixture JSON) is missing,
 * empty, fails SHA-256 verification, or is malformed JSON.
 */
export class ComputeConsumerArtifactError extends Error {
  readonly code = 'ARTIFACT_VERIFICATION_FAILED' as const;
  readonly expectedOutputPath: string;

  constructor(message: string, expectedOutputPath: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'ComputeConsumerArtifactError';
    this.expectedOutputPath = expectedOutputPath;
  }
}

export interface ComputeConsumerBridgeOptions {
  readonly enabled: () => boolean;
  readonly getManager: () => ComputeAllocationManager | undefined;
}

export interface CreativeStudioComputePreviewRequest {
  readonly driverId: string;
  readonly recipeId: string;
  readonly ttlSeconds: number;
  readonly budgetCapUsd: number;
  readonly mountAllowlist?: readonly string[];
  readonly projectId?: string;
  /** Explicit owner-configured pinned image digest (`<repo>@sha256:<64-hex>`) required for Docker allocations. */
  readonly image?: string;
  /** Explicit owner-configured cloud machine tier (e.g. `e2-micro`) for GCP allocations. */
  readonly machineType?: string;
  /** Explicit owner-configured workload target identifier (e.g. GCP target profile). */
  readonly workloadTarget?: string;
  /** Optional raw workload spec (normalized into `{ consumer, recipeId, image?, machineType?, workloadTarget? }`). */
  readonly spec?: Readonly<Record<string, unknown>>;
}

export interface CreativeStudioComputeRunRequest {
  readonly allocationId: string;
  readonly operationId: string;
  readonly recipeId: string;
  readonly promptSummary: string;
  readonly timeoutSeconds?: number;
}

export interface CreativeStudioGatedComputeRequest {
  readonly operationId: string;
  readonly recipeId: string;
  readonly promptSummary: string;
  readonly timeoutSeconds?: number;
  /** Reuse an already-provisioned active allocation, OR provision on demand with a single-use approval token. */
  readonly allocationId?: string;
  readonly driverId?: string;
  readonly ttlSeconds?: number;
  readonly budgetCapUsd?: number;
  readonly mountAllowlist?: readonly string[];
  readonly projectId?: string;
  readonly image?: string;
  readonly machineType?: string;
  readonly workloadTarget?: string;
  readonly spec?: Readonly<Record<string, unknown>>;
  readonly requestedBySessionId?: string;
  readonly ownerApprovalId?: string;
  readonly approvalProposalToken?: string;
  readonly autoStopAfterRun?: boolean;
}

export interface LocalAiCockpitComputePreviewRequest {
  readonly driverId: string;
  readonly modelRef: string;
  readonly ttlSeconds: number;
  readonly budgetCapUsd: number;
  readonly mountAllowlist?: readonly string[];
  readonly projectId?: string;
  /** Explicit owner-configured pinned image digest (`<repo>@sha256:<64-hex>`) required for Docker allocations. */
  readonly image?: string;
  /** Explicit owner-configured cloud machine tier (e.g. `e2-micro`) for GCP allocations. */
  readonly machineType?: string;
  /** Explicit owner-configured workload target identifier (e.g. GCP target profile). */
  readonly workloadTarget?: string;
  /** Optional raw workload spec (normalized into `{ consumer, modelRef, image?, machineType?, workloadTarget? }`). */
  readonly spec?: Readonly<Record<string, unknown>>;
}

export interface LocalAiCockpitComputeRunRequest {
  readonly allocationId: string;
  readonly operationId: string;
  readonly modelRef: string;
  readonly taskKind: 'benchmark' | 'batch_inference' | 'eval';
  readonly timeoutSeconds?: number;
}

export interface LocalAiCockpitGatedComputeRequest {
  readonly operationId: string;
  readonly modelRef: string;
  readonly taskKind: 'benchmark' | 'batch_inference' | 'eval';
  readonly timeoutSeconds?: number;
  /** Reuse an already-provisioned active allocation, OR provision on demand with a single-use approval token. */
  readonly allocationId?: string;
  readonly driverId?: string;
  readonly ttlSeconds?: number;
  readonly budgetCapUsd?: number;
  readonly mountAllowlist?: readonly string[];
  readonly projectId?: string;
  readonly image?: string;
  readonly machineType?: string;
  readonly workloadTarget?: string;
  readonly spec?: Readonly<Record<string, unknown>>;
  readonly requestedBySessionId?: string;
  readonly ownerApprovalId?: string;
  readonly approvalProposalToken?: string;
  readonly autoStopAfterRun?: boolean;
}

export interface ComputeConsumerJobDescriptor {
  readonly consumer: ComputeConsumerKind;
  readonly driverId: string;
  readonly providerKind: ComputeProviderKind;
  readonly executionMode: 'standin_fixture' | 'docker_local_container' | 'gcp_compute_engine';
  readonly capabilityScope: ComputeConsumerCapabilityScope;
  readonly isStandIn: boolean;
  readonly billingBasis: ComputeBillingBasis;
  readonly label: string;
  readonly command: string;
  readonly args: readonly string[];
  readonly expectedOutputPath?: string;
}

export interface ComputeConsumerRunResult {
  readonly job: ComputeJobExecutionResult;
  readonly artifacts: readonly PulledComputeArtifact[];
  readonly metering: ComputeUsageMeteringSnapshot;
  readonly descriptor: ComputeConsumerJobDescriptor;
  readonly resultKind: ComputeConsumerResultKind;
  readonly verifiedOutput?: ComputeConsumerVerifiedOutput;
}

export interface ComputeConsumerGatedRunResult extends ComputeConsumerRunResult {
  readonly allocation: ComputeAllocationRecord;
  readonly displayState: string;
  readonly provisionedNewAllocation: boolean;
}

export interface CreativeStudioComputeHook {
  isEnabled(): boolean;
  listTargets(): Promise<ComputePickerOption[]>;
  listAllocations(limit?: number): readonly ComputeAllocationSummaryItem[];
  previewGenerationCompute(req: CreativeStudioComputePreviewRequest): Promise<ComputeLeasePreview>;
  runRecipeOnAllocation(req: CreativeStudioComputeRunRequest): Promise<ComputeConsumerRunResult>;
  provisionAndRunRecipe(req: CreativeStudioGatedComputeRequest): Promise<ComputeConsumerGatedRunResult>;
  stopAllocation(allocationId: string, reason?: string): Promise<ComputeAllocationRecord>;
}

export interface LocalAiCockpitComputeHook {
  isEnabled(): boolean;
  listTargets(): Promise<ComputePickerOption[]>;
  listAllocations(limit?: number): readonly ComputeAllocationSummaryItem[];
  previewInferenceCompute(req: LocalAiCockpitComputePreviewRequest): Promise<ComputeLeasePreview>;
  runInferenceTaskOnAllocation(req: LocalAiCockpitComputeRunRequest): Promise<ComputeConsumerRunResult>;
  provisionAndRunInferenceTask(req: LocalAiCockpitGatedComputeRequest): Promise<ComputeConsumerGatedRunResult>;
  stopAllocation(allocationId: string, reason?: string): Promise<ComputeAllocationRecord>;
}

const SAFE_GCP_MACHINE_TYPE_PATTERN = /^[a-z][a-z0-9-]{1,62}$/;

/**
 * Audited self-contained POSIX-sh scoped validation workload for Creative Studio.
 * Runs strictly offline inside `/workspace/in` with zero host credentials, verifies the staged
 * recipe input manifest, and writes a verified JSON manifest to `/workspace/out/creative-manifest.json`.
 * Truthfully scoped as `scoped_validation_workload` (distinct from full GPU image/video inference).
 */
export const CREATIVE_STUDIO_VALIDATION_SCRIPT = [
  '#!/bin/sh',
  'set -eu',
  'IN_DIR="${LATTICE_WORKSPACE_IN:-/workspace/in}"',
  'OUT_DIR="${LATTICE_WORKSPACE_OUT:-/workspace/out}"',
  'INPUT_FILE="${IN_DIR}/creative-studio/input-manifest.json"',
  'OUTPUT_FILE="${OUT_DIR}/creative-manifest.json"',
  'if [ "${LATTICE_AMBIENT_CREDENTIALS_MOUNTED:-}" != "0" ]; then',
  '  echo "Refusing execution: ambient_credentials_mounted != 0" >&2',
  '  exit 2',
  'fi',
  'if [ ! -f "$INPUT_FILE" ]; then',
  '  echo "Missing staged Creative Studio input manifest: $INPUT_FILE" >&2',
  '  exit 3',
  'fi',
  'mkdir -p "$OUT_DIR"',
  'INPUT_BYTES=$(wc -c < "$INPUT_FILE" | tr -d "[:space:]")',
  'COMPLETED_AT=$(date -u +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || echo "unknown")',
  'INPUT_PAYLOAD=$(cat "$INPUT_FILE")',
  'printf \'{"schemaVersion":1,"consumer":"creative-studio","capabilityScope":"scoped_validation_workload","status":"validated","isStandIn":false,"ambientCredentialsMounted":0,"inputBytes":%s,"completedAt":"%s","input":%s}\\n\' "$INPUT_BYTES" "$COMPLETED_AT" "$INPUT_PAYLOAD" > "$OUTPUT_FILE"',
  'printf \'Creative Studio scoped validation manifest written: %s (%s input bytes)\\n\' "$OUTPUT_FILE" "$INPUT_BYTES"',
  '',
].join('\n');

/**
 * Audited self-contained POSIX-sh scoped validation workload for Local AI Cockpit.
 * Runs strictly offline inside `/workspace/in` with zero host credentials, verifies the staged
 * benchmark/eval task payload, and writes a verified JSON report to `/workspace/out/local-ai-report.json`.
 * Truthfully scoped as `scoped_validation_workload` (distinct from full GPU model inference).
 */
export const LOCAL_AI_VALIDATION_SCRIPT = [
  '#!/bin/sh',
  'set -eu',
  'IN_DIR="${LATTICE_WORKSPACE_IN:-/workspace/in}"',
  'OUT_DIR="${LATTICE_WORKSPACE_OUT:-/workspace/out}"',
  'INPUT_FILE="${IN_DIR}/local-ai/input-task.json"',
  'OUTPUT_FILE="${OUT_DIR}/local-ai-report.json"',
  'if [ "${LATTICE_AMBIENT_CREDENTIALS_MOUNTED:-}" != "0" ]; then',
  '  echo "Refusing execution: ambient_credentials_mounted != 0" >&2',
  '  exit 2',
  'fi',
  'if [ ! -f "$INPUT_FILE" ]; then',
  '  echo "Missing staged Local AI input task: $INPUT_FILE" >&2',
  '  exit 3',
  'fi',
  'mkdir -p "$OUT_DIR"',
  'INPUT_BYTES=$(wc -c < "$INPUT_FILE" | tr -d "[:space:]")',
  'COMPLETED_AT=$(date -u +"%Y-%m-%dT%H:%M:%SZ" 2>/dev/null || echo "unknown")',
  'INPUT_PAYLOAD=$(cat "$INPUT_FILE")',
  'printf \'{"schemaVersion":1,"consumer":"local-ai-cockpit","capabilityScope":"scoped_validation_workload","status":"validated","isStandIn":false,"ambientCredentialsMounted":0,"inputBytes":%s,"completedAt":"%s","input":%s}\\n\' "$INPUT_BYTES" "$COMPLETED_AT" "$INPUT_PAYLOAD" > "$OUTPUT_FILE"',
  'printf \'Local AI Cockpit scoped validation report written: %s (%s input bytes)\\n\' "$OUTPUT_FILE" "$INPUT_BYTES"',
  '',
].join('\n');

function makeStagedUtf8File(relativePath: string, contentUtf8: string): ComputeStagedBundleFile {
  const buf = Buffer.from(contentUtf8, 'utf8');
  return {
    relativePath,
    sha256: createHash('sha256').update(buf).digest('hex'),
    sizeBytes: buf.byteLength,
    contentBase64: buf.toString('base64'),
  };
}

function cleanShortToken(value: string, label: string): string {
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > 200 || /[\0\r\n]/.test(trimmed)) {
    throw new ComputeAllocationError('INVALID_INPUT', `${label} must be a non-empty single-line identifier`);
  }
  return trimmed;
}

function resolveOptionalStringField(
  direct: string | undefined,
  fromSpec: unknown,
  label: string,
): string | undefined {
  const cleanDirect = typeof direct === 'string' && direct.trim() ? direct.trim() : undefined;
  const cleanSpec = typeof fromSpec === 'string' && fromSpec.trim() ? fromSpec.trim() : undefined;
  if (cleanDirect && cleanSpec && cleanDirect !== cleanSpec) {
    throw new ComputeAllocationError(
      'INVALID_INPUT',
      `Conflicting ${label} values provided between top-level field and spec.${label}`,
    );
  }
  return cleanDirect ?? cleanSpec;
}

async function resolveProviderMeta(
  manager: ComputeAllocationManager,
  driverId: string,
): Promise<ComputeProviderCapabilities | undefined> {
  const cleanDriver = driverId.trim();
  const fresh = (await manager.listProviderCapabilities()).find((c) => c.driverId === cleanDriver);
  if (fresh) {
    return fresh;
  }
  return manager.listCachedProviderCapabilities().find((c) => c.driverId === cleanDriver);
}

function assertProviderExecutionReady(
  providerMeta: ComputeProviderCapabilities | undefined,
  driverId: string,
): void {
  if (providerMeta && !providerMeta.isStandIn && providerMeta.executionReady === false) {
    throw new ComputeAllocationError(
      'PROVIDER_UNAVAILABLE',
      providerMeta.executionReadyReason?.trim()
        || `Compute provider '${driverId}' is lifecycle-only without a ready execution channel (executionReady=false)`,
    );
  }
}

function normalizeArtifactRelPath(relativePath: string): string {
  return relativePath.replace(/\\/g, '/').replace(/^\/+/, '');
}

/**
 * Verifies fail-closed that the expected output artifact (`creative-manifest.json` for Creative Studio,
 * `local-ai-report.json` for Local AI Cockpit, or fixture JSON for stand-in) is actually present,
 * non-empty, SHA-256 verified against its raw bytes, and parses as a valid JSON object.
 */
function verifyExpectedConsumerOutputArtifact(
  descriptor: ComputeConsumerJobDescriptor,
  operationId: string,
  artifacts: readonly PulledComputeArtifact[],
): ComputeConsumerVerifiedOutput {
  const expectedPath = descriptor.isStandIn
    ? `reports/${operationId}-result.json`
    : (descriptor.expectedOutputPath ?? (descriptor.consumer === 'creative-studio' ? 'creative-manifest.json' : 'local-ai-report.json'));

  const target = descriptor.isStandIn
    ? (
        artifacts.find((art) => normalizeArtifactRelPath(art.record.relativePath) === expectedPath)
        ?? artifacts.find((art) => normalizeArtifactRelPath(art.record.relativePath).toLowerCase().endsWith('.json'))
      )
    : artifacts.find((art) => normalizeArtifactRelPath(art.record.relativePath) === expectedPath);

  if (!target) {
    throw new ComputeConsumerArtifactError(
      `Expected output artifact '${expectedPath}' is missing from ${descriptor.driverId} run ${operationId}`,
      expectedPath,
    );
  }

  if (!Buffer.isBuffer(target.bytes) || target.bytes.byteLength === 0) {
    throw new ComputeConsumerArtifactError(
      `Expected output artifact '${target.record.relativePath}' is empty`,
      expectedPath,
    );
  }

  const declaredSha = typeof target.record.sha256 === 'string' ? target.record.sha256.trim().toLowerCase() : '';
  const computedSha = createHash('sha256').update(target.bytes).digest('hex');
  if (!/^[a-f0-9]{64}$/.test(declaredSha) || declaredSha !== computedSha) {
    throw new ComputeConsumerArtifactError(
      `SHA-256 verification failed for expected output artifact '${target.record.relativePath}'`,
      expectedPath,
    );
  }

  let parsed: unknown;
  try {
    parsed = JSON.parse(target.bytes.toString('utf8'));
  } catch (parseErr) {
    throw new ComputeConsumerArtifactError(
      `Expected output artifact '${target.record.relativePath}' is malformed JSON`,
      expectedPath,
      parseErr,
    );
  }

  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new ComputeConsumerArtifactError(
      `Expected output artifact '${target.record.relativePath}' must contain a JSON object`,
      expectedPath,
    );
  }

  return {
    relativePath: target.record.relativePath,
    sha256: computedSha,
    sizeBytes: target.bytes.byteLength,
  };
}

async function buildNormalizedConsumerLeaseSpec(
  manager: ComputeAllocationManager,
  params: {
    readonly driverId: string;
    readonly consumer: ComputeConsumerKind;
    readonly recipeId?: string;
    readonly modelRef?: string;
    readonly image?: string;
    readonly machineType?: string;
    readonly workloadTarget?: string;
    readonly spec?: Readonly<Record<string, unknown>>;
  },
): Promise<Readonly<Record<string, unknown>>> {
  const providerMeta = await resolveProviderMeta(manager, params.driverId);
  assertProviderExecutionReady(providerMeta, params.driverId);

  const rawImage = resolveOptionalStringField(params.image, params.spec?.image, 'image');
  const rawMachineType = resolveOptionalStringField(params.machineType, params.spec?.machineType, 'machineType');
  const rawWorkloadTarget = resolveOptionalStringField(params.workloadTarget, params.spec?.workloadTarget, 'workloadTarget');

  let normalizedImage: string | undefined;
  let normalizedMachineType: string | undefined;
  let normalizedWorkloadTarget: string | undefined;

  if (providerMeta?.providerKind === 'docker_local' && !providerMeta.isStandIn) {
    const approvedImages = new Set<string>();
    let trustedDefaultImage: string | undefined;
    if (typeof providerMeta.defaultImage === 'string' && providerMeta.defaultImage.trim()) {
      trustedDefaultImage = validatePinnedImage(providerMeta.defaultImage);
      approvedImages.add(trustedDefaultImage);
    }
    if (Array.isArray(providerMeta.allowedImages)) {
      for (const entry of providerMeta.allowedImages) {
        if (typeof entry === 'string' && entry.trim()) {
          approvedImages.add(validatePinnedImage(entry));
        }
      }
    }

    if (rawImage) {
      const candidate = validatePinnedImage(rawImage);
      if (approvedImages.size > 0 && !approvedImages.has(candidate)) {
        throw new ComputeAllocationError(
          'OWNER_APPROVAL_DENIED',
          `Refusing Docker image override '${candidate}' for driver '${params.driverId}': image is not in the owner-approved pinned digest set`,
        );
      }
      normalizedImage = candidate;
    } else if (trustedDefaultImage) {
      normalizedImage = trustedDefaultImage;
    } else if (approvedImages.size === 1) {
      normalizedImage = [...approvedImages][0];
    } else {
      throw new ComputeAllocationError(
        'INVALID_INPUT',
        `${params.consumer} on Docker driver '${params.driverId}' requires an owner-configured defaultImage or an explicit approved pinned image digest (<repo>@sha256:<64-hex>)`,
      );
    }
  } else if (rawImage) {
    normalizedImage = validatePinnedImage(rawImage);
  }

  if (providerMeta?.providerKind === 'gcp_cloud' && !providerMeta.isStandIn) {
    const allowedMachineTypes = new Set<string>();
    let trustedDefaultMachineType: string | undefined;
    if (typeof providerMeta.defaultMachineType === 'string' && providerMeta.defaultMachineType.trim()) {
      const cleanDefault = cleanShortToken(providerMeta.defaultMachineType, 'defaultMachineType');
      if (!SAFE_GCP_MACHINE_TYPE_PATTERN.test(cleanDefault)) {
        throw new ComputeAllocationError('INVALID_INPUT', `Invalid provider defaultMachineType: ${cleanDefault}`);
      }
      trustedDefaultMachineType = cleanDefault;
      allowedMachineTypes.add(cleanDefault);
    }
    if (Array.isArray(providerMeta.allowedMachineTypes)) {
      for (const entry of providerMeta.allowedMachineTypes) {
        if (typeof entry === 'string' && entry.trim()) {
          const cleanTier = cleanShortToken(entry, 'allowedMachineTypes');
          if (SAFE_GCP_MACHINE_TYPE_PATTERN.test(cleanTier)) {
            allowedMachineTypes.add(cleanTier);
          }
        }
      }
    }

    if (rawMachineType) {
      const cleanMachine = cleanShortToken(rawMachineType, 'machineType');
      if (!SAFE_GCP_MACHINE_TYPE_PATTERN.test(cleanMachine)) {
        throw new ComputeAllocationError('INVALID_INPUT', `Invalid compute machineType: ${cleanMachine}`);
      }
      if (allowedMachineTypes.size > 0 && !allowedMachineTypes.has(cleanMachine)) {
        throw new ComputeAllocationError(
          'OWNER_APPROVAL_DENIED',
          `Refusing GCP machineType '${cleanMachine}' for driver '${params.driverId}': not in owner-approved machine tiers (${[...allowedMachineTypes].join(', ')})`,
        );
      }
      normalizedMachineType = cleanMachine;
    } else if (trustedDefaultMachineType) {
      normalizedMachineType = trustedDefaultMachineType;
    } else if (!rawWorkloadTarget) {
      throw new ComputeAllocationError(
        'INVALID_INPUT',
        `${params.consumer} on GCP driver '${params.driverId}' requires an owner-configured defaultMachineType or an explicit machineType/workloadTarget`,
      );
    }
  } else if (rawMachineType) {
    const cleanMachine = cleanShortToken(rawMachineType, 'machineType');
    if (!SAFE_GCP_MACHINE_TYPE_PATTERN.test(cleanMachine)) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid compute machineType: ${cleanMachine}`);
    }
    normalizedMachineType = cleanMachine;
  }

  if (rawWorkloadTarget) {
    normalizedWorkloadTarget = cleanShortToken(rawWorkloadTarget, 'workloadTarget');
  }

  return {
    consumer: params.consumer,
    ...(params.recipeId !== undefined ? { recipeId: params.recipeId } : {}),
    ...(params.modelRef !== undefined ? { modelRef: params.modelRef } : {}),
    ...(normalizedImage !== undefined ? { image: normalizedImage } : {}),
    ...(normalizedMachineType !== undefined ? { machineType: normalizedMachineType } : {}),
    ...(normalizedWorkloadTarget !== undefined ? { workloadTarget: normalizedWorkloadTarget } : {}),
  };
}

/**
 * Builds truthful consumer job descriptors distinguishing stand-in fixture outputs from
 * real local Docker (`docker_local`) and sanctioned GCP Compute Engine (`gcp_cloud`)
 * self-contained POSIX-sh scoped validation workloads.
 */
export function buildConsumerJobDescriptor(params: {
  readonly consumer: ComputeConsumerKind;
  readonly driverId: string;
  readonly providerKind: ComputeProviderKind;
  readonly isStandIn: boolean;
  readonly billingBasis: ComputeBillingBasis;
  readonly workloadArgs: readonly string[];
}): ComputeConsumerJobDescriptor {
  const isStudio = params.consumer === 'creative-studio';
  const scriptPath = isStudio
    ? '/workspace/in/creative-studio/run-validation.sh'
    : '/workspace/in/local-ai/run-validation.sh';
  const expectedOutputPath = isStudio ? 'creative-manifest.json' : 'local-ai-report.json';

  if (params.providerKind === 'docker_local' && !params.isStandIn) {
    return {
      consumer: params.consumer,
      driverId: params.driverId,
      providerKind: 'docker_local',
      executionMode: 'docker_local_container',
      capabilityScope: 'scoped_validation_workload',
      isStandIn: false,
      billingBasis: params.billingBasis,
      label: 'Real local Docker scoped validation workload (--network=none, --read-only, --pull=never, $0.00 cloud spend; distinct from full GPU inference)',
      command: '/bin/sh',
      args: [scriptPath, ...params.workloadArgs],
      expectedOutputPath,
    };
  }
  if (params.providerKind === 'gcp_cloud' && !params.isStandIn) {
    return {
      consumer: params.consumer,
      driverId: params.driverId,
      providerKind: 'gcp_cloud',
      executionMode: 'gcp_compute_engine',
      capabilityScope: 'scoped_validation_workload',
      isStandIn: false,
      billingBasis: params.billingBasis,
      label: 'Real Google Cloud Compute Engine scoped validation workload (GCE v1 API, maxRunDuration DELETE, estimated rate; distinct from full GPU inference)',
      command: '/bin/sh',
      args: [scriptPath, ...params.workloadArgs],
      expectedOutputPath,
    };
  }
  return {
    consumer: params.consumer,
    driverId: params.driverId,
    providerKind: 'fixture',
    executionMode: 'standin_fixture',
    capabilityScope: 'standin_fixture',
    isStandIn: true,
    billingBasis: 'standin_fixture',
    label: 'Stand-in fixture execution (simulated local output; zero real container, cloud compute, or real inference)',
    command: isStudio ? 'lattice-studio-runner' : 'lattice-local-ai-runner',
    args: [...params.workloadArgs],
  };
}

/**
 * Default-OFF consumer bridge connecting Creative Studio and Local AI Cockpit to WP-7
 * `ComputeAllocationManager` when `LATTICE_NATIVE_COMPUTE` is explicitly enabled.
 *
 * When OFF (default in both v1 and v2):
 * - Exposes only the local target in `listTargets()`.
 * - Refuses every preview, run, or teardown request fail-closed with `PROVIDER_UNAVAILABLE`.
 */
export class ComputeConsumerBridge {
  private readonly enabledFn: () => boolean;
  private readonly getManagerFn: () => ComputeAllocationManager | undefined;

  constructor(options: ComputeConsumerBridgeOptions) {
    this.enabledFn = options.enabled;
    this.getManagerFn = options.getManager;
  }

  isEnabled(): boolean {
    return this.enabledFn() && this.getManagerFn() !== undefined;
  }

  private requireManager(): ComputeAllocationManager {
    if (!this.enabledFn()) {
      throw new ComputeAllocationError(
        'PROVIDER_UNAVAILABLE',
        'Ephemeral compute is switched off (LATTICE_NATIVE_COMPUTE is off)',
      );
    }
    const manager = this.getManagerFn();
    if (!manager) {
      throw new ComputeAllocationError(
        'PROVIDER_UNAVAILABLE',
        'Ephemeral compute manager is not active',
      );
    }
    return manager;
  }

  async listComputeOptions(consumer: ComputeConsumerKind): Promise<ComputePickerOption[]> {
    const localOption: ComputePickerOption = {
      targetId: 'local',
      kind: 'local',
      displayName: consumer === 'creative-studio' ? 'Local ComfyUI' : 'Local AI Server',
      isStandIn: false,
      available: true,
    };

    if (!this.isEnabled()) {
      return [localOption];
    }

    const manager = this.requireManager();
    const caps = await manager.listProviderCapabilities();
    const options: ComputePickerOption[] = [localOption];

    for (const cap of caps) {
      let estimatedUsdPerHour: number | undefined;
      let available = true;
      let reason: string | undefined;
      try {
        const preview = await manager.previewLease(
          {
            driverId: cap.driverId,
            ttlSeconds: Math.min(300, cap.maxTtlSeconds),
            budgetCapUsd: 1000,
          },
          { issueApprovalProposal: false },
        );
        estimatedUsdPerHour = preview.estimatedUsdPerHour;
        available = preview.available;
        reason = preview.reason;
      } catch (err) {
        available = false;
        reason = err instanceof Error ? err.message : String(err);
      }

      if (!cap.isStandIn && cap.executionReady === false) {
        available = false;
        reason = cap.executionReadyReason?.trim()
          || reason
          || `Compute provider '${cap.driverId}' is lifecycle-only without a ready execution channel`;
      }

      options.push({
        targetId: `compute:${cap.driverId}`,
        kind: 'ephemeral-compute',
        driverId: cap.driverId,
        displayName: cap.displayName,
        isStandIn: cap.isStandIn,
        ...(cap.providerKind ? { providerKind: cap.providerKind } : {}),
        ...(cap.billingBasis ? { billingBasis: cap.billingBasis } : {}),
        ...(cap.supportsProviderSideHardTtl !== undefined ? { supportsProviderSideHardTtl: cap.supportsProviderSideHardTtl } : {}),
        ...(cap.supportsHardBillingCap !== undefined ? { supportsHardBillingCap: cap.supportsHardBillingCap } : {}),
        available,
        maxTtlSeconds: cap.maxTtlSeconds,
        ...(estimatedUsdPerHour !== undefined ? { estimatedUsdPerHour } : {}),
        ...(reason ? { reason } : {}),
        ...(cap.executionReady !== undefined ? { executionReady: cap.executionReady } : {}),
        ...(cap.executionReadyReason ? { executionReadyReason: cap.executionReadyReason } : {}),
        ...(cap.defaultImage ? { defaultImage: cap.defaultImage } : {}),
        ...(cap.allowedImages ? { allowedImages: cap.allowedImages } : {}),
        ...(cap.defaultMachineType ? { defaultMachineType: cap.defaultMachineType } : {}),
        ...(cap.allowedMachineTypes ? { allowedMachineTypes: cap.allowedMachineTypes } : {}),
        ...(cap.budgetCapAcknowledged !== undefined ? { budgetCapAcknowledged: cap.budgetCapAcknowledged } : {}),
        ...(cap.maxValidationBudgetUsd !== undefined ? { maxValidationBudgetUsd: cap.maxValidationBudgetUsd } : {}),
      });
    }

    return options;
  }

  private resolveAllocationDescriptorMeta(manager: ComputeAllocationManager, allocationId: string): {
    readonly driverId: string;
    readonly providerKind: ComputeProviderKind;
    readonly isStandIn: boolean;
    readonly billingBasis: ComputeBillingBasis;
  } {
    const alloc = manager.getAllocation(allocationId);
    const driverId = alloc?.driverId ?? 'fixture-local';
    const cap = manager.listCachedProviderCapabilities().find((c) => c.driverId === driverId);
    const isStandIn = cap?.isStandIn ?? true;
    const providerKind: ComputeProviderKind = cap?.providerKind ?? (isStandIn ? 'fixture' : 'docker_local');
    const billingBasis: ComputeBillingBasis = cap?.billingBasis ?? (isStandIn ? 'standin_fixture' : 'estimated_rate_with_hard_duration_cap');
    return { driverId, providerKind, isStandIn, billingBasis };
  }

  createCreativeStudioConsumer(): CreativeStudioComputeHook {
    const runRecipeOnAllocation = async (req: CreativeStudioComputeRunRequest): Promise<ComputeConsumerRunResult> => {
      const manager = this.requireManager();
      const recipeId = cleanShortToken(req.recipeId, 'recipeId');
      const promptSummary = cleanShortToken(req.promptSummary, 'promptSummary');
      const timeoutSeconds = req.timeoutSeconds ?? 180;
      const meta = this.resolveAllocationDescriptorMeta(manager, req.allocationId);
      const providerMeta = await resolveProviderMeta(manager, meta.driverId);
      assertProviderExecutionReady(providerMeta, meta.driverId);
      const descriptor = buildConsumerJobDescriptor({
        consumer: 'creative-studio',
        driverId: meta.driverId,
        providerKind: meta.providerKind,
        isStandIn: meta.isStandIn,
        billingBasis: meta.billingBasis,
        workloadArgs: ['--recipe', recipeId, '--mode', 'scoped-validation'],
      });
      const manifestJson = JSON.stringify({
        schemaVersion: 1,
        consumer: 'creative-studio',
        capabilityScope: descriptor.capabilityScope,
        operationId: req.operationId,
        recipeId,
        promptSummary,
        driverId: descriptor.driverId,
        providerKind: descriptor.providerKind,
        executionMode: descriptor.executionMode,
        isStandIn: descriptor.isStandIn,
        billingBasis: descriptor.billingBasis,
        ambientCredentialsMounted: 0,
      });

      const stagedFiles: readonly ComputeStagedBundleFile[] = descriptor.isStandIn
        ? [makeStagedUtf8File(`creative-studio/${req.operationId}-manifest.json`, manifestJson)]
        : [
            makeStagedUtf8File('creative-studio/input-manifest.json', manifestJson),
            makeStagedUtf8File('creative-studio/run-validation.sh', CREATIVE_STUDIO_VALIDATION_SCRIPT),
          ];

      const job = await manager.submitJob(req.allocationId, {
        operationId: req.operationId,
        command: descriptor.command,
        args: descriptor.args,
        files: stagedFiles,
        timeoutSeconds,
      });
      const artifacts = await manager.pullArtifacts(req.allocationId, req.operationId);
      const metering = await manager.meterAllocation(req.allocationId);
      const resultKind: ComputeConsumerResultKind = descriptor.isStandIn ? 'standin_fixture' : 'validation_workload';
      const verifiedOutput = job.exitCode === 0
        ? verifyExpectedConsumerOutputArtifact(descriptor, req.operationId, artifacts)
        : undefined;
      return {
        job,
        artifacts,
        metering,
        descriptor,
        resultKind,
        ...(verifiedOutput ? { verifiedOutput } : {}),
      };
    };

    return {
      isEnabled: () => this.isEnabled(),
      listTargets: () => this.listComputeOptions('creative-studio'),
      listAllocations: (limit = 25) => (this.isEnabled() ? this.requireManager().listAllocations(limit) : []),
      previewGenerationCompute: async (req) => {
        const manager = this.requireManager();
        const recipeId = cleanShortToken(req.recipeId, 'recipeId');
        const normalizedSpec = await buildNormalizedConsumerLeaseSpec(manager, {
          driverId: req.driverId,
          consumer: 'creative-studio',
          recipeId,
          image: req.image,
          machineType: req.machineType,
          workloadTarget: req.workloadTarget,
          spec: req.spec,
        });
        return manager.previewLease(
          {
            ...(req.projectId ? { projectId: req.projectId } : {}),
            driverId: req.driverId,
            ttlSeconds: req.ttlSeconds,
            maxDurationMs: req.ttlSeconds * 1000,
            budgetCapUsd: req.budgetCapUsd,
            ...(req.mountAllowlist ? { mountAllowlist: req.mountAllowlist } : {}),
            spec: normalizedSpec,
          },
          { issueApprovalProposal: true },
        );
      },
      runRecipeOnAllocation,
      provisionAndRunRecipe: async (req) => {
        const manager = this.requireManager();
        const recipeId = cleanShortToken(req.recipeId, 'recipeId');
        let allocation: ComputeAllocationRecord;
        let provisionedNewAllocation = false;

        if (req.allocationId && req.allocationId.trim()) {
          const existing = manager.getAllocation(req.allocationId.trim());
          if (!existing) {
            throw new ComputeAllocationError('NOT_FOUND', `Compute allocation not found: ${req.allocationId}`);
          }
          const existingMeta = await resolveProviderMeta(manager, existing.driverId);
          assertProviderExecutionReady(existingMeta, existing.driverId);
          allocation = existing;
        } else {
          if (!req.ownerApprovalId || !req.approvalProposalToken) {
            throw new ComputeAllocationError(
              'OWNER_APPROVAL_REQUIRED',
              'Creative Studio ephemeral compute run requires an approved allocationId or a single-use owner approvalProposalToken.',
            );
          }
          if (!req.driverId || req.ttlSeconds === undefined || req.budgetCapUsd === undefined) {
            throw new ComputeAllocationError(
              'INVALID_INPUT',
              'driverId, ttlSeconds, and budgetCapUsd are required to provision a new Creative Studio compute allocation.',
            );
          }
          const normalizedSpec = await buildNormalizedConsumerLeaseSpec(manager, {
            driverId: req.driverId,
            consumer: 'creative-studio',
            recipeId,
            image: req.image,
            machineType: req.machineType,
            workloadTarget: req.workloadTarget,
            spec: req.spec,
          });
          allocation = await manager.provisionAllocation(
            {
              ...(req.projectId ? { projectId: req.projectId } : {}),
              ...(req.requestedBySessionId ? { requestedBySessionId: req.requestedBySessionId } : {}),
              driverId: req.driverId,
              ownerApprovalId: req.ownerApprovalId,
              approvalProposalToken: req.approvalProposalToken,
              ttlSeconds: req.ttlSeconds,
              maxDurationMs: req.ttlSeconds * 1000,
              budgetCapUsd: req.budgetCapUsd,
              ...(req.mountAllowlist ? { mountAllowlist: req.mountAllowlist } : {}),
              spec: normalizedSpec,
            },
            { requireOwnerApprovalProposal: true },
          );
          provisionedNewAllocation = true;
        }

        let runResult: ComputeConsumerRunResult;
        try {
          runResult = await runRecipeOnAllocation({
            allocationId: allocation.id,
            operationId: req.operationId,
            recipeId,
            promptSummary: req.promptSummary,
            ...(req.timeoutSeconds !== undefined ? { timeoutSeconds: req.timeoutSeconds } : {}),
          });
        } catch (err) {
          if (req.autoStopAfterRun) {
            try {
              await manager.stopAllocation(allocation.id, 'Stopping allocation after Creative Studio workload failure');
            } catch {
              // Preserve the original workload/artifact verification error while ensuring cleanup was attempted.
            }
          }
          throw err;
        }

        let finalAllocation = manager.getAllocation(allocation.id) ?? allocation;
        if (req.autoStopAfterRun) {
          finalAllocation = await manager.stopAllocation(allocation.id, 'Completed Creative Studio ephemeral compute run');
        }

        return {
          ...runResult,
          allocation: finalAllocation,
          displayState: formatComputeAllocationStateLabel(finalAllocation.state),
          provisionedNewAllocation,
        };
      },
      stopAllocation: async (allocationId, reason = 'Stopped from Creative Studio') => {
        const manager = this.requireManager();
        return manager.stopAllocation(allocationId, reason);
      },
    };
  }

  createLocalAiCockpitConsumer(): LocalAiCockpitComputeHook {
    const runInferenceTaskOnAllocation = async (req: LocalAiCockpitComputeRunRequest): Promise<ComputeConsumerRunResult> => {
      const manager = this.requireManager();
      const modelRef = cleanShortToken(req.modelRef, 'modelRef');
      const timeoutSeconds = req.timeoutSeconds ?? 300;
      const meta = this.resolveAllocationDescriptorMeta(manager, req.allocationId);
      const providerMeta = await resolveProviderMeta(manager, meta.driverId);
      assertProviderExecutionReady(providerMeta, meta.driverId);
      const descriptor = buildConsumerJobDescriptor({
        consumer: 'local-ai-cockpit',
        driverId: meta.driverId,
        providerKind: meta.providerKind,
        isStandIn: meta.isStandIn,
        billingBasis: meta.billingBasis,
        workloadArgs: ['--model', modelRef, '--task', req.taskKind, '--mode', 'scoped-validation'],
      });
      const taskManifest = JSON.stringify({
        schemaVersion: 1,
        consumer: 'local-ai-cockpit',
        capabilityScope: descriptor.capabilityScope,
        operationId: req.operationId,
        modelRef,
        taskKind: req.taskKind,
        driverId: descriptor.driverId,
        providerKind: descriptor.providerKind,
        executionMode: descriptor.executionMode,
        isStandIn: descriptor.isStandIn,
        billingBasis: descriptor.billingBasis,
        ambientCredentialsMounted: 0,
      });

      const stagedFiles: readonly ComputeStagedBundleFile[] = descriptor.isStandIn
        ? [makeStagedUtf8File(`local-ai/${req.operationId}-task.json`, taskManifest)]
        : [
            makeStagedUtf8File('local-ai/input-task.json', taskManifest),
            makeStagedUtf8File('local-ai/run-validation.sh', LOCAL_AI_VALIDATION_SCRIPT),
          ];

      const job = await manager.submitJob(req.allocationId, {
        operationId: req.operationId,
        command: descriptor.command,
        args: descriptor.args,
        files: stagedFiles,
        timeoutSeconds,
      });
      const artifacts = await manager.pullArtifacts(req.allocationId, req.operationId);
      const metering = await manager.meterAllocation(req.allocationId);
      const resultKind: ComputeConsumerResultKind = descriptor.isStandIn ? 'standin_fixture' : 'validation_workload';
      const verifiedOutput = job.exitCode === 0
        ? verifyExpectedConsumerOutputArtifact(descriptor, req.operationId, artifacts)
        : undefined;
      return {
        job,
        artifacts,
        metering,
        descriptor,
        resultKind,
        ...(verifiedOutput ? { verifiedOutput } : {}),
      };
    };

    return {
      isEnabled: () => this.isEnabled(),
      listTargets: () => this.listComputeOptions('local-ai-cockpit'),
      listAllocations: (limit = 25) => (this.isEnabled() ? this.requireManager().listAllocations(limit) : []),
      previewInferenceCompute: async (req) => {
        const manager = this.requireManager();
        const modelRef = cleanShortToken(req.modelRef, 'modelRef');
        const normalizedSpec = await buildNormalizedConsumerLeaseSpec(manager, {
          driverId: req.driverId,
          consumer: 'local-ai-cockpit',
          modelRef,
          image: req.image,
          machineType: req.machineType,
          workloadTarget: req.workloadTarget,
          spec: req.spec,
        });
        return manager.previewLease(
          {
            ...(req.projectId ? { projectId: req.projectId } : {}),
            driverId: req.driverId,
            ttlSeconds: req.ttlSeconds,
            maxDurationMs: req.ttlSeconds * 1000,
            budgetCapUsd: req.budgetCapUsd,
            ...(req.mountAllowlist ? { mountAllowlist: req.mountAllowlist } : {}),
            spec: normalizedSpec,
          },
          { issueApprovalProposal: true },
        );
      },
      runInferenceTaskOnAllocation,
      provisionAndRunInferenceTask: async (req) => {
        const manager = this.requireManager();
        const modelRef = cleanShortToken(req.modelRef, 'modelRef');
        let allocation: ComputeAllocationRecord;
        let provisionedNewAllocation = false;

        if (req.allocationId && req.allocationId.trim()) {
          const existing = manager.getAllocation(req.allocationId.trim());
          if (!existing) {
            throw new ComputeAllocationError('NOT_FOUND', `Compute allocation not found: ${req.allocationId}`);
          }
          const existingMeta = await resolveProviderMeta(manager, existing.driverId);
          assertProviderExecutionReady(existingMeta, existing.driverId);
          allocation = existing;
        } else {
          if (!req.ownerApprovalId || !req.approvalProposalToken) {
            throw new ComputeAllocationError(
              'OWNER_APPROVAL_REQUIRED',
              'Local AI Cockpit ephemeral compute run requires an approved allocationId or a single-use owner approvalProposalToken.',
            );
          }
          if (!req.driverId || req.ttlSeconds === undefined || req.budgetCapUsd === undefined) {
            throw new ComputeAllocationError(
              'INVALID_INPUT',
              'driverId, ttlSeconds, and budgetCapUsd are required to provision a new Local AI Cockpit compute allocation.',
            );
          }
          const normalizedSpec = await buildNormalizedConsumerLeaseSpec(manager, {
            driverId: req.driverId,
            consumer: 'local-ai-cockpit',
            modelRef,
            image: req.image,
            machineType: req.machineType,
            workloadTarget: req.workloadTarget,
            spec: req.spec,
          });
          allocation = await manager.provisionAllocation(
            {
              ...(req.projectId ? { projectId: req.projectId } : {}),
              ...(req.requestedBySessionId ? { requestedBySessionId: req.requestedBySessionId } : {}),
              driverId: req.driverId,
              ownerApprovalId: req.ownerApprovalId,
              approvalProposalToken: req.approvalProposalToken,
              ttlSeconds: req.ttlSeconds,
              maxDurationMs: req.ttlSeconds * 1000,
              budgetCapUsd: req.budgetCapUsd,
              ...(req.mountAllowlist ? { mountAllowlist: req.mountAllowlist } : {}),
              spec: normalizedSpec,
            },
            { requireOwnerApprovalProposal: true },
          );
          provisionedNewAllocation = true;
        }

        let runResult: ComputeConsumerRunResult;
        try {
          runResult = await runInferenceTaskOnAllocation({
            allocationId: allocation.id,
            operationId: req.operationId,
            modelRef,
            taskKind: req.taskKind,
            ...(req.timeoutSeconds !== undefined ? { timeoutSeconds: req.timeoutSeconds } : {}),
          });
        } catch (err) {
          if (req.autoStopAfterRun) {
            try {
              await manager.stopAllocation(allocation.id, 'Stopping allocation after Local AI Cockpit workload failure');
            } catch {
              // Preserve the original workload/artifact verification error while ensuring cleanup was attempted.
            }
          }
          throw err;
        }

        let finalAllocation = manager.getAllocation(allocation.id) ?? allocation;
        if (req.autoStopAfterRun) {
          finalAllocation = await manager.stopAllocation(allocation.id, 'Completed Local AI Cockpit ephemeral compute run');
        }

        return {
          ...runResult,
          allocation: finalAllocation,
          displayState: formatComputeAllocationStateLabel(finalAllocation.state),
          provisionedNewAllocation,
        };
      },
      stopAllocation: async (allocationId, reason = 'Stopped from Local AI Cockpit') => {
        const manager = this.requireManager();
        return manager.stopAllocation(allocationId, reason);
      },
    };
  }
}
