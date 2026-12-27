import type { FileKind, RunState } from './local-media-generate.js';
import type { FileMatch, MediaCardInfo, Readiness, Recipe, RecipeKind, StudioShown, StudioValues } from './local-media-recipes.js';
import type { FetchView, RecipeFetchPlan } from './local-media-fetch.js';
import type { StartAnswers } from './machines.js';

/**
 * Creative Studio, what the page and the service say to each other (2026-11-22; docs/LOCAL-MEDIA.md, "Creative Studio";
 * shared/local-media-recipes.ts says what a recipe is). A Studio run is a run of the module's own run store
 * (server/local-media/generate.ts) marked with what Creative Studio needs to show it again: its recipe, prompt and values.
 * Its files are read from disk (the install's ComfyUI\output folder), so a result stays in the gallery after ComfyUI stops,
 * as long as its file is there.
 */

/** How many Studio results the run store keeps (the Generate tab keeps its own last 20 beside them). */
export const STUDIO_KEEP = 200;
/** How often the page reads the Studio's report while something is being made. */
export const STUDIO_POLL_MS = 1_500;
/** Where a recipe's save node writes, under ComfyUI's output folder. */
export const STUDIO_SUBFOLDER = 'studio';

export const NO_COMFY_TEXT = 'No ComfyUI is set up on this PC yet: add yours under Setup, and Creative Studio starts it for you from then on.';

/** What a Studio run carries in the run store, beside the run's own record. */
export interface StudioMeta {
  recipe: string;
  recipeName: string;
  kind: RecipeKind;
  prompt: string;
  values: StudioValues;
  shown: StudioShown[];
  picture?: { name: string; strength: number };
  /** When Create was pressed (before ComfyUI started, when it had to). */
  requestedAt: string;
}

/** While Create gets ready: ComfyUI starting, its model files being checked, the workflow being sent. */
export type StudioPhase = 'starting' | 'checking' | 'sending';

export interface StudioFileView {
  kind: FileKind;
  filename: string;
  /** Where it is on disk, and its folder. */
  path?: string;
  folder?: string;
  /** Its address through the service (read from disk), while it is there. */
  url?: string;
  /** Why it cannot be shown, when it cannot ("The file is not there now."). */
  missing?: string;
}

export type StudioComputeResultKind = 'validation_workload' | 'standin_fixture';

export interface StudioComputeDescriptor {
  readonly capabilityScope: 'standin_fixture' | 'scoped_validation_workload';
  readonly isStandIn: boolean;
  readonly executionMode: 'standin_fixture' | 'docker_local_container' | 'gcp_compute_engine';
  readonly billingBasis: 'standin_fixture' | 'local_host_zero_spend' | 'estimated_rate_with_hard_duration_cap';
  readonly label: string;
  readonly expectedOutputPath?: string;
}

/** Ephemeral compute provenance attached to a Creative Studio item run on a WP-7 allocation. */
export interface StudioComputeRunMeta {
  readonly allocationId: string;
  readonly driverId: string;
  readonly operationId: string;
  readonly allocationState: string;
  readonly displayState: string;
  readonly provisionedNewAllocation: boolean;
  readonly exitCode: number;
  readonly summary: string;
  readonly accruedUsd: number;
  readonly budgetCapUsd: number;
  readonly resultKind: StudioComputeResultKind;
  readonly computeDescriptor: StudioComputeDescriptor;
  readonly verifiedOutputPath?: string;
  readonly verifiedOutputSha256?: string;
  readonly artifacts: readonly {
    readonly id: string;
    readonly relativePath: string;
    readonly sha256: string;
    readonly sizeBytes: number;
    readonly mediaType: string;
    readonly verified: true;
  }[];
}

/** Optional ephemeral compute target passed to POST /api/local-media/studio/create when LATTICE_NATIVE_COMPUTE is ON. */
export interface StudioComputeCreateOption {
  readonly targetId?: string;
  readonly driverId?: string;
  readonly allocationId?: string;
  readonly ttlSeconds?: number;
  readonly budgetCapUsd?: number;
  readonly mountAllowlist?: readonly string[];
  readonly projectId?: string;
  readonly image?: string;
  readonly machineType?: string;
  readonly workloadTarget?: string;
  readonly spec?: Readonly<Record<string, unknown>>;
  readonly approvalProposalToken?: string;
  readonly autoStopAfterRun?: boolean;
}

/** A Studio attempt or result, as the page draws it. */
export interface StudioItem {
  /** While it waits: what the computer someone shared says of it. */
  note?: string;
  /** Live only, for this render's ComfyUI profile. */
  commitWarning?: string;
  id: string;
  state: 'preparing' | RunState;
  phase?: StudioPhase;
  picture?: { strength: number; url: string };
  recipe: string;
  recipeName: string;
  kind: RecipeKind;
  prompt: string;
  values: StudioValues;
  shown: StudioShown[];
  requestedAt: string;
  /** When ComfyUI took it, when it ended, and the seconds between. */
  startedAt?: string;
  endedAt?: string;
  seconds?: number;
  profileName?: string;
  failure?: string;
  detail?: string;
  files: StudioFileView[];
  /** Present only when this run executed on an approved WP-7 ephemeral compute allocation. */
  compute?: StudioComputeRunMeta;
}

/** A recipe as the page shows it: its data (the graph left out) and whether the ComfyUI Create would use has its files. */
export interface RecipeView {
  recipe: Omit<Recipe, 'graph'>;
  readiness: Readiness | 'checking' | 'no-comfyui';
  files: FileMatch[];
  /** The files ComfyUI does not list, by name. */
  missing: string[];
  /** The add-ons ComfyUI does not have, by id (recipe.addons says what each is). */
  addons?: string[];
  /** A failed listing for one required folder on this run, safe to show alongside a result. */
  fileCheckProblem?: string;
  /** What the readiness rests on: "ComfyUI listed its files at 14:02", or why it is not known. */
  note?: string;
  bytes: number;
  /** What one press of Download the missing files would fetch, where each goes, and which the person gets themself
   * (shared/local-media-fetch.ts), when files are known to be missing. */
  fetch?: RecipeFetchPlan;
  /** Before ComfyUI has listed its files (readiness 'unknown'): each is on disk where it reads it, and Lattice Aspect verified
   * every one against its SHA-256 there ('verified') or found it there ('here'). ComfyUI's listing still decides once it runs. */
  here?: 'verified' | 'here';
}

/** The note for files on disk before ComfyUI has listed them (2026-11-23): plain, so a newcomer does not hesitate. */
export function hereText(here: 'verified' | 'here', running = false): string {
  return `${here === 'verified' ? 'Its files are here and verified' : 'Its files are here'}; ComfyUI checks them when it ${running ? 'lists its files' : 'first runs, and Create starts it'}.`;
}

/** The card's word for them. */
export const HERE_WORD: Record<'verified' | 'here', string> = { verified: 'Files here, verified', here: 'Files here' };

/** The ComfyUI Create uses, in a few words. */
export interface StudioComfy {
  state: 'none' | 'stopped' | 'starting' | 'running' | 'stopping' | 'failed';
  profile?: string;
  port?: number;
  /** ComfyUI's version and the device, from its own /system_stats, while it runs. */
  line?: string;
  detail?: string;
  /** Only set when the target has the tested memory options for H3 on the R9700. */
  h3MemoryPreset?: true;
  /** No profile is saved yet: Create makes one (dynamic VRAM and disk offload on) before it starts ComfyUI. */
  newProfile?: boolean;
}

/** Somewhere Creative Studio can make things ("Run on", docs/SHARED-COMPUTE.md): this PC, or another computer. */
export interface RunPlace {
  /** pc, away-<8 hex digits> (your own), or shared-<8 hex digits> (someone else's). */
  id: string;
  label: string;
  kind: 'pc' | 'mine' | 'shared';
  ready: boolean;
  /** It is making something now. */
  busy?: true;
  /** Its graphics card, or why it can't be used now. */
  note?: string;
}

export interface StudioReport {
  /** The place this report is about, and every place there is (absent on a service with none but this PC). */
  on?: string;
  places?: RunPlace[];
  recipes: RecipeView[];
  comfy: StudioComfy;
  /** The graphics card recipes were resolved for, when known (running ComfyUI stats or hardware reading). */
  card?: MediaCardInfo;
  /** Plain-English note when this PC's graphics card could not be read (unknown card; nothing refused). */
  cardNote?: string;
  /** What Create is doing now, or the newest attempt made since the service started. */
  current?: StudioItem;
  /** The results, newest first: Studio runs that finished with a picture or a video. */
  results: StudioItem[];
  /** Whether a check of ComfyUI's model files is in flight. */
  checking?: boolean;
  /** Download the missing files: the one under way, or the last since the service started. */
  fetch?: FetchView;
  limits: { keep: number; runLimitMin: number; pollSec: number };
  problems?: string[];
}

/**
 * What a Creative Studio result card reads (Phase 2, 2026-11-25; GET /api/local-media/studio/results/:id; docs/COMPONENTS.md
 * "Phase 2"): once when it comes into view and again when its record has a newer revision, never on a timer.
 */
export interface StudioResultLive {
  /** The run as Creative Studio draws it now. Absent: Creative Studio no longer has it (removed from its gallery, or older than
   * the newest 200 it keeps), and the card draws its kept record instead. */
  item?: StudioItem;
  /** The ComfyUI Create would use now. */
  comfy: StudioComfy;
  /** Whether that ComfyUI lists every file of the run's recipe now (its readiness is 'ready'). */
  recipeReady: boolean;
  /** Whether Make again on the card would start the run straight away now. When not: the sentence the card shows, and whether
   * it is something Creative Studio's own Create does (start ComfyUI, download the files), so the card offers Open in
   * Creative Studio. */
  again: { ok: true } | { ok: false; why: string; openStudio: boolean };
  /** Whether the card may offer Share (review L8): the card's conversation (the route's `session`) belongs to a shared project
   * on this PC that takes files from here, and the request did not come through the remote door. project: its name. This
   * service always sends it; absent (an older service) means not offered. */
  share?: { ok: true; project: string } | { ok: false; why: string };
}

/**
 * The kept record of a Studio run (Phase 2): the evidence snapshot a Creative Studio result card keeps when its run ends, read
 * through GET /api/managed/sessions/:id/components/:component/evidence/:n as `value`. What the card drew and Make again rests
 * on, never a picture. prompt is cut to 6,000 characters and comfyui (ComfyUI's own words) to 1,500; when the whole would be
 * more than the card's 32,000 bytes the long texts are cut further and `cut` is true (Make again is then not offered from it).
 */
export interface StudioRunEvidence {
  runId: string; recipe: string; recipeName: string; kind: RecipeKind;
  prompt: string; values: StudioValues; shown: StudioShown[];
  /** How much a starting picture was changed (0 to 1), when the run had one. */
  pictureStrength?: number;
  requestedAt: string; startedAt?: string; endedAt?: string; seconds?: number; profileName?: string;
  state: StudioItem['state'];
  /** plainFailure's headline and advice, and ComfyUI's own words, for a run that failed. */
  failure?: string; advice?: string; comfyui?: string;
  /** Its files where ComfyUI wrote them (the picture itself is never copied). */
  files: Array<{ index: number; kind: FileKind; filename: string; path?: string }>;
  cut?: true;
  /** The service's cleaning changed some of its words (what looked like a secret is hidden), so they are not the run's own:
   * Make again is not offered from it either (review L4). */
  rewritten?: true;
}

export const DEFAULT_PICTURE_STRENGTH = 0.6;
export type StudioPictureSource = { bytes: string } | { result: string; index?: number } | { reuse: string };
export interface StudioCreateInput { recipe: string; values: StudioValues; picture?: StudioPictureSource; strength?: number; compute?: StudioComputeCreateOption; /** Where to make it (RunPlace); this PC when left out. */ on?: string; /** The person's answers to what a start on another computer asked. */ start?: StartAnswers }

/**
 * A run's failure in plain words: a headline a newcomer reads, what to try, and ComfyUI's own words kept for the details.
 * ComfyUI's node errors ("MiniMaxH3ImageToVideo (node 11) failed: torch.OutOfMemoryError: HIP out of memory. Tried to
 * allocate 2.00 GiB") become "The graphics card ran out of memory." with what to try; a file ComfyUI does not list becomes
 * the file's name; anything else keeps its own words.
 */
export function plainFailure(text: string | undefined): { headline: string; advice?: string; own?: string; serverAction?: 'memory' | 'log' } {
  const t = (text ?? '').trim();
  if (!t) return { headline: 'It did not finish, and ComfyUI gave no reason.' };
  if (/^(?:Windows has|The memory guard ).*before its commit limit/i.test(t)) return {
    serverAction: 'memory', headline: t,
    advice: 'Wait for other large jobs to finish. Low Windows commit space warns by default. You can review the stop option under Memory in the server profile. For MiniMax H3 on a 32 GiB GPU, open Servers, stop the profile if running and edit it. Under Memory, choose “Use H3 settings for a 32 GiB GPU”, save and restart.',
  };
  if (/DefaultCPUAllocator|(?:WinError |error[ =])1455\b|paging file is too small/i.test(t)) return {
    serverAction: 'memory', headline: 'The model could not get enough system memory.',
    advice: 'Wait for other large jobs to finish, then try again. Check the memory guard on the Servers tab.', own: t,
  };
  if (/\bhostbuf_file_reader_read failed\b|\bxfer_file_read_at\b[^\r\n]*\berror=1450\b/i.test(t)) return {
    serverAction: 'memory',
    headline: 'ComfyUI could not finish reading the model from disk.',
    advice: 'Wait for other large jobs to finish, then try again. If the error returns, open Servers, stop the affected profile and edit it. Under Memory, select “Reduce overlapping transfers”. For MiniMax H3 on a 32 GiB GPU, you can also use the H3 settings. Save and restart the profile. Check the drive and model files if reading still fails.',
    own: t,
  };
  if (/out of memory|OutOfMemoryError|not enough memory|allocation on device/i.test(t)) return { headline: 'The graphics card ran out of memory.', advice: 'A shorter length or a smaller size needs less. Closing other programs that use the card helps too.', own: t };
  const file = /(?:unet|clip|vae|lora|ckpt)_name: '([^']+)' not in/i.exec(t);
  if (file) return { headline: `ComfyUI does not have ${file[1]}.`, advice: 'Put the file in its ComfyUI model folder, then click Check again.', own: t };
  if (/^The memory guard ended/.test(t)) return { headline: 'The memory guard stopped ComfyUI to keep the PC responsive.', advice: 'A shorter length or a smaller size needs less memory.', own: t };
  if (/was stopped before the run finished/.test(t)) return { headline: 'ComfyUI was stopped before it finished.', own: t };
  if (/(?:did not answer|before it answered) \/system_stats/.test(t)) return { serverAction: 'log', headline: 'ComfyUI did not start.', advice: 'Its log on the Servers tab says why.', own: t };
  if (/does not have \d+ of the files|does not list/.test(t)) return { headline: t };
  const node = /^([A-Za-z0-9_]+) \(node [^)]+\) failed: (?:[A-Za-z0-9_.]+: )?([\s\S]+)$/.exec(t);
  if (node) return { headline: `ComfyUI stopped at ${node[1]}: ${node[2]!.split('\n')[0]!.slice(0, 240)}`, own: t };
  return { headline: t.length > 280 ? `${t.slice(0, 280)}…` : t };
}
