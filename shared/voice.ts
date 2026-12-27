/**
 * Voice (2026-11-02; docs/voice/README.md): a GPT-Live call inside Agentic OS on the owner's ChatGPT subscription.
 * Synero's Hermes Live Voice worker (vendor/hermes-live-voice) has the Codex CLI negotiate the call on its own sign-in;
 * the page owns the microphone, the speaker and the WebRTC peer; the service owns the call: what was said, what was
 * asked, what Agentic OS did and what waits for the owner's confirmation. No key, token, price or account detail ever
 * appears in these shapes. The API-funded voice it replaced is preserved at the tag voice-api-v1.
 */
import type { Backend } from './unified.js';

export const LIVE_MODEL = 'gpt-live-1-codex';
/** gpt-live-1-codex's voices (Hermes Live Voice docs/live-voice-recipe.md; Codex 0.160 RealtimeVoice). */
export const LIVE_VOICES = ['cove', 'juniper', 'maple', 'spruce', 'ember', 'vale', 'breeze', 'arbor', 'sol'] as const;

export interface VoiceLimits {
  /** One call ends here, whatever else is left (1 to 120). */
  maxCallMinutes: number;
  /** Voice minutes per day, local time (1 to 600). The plan's own allowance is not visible to Agentic OS. */
  dailyMinutes: number;
  /** A call with no speech, no delegated work and no use of the page for this long ends (1 to 30). */
  inactivityMinutes: number;
}

export const DEFAULT_VOICE_LIMITS: VoiceLimits = { maxCallMinutes: 30, dailyMinutes: 120, inactivityMinutes: 5 };

/**
 * Voice talk (2026-11-17; the voice-talk module, qa/voice-proof/BUILD-PLAN.md): the second way to hold a call. Speech is
 * heard on this PC (the ears: Silero VAD and Parakeet, from model folders the owner names), a warm Codex or Claude agent
 * is the brain, and a speech engine the owner chooses is the mouth. GPT-Live ('live') stays the default path. Nothing
 * here is a secret: the ElevenLabs key is kept apart (server/lib/secret-store.ts), never in these settings. Every path
 * is on this PC and absolute; every local address is loopback (rule 6). Program and model paths change on the PC only.
 */
export const VOICE_PATHS = ['live', 'talk'] as const;
export type VoicePath = (typeof VOICE_PATHS)[number];
/** The runtimes that can be a call's brain today (BrainRuntime, server/voice/talk/types.ts); others can be added later.
 * 'local' (2026-11-23): a model on this PC's own card, through a server in Local models' list (brain/local.ts). */
export const TALK_BRAIN_RUNTIMES = ['codex', 'claude', 'local'] as const satisfies readonly Backend[];
export type TalkBrainRuntime = (typeof TALK_BRAIN_RUNTIMES)[number];
/** 'audiocpp' (2026-11-23): Fish Drama 3 through audio.cpp's server, a second engine the app starts itself.
 * 'kokoro' (2026-11-27, the owner: "We'll use Kokoro, it sounds much better"): Kokoro-82M on the CPU inside sherpa-onnx-node,
 * with no graphics memory and no external speech server. */
export const SPEECH_ENGINES = ['speechcpp', 'audiocpp', 'kokoro', 'openai-compatible', 'elevenlabs'] as const;
export type SpeechEngineId = (typeof SPEECH_ENGINES)[number];

export interface TalkBrainSettings {
  runtime: TalkBrainRuntime;
  /** The runtime's model id; empty for the runtime's own default (the local brain: the one model its server lists first). */
  model: string;
  /** The runtime's own effort word (its model list says which it has); empty for the runtime's default. Not used by the
   * local brain. */
  effort: string;
  /** The local brain's server (2026-11-23): an endpoint id from Local models' list ("profile-…" for one the one-press setup
   * or a launch profile started); empty until chosen. Kept when the runtime changes; read only by the local brain. */
  endpoint: string;
}

/** speech.cpp's `speech.exe serve`, started and stopped by Agentic OS (or one the owner runs himself at `url`). */
export interface SpeechCppSettings {
  /** Where it listens: http://127.0.0.1:<port>. */
  url: string;
  /** speech.exe, an absolute path on this PC; empty until named. */
  program: string;
  /** The model file (GGUF), an absolute path on this PC; empty until named. */
  model: string;
  /** The chosen voice: a voice file (.voice.gguf) made with `speech.exe voice`; empty lets the model pick one. */
  voiceFile: string;
  /** speech.cpp's device name (such as Vulkan2); empty for its own choice. */
  device: string;
  /** A voice built into the model, by name (Qwen3-TTS's `sohee`, `ryan`, …; 2026-11-18), asked for when no voice file is
   * chosen. Empty with no voice file: `none`, the model's own choice (Drama 3), as before. A request option only. */
  speaker: string;
  /** The request's `language` (such as en), sent only when set. */
  language: string;
  /** How to speak, in plain words: the request's `instructions` (Qwen3-TTS 1.7B takes it; Drama 3 refuses it), sent only
   * when set. With a speaker and acting cues on, the brain's delivery note is added after it, never written into the text. */
  instructions: string;
  /** Acting cues (2026-11-18, delivery settings): the brain's delivery note before each piece and its (laugh) and (sigh)
   * reach the engine as bracketed cues. Off: the brain is not asked for the note and the text is spoken plainly. */
  cues: boolean;
  /** Variation: the request's `temperature`. 0 sends none, so the model's own applies (Drama 3: 1; Qwen3-TTS: 0.9);
   * otherwise SPEECHCPP_TEMPERATURE's range. */
  temperature: number;
  /** How much is spoken in one piece (TALK_PIECES): sentence by sentence, or longer pieces after the first. */
  pieces: TalkPieces;
}

/**
 * How a reply is cut into pieces for the speech engine (2026-11-18): 'sentences' (each sentence on its own, the first even
 * at a clause; the fastest start), 'longer' (the first piece as before, then up to a few sentences in one request, so
 * the voice keeps its flow across them) or 'whole' (2026-11-18, the owner: "short phrases sound stiff": no piece shorter than
 * a minimum number of words unless it is the reply's last, so a short opening is joined to what follows; the smoothest,
 * and it starts a little later). server/voice/talk/splitter.ts says exactly how.
 */
export const TALK_PIECES = ['sentences', 'longer', 'whole'] as const;
export type TalkPieces = (typeof TALK_PIECES)[number];
/** The variation (temperature) Agentic OS sends to speech.cpp: above 0 by the engine's own rule; the app keeps it to this. */
export const SPEECHCPP_TEMPERATURE = { min: 0.1, max: 2 } as const;
/** The longest "How to speak" instruction kept. */
export const SPEECHCPP_MAX_INSTRUCTIONS = 300;

/** A speech server on this PC that answers the OpenAI speech request (POST /v1/audio/speech). Not started by the app. */
export interface OpenAiCompatibleSpeechSettings {
  /** http://127.0.0.1:<port>; empty until named. */
  url: string;
  model: string;
  voice: string;
  /** The rate of the raw audio it sends (8000 to 192000), when it says none itself; 0 asks for WAVE and reads the rate from its header. */
  sampleRate: number;
}

/**
 * audio.cpp (2026-11-23; docs/voice/README.md, "audio.cpp, a second speech engine"): Fish Drama 3 through `audiocpp_server.exe`
 * (github.com/0xShug0/audio.cpp, Apache-2.0), which Lattice Aspect starts on a free loopback port with a config file it
 * writes, and stops. Only its own Drama 3 package loads in it (speech.cpp's file does not). The memory options are a fixed
 * allow-list: the values measured on 2026-11-23 on a 16 GB NVIDIA RTX 4080 SUPER are the defaults, and the others are
 * offered marked "not measured". Pinning the experts in RAM (`moe_pin_experts`) is never offered: it took over 33 GB of
 * RAM while loading and had to be stopped.
 */
export interface AudioCppSettings {
  /** The folder holding audiocpp_server.exe (an unpacked Windows CUDA release), an absolute path; empty until named. */
  folder: string;
  /** audio.cpp's Drama 3 package (.gguf), an absolute path; empty until named. */
  model: string;
  /** A voice reference: a WAV file whose transcript is a .txt of the same name beside it (`warm-woman-ref.wav` and
   * `warm-woman-ref.txt`); empty speaks with the model's own voice. A request option only. */
  voiceRef: string;
  /** Experts read from the package on disk as they are needed (`moe_disk_experts`). On is what was measured; off keeps every
   * expert in the card's memory, which was not measured. */
  diskExperts: boolean;
  /** Experts kept in the card's cache (`moe_expert_cache_size`): AUDIOCPP_EXPERT_CACHE. */
  expertCache: AudioCppExpertCache;
  /** The model's context in tokens (`fish_drama3.context_length`): AUDIOCPP_CONTEXT. */
  contextLength: AudioCppContext;
}

/** The expert cache sizes offered, and the one measured (48). */
export const AUDIOCPP_EXPERT_CACHE = [24, 48, 96] as const;
export type AudioCppExpertCache = (typeof AUDIOCPP_EXPERT_CACHE)[number];
/** The context lengths offered, and the one measured (2048). */
export const AUDIOCPP_CONTEXT = [1024, 2048, 4096] as const;
export type AudioCppContext = (typeof AUDIOCPP_CONTEXT)[number];
/** The measured options (2026-11-23, a 16 GB RTX 4080 SUPER): the defaults. */
export const AUDIOCPP_MEASURED_OPTIONS = { diskExperts: true, expertCache: 48, contextLength: 2048 } as const satisfies Pick<AudioCppSettings, 'diskExperts' | 'expertCache' | 'contextLength'>;

/**
 * Kokoro-82M (2026-11-27, the owner: "We'll use Kokoro, it sounds much better"): lightweight local CPU voice running inside
 * `sherpa-onnx-node` (Apache-2.0 weights & English lexicons; `espeak-ng-data` excluded so no GPL-3.0 files stay on disk).
 * Uses zero graphics memory and starts no external speech server process.
 */
export interface KokoroSettings {
  /** Folder holding the unpacked Kokoro-82M files (`model.onnx`, `voices.bin`, `tokens.txt`, `lexicon-us-en.txt`). */
  folder: string;
  /** Chosen speaker id (e.g. `af_heart`), held across every sentence of every call. */
  speaker: string;
  /** Speech rate multiplier (KOKORO_SPEED range, default 1). */
  speed: number;
}

export const KOKORO_SPEED = { min: 0.5, max: 2, default: 1 } as const;
export const KOKORO_LICENCE = 'Apache-2.0';
export const KOKORO_UNTRIED_NOTE = 'Measured on a Ryzen 9 9950X3D with Parakeet on CPU. Untried on an 8 GB card PC, a slower processor, or with a local brain running beside it.';

/** Speaker name -> index in `kokoro-multi-lang-v1_0/voices.bin`, verified directly from `model.onnx` `speaker2id` metadata. */
export const KOKORO_SPEAKER_IDS = Object.freeze({
  af_alloy: 0, af_aoede: 1, af_bella: 2, af_heart: 3, af_jessica: 4, af_kore: 5, af_nicole: 6, af_nova: 7, af_river: 8, af_sarah: 9, af_sky: 10,
  am_adam: 11, am_echo: 12, am_eric: 13, am_fenrir: 14, am_liam: 15, am_michael: 16, am_onyx: 17, am_puck: 18, am_santa: 19,
  bf_alice: 20, bf_emma: 21, bf_isabella: 22, bf_lily: 23, bm_daniel: 24, bm_fable: 25, bm_george: 26, bm_lewis: 27,
  ef_dora: 28, em_alex: 29, ff_siwis: 30, hf_alpha: 31, hf_beta: 32, hm_omega: 33, hm_psi: 34, if_sara: 35, im_nicola: 36,
  jf_alpha: 37, jf_gongitsune: 38, jf_nezumi: 39, jf_tebukuro: 40, jm_kumo: 41, pf_dora: 42, pm_alex: 43, pm_santa: 44,
  zf_xiaobei: 45, zf_xiaoni: 46, zf_xiaoxiao: 47, zf_xiaoyi: 48, zm_yunjian: 49, zm_yunxi: 50, zm_yunxia: 51, zm_yunyang: 52, em_santa: 53,
} as const);

/** Curated English voices for Kokoro-82M, with Heart first (the owner’s approved plan, 2026-11-27). */
export const KOKORO_CURATED_VOICES: ReadonlyArray<{ id: keyof typeof KOKORO_SPEAKER_IDS; sid: number; name: string; description: string }> = Object.freeze([
  { id: 'af_heart', sid: 3, name: 'Heart', description: 'US English · warm, clear default' },
  { id: 'af_bella', sid: 2, name: 'Bella', description: 'US English · bright, conversational' },
  { id: 'af_nicole', sid: 6, name: 'Nicole', description: 'US English · calm, steady' },
  { id: 'am_michael', sid: 16, name: 'Michael', description: 'US English · balanced male voice' },
  { id: 'am_adam', sid: 11, name: 'Adam', description: 'US English · clear, deep male voice' },
  { id: 'bf_emma', sid: 21, name: 'Emma (UK)', description: 'British English · clear female voice' },
  { id: 'bm_george', sid: 26, name: 'George (UK)', description: 'British English · calm male voice' },
]);

/**
 * What each speech program needs, in measured figures only, said wherever it is offered (Settings, the setup card). The
 * owner reads these: no figure here was estimated.
 */
export const SPEECH_NEEDS = {
  speechcpp: 'Drama 3 through speech.cpp needs a graphics card with 32 GB of memory: measured on an AMD Radeon AI PRO R9700, where it holds about 22 GB of the card.',
  audiocpp: 'Drama 3 through audio.cpp needs an NVIDIA graphics card with 16 GB or more: measured on an RTX 4080 SUPER with the measured memory options, it held about 9.7 GB of the card and 17 GB of the PC\'s memory (RAM), and spoke at 0.87 of real time with its first sound after 0.75 to 1.1 seconds (with a voice reference: about 1.9 seconds, at about 1.1 times real time).',
  kokoro: 'Kokoro-82M runs on your processor (CPU) inside Lattice Aspect and uses no graphics memory: measured on a Ryzen 9 9950X3D beside Parakeet at about 1.4 GB RAM total, about 445 ms to first sound, and about 5.2× real time. Untried on an 8 GB card PC, a slower processor, or with a local brain running beside it.',
} as const;
/** Drama 3's licence, said wherever its package is offered. */
export const DRAMA3_LICENCE = 'Fish Audio Community License';

/** ElevenLabs (cloud): reply text goes there only while it is the chosen engine. Its key is kept apart, never here. */
export interface ElevenLabsSpeechSettings {
  /** ElevenLabs' model id. */
  model: string;
  /** ElevenLabs' voice id; empty until one is chosen. */
  voice: string;
}

export interface TalkSpeechSettings {
  engine: SpeechEngineId;
  speechcpp: SpeechCppSettings;
  audiocpp: AudioCppSettings;
  kokoro: KokoroSettings;
  openaiCompatible: OpenAiCompatibleSpeechSettings;
  elevenlabs: ElevenLabsSpeechSettings;
}

/** The ears' model folders, absolute paths on this PC; never bundled. Empty until named. */
export interface TalkEarsSettings {
  /** The folder holding silero_vad.onnx. */
  vadFolder: string;
  /** The folder holding the Parakeet model (encoder, decoder, joiner and tokens). */
  asrFolder: string;
  /** How long a silence ends the owner's turn, in milliseconds (Silero's minSilenceDuration; 2026-11-18, the owner: "it needs
   * to wait longer before deciding I'm done speaking"). TALK_END_SILENCE's range. Added to the start of every reply. */
  endSilenceMs: number;
}

/** The wait after the owner stops speaking: its range, and the default (800 ms since 2026-11-18; 350 before). */
export const TALK_END_SILENCE = { min: 300, max: 2500, default: 800 } as const;

export interface VoiceTalkSettings {
  brain: TalkBrainSettings;
  speech: TalkSpeechSettings;
  ears: TalkEarsSettings;
  /** A speech server Agentic OS started stays warm this long after a call ends (0 to 120; 0 stops it with the call — default on new installs since 2026-11-27). Always stopped at quit. */
  keepWarmMinutes: number;
}

/**
 * Each brain runtime's own model and effort, taken whenever the runtime changes (a Codex model is not in Claude Code's
 * list, and the other way round). Claude's effort is left to Claude Code: Haiku takes no effort word.
 */
export const TALK_BRAIN_DEFAULTS: Record<TalkBrainRuntime, { model: string; effort: string }> = {
  codex: { model: 'gpt-6.1-terra', effort: 'low' },
  claude: { model: 'haiku', effort: '' },
  // the model its server serves; a local server takes no effort word from the app
  local: { model: '', effort: '' },
};

export const DEFAULT_VOICE_TALK: VoiceTalkSettings = {
  brain: { runtime: 'codex', ...TALK_BRAIN_DEFAULTS.codex, endpoint: '' },
  speech: {
    engine: 'speechcpp',
    speechcpp: { url: 'http://127.0.0.1:8093', program: '', model: '', voiceFile: '', device: '', speaker: '', language: '', instructions: '', cues: true, temperature: 0, pieces: 'sentences' },
    audiocpp: { folder: '', model: '', voiceRef: '', ...AUDIOCPP_MEASURED_OPTIONS },
    kokoro: { folder: '', speaker: 'af_heart', speed: KOKORO_SPEED.default },
    openaiCompatible: { url: '', model: '', voice: '', sampleRate: 0 },
    elevenlabs: { model: 'eleven_flash_v2_5', voice: '' },
  },
  ears: { vadFolder: '', asrFolder: '', endSilenceMs: TALK_END_SILENCE.default },
  keepWarmMinutes: 0,
};

export interface VoiceSettings {
  /** Shows the call control. Off on a new installation. */
  enabled: boolean;
  voice: string;
  /** A spoken "yes" in the owner's own words may confirm standard actions; sensitive ones always need the screen. */
  spokenConfirm: boolean;
  /** Paired devices (the remote door) may start calls. */
  remoteDevices: boolean;
  limits: VoiceLimits;
  /** Hermes (Tier 1): its api-server on this PC and the profile voice runs use. The key is kept apart, protected. */
  hermes: { url: string; profile: string };
  /** Which way a call is held: GPT-Live (the default) or Voice talk. While the voice-talk module is off a call is held on
   * GPT-Live whatever this says. Changed through the Voice talk module's routes only. */
  path: VoicePath;
  /** Voice talk's own settings (no secret). Changed through the Voice talk module's routes only. */
  talk: VoiceTalkSettings;
}

export const DEFAULT_VOICE_SETTINGS: VoiceSettings = {
  enabled: false,
  voice: 'cove',
  spokenConfirm: true,
  remoteDevices: false,
  limits: DEFAULT_VOICE_LIMITS,
  hermes: { url: 'http://127.0.0.1:8642', profile: 'voice' },
  path: 'live',
  talk: DEFAULT_VOICE_TALK,
};

/** Whether the worker's pieces are on this PC (Hermes's Python, the vendored worker, codex.exe); never a path to a secret. */
export interface VoiceWorkerView {
  ready: boolean;
  /** What a person installs, one plain sentence each. */
  missing: string[];
  /** The same, exactly: where Lattice Aspect looked and what names another place (shown behind Details). */
  details?: string[];
  /** Whether Hermes Agent was found here. Absent when nothing was looked for (a stand-in). */
  hermes?: boolean;
}

export interface VoiceUsagePeriod {
  /** Voice seconds: the larger of the service's clock and the audio duration GPT-Live reported. */
  seconds: number;
  calls: number;
}

export interface VoiceUsageView {
  day: string;
  today: VoiceUsagePeriod;
  remainingDailySeconds: number;
}

export type VoiceCallState = 'starting' | 'live' | 'closing' | 'closed' | 'failed';

export type VoiceCloseReason =
  | 'ended'
  | 'page_closed'
  | 'connection_lost'
  | 'worker_stopped'
  | 'inactive'
  | 'abandoned'
  | 'call_limit'
  | 'daily_limit'
  | 'revoked'
  | 'disabled'
  | 'shutdown'
  | 'start_failed';

export interface VoiceTranscriptLine {
  id: string;
  speaker: 'you' | 'assistant' | 'app';
  text: string;
  startMs: number;
  endMs: number;
}

export type VoiceRisk = 'read' | 'navigate' | 'standard' | 'sensitive';

export interface VoicePendingView {
  id: string;
  action: string;
  /** What will happen, in the words the app will also speak. */
  summary: string;
  risk: VoiceRisk;
  /** Sensitive actions are confirmed on the screen only. */
  spokenAllowed: boolean;
  createdAt: string;
  expiresAt: string;
}

export interface VoiceActivityView {
  id: string;
  at: string;
  kind: 'delegation' | 'action' | 'navigation' | 'confirmation' | 'blocked' | 'error' | 'limit' | 'status';
  /** Outcome as the application recorded it: done only after the service or the page confirmed it. */
  outcome: 'pending' | 'done' | 'failed' | 'refused' | 'duplicate' | 'cancelled' | 'needs-confirmation' | 'clarify';
  text: string;
}

/** A navigation the page carries out with the same actions as its own controls, then acknowledges. */
export type VoiceUiCommand =
  | { id: string; type: 'open-panel'; panel: string; params?: Record<string, string> }
  | { id: string; type: 'open-team'; teamId: string; view: 'overview' | 'activity' | 'tasks' }
  | { id: string; type: 'open-task'; teamId: string; taskId: string }
  | { id: string; type: 'open-conversation'; sessionKey?: string; managedId?: string; title?: string }
  | { id: string; type: 'open-project'; projectId: string }
  | { id: string; type: 'switch-workspace'; workspaceId: string }
  /** A new arrangement from one of the page's templates, the same as its New workspace menu (nothing in it starts). */
  | { id: string; type: 'new-workspace'; template: string; name?: string };

/**
 * One event the service wrote for the call's data channel (the page sends it as is, once, and acknowledges it). Only
 * these types exist: results for a request, context and announcements, and pausing or resuming the microphone input.
 */
export type VoiceRelayEvent =
  | { type: 'delegation.context.append'; delegation_item_id: string; content: Array<{ type: 'input_text'; text: string }> }
  | { type: 'session.context.append'; channel: 'speakable' | 'commentary'; content: Array<{ type: 'input_text'; text: string }> }
  | { type: 'input_audio.pause' }
  | { type: 'input_audio.resume' };

export interface VoiceRelayItem { id: string; event: VoiceRelayEvent }

/** What the page saw on the data channel, forwarded to the service with the page's own clock (ms since the call began). */
export interface VoicePageEvent {
  /** The page's own sequence for this call: the service handles each one once. */
  seq: number;
  /** ms since the page started this call. */
  t: number;
  type: string;
  /** The event's fields as GPT-Live sent them (bounded by the route). */
  body: Record<string, unknown>;
}

/** What the page shows about the selection, sent while a call runs. Used to resolve "this task", never as permission. */
export interface VoiceUiContext {
  workspace?: { id: string; name: string; projectId?: string; teamId?: string };
  selectedProjectId?: string;
  focusedTeamId?: string;
  focusedTaskId?: string;
  focusedConversation?: { managedId?: string; sessionKey?: string };
  openPanels?: string[];
}

export interface VoiceCallView {
  id: string;
  state: VoiceCallState;
  /** Started from this page (this PC, or this paired device). Only the owner page drives the microphone. */
  mine: boolean;
  owner: string;
  startedAt: string;
  liveAt?: string;
  endedAt?: string;
  muted: boolean;
  closeReason?: VoiceCloseReason;
  /** Seconds so far: the larger of the service's clock and the audio duration GPT-Live reported. */
  seconds: number;
  /** When the limits end this call (the lower of the call and daily limits). */
  endsBy: string;
  transcript: VoiceTranscriptLine[];
  pending: VoicePendingView[];
  activity: VoiceActivityView[];
  /** Navigations waiting for this page, oldest first. */
  ui: VoiceUiCommand[];
  /** Data-channel events waiting for this page to send, oldest first (owner page only). */
  relay: VoiceRelayItem[];
  /** Measured on the owner page (ms): end of the owner's speech to the voice's first sound; barge-in to silence. */
  /** tier0: how long Tier 0 took to run a request, ms (never counted as conversational latency). */
  latency: { reply: number[]; barge: number[]; tier0: number[] };
  /** Increases on every change, so the page can skip unchanged polls. */
  seq: number;
  error?: string;
  /** Which way the call is held (package G2): 'talk' on the Voice talk path, 'live' on GPT-Live. */
  path?: VoicePath;
}

/** A speech server Lattice Aspect started itself that is still running or kept warm after a call (2026-11-27). */
export interface VoiceSpeechServerView {
  engine: 'speechcpp' | 'audiocpp';
  state: 'starting' | 'loading' | 'ready' | 'warm' | 'stopping';
  /** The graphics card or device it is loaded on, when known. */
  device?: string;
  /** Measured memory cost in plain words (e.g. "about 22 GB of the card"). */
  memory: string;
  /** While kept warm after a call: ISO timestamp when it stops on its own. */
  warmUntil?: string;
  /** Active calls using the server now (0 while kept warm after a call). */
  users: number;
}

export interface VoiceStatus {
  settings: VoiceSettings;
  worker: VoiceWorkerView;
  usage: VoiceUsageView;
  /** Why Start Call is refused right now, in plain words (empty when a call can start). */
  blockers: string[];
  call: VoiceCallView | null;
  /** Read through the remote door, from a paired device. */
  viaDoor: boolean;
  /** Voice is switched off for this whole service (AGENTIC_OS_VOICE_LIVE=off). */
  killSwitch: boolean;
  /** QA stand-in (AGENTIC_OS_VOICE_SIMULATE=1): no worker, no WebRTC, nothing leaves the PC. */
  simulation: boolean;
  /**
   * Which way the next call is held (package G2): 'talk' only while Settings say so and the Voice talk module is on. The
   * page reads it before Start to open a WebRTC offer or a talk socket.
   */
  path: VoicePath;
  /**
   * Hermes (Tier 1): its api-server key's state (never the key) and where voice runs go. `keyState` replaced `keySaved`
   * on 2026-11-17: `saved` means the key decrypts for this Windows user; `unreadable` means a key file is there that this
   * Windows user cannot read (a Windows reinstall), with `keyNote` saying so in one sentence; `checking` while the start
   * check is still decrypting it (the status no longer waits for that).
   */
  hermes: { keyState: 'none' | 'checking' | 'saved' | 'unreadable'; keyNote?: string; url: string; profile: string };
  /** The talk path's brain is a local model and no server it can use is running (2026-11-23): the page offers Local models,
   * whose first card sets one up in one press. Absent otherwise. */
  needsLocalServer?: boolean;
  /** A speech server started by Lattice Aspect that is currently loaded (running or kept warm after a call). */
  speechServer?: VoiceSpeechServerView;
}

/** What Hermes reported it can do, read fresh for Settings, Voice. */
export interface VoiceHermesCapabilities { ok: boolean; toolsets: string[]; skills: string[]; capabilities: string[]; error?: string }

export interface VoiceStartResult {
  call: VoiceCallView;
  /** Which way this call is held (package G2): 'live' (GPT-Live, over WebRTC) or 'talk' (Voice talk, over the audio socket). */
  path: VoicePath;
  /** The SDP answer for this page's offer; '' on the talk path, which has no WebRTC peer. */
  answer: string;
}
