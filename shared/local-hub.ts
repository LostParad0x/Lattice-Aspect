import { quantFromName, type HardwareProfile } from './local-hardware.js';
import { modelFit, setPathProblem, type ModelFit, type SetFileInput } from './local-models.js';
import { SET_DEFAULT_ROLES, SET_OPTIONAL_ROLES, isRepoName, type CatalogModel } from './local-catalog.js';
import { planFlashAttention } from './local-calibration-runs.js';

/**
 * Hugging Face as a model source (cockpit plan C3, 2026-11-22; docs/LOCAL-MODELS.md §16). Pure: the service and the page
 * share the repository and revision checks, how a repository's file list becomes choices a person can pick (each
 * quantisation with its size and a fit estimate), and which files of a catalog model make its set.
 *
 * The file list itself is read by server/local/hub.ts (one GET to the Hub, public repositories only, no sign-in); the set
 * is fetched by server/local/models.ts through the one-at-a-time download, each file checked against the SHA-256 the list
 * gave. A set is only offered when every file in it has one: a set is always verified.
 */

/** The most files of one repository that are read. */
export const HUB_MAX_FILES = 2000;
/** The most files in one set. */
export const SET_MAX_FILES = 256;

const REVISION = /^[A-Za-z0-9._-]{1,100}$/;

/** Why a repository name is refused, or undefined: "owner/name" by the catalog's own rule. */
export function repoProblem(v: unknown): string | undefined {
  return isRepoName(typeof v === 'string' ? v.trim() : v) ? undefined : 'Give the repository as owner/name: letters, digits, dots, dashes and underscores, such as someone/model-GGUF.';
}

/** Why a revision is refused, or undefined: a 40-hex commit, or a branch or tag name of safe characters with no "..". An
 * empty revision is main. */
export function revisionProblem(v: unknown): string | undefined {
  if (v === undefined || v === null || v === '') return undefined;
  return typeof v === 'string' && REVISION.test(v.trim()) && !v.includes('..') ? undefined : 'A revision is a commit (40 hexadecimal digits) or a branch or tag name: letters, digits, dots, dashes and underscores, at most 100, with no "..".';
}

export const isCommit = (v: unknown): v is string => typeof v === 'string' && /^[0-9a-f]{40}$/.test(v);

/** The sub-folder of the library folder a repository's set goes into: <owner>--<name>, its characters made safe. */
export function repoFolderName(repo: string): string {
  return repo.replace('/', '--').replace(/[^A-Za-z0-9._-]/g, '_').replace(/\.+$/, (m) => '_'.repeat(m.length));
}

/** The address a file of a set is fetched from: the Hub's resolve address at the pinned revision. Built by the service from
 * the repository, the revision and the path, never taken from a request. */
export function hubFileAddress(base: string, repo: string, revision: string, path: string): string {
  return `${base}/${repo}/resolve/${encodeURIComponent(revision)}/${path.split('/').map(encodeURIComponent).join('/')}`;
}

// ---------------------------------------------------------------------------------------------------- the file list

/** One file of a repository as the Hub lists it: bytes and sha256 when the list gives them (sha256 for files kept in LFS). */
export interface HubFile { path: string; bytes: number | null; sha256: string | null }

/** Extra non-GGUF metadata parsed from the same capped /api/models JSON body when includeExtra is requested. */
export interface HubListingExtra {
  pipelineTag: string | null;
  libraryName: string | null;
  tags: string[];
  baseModel: string | null;
  safetensors: { total?: number; parameters?: Record<string, number> } | null;
}

/** Role of a user-supplied Hugging Face token, as /api/whoami-v2 reports it. */
export type HfTokenRole = 'read' | 'fineGrained' | 'write' | 'other';
/** Minimal account summary shown in Local models: only the account name and token role, nothing more. */
export interface HfAccountSummary { name: string; role: HfTokenRole }
/** Status of the optional user-supplied Hugging Face token kept in SecretStore. Never carries the token itself. */
export interface HubAuthView { state: 'none' | 'checking' | 'saved' | 'unreadable'; account: HfAccountSummary | null; note?: string }

/** What the Hub's file list says, checked field by field. */
export interface HubListing {
  repo: string;
  /** The revision asked for (main when none was given). */
  revision: string;
  /** The commit it pins: the set is fetched at this one, whatever the branch does next. */
  sha: string;
  /** false, or how the Hub gates it ("auto", "manual"). */
  gated: false | string;
  /** True when the repository is private (required authentication to list). Never persisted to manifests. */
  private?: boolean;
  licence: string | null;
  files: HubFile[];
  /** More files were listed than HUB_MAX_FILES. */
  truncated: boolean;
  /** Entries left out because their shape was not a file this reads. */
  skipped: number;
  /** What Hugging Face itself states of the repository's GGUF files (its `gguf` field, 2026-11-22): the window the model
   * was made for, its parameter count and its architecture. Absent when it states none. */
  stated?: HubStated;
  /** Extra metadata parsed from the same capped JSON body when hubFiles/listingFrom is called with includeExtra: true. */
  extra?: HubListingExtra;
}

/** The repository's own GGUF facts as Hugging Face states them, each only when given. */
export interface HubStated { contextTokens?: number; parameters?: number; architecture?: string }

/** One quantisation a person can pick: a single file, or every part of a split one. */
export interface HubChoice {
  /** Its folder and file name without the part number: stable for one listing. */
  id: string;
  /** The quantisation read from the file name, or the file name when none is read. */
  label: string;
  /** Its folder inside the repository ('' at the top). */
  folder: string;
  files: HubFile[];
  totalBytes: number | null;
  /** For a split file: how many parts are listed and how many it says it has. */
  parts: { found: number; expected: number } | null;
  /** Whether it can be fetched as a set; why not, when not. */
  offered: boolean;
  why?: string;
  /** Filled in by hubLook: an estimate from its size only (nothing is downloaded, so no header is read). */
  fit?: ModelFit;
}

/** A vision projector (a file whose name carries mmproj): an optional extra for any choice. */
export interface HubProjector extends HubFile { offered: boolean; why?: string }

export interface HubChoices { choices: HubChoice[]; projectors: HubProjector[]; problem?: string; notes: string[] }

/** What POST /api/local/models/hub/files answers: the repository's line, its choices with their fit, and its projectors. */
export interface HubLook {
  repo: string;
  revision: string;
  sha: string;
  gated: false | string;
  licence: string | null;
  fileCount: number;
  choices: HubChoice[];
  projectors: HubProjector[];
  problem?: string;
  notes: string[];
  /** When the hardware reading the fit used was taken; null when there is none (the fit says so). */
  hardwareAt: string | null;
}

export const NO_GGUF = 'This repository has no GGUF files. Lattice Aspect fetches GGUF sets from Hugging Face; other formats are fetched by address.';
const SPLIT = /^(.*)-(\d{5})-of-(\d{5})\.gguf$/i;
/** A quantisation written as the last part of a name, the publishers' habit ("…-Q4_K_M", "…-UD-Q4_K_XL", "…-Q2_K_L",
 * "…-IQ4_XS", "…-BF16"): read whole, so variants the table does not list keep their own name. */
const QUANT_TOKEN = /(?:^|[-_.])((?:UD-)?(?:I?Q\d(?:_[A-Z0-9]+)*|[BT]?F(?:16|32)|MXFP4(?:_[A-Z0-9]+)*|TQ\d_\d))$/i;

/** A choice's label: the quantisation at the end of its name, else the library's own reading of a name (quantFromName)
 * widened to the whole word it sits in, else the same for its folder; undefined when none is read. */
export function quantLabel(stem: string, folder = ''): string | undefined {
  const read = (s: string): string | undefined => {
    const end = QUANT_TOKEN.exec(s);
    if (end) return end[1]!.toUpperCase();
    const k = quantFromName(s);
    if (!k) return undefined;
    const at = s.toUpperCase().indexOf(k);
    let to = at + k.length;
    while (to < s.length && /[A-Za-z0-9_]/.test(s[to]!)) to += 1;
    return s.slice(at, to).toUpperCase();
  };
  return read(stem) ?? (folder ? read(folder.split('/').pop()!) : undefined);
}
const base = (p: string) => p.slice(p.lastIndexOf('/') + 1);
const dirOf = (p: string) => (p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : '');

/** Why a file of a set cannot be fetched, or undefined: a path the set takes, a size, and a SHA-256 from the list. */
function fileWhy(f: HubFile, whose: string): string | undefined {
  const bad = setPathProblem(f.path);
  if (bad) return bad;
  if (f.bytes === null) return `${base(f.path)} has no size in ${whose}, so the free-space check cannot be made.`;
  if (!f.sha256) return `${base(f.path)} has no SHA-256 in ${whose}, and a set is always verified.`;
  return undefined;
}

/**
 * A repository's files as choices: GGUF model files grouped by quantisation (a split file name-00001-of-0000N.gguf is one
 * choice with all N parts; one with a part missing is marked incomplete and not offered; a quantisation in its own
 * sub-folder keeps its folder), files whose name carries mmproj as optional projectors, and nothing else. A choice is
 * offered only when every file in it has a size and a SHA-256 from the list. At most HUB_MAX_FILES files are read.
 */
export function hubChoices(files: readonly HubFile[]): HubChoices {
  const notes: string[] = [];
  const list = files.slice(0, HUB_MAX_FILES);
  if (files.length > HUB_MAX_FILES) notes.push(`The repository lists ${files.length.toLocaleString('en-US')} files; only the first ${HUB_MAX_FILES.toLocaleString('en-US')} were read, so a set among the rest is not offered.`);
  const whose = "the Hub's file list";
  const ggufs = list.filter((f) => /\.gguf$/i.test(f.path));
  const projectors: HubProjector[] = ggufs.filter((f) => /mmproj/i.test(base(f.path))).map((f) => { const why = fileWhy(f, whose); return { ...f, offered: !why, ...(why ? { why } : {}) }; });
  const models = ggufs.filter((f) => !/mmproj/i.test(base(f.path)));
  if (!models.length) return { choices: [], projectors: [], problem: NO_GGUF, notes };
  const groups = new Map<string, { folder: string; stem: string; expected: number | null; parts: Map<number, HubFile> }>();
  for (const f of models) {
    const name = base(f.path), folder = dirOf(f.path), m = SPLIT.exec(name);
    const stem = m ? m[1]! : name.replace(/\.gguf$/i, '');
    const key = `${folder.toLowerCase()}/${stem.toLowerCase()}${m ? `|${m[3]}` : ''}`;
    const g = groups.get(key) ?? { folder, stem, expected: m ? Number(m[3]) : null, parts: new Map<number, HubFile>() };
    g.parts.set(m ? Number(m[2]) : 1, f);
    groups.set(key, g);
  }
  const choices: HubChoice[] = [];
  for (const g of groups.values()) {
    const ordered = [...g.parts.entries()].sort((a, b) => a[0] - b[0]).map(([, f]) => f);
    const expected = g.expected;
    const complete = expected === null || (ordered.length === expected && [...g.parts.keys()].every((n) => n >= 1 && n <= expected));
    const label = quantLabel(g.stem, g.folder) ?? base(ordered[0]!.path);
    const totalBytes = ordered.every((f) => f.bytes !== null) ? ordered.reduce((s, f) => s + (f.bytes ?? 0), 0) : null;
    let why: string | undefined = complete ? undefined : `Only ${ordered.length} of its ${expected} files are listed, so it is incomplete and not offered.`;
    for (const f of ordered) why ??= fileWhy(f, whose);
    if (!why && ordered.length > SET_MAX_FILES) why = `It is in ${ordered.length} files, more than the ${SET_MAX_FILES} a set takes.`;
    choices.push({ id: `${g.folder}/${g.stem}`, label, folder: g.folder, files: ordered, totalBytes, parts: expected === null ? null : { found: ordered.length, expected }, offered: !why, ...(why ? { why } : {}) });
  }
  // the same quantisation twice (two names, or two folders): each label says which
  const counts = new Map<string, number>();
  for (const c of choices) counts.set(c.label, (counts.get(c.label) ?? 0) + 1);
  for (const c of choices) if ((counts.get(c.label) ?? 0) > 1 && c.label !== base(c.files[0]!.path)) c.label = `${c.label} · ${c.folder ? `${c.folder}/` : ''}${base(c.files[0]!.path)}`;
  choices.sort((a, b) => (a.totalBytes ?? Infinity) - (b.totalBytes ?? Infinity) || a.label.localeCompare(b.label));
  return { choices, projectors, notes };
}

/** The listing as the page shows it: the choices with a fit from their size alone (the hardware reading the service already
 * holds, never a new one). Gated repositories are offered only when a Hugging Face token is saved in SecretStore. */
export function hubLook(listing: HubListing, hardware: HardwareProfile | null, opts: { authenticated?: boolean; capabilities?: { flashAttention: boolean } | null } = {}): HubLook {
  const c = hubChoices(listing.files);
  const gatedWhy = listing.gated && !opts.authenticated ? `The repository is gated (${listing.gated}): accept its terms on Hugging Face and connect a read-only Hugging Face token under Local models › Models.` : undefined;
  const cut = `The repository lists more than ${HUB_MAX_FILES.toLocaleString('en-US')} files; only the first ${HUB_MAX_FILES.toLocaleString('en-US')} were read, so a set among the rest is not offered.`;
  const notes = [...c.notes, ...(listing.truncated && !c.notes.length ? [cut] : []), ...(listing.skipped ? [`${listing.skipped} ${listing.skipped === 1 ? 'entry' : 'entries'} of the list did not have a file's shape and ${listing.skipped === 1 ? 'was' : 'were'} left out.`] : [])];
  const offer = <T extends { offered: boolean; why?: string }>(x: T): T => (gatedWhy ? { ...x, offered: false, why: gatedWhy } : x);
  const faPlan = planFlashAttention({ capabilities: opts.capabilities });
  const choices = c.choices.map((ch) => {
    const singleSha = !ch.parts && ch.files.length === 1 ? (ch.files[0]?.sha256 ?? null) : null;
    return offer({ ...ch, fit: modelFit({ bytes: ch.totalBytes, sha256: singleSha, quantization: quantFromName(ch.label) ?? null, arch: null }, hardware, { ...(faPlan.value ? { flashAttention: faPlan.value } : {}) }) });
  });
  return {
    repo: listing.repo, revision: listing.revision, sha: listing.sha, gated: listing.gated, licence: listing.licence, fileCount: listing.files.length,
    choices, projectors: c.projectors.map(offer), ...(c.problem ? { problem: c.problem } : {}), notes, hardwareAt: hardware?.at ?? null,
  };
}

/** A repository's own name without its owner and a trailing "-GGUF": "unsloth/Qwen3.5-9B-GGUF" is "Qwen3.5-9B". */
export const repoModelName = (repo: string): string => repo.slice(repo.indexOf('/') + 1).replace(/[-_.]gguf$/i, '') || repo;

/** The files of a choice and the projectors picked, as a set's input files. */
export function setFilesOf(choice: HubChoice, projectors: readonly HubProjector[] = []): SetFileInput[] {
  return [...choice.files, ...projectors].map((f) => ({ path: f.path, bytes: f.bytes ?? 0, sha256: f.sha256 ?? '' }));
}

// ---------------------------------------------------------------------------------------------------- a catalog model

/** The roles a catalog model's set takes by default, and those it takes only when asked (defined beside the catalog's format,
 * which checks a model's own defaultRoles against them). */
export { SET_DEFAULT_ROLES, SET_OPTIONAL_ROLES };

/** The roles a model's set takes when none are asked: its own defaultRoles (starter models, 2026-11-22), else the usual. */
export const defaultRolesOf = (model: Pick<CatalogModel, 'defaultRoles'>): readonly string[] => model.defaultRoles ?? SET_DEFAULT_ROLES;

/** Why a catalog model kept on this PC (source local, cockpit plan C6) offers no download. */
export const LOCAL_MODEL_NOT_FETCHED = 'This model\'s files are already on this PC; nothing is fetched.';

/** A catalog model's set: its files of the roles asked (the model's default ones, defaultRolesOf, unless roles is given),
 * or why it cannot be fetched. A file without a SHA-256 in the catalog makes the model not fetchable: a set is always
 * verified. */
export function catalogSet(model: CatalogModel, roles?: readonly string[], opts: { authenticated?: boolean } = {}): { files: SetFileInput[]; problem?: string } {
  const allowed = new Set<string>([...SET_DEFAULT_ROLES, ...SET_OPTIONAL_ROLES]);
  // cockpit plan C6: a model already on this PC is never fetched
  if (model.source.kind === 'local') return { files: [], problem: LOCAL_MODEL_NOT_FETCHED };
  if (roles && roles.some((r) => !allowed.has(r))) return { files: [], problem: `A catalog set takes the roles ${[...allowed].join(', ')}.` };
  const want = new Set<string>(roles ?? defaultRolesOf(model));
  if (model.gated && !opts.authenticated) return { files: [], problem: `${model.name} is gated on Hugging Face: accept its terms on Hugging Face and connect a read-only Hugging Face token under Local models › Models.` };
  const files = model.files.filter((f) => want.has(f.role));
  if (!files.length) return { files: [], problem: `${model.name} has no file of the roles asked (${[...want].join(', ')}).` };
  if (files.length > SET_MAX_FILES) return { files: [], problem: `${model.name} has ${files.length} files of those roles, more than the ${SET_MAX_FILES} a set takes.` };
  for (const f of files) {
    const why = fileWhy({ path: f.path, bytes: f.bytes, sha256: f.sha256 ?? null }, 'the catalog');
    if (why) return { files: [], problem: `${model.name} cannot be fetched: ${why}` };
  }
  return { files: files.map((f) => ({ path: f.path, bytes: f.bytes, sha256: f.sha256! })) };
}
