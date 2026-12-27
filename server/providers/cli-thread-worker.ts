import { parentPort } from 'node:worker_threads';
import { spawn, type ChildProcess } from 'node:child_process';
import { endOwnedChild } from './common.js';

export interface ThreadRun { type: 'run'; file: string; argv: string[]; env: NodeJS.ProcessEnv; timeoutMs: number; sealed: Int32Array }
export interface ThreadResult { ok: boolean; code: number | null; stdout: string; stderr: string; timedOut: boolean }
/** spawning: spawn is about to be called, so from here a child may exist. gone: it was seen to exit, or never started. */
export type ThreadNote = { type: 'spawning' } | { type: 'result'; result: ThreadResult } | { type: 'gone' };

// One read-only command for one caller (cli-thread.ts), started here so the service's thread never waits inside spawn.
// This thread holds the child's handle: it alone can end the child, and it leaves only once the child has gone. It reads
// nothing but the child's output and sends the child nothing.
const port = parentPort!;
const CAP = 16 * 1024 * 1024;
/** ending: the child was asked to end (the limit, or the service closing), so its output no longer matters. */
let child: ChildProcess | undefined, exited = false, ending = false, left = false;

function tell(note: ThreadNote): void { port.postMessage(note); }
/** Nothing is held any more. What was told before this still arrives; with the port closed and no handle left the thread
 * ends by itself. It never calls process.exit: the service ends a thread that is still there after this (cli-thread.ts). */
function leave(): void {
  if (left) return;
  left = true;
  tell({ type: 'gone' });
  port.close();
}
/** The same start as runCli: the explicit environment the service built, no window, no shell, stdin closed at once. */
function start(job: ThreadRun) { return spawn(job.file, job.argv, { env: job.env, windowsHide: true, shell: false, stdio: ['pipe', 'pipe', 'pipe'] }); }

function run(job: ThreadRun): void {
  let stdout = '', stderr = '', timedOut = false, answered = false, finished = false, chunks = 0;
  let quiet: NodeJS.Timeout | undefined;
  const notStarted = (why: string): ThreadNote => ({ type: 'result', result: { ok: false, code: null, stdout, stderr: why, timedOut } });
  // the scope closed between the service's check and this thread's turn: nothing is started
  if (Atomics.load(job.sealed, 0)) { tell(notStarted('Lattice Aspect is shutting down.')); return leave(); }
  tell({ type: 'spawning' });
  let started: ReturnType<typeof start>;
  try { started = start(job); } catch (error) { tell(notStarted((error as Error).message)); return leave(); }
  child = started;
  // a pipe that fails must not end this thread while it holds the child
  for (const pipe of [started.stdin, started.stdout, started.stderr]) pipe.on('error', () => undefined);
  const limit = setTimeout(() => {
    timedOut = true;
    ending = true;
    let cleanup = 'Direct-child cleanup was requested; descendant cleanup is not confirmed.';
    try { endOwnedChild(started); } catch (error) { cleanup = `Owned cleanup could not be requested: ${(error as Error).message}`; }
    // as runCli: the limit answers now. The thread stays, holding the handle, until the child is seen to exit.
    answer({ ok: false, code: null, stdout, stderr: `${stderr}\nCLI timed out. ${cleanup}`.trim(), timedOut: true });
  }, job.timeoutMs);
  const answer = (result: ThreadResult) => { if (answered) return; answered = true; clearTimeout(limit); tell({ type: 'result', result }); };
  const finish = (code: number | null) => {
    if (finished) return;
    finished = true;
    clearTimeout(quiet);
    // pipes another process still holds are let go here, so nothing keeps this thread
    for (const pipe of [started.stdin, started.stdout, started.stderr]) pipe.destroy();
    answer({ ok: !timedOut && code === 0, code, stdout, stderr, timedOut });
    leave();
  };
  started.stdout.setEncoding('utf8');
  started.stderr.setEncoding('utf8');
  started.stdout.on('data', (d: string) => { chunks++; stdout = (stdout + d).slice(-CAP); });
  started.stderr.on('data', (d: string) => { chunks++; stderr = (stderr + d).slice(-CAP); });
  started.on('error', (error) => {
    answer({ ok: false, code: null, stdout, stderr: `${stderr}\n${error.message}`.trim(), timedOut });
    if (started.pid === undefined) leave(); // it never started
  });
  // The process has gone, so custody ends here. Its pipes close with it unless another process holds them too: on
  // Windows a child the service's own thread starts while this one is inside spawn inherits them (the handle race
  // measured in docs/tools/CAPABILITIES.md), and a descendant can keep them. So they are read until they close or
  // fall quiet, for 2 s at most, and nobody else is waited for.
  started.on('exit', (code) => {
    exited = true;
    clearTimeout(limit);
    if (ending) return finish(code);
    const until = Date.now() + 2000;
    const settle = () => {
      const seen = chunks;
      // the check runs after the loop has polled once more, so output that had already arrived is counted first
      quiet = setTimeout(() => setImmediate(() => { if (chunks === seen || Date.now() >= until) finish(code); else settle(); }), 100);
    };
    settle();
  });
  started.on('close', (code) => finish(code));
  started.stdin.end();
}

port.on('message', (message: ThreadRun | { type: 'end' }) => {
  if (message.type === 'run') return run(message);
  // The service's scope is closing, or it stopped waiting. A child that never started leaves nothing to end.
  if (!child || child.pid === undefined) return leave();
  ending = true;
  // already gone: the run above is collecting what it wrote and leaves by itself
  if (exited) return;
  // End it through its handle; its exit, above, lets this thread go. A child that cannot be ended here keeps the
  // thread, and the service ends the thread and reports that.
  try { endOwnedChild(child); } catch { /* not ended */ }
});
