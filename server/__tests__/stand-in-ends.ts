import { inspectWindowsProcess } from '../agents/managed/windows-process.js';

/**
 * Stand-in processes a test file started, ended when it is done by their exact identity only (open fault 2, 2026-11-23).
 * Eleven files used to end, at their end, every stand-in number they had recorded that still answered (process.kill(pid, 0),
 * then process.kill(pid)). Windows hands a number out again after a few hundred process starts (scripts/pid-reuse-probe.mjs
 * measured about 13 s on the owner's PC), and vitest's forks pool starts a worker process for every test file, so such a
 * kill could end a new vitest worker (the full check's "Channel closed", ERR_IPC_CHANNEL_CLOSED), another file's stand-in, or
 * any program of the owner's.
 *
 * Here a number is recorded with the moment it was known to be the stand-in's (push, as the arrays these files used). At the
 * end each is looked at once: a process holding it now that was created after that moment is not the stand-in (its number
 * was given out again), and is left alone; one created before it is that process, and is ended by its exact identity
 * (inspectWindowsProcess with end: runtime-job.ts Inspect holds the process while it checks and ends, so the check and the
 * end are of one process). Elsewhere than Windows a number is ended as before.
 */
export class StandIns {
  private readonly known: Array<{ pid: number; at: number }> = [];
  /** Records numbers known now to be stand-ins this file started (or that they started). */
  push(...pids: Array<number | undefined>): number {
    const at = Date.now();
    for (const pid of pids) if (pid && Number.isSafeInteger(pid) && pid > 0) this.known.push({ pid, at });
    return this.known.length;
  }
  /** Ends each one still running as the process it was; a number that is another process's now is left alone. */
  async endAll(): Promise<void> {
    for (const { pid, at } of this.known.splice(0)) {
      if (process.platform !== 'win32') { try { process.kill(pid); } catch { /* it has ended */ } continue; }
      const seen = await inspectWindowsProcess(pid).catch(() => undefined);
      if (seen?.state !== 'same' || !seen.identity) continue;
      // Windows' creation time (100 ns since 1601) in ms since 1970; a second's grace for the two clocks' rounding
      if (Number(BigInt(seen.identity.createdAt) / 10_000n) - 11_644_473_600_000 > at + 1000) continue;
      await inspectWindowsProcess(pid, seen.identity, true).catch(() => undefined);
    }
  }
}
