import { execFile, execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Verified process identity (Amendment 10): PID plus OS process creation time (and optional canonical
 * executable path), used everywhere in headless host executable and task custody so reused PIDs are NEVER signaled.
 */
export interface VerifiedTaskProcessIdentity {
  readonly pid: number;
  readonly creationTime: string;
  readonly executable?: string;
  readonly verified: boolean;
}

export interface TaskProcessSnapshot {
  readonly creationTime?: string;
  readonly executable?: string;
}

export type TaskProcessVerificationState =
  | 'alive_verified'
  | 'exited'
  | 'pid_reused'
  | 'unverifiable';

export interface TaskProcessInspector {
  readonly isPidAlive: (pid: number) => boolean;
  readonly readCreationTime: (pid: number) => string | undefined;
  readonly readExecutable?: (pid: number) => string | undefined;
  readonly readIdentity?: (pid: number) => TaskProcessSnapshot | undefined;
  readonly readIdentityAsync?: (pid: number) => Promise<TaskProcessSnapshot | undefined>;
  readonly readCreationTimeAsync?: (pid: number) => Promise<string | undefined>;
  readonly sendSignal: (pid: number, signal: NodeJS.Signals) => void;
}

export interface TerminateVerifiedTaskResult {
  readonly terminated: boolean;
  readonly identityVerified: boolean;
  readonly reason: 'killed_verified' | 'already_exited' | 'pid_reused' | 'unverifiable_identity' | 'signal_failed' | 'timeout';
}

export interface TerminateVerifiedTaskOptions {
  readonly inspector?: TaskProcessInspector;
  readonly graceMs?: number;
  readonly pollIntervalMs?: number;
}

export function isTaskPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
    return code === 'EPERM';
  }
}

function canonicalizeExecutablePath(exePath: string): string {
  const trimmed = exePath.trim();
  if (!trimmed) return '';
  let resolved = trimmed;
  try {
    resolved = fs.realpathSync(trimmed);
  } catch {
    resolved = path.isAbsolute(trimmed) ? path.resolve(trimmed) : trimmed;
  }
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function sameTaskExecutable(a: string, b: string): boolean {
  const ca = canonicalizeExecutablePath(a);
  const cb = canonicalizeExecutablePath(b);
  return Boolean(ca && cb && ca === cb);
}

export function readTaskProcessSnapshot(pid: number): TaskProcessSnapshot | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (process.platform === 'linux') {
    let creationTime: string | undefined;
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rparen = stat.lastIndexOf(')');
      if (rparen !== -1) {
        const fields = stat.slice(rparen + 2).trim().split(/\s+/);
        const startTicks = fields[19];
        if (startTicks && /^\d+$/.test(startTicks)) creationTime = `linux:${startTicks}`;
      }
    } catch {
      return undefined;
    }
    if (!creationTime) return undefined;
    let executable: string | undefined;
    try {
      executable = fs.readlinkSync(`/proc/${pid}/exe`) || undefined;
    } catch {
      executable = undefined;
    }
    return { creationTime, ...(executable ? { executable } : {}) };
  }

  if (process.platform === 'win32') {
    try {
      const powershell = path.join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      );
      const output = execFileSync(
        powershell,
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$p = Get-Process -Id ${pid} -ErrorAction Stop; $t = $p.StartTime.ToUniversalTime().ToString('o'); $e = ''; try { if ($p.Path) { $e = $p.Path } } catch {}; Write-Output ($t + '|' + $e)`,
        ],
        {
          encoding: 'utf8',
          windowsHide: true,
          timeout: 3000,
          maxBuffer: 4096,
          stdio: ['ignore', 'pipe', 'pipe'],
        },
      ).trim();
      if (!output) return undefined;
      const sep = output.indexOf('|');
      const creationTime = (sep === -1 ? output : output.slice(0, sep)).trim();
      const executable = (sep === -1 ? '' : output.slice(sep + 1)).trim();
      if (!creationTime) return undefined;
      return { creationTime, ...(executable ? { executable } : {}) };
    } catch {
      return undefined;
    }
  }

  try {
    const creationTime = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
      encoding: 'utf8',
      timeout: 3000,
      maxBuffer: 4096,
      stdio: ['ignore', 'pipe', 'pipe'],
    }).trim();
    if (!creationTime) return undefined;
    let executable: string | undefined;
    try {
      executable = execFileSync('ps', ['-p', String(pid), '-o', 'comm='], {
        encoding: 'utf8',
        timeout: 3000,
        maxBuffer: 4096,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim() || undefined;
    } catch {
      executable = undefined;
    }
    return { creationTime, ...(executable ? { executable } : {}) };
  } catch {
    return undefined;
  }
}

function execFileAsync(
  file: string,
  args: readonly string[],
  options: { readonly timeout: number; readonly maxBuffer: number; readonly windowsHide?: boolean },
): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    execFile(
      file,
      [...args],
      {
        encoding: 'utf8',
        windowsHide: options.windowsHide,
        timeout: options.timeout,
        maxBuffer: options.maxBuffer,
      },
      (err, stdout) => {
        if (err) {
          reject(err);
          return;
        }
        resolve(typeof stdout === 'string' ? stdout : String(stdout));
      },
    );
  });
}

export async function readTaskProcessSnapshotAsync(pid: number): Promise<TaskProcessSnapshot | undefined> {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (process.platform === 'linux') {
    let creationTime: string | undefined;
    try {
      const stat = await fs.promises.readFile(`/proc/${pid}/stat`, 'utf8');
      const rparen = stat.lastIndexOf(')');
      if (rparen !== -1) {
        const fields = stat.slice(rparen + 2).trim().split(/\s+/);
        const startTicks = fields[19];
        if (startTicks && /^\d+$/.test(startTicks)) creationTime = `linux:${startTicks}`;
      }
    } catch {
      return undefined;
    }
    if (!creationTime) return undefined;
    let executable: string | undefined;
    try {
      executable = (await fs.promises.readlink(`/proc/${pid}/exe`)) || undefined;
    } catch {
      executable = undefined;
    }
    return { creationTime, ...(executable ? { executable } : {}) };
  }

  if (process.platform === 'win32') {
    try {
      const powershell = path.join(
        process.env.SystemRoot ?? 'C:\\Windows',
        'System32',
        'WindowsPowerShell',
        'v1.0',
        'powershell.exe',
      );
      const output = (await execFileAsync(
        powershell,
        [
          '-NoLogo',
          '-NoProfile',
          '-NonInteractive',
          '-Command',
          `$p = Get-Process -Id ${pid} -ErrorAction Stop; $t = $p.StartTime.ToUniversalTime().ToString('o'); $e = ''; try { if ($p.Path) { $e = $p.Path } } catch {}; Write-Output ($t + '|' + $e)`,
        ],
        {
          windowsHide: true,
          timeout: 3000,
          maxBuffer: 4096,
        },
      )).trim();
      if (!output) return undefined;
      const sep = output.indexOf('|');
      const creationTime = (sep === -1 ? output : output.slice(0, sep)).trim();
      const executable = (sep === -1 ? '' : output.slice(sep + 1)).trim();
      if (!creationTime) return undefined;
      return { creationTime, ...(executable ? { executable } : {}) };
    } catch {
      return undefined;
    }
  }

  try {
    const creationTime = (await execFileAsync('ps', ['-p', String(pid), '-o', 'lstart='], {
      timeout: 3000,
      maxBuffer: 4096,
    })).trim();
    if (!creationTime) return undefined;
    let executable: string | undefined;
    try {
      executable = (await execFileAsync('ps', ['-p', String(pid), '-o', 'comm='], {
        timeout: 3000,
        maxBuffer: 4096,
      })).trim() || undefined;
    } catch {
      executable = undefined;
    }
    return { creationTime, ...(executable ? { executable } : {}) };
  } catch {
    return undefined;
  }
}

export function readTaskProcessCreationTime(pid: number): string | undefined {
  return readTaskProcessSnapshot(pid)?.creationTime;
}

export function readTaskProcessExecutable(pid: number): string | undefined {
  return readTaskProcessSnapshot(pid)?.executable;
}

export const DEFAULT_TASK_PROCESS_INSPECTOR: TaskProcessInspector = {
  isPidAlive: isTaskPidAlive,
  readCreationTime: readTaskProcessCreationTime,
  readExecutable: readTaskProcessExecutable,
  readIdentity: readTaskProcessSnapshot,
  readIdentityAsync: readTaskProcessSnapshotAsync,
  sendSignal: (pid, signal) => {
    process.kill(pid, signal);
  },
};

function inspectSnapshot(pid: number, inspector: TaskProcessInspector): TaskProcessSnapshot {
  try {
    if (inspector.readIdentity) {
      const snap = inspector.readIdentity(pid);
      if (snap) return snap;
      return {};
    }
    const creationTime = inspector.readCreationTime(pid);
    const executable = inspector.readExecutable?.(pid);
    return {
      ...(creationTime ? { creationTime } : {}),
      ...(executable ? { executable } : {}),
    };
  } catch {
    return {};
  }
}

async function inspectSnapshotAsync(pid: number, inspector: TaskProcessInspector): Promise<TaskProcessSnapshot> {
  try {
    if (inspector.readIdentityAsync) {
      const snap = await inspector.readIdentityAsync(pid);
      if (snap) return snap;
      return {};
    }
    if (inspector.readCreationTimeAsync) {
      const creationTime = await inspector.readCreationTimeAsync(pid);
      const executable = inspector.readExecutable?.(pid);
      return {
        ...(creationTime ? { creationTime } : {}),
        ...(executable ? { executable } : {}),
      };
    }
    return inspectSnapshot(pid, inspector);
  } catch {
    return {};
  }
}

export function captureTaskProcessIdentity(
  pid: number,
  inspector: TaskProcessInspector = DEFAULT_TASK_PROCESS_INSPECTOR,
  expectedExecutable?: string,
): VerifiedTaskProcessIdentity {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { pid, creationTime: '', verified: false };
  }
  const snap = inspectSnapshot(pid, inspector);
  const creationTime = snap.creationTime;
  if (!creationTime) {
    return { pid, creationTime: '', verified: false };
  }
  const executable = snap.executable || expectedExecutable;
  return {
    pid,
    creationTime,
    ...(executable ? { executable } : {}),
    verified: true,
  };
}

export async function captureTaskProcessIdentityAsync(
  pid: number,
  inspector: TaskProcessInspector = DEFAULT_TASK_PROCESS_INSPECTOR,
  expectedExecutable?: string,
): Promise<VerifiedTaskProcessIdentity> {
  if (!Number.isInteger(pid) || pid <= 0) {
    return { pid, creationTime: '', verified: false };
  }
  const snap = await inspectSnapshotAsync(pid, inspector);
  const creationTime = snap.creationTime;
  if (!creationTime) {
    return { pid, creationTime: '', verified: false };
  }
  const executable = snap.executable || expectedExecutable;
  return {
    pid,
    creationTime,
    ...(executable ? { executable } : {}),
    verified: true,
  };
}

export function verifyTaskProcessIdentity(
  identity: VerifiedTaskProcessIdentity,
  inspector: TaskProcessInspector = DEFAULT_TASK_PROCESS_INSPECTOR,
): TaskProcessVerificationState {
  if (!Number.isInteger(identity.pid) || identity.pid <= 0) return 'unverifiable';
  if (!inspector.isPidAlive(identity.pid)) return 'exited';
  if (!identity.verified || !identity.creationTime) return 'unverifiable';
  const actual = inspectSnapshot(identity.pid, inspector);
  if (!actual.creationTime) {
    return inspector.isPidAlive(identity.pid) ? 'unverifiable' : 'exited';
  }
  if (actual.creationTime !== identity.creationTime) {
    return 'pid_reused';
  }
  if (identity.executable && actual.executable && !sameTaskExecutable(actual.executable, identity.executable)) {
    return 'pid_reused';
  }
  return 'alive_verified';
}

export async function verifyTaskProcessIdentityAsync(
  identity: VerifiedTaskProcessIdentity,
  inspector: TaskProcessInspector = DEFAULT_TASK_PROCESS_INSPECTOR,
): Promise<TaskProcessVerificationState> {
  if (!Number.isInteger(identity.pid) || identity.pid <= 0) return 'unverifiable';
  if (!inspector.isPidAlive(identity.pid)) return 'exited';
  if (!identity.verified || !identity.creationTime) return 'unverifiable';
  const actual = await inspectSnapshotAsync(identity.pid, inspector);
  if (!actual.creationTime) {
    return inspector.isPidAlive(identity.pid) ? 'unverifiable' : 'exited';
  }
  if (actual.creationTime !== identity.creationTime) {
    return 'pid_reused';
  }
  if (identity.executable && actual.executable && !sameTaskExecutable(actual.executable, identity.executable)) {
    return 'pid_reused';
  }
  return 'alive_verified';
}

function sleepMs(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Verifies PID + creation time before signaling a task process (Amendment 10).
 * Uses async process inspection when available (zero execFileSync on HTTP request paths) and
 * refuses to signal if the PID was reused or cannot be verified against its recorded creation time.
 */
export async function terminateVerifiedTaskProcess(
  identity: VerifiedTaskProcessIdentity,
  options: TerminateVerifiedTaskOptions = {},
): Promise<TerminateVerifiedTaskResult> {
  const inspector = options.inspector ?? DEFAULT_TASK_PROCESS_INSPECTOR;
  const graceMs = options.graceMs ?? 1500;
  const pollIntervalMs = Math.max(10, options.pollIntervalMs ?? 25);

  const initialState = await verifyTaskProcessIdentityAsync(identity, inspector);
  if (initialState === 'exited') {
    return { terminated: true, identityVerified: true, reason: 'already_exited' };
  }
  if (initialState === 'pid_reused') {
    return { terminated: false, identityVerified: false, reason: 'pid_reused' };
  }
  if (initialState === 'unverifiable') {
    return { terminated: false, identityVerified: false, reason: 'unverifiable_identity' };
  }

  try {
    inspector.sendSignal(identity.pid, 'SIGTERM');
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
    if (code === 'ESRCH') {
      return { terminated: true, identityVerified: true, reason: 'already_exited' };
    }
    return { terminated: false, identityVerified: true, reason: 'signal_failed' };
  }

  const deadline = Date.now() + graceMs;
  while (Date.now() < deadline) {
    const state = await verifyTaskProcessIdentityAsync(identity, inspector);
    if (state === 'exited' || state === 'pid_reused') {
      return { terminated: true, identityVerified: true, reason: 'killed_verified' };
    }
    await sleepMs(pollIntervalMs);
  }

  const beforeForce = await verifyTaskProcessIdentityAsync(identity, inspector);
  if (beforeForce === 'exited' || beforeForce === 'pid_reused') {
    return { terminated: true, identityVerified: true, reason: 'killed_verified' };
  }
  if (beforeForce !== 'alive_verified') {
    return { terminated: false, identityVerified: false, reason: 'unverifiable_identity' };
  }

  try {
    inspector.sendSignal(identity.pid, 'SIGKILL');
  } catch (err) {
    const code = err && typeof err === 'object' && 'code' in err ? (err as { code?: unknown }).code : undefined;
    if (code === 'ESRCH') {
      return { terminated: true, identityVerified: true, reason: 'killed_verified' };
    }
    return { terminated: false, identityVerified: true, reason: 'signal_failed' };
  }

  const hardDeadline = Date.now() + Math.min(1000, graceMs);
  while (Date.now() < hardDeadline) {
    const state = await verifyTaskProcessIdentityAsync(identity, inspector);
    if (state === 'exited' || state === 'pid_reused') {
      return { terminated: true, identityVerified: true, reason: 'killed_verified' };
    }
    await sleepMs(pollIntervalMs);
  }

  const finalState = await verifyTaskProcessIdentityAsync(identity, inspector);
  if (finalState === 'exited' || finalState === 'pid_reused') {
    return { terminated: true, identityVerified: true, reason: 'killed_verified' };
  }
  return { terminated: false, identityVerified: true, reason: 'timeout' };
}
