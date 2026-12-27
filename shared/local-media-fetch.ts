import { DISK_FOLDERS, bytesText, type ModelFolder, type RecipeAddon, type RecipeFile, type RecipeFileSource } from './local-media-recipes.js';

/**
 * Creative Studio downloads a recipe's missing model files with one press (2026-11-23; docs/LOCAL-MEDIA.md, "Download the
 * missing files"). What the page, the agents' media_download and the voice's media_download read: the plan for one recipe
 * (which files are missing, where each would go and how that was found, which have a pinned source and which the person gets
 * themself) and the one download at a time with its progress. The service is server/local-media/fetch.ts.
 *
 * Pure: the page and the service read the same words.
 */

/** How the folder a file goes into was found. comfyui: the running ComfyUI's own list of its model folders (GET
 * /internal/folder_paths); install: the install's own models folder, which ComfyUI always reads. */
export type FetchDirFrom = 'comfyui' | 'install';

export interface FetchFilePlan {
  name: string;
  role: string;
  folder: ModelFolder;
  bytes?: number;
  /** The folder on disk it goes into, when that is known; created first when `create` (the install's own models\<folder>,
   * inside its models folder). */
  dir?: string;
  dirFrom?: FetchDirFrom;
  create?: boolean;
  /** Where it is published, pinned (the recipe's own). */
  source?: RecipeFileSource;
  /** Not downloaded with the press, and why, in a sentence: no pinned source ("get this one yourself"), or its folder could
   * not be established. The person puts it in `dir` (or its folder) themself. */
  self?: string;
  /** A part kept from an earlier try, resumed with the press. */
  keptBytes?: number;
}

/** An add-on the same press puts into ComfyUI first (server/local-media/addon.ts, 2026-12-26), and where. */
export interface FetchAddonPlan extends Pick<RecipeAddon, 'id' | 'name' | 'version' | 'publisher' | 'licence' | 'url'> {
  dir: string;
  /** What comes: the add-on and, about, what it needs. */
  bytes: number;
  /** Its folder is there and ComfyUI has not loaded it: the press adds what it needs again. */
  there?: true;
  /** Why the press cannot put it there, in a sentence. */
  self?: string;
}

/** No usable ComfyUI is on this PC: the same press sets it up first (server/local-media/comfy-install.ts, 2026-12-27), so a
 * card always has its one press. The version and size once GitHub's release list was read. */
export interface FetchSetupPlan { dir: string; version?: string; bytes?: number }

export interface RecipeFetchPlan {
  recipe: string;
  setup?: FetchSetupPlan;
  files: FetchFilePlan[];
  /** The add-ons ComfyUI does not have. */
  addons?: FetchAddonPlan[];
  /** The ComfyUI that runs is stopped and started again for the add-on, since it loads one only when it starts. */
  restarts?: string;
  /** Its publisher gives some of the files only to a signed-in Hugging Face account that accepted its terms: that page, and
   * whether an account is connected on this PC. */
  signIn?: { repo: string; url: string; connected: boolean };
  /** What the press fetches: the files with a source and a known folder, and their bytes (less any part kept, and with the
   * add-ons' and ComfyUI's own, when its size is known). */
  fetchCount: number;
  fetchBytes: number;
  /** Why the press is off now, in a sentence (another download runs, ComfyUI unknown, paused, no room), or undefined. */
  blocked?: string;
  /** What the plan rests on: which ComfyUI's list, or the install's own folders while ComfyUI has not said. */
  note?: string;
  /** The free space where the files go, when it was read (each drive the files go to). */
  room?: Array<{ drive: string; freeBytes: number | null; neededBytes: number; enough: boolean | null }>;
}

export type FetchState = 'running' | 'done' | 'failed' | 'cancelled' | 'stopped';
export type FetchFileState = 'waiting' | 'checking' | 'downloading' | 'verifying' | 'done' | 'failed' | 'stopped' | 'there';

export interface FetchAddonView { id: string; name: string; version: string; dir: string; state: 'waiting' | 'working' | 'done' | 'failed' | 'stopped'; detail?: string }

/** ComfyUI being set up by the press: what it does now, in a few words, with the bytes of its own download. */
export interface FetchSetupView { doing: string; detail?: string; receivedBytes?: number; totalBytes?: number; bytesPerSecond?: number | null }

export interface FetchFileView {
  name: string;
  folder: ModelFolder;
  dir: string;
  bytes: number;
  receivedBytes: number;
  state: FetchFileState;
  /** Checked against its SHA-256 (the recipe's, or Hugging Face's file list at the pinned commit). */
  verified?: boolean;
  /** Where its SHA-256 came from, in a few words. */
  sha256From?: string;
  detail?: string;
}

/** Who pressed it. */
export type FetchBy = { kind: 'owner' } | { kind: 'agent'; sessionId: string; name: string } | { kind: 'voice' };

export interface FetchView {
  id: string;
  recipe: string;
  recipeName: string;
  model: string;
  state: FetchState;
  /** 'setup': ComfyUI is set up first, when there is none; 'list': Hugging Face's file list at the pinned commit is read and each file checked against it; 'addons': the add-ons are
   * put into ComfyUI; then each download. */
  step: 'setup' | 'list' | 'addons' | 'download' | 'end';
  setup?: FetchSetupView;
  files: FetchFileView[];
  addons?: FetchAddonView[];
  /** The file being fetched now (its place in `files`). */
  current?: number;
  receivedBytes: number;
  totalBytes: number;
  bytesPerSecond: number | null;
  startedAt: string;
  endedAt?: string;
  detail?: string;
  by: FetchBy['kind'];
}

export const fetchActive = (v: Pick<FetchView, 'state'> | null | undefined): boolean => v?.state === 'running';

/** The ComfyUI model folders older installs name otherwise (folder_paths.py maps both): diffusion_models was unet, and
 * text_encoders was clip. */
export const LEGACY_FOLDER: Partial<Record<ModelFolder, string>> = Object.freeze({ diffusion_models: 'unet', text_encoders: 'clip' });

/** Whether another computer can download a file itself: its helper takes one under its own published name into a model folder,
 * with no sign-in (the Hugging Face account connected on this PC is never sent to another computer). */
export const fetchesElsewhere = (f: RecipeFile): boolean => !!f.source && !!f.bytes && !f.source.gated && !f.source.renamed && !f.sub && !DISK_FOLDERS.includes(f.folder);

/** The words for a file the person gets themself. */
export const NO_SOURCE_TEXT = 'Lattice Aspect knows no pinned place to download it from: get this one yourself and put it in this folder.';

/** "Download the missing files (20.7 GB)", or the single file's words; with ComfyUI's own setup first, when there is none. */
export function fetchButtonText(p: Pick<RecipeFetchPlan, 'fetchCount' | 'fetchBytes' | 'addons' | 'setup'>): string {
  if (p.setup) return `Set up and download (${bytesText(p.fetchBytes)})`;
  // short enough for one line of the card: "Download the missing files and the add-on (18.3 GB)" was cut off at both ends
  const n = p.addons?.filter((a) => !a.self).length ?? 0, addon = n === 1 ? 'add-on' : 'add-ons', files = p.fetchCount === 1 ? 'file' : 'files';
  return `${!n ? `Download the missing ${files}` : p.fetchCount ? `Download the ${files} and ${addon}` : `Install the ${addon}`} (${bytesText(p.fetchBytes)})`;
}

/** A speed as Hugging Face's sizes read: "102 MB/s". */
export const speedText = (bytesPerSecond: number): string => `${bytesText(Math.max(1000, bytesPerSecond))}/s`;

/** The time left at the speed now, in a few words ("about 3 minutes left"), or undefined while it cannot be told. */
export function leftText(v: Pick<FetchView, 'receivedBytes' | 'totalBytes' | 'bytesPerSecond'>): string | undefined {
  if (!v.bytesPerSecond || v.bytesPerSecond <= 0 || v.totalBytes <= v.receivedBytes) return undefined;
  const s = (v.totalBytes - v.receivedBytes) / v.bytesPerSecond;
  if (s < 60) return 'under a minute left';
  if (s < 3600) return `about ${Math.round(s / 60)} minute${Math.round(s / 60) === 1 ? '' : 's'} left`;
  const h = s / 3600;
  return `about ${h < 10 ? h.toFixed(1).replace(/\.0$/, '') : Math.round(h)} hours left`;
}
