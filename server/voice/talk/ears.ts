import fs from 'node:fs';
import { createRequire } from 'node:module';
import path from 'node:path';
import { Worker } from 'node:worker_threads';
import { TALK_END_SILENCE, type TalkEarsSettings } from '../../../shared/voice.js';
import { assertProcessScopeOpen, trackHolder } from '../../lib/process-scope.js';
import { createListener, EARS_RATE, firstLine, int16ToFloat, reason, now, VAD_WINDOW, type CreateEarsEngine, type EarsEngineOptions, type EarsNote, type Listener } from './ears-listener.js';
// names only: ears-sherpa.ts requires the addon inside createEarsEngine, never on import
import { SHERPA_PACKAGE, sherpaBinaryPackage } from './ears-sherpa.js';
import type { EarsCommand, EarsWorkerData } from './ears-worker.js';

export { EARS_RATE, VAD_WINDOW } from './ears-listener.js';

/**
 * The ears of a talk call (package D, 2026-11-17; qa/voice-proof/BUILD-PLAN.md): the owner's microphone as 16 kHz mono
 * 16-bit PCM in, as it arrives; out, when the owner starts speaking (so the voice can stop talking over him), each finished
 * stretch of speech with its transcript and timings, and errors in plain words. Silero VAD finds where speech starts and
 * ends, Parakeet transcribes it; both run in sherpa-onnx on the CPU, from model folders the owner names in Settings
 * (`VoiceSettings.talk.ears`). The models are never bundled.
 *
 * Nothing loads until a call starts: this file does not import the addon, and the ears' thread (ears-worker.ts) is made
 * by start(). The thread loads the addon and the models (about 1.2 s for Parakeet) and does every decode, so the service's
 * thread, which is the desktop app's main process, never waits on them. stop() seals the thread first, so no window is
 * fed and no stretch is decoded after it; a decode already running finishes on its thread and what it reports is dropped.
 *
 * The rules and their values are the proof's (C:\Temp\aos-voice-proof\bench\talk\talk-server.mjs), as named constants.
 */

/** Silence that ends the owner's speech, when Settings name none (Silero's minSilenceDuration): 800 ms since 2026-11-18
 * (the owner: "it needs to wait longer before deciding I'm done speaking"; the proof's 350 cut him off when he paused
 * mid-sentence). Settings' `talk.ears.endSilenceMs` sets it per call, read when the ears are made at the call's start.
 * It only decides when a stretch has ended: the start (and so barge-in) still comes MIN_SPEECH_MS into speech. */
export const END_SILENCE_MS = TALK_END_SILENCE.default;
/** Speech that counts as speech, for the start and for interrupting the voice: about 200 ms (Silero's minSpeechDuration). */
export const MIN_SPEECH_MS = 200;
/** Silero's speech probability threshold. */
export const VAD_THRESHOLD = 0.5;
/** A stretch longer than this is handed over in pieces (the proof's default). */
export const MAX_SPEECH_S = 20;
/** A transcript shorter than this many words is ignored, unless a confirmation is waiting ("yes" must get through then). */
export const MIN_WORDS = 2;
/** Parakeet's CPU threads: 3 s of speech took about 75 ms with 4 on the owner's PC. */
export const ASR_THREADS = 4;
/** How long a thread asked to stop has to leave before it is terminated: a decode of the longest stretch fits. */
export const STOP_GRACE_MS = 3000;

/** The files each folder must hold (Silero VAD; Parakeet TDT 0.6B v2 int8, both from the k2-fsa/sherpa-onnx releases). */
export const VAD_FILES = ['silero_vad.onnx'] as const;
export const ASR_FILES = ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt'] as const;

/** One stretch of the owner's speech, transcribed. Times are milliseconds since 1970 (fractional). */
export interface HeardSpeech {
  text: string;
  words: number;
  /** How long the stretch of speech lasted. */
  speechMs: number;
  /** When its end was found: the end-of-speech silence (END_SILENCE_MS, or Settings') after the last word. */
  endedAt: number;
  /** When the transcript reached the caller. */
  heardAt: number;
  /** endedAt to heardAt: the decode and the hop between threads. */
  transcriptMs: number;
  /** The recogniser's own time. */
  decodeMs: number;
  /** When this stretch was first counted as speech (MIN_SPEECH_MS after it began); null when no start was reported for it. */
  startedAt: number | null;
}

export interface EarsEvents {
  /** The owner has started speaking: interrupt the voice. */
  speechStart(at: number): void;
  /** A stretch of speech has ended and was heard, MIN_WORDS or more (or fewer while a confirmation waits). */
  speechEnd(heard: HeardSpeech): void;
  /** A stretch that was heard but is not passed on: nothing in it, or too short with no confirmation waiting. */
  ignored?(heard: HeardSpeech, why: 'empty' | 'short'): void;
  /** The owner stopped speaking without a stretch being handed over (the detector let it go): nothing was heard. */
  quiet?(): void;
  /** Something went wrong, in plain words. Fatal: the ears have stopped and the call cannot hear any more. */
  error(message: string, fatal: boolean): void;
}

/** The model folders and, optionally, the end-of-speech silence (Settings' `talk.ears`). */
export type EarsFolders = Pick<TalkEarsSettings, 'vadFolder' | 'asrFolder'> & { endSilenceMs?: number };

/** The end-of-speech silence for these settings: theirs when it is a whole number in TALK_END_SILENCE's range, else END_SILENCE_MS. */
export function endSilenceMs(folders: EarsFolders): number {
  const ms = folders.endSilenceMs;
  return Number.isInteger(ms) && (ms as number) >= TALK_END_SILENCE.min && (ms as number) <= TALK_END_SILENCE.max ? ms as number : END_SILENCE_MS;
}

export interface EarsOptions {
  folders: EarsFolders;
  events: EarsEvents;
  /** Asked when a short transcript arrives: is a confirmation waiting for the owner's yes or no? */
  confirmationWaiting?: () => boolean;
  /** Tests: the engine module the thread loads, by URL (default ears-sherpa). */
  engineModule?: string;
  /** Tests: run on the calling thread with this engine instead of a thread of its own. */
  inline?: CreateEarsEngine;
}

export type EarsState = 'idle' | 'loading' | 'listening' | 'stopped';

export interface Ears {
  readonly state: EarsState;
  /** The owner is speaking now (as last reported). */
  readonly speaking: boolean;
  /** Checks the model files, starts the ears' thread and resolves once the models are loaded; rejects in plain words. */
  start(): Promise<void>;
  /** One frame of the microphone: 16-bit little-endian mono PCM at EARS_RATE. Ignored before start() and after stop(). */
  accept(pcm: Uint8Array | Int16Array, rate?: number): void;
  /** Forgets speech in progress (muted, or the voice was cut). */
  reset(): void;
  /** Ends the ears: nothing is decoded or reported after this. Resolves once their thread has gone. Safe to call twice. */
  stop(): Promise<void>;
}

/** The detector's settings, from the constants above and the end-of-speech silence Settings name. */
export function earsEngineOptions(folders: EarsFolders): EarsEngineOptions {
  return {
    vadFolder: folders.vadFolder, asrFolder: folders.asrFolder, asrThreads: ASR_THREADS,
    vad: { threshold: VAD_THRESHOLD, minSpeechMs: MIN_SPEECH_MS, endSilenceMs: endSilenceMs(folders), maxSpeechS: MAX_SPEECH_S, windowSize: VAD_WINDOW, sampleRate: EARS_RATE },
  };
}

const words = (s: string) => s.trim().split(/\s+/).filter(Boolean).length;

/** What is missing for the ears' models, in plain words (empty when both folders hold what they should). */
export function checkEarsModels(folders: EarsFolders): { missing: string[] } {
  const missing: string[] = [];
  const check = (folder: string, label: string, files: readonly string[], what: string) => {
    if (!folder.trim()) { missing.push(`No ${label} folder is named in the Voice talk settings. It holds ${files.join(', ')} (${what}).`); return; }
    if (!path.isAbsolute(folder)) { missing.push(`The ${label} folder must be a full path on this PC, such as C:\\Models\\...: ${folder}`); return; }
    let isDir = false;
    try { isDir = fs.statSync(folder).isDirectory(); } catch {}
    if (!isDir) { missing.push(`The ${label} folder ${folder} is not there. It should hold ${files.join(', ')} (${what}).`); return; }
    const absent = files.filter((f) => { try { return !fs.statSync(path.join(folder, f)).isFile(); } catch { return true; } });
    if (absent.length) missing.push(`The ${label} folder ${folder} has no ${absent.join(', ')}. It should hold ${files.join(', ')} (${what}).`);
  };
  check(folders.vadFolder, 'voice-activity model', VAD_FILES, 'Silero VAD, from the k2-fsa/sherpa-onnx releases');
  check(folders.asrFolder, 'speech-recognition model', ASR_FILES, 'Parakeet TDT 0.6B v2 int8, from the k2-fsa/sherpa-onnx releases');
  return { missing };
}

/** Whether the speech-recognition library is installed, found without loading it. Null when it is; why not otherwise. */
export function checkEarsAddon(resolve: (id: string) => string = createRequire(import.meta.url).resolve): string | null {
  for (const id of [`${SHERPA_PACKAGE}/package.json`, `${sherpaBinaryPackage()}/package.json`]) {
    try { resolve(id); } catch {
      return `The speech-recognition library is not installed (${id.split('/')[0]} for ${process.platform} ${process.arch}). Install Lattice Aspect's dependencies again (npm ci).`;
    }
  }
  return null;
}

/** Everything the ears need on this PC, in plain words (empty when they can start). */
export function checkEars(folders: EarsFolders): { missing: string[] } {
  const addon = checkEarsAddon();
  return { missing: [...(addon ? [addon] : []), ...checkEarsModels(folders).missing] };
}

/** The same boot as providers/cli-thread.ts: from source (tests, npm run dev) Node strips the types itself, with .js
 * imports mapped to .ts; the built app loads the emitted .js beside this file. */
function bootWorker(data: EarsWorkerData): Worker {
  const source = import.meta.url.endsWith('.ts'), entry = new URL(source ? './ears-worker.ts' : './ears-worker.js', import.meta.url).href;
  const fromSource = "require('node:module').registerHooks({ resolve(s, c, next) { if (!/^\\.\\.?\\/.*\\.js$/.test(s)) return next(s, c); try { return next(s.slice(0, -3) + '.ts', c); } catch { return next(s, c); } } }); ";
  return new Worker(`${source ? fromSource : ''}import(require('node:worker_threads').workerData.entry)`, { eval: true, workerData: { ...data, entry }, execArgv: source ? ['--disable-warning=ExperimentalWarning'] : [] });
}

/** The engine module the thread loads by default. */
function sherpaModuleUrl(): string { return new URL(import.meta.url.endsWith('.ts') ? './ears-sherpa.ts' : './ears-sherpa.js', import.meta.url).href; }

export function createEars(o: EarsOptions): Ears {
  let state: EarsState = 'idle', speaking = false, rateWarned = false;
  let worker: Worker | undefined, gone: Promise<void> | undefined, listener: Listener | undefined, stopping: Promise<void> | undefined;
  const sealFlag = new Int32Array(new SharedArrayBuffer(4));
  const sealed = () => Atomics.load(sealFlag, 0) === 1;
  let ready: { resolve(): void; reject(e: Error): void } | undefined;

  const fail = (message: string) => {
    if (ready) { const r = ready; ready = undefined; r.reject(new Error(message)); return; }
    if (state !== 'stopped') o.events.error(message, true);
  };
  const onNote = (note: EarsNote) => {
    if (sealed() || state === 'stopped') return;
    switch (note.type) {
      case 'ready':
        state = 'listening';
        if (ready) { const r = ready; ready = undefined; r.resolve(); }
        return;
      case 'start':
        speaking = true;
        o.events.speechStart(note.at);
        return;
      case 'end':
        speaking = note.speaking;
        return;
      case 'quiet':
        speaking = false;
        o.events.quiet?.();
        return;
      case 'heard': {
        const heardAt = now(), n = words(note.text);
        const heard: HeardSpeech = { text: note.text, words: n, speechMs: note.speechMs, endedAt: note.endedAt, heardAt, transcriptMs: Math.round(heardAt - note.endedAt), decodeMs: note.decodeMs, startedAt: note.startedAt };
        if (!note.text) { o.events.ignored?.(heard, 'empty'); return; }
        if (n < MIN_WORDS && !o.confirmationWaiting?.()) { o.events.ignored?.(heard, 'short'); return; }
        o.events.speechEnd(heard);
        return;
      }
      case 'error':
        if (note.fatal) { fail(note.message); return; }
        o.events.error(note.message, false);
    }
  };

  const startWorker = () => new Promise<void>((resolve, reject) => {
    ready = { resolve, reject };
    let failure: Error | undefined;
    try { worker = bootWorker({ engine: o.engineModule ?? sherpaModuleUrl(), options: earsEngineOptions(o.folders), sealed: sealFlag }); } catch (error) {
      ready = undefined;
      reject(new Error(`The ears could not start their thread: ${reason(error)}`));
      return;
    }
    const w = worker;
    gone = new Promise<void>((left) => w.once('exit', () => left()));
    trackHolder(gone, () => { void api.stop(); });
    w.on('message', onNote);
    w.on('error', (error) => { failure = error; });
    w.once('exit', (code) => {
      if (stopping) return;
      Atomics.store(sealFlag, 0, 1);
      const why = failure ? reason(failure) : `its thread ended (code ${code})`;
      fail(`The ears stopped unexpectedly: ${why}.`);
      state = 'stopped'; speaking = false;
    });
  });

  const api: Ears = {
    get state() { return state; },
    get speaking() { return speaking; },
    async start() {
      if (state !== 'idle') throw new Error(state === 'stopped' ? 'These ears were stopped; a new call makes new ones.' : 'The ears are already started.');
      assertProcessScopeOpen();
      const { missing } = o.inline ? checkEarsModels(o.folders) : checkEars(o.folders);
      if (missing.length) { state = 'stopped'; throw new Error(missing.join(' ')); }
      state = 'loading';
      if (o.inline) {
        try { listener = createListener(o.inline(earsEngineOptions(o.folders)), onNote, sealed); } catch (error) {
          state = 'stopped';
          throw new Error(firstLine(error));
        }
        state = 'listening';
        return;
      }
      try { await startWorker(); } catch (error) {
        await api.stop();
        throw error;
      }
    },
    accept(pcm, rate = EARS_RATE) {
      if ((state !== 'loading' && state !== 'listening') || sealed()) return;
      if (rate !== EARS_RATE) {
        if (!rateWarned) { rateWarned = true; o.events.error(`The microphone sent ${rate} Hz audio; the ears take ${EARS_RATE} Hz mono. Those frames were not heard.`, false); }
        return;
      }
      // a copy of its own, aligned and whole: a socket's buffers are pooled, and the copy's memory moves to the thread
      const bytes = new Uint8Array(pcm.byteLength - (pcm.byteLength % 2));
      bytes.set(new Uint8Array(pcm.buffer, pcm.byteOffset, bytes.byteLength));
      if (listener) { listener.accept(int16ToFloat(new Int16Array(bytes.buffer))); return; }
      const command: EarsCommand = { type: 'audio', pcm: bytes.buffer };
      worker?.postMessage(command, [bytes.buffer]);
    },
    reset() {
      speaking = false;
      if (state !== 'listening' && state !== 'loading') return;
      if (listener) listener.reset();
      else worker?.postMessage({ type: 'reset' } satisfies EarsCommand);
    },
    stop() {
      if (stopping) return stopping;
      Atomics.store(sealFlag, 0, 1);
      const was = state;
      state = 'stopped'; speaking = false;
      if (ready) { const r = ready; ready = undefined; r.reject(new Error('The call ended before the ears were ready.')); }
      const w = worker, left = gone;
      stopping = !w || !left || was === 'idle' ? Promise.resolve() : new Promise<void>((done) => {
        // it leaves by itself on 'stop' (a decode in progress finishes first); one still there after the grace is ended
        const timer = setTimeout(() => void w.terminate(), STOP_GRACE_MS);
        void left.then(() => { clearTimeout(timer); done(); });
        try { w.postMessage({ type: 'stop' } satisfies EarsCommand); } catch { void w.terminate(); }
      });
      listener = undefined;
      return stopping;
    },
  };
  return api;
}
