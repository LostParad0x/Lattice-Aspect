#!/usr/bin/env node
// The everyday check (upgrade plan 1.3, 2026-11-10; Pass 1 speedup 2026-12-05): typecheck, lint and every test file
// except the heavy ones that scripts/heavy-tests.json names, run where the checkout is. It builds nothing, so dist\,
// which the owner’s installed app serves, is not touched and it is safe in the main checkout. It is not the gate: the files
// it leaves out hold most of the suite's time (team worktrees, the managed lifecycle, storage journals) and run only in
// the full check, `npm run check:isolated`, which must pass before anything lands.
//
//   node scripts/check-fast.mjs [--workers 16] [--priority below-normal|normal] [--minutes 12] [--process-margin 400]
//     [--tests-only] [--changed [base]] [--with-heavy] [--timings [file]] [--label <text>] [--lease-wait 30]
//
// The whole run holds a machine-wide light lease (upgrade plan 1.1, scripts/job-lease.mjs): up to three light jobs run
// at once on this PC, and none while a full check or an install holds the exclusive lease. It waits its turn for
// --lease-wait minutes, saying who is in its way, and releases the lease however the run ends. --label says who runs it.
//
// Pre-checks (3x tsc, eslint with content-hashed cache under C:\Temp\aos-checks\eslint-cache, personal, brand) run in
// parallel without shell:true. Tests run under C:\Temp\aos-checks with below-normal priority by default (--priority normal
// is opt-in), a time limit, and a 15 s process watchdog.
// --timings keeps each test file's time (scripts/test-timings-reporter.mjs) in the file named or beside the run's TEMP.
//
// When it ends it leaves a check receipt (Issues and Releases A2, scripts/build-identity.mjs) in the backups folder's
// records/checks/. Writing it never changes the result or the exit code.
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import { clearInterval, clearTimeout, setInterval, setTimeout } from 'node:timers';
import { fileURLToPath } from 'node:url';
import { holdForScript } from './job-lease.mjs';
import { nativeProblem } from './native-ready.mjs';
import { boundedSummary, checkSource, trySourceFingerprint, writeCheckReceipt } from './build-identity.mjs';
import { checkReceiptsBackupsDir } from './install-channel.mjs';
import { parsePriorityFlag } from './check-rerun-helper.mjs';

const repo = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const argv = process.argv.slice(2);
const num = (name, fallback, max) => { const i = argv.indexOf(`--${name}`), v = i >= 0 ? Number(argv[i + 1]) : NaN; return Number.isFinite(v) && v > 0 ? Math.min(max, v) : fallback; };
const priorityArg = parsePriorityFlag(argv, 'below-normal');
if (!priorityArg.ok) {
  console.error(priorityArg.error);
  process.exit(2);
}
const priority = priorityArg.priority;
// Workers: 16 by default on this 32-thread / 62 GB PC with process-margin 400 (the owner, 2026-12-04); time limit and watchdog stay.
const workers = num('workers', 16, 24), minutes = num('minutes', 12, 30), margin = num('process-margin', 400, 600);
const testsOnly = argv.includes('--tests-only');
// --changed [base] (2026-11-25): only the test files vitest finds affected by the files changed since base (where this
// branch left main, unless a commit or branch is given), committed or not. The heavy files stay left out, as in the fast
// tier, unless --with-heavy is given.
const changed = changedFiles(), withHeavy = !!changed && argv.includes('--with-heavy');
const labelAt = argv.indexOf('--label'), label = labelAt >= 0 && argv[labelAt + 1] && !argv[labelAt + 1].startsWith('--') ? argv[labelAt + 1] : changed ? 'the changed-files check' : 'the fast check';
/** Ends the active run in progress, if there is one. */
let endRun;
// Dedicated temp root (Pass 1) outside the user profile; keep CARGO_TARGET_DIR warm at C:\Temp\aos-cargo-target.
const scratch = process.env.LATTICE_BUILD_ROOT?.trim();
if (scratch && (!path.isAbsolute(scratch) || !fs.statSync(scratch).isDirectory())) throw new Error('LATTICE_BUILD_ROOT must be an existing absolute directory');
const base = scratch ? path.join(scratch, 'Checks') : process.platform === 'win32' ? 'C:\\Temp\\aos-checks' : os.tmpdir();
const cargoBase = scratch || (process.platform === 'win32' ? 'C:\\Temp' : os.tmpdir());
const cargoTarget = process.env.CARGO_TARGET_DIR || path.join(cargoBase, scratch ? 'Cargo' : 'aos-cargo-target');
const unbuilt = nativeProblem({ cargoTarget, root: repo });
// a check of a few changed files seldom needs it, so there it is only said
if (unbuilt) { console.error(unbuilt); if (!argv.includes('--changed')) process.exit(2); }
const stamp = new Date().toISOString().replace(/[-:]/g, '').replace(/\..+/, '').replace('T', '-');
const tmp = path.join(base, `aos-fast-${stamp}`), log = path.join(tmp, 'vitest.log');
const timingsAt = argv.indexOf('--timings'), timingsTo = timingsAt >= 0 ? argv[timingsAt + 1] : undefined;
const kept = timingsAt < 0 ? '' : timingsTo && !timingsTo.startsWith('--') ? path.resolve(timingsTo) : `${tmp}.timings.json`;
const timings = kept || path.join(tmp, 'timings.json');
const repoKey = createHash('sha1').update(repo.toLowerCase()).digest('hex').slice(0, 12);
const eslintCacheFile = path.join(base, 'eslint-cache', `fast-${repoKey}.json`);
/** What it said, for the last lines its receipt keeps. */
const said = [];
const say = (...a) => { said.push(a.join(' ')); console.log(...a); };
const processes = () => { try { return process.platform === 'win32' ? execFileSync('tasklist', ['/FO', 'CSV', '/NH'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().split('\n').length : execFileSync('ps', ['-e'], { stdio: ['ignore', 'pipe', 'ignore'] }).toString().split('\n').length; } catch { return 0; } };
const env = { ...process.env, TMP: tmp, TEMP: tmp, NODE_NO_WARNINGS: '1', AOS_TEST_TIMINGS: timings, CARGO_TARGET_DIR: cargoTarget };
const began = Date.now();
const applyPriority = (pid) => {
  if (!pid || priority !== 'below-normal') return;
  try { os.setPriority(pid, os.constants.priority.PRIORITY_BELOW_NORMAL); } catch { /* runs at normal priority */ }
};
const killTree = (child) => {
  if (!child?.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { stdio: 'ignore' });
  else try { child.kill('SIGKILL'); } catch { /* already gone */ }
};

/** What --changed works from: the base commit and the files that differ from it, or undefined without the option. */
function changedFiles() {
  const at = argv.indexOf('--changed');
  if (at < 0) return undefined;
  const git = (...args) => execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'ignore'], timeout: 30_000 }).toString().trim();
  const given = argv[at + 1] && !argv[at + 1].startsWith('-') ? argv[at + 1] : '';
  try {
    let baseCommit = '';
    if (given) baseCommit = git('rev-parse', '--verify', '--quiet', `${given}^{commit}`);
    else for (const from of ['main', 'origin/main']) { try { baseCommit = git('merge-base', 'HEAD', from); if (baseCommit) break; } catch { /* the next one */ } }
    if (!baseCommit) baseCommit = git('rev-parse', 'HEAD');
    const files = [...new Set([...git('diff', '--name-only', baseCommit).split('\n'), ...git('ls-files', '--others', '--exclude-standard').split('\n')].map((f) => f.trim()).filter(Boolean))];
    return { base: baseCommit, short: baseCommit.slice(0, 8), files, notCode: files.filter((f) => !/\.(?:[cm]?[jt]s|[jt]sx)$/.test(f)) };
  } catch (error) {
    console.error(given ? `--changed ${given}: that is not a commit or branch here (${String(error.message).split('\n')[0]}).` : `--changed needs a git checkout (${String(error.message).split('\n')[0]}).`);
    process.exit(2);
  }
}

async function runPreChecks() {
  if (lease.lost) { say('FAIL pre-checks: not run, the lease was lost'); return false; }
  fs.mkdirSync(path.dirname(eslintCacheFile), { recursive: true });
  const specs = [
    { name: 'typecheck:server', args: ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.server.json', '--noEmit'] },
    { name: 'typecheck:client', args: ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.client.json', '--noEmit'] },
    { name: 'typecheck:desktop', args: ['node_modules/typescript/bin/tsc', '-p', 'tsconfig.desktop.json', '--noEmit'] },
    { name: 'lint:eslint', args: ['node_modules/eslint/bin/eslint.js', '.', '--cache', '--cache-strategy', 'content', '--cache-location', eslintCacheFile] },
    { name: 'lint:personal', args: ['scripts/check-personal.mjs'] },
    { name: 'lint:brand', args: ['scripts/check-brand.mjs'] },
    { name: 'lint:host-imports', args: ['scripts/check-host-imports.mjs'] },
  ];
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
    const child = spawn(process.execPath, spec.args, { cwd: repo, env, stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    applyPriority(child.pid);
    active.add(child);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; killTree(child); }, 5 * 60_000);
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
      const ok = !stoppedReason && !timedOut && code === 0;
      const rawOut = Buffer.concat(chunks).toString('utf8').trim();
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
  say(`${allOk ? 'ok  ' : 'FAIL'} pre-checks wall (${Math.round((Date.now() - groupStarted) / 1000)} s)${stoppedReason ? `: ${stoppedReason}` : ''}`);
  return allOk;
}

/** The fast tier's test files: every one but the heavy ones, capped as the full check's are. */
function tests() {
  const heavy = JSON.parse(fs.readFileSync(path.join(repo, 'scripts', 'heavy-tests.json'), 'utf8')).files.map((f) => f.file);
  const gone = heavy.filter((f) => !fs.existsSync(path.join(repo, f)));
  if (gone.length) say(`scripts/heavy-tests.json names ${gone.length} file${gone.length === 1 ? '' : 's'} that no longer exist${gone.length === 1 ? '' : 's'} (${gone.slice(0, 3).join(', ')}): make the list again with scripts/heavy-tests.mjs.`);
  return new Promise((resolve) => {
    const out = fs.openSync(log, 'w');
    const started = Date.now(), baseline = processes();
    const args = ['node_modules/vitest/vitest.mjs', 'run', `--maxWorkers=${workers}`, ...(changed ? [`--changed=${changed.base}`, '--passWithNoTests'] : []), ...(withHeavy ? [] : heavy.map((f) => `--exclude=${f}`)), '--reporter=default', '--reporter=./scripts/test-timings-reporter.mjs'];
    const child = spawn(process.execPath, args, { cwd: repo, env, stdio: ['ignore', out, out], windowsHide: true });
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
      else if (Date.now() - started > minutes * 60_000) stop(`over ${minutes} minutes`);
      else if (lease.lost) stop('the lease was lost');
    }, 15_000);
    child.on('exit', (code) => {
      clearInterval(watch);
      endRun = undefined;
      fs.closeSync(out);
      const colour = new RegExp(`${String.fromCharCode(27)}\\[[0-9;]*m`, 'g');
      const tail = fs.readFileSync(log, 'utf8').replace(colour, '').trim().split('\n');
      const failed = tail.filter((l) => /^\s*(FAIL|×)/.test(l)).slice(0, 30);
      let ok = !why && code === 0, ran = '';
      try {
        const report = JSON.parse(fs.readFileSync(timings, 'utf8'));
        counts = { files: report.fileCount, tests: report.tests, passed: report.passed, failed: report.failed, skipped: report.skipped };
        // the list is only worth its name if vitest really left those files out
        const slipped = withHeavy ? [] : report.files.filter((f) => heavy.includes(f.file));
        if (slipped.length) { ok = false; ran = `: ${slipped.length} heavy file${slipped.length === 1 ? '' : 's'} ran all the same (${slipped.slice(0, 3).map((f) => f.file).join(', ')})`; }
        else if (changed && !report.fileCount) ran = ': no test file is affected by the change';
        else ran = `: ${report.fileCount} files, ${report.tests} tests (${report.passed} passed, ${report.failed} failed, ${report.skipped} skipped); ${changed ? 'the ones vitest found affected by the change; ' : ''}${withHeavy ? 'heavy files included' : `${heavy.length - gone.length} heavy files left to the full check`}; slowest here ${report.files.slice(0, 3).map((f) => `${path.basename(f.file)} ${Math.round(f.seconds)} s`).join(', ')}`;
      } catch { /* the run ended before vitest could report */ }
      say(`${ok ? 'ok  ' : 'FAIL'} tests, ${workers} workers (${((Date.now() - started) / 60_000).toFixed(1)} min; process count peaked ${peak - baseline} over its start)${why ? `: STOPPED, ${why}` : ran}`);
      if (!ok) {
        say([...failed, ...tail.slice(-5)].join('\n'));
        // a failed run's whole log outlives its TEMP, so the assertions can be read before anything is called flaky
        try { fs.copyFileSync(log, `${tmp}.vitest.log`); say(`The run's full log: ${tmp}.vitest.log`); } catch { /* the summary above is what there is */ }
      }
      // the tier grows between full runs (a new test file runs here until a report says it is heavy): say so before it
      // stops finishing, and say what to run, since a run stopped by the clock writes no timings to work from (2026-11-25)
      const took = (Date.now() - started) / 60_000, overTime = /^over \d/.test(why);
      if (changed && overTime) say(`The change touches too much for the changed-files check to finish inside ${minutes} minutes${withHeavy ? ': run it without --with-heavy' : ': run npm run check:fast'}, and leave the heavy files to the full check.`);
      else if (!changed && (overTime || took > minutes * 0.6)) say(`${overTime ? `The tests did not finish inside ${minutes} minutes` : `The tests took ${took.toFixed(1)} of their ${minutes} minutes`}: the fast tier has outgrown its limit. Move its slowest files to the full check:\n  node scripts/check-fast.mjs --tests-only --minutes ${Math.min(30, Math.max(20, minutes * 2))} --timings "${path.join(base, 'fast-timings.json')}"\n  node scripts/heavy-tests.mjs "${path.join(base, 'fast-timings.json')}" --from-fast --write`);
      if (kept) say(fs.existsSync(kept) ? `Each test file's time: ${kept}` : `No timings were written to ${kept} (the run ended before vitest could report).`);
      resolve(ok);
    });
  });
}

// A light job: it runs beside two others like it, and waits while a full check or an install holds the exclusive lease.
// The limit recorded with the lease is this run's own worst case: the tests' minutes and five each for typecheck and lint.
const lease = await holdForScript({ class: 'light', label, command: `node scripts/check-fast.mjs ${argv.join(' ')}`.trim(), cwd: repo, waitMs: num('lease-wait', 30, 240) * 60_000, limitMs: (minutes + 10) * 60_000, say, stop: (reason) => endRun?.(reason) });
let ok = false, counts;
const startedAt = new Date().toISOString(), sourceBefore = trySourceFingerprint(repo);
try {
  fs.mkdirSync(tmp, { recursive: true });
  if (changed) say(`Changed since ${changed.short}: ${changed.files.length} file${changed.files.length === 1 ? '' : 's'}${changed.files.length ? ` (${changed.files.slice(0, 4).join(', ')}${changed.files.length > 4 ? ', ...' : ''})` : ''}. Only the tests vitest finds affected by them run.${changed.notCode.length ? ` ${changed.notCode.length} of them ${changed.notCode.length === 1 ? 'is' : 'are'} not code it can follow (${changed.notCode.slice(0, 3).join(', ')}${changed.notCode.length > 3 ? ', ...' : ''}): a test that reads ${changed.notCode.length === 1 ? 'it' : 'them'} from disk is not found by this check.` : ''}`);
  ok = (testsOnly || (await runPreChecks())) && (await tests());
  const took = ((Date.now() - began) / 60_000).toFixed(1);
  if (changed) say(ok ? `\nThe changed-files check passed in ${took} min${testsOnly ? ' (tests only)' : ''}. It ran only what the change since ${changed.short} affects, following imports${withHeavy ? '' : ', without the heavy files'}: it is not the fast check (npm run check:fast) and not the gate (npm run check:isolated), which must pass before anything lands.` : `\nThe changed-files check FAILED at the step above (${took} min).`);
  else say(ok ? `\nThe fast check passed in ${took} min${testsOnly ? ' (tests only)' : ''}. It is not the gate: npm run check:isolated runs the heavy files and the builds as well, and must pass before anything lands.` : `\nThe fast check FAILED at the step above (${took} min).`);
} catch (error) {
  say(`The check could not run: ${error.message}`);
} finally {
  // the run's own TEMP: every test file has already removed its folder inside it
  fs.rmSync(tmp, { recursive: true, force: true });
  lease.release();
}
// the check's receipt (A2): a record of the result, never a part of it; nothing here throws or changes the exit code
try {
  const written = writeCheckReceipt(checkReceiptsBackupsDir(repo, process.env), { collector: 'check-fast', command: `node scripts/check-fast.mjs ${argv.join(' ')}`.trim().slice(0, 400), label: label.slice(0, 200), startedAt, endedAt: new Date().toISOString(), exitCode: ok ? 0 : 1, result: ok ? 'passed' : 'failed', source: checkSource(repo, sourceBefore, trySourceFingerprint(repo)), ...(counts && Object.values(counts).every(Number.isInteger) ? { tests: counts } : {}), summary: boundedSummary(said.join('\n')) });
  console.log(written.id ? `Check receipt: ${written.id}` : `No check receipt was written (${written.error}).`);
} catch { /* a record, never a gate */ }
process.exit(ok ? 0 : 1);
