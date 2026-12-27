import { createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { moduleStates } from '@shared/modules';
import { DEFAULT_VOICE_TALK, type VoiceTalkSettings } from '@shared/voice';
import type { TalkCheck, TalkEndpointsView, TalkModelsView, TalkVoicesView, VoiceTalkView } from '@shared/voice-talk-settings';
import type { RuntimeModel } from '@shared/unified';
import { setModules } from '../../modules';
import { NO_DELIVERY_SETTINGS, NO_LOCAL_SERVER, SPEAKER_NOTE_ADDED, SPEAKER_NOTE_UNUSED, TALK_ABOUT, TalkSettingsBody, modelOption, VoiceTalkSettings as VoiceTalkSection, type TalkSettingsBodyProps } from '../VoiceTalkSettings';
import { voiceApi } from '../voice-api';

/**
 * Voice talk in Settings as drawn (2026-11-17; qa/voice-proof/BUILD-PLAN.md, package I): nothing of it while the module
 * is off; the voice path with its one sentence; only registered brains selectable, the others "not yet"; each engine's own
 * fields; paths read-only through the remote door, with the reason; the check's sentences per part; and the routes the
 * page asks, with the approval token on the change.
 */

afterEach(() => { setModules(undefined); vi.unstubAllGlobals(); });

const talk = (over: Partial<VoiceTalkSettings> & { speech?: Partial<VoiceTalkSettings['speech']> } = {}): VoiceTalkSettings => ({ ...structuredClone(DEFAULT_VOICE_TALK), ...over, speech: { ...structuredClone(DEFAULT_VOICE_TALK.speech), ...(over.speech ?? {}) } });
const view = (over: Partial<VoiceTalkView> = {}): VoiceTalkView => ({
  path: 'live', talk: talk(), viaDoor: false, engines: ['speechcpp', 'openai-compatible'],
  // as the service's registry holds them today (server/voice/talk/brain/registry.ts): Codex, Claude and a local model
  brains: [{ id: 'codex', name: 'Codex', available: true }, { id: 'claude', name: 'Claude', available: true }, { id: 'local', name: 'Local model', available: true }], ...over,
});
const draw = (props: Partial<TalkSettingsBodyProps> = {}) => renderToStaticMarkup(createElement(TalkSettingsBody, { view: view(), onSave: () => undefined, onCheck: () => undefined, ...props }));
const text = (html: string) => html.replace(/<[^>]+>/g, ' ').replace(/&#x27;/g, "'").replace(/&quot;/g, '"').replace(/&amp;/g, '&').replace(/\s+/g, ' ').trim();

describe('the section', () => {
  it('is not drawn while the voice-talk module is off, and reads its settings while it is on', () => {
    setModules(moduleStates({ 'voice-talk': false }));
    expect(renderToStaticMarkup(createElement(VoiceTalkSection))).toBe('');
    setModules(moduleStates({ 'voice-talk': true }));
    expect(renderToStaticMarkup(createElement(VoiceTalkSection))).toContain('Reading Voice talk settings…');
  });

  it('the voice path: GPT-Live or the talk path, with one sentence on what the talk path is', () => {
    const html = draw();
    expect(html).toContain('data-setting="voice-talk-path"');
    expect(html).toMatch(/aria-pressed="true"[^>]*>GPT-Live</);
    expect(html).toMatch(/aria-pressed="false"[^>]*>Talk path</);
    expect(text(html)).toContain(TALK_ABOUT);
    expect(TALK_ABOUT.split('. ').length).toBe(1);
  });

  it('the brain: Codex and Claude can both be chosen, each shown with its own model and effort', () => {
    const html = draw();
    expect(html).toContain('<option value="codex" selected="">Codex</option>');
    expect(html).toContain('<option value="claude">Claude</option>');
    expect(text(html)).not.toContain('Not yet');
    // while its model list is asked for, the saved model is shown, picked, and nothing can be changed yet
    expect(html).toMatch(/<select aria-label="Brain model" disabled="">/);
    expect(html).toContain('<option value="gpt-6.1-terra" selected="">GPT-6.1 Terra</option>');
    expect(text(html)).toContain('Asking Codex for its models…');
    const claude = text(draw({ view: view({ talk: talk({ brain: { runtime: 'claude', model: 'haiku', effort: '', endpoint: '' } }) }) }));
    expect(claude).toContain('Default effort');
    expect(draw({ view: view({ talk: talk({ brain: { runtime: 'claude', model: 'haiku', effort: '', endpoint: '' } }) }) })).toContain('<option value="haiku" selected="">haiku</option>');
  });

  it('the brain: Local model is a third choice; its server is picked from the running ones, with the model and window each serves', () => {
    expect(draw()).toContain('<option value="local">Local model</option>');
    const local = (endpoint: string, endpoints: TalkEndpointsView, model = '') => draw({ view: view({ talk: talk({ brain: { runtime: 'local', model, effort: '', endpoint } }) }), endpoints, onRefreshEndpoints: () => undefined, onOpenLocalModels: () => undefined });
    const running: TalkEndpointsView = { localModels: true, endpoints: [
      { id: 'profile-qwen', label: 'Qwen 3 8B', host: '127.0.0.1:8090', running: true, models: ['qwen3-8b', 'qwen3-8b-q4'], window: { tokens: 131072, source: 'server' } },
      { id: 'strata', label: 'Strata', host: '127.0.0.1:8081', running: false, models: [], problem: 'Strata is not running at 127.0.0.1:8081.' },
    ] };
    const picked = local('profile-qwen', running);
    expect(options(picked, 'Local model server')).toEqual(['Choose a running server', 'Qwen 3 8B · qwen3-8b · 131,072-token window *']);
    expect(options(picked, 'Brain model')).toEqual(['The model it serves first (qwen3-8b) *', 'qwen3-8b', 'qwen3-8b-q4']);
    expect(text(picked)).toContain('qwen3-8b on Qwen 3 8B at 127.0.0.1:8090, with a 131,072-token window (from the server). No subscription: it runs on this PC.');
    // no effort for a local server, and no Codex or Claude model list asked for
    expect(picked).not.toContain('aria-label="Brain effort"');
    expect(text(picked)).not.toContain(NO_LOCAL_SERVER);
    // a chosen server that stopped stays shown, marked, with why
    const stopped = local('strata', running);
    expect(options(stopped, 'Local model server')).toEqual(['Choose a running server', 'Strata (not running) *', 'Qwen 3 8B · qwen3-8b · 131,072-token window']);
    expect(text(stopped)).toContain('Strata is not running at 127.0.0.1:8081.');
  });

  it('the brain: no local server running says so and offers Local models, whose first card sets one up in one press', () => {
    const none = draw({ view: view({ talk: talk({ brain: { runtime: 'local', model: '', effort: '', endpoint: '' } }) }), endpoints: { localModels: true, endpoints: [] }, onOpenLocalModels: () => undefined });
    expect(options(none, 'Local model server')).toEqual(['No server is running *']);
    expect(none).toMatch(/<select aria-label="Local model server" disabled="">/);
    expect(text(none)).toContain(NO_LOCAL_SERVER);
    expect(text(none)).toContain('Open Local models');
    // with Local models switched off there is nothing to open: said instead
    const off = draw({ view: view({ talk: talk({ brain: { runtime: 'local', model: '', effort: '', endpoint: '' } }) }), endpoints: { localModels: false, endpoints: [] }, onOpenLocalModels: () => undefined });
    expect(text(off)).not.toContain('Open Local models');
    expect(text(off)).toContain('Turn on Local models in Settings › Modules first.');
    expect(text(draw({ view: view({ talk: talk({ brain: { runtime: 'local', model: '', effort: '', endpoint: '' } }) }) }))).toContain('Looking for local model servers on this PC…');
  });

  it('the brain: a runtime the service has not registered is listed as not yet', () => {
    const html = draw({ view: view({ brains: [{ id: 'codex', name: 'Codex', available: true }, { id: 'claude', name: 'Claude', available: false }] }) });
    expect(html).toContain('<option value="codex" selected="">Codex</option>');
    expect(html).toContain('<option value="claude" disabled="">Claude (not yet)</option>');
    expect(text(html)).toContain('Not yet: Claude.');
    expect(html).toContain('<option value="gpt-6.1-terra" selected="">GPT-6.1 Terra</option>');
    expect(html).toContain('<option value="low" selected="">low</option>');
  });

  // rows as the service hands them on from each runtime's own catalog (GET /api/voice/talk/models)
  const CODEX: RuntimeModel[] = [
    { id: 'gpt-6.2-sol', label: 'GPT-6.2-Sol', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], images: true },
    { id: 'gpt-6.2-astra', label: 'GPT-6.2-Astra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], images: true },
    { id: 'gpt-6.1-terra', label: 'GPT-6.1 Terra', efforts: ['low', 'medium', 'high', 'xhigh', 'max', 'ultra'], images: true, effortNotes: { low: 'Fast' } },
    { id: 'gpt-6-luna', label: 'GPT-6-Luna', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], images: true },
  ];
  const CLAUDE: RuntimeModel[] = [
    { id: 'claude-opus-5-5', label: 'Opus 5.5 (default)', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], images: true, aliases: ['default', 'opus'] },
    { id: 'claude-sonnet-5', label: 'Sonnet 5', efforts: ['low', 'medium', 'high'], images: true, aliases: ['sonnet'] },
    { id: 'claude-haiku-5-5', label: 'Haiku 5.5', efforts: [], images: true, aliases: ['haiku'] },
    { id: 'claude-fable-1', label: 'Fable', efforts: ['low', 'medium', 'high', 'xhigh', 'max'], images: true, aliases: ['fable'] },
  ];
  const listed = (runtime: 'codex' | 'claude', models = runtime === 'codex' ? CODEX : CLAUDE): TalkModelsView => ({ runtime, models, problem: null });
  const options = (html: string, label: string) => [...(html.match(new RegExp(`<select aria-label="${label}"[^>]*>(.*?)</select>`))?.[1] ?? '').matchAll(/<option([^>]*)>([^<]*)<\/option>/g)].map((m) => `${m[2]}${/selected/.test(m[1]!) ? ' *' : ''}${/disabled/.test(m[1]!) ? ' (off)' : ''}`);

  it('the brain\'s model: every model the runtime lists, by name and version, its default first, the saved one picked', () => {
    const html = draw({ models: listed('codex') });
    expect(html).toMatch(/<select aria-label="Brain model">/);
    expect(options(html, 'Brain model')).toEqual(['Codex’s own default model', 'GPT-6.2-Sol', 'GPT-6.2-Astra', 'GPT-6.1 Terra *', 'GPT-6-Luna']);
    // the chosen model's own efforts, with the runtime's note: no "minimal", which none of them lists, and "ultra", which they do
    expect(options(html, 'Brain effort')).toEqual(['Default effort', 'low · Fast *', 'medium', 'high', 'xhigh', 'max', 'ultra']);
    expect(text(html)).not.toContain('Asking Codex');
    // Claude: the saved "haiku" is the row Claude Code resolves it to; a model that lists no effort offers none
    const claude = draw({ view: view({ talk: talk({ brain: { runtime: 'claude', model: 'haiku', effort: '', endpoint: '' } }) }), models: listed('claude') });
    expect(options(claude, 'Brain model')).toEqual(['Claude’s own default model', 'Opus 5.5 (default)', 'Sonnet 5', 'Haiku 5.5 *', 'Fable']);
    // named without a version (Claude Code not signed in): the id's own version is shown
    expect([{ id: 'claude-opus-5-6', label: 'Opus (default)' }, { id: 'claude-haiku-4-5-20251001', label: 'Haiku' }, { id: 'claude-opus-5-5[1m]', label: 'Opus 5.5 (1M context)' }, { id: 'gpt-7-nova', label: 'gpt-7-nova' }, { id: 'some-model', label: 'Some' }].map(modelOption))
      .toEqual(['Opus 5.6 (default)', 'Haiku 4.5', 'Opus 5.5 (1M context)', 'GPT-7 Nova', 'Some']);
    expect(options(claude, 'Brain effort')).toEqual(['Default effort *']);
    expect(text(claude)).toContain('Claude lists no effort levels for this model, so it uses its default.');
    const sonnet = draw({ view: view({ talk: talk({ brain: { runtime: 'claude', model: 'claude-sonnet-5', effort: 'high', endpoint: '' } }) }), models: listed('claude') });
    expect(options(sonnet, 'Brain effort')).toEqual(['Default effort', 'low', 'medium', 'high *']);
  });

  it('the brain\'s model: a saved model or effort the list does not have stays shown and picked, marked; the default is kept', () => {
    const html = draw({ view: view({ talk: talk({ brain: { runtime: 'codex', model: 'gpt-7-nova', effort: 'low', endpoint: '' } }) }), models: listed('codex') });
    expect(options(html, 'Brain model').slice(0, 2)).toEqual(['Codex’s own default model', 'GPT-7 Nova (not in Codex’s list) *']);
    // not a listed model: the runtime's own effort words, as before
    expect(options(html, 'Brain effort')).toEqual(['Default effort', 'minimal', 'low *', 'medium', 'high', 'xhigh']);
    const none = draw({ view: view({ talk: talk({ brain: { runtime: 'codex', model: '', effort: '', endpoint: '' } }) }), models: listed('codex') });
    expect(options(none, 'Brain model')[0]).toBe('Codex’s own default model *');
    expect(options(none, 'Brain model')).toHaveLength(5);
    // an effort the chosen model does not take is shown, never offered
    const luna = draw({ view: view({ talk: talk({ brain: { runtime: 'codex', model: 'gpt-6-luna', effort: 'ultra', endpoint: '' } }) }), models: listed('codex') });
    expect(options(luna, 'Brain effort')).toEqual(['Default effort', 'ultra (this model does not take it) * (off)', 'low', 'medium', 'high', 'xhigh', 'max']);
  });

  it('the brain\'s model: never typed: a list that cannot be read says why and offers Try again, with the default and the saved model still to choose; another runtime\'s list is not used', () => {
    const problem = 'Codex’s models could not be listed. Codex is not signed in.';
    for (const models of [{ runtime: 'codex', models: [], problem } as TalkModelsView, { error: problem }]) {
      const html = draw({ models, onRetryModels: () => undefined });
      expect(html).not.toMatch(/<input[^>]*aria-label="Brain model"/);
      expect(html).toMatch(/<select aria-label="Brain model">/);
      expect(options(html, 'Brain model')).toEqual(['Codex’s own default model', 'GPT-6.1 Terra *']);
      expect(text(html)).toContain(problem);
      expect(html).toContain('>Try again</button>');
    }
    // a list asked for Claude before the runtime changed to Codex: still asking Codex
    const stale = draw({ models: listed('claude') });
    expect(stale).toMatch(/<select aria-label="Brain model" disabled="">/);
    expect(text(stale)).toContain('Asking Codex for its models…');
    expect(stale).not.toContain('claude-opus-5-5');
    expect(stale).not.toContain('Try again');
  });

  it('the brain\'s model through the remote door: picked from the list as on the PC (it is not a path)', () => {
    const html = draw({ view: view({ viaDoor: true }), models: listed('codex') });
    expect(html).toMatch(/<select aria-label="Brain model">/);
    expect(html).toMatch(/<select aria-label="Brain effort">/);
  });

  it('speech.cpp the owner runs himself: the address and the voice file, the voices it offers, no program or model', () => {
    const voices: TalkVoicesView = { engine: 'speechcpp', chosen: 'none', problem: null, voices: [{ id: 'none', name: 'none', source: 'engine' }, { id: 'warm', name: 'warm', source: 'owner' }] };
    const t = text(draw({ voices }));
    expect(t).toContain('Speech server address');
    expect(t).toContain('You run it yourself; Lattice Aspect only connects to the address above.');
    expect(t).toContain('Voice file');
    expect(t).toContain('It offers none, warm. The call lets the model pick a voice.');
    expect(t).not.toContain('Speech server program');
    expect(t).not.toContain('Speech model file');
    // ElevenLabs is not offered
    expect(draw()).not.toContain('value="elevenlabs"');
  });

  it('speech.cpp run by Lattice Aspect: its program, model and graphics card picker (never a typed device field)', () => {
    const cards = [
      { name: 'AMD Radeon AI PRO R9700', vendor: 'amd' as const, totalBytes: 32 * 1024 ** 3, freeBytes: 31 * 1024 ** 3, drivesDisplay: false },
      { name: 'NVIDIA GeForce RTX 4080 SUPER', vendor: 'nvidia' as const, totalBytes: 16 * 1024 ** 3, freeBytes: 13 * 1024 ** 3, drivesDisplay: true },
    ];
    const v = view({ cards, recommendedCard: 'AMD Radeon AI PRO R9700', talk: talk({ speech: { ...DEFAULT_VOICE_TALK.speech, speechcpp: { ...DEFAULT_VOICE_TALK.speech.speechcpp, program: 'C:\\Speech\\speech.exe', model: 'C:\\Models\\drama.gguf' } } }) });
    const html = draw({ view: v });
    expect(html).toMatch(/aria-pressed="true"[^>]*>Lattice Aspect starts it</);
    expect(html).toMatch(/aria-label="Speech server program"[^>]*value="C:\\Speech\\speech.exe"/);
    expect(html).toMatch(/aria-label="Speech model file"[^>]*value="C:\\Models\\drama.gguf"/);
    expect(html).toMatch(/<select aria-label="Graphics card">/);
    expect(html).not.toMatch(/<input[^>]*aria-label="Graphics (?:device|card)"/);
    expect(options(html, 'Graphics card')).toEqual([
      'Automatic (AMD Radeon AI PRO R9700) *',
      'AMD Radeon AI PRO R9700 · 31.0 of 32 GB free · not driving a display',
      'NVIDIA GeForce RTX 4080 SUPER · 13.0 of 16 GB free · display card',
    ]);
    // Legacy saved device string not in detected list stays visible as (saved earlier)
    const legacy = draw({ view: { ...v, talk: talk({ speech: { ...v.talk.speech, speechcpp: { ...v.talk.speech.speechcpp, device: 'Vulkan2' } } }) } });
    expect(options(legacy, 'Graphics card')).toContain('Vulkan2 (saved earlier) *');
    // N3: single-card PC says "Only graphics card found on this PC" rather than "not driving a display"
    const oneCard = draw({ view: { ...v, cards: [cards[1]!], recommendedCard: cards[1]!.name } });
    expect(oneCard).toContain('Only graphics card found on this PC: NVIDIA GeForce RTX 4080 SUPER.');
    // F3: two NVIDIA cards with audio.cpp says audio.cpp chooses its CUDA card itself
    const twoNv = draw({ view: view({ cards: [cards[1]!, { id: 'nv2', name: 'NVIDIA GeForce RTX 4090', vendor: 'nvidia', totalBytes: 24 * 1024 ** 3 }], talk: talk({ speech: { ...DEFAULT_VOICE_TALK.speech, engine: 'audiocpp' } }) }) });
    expect(twoNv).toContain('audio.cpp chooses its CUDA card itself');
  });

  it('a speech server on this PC: its address, model and the voice picker fed by its voices', () => {
    const v = view({ talk: talk({ speech: { ...DEFAULT_VOICE_TALK.speech, engine: 'openai-compatible', openaiCompatible: { url: 'http://127.0.0.1:8880', model: 'kokoro', voice: 'af_heart', sampleRate: 0 } } }) });
    const voices: TalkVoicesView = { engine: 'openai-compatible', chosen: 'af_heart', problem: null, voices: [{ id: 'af_heart', name: 'af_heart', source: 'engine' }, { id: 'am_echo', name: 'am_echo', source: 'engine' }] };
    const html = draw({ view: v, voices });
    expect(html).toContain('<option value="openai-compatible" selected="">A speech server on this PC</option>');
    expect(html).toMatch(/aria-label="Speech server model"[^>]*value="kokoro"/);
    expect(html).toContain('<option value="af_heart" selected="">af_heart</option>');
    expect(html).toContain('<option value="am_echo">am_echo</option>');
    expect(html).toContain('The server’s own voice');
    expect(text(html)).not.toContain('Voice file');
  });

  it('through the remote door: paths are shown, not editable, with the reason; the rest stays editable', () => {
    const v = view({ viaDoor: true, talk: talk({ speech: { ...DEFAULT_VOICE_TALK.speech, speechcpp: { ...DEFAULT_VOICE_TALK.speech.speechcpp, program: 'C:\\Speech\\speech.exe', model: 'C:\\Models\\drama.gguf' } }, ears: { vadFolder: 'C:\\Models\\silero', asrFolder: '', endSilenceMs: 800 } }) });
    const html = draw({ view: v, browse: async () => 'C:\\x' });
    for (const label of ['Speech server program', 'Speech model file', 'Voice file', 'Voice-activity model folder', 'Speech-recognition model folder']) {
      expect(html, label).not.toMatch(new RegExp(`<input[^>]*aria-label="${label}"`));
      expect(html, label).toContain(`aria-label="${label}"`);
    }
    expect(html).toContain('<span class="mono">C:\\Speech\\speech.exe</span>');
    expect(html).toContain('<span class="mono">None chosen</span>');
    expect(text(html)).toContain('Paths can be changed on the PC only.');
    expect(html).not.toContain('Browse');
    // the address and the graphics card picker are not paths: still editable
    expect(html).toMatch(/<input[^>]*aria-label="Speech server address"/);
    expect(html).toMatch(/<select aria-label="Graphics card">/);
    expect(html).not.toMatch(/<input[^>]*aria-label="Graphics (?:device|card)"/);
    // on the PC the same fields are inputs, with Browse for the folders when the desktop app offers it
    const pc = draw({ view: { ...v, viaDoor: false }, browse: async () => 'C:\\x' });
    expect(pc).toMatch(/<input[^>]*aria-label="Voice-activity model folder"[^>]*value="C:\\Models\\silero"/);
    expect(pc).toContain('Browse');
    expect(text(pc)).not.toContain('Paths can be changed on the PC only.');
  });

  it('the check: each part\'s sentences, and a warning on the talk path while a part is not ready', () => {
    const check: TalkCheck = {
      ready: false, checkedAt: '2026-11-17T10:00:00.000Z', brains: [],
      parts: [
        { id: 'ears', title: 'Hearing', ready: false, lines: ['Choose the folder that holds the speech-recognition model (Parakeet TDT 0.6B v2 (int8), from the sherpa-onnx releases).'] },
        { id: 'brain', title: 'The brain', ready: true, lines: ['Codex is ready to be the brain, with the model gpt-6.1-terra at low effort. It starts when a call begins, not before.'] },
        { id: 'speech', title: 'The voice', ready: false, lines: ['The speech.cpp server is not answering at http://127.0.0.1:8093.', 'Start your speech server, then check again.'] },
      ],
    };
    const html = draw({ view: view({ path: 'talk' }), check });
    const t = text(html);
    expect(t).toContain('Hearing: not ready');
    expect(t).toContain('The brain: ready');
    expect(t).toContain('The voice: not ready');
    expect(t).toContain('Choose the folder that holds the speech-recognition model');
    expect(t).toContain('Start your speech server, then check again.');
    expect(t).toContain('Calls can’t start on the talk path until every part of the check below is ready.');
    expect(html).toContain('<button type="button" class="btn sm">Check</button>');
    expect(draw({ check: 'checking' })).toContain('disabled="">Checking…</button>');
    expect(draw({ check: { error: 'Voice is not running in this service.' } })).toContain('Voice is not running in this service.');
    // no warning on GPT-Live, nor before a check
    expect(text(draw({ check }))).not.toContain('Calls can’t start');
    expect(text(draw({ view: view({ path: 'talk' }) }))).not.toContain('Calls can’t start');
  });

  // 2026-11-18, the owner on the voice: "It just doesn't sound natural"
  it('speech.cpp\'s delivery: acting cues, variation and how much is said at once, drawn as saved, untouched as before', () => {
    const html = draw();
    expect(html).toContain('data-setting="voice-talk-cues"');
    expect(html).toMatch(/<input type="checkbox" role="switch" class="set-switch" aria-label="Acting cues" checked=""/);
    // untouched: nothing typed, so the model's own variation applies
    expect(html).toContain('<input class="set-num" type="number" aria-label="Variation" min="0.1" max="2" step="0.05" placeholder="Own" value=""/>');
    expect(html).toMatch(/aria-pressed="true"[^>]*>Sentence by sentence</);
    expect(html).toMatch(/aria-pressed="false"[^>]*>Longer pieces</);
    const t = text(html);
    expect(t).toContain('Off, the words are spoken plainly and the agent is not asked for the note.');
    expect(t).toContain('Empty uses the model’s own (Drama 3: 1, Qwen3-TTS: 0.9); from 0.1 to 2.');
    expect(t).toContain('Longer pieces keep the first piece as quick, then say up to three sentences in one go');
    const set = draw({ view: view({ talk: talk({ speech: { ...DEFAULT_VOICE_TALK.speech, speechcpp: { ...DEFAULT_VOICE_TALK.speech.speechcpp, cues: false, temperature: 0.6, pieces: 'longer' } } }) }) });
    expect(set).toMatch(/aria-label="Acting cues"(?![^>]*checked)[^>]*>/);
    expect(set).toMatch(/aria-label="Variation"[^>]*value="0.6"/);
    expect(set).toMatch(/aria-pressed="true"[^>]*>Longer pieces</);
    expect(set).toMatch(/aria-pressed="false"[^>]*>Sentence by sentence</);
  });

  it('a model with built-in speakers (Qwen3-TTS, 2026-11-18): speaker, language and how to speak, and where the agent\'s note goes', () => {
    const how = 'Speak in a warm, relaxed, natural conversational tone, like talking to a friend.';
    const cpp = (over: Partial<VoiceTalkSettings['speech']['speechcpp']>) => view({ talk: talk({ speech: { ...DEFAULT_VOICE_TALK.speech, speechcpp: { ...DEFAULT_VOICE_TALK.speech.speechcpp, ...over } } }) });
    // untouched: empty fields, nothing sent, and no note about a speaker
    const plain = draw();
    expect(plain).toMatch(/<input aria-label="Speaker" placeholder="None: the voice file, or the model’s choice" value=""\/>/);
    expect(plain).toMatch(/<input aria-label="Language" placeholder="The model’s own" value=""\/>/);
    expect(plain).toMatch(/<input aria-label="How to speak" placeholder="Nothing sent" value=""\/>/);
    expect(text(plain)).not.toContain(SPEAKER_NOTE_ADDED);
    expect(text(plain)).not.toContain(SPEAKER_NOTE_UNUSED);
    // the owner's pick: sohee in English with his instruction; the note goes after it
    const voices: TalkVoicesView = { engine: 'speechcpp', chosen: 'sohee', problem: null, voices: [{ id: 'sohee', name: 'sohee', source: 'engine' }, { id: 'ryan', name: 'ryan', source: 'engine' }] };
    const picked = draw({ view: cpp({ speaker: 'sohee', language: 'en', instructions: how }), voices });
    expect(picked).toMatch(/aria-label="Speaker"[^>]*value="sohee"/);
    expect(picked).toMatch(/aria-label="Language"[^>]*value="en"/);
    expect(picked).toContain(`aria-label="How to speak" placeholder="Nothing sent" value="${how}"`);
    expect(text(picked)).toContain(SPEAKER_NOTE_ADDED);
    expect(text(picked)).toContain('The call uses the speaker “sohee”.');
    // a speaker with nothing in How to speak: the note is not used, and the page says so; with acting cues off, nothing
    expect(text(draw({ view: cpp({ speaker: 'sohee' }) }))).toContain(SPEAKER_NOTE_UNUSED);
    expect(text(draw({ view: cpp({ speaker: 'sohee', cues: false }) }))).not.toContain(SPEAKER_NOTE_UNUSED);
    // a voice file wins: Drama 3's way, no note
    expect(text(draw({ view: cpp({ speaker: 'sohee', instructions: how, voiceFile: 'C:\\Voices\\w.voice.gguf' }) }))).not.toContain(SPEAKER_NOTE_ADDED);
    // through the door they are editable (not paths)
    const door = draw({ view: { ...cpp({}), viaDoor: true } });
    for (const label of ['Speaker', 'Language', 'How to speak']) expect(door, label).toMatch(new RegExp(`<input aria-label="${label}"`));
  });

  // 2026-11-18, the owner: "it needs to wait longer before deciding I'm done speaking"; "short phrases sound stiff"
  it('the wait after you stop speaking (800 ms by default, added to every reply\'s start) and whole thoughts', () => {
    const html = draw();
    expect(html).toContain('data-setting="voice-talk-wait"');
    expect(html).toContain('<input class="set-num" type="number" aria-label="How long to wait after you stop speaking" min="300" max="2500" step="50" value="800"/>');
    expect(text(html)).toContain('This wait is added to the start of every reply. From 300 to 2500 ms; 800 unless you change it.');
    expect(html).toMatch(/<button type="button" aria-pressed="false">Whole thoughts<\/button>/);
    expect(text(html)).toContain('Whole thoughts never say fewer than eight words at a time except at the end of a reply');
    const set = draw({ view: view({ viaDoor: true, talk: talk({ ears: { vadFolder: '', asrFolder: '', endSilenceMs: 1200 }, speech: { ...DEFAULT_VOICE_TALK.speech, speechcpp: { ...DEFAULT_VOICE_TALK.speech.speechcpp, pieces: 'whole' } } }) }) });
    // through the door too: not a path
    expect(set).toMatch(/aria-label="How long to wait after you stop speaking"(?![^>]*disabled)[^>]*value="1200"/);
    expect(set).toMatch(/aria-pressed="true"[^>]*>Whole thoughts</);
  });

  it('speech.cpp\'s delivery through the remote door: editable, since none is a path', () => {
    const html = draw({ view: view({ viaDoor: true }) });
    expect(html).toMatch(/<input type="checkbox" role="switch" class="set-switch" aria-label="Acting cues" checked=""\/>/);
    expect(html).toMatch(/<input class="set-num" type="number" aria-label="Variation"(?![^>]*disabled)[^>]*\/>/);
    expect(html).toMatch(/<button type="button" aria-pressed="false">Longer pieces<\/button>/);
  });

  it('a speech server on this PC: the delivery settings are said to be speech.cpp\'s, not offered and silently ignored', () => {
    const html = draw({ view: view({ talk: talk({ speech: { ...DEFAULT_VOICE_TALK.speech, engine: 'openai-compatible' } }) }) });
    expect(text(html)).toContain(NO_DELIVERY_SETTINGS);
    for (const label of ['Acting cues', 'Variation']) expect(html).not.toContain(`aria-label="${label}"`);
    expect(html).not.toContain('Longer pieces</button>');
    expect(text(draw())).not.toContain(NO_DELIVERY_SETTINGS);
  });

  it('a settings file that still names ElevenLabs: shown as not available yet, never offered', () => {
    const html = draw({ view: view({ talk: talk({ speech: { ...DEFAULT_VOICE_TALK.speech, engine: 'elevenlabs' } }) }) });
    expect(html).toContain('<option value="elevenlabs" disabled="" selected="">ElevenLabs (not available yet)</option>');
    expect(text(html)).toContain('ElevenLabs is not available yet. Choose speech.cpp or a speech server on this PC.');
  });

  it('no file or function name of the app on the page', () => {
    const t = text(draw({ view: view({ path: 'talk' }) }));
    expect(t).not.toMatch(/\.(?:ts|tsx|js|json|exe|onnx|gguf)\b|talk-api|checkEars|settings\.json/);
  });

  it('warm speech server after a call: says which card and how much memory, with one press to unload', () => {
    const warmUntil = new Date(Date.now() + 12 * 60_000).toISOString();
    const html = draw({
      view: view({ speechServer: { engine: 'speechcpp', state: 'warm', device: 'AMD Radeon AI PRO R9700 (Vulkan2)', memory: 'about 22 GB of the card', warmUntil, users: 0 } }),
      onUnloadSpeech: () => undefined,
    });
    const t = text(html);
    expect(t).toContain('speech.cpp is still loaded on AMD Radeon AI PRO R9700 (Vulkan2) (about 22 GB of the card)');
    expect(t).toContain('Unload speech server');
  });
});

describe('the requests', () => {
  it('reads the settings, check and voices; a change carries this start\'s approval token', async () => {
    const calls: Array<{ url: string; method: string; headers: Record<string, string>; body?: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init: RequestInit = {}) => {
      calls.push({ url, method: init.method ?? 'GET', headers: (init.headers ?? {}) as Record<string, string>, body: init.body ? JSON.parse(String(init.body)) : undefined });
      if (url === '/api/page/approval') return new Response(JSON.stringify({ token: 'tok-talk' }), { status: 200 });
      return new Response(JSON.stringify(view()), { status: 200 });
    }));
    await voiceApi.talkSettings();
    await voiceApi.talkCheck();
    await voiceApi.talkVoices();
    await voiceApi.talkModels('claude');
    await voiceApi.saveTalk({ path: 'talk' });
    expect(calls.filter((c) => c.url !== '/api/page/approval').map((c) => `${c.method} ${c.url}`)).toEqual(['GET /api/voice/talk/settings', 'GET /api/voice/talk/check', 'GET /api/voice/talk/voices', 'GET /api/voice/talk/models?runtime=claude', 'PATCH /api/voice/talk/settings']);
    expect(calls.find((c) => c.method === 'PATCH')).toMatchObject({ headers: { 'x-agentic-os-approval': 'tok-talk' }, body: { path: 'talk' } });
  });
});
