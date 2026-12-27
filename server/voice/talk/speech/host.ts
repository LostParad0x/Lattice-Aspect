import fs from 'node:fs';
import path from 'node:path';
import { createHash, randomBytes } from 'node:crypto';
import { spawn, type ChildProcess } from 'node:child_process';
import { coded } from '../../../lib/http.js';
import { writeJsonAtomic } from '../../../store.js';
import { assertProcessScopeOpen, trackProcess } from '../../../lib/process-scope.js';
import { runtimeEnvironment } from '../../../agents/managed/runtime-environment.js';
import { runtimeJobs, type RuntimeJobs } from '../../../agents/managed/runtime-job.js';
import { inspectWindowsProcess, type ProcessObservation } from '../../../agents/managed/windows-process.js';
import { refusalExcerpt } from '../../../agents/managed/json-rpc.js';
import type { OwnedProcessIdentity } from '../../../../shared/unified.js';
import type { SpeechCppSettings } from '../../../../shared/voice.js';
import { speechCppVoiceName } from './speechcpp.js';
import { readAudioCppVoice } from './audiocpp.js';

/**
 * The speech server host (2026-11-17; qa/voice-proof/BUILD-PLAN.md, package C): starts, owns, keeps warm and stops the
 * local speech.cpp server (`speech.exe serve`) when the owner has the app run it, that is when Settings name its program
 * (`talk.speech.speechcpp.program`). With no program named the owner runs the server himself: the host starts nothing,
 * checks only that the address is loopback, and the engine (speech/speechcpp.ts) just connects.
 *
 * The launch is the proof's (C:\Temp\aos-voice-proof\drama3\NOTES.md): `speech.exe serve <model.gguf> --host 127.0.0.1
 * --port <port> [--device <name>] [--add-voice <voice>=<file.voice.gguf>]` with SPEECH_NO_UPDATE_CHECK=1 and NO_COLOR=1.
 * The device is chosen by name: the setting may be speech.cpp's own name (Vulkan2) or words of the card's description
 * (R9700), looked up in `speech.exe devices --json` before the model loads, so a renumbered card is still found. The proof's
 * start-drama3.cmd is not used: it starts the server detached through WMI, outside any job.
 *
 * Ownership, enforced here:
 * - Spawned directly (no shell), with an environment built from the platform allow-list (runtimeEnvironment: no key, no
 *   proxy), attached to its own Windows job (runtime jobs, as server/voice/live-worker.ts) before anything else is done
 *   with it; when it cannot be owned it is ended through its own handle and the start refuses.
 * - Its identity (pid, creation time, executable, as the job broker observed it) is written to data/voice/processes.json
 *   before the wait for it to answer, and removed once its exit is seen.
 * - It is stopped by its job (the job's exact members), then through the handle Node holds for it, never by a bare PID
 *   or an image name (AGENTS.md rule 5). A server the app did not start is never stopped.
 * - It listens on 127.0.0.1 only; an address that is not loopback is refused before anything starts.
 * - Model and voice must be absolute paths to GGUF files that exist, so speech.exe never fetches a model by name.
 * - Its output is read only to say what went wrong; nothing of it is logged or kept beyond a short excerpt with anything
 *   shaped like a key removed (refusalExcerpt).
 * - After a crash or a restart of the service, the next start (or recover()) ends a server the last run left behind only
 *   when the same pid, creation time and executable still match (windows-process.ts ends it through one held handle); a
 *   pid that now belongs to something else is left alone and its entry dropped.
 *
 * Kept warm: after the last lease is released the server stays up for keepWarmMinutes (0 to 120; 0 stops it at once), so
 * the next call starts at once; a lease taken inside that time reuses it. shutdown() (the app quits, or the module is
 * switched off) stops it and takes no new lease. The health check is passed in, so this file makes no network call.
 */

export type SpeechHostReason = 'not_loopback' | 'program_missing' | 'model_missing' | 'voice_missing' | 'device_not_found' | 'devices_unreadable'
  | 'out_of_memory' | 'timeout' | 'exited' | 'port_busy' | 'not_owned' | 'refused' | 'stopped' | 'cancelled' | 'conflict';
export type SpeechHostError = Error & { code: string; reason: SpeechHostReason };

const CODES: Record<SpeechHostReason, string> = {
  not_loopback: 'BAD_REQUEST', program_missing: 'UNAVAILABLE', model_missing: 'UNAVAILABLE', voice_missing: 'UNAVAILABLE', device_not_found: 'UNAVAILABLE',
  devices_unreadable: 'UNAVAILABLE', out_of_memory: 'UNAVAILABLE', timeout: 'UNAVAILABLE', exited: 'UNAVAILABLE', port_busy: 'CONFLICT', not_owned: 'UNAVAILABLE',
  refused: 'UNAVAILABLE', stopped: 'UNAVAILABLE', cancelled: 'CANCELLED', conflict: 'CONFLICT',
};

const fail = (reason: SpeechHostReason, message: string): SpeechHostError => Object.assign(coded(message, CODES[reason]), { reason }) as SpeechHostError;

/** One process the voice keeps a record of, so the next run can end exactly it (data/voice/processes.json). */
export interface VoiceProcessEntry extends OwnedProcessIdentity {
  /** What it is; the host reads and ends only its own kind and keeps every other entry as it found it. */
  kind: 'speech-server';
  /** The address it was started to listen on. */
  url: string;
  startedAt: string;
  /** The service process that started it. */
  service: number;
}

export interface VoiceProcessesFile { version: 1; processes: VoiceProcessEntry[] }

/** The job broker calls the host uses (runtime-job.ts); tests pass a stand-in. */
export type SpeechHostJobs = Pick<RuntimeJobs, 'own' | 'members' | 'end' | 'detach'> & Partial<Pick<RuntimeJobs, 'endJob' | 'force'>>;
export type SpeechHostSpawn = (command: string, args: string[], options: { env: NodeJS.ProcessEnv; cwd: string; windowsHide: boolean; stdio: ['ignore', 'pipe', 'pipe'] }) => ChildProcess;
/** An exact-identity look at a process, ending it when `end` is true and it still matches (windows-process.ts). */
export type SpeechHostInspect = (pid: number, expected: OwnedProcessIdentity, end: boolean) => Promise<ProcessObservation>;

export type SpeechHostState = 'idle' | 'starting' | 'loading' | 'ready' | 'warm' | 'stopping' | 'failed';

export interface SpeechHostEvent {
  state: SpeechHostState | 'exited';
  /** Plain words for the owner: what is loading, why it failed, why it stopped. */
  detail?: string;
  identity?: OwnedProcessIdentity;
}

export interface SpeechHostStatus {
  state: SpeechHostState;
  /** True while a server the app started is running (loading, ready or warm). */
  owned: boolean;
  url?: string;
  identity?: OwnedProcessIdentity;
  /** The device it was started on, as speech.cpp names it. */
  device?: string;
  /** Human-readable card name when resolved from speech.exe devices --json or the chosen card. */
  deviceLabel?: string;
  detail?: string;
  /** While warm: when it will be stopped (ms since the epoch). */
  warmUntil?: number;
  /** Leases held now. */
  users: number;
}

export interface SpeechHostOptions {
  /** The app's data folder; the record of processes is <dataDir>/voice/processes.json. */
  dataDir: string;
  /** True when the server at `url` answers its health check ({"status":"ok"}); passed in, so this file reaches nothing. */
  health(url: string, signal: AbortSignal): Promise<boolean>;
  /** Who owns the server: the service's runtime jobs when left out. */
  jobs?: SpeechHostJobs;
  /** The exact-identity look recovery uses: windows-process.ts when left out. */
  inspect?: SpeechHostInspect;
  spawn?: SpeechHostSpawn;
  /** The base environment the child's allow-list is taken from; this process's when left out. */
  env?: NodeJS.ProcessEnv;
  /** Tests only: arguments put before speech.exe's own (a stand-in script run by `program`). */
  prefixArgs?: string[];
  /** How long the server may take to answer after it starts (default three minutes: a 20 GB model, cold, from disk). */
  readyMs?: number;
  /** Between health checks while it loads (default 500 ms). */
  pollMs?: number;
  /** How long `speech.exe devices --json` may take (default 15 s). */
  devicesMs?: number;
  /** How long `speech.exe voice` may take to compile a .wav reference on CPU (default 180 s; duration untried on Drama 3). */
  voiceCompileMs?: number;
  /** How long a stop waits for the exit at each step (default 5 s). */
  stopMs?: number;
  /** The warm timer (tests: a fake clock). Default: setTimeout, unref'd. */
  timer?: (fn: () => void, ms: number) => { cancel(): void };
  /** Each change of state, in plain words (the call's status line). */
  onEvent?: (e: SpeechHostEvent) => void;
  /** Fallback card name from detected hardware when Settings leave device empty (2026-11-27, F2: async so a cold start can read hardware). */
  defaultDevice?: () => string | undefined | Promise<string | undefined>;
}

/** What one call holds while it speaks: where the server is and which voice to ask for. */
export interface SpeechLease {
  /** http://127.0.0.1:<port> (or the owner's own loopback address). */
  url: string;
  /** The voice to ask for: the voice file's name, or 'none' to let the model pick. */
  voice: string;
  /** True when the app started this server. */
  owned: boolean;
  identity?: OwnedProcessIdentity;
  /** The call is done with it: the last release starts the warm time. Safe to call twice. */
  release(): void;
}

export interface SpeechHostRequest {
  speechcpp: SpeechCppSettings;
  keepWarmMinutes: number;
}

export interface SpeechDevice { name: string; description: string; kind?: string }

const KIND = 'speech-server';
/** B3: maximum voice reference recording size read for hashing/compiling (matches voiceSample's 10 MB cap). */
export const MAX_VOICE_REF_BYTES = 10 * 1024 * 1024;
const DEVICE_NAME = /^[A-Za-z0-9._:-]{1,64}$/;
const SPEECH_LINE = /^speech:\s+([a-z_]+)(?:\s+\(([^)]*)\))?:\s*(.*)$/;
const LOADED_LINE = /^(?:\S\s+)?(\S.*?)\s{2,}(synthesis|recognition|detection|diarization|enhancement|dialogue)\s+(\S+)\s+([\d.]+)\s*s$/;
const OOM = /out_of_memory|out of (device )?memory|ERROR_OUT_OF_(DEVICE|HOST)_MEMORY|failed to allocate/i;
const TAIL = 30;

const sleep = (ms: number) => new Promise<void>((r) => setTimeout(r, ms).unref?.());
const clampMinutes = (m: number) => (Number.isFinite(m) ? Math.min(120, Math.max(0, m)) : 15);

/**
 * A speech server's address, checked: http, a loopback host, an explicit port, nothing else. A server the app starts
 * listens on 127.0.0.1 (localhost is taken as 127.0.0.1); one the owner runs may be on any loopback address.
 */
export function speechServerUrl(raw: string, owned: boolean): { url: string; host: string; port: number } {
  const shape = 'http://127.0.0.1:<port>';
  let u: URL;
  try { u = new URL(String(raw ?? '').trim()); } catch { throw fail('not_loopback', `The speech server's address is not a valid address; it should look like ${shape}.`); }
  if (u.protocol !== 'http:' || u.username || u.password || u.search || u.hash || (u.pathname && u.pathname !== '/')) throw fail('not_loopback', `The speech server's address should be just ${shape}, with no path or anything else.`);
  const host = u.hostname.toLowerCase();
  const loopback = host === 'localhost' || host === '[::1]' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(host);
  if (!loopback) throw fail('not_loopback', `The speech server must be on this PC, at a loopback address such as ${shape}; ${host.slice(0, 80)} is not one, so nothing was started or reached.`);
  if (owned && host !== '127.0.0.1' && host !== 'localhost') throw fail('not_loopback', `The app starts its speech server on 127.0.0.1 only; use ${shape}.`);
  const port = Number(u.port);
  if (!u.port || !Number.isInteger(port) || port < 1 || port > 65535) throw fail('not_loopback', `The speech server's address needs its port: ${shape}.`);
  const at = owned || host === 'localhost' ? '127.0.0.1' : host;
  return { url: `http://${at}:${port}`, host: at, port };
}

/** The name a voice file is registered and asked for under (--add-voice NAME=FILE): one function, the engine's
 * (speech/speechcpp.ts), so the host registers the voice under the name the engine asks for (package G2). */
export { speechCppVoiceName };

/** The child's environment: the platform allow-list and speech.cpp's own two switches, nothing else (no key, no proxy). */
export function speechServerEnv(base: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const env = runtimeEnvironment(base);
  env.SPEECH_NO_UPDATE_CHECK = '1';
  env.NO_COLOR = '1';
  return env;
}

/** speech.exe serve's arguments, in the proof's order. */
export function speechServerArgs(o: { model: string; port: number; device?: string; voice?: { name: string; file: string } }): string[] {
  return ['serve', o.model, '--host', '127.0.0.1', '--port', String(o.port),
    ...(o.device ? ['--device', o.device] : []),
    ...(o.voice ? ['--add-voice', `${o.voice.name}=${o.voice.file}`] : [])];
}

const normDevice = (s: string) => s.toLowerCase().replace(/\((?:tm|r)\)|[™®]/g, '').replace(/\b(?:nvidia|geforce|amd|radeon|intel|graphics)\b/g, '').replace(/[^a-z0-9]+/g, ' ').trim();

/** The device to pass for what the owner wrote or the app picked: speech.cpp's own name, or a detected card's name; undefined for its own choice. */
export function chooseDevice(want: string, devices: SpeechDevice[]): string | undefined {
  const w = want.trim().toLowerCase();
  if (!w || w === 'auto') return undefined;
  if (w === 'gpu' || w === 'cpu') return w;
  const exact = devices.find((d) => d.name.toLowerCase() === w);
  if (exact) return exact.name;
  const described = devices.filter((d) => {
    const desc = d.description.toLowerCase();
    return desc.includes(w) || (desc.length >= 4 && w.includes(desc));
  });
  if (described.length) return (described.find((d) => d.kind === 'gpu') ?? described[0])?.name;
  const nw = normDevice(want);
  if (nw.length >= 3) {
    const fuzzy = devices.filter((d) => {
      const nd = normDevice(d.description);
      return nd.length >= 3 && (nd.includes(nw) || nw.includes(nd));
    });
    if (fuzzy.length) return (fuzzy.find((d) => d.kind === 'gpu') ?? fuzzy[0])?.name;
  }
  return undefined;
}

interface Plan {
  owned: boolean;
  url: string;
  port: number;
  voice: string;
  program: string;
  model: string;
  voiceFile: string;
  device: string;
  fingerprint: string;
}

interface Running {
  child: ChildProcess;
  key: string;
  url: string;
  voice: string;
  fingerprint: string;
  device?: string;
  deviceLabel?: string;
  /** Set when automatic card selection was not matched in speech.exe's device list (V2). */
  unmatchedWant?: string;
  /** Devices listed by speech.exe devices --json (used to label the device speech.exe reports when unmatched). */
  knownDevices?: SpeechDevice[];
  identity?: OwnedProcessIdentity;
  ready: boolean;
  exited: Promise<void>;
  exit?: { code: number | null; signal: NodeJS.Signals | null };
  spawnError?: string;
  failure?: { code: string; option?: string; message: string };
  oom: boolean;
  tail: string[];
  ending?: Promise<boolean>;
}

let seq = 0;

export class SpeechServerHost {
  private server?: Running;
  private starting?: { fingerprint: string; promise: Promise<Running> };
  /** A3: active voice compile abort controller so cancelling a call stops `speech.exe voice` immediately. */
  private compiling?: AbortController;
  private warm?: { cancel(): void };
  private warmUntil?: number;
  private users = 0;
  private closed = false;
  private epoch = 0;
  private recovered?: Promise<{ ended: number; dropped: number; kept: number }>;
  private state: SpeechHostState = 'idle';
  private detail?: string;
  private readonly file: string;

  constructor(private readonly opts: SpeechHostOptions) {
    this.file = path.join(opts.dataDir, 'voice', 'processes.json');
  }

  status(): SpeechHostStatus {
    const s = this.server;
    return {
      state: this.state, owned: !!s, users: this.users,
      ...(s ? { url: s.url } : {}), ...(s?.identity ? { identity: s.identity } : {}), ...(s?.device ? { device: s.device } : {}), ...(s?.deviceLabel ? { deviceLabel: s.deviceLabel } : {}),
      ...(this.detail ? { detail: this.detail } : {}), ...(this.warm && this.warmUntil ? { warmUntil: this.warmUntil } : {}),
    };
  }

  /**
   * A call wants to speak. With a program named, the app's own server is started (or the warm one reused) and the lease
   * resolves once it answers its health check; otherwise nothing is started and the owner's address is handed back. An
   * aborted signal stops the wait (a server already loading goes on and becomes warm). Errors are SpeechHostErrors.
   */
  async acquire(req: SpeechHostRequest, signal?: AbortSignal): Promise<SpeechLease> {
    if (this.closed) throw fail('stopped', 'The voice is switched off or the app is closing, so the speech server was not started.');
    let plan: Plan;
    try { plan = this.plan(req.speechcpp); } catch (error) { this.emit('failed', (error as Error).message); throw error; }
    if (!plan.owned) {
      // The owner runs his own: one of ours on the way would hold the port or confuse which answers
      if (this.server || this.starting) { if (this.users > 0) throw fail('conflict', 'A call is still using the speech server the app started.'); await this.stop(); }
      return { url: plan.url, voice: plan.voice, owned: false, release: () => undefined };
    }
    const pendingPrint = this.starting?.fingerprint ?? this.server?.fingerprint;
    if (pendingPrint && pendingPrint !== plan.fingerprint) {
      if (this.users > 0) throw fail('conflict', 'A call is still using the speech server with other settings; the new settings apply to the next call.');
      await this.stopServer('The speech settings changed, so the server was started again with them.');
    }
    this.cancelWarm();
    this.users += 1;
    let released = false;
    const release = () => {
      if (released) return;
      released = true;
      this.users = Math.max(0, this.users - 1);
      if (this.users === 0) {
        if (this.compiling) this.compiling.abort();
        else this.scheduleWarm(req.keepWarmMinutes);
      }
    };
    try {
      if (signal?.aborted) throw fail('cancelled', 'The call ended before the speech server was ready.');
      const s = await this.withAbort(this.ensure(plan), signal);
      return { url: s.url, voice: s.voice, owned: true, ...(s.identity ? { identity: s.identity } : {}), release };
    } catch (error) {
      release();
      throw error;
    }
  }

  /** Why these settings cannot be started or reached, in plain words, or null (the same checks acquire makes first: the
   * address, and with a program named, the program, model and voice files). Starts and reaches nothing. */
  check(speechcpp: SpeechCppSettings): string | null {
    try { this.plan(speechcpp); return null; } catch (error) { return (error as Error).message; }
  }

  /** Stops the app's server now, warm or in use; never one the owner runs. Safe to call any number of times. */
  async stop(): Promise<void> {
    this.cancelWarm();
    await this.stopServer();
  }

  /** The app quits or the module is switched off: stopped now, and no new lease is taken. */
  async shutdown(): Promise<void> {
    this.closed = true;
    await this.stop();
  }

  /**
   * Ends a server a previous run of the service left behind, by its exact identity only, and drops entries that no
   * longer match anything (a pid now someone else's is left alone). Runs once, before the first start; callers may run it
   * at the service's start too.
   */
  recover(): Promise<{ ended: number; dropped: number; kept: number }> {
    this.recovered ??= this.recoverOnce().catch(() => ({ ended: 0, dropped: 0, kept: 0 }));
    return this.recovered;
  }

  // ------------------------------------------------------------------ the plan

  private plan(s: SpeechCppSettings): Plan {
    const program = String(s?.program ?? '').trim();
    const owned = !!program;
    const { url, port } = speechServerUrl(s?.url ?? '', owned);
    const voiceFile = String(s?.voiceFile ?? '').trim();
    const voice = speechCppVoiceName(voiceFile);
    const model = String(s?.model ?? '').trim(), device = String(s?.device ?? '').trim();
    if (owned) {
      if (!path.isAbsolute(program) || !isFile(program) || (process.platform === 'win32' && !/\.exe$/i.test(program))) throw fail('program_missing', `speech.exe was not found at ${program.slice(0, 260)}. Name the speech.cpp program (speech.exe) in Settings.`);
      if (!model) throw fail('model_missing', 'No speech model file is named in Settings.');
      if (!path.isAbsolute(model) || !/\.gguf$/i.test(model)) throw fail('model_missing', 'The speech model must be the full path of a .gguf file on this PC.');
      if (!isFile(model)) throw fail('model_missing', `The speech model file was not found at ${model.slice(0, 260)}.`);
      if (voiceFile && (!path.isAbsolute(voiceFile) || (!/\.gguf$/i.test(voiceFile) && !/\.wav$/i.test(voiceFile)))) throw fail('voice_missing', 'The voice must be the full path of a voice file (.voice.gguf) or a reference recording (.wav with a .txt transcript beside it).');
      if (voiceFile && /\.wav$/i.test(voiceFile)) {
        try { readAudioCppVoice(voiceFile); } catch (error) { throw fail('voice_missing', (error as Error).message); }
        let wavSize = 0;
        try { wavSize = fs.statSync(voiceFile).size; } catch { /* handled above */ }
        if (wavSize > MAX_VOICE_REF_BYTES) throw fail('voice_missing', `The voice reference ${path.win32.basename(voiceFile)} is larger than 10 MB (${Math.ceil(wavSize / (1024 * 1024))} MB); use a short reference clip under 10 MB.`);
      } else if (voiceFile && !isFile(voiceFile)) throw fail('voice_missing', `The voice file was not found at ${voiceFile.slice(0, 260)}.`);
    }
    const fingerprint = JSON.stringify([program.toLowerCase(), model.toLowerCase(), voiceFile.toLowerCase(), device.toLowerCase(), port]);
    return { owned, url, port, voice, program, model, voiceFile, device, fingerprint };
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

  private async start(plan: Plan): Promise<Running> {
    const epoch = this.epoch;
    const check = () => { if (this.closed || this.epoch !== epoch) throw fail('stopped', 'The speech server was stopped while it was starting.'); };
    this.emit('starting', 'Starting the speech server.');
    try {
      await this.recover();
      check();
      if (await this.healthy(plan.url, 2000)) throw fail('port_busy', `Something already answers at ${plan.url}, so the app did not start its own speech server there. Stop it, choose another port, or clear the program in Settings to use that one.`);
      check();
      const resolved = await this.resolveDevice(plan);
      check();
      if (resolved?.unmatched) {
        this.emit('loading', `The automatic graphics card "${resolved.unmatched.want}" could not be matched in speech.exe’s device list (${resolved.unmatched.listed || 'none'}); letting speech.exe use its own default device.`);
      }
      let voiceFile = plan.voiceFile;
      if (plan.voiceFile && /\.wav$/i.test(plan.voiceFile)) {
        const compileAc = new AbortController();
        this.compiling = compileAc;
        try { voiceFile = await this.ensureVoiceGguf(plan, compileAc.signal); }
        finally { if (this.compiling === compileAc) this.compiling = undefined; }
      }
      check();
      const effectivePlan = voiceFile === plan.voiceFile ? plan : { ...plan, voiceFile };
      const run = this.spawnServer(effectivePlan, resolved?.name, resolved?.label, resolved?.unmatched?.want, resolved?.devices);
      try {
        // ownership first: nothing else is done with the process until its job holds it
        const jobs = this.opts.jobs ?? runtimeJobs;
        // no pid: it never started, and its error says why on the next turn
        if (!run.child.pid) await Promise.race([run.exited, sleep(1000)]);
        const id = run.child.pid ? await jobs.own(run.key, run.child.pid, plan.program).catch(() => undefined) : undefined;
        if (!id) {
          if (run.spawnError || run.exit) throw this.failureOf(run, plan);
          throw fail('not_owned', 'The speech server could not be placed in a Windows job the app owns, so it was stopped and nothing else was started.');
        }
        run.identity = id;
        this.record(run);
        check();
        const where = resolved?.label ? `${resolved.label} (${resolved.name})` : resolved?.name;
        this.emit('loading', `Loading the speech model (${path.win32.basename(plan.model)})${where ? ` on ${where}` : ''}.`, id);
        await this.waitReady(run, plan, check);
        run.ready = true;
        this.emit('ready', `The speech server is ready at ${run.url}.`, id);
        // every call that waited for it already left: its warm time is running
        if (this.users === 0 && this.warm) this.emit('warm', 'Kept warm so the next call starts at once.', id);
        return run;
      } catch (error) {
        await this.endRun(run);
        throw error;
      }
    } catch (error) {
      const e = error as SpeechHostError;
      if (e.reason === 'cancelled') this.emit('idle', e.message);
      else if (e.reason !== 'stopped') this.emit('failed', e.message);
      throw error;
    }
  }

  private spawnServer(plan: Plan, device: string | undefined, deviceLabel?: string, unmatchedWant?: string, knownDevices?: SpeechDevice[]): Running {
    assertProcessScopeOpen();
    const args = speechServerArgs({ model: plan.model, port: plan.port, device, ...(plan.voiceFile ? { voice: { name: plan.voice, file: plan.voiceFile } } : {}) });
    const run$ = this.opts.spawn ?? (spawn as unknown as SpeechHostSpawn);
    const child = run$(plan.program, [...(this.opts.prefixArgs ?? []), ...args], { env: speechServerEnv(this.opts.env ?? process.env), cwd: path.dirname(plan.program), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    const run: Running = { child, key: `voice-speech-${process.pid}-${(seq += 1)}`, url: plan.url, voice: plan.voice, fingerprint: plan.fingerprint, ...(device ? { device } : {}), ...(deviceLabel ? { deviceLabel } : {}), ...(unmatchedWant ? { unmatchedWant } : {}), ...(knownDevices ? { knownDevices } : {}), ready: false, oom: false, tail: [], exited: Promise.resolve() };
    run.exited = new Promise<void>((resolve) => {
      child.once('exit', (code, signal) => { run.exit = { code, signal }; resolve(); });
      // a process that never started emits no exit: its error settles it
      child.on('error', (e: NodeJS.ErrnoException) => { if (child.pid || run.spawnError) return; run.spawnError = String(e?.code ?? 'error'); run.exit ??= { code: null, signal: null }; resolve(); });
    });
    let buf = '';
    child.stderr?.setEncoding('utf8');
    child.stderr?.on('data', (chunk: string) => {
      buf += chunk;
      if (buf.length > 64 * 1024) buf = buf.slice(-16 * 1024);
      for (let end; (end = buf.search(/\r?\n/)) >= 0;) { const line = buf.slice(0, end); buf = buf.slice(buf[end] === '\r' ? end + 2 : end + 1); this.onLine(run, line); }
    });
    child.stdout?.resume();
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
    const err = SPEECH_LINE.exec(line);
    if (err) run.failure = { code: err[1]!, ...(err[2] ? { option: err[2].slice(0, 40) } : {}), message: refusalExcerpt(err[3]) };
    run.tail.push(refusalExcerpt(line));
    if (run.tail.length > TAIL) run.tail.shift();
    if (run.ready) return;
    const loaded = LOADED_LINE.exec(line);
    if (loaded) {
      const reported = loaded[3]!.slice(0, 40);
      if (!run.device && reported) {
        run.device = reported;
        const matched = run.knownDevices?.find((d) => d.name.toLowerCase() === reported.toLowerCase());
        if (matched?.description) run.deviceLabel = matched.description;
      }
      const where = run.unmatchedWant && run.deviceLabel ? `${run.deviceLabel} (${reported})` : reported;
      const suffix = run.unmatchedWant ? ` (speech.exe’s default, because "${run.unmatchedWant}" was not matched)` : '';
      this.emit('loading', `Loaded ${loaded[1]!.slice(0, 60)} on ${where}${suffix} in ${loaded[4]} s; waiting for it to answer.`, run.identity);
    }
  }

  private async waitReady(run: Running, plan: Plan, check: () => void): Promise<void> {
    const limit = this.opts.readyMs ?? 180_000, poll = this.opts.pollMs ?? 500;
    const deadline = Date.now() + limit;
    for (;;) {
      check();
      if (run.exit || run.spawnError) throw this.failureOf(run, plan);
      if (run.oom) throw this.failureOf(run, plan);
      const left = deadline - Date.now();
      if (left <= 0) throw fail('timeout', `The speech server did not answer within ${Math.round(limit / 1000)} seconds, so it was stopped.${run.tail.length ? ` Its last words: ${run.tail[run.tail.length - 1]}` : ''}`);
      if (await this.healthy(plan.url, Math.min(2000, left))) {
        if (run.exit) throw this.failureOf(run, plan);
        return;
      }
      await Promise.race([sleep(Math.min(poll, Math.max(1, deadline - Date.now()))), run.exited]);
    }
  }

  private async healthy(url: string, ms: number): Promise<boolean> {
    const ac = new AbortController();
    const t = setTimeout(() => ac.abort(), ms);
    try { return (await this.opts.health(url, ac.signal)) === true; } catch { return false; } finally { clearTimeout(t); }
  }

  /** Why the server did not come up, in plain words, from what it said and how it ended. */
  private failureOf(run: Running, plan: Plan): SpeechHostError {
    const f = run.failure;
    const why = f ? `${f.code}${f.option ? ` (${f.option})` : ''}: ${f.message}` : '';
    if (run.spawnError) return fail('program_missing', `speech.exe could not be started (${run.spawnError.slice(0, 40)}). Check the program named in Settings.`);
    if (run.oom || f?.code === 'out_of_memory') return fail('out_of_memory', `The speech model did not fit in the memory of ${run.deviceLabel ?? run.device ?? 'the chosen graphics card'}. Close what else is using that card, or choose another graphics card.`);
    if (f?.code === 'device') return fail('device_not_found', `speech.exe could not use the device ${run.device ?? (plan.device || 'it chose')} (${why}).`);
    if (f?.code === 'model_file') return fail('model_missing', `speech.exe could not load the model file; it may not be a speech.cpp model, or it may be damaged (${why}).`);
    if (f && /address|in use|bind|listen/i.test(f.message)) return fail('port_busy', `Port ${plan.port} on 127.0.0.1 is already in use, so the speech server could not listen there (${why}).`);
    if (f?.code === 'io') return fail('refused', `speech.exe could not read a file it needs, the model or the voice file (${why}).`);
    if (f) return fail('refused', `speech.exe refused to start (${why}).`);
    const code = run.exit?.code;
    if (code === 2) return fail('refused', `speech.exe did not accept its start-up options; it may be older than speech.cpp 0.11.${run.tail.length ? ` It said: ${run.tail[run.tail.length - 1]}` : ''}`);
    return fail('exited', `The speech server stopped while loading (${code !== null && code !== undefined ? `exit code ${code}` : run.exit?.signal ? `signal ${run.exit.signal}` : 'no exit code'}).${run.tail.length ? ` Its last words: ${run.tail[run.tail.length - 1]}` : ''}`);
  }

  // ------------------------------------------------------------------ the device

  /** Compiles a reference .wav + .txt into an atomically cached .voice.gguf inside `<dataDir>/voice/compiled-voices/`
   * on CPU via `speech.exe voice` (V7 / A2 / A3 / A5 / B3-B6). Keyed on recording bytes, transcript text, model identity,
   * and speech.exe identity; writes to a temp file, renames on success, deletes temp on any failure/timeout/abort, and stops immediately when the call cancels. */
  private ensureVoiceGguf(plan: Plan, signal?: AbortSignal): Promise<string> {
    if (signal?.aborted) return Promise.reject(fail('cancelled', 'The call ended while preparing the voice file.'));
    const ref = readAudioCppVoice(plan.voiceFile);
    let wavBytes: Buffer;
    let modelStat: fs.Stats;
    let progStat: fs.Stats;
    try {
      const wavStat = fs.statSync(ref.path);
      if (wavStat.size > MAX_VOICE_REF_BYTES) {
        return Promise.reject(fail('voice_missing', `The voice reference ${path.win32.basename(ref.path)} is larger than 10 MB (${Math.ceil(wavStat.size / (1024 * 1024))} MB); use a short reference clip under 10 MB.`));
      }
      wavBytes = fs.readFileSync(ref.path);
      modelStat = fs.statSync(plan.model);
      progStat = fs.statSync(plan.program);
    } catch (e) {
      return Promise.reject(fail('voice_missing', `Could not read the reference recording, model, or speech.exe to prepare voice “${plan.voice}” (${(e as Error).message.slice(0, 80)}).`));
    }
    // B4: include speech.exe identity (path, size, mtime) so updating speech.exe recompiles voices cleanly
    const cacheKey = createHash('sha256')
      .update(wavBytes).update('\0')
      .update(ref.text, 'utf8').update('\0')
      .update(plan.model.toLowerCase(), 'utf8').update('\0')
      .update(String(modelStat.size)).update('\0')
      .update(String(modelStat.mtimeMs)).update('\0')
      .update(plan.program.toLowerCase(), 'utf8').update('\0')
      .update(String(progStat.size)).update('\0')
      .update(String(progStat.mtimeMs))
      .digest('hex')
      .slice(0, 16);
    const compiledDir = path.join(this.opts.dataDir, 'voice', 'compiled-voices');
    const out = path.join(compiledDir, `${plan.voice}-${cacheKey}.voice.gguf`);
    try { if (isFile(out) && fs.statSync(out).size > 0) return Promise.resolve(out); } catch { /* recompile */ }
    fs.mkdirSync(compiledDir, { recursive: true });
    const tmpOut = path.join(compiledDir, `.${plan.voice}-${cacheKey}-${process.pid}-${randomBytes(4).toString('hex')}.tmp.voice.gguf`);
    const dropTmp = () => { try { fs.unlinkSync(tmpOut); } catch { /* not created or already gone */ } };
    const limit = this.opts.voiceCompileMs ?? 180_000;
    // B6: if an earlier build left a legacy <name>.voice.gguf beside the recording, tell the person this update compiles once into Lattice Aspect's voice folder
    const legacyBeside = plan.voiceFile.replace(/(?:[-_ ]ref)?\.wav$/i, '.voice.gguf');
    const hasLegacyBeside = legacyBeside.toLowerCase() !== plan.voiceFile.toLowerCase() && isFile(legacyBeside);
    const limitSec = Math.max(1, Math.round(limit / 1000));
    this.emit('loading', hasLegacyBeside
      ? `Preparing voice “${plan.voice}” on the processor (an earlier compiled file beside the recording is not reused after this update; this first compile is cached inside Lattice Aspect’s voice folder and can take up to ${limitSec} seconds — duration untried, ending the call cancels it)…`
      : `Preparing voice “${plan.voice}” on the processor (first time for this voice; can take up to ${limitSec} seconds, duration untried — ending the call cancels it)…`);
    assertProcessScopeOpen();
    const run$ = this.opts.spawn ?? (spawn as unknown as SpeechHostSpawn);
    // Verified against nyosegawa/speech.cpp@v0.11.0 (tools/cli/model.cpp & tools/common/command-line.cpp):
    // positional args MODEL REF OUT.gguf come first, and `--transcript=<text>` attaches the value with `=` so a
    // transcript starting with `-` (or `--help` / `-h`) can never be read as an option or help flag.
    const args = ['voice', plan.model, ref.path, tmpOut, `--transcript=${ref.text}`, '--device', 'cpu'];
    return new Promise<string>((resolve, reject) => {
      let child: ChildProcess;
      try { child = run$(plan.program, [...(this.opts.prefixArgs ?? []), ...args], { env: speechServerEnv(this.opts.env ?? process.env), cwd: path.dirname(plan.program), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { dropTmp(); reject(fail('voice_missing', `speech.exe could not prepare the voice file (${(e as Error).message.slice(0, 80)}).`)); return; }
      let err = '', done = false, committed = false;
      const finish = (f: () => void) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
        f();
      };
      const onAbort = () => finish(() => {
        try { child.kill(); } catch { /* gone */ }
        dropTmp();
        reject(fail('cancelled', `Cancelled preparing voice “${plan.voice}” because the call ended.`));
      });
      signal?.addEventListener('abort', onAbort, { once: true });
      const timer = setTimeout(() => finish(() => {
        try { child.kill(); } catch { /* gone */ }
        dropTmp();
        reject(fail('timeout', `Preparing voice “${plan.voice}” timed out after ${Math.max(1, Math.round(limit / 1000))} seconds.`));
      }), limit);
      child.stdout?.resume();
      child.stderr?.setEncoding('utf8');
      child.stderr?.on('data', (c: string) => { if (err.length < 16 * 1024) err += c; });
      child.once('error', (e: NodeJS.ErrnoException) => finish(() => {
        dropTmp();
        reject(fail('voice_missing', `speech.exe could not prepare the voice file (${e?.code ?? 'error'}).`));
      }));
      child.once('close', (code) => {
        if (done) {
          if (!committed) dropTmp();
          return;
        }
        finish(() => {
          const okSize = (() => { try { return isFile(tmpOut) ? fs.statSync(tmpOut).size : 0; } catch { return 0; } })();
          if (code !== 0 || okSize <= 0) {
            dropTmp();
            const line = err.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop();
            reject(fail('voice_missing', `speech.exe could not prepare voice “${plan.voice}” (exit code ${code ?? 'none'}${line ? `: ${refusalExcerpt(line)}` : ''}).`));
            return;
          }
          try {
            fs.renameSync(tmpOut, out);
            committed = true;
            resolve(out);
          } catch (renameErr) {
            dropTmp();
            reject(fail('voice_missing', `Could not save the prepared voice file (${(renameErr as Error).message.slice(0, 80)}).`));
          }
        });
      });
      trackProcess(child, () => { try { child.kill(); } catch { /* gone */ } });
    });
  }

  private async resolveDevice(plan: Plan): Promise<{ name?: string; label?: string; unmatched?: { want: string; listed: string }; devices?: SpeechDevice[] } | undefined> {
    const explicit = plan.device;
    const fallback = !explicit && this.opts.defaultDevice ? (await Promise.resolve(this.opts.defaultDevice()).catch(() => undefined))?.trim() ?? '' : '';
    const want = explicit || fallback;
    if (!want || ['auto', 'gpu', 'cpu'].includes(want.toLowerCase())) {
      const name = chooseDevice(want, []);
      return name ? { name } : undefined;
    }
    const devices = await this.devices(plan);
    const chosen = chooseDevice(want, devices);
    if (!chosen) {
      const listed = devices.map((d) => `${d.name} (${d.description})`).join(', ').slice(0, 400);
      // Explicit saved device missing: fail plainly. Automatic fallback not matched: disclose on the call and report what speech.exe loads (V2).
      if (explicit) throw fail('device_not_found', `The graphics card "${want.slice(0, 64)}" was not found. speech.exe lists: ${listed || 'no devices'}.`);
      return { unmatched: { want: want.slice(0, 64), listed }, devices };
    }
    if (!DEVICE_NAME.test(chosen)) throw fail('device_not_found', 'speech.exe named the device in a way the app cannot pass on safely.');
    const found = devices.find((d) => d.name === chosen);
    return { name: chosen, ...(found?.description ? { label: found.description } : {}), devices };
  }

  /** `speech.exe devices --json`: one short process with a time limit, the same allow-listed environment, ended through its handle. */
  private devices(plan: Plan): Promise<SpeechDevice[]> {
    assertProcessScopeOpen();
    const unreadable = (why: string) => fail('devices_unreadable', `speech.exe could not list its devices (${why}), so the device "${plan.device.slice(0, 64)}" could not be checked and nothing was started.`);
    const run$ = this.opts.spawn ?? (spawn as unknown as SpeechHostSpawn);
    return new Promise<SpeechDevice[]>((resolve, reject) => {
      let child: ChildProcess;
      try { child = run$(plan.program, [...(this.opts.prefixArgs ?? []), 'devices', '--json'], { env: speechServerEnv(this.opts.env ?? process.env), cwd: path.dirname(plan.program), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] }); } catch (e) { reject(unreadable((e as Error).message.slice(0, 80))); return; }
      let out = '', err = '', done = false;
      const finish = (f: () => void) => { if (done) return; done = true; clearTimeout(timer); f(); };
      const timer = setTimeout(() => finish(() => { try { child.kill(); } catch { /* gone */ } reject(unreadable('it did not answer in time')); }), this.opts.devicesMs ?? 15_000);
      child.stdout?.setEncoding('utf8'); child.stderr?.setEncoding('utf8');
      child.stdout?.on('data', (c: string) => { if (out.length < 256 * 1024) out += c; });
      child.stderr?.on('data', (c: string) => { if (err.length < 16 * 1024) err += c; });
      child.once('error', (e: NodeJS.ErrnoException) => finish(() => reject(unreadable(e?.code ?? 'it could not start'))));
      child.once('close', (code) => finish(() => {
        if (code !== 0) { const line = err.split(/\r?\n/).map((l) => l.trim()).filter(Boolean).pop(); reject(unreadable(`exit code ${code}${line ? `: ${refusalExcerpt(line)}` : ''}`)); return; }
        try {
          const list = (JSON.parse(out) as { devices?: unknown }).devices;
          if (!Array.isArray(list)) throw new Error('no list');
          resolve(list.filter((d): d is SpeechDevice => !!d && typeof (d as SpeechDevice).name === 'string' && typeof (d as SpeechDevice).description === 'string')
            .slice(0, 32).map((d) => ({ name: d.name.slice(0, 64), description: d.description.slice(0, 120), ...(typeof d.kind === 'string' ? { kind: d.kind } : {}) })));
        } catch { reject(unreadable('its answer was not the list it should be')); }
      }));
      trackProcess(child, () => { try { child.kill(); } catch { /* gone */ } });
    });
  }

  // ------------------------------------------------------------------ stop

  private async stopServer(reason?: string): Promise<void> {
    this.epoch += 1;
    if (this.compiling) this.compiling.abort();
    const starting = this.starting?.promise;
    const run = this.server;
    if (run) {
      this.emit('stopping', reason ?? 'Stopping the speech server.', run.identity);
      await this.endRun(run);
    }
    if (starting) await starting.catch(() => undefined);
    // a start that spawned after the look above
    if (this.server && this.server !== run) await this.endRun(this.server);
    if (run || starting) this.emit('idle', reason ?? 'The speech server is stopped.');
  }

  /**
   * Ends one server the app started: its job's exact members (the whole job in one call when the broker can), then the
   * handle Node holds for it, then lets the job go. True when its exit was seen; its record is kept when it was not.
   */
  private endRun(run: Running): Promise<boolean> {
    run.ending ??= (async () => {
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
        // the handle Node holds for this child (libuv never reopens a numeric PID, so this cannot reach a reused one)
        if (!run.exit && run.child.pid) { try { run.child.kill(); } catch { /* gone */ } await wait(stopMs); }
      } finally {
        jobs.detach(run.key);
      }
      if (this.server === run) this.server = undefined;
      if (run.exit) this.unrecord(run);
      return !!run.exit;
    })();
    return run.ending;
  }

  private onExit(run: Running): void {
    if (run.ending) return;
    // ended by itself: what is left of its job is ended and let go, its record dropped, and the call is told
    const was = run.ready;
    void this.endRun(run).then(() => {
      if (!was) return;
      this.cancelWarm();
      const how = run.exit?.code !== null && run.exit?.code !== undefined ? `exit code ${run.exit.code}` : run.exit?.signal ? `signal ${run.exit.signal}` : 'no exit code';
      this.emit('exited', `The speech server stopped by itself (${how}).${run.oom ? ' It ran out of memory.' : ''}`, run.identity);
      this.state = 'idle';
    });
  }

  // ------------------------------------------------------------------ warm

  private scheduleWarm(minutes: number): void {
    this.cancelWarm();
    if (!this.server && !this.starting) return;
    const m = clampMinutes(minutes);
    if (m === 0) { void this.stopServer('The call ended; the speech server is not kept warm.'); return; }
    const ms = Math.round(m * 60_000);
    const timer = this.opts.timer ?? ((fn: () => void, t: number) => { const h = setTimeout(fn, t); h.unref?.(); return { cancel: () => clearTimeout(h) }; });
    const handle = timer(() => {
      if (this.warm !== handle) return;
      this.warm = undefined; this.warmUntil = undefined;
      if (this.users === 0) void this.stopServer(`The speech server was kept warm for ${m} minute${m === 1 ? '' : 's'} after the last call and is now stopped.`);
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
      const onAbort = () => reject(fail('cancelled', 'The call ended before the speech server was ready.'));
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

  // ------------------------------------------------------------------ the record (data/voice/processes.json)

  private read(): VoiceProcessEntry[] {
    try {
      if (!fs.existsSync(this.file)) return [];
      const r = JSON.parse(fs.readFileSync(this.file, 'utf8')) as { version?: unknown; processes?: unknown };
      if (r.version !== 1 || !Array.isArray(r.processes)) return [];
      return r.processes.filter((e): e is VoiceProcessEntry => validEntry(e));
    } catch {
      return [];
    }
  }

  private write(processes: VoiceProcessEntry[]): void {
    try { writeJsonAtomic(this.file, { version: 1, processes } satisfies VoiceProcessesFile); } catch { /* the next write tries again; recovery then has less to go on */ }
  }

  private record(run: Running): void {
    const id = run.identity!;
    const rest = this.read().filter((e) => !(e.pid === id.pid && e.createdAt === id.createdAt));
    this.write([...rest, { kind: KIND, pid: id.pid, createdAt: id.createdAt, executable: id.executable, url: run.url, startedAt: new Date().toISOString(), service: process.pid }]);
  }

  private unrecord(run: Running): void {
    const id = run.identity;
    if (!id) return;
    const all = this.read();
    const rest = all.filter((e) => !(e.kind === KIND && e.pid === id.pid && e.createdAt === id.createdAt));
    if (rest.length !== all.length) this.write(rest);
  }

  /** B5: sweep leftover `.tmp.voice.gguf` files left by a service killed mid-compile (never touches finished `.voice.gguf` files or symlinks). */
  private sweepStaleVoiceTemps(): void {
    const compiledDir = path.join(this.opts.dataDir, 'voice', 'compiled-voices');
    let names: string[];
    try { names = fs.readdirSync(compiledDir); } catch { return; }
    for (const n of names) {
      if (!/^\..*\.tmp\.voice\.gguf$/i.test(n)) continue;
      const full = path.join(compiledDir, n);
      try {
        const st = fs.lstatSync(full);
        if (st.isFile() && !st.isSymbolicLink()) fs.unlinkSync(full);
      } catch { /* ignore */ }
    }
  }

  private async recoverOnce(): Promise<{ ended: number; dropped: number; kept: number }> {
    this.sweepStaleVoiceTemps();
    const all = this.read();
    const ours = this.server?.identity;
    const inspect = this.opts.inspect ?? ((pid, expected, end) => inspectWindowsProcess(pid, expected, end));
    const keep: VoiceProcessEntry[] = [];
    let ended = 0, dropped = 0, kept = 0;
    for (const e of all) {
      if (e.kind !== KIND || (ours && ours.pid === e.pid && ours.createdAt === e.createdAt)) { keep.push(e); continue; }
      const seen = await inspect(e.pid, { pid: e.pid, createdAt: e.createdAt, executable: e.executable }, true).catch(() => ({ state: 'inaccessible' as const }));
      // gone: ended now (the identity matched) or already gone; reused: someone else's process, left alone
      if (seen.state === 'gone') { if (seen.identity) ended += 1; else dropped += 1; continue; }
      if (seen.state === 'reused') { dropped += 1; continue; }
      kept += 1; keep.push(e);
    }
    // entries written meanwhile (a start that raced this) are kept too
    const now = this.read().filter((e) => !all.some((a) => a.pid === e.pid && a.createdAt === e.createdAt));
    if (keep.length + now.length !== all.length || now.length) this.write([...keep, ...now]);
    if (ended) this.emit(this.state, `Ended a speech server the app left running before it last stopped.`);
    return { ended, dropped, kept };
  }
}

function isFile(p: string): boolean {
  try { return fs.statSync(p).isFile(); } catch { return false; }
}

function validEntry(e: unknown): e is VoiceProcessEntry {
  const x = e as Partial<VoiceProcessEntry> | null;
  return !!x && typeof x === 'object' && typeof x.kind === 'string' && Number.isSafeInteger(x.pid) && (x.pid as number) > 0
    && typeof x.createdAt === 'string' && /^\d{1,20}$/.test(x.createdAt) && typeof x.executable === 'string' && path.win32.isAbsolute(x.executable)
    && x.executable.length <= 32768 && (x.kind !== KIND || typeof x.url === 'string') && typeof x.startedAt === 'string';
}
