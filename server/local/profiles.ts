import fs from 'node:fs';
import path from 'node:path';
import net from 'node:net';
import { randomBytes } from 'node:crypto';
import { execFile, spawn as nodeSpawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { coded } from '../lib/http.js';
import { trackProcess } from '../lib/process-scope.js';
import { writeDurable } from '../orchestration/store.js';
import { BACKENDS, type BackendSpec } from './backends.js';
import { attachChildProcessCustody, type ChildProcessCustody } from '../process/child-custody.js';
import type { ProcessHost } from '../process/contract.js';
import { inspectOnce, snapshotVerifiedDescendants, type ProcessObservation } from '../agents/managed/windows-process-inspect.js';
import type { OwnedProcessIdentity } from '../../shared/unified.js';
import { launcherEnv, tailLines, type ProfileObservation } from './servers.js';
import { removeLiveLocalEndpointsFile, writeLiveLocalEndpointsFile, type LocalEndpointConfig } from './endpoints.js';
import type { CapabilityReader } from './capabilities.js';
import type { PauseGate } from '../../shared/pause.js';
import { STARTABLE_KINDS, WINDOW_REQUIRED, aliasFor, argsProblem, buildCommand, capabilityProblems, displayCardName, profileEndpointId, settingsProblems, type LaunchProfile, type LlamaDevice, type ProfileBackend, type ProfileView, type ProfilesReport } from '../../shared/local-profiles.js';
import { contextShortText } from '../../shared/local-runtimes.js';
import type { BackendKind } from '../../shared/local-backends.js';
import { cardHeldText, cardProblem, sameCard, type CardCheck, type CardHolder } from '../../shared/local-cards.js';
import type { ComputeBillingBasis, ComputeLeasePreview, ComputePickerOption, ComputeUsageMeteringSnapshot } from '../../shared/native-architecture-contracts.js';
import { ComputeConsumerArtifactError, type ComputeConsumerCapabilityScope, type ComputeConsumerResultKind, type LocalAiCockpitComputeHook } from '../compute/consumers.js';
import { ComputeAllocationError, formatComputeAllocationStateLabel } from '../compute/manager.js';

/**
 * Launch profiles for local model servers (upgrade plan 4.4, 2026-11-10; shared/local-profiles.ts says what a profile
 * is). Stored in data/local-profiles/profiles.json (written whole, atomically), beside the logs of the servers they start.
 *
 * Start, Stop and Health are explicit actions: their routes hold the page key, this start's approval token and the app's
 * Origin (routes.ts). What each does, and nothing more:
 * - Start: refused while the app is paused, for a linked-only backend, and when anything already listens on the
 *   profile's port (a server found running is linked, never stopped or replaced). Otherwise the profile's argument list
 *   is run directly (no shell) as a process this service owns and tracks, with the app's environment less anything named
 *   like a credential. It waits, up to the profile's limit, for the backend's health route on 127.0.0.1; a server that
 *   ends first, or never answers, is a failed start with its log's last lines, and one that never answered is ended.
 * - Stop: only a process this run of the service started, through the handle it holds (so its PID cannot be another
 *   program's): asked to end first (taskkill without /F on Windows, SIGTERM elsewhere), then ended firmly with its tree
 *   (taskkill /F /T). Anything else is refused, whatever listens on the port.
 * - Health: one GET of the backend's health route on 127.0.0.1. A server that answers and is not ours is "linked".
 * A server of ours that answers, and a linked one at its last health check, is an endpoint local agents can use
 * (endpoints()), the same way a configured one is; when it stops or stops answering it goes.
 *
 * Output: a server Agentic OS stops at quit writes through pipes into a log capped at LOG_MAX_BYTES on disk, with its last
 * lines kept in memory for the panel. A server left running at quit (leaveRunning) writes straight into its log file,
 * since a pipe would break when the app closes; the app does not cap that file, and reads only its end.
 *
 * At quit (shutdown()): every server this run started is stopped the same way as Stop, except those whose profile says
 * to leave it running (off by default), which were started detached and are let go.
 *
 * Not a heavy-job lease (scripts/job-lease.mjs): a lease is for bounded work with a time limit (a test suite, a build);
 * a model server runs for hours, and an exclusive lease held that long would stop every other agent's checks on this PC.
 *
 * Server settings in depth (cockpit plan C2, 2026-11-21; docs/LOCAL-MODELS.md §15):
 * - On save, a llama.cpp profile's settings are checked against the build's capabilities only when a read of that
 *   build is already kept (capabilities.ts): saving never starts a process. On Start the capabilities are read first
 *   (kept, or one `--help` run); a setting the build does not list refuses the start with the sentence why. A read that
 *   fails does not block Start: its reason goes into the start's log lines.
 * - After the health route answers, one GET /props on 127.0.0.1 (3 s): the window the server serves
 *   (default_generation_settings.n_ctx) and whether image input is on (modalities.vision), each kept only when said.
 *   A served window smaller than the profile's is said in its detail; a failed read leaves both unknown and never fails
 *   the start.
 */

const FILE_VERSION = 1, MAX_PROFILES = 40, LOG_MAX_BYTES = 4 * 1024 * 1024, KEEP_LINES = 200, KEEP_LOGS = 5;
const POLL_MS = 1_000, PROBE_MS = 2_000, GRACE_MS = 5_000, FIRM_MS = 5_000, PROPS_MS = 3_000, VERIFY_DESCENDANTS_MS = 3_000;
export const DEFAULT_PROFILE_TIMEOUT_SEC = 180;

type Spawn = (command: string, args: string[], options: SpawnOptions) => ChildProcess;
/** End a child: firm false asks it to end, true ends it and its tree. Resolves whether the request was accepted. */
export type Terminate = (child: ChildProcess, firm: boolean) => Promise<boolean>;

export interface LaunchProfilesOptions {
  dataDir: string;
  /** Live endpoints that are not launch profiles (2026-12-22: model servers on other computers, server/machines), for the
   * file the out-of-process runtime hosts read. */
  moreLive?: () => readonly LocalEndpointConfig[];
  pause?: PauseGate;
  env?: NodeJS.ProcessEnv;
  spawn?: Spawn;
  terminate?: Terminate;
  pollMs?: number;
  graceMs?: number;
  now?: () => number;
  /** C2: what an installed llama.cpp build can do. Absent (most tests), settings are checked by shape only. */
  capabilities?: CapabilityReader;
  /** C2: the time limit of the one GET /props after a start answers. */
  propsMs?: number;
  /** Before a start (review of cockpit plan C4): a refusal's sentence when the program is a build Agentic OS installed that
   * is no longer the file it put in place (LocalEngines.programProblem); undefined for any other program. */
  programCheck?: (executable: string) => Promise<string | undefined>;
  /** Before a start of a profile with a card label (cockpit plan M1, shared/local-cards.ts): the server that holds that card
   * now (a ComfyUI profile, another launch profile, a configured endpoint), which refuses the start. */
  cardCheck?: CardCheck;
  /** Optional unified ProcessHost getter (A8): routes firm server tree kills through the Win32 broker with safe fallback. */
  processHost?: () => ProcessHost | undefined;
  /** Optional Windows process observer for Stop evidence (defaults to `windows-process-inspect.ts` `inspectOnce`). */
  inspectProcess?: (pid: number, expected?: OwnedProcessIdentity) => Promise<ProcessObservation>;
  /** Optional Windows verified-descendant snapshotter for Stop evidence (defaults to `snapshotVerifiedDescendants`). */
  snapshotDescendants?: (rootPid: number) => Promise<readonly OwnedProcessIdentity[]>;
  /** Optional bounded window (ms) to confirm verified descendants exited (default 3_000 ms). */
  verifyDescendantsMs?: number;
  /** Opt-in WP-7 ephemeral compute consumer hook (absent when LATTICE_NATIVE_COMPUTE is off). */
  compute?: () => LocalAiCockpitComputeHook | undefined;
}

const TEXT = (v: unknown, max: number) => typeof v === 'string' && v.trim().length > 0 && v.length <= max && !/[\0\r\n]/.test(v);
const absolute = (v: unknown) => typeof v === 'string' && (path.win32.isAbsolute(v) || path.posix.isAbsolute(v)) && v.length <= 400 && !/[\0\r\n]/.test(v);
const isFile = (f: string) => { try { return fs.statSync(f).isFile(); } catch { return false; } };
const isDir = (f: string) => { try { return fs.statSync(f).isDirectory(); } catch { return false; } };
const MODEL_NAME = /^[A-Za-z0-9][\w.\-:/@]{0,199}$/;
const ID = /^[a-f0-9]{8}$/;
const specOf = (kind: BackendKind): BackendSpec => BACKENDS.find(b => b.kind === kind)!;
export const startableSpec = (spec: BackendSpec) => !!spec.startNative && STARTABLE_KINDS.includes(spec.kind);

/** Whether anything holds 127.0.0.1:<port>: something accepts a connection, or the port cannot be bound. */
export async function portInUse(port: number, ms = 800): Promise<boolean> {
  const accepts = await new Promise<boolean>(resolve => {
    const s = net.connect({ host: '127.0.0.1', port });
    const done = (v: boolean) => { s.destroy(); resolve(v); };
    s.setTimeout(ms, () => done(false)); s.once('connect', () => done(true)); s.once('error', () => done(false));
  });
  if (accepts) return true;
  return new Promise<boolean>(resolve => {
    const srv = net.createServer();
    srv.once('error', (e: NodeJS.ErrnoException) => resolve(e.code === 'EADDRINUSE' || e.code === 'EACCES'));
    srv.listen({ host: '127.0.0.1', port, exclusive: true }, () => srv.close(() => resolve(false)));
  });
}

/** C2: one GET /props of a llama.cpp server on 127.0.0.1, with a time limit, never following a redirect. Reads only
 * the served window, its optional model alias, and whether image input is on. Never throws. */
export async function readProps(port: number, ms = PROPS_MS): Promise<{ servedWindow?: number; vision?: boolean; modelAlias?: string; slots?: number }> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/props`, { redirect: 'manual', signal: AbortSignal.timeout(ms), headers: { accept: 'application/json' } });
    if (r.status < 200 || r.status >= 300) { await r.body?.cancel().catch(() => undefined); return {}; }
    const text = await r.text();
    if (text.length > 4 * 1024 * 1024) return {};
    const v = JSON.parse(text) as { default_generation_settings?: { n_ctx?: unknown }; modalities?: { vision?: unknown }; model_alias?: unknown; total_slots?: unknown };
    const n = v?.default_generation_settings?.n_ctx, vision = v?.modalities?.vision, slots = v?.total_slots;
    return { ...(Number.isSafeInteger(n) && (n as number) > 0 ? { servedWindow: n as number } : {}), ...(typeof vision === 'boolean' ? { vision } : {}),
      ...(typeof v?.model_alias === 'string' && v.model_alias.length <= 200 ? { modelAlias: v.model_alias } : {}),
      ...(Number.isSafeInteger(slots) && (slots as number) > 0 && (slots as number) <= 256 ? { slots: slots as number } : {}) };
  } catch { return {}; }
}

/** One GET of a health route on 127.0.0.1, with a time limit, never following a redirect. */
export async function probeHealth(port: number, route: string, ms = PROBE_MS): Promise<{ answering: boolean; status?: number }> {
  try {
    const r = await fetch(`http://127.0.0.1:${port}${route}`, { redirect: 'manual', signal: AbortSignal.timeout(ms) });
    await r.arrayBuffer().catch(() => undefined);
    return { answering: r.status >= 200 && r.status < 300, status: r.status };
  } catch { return { answering: false }; }
}

/** Windows: taskkill on the PID of a child whose handle this service still holds (it has not exited, so the PID is that
 * process and no other); without /F first, then /F /T, which also ends what it started (Ollama's runners). Elsewhere:
 * SIGTERM, then SIGKILL. */
export const defaultTerminate: Terminate = async (child, firm) => {
  if (child.exitCode !== null || child.signalCode !== null || !child.pid) return true;
  if (process.platform !== 'win32') return child.kill(firm ? 'SIGKILL' : 'SIGTERM');
  const taskkill = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'taskkill.exe');
  const ok = await new Promise<boolean>(resolve => execFile(taskkill, ['/PID', String(child.pid), '/T', ...(firm ? ['/F'] : [])], { windowsHide: true, timeout: 10_000 }, err => resolve(!err)));
  if (ok) return true;
  if (firm && child.exitCode === null && child.signalCode === null) {
    try { child.kill(); } catch { /* return false so unresolved tree stop is reported */ }
  }
  return false;
};

/** Delegates directly to the tree-capable fallback; unattached tree kills never route through root-only `ProcessHost.terminate`. */
export function createProcessHostTerminate(
  _getProcessHost: () => ProcessHost | undefined,
  fallback: Terminate = defaultTerminate,
): Terminate {
  return (child, firm) => fallback(child, firm);
}

/** A server's output: on disk up to a cap, its last lines in memory. A detached server's own file is read from its end.
 * ComfyUI's servers (local-media/service.ts, cockpit plan M1) write through it too. */
export class ServerLog {
  private lines: string[] = [];
  private partial = '';
  private bytes = 0;
  private capped = false;
  constructor(readonly file: string, private readonly direct: boolean) {}
  write(chunk: Buffer | string): void {
    const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8');
    if (!this.direct && !this.capped) {
      const room = LOG_MAX_BYTES - this.bytes, buf = Buffer.from(text, 'utf8');
      try {
        if (buf.length <= room) { fs.appendFileSync(this.file, buf); this.bytes += buf.length; }
        else { fs.appendFileSync(this.file, Buffer.concat([buf.subarray(0, Math.max(0, room)), Buffer.from(`\n[agentic-os] the log reached ${LOG_MAX_BYTES / 1024 / 1024} MB; later output is kept only as its last lines in the panel.\n`)])); this.capped = true; }
      } catch { /* the lines in memory are still kept */ }
    }
    const parts = (this.partial + text).replace(/\0/g, '').split(/\r?\n/);
    this.partial = parts.pop() ?? '';
    for (const l of parts) if (l.trim()) this.lines.push(l.trimEnd().slice(0, 400));
    if (this.lines.length > KEEP_LINES) this.lines.splice(0, this.lines.length - KEEP_LINES);
  }
  note(line: string): void {
    const text = `[agentic-os] ${line}\n`;
    if (this.direct) { try { fs.appendFileSync(this.file, text); } catch { /* kept in memory */ } this.lines.push(text.trim()); return; }
    this.write(text);
  }
  tail(n = 12): string[] {
    if (this.direct) return tailLines(this.file, n);
    return [...this.lines, ...(this.partial.trim() ? [this.partial.trimEnd().slice(0, 400)] : [])].slice(-n);
  }
}

interface Run {
  phase: 'starting' | 'running' | 'stopping' | 'stopped' | 'failed';
  startedAt: number;
  runningSince?: number;
  child?: ChildProcess;
  pid?: number;
  executable?: string;
  custody?: ChildProcessCustody;
  /** Verified Windows process identity of the root child, captured asynchronously on launch (J10-22). */
  rootIdentity?: OwnedProcessIdentity;
  rootIdentityReady?: Promise<OwnedProcessIdentity | undefined>;
  log: ServerLog;
  detail?: string;
  exited: boolean;
  exit: Promise<void>;
  /** A start that timed out is ended, then reported failed with this. */
  failAfterEnd?: string;
  /** True when tree termination could not be confirmed; prevents a late child exit from flipping back to `stopped`. */
  stopUnresolved?: boolean;
  leaveRunning: boolean;
  port: number;
  health: string;
  settled: Promise<void>;
  /** C2: read once from GET /props after it answered. */
  servedWindow?: number;
  modelAlias?: string;
  vision?: boolean;
}

interface StoreFile { version: typeof FILE_VERSION; profiles: LaunchProfile[] }

/** Fired once a llama.cpp server started by Lattice Aspect itself answers both /health and /props (recorded as a start evidence sheet in local-starts/starts.json). */
export interface VerifiedStartEvent {
  profile: LaunchProfile;
  servedWindow: number;
  vision?: boolean;
  modelAlias?: string;
  slots?: number;
  loadSeconds: number;
  recordedAt: string;
  deviceNames?: LlamaDevice[];
}

export interface LocalAiComputeDescriptor {
  readonly capabilityScope: ComputeConsumerCapabilityScope;
  readonly isStandIn: boolean;
  readonly executionMode: 'standin_fixture' | 'docker_local_container' | 'gcp_compute_engine';
  readonly billingBasis: ComputeBillingBasis;
  readonly label: string;
  readonly expectedOutputPath?: string;
}

export interface LocalAiComputeRunRecord {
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
  readonly resultKind: ComputeConsumerResultKind;
  readonly computeDescriptor: LocalAiComputeDescriptor;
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

export class LaunchProfiles {
  private profiles: LaunchProfile[] = [];
  private problems: string[] = [];
  private readonly runs = new Map<string, Run>();
  private readonly seen = new Map<string, { at: number; answering: boolean; status?: number; ours: boolean }>();
  private readonly pending = new Set<string>();
  private readonly verifiedListeners = new Set<(e: VerifiedStartEvent) => void>();
  private readonly computeRuns: LocalAiComputeRunRecord[] = [];
  private closing = false;
  private liveEndpointsFileWritten = false;
  private readonly spawn: Spawn;
  private readonly terminate: Terminate;
  constructor(private readonly opts: LaunchProfilesOptions) {
    this.spawn = opts.spawn ?? (nodeSpawn as Spawn);
    this.terminate = opts.terminate ?? defaultTerminate;
    this.load();
  }

  /** Subscribe to healthy llama.cpp startups verified via /health and /props (never called for linked servers). */
  onVerifiedStart(fn: (e: VerifiedStartEvent) => void): () => void {
    this.verifiedListeners.add(fn);
    return () => { this.verifiedListeners.delete(fn); };
  }

  /** Whether WP-7 ephemeral compute is explicitly switched ON for Local AI Cockpit. */
  isComputeEnabled(): boolean {
    return !!this.opts.compute?.()?.isEnabled();
  }

  /** Gated WP-7 compute picker targets for Local AI Cockpit; stays local-only when LATTICE_NATIVE_COMPUTE is off. */
  async computeTargets(): Promise<ComputePickerOption[]> {
    const hook = this.opts.compute?.();
    if (!hook || !hook.isEnabled()) {
      return [{ targetId: 'local', kind: 'local', displayName: 'Local AI Server', isStandIn: false, available: true }];
    }
    return hook.listTargets();
  }

  /** Recent ephemeral compute task runs executed through Local AI Cockpit (newest first). */
  listComputeRuns(): readonly LocalAiComputeRunRecord[] {
    return [...this.computeRuns];
  }

  /**
   * Builds a single-use owner-approval lease preview for running a Local AI Cockpit task
   * (`benchmark`, `batch_inference`, or `eval`) on ephemeral compute. Refuses fail-closed when OFF.
   */
  async previewComputeTask(raw: unknown): Promise<ComputeLeasePreview> {
    if (this.closing) throw coded('Lattice Aspect is shutting down; nothing new starts.', 'UNAVAILABLE');
    const held = this.opts.pause?.holding();
    if (held) throw coded(`${held} Nothing was started.`, 'PAUSED');
    const hook = this.opts.compute?.();
    if (!hook || !hook.isEnabled()) {
      throw coded('Rented computers are turned off on this PC (LATTICE_NATIVE_COMPUTE).', 'UNAVAILABLE');
    }
    const b = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    const modelRef = this.resolveComputeModelRef(b);
    const driverId = typeof b.driverId === 'string' && b.driverId.trim()
      ? b.driverId.trim()
      : typeof b.targetId === 'string' && b.targetId.startsWith('compute:')
        ? b.targetId.slice('compute:'.length).trim()
        : '';
    if (!driverId) throw coded('Choose an ephemeral compute driver.', 'BAD_REQUEST');
    const ttlSeconds = Number(b.ttlSeconds ?? 300);
    const budgetCapUsd = Number(b.budgetCapUsd ?? 1);
    const mountAllowlist = Array.isArray(b.mountAllowlist) ? b.mountAllowlist.map(String) : undefined;
    const specObj = b.spec && typeof b.spec === 'object' && !Array.isArray(b.spec)
      ? (b.spec as Readonly<Record<string, unknown>>)
      : undefined;
    try {
      return await hook.previewInferenceCompute({
        driverId,
        modelRef,
        ttlSeconds,
        budgetCapUsd,
        ...(mountAllowlist ? { mountAllowlist } : {}),
        ...(typeof b.projectId === 'string' && b.projectId.trim() ? { projectId: b.projectId.trim() } : {}),
        ...(typeof b.image === 'string' && b.image.trim() ? { image: b.image.trim() } : {}),
        ...(typeof b.machineType === 'string' && b.machineType.trim() ? { machineType: b.machineType.trim() } : {}),
        ...(typeof b.workloadTarget === 'string' && b.workloadTarget.trim() ? { workloadTarget: b.workloadTarget.trim() } : {}),
        ...(specObj ? { spec: specObj } : {}),
      });
    } catch (err) {
      throw mapProfileComputeError(err);
    }
  }

  /**
   * Executes a Local AI Cockpit inference/benchmark/eval task on an explicitly approved WP-7 allocation.
   * Strictly fail-closed when `LATTICE_NATIVE_COMPUTE` is OFF or without an approved allocation / single-use proposal token.
   */
  async runComputeTask(raw: unknown, opts?: { ownerApprovalId?: string }): Promise<LocalAiComputeRunRecord> {
    if (this.closing) throw coded('Lattice Aspect is shutting down; nothing new starts.', 'UNAVAILABLE');
    const held = this.opts.pause?.holding();
    if (held) throw coded(`${held} Nothing was started.`, 'PAUSED');
    const hook = this.opts.compute?.();
    if (!hook || !hook.isEnabled()) {
      throw coded('Rented computers are turned off on this PC (LATTICE_NATIVE_COMPUTE). Use a launch profile on this PC instead.', 'UNAVAILABLE');
    }
    const b = (raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {}) as Record<string, unknown>;
    const profileId = typeof b.profileId === 'string' && b.profileId.trim() ? b.profileId.trim() : undefined;
    const modelRef = this.resolveComputeModelRef(b);
    const rawKind = b.taskKind;
    const taskKind: 'benchmark' | 'batch_inference' | 'eval' = rawKind === 'benchmark' || rawKind === 'batch_inference' || rawKind === 'eval'
      ? rawKind
      : 'eval';
    const driverId = typeof b.driverId === 'string' && b.driverId.trim()
      ? b.driverId.trim()
      : typeof b.targetId === 'string' && b.targetId.startsWith('compute:')
        ? b.targetId.slice('compute:'.length).trim()
        : undefined;
    const id = randomBytes(4).toString('hex');
    const operationId = typeof b.operationId === 'string' && b.operationId.trim()
      ? b.operationId.trim()
      : `op_localai_${id}`;
    const specObj = b.spec && typeof b.spec === 'object' && !Array.isArray(b.spec)
      ? (b.spec as Readonly<Record<string, unknown>>)
      : undefined;

    try {
      const result = await hook.provisionAndRunInferenceTask({
        operationId,
        modelRef,
        taskKind,
        ...(typeof b.allocationId === 'string' && b.allocationId.trim() ? { allocationId: b.allocationId.trim() } : {}),
        ...(driverId ? { driverId } : {}),
        ...(b.ttlSeconds !== undefined ? { ttlSeconds: Number(b.ttlSeconds) } : {}),
        ...(b.budgetCapUsd !== undefined ? { budgetCapUsd: Number(b.budgetCapUsd) } : {}),
        ...(Array.isArray(b.mountAllowlist) ? { mountAllowlist: b.mountAllowlist.map(String) } : {}),
        ...(typeof b.projectId === 'string' && b.projectId.trim() ? { projectId: b.projectId.trim() } : {}),
        ...(typeof b.image === 'string' && b.image.trim() ? { image: b.image.trim() } : {}),
        ...(typeof b.machineType === 'string' && b.machineType.trim() ? { machineType: b.machineType.trim() } : {}),
        ...(typeof b.workloadTarget === 'string' && b.workloadTarget.trim() ? { workloadTarget: b.workloadTarget.trim() } : {}),
        ...(specObj ? { spec: specObj } : {}),
        ...(opts?.ownerApprovalId ? { ownerApprovalId: opts.ownerApprovalId } : {}),
        ...(typeof b.approvalProposalToken === 'string' && b.approvalProposalToken.trim()
          ? { approvalProposalToken: b.approvalProposalToken.trim() }
          : {}),
        ...(typeof b.timeoutSeconds === 'number' ? { timeoutSeconds: b.timeoutSeconds } : {}),
        ...(b.autoStopAfterRun === true ? { autoStopAfterRun: true } : {}),
      });

      const completionLabel = result.resultKind === 'validation_workload'
        ? 'Validation workload completed (verified report — not GPU model inference)'
        : 'Practice run finished';
      const computeDescriptor: LocalAiComputeDescriptor = {
        capabilityScope: result.descriptor.capabilityScope,
        isStandIn: result.descriptor.isStandIn,
        executionMode: result.descriptor.executionMode,
        billingBasis: result.descriptor.billingBasis,
        label: result.descriptor.label,
        ...(result.descriptor.expectedOutputPath ? { expectedOutputPath: result.descriptor.expectedOutputPath } : {}),
      };
      const record: LocalAiComputeRunRecord = {
        id,
        ...(profileId ? { profileId } : {}),
        modelRef,
        taskKind,
        allocationId: result.allocation.id,
        driverId: result.allocation.driverId,
        operationId,
        allocationState: result.allocation.state,
        displayState: result.displayState,
        provisionedNewAllocation: result.provisionedNewAllocation,
        exitCode: result.job.exitCode,
        summary: result.job.exitCode === 0
          ? `${completionLabel} — ${result.job.summary}`
          : `Compute job exited with code ${result.job.exitCode}: ${result.job.summary}`,
        resultKind: result.resultKind,
        computeDescriptor,
        ...(result.verifiedOutput ? {
          verifiedOutputPath: result.verifiedOutput.relativePath,
          verifiedOutputSha256: result.verifiedOutput.sha256,
        } : {}),
        metering: result.metering,
        artifacts: result.artifacts.map((art) => ({
          id: art.record.id,
          relativePath: art.record.relativePath,
          sha256: art.record.sha256,
          sizeBytes: art.record.sizeBytes,
          mediaType: art.record.mediaType,
          verified: true as const,
        })),
        completedAt: new Date(this.now()).toISOString(),
      };
      this.computeRuns.unshift(record);
      if (this.computeRuns.length > 25) this.computeRuns.length = 25;
      return record;
    } catch (err) {
      throw mapProfileComputeError(err);
    }
  }

  /** Stops/destroys an active ephemeral compute allocation initiated for Local AI Cockpit. */
  async stopComputeAllocation(allocationId: string, reason = 'Stopped from Local AI Cockpit') {
    const hook = this.opts.compute?.();
    if (!hook || !hook.isEnabled()) {
      throw coded('Rented computers are turned off on this PC (LATTICE_NATIVE_COMPUTE).', 'UNAVAILABLE');
    }
    try {
      const allocation = await hook.stopAllocation(allocationId, reason);
      return {
        id: allocation.id,
        driverId: allocation.driverId,
        state: allocation.state,
        displayState: formatComputeAllocationStateLabel(allocation.state),
        updatedAt: allocation.updatedAt,
      };
    } catch (err) {
      throw mapProfileComputeError(err);
    }
  }

  private resolveComputeModelRef(b: Record<string, unknown>): string {
    if (typeof b.modelRef === 'string' && b.modelRef.trim()) {
      return b.modelRef.trim();
    }
    if (typeof b.profileId === 'string' && b.profileId.trim()) {
      const p = this.find(b.profileId.trim());
      return aliasFor(p) || p.name;
    }
    throw coded('Provide modelRef or a saved profileId.', 'BAD_REQUEST');
  }

  private now() { return this.opts.now?.() ?? Date.now(); }
  /** C2: the reader of llama.cpp builds' capabilities this service was given, which the routes share (one cache). */
  get capabilities(): CapabilityReader | undefined { return this.opts.capabilities; }
  private dir() { return path.join(this.opts.dataDir, 'local-profiles'); }
  private file() { return path.join(this.dir(), 'profiles.json'); }

  // ------------------------------------------------------------------------------------------------ the stored list

  private load(): void {
    if (!fs.existsSync(this.file())) return;
    try {
      const v = JSON.parse(fs.readFileSync(this.file(), 'utf8')) as Partial<StoreFile>;
      if (v?.version !== FILE_VERSION || !Array.isArray(v.profiles)) throw new Error('not a profile list this build knows');
      for (const [i, raw] of v.profiles.slice(0, MAX_PROFILES).entries()) {
        const problems = shapeProblems(raw);
        if (problems.length || !ID.test(String((raw as LaunchProfile)?.id))) { this.problems.push(`Profile ${i + 1} was left out: ${problems[0] ?? 'its id is not valid'}`); continue; }
        this.profiles.push(normalise(raw as LaunchProfile, (raw as LaunchProfile).id));
      }
    } catch (error) { this.problems.push(`data/local-profiles/profiles.json could not be read (${(error as Error).message}); it is left as it is until a profile is saved.`); }
  }
  private save(): void { writeDurable(this.file(), JSON.stringify({ version: FILE_VERSION, profiles: this.profiles } satisfies StoreFile, null, 2)); }

  private find(id: string): LaunchProfile {
    const p = this.profiles.find(x => x.id === id);
    if (!p) throw coded('There is no launch profile with that id.', 'NOT_FOUND');
    return p;
  }
  private active(id: string): boolean { const r = this.runs.get(id); return this.pending.has(id) || !!r && (r.phase === 'starting' || r.phase === 'running' || r.phase === 'stopping'); }

  /** Every check of a profile: its shape, then that its files and folder exist and its port is free (a linked profile's
   * port is expected to be in use, and a profile's own running server holds its own). */
  async validate(raw: unknown, id?: string): Promise<LaunchProfile> {
    const problems = shapeProblems(raw, { requireWindow: true });
    if (problems.length) throw coded(problems.join(' '), 'BAD_REQUEST');
    const p = normalise(raw as LaunchProfile, id ?? 'pending0'), spec = specOf(p.backend);
    if (startableSpec(spec)) {
      if (!isFile(p.executable!)) problems.push(`The program ${p.executable} does not exist.`);
      if (p.backend === 'llama-cpp' && !isFile(p.model)) problems.push(`The model file ${p.model} does not exist.`);
      for (const [what, f] of sideFiles(p)) if (!isFile(f)) problems.push(`The ${what} ${f} does not exist.`);
      // saving never starts a process: the build's capabilities count only when a read of it is already kept
      const caps = p.backend === 'llama-cpp' && p.executable ? this.opts.capabilities?.cached(p.executable) : undefined;
      if (caps) problems.push(...capabilityProblems(p, caps));
      if (p.cwd && !isDir(p.cwd)) problems.push(`The working folder ${p.cwd} does not exist.`);
      const ours = id ? this.runs.get(id) : undefined;
      const holdsIt = !!ours && ours.port === p.port && (ours.phase === 'starting' || ours.phase === 'running' || ours.phase === 'stopping');
      if (!holdsIt && await portInUse(p.port)) problems.push(`127.0.0.1:${p.port} is already in use by another program. Choose another port. A server already running there is used as it is, never replaced.`);
    }
    if (problems.length) throw coded(problems.join(' '), 'BAD_REQUEST');
    return p;
  }

  async create(raw: unknown): Promise<ProfileView> {
    if (this.profiles.length >= MAX_PROFILES) throw coded(`There are already ${MAX_PROFILES} launch profiles.`, 'CONFLICT');
    let id = randomBytes(4).toString('hex');
    while (this.profiles.some(p => p.id === id)) id = randomBytes(4).toString('hex');
    const p = await this.validate(raw, id);
    this.profiles.push(p); this.save();
    return this.view(p);
  }

  async update(id: string, raw: unknown): Promise<ProfileView> {
    const prev = this.find(id);
    if (this.active(id)) throw coded('Stop its server before changing this profile.', 'CONFLICT');
    // the display-only card name stays through an edit that leaves the devices as they were (the form does not show it)
    const r = raw && typeof raw === 'object' ? (raw as Record<string, unknown>) : undefined;
    const keepName = prev.cardName && r && r.cardName === undefined && (r.devices ?? '') === (prev.devices ?? '');
    const p = await this.validate(keepName ? { ...r, cardName: prev.cardName } : raw, id);
    this.profiles = this.profiles.map(x => (x.id === id ? p : x)); this.seen.delete(id); this.save();
    this.syncLiveEndpointsFile();
    return this.view(p);
  }

  remove(id: string): { removed: string } {
    const p = this.find(id);
    if (this.active(id)) throw coded('Stop its server before removing this profile.', 'CONFLICT');
    this.profiles = this.profiles.filter(x => x.id !== id); this.runs.delete(id); this.seen.delete(id); this.save();
    this.syncLiveEndpointsFile();
    return { removed: p.id };
  }

  // ------------------------------------------------------------------------------------------------ what is shown

  view(p: LaunchProfile): ProfileView {
    const spec = specOf(p.backend), run = this.runs.get(p.id), seen = this.seen.get(p.id), startable = startableSpec(spec);
    let command: ProfileView['command'], commandProblem: string | undefined;
    if (startable) { try { command = buildCommand(p); } catch (error) { commandProblem = (error as Error).message; } }
    const ours = !!run && (run.phase === 'starting' || run.phase === 'running' || run.phase === 'stopping');
    const state: ProfileView['state'] = run && run.phase !== 'stopped' ? run.phase : seen?.answering && !seen.ours ? 'linked' : 'stopped';
    const since = run?.phase === 'running' && run.runningSince ? run.runningSince : ours ? run!.startedAt : state === 'linked' ? seen!.at : undefined;
    let modelBytes: number | undefined;
    if (p.backend === 'llama-cpp') { try { modelBytes = fs.statSync(p.model).size; } catch { /* not there now: the fit says unknown */ } }
    const endpoint = state === 'running' || state === 'linked';
    // C2: what the running server said of itself; a window smaller than the profile's is its detail, in the words the rail uses
    const served = state === 'running' ? run?.servedWindow : undefined, vision = state === 'running' ? run?.vision : undefined;
    const short = served !== undefined && !!p.contextTokens && served < p.contextTokens ? contextShortText({ label: p.name, context: served, contextTokens: p.contextTokens }) : undefined;
    // the names of the devices it names, from the build's device list when one was already read in this run (2026-11-25:
    // On this PC says the card, not "Vulkan1"); reading the list here never starts a program
    const wanted = (p.devices ?? '').split(',').map((d) => d.trim()).filter(Boolean);
    const listed = wanted.length && p.backend === 'llama-cpp' && p.executable ? this.opts.capabilities?.devices(p.executable) : undefined;
    const deviceNames = listed ? wanted.flatMap((w) => { const d = listed.find((x) => x.id === w); return d ? [{ id: w, name: d.name }] : []; }) : [];
    return {
      profile: p, backendLabel: spec.label, startable, ...(command ? { command } : {}), ...(commandProblem ? { commandProblem } : {}), state,
      ...(since ? { since: new Date(since).toISOString() } : {}), ...(ours && run?.pid ? { pid: run.pid } : {}),
      ...(short ? { detail: short } : state !== 'linked' && run?.detail ? { detail: run.detail } : state === 'linked' ? { detail: `Something answers ${spec.health} on 127.0.0.1:${p.port} that Lattice Aspect didn’t start this time. It’s used as it is and never stopped.` } : {}),
      ...(served !== undefined ? { servedWindow: served } : {}), ...(vision !== undefined ? { vision } : {}), ...(deviceNames.length ? { deviceNames } : {}),
      ...(run ? { lines: run.log.tail(12) } : {}), ...(endpoint ? { endpointId: profileEndpointId(p.id) } : {}), ...(modelBytes ? { modelBytes } : {}),
      ...(seen ? { health: { at: new Date(seen.at).toISOString(), answering: seen.answering, ...(seen.status !== undefined ? { status: seen.status } : {}), ours: seen.ours } } : {}),
    };
  }

  report(): ProfilesReport {
    const backends: ProfileBackend[] = BACKENDS.map(b => ({ kind: b.kind, label: b.label, startable: startableSpec(b), health: b.health, ...(b.ports[0] ? { defaultPort: b.ports[0] } : {}) }));
    return { profiles: this.profiles.map(p => this.view(p)), backends, ...(this.problems.length ? { problems: [...this.problems] } : {}) };
  }

  get(id: string): ProfileView { return this.view(this.find(id)); }

  /** Cockpit plan M1: the profiles whose server of ours is starting, running or stopping on that card label. */
  cardHolders(card: string): CardHolder[] {
    return this.profiles.filter(p => sameCard(p.card, card) && this.active(p.id)).map(p => ({ kind: 'launch-profile', id: p.id, label: p.name }));
  }

  /** The endpoints local agents can use now: each server of ours that answers, and each linked one that answered its last
   * health check. Ids are "profile-<id>", apart from the configured endpoints' own. */
  endpoints(): LocalEndpointConfig[] {
    const out: LocalEndpointConfig[] = [];
    for (const p of this.profiles) {
      const run = this.runs.get(p.id), seen = this.seen.get(p.id);
      const ours = !!run && (run.phase === 'starting' || run.phase === 'running' || run.phase === 'stopping');
      if (run?.phase !== 'running' && (ours || !seen?.answering || seen.ours)) continue;
      const spec = specOf(p.backend);
      out.push({ id: profileEndpointId(p.id), label: p.name.slice(0, 60), baseUrl: `http://127.0.0.1:${p.port}`, healthPath: spec.health, startTimeoutSec: Math.max(5, p.startTimeoutSec), ...(p.contextTokens && p.contextTokens >= 1024 ? { contextTokens: p.contextTokens } : {}) });
    }
    return out;
  }

  /**
   * Atomically mirrors live running/linked endpoints to `<dataDir>/local-live-endpoints.json` (stripped of launchers,
   * stop commands, and secrets) so out-of-process runtime hosts see live `profile-*` endpoints immediately and across
   * restarts, removing the file cleanly when no live endpoints remain.
   */
  syncLiveEndpointsFile(): void {
    if (this.closing) return;
    try {
      const live = [...this.endpoints(), ...(this.opts.moreLive?.() ?? [])];
      if (live.length > 0) {
        writeLiveLocalEndpointsFile(this.opts.dataDir, live, {
          ownerPid: process.pid,
          updatedAt: new Date(this.now()).toISOString(),
        });
        this.liveEndpointsFileWritten = true;
      } else if (this.liveEndpointsFileWritten) {
        removeLiveLocalEndpointsFile(this.opts.dataDir);
        this.liveEndpointsFileWritten = false;
      }
    } catch { /* live endpoint mirror never fails profile operations */ }
  }

  /** Bind endpoint readings to the current profile run. A llama.cpp launch always passes its model's exact --alias. */
  endpointObservation(endpoint: LocalEndpointConfig): ProfileObservation | null {
    const p = this.profiles.find(p => profileEndpointId(p.id) === endpoint.id && endpoint.baseUrl === `http://127.0.0.1:${p.port}`);
    if (!p) return null;
    const run = this.runs.get(p.id), seen = this.seen.get(p.id);
    if (run?.phase === 'running' && !run.exited) {
      if (seen && !seen.answering) return null;
      const alias = aliasFor(p);
      const served = p.backend === 'llama-cpp' && run.servedWindow !== undefined && (run.modelAlias === undefined || run.modelAlias === alias)
        ? { model: alias, tokens: run.servedWindow } : undefined;
      return { instance: run, served };
    }
    if (run?.phase === 'starting' || run?.phase === 'stopping') return null;
    return seen?.answering && !seen.ours ? { instance: seen } : null;
  }

  // ------------------------------------------------------------------------------------------------ start, stop, health

  /** Start a profile's server. Returns at once with "starting"; settled(id) resolves once it answers or has failed. */
  async start(id: string): Promise<ProfileView> {
    const p = this.find(id), spec = specOf(p.backend);
    if (this.active(id)) return this.view(p);
    if (this.closing) throw coded('Lattice Aspect is shutting down; nothing new starts.', 'UNAVAILABLE');
    const held = this.opts.pause?.holding();
    if (held) throw coded(`${held} ${p.name} was not started.`, 'PAUSED');
    if (!startableSpec(spec)) throw coded(`${spec.label} is only linked here. Lattice Aspect never starts or stops it. Start it yourself. This profile points at 127.0.0.1:${p.port}.`, 'UNSUPPORTED');
    let command: ReturnType<typeof buildCommand>;
    try { command = buildCommand(p); } catch (error) { throw coded((error as Error).message, 'BAD_REQUEST'); }
    this.pending.add(id);
    const notes: string[] = [];
    try {
      const missing = [p.executable!, ...(p.backend === 'llama-cpp' ? [p.model, ...sideFiles(p).map(([, f]) => f)] : [])].filter(f => !isFile(f));
      if (missing.length) throw coded(`${missing.join(' and ')} ${missing.length === 1 ? 'does' : 'do'} not exist, so ${p.name} was not started.`, 'BAD_REQUEST');
      if (p.cwd && !isDir(p.cwd)) throw coded(`The working folder ${p.cwd} does not exist, so ${p.name} was not started.`, 'BAD_REQUEST');
      // a build Agentic OS installed must still be the file it put in place, before anything runs it (its --help included)
      const changed = await this.opts.programCheck?.(p.executable!);
      if (changed) throw coded(changed, 'BAD_REQUEST');
      // C2: what this build can do, read first (kept, or one --help); a read that fails does not block the start
      if (p.backend === 'llama-cpp' && this.opts.capabilities) {
        let read: Awaited<ReturnType<CapabilityReader['readCapabilities']>> | undefined;
        try { read = await this.opts.capabilities.readCapabilities(p.executable); } catch (error) {
          if ((error as { code?: string }).code === 'PAUSED') throw coded(`${(error as Error).message.replace(/ Its help was not read\.$/, '')} ${p.name} was not started.`, 'PAUSED');
          notes.push(`the build's capabilities could not be read (${(error as Error).message}); its settings were not checked against it.`);
        }
        if (read?.capabilities) {
          const problems = capabilityProblems(p, read.capabilities);
          if (problems.length) throw coded(`${problems.join(' ')} ${p.name} was not started.`, 'BAD_REQUEST');
          notes.push(`the build's help lists every setting this profile uses (read ${read.capabilities.at}).`);
        } else if (read?.problem) notes.push(`the build's capabilities could not be read (${read.problem}); its settings were not checked against it.`);
      }
      // cockpit plan M1: one card tag across ComfyUI, launch profiles and configured endpoints
      if (p.card) {
        const holder = await this.opts.cardCheck?.(p.card, { kind: 'launch-profile', id: p.id });
        if (holder) throw coded(cardHeldText(holder, p.card, p.name), 'CONFLICT');
      }
      if (await portInUse(p.port)) throw coded(`Something is already listening on 127.0.0.1:${p.port}, so ${p.name} wasn’t started. A server Lattice Aspect finds already running is used as it is, never stopped or replaced. Use Health to see whether it answers, or choose another port.`, 'CONFLICT');
      const late = this.opts.pause?.holding();
      if (late) throw coded(`${late} ${p.name} was not started.`, 'PAUSED');
      if (this.closing) throw coded('Lattice Aspect is shutting down; nothing new starts.', 'UNAVAILABLE');
      this.launch(p, spec, command, notes);
    } finally { this.pending.delete(id); }
    return this.view(p);
  }

  private launch(p: LaunchProfile, spec: BackendSpec, command: ReturnType<typeof buildCommand>, notes: string[] = []): void {
    fs.mkdirSync(this.dir(), { recursive: true });
    this.prune(p.id);
    const started = this.now(), stamp = new Date(started).toISOString().replace(/[:.]/g, '-'), file = path.join(this.dir(), `${p.id}-${stamp}.log`);
    fs.writeFileSync(file, '');
    const log = new ServerLog(file, p.leaveRunning);
    let exitDone!: () => void, settleDone!: () => void;
    const run: Run = { phase: 'starting', startedAt: started, log, exited: false, exit: new Promise<void>(r => { exitDone = r; }), settled: new Promise<void>(r => { settleDone = r; }), leaveRunning: p.leaveRunning, port: p.port, health: spec.health };
    this.runs.set(p.id, run); this.seen.delete(p.id);
    this.syncLiveEndpointsFile();
    log.note(`${new Date(started).toISOString()} starting ${p.name}: ${command.line}${p.cwd ? ` (in ${p.cwd})` : ''}`);
    for (const n of notes) log.note(n);
    const env = { ...launcherEnv(this.opts.env ?? process.env), ...command.env };
    let child: ChildProcess, fd: number | undefined;
    try {
      if (p.leaveRunning) fd = fs.openSync(file, 'a');
      // A server left running at quit is started detached (out of the service's job) and writes into its own file; any
      // other is the service's child, in its job, with its output read through pipes.
      child = this.spawn(command.command, command.args, { cwd: p.cwd, windowsHide: true, shell: false, env, detached: p.leaveRunning, stdio: fd !== undefined ? ['ignore', fd, fd] : ['ignore', 'pipe', 'pipe'] });
    } catch (error) {
      Object.assign(run, { phase: 'failed', exited: true, detail: `${p.name} could not be started: ${(error as Error).message}` });
      exitDone(); settleDone(); return;
    } finally { if (fd !== undefined) fs.closeSync(fd); }
    run.child = child; run.pid = child.pid; run.executable = command.command;
    if (process.platform === 'win32' && isRealChildProcess(child) && child.pid) {
      const inspect = this.opts.inspectProcess ?? ((pid, expected) => inspectOnce(pid, expected, false));
      run.rootIdentityReady = inspect(child.pid)
        .then((obs) => {
          if ((obs.state === 'same' || obs.state === 'gone') && obs.identity) {
            run.rootIdentity = obs.identity;
            return obs.identity;
          }
          return undefined;
        })
        .catch(() => undefined);
    }
    if (!p.leaveRunning) {
      run.custody = attachChildProcessCustody({
        host: this.opts.processHost?.(),
        key: `local-profile:${p.id}:${started}`,
        child,
        executablePath: command.command,
        activeProcessLimit: 64,
      });
    }
    child.stdout?.on('data', (c: Buffer) => log.write(c));
    child.stderr?.on('data', (c: Buffer) => log.write(c));
    if (p.leaveRunning) child.unref();
    else trackProcess(child, () => { void this.end(run).catch(() => undefined); });
    child.once('error', (error) => {
      if (run.exited) return;
      run.exited = true; log.note(`could not be run: ${error.message}`);
      void run.custody?.release();
      if (run.phase === 'starting' || run.phase === 'running') Object.assign(run, { phase: 'failed', detail: `${p.name} could not be run: ${error.message}` });
      this.syncLiveEndpointsFile();
      exitDone();
    });
    child.once('exit', (code, signal) => {
      run.exited = true;
      if (run.phase !== 'stopping') void run.custody?.release();
      const how = code === null ? `signal ${signal}` : `exit code ${code}`;
      log.note(`${new Date(this.now()).toISOString()} ended with ${how}.`);
      if (run.phase === 'starting') Object.assign(run, { phase: 'failed', detail: `${p.name} ended with ${how} before it answered ${spec.health} on 127.0.0.1:${p.port}.` });
      else if (run.phase === 'running') Object.assign(run, { phase: 'failed', detail: `${p.name} ended by itself with ${how}.` });
      // Never flip `stopping` to `stopped` inside `child.once('exit')`: `stop()` / `watch()` / `shutdown()` transition
      // strictly after `end(run)` confirms root + verified descendants are gone (J10-22).
      this.syncLiveEndpointsFile();
      exitDone();
    });
    void this.watch(p, run).finally(settleDone);
  }

  /** Keep the newest few logs of a profile; older ones are the app's own files and go. */
  private prune(id: string): void {
    try {
      const mine = fs.readdirSync(this.dir()).filter(f => f.startsWith(`${id}-`) && f.endsWith('.log')).sort();
      for (const f of mine.slice(0, Math.max(0, mine.length - (KEEP_LOGS - 1)))) { try { fs.unlinkSync(path.join(this.dir(), f)); } catch { /* still in use: kept */ } }
    } catch { /* nothing to prune */ }
  }

  private async watch(p: LaunchProfile, run: Run): Promise<void> {
    const deadline = run.startedAt + p.startTimeoutSec * 1000, poll = this.opts.pollMs ?? POLL_MS;
    while (run.phase === 'starting' && this.runs.get(p.id) === run) {
      const h = await probeHealth(p.port, run.health);
      if (run.phase !== 'starting') return;
      if (h.answering) {
        Object.assign(run, { phase: 'running', runningSince: this.now(), detail: `Answered ${run.health} after ${Math.round((this.now() - run.startedAt) / 1000)} s.` });
        this.syncLiveEndpointsFile();
        run.log.note(`answered ${run.health} on 127.0.0.1:${p.port}.`);
        // C2: one read of what the server serves; unknown when it does not say, and never a failed start
        if (p.backend === 'llama-cpp') {
          const props = await readProps(p.port, this.opts.propsMs ?? PROPS_MS);
          if (this.runs.get(p.id) === run && (run.phase as Run['phase']) === 'running') {
            Object.assign(run, props);
            run.log.note(props.servedWindow !== undefined ? `/props: serving a ${props.servedWindow} tokens window${props.vision !== undefined ? `, image input ${props.vision ? 'on' : 'off'}` : ''}.` : '/props did not say the served window; it is left unknown.');
            // Record an app-owned start entry once both /health and /props answer (evidence sheet only; never promotes verdict or fit)
            if (props.servedWindow !== undefined && this.verifiedListeners.size) {
              const deviceNames = p.executable ? this.opts.capabilities?.devices(p.executable) : undefined;
              const event: VerifiedStartEvent = {
                profile: p,
                servedWindow: props.servedWindow,
                ...(props.vision !== undefined ? { vision: props.vision } : {}),
                ...(props.modelAlias ? { modelAlias: props.modelAlias } : {}),
                ...(props.slots !== undefined ? { slots: props.slots } : {}),
                loadSeconds: Math.max(0, (this.now() - run.startedAt) / 1000),
                recordedAt: new Date(this.now()).toISOString(),
                ...(deviceNames ? { deviceNames } : {}),
              };
              for (const fn of this.verifiedListeners) { try { fn(event); } catch { /* recording never fails a start */ } }
            }
          }
        }
        return;
      }
      if (this.now() >= deadline) {
        run.failAfterEnd = `${p.name} did not answer ${run.health} on 127.0.0.1:${p.port} within ${p.startTimeoutSec} seconds, so Lattice Aspect stopped the server it started (PID ${run.pid}).`;
        run.log.note(`no answer within ${p.startTimeoutSec} s; ending the server it started (PID ${run.pid}).`);
        run.phase = 'stopping';
        this.syncLiveEndpointsFile();
        const ended = await this.end(run);
        Object.assign(run, { phase: 'failed', detail: ended ? run.failAfterEnd : `${p.name} didn’t answer within ${p.startTimeoutSec} seconds, and it isn’t confirmed yet that it and the programs it started (PID ${run.pid}) have stopped.` });
        this.syncLiveEndpointsFile();
        return;
      }
      await Promise.race([new Promise(r => setTimeout(r, poll)), run.exit]);
    }
  }

  /** Ask, then end firmly. Only ever the child this service holds (and its confirmed job/tree). */
  private async end(run: Run): Promise<boolean> {
    const child = run.child;
    if (!child) return true;
    if (run.custody) {
      await Promise.race([run.custody.attached, new Promise<void>(r => setTimeout(r, 500))]);
    }
    const jobAttached = Boolean(!this.opts.terminate && run.custody?.isJobAttached());
    const realWin = process.platform === 'win32' && isRealChildProcess(child);
    if (run.exited && !jobAttached && !realWin) return true;
    const gone = (ms: number) => Promise.race([run.exit.then(() => true), new Promise<boolean>(r => setTimeout(() => r(false), ms))]);
    const inspect = this.opts.inspectProcess ?? ((pid: number, expected?: OwnedProcessIdentity) => inspectOnce(pid, expected, false));
    const snapshotDesc = this.opts.snapshotDescendants ?? snapshotVerifiedDescendants;
    const verifyWindowMs = this.opts.verifyDescendantsMs ?? VERIFY_DESCENDANTS_MS;
    const capturedDescendants = new Map<string, OwnedProcessIdentity>();
    let snapshotFailed = false;
    const captureLiveDescendants = async () => {
      if (!realWin || jobAttached || run.exited || !run.pid) return;
      if (!run.rootIdentity && run.rootIdentityReady) {
        await Promise.race([run.rootIdentityReady, new Promise<void>(r => setTimeout(r, 5_000))]);
      }
      if (!run.rootIdentity && !run.exited) {
        const obs = await inspect(run.pid).catch(() => undefined);
        if (obs && (obs.state === 'same' || obs.state === 'gone') && obs.identity) {
          run.rootIdentity = obs.identity;
        }
      }
      if (!run.rootIdentity) {
        if (!run.exited) snapshotFailed = true;
        return;
      }
      if (run.exited) return;
      try {
        const found = await snapshotDesc(run.pid);
        mergeVerifiedDescendants(capturedDescendants, found, run.rootIdentity);
      } catch {
        snapshotFailed = true;
      }
    };
    try {
      await captureLiveDescendants();
      if (!run.exited) {
        run.log.note(`asking PID ${run.pid} to end.`);
        const asked = await this.terminate(child, false).catch(() => false);
        if (asked && await gone(this.opts.graceMs ?? GRACE_MS)) {
          if (jobAttached && run.custody) {
            const remaining = await run.custody.liveMemberCount().catch(() => undefined);
            if (remaining === 0) return true;
            run.log.note(`PID ${run.pid} exited, but job descendants may still be running (${remaining ?? 'unknown'}); ending process tree firmly.`);
          } else if (realWin) {
            if (!snapshotFailed && await verifyDescendantsEnded([...capturedDescendants.values()], inspect, verifyWindowMs)) {
              return true;
            }
            run.log.note(`PID ${run.pid} exited, but verified descendants could not yet be confirmed gone; ending process tree firmly.`);
          } else {
            return true;
          }
        } else {
          run.log.note(asked ? `it did not end within ${Math.round((this.opts.graceMs ?? GRACE_MS) / 1000)} s; ending it firmly.` : 'it did not take the request to end (a console server usually does not); ending it firmly.');
        }
      }
      if (jobAttached && run.custody) {
        const hostEnded = await run.custody.terminateViaHost({ adopt: true }).catch(() => false);
        if (hostEnded && await gone(FIRM_MS)) return true;
        const childAlive = child.exitCode === null && child.signalCode === null && !run.exited;
        if (childAlive) await this.terminate(child, true).catch(() => false);
        const rootGone = await gone(FIRM_MS);
        const afterCount = await run.custody.liveMemberCount().catch(() => undefined);
        if (rootGone && afterCount === 0) return true;
        if (child.exitCode === null && child.signalCode === null && !run.exited) {
          try { child.kill('SIGKILL'); } catch { /* reported unresolved below */ }
          await gone(3_000);
        }
        run.stopUnresolved = true;
        return false;
      }
      if (realWin) {
        // Snapshot any verified descendants spawned before sending firm kill (while root handle is still live).
        await captureLiveDescendants();
        const childAlive = child.exitCode === null && child.signalCode === null && !run.exited;
        if (childAlive) await this.terminate(child, true).catch(() => false);
        let rootGone = await gone(FIRM_MS);
        if (!rootGone && child.exitCode === null && child.signalCode === null && !run.exited) {
          try { child.kill('SIGKILL'); } catch { /* reported unresolved below */ }
          rootGone = await gone(3_000);
        }
        if (!rootGone || snapshotFailed) {
          run.stopUnresolved = true;
          return false;
        }
        const descendantsGone = await verifyDescendantsEnded([...capturedDescendants.values()], inspect, verifyWindowMs);
        if (descendantsGone) return true;
        run.stopUnresolved = true;
        return false;
      }
      const childAlive = child.exitCode === null && child.signalCode === null && !run.exited;
      const treeOk = childAlive ? await this.terminate(child, true).catch(() => false) : true;
      const rootGone = await gone(FIRM_MS);
      if (rootGone && treeOk) return true;
      if (child.exitCode === null && child.signalCode === null && !run.exited) {
        try { child.kill('SIGKILL'); } catch { /* reported unresolved below */ }
        await gone(3_000);
      }
      run.stopUnresolved = true;
      return false;
    } finally {
      void run.custody?.release();
    }
  }

  /** Resolves once the last start of a profile answered or failed (tests, and the route that waits). */
  settled(id: string): Promise<void> { return this.runs.get(id)?.settled ?? Promise.resolve(); }

  async stop(id: string): Promise<ProfileView> {
    const p = this.find(id), run = this.runs.get(id);
    if (run?.phase === 'stopping') return this.view(p);
    if (!run || !run.child || run.exited || run.phase === 'stopped' || run.phase === 'failed') {
      throw coded(`Lattice Aspect has no running server of its own for ${p.name}, so it stops nothing. Whatever is on 127.0.0.1:${p.port} wasn’t started by the app this time, and a server it finds running is never stopped.`, 'CONFLICT');
    }
    run.phase = 'stopping'; run.detail = undefined;
    this.syncLiveEndpointsFile();
    const ended = await this.end(run);
    if (!ended) Object.assign(run, { phase: 'failed', detail: `${p.name} (PID ${run.pid}) was asked to stop and then forced to stop, but it isn’t confirmed yet that every program it started has stopped.` });
    else if (run.phase === 'stopping') Object.assign(run, { phase: 'stopped', detail: 'Stopped.' });
    this.syncLiveEndpointsFile();
    return this.view(p);
  }

  /** One GET of the backend's health route on the profile's port. */
  async health(id: string): Promise<ProfileView> {
    const p = this.find(id), spec = specOf(p.backend), run = this.runs.get(id);
    const ours = !!run && (run.phase === 'starting' || run.phase === 'running' || run.phase === 'stopping');
    const h = await probeHealth(p.port, spec.health);
    this.seen.set(id, { at: this.now(), answering: h.answering, ...(h.status !== undefined ? { status: h.status } : {}), ours });
    this.syncLiveEndpointsFile();
    return this.view(p);
  }

  /** At quit: stop every server this run started, except those whose profile says to leave it running. */
  async shutdown(): Promise<{ ended: string[]; left: string[]; unconfirmed: string[] }> {
    this.closing = true;
    const ended: string[] = [], left: string[] = [], unconfirmed: string[] = [];
    await Promise.all([...this.runs.entries()].map(async ([id, run]) => {
      if (!run.child || run.exited) return;
      const name = this.profiles.find(p => p.id === id)?.name ?? id;
      if (run.leaveRunning) { run.log.note('left running at quit, as its profile says.'); left.push(name); return; }
      run.phase = 'stopping';
      if (await this.end(run)) {
        if (run.phase === 'stopping') Object.assign(run, { phase: 'stopped', detail: 'Stopped.' });
        ended.push(name);
      } else {
        Object.assign(run, { phase: 'failed', detail: `${name} (PID ${run.pid}): it isn’t confirmed yet that it and the programs it started have stopped.` });
        unconfirmed.push(name);
      }
    }));
    removeLiveLocalEndpointsFile(this.opts.dataDir);
    this.liveEndpointsFileWritten = false;
    return { ended, left, unconfirmed };
  }
}

function isRealChildProcess(child: ChildProcess): boolean {
  return typeof child.pid === 'number'
    && Number.isInteger(child.pid)
    && child.pid > 0
    && typeof (child as { spawnfile?: unknown }).spawnfile === 'string'
    && (child as { spawnfile: string }).spawnfile.length > 0;
}

function mergeVerifiedDescendants(
  target: Map<string, OwnedProcessIdentity>,
  descendants: readonly OwnedProcessIdentity[],
  rootIdentity: OwnedProcessIdentity,
): void {
  let rootCreated: bigint | undefined;
  try { rootCreated = BigInt(rootIdentity.createdAt); } catch { /* ignore */ }
  for (const d of descendants) {
    if (d.pid === rootIdentity.pid) continue;
    if (rootCreated !== undefined) {
      try {
        if (BigInt(d.createdAt) < rootCreated) continue;
      } catch {
        continue;
      }
    }
    target.set(`${d.pid}:${d.createdAt}`, d);
  }
}

async function verifyDescendantsEnded(
  descendants: readonly OwnedProcessIdentity[],
  inspect: (pid: number, expected?: OwnedProcessIdentity) => Promise<ProcessObservation>,
  windowMs: number,
): Promise<boolean> {
  if (descendants.length === 0) return true;
  const pending = new Map<string, OwnedProcessIdentity>(
    descendants.map((d) => [`${d.pid}:${d.createdAt}`, d]),
  );
  const deadline = Date.now() + Math.max(0, windowMs);
  while (pending.size > 0) {
    const entries = [...pending.entries()];
    const results = await Promise.all(
      entries.map(async ([key, identity]) => {
        try {
          const obs = await inspect(identity.pid, identity);
          const state = obs.state as string;
          return { key, confirmedGone: state === 'gone' || state === 'reused' || state === 'different' };
        } catch {
          return { key, confirmedGone: false };
        }
      }),
    );
    for (const r of results) {
      if (r.confirmedGone) pending.delete(r.key);
    }
    if (pending.size === 0) return true;
    if (Date.now() >= deadline) return false;
    await new Promise((r) => setTimeout(r, 150));
  }
  return true;
}

/** The program check every start applies (and the capabilities read, capabilities.ts): the full path of one of the
 * backend's own binaries by name, never another program or a shell. Existence is checked where it is used. */
export function executableProblem(spec: BackendSpec, executable: unknown): string | undefined {
  if (!absolute(executable)) return `"executable" must be the full path of ${spec.binaries.join(' or ')}.`;
  if (!spec.binaries.some(b => b.toLowerCase() === path.win32.basename(executable as string).toLowerCase())) return `"executable" must be ${spec.binaries.join(' or ')}, the ${spec.label} program; a profile never runs another program or a shell.`;
  return undefined;
}

/** Every check that needs no file or port: what a stored or sent profile must look like. When requireWindow is true
 * (create and update), a llama.cpp profile must carry contextTokens; load() leaves it false so already-saved llama.cpp
 * profiles without a window still open, show commandProblem, and refuse Start until edited. Ollama leaves it optional. */
export function shapeProblems(raw: unknown, opts: { requireWindow?: boolean } = {}): string[] {
  const v = (raw ?? {}) as Record<string, unknown>, problems: string[] = [];
  if (!raw || typeof raw !== 'object') return ['A profile must be an object.'];
  if (!TEXT(v.name, 60)) problems.push('"name" must be some text, at most 60 characters.');
  const spec = BACKENDS.find(b => b.kind === v.backend);
  if (!spec) { problems.push('"backend" must be one of the catalog\'s backends.'); return problems; }
  const startable = startableSpec(spec);
  if (!Number.isInteger(v.port) || (v.port as number) < 1024 || (v.port as number) > 65535) problems.push('"port" must be a whole number from 1024 to 65535.');
  if (startable) {
    const exe = executableProblem(spec, v.executable);
    if (exe) problems.push(exe);
    if (spec.kind === 'llama-cpp' && !absolute(v.model)) problems.push('"model" must be the full path of the model file (.gguf).');
    if (spec.kind === 'ollama' && !(typeof v.model === 'string' && MODEL_NAME.test(v.model))) problems.push('"model" must be one of Ollama\'s model names, such as qwen3:8b.');
  } else {
    if (v.model !== undefined && v.model !== '' && !(typeof v.model === 'string' && MODEL_NAME.test(v.model))) problems.push('"model" must be the backend\'s model name.');
    if (Array.isArray(v.extraArgs) && v.extraArgs.length) problems.push(`${spec.label} is linked only, so a profile for it takes no arguments.`);
  }
  if (v.contextTokens !== undefined && (!Number.isInteger(v.contextTokens) || (v.contextTokens as number) < 512 || (v.contextTokens as number) > 4_194_304)) problems.push('"contextTokens" must be a whole number of tokens from 512 to 4,194,304.');
  else if (opts.requireWindow && spec.kind === 'llama-cpp' && v.contextTokens === undefined) problems.push(WINDOW_REQUIRED);
  if (v.gpuLayers !== undefined && (spec.kind !== 'llama-cpp' || !Number.isInteger(v.gpuLayers) || (v.gpuLayers as number) < 0 || (v.gpuLayers as number) > 999)) problems.push(spec.kind === 'llama-cpp' ? '"gpuLayers" must be a whole number from 0 to 999.' : `${spec.label} does not take a number of layers from a profile.`);
  if (v.devices !== undefined && v.devices !== '' && (spec.kind !== 'llama-cpp' || typeof v.devices !== 'string' || !/^[A-Za-z0-9_,:-]{1,100}$/.test(v.devices))) problems.push(spec.kind === 'llama-cpp' ? '"devices" must be device names separated by commas, such as Vulkan0,CUDA0.' : `${spec.label} does not take devices from a profile.`);
  problems.push(...settingsProblems(v, spec.kind, spec.label));
  if (startable) { const a = argsProblem(v.extraArgs ?? [], spec.kind); if (a) problems.push(a); }
  if (v.cwd !== undefined && v.cwd !== '' && !absolute(v.cwd)) problems.push('"cwd" must be a full folder path.');
  if (v.card !== undefined && v.card !== '') { const c = startable ? cardProblem(v.card) : `${spec.label} is linked only and never started here, so a profile for it takes no card label.`; if (c) problems.push(c); }
  // display only (2026-11-25): the card's name as the one-press setup or the walk chose it; no rule reads it
  if (v.cardName !== undefined && v.cardName !== '' && !(typeof v.cardName === 'string' && v.cardName.length <= 80 && !/[\r\n]/.test(v.cardName))) problems.push('"cardName" must be the card\'s name, at most 80 characters.');
  if (v.leaveRunning !== undefined && typeof v.leaveRunning !== 'boolean') problems.push('"leaveRunning" must be true or false.');
  if (v.startTimeoutSec !== undefined && (!Number.isInteger(v.startTimeoutSec) || (v.startTimeoutSec as number) < 5 || (v.startTimeoutSec as number) > 1800)) problems.push('"startTimeoutSec" must be 5 to 1800 seconds.');
  return problems;
}

/** C2: the other files a llama.cpp profile names (the vision projector, the draft model), each with what it is. */
function sideFiles(p: LaunchProfile): Array<[string, string]> {
  return [...(p.projector ? [['vision projector', p.projector] as [string, string]] : []), ...(p.speculative?.draftModel ? [['draft model', p.speculative.draftModel] as [string, string]] : [])];
}

/** The C2 settings as stored: only those set, each in its own type (a llama.cpp profile only; shapeProblems refuses them
 * elsewhere). A profile stored before C2 has none, and its stored form is unchanged. */
function settingsOf(v: LaunchProfile): Partial<LaunchProfile> {
  if (v.backend !== 'llama-cpp') return {};
  const sp = v.speculative;
  return {
    ...(v.alias ? { alias: v.alias } : {}), ...(v.projector ? { projector: v.projector } : {}),
    ...(sp ? { speculative: { method: sp.method, ...(sp.draftModel ? { draftModel: sp.draftModel } : {}), ...(sp.draftTokens !== undefined ? { draftTokens: sp.draftTokens } : {}) } } : {}),
    ...(v.kvCacheType ? { kvCacheType: v.kvCacheType } : {}), ...(v.flashAttention ? { flashAttention: v.flashAttention } : {}), ...(v.noMmap === true ? { noMmap: true } : {}),
    ...(v.batch !== undefined ? { batch: v.batch } : {}), ...(v.ubatch !== undefined ? { ubatch: v.ubatch } : {}), ...(v.concurrentRequests !== undefined ? { concurrentRequests: v.concurrentRequests } : {}),
  };
}

/** The stored form: only the fields a profile has, each in its own type. */
function normalise(v: LaunchProfile, id: string): LaunchProfile {
  const spec = specOf(v.backend), startable = startableSpec(spec);
  return {
    id, name: v.name.trim(), backend: v.backend, ...(startable && v.executable ? { executable: v.executable } : {}), model: typeof v.model === 'string' ? v.model.trim() : '', port: v.port,
    ...(v.contextTokens !== undefined ? { contextTokens: v.contextTokens } : {}), ...(v.gpuLayers !== undefined ? { gpuLayers: v.gpuLayers } : {}), ...(v.devices ? { devices: v.devices } : {}),
    ...settingsOf(v),
    extraArgs: startable && Array.isArray(v.extraArgs) ? [...v.extraArgs] : [], ...(startable && v.cwd ? { cwd: v.cwd } : {}), ...(startable && typeof v.card === 'string' && v.card.trim() ? { card: v.card.trim() } : {}),
    ...(startable && typeof v.cardName === 'string' && v.cardName.trim() ? { cardName: displayCardName(v.cardName) } : {}),
    leaveRunning: startable && v.leaveRunning === true, startTimeoutSec: v.startTimeoutSec ?? DEFAULT_PROFILE_TIMEOUT_SEC,
  };
}

function mapProfileComputeError(err: unknown): Error {
  if (err instanceof ComputeConsumerArtifactError) {
    return coded(err.message, 'ARTIFACT_VERIFICATION_FAILED');
  }
  if (err instanceof ComputeAllocationError) {
    if (err.code === 'OWNER_APPROVAL_REQUIRED' || err.code === 'OWNER_APPROVAL_DENIED' || err.code === 'AMBIENT_CREDENTIALS_FORBIDDEN') {
      return coded(err.message, 'FORBIDDEN');
    }
    if (err.code === 'NOT_FOUND' || err.code === 'PROVIDER_NOT_FOUND') {
      return coded(err.message, 'NOT_FOUND');
    }
    if (err.code === 'PROVIDER_UNAVAILABLE') {
      return coded(err.message, 'UNAVAILABLE');
    }
    if (err.code === 'INVALID_STATE' || err.code === 'ALLOCATION_EXPIRED') {
      return coded(err.message, 'CONFLICT');
    }
    return coded(err.message, 'BAD_REQUEST');
  }
  return err instanceof Error ? err : new Error(String(err));
}
