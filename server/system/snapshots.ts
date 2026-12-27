import fs from 'node:fs';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { pathToFileURL } from 'node:url';
import type { SnapshotReport } from '../../shared/checkouts.js';

/**
 * The install snapshots for the System panel (upgrade plan 1.6, 2026-11-10): how many there are, how much room they
 * take, and what `release.mjs prune --keep 10` would free. The rules live outside the app, in scripts/release-prune.mjs,
 * which the prune command itself uses; this loads that same module from the app's own folder and asks it for its plan,
 * so the app and the command never disagree about what would go. It only plans: nothing here deletes, pins or writes,
 * and the app has no route that prunes.
 *
 * Measuring walks every snapshot (some 15 GB in over a hundred folders when this was written), so it runs in a worker
 * thread of its own with a time limit, never on the thread that serves requests. The first ask starts it and says it is
 * measuring; the answer is kept for ten minutes, and sizes already measured are not walked again.
 */
const KEEP_MS = 10 * 60_000;
const FIRST_WAIT_MS = 4000;
const BOOT = "const { parentPort, workerData } = require('node:worker_threads'); import(workerData.entry).then((m) => parentPort.postMessage({ report: m.pruneReport(workerData.options) })).catch((e) => parentPort.postMessage({ error: String((e && e.message) || e) }));";

type Raw = { dir: string; keep: number; at: string; missing?: string; folderMissing?: boolean; snapshots: number; automatic: number; named: number; bytes: number; otherBytes: number; otherEntries: number; keepCount: number; deleteCount: number; deleteBytes: number; measured: boolean; kept: Record<string, number>; sizes: Record<string, { bytes: number; files: number; links: string[] }> };

export function snapshotReporter(opts: { module: string; repo: string; backups?: string; keep?: number; limitMs?: number }): (fresh?: boolean) => Promise<SnapshotReport> {
  const keep = opts.keep ?? 10, limitMs = opts.limitMs ?? 120_000;
  // The standalone app ships the read-only report without the release CLI.
  const canPrune = fs.existsSync(path.join(path.dirname(opts.module), 'release.mjs'));
  let cached: { at: number; report: SnapshotReport } | undefined, running: Promise<SnapshotReport> | undefined, sizes: Raw['sizes'] = {};
  const unavailable = (reason: string, folderMissing?: boolean): SnapshotReport => ({ available: false, at: new Date().toISOString(), reason, ...(folderMissing ? { folderMissing: true } : {}) });
  const measure = () => new Promise<SnapshotReport>((resolve) => {
    let worker: Worker;
    // the folder is named here, on the main thread: a worker's own environment is a copy made when it starts
    const backups = opts.backups ?? process.env.AGENTIC_OS_BACKUPS;
    try { worker = new Worker(BOOT, { eval: true, workerData: { entry: pathToFileURL(opts.module).href, options: { ...(backups ? { backups } : {}), repo: opts.repo, keep, known: sizes, deadline: Date.now() + limitMs - 5000 } } }); }
    catch (error) { resolve(unavailable(`The snapshots cannot be measured: ${(error as Error).message}.`)); return; }
    let settled = false;
    const finish = (report: SnapshotReport) => { if (settled) return; settled = true; clearTimeout(timer); void worker.terminate(); resolve(report); };
    const timer = setTimeout(() => finish(unavailable('Measuring the snapshots took too long and was stopped; it is tried again on the next look.')), limitMs);
    timer.unref?.();
    worker.unref();
    worker.once('message', (m: { report?: Raw; error?: string }) => {
      if (!m.report) { finish(unavailable(`The snapshots cannot be read: ${m.error ?? 'no answer'}.`)); return; }
      const r = m.report;
      sizes = { ...sizes, ...r.sizes };
      if (r.missing) { finish(unavailable(r.missing, r.folderMissing)); return; }
      finish({ available: true, at: r.at, dir: r.dir, keep: r.keep, snapshots: r.snapshots, automatic: r.automatic, named: r.named, bytes: r.bytes, otherEntries: r.otherEntries, otherBytes: r.otherBytes, measured: r.measured, prune: { count: r.deleteCount, bytes: r.deleteBytes }, kept: r.kept, ...(canPrune ? { command: `node scripts/release.mjs prune --keep ${r.keep}` } : {}) });
    });
    worker.once('error', (error) => finish(unavailable(`The snapshots cannot be read: ${error.message}.`)));
    worker.once('exit', () => finish(unavailable('The snapshots could not be measured: the measuring thread ended without an answer.')));
  });
  return async (fresh = false) => {
    const now = Date.now();
    if (!fs.existsSync(opts.module)) return unavailable('This copy of Lattice Aspect has no scripts/release-prune.mjs, so its install snapshots are not read here.');
    if (cached && !fresh && now - cached.at < KEEP_MS && !running) return cached.report;
    running ??= measure().then((report) => { cached = { at: Date.now(), report }; return report; }).finally(() => { running = undefined; });
    // an answer that is there is given at once while the next is measured; the first ask waits a moment, then says it is measuring
    if (cached && !fresh) return { ...cached.report, measuring: true };
    let timer: NodeJS.Timeout | undefined;
    const first = await Promise.race([running, new Promise<undefined>((resolve) => { timer = setTimeout(() => resolve(undefined), FIRST_WAIT_MS); timer.unref?.(); })]);
    clearTimeout(timer);
    return first ?? { available: false, at: new Date().toISOString(), measuring: true, reason: 'Measuring the install snapshots…' };
  };
}
