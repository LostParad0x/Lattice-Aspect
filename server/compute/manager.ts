import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import {
  OperationIdSchema,
  Sha256HexSchema,
  type ComputeAllocationProvider,
  type ComputeAllocationState,
  type ComputeAllocationSummaryItem,
  type ComputeApprovalGatingModel,
  type ComputeBillingBasis,
  type ComputeJobBundleSpec,
  type ComputeLeasePreview,
  type ComputeLeaseRequest,
  type ComputeProviderCapabilities,
  type ComputeResourceIdentity,
  type ComputeStatusSummary,
  type ComputeUsageMeteringSnapshot,
  type NativeWorkspaceOverviewSnapshot,
} from '../../shared/native-architecture-contracts.js';
import type { ArtifactRecord, ComputeAllocationRecord } from '../../shared/runtime-contract-v2.js';
import { redactSecrets } from '../agents/redact.js';
import type { LatticeDb } from '../db/lattice-db.js';
import { TransactionalOutbox } from '../db/outbox.js';
import { isInside, looksLikeSecretPath, realpathLenient } from '../lib/paths.js';

export type ComputeAllocationErrorCode =
  | 'INVALID_INPUT'
  | 'CURSOR_RETIRED'
  | 'PROVIDER_BANNED'
  | 'PROVIDER_NOT_FOUND'
  | 'PROVIDER_UNAVAILABLE'
  | 'OWNER_APPROVAL_REQUIRED'
  | 'OWNER_APPROVAL_DENIED'
  | 'AMBIENT_CREDENTIALS_FORBIDDEN'
  | 'TTL_EXCEEDED'
  | 'BUDGET_EXCEEDED'
  | 'NOT_FOUND'
  | 'INVALID_STATE'
  | 'ALLOCATION_EXPIRED'
  | 'UNSAFE_PATH'
  | 'ARTIFACT_HASH_MISMATCH'
  | 'ARTIFACT_SIZE_EXCEEDED'
  | 'SUSPEND_UNSUPPORTED'
  | 'PROVISION_FAILED'
  | 'JOB_FAILED';

export interface ComputeAllocationErrorOptions {
  readonly cause?: unknown;
  /** True ONLY when failure is proven strictly before any remote/runtime dispatch (zero side effects). */
  readonly noRuntimeEffects?: boolean;
  /** Alias for `noRuntimeEffects`: true ONLY on proven pre-submit refusal with zero remote side effects. */
  readonly preSubmitRefused?: boolean;
}

export class ComputeAllocationError extends Error {
  readonly code: ComputeAllocationErrorCode;
  readonly noRuntimeEffects?: boolean;
  readonly preSubmitRefused?: boolean;

  constructor(code: ComputeAllocationErrorCode, message: string, causeOrOptions?: unknown) {
    const isOpts = causeOrOptions !== null
      && typeof causeOrOptions === 'object'
      && !(causeOrOptions instanceof Error)
      && ('cause' in causeOrOptions || 'noRuntimeEffects' in causeOrOptions || 'preSubmitRefused' in causeOrOptions);
    const opts = isOpts ? (causeOrOptions as ComputeAllocationErrorOptions) : undefined;
    const cause = isOpts ? opts?.cause : causeOrOptions;
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'ComputeAllocationError';
    this.code = code;
    if (opts?.noRuntimeEffects === true || opts?.preSubmitRefused === true) {
      this.noRuntimeEffects = true;
      this.preSubmitRefused = true;
    }
  }
}

function isProvenPreSubmitRefusal(error: unknown): boolean {
  if (!error || typeof error !== 'object') return false;
  const rec = error as { noRuntimeEffects?: unknown; preSubmitRefused?: unknown };
  return rec.noRuntimeEffects === true || rec.preSubmitRefused === true;
}

export type OwnerApprovalVerifier = (
  approvalId: string,
  req: ComputeLeaseRequest,
) => Promise<boolean> | boolean;

export interface ComputeAllocationManagerOptions {
  readonly enabled?: boolean;
  readonly now?: () => Date;
  readonly verifyOwnerApproval?: OwnerApprovalVerifier;
  readonly outbox?: TransactionalOutbox;
  readonly maxArtifactBytes?: number;
  readonly maxTotalArtifactsBytes?: number;
  readonly leaseOwner?: string;
  readonly leaseMs?: number;
  /** Optional owner vault root path that must NEVER be mounted or forwarded into ephemeral compute. */
  readonly vaultPath?: string;
  /** Optional app data directory (`page.key`, secret store, etc.) that must NEVER be mounted or forwarded. */
  readonly dataDir?: string;
  /** Additional local root paths explicitly forbidden from compute mounts or env forwarding. */
  readonly forbiddenMountRoots?: readonly string[];
  /**
   * Enforces single-use owner-approval proposal binding from `previewLease()` before `provisionAllocation()`
   * (default `true`; never off by default). Truthfully implements owner-page single-use UI approval gating
   * bound to exact `{ provider, spec, maxDurationMs, budgetCap, mountAllowlist }` — not OS-level hardware click attestation.
   */
  readonly requireOwnerApprovalProposal?: boolean;
  /** Validity window for single-use owner-approval proposals in milliseconds (default 5 minutes). */
  readonly approvalProposalTtlMs?: number;
  /** Arms active TTL expiry and live budget-metering timers for active allocations (default `true`). */
  readonly enableTimers?: boolean;
  /** Live budget-metering poll interval in milliseconds for active allocations (default `1000`; `0` disables periodic polling). */
  readonly budgetMeterIntervalMs?: number;
  /** Bounded wait for provider `cancelJob()` on timeout/stop before escalating to teardown (default `5000` ms). */
  readonly jobCancelTimeoutMs?: number;
  /** Bounded wait for provider `findAllocationById()` reconciliation lookups (default `5000` ms). */
  readonly providerLookupTimeoutMs?: number;
}

export interface ComputeShutdownOptions {
  readonly timeoutMs?: number;
  readonly reason?: string;
}

export interface ComputeShutdownReport {
  readonly completedAt: string;
  readonly timedOut: boolean;
  readonly cleanedIds: readonly string[];
  readonly uncertainIds: readonly string[];
  readonly cancelledJobOperationIds: readonly string[];
}

export interface ComputeAllocationEventRecord {
  readonly id: string;
  readonly allocationId: string;
  readonly fromState?: ComputeAllocationState;
  readonly toState: ComputeAllocationState;
  readonly reason?: string;
  readonly operationId?: string;
  readonly metadata: Readonly<Record<string, unknown>>;
  readonly createdAt: string;
}

export interface ComputeJobExecutionResult {
  readonly allocationId: string;
  readonly operationId: string;
  readonly exitCode: number;
  readonly summary: string;
}

export interface PulledComputeArtifact {
  readonly record: ArtifactRecord;
  readonly bytes: Buffer;
}

export interface ComputeReconciliationReport {
  readonly checkedAt: string;
  readonly expiredSweptCount: number;
  readonly expiredCleanedIds: readonly string[];
  readonly expiredUncertainIds: readonly string[];
  readonly interruptedMarkedUncertainIds: readonly string[];
  readonly interruptedCleanedIds: readonly string[];
  readonly unprovisionedCleanedIds: readonly string[];
  readonly rearmedTimerIds: readonly string[];
  readonly outboxMarkedUncertainCount: number;
}

export interface ComputeReconcileOptions {
  /**
   * When `true`, interrupted `'cleaning'` allocations that hold an `externalInstanceRef` and have a
   * registered provider are immediately retried for deterministic teardown confirmation after recording
   * the crash-recovery event. Any destroy that still cannot be confirmed remains `'cleanup_uncertain'`.
   */
  readonly retryInterruptedCleanup?: boolean;
}

export interface ComputeCredentialGuardRoots {
  readonly vaultPath?: string;
  readonly dataDir?: string;
  readonly forbiddenMountRoots?: readonly string[];
}

interface ComputeAllocationRow {
  id: string;
  project_id: string | null;
  requested_by_session_id: string | null;
  driver_id: string;
  owner_approval_id: string;
  ttl_seconds: number;
  budget_cap_usd: number;
  state: ComputeAllocationState;
  external_instance_ref: string | null;
  ambient_credentials_mounted: number;
  created_at: string;
  expires_at: string;
  updated_at: string;
}

interface ComputeAllocationEventRow {
  id: string;
  allocation_id: string;
  from_state: ComputeAllocationState | null;
  to_state: ComputeAllocationState;
  reason: string | null;
  operation_id: string | null;
  metadata_json: string;
  created_at: string;
}

interface RegisteredProviderEntry {
  readonly provider: ComputeAllocationProvider;
  capabilities: ComputeProviderCapabilities;
}

const DEFAULT_MAX_ARTIFACT_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_ARTIFACTS_BYTES = 64 * 1024 * 1024;
const DEFAULT_LEASE_OWNER = 'compute-allocation-manager';
const DEFAULT_LEASE_MS = 60_000;
const DEFAULT_APPROVAL_PROPOSAL_TTL_MS = 5 * 60_000;
const DEFAULT_BUDGET_METER_INTERVAL_MS = 1_000;
const DEFAULT_JOB_CANCEL_TIMEOUT_MS = 5_000;
const DEFAULT_PROVIDER_LOOKUP_TIMEOUT_MS = 5_000;
const DEFAULT_SHUTDOWN_TIMEOUT_MS = 5_000;
const MAX_NODE_TIMEOUT_MS = 2_147_483_647;
const COMPUTE_FENCING_EPOCH = 1;
const OWNER_PAGE_APPROVAL_GATING_MODEL: ComputeApprovalGatingModel = 'owner_page_single_use_ui_approval';

interface PendingOwnerApprovalProposal {
  readonly tokenHashHex: string;
  readonly bindingHashHex: string;
  readonly expiresAtMs: number;
}

interface AllocationMeterState {
  estimatedUsdPerHour: number;
  resolvedTier?: string;
  includesNonCpuEstimate?: boolean;
  normalizedSpec?: Readonly<Record<string, unknown>>;
  readonly startedAtMs: number;
  highWaterUsd: number;
  persistedHighWaterUsd: number;
  lastMeteredAt: string;
  meterUncertain: boolean;
  persistedMeterUncertain: boolean;
  billingBasis: ComputeBillingBasis;
}

interface ActiveJobHandle {
  readonly operationId: string;
  readonly externalInstanceRef: string;
  readonly driverId: string;
  readonly controller: AbortController;
}

const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;

const SELECT_ALLOCATION_COLS = `id, project_id, requested_by_session_id, driver_id, owner_approval_id,
  ttl_seconds, budget_cap_usd, state, external_instance_ref, ambient_credentials_mounted,
  created_at, expires_at, updated_at`;

const ACTIVE_STATES: readonly ComputeAllocationState[] = [
  'requested',
  'awaiting_owner_auth',
  'provisioning',
  'ready',
  'running',
  'suspended',
  'cleaning',
];

function sanitizeReason(value: string | undefined): string | null {
  if (value === undefined) return null;
  return redactSecrets(value).slice(0, 1000);
}

function makeId(prefix: string): string {
  return `${prefix}_${randomUUID().replace(/-/g, '')}`;
}

function isCursorReference(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return normalized === 'cursor' || /(?:^|[^a-z0-9])cursor(?:[^a-z0-9]|$)/.test(normalized);
}

function isBannedComputeProvider(value: string): boolean {
  const normalized = value.trim().toLowerCase();
  return normalized === 'google-colab'
    || normalized === 'google_colab'
    || normalized === 'colab'
    || /(?:^|[^a-z0-9])colab(?:[^a-z0-9]|$)/.test(normalized);
}

/**
 * Formats an allocation lifecycle state for human-readable status displays.
 * Never reports `'cleanup_uncertain'` as `'done'`, `'cleaned'`, or `'destroyed'`.
 */
export function formatComputeAllocationStateLabel(state: ComputeAllocationState): string {
  if (state === 'cleanup_uncertain') return 'cleanup uncertain';
  if (state === 'awaiting_owner_auth') return 'awaiting owner approval';
  return state;
}

function normalizeGuardPath(raw: string): string {
  return raw.trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
}

function isNetworkOrDevicePath(raw: string): boolean {
  const trimmed = raw.trim();
  return /^\\\\/.test(trimmed) || /^\/\//.test(trimmed);
}

function isDriveRelativePath(raw: string): boolean {
  return /^[A-Za-z]:(?![\\/])/.test(raw.trim());
}

function expandTildePath(raw: string): string {
  const trimmed = raw.trim();
  if (trimmed === '~' || trimmed.startsWith('~/') || trimmed.startsWith('~\\')) {
    return path.join(os.homedir(), trimmed.slice(1));
  }
  return trimmed;
}

function pathMatchesOrInside(candidate: string, forbiddenRoot: string): boolean {
  const normCand = normalizeGuardPath(candidate);
  const normRoot = normalizeGuardPath(forbiddenRoot);
  if (!normCand || !normRoot) return false;
  return normCand === normRoot || normCand.startsWith(`${normRoot}/`);
}

function canonicalizeValue(value: unknown): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (Array.isArray(value)) {
    return value.map((item) => canonicalizeValue(item));
  }
  const obj = value as Record<string, unknown>;
  const sorted: Record<string, unknown> = {};
  for (const key of Object.keys(obj).sort()) {
    const val = obj[key];
    if (val !== undefined) {
      sorted[key] = canonicalizeValue(val);
    }
  }
  return sorted;
}

function mergeMountAllowlist(
  mountAllowlist?: readonly string[],
  mounts?: readonly string[],
): string[] {
  const combined = [...(mountAllowlist ?? []), ...(mounts ?? [])];
  if (combined.length === 0) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of combined) {
    const trimmed = typeof raw === 'string' ? raw.trim() : '';
    const key = normalizeGuardPath(path.resolve(expandTildePath(trimmed)));
    if (!seen.has(key)) {
      seen.add(key);
      out.push(trimmed);
    }
  }
  return out;
}

function canonicalizeMountAllowlistForBinding(
  mountAllowlist?: readonly string[],
  mounts?: readonly string[],
): string[] {
  const combined = [...(mountAllowlist ?? []), ...(mounts ?? [])];
  if (combined.length === 0) return [];
  const normalized = combined.map((raw) => {
    const expanded = expandTildePath(raw);
    const abs = path.resolve(expanded);
    const real = realpathLenient(abs);
    return normalizeGuardPath(real);
  });
  return [...new Set(normalized)].sort();
}

const FORBIDDEN_MOUNT_PATTERN = /(?:^|\/)(?:\.ssh|\.aws|\.claude|\.codex|\.gnupg|\.kube|\.docker|\.azure|\.gemini|secret[-_]?store|secrets)(?:\/|$)|(?:^|\/)\.config\/(?:gcloud|gh)(?:\/|$)|(?:^|\/)(?:id_rsa|id_ed25519|id_ecdsa|id_dsa|authorized_keys|known_hosts|page\.key|\.credentials\.json|auth\.json|hermes-key\.json|secrets\.json|\.env(?:\.[^/]+)?|[^/]+-key\.json)$|\.(?:pem|key|p12|pfx)$/i;

const FORBIDDEN_ENV_KEY_PATTERN = /^(?:SSH_AUTH_SOCK|SSH_AGENT_PID|SSH_PRIVATE_KEY|AGENTIC_OS_VAULT|LATTICE_VAULT|VAULT_PATH|VAULT_TOKEN|AGENTIC_OS_PAGE_KEY|LATTICE_PAGE_KEY|SECRET_STORE.*|GOOGLE_APPLICATION_CREDENTIALS|ANTHROPIC_API_KEY|OPENAI_API_KEY|GEMINI_API_KEY|HF_TOKEN|HUGGING_FACE_HUB_TOKEN|GITHUB_TOKEN|GH_TOKEN|NPM_TOKEN|AWS_ACCESS_KEY_ID|AWS_SECRET_ACCESS_KEY|AWS_SESSION_TOKEN|AWS_PROFILE|AWS_SHARED_CREDENTIALS_FILE|AWS_CONFIG_FILE|KUBECONFIG|DOCKER_AUTH_CONFIG|CLOUDSDK_CONFIG|AZURE_CONFIG_DIR|GH_CONFIG_DIR)$|(?:_API_KEY|_SECRET|_TOKEN|_PRIVATE_KEY|_PASSWORD|_CREDENTIALS?)$/i;

const FORBIDDEN_RUNTIME_CONTROL_ENV_KEY_PATTERN = /^(?:NODE_OPTIONS|NODE_PATH|NODE_EXTRA_CA_CERTS|NODE_REDIRECT_WARNINGS|NODE_PRESERVE_SYMLINKS|NODE_PRESERVE_SYMLINKS_MAIN|NODE_ICU_DATA|NODE_TLS_REJECT_UNAUTHORIZED|NODE_V8_COVERAGE|UV_THREADPOOL_SIZE|LD_PRELOAD|LD_LIBRARY_PATH|LD_AUDIT|LD_DEBUG|DYLD_.*|BASH_ENV|ENV|PROMPT_COMMAND|IFS|PATH|PATHEXT|COMSPEC|SYSTEMROOT|SHELL|PYTHONPATH|PYTHONSTARTUP|RUBYOPT|PERL5OPT|JAVA_TOOL_OPTIONS|_JAVA_OPTIONS|ELECTRON_RUN_AS_NODE|ELECTRON_NO_ATTACH_CONSOLE|V8_FLAGS)$/i;

const FORBIDDEN_ENV_VALUE_PATTERN = /(?:^|[\\/])(?:\.ssh|\.aws|\.claude|\.codex|\.gnupg|\.kube|\.docker|\.azure|\.gemini|secret[-_]?store)(?:[\\/]|$)|(?:^|[\\/])\.config[\\/](?:gcloud|gh)(?:[\\/]|$)|(?:page\.key|hermes-key\.json|\.credentials\.json|auth\.json|id_rsa|id_ed25519|id_ecdsa)/i;

function isForbiddenMountPath(
  rawMount: string,
  forbiddenRootPairs: readonly { readonly abs: string; readonly real: string }[],
  homeAbs: string,
  homeReal: string,
): string | undefined {
  if (typeof rawMount !== 'string' || !rawMount.trim() || /[\0\r\n]/.test(rawMount)) {
    return 'Check which folders you want to share with the temporary computer.';
  }
  const trimmed = rawMount.trim();
  if (isNetworkOrDevicePath(trimmed)) {
    return 'Choose a folder on this PC. You can’t share a network or device path with a temporary computer.';
  }
  if (isDriveRelativePath(trimmed)) {
    return 'Enter the full path to the folder, including the drive and the backslash after it.';
  }

  const expanded = expandTildePath(trimmed);
  const normRaw = normalizeGuardPath(trimmed);
  const normExpanded = normalizeGuardPath(expanded);
  if (
    FORBIDDEN_MOUNT_PATTERN.test(normRaw)
    || FORBIDDEN_MOUNT_PATTERN.test(normExpanded)
    || looksLikeSecretPath(trimmed)
    || looksLikeSecretPath(expanded)
  ) {
    return 'The app won’t share protected SSH files, sign-in details or saved secrets with a temporary computer.';
  }
  if (!path.isAbsolute(expanded)) {
    return 'Enter the full path to each folder on this PC.';
  }

  const absMount = path.resolve(expanded);
  const normAbs = normalizeGuardPath(absMount);
  if (FORBIDDEN_MOUNT_PATTERN.test(normAbs) || looksLikeSecretPath(absMount)) {
    return 'The app won’t share protected SSH files, sign-in details or saved secrets with a temporary computer.';
  }
  if (absMount === path.parse(absMount).root) {
    return 'Choose a specific folder. You can’t share a whole drive or file system with a temporary computer.';
  }
  if (isInside(absMount, homeAbs)) {
    return 'Choose a specific folder. You can’t share your entire home folder or a folder that contains it.';
  }

  // Resolve symlinks, Windows junctions, and dangling links before verifying containment.
  const realMount = realpathLenient(absMount);
  let directEntry: fs.Stats | undefined;
  try {
    directEntry = fs.lstatSync(absMount, { throwIfNoEntry: false });
  } catch {
    directEntry = undefined;
  }
  if (directEntry?.isSymbolicLink() && normalizeGuardPath(realMount) === normAbs) {
    return 'This folder link has no reachable destination or loops back on itself. Choose the folder directly.';
  }

  const normReal = normalizeGuardPath(realMount);
  if (FORBIDDEN_MOUNT_PATTERN.test(normReal) || looksLikeSecretPath(realMount)) {
    return 'This link points to protected SSH files, sign-in details or saved secrets. Choose another folder.';
  }
  if (realMount === path.parse(realMount).root || isInside(realMount, homeReal)) {
    return 'This path leads to a whole drive, file system or home folder. Choose a specific folder.';
  }

  for (const root of forbiddenRootPairs) {
    // Reject paths inside/equal to a forbidden root AND ancestor dirs that swallow a forbidden root.
    if (
      isInside(root.abs, absMount)
      || isInside(root.real, realMount)
      || isInside(absMount, root.abs)
      || isInside(realMount, root.real)
      || pathMatchesOrInside(absMount, root.abs)
      || pathMatchesOrInside(realMount, root.real)
    ) {
      return 'Choose a folder outside your notes, app data and protected sign-in files. You can’t share those folders, links to them or folders that contain them.';
    }
  }

  return undefined;
}

/**
 * Enforces WP-7 zero-credential isolation: rejects ambient vault, `~/.ssh`, `~/.claude`, `~/.codex`,
 * secret-store and credential-bearing flags, mount allowlist entries (including `..` traversals,
 * ancestor directories, and symlink/junction escapes), environment forwarding, and job arguments
 * referencing protected paths.
 */
export function assertZeroCredentialMountOrEnv(
  input: {
    readonly mountAmbientVault?: boolean;
    readonly mountAmbientSsh?: boolean;
    readonly mountSecretStore?: boolean;
    readonly mountAllowlist?: readonly string[];
    readonly mounts?: readonly string[];
    readonly env?: Readonly<Record<string, string>>;
    readonly args?: readonly string[];
  },
  roots?: ComputeCredentialGuardRoots,
): void {
  if (input.mountAmbientVault === true || input.mountAmbientSsh === true || input.mountSecretStore === true) {
    throw new ComputeAllocationError(
      'AMBIENT_CREDENTIALS_FORBIDDEN',
      'Ambient credentials (vault, SSH keys, or secret store) are forbidden on ephemeral compute allocations',
    );
  }

  const homeAbs = path.resolve(os.homedir());
  const homeReal = realpathLenient(homeAbs);
  const forbiddenRoots = [
    path.join(homeAbs, '.ssh'),
    path.join(homeAbs, '.aws'),
    path.join(homeAbs, '.claude'),
    path.join(homeAbs, '.codex'),
    path.join(homeAbs, '.gnupg'),
    path.join(homeAbs, '.kube'),
    path.join(homeAbs, '.docker'),
    path.join(homeAbs, '.azure'),
    path.join(homeAbs, '.gemini'),
    path.join(homeAbs, '.config', 'gcloud'),
    path.join(homeAbs, '.config', 'gh'),
    ...(roots?.vaultPath ? [roots.vaultPath] : []),
    ...(roots?.dataDir ? [roots.dataDir] : []),
    ...(roots?.forbiddenMountRoots ?? []),
  ].filter((p) => typeof p === 'string' && p.trim().length > 0);

  const forbiddenRootPairs = forbiddenRoots.map((raw) => {
    const abs = path.resolve(expandTildePath(raw));
    return { abs, real: realpathLenient(abs) };
  });

  const allMounts = [...(input.mountAllowlist ?? []), ...(input.mounts ?? [])];
  for (const rawMount of allMounts) {
    const reason = isForbiddenMountPath(rawMount, forbiddenRootPairs, homeAbs, homeReal);
    if (reason) {
      throw new ComputeAllocationError('AMBIENT_CREDENTIALS_FORBIDDEN', reason);
    }
  }

  if (input.env) {
    for (const [key, value] of Object.entries(input.env)) {
      const trimmedKey = key.trim();
      if (!trimmedKey || FORBIDDEN_ENV_KEY_PATTERN.test(trimmedKey)) {
        throw new ComputeAllocationError(
          'AMBIENT_CREDENTIALS_FORBIDDEN',
          `The app won’t share the sensitive setting ${key} with a temporary computer.`,
        );
      }
      if (typeof value !== 'string') {
        throw new ComputeAllocationError(
          'INVALID_INPUT',
          `Enter a text value for ${key} before sharing it with a temporary computer.`,
          { noRuntimeEffects: true, preSubmitRefused: true },
        );
      }
      if (value.trim()) {
        const expandedVal = expandTildePath(value);
        if (
          FORBIDDEN_ENV_VALUE_PATTERN.test(value)
          || FORBIDDEN_ENV_VALUE_PATTERN.test(expandedVal)
          || looksLikeSecretPath(value)
          || looksLikeSecretPath(expandedVal)
        ) {
          throw new ComputeAllocationError(
            'AMBIENT_CREDENTIALS_FORBIDDEN',
            `The setting ${key} points to protected sign-in or SSH files. Remove it from the settings you share.`,
          );
        }
        const checkPathCandidates = [value, expandedVal];
        if (!isNetworkOrDevicePath(expandedVal) && path.isAbsolute(expandedVal)) {
          const absVal = path.resolve(expandedVal);
          const realVal = realpathLenient(absVal);
          checkPathCandidates.push(absVal, realVal);
          if (looksLikeSecretPath(absVal) || looksLikeSecretPath(realVal)) {
            throw new ComputeAllocationError(
              'AMBIENT_CREDENTIALS_FORBIDDEN',
              `The setting ${key} leads to protected sign-in files or secrets. Remove it from the settings you share.`,
            );
          }
        }
        for (const root of forbiddenRootPairs) {
          if (checkPathCandidates.some((c) => pathMatchesOrInside(c, root.abs) || pathMatchesOrInside(c, root.real))) {
            throw new ComputeAllocationError(
              'AMBIENT_CREDENTIALS_FORBIDDEN',
              `The setting ${key} points to your notes or protected app data. Remove it from the settings you share.`,
            );
          }
        }
      }
      if (FORBIDDEN_RUNTIME_CONTROL_ENV_KEY_PATTERN.test(trimmedKey)) {
        throw new ComputeAllocationError(
          'INVALID_INPUT',
          `The setting ${key} controls how programs load or run. The app won’t share it with a temporary computer.`,
          { noRuntimeEffects: true, preSubmitRefused: true },
        );
      }
    }
  }

  if (input.args) {
    for (const arg of input.args) {
      if (typeof arg !== 'string' || !arg.trim()) continue;
      const expandedArg = expandTildePath(arg);
      if (
        FORBIDDEN_ENV_VALUE_PATTERN.test(arg)
        || FORBIDDEN_ENV_VALUE_PATTERN.test(expandedArg)
        || looksLikeSecretPath(arg)
        || looksLikeSecretPath(expandedArg)
      ) {
        throw new ComputeAllocationError(
          'AMBIENT_CREDENTIALS_FORBIDDEN',
          'Refusing job argument referencing protected SSH, credential, or secret-store path',
        );
      }
      const argCandidates = [arg, expandedArg];
      if (!isNetworkOrDevicePath(expandedArg) && path.isAbsolute(expandedArg)) {
        const absArg = path.resolve(expandedArg);
        const realArg = realpathLenient(absArg);
        argCandidates.push(absArg, realArg);
        if (looksLikeSecretPath(absArg) || looksLikeSecretPath(realArg)) {
          throw new ComputeAllocationError(
            'AMBIENT_CREDENTIALS_FORBIDDEN',
            'Refusing job argument resolving to protected SSH, credential, or secret-store path',
          );
        }
      }
      for (const root of forbiddenRootPairs) {
        const normRootAbs = normalizeGuardPath(root.abs);
        const normRootReal = normalizeGuardPath(root.real);
        if (
          argCandidates.some((c) => {
            const nc = normalizeGuardPath(c);
            return (normRootAbs && nc.includes(normRootAbs)) || (normRootReal && nc.includes(normRootReal));
          })
        ) {
          throw new ComputeAllocationError(
            'AMBIENT_CREDENTIALS_FORBIDDEN',
            'Refusing job argument referencing vault or protected app data path',
          );
        }
      }
    }
  }
}

/**
 * Validates relative paths for compute job bundles and pulled artifacts.
 * Rejects path traversal (`..`), absolute/drive-qualified paths, control chars, `.env*`,
 * `page.key`, `*-key.json`, `.credentials.json`, secret-store paths, and SSH private key paths.
 */
export function assertSafeComputeRelativePath(relativePath: string, context = 'relativePath'): void {
  if (typeof relativePath !== 'string' || !relativePath.trim()) {
    throw new ComputeAllocationError('UNSAFE_PATH', `Enter a path for ${context} relative to the working folder.`);
  }
  if (/[\0\r\n]/.test(relativePath)) {
    throw new ComputeAllocationError('UNSAFE_PATH', `${context} contains control characters. Remove them from the path.`);
  }
  if (/^[A-Za-z]:/.test(relativePath) || relativePath.startsWith('/') || relativePath.startsWith('\\')) {
    throw new ComputeAllocationError('UNSAFE_PATH', `Use a relative path for ${context}. Leave out the drive letter and leading slash.`);
  }

  const segments = relativePath.split(/[\\/]/);
  for (const segment of segments) {
    if (!segment || segment === '.' || segment === '..') {
      throw new ComputeAllocationError('UNSAFE_PATH', `${context} has an empty path segment or tries to leave the folder. Check ${relativePath}.`);
    }
    const lower = segment.toLowerCase();
    if (
      lower === '.ssh'
      || lower === '.aws'
      || lower === '.claude'
      || lower === '.codex'
      || lower === '.gnupg'
      || lower === '.kube'
      || lower === '.docker'
      || lower === '.azure'
      || lower === '.gemini'
      || lower === 'secret-store'
      || lower === 'secret_store'
    ) {
      throw new ComputeAllocationError('UNSAFE_PATH', `${context} points to a protected folder containing sign-in details (${segment}).`);
    }
  }

  const basename = segments[segments.length - 1]!.toLowerCase();
  if (
    looksLikeSecretPath(relativePath)
    || basename === '.env'
    || basename.startsWith('.env.')
    || basename === 'page.key'
    || basename.endsWith('-key.json')
    || basename === '.credentials.json'
    || basename === 'auth.json'
    || basename === 'secrets.json'
    || basename === 'id_rsa'
    || basename === 'id_ed25519'
    || basename === 'id_ecdsa'
    || basename === 'id_dsa'
    || basename === 'authorized_keys'
    || basename === 'known_hosts'
    || basename.endsWith('.pem')
    || basename.endsWith('.key')
  ) {
    throw new ComputeAllocationError('UNSAFE_PATH', `${context} points to a sensitive file that’s off limits (${basename}).`);
  }
}

function classifyArtifactKind(mediaType: string, relativePath: string): ArtifactRecord['kind'] {
  const mt = mediaType.toLowerCase();
  const rp = relativePath.toLowerCase();
  if (mt.startsWith('image/') || mt.startsWith('video/') || mt.startsWith('audio/')) return 'media';
  if (rp.endsWith('.diff') || rp.endsWith('.patch')) return 'diff_snapshot';
  if (rp.endsWith('.log')) return 'log_spool';
  if (mt === 'application/zip' || mt === 'application/gzip' || rp.endsWith('.tar.gz') || rp.endsWith('.tgz')) return 'bundle';
  if (mt === 'application/json' || mt.startsWith('text/')) return 'report';
  return 'binary';
}

function decodeStrictBase64(value: string): Buffer {
  if (typeof value !== 'string') {
    throw new ComputeAllocationError('ARTIFACT_HASH_MISMATCH', 'Artifact contentBase64 must be a string');
  }
  const compact = value.replace(/\s+/g, '');
  if (compact.length > 0 && !BASE64_PATTERN.test(compact)) {
    throw new ComputeAllocationError('ARTIFACT_HASH_MISMATCH', 'Artifact contentBase64 is malformed base64');
  }
  return Buffer.from(compact, 'base64');
}

function digestsEqual(expectedHex: string, actualHex: string): boolean {
  const a = Buffer.from(expectedHex.toLowerCase(), 'hex');
  const b = Buffer.from(actualHex.toLowerCase(), 'hex');
  return a.length === 32 && b.length === 32 && timingSafeEqual(a, b);
}

function rowToAllocationRecord(row: ComputeAllocationRow): ComputeAllocationRecord {
  return {
    id: row.id,
    ...(row.project_id !== null ? { projectId: row.project_id } : {}),
    ...(row.requested_by_session_id !== null ? { requestedBySessionId: row.requested_by_session_id } : {}),
    driverId: row.driver_id,
    ownerApprovalId: row.owner_approval_id,
    ttlSeconds: Number(row.ttl_seconds),
    budgetCapUsd: Number(row.budget_cap_usd),
    state: row.state,
    ...(row.external_instance_ref !== null ? { externalInstanceRef: row.external_instance_ref } : {}),
    ambientCredentialsMounted: false,
    createdAt: row.created_at,
    expiresAt: row.expires_at,
    updatedAt: row.updated_at,
  };
}

function rowToSummaryItem(row: ComputeAllocationRow): ComputeAllocationSummaryItem {
  return {
    id: row.id,
    ...(row.project_id !== null ? { projectId: row.project_id } : {}),
    driverId: row.driver_id,
    state: row.state,
    ttlSeconds: Number(row.ttl_seconds),
    budgetCapUsd: Number(row.budget_cap_usd),
    ambientCredentialsMounted: 0,
    expiresAt: row.expires_at,
    updatedAt: row.updated_at,
  };
}

function rowToEventRecord(row: ComputeAllocationEventRow): ComputeAllocationEventRecord {
  let metadata: Record<string, unknown> = {};
  try {
    const parsed: unknown = JSON.parse(row.metadata_json);
    if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
      metadata = parsed as Record<string, unknown>;
    }
  } catch {
    metadata = {};
  }
  return {
    id: row.id,
    allocationId: row.allocation_id,
    ...(row.from_state !== null ? { fromState: row.from_state } : {}),
    toState: row.to_state,
    ...(row.reason !== null ? { reason: row.reason } : {}),
    ...(row.operation_id !== null ? { operationId: row.operation_id } : {}),
    metadata,
    createdAt: row.created_at,
  };
}

function selectAllocationRow(rawDb: DatabaseSync, allocationId: string): ComputeAllocationRow | undefined {
  return rawDb
    .prepare(`SELECT ${SELECT_ALLOCATION_COLS} FROM compute_allocations WHERE id = ?`)
    .get(allocationId) as unknown as ComputeAllocationRow | undefined;
}

const SAFE_NUMERIC_RESOURCE_ID_PATTERN = /^[0-9]{1,30}$/;

function sanitizeResourceIdentityString(value: unknown, maxLen = 256): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > maxLen || /[\0\r\n]/.test(trimmed)) return undefined;
  return trimmed;
}

/**
 * Strictly whitelists ONLY non-secret `ComputeResourceIdentity` fields for durable SQLite event metadata custody.
 * Never persists bearer tokens, credentials, headers, or arbitrary untrusted fields.
 */
export function sanitizeNonSecretResourceIdentity(raw: unknown): ComputeResourceIdentity | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const obj = raw as Record<string, unknown>;
  const externalInstanceRef = sanitizeResourceIdentityString(obj.externalInstanceRef, 512);
  const allocationId = sanitizeResourceIdentityString(obj.allocationId, 160);
  if (!externalInstanceRef || !allocationId) return undefined;

  const providerKind = sanitizeResourceIdentityString(obj.providerKind, 64);
  const projectId = sanitizeResourceIdentityString(obj.projectId, 128);
  const zone = sanitizeResourceIdentityString(obj.zone, 128);
  const instanceName = sanitizeResourceIdentityString(obj.instanceName, 128);
  const bindingId = sanitizeResourceIdentityString(obj.bindingId, 128);
  const rawNumericId = sanitizeResourceIdentityString(obj.numericInstanceId, 32);
  const numericInstanceId = rawNumericId && SAFE_NUMERIC_RESOURCE_ID_PATTERN.test(rawNumericId)
    ? rawNumericId
    : undefined;
  const createOperationName = sanitizeResourceIdentityString(obj.createOperationName, 160);
  const createRequestId = sanitizeResourceIdentityString(obj.createRequestId, 128);
  const verifiedAt = sanitizeResourceIdentityString(obj.verifiedAt, 64);

  return {
    ...(providerKind ? { providerKind } : {}),
    externalInstanceRef,
    allocationId,
    ...(projectId ? { projectId } : {}),
    ...(zone ? { zone } : {}),
    ...(instanceName ? { instanceName } : {}),
    ...(bindingId ? { bindingId } : {}),
    ...(numericInstanceId ? { numericInstanceId } : {}),
    ...(createOperationName ? { createOperationName } : {}),
    ...(createRequestId ? { createRequestId } : {}),
    ...(verifiedAt ? { verifiedAt } : {}),
  };
}

function mergeDurableResourceIdentity(
  current: ComputeResourceIdentity | undefined,
  candidate: ComputeResourceIdentity | undefined,
  allocationId: string,
): ComputeResourceIdentity | undefined {
  if (!candidate || candidate.allocationId !== allocationId) return current;
  if (!current) return candidate;
  // Immutable first-trusted-identity invariant: NEVER allow a later event to silently overwrite
  // an already-established externalInstanceRef, numericInstanceId, or bindingId with a different value.
  if (current.externalInstanceRef !== candidate.externalInstanceRef) return current;
  if (current.numericInstanceId && candidate.numericInstanceId && current.numericInstanceId !== candidate.numericInstanceId) {
    return current;
  }
  if (current.bindingId && candidate.bindingId && current.bindingId !== candidate.bindingId) {
    return current;
  }
  return {
    ...(current.providerKind ?? candidate.providerKind ? { providerKind: current.providerKind ?? candidate.providerKind } : {}),
    externalInstanceRef: current.externalInstanceRef,
    allocationId: current.allocationId,
    ...(current.projectId ?? candidate.projectId ? { projectId: current.projectId ?? candidate.projectId } : {}),
    ...(current.zone ?? candidate.zone ? { zone: current.zone ?? candidate.zone } : {}),
    ...(current.instanceName ?? candidate.instanceName ? { instanceName: current.instanceName ?? candidate.instanceName } : {}),
    ...(current.bindingId ?? candidate.bindingId ? { bindingId: current.bindingId ?? candidate.bindingId } : {}),
    ...(current.numericInstanceId ?? candidate.numericInstanceId ? { numericInstanceId: current.numericInstanceId ?? candidate.numericInstanceId } : {}),
    ...(current.createOperationName ?? candidate.createOperationName ? { createOperationName: current.createOperationName ?? candidate.createOperationName } : {}),
    ...(current.createRequestId ?? candidate.createRequestId ? { createRequestId: current.createRequestId ?? candidate.createRequestId } : {}),
    ...(current.verifiedAt ?? candidate.verifiedAt ? { verifiedAt: current.verifiedAt ?? candidate.verifiedAt } : {}),
  };
}

function hasDurableIdentityConflict(
  existing: ComputeResourceIdentity | undefined,
  candidate: ComputeResourceIdentity | undefined,
): boolean {
  if (!existing || !candidate) return false;
  if (existing.externalInstanceRef !== candidate.externalInstanceRef) return true;
  if (existing.numericInstanceId && candidate.numericInstanceId && existing.numericInstanceId !== candidate.numericInstanceId) {
    return true;
  }
  if (existing.bindingId && candidate.bindingId && existing.bindingId !== candidate.bindingId) {
    return true;
  }
  return false;
}

function loadDurableResourceIdentity(
  rawDb: DatabaseSync,
  allocationId: string,
): ComputeResourceIdentity | undefined {
  const rows = rawDb
    .prepare(
      `SELECT metadata_json
       FROM compute_allocation_events
       WHERE allocation_id = ?
       ORDER BY created_at ASC, rowid ASC`,
    )
    .all(allocationId) as Array<{ metadata_json: string }>;

  let merged: ComputeResourceIdentity | undefined;
  for (const row of rows) {
    let meta: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(row.metadata_json || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) continue;
      meta = parsed as Record<string, unknown>;
    } catch {
      continue;
    }
    if (meta.expectedResourceIdentity !== undefined) {
      merged = mergeDurableResourceIdentity(
        merged,
        sanitizeNonSecretResourceIdentity(meta.expectedResourceIdentity),
        allocationId,
      );
    }
    if (meta.resourceIdentity !== undefined) {
      merged = mergeDurableResourceIdentity(
        merged,
        sanitizeNonSecretResourceIdentity(meta.resourceIdentity),
        allocationId,
      );
    }
  }
  return merged;
}

function appendEventInTx(
  rawDb: DatabaseSync,
  params: {
    readonly allocationId: string;
    readonly fromState: ComputeAllocationState | null;
    readonly toState: ComputeAllocationState;
    readonly reason?: string;
    readonly operationId?: string;
    readonly metadata?: Readonly<Record<string, unknown>>;
    readonly createdAt: string;
  },
): void {
  const id = makeId('cevt');
  const safeReason = sanitizeReason(params.reason);
  const metadataJson = JSON.stringify(params.metadata ?? {});
  rawDb
    .prepare(
      `INSERT INTO compute_allocation_events(
        id, allocation_id, from_state, to_state, reason, operation_id, metadata_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
    )
    .run(
      id,
      params.allocationId,
      params.fromState,
      params.toState,
      safeReason,
      params.operationId ?? null,
      metadataJson,
      params.createdAt,
    );
}

/**
 * Ephemeral compute allocation manager backed by `LatticeDb` (`WP-7`, Track F).
 *
 * Enforces fail-closed owner-page single-use UI approval gating (per-boot owner approval verifier +
 * single-use bound proposal matching exact `{ provider, spec, maxDurationMs, budgetCap, mountAllowlist }` —
 * explicitly NOT OS-level hardware click attestation), strict TTL and budget bounds,
 * zero ambient credential mounting (`ambient_credentials_mounted = 0`), atomic write-ahead
 * lifecycle auditing across `compute_allocations` + `compute_allocation_events` + conservative `outbox`,
 * SHA-256 artifact integrity verification, and conservative crash/teardown reconciliation.
 * Never deploys remote infrastructure (`remoteInfraDeployed: false`).
 */
export class ComputeAllocationManager {
  private readonly db: LatticeDb;
  private readonly outbox: TransactionalOutbox;
  private readonly enabled: boolean;
  private readonly now: () => Date;
  private readonly verifyOwnerApproval?: OwnerApprovalVerifier;
  private readonly maxArtifactBytes: number;
  private readonly maxTotalArtifactsBytes: number;
  private readonly leaseOwner: string;
  private readonly leaseMs: number;
  private readonly guardRoots: ComputeCredentialGuardRoots;
  private readonly requireOwnerApprovalProposal: boolean;
  private readonly approvalProposalTtlMs: number;
  private readonly enableTimers: boolean;
  private readonly budgetMeterIntervalMs: number;
  private readonly jobCancelTimeoutMs: number;
  private readonly providerLookupTimeoutMs: number;
  private readonly providers = new Map<string, RegisteredProviderEntry>();
  private readonly expiryTimers = new Map<string, ReturnType<typeof setTimeout>>();
  private readonly meterTimers = new Map<string, ReturnType<typeof setInterval>>();
  private readonly allocationRates = new Map<string, AllocationMeterState>();
  private readonly pendingApprovalProposals = new Map<string, PendingOwnerApprovalProposal>();
  private readonly inFlightProvisions = new Map<string, Promise<void>>();
  private readonly inFlightDestroys = new Map<string, Promise<ComputeAllocationRecord>>();
  private readonly inFlightLateCleanups = new Set<Promise<unknown>>();
  private readonly activeJobs = new Map<string, ActiveJobHandle>();
  private shuttingDown = false;
  private disposed = false;
  private markedSqliteOnly = false;

  constructor(db: LatticeDb, options: ComputeAllocationManagerOptions = {}) {
    this.db = db;
    this.outbox = options.outbox ?? new TransactionalOutbox(db);
    this.enabled = options.enabled ?? true;
    this.now = options.now ?? (() => new Date());
    this.verifyOwnerApproval = options.verifyOwnerApproval;
    this.maxArtifactBytes = options.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES;
    this.maxTotalArtifactsBytes = options.maxTotalArtifactsBytes ?? DEFAULT_MAX_TOTAL_ARTIFACTS_BYTES;
    this.leaseOwner = options.leaseOwner ?? DEFAULT_LEASE_OWNER;
    this.leaseMs = options.leaseMs ?? DEFAULT_LEASE_MS;
    this.guardRoots = {
      ...(options.vaultPath ? { vaultPath: options.vaultPath } : {}),
      ...(options.dataDir ? { dataDir: options.dataDir } : {}),
      ...(options.forbiddenMountRoots ? { forbiddenMountRoots: [...options.forbiddenMountRoots] } : {}),
    };
    this.requireOwnerApprovalProposal = options.requireOwnerApprovalProposal ?? true;
    this.approvalProposalTtlMs = options.approvalProposalTtlMs ?? DEFAULT_APPROVAL_PROPOSAL_TTL_MS;
    this.enableTimers = options.enableTimers ?? true;
    this.budgetMeterIntervalMs = options.budgetMeterIntervalMs ?? DEFAULT_BUDGET_METER_INTERVAL_MS;
    this.jobCancelTimeoutMs = Math.max(50, options.jobCancelTimeoutMs ?? DEFAULT_JOB_CANCEL_TIMEOUT_MS);
    this.providerLookupTimeoutMs = Math.max(50, options.providerLookupTimeoutMs ?? DEFAULT_PROVIDER_LOOKUP_TIMEOUT_MS);
  }

  /** Number of currently armed TTL expiry + live budget-metering timers. Must be `0` after Stop/expiry/dispose. */
  getActiveTimerCount(): number {
    return this.expiryTimers.size + this.meterTimers.size;
  }

  /** Number of independently armed TTL expiry timers. */
  getActiveExpiryTimerCount(): number {
    return this.expiryTimers.size;
  }

  /** Number of independently armed live budget-metering timers. */
  getActiveMeterTimerCount(): number {
    return this.meterTimers.size;
  }

  /** Clears every active TTL and budget-metering timer, aborts active job signals, and clears pending proposals. */
  dispose(): void {
    this.shuttingDown = true;
    this.disposed = true;
    for (const timer of this.expiryTimers.values()) clearTimeout(timer);
    this.expiryTimers.clear();
    for (const interval of this.meterTimers.values()) clearInterval(interval);
    this.meterTimers.clear();
    for (const handle of this.activeJobs.values()) {
      if (!handle.controller.signal.aborted) {
        handle.controller.abort(new Error('Compute allocation manager disposed'));
      }
    }
    this.activeJobs.clear();
    this.pendingApprovalProposals.clear();
  }

  /**
   * Truthful quit / disable shutdown:
   * 1. Immediately blocks new admissions (`shuttingDown = true`) and clears periodic timers.
   * 2. Cancels in-flight jobs via AbortSignal + bounded `provider.cancelJob()`.
   * 3. Executes bounded teardowns for all active/provisioning/cleaning allocations.
   * 4. Persists `'cleanup_uncertain'` for anything not confirmed within `timeoutMs`
   *    (relying on provider-side hard TTL metadata when the app exits; NEVER a global forced kill).
   */
  async shutdown(options: ComputeShutdownOptions = {}): Promise<ComputeShutdownReport> {
    const timeoutMs = Math.max(50, Math.min(options.timeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS, MAX_NODE_TIMEOUT_MS));
    const reason = sanitizeReason(options.reason) ?? 'Compute manager shutting down; bounded teardown triggered';
    this.shuttingDown = true;
    this.pendingApprovalProposals.clear();
    for (const timer of this.expiryTimers.values()) clearTimeout(timer);
    this.expiryTimers.clear();
    for (const interval of this.meterTimers.values()) clearInterval(interval);
    this.meterTimers.clear();

    const cancelledJobOperationIds: string[] = [];
    const activeJobEntries = [...this.activeJobs.entries()];
    const cancelBudgetMs = Math.min(this.jobCancelTimeoutMs, Math.max(50, Math.floor(timeoutMs / 2)));

    const cancelWork = Promise.allSettled(
      activeJobEntries.map(async ([allocationId, handle]) => {
        if (!handle.controller.signal.aborted) {
          handle.controller.abort(new Error(reason));
        }
        cancelledJobOperationIds.push(handle.operationId);
        const entry = this.providers.get(handle.driverId);
        if (entry && typeof entry.provider.cancelJob === 'function') {
          try {
            this.rehydrateProviderIdentity(allocationId, entry);
            await this.withTimeout(
              entry.provider.cancelJob(handle.externalInstanceRef, handle.operationId, reason),
              cancelBudgetMs,
              `Shutdown cancelJob timed out for ${handle.operationId}`,
            );
          } catch {
            // Bounded teardown below will handle destruction / cleanup_uncertain conservatively.
          }
        }
        this.activeJobs.delete(allocationId);
      }),
    );

    let candidateIds: string[] = [];
    try {
      const placeholders = ACTIVE_STATES.map(() => '?').join(', ');
      const rows = this.db.rawDb
        .prepare(`SELECT id FROM compute_allocations WHERE state IN (${placeholders}) ORDER BY created_at ASC`)
        .all(...ACTIVE_STATES) as Array<{ id: string }>;
      candidateIds = rows.map((r) => r.id);
    } catch {
      candidateIds = [];
    }

    const teardownWork = (async () => {
      await cancelWork;
      const destroyPromises = candidateIds.map((id) =>
        this.destroyAllocation(id, reason).catch(() => undefined),
      );
      const pendingAll = [
        ...destroyPromises,
        ...this.inFlightDestroys.values(),
        ...this.inFlightProvisions.values(),
        ...this.inFlightLateCleanups.values(),
      ];
      await Promise.allSettled(pendingAll);
    })();

    let timedOut = false;
    let deadlineTimer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        teardownWork,
        new Promise<void>((resolve) => {
          deadlineTimer = setTimeout(() => {
            timedOut = true;
            resolve();
          }, timeoutMs);
          if (typeof (deadlineTimer as { unref?: () => void }).unref === 'function') {
            (deadlineTimer as { unref: () => void }).unref();
          }
        }),
      ]);
    } finally {
      if (deadlineTimer !== undefined) clearTimeout(deadlineTimer);
    }

    const cleanedIds: string[] = [];
    const uncertainIds: string[] = [];
    const completedIso = this.now().toISOString();

    if (timedOut) {
      // Persist 'cleanup_uncertain' for any allocation still unconfirmed when the shutdown window closes.
      try {
        this.db.transaction((raw) => {
          const placeholders = ACTIVE_STATES.map(() => '?').join(', ');
          const remaining = raw
            .prepare(`SELECT ${SELECT_ALLOCATION_COLS} FROM compute_allocations WHERE state IN (${placeholders})`)
            .all(...ACTIVE_STATES) as unknown as ComputeAllocationRow[];
          for (const row of remaining) {
            raw
              .prepare(
                `UPDATE compute_allocations
                 SET state = 'cleanup_uncertain', updated_at = ?
                 WHERE id = ? AND state NOT IN ('cleaned', 'cleanup_uncertain')`,
              )
              .run(completedIso, row.id);
            appendEventInTx(raw, {
              allocationId: row.id,
              fromState: row.state,
              toState: 'cleanup_uncertain',
              reason: 'Shutdown timeout reached before teardown confirmed; relying on provider-side hard TTL or manual retry-cleanup',
              metadata: {
                shutdownTimeout: true,
                interruptedState: row.state,
                hasExternalInstanceRef: Boolean(row.external_instance_ref),
                ...this.buildMeterMetadata(row.id, completedIso),
              },
              createdAt: completedIso,
            });
          }
        });
      } catch {
        // DB may already be closed; callers observe timedOut = true.
      }
    }

    for (const id of candidateIds) {
      try {
        const row = selectAllocationRow(this.db.rawDb, id);
        if (row?.state === 'cleaned') {
          cleanedIds.push(id);
        } else if (row) {
          uncertainIds.push(id);
        }
      } catch {
        uncertainIds.push(id);
      }
    }

    this.disposed = true;
    for (const timer of this.expiryTimers.values()) clearTimeout(timer);
    this.expiryTimers.clear();
    for (const interval of this.meterTimers.values()) clearInterval(interval);
    this.meterTimers.clear();

    return {
      completedAt: completedIso,
      timedOut,
      cleanedIds,
      uncertainIds,
      cancelledJobOperationIds,
    };
  }

  /** Waits for any in-flight automatic, explicit, or late-provision teardowns to settle. */
  async flushPendingTeardowns(): Promise<void> {
    while (this.inFlightDestroys.size > 0 || this.inFlightLateCleanups.size > 0) {
      const pending: Promise<unknown>[] = [
        ...this.inFlightDestroys.values(),
        ...this.inFlightLateCleanups.values(),
      ];
      await Promise.allSettled(pending);
    }
  }

  private async withTimeout<T>(promise: Promise<T>, timeoutMs: number, timeoutMessage: string): Promise<T> {
    const safeMs = Math.max(10, Math.min(timeoutMs, MAX_NODE_TIMEOUT_MS));
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        promise,
        new Promise<never>((_, reject) => {
          timer = setTimeout(() => {
            reject(new Error(timeoutMessage));
          }, safeMs);
          if (typeof (timer as { unref?: () => void }).unref === 'function') {
            (timer as { unref: () => void }).unref();
          }
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  }

  private clearExpiryTimer(allocationId: string): void {
    const expiry = this.expiryTimers.get(allocationId);
    if (expiry !== undefined) {
      clearTimeout(expiry);
      this.expiryTimers.delete(allocationId);
    }
  }

  private clearMeterTimer(allocationId: string): void {
    const meter = this.meterTimers.get(allocationId);
    if (meter !== undefined) {
      clearInterval(meter);
      this.meterTimers.delete(allocationId);
    }
  }

  private clearLifecycleTimers(allocationId: string): void {
    this.clearExpiryTimer(allocationId);
    this.clearMeterTimer(allocationId);
  }

  /** Arms the TTL expiry timer independently from metering so metering/DB errors can NEVER disable TTL enforcement. */
  private armExpiryTimer(allocationId: string, expiresAtMs: number): void {
    this.clearExpiryTimer(allocationId);
    if (this.disposed || this.shuttingDown || !this.enableTimers || !Number.isFinite(expiresAtMs)) return;

    const scheduleExpiry = (): void => {
      if (this.disposed || this.shuttingDown) return;
      const remainingMs = Math.max(0, expiresAtMs - this.now().getTime());
      const delayMs = Math.min(remainingMs, MAX_NODE_TIMEOUT_MS);
      const timer = setTimeout(() => {
        this.expiryTimers.delete(allocationId);
        try {
          if (this.disposed || this.shuttingDown) return;
          if (this.now().getTime() < expiresAtMs) {
            scheduleExpiry();
            return;
          }
          this.triggerAutoTeardown(allocationId, 'Lease time limit reached; automatic teardown triggered');
        } catch {
          // Never allow an unexpected callback exception to escape unhandled.
        }
      }, delayMs);
      if (typeof (timer as { unref?: () => void }).unref === 'function') {
        (timer as { unref: () => void }).unref();
      }
      this.expiryTimers.set(allocationId, timer);
    };

    scheduleExpiry();
  }

  /** Arms the periodic budget-metering timer independently from the TTL expiry timer. */
  private armMeterTimer(allocationId: string): void {
    this.clearMeterTimer(allocationId);
    if (this.disposed || this.shuttingDown || !this.enableTimers || this.budgetMeterIntervalMs <= 0) return;

    const interval = setInterval(() => {
      if (this.disposed || this.shuttingDown) {
        this.clearMeterTimer(allocationId);
        return;
      }
      void this.checkLiveLimits(allocationId).catch(() => {
        // Isolated from expiryTimers: never clear expiryTimers on a metering error!
      });
    }, this.budgetMeterIntervalMs);
    if (typeof (interval as { unref?: () => void }).unref === 'function') {
      (interval as { unref: () => void }).unref();
    }
    this.meterTimers.set(allocationId, interval);
  }

  private armLifecycleTimers(allocationId: string, expiresAtMs: number): void {
    this.armExpiryTimer(allocationId, expiresAtMs);
    this.armMeterTimer(allocationId);
  }

  private triggerAutoTeardown(allocationId: string, reason: string): void {
    this.clearLifecycleTimers(allocationId);
    if (this.disposed) return;
    void this.destroyAllocation(allocationId, reason).catch(() => {
      this.clearLifecycleTimers(allocationId);
    });
  }

  private async checkLiveLimits(allocationId: string): Promise<void> {
    if (this.disposed || this.shuttingDown || this.inFlightDestroys.has(allocationId)) return;
    try {
      const snapshot = await this.meterAllocation(allocationId);
      if (snapshot.state === 'cleaned' || snapshot.state === 'cleaning' || snapshot.state === 'cleanup_uncertain') {
        this.clearLifecycleTimers(allocationId);
        return;
      }
      if (snapshot.timeLimitExceeded) {
        this.triggerAutoTeardown(allocationId, 'Lease time limit reached; automatic teardown triggered');
        return;
      }
      if (snapshot.budgetExceeded) {
        this.triggerAutoTeardown(
          allocationId,
          `Budget cap reached mid-run ($${snapshot.accruedUsd.toFixed(4)} >= $${snapshot.budgetCapUsd.toFixed(4)}); automatic teardown triggered`,
        );
      }
    } catch (error) {
      // CRITICAL BC-4 INVARIANT: NEVER clear expiryTimers when metering or DB encounters an error!
      const rate = this.allocationRates.get(allocationId);
      if (rate) {
        rate.meterUncertain = true;
      }
      const msg = error instanceof Error ? error.message : String(error);
      if (/database is not open|closed/i.test(msg)) {
        // Only stop periodic metering when the DB handle itself was closed; keep expiryTimer isolated until dispose().
        this.clearMeterTimer(allocationId);
      }
    }
  }

  private pruneExpiredApprovalProposals(nowMs: number): void {
    for (const [hash, entry] of this.pendingApprovalProposals.entries()) {
      if (nowMs >= entry.expiresAtMs) {
        this.pendingApprovalProposals.delete(hash);
      }
    }
  }

  private computeProposalBindingHash(params: {
    readonly provider: string;
    readonly projectId?: string;
    readonly requestedBySessionId?: string;
    readonly spec?: Readonly<Record<string, unknown>>;
    readonly env?: Readonly<Record<string, string>>;
    readonly maxDurationMs: number;
    readonly budgetCap: number;
    readonly mountAllowlist: readonly string[];
    readonly resolvedTier?: string;
    readonly estimatedUsdPerHour: number;
    readonly includesNonCpuEstimate?: boolean;
  }): string {
    const canonicalPayload = canonicalizeValue({
      provider: params.provider,
      spec: {
        projectId: params.projectId?.trim() || null,
        requestedBySessionId: params.requestedBySessionId?.trim() || null,
        spec: params.spec ?? null,
        env: params.env ?? null,
      },
      resolvedTier: params.resolvedTier?.trim() || null,
      estimatedUsdPerHour: Number(params.estimatedUsdPerHour.toFixed(6)),
      includesNonCpuEstimate: params.includesNonCpuEstimate === true,
      maxDurationMs: params.maxDurationMs,
      budgetCap: Number(params.budgetCap.toFixed(6)),
      mountAllowlist: params.mountAllowlist,
    });
    return createHash('sha256').update(JSON.stringify(canonicalPayload), 'utf8').digest('hex');
  }

  private issueOwnerApprovalProposal(params: {
    readonly provider: string;
    readonly projectId?: string;
    readonly requestedBySessionId?: string;
    readonly spec?: Readonly<Record<string, unknown>>;
    readonly env?: Readonly<Record<string, string>>;
    readonly maxDurationMs: number;
    readonly budgetCap: number;
    readonly mountAllowlist: readonly string[];
    readonly resolvedTier?: string;
    readonly estimatedUsdPerHour: number;
    readonly includesNonCpuEstimate?: boolean;
  }): { readonly token: string; readonly expiresAt: string } {
    const nowMs = this.now().getTime();
    this.pruneExpiredApprovalProposals(nowMs);
    const token = `prop_${randomBytes(24).toString('base64url')}`;
    const tokenHashHex = createHash('sha256').update(token, 'utf8').digest('hex');
    const bindingHashHex = this.computeProposalBindingHash(params);
    const expiresAtMs = nowMs + Math.max(5_000, this.approvalProposalTtlMs);
    this.pendingApprovalProposals.set(tokenHashHex, {
      tokenHashHex,
      bindingHashHex,
      expiresAtMs,
    });
    return { token, expiresAt: new Date(expiresAtMs).toISOString() };
  }

  private verifyAndConsumeOwnerApprovalProposal(
    rawToken: string | undefined,
    expected: {
      readonly provider: string;
      readonly projectId?: string;
      readonly requestedBySessionId?: string;
      readonly spec?: Readonly<Record<string, unknown>>;
      readonly env?: Readonly<Record<string, string>>;
      readonly maxDurationMs: number;
      readonly budgetCap: number;
      readonly mountAllowlist: readonly string[];
      readonly resolvedTier?: string;
      readonly estimatedUsdPerHour: number;
      readonly includesNonCpuEstimate?: boolean;
    },
  ): void {
    const token = typeof rawToken === 'string' ? rawToken.trim() : '';
    if (!token) {
      throw new ComputeAllocationError(
        'OWNER_APPROVAL_REQUIRED',
        'Single-use owner-page approval proposal token is required before provisioning ephemeral compute',
      );
    }
    const nowMs = this.now().getTime();
    this.pruneExpiredApprovalProposals(nowMs);
    const candidateHashHex = createHash('sha256').update(token, 'utf8').digest('hex');
    const stored = this.pendingApprovalProposals.get(candidateHashHex);
    if (!stored || !digestsEqual(stored.tokenHashHex, candidateHashHex) || nowMs >= stored.expiresAtMs) {
      throw new ComputeAllocationError(
        'OWNER_APPROVAL_DENIED',
        'Owner-page approval proposal token is missing, expired, or already used',
      );
    }
    const expectedBindingHashHex = this.computeProposalBindingHash(expected);
    if (!digestsEqual(stored.bindingHashHex, expectedBindingHashHex)) {
      throw new ComputeAllocationError(
        'OWNER_APPROVAL_DENIED',
        'Owner-page approval proposal does not match the previewed provider, spec, maxDurationMs, budgetCap, or mountAllowlist',
      );
    }
    // Single-use proposal token: consume atomically before provisioning so it cannot be replayed.
    this.pendingApprovalProposals.delete(candidateHashHex);
  }

  /**
   * Shows budget, estimated spend, time limit, and validated mount allowlist BEFORE anything is provisioned.
   * Performs zero database writes and zero provider provisioning calls.
   * Mints a single-use bound owner-page approval proposal token (owner-page single-use UI approval gating,
   * not OS-level hardware click attestation) by default when the preview is available.
   */
  async previewLease(
    spec: Omit<ComputeLeaseRequest, 'ownerApprovalId'>,
    options?: { readonly issueApprovalProposal?: boolean },
  ): Promise<ComputeLeasePreview> {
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

    const entry = this.getProviderEntry(spec.driverId);
    const capabilities = await entry.provider.discoverCapabilities();
    entry.capabilities = capabilities;

    if (!Number.isInteger(spec.ttlSeconds) || spec.ttlSeconds < 1 || spec.ttlSeconds > capabilities.maxTtlSeconds) {
      throw new ComputeAllocationError(
        'TTL_EXCEEDED',
        `Requested ttlSeconds (${String(spec.ttlSeconds)}) must be an integer within 1..${capabilities.maxTtlSeconds}`,
      );
    }
    const maxDurationMs = spec.ttlSeconds * 1000;
    if (spec.maxDurationMs !== undefined && spec.maxDurationMs !== maxDurationMs) {
      throw new ComputeAllocationError(
        'INVALID_INPUT',
        `maxDurationMs (${String(spec.maxDurationMs)}) must match ttlSeconds * 1000 (${maxDurationMs})`,
      );
    }
    if (typeof spec.budgetCapUsd !== 'number' || !Number.isFinite(spec.budgetCapUsd) || spec.budgetCapUsd <= 0) {
      throw new ComputeAllocationError(
        'BUDGET_EXCEEDED',
        `budgetCapUsd must be a positive finite USD amount, got ${String(spec.budgetCapUsd)}`,
      );
    }

    const normalizedSpec = spec.spec !== undefined
      ? (canonicalizeValue(spec.spec) as Readonly<Record<string, unknown>>)
      : undefined;

    const estimate = await entry.provider.estimateCostAndAvailability({
      driverId: capabilities.driverId,
      ttlSeconds: spec.ttlSeconds,
      budgetCapUsd: spec.budgetCapUsd,
      ...(normalizedSpec !== undefined ? { spec: normalizedSpec } : {}),
    });

    const budgetFits = Number.isFinite(estimate.estimatedTotalUsd)
      && estimate.estimatedTotalUsd >= 0
      && spec.budgetCapUsd >= estimate.estimatedTotalUsd;
    const available = estimate.available && budgetFits;
    const reason = !estimate.available
      ? (sanitizeReason(estimate.reason) ?? `Compute provider ${capabilities.driverId} is unavailable`)
      : (!budgetFits
        ? `Estimated total cost $${estimate.estimatedTotalUsd.toFixed(4)} exceeds budgetCapUsd $${spec.budgetCapUsd.toFixed(4)}`
        : undefined);

    const mountAllowlist = mergeMountAllowlist(spec.mountAllowlist, spec.mounts);
    const canonicalMountAllowlist = canonicalizeMountAllowlistForBinding(spec.mountAllowlist, spec.mounts);
    const shouldIssueProposal = options?.issueApprovalProposal ?? true;
    const issued = shouldIssueProposal && available
      ? this.issueOwnerApprovalProposal({
          provider: capabilities.driverId,
          projectId: spec.projectId,
          requestedBySessionId: spec.requestedBySessionId,
          spec: normalizedSpec,
          env: spec.env,
          maxDurationMs,
          budgetCap: spec.budgetCapUsd,
          mountAllowlist: canonicalMountAllowlist,
          resolvedTier: estimate.resolvedTier,
          estimatedUsdPerHour: estimate.estimatedUsdPerHour,
          includesNonCpuEstimate: estimate.includesNonCpuEstimate,
        })
      : undefined;

    const executionReady = estimate.executionReady ?? capabilities.executionReady;
    const executionReadyReason = estimate.executionReadyReason ?? capabilities.executionReadyReason;
    const budgetCapAcknowledged = estimate.budgetCapAcknowledged ?? capabilities.budgetCapAcknowledged;
    const maxValidationBudgetUsd = estimate.maxValidationBudgetUsd ?? capabilities.maxValidationBudgetUsd;

    return {
      driverId: capabilities.driverId,
      displayName: capabilities.displayName,
      isStandIn: capabilities.isStandIn,
      ...(capabilities.providerKind ? { providerKind: capabilities.providerKind } : {}),
      ...(capabilities.billingBasis ? { billingBasis: capabilities.billingBasis } : {}),
      ...(capabilities.supportsProviderSideHardTtl !== undefined ? { supportsProviderSideHardTtl: capabilities.supportsProviderSideHardTtl } : {}),
      ...(capabilities.supportsHardBillingCap !== undefined ? { supportsHardBillingCap: capabilities.supportsHardBillingCap } : {}),
      ...(spec.projectId?.trim() ? { projectId: spec.projectId.trim() } : {}),
      ttlSeconds: spec.ttlSeconds,
      maxDurationMs,
      budgetCapUsd: spec.budgetCapUsd,
      estimatedUsdPerHour: estimate.estimatedUsdPerHour,
      estimatedTotalUsd: estimate.estimatedTotalUsd,
      ...(estimate.resolvedTier ? { resolvedTier: estimate.resolvedTier } : {}),
      ...(estimate.includesNonCpuEstimate !== undefined ? { includesNonCpuEstimate: estimate.includesNonCpuEstimate } : {}),
      ...(estimate.costUncertaintyNote ? { costUncertaintyNote: estimate.costUncertaintyNote } : {}),
      available,
      ...(reason ? { reason } : {}),
      ...(executionReady !== undefined ? { executionReady } : {}),
      ...(executionReadyReason ? { executionReadyReason } : {}),
      ...(capabilities.defaultImage ? { defaultImage: capabilities.defaultImage } : {}),
      ...(capabilities.allowedImages && capabilities.allowedImages.length > 0 ? { allowedImages: [...capabilities.allowedImages] } : {}),
      ...(capabilities.defaultMachineType ? { defaultMachineType: capabilities.defaultMachineType } : {}),
      ...(capabilities.allowedMachineTypes && capabilities.allowedMachineTypes.length > 0 ? { allowedMachineTypes: [...capabilities.allowedMachineTypes] } : {}),
      ...(budgetCapAcknowledged !== undefined ? { budgetCapAcknowledged } : {}),
      ...(maxValidationBudgetUsd !== undefined ? { maxValidationBudgetUsd } : {}),
      ambientCredentialsMounted: 0,
      mountAllowlist,
      ...(normalizedSpec !== undefined ? { spec: normalizedSpec } : {}),
      approvalGatingModel: OWNER_PAGE_APPROVAL_GATING_MODEL,
      ownerPageApprovalRequired: true,
      ...(issued ? { approvalProposalToken: issued.token, approvalProposalExpiresAt: issued.expiresAt } : {}),
    };
  }

  async registerProvider(provider: ComputeAllocationProvider): Promise<ComputeProviderCapabilities> {
    const capabilities = await provider.discoverCapabilities();
    const driverId = capabilities.driverId.trim();
    if (!driverId) {
      throw new ComputeAllocationError('INVALID_INPUT', 'Compute provider capabilities must declare a non-empty driverId');
    }
    if (isCursorReference(driverId)) {
      throw new ComputeAllocationError('CURSOR_RETIRED', `Refusing retired cursor compute provider driverId: ${driverId}`);
    }
    if (isBannedComputeProvider(driverId) || capabilities.supportsHeadlessColabAuth) {
      throw new ComputeAllocationError(
        'PROVIDER_BANNED',
        `Compute provider '${driverId}' is permanently blocked (Google Colab headless automation is disallowed)`,
      );
    }
    if (!Number.isInteger(capabilities.maxTtlSeconds) || capabilities.maxTtlSeconds < 1) {
      throw new ComputeAllocationError('INVALID_INPUT', `Compute provider ${driverId} must declare integer maxTtlSeconds >= 1`);
    }
    this.providers.set(driverId, { provider, capabilities });
    return capabilities;
  }

  async listProviderCapabilities(): Promise<ComputeProviderCapabilities[]> {
    const results: ComputeProviderCapabilities[] = [];
    for (const entry of this.providers.values()) {
      const caps = await entry.provider.discoverCapabilities();
      entry.capabilities = caps;
      results.push(caps);
    }
    return results.sort((a, b) => a.driverId.localeCompare(b.driverId));
  }

  listCachedProviderCapabilities(): ComputeProviderCapabilities[] {
    return [...this.providers.values()]
      .map((entry) => entry.capabilities)
      .sort((a, b) => a.driverId.localeCompare(b.driverId));
  }

  getProviderCapabilities(driverId: string): ComputeProviderCapabilities | undefined {
    return this.providers.get(driverId.trim())?.capabilities;
  }

  private getProviderEntry(driverId: string): RegisteredProviderEntry {
    const trimmed = driverId.trim();
    if (!trimmed) {
      throw new ComputeAllocationError('INVALID_INPUT', 'driverId must be non-empty');
    }
    if (isCursorReference(trimmed)) {
      throw new ComputeAllocationError('CURSOR_RETIRED', `Refusing retired cursor compute driverId: ${trimmed}`);
    }
    if (isBannedComputeProvider(trimmed)) {
      throw new ComputeAllocationError(
        'PROVIDER_BANNED',
        `Compute provider '${trimmed}' is permanently blocked (Google Colab headless automation is disallowed)`,
      );
    }
    const entry = this.providers.get(trimmed);
    if (!entry) {
      throw new ComputeAllocationError('PROVIDER_NOT_FOUND', `Compute provider driver is not registered: ${trimmed}`);
    }
    return entry;
  }

  async provisionAllocation(
    req: ComputeLeaseRequest,
    options?: {
      readonly allocationId?: string;
      readonly operationId?: string;
      readonly approvalProposalToken?: string;
      readonly requireOwnerApprovalProposal?: boolean;
    },
  ): Promise<ComputeAllocationRecord> {
    if (this.disposed || this.shuttingDown) {
      throw new ComputeAllocationError(
        'PROVIDER_UNAVAILABLE',
        'Compute allocation manager is shutting down; refusing new allocation',
      );
    }

    // Hard fail-closed guard 1: zero ambient credentials, vault paths, ~/.ssh, ~/.claude, ~/.codex,
    // secret-store/credential mounts, symlink escapes, or secret env forwarding.
    assertZeroCredentialMountOrEnv(
      {
        mountAmbientVault: req.mountAmbientVault,
        mountAmbientSsh: req.mountAmbientSsh,
        mountSecretStore: req.mountSecretStore,
        mountAllowlist: req.mountAllowlist,
        mounts: req.mounts,
        env: req.env,
      },
      this.guardRoots,
    );

    // Hard fail-closed guard 2: registered non-cursor provider.
    const entry = this.getProviderEntry(req.driverId);
    const capabilities = await entry.provider.discoverCapabilities();
    entry.capabilities = capabilities;

    // Hard fail-closed guard 3: non-empty verified ownerApprovalId.
    const approvalId = typeof req.ownerApprovalId === 'string' ? req.ownerApprovalId.trim() : '';
    if (!approvalId) {
      throw new ComputeAllocationError('OWNER_APPROVAL_REQUIRED', 'ownerApprovalId must be a non-empty verified identifier');
    }

    // Hard fail-closed guard 4: strict TTL bounds (1..provider.maxTtlSeconds).
    if (!Number.isInteger(req.ttlSeconds) || req.ttlSeconds < 1 || req.ttlSeconds > capabilities.maxTtlSeconds) {
      throw new ComputeAllocationError(
        'TTL_EXCEEDED',
        `The requested time (${String(req.ttlSeconds)} seconds) must be a whole number from 1 to ${capabilities.maxTtlSeconds}.`,
      );
    }
    const maxDurationMs = req.ttlSeconds * 1000;
    if (req.maxDurationMs !== undefined && req.maxDurationMs !== maxDurationMs) {
      throw new ComputeAllocationError(
        'INVALID_INPUT',
        `maxDurationMs (${String(req.maxDurationMs)}) must match ttlSeconds * 1000 (${maxDurationMs})`,
      );
    }

    // Hard fail-closed guard 5: positive finite budgetCapUsd >= estimatedTotalUsd.
    if (typeof req.budgetCapUsd !== 'number' || !Number.isFinite(req.budgetCapUsd) || req.budgetCapUsd <= 0) {
      throw new ComputeAllocationError(
        'BUDGET_EXCEEDED',
        `Enter a finite spending limit above zero in US dollars. The current value is ${String(req.budgetCapUsd)}.`,
      );
    }

    const normalizedSpec = req.spec !== undefined
      ? (canonicalizeValue(req.spec) as Readonly<Record<string, unknown>>)
      : undefined;

    const estimate = await entry.provider.estimateCostAndAvailability({
      driverId: capabilities.driverId,
      ttlSeconds: req.ttlSeconds,
      budgetCapUsd: req.budgetCapUsd,
      ...(normalizedSpec !== undefined ? { spec: normalizedSpec } : {}),
    });
    if (!estimate.available) {
      throw new ComputeAllocationError(
        'PROVIDER_UNAVAILABLE',
        sanitizeReason(estimate.reason) ?? `Compute provider ${capabilities.driverId} is unavailable`,
      );
    }
    if (!Number.isFinite(estimate.estimatedTotalUsd) || estimate.estimatedTotalUsd < 0 || req.budgetCapUsd < estimate.estimatedTotalUsd) {
      throw new ComputeAllocationError(
        'BUDGET_EXCEEDED',
        `The estimated cost of $${estimate.estimatedTotalUsd.toFixed(4)} exceeds your spending limit of $${req.budgetCapUsd.toFixed(4)}.`,
      );
    }

    // Verify per-boot owner approval token via injectable verifier; fail closed if unconfigured, returns non-true, or throws.
    if (!this.verifyOwnerApproval) {
      throw new ComputeAllocationError(
        'OWNER_APPROVAL_DENIED',
        'The app isn’t set up to verify the owner’s approval, so it won’t start a server.',
      );
    }
    let approved = false;
    try {
      approved = (await this.verifyOwnerApproval(approvalId, req)) === true;
    } catch {
      approved = false;
    }
    if (!approved) {
      throw new ComputeAllocationError('OWNER_APPROVAL_DENIED', 'The owner’s approval check failed. No server was started.');
    }

    if (this.disposed || this.shuttingDown) {
      throw new ComputeAllocationError(
        'PROVIDER_UNAVAILABLE',
        'The app began shutting down before it could start the server.',
      );
    }

    // Hard fail-closed guard 6 (ON by default): single-use owner-page approval proposal bound to exact
    // { provider, spec, maxDurationMs, budgetCap, mountAllowlist }.
    const mountAllowlist = mergeMountAllowlist(req.mountAllowlist, req.mounts);
    const canonicalMountAllowlist = canonicalizeMountAllowlistForBinding(req.mountAllowlist, req.mounts);
    const rawProposalToken = options?.approvalProposalToken ?? req.approvalProposalToken;
    const mustVerifyProposal = this.requireOwnerApprovalProposal
      || options?.requireOwnerApprovalProposal === true
      || rawProposalToken !== undefined;
    if (mustVerifyProposal) {
      this.verifyAndConsumeOwnerApprovalProposal(rawProposalToken, {
        provider: capabilities.driverId,
        projectId: req.projectId,
        requestedBySessionId: req.requestedBySessionId,
        spec: normalizedSpec,
        env: req.env,
        maxDurationMs,
        budgetCap: req.budgetCapUsd,
        mountAllowlist: canonicalMountAllowlist,
        resolvedTier: estimate.resolvedTier,
        estimatedUsdPerHour: estimate.estimatedUsdPerHour,
        includesNonCpuEstimate: estimate.includesNonCpuEstimate,
      });
    }

    const allocationId = options?.allocationId?.trim() || makeId('alloc');
    const provisionOpId = options?.operationId?.trim() || makeId('op_cprov');
    if (!OperationIdSchema.safeParse(provisionOpId).success) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid provision operationId: ${provisionOpId}`);
    }

    const startMs = this.now().getTime();
    const startIso = new Date(startMs).toISOString();
    const expiresAtMs = startMs + req.ttlSeconds * 1000;
    const expiresAtIso = new Date(expiresAtMs).toISOString();
    const orderingScope = `compute:${allocationId}`;
    const billingBasis = this.resolveBillingBasis(capabilities.driverId);

    // BC-4 / C2R-2: Start durable conservative metering from provisioning (created_at), NOT ready,
    // bound to the actual provisioned tier and rate (never resetting to a cheaper default tier on restart).
    this.allocationRates.set(allocationId, {
      estimatedUsdPerHour: estimate.estimatedUsdPerHour,
      ...(estimate.resolvedTier ? { resolvedTier: estimate.resolvedTier } : {}),
      ...(estimate.includesNonCpuEstimate !== undefined ? { includesNonCpuEstimate: estimate.includesNonCpuEstimate } : {}),
      ...(normalizedSpec !== undefined ? { normalizedSpec } : {}),
      startedAtMs: startMs,
      highWaterUsd: 0,
      persistedHighWaterUsd: 0,
      lastMeteredAt: startIso,
      meterUncertain: false,
      persistedMeterUncertain: false,
      billingBasis,
    });

    const sanitizedReq: ComputeLeaseRequest = {
      ...(req.projectId !== undefined ? { projectId: req.projectId } : {}),
      ...(req.requestedBySessionId !== undefined ? { requestedBySessionId: req.requestedBySessionId } : {}),
      driverId: capabilities.driverId,
      ownerApprovalId: approvalId,
      ttlSeconds: req.ttlSeconds,
      maxDurationMs,
      budgetCapUsd: req.budgetCapUsd,
      ...(mountAllowlist.length > 0 ? { mountAllowlist } : {}),
      ...(normalizedSpec !== undefined ? { spec: normalizedSpec } : {}),
      ...(req.env !== undefined ? { env: req.env } : {}),
      mountAmbientVault: false,
      mountAmbientSsh: false,
      mountSecretStore: false,
    };

    const expectedResourceIdentity = typeof entry.provider.prepareProvisionIdentity === 'function'
      ? sanitizeNonSecretResourceIdentity(entry.provider.prepareProvisionIdentity(allocationId, sanitizedReq))
      : undefined;

    // Atomic write-ahead persistence across compute_allocations + compute_allocation_events + conservative outbox.
    this.db.transaction((raw) => {
      if (!this.markedSqliteOnly) {
        this.db.markSqliteOnlyFeature('compute_allocations');
      }
      raw
        .prepare(
          `INSERT INTO compute_allocations(
            id, project_id, requested_by_session_id, driver_id, owner_approval_id,
            ttl_seconds, budget_cap_usd, state, external_instance_ref, ambient_credentials_mounted,
            created_at, expires_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, 'provisioning', NULL, 0, ?, ?, ?)`,
        )
        .run(
          allocationId,
          req.projectId?.trim() || null,
          req.requestedBySessionId?.trim() || null,
          capabilities.driverId,
          approvalId,
          req.ttlSeconds,
          req.budgetCapUsd,
          startIso,
          expiresAtIso,
          startIso,
        );

      appendEventInTx(raw, {
        allocationId,
        fromState: null,
        toState: 'requested',
        reason: 'Ephemeral compute lease requested',
        metadata: {
          driverId: capabilities.driverId,
          ttlSeconds: req.ttlSeconds,
          budgetCapUsd: req.budgetCapUsd,
          estimatedUsdPerHour: estimate.estimatedUsdPerHour,
          estimatedTotalUsd: estimate.estimatedTotalUsd,
          ...(estimate.resolvedTier ? { resolvedTier: estimate.resolvedTier } : {}),
          ...(estimate.includesNonCpuEstimate !== undefined ? { includesNonCpuEstimate: estimate.includesNonCpuEstimate } : {}),
          ...(normalizedSpec !== undefined ? { spec: normalizedSpec } : {}),
          billingBasis,
          ambientCredentialsMounted: 0,
        },
        createdAt: startIso,
      });

      appendEventInTx(raw, {
        allocationId,
        fromState: 'requested',
        toState: 'awaiting_owner_auth',
        reason: 'Owner-page single-use approval verified before provisioning',
        metadata: {
          ownerApprovalVerified: true,
          approvalGatingModel: OWNER_PAGE_APPROVAL_GATING_MODEL,
          ...(mustVerifyProposal ? { ownerPageProposalVerified: true } : {}),
        },
        createdAt: startIso,
      });

      appendEventInTx(raw, {
        allocationId,
        fromState: 'awaiting_owner_auth',
        toState: 'provisioning',
        reason: 'Write-ahead provisioning initiated',
        operationId: provisionOpId,
        metadata: {
          driverId: capabilities.driverId,
          highWaterUsd: 0,
          startedAtMs: startMs,
          lastMeteredAt: startIso,
          meterUncertain: false,
          billingBasis,
          estimatedUsdPerHour: estimate.estimatedUsdPerHour,
          ...(estimate.resolvedTier ? { resolvedTier: estimate.resolvedTier } : {}),
          ...(estimate.includesNonCpuEstimate !== undefined ? { includesNonCpuEstimate: estimate.includesNonCpuEstimate } : {}),
          ...(normalizedSpec !== undefined ? { spec: normalizedSpec } : {}),
          ...(expectedResourceIdentity ? { expectedResourceIdentity } : {}),
        },
        createdAt: startIso,
      });

      this.outbox.enqueueInTx(raw, {
        operationId: provisionOpId,
        orderingScope,
        fencingEpoch: COMPUTE_FENCING_EPOCH,
        kind: 'compute_action',
        requiresConservativeReconciliation: true,
        payloadJson: JSON.stringify({
          action: 'provision',
          allocationId,
          driverId: capabilities.driverId,
          ttlSeconds: req.ttlSeconds,
          budgetCapUsd: req.budgetCapUsd,
        }),
        nowMs: startMs,
      });
    });
    this.markedSqliteOnly = true;

    this.outbox.claimNext({
      leaseOwner: this.leaseOwner,
      leaseMs: this.leaseMs,
      orderingScope,
      nowMs: startMs,
    });

    // Arm independent TTL expiry timer right when entering provisioning so expiry mid-provision flips state.
    this.armExpiryTimer(allocationId, expiresAtMs);

    let resolveProvisionSettled!: () => void;
    const provisionSettled = new Promise<void>((resolve) => {
      resolveProvisionSettled = resolve;
    });
    this.inFlightProvisions.set(allocationId, provisionSettled);

    let createdExternalRef: string | undefined;
    let createdResourceIdentity: ComputeResourceIdentity | undefined;

    const cleanupOrphanedExternalRef = async (externalRef: string, cleanupReason: string): Promise<void> => {
      const cleanupTask = (async () => {
        // Ensure any concurrent destroy that started before externalRef was known settles first.
        const priorDestroy = this.inFlightDestroys.get(allocationId);
        if (priorDestroy) {
          await priorDestroy.catch(() => undefined);
        }
        try {
          const rowAfter = selectAllocationRow(this.db.rawDb, allocationId);
          if (rowAfter && rowAfter.state !== 'cleaned') {
            await this.destroyAllocation(allocationId, cleanupReason, { knownExternalRef: externalRef });
            return;
          }
        } catch {
          // DB closed or unavailable (e.g. dispose/settlement fault): still destroy externalRef directly on provider!
        }
        try {
          if (createdResourceIdentity && typeof entry.provider.rehydrateResourceIdentity === 'function') {
            entry.provider.rehydrateResourceIdentity(createdResourceIdentity);
          }
          await this.withTimeout(
            entry.provider.destroy(externalRef),
            this.providerLookupTimeoutMs,
            `Direct orphan destroy timed out for ${externalRef}`,
          );
        } catch {
          // Best-effort direct destroy when DB is unreachable.
        }
      })();
      this.inFlightLateCleanups.add(cleanupTask);
      try {
        await cleanupTask;
      } finally {
        this.inFlightLateCleanups.delete(cleanupTask);
      }
    };

    try {
      const provisioned = await entry.provider.provision(allocationId, sanitizedReq);
      const externalRef = provisioned.externalInstanceRef?.trim();
      if (!externalRef) {
        throw new Error('Provider returned empty externalInstanceRef');
      }
      createdExternalRef = externalRef;
      createdResourceIdentity = sanitizeNonSecretResourceIdentity(provisioned.resourceIdentity);
      const readyMs = this.now().getTime();
      const readyIso = new Date(readyMs).toISOString();

      let transitionedToReady = false;
      let readyRecord: ComputeAllocationRecord | undefined;
      let supersededState: ComputeAllocationState | undefined;

      this.db.transaction((raw) => {
        // BC-3 Step 1: IMMEDIATELY and UNCONDITIONALLY persist external_instance_ref BEFORE checking state!
        raw
          .prepare(
            `UPDATE compute_allocations
             SET external_instance_ref = COALESCE(external_instance_ref, ?), updated_at = ?
             WHERE id = ?`,
          )
          .run(externalRef, readyIso, allocationId);

        const currentRow = selectAllocationRow(raw, allocationId);
        supersededState = currentRow?.state;

        // BC-3 Step 2: Conditionally transition provisioning -> ready ONLY when still provisioning and not shutting down/disposed.
        if (!this.disposed && !this.shuttingDown && currentRow?.state === 'provisioning') {
          const updateRes = raw
            .prepare(
              `UPDATE compute_allocations
               SET state = 'ready', external_instance_ref = ?, updated_at = ?
               WHERE id = ? AND state = 'provisioning'`,
            )
            .run(externalRef, readyIso, allocationId);

          if (Number(updateRes.changes) === 1) {
            transitionedToReady = true;
            appendEventInTx(raw, {
              allocationId,
              fromState: 'provisioning',
              toState: 'ready',
              reason: 'Provider instance provisioned and ready',
              operationId: provisionOpId,
              metadata: {
                hasExternalInstanceRef: true,
                ...(createdResourceIdentity ? { resourceIdentity: createdResourceIdentity } : {}),
                ...this.buildMeterMetadata(allocationId, readyIso),
              },
              createdAt: readyIso,
            });

            this.outbox.markCompleted(provisionOpId, {
              expectedFencingEpoch: COMPUTE_FENCING_EPOCH,
              leaseOwner: this.leaseOwner,
              nowMs: readyMs,
            });

            readyRecord = rowToAllocationRecord(selectAllocationRow(raw, allocationId)!);
          }
        }

        // C4R-2: Even when superseded before 'ready', durably persist verified resourceIdentity in this exact same transaction!
        if (!transitionedToReady && createdResourceIdentity && currentRow) {
          appendEventInTx(raw, {
            allocationId,
            fromState: currentRow.state,
            toState: currentRow.state,
            reason: 'Persisted verified provider resource identity before teardown',
            operationId: provisionOpId,
            metadata: {
              hasExternalInstanceRef: true,
              resourceIdentity: createdResourceIdentity,
              ...this.buildMeterMetadata(allocationId, readyIso),
            },
            createdAt: readyIso,
          });
        }
      });

      // Provisioning call itself has finished; clear from inFlightProvisions before any late teardown runs.
      this.inFlightProvisions.delete(allocationId);

      if (!transitionedToReady || !readyRecord) {
        this.clearLifecycleTimers(allocationId);
        // DO NOT emit 'ready', DO NOT mark outbox completed; mark outbox uncertain and immediately tear down externalRef.
        try {
          this.outbox.markUncertain(
            provisionOpId,
            `Provisioning superseded while allocation was '${supersededState ?? 'disposed'}'; destroying external instance`,
            {
              expectedFencingEpoch: COMPUTE_FENCING_EPOCH,
              leaseOwner: this.leaseOwner,
              nowMs: readyMs,
            },
          );
        } catch {
          // Best-effort outbox update if DB is still open.
        }
        await cleanupOrphanedExternalRef(
          externalRef,
          `Late provision superseded (${supersededState ?? 'shutdown'}); destroying newly persisted external instance`,
        );
        if (readyMs >= expiresAtMs) {
          throw new ComputeAllocationError(
            'ALLOCATION_EXPIRED',
            `Compute allocation ${allocationId} expired at ${expiresAtIso} while provisioning`,
          );
        }
        throw new ComputeAllocationError(
          'INVALID_STATE',
          `Compute allocation ${allocationId} was stopped or shut down during provisioning (state=${supersededState ?? 'disposed'})`,
        );
      }

      if (Number.isFinite(expiresAtMs) && readyMs >= expiresAtMs) {
        await this.destroyAllocation(allocationId, 'Lease expired during provisioning; automatic teardown triggered');
        throw new ComputeAllocationError(
          'ALLOCATION_EXPIRED',
          `Compute allocation ${allocationId} expired at ${readyRecord.expiresAt} while provisioning`,
        );
      }

      this.armLifecycleTimers(allocationId, expiresAtMs);
      return readyRecord;
    } catch (error) {
      this.inFlightProvisions.delete(allocationId);
      this.clearLifecycleTimers(allocationId);

      if (
        error instanceof ComputeAllocationError
        && (error.code === 'ALLOCATION_EXPIRED' || error.code === 'INVALID_STATE')
      ) {
        throw error;
      }

      const failMs = this.now().getTime();
      const failIso = new Date(failMs).toISOString();
      const safeErr = sanitizeReason(error instanceof Error ? error.message : String(error)) ?? 'Provisioning failed';
      const pendingResourceIdentity = createdResourceIdentity
        ?? (typeof entry.provider.getPendingResourceIdentity === 'function'
          ? sanitizeNonSecretResourceIdentity(entry.provider.getPendingResourceIdentity(allocationId))
          : undefined);

      // Best-effort persist external_instance_ref (if provider already created one before settlement threw) and mark cleanup_uncertain.
      try {
        this.db.transaction((raw) => {
          if (createdExternalRef) {
            raw
              .prepare(
                `UPDATE compute_allocations
                 SET external_instance_ref = COALESCE(external_instance_ref, ?), updated_at = ?
                 WHERE id = ?`,
              )
              .run(createdExternalRef, failIso, allocationId);
          }

          const updated = raw
            .prepare(
              `UPDATE compute_allocations
               SET state = 'cleanup_uncertain', updated_at = ?
               WHERE id = ? AND state = 'provisioning'`,
            )
            .run(failIso, allocationId);

          if (Number(updated.changes) === 1) {
            appendEventInTx(raw, {
              allocationId,
              fromState: 'provisioning',
              toState: 'cleanup_uncertain',
              reason: `Provisioning failed conservatively: ${safeErr}`,
              operationId: provisionOpId,
              metadata: {
                provisionFailed: true,
                hasExternalInstanceRef: Boolean(createdExternalRef),
                ...(pendingResourceIdentity ? { resourceIdentity: pendingResourceIdentity } : {}),
                ...this.buildMeterMetadata(allocationId, failIso),
              },
              createdAt: failIso,
            });
          } else if (pendingResourceIdentity) {
            const currentRow = selectAllocationRow(raw, allocationId);
            if (currentRow && currentRow.state !== 'cleaned') {
              appendEventInTx(raw, {
                allocationId,
                fromState: currentRow.state,
                toState: currentRow.state,
                reason: 'Persisted pending provider resource identity after interrupted provision',
                operationId: provisionOpId,
                metadata: {
                  provisionFailed: true,
                  hasExternalInstanceRef: Boolean(createdExternalRef),
                  resourceIdentity: pendingResourceIdentity,
                  ...this.buildMeterMetadata(allocationId, failIso),
                },
                createdAt: failIso,
              });
            }
          }

          this.outbox.markUncertain(provisionOpId, safeErr, {
            expectedFencingEpoch: COMPUTE_FENCING_EPOCH,
            leaseOwner: this.leaseOwner,
            nowMs: failMs,
          });
        });
      } catch {
        // DB may be unavailable/closed on settlement failure; still destroy createdExternalRef below!
      }

      if (createdExternalRef) {
        await cleanupOrphanedExternalRef(
          createdExternalRef,
          `Provision settlement failed (${safeErr}); destroying external instance`,
        );
      }

      throw new ComputeAllocationError('PROVISION_FAILED', `Failed to provision compute allocation ${allocationId}: ${safeErr}`, error);
    } finally {
      this.inFlightProvisions.delete(allocationId);
      resolveProvisionSettled();
    }
  }

  private rehydrateProviderIdentity(
    allocationId: string,
    entry: RegisteredProviderEntry,
  ): ComputeResourceIdentity | undefined {
    let durableIdentity: ComputeResourceIdentity | undefined;
    try {
      durableIdentity = loadDurableResourceIdentity(this.db.rawDb, allocationId);
    } catch {
      return undefined;
    }
    if (durableIdentity && typeof entry.provider.rehydrateResourceIdentity === 'function') {
      entry.provider.rehydrateResourceIdentity(durableIdentity);
    }
    return durableIdentity;
  }

  /** Returns the durable non-secret provider resource identity persisted in SQLite event custody, if any. */
  getDurableResourceIdentity(allocationId: string): ComputeResourceIdentity | undefined {
    return loadDurableResourceIdentity(this.db.rawDb, allocationId);
  }

  private resolveBillingBasis(driverId: string): ComputeBillingBasis {
    const cap = this.providers.get(driverId)?.capabilities;
    if (cap?.billingBasis) return cap.billingBasis;
    if (cap && !cap.isStandIn) return 'estimated_rate_with_hard_duration_cap';
    return 'standin_fixture';
  }

  private buildMeterMetadata(allocationId: string, fallbackIso: string): Record<string, unknown> {
    const rate = this.allocationRates.get(allocationId);
    if (!rate) return {};
    return {
      highWaterUsd: rate.highWaterUsd,
      startedAtMs: rate.startedAtMs,
      lastMeteredAt: rate.lastMeteredAt || fallbackIso,
      meterUncertain: rate.meterUncertain,
      billingBasis: rate.billingBasis,
      estimatedUsdPerHour: rate.estimatedUsdPerHour,
      ...(rate.resolvedTier ? { resolvedTier: rate.resolvedTier } : {}),
      ...(rate.includesNonCpuEstimate !== undefined ? { includesNonCpuEstimate: rate.includesNonCpuEstimate } : {}),
      ...(rate.normalizedSpec !== undefined ? { spec: rate.normalizedSpec } : {}),
    };
  }

  private resolveRateForRow(row: ComputeAllocationRow): AllocationMeterState {
    const existing = this.allocationRates.get(row.id);
    if (existing) return existing;

    let estimatedUsdPerHour = 0;
    let resolvedTier: string | undefined;
    let includesNonCpuEstimate: boolean | undefined;
    let normalizedSpec: Readonly<Record<string, unknown>> | undefined;
    let startedAtMs = Date.parse(row.created_at);
    let highWaterUsd = 0;
    let lastMeteredAt = row.created_at;
    let meterUncertain = false;
    let billingBasis: ComputeBillingBasis = this.resolveBillingBasis(row.driver_id);

    try {
      const events = this.getEvents(row.id);
      for (const evt of events) {
        const meta = evt.metadata;
        const rate = meta.estimatedUsdPerHour;
        if (typeof rate === 'number' && Number.isFinite(rate) && rate >= 0) {
          estimatedUsdPerHour = rate;
        }
        if (typeof meta.resolvedTier === 'string' && meta.resolvedTier.trim()) {
          resolvedTier = meta.resolvedTier.trim();
        }
        if (typeof meta.includesNonCpuEstimate === 'boolean') {
          includesNonCpuEstimate = meta.includesNonCpuEstimate;
        }
        if (meta.spec && typeof meta.spec === 'object' && !Array.isArray(meta.spec)) {
          normalizedSpec = meta.spec as Readonly<Record<string, unknown>>;
        }
        const metaStart = meta.startedAtMs;
        if (typeof metaStart === 'number' && Number.isFinite(metaStart) && metaStart > 0) {
          startedAtMs = metaStart;
        }
        const metaHigh = meta.highWaterUsd;
        if (typeof metaHigh === 'number' && Number.isFinite(metaHigh) && metaHigh > highWaterUsd) {
          highWaterUsd = metaHigh;
        }
        const metaLast = meta.lastMeteredAt;
        if (typeof metaLast === 'string' && metaLast.trim()) {
          lastMeteredAt = metaLast;
        }
        if (typeof meta.meterUncertain === 'boolean') {
          meterUncertain = meta.meterUncertain;
        }
        const metaBasis = meta.billingBasis;
        if (
          metaBasis === 'standin_fixture'
          || metaBasis === 'local_host_zero_spend'
          || metaBasis === 'estimated_rate_with_hard_duration_cap'
        ) {
          billingBasis = metaBasis;
        }
      }
    } catch {
      estimatedUsdPerHour = 0;
    }

    const state: AllocationMeterState = {
      estimatedUsdPerHour,
      ...(resolvedTier ? { resolvedTier } : {}),
      ...(includesNonCpuEstimate !== undefined ? { includesNonCpuEstimate } : {}),
      ...(normalizedSpec !== undefined ? { normalizedSpec } : {}),
      startedAtMs: Number.isFinite(startedAtMs) ? startedAtMs : this.now().getTime(),
      highWaterUsd: Number(highWaterUsd.toFixed(6)),
      persistedHighWaterUsd: Number(highWaterUsd.toFixed(6)),
      lastMeteredAt,
      meterUncertain,
      persistedMeterUncertain: meterUncertain,
      billingBasis,
    };
    this.allocationRates.set(row.id, state);
    return state;
  }

  /**
   * Computes live accrued usage and budget utilization for an allocation.
   * Starts accounting from `provisioning` (`created_at`), combines provider `meterUsage()`
   * (when implemented) with elapsed time rate and durable high-water mark in `compute_allocation_events`,
   * treats stale/unknown metering conservatively (`meterUncertain: true`), and fails closed on budget breach.
   */
  async meterAllocation(allocationId: string): Promise<ComputeUsageMeteringSnapshot> {
    const row = selectAllocationRow(this.db.rawDb, allocationId);
    if (!row) {
      throw new ComputeAllocationError('NOT_FOUND', `Compute allocation not found: ${allocationId}`);
    }
    const nowDate = this.now();
    const nowMs = nowDate.getTime();
    const nowIso = nowDate.toISOString();
    const rate = this.resolveRateForRow(row);
    const expiresAtMs = Date.parse(row.expires_at);
    const isActive = row.state === 'provisioning'
      || row.state === 'ready'
      || row.state === 'running'
      || row.state === 'suspended';
    const endReferenceMs = isActive ? nowMs : Math.min(nowMs, Date.parse(row.updated_at) || nowMs);
    const elapsedSeconds = Math.max(0, (endReferenceMs - rate.startedAtMs) / 1000);

    let usdPerHour = rate.estimatedUsdPerHour;
    let timeBasedUsd = (elapsedSeconds / 3600) * usdPerHour;
    let providerAccruedUsd = 0;
    let meterUncertain = false;
    let billingBasis = rate.billingBasis;

    const entry = this.providers.get(row.driver_id);
    if (row.external_instance_ref) {
      if (entry && typeof entry.provider.meterUsage === 'function') {
        try {
          const sample = await entry.provider.meterUsage(row.external_instance_ref);
          if (Number.isFinite(sample.accruedUsd) && sample.accruedUsd >= 0) {
            providerAccruedUsd = sample.accruedUsd;
          } else {
            meterUncertain = true;
          }
          if (Number.isFinite(sample.usdPerHour) && sample.usdPerHour > 0 && (usdPerHour === 0 || sample.usdPerHour > usdPerHour)) {
            usdPerHour = sample.usdPerHour;
            rate.estimatedUsdPerHour = usdPerHour;
            timeBasedUsd = (elapsedSeconds / 3600) * usdPerHour;
          }
          if (sample.billingBasis) {
            billingBasis = sample.billingBasis;
            rate.billingBasis = billingBasis;
          }
          if (sample.meterUncertain === true) {
            meterUncertain = true;
          }
        } catch {
          // Conservative fallback: mark meterUncertain = true and continue with high-water / elapsed-time estimate.
          meterUncertain = true;
        }
      } else if (isActive && entry && !entry.capabilities.isStandIn && billingBasis !== 'local_host_zero_spend') {
        // Non-stand-in billable provider without live meterUsage cannot confirm actual spend.
        meterUncertain = true;
      }
    } else if (isActive && row.state !== 'provisioning' && billingBasis !== 'local_host_zero_spend') {
      meterUncertain = true;
    }

    const rawAccruedUsd = Math.max(rate.highWaterUsd, timeBasedUsd, providerAccruedUsd);
    const accruedUsd = Number(rawAccruedUsd.toFixed(6));
    if (accruedUsd > rate.highWaterUsd) {
      rate.highWaterUsd = accruedUsd;
    }
    rate.lastMeteredAt = nowIso;
    rate.meterUncertain = meterUncertain;

    // Persist durable high-water / uncertainty metadata onto the latest compute_allocation_events row
    // (ZERO new DB DDL, zero duplicate state-transition rows, survives process restart).
    const highWaterAdvanced = rate.highWaterUsd > rate.persistedHighWaterUsd;
    const uncertaintyEscalated = rate.meterUncertain && !rate.persistedMeterUncertain;
    if (isActive && (highWaterAdvanced || uncertaintyEscalated)) {
      try {
        const latestEvent = this.db.rawDb
          .prepare(
            `SELECT id, metadata_json FROM compute_allocation_events
             WHERE allocation_id = ?
             ORDER BY created_at DESC, rowid DESC
             LIMIT 1`,
          )
          .get(row.id) as { id: string; metadata_json: string } | undefined;
        if (latestEvent) {
          let existingMeta: Record<string, unknown> = {};
          try {
            const parsed: unknown = JSON.parse(latestEvent.metadata_json);
            if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
              existingMeta = parsed as Record<string, unknown>;
            }
          } catch {
            existingMeta = {};
          }
          const mergedMeta = {
            ...existingMeta,
            highWaterUsd: rate.highWaterUsd,
            startedAtMs: rate.startedAtMs,
            lastMeteredAt: nowIso,
            meterUncertain: rate.meterUncertain,
            billingBasis,
            estimatedUsdPerHour: usdPerHour,
            ...(rate.resolvedTier ? { resolvedTier: rate.resolvedTier } : {}),
            ...(rate.includesNonCpuEstimate !== undefined ? { includesNonCpuEstimate: rate.includesNonCpuEstimate } : {}),
            ...(rate.normalizedSpec !== undefined ? { spec: rate.normalizedSpec } : {}),
          };
          this.db.rawDb
            .prepare('UPDATE compute_allocation_events SET metadata_json = ? WHERE id = ?')
            .run(JSON.stringify(mergedMeta), latestEvent.id);
          rate.persistedHighWaterUsd = rate.highWaterUsd;
          rate.persistedMeterUncertain = rate.meterUncertain;
        }
      } catch {
        // Never allow checkpoint persistence failure to break metering or TTL enforcement.
      }
    }

    const budgetCapUsd = Number(row.budget_cap_usd);
    const remainingUsd = Number(Math.max(0, budgetCapUsd - accruedUsd).toFixed(6));
    const utilizationRatio = budgetCapUsd > 0 ? Number((accruedUsd / budgetCapUsd).toFixed(6)) : 1;
    const remainingTtlSeconds = isActive && Number.isFinite(expiresAtMs)
      ? Number(Math.max(0, (expiresAtMs - nowMs) / 1000).toFixed(3))
      : 0;
    const budgetExceeded = isActive && accruedUsd > 0 && accruedUsd >= budgetCapUsd;
    const timeLimitExceeded = isActive && Number.isFinite(expiresAtMs) && nowMs >= expiresAtMs;

    return {
      allocationId: row.id,
      state: row.state,
      displayState: formatComputeAllocationStateLabel(row.state),
      budgetCapUsd,
      accruedUsd,
      remainingUsd,
      utilizationRatio,
      elapsedSeconds: Number(elapsedSeconds.toFixed(3)),
      remainingTtlSeconds,
      estimatedUsdPerHour: usdPerHour,
      budgetExceeded,
      timeLimitExceeded,
      meteredAt: nowIso,
      highWaterUsd: rate.highWaterUsd,
      lastMeteredAt: rate.lastMeteredAt,
      meterUncertain: rate.meterUncertain,
      billingBasis,
    };
  }

  /**
   * Checks live spend and TTL against an allocation's caps, automatically triggering teardown if exceeded.
   */
  async enforceBudgetAndTimeLimit(allocationId: string): Promise<{
    readonly snapshot: ComputeUsageMeteringSnapshot;
    readonly triggeredTeardown: boolean;
  }> {
    const snapshot = await this.meterAllocation(allocationId);
    if (snapshot.timeLimitExceeded) {
      await this.destroyAllocation(allocationId, 'Lease time limit reached; automatic teardown triggered');
      return { snapshot: await this.meterAllocation(allocationId), triggeredTeardown: true };
    }
    if (snapshot.budgetExceeded) {
      await this.destroyAllocation(
        allocationId,
        `Budget cap reached mid-run ($${snapshot.accruedUsd.toFixed(4)} >= $${snapshot.budgetCapUsd.toFixed(4)}); automatic teardown triggered`,
      );
      return { snapshot: await this.meterAllocation(allocationId), triggeredTeardown: true };
    }
    return { snapshot, triggeredTeardown: false };
  }

  async submitJob(allocationId: string, bundle: ComputeJobBundleSpec): Promise<ComputeJobExecutionResult> {
    if (this.disposed || this.shuttingDown) {
      throw new ComputeAllocationError(
        'PROVIDER_UNAVAILABLE',
        'Compute allocation manager is shutting down; refusing job submission',
      );
    }

    assertZeroCredentialMountOrEnv(
      {
        mountAllowlist: bundle.mountAllowlist,
        mounts: bundle.mounts,
        env: bundle.env,
        args: bundle.args,
      },
      this.guardRoots,
    );

    if (!OperationIdSchema.safeParse(bundle.operationId).success) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid bundle operationId: ${String(bundle.operationId)}`);
    }
    if (typeof bundle.command !== 'string' || !bundle.command.trim()) {
      throw new ComputeAllocationError('INVALID_INPUT', 'Job bundle command must be non-empty');
    }
    if (!Number.isInteger(bundle.timeoutSeconds) || bundle.timeoutSeconds < 1) {
      throw new ComputeAllocationError('INVALID_INPUT', `Job bundle timeoutSeconds must be integer >= 1, got ${String(bundle.timeoutSeconds)}`);
    }
    for (const file of bundle.files) {
      assertSafeComputeRelativePath(file.relativePath, 'bundle file relativePath');
      if (!Sha256HexSchema.safeParse(file.sha256).success) {
        throw new ComputeAllocationError('INVALID_INPUT', `Invalid sha256 digest for bundle file ${file.relativePath}`);
      }
      if (!Number.isInteger(file.sizeBytes) || file.sizeBytes < 0) {
        throw new ComputeAllocationError('INVALID_INPUT', `Invalid sizeBytes for bundle file ${file.relativePath}`);
      }
    }

    const row = selectAllocationRow(this.db.rawDb, allocationId);
    if (!row) {
      throw new ComputeAllocationError('NOT_FOUND', `Compute allocation not found: ${allocationId}`);
    }
    if (row.state !== 'ready') {
      throw new ComputeAllocationError('INVALID_STATE', `Compute allocation ${allocationId} must be in 'ready' state to submit a job (current: ${row.state})`);
    }
    const nowMs = this.now().getTime();
    if (nowMs >= Date.parse(row.expires_at)) {
      await this.destroyAllocation(allocationId, 'Lease time limit reached before job dispatch; automatic teardown triggered');
      throw new ComputeAllocationError('ALLOCATION_EXPIRED', `Compute allocation ${allocationId} expired at ${row.expires_at}`);
    }
    if (!row.external_instance_ref) {
      throw new ComputeAllocationError('INVALID_STATE', `Compute allocation ${allocationId} has no externalInstanceRef`);
    }

    const preMeter = await this.meterAllocation(allocationId);
    if (preMeter.timeLimitExceeded) {
      await this.destroyAllocation(allocationId, 'Lease time limit reached before job dispatch; automatic teardown triggered');
      throw new ComputeAllocationError('ALLOCATION_EXPIRED', `Compute allocation ${allocationId} expired at ${row.expires_at}`);
    }
    if (preMeter.budgetExceeded) {
      await this.destroyAllocation(
        allocationId,
        `Budget cap reached before job dispatch ($${preMeter.accruedUsd.toFixed(4)} >= $${preMeter.budgetCapUsd.toFixed(4)}); automatic teardown triggered`,
      );
      throw new ComputeAllocationError(
        'BUDGET_EXCEEDED',
        `Compute allocation ${allocationId} reached budget cap ($${preMeter.accruedUsd.toFixed(4)} >= $${preMeter.budgetCapUsd.toFixed(4)})`,
      );
    }

    if (this.disposed || this.shuttingDown) {
      throw new ComputeAllocationError(
        'PROVIDER_UNAVAILABLE',
        'Compute allocation manager began shutting down before job dispatch',
      );
    }

    const entry = this.getProviderEntry(row.driver_id);
    const orderingScope = `compute:${allocationId}`;
    const dispatchNowMs = this.now().getTime();
    if (dispatchNowMs >= Date.parse(row.expires_at)) {
      await this.destroyAllocation(allocationId, 'Lease time limit reached before job dispatch; automatic teardown triggered');
      throw new ComputeAllocationError('ALLOCATION_EXPIRED', `Compute allocation ${allocationId} expired at ${row.expires_at}`);
    }
    const startIso = new Date(dispatchNowMs).toISOString();

    this.db.transaction((raw) => {
      const updated = raw
        .prepare(
          `UPDATE compute_allocations
           SET state = 'running', updated_at = ?
           WHERE id = ? AND state = 'ready'`,
        )
        .run(startIso, allocationId);
      if (updated.changes !== 1) {
        throw new ComputeAllocationError('INVALID_STATE', `Compute allocation ${allocationId} changed state before job dispatch`);
      }

      appendEventInTx(raw, {
        allocationId,
        fromState: 'ready',
        toState: 'running',
        reason: `Submitting job ${bundle.operationId}`,
        operationId: bundle.operationId,
        metadata: {
          command: bundle.command,
          fileCount: bundle.files.length,
          timeoutSeconds: bundle.timeoutSeconds,
          ...this.buildMeterMetadata(allocationId, startIso),
        },
        createdAt: startIso,
      });

      this.outbox.enqueueInTx(raw, {
        operationId: bundle.operationId,
        orderingScope,
        fencingEpoch: COMPUTE_FENCING_EPOCH,
        kind: 'compute_action',
        requiresConservativeReconciliation: true,
        payloadJson: JSON.stringify({
          action: 'submit_job',
          allocationId,
          operationId: bundle.operationId,
          command: bundle.command,
          fileCount: bundle.files.length,
        }),
        nowMs: dispatchNowMs,
      });
    });

    this.outbox.claimNext({
      leaseOwner: this.leaseOwner,
      leaseMs: this.leaseMs,
      orderingScope,
      nowMs: dispatchNowMs,
    });

    const controller = new AbortController();
    this.activeJobs.set(allocationId, {
      operationId: bundle.operationId,
      externalInstanceRef: row.external_instance_ref,
      driverId: row.driver_id,
      controller,
    });

    let timedOut = false;

    try {
      const sanitizedBundle: ComputeJobBundleSpec = {
        operationId: bundle.operationId,
        command: bundle.command,
        args: [...bundle.args],
        files: [...bundle.files],
        timeoutSeconds: bundle.timeoutSeconds,
        ...(bundle.env !== undefined ? { env: bundle.env } : {}),
      };
      const timeoutMs = Math.min(bundle.timeoutSeconds * 1000, MAX_NODE_TIMEOUT_MS);
      let timeoutHandle: ReturnType<typeof setTimeout> | undefined;
      this.rehydrateProviderIdentity(allocationId, entry);
      const providerJobPromise = entry.provider.submitJob(
        row.external_instance_ref,
        sanitizedBundle,
        { signal: controller.signal },
      );
      // Avoid unhandled rejection if timeout fires before providerJobPromise settles after cancelJob().
      providerJobPromise.catch(() => undefined);

      const result = await Promise.race([
        providerJobPromise,
        new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => {
            timedOut = true;
            const timeoutErr = new Error(`Job ${bundle.operationId} timed out after ${bundle.timeoutSeconds}s`);
            if (!controller.signal.aborted) {
              controller.abort(timeoutErr);
            }
            reject(timeoutErr);
          }, timeoutMs);
          if (typeof (timeoutHandle as { unref?: () => void }).unref === 'function') {
            (timeoutHandle as { unref: () => void }).unref();
          }
        }),
      ]).finally(() => {
        if (timeoutHandle !== undefined) clearTimeout(timeoutHandle);
      });

      this.activeJobs.delete(allocationId);

      const safeSummary = redactSecrets(result.summary);
      const endMs = this.now().getTime();
      const endIso = new Date(endMs).toISOString();

      let transitionedToReady = false;
      let currentRowState: ComputeAllocationState | undefined;

      this.db.transaction((raw) => {
        const updated = raw
          .prepare(
            `UPDATE compute_allocations
             SET state = 'ready', updated_at = ?
             WHERE id = ? AND state = 'running'`,
          )
          .run(endIso, allocationId);

        if (Number(updated.changes) === 1) {
          transitionedToReady = true;
          appendEventInTx(raw, {
            allocationId,
            fromState: 'running',
            toState: 'ready',
            reason: `Job ${bundle.operationId} finished with exitCode=${result.exitCode}`,
            operationId: bundle.operationId,
            metadata: {
              exitCode: result.exitCode,
              ...this.buildMeterMetadata(allocationId, endIso),
            },
            createdAt: endIso,
          });

          this.outbox.markCompleted(bundle.operationId, {
            expectedFencingEpoch: COMPUTE_FENCING_EPOCH,
            leaseOwner: this.leaseOwner,
            nowMs: endMs,
          });
        } else {
          currentRowState = selectAllocationRow(raw, allocationId)?.state;
          this.outbox.markUncertain(
            bundle.operationId,
            `Late job completion ignored because allocation transitioned to '${currentRowState ?? 'unknown'}'`,
            {
              expectedFencingEpoch: COMPUTE_FENCING_EPOCH,
              leaseOwner: this.leaseOwner,
              nowMs: endMs,
            },
          );
        }
      });

      // BC-4: Guard late job completion after Stop/destroy so terminal states are NEVER corrupted or reported as valid completion.
      if (!transitionedToReady) {
        throw new ComputeAllocationError(
          'JOB_FAILED',
          `Job ${bundle.operationId} completed after allocation ${allocationId} was stopped or torn down (state=${currentRowState ?? 'unknown'})`,
        );
      }

      // Enforce live budget/TTL caps right after job completion so mid-run spend spikes stop cleanly.
      await this.enforceBudgetAndTimeLimit(allocationId);

      return {
        allocationId,
        operationId: bundle.operationId,
        exitCode: result.exitCode,
        summary: safeSummary,
      };
    } catch (error) {
      this.activeJobs.delete(allocationId);
      if (error instanceof ComputeAllocationError && error.code === 'JOB_FAILED') {
        throw error;
      }

      const errMs = this.now().getTime();
      const errIso = new Date(errMs).toISOString();
      const safeErr = sanitizeReason(error instanceof Error ? error.message : String(error)) ?? 'Job execution failed';
      const provenPreSubmitRefusal = !timedOut && isProvenPreSubmitRefusal(error);

      try {
        if (provenPreSubmitRefusal) {
          this.outbox.markFailed(bundle.operationId, safeErr, {
            expectedFencingEpoch: COMPUTE_FENCING_EPOCH,
            leaseOwner: this.leaseOwner,
            nowMs: errMs,
          });
        } else {
          this.outbox.markUncertain(bundle.operationId, safeErr, {
            expectedFencingEpoch: COMPUTE_FENCING_EPOCH,
            leaseOwner: this.leaseOwner,
            nowMs: errMs,
          });
        }
      } catch {
        // Ignore if DB closed during shutdown/dispose.
      }

      if (timedOut) {
        // BC-4 / C2R-2: Invoke provider.cancelJob() with bounded wait; ONLY settle running -> ready when
        // cancelRes.cancelled === true AND cancelRes.allocationReusable === true!
        // When allocationReusable !== true (e.g., whole-container or whole-VM stop, which clears GCE maxRunDuration!),
        // escalate immediately to destroyAllocation — NEVER mark reusable 'ready'!
        let cancelledAndReusable = false;
        let cancelDetail: string | undefined;
        if (typeof entry.provider.cancelJob === 'function') {
          try {
            this.rehydrateProviderIdentity(allocationId, entry);
            const cancelRes = await this.withTimeout(
              entry.provider.cancelJob(row.external_instance_ref, bundle.operationId, safeErr),
              this.jobCancelTimeoutMs,
              `Provider cancelJob timed out for ${bundle.operationId}`,
            );
            cancelDetail = cancelRes.detail;
            cancelledAndReusable = cancelRes.cancelled === true && cancelRes.allocationReusable === true;
          } catch {
            cancelledAndReusable = false;
          }
        }

        if (cancelledAndReusable) {
          try {
            const cancelDoneMs = this.now().getTime();
            const cancelDoneIso = new Date(cancelDoneMs).toISOString();
            this.db.transaction((raw) => {
              const updated = raw
                .prepare(
                  `UPDATE compute_allocations
                   SET state = 'ready', updated_at = ?
                   WHERE id = ? AND state = 'running'`,
                )
                .run(cancelDoneIso, allocationId);
              if (Number(updated.changes) === 1) {
                appendEventInTx(raw, {
                  allocationId,
                  fromState: 'running',
                  toState: 'ready',
                  reason: `Job ${bundle.operationId} timed out and was cancelled cleanly by provider with reusable instance confirmed`,
                  operationId: bundle.operationId,
                  metadata: {
                    jobTimedOut: true,
                    jobCancelled: true,
                    allocationReusable: true,
                    ...this.buildMeterMetadata(allocationId, cancelDoneIso),
                  },
                  createdAt: cancelDoneIso,
                });
                // Confirmed workload exit settles the timed-out outbox op from 'uncertain' -> 'failed'
                // so the orderingScope is not wedged for subsequent jobs on this reusable 'ready' allocation.
                this.outbox.markFailed(
                  bundle.operationId,
                  `Job ${bundle.operationId} timed out and was confirmed cancelled cleanly by provider`,
                  {
                    expectedFencingEpoch: COMPUTE_FENCING_EPOCH,
                    forceRecovery: true,
                    nowMs: cancelDoneMs,
                  },
                );
              }
            });
          } catch {
            // Best-effort state settle if DB still open.
          }
        } else {
          // Escalate immediately to full allocation teardown / cleanup_uncertain — NEVER mark non-reusable/stopped instances 'ready'!
          try {
            await this.destroyAllocation(
              allocationId,
              `Job ${bundle.operationId} timed out and allocation is not confirmed reusable (${cancelDetail ?? 'cancel unconfirmed or whole-instance stopped'}); escalating to teardown`,
            );
          } catch {
            // Escalation error does not mask the timeout failure.
          }
        }
      } else if (provenPreSubmitRefusal) {
        // C2R-2: ONLY transition running -> ready on proven pre-submit refusal (noRuntimeEffects / preSubmitRefused === true)
        // with zero remote side effects, without ever corrupting terminal/teardown states.
        if (!this.disposed && !this.shuttingDown && !this.inFlightDestroys.has(allocationId)) {
          try {
            this.db.transaction((raw) => {
              const updated = raw
                .prepare(
                  `UPDATE compute_allocations
                   SET state = 'ready', updated_at = ?
                   WHERE id = ? AND state = 'running'`,
                )
                .run(errIso, allocationId);
              if (Number(updated.changes) === 1) {
                appendEventInTx(raw, {
                  allocationId,
                  fromState: 'running',
                  toState: 'ready',
                  reason: `Job ${bundle.operationId} refused before remote dispatch (zero side effects): ${safeErr}`,
                  operationId: bundle.operationId,
                  metadata: {
                    jobFailed: true,
                    preSubmitRefused: true,
                    noRuntimeEffects: true,
                    ...this.buildMeterMetadata(allocationId, errIso),
                  },
                  createdAt: errIso,
                });
              }
            });
          } catch {
            // Ignore if DB closed.
          }
        }
      } else {
        // C2R-2: Non-timeout error after accepted/unknown dispatch (outbox 'uncertain'):
        // DO NOT mark 'ready' — keep allocation blocked in 'running' until reconciled or destroyed so no second job can run!
        if (!this.disposed && !this.shuttingDown && !this.inFlightDestroys.has(allocationId)) {
          try {
            this.db.transaction((raw) => {
              const current = selectAllocationRow(raw, allocationId);
              if (current?.state === 'running') {
                raw
                  .prepare('UPDATE compute_allocations SET updated_at = ? WHERE id = ? AND state = \'running\'')
                  .run(errIso, allocationId);
                appendEventInTx(raw, {
                  allocationId,
                  fromState: 'running',
                  toState: 'running',
                  reason: `Job ${bundle.operationId} failed with uncertain remote dispatch state; allocation blocked from new jobs until reconciled or destroyed: ${safeErr}`,
                  operationId: bundle.operationId,
                  metadata: {
                    jobFailed: true,
                    dispatchUncertain: true,
                    blockedPendingReconcileOrDestroy: true,
                    ...this.buildMeterMetadata(allocationId, errIso),
                  },
                  createdAt: errIso,
                });
              }
            });
          } catch {
            // Ignore if DB closed.
          }
        }
      }

      throw new ComputeAllocationError('JOB_FAILED', `Job ${bundle.operationId} on allocation ${allocationId} failed: ${safeErr}`, error);
    }
  }

  async pullArtifacts(
    allocationId: string,
    operationId: string,
    options?: {
      readonly runId?: string;
      readonly taskId?: string;
      readonly expectedSha256ByPath?: Readonly<Record<string, string>>;
    },
  ): Promise<PulledComputeArtifact[]> {
    if (!OperationIdSchema.safeParse(operationId).success) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid operationId: ${String(operationId)}`);
    }

    const row = selectAllocationRow(this.db.rawDb, allocationId);
    if (!row) {
      throw new ComputeAllocationError('NOT_FOUND', `Compute allocation not found: ${allocationId}`);
    }
    if (row.state !== 'ready' && row.state !== 'suspended') {
      throw new ComputeAllocationError(
        'INVALID_STATE',
        `Compute allocation ${allocationId} cannot pull artifacts in state '${row.state}'`,
      );
    }
    if (!row.external_instance_ref) {
      throw new ComputeAllocationError('INVALID_STATE', `Compute allocation ${allocationId} has no externalInstanceRef`);
    }

    const entry = this.getProviderEntry(row.driver_id);
    const rawArtifacts = await entry.provider.collectArtifacts(row.external_instance_ref, operationId);

    // Verify ALL artifacts (path safety, size caps, SHA-256 integrity) BEFORE writing any row to SQLite.
    const verified: Array<{
      readonly relativePath: string;
      readonly mediaType: string;
      readonly kind: ArtifactRecord['kind'];
      readonly sha256: string;
      readonly bytes: Buffer;
    }> = [];
    const seenPaths = new Set<string>();
    let totalBytes = 0;

    for (const item of rawArtifacts) {
      assertSafeComputeRelativePath(item.relativePath, 'artifact relativePath');
      if (seenPaths.has(item.relativePath)) {
        throw new ComputeAllocationError(
          'ARTIFACT_HASH_MISMATCH',
          `Duplicate artifact relativePath returned by provider: ${item.relativePath}`,
        );
      }
      seenPaths.add(item.relativePath);
      if (!Sha256HexSchema.safeParse(item.sha256).success) {
        throw new ComputeAllocationError(
          'ARTIFACT_HASH_MISMATCH',
          `Artifact ${item.relativePath} declared invalid sha256 format`,
        );
      }
      const bytes = decodeStrictBase64(item.contentBase64);
      if (bytes.byteLength > this.maxArtifactBytes) {
        throw new ComputeAllocationError(
          'ARTIFACT_SIZE_EXCEEDED',
          `Artifact ${item.relativePath} (${bytes.byteLength} bytes) exceeds maxArtifactBytes (${this.maxArtifactBytes})`,
        );
      }
      totalBytes += bytes.byteLength;
      if (totalBytes > this.maxTotalArtifactsBytes) {
        throw new ComputeAllocationError(
          'ARTIFACT_SIZE_EXCEEDED',
          `Total pulled artifact size (${totalBytes} bytes) exceeds maxTotalArtifactsBytes (${this.maxTotalArtifactsBytes})`,
        );
      }

      const actualSha256 = createHash('sha256').update(bytes).digest('hex');
      if (!digestsEqual(item.sha256, actualSha256)) {
        throw new ComputeAllocationError(
          'ARTIFACT_HASH_MISMATCH',
          `SHA-256 verification failed for artifact ${item.relativePath}: expected ${item.sha256}, computed ${actualSha256}`,
        );
      }
      const expectedOverride = options?.expectedSha256ByPath?.[item.relativePath];
      if (expectedOverride !== undefined) {
        if (!Sha256HexSchema.safeParse(expectedOverride).success || !digestsEqual(expectedOverride, actualSha256)) {
          throw new ComputeAllocationError(
            'ARTIFACT_HASH_MISMATCH',
            `SHA-256 verification failed against caller expectation for artifact ${item.relativePath}`,
          );
        }
      }

      const mediaType = item.mediaType.trim() || 'application/octet-stream';
      verified.push({
        relativePath: item.relativePath,
        mediaType,
        kind: classifyArtifactKind(mediaType, item.relativePath),
        sha256: actualSha256,
        bytes,
      });
    }

    if (options?.expectedSha256ByPath) {
      for (const expectedPath of Object.keys(options.expectedSha256ByPath)) {
        if (!seenPaths.has(expectedPath)) {
          throw new ComputeAllocationError(
            'ARTIFACT_HASH_MISMATCH',
            `Expected artifact ${expectedPath} was missing from provider collectArtifacts() output`,
          );
        }
      }
    }

    const nowIso = this.now().toISOString();
    return this.db.transaction((raw) => {
      const pulled: PulledComputeArtifact[] = [];
      const insertStmt = raw.prepare(
        `INSERT INTO artifacts(
          id, project_id, run_id, task_id, producer_session_id,
          kind, sha256, size_bytes, media_type, relative_path, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );

      for (const item of verified) {
        const artifactId = makeId('art');
        insertStmt.run(
          artifactId,
          row.project_id,
          options?.runId ?? null,
          options?.taskId ?? null,
          row.requested_by_session_id,
          item.kind,
          item.sha256,
          item.bytes.byteLength,
          item.mediaType,
          item.relativePath,
          nowIso,
        );

        const record: ArtifactRecord = {
          id: artifactId,
          ...(row.project_id !== null ? { projectId: row.project_id } : {}),
          ...(options?.runId !== undefined ? { runId: options.runId } : {}),
          ...(options?.taskId !== undefined ? { taskId: options.taskId } : {}),
          ...(row.requested_by_session_id !== null ? { producerSessionId: row.requested_by_session_id } : {}),
          kind: item.kind,
          sha256: item.sha256,
          sizeBytes: item.bytes.byteLength,
          mediaType: item.mediaType,
          relativePath: item.relativePath,
          createdAt: nowIso,
        };
        pulled.push({ record, bytes: item.bytes });
      }
      return pulled;
    });
  }

  async suspendAllocation(allocationId: string, reason = 'Allocation suspended'): Promise<ComputeAllocationRecord> {
    if (this.disposed || this.shuttingDown) {
      throw new ComputeAllocationError(
        'PROVIDER_UNAVAILABLE',
        'Compute allocation manager is shutting down; refusing suspend request',
      );
    }
    const row = selectAllocationRow(this.db.rawDb, allocationId);
    if (!row) {
      throw new ComputeAllocationError('NOT_FOUND', `Compute allocation not found: ${allocationId}`);
    }
    if (row.state !== 'ready') {
      throw new ComputeAllocationError('INVALID_STATE', `Cannot suspend allocation ${allocationId} from state '${row.state}'`);
    }
    if (!row.external_instance_ref) {
      throw new ComputeAllocationError('INVALID_STATE', `Allocation ${allocationId} has no externalInstanceRef`);
    }
    const nowMs = this.now().getTime();
    if (nowMs >= Date.parse(row.expires_at)) {
      await this.destroyAllocation(allocationId, 'Lease time limit reached before suspend; automatic teardown triggered');
      throw new ComputeAllocationError('ALLOCATION_EXPIRED', `Compute allocation ${allocationId} expired at ${row.expires_at}`);
    }
    const preMeter = await this.meterAllocation(allocationId);
    if (preMeter.timeLimitExceeded) {
      await this.destroyAllocation(allocationId, 'Lease time limit reached before suspend; automatic teardown triggered');
      throw new ComputeAllocationError('ALLOCATION_EXPIRED', `Compute allocation ${allocationId} expired at ${row.expires_at}`);
    }
    if (preMeter.budgetExceeded) {
      await this.destroyAllocation(
        allocationId,
        `Budget cap reached before suspend ($${preMeter.accruedUsd.toFixed(4)} >= $${preMeter.budgetCapUsd.toFixed(4)}); automatic teardown triggered`,
      );
      throw new ComputeAllocationError(
        'BUDGET_EXCEEDED',
        `Compute allocation ${allocationId} reached budget cap ($${preMeter.accruedUsd.toFixed(4)} >= $${preMeter.budgetCapUsd.toFixed(4)})`,
      );
    }

    const entry = this.getProviderEntry(row.driver_id);
    const caps = await entry.provider.discoverCapabilities();
    if (!caps.supportsSuspend || typeof entry.provider.suspend !== 'function') {
      throw new ComputeAllocationError('SUSPEND_UNSUPPORTED', `Compute provider ${row.driver_id} does not support suspend`);
    }

    const suspendOpId = makeId('op_csusp');
    const orderingScope = `compute:${allocationId}`;
    const startMs = this.now().getTime();

    this.outbox.enqueue({
      operationId: suspendOpId,
      orderingScope,
      fencingEpoch: COMPUTE_FENCING_EPOCH,
      kind: 'compute_action',
      requiresConservativeReconciliation: true,
      payloadJson: JSON.stringify({ action: 'suspend', allocationId, reason: sanitizeReason(reason) }),
      nowMs: startMs,
    });
    this.outbox.claimNext({
      leaseOwner: this.leaseOwner,
      leaseMs: this.leaseMs,
      orderingScope,
      nowMs: startMs,
    });

    try {
      const res = await entry.provider.suspend(row.external_instance_ref);
      const endMs = this.now().getTime();
      const endIso = new Date(endMs).toISOString();
      if (!res.suspended) {
        this.outbox.markFailed(suspendOpId, 'Provider declined suspend request', {
          expectedFencingEpoch: COMPUTE_FENCING_EPOCH,
          leaseOwner: this.leaseOwner,
          nowMs: endMs,
        });
        throw new ComputeAllocationError('INVALID_STATE', `Provider declined suspend for allocation ${allocationId}`);
      }

      return this.db.transaction((raw) => {
        raw
          .prepare(
            `UPDATE compute_allocations
             SET state = 'suspended', updated_at = ?
             WHERE id = ? AND state = 'ready'`,
          )
          .run(endIso, allocationId);

        appendEventInTx(raw, {
          allocationId,
          fromState: 'ready',
          toState: 'suspended',
          reason: sanitizeReason(reason) ?? 'Allocation suspended',
          operationId: suspendOpId,
          createdAt: endIso,
        });

        this.outbox.markCompleted(suspendOpId, {
          expectedFencingEpoch: COMPUTE_FENCING_EPOCH,
          leaseOwner: this.leaseOwner,
          nowMs: endMs,
        });

        return rowToAllocationRecord(selectAllocationRow(raw, allocationId)!);
      });
    } catch (error) {
      if (error instanceof ComputeAllocationError) throw error;
      const errMs = this.now().getTime();
      const safeErr = sanitizeReason(error instanceof Error ? error.message : String(error)) ?? 'Suspend failed';
      this.outbox.markUncertain(suspendOpId, safeErr, {
        expectedFencingEpoch: COMPUTE_FENCING_EPOCH,
        leaseOwner: this.leaseOwner,
        nowMs: errMs,
      });
      throw new ComputeAllocationError('INVALID_STATE', `Failed to suspend allocation ${allocationId}: ${safeErr}`, error);
    }
  }

  /** Explicit owner Stop action: clears active timers and destroys the allocation cleanly. */
  async stopAllocation(allocationId: string, reason = 'Stopped by owner'): Promise<ComputeAllocationRecord> {
    this.clearLifecycleTimers(allocationId);
    return this.destroyAllocation(allocationId, reason);
  }

  /** Retries teardown confirmation for an allocation stuck in `'cleanup_uncertain'` (never fakes `'cleaned'`). */
  async retryUncertainCleanup(
    allocationId: string,
    reason = 'Retry teardown for cleanup uncertain allocation',
  ): Promise<ComputeAllocationRecord> {
    const row = selectAllocationRow(this.db.rawDb, allocationId);
    if (!row) {
      throw new ComputeAllocationError('NOT_FOUND', `Compute allocation not found: ${allocationId}`);
    }
    if (row.state === 'cleaned') {
      return rowToAllocationRecord(row);
    }
    if (row.state !== 'cleanup_uncertain') {
      throw new ComputeAllocationError(
        'INVALID_STATE',
        `Allocation ${allocationId} is in state '${row.state}', not 'cleanup_uncertain'`,
      );
    }
    return this.destroyAllocation(allocationId, reason);
  }

  async destroyAllocation(
    allocationId: string,
    reason = 'Requested teardown',
    options?: { readonly knownExternalRef?: string },
  ): Promise<ComputeAllocationRecord> {
    this.clearLifecycleTimers(allocationId);
    const inFlight = this.inFlightDestroys.get(allocationId);
    if (inFlight) return inFlight;

    const promise = this.destroyAllocationInner(allocationId, reason, options).finally(() => {
      this.inFlightDestroys.delete(allocationId);
      this.clearLifecycleTimers(allocationId);
    });
    this.inFlightDestroys.set(allocationId, promise);
    return promise;
  }

  private async destroyAllocationInner(
    allocationId: string,
    reason: string,
    options?: { readonly knownExternalRef?: string },
  ): Promise<ComputeAllocationRecord> {
    const row = selectAllocationRow(this.db.rawDb, allocationId);
    if (!row) {
      throw new ComputeAllocationError('NOT_FOUND', `Compute allocation not found: ${allocationId}`);
    }
    if (row.state === 'cleaned') {
      return rowToAllocationRecord(row);
    }

    const previousState = row.state;
    const destroyOpId = makeId('op_cdestroy');
    const teardownScope = `compute:${allocationId}:teardown:${destroyOpId}`;
    const startMs = this.now().getTime();
    const startIso = new Date(startMs).toISOString();
    const safeReason = sanitizeReason(reason) ?? 'Requested teardown';
    let externalRef = row.external_instance_ref?.trim() || options?.knownExternalRef?.trim() || null;

    // Write-ahead transition into 'cleaning' + persist any known external_instance_ref + conservative outbox BEFORE provider calls.
    this.db.transaction((raw) => {
      raw
        .prepare(
          `UPDATE compute_allocations
           SET state = 'cleaning',
               external_instance_ref = COALESCE(external_instance_ref, ?),
               updated_at = ?
           WHERE id = ?`,
        )
        .run(externalRef, startIso, allocationId);

      appendEventInTx(raw, {
        allocationId,
        fromState: previousState,
        toState: 'cleaning',
        reason: safeReason,
        operationId: destroyOpId,
        metadata: {
          driverId: row.driver_id,
          ...this.buildMeterMetadata(allocationId, startIso),
        },
        createdAt: startIso,
      });

      this.outbox.enqueueInTx(raw, {
        operationId: destroyOpId,
        orderingScope: teardownScope,
        fencingEpoch: COMPUTE_FENCING_EPOCH,
        kind: 'compute_action',
        requiresConservativeReconciliation: true,
        payloadJson: JSON.stringify({
          action: 'destroy',
          allocationId,
          driverId: row.driver_id,
          reason: safeReason,
        }),
        nowMs: startMs,
      });
    });

    this.outbox.claimNext({
      leaseOwner: this.leaseOwner,
      leaseMs: this.leaseMs,
      orderingScope: teardownScope,
      nowMs: startMs,
    });

    const finalizeCleaned = (detail: string, metadata: Readonly<Record<string, unknown>>): ComputeAllocationRecord => {
      const endMs = this.now().getTime();
      const endIso = new Date(endMs).toISOString();
      const safeDetail = sanitizeReason(detail) ?? 'Provider confirmed deterministic teardown';
      return this.db.transaction((raw) => {
        raw
          .prepare(
            `UPDATE compute_allocations
             SET state = 'cleaned', updated_at = ?
             WHERE id = ?`,
          )
          .run(endIso, allocationId);

        appendEventInTx(raw, {
          allocationId,
          fromState: 'cleaning',
          toState: 'cleaned',
          reason: safeDetail,
          operationId: destroyOpId,
          metadata: {
            ...metadata,
            ...this.buildMeterMetadata(allocationId, endIso),
          },
          createdAt: endIso,
        });

        this.outbox.markCompleted(destroyOpId, {
          expectedFencingEpoch: COMPUTE_FENCING_EPOCH,
          leaseOwner: this.leaseOwner,
          nowMs: endMs,
        });

        return rowToAllocationRecord(selectAllocationRow(raw, allocationId)!);
      });
    };

    const finalizeUncertain = (detail: string, metadata: Readonly<Record<string, unknown>>): ComputeAllocationRecord => {
      const endMs = this.now().getTime();
      const endIso = new Date(endMs).toISOString();
      const safeDetail = sanitizeReason(detail) ?? 'Teardown confirmation unavailable';
      return this.db.transaction((raw) => {
        raw
          .prepare(
            `UPDATE compute_allocations
             SET state = 'cleanup_uncertain', updated_at = ?
             WHERE id = ?`,
          )
          .run(endIso, allocationId);

        appendEventInTx(raw, {
          allocationId,
          fromState: 'cleaning',
          toState: 'cleanup_uncertain',
          reason: safeDetail,
          operationId: destroyOpId,
          metadata: {
            ...metadata,
            ...this.buildMeterMetadata(allocationId, endIso),
          },
          createdAt: endIso,
        });

        this.outbox.markUncertain(destroyOpId, safeDetail, {
          expectedFencingEpoch: COMPUTE_FENCING_EPOCH,
          leaseOwner: this.leaseOwner,
          nowMs: endMs,
        });

        return rowToAllocationRecord(selectAllocationRow(raw, allocationId)!);
      });
    };

    const entry = this.providers.get(row.driver_id);

    // BC-4: Cancel any active job on this allocation before destroying the external resource.
    const activeJob = this.activeJobs.get(allocationId);
    if (activeJob) {
      if (!activeJob.controller.signal.aborted) {
        activeJob.controller.abort(new Error(safeReason));
      }
      if (entry && typeof entry.provider.cancelJob === 'function') {
        try {
          this.rehydrateProviderIdentity(allocationId, entry);
          await this.withTimeout(
            entry.provider.cancelJob(activeJob.externalInstanceRef, activeJob.operationId, safeReason),
            this.jobCancelTimeoutMs,
            `Provider cancelJob timed out during teardown of ${allocationId}`,
          );
        } catch {
          // Proceed to provider.destroy() below.
        }
      }
      this.activeJobs.delete(allocationId);
    }

    // BC-3 / C4R-2: When external_instance_ref is missing after entering provisioning/active lifecycle,
    // query provider.findAllocationById(allocationId, { expectedIdentity, allowLostCreateRecovery: true })
    // to recover orphaned handles conservatively without adopting foreign/conflicting resources.
    if (!externalRef) {
      if (previousState === 'requested' || previousState === 'awaiting_owner_auth') {
        return finalizeCleaned('Cleaned before external provisioning occurred', { outcome: 'destroyed' });
      }

      if (entry && typeof entry.provider.findAllocationById === 'function') {
        try {
          const durableIdentity = this.rehydrateProviderIdentity(allocationId, entry);
          const found = await this.withTimeout(
            Promise.resolve(
              entry.provider.findAllocationById(allocationId, {
                ...(durableIdentity ? { expectedIdentity: durableIdentity } : {}),
                allowLostCreateRecovery: true,
              }),
            ),
            this.providerLookupTimeoutMs,
            `Provider findAllocationById timed out for ${allocationId}`,
          );
          if (found?.identityConflict === true) {
            return finalizeUncertain(
              found.error
                ? `Provider lookup detected resource identity conflict: ${found.error}`
                : 'Provider lookup detected resource identity conflict; refusing to adopt or destroy foreign/replaced resource',
              {
                outcome: 'cleanup_uncertain',
                missingExternalRef: true,
                identityConflict: true,
                ...(found.error ? { lookupError: sanitizeReason(found.error) } : {}),
              },
            );
          }
          const isConfirmedMatch = Boolean(
            found
              && (found.found === true
                || (found.found === undefined && Boolean(found.externalInstanceRef?.trim() || found.allocation?.externalInstanceRef?.trim()))),
          );
          const foundRef = isConfirmedMatch
            ? (found?.externalInstanceRef?.trim() || found?.allocation?.externalInstanceRef?.trim())
            : undefined;
          if (foundRef) {
            const recoveredIdentity = sanitizeNonSecretResourceIdentity(found?.resourceIdentity);
            let conflictDuringPersist = false;
            const persistIso = this.now().toISOString();
            this.db.transaction((raw) => {
              const existingDurable = loadDurableResourceIdentity(raw, allocationId);
              if (hasDurableIdentityConflict(existingDurable, recoveredIdentity)) {
                conflictDuringPersist = true;
                return;
              }
              raw
                .prepare(
                  `UPDATE compute_allocations
                   SET external_instance_ref = COALESCE(external_instance_ref, ?), updated_at = ?
                   WHERE id = ?`,
                )
                .run(foundRef, persistIso, allocationId);
              if (recoveredIdentity) {
                const currentRow = selectAllocationRow(raw, allocationId);
                appendEventInTx(raw, {
                  allocationId,
                  fromState: currentRow?.state ?? 'cleaning',
                  toState: currentRow?.state ?? 'cleaning',
                  reason: found?.verifiedByCreateOperation
                    ? 'Recovered externalInstanceRef and verified resource identity via create-operation custody'
                    : 'Recovered externalInstanceRef and verified resource identity via provider lookup',
                  operationId: destroyOpId,
                  metadata: {
                    recoveredExternalRef: true,
                    ...(found?.verifiedByCreateOperation ? { verifiedByCreateOperation: true } : {}),
                    resourceIdentity: recoveredIdentity,
                    ...this.buildMeterMetadata(allocationId, persistIso),
                  },
                  createdAt: persistIso,
                });
              }
            });
            if (conflictDuringPersist) {
              return finalizeUncertain(
                'Recovered provider resource identity conflicted with durable SQLite custody; refusing destroy',
                { outcome: 'cleanup_uncertain', missingExternalRef: true, identityConflict: true },
              );
            }
            externalRef = foundRef;
            this.rehydrateProviderIdentity(allocationId, entry);
          } else if (this.inFlightProvisions.has(allocationId)) {
            return finalizeUncertain(
              'Provisioning is still in flight without externalInstanceRef yet; retaining cleanup_uncertain until late teardown confirms',
              { outcome: 'cleanup_uncertain', missingExternalRef: true, provisionInFlight: true },
            );
          } else if (found?.pendingCreate === true) {
            return finalizeUncertain(
              'Provider reports an in-flight/pending create operation for allocation; retaining cleanup_uncertain until resource settles',
              { outcome: 'cleanup_uncertain', missingExternalRef: true, pendingCreate: true },
            );
          } else if (found?.found === false && found.conclusiveAbsent === true && !found.pendingCreate && !found.error) {
            return finalizeCleaned(
              'Provider lookup conclusively confirmed no external instance or pending create exists for allocation',
              { outcome: 'destroyed', reconciledAbsentByProvider: true, conclusiveAbsent: true },
            );
          } else {
            return finalizeUncertain(
              found?.error
                ? `Provider lookup failed to confirm absence of external instance: ${found.error}`
                : 'Provider lookup could not conclusively confirm absence of external instance; retaining cleanup_uncertain',
              {
                outcome: 'cleanup_uncertain',
                missingExternalRef: true,
                conclusiveAbsent: false,
                ...(found?.error ? { lookupError: sanitizeReason(found.error) } : {}),
              },
            );
          }
        } catch (error) {
          const msg = error instanceof Error ? error.message : String(error);
          return finalizeUncertain(
            `Provider lookup failed while externalInstanceRef was missing: ${msg}`,
            { outcome: 'cleanup_uncertain', missingExternalRef: true, lookupFailed: true },
          );
        }
      } else {
        return finalizeUncertain(
          'Allocation lacked externalInstanceRef after entering provisioning/active lifecycle; teardown cannot be confirmed',
          { outcome: 'cleanup_uncertain', missingExternalRef: true },
        );
      }
    }

    if (!entry) {
      return finalizeUncertain(
        `Compute provider driver '${row.driver_id}' is not registered; teardown cannot be confirmed`,
        { outcome: 'cleanup_uncertain', providerMissing: true },
      );
    }

    try {
      this.rehydrateProviderIdentity(allocationId, entry);
      const res = await entry.provider.destroy(externalRef);
      if (res.outcome === 'destroyed') {
        return finalizeCleaned(
          res.detail ?? 'Provider confirmed deterministic teardown',
          { outcome: 'destroyed' },
        );
      }

      return finalizeUncertain(
        res.detail ?? `Provider returned ${String(res.outcome)} during teardown`,
        { outcome: 'cleanup_uncertain', providerThrew: false },
      );
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return finalizeUncertain(
        `Provider destroy threw an error: ${msg}`,
        { outcome: 'cleanup_uncertain', providerThrew: true },
      );
    }
  }

  /**
   * Startup crash recovery, provider handle lookup, TTL sweep, and active-timer re-arming:
   * 1. Conservatively transitions interrupted `'submitting'` compute outbox rows to `'uncertain'`.
   * 2. Conservatively marks interrupted `'provisioning'` and `'cleaning'` allocations as `'cleanup_uncertain'`
   *    with explicit recovery audit events (NEVER fakes `'cleaned'` when teardown cannot be confirmed).
   *    For interrupted rows missing `external_instance_ref`, queries `provider.findAllocationById(allocationId)`
   *    to recover orphaned external resource handles into `compute_allocations`.
   *    When `options.retryInterruptedCleanup` is `true`, retries deterministic teardown confirmation on
   *    interrupted rows that hold a known/recovered `externalInstanceRef` (or support provider lookup).
   * 3. Cleans unprovisioned `'requested'` / `'awaiting_owner_auth'` rows that never reached provider creation.
   * 4. Sweeps expired active leases (`'ready'`, `'running'`, `'suspended'` with `expires_at <= now`) into teardown.
   * 5. Rehydrates durable conservative metering and re-arms independent TTL + live budget-metering timers.
   */
  async reconcileOnStartup(now?: Date, options?: ComputeReconcileOptions): Promise<ComputeReconciliationReport> {
    const checkDate = now ?? this.now();
    const checkIso = checkDate.toISOString();

    // C4R-2: Rehydrate durable non-secret provider resource identities for ALL non-cleaned allocations
    // BEFORE any lookup, sweep, or retry cleanup runs.
    const nonCleanedRows = this.db.rawDb
      .prepare(
        `SELECT id, driver_id FROM compute_allocations
         WHERE state IN ('ready', 'running', 'suspended', 'provisioning', 'cleaning', 'cleanup_uncertain')
         ORDER BY created_at ASC`,
      )
      .all() as Array<{ id: string; driver_id: string }>;
    for (const nonCleaned of nonCleanedRows) {
      const entry = this.providers.get(nonCleaned.driver_id);
      if (entry) {
        this.rehydrateProviderIdentity(nonCleaned.id, entry);
      }
    }

    const interruptedMarkedUncertainIds: string[] = [];
    const interruptedCleaningRetryCandidates: string[] = [];
    const interruptedMissingRefRows: Array<{ readonly id: string; readonly driverId: string; readonly prevState: ComputeAllocationState }> = [];
    const unprovisionedCleanedIds: string[] = [];
    let outboxMarkedUncertainCount = 0;

    const { expiredActiveIds, survivingActiveRows } = this.db.transaction((raw) => {
      const outboxRes = raw
        .prepare(
          `UPDATE outbox
           SET state = 'uncertain', lease_owner = NULL, lease_until = NULL,
               error = COALESCE(error, 'Process restarted while compute_action was submitting'),
               updated_at = ?
           WHERE kind = 'compute_action' AND state = 'submitting'`,
        )
        .run(checkIso);
      outboxMarkedUncertainCount = Number(outboxRes.changes);

      const interruptedRows = raw
        .prepare(
          `SELECT ${SELECT_ALLOCATION_COLS} FROM compute_allocations
           WHERE state IN ('provisioning', 'cleaning')
           ORDER BY created_at ASC`,
        )
        .all() as unknown as ComputeAllocationRow[];

      for (const row of interruptedRows) {
        const prevState = row.state;
        raw
          .prepare(
            `UPDATE compute_allocations
             SET state = 'cleanup_uncertain', updated_at = ?
             WHERE id = ? AND state = ?`,
          )
          .run(checkIso, row.id, prevState);

        appendEventInTx(raw, {
          allocationId: row.id,
          fromState: prevState,
          toState: 'cleanup_uncertain',
          reason: `Startup recovery: process restarted while allocation was '${prevState}'; teardown cannot be confirmed (cleanup uncertain)`,
          metadata: { recovery: true, interruptedState: prevState, displayState: 'cleanup uncertain' },
          createdAt: checkIso,
        });
        interruptedMarkedUncertainIds.push(row.id);
        if (row.external_instance_ref) {
          if (prevState === 'cleaning' || prevState === 'provisioning') {
            interruptedCleaningRetryCandidates.push(row.id);
          }
        } else {
          interruptedMissingRefRows.push({ id: row.id, driverId: row.driver_id, prevState });
        }
      }

      const unprovisionedRows = raw
        .prepare(
          `SELECT ${SELECT_ALLOCATION_COLS} FROM compute_allocations
           WHERE state IN ('requested', 'awaiting_owner_auth')
             AND external_instance_ref IS NULL
           ORDER BY created_at ASC`,
        )
        .all() as unknown as ComputeAllocationRow[];

      for (const row of unprovisionedRows) {
        raw
          .prepare(
            `UPDATE compute_allocations
             SET state = 'cleaned', updated_at = ?
             WHERE id = ? AND state = ?`,
          )
          .run(checkIso, row.id, row.state);

        appendEventInTx(raw, {
          allocationId: row.id,
          fromState: row.state,
          toState: 'cleaned',
          reason: 'Startup recovery: lease interrupted before provider provisioning',
          metadata: { recovery: true, interruptedState: row.state },
          createdAt: checkIso,
        });
        unprovisionedCleanedIds.push(row.id);
      }

      const expiredRows = raw
        .prepare(
          `SELECT id FROM compute_allocations
           WHERE state IN ('ready', 'running', 'suspended')
             AND expires_at <= ?
           ORDER BY expires_at ASC`,
        )
        .all(checkIso) as Array<{ id: string }>;

      const survivingRows = raw
        .prepare(
          `SELECT ${SELECT_ALLOCATION_COLS} FROM compute_allocations
           WHERE state IN ('ready', 'running', 'suspended')
             AND expires_at > ?
           ORDER BY expires_at ASC`,
        )
        .all(checkIso) as unknown as ComputeAllocationRow[];

      return {
        expiredActiveIds: expiredRows.map((r) => r.id),
        survivingActiveRows: survivingRows,
      };
    });

    // BC-3 / C4R-2: Reconcile missing external_instance_ref on interrupted provisioning/cleaning rows via provider.findAllocationById().
    for (const missing of interruptedMissingRefRows) {
      const entry = this.providers.get(missing.driverId);
      if (entry && typeof entry.provider.findAllocationById === 'function') {
        try {
          const durableIdentity = this.rehydrateProviderIdentity(missing.id, entry);
          const found = await this.withTimeout(
            Promise.resolve(
              entry.provider.findAllocationById(missing.id, {
                ...(durableIdentity ? { expectedIdentity: durableIdentity } : {}),
                allowLostCreateRecovery: true,
              }),
            ),
            this.providerLookupTimeoutMs,
            `Startup findAllocationById timed out for ${missing.id}`,
          );
          if (found?.identityConflict === true) {
            this.db.transaction((raw) => {
              appendEventInTx(raw, {
                allocationId: missing.id,
                fromState: 'cleanup_uncertain',
                toState: 'cleanup_uncertain',
                reason: found.error
                  ? `Startup lookup detected resource identity conflict: ${found.error}`
                  : 'Startup lookup detected resource identity conflict; retaining cleanup_uncertain without destroy',
                metadata: {
                  recovery: true,
                  identityConflict: true,
                  ...(found.error ? { lookupError: sanitizeReason(found.error) } : {}),
                },
                createdAt: checkIso,
              });
            });
            continue;
          }
          const isConfirmedMatch = Boolean(
            found
              && (found.found === true
                || (found.found === undefined && Boolean(found.externalInstanceRef?.trim() || found.allocation?.externalInstanceRef?.trim()))),
          );
          const foundRef = isConfirmedMatch
            ? (found?.externalInstanceRef?.trim() || found?.allocation?.externalInstanceRef?.trim())
            : undefined;
          if (foundRef) {
            const recoveredIdentity = sanitizeNonSecretResourceIdentity(found?.resourceIdentity);
            let conflictDuringPersist = false;
            this.db.transaction((raw) => {
              const existingDurable = loadDurableResourceIdentity(raw, missing.id);
              if (hasDurableIdentityConflict(existingDurable, recoveredIdentity)) {
                conflictDuringPersist = true;
                appendEventInTx(raw, {
                  allocationId: missing.id,
                  fromState: 'cleanup_uncertain',
                  toState: 'cleanup_uncertain',
                  reason: 'Startup recovered resource identity conflicted with durable SQLite custody; retaining cleanup_uncertain without destroy',
                  metadata: {
                    recovery: true,
                    identityConflict: true,
                  },
                  createdAt: checkIso,
                });
                return;
              }
              raw
                .prepare(
                  `UPDATE compute_allocations
                   SET external_instance_ref = COALESCE(external_instance_ref, ?), updated_at = ?
                   WHERE id = ?`,
                )
                .run(foundRef, checkIso, missing.id);
              if (recoveredIdentity) {
                appendEventInTx(raw, {
                  allocationId: missing.id,
                  fromState: 'cleanup_uncertain',
                  toState: 'cleanup_uncertain',
                  reason: found?.verifiedByCreateOperation
                    ? 'Startup recovered externalInstanceRef and verified resource identity via create-operation custody'
                    : 'Startup recovered externalInstanceRef and verified resource identity via provider lookup',
                  metadata: {
                    recovery: true,
                    recoveredExternalRef: true,
                    ...(found?.verifiedByCreateOperation ? { verifiedByCreateOperation: true } : {}),
                    resourceIdentity: recoveredIdentity,
                  },
                  createdAt: checkIso,
                });
              }
            });
            if (conflictDuringPersist) {
              continue;
            }
            this.rehydrateProviderIdentity(missing.id, entry);
            if (!interruptedCleaningRetryCandidates.includes(missing.id)) {
              interruptedCleaningRetryCandidates.push(missing.id);
            }
          } else if (options?.retryInterruptedCleanup === true && !interruptedCleaningRetryCandidates.includes(missing.id)) {
            interruptedCleaningRetryCandidates.push(missing.id);
          }
        } catch {
          // Keep conservative cleanup_uncertain when provider lookup fails.
        }
      }
    }

    const interruptedCleanedIds: string[] = [];
    if (options?.retryInterruptedCleanup === true) {
      for (const allocationId of interruptedCleaningRetryCandidates) {
        const retried = await this.destroyAllocation(
          allocationId,
          'Startup reconciliation: retrying interrupted cleanup for confirmation',
        );
        if (retried.state === 'cleaned') {
          interruptedCleanedIds.push(allocationId);
        }
      }
    }

    const expiredCleanedIds: string[] = [];
    const expiredUncertainIds: string[] = [];

    for (const allocationId of expiredActiveIds) {
      const finalRecord = await this.destroyAllocation(allocationId, 'Lease TTL expired; swept during startup reconciliation');
      if (finalRecord.state === 'cleaned') {
        expiredCleanedIds.push(allocationId);
      } else {
        expiredUncertainIds.push(allocationId);
      }
    }

    const rearmedTimerIds: string[] = [];
    for (const row of survivingActiveRows) {
      this.resolveRateForRow(row);
      const expiresAtMs = Date.parse(row.expires_at);
      if (Number.isFinite(expiresAtMs) && this.enableTimers && !this.disposed) {
        this.armLifecycleTimers(row.id, expiresAtMs);
        rearmedTimerIds.push(row.id);
      }
    }

    return {
      checkedAt: checkIso,
      expiredSweptCount: expiredActiveIds.length,
      expiredCleanedIds,
      expiredUncertainIds,
      interruptedMarkedUncertainIds,
      interruptedCleanedIds,
      unprovisionedCleanedIds,
      rearmedTimerIds,
      outboxMarkedUncertainCount,
    };
  }

  getAllocation(allocationId: string): ComputeAllocationRecord | undefined {
    const row = selectAllocationRow(this.db.rawDb, allocationId);
    return row ? rowToAllocationRecord(row) : undefined;
  }

  listAllocations(limit = 25): ComputeAllocationSummaryItem[] {
    const safeLimit = Math.max(1, Math.min(100, Math.floor(Number.isFinite(limit) ? limit : 25)));
    const rows = this.db.rawDb
      .prepare(
        `SELECT ${SELECT_ALLOCATION_COLS} FROM compute_allocations
         ORDER BY updated_at DESC, created_at DESC, rowid DESC
         LIMIT ?`,
      )
      .all(safeLimit) as unknown as ComputeAllocationRow[];
    return rows.map(rowToSummaryItem);
  }

  /** Usage is a passive reader. In particular, meterAllocation can contact a driver and persist a reading. */
  recordedUsage() {
    const last = this.db.rawDb.prepare(
      // A state transition after metering can have unrelated metadata. Inspect a bounded tail.
      `SELECT metadata_json FROM (
        SELECT metadata_json FROM compute_allocation_events WHERE allocation_id = ?
        ORDER BY created_at DESC, rowid DESC LIMIT 64
      ) WHERE instr(metadata_json, '"lastMeteredAt"') > 0 LIMIT 1`,
    );
    return this.listAllocations(100).flatMap(row => {
      const event = last.get(row.id) as { metadata_json: string } | undefined;
      if (!event) return [];
      try {
        const m = JSON.parse(event.metadata_json) as Record<string, unknown>;
        if (m.billingBasis !== 'estimated_rate_with_hard_duration_cap' ||
            typeof m.lastMeteredAt !== 'string' || !Number.isFinite(Date.parse(m.lastMeteredAt)) ||
            typeof m.highWaterUsd !== 'number' || !Number.isFinite(m.highWaterUsd) || m.highWaterUsd < 0) return [];
        const end = Date.parse(m.lastMeteredAt);
        const elapsedSeconds = typeof m.startedAtMs === 'number' && m.startedAtMs > 0 && m.startedAtMs <= end
          ? Math.floor((end - m.startedAtMs) / 1000) : undefined;
        const hourlyUsd = typeof m.estimatedUsdPerHour === 'number' && Number.isFinite(m.estimatedUsdPerHour) && m.estimatedUsdPerHour >= 0
          ? m.estimatedUsdPerHour : undefined;
        return [{ id: row.id, projectId: row.projectId, driver: row.driverId, amount: m.highWaterUsd, elapsedSeconds, hourlyUsd,
          basis: m.billingBasis, at: m.lastMeteredAt, uncertain: m.meterUncertain === true }];
      } catch { return []; }
    });
  }

  getEvents(allocationId: string): ComputeAllocationEventRecord[] {
    const rows = this.db.rawDb
      .prepare(
        `SELECT id, allocation_id, from_state, to_state, reason, operation_id, metadata_json, created_at
         FROM compute_allocation_events
         WHERE allocation_id = ?
         ORDER BY created_at ASC, rowid ASC`,
      )
      .all(allocationId) as unknown as ComputeAllocationEventRow[];
    return rows.map(rowToEventRecord);
  }

  getStatusSummary(): ComputeStatusSummary {
    const activePlaceholders = ACTIVE_STATES.map(() => '?').join(', ');
    const activeRow = this.db.rawDb
      .prepare(`SELECT COUNT(*) AS count FROM compute_allocations WHERE state IN (${activePlaceholders})`)
      .get(...ACTIVE_STATES) as { count: number };
    const uncertainRow = this.db.rawDb
      .prepare("SELECT COUNT(*) AS count FROM compute_allocations WHERE state = 'cleanup_uncertain'")
      .get() as { count: number };
    const totalRow = this.db.rawDb
      .prepare('SELECT COUNT(*) AS count FROM compute_allocations')
      .get() as { count: number };

    const registeredDrivers = [...this.providers.keys()].sort();
    return {
      enabled: this.enabled,
      active: this.enabled && registeredDrivers.length > 0,
      routing: this.enabled ? 'fixture-foundation' : 'off',
      registeredDrivers,
      activeCount: Number(activeRow.count),
      cleanupUncertainCount: Number(uncertainRow.count),
      totalCount: Number(totalRow.count),
      remoteInfraDeployed: false,
    };
  }

  getOverviewSnapshot(limit = 25): NativeWorkspaceOverviewSnapshot['compute'] {
    const status = this.getStatusSummary();
    return {
      enabled: status.enabled,
      providers: this.listCachedProviderCapabilities(),
      allocations: this.listAllocations(limit),
      cleanupUncertainCount: status.cleanupUncertainCount,
      remoteInfraDeployed: false,
    };
  }
}
