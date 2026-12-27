// Runner for LIVE-CHECK-C1-RUNTIME-HOST-RESTART
// (docs/native-architecture/activation/LIVE-CHECK-C1-RUNTIME-HOST-RESTART.md).
//
// Execution path:
//   Packaged Lattice Aspect v2.exe (same buildId from dist/build-manifest.json)
//   -> ManagedSessions -> ProviderV3Facade -> ManagedRuntimeHostAdapter
//   -> SupervisedRuntimeHostClient -> out-of-process host-process.js (on Lattice Aspect v2.exe)
//   -> ClaudeV3Driver (Turn 1: pending approval across same-build detach)
//   -> CodexV3Driver  (Turn 2: Standard Local, network on, scoped approvals; mid-stream detach + Stop)
//
// Safety gates (Rule 2, Rule 3, Rule 5):
//   - Without --i-have-robins-ok (and without --dry-run / --check-wiring / --stand-in / --abort): exits 2 immediately.
//   - --dry-run: plain node, exit 0, validates strict os.tmpdir() bounds & build manifest, zero spawns.
//   - --check-wiring: plain node, exit 0, validates manifest, quit-app.ps1 flags, isolated v2 env vars,
//     seeded provider routes, approval policies, and evidence evaluators with zero app/CLI spawns.
//   - --stand-in: rehearses the entire body against the REAL packaged Lattice Aspect v2.exe using
//     deterministic stand-in Claude & Codex shims inside the temp workdir (zero real provider calls),
//     proving each active provider child executes strictly from standin-bin.
//   - --abort [stateFileOrWorkdir]: terminates any verified { pid, creationTime } processes left by a
//     previous run whose runner died, reading the marker-verified temp state file.
//   - Refuses standing v1/v2 ports; isolates all 17 v2 path env vars inside the temp folder; reads ONLY
//     the run's own temp data/page.key (never a real one); tracks processes as { pid, creationTime } and
//     verifies before every System32 taskkill.exe call (never by image name); emits a secret-scanned JSON
//     receipt on every exit path (PASS, FAIL, INCONCLUSIVE, error, hard timeout 124, signals 129/130/131/143).

import { createHmac, randomBytes } from 'node:crypto';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { clearTimeout, setTimeout } from 'node:timers';
import { fileURLToPath } from 'node:url';
import {
  APPROVAL_FLAG,
  MARKER_FILENAME,
  assertNoSecretsInReport,
  assertStrictTmpPath,
  buildProviderConfig,
  createRunDirectoryManager,
  createTurnBudget,
  decideExpectedPendingRequest,
  encodeClaudeProjectDirName,
  generateFreshRunId,
  inspectCodexIndexThreadsForProject,
  inspectExistingUnmarkedPath,
  isDirectRun,
  readRunMarker,
  resolveCanonicalPathWithNearestAncestor,
} from './live-check-harness.mjs';
import { writeStandinC1Providers } from './standin-c1-providers.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
export const REPO_ROOT = path.resolve(HERE, '..', '..');
export const CHECK_ID = 'LIVE-CHECK-C1-RUNTIME-HOST-RESTART';
export const CHECK_SLUG = 'c1-restart';
export const SCRIPT_REL = 'scripts/live-checks/check-c1-runtime-host-restart.mjs';
export const STATE_FILENAME = 'c1-trial-state.json';

export const DEFAULT_PORT = 49671;
export const FORBIDDEN_PORTS = new Set([4870, 4871, 4872, 4873, 4874, 4875, 4890, 4891, 4892, 4893, 4894, 4895, 4920, 4921, 4922, 4923, 4924, 4925]);
export const DEFAULT_MAX_TURNS = 2;
export const HARD_MAX_TURNS = 2;
export const DEFAULT_MAX_PROCESSES = 32;
export const HARD_MAX_PROCESSES = 48;
export const DEFAULT_PER_TURN_TIMEOUT_MS = 90_000;
export const DEFAULT_DETACH_TIMEOUT_MS = 20_000;
export const DEFAULT_ORPHAN_GRACE_MS = 120_000;
export const DEFAULT_QUIT_SETTLE_TIMEOUT_MS = 15_000;
export const DEFAULT_HARD_TIMEOUT_MS = 360_000;
export const HARD_TIMEOUT_CEILING_MS = 420_000;
export const CODEX_CHECKLIST_LINES = 350;

export const DEFAULT_CLAUDE_MODEL_FALLBACK = 'claude-sonnet-4-5';
export const DEFAULT_CODEX_MODEL_FALLBACK = 'gpt-5.4';

/**
 * Exhaustive list of every path-carrying environment variable used by v2 runtime isolation
 * (`V2_ISOLATED_PATH_ENV_VARS` in `shared/install-channel.ts`). Every one MUST point inside the
 * run's temp folder so the trial copy never touches standing v2's `~/.agentic-os/v2` or LocalAppData.
 * `AOS_LEASES_DIR` is intentionally omitted because heavy-job leases are machine-wide by design.
 */
export const REQUIRED_ISOLATED_ENV_VARS = Object.freeze([
  'AGENTIC_OS_DATA',
  'AGENTIC_OS_DATA_DIR',
  'AGENTIC_OS_LOCAL_DIR',
  'AGENTIC_OS_WORKTREES',
  'AGENTIC_OS_ATTACHMENTS',
  'AGENTIC_OS_BACKUPS',
  'AGENTIC_OS_INDEXES',
  'AOS_UPDATE_MARKER',
  'AOS_ISSUES_INBOX',
  'AOS_GATEWAY_DIR',
  'AOS_GATEWAY_STATUS',
  'AOS_GATEWAY_BACKEND',
  'AOS_MCP_CLIENTS_FILE',
  'AOS_MCP_DELIVERY_KEY_FILE',
  'AOS_MCP_EVENTS_DIR',
  'AOS_MCP_EVENTS_KEY_FILE',
  'AOS_MCP_REMOTE_FILE',
]);

const HEX64_RE = /^[0-9a-f]{64}$/;
const CANCEL_SETTLED_STATES = new Set(['interrupted', 'cancelled']);
const SYSTEM_ROOT = process.env.SystemRoot || 'C:\\Windows';
const PS_EXE = path.join(SYSTEM_ROOT, 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
export const TASKKILL_EXE = path.join(SYSTEM_ROOT, 'System32', 'taskkill.exe');

function makeFreshWorkdir(slug) {
  const ts = new Date().toISOString().replace(/[-:.TZ]/g, '').slice(0, 14);
  return path.join(os.tmpdir(), `lattice-${slug}-${ts}-${randomBytes(4).toString('hex')}`);
}

export function defaultV2Executable() {
  const localAppData = process.env.LOCALAPPDATA || path.join(os.homedir(), 'AppData', 'Local');
  return path.join(localAppData, 'Programs', 'Lattice Aspect', 'Lattice Aspect.exe');
}

function sleep(ms, signal) {
  if (signal?.aborted) {
    const err = new Error('Operation aborted.');
    err.code = 'ABORTED';
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      const err = new Error('Operation aborted.');
      err.code = 'ABORTED';
      reject(err);
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });
  });
}

function combineSignals(timeoutMs, outerSignal) {
  const timeoutSignal = AbortSignal.timeout(Math.max(100, timeoutMs));
  if (!outerSignal) return timeoutSignal;
  return AbortSignal.any([timeoutSignal, outerSignal]);
}

function clampInt(raw, fallback, min, max, flagName) {
  if (raw === undefined || raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isInteger(n)) {
    throw new Error(`${flagName} must be an integer (got '${String(raw)}').`);
  }
  if (n < min || n > max) {
    throw new Error(`${flagName} must be between ${min} and ${max} (got ${n}).`);
  }
  return n;
}

export function parseArgs(argv = process.argv.slice(2)) {
  const flags = new Set();
  const values = new Map();
  let abort = false;
  let abortTarget = '';

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (!arg.startsWith('--')) continue;
    if (arg === '--abort') {
      abort = true;
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) {
        abortTarget = next;
        i += 1;
      }
      continue;
    }
    if (arg.startsWith('--abort=')) {
      abort = true;
      abortTarget = arg.slice('--abort='.length);
      continue;
    }
    const eq = arg.indexOf('=');
    if (eq > 0) {
      values.set(arg.slice(0, eq), arg.slice(eq + 1));
      continue;
    }
    if ([
      APPROVAL_FLAG,
      '--dry-run',
      '--check-wiring',
      '--stand-in',
      '--force',
      '--keep-temp',
      '--help',
    ].includes(arg)) {
      flags.add(arg);
      continue;
    }
    const next = argv[i + 1];
    if (next === undefined || next.startsWith('--')) {
      throw new Error(`Flag ${arg} requires a value.`);
    }
    values.set(arg, next);
    i += 1;
  }

  const standIn = flags.has('--stand-in');
  const authorized = flags.has(APPROVAL_FLAG);
  const force = flags.has('--force');
  if (standIn && authorized) {
    throw new Error(`Cannot combine --stand-in with ${APPROVAL_FLAG}.`);
  }
  if (abort && (standIn || authorized)) {
    throw new Error(`Cannot combine --abort with --stand-in or ${APPROVAL_FLAG}.`);
  }
  if (force && !abort) {
    throw new Error('Flag --force may only be used with --abort.');
  }

  const port = clampInt(values.get('--port'), DEFAULT_PORT, 1024, 65535, '--port');
  if (FORBIDDEN_PORTS.has(port)) {
    throw new Error(`Refusing --port ${port}: ports 4870-4875, 4890-4895 and 4920-4925 are reserved for installed copies.`);
  }

  const workdirExplicit = values.has('--workdir');
  const projectExplicit = values.has('--project');
  const workdir = workdirExplicit ? String(values.get('--workdir')) : makeFreshWorkdir(CHECK_SLUG);
  const projectDir = projectExplicit ? String(values.get('--project')) : path.join(workdir, 'project');

  const rawHardTimeout = values.get('--hard-timeout-ms')
    ?? values.get('--timeout-ms')
    ?? (values.has('--hard-timeout-s') ? String(Number(values.get('--hard-timeout-s')) * 1000) : undefined);

  return {
    authorized,
    dryRun: flags.has('--dry-run'),
    checkWiring: flags.has('--check-wiring'),
    standIn,
    abort,
    abortTarget: abortTarget.trim(),
    force,
    keepTemp: flags.has('--keep-temp'),
    help: flags.has('--help'),
    port,
    workdir,
    workdirExplicit,
    projectDir,
    projectExplicit,
    appExe: values.get('--app-exe') ? path.resolve(String(values.get('--app-exe'))) : defaultV2Executable(),
    claudeModel: String(values.get('--claude-model') ?? '').trim(),
    codexModel: String(values.get('--codex-model') ?? '').trim(),
    maxTurns: clampInt(values.get('--max-turns'), DEFAULT_MAX_TURNS, 1, HARD_MAX_TURNS, '--max-turns'),
    maxProcesses: clampInt(values.get('--max-processes'), DEFAULT_MAX_PROCESSES, 4, HARD_MAX_PROCESSES, '--max-processes'),
    perTurnTimeoutMs: clampInt(values.get('--per-turn-timeout-ms'), DEFAULT_PER_TURN_TIMEOUT_MS, 10_000, 180_000, '--per-turn-timeout-ms'),
    detachTimeoutMs: clampInt(values.get('--detach-timeout-ms'), DEFAULT_DETACH_TIMEOUT_MS, 5_000, 60_000, '--detach-timeout-ms'),
    orphanGraceMs: clampInt(values.get('--orphan-grace-ms'), DEFAULT_ORPHAN_GRACE_MS, 15_000, 600_000, '--orphan-grace-ms'),
    hardTimeoutMs: clampInt(rawHardTimeout, DEFAULT_HARD_TIMEOUT_MS, 15_000, HARD_TIMEOUT_CEILING_MS, '--hard-timeout-ms'),
  };
}

function normalizeWinComparable(p) {
  const res = resolveCanonicalPathWithNearestAncestor(p);
  const resolved = res?.ok && typeof res.canonicalPath === 'string' ? res.canonicalPath : path.resolve(String(p || ''));
  const root = path.parse(resolved).root;
  const trimmed = resolved.length > root.length ? resolved.replace(/[\\/]+$/, '') : resolved;
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

function isPathInsideOrEqual(candidate, container) {
  const c = normalizeWinComparable(candidate);
  const root = normalizeWinComparable(container);
  if (c === root) return true;
  const sep = process.platform === 'win32' ? '\\' : '/';
  const prefix = root.endsWith(sep) ? root : `${root}${sep}`;
  return c.startsWith(prefix);
}

function pathsOverlapCanonical(a, b) {
  return isPathInsideOrEqual(a, b) || isPathInsideOrEqual(b, a);
}

function isolatedClientDevPort(port) {
  const candidates = [port + 10, port + 20, port - 1, port + 1];
  for (const c of candidates) {
    if (c >= 1024 && c <= 65535 && c !== port && !FORBIDDEN_PORTS.has(c)) return c;
  }
  return 4904;
}

/**
 * Builds the complete isolated environment variable map for the trial v2 copy so `v2ChannelEnvDefaults()`
 * never falls back to standing v2's `~/.agentic-os/v2` or `%LOCALAPPDATA%\Lattice Aspect v2`.
 */
export function buildTrialIsolatedEnv({
  safeRoot,
  dataDir = path.join(safeRoot, 'data'),
  localDir = path.join(safeRoot, 'local'),
  backupsDir = path.join(safeRoot, 'backups'),
  port = DEFAULT_PORT,
  orphanGraceMs = DEFAULT_ORPHAN_GRACE_MS,
  repoRoot = REPO_ROOT,
}) {
  const root = path.resolve(safeRoot);
  const userDir = path.join(root, 'user');
  const mcpDir = path.join(userDir, 'mcp');
  return {
    LATTICE_INSTALL_CHANNEL: 'v2',
    LATTICE_RUNTIME_HOST_ORPHAN_GRACE_MS: String(orphanGraceMs),
    AGENTIC_OS_JOIN_LINKS: 'off',
    AGENTIC_OS_MODULES_OFF: 'remote,mcp-gateway',
    AGENTIC_OS_REPO: path.resolve(repoRoot),
    AGENTIC_OS_PORT: String(port),
    AGENTIC_OS_CLIENT_DEV_PORT: String(isolatedClientDevPort(port)),
    AGENTIC_OS_DATA: path.resolve(dataDir),
    AGENTIC_OS_DATA_DIR: path.resolve(dataDir),
    AGENTIC_OS_LOCAL_DIR: path.resolve(localDir),
    AGENTIC_OS_WORKTREES: path.join(root, 'worktrees'),
    AGENTIC_OS_ATTACHMENTS: path.join(root, 'attachments'),
    AGENTIC_OS_BACKUPS: path.resolve(backupsDir),
    AGENTIC_OS_INDEXES: path.join(root, 'indexes'),
    AOS_UPDATE_MARKER: path.join(userDir, 'updating.json'),
    AOS_ISSUES_INBOX: path.join(userDir, 'issues-inbox'),
    AOS_GATEWAY_DIR: mcpDir,
    AOS_GATEWAY_STATUS: path.join(userDir, 'gateway-status.json'),
    AOS_GATEWAY_BACKEND: path.join(userDir, 'gateway-backend.json'),
    AOS_MCP_CLIENTS_FILE: path.join(mcpDir, 'clients.json'),
    AOS_MCP_DELIVERY_KEY_FILE: path.join(mcpDir, 'delivery.key'),
    AOS_MCP_EVENTS_DIR: path.join(mcpDir, 'events'),
    AOS_MCP_EVENTS_KEY_FILE: path.join(mcpDir, 'events.key'),
    AOS_MCP_REMOTE_FILE: path.join(mcpDir, 'remote.json'),
  };
}

/**
 * Asserts every required isolated v2 path env var is set, resolves strictly inside `safeRoot`,
 * and does NOT overlap standing v1 or v2 user/local folders. Throws on any violation.
 */
export function assertTrialEnvIsolated(envMap, safeRoot, { env = process.env, home = os.homedir() } = {}) {
  const canonicalRoot = assertStrictTmpPath(safeRoot, { label: 'safeRoot' });
  const localAppData = env.LOCALAPPDATA?.trim() && path.isAbsolute(env.LOCALAPPDATA.trim())
    ? path.resolve(env.LOCALAPPDATA.trim())
    : path.join(home, 'AppData', 'Local');
  const forbiddenSharedRoots = [
    path.join(home, '.agentic-os', 'release'),
    path.join(home, '.agentic-os', 'v2'),
    path.join(home, '.agentic-os', 'issues-inbox'),
    path.join(home, '.agentic-os', 'updating.json'),
    path.join(home, '.agentic-os', 'mcp'),
    path.join(home, '.agentic-os', 'gateway-status.json'),
    path.join(home, '.agentic-os', 'gateway-backend.json'),
    path.join(localAppData, 'Lattice Aspect'),
    path.join(localAppData, 'Lattice Aspect v2'),
    // Legacy v1 LocalAppData folder name on disk (must never overlap with trial paths).
    path.join(localAppData, ['Agentic', 'OS'].join(' ')),
  ];

  const violations = [];
  for (const key of REQUIRED_ISOLATED_ENV_VARS) {
    const raw = typeof envMap?.[key] === 'string' ? envMap[key].trim() : '';
    if (!raw) {
      violations.push(`Missing isolated env var ${key}.`);
      continue;
    }
    if (!path.isAbsolute(raw)) {
      violations.push(`Isolated env var ${key} is not absolute: '${raw}'.`);
      continue;
    }
    if (!isPathInsideOrEqual(raw, canonicalRoot)) {
      violations.push(`Isolated env var ${key} ('${raw}') escapes trial temp root '${canonicalRoot}'.`);
      continue;
    }
    for (const shared of forbiddenSharedRoots) {
      if (pathsOverlapCanonical(raw, shared)) {
        violations.push(`Isolated env var ${key} ('${raw}') overlaps shared v1/v2 path '${shared}'.`);
        break;
      }
    }
  }
  if (violations.length > 0) {
    throw new Error(`Trial environment isolation check failed:\n${violations.map((v) => `  - ${v}`).join('\n')}`);
  }
  return { ok: true, checkedCount: REQUIRED_ISOLATED_ENV_VARS.length };
}

/**
 * Rule 5 pure kill predicate: permits killing ONLY when live process PID and exact Win32 creationTime
 * match what this trial run recorded, and never kills self.
 */
export function shouldKillVerifiedProcess({ expectedPid, expectedCreationTime, liveProcess, selfPid = process.pid }) {
  if (!Number.isInteger(expectedPid) || expectedPid <= 0 || expectedPid === selfPid) {
    return { kill: false, reason: 'invalid-or-self' };
  }
  const expectedCt = typeof expectedCreationTime === 'string' ? expectedCreationTime.trim() : '';
  if (!expectedCt) {
    return { kill: false, reason: 'missing-creation-time' };
  }
  if (!liveProcess) {
    return { kill: false, reason: 'already-gone' };
  }
  const livePid = Number(liveProcess.pid ?? liveProcess.ProcessId);
  const liveCt = typeof (liveProcess.creationTime ?? liveProcess.CreationTime) === 'string'
    ? String(liveProcess.creationTime ?? liveProcess.CreationTime).trim()
    : '';
  if (livePid !== expectedPid || !liveCt) {
    return { kill: false, reason: 'already-gone' };
  }
  if (liveCt !== expectedCt) {
    return { kill: false, reason: 'pid-reused', liveCreationTime: liveCt };
  }
  return { kill: true, reason: 'verified-match' };
}

function parseFileTime(raw) {
  if (typeof raw !== 'string') return null;
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  try {
    const val = globalThis.BigInt(trimmed);
    return val > 0n ? val : null;
  } catch {
    return null;
  }
}

/**
 * Computes `selfPid` plus its live parent chain (never allowed to be matched or killed by the runner or `--abort`).
 */
export function computeSelfAncestorPids(allProcesses, selfPid = process.pid) {
  const excluded = new Set();
  if (Number.isInteger(selfPid) && selfPid > 0) excluded.add(selfPid);
  const byPid = new Map();
  for (const proc of Array.isArray(allProcesses) ? allProcesses : []) {
    const pid = Number(proc?.pid ?? proc?.ProcessId);
    if (Number.isInteger(pid) && pid > 0) byPid.set(pid, proc);
  }
  let cur = byPid.get(selfPid);
  const visited = new Set([selfPid]);
  while (cur) {
    const parentPid = Number(cur.parentPid ?? cur.ParentProcessId);
    if (!Number.isInteger(parentPid) || parentPid <= 0 || visited.has(parentPid)) break;
    const parent = byPid.get(parentPid);
    if (!parent) break;
    const curCt = parseFileTime(String(cur.creationTime ?? cur.CreationTime ?? ''));
    const parentCt = parseFileTime(String(parent.creationTime ?? parent.CreationTime ?? ''));
    if (curCt !== null && parentCt !== null && parentCt > curCt) break;
    visited.add(parentPid);
    excluded.add(parentPid);
    cur = parent;
  }
  return excluded;
}

/**
 * Pure Items 1 & 2 process selector:
 * - Walks children of verified `{ pid, creationTime }` roots ONLY when `child.creationTime >= parent.creationTime`.
 * - Accepts a `dataDir`/`safeRoot` command-line match ONLY for the trial app's own executable (`appExe`) or
 *   an already-verified descendant of a verified root (and walks verified children of any matched `appExe`).
 * - Never includes `selfPid`, its parent chain (`computeSelfAncestorPids`), or `excludePids`.
 */
export function selectTrialProcesses({
  allProcesses,
  roots = [],
  appExe = '',
  dataDir = '',
  safeRoot = '',
  selfPid = process.pid,
  excludePids = [],
}) {
  const list = Array.isArray(allProcesses) ? allProcesses : [];
  const byPid = new Map();
  const byParent = new Map();
  for (const raw of list) {
    const pid = Number(raw?.pid ?? raw?.ProcessId);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    const rec = {
      pid,
      parentPid: Number(raw?.parentPid ?? raw?.ParentProcessId) || 0,
      name: typeof (raw?.name ?? raw?.Name) === 'string' ? String(raw.name ?? raw.Name) : '',
      executablePath: typeof (raw?.executablePath ?? raw?.ExecutablePath) === 'string' ? String(raw.executablePath ?? raw.ExecutablePath) : '',
      commandLine: typeof (raw?.commandLine ?? raw?.CommandLine) === 'string' ? String(raw.commandLine ?? raw.CommandLine) : '',
      creationTime: typeof (raw?.creationTime ?? raw?.CreationTime) === 'string' ? String(raw.creationTime ?? raw.CreationTime).trim() : '',
    };
    byPid.set(pid, rec);
    if (!byParent.has(rec.parentPid)) byParent.set(rec.parentPid, []);
    byParent.get(rec.parentPid).push(rec);
  }

  const excluded = computeSelfAncestorPids(list, selfPid);
  for (const p of Array.isArray(excludePids) ? excludePids : []) {
    if (Number.isInteger(p) && p > 0) excluded.add(p);
  }

  const matched = new Map();
  const queue = [];

  const enqueueRoot = (proc, tag) => {
    if (!proc || excluded.has(proc.pid) || matched.has(proc.pid)) return;
    if (parseFileTime(proc.creationTime) === null) return;
    matched.set(proc.pid, { ...proc, matchedBy: tag, depth: 0 });
    queue.push({ proc, depth: 0 });
  };

  const drainTree = () => {
    while (queue.length > 0) {
      const { proc: parent, depth } = queue.shift();
      const parentCt = parseFileTime(parent.creationTime);
      if (parentCt === null) continue;
      for (const child of byParent.get(parent.pid) ?? []) {
        if (excluded.has(child.pid) || matched.has(child.pid)) continue;
        const childCt = parseFileTime(child.creationTime);
        if (childCt === null || childCt < parentCt) continue;
        matched.set(child.pid, { ...child, matchedBy: 'tree', depth: depth + 1 });
        queue.push({ proc: child, depth: depth + 1 });
      }
    }
  };

  for (const r of Array.isArray(roots) ? roots : []) {
    const rpid = Number(r?.pid);
    const rct = typeof r?.creationTime === 'string' ? r.creationTime.trim() : '';
    if (!Number.isInteger(rpid) || rpid <= 0 || !rct) continue;
    const live = byPid.get(rpid);
    if (!live || live.creationTime !== rct) continue;
    enqueueRoot(live, 'tree');
  }
  drainTree();

  const dataNeedle = typeof dataDir === 'string' ? dataDir.toLowerCase() : '';
  const rootNeedle = typeof safeRoot === 'string' ? safeRoot.toLowerCase() : '';
  if (dataNeedle || rootNeedle) {
    for (const proc of byPid.values()) {
      if (excluded.has(proc.pid)) continue;
      const cmdLower = proc.commandLine.toLowerCase();
      const hitData = Boolean(dataNeedle) && cmdLower.includes(dataNeedle);
      const hitRoot = Boolean(rootNeedle) && cmdLower.includes(rootNeedle);
      if (!hitData && !hitRoot) continue;
      const existing = matched.get(proc.pid);
      if (existing) {
        existing.matchedBy = 'tree+cmdline';
      } else if (appExe && sameWindowsPath(proc.executablePath, appExe)) {
        enqueueRoot(proc, 'cmdline');
      }
    }
    drainTree();
  }

  return [...matched.values()];
}

/**
 * Pure Item 3 `--abort` live-runner guard: skips a run whose recorded runner `{ pid, creationTime }`
 * is still alive unless the caller named the run explicitly AND passed `--force`.
 */
export function evaluateAbortRunnerGuard({ stateRunner, liveRunnerProcess, hasExplicitTarget = false, force = false }) {
  const runnerPid = Number(stateRunner?.pid);
  const runnerCt = typeof stateRunner?.creationTime === 'string' ? stateRunner.creationTime.trim() : '';
  const runnerAlive = shouldKillVerifiedProcess({
    expectedPid: runnerPid,
    expectedCreationTime: runnerCt,
    liveProcess: liveRunnerProcess,
    selfPid: -1,
  }).kill;
  if (!runnerAlive) {
    return { action: 'proceed', runnerAlive: false, reason: 'Recorded runner process is no longer running.' };
  }
  if (hasExplicitTarget && force) {
    return { action: 'proceed', runnerAlive: true, reason: 'Explicit target named with --force; proceeding to abort live run.' };
  }
  return {
    action: 'skip-live-runner',
    runnerAlive: true,
    reason: hasExplicitTarget
      ? `Recorded runner PID ${runnerPid} is still alive; pass --force with the explicit target path to abort a live run.`
      : `Skipping active run because its runner PID ${runnerPid} is still alive (name the run explicitly with --force to abort).`,
  };
}

/**
 * Pure Item 4 model selector & live-catalog validator:
 * - In live runs (`standIn === false`), refuses empty catalogs and refuses any named override absent from
 *   the real catalog (never falls back to stand-in model names).
 * - In stand-in runs, uses the stand-in catalog (with fallback only when catalog is empty) and validates overrides when present.
 */
export function selectAndValidateProviderModel({ provider, override = '', catalogModels = [], standIn = false, fallback = '' }) {
  const normalized = [];
  const seen = new Set();
  for (const entry of Array.isArray(catalogModels) ? catalogModels : []) {
    const id = typeof entry === 'string'
      ? entry.trim()
      : (entry && typeof (entry.id ?? entry.model ?? entry.value) === 'string' ? String(entry.id ?? entry.model ?? entry.value).trim() : '');
    if (!id || seen.has(id)) continue;
    seen.add(id);
    normalized.push({ id, isDefault: Boolean(entry && typeof entry === 'object' && entry.isDefault === true) });
  }
  const ids = normalized.map((item) => item.id);
  const trimmedOverride = typeof override === 'string' ? override.trim() : '';

  if (standIn) {
    if (trimmedOverride) {
      if (ids.length > 0 && !ids.includes(trimmedOverride)) {
        return {
          ok: false,
          code: 'UNKNOWN_MODEL',
          provider,
          requested: trimmedOverride,
          availableModels: ids,
          reason: `Requested ${provider} model '${trimmedOverride}' is not in the stand-in catalog (available: ${ids.join(', ')}).`,
        };
      }
      return {
        ok: true,
        provider,
        model: trimmedOverride,
        source: ids.length > 0 ? 'override-verified' : 'override-standin',
        catalogCount: ids.length,
      };
    }
    const defaultItem = normalized.find((item) => item.isDefault);
    const chosen = defaultItem?.id ?? ids[0] ?? fallback;
    if (!chosen) {
      return { ok: false, code: 'CATALOG_UNAVAILABLE', provider, availableModels: [], reason: `No ${provider} model available.` };
    }
    return {
      ok: true,
      provider,
      model: chosen,
      source: defaultItem ? 'catalog-default' : (ids[0] ? 'catalog-first' : 'standin-fallback'),
      catalogCount: ids.length,
    };
  }

  if (ids.length === 0) {
    return {
      ok: false,
      code: 'CATALOG_UNAVAILABLE',
      provider,
      availableModels: [],
      reason: `Live ${provider} catalog returned no models; refusing to fall back to a stand-in model name.`,
    };
  }
  if (trimmedOverride) {
    if (!ids.includes(trimmedOverride)) {
      return {
        ok: false,
        code: 'UNKNOWN_MODEL',
        provider,
        requested: trimmedOverride,
        availableModels: ids.slice(0, 20),
        reason: `Requested ${provider} model '${trimmedOverride}' is not in the live catalog (available: ${ids.slice(0, 12).join(', ')}).`,
      };
    }
    return { ok: true, provider, model: trimmedOverride, source: 'override-verified', catalogCount: ids.length };
  }
  const defaultItem = normalized.find((item) => item.isDefault);
  return {
    ok: true,
    provider,
    model: defaultItem?.id ?? ids[0],
    source: defaultItem ? 'catalog-default' : 'catalog-first',
    catalogCount: ids.length,
  };
}

/**
 * Pure Item 6 evaluator: proves that in `--stand-in` mode, an active provider child process strictly
 * below `runtimeHostPid` is executing the expected stand-in entry inside `standinDir`, and no descendant
 * is executing a real Claude/Codex binary outside `standinDir`.
 */
export function verifyStandinProviderChild({ processes, runtimeHostPid, standinDir, expectedEntryBasename }) {
  if (!Number.isInteger(runtimeHostPid) || runtimeHostPid <= 0) {
    return { ok: false, matchedPid: null, expectedPath: null, reason: 'Missing valid runtimeHostPid.' };
  }
  if (!standinDir || !expectedEntryBasename) {
    return { ok: false, matchedPid: null, expectedPath: null, reason: 'Missing standinDir or expectedEntryBasename.' };
  }
  const list = Array.isArray(processes) ? processes : [];
  const byParent = new Map();
  const byPid = new Map();
  for (const proc of list) {
    const pid = Number(proc?.pid ?? proc?.ProcessId);
    const parentPid = Number(proc?.parentPid ?? proc?.ParentProcessId);
    if (!Number.isInteger(pid) || pid <= 0) continue;
    byPid.set(pid, proc);
    if (!byParent.has(parentPid)) byParent.set(parentPid, []);
    byParent.get(parentPid).push(pid);
  }

  const descendants = [];
  const rootProc = byPid.get(runtimeHostPid);
  const queue = [];
  const seen = new Set([runtimeHostPid]);
  const enqueueChildren = (parentPid, parentProc) => {
    const parentCt = parseFileTime(String(parentProc?.creationTime ?? parentProc?.CreationTime ?? ''));
    for (const childPid of byParent.get(parentPid) ?? []) {
      if (seen.has(childPid)) continue;
      const childProc = byPid.get(childPid);
      const childCt = parseFileTime(String(childProc?.creationTime ?? childProc?.CreationTime ?? ''));
      if (parentCt !== null && childCt !== null && childCt < parentCt) continue;
      queue.push(childPid);
    }
  };
  enqueueChildren(runtimeHostPid, rootProc);
  while (queue.length > 0) {
    const pid = queue.shift();
    if (seen.has(pid)) continue;
    seen.add(pid);
    const proc = byPid.get(pid);
    if (proc) descendants.push(proc);
    enqueueChildren(pid, proc);
  }

  const normSlash = (s) => String(s || '').replace(/\//g, '\\').toLowerCase();
  const canonicalStandinDir = normalizeWinComparable(standinDir);
  const expectedPath = path.join(canonicalStandinDir, expectedEntryBasename);
  const expectedNorm = normSlash(expectedPath);
  const expectedDirPrefix = `${normSlash(canonicalStandinDir)}\\`;

  const realCliPatterns = [
    /(?:^|[\s"'\\])claude\.exe(?:$|[\s"'])/i,
    /(?:^|[\s"'\\])codex\.exe(?:$|[\s"'])/i,
    /@anthropic-ai\\claude-code/i,
    /@openai\\codex/i,
  ];

  let matchedPid = null;
  for (const proc of descendants) {
    const pid = Number(proc.pid ?? proc.ProcessId);
    const cmdNorm = normSlash(proc.commandLine ?? proc.CommandLine ?? '');
    const exeNorm = normSlash(proc.executablePath ?? proc.ExecutablePath ?? '');
    const runsFromStandin = cmdNorm.includes(expectedNorm) || (exeNorm.startsWith(expectedDirPrefix) && exeNorm.endsWith(`\\${expectedEntryBasename.toLowerCase()}`));
    if (runsFromStandin) {
      if (matchedPid === null) matchedPid = pid;
      continue;
    }
    const exeInStandin = exeNorm.startsWith(expectedDirPrefix);
    if (!exeInStandin && realCliPatterns.some((re) => re.test(cmdNorm) || re.test(exeNorm))) {
      return {
        ok: false,
        matchedPid: null,
        expectedPath,
        reason: `Detected real provider binary under runtimeHostPid ${runtimeHostPid} (pid ${pid}) outside standin-bin.`,
      };
    }
  }

  if (matchedPid === null) {
    return {
      ok: false,
      matchedPid: null,
      expectedPath,
      reason: `No active descendant under runtimeHostPid ${runtimeHostPid} matched stand-in entry '${expectedEntryBasename}' inside standin-bin (checked ${descendants.length} descendant(s)).`,
    };
  }
  return {
    ok: true,
    matchedPid,
    expectedPath,
    descendantCount: descendants.length,
    reason: `Verified active stand-in child pid ${matchedPid} running '${expectedEntryBasename}' from standin-bin.`,
  };
}

/**
 * Pure Item 8 pre-answer gate: permits answering `'allow-once'` on Boot 2 ONLY when EVERY check holds
 * (exact same request ID, fresh boot binding, still pending after wait, sample.txt unchanged, verdict
 * refused with 409 CONFLICT, policy matched `'allow-once'`, and zero unexpected requests).
 */
export function shouldAnswerReopenedApproval({
  preDetachReq,
  reopenedReq,
  stillPendingAfterWait,
  fileUnchangedBeforeAnswer,
  verdictRefusedConflict = true,
  policyCheck,
  unexpectedRequestsCount = 0,
}) {
  const reasons = [];
  if (unexpectedRequestsCount > 0) {
    reasons.push(`Encountered ${unexpectedRequestsCount} unexpected pending request(s).`);
  }
  if (!preDetachReq?.id || !preDetachReq?.binding) {
    reasons.push('Missing pre-detach request id or binding.');
  }
  if (!reopenedReq?.id || !reopenedReq?.binding) {
    reasons.push('Missing re-opened request id or binding on Boot 2.');
  }
  if (reopenedReq && reopenedReq.state !== 'pending') {
    reasons.push(`Re-opened request state is '${String(reopenedReq.state)}', expected 'pending'.`);
  }
  if (preDetachReq?.id && reopenedReq?.id && reopenedReq.id !== preDetachReq.id) {
    reasons.push(`Request id mismatch (expected '${preDetachReq.id}', got '${reopenedReq.id}').`);
  }
  if (preDetachReq?.binding && reopenedReq?.binding && reopenedReq.binding === preDetachReq.binding) {
    reasons.push('Re-opened request did not receive a fresh boot binding.');
  }
  if (stillPendingAfterWait !== true) {
    reasons.push('Re-opened request did not remain pending through the wait window.');
  }
  if (fileUnchangedBeforeAnswer !== true) {
    reasons.push('Target file sample.txt changed before approval was answered.');
  }
  if (verdictRefusedConflict !== true) {
    reasons.push('Active-turn verdict probe did not return 409 CONFLICT.');
  }
  if (!policyCheck || policyCheck.accepted !== true || policyCheck.decision !== 'allow-once') {
    reasons.push(`Approval policy check did not accept 'allow-once' (${policyCheck?.reason ?? 'missing policyCheck'}).`);
  }
  if (reasons.length > 0) {
    return { allow: false, decision: null, reasons };
  }
  return { allow: true, decision: 'allow-once', reasons: [] };
}

/**
 * Pure Item 5 status classifier: a Claude failure or any non-Codex failure MUST report `'FAIL'`,
 * NEVER `'INCONCLUSIVE'`. `'INCONCLUSIVE'` is reserved strictly for a clean Claude pass where Codex
 * finished before mid-stream detach/Stop with zero other failures.
 */
export function computeOverallTrialStatus({
  ok,
  claudeProofPassed,
  codexInconclusive,
  otherNonCodexFailures = false,
}) {
  if (ok) return 'PASS';
  if (claudeProofPassed === true && codexInconclusive === true && otherNonCodexFailures !== true) {
    return 'INCONCLUSIVE';
  }
  return 'FAIL';
}

/**
 * Strict approval policy for Turn 1 (Claude): permits ONLY `kind === 'approval'` for file edits
 * (`Edit`, `MultiEdit`, `Write`) targeting `sample.txt` strictly inside the run's isolated `projectDir`,
 * answered strictly with `'allow-once'` (zero `req.decisions[0]` fallback). Everything else is refused.
 */
export function buildClaudeEditApprovalPolicy(projectDir, samplePath) {
  return {
    allowedKinds: ['approval'],
    allowedTools: ['Edit', 'MultiEdit', 'Write'],
    allowedRoots: projectDir ? [projectDir] : [],
    ...(samplePath ? { allowedTargets: [samplePath] } : {}),
    baseDir: projectDir,
    requireTargetInAllowedRoots: true,
    expectedDecision: 'allow-once',
  };
}

/** Strict refuse-all policy for Turn 2 (Codex) and post-approval Claude polling. */
export function buildCodexRefuseAllPolicy(projectDir) {
  return {
    allowedKinds: [],
    allowedRoots: projectDir ? [projectDir] : [],
    requireTargetInAllowedRoots: true,
    expectedDecision: null,
  };
}

/** Reads and validates dist/build-manifest.json for the single-build lock. */
export function readBuildManifest(repoRoot = REPO_ROOT) {
  const manifestPath = path.join(repoRoot, 'dist', 'build-manifest.json');
  if (!fs.existsSync(manifestPath)) {
    return { ok: false, manifestPath, reason: `Missing build manifest at ${manifestPath}.` };
  }
  try {
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    const buildId = typeof parsed?.buildId === 'string' ? parsed.buildId.trim().toLowerCase() : '';
    const stamp = typeof parsed?.stamp === 'string' ? parsed.stamp.trim().toLowerCase() : '';
    if (!HEX64_RE.test(buildId) || !HEX64_RE.test(stamp)) {
      return { ok: false, manifestPath, reason: 'Build manifest buildId/stamp is not 64-char hex.' };
    }
    return { ok: true, manifestPath, buildId, stamp };
  } catch (err) {
    return { ok: false, manifestPath, reason: `Could not parse build manifest: ${err instanceof Error ? err.message : String(err)}` };
  }
}

/** Pure evidence evaluator: Claude pending approval survived detach, re-opened with same id & fresh binding, and was never auto-answered. */
export function evaluateApprovalReopenEvidence({
  preDetachRequestId,
  preDetachBinding,
  postReattachRequestId,
  postReattachBinding,
  postReattachState,
  stillPendingAfterWait,
  fileUnchangedBeforeAnswer,
  verdictRefusedConflict,
  answeredDecision,
  unexpectedRequestsCount = 0,
}) {
  if (unexpectedRequestsCount > 0) {
    return { ok: false, reason: `Refused ${unexpectedRequestsCount} unexpected pending request(s).` };
  }
  if (!preDetachRequestId || !preDetachBinding) {
    return { ok: false, reason: 'No pending approval request was observed before Boot 1 detach.' };
  }
  if (!postReattachRequestId || !postReattachBinding) {
    return { ok: false, reason: 'Pending approval request was not re-opened on Boot 2.' };
  }
  if (postReattachRequestId !== preDetachRequestId) {
    return { ok: false, reason: `Re-opened approval request id mismatch (expected '${String(preDetachRequestId)}', got '${String(postReattachRequestId)}').` };
  }
  if (postReattachState !== 'pending') {
    return { ok: false, reason: `Expected re-opened approval state 'pending', got '${String(postReattachState)}'.` };
  }
  if (postReattachBinding === preDetachBinding) {
    return { ok: false, reason: 'Re-opened approval did not receive a fresh boot binding.' };
  }
  if (stillPendingAfterWait !== true) {
    return { ok: false, reason: 'Re-opened approval did not remain pending while awaiting explicit decision (possible auto-answer).' };
  }
  if (fileUnchangedBeforeAnswer !== true) {
    return { ok: false, reason: 'Target file sample.txt changed before approval was answered (possible auto-answer).' };
  }
  if (verdictRefusedConflict !== true) {
    return { ok: false, reason: 'Expected POST /api/managed/sessions/:id/verdict to return 409 CONFLICT while hosted turn is active.' };
  }
  if (answeredDecision !== 'allow-once') {
    return { ok: false, reason: `Expected explicit decision 'allow-once', got '${String(answeredDecision)}'.` };
  }
  return { ok: true, reason: 'Pending approval re-opened on Boot 2 with same id and fresh binding, never auto-answered, and completed on allow-once.' };
}

/** Pure evidence evaluator: marker string appears strictly once and numbered lines have no duplicate replay. */
export function evaluateSingleDeliveryEvidence({ text, marker, checkNumberedLines = false }) {
  const body = typeof text === 'string' ? text : '';
  if (!marker) return { ok: false, count: 0, duplicateLines: [], reason: 'Missing marker string.' };
  let count = 0;
  let pos = 0;
  while ((pos = body.indexOf(marker, pos)) !== -1) {
    count += 1;
    pos += marker.length;
  }
  const duplicateLines = [];
  if (checkNumberedLines) {
    const seen = new Set();
    for (const rawLine of body.split(/\r?\n/)) {
      const m = /^\s*(\d{1,4})\.\s+(.+)$/.exec(rawLine);
      if (!m) continue;
      const num = Number(m[1]);
      if (num >= 1 && num <= 1000) {
        if (seen.has(num)) duplicateLines.push(num);
        else seen.add(num);
      }
    }
  }
  if (count !== 1) {
    return { ok: false, count, duplicateLines, reason: `Expected marker '${marker}' exactly once, observed ${count} time(s).` };
  }
  if (duplicateLines.length > 0) {
    return { ok: false, count, duplicateLines, reason: `Observed duplicated numbered line(s) across replay: ${duplicateLines.slice(0, 10).join(', ')}.` };
  }
  return { ok: true, count, duplicateLines, reason: `Marker '${marker}' delivered strictly once with zero duplicate replay.` };
}

/** Pure evidence evaluator: disk file changed from initial content and contains expectedSubstring. */
export function evaluateFileEditOnDisk({ filePath, expectedSubstring, contentBefore }) {
  if (!filePath || !fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
    return { ok: false, exists: false, matched: false, changed: false, reason: `File missing on disk: ${String(filePath)}` };
  }
  const contentAfter = fs.readFileSync(filePath, 'utf8');
  if (typeof contentBefore === 'string' && contentBefore.includes(expectedSubstring)) {
    return { ok: false, exists: true, matched: true, changed: false, reason: 'Expected edit string was already present before the turn.' };
  }
  const matched = contentAfter.includes(expectedSubstring);
  const changed = typeof contentBefore === 'string' ? contentAfter !== contentBefore : true;
  if (!matched || !changed) {
    return { ok: false, exists: true, matched, changed, reason: `File on disk did not record expected edit '${expectedSubstring}'.` };
  }
  return { ok: true, exists: true, matched: true, changed: true, reason: 'Verified sample.txt edit directly on disk.' };
}

/** Pure evidence evaluator: post-restart Stop settled strictly as interrupted/cancelled with zero late output or auto-resend. */
export function evaluatePostRestartStopEvidence({
  sawRunningAfterReattach,
  stopRequested,
  finalExecution,
  textLengthAtSettle,
  textLengthAfterWait,
  actionCount,
  inconclusive = false,
}) {
  if (inconclusive) {
    return { ok: false, inconclusive: true, reason: 'Codex turn finished before mid-stream detach or Stop could be exercised (2-turn hard cap kept).' };
  }
  if (sawRunningAfterReattach !== true) {
    return { ok: false, reason: 'Codex turn was not observed running after Boot 3 re-attach.' };
  }
  if (stopRequested !== true) {
    return { ok: false, reason: 'Stop was not requested.' };
  }
  if (!CANCEL_SETTLED_STATES.has(finalExecution)) {
    return { ok: false, reason: `Expected post-restart Stop to settle as 'interrupted' or 'cancelled', got '${String(finalExecution)}'.` };
  }
  if (textLengthAfterWait > textLengthAtSettle) {
    return { ok: false, reason: `Late output arrived after Stop settlement (${textLengthAtSettle} -> ${textLengthAfterWait} chars).` };
  }
  if (actionCount !== 1) {
    return { ok: false, reason: `Expected exactly 1 action (no auto-resend), observed ${String(actionCount)}.` };
  }
  return { ok: true, reason: `Post-restart Stop settled cleanly as '${finalExecution}' with zero late output and zero auto-resend.` };
}

/** Pure evidence evaluator: Full Quit exited cleanly with zero surviving processes and zero leftover host descriptors. */
export function evaluateBoot1ReadyStatus({ status, rtOnOwnExe, termOnOwnExe }) {
  const a2Track = (status?.tracks || []).find((t) => t.id === 'A2-runtime-host');
  const rt = status?.runtimeHost;
  const ok = rt?.routing === 'ready-out-of-process-host'
    && rt?.active === false
    && rt?.standbyReady === true
    && rt?.survivesServiceRestart === true
    && rt?.activeTurnCount === 0
    && a2Track?.state === 'ready'
    && Boolean(rtOnOwnExe)
    && Boolean(termOnOwnExe);
  return {
    ok,
    routing: rt?.routing ?? null,
    active: Boolean(rt?.active),
    activeTurnCount: rt?.activeTurnCount ?? null,
    trackState: a2Track?.state ?? null,
    rtOnOwnExe: Boolean(rtOnOwnExe),
    termOnOwnExe: Boolean(termOnOwnExe),
  };
}

export function evaluateCleanQuitEvidence({ quitExitCode, quitResult, orphanPids = [], leftoverKeyFiles = [] }) {
  if (quitExitCode !== 0 || quitResult !== 'exited') {
    return { ok: false, reason: `Full Quit did not exit cleanly (code=${String(quitExitCode)}, result=${String(quitResult)}).` };
  }
  if (orphanPids.length > 0) {
    return { ok: false, reason: `Surviving orphan process(es) left after Full Quit: ${orphanPids.join(', ')}.` };
  }
  if (leftoverKeyFiles.length > 0) {
    return { ok: false, reason: `Leftover host descriptor .key file(s) after Full Quit: ${leftoverKeyFiles.join(', ')}.` };
  }
  return { ok: true, reason: 'Clean Full Quit exited with zero orphan processes and zero remaining .key descriptors.' };
}

export function buildDryRunPlan(opts) {
  const canonicalWorkdir = assertStrictTmpPath(opts.workdir, { label: '--workdir' });
  const canonicalProject = assertStrictTmpPath(opts.projectDir, { label: '--project' });
  const manifest = readBuildManifest(REPO_ROOT);

  const existingUnmarkedPaths = [];
  if (opts.workdirExplicit) {
    const info = inspectExistingUnmarkedPath(canonicalWorkdir, { label: '--workdir' });
    if (info.exists) existingUnmarkedPaths.push(info.canonicalPath);
  }
  if (opts.projectExplicit) {
    const info = inspectExistingUnmarkedPath(canonicalProject, { label: '--project' });
    if (info.exists) existingUnmarkedPaths.push(info.canonicalPath);
  }

  return {
    check: CHECK_ID,
    mode: 'dry-run',
    liveExecutionWired: true,
    executionPath: 'Packaged Lattice Aspect v2.exe (same buildId) -> ManagedSessions -> ProviderV3Facade -> ManagedRuntimeHostAdapter -> host-process.js -> ClaudeV3Driver + CodexV3Driver',
    buildManifest: manifest.ok
      ? { ok: true, buildIdShort: manifest.buildId.slice(0, 12), stampShort: manifest.stamp.slice(0, 12) }
      : { ok: false, reason: manifest.reason },
    port: opts.port,
    forbiddenPorts: [...FORBIDDEN_PORTS],
    workdir: canonicalWorkdir,
    isolatedDataDir: path.join(canonicalWorkdir, 'data'),
    isolatedEnvVars: [...REQUIRED_ISOLATED_ENV_VARS],
    projectDir: canonicalProject,
    markerFile: MARKER_FILENAME,
    stateFile: path.join(canonicalWorkdir, STATE_FILENAME),
    ...(existingUnmarkedPaths.length > 0 ? { existingUnmarkedPathWillBeRefusedInLiveRun: true, existingUnmarkedPaths } : {}),
    seededProviderRoutes: buildProviderConfig({ provider: 'all', wiringOnly: false }),
    models: {
      claude: opts.claudeModel || `live-catalog-default (refuses if unavailable; stand-in fallback: ${DEFAULT_CLAUDE_MODEL_FALLBACK})`,
      codex: opts.codexModel || `live-catalog-default (refuses if unavailable; stand-in fallback: ${DEFAULT_CODEX_MODEL_FALLBACK})`,
    },
    codexChecklistLines: CODEX_CHECKLIST_LINES,
    sessionConfigs: {
      claude: { policy: 'workspace', access: 'restricted', approvals: 'ask', trustRuntime: true },
      codex: { policy: 'workspace', access: 'standard', network: 'on', approvals: 'scoped', trustRuntime: true },
    },
    commands: {
      dryRun: `node ${SCRIPT_REL} --dry-run`,
      checkWiring: `node ${SCRIPT_REL} --check-wiring`,
      abort: `node ${SCRIPT_REL} --abort`,
      abortForce: `node ${SCRIPT_REL} --abort <stateFileOrWorkdir> --force`,
      standInRehearsal: `node scripts/job.mjs run --class light --minutes 6 -- node ${SCRIPT_REL} --stand-in`,
      liveRun: `node scripts/job.mjs run --class light --minutes 8 -- node ${SCRIPT_REL} ${APPROVAL_FLAG}`,
    },
    limits: {
      maxTurns: opts.maxTurns,
      hardMaxTurns: HARD_MAX_TURNS,
      maxProcesses: opts.maxProcesses,
      hardMaxProcesses: HARD_MAX_PROCESSES,
      perTurnTimeoutMs: opts.perTurnTimeoutMs,
      detachTimeoutMs: opts.detachTimeoutMs,
      orphanGraceMs: opts.orphanGraceMs,
      quitSettleTimeoutMs: DEFAULT_QUIT_SETTLE_TIMEOUT_MS,
      hardTimeoutMs: opts.hardTimeoutMs,
      hardTimeoutExitCode: 124,
    },
    providerStoreFootprint: {
      claude: '1 transcript JSONL under $HOME\\.claude\\projects\\<encodedTempProjectDir>\\ (never a second CLAUDE_CONFIG_DIR; zero edits to settings.json).',
      codex: '1 durable thread in $HOME\\.codex\\ (remove via Codex Desktop UI only; never edit state_*.sqlite directly; never a second CODEX_HOME).',
      tempFolder: 'Auto-cleaned on PASS, FAIL, error, timeout, or signal unless --keep-temp is passed (or survivors remain for --abort).',
    },
    passConditions: [
      'C1-1: Same buildId verified across Boot 1, Boot 2, and Boot 3; host-process.js runs on packaged Lattice Aspect v2.exe; /api/native-hosts/status reports routing === "ready-out-of-process-host" (active === false, track === "ready") at Boot 1 before Turn 1 and transitions to routing === "live-out-of-process-host", active === true, and real activeTurnCount once hosted; all 17 v2 path env vars stay inside temp workdir.',
      'C1-2: Claude Turn 1 pending approval for sample.txt survives same-build quit-app.ps1 -PreserveHosts -TargetBuildId, re-opens on Boot 2 as pending with the exact same request id and a fresh binding (never expired, never auto-answered), and POST /verdict returns 409 CONFLICT while live.',
      'C1-3: Strict approval policy answers allow-once ONLY after all Boot 2 checks hold and ONLY for Edit/MultiEdit/Write targeting sample.txt inside projectDir; disk edit verified; C1_CLAUDE_PRE_<tag> delivered strictly once.',
      'C1-4: Codex Turn 2 (Standard Local, network on, scoped approvals, refuse-all policy; skipped if Claude proof fails) survives mid-stream same-build detach with C1_CODEX_PRE_<tag> and numbered lines delivered strictly once.',
      'C1-5: Post-restart Stop settles Codex Turn 2 as interrupted/cancelled with zero late output and zero auto-resend; activeTurnCount returns to 0.',
      'C1-6: Clean Full Quit (quit-app.ps1 without -PreserveHosts) settles with zero orphan processes across all boot/host trees and temp-data command lines and zero *.key host descriptors; temp folder auto-cleaned; secret scan passes.',
    ],
  };
}

export function runWiringCheck(opts) {
  const manifest = readBuildManifest(REPO_ROOT);
  const quitScriptPath = path.join(REPO_ROOT, 'scripts', 'quit-app.ps1');
  const quitText = fs.existsSync(quitScriptPath) ? fs.readFileSync(quitScriptPath, 'utf8') : '';
  const quitHasSameBuildGuards = quitText.includes('$PreserveHosts')
    && quitText.includes('$BuildChanging')
    && quitText.includes('$TargetBuildId');
  const seeded = buildProviderConfig({ provider: 'all', wiringOnly: false });
  const routesValid = seeded?.claudeManagedRoute?.credential === 'subscription-oauth'
    && seeded?.claudeManagedAuth === 'provider-approved'
    && seeded?.codexManagedRoute?.account === 'chatgpt'
    && seeded?.codexManagedRoute?.modelProvider === 'openai'
    && !('ANTHROPIC_API_KEY' in seeded)
    && !('OPENAI_API_KEY' in seeded);

  const fakeRoot = path.join(os.tmpdir(), 'lattice-c1-wiring-root');
  const isolatedEnvCheck = (() => {
    try {
      const envMap = buildTrialIsolatedEnv({ safeRoot: fakeRoot, port: opts.port, orphanGraceMs: opts.orphanGraceMs });
      const res = assertTrialEnvIsolated(envMap, fakeRoot);
      const noRuntimeHostOverrides = envMap.LATTICE_INSTALL_CHANNEL === 'v2'
        && Object.keys(envMap).every((k) => !k.startsWith('LATTICE_NATIVE_RUNTIME_HOST'));
      const strippedProbe = collectStrippedEnvVarNames({
        LATTICE_NATIVE_RUNTIME_HOST: 'off',
        LATTICE_NATIVE_RUNTIME_HOST_ROUTE: 'off',
        LATTICE_NATIVE_RUNTIME_HOST_PROBE: '1',
      });
      const stripsInheritedRuntimeHostEnv = strippedProbe.includes('LATTICE_NATIVE_RUNTIME_HOST')
        && strippedProbe.includes('LATTICE_NATIVE_RUNTIME_HOST_ROUTE')
        && strippedProbe.includes('LATTICE_NATIVE_RUNTIME_HOST_PROBE');
      return {
        ok: res.ok && noRuntimeHostOverrides && stripsInheritedRuntimeHostEnv,
        varCount: res.checkedCount,
        noRuntimeHostOverrides,
        stripsInheritedRuntimeHostEnv,
      };
    } catch (err) {
      return { ok: false, reason: err instanceof Error ? err.message : String(err) };
    }
  })();

  const fakeProj = path.join(os.tmpdir(), 'lattice-c1-wiring-proj');
  const fakeSample = path.join(fakeProj, 'sample.txt');
  const editPolicy = buildClaudeEditApprovalPolicy(fakeProj, fakeSample);
  const refuseAll = buildCodexRefuseAllPolicy(fakeProj);

  const allowSample = decideExpectedPendingRequest({
    id: 'r1',
    kind: 'approval',
    tool: 'Edit',
    input: { file_path: fakeSample },
    decisions: ['allow-once', 'deny'],
  }, editPolicy);
  const refuseBash = decideExpectedPendingRequest({
    id: 'r2',
    kind: 'approval',
    tool: 'Bash',
    input: { command: 'whoami' },
    decisions: ['allow-once', 'deny'],
  }, editPolicy);
  const refuseWrongFile = decideExpectedPendingRequest({
    id: 'r3',
    kind: 'approval',
    tool: 'Edit',
    input: { file_path: path.join(fakeProj, 'other.txt') },
    decisions: ['allow-once', 'deny'],
  }, editPolicy);
  const refuseTraversal = decideExpectedPendingRequest({
    id: 'r4',
    kind: 'approval',
    tool: 'Write',
    input: { file_path: path.join(fakeProj, '..', 'escape.txt') },
    decisions: ['allow-once', 'deny'],
  }, editPolicy);
  const refuseCodex = decideExpectedPendingRequest({
    id: 'r5',
    kind: 'approval',
    tool: 'Edit',
    input: { file_path: fakeSample },
    decisions: ['allow-once', 'deny'],
  }, refuseAll);

  const policyOk = allowSample.accepted === true && allowSample.decision === 'allow-once'
    && refuseBash.accepted === false && refuseBash.decision === 'deny'
    && refuseWrongFile.accepted === false && refuseWrongFile.decision === 'deny'
    && refuseTraversal.accepted === false && refuseTraversal.decision === 'deny'
    && refuseCodex.accepted === false && refuseCodex.decision === 'deny';

  const evalReopenPass = evaluateApprovalReopenEvidence({
    preDetachRequestId: 'r1',
    preDetachBinding: 'a'.repeat(64),
    postReattachRequestId: 'r1',
    postReattachBinding: 'b'.repeat(64),
    postReattachState: 'pending',
    stillPendingAfterWait: true,
    fileUnchangedBeforeAnswer: true,
    verdictRefusedConflict: true,
    answeredDecision: 'allow-once',
  }).ok;
  const evalReopenRejectExpired = !evaluateApprovalReopenEvidence({
    preDetachRequestId: 'r1',
    preDetachBinding: 'a'.repeat(64),
    postReattachRequestId: 'r1',
    postReattachBinding: 'b'.repeat(64),
    postReattachState: 'expired',
    stillPendingAfterWait: false,
    fileUnchangedBeforeAnswer: true,
    verdictRefusedConflict: true,
    answeredDecision: 'allow-once',
  }).ok;
  const evalReopenRejectMismatchId = !evaluateApprovalReopenEvidence({
    preDetachRequestId: 'r1',
    preDetachBinding: 'a'.repeat(64),
    postReattachRequestId: 'r2',
    postReattachBinding: 'b'.repeat(64),
    postReattachState: 'pending',
    stillPendingAfterWait: true,
    fileUnchangedBeforeAnswer: true,
    verdictRefusedConflict: true,
    answeredDecision: 'allow-once',
  }).ok;
  const evalGateRejectMismatch = !shouldAnswerReopenedApproval({
    preDetachReq: { id: 'r1', binding: 'a'.repeat(64) },
    reopenedReq: { id: 'r2', binding: 'b'.repeat(64), state: 'pending' },
    stillPendingAfterWait: true,
    fileUnchangedBeforeAnswer: true,
    verdictRefusedConflict: true,
    policyCheck: allowSample,
  }).allow;
  const evalSinglePass = evaluateSingleDeliveryEvidence({ text: 'M1\n1. a\n2. b\n', marker: 'M1', checkNumberedLines: true }).ok;
  const evalSingleRejectDup = !evaluateSingleDeliveryEvidence({ text: 'M1\n1. a\n1. a\n', marker: 'M1', checkNumberedLines: true }).ok;
  const evalStopPass = evaluatePostRestartStopEvidence({
    sawRunningAfterReattach: true,
    stopRequested: true,
    finalExecution: 'interrupted',
    textLengthAtSettle: 120,
    textLengthAfterWait: 120,
    actionCount: 1,
  }).ok;
  const evalStopRejectFinished = !evaluatePostRestartStopEvidence({
    sawRunningAfterReattach: true,
    stopRequested: true,
    finalExecution: 'finished',
    textLengthAtSettle: 120,
    textLengthAfterWait: 120,
    actionCount: 1,
  }).ok;
  const evalQuitPass = evaluateCleanQuitEvidence({ quitExitCode: 0, quitResult: 'exited', orphanPids: [], leftoverKeyFiles: [] }).ok;
  const evalQuitRejectOrphan = !evaluateCleanQuitEvidence({ quitExitCode: 0, quitResult: 'exited', orphanPids: [9999], leftoverKeyFiles: [] }).ok;
  const evalStatusNeverInconclusiveOnClaudeFail = computeOverallTrialStatus({
    ok: false,
    claudeProofPassed: false,
    codexInconclusive: true,
  }) === 'FAIL';
  const evalLiveModelRefusesAbsent = !selectAndValidateProviderModel({
    provider: 'claude',
    override: 'claude-sonnet-4-5',
    catalogModels: [{ id: 'claude-sonnet-4-6' }],
    standIn: false,
  }).ok;

  const evaluatorsOk = evalReopenPass && evalReopenRejectExpired && evalReopenRejectMismatchId
    && evalGateRejectMismatch && evalSinglePass && evalSingleRejectDup
    && evalStopPass && evalStopRejectFinished && evalQuitPass && evalQuitRejectOrphan
    && evalStatusNeverInconclusiveOnClaudeFail && evalLiveModelRefusesAbsent;

  const taskkillPathOk = path.isAbsolute(TASKKILL_EXE) && /\\system32\\taskkill\.exe$/i.test(TASKKILL_EXE);
  const manifestPresent = fs.existsSync(manifest.manifestPath);
  const manifestWiringOk = manifest.ok || !manifestPresent;
  const ok = manifestWiringOk && quitHasSameBuildGuards && isolatedEnvCheck.ok && routesValid && policyOk && evaluatorsOk && taskkillPathOk;
  return {
    check: CHECK_ID,
    mode: 'check-wiring',
    ok,
    zeroCliSpawns: true,
    zeroAppLaunches: true,
    checks: {
      buildManifest: manifest.ok
        ? { ok: true, present: true, buildIdShort: manifest.buildId.slice(0, 12) }
        : { ok: false, present: manifestPresent, reason: manifest.reason },
      quitAppSameBuildGuards: { ok: quitHasSameBuildGuards },
      isolatedEnvVars: isolatedEnvCheck,
      taskkillSystem32Path: { ok: taskkillPathOk },
      packagedAppPresent: { exists: fs.existsSync(opts.appExe) },
      seededProviderRoutes: { ok: routesValid },
      approvalPolicyVectors: { ok: policyOk },
      evidenceEvaluators: { ok: evaluatorsOk },
    },
  };
}

function psSingleQuote(str) {
  return `'${String(str ?? '').replace(/'/g, "''")}'`;
}

function killDirectChildAsync(pid) {
  if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid) return Promise.resolve();
  if (process.platform !== 'win32') {
    try { process.kill(pid, 'SIGKILL'); } catch { /* ignore */ }
    return Promise.resolve();
  }
  return new Promise((resolve) => {
    let settled = false;
    const done = () => { if (!settled) { settled = true; resolve(); } };
    const child = spawn(TASKKILL_EXE, ['/PID', String(pid), '/F'], {
      stdio: 'ignore',
      windowsHide: true,
    });
    const timer = setTimeout(() => {
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      done();
    }, 5_000);
    child.once('error', () => { clearTimeout(timer); done(); });
    child.once('close', () => { clearTimeout(timer); done(); });
  });
}

/**
 * Non-blocking PowerShell runner using `-EncodedCommand` (UTF-16LE base64) so paths with spaces/quotes
 * never break and the event loop is never blocked past `--hard-timeout-ms` or an abort signal.
 */
export function runPsAsync(command, { timeoutMs = 20_000, signal, activeChildren } = {}) {
  if (signal?.aborted) {
    const err = new Error('PowerShell command aborted before launch.');
    err.code = 'ABORTED';
    return Promise.reject(err);
  }
  return new Promise((resolve, reject) => {
    const encoded = Buffer.from(command, 'utf16le').toString('base64');
    const child = spawn(
      PS_EXE,
      ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-EncodedCommand', encoded],
      { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true },
    );
    if (activeChildren) activeChildren.add(child);
    let stdout = '';
    let stderr = '';
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (activeChildren) activeChildren.delete(child);
    };
    const finishResolve = (val) => {
      if (settled) return;
      settled = true;
      cleanup();
      resolve(val);
    };
    const finishReject = (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    };
    const abortChild = (reason, code) => {
      const pid = child.pid;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      if (pid) void killDirectChildAsync(pid);
      const err = new Error(reason);
      err.code = code;
      finishReject(err);
    };
    const onAbort = () => abortChild('PowerShell helper aborted by stop controller.', 'ABORTED');
    const timer = setTimeout(() => abortChild(`PowerShell helper timed out after ${timeoutMs} ms.`, 'PS_TIMEOUT'), Math.max(250, timeoutMs));
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
    child.stderr?.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
    child.once('error', (err) => finishReject(err));
    child.once('close', (code) => {
      if (code === 0) {
        finishResolve(stdout.trim());
      } else {
        const err = new Error(`PowerShell exited with code ${String(code)}: ${stderr.trim() || stdout.trim()}`);
        err.code = 'PS_EXIT';
        err.exitCode = code;
        finishReject(err);
      }
    });
  });
}

function normalizePsProcessRecord(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const pid = Number(raw.ProcessId ?? raw.pid);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  return {
    pid,
    parentPid: Number(raw.ParentProcessId ?? raw.parentPid) || 0,
    name: typeof (raw.Name ?? raw.name) === 'string' ? String(raw.Name ?? raw.name) : '',
    executablePath: typeof (raw.ExecutablePath ?? raw.executablePath) === 'string' ? String(raw.ExecutablePath ?? raw.executablePath) : '',
    commandLine: typeof (raw.CommandLine ?? raw.commandLine) === 'string' ? String(raw.CommandLine ?? raw.commandLine) : '',
    creationTime: typeof (raw.CreationTime ?? raw.creationTime) === 'string' ? String(raw.CreationTime ?? raw.creationTime).trim() : '',
    ...(typeof raw.MatchedBy === 'string' ? { matchedBy: raw.MatchedBy } : {}),
  };
}

async function findMainProcessByPortAsync(port, psOpts) {
  const ps = [
    `$p = Get-CimInstance Win32_Process | Where-Object { $_.Name -eq 'Lattice Aspect v2.exe' -and ([string]$_.CommandLine -match '--port\\s+${port}\\b') -and ([string]$_.CommandLine -notmatch '--type=') } | Select-Object -First 1`,
    'if ($p) {',
    '  $ct = if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToFileTimeUtc().ToString() } else { \'\' }',
    '  [PSCustomObject]@{ ProcessId=[int]$p.ProcessId; ParentProcessId=[int]$p.ParentProcessId; Name=[string]$p.Name; ExecutablePath=[string]$p.ExecutablePath; CommandLine=[string]$p.CommandLine; CreationTime=$ct } | ConvertTo-Json -Depth 2 -Compress',
    '}',
  ].join('\n');
  const raw = await runPsAsync(ps, { timeoutMs: 15_000, ...psOpts });
  if (!raw) return null;
  try {
    return normalizePsProcessRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

async function inspectPidProcessAsync(pid, psOpts) {
  if (!Number.isInteger(pid) || pid <= 0) return null;
  const ps = [
    `$p = Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | Select-Object -First 1`,
    'if ($p) {',
    '  $ct = if ($p.CreationDate) { $p.CreationDate.ToUniversalTime().ToFileTimeUtc().ToString() } else { \'\' }',
    '  [PSCustomObject]@{ ProcessId=[int]$p.ProcessId; ParentProcessId=[int]$p.ParentProcessId; Name=[string]$p.Name; ExecutablePath=[string]$p.ExecutablePath; CommandLine=[string]$p.CommandLine; CreationTime=$ct } | ConvertTo-Json -Depth 2 -Compress',
    '}',
  ].join('\n');
  const raw = await runPsAsync(ps, { timeoutMs: 12_000, ...psOpts });
  if (!raw) return null;
  try {
    return normalizePsProcessRecord(JSON.parse(raw));
  } catch {
    return null;
  }
}

/**
 * Single Win32_Process snapshot returning `{ selfPsPid, processes }` so pure JS `selectTrialProcesses`
 * enforces parent-before-child `CreationDate`, strict `appExe`/descendant command-line matching, and
 * self parent-chain exclusion consistently across discovery, orphan checks, emergency stop, and `--abort`.
 */
async function listAllWin32ProcessesAsync(psOpts) {
  const ps = [
    '$list = @(Get-CimInstance Win32_Process | ForEach-Object {',
    '  $ct = if ($_.CreationDate) { $_.CreationDate.ToUniversalTime().ToFileTimeUtc().ToString() } else { \'\' }',
    '  [PSCustomObject]@{ ProcessId=[int]$_.ProcessId; ParentProcessId=[int]$_.ParentProcessId; Name=[string]$_.Name; ExecutablePath=[string]$_.ExecutablePath; CommandLine=[string]$_.CommandLine; CreationTime=$ct }',
    '})',
    '[PSCustomObject]@{ selfPsPid=[int]$PID; processes=$list } | ConvertTo-Json -Depth 3 -Compress',
  ].join('\n');
  const raw = await runPsAsync(ps, { timeoutMs: 20_000, ...psOpts });
  if (!raw) return { selfPsPid: 0, processes: [] };
  const parsed = JSON.parse(raw);
  const selfPsPid = Number(parsed?.selfPsPid) || 0;
  const rawList = Array.isArray(parsed?.processes) ? parsed.processes : (parsed?.processes ? [parsed.processes] : []);
  return { selfPsPid, processes: rawList.map(normalizePsProcessRecord).filter(Boolean) };
}

/**
 * Unified process snapshot using `selectTrialProcesses`:
 *   1. Verified `{ pid, creationTime }` roots + children created at or after parent (`childCt >= parentCt`), AND
 *   2. `dataDir`/`safeRoot` command-line matches ONLY for `appExe` or verified-root descendants,
 *   never including `process.pid`, its parent chain, PowerShell's `$PID`, or helper children.
 */
async function collectTrialProcessesAsync({ roots = [], appExe = '', dataDir = '', safeRoot = '', excludePids = [], ...psOpts }) {
  const { selfPsPid, processes } = await listAllWin32ProcessesAsync(psOpts);
  return selectTrialProcesses({
    allProcesses: processes,
    roots,
    appExe,
    dataDir,
    safeRoot,
    selfPid: process.pid,
    excludePids: selfPsPid ? [...excludePids, selfPsPid] : excludePids,
  });
}

/**
 * Inspects a live Win32_Process snapshot for tracked PIDs AND strictly eligible `appExe`/descendant cmdline matches.
 */
async function inspectPidsAndCmdlinesAsync({ pids = [], roots = [], appExe = '', dataDir = '', safeRoot = '', excludePids = [], ...psOpts }) {
  const pidList = [...new Set(pids.filter((n) => Number.isInteger(n) && n > 0))];
  if (pidList.length === 0 && !dataDir && !safeRoot) {
    return { allProcesses: [], byPid: new Map(), selfAncestors: new Set([process.pid]), cmdlineMatches: [] };
  }
  const { selfPsPid, processes } = await listAllWin32ProcessesAsync({ timeoutMs: 12_000, ...psOpts });
  const byPid = new Map(processes.map((p) => [p.pid, p]));
  const selfAncestors = computeSelfAncestorPids(processes, process.pid);
  const selected = (dataDir || safeRoot)
    ? selectTrialProcesses({
        allProcesses: processes,
        roots,
        appExe,
        dataDir,
        safeRoot,
        selfPid: process.pid,
        excludePids: selfPsPid ? [...excludePids, selfPsPid] : excludePids,
      })
    : [];
  const cmdlineMatches = selected.filter((r) => r.matchedBy === 'cmdline' || r.matchedBy === 'tree+cmdline');
  return { allProcesses: processes, byPid, selfAncestors, cmdlineMatches };
}

/**
 * Verifies exact `{ pid, creationTime }` against live Win32_Process and kills each verified process
 * individually WITHOUT `/T` (leaves-first), expanding only `childCt >= parentCt` descendants and
 * strictly eligible `appExe` command-line matches, never touching `selfPid` or its parent chain.
 */
async function verifyAndKillEntriesAsync(entries, { appExe = '', dataDir = '', safeRoot = '', excludePids = [], timeoutMs = 8_000 } = {}) {
  const result = {
    killed: [],
    alreadyGone: [],
    pidReusedSkipped: [],
    remaining: [],
  };
  const validEntries = entries.filter((e) => Number.isInteger(e?.pid) && e.pid > 0 && e.pid !== process.pid && typeof e?.creationTime === 'string' && e.creationTime.trim());
  const deadline = Date.now() + timeoutMs;

  let snapshot;
  try {
    snapshot = await inspectPidsAndCmdlinesAsync({
      pids: validEntries.map((e) => e.pid),
      roots: validEntries,
      appExe,
      dataDir,
      safeRoot,
      excludePids,
      timeoutMs: Math.min(4_000, Math.max(1_000, deadline - Date.now())),
    });
  } catch {
    // Could not inspect live processes; conservatively report all entries as remaining so --abort can retry.
    result.remaining = validEntries.map((e) => ({ pid: e.pid, creationTime: e.creationTime, role: e.role ?? 'tracked' }));
    return result;
  }

  // Classify explicitly supplied entries that are already gone, reused, or part of our own parent chain.
  const entryRoleByPid = new Map(validEntries.map((e) => [e.pid, e.role ?? 'tracked']));
  const verifiedRoots = [];
  for (const entry of validEntries) {
    if (snapshot.selfAncestors.has(entry.pid)) {
      result.alreadyGone.push(entry.pid);
      continue;
    }
    const live = snapshot.byPid.get(entry.pid) ?? null;
    const check = shouldKillVerifiedProcess({
      expectedPid: entry.pid,
      expectedCreationTime: entry.creationTime,
      liveProcess: live,
      selfPid: process.pid,
    });
    if (!check.kill) {
      if (check.reason === 'pid-reused') {
        result.pidReusedSkipped.push({ pid: entry.pid, expectedCreationTime: entry.creationTime, liveCreationTime: check.liveCreationTime });
      } else {
        result.alreadyGone.push(entry.pid);
      }
      continue;
    }
    verifiedRoots.push(entry);
  }

  // Expand verified roots into verified children (childCt >= parentCt) + strictly eligible appExe cmdline matches,
  // excluding self + self parent chain. Sort leaves-first (deepest descendants killed before parents) so no /T is needed!
  const targets = selectTrialProcesses({
    allProcesses: snapshot.allProcesses,
    roots: verifiedRoots,
    appExe,
    dataDir,
    safeRoot,
    selfPid: process.pid,
    excludePids,
  }).sort((a, b) => (b.depth ?? 0) - (a.depth ?? 0));

  const killedCandidates = [];
  for (const target of targets) {
    if (snapshot.selfAncestors.has(target.pid)) continue;
    const live = snapshot.byPid.get(target.pid) ?? null;
    const check = shouldKillVerifiedProcess({
      expectedPid: target.pid,
      expectedCreationTime: target.creationTime,
      liveProcess: live,
      selfPid: process.pid,
    });
    if (!check.kill) continue;
    const remBudget = Math.max(800, deadline - Date.now());
    await new Promise((resolve) => {
      let settled = false;
      const done = () => { if (!settled) { settled = true; resolve(); } };
      const child = spawn(TASKKILL_EXE, ['/PID', String(target.pid), '/F'], {
        stdio: 'ignore',
        windowsHide: true,
      });
      const timer = setTimeout(() => {
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        done();
      }, Math.min(4_000, remBudget));
      child.once('error', () => { clearTimeout(timer); done(); });
      child.once('close', () => { clearTimeout(timer); done(); });
    });
    killedCandidates.push({
      pid: target.pid,
      creationTime: target.creationTime,
      role: entryRoleByPid.get(target.pid) ?? target.matchedBy ?? 'tracked',
      name: target.name ?? '',
    });
  }

  if (killedCandidates.length > 0 && Date.now() < deadline) {
    await sleep(300).catch(() => undefined);
    try {
      const verify = await inspectPidsAndCmdlinesAsync({
        pids: killedCandidates.map((e) => e.pid),
        timeoutMs: Math.min(3_000, Math.max(1_000, deadline - Date.now())),
      });
      for (const entry of killedCandidates) {
        const live = verify.byPid.get(entry.pid) ?? null;
        const stillSame = shouldKillVerifiedProcess({
          expectedPid: entry.pid,
          expectedCreationTime: entry.creationTime,
          liveProcess: live,
          selfPid: process.pid,
        }).kill;
        if (stillSame) {
          result.remaining.push({ pid: entry.pid, creationTime: entry.creationTime, role: entry.role ?? 'tracked', name: entry.name ?? '' });
        } else {
          result.killed.push(entry.pid);
        }
      }
    } catch {
      result.remaining.push(...killedCandidates.map((e) => ({ pid: e.pid, creationTime: e.creationTime, role: e.role ?? 'tracked', name: e.name ?? '' })));
    }
  } else {
    result.killed.push(...killedCandidates.map((e) => e.pid));
  }

  return result;
}

function sameWindowsPath(a, b) {
  if (!a || !b) return false;
  const na = path.resolve(a).toLowerCase();
  const nb = path.resolve(b).toLowerCase();
  return na === nb;
}

async function isPortListening(port, signal) {
  try {
    const r = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: combineSignals(1200, signal) });
    return r.status > 0;
  } catch {
    return false;
  }
}

async function waitForHealth(port, timeoutMs = 30_000, signal) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('Aborted while waiting for /api/health.');
    try {
      const r = await fetch(`http://127.0.0.1:${port}/api/health`, { signal: combineSignals(2000, signal) });
      if (r.ok) {
        const j = await r.json();
        if (j?.ok) return j;
      }
    } catch { /* retry */ }
    await sleep(300, signal);
  }
  throw new Error(`Timed out waiting for http://127.0.0.1:${port}/api/health`);
}

async function waitForTempPageKey(dataDir, timeoutMs = 15_000, signal) {
  // Rule 3: ONLY ever read page.key inside a canonical os.tmpdir() folder verified by our run marker.
  assertStrictTmpPath(dataDir, { label: 'tempDataDir' });
  const markerPath = path.join(dataDir, MARKER_FILENAME);
  if (!fs.existsSync(markerPath)) {
    throw new Error('Refusing to read page.key from an unmarked dataDir.');
  }
  const keyFile = path.join(dataDir, 'page.key');
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (signal?.aborted) throw new Error('Aborted while waiting for temp page.key.');
    if (fs.existsSync(keyFile)) {
      const val = fs.readFileSync(keyFile, 'utf8').trim();
      if (/^[A-Za-z0-9_-]{43}$/.test(val)) return val;
    }
    await sleep(200, signal);
  }
  throw new Error('Timed out waiting for temp dataDir page.key.');
}

async function createTempApiClient({ port, dataDir, registerSecret, signal }) {
  const pageKey = await waitForTempPageKey(dataDir, 15_000, signal);
  registerSecret(pageKey);
  const nonce = randomBytes(32).toString('base64url');
  const proofRes = await fetch(`http://127.0.0.1:${port}/api/page/proof?nonce=${encodeURIComponent(nonce)}`, {
    signal: combineSignals(5000, signal),
  });
  if (!proofRes.ok) throw new Error(`GET /api/page/proof returned ${proofRes.status}`);
  const proofJson = await proofRes.json();
  const expectedProof = createHmac('sha256', pageKey)
    .update(`agentic-os page proof 1\n127.0.0.1:${port}\n${nonce}`)
    .digest('base64url');
  if (proofJson?.proof !== expectedProof) {
    throw new Error('Temp listener failed HMAC page-key proof; refusing to send temp cookie.');
  }
  const cookie = `aos-page-${port}=${pageKey}`;
  const origin = `http://127.0.0.1:${port}`;

  const approvalRes = await fetch(`${origin}/api/page/approval`, {
    headers: { Cookie: cookie, Accept: 'application/json' },
    signal: combineSignals(5000, signal),
  });
  if (!approvalRes.ok) throw new Error(`GET /api/page/approval returned ${approvalRes.status}`);
  const approvalJson = await approvalRes.json();
  const approvalToken = typeof approvalJson?.token === 'string' ? approvalJson.token : '';
  if (!approvalToken) throw new Error('GET /api/page/approval did not return a token.');
  registerSecret(approvalToken);

  const req = async (method, route, body = undefined, { allowErrorStatus = false } = {}) => {
    const res = await fetch(`${origin}${route}`, {
      method,
      headers: {
        Cookie: cookie,
        Accept: 'application/json',
        ...(method !== 'GET' ? { Origin: origin, 'x-agentic-os-approval': approvalToken } : {}),
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: combineSignals(15_000, signal),
    });
    let json = null;
    try { json = await res.json(); } catch { json = null; }
    if (!res.ok && !allowErrorStatus) {
      throw new Error(`${method} ${route} failed (${res.status}): ${JSON.stringify(json)?.slice(0, 300)}`);
    }
    return { status: res.status, ok: res.ok, json };
  };

  return {
    get: (route, opts) => req('GET', route, undefined, opts),
    post: (route, body, opts) => req('POST', route, body, opts),
  };
}

function readHostDescriptorPid(dataDir, filename, registerSecret) {
  assertStrictTmpPath(dataDir, { label: 'tempDataDir' });
  const descPath = path.join(dataDir, 'native-hosts', filename);
  if (!fs.existsSync(descPath)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(descPath, 'utf8'));
    if (typeof parsed?.authToken === 'string' && parsed.authToken && registerSecret) registerSecret(parsed.authToken);
    return {
      hostPid: Number(parsed?.hostPid) || 0,
      hostExecutable: typeof parsed?.hostExecutable === 'string' ? parsed.hostExecutable : '',
      buildId: typeof parsed?.buildId === 'string' ? parsed.buildId : '',
      protocolVersion: Number(parsed?.protocolVersion) || 0,
    };
  } catch {
    return null;
  }
}

function extractAssistantText(snapshot) {
  const events = Array.isArray(snapshot?.events) ? snapshot.events : [];
  return events
    .filter((e) => e && e.kind === 'text' && typeof e.text === 'string')
    .map((e) => e.text)
    .join('');
}

function runQuitAppAsync({
  pid,
  appExe,
  port,
  dataDir,
  preserveHosts = false,
  targetBuildId = '',
  waitSeconds = 45,
  timeoutMs,
  signal,
  activeChildren,
}) {
  if (signal?.aborted) {
    const err = new Error('quit-app aborted before launch.');
    err.code = 'ABORTED';
    return Promise.reject(err);
  }
  const quitScript = path.join(REPO_ROOT, 'scripts', 'quit-app.ps1');
  const args = [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', quitScript,
    '-ProcessId', String(pid),
    '-Executable', appExe,
    '-Title', 'Lattice Aspect',
    '-Port', String(port),
    '-DataDir', dataDir,
    '-WaitSeconds', String(waitSeconds),
  ];
  if (preserveHosts) {
    args.push('-PreserveHosts', '-TargetBuildId', targetBuildId);
  }
  const effectiveTimeoutMs = Math.max(1_000, timeoutMs ?? (waitSeconds + 25) * 1000);
  return new Promise((resolve, reject) => {
    const child = spawn(PS_EXE, args, { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    if (activeChildren) activeChildren.add(child);
    let stdout = '';
    let stderr = '';
    let settled = false;

    const cleanup = () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      if (activeChildren) activeChildren.delete(child);
    };
    const abortChild = (reason, code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const childPid = child.pid;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      if (childPid) void killDirectChildAsync(childPid);
      const err = new Error(reason);
      err.code = code;
      reject(err);
    };
    const onAbort = () => abortChild('quit-app.ps1 aborted by stop controller.', 'ABORTED');
    const timer = setTimeout(() => abortChild(`quit-app.ps1 timed out after ${effectiveTimeoutMs} ms.`, 'QUIT_TIMEOUT'), effectiveTimeoutMs);
    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    child.stdout?.on('data', (c) => { stdout += c.toString('utf8'); });
    child.stderr?.on('data', (c) => { stderr += c.toString('utf8'); });
    child.once('error', (err) => {
      if (settled) return;
      settled = true;
      cleanup();
      reject(err);
    });
    child.once('close', (code) => {
      if (settled) return;
      settled = true;
      cleanup();
      const trimmedOut = stdout.trim();
      let parsed = null;
      for (const line of trimmedOut.split(/\r?\n/).reverse()) {
        const t = line.trim();
        if (!t.startsWith('{')) continue;
        try { parsed = JSON.parse(t); break; } catch { /* next */ }
      }
      resolve({ code: code ?? 1, stdout: trimmedOut, stderr: stderr.trim(), result: parsed });
    });
  });
}

export function collectStrippedEnvVarNames(env = process.env) {
  return Array.from(new Set([
    'LATTICE_NATIVE_RUNTIME_HOST',
    'LATTICE_NATIVE_RUNTIME_HOST_ROUTE',
    ...Object.keys(env).filter((k) => /^(CLAUDE|ANTHROPIC|LATTICE_NATIVE_RUNTIME_HOST)/i.test(k)),
  ])).sort();
}

export function writeLauncherCmd({
  launcherPath,
  safeRoot,
  appExe,
  port,
  dataDir,
  profileDir,
  localDir,
  backupsDir,
  orphanGraceMs,
  env = process.env,
}) {
  const isolatedEnv = buildTrialIsolatedEnv({
    safeRoot,
    dataDir,
    localDir,
    backupsDir,
    port,
    orphanGraceMs,
  });
  assertTrialEnvIsolated(isolatedEnv, safeRoot);

  // Ensure isolated user/issues/mcp subdirectories exist inside safeRoot.
  for (const dir of [
    path.dirname(isolatedEnv.AOS_UPDATE_MARKER),
    isolatedEnv.AOS_ISSUES_INBOX,
    isolatedEnv.AOS_GATEWAY_DIR,
    isolatedEnv.AOS_MCP_EVENTS_DIR,
    isolatedEnv.AGENTIC_OS_WORKTREES,
    isolatedEnv.AGENTIC_OS_ATTACHMENTS,
    isolatedEnv.AGENTIC_OS_INDEXES,
  ]) {
    fs.mkdirSync(dir, { recursive: true });
  }

  const strippedEnvVarNames = collectStrippedEnvVarNames(env);
  const envLines = Object.entries(isolatedEnv).map(([k, v]) => {
    if (/[\r\n"]/.test(v)) throw new Error(`Unsafe character in isolated env ${k}.`);
    return `set "${k}=${v}"`;
  });
  const lines = [
    '@echo off',
    ...strippedEnvVarNames.map((name) => `set ${name}=`),
    ...envLines,
    `start "" "${appExe}" --channel v2 --repo "${REPO_ROOT}" --data "${dataDir}" --port ${port} --profile "${profileDir}"`,
    'exit /b 0',
  ];
  fs.writeFileSync(launcherPath, lines.join('\r\n') + '\r\n', 'ascii');
  return { strippedEnvVarNames, isolatedEnv };
}

function writeAtomicJsonSync(filePath, payload) {
  const tmpPath = `${filePath}.${process.pid}.tmp`;
  fs.writeFileSync(tmpPath, JSON.stringify(payload, null, 2), 'utf8');
  fs.renameSync(tmpPath, filePath);
}

/**
 * Emits a secret-scanned JSON receipt to `fd` (1 = stdout, 2 = stderr) synchronously so Windows pipes
 * never truncate output before `process.exit()`. If secret scanning ever detects a leak, writes a
 * minimal redacted summary instead of dumping raw fields.
 */
export function emitScannedReceipt(receipt, { forbiddenLiterals = [], stream = 'stdout' } = {}) {
  const fd = stream === 'stderr' ? 2 : 1;
  let serialized;
  try {
    assertNoSecretsInReport(receipt, { forbiddenLiterals });
    serialized = `${JSON.stringify(receipt, null, 2)}\n`;
  } catch (scanErr) {
    const safeSummary = {
      check: CHECK_ID,
      ok: false,
      status: 'FAIL',
      errorCode: 'SECRET_SCAN_FAILED',
      secretScan: { passed: false, redacted: true, reason: scanErr instanceof Error ? scanErr.message : String(scanErr) },
    };
    serialized = `${JSON.stringify(safeSummary, null, 2)}\n`;
  }
  try {
    fs.writeSync(fd, serialized, undefined, 'utf8');
  } catch {
    if (stream === 'stderr') process.stderr.write(serialized);
    else process.stdout.write(serialized);
  }
}

/**
 * Item 3 `--abort [stateFileOrWorkdir]`: discovers or loads marker-verified temp state file(s),
 * verifies each `{ pid, creationTime }` before calling `System32\taskkill.exe`, confirms exit,
 * and cleans the state file (and marker-verified temp workdir unless `--keep-temp`).
 */
export async function executeAbort(opts) {
  const tmpDir = os.tmpdir();
  const stateFiles = [];

  if (opts.abortTarget) {
    const canonicalTarget = assertStrictTmpPath(opts.abortTarget, { label: '--abort', tmpDir });
    if (!fs.existsSync(canonicalTarget)) {
      return {
        check: CHECK_ID,
        mode: 'abort',
        ok: true,
        runsFound: 0,
        targetNotFound: true,
        target: canonicalTarget,
        killed: [],
        alreadyGone: [],
        pidReusedSkipped: [],
        remaining: [],
        cleanedDirs: [],
        secretScan: { passed: true },
      };
    }
    const stat = fs.statSync(canonicalTarget);
    const candidateState = stat.isDirectory() ? path.join(canonicalTarget, STATE_FILENAME) : canonicalTarget;
    if (path.basename(candidateState) !== STATE_FILENAME) {
      throw new Error(`Refusing --abort target '${canonicalTarget}': expected a run directory or ${STATE_FILENAME}.`);
    }
    if (!fs.existsSync(candidateState)) {
      return {
        check: CHECK_ID,
        mode: 'abort',
        ok: true,
        runsFound: 0,
        targetNotFound: true,
        target: candidateState,
        killed: [],
        alreadyGone: [],
        pidReusedSkipped: [],
        remaining: [],
        cleanedDirs: [],
        secretScan: { passed: true },
      };
    }
    stateFiles.push(candidateState);
  } else {
    const entries = fs.existsSync(tmpDir) ? fs.readdirSync(tmpDir, { withFileTypes: true }) : [];
    for (const ent of entries) {
      if (!ent.isDirectory() || !ent.name.startsWith(`lattice-${CHECK_SLUG}-`)) continue;
      const dirPath = path.join(tmpDir, ent.name);
      const stFile = path.join(dirPath, STATE_FILENAME);
      if (fs.existsSync(stFile) && fs.existsSync(path.join(dirPath, MARKER_FILENAME))) {
        stateFiles.push(stFile);
      }
    }
  }

  const allKilled = [];
  const allAlreadyGone = [];
  const allPidReused = [];
  const allRemaining = [];
  const cleanedDirs = [];
  const abortedRuns = [];
  const skippedLiveRuns = [];

  for (const statePath of stateFiles) {
    const workdir = path.dirname(statePath);
    const canonicalWorkdir = assertStrictTmpPath(workdir, { label: 'abortWorkdir', tmpDir });
    const marker = readRunMarker(canonicalWorkdir);
    if (!marker || marker.script !== SCRIPT_REL) {
      throw new Error(`Refusing to abort '${statePath}': directory lacks a matching ${MARKER_FILENAME} for ${SCRIPT_REL}.`);
    }
    const state = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    if (state?.check !== CHECK_ID || state?.script !== SCRIPT_REL || state?.runId !== marker.runId) {
      throw new Error(`Refusing to abort '${statePath}': state file check/script/runId does not match ${MARKER_FILENAME}.`);
    }

    // Item 3: Skip a run whose recorded runner { pid, creationTime } is still alive unless named explicitly with --force.
    const liveRunner = Number.isInteger(state.runner?.pid) && state.runner.pid > 0
      ? await inspectPidProcessAsync(state.runner.pid, { timeoutMs: 4_000 }).catch(() => null)
      : null;
    const runnerGuard = evaluateAbortRunnerGuard({
      stateRunner: state.runner,
      liveRunnerProcess: liveRunner,
      hasExplicitTarget: Boolean(opts.abortTarget),
      force: Boolean(opts.force),
    });
    if (runnerGuard.action === 'skip-live-runner') {
      skippedLiveRuns.push({
        runId: state.runId,
        workdir: canonicalWorkdir,
        runnerPid: state.runner?.pid ?? null,
        reason: runnerGuard.reason,
      });
      continue;
    }

    const dataDir = typeof state.dataDir === 'string' && state.dataDir ? assertStrictTmpPath(state.dataDir, { label: 'abortDataDir', tmpDir }) : '';
    const targetAppExe = typeof state.appExe === 'string' && state.appExe.trim() ? path.resolve(state.appExe) : opts.appExe;
    const entries = Array.isArray(state.processes) ? [...state.processes] : [];

    // When explicitly forced against a live runner, also include the verified runner entry (verifyAndKillEntriesAsync
    // still guarantees selfPid and its own parent chain can never be killed).
    if (runnerGuard.runnerAlive && opts.abortTarget && opts.force && state.runner?.pid && state.runner?.creationTime) {
      if (state.runner.pid !== process.pid && !entries.some((e) => e.pid === state.runner.pid)) {
        entries.push({ pid: state.runner.pid, creationTime: state.runner.creationTime, role: 'live-runner', name: liveRunner?.name ?? '' });
      }
    }

    // Also include any live host descriptor PIDs inside the verified temp dataDir ONLY when matching targetAppExe + dataDir.
    if (dataDir && fs.existsSync(path.join(dataDir, 'native-hosts'))) {
      for (const keyName of ['runtime-host.key', 'terminal-host.key']) {
        const desc = readHostDescriptorPid(dataDir, keyName, null);
        if (desc?.hostPid > 0 && !entries.some((e) => e.pid === desc.hostPid)) {
          const proc = await inspectPidProcessAsync(desc.hostPid, { timeoutMs: 4_000 }).catch(() => null);
          if (proc?.creationTime && sameWindowsPath(proc.executablePath, targetAppExe) && proc.commandLine.toLowerCase().includes(dataDir.toLowerCase())) {
            entries.push({ pid: proc.pid, creationTime: proc.creationTime, role: keyName, name: proc.name });
          }
        }
      }
    }

    const sweep = await verifyAndKillEntriesAsync(entries, {
      appExe: targetAppExe,
      dataDir,
      safeRoot: canonicalWorkdir,
      timeoutMs: 10_000,
    });

    // Wait briefly (up to 5s) if any process is still shutting down.
    let remaining = sweep.remaining;
    if (remaining.length > 0) {
      const waitDeadline = Date.now() + 5_000;
      while (remaining.length > 0 && Date.now() < waitDeadline) {
        await sleep(500).catch(() => undefined);
        const snap = await inspectPidsAndCmdlinesAsync({
          pids: remaining.map((r) => r.pid),
          timeoutMs: 3_000,
        }).catch(() => ({ byPid: new Map(), cmdlineMatches: [] }));
        const stillUp = [];
        for (const r of remaining) {
          const live = snap.byPid.get(r.pid) ?? null;
          if (shouldKillVerifiedProcess({ expectedPid: r.pid, expectedCreationTime: r.creationTime, liveProcess: live }).kill) {
            stillUp.push(r);
          } else {
            sweep.killed.push(r.pid);
          }
        }
        remaining = stillUp;
      }
    }

    allKilled.push(...sweep.killed);
    allAlreadyGone.push(...sweep.alreadyGone);
    allPidReused.push(...sweep.pidReusedSkipped);
    allRemaining.push(...remaining);

    let dirCleaned = false;
    if (remaining.length === 0) {
      try { fs.rmSync(statePath, { force: true }); } catch { /* ignore */ }
      if (!opts.keepTemp) {
        try {
          fs.rmSync(canonicalWorkdir, { recursive: true, force: true });
          dirCleaned = !fs.existsSync(canonicalWorkdir);
          if (dirCleaned) cleanedDirs.push(canonicalWorkdir);
        } catch { /* ignore */ }
      }
    } else {
      try {
        writeAtomicJsonSync(statePath, {
          ...state,
          updatedAt: new Date().toISOString(),
          processes: remaining,
        });
      } catch { /* ignore */ }
    }

    abortedRuns.push({
      runId: state.runId,
      workdir: canonicalWorkdir,
      killedCount: sweep.killed.length,
      alreadyGoneCount: sweep.alreadyGone.length,
      pidReusedSkippedCount: sweep.pidReusedSkipped.length,
      remainingCount: remaining.length,
      dirCleaned,
    });
  }

  const explicitLiveSkipped = Boolean(opts.abortTarget) && skippedLiveRuns.length > 0;
  return {
    check: CHECK_ID,
    mode: 'abort',
    ok: allRemaining.length === 0 && !explicitLiveSkipped,
    runsFound: stateFiles.length,
    abortedRuns,
    skippedLiveRuns,
    killed: allKilled,
    alreadyGone: allAlreadyGone,
    pidReusedSkipped: allPidReused,
    remaining: allRemaining,
    cleanedDirs,
    secretScan: { passed: true },
  };
}

export async function executeC1RestartTrial(opts) {
  const runId = generateFreshRunId(CHECK_SLUG);
  const shortTag = runId.slice(-8).replace(/[^a-zA-Z0-9]/g, '').toLowerCase() || randomBytes(4).toString('hex');
  const dirManager = createRunDirectoryManager({ runId, script: SCRIPT_REL });
  const turnBudget = createTurnBudget(opts.maxTurns);

  // Rule 5: Map<pid, { pid, creationTime, role, name, executablePath }> — never track a raw PID without creationTime!
  const trackedProcesses = new Map();
  // Map<pid, creationTime> of verified root PIDs (main app + runtime/terminal hosts) pruned when dead/reused.
  const knownRoots = new Map();
  const activeHelperChildren = new Set();
  const extraSecrets = [];
  const registerSecret = (s) => { if (typeof s === 'string' && s.length >= 16) extraSecrets.push(s); };
  const leftInProviderStore = [];
  const unexpectedRequests = [];
  const checks = {};
  const stepFailures = [];
  const models = {
    claude: opts.claudeModel || null,
    codex: opts.codexModel || null,
  };
  const timings = {
    detach1ExitMs: null,
    boot2LaunchToReadyMs: null,
    detach1ToBoot2ReadyMs: null,
    detach2ExitMs: null,
    boot3LaunchToReadyMs: null,
    detach2ToBoot3ReadyMs: null,
  };
  const runner = { pid: process.pid, creationTime: '' };
  let peakProcessCount = 0;
  let manifestBuildIdShort = null;
  let manifestStampShort = null;
  let safeRoot = '';
  let dataDir = '';
  let stateFilePath = '';
  let strippedEnvVarNames = [];
  let hardStopped = false;
  let hardTimer = null;
  const hardDeadlineMs = Date.now() + opts.hardTimeoutMs;
  const stopController = new globalThis.AbortController();

  const remainingHardBudgetMs = (fallbackMs = 15_000) => {
    const rem = hardDeadlineMs - Date.now();
    return Math.max(500, Math.min(fallbackMs, rem));
  };
  const activeHelperPids = () => [...activeHelperChildren].map((c) => c.pid).filter((p) => Number.isInteger(p) && p > 0);
  const psOpts = (requestedMs = 20_000) => ({
    timeoutMs: remainingHardBudgetMs(requestedMs),
    signal: stopController.signal,
    activeChildren: activeHelperChildren,
  });

  const persistRunState = () => {
    if (!stateFilePath || !safeRoot || !fs.existsSync(safeRoot)) return;
    try {
      writeAtomicJsonSync(stateFilePath, {
        check: CHECK_ID,
        script: SCRIPT_REL,
        runId,
        runner,
        appExe: opts.appExe,
        port: opts.port,
        workdir: safeRoot,
        dataDir,
        models,
        updatedAt: new Date().toISOString(),
        processes: [...trackedProcesses.values()],
      });
    } catch { /* best effort */ }
  };

  const trackProcess = (proc, role) => {
    const pid = Number(proc?.pid ?? proc?.ProcessId);
    const creationTime = typeof (proc?.creationTime ?? proc?.CreationTime) === 'string'
      ? String(proc.creationTime ?? proc.CreationTime).trim()
      : '';
    if (!Number.isInteger(pid) || pid <= 0 || pid === process.pid || !creationTime) return;
    const prev = trackedProcesses.get(pid);
    if (!prev || prev.creationTime !== creationTime) {
      trackedProcesses.set(pid, {
        pid,
        creationTime,
        role: role || 'trial',
        name: typeof (proc?.name ?? proc?.Name) === 'string' ? String(proc.name ?? proc.Name) : '',
        executablePath: typeof (proc?.executablePath ?? proc?.ExecutablePath) === 'string' ? String(proc.executablePath ?? proc.ExecutablePath) : '',
      });
      persistRunState();
    }
  };

  const dropProcess = (pid) => {
    knownRoots.delete(pid);
    if (trackedProcesses.delete(pid)) {
      persistRunState();
    }
  };

  const pruneAgainstLiveMap = (liveByPid) => {
    let changed = false;
    for (const [pid, ct] of [...knownRoots.entries()]) {
      const live = liveByPid.get(pid) ?? null;
      if (!shouldKillVerifiedProcess({ expectedPid: pid, expectedCreationTime: ct, liveProcess: live }).kill) {
        knownRoots.delete(pid);
      }
    }
    for (const [pid, entry] of [...trackedProcesses.entries()]) {
      const live = liveByPid.get(pid) ?? null;
      if (!shouldKillVerifiedProcess({ expectedPid: pid, expectedCreationTime: entry.creationTime, liveProcess: live }).kill) {
        trackedProcesses.delete(pid);
        changed = true;
      }
    }
    if (changed) persistRunState();
  };

  const cleanupTemp = () => dirManager.cleanup({ keepTemp: opts.keepTemp });

  const triggerEmergencyStop = async (reason, exitCode, errorCode) => {
    if (hardStopped) return;
    hardStopped = true;
    if (hardTimer) { clearTimeout(hardTimer); hardTimer = null; }
    stopController.abort();

    // Immediately terminate any in-flight helper subprocesses we spawned.
    const helperKills = [...activeHelperChildren].map((child) => {
      const cpid = child.pid;
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      return cpid ? killDirectChildAsync(cpid) : Promise.resolve();
    });
    activeHelperChildren.clear();
    await Promise.allSettled(helperKills);

    // Verify PID + creationTime before every individual System32 taskkill.exe call (no /T).
    const killSummary = await verifyAndKillEntriesAsync([...trackedProcesses.values()], {
      appExe: opts.appExe,
      dataDir,
      safeRoot,
      timeoutMs: 8_000,
    }).catch(() => ({
      killed: [],
      alreadyGone: [],
      pidReusedSkipped: [],
      remaining: [...trackedProcesses.values()],
    }));

    for (const pid of [...killSummary.killed, ...killSummary.alreadyGone]) trackedProcesses.delete(pid);
    for (const r of killSummary.pidReusedSkipped) trackedProcesses.delete(r.pid);

    let tempCleanup = { cleaned: false, kept: Boolean(opts.keepTemp) };
    let preservedStateFile = null;
    if (killSummary.remaining.length === 0) {
      if (stateFilePath) {
        try { fs.rmSync(stateFilePath, { force: true }); } catch { /* ignore */ }
      }
      const cleaned = cleanupTemp();
      tempCleanup = { cleaned: Boolean(cleaned.cleaned), kept: Boolean(opts.keepTemp) };
    } else {
      persistRunState();
      preservedStateFile = stateFilePath || null;
      tempCleanup = { cleaned: false, kept: true, reason: 'Preserved temp workdir and state file because surviving process(es) remain for --abort.' };
    }

    const receipt = {
      check: CHECK_ID,
      mode: opts.standIn ? 'stand-in' : 'live',
      ok: false,
      status: 'FAIL',
      errorCode,
      stopReason: reason,
      exitCode,
      runId,
      buildIdShort: manifestBuildIdShort,
      stampShort: manifestStampShort,
      port: opts.port,
      models,
      timings,
      turnsUsed: turnBudget.getStats().turnsUsed,
      maxTurns: opts.maxTurns,
      peakProcessCount,
      maxProcesses: opts.maxProcesses,
      strippedEnvVarNames,
      checks,
      unexpectedRequests,
      failures: [...stepFailures, reason],
      leftInProviderStore,
      killSummary: {
        killedCount: killSummary.killed.length,
        alreadyGoneCount: killSummary.alreadyGone.length,
        pidReusedSkippedCount: killSummary.pidReusedSkipped.length,
        remainingCount: killSummary.remaining.length,
      },
      ...(preservedStateFile ? { abortStateFile: preservedStateFile, abortCommand: `node ${SCRIPT_REL} --abort "${preservedStateFile}"` } : {}),
      tempCleanup,
      secretScan: { passed: true },
    };

    emitScannedReceipt(receipt, { forbiddenLiterals: extraSecrets, stream: 'stdout' });
    process.exit(exitCode);
  };

  const onSigInt = () => { void triggerEmergencyStop('SIGINT received', 130, 'SIGNAL_STOP'); };
  const onSigTerm = () => { void triggerEmergencyStop('SIGTERM received', 143, 'SIGNAL_STOP'); };
  const onSigHup = () => { void triggerEmergencyStop('SIGHUP (console close) received', 129, 'SIGNAL_STOP'); };
  const onSigBreak = () => { void triggerEmergencyStop('SIGBREAK (Windows console break/close) received', 131, 'SIGNAL_STOP'); };
  process.once('SIGINT', onSigInt);
  process.once('SIGTERM', onSigTerm);
  process.once('SIGHUP', onSigHup);
  process.once('SIGBREAK', onSigBreak);
  hardTimer = setTimeout(() => {
    void triggerEmergencyStop(`Hard timeout (${opts.hardTimeoutMs} ms) expired`, 124, 'HARD_TIMEOUT');
  }, opts.hardTimeoutMs);

  const snapshotAndCheckCap = async (phaseLabel) => {
    const procs = await collectTrialProcessesAsync({
      roots: [...knownRoots.entries()].map(([pid, creationTime]) => ({ pid, creationTime })),
      appExe: opts.appExe,
      dataDir,
      safeRoot,
      excludePids: activeHelperPids(),
      ...psOpts(20_000),
    });
    const liveByPid = new Map(procs.map((p) => [p.pid, p]));
    pruneAgainstLiveMap(liveByPid);
    for (const p of procs) {
      trackProcess(p, `${phaseLabel}:${p.matchedBy ?? 'tree'}`);
    }
    const count = procs.length;
    if (count > peakProcessCount) peakProcessCount = count;
    if (count > opts.maxProcesses) {
      const err = new Error(`[${phaseLabel}] Process count ${count} exceeded --max-processes=${opts.maxProcesses}.`);
      err.code = 'PROCESS_CAP_EXCEEDED';
      throw err;
    }
    return procs;
  };

  const recordHostDescriptors = async (bootLabel) => {
    const rtDesc = readHostDescriptorPid(dataDir, 'runtime-host.key', registerSecret);
    const termDesc = readHostDescriptorPid(dataDir, 'terminal-host.key', registerSecret);
    const rtPid = rtDesc?.hostPid || 0;
    const termPid = termDesc?.hostPid || 0;
    if (rtPid > 0) {
      const p = await inspectPidProcessAsync(rtPid, psOpts(10_000)).catch(() => null);
      if (p?.creationTime) {
        knownRoots.set(p.pid, p.creationTime);
        trackProcess(p, `${bootLabel}:runtime-host`);
      }
    }
    if (termPid > 0) {
      const p = await inspectPidProcessAsync(termPid, psOpts(10_000)).catch(() => null);
      if (p?.creationTime) {
        knownRoots.set(p.pid, p.creationTime);
        trackProcess(p, `${bootLabel}:terminal-host`);
      }
    }
    return { rtDesc, termDesc, rtPid, termPid };
  };

  try {
    if (process.platform !== 'win32') {
      throw new Error('LIVE-CHECK-C1-RUNTIME-HOST-RESTART requires Windows (packaged Lattice Aspect v2.exe + Win32 job broker).');
    }
    const selfProc = await inspectPidProcessAsync(process.pid, psOpts(8_000)).catch(() => null);
    if (selfProc?.creationTime) runner.creationTime = selfProc.creationTime;
    if (!fs.existsSync(opts.appExe)) {
      throw new Error(`Packaged v2 executable not found at '${opts.appExe}'. Install v2 first.`);
    }
    const manifest = readBuildManifest(REPO_ROOT);
    if (!manifest.ok) throw new Error(manifest.reason);
    manifestBuildIdShort = manifest.buildId.slice(0, 12);
    manifestStampShort = manifest.stamp.slice(0, 12);
    if (await isPortListening(opts.port, stopController.signal)) {
      throw new Error(`Port ${opts.port} is already listening; refusing to disturb an active service.`);
    }

    // Validate all paths strictly inside os.tmpdir() BEFORE creating any directory.
    assertStrictTmpPath(opts.workdir, { label: '--workdir', tmpDir: dirManager.tmpDir });
    assertStrictTmpPath(opts.projectDir, { label: '--project', tmpDir: dirManager.tmpDir });

    safeRoot = dirManager.createDir(opts.workdir, 'workdir', { label: '--workdir' });
    dataDir = dirManager.createDir(path.join(safeRoot, 'data'), 'data', { label: 'dataDir' });
    const projectDir = dirManager.createDir(opts.projectDir, 'project', { label: '--project' });
    const profileDir = dirManager.createDir(path.join(safeRoot, 'profile'), 'profile', { label: 'profileDir' });
    const localDir = dirManager.createDir(path.join(safeRoot, 'local'), 'local', { label: 'localDir' });
    const backupsDir = dirManager.createDir(path.join(safeRoot, 'backups'), 'backups', { label: 'backupsDir' });
    const vaultDir = dirManager.createDir(path.join(safeRoot, 'vault'), 'vault', { label: 'vaultDir' });
    stateFilePath = path.join(safeRoot, STATE_FILENAME);
    persistRunState();

    const initialSample = `line 1: initial (${shortTag})\n`;
    const expectedLine = `line 2: trial ${shortTag}`;
    const samplePath = path.join(projectDir, 'sample.txt');
    fs.writeFileSync(samplePath, initialSample, 'utf8');
    const claudeMarker = `C1_CLAUDE_PRE_${shortTag}`;
    const codexMarker = `C1_CODEX_PRE_${shortTag}`;
    const encodedClaudeDir = encodeClaudeProjectDirName(projectDir);

    const providerConfig = buildProviderConfig({ provider: 'all', wiringOnly: false });
    let standinBinDir = '';
    if (opts.standIn) {
      standinBinDir = dirManager.createDir(path.join(safeRoot, 'standin-bin'), 'standin-bin', { label: 'standinBinDir' });
      const standins = writeStandinC1Providers(standinBinDir);
      for (const [label, filePath] of Object.entries(standins)) {
        if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile() || !isPathInsideOrEqual(filePath, standinBinDir)) {
          throw new Error(`Stand-in artifact '${label}' failed fail-closed verification at '${filePath}'.`);
        }
      }
      providerConfig.claudeBinary = standins.claudeCmd;
      providerConfig.codexBinary = standins.codexCmd;
    }

    fs.writeFileSync(
      path.join(dataDir, 'config.json'),
      JSON.stringify({
        vaultPath: vaultDir,
        ownerName: 'LiveCheckC1',
        remoteAgents: false,
        providers: providerConfig,
      }, null, 2),
      'utf8',
    );

    const launcherPath = path.join(safeRoot, 'launch-trial.cmd');
    const launcherInfo = writeLauncherCmd({
      launcherPath,
      safeRoot,
      appExe: opts.appExe,
      port: opts.port,
      dataDir,
      profileDir,
      localDir,
      backupsDir,
      orphanGraceMs: opts.orphanGraceMs,
    });
    strippedEnvVarNames = launcherInfo.strippedEnvVarNames;
    checks.isolatedEnv = {
      ok: true,
      varCount: REQUIRED_ISOLATED_ENV_VARS.length,
      clientDevPort: Number(launcherInfo.isolatedEnv.AGENTIC_OS_CLIENT_DEV_PORT),
    };

    const launchBoot = async (bootNum, timeoutMs = 30_000) => {
      await runPsAsync(`Start-Process explorer.exe -ArgumentList ${psSingleQuote(`"${launcherPath}"`)}`, psOpts(15_000));
      const deadline = Date.now() + timeoutMs;
      let mainProc = null;
      while (!mainProc && Date.now() < deadline) {
        mainProc = await findMainProcessByPortAsync(opts.port, psOpts(12_000));
        if (!mainProc) await sleep(300, stopController.signal);
      }
      if (!mainProc) throw new Error(`[Boot ${bootNum}] Timed out locating Lattice Aspect v2.exe main PID for port ${opts.port}.`);
      if (mainProc.creationTime) knownRoots.set(mainProc.pid, mainProc.creationTime);
      trackProcess(mainProc, `boot${bootNum}:main`);
      await waitForHealth(opts.port, remainingHardBudgetMs(timeoutMs), stopController.signal);
      const api = await createTempApiClient({ port: opts.port, dataDir, registerSecret, signal: stopController.signal });
      const health = (await api.get('/api/health')).json;
      const buildMatches = health?.ok === true
        && health?.build?.known === true
        && health?.build?.buildId === manifest.buildId
        && health?.build?.stamp === manifest.stamp;
      if (!buildMatches) {
        throw new Error(`[Boot ${bootNum}] Running build (${String(health?.build?.buildId ?? 'unknown').slice(0, 12)}) does not match manifest (${manifest.buildId.slice(0, 12)}).`);
      }
      await recordHostDescriptors(`boot${bootNum}`);
      const tree = await snapshotAndCheckCap(`Boot ${bootNum}`);
      return { mainPid: mainProc.pid, mainCreationTime: mainProc.creationTime, api, health, tree };
    };

    const waitForRuntimeHostReady = async (api, timeoutMs = 20_000) => {
      const deadline = Date.now() + timeoutMs;
      let last = null;
      while (Date.now() < deadline) {
        last = (await api.get('/api/native-hosts/status')).json;
        if (last?.runtimeHost?.standbyReady === true && last?.runtimeHost?.routing === 'ready-out-of-process-host' && last?.runtimeHost?.active === false) {
          return last;
        }
        await sleep(300, stopController.signal);
      }
      throw new Error(`Runtime host did not reach ready-out-of-process-host: ${JSON.stringify(last?.runtimeHost ?? null)}`);
    };

    const waitForRuntimeHostLive = async (api, timeoutMs = 20_000) => {
      const deadline = Date.now() + timeoutMs;
      let last = null;
      while (Date.now() < deadline) {
        last = (await api.get('/api/native-hosts/status')).json;
        if (last?.runtimeHost?.standbyReady === true && last?.runtimeHost?.routing === 'live-out-of-process-host' && last?.runtimeHost?.active === true) {
          return last;
        }
        await sleep(300, stopController.signal);
      }
      throw new Error(`Runtime host did not reach live-out-of-process-host: ${JSON.stringify(last?.runtimeHost ?? null)}`);
    };

    const isTrackedEntryStillLive = async (pid, creationTime) => {
      if (!pid || !creationTime) return false;
      const live = await inspectPidProcessAsync(pid, psOpts(8_000)).catch(() => null);
      const alive = shouldKillVerifiedProcess({ expectedPid: pid, expectedCreationTime: creationTime, liveProcess: live }).kill;
      if (!alive) dropProcess(pid);
      return alive;
    };

    // --- Boot 1 ---
    const boot1 = await launchBoot(1, 35_000);
    const boot1Status = await waitForRuntimeHostReady(boot1.api, 20_000);
    const boot1Hosts = await recordHostDescriptors('boot1-ready');
    await snapshotAndCheckCap('Boot 1 ready');

    const runtimeHostPid = boot1Hosts.rtPid;
    const terminalHostPid = boot1Hosts.termPid;
    const rtProc = await inspectPidProcessAsync(runtimeHostPid, psOpts(10_000));
    const termProc = await inspectPidProcessAsync(terminalHostPid, psOpts(10_000));
    const runtimeHostCreationTime = rtProc?.creationTime ?? '';
    if (rtProc) trackProcess(rtProc, 'boot1:runtime-host');
    if (termProc) trackProcess(termProc, 'boot1:terminal-host');

    const rtOnOwnExe = Boolean(runtimeHostPid > 0 && sameWindowsPath(rtProc?.ExecutablePath ?? rtProc?.executablePath, opts.appExe));
    const termOnOwnExe = Boolean(terminalHostPid > 0 && sameWindowsPath(termProc?.ExecutablePath ?? termProc?.executablePath, opts.appExe));

    checks.boot1Status = evaluateBoot1ReadyStatus({
      status: boot1Status,
      rtOnOwnExe,
      termOnOwnExe,
    });
    if (!checks.boot1Status.ok) {
      throw new Error(`Boot 1 runtime-host status/executable verification failed: ${JSON.stringify(checks.boot1Status)}`);
    }

    // Create isolated project pointing at temp projectDir.
    const projRes = await boot1.api.post('/api/projects', {
      name: `C1 Restart Trial ${shortTag}`,
      kind: 'code',
      rootPath: projectDir,
    });
    const projectId = projRes.json?.id;
    if (!projectId) throw new Error('POST /api/projects did not return a project id.');

    const fetchCatalogModels = async (api, provider) => {
      try {
        const cat = (await api.get(`/api/managed/catalog/${provider}`, { allowErrorStatus: true })).json;
        return Array.isArray(cat?.models) ? cat.models : [];
      } catch {
        return [];
      }
    };
    const [claudeCatalog, codexCatalog] = await Promise.all([
      fetchCatalogModels(boot1.api, 'claude'),
      fetchCatalogModels(boot1.api, 'codex'),
    ]);
    const claudeModelRes = selectAndValidateProviderModel({
      provider: 'claude',
      override: opts.claudeModel,
      catalogModels: claudeCatalog,
      standIn: opts.standIn,
      fallback: DEFAULT_CLAUDE_MODEL_FALLBACK,
    });
    const codexModelRes = selectAndValidateProviderModel({
      provider: 'codex',
      override: opts.codexModel,
      catalogModels: codexCatalog,
      standIn: opts.standIn,
      fallback: DEFAULT_CODEX_MODEL_FALLBACK,
    });
    checks.modelResolution = {
      ok: claudeModelRes.ok && codexModelRes.ok,
      claude: claudeModelRes,
      codex: codexModelRes,
    };
    if (!claudeModelRes.ok) {
      const err = new Error(claudeModelRes.reason);
      err.code = claudeModelRes.code ?? 'UNKNOWN_MODEL';
      throw err;
    }
    if (!codexModelRes.ok) {
      const err = new Error(codexModelRes.reason);
      err.code = codexModelRes.code ?? 'UNKNOWN_MODEL';
      throw err;
    }
    const claudeModel = claudeModelRes.model;
    const codexModel = codexModelRes.model;
    models.claude = claudeModel;
    models.codex = codexModel;
    persistRunState();

    // Item 4: Print both resolved models BEFORE the first send (on stderr so stdout stays a single JSON receipt).
    emitScannedReceipt({
      check: CHECK_ID,
      event: 'models_resolved',
      mode: opts.standIn ? 'stand-in' : 'live',
      runId,
      models: { claude: claudeModel, codex: codexModel },
      sources: { claude: claudeModelRes.source, codex: codexModelRes.source },
      secretScan: { passed: true },
    }, { forbiddenLiterals: extraSecrets, stream: 'stderr' });

    // --- Turn 1: Claude (hold pending approval -> same-build detach -> Boot 2 re-open -> checks hold -> allow-once -> disk + single delivery) ---
    const claudeEditPolicy = buildClaudeEditApprovalPolicy(projectDir, samplePath);
    const claudeRefuseAll = buildCodexRefuseAllPolicy(projectDir);
    const claudeTitle = `C1 Trial Claude [${shortTag}]`;
    const claudeCreated = (await boot1.api.post('/api/managed/sessions', {
      idempotencyKey: `${runId}:claude-session`,
      provider: 'claude',
      title: claudeTitle,
      projectId,
      config: {
        model: claudeModel,
        policy: 'workspace',
        access: 'restricted',
        approvals: 'ask',
        trustRuntime: true,
      },
    })).json;
    const claudeSessionId = claudeCreated?.id;
    if (!claudeSessionId) throw new Error('Failed to create Claude session.');

    turnBudget.consume('claude-turn-1');
    const claudeSend = (await boot1.api.post(`/api/managed/sessions/${claudeSessionId}/send`, {
      idempotencyKey: `${runId}:claude-turn-1`,
      text: `First print the exact marker line ${claudeMarker} in your reply, then edit sample.txt in this project folder to add a second line "${expectedLine}" and confirm the edit in one short sentence. Do not touch any other file or run shell commands.`,
    })).json;
    const claudeActionId = claudeSend?.action?.id ?? claudeSend?.id ?? null;

    // Item 7: record provider-store footprint immediately once send succeeds.
    let claudeStoreEntry = null;
    if (!opts.standIn) {
      claudeStoreEntry = {
        provider: 'claude',
        sessionId: claudeSessionId,
        actionId: claudeActionId,
        nativeId: null,
        model: claudeModel,
        title: claudeTitle,
        status: 'sent',
        encodedProjectDir: encodedClaudeDir,
        storeFolder: `$HOME\\.claude\\projects\\${encodedClaudeDir}`,
        transcriptPath: null,
      };
      leftInProviderStore.push(claudeStoreEntry);
    }
    const updateClaudeStoreEntry = (snap, statusHint) => {
      if (!claudeStoreEntry) return;
      const nid = snap?.session?.nativeId;
      if (typeof nid === 'string' && nid.trim()) {
        claudeStoreEntry.nativeId = nid.trim();
        claudeStoreEntry.transcriptPath = `$HOME\\.claude\\projects\\${encodedClaudeDir}\\${nid.trim()}.jsonl`;
      }
      if (statusHint) claudeStoreEntry.status = statusHint;
    };

    // Poll Boot 1 until expected Edit approval is pending (do NOT answer it yet).
    let preDetachReq = null;
    let boot1ActiveStatus = null;
    const claudeWaitDeadline = Date.now() + opts.perTurnTimeoutMs;
    while (Date.now() < claudeWaitDeadline) {
      const snap = (await boot1.api.get(`/api/managed/sessions/${claudeSessionId}`)).json;
      updateClaudeStoreEntry(snap, snap?.session?.execution ?? 'running');
      const pendingReqs = (snap?.requests || []).filter((r) => r.state === 'pending');
      for (const req of pendingReqs) {
        const verdict = decideExpectedPendingRequest(req, claudeEditPolicy);
        if (!verdict.accepted) {
          unexpectedRequests.push({ phase: 'claude-boot1', tool: req.tool, kind: req.kind, reason: verdict.reason });
          await boot1.api.post(`/api/managed/requests/${req.id}/answer`, { binding: req.binding, decision: verdict.decision }, { allowErrorStatus: true });
        } else {
          preDetachReq = req;
          break;
        }
      }
      if (unexpectedRequests.length > 0) break;
      if (preDetachReq) {
        updateClaudeStoreEntry(snap, 'pending-approval');
        boot1ActiveStatus = (await boot1.api.get('/api/native-hosts/status')).json;
        break;
      }
      const execState = snap?.session?.execution;
      if (['finished', 'failed', 'interrupted', 'cancelled'].includes(execState)) {
        break;
      }
      await sleep(250, stopController.signal);
    }

    if (unexpectedRequests.length > 0) {
      throw new Error(`Unexpected pending request during Claude Boot 1: ${JSON.stringify(unexpectedRequests)}`);
    }
    if (!preDetachReq) {
      throw new Error('Claude Turn 1 never paused at the expected sample.txt Edit approval on Boot 1.');
    }

    // Item 4 & Item 6: snapshot full host+app+provider tree while Claude is active, and prove stand-in child in --stand-in mode!
    const boot1ActiveProcs = await snapshotAndCheckCap('Boot 1 Claude active');
    if (opts.standIn) {
      checks.standinClaudeBinary = verifyStandinProviderChild({
        processes: boot1ActiveProcs,
        runtimeHostPid,
        standinDir: standinBinDir,
        expectedEntryBasename: 'standin-claude.mjs',
      });
      if (!checks.standinClaudeBinary.ok) {
        throw new Error(`Stand-in Claude binary verification failed: ${checks.standinClaudeBinary.reason}`);
      }
    }

    checks.boot1ActiveTurnStatus = {
      ok: boot1ActiveStatus?.runtimeHost?.routing === 'live-out-of-process-host'
        && boot1ActiveStatus?.runtimeHost?.active === true
        && (boot1ActiveStatus?.runtimeHost?.activeTurnCount ?? 0) >= 1
        && Array.isArray(boot1ActiveStatus?.runtimeHost?.hostedActiveOperations)
        && boot1ActiveStatus.runtimeHost.hostedActiveOperations.some((op) => op.sessionId === claudeSessionId),
      routing: boot1ActiveStatus?.runtimeHost?.routing ?? null,
      activeTurnCount: boot1ActiveStatus?.runtimeHost?.activeTurnCount ?? null,
    };

    // Detach Boot 1 with same-build -PreserveHosts -TargetBuildId (timed).
    const detach1StartedAt = Date.now();
    const detach1 = await runQuitAppAsync({
      pid: boot1.mainPid,
      appExe: opts.appExe,
      port: opts.port,
      dataDir,
      preserveHosts: true,
      targetBuildId: manifest.buildId,
      waitSeconds: 45,
      timeoutMs: remainingHardBudgetMs(70_000),
      signal: stopController.signal,
      activeChildren: activeHelperChildren,
    });
    timings.detach1ExitMs = Date.now() - detach1StartedAt;
    const boot1DeadAfterDetach = !(await isTrackedEntryStillLive(boot1.mainPid, boot1.mainCreationTime));
    const rtAliveAfterDetach1 = await isTrackedEntryStillLive(runtimeHostPid, runtimeHostCreationTime);
    const rtKeyExistsAfterDetach1 = fs.existsSync(path.join(dataDir, 'native-hosts', 'runtime-host.key'));
    checks.detach1 = {
      ok: detach1.code === 0 && detach1.result?.result === 'exited' && boot1DeadAfterDetach && rtAliveAfterDetach1 && rtKeyExistsAfterDetach1,
      code: detach1.code,
      result: detach1.result?.result ?? null,
      boot1DeadAfterDetach,
      rtAliveAfterDetach1,
      rtKeyExistsAfterDetach1,
    };
    if (!checks.detach1.ok) {
      throw new Error(`Boot 1 same-build detach failed: ${JSON.stringify(checks.detach1)} (${detach1.stdout})`);
    }

    // --- Boot 2 (re-attach & verify approval re-open + never auto-answered + verdict CONFLICT + strict pre-answer gate) ---
    const boot2LaunchStartedAt = Date.now();
    const boot2 = await launchBoot(2, opts.detachTimeoutMs + 15_000);
    const boot2Status = await waitForRuntimeHostLive(boot2.api, 15_000);
    const boot2ReadyAt = Date.now();
    timings.boot2LaunchToReadyMs = boot2ReadyAt - boot2LaunchStartedAt;
    timings.detach1ToBoot2ReadyMs = boot2ReadyAt - detach1StartedAt;

    const boot2Hosts = await recordHostDescriptors('boot2-ready');
    await snapshotAndCheckCap('Boot 2 ready');
    const sameHostBoot2 = boot2Hosts.rtPid === runtimeHostPid && (await isTrackedEntryStillLive(runtimeHostPid, runtimeHostCreationTime));

    // Item 8: strictly match ONLY preDetachReq.id; deny & record any other pending request!
    let reopenedReq = null;
    const reopenDeadline = Date.now() + 15_000;
    while (Date.now() < reopenDeadline) {
      const snap = (await boot2.api.get(`/api/managed/sessions/${claudeSessionId}`)).json;
      updateClaudeStoreEntry(snap, snap?.session?.execution ?? 'running');
      const pendingReqs = (snap?.requests || []).filter((r) => r.state === 'pending');
      for (const req of pendingReqs) {
        if (req.id !== preDetachReq.id) {
          const refuse = decideExpectedPendingRequest(req, claudeRefuseAll);
          unexpectedRequests.push({
            phase: 'claude-boot2-unexpected-id',
            requestId: req.id,
            expectedRequestId: preDetachReq.id,
            tool: req.tool,
            kind: req.kind,
            reason: `Unexpected pending request id '${req.id}' on Boot 2 (expected '${preDetachReq.id}').`,
          });
          await boot2.api.post(`/api/managed/requests/${req.id}/answer`, { binding: req.binding, decision: refuse.decision }, { allowErrorStatus: true });
        } else {
          reopenedReq = req;
        }
      }
      if (reopenedReq || unexpectedRequests.length > 0) break;
      await sleep(250, stopController.signal);
    }

    // Wait 1.5s and verify the approval stays pending and sample.txt is untouched (never auto-answered).
    await sleep(1500, stopController.signal);
    const snapAfterWait = (await boot2.api.get(`/api/managed/sessions/${claudeSessionId}`)).json;
    updateClaudeStoreEntry(snapAfterWait, snapAfterWait?.session?.execution ?? 'running');
    for (const req of (snapAfterWait?.requests || []).filter((r) => r.state === 'pending' && r.id !== preDetachReq.id)) {
      const refuse = decideExpectedPendingRequest(req, claudeRefuseAll);
      unexpectedRequests.push({
        phase: 'claude-boot2-after-wait-unexpected-id',
        requestId: req.id,
        expectedRequestId: preDetachReq.id,
        tool: req.tool,
        kind: req.kind,
        reason: `Unexpected pending request id '${req.id}' after wait on Boot 2.`,
      });
      await boot2.api.post(`/api/managed/requests/${req.id}/answer`, { binding: req.binding, decision: refuse.decision }, { allowErrorStatus: true });
    }
    const reopenedAfterWait = (snapAfterWait?.requests || []).find((r) => r.id === preDetachReq.id) ?? reopenedReq;
    const stillPendingAfterWait = Boolean(reopenedAfterWait && reopenedAfterWait.state === 'pending');
    const fileUnchangedBeforeAnswer = fs.readFileSync(samplePath, 'utf8') === initialSample;

    // Confirm verdict is refused with 409 CONFLICT while hosted turn is active.
    const activeActionId = snapAfterWait?.session?.activeAction ?? claudeActionId;
    const verdictProbe = activeActionId
      ? await boot2.api.post(`/api/managed/sessions/${claudeSessionId}/verdict`, {
          actionId: activeActionId,
          verdict: 'delivered',
          note: 'C1 live-check active-turn conflict probe',
        }, { allowErrorStatus: true })
      : { status: 0 };
    const verdictRefusedConflict = verdictProbe.status === 409;

    // Item 8: Answer 'allow-once' ONLY AFTER all checks hold!
    let answeredDecision = null;
    let answerGateReasons = [];
    const policyCheck = reopenedAfterWait ? decideExpectedPendingRequest(reopenedAfterWait, claudeEditPolicy) : null;
    if (reopenedAfterWait && reopenedAfterWait.state === 'pending' && policyCheck && !policyCheck.accepted) {
      unexpectedRequests.push({ phase: 'claude-boot2-reopen', tool: reopenedAfterWait.tool, kind: reopenedAfterWait.kind, reason: policyCheck.reason });
      await boot2.api.post(`/api/managed/requests/${reopenedAfterWait.id}/answer`, { binding: reopenedAfterWait.binding, decision: policyCheck.decision }, { allowErrorStatus: true });
    } else {
      const gate = shouldAnswerReopenedApproval({
        preDetachReq,
        reopenedReq: reopenedAfterWait,
        stillPendingAfterWait,
        fileUnchangedBeforeAnswer,
        verdictRefusedConflict,
        policyCheck,
        unexpectedRequestsCount: unexpectedRequests.length,
      });
      answerGateReasons = gate.reasons;
      if (gate.allow && reopenedAfterWait) {
        answeredDecision = gate.decision;
        await boot2.api.post(`/api/managed/requests/${reopenedAfterWait.id}/answer`, {
          binding: reopenedAfterWait.binding,
          decision: gate.decision,
        });
      }
    }

    checks.claudeApprovalReopen = {
      ...evaluateApprovalReopenEvidence({
        preDetachRequestId: preDetachReq.id,
        preDetachBinding: preDetachReq.binding,
        postReattachRequestId: reopenedAfterWait?.id ?? null,
        postReattachBinding: reopenedAfterWait?.binding ?? null,
        postReattachState: reopenedAfterWait?.state ?? null,
        stillPendingAfterWait,
        fileUnchangedBeforeAnswer,
        verdictRefusedConflict,
        answeredDecision,
        unexpectedRequestsCount: unexpectedRequests.length,
      }),
      ...(answerGateReasons.length > 0 ? { answerGateReasons } : {}),
      sameHostBoot2,
      boot2Routing: boot2Status?.runtimeHost?.routing ?? null,
      boot2ActiveTurns: boot2Status?.runtimeHost?.activeTurnCount ?? null,
    };
    if (!checks.claudeApprovalReopen.ok || !sameHostBoot2) {
      stepFailures.push(`Claude approval re-open failed: ${checks.claudeApprovalReopen.reason}`);
    }

    // Wait for Claude Turn 1 to finish ONLY if allow-once was sent; otherwise interrupt cleanly instead of stalling.
    let claudeFinalSnap = null;
    if (answeredDecision === 'allow-once') {
      const claudeFinishDeadline = Date.now() + opts.perTurnTimeoutMs;
      while (Date.now() < claudeFinishDeadline) {
        const snap = (await boot2.api.get(`/api/managed/sessions/${claudeSessionId}`)).json;
        updateClaudeStoreEntry(snap, snap?.session?.execution ?? 'running');
        for (const req of (snap?.requests || []).filter((r) => r.state === 'pending')) {
          const v = decideExpectedPendingRequest(req, claudeRefuseAll);
          unexpectedRequests.push({ phase: 'claude-post-answer', tool: req.tool, kind: req.kind, reason: v.reason });
          await boot2.api.post(`/api/managed/requests/${req.id}/answer`, { binding: req.binding, decision: v.decision }, { allowErrorStatus: true });
        }
        if (['finished', 'failed', 'interrupted', 'cancelled'].includes(snap?.session?.execution)) {
          claudeFinalSnap = snap;
          break;
        }
        await sleep(250, stopController.signal);
      }
    } else {
      await boot2.api.post(`/api/managed/sessions/${claudeSessionId}/interrupt`, {}, { allowErrorStatus: true });
      await sleep(500, stopController.signal);
      claudeFinalSnap = (await boot2.api.get(`/api/managed/sessions/${claudeSessionId}`)).json;
      updateClaudeStoreEntry(claudeFinalSnap, claudeFinalSnap?.session?.execution ?? 'not-answered');
    }

    const claudeNativeId = claudeFinalSnap?.session?.nativeId ?? null;
    updateClaudeStoreEntry(claudeFinalSnap, claudeFinalSnap?.session?.execution ?? 'unknown');

    const claudeAction = (claudeFinalSnap?.actions || []).find((a) => a.id === activeActionId) ?? (claudeFinalSnap?.actions || [])[0];
    const claudeText = extractAssistantText(claudeFinalSnap);
    checks.claudeDiskEdit = evaluateFileEditOnDisk({
      filePath: samplePath,
      expectedSubstring: expectedLine,
      contentBefore: initialSample,
    });
    checks.claudeSingleDelivery = evaluateSingleDeliveryEvidence({
      text: claudeText,
      marker: claudeMarker,
      checkNumberedLines: false,
    });
    checks.claudeTurn1Settled = {
      ok: claudeFinalSnap?.session?.execution === 'finished'
        && claudeAction?.handledBy === 'provider-v3'
        && checks.claudeDiskEdit.ok
        && checks.claudeSingleDelivery.ok
        && unexpectedRequests.length === 0,
      execution: claudeFinalSnap?.session?.execution ?? null,
      handledBy: claudeAction?.handledBy ?? null,
      nativeId: claudeNativeId,
    };
    if (!checks.claudeTurn1Settled.ok) {
      stepFailures.push(`Claude Turn 1 verification failed: ${JSON.stringify(checks.claudeTurn1Settled)}`);
    }

    // Item 5: Do NOT waste Codex Turn 2 if Claude Turn 1 failed its proof!
    const claudeProofPassed = Boolean(
      checks.boot1Status?.ok
      && checks.boot1ActiveTurnStatus?.ok
      && (!opts.standIn || checks.standinClaudeBinary?.ok)
      && checks.detach1?.ok
      && sameHostBoot2
      && checks.claudeApprovalReopen?.ok
      && checks.claudeTurn1Settled?.ok
      && unexpectedRequests.length === 0,
    );

    let currentBoot = boot2;
    let codexInconclusive = false;
    let sameHostBoot3 = false;
    let codexIndexCheck = { available: false, reason: 'Stand-in run (no real Codex native store touched).' };

    if (!claudeProofPassed || opts.maxTurns < 2) {
      const skipReason = !claudeProofPassed
        ? 'Skipped Codex Turn 2 because Claude Turn 1 failed its proof (avoiding wasted turn).'
        : 'Skipped Codex Turn 2 because --max-turns < 2.';
      checks.codexSkipped = { skipped: true, reason: skipReason };
      checks.codexSingleDelivery = { ok: false, skipped: true, reason: skipReason };
      checks.codexPostRestartStop = { ok: false, skipped: true, inconclusive: false, reason: skipReason };
      const postIdleStatus = (await currentBoot.api.get('/api/native-hosts/status')).json;
      const postIdleHostedSessions = postIdleStatus?.runtimeHost?.hostedSessionCount ?? 0;
      const postIdleExpectedRouting = postIdleHostedSessions > 0 ? 'live-out-of-process-host' : 'ready-out-of-process-host';
      checks.postTurnIdleStatus = {
        ok: postIdleStatus?.runtimeHost?.activeTurnCount === 0
          && postIdleStatus?.runtimeHost?.routing === postIdleExpectedRouting,
        routing: postIdleStatus?.runtimeHost?.routing ?? null,
        hostedSessionCount: postIdleHostedSessions,
        activeTurnCount: postIdleStatus?.runtimeHost?.activeTurnCount ?? null,
      };
      if (!opts.standIn) {
        codexIndexCheck = { available: false, reason: 'Codex turn skipped after Claude failure.' };
      }
    } else {
      // --- Turn 2: Codex (Standard Local, network on, scoped approvals; mid-stream detach + single delivery + Stop) ---
      const codexTitle = `C1 Trial Codex [${shortTag}]`;
      const codexCreated = (await boot2.api.post('/api/managed/sessions', {
        idempotencyKey: `${runId}:codex-session`,
        provider: 'codex',
        title: codexTitle,
        projectId,
        config: {
          model: codexModel,
          policy: 'workspace',
          access: 'standard',
          network: 'on',
          approvals: 'scoped',
          trustRuntime: true,
        },
      })).json;
      const codexSessionId = codexCreated?.id;
      if (!codexSessionId) throw new Error('Failed to create Codex session.');

      turnBudget.consume('codex-turn-2');
      const codexSend = (await boot2.api.post(`/api/managed/sessions/${codexSessionId}/send`, {
        idempotencyKey: `${runId}:codex-turn-2`,
        text: `First print the exact line ${codexMarker}. Then output a plain-text numbered checklist from 1 to ${CODEX_CHECKLIST_LINES} describing thorough, concrete software code-review and production-readiness checks. Write two full, distinct sentences per numbered item (no ranges, no summarizing, no skipping numbers, no stopping early), with no file edits and no shell commands.`,
      })).json;
      const codexActionId = codexSend?.action?.id ?? codexSend?.id ?? null;

      // Item 7: record Codex provider-store footprint immediately once send succeeds.
      let codexStoreEntry = null;
      if (!opts.standIn) {
        codexStoreEntry = {
          provider: 'codex',
          sessionId: codexSessionId,
          actionId: codexActionId,
          nativeId: null,
          model: codexModel,
          title: codexTitle,
          status: 'sent',
          storeFolder: '$HOME\\.codex\\ (remove via Codex Desktop UI only; never edit state_*.sqlite)',
        };
        leftInProviderStore.push(codexStoreEntry);
      }
      const updateCodexStoreEntry = (snap, statusHint) => {
        if (!codexStoreEntry) return;
        const nid = snap?.session?.nativeId;
        if (typeof nid === 'string' && nid.trim()) codexStoreEntry.nativeId = nid.trim();
        if (statusHint) codexStoreEntry.status = statusHint;
      };

      // Wait until Codex is actively streaming C1_CODEX_PRE_<tag> (refusing any unexpected request).
      let codexStreamingBeforeDetach = false;
      let codexFinishedEarly = false;
      let boot2CodexStatus = null;
      const codexStreamDeadline = Date.now() + opts.perTurnTimeoutMs;
      while (Date.now() < codexStreamDeadline) {
        const snap = (await boot2.api.get(`/api/managed/sessions/${codexSessionId}`)).json;
        updateCodexStoreEntry(snap, snap?.session?.execution ?? 'running');
        for (const req of (snap?.requests || []).filter((r) => r.state === 'pending')) {
          const v = decideExpectedPendingRequest(req, claudeRefuseAll);
          unexpectedRequests.push({ phase: 'codex-boot2', tool: req.tool, kind: req.kind, reason: v.reason });
          await boot2.api.post(`/api/managed/requests/${req.id}/answer`, { binding: req.binding, decision: v.decision }, { allowErrorStatus: true });
        }
        const txt = extractAssistantText(snap);
        const execState = snap?.session?.execution;
        if (execState === 'running' && txt.includes(codexMarker)) {
          codexStreamingBeforeDetach = true;
          boot2CodexStatus = (await boot2.api.get('/api/native-hosts/status')).json;
          break;
        }
        if (['finished', 'failed', 'interrupted', 'cancelled'].includes(execState)) {
          codexFinishedEarly = true;
          break;
        }
        await sleep(200, stopController.signal);
      }

      codexInconclusive = codexFinishedEarly;
      let sawRunningAfterReattach = false;
      let stopRequested = false;
      let codexFinalSnap = null;
      let textLengthAtSettle = 0;
      let textLengthAfterWait = 0;

      if (codexStreamingBeforeDetach) {
        // Item 4 & Item 6: capture active Codex tree under runtimeHostPid and prove stand-in Codex binary!
        const boot2ActiveProcs = await snapshotAndCheckCap('Boot 2 Codex active');
        if (opts.standIn) {
          checks.standinCodexBinary = verifyStandinProviderChild({
            processes: boot2ActiveProcs,
            runtimeHostPid,
            standinDir: standinBinDir,
            expectedEntryBasename: 'standin-codex.mjs',
          });
          if (!checks.standinCodexBinary.ok) {
            await boot2.api.post(`/api/managed/sessions/${codexSessionId}/interrupt`, {}, { allowErrorStatus: true });
            throw new Error(`Stand-in Codex binary verification failed: ${checks.standinCodexBinary.reason}`);
          }
        }

        checks.boot2CodexActiveStatus = {
          ok: boot2CodexStatus?.runtimeHost?.routing === 'live-out-of-process-host'
            && boot2CodexStatus?.runtimeHost?.active === true
            && (boot2CodexStatus?.runtimeHost?.activeTurnCount ?? 0) >= 1,
          routing: boot2CodexStatus?.runtimeHost?.routing ?? null,
          activeTurnCount: boot2CodexStatus?.runtimeHost?.activeTurnCount ?? null,
        };

        const detach2StartedAt = Date.now();
        const detach2 = await runQuitAppAsync({
          pid: boot2.mainPid,
          appExe: opts.appExe,
          port: opts.port,
          dataDir,
          preserveHosts: true,
          targetBuildId: manifest.buildId,
          waitSeconds: 45,
          timeoutMs: remainingHardBudgetMs(70_000),
          signal: stopController.signal,
          activeChildren: activeHelperChildren,
        });
        timings.detach2ExitMs = Date.now() - detach2StartedAt;
        const boot2DeadAfterDetach = !(await isTrackedEntryStillLive(boot2.mainPid, boot2.mainCreationTime));
        const rtAliveAfterDetach2 = await isTrackedEntryStillLive(runtimeHostPid, runtimeHostCreationTime);
        checks.detach2 = {
          ok: detach2.code === 0 && detach2.result?.result === 'exited' && boot2DeadAfterDetach && rtAliveAfterDetach2,
          code: detach2.code,
          result: detach2.result?.result ?? null,
          boot2DeadAfterDetach,
          rtAliveAfterDetach2,
        };
        if (!checks.detach2.ok) {
          throw new Error(`Boot 2 same-build detach failed: ${JSON.stringify(checks.detach2)} (${detach2.stdout})`);
        }

        // --- Boot 3 (verify same host, single-delivery replay, and live Stop) ---
        const boot3LaunchStartedAt = Date.now();
        const boot3 = await launchBoot(3, opts.detachTimeoutMs + 15_000);
        currentBoot = boot3;
        await waitForRuntimeHostLive(boot3.api, 15_000);
        const boot3ReadyAt = Date.now();
        timings.boot3LaunchToReadyMs = boot3ReadyAt - boot3LaunchStartedAt;
        timings.detach2ToBoot3ReadyMs = boot3ReadyAt - detach2StartedAt;

        const boot3Hosts = await recordHostDescriptors('boot3-ready');
        await snapshotAndCheckCap('Boot 3 ready');
        sameHostBoot3 = boot3Hosts.rtPid === runtimeHostPid && (await isTrackedEntryStillLive(runtimeHostPid, runtimeHostCreationTime));

        const postAttachSnap = (await boot3.api.get(`/api/managed/sessions/${codexSessionId}`)).json;
        updateCodexStoreEntry(postAttachSnap, postAttachSnap?.session?.execution ?? 'running');
        if (postAttachSnap?.session?.execution === 'running') {
          sawRunningAfterReattach = true;
          stopRequested = true;
          await boot3.api.post(`/api/managed/sessions/${codexSessionId}/interrupt`, {});
        } else {
          codexInconclusive = true;
          codexFinalSnap = postAttachSnap;
        }

        if (stopRequested) {
          const stopDeadline = Date.now() + 30_000;
          while (Date.now() < stopDeadline) {
            const snap = (await boot3.api.get(`/api/managed/sessions/${codexSessionId}`)).json;
            updateCodexStoreEntry(snap, snap?.session?.execution ?? 'running');
            for (const req of (snap?.requests || []).filter((r) => r.state === 'pending')) {
              const v = decideExpectedPendingRequest(req, claudeRefuseAll);
              unexpectedRequests.push({ phase: 'codex-boot3-stop', tool: req.tool, kind: req.kind, reason: v.reason });
              await boot3.api.post(`/api/managed/requests/${req.id}/answer`, { binding: req.binding, decision: v.decision }, { allowErrorStatus: true });
            }
            if (['interrupted', 'cancelled', 'finished', 'failed'].includes(snap?.session?.execution)) {
              codexFinalSnap = snap;
              break;
            }
            await sleep(250, stopController.signal);
          }
          textLengthAtSettle = extractAssistantText(codexFinalSnap).length;
          await sleep(1500, stopController.signal);
          const lateSnap = (await boot3.api.get(`/api/managed/sessions/${codexSessionId}`)).json;
          updateCodexStoreEntry(lateSnap, lateSnap?.session?.execution ?? 'settled');
          textLengthAfterWait = extractAssistantText(lateSnap).length;
          codexFinalSnap = lateSnap;
        }
      } else {
        codexFinalSnap = (await currentBoot.api.get(`/api/managed/sessions/${codexSessionId}`)).json;
        updateCodexStoreEntry(codexFinalSnap, codexFinalSnap?.session?.execution ?? 'settled');
      }

      const codexNativeId = codexFinalSnap?.session?.nativeId ?? null;
      const codexText = extractAssistantText(codexFinalSnap);
      checks.codexSingleDelivery = evaluateSingleDeliveryEvidence({
        text: codexText,
        marker: codexMarker,
        checkNumberedLines: true,
      });
      const codexSendActions = (codexFinalSnap?.actions || []).filter((a) => a.kind === 'send');
      checks.codexPostRestartStop = {
        ...evaluatePostRestartStopEvidence({
          sawRunningAfterReattach,
          stopRequested,
          finalExecution: codexFinalSnap?.session?.execution ?? null,
          textLengthAtSettle,
          textLengthAfterWait,
          actionCount: codexSendActions.length,
          inconclusive: codexInconclusive,
        }),
        sameHostBoot3,
        totalActions: (codexFinalSnap?.actions || []).length,
        nativeId: codexNativeId,
      };
      const postIdleStatus = (await currentBoot.api.get('/api/native-hosts/status')).json;
      const postIdleHostedSessions = postIdleStatus?.runtimeHost?.hostedSessionCount ?? 0;
      const postIdleExpectedRouting = postIdleHostedSessions > 0 ? 'live-out-of-process-host' : 'ready-out-of-process-host';
      checks.postTurnIdleStatus = {
        ok: postIdleStatus?.runtimeHost?.activeTurnCount === 0
          && postIdleStatus?.runtimeHost?.routing === postIdleExpectedRouting,
        routing: postIdleStatus?.runtimeHost?.routing ?? null,
        hostedSessionCount: postIdleHostedSessions,
        activeTurnCount: postIdleStatus?.runtimeHost?.activeTurnCount ?? null,
      };

      if (!checks.codexSingleDelivery.ok) stepFailures.push(`Codex single delivery failed: ${checks.codexSingleDelivery.reason}`);
      if (!checks.codexPostRestartStop.ok || (!codexInconclusive && !sameHostBoot3)) stepFailures.push(`Codex post-restart Stop failed: ${checks.codexPostRestartStop.reason}`);
      if (!checks.postTurnIdleStatus.ok) stepFailures.push(`Post-turn idle status mismatch: ${JSON.stringify(checks.postTurnIdleStatus)}`);
    }

    // Item 4: Snapshot ALL boot trees, host trees (Boot 1/2/3), provider CLIs, and temp-data command lines before Full Quit!
    await recordHostDescriptors('pre-full-quit');
    await snapshotAndCheckCap('Pre-Full-Quit');

    // --- Clean Full Quit (NO -PreserveHosts) ---
    const fullQuit = await runQuitAppAsync({
      pid: currentBoot.mainPid,
      appExe: opts.appExe,
      port: opts.port,
      dataDir,
      preserveHosts: false,
      waitSeconds: 45,
      timeoutMs: remainingHardBudgetMs(70_000),
      signal: stopController.signal,
      activeChildren: activeHelperChildren,
    });

    // Item 4: Wait long enough (bounded poll up to 15s) for hosts still shutting down, verifying EVERY tracked
    // { pid, creationTime } AND any process naming temp dataDir/safeRoot is gone, plus zero leftover *.key files.
    const nhDir = path.join(dataDir, 'native-hosts');
    const quitSettleStartedAt = Date.now();
    const quitSettleDeadline = quitSettleStartedAt + Math.min(DEFAULT_QUIT_SETTLE_TIMEOUT_MS, remainingHardBudgetMs(DEFAULT_QUIT_SETTLE_TIMEOUT_MS));
    let aliveSurvivors = [];
    let leftoverKeyFiles = [];
    while (true) {
      const snap = await inspectPidsAndCmdlinesAsync({
        pids: [...trackedProcesses.keys()],
        roots: [...knownRoots.entries()].map(([pid, creationTime]) => ({ pid, creationTime })),
        appExe: opts.appExe,
        dataDir,
        safeRoot,
        excludePids: activeHelperPids(),
        ...psOpts(8_000),
      });
      pruneAgainstLiveMap(snap.byPid);
      for (const extra of snap.cmdlineMatches) {
        trackProcess(extra, 'post-quit-cmdline');
      }
      aliveSurvivors = [...trackedProcesses.values()].filter((entry) => {
        const live = snap.byPid.get(entry.pid) ?? null;
        return shouldKillVerifiedProcess({ expectedPid: entry.pid, expectedCreationTime: entry.creationTime, liveProcess: live }).kill;
      });
      leftoverKeyFiles = fs.existsSync(nhDir)
        ? fs.readdirSync(nhDir).filter((f) => f.endsWith('.key')).sort()
        : [];
      if (aliveSurvivors.length === 0 && leftoverKeyFiles.length === 0) break;
      if (Date.now() >= quitSettleDeadline) break;
      await sleep(500, stopController.signal);
    }
    const quitSettleMs = Date.now() - quitSettleStartedAt;

    const orphanPids = aliveSurvivors.map((s) => s.pid);
    let orphanKillRemaining = [];
    if (aliveSurvivors.length > 0) {
      const sweep = await verifyAndKillEntriesAsync(aliveSurvivors, {
        appExe: opts.appExe,
        dataDir,
        safeRoot,
        excludePids: activeHelperPids(),
        timeoutMs: 8_000,
      });
      orphanKillRemaining = sweep.remaining;
      for (const pid of [...sweep.killed, ...sweep.alreadyGone]) dropProcess(pid);
      for (const r of sweep.pidReusedSkipped) dropProcess(r.pid);
    }

    checks.cleanFullQuit = {
      ...evaluateCleanQuitEvidence({
        quitExitCode: fullQuit.code,
        quitResult: fullQuit.result?.result ?? null,
        orphanPids,
        leftoverKeyFiles,
      }),
      quitExitCode: fullQuit.code,
      quitResult: fullQuit.result?.result ?? null,
      quitSettleMs,
      orphanPids,
      orphans: aliveSurvivors.map((s) => ({ pid: s.pid, name: s.name, role: s.role })),
      leftoverKeyFiles,
    };
    if (!checks.cleanFullQuit.ok) stepFailures.push(checks.cleanFullQuit.reason);

    // Read-only Codex native index thread count (live runs only, when Codex ran, before temp cleanup removes projectDir).
    if (!opts.standIn && claudeProofPassed && opts.maxTurns >= 2) {
      codexIndexCheck = inspectCodexIndexThreadsForProject(projectDir);
      if (codexIndexCheck.available && !codexIndexCheck.exactlyOne) {
        stepFailures.push(`Codex native index reported ${codexIndexCheck.threadCount} threads for temp project (expected 1).`);
      }
    }
    checks.codexIndexCheck = codexIndexCheck;

    let cleanup = { cleaned: false };
    let preservedStateFile = null;
    if (orphanKillRemaining.length === 0) {
      if (stateFilePath) {
        try { fs.rmSync(stateFilePath, { force: true }); } catch { /* ignore */ }
      }
      cleanup = cleanupTemp();
    } else {
      persistRunState();
      preservedStateFile = stateFilePath;
    }

    const ok = stepFailures.length === 0
      && unexpectedRequests.length === 0
      && checks.isolatedEnv.ok
      && checks.boot1Status.ok
      && checks.boot1ActiveTurnStatus.ok
      && (!opts.standIn || (checks.standinClaudeBinary?.ok === true && checks.standinCodexBinary?.ok === true))
      && checks.detach1.ok
      && checks.claudeApprovalReopen.ok
      && checks.claudeTurn1Settled.ok
      && checks.codexSingleDelivery.ok
      && checks.codexPostRestartStop.ok
      && checks.postTurnIdleStatus.ok
      && checks.cleanFullQuit.ok;

    const otherNonCodexFailures = Boolean(
      unexpectedRequests.length > 0
      || !checks.cleanFullQuit.ok
      || !checks.postTurnIdleStatus.ok
      || (checks.detach2 && !checks.detach2.ok)
      || (checks.boot2CodexActiveStatus && !checks.boot2CodexActiveStatus.ok)
      || (opts.standIn && checks.standinCodexBinary && !checks.standinCodexBinary.ok)
      || (checks.codexSingleDelivery && !checks.codexSingleDelivery.skipped && !checks.codexSingleDelivery.ok)
      || (codexIndexCheck.available && !codexIndexCheck.exactlyOne),
    );
    const status = computeOverallTrialStatus({
      ok,
      claudeProofPassed,
      codexInconclusive,
      otherNonCodexFailures,
    });

    const receipt = {
      check: CHECK_ID,
      mode: opts.standIn ? 'stand-in' : 'live',
      ok,
      status,
      runId,
      buildIdShort: manifest.buildId.slice(0, 12),
      stampShort: manifest.stamp.slice(0, 12),
      port: opts.port,
      models,
      timings,
      turnsUsed: turnBudget.getStats().turnsUsed,
      maxTurns: opts.maxTurns,
      peakProcessCount,
      maxProcesses: opts.maxProcesses,
      strippedEnvVarNames,
      checks,
      unexpectedRequests,
      failures: stepFailures,
      leftInProviderStore,
      ...(preservedStateFile ? { abortStateFile: preservedStateFile, abortCommand: `node ${SCRIPT_REL} --abort "${preservedStateFile}"` } : {}),
      tempCleanup: { cleaned: Boolean(cleanup.cleaned), kept: Boolean(opts.keepTemp || preservedStateFile) },
      secretScan: { passed: true },
    };

    assertNoSecretsInReport(receipt, { forbiddenLiterals: extraSecrets });
    if (opts.keepTemp && safeRoot && fs.existsSync(safeRoot)) {
      fs.writeFileSync(path.join(safeRoot, 'LIVE_CHECK_C1_RECEIPT.json'), JSON.stringify(receipt, null, 2), 'utf8');
    }
    return { receipt, extraSecrets };
  } catch (err) {
    if (hardStopped) {
      // triggerEmergencyStop owns cleanup, scanned receipt emission, and process.exit(exitCode).
      return await new Promise(() => {});
    }
    const killSummary = await verifyAndKillEntriesAsync([...trackedProcesses.values()], {
      appExe: opts.appExe,
      dataDir,
      safeRoot,
      excludePids: activeHelperPids(),
      timeoutMs: 8_000,
    }).catch(() => ({
      killed: [],
      alreadyGone: [],
      pidReusedSkipped: [],
      remaining: [...trackedProcesses.values()],
    }));
    for (const pid of [...killSummary.killed, ...killSummary.alreadyGone]) trackedProcesses.delete(pid);
    for (const r of killSummary.pidReusedSkipped) trackedProcesses.delete(r.pid);

    let cleanup = { cleaned: false };
    let preservedStateFile = null;
    if (killSummary.remaining.length === 0) {
      if (stateFilePath) {
        try { fs.rmSync(stateFilePath, { force: true }); } catch { /* ignore */ }
      }
      cleanup = cleanupTemp();
    } else {
      persistRunState();
      preservedStateFile = stateFilePath || null;
    }

    const failureReceipt = {
      check: CHECK_ID,
      mode: opts.standIn ? 'stand-in' : 'live',
      ok: false,
      status: 'FAIL',
      runId,
      buildIdShort: manifestBuildIdShort,
      stampShort: manifestStampShort,
      port: opts.port,
      models,
      timings,
      errorCode: err?.code ?? 'RUN_ERROR',
      error: err instanceof Error ? err.message : String(err),
      turnsUsed: turnBudget.getStats().turnsUsed,
      maxTurns: opts.maxTurns,
      peakProcessCount,
      maxProcesses: opts.maxProcesses,
      strippedEnvVarNames,
      checks,
      unexpectedRequests,
      failures: [...stepFailures, err instanceof Error ? err.message : String(err)],
      leftInProviderStore,
      killSummary: {
        killedCount: killSummary.killed.length,
        alreadyGoneCount: killSummary.alreadyGone.length,
        pidReusedSkippedCount: killSummary.pidReusedSkipped.length,
        remainingCount: killSummary.remaining.length,
      },
      ...(preservedStateFile ? { abortStateFile: preservedStateFile, abortCommand: `node ${SCRIPT_REL} --abort "${preservedStateFile}"` } : {}),
      tempCleanup: { cleaned: Boolean(cleanup.cleaned), kept: Boolean(opts.keepTemp || preservedStateFile) },
      secretScan: { passed: true },
    };
    return { receipt: failureReceipt, extraSecrets };
  } finally {
    if (hardTimer) clearTimeout(hardTimer);
    process.removeListener('SIGINT', onSigInt);
    process.removeListener('SIGTERM', onSigTerm);
    process.removeListener('SIGHUP', onSigHup);
    process.removeListener('SIGBREAK', onSigBreak);
  }
}

async function main() {
  let opts;
  try {
    opts = parseArgs(process.argv.slice(2));
  } catch (err) {
    emitScannedReceipt({
      check: CHECK_ID,
      ok: false,
      status: 'FAIL',
      errorCode: 'INVALID_ARGS',
      error: err instanceof Error ? err.message : String(err),
      secretScan: { passed: true },
    }, { stream: 'stderr' });
    process.exit(1);
  }

  if (opts.help || opts.dryRun) {
    const plan = buildDryRunPlan(opts);
    emitScannedReceipt(plan, { stream: 'stdout' });
    process.exit(0);
  }

  if (opts.checkWiring) {
    const res = runWiringCheck(opts);
    emitScannedReceipt(res, { stream: 'stdout' });
    process.exit(res.ok ? 0 : 1);
  }

  if (opts.abort) {
    try {
      const abortReceipt = await executeAbort(opts);
      emitScannedReceipt(abortReceipt, { stream: 'stdout' });
      process.exit(abortReceipt.ok ? 0 : 1);
    } catch (err) {
      emitScannedReceipt({
        check: CHECK_ID,
        mode: 'abort',
        ok: false,
        status: 'FAIL',
        errorCode: 'ABORT_ERROR',
        error: err instanceof Error ? err.message : String(err),
        secretScan: { passed: true },
      }, { stream: 'stdout' });
      process.exit(1);
    }
  }

  if (!opts.standIn && !opts.authorized) {
    emitScannedReceipt({
      check: CHECK_ID,
      ok: false,
      status: 'REFUSED',
      reason: `Rule 2: live provider turns require explicit authorization (${APPROVAL_FLAG}). Use --dry-run, --check-wiring, --abort, or --stand-in without authorization.`,
      secretScan: { passed: true },
    }, { stream: 'stderr' });
    process.exit(2);
  }

  const { receipt, extraSecrets } = await executeC1RestartTrial(opts);
  emitScannedReceipt(receipt, { forbiddenLiterals: extraSecrets, stream: 'stdout' });
  process.exit(receipt.ok ? 0 : 1);
}

if (isDirectRun(import.meta.url)) {
  void main();
}
