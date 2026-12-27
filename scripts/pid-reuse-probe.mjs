/**
 * A bounded probe of how soon Windows hands a freed process number to a new process (open fault 2, 2026-11-23). A full
 * check lost a vitest worker once ("Channel closed", ERR_IPC_CHANNEL_CLOSED). Several test files end, at their end, every
 * stand-in number they recorded that still answers (process.kill(pid, 0) then process.kill(pid)), with no identity check;
 * vitest's forks pool starts a new worker process for every test file. Whether such a kill can reach a worker depends on how
 * soon a number comes back. This starts a stream of short-lived processes, a few at a time, as a test run does, and records
 * for each number it was given whether that number had been one of its own earlier processes, how long after that one
 * ended, and how many of its own starts came between. It sees only its own processes: numbers other programs were given
 * meanwhile are not seen, so what it reports is a lower bound on reuse.
 *
 *   node scripts/job.mjs run --class exclusive --label "<who>: pid reuse probe" --minutes 12 -- node scripts/pid-reuse-probe.mjs --out <file.jsonl>
 *
 * Caps (scripts/probe-fences.ts: below-normal priority, a watchdog at --minutes, at most 10; a stop under 10 GiB free; at
 * most 400 starts counted before each start). At most --at-once processes of its own alive (default 6, at most 8): each a
 * detached `node -e` (no console host) that ends by itself after --life ms (default 300, at most 5000). Nothing is ended by
 * this probe; each process it started ends by itself, and one still there at the end is ended by the handle Node holds.
 *
 * Options: --out <file>; --minutes <1..10> (default 5); --starts <n> (default 360, at most 395); --at-once <1..8> (default 6);
 * --life <ms> (default 300); --load-threads <0..64> (default 0).
 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { spawn } from 'node:child_process';
import { setTimeout } from 'node:timers';
import { fences } from './probe-fences.ts';

const argv = process.argv.slice(2);
const opt = (name) => { const i = argv.indexOf(`--${name}`); return i >= 0 ? argv[i + 1] : undefined; };
const num = (name, fallback, min, max) => { const v = Number(opt(name)); return Number.isFinite(v) && opt(name) !== undefined ? Math.max(min, Math.min(max, v)) : fallback; };
const MINUTES = num('minutes', 5, 1, 10), STARTS = num('starts', 360, 1, 395), AT_ONCE = num('at-once', 6, 1, 8), LIFE = num('life', 300, 0, 5000), THREADS = num('load-threads', 0, 0, 64);
const OUT = path.resolve(opt('out') ?? path.join(os.tmpdir(), `aos-pid-reuse-probe-${Date.now()}.jsonl`));
if (process.platform !== 'win32') { console.error('Windows only.'); process.exit(2); }
const fence = fences({ minutes: MINUTES, threads: THREADS });
const out = fs.openSync(OUT, 'a');
const write = (x) => fs.writeSync(out, JSON.stringify(x) + '\n');
const t0 = performance.now(), now = () => Math.round(performance.now() - t0);

const freed = new Map(); // number -> { at: when its process ended (ms), index: its start index }
const live = new Set();
let index = 0, reused = 0;
const gaps = [], between = [];
async function one() {
  if (!fence.need(1)) return false;
  const i = index++;
  const child = spawn(process.execPath, ['-e', `setTimeout(()=>{},${LIFE})`], { stdio: 'ignore', detached: true, windowsHide: true });
  const pid = child.pid, startedAt = now();
  live.add(child);
  const before = freed.get(pid);
  if (before) { reused++; gaps.push(startedAt - before.at); between.push(i - before.index - 1); write({ reused: pid, index: i, msSinceItEnded: startedAt - before.at, ownStartsBetween: i - before.index - 1 }); freed.delete(pid); }
  await new Promise((resolve) => child.once('close', resolve));
  live.delete(child);
  freed.set(pid, { at: now(), index: i });
  return true;
}
async function main() {
  write({ probe: 'pid-reuse', at: new Date().toISOString(), pid: process.pid, starts: STARTS, atOnce: AT_ONCE, lifeMs: LIFE, loadThreads: THREADS, cpus: os.cpus().length, priority: fence.priority });
  if (THREADS) fence.startLoad();
  const lanes = Array.from({ length: AT_ONCE }, async () => { while (index < STARTS && !fence.stop) if (!(await one())) break; });
  await Promise.all(lanes);
  const sorted = [...gaps].sort((a, b) => a - b), q = (p) => sorted.length ? sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] : null;
  write({ step: 'end', stop: fence.stop || 'starts done', starts: index, numbers: index, reusedOwn: reused, share: index ? Math.round((reused / index) * 1000) / 10 : 0, msSinceEnded: { min: sorted[0] ?? null, p50: q(0.5), p90: q(0.9), max: sorted[sorted.length - 1] ?? null }, ownStartsBetween: { min: between.length ? Math.min(...between) : null, max: between.length ? Math.max(...between) : null }, seconds: Math.round((Date.now() - fence.began) / 1000), cpuBusyPct: fence.cpuBusy() });
}
void main().catch((error) => write({ step: 'error', message: error.message })).finally(async () => {
  await fence.end();
  for (const child of live) if (child.exitCode === null && child.signalCode === null) child.kill();
  fs.closeSync(out);
  console.log(`pid reuse probe: ${fence.stop || 'starts done'}; ${fence.starts} starts; results in ${OUT}`);
  setTimeout(() => process.exit(0), 1000).unref();
});
