import { createRequire } from 'node:module';
import path from 'node:path';
import { EARS_RATE, reason, type CreateEarsEngine, type EarsEngine } from './ears-listener.js';

/**
 * The ears' real models (package D, 2026-11-17): Silero VAD and Parakeet TDT 0.6B v2 (int8), both run by sherpa-onnx's
 * Node addon (`sherpa-onnx-node` 2.0.1 with `sherpa-onnx-win-x64`, Apache-2.0; THIRD_PARTY_NOTICES.md) on the CPU.
 * This module is loaded only on the ears' own thread when a talk call starts (ears-worker.ts); the addon is required
 * inside createEarsEngine, never when this file is imported, so the service's start and a module that is off load nothing.
 *
 * Measured on the owner's PC (2026-11-17, a 4.6 s clip, 4 threads): the addon loads in about 0.1 s cold, Parakeet in
 * about 1.1 to 1.25 s, a 4.55 s stretch decodes in about 120 ms, the detector takes about 15 ms over 5.6 s of audio. The
 * same in Node 26, in Electron 44.5.1 run as Node, and on a worker thread of a real Electron main process.
 *
 * Electron refuses external array buffers (its V8 memory cage: "External buffers are not allowed"), so every call that
 * can hand one back (Vad.front, readWave) is asked for a copy.
 */

/** The parts of sherpa-onnx-node the ears use. */
interface SherpaVad {
  acceptWaveform(samples: Float32Array): void;
  isDetected(): boolean;
  isEmpty(): boolean;
  front(enableExternalBuffer?: boolean): { start: number; samples: Float32Array };
  pop(): void;
  reset(): void;
}
interface SherpaStream { acceptWaveform(o: { sampleRate: number; samples: Float32Array }): void }
interface SherpaRecognizer { createStream(): SherpaStream; decode(s: SherpaStream): void; getResult(s: SherpaStream): { text: string } }
export interface SherpaModule {
  Vad: new (config: Record<string, unknown>, bufferSizeInSeconds: number) => SherpaVad;
  OfflineRecognizer: new (config: Record<string, unknown>) => SherpaRecognizer;
}

/** The addon's package and, on this PC, the package that holds its binary. */
export const SHERPA_PACKAGE = 'sherpa-onnx-node';
export function sherpaBinaryPackage(platform: string = process.platform, arch: string = process.arch): string {
  return `sherpa-onnx-${platform === 'win32' ? 'win' : platform}-${arch}`;
}

/** How long the detector's buffer is, in seconds (the proof's 30). */
const VAD_BUFFER_S = 30;

/** Loads the addon, or says in plain words why it cannot. */
export function loadSherpa(load: (id: string) => unknown = createRequire(import.meta.url)): SherpaModule {
  let mod: unknown;
  try { mod = load(SHERPA_PACKAGE); } catch (error) {
    throw new Error(`The speech-recognition library could not load (${SHERPA_PACKAGE} with ${sherpaBinaryPackage()}): ${reason(error)}. Install Lattice Aspect's dependencies again (npm ci) and start the call again.`);
  }
  const m = mod as Partial<SherpaModule> | null;
  if (!m || typeof m.Vad !== 'function' || typeof m.OfflineRecognizer !== 'function') throw new Error(`The speech-recognition library (${SHERPA_PACKAGE}) loaded but is not the version Lattice Aspect expects (2.0.1). Install Lattice Aspect's dependencies again (npm ci).`);
  return m as SherpaModule;
}

/** Builds Silero and Parakeet from the folders named in Settings. ears.ts has already checked the files are there. */
export const createEarsEngine: CreateEarsEngine = (o, sherpa: SherpaModule = loadSherpa()): EarsEngine => {
  let vad: SherpaVad, rec: SherpaRecognizer;
  try {
    vad = new sherpa.Vad({
      sileroVad: { model: path.join(o.vadFolder, 'silero_vad.onnx'), threshold: o.vad.threshold, minSpeechDuration: o.vad.minSpeechMs / 1000, minSilenceDuration: o.vad.endSilenceMs / 1000, windowSize: o.vad.windowSize, maxSpeechDuration: o.vad.maxSpeechS },
      sampleRate: o.vad.sampleRate, numThreads: 1, provider: 'cpu', debug: 0,
    }, VAD_BUFFER_S);
  } catch (error) { throw new Error(`The voice-activity model in ${o.vadFolder} could not be loaded: ${reason(error)}`); }
  try {
    rec = new sherpa.OfflineRecognizer({
      featConfig: { sampleRate: EARS_RATE, featureDim: 80 },
      modelConfig: {
        transducer: { encoder: path.join(o.asrFolder, 'encoder.int8.onnx'), decoder: path.join(o.asrFolder, 'decoder.int8.onnx'), joiner: path.join(o.asrFolder, 'joiner.int8.onnx') },
        tokens: path.join(o.asrFolder, 'tokens.txt'), numThreads: o.asrThreads, provider: 'cpu', debug: 0, modelType: 'nemo_transducer',
      },
    });
  } catch (error) { throw new Error(`The speech-recognition model in ${o.asrFolder} could not be loaded: ${reason(error)}`); }
  return {
    vad: {
      acceptWaveform: (w) => vad.acceptWaveform(w),
      isDetected: () => vad.isDetected(),
      isEmpty: () => vad.isEmpty(),
      front: () => Float32Array.from(vad.front(false).samples),
      pop: () => vad.pop(),
      reset: () => vad.reset(),
    },
    recognizer: {
      transcribe(samples) {
        const stream = rec.createStream();
        stream.acceptWaveform({ sampleRate: EARS_RATE, samples });
        rec.decode(stream);
        return rec.getResult(stream).text;
      },
    },
  };
};
