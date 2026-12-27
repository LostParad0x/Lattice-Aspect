import path from 'node:path';
import { z } from 'zod';

/**
 * Locked WP-0 contracts for the Lattice Aspect unified process & Win32/POSIX custody substrate (`server/process/`).
 * Decision 5B: standalone Rust Win32 custody broker (`native/lattice-process-broker`) over framed JSON-stdio
 * (`Win32BrokerProtocolV1`), with `runtime-job.ts` PowerShell C# retained as Phase 1 fallback.
 */

export const WIN32_BROKER_PROTOCOL_VERSION = 1 as const;
export const WIN32_BROKER_MAX_FRAME_BYTES = 4_000_000 as const;
export const WIN32_BROKER_MAX_BUFFER_BYTES = 4_000_000 as const;
export const WIN32_BROKER_MAX_REQUEST_ID = 2_147_483_647 as const;
export const WIN32_PROBE_JOB_PREFIX = 'Global\\LatticeAspect.OpenCodeProbe.' as const;

export const WIN32_JOB_LIMIT_FLAGS = {
  ACTIVE_PROCESS: 0x0008,
  DIE_ON_UNHANDLED_EXCEPTION: 0x0400,
  BREAKAWAY_OK: 0x0800,
  SILENT_BREAKAWAY_OK: 0x1000,
  KILL_ON_JOB_CLOSE: 0x2000,
} as const;

export type WorkloadKind =
  | 'turn_managed'
  | 'terminal_interactive'
  | 'command_bounded'
  | 'local_mcp'
  | 'daemon_long_lived'
  | 'probe_oneshot'
  | 'detached_leave_running';

export type BrokerExitDisposition = 'survive_and_reclaim' | 'terminate_tree' | 'unaffected';
export type ServiceExitDisposition = 'terminate_tree' | 'survive_detached';

export interface WorkloadLifetimePolicy {
  kind: WorkloadKind;
  onBrokerExit: BrokerExitDisposition;
  onServiceExit: ServiceExitDisposition;
  /** Proposed WP-2 default grace window before forced escalation; callers may override per workload. */
  cooperativeGraceMs: number;
  holdChildrenAfterNormalExit: boolean;
  /** Proposed WP-2 default bounded stdout/stderr cap; callers may override per workload. */
  maxOutputBytes: number;
  allowBreakaway: boolean;
  /** Whether a broker holding this workload can be replaced cleanly while the workload is active. */
  brokerReplaceable: boolean;
  activeProcessLimit?: number;
}

export const DEFAULT_WORKLOAD_POLICIES: Readonly<Record<WorkloadKind, WorkloadLifetimePolicy>> = {
  turn_managed: {
    kind: 'turn_managed',
    onBrokerExit: 'survive_and_reclaim',
    onServiceExit: 'terminate_tree',
    cooperativeGraceMs: 7000,
    holdChildrenAfterNormalExit: true,
    maxOutputBytes: 4 * 1024 * 1024,
    allowBreakaway: true,
    brokerReplaceable: true,
  },
  terminal_interactive: {
    kind: 'terminal_interactive',
    onBrokerExit: 'terminate_tree',
    onServiceExit: 'terminate_tree',
    cooperativeGraceMs: 3000,
    holdChildrenAfterNormalExit: false,
    maxOutputBytes: 4 * 1024 * 1024,
    allowBreakaway: true,
    brokerReplaceable: false,
  },
  command_bounded: {
    kind: 'command_bounded',
    onBrokerExit: 'terminate_tree',
    onServiceExit: 'terminate_tree',
    cooperativeGraceMs: 3000,
    holdChildrenAfterNormalExit: true,
    maxOutputBytes: 4 * 1024 * 1024,
    allowBreakaway: true,
    brokerReplaceable: false,
  },
  local_mcp: {
    kind: 'local_mcp',
    onBrokerExit: 'terminate_tree',
    onServiceExit: 'terminate_tree',
    cooperativeGraceMs: 5000,
    holdChildrenAfterNormalExit: false,
    maxOutputBytes: 4 * 1024 * 1024,
    allowBreakaway: true,
    brokerReplaceable: false,
  },
  daemon_long_lived: {
    kind: 'daemon_long_lived',
    onBrokerExit: 'unaffected',
    onServiceExit: 'terminate_tree',
    cooperativeGraceMs: 5000,
    holdChildrenAfterNormalExit: false,
    maxOutputBytes: 4 * 1024 * 1024,
    allowBreakaway: true,
    brokerReplaceable: true,
  },
  probe_oneshot: {
    kind: 'probe_oneshot',
    onBrokerExit: 'survive_and_reclaim',
    onServiceExit: 'terminate_tree',
    cooperativeGraceMs: 0,
    holdChildrenAfterNormalExit: false,
    maxOutputBytes: 1 * 1024 * 1024,
    allowBreakaway: false,
    brokerReplaceable: true,
    activeProcessLimit: 12,
  },
  detached_leave_running: {
    kind: 'detached_leave_running',
    onBrokerExit: 'unaffected',
    onServiceExit: 'survive_detached',
    cooperativeGraceMs: 0,
    holdChildrenAfterNormalExit: false,
    maxOutputBytes: 0,
    allowBreakaway: true,
    brokerReplaceable: true,
  },
};

export interface Win32JobCustodyProfile {
  preResumeFlags: number;
  postResumeFlags: number;
  heldByBroker: boolean;
  heldByServiceCopy: boolean;
  /** When post-resume CLEAR of KILL_ON_JOB_CLOSE fails (`cleared: false`), the job still carries KILL_ON_JOB_CLOSE until closed. */
  clearedFalseBrokerExit?: BrokerExitDisposition;
  clearKillOnCloseOnSelfExit?: boolean;
  iocpCompletionPort?: boolean;
  activeProcessLimit?: number;
  namedJobPrefix?: string;
}

export const WIN32_JOB_CUSTODY_PROFILES = {
  lifetimeJob: {
    preResumeFlags:
      WIN32_JOB_LIMIT_FLAGS.BREAKAWAY_OK |
      WIN32_JOB_LIMIT_FLAGS.SILENT_BREAKAWAY_OK |
      WIN32_JOB_LIMIT_FLAGS.DIE_ON_UNHANDLED_EXCEPTION |
      WIN32_JOB_LIMIT_FLAGS.KILL_ON_JOB_CLOSE,
    postResumeFlags:
      WIN32_JOB_LIMIT_FLAGS.BREAKAWAY_OK |
      WIN32_JOB_LIMIT_FLAGS.SILENT_BREAKAWAY_OK |
      WIN32_JOB_LIMIT_FLAGS.DIE_ON_UNHANDLED_EXCEPTION |
      WIN32_JOB_LIMIT_FLAGS.KILL_ON_JOB_CLOSE,
    heldByBroker: true,
    heldByServiceCopy: true,
  },
  turn_managed: {
    preResumeFlags: WIN32_JOB_LIMIT_FLAGS.KILL_ON_JOB_CLOSE | WIN32_JOB_LIMIT_FLAGS.BREAKAWAY_OK,
    postResumeFlags: WIN32_JOB_LIMIT_FLAGS.BREAKAWAY_OK,
    heldByBroker: true,
    heldByServiceCopy: true,
    clearedFalseBrokerExit: 'survive_and_reclaim',
  },
  /** Node-spawned managed runtime attached via `own` (no service-held handle copy; non-replaceable while active). */
  turn_managed_node_spawn_own: {
    preResumeFlags: WIN32_JOB_LIMIT_FLAGS.BREAKAWAY_OK,
    postResumeFlags: WIN32_JOB_LIMIT_FLAGS.BREAKAWAY_OK,
    heldByBroker: true,
    heldByServiceCopy: false,
  },
  probe_oneshot: {
    preResumeFlags: WIN32_JOB_LIMIT_FLAGS.KILL_ON_JOB_CLOSE | WIN32_JOB_LIMIT_FLAGS.ACTIVE_PROCESS,
    postResumeFlags: WIN32_JOB_LIMIT_FLAGS.KILL_ON_JOB_CLOSE | WIN32_JOB_LIMIT_FLAGS.ACTIVE_PROCESS,
    heldByBroker: true,
    heldByServiceCopy: true,
    clearedFalseBrokerExit: 'survive_and_reclaim',
    activeProcessLimit: 12,
    namedJobPrefix: WIN32_PROBE_JOB_PREFIX,
  },
  terminal_interactive: {
    preResumeFlags: WIN32_JOB_LIMIT_FLAGS.KILL_ON_JOB_CLOSE | WIN32_JOB_LIMIT_FLAGS.BREAKAWAY_OK,
    postResumeFlags: WIN32_JOB_LIMIT_FLAGS.KILL_ON_JOB_CLOSE | WIN32_JOB_LIMIT_FLAGS.BREAKAWAY_OK,
    heldByBroker: true,
    heldByServiceCopy: false,
    clearKillOnCloseOnSelfExit: true,
  },
  command_bounded: {
    preResumeFlags:
      WIN32_JOB_LIMIT_FLAGS.KILL_ON_JOB_CLOSE |
      WIN32_JOB_LIMIT_FLAGS.BREAKAWAY_OK |
      WIN32_JOB_LIMIT_FLAGS.ACTIVE_PROCESS,
    postResumeFlags:
      WIN32_JOB_LIMIT_FLAGS.KILL_ON_JOB_CLOSE |
      WIN32_JOB_LIMIT_FLAGS.BREAKAWAY_OK |
      WIN32_JOB_LIMIT_FLAGS.ACTIVE_PROCESS,
    heldByBroker: true,
    heldByServiceCopy: false,
    iocpCompletionPort: true,
  },
  local_mcp: {
    preResumeFlags: WIN32_JOB_LIMIT_FLAGS.KILL_ON_JOB_CLOSE | WIN32_JOB_LIMIT_FLAGS.BREAKAWAY_OK,
    postResumeFlags: WIN32_JOB_LIMIT_FLAGS.KILL_ON_JOB_CLOSE | WIN32_JOB_LIMIT_FLAGS.BREAKAWAY_OK,
    heldByBroker: true,
    heldByServiceCopy: false,
    clearKillOnCloseOnSelfExit: true,
  },
  daemon_long_lived: {
    preResumeFlags: WIN32_JOB_LIMIT_FLAGS.BREAKAWAY_OK,
    postResumeFlags: WIN32_JOB_LIMIT_FLAGS.BREAKAWAY_OK,
    heldByBroker: true,
    heldByServiceCopy: false,
  },
  detached_leave_running: {
    preResumeFlags: 0,
    postResumeFlags: 0,
    heldByBroker: false,
    heldByServiceCopy: false,
  },
} as const satisfies Record<string, Win32JobCustodyProfile>;

export interface BrokerRecoveryPolicy {
  reclaimBeforeNewRequests: true;
  maxReclaimTries: number;
  replaceableCheckRequired: true;
  wedgedFallbackToPlainSpawn: true;
  startFailureBackoffMs: number;
}

export const BROKER_RECOVERY_POLICY: Readonly<BrokerRecoveryPolicy> = {
  reclaimBeforeNewRequests: true,
  maxReclaimTries: 3,
  replaceableCheckRequired: true,
  wedgedFallbackToPlainSpawn: true,
  startFailureBackoffMs: 60_000,
};

export const BROKER_TIMEOUTS = {
  readyTimeoutMs: 30_000,
  requestTimeoutMs: 15_000,
  startTimeoutMs: 60_000,
  keyWaitMs: 5_000,
  goneWaitMs: 5_000,
  heldAfterExitMs: 60_000,
} as const;

/** Win32 CreateProcessW codes where Node spawn would fail identically; never retried via fallback spawn. */
export const SPAWN_REFUSALS = [2, 3, 193, 206, 267] as const;
export const SPAWN_REFUSAL_SET: ReadonlySet<number> = new Set(SPAWN_REFUSALS);

export interface StartFailureReport {
  stage: string;
  code: number;
  retry: boolean;
  created?: boolean;
  pid?: number;
  gone?: boolean;
  fallbackPermitted: boolean;
  fallbackReason?: string;
}

export interface VerifiedProcessIdentity {
  pid: number;
  /** Win32 FILETIME 100ns ticks or POSIX monotonic start ticks as a positive unsigned decimal string; blocks PID reuse. */
  createdAtNs: string;
  /** Canonical local absolute executable path verified before resume, reattach, or termination. */
  executablePath: string;
  /** Win32 Job Object custody key or POSIX PGID token. */
  jobHandleId?: string;
}

export type ProcessObservationState = 'same' | 'gone' | 'reused' | 'inaccessible';

export interface ProcessObservation {
  state: ProcessObservationState;
  identity?: VerifiedProcessIdentity;
  detail?: string;
}

export interface ProcessSpawnRequest {
  key: string;
  workload: WorkloadKind;
  policy?: Partial<Omit<WorkloadLifetimePolicy, 'kind'>>;
  executablePath: string;
  args: readonly string[];
  cwd: string;
  env?: Readonly<Record<string, string | undefined>>;
  extraEnvAllowlist?: readonly string[];
  explicitEnvOverrides?: Readonly<Record<string, string | undefined>>;
  stdinMode?: 'pipe' | 'ignore';
  windowsHide?: boolean;
  timeoutMs?: number;
}

export interface ProcessExitResult {
  code: number | null;
  signal: NodeJS.Signals | null;
  timedOut: boolean;
  stdout: string;
  stderr: string;
}

export interface ProcessHandle {
  readonly key: string;
  readonly policy: WorkloadLifetimePolicy;
  readonly identity: Promise<VerifiedProcessIdentity | undefined>;
  readonly exited: Promise<ProcessExitResult>;
  writeStdin(chunk: string | Buffer): void;
  endStdin(): void;
  terminateTree(reason?: string): Promise<BrokerEndJobResult>;
  release(): Promise<'released' | 'kept' | 'detached'>;
}

export interface ProcessHostHealth {
  backend: 'rust-broker-5b' | 'powershell-fallback' | 'posix-pgid';
  ready: boolean;
  serviceVerified?: boolean;
  brokerPid?: number;
  wedgedSince?: string;
  unavailableReason?: string;
}

export interface ProcessHost {
  spawn(request: ProcessSpawnRequest): Promise<ProcessHandle>;
  inspect(target: VerifiedProcessIdentity): Promise<ProcessObservation>;
  terminate(target: VerifiedProcessIdentity): Promise<ProcessObservation>;
  terminateTree(key: string, options?: { adopt?: boolean }): Promise<BrokerEndJobResult>;
  adoptMembers(key: string): Promise<{ adopted: number; missed: number; capHit?: boolean } | undefined>;
  members(key: string): Promise<BrokerJobSnapshot>;
  release(key: string): Promise<'released' | 'kept' | 'detached'>;
  health(): ProcessHostHealth;
  shutdown(): Promise<void>;
}

/**
 * Positive environment allowlist for child processes spawned by Lattice Aspect.
 * Excludes all provider API keys, auth tokens, proxy overrides, and Node/shell preload hooks by default.
 */
export const ENV_ALLOWLIST_KEYS: ReadonlySet<string> = new Set([
  'PATH',
  'PATHEXT',
  'SYSTEMROOT',
  'WINDIR',
  'COMSPEC',
  'TEMP',
  'TMP',
  'HOME',
  'USERPROFILE',
  'HOMEDRIVE',
  'HOMEPATH',
  'APPDATA',
  'LOCALAPPDATA',
  'LANG',
  'LC_ALL',
  'TERM',
  'COLORTERM',
  'TZ',
]);

export interface SanitizeSpawnEnvOptions {
  extraAllowlist?: ReadonlySet<string> | readonly string[];
  explicitOverrides?: Readonly<Record<string, string | undefined>>;
}

export function sanitizeSpawnEnv(source: Readonly<Record<string, string | undefined>>, options: SanitizeSpawnEnvOptions = {}): Record<string, string> {
  const allowed = new Set(ENV_ALLOWLIST_KEYS);
  if (options.extraAllowlist) {
    for (const key of options.extraAllowlist) {
      const upper = key.trim().toUpperCase();
      if (upper) allowed.add(upper);
    }
  }
  const out: Record<string, string> = {};
  const seenUpper = new Set<string>();
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    const upper = key.toUpperCase();
    if (!allowed.has(upper) || seenUpper.has(upper)) continue;
    if (key.includes('\0') || value.includes('\0')) {
      throw Object.assign(new TypeError(`Environment entry '${key}' must not contain null bytes.`), { code: 'ERR_INVALID_ARG_VALUE' });
    }
    seenUpper.add(upper);
    out[key] = value;
  }
  if (options.explicitOverrides) {
    for (const [key, value] of Object.entries(options.explicitOverrides)) {
      const upper = key.toUpperCase();
      for (const existingKey of Object.keys(out)) {
        if (existingKey.toUpperCase() === upper) delete out[existingKey];
      }
      if (value === undefined) continue;
      if (key.includes('\0') || value.includes('\0')) {
        throw Object.assign(new TypeError(`Environment override '${key}' must not contain null bytes.`), { code: 'ERR_INVALID_ARG_VALUE' });
      }
      out[key] = value;
    }
  }
  return out;
}

const CREATED_AT_NS_RE = /^[1-9]\d{0,19}$/;
const UUID_V4_D_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const WIN_DRIVE_ABS_RE = /^[A-Za-z]:[\\/]/;
const WIN_UNC_OR_DEVICE_RE = /^(?:\\\\|\/\/)/;

/**
 * Local absolute executable path check matching `git-safety.ts` & `path-policy.ts`:
 * accepts Windows drive-rooted (`C:\...`) and POSIX single-slash root (`/...`) paths,
 * while rejecting relative paths, drive-relative (`C:foo`), UNC (`\\server\share`), and device (`\\?\`, `\\.\`) paths.
 */
export function isAbsoluteExecutablePath(filePath: string): boolean {
  if (!filePath || filePath.length > 32_768 || filePath.includes('\0') || filePath.trim() !== filePath) return false;
  if (WIN_UNC_OR_DEVICE_RE.test(filePath)) return false;
  if (WIN_DRIVE_ABS_RE.test(filePath)) return path.win32.isAbsolute(filePath);
  if (filePath.startsWith('/') && !filePath.startsWith('//') && filePath.length > 1) return path.posix.isAbsolute(filePath);
  return false;
}

const CreatedAtNsSchema = z.string().regex(CREATED_AT_NS_RE, 'createdAtNs must be a positive 1..20 digit unsigned decimal string');
const AbsoluteExecutablePathSchema = z.string().min(1).max(32_768).refine(isAbsoluteExecutablePath, 'executablePath must be a local absolute path (no UNC, device, or relative paths)');
const PositivePidSchema = z.number().int().min(1).max(0xffff_ffff);
const PositiveRequestIdSchema = z.number().int().min(1).max(WIN32_BROKER_MAX_REQUEST_ID);
const HandleIntSchema = z.number().int().min(1).max(Number.MAX_SAFE_INTEGER);
const OptionalHandleIntSchema = z.number().int().min(0).max(Number.MAX_SAFE_INTEGER);
const NonEmptyStringSchema = z.string().min(1).refine(v => !v.includes('\0'), 'String must not contain NUL bytes');
const EnvBlockEntrySchema = z.string().refine(v => !v.includes('\0') && v.indexOf('=', 1) > 0, 'envBlock entries must be KEY=VALUE strings without NUL bytes');

export const VerifiedProcessIdentitySchema = z.object({
  pid: PositivePidSchema,
  createdAtNs: CreatedAtNsSchema,
  executablePath: AbsoluteExecutablePathSchema,
  jobHandleId: z.string().min(1).max(256).refine(v => !v.includes('\0')).optional(),
}).strict();

export function isValidVerifiedProcessIdentity(value: unknown): value is VerifiedProcessIdentity {
  return VerifiedProcessIdentitySchema.safeParse(value).success;
}

export function assertValidTerminationTarget(target: unknown): asserts target is VerifiedProcessIdentity {
  if (typeof target === 'number') {
    throw Object.assign(new Error(`Refusing bare-PID termination target (${target}); full VerifiedProcessIdentity is required.`), { code: 'INVALID_TERMINATION_TARGET' });
  }
  if (!isValidVerifiedProcessIdentity(target)) {
    throw Object.assign(new Error('Refusing termination target without valid pid, non-zero numeric createdAtNs, and local absolute executablePath.'), { code: 'INVALID_TERMINATION_TARGET' });
  }
}

export const WIN32_BROKER_ERROR_CODES = [
  'MALFORMED_JSON',
  'INVALID_REQUEST',
  'UNSUPPORTED_VERSION',
  'UNKNOWN_OP',
  'MISSING_CAPABILITY',
  'EXISTS',
  'SERVICE_UNAVAILABLE',
  'PIPE_ERROR',
  'PIPE_OWNER_MISMATCH',
  'IMAGE_MISMATCH',
  'JOB_ATTACH_FAILED',
  'PROBE_DEADLINE_EXPIRED',
  'PROBE_GENERATION_INVALID',
  'HANDLE_DUP_FAILED',
  'IDENTITY_MISMATCH',
  'ACCESS_DENIED',
  'TERMINATE_REFUSED',
  'TIMEOUT',
  'INTERNAL_ERROR',
] as const;

export type Win32BrokerErrorCode = (typeof WIN32_BROKER_ERROR_CODES)[number];
export const Win32BrokerErrorCodeSchema = z.enum(WIN32_BROKER_ERROR_CODES);

export type BrokerJobRole = 'runtime' | 'fs-helper' | 'mxc-launcher' | 'other';
export const BrokerJobRoleSchema = z.enum(['runtime', 'fs-helper', 'mxc-launcher', 'other']);

export const BrokerJobMemberSchema = z.object({
  pid: PositivePidSchema,
  createdAtNs: z.union([CreatedAtNsSchema, z.literal('0')]),
  executablePath: AbsoluteExecutablePathSchema.optional(),
  parentPid: z.number().int().min(0).max(0xffff_ffff).optional(),
  parentAlive: z.boolean().nullable().optional(),
  cpuTicks: z.string().regex(/^\d{1,24}$/).optional(),
  role: BrokerJobRoleSchema,
  appContainer: z.boolean().nullable().optional(),
  state: z.enum(['running', 'inaccessible']),
}).strict();
export type BrokerJobMember = z.infer<typeof BrokerJobMemberSchema>;

export const BrokerJobSnapshotSchema = z.object({
  attached: z.boolean(),
  runtimeAlive: z.boolean().optional(),
  members: z.array(BrokerJobMemberSchema),
  error: z.string().optional(),
}).strict();
export type BrokerJobSnapshot = z.infer<typeof BrokerJobSnapshotSchema>;

export const BrokerEndMemberOutcomeSchema = z.enum(['gone', 'same', 'not-member', 'reused', 'inaccessible', 'detached', 'refused', 'not-helper']);
export type BrokerEndMemberResult = z.infer<typeof BrokerEndMemberOutcomeSchema>;

export const OpenCodeProbeMeasurementSchema = z.object({
  rootPid: PositivePidSchema,
  limit: z.number().int().min(1),
  peakActive: z.number().int().min(0),
  rootAtPeak: z.boolean(),
  descendantsAtPeak: z.number().int().min(0),
  consoleHostsAtPeak: z.number().int().min(0),
  kernelPeakActive: z.number().int().min(0),
  total: z.number().int().min(0),
  finalActive: z.number().int().min(0),
  limitTerminated: z.number().int().min(0),
  samples: z.number().int().min(0),
  failedSamples: z.number().int().min(0),
  incompletePidSamples: z.number().int().min(0),
}).strict();
export type OpenCodeProbeMeasurement = z.infer<typeof OpenCodeProbeMeasurementSchema>;

export interface BrokerEndJobResult {
  result: 'ended' | 'remaining' | 'unknown' | 'detached' | 'refused';
  remaining?: number;
  adopted?: number;
  measurement?: OpenCodeProbeMeasurement;
}

export const ProcessObservationSchema = z.object({
  state: z.enum(['same', 'gone', 'reused', 'inaccessible']),
  identity: VerifiedProcessIdentitySchema.optional(),
  detail: z.string().optional(),
}).strict();

const SpawnBaseFields = {
  protocolVersion: z.literal(WIN32_BROKER_PROTOCOL_VERSION),
  id: PositiveRequestIdSchema,
  app: AbsoluteExecutablePathSchema,
  expectedExecutable: AbsoluteExecutablePathSchema,
  commandLine: z.string().refine(v => !v.includes('\0'), 'commandLine must not contain NUL bytes'),
  envBlock: z.array(EnvBlockEntrySchema),
  cwd: NonEmptyStringSchema,
  pipeName: z.string().regex(/^\\\\\.\\pipe\\[^\\/\0]+$/, 'pipeName must be a local Win32 named pipe'),
  nonce: z.string().regex(/^[0-9a-f]{32}$/i, 'nonce must be 16 random bytes formatted as 32 hex chars'),
  hide: z.boolean(),
};

export const Win32BrokerRequestSchemasByOpV1 = {
  ping: z.object({ protocolVersion: z.literal(1), id: PositiveRequestIdSchema, op: z.literal('ping') }).strict(),
  spawn: z.object({ ...SpawnBaseFields, op: z.literal('spawn'), key: NonEmptyStringSchema }).strict(),
  'spawn-probe': z.object({
    ...SpawnBaseFields,
    op: z.literal('spawn-probe'),
    key: z.string().regex(UUID_V4_D_RE, 'spawn-probe key must be UUID-v4 D format'),
    probeDeadlineTicks: z.number().int().positive(),
    activeProcessLimit: z.number().int().positive().default(12).optional(),
  }).strict(),
  reclaim: z.object({
    protocolVersion: z.literal(1),
    id: PositiveRequestIdSchema,
    op: z.literal('reclaim'),
    key: NonEmptyStringSchema,
    nonce: z.string().regex(/^[0-9a-f]{32}$/i),
    identity: VerifiedProcessIdentitySchema,
    serviceProcessHandle: HandleIntSchema,
    serviceJobHandle: OptionalHandleIntSchema,
  }).strict(),
  terminate: z.object({ protocolVersion: z.literal(1), id: PositiveRequestIdSchema, op: z.literal('terminate'), key: NonEmptyStringSchema }).strict(),
  'exit-of': z.object({ protocolVersion: z.literal(1), id: PositiveRequestIdSchema, op: z.literal('exit-of'), key: NonEmptyStringSchema }).strict(),
  own: z.object({ protocolVersion: z.literal(1), id: PositiveRequestIdSchema, op: z.literal('own'), key: NonEmptyStringSchema, pid: PositivePidSchema, executablePath: AbsoluteExecutablePathSchema, ownerPid: PositivePidSchema }).strict(),
  'own-terminal': z.object({
    protocolVersion: z.literal(1),
    id: PositiveRequestIdSchema,
    op: z.literal('own-terminal'),
    key: NonEmptyStringSchema,
    pid: PositivePidSchema,
    executablePath: AbsoluteExecutablePathSchema,
    ownerPid: PositivePidSchema,
    allowOrphaned: z.literal(true).optional(),
    expectedCreatedAtNs: CreatedAtNsSchema.optional(),
    previousOwnerPid: PositivePidSchema.optional(),
    adoptDescendants: z.boolean().optional(),
  }).strict(),
  'own-command': z.object({ protocolVersion: z.literal(1), id: PositiveRequestIdSchema, op: z.literal('own-command'), key: NonEmptyStringSchema, pid: PositivePidSchema, executablePath: AbsoluteExecutablePathSchema, ownerPid: PositivePidSchema, activeProcessLimit: z.number().int().positive() }).strict(),
  'limit-hit': z.object({ protocolVersion: z.literal(1), id: PositiveRequestIdSchema, op: z.literal('limit-hit'), key: NonEmptyStringSchema }).strict(),
  release: z.object({ protocolVersion: z.literal(1), id: PositiveRequestIdSchema, op: z.literal('release'), key: NonEmptyStringSchema }).strict(),
  members: z.object({ protocolVersion: z.literal(1), id: PositiveRequestIdSchema, op: z.literal('members'), key: NonEmptyStringSchema }).strict(),
  describe: z.object({ protocolVersion: z.literal(1), id: PositiveRequestIdSchema, op: z.literal('describe'), pid: PositivePidSchema }).strict(),
  adopt: z.object({ protocolVersion: z.literal(1), id: PositiveRequestIdSchema, op: z.literal('adopt'), key: NonEmptyStringSchema }).strict(),
  'adopt-members': z.object({ protocolVersion: z.literal(1), id: PositiveRequestIdSchema, op: z.literal('adopt-members'), key: NonEmptyStringSchema }).strict(),
  detach: z.object({ protocolVersion: z.literal(1), id: PositiveRequestIdSchema, op: z.literal('detach'), key: NonEmptyStringSchema, serviceProcessHandle: OptionalHandleIntSchema.optional(), serviceJobHandle: OptionalHandleIntSchema.optional() }).strict(),
  unhold: z.object({ protocolVersion: z.literal(1), id: PositiveRequestIdSchema, op: z.literal('unhold'), serviceProcessHandle: OptionalHandleIntSchema.optional(), serviceJobHandle: OptionalHandleIntSchema.optional() }).strict(),
  'end-member': z.object({ protocolVersion: z.literal(1), id: PositiveRequestIdSchema, op: z.literal('end-member'), key: NonEmptyStringSchema.optional(), target: VerifiedProcessIdentitySchema, requireHelper: z.boolean() }).strict(),
  'end-job': z.object({ protocolVersion: z.literal(1), id: PositiveRequestIdSchema, op: z.literal('end-job'), key: NonEmptyStringSchema, adopt: z.boolean().optional() }).strict(),
  inspect: z.object({
    protocolVersion: z.literal(1),
    id: PositiveRequestIdSchema,
    op: z.literal('inspect'),
    pid: PositivePidSchema,
    expected: VerifiedProcessIdentitySchema.optional(),
    end: z.boolean(),
  }).strict().superRefine((val, ctx) => {
    if (val.end && !val.expected) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'inspect with end: true requires full expected VerifiedProcessIdentity' });
    }
    if (val.expected && val.expected.pid !== val.pid) {
      ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'inspect expected.pid must equal pid' });
    }
  }),
} as const;

export type Win32BrokerRequestOpV1 = keyof typeof Win32BrokerRequestSchemasByOpV1;

export const Win32BrokerRequestSchemaV1 = z.union([
  Win32BrokerRequestSchemasByOpV1.ping,
  Win32BrokerRequestSchemasByOpV1.spawn,
  Win32BrokerRequestSchemasByOpV1['spawn-probe'],
  Win32BrokerRequestSchemasByOpV1.reclaim,
  Win32BrokerRequestSchemasByOpV1.terminate,
  Win32BrokerRequestSchemasByOpV1['exit-of'],
  Win32BrokerRequestSchemasByOpV1.own,
  Win32BrokerRequestSchemasByOpV1['own-terminal'],
  Win32BrokerRequestSchemasByOpV1['own-command'],
  Win32BrokerRequestSchemasByOpV1['limit-hit'],
  Win32BrokerRequestSchemasByOpV1.release,
  Win32BrokerRequestSchemasByOpV1.members,
  Win32BrokerRequestSchemasByOpV1.describe,
  Win32BrokerRequestSchemasByOpV1.adopt,
  Win32BrokerRequestSchemasByOpV1['adopt-members'],
  Win32BrokerRequestSchemasByOpV1.detach,
  Win32BrokerRequestSchemasByOpV1.unhold,
  Win32BrokerRequestSchemasByOpV1['end-member'],
  Win32BrokerRequestSchemasByOpV1['end-job'],
  Win32BrokerRequestSchemasByOpV1.inspect,
]);
export type Win32BrokerRequestV1 = z.infer<typeof Win32BrokerRequestSchemaV1>;

const SpawnResponseSchema = z.union([
  z.object({ result: z.literal('started'), identity: VerifiedProcessIdentitySchema, serviceHandles: z.tuple([HandleIntSchema, OptionalHandleIntSchema]), cleared: z.boolean() }).strict(),
  z.object({ result: z.literal('cancelled') }).strict(),
  z.object({ result: z.literal('exists') }).strict(),
  z.object({ result: z.literal('failed'), stage: z.string().min(1), code: z.number().int(), created: z.boolean().optional(), pid: PositivePidSchema.optional(), gone: z.boolean().optional() }).strict(),
]);

const OwnResponseSchema = z.union([
  z.object({ result: z.literal('attached'), identity: VerifiedProcessIdentitySchema, adopted: z.number().int().min(0), missed: z.number().int().min(0), capHit: z.boolean().optional() }).strict(),
  z.object({ result: z.enum(['exists', 'inaccessible', 'mismatch', 'gone']) }).strict(),
  z.object({ result: z.literal('failed'), code: z.number().int() }).strict(),
]);

export const Win32BrokerResponseSchemasByOpV1 = {
  ping: z.object({ pong: z.literal(true) }).strict(),
  spawn: SpawnResponseSchema,
  'spawn-probe': z.union([
    z.object({ result: z.literal('started'), identity: VerifiedProcessIdentitySchema, serviceHandles: z.tuple([HandleIntSchema, HandleIntSchema]), cleared: z.literal(false) }).strict(),
    z.object({ result: z.literal('cancelled') }).strict(),
    z.object({ result: z.literal('exists') }).strict(),
    z.object({ result: z.literal('failed'), stage: z.string().min(1), code: z.number().int(), created: z.boolean().optional(), pid: PositivePidSchema.optional(), gone: z.boolean().optional() }).strict(),
  ]),
  reclaim: z.union([
    z.object({ result: z.literal('reclaimed'), job: z.boolean(), ended: z.boolean() }).strict(),
    z.object({ result: z.literal('failed'), stage: z.string().min(1), code: z.number().int() }).strict(),
  ]),
  terminate: z.union([
    z.object({ result: z.enum(['cancelled', 'detached', 'gone', 'ended']) }).strict(),
    z.object({ result: z.enum(['refused', 'unknown']), code: z.number().int().optional() }).strict(),
  ]),
  'exit-of': z.union([
    z.object({ result: z.enum(['detached', 'running', 'unknown']) }).strict(),
    z.object({ result: z.literal('exited'), code: z.number().int() }).strict(),
  ]),
  own: OwnResponseSchema,
  'own-terminal': OwnResponseSchema,
  'own-command': OwnResponseSchema,
  'limit-hit': z.object({ result: z.enum(['detached', 'hit', 'no']) }).strict(),
  release: z.union([
    z.object({ result: z.enum(['detached', 'released']) }).strict(),
    z.object({ result: z.literal('kept'), code: z.number().int().optional() }).strict(),
  ]),
  members: BrokerJobSnapshotSchema,
  describe: z.object({ member: BrokerJobMemberSchema.nullable() }).strict(),
  adopt: z.union([
    z.object({ result: z.enum(['detached', 'gone']) }).strict(),
    z.object({ result: z.literal('adopted'), adopted: z.number().int().min(0), missed: z.number().int().min(0), capHit: z.boolean().optional() }).strict(),
  ]),
  'adopt-members': z.union([
    z.object({ result: z.literal('detached') }).strict(),
    z.object({ result: z.literal('adopted'), adopted: z.number().int().min(0), missed: z.number().int().min(0), capHit: z.boolean().optional() }).strict(),
  ]),
  detach: z.object({ result: z.literal('detached') }).strict(),
  unhold: z.object({ result: z.literal('released') }).strict(),
  'end-member': z.object({ result: BrokerEndMemberOutcomeSchema }).strict(),
  'end-job': z.union([
    z.object({ result: z.literal('detached') }).strict(),
    z.object({ result: z.literal('refused'), code: z.number().int().optional() }).strict(),
    z.object({ result: z.literal('ended'), remaining: z.literal(0), adopted: z.number().int().min(0).optional(), measurement: OpenCodeProbeMeasurementSchema.optional() }).strict(),
    z.object({ result: z.literal('remaining'), remaining: z.number().int().min(1), adopted: z.number().int().min(0).optional(), measurement: OpenCodeProbeMeasurementSchema.optional() }).strict(),
    z.object({ result: z.literal('unknown'), remaining: z.number().int().min(-1).optional(), adopted: z.number().int().min(0).optional(), measurement: OpenCodeProbeMeasurementSchema.optional() }).strict(),
  ]),
  inspect: ProcessObservationSchema,
} as const;

export type Win32BrokerResponseMapV1 = {
  [K in Win32BrokerRequestOpV1]: z.infer<(typeof Win32BrokerResponseSchemasByOpV1)[K]>;
};

export type Win32BrokerResponseValueV1 = Win32BrokerResponseMapV1[Win32BrokerRequestOpV1];

export const Win32BrokerResponseValueSchemaV1 = z.union([
  Win32BrokerResponseSchemasByOpV1.ping,
  Win32BrokerResponseSchemasByOpV1.spawn,
  Win32BrokerResponseSchemasByOpV1['spawn-probe'],
  Win32BrokerResponseSchemasByOpV1.reclaim,
  Win32BrokerResponseSchemasByOpV1.terminate,
  Win32BrokerResponseSchemasByOpV1['exit-of'],
  Win32BrokerResponseSchemasByOpV1.own,
  Win32BrokerResponseSchemasByOpV1['limit-hit'],
  Win32BrokerResponseSchemasByOpV1.release,
  Win32BrokerResponseSchemasByOpV1.members,
  Win32BrokerResponseSchemasByOpV1.describe,
  Win32BrokerResponseSchemasByOpV1.adopt,
  Win32BrokerResponseSchemasByOpV1['adopt-members'],
  Win32BrokerResponseSchemasByOpV1.detach,
  Win32BrokerResponseSchemasByOpV1.unhold,
  Win32BrokerResponseSchemasByOpV1['end-member'],
  Win32BrokerResponseSchemasByOpV1['end-job'],
  Win32BrokerResponseSchemasByOpV1.inspect,
]);

export const Win32BrokerSuccessResponseSchemaV1 = z.object({
  protocolVersion: z.literal(1),
  id: PositiveRequestIdSchema,
  ok: z.literal(true),
  value: Win32BrokerResponseValueSchemaV1,
}).strict();

export const Win32BrokerErrorResponseSchemaV1 = z.object({
  protocolVersion: z.literal(1),
  id: z.number().int().min(0).max(WIN32_BROKER_MAX_REQUEST_ID),
  ok: z.literal(false),
  error: z.object({
    code: Win32BrokerErrorCodeSchema,
    message: z.string(),
  }).strict(),
}).strict().superRefine((val, ctx) => {
  if (val.id === 0 && val.error.code !== 'MALFORMED_JSON' && val.error.code !== 'INVALID_REQUEST') {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'id: 0 is permitted only for MALFORMED_JSON or INVALID_REQUEST errors' });
  }
});

export const Win32BrokerResponseSchemaV1 = z.union([
  Win32BrokerSuccessResponseSchemaV1,
  Win32BrokerErrorResponseSchemaV1,
]);
export type Win32BrokerResponseV1 = z.infer<typeof Win32BrokerResponseSchemaV1>;

export const Win32BrokerEventSchemasByNameV1 = {
  ready: z.object({
    protocolVersion: z.literal(1),
    event: z.literal('ready'),
    brokerPid: PositivePidSchema,
    createdAtNs: CreatedAtNsSchema,
    serviceVerified: z.boolean(),
    capabilities: z.array(z.string().min(1)),
  }).strict(),
  made: z.object({
    protocolVersion: z.literal(1),
    event: z.literal('made'),
    key: NonEmptyStringSchema,
    nonce: z.string().regex(/^[0-9a-f]{32}$/i),
    identity: VerifiedProcessIdentitySchema,
    serviceProcessHandle: HandleIntSchema,
  }).strict(),
  'job-held': z.object({
    protocolVersion: z.literal(1),
    event: z.literal('job-held'),
    key: NonEmptyStringSchema,
    nonce: z.string().regex(/^[0-9a-f]{32}$/i),
    serviceJobHandle: HandleIntSchema,
  }).strict(),
  exit: z.object({
    protocolVersion: z.literal(1),
    event: z.literal('exit'),
    key: NonEmptyStringSchema,
    nonce: z.string().regex(/^[0-9a-f]{32}$/i),
    code: z.number().int(),
  }).strict(),
} as const;

export const Win32BrokerEventSchemaV1 = z.discriminatedUnion('event', [
  Win32BrokerEventSchemasByNameV1.ready,
  Win32BrokerEventSchemasByNameV1.made,
  Win32BrokerEventSchemasByNameV1['job-held'],
  Win32BrokerEventSchemasByNameV1.exit,
]);
export type Win32BrokerEventV1 = z.infer<typeof Win32BrokerEventSchemaV1>;

export type Win32BrokerProtocolV1 = Win32BrokerRequestV1 | Win32BrokerResponseV1 | Win32BrokerEventV1;

export function serializeWin32BrokerFrameV1(frame: Win32BrokerProtocolV1): string {
  const encoded = JSON.stringify(frame);
  if (Buffer.byteLength(encoded, 'utf8') > WIN32_BROKER_MAX_FRAME_BYTES) {
    throw Object.assign(new Error('Win32BrokerProtocolV1 frame exceeds maximum byte bound.'), { code: 'FRAME_TOO_LARGE' });
  }
  return encoded;
}

export function parseWin32BrokerFrameV1(rawLine: string): Win32BrokerProtocolV1 {
  if (typeof rawLine !== 'string' || Buffer.byteLength(rawLine, 'utf8') > WIN32_BROKER_MAX_FRAME_BYTES) {
    throw Object.assign(new Error('Win32BrokerProtocolV1 frame exceeds maximum byte bound or is not a string.'), { code: 'INVALID_FRAME' });
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawLine);
  } catch {
    throw Object.assign(new Error('Win32BrokerProtocolV1 frame is not valid JSON.'), { code: 'MALFORMED_JSON' });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw Object.assign(new Error('Win32BrokerProtocolV1 frame must be a JSON object.'), { code: 'INVALID_FRAME' });
  }
  const obj = parsed as Record<string, unknown>;
  if (obj.protocolVersion !== WIN32_BROKER_PROTOCOL_VERSION) {
    throw Object.assign(new Error(`Unsupported Win32BrokerProtocolV1 version: ${String(obj.protocolVersion)}`), { code: 'UNSUPPORTED_VERSION' });
  }

  if ('event' in obj) {
    const res = Win32BrokerEventSchemaV1.safeParse(obj);
    if (!res.success) {
      throw Object.assign(new Error(`Malformed Win32BrokerProtocolV1 event: ${res.error.issues[0]?.message ?? 'invalid'}`), { code: 'INVALID_EVENT' });
    }
    return res.data;
  }

  if ('ok' in obj) {
    const res = Win32BrokerResponseSchemaV1.safeParse(obj);
    if (!res.success) {
      throw Object.assign(new Error(`Malformed Win32BrokerProtocolV1 response: ${res.error.issues[0]?.message ?? 'invalid'}`), { code: 'INVALID_RESPONSE' });
    }
    return res.data;
  }

  if ('op' in obj) {
    const op = obj.op;
    if (typeof op !== 'string' || !(op in Win32BrokerRequestSchemasByOpV1)) {
      throw Object.assign(new Error(`Unknown Win32BrokerProtocolV1 request op: ${String(op)}`), { code: 'UNKNOWN_OP' });
    }
    const schema = Win32BrokerRequestSchemasByOpV1[op as Win32BrokerRequestOpV1];
    const res = schema.safeParse(obj);
    if (!res.success) {
      const hasTermIssue = res.error.issues.some(i => i.path.includes('target') || i.path.includes('expected') || i.message.includes('VerifiedProcessIdentity'));
      throw Object.assign(new Error(`Malformed Win32BrokerProtocolV1 ${op} request: ${res.error.issues[0]?.message ?? 'invalid'}`), {
        code: hasTermIssue ? 'INVALID_TERMINATION_TARGET' : 'INVALID_REQUEST',
      });
    }
    return res.data;
  }

  throw Object.assign(new Error('Unrecognized Win32BrokerProtocolV1 frame shape.'), { code: 'INVALID_FRAME' });
}

export function parseWin32BrokerResponseForOpV1<Op extends Win32BrokerRequestOpV1>(
  op: Op,
  rawOrObj: string | unknown,
): { protocolVersion: 1; id: number; ok: true; value: Win32BrokerResponseMapV1[Op] } | z.infer<typeof Win32BrokerErrorResponseSchemaV1> {
  const frame = typeof rawOrObj === 'string' ? parseWin32BrokerFrameV1(rawOrObj) : Win32BrokerResponseSchemaV1.parse(rawOrObj);
  if (!('ok' in frame)) {
    throw Object.assign(new Error('Expected Win32BrokerProtocolV1 response frame.'), { code: 'INVALID_RESPONSE' });
  }
  if (!frame.ok) return frame;
  const valueSchema = Win32BrokerResponseSchemasByOpV1[op];
  const parsedValue = valueSchema.safeParse(frame.value);
  if (!parsedValue.success) {
    throw Object.assign(new Error(`Invalid Win32BrokerProtocolV1 response value for op '${op}': ${parsedValue.error.issues[0]?.message ?? 'invalid'}`), {
      code: 'INVALID_RESPONSE',
    });
  }
  return { protocolVersion: 1, id: frame.id, ok: true, value: parsedValue.data as Win32BrokerResponseMapV1[Op] };
}

/**
 * At-most-once duplicated service handle claimer for `detach` / `unhold`.
 * Callers MUST invoke `takeServiceHandlesOnce()` synchronously before issuing any broker RPC so a handle number
 * retained in the service process is never closed twice across concurrent or retried detach/unhold calls.
 */
export interface ServiceHandleHolder {
  handles?: [number, number];
}

export function takeServiceHandlesOnce(holder: ServiceHandleHolder): { serviceProcessHandle: number; serviceJobHandle: number } | undefined {
  const current = holder.handles;
  if (!current) return undefined;
  holder.handles = undefined;
  return { serviceProcessHandle: current[0], serviceJobHandle: current[1] };
}

/**
 * Explicit mapping between `Win32BrokerProtocolV1` and `server/agents/managed/runtime-job.ts`'s PowerShell C#
 * wire format (`AOSRuntimeJobs`), specifying the Phase 1 fallback adapter contract.
 */
export interface PowerShellOpMapping {
  v1Op: Win32BrokerRequestOpV1;
  legacyOp: string | null;
  fieldMap: Readonly<Record<string, string>>;
  responseNormalization: string;
}

export const WIN32_BROKER_CAPABILITIES_V1 = [
  'ping',
  'spawn',
  'spawn-probe',
  'reclaim',
  'terminate',
  'exit-of',
  'own',
  'own-terminal',
  'own-command',
  'limit-hit',
  'release',
  'members',
  'describe',
  'adopt',
  'adopt-members',
  'detach',
  'unhold',
  'end-member',
  'end-job',
  'inspect',
  'service-handle-reclaim',
  'iocp-limit-hit',
  'probe-measurement',
  'parent-verification',
] as const;

export const POWERSHELL_LEGACY_ADAPTER_SPEC = {
  protocolNotes: {
    versionInjection: 'Legacy host omits protocolVersion; adapter stamps protocolVersion: 1 on ingress and strips it on egress.',
    readyEventMapping: 'Legacy host emits ready without protocolVersion, brokerPid, createdAtNs, serviceVerified, or capabilities; adapter synthesizes them from the spawned broker handle. On the Rust broker, ready.serviceVerified === false fails closed and falls back cleanly to the PowerShell adapter.',
    madeAndJobHeldMapping: 'Legacy made ({ key, nonce, pid, createdAt, executable, process }) and job-held ({ key, nonce, job }) events normalize to V1 identity + serviceProcessHandle/serviceJobHandle.',
    bareErrorNormalization: 'Legacy { id, ok: false, error: string } errors normalize to V1 { protocolVersion: 1, id, ok: false, error: { code, message } }.',
    repeatReclaimIdempotency: 'Repeating reclaim for an already-reclaimed key returns { result: "reclaimed" } without re-duplicating handles; a failed reclaim leaves service-held handles intact for a subsequent replacement broker.',
    failureStageSemantics: 'Spawn failure stages (pipe, attr, create, job, image, resume, dup) determine fallback eligibility: plain-spawn fallback is forbidden when SPAWN_REFUSAL_SET.has(code) or when created === true && gone !== true.',
    capabilityRegistry: 'Supported capabilities are advertised in ready.capabilities and matched against WIN32_BROKER_CAPABILITIES_V1.',
    outOfOrderResponses: 'Concurrent spawn/end-job/end-member/inspect requests run on worker threads and resolve strictly by request id.',
    exitBeforeAckOrdering: 'An exit event arriving while reclaim or start is still settling is buffered by (key, nonce) and delivered only after start/reclaim settles.',
    atMostOnceHandleClose: 'Adapter calls takeServiceHandlesOnce() synchronously before sending detach or unhold so CloseInService(DUPLICATE_CLOSE_SOURCE) never runs twice on one handle value.',
    stdinEofShutdown: 'Closing broker stdin exits the Run() loop cleanly; lifetime job ends only when both broker and service process handles close.',
  },
  ops: {
    ping: { v1Op: 'ping', legacyOp: null, fieldMap: {}, responseNormalization: 'Synthesize { pong: true } once ready event has succeeded and broker child is alive.' },
    spawn: { v1Op: 'spawn', legacyOp: 'spawn', fieldMap: { expectedExecutable: 'expected', commandLine: 'cmd', envBlock: 'env', pipeName: 'pipe' }, responseNormalization: 'Rename handles -> serviceHandles; coerce undefined cleared -> true; map pid/createdAt/executable -> identity.' },
    'spawn-probe': { v1Op: 'spawn-probe', legacyOp: 'spawn-probe', fieldMap: { expectedExecutable: 'expected', commandLine: 'cmd', envBlock: 'env', pipeName: 'pipe', probeDeadlineTicks: 'deadline' }, responseNormalization: 'Rename handles -> serviceHandles; cleared is always false; map pid/createdAt/executable -> identity.' },
    reclaim: { v1Op: 'reclaim', legacyOp: 'reclaim', fieldMap: { 'identity.pid': 'pid', 'identity.createdAtNs': 'createdAt', serviceProcessHandle: 'process', serviceJobHandle: 'job' }, responseNormalization: 'Pass through { result: "reclaimed", job, ended } or { result: "failed", stage, code }.' },
    terminate: { v1Op: 'terminate', legacyOp: 'terminate', fieldMap: {}, responseNormalization: 'Pass through { result, code? }.' },
    'exit-of': { v1Op: 'exit-of', legacyOp: 'exit-of', fieldMap: {}, responseNormalization: 'Pass through { result, code? }.' },
    own: { v1Op: 'own', legacyOp: 'own', fieldMap: { executablePath: 'executable', ownerPid: 'owner' }, responseNormalization: 'Map { result: "attached", createdAt, executable, adopted, missed } -> { result: "attached", identity: { pid, createdAtNs, executablePath }, adopted, missed }.' },
    'own-terminal': { v1Op: 'own-terminal', legacyOp: 'own-terminal', fieldMap: { executablePath: 'executable', ownerPid: 'owner' }, responseNormalization: 'Same normalization as own.' },
    'own-command': { v1Op: 'own-command', legacyOp: 'own-command', fieldMap: { executablePath: 'executable', ownerPid: 'owner', activeProcessLimit: 'limit' }, responseNormalization: 'Same normalization as own.' },
    'limit-hit': { v1Op: 'limit-hit', legacyOp: 'limit-hit', fieldMap: {}, responseNormalization: 'Pass through { result }.' },
    release: { v1Op: 'release', legacyOp: 'release', fieldMap: {}, responseNormalization: 'Pass through { result, code? }.' },
    members: { v1Op: 'members', legacyOp: 'members', fieldMap: {}, responseNormalization: 'Map each member createdAt -> createdAtNs, executable -> executablePath, parent -> parentPid, cpu -> cpuTicks.' },
    describe: { v1Op: 'describe', legacyOp: 'describe', fieldMap: {}, responseNormalization: 'Wrap legacy raw JobMember | null as { member: normalizedOrNull }.' },
    adopt: { v1Op: 'adopt', legacyOp: 'adopt', fieldMap: {}, responseNormalization: 'Pass through { result, adopted?, missed? }.' },
    'adopt-members': { v1Op: 'adopt-members', legacyOp: 'adopt-members', fieldMap: {}, responseNormalization: 'Pass through { result, adopted?, missed? }.' },
    detach: { v1Op: 'detach', legacyOp: 'detach', fieldMap: { serviceProcessHandle: 'process', serviceJobHandle: 'job' }, responseNormalization: 'Pass through { result: "detached" }.' },
    unhold: { v1Op: 'unhold', legacyOp: 'unhold', fieldMap: { serviceProcessHandle: 'process', serviceJobHandle: 'job' }, responseNormalization: 'Pass through { result: "released" }.' },
    'end-member': { v1Op: 'end-member', legacyOp: 'end', fieldMap: { 'target.pid': 'pid', 'target.createdAtNs': 'createdAt', 'target.executablePath': 'executable' }, responseNormalization: 'Wrap legacy { result } -> { result }.' },
    'end-job': { v1Op: 'end-job', legacyOp: 'end-job', fieldMap: {}, responseNormalization: 'Pass through { result, remaining?, adopted?, measurement? }.' },
    inspect: { v1Op: 'inspect', legacyOp: 'inspect', fieldMap: { 'expected.createdAtNs': 'createdAt', 'expected.executablePath': 'executable' }, responseNormalization: 'Map identity.createdAt -> createdAtNs and identity.executable -> executablePath.' },
  } satisfies Record<Win32BrokerRequestOpV1, PowerShellOpMapping>,
} as const;

export const PosixCustodyContractSchema = z.object({
  groupIsolation: z.object({
    detached: z.literal(true),
    usesSetsid: z.literal(true),
    pgidEqualsPid: z.literal(true),
  }).strict(),
  escalation: z.object({
    initialSignal: z.literal('SIGTERM'),
    escalationSignal: z.literal('SIGKILL'),
    target: z.literal('negative_pgid'),
    defaultGraceMsByWorkload: z.object({
      turn_managed: z.number().int().min(0),
      terminal_interactive: z.number().int().min(0),
      command_bounded: z.number().int().min(0),
      local_mcp: z.number().int().min(0),
      daemon_long_lived: z.number().int().min(0),
      probe_oneshot: z.number().int().min(0),
    }).strict(),
  }).strict(),
  identityVerification: z.object({
    linux: z.object({
      startTimeSource: z.literal('/proc/<pid>/stat:field22'),
      executableSource: z.literal('/proc/<pid>/exe'),
    }).strict(),
    darwin: z.object({
      startTimeSource: z.literal('sysctl:KERN_PROC_PID:p_starttime'),
      executableSource: z.literal('libproc:proc_pidpath'),
    }).strict(),
  }).strict(),
  pgidReuseRule: z.string().min(1),
  breakawayLimits: z.string().min(1),
  reconciliation: z.string().min(1),
  unenforceableGuarantees: z.object({
    descendantSessionEscape: z.string().min(1),
    portableKillOnClose: z.string().min(1),
    portableActiveProcessLimit: z.string().min(1),
  }).strict(),
}).strict();

export type PosixCustodyContract = z.infer<typeof PosixCustodyContractSchema>;

export const POSIX_CUSTODY_CONTRACT: Readonly<PosixCustodyContract> = {
  groupIsolation: {
    detached: true,
    usesSetsid: true,
    pgidEqualsPid: true,
  },
  escalation: {
    initialSignal: 'SIGTERM',
    escalationSignal: 'SIGKILL',
    target: 'negative_pgid',
    defaultGraceMsByWorkload: {
      turn_managed: 7000,
      terminal_interactive: 3000,
      command_bounded: 3000,
      local_mcp: 5000,
      daemon_long_lived: 5000,
      probe_oneshot: 0,
    },
  },
  identityVerification: {
    linux: {
      startTimeSource: '/proc/<pid>/stat:field22',
      executableSource: '/proc/<pid>/exe',
    },
    darwin: {
      startTimeSource: 'sysctl:KERN_PROC_PID:p_starttime',
      executableSource: 'libproc:proc_pidpath',
    },
  },
  pgidReuseRule: 'Before sending SIGTERM/SIGKILL to -pgid, verify the group leader pid against recorded createdAtNs and canonical executablePath; refuse signaling if the leader is reused or mismatches.',
  breakawayLimits: 'POSIX provides no BREAKAWAY_OK boundary; descendants that call setsid() or setpgid() cannot be prevented from leaving the PGID without unportable cgroups v2 / pidfd containment.',
  reconciliation: 'On service restart, reconcile persisted identities by comparing /proc/<pid>/stat field 22 + /proc/<pid>/exe (Linux) or sysctl KERN_PROC_PID p_starttime + proc_pidpath (macOS) before reattaching or terminating.',
  unenforceableGuarantees: {
    descendantSessionEscape: 'Descendants that invoke setsid() or setpgid() leave the process group and escape negative-PGID SIGTERM/SIGKILL.',
    portableKillOnClose: 'No portable unprivileged OS-enforced KILL_ON_JOB_CLOSE exists on POSIX; Linux PR_SET_PDEATHSIG is thread-bound and not inherited across fork.',
    portableActiveProcessLimit: 'No portable unprivileged per-job ActiveProcessLimit exists on POSIX (RLIMIT_NPROC is per-UID; cgroups v2 / pidfd isolation is deferred past WP-0).',
  },
};
