#!/usr/bin/env node
// The full check on an isolated copy of this checkout (2026-11-09; Pass 1 speedup 2026-12-05). `npm run check` in the
// repository itself rebuilds dist\, which the owner’s installed app serves, and the full suite at vitest's default workers
// starves the PC and times out unrelated tests. This runs the same steps on a copy under C:\Temp\aos-checks, with hard
// limits, and leaves nothing behind:
//
//   node scripts/check-isolated.mjs [--workers 16] [--heavy-workers 8] [--single-pass] [--priority below-normal|normal]
//     [--minutes 40] [--process-margin 400] [--no-rerun] [--keep] [--skip-tests] [--timings [file]] [--label <text>] [--lease-wait 30]
//
// --timings also writes how long each test file took (scripts/test-timings-reporter.mjs), to the file named or, with no
// name, under C:\Temp\aos-checks\aos-check-<stamp>.timings.json, where it outlives the copy. scripts/heavy-tests.mjs reads it.
//
// The whole run holds the machine-wide exclusive lease (upgrade plan 1.1, scripts/job-lease.mjs): one full check, install
// or other heavy job at a time on this PC. It waits its turn for --lease-wait minutes, saying who holds the lease, makes
// its copy only once the lease is its own, and releases it however the run ends. --label says who runs it.
//
// The copy is what git tracks (its index) with the working tree's changed and new files laid over it (so uncommitted work is
// what gets checked), in a throwaway git repository of its own (the Git-evidence tests need one), with node_modules as a
// link to this checkout's. Without --keep, the copy reuses a stable path (C:\Temp\aos-checks\current) so ESLint's content-hashed
// cache hits across runs. Pre-checks (3x tsc, eslint, personal, brand, licences) and post-test builds (client, server, desktop)
// run in parallel; tests run in two buckets (light at --workers, heavy at --heavy-workers) unless --single-pass is set,
// at below-normal priority by default (keeping the desktop responsive; --priority normal is opt-in) with a 15 s process
// watchdog and single 4-worker auto-rerun for failed files. Nothing here touches dist\, data\ or the installed app.
//
// When it ends it leaves a check receipt (Issues and Releases A2, scripts/build-identity.mjs) in the backups folder's
// records/checks/. Writing it never changes the result or the exit code.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { clearInterval, clearTimeout, setInterval, setTimeout } from 'node:timers';
import { fileURLToPath } from 'node:url';
import { holdForScript } from './job-lease.mjs';
import { copyServerData } from './server-data.mjs';
import { nativeProblem } from './native-ready.mjs';
import { boundedSummary, excludedSource, fingerprintOf, treeFiles, trySourceFingerprint, writeCheckReceipt } from './build-identity.mjs';
import { checkReceiptsBackupsDir } from './install-channel.mjs';
import {
  MAX_AUTO_RERUN_FILES,
  applyRerunToTimings,
  classifyRerunOutcome,
  exportMergedWorkerLog,
  extractFailedFilesFromTimings,
  formatTimingsJson,
  mergeTimingsReports,
  parsePriorityFlag,
  unfinishedFiles,
} from './check-rerun-helper.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const num = (name, fallback, max) => { const i = argv.indexOf(`--${name}`), v = i >= 0 ? Number(argv[i + 1]) : NaN; return Number.isFinite(v) && v > 0 ? Math.min(max, v) : fallback; };
const priorityArg = parsePriorityFlag(argv, 'below-normal');
if (!priorityArg.ok) {
  console.error(priorityArg.error);
  process.exit(2);
}
// Priority defaults to below-normal so desktop interaction stays responsive while the full check runs; --priority normal is opt-in.
const priority = priorityArg.priority;
// Two-bucket defaults on this 16-core / 32-thread / 62 GB PC: 16 workers for the light bucket, 8 for scripts/heavy-tests.json
// to avoid NTFS/subprocess thrashing. Any files that fail either pass are rerun once at 4 workers inside the same time limit
// and watchdog; files that pass on rerun are recorded in the receipt as passedOnRerun.
const workers = num('workers', 16, 24), heavyWorkers = num('heavy-workers', 8, 16), minutes = num('minutes', 40, 90), margin = num('process-margin', 400, 600);
const keep = argv.includes('--keep'), skipTests = argv.includes('--skip-tests'), noRerun = argv.includes('--no-rerun'), singlePass = argv.includes('--single-pass');
const labelAt = argv.indexOf('--label'), label = labelAt >= 0 && argv[labelAt + 1] && !argv[labelAt + 1].startsWith('--') ? argv[labelAt + 1] : 'the full check';
/** Ends the active child process(es), if any are running. */
let endRun;
// Dedicated temp root (Pass 1) outside the user profile so a narrow Defender exclusion covers check runs without excluding all of C:\Temp.
const scratch = process.env.LATTICE_BUILD_ROOT?.trim();
if (scratch && (!path.isAbsolute(scratch) || !fs.statSync(scratch).isDirectory())) throw new Error('LATTICE_BUILD_ROOT must be an existing absolute directory');
const base = scratch ? path.join(scratch, 'Checks') : process.platform === 'win32' ? 'C:\\Temp\\aos-checks' : os.tmpdir();
const cargoBase = scratch || (process.platform === 'win32' ? 'C:\\Temp' : os.tmpdir());
const cargoTarget = process.env.CARGO_TARGET_DIR || path.join(cargoBase, scratch ? 'Cargo' : 'aos-cargo-target');
const unbuilt = skipTests ? undefined : nativeProblem({ cargoTarget });
if (unbuilt) { console.error(unbuilt); process.exit(2); }
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
const artifactBase = path.join(base, `aos-check-${stamp}`);
const copy = keep ? artifactBase : path.join(base, 'current');
const tmp = keep ? `${copy}-tmp` : path.join(base, 'current-tmp');
const link = path.join(copy, 'node_modules');
const timingsAt = argv.indexOf('--timings'), timingsTo = timingsAt >= 0 ? argv[timingsAt + 1] : undefined;
const timings = timingsAt < 0 ? '' : timingsTo && !timingsTo.startsWith('--') ? path.resolve(timingsTo) : `${artifactBase}.timings.json`;
const eslintCacheFile = path.join(base, 'eslint-cache', 'isolated.json');
/** What it said, for the last lines its receipt keeps. */
const said = [];
const say = (...a) => { said.push(a.join(' ')); console.log(...a); };
const git = (cwd, ...args) => execFileSync('git', ['-c', 'core.autocrlf=false', ...args], { cwd, stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 256 * 1024 * 1024 });
const processes = () => { try { return process.platform === 'win32' ? execFileSync('tasklist', ['/FO', 'CSV', '/NH'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().split('\n').length : execFileSync('ps', ['-e'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().split('\n').length; } catch { return 0; } };
const linkPresent = () => { try { fs.lstatSync(link); return true; } catch { return false; } };
const applyPriority = (pid) => {
  if (!pid || priority !== 'below-normal') return;
  try { os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* runs at normal priority */ }
};
const killTree = (child) => {
  if (!child?.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else try { child.kill('SIGKILL'); } catch { /* already gone */ }
};

/** Removes the copy. The node_modules link goes first, as a link only; if it cannot be removed, nothing else is deleted. */
function removeCopy() {
  try {
    if (linkPresent()) fs.rmdirSync(link);
  } catch (error) {
    say(`The node_modules link could not be removed (${error.message}); ${copy} is left as it is. Remove the link with rmdir, never by deleting through it.`);
    return false;
  }
  if (linkPresent() || !fs.existsSync(path.join(repo, 'node_modules', 'vitest'))) {
    say(`Not deleting ${copy}: the link is still there, or this checkout's node_modules does not look whole.`);
    return false;
  }
  fs.rmSync(copy, { recursive: true, force: true });
  fs.rmSync(tmp, { recursive: true, force: true });
  return true;
}

function makeCopy() {
  fs.mkdirSync(base, { recursive: true });
  if (fs.existsSync(copy) || fs.existsSync(tmp) || linkPresent()) {
    if (keep) throw new Error(`${copy} exists`);
    if (!removeCopy() || fs.existsSync(copy)) throw new Error(`Could not clean previous isolated copy at ${copy}`);
  }
  fs.mkdirSync(copy, { recursive: true });
  // every tracked file, written out by git itself (no archive tool: the tar on a Git Bash PATH reads "C:" as a host)
  git(repo, 'checkout-index', '-a', '-f', `--prefix=${copy.replace(/\\/g, '/')}/`);
  // the working tree over it: changed and new files copied, deleted ones removed
  const changed = git(repo, 'ls-files', '-m', '-o', '--exclude-standard', '-z').toString().split('\0').filter(Boolean);
  for (const rel of changed) {
    const from = path.join(repo, rel), to = path.join(copy, rel);
    if (fs.existsSync(from)) { fs.mkdirSync(path.dirname(to), { recursive: true }); fs.copyFileSync(from, to); } else fs.rmSync(to, { force: true });
  }
  fs.symlinkSync(path.join(repo, 'node_modules'), link, 'junction');
  // one test reads this script, which git ignores with the rest of qa\
  const audit = path.join(repo, 'qa', 'theme-audit.mjs');
  if (fs.existsSync(audit)) { fs.mkdirSync(path.join(copy, 'qa'), { recursive: true }); fs.copyFileSync(audit, path.join(copy, 'qa', 'theme-audit.mjs')); }
  git(copy, 'init', '-q');
  git(copy, 'add', '-A');
  git(copy, '-c', 'user.name=check', '-c', 'user.email=check@localhost', '-c', 'commit.gpgsign=false', 'commit', '-q', '-m', 'isolated copy for the full check');
  fs.mkdirSync(tmp, { recursive: true });
  return changed.length;
}

// Keep CARGO_TARGET_DIR pointed at the existing warm C:\Temp\aos-cargo-target so Rust builds stay cached.
const env = { ...process.env, TMP: tmp, TEMP: tmp, NODE_NO_WARNINGS: '1', CARGO_TARGET_DIR: cargoTarget };

/** Runs a group of Node-based steps in parallel without shell:true, printing per-step and group wall times cleanly. */
async function runParallelGroup(groupName, specs) {
  if (lease.lost) { say(`FAIL ${groupName}: not run, the lease was lost`); return false; }
  const groupStarted = Date.now();
  const active = new Set();
  let stoppedReason = '';
  const stopAll = (reason) => {
    stoppedReason = reason || 'stopped';
    for (const child of active) killTree(child);
  };
  endRun = stopAll;
  const watch = setInterval(() => {
    if (lease.lost) stopAll('the lease was lost');
  }, 5000);

  const runOne = (spec) => new Promise((resolve) => {
    const started = Date.now();
    const chunks = [];
    let bytes = 0;
    const cap = 4 * 1024 * 1024;
    const child = spawn(process.execPath, spec.args, { cwd: copy, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    applyPriority(child.pid);
    active.add(child);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, spec.timeoutMs ?? 15 * 60_000);
    const onData = (buf) => {
      if (bytes >= cap) return;
      chunks.push(buf);
      bytes += buf.length;
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', onData);
    child.on('error', (err) => {
      clearTimeout(timer);
      active.delete(child);
      resolve({ name: spec.name, ok: false, elapsedSec: Math.round((Date.now() - started) / 1000), output: err.message });
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      active.delete(child);
      let ok = !stoppedReason && !timedOut && code === 0;
      let extraErr = '';
      if (ok && spec.afterOk) {
        try { spec.afterOk(); } catch (err) { ok = false; extraErr = `\n${err?.message ?? err}`; }
      }
      const rawOut = `${Buffer.concat(chunks).toString('utf8')}${extraErr}`.trim();
      resolve({
        name: spec.name,
        ok,
        elapsedSec: Math.round((Date.now() - started) / 1000),
        output: timedOut ? `${rawOut}\nTimed out.` : rawOut,
      });
    });
  });

  const results = await Promise.all(specs.map(runOne));
  clearInterval(watch);
  endRun = undefined;
  const allOk = !stoppedReason && !lease.lost && results.every((r) => r.ok);
  for (const r of results) {
    say(`${r.ok ? 'ok  ' : 'FAIL'} ${r.name} (${r.elapsedSec} s)`);
    if (!r.ok && r.output) say(r.output.split(/\r?\n/).slice(-25).join('\n'));
  }
  const groupSec = Math.round((Date.now() - groupStarted) / 1000);
  say(`${allOk ? 'ok  ' : 'FAIL'} ${groupName} wall (${groupSec} s)${stoppedReason ? `: ${stoppedReason}` : ''}`);
  return allOk;
}

function preCheckSpecs() {
  const eslintArgs = ['node_modules/eslint/bin/eslint.js', '.'];
  if (!keep) {
    fs.mkdirSync(path.dirname(eslintCacheFile), { recursive: true });
    // Content strategy hashes file contents so git checkout-index fresh mtimes still hit the cache on C:\Temp\aos-checks\current.
    eslintArgs.push('--cache', '--cache-strategy', 'content', '--cache-location', eslintCacheFile);
  }
  return [
    { name: 'typecheck:server', args: ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.server.json', '--noEmit'] },
    { name: 'typecheck:client', args: ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.client.json', '--noEmit'] },
    { name: 'typecheck:desktop', args: ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.desktop.json', '--noEmit'] },
    { name: 'lint:eslint', args: eslintArgs },
    { name: 'lint:personal', args: ['scripts/check-personal.mjs'] },
    { name: 'lint:brand', args: ['scripts/check-brand.mjs'] },
    { name: 'lint:host-imports', args: ['scripts/check-host-imports.mjs'] },
    { name: 'licences', args: ['scripts/licences.mjs'] },
  ];
}

function buildSpecs() {
  return [
    { name: 'build:client', args: ['node_modules/vite/bin/vite.js', 'build', '--config', 'client/vite.config.ts'] },
    {
      name: 'build:server',
      args: ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.server.json'],
      afterOk: () => {
        copyServerData(copy);
      },
    },
    { name: 'build:desktop', args: ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.desktop.json'] },
  ];
}

/** Runs one vitest pass at the configured priority under the shared time limit, 15 s process watchdog, and lease guard. */
function runVitestPass({ maxWorkers, extraArgs = [], logPath, workerLogPath, timingsPath, deadlineAt, baseline }) {
  return new Promise((resolve) => {
    const out = fs.openSync(logPath, 'w');
    const passStarted = Date.now();
    const args = ['node_modules/vitest/vitest.mjs', 'run', `--maxWorkers=${maxWorkers}`, ...extraArgs, '--reporter=default', '--reporter=./scripts/test-timings-reporter.mjs'];
    const child = spawn(process.execPath, args, { cwd: copy, env: { ...env, AOS_TEST_WORKER_LOG: workerLogPath, AOS_TEST_TIMINGS: timingsPath }, stdio: ['ignore', out, out], windowsHide: true });
    applyPriority(child.pid);
    let peak = baseline, why = '';
    const stop = (reason) => {
      why = reason;
      killTree(child);
    };
    endRun = stop;
    const watch = setInterval(() => {
      const now = processes();
      if (now > peak) peak = now;
      if (baseline && now > baseline + margin) stop(`the process count (${now}) passed its limit (${baseline} + ${margin})`);
      else if (Date.now() > deadlineAt) stop(`over ${minutes} minutes`);
      else if (lease.lost) stop('the lease was lost');
    }, 15_000);
    child.on('exit', (code) => {
      clearInterval(watch);
      endRun = undefined;
      fs.closeSync(out);
      const colour = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
      const tail = fs.readFileSync(logPath, 'utf8').replace(colour, '').trim().split('\n');
      resolve({ code, why, peak, elapsedMs: Date.now() - passStarted, tail });
    });
  });
}

function loadHeavyList() {
  if (singlePass) return { heavyExisting: [], gone: [] };
  const listPath = path.join(copy, 'scripts', 'heavy-tests.json');
  if (!fs.existsSync(listPath)) return { heavyExisting: [], gone: [] };
  try {
    const parsed = JSON.parse(fs.readFileSync(listPath, 'utf8'));
    const unique = [...new Set((parsed.files ?? []).map((f) => String(f?.file ?? '').trim().replace(/\\/g, '/')).filter(Boolean))];
    const heavyExisting = [];
    const gone = [];
    for (const rel of unique) {
      if (fs.existsSync(path.join(copy, rel))) heavyExisting.push(rel);
      else gone.push(rel);
    }
    return { heavyExisting, gone };
  } catch {
    return { heavyExisting: [], gone: [] };
  }
}

function readJsonSafe(file) {
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); } catch { return undefined; }
}

/** The suite: two-bucket (light @ --workers, heavy @ --heavy-workers) or --single-pass, with 15 s watchdog and one 4-worker rerun. */
async function tests() {
  const runScratch = path.join(tmp, '_runner');
  fs.mkdirSync(runScratch, { recursive: true });
  const timingsFile = timings || path.join(runScratch, 'timings.json');
  const started = Date.now(), deadlineAt = started + minutes * 60_000, baseline = processes();
  const { heavyExisting, gone } = loadHeavyList();
  if (gone.length) {
    say(`scripts/heavy-tests.json names ${gone.length} file${gone.length === 1 ? '' : 's'} that no longer exist${gone.length === 1 ? 's' : ''} (${gone.slice(0, 3).join(', ')}): refresh with scripts/heavy-tests.mjs.`);
  }

  const useTwoBuckets = !singlePass && heavyExisting.length > 0;
  const workerLogs = [];
  const failedLogs = [];
  const reportParts = [];
  let overallPeak = baseline;
  let anyWhy = '';
  let allInitialOk = true;

  if (useTwoBuckets) {
    // Pass 1a: light bucket at --workers (default 16)
    const lightLog = path.join(runScratch, 'vitest-light.log');
    const lightWorkerLog = path.join(runScratch, 'workers-light.log');
    const lightTimings = path.join(runScratch, 'timings-light.json');
    workerLogs.push(lightWorkerLog);
    const light = await runVitestPass({
      maxWorkers: workers,
      extraArgs: heavyExisting.map((f) => `--exclude=${f}`),
      logPath: lightLog,
      workerLogPath: lightWorkerLog,
      timingsPath: lightTimings,
      deadlineAt,
      baseline,
    });
    if (light.peak > overallPeak) overallPeak = light.peak;
    const lightReport = readJsonSafe(lightTimings);
    const heavySet = new Set(heavyExisting);
    const slipped = (lightReport?.files ?? []).filter((f) => heavySet.has(String(f.file).replace(/\\/g, '/')));
    const lightOk = !light.why && light.code === 0 && slipped.length === 0;
    const lightFailed = light.tail.filter((l) => /^\s*(FAIL|×)/.test(l)).slice(0, 30);
    say(`${lightOk ? 'ok  ' : 'FAIL'} tests:light, ${workers} workers (${(light.elapsedMs / 60_000).toFixed(1)} min; ${lightReport?.fileCount ?? '?'} files; process count peaked ${light.peak - baseline} over its start)${light.why ? `: STOPPED, ${light.why}` : slipped.length ? `: ${slipped.length} heavy file(s) slipped into light pass` : ''}`);
    say([...lightFailed, ...light.tail.slice(-5)].join('\n'));
    if (lightReport) reportParts.push({ report: lightReport, bucket: 'light', workers });
    if (!lightOk) {
      allInitialOk = false;
      failedLogs.push({ label: 'LIGHT PASS', file: lightLog });
    }
    if (light.why) anyWhy = light.why;

    const lightUnfinished = unfinishedFiles(lightWorkerLog);
    // Pass 1b: heavy bucket at --heavy-workers (default 8), unless light pass was stopped or crashed a worker
    if (!anyWhy && lightUnfinished.length === 0) {
      const heavyLog = path.join(runScratch, 'vitest-heavy.log');
      const heavyWorkerLog = path.join(runScratch, 'workers-heavy.log');
      const heavyTimings = path.join(runScratch, 'timings-heavy.json');
      workerLogs.push(heavyWorkerLog);
      const heavy = await runVitestPass({
        maxWorkers: heavyWorkers,
        extraArgs: heavyExisting,
        logPath: heavyLog,
        workerLogPath: heavyWorkerLog,
        timingsPath: heavyTimings,
        deadlineAt,
        baseline,
      });
      if (heavy.peak > overallPeak) overallPeak = heavy.peak;
      const heavyReport = readJsonSafe(heavyTimings);
      const heavyOk = !heavy.why && heavy.code === 0;
      const heavyFailed = heavy.tail.filter((l) => /^\s*(FAIL|×)/.test(l)).slice(0, 30);
      say(`${heavyOk ? 'ok  ' : 'FAIL'} tests:heavy, ${heavyWorkers} workers (${(heavy.elapsedMs / 60_000).toFixed(1)} min; ${heavyReport?.fileCount ?? '?'} files; process count peaked ${heavy.peak - baseline} over its start)${heavy.why ? `: STOPPED, ${heavy.why}` : ''}`);
      say([...heavyFailed, ...heavy.tail.slice(-5)].join('\n'));
      if (heavyReport) reportParts.push({ report: heavyReport, bucket: 'heavy', workers: heavyWorkers });
      if (!heavyOk) {
        allInitialOk = false;
        failedLogs.push({ label: 'HEAVY PASS', file: heavyLog });
      }
      if (heavy.why) anyWhy = heavy.why;
    }
  } else {
    const log = path.join(runScratch, 'vitest.log');
    const workerLog = path.join(runScratch, 'workers.log');
    const singleTimings = path.join(runScratch, 'timings-single.json');
    workerLogs.push(workerLog);
    const pass1 = await runVitestPass({
      maxWorkers: workers,
      logPath: log,
      workerLogPath: workerLog,
      timingsPath: singleTimings,
      deadlineAt,
      baseline,
    });
    if (pass1.peak > overallPeak) overallPeak = pass1.peak;
    const pass1Report = readJsonSafe(singleTimings);
    const pass1Ok = !pass1.why && pass1.code === 0;
    const failed = pass1.tail.filter((l) => /^\s*(FAIL|×)/.test(l)).slice(0, 30);
    say(`${pass1Ok ? 'ok  ' : 'FAIL'} tests, ${workers} workers (${(pass1.elapsedMs / 60_000).toFixed(1)} min; process count peaked ${pass1.peak - baseline} over its start)${pass1.why ? `: STOPPED, ${pass1.why}` : ''}`);
    say([...failed, ...pass1.tail.slice(-5)].join('\n'));
    if (pass1Report) reportParts.push({ report: pass1Report, bucket: 'all', workers });
    if (!pass1Ok) {
      allInitialOk = false;
      failedLogs.push({ label: 'SINGLE PASS', file: log });
    }
    if (pass1.why) anyWhy = pass1.why;
  }

  let mergedReport;
  if (reportParts.length > 0) {
    const merged = mergeTimingsReports(reportParts, {
      wallSeconds: (Date.now() - started) / 1000,
      reason: allInitialOk ? 'passed' : 'failed',
    });
    mergedReport = merged.report;
    if (merged.overlap.length > 0) {
      allInitialOk = false;
      say(`FAIL tests: ${merged.overlap.length} file(s) ran in both light and heavy buckets (${merged.overlap.slice(0, 5).join(', ')}).`);
    }
    testCounts = { files: mergedReport.fileCount, tests: mergedReport.tests, passed: mergedReport.passed, failed: mergedReport.failed, skipped: mergedReport.skipped };
    fs.mkdirSync(path.dirname(path.resolve(timingsFile)), { recursive: true });
    fs.writeFileSync(timingsFile, formatTimingsJson(mergedReport));
    say(`${allInitialOk ? 'ok  ' : 'FAIL'} tests total (${((Date.now() - started) / 60_000).toFixed(1)} min wall; ${mergedReport.fileCount} files, ${mergedReport.tests} tests; ${mergedReport.workerSeconds} s worker; peak process delta ${overallPeak - baseline})`);
  }

  const unfinished = unfinishedFiles(workerLogs);
  if (unfinished.length) {
    say(`Test files a worker started and did not finish: ${unfinished.slice(0, 8).map((u) => `${u.file || 'unknown'} (worker PID ${u.pid}, started ${u.at}${u.test ? `; last in "${u.test}", from ${u.testAt}` : ''})`).join('; ')}`);
  }
  try {
    const exported = exportMergedWorkerLog(workerLogs, `${artifactBase}.workers.log`);
    if (exported.written) say(`Which worker ran which file: ${artifactBase}.workers.log`);
  } catch { /* none was written */ }
  if (timings) say(fs.existsSync(timings) ? `Each test file's time: ${timings}` : `No timings were written to ${timings} (the run ended before vitest could report).`);
  if (allInitialOk) return true;

  // Keep failed pass logs outliving the copy even when the 4-worker rerun passes, so load timeouts stay inspectable.
  if (failedLogs.length) {
    try {
      const combined = failedLogs.map((entry) => {
        const body = fs.existsSync(entry.file) ? fs.readFileSync(entry.file, 'utf8') : '';
        return failedLogs.length > 1 ? `=== ${entry.label} ===\n${body}` : body;
      }).join('\n');
      fs.writeFileSync(`${artifactBase}.vitest.log`, combined);
      say(`The run's full log: ${artifactBase}.vitest.log`);
    } catch { /* best effort */ }
  }
  if (anyWhy || noRerun) return false;
  if (unfinished.length) {
    say('Skipping 4-worker rerun: one or more test workers did not finish cleanly.');
    return false;
  }
  const extracted = extractFailedFilesFromTimings(timingsFile, copy);
  if (!extracted.ok || extracted.failedFiles.length === 0) {
    say(`Skipping 4-worker rerun: ${extracted.reason ?? 'no failed files were listed in timings'}.`);
    return false;
  }
  if (extracted.failedFiles.length > MAX_AUTO_RERUN_FILES) {
    say(`Skipping 4-worker rerun: ${extracted.failedFiles.length} failed files exceeds the auto-rerun limit of ${MAX_AUTO_RERUN_FILES}.`);
    return false;
  }
  if (deadlineAt - Date.now() < 30_000) {
    say('Skipping 4-worker rerun: less than 30 s left in the time limit.');
    return false;
  }

  const rerunFiles = extracted.failedFiles;
  say(`Rerunning ${rerunFiles.length} failed file${rerunFiles.length === 1 ? '' : 's'} once at 4 workers: ${rerunFiles.join(', ')}`);
  const rerunLog = path.join(runScratch, 'rerun-vitest.log');
  const rerunWorkerLog = path.join(runScratch, 'rerun-workers.log');
  const rerunTimingsFile = path.join(runScratch, 'rerun-timings.json');
  const pass2 = await runVitestPass({ maxWorkers: 4, extraArgs: rerunFiles, logPath: rerunLog, workerLogPath: rerunWorkerLog, timingsPath: rerunTimingsFile, deadlineAt, baseline });
  const rerunTimings = readJsonSafe(rerunTimingsFile);
  const outcome = classifyRerunOutcome({ attempted: rerunFiles, rerunExitCode: pass2.code, rerunWhy: pass2.why, rerunTimings });
  const rerunMin = (pass2.elapsedMs / 60_000).toFixed(1);
  if (outcome.ok) {
    passedOnRerun = outcome.passedOnRerun;
    if (mergedReport && rerunTimings) {
      const updated = applyRerunToTimings(mergedReport, rerunTimings);
      fs.writeFileSync(timingsFile, formatTimingsJson(updated));
      testCounts = { files: updated.fileCount, tests: updated.tests, passed: updated.passed, failed: updated.failed, skipped: updated.skipped };
    }
    say(`ok   rerun, 4 workers (${rerunMin} min; process count peaked ${pass2.peak - baseline} over its start): passed on rerun (${passedOnRerun.length}): ${passedOnRerun.join(', ')}`);
    return true;
  }
  if (outcome.passedOnRerun.length) {
    passedOnRerun = outcome.passedOnRerun;
    say(`Passed on rerun (${outcome.passedOnRerun.length}): ${outcome.passedOnRerun.join(', ')}`);
  }
  say(`FAIL rerun, 4 workers (${rerunMin} min; process count peaked ${pass2.peak - baseline} over its start): still failing (${outcome.stillFailed.length}): ${outcome.stillFailed.join(', ')}${outcome.reason ? ` (${outcome.reason})` : ''}`);
  const rerunFailedLines = pass2.tail.filter((l) => /^\s*(FAIL|×)/.test(l)).slice(0, 20);
  if (rerunFailedLines.length) say(rerunFailedLines.join('\n'));
  try { fs.copyFileSync(rerunLog, `${artifactBase}.rerun.vitest.log`); say(`The rerun's full log: ${artifactBase}.rerun.vitest.log`); } catch { /* best effort */ }
  return false;
}

// One full check at a time on this PC. The limit recorded with the lease is this run's own worst case: the suite's
// minutes and a quarter of an hour for each of the other phases.
const lease = await holdForScript({ class: 'exclusive', label, command: `node scripts/check-isolated.mjs ${argv.join(' ')}`.trim(), cwd: repo, waitMs: num('lease-wait', 30, 240) * 60_000, limitMs: (minutes + 75) * 60_000, say, stop: (reason) => endRun?.(reason) });
let ok = false, source, testCounts, passedOnRerun = [];
const startedAt = new Date().toISOString();
const runBegan = Date.now();
try {
  // the checkout as git sees it a moment before the copy (its commit and whether it is clean), then the copy itself
  const checkout = trySourceFingerprint(repo);
  const overlaid = makeCopy();
  try {
    const copied = treeFiles(copy, (rel) => excludedSource(rel)), fingerprint = fingerprintOf(copied.files);
    source = { ...(checkout?.commit ? { commit: checkout.commit } : {}), clean: !!checkout?.clean && checkout.fingerprint === fingerprint, fingerprint, files: Object.keys(copied.files).length, capture: 'git', ...(checkout && checkout.fingerprint !== fingerprint ? { problem: 'the checkout changed while it was copied: the fingerprint is the copy\'s, the commit the checkout\'s a moment before' } : !checkout ? { problem: 'the checkout\'s commit could not be read' } : {}) };
  } catch (error) { source = { clean: false, problem: `the copy could not be fingerprinted (${error.message})`.slice(0, 300) }; }
  say(`Isolated copy: ${copy} (HEAD ${git(repo, 'rev-parse', '--short', 'HEAD').toString().trim()} with ${overlaid} changed or new files laid over it; priority=${priority}${singlePass ? ', single-pass' : `, workers=${workers}/${heavyWorkers}`})`);
  ok = (await runParallelGroup('pre-checks', preCheckSpecs()))
    && (skipTests || (await tests()))
    && (await runParallelGroup('builds', buildSpecs()));
  const totalMin = ((Date.now() - runBegan) / 60_000).toFixed(1);
  say(ok ? `\nThe full check passed in ${totalMin} min${skipTests ? ' (tests skipped)' : ''}.` : `\nThe full check FAILED at the step above (${totalMin} min).`);
} catch (error) {
  say(`The check could not run: ${error.message}`);
} finally {
  if (keep) say(`Kept: ${copy} (its node_modules is a link: remove that with rmdir before the folder).`);
  else removeCopy();
  lease.release();
}
// the check's receipt (A2): a record of the result, never a part of it; nothing here throws or changes the exit code
try {
  const written = writeCheckReceipt(checkReceiptsBackupsDir(repo, process.env), { collector: 'check-isolated', command: `node scripts/check-isolated.mjs ${argv.join(' ')}`.trim().slice(0, 400), label: label.slice(0, 200), startedAt, endedAt: new Date().toISOString(), exitCode: ok ? 0 : 1, result: ok ? 'passed' : 'failed', source: source ?? { clean: false, problem: 'no copy was made' }, ...(testCounts && Object.values(testCounts).every(Number.isInteger) ? { tests: testCounts } : {}), ...(passedOnRerun.length ? { passedOnRerun } : {}), summary: boundedSummary(said.join('\n')) });
  console.log(written.id ? `Check receipt: ${written.id}` : `No check receipt was written (${written.error}).`);
} catch { /* a record, never a gate */ }
process.exit(ok ? 0 : 1);
