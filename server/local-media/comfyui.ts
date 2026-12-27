import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { isInside } from '../lib/paths.js';
import { localManagedPath, supportedManagedPath } from '../agents/managed/path-policy.js';
import { parseComfyVersion, parseModelPathBases, type ComfyInstall, type ComfyKind, type ModelPathBase } from '../../shared/local-media.js';

/**
 * Finding ComfyUI (cockpit plan M1, 2026-11-22; docs/LOCAL-MEDIA.md). Nothing here runs a program: an install is found by the
 * files it holds, its version is read from comfyui_version.py as text, its custom nodes are folder names, and
 * extra_model_paths.yaml is read only for the base paths it names (never written).
 *
 * The folder the owner adds is held to the engines folder's rules (server/local/engines.ts folderProblem): a folder that
 * exists, by its full path, not a link and not a whole drive, not inside or holding the data folder, not inside the
 * checkout, not in the Windows, Program Files or ProgramData trees; followed link by link, and where it leads held to the
 * same rules. Inside it:
 *   - a Windows portable build is python_embeded\python.exe beside ComfyUI\main.py, in the folder itself or one level down
 *     (the owner's is <folder>\ComfyUI_windows_portable_amd\);
 *   - a manual install is main.py beside a comfy\ folder, run by a Python the owner names.
 * Every folder and file it uses must be the thing itself, never a link.
 */

const CHILDREN_MAX = 200, NODES_MAX = 200, VERSION_MAX_BYTES = 4096, YAML_MAX_BYTES = 256 * 1024;
const keyOf = (p: string) => { const r = path.resolve(p); return process.platform === 'win32' ? r.toLowerCase() : r; };
export const samePath = (a: string, b: string): boolean => keyOf(a) === keyOf(b);
const lstat = (p: string): fs.Stats | undefined => { try { return fs.lstatSync(p); } catch { return undefined; } };
/** A folder that is itself, not a link (a junction counts as a link). */
export const plainDir = (p: string): boolean => { const s = lstat(p); return !!s && s.isDirectory() && !s.isSymbolicLink(); };
/** A file that is itself, not a link. */
export const plainFile = (p: string): boolean => { const s = lstat(p); return !!s && s.isFile() && !s.isSymbolicLink(); };

export interface FolderRules { dataDir: string; repoRoot?: string; env?: NodeJS.ProcessEnv; platform?: NodeJS.Platform }

/** Why a folder cannot be added, in a sentence, or undefined. The engines folder's rules, less the model library. */
export function mediaFolderProblem(raw: unknown, rules: FolderRules): string | undefined {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 400) return 'Give the full path of a folder, such as D:\\ComfyUI.';
  const spelled = raw.trim();
  if (!path.isAbsolute(spelled) || !supportedManagedPath(spelled) || ((rules.platform ?? process.platform) === 'win32' && !/^[a-z]:[\\/]/i.test(spelled))) return `${spelled} is not a folder on this PC by its full path. Network and device paths, short 8.3 names, and names ending in a dot or a space are not used.`;
  const abs = path.resolve(spelled);
  if (path.parse(abs).root.toLowerCase() === abs.toLowerCase()) return `${abs} is a whole drive. Choose the folder ComfyUI is in, such as ${path.join(abs, 'ComfyUI')}.`;
  const st = lstat(abs);
  if (!st) return `${abs} is not a folder that exists.`;
  if (st.isSymbolicLink()) return `${abs} is a link. Choose the folder itself, not a link to it.`;
  if (!st.isDirectory()) return `${abs} is a file, not a folder.`;
  const real = localManagedPath(abs);
  if (!real) return `${abs} leads, through a link on its way, to a network or device location, or cannot be read.`;
  for (const p of samePath(real, abs) ? [abs] : [abs, real]) {
    const bad = placeProblem(p, rules);
    if (bad) return samePath(p, abs) ? bad : `${abs} leads to ${p}. ${bad}`;
  }
  return undefined;
}

/** Why a place is one the service never runs ComfyUI from (the data folder, the checkout, a system folder), or undefined.
 * Reads nothing: the scan skips such folders, and the install refuses its folder there, before it exists. */
export function placeProblem(abs: string, rules: FolderRules): string | undefined {
  const env = rules.env ?? process.env;
  const within = (root: string | undefined) => !!root && (samePath(root, abs) || isInside(root, abs));
  if (within(rules.dataDir) || isInside(abs, rules.dataDir)) return `${abs} is or holds Lattice Aspect's data folder. Choose the folder ComfyUI is in.`;
  if (rules.repoRoot && within(rules.repoRoot)) return `${abs} is inside the Lattice Aspect checkout (${rules.repoRoot}). Choose the folder ComfyUI is in.`;
  const system = [env.SystemRoot, env.windir, env.ProgramFiles, env['ProgramFiles(x86)'], env.ProgramW6432, env.ProgramData].filter((x): x is string => !!x);
  const sys = system.find(within);
  if (sys) return `${abs} is in a system folder (${sys}). Lattice Aspect does not run ComfyUI from there.`;
  return undefined;
}

/** Why a Python the owner names for a manual install is refused, or undefined: the full path of python.exe, the file itself. */
export function pythonProblem(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || !raw.trim() || raw.length > 400 || !path.isAbsolute(raw.trim()) || !supportedManagedPath(raw.trim())) return 'Name the Python by its full path, such as D:\\ComfyUI\\venv\\Scripts\\python.exe.';
  const p = path.resolve(raw.trim());
  if (!['python.exe', 'python'].includes(path.win32.basename(p).toLowerCase())) return `${p} is not python.exe. A ComfyUI install is run only by its Python, never another program or a shell.`;
  if (!lstat(p)) return `${p} does not exist.`;
  if (!plainFile(p)) return `${p} is a link or not a file. Name the Python itself.`;
  return undefined;
}

export interface FoundInstall { kind: ComfyKind; root: string; python?: string; main: string; mainArg: string }

/** The files and folders that make a folder an install, each looked at as the thing itself (never a link). */
const installPaths = (dir: string) => {
  const comfy = path.join(dir, 'ComfyUI'), embed = path.join(dir, 'python_embeded');
  return { comfy, embed, py: path.join(embed, 'python.exe'), main: path.join(comfy, 'main.py'), manualMain: path.join(dir, 'main.py'), comfyPkg: path.join(dir, 'comfy') };
};
type InstallHas = Record<'comfy' | 'embed' | 'py' | 'main' | 'manualMain' | 'comfyPkg', boolean>;
/** The one rule both looks use: a portable build is python_embeded\python.exe beside ComfyUI\main.py; a manual install is
 * main.py beside a comfy folder. */
function installFrom(dir: string, has: InstallHas): FoundInstall | undefined {
  const p = installPaths(dir);
  if (has.comfy && has.embed && has.py && has.main) return { kind: 'portable', root: dir, python: p.py, main: p.main, mainArg: 'ComfyUI\\main.py' };
  if (has.manualMain && has.comfyPkg) return { kind: 'manual', root: dir, main: p.manualMain, mainArg: 'main.py' };
  return undefined;
}

/** The install a folder is, by its files alone, or undefined. */
function lookAt(dir: string): FoundInstall | undefined {
  if (!plainDir(dir)) return undefined;
  const p = installPaths(dir);
  return installFrom(dir, { comfy: plainDir(p.comfy), embed: plainDir(p.embed), py: plainFile(p.py), main: plainFile(p.main), manualMain: plainFile(p.manualMain), comfyPkg: plainDir(p.comfyPkg) });
}

/** The same look without holding the service's thread (the scan, find.ts): the same files, by the same rule. */
export async function lookAtAsync(dir: string): Promise<FoundInstall | undefined> {
  const st = async (p: string) => { try { return await fs.promises.lstat(p); } catch { return undefined; } };
  const d = (s?: fs.Stats) => !!s && s.isDirectory() && !s.isSymbolicLink(), f = (s?: fs.Stats) => !!s && s.isFile() && !s.isSymbolicLink();
  if (!d(await st(dir))) return undefined;
  const p = installPaths(dir);
  const [comfy, embed, py, main, manualMain, comfyPkg] = await Promise.all([p.comfy, p.embed, p.py, p.main, p.manualMain, p.comfyPkg].map(st));
  return installFrom(dir, { comfy: d(comfy), embed: d(embed), py: f(py), main: f(main), manualMain: f(manualMain), comfyPkg: d(comfyPkg) });
}

/**
 * The installs in a folder: the folder itself if it is one, otherwise each plain folder directly in it that is one (at most
 * 200 looked at; links and names starting with a dot are skipped). Notes say what was passed over and why.
 */
export function findInstalls(folder: string): { found: FoundInstall[]; notes: string[] } {
  const notes: string[] = [];
  const self = lookAt(folder);
  if (self) {
    // the ComfyUI folder inside a portable build looks like a manual install: say where the build is
    if (self.kind === 'manual' && plainFile(path.join(path.dirname(folder), 'python_embeded', 'python.exe'))) notes.push(`${folder} is the ComfyUI folder inside a portable build. Add ${path.dirname(folder)} to run it with the build's own Python.`);
    return { found: [self], notes };
  }
  let names: fs.Dirent[] = [];
  try { names = fs.readdirSync(folder, { withFileTypes: true }); } catch (error) { notes.push(`${folder} could not be read (${(error as Error).message}).`); }
  const found: FoundInstall[] = [];
  let looked = 0, links = 0;
  for (const d of names) {
    if (d.name.startsWith('.')) continue;
    if (d.isSymbolicLink()) { links++; continue; }
    if (!d.isDirectory()) continue;
    if (++looked > CHILDREN_MAX) { notes.push(`Only the first ${CHILDREN_MAX} folders in ${folder} were looked at.`); break; }
    const f = lookAt(path.join(folder, d.name));
    if (f) found.push(f);
  }
  if (links) notes.push(`${links === 1 ? 'A link' : `${links} links`} in ${folder} ${links === 1 ? 'was' : 'were'} not followed.`);
  return { found, notes };
}

/** A file's SHA-256, read in pieces. */
export async function sha256Of(file: string): Promise<string> {
  const hash = createHash('sha256'), stream = fs.createReadStream(file, { highWaterMark: 1 << 20 });
  try { for await (const chunk of stream as AsyncIterable<Buffer>) hash.update(chunk); } finally { stream.destroy(); }
  return hash.digest('hex');
}

/** At most `max` bytes of a plain file as text, or undefined. */
function readSmall(file: string, max: number): string | undefined {
  if (!plainFile(file)) return undefined;
  try {
    const fd = fs.openSync(file, 'r');
    try { const buf = Buffer.alloc(Math.min(max, fs.fstatSync(fd).size)); fs.readSync(fd, buf, 0, buf.length, 0); return buf.toString('utf8'); } finally { fs.closeSync(fd); }
  } catch { return undefined; }
}

/** What an install shows: its version, its custom nodes' folder names and the base paths its extra_model_paths.yaml names. */
export function readFacts(main: string): Pick<ComfyInstall, 'version' | 'customNodes' | 'customNodesMore' | 'modelPaths' | 'modelPathsNote'> {
  const dir = path.dirname(main);
  const text = readSmall(path.join(dir, 'comfyui_version.py'), VERSION_MAX_BYTES);
  const version = text !== undefined ? parseComfyVersion(text) : undefined;
  const nodes: string[] = [];
  let more = 0;
  try {
    for (const d of fs.readdirSync(path.join(dir, 'custom_nodes'), { withFileTypes: true }).sort((a, b) => a.name.localeCompare(b.name))) {
      if (!d.isDirectory() || d.name.startsWith('.') || d.name === '__pycache__') continue;
      if (nodes.length < NODES_MAX) nodes.push(d.name.slice(0, 120)); else more++;
    }
  } catch { /* no custom_nodes folder: none */ }
  const yamlFile = path.join(dir, 'extra_model_paths.yaml');
  let modelPaths: ModelPathBase[] = [], modelPathsNote: string | undefined;
  const st = lstat(yamlFile);
  if (!st) modelPathsNote = 'No extra_model_paths.yaml: ComfyUI uses its own models folder.';
  else if (!plainFile(yamlFile)) modelPathsNote = 'extra_model_paths.yaml is a link or not a file, so it was not read.';
  else if (st.size > YAML_MAX_BYTES) modelPathsNote = `extra_model_paths.yaml is larger than ${YAML_MAX_BYTES / 1024} KiB, so it was not read.`;
  else {
    modelPaths = parseModelPathBases(readSmall(yamlFile, YAML_MAX_BYTES) ?? '');
    if (!modelPaths.length) modelPathsNote = 'extra_model_paths.yaml names no base path.';
  }
  return { ...(version ? { version } : {}), customNodes: nodes, ...(more ? { customNodesMore: more } : {}), modelPaths, ...(modelPathsNote ? { modelPathsNote } : {}) };
}

/** An install as recorded: where it is, what runs it, the SHA-256 of python.exe and main.py, and what it shows. */
export async function recordOf(found: FoundInstall & { python: string }, folder: string, id: string, now: string): Promise<ComfyInstall> {
  const [pythonSha256, mainSha256] = await Promise.all([sha256Of(found.python), sha256Of(found.main)]);
  return { id, kind: found.kind, folder, root: found.root, python: found.python, mainArg: found.mainArg, pythonSha256, mainSha256, ...readFacts(found.main), readAt: now };
}

/**
 * Whether an install's Python has the comfyui_manager package that ComfyUI's --enable-manager needs (shared/local-media.ts,
 * MANAGER_PACKAGE_WHY): a plain `comfyui_manager\__init__.py` where `find_spec` looks with `-s`: the Python's own
 * `Lib\site-packages` (the portable build's `python_embeded\Lib\site-packages`; a venv's beside its `Scripts`), or
 * main.py's folder. Files only, nothing run; a link is not followed.
 */
export function hasManagerPackage(i: Pick<ComfyInstall, 'python' | 'root' | 'mainArg'>): boolean {
  const py = path.dirname(i.python);
  const roots = [path.join(py, 'Lib', 'site-packages'), ...(path.basename(py).toLowerCase() === 'scripts' ? [path.join(path.dirname(py), 'Lib', 'site-packages')] : []), path.dirname(mainOf(i))];
  return roots.some((r) => plainDir(path.join(r, 'comfyui_manager')) && plainFile(path.join(r, 'comfyui_manager', '__init__.py')));
}

/** main.py's full path from an install's record. */
export const mainOf = (i: Pick<ComfyInstall, 'root' | 'mainArg'>): string => path.join(i.root, ...i.mainArg.split(/[\\/]/));

/** A file or folder the install needs that is not there now (or is a link now), or undefined. Reads no file's content. */
export function installProblem(i: ComfyInstall): string | undefined {
  if (!plainDir(i.root)) return `${i.root} is not there now (a drive not connected, the folder moved), or it is a link now.`;
  if (!plainFile(i.python)) return `${i.python} is not there now, or it is a link now.`;
  if (!plainFile(mainOf(i))) return `${mainOf(i)} is not there now, or it is a link now.`;
  return undefined;
}
