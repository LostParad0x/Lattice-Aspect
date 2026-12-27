import http from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createSpeechEngine, misfireLine, speechEngineProblem } from '../voice/talk/speech/factory.js';
import { GUARD_EXTRA_MS, GUARD_MS_PER_WORD, GUARD_QUIET_CUE_MS, GUARD_SILENCE_MS, SpeechGuard, quietCues, spokenWords, type GuardMisfire } from '../voice/talk/speech/guard.js';
import { loopbackProblem } from '../voice/talk/speech/loopback.js';
import { OpenAiCompatibleEngine, readWavHeader } from '../voice/talk/speech/openai-compatible.js';
import { SPEECHCPP_MAX_SENT_INSTRUCTIONS, SpeechCppEngine, speechCppCueStyle, speechCppInput, speechCppInstructions, speechCppRequestVoice, speechCppVoiceName } from '../voice/talk/speech/speechcpp.js';
import { speechCppVoiceName as hostVoiceName } from '../voice/talk/speech/host.js';
import type { SpeechChunk, SpeechEngine, SpeechRequest, SpeechResult } from '../voice/talk/types.js';
import { DEFAULT_VOICE_TALK, type TalkSpeechSettings } from '../../shared/voice.js';

/**
 * Voice talk's speech engines and the misfire guard (2026-11-17; qa/voice-proof/BUILD-PLAN.md, package B1). A stand-in
 * speech server, started here on an ephemeral port of 127.0.0.1, answers in each engine's format with synthetic PCM; no
 * test reaches a real speech server or anything beyond loopback. The guard is driven by a scripted engine whose audio is
 * made of tones and near-silence of known lengths, so each threshold is exercised exactly.
 */

// ---------------------------------------------------------------- synthetic audio

const tone = (ms: number, rate: number, amp = 6000) => {
  const n = Math.round(rate * ms / 1000), b = Buffer.alloc(n * 2);
  for (let i = 0; i < n; i++) b.writeInt16LE(Math.round(amp * Math.sin(2 * Math.PI * 220 * i / rate)), i * 2);
  return b;
};
const quiet = (ms: number, rate: number) => tone(ms, rate, 40); // RMS about 28: far under the near-silence level
const wavHeader = (rate: number, opts: { channels?: number; bits?: number; dataBytes?: number } = {}) => {
  const channels = opts.channels ?? 1, bits = opts.bits ?? 16, h = Buffer.alloc(44);
  h.write('RIFF', 0, 'latin1'); h.writeUInt32LE(0xffffffff, 4); h.write('WAVE', 8, 'latin1'); h.write('fmt ', 12, 'latin1');
  h.writeUInt32LE(16, 16); h.writeUInt16LE(1, 20); h.writeUInt16LE(channels, 22); h.writeUInt32LE(rate, 24);
  h.writeUInt32LE(rate * channels * bits / 8, 28); h.writeUInt16LE(channels * bits / 8, 32); h.writeUInt16LE(bits, 34);
  h.write('data', 36, 'latin1'); h.writeUInt32LE(opts.dataBytes ?? 0xffffffff, 40);
  return h;
};
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));

// ---------------------------------------------------------------- the stand-in speech server

type Handler = (req: http.IncomingMessage, res: http.ServerResponse, body: string) => void | Promise<void>;
interface Seen { method: string; url: string; body: string; closedEarly: Promise<boolean> }
let server: http.Server, base = '', handler: Handler, seen: Seen[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (d) => { body += d; });
    req.on('end', () => {
      // the client went away before the answer was finished: the request was stopped
      const closedEarly = new Promise<boolean>((resolve) => res.on('close', () => resolve(!res.writableFinished)));
      seen.push({ method: req.method!, url: req.url!, body, closedEarly });
      Promise.resolve(handler(req, res, body)).catch(() => { try { res.destroy(); } catch { /* gone */ } });
    });
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
afterAll(async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); });
beforeEach(() => { seen = []; handler = (_q, res) => { res.writeHead(404).end(); }; });

/** Streams `parts` with a short gap between them, as a speech server sends audio while it makes it. */
async function stream(res: http.ServerResponse, headers: Record<string, string>, parts: Buffer[], gapMs = 3) {
  res.writeHead(200, headers);
  for (const p of parts) { if (res.destroyed) return; res.write(p); await pause(gapMs); }
  res.end();
}
const json = (res: http.ServerResponse, status: number, value: unknown) => { res.writeHead(status, { 'Content-Type': 'application/json' }).end(JSON.stringify(value)); };

function collect() {
  const chunks: { bytes: number; rate: number }[] = [];
  const pcm: Buffer[] = [];
  const chunk: SpeechChunk = (b, rate) => { chunks.push({ bytes: b.length, rate }); pcm.push(Buffer.from(b)); };
  return { chunks, chunk, pcm: () => Buffer.concat(pcm) };
}
const signal = () => new AbortController().signal;

// ---------------------------------------------------------------- speech.cpp

describe('the speech.cpp engine', () => {
  it('streams PCM in chunks at the rate the server gives, with the delivery as an inline cue and the voice by name', async () => {
    const audio = tone(600, 44100);
    // pieces of odd lengths: a sample split across two pieces is joined, never cut
    handler = (_q, res) => stream(res, { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '44100', 'X-Speech-Seed': '42' }, [audio.subarray(0, 4001), audio.subarray(4001, 20000), audio.subarray(20000, 37001), audio.subarray(37001)]);
    const engine = new SpeechCppEngine({ url: base, voice: speechCppVoiceName('C:\\Voices\\warm-woman.voice.gguf') });
    expect([engine.id, engine.cues]).toEqual(['speechcpp', 'inline']);
    const got = collect();
    const r = await engine.speak({ text: 'Hey (laugh) good timing.', delivery: '[Warm, amused.]', voice: '', seed: 42 }, got.chunk, signal());
    expect(r).toEqual({ samples: audio.length / 2, rate: 44100, aborted: false });
    expect(got.chunks.length).toBeGreaterThan(1);
    expect(got.chunks.every((c) => c.rate === 44100 && c.bytes % 2 === 0)).toBe(true);
    expect(got.pcm().equals(audio)).toBe(true);
    expect(seen[0]).toMatchObject({ method: 'POST', url: '/v1/audio/speech' });
    expect(JSON.parse(seen[0].body)).toEqual({ input: '[warm, amused] Hey [laughs] good timing.', voice: 'warm-woman', response_format: 'pcm', seed: 42 });
  });

  it('asks for the request\'s own voice over the configured one, `none` when neither names one, and leaves a bad seed out', async () => {
    handler = (_q, res) => stream(res, { 'X-Sample-Rate': '44100' }, [tone(40, 44100)]);
    await new SpeechCppEngine({ url: base, voice: 'warm-woman' }).speak({ text: 'Hi.', voice: 'breeze' }, collect().chunk, signal());
    await new SpeechCppEngine({ url: base }).speak({ text: 'Hi.', voice: '', seed: -3 }, collect().chunk, signal());
    expect(seen.map((s) => JSON.parse(s.body))).toEqual([{ input: 'Hi.', voice: 'breeze', response_format: 'pcm' }, { input: 'Hi.', voice: 'none', response_format: 'pcm' }]);
  });

  it('sends the variation as Drama 3\'s temperature when Settings set one, and none at all when they do not (2026-11-18)', async () => {
    handler = (_q, res) => stream(res, { 'X-Sample-Rate': '44100' }, [tone(40, 44100)]);
    await new SpeechCppEngine({ url: base, temperature: 0.6 }).speak({ text: 'Hi.', voice: '', seed: 7 }, collect().chunk, signal());
    // 0 (Settings untouched), left out, or anything not above 0: the server's own (1) applies, as before the setting
    for (const temperature of [0, undefined, -1, Number.NaN]) await new SpeechCppEngine({ url: base, ...(temperature === undefined ? {} : { temperature }) }).speak({ text: 'Hi.', voice: '' }, collect().chunk, signal());
    expect(seen.map((s) => JSON.parse(s.body))).toEqual([
      { input: 'Hi.', voice: 'none', response_format: 'pcm', seed: 7, temperature: 0.6 },
      ...Array.from({ length: 4 }, () => ({ input: 'Hi.', voice: 'none', response_format: 'pcm' })),
    ]);
    // through Settings: the factory hands the saved variation to the engine (Settings' `speechcpp` as saved)
    const built = createSpeechEngine({ ...structuredClone(DEFAULT_VOICE_TALK.speech), speechcpp: { ...DEFAULT_VOICE_TALK.speech.speechcpp, url: base, temperature: 0.45 } }, { guard: false });
    await built.speak({ text: 'Hi.', voice: '' }, collect().chunk, signal());
    expect(JSON.parse(seen.at(-1)!.body)).toMatchObject({ temperature: 0.45 });
  });

  // ---------------------------------------------------------------- a model with built-in speakers (2026-11-18)

  const HOW = 'Speak in a warm, relaxed, natural conversational tone, like talking to a friend.';
  const cppSettings = (over: Partial<typeof DEFAULT_VOICE_TALK.speech.speechcpp>) => ({ ...structuredClone(DEFAULT_VOICE_TALK.speech), speechcpp: { ...DEFAULT_VOICE_TALK.speech.speechcpp, url: base, ...over } });

  it('Qwen3-TTS through Settings: the speaker as `voice`, `language` and `instructions`, the text plain, the audio at the 24 kHz the server says', async () => {
    const audio = tone(300, 24000);
    handler = (_q, res) => stream(res, { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' }, [audio.subarray(0, 3001), audio.subarray(3001)]);
    const engine = createSpeechEngine(cppSettings({ speaker: 'sohee', language: 'en', instructions: HOW }), { guard: false });
    expect(engine.cues).toBe('instructions');
    const got = collect();
    const r = await engine.speak({ text: 'Hey Robin, two agents finished.', delivery: 'Warm and pleased, relaxed pace.', voice: '' }, got.chunk, signal());
    expect(r).toEqual({ samples: audio.length / 2, rate: 24000, aborted: false });
    expect(got.chunks.every((c) => c.rate === 24000 && c.bytes % 2 === 0)).toBe(true);
    expect(got.pcm().equals(audio)).toBe(true);
    // the brain's delivery goes after the owner's instruction, never into the text
    expect(JSON.parse(seen[0].body)).toEqual({ input: 'Hey Robin, two agents finished.', voice: 'sohee', response_format: 'pcm', language: 'en', instructions: `${HOW} For this reply: Warm and pleased, relaxed pace.` });
    // no delivery for a request (the acknowledgement made with none): the instruction alone
    await engine.speak({ text: 'On it.', voice: '' }, collect().chunk, signal());
    expect(JSON.parse(seen[1].body)).toMatchObject({ voice: 'sohee', instructions: HOW });
  });

  it('a speaker with no "How to speak": no instructions member at all (Qwen3-TTS 0.6B refuses it), no cue made from the delivery, the text as the mouth gave it', async () => {
    handler = (_q, res) => stream(res, { 'X-Sample-Rate': '24000' }, [tone(40, 24000)]);
    const engine = createSpeechEngine(cppSettings({ speaker: 'ryan' }), { guard: false });
    expect(engine.cues).toBe('none');
    await engine.speak({ text: 'Hi (laugh) there.', delivery: 'amused', voice: '' }, collect().chunk, signal());
    expect(JSON.parse(seen[0].body)).toEqual({ input: 'Hi (laugh) there.', voice: 'ryan', response_format: 'pcm' });
  });

  it('a voice file wins over a speaker and keeps Drama 3\'s inline cues exactly as before; nothing set keeps `none`', async () => {
    handler = (_q, res) => stream(res, { 'X-Sample-Rate': '44100' }, [tone(40, 44100)]);
    const file = createSpeechEngine(cppSettings({ voiceFile: 'C:\\Voices\\warm-woman.voice.gguf', speaker: 'sohee' }), { guard: false });
    expect(file.cues).toBe('inline');
    await file.speak({ text: 'Hey.', delivery: 'warm', voice: '' }, collect().chunk, signal());
    const plain = createSpeechEngine(cppSettings({}), { guard: false });
    expect(plain.cues).toBe('inline');
    await plain.speak({ text: 'Hey.', voice: '' }, collect().chunk, signal());
    expect(seen.map((s) => JSON.parse(s.body))).toEqual([{ input: '[warm] Hey.', voice: 'warm-woman', response_format: 'pcm' }, { input: 'Hey.', voice: 'none', response_format: 'pcm' }]);
    expect(speechCppRequestVoice({ voiceFile: '', speaker: '' })).toBe('none');
    expect(speechCppRequestVoice({ voiceFile: '', speaker: ' sohee ' })).toBe('sohee');
    expect(speechCppRequestVoice({ voiceFile: 'C:\\V\\Breeze.voice.gguf', speaker: 'sohee' })).toBe('breeze');
    expect(speechCppCueStyle({ voiceFile: '', speaker: 'sohee', instructions: '  ' })).toBe('none');
    expect(speechCppInstructions('Be warm', 'calm.')).toBe('Be warm. For this reply: calm.');
    expect(speechCppInstructions('x'.repeat(400), 'y'.repeat(200)).length).toBe(SPEECHCPP_MAX_SENT_INSTRUCTIONS);
  });

  it('the abort stops the request at once: the server sees the client go, and nothing comes through after it', async () => {
    handler = async (_q, res) => { // streams until the client goes away, for 5 s at most
      res.writeHead(200, { 'X-Sample-Rate': '44100' });
      for (let i = 0; i < 250 && !res.destroyed; i++) { res.write(tone(20, 44100)); await pause(20); }
      res.end();
    };
    const ac = new AbortController();
    let after = 0;
    const r = await new SpeechCppEngine({ url: base }).speak({ text: 'A long one.', voice: 'none' }, () => { if (ac.signal.aborted) after++; else ac.abort(); }, ac.signal);
    expect(r.aborted).toBe(true);
    expect(after).toBe(0);
    expect(await seen[0].closedEarly).toBe(true);
    // aborted before it starts: no request at all
    seen = [];
    const done = await new SpeechCppEngine({ url: base }).speak({ text: 'x', voice: 'none' }, () => { throw new Error('no audio expected'); }, AbortSignal.abort());
    expect([done.aborted, seen.length]).toEqual([true, 0]);
  });

  it('health: null when /health answers, plain words when it is loading or nothing answers', async () => {
    handler = (q, res) => (q.url === '/health' ? json(res, 200, { status: 'ok' }) : res.writeHead(404).end());
    expect(await new SpeechCppEngine({ url: base }).health()).toBeNull();
    handler = (_q, res) => json(res, 503, { error: { message: 'the model is loading', code: 'model_loading' } });
    expect(await new SpeechCppEngine({ url: base }).health()).toMatch(/^The speech\.cpp server at http:\/\/127\.0\.0\.1:\d+ is not ready \(HTTP 503: the model is loading\)\.$/);
    const gone = await closedPort();
    expect(await new SpeechCppEngine({ url: gone }).health()).toBe(`The speech.cpp server is not answering at ${gone}.`);
  });

  it('voices: the synthesis model\'s voices from /v1/models, the added ones marked as the owner\'s', async () => {
    handler = (q, res) => json(res, 200, { object: 'list', data: [
      { id: 'parakeet', object: 'model', speech: { task: 'recognition' } },
      { id: 'drama-3', object: 'model', defaults: {}, speech: { task: 'synthesis', sample_rate: 44100, voices: [
        { name: 'none', language: '', gender: '', description: "speaks every speaker of the text in a voice of the model's choosing" },
        { name: 'warm-woman', language: '', gender: '', description: 'speaker 0' },
        { name: 'cast', description: 'speakers 0 and 1' },
        { name: '' },
      ] } },
    ] });
    expect(await new SpeechCppEngine({ url: base }).voices()).toEqual([
      { id: 'none', name: 'none', engine: 'speechcpp', source: 'engine', description: "speaks every speaker of the text in a voice of the model's choosing" },
      { id: 'warm-woman', name: 'warm-woman', engine: 'speechcpp', source: 'owner', description: 'speaker 0' },
      { id: 'cast', name: 'cast', engine: 'speechcpp', source: 'owner', description: 'speakers 0 and 1' },
    ]);
    expect(seen[0].url).toBe('/v1/models');
  });

  it('a server error becomes a plain message with the server\'s own words', async () => {
    handler = (_q, res) => json(res, 400, { error: { message: 'voice "nobody" is not one of the model\'s voices', type: 'invalid_request_error', param: 'voice', code: 'unsupported_value' } });
    await expect(new SpeechCppEngine({ url: base }).speak({ text: 'Hi.', voice: 'nobody' }, collect().chunk, signal()))
      .rejects.toMatchObject({ code: 'UNAVAILABLE', message: 'The speech.cpp server refused the speech request (HTTP 400: voice "nobody" is not one of the model\'s voices).' });
    handler = (_q, res) => json(res, 503, { error: { message: 'loading' } });
    await expect(new SpeechCppEngine({ url: base }).speak({ text: 'Hi.', voice: 'none' }, collect().chunk, signal())).rejects.toThrow('still loading its model');
    const gone = await closedPort();
    await expect(new SpeechCppEngine({ url: gone }).speak({ text: 'Hi.', voice: 'none' }, collect().chunk, signal())).rejects.toThrow(`The speech.cpp server is not answering at ${gone}.`);
  });

  it('the voice name for a voice file, and the input sent for a piece', () => {
    expect(speechCppVoiceName('C:\\Temp\\aos-voice-proof\\drama3\\voices\\warm-woman.voice.gguf')).toBe('warm-woman');
    // one name for one file, the host's and the engine's (package G2 removed the host's differing copy)
    expect(speechCppVoiceName('D:/Voices/My Voice (2).gguf')).toBe('my-voice-2');
    expect(speechCppVoiceName('C:\\Voices\\none.voice.gguf')).toBe('voice');
    expect(speechCppVoiceName('C:\\Voices\\heart-clear-ref.wav')).toBe('heart-clear');
    expect(speechCppVoiceName('')).toBe('none');
    expect(hostVoiceName).toBe(speechCppVoiceName);
    expect(speechCppInput('So (sighs) that happened.', '')).toBe('So [sighs] that happened.');
    expect(speechCppInput('Okay.', 'Concerned but calm, slower pace, and a little bit puzzled by the whole thing, honestly, really quite a lot.')).toBe('[concerned but calm, slower pace, and a little bit puzzled by the whole thing, honestly] Okay.');
  });

  it('V7 proof (2026-11-27): every sentence of a multi-sentence reply names the exact same voice on both speech.cpp and audio.cpp', async () => {
    const fsMod = await import('node:fs');
    const osMod = await import('node:os');
    const pathMod = await import('node:path');
    const { Mouth } = await import('../voice/talk/mouth.js');
    const tmpDir = fsMod.mkdtempSync(pathMod.join(osMod.tmpdir(), 'aos-v7-voice-'));
    try {
      const wav = pathMod.join(tmpDir, 'heart-clear-ref.wav');
      const txt = pathMod.join(tmpDir, 'heart-clear-ref.txt');
      fsMod.writeFileSync(wav, 'RIFF fake wav');
      fsMod.writeFileSync(txt, 'Hello from Heart.');

      // 1. speech.cpp with chosen starter voice: every sentence request sends voice: "heart-clear"
      handler = (_q, res) => stream(res, { 'X-Sample-Rate': '44100' }, [tone(60, 44100)]);
      const spEngine = createSpeechEngine(cppSettings({ voiceFile: wav }), { guard: false });
      const spMouth = new Mouth({ engine: spEngine, voice: speechCppVoiceName(wav), scrub: (x) => x, out: { audio: () => undefined, delivery: () => undefined, error: (e) => { throw new Error(e); }, speaking: () => undefined } });
      const r1 = spMouth.reply('l1');
      r1.text('First sentence arrives cleanly. Second sentence keeps going. Third sentence finishes the thought.');
      r1.end();
      await r1.done;
      const spBodies = seen.map((s) => JSON.parse(s.body) as { voice?: string; input?: string });
      expect(spBodies.length).toBe(3);
      expect(spBodies.map((b) => b.voice)).toEqual(['heart-clear', 'heart-clear', 'heart-clear']);

      // 2. audio.cpp with the exact same chosen voice reference: every sentence request sends the exact same voice_ref + reference_text
      seen = [];
      const auSettings = { ...structuredClone(DEFAULT_VOICE_TALK.speech), engine: 'audiocpp' as const, audiocpp: { ...DEFAULT_VOICE_TALK.speech.audiocpp, folder: tmpDir, model: pathMod.join(tmpDir, 'drama.gguf'), voiceRef: wav } };
      fsMod.writeFileSync(pathMod.join(tmpDir, 'audiocpp_server.exe'), 'MZ');
      fsMod.writeFileSync(auSettings.audiocpp.model, 'GGUF');
      const auEngine = createSpeechEngine(auSettings, { guard: false, at: { url: base } });
      const auMouth = new Mouth({ engine: auEngine, voice: '', scrub: (x) => x, out: { audio: () => undefined, delivery: () => undefined, error: (e) => { throw new Error(e); }, speaking: () => undefined } });
      const r2 = auMouth.reply('l2');
      r2.text('First sentence on CUDA. Second sentence holds steady. Third sentence ends the reply.');
      r2.end();
      await r2.done;
      const auBodies = seen.map((s) => JSON.parse(s.body) as { voice_ref?: { type: string; path: string }; reference_text?: string });
      expect(auBodies.length).toBe(3);
      for (const b of auBodies) {
        expect(b.voice_ref).toEqual({ type: 'path', path: wav });
        expect(b.reference_text).toBe('Hello from Heart.');
      }
    } finally {
      fsMod.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});

// ---------------------------------------------------------------- an OpenAI-compatible server

describe('the OpenAI-compatible engine', () => {
  it('with no rate set it asks for WAVE, reads the rate from the header (split across pieces) and streams the samples after it', async () => {
    const audio = tone(500, 24000), file = Buffer.concat([wavHeader(24000), audio]);
    handler = (_q, res) => stream(res, { 'Content-Type': 'audio/wav' }, [file.subarray(0, 7), file.subarray(7, 30), file.subarray(30, 5001), file.subarray(5001, 12000), file.subarray(12000)]);
    const engine = new OpenAiCompatibleEngine({ url: base, model: 'kokoro', voice: 'af_heart' });
    expect([engine.id, engine.cues]).toEqual(['openai-compatible', 'none']);
    const got = collect();
    const r = await engine.speak({ text: '  Hello there.  ', delivery: 'warm', voice: '' }, got.chunk, signal());
    expect(r).toEqual({ samples: audio.length / 2, rate: 24000, aborted: false });
    expect(got.chunks.length).toBeGreaterThan(1);
    expect(got.chunks.every((c) => c.rate === 24000)).toBe(true);
    expect(got.pcm().equals(audio)).toBe(true);
    // the delivery is not sent: the common request has no member for it
    expect(JSON.parse(seen[0].body)).toEqual({ model: 'kokoro', voice: 'af_heart', input: 'Hello there.', response_format: 'wav' });
  });

  it('a WAVE file with real sizes stops at the end of its samples', async () => {
    const audio = tone(100, 16000), file = Buffer.concat([wavHeader(16000, { dataBytes: audio.length }), audio, Buffer.from('LIST\u0004\u0000\u0000\u0000abcd', 'latin1')]);
    handler = (_q, res) => stream(res, {}, [file]);
    const got = collect();
    expect(await new OpenAiCompatibleEngine({ url: base }).speak({ text: 'x', voice: '' }, got.chunk, signal())).toEqual({ samples: audio.length / 2, rate: 16000, aborted: false });
    expect(got.pcm().equals(audio)).toBe(true);
  });

  it('with a rate set it asks for PCM: the server\'s X-Sample-Rate wins, the setting is used when it says none', async () => {
    handler = (_q, res) => stream(res, {}, [tone(50, 22050), tone(50, 22050)]);
    const got = collect();
    expect((await new OpenAiCompatibleEngine({ url: base, sampleRate: 22050 }).speak({ text: 'x', voice: 'bm_george' }, got.chunk, signal())).rate).toBe(22050);
    expect(JSON.parse(seen[0].body)).toEqual({ voice: 'bm_george', input: 'x', response_format: 'pcm' });
    handler = (_q, res) => stream(res, { 'X-Sample-Rate': '16000' }, [tone(50, 16000)]);
    const got2 = collect();
    expect((await new OpenAiCompatibleEngine({ url: base, sampleRate: 22050 }).speak({ text: 'x', voice: '' }, got2.chunk, signal())).rate).toBe(16000);
    expect(got2.chunks.every((c) => c.rate === 16000)).toBe(true);
  });

  it('never assumes a rate: raw audio with none given is refused, and so is anything but 16-bit mono', async () => {
    handler = (_q, res) => stream(res, { 'Content-Type': 'audio/pcm' }, [tone(50, 24000)]);
    await expect(new OpenAiCompatibleEngine({ url: base }).speak({ text: 'x', voice: '' }, collect().chunk, signal()))
      .rejects.toMatchObject({ code: 'UNAVAILABLE', message: expect.stringContaining('raw audio without saying its sample rate') });
    handler = (_q, res) => stream(res, {}, [Buffer.concat([wavHeader(24000, { channels: 2 }), tone(50, 24000)])]);
    await expect(new OpenAiCompatibleEngine({ url: base }).speak({ text: 'x', voice: '' }, collect().chunk, signal())).rejects.toThrow('16-bit 2-channel audio; only 16-bit mono PCM is used');
    handler = (_q, res) => stream(res, {}, [wavHeader(24000).subarray(0, 30)]);
    await expect(new OpenAiCompatibleEngine({ url: base }).speak({ text: 'x', voice: '' }, collect().chunk, signal())).rejects.toThrow('WAVE header ended early');
    expect(readWavHeader(Buffer.concat([wavHeader(48000, { bits: 24 }), Buffer.alloc(6)]))).toEqual({ problem: 'it sent 24-bit mono audio; only 16-bit mono PCM is used' });
  });

  it('the abort stops the request and nothing comes through after it', async () => {
    handler = async (_q, res) => {
      res.writeHead(200, { 'X-Sample-Rate': '24000' });
      for (let i = 0; i < 250 && !res.destroyed; i++) { res.write(tone(20, 24000)); await pause(20); }
      res.end();
    };
    const ac = new AbortController();
    let after = 0;
    const r = await new OpenAiCompatibleEngine({ url: base, sampleRate: 24000 }).speak({ text: 'x', voice: '' }, () => { if (ac.signal.aborted) after++; else ac.abort(); }, ac.signal);
    expect([r.aborted, after]).toEqual([true, 0]);
    expect(await seen[0].closedEarly).toBe(true);
  });

  it('health and voices: /health or /v1/models; /v1/audio/voices where the server has it, the configured voice where not', async () => {
    handler = (q, res) => (q.url === '/v1/models' ? json(res, 200, { data: [{ id: 'kokoro' }] }) : res.writeHead(404).end());
    expect(await new OpenAiCompatibleEngine({ url: base }).health()).toBeNull();
    expect(seen.map((s) => s.url)).toEqual(['/health', '/v1/models']);
    handler = (_q, res) => json(res, 500, { detail: 'model not loaded' });
    expect(await new OpenAiCompatibleEngine({ url: base }).health()).toMatch(/answers, but not as ready \(HTTP 500: model not loaded\)\.$/);
    handler = (q, res) => (q.url === '/v1/audio/voices' ? json(res, 200, { voices: ['af_heart', { id: 'bm_george', name: 'George' }, 'af_heart'] }) : res.writeHead(404).end());
    expect(await new OpenAiCompatibleEngine({ url: base, voice: 'af_heart' }).voices()).toEqual([
      { id: 'af_heart', name: 'af_heart', engine: 'openai-compatible', source: 'engine' },
      { id: 'bm_george', name: 'George', engine: 'openai-compatible', source: 'engine' },
    ]);
    handler = (_q, res) => res.writeHead(404).end();
    expect(await new OpenAiCompatibleEngine({ url: base, voice: 'alloy' }).voices()).toEqual([{ id: 'alloy', name: 'alloy', engine: 'openai-compatible', source: 'engine' }]);
    expect(await new OpenAiCompatibleEngine({ url: base }).voices()).toEqual([]);
  });

  it('a server error becomes a plain message', async () => {
    handler = (_q, res) => json(res, 422, { detail: 'voice "zz" not found' });
    await expect(new OpenAiCompatibleEngine({ url: base }).speak({ text: 'x', voice: 'zz' }, collect().chunk, signal()))
      .rejects.toMatchObject({ code: 'UNAVAILABLE', message: 'The speech server refused the speech request (HTTP 422: voice "zz" not found).' });
    handler = (_q, res) => { res.writeHead(302, { Location: 'http://10.0.0.9/elsewhere' }).end(); };
    await expect(new OpenAiCompatibleEngine({ url: base }).speak({ text: 'x', voice: '' }, collect().chunk, signal())).rejects.toThrow('HTTP 302');
    expect(seen.length).toBe(2); // the redirect was not followed
  });
});

// ---------------------------------------------------------------- loopback only, and the factory

describe('loopback only, and the configured engine', () => {
  const settings = (patch: Partial<TalkSpeechSettings>): TalkSpeechSettings => ({ ...structuredClone(DEFAULT_VOICE_TALK.speech), ...patch });

  it('refuses any address that is not on this PC, before anything is reached', () => {
    for (const url of ['http://192.168.1.5:8093', 'http://10.0.0.2:8093', 'http://speech.example.com:80', 'https://127.0.0.1:8093', 'http://127.0.0.1:8093/v1', 'http://user:pw@127.0.0.1:8093', 'http://127.0.0.2:8093', 'http://0.0.0.0:8093', 'ftp://127.0.0.1:21', 'not an address', '']) {
      expect(() => new SpeechCppEngine({ url }), url).toThrow(expect.objectContaining({ code: 'BAD_REQUEST' }));
      expect(() => new OpenAiCompatibleEngine({ url }), url).toThrow(expect.objectContaining({ code: 'BAD_REQUEST' }));
    }
    expect(loopbackProblem('http://192.168.1.5:8093', 'The speech server')).toBe('The speech server must be on this PC: http://127.0.0.1:<port>. "192.168.1.5" is not this PC.');
    for (const url of ['http://127.0.0.1:8093', 'http://localhost:8880', 'http://[::1]:8093', 'http://127.0.0.1:8093/']) expect(loopbackProblem(url, 'x'), url).toBeNull();
  });

  it('localhost is sent to 127.0.0.1, so no name lookup can lead elsewhere', async () => {
    handler = (q, res) => json(res, 200, { status: 'ok', host: q.headers.host });
    const port = base.split(':').pop();
    expect(await new SpeechCppEngine({ url: `http://localhost:${port}` }).health()).toBeNull();
    expect(seen[0].url).toBe('/health');
  });

  it('builds the configured engine, wrapped in the guard unless asked not to', () => {
    const cpp = createSpeechEngine(settings({ engine: 'speechcpp', speechcpp: { ...DEFAULT_VOICE_TALK.speech.speechcpp, url: base } }));
    expect(cpp).toBeInstanceOf(SpeechGuard);
    expect((cpp as SpeechGuard).engine).toBeInstanceOf(SpeechCppEngine);
    expect([cpp.id, cpp.cues]).toEqual(['speechcpp', 'inline']);
    const oa = createSpeechEngine(settings({ engine: 'openai-compatible', openaiCompatible: { url: base, model: 'kokoro', voice: 'af_heart', sampleRate: 24000 } }), { guard: false });
    expect(oa).toBeInstanceOf(OpenAiCompatibleEngine);
  });

  it('2026-11-20: the configured engine\'s guard logs each misfire it catches, naming the piece by its word count and seed, never by its words', async () => {
    expect(misfireLine({ seed: 42, reason: `no sound in the first ${GUARD_SILENCE_MS} ms`, atAudioMs: 1520, sentMs: 0, text: 'The secret plan is here.', retrying: true }))
      .toBe(`[voice] the speech engine misfired on a piece of 5 words (seed 42, 1520 ms in): no sound in the first ${GUARD_SILENCE_MS} ms; trying it once more with another seed.`);
    expect(misfireLine({ seed: 1042, reason: 'x', atAudioMs: 0, sentMs: 0, text: 'Hi.', retrying: false })).toBe('[voice] the speech engine misfired on a piece of 1 word (seed 1042, 0 ms in): x; it was left out of the speech.');
    // the stand-in server answers every request with near-silence: the default guard misfires twice and logs both
    handler = (_q, res) => stream(res, { 'Content-Type': 'audio/pcm', 'X-Sample-Rate': '24000' }, [quiet(2000, 24000)]);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    try {
      const engine = createSpeechEngine(settings({ engine: 'speechcpp', speechcpp: { ...DEFAULT_VOICE_TALK.speech.speechcpp, url: base } }));
      const r = await engine.speak({ text: 'The secret plan is here.', voice: '' }, collect().chunk, signal()) as SpeechResult & { skipped?: string | null };
      expect(r.skipped).toMatch(/^The piece misfired 2 times/);
      const lines = warn.mock.calls.map((c) => String(c[0]));
      expect(lines).toEqual([expect.stringMatching(/^\[voice\] the speech engine misfired on a piece of 5 words \(seed 42, .*trying it once more/), expect.stringMatching(/^\[voice\] the speech engine misfired on a piece of 5 words \(seed 1042, .*left out of the speech\.$/)]);
      expect(lines.join(' ')).not.toMatch(/secret plan/);
    } finally { warn.mockRestore(); }
  });

  it('refuses in plain words: an engine that is not available, a missing address, one not on this PC', () => {
    expect(speechEngineProblem(settings({ engine: 'elevenlabs' }))).toBe('ElevenLabs is not available yet. Choose speech.cpp or a speech server on this PC.');
    expect(() => createSpeechEngine(settings({ engine: 'elevenlabs' }))).toThrow(expect.objectContaining({ code: 'UNAVAILABLE', message: expect.stringContaining('not available yet') }));
    expect(() => createSpeechEngine(settings({ engine: 'openai-compatible' }))).toThrow(expect.objectContaining({ code: 'BAD_REQUEST', message: 'No address is set for The speech server.' }));
    expect(() => createSpeechEngine(settings({ engine: 'speechcpp', speechcpp: { ...DEFAULT_VOICE_TALK.speech.speechcpp, url: 'http://10.1.1.1:8093' } }))).toThrow(expect.objectContaining({ code: 'BAD_REQUEST', message: expect.stringContaining('must be on this PC') }));
    expect(speechEngineProblem(settings({}))).toBeNull(); // the default: speech.cpp on 127.0.0.1:8093
  });
});

// ---------------------------------------------------------------- the misfire guard

const RATE = 24000;
type Part = ['tone' | 'quiet', number];

/** A scripted engine: for each seed, audio made of tones and near-silence, sent in 100 ms pieces; it stops when aborted. */
class ScriptedEngine implements SpeechEngine {
  readonly id = 'speechcpp' as const;
  readonly cues = 'inline' as const;
  asked: { seed: number | undefined; aborted: boolean }[] = [];
  constructor(private readonly script: (seed: number | undefined) => Part[]) {}
  async health() { return null; }
  async voices() { return []; }
  async speak(p: SpeechRequest, chunk: SpeechChunk, signal: AbortSignal): Promise<SpeechResult> {
    const audio = Buffer.concat(this.script(p.seed).map(([kind, ms]) => (kind === 'tone' ? tone(ms, RATE) : quiet(ms, RATE))));
    const asked = { seed: p.seed, aborted: false };
    this.asked.push(asked);
    let samples = 0;
    for (let o = 0; o < audio.length; o += RATE / 10 * 2) {
      await new Promise((r) => setImmediate(r));
      if (signal.aborted) { asked.aborted = true; return { samples, rate: RATE, aborted: true }; }
      const piece = audio.subarray(o, Math.min(audio.length, o + RATE / 10 * 2));
      samples += piece.length / 2;
      chunk(piece, RATE);
    }
    return { samples, rate: RATE, aborted: false };
  }
}
const ms = (samples: number) => Math.round(samples / RATE * 1000);
const TEN_WORDS = 'one two three four five six seven eight nine ten.'; // allows 8 s of audio

describe('the misfire guard', () => {
  it('passes an ordinary piece through whole, a pause inside it included', async () => {
    const engine = new ScriptedEngine(() => [['tone', 500], ['quiet', 1000], ['tone', 500]]);
    const got = collect();
    const r = await new SpeechGuard(engine).speak({ text: TEN_WORDS, voice: 'v' }, got.chunk, signal());
    expect(r).toEqual({ samples: RATE * 2, rate: RATE, aborted: false, seed: 42, misfires: [], skipped: null });
    expect(ms(got.pcm().length / 2)).toBe(2000);
    expect(engine.asked).toEqual([{ seed: 42, aborted: false }]);
  });

  it('cuts sustained near-silence inside a piece, never plays it, and retries once with another seed', async () => {
    const engine = new ScriptedEngine((seed) => (seed === 42 ? [['tone', 500], ['quiet', 6000], ['tone', 500]] : [['tone', 1000]]));
    const told: unknown[] = [];
    const got = collect();
    const r = await new SpeechGuard(engine, { onMisfire: (m) => told.push(m) }).speak({ text: TEN_WORDS, voice: 'v' }, got.chunk, signal());
    expect(r.misfires).toEqual([{ seed: 42, reason: `near-silence over ${GUARD_SILENCE_MS} ms`, atAudioMs: expect.any(Number), sentMs: 500 }]);
    expect(r.misfires[0].atAudioMs).toBeGreaterThan(500 + GUARD_SILENCE_MS);
    expect(r.misfires[0].atAudioMs).toBeLessThan(500 + GUARD_SILENCE_MS + 200);
    expect([r.seed, r.skipped, r.aborted]).toEqual([1042, null, false]);
    // the first attempt's 500 ms and the retry's 1000 ms played; the silence did not
    expect(ms(got.pcm().length / 2)).toBe(1500);
    expect(r.samples).toBe(got.pcm().length / 2);
    expect(engine.asked).toEqual([{ seed: 42, aborted: true }, { seed: 1042, aborted: false }]);
    expect(told).toEqual([expect.objectContaining({ seed: 42, retrying: true, text: TEN_WORDS })]);
  });

  it('a piece with no sound at its start is a misfire', async () => {
    const engine = new ScriptedEngine((seed) => (seed === 7 ? [['quiet', 4000], ['tone', 500]] : [['tone', 500]]));
    const r = await new SpeechGuard(engine).speak({ text: TEN_WORDS, voice: 'v', seed: 7 }, collect().chunk, signal());
    expect(r.misfires.map((m) => [m.seed, m.reason, m.sentMs])).toEqual([[7, `no sound in the first ${GUARD_SILENCE_MS} ms`, 0]]);
    expect(engine.asked.map((a) => a.seed)).toEqual([7, 1007]);
  });

  it('cuts audio running far longer than the text warrants, and skips the piece when the retry runs on too, saying so', async () => {
    const limit = 2 * GUARD_MS_PER_WORD + GUARD_EXTRA_MS; // "Hi there." : 3.2 s
    const engine = new ScriptedEngine(() => [['tone', 20_000]]);
    const told: (GuardMisfire & { retrying: boolean })[] = [];
    const got = collect();
    const r = await new SpeechGuard(engine, { onMisfire: (m) => told.push(m) }).speak({ text: 'Hi there.', voice: 'v' }, got.chunk, signal());
    expect(r.misfires.map((m) => m.seed)).toEqual([42, 1042]);
    expect(r.misfires.every((m) => m.reason === `audio longer than ${GUARD_MS_PER_WORD} ms per word + ${GUARD_EXTRA_MS} ms` && m.atAudioMs > limit && m.atAudioMs < limit + 100)).toBe(true);
    expect(r.skipped).toBe(`The piece misfired 2 times (last: audio longer than ${GUARD_MS_PER_WORD} ms per word + ${GUARD_EXTRA_MS} ms) and was left out.`);
    expect(r.aborted).toBe(false);
    expect(told.map((m) => m.retrying)).toEqual([true, false]);
    expect(engine.asked.every((a) => a.aborted)).toBe(true);
    expect(ms(got.pcm().length / 2)).toBeLessThan(2 * (limit + 100)); // stopped each time, not 40 s
  });

  it('a laugh: its quiet stretch is allowed once, deliberately, and only for a piece that has one', async () => {
    // the proof: an inline [laughs] added 2.9 s of audio with little of it above the near-silence level
    const laughing: Part[] = [['tone', 600], ['quiet', 2900], ['tone', 600]];
    for (const text of ['That is funny [laughs] okay then.', 'That is funny (laugh) okay then.', 'That is funny [laughs softly] okay then.']) {
      const r = await new SpeechGuard(new ScriptedEngine(() => laughing)).speak({ text, voice: 'v' }, collect().chunk, signal());
      expect([text, r.misfires, r.skipped]).toEqual([text, [], null]);
    }
    const byDelivery = await new SpeechGuard(new ScriptedEngine(() => laughing)).speak({ text: 'That is funny, okay then.', delivery: 'amused and warm, light laugh in the voice', voice: 'v' }, collect().chunk, signal());
    expect(byDelivery.misfires).toEqual([]);
    // the same audio with no laugh in the piece is watched exactly as before
    const plain = await new SpeechGuard(new ScriptedEngine((seed) => (seed === 42 ? laughing : [['tone', 600]]))).speak({ text: 'That is funny, okay then.', voice: 'v' }, collect().chunk, signal());
    expect(plain.misfires.map((m) => m.reason)).toEqual([`near-silence over ${GUARD_SILENCE_MS} ms`]);
    // and a laugh does not excuse a real misfire: 11 s of near-silence (the proof's second bad take) is still cut
    const real = await new SpeechGuard(new ScriptedEngine((seed) => (seed === 42 ? [['tone', 600], ['quiet', 11_000]] : [['tone', 600]]))).speak({ text: 'That is funny [laughs] okay then.', voice: 'v' }, collect().chunk, signal());
    expect(real.misfires.map((m) => m.reason)).toEqual([`near-silence over ${GUARD_SILENCE_MS} ms (beyond the allowance for a laugh or sigh)`]);
    expect(real.misfires[0].atAudioMs).toBeLessThan(600 + GUARD_SILENCE_MS + GUARD_QUIET_CUE_MS + 200);
    // the allowance is one laugh's quiet in all, not one per quiet stretch: 3.5 s fits once, a second 3.5 s does not
    const once = await new SpeechGuard(new ScriptedEngine(() => [['tone', 300], ['quiet', 3500], ['tone', 300]])).speak({ text: 'Ha [laughs] and ha again.', voice: 'v' }, collect().chunk, signal());
    expect(once.misfires).toEqual([]);
    const twice = await new SpeechGuard(new ScriptedEngine((seed) => (seed === 42 ? [['tone', 300], ['quiet', 3500], ['tone', 300], ['quiet', 3500], ['tone', 300]] : [['tone', 300]]))).speak({ text: 'Ha [laughs] and ha again.', voice: 'v' }, collect().chunk, signal());
    expect(twice.misfires.map((m) => m.sentMs)).toEqual([4100]);
  });

  it('a laugh also lengthens the audio allowed', async () => {
    const limit = 4 * GUARD_MS_PER_WORD + GUARD_EXTRA_MS; // 4.4 s for four words
    const audio: Part[] = [['tone', limit + 2500]];
    expect((await new SpeechGuard(new ScriptedEngine(() => audio)).speak({ text: 'Well [laughs] that really worked.', voice: 'v' }, collect().chunk, signal())).misfires).toEqual([]);
    expect((await new SpeechGuard(new ScriptedEngine(() => audio)).speak({ text: 'Well, that really worked.', voice: 'v' }, collect().chunk, signal())).misfires.length).toBe(2);
  });

  it('the outer abort ends the piece at once, with nothing passed on after it and no retry', async () => {
    const engine = new ScriptedEngine(() => [['tone', 5000]]);
    const ac = new AbortController();
    let after = 0, n = 0;
    const r = await new SpeechGuard(engine).speak({ text: TEN_WORDS, voice: 'v' }, () => { if (ac.signal.aborted) after++; else if (++n === 3) ac.abort(); }, ac.signal);
    expect([r.aborted, r.misfires, r.skipped, after]).toEqual([true, [], null, 0]);
    expect(engine.asked).toEqual([{ seed: 42, aborted: true }]);
  });

  it('an engine\'s error is not a misfire: it reaches the caller', async () => {
    const failing: SpeechEngine = { id: 'openai-compatible', cues: 'none', health: async () => null, voices: async () => [], speak: async () => { throw new Error('The speech server is not answering at http://127.0.0.1:1.'); } };
    await expect(new SpeechGuard(failing).speak({ text: 'x', voice: '' }, collect().chunk, signal())).rejects.toThrow('not answering');
  });

  it('counts spoken words without cues, and quiet cues from the text and the delivery', () => {
    expect(spokenWords('[warm] Hey <|speaker:1|> there (laugh) you.')).toBe(3);
    expect(quietCues({ text: 'Ha [laughs] and (sigh) ok [warm]' })).toBe(2);
    expect(quietCues({ text: 'plain', delivery: 'Amused, with a chuckle' })).toBe(1);
    expect(quietCues({ text: 'plain', delivery: 'calm' })).toBe(0);
    expect(quietCues({ text: '[laughs] [laughs] [laughs] [laughs] [laughs]' })).toBe(3);
  });

  it('works through a real stream: the speech.cpp engine against the stand-in server, cut and retried', async () => {
    handler = (_q, res, body) => {
      const { seed } = JSON.parse(body) as { seed: number };
      const parts = seed === 42 ? [tone(300, 44100), quiet(1000, 44100), quiet(1000, 44100), quiet(1000, 44100), tone(300, 44100)] : [tone(400, 44100)];
      return stream(res, { 'X-Sample-Rate': '44100' }, parts, 10);
    };
    const engine = createSpeechEngine({ ...structuredClone(DEFAULT_VOICE_TALK.speech), speechcpp: { ...DEFAULT_VOICE_TALK.speech.speechcpp, url: base } });
    const got = collect();
    const r = await engine.speak({ text: TEN_WORDS, voice: 'warm-woman' }, got.chunk, signal()) as Awaited<ReturnType<SpeechGuard['speak']>>;
    expect([r.seed, r.misfires.map((m) => m.seed), r.skipped]).toEqual([1042, [42], null]);
    expect(seen.map((s) => (JSON.parse(s.body) as { seed: number }).seed)).toEqual([42, 1042]);
    expect(await seen[0].closedEarly).toBe(true);
    expect(Math.round(got.pcm().length / 2 / 44100 * 1000)).toBe(700);
    expect(got.chunks.every((c) => c.rate === 44100)).toBe(true);
  });
});

/** An address on this PC where nothing listens: a port that was just given and closed again. */
async function closedPort(): Promise<string> {
  const s = http.createServer();
  await new Promise<void>((resolve) => s.listen(0, '127.0.0.1', resolve));
  const port = (s.address() as AddressInfo).port;
  await new Promise((r) => s.close(r));
  return `http://127.0.0.1:${port}`;
}
