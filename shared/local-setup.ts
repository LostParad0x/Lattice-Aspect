import { DEFAULT_MARGIN_BYTES, DEFAULT_SLOTS, DESKTOP_FALLBACK_BYTES, MEASURED_HOLD_TOLERANCE_BYTES, TIGHT_WORDS, assumedDesktopFor, displayReserveFor, estimateFit, fitCards, gib, type FitAnswer, type FitCard, type GpuFact, type HardwareProfile } from './local-hardware.js';
import type { DetectionReport } from './local-backends.js';
import { RUN_MATCH_RANK, bestRunFor, heldRuns, measuredRuns, runHeadline, runWindow, windowRank, type BestRun, type CatalogModel, type CatalogProfile, type CatalogReport, type EngineRoute, type FlashAttention, type Judged, type MeasuredRun, type Placed } from './local-catalog.js';
import { calibrationVerdictFor, formatHoldWords, isRecurrentArch, planFlashAttention, spillAppliesAt, type CalibrationLoadMode, type FlashAttentionPlan } from './local-calibration-runs.js';
import { installActive, installLabel, routeWord, type EnginesReport } from './local-engines.js';
import { archOf, downloadActive, modelFit, recordAllows, setActive, type GgufFacts, type LibraryModel, type LibraryReport, type ModelFit } from './local-models.js';
import { aliasFor, buildCommand, profileEndpointId, settingsFromCatalog, type LaunchProfileInput, type LlamaCapabilities, type LlamaDevice, type ProfileView, type ProfilesReport } from './local-profiles.js';
import { catalogSet } from './local-hub.js';

/**
 * Set up a local model (cockpit plan C7, 2026-11-22; docs/LOCAL-MODELS.md §19): the newcomer's walk through the four tabs
 * of Local models, worked out again from real state every time it is drawn. Nothing about the walk is stored, so
 * it can be left and resumed, and it is right whether a thing was done in the walk or on a tab.
 *
 * Five steps, in order: This PC (a hardware reading), An engine (a usable llama.cpp server), A model (a GGUF file in the
 * library, and which one the server runs), A server (a launch profile for that model with a usable engine, running), An
 * agent (never claimed done: the walk cannot know your intent). Each is done, next (the one to do now), waiting (something
 * runs: a read, an install, a download, a start) or later (an earlier step is not done yet).
 *
 * Starter models (2026-11-22; docs/LOCAL-MODELS.md §21): step 3 offers the catalog's suggestions for this PC
 * (catalogSuggestions, the same list the Models tab shows), and step 4 takes its speculative setting from a catalog profile
 * measured for the model when the library's file is a catalog model's (catalogProfileFor).
 *
 * The window (2026-11-22; the owner that day: "Most users are not going to want a local LLM at 32k context"): step 4, the
 * suggestions and the one-click setup all start at the largest window that fits the card with every layer on it
 * (windowLadder: 32,768 · 65,536 · 131,072 · 262,144 up to the model's own maximum, each measured or estimated); a catalog
 * profile's measured window is offered and marked, never forced.
 *
 * Pure: it reads the reports the tabs already load and answers what to show. It chooses no repository, file, folder or
 * download, and it presses nothing: every action in the walk is a button the owner presses, through a call a tab already
 * makes.
 *
 * Since the one-click setup (2026-11-22; local-oneclick.ts, docs/LOCAL-MODELS.md §23) the walk is the advanced path, under
 * the panel's Advanced door. The one-click setup is the part that chooses: it reuses this file's choices of engine
 * (engineChoices), card (chooseCard), window, MTP and projector (serverDraft), and suggestions (catalogSuggestions), and
 * runs the tabs' own calls in order after one press. Nothing here changed meaning for it.
 */

export type SetupStepId = 'pc' | 'engine' | 'model' | 'server' | 'agent';
export type SetupStepState = 'done' | 'next' | 'waiting' | 'later';
export interface SetupStep { id: SetupStepId; title: string; state: SetupStepState; /** One plain sentence: where it stands and what to press. */ says: string }

export const SETUP_TITLES: Readonly<Record<SetupStepId, string>> = Object.freeze({ pc: 'This PC', engine: 'An engine', model: 'A model', server: 'A server', agent: 'An agent' });

/** What the walk reads: the reports the tabs load (undefined while one is being read, null when it could not be), the
 * owner's own pick of a model, and, for the chosen engine's program, what the build said of itself when it was read. */
export interface SetupState {
  hardware?: HardwareProfile | null;
  hardwareError?: string;
  engines?: EnginesReport | null;
  detection?: DetectionReport | null;
  library?: LibraryReport | null;
  profiles?: ProfilesReport | null;
  catalog?: CatalogReport | null;
  /** The library model id the owner picked in step 3. */
  chosenModel?: string;
  /** The chosen engine's own --help, once read (C2's capabilities read). */
  capabilities?: LlamaCapabilities;
  /** P3 (2026-11-24): the flash-attention decision a plan already judged its window with (the one-press run carries it).
   * When given, serverDraft judges and launches with it instead of deciding again from a later read; only a build read
   * that cannot take --flash-attn values overrules it (it cannot be passed then). */
  plannedFlashAttention?: FlashAttentionPlan;
  /** The chosen engine's own --list-devices, once the owner pressed Discover devices. */
  devices?: LlamaDevice[];
  /** The card the owner chose (2026-11-23, the one-press card's card choice): the hardware reading's card id. The server is
   * set up on it when the model's weights fit it; else the usual choice stands. */
  card?: string;
}

/**
 * A card's name in a few words, for a small control (2026-11-23): the maker's words in front left out ("NVIDIA GeForce RTX
 * 4080 SUPER" is "RTX 4080 SUPER", "AMD Radeon AI PRO R9700" is "Radeon AI PRO R9700").
 */
export function shortCardName(name: string): string {
  const s = name.replace(/\((R|TM)\)/gi, '').replace(/^\s*(NVIDIA|AMD|Intel|ATI)\s+/i, '').replace(/^GeForce\s+/i, '').replace(/\s+/g, ' ').trim();
  return s || name;
}

/**
 * The card the owner named (2026-11-23), among the cards that count: by the reading's id, else by its name or a few words of
 * it ("RTX 4080 SUPER", "R9700"), as an agent or the voice says it. undefined when none, or more than one, matches.
 */
export function resolveCard(hw: HardwareProfile | null | undefined, asked: string | undefined): FitCard | undefined {
  if (!hw || !asked?.trim()) return undefined;
  const cards = countedCards(hw), a = asked.trim().toLowerCase();
  const byId = cards.find((c) => c.id.toLowerCase() === a);
  if (byId) return byId;
  const exact = cards.filter((c) => c.name.toLowerCase() === a || shortCardName(c.name).toLowerCase() === a);
  if (exact.length === 1) return exact[0];
  const part = cards.filter((c) => c.name.toLowerCase().includes(a));
  return part.length === 1 ? part[0] : undefined;
}

/** The reading with only one card in it (2026-11-23, the card choice): every judgement made on it (the model's fit, its
 * windows, which measured run is "this card's") is then made for that card. The reading itself is not changed. */
export function pinCard(hw: HardwareProfile, id: string): HardwareProfile {
  return { ...hw, gpus: hw.gpus.filter((g) => g.id === id) };
}

/** A llama.cpp server program the walk can use: a build Lattice Aspect installed, or one detection found. */
export interface EngineChoice { program: string; label: string; source: 'installed' | 'detected'; route?: EngineRoute }

/** A library model the walk lists in step 3, with its fit at the walk's window. */
export interface ModelPick { model: LibraryModel; name: string; fit: ModelFit; fitsCard: boolean }

/**
 * A catalog model suggested for this PC (starter models, 2026-11-22): fetchable, with a profile whose hardware verdict
 * applies, and fitting a card by its size; with the profile it is suggested on, that profile's headline run for this PC
 * (bestRunFor) and its window. The Models tab and step 3 show the same list.
 */
export interface CatalogSuggestion {
  model: Placed<CatalogModel>;
  bytes: number;
  fit: ModelFit;
  /** The profile its headline run is from: of the model's profiles that apply, the one with the best run for this PC at
   * the window it will use (2026-11-22). Its settings other than the window come with the setup. */
  profile: Judged<CatalogProfile>;
  best: BestRun | null;
  /** The window it would be set up at here: the longest that fits the card it goes on with every layer on it (the
   * ladder's default); with no hardware reading, its profile's window. */
  window?: number;
  /** Whether that window is known to fit (measured or estimated); false when nothing on the ladder is known to. */
  windowFits?: boolean;
  /** The windows on the card it goes on (windowLadder), the card's name, and the model's own maximum. */
  ladder: WindowLadder;
  card?: string;
  /** Its model file is already in the library (2026-11-23): that file's path. The list then says it is here, not its
   * download size. */
  here?: string;
  /** The flash-attention decision its ladder was judged with (planFlashAttention), carried into the launch (P3). */
  flashAttention: FlashAttentionPlan;
  /** What Lattice Aspect's own servers hold on the card it goes on, in one sentence (heldWords), when one runs there. */
  loaded?: string;
}
/** The suggestions, at most SUGGEST_MAX, largest first; how many more models the catalog holds; whether the PC was read. */
export interface CatalogSuggestions { list: CatalogSuggestion[]; more: number; read: boolean }
export const SUGGEST_MAX = 5;

/**
 * A window that can be set, with what it needs on the card it is set for (2026-11-22, the window choice; the owner that
 * day: "Most users are not going to want a local LLM at 32k context"). fits: with every layer on the card, measured there
 * or estimated to. known: whether that is known at all (not when the context's memory is unknown and only the weights are
 * shown to fit).
 */
export interface WindowChoice {
  tokens: number;
  fit: FitAnswer;
  fits: boolean;
  known: boolean;
  /** How what it needs is known (2026-11-22): measured: a run at this very window, on any card, gave the memory (or a run
   * at it held on this card). between: on the straight line between two windows measured either side of it. estimate:
   * from measured windows all on one side of it, one run scaled, or the file's header. unknown: the context's memory could
   * not be worked out. */
  basis: 'measured' | 'between' | 'estimate' | 'unknown';
  /** What it needs on the card, the weights and the context, when the context's memory is known. */
  needBytes: number | null;
  /** 32,768 or under: said as short. */
  short: boolean;
  /** The model's own maximum, offered where it is not on the ladder. */
  own: boolean;
  /** A catalog profile measured at exactly this window: its name, and whether that run was on this card (a run that spilled
   * never counts). Offered and marked, never forced. */
  measured?: { profile: string; here: boolean };
  /** A run on this very card at this window or a shorter one went over its memory (2026-11-22): that window, the profile
   * the run is on, and its speed then. The window does not fit here, whatever its need works out at. */
  spilled?: { tokens: number; profile: string; tokPerSec?: number };
  /** Flash attention flag required by a matching calibration hold (L14: lets launch drafting emit --flash-attn on). */
  requiresFlashAttention?: FlashAttention;
  /** "Tight, may spill" (TIGHT_LABEL, local-hardware.ts): it fits by the estimate on the reserve case with less than
   * 0.5 GiB to spare. Offered for the person to choose; never the window chosen by default. */
  tight?: true;
}

/** The windows for a model on a card, the one set by default, and the model's own maximum (where it came from). */
export interface WindowLadder {
  /** Largest first. */
  options: WindowChoice[];
  /** The largest that fits with every layer on the card; else, when none is known to fit, the smallest. */
  chosen: number;
  fits: boolean;
  /** True when no window fits plainly and the smallest fallback is itself "tight, may spill" (D1, 2026-11-24): callers
   * must leave the window unset and ask the person to choose rather than presetting the tight window. */
  needsChoice?: true;
  /** header: the file's GGUF header (the file is in the library). catalog: the catalog model's contextTokens. null: not
   * known, so the ladder stops at 262,144 and the run reads it once the file is there. */
  max: { tokens: number; from: 'header' | 'catalog' } | null;
  /** How the default was chosen, in one sentence. */
  note: string;
}

/** A model's windows on one card: the card's name, the windows largest first, the one set by default (undefined when
 * only a tight window fits and the person must choose) and why. */
export interface DeviceWindows { card?: string; windows: WindowChoice[]; contextTokens?: number; windowNeedsChoice?: true; windowNote: string }

/** Step 4's short form, filled from what is already true. Every figure is a starting value the owner can change. */
export interface ServerDraft {
  name: string;
  port: number;
  /** The device (--device) when the build's own device list was read and a card was chosen from it. */
  devices?: string;
  /** The card the window is estimated on (its name), or undefined when no card counts. */
  card?: string;
  cardNote: string;
  windows: WindowChoice[];
  /** Undefined when no window fits plainly and only a tight window fits (windowNeedsChoice: true, D1). */
  contextTokens?: number;
  windowNeedsChoice?: true;
  windowNote: string;
  /** The windows judged on each card the build lists, by its device id (2026-11-23): the form shows the ones for the device
   * picked in it, so the list and the fit line follow the card chosen there. */
  byDevice?: Record<string, DeviceWindows>;
  /** on: whether the form starts with MTP ticked (offered, and the catalog's profile uses it when one gave the defaults). */
  mtp: { offered: boolean; why: string; on: boolean };
  /** Plain-English note when the build's help is unread or lacks --flash-attn values, explaining what the build will do (P3). */
  flashAttentionNote?: string;
  /** Starter models: the catalog profile whose window and speculative setting are the defaults, when the model is a
   * catalog model's file (by name and size) with a measured profile that applies. */
  fromCatalog?: { profile: string; note: string };
  projector?: string;
  projectorNote: string;
  input: LaunchProfileInput;
  command?: string;
  commandProblem?: string;
}

export interface SetupPlan {
  steps: SetupStep[];
  /** The one step to show open: the first next or waiting step. */
  current: SetupStepId | null;
  engine: EngineChoice | null;
  /** The other usable engines, named in a faint line. */
  otherEngines: EngineChoice[];
  /** Why the walk uses that engine (or suggests the Vulkan build), in one line for step 1. */
  engineWhy: string;
  /** GGUF models in the library, each with its fit; those that fit a card first. */
  models: ModelPick[];
  model: LibraryModel | null;
  /** Step 3's suggestions from the catalog (catalogSuggestions), the same the Models tab shows. */
  catalogModels: CatalogSuggestion[];
  catalogMore: number;
  profile: ProfileView | null;
  draft: ServerDraft | null;
  /** For the strip above the tabs: the server and model once steps 1 to 3 are done and a profile exists. */
  summary: { server: string; model: string; running: boolean } | null;
}

/** The windows the walk's step 4 offers under the ladder, for a card too small for 32,768 (the smallest is the fit's
 * probe for "the weights fit"). */
export const SETUP_WINDOWS: readonly number[] = Object.freeze([4096, 8192, 16384]);
/** The fixed ladder of windows the one-click card offers, and the walk and the launch profile form start from
 * (2026-11-22), each up to the model's own maximum, which joins them when it is not one of them. */
export const WINDOW_LADDER: readonly number[] = Object.freeze([32768, 65536, 131072, 262144]);
/** A window this size or under is short, and is said so. */
export const SHORT_WINDOW = 32768;
export const SHORT_WINDOW_WORDS = 'short: fine for a chat, too small for long work';
/** The margin kept beside a window's need when it was measured on this very card, or lies between two windows measured on
 * it (2026-11-22): the figure is this card's own and already holds llama.cpp's buffers, so the margin only covers drift
 * (the desktop's share moving, another program). A need carried over from another card, or estimated, keeps llama.cpp's
 * own 1 GiB (DEFAULT_MARGIN_BYTES). */
export const MEASURED_MARGIN_BYTES = 0.5 * 1024 ** 3;
/** A card's free memory not read: 3.0 GiB fallback unless the card is known to be headless (`drivesDisplay === false`).
 * When free memory is read, what is read is used directly. */
export const DESKTOP_ASSUMED_BYTES = DESKTOP_FALLBACK_BYTES;
/** Every layer on the card (-ngl): llama.cpp takes a number larger than the model has. */
export const ALL_LAYERS = 999;
/** The window the walk's model list estimates at (the library's own default). */
const LIST_WINDOW = 8192;
/** The catalog's Vulkan build: the engine the walk suggests when none is on this PC (plan, gate G2). */
export const SUGGESTED_ENGINE = 'llama-cpp-vulkan';

const tokens = (n: number) => n.toLocaleString('en-US');
/** A file's size: whole MiB under 1 GiB (a small model would read "0.0 GiB"), GiB above. */
const sizeText = (n: number) => (n < 1024 ** 3 ? `${Math.max(1, Math.round(n / 1024 ** 2)).toLocaleString('en-US')} MiB` : gib(n));
const same = (a: string | undefined, b: string | undefined) => !!a && !!b && a.toLowerCase() === b.toLowerCase();
const dirOf = (p: string) => p.slice(0, Math.max(p.lastIndexOf('\\'), p.lastIndexOf('/')));
const isServerProgram = (p: string) => /^([A-Za-z]:[\\/]|\\\\|\/)/.test(p) && /[\\/]llama-server(\.exe)?$/i.test(p);

/** A model's name for people: its header's own name, else its file name. */
export const modelName = (m: LibraryModel): string => m.header?.facts?.name ?? m.fileName;

/** The cards that count (a real card with a known memory figure), as the fit takes them. */
export function countedCards(hw: HardwareProfile): FitCard[] {
  return fitCards(hw).filter((c) => c.integrated !== true && (c.freeBytes ?? c.totalBytes ?? 0) > 0);
}

/** "AMD Radeon AI PRO R9700 · 31.7 GiB, 31.7 GiB free; …; RAM 6.0 GiB free of 61.5 GiB" */
export function hardwareLine(hw: HardwareProfile): string {
  const cards = countedCards(hw).map((c) => `${c.name} · ${c.totalBytes !== null ? gib(c.totalBytes) : 'size unknown'}${c.freeBytes !== null ? `, ${gib(c.freeBytes)} free` : ''}`);
  const ram = hw.memory.totalBytes.value !== null ? `RAM ${hw.memory.freeBytes.value !== null ? `${gib(hw.memory.freeBytes.value)} free of ` : ''}${gib(hw.memory.totalBytes.value)}` : 'RAM unknown';
  return [cards.length ? cards.join('; ') : 'No graphics card with a known amount of memory', ram].join('; ');
}

/**
 * The llama.cpp servers on this PC the walk can use, in the order it prefers them: builds Lattice Aspect installed whose
 * engine applies to this PC's hardware (the Vulkan build first: it ran an AMD card with nothing else installed and runs
 * NVIDIA and Intel cards, plan gate G2; then the newest), then programs detection found that are not one of those.
 */
export function engineChoices(engines: EnginesReport | null | undefined, detection: DetectionReport | null | undefined): EngineChoice[] {
  const installed: Array<EngineChoice & { at: string }> = [];
  for (const e of engines?.engines ?? []) {
    if (e.kind !== 'llama-cpp' || e.verdict.applies !== true) continue;
    for (const i of e.installs) if (isServerProgram(i.binary)) installed.push({ program: i.binary, label: installLabel(i), source: 'installed', route: i.route, at: i.installedAt });
  }
  installed.sort((a, b) => Number(b.route === 'vulkan') - Number(a.route === 'vulkan') || b.at.localeCompare(a.at));
  const row = detection?.backends.find((b) => b.kind === 'llama-cpp');
  const managed = new Set([...(row?.managed ?? []).map((m) => m.path.toLowerCase()), ...installed.map((i) => i.program.toLowerCase())]);
  const detected = [...new Set((row?.where ?? []).filter(isServerProgram))].filter((p) => !managed.has(p.toLowerCase())).map((p): EngineChoice => ({ program: p, label: `llama.cpp server found at ${p}`, source: 'detected' }));
  return [...installed.map(({ at: _at, ...c }) => c), ...detected];
}

/** Why the walk uses the engine it does, or suggests the Vulkan build. */
function engineWhyOf(engine: EngineChoice | null): string {
  if (!engine) return 'No llama.cpp server is on this PC yet, so the walk suggests the Vulkan build: it runs AMD, NVIDIA and Intel cards with nothing else installed.';
  if (engine.source === 'installed') return `The walk uses ${engine.label}${engine.route === 'vulkan' ? ': the Vulkan build runs AMD, NVIDIA and Intel cards with nothing else installed.' : `: it is the build Lattice Aspect installed that applies to this PC${engine.route ? ` (${routeWord(engine.route)})` : ''}.`}`;
  return `The walk uses the llama.cpp server found at ${engine.program}: no build Lattice Aspect installed applies to this PC.`;
}

/** A library model's fit at a window (the library's own words), passing verified single-file SHA-256 and planned flash attention (P2/P3). */
function fitOf(m: LibraryModel, hw: HardwareProfile | null | undefined, window = LIST_WINDOW, opts: { capabilities?: LlamaCapabilities | null; flashAttention?: FlashAttention } = {}): ModelFit {
  const f = m.header?.facts;
  const singleSha = !(m.parts.expected && m.parts.expected > 1) && m.record?.verified && m.record.holds ? m.record.sha256 : null;
  const fa = opts.flashAttention ?? planFlashAttention({ capabilities: opts.capabilities }).value;
  return modelFit(
    { bytes: m.bytes, sha256: singleSha, parameters: f?.parameters ?? null, quantization: f?.quantization ?? null, architecture: f?.architecture ?? null, hybrid: f?.hybrid ?? null, arch: archOf(f), contextLength: f?.contextLength ?? null },
    hw,
    { contextTokens: window, ...(fa ? { flashAttention: fa } : {}) },
  );
}

/** The GGUF models in the library a server can run: complete model files (no projector, no adapter, no missing part). */
export function ggufModels(library: LibraryReport | null | undefined): LibraryModel[] {
  return (library?.models ?? []).filter((m) => m.format === 'gguf' && m.role === 'model' && !(m.parts.expected && m.parts.found < m.parts.expected));
}

/** The llama.cpp launch profiles that run a model with one of the usable engines. */
function profilesFor(model: LibraryModel, profiles: ProfilesReport | null | undefined, engines: EngineChoice[]): ProfileView[] {
  return (profiles?.profiles ?? []).filter((v) => v.profile.backend === 'llama-cpp' && same(v.profile.model, model.path) && engines.some((e) => same(e.program, v.profile.executable)));
}
const live = (v: ProfileView) => v.state === 'running' || v.state === 'linked';

/**
 * The model the walk works with: the owner's pick; else the model a running server of a usable engine already runs; else
 * the one model any such profile names; else the only model that fits a card. Never more than that by itself.
 */
function chooseModel(models: ModelPick[], s: SetupState, engines: EngineChoice[]): LibraryModel | null {
  const all = models.map((p) => p.model);
  const picked = all.find((m) => m.id === s.chosenModel);
  if (picked) return picked;
  const running = all.filter((m) => profilesFor(m, s.profiles, engines).some(live));
  if (running.length === 1) return running[0]!;
  const named = all.filter((m) => profilesFor(m, s.profiles, engines).length);
  if (named.length === 1) return named[0]!;
  const fitting = models.filter((p) => p.fitsCard);
  return fitting.length === 1 ? fitting[0]!.model : null;
}

/** The profile step 4 counts: for the model, with a usable engine; a running one first, then the walk's engine's. */
function chooseProfile(model: LibraryModel, s: SetupState, engines: EngineChoice[], engine: EngineChoice | null): ProfileView | null {
  const list = profilesFor(model, s.profiles, engines);
  return list.find(live) ?? list.find((v) => same(v.profile.executable, engine?.program)) ?? list[0] ?? null;
}

/** The first port from the backend's default up that no launch profile uses and detection did not find answering. */
export function freePort(profiles: ProfilesReport | null | undefined, detection: DetectionReport | null | undefined): number {
  const start = profiles?.backends.find((b) => b.kind === 'llama-cpp')?.defaultPort ?? 8080;
  const taken = new Set<number>([...(profiles?.profiles ?? []).map((v) => v.profile.port), ...(detection?.backends ?? []).flatMap((b) => b.ports.map((p) => p.port))]);
  for (let p = start; p < start + 200 && p <= 65535; p++) if (!taken.has(p)) return p;
  return start;
}

/** Does the file say it holds an MTP head: its name, or its header's nextn_predict_layers. */
export const holdsMtp = (m: LibraryModel): boolean => /(^|[-_.\s])mtp([-_.\s]|$)/i.test(m.fileName) || (m.header?.facts?.mtpLayers ?? 0) > 0;

/**
 * The card a server is set up for: from the build's own device list when it was read (matched to the hardware reading by
 * name, integrated graphics left out), the one with the most free memory that the model's weights fit; without that list,
 * the card the hardware reading says has the most room for them, and the device is left to the build. The one-click setup
 * (local-oneclick.ts) asks it too, before a file exists, with no header: the weights' size alone then decides.
 */
export function chooseCard(model: Pick<LibraryModel, 'header'>, bytes: number, hw: HardwareProfile | null | undefined, devices: LlamaDevice[] | undefined, prefer?: string): { card?: FitCard; device?: LlamaDevice; note: string } {
  const cards = hw ? countedCards(hw) : [];
  const weightsFit = (c: FitCard) => ['fits', 'weights-fit'].includes(estimateFit({ fileBytes: bytes, contextTokens: SETUP_WINDOWS[0]!, arch: archOf(model.header?.facts) }, [c]).verdict);
  const roomOf = (c: FitCard) => Math.max(0, (c.freeBytes ?? (c.totalBytes !== null ? Math.max(0, c.totalBytes - assumedDesktopFor(c)) : 0)) - displayReserveFor(c));
  // the card the owner chose (2026-11-23): used when the weights fit it, found in the build's own device list by its name
  const wanted = prefer ? cards.find((c) => c.id === prefer) : undefined;
  if (wanted && weightsFit(wanted)) {
    const device = devices?.find((d) => cardByName([wanted], d.name));
    if (devices?.length && !device) return { card: wanted, note: `${wanted.name}, the card you chose, is not in the build's own device list, so the device is left to the build.` };
    return { card: wanted, ...(device ? { device } : {}), note: device ? `${device.id} · ${device.name}: the card you chose.` : `${wanted.name}: the card you chose. Discover devices finds it in the build's own device list.` };
  }
  if (devices?.length) {
    const all = hw ? fitCards(hw) : [];
    const options = devices.map((d) => {
      const hwCard = all.find((c) => c.name.toLowerCase() === d.name.toLowerCase()) ?? all.find((c) => d.name.toLowerCase().includes(c.name.toLowerCase()) || c.name.toLowerCase().includes(d.name.toLowerCase()));
      return { d, card: hwCard ?? { id: d.id, name: d.name, vendor: 'other' as const, totalBytes: d.totalMiB * 1024 ** 2, freeBytes: null, integrated: null } };
    }).filter((o) => o.card.integrated !== true);
    const fitting = options.filter((o) => weightsFit(o.card)).sort((a, b) => roomOf(b.card) - roomOf(a.card));
    const best = fitting[0];
    if (best) return { card: best.card, device: best.d, note: `${best.d.id} · ${best.d.name}: the card with the most free memory that the model fits.` };
    return { ...(options[0] ? { card: options[0].card } : {}), note: 'The model fits none of the cards the build lists, so the device is left to the build.' };
  }
  const fitting = cards.filter(weightsFit).sort((a, b) => roomOf(b) - roomOf(a));
  const best = fitting[0] ?? [...cards].sort((a, b) => roomOf(b) - roomOf(a))[0];
  return { ...(best ? { card: best } : {}), note: `Left to the build. Discover devices lists the build's own devices, and the walk then picks the card with the most free memory that the model fits.${best ? ` The window is estimated on ${best.name}.` : ''}` };
}

/** What windowLadder works from. */
export interface LadderInput {
  /** Every file that goes on the card: the model, and its projector when one goes with it. */
  bytes: number;
  /** The model file's header facts, when the file is in the library: its own maximum and its layer facts. */
  facts?: GgufFacts | null;
  /** The catalog model's own window (contextTokens), when the header does not give one. */
  catalogMax?: number;
  /** The model's catalog profiles: their measured runs give the memory at the windows they ran at (a run is a fact about
   * the model on its card, whether or not its profile's own card rule applies to this PC). */
  profiles?: ReadonlyArray<Judged<CatalogProfile>>;
  /** The card it goes on. */
  card?: FitCard;
  hw?: HardwareProfile | null;
  /** The walk's form and the launch profile form: also the windows under the ladder, and every window a catalog profile
   * was measured at. The one-click card offers the ladder alone. */
  wide?: boolean;
  /** Step down into SETUP_WINDOWS (16,384 / 8,192 / 4,096) whenever nothing on WINDOW_LADDER fits plainly, whether
   * tight or "no". One-click sets this so a shorter plain fit is offered instead of blocking; Hub search keeps its
   * 32,768 floor unless a window is tight. */
  stepDown?: boolean;
  kvCacheType?: string;
  /** Strict file identity (bytes + 64-hex SHA-256) for matching measured calibration runs (N1). */
  file?: { bytes?: number; sha256?: string };
  /** Target engine route for matching calibration runs (defaults to 'vulkan' when Vulkan is available or routes are unread). */
  backend?: EngineRoute;
  /** Flash attention setting for strict calibration-run matching (L14: unset/'auto' never counts as 'on'). */
  flashAttention?: FlashAttention;
  /** Micro-batch size for strict calibration-run matching (defaults to 512). */
  ubatch?: number;
  /** Optional load mode for strict calibration-run matching ('default' or 'none'; omitted reports unmatched in words, L15). */
  loadMode?: CalibrationLoadMode;
  /** Optional engine build string for strict calibration-run matching (omitted reports unmatched build in words). */
  build?: string;
  /** Parallel request slots (-np) for sliding-window KV scaling (N2) and recurrent slot matching (M5). Defaults to an
   * applicable catalog profile's concurrentRequests when provided, else DEFAULT_SLOTS (4). */
  slots?: number;
}

/** A measured run with its window and how near its card is to the one the window is for: 0 that card, 1 another card of
 * its make, 2 another card (or a run naming no card). */
interface RunAt { run: MeasuredRun; profile: Judged<CatalogProfile>; window: number; tier: 0 | 1 | 2 }

const GIB_BYTES = 1024 ** 3;

/** The measured runs of the model's profiles with a known window, each placed against the card. */
function runsAt(profiles: ReadonlyArray<Judged<CatalogProfile>> | undefined, card: FitCard | undefined, hw: HardwareProfile | null | undefined): RunAt[] {
  const g: GpuFact | undefined = card && hw ? hw.gpus.find((x) => x.id === card.id) : undefined;
  const out: RunAt[] = [];
  for (const profile of profiles ?? []) for (const run of measuredRuns(profile)) {
    const window = runWindow(run, profile);
    if (!window) continue;
    const here = !!g && !!run.card && run.card.vendor === g.vendor && !!g.deviceId && g.deviceId.toLowerCase() === run.card.deviceId;
    out.push({ run, profile, window, tier: here ? 0 : card && run.card?.vendor === card.vendor ? 1 : 2 });
  }
  return out;
}

const whereWords = (tier: 0 | 1 | 2, card: FitCard | undefined) => (tier === 0 ? `on this card${card ? ` (${card.name})` : ''}` : tier === 1 ? 'on another card of its make' : 'on another card');

/**
 * The windows a model can be set up at on a card (2026-11-22, the window choice), largest first, each with what it needs
 * there and whether it fits with every layer on the card. The ladder is 32,768 · 65,536 · 131,072 · 262,144 up to the
 * model's own maximum (its header's, else the catalog's), with that maximum added when it is not on the ladder; with no
 * maximum known the ladder stops at 262,144. wide adds the windows under it and every window a catalog profile was
 * measured at. Each window is judged by what it needs against what the card has (2026-11-22):
 *  - What it needs, in this order. measured: the memory a run of the model at that very window was measured to use, on any
 *    card (it belongs to the model, the window and the settings, not the card); of several, the least, since a larger
 *    figure holds other programs' use too (the 4080 SUPER's long-window figures are the whole card's). Only runs that held
 *    on their card, with a figure above the files' size, of the KV cache type asked (f16 when none is). A run at it that
 *    held on this card with no figure is measured too: it fits, since it ran there. between: no run at it, but runs either
 *    side of it: the straight line between the nearest two. estimate: runs on one side only, the line through the nearest
 *    two; one run, its memory beyond the files taken as growing in step with the window (an overstatement); else
 *    estimateFit's own KV arithmetic from the file's header. unknown: only the weights can be fitted.
 *  - What the card has: its free memory when the reading has it (the desktop's share already out of it), else its total
 *    with DESKTOP_ASSUMED_BYTES kept for the desktop. A window fits when its need and a margin are within that: 0.5 GiB when
 *    the need's figures were measured on this very card (MEASURED_MARGIN_BYTES), llama.cpp's own 1 GiB otherwise.
 *  - A run that spilled over this very card (matched by its PCI ids) is evidence, not a figure: that window and every
 *    longer one do not fit here (spilled), whatever their need works out at.
 * The default is the largest window that fits; when none is known to, the smallest. Nothing here reads a file or starts
 * anything.
 */
export function windowLadder(i: LadderInput): WindowLadder {
  const headerMax = i.facts?.contextLength ?? null;
  const max: WindowLadder['max'] = headerMax && headerMax > 0 ? { tokens: headerMax, from: 'header' } : i.catalogMax && i.catalogMax > 0 ? { tokens: i.catalogMax, from: 'catalog' } : null;
  const runs = runsAt(i.profiles, i.card, i.hw);
  const within = (w: number) => !max || w <= max.tokens;
  const base = [...(i.wide ? SETUP_WINDOWS : []), ...WINDOW_LADDER, ...(i.wide ? runs.map((r) => r.window) : [])].filter(within);
  const list = [...new Set([...base, ...(max ? [max.tokens] : [])])].sort((a, b) => b - a);
  const arch = archOf(i.facts);
  const cards = i.card ? [i.card] : [];
  // M2: Only infer catalog slot count from profiles that actually apply to this hardware (never a ruled-out profile).
  const catalogSlots = i.profiles?.filter((p) => p.verdict.applies !== false).map((p) => p.settings.concurrentRequests).find((n): n is number => typeof n === 'number' && n >= 1);
  const slots = Math.max(1, Math.floor(i.slots ?? catalogSlots ?? DEFAULT_SLOTS));
  const kv = { ...(i.kvCacheType ? { kvCacheType: i.kvCacheType } : {}), slots };
  // what the card has: its free memory, else its total with DESKTOP_ASSUMED_BYTES (3.0 GiB) kept beside the margin unless known headless
  const desktop = i.card ? assumedDesktopFor(i.card) : 0;
  const desktopLine = i.card?.drivesDisplay === true
    ? `Its free memory was not read, so ${gib(DESKTOP_ASSUMED_BYTES)} of its total is kept for the desktop as well as the margin (an assumption: the reading cannot tell how much the desktop uses).`
    : `Its free memory was not read, so ${gib(DESKTOP_ASSUMED_BYTES)} of its total is kept for the desktop as well as the margin (an assumption: the reading cannot tell which card drives a display).`;
  // what a window needs: at each window measured, the least any card's run that held used, of the KV cache type asked
  const kvAsked = (i.kvCacheType ?? 'f16').toLowerCase();
  const kvOf = (r: RunAt) => (r.profile.settings.kvCacheType ?? 'f16').toLowerCase();
  const hasRecurrent = isRecurrentArch(i.facts?.architecture, i.facts?.hybrid);
  const slotSensitive = !!(arch?.sliding || hasRecurrent);
  const points = new Map<number, RunAt>();
  for (const r of runs) {
    if (r.run.spilled || r.run.vramGiB === undefined || r.run.vramGiB * GIB_BYTES <= i.bytes || kvOf(r) !== kvAsked) continue;
    // M2/M5: For sliding-window or hybrid-recurrent models, a 1-slot measured profile figure does not speak for a >1-slot launch.
    if (slotSensitive && (r.profile.settings.concurrentRequests ?? 1) < slots) continue;
    const had = points.get(r.window);
    if (!had || r.run.vramGiB < had.run.vramGiB! || (r.run.vramGiB === had.run.vramGiB && r.tier < had.tier)) points.set(r.window, r);
  }
  const measuredAt = [...points.values()].sort((a, b) => a.window - b.window);
  const figure = (r: RunAt) => r.run.vramGiB! * GIB_BYTES;
  // here: every figure it comes from was measured on this very card, which keeps the smaller margin
  const needAt = (w: number): { bytes: number; basis: 'measured' | 'between' | 'estimate'; how: string; here: boolean } | undefined => {
    const at = points.get(w);
    if (at) return { bytes: figure(at), basis: 'measured', here: at.tier === 0, how: `as measured at this window ${whereWords(at.tier, i.card)} (${at.run.vramGiB} GiB in all, llama.cpp's own buffers included)` };
    const below = measuredAt.filter((r) => r.window < w).pop(), above = measuredAt.find((r) => r.window > w);
    if (below && above) {
      const bytes = figure(below) + (figure(above) - figure(below)) * (w - below.window) / (above.window - below.window);
      return { bytes, basis: 'between', here: below.tier === 0 && above.tier === 0, how: `on the straight line between the runs measured at ${tokens(below.window)} and ${tokens(above.window)} tokens (${below.run.vramGiB} and ${above.run.vramGiB} GiB in all)` };
    }
    const near = [...measuredAt].sort((a, b) => Math.abs(Math.log(a.window / w)) - Math.abs(Math.log(b.window / w)));
    const a = near[0], b = near[1];
    if (!a) return undefined;
    const slope = b ? (figure(b) - figure(a)) / (b.window - a.window) : 0;
    if (b && slope > 0) return { bytes: figure(a) + slope * (w - a.window), basis: 'estimate', here: false, how: `estimated on the straight line through the runs measured at ${tokens(a.window)} and ${tokens(b.window)} tokens (${a.run.vramGiB} and ${b.run.vramGiB} GiB in all)` };
    return { bytes: i.bytes + (figure(a) - i.bytes) * (w / a.window), basis: 'estimate', here: false, how: `estimated from the run measured at ${tokens(a.window)} tokens ${whereWords(a.tier, i.card)} (${a.run.vramGiB} GiB in all), its memory beyond the file taken as growing in step with the window` };
  };
  // N1/M1/M4/M5/L9/L14/L15: Strictly matched calibration query on this card (shared verdict helper).
  const currentFree = i.card?.freeBytes ?? null;
  const gpuFact = i.card && i.hw ? i.hw.gpus.find((x) => x.id === i.card!.id) : undefined;
  const backendAsked = i.backend ?? (i.hw?.routes.length && !i.hw.routes.some((r) => r.name === 'Vulkan' && r.state === 'available') ? 'own' : 'vulkan');
  const calQuery = i.card && i.file?.sha256
    ? {
      bytes: i.file.bytes ?? i.bytes,
      sha256: i.file.sha256,
      vendor: i.card.vendor,
      deviceId: gpuFact?.deviceId ?? null,
      backend: backendAsked,
      kvCacheType: kvAsked,
      ...(i.flashAttention !== undefined ? { flashAttention: i.flashAttention } : {}),
      ubatch: i.ubatch ?? 512,
      slots,
      hasSliding: !!arch?.sliding,
      hasRecurrent,
      ...(i.loadMode !== undefined ? { loadMode: i.loadMode } : {}),
      ...(i.build !== undefined ? { build: i.build } : {}),
    }
    : null;
  const hasCatalogProfiles = !!(i.profiles && i.profiles.length > 0);
  // N1/L9: A catalog spill with freeGiB blocks while currentFree < freeBytesAtRun + sharedDeltaBytes (or <= freeBytesAtRun
  // when sharedDeltaGiB is absent). Legacy catalog spills without freeGiB still apply unconditionally.
  type ActiveSpill = { window: number; label: string; tokPerSec?: number; fromCalibration?: boolean; line?: string; headline?: string };
  const catSpill: ActiveSpill | undefined = runs
    .filter((r) => r.run.spilled && r.tier === 0 && spillAppliesAt(currentFree, r.run.freeGiB !== undefined ? r.run.freeGiB * GIB_BYTES : null, r.run.sharedDeltaGiB !== undefined ? r.run.sharedDeltaGiB * GIB_BYTES : undefined))
    .sort((a, b) => a.window - b.window)
    .map((r): ActiveSpill => {
      const sp = runHeadline(r.run);
      return { window: r.window, label: r.profile.name, ...(sp?.what === 'decode' ? { tokPerSec: sp.tokPerSec } : {}) };
    })[0];
  let firstCalSpill: ActiveSpill | undefined;
  type CatalogHold = { label: string; freeBytesAtRun: number; vramGiB: number };
  const catalogHoldAt = (w: number): CatalogHold | undefined => {
    if (currentFree === null) return undefined;
    const eligible = runs
      .filter((r) => r.window === w && !r.run.spilled && r.tier === 0 && r.run.freeGiB !== undefined && kvOf(r) === kvAsked)
      .map((r) => ({ label: r.profile.name, freeBytesAtRun: r.run.freeGiB! * GIB_BYTES, vramGiB: r.run.vramGiB ?? Number((i.bytes / GIB_BYTES).toFixed(2)) }))
      .filter((h) => currentFree >= h.freeBytesAtRun - MEASURED_HOLD_TOLERANCE_BYTES);
    if (!eligible.length) return undefined;
    const atOrBelow = eligible.filter((h) => h.freeBytesAtRun <= currentFree).sort((a, b) => b.freeBytesAtRun - a.freeBytesAtRun);
    return atOrBelow[0] ?? eligible.sort((a, b) => a.freeBytesAtRun - b.freeBytesAtRun)[0];
  };
  const evalWindow = (w: number): WindowChoice => {
    const flags = { short: w <= SHORT_WINDOW, own: !!max && w === max.tokens && !WINDOW_LADDER.includes(w) };
    const held = runs.filter((r) => r.window === w && !r.run.spilled).sort((a, b) => a.tier - b.tier)[0];
    const marked = held ? { measured: { profile: held.profile.name, here: held.tier === 0 } } : {};
    const calVerdict = calQuery && i.card ? calibrationVerdictFor({ query: calQuery, window: w, currentFreeBytes: currentFree, cardName: i.card.name }) : { kind: 'none' as const };
    const over: ActiveSpill | undefined = catSpill && w >= catSpill.window
      ? catSpill
      : calVerdict.kind === 'spill'
        ? {
          window: calVerdict.run.window,
          label: `${calVerdict.run.id} (${calVerdict.run.build})`,
          ...(calVerdict.run.decodeTokPerSec !== undefined ? { tokPerSec: calVerdict.run.decodeTokPerSec } : {}),
          fromCalibration: true,
          headline: calVerdict.headline,
          line: calVerdict.line,
        }
        : undefined;
    if (over?.fromCalibration && (!firstCalSpill || over.window < firstCalSpill.window)) firstCalSpill = over;
    const catHold = catalogHoldAt(w);
    const choice = (c: Omit<WindowChoice, 'tokens' | 'short' | 'own' | 'measured' | 'spilled'>): WindowChoice => {
      const withDesktop = desktop > 0 ? { ...c.fit, lines: [...c.fit.lines, desktopLine] } : c.fit;
      // a measured record (a spill or a hold) answers the window: it is never "tight" then
      const measuredFit = untight(withDesktop);
      const withEdgeHold = !c.fits && held?.tier === 0 && withDesktop.lines.some((l) => /^At the edge:/.test(l))
        ? { ...withDesktop, lines: [...withDesktop.lines, `At the edge: measured to hold on ${i.card!.name} at this window (${held.profile.name}).`] }
        : withDesktop;
      if (over) {
        // went over this card: does not fit, said with what it cost
        const speed = over.tokPerSec !== undefined ? ` and ran at about ${Math.round(over.tokPerSec)} tokens a second` : '';
        const fit: FitAnswer = {
          ...untight(withEdgeHold),
          verdict: 'no',
          placement: null,
          headline: over.headline ?? `Does not fit: measured on ${i.card!.name} at ${tokens(over.window)} tokens, it went over the card's memory${speed}.`,
          lines: [...withEdgeHold.lines, over.line ?? `A run at ${tokens(over.window)} tokens on this very card (${over.label}) went over its memory, so ${w > over.window ? 'this longer window does' : 'this window does'} not fit here.`],
        };
        const basis = !hasCatalogProfiles && over.fromCalibration ? 'measured' as const : c.basis;
        return { tokens: w, ...c, basis, fit, fits: false, known: true, ...flags, ...marked, spilled: { tokens: over.window, profile: over.label, ...(over.tokPerSec !== undefined ? { tokPerSec: over.tokPerSec } : {}) } };
      }
      if (catHold && (!c.fits || c.fit.tight || !hasCatalogProfiles)) {
        const words = formatHoldWords({ cardName: i.card!.name, window: w, label: catHold.label, freeBytesAtRun: catHold.freeBytesAtRun, currentFreeBytes: currentFree!, vramGiB: catHold.vramGiB });
        const fit: FitAnswer = { ...measuredFit, verdict: 'fits', placement: { kind: 'one-card', cards: [i.card!.name] }, headline: words.headline, lines: [...measuredFit.lines.filter((l) => l !== TIGHT_WORDS), words.line] };
        return { tokens: w, ...c, fit, fits: true, known: true, basis: 'measured', needBytes: words.vramBytes, ...flags, measured: { profile: catHold.label, here: true } };
      }
      if (calVerdict.kind === 'hold' && (!c.fits || c.fit.tight || !hasCatalogProfiles)) {
        // N1/M1/L11/L14/L15/L16: Measured same-card calibration hold wins at the edge (when refused) and identifies header-only holds as measured.
        const fit: FitAnswer = { ...measuredFit, verdict: 'fits', placement: { kind: 'one-card', cards: [i.card!.name] }, headline: calVerdict.headline, lines: [...measuredFit.lines.filter((l) => l !== TIGHT_WORDS), calVerdict.line] };
        return {
          tokens: w, ...c, fit, fits: true, known: true, basis: 'measured', needBytes: calVerdict.vramBytes, ...flags,
          measured: { profile: `${calVerdict.run.id} (${calVerdict.run.build})`, here: true },
          requiresFlashAttention: calVerdict.run.flashAttention,
        };
      }
      return { tokens: w, ...c, fit: withEdgeHold, ...flags, ...marked, ...(c.fits && c.fit.tight ? { tight: true as const } : {}) };
    };
    const need = needAt(w);
    // a run at this window that held on this very card, with no figure at this window to work from: it fits, since it ran
    // there (a line through other windows does not overrule it)
    const ranHere = held?.tier === 0 && need?.basis !== 'measured';
    // measured, between or estimated from runs: the need and its margin against what the card has (estimateFit deducts
    // assumedDesktopFor when freeBytes is unread and emits a plain caution when drivesDisplay === true)
    if (need && !ranHere) {
      const needBytes = Math.max(i.bytes, need.bytes);
      const margin = need.here ? MEASURED_MARGIN_BYTES : DEFAULT_MARGIN_BYTES;
      const fit = estimateFit({ fileBytes: i.bytes, contextTokens: w, contextBytes: needBytes - i.bytes, contextFrom: need.how, marginBytesPerCard: margin, ...kv }, cards);
      return choice({ fit, fits: fit.verdict === 'fits', known: fit.verdict === 'fits' || fit.verdict === 'no', basis: need.basis, needBytes });
    }
    if (ranHere) {
      const fit = estimateFit({ fileBytes: i.bytes, contextTokens: w, marginBytesPerCard: MEASURED_MARGIN_BYTES, ...kv }, cards);
      return choice({ fit: { ...untight(fit), headline: `Measured to run at this window on ${i.card!.name} with every layer on it.`, lines: fit.lines.filter((l) => l !== TIGHT_WORDS) }, fits: true, known: true, basis: 'measured', needBytes: null });
    }
    // from the header's layer facts, else the weights alone
    const fit = estimateFit({ fileBytes: i.bytes, contextTokens: w, arch, marginBytesPerCard: DEFAULT_MARGIN_BYTES, ...kv }, cards);
    const known = fit.verdict === 'fits' || fit.verdict === 'no';
    return choice({ fit, fits: fit.verdict === 'fits', known, basis: arch && fit.kvBytes !== null ? 'estimate' : 'unknown', needBytes: fit.kvBytes !== null ? fit.needBytes : null });
  };
  let options = list.map(evalWindow);
  const mainHadTight = options.some((o) => o.tight);
  // R1 / A1 (2026-11-24): when no window on the standard ladder fits plainly, step down into SETUP_WINDOWS (16,384 /
  // 8,192 / 4,096) so a safe shorter window is picked instead of defaulting to a tight or non-fitting window. One-click
  // sets stepDown: true so an all-"no" ladder also checks the short windows; Hub search keeps its 32,768 floor unless tight.
  const steppedDown = !i.wide && !options.some((o) => o.fits && !o.tight) && (mainHadTight || (!!i.stepDown && options.some((o) => o.known)));
  if (steppedDown) {
    const have = new Set(list);
    const extras = SETUP_WINDOWS.filter((w) => within(w) && !have.has(w));
    if (extras.length) options = [...options, ...extras.map(evalWindow)].sort((a, b) => b.tokens - a.tokens);
  }
  const spill = catSpill ?? firstCalSpill;
  // a tight window is offered, never chosen by default (the owner, 2026-11-24)
  const best = options.find((o) => o.fits && !o.tight);
  const smallest = options[options.length - 1];
  const chosen = best?.tokens ?? smallest?.tokens ?? WINDOW_LADDER[0]!;
  const on = i.card ? `your ${i.card.name}` : 'the card';
  const overNote = spill && (!best || best.tokens < spill.window) ? ` ${tokens(spill.window)} tokens went over this card's memory when it was measured here, so no window from there up fits.` : '';
  const how = best ? windowHow(best) : '';
  // only a short window fits: said so plainly, when every longer window is known not to fit (not merely not known)
  const shortOnly = !!best && best.short && options.every((o) => o.tokens <= best.tokens || o.known);
  const belowUsual = steppedDown && !!best && best.tokens < WINDOW_LADDER[0]!;
  const note = best
    ? belowUsual
      ? `Shorter than the usual list: ${tokens(chosen)} tokens (${how.replace(/^estimate/, 'an estimate')}) is set because ${mainHadTight ? `no window from ${tokens(WINDOW_LADDER[0]!)} tokens up fits ${on} plainly without risking a spill` : `no window from ${tokens(WINDOW_LADDER[0]!)} tokens up fits ${on} with every layer on it`}; fine for a chat, too small for long work.${overNote}`
      : shortOnly
        ? `Only a short window fits ${on} with every layer on it: ${tokens(chosen)} tokens (${how.replace(/^estimate/, 'an estimate')}), fine for a chat but too small for long work.${overNote}`
        : `${tokens(chosen)} tokens is the largest window ${best.basis === 'measured' ? (best.measured?.here ? 'measured to fit' : 'that fits') : 'estimated to fit'} ${on} with every layer on it${best.basis === 'measured' && !best.measured?.here ? ', as measured on another card' : best.basis === 'between' ? ', between two measurements' : ''}.${overNote}`
    : !i.card && !i.hw
      ? `This PC's graphics card has not been read, so no window can be shown to fit; the smallest, ${tokens(chosen)} tokens, is set.`
      : !i.card
        ? `No graphics card with a known amount of memory counts, so no window can be shown to fit; the smallest, ${tokens(chosen)} tokens, is set.`
      : options.some((o) => !o.known)
        ? `Whether a window fits ${on} is not known until the model's file is read, so the smallest, ${tokens(chosen)} tokens, is set.`
        : options.some((o) => o.tight)
          ? `No window fits ${on} plainly; only ${tokens(options.filter((o) => o.tight).map((o) => o.tokens).sort((a, b) => b - a)[0]!)} tokens fits, and it is tight, may spill: the estimate is within its 0.5 GiB error of the point where this card spilled in measurements. Choose it yourself if you want to try it, or choose a smaller model.${overNote}`
          : `No window is estimated to fit ${on} with every layer on it, so none is set up.${overNote}`;
  const needsChoice = !best && !!smallest?.tight ? true as const : undefined;
  return { options, chosen, fits: !!best, ...(needsChoice ? { needsChoice } : {}), max, note };
}

/** How a window's need is known, in a few words (2026-11-22): "measured on this card", "measured on another card",
 * "estimate between two measurements", "estimate"; empty when it is not known. A run that spilled is said apart (spilled). */
export function windowHow(w: Pick<WindowChoice, 'basis' | 'measured'>): string {
  if (w.basis === 'measured') return w.measured?.here ? 'measured on this card' : 'measured on another card';
  return w.basis === 'between' ? 'estimate between two measurements' : w.basis === 'estimate' ? 'estimate' : '';
}

/** windowHow as the start of a sentence: "Measured at this window on this card", "An estimate between two measurements". */
export function windowLead(w: Pick<WindowChoice, 'basis' | 'measured'>): string {
  if (w.basis === 'measured') return `Measured at this window on ${w.measured?.here ? 'this' : 'another'} card`;
  return w.basis === 'between' ? 'An estimate between two measurements' : 'An estimate';
}

/** A fit answer without the "tight" mark: a measured record answers the window. */
const untight = (f: FitAnswer): FitAnswer => { const { tight: _tight, ...r } = f; return r; };

/** The windows step 4 offers for a library model on a card, largest first (windowLadder with its header, the windows under
 * the ladder and extra, a window offered whatever the model's own). */
export function windowChoices(model: LibraryModel, bytes: number, card: FitCard | undefined, extra?: number, hw?: HardwareProfile | null, opts?: { flashAttention?: FlashAttention; slots?: number; loadMode?: CalibrationLoadMode; build?: string }): WindowChoice[] {
  const verifiedFile = model.record?.verified && model.record.holds ? { bytes, sha256: model.record.sha256 } : undefined;
  const slots = opts?.slots ?? DEFAULT_SLOTS;
  const options = windowLadder({
    bytes, facts: model.header?.facts ?? null, ...(card ? { card } : {}), ...(hw ? { hw } : {}), ...(verifiedFile ? { file: verifiedFile } : {}),
    slots, ...(opts?.flashAttention !== undefined ? { flashAttention: opts.flashAttention } : {}),
    ...(opts?.loadMode !== undefined ? { loadMode: opts.loadMode } : {}), ...(opts?.build !== undefined ? { build: opts.build } : {}),
    wide: true,
  }).options;
  if (!extra || options.some((o) => o.tokens === extra)) return options;
  const fit = estimateFit({ fileBytes: bytes, contextTokens: extra, arch: archOf(model.header?.facts), slots }, card ? [card] : []);
  return [...options, { tokens: extra, fit, fits: fit.verdict === 'fits', known: fit.verdict === 'fits' || fit.verdict === 'no', basis: fit.kvBytes !== null ? 'estimate' as const : 'unknown' as const, needBytes: null, short: extra <= SHORT_WINDOW, own: false, ...(fit.tight ? { tight: true as const } : {}) }].sort((a, b) => b.tokens - a.tokens);
}

/** The size of the vision projector set-up loads with a model in `dir`: exactly one projector in that folder; 0 otherwise. */
export function projectorBytesIn(models: ReadonlyArray<{ path: string; role: string; bytes: number }> | null | undefined, dir: string | null | undefined): number {
  if (!models?.length || !dir) return 0;
  const norm = (p: string) => p.replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  const target = norm(dir);
  const parent = (p: string) => norm(p).replace(/\\[^\\]*$/, '');
  const there = models.filter((m) => m.role === 'projector' && parent(m.path) === target);
  return there.length === 1 ? there[0]!.bytes : 0;
}

/** Step 4's short form, from the model, the engine and what is already true. */
export function serverDraft(model: LibraryModel, engine: EngineChoice, s: SetupState): ServerDraft {
  const name = modelName(model).replace(/\.gguf$/i, '').slice(0, 60);
  const port = freePort(s.profiles, s.detection);
  // the vision projector: exactly one beside the model in the library
  const beside = (s.library?.models ?? []).filter((m) => m.role === 'projector' && same(dirOf(m.path), dirOf(model.path)));
  const projector = beside.length === 1 ? beside[0]! : undefined;
  const projectorNote = projector ? `Vision projector: ${projector.fileName}, the one beside the model, so image input is on.` : beside.length ? `${beside.length} vision projectors are beside the model, so none is chosen: pick one under Change more settings.` : 'No vision projector is beside the model, so image input stays off.';
  const bytes = model.bytes + (projector?.bytes ?? 0);
  const chosen = chooseCard(model, bytes, s.hardware, s.devices, s.card);
  // the window (2026-11-22): the largest that fits the card with every layer on it (windowLadder), from the file's header
  // and, for a catalog model's file, its profiles' measured runs. A catalog profile's measured window is in the list and
  // marked, never forced
  const own = catalogModelsFor(model, s.catalog);
  // every measured run of the model tells what it needs on a card, whether or not its profile's own card rule applies here
  const profiles = (s.catalog?.catalog.profiles ?? []).filter((p) => own.some((m) => m.id === p.model));
  const catalogMax = own.map((m) => m.contextTokens).find((n): n is number => !!n);
  const fileSha = model.record?.verified && model.record.holds
    ? model.record.sha256
    : own.flatMap((m) => m.files).find((f) => f.role === 'model' && f.bytes === model.bytes)?.sha256;
  const fileId = fileSha ? { bytes, sha256: fileSha } : undefined;
  // M2/M3/P3: Decide slot count and flash-attention ONCE before estimating windows so estimate and launch use the exact
  // same condition, even when a catalog model's profiles do not apply to this card or the saved window is later overridden.
  const caps = s.capabilities;
  const canUnified = !!caps && caps.flags.includes('--kv-unified');
  const usableCat = catalogProfileFor(model, s.catalog, s.hardware);
  const usableFromCat = usableCat ? settingsFromCatalog(usableCat.settings) : undefined;
  const launchSlots = usableCat ? (usableFromCat?.concurrentRequests ?? 1) : DEFAULT_SLOTS;
  const fresh = planFlashAttention({ catalogFa: usableFromCat?.flashAttention, capabilities: caps });
  const carried = s.plannedFlashAttention;
  const faPlan: FlashAttentionPlan = carried && !(carried.emit && caps && !caps.flashAttention) ? carried : fresh;
  const windowsOn = (card: FitCard | undefined): DeviceWindows => {
    const ladder = windowLadder({
      bytes, facts: model.header?.facts ?? null, ...(catalogMax ? { catalogMax } : {}), profiles, ...(card ? { card } : {}), hw: s.hardware ?? null,
      ...(fileId ? { file: fileId } : {}), ...(engine.route ? { backend: engine.route } : {}),
      slots: launchSlots, ...(faPlan.value ? { flashAttention: faPlan.value } : {}), wide: true,
    });
    const shown = ladder.options.find((w) => w.tokens === ladder.chosen && w.fits && !w.tight);
    const smallest = ladder.options[ladder.options.length - 1];
    const tightOnly = !!ladder.needsChoice;
    const windowNote = shown
      ? `${windowLead(shown)}: ${shown.fit.headline}`
      : tightOnly
        ? ladder.note
        : smallest
          ? `No window could be shown to fit with every layer on the card, so the smallest, ${tokens(ladder.chosen)} tokens, is set. An estimate: ${smallest.fit.headline}`
          : 'No window could be estimated.';
    return { ...(card ? { card: card.name } : {}), windows: ladder.options, ...(tightOnly ? { windowNeedsChoice: true as const } : { contextTokens: ladder.chosen }), windowNote };
  };
  const { windows, contextTokens, windowNeedsChoice, windowNote } = windowsOn(chosen.card);
  // the windows on each card the build lists (2026-11-23, list 3 real use: with Vulkan0 picked in the form, the list and the
  // fit line still judged the R9700 the walk had picked, and 262,144 read "fits" on the 4080 where a run spilled)
  const cards = s.hardware ? fitCards(s.hardware) : [];
  const byDevice: Record<string, DeviceWindows> = {};
  for (const d of s.devices ?? []) {
    const card = cardByName(cards, d.name);
    if (card && card.integrated !== true) byDevice[d.id] = windowsOn(card);
  }
  // starter models: a catalog model's file with a measured profile that applies gives the speculative setting
  const catalog = catalogProfileFor(model, s.catalog, s.hardware, contextTokens);
  const fromCatalog = catalog ? settingsFromCatalog(catalog.settings) : undefined;
  const mtpFile = holdsMtp(model);
  const catalogMtp = fromCatalog ? fromCatalog.speculative?.method === 'draft-mtp' : undefined;
  const offered = !caps
    ? { offered: false, why: 'Speculative decoding is off: what this build can do has not been read yet.' }
    : !caps.specTypes.includes('draft-mtp')
      ? { offered: false, why: 'Speculative decoding is off: this build does not list draft-mtp.' }
      : !mtpFile
        ? { offered: false, why: 'Speculative decoding is off: neither the file\'s name nor its header says it holds an MTP head.' }
        : catalogMtp === false
          ? { offered: true, why: `MTP is off: the catalog's measured profile runs without it. The build lists draft-mtp and the file says it holds an MTP head, so it can be ticked.` }
          : { offered: true, why: `MTP is on: ${catalogMtp ? 'the catalog\'s measured profile uses it, ' : ''}the build lists draft-mtp and the file says it holds an MTP head.` };
  const mtp = { ...offered, on: offered.offered && catalogMtp !== false };
  // M2/M3: Emit -np 4 --kv-unified ONLY when the build's help was read AND lists --kv-unified. If the help was not read
  // or lacks --kv-unified, leave concurrentRequests unset (never -np 4 without --kv-unified, which divides -c by 4 per
  // request silently), while windowLadder still estimates conservatively at DEFAULT_SLOTS (4).
  const emitSlots = usableCat ? launchSlots : canUnified ? DEFAULT_SLOTS : undefined;
  const unifiedExtra = !usableCat && canUnified ? ['--kv-unified'] : [];
  // P3: Emit --flash-attn from the single faPlan decision used for windowLadder above (never gated on draft.contextTokens).
  const emitFa: FlashAttention | undefined = faPlan.emit ? faPlan.value : undefined;
  const input: LaunchProfileInput = {
    name, backend: 'llama-cpp', executable: engine.program, model: model.path, port, ...(contextTokens !== undefined ? { contextTokens } : {}), gpuLayers: ALL_LAYERS,
    ...(emitSlots !== undefined ? { concurrentRequests: emitSlots } : {}),
    ...(emitFa ? { flashAttention: emitFa } : {}),
    ...(chosen.device ? { devices: chosen.device.id } : {}), ...(mtp.on ? { speculative: { method: 'draft-mtp' } } : {}), ...(projector ? { projector: projector.path } : {}),
    ...(unifiedExtra.length ? { extraArgs: unifiedExtra } : {}),
  };
  let command: string | undefined, commandProblem: string | undefined;
  if (!windowNeedsChoice) {
    try { command = buildCommand({ ...input, extraArgs: input.extraArgs ?? [] }).line; } catch (error) { commandProblem = (error as Error).message; }
  }
  return {
    name, port, ...(chosen.device ? { devices: chosen.device.id } : {}), ...(chosen.card ? { card: chosen.card.name } : {}), cardNote: chosen.note, windows, ...(contextTokens !== undefined ? { contextTokens } : {}), ...(windowNeedsChoice ? { windowNeedsChoice } : {}), windowNote, mtp,
    ...(faPlan.note ? { flashAttentionNote: faPlan.note } : {}),
    ...(Object.keys(byDevice).length ? { byDevice } : {}),
    ...(catalog ? { fromCatalog: { profile: catalog.name, note: CATALOG_DEFAULTS } } : {}),
    ...(projector ? { projector: projector.path } : {}), projectorNote, input, ...(command ? { command } : {}), ...(commandProblem ? { commandProblem } : {}),
  };
}

/** The words beside step 4's values when a catalog profile gave them. */
export const CATALOG_DEFAULTS = 'From the catalog\'s measured profile';

/** Whether a profile's hardware verdict lets it be suggested: it applies, or, with no hardware reading, is not ruled out. */
const usable = (p: Judged<CatalogProfile>, hw: HardwareProfile | null | undefined) => (hw ? p.verdict.applies === true : p.verdict.applies !== false);

/** Profiles ordered by their headline run for this PC (on this card, then another card of its make, then any measured,
 * then an estimate, then none), then (2026-11-22) by how near that run's window is to the window that will be used, then
 * the larger window; each with that run. */
function rankProfiles(list: Judged<CatalogProfile>[], hw: HardwareProfile | null | undefined, window?: number): Array<{ profile: Judged<CatalogProfile>; best: BestRun | null }> {
  const rank = (b: BestRun | null) => (b ? RUN_MATCH_RANK[b.match] : 9);
  return list.map((profile) => ({ profile, best: bestRunFor(profile, hw, window) })).sort((a, b) => rank(a.best) - rank(b.best) || windowRank(a.best?.window, window) - windowRank(b.best?.window, window) || (b.profile.settings.contextTokens ?? 0) - (a.profile.settings.contextTokens ?? 0));
}

/** The catalog models a library file is: those with a file of role model of the same name and size, unless its set's record
 * verified it as another file (recordAllows: another revision's file of the same name and size is not the pinned one). */
export function catalogModelsFor(model: Pick<LibraryModel, 'fileName' | 'bytes' | 'record'>, catalog: CatalogReport | null | undefined): Placed<CatalogModel>[] {
  const base = (p: string) => p.slice(p.lastIndexOf('/') + 1).toLowerCase();
  return (catalog?.catalog.models ?? []).filter((m) => m.files.some((f) => f.role === 'model' && base(f.path) === model.fileName.toLowerCase() && f.bytes === model.bytes && recordAllows(model, f.sha256)));
}

/**
 * A library file that is a catalog model's file at another revision of the same repository (2026-11-23): the same file
 * name, and its set's record, which still holds for it, verified it against the SHA-256 the Hub's own file list gave for
 * that path at another commit. Never by name alone: a file of the same name with no such record is just another file.
 */
export function otherRevisionOf(m: Pick<CatalogModel, 'files' | 'source'>, library: LibraryReport | null | undefined): LibraryModel | undefined {
  const main = m.files.find((f) => f.role === 'model');
  if (!main || m.source.kind !== 'huggingface') return undefined;
  const repo = m.source.repo.toLowerCase(), name = main.path.slice(main.path.lastIndexOf('/') + 1).toLowerCase();
  return (library?.models ?? []).find((x) => x.role === 'model' && x.fileName.toLowerCase() === name && !!x.record?.verified && x.record.holds && x.record.repo.toLowerCase() === repo && x.record.bytes === x.bytes && !!main.sha256 && x.record.sha256 !== main.sha256.toLowerCase());
}

/** A library file of a catalog model's file name that is not that file and has no record that says what it is (2026-11-23:
 * the owner's 4B file, its record's check no longer holding for it): it is not used for the model, and a download of the
 * catalog's file into the same folder is refused, since nothing is ever overwritten. */
export function unlikeFileOf(m: Pick<CatalogModel, 'files' | 'source'>, library: LibraryReport | null | undefined): LibraryModel | undefined {
  const main = m.files.find((f) => f.role === 'model');
  if (!main) return undefined;
  const name = main.path.slice(main.path.lastIndexOf('/') + 1).toLowerCase(), other = otherRevisionOf(m, library);
  return (library?.models ?? []).find((x) => x.role === 'model' && x.fileName.toLowerCase() === name && x !== other && !(x.bytes === main.bytes && recordAllows(x, main.sha256)));
}

/**
 * The catalog profile whose speculative setting (and, in the one-click run, other settings but the window) step 4 takes
 * for a library model: the model must be a catalog model's file of role model (the same file name and size), and the
 * profile one of that model's with a measured run that held on its card (not one that spilled) whose hardware verdict
 * applies (not ruled out, with no reading). Shipped profiles first, then by their headline run for this PC, nearest the
 * window that will be used.
 */
export function catalogProfileFor(model: LibraryModel, catalog: CatalogReport | null | undefined, hw: HardwareProfile | null | undefined, window?: number): Judged<CatalogProfile> | null {
  const ids = new Set(catalogModelsFor(model, catalog).map((m) => m.id));
  if (!ids.size) return null;
  const list = (catalog?.catalog.profiles ?? []).filter((p) => ids.has(p.model) && heldRuns(p).length > 0 && usable(p, hw));
  const ranked = rankProfiles(list, hw, window);
  return (ranked.find((r) => r.profile.origin === 'shipped') ?? ranked[0])?.profile ?? null;
}

/**
 * The catalog's suggestions for this PC (starter models, 2026-11-22), the same on the Models tab and in step 3: text models
 * that can be fetched (every file with a SHA-256, public), with a profile whose hardware verdict applies, whose default
 * set fits one card by its size (modelFit, the library's own estimate), largest first, at most max (SUGGEST_MAX unless the
 * caller asks for more: the one-press card's own list takes every one, 2026-11-23). Each with the
 * profile it is suggested on (its headline run for this PC first, bestRunFor) and that profile's window. With no hardware
 * reading nothing can be fitted: every fetchable model with a profile not ruled out is listed, largest first. more: how many
 * other models the catalog holds.
 * The window (2026-11-22): each is offered at the longest window that fits the card it goes on (chooseCard, from its size)
 * with every layer on it (windowLadder, from its profiles' measured runs, and from its file's header when the library holds
 * the file), and its headline run is the one nearest that window across its profiles.
 */
export function catalogSuggestions(catalog: CatalogReport | null | undefined, hw0: HardwareProfile | null | undefined, library?: LibraryReport | null, held: readonly HeldMemory[] = [], max: number = SUGGEST_MAX, opts: { capabilities?: LlamaCapabilities | null } = {}): CatalogSuggestions {
  const all = catalog?.catalog.models ?? [];
  const out: CatalogSuggestion[] = [];
  for (const m of all) {
    if (m.kind !== 'text') continue;
    const set = catalogSet(m);
    if (set.problem) continue;
    // the memory our own server of this very model holds is counted back for it (2026-11-23, freedFor), never for another
    const file = modelFileOf(m), hw = hw0 && held.length ? freedFor(hw0, held, file) : hw0;
    const profiles = (catalog?.catalog.profiles ?? []).filter((p) => p.model === m.id && usable(p, hw));
    const first = rankProfiles(profiles, hw)[0];
    if (!first) continue;
    const bytes = set.files.reduce((n, f) => n + f.bytes, 0);
    const libFile = libraryFileOf(m, library), facts = libFile?.header?.facts ?? null;
    const mainFile = m.files.find((f) => f.role === 'model');
    const singleSha = set.files.length === 1 && mainFile?.sha256 ? mainFile.sha256 : null;
    const catSlots = first.profile.settings.concurrentRequests ?? 1;
    const faPlan = planFlashAttention({ catalogFa: first.profile.settings.flashAttention, capabilities: opts.capabilities });
    const fit = modelFit(
      { bytes, sha256: singleSha, quantization: m.quantization ?? null, architecture: facts?.architecture ?? null, hybrid: facts?.hybrid ?? null, arch: null, contextLength: m.contextTokens ?? null },
      hw,
      { slots: catSlots, ...(faPlan.value ? { flashAttention: faPlan.value } : {}) },
    );
    if (hw && fit.verdict !== 'one-card') continue;
    const card = chooseCard({ header: null }, bytes, hw, undefined).card;
    // every measured run of the model tells what it needs on a card, whether or not its profile's own card rule applies here
    const runs = (catalog?.catalog.profiles ?? []).filter((p) => p.model === m.id);
    const fileId = singleSha ? { bytes, sha256: singleSha } : undefined;
    const ladder = windowLadder({ bytes, facts, ...(m.contextTokens ? { catalogMax: m.contextTokens } : {}), profiles: runs, ...(card ? { card } : {}), hw: hw ?? null, ...(fileId ? { file: fileId } : {}), slots: catSlots, ...(faPlan.value ? { flashAttention: faPlan.value } : {}), stepDown: true });
    const window = hw ? ladder.chosen : first.profile.settings.contextTokens;
    const top = rankProfiles(profiles, hw, window)[0]!;
    const loaded = held.length ? heldWords(held, card?.id, file) : undefined;
    out.push({ model: m, bytes, fit, profile: top.profile, best: top.best, flashAttention: faPlan, ...(window ? { window } : {}), ...(hw ? { windowFits: ladder.fits } : {}), ladder, ...(card ? { card: card.name } : {}), ...(libFile ? { here: libFile.path } : {}), ...(loaded ? { loaded } : {}) });
  }
  const list = out.sort((a, b) => b.bytes - a.bytes).slice(0, max);
  return { list, more: all.length - list.length, read: !!hw0 };
}

/** The model's profile that applies here whose headline run is the best for this PC nearest the window that will be used,
 * with that run (rankProfiles). undefined when the model has no profile that applies. */
export function profileAt(catalog: CatalogReport | null | undefined, model: string, hw: HardwareProfile | null | undefined, window?: number): { profile: Judged<CatalogProfile>; best: BestRun | null } | undefined {
  return rankProfiles((catalog?.catalog.profiles ?? []).filter((p) => p.model === model && usable(p, hw)), hw, window)[0];
}

/** The library file that is a catalog model's file of role model (the same name and size, and no record that verified it
 * as another file: recordAllows), when the library holds one. */
export function libraryFileOf(m: Pick<CatalogModel, 'files'>, library: LibraryReport | null | undefined): LibraryModel | undefined {
  const main = m.files.find((f) => f.role === 'model');
  if (!main) return undefined;
  const name = main.path.slice(main.path.lastIndexOf('/') + 1).toLowerCase();
  return (library?.models ?? []).find((x) => x.role === 'model' && x.fileName.toLowerCase() === name && x.bytes === main.bytes && recordAllows(x, main.sha256));
}

/**
 * The measured speed of a suggestion on the card it goes on, for ranking (2026-11-22): its headline run's figure when that
 * run was measured on a card this PC has; undefined otherwise (another card's speed or an estimate never ranks here).
 */
export function speedHere(c: Pick<CatalogSuggestion, 'best'>): number | undefined {
  return c.best?.kind === 'measured' && c.best.match === 'this-card' ? runHeadline(c.best.run)?.tokPerSec : undefined;
}

/** The endpoint a launch profile's healthy server is, and the model's name on it (for New agent's preselection). */
export const agentTarget = (v: ProfileView): { endpoint: string; model: string } => ({ endpoint: v.endpointId ?? profileEndpointId(v.profile.id), model: aliasFor(v.profile) });

const cardsWord = (n: number) => (n === 1 ? '1 model in the library fits a card' : `${n} models in the library fit a card`);

/** The walk: every step's state and sentence, and what each step shows. */
export function setupSteps(s: SetupState): SetupPlan {
  const hw = s.hardware ?? null;
  const engines = engineChoices(s.engines, s.detection);
  const engine = engines[0] ?? null;
  const models: ModelPick[] = ggufModels(s.library).map((m) => {
    const fit = fitOf(m, hw, LIST_WINDOW, { capabilities: s.capabilities });
    return { model: m, name: modelName(m), fit, fitsCard: fit.verdict === 'one-card' };
  }).sort((a, b) => Number(b.fitsCard) - Number(a.fitsCard));
  const model = chooseModel(models, s, engines);
  const profile = model ? chooseProfile(model, s, engines, engine) : null;
  const draft = model && engine && !profile ? serverDraft(model, engine, s) : null;
  const steps: SetupStep[] = [];
  const step = (id: SetupStepId, done: boolean, says: string, waiting = false) => steps.push({ id, title: SETUP_TITLES[id], state: done ? 'done' : waiting ? 'waiting' : 'next', says });

  // 1. This PC
  if (hw) step('pc', true, hardwareLine(hw));
  else if (s.hardwareError) step('pc', false, `The hardware could not be read: ${s.hardwareError} Press Read this PC to try again.`);
  else if (s.hardware === null) step('pc', false, 'This PC has not been read yet. Press Read this PC: it reads the cards, their memory and the RAM, and starts nothing.');
  else step('pc', false, 'Reading this PC\'s hardware…', true);

  // 2. An engine
  const others = engines.slice(1);
  if (engine) step('engine', true, `${engine.label}${others.length ? `, and ${others.length} more on this PC` : ''}.`);
  else if (s.engines === undefined || s.detection === undefined) step('engine', false, 'Looking for a llama.cpp server on this PC…', true);
  else if (installActive(s.engines?.install)) step('engine', false, `Installing ${s.engines!.install!.engineName}${s.engines!.install!.tag ? ` ${s.engines!.install!.tag}` : ''}: it shows each step below.`, true);
  else if (!s.engines?.folder) step('engine', false, 'No llama.cpp server is on this PC. Choose a folder for engines, then Check for the newest Vulkan build and Install it.');
  else step('engine', false, 'No llama.cpp server is on this PC. Check for the newest Vulkan build, then Install it.');

  // 3. A model
  const fitting = models.filter((p) => p.fitsCard).length;
  const transfer = downloadActive(s.library?.download) || setActive(s.library?.set);
  if (model) step('model', true, `${modelName(model)} · ${sizeText(model.bytes)} · ${models.find((p) => p.model.id === model.id)?.fit.headline ?? ''}`.trim());
  else if (s.library === undefined) step('model', false, 'Reading the model library…', true);
  else if (models.length && fitting) step('model', false, `${cardsWord(fitting)}: pick the one the server will run.`);
  else if (models.length) step('model', false, `${models.length === 1 ? 'The model in the library is unlikely' : `None of the ${models.length} models in the library is likely`} to fit a card. Fetch one that fits below, or set one up anyway on the Servers tab.`, transfer);
  else if (transfer) step('model', false, 'A model is downloading: its progress is below.', true);
  else if (!s.library?.folders.length) step('model', false, 'The model library has no folder yet. Add one: an empty folder for downloads, or the folder where your model files are.');
  else step('model', false, 'The library holds no GGUF model yet. Fetch one below.');

  // 4. A server
  if (profile && live(profile)) step('server', true, `${profile.profile.name} is ${profile.state === 'linked' ? 'answering' : 'running'} on 127.0.0.1:${profile.profile.port}${profile.servedWindow ? `, serving a ${tokens(profile.servedWindow)} tokens window` : ''}.`);
  else if (profile && (profile.state === 'starting' || profile.state === 'stopping')) step('server', false, `${profile.profile.name} is ${profile.state === 'starting' ? 'starting' : 'stopping'}.`, true);
  else if (profile) step('server', false, profile.state === 'failed' ? `${profile.profile.name} did not start: its log's last lines are below. Click Start to try again.` : `${profile.profile.name} is saved. Click Start: it runs the command shown.`);
  else if (draft) step('server', false, 'Check the settings below, then Save this profile, then Start.');
  else step('server', false, 'A server needs an engine and a model first.');

  // 5. An agent: never done; offered once the server answers
  step('agent', false, profile && live(profile) ? 'Start a Local agent on this server: New agent opens with it chosen, and nothing starts until you click Start there.' : 'Once the server answers, a Local agent can be started on it.');

  // the first step that is not done is the one to do now; the ones after it wait for it
  let open: SetupStepId | null = null;
  for (const st of steps) {
    if (st.state === 'done') continue;
    if (!open) open = st.id;
    else st.state = 'later';
  }
  const summary = model && profile ? { server: profile.profile.name, model: modelName(model), running: live(profile) } : null;
  const suggested = catalogSuggestions(s.catalog, hw, s.library, [], SUGGEST_MAX, { capabilities: s.capabilities });
  return { steps, current: open, engine, otherEngines: others, engineWhy: engineWhyOf(engine), models, model, catalogModels: suggested.list, catalogMore: suggested.more, profile, draft, summary };
}

// ---------------------------------------------------------------------------------------------------- memory our servers hold

/**
 * The memory one of Lattice Aspect's own running servers holds on a card (2026-11-23, found on the owner's PC: with a model
 * running, the one-press card judged that same model against the card's free memory, which its own server had already
 * taken, and told it that it did not fit, and on a PC with two cards it chose the other card for it). The hardware reading
 * is Windows' own figure of what is free, so a running server's memory is out of it. Each server of ours that is starting or
 * running, on one card known by name, gives one entry: the card, what it is estimated to hold there (its model at the window
 * it serves, by the same rule the window choice uses: measured runs first, else the file's header, else the file alone), and
 * its model file, so a judgement of that same file can count the memory back (freedFor) and every judgement on that card can
 * say what is loaded (heldWords).
 */
export interface HeldMemory {
  /** The hardware reading's card id, and its name. */
  card: string; cardName: string;
  /** What the server is estimated to hold there, and how that is known. */
  bytes: number; basis: 'measured' | 'estimate' | 'file';
  /** The server's name as the card shows it, its model file's name and size, and the window it serves or is set up for. */
  name: string; fileName: string; fileBytes: number; window?: number;
}

const baseOf = (p: string) => p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1);
const sameFile = (a: string, b: string) => a.replace(/\//g, '\\').toLowerCase() === b.replace(/\//g, '\\').toLowerCase();

/** A card of the reading by a device's name (the build's --list-devices), as chooseCard matches them. */
export function cardByName(cards: readonly FitCard[], name: string): FitCard | undefined {
  const n = name.toLowerCase();
  return cards.find((c) => c.name.toLowerCase() === n) ?? cards.find((c) => n.includes(c.name.toLowerCase()) || c.name.toLowerCase().includes(n));
}

/**
 * The memory each of our own llama.cpp servers that is starting or running holds, on the card it is on. The card is the
 * device the profile names, looked up in the build's own device list when one was read in this run of the app (devices),
 * and matched to the reading by name; with no such list, the reading's only card when it counts one. A server across two
 * cards, or on a card that cannot be told, gives no entry (its memory is then out of the free figure, as before).
 */
export function heldMemory(i: { profiles: ProfilesReport | null | undefined; library: LibraryReport | null | undefined; catalog: CatalogReport | null | undefined; hardware: HardwareProfile | null | undefined; devices?: (executable: string) => LlamaDevice[] | undefined; names?: (v: ProfileView) => string }): HeldMemory[] {
  const hw = i.hardware;
  if (!hw) return [];
  const cards = countedCards(hw);
  if (!cards.length) return [];
  const out: HeldMemory[] = [];
  for (const v of i.profiles?.profiles ?? []) {
    if (v.profile.backend !== 'llama-cpp' || (v.state !== 'running' && v.state !== 'starting') || !v.modelBytes) continue;
    const wanted = (v.profile.devices ?? '').split(',').map((d) => d.trim()).filter(Boolean);
    let card: FitCard | undefined;
    if (wanted.length === 1 && v.profile.executable) {
      const d = i.devices?.(v.profile.executable)?.find((x) => x.id === wanted[0]);
      card = d ? cardByName(cards, d.name) : undefined;
    } else if (!wanted.length && cards.length === 1) card = cards[0];
    if (!card) continue;
    const fileName = baseOf(v.profile.model), lib = (i.library?.models ?? []).find((m) => sameFile(m.path, v.profile.model));
    const projector = v.profile.projector ? (i.library?.models ?? []).find((m) => sameFile(m.path, v.profile.projector!))?.bytes ?? 0 : 0;
    const files = v.modelBytes + projector;
    const window = v.servedWindow ?? v.profile.contextTokens;
    let bytes = files, basis: HeldMemory['basis'] = 'file';
    if (window) {
      const own = catalogModelsFor({ fileName, bytes: v.modelBytes }, i.catalog);
      const profiles = (i.catalog?.catalog.profiles ?? []).filter((p) => own.some((m) => m.id === p.model));
      const catalogMax = own.map((m) => m.contextTokens).find((n): n is number => !!n);
      const profileSlots = v.profile.concurrentRequests ?? (profiles.length ? 1 : DEFAULT_SLOTS);
      const profileFile = lib?.record?.verified && lib.record.holds ? { bytes: files, sha256: lib.record.sha256 } : undefined;
      const at = windowLadder({ bytes: files, facts: lib?.header?.facts ?? null, ...(catalogMax ? { catalogMax } : {}), profiles, card, hw, wide: true, slots: profileSlots, ...(profileFile ? { file: profileFile } : {}), ...(v.profile.kvCacheType ? { kvCacheType: v.profile.kvCacheType } : {}), ...(v.profile.flashAttention ? { flashAttention: v.profile.flashAttention } : {}), ...(v.profile.ubatch ? { ubatch: v.profile.ubatch } : {}) }).options.find((o) => o.tokens === window);
      if (at?.needBytes) { bytes = at.needBytes; basis = at.basis === 'measured' ? 'measured' : 'estimate'; }
      else {
        const fit = estimateFit({ fileBytes: files, contextTokens: window, arch: archOf(lib?.header?.facts), slots: profileSlots, ...(v.profile.kvCacheType ? { kvCacheType: v.profile.kvCacheType } : {}) }, [card]);
        if (fit.needBytes !== null && fit.kvBytes !== null) { bytes = fit.needBytes; basis = 'estimate'; }
      }
    }
    out.push({ card: card.id, cardName: card.name, bytes, basis, name: i.names?.(v) ?? v.profile.name, fileName, fileBytes: v.modelBytes, ...(window ? { window } : {}) });
  }
  return out;
}

/** Whether a held entry is a server of this very model file (by its name and size). */
const holds = (h: HeldMemory, file: { fileName: string; bytes: number } | undefined) => !!file && h.fileName.toLowerCase() === file.fileName.toLowerCase() && h.fileBytes === file.bytes;

/** The reading with the memory our own servers of this very model file hold counted back as free on their card (never
 * above the card's total), so the model that is running is judged against what it would have if it were not; every other
 * model is judged against what is really free. The reading itself is not changed. */
export function freedFor(hw: HardwareProfile, held: readonly HeldMemory[], file: { fileName: string; bytes: number } | undefined): HardwareProfile {
  const mine = held.filter((h) => holds(h, file));
  if (!mine.length) return hw;
  return {
    ...hw,
    gpus: hw.gpus.map((g) => {
      const add = mine.filter((h) => h.card === g.id).reduce((n, h) => n + h.bytes, 0);
      if (!add || g.dedicatedFreeBytes.value === null) return g;
      const total = g.dedicatedTotalBytes.value;
      const value = total !== null ? Math.min(total, g.dedicatedFreeBytes.value + add) : g.dedicatedFreeBytes.value + add;
      return { ...g, dedicatedFreeBytes: { ...g.dedicatedFreeBytes, value, note: `${g.dedicatedFreeBytes.note ? `${g.dedicatedFreeBytes.note} ` : ''}The memory Lattice Aspect's own server of this model holds is counted as free for it.` } };
    }),
  };
}

const heldBasis: Record<HeldMemory['basis'], string> = { measured: 'as measured for it', estimate: 'an estimate', file: 'its file\'s size, its context not known' };

/** What is loaded on the card a judgement is made for, in one sentence (the line the card shows under its windows), or
 * undefined when none of our servers is on it. The same model's memory is counted back for it; another model's is not. */
export function heldWords(held: readonly HeldMemory[], card: string | undefined, file: { fileName: string; bytes: number } | undefined): string | undefined {
  const on = held.filter((h) => h.card === card);
  if (!on.length) return undefined;
  const at = (h: HeldMemory) => (h.window ? ` at ${tokens(h.window)} tokens` : '');
  const same = on.filter((h) => holds(h, file)), others = on.filter((h) => !holds(h, file));
  const parts = [
    ...same.map((h) => `${h.name} is running on your ${h.cardName} now${at(h)}; the memory it holds there (about ${gib(h.bytes)}, ${heldBasis[h.basis]}) is counted as free for it, so these lines judge the model as if it were not loaded.`),
    ...others.map((h) => `Lattice Aspect's own ${h.name} is running on your ${h.cardName}${at(h)} and holds about ${gib(h.bytes)} of it (${heldBasis[h.basis]}), so these lines count only what is free beside it. Stop it to judge this model against the whole card.`),
  ];
  return parts.join(' ');
}

/** A catalog model's file of role model, as freedFor and heldWords take it. */
export const modelFileOf = (m: Pick<CatalogModel, 'files'>): { fileName: string; bytes: number } | undefined => {
  const f = m.files.find((x) => x.role === 'model');
  return f ? { fileName: baseOf(f.path), bytes: f.bytes } : undefined;
};
