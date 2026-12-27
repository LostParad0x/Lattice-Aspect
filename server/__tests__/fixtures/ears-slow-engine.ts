import { createEarsEngine as standIn } from './ears-stand-in.js';
import type { CreateEarsEngine } from '../../voice/talk/ears-listener.js';

/** The ears' stand-in engine with a recogniser that holds its thread for SLOW_DECODE_MS, as a long real decode would
 * (voice-talk-ears.test.ts: a decode in progress when the call ends). */
export const SLOW_DECODE_MS = 600;

export const createEarsEngine: CreateEarsEngine = (o) => {
  const engine = standIn(o);
  return {
    vad: engine.vad,
    recognizer: {
      transcribe(samples) {
        const until = Date.now() + SLOW_DECODE_MS;
        while (Date.now() < until) { /* holds the thread, as a synchronous decode does */ }
        return engine.recognizer.transcribe(samples);
      },
    },
  };
};
