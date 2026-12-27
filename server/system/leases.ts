import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import type { LeaseReport, LeaseStatus } from '../../shared/leases.js';

/**
 * The heavy-job leases for the System panel (upgrade plan 1.1, 2026-11-10). The lease lives outside the app, in
 * scripts/job-lease.mjs: plain Node that any script on this PC can use whether or not Agentic OS runs. So that there is
 * one reading of the folder and one table of job classes, this loads that same module from the app's own folder and
 * asks it. It only reads: nothing here takes, releases, recovers or cancels a lease, and the module's status() changes
 * no file. A copy of the app without the module (or a folder that cannot be read) answers "not available" with the reason.
 *
 * The app's own agent turns are not leased: they keep their slots (FairSlots in agents/runner.ts) and their process
 * custody (agents/managed/custody.ts). The lease is for heavy commands, most of them started outside the app.
 */
type LeaseModule = { status(options?: { dir?: string }): LeaseStatus };

export function leaseReporter(appRoot: string, dir?: string): () => Promise<LeaseReport> {
  const file = path.join(appRoot, 'scripts', 'job-lease.mjs');
  let loading: Promise<LeaseModule> | undefined, cached: { at: number; report: LeaseReport } | undefined;
  return async () => {
    const now = Date.now();
    if (cached && now - cached.at < 900) return cached.report;
    let report: LeaseReport;
    try {
      if (!fs.existsSync(file)) throw new Error('this copy of Lattice Aspect has no scripts/job-lease.mjs');
      loading ??= import(pathToFileURL(file).href) as Promise<LeaseModule>;
      report = { available: true, ...(await loading).status(dir ? { dir } : {}) };
    } catch (error) {
      loading = undefined;
      report = { available: false, at: new Date(now).toISOString(), reason: `The heavy-job leases cannot be read: ${(error as Error).message}.` };
    }
    cached = { at: now, report };
    return report;
  };
}
