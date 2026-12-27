import type { TalkSpeechSettings } from '../../../../shared/voice.js';
import type { SpeechEngine } from '../types.js';
import { coded } from '../../../lib/http.js';
import { AudioCppEngine, audioCppProblem, readAudioCppVoice } from './audiocpp.js';
import { SpeechGuard, spokenWords, type GuardMisfire, type SpeechGuardOptions } from './guard.js';
import { KokoroEngine, kokoroProblem } from './kokoro.js';
import { parseLoopback } from './loopback.js';
import { OpenAiCompatibleEngine } from './openai-compatible.js';
import { SpeechCppEngine, speechCppCueStyle, speechCppRequestVoice } from './speechcpp.js';

/**
 * Builds the speech engine Settings name (VoiceSettings.talk.speech; 2026-11-17, package B1). Both local engines come
 * wrapped in the misfire guard unless `guard: false`. A setting that cannot work is refused in plain words before anything
 * is reached: an address that is not on this PC, or an engine that is not available. ElevenLabs is not available yet: the
 * owner dropped it for now (2026-11-17, "scratch eleven labs for now"), so choosing it is refused until a provider package
 * exists.
 *
 * audio.cpp (2026-11-23) has no address in Settings: Lattice Aspect always starts its server (speech/audiocpp-host.ts) on a
 * free loopback port, so the engine is built with the lease's address (`at.url`). Its settings' problem is its files'
 * (audioCppProblem): the program folder, the package and a voice reference's transcript.
 */

export const SPEECH_ENGINE_LABELS = { speechcpp: 'The speech.cpp server', audiocpp: 'The audio.cpp server', kokoro: 'Kokoro-82M (CPU)', 'openai-compatible': 'The speech server', elevenlabs: 'ElevenLabs' } as const;

/** Why the configured engine cannot be built, in plain words, or null when it can. */
export function speechEngineProblem(speech: TalkSpeechSettings): string | null {
  switch (speech.engine) {
    case 'speechcpp': return parseLoopback(speech.speechcpp.url, SPEECH_ENGINE_LABELS.speechcpp).problem ?? null;
    case 'audiocpp': return audioCppProblem(speech.audiocpp);
    case 'kokoro': return kokoroProblem(speech.kokoro);
    case 'openai-compatible': return parseLoopback(speech.openaiCompatible.url, SPEECH_ENGINE_LABELS['openai-compatible']).problem ?? null;
    case 'elevenlabs': return 'ElevenLabs is not available yet. Choose speech.cpp or a speech server on this PC.';
    default: return `"${String((speech as { engine?: unknown }).engine)}" is not a speech engine Lattice Aspect has.`;
  }
}

/**
 * The service log's line for a misfire the guard caught (2026-11-20: until then nothing was logged, and a skipped piece
 * went missing from the speech while the transcript showed it). It names the piece by its word count and seed, never by
 * its words: the voice keeps no transcript, and its other lines to the page are redacted and cut, not written to a log.
 */
export function misfireLine(m: GuardMisfire & { text: string; retrying: boolean }): string {
  const words = spokenWords(m.text);
  return `[voice] the speech engine misfired on a piece of ${words} word${words === 1 ? '' : 's'} (seed ${m.seed}, ${m.atAudioMs} ms in): ${m.reason}; ${m.retrying ? 'trying it once more with another seed' : 'it was left out of the speech'}.`;
}

const logMisfire: NonNullable<SpeechGuardOptions['onMisfire']> = (m) => console.warn(misfireLine(m));

/** Where an engine's server is when the app started it (audio.cpp: the host's lease). */
export interface SpeechAt { url?: string }

/**
 * The configured engine. Throws in plain words: code BAD_REQUEST for an address that is not on this PC (or none), and
 * UNAVAILABLE for an engine that is not available. The guard logs each misfire (misfireLine) unless told otherwise.
 */
export function createSpeechEngine(speech: TalkSpeechSettings, o: { guard?: boolean; at?: SpeechAt } & SpeechGuardOptions = {}): SpeechEngine {
  const problem = speechEngineProblem(speech);
  if (problem) throw coded(problem, speech.engine === 'speechcpp' || speech.engine === 'openai-compatible' || speech.engine === 'audiocpp' || speech.engine === 'kokoro' ? 'BAD_REQUEST' : 'UNAVAILABLE');
  const c = speech.speechcpp;
  let engine: SpeechEngine;
  if (speech.engine === 'speechcpp') engine = new SpeechCppEngine({ url: c.url, voice: speechCppRequestVoice(c), temperature: c.temperature, cues: speechCppCueStyle(c), language: c.language, instructions: c.instructions });
  else if (speech.engine === 'audiocpp') {
    if (!o.at?.url) throw coded('The audio.cpp server is started by Lattice Aspect when a call begins; it is not running now.', 'UNAVAILABLE');
    const ref = speech.audiocpp.voiceRef.trim();
    engine = new AudioCppEngine({ url: o.at.url, ...(ref ? { voice: readAudioCppVoice(ref) } : {}) });
  } else if (speech.engine === 'kokoro') {
    engine = new KokoroEngine({ folder: speech.kokoro.folder, speaker: speech.kokoro.speaker, speed: speech.kokoro.speed });
  } else engine = new OpenAiCompatibleEngine({ url: speech.openaiCompatible.url, model: speech.openaiCompatible.model, voice: speech.openaiCompatible.voice, sampleRate: speech.openaiCompatible.sampleRate });
  return o.guard === false ? engine : new SpeechGuard(engine, { onMisfire: o.onMisfire ?? logMisfire });
}
