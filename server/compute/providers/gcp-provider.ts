import { createHash } from 'node:crypto';
import http from 'node:http';
import { GCP_JOB_HEADER, GCP_RECEIVER_PROTOCOL, gcpJobBinding, type GcpJobRecipient } from './gcp-job-binding.js';
import https from 'node:https';
import type {
  ComputeAllocationLookupResult,
  ComputeAllocationProvider,
  ComputeCostEstimate,
  ComputeDestroyOutcome,
  ComputeJobBundleSpec,
  ComputeLeaseRequest,
  ComputeProviderCapabilities,
  ComputeResourceIdentity,
  ComputeUsageSample,
} from '../../../shared/native-architecture-contracts.js';
import {
  assertSafeComputeRelativePath,
  assertZeroCredentialMountOrEnv,
  ComputeAllocationError,
  type ComputeCredentialGuardRoots,
} from '../manager.js';

/**
 * Explicit minimal bearer token provider for official Google Cloud Compute Engine API v1.
 * NEVER scrapes `~/.config/gcloud`, `GOOGLE_APPLICATION_CREDENTIALS`, ADC files, or metadata endpoints.
 */
export interface GcpAccessTokenProvider {
  getAccessToken():
    | Promise<{ readonly accessToken: string; readonly expiresAtMs?: number }>
    | { readonly accessToken: string; readonly expiresAtMs?: number };
}

export interface GcpHttpRequest {
  readonly method: 'GET' | 'POST' | 'DELETE';
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface GcpHttpResponse {
  readonly status: number;
  readonly bodyText: string;
  readonly headers?: Readonly<Record<string, string>>;
}

/** Injectable HTTP transport so unit/fault suites execute with ZERO outbound network calls and $0.00 spend. */
export type GcpHttpTransport = (req: GcpHttpRequest) => Promise<GcpHttpResponse>;

export interface GcpHttpsTransportOptions {
  /** Default per-request timeout in milliseconds (default `15_000`, clamped to `500..60_000`). */
  readonly defaultTimeoutMs?: number;
  /** Maximum response body size in bytes before aborting (default `4 MiB`). */
  readonly maxResponseBytes?: number;
  /** Optional injectable `node:https.request` implementation for deterministic transport tests with zero network I/O. */
  readonly httpsRequest?: typeof https.request;
}

export type GcpJobExecutor = (
  externalInstanceRef: string,
  bundle: ComputeJobBundleSpec,
  options?: { readonly signal?: AbortSignal },
) => Promise<{ readonly exitCode: number; readonly summary: string }>;

export type GcpArtifactCollector = (
  externalInstanceRef: string,
  operationId: string,
) => Promise<readonly { readonly relativePath: string; readonly contentBase64: string; readonly sha256: string; readonly mediaType: string }[]>;

export interface GcpScopedJobCancelResult {
  readonly cancelled: boolean;
  /** True ONLY when the scoped channel explicitly confirms the remote workload process exited cleanly. */
  readonly workloadExited: boolean;
  readonly allocationReusable?: boolean;
  readonly status?: string;
  readonly detail?: string;
}

export interface GcpScopedReceiverHealth {
  readonly ok: boolean;
  readonly receiverId: string;
  readonly bindingId: string;
  readonly allocationId: string;
  readonly projectId: string;
  readonly zone: string;
  readonly instanceName: string;
  readonly instanceId: string;
  readonly capabilityScope: string;
  readonly version: string;
}

export interface GcpRecordedInstanceIdentity {
  readonly externalInstanceRef: string;
  readonly projectId: string;
  readonly zone: string;
  readonly instanceName: string;
  readonly allocationId?: string;
  readonly allocationLabel: string;
  readonly bindingId?: string;
  readonly instanceId?: string;
}

/**
 * First-party scoped workload/artifact channel for an already-provisioned GCE VM.
 * Keeps individual job execution, cancellation, and artifact retrieval scoped to a single operation
 * without stopping the whole VM (so `instances.stop` clearing `maxRunDuration` is avoided when a
 * scoped workload exit is confirmed and the VM remains `RUNNING`).
 */
export interface GcpScopedJobChannel {
  readonly mode: 'loopback_ssh_tunnel' | 'scoped_workload_agent';
  readonly enabled?: boolean;
  checkHealth?(): Promise<GcpScopedReceiverHealth>;
  submitJob(
    externalInstanceRef: string,
    bundle: ComputeJobBundleSpec,
    options?: {
      readonly signal?: AbortSignal;
      readonly identity?: GcpJobRecipient;
    },
  ): Promise<{ readonly exitCode: number; readonly summary: string }>;
  cancelJob(
    externalInstanceRef: string,
    operationId: string,
    reason?: string,
    recipient?: GcpJobRecipient,
  ): Promise<GcpScopedJobCancelResult>;
  collectArtifacts(
    externalInstanceRef: string,
    operationId: string,
    recipient?: GcpJobRecipient,
  ): Promise<readonly { readonly relativePath: string; readonly contentBase64: string; readonly sha256: string; readonly mediaType: string }[]>;
}

export interface GcpWorkloadEndpointOptions {
  /** Must be `true` (default `true` when `workloadEndpoint` is supplied) before requests execute. */
  readonly enabled?: boolean;
  /** Loopback port forwarded to the VM's `GcpScopedWorkloadReceiver` (`127.0.0.1:<port>` ONLY). */
  readonly loopbackPort: number;
  readonly channelToken?: string;
  readonly getChannelToken?: () => string;
  readonly requestTimeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly transport?: GcpScopedChannelTransport;
  readonly httpRequest?: typeof http.request;
}

export interface GcpScopedChannelRequest {
  readonly method: 'GET' | 'POST';
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly body?: string;
  readonly signal?: AbortSignal;
  readonly timeoutMs?: number;
}

export interface GcpScopedChannelResponse {
  readonly status: number;
  readonly bodyText: string;
}

export type GcpScopedChannelTransport = (req: GcpScopedChannelRequest) => Promise<GcpScopedChannelResponse>;

export interface GcpLoopbackSshJobChannelOptions {
  /** Must be explicitly `true` before any job or artifact request executes; fails closed when `false`. */
  readonly enabled: boolean;
  readonly projectId: string;
  readonly zone: string;
  /** Loopback port forwarded by an owner-established SSH/IAP tunnel (`127.0.0.1:<port>` ONLY). */
  readonly loopbackPort: number;
  /** Per-allocation ephemeral bearer token shared with the VM's scoped workload agent over the loopback tunnel. */
  readonly channelToken?: string;
  /** Optional lazy bearer token supplier (e.g. from an explicit owner-configured env var); fails closed when empty. */
  readonly getChannelToken?: () => string;
  readonly requestTimeoutMs?: number;
  readonly maxResponseBytes?: number;
  readonly guardRoots?: ComputeCredentialGuardRoots;
  /** Injectable transport seam for deterministic testing; defaults to a strict `127.0.0.1`-only `node:http` client. */
  readonly transport?: GcpScopedChannelTransport;
  /** Optional injectable `node:http.request` implementation for unit testing the default loopback client. */
  readonly httpRequest?: typeof http.request;
}

export interface GcpPendingCreateRecord {
  readonly allocationId: string;
  readonly instanceName: string;
  readonly requestId: string;
  readonly expectedRef: string;
  readonly bindingId?: string;
  readonly machineType: string;
  readonly operationName?: string;
  readonly targetId?: string;
  readonly startedAtIso: string;
}

export interface GcpMachineTierPricing {
  readonly machineType: string;
  readonly estimatedUsdPerHour: number;
  readonly vcpus: number;
  readonly memoryGb: number;
}

/**
 * Smallest official GCE validation machine tiers with conservative on-demand USD/hr estimates
 * (us-central1 reference rates; explicitly estimates, NOT confirmed cloud billing).
 */
export const GCP_VALIDATION_MACHINE_TIERS: Readonly<Record<string, GcpMachineTierPricing>> = Object.freeze({
  'e2-micro': Object.freeze({ machineType: 'e2-micro', estimatedUsdPerHour: 0.0084, vcpus: 2, memoryGb: 1 }),
  'e2-small': Object.freeze({ machineType: 'e2-small', estimatedUsdPerHour: 0.0168, vcpus: 2, memoryGb: 2 }),
  'e2-medium': Object.freeze({ machineType: 'e2-medium', estimatedUsdPerHour: 0.0335, vcpus: 2, memoryGb: 4 }),
  'e2-standard-2': Object.freeze({ machineType: 'e2-standard-2', estimatedUsdPerHour: 0.067, vcpus: 2, memoryGb: 8 }),
});

/**
 * Conservative non-CPU overhead estimate (pd-standard boot persistent disk prorated hourly at ~$0.04/GB-mo
 * plus a minimal control/egress buffer). Explicitly NOT confirmed cloud invoice billing.
 */
const GCP_BOOT_DISK_USD_PER_GB_HOUR = 0.04 / 730;
const GCP_NON_CPU_BUFFER_USD_PER_HOUR = 0.001;

export interface GcpComputeProviderOptions {
  readonly driverId?: string;
  readonly displayName?: string;
  readonly projectId: string;
  readonly zone: string;
  /** Default smallest validation machine tier (default `'e2-micro'`). */
  readonly defaultMachineType?: string;
  /** Explicit allowlist of permitted machine types (default `['e2-micro', 'e2-small', 'e2-medium']`). */
  readonly allowedMachineTypes?: readonly string[];
  /** Pinned GCE boot source image (default Debian 12 minimal). */
  readonly sourceImage?: string;
  /** VPC network path (default `'global/networks/default'`). */
  readonly network?: string;
  /** Boot disk size in GB (default `10`). */
  readonly bootDiskSizeGb?: number;
  /** Maximum permitted lease TTL in seconds (default `1800` = 30 min; validation recommends <= 300 s). */
  readonly maxTtlSeconds?: number;
  /** GCE API host (default `'compute.googleapis.com'`). */
  readonly apiHost?: string;
  /** GCE API base path (default `'/compute/v1'`). */
  readonly apiBasePath?: string;
  /** Explicit minimal OAuth2 bearer token provider (ZERO automatic gcloud/ADC scraping). */
  readonly tokenProvider?: GcpAccessTokenProvider;
  /** Injectable HTTP transport (required for any API call; fails closed with zero outbound calls when omitted). */
  readonly transport?: GcpHttpTransport;
  /** First-party scoped GCE job & artifact channel (takes precedence over `workloadEndpoint`/`jobExecutor`/`artifactCollector`). */
  readonly scopedJobChannel?: GcpScopedJobChannel;
  /** Optional shorthand loopback endpoint config for a `GcpScopedWorkloadReceiver` over SSH/IAP tunnel. */
  readonly workloadEndpoint?: GcpWorkloadEndpointOptions;
  /** Optional workload execution channel for an already-provisioned GCE VM. */
  readonly jobExecutor?: GcpJobExecutor;
  /** Optional artifact collection channel for an already-provisioned GCE VM. */
  readonly artifactCollector?: GcpArtifactCollector;
  /**
   * Explicit owner acknowledgment that GCP provides NO synchronous real-time hard dollar cutoff
   * (`supportsHardBillingCap: false`). Defaults to `false`: new billable preview/provision fail closed
   * until explicitly set to `true`. NEVER blocks inspect (`findAllocationById`), stop, delete, or retryCleanup.
   */
  readonly acknowledgeNoGcpHardDollarCap?: boolean;
  /**
   * Optional bounded validation USD ceiling enforced on new billable preview/provision estimates.
   * NEVER blocks inspect (`findAllocationById`), stop, delete, or retryCleanup.
   */
  readonly maxValidationBudgetUsd?: number;
  /** Non-secret ownership label written to GCE `aos-owner` label/metadata (default `'lattice-aspect'`). */
  readonly ownerLabel?: string;
  /** When `true`, `estimateCostAndAvailability` and `provision` require a configured ready execution channel. */
  readonly requireExecutionChannel?: boolean;
  /** Delay between bounded zone operation status polls in ms (default `250`, min `0`). */
  readonly operationPollIntervalMs?: number;
  /** Maximum bounded poll attempts for GCE zone operations (default `24`, clamped `1..120`). */
  readonly operationPollMaxAttempts?: number;
  /** Maximum wall-clock timeout in ms for waiting on a single GCE zone operation (default `30_000`). */
  readonly operationTimeoutMs?: number;
  /** Maximum pages followed during paginated `instances.list` / `operations.list` calls (default `50`). */
  readonly maxListPages?: number;
  /** Optional injectable async sleep for deterministic operation polling tests. */
  readonly sleep?: (ms: number, signal?: AbortSignal) => Promise<void>;
  readonly guardRoots?: ComputeCredentialGuardRoots;
  /** When set, the driver stays truthfully unavailable with explicit owner-config guidance and makes ZERO outbound calls. */
  readonly disabledReason?: string;
  readonly now?: () => Date;
}

interface GceOperationErrorItem {
  readonly code?: string;
  readonly message?: string;
  readonly location?: string;
}

interface GceOperationPayload {
  readonly id?: string;
  readonly name?: string;
  readonly operationType?: string;
  readonly clientOperationId?: string;
  readonly status?: string;
  readonly targetLink?: string;
  readonly targetId?: string | number;
  readonly zone?: string;
  readonly httpErrorStatusCode?: number;
  readonly httpErrorMessage?: string;
  readonly error?: {
    readonly errors?: readonly GceOperationErrorItem[];
    readonly code?: number | string;
    readonly message?: string;
  } | string;
}

interface GceInstancePayload {
  readonly id?: string | number;
  readonly name?: string;
  readonly zone?: string;
  readonly selfLink?: string;
  readonly status?: string;
  readonly machineType?: string;
  readonly creationTimestamp?: string;
  readonly labels?: Readonly<Record<string, string>>;
  readonly metadata?: {
    readonly items?: readonly { readonly key?: string; readonly value?: string }[];
  };
}

interface ZoneOperationWaitResult {
  readonly done: boolean;
  readonly error?: string;
  readonly operationName?: string;
  readonly targetId?: string;
  readonly status?: string;
}

const DEFAULT_GCP_COMPUTE_API_HOST = 'compute.googleapis.com';
const DEFAULT_GCP_COMPUTE_API_BASE_PATH = '/compute/v1';
const PINNED_GCP_COMPUTE_BASE_URL = 'https://compute.googleapis.com/compute/v1';
const DEFAULT_SOURCE_IMAGE = 'projects/debian-cloud/global/images/family/debian-12';
const DEFAULT_ALLOWED_TIERS = ['e2-micro', 'e2-small', 'e2-medium'] as const;
const DEFAULT_HTTPS_TIMEOUT_MS = 15_000;
const DEFAULT_MAX_RESPONSE_BYTES = 4 * 1024 * 1024;
const DEFAULT_OP_POLL_INTERVAL_MS = 250;
const DEFAULT_OP_POLL_MAX_ATTEMPTS = 24;
const DEFAULT_OP_TIMEOUT_MS = 30_000;
const DEFAULT_MAX_LIST_PAGES = 50;
const GCP_PROJECT_PATTERN = /^[a-z][a-z0-9-]{4,29}$/;
const GCP_ZONE_PATTERN = /^[a-z]+-[a-z0-9]+-[a-z]$/;
const GCP_INSTANCE_REF_PATTERN = /^projects\/([a-z][a-z0-9-]{4,29})\/zones\/([a-z]+-[a-z0-9]+-[a-z])\/instances\/([a-z](?:[-a-z0-9]{0,61}[a-z0-9])?)$/;
const SAFE_API_HOST_PATTERN = /^[a-z0-9.-]+(?::[0-9]{1,5})?$/i;
const SAFE_ENV_VAR_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const FORBIDDEN_AMBIENT_GCP_ENV_PATTERN = /^(?:GOOGLE_APPLICATION_CREDENTIALS|CLOUDSDK_.*|GCLOUD_.*)$/i;
const SAFE_OP_NAME_PATTERN = /^[A-Za-z0-9_.-]{1,128}$/;
const SAFE_GCE_NUMERIC_ID_PATTERN = /^[0-9]{1,30}$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i;
const CHANNEL_BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const ALLOWED_GCP_VALIDATION_ENV_KEYS = new Set<string>([
  'LATTICE_VALIDATION_DELAY_MS',
  'LATTICE_VALIDATION_LABEL',
]);

function assertAllowedGcpValidationEnv(env: Readonly<Record<string, string>> | undefined): void {
  if (env === undefined) return;
  if (!env || typeof env !== 'object' || Array.isArray(env)) {
    throw new ComputeAllocationError(
      'INVALID_INPUT',
      'GCP scoped workload env must be a string map when provided',
      { noRuntimeEffects: true, preSubmitRefused: true },
    );
  }
  for (const [key, value] of Object.entries(env)) {
    if (typeof value !== 'string' || /[\0\r\n]/.test(value)) {
      throw new ComputeAllocationError(
        'INVALID_INPUT',
        `GCP scoped workload env '${key}' must be a single-line string value`,
        { noRuntimeEffects: true, preSubmitRefused: true },
      );
    }
    if (!ALLOWED_GCP_VALIDATION_ENV_KEYS.has(key)) {
      throw new ComputeAllocationError(
        'INVALID_INPUT',
        `GCP scoped workload env key '${key}' is not permitted (allowed: LATTICE_VALIDATION_DELAY_MS, LATTICE_VALIDATION_LABEL)`,
        { noRuntimeEffects: true, preSubmitRefused: true },
      );
    }
  }
}

function extractNumericInstanceId(raw: string | number | undefined): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  if (typeof raw !== 'string' && !Number.isSafeInteger(raw)) return undefined;
  const text = String(raw);
  return SAFE_GCE_NUMERIC_ID_PATTERN.test(text) && !text.startsWith('0') && BigInt(text) <= 18446744073709551615n ? text : undefined;
}

function extractMetadataValue(
  metadata: GceInstancePayload['metadata'],
  key: string,
): string | undefined {
  const items = metadata?.items;
  if (!Array.isArray(items)) return undefined;
  for (const item of items) {
    if (item?.key === key && typeof item.value === 'string' && item.value.trim()) {
      return item.value.trim();
    }
  }
  return undefined;
}

function decodeStrictChannelBase64(value: string): Buffer | undefined {
  if (typeof value !== 'string') return undefined;
  const compact = value.replace(/\s+/g, '');
  if (compact.length > 0 && !CHANNEL_BASE64_PATTERN.test(compact)) return undefined;
  return Buffer.from(compact, 'base64');
}

function isForbiddenDriverId(driverId: string): boolean {
  const norm = driverId.trim().toLowerCase();
  return !norm
    || norm === 'cursor'
    || /(?:^|[^a-z0-9])cursor(?:[^a-z0-9]|$)/.test(norm)
    || norm === 'google-colab'
    || norm === 'google_colab'
    || norm === 'colab'
    || /(?:^|[^a-z0-9])colab(?:[^a-z0-9]|$)/.test(norm);
}

function defaultSleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    if (signal?.aborted) {
      reject(signal.reason instanceof Error ? signal.reason : new Error('Sleep aborted'));
      return;
    }
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(signal?.reason instanceof Error ? signal.reason : new Error('Sleep aborted'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (typeof (timer as { unref?: () => void }).unref === 'function') {
      (timer as { unref: () => void }).unref();
    }
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

function parseJsonObject<T>(raw: string): T | undefined {
  if (!raw || !raw.trim()) return undefined;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as T;
    }
    return undefined;
  } catch {
    return undefined;
  }
}

function extractGceOperationError(op: GceOperationPayload | undefined): string | undefined {
  if (!op) return undefined;
  if (op.error !== undefined && op.error !== null) {
    if (typeof op.error === 'string') {
      const trimmed = op.error.trim();
      if (trimmed) return trimmed;
    } else if (typeof op.error === 'object') {
      if (Array.isArray(op.error.errors) && op.error.errors.length > 0) {
        const parts = op.error.errors.map((e) => {
          const code = typeof e?.code === 'string' && e.code.trim() ? e.code.trim() : 'GCE_OP_ERROR';
          const msg = typeof e?.message === 'string' && e.message.trim() ? e.message.trim() : 'operation failed';
          return `${code}: ${msg}`;
        });
        return parts.join('; ');
      }
      const code = op.error.code !== undefined ? String(op.error.code) : '';
      const msg = typeof op.error.message === 'string' ? op.error.message.trim() : '';
      if (code || msg) {
        return `${code || 'GCE_OP_ERROR'}: ${msg || 'operation failed'}`;
      }
      if (Object.keys(op.error).length > 0) {
        return `GCE_OP_ERROR: ${JSON.stringify(op.error).slice(0, 300)}`;
      }
    }
  }
  if (typeof op.httpErrorStatusCode === 'number' && op.httpErrorStatusCode >= 400) {
    return `HTTP ${op.httpErrorStatusCode}: ${op.httpErrorMessage?.trim() || 'GCE operation HTTP error'}`;
  }
  return undefined;
}

function extractMachineTypeName(rawMachineType: string | undefined): string | undefined {
  if (typeof rawMachineType !== 'string' || !rawMachineType.trim()) return undefined;
  const trimmed = rawMachineType.trim();
  const marker = '/machineTypes/';
  const idx = trimmed.lastIndexOf(marker);
  if (idx >= 0) {
    const candidate = trimmed.slice(idx + marker.length).trim();
    return candidate || undefined;
  }
  return trimmed;
}

/**
 * Deterministically derives a valid RFC 4122 UUID from a seed string for official GCE `requestId` idempotency.
 */
export function deriveGcpRequestIdUuid(seed: string): string {
  const digest = createHash('sha256').update(seed, 'utf8').digest();
  // Set version 5 (0101) and RFC 4122 variant (10xx).
  digest[6] = (digest[6]! & 0x0f) | 0x50;
  digest[8] = (digest[8]! & 0x3f) | 0x80;
  const hex = digest.subarray(0, 16).toString('hex');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20, 32)}`;
}

/**
 * Sanitizes an allocationId into a valid GCE label value (`[a-z0-9_-]{1,63}`).
 */
export function sanitizeGcpLabelValue(allocationId: string): string {
  const lower = allocationId.trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  if (lower.length > 0 && lower.length <= 63) {
    return lower;
  }
  const suffix = createHash('sha256').update(allocationId, 'utf8').digest('hex').slice(0, 12);
  const prefix = (lower || 'alloc').slice(0, 50).replace(/-+$/, '');
  return `${prefix}-${suffix}`;
}

/**
 * Derives a deterministic, non-secret binding identifier (`bnd-<24-hex>`, valid as a GCE label)
 * linking a specific GCE VM allocation to its loopback scoped workload receiver.
 */
export function deriveGcpBindingId(projectId: string, zone: string, allocationId: string): string {
  const digest = createHash('sha256')
    .update(`gcp-binding:${projectId.trim()}:${zone.trim()}:${allocationId.trim()}`, 'utf8')
    .digest('hex');
  return `bnd-${digest.slice(0, 24)}`;
}

/**
 * Derives a deterministic, RFC-1035 compliant GCE instance name (`^[a-z]([-a-z0-9]{0,61}[a-z0-9])$`).
 */
export function deriveGcpInstanceName(allocationId: string): string {
  const hashSuffix = createHash('sha256').update(allocationId, 'utf8').digest('hex').slice(0, 10);
  const slug = allocationId.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40).replace(/-+$/, '');
  const base = slug ? `lattice-${slug}-${hashSuffix}` : `lattice-${hashSuffix}`;
  return base.slice(0, 62).replace(/-+$/, '0');
}

function parseInstanceRef(ref: string): { readonly projectId: string; readonly zone: string; readonly instanceName: string } {
  const match = GCP_INSTANCE_REF_PATTERN.exec(ref.trim());
  if (!match) {
    throw new ComputeAllocationError(
      'INVALID_INPUT',
      `Invalid GCE externalInstanceRef format: ${String(ref)}`,
      { noRuntimeEffects: true, preSubmitRefused: true },
    );
  }
  return {
    projectId: match[1]!,
    zone: match[2]!,
    instanceName: match[3]!,
  };
}

/**
 * Explicit environment-variable bearer token provider for official GCE API v1.
 * Refuses ambient ADC / gcloud environment variables (`GOOGLE_APPLICATION_CREDENTIALS`, `CLOUDSDK_*`, `GCLOUD_*`)
 * and fails closed (`PROVIDER_UNAVAILABLE`) when the specified owner bearer token variable is unset or empty.
 */
export function createEnvGcpAccessTokenProvider(
  envVarName: string,
  options?: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly expiresAtMs?: number;
  },
): GcpAccessTokenProvider {
  const cleanName = typeof envVarName === 'string' ? envVarName.trim() : '';
  if (!cleanName || !SAFE_ENV_VAR_NAME_PATTERN.test(cleanName)) {
    throw new ComputeAllocationError('INVALID_INPUT', `Invalid GCP access token environment variable name: ${String(envVarName)}`);
  }
  if (FORBIDDEN_AMBIENT_GCP_ENV_PATTERN.test(cleanName)) {
    throw new ComputeAllocationError(
      'AMBIENT_CREDENTIALS_FORBIDDEN',
      `Refusing ambient GCP/ADC credential environment variable '${cleanName}'; supply an explicit short-lived bearer token variable instead`,
    );
  }
  const sourceEnv = options?.env ?? process.env;
  return {
    getAccessToken() {
      const raw = sourceEnv[cleanName];
      const token = typeof raw === 'string' ? raw.trim() : '';
      if (!token) {
        throw new ComputeAllocationError(
          'PROVIDER_UNAVAILABLE',
          `Explicit GCP access token environment variable '${cleanName}' is unset or empty (ambient gcloud/ADC scraping is disabled)`,
        );
      }
      return {
        accessToken: token,
        ...(typeof options?.expiresAtMs === 'number' ? { expiresAtMs: options.expiresAtMs } : {}),
      };
    },
  };
}

function validatePinnedGcpApiUrl(rawUrl: string): URL {
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new ComputeAllocationError('INVALID_INPUT', 'Refusing malformed URL in GCP HTTPS transport');
  }
  if (parsed.protocol !== 'https:') {
    throw new ComputeAllocationError(
      'INVALID_INPUT',
      `GCP HTTPS transport requires protocol 'https:' (refused '${parsed.protocol}')`,
    );
  }
  if (parsed.hostname.toLowerCase() !== DEFAULT_GCP_COMPUTE_API_HOST) {
    throw new ComputeAllocationError(
      'INVALID_INPUT',
      `GCP HTTPS transport is strictly pinned to '${PINNED_GCP_COMPUTE_BASE_URL}' (refused host '${parsed.hostname}')`,
    );
  }
  if (parsed.port !== '' && parsed.port !== '443') {
    throw new ComputeAllocationError(
      'INVALID_INPUT',
      `GCP HTTPS transport only permits HTTPS port 443 (refused port '${parsed.port}')`,
    );
  }
  if (parsed.username !== '' || parsed.password !== '') {
    throw new ComputeAllocationError('INVALID_INPUT', 'GCP HTTPS transport refuses credentials embedded in URL');
  }
  const decodedPath = decodeURIComponent(parsed.pathname);
  if (
    !parsed.pathname.startsWith(`${DEFAULT_GCP_COMPUTE_API_BASE_PATH}/`)
    || decodedPath.includes('..')
    || /[\0\r\n]/.test(decodedPath)
  ) {
    throw new ComputeAllocationError(
      'INVALID_INPUT',
      `GCP HTTPS transport is strictly pinned to '${PINNED_GCP_COMPUTE_BASE_URL}' (refused path '${parsed.pathname}')`,
    );
  }
  return parsed;
}

/**
 * First-party production GCE HTTPS transport strictly pinned to `https://compute.googleapis.com/compute/v1`.
 * Refuses any other host, protocol, port, or path prefix; enforces TLS 1.2+ certificate verification,
 * bounded per-request timeout, AbortSignal cancellation, bounded response buffering, and zero automatic redirects.
 * Performs ZERO ambient gcloud/ADC credential scraping and makes ZERO outbound calls until explicitly invoked.
 */
export function createGcpHttpsTransport(options: GcpHttpsTransportOptions = {}): GcpHttpTransport {
  const defaultTimeoutMs = Math.max(500, Math.min(options.defaultTimeoutMs ?? DEFAULT_HTTPS_TIMEOUT_MS, 60_000));
  const maxResponseBytes = Math.max(1024, Math.min(options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES, 32 * 1024 * 1024));
  const requestImpl = options.httpsRequest ?? https.request;

  return async (req: GcpHttpRequest): Promise<GcpHttpResponse> => {
    if (req.method !== 'GET' && req.method !== 'POST' && req.method !== 'DELETE') {
      throw new ComputeAllocationError('INVALID_INPUT', `Unsupported HTTP method for GCP HTTPS transport: ${String(req.method)}`);
    }
    const parsedUrl = validatePinnedGcpApiUrl(req.url);
    const timeoutMs = Math.max(500, Math.min(req.timeoutMs ?? defaultTimeoutMs, 60_000));

    return new Promise<GcpHttpResponse>((resolve, reject) => {
      let settled = false;
      const finishResolve = (res: GcpHttpResponse): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      };
      const finishReject = (err: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const bodyBuffer = req.body !== undefined ? Buffer.from(req.body, 'utf8') : undefined;
      const headers: Record<string, string> = {
        ...req.headers,
        ...(bodyBuffer !== undefined ? { 'content-length': String(bodyBuffer.byteLength) } : {}),
      };

      const clientReq = requestImpl(
        {
          protocol: 'https:',
          hostname: DEFAULT_GCP_COMPUTE_API_HOST,
          port: 443,
          method: req.method,
          path: `${parsedUrl.pathname}${parsedUrl.search}`,
          headers,
          rejectUnauthorized: true,
          minVersion: 'TLSv1.2',
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          res.on('data', (chunk: Buffer | string) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += buf.byteLength;
            if (totalBytes > maxResponseBytes) {
              res.destroy();
              clientReq.destroy();
              finishReject(new Error(`GCP HTTPS response exceeded maxResponseBytes (${maxResponseBytes})`));
              return;
            }
            chunks.push(buf);
          });
          res.on('end', () => {
            const respHeaders: Record<string, string> = {};
            for (const [k, v] of Object.entries(res.headers)) {
              if (typeof v === 'string') {
                respHeaders[k.toLowerCase()] = v;
              } else if (Array.isArray(v)) {
                respHeaders[k.toLowerCase()] = v.join(', ');
              }
            }
            finishResolve({
              status: res.statusCode ?? 0,
              bodyText: Buffer.concat(chunks).toString('utf8'),
              headers: respHeaders,
            });
          });
          res.on('error', (err) => {
            finishReject(new Error(`GCP HTTPS response stream error: ${err.message}`));
          });
        },
      );

      const onAbort = (): void => {
        clientReq.destroy();
        finishReject(new Error('GCP HTTPS request aborted'));
      };
      const timer = setTimeout(() => {
        clientReq.destroy();
        finishReject(new Error(`GCP HTTPS request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      if (typeof (timer as { unref?: () => void }).unref === 'function') {
        (timer as { unref: () => void }).unref();
      }

      const cleanup = (): void => {
        clearTimeout(timer);
        if (req.signal) {
          req.signal.removeEventListener('abort', onAbort);
        }
      };

      if (req.signal) {
        if (req.signal.aborted) {
          onAbort();
          return;
        }
        req.signal.addEventListener('abort', onAbort, { once: true });
      }

      clientReq.on('timeout', () => {
        clientReq.destroy();
        finishReject(new Error(`GCP HTTPS socket timed out after ${timeoutMs}ms`));
      });
      clientReq.on('error', (err) => {
        finishReject(new Error(`GCP HTTPS request failed: ${err.message}`));
      });

      if (bodyBuffer !== undefined) {
        clientReq.write(bodyBuffer);
      }
      clientReq.end();
    });
  };
}

function createLoopbackScopedChannelTransport(options: {
  readonly defaultTimeoutMs: number;
  readonly maxResponseBytes: number;
  readonly httpRequest?: typeof http.request;
}): GcpScopedChannelTransport {
  const requestImpl = options.httpRequest ?? http.request;

  return async (req: GcpScopedChannelRequest): Promise<GcpScopedChannelResponse> => {
    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url);
    } catch {
      throw new ComputeAllocationError('INVALID_INPUT', 'Malformed URL in GCP loopback scoped channel', {
        noRuntimeEffects: true,
        preSubmitRefused: true,
      });
    }
    if (parsedUrl.protocol !== 'http:' || parsedUrl.hostname !== '127.0.0.1') {
      throw new ComputeAllocationError(
        'INVALID_INPUT',
        `GCP loopback scoped job channel is strictly pinned to http://127.0.0.1:<port> (refused ${parsedUrl.origin})`,
        { noRuntimeEffects: true, preSubmitRefused: true },
      );
    }
    const portNum = Number(parsedUrl.port);
    if (!Number.isInteger(portNum) || portNum < 1 || portNum > 65535) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid loopback port in GCP scoped job channel: ${parsedUrl.port}`, {
        noRuntimeEffects: true,
        preSubmitRefused: true,
      });
    }
    const timeoutMs = Math.max(500, Math.min(req.timeoutMs ?? options.defaultTimeoutMs, 300_000));

    return new Promise<GcpScopedChannelResponse>((resolve, reject) => {
      let settled = false;
      const finishResolve = (res: GcpScopedChannelResponse): void => {
        if (settled) return;
        settled = true;
        cleanup();
        resolve(res);
      };
      const finishReject = (err: Error): void => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(err);
      };

      const bodyBuffer = req.body !== undefined ? Buffer.from(req.body, 'utf8') : undefined;
      const headers: Record<string, string> = {
        ...req.headers,
        ...(bodyBuffer !== undefined ? { 'content-length': String(bodyBuffer.byteLength) } : {}),
      };

      const clientReq = requestImpl(
        {
          protocol: 'http:',
          hostname: '127.0.0.1',
          port: portNum,
          method: req.method,
          path: `${parsedUrl.pathname}${parsedUrl.search}`,
          headers,
          timeout: timeoutMs,
        },
        (res) => {
          const chunks: Buffer[] = [];
          let totalBytes = 0;
          res.on('data', (chunk: Buffer | string) => {
            const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
            totalBytes += buf.byteLength;
            if (totalBytes > options.maxResponseBytes) {
              res.destroy();
              clientReq.destroy();
              finishReject(new Error(`GCP scoped channel response exceeded maxResponseBytes (${options.maxResponseBytes})`));
              return;
            }
            chunks.push(buf);
          });
          res.on('end', () => {
            finishResolve({
              status: res.statusCode ?? 0,
              bodyText: Buffer.concat(chunks).toString('utf8'),
            });
          });
          res.on('error', (err) => {
            finishReject(new Error(`GCP scoped channel response error: ${err.message}`));
          });
        },
      );

      const onAbort = (): void => {
        clientReq.destroy();
        finishReject(new Error('GCP scoped channel request aborted'));
      };
      const timer = setTimeout(() => {
        clientReq.destroy();
        finishReject(new Error(`GCP scoped channel request timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      if (typeof (timer as { unref?: () => void }).unref === 'function') {
        (timer as { unref: () => void }).unref();
      }

      const cleanup = (): void => {
        clearTimeout(timer);
        if (req.signal) {
          req.signal.removeEventListener('abort', onAbort);
        }
      };

      if (req.signal) {
        if (req.signal.aborted) {
          onAbort();
          return;
        }
        req.signal.addEventListener('abort', onAbort, { once: true });
      }

      clientReq.on('timeout', () => {
        clientReq.destroy();
        finishReject(new Error(`GCP scoped channel socket timed out after ${timeoutMs}ms`));
      });
      clientReq.on('error', (err) => {
        finishReject(new Error(`GCP scoped channel request failed: ${err.message}`));
      });

      if (bodyBuffer !== undefined) {
        clientReq.write(bodyBuffer);
      }
      clientReq.end();
    });
  };
}

/**
 * First-party scoped GCE job & artifact channel talking strictly to an owner-forwarded loopback SSH/IAP
 * tunnel (`http://127.0.0.1:<loopbackPort>/v1/jobs/...`) authenticated with a per-allocation ephemeral bearer token.
 * Fails closed (`PROVIDER_UNAVAILABLE`, `noRuntimeEffects: true`) when `enabled !== true`.
 * Performs ZERO ambient SSH key or gcloud credential scraping and ZERO outbound remote network calls.
 */
export function createGcpLoopbackSshJobChannel(options: GcpLoopbackSshJobChannelOptions): GcpScopedJobChannel {
  const projectId = options.projectId.trim();
  if (!GCP_PROJECT_PATTERN.test(projectId)) {
    throw new ComputeAllocationError('INVALID_INPUT', `Invalid GCP projectId for scoped job channel: ${String(options.projectId)}`);
  }
  const zone = options.zone.trim();
  if (!GCP_ZONE_PATTERN.test(zone)) {
    throw new ComputeAllocationError('INVALID_INPUT', `Invalid GCP zone for scoped job channel: ${String(options.zone)}`);
  }
  if (!Number.isInteger(options.loopbackPort) || options.loopbackPort < 1 || options.loopbackPort > 65535) {
    throw new ComputeAllocationError('INVALID_INPUT', `Invalid GCP scoped job channel loopbackPort: ${String(options.loopbackPort)}`);
  }
  const staticToken = typeof options.channelToken === 'string' ? options.channelToken.trim() : '';
  if (!staticToken && !options.getChannelToken) {
    throw new ComputeAllocationError('INVALID_INPUT', 'GCP scoped job channel requires a non-empty per-allocation channelToken');
  }
  const resolveChannelToken = (): string => {
    try {
      const raw = options.getChannelToken ? options.getChannelToken() : staticToken;
      const token = typeof raw === 'string' ? raw.trim() : '';
      if (!token) {
        throw new ComputeAllocationError(
          'PROVIDER_UNAVAILABLE',
          'GCP scoped job channel bearer token is unset or empty',
          { noRuntimeEffects: true, preSubmitRefused: true },
        );
      }
      return token;
    } catch (err) {
      if (err instanceof ComputeAllocationError) {
        throw new ComputeAllocationError(err.code, err.message, {
          cause: err,
          noRuntimeEffects: true,
          preSubmitRefused: true,
        });
      }
      throw new ComputeAllocationError(
        'PROVIDER_UNAVAILABLE',
        `GCP scoped job channel bearer token unavailable: ${err instanceof Error ? err.message : String(err)}`,
        { cause: err, noRuntimeEffects: true, preSubmitRefused: true },
      );
    }
  };

  const requestTimeoutMs = Math.max(500, Math.min(options.requestTimeoutMs ?? 30_000, 300_000));
  const maxResponseBytes = Math.max(1024, Math.min(options.maxResponseBytes ?? DEFAULT_MAX_RESPONSE_BYTES, 32 * 1024 * 1024));
  const transport = options.transport ?? createLoopbackScopedChannelTransport({
    defaultTimeoutMs: requestTimeoutMs,
    maxResponseBytes,
    httpRequest: options.httpRequest,
  });
  const baseUrl = `http://127.0.0.1:${options.loopbackPort}`;

  const assertOwnedRef = (externalInstanceRef: string): { readonly projectId: string; readonly zone: string; readonly instanceName: string } => {
    const parsed = parseInstanceRef(externalInstanceRef);
    if (parsed.projectId !== projectId || parsed.zone !== zone) {
      throw new ComputeAllocationError(
        'INVALID_INPUT',
        `GCE scoped channel ref mismatch: expected projects/${projectId}/zones/${zone}/instances/*, got ${externalInstanceRef}`,
        { noRuntimeEffects: true, preSubmitRefused: true },
      );
    }
    return parsed;
  };

  return {
    mode: 'loopback_ssh_tunnel',
    enabled: options.enabled === true,

    async checkHealth() {
      if (options.enabled !== true) {
        throw new ComputeAllocationError(
          'PROVIDER_UNAVAILABLE',
          'GCP loopback SSH scoped job channel is disabled (fail-closed; no health check sent)',
          { noRuntimeEffects: true, preSubmitRefused: true },
        );
      }
      const channelToken = resolveChannelToken();
      let res: GcpScopedChannelResponse;
      try {
        res = await transport({
          method: 'GET',
          url: `${baseUrl}/v1/health`,
          headers: {
            authorization: `Bearer ${channelToken}`,
            accept: 'application/json',
          },
          timeoutMs: Math.min(requestTimeoutMs, 10_000),
        });
      } catch (err) {
        throw new ComputeAllocationError(
          'PROVIDER_UNAVAILABLE',
          `GCP scoped workload receiver health check failed: ${err instanceof Error ? err.message : String(err)}`,
          { cause: err, noRuntimeEffects: true, preSubmitRefused: true },
        );
      }
      if (res.status < 200 || res.status >= 300) {
        throw new ComputeAllocationError(
          'PROVIDER_UNAVAILABLE',
          `GCP scoped workload receiver /v1/health returned HTTP ${res.status}: ${res.bodyText.slice(0, 200)}`,
          { noRuntimeEffects: true, preSubmitRefused: true },
        );
      }
      const parsed = parseJsonObject<Record<string, unknown>>(res.bodyText);
      if (
        !parsed
        || parsed.ok !== true
        || typeof parsed.receiverId !== 'string' || !parsed.receiverId.trim()
        || typeof parsed.bindingId !== 'string' || !parsed.bindingId.trim()
        || typeof parsed.allocationId !== 'string' || !parsed.allocationId.trim()
        || typeof parsed.projectId !== 'string' || !parsed.projectId.trim()
        || typeof parsed.zone !== 'string' || !parsed.zone.trim()
        || typeof parsed.instanceName !== 'string' || !parsed.instanceName.trim()
        || typeof parsed.instanceId !== 'string' || !parsed.instanceId.trim()
        || typeof parsed.capabilityScope !== 'string' || !parsed.capabilityScope.trim()
        || typeof parsed.version !== 'string' || !parsed.version.trim()
      ) {
        throw new ComputeAllocationError(
          'INVALID_STATE',
          'GCP scoped workload receiver /v1/health returned malformed or incomplete identity payload',
          { noRuntimeEffects: true, preSubmitRefused: true },
        );
      }
      return {
        ok: true,
        receiverId: parsed.receiverId.trim(),
        bindingId: parsed.bindingId.trim(),
        allocationId: parsed.allocationId.trim(),
        projectId: parsed.projectId.trim(),
        zone: parsed.zone.trim(),
        instanceName: parsed.instanceName.trim(),
        instanceId: parsed.instanceId.trim(),
        capabilityScope: parsed.capabilityScope.trim(),
        version: parsed.version.trim(),
      };
    },

    async submitJob(externalInstanceRef, bundle, jobOptions) {
      if (options.enabled !== true) {
        throw new ComputeAllocationError(
          'PROVIDER_UNAVAILABLE',
          'GCP loopback SSH scoped job channel is disabled (fail-closed; no remote execution attempted)',
          { noRuntimeEffects: true, preSubmitRefused: true },
        );
      }
      assertOwnedRef(externalInstanceRef);
      try {
        assertZeroCredentialMountOrEnv(
          {
            mountAllowlist: bundle.mountAllowlist,
            mounts: bundle.mounts,
            env: bundle.env,
            args: bundle.args,
          },
          options.guardRoots,
        );
        assertAllowedGcpValidationEnv(bundle.env);
        for (const file of bundle.files) {
          assertSafeComputeRelativePath(file.relativePath, 'gcp scoped job bundle file');
        }
      } catch (err) {
        if (err instanceof ComputeAllocationError) {
          throw new ComputeAllocationError(err.code, err.message, {
            cause: err,
            noRuntimeEffects: true,
            preSubmitRefused: true,
          });
        }
        throw err;
      }

      const channelToken = resolveChannelToken();
      const res = await transport({
        method: 'POST',
        url: `${baseUrl}/v1/jobs/${encodeURIComponent(bundle.operationId)}/run`,
        headers: {
          [GCP_JOB_HEADER]: gcpJobBinding(jobOptions?.identity, externalInstanceRef, bundle.operationId, 'run'),
          authorization: `Bearer ${channelToken}`,
          'content-type': 'application/json',
          accept: 'application/json',
        },
        body: JSON.stringify({
          externalInstanceRef,
          operationId: bundle.operationId,
          ...(jobOptions?.identity?.allocationId ? { allocationId: jobOptions.identity.allocationId } : {}),
          ...(jobOptions?.identity?.bindingId ? { bindingId: jobOptions.identity.bindingId } : {}),
          ...(jobOptions?.identity?.instanceId ? { instanceId: jobOptions.identity.instanceId } : {}),
          command: bundle.command,
          args: bundle.args,
          files: bundle.files,
          timeoutSeconds: bundle.timeoutSeconds,
          ...(bundle.env !== undefined ? { env: bundle.env } : {}),
        }),
        ...(jobOptions?.signal ? { signal: jobOptions.signal } : {}),
        timeoutMs: Math.max(requestTimeoutMs, (bundle.timeoutSeconds + 5) * 1000),
      });

      if (res.status < 200 || res.status >= 300) {
        // After transport dispatch, remote acceptance/execution state is unknown unless explicitly proven pre-submit.
        throw new Error(`GCP scoped job channel returned HTTP ${res.status}: ${res.bodyText.slice(0, 200)}`);
      }
      const parsed = parseJsonObject<{ exitCode?: unknown; summary?: unknown; jobBinding?: unknown }>(res.bodyText);
      if (parsed?.jobBinding !== gcpJobBinding(jobOptions?.identity, externalInstanceRef, bundle.operationId, 'run')) {
        throw new Error('GCP run response does not match the admitted job recipient');
      }
      if (!parsed || typeof parsed.exitCode !== 'number' || !Number.isInteger(parsed.exitCode)) {
        throw new Error('GCP scoped job channel returned malformed job execution response');
      }
      const summary = typeof parsed.summary === 'string' && parsed.summary.trim()
        ? parsed.summary.trim()
        : `GCE scoped job ${bundle.operationId} exited with code ${parsed.exitCode}`;
      return { exitCode: parsed.exitCode, summary };
    },

    async cancelJob(externalInstanceRef, operationId, reason = 'Job cancelled', recipient) {
      if (options.enabled !== true) {
        return {
          cancelled: false,
          workloadExited: false,
          allocationReusable: false,
          detail: 'GCP loopback SSH scoped job channel is disabled',
        };
      }
      assertOwnedRef(externalInstanceRef);
      try {
        const channelToken = resolveChannelToken();
        const res = await transport({
          method: 'POST',
          url: `${baseUrl}/v1/jobs/${encodeURIComponent(operationId)}/cancel`,
          headers: {
            [GCP_JOB_HEADER]: gcpJobBinding(recipient, externalInstanceRef, operationId, 'cancel'),
            authorization: `Bearer ${channelToken}`,
            'content-type': 'application/json',
            accept: 'application/json',
          },
          body: JSON.stringify({
            externalInstanceRef,
            operationId,
            reason,
          }),
          timeoutMs: Math.min(requestTimeoutMs, 10_000),
        });
        if (res.status < 200 || res.status >= 300) {
          return {
            cancelled: false,
            workloadExited: false,
            allocationReusable: false,
            detail: `GCP scoped channel cancel returned HTTP ${res.status}: ${res.bodyText.slice(0, 200)}`,
          };
        }
        const parsed = parseJsonObject<{
          jobBinding?: unknown;
          cancelled?: unknown;
          workloadExited?: unknown;
          allocationReusable?: unknown;
          status?: unknown;
          detail?: unknown;
        }>(res.bodyText);
        if (parsed?.jobBinding !== gcpJobBinding(recipient, externalInstanceRef, operationId, 'cancel')) {
          throw new Error('GCP cancellation response does not match the admitted job recipient');
        }
        const cancelled = parsed?.cancelled === true;
        const workloadExited = parsed?.workloadExited === true;
        const allocationReusable = parsed?.allocationReusable === true && workloadExited;
        return {
          cancelled,
          workloadExited,
          allocationReusable,
          ...(typeof parsed?.status === 'string' ? { status: parsed.status } : {}),
          detail: typeof parsed?.detail === 'string' && parsed.detail.trim()
            ? parsed.detail.trim()
            : `GCP scoped channel cancel response (cancelled=${String(cancelled)}, workloadExited=${String(workloadExited)})`,
        };
      } catch (error) {
        return {
          cancelled: false,
          workloadExited: false,
          allocationReusable: false,
          detail: `GCP scoped channel cancel failed: ${error instanceof Error ? error.message : String(error)}`,
        };
      }
    },

    async collectArtifacts(externalInstanceRef, operationId, recipient) {
      if (options.enabled !== true) {
        throw new ComputeAllocationError(
          'PROVIDER_UNAVAILABLE',
          'GCP loopback SSH scoped artifact channel is disabled',
          { noRuntimeEffects: true, preSubmitRefused: true },
        );
      }
      assertOwnedRef(externalInstanceRef);
      const channelToken = resolveChannelToken();
      const res = await transport({
        method: 'GET',
        url: `${baseUrl}/v1/jobs/${encodeURIComponent(operationId)}/artifacts`,
        headers: {
          [GCP_JOB_HEADER]: gcpJobBinding(recipient, externalInstanceRef, operationId, 'artifacts'),
          authorization: `Bearer ${channelToken}`,
          accept: 'application/json',
        },
        timeoutMs: requestTimeoutMs,
      });
      if (res.status < 200 || res.status >= 300) {
        throw new Error(`GCP scoped artifact channel returned HTTP ${res.status}: ${res.bodyText.slice(0, 200)}`);
      }
      let parsed: unknown;
      try {
        parsed = JSON.parse(res.bodyText || '[]');
      } catch {
        throw new Error('GCP scoped artifact channel returned malformed JSON');
      }
      if ((parsed as { jobBinding?: unknown } | null)?.jobBinding !== gcpJobBinding(recipient, externalInstanceRef, operationId, 'artifacts')) {
        throw new Error('GCP artifact response does not match the admitted job recipient');
      }
      const rawItems = (parsed as { artifacts?: unknown }).artifacts;
      if (!Array.isArray(rawItems)) {
        throw new Error('GCP scoped artifact channel response must include bound artifacts');
      }
      return rawItems.map((entry) => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) {
          throw new Error('GCP scoped artifact channel entry must be an object');
        }
        const obj = entry as Record<string, unknown>;
        const relativePath = typeof obj.relativePath === 'string' ? obj.relativePath : '';
        assertSafeComputeRelativePath(relativePath, 'gcp scoped artifact relativePath');
        const sha256 = typeof obj.sha256 === 'string' ? obj.sha256.trim().toLowerCase() : '';
        if (!SHA256_HEX_PATTERN.test(sha256)) {
          throw new ComputeAllocationError(
            'ARTIFACT_HASH_MISMATCH',
            `GCP scoped artifact '${relativePath}' declared invalid sha256`,
          );
        }
        const contentBase64 = typeof obj.contentBase64 === 'string' ? obj.contentBase64 : '';
        const bytes = decodeStrictChannelBase64(contentBase64);
        if (!bytes) {
          throw new ComputeAllocationError(
            'ARTIFACT_HASH_MISMATCH',
            `GCP scoped artifact '${relativePath}' contained malformed contentBase64`,
          );
        }
        const actualSha256 = createHash('sha256').update(bytes).digest('hex');
        if (actualSha256 !== sha256) {
          throw new ComputeAllocationError(
            'ARTIFACT_HASH_MISMATCH',
            `GCP scoped artifact '${relativePath}' SHA-256 mismatch (declared ${sha256}, computed ${actualSha256})`,
          );
        }
        return {
          relativePath,
          contentBase64: bytes.toString('base64'),
          sha256: actualSha256,
          mediaType: typeof obj.mediaType === 'string' && obj.mediaType.trim()
            ? obj.mediaType.trim()
            : 'application/octet-stream',
        };
      });
    },
  };
}

/**
 * Sanctioned official Google Cloud Compute Engine REST API v1 driver (`compute.googleapis.com/compute/v1`).
 *
 * Explicitly distinct from consumer Google Colab (which remains permanently `PROVIDER_BANNED` 403).
 *
 * Security & cost-control invariants:
 * - ZERO automatic ambient gcloud / ADC credential scraping: requires an explicit `GcpAccessTokenProvider`.
 * - ZERO outbound network calls without an explicit configured `GcpHttpTransport` (fails closed when omitted).
 * - Uses official GCE `requestId` UUID idempotency on create/stop/delete operations and bounded zone operation polling
 *   that inspects `payload.error` / `payload.error.errors` on BOTH immediate `DONE` and polled `DONE`.
 * - Strictly verifies `projectId`, `zone`, `name`, `labels['lattice-allocation-id']`, `labels['lattice-managed-by']`,
 *   and `status === 'RUNNING'` on provision and `409` conflict recovery; rejects cross-project/cross-zone refs before any API call.
 * - Paginates `GET /instances` and inspects pending/in-flight zone `insert` operations via `GET /operations` in `findAllocationById()`.
 * - Enforces GCE native `scheduling.maxRunDuration` + `scheduling.instanceTerminationAction: 'DELETE'`,
 *   `serviceAccounts: []`, `block-project-ssh-keys: 'true'`, and boot disk `autoDelete: true`.
 * - Truthfully reports `allocationReusable: false` on whole-VM `instances.stop` (which clears GCE `maxRunDuration`)
 *   so `ComputeAllocationManager` immediately destroys the stopped VM rather than relying on `maxRunDuration`.
 * - Honestly discloses `supportsHardBillingCap: false`, `supportsProviderSideHardTtl: true`, and conservative non-CPU overhead.
 */
export class GcpComputeProvider implements ComputeAllocationProvider {
  readonly driverId: string;
  private readonly displayName: string;
  private readonly projectId: string;
  private readonly zone: string;
  private readonly defaultMachineType: string;
  private readonly allowedMachineTypes: ReadonlySet<string>;
  private readonly sourceImage: string;
  private readonly network: string;
  private readonly bootDiskSizeGb: number;
  private readonly maxTtlSeconds: number;
  private readonly apiHost: string;
  private readonly apiBasePath: string;
  private readonly tokenProvider?: GcpAccessTokenProvider;
  private readonly transport?: GcpHttpTransport;
  private readonly scopedJobChannel?: GcpScopedJobChannel;
  private readonly jobExecutor?: GcpJobExecutor;
  private readonly artifactCollector?: GcpArtifactCollector;
  private readonly acknowledgeNoGcpHardDollarCap: boolean;
  private readonly maxValidationBudgetUsd?: number;
  private readonly ownerLabel: string;
  private readonly requireExecutionChannel: boolean;
  private readonly operationPollIntervalMs: number;
  private readonly operationPollMaxAttempts: number;
  private readonly operationTimeoutMs: number;
  private readonly maxListPages: number;
  private readonly sleep: (ms: number, signal?: AbortSignal) => Promise<void>;
  private readonly guardRoots?: ComputeCredentialGuardRoots;
  private readonly disabledReason?: string;
  private readonly now: () => Date;
  private readonly jobRecipients = new Map<string, Map<string, GcpJobRecipient>>();
  private readonly activeJobs = new Map<string, AbortController>();
  private readonly instanceMachineTypes = new Map<string, string>();
  private readonly pendingCreates = new Map<string, GcpPendingCreateRecord>();
  private readonly recordedIdentities = new Map<string, GcpRecordedInstanceIdentity>();

  constructor(options: GcpComputeProviderOptions) {
    const driverId = (options.driverId ?? 'gcp-compute').trim();
    if (isForbiddenDriverId(driverId)) {
      throw new ComputeAllocationError(
        'PROVIDER_BANNED',
        `Invalid or disallowed GCP compute driverId: ${String(options.driverId)}`,
      );
    }
    const projectId = options.projectId.trim();
    if (!GCP_PROJECT_PATTERN.test(projectId)) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid GCP projectId: ${String(options.projectId)}`);
    }
    const zone = options.zone.trim();
    if (!GCP_ZONE_PATTERN.test(zone)) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid GCP zone: ${String(options.zone)}`);
    }
    const allowedList = options.allowedMachineTypes && options.allowedMachineTypes.length > 0
      ? options.allowedMachineTypes
      : [...DEFAULT_ALLOWED_TIERS];
    for (const tier of allowedList) {
      if (!(tier in GCP_VALIDATION_MACHINE_TIERS)) {
        throw new ComputeAllocationError('INVALID_INPUT', `Unsupported GCE machine tier in allowlist: ${tier}`);
      }
    }
    const allowedSet = new Set(allowedList);
    const defaultMachineType = (options.defaultMachineType ?? 'e2-micro').trim();
    if (!allowedSet.has(defaultMachineType)) {
      throw new ComputeAllocationError(
        'INVALID_INPUT',
        `defaultMachineType '${defaultMachineType}' is not in allowedMachineTypes`,
      );
    }
    const maxTtlSeconds = options.maxTtlSeconds ?? 1800;
    if (!Number.isInteger(maxTtlSeconds) || maxTtlSeconds < 30 || maxTtlSeconds > 7200) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid GCP maxTtlSeconds: ${String(maxTtlSeconds)}`);
    }
    if (
      options.maxValidationBudgetUsd !== undefined
      && (typeof options.maxValidationBudgetUsd !== 'number'
        || !Number.isFinite(options.maxValidationBudgetUsd)
        || options.maxValidationBudgetUsd <= 0)
    ) {
      throw new ComputeAllocationError(
        'INVALID_INPUT',
        `Invalid GCP maxValidationBudgetUsd: ${String(options.maxValidationBudgetUsd)}`,
      );
    }
    const apiHost = (options.apiHost ?? DEFAULT_GCP_COMPUTE_API_HOST).trim();
    if (!SAFE_API_HOST_PATTERN.test(apiHost)) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid GCP apiHost: ${String(options.apiHost)}`);
    }
    const apiBasePath = (options.apiBasePath ?? DEFAULT_GCP_COMPUTE_API_BASE_PATH).trim();
    if (!apiBasePath.startsWith('/') || /[\0\r\n\s]/.test(apiBasePath)) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid GCP apiBasePath: ${String(options.apiBasePath)}`);
    }

    const resolvedScopedChannel = options.scopedJobChannel
      ?? (options.workloadEndpoint
        ? createGcpLoopbackSshJobChannel({
            enabled: options.workloadEndpoint.enabled ?? true,
            projectId,
            zone,
            loopbackPort: options.workloadEndpoint.loopbackPort,
            ...(options.workloadEndpoint.channelToken !== undefined
              ? { channelToken: options.workloadEndpoint.channelToken }
              : {}),
            ...(options.workloadEndpoint.getChannelToken
              ? { getChannelToken: options.workloadEndpoint.getChannelToken }
              : {}),
            ...(options.workloadEndpoint.requestTimeoutMs !== undefined
              ? { requestTimeoutMs: options.workloadEndpoint.requestTimeoutMs }
              : {}),
            ...(options.workloadEndpoint.maxResponseBytes !== undefined
              ? { maxResponseBytes: options.workloadEndpoint.maxResponseBytes }
              : {}),
            ...(options.workloadEndpoint.transport ? { transport: options.workloadEndpoint.transport } : {}),
            ...(options.workloadEndpoint.httpRequest ? { httpRequest: options.workloadEndpoint.httpRequest } : {}),
            ...(options.guardRoots ? { guardRoots: options.guardRoots } : {}),
          })
        : undefined);

    this.driverId = driverId;
    this.displayName = options.displayName ?? 'Google Cloud Compute Engine (Official GCE v1 API)';
    this.projectId = projectId;
    this.zone = zone;
    this.defaultMachineType = defaultMachineType;
    this.allowedMachineTypes = allowedSet;
    this.sourceImage = (options.sourceImage ?? DEFAULT_SOURCE_IMAGE).trim();
    this.network = (options.network ?? 'global/networks/default').trim();
    this.bootDiskSizeGb = Math.max(10, Math.min(100, Math.floor(options.bootDiskSizeGb ?? 10)));
    this.maxTtlSeconds = maxTtlSeconds;
    this.apiHost = apiHost;
    this.apiBasePath = apiBasePath.replace(/\/+$/, '');
    this.tokenProvider = options.tokenProvider;
    this.transport = options.transport;
    this.scopedJobChannel = resolvedScopedChannel;
    this.jobExecutor = options.jobExecutor;
    this.artifactCollector = options.artifactCollector;
    this.acknowledgeNoGcpHardDollarCap = options.acknowledgeNoGcpHardDollarCap === true;
    this.maxValidationBudgetUsd = options.maxValidationBudgetUsd;
    this.ownerLabel = sanitizeGcpLabelValue(options.ownerLabel ?? 'lattice-aspect');
    this.requireExecutionChannel = options.requireExecutionChannel === true;
    this.operationPollIntervalMs = Math.max(0, Math.min(options.operationPollIntervalMs ?? DEFAULT_OP_POLL_INTERVAL_MS, 10_000));
    this.operationPollMaxAttempts = Math.max(1, Math.min(Math.floor(options.operationPollMaxAttempts ?? DEFAULT_OP_POLL_MAX_ATTEMPTS), 120));
    this.operationTimeoutMs = Math.max(50, Math.min(options.operationTimeoutMs ?? DEFAULT_OP_TIMEOUT_MS, 300_000));
    this.maxListPages = Math.max(1, Math.min(Math.floor(options.maxListPages ?? DEFAULT_MAX_LIST_PAGES), 200));
    this.sleep = options.sleep ?? defaultSleep;
    this.guardRoots = options.guardRoots;
    this.disabledReason = options.disabledReason?.trim() || undefined;
    this.now = options.now ?? (() => new Date());
  }

  /** Returns tracked pending create metadata for an unsettled allocation, if any. */
  getPendingCreate(allocationId: string): GcpPendingCreateRecord | undefined {
    return this.pendingCreates.get(allocationId);
  }

  /**
   * Computes deterministic non-secret expected GCE resource identity BEFORE calling `provision()`
   * so `ComputeAllocationManager` can persist expected custody metadata write-ahead in SQLite.
   */
  prepareProvisionIdentity(allocationId: string, _spec?: ComputeLeaseRequest): ComputeResourceIdentity {
    const instanceName = deriveGcpInstanceName(allocationId);
    const expectedRef = `projects/${this.projectId}/zones/${this.zone}/instances/${instanceName}`;
    const bindingId = deriveGcpBindingId(this.projectId, this.zone, allocationId);
    const createRequestId = deriveGcpRequestIdUuid(`gcp-provision:${this.projectId}:${this.zone}:${allocationId}`);
    return {
      providerKind: 'gcp_ephemeral',
      externalInstanceRef: expectedRef,
      allocationId,
      projectId: this.projectId,
      zone: this.zone,
      instanceName,
      bindingId,
      createRequestId,
    };
  }

  /** Returns pending non-secret create identity metadata (including observed `createOperationName` / `targetId`) if any. */
  getPendingResourceIdentity(allocationId: string): ComputeResourceIdentity | undefined {
    const pending = this.pendingCreates.get(allocationId);
    if (!pending) return undefined;
    return {
      providerKind: 'gcp_ephemeral',
      externalInstanceRef: pending.expectedRef,
      allocationId: pending.allocationId,
      projectId: this.projectId,
      zone: this.zone,
      instanceName: pending.instanceName,
      bindingId: pending.bindingId ?? deriveGcpBindingId(this.projectId, this.zone, pending.allocationId),
      ...(pending.targetId ? { numericInstanceId: pending.targetId } : {}),
      ...(pending.operationName ? { createOperationName: pending.operationName } : {}),
      createRequestId: pending.requestId,
    };
  }

  /**
   * Rehydrates durable non-secret GCE ownership identity from SQLite into memory before provider operations.
   * Strictly validates projectId, zone, and externalInstanceRef ownership and NEVER overwrites a conflicting
   * existing `instanceId` or `bindingId`.
   */
  rehydrateResourceIdentity(identity: ComputeResourceIdentity): void {
    if (!identity || typeof identity !== 'object') return;
    if (identity.projectId !== undefined && identity.projectId.trim() !== this.projectId) return;
    if (identity.zone !== undefined && identity.zone.trim() !== this.zone) return;

    let parsed: { readonly projectId: string; readonly zone: string; readonly instanceName: string };
    try {
      parsed = this.parseOwnedInstanceRef(identity.externalInstanceRef);
    } catch {
      return;
    }
    if (identity.instanceName !== undefined && identity.instanceName.trim() !== parsed.instanceName) {
      return;
    }
    const allocationId = typeof identity.allocationId === 'string' ? identity.allocationId.trim() : '';
    if (!allocationId) return;
    if (deriveGcpInstanceName(allocationId) !== parsed.instanceName) return;

    const externalInstanceRef = `projects/${parsed.projectId}/zones/${parsed.zone}/instances/${parsed.instanceName}`;
    const incomingInstanceId = extractNumericInstanceId(identity.numericInstanceId);
    const incomingBindingId = typeof identity.bindingId === 'string' && identity.bindingId.trim()
      ? identity.bindingId.trim()
      : undefined;

    const existing = this.recordedIdentities.get(externalInstanceRef);
    if (existing?.instanceId && incomingInstanceId && existing.instanceId !== incomingInstanceId) {
      return;
    }
    if (existing?.bindingId && incomingBindingId && existing.bindingId !== incomingBindingId) {
      return;
    }

    const merged: GcpRecordedInstanceIdentity = {
      externalInstanceRef,
      projectId: this.projectId,
      zone: this.zone,
      instanceName: parsed.instanceName,
      allocationLabel: existing?.allocationLabel ?? sanitizeGcpLabelValue(allocationId),
      allocationId: existing?.allocationId ?? allocationId,
      ...(existing?.bindingId ?? incomingBindingId ? { bindingId: existing?.bindingId ?? incomingBindingId } : {}),
      ...(existing?.instanceId ?? incomingInstanceId ? { instanceId: existing?.instanceId ?? incomingInstanceId } : {}),
    };
    this.recordedIdentities.set(externalInstanceRef, merged);
  }

  /** Returns the recorded live VM identity (non-secret bindingId + numeric GCE instanceId) for a provisioned ref. */
  getRecordedInstanceIdentity(externalInstanceRef: string): GcpRecordedInstanceIdentity | undefined {
    return this.recordedIdentities.get(externalInstanceRef);
  }

  private resolveExecutionReadiness(): { readonly executionReady: boolean; readonly executionReadyReason?: string } {
    if (this.disabledReason) {
      return { executionReady: false, executionReadyReason: this.disabledReason };
    }
    if (!this.transport || !this.tokenProvider) {
      return {
        executionReady: false,
        executionReadyReason: 'GCP Compute Engine transport and explicit token provider must both be configured',
      };
    }
    if (this.scopedJobChannel) {
      if (this.scopedJobChannel.enabled === false) {
        return {
          executionReady: false,
          executionReadyReason: 'GCP scoped workload execution channel is disabled (lifecycle-only mode)',
        };
      }
      return { executionReady: true };
    }
    if (this.jobExecutor) {
      return { executionReady: true };
    }
    return {
      executionReady: false,
      executionReadyReason: 'GCP workload execution channel is not configured (lifecycle-only mode; configure an authenticated loopback workloadEndpoint / scopedJobChannel for job execution)',
    };
  }

  private parseOwnedInstanceRef(ref: string): { readonly projectId: string; readonly zone: string; readonly instanceName: string } {
    const parsed = parseInstanceRef(ref);
    if (parsed.projectId !== this.projectId || parsed.zone !== this.zone) {
      throw new ComputeAllocationError(
        'INVALID_INPUT',
        `GCE externalInstanceRef project/zone mismatch: provider owns projects/${this.projectId}/zones/${this.zone}, refused '${ref}'`,
        { noRuntimeEffects: true, preSubmitRefused: true },
      );
    }
    return parsed;
  }

  private computeNonCpuOverheadUsdPerHour(): number {
    const diskUsdPerHour = this.bootDiskSizeGb * GCP_BOOT_DISK_USD_PER_GB_HOUR;
    return Number((diskUsdPerHour + GCP_NON_CPU_BUFFER_USD_PER_HOUR).toFixed(6));
  }

  private computeTierTotalUsdPerHour(tier: GcpMachineTierPricing): {
    readonly totalUsdPerHour: number;
    readonly nonCpuOverheadUsdPerHour: number;
  } {
    const nonCpuOverheadUsdPerHour = this.computeNonCpuOverheadUsdPerHour();
    const totalUsdPerHour = Number((tier.estimatedUsdPerHour + nonCpuOverheadUsdPerHour).toFixed(6));
    return { totalUsdPerHour, nonCpuOverheadUsdPerHour };
  }

  private buildZoneUrl(suffix: string, query?: Record<string, string>): string {
    const scheme = 'https';
    const base = `${scheme}://${this.apiHost}${this.apiBasePath}/projects/${this.projectId}/zones/${this.zone}${suffix}`;
    if (!query || Object.keys(query).length === 0) {
      return base;
    }
    const params = new URLSearchParams(query);
    return `${base}?${params.toString()}`;
  }

  private resolveMachineTier(spec?: Readonly<Record<string, unknown>>): GcpMachineTierPricing {
    const requested = typeof spec?.machineType === 'string' && spec.machineType.trim()
      ? spec.machineType.trim()
      : this.defaultMachineType;
    if (!this.allowedMachineTypes.has(requested)) {
      throw new ComputeAllocationError(
        'INVALID_INPUT',
        `GCE machineType '${requested}' is not permitted (allowed: ${[...this.allowedMachineTypes].join(', ')})`,
      );
    }
    return GCP_VALIDATION_MACHINE_TIERS[requested]!;
  }

  private isOwnedInstancePayload(
    data: GceInstancePayload | undefined,
    expectedInstanceName: string,
    expectedAllocationLabel?: string,
    expectedBindingId?: string,
  ): boolean {
    if (!data) return false;
    if (typeof data.name !== 'string' || data.name.trim() !== expectedInstanceName) {
      return false;
    }
    if (typeof data.zone === 'string' && data.zone.trim()) {
      const z = data.zone.trim();
      const zoneMatches = z === this.zone || z.endsWith(`/zones/${this.zone}`);
      if (!zoneMatches) return false;
      if (z.includes('/projects/') && !z.includes(`/projects/${this.projectId}/`)) {
        return false;
      }
    }
    if (typeof data.selfLink === 'string' && data.selfLink.trim()) {
      const expectedPathFragment = `/projects/${this.projectId}/zones/${this.zone}/instances/${expectedInstanceName}`;
      if (!data.selfLink.includes(expectedPathFragment)) {
        return false;
      }
    }
    const labels = data.labels;
    if (!labels || typeof labels !== 'object') {
      return false;
    }
    if (labels['lattice-managed-by'] !== 'lattice-aspect') {
      return false;
    }
    const allocLabel = labels['lattice-allocation-id'];
    if (typeof allocLabel !== 'string' || !allocLabel.trim()) {
      return false;
    }
    if (expectedAllocationLabel !== undefined && allocLabel !== expectedAllocationLabel) {
      return false;
    }
    if (typeof labels['aos-allocation-id'] === 'string' && labels['aos-allocation-id'] !== allocLabel) {
      return false;
    }
    if (typeof labels['aos-owner'] === 'string' && labels['aos-owner'] !== this.ownerLabel) {
      return false;
    }
    if (expectedBindingId !== undefined) {
      const observedBinding = labels['aos-binding-id'] ?? extractMetadataValue(data.metadata, 'aos-binding-id');
      if (observedBinding !== expectedBindingId) {
        return false;
      }
    }
    return true;
  }

  private recordInstanceIdentity(
    externalInstanceRef: string,
    instanceName: string,
    inst: GceInstancePayload | undefined,
    knownAllocationId?: string,
    knownBindingId?: string,
  ): GcpRecordedInstanceIdentity | undefined {
    const allocLabel = inst?.labels?.['lattice-allocation-id']?.trim()
      ?? (knownAllocationId ? sanitizeGcpLabelValue(knownAllocationId) : '');
    if (!allocLabel) return undefined;
    const bindingId = knownBindingId
      ?? inst?.labels?.['aos-binding-id']?.trim()
      ?? extractMetadataValue(inst?.metadata, 'aos-binding-id');
    const allocationId = knownAllocationId
      ?? extractMetadataValue(inst?.metadata, 'aos-allocation-id')
      ?? extractMetadataValue(inst?.metadata, 'lattice-allocation-id');
    const instanceId = extractNumericInstanceId(inst?.id);
    const existing = this.recordedIdentities.get(externalInstanceRef);
    // Immutable custody: NEVER silently overwrite an existing conflicting numeric instanceId or bindingId.
    if (existing?.instanceId && instanceId && existing.instanceId !== instanceId) {
      return undefined;
    }
    if (existing?.bindingId && bindingId && existing.bindingId !== bindingId) {
      return undefined;
    }
    const identity: GcpRecordedInstanceIdentity = {
      externalInstanceRef,
      projectId: this.projectId,
      zone: this.zone,
      instanceName,
      allocationLabel: existing?.allocationLabel ?? allocLabel,
      ...(existing?.allocationId ?? allocationId ? { allocationId: existing?.allocationId ?? allocationId } : {}),
      ...(existing?.bindingId ?? bindingId ? { bindingId: existing?.bindingId ?? bindingId } : {}),
      ...(existing?.instanceId ?? instanceId ? { instanceId: existing?.instanceId ?? instanceId } : {}),
    };
    this.recordedIdentities.set(externalInstanceRef, identity);
    return identity;
  }

  private async verifyLiveVmIdentity(
    externalInstanceRef: string,
    options: { readonly requireRunning: boolean },
  ): Promise<
    | {
        readonly state: 'verified';
        readonly instance: GceInstancePayload;
        readonly identity: GcpRecordedInstanceIdentity;
        readonly liveInstanceId: string;
        readonly liveBindingId: string;
        readonly liveAllocationId?: string;
      }
    | { readonly state: 'absent' }
    | { readonly state: 'mismatch'; readonly reason: string }
    | { readonly state: 'unavailable'; readonly reason: string }
  > {
    const parsed = this.parseOwnedInstanceRef(externalInstanceRef);
    const recorded = this.recordedIdentities.get(externalInstanceRef);
    let getRes: GcpHttpResponse;
    try {
      getRes = await this.requestGcpApi({
        method: 'GET',
        suffix: `/instances/${parsed.instanceName}`,
      });
    } catch (err) {
      return {
        state: 'unavailable',
        reason: `GCE live identity check GET /instances/${parsed.instanceName} failed: ${err instanceof Error ? err.message : String(err)}`,
      };
    }

    if (getRes.status === 404) {
      return { state: 'absent' };
    }
    if (getRes.status !== 200) {
      return {
        state: 'unavailable',
        reason: `GCE live identity check GET /instances/${parsed.instanceName} returned HTTP ${getRes.status}`,
      };
    }

    // C4R-2: Fail closed when durable historical numeric instanceId/bindingId custody is missing.
    // NEVER adopt an unverified live VM observation as proof of historical ownership continuity!
    if (!recorded || !recorded.instanceId || !recorded.bindingId) {
      return {
        state: 'mismatch',
        reason: `Missing durable historical GCE numeric instanceId/bindingId custody for known externalInstanceRef ${externalInstanceRef}; refusing to trust unverified live VM observation`,
      };
    }

    const inst = parseJsonObject<GceInstancePayload>(getRes.bodyText);
    if (!this.isOwnedInstancePayload(inst, parsed.instanceName, recorded.allocationLabel, recorded.bindingId)) {
      return {
        state: 'mismatch',
        reason: `GCE instance ${parsed.instanceName} failed live ownership/binding label verification (possible foreign or drifted VM)`,
      };
    }

    const liveInstanceId = extractNumericInstanceId(inst?.id);
    if (!liveInstanceId || liveInstanceId !== recorded.instanceId) {
      return {
        state: 'mismatch',
        reason: `GCE instance ${parsed.instanceName} numeric instanceId drifted (expected ${recorded.instanceId}, observed ${liveInstanceId ?? 'missing'}; VM may have been recreated)`,
      };
    }

    if (options.requireRunning && inst?.status !== 'RUNNING') {
      return {
        state: 'mismatch',
        reason: `GCE instance ${parsed.instanceName} is not RUNNING (status=${inst?.status ?? 'unknown'})`,
      };
    }

    const liveAllocationId = recorded.allocationId
      ?? extractMetadataValue(inst?.metadata, 'aos-allocation-id')
      ?? extractMetadataValue(inst?.metadata, 'lattice-allocation-id');

    return {
      state: 'verified',
      instance: inst!,
      identity: recorded,
      liveInstanceId,
      liveBindingId: recorded.bindingId,
      ...(liveAllocationId ? { liveAllocationId } : {}),
    };
  }

  private operationTargetsInstance(op: GceOperationPayload, expectedInstanceName: string): boolean {
    const target = 'projects/' + this.projectId + '/zones/' + this.zone + '/instances/' + expectedInstanceName;
    return (op.targetLink === target || op.targetLink === 'https://www.googleapis.com/compute/v1/' + target
      || op.targetLink === 'https://compute.googleapis.com/compute/v1/' + target)
      && (!op.zone || op.zone === this.zone || op.zone.endsWith('/projects/' + this.projectId + '/zones/' + this.zone));
  }

  private async requestGcpApi(params: {
    readonly method: 'GET' | 'POST' | 'DELETE';
    readonly suffix: string;
    readonly query?: Record<string, string>;
    readonly body?: unknown;
    readonly signal?: AbortSignal;
    readonly timeoutMs?: number;
  }): Promise<GcpHttpResponse> {
    if (this.disabledReason) {
      throw new ComputeAllocationError('PROVIDER_UNAVAILABLE', this.disabledReason);
    }
    if (!this.transport) {
      throw new ComputeAllocationError(
        'PROVIDER_UNAVAILABLE',
        'GCP Compute Engine HTTP transport is not configured (live outbound cloud calls remain gated off)',
      );
    }
    if (!this.tokenProvider) {
      throw new ComputeAllocationError(
        'PROVIDER_UNAVAILABLE',
        'Explicit GCP access token provider is not configured (ambient gcloud/ADC scraping is disabled)',
      );
    }
    const tokenResult = await this.tokenProvider.getAccessToken();
    const token = tokenResult?.accessToken?.trim();
    if (!token) {
      throw new ComputeAllocationError('PROVIDER_UNAVAILABLE', 'GCP access token provider returned an empty token');
    }
    if (typeof tokenResult.expiresAtMs === 'number' && this.now().getTime() >= tokenResult.expiresAtMs) {
      throw new ComputeAllocationError('PROVIDER_UNAVAILABLE', 'GCP access token has expired');
    }

    const url = this.buildZoneUrl(params.suffix, params.query);
    const headers: Record<string, string> = {
      authorization: `Bearer ${token}`,
      accept: 'application/json',
      ...(params.body !== undefined ? { 'content-type': 'application/json' } : {}),
    };

    return this.transport({
      method: params.method,
      url,
      headers,
      ...(params.body !== undefined ? { body: JSON.stringify(params.body) } : {}),
      ...(params.signal ? { signal: params.signal } : {}),
      timeoutMs: params.timeoutMs ?? DEFAULT_HTTPS_TIMEOUT_MS,
    });
  }

  /**
   * Bounded GCE zone operation poller shared across `insert`, `stop`, and `delete`.
   * Inspects `payload.error` / `payload.error.errors` / `httpErrorStatusCode` on BOTH immediate `DONE`
   * AND every polled response; never treats `DONE` with errors or unfinished `PENDING`/`RUNNING` as success.
   */
  private async waitForZoneOperation(
    initialPayload: GceOperationPayload | undefined,
    context: {
      readonly action: 'insert' | 'stop' | 'delete';
      readonly requestId?: string;
      readonly instanceName: string;
      readonly signal?: AbortSignal;
    },
  ): Promise<ZoneOperationWaitResult> {
    if (!initialPayload) {
      return {
        done: false,
        error: `GCE ${context.action} response for ${context.instanceName} contained an empty or malformed operation payload`,
      };
    }

    const initialErr = extractGceOperationError(initialPayload);
    if (initialErr) {
      return {
        done: true,
        error: initialErr,
        ...(initialPayload.name ? { operationName: initialPayload.name } : {}),
        ...(initialPayload.status ? { status: initialPayload.status } : {}),
      };
    }

    const initialTargetId = extractNumericInstanceId(initialPayload.targetId);

    if (initialPayload.status === 'DONE') {
      return {
        done: true,
        ...(initialPayload.name ? { operationName: initialPayload.name } : {}),
        ...(initialTargetId ? { targetId: initialTargetId } : {}),
        status: 'DONE',
      };
    }

    const opName = typeof initialPayload.name === 'string' ? initialPayload.name.trim() : '';
    if (!opName || !SAFE_OP_NAME_PATTERN.test(opName)) {
      return {
        done: false,
        error: `GCE ${context.action} operation is not DONE (status=${initialPayload.status ?? 'unknown'}) and lacked a valid operation name`,
        ...(initialPayload.status ? { status: initialPayload.status } : {}),
      };
    }

    const deadlineMs = this.now().getTime() + this.operationTimeoutMs;
    let lastStatus = initialPayload.status ?? 'PENDING';

    for (let attempt = 1; attempt <= this.operationPollMaxAttempts; attempt += 1) {
      if (context.signal?.aborted) {
        return {
          done: false,
          error: `GCE ${context.action} operation ${opName} wait aborted`,
          operationName: opName,
          status: lastStatus,
        };
      }
      if (this.now().getTime() >= deadlineMs) {
        return {
          done: false,
          error: `GCE ${context.action} operation ${opName} timed out before DONE (lastStatus=${lastStatus})`,
          operationName: opName,
          status: lastStatus,
        };
      }
      if (this.operationPollIntervalMs > 0) {
        const remainingMs = Math.max(0, deadlineMs - this.now().getTime());
        await this.sleep(Math.min(this.operationPollIntervalMs, remainingMs), context.signal);
      }

      const opRes = await this.requestGcpApi({
        method: 'GET',
        suffix: `/operations/${opName}`,
        ...(context.signal ? { signal: context.signal } : {}),
      });

      if (opRes.status >= 400 && opRes.status < 500) {
        return {
          done: false,
          error: `GCE zoneOperations.get(${opName}) returned HTTP ${opRes.status}: ${opRes.bodyText.slice(0, 200)}`,
          operationName: opName,
          status: lastStatus,
        };
      }
      if (opRes.status !== 200) {
        continue;
      }

      const opData = parseJsonObject<GceOperationPayload>(opRes.bodyText);
      if (opData && context.action === 'insert' && (
        opData.name !== opName || opData.operationType !== 'insert' || opData.clientOperationId !== context.requestId
        || !this.operationTargetsInstance(opData, context.instanceName)
        || (opData.status === 'DONE' && !opData.error && !extractNumericInstanceId(opData.targetId))
        || (opData.targetId !== undefined && (!extractNumericInstanceId(opData.targetId)
          || (initialTargetId && initialTargetId !== extractNumericInstanceId(opData.targetId))))
      )) return { done: false, error: 'GCE polled insert identity conflict', operationName: opName };
      const polledErr = extractGceOperationError(opData);
      if (polledErr) {
        return {
          done: true,
          error: polledErr,
          operationName: opName,
          status: opData?.status ?? lastStatus,
        };
      }
      if (opData?.status) {
        lastStatus = opData.status;
      }
      if (opData?.status === 'DONE') {
        const polledTargetId = extractNumericInstanceId(opData.targetId) ?? initialTargetId;
        return {
          done: true,
          operationName: opName,
          ...(polledTargetId ? { targetId: polledTargetId } : {}),
          status: 'DONE',
        };
      }
    }

    return {
      done: false,
      error: `GCE ${context.action} operation ${opName} did not reach DONE within ${this.operationPollMaxAttempts} poll attempts (lastStatus=${lastStatus})`,
      operationName: opName,
      status: lastStatus,
    };
  }

  private async verifyInstanceAbsent(instanceName: string): Promise<boolean> {
    try {
      const checkRes = await this.requestGcpApi({
        method: 'GET',
        suffix: `/instances/${instanceName}`,
      });
      return checkRes.status === 404;
    } catch {
      return false;
    }
  }

  private clearPendingCreateForInstanceName(instanceName: string): void {
    for (const [allocId, rec] of this.pendingCreates.entries()) {
      if (rec.instanceName === instanceName) {
        this.pendingCreates.delete(allocId);
      }
    }
  }

  discoverCapabilities(): ComputeProviderCapabilities {
    const { executionReady, executionReadyReason } = this.resolveExecutionReadiness();
    return {
      driverId: this.driverId,
      displayName: this.displayName,
      isStandIn: false,
      providerKind: 'gcp_cloud',
      billingBasis: 'estimated_rate_with_hard_duration_cap',
      supportsProviderSideHardTtl: true,
      supportsHardBillingCap: false,
      supportsSuspend: false,
      supportsDeterministicDestroy: true,
      supportsHeadlessColabAuth: false,
      maxTtlSeconds: this.maxTtlSeconds,
      executionReady,
      ...(executionReadyReason ? { executionReadyReason } : {}),
      defaultMachineType: this.defaultMachineType,
      allowedMachineTypes: [...this.allowedMachineTypes],
      budgetCapAcknowledged: this.acknowledgeNoGcpHardDollarCap,
      ...(this.maxValidationBudgetUsd !== undefined ? { maxValidationBudgetUsd: this.maxValidationBudgetUsd } : {}),
      notes: 'Official Google Cloud Compute Engine REST API v1 driver (explicitly distinct from banned consumer Google Colab). Uses GCE maxRunDuration + DELETE for hard provider-side self-termination; requires explicit acknowledgeNoGcpHardDollarCap: true before billable provisioning because GCP billing estimates/alerts are NOT hard real-time dollar cutoffs.',
    };
  }

  estimateCostAndAvailability(
    spec: Pick<ComputeLeaseRequest, 'driverId' | 'ttlSeconds' | 'budgetCapUsd'> & { readonly spec?: Readonly<Record<string, unknown>> },
  ): ComputeCostEstimate {
    const tier = this.resolveMachineTier(spec.spec);
    const { totalUsdPerHour, nonCpuOverheadUsdPerHour } = this.computeTierTotalUsdPerHour(tier);
    const ttlHours = Math.max(0, spec.ttlSeconds) / 3600;
    const estimatedTotalUsd = Number((ttlHours * totalUsdPerHour).toFixed(6));
    const costUncertaintyNote = `Estimate combines ${tier.machineType} vCPU/RAM reference rate ($${tier.estimatedUsdPerHour.toFixed(4)}/hr) plus conservative non-CPU boot-disk/overhead buffer ($${nonCpuOverheadUsdPerHour.toFixed(4)}/hr for ${this.bootDiskSizeGb} GB pd-standard); NOT confirmed GCP invoice billing (egress, public IPv4, and regional rates may vary).`;
    const { executionReady, executionReadyReason } = this.resolveExecutionReadiness();
    const sharedMeta = {
      driverId: this.driverId,
      estimatedUsdPerHour: totalUsdPerHour,
      estimatedTotalUsd,
      resolvedTier: tier.machineType,
      includesNonCpuEstimate: true,
      costUncertaintyNote,
      executionReady,
      ...(executionReadyReason ? { executionReadyReason } : {}),
      budgetCapAcknowledged: this.acknowledgeNoGcpHardDollarCap,
      ...(this.maxValidationBudgetUsd !== undefined ? { maxValidationBudgetUsd: this.maxValidationBudgetUsd } : {}),
    };

    if (spec.driverId !== this.driverId) {
      return {
        ...sharedMeta,
        available: false,
        reason: `Driver mismatch: expected ${this.driverId}, got ${spec.driverId}`,
      };
    }
    if (this.disabledReason) {
      return {
        ...sharedMeta,
        available: false,
        reason: this.disabledReason,
      };
    }
    if (!this.transport || !this.tokenProvider) {
      return {
        ...sharedMeta,
        available: false,
        reason: 'GCP Compute Engine transport and explicit token provider must both be configured before live use',
      };
    }
    if (!this.acknowledgeNoGcpHardDollarCap) {
      return {
        ...sharedMeta,
        available: false,
        reason: 'Explicit owner acknowledgment (acknowledgeNoGcpHardDollarCap: true) is required before billable GCP provisioning because GCP has no synchronous real-time hard dollar cutoff',
      };
    }
    if (this.maxValidationBudgetUsd !== undefined && estimatedTotalUsd > this.maxValidationBudgetUsd) {
      return {
        ...sharedMeta,
        available: false,
        reason: `Estimated GCP validation cost ($${estimatedTotalUsd.toFixed(6)}) exceeds maxValidationBudgetUsd ($${this.maxValidationBudgetUsd.toFixed(6)})`,
      };
    }
    const executionRequired = this.requireExecutionChannel
      || Boolean(spec.spec?.consumer)
      || spec.spec?.requireExecution === true;
    if (executionRequired && !executionReady) {
      return {
        ...sharedMeta,
        available: false,
        reason: executionReadyReason ?? 'GCP workload execution channel is not configured or ready',
      };
    }
    return {
      ...sharedMeta,
      available: true,
    };
  }

  async findAllocationById(
    allocationId: string,
    options?: {
      readonly expectedIdentity?: ComputeResourceIdentity;
      readonly allowLostCreateRecovery?: boolean;
    },
  ): Promise<ComputeAllocationLookupResult> {
    const expectedName = deriveGcpInstanceName(allocationId);
    const labelVal = sanitizeGcpLabelValue(allocationId);
    const expectedRef = `projects/${this.projectId}/zones/${this.zone}/instances/${expectedName}`;
    const createRequestId = deriveGcpRequestIdUuid(`gcp-provision:${this.projectId}:${this.zone}:${allocationId}`);
    const trackedPending = this.pendingCreates.get(allocationId);
    const recorded = this.recordedIdentities.get(expectedRef);
    const expectedBindingId = options?.expectedIdentity?.bindingId?.trim()
      || recorded?.bindingId
      || deriveGcpBindingId(this.projectId, this.zone, allocationId);
    const trustedNumericId = recorded?.instanceId
      ?? extractNumericInstanceId(options?.expectedIdentity?.numericInstanceId);
    const expectedOpName = trackedPending?.operationName
      ?? (typeof options?.expectedIdentity?.createOperationName === 'string'
        && SAFE_OP_NAME_PATTERN.test(options.expectedIdentity.createOperationName.trim())
        ? options.expectedIdentity.createOperationName.trim()
        : undefined);
    const allowLostCreateRecovery = options?.allowLostCreateRecovery === true;

    if ((options?.expectedIdentity?.createRequestId && options.expectedIdentity.createRequestId !== createRequestId)
      || (trackedPending && trackedPending.requestId !== createRequestId)) {
      return { found: false, conclusiveAbsent: false, identityConflict: true, error: 'GCE create request identity conflict' };
    }
    const originalInsert = (op: GceOperationPayload): boolean =>
      op.operationType === 'insert' && op.clientOperationId === createRequestId
      && typeof op.name === 'string' && SAFE_OP_NAME_PATTERN.test(op.name)
      && (!expectedOpName || op.name === expectedOpName)
      && this.operationTargetsInstance(op, expectedName);

    const buildResourceIdentity = (
      numericInstanceId: string,
      createOperationName?: string,
    ): ComputeResourceIdentity => ({
      providerKind: 'gcp_ephemeral',
      externalInstanceRef: expectedRef,
      allocationId,
      projectId: this.projectId,
      zone: this.zone,
      instanceName: expectedName,
      bindingId: expectedBindingId,
      numericInstanceId,
      ...(createOperationName ? { createOperationName } : {}),
      createRequestId,
      verifiedAt: this.now().toISOString(),
    });

    const inspectOperations = async (): Promise<
      | { readonly pendingCreate: true }
      | {
          readonly pendingCreate: false;
          readonly opsCheckedConclusively: boolean;
          readonly trackedOpKnownFailed: boolean;
          readonly doneInsertOps: readonly { readonly name?: string; readonly targetId?: string }[];
        }
    > => {
      let trackedOpKnownFailed = false;
      const doneInsertOps: Array<{ readonly name?: string; readonly targetId?: string }> = [];
      const seenOpNames = new Set<string>();
      const pushDoneOp = (op: GceOperationPayload): void => {
        const name = typeof op.name === 'string' && op.name.trim() ? op.name.trim() : undefined;
        const targetId = extractNumericInstanceId(op.targetId);
        if (name && seenOpNames.has(name) && doneInsertOps.some(item => item.name === name && item.targetId === targetId)) return;
        if (name) seenOpNames.add(name);
        doneInsertOps.push({
          ...(name ? { name } : {}),
          ...(targetId ? { targetId } : {}),
        });
      };

      if (expectedOpName && SAFE_OP_NAME_PATTERN.test(expectedOpName)) {
        try {
          const opRes = await this.requestGcpApi({
            method: 'GET',
            suffix: `/operations/${expectedOpName}`,
          });
          if (opRes.status === 200) {
            const opData = parseJsonObject<GceOperationPayload>(opRes.bodyText);
            if (!opData || !originalInsert(opData)) return { pendingCreate: true };
            const opErr = extractGceOperationError(opData);
            if (opData?.status && opData.status !== 'DONE') {
              return { pendingCreate: true };
            }
            if (opErr) {
              trackedOpKnownFailed = true;
              this.pendingCreates.delete(allocationId);
            } else if (opData.status === 'DONE') {
              pushDoneOp(opData);
            }
          } else {
            return { pendingCreate: true };
          }
        } catch {
          return { pendingCreate: true };
        }
      }

      let opsCheckedConclusively = false;
      try {
        let opsPageToken: string | undefined;
        let opsTruncated = false;
        for (let page = 0; page < this.maxListPages; page += 1) {
          const opsRes = await this.requestGcpApi({
            method: 'GET',
            suffix: '/operations',
            query: {
              filter: 'operationType=insert',
              ...(opsPageToken ? { pageToken: opsPageToken } : {}),
            },
          });
          if (opsRes.status !== 200) {
            return {
              pendingCreate: false,
              opsCheckedConclusively: false,
              trackedOpKnownFailed,
              doneInsertOps,
            };
          }
          const parsedOps = parseJsonObject<{
            items?: readonly GceOperationPayload[];
            nextPageToken?: string;
          }>(opsRes.bodyText);

          for (const op of parsedOps?.items ?? []) {
            if (!originalInsert(op)) {
              if (op.clientOperationId === createRequestId || (expectedOpName && op.name === expectedOpName)) return { pendingCreate: true };
              continue;
            }
            if (op.status !== 'DONE') {
              return { pendingCreate: true };
            }
            if (!extractGceOperationError(op)) {
              pushDoneOp(op);
            }
          }

          const nextOps = typeof parsedOps?.nextPageToken === 'string' && parsedOps.nextPageToken.trim()
            ? parsedOps.nextPageToken.trim()
            : undefined;
          if (!nextOps) {
            opsPageToken = undefined;
            break;
          }
          opsPageToken = nextOps;
          if (page === this.maxListPages - 1) {
            opsTruncated = true;
          }
        }
        opsCheckedConclusively = !opsTruncated;
      } catch {
        return {
          pendingCreate: false,
          opsCheckedConclusively: false,
          trackedOpKnownFailed,
          doneInsertOps,
        };
      }

      return {
        pendingCreate: false,
        opsCheckedConclusively,
        trackedOpKnownFailed,
        doneInsertOps,
      };
    };

    const evaluateCandidateInstance = (
      item: GceInstancePayload | undefined,
      doneInsertOps?: readonly { readonly name?: string; readonly targetId?: string }[],
    ): ComputeAllocationLookupResult | undefined => {
      if (!item || typeof item.name !== 'string' || item.name.trim() !== expectedName) {
        return undefined;
      }
      const matchesBaseOwnership = this.isOwnedInstancePayload(item, expectedName, labelVal);
      const matchesExpectedBinding = this.isOwnedInstancePayload(item, expectedName, labelVal, expectedBindingId);
      const liveInstanceId = extractNumericInstanceId(item.id);

      // Case A: Trusted historical numeric instanceId is already known — NEVER overwrite recordedIdentities!
      if (trustedNumericId) {
        if (matchesExpectedBinding && liveInstanceId === trustedNumericId) {
          const resolvedMachineType = extractMachineTypeName(item.machineType);
          if (resolvedMachineType && resolvedMachineType in GCP_VALIDATION_MACHINE_TIERS) {
            this.instanceMachineTypes.set(expectedRef, resolvedMachineType);
          }
          return {
            found: true,
            externalInstanceRef: expectedRef,
            ...(item.status ? { state: item.status } : {}),
            allocation: {
              externalInstanceRef: expectedRef,
              ...(item.status ? { state: item.status } : {}),
              instanceId: liveInstanceId,
            },
            resourceIdentity: buildResourceIdentity(liveInstanceId, expectedOpName),
            conclusiveAbsent: false,
            pendingCreate: false,
          };
        }
        if (matchesBaseOwnership) {
          const observedBinding = item.labels?.['aos-binding-id'] ?? extractMetadataValue(item.metadata, 'aos-binding-id') ?? 'missing';
          return {
            found: false,
            conclusiveAbsent: false,
            pendingCreate: false,
            identityConflict: true,
            error: `GCE instance ${expectedName} identity conflict: expected numeric id ${trustedNumericId} and binding ${expectedBindingId}, observed id=${liveInstanceId ?? 'missing'} binding=${observedBinding}`,
          };
        }
        return undefined;
      }

      // Case B: No trusted numeric instanceId yet.
      if (!matchesExpectedBinding || !liveInstanceId) {
        if (matchesBaseOwnership) {
          const observedBinding = item.labels?.['aos-binding-id'] ?? extractMetadataValue(item.metadata, 'aos-binding-id') ?? 'missing';
          return {
            found: false,
            conclusiveAbsent: false,
            pendingCreate: false,
            identityConflict: true,
            error: `GCE instance ${expectedName} failed expected binding (${expectedBindingId}) or numeric instanceId verification (observed id=${liveInstanceId ?? 'missing'} binding=${observedBinding})`,
          };
        }
        return undefined;
      }

      // Read-only lookup without lost-create recovery: return match WITHOUT mutating recordedIdentities!
      if (!allowLostCreateRecovery) {
        const resolvedMachineType = extractMachineTypeName(item.machineType);
        if (resolvedMachineType && resolvedMachineType in GCP_VALIDATION_MACHINE_TIERS) {
          this.instanceMachineTypes.set(expectedRef, resolvedMachineType);
        }
        return {
          found: true,
          externalInstanceRef: expectedRef,
          ...(item.status ? { state: item.status } : {}),
          allocation: {
            externalInstanceRef: expectedRef,
            ...(item.status ? { state: item.status } : {}),
            instanceId: liveInstanceId,
          },
          conclusiveAbsent: false,
          pendingCreate: false,
        };
      }

      // Lost-create recovery: require verified DONE error-free GCE insert operation targeting expectedName!
      if (trackedPending?.targetId && trackedPending.targetId !== liveInstanceId) {
        return {
          found: false,
          conclusiveAbsent: false,
          pendingCreate: false,
          identityConflict: true,
          error: `Refused lost-create recovery for ${expectedName}: live VM numeric id (${liveInstanceId}) does not match pending insert targetId (${trackedPending.targetId})`,
        };
      }

      const ops = doneInsertOps ?? [];
      if (ops.length === 0) {
        return {
          found: false,
          conclusiveAbsent: false,
          pendingCreate: false,
          error: `Refused lost-create recovery for ${expectedName}: no verified DONE error-free GCE insert operation found for allocation ${allocationId}`,
        };
      }

      const exactTargetMatch = ops.find((op) => op.targetId === liveInstanceId);
      const opsWithTargetId = ops.filter((op) => op.targetId !== undefined);
      if (!exactTargetMatch || ops.length !== 1) {
        return {
          found: false,
          conclusiveAbsent: false,
          pendingCreate: false,
          identityConflict: true,
          error: `Refused lost-create recovery for ${expectedName}: live VM numeric id (${liveInstanceId}) does not match verified GCE insert operation targetId (${opsWithTargetId.map((o) => o.targetId).join(', ')})`,
        };
      }

      const matchedOp = exactTargetMatch;
      const resolvedMachineType = extractMachineTypeName(item.machineType);
      if (resolvedMachineType && resolvedMachineType in GCP_VALIDATION_MACHINE_TIERS) {
        this.instanceMachineTypes.set(expectedRef, resolvedMachineType);
      }
      return {
        found: true,
        externalInstanceRef: expectedRef,
        ...(item.status ? { state: item.status } : {}),
        allocation: {
          externalInstanceRef: expectedRef,
          ...(item.status ? { state: item.status } : {}),
          instanceId: liveInstanceId,
        },
        resourceIdentity: buildResourceIdentity(liveInstanceId, matchedOp.name ?? expectedOpName),
        verifiedByCreateOperation: true,
        conclusiveAbsent: false,
        pendingCreate: false,
      };
    };

    // For lost-create recovery without a trusted numeric id yet, inspect GCE insert operations FIRST
    // so in-flight creates report pendingCreate: true and completed creates supply verified op/targetId custody.
    let preCheckedOps:
      | {
          readonly opsCheckedConclusively: boolean;
          readonly trackedOpKnownFailed: boolean;
          readonly doneInsertOps: readonly { readonly name?: string; readonly targetId?: string }[];
        }
      | undefined;

    if (!trustedNumericId && allowLostCreateRecovery) {
      const opCheck = await inspectOperations();
      if (opCheck.pendingCreate) {
        return {
          found: false,
          pendingCreate: true,
          conclusiveAbsent: false,
        };
      }
      if (!opCheck.opsCheckedConclusively || (opCheck.trackedOpKnownFailed && opCheck.doneInsertOps.length)) {
        return { found: false, conclusiveAbsent: false, error: 'GCE insert history is incomplete or inconsistent' };
      }
      preCheckedOps = opCheck;
    }

    // 1. Paginated `GET /instances` following `nextPageToken` with strict ownership + binding + numeric id verification.
    let pageToken: string | undefined;
    let instancePagesExhausted = false;
    for (let page = 0; page < this.maxListPages; page += 1) {
      const res = await this.requestGcpApi({
        method: 'GET',
        suffix: '/instances',
        query: {
          filter: `labels.lattice-allocation-id=${labelVal}`,
          ...(pageToken ? { pageToken } : {}),
        },
      });
      if (res.status !== 200) {
        throw new Error(`GCE instances.list failed (HTTP ${res.status}): ${res.bodyText.slice(0, 300)}`);
      }
      const parsed = parseJsonObject<{
        items?: readonly GceInstancePayload[];
        nextPageToken?: string;
      }>(res.bodyText);
      for (const item of parsed?.items ?? []) {
        const evaluated = evaluateCandidateInstance(item, preCheckedOps?.doneInsertOps);
        if (evaluated) {
          return evaluated;
        }
      }
      const next = typeof parsed?.nextPageToken === 'string' && parsed.nextPageToken.trim()
        ? parsed.nextPageToken.trim()
        : undefined;
      if (!next) {
        pageToken = undefined;
        break;
      }
      pageToken = next;
      if (page === this.maxListPages - 1) {
        instancePagesExhausted = true;
      }
    }

    if (instancePagesExhausted) {
      return {
        found: false,
        conclusiveAbsent: false,
        pendingCreate: Boolean(trackedPending),
      };
    }

    // 2. Check zone operations if not already inspected above.
    let opsCheckedConclusively = preCheckedOps?.opsCheckedConclusively ?? false;
    let trackedOpKnownFailed = preCheckedOps?.trackedOpKnownFailed ?? false;
    let doneInsertOps = preCheckedOps?.doneInsertOps;
    if (!preCheckedOps) {
      const opCheck = await inspectOperations();
      if (opCheck.pendingCreate) {
        return {
          found: false,
          pendingCreate: true,
          conclusiveAbsent: false,
        };
      }
      opsCheckedConclusively = opCheck.opsCheckedConclusively;
      trackedOpKnownFailed = opCheck.trackedOpKnownFailed;
      doneInsertOps = opCheck.doneInsertOps;
    }

    // 3. Direct `GET /instances/{expectedName}` check to catch newly materialized VMs and confirm 404 before conclusiveAbsent.
    const directRes = await this.requestGcpApi({
      method: 'GET',
      suffix: `/instances/${expectedName}`,
    });
    if (directRes.status === 200) {
      const inst = parseJsonObject<GceInstancePayload>(directRes.bodyText);
      const evaluated = evaluateCandidateInstance(inst, doneInsertOps);
      if (evaluated) {
        return evaluated;
      }
      // Name collision with an unowned/foreign VM: NEVER adopt it and NEVER claim conclusive absence blindly.
      return {
        found: false,
        pendingCreate: false,
        conclusiveAbsent: false,
        ...(allowLostCreateRecovery || trustedNumericId
          ? {
              identityConflict: true,
              error: `GCE instance ${expectedName} name collision with foreign or unowned VM`,
            }
          : {}),
      };
    }

    // If a local pending create had its response lost before an operation name was captured, do NOT claim conclusiveAbsent.
    const localUnresolvedCreate = this.pendingCreates.has(allocationId) && !trackedOpKnownFailed;
    if (localUnresolvedCreate) {
      return {
        found: false,
        pendingCreate: true,
        conclusiveAbsent: false,
      };
    }

    if (allowLostCreateRecovery && !trustedNumericId && !trackedOpKnownFailed) {
      return { found: false, conclusiveAbsent: false, error: 'Original create outcome or numeric VM identity unconfirmed' };
    }
    if (directRes.status === 404 && opsCheckedConclusively) {
      return {
        found: false,
        pendingCreate: false,
        conclusiveAbsent: true,
      };
    }

    return {
      found: false,
      pendingCreate: false,
      conclusiveAbsent: false,
    };
  }

  async provision(
    allocationId: string,
    spec: ComputeLeaseRequest,
  ): Promise<{ readonly externalInstanceRef: string; readonly resourceIdentity: ComputeResourceIdentity }> {
    assertZeroCredentialMountOrEnv(
      {
        mountAmbientVault: spec.mountAmbientVault,
        mountAmbientSsh: spec.mountAmbientSsh,
        mountSecretStore: spec.mountSecretStore,
        mountAllowlist: spec.mountAllowlist,
        mounts: spec.mounts,
        env: spec.env,
      },
      this.guardRoots,
    );

    if ((spec.mountAllowlist?.length ?? 0) > 0 || (spec.mounts?.length ?? 0) > 0) {
      throw new ComputeAllocationError(
        'AMBIENT_CREDENTIALS_FORBIDDEN',
        'Local host filesystem mounts are not permitted on remote GCP Compute Engine allocations',
      );
    }
    if (!Number.isInteger(spec.ttlSeconds) || spec.ttlSeconds < 30 || spec.ttlSeconds > this.maxTtlSeconds) {
      throw new ComputeAllocationError(
        'TTL_EXCEEDED',
        `GCP allocation ttlSeconds (${String(spec.ttlSeconds)}) must be an integer within 30..${this.maxTtlSeconds}`,
      );
    }

    const tier = this.resolveMachineTier(spec.spec);
    if (this.disabledReason) {
      throw new ComputeAllocationError('PROVIDER_UNAVAILABLE', this.disabledReason);
    }
    if (!this.transport) {
      throw new ComputeAllocationError(
        'PROVIDER_UNAVAILABLE',
        'GCP Compute Engine HTTP transport is not configured (live outbound cloud calls remain gated off)',
      );
    }
    if (!this.tokenProvider) {
      throw new ComputeAllocationError(
        'PROVIDER_UNAVAILABLE',
        'Explicit GCP access token provider is not configured (ambient gcloud/ADC scraping is disabled)',
      );
    }
    if (!this.acknowledgeNoGcpHardDollarCap) {
      throw new ComputeAllocationError(
        'OWNER_APPROVAL_REQUIRED',
        'Explicit owner acknowledgment (acknowledgeNoGcpHardDollarCap: true) is required before billable GCP provisioning because GCP has no synchronous real-time hard dollar cutoff',
      );
    }
    const { totalUsdPerHour } = this.computeTierTotalUsdPerHour(tier);
    const estimatedTotalUsd = Number(((Math.max(0, spec.ttlSeconds) / 3600) * totalUsdPerHour).toFixed(6));
    if (this.maxValidationBudgetUsd !== undefined && estimatedTotalUsd > this.maxValidationBudgetUsd) {
      throw new ComputeAllocationError(
        'BUDGET_EXCEEDED',
        `Estimated GCP validation cost ($${estimatedTotalUsd.toFixed(6)}) exceeds maxValidationBudgetUsd ($${this.maxValidationBudgetUsd.toFixed(6)})`,
      );
    }
    const executionRequired = this.requireExecutionChannel
      || Boolean(spec.spec?.consumer)
      || spec.spec?.requireExecution === true;
    const { executionReady, executionReadyReason } = this.resolveExecutionReadiness();
    if (executionRequired && !executionReady) {
      throw new ComputeAllocationError(
        'PROVIDER_UNAVAILABLE',
        executionReadyReason ?? 'GCP workload execution channel is not configured or ready',
      );
    }

    const instanceName = deriveGcpInstanceName(allocationId);
    const labelValue = sanitizeGcpLabelValue(allocationId);
    const bindingId = deriveGcpBindingId(this.projectId, this.zone, allocationId);
    const requestId = deriveGcpRequestIdUuid(`gcp-provision:${this.projectId}:${this.zone}:${allocationId}`);
    const expectedRef = `projects/${this.projectId}/zones/${this.zone}/instances/${instanceName}`;

    // Track pending create metadata before sending the create request so concurrent/crash lookups
    // know a create was initiated even if the HTTP response is lost.
    const pendingRecord: GcpPendingCreateRecord = {
      allocationId,
      instanceName,
      requestId,
      expectedRef,
      bindingId,
      machineType: tier.machineType,
      startedAtIso: this.now().toISOString(),
    };
    this.pendingCreates.set(allocationId, pendingRecord);

    const body = {
      name: instanceName,
      machineType: `zones/${this.zone}/machineTypes/${tier.machineType}`,
      labels: {
        'lattice-allocation-id': labelValue,
        'lattice-managed-by': 'lattice-aspect',
        'lattice-ambient-credentials-mounted': '0',
        'aos-allocation-id': labelValue,
        'aos-binding-id': bindingId,
        'aos-owner': this.ownerLabel,
      },
      scheduling: {
        maxRunDuration: { seconds: String(spec.ttlSeconds) },
        instanceTerminationAction: 'DELETE',
        automaticRestart: false,
        onHostMaintenance: 'TERMINATE',
      },
      disks: [
        {
          boot: true,
          autoDelete: true,
          initializeParams: {
            sourceImage: this.sourceImage,
            diskSizeGb: String(this.bootDiskSizeGb),
          },
        },
      ],
      networkInterfaces: [
        {
          network: this.network,
        },
      ],
      // Zero default Compute Engine service account attached to VM (no ambient cloud IAM inside workload).
      serviceAccounts: [],
      metadata: {
        items: [
          { key: 'block-project-ssh-keys', value: 'true' },
          { key: 'enable-oslogin', value: 'false' },
          { key: 'lattice-allocation-id', value: allocationId },
          { key: 'lattice-ambient-credentials-mounted', value: '0' },
          { key: 'aos-allocation-id', value: allocationId },
          { key: 'aos-binding-id', value: bindingId },
          { key: 'aos-owner', value: this.ownerLabel },
        ],
      },
    };

    const res = await this.requestGcpApi({
      method: 'POST',
      suffix: '/instances',
      query: { requestId },
      body,
    });

    if (res.status === 409) {
      // NEVER blindly return expectedRef or adopt an arbitrary binding on 409:
      // require exact expected bindingId, owned labels/project/zone, status === 'RUNNING', and valid numeric GCE id.
      const getRes = await this.requestGcpApi({
        method: 'GET',
        suffix: `/instances/${instanceName}`,
      });
      if (getRes.status !== 200) {
        throw new Error(
          `GCE instances.insert returned 409 conflict for ${instanceName}, and GET /instances/${instanceName} could not confirm ownership (HTTP ${getRes.status})`,
        );
      }
      const inst = parseJsonObject<GceInstancePayload>(getRes.bodyText);
      if (!this.isOwnedInstancePayload(inst, instanceName, labelValue, bindingId)) {
        this.pendingCreates.delete(allocationId);
        throw new Error(
          `GCE instances.insert 409 conflict for ${instanceName} does not match Lattice Aspect ownership labels/project/zone/expected binding`,
        );
      }
      if (inst?.status !== 'RUNNING') {
        throw new Error(
          `GCE instances.insert 409 conflict for owned instance ${instanceName} is not RUNNING (status=${inst?.status ?? 'unknown'})`,
        );
      }
      const liveInstanceId = extractNumericInstanceId(inst?.id);
      if (!liveInstanceId) {
        this.pendingCreates.delete(allocationId);
        throw new Error(
          `GCE instances.insert 409 conflict for ${instanceName} lacked a valid numeric GCE instance id`,
        );
      }
      const existingRecorded = this.recordedIdentities.get(expectedRef);
      if (existingRecorded?.instanceId && existingRecorded.instanceId !== liveInstanceId) {
        this.pendingCreates.delete(allocationId);
        throw new Error(
          `GCE instances.insert 409 conflict for ${instanceName} conflicted with recorded numeric instanceId (expected ${existingRecorded.instanceId}, observed ${liveInstanceId})`,
        );
      }
      // A name conflict is not an insert receipt. Require prior custody or the original operation.
      if (!existingRecorded?.instanceId) {
        const proof = await this.findAllocationById(allocationId, { allowLostCreateRecovery: true });
        if (!proof.found || !proof.verifiedByCreateOperation || proof.resourceIdentity?.numericInstanceId !== liveInstanceId) {
          throw new Error('GCE 409 conflict without verified original insert operation and numeric targetId');
        }
      }
      this.pendingCreates.delete(allocationId);
      this.instanceMachineTypes.set(expectedRef, tier.machineType);
      const recordedIdentity = this.recordInstanceIdentity(expectedRef, instanceName, inst, allocationId, bindingId);
      if (!recordedIdentity?.instanceId) {
        throw new Error(`GCE instances.insert 409 conflict for ${instanceName} conflicted with immutable identity custody`);
      }
      const resourceIdentity: ComputeResourceIdentity = {
        providerKind: 'gcp_ephemeral',
        externalInstanceRef: expectedRef,
        allocationId,
        projectId: this.projectId,
        zone: this.zone,
        instanceName,
        bindingId,
        numericInstanceId: liveInstanceId,
        createRequestId: requestId,
        verifiedAt: this.now().toISOString(),
      };
      return { externalInstanceRef: expectedRef, resourceIdentity };
    }

    if (res.status < 200 || res.status >= 300) {
      if (res.status >= 400 && res.status < 500 && res.status !== 408 && res.status !== 429) {
        this.pendingCreates.delete(allocationId);
      }
      throw new Error(`GCE instances.insert failed (HTTP ${res.status}): ${res.bodyText.slice(0, 300)}`);
    }

    const opPayload = parseJsonObject<GceOperationPayload>(res.bodyText);
    const opName = opPayload?.name && SAFE_OP_NAME_PATTERN.test(opPayload.name) ? opPayload.name : undefined;
    const opTargetId = extractNumericInstanceId(opPayload?.targetId);
    if (!opName || !opPayload || opPayload.clientOperationId !== requestId || opPayload.operationType !== 'insert'
      || !this.operationTargetsInstance(opPayload, instanceName)) {
      throw new Error('GCE insert response does not identify the requested operation');
    }
    if (opName || opTargetId) {
      this.pendingCreates.set(allocationId, {
        ...pendingRecord,
        ...(opName ? { operationName: opName } : {}),
        ...(opTargetId ? { targetId: opTargetId } : {}),
      });
    }

    // Wait boundedly for zone insert operation DONE with zero errors.
    const waitRes = await this.waitForZoneOperation(opPayload, {
      action: 'insert',
      requestId,
      instanceName,
    });
    if (!waitRes.done) {
      // Keep pendingCreates entry so reconciliation knows the insert operation is still unsettled!
      throw new Error(waitRes.error ?? `GCE insert operation for ${instanceName} did not complete`);
    }
    if (waitRes.error) {
      this.pendingCreates.delete(allocationId);
      throw new Error(`GCE insert operation failed for ${instanceName}: ${waitRes.error}`);
    }

    // Verify exact projectId, zone, name, owned labels, non-secret bindingId, numeric instanceId, and status === 'RUNNING' via GET /instances/{name}.
    const verifyRes = await this.requestGcpApi({
      method: 'GET',
      suffix: `/instances/${instanceName}`,
    });
    if (verifyRes.status !== 200) {
      throw new Error(
        `GCE insert operation finished DONE, but GET /instances/${instanceName} returned HTTP ${verifyRes.status}`,
      );
    }
    const verifiedInst = parseJsonObject<GceInstancePayload>(verifyRes.bodyText);
    if (!this.isOwnedInstancePayload(verifiedInst, instanceName, labelValue, bindingId)) {
      throw new Error(
        `GCE GET /instances/${instanceName} failed ownership verification (project/zone/name/labels/binding mismatch)`,
      );
    }
    if (verifiedInst?.status !== 'RUNNING') {
      throw new Error(
        `GCE instance ${instanceName} is not RUNNING after insert DONE (status=${verifiedInst?.status ?? 'unknown'})`,
      );
    }
    const liveInstanceId = extractNumericInstanceId(verifiedInst?.id);
    if (!liveInstanceId) {
      throw new Error(
        `GCE GET /instances/${instanceName} lacked a valid numeric GCE instance id`,
      );
    }
    const confirmedOpTargetId = waitRes.targetId ?? opTargetId;
    if (!opName || !confirmedOpTargetId || confirmedOpTargetId !== liveInstanceId || (opTargetId && opTargetId !== liveInstanceId)) {
      throw new Error(
        `GCE instance ${instanceName} numeric id (${liveInstanceId}) did not match insert operation targetId (${confirmedOpTargetId})`,
      );
    }
    const existingRecorded = this.recordedIdentities.get(expectedRef);
    if (existingRecorded?.instanceId && existingRecorded.instanceId !== liveInstanceId) {
      throw new Error(
        `GCE instance ${instanceName} conflicted with recorded numeric instanceId (expected ${existingRecorded.instanceId}, observed ${liveInstanceId})`,
      );
    }

    this.pendingCreates.delete(allocationId);
    this.instanceMachineTypes.set(expectedRef, tier.machineType);
    const recordedIdentity = this.recordInstanceIdentity(expectedRef, instanceName, verifiedInst, allocationId, bindingId);
    if (!recordedIdentity?.instanceId) {
      throw new Error(`GCE instance ${instanceName} conflicted with immutable identity custody`);
    }
    const confirmedOpName = waitRes.operationName ?? opName;
    const resourceIdentity: ComputeResourceIdentity = {
      providerKind: 'gcp_ephemeral',
      externalInstanceRef: expectedRef,
      allocationId,
      projectId: this.projectId,
      zone: this.zone,
      instanceName,
      bindingId,
      numericInstanceId: liveInstanceId,
      ...(confirmedOpName ? { createOperationName: confirmedOpName } : {}),
      createRequestId: requestId,
      verifiedAt: this.now().toISOString(),
    };
    return { externalInstanceRef: expectedRef, resourceIdentity };
  }

  async submitJob(
    externalInstanceRef: string,
    bundle: ComputeJobBundleSpec,
    options?: { readonly signal?: AbortSignal },
  ): Promise<{ readonly exitCode: number; readonly summary: string }> {
    const parsed = this.parseOwnedInstanceRef(externalInstanceRef);
    try {
      assertZeroCredentialMountOrEnv(
        {
          mountAllowlist: bundle.mountAllowlist,
          mounts: bundle.mounts,
          env: bundle.env,
          args: bundle.args,
        },
        this.guardRoots,
      );
      assertAllowedGcpValidationEnv(bundle.env);
      for (const file of bundle.files) {
        assertSafeComputeRelativePath(file.relativePath, 'gcp bundle file');
      }
    } catch (err) {
      if (err instanceof ComputeAllocationError) {
        throw new ComputeAllocationError(err.code, err.message, {
          cause: err,
          noRuntimeEffects: true,
          preSubmitRefused: true,
        });
      }
      throw err;
    }

    if (!this.scopedJobChannel && !this.jobExecutor) {
      throw new ComputeAllocationError(
        'PROVIDER_UNAVAILABLE',
        'GCP workload execution channel is not configured (live remote execution remains gated off)',
        { noRuntimeEffects: true, preSubmitRefused: true },
      );
    }
    if (this.scopedJobChannel && this.scopedJobChannel.enabled === false) {
      throw new ComputeAllocationError(
        'PROVIDER_UNAVAILABLE',
        'GCP loopback SSH scoped job channel is disabled (fail-closed; no remote execution attempted)',
        { noRuntimeEffects: true, preSubmitRefused: true },
      );
    }

    // Re-verify live GCE VM identity (project, zone, instanceName, numeric instanceId, ownership/binding labels, RUNNING) before submitJob.
    let verifiedIdentity: {
      readonly allocationId?: string;
      readonly allocationLabel?: string;
      readonly bindingId?: string;
      readonly instanceId?: string;
    } = {};
    if (this.transport && this.tokenProvider) {
      const liveCheck = await this.verifyLiveVmIdentity(externalInstanceRef, { requireRunning: true });
      if (liveCheck.state === 'absent') {
        throw new ComputeAllocationError(
          'INVALID_STATE',
          `GCE instance ${parsed.instanceName} is absent (404); refusing job dispatch`,
          { noRuntimeEffects: true, preSubmitRefused: true },
        );
      }
      if (liveCheck.state === 'mismatch') {
        throw new ComputeAllocationError(
          'INVALID_STATE',
          `GCE live identity verification refused submitJob: ${liveCheck.reason}`,
          { noRuntimeEffects: true, preSubmitRefused: true },
        );
      }
      if (liveCheck.state === 'unavailable') {
        throw new ComputeAllocationError(
          'PROVIDER_UNAVAILABLE',
          `GCE live identity verification failed before submitJob: ${liveCheck.reason}`,
          { noRuntimeEffects: true, preSubmitRefused: true },
        );
      }
      verifiedIdentity = {
        ...(liveCheck.liveAllocationId ? { allocationId: liveCheck.liveAllocationId } : {}),
        allocationLabel: liveCheck.identity.allocationLabel,
        ...(liveCheck.liveBindingId ? { bindingId: liveCheck.liveBindingId } : {}),
        ...(liveCheck.liveInstanceId ? { instanceId: liveCheck.liveInstanceId } : {}),
      };
    } else {
      const recorded = this.recordedIdentities.get(externalInstanceRef);
      if (recorded) {
        verifiedIdentity = {
          ...(recorded.allocationId ? { allocationId: recorded.allocationId } : {}),
          allocationLabel: recorded.allocationLabel,
          ...(recorded.bindingId ? { bindingId: recorded.bindingId } : {}),
          ...(recorded.instanceId ? { instanceId: recorded.instanceId } : {}),
        };
      }
    }

    if (this.scopedJobChannel && !verifiedIdentity.instanceId) {
      throw new ComputeAllocationError(
        'INVALID_STATE',
        `Missing verified numeric GCE instanceId for ${parsed.instanceName}; refusing to dispatch scoped job ${bundle.operationId}`,
        { noRuntimeEffects: true, preSubmitRefused: true },
      );
    }

    // Verify authenticated GET /v1/health on scoped workload receiver matches the live GCE VM before dispatching /run.
    let recipient: GcpJobRecipient | undefined;
    if (this.scopedJobChannel) {
      if (!this.scopedJobChannel.checkHealth) {
        throw new ComputeAllocationError('INVALID_STATE', 'GCP scoped channel lacks authenticated health', { noRuntimeEffects: true, preSubmitRefused: true });
      }
      const health = await this.scopedJobChannel.checkHealth();
      if (
        !health.ok || !health.receiverId || health.version !== GCP_RECEIVER_PROTOCOL || health.capabilityScope !== 'scoped_validation_receiver'
        || !verifiedIdentity.allocationId || !verifiedIdentity.bindingId
        || health.projectId !== this.projectId
        || health.zone !== this.zone
        || health.instanceName !== parsed.instanceName
      ) {
        throw new ComputeAllocationError(
          'INVALID_STATE',
          `GCP workload receiver /v1/health identity mismatch for ${parsed.instanceName}: expected ${this.projectId}/${this.zone}/${parsed.instanceName}, observed ${health.projectId}/${health.zone}/${health.instanceName}`,
          { noRuntimeEffects: true, preSubmitRefused: true },
        );
      }
      if (verifiedIdentity.allocationId && health.allocationId !== verifiedIdentity.allocationId) {
        throw new ComputeAllocationError(
          'INVALID_STATE',
          `GCP workload receiver /v1/health allocationId mismatch: expected ${verifiedIdentity.allocationId}, observed ${health.allocationId}`,
          { noRuntimeEffects: true, preSubmitRefused: true },
        );
      }
      if (
        verifiedIdentity.allocationLabel
        && sanitizeGcpLabelValue(health.allocationId) !== verifiedIdentity.allocationLabel
      ) {
        throw new ComputeAllocationError(
          'INVALID_STATE',
          `GCP workload receiver /v1/health allocationId label mismatch: expected ${verifiedIdentity.allocationLabel}, observed ${health.allocationId}`,
          { noRuntimeEffects: true, preSubmitRefused: true },
        );
      }
      if (verifiedIdentity.bindingId && health.bindingId !== verifiedIdentity.bindingId) {
        throw new ComputeAllocationError(
          'INVALID_STATE',
          `GCP workload receiver /v1/health bindingId mismatch: expected ${verifiedIdentity.bindingId}, observed ${health.bindingId}`,
          { noRuntimeEffects: true, preSubmitRefused: true },
        );
      }
      if (health.instanceId !== verifiedIdentity.instanceId) {
        throw new ComputeAllocationError(
          'INVALID_STATE',
          `GCP workload receiver /v1/health instanceId mismatch: expected ${verifiedIdentity.instanceId ?? 'missing'}, observed ${health.instanceId}`,
          { noRuntimeEffects: true, preSubmitRefused: true },
        );
      }
      recipient = { receiverId: health.receiverId, instanceId: health.instanceId, bindingId: health.bindingId, allocationId: health.allocationId };
      const operations = this.jobRecipients.get(externalInstanceRef) ?? new Map<string, GcpJobRecipient>();
      if (operations.has(bundle.operationId)) {
        throw new ComputeAllocationError('INVALID_STATE', 'GCP operation already has a recipient', { noRuntimeEffects: true, preSubmitRefused: true });
      }
      operations.set(bundle.operationId, recipient);
      this.jobRecipients.set(externalInstanceRef, operations);
    }

    const jobKey = `${externalInstanceRef}:${bundle.operationId}`;
    const controller = new AbortController();
    const onExternalAbort = (): void => {
      if (!controller.signal.aborted) {
        controller.abort(options?.signal?.reason ?? new Error('GCP job aborted'));
      }
    };
    if (options?.signal) {
      if (options.signal.aborted) {
        onExternalAbort();
      } else {
        options.signal.addEventListener('abort', onExternalAbort, { once: true });
      }
    }
    this.activeJobs.set(jobKey, controller);

    try {
      if (this.scopedJobChannel) {
        return await this.scopedJobChannel.submitJob(externalInstanceRef, bundle, {
          signal: controller.signal,
          identity: recipient!,
        });
      }
      return await this.jobExecutor!(externalInstanceRef, bundle, { signal: controller.signal });
    } finally {
      if (options?.signal) {
        options.signal.removeEventListener('abort', onExternalAbort);
      }
      this.activeJobs.delete(jobKey);
    }
  }

  private async verifyJobRecipient(ref: string, operationId: string): Promise<GcpJobRecipient> {
    // Losing the receiver pin (including after a restart) does not authorize rebinding to a new process.
    const pin = this.jobRecipients.get(ref)?.get(operationId);
    if (!pin || !this.scopedJobChannel?.checkHealth) throw new Error('No verified GCP operation recipient');
    const live = await this.verifyLiveVmIdentity(ref, { requireRunning: true });
    if (live.state !== 'verified' || live.liveInstanceId !== pin.instanceId
      || live.liveAllocationId !== pin.allocationId || live.liveBindingId !== pin.bindingId) {
      throw new Error('GCP job VM identity changed or could not be verified');
    }
    const health = await this.scopedJobChannel.checkHealth();
    if (!health.ok || health.version !== GCP_RECEIVER_PROTOCOL || health.capabilityScope !== 'scoped_validation_receiver'
      || health.projectId !== this.projectId || health.zone !== this.zone || health.instanceName !== this.parseOwnedInstanceRef(ref).instanceName
      || health.receiverId !== pin.receiverId || health.allocationId !== pin.allocationId || health.instanceId !== pin.instanceId
      || health.bindingId !== pin.bindingId || this.jobRecipients.get(ref)?.get(operationId) !== pin) {
      throw new Error('GCP job receiver identity changed or could not be verified');
    }
    return pin;
  }

  async cancelJob(
    externalInstanceRef: string,
    operationId: string,
    reason = 'Job cancelled',
  ): Promise<{ readonly cancelled: boolean; readonly allocationReusable?: boolean; readonly detail?: string }> {
    const parsed = this.parseOwnedInstanceRef(externalInstanceRef);
    const jobKey = `${externalInstanceRef}:${operationId}`;
    const controller = this.activeJobs.get(jobKey);
    if (controller && !controller.signal.aborted) {
      controller.abort(new Error(reason));
    }
    this.activeJobs.delete(jobKey);

    // Path 1: Scoped workload channel cancellation.
    // ONLY returns allocationReusable: true when the scoped channel explicitly confirms workload exit
    // AND live GCE identity verification confirms the exact owned VM is still RUNNING.
    if (this.scopedJobChannel) {
      let recipient: GcpJobRecipient;
      try {
        recipient = await this.verifyJobRecipient(externalInstanceRef, operationId);
      } catch {
        return { cancelled: false, allocationReusable: false, detail: 'Refused GCE instances.stop and scoped cancellation without verified operation custody' };
      }
      try {
        const scopedRes = await this.scopedJobChannel.cancelJob(externalInstanceRef, operationId, reason, recipient);
        if (scopedRes.cancelled === true && scopedRes.workloadExited === true && scopedRes.allocationReusable === true) {
          const liveCheck = await this.verifyLiveVmIdentity(externalInstanceRef, { requireRunning: true });
          if (liveCheck.state === 'verified') {
            return {
              cancelled: true,
              allocationReusable: true,
              detail: scopedRes.detail ?? `GCE scoped workload ${operationId} exited cleanly and instance ${parsed.instanceName} verified RUNNING`,
            };
          }
          return {
            cancelled: true,
            allocationReusable: false,
            detail: `GCE scoped workload ${operationId} exited, but instance ${parsed.instanceName} failed live RUNNING identity check; teardown required`,
          };
        }
      } catch {
        // Fall through to whole-VM instances.stop below.
      }
    }

    // Path 2: Whole-VM `instances.stop` (ONLY after re-verifying live GCE VM identity to protect against recreated/foreign VMs).
    // GCE docs: `instances.stop` clears `terminationTimestamp`/`maxRunDuration`, leaving a stopped VM + disk behind.
    // Therefore ALWAYS return `allocationReusable: false` so ComputeAllocationManager immediately runs `destroy()`.
    try {
      const liveCheck = await this.verifyLiveVmIdentity(externalInstanceRef, { requireRunning: false });
      if (liveCheck.state === 'absent') {
        return {
          cancelled: true,
          allocationReusable: false,
          detail: `GCE instance ${parsed.instanceName} already absent (404); not reusable`,
        };
      }
      if (liveCheck.state === 'mismatch' || liveCheck.state === 'unavailable') {
        return {
          cancelled: false,
          allocationReusable: false,
          detail: `Refused GCE instances.stop for ${parsed.instanceName}: ${liveCheck.reason}`,
        };
      }

      const requestId = deriveGcpRequestIdUuid(`gcp-stop:${parsed.projectId}:${parsed.zone}:${parsed.instanceName}:${operationId}`);
      const res = await this.requestGcpApi({
        method: 'POST',
        suffix: `/instances/${parsed.instanceName}/stop`,
        query: { requestId },
      });
      if (res.status === 404) {
        return {
          cancelled: true,
          allocationReusable: false,
          detail: `GCE instance ${parsed.instanceName} already absent (404); not reusable`,
        };
      }
      if (res.status >= 200 && res.status < 300) {
        const opPayload = parseJsonObject<GceOperationPayload>(res.bodyText);
        const waitRes = await this.waitForZoneOperation(opPayload, {
          action: 'stop',
          instanceName: parsed.instanceName,
        });
        if (!waitRes.done || waitRes.error) {
          return {
            cancelled: false,
            allocationReusable: false,
            detail: `GCE instances.stop operation for ${parsed.instanceName} did not complete cleanly: ${waitRes.error ?? waitRes.status ?? 'unknown'}`,
          };
        }
        return {
          cancelled: true,
          allocationReusable: false,
          detail: `GCE instance ${parsed.instanceName} stopped to cancel job ${operationId} (not reusable; immediate destroy required because instances.stop clears maxRunDuration)`,
        };
      }
      return {
        cancelled: false,
        allocationReusable: false,
        detail: `GCE instances.stop failed (HTTP ${res.status}): ${res.bodyText.slice(0, 200)}`,
      };
    } catch (error) {
      return {
        cancelled: false,
        allocationReusable: false,
        detail: `GCE cancelJob failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  async collectArtifacts(
    externalInstanceRef: string,
    operationId: string,
  ): Promise<readonly { readonly relativePath: string; readonly contentBase64: string; readonly sha256: string; readonly mediaType: string }[]> {
    this.parseOwnedInstanceRef(externalInstanceRef);
    if (!this.scopedJobChannel && !this.artifactCollector) {
      throw new ComputeAllocationError(
        'PROVIDER_UNAVAILABLE',
        'GCP artifact collection channel is not configured',
      );
    }
    const items = this.scopedJobChannel
      ? await this.scopedJobChannel.collectArtifacts(externalInstanceRef, operationId, await this.verifyJobRecipient(externalInstanceRef, operationId))
      : await this.artifactCollector!(externalInstanceRef, operationId);
    for (const item of items) {
      assertSafeComputeRelativePath(item.relativePath, 'gcp artifact relativePath');
    }
    return items;
  }

  async meterUsage(externalInstanceRef: string): Promise<ComputeUsageSample> {
    const parsed = this.parseOwnedInstanceRef(externalInstanceRef);
    const nowDate = this.now();
    const cachedMachineType = this.instanceMachineTypes.get(externalInstanceRef) ?? this.defaultMachineType;
    const fallbackTier = GCP_VALIDATION_MACHINE_TIERS[cachedMachineType] ?? GCP_VALIDATION_MACHINE_TIERS[this.defaultMachineType]!;
    const fallbackRate = this.computeTierTotalUsdPerHour(fallbackTier).totalUsdPerHour;

    try {
      const res = await this.requestGcpApi({
        method: 'GET',
        suffix: `/instances/${parsed.instanceName}`,
      });
      if (res.status !== 200) {
        return {
          accruedUsd: 0,
          elapsedSeconds: 0,
          usdPerHour: fallbackRate,
          meteredAt: nowDate.toISOString(),
          billingBasis: 'estimated_rate_with_hard_duration_cap',
          meterUncertain: true,
        };
      }
      const data = parseJsonObject<GceInstancePayload>(res.bodyText);
      const observedMachineType = extractMachineTypeName(data?.machineType);
      const effectiveTier = observedMachineType && observedMachineType in GCP_VALIDATION_MACHINE_TIERS
        ? GCP_VALIDATION_MACHINE_TIERS[observedMachineType]!
        : fallbackTier;
      if (observedMachineType && observedMachineType in GCP_VALIDATION_MACHINE_TIERS) {
        this.instanceMachineTypes.set(externalInstanceRef, observedMachineType);
      }
      const effectiveRate = this.computeTierTotalUsdPerHour(effectiveTier).totalUsdPerHour;

      const createdMs = data?.creationTimestamp ? Date.parse(data.creationTimestamp) : NaN;
      const elapsedSeconds = Number.isFinite(createdMs)
        ? Math.max(0, Number(((nowDate.getTime() - createdMs) / 1000).toFixed(3)))
        : 0;
      const accruedUsd = Number(((elapsedSeconds / 3600) * effectiveRate).toFixed(6));
      return {
        accruedUsd,
        elapsedSeconds,
        usdPerHour: effectiveRate,
        meteredAt: nowDate.toISOString(),
        billingBasis: 'estimated_rate_with_hard_duration_cap',
        meterUncertain: false,
      };
    } catch {
      return {
        accruedUsd: 0,
        elapsedSeconds: 0,
        usdPerHour: fallbackRate,
        meteredAt: nowDate.toISOString(),
        billingBasis: 'estimated_rate_with_hard_duration_cap',
        meterUncertain: true,
      };
    }
  }

  private forgetInstance(ref: string): void {
    this.recordedIdentities.delete(ref);
    this.jobRecipients.delete(ref);
  }

  async destroy(
    externalInstanceRef: string,
  ): Promise<{ readonly outcome: ComputeDestroyOutcome; readonly detail?: string }> {
    const parsed = this.parseOwnedInstanceRef(externalInstanceRef);
    for (const [key, controller] of this.activeJobs.entries()) {
      if (key.startsWith(`${externalInstanceRef}:`)) {
        if (!controller.signal.aborted) {
          controller.abort(new Error(`GCE instance ${parsed.instanceName} destroying`));
        }
        this.activeJobs.delete(key);
      }
    }

    try {
      // Re-verify live GCE VM identity (project, zone, instanceName, numeric instanceId, ownership/binding labels) BEFORE DELETE.
      const liveCheck = await this.verifyLiveVmIdentity(externalInstanceRef, { requireRunning: false });
      if (liveCheck.state === 'absent') {
        this.instanceMachineTypes.delete(externalInstanceRef);
        this.forgetInstance(externalInstanceRef);
        this.clearPendingCreateForInstanceName(parsed.instanceName);
        return {
          outcome: 'destroyed',
          detail: `GCE instance ${parsed.instanceName} already absent (404 confirmed deleted)`,
        };
      }
      if (liveCheck.state === 'mismatch' || liveCheck.state === 'unavailable') {
        return {
          outcome: 'cleanup_uncertain',
          detail: `Refused GCE instances.delete for ${parsed.instanceName}: ${liveCheck.reason}`,
        };
      }

      const requestId = deriveGcpRequestIdUuid(`gcp-delete:${parsed.projectId}:${parsed.zone}:${parsed.instanceName}`);
      const res = await this.requestGcpApi({
        method: 'DELETE',
        suffix: `/instances/${parsed.instanceName}`,
        query: { requestId },
      });

      if (res.status === 404) {
        this.instanceMachineTypes.delete(externalInstanceRef);
        this.forgetInstance(externalInstanceRef);
        this.clearPendingCreateForInstanceName(parsed.instanceName);
        return {
          outcome: 'destroyed',
          detail: `GCE instance ${parsed.instanceName} already absent (404 confirmed deleted)`,
        };
      }

      if (res.status >= 200 && res.status < 300) {
        if (res.status === 204 && !res.bodyText.trim()) {
          // Bodyless 204 is ambiguous without an operation receipt: verify GET /instances/{name} returns 404.
          if (await this.verifyInstanceAbsent(parsed.instanceName)) {
            this.instanceMachineTypes.delete(externalInstanceRef);
            this.forgetInstance(externalInstanceRef);
            this.clearPendingCreateForInstanceName(parsed.instanceName);
            return {
              outcome: 'destroyed',
              detail: `GCE instance ${parsed.instanceName} verified absent (404) after HTTP 204`,
            };
          }
          return {
            outcome: 'cleanup_uncertain',
            detail: `GCE delete for ${parsed.instanceName} returned bodyless 204 and GET /instances/${parsed.instanceName} did not confirm 404`,
          };
        }

        const opPayload = parseJsonObject<GceOperationPayload>(res.bodyText);
        const waitRes = await this.waitForZoneOperation(opPayload, {
          action: 'delete',
          instanceName: parsed.instanceName,
        });
        // Even an error-free DONE is not proof the instance and its billable resources disappeared.
        if (await this.verifyInstanceAbsent(parsed.instanceName)) {
          this.instanceMachineTypes.delete(externalInstanceRef);
          this.forgetInstance(externalInstanceRef);
          this.clearPendingCreateForInstanceName(parsed.instanceName);
          return {
            outcome: 'destroyed',
            detail: `GCE instance ${parsed.instanceName} verified absent (404) after delete operation status=${waitRes.status ?? 'unknown'}`,
          };
        }

        return {
          outcome: 'cleanup_uncertain',
          detail: `GCE delete operation for ${parsed.instanceName} did not confirm deletion: ${waitRes.error ?? `status=${waitRes.status ?? 'unknown'}`}`,
        };
      }

      return {
        outcome: 'cleanup_uncertain',
        detail: `GCE instances.delete returned HTTP ${res.status}: ${res.bodyText.slice(0, 200)}`,
      };
    } catch (error) {
      return {
        outcome: 'cleanup_uncertain',
        detail: `GCE destroy failed for ${parsed.instanceName}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}
