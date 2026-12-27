import { spawn as nodeSpawn } from 'node:child_process';
import crypto from 'node:crypto';
import { RuntimeJobs, type JobMember, type JobSnapshot } from '../agents/managed/runtime-job.js';
import {
  assertValidTerminationTarget,
  DEFAULT_WORKLOAD_POLICIES,
  sanitizeSpawnEnv,
  type BrokerEndJobResult,
  type BrokerJobMember,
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
import { buildWindowsCommandLine, createWin32StdioPipeBundle } from './rust-broker-client.js';

export interface PowerShellAdapterOptions {
  runtimeJobs?: RuntimeJobs;
  fallbackReason?: string;
}

function mapLegacyMember(m: JobMember): BrokerJobMember {
  return {
    pid: m.pid,
    createdAtNs: m.createdAt,
    ...(m.executable ? { executablePath: m.executable } : {}),
    ...(m.parent !== undefined ? { parentPid: m.parent } : {}),
    ...(m.parentAlive !== undefined ? { parentAlive: m.parentAlive } : {}),
    ...(m.cpu !== undefined ? { cpuTicks: m.cpu } : {}),
    role: m.role,
    ...(m.appContainer !== undefined ? { appContainer: m.appContainer } : {}),
    state: m.state,
  };
}

function mapLegacySnapshot(snap: JobSnapshot): BrokerJobSnapshot {
  return {
    attached: snap.attached,
    ...(snap.runtimeAlive !== undefined ? { runtimeAlive: snap.runtimeAlive } : {}),
    members: snap.members.map(mapLegacyMember),
    ...(snap.error ? { error: snap.error } : {}),
  };
}

/**
 * Phase 1 fallback ProcessHost wrapping `server/agents/managed/runtime-job.ts` (`RuntimeJobs`) intact.
 * Engaged automatically when the standalone Rust Win32 broker is missing, blocked, times out, or fails
 * parent verification (`ready.serviceVerified === false`).
 */
export class PowerShellProcessHostAdapter implements ProcessHost {
  private readonly jobs: RuntimeJobs;
  private readonly ownsJobs: boolean;
  private readonly fallbackReason: string | undefined;
  private warmed = false;

  constructor(options: PowerShellAdapterOptions = {}) {
    this.ownsJobs = !options.runtimeJobs;
    this.jobs = options.runtimeJobs ?? new RuntimeJobs();
    this.fallbackReason = options.fallbackReason;
  }

  async warm(): Promise<boolean> {
    this.warmed = await this.jobs.warm();
    return this.warmed;
  }

  health(): ProcessHostHealth {
    const wedged = this.jobs.wedgedSince();
    return {
      backend: 'powershell-fallback',
      ready: this.warmed,
      ...(wedged ? { wedgedSince: wedged } : {}),
      ...(this.fallbackReason ? { unavailableReason: this.fallbackReason } : {}),
    };
  }

  async ownTerminal(
    key: string,
    pid: number,
    executablePath: string,
  ): Promise<{ result: 'attached'; identity: VerifiedProcessIdentity } | { result: 'failed' }> {
    const res = await this.jobs.ownTerminal(key, pid, executablePath);
    if (!res) return { result: 'failed' };
    return {
      result: 'attached',
      identity: { pid: res.pid, createdAtNs: res.createdAt, executablePath: res.executable },
    };
  }

  async spawn(request: ProcessSpawnRequest): Promise<ProcessHandle> {
    const policy: WorkloadLifetimePolicy = { ...DEFAULT_WORKLOAD_POLICIES[request.workload], ...(request.policy ?? {}) };
    const env = sanitizeSpawnEnv(request.env ?? process.env, {
      extraAllowlist: request.extraEnvAllowlist,
      explicitOverrides: request.explicitEnvOverrides,
    });

    // A4: Managed turns and probes use RuntimeJobs.startRuntime (suspended start inside lifetime + runtime jobs
    // with service-held handles and reclaim), never bare Node spawn + post-hoc own().
    if (request.workload === 'turn_managed' || request.workload === 'probe_oneshot') {
      return this.spawnViaStartRuntime(request, policy, env);
    }

    const isDetached = request.workload === 'detached_leave_running';
    const child = nodeSpawn(request.executablePath, [...request.args], {
      cwd: request.cwd,
      env,
      stdio: [request.stdinMode === 'ignore' ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      detached: isDetached,
      windowsHide: request.windowsHide ?? true,
    });
    if (isDetached) child.unref();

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

    let identityPromise: Promise<VerifiedProcessIdentity | undefined> = Promise.resolve(undefined);
    if (!isDetached && child.pid) {
      const pid = child.pid;
      const toVerified = (r: { pid: number; createdAt: string; executable: string } | undefined): VerifiedProcessIdentity | undefined =>
        r ? { pid: r.pid, createdAtNs: r.createdAt, executablePath: r.executable } : undefined;
      if (request.workload === 'command_bounded') {
        identityPromise = this.jobs.ownCommand(request.key, pid, request.executablePath, policy.activeProcessLimit ?? 16).then(toVerified);
      } else if (request.workload === 'terminal_interactive' || request.workload === 'local_mcp') {
        identityPromise = this.jobs.ownTerminal(request.key, pid, request.executablePath).then(toVerified);
      } else {
        identityPromise = this.jobs.own(request.key, pid, request.executablePath).then(toVerified);
      }
      const attached = await identityPromise;
      if (!attached) {
        // Fail closed: never return an unowned handle when custody attachment fails.
        try { child.kill('SIGKILL'); } catch { /* ignore */ }
        throw Object.assign(
          new Error(`PowerShell custody broker failed to attach ${request.workload} job for key '${request.key}' (pid=${pid}).`),
          { code: 'CUSTODY_ATTACH_FAILED' },
        );
      }
    }

    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const exited = new Promise<ProcessExitResult>((resolve, reject) => {
      child.once('error', (err) => {
        if (timer) clearTimeout(timer);
        reject(err);
      });
      child.once('close', (code, signal) => {
        if (timer) clearTimeout(timer);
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
        if (isDetached) {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
        } else {
          void this.terminateTree(request.key, { adopt: policy.allowBreakaway });
        }
      }, request.timeoutMs);
      timer.unref?.();
    }

    return {
      key: request.key,
      policy,
      identity: identityPromise,
      exited,
      writeStdin(chunk) { child.stdin?.write(chunk); },
      endStdin() { child.stdin?.end(); },
      terminateTree: async () => {
        if (isDetached) {
          try { child.kill('SIGKILL'); } catch { /* ignore */ }
          return { result: 'ended', remaining: 0 };
        }
        return this.terminateTree(request.key, { adopt: request.workload !== 'terminal_interactive' && policy.allowBreakaway });
      },
      release: async () => (isDetached ? 'detached' : this.release(request.key)),
    };
  }

  private async spawnViaStartRuntime(
    request: ProcessSpawnRequest,
    policy: WorkloadLifetimePolicy,
    envObj: Record<string, string>,
  ): Promise<ProcessHandle> {
    const nonce = crypto.randomBytes(16).toString('hex');
    const pipeBundle = await createWin32StdioPipeBundle(nonce, policy.maxOutputBytes);
    const envBlock = Object.entries(envObj).map(([k, v]) => `${k}=${v}`);
    const cmd = buildWindowsCommandLine(request.executablePath, request.args);

    let exitResolve!: (res: ProcessExitResult) => void;
    const exited = new Promise<ProcessExitResult>((resolve) => { exitResolve = resolve; });
    let settled = false;
    let timedOut = false;
    let timer: ReturnType<typeof setTimeout> | undefined;

    const onExit = (code: number) => {
      if (settled) return;
      settled = true;
      if (timer) clearTimeout(timer);
      void pipeBundle.waitStreamsClosed(1500).finally(() => {
        pipeBundle.close();
        exitResolve({
          code,
          signal: null,
          timedOut,
          stdout: pipeBundle.stdoutText(),
          stderr: pipeBundle.stderrText(),
        });
      });
    };

    const isProbe = request.workload === 'probe_oneshot';
    const reply = await this.jobs.startRuntime(
      request.key,
      {
        app: request.executablePath,
        expected: request.executablePath,
        cmd,
        env: envBlock,
        cwd: request.cwd,
        pipe: pipeBundle.pipeName,
        nonce,
        hide: request.windowsHide ?? true,
        ...(isProbe ? { openCodeProbe: true as const } : {}),
      },
      onExit,
      isProbe ? { openCodeProbeDeadline: performance.now() + (request.timeoutMs ?? 15_000) } : {},
      request.timeoutMs ?? 60_000,
    );

    if (reply.result !== 'started') {
      pipeBundle.close();
      const detail = reply.result === 'failed' ? `${reply.stage} (code ${reply.code})` : reply.result;
      throw Object.assign(new Error(`PowerShell startRuntime failed for key '${request.key}': ${detail}`), {
        code: 'SPAWN_FAILED',
        brokerReply: reply,
      });
    }

    const verified: VerifiedProcessIdentity = {
      pid: reply.identity.pid,
      createdAtNs: reply.identity.createdAt,
      executablePath: reply.identity.executable,
    };

    if (request.stdinMode === 'ignore') {
      pipeBundle.endStdin();
    }

    if (request.timeoutMs && request.timeoutMs > 0 && !settled) {
      timer = setTimeout(() => {
        if (settled) return;
        timedOut = true;
        void this.terminateTree(request.key, { adopt: policy.allowBreakaway });
      }, request.timeoutMs);
      timer.unref?.();
    }

    return {
      key: request.key,
      policy,
      identity: Promise.resolve(verified),
      exited,
      writeStdin: (chunk) => pipeBundle.writeStdin(chunk),
      endStdin: () => pipeBundle.endStdin(),
      terminateTree: async () => this.terminateTree(request.key, { adopt: policy.allowBreakaway }),
      release: async () => this.release(request.key),
    };
  }

  async inspect(target: VerifiedProcessIdentity): Promise<ProcessObservation> {
    assertValidTerminationTarget(target);
    const obs = await this.jobs.inspect(target.pid, { pid: target.pid, createdAt: target.createdAtNs, executable: target.executablePath }, false);
    if (!obs) return { state: 'inaccessible', detail: 'PowerShell broker unavailable for inspect.' };
    return {
      state: obs.state,
      ...(obs.identity ? { identity: { pid: obs.identity.pid, createdAtNs: obs.identity.createdAt, executablePath: obs.identity.executable } } : {}),
    };
  }

  async terminate(target: VerifiedProcessIdentity): Promise<ProcessObservation> {
    assertValidTerminationTarget(target);
    const obs = await this.jobs.inspect(target.pid, { pid: target.pid, createdAt: target.createdAtNs, executable: target.executablePath }, true);
    if (!obs) return { state: 'inaccessible', detail: 'PowerShell broker unavailable for terminate.' };
    return {
      state: obs.state,
      ...(obs.identity ? { identity: { pid: obs.identity.pid, createdAtNs: obs.identity.createdAt, executablePath: obs.identity.executable } } : {}),
    };
  }

  async terminateTree(key: string, options: { adopt?: boolean } = {}): Promise<BrokerEndJobResult> {
    return this.jobs.endJob(key, { adopt: options.adopt });
  }

  async adoptMembers(key: string): Promise<{ adopted: number; missed: number } | undefined> {
    return this.jobs.adoptMembers(key);
  }

  async members(key: string): Promise<BrokerJobSnapshot> {
    return mapLegacySnapshot(await this.jobs.members(key));
  }

  async release(key: string): Promise<'released' | 'kept' | 'detached'> {
    return this.jobs.release(key);
  }

  async shutdown(): Promise<void> {
    if (this.ownsJobs) {
      this.jobs.stop();
    }
    this.warmed = false;
  }
}
