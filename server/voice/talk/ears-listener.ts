/**
 * The ears' listening loop (package D, 2026-11-17; qa/voice-proof/BUILD-PLAN.md): 16 kHz float samples in, in frames of
 * any size; Silero's 512-sample windows to the voice-activity detector; each finished stretch of speech to the
 * recogniser. It runs where the models are: on the ears' own thread (ears-worker.ts), or on the calling thread when a test
 * hands ears.ts an engine directly. It imports no model library itself: the engine is passed in (ears-sherpa.ts is the
 * real one, server/__tests__/fixtures/ears-stand-in.ts the tests'), so nothing loads until a call starts.
 *
 * The loop is the proof's (C:\Temp\aos-voice-proof\bench\talk\listen.mjs, createVad), unchanged in what it decides:
 * speech has started once the detector says so, a stretch has ended when the detector hands over a segment, and the
 * owner is still speaking while the detector still detects. What it adds: a seal, read before each window and before
 * each decode, so nothing is decoded once the call has ended; and the times, on a clock both threads share.
 */

/** The ears take 16 kHz mono audio, as Silero and Parakeet do. */
export const EARS_RATE = 16000;
/** Silero's window at 16 kHz: 512 samples, 32 ms. */
export const VAD_WINDOW = 512;

/** How the voice-activity detector is set up (ears.ts holds the values, from the proof). */
export interface EarsVadConfig {
  /** Silero's speech probability threshold. */
  threshold: number;
  /** Speech that lasts this long counts as speech (Silero's minSpeechDuration). */
  minSpeechMs: number;
  /** Silence that ends a stretch of speech (Silero's minSilenceDuration). */
  endSilenceMs: number;
  /** A stretch longer than this is cut into pieces (Silero's maxSpeechDuration). */
  maxSpeechS: number;
  windowSize: number;
  sampleRate: number;
}

/** The voice-activity detector, as sherpa-onnx's Vad behaves: windows in, whole segments out. */
export interface EarsVad {
  acceptWaveform(window: Float32Array): void;
  /** Speech is going on now. */
  isDetected(): boolean;
  /** No finished segment is waiting. */
  isEmpty(): boolean;
  /** The oldest finished segment's samples, copied (never an external buffer: Electron refuses those). */
  front(): Float32Array;
  pop(): void;
  reset(): void;
}

export interface EarsRecognizer {
  /** The words in one stretch of 16 kHz speech; may be empty. Synchronous: it holds its thread while it decodes. */
  transcribe(samples: Float32Array): string;
}

export interface EarsEngine {
  vad: EarsVad;
  recognizer: EarsRecognizer;
}

export interface EarsEngineOptions {
  /** The folder holding silero_vad.onnx. */
  vadFolder: string;
  /** The folder holding the Parakeet model. */
  asrFolder: string;
  vad: EarsVadConfig;
  /** The recogniser's CPU threads. */
  asrThreads: number;
}

/** What an engine module exports: ears-sherpa.ts, or a test's stand-in (server/__tests__/fixtures/ears-stand-in.ts).
 * Throws, in plain words, when it cannot. */
export type CreateEarsEngine = (o: EarsEngineOptions) => EarsEngine;

/** What the listening side reports, in order. Times are milliseconds on the shared clock (now()). */
export type EarsNote =
  /** The models are loaded and audio is being listened to. */
  | { type: 'ready'; loadMs: number }
  /** The owner has started speaking (minSpeechMs of speech so far). */
  | { type: 'start'; at: number }
  /** A stretch of speech has ended; its transcript follows. `speaking` when the next one has already begun. */
  | { type: 'end'; at: number; speechMs: number; speaking: boolean }
  /** The detector stopped detecting without handing over a segment. */
  | { type: 'quiet'; at: number }
  /** The transcript of the stretch that ended at `endedAt`; `startedAt` is its 'start' (null when none was reported for
   * it: it followed the previous stretch without a pause the detector saw). */
  | { type: 'heard'; text: string; endedAt: number; startedAt: number | null; speechMs: number; decodeMs: number }
  /** Something went wrong, in plain words; `fatal` when the ears cannot go on. */
  | { type: 'error'; message: string; fatal: boolean };

/** Milliseconds on a clock the service's thread and the ears' thread share (each thread's own performance.now() starts at
 * that thread's start). */
export function now(): number { return performance.timeOrigin + performance.now(); }

/** 16-bit PCM to the floats the models take. */
export function int16ToFloat(pcm: Int16Array): Float32Array {
  const out = new Float32Array(pcm.length);
  for (let i = 0; i < pcm.length; i++) out[i] = pcm[i]! / 32768;
  return out;
}

export interface Listener {
  readonly speaking: boolean;
  /** 16 kHz float samples, any number. Does nothing once sealed. */
  accept(samples: Float32Array): void;
  /** Forgets any speech in progress (muted, or the voice was cut). */
  reset(): void;
}

/**
 * The loop over one engine. `tell` gets every note; `sealed()` true means the call has ended: no window is fed and no
 * stretch decoded after that. A decode already running finishes (native code cannot be stopped part way); the caller
 * drops what it reports.
 */
export function createListener(engine: EarsEngine, tell: (note: EarsNote) => void, sealed: () => boolean = () => false): Listener {
  const { vad, recognizer } = engine;
  let pending = new Float32Array(0), speaking = false, startedAt: number | null = null;
  const finished = (samples: Float32Array, at: number) => {
    const speechMs = Math.round(samples.length / EARS_RATE * 1000), began = startedAt;
    startedAt = null;
    tell({ type: 'end', at, speechMs, speaking });
    if (sealed()) return;
    const t = now();
    let text: string;
    try { text = recognizer.transcribe(samples).trim(); } catch (error) {
      tell({ type: 'error', message: `That stretch of speech could not be transcribed: ${reason(error)}`, fatal: false });
      return;
    }
    tell({ type: 'heard', text, endedAt: at, startedAt: began, speechMs, decodeMs: Math.round(now() - t) });
  };
  return {
    get speaking() { return speaking; },
    accept(samples) {
      if (sealed()) return;
      const all = new Float32Array(pending.length + samples.length);
      all.set(pending);
      all.set(samples, pending.length);
      let off = 0;
      for (; off + VAD_WINDOW <= all.length; off += VAD_WINDOW) {
        if (sealed()) return;
        vad.acceptWaveform(all.subarray(off, off + VAD_WINDOW));
        const detected = vad.isDetected();
        if (detected && !speaking) { speaking = true; startedAt = now(); tell({ type: 'start', at: startedAt }); }
        while (!vad.isEmpty()) {
          const segment = vad.front();
          vad.pop();
          speaking = vad.isDetected();
          if (sealed()) return;
          finished(segment, now());
        }
        if (!detected && speaking && vad.isEmpty()) { speaking = false; startedAt = null; tell({ type: 'quiet', at: now() }); }
      }
      pending = all.slice(off);
    },
    reset() { vad.reset(); pending = new Float32Array(0); speaking = false; startedAt = null; },
  };
}

/** An error's first line, for a plain message. */
export function firstLine(error: unknown): string {
  const text = error instanceof Error ? error.message : String(error);
  return (text.split(/\r?\n/).find((l) => l.trim()) ?? 'no reason given').trim();
}

/** The same, to go inside a sentence: without its closing full stop. */
export function reason(error: unknown): string { return firstLine(error).replace(/\.+$/, ''); }
