import childProcess from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterAll, beforeEach, expect, vi } from 'vitest';
import { assertOpenCodeProbeFileRemoved, initializeOpenCodeProbeFileSandbox } from '../agents/managed/opencode-probe-sandbox.js';
import { runFileEnd } from './file-end.js';

/**
 * Which file each worker process runs (open fault 2, 2026-11-23: a full check once lost a worker, "Channel closed", and its
 * log could not say which file or which process). The full check names a log base path in AOS_TEST_WORKER_LOG
 * (scripts/check-isolated.mjs); each worker writes to its own per-PID file (`<base>.<pid>`) through a kept-open fd to
 * avoid cross-process NTFS lock contention on every beforeEach, while still flushing directly to OS buffers so a crashed
 * worker leaves a start with no end. Nothing is written without AOS_TEST_WORKER_LOG.
 */
const workerLog = process.env.AOS_TEST_WORKER_LOG;
const workerLogFile = workerLog ? `${workerLog}.${process.pid}` : '';
let workerLogFd: number | undefined;
const closeWorkerLogFd = () => {
  if (workerLogFd === undefined) return;
  const fd = workerLogFd;
  workerLogFd = undefined;
  try { fs.closeSync(fd); } catch { /* ignore */ }
};
const mark = (event: 'start' | 'end' | 'test' | 'disconnect' | 'exit', test?: string) => {
  if (!workerLogFile) return;
  let file = ''; try { file = path.relative(process.cwd(), expect.getState().testPath ?? ''); } catch { /* unknown */ }
  const line = JSON.stringify({ pid: process.pid, file, event, ...(test ? { test: test.slice(0, 160) } : {}), at: new Date().toISOString() }) + '\n';
  try {
    if (workerLogFd !== undefined) {
      fs.writeSync(workerLogFd, line);
    } else if (event === 'disconnect' || event === 'exit') {
      fs.appendFileSync(workerLogFile, line);
    } else {
      workerLogFd = fs.openSync(workerLogFile, 'a');
      fs.writeSync(workerLogFd, line);
    }
  } catch { /* a record, never a gate */ }
};
mark('start');
// and each test as it starts, so a worker that dies shows which test each worker was in (a lost worker of 2026-11-23 left
// only its file)
beforeEach((context) => { mark('test', context.task.name); });
// and how a worker's channel to vitest ended: one whose channel is closed under it while it runs writes 'disconnect'; one
// that exits by itself writes 'exit' with its code. vitest ends a finished file's worker from outside, so a finished file
// shows 'end' and neither; a worker lost in the middle of a file with neither was ended from outside (or crashed natively)
if (workerLogFile) {
  process.once('disconnect', () => mark('disconnect'));
  process.once('exit', (code) => {
    mark('exit', `code ${code}`);
    closeWorkerLogFd();
  });
}

/**
 * Default Windows OS probe stubs for tests (Pass 1 speedup): avoids spawning PowerShell (System.IO.DriveInfo in
 * server/mcp-gateway/clients.ts) and System32 subst.exe / net.exe (driveTargets in server/agents/managed/path-policy.ts)
 * across unrelated unit/service tests. Implemented as plain non-Vitest-spy wrappers so tests that capture
 * `const real = childProcess.spawnSync; vi.spyOn(childProcess, 'spawnSync').mockImplementation(...)` never recurse
 * infinitely and vi.restoreAllMocks() restores cleanly. Dedicated probe suites (mcp-gateway.test.ts and
 * direct-writes-review3.test.ts) skip the respective stub so real OS probe tests remain intact.
 */
let restoreProbeStubs: (() => void) | undefined;
if (process.platform === 'win32' && process.env.AOS_TEST_REAL_OS_PROBES !== '1') {
  let currentTestFile = '';
  try { currentTestFile = path.basename(expect.getState().testPath ?? ''); } catch { /* unknown */ }
  const cp = childProcess as { execFileSync: typeof childProcess.execFileSync; spawnSync: typeof childProcess.spawnSync };
  const origExecFileSync = cp.execFileSync;
  const origSpawnSync = cp.spawnSync;
  let wrappedExec = false;
  let wrappedSpawn = false;

  if (currentTestFile !== 'mcp-gateway.test.ts') {
    cp.execFileSync = ((file: string, ...rest: unknown[]) => {
      const args = rest[0];
      if (Array.isArray(args) && args.some((arg) => typeof arg === 'string' && arg.includes('System.IO.DriveInfo'))) {
        return JSON.stringify({ type: 3, format: 'NTFS' });
      }
      return (origExecFileSync as (...a: unknown[]) => unknown)(file, ...rest);
    }) as typeof childProcess.execFileSync;
    wrappedExec = true;
  }

  if (currentTestFile !== 'direct-writes-review3.test.ts') {
    const sys32 = path.join(process.env.SystemRoot ?? 'C:\\Windows', 'System32');
    const substExe = path.join(sys32, 'subst.exe').toLowerCase();
    const netExe = path.join(sys32, 'net.exe').toLowerCase();
    cp.spawnSync = ((cmd: string, ...rest: unknown[]) => {
      if (typeof cmd === 'string') {
        const lower = cmd.toLowerCase();
        const args = Array.isArray(rest[0]) ? (rest[0] as unknown[]) : undefined;
        const isSubst = lower === substExe && (!args || args.length === 0);
        const isNetDrive = lower === netExe && Array.isArray(args) && args.length === 1 && (args[0] === 'use' || args[0] === 'share');
        if (isSubst || isNetDrive) {
          return { pid: 0, output: [null, '', ''], stdout: '', stderr: '', status: 0, signal: null };
        }
      }
      return (origSpawnSync as (...a: unknown[]) => unknown)(cmd, ...rest);
    }) as typeof childProcess.spawnSync;
    wrappedSpawn = true;
  }

  if (wrappedExec || wrappedSpawn) {
    restoreProbeStubs = () => {
      if (wrappedExec) cp.execFileSync = origExecFileSync;
      if (wrappedSpawn) cp.spawnSync = origSpawnSync;
    };
  }
}

/**
 * Every test file runs with a TEMP of its own: a fresh folder inside the one the run started with (vitest setupFiles).
 * tmpDir(), direct mkdtemp calls, the service's own scratch and profile folders, and stand-in CLIs (they inherit the
 * environment) all land there. After the file's last hook, pass or fail, the contexts it opened are closed and the folder
 * is removed. Tests that inspect leftovers still see them while the file runs; nothing outlives the file.
 */
const vars = ['TEMP', 'TMP', 'TMPDIR', 'GIT_CEILING_DIRECTORIES', 'AGENTIC_OS_CLAUDE_PROJECTS', 'AGENTIC_OS_CODEX_SESSIONS', 'AGENTIC_OS_CLAUDE_APP_SESSIONS', 'AGENTIC_OS_CLAUDE_SESSIONS', 'AGENTIC_OS_ANTIGRAVITY_DIRS', 'AGENTIC_OS_GROK_SESSIONS', 'AGENTIC_OS_CURSOR_USER', 'AOS_LEASES_DIR', 'AOS_JOB_LEASE', 'AOS_UPDATE_MARKER', 'AGENTIC_OS_BACKUPS', 'AGENTIC_OS_WORK', 'AOS_GATEWAY_STATUS', 'AOS_ISSUES_INBOX', 'AGENTIC_OS_MODULE_DEFAULTS', 'AOS_TEST_NO_REAL_OPENCODE_PROBES', 'AOS_TEST_REAL_OS_PROBES'] as const;
const outer = Object.fromEntries(vars.map((name) => [name, process.env[name]]));
const sandbox = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-vt-'));
for (const name of ['TEMP', 'TMP', 'TMPDIR'] as const) process.env[name] = sandbox;
process.env.AOS_TEST_NO_REAL_OPENCODE_PROBES = '1';
const resetOpenCodeProbeSandbox = initializeOpenCodeProbeFileSandbox(sandbox, [fileURLToPath(new URL('./fixtures/fake-opencode.mjs', import.meta.url))]);
// And Git (review of 2026-11-11): no Git call looks for a repository above the file's own folder, whether a test makes it or
// a stand-in, the service or the evidence worker makes it for one (they inherit this environment, and git.ts passes it on).
// TEMP can be inside a home folder that is itself a Git repository, as on the PC this was measured on: a test folder that is
// not a repository of its own was then taken to be part of the home folder's, its Git calls ran there, and the fences that
// a few files set one by one did not cover the rest. A test that names its own ceiling still wins.
process.env.GIT_CEILING_DIRECTORIES = sandbox;
// The provider stores too (2026-11-05): without these, every test that starts the service or an agents service scans the
// real ~/.claude/projects and ~/.codex/sessions at startup. On the owner’s PC that scan had grown to 2 seconds of blocked event
// loop, so lifecycle.test's 2-second health probe answered "occupied", and tests were reading real transcripts. A test
// that sets its own folders still wins: it assigns these after this file runs.
const stores = { AGENTIC_OS_CLAUDE_PROJECTS: 'claude-projects', AGENTIC_OS_CODEX_SESSIONS: path.join('codex', 'sessions'), AGENTIC_OS_CLAUDE_APP_SESSIONS: 'claude-app', AGENTIC_OS_CLAUDE_SESSIONS: 'claude-sessions', AGENTIC_OS_ANTIGRAVITY_DIRS: 'antigravity', AGENTIC_OS_GROK_SESSIONS: path.join('grok', 'sessions'), AGENTIC_OS_CURSOR_USER: path.join('cursor', 'user') } as const;
for (const [name, sub] of Object.entries(stores)) {
  const dir = path.join(sandbox, 'stores', sub);
  fs.mkdirSync(dir, { recursive: true });
  process.env[name] = dir;
}
// The heavy-job leases too (upgrade plan 1.1): a test, or a script a test starts, reads and takes leases in the file's
// own folder, never in the real ~/.agentic-os/leases, and is not counted as running inside the lease of the check that
// runs the suite. A test that names its own folder still wins.
process.env.AOS_LEASES_DIR = path.join(sandbox, 'leases');
delete process.env.AOS_JOB_LEASE;
// And the install's "updating" marker (upgrade plan 1.5): a test, a gateway a test starts, or a script a test runs reads
// and writes it in the file's own folder, never the real ~/.agentic-os/updating.json.
process.env.AOS_UPDATE_MARKER = path.join(sandbox, 'updating.json');
// And the install snapshots (upgrade plan 1.6): release.mjs run without --backups, and the app's reading of what a prune
// would free, look in the file's own folder, never the real backups folder. Nothing in it exists until a test makes it.
process.env.AGENTIC_OS_BACKUPS = path.join(sandbox, 'backups');
// And the folders of agents made without a project (2026-12-23): in the file's own folder, never the real local one.
process.env.AGENTIC_OS_WORK = path.join(sandbox, 'work');
// And the gateway's published status (upgrade plan 1.7): a gateway a test starts writes it, and a health check a test
// runs reads it, in the file's own folder, never the real ~/.agentic-os/gateway-status.json.
process.env.AOS_GATEWAY_STATUS = path.join(sandbox, 'gateway-status.json');
// And the issues drop folder (2026-11-20, server/issues/drop-folder.ts): a service a test makes, and scripts/file-issues.mjs
// run by a test, read and write it in the file's own folder, never the real ~/.agentic-os/issues-inbox. Nothing is made
// there until a pass reads it.
process.env.AOS_ISSUES_INBOX = path.join(sandbox, 'issues-inbox');
// And the modules (upgrade plan 5.2): a data folder with no config.json is a new install, which has the Remote door and
// the MCP gateway off. A test's data folder is not a newcomer's, so every module starts on, as it did before 5.2; the
// tests of the new-install switches unset this themselves. AGENTIC_OS_MODULES_OFF still switches modules off on top.
process.env.AGENTIC_OS_MODULE_DEFAULTS = 'all';

afterAll(async () => {
  try {
    vi.useRealTimers();
    const errors = await runFileEnd(20_000);
    try {
      // The retries cover files and folders still emptying. They do not cover a folder that a live process has as its working
      // directory: rmdir answers EBUSY and rmSync throws at once (Node 22, measured 0 to 1 ms), so a test file must wait for
      // the processes it started to end.
      fs.rmSync(sandbox, { recursive: true, force: true, maxRetries: 20, retryDelay: 100 });
      assertOpenCodeProbeFileRemoved();
    } catch (error) {
      const notes = errors.map((e) => `\n  while closing: ${(e as Error)?.message ?? e}`).join('');
      throw new Error(`The test file's TEMP could not be removed: ${(error as Error).message}${notes}`);
    }
  } finally {
    restoreProbeStubs?.();
    resetOpenCodeProbeSandbox();
    for (const name of vars) {
      if (outer[name] === undefined) delete process.env[name];
      else process.env[name] = outer[name];
    }
    mark('end');
    closeWorkerLogFd();
  }
}, 300_000);
