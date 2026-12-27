import { spawn, type ChildProcess } from 'node:child_process';
import { createHash, randomUUID, timingSafeEqual } from 'node:crypto';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import {
  assertSafeComputeRelativePath,
  assertZeroCredentialMountOrEnv,
  ComputeAllocationError,
  type ComputeCredentialGuardRoots,
} from '../manager.js';

import { GCP_JOB_HEADER, GCP_RECEIVER_PROTOCOL, gcpJobBinding } from './gcp-job-binding.js';

export const GCP_WORKLOAD_RECEIVER_VERSION = GCP_RECEIVER_PROTOCOL;
export const GCP_WORKLOAD_RECEIVER_CAPABILITY_SCOPE = 'scoped_validation_receiver' as const;
export const ALLOWED_RECEIVER_ENV_KEYS: ReadonlySet<string> = new Set([
  'LATTICE_VALIDATION_DELAY_MS',
  'LATTICE_VALIDATION_LABEL',
]);
export const ALLOWED_RECEIVER_COMMANDS: ReadonlySet<string> = new Set([
  'scoped-validation',
  '/bin/sh',
]);
export const ALLOWED_SH_VALIDATION_SCRIPTS: ReadonlySet<string> = new Set([
  '/workspace/in/creative-studio/run-validation.sh',
  '/workspace/in/local-ai/run-validation.sh',
]);

export interface GcpScopedWorkloadReceiverHealth {
  readonly ok: true;
  readonly receiverId: string;
  readonly bindingId: string;
  readonly allocationId: string;
  readonly projectId: string;
  readonly zone: string;
  readonly instanceName: string;
  readonly instanceId: string;
  readonly capabilityScope: typeof GCP_WORKLOAD_RECEIVER_CAPABILITY_SCOPE;
  readonly version: string;
}

export interface GcpScopedWorkloadReceiverArtifactSummary {
  readonly relativePath: string;
  readonly sizeBytes: number;
  readonly sha256: string;
  readonly mediaType: string;
  readonly contentBase64?: string;
}

export interface GcpScopedWorkloadReceiverCancelResponse {
  readonly cancelled: boolean;
  readonly status: 'reserving' | 'cancelled' | 'completed' | 'failed' | 'timed_out' | 'running' | 'not_found';
  readonly workloadExited: boolean;
  readonly allocationReusable: boolean;
  readonly allocationId: string;
  readonly bindingId: string;
  readonly instanceId: string;
  readonly detail: string;
}

export interface GcpScopedWorkloadReceiverOptions {
  /** Strictly `127.0.0.1` ONLY; any other bind host is refused synchronously. */
  readonly bindHost?: string;
  /** Port to listen on (`0` for ephemeral OS-assigned port; default `0`). */
  readonly port?: number;
  readonly receiverId?: string;
  readonly bindingId: string;
  readonly allocationId: string;
  readonly projectId: string;
  readonly zone: string;
  readonly instanceName: string;
  readonly instanceId: string;
  /** Per-instance Bearer auth secret (never logged, never stored in GCE metadata). */
  readonly bearerToken?: string;
  /** Optional lazy bearer token supplier; fails closed when empty. */
  readonly getBearerToken?: () => string;
  /** Optional token expiration epoch in ms (enables fail-closed expired-token refusal). */
  readonly tokenExpiresAtMs?: number;
  /** Sandboxed workspace root directory (creates a disposable temp root if omitted). */
  readonly workspaceRoot?: string;
  /** Maximum JSON request body size in bytes (default `4 MiB`). */
  readonly maxRequestBodyBytes?: number;
  /** Maximum single artifact size in bytes (default `16 MiB`). */
  readonly maxArtifactBytes?: number;
  /** Maximum total artifacts size per job in bytes (default `64 MiB`). */
  readonly maxTotalArtifactsBytes?: number;
  /** Maximum job timeout in seconds (default `600`). */
  readonly maxJobTimeoutSeconds?: number;
  /** Maximum staged files per job (default `64`). */
  readonly maxStagedFiles?: number;
  /** Maximum total staged input bytes per job (clamped to `<= maxRequestBodyBytes`). */
  readonly maxStagedTotalBytes?: number;
  readonly guardRoots?: ComputeCredentialGuardRoots;
  readonly now?: () => Date;
}

export interface GcpScopedWorkloadReceiverAddress {
  readonly host: '127.0.0.1';
  readonly port: number;
  readonly endpoint: string;
}

interface ReceiverJobRecord {
  readonly jobId: string;
  readonly inDir: string;
  readonly outDir: string;
  status: 'reserving' | 'running' | 'completed' | 'failed' | 'cancelled' | 'timed_out';
  child?: ChildProcess;
  exitPromise?: Promise<void>;
  exitCode: number | null;
  cancelRequested: boolean;
  timedOut: boolean;
}

const SAFE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$/;
const GCP_PROJECT_PATTERN = /^[a-z][a-z0-9-]{4,29}$/;
const GCP_ZONE_PATTERN = /^[a-z]+-[a-z0-9]+-[a-z]$/;
const GCP_INSTANCE_NAME_PATTERN = /^[a-z](?:[-a-z0-9]{0,61}[a-z0-9])?$/;
const SAFE_INSTANCE_ID_PATTERN = /^[0-9]{1,30}$/;
const SAFE_ENV_KEY_PATTERN = /^[A-Za-z_][A-Za-z0-9_]{0,127}$/;
const VALIDATION_DELAY_MS_PATTERN = /^[0-9]{1,5}$/;
const VALIDATION_LABEL_PATTERN = /^[A-Za-z0-9._:-]{1,64}$/;
const BASE64_PATTERN = /^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/;
const SHA256_HEX_PATTERN = /^[a-f0-9]{64}$/i;
const DEFAULT_MAX_REQUEST_BODY_BYTES = 4 * 1024 * 1024;
const DEFAULT_MAX_ARTIFACT_BYTES = 16 * 1024 * 1024;
const DEFAULT_MAX_TOTAL_ARTIFACTS_BYTES = 64 * 1024 * 1024;
const DEFAULT_MAX_JOB_TIMEOUT_SECONDS = 600;
const DEFAULT_MAX_STAGED_FILES = 64;
const MAX_COLLECTED_ARTIFACTS = 256;
const MAX_VALIDATION_DELAY_MS = 60_000;
const MAX_JOB_ARGS = 64;
const MAX_JOB_ARG_LENGTH = 512;

/**
 * Self-contained audited Node worker executed as a bounded child process inside `inDir` with
 * zero ambient credentials. Validates staged inputs, computes SHA-256 digests, and writes a
 * deterministic JSON manifest/report to `outDir`.
 */
const SCOPED_VALIDATION_WORKER_SCRIPT = [
  "const fs = require('node:fs');",
  "const path = require('node:path');",
  "const crypto = require('node:crypto');",
  'const inDir = process.env.LATTICE_WORKSPACE_IN;',
  'const outDir = process.env.LATTICE_WORKSPACE_OUT;',
  'const operationId = process.env.LATTICE_OPERATION_ID || "";',
  'const allocationId = process.env.LATTICE_ALLOCATION_ID || "";',
  'const bindingId = process.env.LATTICE_BINDING_ID || "";',
  'const instanceId = process.env.LATTICE_INSTANCE_ID || "";',
  'const consumerHint = process.env.LATTICE_CONSUMER || "";',
  'const validationLabel = process.env.LATTICE_VALIDATION_LABEL || "";',
  'const delayMs = Math.max(0, Math.min(Number(process.env.LATTICE_VALIDATION_DELAY_MS || "0") || 0, 60000));',
  'if (process.env.LATTICE_AMBIENT_CREDENTIALS_MOUNTED !== "0") {',
  '  process.stderr.write("Refusing execution: ambient_credentials_mounted != 0\\n");',
  '  process.exit(2);',
  '}',
  'if (!inDir || !outDir) {',
  '  process.stderr.write("Missing workspace directories\\n");',
  '  process.exit(2);',
  '}',
  'function walkFiles(root, prefix) {',
  '  const found = [];',
  '  if (!fs.existsSync(root)) return found;',
  '  const entries = fs.readdirSync(root, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));',
  '  for (const entry of entries) {',
  '    const full = path.join(root, entry.name);',
  '    const rel = prefix ? prefix + "/" + entry.name : entry.name;',
  '    const stat = fs.lstatSync(full);',
  '    if (stat.isSymbolicLink()) continue;',
  '    if (stat.isDirectory()) {',
  '      found.push(...walkFiles(full, rel));',
  '    } else if (stat.isFile()) {',
  '      const buf = fs.readFileSync(full);',
  '      found.push({ relativePath: rel, sizeBytes: buf.byteLength, sha256: crypto.createHash("sha256").update(buf).digest("hex") });',
  '    }',
  '  }',
  '  return found;',
  '}',
  'function runValidation() {',
  '  fs.mkdirSync(outDir, { recursive: true });',
  '  const stagedFiles = walkFiles(inDir, "");',
  '  const studioInputPath = path.join(inDir, "creative-studio", "input-manifest.json");',
  '  const localAiInputPath = path.join(inDir, "local-ai", "input-task.json");',
  '  const completedAt = new Date().toISOString();',
  '  if (consumerHint === "creative-studio" || fs.existsSync(studioInputPath)) {',
  '    if (!fs.existsSync(studioInputPath)) {',
  '      process.stderr.write("Missing creative-studio/input-manifest.json\\n");',
  '      process.exit(3);',
  '    }',
  '    const raw = fs.readFileSync(studioInputPath, "utf8");',
  '    const parsedInput = JSON.parse(raw);',
  '    const manifest = {',
  '      schemaVersion: 1,',
  '      consumer: "creative-studio",',
  '      capabilityScope: "scoped_validation_workload",',
  '      status: "validated",',
  '      isStandIn: false,',
  '      ambientCredentialsMounted: 0,',
  '      operationId,',
  '      allocationId,',
  '      bindingId,',
  '      instanceId,',
  '      ...(validationLabel ? { validationLabel } : {}),',
  '      inputBytes: Buffer.byteLength(raw, "utf8"),',
  '      completedAt,',
  '      stagedFiles,',
  '      input: parsedInput,',
  '    };',
  '    const outPath = path.join(outDir, "creative-manifest.json");',
  '    fs.writeFileSync(outPath, JSON.stringify(manifest) + "\\n", "utf8");',
  '    process.stdout.write("Creative Studio scoped validation manifest written: creative-manifest.json\\n");',
  '    return;',
  '  }',
  '  if (consumerHint === "local-ai-cockpit" || fs.existsSync(localAiInputPath)) {',
  '    if (!fs.existsSync(localAiInputPath)) {',
  '      process.stderr.write("Missing local-ai/input-task.json\\n");',
  '      process.exit(3);',
  '    }',
  '    const raw = fs.readFileSync(localAiInputPath, "utf8");',
  '    const parsedInput = JSON.parse(raw);',
  '    const report = {',
  '      schemaVersion: 1,',
  '      consumer: "local-ai-cockpit",',
  '      capabilityScope: "scoped_validation_workload",',
  '      status: "validated",',
  '      isStandIn: false,',
  '      ambientCredentialsMounted: 0,',
  '      operationId,',
  '      allocationId,',
  '      bindingId,',
  '      instanceId,',
  '      ...(validationLabel ? { validationLabel } : {}),',
  '      inputBytes: Buffer.byteLength(raw, "utf8"),',
  '      completedAt,',
  '      stagedFiles,',
  '      input: parsedInput,',
  '    };',
  '    const outPath = path.join(outDir, "local-ai-report.json");',
  '    fs.writeFileSync(outPath, JSON.stringify(report) + "\\n", "utf8");',
  '    process.stdout.write("Local AI Cockpit scoped validation report written: local-ai-report.json\\n");',
  '    return;',
  '  }',
  '  const genericReport = {',
  '    schemaVersion: 1,',
  '    capabilityScope: "scoped_validation_workload",',
  '    status: "validated",',
  '    isStandIn: false,',
  '    ambientCredentialsMounted: 0,',
  '    operationId,',
  '    allocationId,',
  '    bindingId,',
  '    instanceId,',
  '    ...(validationLabel ? { validationLabel } : {}),',
  '    completedAt,',
  '    stagedFiles,',
  '  };',
  '  const outPath = path.join(outDir, "validation-report.json");',
  '  fs.writeFileSync(outPath, JSON.stringify(genericReport) + "\\n", "utf8");',
  '  process.stdout.write("Scoped validation report written: validation-report.json\\n");',
  '}',
  'process.on("SIGTERM", () => process.exit(143));',
  'if (delayMs > 0) {',
  '  setTimeout(() => { runValidation(); }, delayMs);',
  '} else {',
  '  runValidation();',
  '}',
].join('\n');

function constantTimeTokenMatch(expected: string, candidate: string): boolean {
  const expectedDigest = createHash('sha256').update(expected, 'utf8').digest();
  const candidateDigest = createHash('sha256').update(candidate, 'utf8').digest();
  return timingSafeEqual(expectedDigest, candidateDigest);
}

function constantTimeHexDigestMatch(expectedHex: string, actualHex: string): boolean {
  if (!SHA256_HEX_PATTERN.test(expectedHex) || !SHA256_HEX_PATTERN.test(actualHex)) {
    return false;
  }
  const a = Buffer.from(expectedHex.toLowerCase(), 'hex');
  const b = Buffer.from(actualHex.toLowerCase(), 'hex');
  return a.length === 32 && b.length === 32 && timingSafeEqual(a, b);
}

function decodeStrictBase64(value: string): Buffer | undefined {
  if (typeof value !== 'string') return undefined;
  const compact = value.replace(/\s+/g, '');
  if (compact.length > 0 && !BASE64_PATTERN.test(compact)) return undefined;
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
  return 'application/octet-stream';
}

function isStrictlyInsideDir(rootDir: string, candidatePath: string): boolean {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedCandidate = path.resolve(candidatePath);
  const rel = path.relative(resolvedRoot, resolvedCandidate);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function assertNoSymlinkSegmentsInsideRoot(
  rootDir: string,
  targetPath: string,
  options: { readonly requireLeafFile: boolean; readonly checkParentRealpath?: boolean; readonly label: string },
): { readonly exists: boolean; readonly stat?: fs.Stats; readonly realPath?: string } {
  const resolvedRoot = path.resolve(rootDir);
  const resolvedTarget = path.resolve(targetPath);
  if (!isStrictlyInsideDir(resolvedRoot, resolvedTarget)) {
    throw new ComputeAllocationError('UNSAFE_PATH', `${options.label} escaped sandbox root`);
  }

  let rootStat: fs.Stats;
  try {
    rootStat = fs.lstatSync(resolvedRoot);
  } catch (err) {
    const code = (err as NodeJS.ErrnoException | undefined)?.code;
    if (options.requireLeafFile && (code === 'ENOENT' || code === 'ENOTDIR')) {
      return { exists: false };
    }
    throw new ComputeAllocationError('UNSAFE_PATH', `${options.label} sandbox root unavailable`);
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    throw new ComputeAllocationError('UNSAFE_PATH', `${options.label} sandbox root must be a real non-symlink directory`);
  }

  const realRoot = fs.realpathSync(resolvedRoot);
  const rel = path.relative(resolvedRoot, resolvedTarget);
  const segments = rel.split(path.sep).filter(Boolean);
  if (segments.length === 0) {
    throw new ComputeAllocationError('UNSAFE_PATH', `${options.label} must not reference sandbox root directly`);
  }

  let cursor = resolvedRoot;
  let leafStat: fs.Stats | undefined;
  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!;
    const isLeaf = i === segments.length - 1;
    cursor = path.join(cursor, seg);
    let segStat: fs.Stats;
    try {
      segStat = fs.lstatSync(cursor);
    } catch (err) {
      const code = (err as NodeJS.ErrnoException | undefined)?.code;
      if (code === 'ENOENT' || code === 'ENOTDIR') {
        if (options.requireLeafFile) {
          return { exists: false };
        }
        break;
      }
      throw new ComputeAllocationError('UNSAFE_PATH', `Unable to inspect path segment '${seg}' in ${options.label}`);
    }
    if (segStat.isSymbolicLink()) {
      throw new ComputeAllocationError('UNSAFE_PATH', `Refusing symlink segment '${seg}' in ${options.label}`);
    }
    if (!isLeaf && !segStat.isDirectory()) {
      throw new ComputeAllocationError('UNSAFE_PATH', `Intermediate segment '${seg}' is not a directory in ${options.label}`);
    }
    if (isLeaf) {
      if (options.requireLeafFile && !segStat.isFile()) {
        throw new ComputeAllocationError('UNSAFE_PATH', `${options.label} must be a regular non-symlink file`);
      }
      if (!options.requireLeafFile && !segStat.isFile()) {
        throw new ComputeAllocationError('UNSAFE_PATH', `${options.label} collides with a non-file path`);
      }
      leafStat = segStat;
    }
  }

  if (options.requireLeafFile) {
    if (!leafStat) {
      return { exists: false };
    }
    const realTarget = fs.realpathSync(resolvedTarget);
    const expectedRealTarget = path.join(realRoot, ...segments);
    if (!isStrictlyInsideDir(realRoot, realTarget) || realTarget !== expectedRealTarget) {
      throw new ComputeAllocationError('UNSAFE_PATH', `${options.label} resolved outside canonical sandbox root`);
    }
    return { exists: true, stat: leafStat, realPath: realTarget };
  }

  if (options.checkParentRealpath) {
    const parentDir = path.dirname(resolvedTarget);
    const realParent = fs.realpathSync(parentDir);
    const expectedRealParent = path.dirname(path.join(realRoot, ...segments));
    const insideOrRoot = realParent === realRoot || isStrictlyInsideDir(realRoot, realParent);
    if (!insideOrRoot || realParent !== expectedRealParent) {
      throw new ComputeAllocationError('UNSAFE_PATH', `${options.label} parent directory resolved outside canonical sandbox root`);
    }
  }

  return { exists: leafStat !== undefined, ...(leafStat ? { stat: leafStat } : {}) };
}

function isLoopbackHostHeader(hostHeader: string | undefined): boolean {
  if (!hostHeader) return true;
  const trimmed = hostHeader.trim().toLowerCase();
  return trimmed === '127.0.0.1' || /^127\.0\.0\.1:[0-9]{1,5}$/.test(trimmed);
}

function sendJson(
  res: http.ServerResponse,
  statusCode: number,
  payload: unknown,
  options?: { readonly closeConnection?: boolean },
): void {
  if (res.headersSent || res.writableEnded || res.destroyed) {
    return;
  }
  const body = JSON.stringify(payload);
  res.writeHead(statusCode, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': String(Buffer.byteLength(body, 'utf8')),
    'cache-control': 'no-store',
    ...(options?.closeConnection ? { connection: 'close' } : {}),
  });
  res.end(body);
}

function readBoundedBody(req: http.IncomingMessage, maxBytes: number): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    const chunks: Buffer[] = [];
    let totalBytes = 0;
    let settled = false;
    req.on('data', (chunk: Buffer | string) => {
      if (settled) return;
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      totalBytes += buf.byteLength;
      if (totalBytes > maxBytes) {
        settled = true;
        reject(new ComputeAllocationError('ARTIFACT_SIZE_EXCEEDED', `Request body exceeded limit (${maxBytes} bytes)`));
        req.destroy();
        return;
      }
      chunks.push(buf);
    });
    req.on('end', () => {
      if (settled) return;
      settled = true;
      resolve(Buffer.concat(chunks).toString('utf8'));
    });
    req.on('error', (err) => {
      if (settled) return;
      settled = true;
      reject(err);
    });
  });
}

function parseValidatedDelayMsString(raw: string, label: string): number {
  if (!VALIDATION_DELAY_MS_PATTERN.test(raw)) {
    throw new ComputeAllocationError('INVALID_INPUT', `${label} must be a non-negative integer string (0..${MAX_VALIDATION_DELAY_MS})`);
  }
  const n = Number(raw);
  if (!Number.isInteger(n) || n < 0 || n > MAX_VALIDATION_DELAY_MS) {
    throw new ComputeAllocationError('INVALID_INPUT', `${label} must be within 0..${MAX_VALIDATION_DELAY_MS}`);
  }
  return n;
}

function parseValidatedDelayMsFromArgs(args: readonly string[]): number | undefined {
  let parsed: number | undefined;
  for (let i = 0; i < args.length; i += 1) {
    if (args[i] === '--delay-ms') {
      if (i + 1 >= args.length) {
        throw new ComputeAllocationError('INVALID_INPUT', '--delay-ms requires an integer value');
      }
      if (parsed !== undefined) {
        throw new ComputeAllocationError('INVALID_INPUT', 'Duplicate --delay-ms argument is not permitted');
      }
      parsed = parseValidatedDelayMsString(args[i + 1]!, '--delay-ms');
      i += 1;
    }
  }
  return parsed;
}

function buildTrustedChildEnv(params: {
  readonly jobId: string;
  readonly allocationId: string;
  readonly bindingId: string;
  readonly instanceId: string;
  readonly inDir: string;
  readonly outDir: string;
  readonly consumerHint: string;
  readonly delayMs: number;
  readonly validationLabel?: string;
}): Record<string, string> {
  // Strictly minimal trusted receiver OS vars ONLY — NEVER copy NODE_OPTIONS, NODE_PATH,
  // NODE_EXTRA_CA_CERTS, LD_*, DYLD_*, or any caller-supplied environment map into the child.
  return {
    PATH: process.env.PATH ?? process.env.Path ?? '',
    SystemRoot: process.env.SystemRoot ?? '',
    TEMP: process.env.TEMP ?? '',
    TMP: process.env.TMP ?? '',
    LATTICE_OPERATION_ID: params.jobId,
    LATTICE_ALLOCATION_ID: params.allocationId,
    LATTICE_BINDING_ID: params.bindingId,
    LATTICE_INSTANCE_ID: params.instanceId,
    LATTICE_WORKSPACE_IN: params.inDir,
    LATTICE_WORKSPACE_OUT: params.outDir,
    LATTICE_AMBIENT_CREDENTIALS_MOUNTED: '0',
    ...(params.consumerHint ? { LATTICE_CONSUMER: params.consumerHint } : {}),
    ...(params.delayMs > 0 ? { LATTICE_VALIDATION_DELAY_MS: String(params.delayMs) } : {}),
    ...(params.validationLabel ? { LATTICE_VALIDATION_LABEL: params.validationLabel } : {}),
  };
}

function inferConsumerHint(command: string, args: readonly string[]): string {
  if (command === '/bin/sh' && args[0] === '/workspace/in/creative-studio/run-validation.sh') {
    return 'creative-studio';
  }
  if (command === '/bin/sh' && args[0] === '/workspace/in/local-ai/run-validation.sh') {
    return 'local-ai-cockpit';
  }
  return '';
}

/**
 * Audited, first-party, loopback-only GCP scoped workload receiver (`node:http`, zero external deps,
 * zero raw `fetch()`). Binds strictly to `127.0.0.1`, enforces per-instance `crypto.timingSafeEqual`
 * Bearer authentication on every route, exposes bound VM identity on `GET /v1/health`, stages
 * SHA-256-verified inputs under sandboxed `in/`, executes bounded scoped validation child processes
 * with timeout & idempotent cancel, and serves SHA-256-verified artifacts from `out/`.
 */
export class GcpScopedWorkloadReceiver {
  readonly receiverId: string;
  readonly bindingId: string;
  readonly allocationId: string;
  readonly projectId: string;
  readonly zone: string;
  readonly instanceName: string;
  readonly instanceId: string;

  private readonly bindHost: '127.0.0.1';
  private readonly requestedPort: number;
  private readonly staticBearerToken?: string;
  private readonly getBearerToken?: () => string;
  private readonly tokenExpiresAtMs?: number;
  private workspaceRoot: string;
  private readonly ownsWorkspaceRoot: boolean;
  private readonly maxRequestBodyBytes: number;
  private readonly maxArtifactBytes: number;
  private readonly maxTotalArtifactsBytes: number;
  private readonly maxJobTimeoutSeconds: number;
  private readonly maxStagedFiles: number;
  private readonly maxStagedTotalBytes: number;
  private readonly guardRoots?: ComputeCredentialGuardRoots;
  private readonly now: () => Date;
  private readonly jobs = new Map<string, ReceiverJobRecord>();
  private server?: http.Server;
  private boundAddress?: GcpScopedWorkloadReceiverAddress;
  private closing = false;
  private stopped = false;
  private stopPromise?: Promise<void>;

  constructor(options: GcpScopedWorkloadReceiverOptions) {
    const bindHost = (options.bindHost ?? '127.0.0.1').trim();
    if (bindHost !== '127.0.0.1') {
      throw new ComputeAllocationError(
        'INVALID_INPUT',
        `GcpScopedWorkloadReceiver refuses non-loopback bindHost '${String(options.bindHost)}'; strictly 127.0.0.1 only`,
      );
    }
    const port = options.port ?? 0;
    if (!Number.isInteger(port) || port < 0 || port > 65535) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid receiver port: ${String(options.port)}`);
    }
    const receiverId = (options.receiverId ?? `rcv_${randomUUID().replace(/-/g, '').slice(0, 16)}`).trim();
    if (!SAFE_ID_PATTERN.test(receiverId)) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid receiverId: ${String(options.receiverId)}`);
    }
    const bindingId = options.bindingId.trim();
    if (!SAFE_ID_PATTERN.test(bindingId)) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid bindingId: ${String(options.bindingId)}`);
    }
    const allocationId = options.allocationId.trim();
    if (!SAFE_ID_PATTERN.test(allocationId)) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid allocationId: ${String(options.allocationId)}`);
    }
    const projectId = options.projectId.trim();
    if (!GCP_PROJECT_PATTERN.test(projectId)) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid projectId: ${String(options.projectId)}`);
    }
    const zone = options.zone.trim();
    if (!GCP_ZONE_PATTERN.test(zone)) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid zone: ${String(options.zone)}`);
    }
    const instanceName = options.instanceName.trim();
    if (!GCP_INSTANCE_NAME_PATTERN.test(instanceName)) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid instanceName: ${String(options.instanceName)}`);
    }
    const instanceId = options.instanceId.trim();
    if (!SAFE_INSTANCE_ID_PATTERN.test(instanceId)) {
      throw new ComputeAllocationError('INVALID_INPUT', `Invalid numeric GCE instanceId: ${String(options.instanceId)}`);
    }

    const staticToken = typeof options.bearerToken === 'string' ? options.bearerToken.trim() : '';
    if (!staticToken && !options.getBearerToken) {
      throw new ComputeAllocationError(
        'INVALID_INPUT',
        'GcpScopedWorkloadReceiver requires a non-empty per-instance bearerToken or getBearerToken supplier',
      );
    }

    this.bindHost = '127.0.0.1';
    this.requestedPort = port;
    this.receiverId = receiverId;
    this.bindingId = bindingId;
    this.allocationId = allocationId;
    this.projectId = projectId;
    this.zone = zone;
    this.instanceName = instanceName;
    this.instanceId = instanceId;
    this.staticBearerToken = staticToken || undefined;
    this.getBearerToken = options.getBearerToken;
    this.tokenExpiresAtMs = options.tokenExpiresAtMs;
    if (options.workspaceRoot?.trim()) {
      this.workspaceRoot = path.resolve(options.workspaceRoot.trim());
      this.ownsWorkspaceRoot = false;
    } else {
      const createdRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'lattice-gcp-rcv-'));
      this.workspaceRoot = fs.realpathSync(createdRoot);
      this.ownsWorkspaceRoot = true;
    }
    this.maxRequestBodyBytes = Math.max(4096, Math.min(options.maxRequestBodyBytes ?? DEFAULT_MAX_REQUEST_BODY_BYTES, 32 * 1024 * 1024));
    this.maxArtifactBytes = Math.max(1024, Math.min(options.maxArtifactBytes ?? DEFAULT_MAX_ARTIFACT_BYTES, 64 * 1024 * 1024));
    this.maxTotalArtifactsBytes = Math.max(
      this.maxArtifactBytes,
      Math.min(options.maxTotalArtifactsBytes ?? DEFAULT_MAX_TOTAL_ARTIFACTS_BYTES, 128 * 1024 * 1024),
    );
    this.maxJobTimeoutSeconds = Math.max(1, Math.min(options.maxJobTimeoutSeconds ?? DEFAULT_MAX_JOB_TIMEOUT_SECONDS, 3600));
    this.maxStagedFiles = Math.max(1, Math.min(options.maxStagedFiles ?? DEFAULT_MAX_STAGED_FILES, 256));
    this.maxStagedTotalBytes = Math.max(
      1024,
      Math.min(options.maxStagedTotalBytes ?? this.maxRequestBodyBytes, this.maxRequestBodyBytes),
    );
    this.guardRoots = options.guardRoots;
    this.now = options.now ?? (() => new Date());
  }

  get address(): GcpScopedWorkloadReceiverAddress | undefined {
    return this.boundAddress;
  }

  get expectedExternalInstanceRef(): string {
    return `projects/${this.projectId}/zones/${this.zone}/instances/${this.instanceName}`;
  }

  getActiveChildCount(): number {
    let count = 0;
    for (const job of this.jobs.values()) {
      if (job.status === 'reserving' || job.status === 'running' || job.child !== undefined) {
        count += 1;
      }
    }
    return count;
  }

  isClosing(): boolean {
    return this.closing || this.stopped;
  }

  private identityFields(): { readonly allocationId: string; readonly bindingId: string; readonly instanceId: string } {
    return {
      allocationId: this.allocationId,
      bindingId: this.bindingId,
      instanceId: this.instanceId,
    };
  }

  private respondJson(res: http.ServerResponse, statusCode: number, payload: unknown): void {
    const jobBinding = res.getHeader(GCP_JOB_HEADER);
    if (statusCode === 200 && jobBinding && payload && typeof payload === 'object') payload = { ...payload, jobBinding };
    sendJson(res, statusCode, payload, { closeConnection: this.closing || this.stopped });
  }

  getHealthPayload(): GcpScopedWorkloadReceiverHealth {
    return {
      ok: true,
      receiverId: this.receiverId,
      bindingId: this.bindingId,
      allocationId: this.allocationId,
      projectId: this.projectId,
      zone: this.zone,
      instanceName: this.instanceName,
      instanceId: this.instanceId,
      capabilityScope: GCP_WORKLOAD_RECEIVER_CAPABILITY_SCOPE,
      version: GCP_WORKLOAD_RECEIVER_VERSION,
    };
  }

  async start(): Promise<GcpScopedWorkloadReceiverAddress> {
    if (this.closing || this.stopped) {
      throw new ComputeAllocationError('INVALID_STATE', 'Cannot start a closing or stopped GcpScopedWorkloadReceiver');
    }
    if (this.boundAddress) {
      return this.boundAddress;
    }
    fs.mkdirSync(this.workspaceRoot, { recursive: true });
    this.workspaceRoot = fs.realpathSync(this.workspaceRoot);
    const server = http.createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        if (!res.headersSent) {
          const msg = err instanceof Error ? err.message : 'Internal receiver error';
          this.respondJson(res, 500, { error: msg, code: 'INTERNAL_ERROR' });
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      server.once('error', reject);
      server.listen(this.requestedPort, this.bindHost, () => {
        server.off('error', reject);
        resolve();
      });
    });

    const addr = server.address();
    if (!addr || typeof addr === 'string' || addr.address !== '127.0.0.1') {
      await new Promise<void>((resolve) => server.close(() => resolve()));
      throw new ComputeAllocationError('INVALID_STATE', 'GcpScopedWorkloadReceiver failed to bind strictly to 127.0.0.1');
    }

    this.server = server;
    this.boundAddress = {
      host: '127.0.0.1',
      port: addr.port,
      endpoint: `http://127.0.0.1:${addr.port}`,
    };
    return this.boundAddress;
  }

  async stop(): Promise<void> {
    if (this.stopPromise) {
      return this.stopPromise;
    }
    // 1. Fence new /run admissions synchronously BEFORE awaiting any drain or close.
    this.closing = true;
    const server = this.server;
    this.server = undefined;
    this.boundAddress = undefined;

    const serverClosePromise = server
      ? new Promise<void>((resolve) => {
          server.close(() => resolve());
          if (typeof server.closeIdleConnections === 'function') {
            server.closeIdleConnections();
          }
        })
      : Promise.resolve();

    this.stopPromise = (async () => {
      // 2. Drain all active/reserving child processes while listener refuses new connections.
      const drainActiveJobs = async (): Promise<void> => {
        const activeKills: Promise<void>[] = [];
        for (const job of this.jobs.values()) {
          if (job.status === 'reserving' || job.status === 'running' || job.child !== undefined) {
            job.cancelRequested = true;
            if (job.child !== undefined || job.exitPromise !== undefined) {
              activeKills.push(this.terminateChildProcess(job));
            }
          }
        }
        if (activeKills.length > 0) {
          await Promise.allSettled(activeKills);
        }
      };

      await drainActiveJobs();
      if (server && typeof server.closeIdleConnections === 'function') {
        server.closeIdleConnections();
      }

      // 3. Wait for in-flight HTTP responses (e.g. 503 RECEIVER_CLOSING / 409 cancelled) to complete.
      await serverClosePromise;

      // Defensive re-drain in case any tracked child was still settling.
      await drainActiveJobs();

      // 4. Only mark stopped and delete disposable workspace once zero live children remain.
      if (this.getActiveChildCount() === 0) {
        this.stopped = true;
        if (this.ownsWorkspaceRoot) {
          try {
            fs.rmSync(this.workspaceRoot, { recursive: true, force: true });
          } catch {
            // Best-effort temp cleanup.
          }
        }
      }
    })();

    return this.stopPromise;
  }

  async close(): Promise<void> {
    await this.stop();
  }

  private authenticate(req: http.IncomingMessage): { readonly ok: true } | { readonly ok: false; readonly code: string; readonly error: string } {
    if (typeof this.tokenExpiresAtMs === 'number' && this.now().getTime() >= this.tokenExpiresAtMs) {
      return { ok: false, code: 'TOKEN_EXPIRED', error: 'Receiver bearer token has expired' };
    }
    const authHeader = req.headers.authorization;
    if (typeof authHeader !== 'string' || !authHeader.startsWith('Bearer ')) {
      return { ok: false, code: 'UNAUTHORIZED', error: 'Missing Bearer authorization header' };
    }
    const candidate = authHeader.slice('Bearer '.length).trim();
    if (!candidate) {
      return { ok: false, code: 'UNAUTHORIZED', error: 'Empty Bearer authorization token' };
    }

    let expected = '';
    try {
      expected = (this.getBearerToken ? this.getBearerToken() : (this.staticBearerToken ?? '')).trim();
    } catch {
      return { ok: false, code: 'UNAUTHORIZED', error: 'Receiver bearer token unavailable' };
    }
    if (!expected || !constantTimeTokenMatch(expected, candidate)) {
      return { ok: false, code: 'UNAUTHORIZED', error: 'Invalid Bearer authorization token' };
    }
    return { ok: true };
  }

  private async handleRequest(req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!isLoopbackHostHeader(req.headers.host)) {
      this.respondJson(res, 403, { error: 'Non-loopback Host header refused', code: 'FORBIDDEN_HOST' });
      return;
    }

    const auth = this.authenticate(req);
    if (!auth.ok) {
      this.respondJson(res, 401, { error: auth.error, code: auth.code });
      return;
    }

    let parsedUrl: URL;
    try {
      parsedUrl = new URL(req.url ?? '/', 'http://127.0.0.1');
    } catch {
      this.respondJson(res, 400, { error: 'Malformed request URL', code: 'INVALID_INPUT' });
      return;
    }

    const method = (req.method ?? 'GET').toUpperCase();
    const pathname = parsedUrl.pathname;

    if (method === 'GET' && pathname === '/v1/health') {
      this.respondJson(res, 200, this.getHealthPayload());
      return;
    }

    const jobRoute = /^\/v1\/jobs\/([^/]+)\/(run|cancel|artifacts)$/.exec(pathname);
    if (jobRoute) {
      const expected = gcpJobBinding(this, this.expectedExternalInstanceRef, decodeURIComponent(jobRoute[1]!), jobRoute[2]!);
      if (req.headers[GCP_JOB_HEADER] !== expected) {
        this.respondJson(res, 403, { code: 'IDENTITY_MISMATCH', error: 'Job recipient mismatch' });
        return;
      }
      res.setHeader(GCP_JOB_HEADER, expected);
    }

    const runMatch = /^\/v1\/jobs\/([^/]+)\/run$/.exec(pathname);
    if (method === 'POST' && runMatch) {
      if (this.closing || this.stopped) {
        this.respondJson(res, 503, {
          error: 'Receiver is closing; new job admissions are refused',
          code: 'RECEIVER_CLOSING',
          ...this.identityFields(),
        });
        return;
      }
      const jobId = decodeURIComponent(runMatch[1]!);
      await this.handleRunJob(jobId, req, res);
      return;
    }

    const cancelMatch = /^\/v1\/jobs\/([^/]+)\/cancel$/.exec(pathname);
    if (method === 'POST' && cancelMatch) {
      const jobId = decodeURIComponent(cancelMatch[1]!);
      await this.handleCancelJob(jobId, req, res);
      return;
    }

    const artifactsMatch = /^\/v1\/jobs\/([^/]+)\/artifacts$/.exec(pathname);
    if (method === 'GET' && artifactsMatch) {
      const jobId = decodeURIComponent(artifactsMatch[1]!);
      this.handleGetArtifacts(jobId, parsedUrl, res);
      return;
    }

    this.respondJson(res, 404, { error: 'Route not found', code: 'NOT_FOUND' });
  }

  private async handleRunJob(jobId: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (this.closing || this.stopped) {
      this.respondJson(res, 503, {
        error: 'Receiver is closing; new job admissions are refused',
        code: 'RECEIVER_CLOSING',
        ...this.identityFields(),
      });
      return;
    }
    if (!SAFE_ID_PATTERN.test(jobId)) {
      this.respondJson(res, 400, {
        error: `Invalid jobId: ${jobId}`,
        code: 'INVALID_INPUT',
        ...this.identityFields(),
      });
      return;
    }
    const existing = this.jobs.get(jobId);
    if (existing) {
      const isActive = existing.status === 'reserving' || existing.status === 'running';
      this.respondJson(res, 409, {
        error: isActive
          ? `Job ${jobId} is already running`
          : `Job ${jobId} has already settled (status=${existing.status})`,
        code: isActive ? 'JOB_ALREADY_RUNNING' : 'JOB_ALREADY_SETTLED',
        jobId,
        operationId: jobId,
        priorStatus: existing.status,
        ...this.identityFields(),
      });
      return;
    }

    let bodyText: string;
    try {
      bodyText = await readBoundedBody(req, this.maxRequestBodyBytes);
    } catch (err) {
      if (this.closing || this.stopped) {
        this.respondJson(res, 503, {
          error: 'Receiver is closing; new job admissions are refused',
          code: 'RECEIVER_CLOSING',
          ...this.identityFields(),
        });
        return;
      }
      const code = err instanceof ComputeAllocationError ? err.code : 'INVALID_INPUT';
      const status = code === 'ARTIFACT_SIZE_EXCEEDED' ? 413 : 400;
      this.respondJson(res, status, {
        error: err instanceof Error ? err.message : String(err),
        code,
        ...this.identityFields(),
      });
      return;
    }

    // Re-check closing fence and live authorization immediately after awaiting request body.
    if (this.closing || this.stopped) {
      this.respondJson(res, 503, {
        error: 'Receiver is closing; new job admissions are refused',
        code: 'RECEIVER_CLOSING',
        ...this.identityFields(),
      });
      return;
    }
    const liveAuth = this.authenticate(req);
    if (!liveAuth.ok) {
      this.respondJson(res, 401, {
        error: liveAuth.error,
        code: liveAuth.code,
        ...this.identityFields(),
      });
      return;
    }

    let body: Record<string, unknown>;
    try {
      const parsed: unknown = JSON.parse(bodyText || '{}');
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        this.respondJson(res, 400, {
          error: 'Request body must be a JSON object',
          code: 'INVALID_INPUT',
          ...this.identityFields(),
        });
        return;
      }
      body = parsed as Record<string, unknown>;
    } catch {
      this.respondJson(res, 400, {
        error: 'Malformed JSON body',
        code: 'INVALID_INPUT',
        ...this.identityFields(),
      });
      return;
    }

    if (body.operationId !== undefined) {
      if (typeof body.operationId !== 'string' || body.operationId.trim() !== jobId) {
        this.respondJson(res, 400, {
          error: 'Body operationId does not match route jobId',
          code: 'INVALID_INPUT',
          ...this.identityFields(),
        });
        return;
      }
    }
    if (body.externalInstanceRef !== undefined) {
      if (typeof body.externalInstanceRef !== 'string') {
        this.respondJson(res, 400, {
          error: 'Body externalInstanceRef must be a string when provided',
          code: 'INVALID_INPUT',
          ...this.identityFields(),
        });
        return;
      }
      if (body.externalInstanceRef.trim() !== this.expectedExternalInstanceRef) {
        this.respondJson(res, 403, {
          error: `Instance ref mismatch: receiver is bound to ${this.expectedExternalInstanceRef}`,
          code: 'IDENTITY_MISMATCH',
          ...this.identityFields(),
        });
        return;
      }
    }
    if (body.allocationId !== undefined) {
      if (typeof body.allocationId !== 'string') {
        this.respondJson(res, 400, {
          error: 'Body allocationId must be a string when provided',
          code: 'INVALID_INPUT',
          ...this.identityFields(),
        });
        return;
      }
      if (body.allocationId.trim() !== this.allocationId) {
        this.respondJson(res, 403, {
          error: `Allocation mismatch: receiver is bound to ${this.allocationId}`,
          code: 'IDENTITY_MISMATCH',
          ...this.identityFields(),
        });
        return;
      }
    }
    if (body.bindingId !== undefined) {
      if (typeof body.bindingId !== 'string') {
        this.respondJson(res, 400, {
          error: 'Body bindingId must be a string when provided',
          code: 'INVALID_INPUT',
          ...this.identityFields(),
        });
        return;
      }
      if (body.bindingId.trim() !== this.bindingId) {
        this.respondJson(res, 403, {
          error: `Binding mismatch: receiver is bound to ${this.bindingId}`,
          code: 'IDENTITY_MISMATCH',
          ...this.identityFields(),
        });
        return;
      }
    }
    if (body.instanceId !== undefined) {
      if (typeof body.instanceId !== 'string') {
        this.respondJson(res, 400, {
          error: 'Body instanceId must be a string when provided',
          code: 'INVALID_INPUT',
          ...this.identityFields(),
        });
        return;
      }
      if (body.instanceId.trim() !== this.instanceId) {
        this.respondJson(res, 403, {
          error: `Instance ID mismatch: receiver is bound to ${this.instanceId}`,
          code: 'IDENTITY_MISMATCH',
          ...this.identityFields(),
        });
        return;
      }
    }

    const command = typeof body.command === 'string' ? body.command.trim() : '';
    if (!command || /[\0\r\n]/.test(command)) {
      this.respondJson(res, 400, {
        error: 'command must be a non-empty single-line string',
        code: 'INVALID_INPUT',
        ...this.identityFields(),
      });
      return;
    }
    if (!ALLOWED_RECEIVER_COMMANDS.has(command)) {
      this.respondJson(res, 400, {
        error: `Disallowed command '${command}': receiver permits only 'scoped-validation' or '/bin/sh' with an approved validation script`,
        code: 'INVALID_INPUT',
        ...this.identityFields(),
      });
      return;
    }

    if (body.args !== undefined && !Array.isArray(body.args)) {
      this.respondJson(res, 400, {
        error: 'args must be an array of strings when provided',
        code: 'INVALID_INPUT',
        ...this.identityFields(),
      });
      return;
    }
    const rawArgs = Array.isArray(body.args) ? body.args : [];
    if (rawArgs.length > MAX_JOB_ARGS) {
      this.respondJson(res, 400, {
        error: `Too many job args (max ${MAX_JOB_ARGS})`,
        code: 'INVALID_INPUT',
        ...this.identityFields(),
      });
      return;
    }
    const args: string[] = [];
    for (const arg of rawArgs) {
      if (typeof arg !== 'string' || /[\0\r\n]/.test(arg) || arg.length > MAX_JOB_ARG_LENGTH) {
        this.respondJson(res, 400, {
          error: 'All job args must be bounded single-line strings',
          code: 'INVALID_INPUT',
          ...this.identityFields(),
        });
        return;
      }
      args.push(arg);
    }
    if (command === '/bin/sh') {
      if (args.length === 0 || !ALLOWED_SH_VALIDATION_SCRIPTS.has(args[0]!)) {
        this.respondJson(res, 400, {
          error: "Command '/bin/sh' requires args[0] to be strictly '/workspace/in/creative-studio/run-validation.sh' or '/workspace/in/local-ai/run-validation.sh'",
          code: 'INVALID_INPUT',
          ...this.identityFields(),
        });
        return;
      }
    }

    let delayFromArgs: number | undefined;
    try {
      delayFromArgs = parseValidatedDelayMsFromArgs(args);
    } catch (err) {
      this.respondJson(res, 400, {
        error: err instanceof Error ? err.message : 'Invalid --delay-ms argument',
        code: 'INVALID_INPUT',
        ...this.identityFields(),
      });
      return;
    }

    const timeoutSeconds = typeof body.timeoutSeconds === 'number' ? body.timeoutSeconds : 30;
    if (!Number.isInteger(timeoutSeconds) || timeoutSeconds < 1 || timeoutSeconds > this.maxJobTimeoutSeconds) {
      this.respondJson(res, 400, {
        error: `timeoutSeconds must be an integer within 1..${this.maxJobTimeoutSeconds}`,
        code: 'INVALID_INPUT',
        ...this.identityFields(),
      });
      return;
    }

    let rawEnv: Record<string, string> | undefined;
    if (body.env !== undefined) {
      if (!body.env || typeof body.env !== 'object' || Array.isArray(body.env)) {
        this.respondJson(res, 400, {
          error: 'env must be a string map when provided',
          code: 'INVALID_INPUT',
          ...this.identityFields(),
        });
        return;
      }
      rawEnv = {};
      for (const [k, v] of Object.entries(body.env as Record<string, unknown>)) {
        if (!SAFE_ENV_KEY_PATTERN.test(k) || typeof v !== 'string' || /[\0\r\n]/.test(v)) {
          this.respondJson(res, 400, {
            error: `Invalid env entry: ${k}`,
            code: 'INVALID_INPUT',
            ...this.identityFields(),
          });
          return;
        }
        rawEnv[k] = v;
      }
    }

    // Run credential & runtime-control guard FIRST so credential-looking env/args fail closed with
    // 403 AMBIENT_CREDENTIALS_FORBIDDEN while runtime-control env keys fail closed with 400 INVALID_INPUT.
    try {
      assertZeroCredentialMountOrEnv({ env: rawEnv, args }, this.guardRoots);
    } catch (err) {
      const code = err instanceof ComputeAllocationError ? err.code : 'AMBIENT_CREDENTIALS_FORBIDDEN';
      const status = code === 'INVALID_INPUT' ? 400 : 403;
      this.respondJson(res, status, {
        error: err instanceof Error ? err.message : 'Credential guard refused job payload',
        code,
        ...this.identityFields(),
      });
      return;
    }

    // Strictly enforce the narrow typed validation env allowlist (reject NODE_OPTIONS, LD_PRELOAD, PATH, BASH_ENV, arbitrary keys, etc. pre-spawn).
    let delayFromEnv: number | undefined;
    let validationLabel: string | undefined;
    if (rawEnv) {
      for (const [k, v] of Object.entries(rawEnv)) {
        if (!ALLOWED_RECEIVER_ENV_KEYS.has(k)) {
          this.respondJson(res, 400, {
            error: `Disallowed env key '${k}': only LATTICE_VALIDATION_DELAY_MS and LATTICE_VALIDATION_LABEL are permitted`,
            code: 'INVALID_INPUT',
            ...this.identityFields(),
          });
          return;
        }
        if (k === 'LATTICE_VALIDATION_DELAY_MS') {
          try {
            delayFromEnv = parseValidatedDelayMsString(v, 'LATTICE_VALIDATION_DELAY_MS');
          } catch (err) {
            this.respondJson(res, 400, {
              error: err instanceof Error ? err.message : 'Invalid LATTICE_VALIDATION_DELAY_MS value',
              code: 'INVALID_INPUT',
              ...this.identityFields(),
            });
            return;
          }
        } else if (k === 'LATTICE_VALIDATION_LABEL') {
          if (!VALIDATION_LABEL_PATTERN.test(v)) {
            this.respondJson(res, 400, {
              error: 'LATTICE_VALIDATION_LABEL must match /^[A-Za-z0-9._:-]{1,64}$/',
              code: 'INVALID_INPUT',
              ...this.identityFields(),
            });
            return;
          }
          validationLabel = v;
        }
      }
    }

    if (body.files !== undefined && !Array.isArray(body.files)) {
      this.respondJson(res, 400, {
        error: 'files must be an array when provided',
        code: 'INVALID_INPUT',
        ...this.identityFields(),
      });
      return;
    }
    const rawFiles = Array.isArray(body.files) ? body.files : [];
    if (rawFiles.length > this.maxStagedFiles) {
      this.respondJson(res, 400, {
        error: `Too many staged files (max ${this.maxStagedFiles})`,
        code: 'INVALID_INPUT',
        ...this.identityFields(),
      });
      return;
    }

    const jobRoot = path.join(this.workspaceRoot, 'jobs', jobId);
    const inDir = path.join(jobRoot, 'in');
    const outDir = path.join(jobRoot, 'out');

    const verifiedFiles: Array<{ readonly relativePath: string; readonly targetPath: string; readonly bytes: Buffer }> = [];
    const seenNormalizedPaths = new Set<string>();
    let totalStagedBytes = 0;

    for (const rawFile of rawFiles) {
      if (!rawFile || typeof rawFile !== 'object' || Array.isArray(rawFile)) {
        this.respondJson(res, 400, {
          error: 'Each staged file must be an object',
          code: 'INVALID_INPUT',
          ...this.identityFields(),
        });
        return;
      }
      const f = rawFile as Record<string, unknown>;
      const relPath = typeof f.relativePath === 'string' ? f.relativePath : '';
      try {
        assertSafeComputeRelativePath(relPath, 'receiver staged file');
      } catch (err) {
        this.respondJson(res, 400, {
          error: err instanceof Error ? err.message : 'Unsafe staged file path',
          code: 'UNSAFE_PATH',
          ...this.identityFields(),
        });
        return;
      }
      const posixRel = path.posix.normalize(relPath.replace(/\\/g, '/'));
      const normalizedKey = posixRel.toLowerCase();
      if (seenNormalizedPaths.has(normalizedKey)) {
        this.respondJson(res, 400, {
          error: `Duplicate staged file relativePath: ${posixRel}`,
          code: 'INVALID_INPUT',
          ...this.identityFields(),
        });
        return;
      }
      seenNormalizedPaths.add(normalizedKey);

      const targetPath = path.resolve(inDir, posixRel);
      if (!isStrictlyInsideDir(inDir, targetPath)) {
        this.respondJson(res, 400, {
          error: `Staged file escapes in/ sandbox: ${relPath}`,
          code: 'UNSAFE_PATH',
          ...this.identityFields(),
        });
        return;
      }

      let bytes: Buffer;
      if (typeof f.contentBase64 === 'string') {
        const decoded = decodeStrictBase64(f.contentBase64);
        if (!decoded) {
          this.respondJson(res, 400, {
            error: `Malformed base64 for staged file ${relPath}`,
            code: 'INVALID_INPUT',
            ...this.identityFields(),
          });
          return;
        }
        bytes = decoded;
      } else if (typeof f.contentUtf8 === 'string') {
        bytes = Buffer.from(f.contentUtf8, 'utf8');
      } else {
        this.respondJson(res, 400, {
          error: `Staged file '${relPath}' requires inline contentBase64 or contentUtf8`,
          code: 'INVALID_INPUT',
          ...this.identityFields(),
        });
        return;
      }

      const declaredSize = typeof f.sizeBytes === 'number' ? f.sizeBytes : -1;
      if (!Number.isInteger(declaredSize) || bytes.byteLength !== declaredSize) {
        this.respondJson(res, 400, {
          error: `Staged file '${relPath}' sizeBytes (${String(f.sizeBytes)}) does not match payload (${bytes.byteLength})`,
          code: 'INVALID_INPUT',
          ...this.identityFields(),
        });
        return;
      }
      if (bytes.byteLength > this.maxArtifactBytes) {
        this.respondJson(res, 413, {
          error: `Staged file '${relPath}' (${bytes.byteLength} bytes) exceeds maxArtifactBytes (${this.maxArtifactBytes})`,
          code: 'ARTIFACT_SIZE_EXCEEDED',
          ...this.identityFields(),
        });
        return;
      }
      totalStagedBytes += bytes.byteLength;
      if (totalStagedBytes > this.maxStagedTotalBytes) {
        this.respondJson(res, 413, {
          error: `Total staged input size (${totalStagedBytes} bytes) exceeds maxStagedTotalBytes (${this.maxStagedTotalBytes})`,
          code: 'ARTIFACT_SIZE_EXCEEDED',
          ...this.identityFields(),
        });
        return;
      }

      const declaredSha = typeof f.sha256 === 'string' ? f.sha256 : '';
      const computedSha = createHash('sha256').update(bytes).digest('hex');
      if (!constantTimeHexDigestMatch(declaredSha, computedSha)) {
        this.respondJson(res, 400, {
          error: `Staged file '${relPath}' SHA-256 mismatch`,
          code: 'HASH_MISMATCH',
          ...this.identityFields(),
        });
        return;
      }
      verifiedFiles.push({ relativePath: posixRel, targetPath, bytes });
    }

    // Reject file/directory prefix collisions (e.g. staging both 'a' and 'a/b') before touching disk.
    for (const file of verifiedFiles) {
      const prefix = `${file.relativePath.toLowerCase()}/`;
      for (const other of verifiedFiles) {
        if (other !== file && other.relativePath.toLowerCase().startsWith(prefix)) {
          this.respondJson(res, 400, {
            error: `Conflicting staged file/directory paths: '${file.relativePath}' and '${other.relativePath}'`,
            code: 'INVALID_INPUT',
            ...this.identityFields(),
          });
          return;
        }
      }
    }

    // === SYNCHRONOUS ADMISSION CRITICAL SECTION (ZERO awaits from here through spawn!) ===
    if (this.closing || this.stopped) {
      this.respondJson(res, 503, {
        error: 'Receiver is closing; new job admissions are refused',
        code: 'RECEIVER_CLOSING',
        ...this.identityFields(),
      });
      return;
    }
    const admissionAuth = this.authenticate(req);
    if (!admissionAuth.ok) {
      this.respondJson(res, 401, {
        error: admissionAuth.error,
        code: admissionAuth.code,
        ...this.identityFields(),
      });
      return;
    }
    const current = this.jobs.get(jobId);
    if (current) {
      const isActive = current.status === 'reserving' || current.status === 'running';
      this.respondJson(res, 409, {
        error: isActive
          ? `Job ${jobId} is already running`
          : `Job ${jobId} has already settled (status=${current.status})`,
        code: isActive ? 'JOB_ALREADY_RUNNING' : 'JOB_ALREADY_SETTLED',
        jobId,
        operationId: jobId,
        priorStatus: current.status,
        ...this.identityFields(),
      });
      return;
    }

    const jobRecord: ReceiverJobRecord = {
      jobId,
      inDir,
      outDir,
      status: 'reserving',
      exitCode: null,
      cancelRequested: false,
      timedOut: false,
    };
    this.jobs.set(jobId, jobRecord);

    let child: ChildProcess;
    let stdoutText = '';
    let stderrText = '';
    let resolveExit!: () => void;
    let timeoutTimer: ReturnType<typeof setTimeout>;
    let exitCodePromise: Promise<number>;

    try {
      // Prepare clean sandboxed in/ and out/ directories and stage verified input files with symlink guards.
      fs.rmSync(jobRoot, { recursive: true, force: true });
      fs.mkdirSync(inDir, { recursive: true });
      fs.mkdirSync(outDir, { recursive: true });
      for (const file of verifiedFiles) {
        assertNoSymlinkSegmentsInsideRoot(inDir, file.targetPath, {
          requireLeafFile: false,
          checkParentRealpath: false,
          label: `staged input '${file.relativePath}'`,
        });
        fs.mkdirSync(path.dirname(file.targetPath), { recursive: true });
        assertNoSymlinkSegmentsInsideRoot(inDir, file.targetPath, {
          requireLeafFile: false,
          checkParentRealpath: true,
          label: `staged input '${file.relativePath}'`,
        });
        fs.writeFileSync(file.targetPath, file.bytes);
      }

      const delayMs = delayFromArgs ?? delayFromEnv ?? 0;
      const consumerHint = inferConsumerHint(command, args);
      const childEnv = buildTrustedChildEnv({
        jobId,
        allocationId: this.allocationId,
        bindingId: this.bindingId,
        instanceId: this.instanceId,
        inDir,
        outDir,
        consumerHint,
        delayMs,
        ...(validationLabel ? { validationLabel } : {}),
      });

      child = spawn(process.execPath, ['-e', SCOPED_VALIDATION_WORKER_SCRIPT], {
        cwd: inDir,
        env: childEnv,
        shell: false,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      });

      const maxLogBytes = 64 * 1024;
      child.stdout?.on('data', (chunk: Buffer | string) => {
        if (stdoutText.length < maxLogBytes) {
          stdoutText += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        }
      });
      child.stderr?.on('data', (chunk: Buffer | string) => {
        if (stderrText.length < maxLogBytes) {
          stderrText += Buffer.isBuffer(chunk) ? chunk.toString('utf8') : String(chunk);
        }
      });

      const exitPromise = new Promise<void>((resolve) => {
        resolveExit = resolve;
      });
      jobRecord.child = child;
      jobRecord.exitPromise = exitPromise;
      jobRecord.status = 'running';

      timeoutTimer = setTimeout(() => {
        if (jobRecord.status === 'running') {
          jobRecord.timedOut = true;
          void this.terminateChildProcess(jobRecord);
        }
      }, timeoutSeconds * 1000);
      if (typeof (timeoutTimer as { unref?: () => void }).unref === 'function') {
        (timeoutTimer as { unref: () => void }).unref();
      }

      exitCodePromise = new Promise<number>((resolve) => {
        let finished = false;
        const done = (code: number): void => {
          if (finished) return;
          finished = true;
          clearTimeout(timeoutTimer);
          jobRecord.child = undefined;
          jobRecord.exitCode = code;
          if (jobRecord.cancelRequested) {
            jobRecord.status = 'cancelled';
          } else if (jobRecord.timedOut) {
            jobRecord.status = 'timed_out';
          } else {
            jobRecord.status = code === 0 ? 'completed' : 'failed';
          }
          resolveExit();
          resolve(code);
        };
        child.once('error', () => done(1));
        child.once('close', (code) => done(typeof code === 'number' ? code : (jobRecord.cancelRequested ? 130 : 1)));
      });
    } catch (err) {
      jobRecord.child = undefined;
      jobRecord.status = 'failed';
      const code = err instanceof ComputeAllocationError ? err.code : 'INTERNAL_ERROR';
      const status = code === 'UNSAFE_PATH' || code === 'INVALID_INPUT' ? 400 : 500;
      this.respondJson(res, status, {
        error: err instanceof Error ? err.message : String(err),
        code,
        jobId,
        operationId: jobId,
        ...this.identityFields(),
      });
      return;
    }
    // === END SYNCHRONOUS ADMISSION CRITICAL SECTION ===

    const exitCode = await exitCodePromise;

    if (jobRecord.cancelRequested) {
      this.respondJson(res, 409, {
        ok: false,
        jobId,
        operationId: jobId,
        ...this.identityFields(),
        exitCode: 130,
        status: 'cancelled',
        summary: `Job ${jobId} was cancelled`,
        artifacts: [],
      });
      return;
    }

    if (jobRecord.timedOut) {
      this.respondJson(res, 504, {
        ok: false,
        jobId,
        operationId: jobId,
        ...this.identityFields(),
        exitCode: 124,
        status: 'timed_out',
        summary: `Job ${jobId} timed out after ${timeoutSeconds}s`,
        artifacts: [],
      });
      return;
    }

    let artifacts: GcpScopedWorkloadReceiverArtifactSummary[];
    try {
      artifacts = this.collectOutArtifacts(outDir, false);
    } catch (err) {
      const code = err instanceof ComputeAllocationError ? err.code : 'INTERNAL_ERROR';
      const status = code === 'ARTIFACT_SIZE_EXCEEDED' ? 413 : code === 'UNSAFE_PATH' ? 400 : 500;
      this.respondJson(res, status, {
        error: err instanceof Error ? err.message : String(err),
        code,
        jobId,
        operationId: jobId,
        ...this.identityFields(),
      });
      return;
    }

    const trimmedOut = stdoutText.trim().slice(0, 400);
    const trimmedErr = stderrText.trim().slice(0, 400);
    const summary = trimmedOut
      || trimmedErr
      || `Scoped validation job ${jobId} exited with code ${exitCode}`;

    this.respondJson(res, 200, {
      ok: exitCode === 0,
      jobId,
      operationId: jobId,
      ...this.identityFields(),
      exitCode,
      status: jobRecord.status,
      summary,
      artifacts,
    });
  }

  private async terminateChildProcess(job: ReceiverJobRecord): Promise<void> {
    const child = job.child;
    if (!child) return;
    try {
      child.kill('SIGTERM');
    } catch {
      // Child may already have exited.
    }
    const graceTimer = setTimeout(() => {
      if (job.child) {
        try {
          job.child.kill('SIGKILL');
        } catch {
          // Best-effort escalation.
        }
      }
    }, 500);
    if (typeof (graceTimer as { unref?: () => void }).unref === 'function') {
      (graceTimer as { unref: () => void }).unref();
    }
    try {
      if (job.exitPromise) {
        await Promise.race([
          job.exitPromise,
          new Promise<void>((resolve) => {
            const limit = setTimeout(resolve, 3_000);
            if (typeof (limit as { unref?: () => void }).unref === 'function') {
              (limit as { unref: () => void }).unref();
            }
          }),
        ]);
      }
    } finally {
      clearTimeout(graceTimer);
    }
  }

  private async handleCancelJob(jobId: string, req: http.IncomingMessage, res: http.ServerResponse): Promise<void> {
    if (!SAFE_ID_PATTERN.test(jobId)) {
      this.respondJson(res, 400, {
        error: `Invalid jobId: ${jobId}`,
        code: 'INVALID_INPUT',
        ...this.identityFields(),
      });
      return;
    }
    // Validate any redundant selectors before touching a running job.
    try {
      const raw = await readBoundedBody(req, Math.min(this.maxRequestBodyBytes, 64 * 1024));
      const body = raw ? JSON.parse(raw) : {};
      if (!body || typeof body !== 'object' || Array.isArray(body)
        || (body.operationId !== undefined && body.operationId !== jobId)
        || (body.externalInstanceRef !== undefined && body.externalInstanceRef !== this.expectedExternalInstanceRef)) {
        this.respondJson(res, 403, { code: 'IDENTITY_MISMATCH', error: 'Cancel recipient mismatch' });
        return;
      }
    } catch {
      this.respondJson(res, 400, {
        error: 'Invalid cancel request body',
        code: 'INVALID_INPUT',
        ...this.identityFields(),
      });
      return;
    }

    // Re-check live authorization after body drain.
    const liveAuth = this.authenticate(req);
    if (!liveAuth.ok) {
      this.respondJson(res, 401, {
        error: liveAuth.error,
        code: liveAuth.code,
        ...this.identityFields(),
      });
      return;
    }

    const job = this.jobs.get(jobId);
    if (!job) {
      const response: GcpScopedWorkloadReceiverCancelResponse = {
        cancelled: false,
        status: 'not_found',
        workloadExited: false,
        allocationReusable: false,
        ...this.identityFields(),
        detail: `Job ${jobId} not found on receiver`,
      };
      this.respondJson(res, 200, response);
      return;
    }

    if (job.status === 'reserving') {
      job.cancelRequested = true;
      const response: GcpScopedWorkloadReceiverCancelResponse = {
        cancelled: false,
        status: 'reserving',
        workloadExited: false,
        allocationReusable: false,
        ...this.identityFields(),
        detail: `Job ${jobId} is still reserving; cancel requested without confirmed process exit`,
      };
      this.respondJson(res, 200, response);
      return;
    }

    if (job.status === 'running' || job.child !== undefined) {
      job.cancelRequested = true;
      await this.terminateChildProcess(job);
      const exited = job.child === undefined;
      const response: GcpScopedWorkloadReceiverCancelResponse = {
        cancelled: exited,
        status: exited ? 'cancelled' : 'running',
        workloadExited: exited,
        allocationReusable: exited,
        ...this.identityFields(),
        detail: exited
          ? `Job ${jobId} child process terminated cleanly; allocation remains reusable`
          : `Job ${jobId} child process did not confirm exit within grace period`,
      };
      this.respondJson(res, 200, response);
      return;
    }

    const response: GcpScopedWorkloadReceiverCancelResponse = {
      cancelled: true,
      status: job.status,
      workloadExited: true,
      allocationReusable: true,
      ...this.identityFields(),
      detail: `Job ${jobId} already settled (status=${job.status}); cancel acknowledged idempotently`,
    };
    this.respondJson(res, 200, response);
  }

  private collectOutArtifacts(outDir: string, includeContent: boolean): GcpScopedWorkloadReceiverArtifactSummary[] {
    if (!fs.existsSync(outDir)) {
      return [];
    }
    const rootStat = fs.lstatSync(outDir);
    if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
      throw new ComputeAllocationError('UNSAFE_PATH', 'Job out/ directory must be a real non-symlink directory');
    }
    const realOutDir = fs.realpathSync(outDir);
    const discovered: GcpScopedWorkloadReceiverArtifactSummary[] = [];
    let totalBytes = 0;

    const walk = (dir: string, relPrefix: string): void => {
      const entries = fs.readdirSync(dir, { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name));
      for (const entry of entries) {
        const full = path.join(dir, entry.name);
        const stat = fs.lstatSync(full);
        if (stat.isSymbolicLink()) {
          throw new ComputeAllocationError('UNSAFE_PATH', `Refusing symlink inside job out/ directory: ${entry.name}`);
        }
        const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
        if (stat.isDirectory()) {
          const realSub = fs.realpathSync(full);
          if (!isStrictlyInsideDir(realOutDir, realSub)) {
            throw new ComputeAllocationError('UNSAFE_PATH', `Artifact directory escaped out/: ${rel}`);
          }
          walk(full, rel);
          continue;
        }
        if (!stat.isFile()) continue;
        if (discovered.length >= MAX_COLLECTED_ARTIFACTS) {
          throw new ComputeAllocationError('ARTIFACT_SIZE_EXCEEDED', `Artifact count exceeded limit (${MAX_COLLECTED_ARTIFACTS})`);
        }
        assertSafeComputeRelativePath(rel, 'receiver artifact relativePath');
        if (!isStrictlyInsideDir(outDir, full)) {
          throw new ComputeAllocationError('UNSAFE_PATH', `Artifact path escaped out/: ${rel}`);
        }
        const realFull = fs.realpathSync(full);
        if (!isStrictlyInsideDir(realOutDir, realFull)) {
          throw new ComputeAllocationError('UNSAFE_PATH', `Artifact realpath escaped out/: ${rel}`);
        }
        if (stat.size > this.maxArtifactBytes) {
          throw new ComputeAllocationError(
            'ARTIFACT_SIZE_EXCEEDED',
            `Artifact ${rel} (${stat.size} bytes) exceeds maxArtifactBytes (${this.maxArtifactBytes})`,
          );
        }
        totalBytes += stat.size;
        if (totalBytes > this.maxTotalArtifactsBytes) {
          throw new ComputeAllocationError(
            'ARTIFACT_SIZE_EXCEEDED',
            `Total artifact size (${totalBytes} bytes) exceeds maxTotalArtifactsBytes (${this.maxTotalArtifactsBytes})`,
          );
        }
        const bytes = fs.readFileSync(realFull);
        const sha256 = createHash('sha256').update(bytes).digest('hex');
        discovered.push({
          relativePath: rel,
          sizeBytes: bytes.byteLength,
          sha256,
          mediaType: inferMediaTypeFromPath(rel),
          ...(includeContent ? { contentBase64: bytes.toString('base64') } : {}),
        });
      }
    };

    walk(outDir, '');
    return discovered;
  }

  private handleGetArtifacts(jobId: string, parsedUrl: URL, res: http.ServerResponse): void {
    if (!SAFE_ID_PATTERN.test(jobId)) {
      this.respondJson(res, 400, {
        error: `Invalid jobId: ${jobId}`,
        code: 'INVALID_INPUT',
        ...this.identityFields(),
      });
      return;
    }
    const job = this.jobs.get(jobId);
    if (!job) {
      this.respondJson(res, 404, {
        error: `Job ${jobId} not found`,
        code: 'NOT_FOUND',
        ...this.identityFields(),
      });
      return;
    }

    const requestedPath = parsedUrl.searchParams.get('path');
    if (requestedPath !== null) {
      try {
        assertSafeComputeRelativePath(requestedPath, 'receiver artifact query path');
      } catch (err) {
        this.respondJson(res, 400, {
          error: err instanceof Error ? err.message : 'Unsafe artifact path',
          code: 'UNSAFE_PATH',
          ...this.identityFields(),
        });
        return;
      }
      const posixRel = path.posix.normalize(requestedPath.replace(/\\/g, '/'));
      const fullPath = path.resolve(job.outDir, posixRel);
      let checked: { readonly exists: boolean; readonly stat?: fs.Stats; readonly realPath?: string };
      try {
        checked = assertNoSymlinkSegmentsInsideRoot(job.outDir, fullPath, {
          requireLeafFile: true,
          label: `artifact '${posixRel}'`,
        });
      } catch (err) {
        const code = err instanceof ComputeAllocationError ? err.code : 'UNSAFE_PATH';
        this.respondJson(res, 400, {
          error: err instanceof Error ? err.message : `Unsafe artifact path: ${requestedPath}`,
          code,
          ...this.identityFields(),
        });
        return;
      }
      if (!checked.exists || !checked.stat || !checked.realPath) {
        this.respondJson(res, 404, {
          error: `Artifact not found: ${posixRel}`,
          code: 'NOT_FOUND',
          ...this.identityFields(),
        });
        return;
      }
      if (checked.stat.size > this.maxArtifactBytes) {
        this.respondJson(res, 413, {
          error: `Artifact ${posixRel} exceeds maxArtifactBytes (${this.maxArtifactBytes})`,
          code: 'ARTIFACT_SIZE_EXCEEDED',
          ...this.identityFields(),
        });
        return;
      }
      const bytes = fs.readFileSync(checked.realPath);
      this.respondJson(res, 200, {
        jobId,
        ...this.identityFields(),
        artifact: {
          relativePath: posixRel,
          sizeBytes: bytes.byteLength,
          sha256: createHash('sha256').update(bytes).digest('hex'),
          mediaType: inferMediaTypeFromPath(posixRel),
          contentBase64: bytes.toString('base64'),
        },
      });
      return;
    }

    const includeContent = parsedUrl.searchParams.get('includeContent') !== 'false';
    try {
      const artifacts = this.collectOutArtifacts(job.outDir, includeContent);
      this.respondJson(res, 200, {
        jobId,
        ...this.identityFields(),
        artifacts,
      });
    } catch (err) {
      const code = err instanceof ComputeAllocationError ? err.code : 'INTERNAL_ERROR';
      const status = code === 'ARTIFACT_SIZE_EXCEEDED' ? 413 : code === 'UNSAFE_PATH' ? 400 : 500;
      this.respondJson(res, status, {
        error: err instanceof Error ? err.message : String(err),
        code,
        ...this.identityFields(),
      });
    }
  }
}

export function createGcpScopedWorkloadReceiver(
  options: GcpScopedWorkloadReceiverOptions,
): GcpScopedWorkloadReceiver {
  return new GcpScopedWorkloadReceiver(options);
}
