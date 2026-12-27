import type { SpeechChunk, SpeechEngine, SpeechRequest, SpeechResult, SpeechVoice } from '../types.js';
import { coded } from '../../../lib/http.js';
import { SampleCarry, errorText, loopbackBase, reachText, speechRequest } from './loopback.js';

/**
 * The engine for any speech server on this PC that answers the common OpenAI speech request (2026-11-17, package B1):
 * POST /v1/audio/speech `{model, voice, input, response_format}`, streaming the answer's body as it comes. The app does
 * not start such a server; the owner runs it and names its loopback address in Settings.
 *
 * The sample rate travels with the audio and is never assumed:
 * - with a sample rate set in Settings (`sampleRate` > 0) it asks for `pcm`, and the answer's `X-Sample-Rate` header wins
 *   over the setting when the server sends one;
 * - with none set (0) it asks for `wav` and reads the rate from the WAVE header at the start of the body; the samples
 *   after the header stream on as they arrive (a streamed WAVE file's sizes are often left at 0 or the largest value).
 * Whatever was asked for, a body that starts with a WAVE header is read as one, and raw audio whose rate neither a header
 * nor the setting gives is refused in plain words. Only 16-bit mono is taken; anything else is refused, never guessed at.
 *
 * Delivery is not applied (`cues: 'none'`): the request has no common member for it. Voices: GET /v1/audio/voices where a
 * server has it (Kokoro-FastAPI's `{"voices": [...]}`), otherwise the voice named in Settings alone.
 */

export const OPENAI_SPEECH_REQUEST_LIMIT_MS = 60_000;
export const OPENAI_SPEECH_HEALTH_LIMIT_MS = 2_000;
/** A WAVE header longer than this before its samples is not a speech server's (it holds no more than a few chunks). */
const MAX_WAV_HEADER = 4096;

const WHAT = 'The speech server';

export interface OpenAiCompatibleEngineOptions {
  /** http://127.0.0.1:<port> (VoiceSettings.talk.speech.openaiCompatible.url). Anything else is refused. */
  url: string;
  /** The server's model id; left out of the request when empty. */
  model?: string;
  /** The voice asked for when a request names none; left out of the request when both are empty. */
  voice?: string;
  /** The rate of the raw audio the server sends, from Settings; 0 or left out asks for WAVE and reads it from the header. */
  sampleRate?: number;
  /** The server's name in what the owner reads (default "The speech server"; audio.cpp's engine names its own). */
  what?: string;
  /** Members added to every speech request, after the common ones (audio.cpp's `stream_format`, `voice_ref`,
   * `reference_text`, 2026-11-23). None by default, so the request is exactly the common one. */
  extra?: Record<string, unknown>;
  /** The health routes tried in order (default /health, then /v1/models). */
  healthPaths?: readonly string[];
}

/** What a WAVE header says, once enough of the body has arrived to read it. */
type WavHead = { rate: number; dataOffset: number; dataBytes: number | null } | { problem: string } | null;

/** Reads a WAVE header at the start of `buf`: null while more bytes are needed. */
export function readWavHeader(buf: Buffer): WavHead {
  if (buf.length < 12) return null;
  if (buf.toString('latin1', 0, 4) !== 'RIFF' || buf.toString('latin1', 8, 12) !== 'WAVE') return { problem: 'not a WAVE file' };
  let o = 12, rate = 0;
  while (o + 8 <= buf.length) {
    const id = buf.toString('latin1', o, o + 4), size = buf.readUInt32LE(o + 4);
    if (id === 'fmt ') {
      if (o + 8 + 16 > buf.length) return null;
      const format = buf.readUInt16LE(o + 8), channels = buf.readUInt16LE(o + 10), bits = buf.readUInt16LE(o + 22);
      rate = buf.readUInt32LE(o + 12);
      if ((format !== 1 && format !== 0xfffe) || bits !== 16 || channels !== 1) return { problem: `it sent ${bits}-bit ${channels === 1 ? 'mono' : `${channels}-channel`} audio${format === 3 ? ' in floating point' : ''}; only 16-bit mono PCM is used` };
      if (rate < 8000 || rate > 192000) return { problem: `its WAVE header gives a sample rate of ${rate}` };
    } else if (id === 'data') {
      if (!rate) return { problem: 'its WAVE header has no format before the samples' };
      return { rate, dataOffset: o + 8, dataBytes: size === 0 || size === 0xffffffff ? null : size };
    }
    o += 8 + size + (size % 2);
    if (o > MAX_WAV_HEADER) return { problem: 'its WAVE header is too long' };
  }
  return buf.length > MAX_WAV_HEADER ? { problem: 'its WAVE header is too long' } : null;
}

const validRate = (n: unknown) => Number.isInteger(n) && (n as number) >= 8000 && (n as number) <= 192000;

export class OpenAiCompatibleEngine implements SpeechEngine {
  readonly id = 'openai-compatible' as const;
  readonly cues = 'none' as const;
  private readonly base: string;
  private readonly model: string;
  private readonly voice: string;
  private readonly sampleRate: number;
  private readonly what: string;
  private readonly extra: Record<string, unknown>;
  private readonly healthPaths: readonly string[];

  constructor(o: OpenAiCompatibleEngineOptions) {
    this.what = o.what ?? WHAT;
    this.base = loopbackBase(o.url, this.what);
    this.model = o.model?.trim() ?? '';
    this.voice = o.voice?.trim() ?? '';
    this.sampleRate = validRate(o.sampleRate) ? (o.sampleRate as number) : 0;
    this.extra = { ...(o.extra ?? {}) };
    this.healthPaths = o.healthPaths?.length ? [...o.healthPaths] : ['/health', '/v1/models'];
  }

  /** Null when the server answers /health, or /v1/models where it has no /health. */
  async health(): Promise<string | null> {
    let last = '';
    for (const p of this.healthPaths) {
      let res: Response;
      try { res = await speechRequest(this.base, p, { limitMs: OPENAI_SPEECH_HEALTH_LIMIT_MS }); } catch (e) { return reachText(e, this.what, this.base, OPENAI_SPEECH_HEALTH_LIMIT_MS); }
      if (res.ok) { await res.body?.cancel().catch(() => {}); return null; }
      last = await errorText(res);
    }
    return `${this.what} at ${this.base} answers, but not as ready (${last}).`;
  }

  async voices(): Promise<SpeechVoice[]> {
    const own = (id: string): SpeechVoice => ({ id, name: id, engine: 'openai-compatible', source: 'engine' });
    const configured = this.voice ? [own(this.voice)] : [];
    let res: Response;
    try { res = await speechRequest(this.base, '/v1/audio/voices', { limitMs: OPENAI_SPEECH_HEALTH_LIMIT_MS }); } catch (e) { throw coded(reachText(e, this.what, this.base, OPENAI_SPEECH_HEALTH_LIMIT_MS), 'UNAVAILABLE'); }
    if (!res.ok) { await res.body?.cancel().catch(() => {}); return configured; }
    const j = (await res.json().catch(() => null)) as unknown;
    const list = Array.isArray(j) ? j : Array.isArray((j as { voices?: unknown })?.voices) ? (j as { voices: unknown[] }).voices : Array.isArray((j as { data?: unknown })?.data) ? (j as { data: unknown[] }).data : [];
    const out: SpeechVoice[] = [];
    for (const v of list.slice(0, 500)) {
      const id = typeof v === 'string' ? v : typeof (v as { id?: unknown })?.id === 'string' ? (v as { id: string }).id : typeof (v as { name?: unknown })?.name === 'string' ? (v as { name: string }).name : '';
      if (!id || out.some((x) => x.id === id)) continue;
      const name = typeof (v as { name?: unknown })?.name === 'string' ? (v as { name: string }).name : id;
      out.push({ ...own(id), name });
    }
    return out.length ? out : configured;
  }

  async speak(p: SpeechRequest, chunk: SpeechChunk, signal: AbortSignal): Promise<SpeechResult> {
    const voice = p.voice?.trim() || this.voice;
    const body = { ...(this.model ? { model: this.model } : {}), ...(voice ? { voice } : {}), input: p.text.trim(), response_format: this.sampleRate ? 'pcm' : 'wav', ...this.extra };
    let rate = this.sampleRate, samples = 0;
    if (signal.aborted) return { samples, rate, aborted: true };
    let res: Response;
    try { res = await speechRequest(this.base, '/v1/audio/speech', { method: 'POST', json: body, signal, limitMs: OPENAI_SPEECH_REQUEST_LIMIT_MS }); }
    catch (e) {
      if (signal.aborted) return { samples, rate, aborted: true };
      throw coded(reachText(e, this.what, this.base, OPENAI_SPEECH_REQUEST_LIMIT_MS), 'UNAVAILABLE');
    }
    if (!res.ok) {
      if (signal.aborted) return { samples, rate, aborted: true };
      throw coded(`${this.what} refused the speech request (${await errorText(res)}).`, 'UNAVAILABLE');
    }
    const headerRate = Number(res.headers.get('x-sample-rate'));
    if (validRate(headerRate)) rate = headerRate;
    const carry = new SampleCarry();
    // Until the start of the body is known: is it a WAVE file (then its header gives the rate) or raw samples?
    let head: Buffer | null = Buffer.alloc(0), left: number | null = null;
    const refuse = (why: string) => coded(`${this.what}'s audio cannot be played: ${why}.`, 'UNAVAILABLE');
    const send = (bytes: Buffer) => {
      if (left !== null) { if (left <= 0) return; if (bytes.length > left) bytes = bytes.subarray(0, left); left -= bytes.length; }
      const buf = carry.take(bytes);
      if (!buf.length || signal.aborted) return;
      samples += buf.length / 2;
      chunk(buf, rate);
    };
    const begin = (final: boolean): boolean => { // true once the start is settled and `head` has been passed on
      const h = head!;
      if (h.length >= 4 && h.toString('latin1', 0, 4) === 'RIFF') {
        const w = readWavHeader(h);
        if (w === null) { if (final) throw refuse('its WAVE header ended early'); return false; }
        if ('problem' in w) throw refuse(w.problem);
        rate = w.rate; left = w.dataBytes; head = null;
        send(h.subarray(w.dataOffset));
        return true;
      }
      if (h.length < 4 && !final) return false;
      if (!rate) throw refuse('it sent raw audio without saying its sample rate; set the sample rate in Settings, or leave it at 0 so a WAVE file is asked for');
      head = null;
      send(h);
      return true;
    };
    try {
      for await (const part of (res.body ?? []) as unknown as AsyncIterable<Uint8Array>) {
        if (signal.aborted) break;
        const bytes = Buffer.from(part);
        if (head) { head = Buffer.concat([head, bytes]); begin(false); continue; }
        send(bytes);
      }
      if (!signal.aborted && head && head.length) begin(true);
    } catch (e) {
      if (signal.aborted) return { samples, rate, aborted: true };
      if ((e as { code?: string })?.code === 'UNAVAILABLE') { await res.body?.cancel().catch(() => {}); throw e; }
      throw coded(`${this.what} stopped in the middle of a piece (${(e as { name?: string })?.name === 'TimeoutError' ? `over ${OPENAI_SPEECH_REQUEST_LIMIT_MS / 1000} s` : 'the stream broke off'}).`, 'UNAVAILABLE');
    }
    if (signal.aborted) { await res.body?.cancel().catch(() => {}); return { samples, rate, aborted: true }; }
    return { samples, rate, aborted: false };
  }
}
