import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import type {
  ComputeAllocationLookupResult,
  ComputeAllocationProvider,
  ComputeCostEstimate,
  ComputeDestroyOutcome,
  ComputeJobBundleSpec,
  ComputeLeaseRequest,
  ComputeProviderCapabilities,
  ComputeUsageSample,
} from '../../../shared/native-architecture-contracts.js';
import {
  assertSafeComputeRelativePath,
  assertZeroCredentialMountOrEnv,
  ComputeAllocationError,
  type ComputeCredentialGuardRoots,
} from '../manager.js';

export interface DockerCommandResult {
  readonly exitCode: number;
  readonly stdout: string;
  readonly stderr: string;
}

export interface DockerCommandOptions {
  readonly timeoutMs?: number;
  readonly signal?: AbortSignal;
  readonly env?: Readonly<Record<string, string>>;
  readonly stdin?: string | Buffer;
}

export type DockerCommandRunner = (
  binary: string,
  args: readonly string[],
  options?: DockerCommandOptions,
) => Promise<DockerCommandResult>;

/**
 * Runtime-compatible bundle file entry supporting inline staged content (`contentBase64` or `contentUtf8`)
 * without requiring changes to `shared/native-architecture-contracts.ts`.
 */
export interface ComputeStagedBundleFile {
  readonly relativePath: string;
  readonly sha256: string;
  readonly sizeBytes: number;
  readonly contentBase64?: string;
  readonly contentUtf8?: string;
}

export interface DockerCancelJobResult {
  readonly cancelled: boolean;
  readonly allocationReusable: boolean;
  readonly detail?: string;
}

export type DockerAllocationLookupResult = ComputeAllocationLookupResult;

export interface DockerComputeProviderOptions {
  readonly driverId?: string;
  readonly displayName?: string;
  /** Explicit absolute path to the `docker` executable (optional; resolved safely from PATH / standard install dirs if omitted). */
  readonly dockerBinary?: string;
  /**
   * Explicit owner-approved local Docker daemon endpoint ONLY:
   * - Windows named pipe: `npipe:////./pipe/docker_engine*`
   * - Unix socket: `unix:///var/run/docker.sock` or `unix:///run/docker.sock`
   * Remote endpoints (`tcp://`, `ssh://`, `http://`, `https://`) and ambient `DOCKER_HOST` are refused.
   */
  readonly localDaemonEndpoint?: string;
  /**
   * Explicit owner-approved local Docker CLI context name whose inspected endpoint MUST resolve to a local
   * Windows named pipe (`npipe:////./pipe/docker_engine*`) or local Unix socket (`unix:///var/run/docker.sock` / `unix:///run/docker.sock`).
   */
  readonly dockerContext?: string;
  /** Default immutable digest-pinned container image reference (`<repo>@sha256:<64-hex>`). */
  readonly defaultImage?: string;
  /** Explicit owner-approved set of immutable digest-pinned container image references (`<repo>@sha256:<64-hex>`). */
  readonly allowedImages?: readonly string[];
  /** Container memory cap passed to `--memory` (default `'2g'`). */
  readonly memoryLimit?: string;
  /** Container CPU cap passed to `--cpus` (default `'2'`). */
  readonly cpuLimit?: string;
  /** Container PID limit passed to `--pids-limit` (default `256`). */
  readonly pidsLimit?: number;
  /** Maximum permitted lease TTL in seconds (default `3600`). */
  readonly maxTtlSeconds?: number;
  /** Protected credential/vault/dataDir roots enforced on mounts, env, and job args. */
  readonly guardRoots?: ComputeCredentialGuardRoots;
  /** Injectable async command runner (used in tests so ZERO real Docker processes launch). */
  readonly runner?: DockerCommandRunner;
  /** When `true` (default), `estimateCostAndAvailability` probes `docker version` via `runner`. */
  readonly checkDaemonAvailability?: boolean;
  /** When set, the driver stays truthfully unavailable with explicit owner-config guidance and makes ZERO Docker calls. */
  readonly disabledReason?: string;
  readonly now?: () => Date;
}

const SAFE_REPO_PART_PATTERN = /^(?:[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?(?::[0-9]{1,5})?\/)*[a-z0-9](?:[a-z0-9._-]*[a-z0-9])?(?::[A-Za-z0-9_][A-Za-z0-9._-]{0,127})?$/i;
const STRICT_SHA256_DIGEST_PATTERN = /^sha256:[a-f0-9]{64}$/;
const LOCAL_DOCKER_NPIPE_PATTERN = /^npipe:\/\/\/\/\.\/pipe\/docker_engine(?:[A-Za-z0-9._-]{0,64})?$/i;
const LOCAL_DOCKER_UNIX_PATTERN = /^unix:\/\/\/(?:var\/run|run)\/docker\.sock$/;
const SAFE_DOCKER_CONTEXT_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const SAFE_MEMORY_PATTERN = /^[1-9][0-9]{0,5}[kmgKMG]?$/;
const SAFE_CPUS_PATTERN = /^(?:[0-9]+(?:\.[0-9]+)?)$/;
const SAFE_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const CONTAINER_NOT_FOUND_PATTERN = /no such (?:container|object)|not found/i;
const DEFAULT_MAX_OUTPUT_BYTES = 2 * 1024 * 1024;
const DEFAULT_CLI_TIMEOUT_MS = 15_000;
const MAX_COLLECTED_ARTIFACTS = 256;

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

function sanitizeContainerSuffix(allocationId: string): string {
  const cleaned = allocationId.toLowerCase().replace(/[^a-z0-9_.-]+/g, '-').replace(/^-+|-+$/g, '');
  return (cleaned || 'alloc').slice(0, 48);
}

/**
 * Enforces immutable `@sha256:<64-hex>` digest pinning for Docker container images.
 * Rejects `:latest` and ALL mutable tags without an immutable `@sha256:<64-hex>` digest
 * (`alpine:3.20`, `ubuntu:24.04`, `node:22`, untagged names, malformed digests).
 */
export function validatePinnedImage(rawImage: string): string {
  if (typeof rawImage !== 'string') {
    throw new ComputeAllocationError('INVALID_INPUT', 'Docker image reference must be a string');
  }
  const image = rawImage.trim();
  if (!image || image.startsWith('-') || image.length > 320 || /[\0\r\n\s]/.test(image)) {
    throw new ComputeAllocationError('INVALID_INPUT', `Invalid Docker image reference: ${String(rawImage)}`);
  }
  const atIdx = image.indexOf('@');
  if (atIdx <= 0 || image.indexOf('@', atIdx + 1) !== -1) {
    throw new ComputeAllocationError(
      'INVALID_INPUT',
      `Mutable or unpinned Docker image '${image}' is refused; require full immutable digest reference <repo>@sha256:<64-hex>`,
    );
  }
  const repoPart = image.slice(0, atIdx);
  const digestPart = image.slice(atIdx + 1);
  if (/:latest$/i.test(repoPart)) {
    throw new ComputeAllocationError(
      'INVALID_INPUT',
      `Mutable :latest Docker image tag '${image}' is refused; pin an immutable <repo>@sha256:<64-hex> digest`,
    );
  }
  if (repoPart.includes('..') || !SAFE_REPO_PART_PATTERN.test(repoPart)) {
    throw new ComputeAllocationError('INVALID_INPUT', `Invalid Docker image repository reference: ${repoPart}`);
  }
  if (!STRICT_SHA256_DIGEST_PATTERN.test(digestPart)) {
    throw new ComputeAllocationError(
      'INVALID_INPUT',
      `Invalid Docker image digest '${digestPart}'; require immutable @sha256:<64-lowercase-hex>`,
    );
  }
  return image;
}

/**
 * Validates that a Docker daemon endpoint points strictly to an approved local daemon pipe or Unix socket.
 * Refuses `tcp://`, `ssh://`, `http://`, `https://`, remote UNC pipes, or arbitrary host sockets.
 */
export function validateLocalDockerEndpoint(rawEndpoint: string): string {
  if (typeof rawEndpoint !== 'string') {
    throw new ComputeAllocationError('INVALID_INPUT', 'Docker daemon endpoint must be a string');
  }
  const endpoint = rawEndpoint.trim();
  if (!endpoint || /[\0\r\n\s?#]/.test(endpoint) || endpoint.includes('..')) {
    throw new ComputeAllocationError('INVALID_INPUT', `Invalid local Docker daemon endpoint: ${String(rawEndpoint)}`);
  }
  if (/^(?:tcp|ssh|http|https|fd):\/\//i.test(endpoint)) {
    throw new ComputeAllocationError(
      'INVALID_INPUT',
      `Refusing remote or network Docker daemon endpoint '${endpoint}'; only local Windows named pipe or local Unix socket is permitted`,
    );
  }
  if (!LOCAL_DOCKER_NPIPE_PATTERN.test(endpoint) && !LOCAL_DOCKER_UNIX_PATTERN.test(endpoint)) {
    throw new ComputeAllocationError(
      'INVALID_INPUT',
      `Refusing non-local Docker daemon endpoint '${endpoint}'; expected npipe:////./pipe/docker_engine*, unix:///var/run/docker.sock, or unix:///run/docker.sock`,
    );
  }
  return endpoint;
}

/**
 * Validates a Docker CLI context name before inspecting its endpoint for local-only compliance.
 */
export function validateDockerContextName(rawContext: string): string {
  if (typeof rawContext !== 'string') {
    throw new ComputeAllocationError('INVALID_INPUT', 'Docker context name must be a string');
  }
  const ctx = rawContext.trim();
  if (!ctx || ctx.includes('..') || !SAFE_DOCKER_CONTEXT_PATTERN.test(ctx)) {
    throw new ComputeAllocationError(
      'INVALID_INPUT',
      `Invalid Docker context name '${String(rawContext)}'; expected a simple local context identifier`,
    );
  }
  return ctx;
}

function validateContainerRef(ref: string): string {
  const trimmed = ref.trim();
  if (!trimmed || trimmed.startsWith('-') || !/^[A-Za-z0-9][A-Za-z0-9_.:-]{0,127}$/.test(trimmed)) {
    throw new ComputeAllocationError('INVALID_INPUT', `Invalid Docker container reference: ${String(ref)}`);
  }
  return trimmed;
}

function validateSafeArgToken(value: string, label: string): string {
  if (typeof value !== 'string' || /[\0\r\n]/.test(value)) {
    throw new ComputeAllocationError('INVALID_INPUT', `${label} contains illegal control characters`);
  }
  return value;
}

function decodeStrictBase64(value: string, label: string): Buffer {
  if (typeof value !== 'string') {
    throw new ComputeAllocationError('INVALID_INPUT', `${label} must be a base64 string`);
  }
  const compact = value.replace(/\s+/g, '');
  if (compact.length > 0 && !BASE64_PATTERN.test(compact)) {
    throw new ComputeAllocationError('INVALID_INPUT', `${label} contains malformed base64`);
  }
  return Buffer.from(compact, 'base64');
}

function inferMediaTypeFromPath(relativePath: string): string {
  const lower = relativePath.toLowerCase();
  if (lower.endsWith('.json')) return 'application/json';
  if (lower.endsWith('.txt') || lower.endsWith('.log') || lower.endsWith('.md') || lower.endsWith('.sh')) return 'text/plain';
  if (lower.endsWith('.csv')) return 'text/csv';
  if (lower.endsWith('.png')) return 'image/png';
  if (lower.endsWith('.jpg') || lower.endsWith('.jpeg')) return 'image/jpeg';
  if (lower.endsWith('.webp')) return 'image/webp';
  if (lower.endsWith('.mp4')) return 'video/mp4';
  if (lower.endsWith('.tar.gz') || lower.endsWith('.tgz')) return 'application/gzip';
  if (lower.endsWith('.zip')) return 'application/zip';
  return 'application/octet-stream';
}

function buildMinimalSanitizedDockerEnv(localDaemonEndpoint?: string): Record<string, string> {
  // Explicitly omit ambient DOCKER_HOST / DOCKER_CONTEXT / DOCKER_CONFIG / DOCKER_CERT_PATH / DOCKER_TLS_VERIFY
  // so host environment variables can NEVER hijack the Docker CLI toward a remote or unauthorized daemon.
  const base: Record<string, string> = {
    PATH: process.env.PATH ?? process.env.Path ?? '',
    SystemRoot: process.env.SystemRoot ?? '',
    TEMP: process.env.TEMP ?? '',
    TMP: process.env.TMP ?? '',
  };
  if (localDaemonEndpoint) {
    base.DOCKER_HOST = validateLocalDockerEndpoint(localDaemonEndpoint);
  }
  return base;
}

/**
 * Resolves the `docker` CLI binary to an absolute filesystem path without invoking any shell
 * or synchronous subprocess API (honoring M1/L2 bare-executable hardening).
 */
export function resolveDockerBinary(explicitPath?: string): string | undefined {
  if (explicitPath?.trim()) {
    const candidate = path.resolve(explicitPath.trim());
    return candidate;
  }

  const exeName = process.platform === 'win32' ? 'docker.exe' : 'docker';
  const pathEnv = process.env.PATH ?? process.env.Path ?? '';
  const dirs = pathEnv.split(path.delimiter).map((d) => d.trim()).filter(Boolean);

  for (const dir of dirs) {
    const candidate = path.join(dir, exeName);
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return path.resolve(candidate);
      }
    } catch {
      // Ignore unreadable PATH directory.
    }
  }

  const standardCandidates = process.platform === 'win32'
    ? [
        path.join(process.env.ProgramFiles ?? 'C:\\Program Files', 'Docker', 'Docker', 'resources', 'bin', 'docker.exe'),
      ]
    : ['/usr/bin/docker', '/usr/local/bin/docker', '/opt/homebrew/bin/docker'];

  for (const candidate of standardCandidates) {
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
        return path.resolve(candidate);
      }
    } catch {
      // Ignore missing standard install path.
    }
  }

  return undefined;
}

/**
 * Default async `execFile` runner (async-only, `shell: false`, `windowsHide: true`).
 * Never forwards ambient `process.env.DOCKER_HOST` or `process.env.DOCKER_CONTEXT`;
 * any explicit `DOCKER_HOST` in `options.env` or `runnerOptions.localDaemonEndpoint` is strictly
 * validated as a local Windows named pipe or local Unix socket.
 */
export function createAsyncDockerExecRunner(
  runnerOptions?: { readonly localDaemonEndpoint?: string; readonly dockerContext?: string },
): DockerCommandRunner {
  const validatedEndpoint = runnerOptions?.localDaemonEndpoint
    ? validateLocalDockerEndpoint(runnerOptions.localDaemonEndpoint)
    : undefined;
  const validatedContext = runnerOptions?.dockerContext
    ? validateDockerContextName(runnerOptions.dockerContext)
    : undefined;
  if (validatedEndpoint && validatedContext) {
    throw new ComputeAllocationError(
      'INVALID_INPUT',
      'Specify at most one of localDaemonEndpoint or dockerContext on createAsyncDockerExecRunner',
    );
  }

  return (binary, args, options) =>
    new Promise<DockerCommandResult>((resolve, reject) => {
      if (!path.isAbsolute(binary)) {
        reject(new Error(`Docker binary path must be absolute, got: ${binary}`));
        return;
      }

      let childEnv: Record<string, string>;
      try {
        if (options?.env) {
          childEnv = { ...options.env };
          delete childEnv.DOCKER_TLS_VERIFY;
          delete childEnv.DOCKER_CERT_PATH;
          delete childEnv.DOCKER_CONFIG;
          if (childEnv.DOCKER_HOST !== undefined && childEnv.DOCKER_HOST.trim() !== '') {
            childEnv.DOCKER_HOST = validateLocalDockerEndpoint(childEnv.DOCKER_HOST);
          } else {
            delete childEnv.DOCKER_HOST;
          }
          if (childEnv.DOCKER_CONTEXT !== undefined && childEnv.DOCKER_CONTEXT.trim() !== '') {
            childEnv.DOCKER_CONTEXT = validateDockerContextName(childEnv.DOCKER_CONTEXT);
          } else {
            delete childEnv.DOCKER_CONTEXT;
          }
        } else {
          childEnv = buildMinimalSanitizedDockerEnv(validatedContext ? undefined : validatedEndpoint);
          if (validatedContext) {
            childEnv.DOCKER_CONTEXT = validatedContext;
          }
        }
      } catch (err) {
        reject(err);
        return;
      }

      const child = execFile(
        binary,
        [...args],
        {
          shell: false,
          windowsHide: true,
          timeout: options?.timeoutMs ?? DEFAULT_CLI_TIMEOUT_MS,
          maxBuffer: DEFAULT_MAX_OUTPUT_BYTES,
          signal: options?.signal,
          env: childEnv,
        },
        (error, stdout, stderr) => {
          const outText = typeof stdout === 'string' ? stdout : String(stdout ?? '');
          const errText = typeof stderr === 'string' ? stderr : String(stderr ?? '');
          if (!error) {
            resolve({ exitCode: 0, stdout: outText, stderr: errText });
            return;
          }
          const errObj = error as NodeJS.ErrnoException & { code?: number | string; killed?: boolean };
          if (typeof errObj.code === 'number') {
            resolve({ exitCode: errObj.code, stdout: outText, stderr: errText });
            return;
          }
          reject(error);
        },
      );
      if (options?.stdin !== undefined) {
        child.stdin?.end(options.stdin);
      } else {
        child.stdin?.end();
      }
    });
}

/**
 * Hardened real local Docker Engine compute driver (`R14` / `C2R-3`, WP-7).
 *
 * Security & custody invariants:
 * - Uses async `execFile` ONLY with resolved absolute Docker binary (`shell: false`, async-only).
 * - Never inherits ambient `DOCKER_HOST` or `DOCKER_CONTEXT`; optional `localDaemonEndpoint` / `dockerContext`
 *   are strictly restricted to local Windows named pipes (`npipe:////./pipe/docker_engine*`) or local Unix sockets
 *   (`unix:///var/run/docker.sock`, `unix:///run/docker.sock`).
 * - Requires immutable `<repo>@sha256:<64-hex>` image digest pinning and passes `--pull=never`.
 * - Overrides `--entrypoint /bin/sh` with controlled PID 1 deadline watchdog (`-c 'exec timeout -k 5 <ttl> sleep <ttl>'`)
 *   so an image's `ENTRYPOINT` cannot defeat lease TTL semantics.
 * - Enforces `--network=none`, `--memory`, `--cpus`, `--pids-limit`, `--read-only`, `--cap-drop=ALL`,
 *   `--security-opt no-new-privileges:true`, isolated tmpfs `/workspace/in` and `/workspace/out`, and
 *   `ambient_credentials_mounted=0` re-validated at BOTH `provision()` and `submitJob()` time.
 * - Stages every file in `bundle.files` into `/workspace/in/` via base64 stdin `docker exec -i`, runs commands
 *   inside `/workspace/in`, and collects real files from `/workspace/out/` with host-computed SHA-256 digests.
 * - Removes container + owned volumes via `docker rm -f -v` AND verifies absence via `docker inspect` before
 *   reporting `'destroyed'` (container exit alone is NEVER treated as destroyed).
 */
export class DockerComputeProvider implements ComputeAllocationProvider {
  readonly driverId: string;
  private readonly displayName: string;
  private readonly explicitBinary?: string;
  private readonly localDaemonEndpoint?: string;
  private readonly dockerContext?: string;
  private readonly defaultImage?: string;
  private readonly allowedImages: ReadonlySet<string>;
  private readonly allowedImagesList: readonly string[];
  private readonly memoryLimit: string;
  private readonly cpuLimit: string;
  private readonly pidsLimit: number;
  private readonly maxTtlSeconds: number;
  private readonly guardRoots?: ComputeCredentialGuardRoots;
  private readonly runner: DockerCommandRunner;
  private readonly checkDaemonAvailability: boolean;
  private readonly disabledReason?: string;
  private readonly now: () => Date;
  private pinnedDaemonEndpoint?: string;
  private readonly activeJobs = new Map<string, AbortController>();
  private readonly provisionedMountsByRef = new Map<string, readonly string[]>();

  constructor(options: DockerComputeProviderOptions = {}) {
    const driverId = (options.driverId ?? 'docker-local').trim();
    if (isForbiddenDriverId(driverId)) {
      throw new ComputeAllocationError(
        'PROVIDER_BANNED',
        `Invalid or disallowed Docker compute driverId: ${String(options.driverId)}`,
      );
    }
    if (options.localDaemonEndpoint && options.dockerContext) {
      throw new ComputeAllocationError(
        'INVALID_INPUT',
        'Specify at most one of localDaemonEndpoint or dockerContext on DockerComputeProvider',
      );
    }
    const localDaemonEndpoint = options.localDaemonEndpoint !== undefined
      ? validateLocalDockerEndpoint(options.localDaemonEndpoint)
      : undefined;
    const dockerContext = options.dockerContext !== undefined
      ? validateDockerContextName(options.dockerContext)
      : undefined;

    const defaultImage = options.defaultImage ? validatePinnedImage(options.defaultImage) : undefined;
    const validatedAllowed: string[] = [];
    if (options.allowedImages && options.allowedImages.length > 0) {
      const seen = new Set<string>();
      for (const rawImg of options.allowedImages) {
        const pinned = validatePinnedImage(rawImg);
        if (!seen.has(pinned)) {
          seen.add(pinned);
          validatedAllowed.push(pinned);
        }
      }
      if (defaultImage && !seen.has(defaultImage)) {
        throw new ComputeAllocationError(
          'INVALID_INPUT',
          `Docker defaultImage '${defaultImage}' is not in owner-approved allowedImages`,
        );
      }
    } else if (defaultImage) {
      validatedAllowed.push(defaultImage);
    }

    const memoryLimit = (options.memoryLimit ?? '2g').trim();
    if (!SAFE_MEMORY_PATTERN.test(memoryLimit)) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid Docker memoryLimit: ${memoryLimit}`);
    }
    const cpuLimit = (options.cpuLimit ?? '2').trim();
    if (!SAFE_CPUS_PATTERN.test(cpuLimit) || Number(cpuLimit) <= 0) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid Docker cpuLimit: ${cpuLimit}`);
    }
    const pidsLimit = options.pidsLimit ?? 256;
    if (!Number.isInteger(pidsLimit) || pidsLimit < 16 || pidsLimit > 4096) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid Docker pidsLimit: ${String(pidsLimit)}`);
    }
    const maxTtlSeconds = options.maxTtlSeconds ?? 3600;
    if (!Number.isInteger(maxTtlSeconds) || maxTtlSeconds < 1 || maxTtlSeconds > 86_400) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid Docker maxTtlSeconds: ${String(maxTtlSeconds)}`);
    }

    this.driverId = driverId;
    this.displayName = options.displayName ?? 'Local Docker Engine';
    this.explicitBinary = options.dockerBinary?.trim() || undefined;
    this.localDaemonEndpoint = localDaemonEndpoint;
    this.pinnedDaemonEndpoint = localDaemonEndpoint;
    this.dockerContext = dockerContext;
    this.defaultImage = defaultImage;
    this.allowedImages = new Set(validatedAllowed);
    this.allowedImagesList = Object.freeze([...validatedAllowed]);
    this.memoryLimit = memoryLimit;
    this.cpuLimit = cpuLimit;
    this.pidsLimit = pidsLimit;
    this.maxTtlSeconds = maxTtlSeconds;
    this.guardRoots = options.guardRoots;
    this.runner = options.runner ?? createAsyncDockerExecRunner({
      ...(localDaemonEndpoint ? { localDaemonEndpoint } : {}),
    });
    this.checkDaemonAvailability = options.checkDaemonAvailability ?? true;
    this.disabledReason = options.disabledReason?.trim() || undefined;
    this.now = options.now ?? (() => new Date());
  }

  /** Returns the currently pinned strictly local Docker daemon endpoint (`npipe://` or `unix://`), if resolved. */
  getPinnedDaemonEndpoint(): string | undefined {
    return this.pinnedDaemonEndpoint;
  }

  private requireDockerBinary(): string {
    if (this.disabledReason) {
      throw new ComputeAllocationError('PROVIDER_UNAVAILABLE', this.disabledReason);
    }
    const resolved = resolveDockerBinary(this.explicitBinary);
    if (!resolved) {
      throw new ComputeAllocationError(
        'PROVIDER_UNAVAILABLE',
        'Local Docker CLI executable could not be resolved from PATH or standard install locations',
      );
    }
    return resolved;
  }

  private buildRunnerEnv(): Record<string, string> {
    // Strip ambient DOCKER_HOST / DOCKER_CONTEXT / DOCKER_TLS_VERIFY / DOCKER_CERT_PATH / DOCKER_CONFIG
    // on every invocation; the verified local endpoint is pinned explicitly via `--host <localEndpoint>`.
    return buildMinimalSanitizedDockerEnv();
  }

  private buildDockerArgs(subArgs: readonly string[]): string[] {
    if (!this.pinnedDaemonEndpoint) {
      throw new ComputeAllocationError(
        'PROVIDER_UNAVAILABLE',
        'Local Docker daemon endpoint has not been resolved and pinned; refusing unqualified docker invocation',
      );
    }
    return ['--host', this.pinnedDaemonEndpoint, ...subArgs];
  }

  private async ensureLocalContextVerified(binary: string): Promise<string> {
    if (this.pinnedDaemonEndpoint) {
      return this.pinnedDaemonEndpoint;
    }
    const inspectArgs = this.dockerContext
      ? ['context', 'inspect', this.dockerContext, '--format', '{{.Endpoints.docker.Host}}']
      : ['context', 'inspect', '--format', '{{.Endpoints.docker.Host}}'];
    const inspectRes = await this.runner(
      binary,
      inspectArgs,
      { timeoutMs: 5_000, env: buildMinimalSanitizedDockerEnv() },
    );
    const ctxLabel = this.dockerContext ? `'${this.dockerContext}'` : 'default';
    if (inspectRes.exitCode !== 0 || !inspectRes.stdout.trim()) {
      throw new ComputeAllocationError(
        'PROVIDER_UNAVAILABLE',
        `Unable to inspect local Docker ${ctxLabel} context endpoint: ${(inspectRes.stderr || inspectRes.stdout || `exit ${inspectRes.exitCode}`).trim().slice(0, 200)}`,
      );
    }
    const resolvedHost = inspectRes.stdout.split(/\r?\n/).map((line) => line.trim()).find(Boolean) ?? '';
    const validatedLocalEndpoint = validateLocalDockerEndpoint(resolvedHost);
    this.pinnedDaemonEndpoint = validatedLocalEndpoint;
    return validatedLocalEndpoint;
  }

  private resolveExecutionReadiness(): { readonly executionReady: boolean; readonly executionReadyReason?: string } {
    if (this.disabledReason) {
      return { executionReady: false, executionReadyReason: this.disabledReason };
    }
    const binary = resolveDockerBinary(this.explicitBinary);
    if (!binary) {
      return {
        executionReady: false,
        executionReadyReason: 'Docker CLI binary not found on this machine',
      };
    }
    return { executionReady: true };
  }

  discoverCapabilities(): ComputeProviderCapabilities {
    const { executionReady, executionReadyReason } = this.resolveExecutionReadiness();
    return {
      driverId: this.driverId,
      displayName: this.displayName,
      isStandIn: false,
      providerKind: 'docker_local',
      billingBasis: 'local_host_zero_spend',
      supportsProviderSideHardTtl: true,
      supportsHardBillingCap: true,
      supportsSuspend: false,
      supportsDeterministicDestroy: true,
      supportsHeadlessColabAuth: false,
      maxTtlSeconds: this.maxTtlSeconds,
      executionReady,
      ...(executionReadyReason ? { executionReadyReason } : {}),
      ...(this.defaultImage ? { defaultImage: this.defaultImage } : {}),
      ...(this.allowedImagesList.length > 0 ? { allowedImages: [...this.allowedImagesList] } : {}),
      notes: 'Hardened local Docker CLI driver ($0.00 cloud spend, upfront local --host pinning, immutable @sha256 digest pinning, --pull=never, --entrypoint /bin/sh PID 1 sleep deadline exits container on TTL expiry leaving a stopped container until verified docker rm -f -v + docker inspect cleanup, --network=none, --read-only, --cap-drop=ALL, ambient_credentials_mounted=0).',
    };
  }

  async estimateCostAndAvailability(
    spec: Pick<ComputeLeaseRequest, 'driverId' | 'ttlSeconds' | 'budgetCapUsd'>,
  ): Promise<ComputeCostEstimate> {
    if (spec.driverId !== this.driverId) {
      return {
        driverId: this.driverId,
        estimatedUsdPerHour: 0,
        estimatedTotalUsd: 0,
        available: false,
        executionReady: false,
        executionReadyReason: `Driver mismatch: expected ${this.driverId}, got ${spec.driverId}`,
        reason: `Driver mismatch: expected ${this.driverId}, got ${spec.driverId}`,
      };
    }

    if (this.disabledReason) {
      return {
        driverId: this.driverId,
        estimatedUsdPerHour: 0,
        estimatedTotalUsd: 0,
        available: false,
        executionReady: false,
        executionReadyReason: this.disabledReason,
        reason: this.disabledReason,
      };
    }

    const binary = resolveDockerBinary(this.explicitBinary);
    if (!binary) {
      return {
        driverId: this.driverId,
        estimatedUsdPerHour: 0,
        estimatedTotalUsd: 0,
        available: false,
        executionReady: false,
        executionReadyReason: 'Docker CLI binary not found on this machine',
        reason: 'Docker CLI binary not found on this machine',
      };
    }

    if (this.checkDaemonAvailability) {
      try {
        await this.ensureLocalContextVerified(binary);
        const res = await this.runner(
          binary,
          this.buildDockerArgs(['version', '--format', '{{.Server.Version}}']),
          {
            timeoutMs: 5_000,
            env: this.buildRunnerEnv(),
          },
        );
        if (res.exitCode !== 0 || !res.stdout.trim()) {
          const reason = `Docker daemon unavailable: ${(res.stderr || res.stdout || `exit ${res.exitCode}`).trim().slice(0, 200)}`;
          return {
            driverId: this.driverId,
            estimatedUsdPerHour: 0,
            estimatedTotalUsd: 0,
            available: false,
            executionReady: false,
            executionReadyReason: reason,
            reason,
          };
        }
      } catch (error) {
        const reason = `Docker daemon check failed: ${(error instanceof Error ? error.message : String(error)).slice(0, 200)}`;
        return {
          driverId: this.driverId,
          estimatedUsdPerHour: 0,
          estimatedTotalUsd: 0,
          available: false,
          executionReady: false,
          executionReadyReason: reason,
          reason,
        };
      }
    }

    return {
      driverId: this.driverId,
      estimatedUsdPerHour: 0,
      estimatedTotalUsd: 0,
      available: true,
      executionReady: true,
    };
  }

  /**
   * Authoritative allocation container lookup verifying exact container name, `lattice.allocation_id`
   * label, and `lattice.compute.driver` ownership before claiming a match.
   * Confirms `conclusiveAbsent: true` ONLY when `docker inspect` on the pinned reachable local daemon
   * conclusively reports container absent; throws on daemon/inspect transport errors so callers never
   * mistake a failed probe for absence.
   */
  async inspectAllocationById(allocationId: string): Promise<DockerAllocationLookupResult> {
    const cleanId = allocationId.trim();
    if (!cleanId || /[\0\r\n\s=]/.test(cleanId)) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid allocationId for Docker lookup: ${String(allocationId)}`);
    }
    const binary = this.requireDockerBinary();
    await this.ensureLocalContextVerified(binary);
    const runnerEnv = this.buildRunnerEnv();

    const res = await this.runner(
      binary,
      this.buildDockerArgs([
        'ps',
        '-a',
        '--filter',
        `label=lattice.allocation_id=${cleanId}`,
        '--format',
        '{{.ID}}\t{{.Names}}\t{{.State}}',
      ]),
      { timeoutMs: DEFAULT_CLI_TIMEOUT_MS, env: runnerEnv },
    );
    if (res.exitCode !== 0) {
      throw new Error(`docker ps failed (exit ${res.exitCode}): ${res.stderr.trim()}`);
    }

    const expectedName = `lattice-compute-${sanitizeContainerSuffix(cleanId)}`;
    const lines = res.stdout.split(/\r?\n/).map((line) => line.trim()).filter(Boolean);

    for (const line of lines) {
      const [idPart] = line.split('\t');
      const candidateId = idPart?.trim();
      if (!candidateId) continue;
      const validCandidate = validateContainerRef(candidateId);

      const inspectRes = await this.runner(
        binary,
        this.buildDockerArgs([
          'inspect',
          '--type',
          'container',
          '--format',
          '{{.Id}}|{{.Name}}|{{.State.Status}}|{{index .Config.Labels "lattice.allocation_id"}}|{{index .Config.Labels "lattice.compute.driver"}}',
          validCandidate,
        ]),
        { timeoutMs: DEFAULT_CLI_TIMEOUT_MS, env: runnerEnv },
      );
      if (inspectRes.exitCode !== 0) {
        if (CONTAINER_NOT_FOUND_PATTERN.test(inspectRes.stderr)) {
          continue;
        }
        throw new Error(`docker inspect failed while verifying ${validCandidate} (exit ${inspectRes.exitCode}): ${inspectRes.stderr.trim()}`);
      }

      const rawLine = inspectRes.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';
      const [inspectedId, rawName, statusPart, labelAllocId, labelDriver] = rawLine.split('|');
      const normalizedName = (rawName ?? '').replace(/^\/+/, '').trim();
      const verifiedAlloc = (labelAllocId ?? '').trim() === cleanId;
      const verifiedDriver = (labelDriver ?? '').trim() === this.driverId;
      const verifiedName = normalizedName === expectedName;

      if (verifiedAlloc && verifiedDriver && verifiedName) {
        const ref = validateContainerRef((inspectedId ?? '').trim() || validCandidate);
        const state = statusPart?.trim();
        return {
          found: true,
          externalInstanceRef: ref,
          ...(state ? { state } : {}),
          allocation: {
            externalInstanceRef: ref,
            ...(state ? { state } : {}),
          },
          conclusiveAbsent: false,
        };
      }
    }

    // Direct `docker inspect <expectedName>` confirmation on the reachable local daemon before claiming conclusiveAbsent.
    const directInspect = await this.runner(
      binary,
      this.buildDockerArgs([
        'inspect',
        '--type',
        'container',
        '--format',
        '{{.Id}}|{{.Name}}|{{.State.Status}}|{{index .Config.Labels "lattice.allocation_id"}}|{{index .Config.Labels "lattice.compute.driver"}}',
        expectedName,
      ]),
      { timeoutMs: DEFAULT_CLI_TIMEOUT_MS, env: runnerEnv },
    );
    if (directInspect.exitCode === 0) {
      const rawLine = directInspect.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';
      const [inspectedId, rawName, statusPart, labelAllocId, labelDriver] = rawLine.split('|');
      const normalizedName = (rawName ?? '').replace(/^\/+/, '').trim();
      const verifiedAlloc = (labelAllocId ?? '').trim() === cleanId;
      const verifiedDriver = (labelDriver ?? '').trim() === this.driverId;
      const verifiedName = normalizedName === expectedName;
      if (verifiedAlloc && verifiedDriver && verifiedName) {
        const ref = validateContainerRef((inspectedId ?? '').trim() || expectedName);
        const state = statusPart?.trim();
        return {
          found: true,
          externalInstanceRef: ref,
          ...(state ? { state } : {}),
          allocation: {
            externalInstanceRef: ref,
            ...(state ? { state } : {}),
          },
          conclusiveAbsent: false,
        };
      }
      return {
        found: false,
        conclusiveAbsent: false,
        error: `Container name '${expectedName}' is occupied by an unowned container`,
      };
    }

    if (CONTAINER_NOT_FOUND_PATTERN.test(directInspect.stderr)) {
      return { found: false, conclusiveAbsent: true };
    }

    throw new Error(
      `docker inspect could not conclusively confirm absence of ${expectedName} (exit ${directInspect.exitCode}): ${directInspect.stderr.trim()}`,
    );
  }

  async findAllocationById(allocationId: string): Promise<ComputeAllocationLookupResult> {
    const cleanId = allocationId.trim();
    if (!cleanId || /[\0\r\n\s=]/.test(cleanId)) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid allocationId for Docker lookup: ${String(allocationId)}`);
    }
    try {
      return await this.inspectAllocationById(cleanId);
    } catch (error) {
      return {
        found: false,
        conclusiveAbsent: false,
        error: error instanceof Error ? error.message : String(error),
      };
    }
  }

  async provision(
    allocationId: string,
    spec: ComputeLeaseRequest,
  ): Promise<{ readonly externalInstanceRef: string }> {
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

    if (!Number.isInteger(spec.ttlSeconds) || spec.ttlSeconds < 1 || spec.ttlSeconds > this.maxTtlSeconds) {
      throw new ComputeAllocationError(
        'TTL_EXCEEDED',
        `Docker allocation ttlSeconds (${String(spec.ttlSeconds)}) must be an integer within 1..${this.maxTtlSeconds}`,
      );
    }

    const specImage = typeof spec.spec?.image === 'string' ? spec.spec.image : this.defaultImage;
    if (!specImage) {
      throw new ComputeAllocationError(
        'INVALID_INPUT',
        'Docker allocation requires an immutable digest-pinned spec.image (<repo>@sha256:<64-hex>)',
      );
    }
    const pinnedImage = validatePinnedImage(specImage);
    if (this.allowedImages.size > 0 && !this.allowedImages.has(pinnedImage)) {
      throw new ComputeAllocationError(
        'INVALID_INPUT',
        `Docker image '${pinnedImage}' is not in owner-approved allowedImages digest set`,
      );
    }

    const binary = this.requireDockerBinary();
    await this.ensureLocalContextVerified(binary);

    // Idempotent check: reuse an existing container verified to belong to this exact allocationId & driver.
    const existing = await this.inspectAllocationById(allocationId);
    const allowedMounts = [...(spec.mountAllowlist ?? []), ...(spec.mounts ?? [])];
    if (existing.found && existing.externalInstanceRef) {
      if (allowedMounts.length > 0) {
        this.provisionedMountsByRef.set(existing.externalInstanceRef, allowedMounts);
      }
      return { externalInstanceRef: existing.externalInstanceRef };
    }

    const containerName = `lattice-compute-${sanitizeContainerSuffix(allocationId)}`;
    const runSubArgs: string[] = [
      'run',
      '-d',
      '--pull=never',
      '--name',
      containerName,
      '--label',
      `lattice.allocation_id=${allocationId}`,
      '--label',
      `lattice.compute.allocation_id=${allocationId}`,
      '--label',
      `lattice.compute.driver=${this.driverId}`,
      '--label',
      `lattice.compute.ttl_seconds=${spec.ttlSeconds}`,
      '--label',
      'lattice.compute.ambient_credentials_mounted=0',
      '--network=none',
      '--memory',
      this.memoryLimit,
      '--cpus',
      this.cpuLimit,
      '--pids-limit',
      String(this.pidsLimit),
      '--read-only',
      '--cap-drop=ALL',
      '--security-opt',
      'no-new-privileges:true',
      '--tmpfs',
      '/tmp:rw,noexec,nosuid,size=256m',
      '--tmpfs',
      '/workspace/in:rw,noexec,nosuid,size=256m',
      '--tmpfs',
      '/workspace/out:rw,noexec,nosuid,size=512m',
      '--entrypoint',
      '/bin/sh',
      '-e',
      `LATTICE_ALLOCATION_ID=${allocationId}`,
      '-e',
      'LATTICE_AMBIENT_CREDENTIALS_MOUNTED=0',
    ];

    // Bind ONLY validated allowlisted mounts read-only.
    for (let i = 0; i < allowedMounts.length; i += 1) {
      const hostPath = path.resolve(allowedMounts[i]!);
      runSubArgs.push('-v', `${hostPath}:/mnt/allowlist-${i}:ro`);
    }

    if (spec.env) {
      for (const [key, value] of Object.entries(spec.env)) {
        if (!SAFE_ENV_KEY_PATTERN.test(key)) {
          throw new ComputeAllocationError('INVALID_INPUT', `Invalid Docker env key: ${key}`);
        }
        validateSafeArgToken(value, `env[${key}]`);
        runSubArgs.push('-e', `${key}=${value}`);
      }
    }

    // Controlled PID 1 deadline watchdog via overridden `/bin/sh` entrypoint so image ENTRYPOINT cannot defeat TTL.
    runSubArgs.push(
      pinnedImage,
      '-c',
      `exec timeout -k 5 ${spec.ttlSeconds} sleep ${spec.ttlSeconds}`,
    );

    const res = await this.runner(binary, this.buildDockerArgs(runSubArgs), {
      timeoutMs: 30_000,
      env: this.buildRunnerEnv(),
    });
    if (res.exitCode !== 0) {
      throw new Error(`docker run failed (exit ${res.exitCode}): ${res.stderr.trim() || res.stdout.trim()}`);
    }
    const containerId = res.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean);
    if (!containerId) {
      throw new Error('docker run succeeded but returned empty container ID');
    }
    const validatedRef = validateContainerRef(containerId);
    if (allowedMounts.length > 0) {
      this.provisionedMountsByRef.set(validatedRef, allowedMounts);
    }
    return { externalInstanceRef: validatedRef };
  }

  private async verifyContainerIsolationAtSubmit(binary: string, containerRef: string): Promise<void> {
    // Re-validate any remembered host mounts against current filesystem/symlink state (defeats TOCTOU symlink swaps).
    const rememberedMounts = this.provisionedMountsByRef.get(containerRef);
    if (rememberedMounts && rememberedMounts.length > 0) {
      assertZeroCredentialMountOrEnv({ mountAllowlist: rememberedMounts }, this.guardRoots);
    }

    const inspectRes = await this.runner(
      binary,
      this.buildDockerArgs([
        'inspect',
        '--type',
        'container',
        '--format',
        '{{.State.Running}}|{{index .Config.Labels "lattice.compute.ambient_credentials_mounted"}}|{{range .Mounts}}{{.Type}}={{.Source}}->{{.Destination}};{{end}}',
        containerRef,
      ]),
      { timeoutMs: DEFAULT_CLI_TIMEOUT_MS, env: this.buildRunnerEnv() },
    );
    if (inspectRes.exitCode !== 0) {
      throw new ComputeAllocationError(
        'INVALID_STATE',
        `Unable to verify container ${containerRef} isolation before job dispatch (exit ${inspectRes.exitCode}): ${inspectRes.stderr.trim()}`,
      );
    }

    const line = inspectRes.stdout.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ?? '';
    const [runningRaw, ambientLabelRaw, mountsRaw = ''] = line.split('|');
    if ((runningRaw ?? '').trim() !== 'true') {
      throw new ComputeAllocationError(
        'INVALID_STATE',
        `Docker container ${containerRef} is not running; refusing job dispatch`,
      );
    }
    if ((ambientLabelRaw ?? '').trim() !== '0') {
      throw new ComputeAllocationError(
        'AMBIENT_CREDENTIALS_FORBIDDEN',
        `Docker container ${containerRef} failed ambient_credentials_mounted=0 verification at submitJob time`,
      );
    }

    const mountEntries = mountsRaw.split(';').map((s) => s.trim()).filter(Boolean);
    const inspectedBindSources: string[] = [];
    for (const entry of mountEntries) {
      const eqIdx = entry.indexOf('=');
      const arrowIdx = entry.indexOf('->', eqIdx + 1);
      if (eqIdx <= 0 || arrowIdx <= eqIdx) continue;
      const mountType = entry.slice(0, eqIdx).trim().toLowerCase();
      const source = entry.slice(eqIdx + 1, arrowIdx).trim();
      const destination = entry.slice(arrowIdx + 2).trim();
      if (mountType === 'tmpfs') continue;
      if (!source) continue;
      if (!destination.startsWith('/mnt/allowlist-')) {
        throw new ComputeAllocationError(
          'AMBIENT_CREDENTIALS_FORBIDDEN',
          `Refusing container ${containerRef} with non-allowlisted mount destination '${destination}'`,
        );
      }
      inspectedBindSources.push(source);
    }
    if (inspectedBindSources.length > 0) {
      assertZeroCredentialMountOrEnv({ mountAllowlist: inspectedBindSources }, this.guardRoots);
    }
  }

  async submitJob(
    externalInstanceRef: string,
    bundle: ComputeJobBundleSpec,
    options?: { readonly signal?: AbortSignal },
  ): Promise<{ readonly exitCode: number; readonly summary: string }> {
    const containerRef = validateContainerRef(externalInstanceRef);
    assertZeroCredentialMountOrEnv(
      {
        mountAllowlist: bundle.mountAllowlist,
        mounts: bundle.mounts,
        env: bundle.env,
        args: bundle.args,
      },
      this.guardRoots,
    );

    const stagedFiles: Array<{
      readonly posixRelativePath: string;
      readonly contentBase64: string;
    }> = [];

    for (const rawFile of bundle.files) {
      const file = rawFile as ComputeStagedBundleFile;
      assertSafeComputeRelativePath(file.relativePath, 'docker bundle file');
      const posixRel = file.relativePath.replace(/\\/g, '/');

      let fileBytes: Buffer;
      if (typeof file.contentBase64 === 'string') {
        fileBytes = decodeStrictBase64(file.contentBase64, `bundle file ${posixRel} contentBase64`);
      } else if (typeof file.contentUtf8 === 'string') {
        fileBytes = Buffer.from(file.contentUtf8, 'utf8');
      } else {
        throw new ComputeAllocationError(
          'INVALID_INPUT',
          `Docker bundle file '${posixRel}' requires inline contentBase64 or contentUtf8 for staging (zero implicit host reads)`,
        );
      }

      if (fileBytes.byteLength !== file.sizeBytes) {
        throw new ComputeAllocationError(
          'INVALID_INPUT',
          `Docker bundle file '${posixRel}' sizeBytes (${file.sizeBytes}) does not match staged payload (${fileBytes.byteLength})`,
        );
      }
      const actualSha256 = createHash('sha256').update(fileBytes).digest('hex');
      if (actualSha256 !== file.sha256.toLowerCase()) {
        throw new ComputeAllocationError(
          'INVALID_INPUT',
          `Docker bundle file '${posixRel}' sha256 mismatch (expected ${file.sha256}, computed ${actualSha256})`,
        );
      }

      stagedFiles.push({
        posixRelativePath: posixRel,
        contentBase64: fileBytes.toString('base64'),
      });
    }

    const command = validateSafeArgToken(bundle.command.trim(), 'command');
    if (!command || command.startsWith('-')) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid Docker job command: ${String(bundle.command)}`);
    }
    const safeArgs = bundle.args.map((a, idx) => validateSafeArgToken(a, `args[${idx}]`));

    const validatedEnvPairs: Array<readonly [string, string]> = [];
    if (bundle.env) {
      for (const [key, value] of Object.entries(bundle.env)) {
        if (!SAFE_ENV_KEY_PATTERN.test(key)) {
          throw new ComputeAllocationError('INVALID_INPUT', `Invalid Docker job env key: ${key}`);
        }
        validateSafeArgToken(value, `env[${key}]`);
        validatedEnvPairs.push([key, value]);
      }
    }

    const binary = this.requireDockerBinary();
    await this.ensureLocalContextVerified(binary);
    await this.verifyContainerIsolationAtSubmit(binary, containerRef);

    const jobKey = `${containerRef}:${bundle.operationId}`;
    const controller = new AbortController();
    const onExternalAbort = (): void => {
      if (!controller.signal.aborted) {
        controller.abort(options?.signal?.reason ?? new Error('Docker job aborted'));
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
    const runnerEnv = this.buildRunnerEnv();

    try {
      // Prepare clean scratch workspace dirs inside the container before staging bundle files.
      const prepRes = await this.runner(
        binary,
        this.buildDockerArgs([
          'exec',
          containerRef,
          '/bin/sh',
          '-c',
          'set -eu; mkdir -p /workspace/in /workspace/out; rm -rf /workspace/out/* /workspace/out/.[!.]* /workspace/out/..?* 2>/dev/null || true',
        ]),
        {
          timeoutMs: DEFAULT_CLI_TIMEOUT_MS,
          signal: controller.signal,
          env: runnerEnv,
        },
      );
      if (prepRes.exitCode !== 0) {
        throw new Error(`Failed to prepare /workspace dirs in ${containerRef} (exit ${prepRes.exitCode}): ${prepRes.stderr.trim()}`);
      }

      // Stage EVERY file in bundle.files into /workspace/in/<relPath> via safe base64 stdin (zero host bind-mounts).
      for (const staged of stagedFiles) {
        const targetPath = `/workspace/in/${staged.posixRelativePath}`;
        const targetDir = path.posix.dirname(targetPath);
        const stageRes = await this.runner(
          binary,
          this.buildDockerArgs([
            'exec',
            '-i',
            containerRef,
            '/bin/sh',
            '-c',
            'set -eu; mkdir -p -- "$1"; base64 -d > "$2"',
            '--',
            targetDir,
            targetPath,
          ]),
          {
            timeoutMs: DEFAULT_CLI_TIMEOUT_MS,
            signal: controller.signal,
            stdin: `${staged.contentBase64}\n`,
            env: runnerEnv,
          },
        );
        if (stageRes.exitCode !== 0) {
          throw new Error(
            `Failed to stage bundle file '${staged.posixRelativePath}' into ${containerRef} (exit ${stageRes.exitCode}): ${stageRes.stderr.trim()}`,
          );
        }
      }

      const execSubArgs: string[] = [
        'exec',
        '-w',
        '/workspace/in',
        '-e',
        `LATTICE_OPERATION_ID=${bundle.operationId}`,
        '-e',
        'LATTICE_WORKSPACE_IN=/workspace/in',
        '-e',
        'LATTICE_WORKSPACE_OUT=/workspace/out',
        '-e',
        'LATTICE_AMBIENT_CREDENTIALS_MOUNTED=0',
      ];
      for (const [key, value] of validatedEnvPairs) {
        execSubArgs.push('-e', `${key}=${value}`);
      }
      execSubArgs.push(
        containerRef,
        'timeout',
        '-k',
        '5',
        String(bundle.timeoutSeconds),
        command,
        ...safeArgs,
      );

      const res = await this.runner(binary, this.buildDockerArgs(execSubArgs), {
        timeoutMs: (bundle.timeoutSeconds + 5) * 1000,
        signal: controller.signal,
        env: runnerEnv,
      });
      const previewOut = res.stdout.trim().slice(0, 400);
      const summary = previewOut
        ? `Docker job ${bundle.operationId} exited with code ${res.exitCode}: ${previewOut}`
        : `Docker job ${bundle.operationId} ran "${command}" (${stagedFiles.length} staged files) with exitCode=${res.exitCode}`;
      return { exitCode: res.exitCode, summary };
    } finally {
      if (options?.signal) {
        options.signal.removeEventListener('abort', onExternalAbort);
      }
      this.activeJobs.delete(jobKey);
    }
  }

  async cancelJob(
    externalInstanceRef: string,
    operationId: string,
    reason = 'Job cancelled',
  ): Promise<DockerCancelJobResult> {
    const containerRef = validateContainerRef(externalInstanceRef);
    const jobKey = `${containerRef}:${operationId}`;
    const controller = this.activeJobs.get(jobKey);
    if (controller && !controller.signal.aborted) {
      controller.abort(new Error(reason));
    }
    this.activeJobs.delete(jobKey);

    try {
      const binary = this.requireDockerBinary();
      await this.ensureLocalContextVerified(binary);
      const stopRes = await this.runner(
        binary,
        this.buildDockerArgs(['stop', '--time', '2', containerRef]),
        {
          timeoutMs: 10_000,
          env: this.buildRunnerEnv(),
        },
      );
      if (stopRes.exitCode === 0 || /no such container|is not running/i.test(stopRes.stderr)) {
        // Container was stopped to cancel the workload, so the allocation is NOT reusable as 'ready'.
        return {
          cancelled: true,
          allocationReusable: false,
          detail: `Docker container ${containerRef} stopped to cancel job ${operationId}; allocation requires teardown`,
        };
      }
      return {
        cancelled: false,
        allocationReusable: false,
        detail: `docker stop failed while cancelling ${operationId}: ${stopRes.stderr.trim() || `exit ${stopRes.exitCode}`}`,
      };
    } catch (error) {
      return {
        cancelled: false,
        allocationReusable: false,
        detail: `docker cancelJob failed: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }

  /**
   * Enumerates regular non-symlink files produced under `/workspace/out/` inside the container,
   * reads each file as base64, computes real host-side SHA-256 digests, and returns verified payloads.
   */
  async collectArtifacts(
    externalInstanceRef: string,
    operationId: string,
  ): Promise<readonly { readonly relativePath: string; readonly contentBase64: string; readonly sha256: string; readonly mediaType: string }[]> {
    const containerRef = validateContainerRef(externalInstanceRef);
    if (!/^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/.test(operationId)) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid operationId for Docker artifact pull: ${operationId}`);
    }
    const binary = this.requireDockerBinary();
    await this.ensureLocalContextVerified(binary);
    const runnerEnv = this.buildRunnerEnv();

    const listRes = await this.runner(
      binary,
      this.buildDockerArgs([
        'exec',
        containerRef,
        '/bin/sh',
        '-c',
        'set -eu; if [ -d /workspace/out ]; then find /workspace/out -type f | LC_ALL=C sort; fi',
      ]),
      { timeoutMs: DEFAULT_CLI_TIMEOUT_MS, env: runnerEnv },
    );
    if (listRes.exitCode !== 0) {
      throw new Error(
        `Failed to enumerate /workspace/out in container ${containerRef} for ${operationId} (exit ${listRes.exitCode}): ${listRes.stderr.trim()}`,
      );
    }

    const discoveredPaths = listRes.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);

    if (discoveredPaths.length > MAX_COLLECTED_ARTIFACTS) {
      throw new ComputeAllocationError(
        'ARTIFACT_SIZE_EXCEEDED',
        `Container ${containerRef} produced ${discoveredPaths.length} artifacts, exceeding limit ${MAX_COLLECTED_ARTIFACTS}`,
      );
    }

    const collected: Array<{
      readonly relativePath: string;
      readonly contentBase64: string;
      readonly sha256: string;
      readonly mediaType: string;
    }> = [];

    for (const containerFilePath of discoveredPaths) {
      if (!containerFilePath.startsWith('/workspace/out/') || /[\0\r\n]/.test(containerFilePath)) {
        throw new ComputeAllocationError(
          'UNSAFE_PATH',
          `Container artifact path escaped /workspace/out/: ${containerFilePath}`,
        );
      }
      const relativePath = containerFilePath.slice('/workspace/out/'.length);
      assertSafeComputeRelativePath(relativePath, 'docker artifact relativePath');

      const readRes = await this.runner(
        binary,
        this.buildDockerArgs([
          'exec',
          containerRef,
          '/bin/sh',
          '-c',
          'set -eu; [ -f "$1" ] && [ ! -L "$1" ]; base64 < "$1"',
          '--',
          containerFilePath,
        ]),
        { timeoutMs: DEFAULT_CLI_TIMEOUT_MS, env: runnerEnv },
      );
      if (readRes.exitCode !== 0) {
        throw new Error(
          `Failed to read artifact '${relativePath}' from container ${containerRef} (exit ${readRes.exitCode}): ${readRes.stderr.trim()}`,
        );
      }

      const bytes = decodeStrictBase64(readRes.stdout, `artifact ${relativePath}`);
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      collected.push({
        relativePath,
        contentBase64: bytes.toString('base64'),
        sha256,
        mediaType: inferMediaTypeFromPath(relativePath),
      });
    }

    return collected;
  }

  async meterUsage(externalInstanceRef: string): Promise<ComputeUsageSample> {
    const containerRef = validateContainerRef(externalInstanceRef);
    const nowDate = this.now();
    const binary = this.requireDockerBinary();
    try {
      await this.ensureLocalContextVerified(binary);
      const res = await this.runner(
        binary,
        this.buildDockerArgs(['inspect', '--format', '{{.State.Running}}|{{.State.StartedAt}}', containerRef]),
        { timeoutMs: 5_000, env: this.buildRunnerEnv() },
      );
      if (res.exitCode !== 0) {
        return {
          accruedUsd: 0,
          elapsedSeconds: 0,
          usdPerHour: 0,
          meteredAt: nowDate.toISOString(),
          billingBasis: 'local_host_zero_spend',
          meterUncertain: true,
        };
      }
      const [, startedAtRaw] = res.stdout.trim().split('|');
      const startedAtMs = startedAtRaw ? Date.parse(startedAtRaw) : NaN;
      const elapsedSeconds = Number.isFinite(startedAtMs)
        ? Math.max(0, Number(((nowDate.getTime() - startedAtMs) / 1000).toFixed(3)))
        : 0;
      return {
        accruedUsd: 0,
        elapsedSeconds,
        usdPerHour: 0,
        meteredAt: nowDate.toISOString(),
        billingBasis: 'local_host_zero_spend',
        meterUncertain: false,
      };
    } catch {
      return {
        accruedUsd: 0,
        elapsedSeconds: 0,
        usdPerHour: 0,
        meteredAt: nowDate.toISOString(),
        billingBasis: 'local_host_zero_spend',
        meterUncertain: true,
      };
    }
  }

  /**
   * Deterministically tears down the container AND its owned anonymous/scratch volumes via
   * `docker rm -f -v <id>`, then explicitly verifies container absence via `docker inspect`.
   * Container exit alone is NEVER treated as destroyed; any unconfirmed removal stays `'cleanup_uncertain'`.
   */
  async destroy(
    externalInstanceRef: string,
  ): Promise<{ readonly outcome: ComputeDestroyOutcome; readonly detail?: string }> {
    const containerRef = validateContainerRef(externalInstanceRef);
    // Abort any active exec jobs tied to this container.
    for (const [key, controller] of this.activeJobs.entries()) {
      if (key.startsWith(`${containerRef}:`)) {
        if (!controller.signal.aborted) {
          controller.abort(new Error(`Docker container ${containerRef} destroying`));
        }
        this.activeJobs.delete(key);
      }
    }

    try {
      const binary = this.requireDockerBinary();
      await this.ensureLocalContextVerified(binary);
      const runnerEnv = this.buildRunnerEnv();

      // Best-effort graceful stop before force remove; exit alone NEVER counts as destroyed.
      await this.runner(
        binary,
        this.buildDockerArgs(['stop', '--time', '5', containerRef]),
        { timeoutMs: 10_000, env: runnerEnv },
      ).catch(() => undefined);

      // Force-remove container AND owned anonymous/scratch volumes (-v).
      const rmRes = await this.runner(
        binary,
        this.buildDockerArgs(['rm', '-f', '-v', containerRef]),
        { timeoutMs: 15_000, env: runnerEnv },
      );
      if (rmRes.exitCode !== 0 && !CONTAINER_NOT_FOUND_PATTERN.test(rmRes.stderr)) {
        return {
          outcome: 'cleanup_uncertain',
          detail: `docker rm -f -v failed for ${containerRef} (exit ${rmRes.exitCode}): ${rmRes.stderr.trim()}`,
        };
      }

      // Mandatory absence verification: only confirm 'destroyed' when docker inspect proves container is gone.
      const verifyRes = await this.runner(
        binary,
        this.buildDockerArgs(['inspect', '--type', 'container', '--format', '{{.Id}}', containerRef]),
        { timeoutMs: 10_000, env: runnerEnv },
      );
      if (verifyRes.exitCode === 0) {
        return {
          outcome: 'cleanup_uncertain',
          detail: `Docker container ${containerRef} still exists on inspect after docker rm -f -v; cannot confirm destruction`,
        };
      }
      if (!CONTAINER_NOT_FOUND_PATTERN.test(verifyRes.stderr)) {
        return {
          outcome: 'cleanup_uncertain',
          detail: `Docker inspect could not confirm absence of ${containerRef} (exit ${verifyRes.exitCode}): ${verifyRes.stderr.trim()}`,
        };
      }

      this.provisionedMountsByRef.delete(containerRef);
      return {
        outcome: 'destroyed',
        detail: `Docker container ${containerRef} and owned volumes removed via docker rm -f -v and verified absent`,
      };
    } catch (error) {
      return {
        outcome: 'cleanup_uncertain',
        detail: `Docker destroy error for ${containerRef}: ${error instanceof Error ? error.message : String(error)}`,
      };
    }
  }
}
