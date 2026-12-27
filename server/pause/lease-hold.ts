import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { PauseLevel } from '../../shared/pause.js';

/**
 * The pause's hold on heavy jobs (upgrade plan 1.2, 2026-11-10). The heavy-job lease lives outside the app, in
 * scripts/job-lease.mjs (upgrade plan 1.1): commands started in any terminal take it, whether or not Agentic OS runs.
 * While its owner has paused Agentic OS, the app keeps one file in that lease folder, hold.json, through that same
 * module's setHold and clearHold. While the hold is in force no lease is granted: a waiting job keeps its place and
 * says it is held by a pause. A job that already holds a lease runs on. The hold names this service's PID and is beaten
 * every few seconds; one whose service is gone, or silent for a minute, lapses by itself, so a crash never leaves the
 * PC's heavy jobs held.
 *
 * This is the one file the app writes there. It takes, releases, recovers and cancels no lease (server/system/leases.ts
 * still only reads). A copy of the app without the module leaves heavy jobs unheld and says why.
 */
type HoldModule = {
  setHold(options: { dir?: string; by: string; level: string; since: string }): unknown;
  clearHold(options?: { dir?: string }): boolean;
  status(options?: { dir?: string }): { leases: Array<{ state: string }>; waiters: unknown[] };
};
/** What the folder held at the moment the hold was set or beaten: the jobs that run on, and the ones kept waiting. */
export interface HeldJobs { running: number; waiting: number }

export function leaseHold(appRoot: string, dir?: string): { set(info: { level: PauseLevel; by: string; since: string }): Promise<HeldJobs>; clear(): Promise<void> } {
  const file = path.join(appRoot, 'scripts', 'job-lease.mjs');
  let loading: Promise<HoldModule> | undefined;
  const load = (): Promise<HoldModule> => {
    if (!fs.existsSync(file)) return Promise.reject(new Error('This copy of Lattice Aspect has no scripts/job-lease.mjs, so heavy jobs on this PC are not held.'));
    loading ??= (import(pathToFileURL(file).href) as Promise<HoldModule>).catch((error) => { loading = undefined; throw error; });
    return loading;
  };
  return {
    async set(info) {
      const lease = await load();
      lease.setHold({ ...(dir ? { dir } : {}), by: info.by, level: info.level, since: info.since });
      // read with the same module, as System's Heavy jobs is: a job whose process has ended is not counted as running
      const now = lease.status(dir ? { dir } : {});
      return { running: now.leases.filter((l) => l.state !== 'gone').length, waiting: now.waiters.length };
    },
    async clear() { (await load()).clearHold(dir ? { dir } : {}); },
  };
}

/**
 * Whether this service may hold the PC's heavy jobs at all. Only the service on the app's own data folder does, or one
 * given a lease folder of its own (AOS_LEASES_DIR): a stand-in or a second copy on another data folder shares the real
 * lease folder with everything else on the PC, and pausing it must not hold the real jobs there.
 */
export function mayHoldLeases(config: { appRoot: string; dataDir: string }, env: NodeJS.ProcessEnv = process.env): boolean {
  if (env.AOS_LEASES_DIR) return true;
  const same = (a: string, b: string) => path.resolve(a).toLowerCase() === path.resolve(b).toLowerCase();
  return same(config.dataDir, path.join(config.appRoot, 'data'));
}
