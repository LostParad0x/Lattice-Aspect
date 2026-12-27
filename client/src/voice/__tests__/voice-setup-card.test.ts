import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { describe, expect, it } from 'vitest';
import { DEFAULT_VOICE_TALK } from '@shared/voice';
import { AUDIOCPP_PACKAGE, AUDIOCPP_RELEASE, HEARING_RELEASE, planVoiceSetup, setupSize, type VoiceSetupInputs, type VoiceSetupReport, type VoiceSetupScan } from '@shared/voice-setup';
import { VoiceSetupCard, type VoiceSetupCardProps } from '../VoiceSetupCard';
import { AudioCppRows, KOKORO_NO_SERVER_WARM_NOTE, KokoroRows, TalkSettingsBody } from '../VoiceTalkSettings';

/** The one-press voice setup's card (2026-11-23): each state drawn from a plan the shared planner made on stand-in state. */

const GIB = 1024 ** 3;
const R9700 = { name: 'AMD Radeon AI PRO R9700', vendor: 'amd' as const, totalBytes: 31.9 * GIB };
const RTX16 = { name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia' as const, totalBytes: 15.99 * GIB };
const f = (p: string) => ({ path: p, backup: false });
const EMPTY: VoiceSetupScan = { at: 'now', tookMs: 5, vad: [], asr: [], speechcppPrograms: [], speechcppModels: [], speechcppVoices: [], audiocppFolders: [], audiocppPackages: [], audiocppVoices: [], notes: [] };
const here = { vad: false, asr: false, speechcppProgram: false, speechcppModel: false, speechcppVoice: false, audiocppFolder: false, audiocppModel: false, audiocppVoice: false };
const inputs = (over: Partial<VoiceSetupInputs> = {}): VoiceSetupInputs => ({
  voiceOn: false, talkModule: true, path: 'live', talk: structuredClone(DEFAULT_VOICE_TALK), cards: [RTX16], scan: { ...EMPTY, vad: [f('C:\\Voice\\silero')], asr: [f('C:\\Voice\\parakeet')], audiocppVoices: [f('C:\\Voice\\voices\\heart-clear-ref.wav')] }, here, brains: { codex: [], claude: [] }, localServers: [], localModels: true,
  downloads: true, offer: { program: { tag: 'v0.9.6', files: AUDIOCPP_RELEASE.files.map((x) => ({ name: x.name, bytes: x.bytes })) }, package: { repo: AUDIOCPP_PACKAGE.repo, revision: AUDIOCPP_PACKAGE.revision, file: AUDIOCPP_PACKAGE.file, bytes: AUDIOCPP_PACKAGE.bytes } },
  folder: 'C:\\Users\\you\\Lattice Aspect\\Voice', space: { drive: 'C:', freeBytes: 400 * GIB }, ...over,
});
const report = (i: VoiceSetupInputs): VoiceSetupReport => ({ plan: planVoiceSetup(i), folder: i.folder, notes: [], run: null });
const draw = (p: VoiceSetupCardProps) => renderToStaticMarkup(createElement(VoiceSetupCard, p));

describe('the voice setup card', () => {
  it('reading: one line, no button', () => {
    const html = draw({});
    expect(html).toContain('Reading this PC’s graphics cards');
    expect(html).not.toContain('<button');
  });

  it('a download offered: the speech program and why, what it needs in measured figures, downloads table with CPU/GPU roles, Browse folder, and one press', () => {
    const html = draw({ report: report(inputs({ choice: { engine: 'audiocpp' } })), onBrowseFolder: () => undefined });
    expect(html).toContain('audio.cpp · Drama 3');
    expect(html).toContain('Drama 3 is under the Fish Audio Community License');
    expect(html).toContain('measured on an RTX 4080 SUPER');
    expect(html).toContain('What will be downloaded');
    expect(html).toContain('Download audio.cpp v0.9.6 for NVIDIA cards');
    expect(html).toContain('858 MB');
    expect(html).toContain('24.6 GB');
    expect(html).toContain('Browse…');
    expect(html).not.toMatch(/<input[^>]*value="C:\\Users/);
    expect(html).toContain('Set up voice and download 25.5 GB');
    expect(html).toContain('needs 31.0 GB on C:');
    expect(html).toContain('Only the downloads above run when you click');
    // the hearing models found, set when you click Set up voice; the brain already in place
    expect(html).toMatch(/aria-label="Hearing: set when you click Set up voice"/);
    expect(html).toContain('Use the hearing models found on this PC (runs on CPU): Silero VAD in silero and Parakeet in parakeet.');
    expect(html).toMatch(/aria-label="The brain: in place"/);
  });

  it('the hearing models not on this PC: downloaded with the same press, each with its size and licence shown before it', () => {
    const hearing = { vad: { file: HEARING_RELEASE.vad.file, bytes: HEARING_RELEASE.vad.bytes }, asr: { file: HEARING_RELEASE.asr.file, bytes: HEARING_RELEASE.asr.bytes } };
    const i = inputs({ scan: EMPTY, offer: { ...inputs().offer, hearing }, choice: { engine: 'audiocpp' } });
    const plan = planVoiceSetup(i);
    const html = draw({ report: report(i) });
    expect(html).toMatch(/aria-label="Hearing: downloaded when you click Set up voice"/);
    expect(html).toContain('Silero VAD (644 KB, MIT), which finds where you start and stop speaking');
    expect(html).toContain('Parakeet TDT 0.6B v2, int8 (482 MB, NVIDIA&#x27;s weights under CC BY 4.0, exported by sherpa-onnx under Apache-2.0), which writes down what you say');
    expect(html).toContain('483 MB');
    expect(html).toContain('Silero VAD, Parakeet TDT 0.6B v2 (int8), audio.cpp v0.9.6 for NVIDIA cards, Drama 3 for audio.cpp and Starter voice: Heart (Clear)');
    expect(plan.downloads.map((d) => d.id)).toEqual(['vad', 'asr', 'program', 'package', 'voice']);
    expect(html).toContain(`Set up voice and download ${setupSize(plan.downloadBytes)}`);
    // one of them found: only the other is downloaded
    const one = planVoiceSetup(inputs({ scan: { ...EMPTY, vad: [f('C:\\Voice\\silero')] }, offer: { ...inputs().offer, hearing }, choice: { engine: 'audiocpp' } }));
    expect(one.downloads.map((d) => d.id)).toEqual(['asr', 'program', 'package', 'voice']);
    // a run under way names each file, the hearing models among them
    const running = draw({ report: { ...report(i), plan: planVoiceSetup({ ...i, downloading: true }), run: { id: 'r2', state: 'running', startedAt: 'now', steps: [{ id: 'vad', name: 'Silero VAD', state: 'done', detail: 'In C:\\Voice\\hearing\\silero' }, { id: 'asr', name: 'Parakeet TDT 0.6B v2 (int8)', state: 'running', progress: { doneBytes: 1.2e8, totalBytes: HEARING_RELEASE.asr.bytes } }, { id: 'program', name: 'audio.cpp v0.9.6 for NVIDIA cards', state: 'waiting' }] } }, onCancel: () => undefined });
    expect(running).toMatch(/aria-label="Silero VAD: done"/);
    expect(running).toContain('120 MB of 482 MB · 25 %');
    expect(running).toMatch(/aria-label="audio\.cpp v0\.9\.6 for NVIDIA cards: later"/);
  });

  it('8–12 GB card with nothing set up: offers Kokoro-82M on CPU with no card step, Heart first, untried disclosure, V8 Voice talk banner, and Open Local models', () => {
    const html = draw({ report: report(inputs({ cards: [{ name: 'NVIDIA GeForce RTX 4070', vendor: 'nvidia', totalBytes: 12 * GIB }], scan: EMPTY, brains: { codex: ['x'], claude: ['y'] }, talkModule: false })), onOpenModules: () => undefined, onOpenLocalModels: () => undefined, onOpenSettings: () => undefined });
    expect(html).toContain('Kokoro-82M (CPU)');
    expect(html).toContain('Apache-2.0 (espeak-ng-data excluded)');
    expect(html).toContain('Untried on an 8 GB card PC');
    expect(html).toContain('Voice calls need Voice talk. Clicking Set up voice turns it on, with no restart needed.');
    expect(html).not.toContain('Open Settings › Modules');
    expect(html).toContain('Open Local models');
    expect(html).not.toContain('Choose where voice runs');
  });

  it('32 GB NVIDIA card: offers speech.cpp first with Kokoro-82M as the lighter choice; a block says why the press waits', () => {
    const rtx5090 = { name: 'NVIDIA GeForce RTX 5090', vendor: 'nvidia' as const, totalBytes: 32 * GIB };
    const html = draw({ report: report(inputs({ cards: [rtx5090], scan: { ...EMPTY, speechcppPrograms: [f('C:\\s\\speech.exe')], speechcppModels: [f('C:\\s\\Drama-35B-A3B-v3-Q4_K.gguf')], speechcppVoices: [f('C:\\s\\voices\\warm.voice.gguf')] }, paused: 'Lattice Aspect is paused.' })) });
    expect(html).toContain('Use Kokoro-82M (CPU) instead');
    expect(html).toContain('Lattice Aspect is paused. Set up voice can run once Lattice Aspect is resumed.');
    expect(html).toMatch(/<button type="button" class="btn primary oc-go" disabled="">Set up voice<\/button>/);
  });

  it('a download under way: each file with its progress and Cancel; one that stopped short: what happened and Try again', () => {
    const base = report(inputs());
    const running = draw({ report: { ...base, plan: planVoiceSetup(inputs({ downloading: true })), run: { id: 'r1', state: 'running', startedAt: 'now', steps: [{ id: 'program', name: 'audio.cpp v0.9.6 for NVIDIA cards', state: 'done', detail: 'In C:\\Voice\\audio.cpp\\v0.9.6-cuda13.3' }, { id: 'package', name: 'Drama 3 for audio.cpp', state: 'running', progress: { doneBytes: 6e9, totalBytes: AUDIOCPP_PACKAGE.bytes } }] } }, onCancel: () => undefined });
    expect(running).toContain('Downloading for voice');
    expect(running).toContain('6.0 GB of 24.6 GB · 24 %');
    expect(running).toMatch(/aria-label="audio\.cpp v0\.9\.6 for NVIDIA cards: done"/);
    expect(running).toContain('>Cancel</button>');
    const stopped = draw({ report: { ...base, run: { id: 'r1', state: 'cancelled', startedAt: 'now', detail: 'Cancelled at "Drama 3 for audio.cpp". What was downloaded is kept: Press Set up voice again to go on from there.', steps: [{ id: 'package', name: 'Drama 3 for audio.cpp', state: 'stopped' }] } } });
    expect(stopped).toContain('The download was cancelled');
    expect(stopped).toContain('What was downloaded is kept');
    expect(stopped).toContain('>Try again</button>');
    // A1: switching from a working engine shows the deferNotice while downloads run
    const switching = draw({ report: { ...base, plan: planVoiceSetup(inputs({ downloading: true })), run: { id: 'r2', state: 'running', startedAt: 'now', deferNotice: 'Calls keep using speech.cpp while these files download. Switching to audio.cpp happens only once every file finishes and passes its SHA-256 check; cancelling leaves speech.cpp untouched.', steps: [{ id: 'package', name: 'Drama 3 for audio.cpp', state: 'running' }] } }, onCancel: () => undefined });
    expect(switching).toContain('Calls keep using speech.cpp while these files download.');
  });

  it('A5: working setup missing only a chosen voice renders callsReadyNote and Start a call so nobody reads it as broken', () => {
    const talk = structuredClone(DEFAULT_VOICE_TALK);
    talk.speech.engine = 'speechcpp';
    talk.speech.speechcpp.program = 'C:\\Voice\\speech.exe';
    talk.speech.speechcpp.model = 'C:\\Voice\\Drama.gguf';
    talk.speech.speechcpp.device = R9700.name;
    talk.ears.vadFolder = 'C:\\Voice\\vad';
    talk.ears.asrFolder = 'C:\\Voice\\asr';
    const html = draw({
      report: report(inputs({ cards: [R9700], talk, here: { ...here, vad: true, asr: true, speechcppProgram: true, speechcppModel: true }, voiceOn: true, path: 'talk', scan: EMPTY, downloads: false })),
      onStartCall: () => undefined,
      canStart: true,
    });
    expect(html).toContain('Your voice setup already works and calls can start now.');
    expect(html).toContain('>Start a call</button>');
  });

  it('right after a press with nothing left for the card: the settings are written and what is left is the owner\'s, in plain words; no "nothing is downloaded"', () => {
    // found in real use (2026-11-23): right after a successful press the header read "Nothing Set up voice can do yet", and
    // "only settings are written" and "nothing is downloaded" showed though the press had nothing to do
    const talk = structuredClone(DEFAULT_VOICE_TALK);
    talk.speech.engine = 'audiocpp';
    talk.speech.audiocpp.voiceRef = 'C:\\Voice\\voices\\heart-clear-ref.wav';
    const after = inputs({ talk, talkModule: false, talkModuleForcedOff: true, brains: { codex: ['x'], claude: ['y'] }, localModels: true, here: { ...here, vad: true, asr: true, audiocppFolder: true, audiocppModel: true, audiocppVoice: true }, voiceOn: true, path: 'talk' });
    const plan = planVoiceSetup(after);
    expect(plan.state).toBe('none');
    const html = draw({ report: report(after), pressed: true, onOpenModules: () => undefined, onOpenLocalModels: () => undefined });
    expect(html).toContain('The voice settings are written');
    expect(html).toContain('Set up voice wrote the voice settings. What is left is yours: turn Voice talk on in Settings › Modules, then restart Lattice Aspect and a brain: Codex or Claude Code signed in, or a local model running. Each step marked ! says how.');
    expect(html).not.toContain('Nothing Set up voice can do yet');
    expect(html).not.toContain('only settings are written');
    expect(html).not.toContain('nothing is downloaded');
    expect(html).not.toContain('>Set up voice</button>');
    expect(html).toContain('Open Settings › Modules');
    // the same plan seen later, without a press in this card: said without claiming a press
    const later = draw({ report: report(after) });
    expect(later).toContain('Set up voice has done its part');
    expect(later).toContain('Everything Set up voice can set is in place. What is left is yours:');
    // a step that is missing says "its voice model" plainly when downloads are off on an 8–12 GB card
    expect(planVoiceSetup(inputs({ cards: [{ name: 'NVIDIA GeForce RTX 4070', vendor: 'nvidia', totalBytes: 12 * GIB }], downloads: false })).steps.at(-1)!.says).toBe('A call can start once its voice model is in place.');
  });

  it('V8 & V9 first screen order: where voice runs -> what works there -> the voice -> the brain -> Voice talk notice -> one press, with usage disclosure', () => {
    const hearing = { vad: { file: HEARING_RELEASE.vad.file, bytes: HEARING_RELEASE.vad.bytes }, asr: { file: HEARING_RELEASE.asr.file, bytes: HEARING_RELEASE.asr.bytes } };
    const r9700 = { ...R9700, id: 'gpu-amd', freeBytes: 31.4 * GIB, drivesDisplay: false };
    const rtx = { ...RTX16, id: 'gpu-nv', freeBytes: 13.5 * GIB, drivesDisplay: true };
    const local = { id: 'qwen', label: 'Qwen3.5 9B', model: 'qwen3.5-9b', window: 131072 };
    const html = draw({
      report: report(inputs({
        talkModule: false,
        cards: [rtx, r9700],
        scan: EMPTY,
        offer: { ...inputs().offer, hearing },
        brainState: { codex: { signedIn: 'yes', configured: true }, claude: { signedIn: 'yes', configured: true } },
        localServers: [local],
      })),
    });
    const idxCard = html.indexOf('Choose where voice runs');
    const idxOpts = html.indexOf('Options for AMD Radeon AI PRO R9700');
    const idxVoice = html.indexOf('Choose the voice');
    const idxBrain = html.indexOf('Choose the brain');
    const idxModule = html.indexOf('Voice calls need Voice talk. Clicking Set up voice turns it on, with no restart needed.');
    const idxPress = html.indexOf('Set up voice and download');
    expect(idxCard).toBeGreaterThan(-1);
    expect(idxOpts).toBeGreaterThan(idxCard);
    expect(idxVoice).toBeGreaterThan(idxOpts);
    expect(idxBrain).toBeGreaterThan(idxVoice);
    expect(idxModule).toBeGreaterThan(idxBrain);
    expect(idxPress).toBeGreaterThan(idxModule);
    expect(html).toContain('role="radiogroup" aria-label="Brain"');
    expect(html).toContain('Claude Code');
    expect(html).toContain('Codex');
    expect(html).toContain('Local model · Qwen3.5 9B');
    expect(html).toContain('Calls use your ChatGPT (Codex) subscription’s usage.');
    // Selecting Claude Code in one press switches the highlight and usage note before downloading
    const claudeHtml = draw({
      report: report(inputs({
        talkModule: false,
        cards: [rtx, r9700],
        scan: EMPTY,
        offer: { ...inputs().offer, hearing },
        brainState: { codex: { signedIn: 'yes', configured: true }, claude: { signedIn: 'yes', configured: true } },
        choice: { brain: 'claude' },
      })),
    });
    expect(claudeHtml).toContain('Calls use your Claude subscription’s usage.');
    expect(claudeHtml).toContain('Selected by you from the brains on this PC.');
  });

  it('nothing found with both cards (2026-11-27, V6/V4/V7/16GB + Kokoro): unmistakable Selected card, CPU Kokoro in picker, unified numbering, space breakdown, voice picker, and 16 GB warning', () => {
    const hearing = { vad: { file: HEARING_RELEASE.vad.file, bytes: HEARING_RELEASE.vad.bytes }, asr: { file: HEARING_RELEASE.asr.file, bytes: HEARING_RELEASE.asr.bytes } };
    const r9700 = { ...R9700, id: 'gpu-amd', freeBytes: 31.4 * GIB, drivesDisplay: false };
    const rtx = { ...RTX16, id: 'gpu-nv', freeBytes: 13.5 * GIB, drivesDisplay: true };
    const html = draw({ report: report(inputs({ cards: [rtx, r9700], scan: EMPTY, offer: { ...inputs().offer, hearing } })), onBrowseFolder: () => undefined });
    // V6: unified numbering (no 1. / 2. on headings), unmistakable Selected pill, no duplicate card name inside card option
    expect(html).toContain('Choose where voice runs');
    expect(html).toContain('Processor (CPU) · Kokoro-82M');
    expect(html).toContain('Options for AMD Radeon AI PRO R9700');
    expect(html).not.toContain('1. Choose your graphics card');
    expect(html).not.toContain('2. Options for');
    expect(html).toContain('class="vs-card-picked"');
    expect(html).toContain('Selected</span>');
    expect(html).not.toContain('AMD Radeon AI PRO R9700 · 31.4 of 32 GB free');
    // V6: free space breakdown explains download + unpack room + spare
    expect(html).toContain('unpack room');
    expect(html).toContain('2.1 GB spare');
    // V7: voice choice shown with starter voice download
    expect(html).toContain('Choose the voice');
    expect(html).toContain('Starter voice: Heart (Clear)');
    expect(html).toContain('speech.cpp · Drama 3');
    expect(html).not.toContain('audio.cpp · Drama 3');
    expect(html).toContain('CPU (processor)');
    expect(html).toContain('Set up voice and download 21.3 GB');
    expect(html).toContain('Browse…');

    // Selecting the NVIDIA display card puts Kokoro on CPU first, and opting into audio.cpp shows display disclosure + 16 GB laggy warning + V4 browser note
    const nvKokoroHtml = draw({ report: report(inputs({ cards: [rtx, r9700], scan: EMPTY, offer: { ...inputs().offer, hearing }, choice: { card: rtx.name } })) });
    expect(nvKokoroHtml).toContain('Kokoro-82M (CPU)');
    expect(nvKokoroHtml).toContain('Use audio.cpp instead');
    const nvHtml = draw({ report: report(inputs({ cards: [rtx, r9700], scan: EMPTY, offer: { ...inputs().offer, hearing }, choice: { card: rtx.name, engine: 'audiocpp' } })) });
    expect(nvHtml).toContain('Options for NVIDIA GeForce RTX 4080 SUPER');
    expect(nvHtml).toContain('audio.cpp · Drama 3');
    expect(nvHtml).toContain('Not recommended for conversation on a 16 GB card');
    expect(nvHtml).toContain('Also drives your display.');
    expect(nvHtml).not.toContain('Open Lattice Aspect’s desktop window');
    expect(nvHtml).toContain('Set up voice and download 25.9 GB');
  });

  it('everything in place: one line with chosen voice, the call\'s own Start beside it, and Change voice setup one press away', () => {
    const talk = structuredClone(DEFAULT_VOICE_TALK);
    talk.speech.engine = 'audiocpp';
    talk.speech.audiocpp.voiceRef = 'C:\\Voice\\voices\\heart-clear-ref.wav';
    const html = draw({ report: report(inputs({ talk, here: { ...here, vad: true, asr: true, audiocppFolder: true, audiocppModel: true, audiocppVoice: true }, voiceOn: true, path: 'talk' })), onStartCall: () => undefined, canStart: true });
    expect(html).toContain('Voice is set up');
    expect(html).toContain('Speech: audio.cpp with Drama 3 on NVIDIA GeForce RTX 4080 SUPER. Voice: Heart (Clear). Brain: Codex, your subscription.');
    expect(html).toContain('>Start a call</button>');
    expect(html).toContain('Change voice setup');
    expect(html).not.toContain('vs-steps');
    // When expanded, Play sample is offered for the local .wav voice (no speech server started)
    const opened = draw({ report: report(inputs({ talk, here: { ...here, vad: true, asr: true, audiocppFolder: true, audiocppModel: true, audiocppVoice: true }, voiceOn: true, path: 'talk' })), open: true });
    expect(opened).toContain('Play sample');
  });

  it('newcomer with no models: card-first picker on multi-GPU, no card step on 1-GPU, no typed device/folder inputs, and Kokoro CPU on no-GPU PCs', () => {
    const hearing = { vad: { file: HEARING_RELEASE.vad.file, bytes: HEARING_RELEASE.vad.bytes }, asr: { file: HEARING_RELEASE.asr.file, bytes: HEARING_RELEASE.asr.bytes } };
    // Empty hardware & empty scan (Windows Sandbox / no discrete GPU): offers Kokoro-82M on CPU (~833 MB) with no card step
    const sandbox = draw({ report: report(inputs({ cards: [], scan: EMPTY, downloads: true, offer: { ...inputs().offer, hearing }, brains: { codex: ['missing'], claude: ['missing'] }, voiceOn: true, path: 'talk' })), onOpenSettings: () => undefined });
    expect(sandbox).toContain('Kokoro-82M (CPU)');
    expect(sandbox).toContain('Set up voice and download 833 MB');
    expect(sandbox).not.toContain('Choose where voice runs');

    // Multi-card PC with speech.cpp found: radio picker with non-display R9700 checked + CPU Kokoro option, zero typed device input
    const r9700 = { ...R9700, id: 'gpu-amd', freeBytes: 31.2 * GIB, drivesDisplay: false };
    const rtx = { ...RTX16, id: 'gpu-nv', freeBytes: 13.5 * GIB, drivesDisplay: true };
    const multi = draw({ report: report(inputs({ cards: [rtx, r9700], scan: { ...EMPTY, speechcppPrograms: [f('C:\\s\\speech.exe')], speechcppModels: [f('C:\\s\\Drama-35B-A3B-v3-Q4_K.gguf')] } })) });
    expect(multi).toContain('Choose where voice runs');
    expect(multi).toContain('Processor (CPU) · Kokoro-82M');
    expect(multi).toContain('role="radiogroup" aria-label="Graphics card"');
    expect(multi).toContain('aria-checked="true"');
    expect(multi).toContain('not driving a display');
    expect(multi).toContain('How long');
    expect(multi).not.toMatch(/<input[^>]*aria-label="Graphics (?:device|card)"/);

    // 16 GB NVIDIA one-card PC with no models: NO card step, Kokoro first (~833 MB), audio.cpp opt-in available
    const freshNv = draw({ report: report(inputs({ cards: [rtx], scan: EMPTY, downloads: true, offer: { ...inputs().offer, hearing } })) });
    expect(freshNv).not.toContain('Choose where voice runs');
    expect(freshNv).toContain('Kokoro-82M (CPU)');
    expect(freshNv).toContain('CPU (processor)');
    expect(freshNv).toContain('How long');
    expect(freshNv).toContain('Set up voice and download 833 MB');
    expect(freshNv).toContain('Use audio.cpp instead');
  });
});

describe('Kokoro-82M in Settings', () => {
  it('shows Heart first, Play sample when downloaded, untried disclosure, and explains there is no speech server to keep warm or unload', () => {
    const talk = structuredClone(DEFAULT_VOICE_TALK);
    talk.speech.engine = 'kokoro';
    talk.speech.kokoro.folder = 'C:\\Voice\\kokoro\\kokoro-multi-lang-v1_0';
    const rows = renderToStaticMarkup(createElement(KokoroRows, { talk, door: false, busy: false, onSave: () => undefined }));
    expect(rows).toContain('Heart — US English · warm, clear default');
    expect(rows).toContain('Play sample');
    expect(rows).toContain('Untried on an 8 GB card PC');
    expect(rows).toContain('espeak-ng-data is excluded');
    const body = renderToStaticMarkup(createElement(TalkSettingsBody, {
      view: { path: 'talk', talk, viaDoor: false, brains: [{ id: 'codex', name: 'Codex', available: true }], engines: ['speechcpp', 'audiocpp', 'kokoro', 'openai-compatible'] },
      onSave: () => undefined,
      onCheck: () => undefined,
    }));
    expect(body).toContain(KOKORO_NO_SERVER_WARM_NOTE);
  });
});

describe('audio.cpp in Settings', () => {
  it('its paths, the memory options as a fixed list with the measured one marked, what it needs, and pinning never offered', () => {
    const html = renderToStaticMarkup(createElement(AudioCppRows, { talk: DEFAULT_VOICE_TALK, door: false, busy: false, onSave: () => undefined }));
    expect(html).toContain('measured on an RTX 4080 SUPER');
    expect(html).toContain('Fish Audio Community License');
    expect(html).toMatch(/<option value="48" selected="">48 \(measured\)<\/option>/);
    expect(html).toContain('96 (not measured)');
    expect(html).toMatch(/<option value="2048" selected="">2,048 \(measured\)<\/option>/);
    expect(html).toContain('took over 33 GB of RAM');
    expect(html).not.toMatch(/<input[^>]*aria-label="Experts kept in RAM"/);
    // through the remote door the paths are shown, never changed
    const door = renderToStaticMarkup(createElement(AudioCppRows, { talk: { ...DEFAULT_VOICE_TALK, speech: { ...DEFAULT_VOICE_TALK.speech, audiocpp: { ...DEFAULT_VOICE_TALK.speech.audiocpp, folder: 'D:\\Voice\\audio.cpp' } } }, door: true, busy: false, onSave: () => undefined }));
    expect(door).toContain('D:\\Voice\\audio.cpp');
    expect(door).toContain('Paths can be changed on the PC only.');
  });
});
