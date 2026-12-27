import { AsyncResource } from 'node:async_hooks';
import { Worker } from 'node:worker_threads';
import { assertProcessScopeOpen, trackHolder } from '../lib/process-scope.js';
import { childEnv, displayName, runCli, spawnArgs, type CliResult, type ResolvedBinary } from './common.js';
import type { ThreadNote, ThreadRun } from './cli-thread-worker.js';

/**
 * runCli for one read-only command, with the start on a thread of its own (upgrade plan 0.2b, 2026-11-10). It exists for
 * `claude agents --json --all`: starting that 243 MB binary holds whichever thread calls spawn for about 0.7 s on the owner’s
 * PC (docs/LIVE-ACTIVITY.md), and the service's thread is the desktop app's main process. Here the service's thread
 * starts a thread (0.4 ms, measured) and waits for its message. It never calls spawn for the command.
 *
 * Custody is runCli's, held one step away. The thread holds the child's handle, so only the thread can end the child: at
 * the time limit, and when the service's process scope closes, which tracks the thread as it tracks a child. The thread
 * leaves only after it has seen the child exit, and it leaves by letting its own loop empty, never through process.exit.
 * Asked to end, a thread still there after END_GRACE_MS is terminated; if it had started a child and never reported the
 * exit, the scope is told the cleanup is unconfirmed (its stop fails once with that message) and never that it was
 * clean. A PID is never used to end anything.
 *
 * A thread that cannot start, or ends before it begins the command, started nothing. The command then runs through
 * runCli on the calling thread and the result says so in `fallback`.
 *
 * Two threads that start processes at the same moment can hand each other's pipes to their children on Windows
 * (docs/tools/CAPABILITIES.md, the esbuild lead). The thread therefore answers from the child's exit, not from its pipes
 * closing. The other way round is not prevented: a child the service starts while the thread is inside spawn can have
 * its own pipes held by this command until the command exits, which the time limit bounds.
 */
export interface OffThreadResult extends CliResult {
  /** Why the command ran on the calling thread after all. */
  fallback?: string;
}

/** How long a thread asked to end has to end its child and leave. A start in progress (0.7 s) fits several times over. */
const END_GRACE_MS = 5000;
/** How long past the command's own limit the caller waits for a thread that has stopped answering. */
const ANSWER_MARGIN_MS = 5000;
/** How long a thread that has said its child is gone has to end by itself (it holds nothing by then). */
const LEAVE_GRACE_MS = 2000;

/** The same boot as lib/evidence.ts: from source (tests, npm run dev) Node strips the types itself, because tsx would
 * start esbuild from this process (docs/tools/CAPABILITIES.md); the built app loads the emitted .js beside this file. */
function boot(): Worker {
  const source = import.meta.url.endsWith('.ts'), entry = new URL(source ? './cli-thread-worker.ts' : './cli-thread-worker.js', import.meta.url).href;
  const fromSource = "require('node:module').registerHooks({ resolve(s, c, next) { if (!/^\\.\\.?\\/.*\\.js$/.test(s)) return next(s, c); try { return next(s.slice(0, -3) + '.ts', c); } catch { return next(s, c); } } }); ";
  return new Worker(`${source ? fromSource : ''}import(require('node:worker_threads').workerData.entry)`, { eval: true, workerData: { entry }, execArgv: source ? ['--disable-warning=ExperimentalWarning'] : [] });
}

/** Run a read-only CLI to completion with its start off the calling thread. Always bounded by a timeout. signal (cockpit
 * plan C4, an engine install's Cancel): the thread is asked to end its child, as at the limit, and the answer still comes
 * from the child's exit, so the caller knows it has ended before it touches what the command was writing. */
export function runCliOffThread(bin: ResolvedBinary, args: string[], opts: { timeoutMs?: number; signal?: AbortSignal; env?: NodeJS.ProcessEnv } = {}): Promise<OffThreadResult> {
  const timeoutMs = opts.timeoutMs ?? 20000;
  // a wrapper runCli refuses and a runtime with no supported executable start nothing: the answer is runCli's own
  if (bin.needsShell || bin.unavailableReason) return runCli(bin, args, { timeoutMs, ...(opts.env ? { env: opts.env } : {}) });
  const command = `${displayName(bin)} ${args.join(' ')}`;
  return new Promise((resolve) => {
    assertProcessScopeOpen();
    const spec = spawnArgs(bin, args);
    const failed = (stderr: string, timedOut = false): OffThreadResult => ({ ok: false, code: null, stdout: '', stderr, timedOut, command });
    // bound to the caller's process scope, because it can be decided later, from one of the thread's events
    const onCallingThread = AsyncResource.bind((why: string) => runCli(bin, args, { timeoutMs, ...(opts.env ? { env: opts.env } : {}) }).then((r): OffThreadResult => ({ ...r, fallback: `The worker thread for "${command}" ${why}. The command ran on the service's own thread instead.` })));
    // set when the thread is asked to end: a start it has not begun is then not begun (the scope's seal, on its side)
    let worker: Worker, sealed: Int32Array;
    try {
      sealed = new Int32Array(new SharedArrayBuffer(4));
      worker = boot();
    } catch (error) {
      resolve(onCallingThread(`could not start (${(error as Error).message})`));
      return;
    }
    let child: 'none' | 'maybe' | 'gone' = 'none', answered = false, failure: Error | undefined;
    let terminate: NodeJS.Timeout | undefined;
    const answer = (result: OffThreadResult | Promise<OffThreadResult>) => {
      if (answered) return;
      answered = true;
      clearTimeout(limit);
      opts.signal?.removeEventListener('abort', onAbort);
      resolve(result);
    };
    const end = () => {
      if (terminate) return;
      Atomics.store(sealed, 0, 1);
      worker.postMessage({ type: 'end' });
      terminate = setTimeout(() => void worker.terminate(), END_GRACE_MS);
    };
    const onAbort = () => { if (!answered) end(); };
    opts.signal?.addEventListener('abort', onAbort, { once: true });
    // the thread enforces the command's limit itself; this one is for a thread that no longer answers at all
    const limit = setTimeout(() => {
      answer(failed('CLI timed out. The thread that runs it did not answer and was asked to end.', true));
      end();
    }, timeoutMs + ANSWER_MARGIN_MS);
    const gone = new Promise<void>((left, unconfirmed) => {
      worker.once('exit', (code) => {
        clearTimeout(terminate);
        if (child === 'maybe') unconfirmed(new Error(`The thread that ran "${command}" ended before it saw that process exit, so the exit is not confirmed. The command only reads; nothing was done to the process.`));
        else left();
        if (answered) return;
        // a thread that never reached spawn started nothing, so the command can still run here (not while closing)
        if (child === 'none' && !Atomics.load(sealed, 0)) answer(onCallingThread(`ended before it began (${failure?.message ?? `code ${code}`})`));
        else answer(failed(`The thread that ran this command ended before it answered${failure ? ` (${failure.message})` : ''}.`));
      });
    });
    // reported through the scope when there is one; with no scope (a test) nothing waits for it
    gone.catch(() => undefined);
    trackHolder(gone, end);
    worker.on('error', (error) => { failure = error; });
    worker.on('message', (note: ThreadNote) => {
      if (note.type === 'spawning') child = 'maybe';
      else if (note.type === 'gone') {
        child = 'gone';
        // it ends by itself now; one that stays holds nothing and is ended from here
        terminate ??= setTimeout(() => void worker.terminate(), LEAVE_GRACE_MS);
      } else answer({ ...note.result, command });
    });
    try {
      const run: ThreadRun = { type: 'run', file: spec.file, argv: spec.argv, env: opts.env ?? childEnv(), timeoutMs, sealed };
      worker.postMessage(run);
    } catch (error) {
      // it was never given the command: its end, above, runs the command here
      failure = error as Error;
      void worker.terminate();
    }
  });
}
