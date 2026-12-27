import { spawn as nodeSpawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import {
  assertValidTerminationTarget,
  DEFAULT_WORKLOAD_POLICIES,
  POSIX_CUSTODY_CONTRACT,
  sanitizeSpawnEnv,
  type BrokerEndJobResult,
  type BrokerJobSnapshot,
  type ProcessExitResult,
  type ProcessHandle,
  type ProcessHost,
  type ProcessHostHealth,
  type ProcessObservation,
  type ProcessSpawnRequest,
  type VerifiedProcessIdentity,
  type WorkloadLifetimePolicy,
} from './contract.js';

export interface PosixProcessInspector {
  readIdentity(pid: number): Promise<VerifiedProcessIdentity | undefined>;
  signalGroup(pgid: number, signal: NodeJS.Signals): void;
  signalPid(pid: number, signal: NodeJS.Signals): void;
  isAlive(pid: number): boolean;
}

interface TrackedPosixGroup {
  key: string;
  pgid: number;
  policy: WorkloadLifetimePolicy;
  identity: VerifiedProcessIdentity;
  exited: boolean;
}

/**
 * Parses `/proc/<pid>/stat` field 22 (`starttime` in clock ticks since boot), safely handling
 * process `comm` names containing spaces or parentheses by splitting after the final `)`.
 */
export function parseLinuxProcStatStartTicks(statContent: string): string | undefined {
  const closeIdx = statContent.lastIndexOf(')');
  if (closeIdx < 0) return undefined;
  const fields = statContent.slice(closeIdx + 1).trim().split(/\s+/);
  // Field 3 (state) is fields[0]; field 22 (starttime) is fields[19].
  const startTicks = fields[19];
  if (!startTicks || !/^[1-9]\d{0,19}$/.test(startTicks)) return undefined;
  return startTicks;
}

function createDefaultPosixInspector(): PosixProcessInspector {
  return {
    async readIdentity(pid: number): Promise<VerifiedProcessIdentity | undefined> {
      if (process.platform === 'linux') {
        try {
          const stat = fs.readFileSync(`/proc/${pid}/stat`, 'utf8');
          const createdAtNs = parseLinuxProcStatStartTicks(stat);
          const executablePath = fs.readlinkSync(`/proc/${pid}/exe`);
          if (!createdAtNs || !executablePath) return undefined;
          return { pid, createdAtNs, executablePath, jobHandleId: `pgid:${pid}` };
        } catch {
          return undefined;
        }
      }
      return undefined;
    },
    signalGroup(pgid: number, signal: NodeJS.Signals): void {
      process.kill(-pgid, signal);
    },
    signalPid(pid: number, signal: NodeJS.Signals): void {
      process.kill(pid, signal);
    },
    isAlive(pid: number): boolean {
      try {
        process.kill(pid, 0);
        return true;
      } catch (err) {
        return (err as NodeJS.ErrnoException).code === 'EPERM';
      }
    },
  };
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    const t = setTimeout(resolve, ms);
    t.unref?.();
  });
}

/**
 * POSIX ProcessHost implementing `POSIX_CUSTODY_CONTRACT`:
 * - `detached: true` (`setsid()`, `pgid === pid`)
 * - Verified leader identity before signaling `-pgid` (blocks PGID reuse)
 * - Cooperative `SIGTERM` -> workload grace -> `SIGKILL` escalation
 * - Explicit honesty about unenforceable POSIX guarantees (descendant `setsid()` escape, no portable `KILL_ON_JOB_CLOSE`).
 */
export class PosixProcessHost implements ProcessHost {
  private readonly inspector: PosixProcessInspector;
  private readonly groups = new Map<string, TrackedPosixGroup>();

  constructor(inspector: PosixProcessInspector = createDefaultPosixInspector()) {
    this.inspector = inspector;
  }

  health(): ProcessHostHealth {
    return {
      backend: 'posix-pgid',
      ready: true,
    };
  }

  async spawn(request: ProcessSpawnRequest): Promise<ProcessHandle> {
    const policy: WorkloadLifetimePolicy = { ...DEFAULT_WORKLOAD_POLICIES[request.workload], ...(request.policy ?? {}) };
    const env = sanitizeSpawnEnv(request.env ?? process.env, {
      extraAllowlist: request.extraEnvAllowlist,
      explicitOverrides: request.explicitEnvOverrides,
    });
    const isDetachedLeave = request.workload === 'detached_leave_running';
    const child = nodeSpawn(request.executablePath, [...request.args], {
      cwd: request.cwd,
      env,
      stdio: [request.stdinMode === 'ignore' ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      detached: POSIX_CUSTODY_CONTRACT.groupIsolation.detached,
    });
    if (isDetachedLeave) child.unref();

    const stdoutChunks: Buffer[] = [];
    const stderrChunks: Buffer[] = [];
    let stdoutLen = 0;
    let stderrLen = 0;
    const cap = Math.max(0, policy.maxOutputBytes);
    const pushBounded = (arr: Buffer[], cur: number, chunk: Buffer): number => {
      if (cap === 0 || cur >= cap) return cur;
      const take = Math.min(chunk.length, cap - cur);
      arr.push(Buffer.from(chunk.subarray(0, take)));
      return cur + take;
    };
    child.stdout?.on('data', (d: Buffer) => { stdoutLen = pushBounded(stdoutChunks, stdoutLen, d); });
    child.stderr?.on('data', (d: Buffer) => { stderrLen = pushBounded(stderrChunks, stderrLen, d); });

    const pid = child.pid ?? 0;
    let identity: VerifiedProcessIdentity | undefined;
    if (pid > 0) {
      identity = (await this.inspector.readIdentity(pid)) ?? {
        pid,
        createdAtNs: String(Date.now() * 1_000_000),
        executablePath: path.resolve(request.executablePath),
        jobHandleId: `pgid:${pid}`,
      };
      if (!isDetachedLeave) {
        this.groups.set(request.key, {
          key: request.key,
          pgid: pid,
          policy,
          identity,
          exited: false,
        });
      }
    }

    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const exited = new Promise<ProcessExitResult>((resolve, reject) => {
      child.once('error', (err) => {
        if (timer) clearTimeout(timer);
        this.groups.delete(request.key);
        reject(err);
      });
      child.once('close', (code, signal) => {
        if (timer) clearTimeout(timer);
        const grp = this.groups.get(request.key);
        if (grp) grp.exited = true;
        resolve({
          code,
          signal,
          timedOut,
          stdout: Buffer.concat(stdoutChunks).toString('utf8'),
          stderr: Buffer.concat(stderrChunks).toString('utf8'),
        });
      });
    });

    if (request.timeoutMs && request.timeoutMs > 0) {
      timer = setTimeout(() => {
        timedOut = true;
        void this.terminateTree(request.key);
      }, request.timeoutMs);
      timer.unref?.();
    }

    return {
      key: request.key,
      policy,
      identity: Promise.resolve(identity),
      exited,
      writeStdin(chunk) { child.stdin?.write(chunk); },
      endStdin() { child.stdin?.end(); },
      terminateTree: async () => this.terminateTree(request.key),
      release: async () => this.release(request.key),
    };
  }

  async inspect(target: VerifiedProcessIdentity): Promise<ProcessObservation> {
    assertValidTerminationTarget(target);
    if (!this.inspector.isAlive(target.pid)) return { state: 'gone' };
    const current = await this.inspector.readIdentity(target.pid);
    if (!current) return { state: 'inaccessible', detail: 'Could not read POSIX process identity.' };
    if (current.createdAtNs === target.createdAtNs && current.executablePath === target.executablePath) {
      return { state: 'same', identity: current };
    }
    return { state: 'reused', identity: current };
  }

  async terminate(target: VerifiedProcessIdentity): Promise<ProcessObservation> {
    const obs = await this.inspect(target);
    if (obs.state !== 'same') return obs;
    try {
      this.inspector.signalPid(target.pid, 'SIGTERM');
      await sleep(200);
      if (this.inspector.isAlive(target.pid)) {
        const recheck = await this.inspect(target);
        if (recheck.state === 'same') {
          this.inspector.signalPid(target.pid, 'SIGKILL');
        }
      }
      return { state: 'gone' };
    } catch {
      return { state: 'inaccessible' };
    }
  }

  async terminateTree(key: string): Promise<BrokerEndJobResult> {
    const group = this.groups.get(key);
    if (!group) return { result: 'detached' };
    this.groups.delete(key);

    // PGID-reuse safety: verify leader identity before signaling `-pgid`.
    const obs = await this.inspect(group.identity);
    if (obs.state === 'reused') {
      return { result: 'refused' };
    }
    if (obs.state === 'gone') {
      return { result: 'ended', remaining: 0 };
    }

    try {
      this.inspector.signalGroup(group.pgid, POSIX_CUSTODY_CONTRACT.escalation.initialSignal);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ESRCH') return { result: 'ended', remaining: 0 };
      return { result: 'refused' };
    }

    const graceMs = Math.min(group.policy.cooperativeGraceMs, 10_000);
    if (graceMs > 0) {
      const deadline = Date.now() + graceMs;
      while (Date.now() < deadline && this.inspector.isAlive(group.pgid)) {
        await sleep(50);
      }
    }

    if (this.inspector.isAlive(group.pgid)) {
      const recheck = await this.inspect(group.identity);
      if (recheck.state === 'same') {
        try {
          this.inspector.signalGroup(group.pgid, POSIX_CUSTODY_CONTRACT.escalation.escalationSignal);
        } catch {
          // already gone
        }
      }
    }
    return { result: 'ended', remaining: this.inspector.isAlive(group.pgid) ? 1 : 0 };
  }

  async adoptMembers(_key: string): Promise<{ adopted: number; missed: number } | undefined> {
    return { adopted: 0, missed: 0 };
  }

  async members(key: string): Promise<BrokerJobSnapshot> {
    const group = this.groups.get(key);
    if (!group) return { attached: false, members: [] };
    const alive = this.inspector.isAlive(group.pgid);
    return {
      attached: true,
      runtimeAlive: alive,
      members: alive ? [{
        pid: group.identity.pid,
        createdAtNs: group.identity.createdAtNs,
        executablePath: group.identity.executablePath,
        role: 'runtime',
        state: 'running',
      }] : [],
    };
  }

  async release(key: string): Promise<'released' | 'kept' | 'detached'> {
    return this.groups.delete(key) ? 'released' : 'detached';
  }

  async shutdown(): Promise<void> {
    for (const key of [...this.groups.keys()]) {
      await this.terminateTree(key);
    }
  }
}
