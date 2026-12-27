import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';
import { listArchive, sizeText, tarWords, unpackWatched, walkPlain, type UnpackJob, type UnpackRun } from '../local/unpack.js';
import { renameFolder } from '../local/engines.js';
import type { DriveSpace } from '../local/models.js';
import { archiveListProblem, verboseListing } from '../../shared/local-engines.js';
import { mainOf, plainDir } from './comfyui.js';
import type { ComfyInstall } from '../../shared/local-media.js';
import type { ModelFolder, RecipeAddon } from '../../shared/local-media-recipes.js';

/**
 * A recipe's add-on put in place (2026-12-26; docs/LOCAL-MEDIA.md, "Add-ons"). the owner: "make sure we build in the add-ons to keep
 * with the one-click setup". The same press that downloads a recipe's model files (fetch.ts) runs this first, so a newcomer
 * never opens a terminal, ComfyUI-Manager or a custom_nodes folder.
 *
 * An add-on is code ComfyUI runs, so only one a shipped recipe names is ever put in place: one version, read before it was
 * named, by its address at the Comfy Registry and its SHA-256 (fetch.ts downloads it as it does a model file, and refuses any
 * other bytes). The steps, in this order, so that a failure leaves nothing ComfyUI would load:
 *  1. Unpacked with Windows' own tar into a fresh folder in custom_nodes whose name ends in ".disabled", which ComfyUI skips:
 *     listed first and held to the installer's own rules (plain files, no path out, no link), then walked.
 *  2. What its code imports, with that ComfyUI's own Python and pip (`python -I -m pip install`): wheels only, so nothing is
 *     built here and no package's set-up code runs, from pypi.org only, no user configuration read. torch and numpy are held at
 *     the versions there (a constraints file), since ComfyUI itself runs on them: pip refuses rather than change them.
 *  3. The folder renamed to the add-on's own name. ComfyUI loads it the next time it starts.
 * A folder of that name that is there already is never written to: only step 2 runs, which does nothing when all is in place.
 */

const LIST_MS = 60_000, UNPACK_MS = 5 * 60_000, PIP_MS = 20 * 60_000, HOLD_MS = 60_000;
const MAX_ENTRIES = 5_000, MAX_BYTES = 200 * 1024 * 1024, NAMES_MAX = 2_000;
/** What ComfyUI runs on: held as it is. */
const HELD = ['torch', 'torchvision', 'torchaudio', 'numpy'];
const HELD_CODE = `import importlib.metadata as m\nfor n in ${JSON.stringify(HELD)}:\n    try: print(n + '==' + m.version(n))\n    except m.PackageNotFoundError: pass`;
const HELD_LINE = /^(?:torch|torchvision|torchaudio|numpy)==[0-9A-Za-z.+_-]{1,64}$/;

const lstat = (p: string): fs.Stats | undefined => { try { return fs.lstatSync(p); } catch { return undefined; } };
const nodesDir = (install: ComfyInstall) => path.join(path.dirname(mainOf(install)), 'custom_nodes');

/** Whether the add-on's folder is in this install, as ComfyUI would load it. */
export const addonHere = (install: ComfyInstall, a: Pick<RecipeAddon, 'id'>): boolean => { const d = path.join(nodesDir(install), a.id); return plainDir(d) && !!lstat(path.join(d, '__init__.py'))?.isFile(); };

/** Why an add-on cannot be put into this install, or undefined. */
export function addonProblem(install: ComfyInstall, a: Pick<RecipeAddon, 'id' | 'name'>): string | undefined {
  const dir = nodesDir(install), at = path.join(dir, a.id);
  if (!plainDir(dir)) return `${dir} is not there, or it is a link, so the add-on ${a.name} has no place to go.`;
  if (lstat(at) && !addonHere(install, a)) return `${at} is there and is not the add-on ${a.name}. Lattice Aspect does not write into it: move it away first.`;
  return undefined;
}

/** What is in one of the install's own model folders: its files, and those one folder down as "<folder>/<file>". For a folder
 * ComfyUI does not know and so never lists (shared DISK_FOLDERS). */
export function namesOnDisk(install: ComfyInstall, folder: ModelFolder): string[] {
  const dir = path.join(path.dirname(mainOf(install)), 'models', folder), out: string[] = [];
  const read = (d: string) => { try { return plainDir(d) ? fs.readdirSync(d, { withFileTypes: true }).slice(0, NAMES_MAX) : []; } catch { return []; } };
  for (const e of read(dir)) {
    if (e.isFile()) out.push(e.name);
    else if (e.isDirectory()) for (const f of read(path.join(dir, e.name))) if (f.isFile()) out.push(`${e.name}/${f.name}`);
  }
  return out;
}

export interface PlaceAddon {
  install: ComfyInstall;
  addon: RecipeAddon;
  /** The verified zip; left out when the add-on's folder is there already. */
  zip?: string;
  run: UnpackRun;
  tar: () => string;
  drive: (dir: string) => Promise<DriveSpace | null>;
  reserve: number;
  job: UnpackJob;
  say: (words: string) => void;
}

/** The arguments of the one pip run: every option before the packages, and a package can never read as one (recipeProblems). */
export const pipArgs = (packages: readonly string[], hold: string): string[] => ['-I', '-X', 'utf8', '-m', 'pip', 'install', '--isolated', '--no-input', '--disable-pip-version-check', '--no-color', '--progress-bar', 'off', '--only-binary', ':all:', '--index-url', 'https://pypi.org/simple', '--constraint', hold, ...packages];

/** pip's own last words, without its hints: "ERROR: No matching distribution found for librosa>=0.10.2". */
function pipWords(out: string): string {
  const lines = out.split(/\r?\n/).map((l) => l.trim()).filter(Boolean), errors = lines.filter((l) => /^ERROR:/i.test(l));
  return (errors.length ? errors : lines).slice(-3).join(' ').replace(/^ERROR:\s*/i, '').slice(0, 400) || 'it gave no reason';
}

/** Put one add-on in place, or only its Python packages when its folder is there. Throws a sentence; what it made is removed. */
export async function placeAddon(o: PlaceAddon): Promise<void> {
  const { install, addon, job } = o, dir = nodesDir(install), target = path.join(dir, addon.id), there = addonHere(install, addon);
  const bad = addonProblem(install, addon);
  if (bad) throw new Error(bad);
  if (!there && !o.zip) throw new Error(`The add-on ${addon.name} was not downloaded.`);
  const work = path.join(dir, `.${addon.id}-${randomBytes(6).toString('hex')}.disabled`), unpacked = path.join(work, 'files'), hold = path.join(work, 'hold.txt');
  let leave = false;
  fs.mkdirSync(work);
  try {
    if (!there) {
      const zip = o.zip!, name = path.basename(zip), tar = o.tar(), gone = () => undefined;
      o.say(`Unpacking the add-on ${addon.name} ${addon.version}.`);
      const names = await listArchive(o.run, tar, ['-t', '-f', zip], name, LIST_MS, job, gone);
      const problem = archiveListProblem(names, name, MAX_ENTRIES);
      if (problem) throw new Error(problem);
      const detailed = verboseListing(names, await listArchive(o.run, tar, ['-t', '-v', '-f', zip], name, LIST_MS, job, gone), name);
      if ('problem' in detailed) throw new Error(detailed.problem.replace('an engine install', 'an add-on'));
      if (detailed.bytes > MAX_BYTES) throw new Error(`${name} declares ${sizeText(detailed.bytes)} unpacked, more than the ${sizeText(MAX_BYTES)} Lattice Aspect unpacks for an add-on.`);
      if (!names.includes('__init__.py')) throw new Error(`${name} has no __init__.py at its top, so it is not a ComfyUI add-on.`);
      fs.mkdirSync(unpacked);
      await unpackWatched({ run: o.run, tar, archive: zip, dir: unpacked, folder: dir, ms: UNPACK_MS, job, drive: o.drive, reserve: o.reserve, maxBytes: MAX_BYTES, onUnconfirmed: () => { leave = true; } });
      await walkPlain(unpacked, { maxEntries: MAX_ENTRIES, maxBytes: MAX_BYTES, job, what: 'an add-on' });
      job.stopped();
    }
    if (addon.packages.length) {
      o.say(`Adding what ${addon.name} needs to ComfyUI's Python. This can take a few minutes.`);
      const held = await o.run(install.python, ['-I', '-X', 'utf8', '-c', HELD_CODE], HOLD_MS, job.signal);
      job.stopped();
      if (!held.ok) throw new Error(`ComfyUI's Python did not start: ${tarWords(held)}`);
      fs.writeFileSync(hold, held.stdout.split(/\r?\n/).filter((l) => HELD_LINE.test(l)).join('\n'));
      const r = await o.run(install.python, pipArgs(addon.packages, hold), PIP_MS, job.signal);
      job.stopped();
      if (r.timedOut) throw new Error(`Adding what ${addon.name} needs did not finish within ${PIP_MS / 60_000} minutes and was ended.`);
      if (!r.ok) throw new Error(/No module named pip/i.test(r.stderr) ? `${install.python} has no pip, so what ${addon.name} needs could not be added.` : `What ${addon.name} needs could not be added to ComfyUI's Python: ${pipWords(r.stderr || r.stdout)}`);
    }
    if (!there) {
      if (lstat(target)) throw new Error(`${target} appeared while the add-on was put in place. Nothing was put over it.`);
      await renameFolder(unpacked, target, () => job.signal.aborted, (a, b) => fs.renameSync(a, b));
    }
  } finally {
    if (!leave) try { fs.rmSync(work, { recursive: true, force: true, maxRetries: 3 }); } catch { /* still held: ComfyUI skips it by its name, and the next press clears it */ }
  }
}

/** Folders an earlier press could not remove (tar or a virus scanner still held them). Only this module's own names. */
export function clearLeftovers(install: ComfyInstall, a: Pick<RecipeAddon, 'id'>): void {
  const dir = nodesDir(install);
  let names: string[];
  try { names = fs.readdirSync(dir); } catch { return; }
  for (const n of names) {
    if (!n.startsWith(`.${a.id}-`) || !/-[0-9a-f]{12}\.disabled$/.test(n)) continue;
    const p = path.join(dir, n);
    if (plainDir(p)) try { fs.rmSync(p, { recursive: true, force: true, maxRetries: 3 }); } catch { /* the next press tries again */ }
  }
}
