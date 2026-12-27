import { afterEach, describe, expect, it, vi } from 'vitest';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { createRequire } from 'node:module';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ASR_FILES, checkEarsAddon, checkEarsModels, createEars, earsEngineOptions, END_SILENCE_MS, endSilenceMs, MIN_SPEECH_MS, MIN_WORDS, STOP_GRACE_MS, VAD_FILES, VAD_THRESHOLD, type Ears, type EarsEvents, type HeardSpeech } from '../voice/talk/ears.js';
import { createListener, EARS_RATE, type EarsEngine, type EarsNote } from '../voice/talk/ears-listener.js';
import { createEarsEngine as standInEngine } from './fixtures/ears-stand-in.js';
import { loadSherpa } from '../voice/talk/ears-sherpa.js';
import { SLOW_DECODE_MS } from './fixtures/ears-slow-engine.js';

/** Voice talk package D (2026-11-17): the ears, with the stand-in models (ears-stand-in.ts). No model file or addon is used. */

const here = path.dirname(fileURLToPath(import.meta.url));
const STAND_IN = pathToFileURL(path.resolve(here, 'fixtures/ears-stand-in.ts')).href;
const SLOW = pathToFileURL(path.resolve(here, 'fixtures/ears-slow-engine.ts')).href;
const LISTENER = pathToFileURL(path.resolve(here, '../voice/talk/ears-listener.ts')).href;
const FRAME = 320; // 20 ms at 16 kHz, as a microphone worklet sends

/** The proof's end-of-speech silence: the rules' timings below are written for it (the default is 800 ms since 2026-11-18). */
const OLD_SILENCE = 350;

/** Folders holding files with the expected names (empty: the stand-in never opens them), and the proof's silence. */
function fakeModels(): { vadFolder: string; asrFolder: string; endSilenceMs: number } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'ears-'));
  const vadFolder = path.join(root, 'silero'), asrFolder = path.join(root, 'parakeet');
  fs.mkdirSync(vadFolder); fs.mkdirSync(asrFolder);
  for (const f of VAD_FILES) fs.writeFileSync(path.join(vadFolder, f), '');
  for (const f of ASR_FILES) fs.writeFileSync(path.join(asrFolder, f), '');
  return { vadFolder, asrFolder, endSilenceMs: OLD_SILENCE };
}

/** A synthetic recording: [milliseconds, level] parts; a level is a sine's RMS (0 is silence). */
function audio(...parts: Array<[number, number]>): Int16Array {
  const total = parts.reduce((s, [ms]) => s + Math.round(ms * EARS_RATE / 1000), 0), out = new Int16Array(total);
  let at = 0;
  for (const [ms, level] of parts) {
    const n = Math.round(ms * EARS_RATE / 1000), amp = level * Math.SQRT2 * 32767;
    for (let i = 0; i < n; i++) out[at + i] = Math.round(amp * Math.sin(2 * Math.PI * 220 * (at + i) / EARS_RATE));
    at += n;
  }
  return out;
}

/** Feeds a recording in 20 ms frames as bytes (as the socket hands them over), noting how much audio had gone in at each
 * event. Returns the frames' positions per event, in milliseconds of audio. */
function feed(ears: Ears, pcm: Int16Array, fed: { ms: number }): void {
  for (let i = 0; i < pcm.length; i += FRAME) {
    const frame = pcm.subarray(i, i + FRAME);
    ears.accept(new Uint8Array(frame.buffer, frame.byteOffset, frame.byteLength));
    fed.ms = (i + frame.length) / EARS_RATE * 1000;
  }
}

function recorder(fed: { ms: number } = { ms: 0 }) {
  const seen: Array<{ kind: string; atMs: number; heard?: HeardSpeech; why?: string; message?: string; fatal?: boolean }> = [];
  const events: EarsEvents = {
    speechStart: () => { seen.push({ kind: 'start', atMs: fed.ms }); },
    speechEnd: (heard) => { seen.push({ kind: 'end', atMs: fed.ms, heard }); },
    ignored: (heard, why) => { seen.push({ kind: 'ignored', atMs: fed.ms, heard, why }); },
    error: (message, fatal) => { seen.push({ kind: 'error', atMs: fed.ms, message, fatal }); },
  };
  return { seen, events, fed };
}

const until = async (check: () => boolean, ms = 5000) => {
  const end = Date.now() + ms;
  while (!check()) { if (Date.now() > end) throw new Error('timed out waiting'); await new Promise((r) => setTimeout(r, 10)); }
};

let open: Ears[] = [];
afterEach(async () => { await Promise.all(open.map((e) => e.stop())); open = []; });
const make = (...args: Parameters<typeof createEars>) => { const e = createEars(...args); open.push(e); return e; };

describe('voice talk ears: the rules', () => {
  it('keeps the proof\'s values as named constants and hands them to the detector', () => {
    // the end-of-speech silence's default is 800 ms since 2026-11-18 (it was the proof's 350); Settings may set 300 to 2500
    expect([END_SILENCE_MS, MIN_SPEECH_MS, VAD_THRESHOLD, MIN_WORDS]).toEqual([800, 200, 0.5, 2]);
    const o = earsEngineOptions({ vadFolder: 'C:\\v', asrFolder: 'C:\\a' });
    expect(o.vad).toMatchObject({ threshold: 0.5, minSpeechMs: 200, endSilenceMs: 800, windowSize: 512, sampleRate: 16000 });
    // his own wait; the start of speech (and so barge-in) stays at MIN_SPEECH_MS whatever it is
    expect(earsEngineOptions({ vadFolder: 'C:\\v', asrFolder: 'C:\\a', endSilenceMs: 1200 }).vad).toMatchObject({ minSpeechMs: 200, endSilenceMs: 1200 });
    for (const bad of [299, 2501, 500.5, Number.NaN]) expect([bad, endSilenceMs({ vadFolder: '', asrFolder: '', endSilenceMs: bad })]).toEqual([bad, 800]);
    expect([endSilenceMs({ vadFolder: '', asrFolder: '', endSilenceMs: 300 }), endSilenceMs({ vadFolder: '', asrFolder: '', endSilenceMs: 2500 })]).toEqual([300, 2500]);
    expect(o).toMatchObject({ vadFolder: 'C:\\v', asrFolder: 'C:\\a', asrThreads: 4 });
  });

  it('finds where speech starts and ends from the audio\'s level', async () => {
    const r = recorder(), ears = make({ folders: fakeModels(), events: r.events, inline: standInEngine });
    await ears.start();
    feed(ears, audio([100, 0], [900, 0.2], [600, 0]), r.fed);
    expect(r.seen.map((s) => s.kind)).toEqual(['start', 'end']);
    // the start once 200 ms of speech has run (Silero counts whole 32 ms windows), the end 350 ms after the last of it
    expect(r.seen[0]!.atMs).toBeGreaterThanOrEqual(100 + MIN_SPEECH_MS);
    expect(r.seen[0]!.atMs).toBeLessThanOrEqual(100 + MIN_SPEECH_MS + 64);
    expect(r.seen[1]!.atMs).toBeGreaterThanOrEqual(1000 + OLD_SILENCE);
    expect(r.seen[1]!.atMs).toBeLessThanOrEqual(1000 + OLD_SILENCE + 64);
    expect(r.seen[1]!.heard).toMatchObject({ text: 'word word word', words: 3 });
    expect(Math.abs(r.seen[1]!.heard!.speechMs - 900)).toBeLessThanOrEqual(64);
    expect(ears.speaking).toBe(false);
  });

  it('does not count a sound shorter than the minimum as speech', async () => {
    const r = recorder(), ears = make({ folders: fakeModels(), events: r.events, inline: standInEngine });
    await ears.start();
    feed(ears, audio([100, 0], [120, 0.3], [800, 0]), r.fed);
    expect(r.seen).toEqual([]);
  });

  it('a gap shorter than the end-of-speech silence keeps one stretch', async () => {
    const r = recorder(), ears = make({ folders: fakeModels(), events: r.events, inline: standInEngine });
    await ears.start();
    feed(ears, audio([600, 0.2], [200, 0], [600, 0.2], [500, 0]), r.fed);
    expect(r.seen.map((s) => s.kind)).toEqual(['start', 'end']);
    expect(r.seen[1]!.heard!.words).toBe(4); // 1.4 s of stretch: speech, the short gap, speech
  });

  it('a longer wait (the 800 ms default since 2026-11-18) keeps a half-second pause mid-sentence in one stretch; the start comes as early', async () => {
    const r = recorder(), ears = make({ folders: { ...fakeModels(), endSilenceMs: END_SILENCE_MS }, events: r.events, inline: standInEngine });
    await ears.start();
    feed(ears, audio([100, 0], [600, 0.2], [500, 0], [600, 0.2], [700, 0]), r.fed);
    // 700 ms of silence at the end is not yet 800: still his turn
    expect(r.seen.map((s) => s.kind)).toEqual(['start']);
    expect(r.seen[0]!.atMs).toBeLessThanOrEqual(100 + MIN_SPEECH_MS + 64);
    feed(ears, audio([200, 0]), r.fed);
    expect(r.seen.map((s) => s.kind)).toEqual(['start', 'end']);
    expect(r.seen[1]!.heard!.words).toBeGreaterThanOrEqual(4);
    // with the proof's 350 ms the same pause splits it in two
    const old = recorder(), split = make({ folders: fakeModels(), events: old.events, inline: standInEngine });
    await split.start();
    feed(split, audio([100, 0], [600, 0.2], [500, 0], [600, 0.2], [900, 0]), old.fed);
    expect(old.seen.filter((s) => s.kind === 'start' || s.kind === 'end' || s.kind === 'ignored').map((s) => s.kind)).toEqual(['start', 'end', 'start', 'end']);
  });

  it('ignores a result under two words, unless a confirmation is waiting', async () => {
    let waiting = false;
    const r = recorder(), ears = make({ folders: fakeModels(), events: r.events, inline: standInEngine, confirmationWaiting: () => waiting });
    await ears.start();
    feed(ears, audio([400, 0.2], [500, 0]), r.fed); // one word
    expect(r.seen.map((s) => [s.kind, s.why])).toEqual([['start', undefined], ['ignored', 'short']]);
    expect(r.seen[1]!.heard!.text).toBe('word');
    waiting = true;
    feed(ears, audio([400, 0.2], [500, 0]), r.fed);
    expect(r.seen.slice(2).map((s) => s.kind)).toEqual(['start', 'end']);
    expect(r.seen[3]!.heard).toMatchObject({ text: 'word', words: 1 });
  });

  it('ignores a stretch with no words in it, confirmation or not', async () => {
    const r = recorder(), ears = make({ folders: fakeModels(), events: r.events, inline: standInEngine, confirmationWaiting: () => true });
    await ears.start();
    feed(ears, audio([250, 0.2], [500, 0]), r.fed); // speech, but too short for the stand-in's first word
    expect(r.seen.map((s) => [s.kind, s.why])).toEqual([['start', undefined], ['ignored', 'empty']]);
  });

  it('reports the timings of each stretch', async () => {
    const slow: typeof standInEngine = (o) => {
      const e = standInEngine(o);
      return { vad: e.vad, recognizer: { transcribe: (s) => { const t = Date.now() + 40; while (Date.now() < t) { /* a 40 ms decode */ } return e.recognizer.transcribe(s); } } };
    };
    const r = recorder(), ears = make({ folders: fakeModels(), events: r.events, inline: slow });
    await ears.start();
    feed(ears, audio([100, 0], [700, 0.2], [500, 0]), r.fed);
    const heard = r.seen.find((s) => s.kind === 'end')!.heard!;
    expect(heard.decodeMs).toBeGreaterThanOrEqual(35);
    expect(heard.transcriptMs).toBeGreaterThanOrEqual(heard.decodeMs - 1);
    expect(heard.heardAt).toBeGreaterThanOrEqual(heard.endedAt);
    expect(heard.startedAt).not.toBeNull();
    expect(heard.startedAt!).toBeLessThanOrEqual(heard.endedAt);
    expect(Math.abs(heard.endedAt - Date.now())).toBeLessThan(5000); // milliseconds since 1970
    expect(Math.abs(heard.speechMs - 700)).toBeLessThanOrEqual(64);
  });

  it('says plainly when the microphone sends another rate, once, and does not hear it', async () => {
    const r = recorder(), ears = make({ folders: fakeModels(), events: r.events, inline: standInEngine });
    await ears.start();
    const pcm = audio([900, 0.2], [500, 0]);
    ears.accept(pcm, 48000); ears.accept(pcm, 48000);
    expect(r.seen).toEqual([{ kind: 'error', atMs: 0, message: 'The microphone sent 48000 Hz audio; the ears take 16000 Hz mono. Those frames were not heard.', fatal: false }]);
  });

  it('reset forgets speech in progress', async () => {
    const r = recorder(), ears = make({ folders: fakeModels(), events: r.events, inline: standInEngine });
    await ears.start();
    feed(ears, audio([600, 0.2]), r.fed);
    expect(ears.speaking).toBe(true);
    ears.reset();
    expect(ears.speaking).toBe(false);
    feed(ears, audio([600, 0]), r.fed);
    expect(r.seen.map((s) => s.kind)).toEqual(['start']);
  });
});

describe('voice talk ears: loading', () => {
  it('loads nothing until a call starts the ears', async () => {
    const factory = vi.fn(standInEngine);
    const r = recorder(), ears = make({ folders: fakeModels(), events: r.events, inline: factory });
    ears.accept(audio([900, 0.2], [500, 0]));
    expect(factory).not.toHaveBeenCalled();
    expect(ears.state).toBe('idle');
    await ears.start();
    expect(factory).toHaveBeenCalledTimes(1);
    expect(r.seen).toEqual([]); // audio before start was not heard
  });

  it('importing the ears and making them never loads the speech-recognition library, and the module does not import them', () => {
    // the module's entry and routes (loaded at the service's start) do not reach the ears; a talk call's session will
    for (const f of ['module.ts', 'talk-api.ts']) expect(fs.readFileSync(path.resolve(here, '../voice/talk', f), 'utf8')).not.toMatch(/from '\.\/ears|sherpa-onnx/);
    createEars({ folders: fakeModels(), events: recorder().events });
    const cache = createRequire(import.meta.url).cache;
    expect(Object.keys(cache).filter((k) => /sherpa-onnx/i.test(k))).toEqual([]);
  });

  it('says what is missing: no folder named, a folder that is not there, a relative path, the exact files absent', () => {
    expect(checkEarsModels({ vadFolder: '', asrFolder: '' }).missing).toEqual([
      'No voice-activity model folder is named in the Voice talk settings. It holds silero_vad.onnx (Silero VAD, from the k2-fsa/sherpa-onnx releases).',
      'No speech-recognition model folder is named in the Voice talk settings. It holds encoder.int8.onnx, decoder.int8.onnx, joiner.int8.onnx, tokens.txt (Parakeet TDT 0.6B v2 int8, from the k2-fsa/sherpa-onnx releases).',
    ]);
    const { vadFolder, asrFolder } = fakeModels();
    fs.rmSync(path.join(asrFolder, 'joiner.int8.onnx'));
    fs.rmSync(path.join(asrFolder, 'tokens.txt'));
    const gone = path.join(path.dirname(vadFolder), 'nowhere');
    expect(checkEarsModels({ vadFolder: gone, asrFolder }).missing).toEqual([
      `The voice-activity model folder ${gone} is not there. It should hold silero_vad.onnx (Silero VAD, from the k2-fsa/sherpa-onnx releases).`,
      `The speech-recognition model folder ${asrFolder} has no joiner.int8.onnx, tokens.txt. It should hold encoder.int8.onnx, decoder.int8.onnx, joiner.int8.onnx, tokens.txt (Parakeet TDT 0.6B v2 int8, from the k2-fsa/sherpa-onnx releases).`,
    ]);
    expect(checkEarsModels({ vadFolder: 'models\\silero', asrFolder }).missing[0]).toBe('The voice-activity model folder must be a full path on this PC, such as C:\\Models\\...: models\\silero');
    expect(checkEarsModels(fakeModels()).missing).toEqual([]);
  });

  it('a start with files missing is refused with that message, and nothing loads', async () => {
    const factory = vi.fn(standInEngine), folders = fakeModels();
    fs.rmSync(path.join(folders.vadFolder, 'silero_vad.onnx'));
    const ears = make({ folders, events: recorder().events, inline: factory });
    await expect(ears.start()).rejects.toThrow(`The voice-activity model folder ${folders.vadFolder} has no silero_vad.onnx.`);
    expect(factory).not.toHaveBeenCalled();
    expect(ears.state).toBe('stopped');
  });

  it('a missing or wrong addon is a plain message, not a crash', () => {
    expect(checkEarsAddon((id) => { if (id.startsWith('sherpa-onnx-win') || id.startsWith('sherpa-onnx-linux') || id.startsWith('sherpa-onnx-darwin')) throw new Error('Cannot find module'); return id; })).toMatch(/^The speech-recognition library is not installed \(sherpa-onnx-\w+-\w+ for \w+ \w+\)\. Install Lattice Aspect's dependencies again \(npm ci\)\.$/);
    expect(checkEarsAddon()).toBeNull(); // installed with this checkout
    const binary = `sherpa-onnx-${process.platform === 'win32' ? 'win' : process.platform}-${process.arch}`;
    expect(() => loadSherpa(() => { throw new Error('The specified module could not be found.\r\n\\\\?\\C:\\x\\sherpa-onnx.node'); })).toThrow(`The speech-recognition library could not load (sherpa-onnx-node with ${binary}): The specified module could not be found. Install Lattice Aspect's dependencies again (npm ci) and start the call again.`);
    expect(() => loadSherpa(() => ({}))).toThrow("The speech-recognition library (sherpa-onnx-node) loaded but is not the version Lattice Aspect expects (2.0.1). Install Lattice Aspect's dependencies again (npm ci).");
  });

  it('an engine that cannot load its models is a plain message from start()', async () => {
    const ears = make({ folders: fakeModels(), events: recorder().events, inline: () => { throw new Error('The speech-recognition model in C:\\m could not be loaded: bad file'); } });
    await expect(ears.start()).rejects.toThrow('The speech-recognition model in C:\\m could not be loaded: bad file');
    expect(ears.state).toBe('stopped');
  });
});

describe('voice talk ears: the listening loop', () => {
  it('decodes nothing once sealed, even with a finished stretch waiting', () => {
    let sealed = false;
    const engine = standInEngine(earsEngineOptions({ vadFolder: 'C:\\v', asrFolder: 'C:\\a', endSilenceMs: OLD_SILENCE }));
    const transcribe = vi.spyOn(engine.recognizer, 'transcribe');
    const notes: EarsNote[] = [];
    const l = createListener(engine as EarsEngine, (n) => notes.push(n), () => sealed);
    const pcm = audio([700, 0.2], [500, 0]), f = new Float32Array(pcm.length).map((_, i) => pcm[i]! / 32768);
    l.accept(f.subarray(0, Math.round(EARS_RATE * 0.9)));
    expect(notes.map((n) => n.type)).toEqual(['start']);
    sealed = true;
    l.accept(f.subarray(Math.round(EARS_RATE * 0.9)));
    expect(transcribe).not.toHaveBeenCalled();
    expect(notes.map((n) => n.type)).toEqual(['start']);
  });

  it('a recogniser that fails is reported and the loop goes on', () => {
    const engine = standInEngine(earsEngineOptions({ vadFolder: 'C:\\v', asrFolder: 'C:\\a', endSilenceMs: OLD_SILENCE }));
    let fail = true;
    const real = engine.recognizer.transcribe;
    engine.recognizer.transcribe = (s) => { if (fail) { fail = false; throw new Error('decode failed\nstack'); } return real(s); };
    const notes: EarsNote[] = [];
    const l = createListener(engine, (n) => notes.push(n));
    const pcm = audio([700, 0.2], [500, 0], [700, 0.2], [500, 0]);
    l.accept(new Float32Array(pcm.length).map((_, i) => pcm[i]! / 32768));
    expect(notes.map((n) => n.type)).toEqual(['start', 'end', 'error', 'start', 'end', 'heard']);
    expect(notes[2]).toEqual({ type: 'error', message: 'That stretch of speech could not be transcribed: decode failed', fatal: false });
  });
});

describe('voice talk ears: their own thread', () => {
  it('hears on a worker thread and the thread ends by itself when the call ends', async () => {
    const r = recorder(), ears = make({ folders: fakeModels(), events: r.events, engineModule: STAND_IN });
    await ears.start();
    expect(ears.state).toBe('listening');
    feed(ears, audio([100, 0], [900, 0.2], [600, 0]), r.fed);
    await until(() => r.seen.some((s) => s.kind === 'end'));
    expect(r.seen.map((s) => s.kind)).toEqual(['start', 'end']);
    expect(r.seen[1]!.heard).toMatchObject({ text: 'word word word', words: 3 });
    expect(r.seen[1]!.heard!.transcriptMs).toBeGreaterThanOrEqual(0);
    const t = Date.now();
    await ears.stop();
    expect(Date.now() - t).toBeLessThan(STOP_GRACE_MS); // it left on 'stop', it was not terminated
    expect(ears.state).toBe('stopped');
    await ears.stop(); // twice is safe
    feed(ears, audio([900, 0.2], [600, 0]), r.fed);
    await new Promise((res) => setTimeout(res, 100));
    expect(r.seen.map((s) => s.kind)).toEqual(['start', 'end']);
  });

  it('audio sent while the models load is heard once they are ready', async () => {
    const r = recorder(), ears = make({ folders: fakeModels(), events: r.events, engineModule: STAND_IN });
    const starting = ears.start();
    feed(ears, audio([900, 0.2], [600, 0]), r.fed);
    await starting;
    await until(() => r.seen.some((s) => s.kind === 'end'));
    expect(r.seen.map((s) => s.kind)).toEqual(['start', 'end']);
  });

  it('a decode running when the call ends finishes on its thread, is not reported, and stop() waits for the thread', async () => {
    const r = recorder(), ears = make({ folders: fakeModels(), events: r.events, engineModule: SLOW });
    await ears.start();
    // one message: the start, the end and then a decode that holds the thread for SLOW_DECODE_MS
    ears.accept(audio([900, 0.2], [600, 0]));
    await until(() => r.seen.length > 0);
    const t = Date.now();
    await ears.stop();
    const took = Date.now() - t;
    expect(took).toBeGreaterThanOrEqual(SLOW_DECODE_MS / 3);
    expect(took).toBeLessThan(STOP_GRACE_MS);
    await new Promise((res) => setTimeout(res, 50));
    expect(r.seen.map((s) => s.kind)).toEqual(['start']);
  });

  it('a thread that cannot build its engine refuses the start in plain words and is gone', async () => {
    const ears = make({ folders: fakeModels(), events: recorder().events, engineModule: LISTENER });
    await expect(ears.start()).rejects.toThrow("the ears' engine module has no createEarsEngine");
    expect(ears.state).toBe('stopped');
  });

  it('a stop while the models load ends the start', async () => {
    const ears = make({ folders: fakeModels(), events: recorder().events, engineModule: STAND_IN });
    const starting = ears.start();
    const stopped = ears.stop();
    await expect(starting).rejects.toThrow('The call ended before the ears were ready.');
    await stopped;
    expect(ears.state).toBe('stopped');
  });
});

/**
 * Opt-in, with the real models and a real recording: set AOS_EARS_VAD (the folder holding silero_vad.onnx), AOS_EARS_ASR
 * (the Parakeet folder) and AOS_EARS_CLIP (a 16-bit mono WAV of speech); optionally AOS_EARS_TEXT, words the transcript
 * must hold. Skipped when any is unset or missing, so no ordinary run needs a model. It runs sherpa-onnx on the ears' own
 * thread exactly as a call does, and measures how long the service's thread was held meanwhile.
 */
const real = { vadFolder: process.env.AOS_EARS_VAD ?? '', asrFolder: process.env.AOS_EARS_ASR ?? '', clip: process.env.AOS_EARS_CLIP ?? '' };
const haveReal = !!real.vadFolder && !!real.asrFolder && !!real.clip && fs.existsSync(real.clip) && checkEarsModels(real).missing.length === 0;

/** A 16-bit PCM WAV, mono, linearly resampled to 16 kHz. */
function readClip(file: string): Int16Array {
  const b = fs.readFileSync(file);
  let at = 12, rate = 0, channels = 0, bits = 0;
  while (at + 8 <= b.length) {
    const id = b.toString('ascii', at, at + 4), size = b.readUInt32LE(at + 4), body = at + 8;
    if (id === 'fmt ') { channels = b.readUInt16LE(body + 2); rate = b.readUInt32LE(body + 4); bits = b.readUInt16LE(body + 14); }
    if (id === 'data') {
      if (bits !== 16 || channels !== 1) throw new Error('AOS_EARS_CLIP must be 16-bit mono');
      const src = new Int16Array(b.buffer.slice(b.byteOffset + body, b.byteOffset + body + size));
      const n = Math.floor(src.length * EARS_RATE / rate), out = new Int16Array(n), q = rate / EARS_RATE;
      for (let i = 0; i < n; i++) { const x = i * q, j = Math.floor(x), f = x - j; out[i] = Math.round((src[j] ?? 0) * (1 - f) + (src[j + 1] ?? src[j] ?? 0) * f); }
      return out;
    }
    at = body + size + (size % 2);
  }
  throw new Error('AOS_EARS_CLIP has no data chunk');
}

describe.skipIf(!haveReal)('voice talk ears: the real models (opt-in)', () => {
  it('hears a real recording on their own thread', { timeout: 60000 }, async () => {
    let lag = 0, last = performance.now();
    const tick = setInterval(() => { const t = performance.now(); lag = Math.max(lag, t - last - 10); last = t; }, 10);
    try {
      const r = recorder(), ears = make({ folders: real, events: r.events });
      const t = performance.now();
      await ears.start();
      const loadMs = Math.round(performance.now() - t);
      feed(ears, readClip(real.clip), r.fed);
      feed(ears, new Int16Array(EARS_RATE), r.fed); // a second of silence after it
      await until(() => r.seen.some((s) => s.kind === 'end' || s.kind === 'ignored' || s.kind === 'error'), 30000);
      const heard = r.seen.find((s) => s.kind === 'end')?.heard;
      console.log(`ears (real): load ${loadMs} ms; ${JSON.stringify(heard)}; the service's thread held at most ${lag.toFixed(1)} ms`);
      expect(heard?.text).toBeTruthy();
      for (const w of (process.env.AOS_EARS_TEXT ?? '').toLowerCase().split(/\s+/).filter(Boolean)) expect(heard!.text.toLowerCase()).toContain(w);
      await ears.stop();
    } finally { clearInterval(tick); }
  });
});
