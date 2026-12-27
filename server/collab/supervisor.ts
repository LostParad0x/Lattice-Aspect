import fs from 'node:fs';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { spawn, type ChildProcess, type SpawnOptions } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { writeFileDurable } from '../lib/durable-write.js';
import { assertProcessScopeOpen, trackProcess } from '../lib/process-scope.js';
import { runtimeEnvironment } from '../agents/managed/runtime-environment.js';
import { runtimeJobs, type RuntimeJobs } from '../agents/managed/runtime-job.js';
import { inspectWindowsProcess, type ProcessObservation } from '../agents/managed/windows-process.js';
import { EngineClient, type EngineChannelLike } from './engine-client.js';
import {
  COLLAB_BUILD_PATTERN, COLLAB_ENGINE_EXIT, COLLAB_IPC_PROTOCOL, COLLAB_OP_DEADLINE_MS, CollabIpcError,
  type CollabBody, type CollabEngineState, type CollabEngineStatus, type CollabEvent, type CollabOp, type CollabResult,
} from '../../shared/collab/ipc.js';
import type { OwnedProcessIdentity } from '../../shared/unified.js';
import type { LoadedIdentity } from '../../shared/build-identity.js';

/**
 * The Shared projects engine's supervisor (docs/collab/ARCHITECTURE.md, decision 1; package 1B): starts the engine
 * process when the collaboration module is on and the service really starts, owns it, starts it again after a failure a
 * bounded number of times, and stops it with the service.
 *
 * Ownership, as the speech server host does it (server/voice/talk/speech/host.ts):
 * - Spawned directly (no shell): `process.execPath` with ELECTRON_RUN_AS_NODE=1, so the same launch works inside the
 *   desktop app, under `npm start` and in tests, with an environment built from the platform allow-list (no key, no
 *   proxy, no Node options) and an IPC channel. Tracked in the service's process scope (trackProcess).
 * - On Windows, attached to its own job (runtimeJobs.own) before anything is asked of it; one that cannot be owned is
 *   ended through its handle and counts as a failed start.
 * - Its identity (pid, creation time, executable, as the job broker observed it) is written to data/collab/processes.json
 *   before it is asked anything, and removed once its exit is seen. The next start ends a process an earlier run left
 *   behind only when pid, creation time and executable all still match (windows-process.ts, through one held handle); a
 *   pid that now belongs to something else is left alone and its entry dropped. Never by name, never by a bare pid.
 * - It is ended by its job, then through the handle Node holds for it (AGENTS.md rule 5).
 * - The engine exits by itself when its IPC channel closes, so a service that dies without stopping it leaves nothing
 *   running for long; the record above covers the rest.
 *
 * States: off (not started: the module is on but this is not the real service, or nothing asked yet), starting,
 * ready (it answered hello), restarting (waiting out the backoff after a failure), stopped (by the service, or for good:
 * the builds disagree, or it failed once more than maxRestarts allows; the reason says which). A failure is an exit nobody
 * asked for, a start that did not say ready or answer hello in time, missed heartbeats, or a process that could not be
 * owned. Restarts are counted from the last time the engine ran steadily for stableMs; past maxRestarts it stays stopped,
 * visibly, until the service restarts.
 */

export const COLLAB_PROCESSES_FILE = path.join('collab', 'processes.json');
const KIND = 'collab-engine';

/** One engine process the service keeps a record of, so the next run can end exactly it (data/collab/processes.json). */
export interface CollabProcessEntry extends OwnedProcessIdentity {
  /** What it is; the supervisor reads and ends only its own kind and keeps every other entry as it found it. */
  kind: typeof KIND;
  startedAt: string;
  /** The service process that started it. */
  service: number;
}
export interface CollabProcessesFile { version: 1; processes: CollabProcessEntry[] }

/** The job broker calls the supervisor makes (runtime-job.ts); tests pass a stand-in. */
export type SupervisorJobs = Pick<RuntimeJobs, 'own' | 'endJob' | 'detach'>;
/** An exact-identity look at a process, ending it when `end` is true and it still matches (windows-process.ts). */
export type SupervisorInspect = (pid: number, expected: OwnedProcessIdentity, end: boolean) => Promise<ProcessObservation>;
export type SupervisorSpawn = (command: string, args: readonly string[], options: SpawnOptions) => ChildProcess;

export interface CollabSupervisorOptions {
  /** The app's data folder (the context's config.dataDir): the record of processes is <dataDir>/collab/processes.json,
   * and the engine is handed it as `--data-dir` for its stores under <dataDir>/collab. */
  dataDir: string;
  /** The build the service loaded (collabBuildOf), asked once at the first start. */
  build: string | (() => string);
  /** The engine's entry: engine/main beside this file when left out (tests: a stand-in). */
  entry?: string;
  /** Tests only: arguments after the entry (a stand-in's mode). */
  entryArgs?: readonly string[];
  /** The base environment the child's allow-list is taken from; this process's when left out. */
  env?: NodeJS.ProcessEnv;
  jobs?: SupervisorJobs;
  inspect?: SupervisorInspect;
  spawn?: SupervisorSpawn;
  /** Whether a start needs a Windows job (true on Windows, where the broker exists). */
  requireJob?: boolean;
  /** How long a new engine may take to say it is ready (10 s), then to answer hello (5 s). */
  readyMs?: number;
  helloMs?: number;
  /** How long a stop waits for the engine to exit by itself (3 s), and each step of ending it after that (5 s). */
  stopMs?: number;
  killMs?: number;
  /** How often the engine says it is alive (5 s); this many intervals with no word and it is ended (4). */
  heartbeatMs?: number;
  missedBeats?: number;
  /** How long an engine must run after hello before its restarts are forgotten (60 s). */
  stableMs?: number;
  /** The wait before each restart (1 s, 4 s, 15 s; the last repeats), and how many restarts in a row (3). */
  backoffMs?: readonly number[];
  maxRestarts?: number;
  now?: () => number;
  /** Each change of state (a later package pushes it to the page). */
  onState?: (status: CollabEngineStatus) => void;
  /** Where failures are said (console.warn). */
  log?: (line: string) => void;
}

/** The build the service loaded, named as the engine names its own (server/collab/engine/build.ts). */
export function collabBuildOf(identity: LoadedIdentity): string {
  if (identity.known) return typeof identity.buildId === 'string' && COLLAB_BUILD_PATTERN.test(identity.buildId) ? identity.buildId : 'unknown';
  return identity.reason === 'source' ? 'source' : 'unknown';
}

// From source (tests, npm run dev) Node strips the types itself and this hook maps each relative `.js` import to its
// `.ts` file, as server/lib/evidence.ts boots its worker (a package's own imports are left as they are); a built app runs
// the emitted .js directly.
const SOURCE_BOOT = "require('node:module').registerHooks({ resolve(s, c, next) { if (!/^\\.\\.?\\/.*\\.js$/.test(s) || String(c.parentURL).includes('/node_modules/')) return next(s, c); try { return next(s.slice(0, -3) + '.ts', c); } catch { return next(s, c); } } }); import(process.argv[1]);";
const realFile = (file: string) => { try { return fs.realpathSync.native(file); } catch { return file; } };
const defaultEntry = () => fileURLToPath(new URL(import.meta.url.endsWith('.ts') ? './engine/main.ts' : './engine/main.js', import.meta.url));

/** The engine's data-folder argument: the app's data folder, absolute; the store adds `collab` to it itself. */
export const engineDataArg = (dataDir: string): string => `--data-dir=${path.resolve(dataDir)}`;

/** How the engine is started: the program, its arguments, its environment and folder. */
export function engineLaunch(o: { entry?: string; entryArgs?: readonly string[]; env?: NodeJS.ProcessEnv } = {}): { command: string; args: string[]; env: NodeJS.ProcessEnv; cwd: string } {
  const entry = path.resolve(o.entry ?? defaultEntry());
  const extra = [...(o.entryArgs ?? [])];
  const args = /\.[cm]?ts$/i.test(entry) ? ['--disable-warning=ExperimentalWarning', '-e', SOURCE_BOOT, '--', pathToFileURL(entry).href, ...extra] : [entry, ...extra];
  return { command: realFile(process.execPath), args, env: { ...runtimeEnvironment(o.env ?? process.env), ELECTRON_RUN_AS_NODE: '1' }, cwd: path.dirname(entry) };
}

interface Run {
  n: number;
  key: string;
  command: string;
  child: ChildProcess;
  client: EngineClient;
  exited: Promise<void>;
  exit?: { code: number | null; signal: NodeJS.Signals | null };
  spawnError?: string;
  identity?: OwnedProcessIdentity;
  /** A job was asked for (it is let go when the run ends, whatever the answer). */
  jobAsked: boolean;
  said: boolean;
  onReady?: () => void;
  ready: boolean;
  /** Its end was asked for (stop, a refusal, a failure being handled): its exit is not a new failure. */
  expected: boolean;
  handled: boolean;
  lastBeat: number;
  watch?: ReturnType<typeof setInterval>;
  stable?: ReturnType<typeof setTimeout>;
  ending?: Promise<void>;
  tail: string;
}

interface Failure { code: string; message: string; permanent?: boolean }
const failure = (code: string, message: string, permanent = false): Failure => ({ code, message, permanent });
const sleep = (ms: number) => new Promise<void>((resolve) => { const t = setTimeout(resolve, Math.max(0, ms)); t.unref?.(); });
const seconds = (ms: number) => `${Math.round(ms / 100) / 10} s`;
const cut = (s: string, n: number) => (s.length > n ? `${s.slice(0, n - 1)}…` : s);

export class CollabEngineSupervisor {
  private readonly o: CollabSupervisorOptions;
  private readonly now: () => number;
  private readonly file: string;
  private state: CollabEngineState = 'off';
  private since: number;
  private reason?: string;
  private restarts = 0;
  private nextStartAt?: number;
  private startedAt?: number;
  private readyAt?: number;
  private exitedAt?: number;
  private lastHeartbeatAt?: number;
  private lastError?: { code: string; message: string; at: number };
  private engine?: CollabEngineStatus['engine'];
  private expectedBuild?: string;
  private run?: Run;
  private runs = 0;
  private timer?: ReturnType<typeof setTimeout>;
  private launching?: Promise<void>;
  private stopping?: Promise<void>;
  private closed = false;
  private recovered?: Promise<{ ended: number; dropped: number; kept: number }>;
  private inScope: <R>(fn: () => R) => R = (fn) => fn();

  constructor(o: CollabSupervisorOptions) {
    this.o = o;
    this.now = o.now ?? Date.now;
    this.since = this.now();
    this.file = path.join(o.dataDir, COLLAB_PROCESSES_FILE);
  }

  private get maxRestarts(): number { return Math.max(0, this.o.maxRestarts ?? 3); }
  private get heartbeatMs(): number { return Math.min(60_000, Math.max(50, this.o.heartbeatMs ?? 5000)); }
  private get jobs(): SupervisorJobs { return this.o.jobs ?? runtimeJobs; }
  private get requireJob(): boolean { return this.o.requireJob ?? process.platform === 'win32'; }

  /** The build the service expects the engine to be, fixed at the first look. */
  build(): string {
    this.expectedBuild ??= typeof this.o.build === 'function' ? this.o.build() : this.o.build;
    return this.expectedBuild;
  }

  /** Starts the engine (once; a stopped supervisor never starts again). Returns at once; the status says how it goes. */
  start(): void {
    if (this.closed || this.state !== 'off') return;
    // restarts happen from timers and exit callbacks: each runs in the process scope this start was called in, so the
    // service's own stop still finds and ends every engine it had
    this.inScope = AsyncLocalStorage.snapshot();
    void this.launch();
  }

  /**
   * Listens for one kind of engine event (shared/collab/ipc.ts, collabEventSchema), from every engine this supervisor
   * runs, across restarts (package 2D's fix pass). The engine client checks each message against the schema before it
   * gets here, so a listener sees only well-formed events; each is handed over at once, in order, and never queued, so
   * nothing grows when nobody listens. A listener that throws does not stop the others. At most
   * MAX_EVENT_LISTENERS per kind; returns the call that stops listening.
   */
  on<E extends CollabEvent['event']>(event: E, listener: (e: Extract<CollabEvent, { event: E }>) => void): () => void {
    let set = this.listeners.get(event);
    if (!set) { set = new Set(); this.listeners.set(event, set); }
    if (set.size >= CollabEngineSupervisor.MAX_EVENT_LISTENERS) throw new Error(`At most ${CollabEngineSupervisor.MAX_EVENT_LISTENERS} listeners wait for "${event}" events.`);
    const held = listener as (e: CollabEvent) => void;
    set.add(held);
    return () => { set!.delete(held); };
  }

  static readonly MAX_EVENT_LISTENERS = 16;
  private readonly listeners = new Map<CollabEvent['event'], Set<(e: CollabEvent) => void>>();

  /**
   * Asks the running engine; rejects with NOT_READY while there is none that answered hello. With no `ms`, an op is given
   * its own deadline (COLLAB_OP_DEADLINE_MS, package 2D's fix pass: a join may wait behind a rendezvous lookup, a read
   * answers from memory), else 5 seconds.
   */
  request<O extends CollabOp>(op: O, body: CollabBody<O>, ms?: number): Promise<CollabResult<O>> {
    const run = this.run;
    if (this.state !== 'ready' || !run || !run.ready || run.exit) return Promise.reject(new CollabIpcError('NOT_READY', 'The Shared projects engine is not running.'));
    return run.client.request(op, body, ms ?? (COLLAB_OP_DEADLINE_MS as Partial<Record<CollabOp, number>>)[op] ?? 5000);
  }

  /**
   * The service stops: no restart is started, a running engine is asked to stop and given stopMs to exit by itself, then
   * it is ended by its job and its handle. Safe to call any number of times.
   */
  stop(reason = 'Lattice Aspect is closing.'): Promise<void> {
    this.stopping ??= (async () => {
      this.closed = true;
      if (this.timer) { clearTimeout(this.timer); this.timer = undefined; this.nextStartAt = undefined; }
      const run = this.run;
      // the heartbeat watch ends here: an engine busy closing its store may go quiet, and must not be killed for it
      if (run) this.unwatch(run);
      if (run && !run.exit && !run.ending) {
        run.expected = true;
        // one that said ready is asked, even mid-hello (its store may be opening); one that never said anything has
        // opened nothing and is simply ended below
        if (run.ready || run.said) {
          const until = this.now() + Math.max(0, this.o.stopMs ?? 3000);
          await run.client.request('stop', { reason: cut(reason, 200) }, Math.max(1, until - this.now())).catch(() => undefined);
          await Promise.race([run.exited, sleep(until - this.now())]);
        }
      }
      if (run) await this.endRun(run);
      // a start in flight sees `closed` at its next step and ends its own process; it is waited for here
      await this.launching?.catch(() => undefined);
      const late = this.run;
      if (late && late !== run) { late.expected = true; await this.endRun(late); }
      this.set('stopped', reason);
    })();
    return this.stopping;
  }

  status(): CollabEngineStatus {
    const iso = (t: number | undefined) => (t === undefined ? undefined : new Date(t).toISOString());
    const at = <K extends string>(key: K, t: number | undefined) => (t === undefined ? {} : { [key]: iso(t) } as Record<K, string>);
    return {
      state: this.state, since: iso(this.since)!, ...(this.reason ? { reason: this.reason } : {}),
      restarts: this.restarts, maxRestarts: this.maxRestarts,
      ...at('nextStartAt', this.nextStartAt), ...at('startedAt', this.startedAt), ...at('readyAt', this.readyAt), ...at('exitedAt', this.exitedAt), ...at('lastHeartbeatAt', this.lastHeartbeatAt),
      ...(this.lastError ? { lastError: { code: this.lastError.code, message: this.lastError.message, at: iso(this.lastError.at)! } } : {}),
      service: { protocol: COLLAB_IPC_PROTOCOL, build: this.build() },
      ...(this.engine ? { engine: { ...this.engine, services: this.engine.services.map((s) => ({ ...s })) } } : {}),
    };
  }

  /**
   * Ends an engine a previous run of the service left behind, by its exact identity only, and drops entries that no
   * longer match anything (a pid now someone else's is left alone). Runs once, before the first start.
   */
  recover(): Promise<{ ended: number; dropped: number; kept: number }> {
    this.recovered ??= this.recoverOnce().catch(() => ({ ended: 0, dropped: 0, kept: 0 }));
    return this.recovered;
  }

  // ------------------------------------------------------------------ start

  private launch(): Promise<void> {
    const p: Promise<void> = this.launchOnce().finally(() => { if (this.launching === p) this.launching = undefined; });
    this.launching = p;
    return p;
  }

  private async launchOnce(): Promise<void> {
    if (this.closed) return;
    this.set('starting', this.restarts ? `Starting again (restart ${this.restarts} of ${this.maxRestarts}).` : undefined);
    let run: Run | undefined;
    try {
      await this.recover();
      if (this.closed) return;
      run = this.spawnRun();
      await this.own(run);
      if (this.closed) throw failure('STOPPED', 'The service stopped while the engine was starting.');
      await this.waitReady(run);
      const expected = { protocol: COLLAB_IPC_PROTOCOL, build: this.build() };
      const hello = await run.client.request('hello', { ...expected, heartbeatMs: this.heartbeatMs }, Math.max(1, this.o.helloMs ?? 5000));
      // the engine checks too; this is the service's own look at what came back
      if (hello.protocol !== expected.protocol || hello.build !== expected.build) throw new CollabIpcError('VERSION_MISMATCH', `The engine answered as build ${hello.build} with protocol ${hello.protocol}, and the service is build ${expected.build} with protocol ${expected.protocol}.`, { protocol: hello.protocol, build: hello.build });
      if (this.closed) throw failure('STOPPED', 'The service stopped while the engine was starting.');
      run.ready = true;
      run.lastBeat = this.now();
      this.readyAt = this.now();
      this.engine = { protocol: hello.protocol, build: hello.build, pid: hello.pid, node: hello.node, startedAt: new Date(hello.startedAt).toISOString(), services: hello.services };
      this.watch(run);
      this.set('ready');
    } catch (error) {
      await this.failed(run, error);
    }
  }

  private spawnRun(): Run {
    assertProcessScopeOpen();
    // the engine learns the app's data folder from its command line and keeps its stores in <data folder>/collab
    // (server/collab/store/engine-service.ts, rootFromArgv): the folder this service runs on, never a default
    const launch = engineLaunch({ entry: this.o.entry, entryArgs: [...(this.o.entryArgs ?? []), engineDataArg(this.o.dataDir)], env: this.o.env });
    const spawn$ = this.o.spawn ?? (spawn as unknown as SupervisorSpawn);
    const child = spawn$(launch.command, launch.args, { cwd: launch.cwd, env: launch.env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'], windowsHide: true, serialization: 'json' });
    const n = (this.runs += 1);
    const run: Run = { n, key: `collab-engine-${process.pid}-${n}`, command: launch.command, child, client: undefined as unknown as EngineClient, exited: Promise.resolve(), jobAsked: false, said: false, ready: false, expected: false, handled: false, lastBeat: this.now(), tail: '' };
    run.client = new EngineClient(child as unknown as EngineChannelLike, { onEvent: (e) => this.onEvent(run, e) });
    run.exited = new Promise<void>((resolve) => {
      child.once('exit', (code, signal) => { run.exit = { code, signal }; this.exitedAt = this.now(); run.client.close('ENGINE_GONE', 'The engine has exited.'); resolve(); });
      // a process that never started emits no exit: its error settles it. Later errors (a send to a closed channel) are
      // given to each send's own callback; this listener only keeps one from going unheard
      child.on('error', (e: NodeJS.ErrnoException) => { if (child.pid || run.spawnError) return; run.spawnError = String(e?.code ?? 'error').slice(0, 40); run.exit ??= { code: null, signal: null }; run.client.close('ENGINE_GONE', 'The engine could not be started.'); resolve(); });
    });
    child.on('message', (m) => run.client.receive(m));
    child.stdout?.resume();
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => { run.tail = (run.tail + chunk).slice(-4096); });
    trackProcess(child, () => { run.expected = true; void this.endRun(run); });
    this.run = run;
    this.startedAt = this.now();
    this.readyAt = undefined; this.exitedAt = undefined; this.lastHeartbeatAt = undefined; this.engine = undefined;
    void run.exited.then(() => this.onExit(run));
    return run;
  }

  private async own(run: Run): Promise<void> {
    // no pid: it never started, and its error says why
    if (!run.child.pid) { await Promise.race([run.exited, sleep(1000)]); throw failure('SPAWN_FAILED', `The engine could not be started (${run.spawnError ?? 'no process'}).`); }
    if (!this.requireJob) return;
    run.jobAsked = true;
    const id = await this.jobs.own(run.key, run.child.pid, run.command).catch(() => undefined);
    // the service stopped (or the run was ended) while the job was being attached: endRun has let the job go already, so
    // the one attached since is let go here, and no record is written for a process on its way out
    if (run.ending || this.closed) {
      if (id) { try { this.jobs.detach(run.key); } catch { /* its handle closes with the broker */ } }
      throw failure('STOPPED', 'The service stopped while the engine was starting.');
    }
    if (!id) throw failure('NOT_OWNED', 'The engine could not be placed in a Windows job the app owns, so it was ended.');
    run.identity = id;
    this.record(run);
  }

  private waitReady(run: Run): Promise<void> {
    if (run.said) return Promise.resolve();
    const ms = Math.max(1, this.o.readyMs ?? 10_000);
    return new Promise<void>((resolve, reject) => {
      const done = () => { clearTimeout(timer); run.onReady = undefined; };
      // decided after Node has read what is waiting in the channel: a timer that came due while this process was held
      // up runs before that read, and a `ready` already sent must win over it (2026-11-26)
      const timer = setTimeout(() => setImmediate(() => {
        if (run.said) { done(); resolve(); return; }
        done(); reject(failure('READY_TIMEOUT', `The engine did not say it was ready within ${seconds(ms)}, so it was ended.`));
      }), ms);
      run.onReady = () => { done(); resolve(); };
      void run.exited.then(() => { done(); reject(this.exitFailure(run, 'before it was ready')); });
    });
  }

  private onEvent(run: Run, e: CollabEvent): void {
    if (this.run !== run) return;
    if (e.event === 'ready') { run.said = true; run.onReady?.(); }
    else if (e.event === 'heartbeat') { run.lastBeat = this.now(); this.lastHeartbeatAt = run.lastBeat; }
    for (const listener of [...(this.listeners.get(e.event) ?? [])]) {
      try { listener(e); } catch { /* the listener's own */ }
    }
  }

  /**
   * While ready: missed heartbeats end the engine as a failure, and a steady run forgets earlier restarts.
   *
   * A tick that comes more than two intervals after the one before it means this process was held up itself (a busy PC,
   * or the PC asleep, which also moves the clock on): the heartbeats the engine sent meanwhile are still waiting in the
   * channel, read only after this tick, so the tick judges nothing and the engine's silence is counted afresh from now.
   * Judged on the spot, such a tick ended a healthy engine as NO_HEARTBEAT (2026-11-26). An engine that really goes
   * quiet is still ended one limit later. A clock set back is treated the same, and the last beat is never left ahead
   * of the clock, so a hang just after the change is not missed for as long as the clock moved.
   *
   * Considered and accepted (review, 2026-11-26): a service held up for more than two intervals (10 s in the app) at
   * least every 15 to 20 s keeps restarting the count, so a hung engine is not ended while that goes on. Requests to it
   * answer ENGINE_TIMEOUT (504) meanwhile, and a service in that state is barely running itself.
   */
  private watch(run: Run): void {
    const beat = this.heartbeatMs, limit = beat * Math.max(2, this.o.missedBeats ?? 4);
    let lastTick = this.now();
    run.watch = setInterval(() => {
      if (run.exit || run.handled) { this.unwatch(run); return; }
      const now = this.now(), late = now - lastTick > 2 * beat || now < lastTick;
      lastTick = now;
      if (late) { run.lastBeat = Math.min(now, Math.max(run.lastBeat, now - beat)); return; }
      if (now - run.lastBeat > limit) void this.failed(run, failure('NO_HEARTBEAT', `The engine said nothing for ${seconds(limit)}, so it was ended.`));
    }, beat);
    run.watch.unref?.();
    run.stable = setTimeout(() => { if (this.run === run && run.ready && !run.exit) this.restarts = 0; }, Math.max(0, this.o.stableMs ?? 60_000));
    run.stable.unref?.();
  }

  private unwatch(run: Run): void {
    if (run.watch) clearInterval(run.watch);
    if (run.stable) clearTimeout(run.stable);
    run.watch = undefined; run.stable = undefined;
  }

  private onExit(run: Run): void {
    this.unwatch(run);
    if (run.expected || run.handled || this.closed) { void this.endRun(run); return; }
    // a start in progress sees the exit itself (waiting for ready, or for hello) and decides there
    if (!run.ready) return;
    void this.failed(run, this.exitFailure(run, 'by itself'));
  }

  private exitFailure(run: Run, when: string): Failure {
    const e = run.exit;
    if (run.spawnError) return failure('SPAWN_FAILED', `The engine could not be started (${run.spawnError}).`);
    const how = e?.code !== null && e?.code !== undefined ? `exit code ${e.code}` : e?.signal ? `signal ${e.signal}` : 'no exit code';
    if (e?.code === COLLAB_ENGINE_EXIT.refused) return failure('VERSION_MISMATCH', 'The engine refused the service as another build and stopped.', true);
    // not permanent: a clean engine is started again after its backoff, within maxRestarts like any other failure
    if (e?.code === COLLAB_ENGINE_EXIT.fault) return failure('ENGINE_FAULT', `The engine met an error nothing handled and ended itself rather than run on in a state nobody knows (${how}${when === 'by itself' ? '' : `, ${when}`}).`);
    return failure('EXITED', `The engine stopped ${when} (${how}).`);
  }

  /** One failure: said, the process ended, then a restart after its backoff or, past the limit, stopped for good. */
  private async failed(run: Run | undefined, error: unknown): Promise<void> {
    if (run) {
      if (run.handled) return;
      run.handled = true;
      run.expected = true;
    }
    if (this.closed) { if (run) await this.endRun(run); return; }
    const f = this.failureOf(run, error);
    this.lastError = { code: f.code, message: f.message, at: this.now() };
    const tail = run?.tail.trim().split(/\r?\n/).slice(-3).join(' | ');
    (this.o.log ?? ((line: string) => console.warn(line)))(`[collab] ${f.message}${tail ? ` Its last words: ${cut(tail, 600)}` : ''}`);
    // an engine that refused the service exits by itself once its answer is out: it is given a moment to, before its end
    if (run && f.code === 'VERSION_MISMATCH' && !run.exit) await Promise.race([run.exited, sleep(1000)]);
    if (run) await this.endRun(run);
    if (this.closed) return;
    if (f.permanent) { this.set('stopped', `${f.message} It is not started again until Lattice Aspect restarts, so that both come from the same build.`); return; }
    const times = this.restarts + 1;
    if (this.restarts >= this.maxRestarts) { this.set('stopped', `The engine failed ${times} time${times === 1 ? '' : 's'} in a row, so it is not started again until Lattice Aspect restarts. The last time: ${f.message}`); return; }
    const backoff = this.o.backoffMs?.length ? this.o.backoffMs : [1000, 4000, 15_000];
    const delay = Math.max(0, backoff[Math.min(this.restarts, backoff.length - 1)] ?? 1000);
    this.restarts += 1;
    this.nextStartAt = this.now() + delay;
    this.set('restarting', `Starting again in ${seconds(delay)} (restart ${this.restarts} of ${this.maxRestarts}) after: ${f.message}`);
    this.timer = setTimeout(() => {
      this.timer = undefined;
      this.nextStartAt = undefined;
      this.inScope(() => { void this.launch(); });
    }, delay);
    this.timer.unref?.();
  }

  private failureOf(run: Run | undefined, error: unknown): Failure {
    if (error instanceof CollabIpcError) {
      if (error.code === 'VERSION_MISMATCH') return failure('VERSION_MISMATCH', error.message, true);
      // the channel closed under a request: the exit says more than the request does
      if (error.code === 'ENGINE_GONE' && run?.exit) return this.exitFailure(run, 'before it answered hello');
      return failure(error.code, `The engine did not answer hello: ${error.message}`);
    }
    const f = error as Partial<Failure>;
    if (f && typeof f.code === 'string' && typeof f.message === 'string') return failure(f.code, f.message, !!f.permanent);
    // assertProcessScopeOpen: the service is closing
    const coded = error as { code?: unknown; message?: unknown };
    return failure(typeof coded?.code === 'string' ? coded.code : 'FAILED', cut(`The engine could not be started: ${String(coded?.message ?? error)}`, 300));
  }

  // ------------------------------------------------------------------ end

  /** Ends one engine process: its job (the exact members), then the handle Node holds for it; lets the job go. */
  private endRun(run: Run): Promise<void> {
    run.ending ??= (async () => {
      this.unwatch(run);
      const killMs = Math.max(1, this.o.killMs ?? 5000);
      const wait = (ms: number) => Promise.race([run.exited.then(() => true), sleep(ms).then(() => !!run.exit)]);
      try {
        if (!run.exit && run.identity) {
          const whole = await this.jobs.endJob(run.key).catch(() => undefined);
          if (whole?.result === 'ended') await wait(killMs);
        }
        // the handle Node holds for this child (libuv never reopens a numeric pid, so this cannot reach a reused one)
        if (!run.exit && run.child.pid) { try { run.child.kill(); } catch { /* gone */ } await wait(killMs); }
      } finally {
        if (run.jobAsked) { try { this.jobs.detach(run.key); } catch { /* its handle closes with the broker */ } }
      }
      run.client.close('ENGINE_GONE', 'The engine has exited.');
      if (run.exit) this.unrecord(run);
    })();
    return run.ending;
  }

  private set(state: CollabEngineState, reason?: string): void {
    this.state = state;
    this.since = this.now();
    this.reason = reason ? cut(reason, 600) : undefined;
    try { this.o.onState?.(this.status()); } catch { /* the listener's own */ }
  }

  // ------------------------------------------------------------------ the record (data/collab/processes.json)

  /** Every entry as written, other kinds included, so a rewrite keeps what this build does not know. */
  private readAll(): Array<Record<string, unknown>> {
    try {
      if (!fs.existsSync(this.file)) return [];
      const r = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { version?: unknown; processes?: unknown };
      if (r.version !== 1 || !Array.isArray(r.processes)) return [];
      return r.processes.filter((e): e is Record<string, unknown> => !!e && typeof e === 'object' && !Array.isArray(e));
    } catch {
      return [];
    }
  }

  private write(processes: Array<Record<string, unknown>>): void {
    try { writeFileDurable(this.file, JSON.stringify({ version: 1, processes }, null, 2)); } catch { /* the next write tries again; recovery then has less to go on */ }
  }

  private record(run: Run): void {
    const id = run.identity!;
    const rest = this.readAll().filter((e) => !(e.pid === id.pid && e.createdAt === id.createdAt));
    this.write([...rest, { kind: KIND, pid: id.pid, createdAt: id.createdAt, executable: id.executable, startedAt: new Date(this.startedAt ?? this.now()).toISOString(), service: process.pid } satisfies CollabProcessEntry]);
  }

  private unrecord(run: Run): void {
    const id = run.identity;
    if (!id) return;
    const all = this.readAll();
    const rest = all.filter((e) => !(e.kind === KIND && e.pid === id.pid && e.createdAt === id.createdAt));
    if (rest.length !== all.length) this.write(rest);
  }

  private async recoverOnce(): Promise<{ ended: number; dropped: number; kept: number }> {
    const all = this.readAll();
    if (!all.length) return { ended: 0, dropped: 0, kept: 0 };
    const inspect = this.o.inspect ?? ((pid, expected, end) => inspectWindowsProcess(pid, expected, end));
    const keep: Array<Record<string, unknown>> = [];
    let ended = 0, dropped = 0, kept = 0;
    for (const e of all) {
      // another kind is not this supervisor's to judge; an entry of this kind with no exact identity cannot be matched
      if (e.kind !== KIND) { keep.push(e); continue; }
      if (!validEntry(e)) { dropped += 1; continue; }
      const seen = await inspect(e.pid, { pid: e.pid, createdAt: e.createdAt, executable: e.executable }, true).catch(() => ({ state: 'inaccessible' as const }));
      // gone: ended now (the identity matched) or already gone; reused: someone else's process, left alone
      if (seen.state === 'gone') { if ('identity' in seen && seen.identity) ended += 1; else dropped += 1; continue; }
      if (seen.state === 'reused') { dropped += 1; continue; }
      kept += 1;
      keep.push(e);
    }
    // entries written meanwhile (a start that raced this) are kept too
    const now = this.readAll().filter((e) => !all.some((a) => a.pid === e.pid && a.createdAt === e.createdAt && a.kind === e.kind));
    if (keep.length !== all.length || now.length) this.write([...keep, ...now]);
    if (ended) (this.o.log ?? ((line: string) => console.warn(line)))(`[collab] Ended ${ended} engine process${ended === 1 ? '' : 'es'} an earlier run left running.`);
    return { ended, dropped, kept };
  }
}

function validEntry(e: unknown): e is CollabProcessEntry {
  const x = e as Partial<CollabProcessEntry> | null;
  return !!x && x.kind === KIND && Number.isSafeInteger(x.pid) && (x.pid as number) > 0 && typeof x.createdAt === 'string' && /^\d{1,20}$/.test(x.createdAt)
    && typeof x.executable === 'string' && x.executable.length > 0 && x.executable.length <= 32_768;
}
