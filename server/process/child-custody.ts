import type { ChildProcess } from 'node:child_process';
import { inspectOnce } from '../agents/managed/windows-process-inspect.js';
import type { ProcessHost, VerifiedProcessIdentity } from './contract.js';

interface OwnCommandCapableHost extends ProcessHost {
  ownCommand(
    key: string,
    pid: number,
    executablePath: string,
    activeProcessLimit?: number,
  ): Promise<{ result: 'attached'; identity: VerifiedProcessIdentity } | { result: string }>;
}

function hasOwnCommand(host: ProcessHost): host is OwnCommandCapableHost {
  return typeof (host as Partial<OwnCommandCapableHost>).ownCommand === 'function';
}

export interface ChildProcessCustody {
  readonly key: string;
  readonly attached: Promise<VerifiedProcessIdentity | undefined>;
  /** True only once `ownCommand` confirmed job attachment on `ProcessHost`. */
  isJobAttached(): boolean;
  /** The last `remaining` count reported by `terminateTree`, when known. */
  lastTreeRemaining(): number | undefined;
  /** Returns the current live member count in the attached job, or `undefined` if unattached/unreadable. */
  liveMemberCount(): Promise<number | undefined>;
  /**
   * Routes tree termination through `ProcessHost` ONLY when job attachment is confirmed (`isJobAttached() === true`).
   * Returns `true` ONLY when `terminateTree` explicitly reports `result === 'ended' && remaining === 0`.
   * Returns `false` whenever unattached, unavailable, failed, or `remaining !== 0`, so the caller runs its
   * legacy tree kill (`taskkill /T /F`) or reports an unresolved stop — NEVER falls back to root-only `host.terminate`.
   */
  terminateViaHost(options?: { readonly adopt?: boolean }): Promise<boolean>;
  /** Releases any job custody held on `ProcessHost` (waits for any in-flight `terminateViaHost`, idempotent, never throws). */
  release(): Promise<void>;
}

/**
 * Attaches an already-spawned `ChildProcess` to `ProcessHost` custody (A8) so forced tree
 * kills route through the Win32 broker / ProcessHost instead of bare-PID `taskkill.exe`,
 * while degrading cleanly (`terminateViaHost() -> false`) whenever `ProcessHost` is off,
 * unavailable, or did not confirm job attachment.
 */
export function attachChildProcessCustody(input: {
  readonly host: ProcessHost | undefined;
  readonly key: string;
  readonly child: ChildProcess;
  readonly executablePath: string;
  readonly activeProcessLimit?: number;
}): ChildProcessCustody | undefined {
  const { host, key, child, executablePath, activeProcessLimit = 16 } = input;
  const pid = child.pid;
  if (!host || !pid) return undefined;

  let jobAttached = false;
  let released = false;
  let treeRemaining: number | undefined;
  let inFlightTerminate: Promise<boolean> | undefined;

  const attached: Promise<VerifiedProcessIdentity | undefined> = (() => {
    try {
      if (!host.health().ready) return Promise.resolve(undefined);
    } catch {
      return Promise.resolve(undefined);
    }
    if (!hasOwnCommand(host)) {
      return Promise.resolve(undefined);
    }
    return host
      .ownCommand(key, pid, executablePath, activeProcessLimit)
      .then((res) => {
        if (res.result === 'attached' && 'identity' in res && res.identity) {
          jobAttached = true;
          return res.identity;
        }
        return undefined;
      })
      .catch(() => undefined);
  })();

  const isJobAttached = (): boolean => jobAttached;
  const lastTreeRemaining = (): number | undefined => treeRemaining;

  const liveMemberCount = async (): Promise<number | undefined> => {
    if (!jobAttached) return undefined;
    try {
      const snap = await host.members(key);
      if (snap && Array.isArray(snap.members)) return snap.members.length;
    } catch {
      // Unreadable job snapshot -> caller treats as unknown.
    }
    return undefined;
  };

  const release = async (): Promise<void> => {
    if (released) return;
    if (inFlightTerminate) {
      await inFlightTerminate.catch(() => undefined);
    }
    if (released) return;
    await Promise.race([attached, new Promise<void>((r) => setTimeout(r, 200))]);
    if (!jobAttached || released) return;
    released = true;
    try {
      await host.release(key);
    } catch {
      // Best-effort cleanup on exit; never throw into child close handlers.
    }
  };

  const terminateViaHost = (options?: { readonly adopt?: boolean }): Promise<boolean> => {
    const run = (async (): Promise<boolean> => {
      await Promise.race([attached, new Promise<void>((r) => setTimeout(r, 500))]);
      if (!jobAttached) return false;
      let ready = false;
      try {
        ready = host.health().ready;
      } catch {
        ready = false;
      }
      if (!ready) return false;

      // Always call terminateTree when jobAttached is true — even if the root child exited,
      // descendants may still be running inside the broker job.
      try {
        const res = await host.terminateTree(key, { adopt: options?.adopt ?? true });
        if (res.result === 'ended' && res.remaining === 0) {
          treeRemaining = 0;
          released = true;
          return true;
        }
        treeRemaining = typeof res.remaining === 'number'
          ? res.remaining
          : (res.result === 'remaining' ? 1 : undefined);
        return false;
      } catch {
        return false;
      }
    })();
    inFlightTerminate = run;
    void run.finally(() => {
      if (inFlightTerminate === run) inFlightTerminate = undefined;
    });
    return run;
  };

  return { key, attached, isJobAttached, lastTreeRemaining, liveMemberCount, terminateViaHost, release };
}

/**
 * One-shot verified termination through `ProcessHost` for a live `ChildProcess` that was not
 * pre-attached to a broker job (e.g., `leaveRunning` servers or late-bound hosts).
 */
export async function terminateChildViaProcessHost(input: {
  readonly host: ProcessHost | undefined;
  readonly child: ChildProcess;
  readonly executablePath?: string;
}): Promise<boolean> {
  const { host, child, executablePath } = input;
  if (child.exitCode !== null || child.signalCode !== null) return true;
  if (!host || !child.pid) return false;
  let ready = false;
  try {
    ready = host.health().ready;
  } catch {
    ready = false;
  }
  if (!ready) return false;

  const identity = await resolveIdentityForChild(child, executablePath);
  if (!identity) return false;
  try {
    const obs = await host.terminate(identity);
    return obs.state === 'gone';
  } catch {
    return false;
  }
}

async function resolveIdentityForChild(
  child: ChildProcess,
  executablePath?: string,
  cached?: VerifiedProcessIdentity,
): Promise<VerifiedProcessIdentity | undefined> {
  if (cached) return cached;
  const pid = child.pid;
  if (!pid || child.exitCode !== null || child.signalCode !== null) return undefined;
  if (process.platform === 'win32') {
    const obs = await inspectOnce(pid, undefined, false).catch(() => undefined);
    if (obs?.state === 'same' && obs.identity) {
      return {
        pid: obs.identity.pid,
        createdAtNs: obs.identity.createdAt,
        executablePath: obs.identity.executable,
      };
    }
    return undefined;
  }
  if (executablePath) {
    return { pid, createdAtNs: '0', executablePath };
  }
  return undefined;
}
