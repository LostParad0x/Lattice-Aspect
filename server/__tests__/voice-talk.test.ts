import fs from 'node:fs';
import path from 'node:path';
import { Hono } from 'hono';
import { afterEach, describe, expect, it } from 'vitest';
import { call, testApp, tmpDir } from './helpers.js';
import type { AppContext } from '../app.js';
import { ACTIONS, offeredActions, plannerTools, withSwarm } from '../voice/actions.js';
import { brainTools } from '../voice/talk/brain/tools.js';
import { registerTalkRoutes } from '../voice/talk/talk-api.js';
import { SETTINGS_VERSION, VoiceSettingsStore, talkPatchSchema, talkPathsIn } from '../voice/settings.js';
import { moduleOffText } from '../../shared/modules.js';
import { DEFAULT_VOICE_SETTINGS, DEFAULT_VOICE_TALK, SPEECHCPP_MAX_INSTRUCTIONS } from '../../shared/voice.js';
import { TALK_FRAME_HEADER_BYTES, TALK_MIC, decodeTalkFrame, encodeTalkFrame, talkClientMessageSchema, talkServerMessageSchema } from '../../shared/voice-talk.js';

/**
 * Voice talk's foundation (2026-11-17; qa/voice-proof/BUILD-PLAN.md, package P0): the brain's tools made from the voice
 * action catalog, the talk settings (defaults, validation, and a settings file from before them still loading as it
 * did), the module (off until turned on, its routes saying so; on, its settings route), and the audio socket's messages
 * and frames. No process, no network, no speech: later packages build those on these contracts.
 */
const stops: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const stop of stops.splice(0)) await stop(); });
const app = (opts: Parameters<typeof testApp>[0] = {}) => { const t = testApp(opts); stops.push(() => t.ctx.voice?.stop()); return t; };
const approval = (ctx: AppContext, origin = 'http://127.0.0.1:4871') => ({ origin, 'x-agentic-os-approval': ctx.orchestration.approvalToken });
const settingsFile = (dataDir: string) => path.join(dataDir, 'voice', 'settings.json');

describe('the brain\'s tools', () => {
  it('are every action of the catalog, by its own name, description and schema, then confirm_pending and cancel_pending', () => {
    const tools = brainTools(withSwarm());
    expect(tools.map((t) => t.name)).toEqual([...ACTIONS.map((a) => a.name), 'confirm_pending', 'cancel_pending']);
    for (const a of ACTIONS) {
      const t = tools.find((x) => x.name === a.name)!;
      expect([a.name, t.description]).toEqual([a.name, a.description]);
      expect([a.name, t.parameters]).toEqual([a.name, a.parameters]);
      expect([a.name, t.parameters.type]).toEqual([a.name, 'object']);
    }
    // default (Swarm off): feature-gated Swarm actions and native-workspace are excluded
    const baseTools = brainTools();
    expect(baseTools.map((t) => t.name)).toEqual([...offeredActions().map((a) => a.name), 'confirm_pending', 'cancel_pending']);
    expect(baseTools.some((t) => t.name.startsWith('swarm_'))).toBe(false);
    // the confirmation controls come from the same list the GPT-Live planner is given: one copy of their words
    const planner = plannerTools();
    for (const name of ['confirm_pending', 'cancel_pending']) {
      const from = planner.find((p) => p.name === name)!, t = tools.find((x) => x.name === name)!;
      expect(t).toEqual({ name, description: from.description, parameters: from.parameters });
    }
    // each tool is exactly name, description and parameters: nothing that runs, nothing from the Responses format
    for (const t of tools) expect(Object.keys(t).sort()).toEqual(['description', 'name', 'parameters']);
  });

  it('are copies: a brain that changes a schema for its runtime never changes the catalog', () => {
    const tools = brainTools();
    const first = tools[0]!, before = structuredClone(ACTIONS[0]!.parameters);
    (first.parameters as { properties: Record<string, unknown> }).properties.injected = { type: 'string' };
    expect(ACTIONS[0]!.parameters).toEqual(before);
    expect(brainTools()[0]!.parameters).toEqual(before);
  });
});

describe('the talk settings', () => {
  it('a new install holds calls on GPT-Live, with the talk settings at their defaults and nothing personal or secret in them', () => {
    const store = new VoiceSettingsStore(tmpDir('aos-talk-new-'));
    const s = store.get();
    expect(s.path).toBe('live');
    expect(s.talk).toEqual(DEFAULT_VOICE_TALK);
    // 2026-11-27 (the owner: "Unload when it ends"): new installs default to 0; existing saved files keep their saved value
    expect(s.talk.keepWarmMinutes).toBe(0);
    expect(s.talk.speech.engine).toBe('speechcpp');
    // the delivery settings (2026-11-18) at what the app did before them: cues on, no temperature sent, sentence by sentence
    expect(s.talk.speech.speechcpp).toEqual({ url: 'http://127.0.0.1:8093', program: '', model: '', voiceFile: '', device: '', speaker: '', language: '', instructions: '', cues: true, temperature: 0, pieces: 'sentences' });
    // the wait after the owner stops speaking: 800 ms by default since 2026-11-18 (the proof's 350 before)
    expect(s.talk.ears).toEqual({ vadFolder: '', asrFolder: '', endSilenceMs: 800 });
    expect(JSON.stringify(s.talk)).not.toMatch(/key|token|secret|password|C:\\/i);
    // the defaults pass the route's own validation
    expect(talkPatchSchema.safeParse({ path: s.path, ...s.talk }).success).toBe(true);
  });

  it('a version 2 file loads as it did, with the talk settings at their defaults; the next write is version 3 and keeps everything', () => {
    const dir = tmpDir('aos-talk-v2-');
    const meaning = { enabled: true, voice: 'juniper', spokenConfirm: false, remoteDevices: true, limits: { maxCallMinutes: 12, dailyMinutes: 90, inactivityMinutes: 4 }, hermes: { url: 'http://127.0.0.1:9000', profile: 'calls' } };
    fs.mkdirSync(path.dirname(settingsFile(dir)), { recursive: true });
    fs.writeFileSync(settingsFile(dir), JSON.stringify({ version: 2, ...meaning }));
    const store = new VoiceSettingsStore(dir);
    expect(store.get()).toEqual({ ...meaning, path: 'live', talk: DEFAULT_VOICE_TALK });
    // a change through the Voice module's own route leaves the talk settings as they are and writes version 3
    store.update({ voice: 'maple' });
    const written = JSON.parse(fs.readFileSync(settingsFile(dir), 'utf8'));
    expect(written).toEqual({ version: SETTINGS_VERSION, ...meaning, voice: 'maple', path: 'live', talk: DEFAULT_VOICE_TALK });
    expect(SETTINGS_VERSION).toBe(3);
    expect(new VoiceSettingsStore(dir).get()).toEqual({ ...meaning, voice: 'maple', path: 'live', talk: DEFAULT_VOICE_TALK });
  });

  it('a talk change is merged part by part, kept on disk, and read back by the next start', () => {
    const dir = tmpDir('aos-talk-save-');
    const store = new VoiceSettingsStore(dir);
    const program = 'C:\\Tools\\speech\\speech.exe';
    store.updateTalk({ path: 'talk', brain: { runtime: 'claude', model: 'haiku' }, speech: { engine: 'elevenlabs', speechcpp: { program }, elevenlabs: { voice: 'AbCd1234' } }, keepWarmMinutes: 0 });
    const expected = {
      ...DEFAULT_VOICE_TALK,
      // a new runtime starts from its own effort (Claude's: Claude Code's default), not the previous runtime's 'low'
      brain: { runtime: 'claude', model: 'haiku', effort: '', endpoint: '' },
      speech: { ...DEFAULT_VOICE_TALK.speech, engine: 'elevenlabs', speechcpp: { ...DEFAULT_VOICE_TALK.speech.speechcpp, program }, elevenlabs: { model: 'eleven_flash_v2_5', voice: 'AbCd1234' } },
      keepWarmMinutes: 0,
    };
    expect(store.get()).toMatchObject({ path: 'talk', talk: expected, enabled: false });
    expect(new VoiceSettingsStore(dir).get()).toEqual({ ...DEFAULT_VOICE_SETTINGS, path: 'talk', talk: expected });
    // what get() returns is a copy
    store.get().talk.brain.model = 'changed';
    expect(store.get().talk.brain.model).toBe('haiku');
  });

  it('a damaged or hand-edited file falls back field by field: what does not pass keeps its default', () => {
    const dir = tmpDir('aos-talk-bad-');
    fs.mkdirSync(path.dirname(settingsFile(dir)), { recursive: true });
    fs.writeFileSync(settingsFile(dir), JSON.stringify({
      version: 3, enabled: true, path: 'phone',
      talk: { brain: { runtime: 'grok', model: 'gpt-6.1-terra', effort: 'HIGH' }, speech: { engine: 'elevenlabs', speechcpp: { url: 'http://192.168.1.5:8093', program: 'C:\\Tools\\speech.bat', model: '\\\\nas\\models\\drama.gguf', voiceFile: 'C:\\Voices\\warm.voice.gguf', device: 'Vulkan2' }, elevenlabs: { model: 'eleven_v3', apiKey: 'sk-should-never-be-kept' } }, ears: { vadFolder: 'models\\vad', asrFolder: 'C:\\Models\\parakeet' }, keepWarmMinutes: 500 },
    }));
    const s = new VoiceSettingsStore(dir).get();
    expect(s.enabled).toBe(true);
    expect(s.path).toBe('live');
    expect(s.talk).toEqual({
      brain: { runtime: 'codex', model: 'gpt-6.1-terra', effort: 'low', endpoint: '' },
      // the delivery settings (2026-11-18) the file does not have come in at their defaults, which are what the app did before
      // audio.cpp (2026-11-23), absent from the file, comes in at its defaults: nothing named, the measured memory options
      // kokoro (2026-11-27), absent from the file, comes in at its defaults: af_heart, speed 1
      speech: { engine: 'elevenlabs', speechcpp: { url: 'http://127.0.0.1:8093', program: '', model: '', voiceFile: 'C:\\Voices\\warm.voice.gguf', device: 'Vulkan2', speaker: '', language: '', instructions: '', cues: true, temperature: 0, pieces: 'sentences' }, audiocpp: { folder: '', model: '', voiceRef: '', diskExperts: true, expertCache: 48, contextLength: 2048 }, kokoro: { folder: '', speaker: 'af_heart', speed: 1 }, openaiCompatible: { url: '', model: '', voice: '', sampleRate: 0 }, elevenlabs: { model: 'eleven_v3', voice: '' } },
      ears: { vadFolder: '', asrFolder: 'C:\\Models\\parakeet', endSilenceMs: 800 },
      keepWarmMinutes: 0,
    });
    expect(JSON.stringify(s)).not.toContain('sk-should-never-be-kept');
  });

  it('speech.cpp\'s delivery settings (2026-11-18): a file from before them loads unchanged, they are kept, and bad ones fall back', () => {
    const dir = tmpDir('aos-talk-delivery-');
    fs.mkdirSync(path.dirname(settingsFile(dir)), { recursive: true });
    // a version 3 file written before the delivery settings existed: still version 3, nothing else changes
    const before = { version: 3, enabled: true, path: 'talk', talk: { brain: { runtime: 'claude', model: 'haiku', effort: '' }, speech: { engine: 'speechcpp', speechcpp: { url: 'http://127.0.0.1:8093', program: '', model: '', voiceFile: '', device: 'Vulkan2' } }, ears: { vadFolder: '', asrFolder: '' }, keepWarmMinutes: 15 } };
    fs.writeFileSync(settingsFile(dir), JSON.stringify(before));
    const store = new VoiceSettingsStore(dir);
    expect(store.get().talk.speech.speechcpp).toEqual({ ...before.talk.speech.speechcpp, speaker: '', language: '', instructions: '', cues: true, temperature: 0, pieces: 'sentences' });
    // a file from before the local brain (2026-11-23) has no endpoint: none is chosen
    expect(store.get().talk.brain).toEqual({ ...before.talk.brain, endpoint: '' });
    // the one default that changed on purpose: a file from before waits 800 ms, not the 350 it had fixed
    expect(store.get().talk.ears).toEqual({ ...before.talk.ears, endSilenceMs: 800 });
    store.updateTalk({ ears: { endSilenceMs: 1500 } });
    expect(new VoiceSettingsStore(dir).get().talk.ears).toEqual({ ...before.talk.ears, endSilenceMs: 1500 });
    expect(SETTINGS_VERSION).toBe(3);
    // changed part by part, kept on disk and read back by the next start, the rest of speech.cpp's settings untouched
    store.updateTalk({ speech: { speechcpp: { cues: false } } });
    store.updateTalk({ speech: { speechcpp: { temperature: 0.6, pieces: 'longer' } } });
    // the owner's pick of 2026-11-18: Qwen3-TTS 1.7B's speaker sohee, in English, with his instruction
    const how = 'Speak in a warm, relaxed, natural conversational tone, like talking to a friend.';
    store.updateTalk({ speech: { speechcpp: { speaker: 'sohee', language: 'en', instructions: how } } });
    const expected = { ...before.talk.speech.speechcpp, speaker: 'sohee', language: 'en', instructions: how, cues: false, temperature: 0.6, pieces: 'longer' };
    expect(new VoiceSettingsStore(dir).get().talk.speech.speechcpp).toEqual(expected);
    expect(JSON.parse(fs.readFileSync(settingsFile(dir), 'utf8'))).toMatchObject({ version: 3, talk: { speech: { speechcpp: expected } } });
    // a hand-edited value that does not pass keeps its default, field by field
    fs.writeFileSync(settingsFile(dir), JSON.stringify({ ...before, talk: { ...before.talk, speech: { engine: 'speechcpp', speechcpp: { ...before.talk.speech.speechcpp, speaker: 'so hee!', language: 'english please', instructions: 'two\nlines', cues: 'no', temperature: 7, pieces: 'paragraphs' } } } }));
    expect(new VoiceSettingsStore(dir).get().talk.speech.speechcpp).toEqual({ ...before.talk.speech.speechcpp, speaker: '', language: '', instructions: '', cues: true, temperature: 0, pieces: 'sentences' });
  });

  it('validation of the delivery settings: the variation from 0.1 to 2 or 0 for the engine\'s own, two piece sizes, cues on or off, none a path', () => {
    const ok = (speechcpp: unknown) => talkPatchSchema.safeParse({ speech: { speechcpp } }).success;
    for (const temperature of [0, 0.1, 0.55, 1, 2]) expect([temperature, ok({ temperature })]).toEqual([temperature, true]);
    for (const temperature of [-1, 0.05, 2.01, 10, '0.5', null, Number.NaN]) expect([temperature, ok({ temperature })]).toEqual([temperature, false]);
    expect(ok({ pieces: 'sentences' })).toBe(true);
    expect(ok({ pieces: 'longer' })).toBe(true);
    expect(ok({ pieces: 'paragraphs' })).toBe(false);
    expect(ok({ cues: false })).toBe(true);
    expect(ok({ cues: 'off' })).toBe(false);
    // the speaker, language and how to speak (2026-11-18): only their shape is checked, not a list of one model's names
    for (const speaker of ['', 'sohee', 'uncle_fu', 'ono_anna', 'Voice-2', 'a.b']) expect([speaker, ok({ speaker })]).toEqual([speaker, true]);
    for (const speaker of ['so hee', '-x', '../x', 'x'.repeat(41), 'sohee"']) expect([speaker, ok({ speaker })]).toEqual([speaker, false]);
    for (const language of ['', 'en', 'zh', 'en-US', 'zh_Hant', 'auto']) expect([language, ok({ language })]).toEqual([language, true]);
    for (const language of ['english', 'e', 'en US', 'en-']) expect([language, ok({ language })]).toEqual([language, false]);
    expect(ok({ instructions: 'Speak in a warm, relaxed, natural conversational tone, like talking to a friend.' })).toBe(true);
    expect(ok({ instructions: '' })).toBe(true);
    expect(ok({ instructions: 'x'.repeat(SPEECHCPP_MAX_INSTRUCTIONS) })).toBe(true);
    expect(ok({ instructions: 'x'.repeat(SPEECHCPP_MAX_INSTRUCTIONS + 1) })).toBe(false);
    expect(ok({ instructions: 'one\nline' })).toBe(false);
    expect(ok({ pieces: 'whole' })).toBe(true);
    // the wait after he stops speaking (2026-11-18): whole milliseconds from 300 to 2500
    const ears = (endSilenceMs: unknown) => talkPatchSchema.safeParse({ ears: { endSilenceMs } }).success;
    for (const ms of [300, 800, 1200, 2500]) expect([ms, ears(ms)]).toEqual([ms, true]);
    for (const ms of [299, 2501, 800.5, '800', null]) expect([ms, ears(ms)]).toEqual([ms, false]);
    // none is a path: the remote door may change them, like the address and the device
    expect(talkPathsIn({ speech: { speechcpp: { cues: false, temperature: 0.5, pieces: 'longer', speaker: 'sohee', language: 'en', instructions: 'Warm.' } }, ears: { endSilenceMs: 1200 } })).toEqual([]);
  });

  it('validation: local addresses on loopback only, paths full and on this PC, programs .exe, no field it does not know', () => {
    const ok = (patch: unknown) => talkPatchSchema.safeParse(patch).success;
    expect(ok({ speech: { speechcpp: { url: 'http://127.0.0.1:8093' }, openaiCompatible: { url: 'http://localhost:8880', model: 'kokoro', voice: 'af_heart' } } })).toBe(true);
    expect(ok({ speech: { openaiCompatible: { url: '' } } })).toBe(true);
    for (const sampleRate of [0, 8000, 24000, 192000]) expect([sampleRate, ok({ speech: { openaiCompatible: { sampleRate } } })]).toEqual([sampleRate, true]);
    for (const sampleRate of [-1, 7999, 192001, 24000.5, '24000']) expect([sampleRate, ok({ speech: { openaiCompatible: { sampleRate } } })]).toEqual([sampleRate, false]);
    for (const url of ['http://192.168.1.5:8093', 'https://127.0.0.1:8093', 'http://127.0.0.1', 'http://127.0.0.1:99999', 'http://127.0.0.1:8093/v1', 'http://example.com:80']) expect([url, ok({ speech: { speechcpp: { url } } })]).toEqual([url, false]);
    expect(ok({ speech: { speechcpp: { url: '' } } })).toBe(false);
    expect(ok({ speech: { speechcpp: { program: 'C:\\Tools\\speech.exe', model: 'D:/Models/drama.gguf', voiceFile: '' } }, ears: { vadFolder: 'C:\\Models\\silero', asrFolder: '' } })).toBe(true);
    for (const program of ['speech.exe', '\\\\nas\\share\\speech.exe', 'C:\\Tools\\..\\Windows\\speech.exe', 'C:\\Tools\\speech.cmd', 'C:\\Tools\\speech.ps1', 'C:\\Tools\\sp|eech.exe']) expect([program, ok({ speech: { speechcpp: { program } } })]).toEqual([program, false]);
    for (const vadFolder of ['models\\vad', '\\\\nas\\vad', 'C:\\Models\\..\\..\\x', `C:\\${'a'.repeat(400)}`]) expect([vadFolder.slice(0, 40), ok({ ears: { vadFolder } })]).toEqual([vadFolder.slice(0, 40), false]);
    expect(ok({ path: 'talk', brain: { runtime: 'codex', model: '', effort: '' } })).toBe(true);
    expect(ok({ brain: { runtime: 'claude', model: 'claude-opus-5-5[1m]', effort: 'xhigh' } })).toBe(true);
    for (const patch of [{ path: 'phone' }, { brain: { runtime: 'grok' } }, { brain: { effort: 'HIGH' } }, { speech: { engine: 'piper' } }, { keepWarmMinutes: 121 }, { keepWarmMinutes: -1 }, { keepWarmMinutes: 1.5 }, { speech: { elevenlabs: { voice: 'not an id!' } } }, { speech: { elevenlabs: { model: 'Eleven V3' } } }]) expect([patch, ok(patch)]).toEqual([patch, false]);
    // no secret has a place here: a key is refused wherever it is put
    for (const patch of [{ apiKey: 'x' }, { speech: { elevenlabs: { apiKey: 'x' } } }, { speech: { openaiCompatible: { key: 'x' } } }]) expect(ok(patch)).toBe(false);
  });

  it('names the parts of a change that point at a program or model on this PC', () => {
    expect(talkPathsIn({ speech: { engine: 'speechcpp', speechcpp: { url: 'http://127.0.0.1:8093', device: 'Vulkan2' } }, keepWarmMinutes: 5 })).toEqual([]);
    expect(talkPathsIn({ speech: { speechcpp: { program: '', model: 'C:\\m.gguf', voiceFile: '' } }, ears: { asrFolder: '' } })).toEqual(['speech.speechcpp.program', 'speech.speechcpp.model', 'speech.speechcpp.voiceFile', 'ears.asrFolder']);
  });
});

describe('the Voice talk module', () => {
  it('on: its settings route answers the talk settings and saves a change, which needs the current page', async () => {
    const { app: a, ctx } = app();
    expect(ctx.modules.on('voice-talk')).toBe(true);
    const got = await call(a, 'GET', '/api/voice/talk/settings');
    expect(got).toMatchObject({ status: 200, json: { path: 'live', talk: DEFAULT_VOICE_TALK, viaDoor: false } });
    expect((await call(a, 'PATCH', '/api/voice/talk/settings', { path: 'talk' })).status).toBe(403);
    const saved = await call(a, 'PATCH', '/api/voice/talk/settings', { path: 'talk', speech: { engine: 'openai-compatible', openaiCompatible: { url: 'http://127.0.0.1:8880' } } }, approval(ctx));
    expect(saved.status).toBe(200);
    expect(saved.json).toMatchObject({ path: 'talk', talk: { speech: { engine: 'openai-compatible', openaiCompatible: { url: 'http://127.0.0.1:8880', model: '', voice: '' } } } });
    expect(ctx.voice!.settings.get().path).toBe('talk');
    // the Voice module's status carries them too (no secret in them)
    expect((await call(a, 'GET', '/api/voice/status')).json.settings).toMatchObject({ path: 'talk', talk: { speech: { engine: 'openai-compatible' } } });
    // a change it cannot read changes nothing
    const bad = await call(a, 'PATCH', '/api/voice/talk/settings', { speech: { speechcpp: { url: 'http://10.0.0.2:8093' } } }, approval(ctx));
    expect(bad.status).toBe(400);
    expect(ctx.voice!.settings.get().talk.speech.speechcpp.url).toBe('http://127.0.0.1:8093');
    // the Voice module's own settings route cannot reach the talk settings
    expect((await call(a, 'PATCH', '/api/voice/settings', { path: 'live' }, approval(ctx))).status).toBe(400);
    expect((await call(a, 'PATCH', '/api/voice/settings', { talk: {} }, approval(ctx))).status).toBe(400);
  });

  it('through the remote door: program and model paths are refused, everything else is changed', async () => {
    const { ctx } = app();
    const ORIGIN = 'https://pc.example.ts.net';
    const door = new Hono();
    door.use('*', async (c, next) => { c.set('listener', { door: true, origins: [ORIGIN] }); await next(); });
    registerTalkRoutes(door, ctx);
    const patch = (b: unknown) => door.request(`${ORIGIN}/voice/talk/settings`, { method: 'PATCH', headers: { 'content-type': 'application/json', ...approval(ctx, ORIGIN) }, body: JSON.stringify(b) });
    const refused = await patch({ speech: { speechcpp: { program: 'C:\\Tools\\speech.exe' } } });
    expect(refused.status).toBe(403);
    expect((await refused.json()).error).toBe('Program and model paths can only be changed on the PC.');
    expect((await patch({ ears: { vadFolder: '' } })).status).toBe(403);
    expect(ctx.voice!.settings.get().talk.speech.speechcpp.program).toBe('');
    const allowed = await patch({ path: 'talk', brain: { model: 'gpt-6.1-terra' }, speech: { speechcpp: { device: 'Vulkan2' } } });
    expect(allowed.status).toBe(200);
    expect(ctx.voice!.settings.get()).toMatchObject({ path: 'talk', talk: { brain: { runtime: 'codex', model: 'gpt-6.1-terra' }, speech: { speechcpp: { device: 'Vulkan2' } } } });
  });

  it('off: each of its routes says so in the shared shape, and nothing is written', async () => {
    const { app: a, ctx } = app({ modulesOff: ['voice-talk'] });
    expect(ctx.modules.on('voice-talk')).toBe(false);
    expect(ctx.modules.on('voice')).toBe(true);
    const off = { error: moduleOffText('voice-talk'), code: 'MODULE_OFF', module: 'voice-talk' };
    expect(await call(a, 'GET', '/api/voice/talk/settings')).toEqual({ status: 404, json: off });
    expect(await call(a, 'PATCH', '/api/voice/talk/settings', { path: 'talk' }, approval(ctx))).toEqual({ status: 404, json: off });
    expect(fs.existsSync(settingsFile(ctx.config.dataDir))).toBe(false);
    // the Voice module still answers, its calls held on GPT-Live
    const status = await call(a, 'GET', '/api/voice/status');
    expect([status.status, status.json.settings.path]).toEqual([200, 'live']);
  });
});

describe('the audio socket\'s messages', () => {
  it('reads the page\'s messages and refuses anything else', () => {
    const ok = (m: unknown) => talkClientMessageSchema.safeParse(m).success;
    expect(ok({ type: 'hello', protocol: 1, callId: 'vc_0123456789abcdef', mic: TALK_MIC })).toBe(true);
    expect(ok({ type: 'played', seq: 41, drained: true })).toBe(true);
    for (const m of [{ type: 'hello', protocol: 1, callId: 'call-1', mic: TALK_MIC }, { type: 'played', seq: -1, drained: false }, { type: 'played', seq: 1 }, { type: 'played', seq: 1, drained: true, extra: 1 }, { type: 'speak', text: 'hi' }, 'hello', null]) expect(ok(m)).toBe(false);
  });

  it('the service\'s messages: state, transcript lines, delivery, cut and errors', () => {
    const ok = (m: unknown) => talkServerMessageSchema.safeParse(m).success;
    const line = { id: 't3', speaker: 'assistant', text: 'Two things came in.', startMs: 1200, endMs: 2400 };
    for (const m of [
      { type: 'ready', protocol: 1, callId: 'vc_0123456789abcdef', mic: TALK_MIC },
      { type: 'state', state: 'thinking', muted: false },
      { type: 'state', state: 'closed', muted: false, reason: 'ended' },
      { type: 'transcript', line, final: false },
      { type: 'transcript', line, final: true, cut: true },
      { type: 'delivery', lineId: 't3', text: 'warm, a little amused', applied: true },
      { type: 'cut', fromSeq: 17, reason: 'barge-in' },
      { type: 'error', code: 'speech', message: 'The speech server is not answering.', fatal: false },
    ]) expect([m.type, ok(m)]).toEqual([m.type, true]);
    for (const m of [{ type: 'state', state: 'dreaming', muted: false }, { type: 'cut', fromSeq: 1, reason: 'bored' }, { type: 'error', code: 'oops', message: 'x', fatal: true }, { type: 'audio', rate: 44100 }]) expect(ok(m)).toBe(false);
  });

  it('audio frames carry their kind, sample rate and sequence, and only well-formed ones are read', () => {
    const pcm = new Uint8Array([1, 0, 255, 127, 0, 128]);
    const frame = encodeTalkFrame({ kind: 'speech', rate: 44_100, seq: 9, pcm });
    expect(frame.byteLength).toBe(TALK_FRAME_HEADER_BYTES + 6);
    expect([...frame.subarray(0, 4)]).toEqual([2, 1, 0, 0]);
    expect(decodeTalkFrame(frame)).toEqual({ kind: 'speech', rate: 44_100, seq: 9, pcm });
    // as a socket hands it over: a view into a larger buffer at an odd offset
    const pooled = Buffer.alloc(frame.byteLength + 3);
    pooled.set(frame, 1);
    const view = pooled.subarray(1, 1 + frame.byteLength);
    expect(decodeTalkFrame(view)).toMatchObject({ kind: 'speech', rate: 44_100, seq: 9 });
    expect([...decodeTalkFrame(view)!.pcm]).toEqual([...pcm]);
    const mic = encodeTalkFrame({ kind: 'mic', rate: TALK_MIC.rate, seq: 0, pcm: new Uint8Array(TALK_MIC.frameSamples * 2) });
    expect(decodeTalkFrame(mic)).toMatchObject({ kind: 'mic', rate: 16_000, seq: 0 });
    const broken = (at: number, value: number) => { const f = frame.slice(); f[at] = value; return f; };
    for (const f of [broken(0, 3), broken(1, 2), broken(2, 1), frame.subarray(0, 11), frame.subarray(0, frame.byteLength - 1), encodeTalkFrame({ kind: 'speech', rate: 4_000, seq: 1, pcm }), encodeTalkFrame({ kind: 'speech', rate: 96_000, seq: 1, pcm }), encodeTalkFrame({ kind: 'mic', rate: 16_000, seq: 1, pcm: new Uint8Array(48_001 * 2) })]) expect(decodeTalkFrame(f)).toBeNull();
  });
});
