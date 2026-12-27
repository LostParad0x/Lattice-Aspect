import fs from 'node:fs';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { coded } from '../../../lib/http.js';
import { writeJsonAtomic } from '../../../store.js';
import { assertProcessScopeOpen, trackProcess } from '../../../lib/process-scope.js';
import { runtimeEnvironment } from '../../../agents/managed/runtime-environment.js';
import { runtimeJobs } from '../../../agents/managed/runtime-job.js';
import { inspectWindowsProcess } from '../../../agents/managed/windows-process.js';
import { refusalExcerpt } from '../../../agents/managed/json-rpc.js';
import { ServerLog } from '../../../local/profiles.js';
import type { OwnedProcessIdentity } from '../../../../shared/unified.js';
import type { AudioCppSettings } from '../../../../shared/voice.js';
import { AUDIOCPP_LOAD_LIMIT_MS, AUDIOCPP_SERVER, audioCppConfig, audioCppProblem } from './audiocpp.js';
import type { SpeechHostEvent, SpeechHostInspect, SpeechHostJobs, SpeechHostSpawn, SpeechHostState, SpeechHostStatus, SpeechLease } from './host.js';

/**
 * The audio.cpp server host (2026-11-23; docs/voice/README.md, "audio.cpp, a second speech engine"): starts, owns, keeps warm
 * and stops `audiocpp_server.exe` for calls whose speech engine is audio.cpp. It keeps the speech.cpp host's rules
 * (speech/host.ts), and the two never share a process:
 *
 * - Spawned directly (no shell) from the folder Settings name, with the platform's allow-listed environment (no key, no
 *   proxy) and NO_COLOR, attached to its own Windows job before anything else is done with it; one that cannot be owned is
 *   ended through its own handle and the start refuses.
 * - Its identity (pid, creation time, executable) goes to data/voice/processes.json (kind `audiocpp-server`) before the wait
 *   for it to answer, and is removed once its exit is seen. After a crash the next start (or recover()) ends a server the
 *   last run left only when all three still match; a pid that is now someone else's is left alone and its entry dropped.
 *   The speech.cpp host and the brains' ledger keep entries of this kind as they find them.
 * - Stopped by its job's exact members, then the handle Node holds, never by a bare PID or an image name (AGENTS.md rule 5).
 * - Loopback only: the config it writes says `"host": "127.0.0.1"`, on a free port chosen at each start. The config file is
 *   the app's own (<data>/voice/audiocpp/server.json): the model, the CUDA backend, lazy load, one model, the web page off,
 *   and the memory options from Settings' allow-list (speech/audiocpp.ts audioCppConfig; the experts never pinned in RAM).
 * - Its output goes to a log file (<data>/voice/audiocpp/logs/, the newest five kept, 4 MB each at most: local/profiles.ts
 *   ServerLog); only a short excerpt with anything shaped like a key removed ever reaches the owner's screen.
 * - The memory guard: the PC's available RAM is read before the start (it needs about AUDIOCPP_RAM_BYTES while it runs, as
 *   measured; with less the start refuses) and every few seconds while the server runs (os.freemem: Windows' available
 *   physical memory, no process started). Two readings in a row under the floor end the server, said in plain words, and
 *   the call that uses it ends with that reason. This is ComfyUI's guard (local-media/service.ts), for the same reason:
 *   pinning audio.cpp's experts in RAM once took over 33 GB while loading.
 *
 * - The load step (2026-11-23, after the first real run): the server answers /health before Drama 3 is loaded, and the first
 *   speech request loads it, 47.8 s to the first sound after a PC start (speech/audiocpp.ts, AUDIOCPP_LOAD_LIMIT_MS). So the
 *   host loads the model once /health answers (the `load` passed in: one short word whose sound is dropped) and a lease
 *   resolves only when the model has answered: state `loading` with AUDIOCPP_LOADING_DETAIL, which the Voice panel shows,
 *   then `ready`. A load that fails, or runs past its own limit (loadMs, three minutes), ends the server and says why; the
 *   memory guard watches the load too. A call that asks while a load is under way (one an earlier call started and then left,
 *   which goes on and becomes warm) waits for that same load, within its limit, and is told so (AUDIOCPP_STILL_LOADING).
 *
 * Kept warm after the last lease for keepWarmMinutes (0 to 120; 0 stops it with the call), as speech.cpp's server is, and
 * stopped when the app quits or the module is switched off. The health check and the load are passed in, so this file
 * reaches nothing on the network itself; the free port is found by binding 127.0.0.1 for an instant.
 */

/** What the Voice panel says while Drama 3 loads before a call goes live (the measured times, rounded). */
export const AUDIOCPP_LOADING_DETAIL = 'Loading the voice (Drama 3) into the graphics card: about 10 seconds, or about a minute the first time after the PC starts.';
/** What a call is told when it joins a load an earlier start began. */
export const AUDIOCPP_STILL_LOADING = 'The voice is still loading (Drama 3, started a moment ago); this call waits for it, about a minute at most the first time after the PC starts.';

export type AudioHostReason = 'program_missing' | 'model_missing' | 'voice_missing' | 'low_memory' | 'timeout' | 'load_failed' | 'exited' | 'port_busy' | 'not_owned' | 'out_of_memory' | 'stopped' | 'cancelled' | 'conflict';
export type AudioHostError = Error & { code: string; reason: AudioHostReason };

const CODES: Record<AudioHostReason, string> = {
  program_missing: 'UNAVAILABLE', model_missing: 'UNAVAILABLE', voice_missing: 'UNAVAILABLE', low_memory: 'UNAVAILABLE', timeout: 'UNAVAILABLE', load_failed: 'UNAVAILABLE', exited: 'UNAVAILABLE',
  port_busy: 'CONFLICT', not_owned: 'UNAVAILABLE', out_of_memory: 'UNAVAILABLE', stopped: 'UNAVAILABLE', cancelled: 'CANCELLED', conflict: 'CONFLICT',
};
const fail = (reason: AudioHostReason, message: string): AudioHostError => Object.assign(coded(message, CODES[reason]), { reason }) as AudioHostError;

/** The record kind of an audio.cpp server in data/voice/processes.json. */
export const AUDIOCPP_PROCESS_KIND = 'audiocpp-server';
const GIB = 1024 ** 3;
/** RAM the server held while it ran, as measured with the measured options (17 GB): a start needs at least this available. */
export const AUDIOCPP_RAM_BYTES = 17 * GIB;
/** Under this much available RAM at two readings in a row, the guard ends the server (ComfyUI's default floor). */
export const AUDIOCPP_FLOOR_BYTES = 4 * GIB;
export const AUDIOCPP_GUARD_EVERY_MS = 3000;
const GUARD_LOW_READINGS = 2;
const LOG_KEEP = 5;
const TAIL = 30;
const OOM = /out of (device )?memory|cudaErrorMemoryAllocation|failed to allocate|CUDA error: out of memory/i;
const BIND = /address already in use|failed to bind|bind failed|could not bind|EADDRINUSE/i;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.());
const clampMinutes = (m: number) => (Number.isFinite(m) ? Math.min(120, Math.max(0, m)) : 15);
const gibText = (n: number) => `${(n / GIB).toFixed(1)} GiB`;

export interface AudioProcessEntry extends OwnedProcessIdentity {
  kind: typeof AUDIOCPP_PROCESS_KIND;
  url: string;
  startedAt: string;
  service: number;
}

export interface AudioCppHostOptions {
  /** The app's data folder: the config, the logs and the record of processes go under <dataDir>/voice. */
  dataDir: string;
  /** True when the server at `url` answers its health check; passed in, so this file reaches nothing. */
  health(url: string, signal: AbortSignal): Promise<boolean>;
  /** Loads Drama 3 in the server at `url`, resolving once the model has answered (speech/audiocpp.ts loadAudioCppModel);
   * passed in like the health check. The host aborts the signal at its own limit (loadMs) or when the server ends. */
  load(url: string, signal: AbortSignal): Promise<unknown>;
  /** The load step's limit (default AUDIOCPP_LOAD_LIMIT_MS, three minutes: the measured cold load with room to spare). */
  loadMs?: number;
  jobs?: SpeechHostJobs;
  inspect?: SpeechHostInspect;
  spawn?: SpeechHostSpawn;
  env?: NodeJS.ProcessEnv;
  /** Tests only: the program run in place of <folder>\audiocpp_server.exe (a Node), and arguments put before its own. */
  program?: string;
  prefixArgs?: string[];
  /** How long it may take to answer /health after it starts (default 90 s: it answers before the model loads). */
  readyMs?: number;
  pollMs?: number;
  stopMs?: number;
  timer?: (fn: () => void, ms: number) => { cancel(): void };
  onEvent?: (e: SpeechHostEvent) => void;
  /** The PC's available RAM in bytes (os.freemem). Tests inject readings. */
  availableMemory?: () => number;
  guardEveryMs?: number;
  /** The guard's floor (default AUDIOCPP_FLOOR_BYTES) and what a start needs available (default AUDIOCPP_RAM_BYTES). */
  floorBytes?: number;
  startBytes?: number;
  /** A free port on 127.0.0.1 (tests may give their own). */
  port?: () => Promise<number>;
}

export interface AudioHostRequest { audiocpp: AudioCppSettings; keepWarmMinutes: number }

interface Plan { program: string; folder: string; model: string; fingerprint: string; options: Pick<AudioCppSettings, 'diskExperts' | 'expertCache' | 'contextLength'> }

interface Running {
  child: ChildProcess;
  key: string;
  url: string;
  port: number;
  fingerprint: string;
  identity?: OwnedProcessIdentity;
  ready: boolean;
  exited: Promise<void>;
  exit?: { code: number | null; signal: NodeJS.Signals | null };
  spawnError?: string;
  oom: boolean;
  bind: boolean;
  tail: string[];
  log: ServerLog;
  /** The memory guard ended it: why, in plain words. */
  guarded?: string;
  ending?: Promise<boolean>;
  /** Ends the load step's request when the server is ended while it loads. */
  loadAbort?: AbortController;
}

/** A free port on 127.0.0.1: bound for an instant and let go. */
export function freeLoopbackPort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const s = net.createServer();
    s.once('error', reject);
    s.listen({ host: '127.0.0.1', port: 0, exclusive: true }, () => { const port = (s.address() as net.AddressInfo).port; s.close(() => resolve(port)); });
  });
}

/** The child's environment: the platform allow-list and NO_COLOR, nothing else (no key, no proxy). */
export function audioServerEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = runtimeEnvironment(base);
  env.NO_COLOR = '1';
  return env;
}

let seq = 0;

export class AudioCppHost {
  private server?: Running;
  private starting?: { fingerprint: string; promise: Promise<Running> };
  private warm?: { cancel(): void };
  private warmUntil?: number;
  private users = 0;
  private closed = false;
  private epoch = 0;
  private recovered?: Promise<{ ended: number; dropped: number; kept: number }>;
  private state: SpeechHostState = 'idle';
  private detail?: string;
  private guard?: NodeJS.Timeout;
  private low = 0;
  private readonly dir: string;
  private readonly file: string;

  constructor(private readonly opts: AudioCppHostOptions) {
    this.dir = path.join(opts.dataDir, 'voice', 'audiocpp');
    this.file = path.join(opts.dataDir, 'voice', 'processes.json');
  }

  status(): SpeechHostStatus {
    const s = this.server;
    return {
      state: this.state, owned: !!s, users: this.users, ...(s ? { url: s.url } : {}), ...(s?.identity ? { identity: s.identity } : {}),
      ...(this.detail ? { detail: this.detail } : {}), ...(this.warm && this.warmUntil ? { warmUntil: this.warmUntil } : {}),
    };
  }

  /** Why these settings cannot be started, in plain words, or null. Starts and reaches nothing. */
  check(s: AudioCppSettings): string | null {
    try { this.plan(s); return null; } catch (error) { return (error as Error).message; }
  }

  /** A call wants to speak: the server is started (or the warm one reused) and the lease resolves once it answers /health.
   * An aborted signal stops the wait (a server already starting goes on and becomes warm). */
  async acquire(req: AudioHostRequest, signal?: AbortSignal): Promise<SpeechLease> {
    if (this.closed) throw fail('stopped', 'The voice is switched off or the app is closing, so the audio.cpp server was not started.');
    let plan: Plan;
    try { plan = this.plan(req.audiocpp); } catch (error) { this.emit('failed', (error as Error).message); throw error; }
    const pending = this.starting?.fingerprint ?? this.server?.fingerprint;
    if (pending && pending !== plan.fingerprint) {
      if (this.users > 0) throw fail('conflict', 'A call is still using the audio.cpp server with other settings; the new settings apply to the next call.');
      await this.stopServer('The audio.cpp settings changed, so the server was started again with them.');
    }
    this.cancelWarm();
    this.users += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.users = Math.max(0, this.users - 1);
      if (this.users === 0) this.scheduleWarm(req.keepWarmMinutes);
    };
    try {
      if (signal?.aborted) throw fail('cancelled', 'The call ended before the audio.cpp server was ready.');
      // a load an earlier start began (a call that left while it loaded): this call waits for that same load, within the
      // load's own limit, and is told so; its first piece then never waits for the model
      if (this.starting && this.state === 'loading') this.emit('loading', AUDIOCPP_STILL_LOADING, this.server?.identity);
      const s = await this.withAbort(this.ensure(plan), signal);
      return { url: s.url, voice: '', owned: true, ...(s.identity ? { identity: s.identity } : {}), release };
    } catch (error) {
      release();
      throw error;
    }
  }

  async stop(): Promise<void> {
    this.cancelWarm();
    await this.stopServer();
  }

  async shutdown(): Promise<void> {
    this.closed = true;
    await this.stop();
  }

  recover(): Promise<{ ended: number; dropped: number; kept: number }> {
    this.recovered ??= this.recoverOnce().catch(() => ({ ended: 0, dropped: 0, kept: 0 }));
    return this.recovered;
  }

  // ------------------------------------------------------------------ the plan

  private plan(s: AudioCppSettings): Plan {
    const problem = audioCppProblem(s);
    if (problem) {
      const reason: AudioHostReason = /package|\.gguf/i.test(problem) ? 'model_missing' : /voice reference|transcript/i.test(problem) ? 'voice_missing' : 'program_missing';
      throw fail(reason, problem);
    }
    const folder = s.folder.trim(), model = s.model.trim();
    const options = { diskExperts: s.diskExperts !== false, expertCache: s.expertCache, contextLength: s.contextLength };
    const program = this.opts.program ?? path.win32.join(folder, AUDIOCPP_SERVER);
    return { program, folder, model, options, fingerprint: JSON.stringify([folder.toLowerCase(), model.toLowerCase(), options.diskExperts, options.expertCache, options.contextLength]) };
  }

  // ------------------------------------------------------------------ start

  private ensure(plan: Plan): Promise<Running> {
    const s = this.server;
    if (s?.ready && !s.exit && !s.ending) return Promise.resolve(s);
    if (!this.starting) {
      const promise = this.start(plan).finally(() => { if (this.starting?.promise === promise) this.starting = undefined; });
      this.starting = { fingerprint: plan.fingerprint, promise };
    }
    return this.starting.promise;
  }

  private available(): number { return (this.opts.availableMemory ?? os.freemem)(); }

  private async start(plan: Plan): Promise<Running> {
    const epoch = this.epoch;
    const check = () => { if (this.closed || this.epoch !== epoch) throw fail('stopped', 'The audio.cpp server was stopped while it was starting.'); };
    this.emit('starting', 'Starting the audio.cpp server.');
    try {
      await this.recover();
      check();
      const need = this.opts.startBytes ?? AUDIOCPP_RAM_BYTES, have = this.available();
      if (have < need) throw fail('low_memory', `The audio.cpp server was not started: it needs about ${gibText(need)} of the PC's memory (RAM) while it runs, as measured, and only ${gibText(have)} is available now. Close something large and try again.`);
      const port = await (this.opts.port ?? freeLoopbackPort)();
      check();
      const config = path.join(this.dir, 'server.json');
      writeJsonAtomic(config, audioCppConfig({ port, model: plan.model, options: plan.options }));
      const run = this.spawnServer(plan, port, config);
      try {
        const jobs = this.opts.jobs ?? runtimeJobs;
        if (!run.child.pid) await Promise.race([run.exited, sleep(1000)]);
        const id = run.child.pid ? await jobs.own(run.key, run.child.pid, plan.program).catch(() => undefined) : undefined;
        if (!id) {
          if (run.spawnError || run.exit) throw this.failureOf(run, plan);
          throw fail('not_owned', 'The audio.cpp server could not be placed in a Windows job the app owns, so it was stopped and nothing else was started.');
        }
        run.identity = id;
        this.record(run);
        run.log.note(`owned as PID ${id.pid}; listening on ${run.url}.`);
        check();
        this.watchMemory();
        this.emit('starting', `Waiting for the audio.cpp server to answer on ${run.url}.`, id);
        await this.waitReady(run, check);
        // it answers before Drama 3 is loaded: the model is loaded now, before any call speaks through it
        this.emit('loading', AUDIOCPP_LOADING_DETAIL, id);
        const took = await this.loadModel(run, check);
        run.ready = true;
        this.emit('ready', `The voice is loaded (Drama 3, ${(took / 1000).toFixed(1)} s) and the audio.cpp server is ready at ${run.url}.`, id);
        if (this.users === 0 && this.warm) this.emit('warm', 'Kept warm so the next call starts at once.', id);
        return run;
      } catch (error) {
        await this.endRun(run);
        throw error;
      }
    } catch (error) {
      const e = error as AudioHostError;
      if (e.reason !== 'stopped') this.emit('failed', e.message);
      throw error;
    }
  }

  private spawnServer(plan: Plan, port: number, config: string): Running {
    assertProcessScopeOpen();
    const logs = path.join(this.dir, 'logs');
    fs.mkdirSync(logs, { recursive: true });
    this.pruneLogs(logs);
    const log = new ServerLog(path.join(logs, `server-${new Date().toISOString().replace(/[:.]/g, '-')}.log`), false);
    const args = ['--config', config];
    log.note(`${new Date().toISOString()} starting ${plan.program} ${args.join(' ')} (in ${plan.folder}).`);
    const run$ = this.opts.spawn ?? (spawn as unknown as SpeechHostSpawn);
    const child = run$(plan.program, [...(this.opts.prefixArgs ?? []), ...args], { env: audioServerEnv(this.opts.env ?? process.env), cwd: plan.folder, windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const run: Running = { child, key: `voice-audiocpp-${process.pid}-${(seq += 1)}`, url: `http://127.0.0.1:${port}`, port, fingerprint: plan.fingerprint, ready: false, oom: false, bind: false, tail: [], log, exited: Promise.resolve() };
    run.exited = new Promise<void>((resolve) => {
      child.once('exit', (code, signal) => { run.exit = { code, signal }; run.log.note(`${new Date().toISOString()} ended with ${code !== null ? `exit code ${code}` : `signal ${signal ?? 'none'}`}.`); resolve(); });
      child.on('error', (e: NodeJS.ErrnoException) => { if (child.pid || run.spawnError) return; run.spawnError = String(e?.code ?? 'error'); run.exit ??= { code: null, signal: null }; run.log.note(`could not be run: ${run.spawnError}`); resolve(); });
    });
    let buf = '';
    const take = (chunk: Buffer | string) => {
      run.log.write(chunk);
      buf += typeof chunk === 'string' ? chunk : chunk.toString('utf8');
      if (buf.length > 64 * 1024) buf = buf.slice(-16 * 1024);
      for (let end; (end = buf.search(/\r?\n/)) >= 0;) { const line = buf.slice(0, end); buf = buf.slice(buf[end] === '\r' ? end + 2 : end + 1); this.onLine(run, line); }
    };
    child.stdout?.on('data', take);
    child.stderr?.on('data', take);
    trackProcess(child, () => { void this.endRun(run); });
    this.server = run;
    void run.exited.then(() => this.onExit(run));
    return run;
  }

  private onLine(run: Running, raw: string): void {
    // eslint-disable-next-line no-control-regex
    const line = raw.replace(/\u001b\[[0-9;?]*[A-Za-z]/g, '').replace(/\p{Cc}+/gu, ' ').trim();
    if (!line) return;
    if (OOM.test(line)) run.oom = true;
    if (BIND.test(line)) run.bind = true;
    run.tail.push(refusalExcerpt(line));
    if (run.tail.length > TAIL) run.tail.shift();
  }

  private async waitReady(run: Running, check: () => void): Promise<void> {
    const limit = this.opts.readyMs ?? 90_000, poll = this.opts.pollMs ?? 500;
    const deadline = Date.now() + limit;
    for (;;) {
      check();
      if (run.exit || run.spawnError || run.guarded) throw this.failureOf(run);
      const left = deadline - Date.now();
      if (left <= 0) throw fail('timeout', `The audio.cpp server did not answer within ${Math.round(limit / 1000)} seconds, so it was stopped.${run.tail.length ? ` Its last words: ${run.tail[run.tail.length - 1]}` : ''}`);
      if (await this.healthy(run.url, Math.min(2000, left))) { if (run.exit) throw this.failureOf(run); return; }
      await Promise.race([sleep(Math.min(poll, Math.max(1, deadline - Date.now()))), run.exited]);
    }
  }

  /**
   * The load step: Drama 3 is loaded through the `load` passed in, within its own limit (loadMs), while the memory guard
   * watches. Resolves with the time it took once the model has answered; otherwise throws in plain words: the server ended
   * (by itself or by the guard), the host was stopped, the limit passed, or the server refused.
   */
  private async loadModel(run: Running, check: () => void): Promise<number> {
    const limit = this.opts.loadMs ?? AUDIOCPP_LOAD_LIMIT_MS, t0 = Date.now();
    const ac = new AbortController();
    run.loadAbort = ac;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; ac.abort(); }, limit);
    try {
      await Promise.race([this.opts.load(run.url, ac.signal), run.exited.then(() => { throw this.failureOf(run); })]);
    } catch (error) {
      ac.abort();
      check();
      if (run.exit || run.spawnError || run.guarded) throw this.failureOf(run);
      if (timedOut) throw fail('timeout', `The voice (Drama 3) did not finish loading within ${Math.round(limit / 1000)} second${Math.round(limit / 1000) === 1 ? '' : 's'}, so the audio.cpp server was stopped. After a PC start it was measured at about a minute; a slower drive takes longer.${run.tail.length ? ` Its last words: ${run.tail[run.tail.length - 1]}` : ''}`);
      const why = (error as Error)?.message || 'no reason given';
      throw fail('load_failed', `The audio.cpp server could not load the voice (Drama 3), so it was stopped: ${why.replace(/\.$/, '')}.`);
    } finally {
      clearTimeout(timer);
      run.loadAbort = undefined;
    }
    check();
    if (run.exit || run.guarded) throw this.failureOf(run);
    const took = Date.now() - t0;
    run.log.note(`${new Date().toISOString()} Drama 3 loaded in ${(took / 1000).toFixed(1)} s.`);
    return took;
  }

  private async healthy(url: string, ms: number): Promise<boolean> {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), ms);
    try { return (await this.opts.health(url, ac.signal)) === true; } catch { return false; } finally { clearTimeout(t); }
  }

  /** Why the server did not come up (or stopped), in plain words, from what it said and how it ended. */
  private failureOf(run: Running, plan?: Plan): AudioHostError {
    const last = run.tail.length ? ` Its last words: ${run.tail[run.tail.length - 1]}` : '';
    if (run.guarded) return fail('low_memory', run.guarded);
    if (run.spawnError) return fail('program_missing', `${AUDIOCPP_SERVER} could not be started (${run.spawnError.slice(0, 40)}) from ${(plan?.folder ?? 'the folder in Settings').slice(0, 260)}.`);
    if (run.oom) return fail('out_of_memory', `Drama 3 did not fit in the graphics card's memory. It needs an NVIDIA card with 16 GB or more, with little else on it.${last}`);
    if (run.bind) return fail('port_busy', `Port ${run.port} on 127.0.0.1 was taken before the audio.cpp server could listen there; try the call again.${last}`);
    const code = run.exit?.code;
    return fail('exited', `The audio.cpp server stopped while starting (${code !== null && code !== undefined ? `exit code ${code}` : run.exit?.signal ? `signal ${run.exit.signal}` : 'no exit code'}). Its log is in ${path.join(this.dir, 'logs')}.${last}`);
  }

  // ------------------------------------------------------------------ the memory guard

  private watchMemory(): void {
    if (this.guard) return;
    this.low = 0;
    this.guard = setInterval(() => this.guardTick(), this.opts.guardEveryMs ?? AUDIOCPP_GUARD_EVERY_MS);
    this.guard.unref?.();
  }

  private stopWatching(): void {
    if (this.guard) clearInterval(this.guard);
    this.guard = undefined;
    this.low = 0;
  }

  private guardTick(): void {
    const run = this.server;
    if (!run || run.exit || run.ending) { this.stopWatching(); return; }
    const floor = this.opts.floorBytes ?? AUDIOCPP_FLOOR_BYTES;
    let have: number;
    try { have = this.available(); } catch { return; }
    this.low = have < floor ? this.low + 1 : 0;
    if (this.low < GUARD_LOW_READINGS) return;
    const why = `The memory guard stopped the audio.cpp server: the PC had ${gibText(have)} of RAM available, under the ${gibText(floor)} floor, at ${GUARD_LOW_READINGS} readings in a row.`;
    run.guarded = why;
    run.log.note(`memory guard: ${gibText(have)} of RAM available, under the ${gibText(floor)} floor; ending PID ${run.identity?.pid ?? run.child.pid}.`);
    this.stopWatching();
    const wasReady = run.ready;
    void this.endRun(run).then(() => {
      this.cancelWarm();
      if (wasReady) this.emit('exited', why, run.identity);
      this.state = 'idle';
      this.detail = why;
    });
  }

  // ------------------------------------------------------------------ stop

  private async stopServer(reason?: string): Promise<void> {
    this.epoch += 1;
    const starting = this.starting?.promise;
    const run = this.server;
    if (run) {
      this.emit('stopping', reason ?? 'Stopping the audio.cpp server.', run.identity);
      await this.endRun(run);
    }
    if (starting) await starting.catch(() => undefined);
    if (this.server && this.server !== run) await this.endRun(this.server);
    if (run || starting) this.emit('idle', reason ?? 'The audio.cpp server is stopped.');
  }

  /** Ends one server the app started: its job (or the job's exact members), then the handle Node holds, then lets the job go. */
  private endRun(run: Running): Promise<boolean> {
    run.ending ??= (async () => {
      run.loadAbort?.abort();
      const jobs = this.opts.jobs ?? runtimeJobs;
      const wait = (ms: number) => Promise.race([run.exited.then(() => true), sleep(ms).then(() => !!run.exit)]);
      const stopMs = this.opts.stopMs ?? 5000;
      try {
        if (!run.exit && run.identity) {
          jobs.force?.(run.key);
          const whole = jobs.endJob ? await jobs.endJob(run.key).catch(() => undefined) : undefined;
          let asked = whole?.result === 'ended';
          if (!asked) {
            const snap = await jobs.members(run.key).catch(() => ({ attached: false, members: [] as Array<{ pid: number; createdAt: string; executable?: string }> }));
            for (const m of snap.members) if (m.executable) { await jobs.end(run.key, { pid: m.pid, createdAt: m.createdAt, executable: m.executable }, false).catch(() => undefined); asked = true; }
          }
          if (asked) await wait(stopMs);
        }
        if (!run.exit && run.child.pid) { try { run.child.kill(); } catch { /* gone */ } await wait(stopMs); }
      } finally {
        jobs.detach(run.key);
      }
      if (this.server === run) { this.server = undefined; this.stopWatching(); }
      if (run.exit) this.unrecord(run);
      return !!run.exit;
    })();
    return run.ending;
  }

  private onExit(run: Running): void {
    if (run.ending) return;
    const was = run.ready;
    void this.endRun(run).then(() => {
      if (!was) return;
      this.cancelWarm();
      const how = run.exit?.code !== null && run.exit?.code !== undefined ? `exit code ${run.exit.code}` : run.exit?.signal ? `signal ${run.exit.signal}` : 'no exit code';
      this.emit('exited', `The audio.cpp server stopped by itself (${how}).${run.oom ? ' It ran out of memory on the graphics card.' : ''} Its log is in ${path.join(this.dir, 'logs')}.`, run.identity);
      this.state = 'idle';
    });
  }

  // ------------------------------------------------------------------ warm

  private scheduleWarm(minutes: number): void {
    this.cancelWarm();
    if (!this.server && !this.starting) return;
    const m = clampMinutes(minutes);
    if (m === 0) { void this.stopServer('The call ended; the audio.cpp server is not kept warm.'); return; }
    const ms = Math.round(m * 60_000);
    const timer = this.opts.timer ?? ((fn: () => void, t: number) => { const h = setTimeout(fn, t); h.unref?.(); return { cancel: () => clearTimeout(h) }; });
    const handle = timer(() => {
      if (this.warm !== handle) return;
      this.warm = undefined; this.warmUntil = undefined;
      if (this.users === 0) void this.stopServer(`The audio.cpp server was kept warm for ${m} minute${m === 1 ? '' : 's'} after the last call and is now stopped.`);
    }, ms);
    this.warm = handle;
    this.warmUntil = Date.now() + ms;
    if (this.server?.ready) this.emit('warm', `Kept warm for ${m} minute${m === 1 ? '' : 's'} so the next call starts at once.`, this.server.identity);
  }

  private cancelWarm(): void {
    const w = this.warm;
    this.warm = undefined; this.warmUntil = undefined;
    w?.cancel();
    if (this.state === 'warm' && this.server?.ready) this.state = 'ready';
  }

  private withAbort<T>(p: Promise<T>, signal?: AbortSignal): Promise<T> {
    if (!signal) return p;
    return new Promise<T>((resolve, reject) => {
      const onAbort = () => reject(fail('cancelled', 'The call ended before the audio.cpp server was ready.'));
      if (signal.aborted) { onAbort(); return; }
      signal.addEventListener('abort', onAbort, { once: true });
      p.then((v) => { signal.removeEventListener('abort', onAbort); resolve(v); }, (e) => { signal.removeEventListener('abort', onAbort); reject(e); });
    });
  }

  private emit(state: SpeechHostEvent['state'], detail?: string, identity?: OwnedProcessIdentity): void {
    if (state !== 'exited') this.state = state;
    this.detail = detail;
    try { this.opts.onEvent?.({ state, ...(detail ? { detail } : {}), ...(identity ? { identity } : {}) }); } catch { /* the listener's own */ }
  }

  private pruneLogs(dir: string): void {
    try {
      const mine = fs.readdirSync(dir).filter((f) => /^server-.*\.log$/.test(f)).sort();
      for (const f of mine.slice(0, Math.max(0, mine.length - (LOG_KEEP - 1)))) fs.rmSync(path.join(dir, f), { force: true });
    } catch { /* kept: the next start tries again */ }
  }

  // ------------------------------------------------------------------ the record (data/voice/processes.json)

  /** Every entry as found (any kind), so other kinds are written back as they were. */
  private readAll(): unknown[] {
    try {
      if (!fs.existsSync(this.file)) return [];
      const r = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { version?: unknown; processes?: unknown };
      return r.version === 1 && Array.isArray(r.processes) ? r.processes : [];
    } catch { return []; }
  }

  private write(processes: unknown[]): void {
    try { writeJsonAtomic(this.file, { version: 1, processes }); } catch { /* the next write tries again */ }
  }

  private record(run: Running): void {
    const id = run.identity!;
    const rest = this.readAll().filter((e) => !(isOurs(e) && e.pid === id.pid && e.createdAt === id.createdAt));
    this.write([...rest, { kind: AUDIOCPP_PROCESS_KIND, pid: id.pid, createdAt: id.createdAt, executable: id.executable, url: run.url, startedAt: new Date().toISOString(), service: process.pid } satisfies AudioProcessEntry]);
  }

  private unrecord(run: Running): void {
    const id = run.identity;
    if (!id) return;
    const all = this.readAll();
    const rest = all.filter((e) => !(isOurs(e) && e.pid === id.pid && e.createdAt === id.createdAt));
    if (rest.length !== all.length) this.write(rest);
  }

  private async recoverOnce(): Promise<{ ended: number; dropped: number; kept: number }> {
    const all = this.readAll();
    const ours = this.server?.identity;
    const inspect = this.opts.inspect ?? ((pid, expected, end) => inspectWindowsProcess(pid, expected, end));
    const keep: unknown[] = [];
    let ended = 0, dropped = 0, kept = 0;
    for (const e of all) {
      if (!isOurs(e) || (ours && ours.pid === e.pid && ours.createdAt === e.createdAt)) { keep.push(e); continue; }
      const seen = await inspect(e.pid, { pid: e.pid, createdAt: e.createdAt, executable: e.executable }, true).catch(() => ({ state: 'inaccessible' as const }));
      if (seen.state === 'gone') { if (seen.identity) ended += 1; else dropped += 1; continue; }
      if (seen.state === 'reused') { dropped += 1; continue; }
      kept += 1; keep.push(e);
    }
    const key = (e: unknown) => { const x = e as { pid?: unknown; createdAt?: unknown; kind?: unknown }; return `${String(x?.kind)}|${String(x?.pid)}|${String(x?.createdAt)}`; };
    const before = new Set(all.map(key));
    const now = this.readAll().filter((e) => !before.has(key(e)));
    if (keep.length !== all.length || now.length) this.write([...keep, ...now]);
    if (ended) this.emit(this.state, 'Ended an audio.cpp server the app left running before it last stopped.');
    return { ended, dropped, kept };
  }
}

function isOurs(e: unknown): e is AudioProcessEntry {
  const x = e as Partial<AudioProcessEntry> | null;
  return !!x && typeof x === 'object' && x.kind === AUDIOCPP_PROCESS_KIND && Number.isSafeInteger(x.pid) && (x.pid as number) > 0
    && typeof x.createdAt === 'string' && /^\d{1,20}$/.test(x.createdAt) && typeof x.executable === 'string' && path.win32.isAbsolute(x.executable) && x.executable.length <= 32768;
}
