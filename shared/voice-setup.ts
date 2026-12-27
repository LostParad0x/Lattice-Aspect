import type { GpuVendor } from './local-hardware.js';
import type { SignedIn } from './runtime-contract.js';
import { DRAMA3_LICENCE, KOKORO_CURATED_VOICES, KOKORO_LICENCE, KOKORO_UNTRIED_NOTE, SPEECH_NEEDS, type TalkBrainRuntime, type VoicePath, type VoiceTalkSettings } from './voice.js';

/**
 * The one-press voice setup (2026-11-23; docs/voice/README.md, "Set up voice in one press"). The owner’s requirement, in
 * substance: a hybrid voice agent a new user sets up with one press, with a cloud-subscription brain (Codex or Claude Code)
 * or a local-model brain, light enough for ordinary hardware. Every piece of a talk call already had its Settings field;
 * nothing put them together from what is on the PC. This file is the choice, pure (state in, steps out, as
 * shared/local-oneclick.ts is for local models): from the voice settings, the cards, a read-only scan of the PC for the
 * programs, models, voices and hearing models, the brains that are ready and the local model servers running, it lists what
 * a talk call needs, what is in place, what one press of Set up voice writes into the voice settings, and what it would
 * download with its size. The service (server/voice/setup.ts) reads the state and carries the press out.
 *
 * Which speech program, by the cards on this PC, from measured figures only (SPEECH_NEEDS):
 *  - speech.cpp's Drama 3 where a card with 32 GB is present and speech.cpp and its Drama 3 file are on the PC (found files
 *    win: the path calls take today, unchanged);
 *  - else audio.cpp's Drama 3, with its measured memory options, on an NVIDIA card with 16 GB or more: Lattice Aspect can
 *    download all of it, so a newcomer's one press finishes the voice (2026-11-23, after the first real run: on a PC with
 *    nothing found the card had chosen speech.cpp because of a 32 GB card, leaving two files to fetch by hand). speech.cpp is
 *    then offered as the other choice, with the plain statement that its files are fetched by hand;
 *  - else speech.cpp's Drama 3 on a 32 GB card alone (an AMD R9700 with no NVIDIA card of 16 GB), its steps saying what the
 *    app cannot fetch;
 *  - else no measured voice fits this PC yet, said plainly.
 * A speech engine already set up and in place is kept whatever the cards say: the setup never switches a working voice.
 * With both fitting, the owner may choose the other (`choice.engine`).
 *
 * What one press does, and never more: it writes the voice settings each `set` step names (Voice on, the hearing folders,
 * the engine and its files, the voice, the brain, the talk path). A `download` step (the hearing models from sherpa-onnx's
 * GitHub release, audio.cpp's program from its GitHub release, its Drama 3 package from Hugging Face) runs with the same press
 * only when the card has shown it with its size and the press names it. What is on the PC already is found and used. It never starts a speech server, a brain or a call: the last step points at the call's own Start.
 */

export type VoiceSetupStepId = 'voice' | 'module' | 'ears' | 'engine' | 'program' | 'model' | 'speaker' | 'brain' | 'path' | 'call';
/** ready: in place. set: the press writes it into the voice settings. download: the press downloads it (shown with its size
 * first). missing: nothing on this PC and nothing the press can do: `says` is what to do. */
export type VoiceSetupStepState = 'ready' | 'set' | 'download' | 'missing';

export interface VoiceSetupStep {
  id: VoiceSetupStepId;
  title: string;
  state: VoiceSetupStepState;
  /** One sentence: what is there, what the press does, or what to do. */
  says: string;
  /** A full path the sentence stands for (its tooltip). */
  path?: string;
  bytes?: number;
  /** A button the card offers beside the step: Settings › Modules, Local models, or the call's own Start. */
  action?: 'open-modules' | 'open-local-models' | 'start-call';
}

/** A path the scan found: whether it lies in a backup copy (listed last, never picked) and why it was taken. */
export interface FoundPath { path: string; backup: boolean; bytes?: number }

/** What the read-only scan found (server/voice/setup-scan.ts), each list in the order to offer. */
export interface VoiceSetupScan {
  at: string;
  tookMs: number;
  stopped?: 'time' | 'count';
  /** Folders holding silero_vad.onnx, and folders holding the whole Parakeet model. */
  vad: FoundPath[];
  asr: FoundPath[];
  /** speech.exe; speech.cpp's Drama 3 files (a .gguf named like Drama, never audio.cpp's package); .voice.gguf voices. */
  speechcppPrograms: FoundPath[];
  speechcppModels: FoundPath[];
  speechcppVoices: FoundPath[];
  /** Folders holding audiocpp_server.exe; audio.cpp's own Drama 3 package (its published file name); voice references (a
   * .wav with its .txt beside it). */
  audiocppFolders: FoundPath[];
  audiocppPackages: FoundPath[];
  audiocppVoices: FoundPath[];
  /** Folders holding Kokoro-82M (model.onnx, voices.bin, tokens.txt, lexicon-us-en.txt). */
  kokoroFolders?: FoundPath[];
  notes: string[];
}

/** Which configured paths are there now (the service looks; the planner never touches the disk). */
export interface ConfiguredHere { vad: boolean; asr: boolean; speechcppProgram: boolean; speechcppModel: boolean; speechcppVoice: boolean; audiocppFolder: boolean; audiocppModel: boolean; audiocppVoice: boolean; kokoroFolder?: boolean }

export type SetupEngine = 'speechcpp' | 'audiocpp' | 'kokoro';

/** Synthetic card-picker entry on multi-card PCs for choosing CPU Kokoro-82M in one click (the owner’s approved plan, 2026-11-27). */
export const CPU_KOKORO_CARD_ID = 'cpu-kokoro';
export const CPU_KOKORO_CARD_NAME = 'Processor (CPU) · Kokoro-82M';

/** One discrete graphics card detected on this PC (for automatic card selection and the card picker). */
export interface VoiceCardInfo {
  id?: string;
  name: string;
  vendor: GpuVendor;
  totalBytes: number | null;
  freeBytes?: number | null;
  drivesDisplay?: boolean | null;
}

/** What the app already knows about a CLI brain's sign-in and account route (read-only; never runs a probe here). */
export interface VoiceBrainState {
  signedIn?: SignedIn;
  /** The owner chose an account route for this runtime in Lattice Aspect (e.g. Claude subscription or ChatGPT sign-in). */
  configured?: boolean;
}

/** The owner's own choices, each optional: the other speech program when both fit, the graphics card, the voice, the brain, where downloads go. */
export interface VoiceSetupChoice { engine?: SetupEngine; card?: string; voice?: string; brain?: TalkBrainRuntime; folder?: string }

/** One pinned starter voice reference (2026-11-27, V7): open-licensed studio WAV + verbatim transcript so every call
 * speaks in one consistent voice from the first sentence to the last on both speech.cpp and audio.cpp. */
export interface StarterVoiceSpec {
  id: string;
  name: string;
  description: string;
  repo: string;
  revision: string;
  remotePath: string;
  localFile: string;
  bytes: number;
  sha256: string;
  licence: string;
  transcript: string;
}

/** Pinned starter voices from hexgrad/Kokoro-82M (Apache-2.0, un-gated, SHA-256 verified from HF LFS tree on 2026-11-27). */
export const STARTER_VOICES: readonly StarterVoiceSpec[] = Object.freeze([
  {
    id: 'heart-clear',
    name: 'Heart (Clear)',
    description: 'US English, clear studio voice (~23 s sample)',
    repo: 'hexgrad/Kokoro-82M',
    revision: 'f3ff3571791e39611d31c381e3a41a3af07b4987',
    remotePath: 'samples/af_heart_4.wav',
    localFile: 'heart-clear-ref.wav',
    bytes: 1_116_044,
    sha256: 'd50c90f447686200052f4375dee55a3406ec0aa140473cf946e98fdfe860989b',
    licence: 'Apache-2.0',
    transcript: 'The main form that these churches took was that of the basilica, a multipurpose rectangular structure, based ultimately on the earlier Greek stoa, which could be found in most of the great cities of the empire. Christianity, unlike classical polytheism, needed a large interior space for the celebration of its religious services, and the basilica aptly filled that need.',
  },
  {
    id: 'heart-narrative',
    name: 'Heart (Narrative)',
    description: 'US English, calm narrative voice (~21 s sample)',
    repo: 'hexgrad/Kokoro-82M',
    revision: 'f3ff3571791e39611d31c381e3a41a3af07b4987',
    remotePath: 'samples/af_heart_5.wav',
    localFile: 'heart-narrative-ref.wav',
    bytes: 1_033_244,
    sha256: 'bc4515b9479c219e4e9347463a859ea6716dd0eb45a520f5f42825a7662b5054',
    licence: 'Apache-2.0',
    transcript: 'We naturally do not know the degree to which the emperor was involved in the design of new churches, but it is tempting to connect this with the secular basilica that Constantine completed in the Roman forum (the so-called Basilica of Maxentius) and the one he probably built in Trier, in connection with his residence in the city at a time when he was still caesar.',
  },
]);

/** Plain warning shown next to audio.cpp Drama 3 on 16 GB cards (the owner, 2026-11-27). */
export const AUDIOCPP_16GB_WARNING = 'Not recommended for conversation on a 16 GB card: on a real call using a 16 GB RTX 4080 SUPER driving displays, audio.cpp’s Drama 3 was very laggy and not usable. Kokoro-82M on your processor is the default choice for 16 GB cards.';
/** Plain warning shown next to audio.cpp Drama 3 on 24 GB NVIDIA cards (untried; only 16 GB was measured). */
export const AUDIOCPP_24GB_WARNING = 'Untried on a 24 GB card: audio.cpp’s Drama 3 was only measured on a 16 GB RTX 4080 SUPER driving displays, where it was very laggy. Kokoro-82M on your processor is offered first until a 24 GB card is measured.';

/** One running local model server the local brain could use (Local models' list, read now, with its window). */
export interface SetupLocalServer { id: string; label: string; model?: string; window?: number }

/** audio.cpp's, speech.cpp's, and Kokoro-82M's pinned release files and packages (sizes and SHA-256). */
export interface AudioCppOffer {
  program: { tag: string; files: Array<{ name: string; bytes: number }>; problem?: string } | null;
  package: { repo: string; revision: string; file: string; bytes: number } | null;
  /** speech.cpp's pinned Windows Vulkan release (SPEECHCPP_RELEASE, MIT, measured on the R9700). */
  speechcppProgram?: { tag: string; files: Array<{ name: string; bytes: number }>; problem?: string } | null;
  /** speech.cpp's pinned Drama 3 GGUF (SPEECHCPP_PACKAGE, Fish Audio Community License). */
  speechcppPackage?: { repo: string; revision: string; file: string; bytes: number } | null;
  /** Kokoro-82M pinned archive (KOKORO_RELEASE, Apache-2.0 weights/lexicons, espeak-ng-data excluded). */
  kokoro?: { file: string; bytes: number } | null;
  /** The hearing models' files (HEARING_RELEASE, or a test's own). */
  hearing?: { vad: { file: string; bytes: number }; asr: { file: string; bytes: number } } | null;
}

/**
 * Kokoro-82M multi-lang v1.0 archive from k2-fsa/sherpa-onnx `tts-models` release (pinned 2026-11-27;
 * the owner: "We'll use Kokoro, it sounds much better"). Apache-2.0 weights and English lexicons; `espeak-ng-data`
 * (GPL-3.0) is removed during unpack before rename so no GPL files are kept on disk.
 */
export const KOKORO_RELEASE = {
  repo: 'k2-fsa/sherpa-onnx',
  tag: 'tts-models',
  page: 'https://github.com/k2-fsa/sherpa-onnx/releases/tag/tts-models',
  file: 'kokoro-multi-lang-v1_0.tar.bz2',
  bytes: 349_886_476,
  sha256: '60703707bc05ccd48d60e1eb723f38b07d6e474795a0b6a588d7220400e0f7a4',
  folder: 'kokoro-multi-lang-v1_0',
  licence: 'Apache-2.0 (espeak-ng-data excluded)',
} as const;

/**
 * speech.cpp's measured Windows Vulkan release and Drama 3 GGUF (v0.11.0, measured on the 32 GB R9700 on 2026-11-16/17;
 * checked against GitHub Releases and Hugging Face APIs on 2026-11-27). MIT for speech.cpp; Fish Audio Community License
 * for Drama 3.
 */
export const SPEECHCPP_RELEASE = {
  repo: 'nyosegawa/speech.cpp',
  tag: 'v0.11.0',
  folder: 'v0.11.0-vulkan',
  files: [
    { name: 'speech-0.11.0-windows-x64-vulkan.zip', bytes: 29_718_214, sha256: 'b64f498179fc46d08149317eaea9fe6f24e6fa0cd194557b374c97e76ccc9c67' },
  ],
} as const;
export const SPEECHCPP_PACKAGE = {
  repo: 'sakasegawa/drama-3-GGUF',
  revision: '9a01354d04ab6eb521bc9cdfc56ab6824c474af2',
  file: 'Drama-35B-A3B-v3-Q4_K.gguf',
  bytes: 20_787_264_352,
  sha256: '2a57b14c9b208a2ff833ab7305b920ca8f154ad807004a52d96a86a90a55523e',
  folder: 'drama-3-GGUF',
} as const;

/**
 * The hearing models the talk path's ears use (server/voice/talk/ears.ts VAD_FILES and ASR_FILES, ears-sherpa.ts: Silero VAD
 * and Parakeet TDT 0.6B v2 int8 as a NeMo transducer), pinned on 2026-11-23 to the files k2-fsa/sherpa-onnx publishes in its
 * `asr-models` release, with the size and SHA-256 its release API gave for each. That release keeps its tag while its files are
 * replaced, so the press asks GitHub for the current size and SHA-256 and checks against those (server/voice/setup-download.ts);
 * the figures here are what the card shows, and what is used when GitHub's API gives no answer. Parakeet's were read again on
 * 2026-12-25, after its publisher replaced it that day.
 */
export const HEARING_RELEASE = {
  repo: 'k2-fsa/sherpa-onnx',
  tag: 'asr-models',
  page: 'https://github.com/k2-fsa/sherpa-onnx/releases/tag/asr-models',
  vad: { file: 'silero_vad.onnx', bytes: 643_854, sha256: '9e2449e1087496d8d4caba907f23e0bd3f78d91fa552479bb9c23ac09cbb1fd6', folder: 'silero', licence: 'MIT' },
  asr: { file: 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8.tar.bz2', bytes: 482_423_982, sha256: '32138e576b4f074155bb3c51f3a7c242c741948b5fce2c6e670cfbf43ccd4775', folder: 'sherpa-onnx-nemo-parakeet-tdt-0.6b-v2-int8', licence: 'NVIDIA\'s weights under CC BY 4.0, exported by sherpa-onnx under Apache-2.0' },
} as const;

export interface VoiceSetupInputs {
  voiceOn: boolean;
  talkModule: boolean;
  /** True only when AGENTIC_OS_MODULES_OFF explicitly holds Voice talk off (V8: normal off state is enabled by the press). */
  talkModuleForcedOff?: boolean;
  path: VoicePath;
  talk: VoiceTalkSettings;
  /** The graphics cards with their memory and display status, or null while not read. */
  cards: VoiceCardInfo[] | null;
  /** When the hardware read failed instead of still running: never hang in 'reading' (N6). */
  hardwareError?: string;
  scan: VoiceSetupScan | null;
  here: ConfiguredHere;
  /** What each CLI brain lacks on this PC (empty: ready). */
  brains: { codex: string[]; claude: string[] };
  /** Sign-in and account-route state the app already knows for CLI brains (optional; never runs probes here). */
  brainState?: { codex?: VoiceBrainState; claude?: VoiceBrainState };
  localServers: SetupLocalServer[];
  localModels: boolean;
  /** Downloads can be offered (the download is part of this build and the model manager is there). */
  downloads: boolean;
  offer: AudioCppOffer;
  /** Where downloads go: <folder>\audio.cpp\<version> and <folder>\models\Drama-3-GGUF. */
  folder: string;
  space: { drive: string; freeBytes: number | null } | null;
  choice?: VoiceSetupChoice;
  paused?: string;
  /** speech.cpp with no program named answers at its address: a server the owner runs himself, kept as it is. */
  ownSpeechServer?: boolean;
  /** The press's downloads are under way: nothing else is pressed until they end. */
  downloading?: boolean;
}

/** What the press writes, as the voice settings take it (Voice on, Voice talk module on, and a Voice talk change). */
export interface VoiceSetupPatch {
  enabled?: true;
  /** V8: turn the route-only Voice talk module on in data/config.json and live in the running service (no restart needed). */
  enableTalkModule?: true;
  talk: {
    path?: 'talk';
    brain?: { runtime?: TalkBrainRuntime; endpoint?: string; model?: string };
    speech?: { engine?: SetupEngine; speechcpp?: { program?: string; model?: string; voiceFile?: string; device?: string }; audiocpp?: { folder?: string; model?: string; voiceRef?: string }; kokoro?: { folder?: string; speaker?: string } };
    ears?: { vadFolder?: string; asrFolder?: string };
  };
}

export type SetupDownloadId = 'vad' | 'asr' | 'program' | 'package' | 'voice';
export const SETUP_DOWNLOAD_IDS: readonly SetupDownloadId[] = Object.freeze(['vad', 'asr', 'program', 'package', 'voice']);
export interface VoiceSetupDownload {
  id: SetupDownloadId;
  name: string;
  /** Plain words for what this file does ("Hearing (speech to text)", "Speech server program", "Voice model"). */
  role: string;
  /** Where this piece runs ("CPU (processor)", or the chosen graphics card / CUDA). */
  runsOn: string;
  /** Optional licence / memory note shown on the downloads table. */
  note?: string;
  /** Which speech engine a program/package download belongs to (so SetupDownloader fetches the matching pinned build). */
  engine?: SetupEngine;
  /** Which starter voice id a 'voice' download fetches (STARTER_VOICES). */
  voiceId?: string;
  bytes: number;
  from: string;
  to: string;
}

/** One voice option offered in Voice setup (already on this PC, a pinned starter voice, or a built-in Kokoro voice). */
export interface VoiceSetupVoiceOption {
  /** Starter voice id (e.g. 'heart-clear'), Kokoro speaker id (e.g. 'af_heart'), or full path on this PC. */
  id: string;
  name: string;
  description: string;
  source: 'found' | 'starter' | 'kokoro';
  /** Full local path when already on this PC (enables instant browser preview for .wav without starting a server). */
  path?: string;
  /** True when a sample can be played directly in the browser without starting any GPU speech server. */
  previewable?: boolean;
  bytes?: number;
  licence?: string;
}

/** The single voice chosen for calls, with the short list of options so setup never leaves "the model picks a voice". */
export interface VoiceSetupVoiceChoice {
  chosen: string;
  chosenName: string;
  options: VoiceSetupVoiceOption[];
}

/** One brain option offered in Voice setup before the press (V9). */
export interface VoiceSetupBrainOption {
  id: TalkBrainRuntime;
  name: string;
  summary: string;
  usageNote: string;
  tag: string;
  confirmed?: boolean;
  endpoint?: string;
}

/** The brain chosen for calls, with every ready runtime so the person can switch in one press before downloading (V9). */
export interface VoiceSetupBrainChoice {
  chosen: TalkBrainRuntime | null;
  chosenName: string;
  reason: string;
  usageNote: string;
  options: VoiceSetupBrainOption[];
}

/** One card (or Processor CPU option) in the card-first picker, with its compatibility for each measured engine. */
export interface VoiceSetupCardOption extends VoiceCardInfo {
  fits: boolean;
  fitsSpeechCpp: boolean;
  fitsAudioCpp: boolean;
  fitsKokoro?: boolean;
  isCpu?: boolean;
  summary: string;
}

/** The graphics card chosen first (on multi-card PCs) or detected (on one-card PCs), with plain memory & display facts. */
export interface VoiceSetupCardChoice {
  /** The selected card's name (or saved legacy device name when Settings hold an older token like Vulkan0). */
  chosen: string;
  /** Stable identifier for the selected card (used to key duplicate models cleanly). */
  chosenId?: string;
  /** When Settings hold an older saved device token (e.g. "Vulkan0") that matches no detected card name (F4). */
  savedLegacy?: string;
  /** Plain sentence explaining why this card is highlighted or selected. */
  reason: string;
  /** True on a multi-GPU PC: step 1 is choosing the card before showing options for it. False on a one-card PC. */
  stepRequired: boolean;
  /** Whether the person can pick another card from the detected list. */
  selectable: boolean;
  /** Plain disclosure when the chosen card drives the display. */
  displayNote?: string;
  /** Plain statement of current free VRAM vs measured requirement (says "untried" when below measured; never refuses). */
  memoryNote?: string;
  /** Detected discrete cards, ordered by suitability (non-display and most free memory first). */
  cards: VoiceSetupCardOption[];
}

export interface VoiceSetupPlan {
  /** reading: the cards or the scan are not read yet. ready: nothing to do, a call can start. offer: the press does
   * something. none: nothing the press can do (the missing steps say what to do). */
  state: 'reading' | 'ready' | 'offer' | 'none';
  /** The speech program chosen for the selected card, why, measured needs, and the other one only when it fits the same card. */
  engine: { id: SetupEngine | 'openai-compatible' | null; why: string; needs?: string; licence?: string; warning?: string; other?: SetupEngine; otherSays?: string };
  /** The graphics card picked automatically from detected hardware (or chosen by the person from the list). */
  card?: VoiceSetupCardChoice;
  /** The single voice chosen for calls and the short list of named voices (V7). */
  voice?: VoiceSetupVoiceChoice;
  /** The brain chosen for calls and every ready runtime on this PC, with plain subscription usage disclosure (V9). */
  brain?: VoiceSetupBrainChoice;
  /** Plain notice shown before any download when Voice talk is off and the press will turn it on automatically (V8). */
  talkModuleNote?: string;
  /** Plain note shown when switching from an already set-up engine on another card to this card's engine (V1). */
  switchNote?: string;
  /** Plain note shown when an already-working speech setup is only missing a chosen voice so nobody reads it as broken (A5). */
  callsReadyNote?: string;
  /** Plain summary of whether existing voice files were found on this PC (so discovered paths are never a surprise, F1). */
  foundSummary?: string;
  /** Plain next steps when no measured local voice fits this card/PC yet (never a dead end). */
  fallbackNote?: string;
  /** Plain words on how long downloads and the first voice load take. */
  howLong?: string;
  steps: VoiceSetupStep[];
  patch: VoiceSetupPatch;
  downloads: VoiceSetupDownload[];
  downloadBytes: number;
  space?: { drive: string; needBytes: number; freeBytes: number | null; enough: boolean | null; detail?: string };
  /** Why the press cannot run now, in one sentence. */
  blocked?: string;
}

const GIB = 1024 ** 3;
/** A card counted as "32 GB" (cards report a little under their size: the R9700 reads about 31.9 GiB). */
export const CARD_32GB = 30 * GIB;
/** A card counted as "16 GB" (an RTX 4080 SUPER reads about 16.0 GiB). */
export const CARD_16GB = 15 * GIB;
/** Free space kept beyond what is downloaded and unpacked. */
export const SETUP_MARGIN_BYTES = 2 * GIB;
/** A program's room to unpack: four times its download, as engine installs estimate (server/local/engines.ts). */
export const UNPACK_FACTOR = 4;

/** audio.cpp's release and package, as measured on 2026-11-23 (the director's check on the owner's PC). The install reads
 * GitHub's own list and Hugging Face's own file and refuses anything that does not match these. */
export const AUDIOCPP_RELEASE = {
  repo: '0xShug0/audio.cpp',
  tag: 'v0.9.6',
  folder: 'v0.9.6-cuda13.3',
  files: [
    { name: 'audio-v0.9.6-bin-windows-x64-cuda13.3.zip', bytes: 282_519_671, sha256: '05e3f7ac7753992e57caeeb223af45669a85e4cd56a539f16453cdb3e78ef494' },
    { name: 'audio-v0.9.6-cudart-windows-x64-cuda13.3.zip', bytes: 575_457_454, sha256: '79cb17e005b0f614b2938dc3294c98e80ee9aafd696492ccefb0247faef4aac2' },
  ],
} as const;
export const AUDIOCPP_PACKAGE = {
  repo: 'Jmica/Drama-3-GGUF',
  revision: '060acc8e5d9e5d16baf647c775dfe1a1438f5f35',
  file: 'drama-3-backbone-8bit-experts-Q4_K_S.gguf',
  bytes: 24_603_394_560,
  sha256: '4ffc1028e0133497a551c5661a6b709639c4ac0da38b8d421ee51f52ab4b0574',
  folder: 'Drama-3-GGUF',
} as const;

export const STEP_TITLES: Readonly<Record<VoiceSetupStepId, string>> = Object.freeze({
  voice: 'Voice', module: 'Voice talk', ears: 'Hearing', engine: 'Speech program', program: 'Its program', model: 'Its voice model', speaker: 'The voice', brain: 'The brain', path: 'Calls', call: 'Start a call',
});

/** A step's name inside a sentence, where its title alone would read wrongly ("once speech program is in place"). */
const IN_A_SENTENCE: Partial<Record<VoiceSetupStepId, string>> = { engine: 'the speech program', ears: 'the hearing models' };

/** A size for people: whole MB under 1 GB, GB above with one decimal (decimal units, as the release pages give them). */
export const setupSize = (n: number): string => (n < 1e6 ? `${Math.max(1, Math.round(n / 1e3)).toLocaleString('en-US')} KB` : n < 1e9 ? `${Math.max(1, Math.round(n / 1e6)).toLocaleString('en-US')} MB` : n < 1e12 ? `${(n / 1e9).toFixed(1)} GB` : `${(n / 1e12).toFixed(1)} TB`);
const gibCard = (n: number | null) => (n ? `${Math.round(n / GIB)} GB` : 'memory not read');
const join = (parent: string, ...parts: string[]) => [parent.replace(/[\\/]+$/, ''), ...parts].join('\\');
const base = (p: string) => p.slice(Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/')) + 1);
const dirOf = (p: string) => p.slice(0, Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/')));
const firstUsable = (xs: readonly FoundPath[] | undefined) => (xs ?? []).find((x) => !x.backup);
/** "a", "a and b", "a, b and c". */
const listed = (xs: readonly string[]) => (xs.length > 1 ? `${xs.slice(0, -1).join(', ')} and ${xs[xs.length - 1]}` : (xs[0] ?? ''));
/** audio.cpp's voice: first a recording that sits beside a speech.cpp voice of the same name (`<name>-ref.wav` beside
 * `<name>.voice.gguf`, the layout of a voices folder made for both programs), else the first usable one. Found in real use
 * (2026-11-23): by path order alone a test clip in a C:\Temp proof folder came before the owner's voices folder on F:. */
function pickRecording(scan: VoiceSetupScan): FoundPath | undefined {
  const usable = (scan.audiocppVoices ?? []).filter((x) => !x.backup);
  const stem = (p: string) => p.replace(/\//g, '\\').toLowerCase();
  const voices = new Set((scan.speechcppVoices ?? []).filter((x) => !x.backup).map((v) => stem(v.path).replace(/\.voice\.gguf$/, '')));
  return usable.find((x) => voices.has(stem(x.path).replace(/\.wav$/, '').replace(/[-_ ]ref$/, ''))) ?? usable[0];
}

/** Whether a detected discrete card (or CPU option) fits a speech engine's measured requirement. */
export function cardFitsEngine(card: VoiceCardInfo, engine: SetupEngine): boolean {
  if (engine === 'kokoro') return true;
  if (!card.totalBytes) return false;
  if (engine === 'speechcpp') return card.totalBytes >= CARD_32GB;
  return card.vendor === 'nvidia' && card.totalBytes >= CARD_16GB;
}

/** Display priority for card ranking: explicitly non-display first, then unknown, then driving a display. */
const displayRank = (c: VoiceCardInfo) => (c.drivesDisplay === false ? 0 : c.drivesDisplay === true ? 2 : 1);
const cardFree = (c: VoiceCardInfo) => c.freeBytes ?? c.totalBytes ?? 0;

/**
 * Ranks detected discrete cards by the owner’s rule (2026-11-27): prefer cards not driving a display, then most free memory
 * (falling back to total memory when free memory was not read). On a one-card PC, that card is always first.
 */
export function rankVoiceCards(cards: readonly VoiceCardInfo[] | null | undefined): VoiceCardInfo[] {
  return [...(cards ?? [])].sort((a, b) =>
    displayRank(a) - displayRank(b)
    || cardFree(b) - cardFree(a)
    || (b.totalBytes ?? 0) - (a.totalBytes ?? 0)
    || a.name.localeCompare(b.name));
}

/**
 * Picks the best discrete card for voice (or for a specific speech engine): among eligible cards, the one not driving a
 * display with the most free memory (or the only eligible card on a one-card PC).
 */
export function pickVoiceCard(cards: readonly VoiceCardInfo[] | null | undefined, engine?: SetupEngine): VoiceCardInfo | undefined {
  const ranked = rankVoiceCards(cards);
  if (!ranked.length) return undefined;
  if (!engine) return ranked[0];
  return ranked.find((c) => cardFitsEngine(c, engine));
}

/** Card memory & display details without repeating the card's name (V6). */
export function voiceCardDetails(c: VoiceCardInfo): string {
  const parts: string[] = [];
  if (c.freeBytes && c.totalBytes) parts.push(`${(c.freeBytes / GIB).toFixed(1)} of ${Math.round(c.totalBytes / GIB)} GB free`);
  else if (c.totalBytes) parts.push(gibCard(c.totalBytes));
  if (c.drivesDisplay === false) parts.push('not driving a display');
  else if (c.drivesDisplay === true) parts.push('display card');
  return parts.join(' · ');
}

/** Plain description of a card for dropdowns and facts ("AMD Radeon AI PRO R9700 · 32 GB · not driving a display"). */
export function voiceCardLabel(c: VoiceCardInfo): string {
  const details = voiceCardDetails(c);
  return details ? `${c.name} · ${details}` : c.name;
}

/** Which speech programs fit these cards, by measured figures only: speech.cpp on a 32 GB card, audio.cpp on an NVIDIA card
 * with 16 GB or more, each picking the best matching card (non-display, most free memory first). */
export function fittingEngines(cards: VoiceSetupInputs['cards']): { speechcpp?: string; audiocpp?: string } {
  const out: { speechcpp?: string; audiocpp?: string } = {};
  const sp = pickVoiceCard(cards, 'speechcpp');
  if (sp) out.speechcpp = sp.name;
  const au = pickVoiceCard(cards, 'audiocpp');
  if (au) out.audiocpp = au.name;
  return out;
}

/** The engine the settings hold is set up and its files are here (or, for a speech server on this PC, an address is set, or
 * speech.cpp the owner runs himself answers at its address). */
function configuredEngine(i: VoiceSetupInputs): VoiceSetupPlan['engine']['id'] {
  const s = i.talk.speech;
  if (s.engine === 'speechcpp' && i.here.speechcppProgram && i.here.speechcppModel) return 'speechcpp';
  if (s.engine === 'speechcpp' && !s.speechcpp.program.trim() && i.ownSpeechServer) return 'speechcpp';
  if (s.engine === 'audiocpp' && i.here.audiocppFolder && i.here.audiocppModel) return 'audiocpp';
  if (s.engine === 'kokoro' && i.here.kokoroFolder) return 'kokoro';
  if (s.engine === 'openai-compatible' && s.openaiCompatible.url.trim()) return 'openai-compatible';
  return null;
}

/** No measured voice fits: one sentence with what each needs. */
export function noVoiceWhy(cards: VoiceSetupInputs['cards']): string {
  const list = (cards ?? []).map((c) => `${c.name} (${gibCard(c.totalBytes)})`);
  return `No measured voice fits this PC yet. speech.cpp's Drama 3 needs a graphics card with 32 GB, and audio.cpp's needs an NVIDIA card with 16 GB or more${list.length ? `; this PC has ${list.join(' and ')}` : '; Lattice Aspect found no graphics card with a known amount of memory'}.`;
}

/** The plan: card first (on multi-card PCs), then ONLY the options that work on that card, with what is found, what one press writes, and every download's role, chip and size. */
export function planVoiceSetup(i: VoiceSetupInputs): VoiceSetupPlan {
  const steps: VoiceSetupStep[] = [];
  const patch: VoiceSetupPatch = { talk: {} };
  const downloads: VoiceSetupDownload[] = [];
  const step = (id: VoiceSetupStepId, state: VoiceSetupStepState, says: string, more: Partial<VoiceSetupStep> = {}) => steps.push({ id, title: STEP_TITLES[id], state, says, ...more });
  const t = i.talk;

  if (!i.scan || (!i.cards && !i.hardwareError)) {
    return { state: 'reading', engine: { id: null, why: 'Reading this PC’s graphics cards and looking for what is already here…' }, steps, patch, downloads, downloadBytes: 0 };
  }
  const scan = i.scan;

  // Voice itself, and the Voice talk module (V8: turning Voice talk on is part of the one press with no restart needed)
  if (i.voiceOn) step('voice', 'ready', 'Voice is on.');
  else { step('voice', 'set', 'Turn Voice on.'); patch.enabled = true; }
  let talkModuleNote: string | undefined;
  if (i.talkModule) {
    step('module', 'ready', 'Voice talk is on.');
  } else if (i.talkModuleForcedOff) {
    talkModuleNote = 'Voice calls need Voice talk, which is turned off on this PC by the AGENTIC_OS_MODULES_OFF setting. Remove Voice talk from that setting and restart Lattice Aspect.';
    step('module', 'missing', 'Voice talk is turned off on this PC by the AGENTIC_OS_MODULES_OFF setting. Remove it from that setting and restart Lattice Aspect.', { action: 'open-modules' });
  } else {
    patch.enableTalkModule = true;
    talkModuleNote = 'Voice calls need Voice talk. Clicking Set up voice turns it on, with no restart needed.';
    step('module', 'set', 'Turn Voice talk on. Calls need it, and it works straight away with no restart.');
  }

  // 1. Card first (the owner’s 2026-11-27 decisions): rank all detected discrete cards (non-display + most free memory first).
  // On a multi-card PC where at least one card fits a GPU engine, add "Processor (CPU) · Kokoro-82M" to the picker.
  // Where Kokoro is the only fit (8-12 GB card, no GPU, or two sub-16 GB cards), there is no card step.
  const rankedCards = rankVoiceCards(i.cards ?? []);
  const nvidiaCards = rankedCards.filter((c) => c.vendor === 'nvidia');
  const cardOptions: VoiceSetupCardOption[] = rankedCards.map((c) => {
    const fitsSpeechCpp = cardFitsEngine(c, 'speechcpp');
    const fitsAudioCpp = cardFitsEngine(c, 'audiocpp');
    return { ...c, fitsSpeechCpp, fitsAudioCpp, fitsKokoro: true, fits: true, summary: voiceCardLabel(c) };
  });
  const anyGpuFits = cardOptions.some((c) => c.fitsSpeechCpp || c.fitsAudioCpp);
  if (rankedCards.length > 1 && anyGpuFits) {
    cardOptions.push({
      id: CPU_KOKORO_CARD_ID,
      name: CPU_KOKORO_CARD_NAME,
      vendor: 'other',
      totalBytes: null,
      isCpu: true,
      fits: true,
      fitsSpeechCpp: false,
      fitsAudioCpp: false,
      fitsKokoro: true,
      summary: `${CPU_KOKORO_CARD_NAME} · 350 MB, uses no graphics memory`,
    });
  }

  const kept = configuredEngine(i);
  const ownRun = kept === 'speechcpp' && !t.speech.speechcpp.program.trim();
  const savedDevice = t.speech.speechcpp.device.trim();
  const matchCard = (q: string) => {
    const low = q.trim().toLowerCase();
    return cardOptions.find((c) => (c.id && c.id.toLowerCase() === low) || c.name.toLowerCase() === low);
  };

  const requestedCard = i.choice?.card ? matchCard(i.choice.card) : undefined;
  const savedCard = savedDevice ? matchCard(savedDevice) : undefined;
  // A4 (F3): never guess a card name when multiple cards could be running the engine without an explicit saved device.
  const fittingSpeechCards = cardOptions.filter((c) => c.fitsSpeechCpp);
  const cpuOption = cardOptions.find((c) => c.isCpu);
  const keptCard = kept === 'speechcpp' && !ownRun
    ? (savedCard ?? (fittingSpeechCards.length === 1 ? fittingSpeechCards[0] : undefined))
    : kept === 'audiocpp'
      ? (nvidiaCards.length === 1 ? cardOptions.find((c) => c.fitsAudioCpp) : undefined)
      : kept === 'kokoro'
        ? cpuOption
        : undefined;
  const bestFittingCard = cardOptions.find((c) => c.fitsSpeechCpp) ?? cardOptions.find((c) => c.fitsAudioCpp) ?? cardOptions[0];
  const engineAskedCard = !requestedCard && !kept && i.choice?.engine
    ? (i.choice.engine === 'kokoro'
        ? (cpuOption ?? bestFittingCard)
        : cardOptions.find((c) => (i.choice!.engine === 'speechcpp' ? c.fitsSpeechCpp : c.fitsAudioCpp)))
    : undefined;

  let chosenCard: VoiceSetupCardOption | undefined;
  let savedLegacy: string | undefined;
  if (requestedCard) {
    chosenCard = requestedCard;
  } else if (engineAskedCard) {
    chosenCard = engineAskedCard;
  } else if (kept === 'speechcpp' && !ownRun) {
    if (savedCard) chosenCard = savedCard;
    else if (savedDevice) { savedLegacy = savedDevice; chosenCard = cardOptions.find((c) => c.fitsSpeechCpp) ?? cardOptions[0]; }
    else chosenCard = cardOptions.find((c) => c.fitsSpeechCpp) ?? cardOptions[0];
  } else if (kept === 'audiocpp') {
    chosenCard = cardOptions.find((c) => c.fitsAudioCpp) ?? cardOptions[0];
  } else if (kept === 'kokoro') {
    chosenCard = cpuOption ?? cardOptions[0];
  } else {
    chosenCard = bestFittingCard;
  }

  // V1 (2026-11-27): card first, then what works on that card. If one engine is already set up on another card and the
  // person clicks a different card (or CPU Kokoro, or explicitly picks another engine), show THAT option instead of
  // keeping the old engine on the wrong card. Never name a card for an engine that cannot run on it.
  const switchingFromGpu = (kept === 'speechcpp' || kept === 'audiocpp') && !ownRun && !!requestedCard && (!cardFitsEngine(requestedCard, kept) || !!requestedCard.isCpu);
  const switchingFromKokoro = kept === 'kokoro' && !!requestedCard && !requestedCard.isCpu && requestedCard.fitsSpeechCpp;
  const switchingCard = switchingFromGpu || switchingFromKokoro;
  const switchingEngine = !!kept && kept !== 'openai-compatible' && !ownRun && !!i.choice?.engine && i.choice.engine !== kept && (i.choice.engine === 'kokoro' || (!!chosenCard && cardFitsEngine(chosenCard, i.choice.engine)));
  const switching = switchingCard || switchingEngine;
  const effectiveKept = switching ? null : kept;

  // 2. Determine what works ON THE CHOSEN CARD / PROCESSOR (the owner’s approved Kokoro placement, 2026-11-27):
  // - 32 GB card: speech.cpp Drama 3 first, Kokoro as the lighter choice.
  // - 16 GB NVIDIA card: Kokoro on CPU first, audio.cpp Drama 3 opt-in behind AUDIOCPP_16GB_WARNING.
  // - 8–12 GB card or no usable card: Kokoro on CPU (no card step).
  let engine: SetupEngine | null = null, other: SetupEngine | undefined, otherSays: string | undefined, why: string;
  if (i.hardwareError && !effectiveKept) {
    engine = 'kokoro';
    why = `Graphics cards could not be read on this PC (${i.hardwareError}), so Kokoro-82M is offered on your processor (CPU, 350 MB, uses no graphics memory).`;
  } else if (effectiveKept) {
    const keptLabel = effectiveKept === 'speechcpp' ? 'speech.cpp' : effectiveKept === 'audiocpp' ? 'audio.cpp' : 'Kokoro-82M (CPU)';
    why = effectiveKept === 'openai-compatible'
      ? 'The speech server set in Settings is kept.'
      : ownRun
        ? `You run speech.cpp yourself at ${t.speech.speechcpp.url}, and it answers, so it is kept as it is.`
        : `${keptLabel} is set up and in place, so it is kept.`;
    if (effectiveKept !== 'openai-compatible' && !ownRun) engine = effectiveKept;
  } else if (!chosenCard || chosenCard.isCpu) {
    engine = 'kokoro';
    why = chosenCard?.isCpu
      ? 'Kokoro-82M runs on your processor (CPU) and uses no graphics memory (350 MB download, Apache-2.0).'
      : 'Kokoro-82M runs on your processor (CPU) with no discrete graphics card needed (350 MB download, Apache-2.0).';
  } else {
    const canSpeech = chosenCard.fitsSpeechCpp;
    const canAudio = chosenCard.fitsAudioCpp;
    const asked = i.choice?.engine;
    if (canSpeech) {
      // 32 GB card: speech.cpp Drama 3 first, Kokoro as the lighter choice (audio.cpp still selectable if explicitly asked on a 32 GB NVIDIA card)
      engine = asked === 'kokoro' ? 'kokoro' : (asked === 'audiocpp' && canAudio) ? 'audiocpp' : 'speechcpp';
      if (engine === 'speechcpp') {
        other = 'kokoro';
        otherSays = 'Kokoro-82M (350 MB, Apache-2.0) is the lighter choice: it runs on your processor with no graphics memory.';
        why = `speech.cpp's Drama 3${asked === 'speechcpp' ? ', as you chose,' : ''} on ${chosenCard.name} (${gibCard(chosenCard.totalBytes)}).`;
      } else if (engine === 'kokoro') {
        other = 'speechcpp';
        otherSays = `speech.cpp's Drama 3 also runs on ${chosenCard.name} (~22 GB VRAM, 20.8 GB download).`;
        why = 'Kokoro-82M, as you chose, runs on your processor (CPU) and uses no graphics memory.';
      } else {
        other = 'speechcpp';
        otherSays = `speech.cpp's Drama 3 also works on ${chosenCard.name} (~22 GB VRAM, whole model on the card).`;
        why = `audio.cpp's Drama 3, as you chose, on ${chosenCard.name}.`;
      }
    } else if (canAudio) {
      // 16 GB NVIDIA card: Kokoro on CPU FIRST, audio.cpp Drama 3 opt-in behind the warning
      // (unless audio.cpp is already installed on this PC and the user clicked this NVIDIA card to switch back to it).
      const alreadyHasAudio = i.here.audiocppFolder && i.here.audiocppModel;
      engine = asked === 'audiocpp' || (asked !== 'kokoro' && alreadyHasAudio) ? 'audiocpp' : 'kokoro';
      if (engine === 'kokoro') {
        other = 'audiocpp';
        otherSays = `audio.cpp's Drama 3 can also run on ${chosenCard.name} (~9.7 GB VRAM + ~17 GB RAM), but was very laggy on a 16 GB RTX 4080 SUPER driving displays.`;
        why = `Kokoro-82M runs on your processor (CPU) and uses no graphics memory — recommended over audio.cpp Drama 3 on a ${gibCard(chosenCard.totalBytes)} card.`;
      } else {
        other = 'kokoro';
        otherSays = 'Kokoro-82M (350 MB, Apache-2.0) runs on your processor and avoids the 16 GB card lag.';
        why = nvidiaCards.length > 1
          ? `audio.cpp's Drama 3${asked === 'audiocpp' ? ', as you chose,' : ''} runs on an NVIDIA card (audio.cpp picks which one).`
          : `audio.cpp's Drama 3${asked === 'audiocpp' ? ', as you chose,' : ''} runs on ${chosenCard.name} (${gibCard(chosenCard.totalBytes)} NVIDIA CUDA).`;
      }
    } else {
      // 8–12 GB card (or non-NVIDIA 16 GB card): Kokoro on CPU
      engine = 'kokoro';
      why = `Kokoro-82M runs on your processor (CPU) and uses no graphics memory (${chosenCard.name} has ${gibCard(chosenCard.totalBytes)}, below Drama 3's 32 GB requirement).`;
    }
  }

  // Strict guard (V1): never pair a GPU engine with a card that cannot run it; Kokoro never claims a GPU card
  const engineCard = chosenCard && engine && engine !== 'kokoro' && !chosenCard.isCpu && cardFitsEngine(chosenCard, engine) ? chosenCard : undefined;
  // Part B warning (the owner, 2026-11-27): do not present audio.cpp's Drama 3 on a 16 GB card as a good choice, and do not
  // mislabel a 24 GB card with the 16 GB warning (say plainly that 24 GB is untried).
  const engineWarning = engine === 'audiocpp' && (!engineCard || (engineCard.totalBytes ?? 0) < CARD_32GB)
    ? ((engineCard?.totalBytes ?? 0) >= 22 * GIB ? AUDIOCPP_24GB_WARNING : AUDIOCPP_16GB_WARNING)
    : undefined;

  // 3. Build the card choice metadata (honest for speech.cpp, audio.cpp, Kokoro CPU, display status, free VRAM, and legacy saved devices)
  let card: VoiceSetupCardChoice | undefined;
  let cardToSave: string | undefined;
  if (cardOptions.length || savedLegacy) {
    // The owner’s rule: where Kokoro is the only fit, there is no card step.
    const stepRequired = rankedCards.length > 1 && anyGpuFits;
    const displayNote = engine !== 'kokoro' && chosenCard?.drivesDisplay === true ? 'Also drives your display.' : undefined;
    let memoryNote: string | undefined;
    if (engine === 'kokoro') {
      memoryNote = `Runs on your processor (CPU) — uses no graphics memory. ${KOKORO_UNTRIED_NOTE}`;
    } else if (engineCard && engine === 'speechcpp') {
      const freeText = engineCard.freeBytes ? `${(engineCard.freeBytes / GIB).toFixed(1)} of ${Math.round((engineCard.totalBytes ?? 0) / GIB)} GB free now` : `${gibCard(engineCard.totalBytes)} total`;
      memoryNote = engineCard.freeBytes && engineCard.freeBytes < 22 * GIB
        ? `${freeText}. Drama 3 for speech.cpp used about 22 GB on a 32 GB card in testing. It hasn’t been tried with less free memory.`
        : `${freeText}. Drama 3 for speech.cpp uses about 22 GB of graphics memory.`;
    } else if (engineCard && engine === 'audiocpp') {
      const freeText = engineCard.freeBytes ? `${(engineCard.freeBytes / GIB).toFixed(1)} of ${Math.round((engineCard.totalBytes ?? 0) / GIB)} GB free now` : `${gibCard(engineCard.totalBytes)} total`;
      memoryNote = engineCard.freeBytes && engineCard.freeBytes < 10 * GIB
        ? `${freeText}. Drama 3 for audio.cpp was measured at ~9.7 GB VRAM and ~17 GB system RAM on a 16 GB RTX 4080 SUPER; running with less free VRAM is untried.`
        : `${freeText}; Drama 3 for audio.cpp was measured at ~9.7 GB VRAM and ~17 GB system RAM.`;
    }

    if (engine === 'speechcpp' && engineCard) {
      if (requestedCard && requestedCard.name !== savedDevice) cardToSave = requestedCard.name;
      else if (!savedDevice) cardToSave = engineCard.name;
    }

    const reason = savedLegacy && engine === 'speechcpp'
      ? `Settings currently name "${savedLegacy}". Pick a card from the list to change it.`
      : engine === 'kokoro' && chosenCard?.isCpu
        ? 'Runs on your processor (CPU) with no graphics memory needed.'
        : engine === 'audiocpp' && nvidiaCards.length > 1
          ? 'audio.cpp picks which NVIDIA card to use. Lattice Aspect can’t choose it.'
          : requestedCard
            ? 'Selected by you from the options found on this PC.'
            : !stepRequired
              ? (rankedCards.length === 1 ? 'Only graphics card found on this PC.' : 'Kokoro-82M runs on your processor (CPU).')
              : chosenCard?.drivesDisplay === false
                ? 'Picked for you: the most free memory, and not driving a display.'
                : 'Picked for you: the best match among this PC’s graphics cards.';

    const chosenForCard = engine === 'kokoro' && !stepRequired
      ? CPU_KOKORO_CARD_NAME
      : (savedLegacy && engine === 'speechcpp' ? savedLegacy : chosenCard?.name ?? '');

    card = {
      chosen: chosenForCard,
      ...(chosenCard?.id && (stepRequired || engine !== 'kokoro') ? { chosenId: chosenCard.id } : {}),
      ...(savedLegacy && engine === 'speechcpp' ? { savedLegacy } : {}),
      reason,
      stepRequired,
      selectable: stepRequired || (!!savedLegacy && engine === 'speechcpp' && cardOptions.length >= 1),
      ...(displayNote ? { displayNote } : {}),
      ...(memoryNote ? { memoryNote } : {}),
      cards: cardOptions,
    };
  }

  // What runsOn text is true for each engine (F3 & V1: never name a card that cannot run this engine, never guess among 2+ NVIDIA cards)
  const speechRunsOn = engine === 'kokoro'
    ? 'CPU (processor) — uses no graphics memory'
    : engine === 'speechcpp'
      ? (savedLegacy ?? engineCard?.name ?? 'Graphics card')
      : engine === 'audiocpp'
        ? (nvidiaCards.length === 1 && engineCard ? engineCard.name : 'NVIDIA card (audio.cpp picks which one)')
        : 'Graphics card';

  // 4. Hearing models (Silero VAD + Parakeet TDT 0.6B v2 int8): ALWAYS run on CPU (processor), never on a graphics card.
  const ears: VoiceSetupPatch['talk']['ears'] = {};
  const room = { program: 0, package: 0, vad: 0, asr: 0, voice: 0 };
  const vad = i.here.vad ? undefined : firstUsable(i.scan.vad), asr = i.here.asr ? undefined : firstUsable(i.scan.asr);
  if (vad) ears.vadFolder = vad.path;
  if (asr) ears.asrFolder = asr.path;
  if (i.here.vad && i.here.asr) step('ears', 'ready', 'The hearing models (Silero VAD and Parakeet, CPU) are in place.', { path: t.ears.asrFolder });
  else if ((i.here.vad || vad) && (i.here.asr || asr)) {
    const found = [vad ? `Silero VAD in ${base(vad.path)}` : '', asr ? `Parakeet in ${base(asr.path)}` : ''].filter(Boolean).join(' and ');
    step('ears', 'set', `Use the hearing models found on this PC (runs on CPU): ${found}.`, { path: asr?.path ?? vad?.path });
    patch.talk.ears = ears;
  } else {
    if (vad || asr) patch.talk.ears = ears;
    const needVad = !i.here.vad && !vad, needAsr = !i.here.asr && !asr, h = i.offer.hearing;
    if (!effectiveKept && !engine) {
      const which = needVad ? (needAsr ? 'voice-activity and speech-recognition models were' : 'voice-activity model (Silero VAD) was') : 'speech-recognition model (Parakeet TDT 0.6B v2, int8) was';
      step('ears', 'missing', `The ${which} not found on this PC. They run on the CPU and download once a voice engine is chosen.`);
    } else if (i.downloads && h) {
      const said: string[] = [];
      if (needVad) {
        downloads.push({
          id: 'vad', name: 'Silero VAD', role: 'Hearing: detects when you speak', runsOn: 'CPU (processor)',
          note: HEARING_RELEASE.vad.licence, bytes: h.vad.bytes, from: `github.com/${HEARING_RELEASE.repo}`, to: join(i.folder, 'hearing', HEARING_RELEASE.vad.folder),
        });
        room.vad = h.vad.bytes;
        said.push(`Silero VAD (${setupSize(h.vad.bytes)}, ${HEARING_RELEASE.vad.licence}), which finds where you start and stop speaking`);
      }
      if (needAsr) {
        downloads.push({
          id: 'asr', name: 'Parakeet TDT 0.6B v2 (int8)', role: 'Hearing: speech to text', runsOn: 'CPU (processor)',
          note: 'CC BY 4.0 / Apache-2.0', bytes: h.asr.bytes, from: `github.com/${HEARING_RELEASE.repo}`, to: join(i.folder, 'hearing', HEARING_RELEASE.asr.folder),
        });
        room.asr = h.asr.bytes;
        said.push(`Parakeet TDT 0.6B v2, int8 (${setupSize(h.asr.bytes)}, ${HEARING_RELEASE.asr.licence}), which writes down what you say`);
      }
      const bytes = room.vad + room.asr;
      step('ears', 'download', `Download ${said.join(', and ')}, from the sherpa-onnx releases on GitHub, each checked to be the file that was published${needAsr ? '; Parakeet\'s archive is unpacked with Windows\' own tar' : ''}. Both run on the CPU (processor), not on a graphics card.`, { bytes, path: join(i.folder, 'hearing') });
    } else {
      const which = needVad ? (needAsr ? 'voice-activity and speech-recognition models were' : 'voice-activity model (Silero VAD) was') : 'speech-recognition model (Parakeet TDT 0.6B v2, int8) was';
      step('ears', 'missing', `The ${which} not found on this PC. ${i.downloads ? 'Couldn’t read their release page.' : 'Downloads need Local models on.'} Get ${[needVad ? HEARING_RELEASE.vad.file : '', needAsr ? HEARING_RELEASE.asr.file : ''].filter(Boolean).join(' and ')} from ${HEARING_RELEASE.page} and choose their folders in Voice settings.`);
    }
  }

  // 5. Speech engine step
  if (effectiveKept) {
    step('engine', cardToSave ? 'set' : 'ready', cardToSave ? `${why} Run it on ${cardToSave}.` : why);
  } else if (!engine) {
    step('engine', 'missing', why);
  } else {
    if (t.speech.engine !== engine) patch.talk.speech = { engine };
    const setWhy = engine === 'kokoro' ? 'Use Kokoro-82M on your processor (CPU).' : `Use ${why.charAt(0).toLowerCase()}${why.slice(1)}`;
    step('engine', t.speech.engine === engine ? 'ready' : 'set', t.speech.engine === engine ? why : setWhy);
  }

  // 6. Program, model, and single consistent voice (V7) for the selected engine
  const foundSources: string[] = [];
  if (vad) foundSources.push(dirOf(vad.path));
  if (asr) foundSources.push(dirOf(asr.path));

  const normPath = (p: string) => p.replace(/\//g, '\\').toLowerCase();
  const voiceStem = (p: string) => base(p).replace(/\.voice\.gguf$/i, '').replace(/\.gguf$/i, '').replace(/(?:[-_ ]ref)?\.wav$/i, '');
  const starterForFile = (p: string) => {
    const file = base(p).toLowerCase();
    const stem = voiceStem(p).toLowerCase();
    return STARTER_VOICES.find((s) => s.localFile.toLowerCase() === file || s.id.toLowerCase() === stem);
  };

  let voiceChoice: VoiceSetupVoiceChoice | undefined;

  /** Plans the single voice choice for speech.cpp or audio.cpp (V7: "the model picks a voice" is never ready). */
  const planVoiceChoice = (targetEngine: SetupEngine, speech: NonNullable<VoiceSetupPatch['talk']['speech']>) => {
    const configured = targetEngine === 'speechcpp' ? t.speech.speechcpp.voiceFile.trim() : t.speech.audiocpp.voiceRef.trim();
    const configuredPresent = targetEngine === 'speechcpp' ? i.here.speechcppVoice : i.here.audiocppVoice;
    // Built-in named speaker (e.g. Qwen3-TTS `sohee`) already holds one consistent voice across sentences
    if (targetEngine === 'speechcpp' && !configured && !i.choice?.voice && t.speech.speechcpp.speaker.trim()) {
      const spk = t.speech.speechcpp.speaker.trim();
      step('speaker', 'ready', `It speaks with the built-in voice “${spk}” for every sentence.`);
      return;
    }

    const options: VoiceSetupVoiceOption[] = [];
    const seenIds = new Set<string>();
    const seenStarters = new Set<string>();
    const addFound = (fullPath: string) => {
      const key = normPath(fullPath);
      if (seenIds.has(key)) return;
      seenIds.add(key);
      const starter = starterForFile(fullPath);
      if (starter) seenStarters.add(starter.id);
      const isWav = /\.wav$/i.test(fullPath);
      options.push({
        id: fullPath,
        name: starter?.name ?? voiceStem(fullPath),
        description: starter ? `${starter.description} · on this PC` : isWav ? 'Reference recording on this PC' : 'Voice file on this PC',
        source: 'found',
        path: fullPath,
        previewable: isWav,
      });
    };

    if (configured && configuredPresent) addFound(configured);
    if (targetEngine === 'speechcpp') {
      for (const v of (scan.speechcppVoices ?? []).filter((x) => !x.backup)) addFound(v.path);
      // speech.cpp can also compile any .wav + .txt reference on first call (host.ts ensureVoiceGguf)
      const firstRec = pickRecording(scan);
      if (firstRec) addFound(firstRec.path);
      for (const v of (scan.audiocppVoices ?? []).filter((x) => !x.backup)) addFound(v.path);
      // Also reuse audio.cpp's already-configured reference when switching cards (V1)
      if (t.speech.audiocpp.voiceRef.trim() && i.here.audiocppVoice) addFound(t.speech.audiocpp.voiceRef.trim());
    } else {
      const firstRec = pickRecording(scan);
      if (firstRec) addFound(firstRec.path);
      for (const v of (scan.audiocppVoices ?? []).filter((x) => !x.backup)) addFound(v.path);
      // Also reuse speech.cpp's configured .wav reference when switching cards (V1)
      if (t.speech.speechcpp.voiceFile.trim() && /\.wav$/i.test(t.speech.speechcpp.voiceFile) && i.here.speechcppVoice) addFound(t.speech.speechcpp.voiceFile.trim());
    }

    // Add pinned starter voices that are not already on this PC
    for (const s of STARTER_VOICES) {
      if (seenStarters.has(s.id)) continue;
      options.push({
        id: s.id,
        name: s.name,
        description: `${s.description} · ${setupSize(s.bytes)}, ${s.licence}`,
        source: 'starter',
        previewable: false,
        bytes: s.bytes,
        licence: s.licence,
      });
    }

    const asked = i.choice?.voice?.trim();
    const matchedAsk = asked
      ? options.find((o) => o.id === asked || normPath(o.id) === normPath(asked) || starterForFile(o.id)?.id === asked)
      : undefined;
    const selected = matchedAsk
      ?? (configured && configuredPresent ? options.find((o) => normPath(o.id) === normPath(configured)) : undefined)
      ?? options.find((o) => o.source === 'found')
      ?? options[0]!;

    voiceChoice = { chosen: selected.id, chosenName: selected.name, options };

    if (selected.source === 'found' && selected.path) {
      if (configured && configuredPresent && normPath(configured) === normPath(selected.path)) {
        step('speaker', 'ready', `It speaks as ${selected.name} for every sentence of every call.`, { path: selected.path });
      } else {
        foundSources.push(dirOf(selected.path));
        if (targetEngine === 'speechcpp') (speech.speechcpp ??= {}).voiceFile = selected.path;
        else (speech.audiocpp ??= {}).voiceRef = selected.path;
        step('speaker', 'set', `Uses the ${selected.name} voice for the whole call, on this PC. Change it here or in Voice settings.`, { path: selected.path });
      }
      return;
    }

    // Selected option is a pinned starter voice not yet downloaded
    const starter = STARTER_VOICES.find((s) => s.id === selected.id) ?? STARTER_VOICES[0]!;
    if (i.downloads) {
      const to = join(i.folder, 'voices', starter.localFile);
      downloads.push({
        id: 'voice',
        voiceId: starter.id,
        name: `Starter voice: ${starter.name}`,
        role: 'Voice reference (one voice for the whole call)',
        runsOn: 'Shared voice reference (speech.cpp & audio.cpp)',
        note: `${starter.licence} · ${starter.repo}`,
        bytes: starter.bytes,
        from: `huggingface.co/${starter.repo}`,
        to,
      });
      room.voice = starter.bytes;
      step('speaker', 'download', `Download starter voice ${starter.name} (${setupSize(starter.bytes)}, ${starter.licence}, from ${starter.repo}) with its transcript, checked to be the file that was published, so every sentence of a call uses the same voice.`, { bytes: starter.bytes, path: to });
    } else {
      step('speaker', 'missing', 'No voice is chosen yet. Without a chosen voice, Drama 3 changes voice between sentences. Turn on Local models to download a starter voice, or choose a voice file in Voice settings.');
    }
  };

  if (engine === 'speechcpp') {
    const speech = (patch.talk.speech ??= {});
    if (cardToSave) (speech.speechcpp ??= {}).device = cardToSave;
    const prog = i.here.speechcppProgram ? undefined : firstUsable(i.scan.speechcppPrograms);
    const model = i.here.speechcppModel ? undefined : firstUsable(i.scan.speechcppModels);
    if (prog) foundSources.push(dirOf(prog.path));
    if (model) foundSources.push(dirOf(model.path));

    const spProgOffer = i.offer.speechcppProgram !== undefined ? i.offer.speechcppProgram : { tag: SPEECHCPP_RELEASE.tag, files: SPEECHCPP_RELEASE.files.map((f) => ({ name: f.name, bytes: f.bytes })) };
    const spPkgOffer = i.offer.speechcppPackage !== undefined ? i.offer.speechcppPackage : { repo: SPEECHCPP_PACKAGE.repo, revision: SPEECHCPP_PACKAGE.revision, file: SPEECHCPP_PACKAGE.file, bytes: SPEECHCPP_PACKAGE.bytes };

    if (i.here.speechcppProgram) step('program', 'ready', `speech.cpp is here: ${base(t.speech.speechcpp.program)}.`, { path: t.speech.speechcpp.program });
    else if (prog) { (speech.speechcpp ??= {}).program = prog.path; step('program', 'set', `Use speech.cpp found in ${base(dirOf(prog.path))}.`, { path: prog.path }); }
    else if (i.downloads && spProgOffer && !spProgOffer.problem) {
      const bytes = spProgOffer.files.reduce((n, f) => n + f.bytes, 0);
      const to = join(i.folder, 'speech.cpp', SPEECHCPP_RELEASE.folder);
      downloads.push({
        id: 'program', engine: 'speechcpp', name: `speech.cpp ${spProgOffer.tag} (Vulkan)`,
        role: 'Speech server program', runsOn: speechRunsOn, note: 'MIT',
        bytes, from: `github.com/${SPEECHCPP_RELEASE.repo}`, to,
      });
      room.program = bytes;
      step('program', 'download', `Download speech.cpp ${spProgOffer.tag} for Windows Vulkan from its GitHub release (${setupSize(bytes)}), checked to be the file that was published and unpacked with Windows’ built-in tar. Free, MIT.`, { bytes, path: to });
    } else {
      step('program', 'missing', spProgOffer?.problem ?? (i.downloads ? 'speech.cpp\'s release couldn’t be read from GitHub yet. Try again in a moment.' : 'speech.cpp (speech.exe) was not found on this PC. Downloads need Local models on, or get speech-0.11.0-windows-x64-vulkan.zip from github.com/nyosegawa/speech.cpp and choose it in Voice settings.'));
    }

    if (i.here.speechcppModel) step('model', 'ready', `Drama 3 for speech.cpp is here: ${base(t.speech.speechcpp.model)}.`, { path: t.speech.speechcpp.model });
    else if (model) { (speech.speechcpp ??= {}).model = model.path; step('model', 'set', `Use ${base(model.path)}, found on this PC.`, { path: model.path }); }
    else if (i.downloads && spPkgOffer) {
      const to = join(i.folder, 'models', SPEECHCPP_PACKAGE.folder, spPkgOffer.file);
      downloads.push({
        id: 'package', engine: 'speechcpp', name: 'Drama 3 for speech.cpp (Q4_K)',
        role: 'Voice model', runsOn: `${speechRunsOn} (~22 GB VRAM)`, note: DRAMA3_LICENCE,
        bytes: spPkgOffer.bytes, from: `huggingface.co/${spPkgOffer.repo}`, to,
      });
      room.package = spPkgOffer.bytes;
      step('model', 'download', `Download Drama 3 for speech.cpp (${setupSize(spPkgOffer.bytes)}) from Hugging Face, ${spPkgOffer.repo}, checked to be the file that was published; a stopped download goes on where it left off. Under the ${DRAMA3_LICENCE}.`, { bytes: spPkgOffer.bytes, path: to });
    } else {
      step('model', 'missing', 'speech.cpp\'s Drama 3 file was not found on this PC. Downloads need Local models on, or get Drama-35B-A3B-v3-Q4_K.gguf from sakasegawa/drama-3-GGUF on Hugging Face and choose it in Voice settings.');
    }

    planVoiceChoice('speechcpp', speech);
    if (!speech.engine && !speech.speechcpp) delete patch.talk.speech;
  } else if (engine === 'audiocpp') {
    const speech = (patch.talk.speech ??= {});
    const a = t.speech.audiocpp;
    const folder = i.here.audiocppFolder ? undefined : firstUsable(i.scan.audiocppFolders);
    const pkg = i.here.audiocppModel ? undefined : firstUsable(i.scan.audiocppPackages);
    if (folder) foundSources.push(folder.path);
    if (pkg) foundSources.push(dirOf(pkg.path));

    if (i.here.audiocppFolder) step('program', 'ready', `audio.cpp is here: ${base(a.folder)}.`, { path: a.folder });
    else if (folder) { (speech.audiocpp ??= {}).folder = folder.path; step('program', 'set', `Use audio.cpp found in ${base(folder.path)}.`, { path: folder.path }); }
    else if (i.downloads && i.offer.program && !i.offer.program.problem) {
      const bytes = i.offer.program.files.reduce((n, f) => n + f.bytes, 0);
      const to = join(i.folder, 'audio.cpp', AUDIOCPP_RELEASE.folder);
      downloads.push({
        id: 'program', engine: 'audiocpp', name: `audio.cpp ${i.offer.program.tag} for NVIDIA cards`,
        role: 'Speech server program (CUDA)', runsOn: speechRunsOn, note: 'Apache-2.0',
        bytes, from: `github.com/${AUDIOCPP_RELEASE.repo}`, to,
      });
      room.program = bytes;
      step('program', 'download', `Download audio.cpp ${i.offer.program.tag} for NVIDIA cards from its GitHub release (${setupSize(bytes)}: the program and its CUDA runtime), each file checked to be the one published and unpacked with Windows’ built-in tar. Free, Apache-2.0.`, { bytes, path: to });
    } else step('program', 'missing', i.offer.program?.problem ?? (i.downloads ? 'audio.cpp\'s release couldn’t be read from GitHub yet. Try again in a moment.' : 'audio.cpp was not found on this PC. Get the Windows CUDA build of v0.9.6 from github.com/0xShug0/audio.cpp and choose its folder in Voice settings.'));

    if (i.here.audiocppModel) step('model', 'ready', `audio.cpp's Drama 3 package is here: ${base(a.model)}.`, { path: a.model });
    else if (pkg) { (speech.audiocpp ??= {}).model = pkg.path; step('model', 'set', `Use ${base(pkg.path)}, found on this PC.`, { path: pkg.path }); }
    else if (i.downloads && i.offer.package) {
      const p = i.offer.package, to = join(i.folder, 'models', AUDIOCPP_PACKAGE.folder, p.file);
      downloads.push({
        id: 'package', engine: 'audiocpp', name: 'Drama 3 for audio.cpp',
        role: 'Voice model', runsOn: `${speechRunsOn} (~9.7 GB VRAM + ~17 GB RAM)`, note: DRAMA3_LICENCE,
        bytes: p.bytes, from: `huggingface.co/${p.repo}`, to,
      });
      room.package = p.bytes;
      step('model', 'download', `Download Drama 3 for audio.cpp (${setupSize(p.bytes)}) from Hugging Face, ${p.repo}, checked to be the file that was published; a stopped download goes on where it left off. Under the ${DRAMA3_LICENCE}.`, { bytes: p.bytes, path: to });
    } else step('model', 'missing', 'audio.cpp\'s Drama 3 package was not found on this PC. Get drama-3-backbone-8bit-experts-Q4_K_S.gguf from Jmica/Drama-3-GGUF on Hugging Face and choose it in Voice settings; speech.cpp\'s Drama 3 file does not load in audio.cpp.');

    planVoiceChoice('audiocpp', speech);
    if (!speech.engine && !speech.audiocpp) delete patch.talk.speech;
  } else if (engine === 'kokoro') {
    const speech = (patch.talk.speech ??= {});
    const k = t.speech.kokoro;
    const foundKokoro = i.here.kokoroFolder ? undefined : firstUsable(i.scan.kokoroFolders);
    if (foundKokoro) foundSources.push(foundKokoro.path);
    const kokoroOffer = i.offer.kokoro !== undefined ? i.offer.kokoro : { file: KOKORO_RELEASE.file, bytes: KOKORO_RELEASE.bytes };

    if (i.here.kokoroFolder) {
      step('model', 'ready', `Kokoro-82M is here: ${base(k.folder)} (runs on CPU; no background speech server).`, { path: k.folder });
    } else if (foundKokoro) {
      (speech.kokoro ??= {}).folder = foundKokoro.path;
      step('model', 'set', `Use Kokoro-82M found in ${base(foundKokoro.path)} (runs on CPU).`, { path: foundKokoro.path });
    } else if (i.downloads && kokoroOffer) {
      const to = join(i.folder, 'kokoro', KOKORO_RELEASE.folder);
      downloads.push({
        id: 'package', engine: 'kokoro', name: 'Kokoro-82M (CPU voice)',
        role: 'Voice model (processor only)', runsOn: 'CPU (processor) — uses no graphics memory',
        note: KOKORO_RELEASE.licence, bytes: kokoroOffer.bytes,
        from: `github.com/${KOKORO_RELEASE.repo}`, to,
      });
      room.package = kokoroOffer.bytes;
      step('model', 'download', `Download Kokoro-82M (${setupSize(kokoroOffer.bytes)}) from the sherpa-onnx releases on GitHub, checked to be the file that was published and unpacked with Windows’ built-in tar (espeak-ng-data excluded). Runs on your processor (CPU) with no background speech server. ${KOKORO_LICENCE}.`, { bytes: kokoroOffer.bytes, path: to });
    } else {
      step('model', 'missing', 'Kokoro-82M was not found on this PC. Turn on Local models to download it, or get kokoro-multi-lang-v1_0.tar.bz2 from github.com/k2-fsa/sherpa-onnx/releases/tag/tts-models and choose its folder in Voice settings.');
    }

    // Curated Kokoro voices (Heart first; Play sample works once Kokoro is on disk; one voice for every sentence)
    const previewable = Boolean(i.here.kokoroFolder || foundKokoro);
    const kOptions: VoiceSetupVoiceOption[] = KOKORO_CURATED_VOICES.map((v) => ({
      id: v.id,
      name: v.name,
      description: v.description,
      source: 'kokoro',
      previewable,
      licence: KOKORO_LICENCE,
    }));
    const askedVoice = i.choice?.voice?.trim().toLowerCase();
    const curVoice = k.speaker.trim().toLowerCase() || 'af_heart';
    const picked = (askedVoice ? kOptions.find((o) => o.id === askedVoice) : undefined)
      ?? kOptions.find((o) => o.id === curVoice)
      ?? kOptions[0]!;
    voiceChoice = { chosen: picked.id, chosenName: picked.name, options: kOptions };
    if (k.speaker.trim().toLowerCase() === picked.id) {
      step('speaker', 'ready', `It speaks as ${picked.name} for every sentence of every call.`);
    } else {
      (speech.kokoro ??= {}).speaker = picked.id;
      step('speaker', 'set', `Uses the ${picked.name} voice for every call. Change it here or in Voice settings.`);
    }
    if (!speech.engine && !speech.kokoro) delete patch.talk.speech;
  }

  // V1 / A1 / A4: plain statement when switching from an already set-up engine on another card or processor
  let switchNote: string | undefined;
  if (switching && kept && (kept === 'speechcpp' || kept === 'audiocpp' || kept === 'kokoro')) {
    const keptName = kept === 'speechcpp' ? 'speech.cpp' : kept === 'audiocpp' ? 'audio.cpp' : 'Kokoro-82M';
    const keptWhere = kept === 'kokoro'
      ? ' on your processor (CPU)'
      : keptCard
        ? ` on ${keptCard.name}`
        : kept === 'audiocpp' && nvidiaCards.length > 1
          ? ' (audio.cpp picks which NVIDIA card)'
          : '';
    const nextName = engine === 'speechcpp' ? 'speech.cpp' : engine === 'audiocpp' ? 'audio.cpp' : engine === 'kokoro' ? 'Kokoro-82M' : undefined;
    const nextWhere = engine === 'kokoro'
      ? ' on your processor (CPU)'
      : engine === 'audiocpp' && nvidiaCards.length > 1
        ? ' (audio.cpp picks which NVIDIA card)'
        : chosenCard && !chosenCard.isCpu
          ? ` on ${chosenCard.name}`
          : '';
    const backNote = kept === 'kokoro'
      ? ', so switching back to Kokoro-82M needs nothing to download'
      : keptCard
        ? `, so selecting ${keptCard.name} again switches back with nothing to download`
        : ', so switching back needs nothing to download';
    if (nextName) {
      switchNote = downloads.length
        ? `Calls currently use ${keptName}${keptWhere}. Clicking the button below downloads ${nextName}${nextWhere}; calls keep using ${keptName} until every download finishes and is checked, then switch to ${nextName}. ${keptName}’s files stay on this PC${backNote}.`
        : `Calls currently use ${keptName}${keptWhere}. ${nextName}’s files${nextWhere} are already on this PC. Clicking the button below switches calls to it with nothing to download (${keptName}’s files stay on this PC).`;
    }
  }

  // F1: plain statement of whether existing voice files were found on this PC (so filled paths are never a surprise)
  const uniqueRoots = [...new Set(foundSources.map((p) => {
    const parts = p.replace(/\//g, '\\').split('\\').filter(Boolean);
    return parts.length >= 3 ? parts.slice(0, 3).join('\\') : p;
  }))];
  const foundSummary = uniqueRoots.length
    ? `Found voice files on this PC in ${listed(uniqueRoots.slice(0, 3))}. They’re used where they are, and nothing is copied.`
    : (!effectiveKept && downloads.length)
      ? 'No voice files found on this PC yet. Nothing downloads until you click the button below.'
      : undefined;

  // Part A #3: never a dead end when no measured local voice fits the selected card or PC
  const otherFitting = !engine && !effectiveKept ? cardOptions.find((c) => c.fits && c.name !== chosenCard?.name) : undefined;
  const fallbackNote = !engine && !effectiveKept
    ? otherFitting
      ? `${otherFitting.name} on this PC does fit a measured local voice — pick it above to set it up in one click. You can also use GPT-Live on a ChatGPT subscription or connect an existing local speech server in Voice settings.`
      : 'A smaller local voice that runs on 4–8 GB graphics cards and CPU-only PCs is coming next. Right now, you can use Voice on your ChatGPT subscription (GPT-Live) or connect an existing local speech server in Voice settings.'
    : undefined;

  // 7. The brain (V9): list every ready runtime on this PC (signed-in Claude Code, Codex, running local model) so the
  // person chooses or confirms it before pressing, with one highlighted and why, and plain subscription usage disclosure.
  const cur = t.brain.runtime;
  const local = i.localServers.find((s) => s.id === t.brain.endpoint) ?? i.localServers.find((s) => s.window) ?? i.localServers[0];
  const stateOf = (r: 'codex' | 'claude'): VoiceBrainState | undefined => i.brainState?.[r];
  const signedOut = (r: 'codex' | 'claude') => stateOf(r)?.signedIn === 'no';
  const confirmed = (r: 'codex' | 'claude') => !i.brains[r].length && !signedOut(r) && (stateOf(r)?.signedIn === 'yes' || stateOf(r)?.configured === true);
  const usable = (r: TalkBrainRuntime) => (r === 'local' ? !!local : !i.brains[r].length && !signedOut(r));
  const brainOptions: VoiceSetupBrainOption[] = [];
  if (usable('claude')) {
    brainOptions.push({
      id: 'claude',
      name: 'Claude Code',
      summary: confirmed('claude') ? 'Confirmed signed in on this PC · uses your Claude subscription’s usage' : 'Installed on this PC (sign-in not confirmed) · uses your Claude subscription’s usage',
      usageNote: 'Calls use your Claude subscription’s usage.',
      tag: confirmed('claude') ? 'Confirmed signed in' : 'Sign-in not confirmed',
      ...(confirmed('claude') ? { confirmed: true } : {}),
    });
  }
  if (usable('codex')) {
    brainOptions.push({
      id: 'codex',
      name: 'Codex',
      summary: confirmed('codex') ? 'Confirmed signed in on this PC · uses your ChatGPT (Codex) subscription’s usage' : 'Installed on this PC (sign-in not confirmed) · uses your ChatGPT (Codex) subscription’s usage',
      usageNote: 'Calls use your ChatGPT (Codex) subscription’s usage.',
      tag: confirmed('codex') ? 'Confirmed signed in' : 'Sign-in not confirmed',
      ...(confirmed('codex') ? { confirmed: true } : {}),
    });
  }
  if (local) {
    brainOptions.push({
      id: 'local',
      name: `Local model · ${local.label}`,
      summary: `${local.model ? `${local.model} · ` : ''}Running on this PC · uses no cloud subscription`,
      usageNote: 'Runs on this PC — uses no cloud subscription.',
      tag: 'No cloud subscription',
      endpoint: local.id,
    });
  }

  const want = i.choice?.brain;
  const named = (r: TalkBrainRuntime) => (r === 'codex' ? 'Codex' : r === 'claude' ? 'Claude Code' : 'a local model');
  const subUsage = (r: 'codex' | 'claude') => (r === 'claude' ? 'calls use your Claude subscription’s usage' : 'calls use your ChatGPT (Codex) subscription’s usage');
  let chosenBrainId: TalkBrainRuntime | undefined;
  let brainReason = '';
  let brainUnavailableBlocked: string | undefined;
  const useLocal = (reason: string) => {
    chosenBrainId = 'local';
    brainReason = reason;
    patch.talk.brain = { runtime: 'local', endpoint: local!.id, model: '' };
    step('brain', 'set', `Use ${local!.label}${local!.model ? ` (${local!.model})` : ''}, running on this PC, as the brain — uses no cloud subscription.`);
  };
  const noBrain = () => step('brain', 'missing', i.localModels ? 'No brain is ready: Codex and Claude Code are not installed and signed in, and no local model is running. Local models sets one up on this PC in one click.' : 'No brain is ready: Codex and Claude Code are not installed and signed in, and Local models is off. Turn it on in Settings › Modules to run a model on this PC.', i.localModels ? { action: 'open-local-models' } : { action: 'open-modules' });
  const otherConfirmed = (['claude', 'codex'] as const).find((r) => r !== cur && confirmed(r));
  if (want && !usable(want)) {
    // Never silently replace a brain the person explicitly chose if it became unavailable between showing and pressing
    const wantLabel = want === 'local' ? 'The local model brain' : named(want);
    brainUnavailableBlocked = `${wantLabel} is no longer ready on this PC. Choose another brain above and look again.`;
    step('brain', 'missing', brainUnavailableBlocked, want === 'local' && i.localModels ? { action: 'open-local-models' } : {});
  } else if (want && usable(want)) {
    chosenBrainId = want;
    brainReason = 'Selected by you from the brains on this PC.';
    if (want === 'local') {
      if (cur === 'local' && t.brain.endpoint === local!.id) {
        step('brain', 'ready', `A local model on this PC is the brain: ${local!.label}${local!.model ? ` (${local!.model})` : ''} — uses no cloud subscription.`);
      } else {
        useLocal(brainReason);
      }
    } else if (want !== cur) {
      patch.talk.brain = { runtime: want };
      step('brain', 'set', `Use ${named(want)} as the brain — ${subUsage(want)}.`);
    } else {
      step('brain', 'ready', `${named(want)} is the brain — ${subUsage(want)}.`);
    }
  } else if (cur === 'local') {
    const chosen = i.localServers.find((s) => s.id === t.brain.endpoint);
    if (chosen) {
      chosenBrainId = 'local';
      brainReason = 'Currently selected in Voice settings (runs on this PC with no cloud subscription).';
      step('brain', 'ready', `A local model on this PC is the brain: ${chosen.label}${chosen.model ? ` (${chosen.model})` : ''} — uses no cloud subscription.`);
    } else if (local) {
      useLocal('Picked for you: running on this PC with no cloud subscription.');
    } else {
      step('brain', 'missing', i.localModels ? 'The local model chosen as the brain is not running. Start it in Local models, or set one up there in one click.' : 'A local model is chosen as the brain, and Local models is off. Turn it on in Settings › Modules.', i.localModels ? { action: 'open-local-models' } : { action: 'open-modules' });
    }
  } else if (confirmed(cur)) {
    chosenBrainId = cur;
    brainReason = i.path === 'talk' ? 'Currently selected in Voice settings (confirmed signed in).' : 'Picked for you: confirmed signed in on this PC.';
    step('brain', 'ready', `${named(cur)} is the brain (confirmed signed in) — ${subUsage(cur)}.`);
  } else if (otherConfirmed && i.path !== 'talk') {
    chosenBrainId = otherConfirmed;
    brainReason = 'Picked for you: confirmed signed in on this PC.';
    patch.talk.brain = { runtime: otherConfirmed };
    step('brain', 'set', `Use ${named(otherConfirmed)} as the brain (confirmed signed in) — ${subUsage(otherConfirmed)}.`);
  } else if (usable(cur)) {
    chosenBrainId = cur;
    brainReason = i.path === 'talk' ? 'Currently selected in Voice settings (sign-in not confirmed).' : brainOptions.length > 1 ? 'Picked for you: installed on this PC (sign-in not confirmed; switch below in one click).' : 'Only brain found on this PC (sign-in not confirmed).';
    step('brain', 'ready', `${named(cur)} is the brain — ${subUsage(cur)}.`);
  } else if (cur !== 'claude' && confirmed('claude')) {
    chosenBrainId = 'claude';
    brainReason = 'Picked for you: confirmed signed in on this PC.';
    patch.talk.brain = { runtime: 'claude' };
    step('brain', 'set', `Use Claude Code as the brain (confirmed signed in) — ${subUsage('claude')}.`);
  } else if (cur !== 'codex' && confirmed('codex')) {
    chosenBrainId = 'codex';
    brainReason = 'Picked for you: confirmed signed in on this PC.';
    patch.talk.brain = { runtime: 'codex' };
    step('brain', 'set', `Use Codex as the brain (confirmed signed in) — ${subUsage('codex')}.`);
  } else if (cur !== 'codex' && usable('codex')) {
    chosenBrainId = 'codex';
    brainReason = brainOptions.length > 1 ? 'Picked for you: installed on this PC (sign-in not confirmed; switch below in one click).' : 'Only brain found on this PC (sign-in not confirmed).';
    patch.talk.brain = { runtime: 'codex' };
    step('brain', 'set', `Use Codex as the brain — ${subUsage('codex')}.`);
  } else if (cur !== 'claude' && usable('claude')) {
    chosenBrainId = 'claude';
    brainReason = brainOptions.length > 1 ? 'Picked for you: installed on this PC (sign-in not confirmed; switch below in one click).' : 'Only brain found on this PC (sign-in not confirmed).';
    patch.talk.brain = { runtime: 'claude' };
    step('brain', 'set', `Use Claude Code as the brain — ${subUsage('claude')}.`);
  } else if (local) {
    useLocal('Picked for you: running on this PC with no cloud subscription.');
  } else {
    noBrain();
  }

  const chosenBrainOpt = chosenBrainId ? brainOptions.find((o) => o.id === chosenBrainId) : undefined;
  const brainChoice: VoiceSetupBrainChoice | undefined = brainOptions.length > 0
    ? {
        chosen: chosenBrainOpt?.id ?? null,
        chosenName: chosenBrainOpt?.name ?? 'None selected',
        reason: brainUnavailableBlocked ?? (chosenBrainOpt ? brainReason : 'Your saved local model server is not running. Pick a ready brain below or start it in Local models.'),
        usageNote: chosenBrainOpt?.usageNote ?? 'Pick a brain below to see which subscription or local model calls use.',
        options: brainOptions,
      }
    : undefined;

  // calls on the talk path
  if (i.path === 'talk') step('path', 'ready', 'Calls use the talk path.');
  else { patch.talk.path = 'talk'; step('path', 'set', `Use the talk path for calls${downloads.length ? ' once the downloads are in place' : ''}. You can switch back to GPT-Live in the Voice panel.`); }

  // what is downloaded, the room for it (V6: explain download + unpack room + spare), and how long it takes
  const downloadBytes = downloads.reduce((n, d) => n + d.bytes, 0);
  let space: VoiceSetupPlan['space'];
  if (downloads.length) {
    const kokoroUnpack = engine === 'kokoro' ? room.package : 0;
    const unpackRoom = (room.program + room.asr + kokoroUnpack) * UNPACK_FACTOR;
    const needBytes = (room.package - kokoroUnpack) + room.vad + room.voice + (room.program + room.asr + kokoroUnpack) * (1 + UNPACK_FACTOR) + SETUP_MARGIN_BYTES;
    const freeBytes = i.space?.freeBytes ?? null;
    const detail = `${setupSize(downloadBytes)} download${unpackRoom ? ` + ${setupSize(unpackRoom)} unpack room` : ''} + ${setupSize(SETUP_MARGIN_BYTES)} spare`;
    space = { drive: i.space?.drive ?? (/^[A-Za-z]:/.exec(i.folder)?.[0]?.toUpperCase() ?? 'the drive'), needBytes, freeBytes, enough: freeBytes === null ? null : freeBytes >= needBytes, detail };
  }
  const howLong = downloadBytes >= 1e9
    ? `Downloads ${setupSize(downloadBytes)} (roughly ${Math.max(1, Math.round((downloadBytes * 8) / (100e6 * 60)))} minutes at 100 Mbps; stops and resumes cleanly). ${engine === 'speechcpp' ? 'First voice load takes up to a few minutes from disk (~22 GB on the card).' : 'First voice load takes about 10 seconds, or up to a minute after a PC restart.'}`
    : downloadBytes > 0
      ? (engine === 'kokoro'
          ? `Downloads ${setupSize(downloadBytes)} (under a minute on a typical connection). Kokoro-82M and hearing models load in 1–2 seconds on the CPU with no background speech server. ${KOKORO_UNTRIED_NOTE}`
          : `Downloads ${setupSize(downloadBytes)} (under a minute on a typical connection). Hearing models load in 1–2 seconds on the CPU.`)
      : engine === 'kokoro'
        ? `Kokoro-82M loads in 1–2 seconds on your processor (CPU) with no background speech server. ${KOKORO_UNTRIED_NOTE}`
        : engine === 'audiocpp'
          ? 'First voice load takes about 10 seconds, or up to a minute after a PC restart.'
          : engine === 'speechcpp' && !ownRun
            ? 'First voice load takes up to a few minutes from disk (~22 GB on the card).'
            : undefined;

  const missing = steps.filter((s) => s.state === 'missing');
  const work = steps.some((s) => s.state === 'set' || s.state === 'download');
  // A5: a working speech.cpp/audio.cpp setup missing ONLY a chosen voice can still start calls right now.
  // Say so plainly so nobody reads a working setup as broken while keeping "no voice" out of the fully ready state.
  const speakerStep = steps.find((s) => s.id === 'speaker');
  const onlyMissingVoice = (effectiveKept === 'speechcpp' || effectiveKept === 'audiocpp')
    && !!speakerStep && speakerStep.state !== 'ready'
    && steps.filter((s) => s.id !== 'speaker').every((s) => s.state === 'ready');
  const callsReadyNote = onlyMissingVoice
    ? 'Your voice setup already works and calls can start now. Choosing one voice below is the only step left so Drama 3 stays in the same voice for every sentence.'
    : undefined;
  // V7: a missing voice is blocking too — "the model picks a voice" is never a ready state
  const blocking = missing;
  if (!work && !blocking.length) step('call', 'ready', 'Everything a call needs is in place. Start a call with the voice button.', { action: 'start-call' });
  else if (onlyMissingVoice) step('call', 'ready', 'Calls already work and can start now. Choosing one voice above keeps every sentence in the same voice.', { action: 'start-call' });
  else step('call', 'missing', blocking.length ? `A call can start once ${listed(blocking.map((s) => IN_A_SENTENCE[s.id] ?? s.title.toLowerCase()))} ${blocking.length === 1 ? 'is' : 'are'} in place.` : 'Click Set up voice, then start a call with the voice button.', blocking.length ? {} : { action: 'start-call' });

  const busy = i.paused ? `${i.paused.replace(/\s+$/, '')} Set up voice can run once Lattice Aspect is resumed.` : i.downloading ? 'Set up voice is downloading. It carries on in the background. Cancel stops it and keeps what was downloaded.' : undefined;
  const short = space?.enough === false ? `There is not enough free space on ${space.drive} for the download: it needs ${setupSize(space.needBytes)} and has ${setupSize(space.freeBytes!)}. Use Browse to choose a folder on a drive with more room.` : undefined;
  const blocked = busy ?? brainUnavailableBlocked ?? short;
  const state: VoiceSetupPlan['state'] = !work && !blocking.length ? 'ready' : work ? 'offer' : 'none';
  return {
    state, engine: { id: effectiveKept ?? engine, why, ...(engine ? { needs: SPEECH_NEEDS[engine], licence: engine === 'kokoro' ? KOKORO_LICENCE : DRAMA3_LICENCE } : {}), ...(engineWarning ? { warning: engineWarning } : {}), ...(other ? { other } : {}), ...(otherSays ? { otherSays } : {}) },
    ...(card ? { card } : {}), ...(voiceChoice ? { voice: voiceChoice } : {}), ...(brainChoice ? { brain: brainChoice } : {}), ...(talkModuleNote ? { talkModuleNote } : {}), ...(switchNote ? { switchNote } : {}), ...(callsReadyNote ? { callsReadyNote } : {}), ...(foundSummary ? { foundSummary } : {}), ...(fallbackNote ? { fallbackNote } : {}), ...(howLong ? { howLong } : {}),
    steps, patch, downloads, downloadBytes, ...(space ? { space } : {}), ...(blocked ? { blocked } : {}),
  };
}

/** What GET /api/voice/setup answers: the plan, the scan's notes, the download under way or the last one, and where
 * downloads go. */
export interface VoiceSetupReport {
  plan: VoiceSetupPlan;
  folder: string;
  /** True when download folder is isolated (e.g. trial copy with AGENTIC_OS_VOICE_SETUP_ROOTS=none or AGENTIC_OS_VOICE_SETUP_DIR). */
  isolatedFolder?: boolean;
  notes: string[];
  run: VoiceSetupRunView | null;
  /** A folder the owner named that was not used, and why. */
  folderProblem?: string;
}

export type VoiceSetupRunState = 'running' | 'done' | 'failed' | 'cancelled' | 'stopped';
export const setupRunActive = (r?: VoiceSetupRunView | null): boolean => !!r && r.state === 'running';

/** A download the press started: each file with its progress, role, chip, and one sentence when it ends. */
export interface VoiceSetupRunView {
  id: string;
  state: VoiceSetupRunState;
  steps: Array<{ id: SetupDownloadId; name: string; role?: string; runsOn?: string; state: 'waiting' | 'running' | 'done' | 'failed' | 'stopped'; detail?: string; progress?: { doneBytes: number; totalBytes: number | null } }>;
  /** Plain notice shown while switching away from a working engine: calls keep using the current engine until downloads finish (A1). */
  deferNotice?: string;
  detail?: string;
  startedAt: string;
  endedAt?: string;
}
