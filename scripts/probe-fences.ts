/**
 * The fences every bounded probe here keeps (scripts/identity-probe.ts, scripts/gateway-probe.mjs; open faults 1 and 2,
 * 2026-11-23), on the owner's PC, where an uncapped probe once locked everything up:
 * - below-normal priority for the probe (its children inherit it), as the full check runs;
 * - a watchdog thread of its own that ends the probe at its hard limit whatever the main thread is doing (Windows then ends
 *   its non-detached children with it, libuv's job), and at once when free memory stays under the floor for 5 s (it tells
 *   the main thread first, which stops starting anything);
 * - a total of process starts, counted before each start (need), and a soft stop 20 s before the hard limit;
 * - the load: busy worker threads inside the probe (threads, not processes), at its priority, which stop at the soft stop.
 * The caller keeps its own count of processes alive at once and its own cleanup. Only erasable types, so Node runs this file
 * as it is (gateway-probe.mjs) and tsx does too (identity-probe.ts).
 */
import os from 'node:os';
import { performance } from 'node:perf_hooks';
import { Worker } from 'node:worker_threads';

export const MAX_STARTS = 400;
export const MIN_FREE = 10 * 2 ** 30;

export interface Fences {
  began: number; hardAt: number; softAt: number; stop: string; starts: number; priority: number | string;
  need(cost: number): boolean; startLoad(): void; cpuBusy(): number; lag(): number; end(): Promise<void>;
}

export function fences({ minutes, threads, maxStarts = MAX_STARTS }: { minutes: number; threads: number; maxStarts?: number }): Fences {
  const began = Date.now(), hardAt = began + minutes * 60_000, softAt = hardAt - 20_000;
  try { os.setPriority(0, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* the priority is recorded */ }
  let priority: number | string = 'unknown';
  try { priority = os.getPriority(0); } catch { /* recorded as unknown */ }
  const flag = new Int32Array(new SharedArrayBuffer(4)), loaders: Worker[] = [];
  let cpuBefore = os.cpus(), lagMax = 0, lagLast = performance.now();
  const lagTimer = setInterval(() => { const now = performance.now(); lagMax = Math.max(lagMax, now - lagLast - 20); lagLast = now; }, 20);
  const f: Fences = {
    began, hardAt, softAt, stop: '', starts: 0, priority,
    /** Counts a start of cost processes, or refuses it (and says why in stop). */
    need(cost) {
      if (f.starts + cost > maxStarts) { f.stop ||= `the total of ${maxStarts} process starts`; return false; }
      if (Date.now() > softAt) { f.stop ||= 'the time limit'; return false; }
      if (f.stop) return false;
      f.starts += cost; return true;
    },
    /** Starts the busy threads (once the probe's own helpers are up). */
    startLoad() {
      for (let i = 0; i < threads; i++) loaders.push(new Worker(`const { workerData } = require('worker_threads'); const flag = new Int32Array(workerData.sab); let x = 1;
while (Atomics.load(flag, 0) === 0 && Date.now() < workerData.end) { for (let i = 0; i < 2000000; i++) x = (x * 1103515245 + 12345) | 0; }`, { eval: true, workerData: { sab: flag.buffer, end: softAt } }));
    },
    /** The whole machine's busy share (all logical processors) since the last call. */
    cpuBusy() {
      const now = os.cpus(); let busy = 0, total = 0;
      now.forEach((c, i) => { const b = cpuBefore[i]!; const d = (k: keyof typeof c.times) => c.times[k] - b.times[k]; const t = d('user') + d('nice') + d('sys') + d('irq') + d('idle'); total += t; busy += t - d('idle'); });
      cpuBefore = now; return total ? Math.round((busy / total) * 100) : 0;
    },
    /** The longest delay this thread's timers met since the last call. */
    lag() { const v = Math.round(lagMax); lagMax = 0; return v; },
    /** Stops the load and the timers (the caller ends its own processes). */
    async end() { Atomics.store(flag, 0, 1); await Promise.all(loaders.map((w) => w.terminate().catch(() => undefined))); clearInterval(lagTimer); },
  };
  const watchdog = new Worker(`const { workerData, parentPort } = require('worker_threads'); const os = require('os'); let told = 0;
setInterval(() => { const now = Date.now(); if (now >= workerData.hardAt) { try { process.kill(process.pid, 'SIGKILL'); } catch {} }
  if (os.freemem() < workerData.minFree) { if (!told) { told = now; parentPort.postMessage({ stop: 'free memory under 10 GiB (' + Math.round(os.freemem() / 2 ** 20) + ' MiB)' }); } else if (now - told > 5000) { try { process.kill(process.pid, 'SIGKILL'); } catch {} } } }, 250);`, { eval: true, workerData: { hardAt, minFree: MIN_FREE } });
  watchdog.on('message', (m: { stop: string }) => { f.stop ||= m.stop; });
  watchdog.unref();
  return f;
}
