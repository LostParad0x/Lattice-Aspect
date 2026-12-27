import type { CreateEarsEngine, EarsEngine, EarsEngineOptions, EarsVad } from '../../voice/talk/ears-listener.js';

/**
 * A stand-in for the ears' models, for tests (package D, 2026-11-17): no model file, no addon. It has the same shape as
 * ears-sherpa.ts's engine and can be loaded on the ears' own thread by its module URL, as the real one is.
 *
 * The detector decides by loudness, keeping Silero's rules as sherpa-onnx applies them with the config it is given: a
 * window whose RMS level is at least STAND_IN_LEVEL is speech; speech is detected once minSpeechMs of it has run without
 * a gap of endSilenceMs; a detected stretch ends, and is handed over, after endSilenceMs of silence, holding the windows
 * from its first speech window to its last. The recogniser says one word ("word") for each STAND_IN_MS_PER_WORD of speech,
 * so a test chooses how many words it hears by how long it speaks.
 */
export const STAND_IN_LEVEL = 0.05;
export const STAND_IN_MS_PER_WORD = 300;

/** The window counts the config's times come to (Silero rounds a duration up to whole windows). */
function windows(ms: number, o: EarsEngineOptions): number { return Math.max(1, Math.ceil(ms / 1000 * o.vad.sampleRate / o.vad.windowSize)); }

export function standInVad(o: EarsEngineOptions): EarsVad {
  const minSpeech = windows(o.vad.minSpeechMs, o), endSilence = windows(o.vad.endSilenceMs, o), maxSpeech = windows(o.vad.maxSpeechS * 1000, o);
  let current: Float32Array[] = [], trailing: Float32Array[] = [], detected = false, speechRun = 0, silenceRun = 0;
  const done: Float32Array[] = [];
  const close = () => {
    const n = current.reduce((s, w) => s + w.length, 0), seg = new Float32Array(n);
    let at = 0;
    for (const w of current) { seg.set(w, at); at += w.length; }
    done.push(seg);
    current = []; trailing = []; detected = false; speechRun = 0; silenceRun = 0;
  };
  return {
    acceptWaveform(window) {
      let sum = 0;
      for (let i = 0; i < window.length; i++) sum += window[i]! * window[i]!;
      const speech = Math.sqrt(sum / Math.max(1, window.length)) >= STAND_IN_LEVEL, copy = Float32Array.from(window);
      if (speech) {
        // a gap shorter than endSilence stays part of the stretch
        if (speechRun > 0 || detected) current.push(...trailing);
        else current = [];
        trailing = [];
        current.push(copy);
        speechRun++; silenceRun = 0;
        if (!detected && speechRun >= minSpeech) detected = true;
        if (detected && current.length >= maxSpeech) close();
        return;
      }
      silenceRun++;
      if (detected) {
        trailing.push(copy);
        if (silenceRun >= endSilence) close();
      } else if (silenceRun >= endSilence) { current = []; trailing = []; speechRun = 0; }
      else trailing.push(copy);
    },
    isDetected: () => detected,
    isEmpty: () => done.length === 0,
    front() { const seg = done[0]; if (!seg) throw new Error('no segment'); return Float32Array.from(seg); },
    pop() { done.shift(); },
    reset() { current = []; trailing = []; done.length = 0; detected = false; speechRun = 0; silenceRun = 0; },
  };
}

/** The words a stand-in hears in a stretch: one per STAND_IN_MS_PER_WORD. */
export function standInWords(samples: number, rate: number): string {
  return Array.from({ length: Math.floor(samples / rate * 1000 / STAND_IN_MS_PER_WORD) }, () => 'word').join(' ');
}

export const createEarsEngine: CreateEarsEngine = (o): EarsEngine => ({
  vad: standInVad(o),
  recognizer: { transcribe: (samples) => standInWords(samples.length, o.vad.sampleRate) },
});
