import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { windowsSelf } from '../process/windows-self.js';

export type WriterLockErrorCode = 'WRITER_LOCKED' | 'UNSAFE_FILE' | 'LOCK_INSPECT_FAILED';

export class WriterLockError extends Error {
  readonly code: WriterLockErrorCode;

  constructor(code: WriterLockErrorCode, message: string, cause?: unknown) {
    super(message, cause !== undefined ? { cause } : undefined);
    this.name = 'WriterLockError';
    this.code = code;
  }
}

export interface SyncWriterLockRecord {
  readonly pid: number;
  readonly startTime: string;
  readonly instanceId: string;
  readonly acquiredAt: string;
}

export interface ProcessInspector {
  readonly isPidAlive: (pid: number) => boolean;
  readonly getProcessStartTime: (pid: number) => string | undefined;
}

export interface SyncWriterLockOptions {
  readonly dbPath?: string;
  readonly now?: () => Date;
  readonly inspector?: ProcessInspector;
}

export interface SyncWriterLockHandle {
  readonly lockPath: string;
  readonly record: SyncWriterLockRecord;
  readonly release: () => void;
}

export interface OsWriterLockOptions {
  readonly onLost?: (error: Error) => void;
  readonly onSyncLockAcquired?: (syncLock: SyncWriterLockHandle) => void;
  readonly now?: () => Date;
  readonly inspector?: ProcessInspector;
}

export interface OsWriterLockHandle {
  readonly endpoint: string;
  readonly release: () => Promise<void>;
}

let cachedSelfPid: number | undefined;
let cachedSelfStartTime: string | undefined;

export function isPidAlive(pid: number): boolean {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined;
    return code === 'EPERM';
  }
}

export function getProcessStartTime(pid: number): string | undefined {
  if (!Number.isInteger(pid) || pid <= 0) return undefined;
  if (pid === process.pid && cachedSelfPid === pid && cachedSelfStartTime !== undefined) {
    return cachedSelfStartTime;
  }

  let result: string | undefined;
  if (process.platform === 'linux') {
    try {
      const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
      const rparen = stat.lastIndexOf(')');
      if (rparen !== -1) {
        const fields = stat.slice(rparen + 2).trim().split(/\s+/);
        const startTicks = fields[19];
        if (startTicks && /^\d+$/.test(startTicks)) result = `linux:${startTicks}`;
      }
    } catch {
      result = undefined;
    }
  } else if (process.platform === 'win32') {
    const self = pid === process.pid ? windowsSelf() : undefined;
    if (self) return self.startTime;
    try {
      const powershell = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe');
      const output = execFileSync(
        powershell,
        ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`],
        { encoding: 'utf8', windowsHide: true, timeout: 15_000, maxBuffer: 4096, stdio: ['ignore', 'pipe', 'pipe'] },
      ).trim();
      if (output) result = output;
    } catch {
      result = undefined;
    }
  } else {
    try {
      const output = execFileSync('ps', ['-p', String(pid), '-o', 'lstart='], {
        encoding: 'utf8',
        timeout: 3000,
        maxBuffer: 4096,
        stdio: ['ignore', 'pipe', 'pipe'],
      }).trim();
      if (output) result = output;
    } catch {
      result = undefined;
    }
  }

  if (pid === process.pid && result !== undefined) {
    cachedSelfPid = pid;
    cachedSelfStartTime = result;
  }
  return result;
}

export const DEFAULT_PROCESS_INSPECTOR: ProcessInspector = {
  isPidAlive,
  getProcessStartTime,
};

const ACTIVE_OS_LOCKS = new WeakMap<OsWriterLockHandle, string>();
const ACTIVE_SYNC_LOCKS = new WeakMap<SyncWriterLockHandle, string>();

function normalizeTargetDbPath(dbPath: string): string {
  const dir = path.dirname(dbPath);
  fs.mkdirSync(dir, { recursive: true });
  const realDir = fs.realpathSync.native(dir);
  const full = path.join(realDir, path.basename(dbPath));
  return process.platform === 'win32' ? full.replace(/^\\\\\?\\/, '').toLowerCase() : full;
}

export function isValidActiveOsWriterLock(handle: unknown, dbPath: string): boolean {
  if (!handle || typeof handle !== 'object') return false;
  return ACTIVE_OS_LOCKS.get(handle as OsWriterLockHandle) === normalizeTargetDbPath(dbPath);
}

export function isValidActiveSyncWriterLock(handle: unknown, dbPath: string): boolean {
  if (!handle || typeof handle !== 'object') return false;
  return ACTIVE_SYNC_LOCKS.get(handle as SyncWriterLockHandle) === normalizeTargetDbPath(dbPath);
}

export function getOsWriterLockEndpoint(dbPath: string): string {
  const normalized = normalizeTargetDbPath(dbPath);
  const hash = createHash('sha256').update(normalized, 'utf8').digest('hex');
  if (process.platform === 'win32') {
    return `\\\\.\\pipe\\lattice-db-writer-${hash}`;
  }
  const localSock = path.join(path.dirname(normalized), `.lattice-writer-${hash.slice(0, 16)}.sock`);
  if (localSock.length <= 96) return localSock;
  return path.join(os.tmpdir(), `lattice-db-writer-${hash.slice(0, 24)}.sock`);
}

function readSyncLockRecord(lockPath: string): SyncWriterLockRecord | 'missing' | 'corrupt' {
  let st: fs.Stats;
  try {
    st = fs.lstatSync(lockPath);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined;
    if (code === 'ENOENT') return 'missing';
    throw new WriterLockError('UNSAFE_FILE', `Unable to inspect writer lock: ${lockPath}`, error);
  }
  if (st.isSymbolicLink() || !st.isFile() || st.size > 4096) {
    throw new WriterLockError('UNSAFE_FILE', `Refusing unsafe writer lock file: ${lockPath}`);
  }
  if (st.size === 0) return 'corrupt';
  try {
    const raw = fs.readFileSync(lockPath, 'utf8').trim();
    if (!raw) return 'corrupt';
    const parsed = JSON.parse(raw) as Partial<SyncWriterLockRecord>;
    if (
      typeof parsed.pid === 'number'
      && Number.isInteger(parsed.pid)
      && parsed.pid > 0
      && typeof parsed.startTime === 'string'
      && parsed.startTime.length > 0
      && typeof parsed.instanceId === 'string'
      && parsed.instanceId.length > 0
      && typeof parsed.acquiredAt === 'string'
    ) {
      return {
        pid: parsed.pid,
        startTime: parsed.startTime,
        instanceId: parsed.instanceId,
        acquiredAt: parsed.acquiredAt,
      };
    }
  } catch {
    return 'corrupt';
  }
  return 'corrupt';
}

type LockLiveness = 'alive' | 'dead' | 'reused_dead' | 'unverifiable';

function inspectLockLiveness(record: SyncWriterLockRecord, inspector: ProcessInspector): LockLiveness {
  if (!inspector.isPidAlive(record.pid)) return 'dead';
  const actualStart = inspector.getProcessStartTime(record.pid);
  if (!actualStart) return 'unverifiable';
  if (actualStart !== record.startTime) return 'reused_dead';
  return 'alive';
}

function writeAndLinkAtomic(targetPath: string, payload: string): boolean {
  const tmpPath = `${targetPath}.tmp-${process.pid}-${randomUUID()}`;
  const fd = fs.openSync(tmpPath, fs.constants.O_CREAT | fs.constants.O_EXCL | fs.constants.O_WRONLY, 0o600);
  try {
    fs.writeFileSync(fd, payload, 'utf8');
    fs.fsyncSync(fd);
  } finally {
    fs.closeSync(fd);
  }
  try {
    fs.linkSync(tmpPath, targetPath);
    return true;
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined;
    if (code === 'EEXIST') return false;
    throw error;
  } finally {
    try { fs.unlinkSync(tmpPath); } catch {}
  }
}

function removeStaleLockViaRename(lockPath: string, expectedInstanceId: string): void {
  const stalePath = `${lockPath}.stale-${randomUUID()}`;
  try {
    fs.renameSync(lockPath, stalePath);
  } catch (error) {
    const code = error && typeof error === 'object' && 'code' in error ? (error as { code?: unknown }).code : undefined;
    if (code === 'ENOENT') return;
    throw new WriterLockError('WRITER_LOCKED', `Failed to rename stale writer lock: ${lockPath}`, error);
  }
  try {
    const moved = readSyncLockRecord(stalePath);
    if (moved !== 'missing' && moved !== 'corrupt' && moved.instanceId !== expectedInstanceId) {
      // Another opener raced ahead before takeover; fail closed rather than discarding a live lock.
      try { fs.renameSync(stalePath, lockPath); } catch {}
      throw new WriterLockError('WRITER_LOCKED', `Writer lock changed hands during stale recovery: ${lockPath}`);
    }
  } finally {
    try { fs.unlinkSync(stalePath); } catch {}
  }
}

function assertOsEndpointFreeSync(dbPath: string): void {
  const endpoint = getOsWriterLockEndpoint(dbPath);
  if (process.platform === 'win32') {
    if (fs.existsSync(endpoint)) {
      throw new WriterLockError('WRITER_LOCKED', `LatticeDb OS writer lock is held at ${endpoint}`);
    }
    return;
  }
  if (fs.existsSync(endpoint)) {
    throw new WriterLockError('WRITER_LOCKED', `LatticeDb OS writer socket exists at ${endpoint}`);
  }
}

function acquireTakeoverMutex(takeoverPath: string, selfPayload: string, inspector: ProcessInspector): void {
  if (writeAndLinkAtomic(takeoverPath, selfPayload)) return;
  const existing = readSyncLockRecord(takeoverPath);
  if (existing === 'missing') {
    if (writeAndLinkAtomic(takeoverPath, selfPayload)) return;
  } else if (existing !== 'corrupt') {
    const liveness = inspectLockLiveness(existing, inspector);
    if (liveness === 'dead' || liveness === 'reused_dead') {
      removeStaleLockViaRename(takeoverPath, existing.instanceId);
      if (writeAndLinkAtomic(takeoverPath, selfPayload)) return;
    }
  }
  throw new WriterLockError('WRITER_LOCKED', `Concurrent stale writer lock takeover in progress: ${takeoverPath}`);
}

/**
 * Synchronous single-writer file lock fallback when `LatticeDb.open` is invoked without an external OS lock.
 * Guarantees atomic non-empty creation (`temp + fsyncSync + linkSync`), `(pid, startTime)` reuse detection,
 * fail-closed handling of empty/unverifiable locks, and serialized rename-before-unlink stale recovery.
 */
export function acquireSyncWriterLock(lockPath: string, options: SyncWriterLockOptions = {}): SyncWriterLockHandle {
  const now = options.now ?? (() => new Date());
  const inspector = options.inspector ?? DEFAULT_PROCESS_INSPECTOR;

  if (options.dbPath) {
    assertOsEndpointFreeSync(options.dbPath);
  }

  const startTime = inspector.getProcessStartTime(process.pid);
  if (!startTime) {
    throw new WriterLockError('LOCK_INSPECT_FAILED', `Unable to verify current process start time for PID ${process.pid}`);
  }

  const record: SyncWriterLockRecord = {
    pid: process.pid,
    startTime,
    instanceId: randomUUID(),
    acquiredAt: now().toISOString(),
  };
  const payload = `${JSON.stringify(record)}\n`;

  fs.mkdirSync(path.dirname(lockPath), { recursive: true });
  if (writeAndLinkAtomic(lockPath, payload)) {
    if (options.dbPath) {
      try {
        assertOsEndpointFreeSync(options.dbPath);
      } catch (err) {
        releaseSyncWriterLock(lockPath, record);
        throw err;
      }
    }
    return {
      lockPath,
      record,
      release: () => releaseSyncWriterLock(lockPath, record),
    };
  }

  // Existing lock found: inspect and fail closed unless definitively dead or PID-reused.
  const existing = readSyncLockRecord(lockPath);
  if (existing === 'corrupt') {
    throw new WriterLockError('WRITER_LOCKED', `Refusing unverifiable or empty writer lock file: ${lockPath}`);
  }
  if (existing !== 'missing') {
    const liveness = inspectLockLiveness(existing, inspector);
    if (liveness === 'alive' || liveness === 'unverifiable') {
      throw new WriterLockError(
        'WRITER_LOCKED',
        `LatticeDb writer lock is held by PID ${existing.pid} (started ${existing.startTime}, acquired ${existing.acquiredAt})`,
      );
    }

    // Confirmed dead or PID-reused: serialize stale lock replacement through `.takeover` mutex.
    const takeoverPath = `${lockPath}.takeover`;
    acquireTakeoverMutex(takeoverPath, payload, inspector);
    try {
      const rechecked = readSyncLockRecord(lockPath);
      if (rechecked === 'corrupt') {
        throw new WriterLockError('WRITER_LOCKED', `Writer lock became unreadable during takeover: ${lockPath}`);
      }
      if (rechecked !== 'missing') {
        if (rechecked.instanceId !== existing.instanceId) {
          throw new WriterLockError('WRITER_LOCKED', `LatticeDb writer lock was acquired by another process (PID ${rechecked.pid})`);
        }
        removeStaleLockViaRename(lockPath, existing.instanceId);
      }
      if (!writeAndLinkAtomic(lockPath, payload)) {
        throw new WriterLockError('WRITER_LOCKED', `LatticeDb writer lock was claimed concurrently: ${lockPath}`);
      }
      if (options.dbPath) {
        try {
          assertOsEndpointFreeSync(options.dbPath);
        } catch (err) {
          releaseSyncWriterLock(lockPath, record);
          throw err;
        }
      }
    } finally {
      releaseSyncWriterLock(takeoverPath, record);
    }

    return {
      lockPath,
      record,
      release: () => releaseSyncWriterLock(lockPath, record),
    };
  }

  // Lock vanished between first link and stat; make one clean atomic attempt.
  if (writeAndLinkAtomic(lockPath, payload)) {
    if (options.dbPath) {
      try {
        assertOsEndpointFreeSync(options.dbPath);
      } catch (err) {
        releaseSyncWriterLock(lockPath, record);
        throw err;
      }
    }
    return {
      lockPath,
      record,
      release: () => releaseSyncWriterLock(lockPath, record),
    };
  }
  throw new WriterLockError('WRITER_LOCKED', `LatticeDb writer lock is held concurrently: ${lockPath}`);
}

function releaseSyncWriterLock(lockPath: string, owner: SyncWriterLockRecord): void {
  try {
    const existing = readSyncLockRecord(lockPath);
    if (existing !== 'missing' && existing !== 'corrupt' && existing.instanceId === owner.instanceId && existing.pid === owner.pid) {
      fs.unlinkSync(lockPath);
    }
  } catch {
    // Best-effort teardown when lock file was already removed.
  }
}

async function probePosixSocketLive(socketPath: string): Promise<'live' | 'stale' | 'unknown'> {
  return await new Promise<'live' | 'stale' | 'unknown'>((resolve) => {
    const client = net.connect(socketPath);
    const timer = setTimeout(() => {
      client.destroy();
      resolve('unknown');
    }, 1000);
    client.once('connect', () => {
      clearTimeout(timer);
      client.destroy();
      resolve('live');
    });
    client.once('error', (err: NodeJS.ErrnoException) => {
      clearTimeout(timer);
      client.destroy();
      if (err.code === 'ECONNREFUSED') resolve('stale');
      else resolve('unknown');
    });
  });
}

/**
 * OS-held exclusive writer lock for the dedicated DB worker (`WP-1` A1/A5).
 * Serializes through the canonical `acquireSyncWriterLock` file mutex first (eliminating any
 * window between file-lock and pipe/UDS paths), then binds a Windows Named Pipe
 * (`\\.\pipe\lattice-db-writer-<sha256>`) or POSIX UDS released immediately on exit/crash.
 */
export async function acquireOsWriterLock(dbPath: string, options: OsWriterLockOptions = {}): Promise<OsWriterLockHandle> {
  const canonicalKey = normalizeTargetDbPath(dbPath);
  const endpoint = getOsWriterLockEndpoint(dbPath);
  const inspector = options.inspector ?? DEFAULT_PROCESS_INSPECTOR;
  const now = options.now ?? (() => new Date());
  const onLost = options.onLost ?? ((error: Error) => { throw error; });

  // Acquire canonical sync lock FIRST beside dbPath so mixed direct sync opens and OS-lock opens
  // share one serialized mutex with zero acquisition race and no divergent lockPath bypass.
  const syncLockPath = path.join(path.dirname(dbPath), 'lattice.writer.lock');
  const syncLock = acquireSyncWriterLock(syncLockPath, {
    ...(process.platform === 'win32' ? { dbPath } : {}),
    now,
    inspector,
  });
  ACTIVE_SYNC_LOCKS.set(syncLock, canonicalKey);
  try {
    options.onSyncLockAcquired?.(syncLock);
  } catch (error) {
    ACTIVE_SYNC_LOCKS.delete(syncLock);
    syncLock.release();
    throw error;
  }

  const startServer = async (): Promise<net.Server> => {
    const server = net.createServer((socket) => socket.destroy());
    await new Promise<void>((resolve, reject) => {
      const onErr = (err: NodeJS.ErrnoException) => {
        server.removeListener('listening', onListen);
        reject(err);
      };
      const onListen = () => {
        server.removeListener('error', onErr);
        resolve();
      };
      server.once('error', onErr);
      server.once('listening', onListen);
      server.listen(endpoint);
    });
    return server;
  };

  let server: net.Server;
  try {
    try {
      server = await startServer();
    } catch (error) {
      const err = error as NodeJS.ErrnoException;
      if (process.platform !== 'win32' && err.code === 'EADDRINUSE') {
        const status = await probePosixSocketLive(endpoint);
        if (status !== 'stale') {
          throw new WriterLockError('WRITER_LOCKED', `LatticeDb OS writer lock is held at ${endpoint}`, error);
        }
        const staleSock = `${endpoint}.stale-${randomUUID()}`;
        try {
          fs.renameSync(endpoint, staleSock);
          fs.unlinkSync(staleSock);
        } catch (renameErr) {
          throw new WriterLockError('WRITER_LOCKED', `Failed stale UDS takeover at ${endpoint}`, renameErr);
        }
        try {
          server = await startServer();
        } catch (retryErr) {
          throw new WriterLockError('WRITER_LOCKED', `LatticeDb OS writer lock is held at ${endpoint}`, retryErr);
        }
      } else {
        throw new WriterLockError('WRITER_LOCKED', `LatticeDb OS writer lock is held at ${endpoint}`, error);
      }
    }
  } catch (error) {
    ACTIVE_SYNC_LOCKS.delete(syncLock);
    syncLock.release();
    throw error;
  }

  let releasing = false;
  let released = false;
  const handle: OsWriterLockHandle = {
    endpoint,
    release: async () => {
      if (released) return;
      released = true;
      releasing = true;
      ACTIVE_OS_LOCKS.delete(handle);
      ACTIVE_SYNC_LOCKS.delete(syncLock);
      try {
        await new Promise<void>((resolve, reject) => {
          server.close((closeErr) => {
            if (closeErr && (closeErr as NodeJS.ErrnoException).code !== 'ERR_SERVER_NOT_RUNNING') {
              reject(closeErr);
              return;
            }
            if (process.platform !== 'win32') {
              try { fs.unlinkSync(endpoint); } catch {}
            }
            resolve();
          });
        });
      } finally {
        syncLock.release();
      }
    },
  };

  ACTIVE_OS_LOCKS.set(handle, canonicalKey);

  server.on('error', (err) => {
    if (!releasing) {
      ACTIVE_OS_LOCKS.delete(handle);
      ACTIVE_SYNC_LOCKS.delete(syncLock);
      syncLock.release();
      onLost(err);
    }
  });
  server.on('close', () => {
    if (!releasing) {
      ACTIVE_OS_LOCKS.delete(handle);
      ACTIVE_SYNC_LOCKS.delete(syncLock);
      syncLock.release();
      onLost(new WriterLockError('WRITER_LOCKED', `LatticeDb lost OS writer lock at ${endpoint}`));
    }
  });

  return handle;
}
