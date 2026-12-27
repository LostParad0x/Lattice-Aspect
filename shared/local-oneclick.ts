import { gib, type HardwareProfile } from './local-hardware.js';
import type { DetectionReport } from './local-backends.js';
import { figureWords, type CatalogModel, type CatalogReport, type Placed } from './local-catalog.js';
import { planFlashAttention, type FlashAttentionPlan } from './local-calibration-runs.js';
import { installActive, type EnginesReport } from './local-engines.js';
import { downloadActive, modelFit, recordAllows, setActive, type LibraryModel, type LibraryReport, type SetFileInput } from './local-models.js';
import { aliasFor, profileEndpointId, type LlamaCapabilities, type ProfilesReport, type ProfileView } from './local-profiles.js';
import { catalogSet, repoFolderName } from './local-hub.js';
import { NOT_MEASURED, hubFilesPresent, type HubPick, type HubRef } from './local-hub-search.js';
import { SHORT_WINDOW, SUGGESTED_ENGINE, catalogModelsFor, catalogSuggestions, otherRevisionOf, unlikeFileOf, chooseCard, countedCards, engineChoices, freedFor, ggufModels, heldWords, modelName, pinCard, profileAt, projectorBytesIn, resolveCard, shortCardName, speedHere, windowHow, windowLadder, type CatalogSuggestion, type CatalogSuggestions, type EngineChoice, type HeldMemory, type ServerDraft, type WindowChoice, type WindowLadder } from './local-setup.js';

/**
 * The one-click setup (2026-11-22; docs/LOCAL-MODELS.md §23). The owner, that day: "My vision for this is a one-click
 * solution for a new user to click and setup a local AI model that runs on there hardware. I am not seeing that with what
 * we have so far". Every piece existed on the four tabs and in the walk (local-setup.ts); nothing ran them in order on
 * defaults the app chooses. This file is the choice, pure: from the hardware reading, the catalog's suggestions, the engines
 * report, the detection, the library and the launch profiles, it decides the whole plan with no question asked, and lists
 * every step with its size so the card can show it before the press. The run itself is the service's
 * (server/local/oneclick.ts), one step after another through the calls the tabs already make.
 *
 * What it chooses, and why:
 *  - The model: the owner's pick from the list, else, of the catalog's suggestions for this PC (catalogSuggestions:
 *    fetchable, a profile that applies, fitting one card, largest first) whose headline run is measured, the one that fits
 *    the longest window on its card with every layer on it; a tie goes to the faster as measured on this card, then to the
 *    larger (2026-11-22, the window choice; the owner that day: "Most users are not going to want a local LLM at 32k
 *    context"). An estimate alone is never picked by itself. With no hardware reading, or nothing that fits, nothing is
 *    recommended: the card says why in one sentence and offers the list.
 *  - The window: the owner's pick from the card's choice, else the longest that fits the card with every layer on it
 *    (windowLadder: 32,768 · 65,536 · 131,072 · 262,144 up to the model's own maximum, each judged by what it was measured
 *    to need on any card, else between two measured windows, else an estimate, against the card's free memory, and ruled
 *    out on a card where a run at it or a shorter window spilled over).
 *  - The catalog profile: the model's profile whose headline run is nearest that window (its other settings).
 *  - The engine: a llama.cpp server already on this PC (engineChoices: a build Lattice Aspect installed, the Vulkan build
 *    first, then one detection found), else the shipped Vulkan release build (SUGGESTED_ENGINE).
 *  - The card: the walk's own choice (chooseCard), from the weights' size before any file exists.
 *  - The folders: an existing library folder for the model and the engines folder already chosen, else
 *    <home>\Lattice Aspect\models and <home>\Lattice Aspect\engines (or <the folder named>\models and \engines when the owner
 *    changes the folder). They are made on the press, never before.
 *  - The free space: what is still to download, plus the program's room when it is to be installed, plus a margin, against
 *    the free space of each drive; short, it refuses in one sentence.
 * The port, MTP, the projector and the device are the walk's own choices (serverDraft), made by the run once the files are
 * there, since they need the file's header and the build's own --help and --list-devices. The window is the plan's, checked
 * by the run against the file's header and lowered to the model's own maximum when it is above it.
 *
 * What it never does: it starts, fetches or writes nothing. It reads the reports it is given.
 *
 * A model from Hugging Face's library (2026-11-22, Download and set up; docs/LOCAL-MODELS.md §24): a choice of a result
 * opened in Find a model on Hugging Face that is not a catalog model's file is planned the same way from what the service
 * read of it (HubPick: its files with their sizes and SHA-256, the layer facts read from its first megabyte, the model's
 * own limit). The window is the longest that fits its card by those (windowLadder); it has no catalog profile and no
 * figure ("not measured on this PC"); the model step fetches its files as a set (ModelLibrary.startSet). A choice that is a
 * catalog model's file is set up as that catalog model.
 */

export type OneClickStepId = 'folders' | 'engine' | 'model' | 'profile' | 'start' | 'connect';
export const ONECLICK_STEPS: readonly OneClickStepId[] = Object.freeze(['folders', 'engine', 'model', 'profile', 'start', 'connect']);
/** Each step's name, in the newcomer's words (no "engine", no "quantisation", no "launch profile"). */
export const ONECLICK_STEP_WORDS: Readonly<Record<OneClickStepId, string>> = Object.freeze({
  folders: 'Make the folders', engine: 'Get the program that runs models', model: 'Download the model', profile: 'Save how it runs', start: 'Start it', connect: 'Connect it to conversations',
});

/** The folder made under the user's home by default. */
export const ONECLICK_FOLDER = 'Lattice Aspect';
/** Free space kept beyond what a step writes: the download's own 1 GiB reserve and 1 GiB more. */
export const ONECLICK_MARGIN_BYTES = 2 * 1024 ** 3;
/** The program's room when it is installed: its download and four times that to unpack (engines.ts's own estimate), for a
 * build of about 37 MiB (b12628, the Vulkan build checked on 2026-11-22), rounded up. */
export const ENGINE_ROOM_BYTES = 256 * 1024 ** 2;
/** The Vulkan build's size the last time it was checked (b12628, 2026-11-22, 37.1 MiB): said as "about" while no Check of
 * this PC's has given the exact figure. */
export const ENGINE_TYPICAL_BYTES = Math.round(37.1 * 1024 ** 2);

/** The owner's own choices, each optional: a catalog model from the list, the folder to use, the window from the card's
 * choice, and another: set up another model although one is set up (asked from the status card's list; without it a model
 * already set up is the card's status, whichever way it was picked). */
export interface OneClickChoice {
  /** A catalog model's id, or a model file of the library that is no catalog model's file as `file:<its library id>`
   * (2026-11-23: the card's list reaches every model that fits a card on this PC). */
  model?: string; folder?: string; window?: number; another?: boolean;
  /** A choice of a Hugging Face result opened (2026-11-22): the press resolves it through the service. */
  hub?: HubRef;
  /** The card to run it on (2026-11-23), the hardware reading's card id or a few words of its name (resolveCard): the
   * model, its windows and its fit are then judged for that card alone. */
  card?: string;
}

/** A model the card's list offers (2026-11-23, Choose another model): every catalog model that fits a card here, and every
 * model file of the library that fits one and is no catalog model's file; each with the card it goes on and the longest
 * window it keeps there. */
export interface OneClickPick {
  /** The choice's model: a catalog id, or `file:<library id>`. */
  id: string;
  kind: 'catalog' | 'library';
  name: string;
  bytes: number;
  /** Its model file is on this PC: that path. */
  here?: string;
  card?: string;
  window?: number;
  windowFits?: boolean;
  /** True when no window fits plainly and only a "tight, may spill" window fits (R1, 2026-11-24). */
  windowTight?: true;
  /** The headline figure and where it comes from (a catalog model's), or that it is not measured (a library file). */
  figure?: string;
  phrase: string;
}

/** A card the owner can choose, in a few words for the control (shortCardName). */
export interface OneClickCard { id: string; name: string; short: string; totalBytes: number | null; freeBytes: number | null }

/** A window as the card offers it: what it needs on the card, whether it fits with every layer on it, and how that is known
 * (windowLadder: measured, between two measurements, or an estimate; spilled when a run on this card went over it). */
export interface OneClickWindow {
  tokens: number;
  needBytes: number | null;
  fits: boolean;
  known: boolean;
  basis: WindowChoice['basis'];
  short: boolean;
  own: boolean;
  measured?: { profile: string; here: boolean };
  spilled?: WindowChoice['spilled'];
  /** "Tight, may spill" (TIGHT_LABEL): offered, never the default window. */
  tight?: true;
  /** The estimate's own headline ("Likely to fit on …, with about 2.4 GiB to spare."). */
  headline: string;
}

/** A window's choice from the ladder, as the card shows it. */
export const cardWindow = (w: WindowChoice): OneClickWindow => ({ tokens: w.tokens, needBytes: w.needBytes, fits: w.fits, known: w.known, basis: w.basis, short: w.short, own: w.own, ...(w.measured ? { measured: w.measured } : {}), ...(w.spilled ? { spilled: w.spilled } : {}), ...(w.tight ? { tight: true as const } : {}), headline: w.fit.headline });

/** A window read from the page: a whole number of tokens, 512 to 4,194,304 (the launch profile form's own limits). */
export const windowFrom = (v: unknown): number | undefined => {
  const n = typeof v === 'string' && /^\d{3,7}$/.test(v) ? Number(v) : typeof v === 'number' ? v : NaN;
  return Number.isInteger(n) && n >= 512 && n <= 4194304 ? n : undefined;
};

/** A drive's free space as the service read it: the folder asked, the folder actually read (the nearest that exists), its
 * drive's name, and the free bytes (null when it could not be read). */
export interface DriveRead { path: string; read: string; drive: string; freeBytes: number | null }

/** Where things go. base: the folder shown on the card; models and engines: the two folders used. */
export interface OneClickFolders {
  base: string;
  models: string;
  engines: string;
  /** The models folder is already in the model library (nothing to add). */
  modelsInLibrary: boolean;
  /** An engines folder is already chosen (it is used as it is). */
  enginesChosen: boolean;
  /** The owner named the folder. */
  named: boolean;
}

export interface OneClickInputs {
  hardware: HardwareProfile | null;
  hardwareError?: string;
  catalog: CatalogReport | null;
  engines: EnginesReport | null;
  detection: DetectionReport | null;
  library: LibraryReport | null;
  profiles: ProfilesReport | null;
  folders: OneClickFolders;
  space: { models: DriveRead | null; engines: DriveRead | null };
  choice?: OneClickChoice;
  /** The launch profile an earlier one-click run saved, when it still exists. */
  ownProfile?: string;
  /** The pause's sentence while Lattice Aspect is paused. */
  paused?: string;
  /** A Hugging Face choice to set up in place of a catalog model (resolved by the service from the result it opened). */
  hubPick?: HubPick;
  /** The memory Lattice Aspect's own running servers hold, each on its card (2026-11-23, local-setup.ts heldMemory): counted
   * back as free for the model each runs, and said on the card each is on. */
  held?: readonly HeldMemory[];
  /** What the installed llama.cpp build's --help reported when read (P3: decides whether -fa on is planned and launched). */
  capabilities?: LlamaCapabilities | null;
  /** True for the owner's page (default when omitted); false for agents and voice, which cannot pick a tight window (M3). */
  ownerPage?: boolean;
}

/** One step as the card lists it before the press: what it does, its size, why it is skipped when it is, and a full path
 * the step's short words stand for (shown as its tooltip). */
export interface PlannedStep { id: OneClickStepId; does: string; bytes?: number; skip?: string; title?: string }

/** A server already set up, for the card's short status: its launch profile, its state, and what New agent preselects. */
export interface OneClickServer { profileId: string; name: string; state: ProfileView['state']; endpoint: string; /** The model's name on the server (--alias), which New agent preselects. */ model: string; detail?: string; lines?: string[]; startable: boolean; /** The window it serves (once running), else the one it is set up for. */ window?: number; /** The one-press setup's own profile (2026-11-25): only then is it said that Lattice Aspect set it up. */ own?: boolean; /** Why Start is not available: its command cannot be built (review E1, 2026-11-25). */ commandProblem?: string; /** Identifiers for GET /api/local/models/evidence (Model Intelligence slice 4). */ evidence?: { repo?: string; file?: string; sha256?: string } }

export interface OneClickPlan {
  /** reading: a report is missing. server: a server is set up (running or not): the card is its status. offer: a model is
   * picked and Set it up can be pressed (unless blocked). none: nothing can be recommended (why), and the list is offered. */
  state: 'reading' | 'server' | 'offer' | 'none';
  /** none: why nothing is recommended, in one sentence. */
  why?: string;
  /** none: the models would fit this PC's card with less running on it (2026-12-23): it is busy, not too small. */
  cardBusy?: true;
  /** server: the one set up. offer (asked as another model): the one already set up, so the card can go back to it. */
  server?: OneClickServer;
  model?: {
    id: string;
    /** The catalog's name without its file-format words in brackets ("Qwen3.5 9B"). */
    name: string;
    fullName: string;
    /** The headline figure for this PC with the window it was made at, and where it comes from (figureWords): "about 90
     * tokens a second at a 32,768 window", "measured on this card"; figureNote when that window is not the one chosen. */
    figure?: string;
    phrase: string;
    figureNote?: string;
    /** The window it will be set up at: the owner's choice, else windowDefault. */
    window: number;
    /** The longest window that fits the card with every layer on it (else the smallest), the one set when not chosen. */
    windowDefault: number;
    /** The choice: the ladder up to the model's own maximum, largest first, each with what it needs on the card. */
    windows: OneClickWindow[];
    /** The model's own maximum and where it came from; null when not known (the run reads it once the file is there). */
    windowMax: { tokens: number; from: 'header' | 'catalog' } | null;
    /** How the default window was chosen, in one sentence. */
    windowNote: string;
    /** True when no window fits plainly, only a tight window fits, and the owner has not explicitly chosen it (R1). */
    windowNeedsChoice?: true;
    /** Plain-English note when the build's help is unread or lacks --flash-attn values, explaining what the build will do (P3). */
    flashAttentionNote?: string;
    /** The flash-attention decision the windows were judged with; the run launches with exactly it (P3, 2026-11-24). */
    flashAttention?: FlashAttentionPlan;
    /** The catalog profile the plan is made on: the one whose headline run is nearest the window. None for a model from
     * Hugging Face's library that is not in the catalog. */
    profile?: string;
    profileName?: string;
    /** A model from Hugging Face's library (2026-11-22): its repository, the choice and its licence. */
    source?: { repo: string; label: string; licence: string | null };
    /** Every file of its set, and those still to fetch. */
    bytes: number;
    missingBytes: number;
    /** The library file of role model when every file of the set is there already. */
    present?: string;
    /** yours: picked from the list. window: picked by the longest window it fits here (pickedWhy says why, in a sentence). */
    picked: 'yours' | 'window';
    pickedWhy?: string;
    /** What Lattice Aspect's own servers hold on the card it is judged on, in one sentence (2026-11-23, heldWords): the same
     * model's memory is counted back for it, another's is not. */
    loaded?: string;
    /** Its model file is here but an optional file of its set is not (a vision projector): said, never fetched by the setup. */
    extra?: string;
    /** A file of the model's name is in the library but is not the catalog's (another revision by its set's record, or a
     * file whose record's check does not hold): said in one sentence (2026-11-23). */
    sameName?: string;
  };
  /** The card it will run on (the walk's choice from the weights' size; the run reads the build's own device list). */
  card?: string;
  engine?: { have: true; label: string; program: string; /** The program's name and folder (programWords). */ short: string } | { have: false; id: string; name: string; bytes: number; exact: boolean };
  folders: OneClickFolders;
  steps: PlannedStep[];
  /** What is still to download: the model's files and the program, when each is missing. */
  downloadBytes: number;
  /** The free space each drive needs and has. enough null: it could not be read (the download checks again). */
  space: Array<{ drive: string; needBytes: number; freeBytes: number | null; enough: boolean | null }>;
  /** Why Set it up cannot be pressed now, in one sentence: paused, another transfer running, or too little space. */
  blocked?: string;
  /** The catalog's suggestions for this PC (the Models tab's list, at most five): the default pick is made among them. */
  suggestions: CatalogSuggestions;
  /** The list "Choose another model" opens (2026-11-23): every model that fits a card here (on the card chosen, when one is),
   * largest first. */
  choices: OneClickPick[];
  /** The cards that count on this PC, for the card choice; the one the owner chose, when one is; and why a card asked for
   * was not used. */
  cards: OneClickCard[];
  cardChosen?: string;
  cardProblem?: string;
}

const GIB = 1024 ** 3;
/** A size for people: whole MiB under 1 GiB, GiB above (one decimal, as the rest of the panel). */
export const sizeText = (n: number): string => (n < GIB ? `${Math.max(1, Math.round(n / 1024 ** 2)).toLocaleString('en-US')} MiB` : gib(n));
const tokens = (n: number) => n.toLocaleString('en-US');
const keyOf = (p: string) => p.replace(/[\\/]+$/, '').replace(/\//g, '\\').toLowerCase();
const samePath = (a: string | undefined, b: string | undefined) => !!a && !!b && keyOf(a) === keyOf(b);
const baseName = (p: string) => p.slice(Math.max(p.lastIndexOf('/'), p.lastIndexOf('\\')) + 1);
/** A folder inside another, joined with the separator the parent already uses. */
export const joinFolder = (parent: string, name: string): string => {
  const sep = parent.includes('\\') || !parent.includes('/') ? '\\' : '/';
  return `${parent.replace(/[\\/]+$/, '')}${sep}${name}`;
};
/** The drive a path is on ("C:"), or the path's first part. */
export const driveOf = (p: string): string => /^[A-Za-z]:/.exec(p)?.[0]?.toUpperCase() ?? (p.startsWith('\\\\') ? p.split('\\').slice(0, 4).join('\\') : '/');

/** An optional file of a model's set in a word: a vision projector, else "optional file". */
const extraWord = (p: string) => (/mmproj/i.test(p) ? 'vision projector' : 'optional file');

/** A model's name without the file-format words in brackets at its end: "Qwen3.5 9B (Q4_K_M)" is "Qwen3.5 9B". */
export const plainName = (name: string): string => name.replace(/\s*\([^)]*\)\s*$/, '').trim() || name;

/** Why a folder the owner names cannot be used, before anything is read: a full path on a lettered drive, no more. The
 * folder rules themselves (engines.ts, models.ts) are applied by the run's own calls. */
export function folderNameProblem(v: unknown): string | undefined {
  if (typeof v !== 'string' || !v.trim()) return 'Give the full path of a folder, such as D:\\Lattice Aspect.';
  const s = v.trim();
  if (s.length > 300 || /[\0\r\n]/.test(s)) return 'That folder\'s path is too long.';
  if (!/^[A-Za-z]:[\\/]/.test(s) || /[<>"|?*]/.test(s.slice(2))) return `${s} is not a full path on one of this PC's drives, such as D:\\Lattice Aspect.`;
  if (/^[A-Za-z]:[\\/]*$/.test(s)) return `${s} is a whole drive. Name a folder on it, such as ${s.slice(0, 2)}\\Lattice Aspect.`;
  return undefined;
}

/** Where the model and the program go: the owner's folder when named (its models and engines folders); else an existing
 * library folder for the model and the engines folder already chosen; else the two under <home>\Lattice Aspect. */
export function oneClickFolders(i: { home: string; library: LibraryReport | null; engines: EnginesReport | null; choice?: OneClickChoice }): OneClickFolders {
  const named = !!i.choice?.folder?.trim() && !folderNameProblem(i.choice.folder);
  const base = named ? i.choice!.folder!.trim().replace(/[\\/]+$/, '') : joinFolder(i.home, ONECLICK_FOLDER);
  const library = (i.library?.folders ?? []).filter((f) => f.state === 'ok');
  const models = !named && library[0] ? library[0].path : joinFolder(base, 'models');
  const engines = i.engines?.folder?.path ?? joinFolder(base, 'engines');
  return { base, models, engines, modelsInLibrary: (i.library?.folders ?? []).some((f) => samePath(f.path, models)), enginesChosen: !!i.engines?.folder, named };
}

/**
 * The library files that are a catalog model's default set, by file name and size: the model file's path when it is there,
 * and the files still to fetch. Since 2026-11-23 (found on the owner's PC: Download was offered for a model whose file was
 * already on disk) the model counts as here when its model file is, and nothing is downloaded for it: an optional file of
 * its set that is not here (a vision projector the catalog fetches by default) is listed in `extra` and said, never
 * fetched by the setup, and can be fetched under Advanced › Models. Before, one missing projector made the whole model
 * "to download".
 */
export function filesPresent(model: CatalogModel, library: LibraryReport | null): { present?: string; missing: SetFileInput[]; files: SetFileInput[]; extra?: SetFileInput[]; otherRevision?: LibraryModel; unlike?: LibraryModel } {
  const set = catalogSet(model);
  const lib: LibraryModel[] = library?.models ?? [];
  // by name and size, and (2026-11-23) never a file its set's record verified as another file (recordAllows)
  const found = (f: SetFileInput) => lib.find((m) => m.fileName.toLowerCase() === baseName(f.path).toLowerCase() && m.bytes === f.bytes && recordAllows(m, f.sha256));
  const missing = set.files.filter((f) => !found(f));
  const main = model.files.find((f) => f.role === 'model');
  const modelFile = main && set.files.length ? found({ path: main.path, bytes: main.bytes, sha256: main.sha256 ?? '' }) : undefined;
  if (modelFile) return { present: modelFile.path, missing: [], files: set.files, ...(missing.length ? { extra: missing } : {}) };
  const otherRevision = otherRevisionOf(model, library), unlike = unlikeFileOf(model, library);
  return { missing, files: set.files, ...(otherRevision ? { otherRevision } : {}), ...(unlike ? { unlike } : {}) };
}

/** What the card says of a file of the model's name that is not the catalog's (filesPresent's otherRevision and unlike), and
 * whether the download would land on it: the model's file in `folder` (the set's own sub-folder) is that very path, and
 * nothing is ever overwritten, so the download would be refused. */
export function sameNameWords(model: CatalogModel, files: ReturnType<typeof filesPresent>, folder: string | undefined): { words?: string; blocks?: string } {
  const main = model.files.find((f) => f.role === 'model');
  const x = files.otherRevision ?? files.unlike;
  if (!x || !main || model.source.kind !== 'huggingface') return {};
  const r = x.record;
  const what = files.otherRevision && r
    ? `is ${plainName(model.name)} at another revision of ${r.repo} (${r.revision.slice(0, 7)}, checked against Hugging Face's file list when it was saved), not the catalog's ${model.source.revision.slice(0, 7)} that the measured settings are for`
    : `is not the catalog's file (${x.bytes.toLocaleString('en-US')} bytes, not ${main.bytes.toLocaleString('en-US')}${r?.verified && !r.holds ? `; its set's record says it was verified, but ${r.why ?? 'it has changed since'}` : ''})`;
  const target = folder ? `${folder.replace(/[\\/]+$/, '')}\\${repoFolderName(model.source.repo)}\\${main.path.split('/').join('\\')}` : undefined;
  const lands = !!target && samePath(target, x.path);
  return {
    words: `${x.path} ${what}, so it is not used here${lands ? '' : ' and the catalog\'s file is downloaded beside the others'}.`,
    ...(lands ? { blocks: `The download would put the catalog's ${baseName(main.path)} where ${x.path} already is, and Lattice Aspect never overwrites a file. Move that file out of the folder (or choose another models folder), then press again.` } : {}),
  };
}

/** A launch profile's name as people read it (2026-11-23, one spelling everywhere): the catalog's display name without its
 * file-format words when the profile's model file is a catalog model's file (by name and size), as the one-press card, the
 * run and the list say it; else the profile's own name. A profile the one-press setup saved before 2026-11-23 is named by
 * the file's header ("Qwen3.5-9B") and reads as the catalog's "Qwen3.5 9B" through this. */
export function profileDisplayName(v: Pick<ProfileView, 'profile' | 'modelBytes'>, catalog: CatalogReport | null | undefined): string {
  if (v.profile.backend !== 'llama-cpp' || !v.modelBytes) return v.profile.name;
  const m = catalogModelsFor({ fileName: baseName(v.profile.model), bytes: v.modelBytes }, catalog)[0];
  return m ? plainName(m.name) : v.profile.name;
}

/** The server the card shows as set up: the one-click run's own profile first, then any llama.cpp profile whose server
 * answers; else, not running, the run's own profile or a llama.cpp profile whose model file is there and whose command
 * can be built. Its name is the catalog's display name when its model is a catalog model (profileDisplayName). */
export function serverOf(profiles: ProfilesReport | null, ownProfile?: string, catalog?: CatalogReport | null, library?: LibraryReport | null): OneClickServer | null {
  const llama = (profiles?.profiles ?? []).filter((v) => v.profile.backend === 'llama-cpp');
  const live = (v: ProfileView) => v.state === 'running' || v.state === 'linked' || v.state === 'starting';
  const own = llama.find((v) => v.profile.id === ownProfile);
  // the last fallback takes a startable profile whose command cannot be built too (review E1, 2026-11-25): it is set up, so
  // the card says so (and that Start is not available) rather than offering its file again as not set up
  const pick = (own && live(own) ? own : undefined) ?? llama.find(live) ?? own ?? llama.find((v) => v.startable && !!v.command && !!v.modelBytes) ?? llama.find((v) => v.startable && !!v.modelBytes);
  if (!pick) return null;
  const samePath = (a: string, b: string) => a.replace(/\//g, '\\').toLowerCase() === b.replace(/\//g, '\\').toLowerCase();
  const libMatch = library ? ggufModels(library).find((m) => samePath(m.path, pick.profile.model)) : undefined;
  const catMatch = libMatch ? catalogModelsFor(libMatch, catalog)[0] : undefined;
  const fileName = libMatch?.fileName ?? pick.profile.model.split(/[\\/]+/).pop();
  const repo = libMatch?.record?.repo ?? (catMatch?.source.kind === 'huggingface' ? catMatch.source.repo : undefined);
  const sha256 = libMatch?.record?.verified && libMatch.record.holds ? libMatch.record.sha256 : undefined;
  const evidence = fileName || repo || sha256 ? { ...(repo ? { repo } : {}), ...(fileName ? { file: fileName } : {}), ...(sha256 ? { sha256 } : {}) } : undefined;
  return {
    profileId: pick.profile.id, name: profileDisplayName(pick, catalog), state: pick.state, endpoint: pick.endpointId ?? profileEndpointId(pick.profile.id), model: aliasFor(pick.profile),
    ...(pick.detail ? { detail: pick.detail } : {}), ...(pick.state === 'failed' && pick.lines?.length ? { lines: pick.lines.slice(-6) } : {}), startable: pick.startable && !!pick.command,
    ...((pick.servedWindow ?? pick.profile.contextTokens) ? { window: pick.servedWindow ?? pick.profile.contextTokens } : {}),
    ...(ownProfile && pick.profile.id === ownProfile ? { own: true } : {}),
    ...(pick.startable && !pick.command ? { commandProblem: pick.commandProblem ?? 'its command cannot be built' } : {}),
    ...(evidence ? { evidence } : {}),
  };
}

/** A program on this PC in a few words (2026-11-22): a build Lattice Aspect installed by its label; a program detection
 * found by its file's name and its folder's name, with the full path as the tooltip. */
export function programWords(e: Pick<EngineChoice, 'program' | 'label' | 'source'>): { text: string; title?: string } {
  if (e.source === 'installed') return { text: e.label };
  const parts = e.program.split(/[\\/]+/).filter(Boolean);
  const file = parts.pop() ?? e.program, folder = parts.pop();
  return { text: folder ? `${file} in ${folder}` : file, title: e.program };
}

export const NO_CARD_WHY = 'Lattice Aspect found no graphics card with a known amount of memory on this PC, and it runs models on a graphics card, so it cannot recommend one.';
/** What a PC with no graphics card can do instead: the agents that run on their maker's servers, which need no card. */
export const NO_CARD_NEXT = 'Everything else in Lattice Aspect works without one: on Home, Start here lists the AI tools that run on their makers’ servers (Claude Code, Codex and others) and how to add one.';

/** The hardware reading as if nothing but the desktop were on its cards: no free figure, so the usual allowance for the desktop
 * is taken off the total (assumedDesktopFor). */
function idleCards(hw: HardwareProfile): HardwareProfile {
  return { ...hw, gpus: hw.gpus.map((g) => ({ ...g, dedicatedFreeBytes: { ...g.dedicatedFreeBytes, value: null } })) };
}

/**
 * The card is busy, not too small (2026-12-23): on the owner's 16 GiB card, with a game holding most of it, the tab said that
 * every model needs a card with more memory. Nothing fits what is free now, and something would with less running on it.
 * only: this model (a catalog id). undefined when no model would fit then either, or how much is free was not read.
 */
function busyCardWhy(i: OneClickInputs, only?: string): string | undefined {
  if (!i.hardware) return undefined;
  const read = countedCards(i.hardware).filter((c) => c.totalBytes !== null && c.freeBytes !== null);
  if (!read.length) return undefined;
  const idle = catalogSuggestions(i.catalog, idleCards(i.hardware), i.library, [], Number.MAX_SAFE_INTEGER, { capabilities: i.capabilities });
  const model = only ? idle.list.find((c) => c.model.id === only) : pickModel(idle, undefined)?.pick ?? idle.list[0];
  if (!model) return undefined;
  const card = read.find((c) => c.name === model.card) ?? [...read].sort((a, b) => b.totalBytes! - a.totalBytes!)[0]!;
  return `Your ${card.name} is busy: ${gib(card.freeBytes!)} of its ${gib(card.totalBytes!)} is free right now. ${plainName(model.model.name)} should fit with less running on it. Close what is using the card, such as a game, then press Check again.`;
}

/** Why nothing can be recommended, in one sentence, when the hardware reading or the catalog gives no pick. */
function noPickWhy(i: OneClickInputs, s: CatalogSuggestions): string {
  if (!i.hardware) return i.hardwareError ? `This PC's hardware could not be read (${i.hardwareError.replace(/\.$/, '')}), so Lattice Aspect cannot recommend a model. You can still choose one from the list.` : 'This PC\'s graphics card has not been read yet, so Lattice Aspect cannot recommend a model. You can still choose one from the list.';
  const cards = countedCards(i.hardware);
  // with no card there is still a true next step (2026-11-26, outside-tester readiness): the hosted tools Start here lists
  if (!cards.length) return `${NO_CARD_WHY} ${NO_CARD_NEXT}`;
  if (!s.list.length) {
    const top = [...cards].sort((a, b) => (b.totalBytes ?? 0) - (a.totalBytes ?? 0))[0]!;
    return `None of the models Lattice Aspect knows fits your ${top.name}${top.totalBytes ? ` (${gib(top.totalBytes)})` : ''}: each needs a card with more memory.`;
  }
  return 'None of the models that fit this PC has been measured yet, only estimated from published benchmarks, so none is recommended. You can still choose one from the list.';
}

/** How far a suggestion reaches on its card, for ranking: the longest window known to fit with every layer on it; 0 when
 * none is known to. */
export const reachOf = (c: Pick<CatalogSuggestion, 'window' | 'windowFits'>): number => (c.windowFits && c.window ? c.window : 0);

/**
 * The model the plan is made on (2026-11-22): the owner's pick when it is in the list (every, the whole list since
 * 2026-11-23); else, of the suggestions whose
 * headline run is measured, the one that fits the longest window on its card with every layer on it (reachOf); a tie
 * goes to the faster as measured on this card (speedHere), then to the larger. Never an estimate alone, never with no
 * hardware reading. why: one sentence saying why it was picked.
 */
export function pickModel(s: CatalogSuggestions, choice: OneClickChoice | undefined, every: readonly CatalogSuggestion[] = s.list): { pick: CatalogSuggestion; by: 'yours' | 'window'; why?: string } | null {
  // the owner's pick from the whole list (2026-11-23); the plan's own pick stays among the suggestions
  const yours = choice?.model ? every.find((c) => c.model.id === choice.model) : undefined;
  if (yours) return { pick: yours, by: 'yours' };
  if (!s.read) return null;
  const measured = s.list.filter((c) => c.best?.kind === 'measured');
  if (!measured.length) return null;
  const speed = (c: CatalogSuggestion) => speedHere(c) ?? -1;
  const ranked = [...measured].sort((a, b) => reachOf(b) - reachOf(a) || speed(b) - speed(a) || b.bytes - a.bytes);
  const top = ranked[0]!, reach = reachOf(top);
  const on = top.card ? `your ${top.card}` : 'your graphics card';
  if (!reach) return { pick: top, by: 'window', why: `Lattice Aspect picked it because it was measured ${top.best?.match === 'this-card' ? 'on this very card' : 'on a card like yours'}; no model could yet be shown to fit a window on ${on} with every layer on it.` };
  const tied = ranked.filter((c) => c !== top && reachOf(c) === reach);
  // how its window's need is known (measured, between two measurements, an estimate), and plainly when only a short one fits
  const at = top.ladder.options.find((o) => o.tokens === reach);
  const basis = (at ? windowHow(at) : '').replace(/^estimate/, 'an estimate') || 'an estimate';
  const shortOnly = reach <= SHORT_WINDOW && top.ladder.options.every((o) => o.tokens <= reach || o.known);
  const lead = shortOnly
    ? `Lattice Aspect picked it because, of the models measured, it can keep the most in mind on ${on}, though only a short window fits: ${tokens(reach)} tokens with every layer on the card (${basis}), fine for a chat but too small for long work`
    : `Lattice Aspect picked it because, of the models measured, it can keep the most in mind on ${on}: ${tokens(reach)} tokens with every layer on the card (${basis})`;
  if (!tied.length) return { pick: top, by: 'window', why: `${lead}.` };
  const others = tied.map((c) => plainName(c.model.name));
  const two = tied.length === 1;
  const by = speed(top) > Math.max(...tied.map(speed)) ? `it was the ${two ? 'faster of the two' : 'fastest of them'} as measured on this card` : `it is the ${two ? 'larger of the two' : 'largest of them'}`;
  return { pick: top, by: 'window', why: `${lead}, as can ${others.length === 1 ? others[0] : `${others.slice(0, -1).join(', ')} and ${others[others.length - 1]}`}, and ${by}.` };
}

/** What the plan is made on: the model, its files here and still to fetch, its windows on its card and the window set, its
 * figure, the catalog profile (a catalog model's), how it was picked, and where it is from (a model from Hugging Face). */
interface Subject {
  id: string;
  fullName: string;
  bytes: number;
  files: { present?: string; missing: SetFileInput[]; extra?: SetFileInput[] };
  ladder: WindowLadder;
  loaded?: string;
  window: number;
  card?: string;
  words: { figure?: string; phrase: string; note?: string };
  profile?: { id: string; name: string };
  by: 'yours' | 'window';
  why?: string;
  source?: { repo: string; label: string; licence: string | null };
  /** A file of its name in the library that is not the catalog's (sameNameWords): said, and a block when the download would
   * land on it. */
  sameName?: { words?: string; blocks?: string };
  /** The flash-attention decision the ladder (and so the window) was judged with: the run launches with exactly it (P3). */
  flashAttention: FlashAttentionPlan;
}

/** The owner's window when it is on the ladder, else the longest that fits. */
const windowOf = (ladder: WindowLadder, asked: number | undefined): number => (asked !== undefined && ladder.options.some((o) => o.tokens === asked) ? asked : ladder.chosen);

/**
 * Check an explicitly requested window against the ladder (M3, 2026-11-25):
 *  - a window not on the ladder is refused, never silently replaced by another;
 *  - a window known not to fit is refused, whoever asks, in one-click's words;
 *  - a tight window starts only when the owner chose it on the page (agents and voice are refused).
 */
export function windowRequestProblem(i: { asked: number | undefined; ladder: WindowLadder; cardName?: string; ownerPage: boolean }): string | undefined {
  if (i.asked === undefined) return undefined;
  const row = i.ladder.options.find((o) => o.tokens === i.asked);
  const on = i.cardName ? `your ${i.cardName}` : 'this card';
  if (!row) {
    const offered = i.ladder.options.map((o) => tokens(o.tokens)).join(', ');
    return `${tokens(i.asked)} tokens is not one of the windows offered for this model${offered ? ` (${offered})` : ''}. Choose one of those windows, or leave the window out to use the longest that fits.`;
  }
  if (row.known && !row.fits) {
    if (i.ladder.fits) return `${tokens(i.asked)} tokens does not fit ${on} with every layer on it. Choose a window that fits (up to ${tokens(i.ladder.chosen)} tokens), or leave the window out.`;
    if (i.ladder.options.some((o) => o.tight)) return `${tokens(i.asked)} tokens does not fit ${on} with every layer on it. Choose a smaller model, or choose the tight window on the model's page if you want to try it.`;
    return `No window fits ${on} plainly: ${tokens(i.asked)} tokens is unlikely to fit. Choose a smaller model.`;
  }
  if (row.tight && !i.ownerPage) {
    return `No window fits ${on} plainly: ${tokens(i.asked)} tokens is tight, may spill. Only the owner can choose a tight window on the model's page.`;
  }
  return undefined;
}

/** A catalog model: the owner's pick or the plan's (pickModel); its profile and figure follow the window. */
function catalogSubject(i: OneClickInputs, suggestions: CatalogSuggestions, every: readonly CatalogSuggestion[]): Subject | null {
  const picked = pickModel(suggestions, i.choice, every);
  if (!picked) return null;
  const { pick, by } = picked;
  const m = pick.model as Placed<CatalogModel>;
  const window = windowOf(pick.ladder, i.choice?.window);
  const at = profileAt(i.catalog, m.id, i.hardware, window) ?? { profile: pick.profile, best: pick.best };
  const files = filesPresent(m, i.library), sameName = files.present ? {} : sameNameWords(m, files, i.folders.models);
  return { id: m.id, fullName: m.name, bytes: pick.bytes, files, ...(sameName.words ? { sameName } : {}), ladder: pick.ladder, window, ...(pick.card ? { card: pick.card } : {}), words: figureWords(at.best, window), profile: { id: at.profile.id, name: at.profile.name }, by, ...(picked.why ? { why: picked.why } : {}), ...(pick.loaded ? { loaded: pick.loaded } : {}), flashAttention: pick.flashAttention };
}

/** The run's id for a model from Hugging Face's library: its repository and choice. */
export const hubModelId = (h: Pick<HubPick, 'repo' | 'choice'>): string => `hf:${h.repo}:${h.choice}`;

/** Parent directory of a file path, matching besideProjector and serverDraft for both root and subfolder quantisations. */
const parentDir = (p: string) => p.replace(/\//g, '\\').replace(/\\+$/, '').replace(/\\[^\\]*$/, '');

/** A model from Hugging Face's library (2026-11-22): its card by its size, its windows from the layer facts read for it (the
 * library file's own header once it is downloaded) and the model's own limit, no catalog profile and no figure. Not without a
 * hardware reading with a card that counts: no window could be judged. */
function hubSubject(i: OneClickInputs, h: HubPick): Subject | null {
  if (!i.hardware || !countedCards(i.hardware).length) return null;
  const bytes = h.files.reduce((n, f) => n + f.bytes, 0);
  const here = hubFilesPresent(h, i.library);
  // N1 (2026-11-25): count a vision projector already lying where set-up will load this model (matching besideProjector and serverDraft)
  const first = h.files[0], file = first ? { fileName: baseName(first.path), bytes: first.bytes } : undefined;
  const landsIn = here.present
    ? parentDir(here.present)
    : first?.path
      ? parentDir(`${i.folders.models}\\${repoFolderName(h.repo)}\\${first.path}`)
      : `${i.folders.models}\\${repoFolderName(h.repo)}`;
  const loadBytes = bytes + projectorBytesIn(i.library?.models, landsIn);
  // the memory our own server of this very file holds is counted back for it (2026-11-23)
  const hw = i.held?.length ? freedFor(i.hardware, i.held, file) : i.hardware;
  const card = chooseCard({ header: null }, loadBytes, hw, undefined).card;
  const singleFile = h.files.length === 1 && first?.sha256 ? { bytes, sha256: first.sha256 } : undefined;
  const faPlan = planFlashAttention({ capabilities: i.capabilities });
  const ladder = windowLadder({ bytes: loadBytes, facts: here.libraryFile?.header?.facts ?? h.facts, ...(h.contextMax ? { catalogMax: h.contextMax } : {}), ...(card ? { card } : {}), hw, ...(singleFile ? { file: singleFile } : {}), ...(faPlan.value ? { flashAttention: faPlan.value } : {}), stepDown: true });
  const window = windowOf(ladder, i.choice?.window);
  const loaded = i.held?.length ? heldWords(i.held, card?.id, file) : undefined;
  return {
    id: hubModelId(h), fullName: h.fullName, bytes, files: { ...(here.present ? { present: here.present } : {}), missing: here.missing }, ladder, window, ...(card ? { card: card.name } : {}),
    words: { phrase: NOT_MEASURED }, by: 'yours', source: { repo: h.repo, label: h.label, licence: h.licence }, ...(loaded ? { loaded } : {}), flashAttention: faPlan,
  };
}

/** The library's own prefix for a model file chosen from the card's list (2026-11-23). */
export const LIBRARY_PICK = 'file:';
const libraryId = (m: Pick<LibraryModel, 'id'>) => `${LIBRARY_PICK}${m.id}`;

/** The model files of the library a server can run that are no catalog model's file (a catalog model's file is listed as
 * that catalog model) and whose weights fit one card here. */
function libraryFiles(i: Pick<OneClickInputs, 'library' | 'catalog' | 'hardware' | 'capabilities'>): LibraryModel[] {
  if (!i.hardware) return [];
  const faPlan = planFlashAttention({ capabilities: i.capabilities });
  return ggufModels(i.library).filter((m) => {
    if (catalogModelsFor(m, i.catalog).length) return false;
    const f = m.header?.facts;
    const singleSha = !(m.parts.expected && m.parts.expected > 1) && m.record?.verified && m.record.holds ? m.record.sha256 : null;
    return modelFit(
      { bytes: m.bytes, sha256: singleSha, quantization: f?.quantization ?? null, architecture: f?.architecture ?? null, hybrid: f?.hybrid ?? null, arch: null, contextLength: f?.contextLength ?? null },
      i.hardware,
      { ...(faPlan.value ? { flashAttention: faPlan.value } : {}) },
    ).verdict === 'one-card';
  });
}

/** A model file of the library that is no catalog model's file (2026-11-23): already here, its card by its size (or the one
 * chosen), its windows from its own header, no catalog profile and no figure. Not without a card that counts. */
function librarySubject(i: OneClickInputs, id: string): Subject | null {
  const m = libraryFiles(i).find((x) => libraryId(x) === id);
  if (!m || !i.hardware || !countedCards(i.hardware).length) return null;
  const file = { fileName: m.fileName, bytes: m.bytes };
  const loadBytes = m.bytes + projectorBytesIn(i.library?.models, parentDir(m.path));
  const hw = i.held?.length ? freedFor(i.hardware, i.held, file) : i.hardware;
  const card = chooseCard(m, loadBytes, hw, undefined).card;
  const verifiedFile = !(m.parts.expected && m.parts.expected > 1) && m.record?.verified && m.record.holds ? { bytes: m.bytes, sha256: m.record.sha256 } : undefined;
  const faPlan = planFlashAttention({ capabilities: i.capabilities });
  const ladder = windowLadder({ bytes: loadBytes, facts: m.header?.facts ?? null, ...(card ? { card } : {}), hw, ...(verifiedFile ? { file: verifiedFile } : {}), ...(faPlan.value ? { flashAttention: faPlan.value } : {}), stepDown: true });
  const loaded = i.held?.length ? heldWords(i.held, card?.id, file) : undefined;
  return { id, fullName: fileModelName(m), bytes: m.bytes, files: { present: m.path, missing: [] }, ladder, window: windowOf(ladder, i.choice?.window), ...(card ? { card: card.name } : {}), words: { phrase: NOT_MEASURED }, by: 'yours', ...(loaded ? { loaded } : {}), flashAttention: faPlan };
}

/** A library file's name for people: its header's own name, else its file name, without ".gguf". */
const fileModelName = (m: LibraryModel): string => modelName(m).replace(/\.gguf$/i, '');

/** The card's list (2026-11-23): every catalog model that fits a card here and every library file that does, largest first. */
function picksOf(i: OneClickInputs, every: CatalogSuggestions): OneClickPick[] {
  const catalog = every.list.map((c): OneClickPick => {
    const words = figureWords(c.best, c.window ?? 0);
    const windowTight = !c.windowFits && c.ladder.options.some((o) => o.tight) ? true as const : undefined;
    return { id: c.model.id, kind: 'catalog', name: c.model.name, bytes: c.bytes, ...(c.here ? { here: c.here } : {}), ...(c.card ? { card: c.card } : {}), ...(c.window ? { window: c.window } : {}), ...(c.windowFits !== undefined ? { windowFits: c.windowFits } : {}), ...(windowTight ? { windowTight } : {}), ...(words.figure ? { figure: words.figure } : {}), phrase: words.phrase };
  });
  const faPlan = planFlashAttention({ capabilities: i.capabilities });
  const files = libraryFiles(i).map((m): OneClickPick => {
    const loadBytes = m.bytes + projectorBytesIn(i.library?.models, parentDir(m.path));
    const card = chooseCard(m, loadBytes, i.hardware, undefined).card;
    const verifiedFile = !(m.parts.expected && m.parts.expected > 1) && m.record?.verified && m.record.holds ? { bytes: m.bytes, sha256: m.record.sha256 } : undefined;
    const ladder = windowLadder({ bytes: loadBytes, facts: m.header?.facts ?? null, ...(card ? { card } : {}), hw: i.hardware, ...(verifiedFile ? { file: verifiedFile } : {}), ...(faPlan.value ? { flashAttention: faPlan.value } : {}), stepDown: true });
    const windowTight = !ladder.fits && ladder.options.some((o) => o.tight) ? true as const : undefined;
    return { id: libraryId(m), kind: 'library', name: fileModelName(m), bytes: m.bytes, here: m.path, ...(card ? { card: card.name } : {}), window: ladder.chosen, windowFits: ladder.fits, ...(windowTight ? { windowTight } : {}), phrase: NOT_MEASURED };
  });
  return [...catalog, ...files].sort((a, b) => b.bytes - a.bytes);
}

/** The plan: every choice made, each step with its size, the space each drive needs, and why it cannot start when it cannot. */
export function planOneClick(i0: OneClickInputs): OneClickPlan {
  // the card the owner chose (2026-11-23): every judgement below is made on a reading holding that card alone
  const cards: OneClickCard[] = i0.hardware ? countedCards(i0.hardware).map((c) => ({ id: c.id, name: c.name, short: shortCardName(c.name), totalBytes: c.totalBytes, freeBytes: c.freeBytes })) : [];
  const asked = i0.choice?.card ? resolveCard(i0.hardware, i0.choice.card) : undefined;
  const cardProblem = i0.choice?.card && !asked ? `"${i0.choice.card.slice(0, 80)}" is not one of this PC's graphics cards${cards.length ? ` (${cards.map((c) => c.short).join(', ')})` : ''}, so the card was chosen as usual.` : undefined;
  const i: OneClickInputs = asked && i0.hardware ? { ...i0, hardware: pinCard(i0.hardware, asked.id) } : i0;
  const suggestions = catalogSuggestions(i.catalog, i.hardware, i.library, i.held ?? [], undefined, { capabilities: i.capabilities });
  const every = catalogSuggestions(i.catalog, i.hardware, i.library, i.held ?? [], Number.MAX_SAFE_INTEGER, { capabilities: i.capabilities });
  const base: Pick<OneClickPlan, 'folders' | 'steps' | 'downloadBytes' | 'space' | 'suggestions' | 'choices' | 'cards' | 'cardChosen' | 'cardProblem'> = {
    folders: i.folders, steps: [], downloadBytes: 0, space: [], suggestions, choices: picksOf(i, every), cards, ...(asked ? { cardChosen: asked.id } : {}), ...(cardProblem ? { cardProblem } : {}),
  };
  if (!i.catalog || !i.engines || !i.library || !i.profiles) return { state: 'reading', ...base };
  // a server already set up is the card's status, whichever way its model was picked (2026-11-22: a run for a model picked
  // from the list went back to the offer when it finished); another model is set up only when asked from the status card
  const server = serverOf(i.profiles, i.ownProfile, i.catalog, i.library);
  if (server && !i.choice?.another) return { state: 'server', server, ...base };
  const named = !i.hubPick ? i.choice?.model : undefined;
  const subject = i.hubPick ? hubSubject(i, i.hubPick) : named?.startsWith(LIBRARY_PICK) ? librarySubject(i, named) : catalogSubject(i, suggestions, every.list);
  // a model the owner named is planned as itself or not at all (2026-11-23, list 3 real use: Qwen3.5 4B asked, Qwen3.6 35B
  // A3B planned): never another model in its place
  if (named && subject?.id !== named) {
    const lib = ggufModels(i.library).find((m) => libraryId(m) === named);
    const what = i.catalog.catalog.models.find((m) => m.id === named)?.name ?? (lib ? fileModelName(lib) : 'That model');
    const on = asked ? `your ${asked.name}` : 'any graphics card on this PC';
    const busy = asked ? undefined : busyCardWhy(i, named);
    if (busy) return { state: 'none', why: busy, cardBusy: true, ...(server ? { server } : {}), ...base };
    return { state: 'none', why: `${plainName(what)} does not fit ${on} with every layer on it, so it cannot be set up in one click${asked ? ' there' : ''}. Choose another model${asked ? ' or another card' : ''}.`, ...(server ? { server } : {}), ...base };
  }
  const cardBusy = !subject && !i.hubPick && !suggestions.list.length ? busyCardWhy(i) : undefined;
  if (cardBusy) return { state: 'none', why: cardBusy, cardBusy: true, ...base };
  if (!subject) return { state: 'none', why: i.hubPick ? 'This PC\'s graphics card has not been read, or none with a known amount of memory counts, so how long a window fits cannot be judged. Read this PC on the Hardware tab under Advanced, then try again.' : noPickWhy(i, suggestions), ...base };
  const { files, ladder, window, words, by } = subject;
  const missingBytes = files.missing.reduce((n, f) => n + f.bytes, 0);
  const cardName = subject.card;
  // the program: one already on this PC, else the shipped Vulkan build
  const choices: EngineChoice[] = engineChoices(i.engines, i.detection);
  const have = choices[0];
  const program = have ? programWords(have) : undefined;
  const row = i.engines.engines.find((e) => e.id === SUGGESTED_ENGINE);
  const checked = row?.check?.tag && row.check.assets?.length ? row.check.assets.reduce((n, a) => n + a.bytes, 0) : undefined;
  const engine: OneClickPlan['engine'] = have ? { have: true, label: have.label, program: have.program, short: program!.text } : { have: false, id: SUGGESTED_ENGINE, name: row?.name ?? 'llama.cpp server (Vulkan)', bytes: checked ?? ENGINE_TYPICAL_BYTES, exact: checked !== undefined };
  const name = plainName(subject.fullName);
  const engineBytes = engine.have ? 0 : engine.bytes;
  const engineSize = engine.have ? '' : engine.exact ? sizeText(engine.bytes) : `about ${sizeText(engine.bytes)}`;
  const f = i.folders;
  // the profile step is skipped when a launch profile already runs this file with a usable program
  const existing = files.present ? (i.profiles.profiles ?? []).find((v) => v.profile.backend === 'llama-cpp' && samePath(v.profile.model, files.present) && choices.some((c) => samePath(c.program, v.profile.executable))) : undefined;
  // the folders made on the press: the models folder when a file is to be fetched into a folder not in the library, the
  // engines folder when the program is to be installed and none is chosen
  const make = [...(files.missing.length && !f.modelsInLibrary ? [`${f.models} for the model`] : []), ...(!have && !f.enginesChosen ? [`${f.engines} for the program that runs it`] : [])];
  const steps: PlannedStep[] = [
    { id: 'folders', does: make.length ? `Make ${make.join(' and ')}.` : 'Use the folders already set up.', ...(make.length ? {} : { skip: 'The folders are already set up.' }) },
    have
      ? { id: 'engine', does: 'Get the program that runs the model.', skip: `Already on this PC: ${program!.text}.`, ...(program!.title ? { title: program!.title } : {}) }
      : { id: 'engine', does: `Get llama.cpp, the free program that runs the model: the newest build for graphics cards of every make, from its publisher's GitHub page (${engineSize}).`, bytes: engineBytes },
    files.missing.length
      ? { id: 'model', does: `Download ${name} (${sizeText(missingBytes)}${missingBytes < subject.bytes ? ` of ${sizeText(subject.bytes)}` : ''}) from Hugging Face${subject.source ? `, ${subject.source.label} from ${subject.source.repo}` : ''}, and check every file is exactly the one published.`, bytes: missingBytes }
      : { id: 'model', does: `Use ${name}, already on this PC.`, skip: `${files.extra?.length ? 'Its model file is' : 'Its files are'} already in the model library: ${files.present}.` },
    existing
      ? { id: 'profile', does: 'Save how it runs.', skip: `Already saved as ${existing.profile.name}.` }
      : { id: 'profile', does: `Save how it runs: ${tokens(window)} tokens of conversation it can keep in mind${ladder.max ? '' : ' (lowered to the model\'s own limit once its file is read, if that is less)'}, everything on ${cardName ? `your ${cardName}` : 'your graphics card'}.` },
    { id: 'start', does: 'Start it on this PC, where only this PC can reach it.' },
    { id: 'connect', does: 'Connect it, so a new conversation can use it.' },
  ];
  // the free space each drive needs: the model still to fetch, the program's room, and a margin on each drive written to
  const need = new Map<string, number>();
  const add = (drive: string, n: number) => need.set(drive, (need.get(drive) ?? 0) + n);
  const modelsDrive = i.space.models?.drive ?? driveOf(f.models), enginesDrive = i.space.engines?.drive ?? driveOf(f.engines);
  if (missingBytes) add(modelsDrive, missingBytes);
  if (!have) add(enginesDrive, ENGINE_ROOM_BYTES);
  const freeOf = (drive: string) => (i.space.models && i.space.models.drive === drive ? i.space.models.freeBytes : i.space.engines && i.space.engines.drive === drive ? i.space.engines.freeBytes : null);
  const space = [...need.entries()].map(([drive, bytes]) => {
    const needBytes = bytes + ONECLICK_MARGIN_BYTES, freeBytes = freeOf(drive);
    return { drive, needBytes, freeBytes, enough: freeBytes === null ? null : freeBytes >= needBytes };
  });
  const short = space.find((d) => d.enough === false);
  const busy = installActive(i.engines.install) ? `An install of ${i.engines.install!.engineName} is running under Advanced: Set it up can start once it ends.`
    : setActive(i.library.set) || downloadActive(i.library.download) ? 'A model download is running under Advanced: Set it up can start once it ends.'
      : undefined;
  const chosenOpt = ladder.options.find((o) => o.tokens === window);
  const windowProblem = windowRequestProblem({ asked: i.choice?.window, ladder, ...(cardName ? { cardName } : {}), ownerPage: i.ownerPage !== false });
  // R1 (2026-11-24): never auto-land on a tight or non-fitting window. If nothing fits plainly and the ladder knows
  // the chosen window's memory, block one-click until the owner explicitly picks a window above (or chooses a smaller model).
  const windowNeedsChoice = !ladder.fits && !!chosenOpt?.known && i.choice?.window === undefined ? true as const : undefined;
  const tightBlock = windowNeedsChoice
    ? chosenOpt?.tight
      ? `No window fits ${cardName ? `your ${cardName}` : 'this card'} plainly: only ${tokens(window)} tokens fits, and it is tight, may spill. Choose that window above if you want to try it, or choose a smaller model.`
      : `No window fits ${cardName ? `your ${cardName}` : 'this card'} plainly: ${tokens(window)} tokens is unlikely to fit. Choose a smaller file or a smaller model.`
    : undefined;
  const blocked = i.paused ? `${i.paused.replace(/\s+$/, '')} Set it up can start once Lattice Aspect is resumed.`
    : busy ?? subject.sameName?.blocks ?? windowProblem ?? tightBlock ?? (short ? `There is not enough free space on ${short.drive} for this: it needs ${sizeText(short.needBytes)} and has ${sizeText(short.freeBytes!)}. Change the folder to one on a drive with more room, or choose a smaller model.` : undefined);
  const offerFa = planFlashAttention({ capabilities: i.capabilities });
  return {
    state: 'offer',
    model: {
      id: subject.id, name, fullName: subject.fullName, ...(words.figure ? { figure: words.figure } : {}), phrase: words.phrase, ...(words.note ? { figureNote: words.note } : {}),
      window, windowDefault: ladder.chosen, windows: ladder.options.map(cardWindow), windowMax: ladder.max, windowNote: ladder.note, ...(windowNeedsChoice ? { windowNeedsChoice } : {}), ...(offerFa.note ? { flashAttentionNote: offerFa.note } : {}), flashAttention: subject.flashAttention,
      ...(subject.profile ? { profile: subject.profile.id, profileName: subject.profile.name } : {}), bytes: subject.bytes, missingBytes, ...(files.present ? { present: files.present } : {}), picked: by, ...(subject.why ? { pickedWhy: subject.why } : {}),
      ...(subject.source ? { source: subject.source } : {}), ...(subject.loaded ? { loaded: subject.loaded } : {}),
      ...(subject.sameName?.words ? { sameName: subject.sameName.words } : {}),
      ...(files.extra?.length ? { extra: `${files.extra.length === 1 ? `Its ${extraWord(files.extra[0]!.path)} (${sizeText(files.extra[0]!.bytes)}) is` : `${files.extra.length} optional files of its set (${sizeText(files.extra.reduce((n, f) => n + f.bytes, 0))}) are`} not on this PC, so nothing is downloaded for ${files.extra.length === 1 ? 'it' : 'them'}${files.extra.some((f) => /mmproj/i.test(f.path)) ? ' and image input stays off' : ''}. Advanced › Models can fetch ${files.extra.length === 1 ? 'it' : 'them'} later.` } : {}),
    },
    ...(cardName ? { card: cardName } : {}), engine, folders: f, steps, downloadBytes: missingBytes + engineBytes, space, ...(blocked ? { blocked } : {}), suggestions,
    choices: base.choices, cards, ...(asked ? { cardChosen: asked.id } : {}), ...(cardProblem ? { cardProblem } : {}),
    // asked as another model beside one set up: that one too, so the card can go back to its status
    ...(server ? { server } : {}),
  };
}

/** The plan's window checked against the model's own maximum once its file is there (2026-11-22, the run's profile step):
 * above it, it is lowered to it, with one sentence saying so. With no window from the plan (a run from before the window
 * choice), the walk's own choice stands. */
export function windowForFile(window: number | undefined, max: number | null | undefined, fallback: number): { window: number; lowered?: string } {
  const w = window ?? fallback;
  if (max && max > 0 && w > max) return { window: max, lowered: `The model's own limit, read from its file, is ${tokens(max)} tokens, so the window was lowered from ${tokens(w)} to ${tokens(max)}.` };
  return { window: w };
}

/**
 * Check the launch window against the model file's real header and on-disk memory judgement (M3 & L3, 2026-11-25):
 * - Every run (fresh, unjudged, or resumed) is checked against `draft.windows` whenever the draft has memory judgements:
 *   - A window not on the ladder (unless clamped to the model's own limit) is refused, never silently replaced.
 *   - A window known not to fit on disk: if explicitly chosen (`windowChosen`), refused; if automatic (unjudged or
 *     pre-judged that no longer fits on disk, e.g. a beside projector), stepped down to the largest plain fit or refused.
 *   - A tight window on disk: allowed only when the owner explicitly chose it on the page (`windowChosen && windowOwner`);
 *     otherwise stepped down to a plain fit (when automatic) or refused in one-click's words.
 *   - A plain-fitting window is kept (clamped to `max`); an unjudged automatic run picks the longest plain fit on disk.
 * - A resumed run from before the window choice (`runWindow === undefined`) picks a plain fit from `draft` or refuses.
 * - When `draft.windows` has no memory judgement (`!anyKnown`), `runWindow` is kept clamped only to `max`.
 */
export function resolveProfileWindow(i: {
  runWindow: number | undefined;
  windowChosen?: boolean;
  windowOwner?: boolean;
  windowUnjudged?: boolean;
  max: number | null | undefined;
  draft: Pick<ServerDraft, 'windows' | 'contextTokens' | 'windowNeedsChoice' | 'windowNote' | 'card'>;
}): { window: number; note?: string } | { refused: string } {
  const { runWindow, windowChosen, windowOwner, windowUnjudged, max, draft } = i;
  const plainBest = draft.windows.find((w) => w.fits && !w.tight);
  const anyKnown = draft.windows.some((w) => w.known);
  const smallest = draft.windows[draft.windows.length - 1];
  const tightTop = draft.windows.find((w) => w.tight);
  const on = draft.card ? `your ${draft.card}` : 'this card';
  const refuse = (prefix: string): { refused: string } => {
    if (tightTop) return { refused: `${prefix}No window fits ${on} plainly: only ${tokens(tightTop.tokens)} tokens fits, and it is tight, may spill. Set it up with that window under Advanced › Servers if you want to try it, or choose a smaller model.` };
    if (smallest) return { refused: `${prefix}No window fits ${on} plainly: ${tokens(smallest.tokens)} tokens is unlikely to fit. Choose a smaller model, or set it up by hand under Advanced › Servers.` };
    return { refused: `${prefix}${draft.windowNote || 'No window was chosen for this run, and none fits this card plainly. Choose a window and try again.'}` };
  };
  if (runWindow === undefined) {
    if (plainBest) {
      const c = windowForFile(plainBest.tokens, max, plainBest.tokens);
      return { window: c.window, ...(c.lowered ? { note: c.lowered } : {}) };
    }
    if (anyKnown) return refuse('');
    if (!draft.windowNeedsChoice && draft.contextTokens !== undefined) {
      const c = windowForFile(draft.contextTokens, max, draft.contextTokens);
      return { window: c.window, ...(c.lowered ? { note: c.lowered } : {}) };
    }
    return refuse('');
  }
  const c = windowForFile(runWindow, max, runWindow);
  if (!anyKnown) return { window: c.window, ...(c.lowered ? { note: c.lowered } : {}) };
  const row = draft.windows.find((w) => w.tokens === c.window);
  // Off-ladder window (not produced by clamping to the model's own limit): never silently replaced
  if (!row && !c.lowered) {
    const offered = draft.windows.map((o) => tokens(o.tokens)).join(', ');
    return { refused: `${tokens(c.window)} tokens is not one of the windows offered for this model${offered ? ` (${offered})` : ''}. Choose one of those windows, or leave the window out to use the longest that fits.` };
  }
  // Known not to fit on disk
  if (row && row.known && !row.fits) {
    if (windowChosen) {
      if (plainBest) return { refused: `${tokens(c.window)} tokens does not fit ${on} with every layer on it. Choose a window that fits (up to ${tokens(plainBest.tokens)} tokens), or leave the window out.` };
      if (tightTop) return { refused: `${tokens(c.window)} tokens does not fit ${on} with every layer on it. Choose a smaller model, or choose the tight window on the model's page if you want to try it.` };
      return { refused: `${windowUnjudged ? 'After reading the downloaded file\'s layout: ' : ''}No window fits ${on} plainly: ${tokens(c.window)} tokens is unlikely to fit. Choose a smaller model.` };
    }
    if (plainBest) {
      const b = windowForFile(plainBest.tokens, max, plainBest.tokens);
      const lead = windowUnjudged
        ? `After reading the downloaded file's layout, the window was set to ${tokens(b.window)} tokens instead of ${tokens(runWindow)} tokens.`
        : `On disk, ${tokens(runWindow)} tokens does not fit ${on}, so the window was lowered to ${tokens(b.window)} tokens.`;
      return { window: b.window, note: `${lead}${b.lowered ? ` ${b.lowered}` : ''}` };
    }
    return refuse(windowUnjudged ? 'After reading the downloaded file\'s layout: ' : '');
  }
  // Tight window on disk: allowed only when explicitly chosen by the owner on the model's page
  if (row && row.tight) {
    if (windowChosen && windowOwner) return { window: c.window, ...(c.lowered ? { note: c.lowered } : {}) };
    if (windowChosen) return { refused: `No window fits ${on} plainly: ${tokens(c.window)} tokens is tight, may spill. Only the owner can choose a tight window on the model's page.` };
    if (plainBest) {
      const b = windowForFile(plainBest.tokens, max, plainBest.tokens);
      const lead = windowUnjudged
        ? `After reading the downloaded file's layout, the window was set to ${tokens(b.window)} tokens instead of ${tokens(runWindow)} tokens.`
        : `On disk, ${tokens(runWindow)} tokens is tight, may spill on ${on}, so the window was lowered to ${tokens(b.window)} tokens.`;
      return { window: b.window, note: `${lead}${b.lowered ? ` ${b.lowered}` : ''}` };
    }
    return refuse(windowUnjudged ? 'After reading the downloaded file\'s layout: ' : '');
  }
  // Unjudged automatic run whose on-disk header reveals a longer plain fit: use the longest plain fit
  if (windowUnjudged && !windowChosen && plainBest) {
    const b = windowForFile(plainBest.tokens, max, plainBest.tokens);
    if (b.window !== runWindow) {
      return { window: b.window, note: `After reading the downloaded file's layout, the window was set to ${tokens(b.window)} tokens instead of ${tokens(runWindow)} tokens.${b.lowered ? ` ${b.lowered}` : ''}` };
    }
    return { window: b.window, ...(b.lowered ? { note: b.lowered } : {}) };
  }
  return { window: c.window, ...(c.lowered ? { note: c.lowered } : {}) };
}

// ---------------------------------------------------------------------------------------------------- the run, as shown

/** running: a step is under way. done: every step done or skipped. failed: a step failed (detail names it). cancelled: the
 * owner pressed Cancel. stopped: Lattice Aspect closed while it ran, or it was paused. Try again resumes at the step
 * that did not finish. */
export type OneClickRunState = 'running' | 'done' | 'failed' | 'cancelled' | 'stopped';
export type OneClickStepState = 'waiting' | 'running' | 'done' | 'skipped' | 'failed' | 'stopped';
export const oneClickActive = (r?: OneClickRunView | null): boolean => !!r && r.state === 'running';

/** What one step carries forward to the next: the program, the model file, the launch profile and its endpoint, and the
 * window the profile was saved with. */
export interface OneClickFacts { program?: string; modelPath?: string; profileId?: string; endpoint?: string; alias?: string; window?: number }

export interface OneClickRunView {
  id: string;
  state: OneClickRunState;
  /** The step under way, or the one that did not finish; null once done. */
  step: OneClickStepId | null;
  model: { id: string; name: string };
  folders: { models: string; engines: string };
  /** The window the plan chose (the owner's, or the longest that fits); the run checks it against the file's header. */
  window?: number;
  /** True when the caller explicitly asked for `window` and it matched the planned window (M3). */
  windowChosen?: true;
  /** True when the owner explicitly chose `window` on the model's page (required to run a tight window, M3). */
  windowOwner?: true;
  /** True when the plan could not judge `window` before downloading (header unread); the profile step re-judges it on disk. */
  windowUnjudged?: true;
  /** A model from Hugging Face's library (2026-11-22): the files the model step fetches as a set, with their sizes and
   * SHA-256 from Hugging Face's file list, at the pinned commit. */
  hub?: HubPick;
  /** The card the owner chose (2026-11-23): the server is saved on it, or the run stops saying why; never another card. */
  card?: { id: string; name: string };
  /** A model file of the library chosen from the card's list (2026-11-23): its path; nothing is fetched for it. */
  file?: string;
  /** The flash-attention decision the plan judged the window with (P3, 2026-11-24): the profile step launches with it. */
  flashAttention?: FlashAttentionPlan;
  /** title: a full path the step's line stands for (its tooltip). */
  steps: Array<{ id: OneClickStepId; state: OneClickStepState; detail?: string; title?: string; progress?: { doneBytes: number; totalBytes: number | null; what?: string } }>;
  /** A failure, a cancel or a stop: one sentence that names the step. */
  detail?: string;
  facts: OneClickFacts;
  startedAt: string;
  endedAt?: string;
}

/** What GET /api/local/oneclick answers: the plan for this PC (and the owner's choice), the run, current or last, and why
 * a folder the owner named was not used (the plan then uses the default). */
export interface OneClickReport { plan: OneClickPlan; run: OneClickRunView | null; folderProblem?: string }
