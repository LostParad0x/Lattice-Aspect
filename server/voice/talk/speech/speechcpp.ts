import path from 'node:path';
import type { SpeechChunk, SpeechEngine, SpeechRequest, SpeechResult, SpeechVoice } from '../types.js';
import { coded } from '../../../lib/http.js';
import { SampleCarry, errorText, loopbackBase, reachText, speechRequest } from './loopback.js';

/**
 * The speech.cpp engine (2026-11-17, package B1; the owner's choice: Fish Audio Drama 3 on his AMD card). It only speaks to
 * a `speech.exe serve` that is already running at the configured loopback address; starting, keeping and stopping that
 * server is speech/host.ts (package C). Ported from the proof (C:\Temp\aos-voice-proof\bench\talk\drama3.mjs and
 * drama3\NOTES.md, measured on speech.cpp 0.11.0):
 *
 * - Speech: POST /v1/audio/speech `{input, voice, response_format: "pcm", seed}`, plus `temperature` when Settings set
 *   a variation (2026-11-18; Drama 3's own is 1, a number above 0). The answer streams raw 16-bit
 *   little-endian mono PCM as it is made, its rate in `X-Sample-Rate` (44100 for Drama 3). A client that goes away stops
 *   the server's request, so aborting the signal ends the generation too.
 * - Voices: a voice is asked for by the name it was registered under (`--add-voice NAME=FILE.voice.gguf`); `none` lets the
 *   model choose one. speechCppVoiceName() is that name for a voice file, so the host and this engine agree on it.
 *   GET /v1/models lists the synthesis model's voices in its `speech.voices`.
 * - Delivery: a bracketed cue written before the words, which takes effect from where it is written (`cues: 'inline'`):
 *   "[warm, amused] Hey." The brain's (laugh) and (sigh) become Drama 3's [laughs] and [sighs].
 * - A model with built-in speakers (Qwen3-TTS, 2026-11-18; speech.cpp's docs/server.md and `speech.exe info` of the
 *   1.7B file): `voice` is the speaker's name (required), `language` and `instructions` (plain words for how to speak;
 *   the 1.7B takes it, the 0.6B refuses it) are request members, sent only when Settings set them. It speaks at 24 kHz
 *   (X-Sample-Rate says so) and reads a bracket aloud, so no cue is written into its text (speechCppCueStyle).
 * - Errors have OpenAI's shape, `{"error":{"message"}}`; an unknown voice is a 400. A 503 means the model is loading.
 * - GET /health answers {"status":"ok"} once the model is loaded.
 */

/** Drama 3's rate, used only if a server leaves out X-Sample-Rate (speech.cpp always sends it). */
export const SPEECHCPP_DEFAULT_RATE = 44100;
/** One piece's whole request, as the proof had it (Drama 3 makes speech at about 0.4 of real time on the R9700). */
export const SPEECHCPP_REQUEST_LIMIT_MS = 60_000;
export const SPEECHCPP_HEALTH_LIMIT_MS = 2_000;
/** A delivery cue longer than this is cut at a comma (or a word), as the proof's cueFrom did. */
export const SPEECHCPP_MAX_CUE = 90;

const WHAT = 'The speech.cpp server';

/** The name a voice file is registered under (`--add-voice NAME=FILE`, speech/host.ts) and asked for by: its file name
 * without `.voice.gguf`, lower case, letters, digits, - and _ only, at most 40 characters. An empty path gives `none`, the
 * model's own choice of voice; a file whose name would be `none` (or nothing) is registered as `voice`, so it is never
 * taken for that choice. The one function for this name (package G2 removed the host's copy, which differed). */
export function speechCppVoiceName(voiceFile: string): string {
  const file = String(voiceFile ?? '').trim();
  if (!file) return 'none';
  const base = path.win32.basename(file).replace(/\.voice\.gguf$/i, '').replace(/\.gguf$/i, '').replace(/(?:[-_ ]ref)?\.wav$/i, '');
  const name = base.toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 40);
  return !name || name === 'none' ? 'voice' : name;
}

/** The brain's delivery as a Drama 3 cue: no brackets, one line, lower case, at most SPEECHCPP_MAX_CUE characters. */
export function speechCppCue(delivery: string | undefined): string {
  const s = String(delivery ?? '').replace(/[[\]()<>|]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '');
  if (!s) return '';
  if (s.length <= SPEECHCPP_MAX_CUE) return s.toLowerCase();
  const cut = s.slice(0, SPEECHCPP_MAX_CUE), comma = cut.lastIndexOf(',');
  return (comma > 20 ? cut.slice(0, comma) : cut.replace(/\s+\S*$/, '')).toLowerCase();
}

/** (laugh) (laughs) (chuckle) become [laughs]; (sigh) (sighs) become [sighs]; other parentheses are left as they are. */
export function speechCppInlineCues(text: string): string {
  return text
    .replace(/\(\s*(?:laugh|laughs|laughing|chuckle|chuckles|giggles?)\s*\)/gi, '[laughs]')
    .replace(/\(\s*(?:sigh|sighs|sighing)\s*\)/gi, '[sighs]');
}

/** What is sent as `input` for one piece: "[cue] words", with the inline cues turned into Drama 3's. */
export function speechCppInput(text: string, delivery?: string): string {
  const cue = speechCppCue(delivery), body = speechCppInlineCues(text.trim());
  return cue ? `[${cue}] ${body}` : body;
}

export interface SpeechCppEngineOptions {
  /** The server's address: http://127.0.0.1:<port> (VoiceSettings.talk.speech.speechcpp.url). Anything else is refused. */
  url: string;
  /** The voice asked for when a request names none: speechCppVoiceName(settings' voiceFile). `none` when left out. */
  voice?: string;
  /** The `temperature` for every request (Settings' variation, 2026-11-18). Left out, 0 or not above 0: none is sent and
   * the model's own applies (Drama 3: 1; Qwen3-TTS: 0.9), as before the setting existed. */
  temperature?: number;
  /** How a delivery reaches the voice (speechCppCueStyle): 'inline' (Drama 3, the default), 'instructions' or 'none'. */
  cues?: 'inline' | 'instructions' | 'none';
  /** The request's `language`, sent only when set. */
  language?: string;
  /** The request's `instructions` ("How to speak"), sent only when set; with cues 'instructions' a piece's delivery is
   * added after it (speechCppInstructions). */
  instructions?: string;
}

/** The longest `instructions` sent: the owner's own plus the brain's note. */
export const SPEECHCPP_MAX_SENT_INSTRUCTIONS = 500;

/** The voice a request names (2026-11-18): the voice file's registered name when one is chosen, else the built-in
 * speaker Settings name (Qwen3-TTS's `sohee`), else `none`, the model's own choice (Drama 3), as before. */
export function speechCppRequestVoice(s: { voiceFile: string; speaker?: string }): string {
  return String(s.voiceFile ?? '').trim() ? speechCppVoiceName(s.voiceFile) : String(s.speaker ?? '').trim() || 'none';
}

/**
 * How the brain's delivery reaches the voice for these settings (2026-11-18). A voice file, or no speaker, is Drama 3's
 * way, as before: an inline bracketed cue ('inline'). A built-in speaker means a model such as Qwen3-TTS, which reads a
 * bracket aloud, so nothing is written into the text: with "How to speak" set the delivery is added after it
 * ('instructions'); without it there is nowhere safe to put it ('none': the note is shown, not applied, and no
 * `instructions` member is sent that the model might refuse, as Qwen3-TTS 0.6B does).
 */
export function speechCppCueStyle(s: { voiceFile: string; speaker?: string; instructions?: string }): 'inline' | 'instructions' | 'none' {
  if (String(s.voiceFile ?? '').trim() || !String(s.speaker ?? '').trim()) return 'inline';
  return String(s.instructions ?? '').trim() ? 'instructions' : 'none';
}

/** The `instructions` for one piece: the owner's "How to speak", then the brain's delivery for this reply. */
export function speechCppInstructions(base: string, delivery?: string): string {
  const how = base.replace(/\s+/g, ' ').trim(), note = String(delivery ?? '').replace(/[[\]<>|]/g, ' ').replace(/\s+/g, ' ').trim().replace(/[.!?]+$/, '');
  const whole = note ? `${how}${/[.!?]$/.test(how) ? '' : '.'} For this reply: ${note}.` : how;
  return whole.slice(0, SPEECHCPP_MAX_SENT_INSTRUCTIONS);
}

interface ModelsAnswer {
  data?: { id?: unknown; speech?: { task?: unknown; voices?: { name?: unknown; description?: unknown }[] } }[];
}

export class SpeechCppEngine implements SpeechEngine {
  readonly id = 'speechcpp' as const;
  readonly cues: 'inline' | 'instructions' | 'none';
  private readonly base: string;
  private readonly voice: string;
  private readonly temperature: number | undefined;
  private readonly language: string;
  private readonly instructions: string;

  constructor(o: SpeechCppEngineOptions) {
    this.base = loopbackBase(o.url, WHAT);
    this.voice = o.voice?.trim() || 'none';
    this.temperature = Number.isFinite(o.temperature) && (o.temperature as number) > 0 ? o.temperature : undefined;
    this.cues = o.cues ?? 'inline';
    this.language = o.language?.trim() ?? '';
    this.instructions = o.instructions?.trim() ?? '';
  }

  async health(): Promise<string | null> {
    let res: Response;
    try { res = await speechRequest(this.base, '/health', { limitMs: SPEECHCPP_HEALTH_LIMIT_MS }); } catch (e) { return reachText(e, WHAT, this.base, SPEECHCPP_HEALTH_LIMIT_MS); }
    if (res.ok) { await res.body?.cancel().catch(() => {}); return null; }
    return `${WHAT} at ${this.base} is not ready (${await errorText(res)}).`;
  }

  /** The synthesis model's voices: its own (Drama 3 has `none`) and those the server added. An added voice is described by
   * its speakers ("speakers 0 and 1"), which is how it is told apart from the model's own. */
  async voices(): Promise<SpeechVoice[]> {
    let res: Response;
    try { res = await speechRequest(this.base, '/v1/models', { limitMs: SPEECHCPP_HEALTH_LIMIT_MS }); } catch (e) { throw coded(reachText(e, WHAT, this.base, SPEECHCPP_HEALTH_LIMIT_MS), 'UNAVAILABLE'); }
    if (!res.ok) throw coded(`${WHAT} could not list its voices (${await errorText(res)}).`, 'UNAVAILABLE');
    const j = (await res.json().catch(() => ({}))) as ModelsAnswer;
    const model = (j.data ?? []).find((m) => m?.speech?.task === 'synthesis');
    const out: SpeechVoice[] = [];
    for (const v of model?.speech?.voices ?? []) {
      if (typeof v?.name !== 'string' || !v.name) continue;
      const description = typeof v.description === 'string' && v.description ? v.description : undefined;
      out.push({ id: v.name, name: v.name, engine: 'speechcpp', source: description && /^speakers? \d/i.test(description) ? 'owner' : 'engine', ...(description ? { description } : {}) });
    }
    return out;
  }

  async speak(p: SpeechRequest, chunk: SpeechChunk, signal: AbortSignal): Promise<SpeechResult> {
    // only Drama 3's way writes cues into the text; otherwise the text goes as it is (the mouth already left them out)
    const input = this.cues === 'inline' ? speechCppInput(p.text, p.delivery) : p.text.trim();
    const how = this.cues === 'instructions' ? speechCppInstructions(this.instructions, p.delivery) : this.instructions;
    const body = {
      input, voice: p.voice?.trim() || this.voice, response_format: 'pcm', ...(Number.isSafeInteger(p.seed) && (p.seed as number) >= 0 ? { seed: p.seed } : {}),
      ...(this.temperature !== undefined ? { temperature: this.temperature } : {}), ...(this.language ? { language: this.language } : {}), ...(how ? { instructions: how } : {}),
    };
    let rate = SPEECHCPP_DEFAULT_RATE, samples = 0;
    if (signal.aborted) return { samples, rate, aborted: true };
    let res: Response;
    try { res = await speechRequest(this.base, '/v1/audio/speech', { method: 'POST', json: body, signal, limitMs: SPEECHCPP_REQUEST_LIMIT_MS }); }
    catch (e) {
      if (signal.aborted) return { samples, rate, aborted: true };
      throw coded(reachText(e, WHAT, this.base, SPEECHCPP_REQUEST_LIMIT_MS), 'UNAVAILABLE');
    }
    if (!res.ok) {
      if (signal.aborted) return { samples, rate, aborted: true };
      throw coded(res.status === 503 ? `${WHAT} is still loading its model; try again in a moment.` : `${WHAT} refused the speech request (${await errorText(res)}).`, 'UNAVAILABLE');
    }
    rate = Number(res.headers.get('x-sample-rate')) || SPEECHCPP_DEFAULT_RATE;
    const carry = new SampleCarry();
    try {
      for await (const part of (res.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
        if (signal.aborted) break;
        const buf = carry.take(part);
        if (!buf.length) continue;
        samples += buf.length / 2;
        chunk(buf, rate);
      }
    } catch (e) {
      if (signal.aborted) return { samples, rate, aborted: true };
      throw coded(`${WHAT} stopped in the middle of a piece (${(e as { name?: string })?.name === 'TimeoutError' ? `over ${SPEECHCPP_REQUEST_LIMIT_MS / 1000} s` : 'the stream broke off'}).`, 'UNAVAILABLE');
    }
    if (signal.aborted) { await res.body?.cancel().catch(() => {}); return { samples, rate, aborted: true }; }
    return { samples, rate, aborted: false };
  }
}
