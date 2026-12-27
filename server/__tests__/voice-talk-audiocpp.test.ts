import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn, type ChildProcess } from 'node:child_process';
import { afterEach, describe, expect, it } from 'vitest';
import http from 'node:http';
import { AUDIOCPP_IDLE_UNLOAD_MS, AUDIOCPP_LOAD_LIMIT_MS, AUDIOCPP_LOAD_TEXT, AUDIOCPP_MODEL_ID, AUDIOCPP_RATE, AudioCppEngine, audioCppConfig, audioCppProblem, listAudioCppVoices, loadAudioCppModel, readAudioCppVoice, transcriptOf, voiceRefName, type AudioCppLoad } from '../voice/talk/speech/audiocpp.js';
import { AUDIOCPP_LOADING_DETAIL, AUDIOCPP_PROCESS_KIND, AUDIOCPP_STILL_LOADING, AudioCppHost, audioServerEnv, freeLoopbackPort, type AudioCppHostOptions } from '../voice/talk/speech/audiocpp-host.js';
import { OPENAI_SPEECH_REQUEST_LIMIT_MS, OpenAiCompatibleEngine } from '../voice/talk/speech/openai-compatible.js';
import { SpeechCppEngine } from '../voice/talk/speech/speechcpp.js';
import { createSpeechEngine, speechEngineProblem } from '../voice/talk/speech/factory.js';
import type { SpeechHostEvent, SpeechHostInspect, SpeechHostSpawn } from '../voice/talk/speech/host.js';
import { audioCppSchema, talkPatchSchema, talkPathsIn, VoiceSettingsStore } from '../voice/settings.js';
import { checkTalk, listVoices } from '../voice/talk/talk-check.js';
import { AUDIOCPP_MEASURED_OPTIONS, DEFAULT_VOICE_TALK, SPEECH_NEEDS, type AudioCppSettings, type TalkSpeechSettings } from '../../shared/voice.js';

/**
 * audio.cpp as a second speech engine (2026-11-23; docs/voice/README.md, "audio.cpp, a second speech engine"): its settings,
 * its engine and its managed host, against a stand-in audiocpp_server (fixtures/fake-audiocpp.mjs, run by this Node): the
 * same /health and /v1/audio/speech behaviour as the real server, streamed PCM with a slow first chunk, an error body, an exit
 * in the middle of a stream. No real audio.cpp, model or GPU, nothing past loopback, no data folder but each test's own.
 */
const FIXTURE = path.join(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), 'fixtures', 'fake-audiocpp.mjs');
const CREATED = '133700000000000000';
const GIB = 1024 ** 3;
const dirs: string[] = [];
const hosts: AudioCppHost[] = [];
const strays: ChildProcess[] = [];

afterEach(async () => {
  await Promise.allSettled(hosts.splice(0).map((h) => h.shutdown()));
  for (const c of strays.splice(0)) if (c.exitCode === null && c.signalCode === null) c.kill();
  for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 });
});

const alive = (pid: number) => { try { process.kill(pid, 0); return true; } catch (e) { return (e as NodeJS.ErrnoException).code === 'EPERM'; } };
async function gone(pid: number) { for (let i = 0; i < 50 && alive(pid); i++) await new Promise((r) => setTimeout(r, 100)); return !alive(pid); }
const health: AudioCppHostOptions['health'] = async (url, signal) => (await new AudioCppEngine({ url }).health()) === null && !signal.aborted;
/** The load a call's host runs (service.ts): one short word, its sound dropped. */
const load: AudioCppHostOptions['load'] = (url, signal) => loadAudioCppModel(url, signal);
const wait = (ms: number) => new Promise((r) => setTimeout(r, ms));
async function until(ok: () => boolean, ms = 5000) { for (let t = 0; t < ms && !ok(); t += 20) await wait(20); return ok(); }

function fakeJobs(opts: { own?: 'ok' | 'none' } = {}) {
  const calls: Array<[string, string, number?]> = [];
  const jobs = {
    own: async (key: string, pid: number, executable: string) => { calls.push(['own', key, pid]); return opts.own === 'none' ? undefined : { pid, createdAt: CREATED, executable }; },
    members: async () => ({ attached: true, members: [] }),
    end: async () => 'gone' as const,
    detach: (key: string) => { calls.push(['detach', key]); },
    force: (key: string) => { calls.push(['force', key]); },
    endJob: async (key: string) => { calls.push(['endJob', key]); return { result: 'detached' as const }; },
  };
  return { jobs, calls };
}

interface Setup { dir: string; data: string; log: string; settings: AudioCppSettings; host: AudioCppHost; events: SpeechHostEvent[]; calls: Array<[string, string, number?]>; ram: { bytes: number }; read(): any[]; serves(): any[]; speeches(): any[]; spoken(): any[]; ledger(): any }

/** A program folder with a stand-in audiocpp_server.exe (never run: the host runs this Node with the fixture), a package, a
 * voice reference with its transcript, and a host whose RAM reading the test sets. */
function setup(mode = 'ok', o: { settings?: Partial<AudioCppSettings>; host?: Partial<AudioCppHostOptions>; own?: 'ok' | 'none' } = {}): Setup {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-audiocpp-'));
  dirs.push(dir);
  const folder = path.join(dir, 'audio.cpp', 'v0.9.6-cuda13.3'), voices = path.join(dir, 'voices');
  fs.mkdirSync(folder, { recursive: true }); fs.mkdirSync(voices);
  fs.writeFileSync(path.join(folder, 'audiocpp_server.exe'), 'not a program');
  const model = path.join(dir, 'drama-3-backbone-8bit-experts-Q4_K_S.gguf');
  fs.writeFileSync(model, 'not a model');
  fs.writeFileSync(path.join(voices, 'warm-woman-ref.wav'), 'RIFF');
  fs.writeFileSync(path.join(voices, 'warm-woman-ref.txt'), '\uFEFFHello there,\nthis is how I sound.\r\n');
  const log = path.join(dir, 'log.jsonl'), data = path.join(dir, 'data');
  const settings: AudioCppSettings = { ...DEFAULT_VOICE_TALK.speech.audiocpp, folder, model, ...o.settings };
  const { jobs, calls } = fakeJobs({ own: o.own });
  const events: SpeechHostEvent[] = [];
  const ram = { bytes: 40 * GIB };
  const env = { ...process.env, OPENAI_API_KEY: 'sk-test-not-real', HF_TOKEN: 'hf-test-not-real', HTTPS_PROXY: 'http://127.0.0.1:9', NODE_OPTIONS: '--inspect' };
  const host = new AudioCppHost({ dataDir: data, health, load, jobs, env, program: process.execPath, prefixArgs: [FIXTURE, log, mode], pollMs: 50, stopMs: 3000, availableMemory: () => ram.bytes, guardEveryMs: 40, onEvent: (e) => events.push(e), ...o.host });
  hosts.push(host);
  const read = () => (fs.existsSync(log) ? fs.readFileSync(log, 'utf8').trim().split('\n').filter(Boolean).map((l) => JSON.parse(l)) : []);
  const ledgerFile = path.join(data, 'voice', 'processes.json');
  return { dir, data, log, settings, host, events, calls, ram, read, serves: () => read().filter((e) => e.event === 'serve'), speeches: () => read().filter((e) => e.event === 'speech'), spoken: () => read().filter((e) => e.event === 'speech' && !e.loading), ledger: () => (fs.existsSync(ledgerFile) ? JSON.parse(fs.readFileSync(ledgerFile, 'utf8')) : undefined) };
}

const req = (s: Setup, keepWarmMinutes = 15) => ({ audiocpp: s.settings, keepWarmMinutes });
const speak = async (e: AudioCppEngine | ReturnType<typeof createSpeechEngine>, text: string, signal = new AbortController().signal) => {
  const chunks: Array<{ bytes: number; rate: number; at: number }> = [];
  const t0 = Date.now();
  const r = await e.speak({ text, voice: 'ignored' }, (pcm, rate) => chunks.push({ bytes: pcm.length, rate, at: Date.now() - t0 }), signal);
  return { r, chunks };
};

describe('audio.cpp settings', () => {
  it('defaults to the measured memory options and leaves speech.cpp the default engine', () => {
    expect(DEFAULT_VOICE_TALK.speech.engine).toBe('speechcpp');
    expect(DEFAULT_VOICE_TALK.speech.audiocpp).toEqual({ folder: '', model: '', voiceRef: '', diskExperts: true, expertCache: 48, contextLength: 2048 });
    expect(AUDIOCPP_MEASURED_OPTIONS).toEqual({ diskExperts: true, expertCache: 48, contextLength: 2048 });
    // what it needs is said in measured figures
    expect(SPEECH_NEEDS.audiocpp).toMatch(/NVIDIA graphics card with 16 GB or more: measured on an RTX 4080 SUPER .* 9\.7 GB of the card and 17 GB of the PC's memory/);
  });

  it('takes the memory options only from the allow-list, paths only as full paths of the right kind, and marks the paths PC-only', () => {
    expect(audioCppSchema.partial().safeParse({ expertCache: 96, contextLength: 4096, diskExperts: false }).success).toBe(true);
    for (const bad of [{ expertCache: 50 }, { contextLength: 3000 }, { expertCache: '48' }, { model: 'C:\\Models\\drama.bin' }, { voiceRef: 'C:\\Voices\\warm.mp3' }, { folder: 'relative\\folder' }, { pinExperts: true }]) expect([bad, audioCppSchema.partial().safeParse(bad).success]).toEqual([bad, false]);
    const patch = talkPatchSchema.parse({ speech: { engine: 'audiocpp', audiocpp: { folder: 'D:\\Voice\\audio.cpp', model: 'D:\\Voice\\drama.gguf', voiceRef: 'D:\\Voice\\a-ref.wav', expertCache: 24 } } });
    expect(talkPathsIn(patch).sort()).toEqual(['speech.audiocpp.folder', 'speech.audiocpp.model', 'speech.audiocpp.voiceRef']);
    expect(talkPathsIn(talkPatchSchema.parse({ speech: { audiocpp: { contextLength: 1024 } } }))).toEqual([]);
  });

  it('is kept and read back field by field; a file without it means what it meant before', () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-audiocpp-set-')); dirs.push(dir);
    const store = new VoiceSettingsStore(dir);
    store.updateTalk({ speech: { engine: 'audiocpp', audiocpp: { folder: 'D:\\Voice\\audio.cpp', expertCache: 96 } } });
    const again = new VoiceSettingsStore(dir).get().talk.speech;
    expect(again.engine).toBe('audiocpp');
    expect(again.audiocpp).toMatchObject({ folder: 'D:\\Voice\\audio.cpp', expertCache: 96, contextLength: 2048, diskExperts: true });
    // a damaged value keeps its default; an engine the build does not know keeps speech.cpp
    fs.writeFileSync(path.join(dir, 'voice', 'settings.json'), JSON.stringify({ version: 3, talk: { speech: { engine: 'futurecpp', audiocpp: { expertCache: 7, folder: 'D:\\x' } } } }));
    const read = new VoiceSettingsStore(dir).get().talk.speech;
    expect([read.engine, read.audiocpp.expertCache, read.audiocpp.folder]).toEqual(['speechcpp', 48, 'D:\\x']);
  });
});

describe('audio.cpp voices and files', () => {
  it('a voice reference is a .wav with its transcript beside it, read as one line; its name drops -ref', () => {
    const s = setup();
    const wav = path.join(s.dir, 'voices', 'warm-woman-ref.wav');
    expect(transcriptOf(wav)).toBe(path.join(s.dir, 'voices', 'warm-woman-ref.txt'));
    expect(readAudioCppVoice(wav)).toEqual({ path: wav, text: 'Hello there, this is how I sound.' });
    expect(voiceRefName(wav)).toBe('warm-woman');
    fs.writeFileSync(path.join(s.dir, 'voices', 'bright-ref.wav'), 'RIFF');
    expect(() => readAudioCppVoice(path.join(s.dir, 'voices', 'bright-ref.wav'))).toThrow(/has no transcript beside it: bright-ref\.txt should hold the words bright-ref\.wav says/);
    fs.writeFileSync(path.join(s.dir, 'voices', 'bright-ref.txt'), '  \n');
    expect(() => readAudioCppVoice(path.join(s.dir, 'voices', 'bright-ref.wav'))).toThrow(/transcript bright-ref\.txt is empty/);
    expect(() => readAudioCppVoice('voices\\warm.wav')).toThrow(/full path of a \.wav file/);
    fs.writeFileSync(path.join(s.dir, 'voices', 'bright-ref.txt'), 'Bright.');
    fs.writeFileSync(path.join(s.dir, 'voices', 'no-text.wav'), 'RIFF');
    fs.writeFileSync(path.join(s.dir, 'voices', 'warm.voice.gguf'), 'speech.cpp voice');
    expect(listAudioCppVoices(path.join(s.dir, 'voices')).map((v) => [v.name, v.engine, v.source])).toEqual([['bright', 'audiocpp', 'owner'], ['warm-woman', 'audiocpp', 'owner']]);
    expect(listAudioCppVoices(path.join(s.dir, 'missing'))).toEqual([]);
  });

  it('says in plain words what is missing before anything starts; the factory builds it only at the server the host started', () => {
    const s = setup();
    expect(audioCppProblem(s.settings)).toBeNull();
    expect(audioCppProblem({ ...s.settings, folder: '' })).toMatch(/^Choose the audio\.cpp program folder/);
    expect(audioCppProblem({ ...s.settings, folder: s.dir })).toMatch(/audiocpp_server\.exe was not found in/);
    expect(audioCppProblem({ ...s.settings, model: '' })).toMatch(/speech\.cpp's Drama 3 file does not load in it/);
    expect(audioCppProblem({ ...s.settings, model: path.join(s.dir, 'gone.gguf') })).toMatch(/package was not found/);
    expect(audioCppProblem({ ...s.settings, voiceRef: path.join(s.dir, 'voices', 'none.wav') })).toMatch(/voice reference was not found/);
    const speech: TalkSpeechSettings = { ...DEFAULT_VOICE_TALK.speech, engine: 'audiocpp', audiocpp: s.settings };
    expect(speechEngineProblem(speech)).toBeNull();
    expect(speechEngineProblem({ ...speech, audiocpp: { ...s.settings, folder: '' } })).toMatch(/^Choose the audio\.cpp program folder/);
    expect(() => createSpeechEngine(speech)).toThrow(/started by Lattice Aspect when a call begins/);
    const e = createSpeechEngine(speech, { at: { url: 'http://127.0.0.1:9' }, guard: false });
    expect([e.id, e.cues]).toEqual(['audiocpp', 'none']);
    expect(() => createSpeechEngine(speech, { at: { url: 'http://192.168.1.5:9' } })).toThrow(/must be on this PC/);
  });

  it('the config the host writes: loopback, CUDA, lazy load, one model, no web page, the allow-listed options, never pinned', () => {
    expect(audioCppConfig({ port: 4321, model: 'D:\\m.gguf', options: AUDIOCPP_MEASURED_OPTIONS })).toEqual({
      host: '127.0.0.1', port: 4321, backend: 'cuda', threads: 8, lazy_load: true, max_loaded_models: 1, idle_unload_ms: AUDIOCPP_IDLE_UNLOAD_MS, ui: false,
      models: [{ id: 'drama-3', family: 'fish_drama3', path: 'D:\\m.gguf', task: 'tts', mode: 'streaming',
        session_options: { moe_disk_experts: true, moe_pin_experts: false, moe_cpu_expert_layers: 0, moe_expert_cache_size: 48, 'fish_drama3.perf_mode': 'cuda_perf', 'fish_drama3.context_length': 2048 },
        default_request_options: { max_tokens: 1024, text_chunk_size: 300 } }],
    });
    // Drama 3 stays loaded longer than the longest keep-warm (120 minutes): the host's stop frees the card, never the server's
    // own unload in the middle of a kept-warm wait or a quiet call (it was ten minutes)
    expect(AUDIOCPP_IDLE_UNLOAD_MS).toBe(130 * 60_000);
    expect(AUDIOCPP_IDLE_UNLOAD_MS).toBeGreaterThan(120 * 60_000);
    expect(audioServerEnv({ PATH: 'x', OPENAI_API_KEY: 'k', HTTPS_PROXY: 'p' })).toMatchObject({ NO_COLOR: '1' });
    expect(Object.keys(audioServerEnv({ PATH: 'x', OPENAI_API_KEY: 'k', HTTPS_PROXY: 'p' }))).not.toContain('OPENAI_API_KEY');
  });
});

describe('the audio.cpp host and engine against a stand-in server', () => {
  it('starts the server with its own config on a free loopback port, owned first, an allow-listed environment, its identity recorded and its output logged; then speaks and stops', async () => {
    const s = setup();
    const lease = await s.host.acquire(req(s));
    const serve = s.serves()[0];
    expect(lease).toMatchObject({ url: `http://127.0.0.1:${serve.config.port}`, owned: true, voice: '' });
    expect(serve.argv).toEqual(['--config', path.join(s.data, 'voice', 'audiocpp', 'server.json')]);
    expect(serve.config).toMatchObject({ host: '127.0.0.1', backend: 'cuda', lazy_load: true, ui: false, models: [{ id: 'drama-3', path: s.settings.model, session_options: { moe_pin_experts: false, moe_expert_cache_size: 48 } }] });
    expect(serve.env).toEqual({ noColor: '1', keys: [] });
    expect(path.resolve(serve.cwd).toLowerCase()).toBe(path.resolve(s.settings.folder).toLowerCase());
    expect(s.calls[0]).toEqual(['own', expect.stringMatching(/^voice-audiocpp-/), serve.pid]);
    expect(s.ledger()).toEqual({ version: 1, processes: [{ kind: AUDIOCPP_PROCESS_KIND, pid: serve.pid, createdAt: CREATED, executable: process.execPath, url: lease.url, startedAt: expect.any(String), service: process.pid }] });
    const logs = fs.readdirSync(path.join(s.data, 'voice', 'audiocpp', 'logs'));
    expect(logs).toHaveLength(1);
    const text = fs.readFileSync(path.join(s.data, 'voice', 'audiocpp', 'logs', logs[0]!), 'utf8');
    expect(text).toMatch(/^\[agentic-os\] .* starting .* --config .*server\.json/);
    expect(text).toContain(`owned as PID ${serve.pid}; listening on ${lease.url}.`);
    await new Promise((r) => setTimeout(r, 100));
    expect(fs.readFileSync(path.join(s.data, 'voice', 'audiocpp', 'logs', logs[0]!), 'utf8')).toContain('audio.cpp 0.9.6');
    expect(s.host.status()).toMatchObject({ state: 'ready', owned: true, users: 1, url: lease.url });
    // the model was loaded before the lease: one short word whose sound was dropped, the only request but /health
    expect(s.speeches()).toEqual([expect.objectContaining({ loading: true, body: { model: 'drama-3', input: AUDIOCPP_LOAD_TEXT, response_format: 'pcm', stream_format: 'audio' } })]);
    expect(s.read().filter((e) => e.event === 'other' || e.event === 'load-route')).toEqual([]);
    expect(s.events.map((e) => e.state)).toEqual(['starting', 'starting', 'loading', 'ready']);
    expect(s.events[2]!.detail).toBe(AUDIOCPP_LOADING_DETAIL);
    expect(s.events[3]!.detail).toMatch(/^The voice is loaded \(Drama 3, \d+\.\d s\) and the audio\.cpp server is ready at http:\/\/127\.0\.0\.1:\d+\.$/);

    // the engine at that address: raw PCM at 44,100 Hz, the request audio.cpp takes, with the voice reference and its transcript
    const ref = path.join(s.dir, 'voices', 'warm-woman-ref.wav');
    const engine = new AudioCppEngine({ url: lease.url, voice: readAudioCppVoice(ref) });
    expect(await engine.health()).toBeNull();
    const { r, chunks } = await speak(engine, 'Two teams are working.');
    expect(r).toMatchObject({ aborted: false, rate: AUDIOCPP_RATE });
    expect(r.samples).toBe(40 * 882);
    expect(new Set(chunks.map((c) => c.rate))).toEqual(new Set([44100]));
    expect(s.spoken()[0].body).toEqual({ model: AUDIOCPP_MODEL_ID, input: 'Two teams are working.', response_format: 'pcm', stream_format: 'audio', voice_ref: { type: 'path', path: ref }, reference_text: 'Hello there, this is how I sound.' });
    expect((await engine.voices()).map((v) => v.name)).toEqual(['warm-woman']);
    // with no reference: the model's own voice, and no voice member at all
    await speak(new AudioCppEngine({ url: lease.url }), 'Hi.');
    expect(s.spoken()[1].body).toEqual({ model: 'drama-3', input: 'Hi.', response_format: 'pcm', stream_format: 'audio' });

    await s.host.stop();
    expect(await gone(serve.pid)).toBe(true);
    expect(s.ledger().processes).toEqual([]);
    expect(s.calls.map((c) => c[0])).toEqual(['own', 'force', 'endJob', 'detach']);
    expect(s.host.status()).toMatchObject({ state: 'idle', owned: false });
  });

  it('a slow first chunk is waited for; an error body is said in the server\'s words; a server that exits mid-stream is said plainly', async () => {
    const slow = setup('slow');
    const a = await slow.host.acquire(req(slow));
    const { r, chunks } = await speak(new AudioCppEngine({ url: a.url }), 'One two.');
    expect(r.aborted).toBe(false);
    expect(chunks[0]!.at).toBeGreaterThanOrEqual(350);
    const err = setup('error');
    const b = await err.host.acquire(req(err));
    await expect(speak(new AudioCppEngine({ url: b.url }), 'Hello.')).rejects.toThrow('The audio.cpp server refused the speech request (HTTP 500: the model could not be loaded).');
    const cut = setup('cut');
    const c = await cut.host.acquire(req(cut));
    await expect(speak(new AudioCppEngine({ url: c.url }), 'A longer reply that streams for a while.')).rejects.toThrow(/^The audio\.cpp server stopped in the middle of a piece \(the stream broke off\)\.$/);
  });

  it('the misfire guard wraps it as it wraps speech.cpp, and an aborted piece stops at once', async () => {
    const s = setup();
    const lease = await s.host.acquire(req(s));
    const guarded = createSpeechEngine({ ...DEFAULT_VOICE_TALK.speech, engine: 'audiocpp', audiocpp: s.settings }, { at: { url: lease.url } });
    expect(guarded.constructor.name).toBe('SpeechGuard');
    const { r } = await speak(guarded, 'Okay, that makes sense.');
    expect(r).toMatchObject({ aborted: false, rate: 44100 });
    const ctl = new AbortController(); ctl.abort();
    expect((await speak(new AudioCppEngine({ url: lease.url }), 'Never said.', ctl.signal)).r.aborted).toBe(true);
  });

  it('refuses to start with less RAM than it was measured to need, and the memory guard ends a running server and says why', async () => {
    const s = setup();
    s.ram.bytes = 12 * GIB;
    await expect(s.host.acquire(req(s))).rejects.toMatchObject({ reason: 'low_memory', message: 'The audio.cpp server was not started: it needs about 17.0 GiB of the PC\'s memory (RAM) while it runs, as measured, and only 12.0 GiB is available now. Close something large and try again.' });
    expect(s.serves()).toEqual([]);
    s.ram.bytes = 40 * GIB;
    const lease = await s.host.acquire(req(s));
    const pid = s.serves()[0].pid;
    s.ram.bytes = 2 * GIB;
    for (let i = 0; i < 100 && !s.events.some((e) => e.state === 'exited'); i++) await new Promise((r) => setTimeout(r, 20));
    expect(s.events.find((e) => e.state === 'exited')?.detail).toBe('The memory guard stopped the audio.cpp server: the PC had 2.0 GiB of RAM available, under the 4.0 GiB floor, at 2 readings in a row.');
    expect(await gone(pid)).toBe(true);
    expect(s.host.status()).toMatchObject({ owned: false, state: 'idle' });
    lease.release();
  });

  it('each start-up failure in plain words; a server that cannot be owned is ended; nothing is left recorded', async () => {
    const oom = setup('oom');
    await expect(oom.host.acquire(req(oom))).rejects.toThrow(/did not fit in the graphics card's memory/);
    const bind = setup('bind');
    await expect(bind.host.acquire(req(bind))).rejects.toMatchObject({ reason: 'port_busy' });
    const silent = setup('silent', { host: { readyMs: 600 } });
    await expect(silent.host.acquire(req(silent))).rejects.toThrow(/did not answer within 1 seconds, so it was stopped/);
    expect(await gone(silent.serves()[0].pid)).toBe(true);
    const unowned = setup('ok', { own: 'none' });
    await expect(unowned.host.acquire(req(unowned))).rejects.toThrow(/could not be placed in a Windows job the app owns/);
    // ended through its handle before it could listen (it may not even have written its first line)
    expect(unowned.calls.map((c) => c[0])).toEqual(['own', 'detach']);
    await new Promise((r) => setTimeout(r, 300));
    expect(unowned.read().filter((e) => e.event === 'listening')).toEqual([]);
    for (const s of [oom, bind, silent, unowned]) expect(s.ledger()?.processes ?? []).toEqual([]);
    const missing = setup('ok', { settings: { folder: '' } });
    await expect(missing.host.acquire(req(missing))).rejects.toMatchObject({ reason: 'program_missing' });
    expect(missing.serves()).toEqual([]);
  });

  it('kept warm and reused; other settings start it again once no call holds it; a crash ends the call', async () => {
    const timers: Array<{ fn: () => void; ms: number; cancelled: boolean }> = [];
    const s = setup('ok', { host: { timer: (fn, ms) => { const t = { fn, ms, cancelled: false }; timers.push(t); return { cancel: () => { t.cancelled = true; } }; } } });
    const first = await s.host.acquire(req(s, 15));
    first.release();
    expect(timers.at(-1)).toMatchObject({ ms: 15 * 60_000, cancelled: false });
    expect(s.host.status().state).toBe('warm');
    const again = await s.host.acquire(req(s, 15));
    expect(s.serves()).toHaveLength(1);
    await expect(s.host.acquire({ audiocpp: { ...s.settings, expertCache: 96 }, keepWarmMinutes: 15 })).rejects.toMatchObject({ reason: 'conflict' });
    again.release();
    const other = await s.host.acquire({ audiocpp: { ...s.settings, expertCache: 96 }, keepWarmMinutes: 0 });
    expect(s.serves()).toHaveLength(2);
    expect(s.serves()[1].config.models[0].session_options.moe_expert_cache_size).toBe(96);
    other.release();
    // keepWarm 0: stopped with the call
    for (let i = 0; i < 50 && s.host.status().owned; i++) await new Promise((r) => setTimeout(r, 20));
    expect(s.host.status().owned).toBe(false);

    // the stand-in crashes when the first piece after the load reaches it (an event, not a timer: until 2026-11-23 it crashed
    // 400 ms after it listened, which the load step could outlast), so the crash always comes after the lease
    const crash = setup('crash');
    const lease = await crash.host.acquire(req(crash));
    await speak(new AudioCppEngine({ url: lease.url }), 'Still there?').catch(() => undefined);
    for (let i = 0; i < 100 && !crash.events.some((e) => e.state === 'exited'); i++) await new Promise((r) => setTimeout(r, 20));
    expect(crash.read().filter((e) => e.event === 'crash')).toHaveLength(1);
    expect(crash.events.find((e) => e.state === 'exited')?.detail).toMatch(/^The audio\.cpp server stopped by itself \(exit code 5\)\. Its log is in /);
    lease.release();
  });

  it('recovery ends a server a previous run left only while its identity matches, and leaves other kinds and reused pids alone', async () => {
    const s = setup();
    const other = { kind: 'speech-server', pid: 4242, createdAt: '1', executable: 'C:\\speech\\speech.exe', url: 'http://127.0.0.1:8093', startedAt: 'x', service: 1 };
    const left = (pid: number) => ({ kind: AUDIOCPP_PROCESS_KIND, pid, createdAt: CREATED, executable: process.execPath, url: 'http://127.0.0.1:1', startedAt: 'x', service: 1 });
    fs.mkdirSync(path.join(s.data, 'voice'), { recursive: true });
    fs.writeFileSync(path.join(s.data, 'voice', 'processes.json'), JSON.stringify({ version: 1, processes: [other, left(11), left(22), left(33)] }));
    const seen: Array<[number, boolean]> = [];
    const inspect: SpeechHostInspect = async (pid, _e, end) => { seen.push([pid, end]); return pid === 11 ? { state: 'gone', identity: { pid, createdAt: CREATED, executable: process.execPath } } : pid === 22 ? { state: 'reused' } : { state: 'inaccessible' }; };
    const host = new AudioCppHost({ dataDir: s.data, health, load, inspect, availableMemory: () => 40 * GIB });
    hosts.push(host);
    expect(await host.recover()).toEqual({ ended: 1, dropped: 1, kept: 1 });
    expect(seen).toEqual([[11, true], [22, true], [33, true]]);
    expect(s.ledger().processes).toEqual([other, left(33)]);
  });

  it('the check says what is missing, that the app starts it with a call, what it needs in measured figures, and asks a running one', async () => {
    const s = setup();
    const brains = { list: () => [], get: () => undefined, locate: () => ({ missing: [] }), locateAsync: async () => ({ missing: [] }) } as unknown as Parameters<typeof checkTalk>[1]['brains'];
    const deps = (url?: string) => ({ brains, env: {}, earsAddon: () => null, engine: (speech: TalkSpeechSettings, at?: { url?: string }) => createSpeechEngine(speech, { guard: false, ...(at ? { at } : {}) }), audioUrl: () => url });
    const talk = { ...DEFAULT_VOICE_TALK, speech: { ...DEFAULT_VOICE_TALK.speech, engine: 'audiocpp' as const, audiocpp: s.settings } };
    const voicePart = async (t: typeof talk, url?: string) => (await checkTalk(t, deps(url))).parts.find((p) => p.id === 'speech')!;
    const idle = await voicePart(talk);
    expect(idle.ready).toBe(true);
    expect(idle.lines[0]).toBe('The audio.cpp server is not running now. Lattice Aspect starts it when a call begins and loads Drama 3 before the call goes live, which takes about 10 seconds, or nearer a minute the first time after the PC starts, while its package is read from the drive.');
    const warm15 = await voicePart({ ...talk, keepWarmMinutes: 15 });
    expect(warm15.lines[0]).toContain('; it is kept warm for 15 minutes after.');
    expect(idle.lines).toContain(SPEECH_NEEDS.audiocpp);
    expect(idle.lines).toContain('Drama 3 is under the Fish Audio Community License.');
    expect(idle.lines).toContain('No voice reference is chosen, so it speaks with the model’s own voice.');
    const missing = await voicePart({ ...talk, speech: { ...talk.speech, audiocpp: { ...s.settings, model: '' } } });
    expect([missing.ready, missing.lines[0]]).toEqual([false, expect.stringMatching(/^Choose audio\.cpp's Drama 3 package/)]);
    const lease = await s.host.acquire(req(s));
    const live = await voicePart({ ...talk, speech: { ...talk.speech, audiocpp: { ...s.settings, voiceRef: path.join(s.dir, 'voices', 'warm-woman-ref.wav') } } }, lease.url);
    expect(live.lines.slice(0, 2)).toEqual(['The audio.cpp server Lattice Aspect started is answering.', 'It speaks with the voice “warm-woman”, from its reference recording and transcript.']);
    // its voices are the references beside the chosen one
    const voices = await listVoices({ ...talk.speech, audiocpp: { ...s.settings, voiceRef: path.join(s.dir, 'voices', 'warm-woman-ref.wav') } }, deps());
    expect(voices).toMatchObject({ engine: 'audiocpp', chosen: path.join(s.dir, 'voices', 'warm-woman-ref.wav'), problem: null, voices: [{ name: 'warm-woman', source: 'owner' }] });
    expect((await listVoices(talk.speech, deps())).problem).toMatch(/^Choose a voice reference/);
  });

  it('a free loopback port is a real one, released at once', async () => {
    const p = await freeLoopbackPort();
    expect(p).toBeGreaterThan(0);
    // nothing listens there now: a second look may give the same port
    expect(await freeLoopbackPort()).toBeGreaterThan(0);
  });

  it('the load step: /health answers before the model, the lease waits for a slow load, says so meanwhile, and the first piece then speaks at once', async () => {
    // measured 2026-11-23: the real server answers /health at once and its first speech request loads Drama 3 (47.8 s after
    // a PC start); the stand-in's load is 700 ms
    const s = setup('ok,load=700');
    const t0 = Date.now();
    const pending = s.host.acquire(req(s));
    expect(await until(() => s.host.status().state === 'loading')).toBe(true);
    expect(s.host.status()).toMatchObject({ state: 'loading', detail: AUDIOCPP_LOADING_DETAIL, owned: true });
    expect(s.read().some((e) => e.event === 'listening')).toBe(true);
    const lease = await pending;
    expect(Date.now() - t0).toBeGreaterThanOrEqual(650);
    expect(s.host.status().state).toBe('ready');
    // the model was loaded once, before the lease; the first piece of the call is not the one that loads it
    const { chunks } = await speak(new AudioCppEngine({ url: lease.url }), 'Okay.');
    expect(chunks[0]!.at).toBeLessThan(500);
    expect(s.speeches().map((e) => e.loading)).toEqual([true, false]);
    expect(AUDIOCPP_LOADING_DETAIL).toBe('Loading the voice (Drama 3) into the graphics card: about 10 seconds, or about a minute the first time after the PC starts.');
    // its own limit, never the 60 s of one speech request: three minutes, about 3.5 times the measured cold load
    expect(AUDIOCPP_LOAD_LIMIT_MS).toBe(180_000);
    expect(AUDIOCPP_LOAD_LIMIT_MS).toBeGreaterThan(52_000 * 3);
    expect(OPENAI_SPEECH_REQUEST_LIMIT_MS).toBe(60_000);
    const log = fs.readdirSync(path.join(s.data, 'voice', 'audiocpp', 'logs'))[0]!;
    expect(fs.readFileSync(path.join(s.data, 'voice', 'audiocpp', 'logs', log), 'utf8')).toMatch(/Drama 3 loaded in \d+\.\d s\./);
  });

  it('a load past its own limit, a refused load and one that sends no sound each end the server and say why; nothing is left live or recorded', async () => {
    const slow = setup('ok,load=8000', { host: { loadMs: 1000 } });
    await expect(slow.host.acquire(req(slow))).rejects.toMatchObject({ reason: 'timeout', message: expect.stringMatching(/^The voice \(Drama 3\) did not finish loading within 1 second, so the audio\.cpp server was stopped\. After a PC start it was measured at about a minute; a slower drive takes longer\./) });
    expect(await gone(slow.serves()[0].pid)).toBe(true);
    const refused = setup('loadfail');
    await expect(refused.host.acquire(req(refused))).rejects.toMatchObject({ reason: 'load_failed', message: 'The audio.cpp server could not load the voice (Drama 3), so it was stopped: The audio.cpp server refused to load Drama 3 (HTTP 500: the model could not be loaded).' });
    expect(await gone(refused.serves()[0].pid)).toBe(true);
    const quiet = setup('nosound');
    await expect(quiet.host.acquire(req(quiet))).rejects.toMatchObject({ reason: 'load_failed', message: expect.stringMatching(/sent no sound for its first word\.$/) });
    for (const s of [slow, refused, quiet]) {
      expect(s.ledger()?.processes ?? []).toEqual([]);
      expect(s.host.status()).toMatchObject({ owned: false, users: 0 });
      expect(s.events.at(-1)?.state).toBe('failed');
    }
  });

  it('the memory guard watches the load: low RAM while Drama 3 loads ends the server and the call is told why', async () => {
    const s = setup('ok,load=4000');
    const pending = s.host.acquire(req(s));
    expect(await until(() => s.host.status().state === 'loading')).toBe(true);
    s.ram.bytes = 2 * GIB;
    await expect(pending).rejects.toMatchObject({ reason: 'low_memory', message: 'The memory guard stopped the audio.cpp server: the PC had 2.0 GiB of RAM available, under the 4.0 GiB floor, at 2 readings in a row.' });
    expect(await gone(s.serves()[0].pid)).toBe(true);
  });

  it('a call that asks while a load is under way waits for that same load, is told so, and is bounded by the load\'s limit', async () => {
    // the first call leaves while Drama 3 loads: the load goes on (the server becomes warm), and the next call joins it
    const s = setup('ok,load=900');
    const first = new AbortController();
    const a = s.host.acquire(req(s), first.signal);
    expect(await until(() => s.host.status().state === 'loading')).toBe(true);
    first.abort();
    await expect(a).rejects.toMatchObject({ reason: 'cancelled' });
    const b = await s.host.acquire(req(s));
    expect(s.events.some((e) => e.state === 'loading' && e.detail === AUDIOCPP_STILL_LOADING)).toBe(true);
    expect([s.serves().length, s.speeches().filter((e) => e.loading).length]).toEqual([1, 1]);
    const { chunks } = await speak(new AudioCppEngine({ url: b.url }), 'Hello again.');
    expect(chunks[0]!.at).toBeLessThan(500);
    b.release();
    // bounded: a load that never finishes ends at its limit for the call that waits too
    const stuck = setup('ok,load=8000', { host: { loadMs: 1200 } });
    const c = new AbortController();
    const first2 = stuck.host.acquire(req(stuck), c.signal);
    expect(await until(() => stuck.host.status().state === 'loading')).toBe(true);
    c.abort();
    await expect(first2).rejects.toMatchObject({ reason: 'cancelled' });
    await expect(stuck.host.acquire(req(stuck))).rejects.toMatchObject({ reason: 'timeout' });
    expect(await gone(stuck.serves()[0].pid)).toBe(true);
  });

  it('the load route (the check script\'s --try-load-route): offered, it loads with no sound; not offered, the spoken word loads it', async () => {
    let result: AudioCppLoad | undefined;
    const viaRoute: AudioCppHostOptions['load'] = async (url, signal) => { result = await loadAudioCppModel(url, signal, { route: true }); return result; };
    const offered = setup('route,load=300', { host: { load: viaRoute } });
    const a = await offered.host.acquire(req(offered));
    expect(result).toMatchObject({ via: 'route', route: 'HTTP 200' });
    expect(result!.ms).toBeGreaterThanOrEqual(250);
    expect(offered.read().filter((e) => e.event === 'load-route').map((e) => e.body)).toEqual([{ model: 'drama-3' }]);
    expect(offered.speeches()).toEqual([]);
    a.release();
    const refused = setup('ok', { host: { load: viaRoute } });
    await refused.host.acquire(req(refused));
    expect(result).toMatchObject({ via: 'speech', route: 'HTTP 404: not found' });
    expect(refused.speeches().map((e) => e.loading)).toEqual([true]);
  });

  it('speech.cpp and the plain OpenAI-compatible engine are unchanged: no load word, health then the piece itself, the 60 s limit', async () => {
    const seen: string[] = [];
    const stub = http.createServer((q, r) => {
      seen.push(`${q.method} ${q.url}`);
      q.resume();
      q.on('end', () => {
        if (q.url === '/health') { r.writeHead(200, { 'content-type': 'application/json' }); r.end('{"status":"ok"}'); return; }
        r.writeHead(200, { 'content-type': 'application/octet-stream', 'x-sample-rate': '24000' }); r.end(Buffer.alloc(4800));
      });
    });
    await new Promise<void>((ok) => stub.listen(0, '127.0.0.1', () => ok()));
    try {
      const url = `http://127.0.0.1:${(stub.address() as { port: number }).port}`;
      const plain = new OpenAiCompatibleEngine({ url, model: 'kokoro', sampleRate: 24000 });
      expect(await plain.health()).toBeNull();
      await speak(plain, 'Hello.');
      expect(seen).toEqual(['GET /health', 'POST /v1/audio/speech']);
      seen.length = 0;
      const cpp = new SpeechCppEngine({ url });
      expect(await cpp.health()).toBeNull();
      await speak(cpp, 'Hello.').catch(() => undefined);
      expect(seen).toEqual(['GET /health', 'POST /v1/audio/speech']);
      expect(OPENAI_SPEECH_REQUEST_LIMIT_MS).toBe(60_000);
    } finally { await new Promise((ok) => stub.close(() => ok(undefined))); }
  });

  it('a spawn that never starts is said plainly, and no record is left', async () => {
    const bad: SpeechHostSpawn = (_cmd, args, o) => { const c = spawn(path.join(os.tmpdir(), 'no-such-audiocpp.exe'), args, o); strays.push(c); return c; };
    const s = setup('ok', { host: { spawn: bad } });
    await expect(s.host.acquire(req(s))).rejects.toMatchObject({ reason: 'program_missing' });
    expect(s.ledger()?.processes ?? []).toEqual([]);
  });
});
