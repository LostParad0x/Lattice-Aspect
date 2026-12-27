import { describe, it, expect, vi, afterAll, afterEach } from 'vitest';
import fs from 'node:fs';
import path from 'node:path';
import type * as ChildProcesses from 'node:child_process';
import type * as WorkerThreads from 'node:worker_threads';

/**
 * `claude agents --json --all` starts on a thread of its own (upgrade plan 0.2b): on the owner’s PC starting the real 243 MB
 * binary holds the thread that calls spawn for about 0.7 s, and that used to be the service's thread
 * (docs/LIVE-ACTIVITY.md). A stand-in only answers after the service's event loop has acknowledged three successive
 * requests. A blocked loop cannot complete the handshake. The spawn spy independently detects any fallback on this thread.
 */
const seen = vi.hoisted(() => ({ starts: 0, threads: 'real' as 'real' | 'refused' | 'broken' | 'stuck', said: '' }));
vi.mock('node:child_process', async (original) => {
  const actual = await original<typeof ChildProcesses>();
  const spawn = ((file: string, argv: string[], ...rest: unknown[]) => {
    if (Array.isArray(argv) && argv.some((a) => /[\\/]fake[\\/]claude\.js$/.test(a))) {
      seen.starts++;
    }
    return (actual.spawn as (...args: unknown[]) => unknown)(file, argv, ...rest);
  }) as typeof actual.spawn;
  const mocked = { ...actual, spawn };
  return { ...mocked, default: mocked };
});
// refused: a thread cannot be created. broken: it is created and ends before it begins the command. stuck: it says it is
// about to start the command (it starts nothing, and writes the file `seen.said` so the test knows it has spoken) and
// then neither answers nor leaves when asked to end.
vi.mock('node:worker_threads', async (original) => {
  const actual = await original<typeof WorkerThreads>();
  const stuck = () => `const { parentPort } = require('node:worker_threads'); parentPort.on('message', (m) => { if (m.type === 'run') { parentPort.postMessage({ type: 'spawning' }); require('node:fs').writeFileSync(${JSON.stringify(seen.said)}, 'said'); } });`;
  class Worker extends actual.Worker {
    constructor(script: string | URL, options?: WorkerThreads.WorkerOptions) {
      if (seen.threads === 'refused') throw new Error('threads are refused here');
      if (seen.threads === 'broken') super("throw new Error('the entry did not load')", { eval: true });
      else if (seen.threads === 'stuck') super(stuck(), { eval: true });
      else super(script, options);
    }
  }
  const mocked = { ...actual, Worker };
  return { ...mocked, default: mocked };
});

import { execFileSync } from 'node:child_process';
import { fakeShim, testApp, tmpDir, waitFor } from './helpers.js';
import { AgentService } from '../agents/service.js';
import { ProcessScope } from '../lib/process-scope.js';
import { resolveBinary } from '../providers/common.js';
import { runCliOffThread } from '../providers/cli-thread.js';

const root = tmpDir('aos-cli-thread-');
afterAll(() => fs.rmSync(root, { recursive: true, force: true }));
afterEach(() => { seen.threads = 'real'; });

const SESSION = 'AAAAAAAA-0000-4000-8000-00000000000A';
// What `agents` answers comes from the file `mode` beside the script; any other first argument is the mode itself.
// `hang <file>` writes its PID to the file and stays. It ends itself after 20 s whatever happens to the test, and so
// does the process `lingering` leaves behind.
const STAND_IN = String.raw`
const fs = require('fs'), path = require('path');
const argv = process.argv.slice(2);
setTimeout(() => process.exit(3), 20000);
const mode = argv[0] === 'agents' ? fs.readFileSync(path.join(__dirname, 'mode'), 'utf8').trim() : argv[0];
const list = [{ sessionId: '${SESSION}', name: 'demo', cwd: 'C:\\work\\demo', status: 'busy', kind: 'interactive', pid: 4242, startedAt: Date.UTC(2026, 10, 10) }, { sessionId: 'not a session id' }];
if (mode === 'slow') setTimeout(() => { console.log(JSON.stringify(list)); process.exit(0); }, 300);
else if (mode === 'heartbeat') {
  let beat = 1;
  const request = () => fs.writeFileSync(path.join(__dirname, 'request-' + beat), '');
  request();
  setInterval(() => {
    if (!fs.existsSync(path.join(__dirname, 'ack-' + beat))) return;
    if (++beat > 3) { console.log(JSON.stringify(list)); process.exit(0); }
    request();
  }, 5);
}
else if (mode === 'fail') { console.error('Not signed in'); process.exit(2); }
else if (mode === 'garbage') { console.log('this is not JSON'); process.exit(0); }
// answers and exits, leaving a process of its own that holds the same output pipe until the file release appears
else if (mode === 'lingering') {
  const holder = 'setInterval(() => { if (require("fs").existsSync(' + JSON.stringify(path.join(__dirname, 'release')) + ')) process.exit(0); }, 200); setTimeout(() => process.exit(0), 20000);';
  require('child_process').spawn(process.execPath, ['-e', holder], { stdio: 'inherit', windowsHide: true });
  process.stdout.write(JSON.stringify(list) + '\n', () => process.exit(0));
}
else if (mode === 'hang') fs.writeFileSync(argv[1], String(process.pid));
else process.exit(4);
`;
const shim = fakeShim(path.join(root, 'bin'), 'claude', STAND_IN);
const standIn = path.join(root, 'bin', 'node_modules', 'fake');
const bin = resolveBinary(shim)!;
const dirs = { claudeProjects: path.join(root, 'claude', 'projects'), codexSessions: path.join(root, 'codex', 'sessions') };
for (const dir of Object.values(dirs)) fs.mkdirSync(dir, { recursive: true });

const mode = (m: 'slow' | 'heartbeat' | 'fail' | 'garbage' | 'lingering') => fs.writeFileSync(path.join(standIn, 'mode'), m);
/** A file of its own for each hanging stand-in to write its PID to. */
let hangs = 0;
const pidFile = () => path.join(root, `pid-${++hangs}`);
const pidIn = (file: string) => (fs.existsSync(file) && Number(fs.readFileSync(file, 'utf8'))) || undefined;
/** The PID the hanging stand-in wrote, once it has. A process can take seconds to start when the PC is busy. */
const hanging = (file: string) => waitFor(() => pidIn(file), 15_000);
/** Signal 0 only asks whether the process exists; it ends nothing. */
const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch { return false; } };

let shared: ReturnType<typeof testApp>['ctx'] | undefined;
function service(claudeLiveFn?: ConstructorParameters<typeof AgentService>[2]): AgentService {
  const ctx = (shared ??= testApp().ctx);
  return new AgentService({ config: { ...ctx.config, providers: { ...ctx.config.providers, claudeBinary: shim } }, store: ctx.store, providers: ctx.providers }, dirs, claudeLiveFn);
}
const NOTE = 'The worker thread for "claude agents --json --all"';
const readLive = (agents: AgentService) => (agents as unknown as { readClaudeLive(): Promise<{ ok: boolean; sessions: unknown[]; error?: string }> }).readClaudeLive();

describe('claude agents starts off the service thread', () => {
  it('services timer callbacks while the list is pending and starts no CLI on the service thread', { timeout: 60_000 }, async () => {
    mode('heartbeat');
    seen.starts = 0;
    const agents = service();
    let acknowledged = 0;
    const timer = setInterval(() => {
      const next = acknowledged + 1;
      if (fs.existsSync(path.join(standIn, 'request-' + next))) {
        fs.writeFileSync(path.join(standIn, 'ack-' + next), '');
        acknowledged = next;
      }
    }, 5);
    try {
      expect((await agents.list()).claudeLive).toEqual({ ok: true, error: undefined, asOf: expect.any(String) });
    } finally { clearInterval(timer); }
    expect(acknowledged).toBe(3);
    expect(seen.starts).toBe(0);
  });

  it('answers in the same shape: the sessions, a failure in the CLI\'s words, an answer that is not JSON', async () => {
    const agents = service();
    mode('slow');
    expect(await readLive(agents)).toEqual({ ok: true, sessions: [{ sessionId: SESSION.toLowerCase(), name: 'demo', cwd: 'C:\\work\\demo', status: 'busy', kind: 'interactive', pid: 4242, startedAt: '2026-11-10T00:00:00.000Z' }] });
    mode('fail');
    expect(await readLive(agents)).toEqual({ ok: false, sessions: [], error: 'Not signed in' });
    mode('garbage');
    const garbage = await readLive(agents);
    expect(garbage).toMatchObject({ ok: false, sessions: [] });
    expect(garbage.error).toMatch(/JSON/);
  });

  // On Windows a process the service starts at the same moment can inherit the command's pipes and keep them open
  // (docs/tools/CAPABILITIES.md). Here the stand-in leaves a process of its own holding them, which is the same thing.
  it('answers once the process has gone, with all it wrote, though another process still holds its pipes', { timeout: 40_000 }, async () => {
    const release = path.join(standIn, 'release');
    fs.rmSync(release, { force: true });
    mode('lingering');
    const t0 = Date.now();
    try {
      const answer = await readLive(service());
      expect(answer).toMatchObject({ ok: true, sessions: [{ sessionId: SESSION.toLowerCase() }] });
      // the holder keeps the pipes for 20 s unless it is released, and the command's own limit is 15 s
      expect(Date.now() - t0).toBeLessThan(12_000);
    } finally {
      fs.writeFileSync(release, '');
    }
  });

  // as lib/evidence.ts: a thread booted through tsx would start esbuild from this process (docs/tools/CAPABILITIES.md)
  it.runIf(process.platform === 'win32')('boots its thread from source without starting esbuild in this process', { timeout: 60_000 }, async () => {
    const r = await runCliOffThread(bin, ['slow']);
    expect([r.ok, r.fallback]).toEqual([true, undefined]);
    const children = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', `Get-CimInstance Win32_Process -Filter 'ParentProcessId=${process.pid}' | ForEach-Object { $_.Name }`], { encoding: 'utf8', windowsHide: true, timeout: 30_000 });
    expect(children).not.toMatch(/esbuild/i);
  });

  it('leaves the test hook in charge: nothing is started and no thread is asked for', async () => {
    seen.starts = 0;
    seen.threads = 'refused';
    const list = await service(async () => []).list();
    expect(list.claudeLive).toMatchObject({ ok: true, error: undefined });
    expect(seen.starts).toBe(0);
  });
});

describe('the thread keeps custody of what it starts', () => {
  it('keeps the selected child environment when the worker cannot start', async () => {
    seen.threads = 'refused';
    const result = await runCliOffThread({ path: process.execPath, needsShell: false }, ['-e', "process.stdout.write(process.env.LATTICE_PROBE_FIXTURE || 'absent')"], {
      env: { LATTICE_PROBE_FIXTURE: 'selected' }, timeoutMs: 10_000,
    });
    expect(result.fallback).toContain('service\'s own thread');
    expect(result).toMatchObject({ ok: true, stdout: 'selected' });
  });

  it('ends the child at the time limit and says the limit was reached', async () => {
    const file = pidFile();
    const r = await runCliOffThread(bin, ['hang', file], { timeoutMs: 1500 });
    expect(r).toMatchObject({ ok: false, timedOut: true, code: null, command: `claude hang ${file}` });
    expect(r.stderr).toMatch(/CLI timed out\. Direct-child cleanup was requested/);
    // On a busy PC the stand-in can be ended before it has written its PID. One still running would write it within
    // this second; one that did write it must be gone.
    await new Promise((resolve) => setTimeout(resolve, 1000));
    const pid = pidIn(file);
    if (pid) await waitFor(() => !alive(pid) || undefined, 5000);
  });

  it('ends a running child when the scope closes, and starts nothing after that', { timeout: 40_000 }, async () => {
    const scope = new ProcessScope(), file = pidFile();
    const read = scope.run(() => runCliOffThread(bin, ['hang', file]));
    const pid = await hanging(file);
    expect(alive(pid)).toBe(true);
    const t0 = Date.now();
    await scope.stop();
    // the thread saw the exit before it left, so nothing is polled for here; and it left by itself, without being
    // ended from here (2 s after it says the child is gone, 5 s after it is asked to end)
    expect(alive(pid)).toBe(false);
    expect(Date.now() - t0).toBeLessThan(1500);
    expect(await read).toMatchObject({ ok: false, timedOut: false });
    seen.starts = 0;
    await expect(scope.run(() => runCliOffThread(bin, ['slow']))).rejects.toThrow(/shutting down/);
    expect(seen.starts).toBe(0);
  });

  it('starts nothing when the scope closes before the thread has begun the command', async () => {
    const scope = new ProcessScope(), file = pidFile();
    const read = scope.run(() => runCliOffThread(bin, ['hang', file]));
    await scope.stop();
    expect(await read).toMatchObject({ ok: false, timedOut: false, stderr: 'Lattice Aspect is shutting down.' });
    // a stand-in that had started would write its PID
    await new Promise((resolve) => setTimeout(resolve, 1000));
    expect(pidIn(file)).toBeUndefined();
  });

  it('ends a thread that does not leave, and reports the exit it never saw instead of a clean stop', { timeout: 40_000 }, async () => {
    seen.threads = 'stuck';
    seen.said = path.join(root, 'stuck-said');
    seen.starts = 0;
    const scope = new ProcessScope();
    const read = scope.run(() => runCliOffThread(bin, ['slow']));
    // once the thread has said it is about to start the command
    await waitFor(() => fs.existsSync(seen.said) || undefined, 15_000);
    const t0 = Date.now();
    await expect(scope.stop()).rejects.toThrow(/The thread that ran "claude slow" ended before it saw that process exit, so the exit is not confirmed/);
    expect(Date.now() - t0).toBeGreaterThanOrEqual(4900);
    expect(await read).toMatchObject({ ok: false, timedOut: false, stderr: 'The thread that ran this command ended before it answered.' });
    // said once: the thread is gone, so a second stop has nothing left to wait for
    await scope.stop();
    expect(seen.starts).toBe(0);
  });

  it('leaves another scope\'s command alone', { timeout: 40_000 }, async () => {
    const a = new ProcessScope(), b = new ProcessScope(), file = pidFile();
    const hung = a.run(() => runCliOffThread(bin, ['hang', file]));
    const pid = await hanging(file);
    const kept = b.run(() => runCliOffThread(bin, ['slow']));
    await a.stop();
    expect(alive(pid)).toBe(false);
    expect(await hung).toMatchObject({ ok: false });
    expect(await kept).toMatchObject({ ok: true, code: 0 });
    await b.stop();
  });
});

describe('when the thread cannot start', () => {
  it('runs the command on the calling thread and says so, whether it then works or not', async () => {
    const agents = service();
    seen.threads = 'refused';
    seen.starts = 0;
    mode('slow');
    const worked = await readLive(agents);
    expect(worked).toMatchObject({ ok: true, sessions: [{ sessionId: SESSION.toLowerCase() }] });
    expect(worked.error).toBe(`${NOTE} could not start (threads are refused here). The command ran on the service's own thread instead.`);
    expect(seen.starts).toBe(1);
    mode('fail');
    expect(await readLive(agents)).toEqual({ ok: false, sessions: [], error: `Not signed in (${NOTE} could not start (threads are refused here). The command ran on the service's own thread instead.)` });
    expect(seen.starts).toBe(2);
  });

  it('a thread that ends before it begins the command started nothing: the command runs in the caller\'s scope', { timeout: 40_000 }, async () => {
    seen.threads = 'broken';
    seen.starts = 0;
    const scope = new ProcessScope(), file = pidFile();
    const read = scope.run(() => runCliOffThread(bin, ['hang', file]));
    const pid = await hanging(file);
    expect(seen.starts).toBe(1);
    // decided from the thread's exit event, and still owned by the scope the call began in
    await scope.stop();
    expect(alive(pid)).toBe(false);
    const r = await read;
    expect(r.ok).toBe(false);
    expect(r.fallback).toBe(`The worker thread for "claude hang ${file}" ended before it began (the entry did not load). The command ran on the service's own thread instead.`);
  });
});
