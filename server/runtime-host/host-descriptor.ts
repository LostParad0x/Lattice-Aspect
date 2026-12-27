import { execFile, execFileSync, spawn as nodeSpawn, type ChildProcess } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { z } from 'zod';
import type { OwnedProcessIdentity } from '../../shared/unified.js';
import type { ProcessHost } from '../process/contract.js';
import { inspectOnce, type ProcessObservation } from '../agents/managed/windows-process-inspect.js';

const HOST_DESC_MODULE_DIR = path.dirname(fileURLToPath(import.meta.url));
const HOST_DESC_REPO_ROOT = path.resolve(HOST_DESC_MODULE_DIR, '../..');
const HOST_DESC_COMPILED_REPO_ROOT = path.resolve(HOST_DESC_MODULE_DIR, '../../../..');

const SYSTEM_SID = 'S-1-5-18';
const ADMINISTRATORS_SID = 'S-1-5-32-544';
const SID_RE = /^S-1-\d+(?:-\d+)+$/;
const CREATED_AT_NS_RE = /^[1-9]\d{0,19}$/;
const BUILD_ID_HEX_RE = /^[0-9a-f]{64}$/;
const WINDOWS_TO_UNIX_EPOCH_100NS = 116_444_736_000_000_000n;

/**
 * Resolves the build identity of this running module (mirroring `server/collab/engine/build.ts`):
 * - From `dist/server/server/<subpath>`: reads `<dist>/build-manifest.json` (<= 2 MiB, strips BOM)
 *   and returns its 64-hex `buildId`, or `'unknown'` if missing/unreadable/invalid.
 * - From checkout `.ts` source (`npm run dev`, Vitest): returns `'source'`.
 */
export function resolveCurrentHostBuildId(moduleDir: string = HOST_DESC_MODULE_DIR): string {
  let cursor = path.resolve(moduleDir);
  let distRoot: string | undefined;
  for (let i = 0; i < 6; i += 1) {
    const parent = path.dirname(cursor);
    const grand = path.dirname(parent);
    if (
      path.basename(cursor) === 'server'
      && path.basename(parent) === 'server'
      && path.basename(grand) === 'dist'
    ) {
      distRoot = grand;
      break;
    }
    if (parent === cursor) break;
    cursor = parent;
  }
  if (!distRoot) return 'source';
  try {
    const file = path.join(distRoot, 'build-manifest.json');
    if (fs.statSync(file).size > 2 * 1024 * 1024) return 'unknown';
    const text = fs.readFileSync(file, 'utf8');
    const parsed = JSON.parse(text.charCodeAt(0) === 0xfeff ? text.slice(1) : text) as {
      manifestVersion?: unknown;
      buildId?: unknown;
    };
    return parsed
      && parsed.manifestVersion === 1
      && typeof parsed.buildId === 'string'
      && BUILD_ID_HEX_RE.test(parsed.buildId)
      ? parsed.buildId
      : 'unknown';
  } catch {
    return 'unknown';
  }
}

/**
 * Compares a host's build id against the service's expected build id.
 * Missing or `'unknown'` build ids are never considered compatible.
 */
export function areHostBuildsCompatible(
  hostBuildId: string | undefined,
  expectedBuildId: string | undefined,
): boolean {
  if (!hostBuildId || !expectedBuildId) return false;
  if (hostBuildId === 'unknown' || expectedBuildId === 'unknown') return false;
  return hostBuildId === expectedBuildId;
}

/** Converts Win32 raw FILETIME 100ns ticks (since 1601) to Unix epoch nanoseconds matching Rust broker `createdAtNs`. */
export function filetimeTicksToUnixNs(rawTicks: string | undefined): string | undefined {
  if (!rawTicks || !/^\d{1,20}$/.test(rawTicks)) return undefined;
  try {
    const raw = BigInt(rawTicks);
    if (raw <= WINDOWS_TO_UNIX_EPOCH_100NS) return undefined;
    return ((raw - WINDOWS_TO_UNIX_EPOCH_100NS) * 100n).toString();
  } catch {
    return undefined;
  }
}

let cachedWindowsSid: string | undefined;
const protectedDirs = new Set<string>();

function windowsSystemTool(name: string): string {
  return path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', name);
}

/** Reads this account's SID via absolute `whoami.exe` once per process (never localized names). */
export function currentWindowsUserSid(): string | undefined {
  if (process.platform !== 'win32') return undefined;
  if (cachedWindowsSid !== undefined) return cachedWindowsSid || undefined;
  try {
    const out = execFileSync(windowsSystemTool('whoami.exe'), ['/user', '/fo', 'csv', '/nh'], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      timeout: 10_000,
      windowsHide: true,
    });
    const found = /"(S-1-\d+(?:-\d+)+)"\s*$/m.exec(out.trim())?.[1];
    cachedWindowsSid = found && SID_RE.test(found) ? found : '';
  } catch {
    cachedWindowsSid = '';
  }
  return cachedWindowsSid || undefined;
}

export function protectOwnerOnlyWindowsDir(dir: string): void {
  if (process.platform !== 'win32') return;
  const key = canonicalDir(dir);
  if (protectedDirs.has(key)) return;
  const sid = currentWindowsUserSid();
  if (!sid) {
    throw new Error('Could not read current Windows account SID to apply owner-only ACL on native-hosts directory.');
  }
  execFileSync(
    windowsSystemTool('icacls.exe'),
    [dir, '/inheritance:r', '/grant:r', `*${sid}:(OI)(CI)F`, `*${SYSTEM_SID}:(OI)(CI)F`, `*${ADMINISTRATORS_SID}:(OI)(CI)F`],
    { stdio: 'pipe', timeout: 15_000, windowsHide: true },
  );
  protectedDirs.add(key);
}

export function protectOwnerOnlyWindowsFile(filePath: string): void {
  if (process.platform !== 'win32') return;
  const sid = currentWindowsUserSid();
  if (!sid) {
    throw new Error('Could not read current Windows account SID to apply owner-only ACL on host attach descriptor.');
  }
  execFileSync(
    windowsSystemTool('icacls.exe'),
    [filePath, '/inheritance:r', '/grant:r', `*${sid}:F`, `*${SYSTEM_SID}:F`, `*${ADMINISTRATORS_SID}:F`],
    { stdio: 'pipe', timeout: 15_000, windowsHide: true },
  );
}

async function observeWindowsProcess(
  pid: number,
  expected?: OwnedProcessIdentity,
  end = false,
): Promise<ProcessObservation> {
  let inspectFn: ((targetPid: number, targetExpected?: OwnedProcessIdentity, targetEnd?: boolean) => Promise<ProcessObservation>) | undefined;
  try {
    const mod = await import('../agents/managed/windows-process.js');
    inspectFn = mod.inspectWindowsProcess;
  } catch {
    return inspectOnce(pid, expected, end);
  }
  return inspectFn(pid, expected, end);
}

/**
 * Owner-only host attach descriptor persistence for Checkpoint C1 service-restart survival.
 *
 * Security & custody invariants:
 * - Zero `electron` imports; strip-types-safe (no static `runtime-job.ts` import).
 * - Descriptor filenames end in `.key` (`runtime-host.key`, `terminal-host.key`) so BOTH
 *   `scripts/release.mjs` (`CREDENTIAL`) and `server/fs-watch/service.ts` (`FS_WATCH_SECRET_BASENAME_RE`)
 *   automatically exclude them from release snapshots and filesystem watcher events.
 * - On Windows, applies explicit owner-only `icacls.exe` grants by SID (`*<sid>:F`, SYSTEM, Administrators,
 *   `/inheritance:r`) to both the parent directory and the temp file before atomic rename, failing closed
 *   if ACL tightening cannot be applied.
 * - Never logged or exposed through HTTP status/overview endpoints.
 * - Windows reattach requires verified PID + creation time + expected own-runtime executable match
 *   (`inspectWindowsProcess`), blocking recycled-PID and forged-descriptor spoofing fail-closed.
 */

export const HOST_DESCRIPTOR_VERSION = 1 as const;
export const DEFAULT_HOST_ORPHAN_GRACE_MS = 120_000;
export const MIN_HOST_ORPHAN_GRACE_MS = 200;
export const MAX_HOST_ORPHAN_GRACE_MS = 600_000;

export type HostDescriptorKind = 'runtime-host' | 'terminal-host';

const NonEmptyTrimmed = z.string().trim().min(1);

export const PersistedHostDescriptorSchema = z.object({
  version: z.literal(HOST_DESCRIPTOR_VERSION),
  kind: z.enum(['runtime-host', 'terminal-host']),
  protocolVersion: z.number().int().min(1),
  buildId: NonEmptyTrimmed.optional(),
  dataDir: NonEmptyTrimmed,
  endpoint: NonEmptyTrimmed,
  authToken: z.string().min(32),
  hostPid: z.number().int().min(1),
  hostCreatedAt: NonEmptyTrimmed.optional(),
  hostCreatedAtNs: z.string().regex(CREATED_AT_NS_RE).optional(),
  hostExecutable: NonEmptyTrimmed.optional(),
  spawnedByPid: z.number().int().min(1).optional(),
  startedAt: NonEmptyTrimmed,
  orphanGraceMs: z.number().int().min(MIN_HOST_ORPHAN_GRACE_MS).max(MAX_HOST_ORPHAN_GRACE_MS),
}).strict();

export type PersistedHostDescriptor = z.infer<typeof PersistedHostDescriptorSchema>;

export function runtimeHostDescriptorPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'native-hosts', 'runtime-host.key');
}

export function terminalHostDescriptorPath(dataDir: string): string {
  return path.join(path.resolve(dataDir), 'native-hosts', 'terminal-host.key');
}

export function clampOrphanGraceMs(raw: number | undefined, fallback = DEFAULT_HOST_ORPHAN_GRACE_MS): number {
  if (raw === undefined || !Number.isFinite(raw)) return fallback;
  return Math.min(MAX_HOST_ORPHAN_GRACE_MS, Math.max(MIN_HOST_ORPHAN_GRACE_MS, Math.round(raw)));
}

export function canonicalDir(dir: string): string {
  let resolved: string;
  try {
    resolved = fs.realpathSync(dir);
  } catch {
    resolved = path.resolve(dir);
  }
  const trimmed = resolved.replace(/[\\/]+$/, '') || resolved;
  return process.platform === 'win32' ? trimmed.toLowerCase() : trimmed;
}

export function sameCanonicalExecutable(a: string, b: string): boolean {
  const norm = (p: string): string => {
    let resolved: string;
    try {
      resolved = fs.realpathSync.native ? fs.realpathSync.native(p) : fs.realpathSync(p);
    } catch {
      resolved = path.resolve(p);
    }
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  return norm(a) === norm(b);
}

export function isHostProcessAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return (err as NodeJS.ErrnoException).code === 'EPERM';
  }
}

export async function inspectProcessIdentity(
  pid: number,
  attached?: { host?: Pick<ProcessHost, 'health' | 'inspect'>; createdAtNs?: string; executable: string },
): Promise<{ readonly createdAt?: string; readonly executable?: string }> {
  if (process.platform !== 'win32' || !Number.isInteger(pid) || pid <= 0) {
    return {};
  }
  // The host that just attached this child can recheck its live image and
  // creation time after the handshake. Never persist the attach result alone.
  const { host, createdAtNs, executable } = attached ?? {};
  if (host && createdAtNs && executable && path.win32.isAbsolute(executable)) {
    try {
      const health = host.health();
      if (health.backend === 'rust-broker-5b' && health.ready && health.serviceVerified) {
        const expected = { pid, createdAtNs, executablePath: fs.realpathSync.native(executable) };
        const current = await host.inspect(expected);
        if (current.state === 'gone' || current.state === 'reused') return {};
        if (current.state === 'same') {
          const id = current.identity;
          if (!id || id.pid !== pid || id.createdAtNs !== createdAtNs || !/^[1-9]\d{18,19}$/.test(createdAtNs)
            || BigInt(createdAtNs) % 100n !== 0n || !path.win32.isAbsolute(id.executablePath)
            || !sameCanonicalExecutable(id.executablePath, expected.executablePath)) return {};
          return { createdAt: (BigInt(createdAtNs) / 100n + WINDOWS_TO_UNIX_EPOCH_100NS).toString(), executable: id.executablePath };
        }
      }
    } catch { /* No broker reading. Use the independent Windows check below. */ }
  }
  try {
    const obs = await observeWindowsProcess(pid);
    if (obs.state === 'same' && obs.identity) {
      if (createdAtNs && filetimeTicksToUnixNs(obs.identity.createdAt) !== createdAtNs) return {};
      if (executable && !sameCanonicalExecutable(obs.identity.executable, executable)) return {};
      return {
        createdAt: obs.identity.createdAt,
        executable: obs.identity.executable,
      };
    }
  } catch {
    // Fall through cleanly; callers decide fail-closed vs non-persistent behavior.
  }
  return {};
}

/** An exit can race the shutdown reply. A signal exit leaves exitCode null, and
 * killed only means a signal was sent. Neither case warrants guessing from a PID. */
export function hostChildExited(child: ChildProcess): boolean {
  return child.exitCode != null || child.signalCode != null;
}

export function waitForHostChildExit(child: ChildProcess, timeoutMs: number): Promise<void> {
  if (hostChildExited(child)) return Promise.resolve();
  return new Promise<void>((resolve) => {
    const done = () => {
      clearTimeout(timer);
      child.off('exit', done);
      resolve();
    };
    const timer = setTimeout(done, timeoutMs);
    timer.unref?.();
    child.once('exit', done);
  });
}

export async function waitForPidExit(pid: number, timeoutMs = 2_500): Promise<boolean> {
  if (!isHostProcessAlive(pid)) return true;
  const deadline = Date.now() + Math.max(50, timeoutMs);
  while (Date.now() < deadline) {
    await new Promise<void>((resolve) => {
      const t = setTimeout(resolve, 50);
      t.unref?.();
    });
    if (!isHostProcessAlive(pid)) return true;
  }
  return !isHostProcessAlive(pid);
}

/**
 * Terminates a previously verified host process using exact Win32 single-handle identity (PID + creation time +
 * canonical executable) on Windows, or SIGKILL on POSIX. Never performs a bare-PID kill on Windows.
 */
export async function terminateVerifiedHostProcess(
  identity: {
    readonly pid: number;
    readonly createdAt?: string;
    readonly executable?: string;
  } | undefined,
  timeoutMs = 2_000,
): Promise<boolean> {
  if (!identity || !Number.isInteger(identity.pid) || identity.pid <= 0) return true;
  if (!isHostProcessAlive(identity.pid)) return true;
  if (process.platform === 'win32') {
    if (!identity.createdAt || !identity.executable) {
      return false;
    }
    try {
      const obs = await observeWindowsProcess(
        identity.pid,
        {
          pid: identity.pid,
          createdAt: identity.createdAt,
          executable: identity.executable,
        },
        true,
      );
      if (obs.state === 'gone' || obs.state === 'reused') {
        return true;
      }
    } catch {
      // Fall through to liveness check.
    }
    return waitForPidExit(identity.pid, timeoutMs);
  }
  try {
    process.kill(identity.pid, 'SIGKILL');
  } catch {
    // Already exited or inaccessible.
  }
  return waitForPidExit(identity.pid, timeoutMs);
}

export function writeHostDescriptor(filePath: string, descriptor: PersistedHostDescriptor): void {
  const checked = PersistedHostDescriptorSchema.parse(descriptor);
  const dir = path.dirname(filePath);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
  if (process.platform === 'win32') {
    protectOwnerOnlyWindowsDir(dir);
  } else {
    try { fs.chmodSync(dir, 0o700); } catch { /* best effort */ }
  }
  const tmpPath = `${filePath}.tmp-${process.pid}-${crypto.randomBytes(6).toString('hex')}`;
  try {
    fs.writeFileSync(tmpPath, `${JSON.stringify(checked)}\n`, { encoding: 'utf8', mode: 0o600 });
    if (process.platform === 'win32') {
      protectOwnerOnlyWindowsFile(tmpPath);
    }
    fs.renameSync(tmpPath, filePath);
    if (process.platform !== 'win32') {
      try { fs.chmodSync(filePath, 0o600); } catch { /* best effort */ }
    }
  } catch (err) {
    try { fs.rmSync(tmpPath, { force: true }); } catch { /* ignore */ }
    throw err;
  }
}

export type VerifyHostDescriptorResult =
  | { readonly ok: true; readonly descriptor: PersistedHostDescriptor }
  | {
      readonly ok: false;
      readonly reason: string;
      readonly stale: boolean;
      readonly incompatible?: boolean;
      readonly descriptor?: PersistedHostDescriptor;
      readonly endpoint?: string;
    };

export async function readAndVerifyHostDescriptor(
  filePath: string,
  expected: {
    readonly kind: HostDescriptorKind;
    readonly protocolVersion: number;
    readonly expectedBuildId?: string;
    readonly dataDir: string;
    readonly expectedExecutable?: string;
    readonly processInspector?: (pid: number, expectedId?: OwnedProcessIdentity) => Promise<ProcessObservation>;
  },
): Promise<VerifyHostDescriptorResult> {
  if (!fs.existsSync(filePath)) {
    return { ok: false, reason: 'missing', stale: false };
  }
  let rawText: string;
  try {
    rawText = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    return { ok: false, reason: `unreadable: ${(err as Error).message}`, stale: true };
  }
  let rawJson: unknown;
  try {
    rawJson = JSON.parse(rawText);
  } catch {
    return { ok: false, reason: 'corrupt-json', stale: true };
  }
  const parsed = PersistedHostDescriptorSchema.safeParse(rawJson);
  if (!parsed.success) {
    return { ok: false, reason: 'schema-invalid', stale: true };
  }
  const desc = parsed.data;
  if (desc.kind !== expected.kind) {
    return { ok: false, reason: 'kind-mismatch', stale: true, endpoint: desc.endpoint };
  }
  if (canonicalDir(desc.dataDir) !== canonicalDir(expected.dataDir)) {
    return { ok: false, reason: 'datadir-mismatch', stale: true, endpoint: desc.endpoint };
  }
  if (expected.expectedExecutable) {
    if (desc.hostExecutable && !sameCanonicalExecutable(desc.hostExecutable, expected.expectedExecutable)) {
      return { ok: false, reason: 'unexpected-executable', stale: true, endpoint: desc.endpoint };
    }
  }
  if (!isHostProcessAlive(desc.hostPid)) {
    return { ok: false, reason: 'pid-not-alive', stale: true, endpoint: desc.endpoint };
  }
  if (process.platform === 'win32') {
    if (!desc.hostCreatedAt || !desc.hostExecutable) {
      return { ok: false, reason: 'missing-win32-identity', stale: true, endpoint: desc.endpoint };
    }
    if (expected.expectedExecutable && !sameCanonicalExecutable(desc.hostExecutable, expected.expectedExecutable)) {
      return { ok: false, reason: 'unexpected-executable', stale: true, endpoint: desc.endpoint };
    }
    try {
      const inspector = expected.processInspector ?? ((pid: number, exp?: OwnedProcessIdentity) => observeWindowsProcess(pid, exp, false));
      const obs = await inspector(desc.hostPid, {
        pid: desc.hostPid,
        createdAt: desc.hostCreatedAt,
        executable: desc.hostExecutable,
      });
      if (obs.state === 'inaccessible') {
        return { ok: false, reason: 'win32-identity-inaccessible', stale: false, endpoint: desc.endpoint };
      }
      if (obs.state !== 'same') {
        return { ok: false, reason: `win32-identity-${obs.state}`, stale: true, endpoint: desc.endpoint };
      }
      if (expected.expectedExecutable && obs.identity?.executable && !sameCanonicalExecutable(obs.identity.executable, expected.expectedExecutable)) {
        return { ok: false, reason: 'unexpected-executable', stale: true, endpoint: desc.endpoint };
      }
    } catch {
      return { ok: false, reason: 'win32-identity-check-failed', stale: false, endpoint: desc.endpoint };
    }
  }
  if (desc.protocolVersion !== expected.protocolVersion) {
    return { ok: false, reason: 'protocol-mismatch', stale: true, incompatible: true, descriptor: desc, endpoint: desc.endpoint };
  }
  if (expected.expectedBuildId !== undefined && !areHostBuildsCompatible(desc.buildId, expected.expectedBuildId)) {
    return { ok: false, reason: 'build-mismatch', stale: true, incompatible: true, descriptor: desc, endpoint: desc.endpoint };
  }
  return { ok: true, descriptor: desc };
}

export function removeHostDescriptor(filePath: string | undefined, expectedEndpoint?: string): void {
  if (!filePath) return;
  try {
    if (!fs.existsSync(filePath)) return;
    if (expectedEndpoint) {
      try {
        const parsed = JSON.parse(fs.readFileSync(filePath, 'utf8')) as { endpoint?: unknown };
        if (typeof parsed?.endpoint === 'string' && parsed.endpoint !== expectedEndpoint) {
          return;
        }
      } catch {
        // Corrupt file: safe to remove.
      }
    }
    fs.rmSync(filePath, { force: true });
  } catch {
    // Best-effort cleanup.
  }
}

function minimalBrokerEnv(extra?: Readonly<Record<string, string>>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const key of ['SystemRoot', 'SYSTEMROOT', 'WINDIR', 'TEMP', 'TMP', 'USERPROFILE', 'LOCALAPPDATA']) {
    if (process.env[key]) env[key] = process.env[key];
  }
  if (extra) {
    for (const [k, v] of Object.entries(extra)) {
      env[k] = v;
    }
  }
  return env;
}

/**
 * Strip-types-safe lookup for the release `lattice-process-broker` binary (never debug builds).
 */
export function resolveBrokerBinaryForHost(explicitPath?: string): string | undefined {
  if (explicitPath !== undefined) {
    try {
      return fs.statSync(explicitPath).isFile() ? explicitPath : undefined;
    } catch {
      return undefined;
    }
  }
  const exeName = process.platform === 'win32' ? 'lattice-process-broker.exe' : 'lattice-process-broker';
  const resourcesPath = (process as NodeJS.Process & { resourcesPath?: string }).resourcesPath;
  const cargoTarget = process.env.CARGO_TARGET_DIR || (process.platform === 'win32' ? 'C:\\Temp\\aos-cargo-target' : '');
  const roots = [...new Set([HOST_DESC_REPO_ROOT, HOST_DESC_COMPILED_REPO_ROOT])];
  const candidates = [
    process.env.LATTICE_PROCESS_BROKER_PATH,
    resourcesPath ? path.join(resourcesPath, 'native-bin', exeName) : undefined,
    ...roots.flatMap((root) => [
      path.join(root, 'app-stage-v2', 'native-bin', exeName),
      path.join(root, 'app-stage', 'native-bin', exeName),
    ]),
    cargoTarget ? path.join(cargoTarget, 'release', exeName) : undefined,
    ...roots.map((root) => path.join(root, 'native', 'lattice-process-broker', 'target', 'release', exeName)),
  ].filter((p): p is string => typeof p === 'string' && p.length > 0);
  for (const candidate of candidates) {
    try {
      if (fs.statSync(candidate).isFile()) return candidate;
    } catch {
      // keep looking
    }
  }
  return undefined;
}

export type VerifyPipePeerResult =
  | { readonly ok: true; readonly pid: number; readonly createdAt?: string; readonly createdAtNs?: string; readonly executable?: string }
  | { readonly ok: false; readonly reason: string };

/**
 * Verifies the kernel-reported server PID (`GetNamedPipeServerProcessId`), creation time, and canonical executable
 * of a Win32 named pipe endpoint BEFORE sending any RPC or auth token over it. Prevents forged-descriptor attacks
 * from contacting or terminating an unrelated host.
 */
export function verifyWindowsPipeServer(
  endpoint: string,
  expected: {
    readonly pid: number;
    readonly createdAt?: string;
    readonly executable?: string;
    readonly brokerPath?: string;
  },
): Promise<VerifyPipePeerResult> {
  if (process.platform !== 'win32') {
    return Promise.resolve({ ok: true, pid: expected.pid });
  }
  const brokerPath = resolveBrokerBinaryForHost(expected.brokerPath);
  if (!brokerPath) {
    return Promise.resolve({ ok: false, reason: 'broker-binary-missing' });
  }
  return new Promise((resolve) => {
    execFile(
      brokerPath,
      ['--verify-pipe-server', endpoint],
      { env: minimalBrokerEnv(), windowsHide: true, timeout: 6_000, maxBuffer: 64 * 1024, encoding: 'utf8' },
      (_err, stdout) => {
        const line = (stdout || '').trim().split(/\r?\n/).find((l) => l.trim().startsWith('{'));
        if (!line) {
          resolve({ ok: false, reason: 'pipe-server-verify-no-output' });
          return;
        }
        try {
          const parsed = JSON.parse(line) as {
            ok?: boolean;
            pid?: number;
            createdAt?: string;
            createdAtNs?: string;
            executable?: string;
            reason?: string;
          };
          if (!parsed.ok || typeof parsed.pid !== 'number' || !Number.isInteger(parsed.pid) || parsed.pid <= 0) {
            resolve({ ok: false, reason: parsed.reason ?? 'pipe-server-verify-failed' });
            return;
          }
          if (parsed.pid !== expected.pid) {
            resolve({ ok: false, reason: `pipe-server-pid-mismatch:${parsed.pid}!=${expected.pid}` });
            return;
          }
          if (expected.createdAt && parsed.createdAt !== expected.createdAt) {
            resolve({ ok: false, reason: 'pipe-server-created-mismatch' });
            return;
          }
          if (expected.executable && (!parsed.executable || !sameCanonicalExecutable(parsed.executable, expected.executable))) {
            resolve({ ok: false, reason: 'pipe-server-executable-mismatch' });
            return;
          }
          resolve({
            ok: true,
            pid: parsed.pid,
            ...(parsed.createdAt ? { createdAt: parsed.createdAt } : {}),
            ...(parsed.createdAtNs ? { createdAtNs: parsed.createdAtNs } : {}),
            ...(parsed.executable ? { executable: parsed.executable } : {}),
          });
        } catch {
          resolve({ ok: false, reason: 'pipe-server-verify-invalid-json' });
        }
      },
    );
  });
}

export interface PipeClientVerifierHandle {
  readonly ready: Promise<void>;
  readonly result: Promise<VerifyPipePeerResult>;
  cancel(): void;
}

export function createClaimVerifyPipeName(prefix = 'lattice-claim'): string {
  return `\\\\.\\pipe\\${prefix}-${process.pid}-${crypto.randomBytes(10).toString('hex')}`;
}

/**
 * Starts a single-shot owner-only Win32 named pipe challenge verifier (`--verify-pipe-client`) that uses
 * kernel `GetNamedPipeClientProcessId` + single-handle identity inspection to bind `claimController` to the
 * real OS process ID of the connecting client. The challenge nonce is passed strictly via environment variable.
 */
export function startWindowsPipeClientVerifier(
  verifyPipe: string,
  challengeNonce: string,
  options?: { readonly brokerPath?: string; readonly timeoutMs?: number },
): PipeClientVerifierHandle {
  if (process.platform !== 'win32') {
    return {
      ready: Promise.resolve(),
      result: Promise.resolve({ ok: false, reason: 'non-win32' }),
      cancel: () => undefined,
    };
  }
  const brokerPath = resolveBrokerBinaryForHost(options?.brokerPath);
  if (!brokerPath) {
    const missing: VerifyPipePeerResult = { ok: false, reason: 'broker-binary-missing' };
    return {
      ready: Promise.reject(new Error('Native lattice-process-broker binary not found for claim verification.')),
      result: Promise.resolve(missing),
      cancel: () => undefined,
    };
  }
  const child = nodeSpawn(brokerPath, ['--verify-pipe-client', verifyPipe], {
    stdio: ['ignore', 'pipe', 'ignore'],
    windowsHide: true,
    env: minimalBrokerEnv({ LATTICE_CLAIM_NONCE: challengeNonce }),
  });

  let readySettled = false;
  let resultSettled = false;
  let resolveReady!: () => void;
  let rejectReady!: (err: Error) => void;
  let resolveResult!: (res: VerifyPipePeerResult) => void;
  const ready = new Promise<void>((res, rej) => {
    resolveReady = res;
    rejectReady = rej;
  });
  const result = new Promise<VerifyPipePeerResult>((res) => {
    resolveResult = res;
  });

  const finishReady = (err?: Error) => {
    if (readySettled) return;
    readySettled = true;
    if (err) rejectReady(err);
    else resolveReady();
  };
  const finishResult = (res: VerifyPipePeerResult) => {
    if (resultSettled) return;
    resultSettled = true;
    clearTimeout(timer);
    if (!readySettled) {
      finishReady(new Error(res.ok ? 'ready-skipped' : res.reason));
    }
    resolveResult(res);
  };

  const timeoutMs = options?.timeoutMs ?? 8_000;
  const timer = setTimeout(() => {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    finishResult({ ok: false, reason: 'pipe-client-verify-timeout' });
  }, timeoutMs);
  timer.unref?.();

  let buf = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    buf += chunk.toString('utf8');
    while (true) {
      const nl = buf.indexOf('\n');
      if (nl < 0) break;
      const line = buf.slice(0, nl).trim();
      buf = buf.slice(nl + 1);
      if (!line) continue;
      try {
        const obj = JSON.parse(line) as {
          ready?: boolean;
          ok?: boolean;
          pid?: number;
          createdAt?: string;
          createdAtNs?: string;
          executable?: string;
          reason?: string;
        };
        if (obj.ready === true) {
          finishReady();
          continue;
        }
        if (typeof obj.ok === 'boolean') {
          if (obj.ok && typeof obj.pid === 'number' && Number.isInteger(obj.pid) && obj.pid > 0) {
            finishResult({
              ok: true,
              pid: obj.pid,
              ...(obj.createdAt ? { createdAt: obj.createdAt } : {}),
              ...(obj.createdAtNs ? { createdAtNs: obj.createdAtNs } : {}),
              ...(obj.executable ? { executable: obj.executable } : {}),
            });
          } else {
            finishResult({ ok: false, reason: obj.reason ?? 'pipe-client-verify-failed' });
          }
        }
      } catch {
        // Ignore non-JSON prelude.
      }
    }
  });
  child.once('error', (err) => {
    finishResult({ ok: false, reason: `pipe-client-verify-spawn:${err.message}` });
  });
  child.once('exit', () => {
    if (!resultSettled) {
      finishResult({ ok: false, reason: 'pipe-client-verify-exited' });
    }
  });

  return {
    ready,
    result,
    cancel() {
      clearTimeout(timer);
      try { child.kill('SIGKILL'); } catch { /* ignore */ }
      finishResult({ ok: false, reason: 'cancelled' });
    },
  };
}

/**
 * Connects to a host-created verification pipe and writes the one-time challenge nonce so the host's
 * kernel `GetNamedPipeClientProcessId` verifier authenticates this process's real OS PID.
 */
export function connectAndProvePipeClient(
  verifyPipe: string,
  challengeNonce: string,
  timeoutMs = 4_000,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    let settled = false;
    const sock = net.createConnection(verifyPipe);
    const finish = (err?: Error) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (err) {
        try { sock.destroy(); } catch { /* ignore */ }
        reject(err);
      } else {
        resolve();
      }
    };
    const timer = setTimeout(() => {
      finish(new Error(`Timed out connecting to claim verification pipe after ${timeoutMs}ms.`));
    }, timeoutMs);
    timer.unref?.();
    sock.once('error', (err) => finish(err));
    sock.once('connect', () => {
      sock.end(`${challengeNonce}\n`, 'utf8', () => {
        // Give the server side a moment to read the nonce before socket teardown; close/end completes promptly.
      });
    });
    sock.once('close', () => finish());
  });
}

function sendSingleRetireRpc(
  sock: net.Socket,
  frame: Record<string, unknown>,
  expectedId: number,
  timeoutMs = 2_500,
): Promise<{ ok: boolean; value?: Record<string, unknown> } | undefined> {
  return new Promise((resolve) => {
    let settled = false;
    let buf = '';
    const done = (val: { ok: boolean; value?: Record<string, unknown> } | undefined) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      sock.off('data', onData);
      sock.off('error', onErr);
      sock.off('close', onClose);
      resolve(val);
    };
    const timer = setTimeout(() => done(undefined), timeoutMs);
    timer.unref?.();
    const onErr = () => done(undefined);
    const onClose = () => done(undefined);
    const onData = (chunk: string) => {
      buf += chunk;
      while (true) {
        const nl = buf.indexOf('\n');
        if (nl < 0) break;
        const line = buf.slice(0, nl).trim();
        buf = buf.slice(nl + 1);
        if (!line) continue;
        try {
          const parsed = JSON.parse(line) as { id?: unknown; ok?: unknown; value?: unknown };
          if (parsed.id === expectedId && typeof parsed.ok === 'boolean') {
            done({
              ok: parsed.ok,
              ...(parsed.value && typeof parsed.value === 'object' ? { value: parsed.value as Record<string, unknown> } : {}),
            });
            return;
          }
        } catch {
          // ignore malformed frames
        }
      }
    };
    sock.on('data', onData);
    sock.once('error', onErr);
    sock.once('close', onClose);
    try {
      sock.write(`${JSON.stringify(frame)}\n`);
    } catch {
      done(undefined);
    }
  });
}

/**
 * Cleanly retires a verified incompatible host (older protocol version or mismatched buildId) without
 * ever killing an unverified or forged process:
 * 1. Verifies kernel pipe server PID (`verifyWindowsPipeServer`) BEFORE connecting.
 * 2. Authenticates via `hello` using `descriptor.protocolVersion` (`deferControllerClaim: true`) and verifies `hostPid`.
 * 3. Sends cooperative `shutdown` and awaits exit; only runs verified forced cleanup if an authenticated,
 *    PID-verified host stalls past the grace wait.
 */
export async function retireIncompatibleHost(opts: {
  readonly descPath: string;
  readonly descriptor: PersistedHostDescriptor;
  readonly expectedExecutable: string;
  readonly reownAndTerminate?: () => Promise<void>;
}): Promise<{ readonly retired: boolean; readonly reason?: string }> {
  const { descPath, descriptor, expectedExecutable } = opts;
  const pipeCheck = await verifyWindowsPipeServer(descriptor.endpoint, {
    pid: descriptor.hostPid,
    ...(descriptor.hostCreatedAt ? { createdAt: descriptor.hostCreatedAt } : {}),
    executable: descriptor.hostExecutable ?? expectedExecutable,
  });
  if (!pipeCheck.ok) {
    removeHostDescriptor(descPath, descriptor.endpoint);
    return { retired: false, reason: 'pipe-server-mismatch' };
  }

  let sock: net.Socket | undefined;
  try {
    sock = await new Promise<net.Socket>((resolve, reject) => {
      let settled = false;
      const s = net.createConnection(descriptor.endpoint);
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { s.destroy(); } catch { /* ignore */ }
        reject(new Error('Retire connect timed out.'));
      }, 2_500);
      timer.unref?.();
      s.once('connect', () => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        s.setEncoding('utf8');
        resolve(s);
      });
      s.once('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        reject(err);
      });
    });
  } catch {
    removeHostDescriptor(descPath, descriptor.endpoint);
    return { retired: false, reason: 'connect-failed' };
  }

  let authenticated = false;
  try {
    const helloResp = await sendSingleRetireRpc(
      sock,
      {
        protocolVersion: descriptor.protocolVersion,
        id: 1,
        op: 'hello',
        authToken: descriptor.authToken,
        clientId: `retire-${process.pid}`,
        deferControllerClaim: true,
      },
      1,
      2_500,
    );
    if (!helloResp?.ok || helloResp.value?.hostPid !== descriptor.hostPid) {
      removeHostDescriptor(descPath, descriptor.endpoint);
      return { retired: false, reason: 'auth-or-pid-mismatch' };
    }
    authenticated = true;
    await sendSingleRetireRpc(
      sock,
      {
        protocolVersion: descriptor.protocolVersion,
        id: 2,
        op: 'shutdown',
      },
      2,
      2_500,
    );
  } finally {
    try { sock.destroy(); } catch { /* ignore */ }
  }

  if (!authenticated) {
    removeHostDescriptor(descPath, descriptor.endpoint);
    return { retired: false, reason: 'auth-failed' };
  }

  let gone = await waitForPidExit(descriptor.hostPid, 2_500);
  if (!gone && isHostProcessAlive(descriptor.hostPid)) {
    if (opts.reownAndTerminate) {
      await opts.reownAndTerminate().catch(() => undefined);
    }
    gone = await waitForPidExit(descriptor.hostPid, 1_000);
  }
  if (!gone && isHostProcessAlive(descriptor.hostPid)) {
    await terminateVerifiedHostProcess(
      {
        pid: descriptor.hostPid,
        ...(descriptor.hostCreatedAt ? { createdAt: descriptor.hostCreatedAt } : {}),
        executable: descriptor.hostExecutable ?? expectedExecutable,
      },
      2_000,
    );
    gone = !isHostProcessAlive(descriptor.hostPid);
  }
  if (gone || !isHostProcessAlive(descriptor.hostPid)) {
    removeHostDescriptor(descPath, descriptor.endpoint);
    return { retired: true };
  }
  return { retired: false, reason: 'exit-unconfirmed' };
}
