import { describe, expect, it } from 'vitest';
import { DEFAULT_VOICE_TALK, SPEECH_NEEDS, type VoiceTalkSettings } from './voice.js';
import { AUDIOCPP_16GB_WARNING, AUDIOCPP_PACKAGE, AUDIOCPP_RELEASE, CARD_16GB, HEARING_RELEASE, STARTER_VOICES, fittingEngines, noVoiceWhy, pickVoiceCard, planVoiceSetup, rankVoiceCards, setupSize, voiceCardDetails, type ConfiguredHere, type VoiceSetupInputs, type VoiceSetupScan } from './voice-setup.js';

/**
 * The one-press voice setup's planner (2026-11-23; docs/voice/README.md, "Set up voice in one click"): pure, state in and
 * steps out. Each case is a PC: its cards, what the scan found, what the settings hold and which brains are ready.
 */

const GIB = 1024 ** 3;
const R9700 = { name: 'AMD Radeon AI PRO R9700', vendor: 'amd' as const, totalBytes: 31.9 * GIB };
const RTX16 = { name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia' as const, totalBytes: 15.99 * GIB };
const RTX12 = { name: 'NVIDIA GeForce RTX 4070', vendor: 'nvidia' as const, totalBytes: 12 * GIB };
const NONE_HERE: ConfiguredHere = { vad: false, asr: false, speechcppProgram: false, speechcppModel: false, speechcppVoice: false, audiocppFolder: false, audiocppModel: false, audiocppVoice: false };
const f = (p: string, backup = false) => ({ path: p, backup });
const EMPTY: VoiceSetupScan = { at: 'now', tookMs: 5, vad: [], asr: [], speechcppPrograms: [], speechcppModels: [], speechcppVoices: [], audiocppFolders: [], audiocppPackages: [], audiocppVoices: [], notes: [] };
const FOUND: VoiceSetupScan = {
  ...EMPTY,
  vad: [f('D:\\Voice\\hearing\\silero')], asr: [f('D:\\Voice\\hearing\\parakeet')],
  speechcppPrograms: [f('D:\\Voice\\speech.cpp\\speech.exe')], speechcppModels: [f('D:\\Voice\\drama3\\Drama-35B-A3B-v3-Q4_K.gguf')], speechcppVoices: [f('D:\\Voice\\voices\\warm-woman.voice.gguf')],
  audiocppFolders: [f('D:\\Voice\\audio.cpp\\v0.9.6-cuda13.3')], audiocppPackages: [f(`D:\\Voice\\audio.cpp\\models\\Drama-3-GGUF\\${AUDIOCPP_PACKAGE.file}`)], audiocppVoices: [f('D:\\Voice\\voices\\warm-woman-ref.wav')],
};
const talk = (over: (t: VoiceTalkSettings) => void = () => undefined) => { const t = structuredClone(DEFAULT_VOICE_TALK); over(t); return t; };
const inputs = (over: Partial<VoiceSetupInputs> = {}): VoiceSetupInputs => ({
  voiceOn: false, talkModule: true, path: 'live', talk: talk(), cards: [R9700, RTX16], scan: FOUND, here: NONE_HERE, brains: { codex: [], claude: [] }, localServers: [], localModels: true,
  downloads: false, offer: { program: { tag: AUDIOCPP_RELEASE.tag, files: AUDIOCPP_RELEASE.files.map((x) => ({ name: x.name, bytes: x.bytes })) }, package: { repo: AUDIOCPP_PACKAGE.repo, revision: AUDIOCPP_PACKAGE.revision, file: AUDIOCPP_PACKAGE.file, bytes: AUDIOCPP_PACKAGE.bytes } },
  folder: 'C:\\Users\\you\\Lattice Aspect\\Voice', space: { drive: 'C:', freeBytes: 400 * GIB }, ...over,
});
const stepOf = (p: ReturnType<typeof planVoiceSetup>, id: string) => p.steps.find((s) => s.id === id)!;

describe('which speech program, from measured figures only', () => {
  it('speech.cpp where a 32 GB card is present, audio.cpp on an NVIDIA card with 16 GB, otherwise none, said plainly', () => {
    expect(fittingEngines([R9700, RTX16])).toEqual({ speechcpp: R9700.name, audiocpp: RTX16.name });
    expect(fittingEngines([RTX16])).toEqual({ audiocpp: RTX16.name });
    expect(fittingEngines([RTX12, { ...R9700, totalBytes: 16 * GIB }])).toEqual({});
    // a 16 GB card from another maker is not one audio.cpp was measured on
    expect(fittingEngines([{ ...RTX16, vendor: 'amd' }])).toEqual({});
    expect(CARD_16GB).toBeLessThan(RTX16.totalBytes);
    expect(noVoiceWhy([RTX12])).toBe('No measured voice fits this PC yet. speech.cpp\'s Drama 3 needs a graphics card with 32 GB, and audio.cpp\'s needs an NVIDIA card with 16 GB or more; this PC has NVIDIA GeForce RTX 4070 (12 GB).');
  });
});

describe('the plan', () => {
  it('reads first: no plan before the cards and the scan are in', () => {
    expect(planVoiceSetup(inputs({ cards: null }))).toMatchObject({ state: 'reading', steps: [], downloads: [] });
    expect(planVoiceSetup(inputs({ scan: null })).state).toBe('reading');
  });

  it('on a PC with both cards and nothing set up: card-first picks R9700 (speech.cpp) from what the scan found, with Kokoro offered as lighter choice', () => {
    const p = planVoiceSetup(inputs());
    expect(p.state).toBe('offer');
    expect(p.engine).toMatchObject({ id: 'speechcpp', why: `speech.cpp's Drama 3 on ${R9700.name} (32 GB).`, needs: SPEECH_NEEDS.speechcpp, licence: 'Fish Audio Community License', other: 'kokoro' });
    expect(p.steps.map((s) => [s.id, s.state])).toEqual([['voice', 'set'], ['module', 'ready'], ['ears', 'set'], ['engine', 'ready'], ['program', 'set'], ['model', 'set'], ['speaker', 'set'], ['brain', 'ready'], ['path', 'set'], ['call', 'missing']]);
    // speech.cpp is the default engine already: its files and auto-picked card (R9700) are written
    expect(p.patch).toEqual({ enabled: true, talk: { path: 'talk', ears: { vadFolder: 'D:\\Voice\\hearing\\silero', asrFolder: 'D:\\Voice\\hearing\\parakeet' }, speech: { speechcpp: { device: R9700.name, program: 'D:\\Voice\\speech.cpp\\speech.exe', model: 'D:\\Voice\\drama3\\Drama-35B-A3B-v3-Q4_K.gguf', voiceFile: 'D:\\Voice\\voices\\warm-woman.voice.gguf' } } } });
    expect(p.card).toMatchObject({ chosen: R9700.name, stepRequired: true, selectable: true });
    expect(p.foundSummary).toMatch(/Found voice files on this PC in /);
    expect(stepOf(p, 'call')).toMatchObject({ says: 'Click Set up voice, then start a call with the voice button.', action: 'start-call' });
    expect(p.downloads).toEqual([]);
  });

  it('nothing found on a PC with both cards (2026-11-27): card-first highlights R9700 (speech.cpp + Kokoro lighter choice); RTX 4080 SUPER offers Kokoro first with audio.cpp behind warning', () => {
    const hearing = { vad: { file: HEARING_RELEASE.vad.file, bytes: HEARING_RELEASE.vad.bytes }, asr: { file: HEARING_RELEASE.asr.file, bytes: HEARING_RELEASE.asr.bytes } };
    const p = planVoiceSetup(inputs({ scan: EMPTY, downloads: true, offer: { ...inputs().offer, hearing } }));
    expect(p.card).toMatchObject({ chosen: R9700.name, stepRequired: true });
    expect(p.engine).toMatchObject({ id: 'speechcpp', why: `speech.cpp's Drama 3 on ${R9700.name} (32 GB).`, needs: SPEECH_NEEDS.speechcpp, licence: 'Fish Audio Community License', other: 'kokoro' });
    expect(p.downloads.map((d) => [d.id, d.engine, d.runsOn])).toEqual([
      ['vad', undefined, 'CPU (processor)'],
      ['asr', undefined, 'CPU (processor)'],
      ['program', 'speechcpp', R9700.name],
      ['package', 'speechcpp', `${R9700.name} (~22 GB VRAM)`],
      ['voice', undefined, 'Shared voice reference (speech.cpp & audio.cpp)'],
    ]);
    expect(p.steps.filter((s) => s.state === 'missing').map((s) => s.id)).toEqual(['call']);
    expect(p.foundSummary).toMatch(/No voice files found on this PC yet/);
    expect(p.state).toBe('offer');

    // Selecting the NVIDIA RTX 4080 SUPER puts Kokoro on CPU first, and opting into audio.cpp carries the 16 GB warning
    const nvKokoro = planVoiceSetup(inputs({ scan: EMPTY, downloads: true, offer: { ...inputs().offer, hearing }, choice: { card: RTX16.name } }));
    expect(nvKokoro.engine).toMatchObject({ id: 'kokoro', other: 'audiocpp', licence: 'Apache-2.0' });
    const nv = planVoiceSetup(inputs({ scan: EMPTY, downloads: true, offer: { ...inputs().offer, hearing }, choice: { card: RTX16.name, engine: 'audiocpp' } }));
    expect(nv.card).toMatchObject({ chosen: RTX16.name, stepRequired: true });
    expect(nv.engine).toMatchObject({ id: 'audiocpp', licence: 'Fish Audio Community License', warning: AUDIOCPP_16GB_WARNING, other: 'kokoro' });
    expect(nv.downloads.map((d) => [d.id, d.engine, d.runsOn])).toEqual([
      ['vad', undefined, 'CPU (processor)'],
      ['asr', undefined, 'CPU (processor)'],
      ['program', 'audiocpp', RTX16.name],
      ['package', 'audiocpp', `${RTX16.name} (~9.7 GB VRAM + ~17 GB RAM)`],
      ['voice', undefined, 'Shared voice reference (speech.cpp & audio.cpp)'],
    ]);

    // A 32 GB NVIDIA card offers speech.cpp first with Kokoro as the lighter choice
    const rtx5090 = { name: 'NVIDIA GeForce RTX 5090', vendor: 'nvidia' as const, totalBytes: 32 * GIB };
    const bothOnOne = planVoiceSetup(inputs({ cards: [rtx5090], scan: EMPTY, downloads: true }));
    expect([bothOnOne.engine.id, bothOnOne.engine.other, bothOnOne.card?.stepRequired]).toEqual(['speechcpp', 'kokoro', false]);

    // Without the downloader (Local models off), speech.cpp steps explain where to get the files
    const noDl = planVoiceSetup(inputs({ cards: [R9700], scan: EMPTY, downloads: false }));
    expect([noDl.engine.id, noDl.downloads]).toEqual(['speechcpp', []]);
    expect(stepOf(noDl, 'program').state).toBe('missing');
    expect(stepOf(noDl, 'model').state).toBe('missing');
  });

  it('selecting audio.cpp explicitly: audio.cpp with its own package and voice recordings, never speech.cpp\'s file', () => {
    const p = planVoiceSetup(inputs({ choice: { card: RTX16.name, engine: 'audiocpp' } }));
    expect(p.engine).toMatchObject({ id: 'audiocpp', needs: SPEECH_NEEDS.audiocpp });
    expect(p.patch.talk.speech).toEqual({ engine: 'audiocpp', audiocpp: { folder: 'D:\\Voice\\audio.cpp\\v0.9.6-cuda13.3', model: `D:\\Voice\\audio.cpp\\models\\Drama-3-GGUF\\${AUDIOCPP_PACKAGE.file}`, voiceRef: 'D:\\Voice\\voices\\warm-woman-ref.wav' } });
    expect(stepOf(p, 'speaker').says).toBe('Uses the warm-woman voice for the whole call, on this PC. Change it here or in Voice settings.');
    // found in real use (2026-11-23): a recording beside a speech.cpp voice of the same name comes before one that sorts
    // first by its path (a test clip in a C:\Temp proof folder came before the owner's voices folder on F:)
    const both: VoiceSetupScan = { ...FOUND, speechcppVoices: [f('F:\\Voice\\voices\\bright-woman.voice.gguf'), f('F:\\Voice\\voices\\warm-woman.voice.gguf')], audiocppVoices: [f('C:\\Temp\\proof\\bench\\voice\\calm-warm.wav'), f('F:\\Voice\\voices\\bright-woman-ref.wav'), f('F:\\Voice\\voices\\warm-woman-ref.wav')] };
    expect(planVoiceSetup(inputs({ scan: both, choice: { engine: 'audiocpp' } })).patch.talk.speech?.audiocpp?.voiceRef).toBe('F:\\Voice\\voices\\bright-woman-ref.wav');
    // one in a backup folder is still never picked, and with no such pair the first usable recording is taken, as before
    expect(planVoiceSetup(inputs({ scan: { ...both, audiocppVoices: [f('C:\\Temp\\a.wav'), f('E:\\Backups\\voices\\bright-woman-ref.wav', true)], speechcppVoices: [f('E:\\Backups\\voices\\bright-woman.voice.gguf', true)] }, choice: { engine: 'audiocpp' } })).patch.talk.speech?.audiocpp?.voiceRef).toBe('C:\\Temp\\a.wav');
    // a choice the cards do not fit is not taken
    expect(planVoiceSetup(inputs({ cards: [R9700], choice: { engine: 'audiocpp' } })).engine.id).toBe('speechcpp');
  });

  it('on a 16 GB NVIDIA card alone: no card step, Kokoro first; opting into audio.cpp shows warning, downloads with role/chip/size, and room checked', () => {
    const k = planVoiceSetup(inputs({ cards: [RTX16], scan: { ...EMPTY, vad: FOUND.vad, asr: FOUND.asr }, downloads: true }));
    expect(k.engine.id).toBe('kokoro');
    expect(k.engine.other).toBe('audiocpp');
    expect(k.card?.stepRequired).toBe(false);
    const p = planVoiceSetup(inputs({ cards: [RTX16], scan: { ...EMPTY, vad: FOUND.vad, asr: FOUND.asr, audiocppVoices: FOUND.audiocppVoices }, downloads: true, choice: { engine: 'audiocpp' } }));
    expect(p.engine.id).toBe('audiocpp');
    expect(p.engine.warning).toBe(AUDIOCPP_16GB_WARNING);
    expect(p.card?.stepRequired).toBe(false);
    expect(p.downloads).toEqual([
      { id: 'program', engine: 'audiocpp', name: 'audio.cpp v0.9.6 for NVIDIA cards', role: 'Speech server program (CUDA)', runsOn: RTX16.name, note: 'Apache-2.0', bytes: 857_977_125, from: 'github.com/0xShug0/audio.cpp', to: 'C:\\Users\\you\\Lattice Aspect\\Voice\\audio.cpp\\v0.9.6-cuda13.3' },
      { id: 'package', engine: 'audiocpp', name: 'Drama 3 for audio.cpp', role: 'Voice model', runsOn: `${RTX16.name} (~9.7 GB VRAM + ~17 GB RAM)`, note: 'Fish Audio Community License', bytes: AUDIOCPP_PACKAGE.bytes, from: 'huggingface.co/Jmica/Drama-3-GGUF', to: `C:\\Users\\you\\Lattice Aspect\\Voice\\models\\Drama-3-GGUF\\${AUDIOCPP_PACKAGE.file}` },
    ]);
    expect(p.downloadBytes).toBe(857_977_125 + AUDIOCPP_PACKAGE.bytes);
    expect(stepOf(p, 'program')).toMatchObject({ state: 'download', bytes: 857_977_125, says: expect.stringMatching(/^Download audio\.cpp v0\.9\.6 for NVIDIA cards from its GitHub release \(858 MB: the program and its CUDA runtime\), each file checked to be the one published/) });
    expect(stepOf(p, 'model')).toMatchObject({ state: 'download', says: expect.stringMatching(/^Download Drama 3 for audio\.cpp \(24\.6 GB\) from Hugging Face, Jmica\/Drama-3-GGUF, checked to be the file that was published.*Under the Fish Audio Community License\.$/) });
    // the package, the program and four times it to unpack, and 2 GiB spare — with plain breakdown (V6)
    expect(p.space).toEqual({ drive: 'C:', needBytes: AUDIOCPP_PACKAGE.bytes + 857_977_125 * 5 + 2 * GIB, freeBytes: 400 * GIB, enough: true, detail: expect.stringMatching(/25\.5 GB download \+ 3\.4 GB unpack room \+ 2\.1 GB spare/) });
    expect(p.blocked).toBeUndefined();
    const tight = planVoiceSetup(inputs({ cards: [RTX16], scan: EMPTY, downloads: true, choice: { engine: 'audiocpp' }, space: { drive: 'C:', freeBytes: 20 * GIB } }));
    expect(tight.blocked).toBe(`There is not enough free space on C: for the download: it needs ${setupSize(tight.space!.needBytes)} and has 21.5 GB. Use Browse to choose a folder on a drive with more room.`);
    // in a build without the download, the steps say where to get them
    const without = planVoiceSetup(inputs({ cards: [RTX16], scan: EMPTY, choice: { engine: 'audiocpp' } }));
    expect([stepOf(without, 'program').state, stepOf(without, 'model').state, stepOf(without, 'speaker').state, without.downloads]).toEqual(['missing', 'missing', 'missing', []]);
  });

  it('an 8–12 GB card: selects Kokoro-82M on CPU with no card step', () => {
    const p = planVoiceSetup(inputs({ cards: [RTX12] }));
    expect(p.engine.id).toBe('kokoro');
    expect(p.card?.stepRequired).toBe(false);
    expect(p.engine.why).toContain('Kokoro-82M runs on your processor (CPU)');
    expect(p.state).toBe('offer');
  });

  it('a voice already set up and in place (including a chosen voice) is kept whatever the cards say; without a chosen voice it is NOT ready (V7)', () => {
    const t = talk((x) => { x.speech.engine = 'audiocpp'; x.speech.audiocpp.folder = 'E:\\a'; x.speech.audiocpp.model = 'E:\\a.gguf'; x.speech.audiocpp.voiceRef = 'E:\\voices\\heart-clear-ref.wav'; x.ears.vadFolder = 'E:\\v'; x.ears.asrFolder = 'E:\\r'; });
    const here = { ...NONE_HERE, vad: true, asr: true, audiocppFolder: true, audiocppModel: true, audiocppVoice: true };
    const p = planVoiceSetup(inputs({ cards: [RTX12], talk: t, here, voiceOn: true, path: 'talk', scan: EMPTY }));
    expect(p.state).toBe('ready');
    expect(p.engine.id).toBe('audiocpp');
    expect(p.voice?.chosenName).toBe('Heart (Clear)');
    expect(p.patch).toEqual({ talk: {} });
    expect(p.steps.at(-1)).toMatchObject({ id: 'call', state: 'ready', action: 'start-call' });
    expect(p.steps.every((s) => s.state === 'ready')).toBe(true);
    // V7: with no voice chosen, setup is NOT ready — offers downloading a starter voice when downloads are on, or marks missing when off
    const noVoiceDl = planVoiceSetup(inputs({ cards: [RTX16], talk: talk((x) => { x.speech.engine = 'audiocpp'; x.speech.audiocpp.folder = 'E:\\a'; x.speech.audiocpp.model = 'E:\\a.gguf'; x.ears.vadFolder = 'E:\\v'; x.ears.asrFolder = 'E:\\r'; }), here: { ...here, audiocppVoice: false }, voiceOn: true, path: 'talk', scan: EMPTY, downloads: true }));
    expect(noVoiceDl.state).toBe('offer');
    expect(stepOf(noVoiceDl, 'speaker').state).toBe('download');
    expect(noVoiceDl.downloads.map((d) => [d.id, d.voiceId])).toEqual([['voice', STARTER_VOICES[0]!.id]]);
    // Picking the second starter voice switches the planned voice download
    const altVoice = planVoiceSetup(inputs({ cards: [RTX16], talk: talk((x) => { x.speech.engine = 'audiocpp'; x.speech.audiocpp.folder = 'E:\\a'; x.speech.audiocpp.model = 'E:\\a.gguf'; x.ears.vadFolder = 'E:\\v'; x.ears.asrFolder = 'E:\\r'; }), here: { ...here, audiocppVoice: false }, voiceOn: true, path: 'talk', scan: EMPTY, downloads: true, choice: { voice: 'heart-narrative' } }));
    expect(altVoice.voice?.chosenName).toBe('Heart (Narrative)');
    expect(altVoice.downloads.map((d) => d.voiceId)).toEqual(['heart-narrative']);
    // a speech server the owner runs is kept too
    const own = planVoiceSetup(inputs({ talk: talk((x) => { x.speech.engine = 'openai-compatible'; x.speech.openaiCompatible.url = 'http://127.0.0.1:8880'; }) }));
    expect([own.engine.id, stepOf(own, 'engine').state, own.steps.some((s) => s.id === 'program')]).toEqual(['openai-compatible', 'ready', false]);
  });

  it('speech.cpp the owner runs himself, answering at its address, is kept as it is; while the downloads run the press waits', () => {
    const own = planVoiceSetup(inputs({ ownSpeechServer: true }));
    expect(own.engine).toMatchObject({ id: 'speechcpp', why: 'You run speech.cpp yourself at http://127.0.0.1:8093, and it answers, so it is kept as it is.' });
    expect(own.steps.some((s) => s.id === 'program' || s.id === 'model')).toBe(false);
    expect(own.patch.talk.speech).toBeUndefined();
    // not answering: the plan sets it up from what the scan found, as for a newcomer
    expect(planVoiceSetup(inputs({ ownSpeechServer: false })).patch.talk.speech?.speechcpp?.program).toBe('D:\\Voice\\speech.cpp\\speech.exe');
    const busy = planVoiceSetup(inputs({ cards: [RTX16], scan: EMPTY, downloads: true, downloading: true }));
    expect(busy.blocked).toBe('Set up voice is downloading. It carries on in the background. Cancel stops it and keeps what was downloaded.');
  });

  it('a copy in a backup folder is listed by the scan and never picked', () => {
    const scan: VoiceSetupScan = { ...FOUND, speechcppPrograms: [f('E:\\Backups\\speech.cpp\\speech.exe', true)], speechcppVoices: [f('E:\\Backups\\voices\\x.voice.gguf', true)], audiocppVoices: [] };
    const p = planVoiceSetup(inputs({ scan, cards: [R9700] }));
    expect(p.engine.id).toBe('speechcpp');
    expect(stepOf(p, 'program').state).toBe('missing');
    expect(p.patch.talk.speech?.speechcpp?.program).toBeUndefined();
    expect(stepOf(p, 'speaker')).toMatchObject({ state: 'missing', says: expect.stringMatching(/changes voice between sentences/) });
  });

  it('the brain (V9): exposes every ready runtime with usage notes; picks confirmed/ready default, honours choice.brain, and keeps a chosen local brain', () => {
    const def = planVoiceSetup(inputs());
    expect(stepOf(def, 'brain')).toMatchObject({ state: 'ready', says: 'Codex is the brain — calls use your ChatGPT (Codex) subscription’s usage.' });
    expect(def.brain?.chosen).toBe('codex');
    expect(def.brain?.options.map((o) => o.id)).toEqual(['claude', 'codex']);
    expect(def.brain?.usageNote).toBe('Calls use your ChatGPT (Codex) subscription’s usage.');
    const pickedClaude = planVoiceSetup(inputs({ choice: { brain: 'claude' } }));
    expect(pickedClaude.brain?.chosen).toBe('claude');
    expect(pickedClaude.brain?.usageNote).toBe('Calls use your Claude subscription’s usage.');
    expect(pickedClaude.patch.talk.brain).toEqual({ runtime: 'claude' });
    // Unknown sign-in is labelled honestly ("sign-in not confirmed"), never "Ready on this PC"
    expect(def.brain?.options.find((o) => o.id === 'codex')?.tag).toBe('Sign-in not confirmed');
    expect(def.brain?.options.find((o) => o.id === 'codex')?.summary).toContain('sign-in not confirmed');
    // An explicitly chosen brain that became unavailable is REFUSED rather than silently replaced by another subscription
    const claudeGone = planVoiceSetup(inputs({ brains: { codex: [], claude: ['Claude Code is not installed.'] }, choice: { brain: 'claude' } }));
    expect(claudeGone.blocked).toContain('Claude Code is no longer ready on this PC');
    expect(claudeGone.patch.talk.brain).toBeUndefined();
    expect(stepOf(claudeGone, 'brain').state).toBe('missing');
    const noCodex = planVoiceSetup(inputs({ brains: { codex: ['Codex is not installed.'], claude: [] } }));
    expect([stepOf(noCodex, 'brain').state, noCodex.patch.talk.brain]).toEqual(['set', { runtime: 'claude' }]);
    const local = { id: 'profile-qwen', label: 'Qwen3.5 9B', model: 'qwen3.5-9b', window: 131072 };
    const none = planVoiceSetup(inputs({ brains: { codex: ['x'], claude: ['y'] }, localServers: [local] }));
    expect(none.patch.talk.brain).toEqual({ runtime: 'local', endpoint: 'profile-qwen', model: '' });
    expect(stepOf(none, 'brain').says).toBe('Use Qwen3.5 9B (qwen3.5-9b), running on this PC, as the brain — uses no cloud subscription.');
    expect(none.brain?.usageNote).toBe('Runs on this PC — uses no cloud subscription.');
    const nothing = planVoiceSetup(inputs({ brains: { codex: ['x'], claude: ['y'] } }));
    expect(stepOf(nothing, 'brain')).toMatchObject({ state: 'missing', action: 'open-local-models' });
    expect(nothing.brain).toBeUndefined();
    // by choice, a local model even with Codex ready
    expect(planVoiceSetup(inputs({ localServers: [local], choice: { brain: 'local' } })).patch.talk.brain).toEqual({ runtime: 'local', endpoint: 'profile-qwen', model: '' });
    // a local brain whose server stopped: start it, never a quiet switch to Codex
    const stopped = planVoiceSetup(inputs({ talk: talk((x) => { x.brain = { runtime: 'local', model: '', effort: '', endpoint: 'profile-gone' }; }) }));
    expect([stepOf(stopped, 'brain').state, stepOf(stopped, 'brain').action, stopped.patch.talk.brain]).toEqual(['missing', 'open-local-models', undefined]);
  });

  it('Voice talk off (V8): part of the one click with no restart; held off only when AGENTIC_OS_MODULES_OFF forces it; paused waits', () => {
    const off = planVoiceSetup(inputs({ talkModule: false }));
    expect(stepOf(off, 'module')).toMatchObject({ state: 'set', says: 'Turn Voice talk on. Calls need it, and it works straight away with no restart.' });
    expect(off.patch.enableTalkModule).toBe(true);
    expect(off.talkModuleNote).toContain('Voice calls need Voice talk.');
    expect(off.state).toBe('offer');
    expect(stepOf(off, 'call').says).toBe('Click Set up voice, then start a call with the voice button.');
    // Only when AGENTIC_OS_MODULES_OFF holds Voice talk off is it missing
    const forced = planVoiceSetup(inputs({ talkModule: false, talkModuleForcedOff: true }));
    expect(stepOf(forced, 'module')).toMatchObject({ state: 'missing', action: 'open-modules' });
    expect(forced.patch.enableTalkModule).toBeUndefined();
    expect(stepOf(forced, 'call').says).toBe('A call can start once voice talk is in place.');
    // found in real use (2026-11-23): two or more are joined with "and", not a bare comma
    expect(stepOf(planVoiceSetup(inputs({ talkModule: false, talkModuleForcedOff: true, brains: { codex: ['x'], claude: ['y'] } })), 'call').says).toBe('A call can start once voice talk and the brain are in place.');
    expect(stepOf(planVoiceSetup(inputs({ talkModule: false, talkModuleForcedOff: true, brains: { codex: ['x'], claude: ['y'] }, scan: { ...EMPTY, vad: FOUND.vad, asr: FOUND.asr, speechcppVoices: FOUND.speechcppVoices } })), 'call').says).toBe('A call can start once voice talk, its program, its voice model and the brain are in place.');
    expect(planVoiceSetup(inputs({ paused: 'Lattice Aspect is paused.' })).blocked).toBe('Lattice Aspect is paused. Set up voice can run once Lattice Aspect is resumed.');
  });

  it('hearing models not on the PC are downloaded with the press, each with its size and licence; one found is used, never downloaded again', () => {
    const hearing = { vad: { file: HEARING_RELEASE.vad.file, bytes: HEARING_RELEASE.vad.bytes }, asr: { file: HEARING_RELEASE.asr.file, bytes: HEARING_RELEASE.asr.bytes } };
    const offer = { ...inputs().offer, hearing };
    const p = planVoiceSetup(inputs({ scan: { ...FOUND, vad: [], asr: [] }, downloads: true, offer }));
    expect(stepOf(p, 'ears')).toMatchObject({ state: 'download', bytes: 643_854 + HEARING_RELEASE.asr.bytes, path: 'C:\\Users\\you\\Lattice Aspect\\Voice\\hearing' });
    expect(stepOf(p, 'ears').says).toBe('Download Silero VAD (644 KB, MIT), which finds where you start and stop speaking, and Parakeet TDT 0.6B v2, int8 (482 MB, NVIDIA\'s weights under CC BY 4.0, exported by sherpa-onnx under Apache-2.0), which writes down what you say, from the sherpa-onnx releases on GitHub, each checked to be the file that was published; Parakeet\'s archive is unpacked with Windows\' own tar. Both run on the CPU (processor), not on a graphics card.');
    expect(p.downloads.map((d) => [d.id, d.bytes, d.to])).toEqual([
      ['vad', 643_854, 'C:\\Users\\you\\Lattice Aspect\\Voice\\hearing\\silero'],
      ['asr', HEARING_RELEASE.asr.bytes, 'C:\\Users\\you\\Lattice Aspect\\Voice\\hearing\\sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8'],
    ]);
    // the file kept whole, the archive with four times its size to unpack, and 2 GiB spare
    expect(p.space).toMatchObject({ drive: 'C:', needBytes: 643_854 + HEARING_RELEASE.asr.bytes * 5 + 2 * GIB, freeBytes: 400 * GIB, enough: true });
    expect(p.state).toBe('offer');
    // Parakeet found, Silero not: only Silero is downloaded, and the found folder is set
    const one = planVoiceSetup(inputs({ scan: { ...FOUND, vad: [] }, downloads: true, offer }));
    expect([one.downloads.map((d) => d.id), one.patch.talk.ears]).toEqual([['vad'], { asrFolder: 'D:\\Voice\\hearing\\parakeet' }]);
    // both found: nothing downloaded
    expect(planVoiceSetup(inputs({ downloads: true, offer })).downloads).toEqual([]);
    // no downloader (Local models off): said, with the exact files and where to get them
    const without = planVoiceSetup(inputs({ scan: { ...FOUND, vad: [], asr: [] } }));
    expect(stepOf(without, 'ears')).toMatchObject({ state: 'missing', says: `The voice-activity and speech-recognition models were not found on this PC. Downloads need Local models on. Get silero_vad.onnx and sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8.tar.bz2 from ${HEARING_RELEASE.page} and choose their folders in Voice settings.` });
    expect(without.patch.talk.ears).toBeUndefined();
  });

  it('card rule & F3/F4/N6 (2026-11-27): non-display card first, legacy saved device shown honestly, multi-NVIDIA honest for audio.cpp, failed hardware never hangs', () => {
    const r9700 = { ...R9700, freeBytes: 31.4 * GIB, drivesDisplay: false };
    const rtxDisplay = { ...RTX16, freeBytes: 13.5 * GIB, drivesDisplay: true };
    const rtxHeadless = { name: 'NVIDIA GeForce RTX 4090', vendor: 'nvidia' as const, totalBytes: 24 * GIB, freeBytes: 23.2 * GIB, drivesDisplay: false };
    const amdDisplay32 = { name: 'AMD Display 32G', vendor: 'amd' as const, totalBytes: 32 * GIB, freeBytes: 31.8 * GIB, drivesDisplay: true };

    // Non-display card wins over display card even when the display card has slightly more free memory
    expect(rankVoiceCards([amdDisplay32, r9700]).map((c) => c.name)).toEqual([r9700.name, amdDisplay32.name]);
    expect(pickVoiceCard([rtxDisplay, r9700])?.name).toBe(r9700.name);
    expect(pickVoiceCard([rtxDisplay, r9700], 'speechcpp')?.name).toBe(r9700.name);
    expect(pickVoiceCard([rtxDisplay, rtxHeadless], 'audiocpp')?.name).toBe(rtxHeadless.name);
    expect(pickVoiceCard([rtxDisplay])?.name).toBe(rtxDisplay.name);
    expect(pickVoiceCard([rtxDisplay], 'audiocpp')?.name).toBe(rtxDisplay.name);

    // Planner highlights R9700 first on dual-GPU PC and writes speechcpp.device
    const autoPlan = planVoiceSetup(inputs({ cards: [rtxDisplay, r9700] }));
    expect(autoPlan.card).toMatchObject({ chosen: r9700.name, stepRequired: true, selectable: true, reason: 'Picked for you: the most free memory, and not driving a display.' });
    expect(autoPlan.patch.talk.speech?.speechcpp?.device).toBe(r9700.name);

    // Picking the RTX 4080 SUPER selects Kokoro first; opting into audio.cpp discloses display + free memory
    const switched = planVoiceSetup(inputs({ cards: [rtxDisplay, r9700], choice: { card: rtxDisplay.name, engine: 'audiocpp' } }));
    expect(switched.card).toMatchObject({ chosen: rtxDisplay.name, reason: 'Selected by you from the options found on this PC.', displayNote: 'Also drives your display.' });
    expect(switched.engine.id).toBe('audiocpp');
    expect(voiceCardDetails(r9700)).toBe('31.4 of 32 GB free · not driving a display');
    expect(voiceCardDetails(r9700)).not.toContain(r9700.name);

    // Tight free VRAM on display card: says untried plainly, refuses nothing by assumption (F6)
    const tightMem = planVoiceSetup(inputs({ cards: [{ ...RTX16, freeBytes: 7.5 * GIB, drivesDisplay: true }], scan: EMPTY, downloads: true, choice: { engine: 'audiocpp' } }));
    expect(tightMem.card?.memoryNote).toMatch(/untried/);
    expect(tightMem.blocked).toBeUndefined();

    // F4: legacy saved device like "Vulkan0" is shown honestly instead of hidden behind auto-pick
    const legacyTalk = talk((x) => { x.speech.speechcpp.program = 'D:\\speech.exe'; x.speech.speechcpp.model = 'D:\\drama.gguf'; x.speech.speechcpp.device = 'Vulkan0'; });
    const legacyPlan = planVoiceSetup(inputs({ cards: [rtxDisplay, r9700], talk: legacyTalk, here: { ...NONE_HERE, speechcppProgram: true, speechcppModel: true, vad: true, asr: true }, voiceOn: true, path: 'talk' }));
    expect(legacyPlan.card).toMatchObject({ chosen: 'Vulkan0', savedLegacy: 'Vulkan0' });
    expect(legacyPlan.card?.reason).toContain('Settings currently name "Vulkan0"');

    // F3: two NVIDIA cards -> audio.cpp (opted in) says it chooses its CUDA card itself (never guesses)
    const twoNv = planVoiceSetup(inputs({ cards: [rtxDisplay, rtxHeadless], scan: EMPTY, downloads: true, choice: { engine: 'audiocpp' } }));
    expect(twoNv.engine.id).toBe('audiocpp');
    expect(twoNv.engine.why).toContain('audio.cpp picks which one');
    expect(twoNv.downloads.find((d) => d.id === 'program')?.runsOn).toContain('audio.cpp picks which one');

    // N6: failed hardware read never stays stuck in 'reading' and falls back cleanly to Kokoro on CPU
    const failedHw = planVoiceSetup(inputs({ cards: null, hardwareError: 'CIM timed out', scan: EMPTY }));
    expect(failedHw.state).not.toBe('reading');
    expect(failedHw.engine.id).toBe('kokoro');
    expect(failedHw.engine.why).toContain('Graphics cards could not be read on this PC (CIM timed out)');
  });

  it('newcomer default brain (2026-11-27): prefers a runtime confirmed signed in and working over default Codex, and never picks a signed-out CLI', () => {
    const claudeConfirmed = planVoiceSetup(inputs({ brainState: { codex: { signedIn: 'unknown', configured: false }, claude: { signedIn: 'yes', configured: true } } }));
    expect(claudeConfirmed.patch.talk.brain).toEqual({ runtime: 'claude' });
    expect(stepOf(claudeConfirmed, 'brain')).toMatchObject({ state: 'set', says: 'Use Claude Code as the brain (confirmed signed in) — calls use your Claude subscription’s usage.' });

    const codexSignedOut = planVoiceSetup(inputs({ brainState: { codex: { signedIn: 'no', configured: false }, claude: { signedIn: 'yes', configured: true } } }));
    expect(codexSignedOut.patch.talk.brain).toEqual({ runtime: 'claude' });

    const bothOut = planVoiceSetup(inputs({ brainState: { codex: { signedIn: 'no' }, claude: { signedIn: 'no' } } }));
    expect(stepOf(bothOut, 'brain').state).toBe('missing');

    // No-models newcomer with empty hardware reading (e.g. Windows Sandbox / CPU-only): offers Kokoro on CPU (~833 MB) with no card step
    const hearing = { vad: { file: HEARING_RELEASE.vad.file, bytes: HEARING_RELEASE.vad.bytes }, asr: { file: HEARING_RELEASE.asr.file, bytes: HEARING_RELEASE.asr.bytes } };
    const sandbox = planVoiceSetup(inputs({ cards: [], scan: EMPTY, downloads: true, offer: { ...inputs().offer, hearing }, brains: { codex: ['missing'], claude: ['missing'] } }));
    expect(sandbox.engine.id).toBe('kokoro');
    expect(sandbox.card).toBeUndefined();
    expect(sandbox.downloads.map((d) => d.id)).toEqual(['vad', 'asr', 'package']);
    expect(stepOf(sandbox, 'ears').state).toBe('download');
  });

  it('V1 (2026-11-27): with audio.cpp already set up on RTX 4080 SUPER, clicking R9700 switches to speech.cpp on R9700 (never naming R9700 for audio.cpp), and clicking back switches with zero downloads', () => {
    const r9700 = { ...R9700, id: 'gpu-amd', freeBytes: 31.4 * GIB, drivesDisplay: true };
    const rtx = { ...RTX16, id: 'gpu-nv', freeBytes: 13.5 * GIB, drivesDisplay: true };
    const t = talk((x) => {
      x.speech.engine = 'audiocpp';
      x.speech.audiocpp.folder = 'C:\\Trial\\voice-downloads\\audio.cpp\\v0.9.6-cuda13.3';
      x.speech.audiocpp.model = `C:\\Trial\\voice-downloads\\models\\Drama-3-GGUF\\${AUDIOCPP_PACKAGE.file}`;
      x.speech.audiocpp.voiceRef = 'C:\\Trial\\voice-downloads\\voices\\heart-clear-ref.wav';
      x.ears.vadFolder = 'C:\\Trial\\voice-downloads\\hearing\\silero';
      x.ears.asrFolder = 'C:\\Trial\\voice-downloads\\hearing\\parakeet';
    });
    const here = { ...NONE_HERE, vad: true, asr: true, audiocppFolder: true, audiocppModel: true, audiocppVoice: true };
    // Initially ready on audio.cpp / RTX 4080 SUPER
    const ready = planVoiceSetup(inputs({ cards: [rtx, r9700], talk: t, here, voiceOn: true, path: 'talk', scan: EMPTY, downloads: true }));
    expect(ready.state).toBe('ready');
    expect(ready.engine.id).toBe('audiocpp');
    expect(ready.card?.chosen).toBe(rtx.name);

    // Clicking R9700 in Voice setup switches the plan to speech.cpp on R9700 with its downloads (reusing the existing voice ref!)
    const toR9700 = planVoiceSetup(inputs({ cards: [rtx, r9700], talk: t, here, voiceOn: true, path: 'talk', scan: EMPTY, downloads: true, choice: { card: r9700.name } }));
    expect(toR9700.state).toBe('offer');
    expect(toR9700.engine.id).toBe('speechcpp');
    expect(toR9700.engine.warning).toBeUndefined();
    expect(toR9700.card?.chosen).toBe(r9700.name);
    expect(toR9700.card?.memoryNote).toContain('about 22 GB of graphics memory');
    expect(toR9700.card?.memoryNote).not.toContain('audio.cpp');
    expect(toR9700.switchNote).toContain('Calls currently use audio.cpp on NVIDIA GeForce RTX 4080 SUPER');
    expect(toR9700.switchNote).toContain('switches back with nothing to download');
    expect(toR9700.patch.talk.speech).toMatchObject({ engine: 'speechcpp', speechcpp: { device: r9700.name, voiceFile: 'C:\\Trial\\voice-downloads\\voices\\heart-clear-ref.wav' } });
    expect(toR9700.downloads.map((d) => [d.id, d.engine, d.runsOn])).toEqual([
      ['program', 'speechcpp', r9700.name],
      ['package', 'speechcpp', `${r9700.name} (~22 GB VRAM)`],
    ]);

    // After R9700 is also installed, clicking RTX 4080 SUPER switches back to audio.cpp with ZERO downloads
    const bothTalk = talk((x) => {
      Object.assign(x.speech, t.speech);
      x.speech.engine = 'speechcpp';
      x.speech.speechcpp.device = r9700.name;
      x.speech.speechcpp.program = 'C:\\Trial\\voice-downloads\\speech.cpp\\v0.11.0-vulkan\\speech.exe';
      x.speech.speechcpp.model = 'C:\\Trial\\voice-downloads\\models\\drama-3-GGUF\\Drama-35B-A3B-v3-Q4_K.gguf';
      x.speech.speechcpp.voiceFile = 'C:\\Trial\\voice-downloads\\voices\\heart-clear-ref.wav';
      x.ears = { ...t.ears };
    });
    const bothHere = { ...here, speechcppProgram: true, speechcppModel: true, speechcppVoice: true };
    const backToNv = planVoiceSetup(inputs({ cards: [rtx, r9700], talk: bothTalk, here: bothHere, voiceOn: true, path: 'talk', scan: EMPTY, downloads: true, choice: { card: rtx.name } }));
    expect(backToNv.state).toBe('offer');
    expect(backToNv.engine.id).toBe('audiocpp');
    expect(backToNv.downloads).toEqual([]);
    expect(backToNv.patch.talk.speech).toEqual({ engine: 'audiocpp' });
    expect(backToNv.switchNote).toContain('with nothing to download');
  });

  it('A4 & A5 (2026-11-27): two NVIDIA cards never guess a card name in switchNote; working setup missing only a voice says calls already work', () => {
    const r9700 = { ...R9700, id: 'gpu-amd', freeBytes: 31.4 * GIB, drivesDisplay: false };
    const rtx4080 = { ...RTX16, id: 'gpu-nv1', freeBytes: 13.5 * GIB, drivesDisplay: true };
    const rtx4090 = { name: 'NVIDIA GeForce RTX 4090', id: 'gpu-nv2', vendor: 'nvidia' as const, totalBytes: 24 * GIB, freeBytes: 22 * GIB, drivesDisplay: false };
    const auTalk = talk((x) => {
      x.speech.engine = 'audiocpp';
      x.speech.audiocpp.folder = 'C:\\Voice\\audio.cpp\\v0.9.6-cuda13.3';
      x.speech.audiocpp.model = `C:\\Voice\\models\\Drama-3-GGUF\\${AUDIOCPP_PACKAGE.file}`;
      x.speech.audiocpp.voiceRef = 'C:\\Voice\\voices\\heart-clear-ref.wav';
      x.ears.vadFolder = 'C:\\Voice\\hearing\\silero';
      x.ears.asrFolder = 'C:\\Voice\\hearing\\parakeet';
    });
    const auHere = { ...NONE_HERE, vad: true, asr: true, audiocppFolder: true, audiocppModel: true, audiocppVoice: true };
    // A4: switching from audio.cpp on a 2-NVIDIA-card PC to R9700 must NOT guess RTX 4090 or RTX 4080 SUPER
    const switchFromTwoNv = planVoiceSetup(inputs({ cards: [rtx4080, rtx4090, r9700], talk: auTalk, here: auHere, voiceOn: true, path: 'talk', scan: EMPTY, downloads: true, choice: { card: r9700.name } }));
    expect(switchFromTwoNv.switchNote).toContain('Calls currently use audio.cpp (audio.cpp picks which NVIDIA card)');
    expect(switchFromTwoNv.switchNote).not.toContain('audio.cpp on NVIDIA');
    expect(switchFromTwoNv.switchNote).toContain('calls keep using audio.cpp until every download finishes');

    // A5: working speech.cpp setup with no voice chosen says calls already work (both with downloads on -> offer, and off -> none)
    const spNoVoice = talk((x) => {
      x.speech.engine = 'speechcpp';
      x.speech.speechcpp.program = 'C:\\Voice\\speech.exe';
      x.speech.speechcpp.model = 'C:\\Voice\\Drama-35B-A3B-v3-Q4_K.gguf';
      x.speech.speechcpp.device = r9700.name;
      x.ears.vadFolder = 'C:\\Voice\\hearing\\silero';
      x.ears.asrFolder = 'C:\\Voice\\hearing\\parakeet';
    });
    const spHereNoVoice = { ...NONE_HERE, vad: true, asr: true, speechcppProgram: true, speechcppModel: true };
    const offerNoVoice = planVoiceSetup(inputs({ cards: [r9700], talk: spNoVoice, here: spHereNoVoice, voiceOn: true, path: 'talk', scan: EMPTY, downloads: true }));
    expect(offerNoVoice.state).toBe('offer');
    expect(offerNoVoice.callsReadyNote).toBe('Your voice setup already works and calls can start now. Choosing one voice below is the only step left so Drama 3 stays in the same voice for every sentence.');
    expect(stepOf(offerNoVoice, 'call')).toMatchObject({ state: 'ready', action: 'start-call' });

    const noneNoVoice = planVoiceSetup(inputs({ cards: [r9700], talk: spNoVoice, here: spHereNoVoice, voiceOn: true, path: 'talk', scan: EMPTY, downloads: false }));
    expect(noneNoVoice.state).toBe('none');
    expect(noneNoVoice.callsReadyNote).toContain('Your voice setup already works and calls can start now');
    expect(stepOf(noneNoVoice, 'call')).toMatchObject({ state: 'ready', action: 'start-call' });
  });
});
