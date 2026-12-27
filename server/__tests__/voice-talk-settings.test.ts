import fs from 'node:fs';
import http from 'node:http';
import type { AddressInfo } from 'node:net';
import path from 'node:path';
import { Hono } from 'hono';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import { call, testApp, tmpDir } from './helpers.js';
import type { AppContext } from '../app.js';
import { brainRegistry } from '../voice/talk/brain/registry.js';
import { ASR_FILES, VAD_FILES } from '../voice/talk/ears.js';
import { registerTalkRoutes } from '../voice/talk/talk-api.js';
import { talkBrainSchema } from '../voice/settings.js';
import type { RuntimeModel } from '../../shared/unified.js';
import type { TalkCheckDeps } from '../voice/talk/talk-check.js';
import type { BrainRuntime, VoiceBrain } from '../voice/talk/types.js';
import { moduleOffText } from '../../shared/modules.js';
import { DEFAULT_VOICE_TALK } from '../../shared/voice.js';
import type { TalkCheck, TalkModelsView, TalkVoicesView, VoiceTalkView } from '../../shared/voice-talk-settings.js';

/**
 * Voice talk's settings routes (2026-11-17; qa/voice-proof/BUILD-PLAN.md, package I): the settings view, the check and
 * the voices, with the module on and off, the page key on the change, program and model paths refused through the remote
 * door, a runtime with no brain and ElevenLabs refused before anything is saved, and the check's sentences for each part.
 * Every part is a stand-in: a brain runtime that is only looked for (and fails the test if it is ever made), the
 * speech-recognition library's presence, model folders made here, and a speech server on an ephemeral port of 127.0.0.1.
 * Nothing starts a CLI, loads a model or reaches beyond loopback.
 */

const LOCAL = 'http://127.0.0.1:4871', DOOR = 'https://pc.example.ts.net';
const stops: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });
const app = (opts: Parameters<typeof testApp>[0] = {}) => { const t = testApp(opts); stops.push(() => t.ctx.voice?.stop()); return t; };
const approval = (ctx: AppContext, origin = LOCAL) => ({ origin, 'x-agentic-os-approval': ctx.orchestration.approvalToken });

/** A runtime that can only be looked for: making a brain from it during a check would be starting one. */
function standInRuntime(id: BrainRuntime['id'], missing: string[] = []) {
  const seen = { located: 0, created: 0 };
  const runtime: BrainRuntime = { id, locate: () => { seen.located++; return { missing }; }, create: (): VoiceBrain => { seen.created++; throw new Error('a check must never make a brain'); } };
  return { runtime, seen };
}

/** The talk routes on a listener of their own: the PC's (door false) or the remote door's. */
function routes(ctx: AppContext, deps: Partial<TalkCheckDeps>, door = false) {
  const h = new Hono();
  const origin = door ? DOOR : LOCAL;
  h.use('*', async (c, next) => { c.set('listener', { door, origins: [origin] }); await next(); });
  registerTalkRoutes(h, ctx, { env: {}, earsAddon: () => null, ...deps });
  const send = async <T = unknown>(method: string, url: string, b?: unknown, key = true): Promise<{ status: number; json: T }> => {
    const res = await h.request(`${origin}${url}`, { method, headers: { ...(b !== undefined ? { 'content-type': 'application/json' } : {}), ...(key ? approval(ctx, origin) : {}) }, ...(b !== undefined ? { body: JSON.stringify(b) } : {}) });
    return { status: res.status, json: (await res.json()) as T };
  };
  return { get: <T>(url: string) => send<T>('GET', url, undefined, false), patch: <T>(b: unknown, key = true) => send<T>('PATCH', '/voice/talk/settings', b, key) };
}

/** Model folders on disk: each with all, some or none of its files. */
function earFolders(o: { vad?: 'all' | 'none'; asr?: 'all' | 'some' | 'none' } = {}) {
  const root = tmpDir('aos-talk-ears-'), vad = path.join(root, 'silero'), asr = path.join(root, 'parakeet');
  fs.mkdirSync(vad); fs.mkdirSync(asr);
  if ((o.vad ?? 'all') === 'all') for (const f of VAD_FILES) fs.writeFileSync(path.join(vad, f), 'x');
  const asrFiles = o.asr === 'none' ? [] : o.asr === 'some' ? ASR_FILES.slice(0, 2) : ASR_FILES;
  for (const f of asrFiles) fs.writeFileSync(path.join(asr, f), 'x');
  return { root, vad, asr };
}

// ---------------------------------------------------------------- the stand-in speech server

let server: http.Server, speechUrl = '', downUrl = '';
let voices: Array<{ name: string; description?: string }> = [];
const asked: string[] = [];

beforeAll(async () => {
  server = http.createServer((req, res) => {
    asked.push(`${req.method} ${req.url}`);
    if (req.url === '/health') { res.writeHead(200, { 'Content-Type': 'application/json' }).end('{"status":"ok"}'); return; }
    if (req.url === '/v1/models') { res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'drama3', speech: { task: 'synthesis', voices } }] })); return; }
    if (req.url === '/v1/audio/voices') { res.writeHead(200, { 'Content-Type': 'application/json' }).end(JSON.stringify({ voices: voices.map((v) => v.name) })); return; }
    res.writeHead(404).end();
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  speechUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  // a port nothing listens on: taken, then let go
  const gone = http.createServer();
  await new Promise<void>((resolve) => gone.listen(0, '127.0.0.1', resolve));
  downUrl = `http://127.0.0.1:${(gone.address() as AddressInfo).port}`;
  await new Promise((r) => gone.close(r));
});
afterAll(async () => { server.closeAllConnections(); await new Promise((r) => server.close(r)); });
beforeEach(() => { voices = [{ name: 'none' }, { name: 'warm', description: 'speakers 0 and 1' }]; asked.length = 0; });

const part = (check: TalkCheck, id: 'ears' | 'brain' | 'speech') => check.parts.find((p) => p.id === id)!;

describe('the module', () => {
  it('on: the settings view says which paths may be changed here, every brain runtime and the engines offered', async () => {
    const { app: a } = app();
    const got = await call(a, 'GET', '/api/voice/talk/settings');
    expect(got.status).toBe(200);
    const v = got.json as VoiceTalkView;
    expect(v).toMatchObject({ path: 'live', talk: DEFAULT_VOICE_TALK, viaDoor: false, engines: ['speechcpp', 'audiocpp', 'kokoro', 'openai-compatible'] });
    expect(v.brains.map((b) => b.id)).toEqual(['codex', 'claude', 'local']);
    // the service's registry holds Codex and Claude (packages F1 and F2): both can be chosen
    expect(v.brains).toEqual([{ id: 'codex', name: 'Codex', available: true }, { id: 'claude', name: 'Claude', available: true }, { id: 'local', name: 'Local model', available: true }]);
  });

  it('off: the check and the voices say so in the shared shape, like the settings', async () => {
    const { app: a } = app({ modulesOff: ['voice-talk'] });
    const off = { error: moduleOffText('voice-talk'), code: 'MODULE_OFF', module: 'voice-talk' };
    for (const url of ['/api/voice/talk/check', '/api/voice/talk/voices', '/api/voice/talk/settings']) expect([url, await call(a, 'GET', url)]).toEqual([url, { status: 404, json: off }]);
  });
});

describe('a change', () => {
  it('needs the current page: no approval, nothing saved', async () => {
    const { ctx } = app();
    const r = routes(ctx, {});
    const refused = await r.patch({ path: 'talk' }, false);
    expect(refused.status).toBe(403);
    expect(ctx.voice!.settings.get().path).toBe('live');
    const saved = await r.patch<VoiceTalkView>({ path: 'talk', keepWarmMinutes: 5 });
    expect(saved.status).toBe(200);
    expect(saved.json).toMatchObject({ path: 'talk', viaDoor: false, talk: { keepWarmMinutes: 5 } });
  });

  it('through the remote door: paths are refused and shown, the rest is changed, and the check and voices answer', async () => {
    const { ctx } = app();
    const codex = standInRuntime('codex');
    const door = routes(ctx, { brains: brainRegistry([codex.runtime]) }, true);
    for (const patch of [{ speech: { speechcpp: { program: 'C:\\Tools\\speech.exe' } } }, { speech: { speechcpp: { model: 'C:\\Models\\drama.gguf' } } }, { speech: { speechcpp: { voiceFile: '' } } }, { ears: { vadFolder: 'C:\\Models\\silero' } }, { ears: { asrFolder: '' } }]) {
      const r = await door.patch<{ error: string }>(patch);
      expect([patch, r.status, r.json.error]).toEqual([patch, 403, 'Program and model paths can only be changed on the PC.']);
    }
    expect(ctx.voice!.settings.get().talk).toEqual(DEFAULT_VOICE_TALK);
    const ok = await door.patch<VoiceTalkView>({ path: 'talk', speech: { speechcpp: { url: downUrl, device: 'Vulkan2' } }, keepWarmMinutes: 30 });
    expect(ok.status).toBe(200);
    expect(ok.json).toMatchObject({ viaDoor: true, path: 'talk', talk: { speech: { speechcpp: { url: downUrl, device: 'Vulkan2' } }, keepWarmMinutes: 30 } });
    // speech.cpp's delivery settings (2026-11-18) are not paths: changed through the door too, the rest kept
    const delivery = await door.patch<VoiceTalkView>({ speech: { speechcpp: { cues: false, temperature: 0.7, pieces: 'longer' } } });
    expect(delivery.status).toBe(200);
    expect(delivery.json.talk.speech.speechcpp).toEqual({ ...DEFAULT_VOICE_TALK.speech.speechcpp, url: downUrl, device: 'Vulkan2', cues: false, temperature: 0.7, pieces: 'longer' });
    const bad = await door.patch<{ error: string }>({ speech: { speechcpp: { temperature: 5 } } });
    expect(bad.status).toBe(400);
    expect(ctx.voice!.settings.get().talk.speech.speechcpp.temperature).toBe(0.7);
    expect((await door.get<VoiceTalkView>('/voice/talk/settings')).json.viaDoor).toBe(true);
    expect((await door.get('/voice/talk/check')).status).toBe(200);
    expect((await door.get('/voice/talk/voices')).status).toBe(200);
  });

  it('ElevenLabs is not available yet: choosing it, or any of its settings, is refused and nothing is saved', async () => {
    const { ctx } = app();
    const r = routes(ctx, {});
    for (const patch of [{ speech: { engine: 'elevenlabs' } }, { speech: { elevenlabs: { voice: 'Voice123' } } }, { path: 'talk', speech: { engine: 'elevenlabs', elevenlabs: { model: 'eleven_v3' } } }]) {
      const res = await r.patch<{ error: string; code: string }>(patch);
      expect([patch, res.status, res.json.code, res.json.error]).toEqual([patch, 503, 'UNAVAILABLE', 'ElevenLabs is not available yet. Choose speech.cpp or a speech server on this PC.']);
    }
    expect(ctx.voice!.settings.get()).toMatchObject({ path: 'live', talk: DEFAULT_VOICE_TALK });
  });

  it('a runtime with no brain yet is refused in plain words; a registered one is saved', async () => {
    const { ctx } = app();
    const r = routes(ctx, { brains: brainRegistry([standInRuntime('codex').runtime]) });
    const refused = await r.patch<{ error: string }>({ brain: { runtime: 'claude' } });
    expect([refused.status, refused.json.error]).toEqual([503, "Claude cannot be a voice call's brain yet. Choose Codex."]);
    expect(ctx.voice!.settings.get().talk.brain.runtime).toBe('codex');
    const view = await r.patch<VoiceTalkView>({ brain: { runtime: 'codex', model: 'gpt-6.1-terra', effort: 'medium' } });
    expect(view.status).toBe(200);
    expect(view.json.brains).toEqual([{ id: 'codex', name: 'Codex', available: true }, { id: 'claude', name: 'Claude', available: false }, { id: 'local', name: 'Local model', available: false }]);
  });

  it('changing the brain\'s runtime takes that runtime\'s own model and effort, unless the same change names them', async () => {
    const { ctx, config } = app();
    const r = routes(ctx, {});
    expect((await r.patch<VoiceTalkView>({ brain: { runtime: 'claude' } })).json.talk.brain).toEqual({ runtime: 'claude', model: 'haiku', effort: '', endpoint: '' });
    expect((await r.patch<VoiceTalkView>({ brain: { runtime: 'codex', effort: 'medium' } })).json.talk.brain).toEqual({ runtime: 'codex', model: 'gpt-6.1-terra', effort: 'medium', endpoint: '' });
    // the same runtime: only what the change names
    expect((await r.patch<VoiceTalkView>({ brain: { runtime: 'codex', model: 'gpt-6.1-terra-mini' } })).json.talk.brain).toEqual({ runtime: 'codex', model: 'gpt-6.1-terra-mini', effort: 'medium', endpoint: '' });
    // a settings file naming Claude with no model or effort reads Claude's own, never Codex's
    const file = path.join(config.dataDir, 'voice', 'settings.json');
    const saved = JSON.parse(fs.readFileSync(file, 'utf8'));
    fs.writeFileSync(file, JSON.stringify({ ...saved, talk: { ...saved.talk, brain: { runtime: 'claude' } } }));
    const { VoiceSettingsStore } = await import('../voice/settings.js');
    expect(new VoiceSettingsStore(config.dataDir).get().talk.brain).toEqual({ runtime: 'claude', model: 'haiku', effort: '', endpoint: '' });
  });
});

describe('the check', () => {
  it('nothing set up: what to do for each part, in plain words, with no brain made and no file or function name', async () => {
    const { ctx } = app();
    const codex = standInRuntime('codex', ['This voice call needs Codex. Install it, then check again.']);
    const r = routes(ctx, { brains: brainRegistry([codex.runtime]), earsAddon: () => 'missing' });
    await r.patch({ speech: { speechcpp: { url: downUrl } } });
    const { status, json: check } = await r.get<TalkCheck>('/voice/talk/check');
    expect(status).toBe(200);
    expect(check.ready).toBe(false);
    expect(check.parts.map((p) => [p.id, p.title, p.ready])).toEqual([['ears', 'Hearing', false], ['brain', 'The brain', false], ['speech', 'The voice', false]]);
    expect(part(check, 'ears').lines).toEqual([
      'The speech-recognition library is missing from this copy of Lattice Aspect. Install Lattice Aspect again to bring it back.',
      'Choose the folder that holds the voice-activity model (Silero VAD, from the sherpa-onnx releases).',
      'Choose the folder that holds the speech-recognition model (Parakeet TDT 0.6B v2 (int8), from the sherpa-onnx releases).',
    ]);
    // the brain CLI is missing: said as the runtime says it, and the brain was only looked for
    expect(part(check, 'brain').lines).toEqual(['This voice call needs Codex. Install it, then check again.']);
    expect(check.brains).toEqual([{ id: 'codex', name: 'Codex', available: true, missing: [expect.stringContaining('needs Codex')] }, { id: 'claude', name: 'Claude', available: false, missing: ["Claude cannot be a voice call's brain yet."] }, { id: 'local', name: 'Local model', available: false, missing: ["Local model cannot be a voice call's brain yet."] }]);
    expect(codex.seen).toEqual({ located: 1, created: 0 });
    // The owner runs the server himself and it is down
    expect(part(check, 'speech').lines).toEqual([`The speech.cpp server is not answering at ${downUrl}.`, 'Start your speech server, then check again.']);
    expect(JSON.stringify(check.parts)).not.toMatch(/\.ts\b|talk-check|checkEars|speechEngineProblem|locate\(/);
  });

  it('the ears: a folder that is gone or holds only part of its model is named as what to choose; both in place is ready', async () => {
    const { ctx } = app();
    const r = routes(ctx, { brains: brainRegistry([standInRuntime('codex').runtime]) });
    const some = earFolders({ asr: 'some' });
    await r.patch({ ears: { vadFolder: path.join(some.root, 'nowhere'), asrFolder: some.asr }, speech: { speechcpp: { url: downUrl } } });
    const lines = part((await r.get<TalkCheck>('/voice/talk/check')).json, 'ears').lines;
    expect(lines).toEqual([
      'The folder chosen for the voice-activity model is not there any more. Choose the folder that holds the voice-activity model (Silero VAD, from the sherpa-onnx releases).',
      'The folder chosen for the speech-recognition model does not hold the whole model: 2 of its 4 files are missing. Choose the folder that holds the speech-recognition model (Parakeet TDT 0.6B v2 (int8), from the sherpa-onnx releases).',
    ]);
    const all = earFolders();
    await r.patch({ ears: { vadFolder: all.vad, asrFolder: all.asr } });
    const ears = part((await r.get<TalkCheck>('/voice/talk/check')).json, 'ears');
    expect(ears).toEqual({ id: 'ears', title: 'Hearing', ready: true, lines: ['The voice-activity model is in place.', 'The speech-recognition model is in place.', 'Hearing is ready. The models load when a call starts, not before.'] });
  });

  it('the brain: a registered runtime with nothing missing is ready and named with its model; a chosen runtime with no brain is not', async () => {
    const { ctx } = app();
    const codex = standInRuntime('codex');
    const r = routes(ctx, { brains: brainRegistry([codex.runtime]) });
    await r.patch({ brain: { model: 'gpt-6.1-terra', effort: 'low' }, speech: { speechcpp: { url: downUrl } } });
    expect(part((await r.get<TalkCheck>('/voice/talk/check')).json, 'brain')).toEqual({ id: 'brain', title: 'The brain', ready: true, lines: ['Codex is ready to be the brain, with the model gpt-6.1-terra at low effort. It starts when a call begins, not before.'] });
    // a settings file that names Claude from before this check existed
    ctx.voice!.settings.updateTalk({ brain: { runtime: 'claude' } });
    expect(part((await r.get<TalkCheck>('/voice/talk/check')).json, 'brain').lines).toEqual(["Claude cannot be a voice call's brain yet. Choose Codex."]);
    expect(codex.seen.created).toBe(0);
  });

  it('speech.cpp up: the server answers, its voices are listed, and a voice file it does not offer is said', async () => {
    const { ctx } = app();
    const r = routes(ctx, { brains: brainRegistry([standInRuntime('codex').runtime]) });
    await r.patch({ speech: { speechcpp: { url: speechUrl } } });
    let speech = part((await r.get<TalkCheck>('/voice/talk/check')).json, 'speech');
    expect(speech).toEqual({ id: 'speech', title: 'The voice', ready: true, lines: ['The speech server is answering.', 'It offers 2 voices: none, warm.', 'No voice file is chosen, so the model picks a voice.', 'The voice is ready.'] });
    expect(asked).toEqual(['GET /health', 'GET /v1/models']);
    const dir = tmpDir('aos-talk-voice-'), file = path.join(dir, 'cold.voice.gguf');
    fs.writeFileSync(file, 'x');
    await r.patch({ speech: { speechcpp: { voiceFile: file } } });
    speech = part((await r.get<TalkCheck>('/voice/talk/check')).json, 'speech');
    expect(speech.ready).toBe(false);
    expect(speech.lines).toContain('The server does not offer the voice “cold” from the voice file you chose. Add it when you start your server, or choose another voice file.');
    // nothing but health and the voice list was asked of it: no speech was made
    expect(asked.every((a) => a === 'GET /health' || a === 'GET /v1/models')).toBe(true);
    // a built-in speaker (2026-11-18), with no voice file: one the server offers is ready, one it does not is said as a speaker
    await r.patch({ speech: { speechcpp: { voiceFile: '', speaker: 'warm' } } });
    speech = part((await r.get<TalkCheck>('/voice/talk/check')).json, 'speech');
    expect(speech).toMatchObject({ ready: true, lines: ['The speech server is answering.', 'It offers 2 voices: none, warm.', 'The voice is ready.'] });
    expect((await r.get<TalkVoicesView>('/voice/talk/voices')).json).toMatchObject({ engine: 'speechcpp', chosen: 'warm' });
    await r.patch({ speech: { speechcpp: { speaker: 'sohee' } } });
    speech = part((await r.get<TalkCheck>('/voice/talk/check')).json, 'speech');
    expect(speech.ready).toBe(false);
    expect(speech.lines).toContain('The server does not offer the speaker “sohee”. Choose one of the voices above, or a voice file.');
    expect(asked.every((a) => a === 'GET /health' || a === 'GET /v1/models')).toBe(true);
  });

  it('speech.cpp run by Lattice Aspect: down is not a fault, its files are checked, and missing ones are what to choose', async () => {
    const { ctx } = app();
    const r = routes(ctx, { brains: brainRegistry([standInRuntime('codex').runtime]) });
    const dir = tmpDir('aos-talk-sp-'), program = path.join(dir, 'speech.exe'), model = path.join(dir, 'drama.gguf');
    fs.writeFileSync(program, 'x'); fs.writeFileSync(model, 'x');
    await r.patch({ speech: { speechcpp: { url: downUrl, program, model } }, keepWarmMinutes: 15 });
    expect(part((await r.get<TalkCheck>('/voice/talk/check')).json, 'speech')).toEqual({ id: 'speech', title: 'The voice', ready: true, lines: ['The speech server is not running now. Lattice Aspect starts it when a call begins and keeps it warm for 15 minutes after.', 'The voice is ready to start.'] });
    fs.rmSync(model);
    await r.patch({ speech: { speechcpp: { voiceFile: path.join(dir, 'gone.voice.gguf') } } });
    const speech = part((await r.get<TalkCheck>('/voice/talk/check')).json, 'speech');
    expect(speech.ready).toBe(false);
    expect(speech.lines.slice(0, 2)).toEqual(['The speech model file you chose is not there any more. Choose it again.', 'The voice file you chose is not there any more. Choose it again, or clear it to let the model pick a voice.']);
    await r.patch({ speech: { speechcpp: { model: '' } } });
    expect(part((await r.get<TalkCheck>('/voice/talk/check')).json, 'speech').lines).toContain('Choose the speech model file Lattice Aspect starts the server with.');
  });

  it('a speech server on this PC: no address is what to enter; with one, its voices and the chosen voice', async () => {
    const { ctx } = app();
    const r = routes(ctx, { brains: brainRegistry([standInRuntime('codex').runtime]) });
    await r.patch({ speech: { engine: 'openai-compatible' } });
    expect(part((await r.get<TalkCheck>('/voice/talk/check')).json, 'speech')).toEqual({ id: 'speech', title: 'The voice', ready: false, lines: ['Enter the address of the speech server on this PC, such as http://127.0.0.1:8880.'] });
    expect((await r.get<TalkVoicesView>('/voice/talk/voices')).json).toEqual({ engine: 'openai-compatible', chosen: '', voices: [], problem: 'Enter the address of the speech server on this PC first.' });
    await r.patch({ speech: { openaiCompatible: { url: speechUrl, voice: 'warm' } } });
    const speech = part((await r.get<TalkCheck>('/voice/talk/check')).json, 'speech');
    expect(speech.ready).toBe(true);
    expect(speech.lines).toEqual(['The speech server is answering.', 'It offers 2 voices: none, warm.', 'The voice is ready.']);
    await r.patch({ speech: { openaiCompatible: { voice: 'bright' } } });
    expect(part((await r.get<TalkCheck>('/voice/talk/check')).json, 'speech')).toMatchObject({ ready: false, lines: expect.arrayContaining(['The server does not offer the voice “bright”. Choose one of its voices.']) });
  });

  it('a settings file that still names ElevenLabs: the check says it is not available yet', async () => {
    const { ctx } = app();
    ctx.voice!.settings.updateTalk({ speech: { engine: 'elevenlabs' } });
    const r = routes(ctx, { brains: brainRegistry([standInRuntime('codex').runtime]) });
    const check = (await r.get<TalkCheck>('/voice/talk/check')).json;
    expect(part(check, 'speech')).toEqual({ id: 'speech', title: 'The voice', ready: false, lines: ['ElevenLabs is not available yet. Choose speech.cpp or a speech server on this PC.'] });
    expect((await r.get<TalkVoicesView>('/voice/talk/voices')).json).toMatchObject({ engine: 'elevenlabs', voices: [], problem: expect.stringContaining('not available yet') });
  });
});

describe('the brain\'s models', () => {
  // rows as each CLI's catalog gives them (shapes from the managed adapters: Codex's model/list, claudeCatalog's merge)
  const CODEX: RuntimeModel[] = [
    { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], images: true },
    { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], images: true },
    { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], images: true },
    { id: 'gpt-6-luna', label: 'GPT-6-Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], images: true },
  ];
  const CLAUDE: RuntimeModel[] = [
    { id: 'claude-opus-5-5', label: 'Opus 5.5 (default)', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], images: true, aliases: ['default', 'opus'] },
    { id: 'claude-opus-5-5[1m]', label: 'Opus 5.5 (1M context)', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], images: true, aliases: ['opus[1m]'] },
    { id: 'claude-sonnet-5', label: 'Sonnet 5', efforts: ['low', 'medium', 'high'], images: true, aliases: ['sonnet'] },
    { id: 'claude-haiku-5-5', label: 'Haiku 5.5', efforts: [], images: true, aliases: ['haiku'] },
    { id: 'claude-fable-1', label: 'Fable', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], images: true, aliases: ['fable'] },
  ];
  /** Both CLIs as brains that can only be looked for and asked for their models. */
  const stand = (answer: (runtime: string) => Promise<RuntimeModel[]>, now?: () => number) => { const asked: string[] = []; const brains = brainRegistry((['codex', 'claude'] as const).map((id) => ({ ...standInRuntime(id).runtime, models: () => { asked.push(id); return answer(id); } })), now ? { now } : {}); return { brains, asked }; };

  it('lists every row the brain\'s runtime gives, as given, for the runtime asked or the saved one, with no account chosen in New agent (2026-12-25)', async () => {
    const { ctx } = app();
    // a new install: the managed sessions have no Claude account choice, so their own catalog has no list; the picker does
    expect((await ctx.agents.managed!.catalog('claude')).models).toEqual([]);
    const s = stand(async (runtime) => (runtime === 'codex' ? CODEX : CLAUDE));
    const r = routes(ctx, { brains: s.brains });
    expect((await r.get<TalkModelsView>('/voice/talk/models')).json).toEqual({ runtime: 'codex', models: CODEX, problem: null });
    expect((await r.get<TalkModelsView>('/voice/talk/models?runtime=claude')).json).toEqual({ runtime: 'claude', models: CLAUDE, problem: null });
    expect(s.asked).toEqual(['codex', 'claude']);
  });

  it('a list that cannot be read says why in plain words and never asks for a model to be typed; it is asked again, and a good one is kept a minute', async () => {
    const { ctx } = app();
    let at = 1_000_000, answer: () => Promise<RuntimeModel[]> = async () => { throw new Error('Codex is not signed in'); };
    const s = stand(() => answer(), () => at), r = routes(ctx, { brains: s.brains });
    const ask = async () => (await r.get<TalkModelsView>('/voice/talk/models')).json;
    expect(await ask()).toEqual({ runtime: 'codex', models: [], problem: 'Codex’s models could not be listed. Codex is not signed in.' });
    answer = async () => [];
    expect(await ask()).toEqual({ runtime: 'codex', models: [], problem: 'Codex listed no models.' });
    answer = async () => CODEX;
    expect((await ask()).models).toEqual(CODEX);
    at += 59_000;
    await ask();
    expect(s.asked).toHaveLength(3);
    at += 2_000;
    await ask();
    expect(s.asked).toHaveLength(4);
    const bad = await r.get<{ error: string }>('/voice/talk/models?runtime=grok');
    expect([bad.status, bad.json.error]).toEqual([400, '"grok" is not a runtime a voice call\'s brain can be.']);
  });

  it('through the remote door it answers as on the PC; the check never asks for it, and with the module off it is not there', async () => {
    const { ctx } = app();
    const s = stand(async () => CODEX);
    const door = routes(ctx, { brains: s.brains }, true);
    expect((await door.get<TalkModelsView>('/voice/talk/models')).json).toEqual({ runtime: 'codex', models: CODEX, problem: null });
    await door.patch({ speech: { speechcpp: { url: downUrl } } });
    await door.get('/voice/talk/check');
    expect(s.asked).toEqual(['codex']);
    const { app: off } = app({ modulesOff: ['voice-talk'] });
    expect((await call(off, 'GET', '/api/voice/talk/models')).status).toBe(404);
  });

  it('the saved model takes every id shape the catalogs report', async () => {
    for (const id of [...CODEX, ...CLAUDE].map((m) => m.id).concat(['hermes:custom:qwen3.8-27b-q6', 'sonnet[1m]'])) expect([id, talkBrainSchema.shape.model.safeParse(id).success]).toEqual([id, true]);
    for (const effort of ['ultra', 'max', 'minimal', '']) expect([effort, talkBrainSchema.shape.effort.safeParse(effort).success]).toEqual([effort, true]);
    const { ctx } = app();
    const r = routes(ctx, {});
    expect((await r.patch<VoiceTalkView>({ brain: { runtime: 'claude', model: 'claude-opus-5-5[1m]', effort: 'max' } })).json.talk.brain).toEqual({ runtime: 'claude', model: 'claude-opus-5-5[1m]', effort: 'max', endpoint: '' });
  });
});

describe('the voices', () => {
  it('lists the configured engine\'s voices and the one a call asks for; a server that is down is said plainly', async () => {
    const { ctx } = app();
    const r = routes(ctx, {});
    await r.patch({ speech: { speechcpp: { url: speechUrl } } });
    expect((await r.get<TalkVoicesView>('/voice/talk/voices')).json).toEqual({
      engine: 'speechcpp', chosen: 'none', problem: null,
      voices: [{ id: 'none', name: 'none', source: 'engine' }, { id: 'warm', name: 'warm', source: 'owner', description: 'speakers 0 and 1' }],
    });
    await r.patch({ speech: { speechcpp: { url: downUrl } } });
    expect((await r.get<TalkVoicesView>('/voice/talk/voices')).json).toEqual({ engine: 'speechcpp', chosen: 'none', voices: [], problem: `The speech.cpp server is not answering at ${downUrl}.` });
  });
});
