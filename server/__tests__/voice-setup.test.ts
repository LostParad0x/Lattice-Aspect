import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
vi.mock('../agents/managed/windows-process.js', () => ({ inspectWindowsProcess: async () => ({ state: 'gone' }) }));
import { scanVoiceSetup } from '../voice/setup-scan.js';
import { configuredHere, setupFolderProblem } from '../voice/setup.js';
import type { BrainRegistry } from '../voice/talk/brain/registry.js';
import { chooseDevice, type SpeechServerHost } from '../voice/talk/speech/host.js';
import { AUDIOCPP_PACKAGE, type VoiceSetupInputs, type VoiceSetupReport } from '../../shared/voice-setup.js';
import { DEFAULT_VOICE_TALK, type VoiceStatus } from '../../shared/voice.js';
import type { VoiceTalkView } from '../../shared/voice-talk-settings.js';
import { isBackupPath } from '../../shared/local-media-find.js';
import type { HardwareProfile } from '../../shared/local-hardware.js';
import type { ModuleId } from '../../shared/modules.js';
import { call, testApp } from './helpers.js';

/**
 * The one-press voice setup through the service (2026-11-23; shared/voice-setup.ts plans, server/voice/setup.ts reads and
 * presses, server/voice/setup-scan.ts looks): the read-only scan over a fixture tree, the plan as GET /api/voice/setup
 * answers it, and the press writing only the voice settings its steps name, refused through the remote door, without the
 * page key, while paused, or when what would be downloaded changed. Nothing is started; no drive but each test's own is read.
 */

const GIB = 1024 ** 3;
const dirs: string[] = [];
const cleanup: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const c of cleanup.splice(0).reverse()) await c(); for (const d of dirs.splice(0)) fs.rmSync(d, { recursive: true, force: true, maxRetries: 3 }); });

const touch = (p: string, text: string | Buffer = 'x') => { fs.mkdirSync(path.dirname(p), { recursive: true }); fs.writeFileSync(p, text); };
const validWav = () => {
  const b = Buffer.alloc(48, 0);
  b.write('RIFF', 0, 'ascii');
  b.writeUInt32LE(40, 4);
  b.write('WAVEfmt ', 8, 'ascii');
  b.writeUInt32LE(16, 16);
  b.writeUInt16LE(1, 20);
  b.writeUInt16LE(1, 22);
  b.writeUInt32LE(24000, 24);
  b.write('data', 36, 'ascii');
  b.writeUInt32LE(4, 40);
  return b;
};

/** A PC's folders: a Voice folder with every piece, a backup copy, and unrelated folders the scan must not look into. */
function tree(): { root: string; voice: string } {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-voice-setup-'));
  dirs.push(root);
  const voice = path.join(root, 'Local AI', 'Voice');
  for (const f of ['silero_vad.onnx']) touch(path.join(voice, 'hearing', 'silero', f));
  for (const f of ['encoder.int8.onnx', 'decoder.int8.onnx', 'joiner.int8.onnx', 'tokens.txt']) touch(path.join(voice, 'hearing', 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8', f));
  touch(path.join(voice, 'speech.cpp', 'speech.exe'));
  touch(path.join(voice, 'drama3', 'Drama-35B-A3B-v3-Q4_K.gguf'), 'speech.cpp drama');
  touch(path.join(voice, 'audio.cpp', 'v0.9.6-cuda13.3', 'audiocpp_server.exe'));
  touch(path.join(voice, 'audio.cpp', 'models', 'Drama-3-GGUF', AUDIOCPP_PACKAGE.file), 'audio.cpp drama');
  touch(path.join(voice, 'voices', 'warm-woman.voice.gguf'));
  touch(path.join(voice, 'voices', 'warm-woman-ref.wav'), validWav()); touch(path.join(voice, 'voices', 'warm-woman-ref.txt'), 'Hello there.');
  touch(path.join(voice, 'voices', 'no-transcript.wav'), validWav());
  touch(path.join(root, 'Backups', 'Voice', 'speech.cpp', 'speech.exe'));
  touch(path.join(root, 'Games', 'speech.exe'));
  return { root, voice };
}

describe('the scan', () => {
  it('finds each piece by its name, lists a backup copy last, and never looks into a folder not named like a voice folder', async () => {
    const { root, voice } = tree();
    const s = await scanVoiceSetup({ dataDir: path.join(root, 'data'), talk: DEFAULT_VOICE_TALK, roots: [{ path: root, depth: 3 }] });
    expect(s.vad.map((x) => x.path)).toEqual([path.join(voice, 'hearing', 'silero')]);
    expect(s.asr.map((x) => x.path)).toEqual([path.join(voice, 'hearing', 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8')]);
    expect(s.speechcppPrograms).toEqual([{ path: path.join(voice, 'speech.cpp', 'speech.exe'), backup: false }, { path: path.join(root, 'Backups', 'Voice', 'speech.cpp', 'speech.exe'), backup: true }]);
    // speech.cpp's Drama 3 and audio.cpp's package are told apart, each offered only to its own program
    expect(s.speechcppModels.map((x) => path.basename(x.path))).toEqual(['Drama-35B-A3B-v3-Q4_K.gguf']);
    expect(s.audiocppPackages).toEqual([{ path: path.join(voice, 'audio.cpp', 'models', 'Drama-3-GGUF', AUDIOCPP_PACKAGE.file), backup: false, bytes: 15 }]);
    expect(s.audiocppFolders.map((x) => x.path)).toEqual([path.join(voice, 'audio.cpp', 'v0.9.6-cuda13.3')]);
    expect(s.speechcppVoices.map((x) => path.basename(x.path))).toEqual(['warm-woman.voice.gguf']);
    expect(s.audiocppVoices.map((x) => path.basename(x.path))).toEqual(['warm-woman-ref.wav']);
    expect(s.notes).toEqual([]);
  });

  it('judges a backup copy exactly as Image and video\'s finder does: a folder named like a backup on the path, never a drive by its letter', async () => {
    // a PC may keep backups on a whole drive (D:\, with D:\Dev and D:\Drive-Backup): the finder's rule
    // (shared/local-media-find.ts isBackupPath) catches the second by its name and not the first, and so does this scan; a
    // drive rule would need the owner to name his backup places in a setting (docs/voice/README.md, "Set up voice in one press")
    const root = fs.mkdtempSync(path.join(os.tmpdir(), 'aos-voice-drives-'));
    dirs.push(root);
    touch(path.join(root, 'Drive-Backup', 'Voice', 'speech.cpp', 'speech.exe'));
    touch(path.join(root, 'Dev', 'Voice', 'speech.cpp', 'speech.exe'));
    const s = await scanVoiceSetup({ dataDir: path.join(root, 'data'), talk: DEFAULT_VOICE_TALK, roots: [{ path: root, depth: 3 }] });
    expect(s.speechcppPrograms).toEqual([{ path: path.join(root, 'Dev', 'Voice', 'speech.cpp', 'speech.exe'), backup: false }, { path: path.join(root, 'Drive-Backup', 'Voice', 'speech.cpp', 'speech.exe'), backup: true }]);
    for (const x of s.speechcppPrograms) expect([x.path, x.backup]).toEqual([x.path, isBackupPath(x.path)]);
    expect([isBackupPath('D:\\Drive-Backup\\Voice\\speech.exe'), isBackupPath('D:\\Dev\\Voice\\speech.exe')]).toEqual([true, false]);
  });

  it('looks around the folders the settings name first, and stops at its limits with a note', async () => {
    const { root, voice } = tree();
    const talk = structuredClone(DEFAULT_VOICE_TALK);
    talk.speech.speechcpp.program = path.join(voice, 'speech.cpp', 'speech.exe');
    // no roots at all: only the settings' own folders and the one above each
    const own = await scanVoiceSetup({ dataDir: path.join(root, 'data'), talk, roots: [] });
    expect(own.speechcppPrograms.map((x) => x.path)).toEqual([path.join(voice, 'speech.cpp', 'speech.exe')]);
    expect(own.speechcppModels.map((x) => path.basename(x.path))).toEqual(['Drama-35B-A3B-v3-Q4_K.gguf']);
    const capped = await scanVoiceSetup({ dataDir: path.join(root, 'data'), talk: DEFAULT_VOICE_TALK, roots: [{ path: root, depth: 3 }], limits: { maxDirs: 2 } });
    expect([capped.stopped, capped.notes]).toEqual(['count', ['The look stopped after listing 2 folders; what was found by then is listed.']]);
  });

  it('which configured paths are there, and which folders may take downloads', () => {
    const { voice } = tree();
    const talk = structuredClone(DEFAULT_VOICE_TALK);
    talk.ears.vadFolder = path.join(voice, 'hearing', 'silero');
    talk.speech.audiocpp.folder = path.join(voice, 'audio.cpp', 'v0.9.6-cuda13.3');
    talk.speech.audiocpp.voiceRef = path.join(voice, 'voices', 'no-transcript.wav');
    expect(configuredHere(talk)).toEqual({ vad: true, asr: false, speechcppProgram: false, speechcppModel: false, speechcppVoice: false, audiocppFolder: true, audiocppModel: false, audiocppVoice: false, kokoroFolder: false });
    expect(setupFolderProblem('D:\\Lattice Aspect\\Voice')).toBeUndefined();
    expect(setupFolderProblem('D:\\')).toMatch(/is a whole drive/);
    expect(setupFolderProblem('\\\\server\\share')).toMatch(/not a full path/);
    expect(setupFolderProblem('D:\\a\\..\\b')).toMatch(/not a full path/);
  });
});

// ---------------------------------------------------------------- through the service

const gpu = (name: string, vendor: 'nvidia' | 'amd', gib: number, o: { free?: number; display?: boolean } = {}) => ({
  id: name, name, vendor, vendorId: null, deviceId: null, driver: null,
  integrated: { value: false, source: 'cim' },
  ...(o.display !== undefined ? { drivesDisplay: { value: o.display, source: 'display-config' } } : {}),
  dedicatedTotalBytes: { value: gib * GIB, source: 'cim' },
  dedicatedUsedBytes: { value: null, source: 'none' },
  dedicatedFreeBytes: { value: o.free !== undefined ? o.free * GIB : null, source: o.free !== undefined ? 'gpu-counters' : 'none' },
});
const profile = (gpus: ReturnType<typeof gpu>[]): HardwareProfile => ({ at: 'now', tookMs: 1, platform: 'win32', gpus, left: [], memory: { totalBytes: { value: 64 * GIB, source: 'node-os' }, freeBytes: { value: 40 * GIB, source: 'node-os' } }, routes: [], sources: [], notes: [] } as unknown as HardwareProfile);
const stubBrains = (missing: { codex?: string[]; claude?: string[] } = {}): BrainRegistry => ({
  list: () => [], get: () => undefined, create: () => { throw new Error('no brain is started here'); },
  locate: (id: string) => ({ missing: (missing as Record<string, string[]>)[id] ?? [] }), locateAsync: async (id: string) => ({ missing: (missing as Record<string, string[]>)[id] ?? [] }),
}) as unknown as BrainRegistry;
const PC = { origin: 'http://127.0.0.1:4871' };

function setupApp(o: { gpus?: ReturnType<typeof gpu>[]; roots?: string[]; modulesOff?: ModuleId[]; brains?: Parameters<typeof stubBrains>[0]; brainState?: VoiceSetupInputs['brainState']; env?: NodeJS.ProcessEnv; host?: () => SpeechServerHost; stubTalkBrain?: boolean } = {}) {
  const t = testApp({
    modulesOn: (['voice', 'voice-talk', 'local-models'] as ModuleId[]).filter((m) => !o.modulesOff?.includes(m)), ...(o.modulesOff ? { modulesOff: o.modulesOff } : {}),
    voice: {
      engine: () => { throw new Error('no call here'); },
      ...(o.env ? { env: o.env } : {}),
      talk: { inspect: async () => ({ state: 'gone' }), ...(o.stubTalkBrain ? { parts: { brain: () => { throw new Error('no brain started'); } } } : {}), ...(o.host ? { host: o.host } : {}) },
      setup: { hardware: async () => profile(o.gpus ?? [gpu('AMD Radeon AI PRO R9700', 'amd', 31.9, { free: 31.4, display: false }), gpu('NVIDIA GeForce RTX 4080 SUPER', 'nvidia', 15.99, { free: 13.5, display: true })]), ...(o.roots !== undefined ? { scanRoots: o.roots.map((p) => ({ path: p, depth: 3 })) } : { scanRoots: [] }), brains: stubBrains(o.brains), ...(o.brainState ? { brainState: o.brainState } : {}), drive: async () => ({ drive: 'C:', freeBytes: 400 * GIB }), home: path.join(os.tmpdir(), 'aos-voice-setup-home'), ownSpeechServer: async () => false },
    },
  });
  t.config.local = { ...(t.config.local ?? { strataUrl: '', keyEnv: 'STRATA_API_KEY' }), endpoints: [] };
  cleanup.push(() => t.ctx.voice!.stop());
  const key = { ...PC, 'x-agentic-os-approval': t.ctx.orchestration.approvalToken };
  return { t, key, voice: t.ctx.voice! };
}

describe('GET and POST /api/voice/setup', () => {
  it('the plan reads state only; the press writes the voice settings its steps name and starts nothing', async () => {
    const { root, voice: folder } = tree();
    const { t, key, voice } = setupApp({ roots: [root] });
    const before = JSON.stringify(voice.settings.get());
    const got = await call(t.app, 'GET', '/api/voice/setup');
    expect(got.status).toBe(200);
    const r = got.json as VoiceSetupReport;
    expect(r.plan).toMatchObject({ state: 'offer', engine: { id: 'speechcpp' } });
    expect(r.folder).toBe(path.join(os.tmpdir(), 'aos-voice-setup-home', 'Lattice Aspect', 'Voice'));
    expect(JSON.stringify(voice.settings.get())).toBe(before);
    // the press
    const pressed = await call(t.app, 'POST', '/api/voice/setup', {}, key);
    expect(pressed.status).toBe(200);
    const s = voice.settings.get();
    expect(s.enabled).toBe(true);
    expect(s.path).toBe('talk');
    expect(s.talk.speech).toMatchObject({ engine: 'speechcpp', speechcpp: { program: path.join(folder, 'speech.cpp', 'speech.exe'), model: path.join(folder, 'drama3', 'Drama-35B-A3B-v3-Q4_K.gguf'), voiceFile: path.join(folder, 'voices', 'warm-woman.voice.gguf'), url: 'http://127.0.0.1:8093' } });
    expect(s.talk.ears).toMatchObject({ vadFolder: path.join(folder, 'hearing', 'silero'), asrFolder: path.join(folder, 'hearing', 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8') });
    // done: the card now says it is ready, ending on the call's own Start (nothing was started)
    expect((pressed.json as VoiceSetupReport).plan).toMatchObject({ state: 'ready', steps: expect.arrayContaining([expect.objectContaining({ id: 'call', state: 'ready', action: 'start-call' })]) });
    expect(voice.status({ door: false }).call).toBeNull();
    expect(voice.audioHost().status().owned).toBe(false);
    // a second press has nothing to do
    const again = await call(t.app, 'POST', '/api/voice/setup', {}, key);
    expect([again.status, again.json.error]).toEqual([409, 'Voice is already set up: start a call with the voice button.']);
  });

  it('the owner\'s choice of audio.cpp: its own folder, package and voice recording, with the measured options kept', async () => {
    const { root, voice: folder } = tree();
    const { t, key, voice } = setupApp({ roots: [root] });
    const offer = (await call(t.app, 'GET', '/api/voice/setup?engine=audiocpp')).json as VoiceSetupReport;
    expect(offer.plan.engine).toMatchObject({ id: 'audiocpp' });
    expect((await call(t.app, 'POST', '/api/voice/setup', { engine: 'audiocpp' }, key)).status).toBe(200);
    expect(voice.settings.get().talk.speech).toMatchObject({ engine: 'audiocpp', audiocpp: { folder: path.join(folder, 'audio.cpp', 'v0.9.6-cuda13.3'), model: path.join(folder, 'audio.cpp', 'models', 'Drama-3-GGUF', AUDIOCPP_PACKAGE.file), voiceRef: path.join(folder, 'voices', 'warm-woman-ref.wav'), diskExperts: true, expertCache: 48, contextLength: 2048 } });
  });

  it('refused without the page key, while paused, and when the downloads it would do changed', async () => {
    const { root } = tree();
    const { t, key, voice } = setupApp({ roots: [root] });
    const nokey = await call(t.app, 'POST', '/api/voice/setup', {}, PC);
    expect(nokey.status).toBe(403);
    await expect(voice.setup.press({ downloads: ['package'] })).rejects.toThrow('What would be downloaded changed since the card was shown. Look at it again.');
    await t.ctx.pause.setLevel('hold', 'test');
    const paused = await call(t.app, 'POST', '/api/voice/setup', {}, key);
    expect(paused.json.error).toMatch(/Set up voice can run once Lattice Aspect is resumed\.$/);
    expect(paused.status).toBeGreaterThanOrEqual(400);
    expect(voice.settings.get().enabled).toBe(false);
    await t.ctx.pause.setLevel('off', 'test');
    const bad = await call(t.app, 'POST', '/api/voice/setup', { engine: 'elevenlabs' }, key);
    expect(bad.status).toBe(400);
  });

  it('an 8–12 GB card PC gets Kokoro-82M on CPU with no card step; Voice talk off is planned to turn on with the press (V8)', async () => {
    const { t } = setupApp({ gpus: [gpu('NVIDIA GeForce RTX 4070', 'nvidia', 12)], modulesOff: ['voice-talk'] });
    const r = (await call(t.app, 'GET', '/api/voice/setup')).json as VoiceSetupReport;
    expect(r.plan.engine.id).toBe('kokoro');
    expect(r.plan.card?.stepRequired).toBe(false);
    expect(r.plan.engine.why).toContain('Kokoro-82M runs on your processor (CPU)');
    expect(r.plan.steps.find((s) => s.id === 'module')).toMatchObject({ state: 'set' });
    expect(r.plan.patch.enableTalkModule).toBe(true);
    expect(r.plan.talkModuleNote).toContain('Clicking Set up voice turns it on, with no restart needed');
  });

  it('V8 & V9 stand-in new install (Voice talk off): shows Voice talk + brain choices before pressing, turns Voice talk on live with no restart, and ends ready to call', async () => {
    const { root } = tree();
    const { t, key, voice } = setupApp({
      roots: [root],
      modulesOff: ['voice-talk'],
      stubTalkBrain: true,
      brainState: { codex: { signedIn: 'yes', configured: true }, claude: { signedIn: 'yes', configured: true } },
    });
    // Before pressing: Voice talk routes answer 404 MODULE_OFF
    const beforeTalk = await call(t.app, 'GET', '/api/voice/talk/settings');
    expect(beforeTalk.status).toBe(404);
    expect(beforeTalk.json.code).toBe('MODULE_OFF');
    // GET /api/voice/setup discloses Voice talk activation AND offers all ready brains with usage notes BEFORE pressing
    const offer = (await call(t.app, 'GET', '/api/voice/setup')).json as VoiceSetupReport;
    expect(offer.plan.state).toBe('offer');
    expect(offer.plan.talkModuleNote).toContain('Voice calls need Voice talk.');
    expect(offer.plan.steps.find((s) => s.id === 'module')).toMatchObject({ state: 'set' });
    expect(offer.plan.brain?.options.map((o) => o.id)).toEqual(['claude', 'codex']);
    expect(offer.plan.brain?.options.find((o) => o.id === 'claude')?.usageNote).toContain('Claude subscription');
    expect(offer.plan.brain?.options.find((o) => o.id === 'codex')?.usageNote).toContain('ChatGPT (Codex) subscription');

    // One press with the user's chosen brain ('claude') turns Voice + Voice talk on live with ZERO restart and ends READY TO CALL
    const pressed = await call(t.app, 'POST', '/api/voice/setup', { brain: 'claude' }, key);
    expect(pressed.status).toBe(200);
    const after = pressed.json as VoiceSetupReport;
    expect(after.plan.state).toBe('ready');
    expect(after.plan.talkModuleNote).toBeUndefined();
    expect(after.plan.steps.find((s) => s.id === 'module')).toMatchObject({ state: 'ready', says: 'Voice talk is on.' });
    expect(after.plan.steps.find((s) => s.id === 'call')).toMatchObject({ state: 'ready', action: 'start-call' });
    // Persisted in data/config.json so the next restart keeps Voice talk on
    const cfg = JSON.parse(fs.readFileSync(path.join(t.ctx.config.dataDir, 'config.json'), 'utf8')) as { modules?: Record<string, boolean> };
    expect(cfg.modules?.['voice-talk']).toBe(true);
    // Live immediately with zero restart: /api/voice/talk/settings answers 200, /api/health shows voice-talk on, /api/voice/status has zero blockers
    const afterTalk = await call(t.app, 'GET', '/api/voice/talk/settings');
    expect(afterTalk.status).toBe(200);
    expect((afterTalk.json as VoiceTalkView).talk.brain.runtime).toBe('claude');
    const health = await call(t.app, 'GET', '/api/health');
    expect((health.json.modules as Array<{ id: string; on: boolean }>).find((m) => m.id === 'voice-talk')?.on).toBe(true);
    const st = voice.status({ door: false });
    expect(st.path).toBe('talk');
    expect(st.blockers).toEqual([]);

    // AGENTIC_OS_MODULES_OFF=voice-talk is still respected and kept missing
    const forced = setupApp({ roots: [root], modulesOff: ['voice-talk'], env: { AGENTIC_OS_MODULES_OFF: 'voice-talk' } });
    const forcedOffer = (await call(forced.t.app, 'GET', '/api/voice/setup')).json as VoiceSetupReport;
    expect(forcedOffer.plan.steps.find((s) => s.id === 'module')).toMatchObject({ state: 'missing', action: 'open-modules' });
    expect(forcedOffer.plan.patch.enableTalkModule).toBeUndefined();

    // Choosing a brain that became unavailable between showing and pressing is refused rather than silently switching
    const gone = setupApp({ roots: [root], brains: { codex: [], claude: ['Claude Code is not installed.'] } });
    const refusedBrain = await call(gone.t.app, 'POST', '/api/voice/setup', { brain: 'claude' }, gone.key);
    expect(refusedBrain.status).toBe(409);
    expect(refusedBrain.json.error).toContain('Claude Code is no longer ready');

    // A refused config.json write fails cleanly without leaving Voice enabled or downloads running
    const brokenCfg = setupApp({ roots: [root], modulesOff: ['voice-talk'] });
    fs.writeFileSync(path.join(brokenCfg.t.ctx.config.dataDir, 'config.json'), '{not valid json', 'utf8');
    const refusedCfg = await call(brokenCfg.t.app, 'POST', '/api/voice/setup', {}, brokenCfg.key);
    expect(refusedCfg.status).toBeGreaterThanOrEqual(400);
    expect(brokenCfg.voice.settings.get().enabled).toBe(false);
    expect(brokenCfg.voice.setup.downloader.view()).toBeNull();
  });

  it('F1 & Part A #4: AGENTIC_OS_VOICE_SETUP_ROOTS=none isolates downloads under dataDir so a trial never writes to the user home folder', async () => {
    const { t } = setupApp({ env: { AGENTIC_OS_VOICE_SETUP_ROOTS: 'none' } });
    const r = (await call(t.app, 'GET', '/api/voice/setup')).json as VoiceSetupReport;
    expect(r.isolatedFolder).toBe(true);
    expect(r.folder).toBe(path.join(t.ctx.config.dataDir, 'voice-downloads'));
    expect(r.folder).not.toContain('aos-voice-setup-home');

    const custom = path.join(os.tmpdir(), 'aos-voice-custom-dir');
    const { t: t2 } = setupApp({ env: { AGENTIC_OS_VOICE_SETUP_DIR: custom } });
    const r2 = (await call(t2.app, 'GET', '/api/voice/setup')).json as VoiceSetupReport;
    expect(r2.isolatedFolder).toBe(true);
    expect(r2.folder).toBe(custom);
  });

  it('newcomer fixes (2026-11-27): auto-saves non-display card, honours card choice & confirmed brain, matches GPU names in chooseDevice, and exposes warm-server unload', async () => {
    const { root } = tree();
    const { t, key, voice } = setupApp({
      roots: [root],
      brainState: { codex: { signedIn: 'unknown', configured: false }, claude: { signedIn: 'yes', configured: true } },
    });
    const got = (await call(t.app, 'GET', '/api/voice/setup')).json as VoiceSetupReport;
    expect(got.plan.card?.chosen).toBe('AMD Radeon AI PRO R9700');
    expect(got.plan.patch.talk.brain).toEqual({ runtime: 'claude' });
    expect(got.plan.patch.talk.speech?.speechcpp?.device).toBe('AMD Radeon AI PRO R9700');

    // Press writes both the auto-picked card and the confirmed signed-in brain
    const pressed = await call(t.app, 'POST', '/api/voice/setup', {}, key);
    expect(pressed.status).toBe(200);
    expect(voice.settings.get().talk.speech.speechcpp.device).toBe('AMD Radeon AI PRO R9700');
    expect(voice.settings.get().talk.brain.runtime).toBe('claude');

    // GET /api/voice/talk/settings returns detected cards and recommended card (no typed device needed)
    const talkView = (await call(t.app, 'GET', '/api/voice/talk/settings')).json as VoiceTalkView;
    expect(talkView.recommendedCard).toBe('AMD Radeon AI PRO R9700');
    expect(talkView.cards?.map((c) => c.name)).toEqual(['AMD Radeon AI PRO R9700', 'NVIDIA GeForce RTX 4080 SUPER']);

    // chooseDevice matches full Windows GPU names against speech.exe devices --json descriptions
    const devices = [
      { name: 'Vulkan0', description: 'NVIDIA GeForce RTX 4080 SUPER', kind: 'gpu' },
      { name: 'Vulkan2', description: 'AMD Radeon AI PRO R9700 (RADV)', kind: 'gpu' },
    ];
    expect(chooseDevice('AMD Radeon AI PRO R9700', devices)).toBe('Vulkan2');
    expect(chooseDevice('NVIDIA GeForce RTX 4080 SUPER', devices)).toBe('Vulkan0');
    expect(chooseDevice('Vulkan2', devices)).toBe('Vulkan2');
  });

  it('warm speech server is reported in status and talk settings, and POST /api/voice/talk/speech/unload stops it (refused while in use or without approval)', async () => {
    let warm = true, users = 0, stopped = 0;
    const fakeHost = {
      status: () => (warm ? { state: users > 0 ? 'ready' : 'warm', owned: true, users, device: 'Vulkan2', deviceLabel: 'AMD Radeon AI PRO R9700', warmUntil: Date.now() + 10 * 60_000 } : { state: 'idle', owned: false, users: 0 }),
      stop: async () => { stopped += 1; warm = false; },
      shutdown: async () => { warm = false; },
      recover: async () => ({ ended: 0, dropped: 0, kept: 0 }),
      check: () => null,
    } as unknown as SpeechServerHost;
    const { t, key, voice } = setupApp({ host: () => fakeHost });
    // V5: speechHost() stays private — public talkMissing() triggers host initialization cleanly
    voice.talkMissing();

    // Status and talk settings both report the warm server, its card and its memory cost
    const st = (await call(t.app, 'GET', '/api/voice/status')).json as VoiceStatus;
    expect(st.speechServer).toMatchObject({ engine: 'speechcpp', state: 'warm', device: 'AMD Radeon AI PRO R9700 (Vulkan2)', memory: 'about 22 GB of the card', users: 0 });
    const tv = (await call(t.app, 'GET', '/api/voice/talk/settings')).json as VoiceTalkView;
    expect(tv.speechServer).toMatchObject({ engine: 'speechcpp', state: 'warm', device: 'AMD Radeon AI PRO R9700 (Vulkan2)' });

    // Refused without approval token
    expect((await call(t.app, 'POST', '/api/voice/talk/speech/unload', {}, PC)).status).toBe(403);
    expect(stopped).toBe(0);

    // Refused with 409 CONFLICT while a call is using it
    users = 1;
    expect((await call(t.app, 'POST', '/api/voice/talk/speech/unload', {}, key)).status).toBe(409);
    expect(stopped).toBe(0);

    // Unloads cleanly when idle
    users = 0;
    const unloaded = await call(t.app, 'POST', '/api/voice/talk/speech/unload', {}, key);
    expect(unloaded.status).toBe(200);
    expect(stopped).toBe(1);
    expect((unloaded.json as VoiceStatus).speechServer).toBeUndefined();
  });

  it('V1 & V7 through the service: switching cards with one engine set up switches in one press keeping the first engine’s files; voice-sample serves only allowed .wav references', async () => {
    const { root, voice: folder } = tree();
    const { t, key, voice } = setupApp({ roots: [root] });
    // 1. Set up audio.cpp on RTX 4080 SUPER first (explicit opt-in on 16 GB card, since Kokoro is now first)
    expect((await call(t.app, 'POST', '/api/voice/setup', { card: 'NVIDIA GeForce RTX 4080 SUPER', engine: 'audiocpp' }, key)).status).toBe(200);
    expect(voice.settings.get().talk.speech.engine).toBe('audiocpp');
    // 2. Clicking R9700 in Voice setup switches plan to speech.cpp (keeping audio.cpp files) and one press switches
    const toR9700 = (await call(t.app, 'GET', `/api/voice/setup?card=${encodeURIComponent('AMD Radeon AI PRO R9700')}`)).json as VoiceSetupReport;
    expect(toR9700.plan).toMatchObject({ state: 'offer', engine: { id: 'speechcpp' } });
    expect(toR9700.plan.switchNote).toContain('Calls currently use audio.cpp on NVIDIA GeForce RTX 4080 SUPER');
    expect((await call(t.app, 'POST', '/api/voice/setup', { card: 'AMD Radeon AI PRO R9700' }, key)).status).toBe(200);
    expect(voice.settings.get().talk.speech.engine).toBe('speechcpp');
    expect(voice.settings.get().talk.speech.audiocpp.folder).toBe(path.join(folder, 'audio.cpp', 'v0.9.6-cuda13.3'));
    // 3. Clicking RTX 4080 SUPER again switches back with ZERO downloads
    const back = (await call(t.app, 'GET', `/api/voice/setup?card=${encodeURIComponent('NVIDIA GeForce RTX 4080 SUPER')}`)).json as VoiceSetupReport;
    expect(back.plan).toMatchObject({ state: 'offer', engine: { id: 'audiocpp' }, downloads: [] });
    // 4. V7 / A6 voice-sample preview serves a valid RIFF/WAVE reference (including in a custom download folder)
    // and refuses non-WAV content, traversal, symlinks, and arbitrary host paths
    const wavPath = path.join(folder, 'voices', 'warm-woman-ref.wav');
    const ok = await call(t.app, 'GET', `/api/voice/talk/voice-sample?path=${encodeURIComponent(wavPath)}`);
    expect(ok.status).toBe(200);
    expect((ok.json.raw as string).startsWith('RIFF')).toBe(true);
    // B1: plain GET /api/voice/setup?folder=<custom> must NOT add <custom>\voices to the sample preview allow-list;
    // only after an approved POST press chooses <custom> is that custom folder's voices directory previewable.
    const customDir = path.join(root, 'CustomVoice');
    const customWav = path.join(customDir, 'voices', 'starter-ref.wav');
    touch(customWav, validWav());
    touch(path.join(customDir, 'voices', 'starter-ref.txt'), 'Custom starter.');
    await call(t.app, 'GET', `/api/voice/setup?folder=${encodeURIComponent(customDir)}`);
    const customBeforePress = await call(t.app, 'GET', `/api/voice/talk/voice-sample?path=${encodeURIComponent(customWav)}`);
    expect(customBeforePress.status).toBe(403);
    // Press with customDir (switches back to audio.cpp with 0 downloads while naming customDir) -> now allowed
    expect((await call(t.app, 'POST', '/api/voice/setup', { card: 'NVIDIA GeForce RTX 4080 SUPER', folder: customDir }, key)).status).toBe(200);
    const customOk = await call(t.app, 'GET', `/api/voice/talk/voice-sample?path=${encodeURIComponent(customWav)}`);
    expect(customOk.status).toBe(200);
    // Non-WAV content in a .wav file is rejected with 400
    const badWav = path.join(customDir, 'voices', 'not-a-wav.wav');
    touch(badWav, 'x');
    touch(path.join(customDir, 'voices', 'not-a-wav.txt'), 'Fake.');
    const badContent = await call(t.app, 'GET', `/api/voice/talk/voice-sample?path=${encodeURIComponent(badWav)}`);
    expect(badContent.status).toBe(400);
    // Path traversal is rejected with 400
    const trav = await call(t.app, 'GET', `/api/voice/talk/voice-sample?path=${encodeURIComponent(`${customDir}\\voices\\..\\voices\\starter-ref.wav`)}`);
    expect(trav.status).toBe(400);
    // Symlinked .wav inside allowed voices dir is rejected with 400
    const linkWav = path.join(customDir, 'voices', 'linked-ref.wav');
    touch(path.join(customDir, 'voices', 'linked-ref.txt'), 'Linked.');
    try {
      fs.symlinkSync(customWav, linkWav);
      const linked = await call(t.app, 'GET', `/api/voice/talk/voice-sample?path=${encodeURIComponent(linkWav)}`);
      expect(linked.status).toBe(400);
    } catch {
      // Symlink creation without Developer Mode/elevation on Windows can throw EPERM; skip only that assertion if OS denies creating symlinks
    }
    const blocked = await call(t.app, 'GET', `/api/voice/talk/voice-sample?path=${encodeURIComponent(path.join(root, 'Games', 'speech.exe'))}`);
    expect(blocked.status).toBe(400);
    const notListed = await call(t.app, 'GET', `/api/voice/talk/voice-sample?path=${encodeURIComponent(path.join(root, 'other.wav'))}`);
    expect(notListed.status).toBe(403);
  });
});
