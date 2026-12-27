import fs from 'node:fs';
import path from 'node:path';
import type { AudioCppSettings } from '../../../../shared/voice.js';
import type { SpeechChunk, SpeechEngine, SpeechRequest, SpeechResult, SpeechVoice } from '../types.js';
import { coded } from '../../../lib/http.js';
import { OpenAiCompatibleEngine } from './openai-compatible.js';
import { errorText, loopbackBase, speechRequest } from './loopback.js';

/**
 * audio.cpp as a speech engine (2026-11-23; docs/voice/README.md, "audio.cpp, a second speech engine"): Fish Drama 3 through
 * `audiocpp_server.exe` (github.com/0xShug0/audio.cpp v0.9.6, Apache-2.0), which speech/audiocpp-host.ts starts and stops.
 * What the server takes and answers was measured by the director on 2026-11-23 on the owner's PC (a 16 GB RTX 4080 SUPER):
 *
 * - Speech: POST /v1/audio/speech `{model: "drama-3", input, response_format: "pcm", stream_format: "audio"}` streams raw
 *   16-bit mono PCM at 44,100 Hz over chunked transfer. It is the OpenAI-compatible client (openai-compatible.ts) with these
 *   members added, so the stream, the WAVE fallback, the errors and the loopback rule are that client's, unchanged.
 * - A voice: `"voice_ref": {"type": "path", "path": "<wav>"}` and `"reference_text": "<its transcript>"` in the request.
 *   A voice is a WAV file with its transcript in a .txt of the same name beside it (the owner's `<name>-ref.wav` and
 *   `<name>-ref.txt`, in the same voices folder speech.cpp's `.voice.gguf` files are in). No voice: the model's own.
 * - GET /health answers `{"status":"ok"}` before the model is loaded: the first speech request loads it (about 9 to 11 s
 *   with the package in Windows' file cache; 47.8 s to the first sound after a PC start, measured 2026-11-23). So the host
 *   loads it before a call goes live (loadAudioCppModel, below), and a call's first piece never waits for the load.
 * - Errors: `{"error":{"message","type"}}`, read by the client's errorText.
 * - Cues: none (`cues: 'none'`). Whether audio.cpp's Drama 3 acts a bracketed cue was not measured, so the text goes plain,
 *   as for any other speech server; the brain's delivery note is shown beside its reply, not used.
 */

/** The model id the host's config gives Drama 3, and every request names. */
export const AUDIOCPP_MODEL_ID = 'drama-3';
/** Drama 3's rate through audio.cpp, measured; a server's own X-Sample-Rate still wins. */
export const AUDIOCPP_RATE = 44100;
/** The program the host starts, inside the folder Settings name. */
export const AUDIOCPP_SERVER = 'audiocpp_server.exe';
/** The longest transcript of a voice reference read, and sent. */
export const AUDIOCPP_MAX_REF_TEXT = 2000;
/** At most this many voice references are listed from a folder. */
const MAX_VOICES = 200;

/**
 * The load step's limit (2026-11-23, the follow-ups from real use). Measured that day on the owner's PC (the RTX 4080 SUPER,
 * the 24.6 GB package on an NVMe drive): with the package in Windows' file cache the first sound came after about 11 s; after
 * a PC start, with nothing cached, after 47.8 s (about 12 s first touch, 7 s of weights to the card, 26 s pulling the rest
 * of the package into memory at about 0.6 GB/s, 2 s to the first sound), and the whole first sentence took 52 s. Three
 * minutes is about 3.5 times that cold load: room for a drive that reads the package at a third of that speed (26 s becomes
 * 78 s) and a busy PC, while a server that never loads is still ended within a bounded time. It is the load's own limit,
 * never the 60 s of one speech request (openai-compatible.ts OPENAI_SPEECH_REQUEST_LIMIT_MS).
 */
export const AUDIOCPP_LOAD_LIMIT_MS = 180_000;
/** The one word the load step asks for; its sound is read to the end and dropped, never played. */
export const AUDIOCPP_LOAD_TEXT = 'Ready.';
/**
 * The load route audio.cpp's guide documents. Not used by a call: nothing measured establishes that v0.9.6 offers it, nor
 * that it answers only once the model is loaded, and a route that answered before the load finished would put a call live
 * with a voice that cannot yet speak, the very fault the load step removes. The check script tries it on request
 * (`--try-load-route`), so the director can establish both on the real program before any call relies on it.
 */
export const AUDIOCPP_LOAD_ROUTE = '/v1/models/load';
/**
 * How long the server keeps Drama 3 loaded with no request (its config's idle_unload_ms). Was ten minutes, shorter than the
 * host's keep-warm (15 minutes by default, up to 120): a call in the last minutes of keep-warm, or one silent for ten
 * minutes, met an unloaded model and its first piece waited for the load inside its 60 s limit. Now longer than the longest
 * keep-warm, so the host's own stop is what frees the card; only the value changed, the key is the same.
 */
export const AUDIOCPP_IDLE_UNLOAD_MS = 130 * 60_000;

/** What the load step did: which way it loaded, how long it took, and (when the route was tried) the route's answer. */
export interface AudioCppLoad { via: 'route' | 'speech'; ms: number; route?: string }

/**
 * Loads Drama 3 in the audio.cpp server at `url` and resolves once the model has answered: one speech request for
 * AUDIOCPP_LOAD_TEXT whose sound is read to its end and dropped (the measured behaviour: the first speech request loads the
 * model). With `route` (the check script only), POST AUDIOCPP_LOAD_ROUTE first; an answer of 2xx counts as loaded, any other
 * answer is noted and the speech request loads it. Throws in plain words when the server refuses, sends no sound, or the
 * signal or limit ends it (the error's name is then the signal's: TimeoutError or AbortError).
 */
export async function loadAudioCppModel(url: string, signal: AbortSignal, o: { route?: boolean; limitMs?: number } = {}): Promise<AudioCppLoad> {
  const base = loopbackBase(url, WHAT), limitMs = o.limitMs ?? AUDIOCPP_LOAD_LIMIT_MS, t0 = Date.now();
  let route: string | undefined;
  if (o.route) {
    const res = await speechRequest(base, AUDIOCPP_LOAD_ROUTE, { method: 'POST', json: { model: AUDIOCPP_MODEL_ID }, signal, limitMs });
    if (res.ok) { await res.body?.cancel().catch(() => {}); return { via: 'route', ms: Date.now() - t0, route: `HTTP ${res.status}` }; }
    route = await errorText(res);
  }
  const res = await speechRequest(base, '/v1/audio/speech', { method: 'POST', json: { model: AUDIOCPP_MODEL_ID, input: AUDIOCPP_LOAD_TEXT, response_format: 'pcm', ...audioCppRequestExtra() }, signal, limitMs });
  if (!res.ok) throw coded(`${WHAT} refused to load Drama 3 (${await errorText(res)}).`, 'UNAVAILABLE');
  let bytes = 0;
  for await (const part of (res.body ?? []) as unknown as AsyncIterable<Uint8Array>) bytes += part.byteLength;
  if (!bytes) throw coded(`${WHAT} loaded Drama 3 but sent no sound for its first word.`, 'UNAVAILABLE');
  return { via: 'speech', ms: Date.now() - t0, ...(route ? { route } : {}) };
}

const WHAT = 'The audio.cpp server';

/** A voice reference: its WAV and its transcript, read from the .txt beside it. */
export interface AudioCppVoice { path: string; text: string }

/** The transcript file beside a voice reference: `<same name>.txt`. */
export const transcriptOf = (wav: string): string => wav.replace(/\.wav$/i, '.txt');

/** A voice reference's name as the owner reads it: the file's name without `-ref` and `.wav`. */
export const voiceRefName = (wav: string): string => path.win32.basename(wav).replace(/\.wav$/i, '').replace(/[-_ ]ref$/i, '') || 'voice';

const isFile = (p: string) => { try { return fs.statSync(p).isFile(); } catch { return false; } };

/**
 * Reads a voice reference: the WAV must be a full path to a .wav file that is there, and its transcript the .txt of the same
 * name beside it, one line of plain words (whitespace is folded, at most AUDIOCPP_MAX_REF_TEXT characters). Throws in plain
 * words (BAD_REQUEST) when either is missing.
 */
export function readAudioCppVoice(wav: string): AudioCppVoice {
  const file = String(wav ?? '').trim();
  if (!path.win32.isAbsolute(file) || !/\.wav$/i.test(file)) throw coded('The voice reference must be the full path of a .wav file on this PC.', 'BAD_REQUEST');
  if (!isFile(file)) throw coded(`The voice reference was not found at ${file.slice(0, 260)}.`, 'BAD_REQUEST');
  const txt = transcriptOf(file);
  let raw: string;
  try {
    const st = fs.statSync(txt);
    if (!st.isFile()) throw new Error('not a file');
    if (st.size > 64 * 1024) throw coded(`The voice reference's transcript ${path.win32.basename(txt)} is larger than 64 KB; it should hold only what the recording says.`, 'BAD_REQUEST');
    raw = fs.readFileSync(txt, 'utf8');
  } catch (error) {
    if ((error as { code?: string }).code === 'BAD_REQUEST') throw error;
    throw coded(`The voice reference has no transcript beside it: ${path.win32.basename(txt)} should hold the words ${path.win32.basename(file)} says.`, 'BAD_REQUEST');
  }
  // eslint-disable-next-line no-control-regex -- a transcript is plain words: control characters are folded away
  const text = raw.replace(/^\uFEFF/, '').replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim().slice(0, AUDIOCPP_MAX_REF_TEXT);
  if (!text) throw coded(`The voice reference's transcript ${path.win32.basename(txt)} is empty.`, 'BAD_REQUEST');
  return { path: file, text };
}

/** The voice references in a folder: each .wav with a .txt of the same name beside it, by name, at most MAX_VOICES. Never
 * throws: a folder that cannot be read lists none. */
export function listAudioCppVoices(folder: string): SpeechVoice[] {
  const dir = String(folder ?? '').trim();
  if (!dir || !path.win32.isAbsolute(dir)) return [];
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return []; }
  const lower = new Set(names.map((n) => n.toLowerCase()));
  return names.filter((n) => /\.wav$/i.test(n) && lower.has(n.replace(/\.wav$/i, '.txt').toLowerCase())).sort((a, b) => a.localeCompare(b)).slice(0, MAX_VOICES)
    .map((n) => { const full = path.win32.join(dir, n); return { id: full, name: voiceRefName(full), engine: 'audiocpp' as const, source: 'owner' as const, description: n }; });
}

export interface AudioCppEngineOptions {
  /** The server's address: http://127.0.0.1:<port>, from the host's lease. Anything else is refused. */
  url: string;
  /** The voice reference, read (readAudioCppVoice); none speaks with the model's own voice. */
  voice?: AudioCppVoice;
  /** The folder whose voice references are listed for the picker: the chosen reference's own folder. */
  voicesFolder?: string;
}

/** The request members audio.cpp takes beyond the common ones. */
export function audioCppRequestExtra(voice?: AudioCppVoice): Record<string, unknown> {
  return { stream_format: 'audio', ...(voice ? { voice_ref: { type: 'path', path: voice.path }, reference_text: voice.text } : {}) };
}

export class AudioCppEngine implements SpeechEngine {
  readonly id = 'audiocpp' as const;
  readonly cues = 'none' as const;
  private readonly client: OpenAiCompatibleEngine;

  constructor(private readonly o: AudioCppEngineOptions) {
    this.client = new OpenAiCompatibleEngine({ url: o.url, model: AUDIOCPP_MODEL_ID, sampleRate: AUDIOCPP_RATE, what: WHAT, extra: audioCppRequestExtra(o.voice), healthPaths: ['/health'] });
  }

  /** Null when the server answers /health (it does before the model is loaded: the first piece loads it). */
  health(): Promise<string | null> { return this.client.health(); }

  /** The voice references beside the chosen one; the server itself lists no voices. */
  async voices(): Promise<SpeechVoice[]> {
    const folder = this.o.voicesFolder ?? (this.o.voice ? path.win32.dirname(this.o.voice.path) : '');
    return listAudioCppVoices(folder);
  }

  speak(p: SpeechRequest, chunk: SpeechChunk, signal: AbortSignal): Promise<SpeechResult> {
    // the voice is the engine's (its reference goes in every request); the request's own voice name means nothing here
    return this.client.speak({ ...p, voice: '' }, chunk, signal);
  }
}

// ---------------------------------------------------------------- what the host checks and writes

/** Why these settings cannot be started, in plain words, or null: the folder holds audiocpp_server.exe, the package is a
 * .gguf that is there, and a voice reference (when one is chosen) has its transcript. Reads only. */
export function audioCppProblem(s: Pick<AudioCppSettings, 'folder' | 'model' | 'voiceRef'>): string | null {
  const folder = String(s?.folder ?? '').trim(), model = String(s?.model ?? '').trim(), ref = String(s?.voiceRef ?? '').trim();
  if (!folder) return 'Choose the audio.cpp program folder: the folder that holds audiocpp_server.exe.';
  if (!path.win32.isAbsolute(folder)) return 'The audio.cpp program folder must be a full path on this PC.';
  if (!isFile(path.win32.join(folder, AUDIOCPP_SERVER))) return `${AUDIOCPP_SERVER} was not found in ${folder.slice(0, 260)}. Choose the folder of an unpacked audio.cpp release.`;
  if (!model) return 'Choose audio.cpp\'s Drama 3 package (a .gguf file made for audio.cpp; speech.cpp\'s Drama 3 file does not load in it).';
  if (!path.win32.isAbsolute(model) || !/\.gguf$/i.test(model)) return 'The audio.cpp Drama 3 package must be the full path of a .gguf file on this PC.';
  if (!isFile(model)) return `The audio.cpp Drama 3 package was not found at ${model.slice(0, 260)}.`;
  if (ref) { try { readAudioCppVoice(ref); } catch (error) { return (error as Error).message; } }
  return null;
}

/** The config file the host writes for one start (`audiocpp_server.exe --config <file>`): loopback only, the CUDA backend,
 * the model loaded on the first request (the host's load step), one model, kept loaded longer than any keep-warm
 * (AUDIOCPP_IDLE_UNLOAD_MS), no web page, and Drama 3 with the
 * memory options Settings choose from the allow-list (the experts never pinned in RAM). */
export function audioCppConfig(o: { port: number; model: string; options: Pick<AudioCppSettings, 'diskExperts' | 'expertCache' | 'contextLength'> }): Record<string, unknown> {
  return {
    host: '127.0.0.1', port: o.port, backend: 'cuda', threads: 8, lazy_load: true, max_loaded_models: 1, idle_unload_ms: AUDIOCPP_IDLE_UNLOAD_MS, ui: false,
    models: [{
      id: AUDIOCPP_MODEL_ID, family: 'fish_drama3', path: o.model, task: 'tts', mode: 'streaming',
      session_options: {
        moe_disk_experts: o.options.diskExperts, moe_pin_experts: false, moe_cpu_expert_layers: 0, moe_expert_cache_size: o.options.expertCache,
        'fish_drama3.perf_mode': 'cuda_perf', 'fish_drama3.context_length': o.options.contextLength,
      },
      default_request_options: { max_tokens: 1024, text_chunk_size: 300 },
    }],
  };
}
